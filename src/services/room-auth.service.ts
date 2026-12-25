import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { RoomRole } from "../types/index.ts";
import { getAppCacheStore } from "./app-db.ts";
import { log } from "../utils/logger.ts";

export const ROOM_AUTH_COOKIE_NAME = "sona_room_token";
const ROOM_AUTH_CACHE_KEY = "credentials";
const ROOM_AUTH_TTL_MS = 10 * 365 * 24 * 60 * 60 * 1000;
const JOIN_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export type RotatableTokenKind =
  | "dj"
  | "listener"
  | "agent"
  | "joinCode"
  | "trustedPeers";

export interface RoomAuthSession {
  authEnabled: boolean;
  role: RoomRole | null;
  canQueue: boolean;
  canControl: boolean;
  isAdmin: boolean;
}

export interface RoomShareBundle {
  authEnabled: boolean;
  roomPasscode: string | null;
  djToken: string;
  listenerToken: string;
  agentKey: string;
  agentJoinCode: string;
  trustedTokenbarPeers: string[];
  adminKeyConfiguredByEnv: boolean;
  agentKeyConfiguredByEnv: boolean;
}

interface PersistedRoomAuthState {
  adminKey: string;
  djToken: string;
  listenerToken: string;
  agentKey: string;
  agentJoinCode: string;
  trustedTokenbarPeers: string[];
}

function parseBoolEnv(raw: string | undefined): boolean {
  if (!raw) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === "true" || normalized === "1" || normalized === "yes";
}

export function isRoomAuthEnabled(): boolean {
  return parseBoolEnv(process.env.ROOM_AUTH_ENABLED);
}

function generateSecretToken(prefix: string): string {
  return `${prefix}_${randomBytes(16).toString("hex")}`;
}

function generateJoinCode(): string {
  const bytes = randomBytes(4);
  let suffix = "";
  for (let i = 0; i < 4; i++) {
    suffix += JOIN_CODE_ALPHABET[bytes[i]! % JOIN_CODE_ALPHABET.length]!;
  }
  return `SONA-${suffix}`;
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function safeTokenEquals(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  return timingSafeEqual(sha256(a), sha256(b));
}

export function parseCookieHeader(
  cookieHeader: string | null | undefined,
  name: string,
): string | null {
  if (!cookieHeader) return null;
  const parts = cookieHeader.split(";");
  for (const part of parts) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      const value = part.slice(idx + 1).trim();
      try {
        return decodeURIComponent(value);
      } catch {
        return value;
      }
    }
  }
  return null;
}

export function extractTokenFromRequest(req: Request): string | null {
  const authHeader = req.headers.get("authorization");
  if (authHeader) {
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (match?.[1]?.trim()) {
      return match[1].trim();
    }
  }

  const xApiKey = req.headers.get("x-api-key")?.trim();
  if (xApiKey) {
    return xApiKey;
  }

  const url = new URL(req.url);
  const queryToken =
    url.searchParams.get("token")?.trim() ||
    url.searchParams.get("key")?.trim() ||
    url.searchParams.get("join")?.trim();
  if (queryToken) {
    return queryToken;
  }

  return parseCookieHeader(req.headers.get("cookie"), ROOM_AUTH_COOKIE_NAME);
}

export function buildAuthCookieHeader(
  token: string,
  req: Request,
  options?: { clear?: boolean },
): string {
  const proto =
    req.headers.get("x-forwarded-proto")?.toLowerCase() ||
    new URL(req.url).protocol.replace(":", "");
  const secureFlag = proto === "https" ? "; Secure" : "";
  if (options?.clear) {
    return `${ROOM_AUTH_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureFlag}`;
  }
  const encoded = encodeURIComponent(token);
  return `${ROOM_AUTH_COOKIE_NAME}=${encoded}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000${secureFlag}`;
}

export function canRolePerform(
  role: RoomRole | null,
  required: "listener" | "dj" | "agent" | "admin",
): boolean {
  if (!role) return false;
  if (role === "admin") return true;
  if (required === "listener") {
    return role === "listener" || role === "dj" || role === "agent";
  }
  if (required === "dj") {
    return role === "dj" || role === "agent";
  }
  if (required === "agent") {
    return role === "agent";
  }
  return false;
}

