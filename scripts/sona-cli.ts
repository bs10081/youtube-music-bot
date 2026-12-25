#!/usr/bin/env bun
/**
 * SONA Music Room CLI
 *
 * Usage:
 *   SONA_URL=http://localhost:3000 SONA_TOKEN=... bun run cli -- now
 *   bun run cli -- play "告五人 披星戴月的想你"
 *   bun run cli -- play --mix "告五人"
 *   bun run cli -- queue "胡恂舞 捂著心跳"
 *   bun run cli -- skip | pause | resume | radio on | volume 60 | mode web
 */

const BASE_URL = (process.env.SONA_URL?.trim() || "http://127.0.0.1:3000").replace(
  /\/+$/,
  "",
);
const TOKEN = process.env.SONA_TOKEN?.trim() || "";

async function callMcpTool(
  toolName: string,
  args: Record<string, unknown> = {},
): Promise<unknown> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (TOKEN) {
    headers.Authorization = `Bearer ${TOKEN}`;
  }

  const res = await fetch(`${BASE_URL}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: Date.now(),
      method: "tools/call",
      params: { name: toolName, arguments: args },
    }),
  });

  const payload = (await res.json()) as {
    result?: {
      isError?: boolean;
      structuredContent?: { ok: boolean; summary: string; data?: unknown; error?: string };
      content?: Array<{ text?: string }>;
    };
    error?: { message?: string };
  };

  if (!res.ok || payload.error) {
    throw new Error(payload.error?.message || `HTTP ${res.status}`);
  }

  const sc = payload.result?.structuredContent;
  if (sc) {
    if (!sc.ok) throw new Error(sc.error || sc.summary);
    return sc;
  }
  return payload.result?.content?.[0]?.text ?? payload.result;
}

async function callRest(
  path: string,
  method: "GET" | "POST" = "GET",
  body?: unknown,
): Promise<unknown> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (TOKEN) {
    headers.Authorization = `Bearer ${TOKEN}`;
  }
  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const payload = (await res.json()) as {
    success?: boolean;
    data?: unknown;
    error?: string;
  };
  if (!res.ok || payload.success === false) {
    throw new Error(payload.error || `HTTP ${res.status}`);
  }
  return payload.data;
}

function printUsage(): void {
  console.log(`SONA CLI (${BASE_URL})
Commands:
  now                       Show current playback state
  search <query>            Search YouTube Music
  play [--mix] <query>      Play song now (or start Mix)
  queue <query>             Add song to queue
  list                      Show upcoming queue
  skip | pause | resume     Playback transport
  volume <0-100>            Set room volume
  seek <seconds>            Seek active track
  radio [on|off]            Toggle/set infinite radio
  clear                     Clear upcoming queue
  mode <host|web|both>      Switch audio output mode (requires WEB_STREAM_ENABLED=true)
`);
}

async function main(): Promise<void> {
  const [, , rawCmd, ...rest] = process.argv;
  const cmd = rawCmd?.toLowerCase();

  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
    printUsage();
    return;
  }

  try {
    let result: unknown;
    switch (cmd) {
      case "now":
      case "status":
        result = await callMcpTool("music_now_playing");
        break;
      case "list":
        result = await callMcpTool("music_queue_list");
        break;
      case "search":
        result = await callMcpTool("music_search", { query: rest.join(" ") });
        break;
      case "play": {
        const mix = rest.includes("--mix");
        const query = rest.filter((a) => a !== "--mix").join(" ").trim();
        result = query
          ? await callMcpTool("music_play", { query, mix })
          : await callMcpTool("music_control", { action: "play" });
        break;
      }
      case "queue":
      case "add":
        result = await callMcpTool("music_queue_add", {
          query: rest.join(" "),
        });
        break;
      case "skip":
      case "next":
        result = await callMcpTool("music_control", { action: "skip" });
        break;
      case "pause":
        result = await callMcpTool("music_control", { action: "pause" });
        break;
      case "resume":
        result = await callMcpTool("music_control", { action: "resume" });
        break;
      case "volume":
      case "vol":
        result = await callMcpTool("music_control", {
          action: "volume",
          value: Number(rest[0]),
        });
        break;
      case "seek":
        result = await callMcpTool("music_control", {
          action: "seek",
          value: Number(rest[0]),
        });
        break;
      case "radio": {
        const arg = rest[0]?.toLowerCase();
        const enabled =
          arg === "on" || arg === "true"
            ? true
            : arg === "off" || arg === "false"
              ? false
              : undefined;
        result = await callMcpTool("music_radio", { enabled });
        break;
      }
      case "clear":
        result = await callMcpTool("music_queue_clear");
        break;
      case "mode":
        result = await callRest("/api/audio/mode", "POST", {
          mode: rest[0],
        });
        break;
      default:
        printUsage();
        process.exitCode = 1;
        return;
    }

    if (
      result &&
      typeof result === "object" &&
      "summary" in result &&
      typeof (result as { summary?: unknown }).summary === "string"
    ) {
      console.log((result as { summary: string }).summary);
    } else {
      console.log(JSON.stringify(result, null, 2));
    }
  } catch (error) {
    console.error(
      `Error: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}

void main();
