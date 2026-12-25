import { spawn, spawnSync, type ChildProcess } from "child_process";
import type { PlaybackOutputMode, WebAudioStatus } from "../types/index.ts";
import { getAppCacheStore } from "./app-db.ts";
import { getMpvExecutable } from "../utils/runtime-dependencies.ts";
import { log } from "../utils/logger.ts";

export const MIXER_SAMPLE_RATE = 48_000;
export const MIXER_CHANNELS = 2;
export const MIXER_BYTES_PER_SAMPLE = 2; // s16le
export const MIXER_TICK_MS = 20;
export const MIXER_FRAME_BYTES =
  (MIXER_SAMPLE_RATE * MIXER_CHANNELS * MIXER_BYTES_PER_SAMPLE * MIXER_TICK_MS) /
  1000; // 3840 bytes per 20ms frame

const MAX_INPUT_BUFFER_BYTES = MIXER_FRAME_BYTES * 150; // 3s cap absorbs mpv initial PCM burst without dropping intro notes
const ENCODER_IDLE_GRACE_MS = 5_000;
const DUAL_BUS_IDLE_GRACE_MS = 45_000;
const MODE_CACHE_KEY = "global";
const MODE_CACHE_TTL_MS = 365 * 24 * 60 * 60 * 1000;
const SILENCE_FRAME = Buffer.alloc(MIXER_FRAME_BYTES);
const BURST_RING_MAX_BYTES = 4 * 1024; // ~160ms of 192kbps MP3 (minimizes host-vs-web lag while keeping instant connect)

interface PcmInputChannel {
  id: number;
  chunks: Buffer[];
  bufferedBytes: number;
  closed: boolean;
}

export interface PcmInputHandle {
  push: (chunk: Buffer) => void;
  close: () => void;
}

function parseBoolEnv(raw: string | undefined): boolean {
  if (!raw) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === "true" || normalized === "1" || normalized === "yes";
}

export function isWebStreamFeatureEnabled(): boolean {
  return parseBoolEnv(process.env.WEB_STREAM_ENABLED);
}

export function normalizePlaybackOutputMode(
  raw: string | undefined,
): PlaybackOutputMode {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === "web" || normalized === "both" || normalized === "host") {
    return normalized;
  }
  return "host";
}

export function getDefaultPlaybackOutputMode(): PlaybackOutputMode {
  if (!isWebStreamFeatureEnabled()) {
    return "host";
  }
  return normalizePlaybackOutputMode(process.env.AUDIO_OUTPUT_MODE_DEFAULT);
}

/**
 * Pure saturating Int16LE PCM frame mixer with optional master output gain.
 * Sums N equal-length stereo s16le frames (e.g., two crossfading mpv decks),
 * applies master volume gain at the output stage (~50ms latency), and clamps to int16.
 */
export function mixPcmFrames(
  frames: Buffer[],
  frameBytes: number = MIXER_FRAME_BYTES,
  masterGain: number = 1,
): Buffer {
  if (frames.length === 0 || masterGain <= 0.0001) {
    return frameBytes === MIXER_FRAME_BYTES
      ? SILENCE_FRAME
      : Buffer.alloc(frameBytes);
  }
  if (
    frames.length === 1 &&
    frames[0]!.length === frameBytes &&
    Math.abs(masterGain - 1) < 0.0001
  ) {
    return frames[0]!;
  }

  const out = Buffer.allocUnsafe(frameBytes);
  const sampleCount = Math.floor(frameBytes / 2);
  const applyGain = Math.abs(masterGain - 1) >= 0.0001;

  for (let i = 0; i < sampleCount; i++) {
    const offset = i * 2;
    let sum = 0;
    for (let ch = 0; ch < frames.length; ch++) {
      const buf = frames[ch]!;
      if (offset + 1 < buf.length) {
        sum += buf.readInt16LE(offset);
      }
    }
    if (applyGain) {
      sum = Math.round(sum * masterGain);
    }
    if (sum > 32767) sum = 32767;
    else if (sum < -32768) sum = -32768;
    out.writeInt16LE(sum, offset);
  }

  return out;
}

