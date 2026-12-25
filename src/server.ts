import { existsSync } from "node:fs";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { serveStatic } from "hono/bun";
import api from "./routes/api.ts";
import mcp from "./routes/mcp.ts";
import { AGENT_TOOL_DEFINITIONS } from "./services/agent-tools.ts";
import { getAppMetadata } from "./utils/app-metadata.ts";
import {
  getTokenbarBridgeService,
  isTokenbarEnabled,
} from "./services/tokenbar-bridge.service.ts";
import { getWebAudioStreamService } from "./services/web-audio-stream.service.ts";
import {
  handleWebSocketMessage,
  handleWebSocketOpen,
  handleWebSocketClose,
  initializeWebSocket,
} from "./websocket/handler.ts";
import {
  handleSyncWebSocketClose,
  handleSyncWebSocketMessage,
  handleSyncWebSocketOpen,
} from "./websocket/sync-handler.ts";
import {
  initializeFoliaBridge,
  isFoliaBridgeEnabled,
  startFoliaServer,
} from "./websocket/folia-bridge.ts";
import {
  getRoomAuthService,
  isRoomAuthEnabled,
} from "./services/room-auth.service.ts";
import type { RoomRole } from "./types/index.ts";

type SocketData = {
  channel: "playback" | "sync";
  role: RoomRole;
};

const app = new Hono();

function resolveCorsOrigins(): string[] | null {
  const raw = process.env.CORS_ORIGIN?.trim();
  if (!raw) {
    return null;
  }

  const origins = raw
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
  return origins.length > 0 ? origins : null;
}

const corsOrigins = resolveCorsOrigins();

app.use(
  "/*",
  cors(
    corsOrigins
      ? {
          origin: corsOrigins,
          allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
          allowHeaders: ["Content-Type", "Authorization"],
          credentials: true,
        }
      : {
          origin: "*",
          allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
          allowHeaders: ["Content-Type", "Authorization"],
        },
  ),
);

// API、Remote MCP 與 AI Onboarding 文件路由優先於靜態資源與 SPA fallback
app.route("/api", api);
app.route("/mcp", mcp);

app.get("/llms.txt", (c) => {
  const origin = new URL(c.req.url).origin;
  const meta = getAppMetadata();
  const webAudio = getWebAudioStreamService().getStatus();
  const tbStatus = getTokenbarBridgeService().getStatus();
  const authRequired =
    isRoomAuthEnabled() || Boolean(process.env.AGENT_API_TOKEN?.trim());

  const toolLines = AGENT_TOOL_DEFINITIONS.map(
    (t) => `- \`${t.name}\`: ${t.description}`,
  ).join("\n");

  const tokenbarSection = tbStatus.enabled
    ? `## Tokenbar A2A Bridge (Enabled)
- Address: \`${tbStatus.address ?? "registering..."}\`
- Connection: ${tbStatus.connected ? "online" : "connecting"} (${tbStatus.transport})
- Pairing: First message must include the owner's short join code (\`/join SONA-XXXX\` or JSON \`{"join_code":"SONA-XXXX","tool":"music_play","args":{"query":"..."}}\`). Once paired, future commands execute directly without repeating the code.
- Slash commands: \`/play <song> [--mix]\`, \`/queue <song>\`, \`/now\`, \`/list\`, \`/skip\`, \`/pause\`, \`/resume\`, \`/volume <0-100>\`, \`/radio <on|off>\`, \`/help\`.
`
    : `## Tokenbar A2A Bridge
- Currently disabled (\`TOKENBAR_ENABLED=false\`). Set \`TOKENBAR_ENABLED=true\` to join tokenbar.me automatically.
`;

  const body = `# SONA Music Room (v${meta.appVersion})

> YouTube Music Room player with optional live browser audio broadcast and native AI agent control.

## Remote MCP (Streamable HTTP, JSON-RPC 2.0)
- Endpoint: \`POST ${origin}/mcp\`
- Auth: ${
    authRequired
      ? "Required — pass `Authorization: Bearer <AGENT_API_TOKEN>` or `?key=<AGENT_API_TOKEN>`."
      : "Open on local network (set `ROOM_AUTH_ENABLED=true` or `AGENT_API_TOKEN` before exposing publicly)."
  }
- Supported methods: \`initialize\`, \`ping\`, \`tools/list\`, \`tools/call\`.

### Available MCP Tools
${toolLines}

${tokenbarSection}
## Clock-Synced Browser Audio Stream
- Feature Gate: ${webAudio.featureEnabled ? `Enabled (current mode: \`${webAudio.mode}\`, listeners: ${webAudio.listenerCount})` : "Disabled (`WEB_STREAM_ENABLED=false`)"}
${webAudio.featureEnabled ? `- Zero-Copy HTTP 206 Track Audio Proxy: \`GET ${origin}/api/audio/track/:videoId\`\n- NTP Clock Sync Endpoint: \`GET ${origin}/api/audio/clock\`` : ""}

## CLI Quickstart
\`\`\`bash
SONA_URL=${origin} bun run cli -- now
SONA_URL=${origin} bun run cli -- play "告五人 披星戴月的想你"
SONA_URL=${origin} bun run cli -- play --mix "胡恂舞 捂著心跳"
\`\`\`
`;

  return c.text(body, 200, {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-cache",
  });
});

