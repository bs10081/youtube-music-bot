import type {
  ActiveCrossfade,
  AudioTelemetry,
  PlaybackOutputMode,
  QueueOrigin,
  Track,
  PlaybackState,
  PlaybackProgress,
  PlaybackSettings,
  StreamUrlResult,
  WebAudioStatus,
} from "../types/index.ts";
import { getPlayerService } from "./player.service.ts";
import { getMusicService } from "./music.service.ts";
import { getDiscoverService } from "./discover.service.ts";
import { getBpmService } from "./bpm.service.ts";
import { getWebAudioStreamService } from "./web-audio-stream.service.ts";
import { getAppCacheStore } from "./app-db.ts";
import {
  normalizeArtistKey,
  pushRecentTrackId,
  selectRadioCandidates,
} from "./radio.helpers.ts";
import { log } from "../utils/logger.ts";

type QueueChangeCallback = (queue: Track[]) => void;
type PlaybackStateCallback = (state: PlaybackState) => void;
type PlaybackProgressCallback = (progress: PlaybackProgress) => void;
type LyricsChangeCallback = (lyrics: any[]) => void;
type TrackLoadingCallback = (payload: {
  track: Track | null;
  message?: string;
}) => void;
type TrackReadyCallback = (track: Track) => void;
type PlayErrorCallback = (payload: {
  error: string;
  track: Track | null;
}) => void;

const PROGRESS_BROADCAST_INTERVAL_MS = 250;
const DEFAULT_PLAYBACK_SETTINGS: PlaybackSettings = {
  crossfadeEnabled: true,
  crossfadeDurationSeconds: 4,
  volumeNormalizationEnabled: true,
};
const MIN_CROSSFADE_DURATION_SECONDS = 1;
const MAX_CROSSFADE_DURATION_SECONDS = 8;
const MIN_CROSSFADE_START_POSITION_SECONDS = 5;
const CROSSFADE_START_TOLERANCE_SECONDS = 0.35;
const MAX_CROSSFADE_TRIGGER_LEAD_SECONDS = 1;
const RADIO_HISTORY_LIMIT = 200;
const RADIO_RELAXED_HISTORY_WINDOW = 15;
const RADIO_POOL_FETCH_LIMIT = 50;
const RADIO_POOL_LOW_WATERMARK = 10;
const RADIO_QUEUE_LOW_WATERMARK = 3;
const RADIO_QUEUE_BATCH_SIZE = 5;
const RADIO_FAILED_BLACKLIST_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_CONSECUTIVE_RADIO_FAILURES = 3;
const RADIO_RECOVERY_BACKOFF_MS = [15_000, 30_000, 60_000, 120_000] as const;
const RADIO_STATE_CACHE_KEY = "global";
const RADIO_STATE_TTL_MS = 365 * 24 * 60 * 60 * 1000;

interface PersistedRadioState {
  radioEnabled: boolean;
  recentRadioTrackIds: string[];
  lastManualSeedTrack: Track | null;
}

class QueueService {
  private static instance: QueueService | undefined;
  private mixRequestId = 0;
  private radioRequestId = 0;
  private preloadRequestId = 0;
  private playNextEpoch = 0;
  private queue: Track[] = [];
  private currentTrack: Track | null = null;
  private lastPlayedTrack: Track | null = null;
  private lastManualSeedTrack: Track | null = null;
  private currentPosition = 0;
  private currentPositionUpdatedAt = 0;
  private currentDuration = 0;
  private isPaused = false;
  private isLoadingTrack = false;
  private radioEnabled = false;
  private playbackSettings: PlaybackSettings = {
    ...DEFAULT_PLAYBACK_SETTINGS,
  };
  private recentRadioTrackIds: string[] = [];
  private recentArtistKeys: string[] = [];
  private radioCandidatePool: Track[] = [];
  private radioSeedCycle = 0;
  private failedRadioTrackIds = new Map<string, number>();
  private consecutiveRadioFailures = 0;
  private radioRecoveryAttempts = 0;
  private radioRecoveryTimer: ReturnType<typeof setTimeout> | null = null;
  private radioFillPromise: Promise<void> | null = null;
  private preloadPromise: Promise<boolean> | null = null;
  private preloadTrackId: string | null = null;
  private currentStreamMeta: StreamUrlResult | null = null;
  private preloadedStreamMeta = new Map<string, StreamUrlResult>();
  private currentAudioSource: AudioTelemetry["source"] | null = null;
  private currentTrackBpm: number | null = null;
  private crossfadeStartedForTrackId: string | null = null;
  private crossfadeTransitionPromise: Promise<void> | null = null;
  private activeCrossfade: ActiveCrossfade | null = null;
  private activeCrossfadeClearTimer: ReturnType<typeof setTimeout> | null = null;
  private lastEofTimestamp = 0; // 記錄 EOF 時間，用於抑制假 pause 事件
  private queueChangeCallbacks: QueueChangeCallback[] = [];
  private stateChangeCallbacks: PlaybackStateCallback[] = [];
  private progressChangeCallbacks: PlaybackProgressCallback[] = [];
  private lyricsChangeCallbacks: LyricsChangeCallback[] = [];
  private trackLoadingCallbacks: TrackLoadingCallback[] = [];
  private trackReadyCallbacks: TrackReadyCallback[] = [];
  private playErrorCallbacks: PlayErrorCallback[] = [];
  private pendingProgressTimeout: ReturnType<typeof setTimeout> | null = null;
  private lastProgressBroadcastAt = 0;
  private lastProgressPayload: PlaybackProgress | null = null;

  private constructor() {
    this.restorePersistedRadioState();
    getWebAudioStreamService().onStatusChange(() => {
      this.broadcastState();
    });
    // 監聽播放器事件
    const player = getPlayerService();
    player.onEvent((event) => {
      let shouldBroadcastProgress = false;
      let shouldBroadcastState = false;

      if (event.timePos !== undefined) {
        this.currentPosition = event.timePos;
        this.currentPositionUpdatedAt = Date.now();
        shouldBroadcastProgress = true;
      }
      if (event.duration !== undefined) {
        this.currentDuration = event.duration;
        shouldBroadcastProgress = true;
      }

      // EOF 處理
      if (event.eof === true) {
        this.lastEofTimestamp = Date.now(); // 記錄 EOF 時間
        log.info("Track ended, playing next...");
        void this.playNext();
        return;
      }

      // Pause 處理 - 抑制 EOF 後 2 秒內的假暫停
      if (event.paused !== undefined) {
        // mpv 進入 idle 模式時會發送 pause: true
        // 抑制 EOF 後 2 秒內的 pause 事件，防止覆蓋 isPlaying 狀態
        const timeSinceEof = Date.now() - this.lastEofTimestamp;
        if (event.paused && timeSinceEof < 2000) {
          log.debug("Ignoring pause event after EOF", {
            timeSinceEof,
            threshold: 2000,
          });
          return; // 直接返回，不處理也不廣播
        }
        this.isPaused = event.paused;
        this.currentPositionUpdatedAt = Date.now();
        shouldBroadcastState = true;
        shouldBroadcastProgress = true;
      }

      if (shouldBroadcastState) {
        this.broadcastState();
      }

      if (shouldBroadcastProgress) {
        this.broadcastProgress({ force: shouldBroadcastState });
        void this.maybeStartCrossfade();
      }
    });
  }

  static getInstance(): QueueService {
    if (!QueueService.instance) {
      QueueService.instance = new QueueService();
    }
    return QueueService.instance;
  }

  static resetInstanceForTests(): void {
    if (QueueService.instance) {
      QueueService.instance.resetForTests();
    }
    QueueService.instance = undefined;
  }

  /**
   * 註冊佇列變更回調
   */
  onQueueChange(callback: QueueChangeCallback): void {
    this.queueChangeCallbacks.push(callback);
  }

  /**
   * 註冊播放狀態變更回調
   */
  onStateChange(callback: PlaybackStateCallback): void {
    this.stateChangeCallbacks.push(callback);
  }

  /**
   * 註冊播放進度變更回調
   */
  onProgressChange(callback: PlaybackProgressCallback): void {
    this.progressChangeCallbacks.push(callback);
  }

  /**
   * 註冊歌詞變更回調
   */
  onLyricsChange(callback: LyricsChangeCallback): void {
    this.lyricsChangeCallbacks.push(callback);
  }

  onTrackLoading(callback: TrackLoadingCallback): void {
    this.trackLoadingCallbacks.push(callback);
  }

  onTrackReady(callback: TrackReadyCallback): void {
    this.trackReadyCallbacks.push(callback);
  }

  onPlayError(callback: PlayErrorCallback): void {
    this.playErrorCallbacks.push(callback);
  }

  /**
   * 廣播佇列變更
   */
  private broadcastQueueChange(): void {
    for (const callback of this.queueChangeCallbacks) {
      callback([...this.queue]);
    }
  }

  /**
   * 廣播狀態變更
   */
  private broadcastState(): void {
    const state = this.getState();

    for (const callback of this.stateChangeCallbacks) {
      callback(state);
    }
  }