function popBytesFromChannel(
  channel: PcmInputChannel,
  byteCount: number,
): Buffer | null {
  if (channel.bufferedBytes === 0) {
    return null;
  }

  if (channel.chunks.length > 0 && channel.chunks[0]!.length === byteCount) {
    const exact = channel.chunks.shift()!;
    channel.bufferedBytes -= byteCount;
    return exact;
  }

  const out = Buffer.alloc(byteCount);
  let written = 0;
  while (written < byteCount && channel.chunks.length > 0) {
    const head = channel.chunks[0]!;
    const needed = byteCount - written;
    if (head.length <= needed) {
      head.copy(out, written);
      written += head.length;
      channel.chunks.shift();
    } else {
      head.copy(out, written, 0, needed);
      channel.chunks[0] = head.subarray(needed);
      written += needed;
    }
  }
  channel.bufferedBytes = Math.max(0, channel.bufferedBytes - written);
  return out;
}

function resolveHostAudioArgs(): string[] {
  if (process.platform === "darwin") {
    return ["--ao=coreaudio"];
  }
  if (process.platform === "win32") {
    return ["--ao=wasapi"];
  }
  return ["--ao=pulse,alsa"];
}

function getFfmpegExecutable(): string {
  return process.env.FFMPEG_PATH?.trim() || "ffmpeg";
}

function checkFfmpegAvailable(): boolean {
  const exe = getFfmpegExecutable();
  try {
    // Instant non-blocking PATH lookup (0.05ms, never freezes event loop or times out on cold Pi SD card!)
    if (typeof Bun !== "undefined" && typeof Bun.which === "function") {
      if (Bun.which(exe)) {
        return true;
      }
    }
    const res = spawnSync(exe, ["-version"], {
      stdio: "ignore",
      timeout: 12_000,
    });
    return res.status === 0;
  } catch {
    return false;
  }
}

class WebAudioStreamService {
  private static instance: WebAudioStreamService | undefined;

  private mode: PlaybackOutputMode;
  private encoderAvailable: boolean | null = null;
  private encoderCheckFailedAt = 0;
  private masterVolume = 70;
  private masterGain = Math.pow(70 / 100, 3);
  private dualBusActive = false;
  private dualBusIdleTimer: ReturnType<typeof setTimeout> | null = null;
  private inputs = new Map<number, PcmInputChannel>();
  private listeners = new Set<ReadableStreamDefaultController<Uint8Array>>();
  private burstRing: Uint8Array[] = [];
  private burstRingBytes = 0;
  private mixerTimer: ReturnType<typeof setInterval> | null = null;
  private encoderProcess: ChildProcess | null = null;
  private encoderIdleTimer: ReturnType<typeof setTimeout> | null = null;
  private hostSinkProcess: ChildProcess | null = null;
  private statusCallbacks: Array<(status: WebAudioStatus) => void> = [];
  private busActivationCallbacks: Array<() => void> = [];

  private constructor() {
    this.mode = this.restoreInitialMode();
    // Never spin up PCM bus / hostSink / mixer on boot when 0 web listeners are connected!
  }

  static getInstance(): WebAudioStreamService {
    if (!WebAudioStreamService.instance) {
      WebAudioStreamService.instance = new WebAudioStreamService();
    }
    return WebAudioStreamService.instance;
  }

  static resetInstanceForTests(): void {
    if (WebAudioStreamService.instance) {
      WebAudioStreamService.instance.shutdown();
    }
    WebAudioStreamService.instance = undefined;
  }

  private restoreInitialMode(): PlaybackOutputMode {
    if (!isWebStreamFeatureEnabled()) {
      return "host";
    }
    if (process.env.NODE_ENV !== "test") {
      try {
        const saved = getAppCacheStore().get<{ mode: PlaybackOutputMode }>(
          "playback_output_mode",
          MODE_CACHE_KEY,
        );
        if (saved?.value?.mode) {
          return normalizePlaybackOutputMode(saved.value.mode);
        }
      } catch {
        // Ignore persisted mode errors
      }
    }
    return getDefaultPlaybackOutputMode();
  }

  private persistMode(): void {
    if (process.env.NODE_ENV === "test") return;
    try {
      getAppCacheStore().set(
        "playback_output_mode",
        MODE_CACHE_KEY,
        { mode: this.mode },
        { expiresAt: Date.now() + MODE_CACHE_TTL_MS },
      );
    } catch {
      // Ignore cache write errors
    }
  }

