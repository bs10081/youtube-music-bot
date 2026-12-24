import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Track } from "../types/index.ts";
import {
  __resetMusicServiceForTests,
  getMusicService,
  normalizeMixTracks,
} from "../services/music.service.ts";
import {
  __resetPlayerServiceForTests,
  computeEffectiveSessionVolume,
  getPlayerService,
} from "../services/player.service.ts";
import {
  __resetQueueServiceForTests,
  getQueueService,
} from "../services/queue.service.ts";
import { selectRadioCandidates } from "../services/radio.helpers.ts";

type Restorable = { target: Record<string, unknown>; key: string; original: unknown };
const restores: Restorable[] = [];
const originalFetch = globalThis.fetch;

function stubMethod<T extends object, K extends keyof T>(
  target: T,
  key: K,
  replacement: T[K],
): void {
  restores.push({
    target: target as Record<string, unknown>,
    key: key as string,
    original: target[key],
  });
  target[key] = replacement;
}

function restoreAll(): void {
  while (restores.length > 0) {
    const r = restores.pop()!;
    r.target[r.key] = r.original;
  }
  globalThis.fetch = originalFetch;
}

describe("Loudness Balance 100x + Radio Engine 2.0", () => {
  beforeEach(() => {
    restoreAll();
    __resetMusicServiceForTests();
    __resetPlayerServiceForTests();
    __resetQueueServiceForTests();
  });

  afterEach(() => {
    restoreAll();
    __resetMusicServiceForTests();
    __resetPlayerServiceForTests();
    __resetQueueServiceForTests();
  });

  test("computeEffectiveSessionVolume matches exact dB gain under mpv cubic volume law", () => {
    const base = 70;
    // -6.0206 dB = exact half amplitude (0.5x)
    const vEff = computeEffectiveSessionVolume(base, -6.0206, true);
    const amplitudeRatio = Math.pow(vEff / base, 3);
    expect(amplitudeRatio).toBeCloseTo(0.5, 2);

    // Disabled normalization returns exact base volume
    expect(computeEffectiveSessionVolume(base, -7.49, false)).toBe(70);

    // +6.0206 dB = exact double amplitude (2.0x)
    const vBoost = computeEffectiveSessionVolume(50, 6.0206, true);
    expect(Math.pow(vBoost / 50, 3)).toBeCloseTo(2.0, 2);
  });

  test("getTrackLoudness caches forever in SQLite and stays decoupled from L1 stream circuit breaker", async () => {
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response(
        JSON.stringify({
          playabilityStatus: { status: "OK" },
          playerConfig: {
            audioConfig: {
              trackAbsoluteLoudnessLkfs: -6.51,
              perceptualLoudnessDb: -6.51,
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const music = getMusicService();
    const first = await music.getTrackLoudness("mMEwJ0wLNnE");
    expect(first.loudnessLkfs).toBe(-6.51);
    expect(fetchCalls).toBe(1);

    // Second call hits memory cache (0 HTTP)
    const second = await music.getTrackLoudness("mMEwJ0wLNnE");
    expect(second.loudnessLkfs).toBe(-6.51);
    expect(fetchCalls).toBe(1);
  });

  test("normalizeMixTracks preserves official 544x544 YTM square thumbnails, artistId, and album", () => {
    const tracks = normalizeMixTracks(
      [
        {
          video_id: "song-1",
          title: "Tsukikage",
          artists: [{ name: "Ariabl'eyeS", channel_id: "UCg1HJZAkhEpXfwh5RnYA6Ag" }],
          album: { id: "MPREb_92kPtSLqFWK", name: "Tsukikage no Majo Ivy" },
          thumbnail: [
            { url: "https://yt3.googleusercontent.com/small=w120-h120", width: 120, height: 120 },
            { url: "https://yt3.googleusercontent.com/large=w544-h544-l90-rj", width: 544, height: 544 },
          ],
          duration: { seconds: 240 },
        },
      ],
      "seed-1",
      10,
    );

    expect(tracks).toEqual([
      {
        videoId: "song-1",
        title: "Tsukikage",
        artist: "Ariabl'eyeS",
        artistId: "UCg1HJZAkhEpXfwh5RnYA6Ag",
        album: { id: "MPREb_92kPtSLqFWK", name: "Tsukikage no Majo Ivy" },
        thumbnail: "https://yt3.googleusercontent.com/large=w544-h544-l90-rj",
        duration: 240,
      },
    ]);
  });

  test("selectRadioCandidates enforces artist cooldown, official song priority, and abnormal duration guard", () => {
    const pool: Track[] = [
      { videoId: "short-clip", title: "Teaser", artist: "Artist B", duration: 20 },
      { videoId: "mega-mix", title: "3 Hour Study", artist: "Artist C", duration: 3600 },
      { videoId: "same-art-1", title: "Dup 1", artist: "Artist A", duration: 200, thumbnail: "https://lh3.googleusercontent.com/a" },
      { videoId: "mv-b", title: "MV B", artist: "Artist B", duration: 210, thumbnail: "https://i.ytimg.com/vi/mv-b/mqdefault.jpg" },
      { videoId: "official-b", title: "Official B", artist: "Artist B", duration: 210, thumbnail: "https://yt3.googleusercontent.com/b", album: { id: "MPRE1", name: "Album B" } },
      { videoId: "official-c", title: "Official C", artist: "Artist C", duration: 220, thumbnail: "https://yt3.googleusercontent.com/c", album: { id: "MPRE2", name: "Album C" } },
    ];

    const picked = selectRadioCandidates(pool, new Set(), [], 2, {
      recentArtistKeys: ["name:artist a"],
      filterAbnormalDuration: true,
      preferOfficialMusic: true,
    });

    // Shorts & mega-mix filtered; Artist A deferred by cooldown; Official B & C picked ahead of MV B
    expect(picked.map((t) => t.videoId)).toEqual(["official-b", "official-c"]);
  });

  test("RadioCandidatePool reuses 1 fetch across multiple refills and auto-skips broken radio tracks", async () => {
    const queueService = getQueueService();
    const playerService = getPlayerService();
    const musicService = getMusicService();

    let mixFetches = 0;
    const playedIds: string[] = [];

    const bigPool: Track[] = Array.from({ length: 25 }, (_, i) => ({
      videoId: `pool-${i + 1}`,
      title: `Track ${i + 1}`,
      artist: `Artist ${i + 1}`,
      duration: 200,
      thumbnail: `https://yt3.googleusercontent.com/art-${i + 1}=w544-h544`,
    }));

    stubMethod(playerService, "isCurrentlyPlaying", () => false);
    stubMethod(playerService, "stop", () => {});
    stubMethod(playerService, "play", async () => {
      throw new Error("mpv fallback failed");
    });
    stubMethod(playerService, "playUrl", async (_url: string, opts?: { trackId?: string | null }) => {
      // Simulate pool-1 being region-locked / dead
      if (opts?.trackId === "pool-1") {
        throw new Error("Region blocked");
      }
      if (opts?.trackId) playedIds.push(opts.trackId);
    });
    stubMethod(musicService, "getMixTracks", async () => {
      mixFetches += 1;
      return bigPool;
    });
    stubMethod(musicService, "getStreamUrl", async (videoId: string) => ({
      url: `https://stream/${videoId}`,
      source: "youtubei" as const,
      loudnessLkfs: -8.5,
    }));
    stubMethod(musicService, "getTrackLoudness", async () => ({
      loudnessLkfs: -8.5,
      loudnessDb: 5.5,
    }));
    stubMethod(musicService, "getLyrics", async () => []);

    await queueService.addToQueue({
      videoId: "seed-manual",
      title: "Seed Manual",
      artist: "Seed Artist",
      duration: 200,
    });
    queueService.enableRadio();
    // Wait for initial pool hydration
    await new Promise((r) => setTimeout(r, 20));
    expect(mixFetches).toBe(1);

    // Advance past seed-manual -> pool-1 fails -> auto-skips & plays pool-2 without stalling!
    await queueService.playNext();
    expect(queueService.getState().currentTrack?.videoId).toBe("pool-2");
    expect(playedIds).toEqual(["seed-manual", "pool-2"]);

    // Advance 2 more tracks -> refills from local 18-track pool with ZERO extra getMixTracks calls!
    await queueService.playNext();
    await queueService.playNext();
    expect(mixFetches).toBe(1);
    expect(queueService.getState().currentTrack?.videoId).toBe("pool-4");
  });

  test("Smart Preload Diff does not kill standby mpv when non-head queue items are reordered or removed", async () => {
    const queueService = getQueueService();
    const playerService = getPlayerService();
    const musicService = getMusicService();

    let cancelPreloadCalls = 0;
    const state = { preloadedId: null as string | null };

    stubMethod(playerService, "isCurrentlyPlaying", () => true);
    stubMethod(playerService, "isTrackPreloaded", (id: string) => state.preloadedId === id);
    stubMethod(playerService, "getPreloadedTrackId", () => state.preloadedId);
    stubMethod(playerService, "cancelPreload", () => {
      cancelPreloadCalls += 1;
      state.preloadedId = null;
    });
    stubMethod(playerService, "preloadUrl", async (id: string) => {
      state.preloadedId = id;
      return true;
    });
    stubMethod(playerService, "playUrl", async () => {});
    stubMethod(musicService, "getStreamUrl", async (videoId: string) => ({
      url: `https://stream/${videoId}`,
      source: "youtubei" as const,
      loudnessLkfs: -10,
    }));
    stubMethod(musicService, "getLyrics", async () => []);

    // Add 3 tracks while playing
    await queueService.addToQueue({ videoId: "q-1", title: "Q1", artist: "A1", duration: 200 });
    await queueService.addToQueue({ videoId: "q-2", title: "Q2", artist: "A2", duration: 200 });
    await queueService.addToQueue({ videoId: "q-3", title: "Q3", artist: "A3", duration: 200 });
    await new Promise((r) => setTimeout(r, 20));
    expect(state.preloadedId).toBe("q-1");

    // Reorder q-2 and q-3 (queue[0] is STILL q-1!) -> MUST NOT cancel standby preload!
    queueService.reorderQueue(1, 2);
    // Remove q-2 (index 2, queue[0] is STILL q-1!) -> MUST NOT cancel standby preload!
    queueService.removeFromQueue(2);
    await new Promise((r) => setTimeout(r, 20));

    expect(cancelPreloadCalls).toBe(0);
    expect(state.preloadedId).toBe("q-1");
  });
});