  private broadcastProgress(options: { force?: boolean } = {}): void {
    const progress = this.getProgress();
    const hasMeaningfulChange = !isSameProgress(
      this.lastProgressPayload,
      progress,
    );

    if (!hasMeaningfulChange) {
      if (this.pendingProgressTimeout) {
        clearTimeout(this.pendingProgressTimeout);
        this.pendingProgressTimeout = null;
      }
      return;
    }

    const emit = () => {
      this.pendingProgressTimeout = null;
      const latestProgress = this.getProgress();

      if (isSameProgress(this.lastProgressPayload, latestProgress)) {
        return;
      }

      this.lastProgressPayload = latestProgress;
      this.lastProgressBroadcastAt = Date.now();

      for (const callback of this.progressChangeCallbacks) {
        callback(latestProgress);
      }
    };

    if (options.force) {
      if (this.pendingProgressTimeout) {
        clearTimeout(this.pendingProgressTimeout);
        this.pendingProgressTimeout = null;
      }
      emit();
      return;
    }

    const elapsed = Date.now() - this.lastProgressBroadcastAt;
    if (elapsed >= PROGRESS_BROADCAST_INTERVAL_MS) {
      emit();
      return;
    }

    if (this.pendingProgressTimeout) {
      return;
    }

    this.pendingProgressTimeout = setTimeout(
      emit,
      PROGRESS_BROADCAST_INTERVAL_MS - elapsed,
    );
  }

  private broadcastPlayError(error: string, track: Track | null): void {
    for (const callback of this.playErrorCallbacks) {
      callback({ error, track });
    }
  }

  private broadcastTrackLoading(track: Track | null, message?: string): void {
    for (const callback of this.trackLoadingCallbacks) {
      callback({ track, message });
    }
  }

  private broadcastTrackReady(track: Track): void {
    for (const callback of this.trackReadyCallbacks) {
      callback(track);
    }
  }

  private syncCurrentDurationFromPlayer(): boolean {
    const activeDuration = getPlayerService().getActiveDuration();
    if (
      typeof activeDuration !== "number" ||
      !Number.isFinite(activeDuration) ||
      activeDuration <= 0 ||
      this.currentDuration === activeDuration
    ) {
      return false;
    }

    this.currentDuration = activeDuration;
    return true;
  }

  /**
   * 加入歌曲到播放清單
   */
  async addToQueue(
    track: Track,
    options: { requestedBy?: Track["requestedBy"] } = {},
  ): Promise<void> {
    const requester = this.resolveRequester(options.requestedBy, track);
    const normalizedTrack = this.withRequester(track, requester);
    this.clearRadioRecoveryTimer();
    this.recordManualSeed(normalizedTrack);
    this.insertManualTracks([normalizedTrack]);

    log.info("Added to queue", {
      videoId: normalizedTrack.videoId,
      title: normalizedTrack.title,
      artist: normalizedTrack.artist,
      requestedBy: normalizedTrack.requestedBy?.profileId ?? null,
    });
    this.broadcastQueueChange();

    // 如果目前沒有播放，自動開始播放
    // 使用雙重檢查：currentTrack 為 null 且播放器未在播放
    const playerIsPlaying = getPlayerService().isCurrentlyPlaying();
    const shouldAutoPlay = this.currentTrack === null && !playerIsPlaying;

    log.info("Auto-play check", {
      currentTrack: this.currentTrack?.title ?? "null",
      playerIsPlaying,
      shouldAutoPlay,
      queueLength: this.queue.length,
    });

    if (shouldAutoPlay) {
      log.info("Auto-starting playback for newly added track");
      await this.playNext();
      return;
    }

    this.maybeHydrateRadioQueue();
    void this.syncNextTrackPreload();
  }

  /**
   * 創建混合播放清單
   * 清空佇列，立即開始播放 Mix
   */
  async createMixFromTrack(
    baseTrack: Track,
    options: { requestedBy?: Track["requestedBy"] } = {},
  ): Promise<Track[]> {
    const requester = this.resolveRequester(options.requestedBy, baseTrack);
    const normalizedBaseTrack = this.withRequester(baseTrack, requester);

    log.info("Creating mix", {
      baseTrack: normalizedBaseTrack.title,
      requestedBy: normalizedBaseTrack.requestedBy?.profileId ?? null,
    });
    const mixRequestId = ++this.mixRequestId;
    this.playNextEpoch += 1;

    // 停止當前播放
    await getPlayerService().stop();
    this.clearPendingPreload();
    this.clearRadioRecoveryTimer();
    this.resetCrossfadeState();

    // 清空佇列
    this.queue = [];
    this.currentTrack = null;
    this.currentPosition = 0;
    this.currentPositionUpdatedAt = 0;
    this.currentDuration = 0;
    this.isPaused = false;
    this.isLoadingTrack = false;
    this.broadcastQueueChange();
    this.broadcastState();

    // 先加入基礎歌曲
    this.recordManualSeed(normalizedBaseTrack);
    this.queue.push(this.withOrigin(normalizedBaseTrack, "mix"));

    log.info("Mix created, starting playback", {
      addedTracks: this.queue.length,
    });
    this.broadcastQueueChange();

    // 先開始播放 base song，不等待推薦歌曲回來。
    await this.playNext();

    // 再背景補上推薦歌曲。
    let mixTracks: Track[] = [];
    try {
      mixTracks = await getMusicService().getMixTracks(
        normalizedBaseTrack.videoId,
        10,
      );

      // 如果期間又建立了新的 mix，就丟棄舊結果避免污染 queue。
      if (mixRequestId !== this.mixRequestId) {
        log.info("Discarding stale mix tracks", {
          baseTrack: normalizedBaseTrack.title,
          mixRequestId,
          currentMixRequestId: this.mixRequestId,
        });
        return [normalizedBaseTrack];
      }

      if (mixTracks.length > 0) {
        const normalizedMixTracks = mixTracks.map((track) =>
          this.withOrigin(this.withRequester(track, requester), "mix"),
        );
        this.queue.push(...normalizedMixTracks);
        this.broadcastQueueChange();
        void this.syncNextTrackPreload();

        // 若 base song 已結束且播放器空閒，補上的 mix 要能自動接續播放。
        if (this.currentTrack === null && !getPlayerService().isCurrentlyPlaying()) {
          await this.playNext();
        }
      }
    } catch (error) {
      log.warn("Failed to get mix tracks, playing base track only", { error });
    }

    return [
      normalizedBaseTrack,
      ...mixTracks.map((track) => this.withRequester(track, requester)),
    ];
  }

  /**
   * 從播放清單移除歌曲
   */
  removeFromQueue(index: number): void {
    if (index >= 0 && index < this.queue.length) {
      const removed = this.queue.splice(index, 1);
      log.info("Removed from queue", { videoId: removed[0]?.videoId });
      this.broadcastQueueChange();
      this.broadcastState();
      this.maybeHydrateRadioQueue();
      // Smart Preload Diff：只有隊首真正改變時才切換待機 Deck，不亂殺 mpv
      void this.syncNextTrackPreload();
    }
  }

  /**
   * 清空待播佇列，保留目前正在播放的歌曲
   */
  clearQueue(): number {
    const clearedCount = this.queue.length;

    this.queue = [];
    this.clearPendingPreload();
    this.resetCrossfadeState();

    if (clearedCount === 0) {
      return 0;
    }

    log.info("Cleared queue", { clearedCount });
    this.broadcastQueueChange();
    this.broadcastState();

    return clearedCount;
  }

  /**
   * 重新排序播放清單
   */
  reorderQueue(fromIndex: number, toIndex: number): void {
    const isValidIndex = (index: number) =>
      Number.isInteger(index) && index >= 0 && index < this.queue.length;

    if (!isValidIndex(fromIndex) || !isValidIndex(toIndex)) {
      throw new RangeError("Invalid queue index");
    }

    if (fromIndex === toIndex) {
      return;
    }

    const [movedTrack] = this.queue.splice(fromIndex, 1);
    this.queue.splice(toIndex, 0, movedTrack);

    log.info("Reordered queue", {
      videoId: movedTrack?.videoId,
      fromIndex,
      toIndex,
    });

    this.broadcastQueueChange();
    this.broadcastState();
    this.maybeHydrateRadioQueue();
    // Smart Preload Diff：若 queue[0] 未變，保留已預載待機 Deck 零浪費
    void this.syncNextTrackPreload();
  }