  private isEncoderAvailable(): boolean {
    if (this.encoderAvailable === true) {
      return true;
    }
    if (process.env.NODE_ENV === "test") {
      this.encoderAvailable = true;
      return true;
    }
    // Never permanently cache false; retry after 15s in case cold boot probe hiccuped
    const now = Date.now();
    if (this.encoderAvailable === false && now - this.encoderCheckFailedAt < 15_000) {
      return false;
    }
    const available = checkFfmpegAvailable();
    this.encoderAvailable = available;
    if (!available) {
      this.encoderCheckFailedAt = now;
    }
    return available;
  }

  onStatusChange(callback: (status: WebAudioStatus) => void): void {
    this.statusCallbacks.push(callback);
  }

  onBusActivationNeeded(callback: () => void): void {
    this.busActivationCallbacks.push(callback);
  }

  setMasterVolume(volume: number): void {
    const clamped = Math.max(0, Math.min(100, Number.isFinite(volume) ? volume : 70));
    this.masterVolume = clamped;
    this.masterGain = clamped <= 0 ? 0 : Math.pow(clamped / 100, 3);
  }

  getMasterVolume(): number {
    return this.masterVolume;
  }

  private notifyBusActivationNeeded(): void {
    for (const cb of this.busActivationCallbacks) {
      try {
        cb();
      } catch {
        // Ignore subscriber errors
      }
    }
  }

  private clearDualBusIdleTimer(): void {
    if (this.dualBusIdleTimer) {
      clearTimeout(this.dualBusIdleTimer);
      this.dualBusIdleTimer = null;
    }
  }

  private scheduleDualBusIdleRelease(): void {
    this.clearDualBusIdleTimer();
    this.dualBusIdleTimer = setTimeout(() => {
      this.dualBusIdleTimer = null;
      if (this.listeners.size === 0 && this.mode === "both") {
        this.dualBusActive = false;
        // Do not interrupt active song; next track will naturally switch back to zero-overhead native ALSA/CoreAudio
        if (this.inputs.size === 0) {
          this.stopHostSink();
          this.stopMixer();
        }
        log.info("Dual-output PCM bus idle with 0 listeners; next track will use zero-overhead direct host audio");
      }
    }, DUAL_BUS_IDLE_GRACE_MS);
  }

  private notifyStatusChange(): void {
    const status = this.getStatus();
    for (const cb of this.statusCallbacks) {
      try {
        cb(status);
      } catch {
        // Ignore subscriber errors
      }
    }
  }

  getMode(): PlaybackOutputMode {
    if (!isWebStreamFeatureEnabled()) {
      return "host";
    }
    return this.mode;
  }

  isUsingPcmBus(): boolean {
    const activeMode = this.getMode();
    if (activeMode === "web") {
      return true;
    }
    if (activeMode === "both") {
      // Zero-overhead when 0 web listeners are connected! Only engage PCM bus once a listener connects.
      return this.dualBusActive || this.listeners.size > 0;
    }
    return false;
  }

  getStatus(): WebAudioStatus {
    const featureEnabled = isWebStreamFeatureEnabled();
    return {
      featureEnabled,
      mode: featureEnabled ? this.mode : "host",
      listenerCount: this.listeners.size,
      streamUrl: "/api/audio/live",
      encoderAvailable: featureEnabled ? this.isEncoderAvailable() : false,
    };
  }

