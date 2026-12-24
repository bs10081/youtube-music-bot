import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { resolveStreamCacheExpiresAt } from "../utils/ytdlp.ts";
import {
  buildNormalizationAudioFilter,
  computeStaticLoudnessGainDb,
} from "../services/player.service.ts";
import {
  __resetSyncServiceForTests,
  getSyncService,
} from "../services/sync.service.ts";
import {
  __resetMusicServiceForTests,
  getMusicService,
} from "../services/music.service.ts";
import { __resetAppCacheStoreForTests } from "../services/app-db.ts";
import {
  __resetRuntimeDependencyCacheForTests,
  getRuntimeDependencyStatusAsync,
} from "../utils/runtime-dependencies.ts";

describe("100x backend optimizations", () => {
  let tempDir = "";

  beforeEach(() => {
    __resetSyncServiceForTests();
    __resetMusicServiceForTests();
    __resetAppCacheStoreForTests();
    __resetRuntimeDependencyCacheForTests();
    tempDir = mkdtempSync(join(tmpdir(), "ymb-opt-test-"));
    process.env.SYNC_STATE_DB_PATH = join(tempDir, "sync-state.sqlite");
    process.env.APP_CACHE_DB_PATH = ":memory:";
  });

  afterEach(() => {
    __resetSyncServiceForTests();
    __resetMusicServiceForTests();
    __resetAppCacheStoreForTests();
    __resetRuntimeDependencyCacheForTests();
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = "";
    }
    delete process.env.SYNC_STATE_DB_PATH;
    delete process.env.APP_CACHE_DB_PATH;
    delete process.env.USE_LEGACY_LOUDNORM;
  });

  test("derives signed stream URL cache TTL (~5.5h) from expire query param", () => {
    const now = 1_700_000_000_000;
    const expireSec = Math.floor(now / 1000) + 6 * 3600;
    const expiresAt = resolveStreamCacheExpiresAt(
      `https://rr1.googlevideo.com/videoplayback?expire=${expireSec}&itag=251`,
      now,
    );
    const ttlMinutes = (expiresAt - now) / 60_000;
    expect(ttlMinutes).toBeGreaterThanOrEqual(320);
    expect(ttlMinutes).toBeLessThanOrEqual(335);
  });

  test("uses zero-AF native cubic LUFS attenuation, limiter-only boost, and safe fallback", () => {
    expect(computeStaticLoudnessGainDb(-13.01)).toBeCloseTo(-0.99, 2);
    expect(computeStaticLoudnessGainDb(-30)).toBe(6); // clamped to +6 dB
    expect(computeStaticLoudnessGainDb(5)).toBe(-16); // clamped to -16 dB

    // 衰減曲目（~95% 曲目）：零 lavfi 濾鏡，交由 mpv 原生混音器以三次方公式套用
    const attenNorm = buildNormalizationAudioFilter(-10.5);
    expect(attenNorm.mode).toBe("native-lufs");
    expect(attenNorm.gainDb).toBe(-3.5);
    expect(attenNorm.filter).toBeNull();

    // 罕見極安靜曲目正向增益：僅掛輕量峰值限制器
    const boostNorm = buildNormalizationAudioFilter(-20);
    expect(boostNorm.mode).toBe("lufs-static");
    expect(boostNorm.gainDb).toBe(6);
    expect(boostNorm.filter).toBe("lavfi=[alimiter=limit=0.95]");

    // 無 LUFS 元資料曲目：純峰值保護（無 192kHz loudnorm 亦無 dynaudnorm 動態抽吸）
    const fallbackNorm = buildNormalizationAudioFilter(null);
    expect(fallbackNorm.mode).toBe("lufs-static");
    expect(fallbackNorm.gainDb).toBeNull();
    expect(fallbackNorm.filter).toBe("lavfi=[alimiter=limit=0.95]");
  });

  test("deduplicates session creation for the same (profileId, deviceId) to prevent session storms", () => {
    const sync = getSyncService();
    const first = sync.createOrResumeSession({
      profileId: "profile-storm",
      profileName: "Storm Guard",
      device: { id: "dev-1", name: "MacBook", kind: "desktop" },
    });
    const second = sync.createOrResumeSession({
      profileId: "profile-storm",
      profileName: "Storm Guard",
      device: { id: "dev-1", name: "MacBook", kind: "desktop" },
    });

    expect(second.sessionId).toBe(first.sessionId);
    expect(second.pairCode).toBe(first.pairCode);
  });

  test("persists library snapshots server-side so offline paired devices sync immediately on reconnect", () => {
    const sync = getSyncService();
    const session = sync.createOrResumeSession({
      profileId: "profile-offline",
      profileName: "Owner",
      device: { id: "dev-a", name: "Mac", kind: "desktop" },
    });

    const payload = {
      profileId: "profile-offline",
      updatedAt: "2026-12-24T00:00:00.000Z",
      favorites: [{ videoId: "dQw4w9WgXcQ" }],
      playlists: [],
      history: [],
      savedMixes: [],
    };
    sync.relaySnapshot(session.sessionId, "dev-a", payload);

    // 模擬伺服器重啟且裝置 A 已離線
    __resetSyncServiceForTests();
    const restarted = getSyncService();
    expect(restarted.getLibraryPayload(session.sessionId)).toEqual(payload);
  });

  test("caches runtime dependency probes asynchronously so repeated lookups take <5ms", async () => {
    const first = await getRuntimeDependencyStatusAsync();
    expect(first.bun.available).toBe(true);

    const t0 = performance.now();
    const second = await getRuntimeDependencyStatusAsync();
    const dt = performance.now() - t0;

    expect(second.cachedAt).toBe(first.cachedAt);
    expect(dt).toBeLessThan(5);
  });

  test("deduplicates concurrent lyrics fetches and avoids permanently caching 5xx failures", async () => {
    const originalFetch = globalThis.fetch;
    let calls = 0;
    let shouldFail = true;

    globalThis.fetch = (async () => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 25));
      if (shouldFail) {
        return new Response("upstream error", { status: 503 });
      }
      return new Response(
        JSON.stringify({ syncedLyrics: "[00:01.00]Hello world" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    try {
      const music = getMusicService();
      // 3 個併發請求同時打向 503：去重後只發 1 次 HTTP，且不寫入負快取
      const failed = await Promise.all([
        music.getLyrics("Transient Song", "Artist X", 200),
        music.getLyrics("Transient Song", "Artist X", 200),
        music.getLyrics("Transient Song", "Artist X", 200),
      ]);
      expect(calls).toBe(1);
      expect(failed[0]).toEqual([]);

      // 上游恢復後再次查詢應可成功抓回並寫入快取
      shouldFail = false;
      const recovered = await music.getLyrics("Transient Song", "Artist X", 200);
      expect(calls).toBe(2);
      expect(recovered).toEqual([{ time: 1, text: "Hello world" }]);

      // 第三次命中快取，不再發 HTTP
      const cached = await music.getLyrics("Transient Song", "Artist X", 200);
      expect(calls).toBe(2);
      expect(cached).toEqual([{ time: 1, text: "Hello world" }]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
