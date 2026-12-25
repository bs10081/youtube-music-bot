import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  BPM_SAMPLE_RATE,
  __resetBpmServiceForTests,
  estimateBpmFromPcm,
  getBpmService,
} from "../services/bpm.service.ts";
import {
  __resetMusicServiceForTests,
  getMusicService,
} from "../services/music.service.ts";
import {
  __resetPlayerServiceForTests,
  getPlayerService,
} from "../services/player.service.ts";
import {
  __resetQueueServiceForTests,
  getQueueService,
} from "../services/queue.service.ts";

/**
 * Generates a realistic synthetic drum/beat PCM buffer (kick + alternating snare)
 * at an exact target BPM so we can verify DSP accuracy deterministically.
 */
function synthesizeBeatPcm(
  bpm: number,
  durationSeconds: number = 16,
  sampleRate: number = BPM_SAMPLE_RATE,
): Int16Array {
  const totalSamples = Math.floor(durationSeconds * sampleRate);
  const pcm = new Int16Array(totalSamples);
  const beatIntervalSamples = (60 / bpm) * sampleRate;

  let beatIndex = 0;
  for (let pos = 0; pos < totalSamples; pos += beatIntervalSamples) {
    const start = Math.floor(pos);
    const isDownbeat = beatIndex % 2 === 0;
    const hitLen = Math.min(Math.floor(sampleRate * 0.08), totalSamples - start);
    for (let i = 0; i < hitLen; i++) {
      const t = i / sampleRate;
      const env = Math.exp(-t * (isDownbeat ? 32 : 45));
      // Balanced 4/4 kick on downbeats and snappy snare on backbeats
      const sig = isDownbeat
        ? Math.sin(2 * Math.PI * (110 - 50 * (t / 0.08)) * t) * env * 0.8
        : (Math.sin(2 * Math.PI * 150 * t) * 0.55 +
            Math.sin(2 * Math.PI * 1100 * t) * 0.75) *
          env;
      const mixed = Math.max(-1, Math.min(1, pcm[start + i]! / 32768 + sig));
      pcm[start + i] = Math.round(mixed * 32767);
    }
    beatIndex += 1;
  }

  return pcm;
}

describe("BpmService & DSP Tempo Estimator", () => {
  beforeEach(() => {
    __resetBpmServiceForTests();
    __resetMusicServiceForTests();
    __resetPlayerServiceForTests();
    __resetQueueServiceForTests();
  });

  afterEach(() => {
    __resetBpmServiceForTests();
    __resetMusicServiceForTests();
    __resetPlayerServiceForTests();
    __resetQueueServiceForTests();
  });

  for (const targetBpm of [76, 104, 128, 148, 171]) {
    test(`accurately estimates ${targetBpm} BPM within ±2 BPM`, () => {
      const pcm = synthesizeBeatPcm(targetBpm, 18, BPM_SAMPLE_RATE);
      const result = estimateBpmFromPcm(pcm, BPM_SAMPLE_RATE);

      expect(result.bpm).not.toBeNull();
      expect(Math.abs((result.bpm ?? 0) - targetBpm)).toBeLessThanOrEqual(2);
      expect(result.confidence).toBeGreaterThanOrEqual(1.45);
    });
  }

  test("returns null for pure silence or steady unpulsed ambient tone", () => {
    const silence = new Int16Array(BPM_SAMPLE_RATE * 10);
    expect(estimateBpmFromPcm(silence, BPM_SAMPLE_RATE).bpm).toBeNull();

    // Pure steady sine drone with zero rhythmic transients
    const drone = new Int16Array(BPM_SAMPLE_RATE * 10);
    for (let i = 0; i < drone.length; i++) {
      drone[i] = Math.round(Math.sin((2 * Math.PI * 220 * i) / BPM_SAMPLE_RATE) * 12000);
    }
    expect(estimateBpmFromPcm(drone, BPM_SAMPLE_RATE).bpm).toBeNull();
  });

  test("QueueService exposes resolved BPM in audioTelemetry and broadcasts state update", async () => {
    const queueService = getQueueService();
    const playerService = getPlayerService();
    const musicService = getMusicService();
    const bpmService = getBpmService();

    const origPlayUrl = playerService.playUrl;
    const origIsPlaying = playerService.isCurrentlyPlaying;
    const origGetStreamUrl = musicService.getStreamUrl;
    const origGetLyrics = musicService.getLyrics;
    const origResolveBpm = bpmService.resolveTrackBpm;
    const origCachedBpm = bpmService.getCachedBpm;

    try {
      playerService.isCurrentlyPlaying = () => false;
      playerService.playUrl = async () => {};
      musicService.getStreamUrl = async (videoId: string) => ({
        url: `https://stream.example/${videoId}`,
        source: "yt-dlp",
        loudnessLkfs: -9.0,
      });
      musicService.getLyrics = async () => [];
      bpmService.getCachedBpm = () => ({ hit: false, bpm: null });
      bpmService.resolveTrackBpm = async () => 148;

      const broadcastedBpms: Array<number | null | undefined> = [];
      queueService.onStateChange((state) => {
        broadcastedBpms.push(state.audioTelemetry?.bpm);
      });

      await queueService.addToQueue({
        videoId: "bpm-track-1",
        title: "Pulse Track",
        artist: "Tempo Artist",
        duration: 200,
      });
      await new Promise((r) => setTimeout(r, 20));

      expect(queueService.getState().audioTelemetry?.bpm).toBe(148);
      expect(broadcastedBpms).toContain(148);
    } finally {
      playerService.playUrl = origPlayUrl;
      playerService.isCurrentlyPlaying = origIsPlaying;
      musicService.getStreamUrl = origGetStreamUrl;
      musicService.getLyrics = origGetLyrics;
      bpmService.resolveTrackBpm = origResolveBpm;
      bpmService.getCachedBpm = origCachedBpm;
    }
  });
});