  setMode(nextMode: PlaybackOutputMode): {
    changed: boolean;
    busTopologyChanged: boolean;
    status: WebAudioStatus;
  } {
    if (!isWebStreamFeatureEnabled()) {
      throw new Error("Web audio streaming is disabled by environment configuration");
    }

    const normalized = normalizePlaybackOutputMode(nextMode);
    if (normalized !== "host" && !this.isEncoderAvailable()) {
      throw new Error("ffmpeg encoder is not available on this host");
    }

    const previous = this.mode;
    const prevBus = this.isUsingPcmBus();

    if (previous === normalized) {
      return {
        changed: false,
        busTopologyChanged: false,
        status: this.getStatus(),
      };
    }

    this.mode = normalized;
    this.persistMode();
    log.info("Playback output mode updated", {
      previous,
      mode: normalized,
      listeners: this.listeners.size,
    });

    if (normalized === "host") {
      this.dualBusActive = false;
      this.clearDualBusIdleTimer();
      this.stopHostSink();
      this.stopEncoder();
      this.stopMixer();
      this.closeAllListeners();
    } else if (normalized === "web") {
      this.dualBusActive = false;
      this.clearDualBusIdleTimer();
      this.stopHostSink();
      if (this.listeners.size > 0) {
        this.ensureEncoderRunning();
        this.ensureMixerRunning();
      }
    } else if (normalized === "both") {
      if (this.listeners.size > 0) {
        this.dualBusActive = true;
        this.clearDualBusIdleTimer();
        this.ensureHostSinkRunning();
        this.ensureEncoderRunning();
        this.ensureMixerRunning();
      } else {
        // 0 listeners in both mode -> keep native host audio (0% extra CPU, ~20ms latency!)
        this.dualBusActive = false;
        this.clearDualBusIdleTimer();
        this.stopHostSink();
        this.stopEncoder();
        this.stopMixer();
      }
    }

    const nextBus = this.isUsingPcmBus();
    this.notifyStatusChange();
    return {
      changed: true,
      busTopologyChanged: prevBus !== nextBus,
      status: this.getStatus(),
    };
  }

  registerInput(sessionId: number): PcmInputHandle {
    const channel: PcmInputChannel = {
      id: sessionId,
      chunks: [],
      bufferedBytes: 0,
      closed: false,
    };
    this.inputs.set(sessionId, channel);

    if (this.mode === "both") {
      this.ensureHostSinkRunning();
      this.ensureMixerRunning();
    } else if (this.mode === "web" && this.listeners.size > 0) {
      this.ensureEncoderRunning();
      this.ensureMixerRunning();
    }

    return {
      push: (chunk: Buffer) => {
        if (channel.closed || chunk.length === 0) return;
        channel.chunks.push(chunk);
        channel.bufferedBytes += chunk.length;

        // Bound per-deck buffer to prevent runaway latency if sink stalls
        while (
          channel.bufferedBytes > MAX_INPUT_BUFFER_BYTES &&
          channel.chunks.length > 1
        ) {
          const dropped = channel.chunks.shift()!;
          channel.bufferedBytes -= dropped.length;
        }
      },
      close: () => {
        channel.closed = true;
        this.inputs.delete(sessionId);
      },
    };
  }

  createListenerStream(signal?: AbortSignal): ReadableStream<Uint8Array> {
    if (!isWebStreamFeatureEnabled() || this.mode === "host") {
      throw new Error("Web audio live stream is not active");
    }
    if (!this.isEncoderAvailable()) {
      throw new Error("ffmpeg encoder is not available on this host");
    }

    let attachedController: ReadableStreamDefaultController<Uint8Array> | null =
      null;

    const detach = () => {
      if (!attachedController) return;
      const removed = this.listeners.delete(attachedController);
      attachedController = null;
      if (removed) {
        log.info("Web audio listener disconnected", {
          listeners: this.listeners.size,
        });
        this.notifyStatusChange();
        if (this.listeners.size === 0) {
          this.scheduleEncoderIdleStop();
          if (this.mode === "both") {
            this.scheduleDualBusIdleRelease();
          }
        }
      }
    };

    return new ReadableStream<Uint8Array>({
      start: (controller) => {
        attachedController = controller;
        this.clearEncoderIdleTimer();
        this.clearDualBusIdleTimer();
        const wasUsingBus = this.isUsingPcmBus();
        this.listeners.add(controller);

        if (this.mode === "both") {
          this.dualBusActive = true;
          this.ensureHostSinkRunning();
        }

        // Immediately replay recent MP3 frames so iOS Safari begins audible output faster
        for (const cachedChunk of this.burstRing) {
          try {
            controller.enqueue(cachedChunk);
          } catch {
            detach();
            return;
          }
        }

        this.ensureEncoderRunning();
        this.ensureMixerRunning();
        log.info("Web audio listener connected", {
          listeners: this.listeners.size,
          mode: this.mode,
          busActivated: !wasUsingBus,
        });
        this.notifyStatusChange();

        if (!wasUsingBus && this.isUsingPcmBus()) {
          this.notifyBusActivationNeeded();
        }

        if (signal) {
          if (signal.aborted) {
            detach();
          } else {
            signal.addEventListener("abort", detach, { once: true });
          }
        }
      },
      cancel: () => {
        detach();
      },
    });
  }

