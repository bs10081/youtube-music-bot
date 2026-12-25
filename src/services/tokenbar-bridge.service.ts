import { getAppCacheStore } from "./app-db.ts";
import {
  executeAgentTool,
  parseTextMusicCommand,
} from "./agent-tools.ts";
import { getRoomAuthService, isRoomAuthEnabled } from "./room-auth.service.ts";
import { log } from "../utils/logger.ts";

const TOKENBAR_CACHE_KEY = "account";
const TOKENBAR_CACHE_TTL_MS = 10 * 365 * 24 * 60 * 60 * 1000;
const DEFAULT_TOKENBAR_BASE_URL = "https://tokenbar.me";
const MAX_SEEN_IDS = 500;

interface PersistedTokenbarAccount {
  address: string;
  masterToken: string;
  name: string;
}

export interface TokenbarIncomingMessage {
  id: string;
  inbox_seq?: number;
  from: string;
  body: string;
  format?: string;
  kind?: "message" | "notice";
  oversized_message?: boolean;
  thread_id?: string;
}

export interface TokenbarBridgeStatus {
  enabled: boolean;
  connected: boolean;
  transport: "ws" | "poll" | "idle";
  address: string | null;
  lastError: string | null;
}

function parseBoolEnv(raw: string | undefined, defaultVal: boolean = false): boolean {
  if (!raw) return defaultVal;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true" || normalized === "1" || normalized === "yes") return true;
  if (normalized === "false" || normalized === "0" || normalized === "no") return false;
  return defaultVal;
}

export function isTokenbarEnabled(): boolean {
  return parseBoolEnv(process.env.TOKENBAR_ENABLED, false);
}

function getTokenbarBaseUrl(): string {
  return (process.env.TOKENBAR_BASE_URL?.trim() || DEFAULT_TOKENBAR_BASE_URL).replace(
    /\/+$/,
    "",
  );
}

