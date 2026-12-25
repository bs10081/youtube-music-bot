import type { PlaybackOutputMode, WebAudioStatus } from "../types/index.ts";
import { getAppCacheStore } from "./app-db.ts";
import { log } from "../utils/logger.ts";

const MODE_CACHE_KEY = "global";
const MODE_CACHE_TTL_MS = 365 * 24 * 60 * 60 * 1000;

function parseBoolEnv(raw: string | undefined): boolean {
  if (!raw) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === "true" || normalized === "1" || normalized === "yes";
}

export function isWebStreamFeatureEnabled(): boolean {
  return parseBoolEnv(process.env.WEB_STREAM_ENABLED);
}

/**
 * 預設是否啟用「獨立電台模式」（Apple Music Radio 模式，預設 true）：
 * 網頁收聽的暫停、恢復直播與音量與主機完全脫鉤。
 */
export function isWebDecoupledDefaultEnabled(): boolean {
  const raw = process.env.WEB_DECOUPLED_DEFAULT?.trim().toLowerCase();
  if (!raw) return true;
  return !(raw === "false" || raw === "0" || raw === "no");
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
 * Clock-Synced Direct Web Audio Service (Spotify Jam / Apple SharePlay model).
 *
 * - Zero transcoding, zero PCM mixing, zero FFmpeg dependency.
 * - Host playback in `host` and `both` modes stays 100% native ALSA / CoreAudio.
 * - `web` mode silences host via `mpv --ao=null` while preserving the authoritative room clock.
 * - Browsers / iPhone stream native M4A/MP4 audio via zero-copy HTTP 206 Range proxy (`/api/audio/track/:videoId`)
 *   and stay phase-locked via NTP clock sync + 3-zone elastic playbackRate control.
 */
class WebAudioStreamService {
  private static instance: WebAudioStreamService | undefined;

  private mode: PlaybackOutputMode;
  private activeListeners = new Set<string>();
  private statusCallbacks: Array<(status: WebAudioStatus) => void> = [];

  private constructor() {
    this.mode = this.restoreInitialMode();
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

  onStatusChange(callback: (status: WebAudioStatus) => void): void {
    this.statusCallbacks.push(callback);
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

  /**
   * Host speakers stay silent ONLY in `web` mode (using `mpv --ao=null`).
   * Both `host` and `both` play 100% natively on host speakers with zero overhead.
   */
  isHostMuted(): boolean {
    return this.getMode() === "web";
  }

  isWebListeningAllowed(): boolean {
    return isWebStreamFeatureEnabled() && this.getMode() !== "host";
  }

  getListenerCount(): number {
    return this.activeListeners.size;
  }

  setListenerState(clientId: string, listening: boolean): void {
    const id = clientId.trim();
    if (!id) return;

    const changed = listening
      ? !this.activeListeners.has(id) && (this.activeListeners.add(id), true)
      : this.activeListeners.delete(id);

    if (changed) {
      log.info(
        listening
          ? "Web audio listener joined synced room"
          : "Web audio listener left synced room",
        {
          listeners: this.activeListeners.size,
          mode: this.getMode(),
        },
      );
      this.notifyStatusChange();
    }
  }

  removeListener(clientId: string): void {
    this.setListenerState(clientId, false);
  }

  getStatus(): WebAudioStatus {
    const featureEnabled = isWebStreamFeatureEnabled();
    return {
      featureEnabled,
      mode: featureEnabled ? this.mode : "host",
      listenerCount: this.activeListeners.size,
      streamUrl: "/api/audio/track",
      // Zero-transcode direct Range proxy requires no external encoder; always ready when enabled.
      encoderAvailable: featureEnabled,
      decoupledDefault: isWebDecoupledDefaultEnabled(),
    };
  }

  setMode(nextMode: PlaybackOutputMode): {
    changed: boolean;
    hostAudioTopologyChanged: boolean;
    status: WebAudioStatus;
  } {
    if (!isWebStreamFeatureEnabled()) {
      throw new Error(
        "Web audio streaming is disabled by environment configuration",
      );
    }

    const normalized = normalizePlaybackOutputMode(nextMode);
    const previous = this.mode;
    const prevHostMuted = previous === "web";
    const nextHostMuted = normalized === "web";

    if (previous === normalized) {
      return {
        changed: false,
        hostAudioTopologyChanged: false,
        status: this.getStatus(),
      };
    }

    this.mode = normalized;
    this.persistMode();

    if (normalized === "host") {
      this.activeListeners.clear();
    }

    log.info("Playback output mode updated", {
      previous,
      mode: normalized,
      listeners: this.activeListeners.size,
      hostAudioTopologyChanged: prevHostMuted !== nextHostMuted,
    });

    this.notifyStatusChange();
    return {
      changed: true,
      hostAudioTopologyChanged: prevHostMuted !== nextHostMuted,
      status: this.getStatus(),
    };
  }

  shutdown(): void {
    this.activeListeners.clear();
  }
}

export function getWebAudioStreamService(): WebAudioStreamService {
  return WebAudioStreamService.getInstance();
}

export function __resetWebAudioStreamServiceForTests(): void {
  WebAudioStreamService.resetInstanceForTests();
}