  private ensureMixerRunning(): void {
    if (this.mixerTimer) return;
    if (process.env.NODE_ENV === "test") return;

    let nextTickMs = performance.now() + MIXER_TICK_MS;

    const emitFrame = () => {
      const activeFrames: Buffer[] = [];
      for (const channel of this.inputs.values()) {
        const frame = popBytesFromChannel(channel, MIXER_FRAME_BYTES);
        if (frame) {
          activeFrames.push(frame);
        }
      }

      const mixed = mixPcmFrames(activeFrames, MIXER_FRAME_BYTES, this.masterGain);

      if (
        this.mode === "both" &&
        this.hostSinkProcess?.stdin &&
        !this.hostSinkProcess.stdin.destroyed &&
        this.hostSinkProcess.stdin.writable
      ) {
        this.hostSinkProcess.stdin.write(mixed);
      }

      if (
        this.listeners.size > 0 &&
        this.encoderProcess?.stdin &&
        !this.encoderProcess.stdin.destroyed &&
        this.encoderProcess.stdin.writable
      ) {
        this.encoderProcess.stdin.write(mixed);
      }
    };

    // Drift-compensated 50 Hz audio clock: keeps exact 48,000 Hz output rate even under timer jitter on Pi 3B
    this.mixerTimer = setInterval(() => {
      const now = performance.now();
      let framesDue = 0;
      while (now >= nextTickMs && framesDue < 4) {
        nextTickMs += MIXER_TICK_MS;
        framesDue += 1;
      }
      if (now - nextTickMs > MIXER_TICK_MS * 10) {
        // Resync clock if process stalled >200ms
        nextTickMs = now + MIXER_TICK_MS;
      }
      if (framesDue === 0) {
        framesDue = 1;
        nextTickMs = now + MIXER_TICK_MS;
      }
      for (let i = 0; i < framesDue; i++) {
        emitFrame();
      }
    }, MIXER_TICK_MS);
  }

  private stopMixer(): void {
    if (this.mixerTimer) {
      clearInterval(this.mixerTimer);
      this.mixerTimer = null;
    }
  }

  /**
   * Immediately discard buffered PCM for one deck (or all decks) on pause / seek / stop
   * so host speakers and web encoder stop within ~80ms instead of draining 1.5-2s of stale audio.
   */
  flushInput(sessionId?: number): void {
    if (sessionId !== undefined) {
      const ch = this.inputs.get(sessionId);
      if (ch) {
        ch.chunks = [];
        ch.bufferedBytes = 0;
      }
    } else {
      for (const ch of this.inputs.values()) {
        ch.chunks = [];
        ch.bufferedBytes = 0;
      }
    }
    this.burstRing = [];
    this.burstRingBytes = 0;
  }

  private ensureHostSinkRunning(): void {
    if (process.env.NODE_ENV === "test") return;
    if (
      this.hostSinkProcess &&
      this.hostSinkProcess.exitCode === null &&
      !this.hostSinkProcess.killed
    ) {
      return;
    }

    const args = [
      "--no-config",
      "--no-video",
      "--no-terminal",
      "--msg-level=all=error",
      "--cache=no",
      "--demuxer-readahead-secs=0",
      "--demuxer=rawaudio",
      `--demuxer-rawaudio-rate=${MIXER_SAMPLE_RATE}`,
      "--demuxer-rawaudio-channels=stereo",
      "--demuxer-rawaudio-format=s16le",
      "--audio-buffer=0.04",
      ...resolveHostAudioArgs(),
      "-",
    ];

    log.info("Starting persistent host audio bus sink for dual-output mode");
    const child = spawn(getMpvExecutable(), args, {
      stdio: ["pipe", "ignore", "pipe"],
      windowsHide: true,
    });
    this.hostSinkProcess = child;

    child.stdin?.on("error", () => {
      // Ignore EPIPE when sink closes
    });
    child.on("exit", (code, signal) => {
      if (this.hostSinkProcess === child) {
        this.hostSinkProcess = null;
      }
      log.debug("Host audio bus sink exited", { code, signal });
    });
  }

  private stopHostSink(): void {
    const child = this.hostSinkProcess;
    this.hostSinkProcess = null;
    if (!child) return;
    try {
      child.stdin?.end();
      child.kill("SIGTERM");
    } catch {
      // Ignore
    }
  }

