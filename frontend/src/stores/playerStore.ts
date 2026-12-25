import { create } from "zustand";
import type {
  AudioOutputStatus,
  ConnectionStatus,
  PlaybackState,
  PlaybackProgress,
  SearchResult,
  Track,
  LyricLine,
} from "@/types";

let loadingTimeoutId: ReturnType<typeof setTimeout> | null = null;

interface PlayerStore {
  connectionStatus: ConnectionStatus;
  setConnectionStatus: (status: ConnectionStatus) => void;

  playbackState: PlaybackState;
  /** 本地 monotonic 時鐘基準（performance.now()），用於 60fps 進度與歌詞插值 */
  clockAnchorMs: number;
  setPlaybackState: (state: PlaybackState) => void;
  updatePlaybackState: (partial: Partial<PlaybackState>) => void;
  updatePlaybackProgress: (progress: PlaybackProgress) => void;

  isLoadingTrack: boolean;
  loadingMessage: string | null;
  setLoadingTrack: (loading: boolean, message?: string) => void;

  audioOutput: AudioOutputStatus | null;
  setAudioOutput: (status: AudioOutputStatus) => void;

  lyrics: LyricLine[];
  setLyrics: (lyrics: LyricLine[]) => void;

  searchResults: SearchResult[];
  setSearchResults: (results: SearchResult[]) => void;
  clearSearchResults: () => void;
}

export function getLivePlaybackPosition(
  state: Pick<PlayerStore, "playbackState" | "clockAnchorMs"> & {
    isLoadingTrack?: boolean;
  } = usePlayerStore.getState(),
  nowPerfMs: number = typeof performance !== "undefined" ? performance.now() : Date.now(),
): number {
  if (state.isLoadingTrack) {
    return 0;
  }
  const { position, duration, isPlaying } = state.playbackState;
  if (!isPlaying) {
    return position;
  }
  const elapsedSec = Math.max(0, (nowPerfMs - state.clockAnchorMs) / 1000);
  const next = position + elapsedSec;
  return duration > 0 ? Math.min(duration, next) : next;
}

export const usePlayerStore = create<PlayerStore>((set) => ({
  connectionStatus: "disconnected",
  setConnectionStatus: (status) =>
    set((state) =>
      state.connectionStatus === status ? state : { connectionStatus: status },
    ),

  clockAnchorMs: typeof performance !== "undefined" ? performance.now() : 0,
  playbackState: {
    isPlaying: false,
    currentTrack: null,
    position: 0,
    duration: 0,
    volume: 50,
    queue: [],
    radioEnabled: false,
    lastPlayedTrack: null,
    playbackSettings: {
      crossfadeEnabled: true,
      crossfadeDurationSeconds: 4,
      volumeNormalizationEnabled: true,
    },
    preloadedTrackId: null,
    audioTelemetry: null,
  },
  setPlaybackState: (nextState) =>
    set((state) => {
      const now = typeof performance !== "undefined" ? performance.now() : Date.now();
      if (isSamePlaybackState(state.playbackState, nextState)) {
        return { clockAnchorMs: now };
      }
      return { playbackState: nextState, clockAnchorMs: now };
    }),
  updatePlaybackState: (partial) =>
    set((state) => {
      const nextPlaybackState = {
        ...state.playbackState,
        ...partial,
      };
      const now = typeof performance !== "undefined" ? performance.now() : Date.now();
      const shouldUpdateAnchor =
        partial.position !== undefined ||
        partial.isPlaying !== undefined ||
        partial.currentTrack !== undefined;

      if (isSamePlaybackState(state.playbackState, nextPlaybackState)) {
        return shouldUpdateAnchor ? { clockAnchorMs: now } : state;
      }

      return {
        playbackState: nextPlaybackState,
        ...(shouldUpdateAnchor ? { clockAnchorMs: now } : {}),
      };
    }),
  updatePlaybackProgress: (progress) =>
    set((state) => {
      const currentTrackId = state.playbackState.currentTrack?.videoId ?? null;
      if (progress.trackId !== currentTrackId) {
        return state;
      }

      const now = typeof performance !== "undefined" ? performance.now() : Date.now();
      if (
        state.playbackState.position === progress.position &&
        state.playbackState.duration === progress.duration &&
        state.playbackState.isPlaying === progress.isPlaying &&
        (progress.syncedAt === undefined ||
          state.playbackState.syncedAt === progress.syncedAt)
      ) {
        return { clockAnchorMs: now };
      }

      return {
        clockAnchorMs: now,
        playbackState: {
          ...state.playbackState,
          position: progress.position,
          duration: progress.duration,
          isPlaying: progress.isPlaying,
          ...(progress.syncedAt !== undefined
            ? { syncedAt: progress.syncedAt }
            : {}),
        },
      };
    }),

  isLoadingTrack: false,
  loadingMessage: null,
  setLoadingTrack: (loading, message) => {
    if (loadingTimeoutId) {
      clearTimeout(loadingTimeoutId);
      loadingTimeoutId = null;
    }

    set((state) => {
      const nextMessage = message || null;
      if (
        state.isLoadingTrack === loading &&
        state.loadingMessage === nextMessage
      ) {
        return state;
      }

      return {
        isLoadingTrack: loading,
        loadingMessage: nextMessage,
      };
    });

    if (loading) {
      loadingTimeoutId = setTimeout(() => {
        if (usePlayerStore.getState().isLoadingTrack) {
          set({ isLoadingTrack: false, loadingMessage: null });
        }
        loadingTimeoutId = null;
      }, 45000);
    }
  },

  audioOutput: null,
  setAudioOutput: (status) => set({ audioOutput: status }),

  lyrics: [],
  setLyrics: (lyrics) =>
    set((state) => (state.lyrics === lyrics ? state : { lyrics })),

  searchResults: [],
  setSearchResults: (results) =>
    set((state) =>
      state.searchResults === results ? state : { searchResults: results },
    ),
  clearSearchResults: () =>
    set((state) =>
      state.searchResults.length === 0 ? state : { searchResults: [] },
    ),
}));

