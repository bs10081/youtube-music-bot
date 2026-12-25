import { afterEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import api from "../routes/api.ts";
import {
  __resetRoomAuthServiceForTests,
  getRoomAuthService,
  ROOM_AUTH_COOKIE_NAME,
} from "../services/room-auth.service.ts";

describe("RoomAuthService & Capability Sharing", () => {
  const originalEnv = {
    ROOM_AUTH_ENABLED: process.env.ROOM_AUTH_ENABLED,
    ROOM_ADMIN_KEY: process.env.ROOM_ADMIN_KEY,
    ROOM_PASSCODE: process.env.ROOM_PASSCODE,
    AGENT_API_TOKEN: process.env.AGENT_API_TOKEN,
    AGENT_JOIN_CODE: process.env.AGENT_JOIN_CODE,
  };

  afterEach(() => {
    process.env.ROOM_AUTH_ENABLED = originalEnv.ROOM_AUTH_ENABLED;
    process.env.ROOM_ADMIN_KEY = originalEnv.ROOM_ADMIN_KEY;
    process.env.ROOM_PASSCODE = originalEnv.ROOM_PASSCODE;
    process.env.AGENT_API_TOKEN = originalEnv.AGENT_API_TOKEN;
    process.env.AGENT_JOIN_CODE = originalEnv.AGENT_JOIN_CODE;
    __resetRoomAuthServiceForTests();
  });

  function mountApp() {
    const app = new Hono();
    app.route("/api", api);
    return app;
  }

  test("when ROOM_AUTH_ENABLED=false, grants open admin access with zero friction", async () => {
    process.env.ROOM_AUTH_ENABLED = "false";
    __resetRoomAuthServiceForTests();
    const app = mountApp();

    const res = await app.fetch(new Request("http://localhost/api/auth/session"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: { authEnabled: boolean; role: string; isAdmin: boolean };
    };
    expect(body.data.authEnabled).toBe(false);
    expect(body.data.role).toBe("admin");
    expect(body.data.isAdmin).toBe(true);
  });

  test("when ROOM_AUTH_ENABLED=true, enforces listener vs dj vs admin roles and supports cookie exchange + rotation", async () => {
    process.env.ROOM_AUTH_ENABLED = "true";
    process.env.ROOM_ADMIN_KEY = "test_owner_secret_key";
    __resetRoomAuthServiceForTests();
    const app = mountApp();
    const auth = getRoomAuthService();
    const share = auth.getShareBundle();

    // 1. Anonymous request to protected route -> 401
    const unauthState = await app.fetch(new Request("http://localhost/api/state"));
    expect(unauthState.status).toBe(401);

    // 2. Listener token -> can read /api/state (200), cannot mutate /api/skip (403)
    const listenerState = await app.fetch(
      new Request("http://localhost/api/state", {
        headers: { Authorization: `Bearer ${share.listenerToken}` },
      }),
    );
    expect(listenerState.status).toBe(200);

    const listenerSkip = await app.fetch(
      new Request("http://localhost/api/skip", {
        method: "POST",
        headers: { Authorization: `Bearer ${share.listenerToken}` },
      }),
    );
    expect(listenerSkip.status).toBe(403);

    // 3. DJ token -> cannot access admin /api/auth/share (403) or DELETE /api/queue (403)
    const djShare = await app.fetch(
      new Request("http://localhost/api/auth/share", {
        headers: { Authorization: `Bearer ${share.djToken}` },
      }),
    );
    expect(djShare.status).toBe(403);

    const djClear = await app.fetch(
      new Request("http://localhost/api/queue", {
        method: "DELETE",
        headers: { Authorization: `Bearer ${share.djToken}` },
      }),
    );
    expect(djClear.status).toBe(403);

    // 4. Exchange admin key for HttpOnly cookie -> can read /api/auth/share and rotate DJ token
    const exchangeRes = await app.fetch(
      new Request("http://localhost/api/auth/exchange", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: "test_owner_secret_key" }),
      }),
    );
    expect(exchangeRes.status).toBe(200);
    const setCookie = exchangeRes.headers.get("set-cookie") || "";
    expect(setCookie).toContain(`${ROOM_AUTH_COOKIE_NAME}=`);
    expect(setCookie).toContain("HttpOnly");

    const cookiePair = setCookie.split(";")[0]!;
    const adminShare = await app.fetch(
      new Request("http://localhost/api/auth/share", {
        headers: { Cookie: cookiePair },
      }),
    );
    expect(adminShare.status).toBe(200);

    // 5. Rotate DJ token -> old DJ token immediately rejected with 401
    const rotateRes = await app.fetch(
      new Request("http://localhost/api/auth/rotate", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: cookiePair,
        },
        body: JSON.stringify({ kind: "dj" }),
      }),
    );
    expect(rotateRes.status).toBe(200);

    const oldDjAfterRotate = await app.fetch(
      new Request("http://localhost/api/state", {
        headers: { Authorization: `Bearer ${share.djToken}` },
      }),
    );
    expect(oldDjAfterRotate.status).toBe(401);
  });

  test("ROOM_PASSCODE grants DJ role (case-insensitive) for listen & queue without owner admin privileges", async () => {
    process.env.ROOM_AUTH_ENABLED = "true";
    process.env.ROOM_ADMIN_KEY = "owner_secret_key";
    process.env.ROOM_PASSCODE = "moli.rocks";
    __resetRoomAuthServiceForTests();
    const app = mountApp();

    const exchangeRes = await app.fetch(
      new Request("http://localhost/api/auth/exchange", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: "MOLI.ROCKS" }),
      }),
    );
    expect(exchangeRes.status).toBe(200);
    const body = (await exchangeRes.json()) as {
      data: { role: string; canQueue: boolean; isAdmin: boolean };
    };
    expect(body.data.role).toBe("dj");
    expect(body.data.canQueue).toBe(true);
    expect(body.data.isAdmin).toBe(false);

    const cookiePair = (exchangeRes.headers.get("set-cookie") || "").split(";")[0]!;

    // Can read state & listen
    const stateRes = await app.fetch(
      new Request("http://localhost/api/state", { headers: { Cookie: cookiePair } }),
    );
    expect(stateRes.status).toBe(200);

    // Cannot access owner-only share bundle or audio mode switching
    const shareRes = await app.fetch(
      new Request("http://localhost/api/auth/share", { headers: { Cookie: cookiePair } }),
    );
    expect(shareRes.status).toBe(403);

    const modeRes = await app.fetch(
      new Request("http://localhost/api/audio/mode", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookiePair },
        body: JSON.stringify({ mode: "host" }),
      }),
    );
    expect(modeRes.status).toBe(403);
  });

  test("Tokenbar join code handshake automatically trusts sender without manual allowlist", () => {
    process.env.AGENT_JOIN_CODE = "SONA-7K9Q";
    __resetRoomAuthServiceForTests();
    const auth = getRoomAuthService();

    expect(auth.isTrustedTokenbarPeer("tb-muse@id.tokenbar.me")).toBe(false);
    expect(auth.verifyAndTrustTokenbarPeer("tb-muse@id.tokenbar.me", "WRONG")).toBe(false);
    expect(auth.verifyAndTrustTokenbarPeer("tb-muse@id.tokenbar.me", "sona-7k9q")).toBe(true);
    expect(auth.isTrustedTokenbarPeer("tb-muse@id.tokenbar.me")).toBe(true);

    auth.revokeTokenbarPeer("tb-muse@id.tokenbar.me");
    expect(auth.isTrustedTokenbarPeer("tb-muse@id.tokenbar.me")).toBe(false);
  });
});