  private clearEncoderIdleTimer(): void {
    if (this.encoderIdleTimer) {
      clearTimeout(this.encoderIdleTimer);
      this.encoderIdleTimer = null;
    }
  }

  private scheduleEncoderIdleStop(): void {
    this.clearEncoderIdleTimer();
    this.encoderIdleTimer = setTimeout(() => {
      this.encoderIdleTimer = null;
      if (this.listeners.size === 0) {
        this.stopEncoder();
        if (this.mode !== "both") {
          this.stopMixer();
        }
      }
    }, ENCODER_IDLE_GRACE_MS);
  }

  private ensureEncoderRunning(): void {
    if (process.env.NODE_ENV === "test") return;
    if (
      this.encoderProcess &&
      this.encoderProcess.exitCode === null &&
      !this.encoderProcess.killed
    ) {
      return;
    }

    const bitrate = process.env.WEB_STREAM_BITRATE?.trim() || "192k";
    const args = [
      "-hide_banner",
      "-loglevel",
      "error",
      "-fflags",
      "nobuffer",
      "-flags",
      "low_delay",
      "-probesize",
      "32",
      "-analyzeduration",
      "0",
      "-f",
      "s16le",
      "-ar",
      String(MIXER_SAMPLE_RATE),
      "-ac",
      String(MIXER_CHANNELS),
      "-i",
      "pipe:0",
      "-c:a",
      "libmp3lame",
      "-b:a",
      bitrate,
      "-reservoir",
      "0",
      "-id3v2_version",
      "0",
      "-write_xing",
      "0",
      "-flush_packets",
      "1",
      "-f",
      "mp3",
      "pipe:1",
    ];

    log.info("Starting lazy live MP3 encoder for web listeners", { bitrate });
    const child = spawn(getFfmpegExecutable(), args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.encoderProcess = child;

    child.stdin?.on("error", () => {
      // Ignore EPIPE during shutdown
    });

    child.stdout?.on("data", (chunk: Buffer) => {
      const bytes = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      this.pushBurstChunk(bytes);
      for (const listener of [...this.listeners]) {
        try {
          listener.enqueue(bytes);
        } catch {
          this.listeners.delete(listener);
        }
      }
    });

    child.stderr?.on("data", (data: Buffer) => {
      const msg = data.toString().trim();
      if (msg) {
        log.warn("Web audio encoder stderr", { msg });
      }
    });

    child.on("exit", (code, signal) => {
      if (this.encoderProcess === child) {
        this.encoderProcess = null;
      }
      log.info("Live MP3 encoder stopped", { code, signal });
      if (this.listeners.size > 0 && this.mode !== "host") {
        // Self-heal encoder if unexpectedly terminated while listeners remain
        setTimeout(() => {
          if (this.listeners.size > 0 && this.mode !== "host") {
            this.ensureEncoderRunning();
          }
        }, 500);
      }
    });
  }

  private pushBurstChunk(chunk: Uint8Array): void {
    this.burstRing.push(chunk);
    this.burstRingBytes += chunk.byteLength;
    while (this.burstRingBytes > BURST_RING_MAX_BYTES && this.burstRing.length > 1) {
      const dropped = this.burstRing.shift()!;
      this.burstRingBytes -= dropped.byteLength;
    }
  }

  private stopEncoder(): void {
    this.clearEncoderIdleTimer();
    const child = this.encoderProcess;
    this.encoderProcess = null;
    this.burstRing = [];
    this.burstRingBytes = 0;
    if (!child) return;
    try {
      child.stdin?.end();
      child.kill("SIGTERM");
    } catch {
      // Ignore
    }
  }

  private closeAllListeners(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener.close();
      } catch {
        // Ignore
      }
    }
    this.listeners.clear();
  }

  shutdown(): void {
    this.clearEncoderIdleTimer();
    this.clearDualBusIdleTimer();
    this.dualBusActive = false;
    this.stopMixer();
    this.stopEncoder();
    this.stopHostSink();
    this.closeAllListeners();
    this.inputs.clear();
  }
}

export function getWebAudioStreamService(): WebAudioStreamService {
  return WebAudioStreamService.getInstance();
}

export function __resetWebAudioStreamServiceForTests(): void {
  WebAudioStreamService.resetInstanceForTests();
}
