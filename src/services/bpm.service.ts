import { spawn, type ChildProcess } from "child_process";
import { readFileSync, unlinkSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { getAppCacheStore } from "./app-db.ts";
import { getMpvExecutable } from "../utils/runtime-dependencies.ts";
import { log } from "../utils/logger.ts";

export const BPM_SAMPLE_RATE = 11_025;
const BPM_HOP_SIZE = 128;
const BPM_MIN = 62;
const BPM_MAX = 186;
const BPM_CONFIDENCE_THRESHOLD = 1.45;
const BPM_CACHE_TTL_MS = 180 * 24 * 60 * 60 * 1000; // 180 days (track tempo never changes)
const BPM_NEGATIVE_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days for non-rhythmic/ambient tracks
const BPM_DECODE_TIMEOUT_MS = 12_000;

interface CachedBpmEntry {
  bpm: number | null;
  confidence: number;
}

export interface BpmEstimateResult {
  bpm: number | null;
  confidence: number;
}

/**
 * Pure TypeScript multi-band onset + harmonic-comb autocorrelation tempo estimator.
 * Runs in ~1–5ms on 24 seconds of 11,025 Hz mono 16-bit PCM with zero native dependencies.
 */
export function estimateBpmFromPcm(
  samples: Int16Array,
  sampleRate: number = BPM_SAMPLE_RATE,
): BpmEstimateResult {
  const numFrames = Math.floor(samples.length / BPM_HOP_SIZE);
  const frameRate = sampleRate / BPM_HOP_SIZE; // ~86.13 Hz @ 11025 Hz
  // Need at least ~5 seconds of audio for reliable multi-beat periodicity
  if (numFrames < Math.ceil(frameRate * 5)) {
    return { bpm: null, confidence: 0 };
  }

  // 1-pole low-pass filter (~180 Hz) separating kick/bass from snare/melodic attacks
  const alpha = 1 - Math.exp((-2 * Math.PI * 180) / sampleRate);
  const lowEnv = new Float32Array(numFrames);
  const highEnv = new Float32Array(numFrames);
  let lp = 0;

  for (let f = 0; f < numFrames; f++) {
    let sumLow = 0;
    let sumHigh = 0;
    const base = f * BPM_HOP_SIZE;
    for (let i = 0; i < BPM_HOP_SIZE; i++) {
      const x = samples[base + i]! / 32768;
      lp += alpha * (x - lp);
      const hi = x - lp;
      sumLow += lp * lp;
      sumHigh += hi * hi;
    }
    lowEnv[f] = Math.log1p(20 * Math.sqrt(sumLow / BPM_HOP_SIZE));
    highEnv[f] = Math.log1p(20 * Math.sqrt(sumHigh / BPM_HOP_SIZE));
  }

  // Half-wave rectified first-order difference (Onset Detection Function)
  const odf = new Float32Array(numFrames);
  for (let f = 1; f < numFrames; f++) {
    const dLow = Math.max(0, lowEnv[f]! - lowEnv[f - 1]!);
    const dHigh = Math.max(0, highEnv[f]! - highEnv[f - 1]!);
    odf[f] = 1.6 * dLow + 1.0 * dHigh;
  }

  // Adaptive local mean subtraction (~0.35s window)
  const win = Math.max(6, Math.round(frameRate * 0.17));
  const normOdf = new Float32Array(numFrames);
  let energySum = 0;
  for (let f = 0; f < numFrames; f++) {
    let mean = 0;
    const start = Math.max(0, f - win);
    const end = Math.min(numFrames - 1, f + win);
    for (let k = start; k <= end; k++) {
      mean += odf[k]!;
    }
    const v = Math.max(0, odf[f]! - mean / (end - start + 1));
    normOdf[f] = v;
    energySum += v * v;
  }

  // Reject silence and steady unpulsed drones (where rectangular-window phase ripple is tiny)
  const rmsOdf = Math.sqrt(energySum / numFrames);
  if (rmsOdf < 0.015) {
    return { bpm: null, confidence: 0 };
  }

  // Autocorrelation up to 2.6s (captures 2-beat bar down to ~60 BPM and 4-beat bar for >=95 BPM)
  const maxLag = Math.min(numFrames - 1, Math.ceil(frameRate * 2.6));
  const ac = new Float32Array(maxLag + 1);
  for (let lag = 1; lag <= maxLag; lag++) {
    let sum = 0;
    const limit = numFrames - lag;
    for (let f = 0; f < limit; f++) {
      sum += normOdf[f]! * normOdf[f + lag]!;
    }
    ac[lag] = sum / limit;
  }

  const sampleAc = (lagF: number): number => {
    const i0 = Math.floor(lagF);
    if (i0 < 1 || i0 + 1 > maxLag) return 0;
    const frac = lagF - i0;
    return ac[i0]! * (1 - frac) + ac[i0 + 1]! * frac;
  };

  let bestBpm = 0;
  let bestScore = -1;
  let scoreSum = 0;
  let scoreCount = 0;

  for (let bpm = BPM_MIN; bpm <= BPM_MAX; bpm += 0.5) {
    const lag = (60 * frameRate) / bpm;
    // Harmonic comb across 1x, 2x, 3x, 4x beat periods
    const raw =
      sampleAc(lag) * 1.0 +
      sampleAc(lag * 2) * 0.75 +
      sampleAc(lag * 3) * 0.4 +
      sampleAc(lag * 4) * 0.35;
    // Ellis (2007) perceptual tempo prior centered around 115 BPM
    const octDist = Math.log2(bpm / 115);
    const prior = Math.exp(-0.5 * (octDist / 0.65) ** 2);
    const score = raw * (0.45 + 0.55 * prior);
    scoreSum += score;
    scoreCount += 1;
    if (score > bestScore) {
      bestScore = score;
      bestBpm = bpm;
    }
  }

  if (scoreCount === 0 || scoreSum <= 0 || bestScore <= 0) {
    return { bpm: null, confidence: 0 };
  }

  // Octave disambiguation: only fold fast tempo (>=146 BPM) to half-time when the
  // half-tempo pulse overwhelmingly dominates (e.g., quiet 8th-note ballad arpeggios),
  // preserving true fast 4/4 kick-snare tracks like 171 BPM synth-pop.
  if (bestBpm >= 146) {
    const fastLag = (60 * frameRate) / bestBpm;
    const fastPeak = sampleAc(fastLag);
    const halfPeak = sampleAc(fastLag * 2);
    if (halfPeak > fastPeak * 1.55 && bestBpm / 2 >= BPM_MIN) {
      bestBpm = bestBpm / 2;
    }
  }

  const confidence = Number((bestScore / (scoreSum / scoreCount)).toFixed(2));
  if (confidence < BPM_CONFIDENCE_THRESHOLD) {
    return { bpm: null, confidence };
  }

  return {
    bpm: Math.round(bestBpm),
    confidence,
  };
}

class BpmService {
  private static instance: BpmService | undefined;
  private inFlight = new Map<string, Promise<number | null>>();
  private activeChild: ChildProcess | null = null;
  private activeVideoId: string | null = null;
  private fileSeq = 0;

  static getInstance(): BpmService {
    if (!BpmService.instance) {
      BpmService.instance = new BpmService();
    }
    return BpmService.instance;
  }

  static resetInstanceForTests(): void {
    if (BpmService.instance) {
      BpmService.instance.abortActive();
      BpmService.instance.inFlight.clear();
    }
    BpmService.instance = undefined;
  }

  getCachedBpm(videoId: string): { hit: boolean; bpm: number | null } {
    const normalized = videoId.trim();
    if (!normalized) {
      return { hit: false, bpm: null };
    }
    try {
      const cached = getAppCacheStore().get<CachedBpmEntry>(
        "track_bpm",
        normalized,
      );
      if (cached?.value) {
        return { hit: true, bpm: cached.value.bpm };
      }
    } catch {
      // Ignore cache read failures
    }
    return { hit: false, bpm: null };
  }

  private saveCachedBpm(
    videoId: string,
    bpm: number | null,
    confidence: number,
  ): void {
    try {
      const ttl = bpm !== null ? BPM_CACHE_TTL_MS : BPM_NEGATIVE_CACHE_TTL_MS;
      getAppCacheStore().set(
        "track_bpm",
        videoId,
        { bpm, confidence } satisfies CachedBpmEntry,
        { expiresAt: Date.now() + ttl },
      );
    } catch {
      // Ignore cache write failures
    }
  }

  abortActive(): void {
    if (this.activeChild && this.activeChild.exitCode === null && !this.activeChild.killed) {
      try {
        this.activeChild.kill("SIGTERM");
      } catch {
        // Ignore kill failures
      }
    }
    this.activeChild = null;
    this.activeVideoId = null;
  }

  async resolveTrackBpm(
    videoId: string,
    streamUrl: string,
    durationSeconds?: number,
  ): Promise<number | null> {
    const normalized = videoId.trim();
    if (!normalized || !streamUrl) {
      return null;
    }

    const cached = this.getCachedBpm(normalized);
    if (cached.hit) {
      return cached.bpm;
    }

    if (process.env.NODE_ENV === "test") {
      return null;
    }

    const existing = this.inFlight.get(normalized);
    if (existing) {
      return existing;
    }

    // Keep single concurrency on Raspberry Pi 3B: abort any stale analysis for a skipped track
    if (this.activeVideoId && this.activeVideoId !== normalized) {
      this.abortActive();
    }

    const task = this.analyzeStreamBpm(normalized, streamUrl, durationSeconds)
      .catch((error) => {
        log.debug("Background BPM analysis skipped", {
          videoId: normalized,
          error: error instanceof Error ? error.message : String(error),
        });
        return null;
      })
      .finally(() => {
        if (this.inFlight.get(normalized) === task) {
          this.inFlight.delete(normalized);
        }
      });

    this.inFlight.set(normalized, task);
    return task;
  }

  private computeAnalysisWindow(durationSeconds?: number): {
    startSeconds: number;
    lengthSeconds: number;
  } {
    const dur =
      typeof durationSeconds === "number" && Number.isFinite(durationSeconds) && durationSeconds > 0
        ? durationSeconds
        : 0;

    if (dur > 0 && dur < 35) {
      return { startSeconds: 0, lengthSeconds: Math.max(8, Math.floor(dur)) };
    }
    if (dur > 0 && dur < 75) {
      return { startSeconds: 10, lengthSeconds: 20 };
    }
    return { startSeconds: 25, lengthSeconds: 24 };
  }

  private async analyzeStreamBpm(
    videoId: string,
    streamUrl: string,
    durationSeconds?: number,
  ): Promise<number | null> {
    const { startSeconds, lengthSeconds } =
      this.computeAnalysisWindow(durationSeconds);
    const tmpFile = join(
      tmpdir(),
      `sona-bpm-${process.pid}-${++this.fileSeq}.pcm`,
    );
    const startedAt = Date.now();

    const args = [
      "--no-config",
      "--no-video",
      "--ytdl=no",
      "--msg-level=all=no",
      `--start=${startSeconds}`,
      `--length=${lengthSeconds}`,
      "--untimed",
      "--ao=pcm",
      "--ao-pcm-waveheader=no",
      `--ao-pcm-file=${tmpFile}`,
      "--audio-channels=mono",
      `--audio-samplerate=${BPM_SAMPLE_RATE}`,
      "--audio-format=s16",
      "--network-timeout=10",
      streamUrl,
    ];

    try {
      const exitCode = await new Promise<number | null>((resolve) => {
        const child = spawn(getMpvExecutable(), args, {
          stdio: ["ignore", "ignore", "ignore"],
          windowsHide: true,
        });
        this.activeChild = child;
        this.activeVideoId = videoId;

        let settled = false;
        const finish = (code: number | null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          if (this.activeChild === child) {
            this.activeChild = null;
            this.activeVideoId = null;
          }
          resolve(code);
        };

        const timeout = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // Ignore
          }
          finish(null);
        }, BPM_DECODE_TIMEOUT_MS);

        child.on("error", () => finish(null));
        child.on("exit", (code) => finish(code));
      });

      if (exitCode !== 0) {
        return null;
      }

      const raw = readFileSync(tmpFile);
      const samples = new Int16Array(
        raw.buffer,
        raw.byteOffset,
        Math.floor(raw.byteLength / 2),
      );
      const result = estimateBpmFromPcm(samples, BPM_SAMPLE_RATE);

      this.saveCachedBpm(videoId, result.bpm, result.confidence);
      log.info("Track BPM analyzed and cached", {
        videoId,
        bpm: result.bpm,
        confidence: result.confidence,
        elapsedMs: Date.now() - startedAt,
      });
      return result.bpm;
    } finally {
      try {
        unlinkSync(tmpFile);
      } catch {
        // Ignore if file was never written
      }
    }
  }
}

export function getBpmService(): BpmService {
  return BpmService.getInstance();
}

export function __resetBpmServiceForTests(): void {
  BpmService.resetInstanceForTests();
}