  /**
   * 播放下一首
   */
  async playNext(): Promise<void> {
    const epoch = ++this.playNextEpoch;
    log.info("playNext called", {
      queueLength: this.queue.length,
      currentTrack: this.currentTrack?.title ?? "null",
      isPaused: this.isPaused,
      epoch,
    });
    this.resetCrossfadeState();

    if (this.queue.length === 0) {
      if (this.radioEnabled) {
        this.broadcastTrackLoading(null, "正在準備下一首...");
      }

      const filled = await this.ensureRadioTracks({
        immediatePlayback: false,
        seedTrack: this.resolveAutoMixSeedTrack(),
      });
      if (epoch !== this.playNextEpoch) {
        log.debug("Discarding stale playNext after radio hydration", { epoch });
        return;
      }

      if (filled && this.queue.length > 0) {
        return this.playNext();
      }

      log.info("Queue is empty, stopping playback");
      if (this.currentTrack) {
        this.lastPlayedTrack = this.currentTrack;
        this.rememberRecentlyPlayed(this.currentTrack.videoId);
      }
      this.clearPendingPreload();
      getBpmService().abortActive();
      this.currentTrack = null;
      this.currentTrackBpm = null;
      this.currentPosition = 0;
      this.currentPositionUpdatedAt = 0;
      this.currentDuration = 0;
      this.isPaused = false;
      this.isLoadingTrack = false;
      getPlayerService().stop();
      this.broadcastState();
      return;
    }

    const outgoingTrack = this.currentTrack;
    const nextTrack = this.queue[0]!;
    const player = getPlayerService();

    if (outgoingTrack) {
      this.lastPlayedTrack = outgoingTrack;
      this.rememberRecentlyPlayed(outgoingTrack);
    }

    let activatedPreloaded = false;
    if (player.isTrackPreloaded(nextTrack.videoId)) {
      activatedPreloaded = await player.playPreloaded(nextTrack.videoId);
      if (epoch !== this.playNextEpoch) {
        log.debug("Discarding stale playNext after preloaded promotion", { epoch });
        return;
      }
    }

    if (!activatedPreloaded && outgoingTrack) {
      // 手動切歌時要先停止舊播放器，再切換 currentTrack，
      // 否則舊歌在串流解析期間送出的 time-pos 會被誤標成新歌進度。
      player.stop();
    }

    // 從佇列取出下一首
    this.queue.shift();
    this.preloadPromise = null;
    this.preloadTrackId = null;
    this.currentTrack = nextTrack;
    this.currentPosition = 0;
    this.currentPositionUpdatedAt = activatedPreloaded ? Date.now() : 0;
    this.currentDuration = nextTrack.duration;
    this.isPaused = false;
    this.isLoadingTrack = !activatedPreloaded;

    if (activatedPreloaded) {
      this.currentStreamMeta =
        this.preloadedStreamMeta.get(nextTrack.videoId) ?? null;
      this.preloadedStreamMeta.delete(nextTrack.videoId);
      this.currentAudioSource = this.currentStreamMeta?.source ?? "yt-dlp";
      this.resetRadioFailureState();
      this.syncCurrentDurationFromPlayer();
      this.startBpmResolutionForCurrentTrack(nextTrack, this.currentStreamMeta?.url);
    } else {
      this.currentStreamMeta = null;
      this.currentAudioSource = null;
      const cachedBpm = getBpmService().getCachedBpm(nextTrack.videoId);
      this.currentTrackBpm = cachedBpm.hit ? cachedBpm.bpm : null;
    }

    log.info("Playing next track", { title: nextTrack.title });

    // 廣播變更
    this.broadcastQueueChange();
    this.broadcastState();
    this.maybeHydrateRadioQueue();

    // 獲取並廣播歌詞
    this.fetchAndBroadcastLyrics();

    if (activatedPreloaded) {
      this.broadcastProgress({ force: true });
      this.broadcastTrackReady(nextTrack);
      void this.syncNextTrackPreload();
      return;
    }

    this.broadcastTrackLoading(nextTrack);

    try {
      log.info("Fetching direct stream URL for playback", {
        videoId: nextTrack.videoId,
      });
      let streamResult = await getMusicService().getStreamUrl(nextTrack.videoId);
      if (epoch !== this.playNextEpoch) {
        log.debug("Discarding stale playNext after getStreamUrl", {
          epoch,
          videoId: nextTrack.videoId,
        });
        return;
      }
      log.info("Direct stream URL obtained", {
        source: streamResult.source,
        bitrate: streamResult.bitrate,
        loudnessLkfs: streamResult.loudnessLkfs ?? null,
        cached: streamResult.cached ?? false,
        urlLength: streamResult.url.length,
      });
      this.currentStreamMeta = streamResult;
      this.currentAudioSource = streamResult.source;
      try {
        await player.playUrl(streamResult.url, {
          trackId: nextTrack.videoId,
          loudnessLkfs: streamResult.loudnessLkfs,
        });
      } catch (firstPlayError) {
        // 失效舊快取 URL；若剛才用的是快取 URL，直接重新抽一次最新直連 URL 再試一次，避免走慢速 fallback
        getMusicService().invalidateStreamUrl(nextTrack.videoId);
        if (!streamResult.cached || epoch !== this.playNextEpoch) {
          throw firstPlayError;
        }
        log.warn("Cached direct stream URL failed; re-extracting fresh URL", {
          videoId: nextTrack.videoId,
          error:
            firstPlayError instanceof Error
              ? firstPlayError.message
              : String(firstPlayError),
        });
        streamResult = await getMusicService().getStreamUrl(nextTrack.videoId);
        if (epoch !== this.playNextEpoch) {
          return;
        }
        this.currentStreamMeta = streamResult;
        this.currentAudioSource = streamResult.source;
        await player.playUrl(streamResult.url, {
          trackId: nextTrack.videoId,
          loudnessLkfs: streamResult.loudnessLkfs,
        });
      }
      if (epoch !== this.playNextEpoch) {
        log.debug("Discarding stale playNext after playUrl", {
          epoch,
          videoId: nextTrack.videoId,
        });
        return;
      }
      this.isLoadingTrack = false;
      this.resetRadioFailureState();
      const didSyncDuration = this.syncCurrentDurationFromPlayer();
      this.startBpmResolutionForCurrentTrack(nextTrack, streamResult.url);
      log.info("Playback started successfully via direct stream URL", {
        source: streamResult.source,
      });
      this.broadcastState();
      this.broadcastProgress({ force: true });
      this.broadcastTrackReady(nextTrack);
      void this.syncNextTrackPreload();
    } catch (playError) {
      if (epoch !== this.playNextEpoch) {
        log.debug("Ignoring stale direct stream failure after newer playNext", {
          epoch,
          videoId: nextTrack.videoId,
        });
        return;
      }
      // Fallback：若直連串流失敗，退回 mpv 直接處理 YouTube URL，同時保留並套用已查得的 -14 LUFS 響度
      log.warn("Direct stream playback failed, falling back to YouTube URL", {
        error:
          playError instanceof Error ? playError.message : String(playError),
        stack: playError instanceof Error ? playError.stack : undefined,
        videoId: nextTrack.videoId,
      });

      const fallbackLoudness =
        this.currentStreamMeta?.loudnessLkfs !== undefined &&
        this.currentStreamMeta?.loudnessLkfs !== null
          ? this.currentStreamMeta.loudnessLkfs
          : (await getMusicService().getTrackLoudness(nextTrack.videoId))
              .loudnessLkfs;

      if (epoch !== this.playNextEpoch) {
        log.debug("Discarding stale fallback playback after newer playNext", {
          epoch,
          videoId: nextTrack.videoId,
        });
        return;
      }

      try {
        this.currentStreamMeta =
          fallbackLoudness !== null
            ? {
                url: `https://www.youtube.com/watch?v=${nextTrack.videoId}`,
                source: "yt-dlp",
                loudnessLkfs: fallbackLoudness,
              }
            : null;
        this.currentAudioSource = "mpv-fallback";
        await player.play(nextTrack.videoId, {
          loudnessLkfs: fallbackLoudness,
        });
        if (epoch !== this.playNextEpoch) {
          log.debug("Discarding stale playNext after fallback play", {
            epoch,
            videoId: nextTrack.videoId,
          });
          return;
        }
        this.isLoadingTrack = false;
        this.resetRadioFailureState();
        this.syncCurrentDurationFromPlayer();
        log.info("Fallback playback started successfully via YouTube URL", {
          loudnessLkfs: fallbackLoudness,
        });
        this.broadcastState();
        this.broadcastProgress({ force: true });
        this.broadcastTrackReady(nextTrack);
        void this.syncNextTrackPreload();
      } catch (fallbackError) {
        if (epoch !== this.playNextEpoch) {
          log.debug("Ignoring stale fallback failure after newer playNext", {
            epoch,
            videoId: nextTrack.videoId,
          });
          return;
        }

        const errorMessage = `Failed to play track: ${nextTrack.title}. Error: ${fallbackError instanceof Error ? fallbackError.message : String(fallbackError)}`;

        log.error("Both direct stream playback and YouTube URL fallback failed", {
          playError:
            playError instanceof Error ? playError.message : String(playError),
          fallbackError:
            fallbackError instanceof Error
              ? fallbackError.message
              : String(fallbackError),
          videoId: nextTrack.videoId,
          trackTitle: nextTrack.title,
        });

        // 無限播放自癒（Zero-Death）：電台自動產生的壞歌不塞回隊首卡死房間，
        // 而是加入 6 小時黑名單並自動跳播下一首（最多連續 3 次防無網路空轉）
        if (nextTrack.radioGenerated) {
          this.markRadioTrackFailed(nextTrack.videoId);
          this.consecutiveRadioFailures += 1;
          this.isLoadingTrack = false;
          this.currentTrack = null;
          this.currentTrackBpm = null;
          this.currentPosition = 0;
          this.currentPositionUpdatedAt = 0;
          this.currentDuration = 0;
          this.isPaused = false;
          this.broadcastQueueChange();
          this.broadcastState();
          this.broadcastPlayError(errorMessage, nextTrack);

          if (this.consecutiveRadioFailures < MAX_CONSECUTIVE_RADIO_FAILURES) {
            log.warn("Auto-skipping failed radio track to keep infinite play alive", {
              videoId: nextTrack.videoId,
              consecutiveRadioFailures: this.consecutiveRadioFailures,
            });
            return this.playNext();
          }
          log.warn("Consecutive radio playback failures reached burst limit; scheduling backoff recovery", {
            limit: MAX_CONSECUTIVE_RADIO_FAILURES,
            recoveryAttempt: this.radioRecoveryAttempts + 1,
          });
          this.scheduleRadioRecovery();
          return;
        }

        // 手動點播失敗：恢復佇列並通知點歌者
        this.queue.unshift(nextTrack);
        this.isLoadingTrack = false;
        this.currentTrack = null;
        this.currentTrackBpm = null;
        this.currentPosition = 0;
        this.currentPositionUpdatedAt = 0;
        this.currentDuration = 0;
        this.isPaused = false;
        this.broadcastQueueChange();
        this.broadcastState();
        this.broadcastPlayError(errorMessage, nextTrack);
        void this.syncNextTrackPreload();

        // 拋出錯誤，讓調用者知道播放失敗
        throw new Error(errorMessage);
      }
    }
  }

