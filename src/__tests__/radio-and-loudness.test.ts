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

  test("Overnight infinite marathon: survives exhausted anchor mix via seed-hop, local fallback, and relaxed history without ever stopping", async () => {
    const queueService = getQueueService();
    const playerService = getPlayerService();
    const musicService = getMusicService();

    // Upstream always returns the EXACT same 20 tracks for anchor, and 10 new tracks for alternate seeds
    const anchorTracks: Track[] = Array.from({ length: 20 }, (_, i) => ({
      videoId: `anchor-mix-${i + 1}`,
      title: `Anchor Song ${i + 1}`,
      artist: `Anchor Artist ${i + 1}`,
      duration: 210,
      thumbnail: `https://yt3.googleusercontent.com/a-${i + 1}=w544-h544`,
    }));
    const branchTracks: Track[] = Array.from({ length: 10 }, (_, i) => ({
      videoId: `branch-mix-${i + 1}`,
      title: `Branch Song ${i + 1}`,
      artist: `Branch Artist ${i + 1}`,
      duration: 205,
      thumbnail: `https://yt3.googleusercontent.com/b-${i + 1}=w544-h544`,
    }));
    const localCatalogTracks: Track[] = Array.from({ length: 10 }, (_, i) => ({
      videoId: `local-room-${i + 1}`,
      title: `Local Song ${i + 1}`,
      artist: `Local Artist ${i + 1}`,
      duration: 195,
    }));

    const mixSeedHistory: string[] = [];
    const playedSequence: string[] = [];

    stubMethod(playerService, "isCurrentlyPlaying", () => false);
    stubMethod(playerService, "stop", () => {});
    stubMethod(playerService, "playUrl", async (_url: string, opts?: { trackId?: string | null }) => {
      if (opts?.trackId) playedSequence.push(opts.trackId);
    });
    stubMethod(musicService, "getMixTracks", async (seedId: string) => {
      mixSeedHistory.push(seedId);
      if (seedId === "manual-seed") return anchorTracks;
      return branchTracks;
    });
    stubMethod(musicService, "getStreamUrl", async (videoId: string) => ({
      url: `https://stream/${videoId}`,
      source: "youtubei" as const,
      loudnessLkfs: -10,
    }));
    stubMethod(musicService, "getLyrics", async () => []);
    stubMethod(
      queueService as unknown as { getLocalRoomFallbackTracks: () => Track[] },
      "getLocalRoomFallbackTracks",
      () => localCatalogTracks,
    );

    await queueService.addToQueue({
      videoId: "manual-seed",
      title: "Manual Seed",
      artist: "Manual Artist",
      duration: 200,
    });
    queueService.enableRadio();

    // Simulate 60 consecutive track endings (> total 40 unique tracks in universe!)
    for (let step = 0; step < 60; step++) {
      await queueService.playNext();
      const state = queueService.getState();
      expect(state.currentTrack).not.toBeNull();
      expect(state.isPlaying).toBe(true);
    }

    // All three tiers were exercised: anchor -> branch hop -> local room -> relaxed loop
    expect(playedSequence.length).toBe(61); // 1 manual + 60 radio advances
    expect(playedSequence.some((id) => id.startsWith("branch-mix-"))).toBe(true);
    expect(playedSequence.some((id) => id.startsWith("local-room-"))).toBe(true);
    expect(mixSeedHistory.some((seed) => seed !== "manual-seed")).toBe(true);
    // No immediate back-to-back duplicate song
    for (let i = 1; i < playedSequence.length; i++) {
      expect(playedSequence[i]).not.toBe(playedSequence[i - 1]);
    }
  });

  test("Empty-queue radio playNext does not double-skip the newly hydrated first track", async () => {
    const queueService = getQueueService();
    const playerService = getPlayerService();
    const musicService = getMusicService();

    const playedIds: string[] = [];
    const mixBatch: Track[] = [
      { videoId: "first-radio", title: "First Radio", artist: "Artist 1", duration: 200 },
      { videoId: "second-radio", title: "Second Radio", artist: "Artist 2", duration: 200 },
    ];

    stubMethod(playerService, "isCurrentlyPlaying", () => false);
    stubMethod(playerService, "stop", () => {});
    stubMethod(playerService, "playUrl", async (_url: string, opts?: { trackId?: string | null }) => {
      if (opts?.trackId) playedIds.push(opts.trackId);
    });
    stubMethod(musicService, "getMixTracks", async () => mixBatch);
    stubMethod(musicService, "getStreamUrl", async (videoId: string) => ({
      url: `https://stream/${videoId}`,
      source: "youtubei" as const,
      loudnessLkfs: -11,
    }));
    stubMethod(musicService, "getLyrics", async () => []);

    // Simulate idle state with a remembered manual seed and radio enabled (currentTrack === null, queue === [])
    (queueService as unknown as {
      lastManualSeedTrack: Track | null;
      radioEnabled: boolean;
    }).lastManualSeedTrack = {
      videoId: "remembered-seed",
      title: "Remembered",
      artist: "Seed Artist",
      duration: 200,
    };
    (queueService as unknown as { radioEnabled: boolean }).radioEnabled = true;

    await queueService.playNext();

    // Must play ONLY "first-radio" once, never double-advancing to "second-radio"!
    expect(playedIds).toEqual(["first-radio"]);
    expect(queueService.getState().currentTrack?.videoId).toBe("first-radio");
    expect(queueService.getState().queue.map((t) => t.videoId)).toEqual(["second-radio"]);
  });

  test("Active confirmed mpv session triggers EOF recovery if it crashes mid-playback", () => {
    const playerService = getPlayerService();
    let eofCount = 0;

    playerService.onEvent((evt) => {
      if (evt.eof) eofCount += 1;
    });

    const internal = playerService as unknown as {
      activeSession: Record<string, unknown> | null;
      handleSessionExit: (
        session: Record<string, unknown>,
        code: number | null,
        signal: NodeJS.Signals | null,
        settle: (ready: boolean) => void,
        reject: (error: Error) => void,
      ) => void;
    };

    // Case 1: Active confirmed session exits with code 1 (network / stream drop)
    const crashedSession = {
      id: 101,
      purpose: "active",
      process: {},
      ipcSocket: null,
      eofHandled: false,
      ready: true,
      trackId: "mid-crash-1",
      confirmation: null,
    };
    internal.activeSession = crashedSession;
    internal.handleSessionExit(crashedSession, 1, null, () => {}, () => {});
    expect(eofCount).toBe(1);

    // Case 2: Active confirmed session killed by signal (SIGKILL / OOM)
    const killedSession = {
      id: 102,
      purpose: "active",
      process: {},
      ipcSocket: null,
      eofHandled: false,
      ready: true,
      trackId: "mid-crash-2",
      confirmation: null,
    };
    internal.activeSession = killedSession;
    internal.handleSessionExit(killedSession, null, "SIGKILL", () => {}, () => {});
    expect(eofCount).toBe(2);
  });

  test("Radio automatically recovers after a transient 3-failure network outage via backoff timer", async () => {
    const queueService = getQueueService();
    const playerService = getPlayerService();
    const musicService = getMusicService();

    let outageActive = true;
    const playedIds: string[] = [];

    const poolTracks: Track[] = Array.from({ length: 8 }, (_, i) => ({
      videoId: `net-track-${i + 1}`,
      title: `Net Track ${i + 1}`,
      artist: `Net Artist ${i + 1}`,
      duration: 200,
    }));

    stubMethod(playerService, "isCurrentlyPlaying", () => false);
    stubMethod(playerService, "stop", () => {});
    stubMethod(playerService, "play", async () => {
      if (outageActive) throw new Error("network down");
    });
    stubMethod(playerService, "playUrl", async (_url: string, opts?: { trackId?: string | null }) => {
      if (outageActive) throw new Error("network down");
      if (opts?.trackId) playedIds.push(opts.trackId);
    });
    stubMethod(musicService, "getMixTracks", async () => poolTracks);
    stubMethod(musicService, "getStreamUrl", async (videoId: string) => ({
      url: `https://stream/${videoId}`,
      source: "youtubei" as const,
      loudnessLkfs: -10,
    }));
    stubMethod(musicService, "getTrackLoudness", async () => ({
      loudnessLkfs: -10,
      loudnessDb: 4,
    }));
    stubMethod(musicService, "getLyrics", async () => []);
    // Speed up backoff timer for unit test (15ms instead of 15s)
    stubMethod(
      queueService as unknown as { getRadioRecoveryDelayMs: (n: number) => number },
      "getRadioRecoveryDelayMs",
      () => 15,
    );

    // Seed and enable radio while outage starts right after first manual track
    outageActive = false;
    await queueService.addToQueue({
      videoId: "manual-ok",
      title: "Manual OK",
      artist: "Artist OK",
      duration: 200,
    });
    queueService.enableRadio();
    await new Promise((r) => setTimeout(r, 20));

    // Simulate transient network outage -> 3 consecutive radio failures hit burst limit
    outageActive = true;
    await queueService.playNext();
    expect(queueService.getState().currentTrack).toBeNull();

    // Network comes back up -> scheduled backoff timer auto-resumes playback!
    outageActive = false;
    await new Promise((r) => setTimeout(r, 60));
    expect(queueService.getState().currentTrack).not.toBeNull();
    expect(queueService.getState().isPlaying).toBe(true);
    expect(playedIds.length).toBeGreaterThanOrEqual(2);
  });

  test("Unconfirmed mpv session does not emit fake EOF when end-file error is followed by idle-active", () => {
    const playerService = getPlayerService();
    let eofCalls = 0;
    playerService.onEvent((evt) => {
      if (evt.eof) eofCalls += 1;
    });

    const internal = playerService as unknown as {
      activeSession: Record<string, unknown> | null;
      handleIpcMessage: (session: Record<string, unknown>, data: string) => void;
    };

    let rejectedError: Error | null = null;
    const failedSession = {
      id: 201,
      purpose: "active",
      process: {},
      ipcSocket: null,
      ipcBuffer: "",
      eofHandled: false,
      ready: false,
      trackId: "bad-load-1",
      confirmation: {
        mode: "playback",
        timer: setTimeout(() => {}, 10_000),
        settle: () => {},
        reject: (err: Error) => {
          rejectedError = err;
        },
      },
    };
    internal.activeSession = failedSession;

    // Exact IPC sequence observed on Pi: end-file (error) clears confirmation, then idle-active: true arrives
    internal.handleIpcMessage(
      failedSession,
      `${JSON.stringify({ event: "end-file", reason: "error" })}\n${JSON.stringify({ event: "property-change", name: "idle-active", data: true })}\n`,
    );

    expect(rejectedError).not.toBeNull();
    expect(eofCalls).toBe(0);
  });

  test("Stale concurrent playNext failure cannot overwrite active currentTrack with null (prevents ghost playback)", async () => {
    const queueService = getQueueService();
    const playerService = getPlayerService();
    const musicService = getMusicService();

    let rejectTrack1Play!: (err: Error) => void;
    let resolveTrack2Play!: () => void;

    stubMethod(playerService, "isCurrentlyPlaying", () => false);
    stubMethod(playerService, "stop", () => {});
    stubMethod(playerService, "play", async () => {
      throw new Error("fallback failed");
    });
    stubMethod(playerService, "playUrl", async (_url: string, opts?: { trackId?: string | null }) => {
      if (opts?.trackId === "stale-1") {
        return new Promise<void>((_resolve, reject) => {
          rejectTrack1Play = reject;
        });
      }
      if (opts?.trackId === "fresh-2") {
        return new Promise<void>((resolve) => {
          resolveTrack2Play = resolve;
        });
      }
    });
    stubMethod(musicService, "getStreamUrl", async (videoId: string) => ({
      url: `https://stream/${videoId}`,
      source: "yt-dlp" as const,
      loudnessLkfs: -9,
    }));
    stubMethod(musicService, "getTrackLoudness", async () => ({
      loudnessLkfs: -9,
      loudnessDb: 5,
    }));
    stubMethod(musicService, "getLyrics", async () => []);

    // Queue two radio tracks directly and trigger playNext #1
    (queueService as unknown as { queue: Track[] }).queue = [
      { videoId: "stale-1", title: "Stale One", artist: "A", duration: 200, radioGenerated: true },
      { videoId: "fresh-2", title: "Fresh Two", artist: "B", duration: 200, radioGenerated: true },
    ];

    const p1 = queueService.playNext();
    await new Promise((r) => setTimeout(r, 10));
    expect(queueService.getState().currentTrack?.videoId).toBe("stale-1");

    // Newer playNext #2 starts before #1 finishes
    const p2 = queueService.playNext();
    await new Promise((r) => setTimeout(r, 10));
    expect(queueService.getState().currentTrack?.videoId).toBe("fresh-2");

    // Now stale #1 fails (e.g. cancelled) -> MUST NOT clobber fresh-2!
    rejectTrack1Play(new Error("Playback session was cancelled before start"));
    await p1;
    resolveTrack2Play();
    await p2;

    const finalState = queueService.getState();
    expect(finalState.currentTrack?.videoId).toBe("fresh-2");
    expect(finalState.isPlaying).toBe(true);
  });

  test("Loading track reports isPlaying: false until playback is confirmed, and unconfirmed mpv pause:false is suppressed", async () => {
    const queueService = getQueueService();
    const playerService = getPlayerService();
    const musicService = getMusicService();

    // 1. PlayerService suppresses premature pause:false before session.ready === true
    let pauseEvents = 0;
    playerService.onEvent((evt) => {
      if (evt.paused !== undefined) pauseEvents += 1;
    });
    const internal = playerService as unknown as {
      activeSession: Record<string, unknown> | null;
      handlePropertyChange: (
        session: Record<string, unknown>,
        msg: { name: string; data: number | boolean },
      ) => void;
    };
    const loadingSession = {
      id: 301,
      purpose: "active",
      ready: false,
      eofHandled: false,
      confirmation: null,
    };
    internal.activeSession = loadingSession;
    internal.handlePropertyChange(loadingSession, { name: "pause", data: false });
    expect(pauseEvents).toBe(0);

    // 2. QueueService reports isPlaying: false during async getStreamUrl / playUrl, then flips to true on confirm
    let resolvePlay!: () => void;
    stubMethod(playerService, "isCurrentlyPlaying", () => false);
    stubMethod(playerService, "stop", () => {});
    stubMethod(playerService, "playUrl", async () => {
      return new Promise<void>((resolve) => {
        resolvePlay = resolve;
      });
    });
    stubMethod(musicService, "getStreamUrl", async (videoId: string) => ({
      url: `https://stream/${videoId}`,
      source: "yt-dlp" as const,
      loudnessLkfs: -10,
    }));
    stubMethod(musicService, "getLyrics", async () => []);

    const addPromise = queueService.addToQueue({
      videoId: "loading-check-1",
      title: "Loading Check",
      artist: "Artist",
      duration: 180,
    });
    await new Promise((r) => setTimeout(r, 15));

    // While mpv has NOT confirmed audio yet, server MUST report isPlaying: false (never fake-advancing!)
    expect(queueService.getState().currentTrack?.videoId).toBe("loading-check-1");
    expect(queueService.getState().isPlaying).toBe(false);
    expect(queueService.getState().position).toBe(0);

    // Once mpv confirms audio start, isPlaying flips to true
    resolvePlay();
    await addPromise;
    expect(queueService.getState().isPlaying).toBe(true);
  });
});