class RoomAuthService {
  private static instance: RoomAuthService | undefined;
  private state: PersistedRoomAuthState;

  private constructor() {
    this.state = this.loadOrInitializeState();
  }

  static getInstance(): RoomAuthService {
    if (!RoomAuthService.instance) {
      RoomAuthService.instance = new RoomAuthService();
    }
    return RoomAuthService.instance;
  }

  static resetInstanceForTests(): void {
    RoomAuthService.instance = undefined;
  }

  private loadOrInitializeState(): PersistedRoomAuthState {
    if (process.env.NODE_ENV !== "test") {
      try {
        const saved = getAppCacheStore().get<PersistedRoomAuthState>(
          "room_auth",
          ROOM_AUTH_CACHE_KEY,
        );
        if (saved?.value?.adminKey && saved.value.djToken && saved.value.listenerToken) {
          return {
            adminKey: saved.value.adminKey,
            djToken: saved.value.djToken,
            listenerToken: saved.value.listenerToken,
            agentKey: saved.value.agentKey || generateSecretToken("sona_ag"),
            agentJoinCode: saved.value.agentJoinCode || generateJoinCode(),
            trustedTokenbarPeers: Array.isArray(saved.value.trustedTokenbarPeers)
              ? saved.value.trustedTokenbarPeers
              : [],
          };
        }
      } catch {
        // Fall through to generate fresh credentials
      }
    }

    const fresh: PersistedRoomAuthState = {
      adminKey: generateSecretToken("sona_adm"),
      djToken: generateSecretToken("sona_dj"),
      listenerToken: generateSecretToken("sona_ls"),
      agentKey: generateSecretToken("sona_ag"),
      agentJoinCode: generateJoinCode(),
      trustedTokenbarPeers: [],
    };
    this.persistState(fresh);

    if (isRoomAuthEnabled() && !process.env.ROOM_ADMIN_KEY?.trim()) {
      log.warn(
        "ROOM_AUTH_ENABLED=true without ROOM_ADMIN_KEY; generated initial admin key (save this key to sign in as Owner)",
        { adminKey: fresh.adminKey },
      );
    }

    return fresh;
  }

  private persistState(next: PersistedRoomAuthState): void {
    if (process.env.NODE_ENV === "test") return;
    try {
      getAppCacheStore().set("room_auth", ROOM_AUTH_CACHE_KEY, next, {
        expiresAt: Date.now() + ROOM_AUTH_TTL_MS,
      });
    } catch {
      // Ignore cache write errors
    }
  }

  getEffectiveAdminKey(): string {
    return process.env.ROOM_ADMIN_KEY?.trim() || this.state.adminKey;
  }

  getEffectiveAgentKey(): string {
    return process.env.AGENT_API_TOKEN?.trim() || this.state.agentKey;
  }

  getEffectiveJoinCode(): string {
    return (
      process.env.AGENT_JOIN_CODE?.trim().toUpperCase() ||
      this.state.agentJoinCode
    );
  }

  getEffectiveRoomPasscode(): string | null {
    const raw = process.env.ROOM_PASSCODE?.trim();
    return raw && raw.length > 0 ? raw : null;
  }

  resolveRoleFromToken(token: string | null | undefined): RoomRole | null {
    const trimmed = token?.trim();
    if (!trimmed) return null;

    if (safeTokenEquals(trimmed, this.getEffectiveAdminKey())) {
      return "admin";
    }
    if (safeTokenEquals(trimmed, this.getEffectiveAgentKey())) {
      return "agent";
    }
    if (safeTokenEquals(trimmed, this.state.djToken)) {
      return "dj";
    }
    const roomPasscode = this.getEffectiveRoomPasscode();
    if (
      roomPasscode &&
      safeTokenEquals(trimmed.toLowerCase(), roomPasscode.toLowerCase())
    ) {
      return "dj";
    }
    if (safeTokenEquals(trimmed, this.state.listenerToken)) {
      return "listener";
    }
    return null;
  }

