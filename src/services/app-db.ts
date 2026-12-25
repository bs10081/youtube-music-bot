import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { Database } from "bun:sqlite";

const SCHEMA_VERSION = 1;

function getDefaultCacheDbPath(): string {
  if (process.env.APP_CACHE_DB_PATH?.trim()) {
    return process.env.APP_CACHE_DB_PATH.trim();
  }

  if (process.env.NODE_ENV === "production") {
    return "/data/app-cache.sqlite";
  }

  return join(process.cwd(), ".data", "app-cache.sqlite");
}

export type CacheNamespace =
  | "stream_url"
  | "lyrics"
  | "discover_feed"
  | "track_loudness"
  | "track_bpm"
  | "artist_resolve"
  | "playback_output_mode"
  | "room_auth"
  | "tokenbar_state"
  | "radio_state";

export interface PersistentCacheRecord<T> {
  value: T;
  expiresAt: number;
  softExpiresAt: number;
  updatedAt: number;
}

class AppCacheStore {
  private static instance: AppCacheStore | undefined;
  private readonly db: Database;

  private constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new Database(dbPath, { create: true });
    this.initialize();
  }

  static getInstance(): AppCacheStore {
    if (!AppCacheStore.instance) {
      // 單元測試預設使用記憶體 DB，避免污染本機 .data 目錄或相互干擾
      const isTest =
        process.env.NODE_ENV === "test" ||
        process.env.BUN_TEST === "1" ||
        typeof process.env.VITEST !== "undefined";
      const path =
        process.env.APP_CACHE_DB_PATH?.trim() ||
        (isTest ? ":memory:" : getDefaultCacheDbPath());
      AppCacheStore.instance = new AppCacheStore(path);
    }
    return AppCacheStore.instance;
  }

  static resetForTests(): void {
    AppCacheStore.instance?.close();
    AppCacheStore.instance = undefined;
  }

  private initialize(): void {
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA temp_store = MEMORY;");

    const currentVersion =
      (this.db.query("PRAGMA user_version").get() as { user_version?: number } | null)
        ?.user_version ?? 0;

    if (currentVersion < SCHEMA_VERSION) {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS kv_cache (
          namespace TEXT NOT NULL,
          cache_key TEXT NOT NULL,
          value_json TEXT NOT NULL,
          expires_at INTEGER NOT NULL,
          soft_expires_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (namespace, cache_key)
        );
        CREATE INDEX IF NOT EXISTS idx_kv_cache_expires
          ON kv_cache (expires_at);
      `);
      this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
    }

    // 啟動時清除已過期條目（有索引，毫秒級）
    this.pruneExpired();
  }

  get<T>(
    namespace: CacheNamespace,
    key: string,
    nowMs: number = Date.now(),
  ): PersistentCacheRecord<T> | null {
    const row = this.db
      .query(
        `SELECT value_json, expires_at, soft_expires_at, updated_at
           FROM kv_cache
          WHERE namespace = ?1 AND cache_key = ?2`,
      )
      .get(namespace, key) as {
      value_json: string;
      expires_at: number;
      soft_expires_at: number;
      updated_at: number;
    } | null;

    if (!row) {
      return null;
    }

    if (row.expires_at <= nowMs) {
      this.delete(namespace, key);
      return null;
    }

    try {
      return {
        value: JSON.parse(row.value_json) as T,
        expiresAt: row.expires_at,
        softExpiresAt: row.soft_expires_at,
        updatedAt: row.updated_at,
      };
    } catch {
      this.delete(namespace, key);
      return null;
    }
  }

  set<T>(
    namespace: CacheNamespace,
    key: string,
    value: T,
    options: { expiresAt: number; softExpiresAt?: number },
    nowMs: number = Date.now(),
  ): void {
    const softExpiresAt = options.softExpiresAt ?? options.expiresAt;
    this.db
      .query(
        `INSERT INTO kv_cache (
           namespace, cache_key, value_json, expires_at, soft_expires_at, updated_at
         )
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(namespace, cache_key) DO UPDATE SET
           value_json = excluded.value_json,
           expires_at = excluded.expires_at,
           soft_expires_at = excluded.soft_expires_at,
           updated_at = excluded.updated_at`,
      )
      .run(
        namespace,
        key,
        JSON.stringify(value),
        options.expiresAt,
        softExpiresAt,
        nowMs,
      );
  }

  delete(namespace: CacheNamespace, key: string): void {
    this.db
      .query("DELETE FROM kv_cache WHERE namespace = ?1 AND cache_key = ?2")
      .run(namespace, key);
  }

  pruneExpired(nowMs: number = Date.now()): number {
    const result = this.db
      .query("DELETE FROM kv_cache WHERE expires_at <= ?1")
      .run(nowMs);
    return result.changes;
  }

  close(): void {
    this.db.close();
  }
}

export function getAppCacheStore(): AppCacheStore {
  return AppCacheStore.getInstance();
}

export function __resetAppCacheStoreForTests(): void {
  AppCacheStore.resetForTests();
}
