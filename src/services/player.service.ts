import { spawn, execSync, type ChildProcess } from "node:child_process";
import { existsSync, unlinkSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { log } from "../utils/logger.ts";
import { getMpvYtdlRawOptions, getYtDlpExecutable } from "../utils/ytdlp.ts";
import { getMpvExecutable } from "../utils/runtime-dependencies.ts";
import {
  getWebAudioStreamService,
  MIXER_CHANNELS,
  MIXER_SAMPLE_RATE,
  type PcmInputHandle,
} from "./web-audio-stream.service.ts";

export type PlayerEventCallback = (event: {
  timePos?: number;
  duration?: number;
  paused?: boolean;
  eof?: boolean; // end of file (播放結束)
}) => void;

type SessionPurpose = "active" | "standby" | "retiring";
type SessionConfirmMode = "playback" | "preload";
type SessionSource =
  | { type: "youtube"; value: string }
  | { type: "stream"; value: string };

type SessionConfirmation = {
  mode: SessionConfirmMode;
  timer: ReturnType<typeof setTimeout>;
  settle: (ready: boolean) => void;
  reject: (error: Error) => void;
};

type PlayerSession = {
  id: number;
  purpose: SessionPurpose;
  source: SessionSource;
  volumeMultiplier: number;
  targetVolume: number;
  loudnessLkfs: number | null;
  appliedGainDb: number | null;
  duration: number | null;
  process: ChildProcess;
  ipcSocket: Socket | null;
  ipcBuffer?: string;
  ipcPath: string;
  ipcConnectRetries: number;
  eofHandled: boolean;
  ready: boolean;
  trackId: string | null;
  confirmation: SessionConfirmation | null;
  reusedDeck?: boolean;
  usingPcmBus: boolean;
  pcmInput: PcmInputHandle | null;
  pcmFifoPath: string | null;
  pcmReaderProcess: ChildProcess | null;
};

const CROSSFADE_TICK_MS = 50;
const RETIRING_STOP_GRACE_MS = 180;
const SESSION_VOLUME_RETRY_DELAY_MS = 120;
const MAX_USER_VOLUME = 100;
const MAX_SESSION_VOLUME = 200;
const MAX_TRACK_VOLUME_MULTIPLIER = 1;
const TARGET_LOUDNESS_LUFS = -14;
const MIN_STATIC_GAIN_DB = -16;
const MAX_STATIC_GAIN_DB = 6;
// 舊版相容濾鏡（僅 USE_LEGACY_LOUDNORM=1 時啟用）
const VOLUME_NORMALIZATION_FILTER =
  "loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000";
const PEAK_SAFETY_LIMITER_FILTER = "alimiter=limit=0.95";
const PCM_BUS_REALTIME_FILTER = "lavfi=[arealtime=limit=0.5]";

export function computeStaticLoudnessGainDb(
  loudnessLkfs: number | null | undefined,
): number | null {
  if (
    process.env.USE_LEGACY_LOUDNORM === "1" ||
    typeof loudnessLkfs !== "number" ||
    !Number.isFinite(loudnessLkfs)
  ) {
    return null;
  }

  const rawGain = TARGET_LOUDNESS_LUFS - loudnessLkfs;
  return Math.max(
    MIN_STATIC_GAIN_DB,
    Math.min(MAX_STATIC_GAIN_DB, Math.round(rawGain * 100) / 100),
  );
}

/**
 * 將目標分貝增益直接折算進 mpv 原生三次方音量曲線 amplitude = (V / 100)^3：
 * V_eff = V_base * 10^(gainDb / 60) → (V_eff / 100)^3 = (V_base / 100)^3 * 10^(gainDb / 20)。
 * 對於佔比 >95% 的衰減曲目（gainDb <= 0），可在 0 ms 額外 DSP 與零 lavfi 濾鏡圖下完成精確 -14 LUFS 平衡。
 */
export function computeEffectiveSessionVolume(
  baseVolume: number,
  gainDb: number | null | undefined,
  normalizationEnabled: boolean = true,
): number {
  if (
    !normalizationEnabled ||
    typeof gainDb !== "number" ||
    !Number.isFinite(gainDb) ||
    gainDb === 0
  ) {
    return Math.max(0, Math.min(MAX_SESSION_VOLUME, baseVolume));
  }

  const scaled = baseVolume * Math.pow(10, gainDb / 60);
  return Math.max(
    0,
    Math.min(MAX_SESSION_VOLUME, Math.round(scaled * 100) / 100),
  );
}

export function buildNormalizationAudioFilter(
  loudnessLkfs: number | null | undefined,
): {
  filter: string | null;
  mode: "native-lufs" | "lufs-static" | "loudnorm";
  gainDb: number | null;
} {
  if (process.env.USE_LEGACY_LOUDNORM === "1") {
    return {
      filter: `lavfi=[${VOLUME_NORMALIZATION_FILTER}]`,
      mode: "loudnorm",
      gainDb: null,
    };
  }

  const gainDb = computeStaticLoudnessGainDb(loudnessLkfs);
  if (gainDb !== null && gainDb <= 0) {
    // 衰減在數學上不可能削波：完全不掛任何 lavfi 濾鏡（0 ms 額外 DSP），由 mpv 原生混音器套用 V_eff
    return {
      filter: null,
      mode: "native-lufs",
      gainDb,
    };
  }

  if (gainDb !== null && gainDb > 0) {
    // 罕見極安靜曲目正向增益（<= +6 dB）：原生混音器套用 V_eff，僅掛極輕量峰值限制器防削波
    return {
      filter: `lavfi=[${PEAK_SAFETY_LIMITER_FILTER}]`,
      mode: "lufs-static",
      gainDb,
    };
  }

  // 極少數查無 LUFS 的新曲（<1%）：純峰值保護，不啟用會造成動態抽吸的 dynaudnorm 或 192kHz loudnorm
  return {
    filter: `lavfi=[${PEAK_SAFETY_LIMITER_FILTER}]`,
    mode: "lufs-static",
    gainDb: null,
  };
}

class PlayerService {
  private static instance: PlayerService;
  private readonly playbackConfirmationTimeoutMs = 30_000;
  private readonly preloadConfirmationTimeoutMs = 22_000;
  private readonly maxIpcRetries = 60;
  private activeSession: PlayerSession | null = null;
  private standbySession: PlayerSession | null = null;
  private retiringSessions = new Set<PlayerSession>();
  private intentionallyStoppedProcesses = new WeakSet<ChildProcess>();
  private currentVolume = 70;
  private isPlaying = false;
  private eventCallback: PlayerEventCallback | null = null;
  private playSessionId = 0;
  private crossfadeTimer: ReturnType<typeof setInterval> | null = null;
  private crossfadeFinalizeTimeout: ReturnType<typeof setTimeout> | null = null;
  private retiringStopTimeouts = new Map<number, ReturnType<typeof setTimeout>>();
  private volumeNormalizationEnabled = true;

  private constructor() {
    this.cleanupOrphanedMpvProcesses();
    this.setupExitHandlers();
  }

  private cleanupOrphanedMpvProcesses(): void {
    try {
      if (process.platform === "win32") {
        log.debug("Skipping orphaned mpv cleanup on Windows");
      } else {
        const result = execSync(
          `pgrep -f "input-ipc-server=/tmp/mpvsocket-" 2>/dev/null || true`,
          { encoding: "utf-8" },
        );
        const pids = result.trim().split("\n").filter(Boolean);

        if (pids.length > 0) {
          log.info("Found orphaned mpv processes, cleaning up", { pids });
          for (const pid of pids) {
            try {
              process.kill(parseInt(pid, 10), "SIGTERM");
            } catch {
              // 進程可能已結束
            }
          }
        }
      }
    } catch (error) {
      log.debug("Orphaned mpv cleanup skipped", { error });
    }
  }

  private setupExitHandlers(): void {
    const cleanup = () => {
      log.info("Server shutting down, cleaning up mpv processes");
      this.stop();
    };

    process.once("SIGINT", cleanup);
    process.once("SIGTERM", cleanup);
    process.once("exit", cleanup);
  }

  static getInstance(): PlayerService {
    if (!PlayerService.instance) {
      PlayerService.instance = new PlayerService();
    }
    return PlayerService.instance;
  }

  onEvent(callback: PlayerEventCallback): void {
    this.eventCallback = callback;
  }

  private getIpcPath(sessionId: number): string {
    if (process.platform === "win32") {
      return `\\\\.\\pipe\\mpvsocket-${process.pid}-${sessionId}`;
    }

    return `/tmp/mpvsocket-${process.pid}-${sessionId}`;
  }

  private getPcmFifoPath(sessionId: number): string {
    return `/tmp/sona-pcm-${process.pid}-${sessionId}.fifo`;
  }

  private createPcmFifoPipe(session: PlayerSession): string | null {
    const fifoPath = this.getPcmFifoPath(session.id);
    try {
      if (existsSync(fifoPath)) {
        unlinkSync(fifoPath);
      }
      execSync(`mkfifo "${fifoPath}"`, { stdio: "ignore" });
      // Open FIFO with O_RDWR (3<>) so warm-deck track reloads never trigger premature EOF,
      // and use dd bs=3840 (exact 20ms PCM frame) instead of cat's 256KB block buffer!
      const reader = spawn(
        "sh",
        ["-c", 'exec 3<>"$1"; exec dd bs=3840 <&3 2>/dev/null', "_", fifoPath],
        {
          stdio: ["ignore", "pipe", "ignore"],
          windowsHide: true,
        },
      );
      const inputHandle = getWebAudioStreamService().registerInput(session.id);
      session.pcmFifoPath = fifoPath;
      session.pcmReaderProcess = reader;
      session.pcmInput = inputHandle;

      reader.stdout?.on("data", (chunk: Buffer | Uint8Array) => {
        inputHandle.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      const closeInput = () => {
        if (session.pcmInput === inputHandle) {
          session.pcmInput = null;
        }
        inputHandle.close();
      };
      reader.once("exit", closeInput);
      reader.once("error", closeInput);
      return fifoPath;
    } catch (error) {
      log.error("Failed to create PCM FIFO pipe for WebAudioMixerBus", {
        error: error instanceof Error ? error.message : String(error),
        sessionId: session.id,
        fifoPath,
      });
      this.cleanupSessionPcmPipe(session);
      return null;
    }
  }

  private cleanupSessionPcmPipe(session: PlayerSession): void {
    if (session.pcmInput) {
      session.pcmInput.close();
      session.pcmInput = null;
    }
    if (session.pcmReaderProcess) {
      try {
        session.pcmReaderProcess.kill("SIGTERM");
      } catch {
        // Already exited
      }
      session.pcmReaderProcess = null;
    }
    if (session.pcmFifoPath) {
      try {
        if (existsSync(session.pcmFifoPath)) {
          unlinkSync(session.pcmFifoPath);
        }
      } catch {
        // Ignore cleanup errors
      }
      session.pcmFifoPath = null;
    }
  }

  private getAudioArgs(pcmFifoPath: string | null = null): string[] {
    if (pcmFifoPath) {
      log.debug("Using POSIX PCM FIFO for WebAudioMixerBus", { pcmFifoPath });
      return [
        "--ao=pcm",
        "--ao-pcm-waveheader=no",
        `--ao-pcm-file=${pcmFifoPath}`,
        `--audio-channels=${MIXER_CHANNELS === 2 ? "stereo" : "mono"}`,
        `--audio-samplerate=${MIXER_SAMPLE_RATE}`,
        "--audio-format=s16",
      ];
    }

    if (process.platform === "darwin") {
      log.debug("Using CoreAudio for macOS");
      return ["--ao=coreaudio"];
    }

    if (process.platform === "win32") {
      log.debug("Using WASAPI for Windows");
      return ["--ao=wasapi"];
    }

    log.debug("Using PulseAudio/ALSA for Linux");
    return ["--ao=pulse,alsa"];
  }

  private clampUserVolume(volume: number): number {
    return Math.max(0, Math.min(MAX_USER_VOLUME, volume));
  }

  private clampSessionVolume(volume: number): number {
    return Math.max(0, Math.min(MAX_SESSION_VOLUME, volume));
  }

  private normalizeVolumeMultiplier(multiplier: number | undefined): number {
    if (typeof multiplier !== "number" || !Number.isFinite(multiplier)) {
      return 1;
    }

    return Math.max(0.1, Math.min(MAX_TRACK_VOLUME_MULTIPLIER, multiplier));
  }

  private computeTargetVolume(
    userVolume: number,
    volumeMultiplier: number,
    loudnessLkfs?: number | null,
    usingPcmBus: boolean = false,
  ): number {
    // When routing through WebAudioMixerBus, master user volume (0-100) is applied right at the
    // mixer's 20ms output stage (~50ms latency!) so mpv source stays at base 100 and only handles
    // crossfade multiplier + per-track -14 LUFS normalization.
    const effectiveUserVolume = usingPcmBus ? 100 : userVolume;
    const base =
      effectiveUserVolume * this.normalizeVolumeMultiplier(volumeMultiplier);
    const gainDb = this.volumeNormalizationEnabled
      ? computeStaticLoudnessGainDb(loudnessLkfs)
      : null;
    return computeEffectiveSessionVolume(
      base,
      gainDb,
      this.volumeNormalizationEnabled,
    );
  }

  private refreshSessionTargetVolume(
    session: PlayerSession,
    userVolume: number = this.currentVolume,
  ): number {
    session.volumeMultiplier = this.normalizeVolumeMultiplier(
      session.volumeMultiplier,
    );
    session.targetVolume = this.computeTargetVolume(
      userVolume,
      session.volumeMultiplier,
      session.loudnessLkfs,
      session.usingPcmBus,
    );
    return session.targetVolume;
  }

  private buildSessionAudioFilter(
    session: PlayerSession,
    normFilter: string | null,
  ): string | null {
    const activeNorm = this.volumeNormalizationEnabled ? normFilter : null;
    if (!session.usingPcmBus) {
      return activeNorm;
    }
    // mpv --ao=pcm runs unthrottled by default; lavfi=[arealtime=limit=0.5] paces PCM to exact 1.00x
    // without blocking IPC, and resets cleanly on pause/seek (>0.5s gap) with zero catch-up burst.
    return activeNorm
      ? `${PCM_BUS_REALTIME_FILTER},${activeNorm}`
      : PCM_BUS_REALTIME_FILTER;
  }

  private buildMpvArgs(
    session: PlayerSession,
    options: { volume: number; startPaused: boolean; startSeconds?: number },
  ): string[] {
    const norm = buildNormalizationAudioFilter(session.loudnessLkfs);
    session.appliedGainDb = this.volumeNormalizationEnabled ? norm.gainDb : null;
    const sessionAf = this.buildSessionAudioFilter(session, norm.filter);
    const startSec =
      typeof options.startSeconds === "number" &&
      Number.isFinite(options.startSeconds) &&
      options.startSeconds > 1
        ? Math.floor(options.startSeconds)
        : null;
    const mpvArgs = [
      "--no-video",
      "--idle=yes",
      `--volume=${options.volume}`,
      `--volume-max=${MAX_SESSION_VOLUME}`,
      "--no-audio-display",
      "--msg-level=all=info",
      `--input-ipc-server=${session.ipcPath}`,
      "--cache=yes",
      "--cache-secs=30",
      "--network-timeout=60",
      "--gapless-audio=yes",
      ...(startSec !== null ? [`--start=${startSec}`] : []),
      ...(options.startPaused ? ["--pause=yes"] : []),
      ...(sessionAf ? [`--af=${sessionAf}`] : []),
      ...this.getAudioArgs(session.pcmFifoPath),
    ];

    if (session.source.type === "youtube") {
      mpvArgs.push(`--script-opts-append=ytdl_hook-ytdl_path=${getYtDlpExecutable()}`);
      const ytdlRawOptions = getMpvYtdlRawOptions();
      if (ytdlRawOptions.length > 0) {
        mpvArgs.push(`--ytdl-raw-options=${ytdlRawOptions.join(",")}`);
      }

      mpvArgs.push(`https://www.youtube.com/watch?v=${session.source.value}`);
      return mpvArgs;
    }

    mpvArgs.push(session.source.value);
    return mpvArgs;
  }

  private isTrackedSession(session: PlayerSession): boolean {
    return (
      this.activeSession === session ||
      this.standbySession === session ||
      this.retiringSessions.has(session)
    );
  }

  private clearCrossfadeTimer(): void {
    if (this.crossfadeTimer) {
      clearInterval(this.crossfadeTimer);
      this.crossfadeTimer = null;
    }
  }

  private clearCrossfadeFinalizeTimeout(): void {
    if (this.crossfadeFinalizeTimeout) {
      clearTimeout(this.crossfadeFinalizeTimeout);
      this.crossfadeFinalizeTimeout = null;
    }
  }

  private clearRetiringStopTimeout(sessionId: number): void {
    const timeout = this.retiringStopTimeouts.get(sessionId);
    if (!timeout) {
      return;
    }

    clearTimeout(timeout);
    this.retiringStopTimeouts.delete(sessionId);
  }

  private clearAllRetiringStopTimeouts(): void {
    for (const timeout of this.retiringStopTimeouts.values()) {
      clearTimeout(timeout);
    }

    this.retiringStopTimeouts.clear();
  }

  private beginSessionConfirmation(
    session: PlayerSession,
    mode: SessionConfirmMode,
    settle: (ready: boolean) => void,
    reject: (error: Error) => void,
  ): void {
    this.clearSessionConfirmation(session);

    const timer = setTimeout(() => {
      if (mode === "playback") {
        this.rejectSessionConfirmation(
          session,
          new Error(`Timed out waiting for playback progress for session ${session.id}`),
        );
        return;
      }

      this.rejectSessionConfirmation(
        session,
        new Error(`Timed out while preloading track for session ${session.id}`),
      );
    }, mode === "playback" ? this.playbackConfirmationTimeoutMs : this.preloadConfirmationTimeoutMs);

    session.confirmation = {
      mode,
      timer,
      settle,
      reject,
    };
  }

  private clearSessionConfirmation(session: PlayerSession): void {
    if (!session.confirmation) {
      return;
    }

    clearTimeout(session.confirmation.timer);
    session.confirmation = null;
  }

  private resolveSessionConfirmation(
    session: PlayerSession,
    ready: boolean,
  ): boolean {
    if (!session.confirmation) {
      return false;
    }

    clearTimeout(session.confirmation.timer);
    const { settle } = session.confirmation;
    session.confirmation = null;
    session.ready = ready;
    settle(ready);
    return true;
  }

  private rejectSessionConfirmation(
    session: PlayerSession,
    error: Error,
  ): boolean {
    if (!session.confirmation) {
      return false;
    }

    clearTimeout(session.confirmation.timer);
    const { reject } = session.confirmation;
    session.confirmation = null;
    reject(error);
    return true;
  }

  private sendIpcCommand(session: PlayerSession, command: unknown[]): boolean {
    if (!session.ipcSocket || session.ipcSocket.destroyed) {
      log.debug("Cannot send IPC command: socket not connected", {
        sessionId: session.id,
        purpose: session.purpose,
      });
      return false;
    }

    session.ipcSocket.write(`${JSON.stringify({ command })}\n`);
    return true;
  }

  private setSessionPaused(session: PlayerSession, paused: boolean): boolean {
    return this.sendIpcCommand(session, ["set_property", "pause", paused]);
  }

  private setSessionVolume(session: PlayerSession, volume: number): boolean {
    const nextVolume = this.clampSessionVolume(volume);
    log.debug("Applying session volume", {
      sessionId: session.id,
      purpose: session.purpose,
      trackId: session.trackId,
      volumeMultiplier: session.volumeMultiplier,
      targetVolume: session.targetVolume,
      requestedVolume: volume,
      appliedVolume: nextVolume,
    });
    return this.sendIpcCommand(session, ["set_property", "volume", nextVolume]);
  }

  private ensureSessionTargetVolume(
    session: PlayerSession,
    options: {
      onlyWhenActive?: boolean;
      onlyWhenNoCrossfade?: boolean;
      retryDelayMs?: number;
    } = {},
  ): void {
    const applyTargetVolume = () => {
      if (!this.isTrackedSession(session)) {
        return;
      }

      if (options.onlyWhenActive && this.activeSession !== session) {
        return;
      }

      if (options.onlyWhenNoCrossfade && this.crossfadeTimer) {
        return;
      }

      this.setSessionVolume(session, session.targetVolume);
    };

    applyTargetVolume();
    setTimeout(
      applyTargetVolume,
      options.retryDelayMs ?? SESSION_VOLUME_RETRY_DELAY_MS,
    );
  }

  private promoteStandbyToActive(
    trackId: string,
  ): { incoming: PlayerSession; outgoing: PlayerSession | null } | null {
    const standby = this.standbySession;
    if (!standby || !standby.ready || standby.trackId !== trackId) {
      return null;
    }

    const outgoing = this.activeSession;
    this.clearCrossfadeTimer();
    this.clearCrossfadeFinalizeTimeout();
    this.refreshSessionTargetVolume(standby);
    this.standbySession = null;
    this.activeSession = standby;
    standby.purpose = "active";

    return {
      incoming: standby,
      outgoing,
    };
  }

  private finalizeCrossfadeVolumes(
    outgoing: PlayerSession,
    incoming: PlayerSession,
  ): void {
    if (this.activeSession !== incoming) {
      return;
    }

    this.clearCrossfadeTimer();
    this.clearCrossfadeFinalizeTimeout();
    this.setSessionVolume(outgoing, 0);
    this.ensureSessionTargetVolume(incoming, {
      onlyWhenActive: true,
      onlyWhenNoCrossfade: true,
    });
  }

  private connectSessionIpc(session: PlayerSession): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const attemptConnect = () => {
        if (!this.isTrackedSession(session)) {
          reject(new Error(`Session ${session.id} is no longer tracked`));
          return;
        }

        log.debug("Attempting IPC connection", {
          path: session.ipcPath,
          sessionId: session.id,
          purpose: session.purpose,
        });

        const socket = connect(session.ipcPath);
        session.ipcSocket = socket;

        socket.on("connect", () => {
          if (session.ipcSocket !== socket) {
            log.debug("Ignoring stale IPC socket connection", {
              sessionId: session.id,
            });
            socket.destroy();
            return;
          }

          log.info("IPC socket connected", {
            sessionId: session.id,
            purpose: session.purpose,
          });
          session.ipcConnectRetries = 0;
          this.sendIpcCommand(session, ["observe_property", 1, "time-pos"]);
          this.sendIpcCommand(session, ["observe_property", 2, "duration"]);
          this.sendIpcCommand(session, ["observe_property", 3, "pause"]);
          this.sendIpcCommand(session, ["observe_property", 4, "eof-reached"]);
          this.sendIpcCommand(session, ["observe_property", 5, "idle-active"]);

          resolve();
        });

        socket.on("data", (data: Buffer) => {
          if (session.ipcSocket !== socket) {
            log.debug("Ignoring stale IPC socket payload", {
              sessionId: session.id,
            });
            return;
          }

          this.handleIpcMessage(session, data.toString());
        });

        socket.on("error", (err: Error) => {
          if (session.ipcSocket !== socket) {
            log.debug("Ignoring stale IPC socket error", {
              error: err.message,
              sessionId: session.id,
            });
            return;
          }

          log.debug("IPC socket error", {
            error: err.message,
            sessionId: session.id,
            purpose: session.purpose,
          });

          const maxRetries =
            process.platform === "win32"
              ? this.maxIpcRetries * 2
              : this.maxIpcRetries;

          if (
            session.ipcConnectRetries < maxRetries &&
            this.isTrackedSession(session)
          ) {
            session.ipcConnectRetries += 1;
            // 自適應退避：前幾次 15–40ms 毫秒級搶連，大幅壓低冷啟延遲
            const backoffMs = Math.min(
              200,
              15 * Math.pow(1.45, Math.min(session.ipcConnectRetries - 1, 8)),
            );
            setTimeout(attemptConnect, Math.round(backoffMs));
          } else {
            reject(
              new Error(
                `Failed to connect to IPC socket after ${maxRetries} attempts`,
              ),
            );
          }
        });

        socket.on("close", () => {
          if (session.ipcSocket !== socket) {
            return;
          }

          log.debug("IPC socket closed", {
            sessionId: session.id,
            purpose: session.purpose,
          });
          session.ipcSocket = null;
        });
      };

      attemptConnect();
    });
  }

  private handleIpcMessage(session: PlayerSession, data: string): void {
    const lines = `${session.ipcBuffer ?? ""}${data}`.split("\n");
    session.ipcBuffer = lines.pop() ?? "";

    log.debug("IPC message received", {
      rawData: data.substring(0, 200),
      lineCount: lines.length,
      sessionId: session.id,
      purpose: session.purpose,
    });

    for (const line of lines) {
      try {
        const message = JSON.parse(line);
        log.debug("IPC parsed", {
          event: message.event,
          name: message.name,
          data: message.data,
          sessionId: session.id,
          purpose: session.purpose,
        });

        if (message.event === "file-loaded") {
          if (session.confirmation?.mode === "preload") {
            this.resolveSessionConfirmation(session, true);
          }
          continue;
        }

        if (message.event === "end-file" && message.reason === "error") {
          this.rejectSessionConfirmation(session, new Error("mpv failed to load media"));
          continue;
        }

        if (message.event === "property-change") {
          this.handlePropertyChange(session, message);
        }
      } catch {
        // 忽略無法解析的訊息
      }
    }
  }

  private handlePropertyChange(
    session: PlayerSession,
    message: { name: string; data: number | boolean },
  ): void {
    if (
      message.name === "duration" &&
      typeof message.data === "number" &&
      Number.isFinite(message.data) &&
      message.data >= 0
    ) {
      session.duration = message.data;
    }

    if (message.name === "time-pos") {
      if (
        session.confirmation?.mode === "playback" &&
        typeof message.data === "number" &&
        message.data > 0
      ) {
        this.resolveSessionConfirmation(session, true);
      }
    } else if (
      message.name === "duration" &&
      session.confirmation?.mode === "preload" &&
      typeof message.data === "number" &&
      message.data > 0
    ) {
      this.resolveSessionConfirmation(session, true);
    } else {
      log.info("Property change", {
        name: message.name,
        data: message.data,
        sessionId: session.id,
        purpose: session.purpose,
      });
    }

    if (session !== this.activeSession || !this.eventCallback) {
      return;
    }

    // 尚未確認成功出聲的 session（含剛連線 IPC 的初始 pause:false 與載入失敗的 end-file error）
    // 絕不可將殘留的 pause / eof-reached / idle-active 轉發給 QueueService，
    // 否則會在實際出聲前誤報 isPlaying: true（造成假進度條亂跑再跳回 0）或觸發假 EOF。
    if (
      !session.ready &&
      (message.name === "pause" ||
        message.name === "eof-reached" ||
        message.name === "idle-active")
    ) {
      return;
    }

    const event: {
      timePos?: number;
      duration?: number;
      paused?: boolean;
      eof?: boolean;
    } = {};

    switch (message.name) {
      case "time-pos":
        event.timePos = message.data as number;
        break;

      case "duration":
        event.duration = message.data as number;
        break;

      case "pause":
        event.paused = message.data as boolean;
        this.isPlaying = !event.paused;
        break;

      case "eof-reached":
        event.eof = message.data as boolean;
        if (event.eof) {
          this.isPlaying = false;
          session.eofHandled = true;
          log.info("End of file reached", { sessionId: session.id });
        }
        break;

      case "idle-active":
        if (message.data === true && !session.eofHandled) {
          log.info("mpv entered idle mode, triggering EOF fallback", {
            sessionId: session.id,
          });
          this.isPlaying = false;
          session.eofHandled = true;
          event.eof = true;
        } else if (message.data === true) {
          log.debug("mpv idle mode already handled via eof-reached", {
            sessionId: session.id,
          });
        }
        break;
    }

    this.eventCallback(event);
  }

  private markProcessAsIntentionallyStopped(
    process: ChildProcess | null,
  ): void {
    if (process) {
      this.intentionallyStoppedProcesses.add(process);
    }
  }

  private consumeIntentionallyStoppedProcess(process: ChildProcess): boolean {
    if (!this.intentionallyStoppedProcesses.has(process)) {
      return false;
    }

    this.intentionallyStoppedProcesses.delete(process);
    return true;
  }

  private spawnSession(options: {
    source: SessionSource;
    purpose: SessionPurpose;
    trackId?: string | null;
    startPaused?: boolean;
    startSeconds?: number;
    volume?: number;
    volumeMultiplier?: number;
    loudnessLkfs?: number | null;
    confirmMode: SessionConfirmMode;
  }): { session: PlayerSession; ready: Promise<boolean> } {
    const sessionId = ++this.playSessionId;
    const webAudioBus = getWebAudioStreamService();
    const usePcmBus =
      process.platform !== "win32" && webAudioBus.isUsingPcmBus();
    const session: PlayerSession = {
      id: sessionId,
      purpose: options.purpose,
      source: options.source,
      volumeMultiplier: this.normalizeVolumeMultiplier(options.volumeMultiplier),
      targetVolume: 0,
      loudnessLkfs: options.loudnessLkfs ?? null,
      appliedGainDb: null,
      duration: null,
      process: null as unknown as ChildProcess,
      ipcSocket: null,
      ipcPath: this.getIpcPath(sessionId),
      ipcConnectRetries: 0,
      eofHandled: false,
      ready: false,
      trackId: options.trackId ?? null,
      confirmation: null,
      reusedDeck: false,
      usingPcmBus: usePcmBus,
      pcmInput: null,
      pcmFifoPath: null,
      pcmReaderProcess: null,
    };

    if (usePcmBus) {
      const fifoPath = this.createPcmFifoPipe(session);
      if (!fifoPath) {
        session.usingPcmBus = false;
      }
    }

    const startPaused = options.startPaused ?? false;
    const userVolume =
      options.volume !== undefined
        ? this.clampUserVolume(options.volume)
        : this.currentVolume;
    session.targetVolume = this.computeTargetVolume(
      userVolume,
      session.volumeMultiplier,
      session.loudnessLkfs,
      session.usingPcmBus,
    );
    if (session.usingPcmBus) {
      webAudioBus.setMasterVolume(userVolume);
    }
    const mpvArgs = this.buildMpvArgs(session, {
      volume: session.targetVolume,
      startPaused,
      startSeconds: options.startSeconds,
    });
    const mpvCommand = getMpvExecutable();

    log.info("Spawning mpv process", {
      command: mpvCommand,
      argsCount: mpvArgs.length,
      sessionId: session.id,
      purpose: session.purpose,
      trackId: session.trackId,
      ipcPath: session.ipcPath,
      platform: process.platform,
      startPaused,
      usePcmBus: session.usingPcmBus,
    });

    const spawnedProcess = spawn(mpvCommand, mpvArgs, {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    session.process = spawnedProcess;

    const ready = new Promise<boolean>((resolve, reject) => {
      let settled = false;
      const settleReady = (value: boolean) => {
        if (settled) {
          return;
        }

        settled = true;
        resolve(value);
      };
      const rejectReady = (error: Error) => {
        if (settled) {
          return;
        }

        settled = true;
        reject(error);
      };

      // Arm before connecting: observe_property can deliver progress immediately.
      this.beginSessionConfirmation(session, options.confirmMode, settleReady, rejectReady);
      const ipcDelay = process.platform === "win32" ? 80 : 15;
      setTimeout(() => {
        if (!this.isTrackedSession(session)) return;
        this.connectSessionIpc(session)
          .catch((error) => {
            if (!this.isTrackedSession(session)) {
              log.debug("Skipping IPC connection failure for untracked session", {
                error: error.message,
                sessionId: session.id,
                purpose: session.purpose,
                ipcPath: session.ipcPath,
              });
              return;
            }

            log.error(
              "Failed to connect IPC - playback cannot be confirmed",
              {
                error: error.message,
                sessionId: session.id,
                purpose: session.purpose,
                ipcPath: session.ipcPath,
              },
            );

            this.rejectSessionConfirmation(session, error);
            this.stopSpecificSession(session);
            rejectReady(error);
          });
      }, ipcDelay);

      spawnedProcess.stderr?.on("data", (data: Buffer) => {
        const error = data.toString().trim();
        if (error) {
          log.warn("mpv stderr", {
            output: error,
            sessionId: session.id,
            purpose: session.purpose,
          });
        }
      });

      spawnedProcess.stdout?.on("data", (data: Buffer) => {
        const output = data.toString().trim();
        if (output) {
          log.debug("mpv stdout", {
            output: output.substring(0, 200),
            sessionId: session.id,
            purpose: session.purpose,
          });
        }
      });

      spawnedProcess.on("exit", (code, signal) => {
        this.handleSessionExit(session, code, signal, settleReady, rejectReady);
      });

      spawnedProcess.on("error", (error: Error) => {
        log.error("mpv process error", {
          error: error.message,
          sessionId: session.id,
          purpose: session.purpose,
        });

        if ("code" in error && error.code === "ENOENT") {
          rejectReady(
            new Error(
              "mpv executable not found. Install mpv and ensure it's in PATH.",
            ),
          );
          return;
        }

        rejectReady(error);
      });
    });

    return {
      session,
      ready,
    };
  }

  private handleSessionExit(
    session: PlayerSession,
    code: number | null,
    signal: NodeJS.Signals | null,
    settleReady: (ready: boolean) => void,
    rejectReady: (error: Error) => void,
  ): void {
    const intentionallyStopped = this.consumeIntentionallyStoppedProcess(
      session.process,
    );
    const wasActive = this.activeSession === session;
    const wasStandby = this.standbySession === session;

    log.info("mpv process exited", {
      code,
      signal,
      sessionId: session.id,
      purpose: session.purpose,
      eofHandled: session.eofHandled,
      isPlaying: this.isPlaying,
      intentionallyStopped,
    });

    if (wasActive) {
      this.isPlaying = false;
      this.activeSession = null;
    }

    if (wasStandby) {
      this.standbySession = null;
    }

    if (this.retiringSessions.has(session)) {
      this.retiringSessions.delete(session);
      this.clearRetiringStopTimeout(session.id);
    }

    this.cleanupSessionPcmPipe(session);

    if (session.ipcSocket && !session.ipcSocket.destroyed) {
      session.ipcSocket.destroy();
    }

    if (intentionallyStopped) {
      if (!this.resolveSessionConfirmation(session, false)) {
        settleReady(false);
      }
      return;
    }

    if (!session.ready) {
      const error =
        code !== null && code > 0
          ? new Error(`mpv exited with code ${code}`)
          : new Error(
              `mpv exited before playback was confirmed (${code ?? signal ?? "unknown"})`,
            );
      if (!this.rejectSessionConfirmation(session, error)) {
        rejectReady(error);
      }
      return;
    }

    if (code === 0) {
      if (!this.resolveSessionConfirmation(session, true)) {
        settleReady(true);
      }

      if (wasActive && !session.eofHandled && this.eventCallback) {
        session.eofHandled = true;
        this.eventCallback({ eof: true });
      }
      return;
    }

    // 已確認正常播放中的 active mpv 若於播到一半異常中斷（如網路抖動、串流提前過期、ALSA 錯誤），
    // 自動觸發 EOF 復原推進下一首，避免無線電台靜默卡死
    if (wasActive && !session.eofHandled && this.eventCallback) {
      log.warn("Active mpv session exited unexpectedly mid-playback; triggering EOF recovery", {
        code,
        signal,
        sessionId: session.id,
        trackId: session.trackId,
      });
      session.eofHandled = true;
      this.eventCallback({ eof: true });
      return;
    }

    if (code !== null && code > 0) {
      const error = new Error(`mpv exited with code ${code}`);
      if (!this.rejectSessionConfirmation(session, error)) {
        rejectReady(error);
      }
    }
  }

  private stopSpecificSession(session: PlayerSession | null): void {
    if (!session) {
      return;
    }

    this.clearSessionConfirmation(session);
    this.clearRetiringStopTimeout(session.id);

    if (this.activeSession === session) {
      this.activeSession = null;
    }

    if (this.standbySession === session) {
      this.standbySession = null;
    }

    if (this.retiringSessions.has(session)) {
      this.retiringSessions.delete(session);
    }

    this.cleanupSessionPcmPipe(session);

    if (session.ipcSocket && !session.ipcSocket.destroyed) {
      session.ipcSocket.destroy();
      session.ipcSocket = null;
    }

    try {
      this.markProcessAsIntentionallyStopped(session.process);
      session.process.kill("SIGTERM");
      log.debug("mpv process killed", {
        sessionId: session.id,
        purpose: session.purpose,
      });
    } catch (error) {
      log.error("Error killing mpv process", {
        error,
        sessionId: session.id,
        purpose: session.purpose,
      });
    }
  }

  private stopAllSessions(): void {
    this.clearCrossfadeTimer();
    this.clearCrossfadeFinalizeTimeout();
    this.clearAllRetiringStopTimeouts();
    this.stopSpecificSession(this.activeSession);
    this.stopSpecificSession(this.standbySession);

    for (const session of [...this.retiringSessions]) {
      this.stopSpecificSession(session);
    }

    this.retiringSessions.clear();
    this.isPlaying = false;
  }

  private scheduleRetiringStop(session: PlayerSession, durationMs: number): void {
    this.clearRetiringStopTimeout(session.id);
    this.retiringStopTimeouts.set(
      session.id,
      setTimeout(() => {
        this.stopSpecificSession(session);
      }, durationMs + RETIRING_STOP_GRACE_MS),
    );
  }

  private finalizeCrossfadeInterruption(): void {
    if (this.retiringSessions.size === 0) {
      return;
    }

    this.clearCrossfadeTimer();
    this.clearCrossfadeFinalizeTimeout();
    for (const session of [...this.retiringSessions]) {
      this.stopSpecificSession(session);
    }

    if (this.activeSession) {
      this.ensureSessionTargetVolume(this.activeSession, {
        onlyWhenActive: true,
        onlyWhenNoCrossfade: true,
      });
    }
  }

  private canReuseWarmSession(session: PlayerSession | null): session is PlayerSession {
    const expectPcmBus =
      process.platform !== "win32" &&
      getWebAudioStreamService().isUsingPcmBus();
    return Boolean(
      session &&
        session.usingPcmBus === expectPcmBus &&
        session.ipcSocket &&
        !session.ipcSocket.destroyed &&
        session.process &&
        session.process.exitCode === null &&
        !session.process.killed,
    );
  }

  private applyNormalizationFilterToSession(session: PlayerSession): void {
    const previousTarget = session.targetVolume;
    const nextTarget = this.refreshSessionTargetVolume(session);
    const volumeChanged = nextTarget !== previousTarget;

    if (!this.volumeNormalizationEnabled) {
      session.appliedGainDb = null;
      const sessionAf = this.buildSessionAudioFilter(session, null);
      if (sessionAf) {
        this.sendIpcCommand(session, ["af", "set", sessionAf]);
      } else {
        this.sendIpcCommand(session, ["af", "clr", ""]);
      }
      if (volumeChanged && (session !== this.activeSession || !this.crossfadeTimer)) {
        this.setSessionVolume(session, nextTarget);
      }
      return;
    }

    const norm = buildNormalizationAudioFilter(session.loudnessLkfs);
    session.appliedGainDb = norm.gainDb;
    const sessionAf = this.buildSessionAudioFilter(session, norm.filter);
    if (sessionAf) {
      this.sendIpcCommand(session, ["af", "set", sessionAf]);
    } else {
      this.sendIpcCommand(session, ["af", "clr", ""]);
    }
    if (volumeChanged && (session !== this.activeSession || !this.crossfadeTimer)) {
      this.setSessionVolume(session, nextTarget);
    }
  }

  private loadIntoWarmSession(
    session: PlayerSession,
    options: {
      source: SessionSource;
      trackId?: string | null;
      startPaused: boolean;
      volumeMultiplier?: number;
      loudnessLkfs?: number | null;
      confirmMode: SessionConfirmMode;
    },
  ): Promise<boolean> {
    this.clearSessionConfirmation(session);
    session.source = options.source;
    session.trackId = options.trackId ?? null;
    session.volumeMultiplier = this.normalizeVolumeMultiplier(
      options.volumeMultiplier,
    );
    session.loudnessLkfs = options.loudnessLkfs ?? null;
    session.duration = null;
    session.eofHandled = false;
    session.ready = false;
    session.reusedDeck = true;
    this.refreshSessionTargetVolume(session);

    const mediaTarget =
      options.source.type === "youtube"
        ? `https://www.youtube.com/watch?v=${options.source.value}`
        : options.source.value;

    const ready = new Promise<boolean>((resolve, reject) => {
      let settled = false;
      const settleReady = (val: boolean) => {
        if (settled) return;
        settled = true;
        resolve(val);
      };
      const rejectReady = (err: Error) => {
        if (settled) return;
        settled = true;
        reject(err);
      };

      this.beginSessionConfirmation(
        session,
        options.confirmMode,
        settleReady,
        rejectReady,
      );

      this.applyNormalizationFilterToSession(session);
      this.setSessionVolume(session, session.targetVolume);
      this.setSessionPaused(session, options.startPaused);
      const sent = this.sendIpcCommand(session, [
        "loadfile",
        mediaTarget,
        "replace",
      ]);

      if (!sent) {
        this.rejectSessionConfirmation(
          session,
          new Error("Warm mpv IPC socket disconnected"),
        );
      }
    });

    return ready;
  }

  private async playSource(
    source: SessionSource,
    options: {
      trackId?: string | null;
      volume?: number;
      volumeMultiplier?: number;
      loudnessLkfs?: number | null;
      startSeconds?: number;
      forceRespawn?: boolean;
    } = {},
  ): Promise<void> {
    if (options.volume !== undefined) {
      this.currentVolume = this.clampUserVolume(options.volume);
    }

    const trackId =
      options.trackId ?? (source.type === "youtube" ? source.value : null);

    // 常駐溫熱 Deck 重用：已有連線中的 mpv 時直接 loadfile，切歌延遲從 ~708ms 降至 ~47ms
    if (
      !options.forceRespawn &&
      !(options.startSeconds && options.startSeconds > 1) &&
      source.type === "stream" &&
      this.retiringSessions.size === 0 &&
      this.canReuseWarmSession(this.activeSession)
    ) {
      const warmSession = this.activeSession;
      this.clearCrossfadeTimer();
      this.clearCrossfadeFinalizeTimeout();
      if (this.standbySession) {
        this.stopSpecificSession(this.standbySession);
      }

      log.info("Reusing warm persistent mpv deck", {
        sessionId: warmSession.id,
        trackId,
        loudnessLkfs: options.loudnessLkfs ?? null,
      });

      this.isPlaying = true;
      try {
        const didStart = await this.loadIntoWarmSession(warmSession, {
          source,
          trackId,
          startPaused: false,
          volumeMultiplier: options.volumeMultiplier,
          loudnessLkfs: options.loudnessLkfs,
          confirmMode: "playback",
        });
        if (!didStart) {
          throw new Error("Warm deck playback cancelled before start");
        }
        return;
      } catch (warmError) {
        log.warn("Warm mpv deck load failed, respawning fresh deck", {
          error:
            warmError instanceof Error ? warmError.message : String(warmError),
        });
        // 退回標準冷啟動路徑
      }
    }

    this.stopAllSessions();

    const { session, ready } = this.spawnSession({
      source,
      purpose: "active",
      confirmMode: "playback",
      startPaused: false,
      startSeconds: options.startSeconds,
      volume: this.currentVolume,
      volumeMultiplier: options.volumeMultiplier,
      loudnessLkfs: options.loudnessLkfs,
      trackId,
    });

    this.activeSession = session;
    this.isPlaying = true;

    try {
      const didStart = await ready;
      if (!didStart) {
        if (this.activeSession === session) {
          this.stopSpecificSession(session);
        }
        this.isPlaying = false;
        throw new Error("Playback session was cancelled before start");
      }

      if (this.activeSession === session) {
        this.ensureSessionTargetVolume(session, {
          onlyWhenActive: true,
          onlyWhenNoCrossfade: true,
        });
      }
    } catch (error) {
      if (this.activeSession === session) {
        this.stopSpecificSession(session);
      }
      this.isPlaying = false;
      throw error;
    }
  }

  async play(
    videoId: string,
    options: {
      volume?: number;
      volumeMultiplier?: number;
      loudnessLkfs?: number | null;
      startSeconds?: number;
      forceRespawn?: boolean;
    } = {},
  ): Promise<void> {
    log.info("Playing video", {
      videoId,
      volume: options.volume ?? this.currentVolume,
      volumeMultiplier: options.volumeMultiplier ?? 1,
    });

    await this.playSource(
      { type: "youtube", value: videoId },
      {
        trackId: videoId,
        volume: options.volume,
        volumeMultiplier: options.volumeMultiplier,
        loudnessLkfs: options.loudnessLkfs,
        startSeconds: options.startSeconds,
        forceRespawn: options.forceRespawn,
      },
    );
  }

  async playUrl(
    streamUrl: string,
    options: {
      trackId?: string | null;
      volume?: number;
      volumeMultiplier?: number;
      loudnessLkfs?: number | null;
      startSeconds?: number;
      forceRespawn?: boolean;
    } = {},
  ): Promise<void> {
    log.info("Playing stream URL", {
      volume: options.volume ?? this.currentVolume,
      volumeMultiplier: options.volumeMultiplier ?? 1,
      trackId: options.trackId ?? null,
    });

    await this.playSource(
      { type: "stream", value: streamUrl },
      options,
    );
  }

  async preloadUrl(
    trackId: string,
    streamUrl: string,
    options: {
      volumeMultiplier?: number;
      loudnessLkfs?: number | null;
    } = {},
  ): Promise<boolean> {
    if (
      this.standbySession?.trackId === trackId &&
      this.standbySession.ready
    ) {
      this.standbySession.volumeMultiplier = this.normalizeVolumeMultiplier(
        options.volumeMultiplier,
      );
      this.refreshSessionTargetVolume(this.standbySession);
      this.ensureSessionTargetVolume(this.standbySession);
      return true;
    }

    // 待機 Deck B 若已連線存活，直接 loadfile 重用（零新程序）
    if (this.canReuseWarmSession(this.standbySession)) {
      const warmStandby = this.standbySession;
      try {
        const isReady = await this.loadIntoWarmSession(warmStandby, {
          source: { type: "stream", value: streamUrl },
          trackId,
          startPaused: true,
          volumeMultiplier: options.volumeMultiplier,
          loudnessLkfs: options.loudnessLkfs,
          confirmMode: "preload",
        });
        return Boolean(
          isReady &&
            this.standbySession === warmStandby &&
            warmStandby.ready &&
            warmStandby.trackId === trackId,
        );
      } catch {
        this.stopSpecificSession(warmStandby);
      }
    }

    if (this.standbySession) {
      this.stopSpecificSession(this.standbySession);
    }

    const { session, ready } = this.spawnSession({
      source: { type: "stream", value: streamUrl },
      purpose: "standby",
      confirmMode: "preload",
      startPaused: true,
      volumeMultiplier: options.volumeMultiplier,
      loudnessLkfs: options.loudnessLkfs,
      trackId,
    });

    this.standbySession = session;

    try {
      const isReady = await ready;
      if (
        isReady &&
        this.standbySession === session &&
        session.ready &&
        session.trackId === trackId
      ) {
        this.ensureSessionTargetVolume(session);
      }
      return Boolean(
        isReady &&
          this.standbySession === session &&
          session.ready &&
          session.trackId === trackId,
      );
    } catch (error) {
      if (this.standbySession === session) {
        this.stopSpecificSession(session);
      }
      throw error;
    }
  }

  cancelPreload(trackId?: string): void {
    if (!this.standbySession) {
      return;
    }

    if (trackId && this.standbySession.trackId !== trackId) {
      return;
    }

    this.stopSpecificSession(this.standbySession);
  }

  getPreloadedTrackId(): string | null {
    if (!this.standbySession?.ready) {
      return null;
    }

    return this.standbySession.trackId;
  }

  isTrackPreloaded(trackId: string): boolean {
    return this.getPreloadedTrackId() === trackId;
  }

  async playPreloaded(trackId: string): Promise<boolean> {
    const promoted = this.promoteStandbyToActive(trackId);
    if (!promoted) {
      return false;
    }

    const { incoming, outgoing } = promoted;
    this.setSessionPaused(incoming, false);
    this.ensureSessionTargetVolume(incoming, {
      onlyWhenActive: true,
      onlyWhenNoCrossfade: true,
    });

    if (outgoing) {
      this.stopSpecificSession(outgoing);
    }

    this.isPlaying = true;
    return true;
  }

  async crossfadeToPreloaded(
    trackId: string,
    durationMs: number,
  ): Promise<boolean> {
    if (!this.activeSession) {
      return false;
    }

    const promoted = this.promoteStandbyToActive(trackId);
    if (!promoted?.outgoing) {
      return false;
    }

    const { incoming, outgoing } = promoted;
    outgoing.purpose = "retiring";
    this.retiringSessions.add(outgoing);

    this.setSessionVolume(incoming, 0);
    this.setSessionPaused(incoming, false);

    const totalDuration = Math.max(CROSSFADE_TICK_MS, durationMs);
    const startedAt = Date.now();

    const applyVolumes = () => {
      const elapsed = Date.now() - startedAt;
      const progress = Math.max(0, Math.min(1, elapsed / totalDuration));
      const fadeOutFactor = Math.cos((progress * Math.PI) / 2);
      const fadeInFactor = Math.sin((progress * Math.PI) / 2);

      this.setSessionVolume(outgoing, outgoing.targetVolume * fadeOutFactor);
      this.setSessionVolume(incoming, incoming.targetVolume * fadeInFactor);

      if (progress >= 1) {
        this.finalizeCrossfadeVolumes(outgoing, incoming);
      }
    };

    applyVolumes();
    this.crossfadeTimer = setInterval(applyVolumes, CROSSFADE_TICK_MS);
    this.clearCrossfadeFinalizeTimeout();
    this.crossfadeFinalizeTimeout = setTimeout(() => {
      this.finalizeCrossfadeVolumes(outgoing, incoming);
    }, totalDuration + CROSSFADE_TICK_MS);
    this.scheduleRetiringStop(outgoing, totalDuration);
    this.isPlaying = true;

    log.info("Crossfade started", {
      outgoingSessionId: outgoing.id,
      incomingSessionId: incoming.id,
      durationMs: totalDuration,
      trackId,
    });

    return true;
  }

  pause(): void {
    if (!this.activeSession) {
      return;
    }

    this.finalizeCrossfadeInterruption();
    log.debug("Pausing playback", {
      sessionId: this.activeSession.id,
    });
    this.isPlaying = false;
    this.setSessionPaused(this.activeSession, true);
    if (this.activeSession.usingPcmBus) {
      getWebAudioStreamService().flushInput(this.activeSession.id);
    }
  }

  resume(): void {
    if (!this.activeSession) {
      return;
    }

    log.debug("Resuming playback", {
      sessionId: this.activeSession.id,
    });
    this.isPlaying = true;
    this.setSessionPaused(this.activeSession, false);
  }

  stop(): void {
    log.debug("Stopping playback");
    this.stopAllSessions();
    getWebAudioStreamService().flushInput();
  }

  setVolume(volume: number): void {
    this.currentVolume = this.clampUserVolume(volume);
    getWebAudioStreamService().setMasterVolume(this.currentVolume);
    log.debug("Setting volume", { volume: this.currentVolume });

    if (this.activeSession) {
      this.refreshSessionTargetVolume(this.activeSession);
    }

    if (this.standbySession) {
      this.refreshSessionTargetVolume(this.standbySession);
    }

    for (const session of this.retiringSessions) {
      this.refreshSessionTargetVolume(session);
    }

    if (
      this.activeSession &&
      !this.activeSession.usingPcmBus &&
      !this.crossfadeTimer
    ) {
      this.ensureSessionTargetVolume(this.activeSession, {
        onlyWhenActive: true,
        onlyWhenNoCrossfade: true,
      });
    }

    if (this.standbySession && !this.standbySession.usingPcmBus) {
      this.ensureSessionTargetVolume(this.standbySession);
    }
  }

  setTrackVolumeMultiplier(trackId: string, volumeMultiplier: number): void {
    const normalizedTrackId = trackId.trim();
    if (!normalizedTrackId) {
      return;
    }

    const nextMultiplier = this.normalizeVolumeMultiplier(volumeMultiplier);
    log.debug("Updating track volume multiplier", {
      trackId: normalizedTrackId,
      requestedMultiplier: volumeMultiplier,
      volumeMultiplier: nextMultiplier,
      userVolume: this.currentVolume,
    });
    let updatedActive = false;
    let updatedStandby = false;

    const updateSession = (session: PlayerSession | null): boolean => {
      if (!session || session.trackId !== normalizedTrackId) {
        return false;
      }

      session.volumeMultiplier = nextMultiplier;
      this.refreshSessionTargetVolume(session);
      return true;
    };

    updatedActive = updateSession(this.activeSession);
    updatedStandby = updateSession(this.standbySession);

    for (const session of this.retiringSessions) {
      updateSession(session);
    }

    if (updatedActive && this.activeSession && !this.crossfadeTimer) {
      this.ensureSessionTargetVolume(this.activeSession, {
        onlyWhenActive: true,
        onlyWhenNoCrossfade: true,
      });
    }

    if (updatedStandby && this.standbySession) {
      this.ensureSessionTargetVolume(this.standbySession);
    }
  }

  setVolumeNormalizationEnabled(enabled: boolean): void {
    if (this.volumeNormalizationEnabled === enabled) {
      return;
    }

    this.volumeNormalizationEnabled = enabled;
    log.info("Volume normalization filter toggled", { enabled });

    const applyToSession = (session: PlayerSession | null): void => {
      if (!session) {
        return;
      }
      this.applyNormalizationFilterToSession(session);
    };

    applyToSession(this.activeSession);
    applyToSession(this.standbySession);
    for (const session of this.retiringSessions) {
      applyToSession(session);
    }
  }

  updateTrackLoudness(trackId: string, loudnessLkfs: number | null): void {
    const normalizedTrackId = trackId.trim();
    if (!normalizedTrackId || loudnessLkfs === null || !Number.isFinite(loudnessLkfs)) {
      return;
    }

    const apply = (session: PlayerSession | null): void => {
      if (!session || session.trackId !== normalizedTrackId) {
        return;
      }
      if (session.loudnessLkfs === loudnessLkfs) {
        return;
      }
      session.loudnessLkfs = loudnessLkfs;
      this.applyNormalizationFilterToSession(session);
    };

    apply(this.activeSession);
    apply(this.standbySession);
    for (const session of this.retiringSessions) {
      apply(session);
    }
  }

  getActiveNormalizationMeta(): {
    loudnessLkfs: number | null;
    appliedGainDb: number | null;
    normalizationMode: "native-lufs" | "lufs-static" | "loudnorm" | "off";
    warmDeck: boolean;
  } {
    const active = this.activeSession;
    if (!this.volumeNormalizationEnabled) {
      return {
        loudnessLkfs: active?.loudnessLkfs ?? null,
        appliedGainDb: null,
        normalizationMode: "off",
        warmDeck: Boolean(active?.reusedDeck),
      };
    }

    const norm = buildNormalizationAudioFilter(active?.loudnessLkfs);
    return {
      loudnessLkfs: active?.loudnessLkfs ?? null,
      appliedGainDb: norm.gainDb,
      normalizationMode: norm.mode,
      warmDeck: Boolean(active?.reusedDeck),
    };
  }

  isVolumeNormalizationEnabled(): boolean {
    return this.volumeNormalizationEnabled;
  }

  seek(position: number): void {
    if (!this.isPlaying || !this.activeSession) {
      log.warn("Cannot seek: no active playback");
      return;
    }

    if (!Number.isFinite(position) || position < 0) {
      log.warn("Invalid seek position", { position });
      return;
    }

    log.debug("Seeking to position", { position });
    this.finalizeCrossfadeInterruption();
    if (this.activeSession.usingPcmBus) {
      getWebAudioStreamService().flushInput(this.activeSession.id);
    }
    this.sendIpcCommand(this.activeSession, ["seek", position, "absolute"]);
  }

  getVolume(): number {
    return this.currentVolume;
  }

  getActiveDuration(): number | null {
    return this.activeSession?.duration ?? null;
  }

  isCurrentlyPlaying(): boolean {
    return this.isPlaying;
  }

  resetForTests(): void {
    this.stop();
    this.eventCallback = null;
    this.currentVolume = 70;
    this.isPlaying = false;
    this.intentionallyStoppedProcesses = new WeakSet<ChildProcess>();
    this.playSessionId = 0;
    this.activeSession = null;
    this.standbySession = null;
    this.retiringSessions.clear();
    this.clearCrossfadeTimer();
    this.clearCrossfadeFinalizeTimeout();
    this.clearAllRetiringStopTimeouts();
    this.volumeNormalizationEnabled = true;
  }
}

export function getPlayerService(): PlayerService {
  return PlayerService.getInstance();
}

export function __resetPlayerServiceForTests(): void {
  PlayerService.getInstance().resetForTests();
}
