import { existsSync } from "node:fs";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { serveStatic } from "hono/bun";
import api from "./routes/api.ts";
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

type SocketData = {
  channel: "playback" | "sync";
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

// API 路由優先於靜態資源與 SPA fallback
app.route("/api", api);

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

  const configuredPort = Number.parseInt(process.env.PORT || "3000", 10);
  const port = Number.isFinite(configuredPort) ? configuredPort : 3000;
  const hostname = process.env.HOST?.trim() || undefined;

  return Bun.serve<SocketData>({
    port,
    hostname,
    fetch(req, server) {
      const url = new URL(req.url);
      if (url.pathname === "/ws") {
        const success = server.upgrade(req, {
          data: { channel: "playback" } satisfies SocketData,
        });
        return success
          ? undefined
          : new Response("WebSocket upgrade failed", { status: 500 });
      }

      if (url.pathname === "/ws/sync") {
        const success = server.upgrade(req, {
          data: { channel: "sync" } satisfies SocketData,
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