  /**
   * 開始/恢復播放
   */
  play(): void {
    if (!this.currentTrack) {
      if (this.queue.length > 0 || this.radioEnabled) {
        log.info("Starting playback from idle queue/radio on play request", {
          queueLength: this.queue.length,
          radioEnabled: this.radioEnabled,
        });
        void this.playNext();
        return;
      }
      log.debug("Ignoring play request without an active track");
      return;
    }

    if (!this.isPaused && getPlayerService().isCurrentlyPlaying()) {
      return;
    }

    this.isPaused = false;
    getPlayerService().resume();
    this.broadcastState();
    this.broadcastProgress({ force: true });
    void this.maybeStartCrossfade();
  }

  /**
   * 暫停播放
   */
  pause(): void {
    if (!this.currentTrack) {
      if (getPlayerService().isCurrentlyPlaying()) {
        log.warn("Stopping orphaned player session while currentTrack is null");
        this.playNextEpoch += 1;
        getPlayerService().stop();
        this.broadcastState();
      } else {
        log.debug("Ignoring pause request without an active track");
      }
      return;
    }

    if (this.isPaused) {
      return;
    }

    this.isPaused = true;
    this.clearActiveCrossfade();
    getPlayerService().pause();
    this.broadcastState();
    this.broadcastProgress({ force: true });
  }

  /**
   * 暫停/繼續播放
   */
  togglePlayPause(): void {
    if (this.isPaused) {
      this.play();
    } else {
      this.pause();
    }
  }

  /**
   * 跳過當前歌曲
   */
  skip(): void {
    log.info("Skipping current track");
    void this.playNext();
  }

  setPlaybackSettings(
    settings: Partial<PlaybackSettings>,
  ): PlaybackSettings {
    const nextSettings = normalizePlaybackSettings({
      ...this.playbackSettings,
      ...settings,
    });

    if (arePlaybackSettingsEqual(this.playbackSettings, nextSettings)) {
      return { ...this.playbackSettings };
    }

    const volumeNormalizationChanged =
      this.playbackSettings.volumeNormalizationEnabled !==
      nextSettings.volumeNormalizationEnabled;
    this.playbackSettings = nextSettings;
    this.broadcastState();

    if (volumeNormalizationChanged) {
      getPlayerService().setVolumeNormalizationEnabled(
        nextSettings.volumeNormalizationEnabled,
      );
    }

    // 聲音平衡切換已即時透過 IPC 套用至 active 與 standby Deck，無需砍掉重啟待機 mpv
    void this.syncNextTrackPreload();
    return { ...this.playbackSettings };
  }

  enableRadio(): void {
    if (this.radioEnabled) {
      return;
    }

    this.radioEnabled = true;
    this.resetRadioFailureState();
    this.persistRadioState();
    this.broadcastState();
    this.broadcastProgress({ force: true });
    this.maybeHydrateRadioQueue({ force: true });
  }

  disableRadio(): void {
    if (!this.radioEnabled) {
      return;
    }

    this.radioEnabled = false;
    this.clearRadioRecoveryTimer();
    this.persistRadioState();
    this.broadcastState();
    this.broadcastProgress({ force: true });
  }

  toggleRadio(): void {
    if (this.radioEnabled) {
      this.disableRadio();
      return;
    }

    this.enableRadio();
  }

  /**
   * 設定音量
   */
  setVolume(volume: number): void {
    getPlayerService().setVolume(volume);
    this.broadcastState();
  }

  /**
   * 跳轉到指定位置
   */
  seekTo(position: number): void {
    // 驗證輸入和邊界
    if (!Number.isFinite(position) || position < 0) {
      log.warn("Invalid seek position", { position });
      return;
    }

    if (!this.currentTrack) {
      log.warn("Cannot seek: no current track");
      return;
    }

    // 限制在當前歌曲的 duration 範圍內
    const clampedPosition =
      Number.isFinite(this.currentDuration) && this.currentDuration > 0
        ? Math.min(position, this.currentDuration)
        : position;

    log.debug("Seeking to position", { position: clampedPosition });
    this.currentPosition = clampedPosition;
    this.currentPositionUpdatedAt = Date.now();
    getPlayerService().seek(clampedPosition);
    this.broadcastProgress({ force: true });
    this.crossfadeStartedForTrackId = null;
    void this.maybeStartCrossfade();
  }

  /**
   * 取得播放清單
   */
  getQueue(): Track[] {
    return [...this.queue];
  }

  private buildAudioTelemetry(): AudioTelemetry | null {
    if (!this.currentTrack || !this.currentAudioSource) {
      return null;
    }

    const normMeta = getPlayerService().getActiveNormalizationMeta();
    return {
      source: this.currentAudioSource,
      codec: this.currentStreamMeta?.codec,
      bitrate: this.currentStreamMeta?.bitrate,
      loudnessLkfs: normMeta.loudnessLkfs ?? this.currentStreamMeta?.loudnessLkfs ?? null,
      appliedGainDb: normMeta.appliedGainDb,
      normalizationMode: normMeta.normalizationMode,
      bpm: this.currentTrackBpm,
      cached: this.currentStreamMeta?.cached,
      warmDeck: normMeta.warmDeck,
    };
  }

  private startBpmResolutionForCurrentTrack(
    track: Track,
    streamUrl?: string | null,
  ): void {
    const bpmService = getBpmService();
    const cached = bpmService.getCachedBpm(track.videoId);
    if (cached.hit) {
      this.currentTrackBpm = cached.bpm;
      return;
    }

    this.currentTrackBpm = null;
    if (!streamUrl || !streamUrl.startsWith("http")) {
      return;
    }

    const targetVideoId = track.videoId;
    void bpmService
      .resolveTrackBpm(
        targetVideoId,
        streamUrl,
        this.currentDuration || track.duration,
      )
      .then((bpm) => {
        if (
          this.currentTrack?.videoId !== targetVideoId ||
          bpm === null ||
          this.currentTrackBpm === bpm
        ) {
          return;
        }
        this.currentTrackBpm = bpm;
        this.broadcastState();
      })
      .catch(() => {});
  }

  /**
   * 取得精準同步時間錨點：避免 progress 節流 (250ms) 把舊 position 標上新的 Date.now() 造成系統性延遲。
   */
  private getSyncedPositionSnapshot(): { position: number; syncedAt: number } {
    const syncedAt =
      this.getIsPlaying() && this.currentPositionUpdatedAt > 0
        ? this.currentPositionUpdatedAt
        : Date.now();
    return {
      position: this.currentPosition,
      syncedAt,
    };
  }

  /**
   * 取得目前播放狀態
   */
  getState(): PlaybackState {
    const player = getPlayerService();
    const { position, syncedAt } = this.getSyncedPositionSnapshot();
    return {
      isPlaying: this.getIsPlaying(),
      currentTrack: this.currentTrack,
      position,
      duration: this.currentDuration,
      volume: player.getVolume(),
      queue: [...this.queue],
      radioEnabled: this.radioEnabled,
      lastPlayedTrack: this.lastPlayedTrack,
      playbackSettings: { ...this.playbackSettings },
      syncedAt,
      preloadedTrackId: player.getPreloadedTrackId(),
      activeCrossfade: this.activeCrossfade,
      audioTelemetry: this.buildAudioTelemetry(),
      webAudio: getWebAudioStreamService().getStatus(),
    };
  }

  private async respawnActiveTrackForBusTopologyChange(): Promise<void> {
    if (!this.currentTrack || this.isLoadingTrack) {
      return;
    }

    const track = this.currentTrack;
    const resumeAt = Math.max(0, Math.floor(this.currentPosition));
    const wasPaused = this.isPaused;
    this.clearPendingPreload();
    this.resetCrossfadeState();

    try {
      const streamMeta =
        this.currentStreamMeta?.url && this.currentAudioSource !== "mpv-fallback"
          ? this.currentStreamMeta
          : await getMusicService().getStreamUrl(track.videoId);
      this.currentStreamMeta = streamMeta;
      await getPlayerService().playUrl(streamMeta.url, {
        trackId: track.videoId,
        loudnessLkfs: streamMeta.loudnessLkfs,
        startSeconds: resumeAt,
        forceRespawn: true,
      });
      if (wasPaused) {
        getPlayerService().pause();
      }
      void this.syncNextTrackPreload({ force: true });
    } catch (error) {
      log.warn("Failed to seamlessly respawn active track for PCM bus topology change", {
        error: error instanceof Error ? error.message : String(error),
        videoId: track.videoId,
      });
    }
  }