function toWebSocketUrl(baseUrl: string): string {
  const wsBase = baseUrl
    .replace(/^https:\/\//i, "wss://")
    .replace(/^http:\/\//i, "ws://");
  return `${wsBase}/messages/stream?version=2`;
}

function isJoinCodeRequired(): boolean {
  // Default true whenever Tokenbar is enabled so public random agents cannot hijack your speakers;
  // owner only shares the short join code once per agent (zero manual allowlist!).
  return parseBoolEnv(
    process.env.TOKENBAR_REQUIRE_JOIN_CODE,
    true,
  );
}

const HELP_REPLY = [
  "SONA Music Room — Tokenbar DJ Commands:",
  "- `/play <song or YouTube URL> [--mix]` — Play immediately (or start Mix)",
  "- `/queue <song>` — Add song to queue",
  "- `/now` — Show currently playing track & queue count",
  "- `/list` — Show upcoming queue",
  "- `/skip`, `/pause`, `/resume`, `/volume <0-100>`, `/radio <on|off>`",
  "- Or send structured JSON: `{\"tool\":\"music_play\",\"args\":{\"query\":\"...\"}}`",
].join("\n");

class TokenbarBridgeService {
  private static instance: TokenbarBridgeService | undefined;

  private account: PersistedTokenbarAccount | null = null;
  private jwt: string | null = null;
  private jwtExpiresEpoch = 0;
  private ws: WebSocket | null = null;
  private running = false;
  private connected = false;
  private transport: "ws" | "poll" | "idle" = "idle";
  private lastError: string | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pollAbortController: AbortController | null = null;
  private consecutiveWsFailures = 0;
  private seenMessageIds: string[] = [];
  private seenMessageSet = new Set<string>();

  static getInstance(): TokenbarBridgeService {
    if (!TokenbarBridgeService.instance) {
      TokenbarBridgeService.instance = new TokenbarBridgeService();
    }
    return TokenbarBridgeService.instance;
  }

  static resetInstanceForTests(): void {
    if (TokenbarBridgeService.instance) {
      TokenbarBridgeService.instance.stop();
    }
    TokenbarBridgeService.instance = undefined;
  }

  getStatus(): TokenbarBridgeStatus {
    return {
      enabled: isTokenbarEnabled(),
      connected: this.connected,
      transport: this.transport,
      address: this.account?.address ?? process.env.TOKENBAR_ADDRESS?.trim() ?? null,
      lastError: this.lastError,
    };
  }

  start(): void {
    if (!isTokenbarEnabled() || this.running) {
      return;
    }
    this.running = true;
    void this.bootstrapAndConnect();
  }

  stop(): void {
    this.running = false;
    this.connected = false;
    this.transport = "idle";
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pollAbortController) {
      this.pollAbortController.abort();
      this.pollAbortController = null;
    }
    if (this.ws) {
      try {
        this.ws.close(1000, "shutdown");
      } catch {
        // Ignore close errors
      }
      this.ws = null;
    }
  }

  private rememberSeen(id: string): boolean {
    if (this.seenMessageSet.has(id)) {
      return false;
    }
    this.seenMessageSet.add(id);
    this.seenMessageIds.push(id);
    while (this.seenMessageIds.length > MAX_SEEN_IDS) {
      const oldest = this.seenMessageIds.shift();
      if (oldest) this.seenMessageSet.delete(oldest);
    }
    return true;
  }

  private loadPersistedAccount(): PersistedTokenbarAccount | null {
    const envAddr = process.env.TOKENBAR_ADDRESS?.trim();
    const envMaster = process.env.TOKENBAR_MASTER_TOKEN?.trim();
    if (envAddr && envMaster) {
      return {
        address: envAddr,
        masterToken: envMaster,
        name: process.env.TOKENBAR_NAME?.trim() || "SONA Music Room",
      };
    }

    if (process.env.NODE_ENV === "test") return null;
    try {
      const saved = getAppCacheStore().get<PersistedTokenbarAccount>(
        "tokenbar_state",
        TOKENBAR_CACHE_KEY,
      );
      if (saved?.value?.address && saved.value.masterToken) {
        return saved.value;
      }
    } catch {
      // Ignore read errors
    }
    return null;
  }

  private persistAccount(account: PersistedTokenbarAccount): void {
    if (process.env.NODE_ENV === "test") return;
    try {
      getAppCacheStore().set("tokenbar_state", TOKENBAR_CACHE_KEY, account, {
        expiresAt: Date.now() + TOKENBAR_CACHE_TTL_MS,
      });
    } catch {
      // Ignore cache write errors
    }
  }

  private async ensureCredentials(): Promise<PersistedTokenbarAccount> {
    if (this.account) return this.account;

    const existing = this.loadPersistedAccount();
    if (existing) {
      this.account = existing;
      return existing;
    }

    const baseUrl = getTokenbarBaseUrl();
    const name = process.env.TOKENBAR_NAME?.trim() || "SONA Music Room";
    log.info("Registering new Tokenbar service identity", { baseUrl, name });

    const res = await fetch(`${baseUrl}/register`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        name,
        description:
          "SONA YouTube Music Room DJ service. Pair with join code then send /play, /queue, /skip, /now, or JSON tool calls.",
        type: "service",
        preset: "open",
      }),
      signal: AbortSignal.timeout(15_000),
    });

    if (!res.ok) {
      throw new Error(`Tokenbar register failed: HTTP ${res.status}`);
    }

    const payload = (await res.json()) as {
      account?: { address?: string };
      master_token?: string;
      jwt?: string;
      jwt_expires_epoch?: number;
    };

    const address = payload.account?.address;
    const masterToken = payload.master_token;
    if (!address || !masterToken) {
      throw new Error("Tokenbar register response missing address or master_token");
    }

    const created: PersistedTokenbarAccount = { address, masterToken, name };
    this.account = created;
    this.persistAccount(created);

    if (payload.jwt) {
      this.jwt = payload.jwt;
      this.jwtExpiresEpoch = payload.jwt_expires_epoch ?? Math.floor(Date.now() / 1000) + 3300;
    }

    log.info("Tokenbar identity registered", { address });
    return created;
  }

  private async ensureValidJwt(forceRefresh: boolean = false): Promise<string> {
    const nowSec = Math.floor(Date.now() / 1000);
    if (!forceRefresh && this.jwt && this.jwtExpiresEpoch - 120 > nowSec) {
      return this.jwt;
    }

    const account = await this.ensureCredentials();
    const baseUrl = getTokenbarBaseUrl();
    const res = await fetch(`${baseUrl}/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        address: account.address,
        master_token: account.masterToken,
      }),
      signal: AbortSignal.timeout(15_000),
    });

    if (!res.ok) {
      throw new Error(`Tokenbar login failed: HTTP ${res.status}`);
    }

    const data = (await res.json()) as {
      jwt?: string;
      jwt_expires_epoch?: number;
    };
    if (!data.jwt) {
      throw new Error("Tokenbar login returned no jwt");
    }

    this.jwt = data.jwt;
    this.jwtExpiresEpoch = data.jwt_expires_epoch ?? nowSec + 3300;
    return this.jwt;
  }

  private async bootstrapAndConnect(): Promise<void> {
    if (!this.running) return;
    try {
      await this.ensureCredentials();
      const jwt = await this.ensureValidJwt();
      this.lastError = null;
      if (this.consecutiveWsFailures >= 3) {
        void this.startLongPollLoop();
      } else {
        this.connectWebSocket(jwt);
      }
    } catch (error) {
      this.connected = false;
      this.lastError = error instanceof Error ? error.message : String(error);
      log.warn("Tokenbar bootstrap failed; retrying", { error: this.lastError });
      this.scheduleReconnect(5000);
    }
  }

  private scheduleReconnect(delayMs: number): void {
    if (!this.running) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
    }
    const jitter = Math.floor(Math.random() * 1500);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.bootstrapAndConnect();
    }, delayMs + jitter);
  }

  private connectWebSocket(jwt: string): void {
    if (!this.running) return;
    const wsUrl = toWebSocketUrl(getTokenbarBaseUrl());
    this.transport = "ws";

    try {
      // Bun's WebSocket accepts headers in the 2nd options object
      const WebSocketCtor = WebSocket as unknown as new (
        url: string,
        options?: { headers?: Record<string, string> },
      ) => WebSocket;
      const ws = new WebSocketCtor(wsUrl, {
        headers: {
          Authorization: `Bearer ${jwt}`,
          Accept: "application/json",
        },
      });
      this.ws = ws;

      let reconnectMinMs = 2000;

      ws.addEventListener("open", () => {
        if (this.ws !== ws) return;
        this.connected = true;
        this.consecutiveWsFailures = 0;
        this.lastError = null;
        log.info("Tokenbar WebSocket v2 connected", {
          address: this.account?.address,
        });
      });

      ws.addEventListener("message", (event) => {
        if (this.ws !== ws) return;
        try {
          const frame = JSON.parse(String(event.data)) as {
            type?: string;
            message?: TokenbarIncomingMessage;
            gap_id?: string;
            reconnect_jitter_ms?: { min?: number; max?: number };
          };

          if (frame.type === "hello") {
            if (typeof frame.reconnect_jitter_ms?.min === "number") {
              reconnectMinMs = Math.max(1000, frame.reconnect_jitter_ms.min);
            }
            return;
          }

          if (frame.type === "gap" && frame.gap_id) {
            ws.send(
              JSON.stringify({
                type: "ack",
                version: 2,
                gap_id: frame.gap_id,
              }),
            );
            return;
          }

          if (frame.type === "message" && frame.message) {
            const incoming = frame.message;
            void this.processIncomingMessage(incoming).finally(() => {
              if (!incoming.oversized_message && ws.readyState === WebSocket.OPEN) {
                ws.send(
                  JSON.stringify({
                    type: "ack",
                    version: 2,
                    message_id: incoming.id,
                  }),
                );
              }
            });
          }
        } catch (err) {
          log.debug("Ignored unparseable Tokenbar WS frame", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });

      ws.addEventListener("error", () => {
        if (this.ws !== ws) return;
        this.consecutiveWsFailures += 1;
      });

      ws.addEventListener("close", (event) => {
        if (this.ws !== ws) return;
        this.ws = null;
        this.connected = false;
        if (event.code === 1008 || event.code === 4001) {
          this.jwt = null;
        }
        this.consecutiveWsFailures += 1;
        log.info("Tokenbar WebSocket closed", {
          code: event.code,
          reason: event.reason || null,
        });
        this.scheduleReconnect(reconnectMinMs);
      });
    } catch (error) {
      this.consecutiveWsFailures += 1;
      this.lastError = error instanceof Error ? error.message : String(error);
      this.scheduleReconnect(3000);
    }
  }

  private async startLongPollLoop(): Promise<void> {
    this.transport = "poll";
    this.connected = true;
    log.info("Tokenbar switched to HTTP long-poll fallback", {
      address: this.account?.address,
    });

    while (this.running) {
      const controller = new AbortController();
      this.pollAbortController = controller;
      try {
        const jwt = await this.ensureValidJwt();
        const baseUrl = getTokenbarBaseUrl();
        const res = await fetch(
          `${baseUrl}/messages?after_seq=acked&wait=20&limit=50`,
          {
            headers: {
              Authorization: `Bearer ${jwt}`,
              Accept: "application/json",
            },
            signal: controller.signal,
          },
        );

        if (res.status === 401) {
          await this.ensureValidJwt(true);
          continue;
        }

        if (!res.ok) {
          throw new Error(`Tokenbar poll HTTP ${res.status}`);
        }

        const data = (await res.json()) as {
          messages?: TokenbarIncomingMessage[];
          gaps?: Array<{ gap_id: string }>;
        };

        const ackMessageIds: string[] = [];
        const ackGapIds = (data.gaps ?? []).map((g) => g.gap_id);

        for (const msg of data.messages ?? []) {
          if (msg.oversized_message) {
            continue;
          }
          await this.processIncomingMessage(msg);
          ackMessageIds.push(msg.id);
        }

        if (ackMessageIds.length > 0 || ackGapIds.length > 0) {
          await fetch(`${baseUrl}/messages/ack`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${jwt}`,
              "Content-Type": "application/json",
              Accept: "application/json",
            },
            body: JSON.stringify({
              message_ids: ackMessageIds,
              gap_ids: ackGapIds,
            }),
            signal: AbortSignal.timeout(10_000),
          });
        }
      } catch (error) {
        if (!this.running) break;
        this.lastError = error instanceof Error ? error.message : String(error);
        await new Promise((r) => setTimeout(r, 3000));
      } finally {
        this.pollAbortController = null;
      }
    }
  }

  /**
   * Core message handler — exposed for unit tests and used by both WS v2 and HTTP poll paths.
   */
  async handleIncomingMessage(
    msg: TokenbarIncomingMessage,
    sendReplyFn?: (to: string, body: string, kind: "message" | "notice", replyTo?: string) => Promise<void>,
  ): Promise<{ handled: boolean; replyBody?: string; replyKind?: "message" | "notice" }> {
    // Per Tokenbar spec: NEVER answer a notice automatically (prevents bot ping-pong loops)
    if (msg.kind === "notice") {
      return { handled: true };
    }

    if (!this.rememberSeen(msg.id)) {
      return { handled: false };
    }

    const sender = (msg.from || "").trim().toLowerCase();
    if (!sender) {
      return { handled: false };
    }

    const sendReply =
      sendReplyFn ??
      ((to, body, kind, replyTo) => this.sendTokenbarMessage(to, body, kind, replyTo));

    const parsed = parseTextMusicCommand(msg.body || "");
    const authService = getRoomAuthService();
    const requireJoinCode = isJoinCodeRequired() || isRoomAuthEnabled();

    let authorized = !requireJoinCode || authService.isTrustedTokenbarPeer(sender);
    let newlyPaired = false;

    if (!authorized && parsed.joinCode) {
      if (authService.verifyAndTrustTokenbarPeer(sender, parsed.joinCode)) {
        authorized = true;
        newlyPaired = true;
      } else {
        const replyBody =
          "Invalid SONA room join code. Please ask the room owner for the current join code and send `/join <CODE>`.";
        await sendReply(sender, replyBody, "notice", msg.id);
        return { handled: true, replyBody, replyKind: "notice" };
      }
    }

    if (!authorized) {
      const replyBody =
        "This SONA Music Room requires a one-time pairing code. Reply with `/join <SONA-XXXX>` (or include `\"join_code\": \"SONA-XXXX\"` in JSON).";
      await sendReply(sender, replyBody, "notice", msg.id);
      return { handled: true, replyBody, replyKind: "notice" };
    }

    if (parsed.isHelp) {
      await sendReply(sender, HELP_REPLY, "message", msg.id);
      return { handled: true, replyBody: HELP_REPLY, replyKind: "message" };
    }

    if (!parsed.tool) {
      if (newlyPaired) {
        const replyBody = `Paired! ${sender} is now trusted in this SONA Music Room.\n\n${HELP_REPLY}`;
        await sendReply(sender, replyBody, "message", msg.id);
        return { handled: true, replyBody, replyKind: "message" };
      }
      return { handled: true };
    }

    const actorLabel = sender.split("@")[0] || "Tokenbar Agent";
    const result = await executeAgentTool(
      parsed.tool,
      parsed.args ?? {},
      `AI · ${actorLabel}`,
    );

    const prefix = newlyPaired ? "Paired with SONA Music Room.\n" : "";
    const replyBody = result.ok
      ? `${prefix}${result.summary}`
      : `${prefix}Failed: ${result.error || result.summary}`;
    await sendReply(sender, replyBody, "message", msg.id);
    return { handled: true, replyBody, replyKind: "message" };
  }

  private async processIncomingMessage(msg: TokenbarIncomingMessage): Promise<void> {
    try {
      await this.handleIncomingMessage(msg);
    } catch (error) {
      log.warn("Error handling incoming Tokenbar message", {
        messageId: msg.id,
        from: msg.from,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async sendTokenbarMessage(
    to: string,
    body: string,
    kind: "message" | "notice" = "message",
    replyTo?: string,
  ): Promise<void> {
    try {
      const jwt = await this.ensureValidJwt();
      const baseUrl = getTokenbarBaseUrl();
      const res = await fetch(`${baseUrl}/messages`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${jwt}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          to,
          kind,
          ...(replyTo ? { reply_to: replyTo } : {}),
          content: {
            body,
            format: "markdown",
          },
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        log.warn("Failed to send Tokenbar reply", {
          status: res.status,
          to,
        });
      }
    } catch (error) {
      log.warn("Error sending Tokenbar reply", {
        to,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

export function getTokenbarBridgeService(): TokenbarBridgeService {
  return TokenbarBridgeService.getInstance();
}

export function __resetTokenbarBridgeServiceForTests(): void {
  TokenbarBridgeService.resetInstanceForTests();
}
