import { Hono } from "hono";
import {
  AGENT_TOOL_DEFINITIONS,
  executeAgentTool,
} from "../services/agent-tools.ts";
import { getRoomAuthService } from "../services/room-auth.service.ts";
import { getAppMetadata } from "../utils/app-metadata.ts";

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

const DEFAULT_PROTOCOL_VERSION = "2025-03-26";

const mcp = new Hono();

async function handleSingleRpc(
  payload: JsonRpcRequest,
): Promise<JsonRpcResponse | null> {
  const id = payload.id ?? null;
  const method = payload.method;

  if (!method || typeof method !== "string") {
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32600, message: "Invalid Request: method is required" },
    };
  }

  // Notifications have no id and expect no JSON-RPC response body
  if (method === "notifications/initialized" || method.startsWith("notifications/")) {
    return null;
  }

  switch (method) {
    case "initialize": {
      const clientVersion =
        typeof payload.params?.protocolVersion === "string"
          ? payload.params.protocolVersion
          : DEFAULT_PROTOCOL_VERSION;
      const meta = getAppMetadata();
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: clientVersion,
          capabilities: {
            tools: {
              listChanged: false,
            },
          },
          serverInfo: {
            name: "sona-music-room",
            version: meta.appVersion,
          },
          instructions:
            "SONA Music Room controls a live YouTube Music playback deck. Use music_search, music_play, music_queue_add, music_control, music_radio, and music_now_playing to DJ the room.",
        },
      };
    }

    case "ping":
      return {
        jsonrpc: "2.0",
        id,
        result: {},
      };

    case "tools/list":
      return {
        jsonrpc: "2.0",
        id,
        result: {
          tools: AGENT_TOOL_DEFINITIONS,
        },
      };

    case "tools/call": {
      const name =
        typeof payload.params?.name === "string"
          ? payload.params.name.trim()
          : "";
      const args =
        payload.params?.arguments &&
        typeof payload.params.arguments === "object"
          ? (payload.params.arguments as Record<string, unknown>)
          : {};

      if (!name) {
        return {
          jsonrpc: "2.0",
          id,
          error: {
            code: -32602,
            message: "Invalid params: tool name is required",
          },
        };
      }

      const execution = await executeAgentTool(name, args, "MCP Agent");
      return {
        jsonrpc: "2.0",
        id,
        result: {
          isError: !execution.ok,
          content: [
            {
              type: "text",
              text: execution.ok
                ? JSON.stringify(
                    {
                      summary: execution.summary,
                      data: execution.data,
                    },
                    null,
                    2,
                  )
                : `Error: ${execution.error || execution.summary}`,
            },
          ],
          structuredContent: execution,
        },
      };
    }

    default:
      return {
        jsonrpc: "2.0",
        id,
        error: {
          code: -32601,
          message: `Method not found: ${method}`,
        },
      };
  }
}

mcp.use("*", async (c, next) => {
  if (c.req.method === "OPTIONS") {
    await next();
    return;
  }

  const role = getRoomAuthService().resolveMcpRole(c.req.raw);
  if (!role) {
    return c.json(
      {
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32001,
          message:
            "Unauthorized: supply Authorization: Bearer <AGENT_API_TOKEN> or ?key=<AGENT_API_TOKEN>",
        },
      },
      401,
    );
  }

  await next();
});

mcp.get("/", (c) => {
  const meta = getAppMetadata();
  return c.json({
    name: "sona-music-room",
    version: meta.appVersion,
    transport: "streamable-http",
    protocol: "MCP JSON-RPC 2.0",
    endpoint: "/mcp",
    tools: AGENT_TOOL_DEFINITIONS.map((t) => t.name),
  });
});

mcp.post("/", async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json<JsonRpcResponse>(
      {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error: invalid JSON" },
      },
      400,
    );
  }

  if (Array.isArray(body)) {
    const responses: JsonRpcResponse[] = [];
    for (const item of body) {
      const res = await handleSingleRpc(item as JsonRpcRequest);
      if (res) responses.push(res);
    }
    if (responses.length === 0) {
      return c.body(null, 202);
    }
    return c.json(responses, 200);
  }

  if (!body || typeof body !== "object") {
    return c.json<JsonRpcResponse>(
      {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid Request" },
      },
      400,
    );
  }

  const response = await handleSingleRpc(body as JsonRpcRequest);
  if (!response) {
    return c.body(null, 202);
  }
  return c.json(response, 200);
});

export default mcp;