  async setPlaybackOutputMode(
    nextMode: PlaybackOutputMode,
  ): Promise<WebAudioStatus> {
    const webAudio = getWebAudioStreamService();
    const { hostAudioTopologyChanged, status } = webAudio.setMode(nextMode);
    this.broadcastState();

    // 只有切換「有聲主機 (host/both) ↔ 靜音主機 (web)」才需重啟 active mpv；
    // host ↔ both 零中斷、零重啟、0ms 無縫生效！
    if (hostAudioTopologyChanged) {
      await this.respawnActiveTrackForBusTopologyChange();
    }

    return status;
  }

  getProgress(): PlaybackProgress {
    const { position, syncedAt } = this.getSyncedPositionSnapshot();
    return {
      trackId: this.currentTrack?.videoId ?? null,
      position,
      duration: this.currentDuration,
      isPlaying: this.getIsPlaying(),
      syncedAt,
    };
  }

  async replaceQueueWithTracks(
    tracks: Track[],
    origin: QueueOrigin = "playlist",
    options: { requestedBy?: Track["requestedBy"] } = {},
  ): Promise<void> {
    this.playNextEpoch += 1;
    await getPlayerService().stop();
    this.clearPendingPreload();
    this.clearRadioRecoveryTimer();
    this.resetCrossfadeState();
    const requester = this.resolveRequester(options.requestedBy, null, tracks);

    if (tracks.length > 0) {
      this.recordManualSeed(tracks[tracks.length - 1]!);
    }
    this.queue = tracks.map((track) =>
      this.withOrigin(this.withRequester(track, requester), origin),
    );
    this.currentTrack = null;
    this.currentPosition = 0;
    this.currentPositionUpdatedAt = 0;
    this.currentDuration = 0;
    this.isPaused = false;
    this.isLoadingTrack = false;

    this.broadcastQueueChange();
    this.broadcastState();

    if (this.queue.length > 0) {
      await this.playNext();
    }
  }

  async appendTracksToQueue(
    tracks: Track[],
    origin: QueueOrigin = "playlist",
    options: { requestedBy?: Track["requestedBy"] } = {},
  ): Promise<void> {
    if (tracks.length === 0) {
      return;
    }
    this.clearRadioRecoveryTimer();
    this.recordManualSeed(tracks[tracks.length - 1]!);
    const requester = this.resolveRequester(options.requestedBy, null, tracks);

    this.insertManualTracks(
      tracks.map((track) =>
        this.withOrigin(this.withRequester(track, requester), origin),
      ),
      origin === "manual" || origin === "playlist",
    );
    this.broadcastQueueChange();
    this.broadcastState();

    const playerIsPlaying = getPlayerService().isCurrentlyPlaying();
    const shouldAutoPlay = this.currentTrack === null && !playerIsPlaying;

    if (shouldAutoPlay) {
      await this.playNext();
      return;
    }

    this.maybeHydrateRadioQueue();
    void this.syncNextTrackPreload();
  }

  renameRequesterProfile(profileId: string, profileName: string): void {
    const normalizedProfileId = profileId.trim();
    const normalizedProfileName = profileName.trim();

    if (!normalizedProfileId || !normalizedProfileName) {
      return;
    }

    let didChange = false;

    const renamedQueue = this.queue.map((track) => {
      const nextTrack =
        this.withRenamedRequester(
        track,
        normalizedProfileId,
        normalizedProfileName,
        ) ?? track;

      if (nextTrack !== track) {
        didChange = true;
      }

      return nextTrack;
    });
    const renamedCurrentTrack = this.withRenamedRequester(
      this.currentTrack,
      normalizedProfileId,
      normalizedProfileName,
    );
    const renamedLastPlayedTrack = this.withRenamedRequester(
      this.lastPlayedTrack,
      normalizedProfileId,
      normalizedProfileName,
    );

    if (renamedCurrentTrack !== this.currentTrack) {
      didChange = true;
    }

    if (renamedLastPlayedTrack !== this.lastPlayedTrack) {
      didChange = true;
    }

    if (!didChange) {
      return;
    }

    this.queue = renamedQueue;
    this.currentTrack = renamedCurrentTrack;
    this.lastPlayedTrack = renamedLastPlayedTrack;
    this.broadcastQueueChange();
    this.broadcastState();
    void this.syncNextTrackPreload();
  }

  /**
   * 取得歌詞
   */
  async getLyrics() {
    if (!this.currentTrack) {
      return [];
    }

    const musicService = getMusicService();
    return await musicService.getLyrics(
      this.currentTrack.title,
      this.currentTrack.artist,
      this.currentTrack.duration,
    );
  }

  /**
   * 獲取並廣播歌詞（異步）
   */
  private fetchAndBroadcastLyrics(): void {
    // 使用異步方式獲取歌詞，避免阻塞播放
    this.getLyrics()
      .then((lyrics) => {
        // 透過回調通知歌詞變更
        for (const callback of this.lyricsChangeCallbacks) {
          callback(lyrics);
        }
        log.debug("Lyrics broadcasted", { lyricsCount: lyrics.length });
      })
      .catch((error) => {
        log.error("Failed to fetch lyrics", { error });
      });
  }

  private clearActiveCrossfade(): void {
    this.activeCrossfade = null;
    if (this.activeCrossfadeClearTimer) {
      clearTimeout(this.activeCrossfadeClearTimer);
      this.activeCrossfadeClearTimer = null;
    }
  }

  private resetCrossfadeState(): void {
    this.crossfadeStartedForTrackId = null;
    this.crossfadeTransitionPromise = null;
    this.clearActiveCrossfade();
  }

  private clearPendingPreload(trackId?: string): void {
    this.preloadRequestId += 1;
    this.preloadPromise = null;

    if (!trackId || this.preloadTrackId === trackId) {
      this.preloadTrackId = null;
    }

    getPlayerService().cancelPreload(trackId);
  }

  private async syncNextTrackPreload(
    options: { force?: boolean } = {},
  ): Promise<boolean> {
    // 第一首歌仍在冷啟動載入時，延後下一首背景預載，避免在樹莓派 3B 搶佔 yt-dlp / CPU 資源
    if (this.isLoadingTrack) {
      return false;
    }

    const nextTrack = this.queue[0] ?? null;
    const player = getPlayerService();

    if (!nextTrack) {
      this.clearPendingPreload();
      return false;
    }

    if (!options.force && player.isTrackPreloaded(nextTrack.videoId)) {
      this.preloadTrackId = nextTrack.videoId;
      return true;
    }

    if (options.force && player.isTrackPreloaded(nextTrack.videoId)) {
      this.clearPendingPreload(nextTrack.videoId);
    }

    if (
      !options.force &&
      this.preloadPromise &&
      this.preloadTrackId === nextTrack.videoId
    ) {
      return this.preloadPromise;
    }

    if (this.preloadTrackId && this.preloadTrackId !== nextTrack.videoId) {
      this.clearPendingPreload();
    }

    const requestId = ++this.preloadRequestId;
    this.preloadTrackId = nextTrack.videoId;

    const request = (async () => {
      try {
        log.info("Preloading next track", {
          videoId: nextTrack.videoId,
          title: nextTrack.title,
        });

        // 三合一背景預熱：串流 URL＋永久響度（含於 getStreamUrl）＋多來源同步歌詞平行就位
        const musicService = getMusicService();
        void musicService
          .getLyrics(nextTrack.title, nextTrack.artist, nextTrack.duration)
          .catch(() => {});

        const streamResult = await musicService.getStreamUrl(nextTrack.videoId);
        if (
          requestId !== this.preloadRequestId ||
          this.queue[0]?.videoId !== nextTrack.videoId
        ) {
          return false;
        }

        const ready = await player.preloadUrl(nextTrack.videoId, streamResult.url, {
          loudnessLkfs: streamResult.loudnessLkfs,
        });
        if (
          !ready ||
          requestId !== this.preloadRequestId ||
          this.queue[0]?.videoId !== nextTrack.videoId
        ) {
          player.cancelPreload(nextTrack.videoId);
          return false;
        }

        this.preloadedStreamMeta.set(nextTrack.videoId, streamResult);
        this.preloadTrackId = nextTrack.videoId;
        this.broadcastState();
        log.info("Next track preloaded", {
          videoId: nextTrack.videoId,
          source: streamResult.source,
          loudnessLkfs: streamResult.loudnessLkfs ?? null,
        });
        return true;
      } catch (error) {
        if (requestId === this.preloadRequestId) {
          log.warn("Failed to preload next track", {
            error: error instanceof Error ? error.message : String(error),
            videoId: nextTrack.videoId,
            title: nextTrack.title,
          });
        }
        return false;
      } finally {
        if (requestId === this.preloadRequestId) {
          this.preloadPromise = null;
          if (!player.isTrackPreloaded(nextTrack.videoId)) {
            this.preloadTrackId = null;
          }
        }
      }
    })();

    this.preloadPromise = request;
    return request;
  }

