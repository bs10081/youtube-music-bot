import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  __resetQueueServiceForTests,
  getQueueService,
} from "../services/queue.service.ts";
import {
  __resetPlayerServiceForTests,
  getPlayerService,
} from "../services/player.service.ts";
import { getMusicService } from "../services/music.service.ts";

describe("Cold-boot first-play resilience", () => {
  const spies: Array<{ mockRestore: () => void }> = [];

  beforeEach(() => {
    __resetQueueServiceForTests();
    __resetPlayerServiceForTests();
  });

  afterEach(() => {
    while (spies.length > 0) {
      spies.pop()?.mockRestore();
    }
    __resetQueueServiceForTests();
    __resetPlayerServiceForTests();
  });

  test("QueueService.play() starts playNext() when idle with a queued track", async () => {
    const queue = getQueueService();
    const player = getPlayerService();
    const music = getMusicService();

    const getStreamSpy = spyOn(music, "getStreamUrl").mockResolvedValue({
      url: "https://example.test/audio.opus",
      source: "yt-dlp",
      cached: false,
    });
    const playUrlSpy = spyOn(player, "playUrl").mockResolvedValue(undefined);
    const getLyricsSpy = spyOn(music, "getLyrics").mockResolvedValue([]);
    spies.push(getStreamSpy, playUrlSpy, getLyricsSpy);

    (
      queue as unknown as {
        queue: Array<{
          videoId: string;
          title: string;
          artist: string;
          duration: number;
        }>;
      }
    ).queue.push({
      videoId: "idle-track-1",
      title: "Cold Boot Track",
      artist: "Studio Artist",
      duration: 180,
    });

    queue.play();
    await new Promise((r) => setTimeout(r, 40));

    expect(getStreamSpy).toHaveBeenCalledWith("idle-track-1");
    expect(playUrlSpy).toHaveBeenCalledTimes(1);
  });

  test("playNext() invalidates failed cached URL and retries with fresh URL before slow YouTube fallback", async () => {
    const queue = getQueueService();
    const player = getPlayerService();
    const music = getMusicService();

    let calls = 0;
    const getStreamSpy = spyOn(music, "getStreamUrl").mockImplementation(
      async () => {
        calls += 1;
        return calls === 1
          ? {
              url: "https://example.test/stale-403.opus",
              source: "yt-dlp",
              cached: true,
            }
          : {
              url: "https://example.test/fresh-200.opus",
              source: "yt-dlp",
              cached: false,
            };
      },
    );
    const invalidateSpy = spyOn(music, "invalidateStreamUrl");
    const getLyricsSpy = spyOn(music, "getLyrics").mockResolvedValue([]);
    const playUrlSpy = spyOn(player, "playUrl").mockImplementation(
      async (url: string) => {
        if (url.includes("stale-403")) {
          throw new Error("mpv failed to load media");
        }
      },
    );
    const fallbackPlaySpy = spyOn(player, "play").mockResolvedValue(undefined);
    spies.push(
      getStreamSpy,
      invalidateSpy,
      getLyricsSpy,
      playUrlSpy,
      fallbackPlaySpy,
    );

    await queue.addToQueue({
      videoId: "stale-id-1",
      title: "Recovered Track",
      artist: "Fresh Artist",
      duration: 200,
    });

    expect(invalidateSpy).toHaveBeenCalledWith("stale-id-1");
    expect(getStreamSpy).toHaveBeenCalledTimes(2);
    expect(playUrlSpy).toHaveBeenCalledTimes(2);
    expect(fallbackPlaySpy).not.toHaveBeenCalled();
  });

  test("QueueService.getProgress() preserves mpv time-pos syncedAt timestamp across throttle delays", async () => {
    const queue = getQueueService();
    const internal = queue as unknown as {
      currentTrack: {
        videoId: string;
        title: string;
        artist: string;
        duration: number;
      } | null;
      currentPosition: number;
      currentPositionUpdatedAt: number;
      currentDuration: number;
      isPaused: boolean;
      isLoadingTrack: boolean;
    };

    const recordedAt = Date.now() - 180;
    internal.currentTrack = {
      videoId: "sync-track-1",
      title: "Clock Anchor Test",
      artist: "SONA Lab",
      duration: 210,
    };
    internal.currentPosition = 42.5;
    internal.currentPositionUpdatedAt = recordedAt;
    internal.currentDuration = 210;
    internal.isPaused = false;
    internal.isLoadingTrack = false;

    const progress = queue.getProgress();
    const state = queue.getState();

    expect(progress.position).toBe(42.5);
    expect(progress.syncedAt).toBe(recordedAt);
    expect(state.syncedAt).toBe(recordedAt);
  });
});
