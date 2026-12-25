import { afterEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import mcp from "../routes/mcp.ts";
import {
  AGENT_TOOL_DEFINITIONS,
  parseTextMusicCommand,
} from "../services/agent-tools.ts";
import { __resetRoomAuthServiceForTests } from "../services/room-auth.service.ts";
import {
  __resetTokenbarBridgeServiceForTests,
  getTokenbarBridgeService,
} from "../services/tokenbar-bridge.service.ts";

describe("Remote MCP & Tokenbar A2A Bridge", () => {
  const originalEnv = {
    ROOM_AUTH_ENABLED: process.env.ROOM_AUTH_ENABLED,
    AGENT_API_TOKEN: process.env.AGENT_API_TOKEN,
    AGENT_JOIN_CODE: process.env.AGENT_JOIN_CODE,
    TOKENBAR_REQUIRE_JOIN_CODE: process.env.TOKENBAR_REQUIRE_JOIN_CODE,
  };

  afterEach(() => {
    process.env.ROOM_AUTH_ENABLED = originalEnv.ROOM_AUTH_ENABLED;
    process.env.AGENT_API_TOKEN = originalEnv.AGENT_API_TOKEN;
    process.env.AGENT_JOIN_CODE = originalEnv.AGENT_JOIN_CODE;
    process.env.TOKENBAR_REQUIRE_JOIN_CODE = originalEnv.TOKENBAR_REQUIRE_JOIN_CODE;
    __resetRoomAuthServiceForTests();
    __resetTokenbarBridgeServiceForTests();
  });

  function mountMcp() {
    const app = new Hono();
    app.route("/mcp", mcp);
    return app;
  }

  test("POST /mcp handles initialize, tools/list, and tools/call music_now_playing", async () => {
    delete process.env.ROOM_AUTH_ENABLED;
    delete process.env.AGENT_API_TOKEN;
    __resetRoomAuthServiceForTests();
    const app = mountMcp();

    const initRes = await app.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-03-26" },
        }),
      }),
    );
    expect(initRes.status).toBe(200);
    const initJson = (await initRes.json()) as {
      result: { serverInfo: { name: string }; protocolVersion: string };
    };
    expect(initJson.result.serverInfo.name).toBe("sona-music-room");
    expect(initJson.result.protocolVersion).toBe("2025-03-26");

    const listRes = await app.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/list",
        }),
      }),
    );
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      result: { tools: Array<{ name: string }> };
    };
    expect(listJson.result.tools.length).toBe(AGENT_TOOL_DEFINITIONS.length);
    expect(listJson.result.tools.some((t) => t.name === "music_play")).toBe(true);

    const callRes = await app.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "music_now_playing",
            arguments: {},
          },
        }),
      }),
    );
    expect(callRes.status).toBe(200);
    const callJson = (await callRes.json()) as {
      result: { isError: boolean; structuredContent: { ok: boolean } };
    };
    expect(callJson.result.isError).toBe(false);
    expect(callJson.result.structuredContent.ok).toBe(true);
  });

  test("POST /mcp enforces AGENT_API_TOKEN when configured even if ROOM_AUTH_ENABLED=false", async () => {
    process.env.ROOM_AUTH_ENABLED = "false";
    process.env.AGENT_API_TOKEN = "sona_ag_secret_123";
    __resetRoomAuthServiceForTests();
    const app = mountMcp();

    const denied = await app.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      }),
    );
    expect(denied.status).toBe(401);

    const allowed = await app.fetch(
      new Request("http://localhost/mcp?key=sona_ag_secret_123", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      }),
    );
    expect(allowed.status).toBe(200);
  });

  test("parseTextMusicCommand parses slash commands, inline join codes, and JSON payloads safely", () => {
    expect(parseTextMusicCommand("/play 告五人 --mix")).toEqual({
      joinCode: undefined,
      tool: "music_play",
      args: { query: "告五人", mix: true },
    });

    expect(parseTextMusicCommand("/join SONA-9X2P /volume 55")).toEqual({
      joinCode: "SONA-9X2P",
      tool: "music_control",
      args: { action: "volume", value: 55 },
    });

    expect(
      parseTextMusicCommand(
        JSON.stringify({
          join_code: "SONA-9X2P",
          tool: "music_now_playing",
          args: {},
        }),
      ),
    ).toEqual({
      joinCode: "SONA-9X2P",
      tool: "music_now_playing",
      args: {},
    });
  });

  test("TokenbarBridgeService enforces one-time join code pairing, remembers sender, and ignores notices", async () => {
    process.env.AGENT_JOIN_CODE = "SONA-ABCD";
    process.env.TOKENBAR_REQUIRE_JOIN_CODE = "true";
    __resetRoomAuthServiceForTests();
    __resetTokenbarBridgeServiceForTests();

    const bridge = getTokenbarBridgeService();
    const sent: Array<{ to: string; body: string; kind: string }> = [];
    const mockSend = async (
      to: string,
      body: string,
      kind: "message" | "notice",
    ) => {
      sent.push({ to, body, kind });
    };

    // 1. Platform notice must NEVER trigger a reply
    await bridge.handleIncomingMessage(
      {
        id: "msg_notice_1",
        from: "system@id.tokenbar.me",
        body: "Welcome to Tokenbar!",
        kind: "notice",
      },
      mockSend,
    );
    expect(sent.length).toBe(0);

    // 2. Unpaired stranger sending /now gets notice requesting join code
    await bridge.handleIncomingMessage(
      {
        id: "msg_stranger_1",
        from: "tb-openbot@id.tokenbar.me",
        body: "/now",
        kind: "message",
      },
      mockSend,
    );
    expect(sent.length).toBe(1);
    expect(sent[0]!.kind).toBe("notice");
    expect(sent[0]!.body).toContain("pairing code");

    // 3. First pairing with valid join code + command pairs sender and executes immediately
    await bridge.handleIncomingMessage(
      {
        id: "msg_pair_1",
        from: "tb-openbot@id.tokenbar.me",
        body: "/join SONA-ABCD /now",
        kind: "message",
      },
      mockSend,
    );
    expect(sent.length).toBe(2);
    expect(sent[1]!.kind).toBe("message");
    expect(sent[1]!.body).toContain("Paired");

    // 4. Subsequent message from same sender works WITHOUT repeating join code!
    await bridge.handleIncomingMessage(
      {
        id: "msg_after_pair_2",
        from: "tb-openbot@id.tokenbar.me",
        body: "/now",
        kind: "message",
      },
      mockSend,
    );
    expect(sent.length).toBe(3);
    expect(sent[2]!.kind).toBe("message");
    expect(sent[2]!.body).not.toContain("pairing code");
  });
});