  private async maybeStartCrossfade(): Promise<void> {
    if (
      this.crossfadeTransitionPromise ||
      !this.playbackSettings.crossfadeEnabled ||
      !this.currentTrack ||
      this.isPaused
    ) {
      return;
    }

    const nextTrack = this.queue[0] ?? null;
    if (!nextTrack) {
      return;
    }

    const crossfadeDurationSeconds =
      this.playbackSettings.crossfadeDurationSeconds;
    const crossfadeTriggerLeadSeconds = Math.min(
      MAX_CROSSFADE_TRIGGER_LEAD_SECONDS,
      Math.max(0.25, crossfadeDurationSeconds * 0.25),
    );
    const timeRemaining = this.currentDuration - this.currentPosition;

    if (
      !Number.isFinite(this.currentDuration) ||
      this.currentDuration <= 0 ||
      !Number.isFinite(timeRemaining) ||
      timeRemaining < 0
    ) {
      return;
    }

    if (
      this.currentPosition <
      Math.max(MIN_CROSSFADE_START_POSITION_SECONDS, crossfadeDurationSeconds)
    ) {
      return;
    }

    if (
      timeRemaining >
      crossfadeDurationSeconds +
        crossfadeTriggerLeadSeconds +
        CROSSFADE_START_TOLERANCE_SECONDS
    ) {
      return;
    }

    if (this.crossfadeStartedForTrackId === this.currentTrack.videoId) {
      return;
    }

    if (!getPlayerService().isTrackPreloaded(nextTrack.videoId)) {
      void this.syncNextTrackPreload();
      return;
    }

    this.crossfadeStartedForTrackId = this.currentTrack.videoId;
    this.crossfadeTransitionPromise = this.startCrossfadeToNextTrack(
      nextTrack,
    ).finally(() => {
      this.crossfadeTransitionPromise = null;
    });

    await this.crossfadeTransitionPromise;
  }

  private async startCrossfadeToNextTrack(nextTrack: Track): Promise<void> {
    const outgoingTrack = this.currentTrack;
    if (!outgoingTrack || this.queue[0]?.videoId !== nextTrack.videoId) {
      this.crossfadeStartedForTrackId = null;
      return;
    }

    const durationMs = this.playbackSettings.crossfadeDurationSeconds * 1000;
    const didStart = await getPlayerService().crossfadeToPreloaded(
      nextTrack.videoId,
      durationMs,
    );
    if (!didStart) {
      this.crossfadeStartedForTrackId = null;
      void this.syncNextTrackPreload({ force: true });
      return;
    }

    this.playNextEpoch += 1;
    this.clearActiveCrossfade();
    const startedAt = Date.now();
    this.activeCrossfade = {
      fromTrackId: outgoingTrack.videoId,
      toTrackId: nextTrack.videoId,
      durationMs,
      startedAt,
    };
    this.activeCrossfadeClearTimer = setTimeout(() => {
      if (this.activeCrossfade?.startedAt === startedAt) {
        this.activeCrossfade = null;
      }
      this.activeCrossfadeClearTimer = null;
    }, durationMs + 500);
    this.currentStreamMeta =
      this.preloadedStreamMeta.get(nextTrack.videoId) ?? null;
    this.preloadedStreamMeta.delete(nextTrack.videoId);
    this.currentAudioSource = this.currentStreamMeta?.source ?? "yt-dlp";
    this.lastPlayedTrack = outgoingTrack;
    this.rememberRecentlyPlayed(outgoingTrack);
    this.resetRadioFailureState();
    this.queue.shift();
    this.preloadPromise = null;
    this.preloadTrackId = null;
    this.currentTrack = nextTrack;
    this.currentPosition = 0;
    this.currentPositionUpdatedAt = Date.now();
    this.currentDuration = nextTrack.duration;
    this.isPaused = false;
    this.isLoadingTrack = false;
    this.crossfadeStartedForTrackId = null;
    this.syncCurrentDurationFromPlayer();
    this.startBpmResolutionForCurrentTrack(nextTrack, this.currentStreamMeta?.url);

    this.broadcastQueueChange();
    this.broadcastState();
    this.broadcastProgress({ force: true });
    this.broadcastTrackReady(nextTrack);
    this.fetchAndBroadcastLyrics();
    this.maybeHydrateRadioQueue();
    void this.syncNextTrackPreload();
  }

  resetForTests(): void {
    this.mixRequestId = 0;
    this.radioRequestId = 0;
    this.preloadRequestId = 0;
    this.playNextEpoch = 0;
    this.queue = [];
    this.currentTrack = null;
    this.lastPlayedTrack = null;
    this.lastManualSeedTrack = null;
    this.currentPosition = 0;
    this.currentPositionUpdatedAt = 0;
    this.currentDuration = 0;
    this.isPaused = false;
    this.isLoadingTrack = false;
    this.radioEnabled = false;
    this.playbackSettings = {
      ...DEFAULT_PLAYBACK_SETTINGS,
    };
    this.recentRadioTrackIds = [];
    this.recentArtistKeys = [];
    this.radioCandidatePool = [];
    this.radioSeedCycle = 0;
    this.failedRadioTrackIds.clear();
    this.consecutiveRadioFailures = 0;
    this.radioRecoveryAttempts = 0;
    this.clearRadioRecoveryTimer();
    this.radioFillPromise = null;
    this.preloadPromise = null;
    this.preloadTrackId = null;
    this.currentStreamMeta = null;
    this.preloadedStreamMeta.clear();
    this.currentAudioSource = null;
    this.currentTrackBpm = null;
    getBpmService().abortActive();
    this.resetCrossfadeState();
    this.lastEofTimestamp = 0;
    this.queueChangeCallbacks = [];
    this.stateChangeCallbacks = [];
    this.progressChangeCallbacks = [];
    this.lyricsChangeCallbacks = [];
    this.trackLoadingCallbacks = [];
    this.trackReadyCallbacks = [];
    this.playErrorCallbacks = [];
    this.lastProgressBroadcastAt = 0;
    this.lastProgressPayload = null;

    if (this.pendingProgressTimeout) {
      clearTimeout(this.pendingProgressTimeout);
      this.pendingProgressTimeout = null;
    }

    getPlayerService().cancelPreload();
  }

  private getIsPlaying(): boolean {
    return !this.isPaused && !this.isLoadingTrack && this.currentTrack !== null;
  }

  private withOrigin(track: Track, origin: QueueOrigin): Track {
    return {
      ...track,
      queueOrigin: origin,
      radioGenerated: origin === "radio",
    };
  }

  private withRequester(
    track: Track,
    requestedBy?: Track["requestedBy"],
  ): Track {
    if (!isValidRequester(requestedBy)) {
      return track;
    }

    if (
      track.requestedBy?.profileId === requestedBy.profileId &&
      track.requestedBy.profileName === requestedBy.profileName
    ) {
      return track;
    }

    return {
      ...track,
      requestedBy,
    };
  }

  private withRenamedRequester(
    track: Track | null,
    profileId: string,
    profileName: string,
  ): Track | null {
    if (
      !track?.requestedBy ||
      track.requestedBy.profileId !== profileId ||
      track.requestedBy.profileName === profileName
    ) {
      return track;
    }

    return {
      ...track,
      requestedBy: {
        ...track.requestedBy,
        profileName,
      },
    };
  }

  private resolveRequester(
    requestedBy?: Track["requestedBy"],
    sourceTrack: Track | null = null,
    sourceTracks: Track[] = [],
  ): Track["requestedBy"] | undefined {
    if (isValidRequester(requestedBy)) {
      return requestedBy;
    }

    const sourceRequester = sourceTrack?.requestedBy;
    if (isValidRequester(sourceRequester)) {
      return sourceRequester;
    }

    for (const track of sourceTracks) {
      if (isValidRequester(track.requestedBy)) {
        return track.requestedBy;
      }
    }

    return undefined;
  }

  private insertManualTracks(
    tracks: Track[],
    prioritizeAheadOfRadio: boolean = true,
  ): void {
    const normalizedTracks = tracks.map((track) =>
      this.withOrigin(track, track.queueOrigin ?? "manual"),
    );

    if (!prioritizeAheadOfRadio) {
      this.queue.push(...normalizedTracks);
      return;
    }

    const firstRadioIndex = this.queue.findIndex((track) => track.radioGenerated);

    if (firstRadioIndex === -1) {
      this.queue.push(...normalizedTracks);
      return;
    }

    this.queue.splice(firstRadioIndex, 0, ...normalizedTracks);
  }

  private maybeHydrateRadioQueue(options: { force?: boolean } = {}): void {
    if (!this.radioEnabled) {
      return;
    }

    if (!options.force && this.queue.length > RADIO_QUEUE_LOW_WATERMARK) {
      return;
    }

    void this.ensureRadioTracks({
      immediatePlayback: false,
      seedTrack: this.resolveAutoMixSeedTrack(),
    });
  }