function areTracksEqual(left: Track | null, right: Track | null): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.videoId === right.videoId &&
    left.title === right.title &&
    left.artist === right.artist &&
    left.duration === right.duration &&
    left.thumbnail === right.thumbnail &&
    left.album?.id === right.album?.id &&
    left.album?.name === right.album?.name &&
    left.requestedBy?.profileId === right.requestedBy?.profileId &&
    left.requestedBy?.profileName === right.requestedBy?.profileName &&
    left.queueOrigin === right.queueOrigin &&
    left.radioGenerated === right.radioGenerated
  );
}

function areQueuesEqual(left: Track[], right: Track[]): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (!areTracksEqual(left[i], right[i])) return false;
  }
  return true;
}

function isSamePlaybackState(
  left: PlaybackState,
  right: PlaybackState,
): boolean {
  return (
    left.isPlaying === right.isPlaying &&
    left.position === right.position &&
    left.duration === right.duration &&
    left.volume === right.volume &&
    left.radioEnabled === right.radioEnabled &&
    left.preloadedTrackId === right.preloadedTrackId &&
    left.activeCrossfade?.fromTrackId === right.activeCrossfade?.fromTrackId &&
    left.activeCrossfade?.toTrackId === right.activeCrossfade?.toTrackId &&
    left.activeCrossfade?.startedAt === right.activeCrossfade?.startedAt &&
    left.activeCrossfade?.durationMs === right.activeCrossfade?.durationMs &&
    left.audioTelemetry?.source === right.audioTelemetry?.source &&
    left.audioTelemetry?.loudnessLkfs === right.audioTelemetry?.loudnessLkfs &&
    left.audioTelemetry?.normalizationMode === right.audioTelemetry?.normalizationMode &&
    left.audioTelemetry?.appliedGainDb === right.audioTelemetry?.appliedGainDb &&
    left.audioTelemetry?.bpm === right.audioTelemetry?.bpm &&
    left.webAudio?.featureEnabled === right.webAudio?.featureEnabled &&
    left.webAudio?.mode === right.webAudio?.mode &&
    left.webAudio?.listenerCount === right.webAudio?.listenerCount &&
    left.webAudio?.streamUrl === right.webAudio?.streamUrl &&
    left.webAudio?.encoderAvailable === right.webAudio?.encoderAvailable &&
    left.webAudio?.decoupledDefault === right.webAudio?.decoupledDefault &&
    left.playbackSettings.crossfadeEnabled ===
      right.playbackSettings.crossfadeEnabled &&
    left.playbackSettings.crossfadeDurationSeconds ===
      right.playbackSettings.crossfadeDurationSeconds &&
    left.playbackSettings.volumeNormalizationEnabled ===
      right.playbackSettings.volumeNormalizationEnabled &&
    areTracksEqual(left.currentTrack, right.currentTrack) &&
    areTracksEqual(left.lastPlayedTrack, right.lastPlayedTrack) &&
    areQueuesEqual(left.queue, right.queue)
  );
}