  resolveRequestRole(req: Request): RoomRole | null {
    if (!isRoomAuthEnabled()) {
      return "admin";
    }
    const token = extractTokenFromRequest(req);
    return this.resolveRoleFromToken(token);
  }

  /**
   * For /mcp requests:
   * - If ROOM_AUTH_ENABLED=true -> requires "agent" or "admin" token.
   * - If ROOM_AUTH_ENABLED=false but AGENT_API_TOKEN is explicitly configured -> requires matching AGENT_API_TOKEN or admin key.
   * - Otherwise (open LAN mode) -> allowed as "agent".
   */
  resolveMcpRole(req: Request): RoomRole | null {
    const explicitAgentToken = process.env.AGENT_API_TOKEN?.trim();
    if (!isRoomAuthEnabled() && !explicitAgentToken) {
      return "agent";
    }

    const token = extractTokenFromRequest(req);
    const role = this.resolveRoleFromToken(token);
    if (role === "admin" || role === "agent") {
      return role;
    }
    return null;
  }

  getSessionForRequest(req: Request): RoomAuthSession {
    const authEnabled = isRoomAuthEnabled();
    const role = this.resolveRequestRole(req);
    return {
      authEnabled,
      role,
      canQueue: canRolePerform(role, "dj"),
      canControl: canRolePerform(role, "dj"),
      isAdmin: canRolePerform(role, "admin"),
    };
  }

  getShareBundle(): RoomShareBundle {
    return {
      authEnabled: isRoomAuthEnabled(),
      roomPasscode: this.getEffectiveRoomPasscode(),
      djToken: this.state.djToken,
      listenerToken: this.state.listenerToken,
      agentKey: this.getEffectiveAgentKey(),
      agentJoinCode: this.getEffectiveJoinCode(),
      trustedTokenbarPeers: [...this.state.trustedTokenbarPeers],
      adminKeyConfiguredByEnv: Boolean(process.env.ROOM_ADMIN_KEY?.trim()),
      agentKeyConfiguredByEnv: Boolean(process.env.AGENT_API_TOKEN?.trim()),
    };
  }

  rotate(kind: RotatableTokenKind): RoomShareBundle {
    switch (kind) {
      case "dj":
        this.state.djToken = generateSecretToken("sona_dj");
        break;
      case "listener":
        this.state.listenerToken = generateSecretToken("sona_ls");
        break;
      case "agent":
        this.state.agentKey = generateSecretToken("sona_ag");
        break;
      case "joinCode":
        this.state.agentJoinCode = generateJoinCode();
        break;
      case "trustedPeers":
        this.state.trustedTokenbarPeers = [];
        break;
    }
    this.persistState(this.state);
    return this.getShareBundle();
  }

  isTrustedTokenbarPeer(address: string): boolean {
    const normalized = address.trim().toLowerCase();
    if (!normalized) return false;
    return this.state.trustedTokenbarPeers.includes(normalized);
  }

  verifyAndTrustTokenbarPeer(address: string, candidateCode: string): boolean {
    const normalizedAddr = address.trim().toLowerCase();
    const normalizedCode = candidateCode.trim().toUpperCase();
    if (!normalizedAddr || !normalizedCode) return false;

    if (!safeTokenEquals(normalizedCode, this.getEffectiveJoinCode())) {
      return false;
    }

    if (!this.state.trustedTokenbarPeers.includes(normalizedAddr)) {
      this.state.trustedTokenbarPeers.push(normalizedAddr);
      this.persistState(this.state);
      log.info("Trusted new Tokenbar peer via join code handshake", {
        peer: normalizedAddr,
      });
    }
    return true;
  }

  revokeTokenbarPeer(address: string): RoomShareBundle {
    const normalized = address.trim().toLowerCase();
    this.state.trustedTokenbarPeers = this.state.trustedTokenbarPeers.filter(
      (p) => p !== normalized,
    );
    this.persistState(this.state);
    return this.getShareBundle();
  }
}

export function getRoomAuthService(): RoomAuthService {
  return RoomAuthService.getInstance();
}

export function __resetRoomAuthServiceForTests(): void {
  RoomAuthService.resetInstanceForTests();
}