  /**
   * 雙錨點種子策略（Dual-Anchor Seeding）：
   * 避免長期無限播放只追尾端電台曲而跑偏到無關熱門榜，
   * 優先圍繞「最後人工點播曲（Taste Anchor）」，並每 3 輪穿插 1 次當前曲做自然延伸。
   */
  private resolveAutoMixSeedTrack(): Track | null {
    const manualAnchor = this.lastManualSeedTrack;
    const liveTrack = this.currentTrack ?? this.queue.at(-1) ?? this.lastPlayedTrack;

    if (manualAnchor && liveTrack && manualAnchor.videoId !== liveTrack.videoId) {
      const cycle = this.radioSeedCycle++;
      return cycle % 3 === 2 ? liveTrack : manualAnchor;
    }

    return this.queue.at(-1) ?? this.currentTrack ?? manualAnchor ?? this.lastPlayedTrack;
  }

  private getActiveFailedRadioIds(nowMs: number = Date.now()): Set<string> {
    const active = new Set<string>();
    for (const [videoId, expiresAt] of this.failedRadioTrackIds.entries()) {
      if (expiresAt > nowMs) {
        active.add(videoId);
      } else {
        this.failedRadioTrackIds.delete(videoId);
      }
    }
    return active;
  }

  private markRadioTrackFailed(videoId: string): void {
    if (!videoId) return;
    this.failedRadioTrackIds.set(
      videoId,
      Date.now() + RADIO_FAILED_BLACKLIST_TTL_MS,
    );
    this.radioCandidatePool = this.radioCandidatePool.filter(
      (track) => track.videoId !== videoId,
    );
  }

  private collectRecentArtistKeys(): string[] {
    const tailArtists = [
      ...this.recentArtistKeys,
      ...(this.currentTrack ? [normalizeArtistKey(this.currentTrack)] : []),
      ...this.queue.slice(-3).map((track) => normalizeArtistKey(track)),
    ].filter(Boolean);
    return tailArtists.slice(-6);
  }

  private drawFromCandidatePool(
    existingTrackIds: Set<string>,
    limit: number,
  ): Track[] {
    if (this.radioCandidatePool.length === 0) {
      return [];
    }

    const selectionBaseOptions = {
      recentArtistKeys: this.collectRecentArtistKeys(),
      failedTrackIds: this.getActiveFailedRadioIds(),
      filterAbnormalDuration: true,
      preferOfficialMusic: true,
    };

    let picked = selectRadioCandidates(
      this.radioCandidatePool,
      existingTrackIds,
      this.recentRadioTrackIds,
      limit,
      selectionBaseOptions,
    );

    // 若 200 首嚴格去重後已無新曲（例如長播整晚回到同一批曲庫），
    // 自動放寬至最近 15 首避免連播，確保持續無限續播不中斷
    if (picked.length === 0 && this.radioCandidatePool.length > 0) {
      picked = selectRadioCandidates(
        this.radioCandidatePool,
        existingTrackIds,
        this.recentRadioTrackIds.slice(0, RADIO_RELAXED_HISTORY_WINDOW),
        limit,
        selectionBaseOptions,
      );
    }

    if (picked.length > 0) {
      const pickedIds = new Set(picked.map((t) => t.videoId));
      this.radioCandidatePool = this.radioCandidatePool.filter(
        (t) => !pickedIds.has(t.videoId),
      );
    }

    return picked;
  }

  private clearRadioRecoveryTimer(): void {
    if (this.radioRecoveryTimer) {
      clearTimeout(this.radioRecoveryTimer);
      this.radioRecoveryTimer = null;
    }
  }

  private resetRadioFailureState(): void {
    this.consecutiveRadioFailures = 0;
    this.radioRecoveryAttempts = 0;
    this.clearRadioRecoveryTimer();
  }

  protected getRadioRecoveryDelayMs(attemptIndex: number): number {
    const idx = Math.max(
      0,
      Math.min(attemptIndex, RADIO_RECOVERY_BACKOFF_MS.length - 1),
    );
    return RADIO_RECOVERY_BACKOFF_MS[idx]!;
  }

  private scheduleRadioRecovery(): void {
    if (!this.radioEnabled) {
      return;
    }
    if (this.radioRecoveryAttempts >= RADIO_RECOVERY_BACKOFF_MS.length) {
      log.error("Radio recovery attempts exhausted; stopping automatic retry", {
        attempts: this.radioRecoveryAttempts,
      });
      return;
    }

    this.clearRadioRecoveryTimer();
    const delayMs = this.getRadioRecoveryDelayMs(this.radioRecoveryAttempts);
    this.radioRecoveryAttempts += 1;

    log.info("Scheduling radio backoff recovery", {
      delayMs,
      attempt: this.radioRecoveryAttempts,
      maxAttempts: RADIO_RECOVERY_BACKOFF_MS.length,
    });

    this.radioRecoveryTimer = setTimeout(() => {
      this.radioRecoveryTimer = null;
      if (
        !this.radioEnabled ||
        this.currentTrack !== null ||
        getPlayerService().isCurrentlyPlaying()
      ) {
        return;
      }

      log.info("Executing scheduled radio recovery attempt", {
        attempt: this.radioRecoveryAttempts,
      });
      this.consecutiveRadioFailures = 0;
      void this.playNext();
    }, delayMs);
  }

  private async ensureRadioTracks(options: {
    immediatePlayback: boolean;
    seedTrack: Track | null;
  }): Promise<boolean> {
    if (!this.radioEnabled) {
      return false;
    }

    if (this.radioFillPromise) {
      await this.radioFillPromise;
      return this.queue.length > 0;
    }

    const existingTrackIds = new Set(
      [this.currentTrack, this.lastPlayedTrack, ...this.queue]
        .filter((track): track is Track => Boolean(track))
        .map((track) => track.videoId),
    );

    // 1. 優先從本地 50 首候選池零延遲補歌（< 0.2ms、0 次網路呼叫）
    const pooled = this.drawFromCandidatePool(
      existingTrackIds,
      RADIO_QUEUE_BATCH_SIZE,
    );
    if (pooled.length > 0) {
      this.queue.push(...pooled.map((track) => this.withOrigin(track, "radio")));
      this.broadcastQueueChange();
      this.broadcastState();
      void this.syncNextTrackPreload();

      // 若候選池剩餘低於水位，在背景非同步補充下一輪候選，完全不阻塞當前播放
      if (this.radioCandidatePool.length < RADIO_POOL_LOW_WATERMARK) {
        const bgSeed = options.seedTrack ?? this.resolveAutoMixSeedTrack();
        if (bgSeed?.videoId) {
          void this.refillRadioCandidatePool(bgSeed);
        }
      }

      if (
        options.immediatePlayback &&
        this.currentTrack === null &&
        !getPlayerService().isCurrentlyPlaying() &&
        this.queue.length > 0
      ) {
        await this.playNext();
      }
      return this.queue.length > 0;
    }

    const seedTrack = options.seedTrack;
    if (!seedTrack?.videoId) {
      return false;
    }

    const requestId = ++this.radioRequestId;
    this.radioFillPromise = (async () => {
      try {
        await this.refillRadioCandidatePool(seedTrack, requestId);

        if (requestId !== this.radioRequestId || !this.radioEnabled) {
          return;
        }

        const refreshedExistingIds = new Set(
          [this.currentTrack, this.lastPlayedTrack, ...this.queue]
            .filter((track): track is Track => Boolean(track))
            .map((track) => track.videoId),
        );

        const nextTracks = this.drawFromCandidatePool(
          refreshedExistingIds,
          RADIO_QUEUE_BATCH_SIZE,
        ).map((track) => this.withOrigin(track, "radio"));

        if (nextTracks.length === 0) {
          return;
        }

        this.queue.push(...nextTracks);
        this.broadcastQueueChange();
        this.broadcastState();
        void this.syncNextTrackPreload();

        if (
          options.immediatePlayback &&
          this.currentTrack === null &&
          !getPlayerService().isCurrentlyPlaying() &&
          this.queue.length > 0
        ) {
          await this.playNext();
        }
      } catch (error) {
        log.warn("Failed to hydrate radio queue", {
          error: error instanceof Error ? error.message : String(error),
          seedTrack: seedTrack.title,
        });
      } finally {
        this.radioFillPromise = null;
      }
    })();

    await this.radioFillPromise;
    return this.queue.length > 0;
  }

  private resolveAlternateRadioSeed(primarySeed: Track): Track | null {
    const candidates: Array<Track | null | undefined> =
      primarySeed.videoId === this.lastManualSeedTrack?.videoId
        ? [this.currentTrack, this.queue.at(-1), this.lastPlayedTrack]
        : [this.lastManualSeedTrack, this.currentTrack, this.lastPlayedTrack];

    for (const candidate of candidates) {
      if (candidate?.videoId && candidate.videoId !== primarySeed.videoId) {
        return candidate;
      }
    }
    return null;
  }