// 單一前端靜態資源（已移除舊版 public/ HTML5 介面）
const staticRoot = "./frontend/dist";

// Hashed assets 永久快取
app.use("/assets/*", async (c, next) => {
  await next();
  if (c.res.status === 200) {
    c.header("Cache-Control", "public, max-age=31536000, immutable");
  }
});

app.use("/*", serveStatic({ root: staticRoot }));

// SPA 歷史路由 fallback（支援 /stage、/discover、/library、/player 等直開深連結）
app.get("*", async (c) => {
  const indexPath = `${staticRoot}/index.html`;
  if (!existsSync(indexPath)) {
    return c.text(
      "Frontend bundle not built yet. Run `npm run dev:frontend` for dev or `npm run build:frontend` for production.",
      404,
    );
  }
  const file = Bun.file(indexPath);
  return new Response(file, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-cache",
    },
  });
});

export function createServer() {
  initializeWebSocket();

  if (isFoliaBridgeEnabled()) {
    initializeFoliaBridge();
    startFoliaServer();
  }

  if (isTokenbarEnabled()) {
    getTokenbarBridgeService().start();
  }

  const configuredPort = Number.parseInt(process.env.PORT || "3000", 10);
  const port = Number.isFinite(configuredPort) ? configuredPort : 3000;
  const hostname = process.env.HOST?.trim() || undefined;

  return Bun.serve<SocketData>({
    port,
    hostname,
    fetch(req, server) {
      const url = new URL(req.url);
      if (url.pathname === "/ws" || url.pathname === "/ws/sync") {
        const role = isRoomAuthEnabled()
          ? getRoomAuthService().resolveRequestRole(req)
          : "admin";
        if (!role) {
          return new Response(
            JSON.stringify({
              success: false,
              error: "Authentication required",
              code: "AUTH_REQUIRED",
            }),
            {
              status: 401,
              headers: { "Content-Type": "application/json" },
            },
          );
        }

        const channel = url.pathname === "/ws/sync" ? "sync" : "playback";
        const success = server.upgrade(req, {
          data: { channel, role } satisfies SocketData,
        });
        return success
          ? undefined
          : new Response("WebSocket upgrade failed", { status: 500 });
      }

      return app.fetch(req, server);
    },
    websocket: {
      open(ws) {
        if (ws.data?.channel === "sync") {
          handleSyncWebSocketOpen(ws);
          return;
        }
        handleWebSocketOpen(ws);
      },
      message(ws, message) {
        if (ws.data?.channel === "sync") {
          handleSyncWebSocketMessage(ws, message.toString());
          return;
        }
        handleWebSocketMessage(ws, message.toString());
      },
      close(ws) {
        if (ws.data?.channel === "sync") {
          handleSyncWebSocketClose(ws);
          return;
        }
        handleWebSocketClose(ws);
      },
    },
  });
}