  private appendCandidatesToPool(
    candidates: Track[],
    options: { relaxHistory?: boolean } = {},
  ): number {
    if (candidates.length === 0) {
      return 0;
    }

    const existingPoolIds = new Set(
      this.radioCandidatePool.map((track) => track.videoId),
    );
    const activeTrackIds = new Set(
      [this.currentTrack, ...this.queue]
        .filter((track): track is Track => Boolean(track))
        .map((track) => track.videoId),
    );
    const failedIds = this.getActiveFailedRadioIds();
    const historyWindow = options.relaxHistory
      ? this.recentRadioTrackIds.slice(0, RADIO_RELAXED_HISTORY_WINDOW)
      : this.recentRadioTrackIds;
    const recentIdSet = new Set(historyWindow);

    let addedCount = 0;
    for (const track of candidates) {
      if (
        !track.videoId ||
        existingPoolIds.has(track.videoId) ||
        activeTrackIds.has(track.videoId) ||
        failedIds.has(track.videoId) ||
        recentIdSet.has(track.videoId)
      ) {
        continue;
      }
      existingPoolIds.add(track.videoId);
      this.radioCandidatePool.push(track);
      addedCount += 1;
    }

    return addedCount;
  }

  private async refillRadioCandidatePool(
    seedTrack: Track,
    expectedRequestId?: number,
  ): Promise<void> {
    const isStillValid = () =>
      expectedRequestId === undefined ||
      (expectedRequestId === this.radioRequestId && this.radioEnabled);

    const allFetched: Track[] = [];
    let addedCount = 0;

    // Tier 1：主種子取得上游 Up Next 候選
    try {
      const primaryTracks = await getMusicService().getMixTracks(
        seedTrack.videoId,
        RADIO_POOL_FETCH_LIMIT,
      );
      if (!isStillValid()) return;
      allFetched.push(...primaryTracks);
      addedCount += this.appendCandidatesToPool(primaryTracks);
    } catch (error) {
      log.warn("Upstream radio fetch failed, checking fallback seeds", {
        error: error instanceof Error ? error.message : String(error),
        seedTrack: seedTrack.title,
      });
    }

    if (!isStillValid()) {
      return;
    }

    // Tier 2：若主種子（例如長期重複的手動錨點）全被去重耗盡，自動切換次種子分支探索新曲
    if (addedCount === 0) {
      const alternateSeed = this.resolveAlternateRadioSeed(seedTrack);
      if (alternateSeed) {
        try {
          log.info("Primary radio seed yielded no fresh tracks; hopping to alternate seed", {
            primarySeed: seedTrack.title,
            alternateSeed: alternateSeed.title,
          });
          const altTracks = await getMusicService().getMixTracks(
            alternateSeed.videoId,
            RADIO_POOL_FETCH_LIMIT,
          );
          if (!isStillValid()) return;
          allFetched.push(...altTracks);
          addedCount += this.appendCandidatesToPool(altTracks);
        } catch (error) {
          log.warn("Alternate radio seed fetch failed", {
            error: error instanceof Error ? error.message : String(error),
            alternateSeed: alternateSeed.title,
          });
        }
      }
    }

    if (!isStillValid()) {
      return;
    }

    // Tier 3：若上游皆失敗或無任何未播新曲，毫秒級從房間本地 SQLite 曲庫抽樣續播
    if (addedCount === 0) {
      const localTracks = this.getLocalRoomFallbackTracks();
      if (localTracks.length > 0) {
        allFetched.push(...localTracks);
        const localAdded = this.appendCandidatesToPool(localTracks);
        addedCount += localAdded;
        if (localAdded > 0) {
          log.info("Hydrated radio pool from local room taste catalog", {
            count: localAdded,
          });
        }
      }
    }

    // Tier 4：極端長播耗盡全部曲庫時，優雅放寬去重窗（僅避開最近 15 首），確保永不斷音
    if (addedCount === 0 && allFetched.length > 0) {
      const relaxedAdded = this.appendCandidatesToPool(allFetched, {
        relaxHistory: true,
      });
      if (relaxedAdded > 0) {
        log.info("Relaxed radio history window to sustain infinite playback", {
          count: relaxedAdded,
          relaxedWindow: RADIO_RELAXED_HISTORY_WINDOW,
        });
      }
    }
  }

  protected getLocalRoomFallbackTracks(): Track[] {
    if (process.env.NODE_ENV === "test") {
      return [];
    }
    return getDiscoverService().getLocalRadioFallbackTracks(40);
  }

  private recordManualSeed(track: Track): void {
    if (!track?.videoId) return;
    // 人工點播新曲時更新品味錨點並清空舊風格候選池，讓電台迅速靠攏新點播曲風
    if (this.lastManualSeedTrack?.videoId !== track.videoId) {
      this.lastManualSeedTrack = {
        videoId: track.videoId,
        title: track.title,
        artist: track.artist,
        artistId: track.artistId,
        duration: track.duration,
        thumbnail: track.thumbnail,
        album: track.album,
      };
      this.radioCandidatePool = [];
      this.radioSeedCycle = 0;
      this.persistRadioState();
    }
  }

  private rememberRecentlyPlayed(trackOrVideoId: Track | string): void {
    const videoId =
      typeof trackOrVideoId === "string"
        ? trackOrVideoId
        : trackOrVideoId.videoId;
    if (!videoId) return;

    this.recentRadioTrackIds = pushRecentTrackId(
      this.recentRadioTrackIds,
      videoId,
      RADIO_HISTORY_LIMIT,
    );

    if (typeof trackOrVideoId !== "string") {
      const artistKey = normalizeArtistKey(trackOrVideoId);
      if (artistKey) {
        this.recentArtistKeys = [...this.recentArtistKeys, artistKey].slice(-12);
      }
    }

    this.persistRadioState();
  }

  private persistRadioState(): void {
    if (process.env.NODE_ENV === "test") {
      return;
    }
    try {
      const payload: PersistedRadioState = {
        radioEnabled: this.radioEnabled,
        recentRadioTrackIds: this.recentRadioTrackIds.slice(
          0,
          RADIO_HISTORY_LIMIT,
        ),
        lastManualSeedTrack: this.lastManualSeedTrack,
      };
      getAppCacheStore().set("radio_state", RADIO_STATE_CACHE_KEY, payload, {
        expiresAt: Date.now() + RADIO_STATE_TTL_MS,
      });
    } catch {
      // ignore persistence errors so playback never blocks
    }
  }

  private restorePersistedRadioState(): void {
    if (process.env.NODE_ENV === "test") {
      return;
    }
    try {
      const saved = getAppCacheStore().get<PersistedRadioState>(
        "radio_state",
        RADIO_STATE_CACHE_KEY,
      );
      if (!saved?.value) {
        return;
      }
      this.radioEnabled = Boolean(saved.value.radioEnabled);
      if (Array.isArray(saved.value.recentRadioTrackIds)) {
        this.recentRadioTrackIds = saved.value.recentRadioTrackIds
          .filter((id): id is string => typeof id === "string" && id.length > 0)
          .slice(0, RADIO_HISTORY_LIMIT);
      }
      if (saved.value.lastManualSeedTrack?.videoId) {
        this.lastManualSeedTrack = saved.value.lastManualSeedTrack;
      }
      if (this.radioEnabled || this.recentRadioTrackIds.length > 0) {
        log.info("Restored persisted radio state", {
          radioEnabled: this.radioEnabled,
          historyCount: this.recentRadioTrackIds.length,
          anchor: this.lastManualSeedTrack?.title ?? null,
        });
      }
    } catch {
      // ignore corrupted state on boot
    }
  }
}

function isSameProgress(
  left: PlaybackProgress | null,
  right: PlaybackProgress,
): boolean {
  if (!left) {
    return false;
  }

  return (
    left.trackId === right.trackId &&
    left.position === right.position &&
    left.duration === right.duration &&
    left.isPlaying === right.isPlaying
  );
}

function normalizePlaybackSettings(
  settings: PlaybackSettings,
): PlaybackSettings {
  const nextDuration = Number.isFinite(settings.crossfadeDurationSeconds)
    ? Math.round(settings.crossfadeDurationSeconds)
    : DEFAULT_PLAYBACK_SETTINGS.crossfadeDurationSeconds;

  return {
    crossfadeEnabled: Boolean(settings.crossfadeEnabled),
    crossfadeDurationSeconds: Math.max(
      MIN_CROSSFADE_DURATION_SECONDS,
      Math.min(MAX_CROSSFADE_DURATION_SECONDS, nextDuration),
    ),
    volumeNormalizationEnabled: Boolean(settings.volumeNormalizationEnabled),
  };
}

function arePlaybackSettingsEqual(
  left: PlaybackSettings,
  right: PlaybackSettings,
): boolean {
  return (
    left.crossfadeEnabled === right.crossfadeEnabled &&
    left.crossfadeDurationSeconds === right.crossfadeDurationSeconds &&
    left.volumeNormalizationEnabled === right.volumeNormalizationEnabled
  );
}

function isValidRequester(
  requestedBy: Track["requestedBy"] | undefined,
): requestedBy is NonNullable<Track["requestedBy"]> {
  return Boolean(
    requestedBy?.profileId?.trim() && requestedBy.profileName?.trim(),
  );
}

export function getQueueService(): QueueService {
  return QueueService.getInstance();
}

export function __resetQueueServiceForTests(): void {
  QueueService.resetInstanceForTests();
}
