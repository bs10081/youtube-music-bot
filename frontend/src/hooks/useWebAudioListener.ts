import { useCallback, useEffect, useRef, useState } from "react";
import { getLivePlaybackPosition, usePlayerStore } from "@/stores/playerStore";
import { sendPlaybackSocketMessage } from "@/hooks/useWebSocket";
import { api } from "@/services/api";

export interface WebAudioListenerHandle {
  streamAvailable: boolean;
  isListening: boolean;
  isLocalPaused: boolean;
  isConnecting: boolean;
  localMuted: boolean;
  localVolume: number;
  canAdjustLocalVolume: boolean;
  decoupledMode: boolean;
  allowDecoupledSkipSeek: boolean;
  isRadioOnlyControl: boolean;
  canSkipAndSeek: boolean;
  preCachedTrackId: string | null;
  listenerCount: number;
  mode: "host" | "web" | "both";
  errorMessage: string | null;
  toggleListening: () => Promise<void>;
  stopListening: () => void;
  pauseLocal: () => void;
  resumeLocal: () => Promise<void>;
  toggleLocalPlayPause: () => Promise<void>;
  toggleLocalMute: () => void;
  setLocalVolume: (volume: number) => void;
  setDecoupledMode: (enabled: boolean) => void;
  setAllowDecoupledSkipSeek: (enabled: boolean) => void;
}

export type SyncAdjustment =
  | { kind: "locked"; playbackRate: 1 }
  | { kind: "elastic"; playbackRate: number }
  | { kind: "seek"; seekTo: number };

export interface WebKitFineSnapDecision {
  shouldSnap: boolean;
  seekTo: number;
  driftSec: number;
}

export interface EqualPowerFadeVolumes {
  outgoingVolume: number;
  incomingVolume: number;
  progress: number;
  done: boolean;
}

type DeckSlot = "A" | "B";

const LOCK_THRESHOLD_SEC = 0.1;
const ELASTIC_MAX_DRIFT_SEC = 0.65;
const WEBKIT_HARD_SEEK_DRIFT_SEC = 0.3;
const WEBKIT_FINE_SNAP_FIRST_THRESHOLD_SEC = 0.06;
const WEBKIT_FINE_SNAP_FINAL_THRESHOLD_SEC = 0.08;
const WEBKIT_INITIAL_SEEK_LEAD_SEC = 0.25;
const WEBKIT_WARM_SEEK_DEFAULT_LEAD_SEC = 0.06;
const WEBKIT_WARM_SEEK_MIN_LEAD_SEC = 0;
const WEBKIT_WARM_SEEK_MAX_LEAD_SEC = 0.3;
const SEEK_LEAD_SEC = 0.05;
const SYNC_INTERVAL_MS = 1000;
const CROSSFADE_TICK_MS = 50;
const CLOCK_RECALIBRATE_INTERVAL_MS = 5 * 60 * 1000;
const PRECACHE_SETTLE_DELAY_MS = 1200;
const SILENT_WAV_DATA_URI =
  "data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA";

export const MAX_PRECACHE_BYTES = 25 * 1024 * 1024; // 25 MB safety cap (typical 4-min M4A is ~3.5 MB)

const STORAGE_KEY_DECOUPLED = "sona-web-decoupled";
const STORAGE_KEY_DECOUPLED_SKIP_SEEK = "sona-web-decoupled-skip-seek";
const STORAGE_KEY_LOCAL_VOLUME = "sona-web-local-volume";

function readStoredBool(key: string): boolean | null {
  try {
    const raw = localStorage.getItem(key);
    if (raw === "true") return true;
    if (raw === "false") return false;
    return null;
  } catch {
    return null;
  }
}

export function readStoredVolume(): number {
  try {
    const rawStr = localStorage.getItem(STORAGE_KEY_LOCAL_VOLUME);
    if (rawStr === null || rawStr.trim() === "") {
      return 100;
    }
    const raw = Number(rawStr);
    if (Number.isFinite(raw) && raw >= 0 && raw <= 100) {
      return Math.round(raw);
    }
    return 100;
  } catch {
    return 100;
  }
}

/**
 * Checks whether a track's Content-Length fits within the RAM Blob pre-cache budget.
 */
export function shouldPrecacheTrackByLength(
  contentLengthHeader: string | null,
): boolean {
  if (!contentLengthHeader) return true;
  const parsed = Number.parseInt(contentLengthHeader, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return true;
  return parsed <= MAX_PRECACHE_BYTES;
}

/**
 * iOS (iPhone/iPad/iPod) locks HTMLAudioElement.volume as read-only and enforces
 * single-channel background AVPlayer; desktop browsers (Chrome, macOS Safari, Firefox, Edge)
 * and Android Chrome support native writable dual-deck <audio>.volume crossfade & local volume.
 */
export function canFadeAudioVolume(): boolean {
  if (typeof navigator === "undefined") return true;
  return !/iPhone|iPad|iPod/i.test(navigator.userAgent || "");
}

/**
 * Equal-power cosine/sine crossfade curve — matches Host mpv crossfadeToPreloaded() identically,
 * scaled by the listener's local master gain (0..1) so crossfades never jump above local volume.
 */
export function computeEqualPowerFadeVolumes(
  elapsedMs: number,
  durationMs: number,
  masterGain: number = 1,
): EqualPowerFadeVolumes {
  const safeDuration = Math.max(
    1,
    Number.isFinite(durationMs) ? durationMs : 1,
  );
  const safeElapsed = Math.max(0, Number.isFinite(elapsedMs) ? elapsedMs : 0);
  const safeGain = Math.max(
    0,
    Math.min(1, Number.isFinite(masterGain) ? masterGain : 1),
  );
  const progress = Math.min(1, safeElapsed / safeDuration);
  const rawOut = Math.max(0, Math.min(1, Math.cos((progress * Math.PI) / 2)));
  const rawIn = Math.max(0, Math.min(1, Math.sin((progress * Math.PI) / 2)));
  return {
    outgoingVolume: progress >= 1 ? 0 : rawOut * safeGain,
    incomingVolume: progress >= 1 ? safeGain : rawIn * safeGain,
    progress,
    done: progress >= 1,
  };
}

/**
 * Safari / WebKit (iOS + macOS) uses CoreAudio AVPlayer under <audio>, which flushes and
 * restarts its time-pitch audio graph on every playbackRate change (causing audible dropouts).
 */
export function isWebKitBrowser(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  const isAppleMobile = /iPhone|iPad|iPod/i.test(ua);
  const isSafari =
    /Safari/i.test(ua) &&
    !/Chrome|Chromium|CriOS|Edg|EdgiOS|OPR|FxiOS|Firefox/i.test(ua);
  return isAppleMobile || isSafari;
}

/**
 * Pure 3-zone phase-lock drift controller (Spotify Jam / Sonos / SharePlay model):
 * - Chrome/Firefox:
 *   - |drift| < 100ms: locked at 1.00x
 *   - 100ms <= |drift| <= 650ms: quantized pitch-preserving elastic glide (0.95x - 1.05x)
 *   - |drift| > 650ms: instant HTTP 206 Range seek
 * - Safari / WebKit (iOS + macOS):
 *   - NEVER mutates playbackRate (always 1.00x to prevent CoreAudio AVPlayer audio dropouts)
 *   - Tightens phase lock right after `playing` via warm in-buffer fine-snap, then holds 1.00x
 *   - Steady-state hard-seek guard triggers only if drift exceeds 300ms (e.g. Wi-Fi stall)
 */
export function computeSyncAdjustment(
  audioCurrentTime: number,
  targetPosition: number,
  options?: { webKit?: boolean; seekLeadSec?: number },
): SyncAdjustment {
  if (
    !Number.isFinite(audioCurrentTime) ||
    !Number.isFinite(targetPosition) ||
    targetPosition < 0
  ) {
    return { kind: "locked", playbackRate: 1 };
  }

  const drift = audioCurrentTime - targetPosition;
  const absDrift = Math.abs(drift);
  const lead =
    typeof options?.seekLeadSec === "number" &&
    Number.isFinite(options.seekLeadSec)
      ? options.seekLeadSec
      : SEEK_LEAD_SEC;

  if (options?.webKit) {
    if (absDrift > WEBKIT_HARD_SEEK_DRIFT_SEC) {
      return {
        kind: "seek",
        seekTo: Math.max(0, targetPosition + lead),
      };
    }
    return { kind: "locked", playbackRate: 1 };
  }

  if (absDrift < LOCK_THRESHOLD_SEC) {
    return { kind: "locked", playbackRate: 1 };
  }

  if (absDrift <= ELASTIC_MAX_DRIFT_SEC) {
    const rawRate = 1.0 - drift * 0.25;
    const quantized = Math.round(rawRate * 100) / 100;
    const clampedRate = Math.max(0.95, Math.min(1.05, quantized));
    return { kind: "elastic", playbackRate: clampedRate };
  }

  return {
    kind: "seek",
    seekTo: Math.max(0, targetPosition + lead),
  };
}

/**
 * Safari / WebKit warm post-`playing` one-shot fine-snap decision.
 */
export function computeWebKitFineSnap(
  audioCurrentTime: number,
  targetPosition: number,
  warmSeekLeadSec: number,
  attemptIndex: number,
): WebKitFineSnapDecision {
  if (
    !Number.isFinite(audioCurrentTime) ||
    !Number.isFinite(targetPosition) ||
    targetPosition < 0
  ) {
    return {
      shouldSnap: false,
      seekTo: Math.max(0, targetPosition),
      driftSec: 0,
    };
  }

  const driftSec = audioCurrentTime - targetPosition;
  const threshold =
    attemptIndex === 0
      ? WEBKIT_FINE_SNAP_FIRST_THRESHOLD_SEC
      : WEBKIT_FINE_SNAP_FINAL_THRESHOLD_SEC;

  if (Math.abs(driftSec) <= threshold) {
    return { shouldSnap: false, seekTo: Math.max(0, targetPosition), driftSec };
  }

  const safeLead = Math.max(
    WEBKIT_WARM_SEEK_MIN_LEAD_SEC,
    Math.min(WEBKIT_WARM_SEEK_MAX_LEAD_SEC, warmSeekLeadSec),
  );
  return {
    shouldSnap: true,
    seekTo: Math.max(0, targetPosition + safeLead),
    driftSec,
  };
}

/**
 * Adapts Safari's warm in-buffer seek lead from the measured residual drift after a warm snap.
 */
export function updateAdaptiveSeekLead(
  currentLeadSec: number,
  residualDriftSec: number,
): number {
  if (!Number.isFinite(currentLeadSec) || !Number.isFinite(residualDriftSec)) {
    return WEBKIT_WARM_SEEK_DEFAULT_LEAD_SEC;
  }
  const adjusted = currentLeadSec - residualDriftSec * 0.7;
  return Math.max(
    WEBKIT_WARM_SEEK_MIN_LEAD_SEC,
    Math.min(
      WEBKIT_WARM_SEEK_MAX_LEAD_SEC,
      Math.round(adjusted * 1000) / 1000,
    ),
  );
}

function buildTrackAudioUrl(videoId: string): string {
  return `/api/audio/track/${encodeURIComponent(videoId)}`;
}

function setDeckVolume(el: HTMLAudioElement, volume: number): void {
  try {
    el.volume = Math.max(0, Math.min(1, volume));
  } catch {
    // Ignore read-only volume on iOS
  }
}

function setDeckPlaybackRate(el: HTMLAudioElement, rate: number): void {
  el.playbackRate = rate;
}

function setDeckMuted(el: HTMLAudioElement, muted: boolean): void {
  el.muted = muted;
}

function setDeckCurrentTime(el: HTMLAudioElement, timeSec: number): boolean {
  try {
    el.currentTime = timeSec;
    return true;
  } catch {
    return false;
  }
}

function loadDeckSource(el: HTMLAudioElement, url: string): void {
  el.src = url;
  el.load();
}

function pauseAndResetDeck(el: HTMLAudioElement, gain: number): void {
  try {
    el.pause();
    el.playbackRate = 1.0;
    setDeckVolume(el, gain);
    el.removeAttribute("src");
    el.load();
  } catch {
    // Ignore reset errors in non-browser/test environments
  }
}

function unlockDeckInUserGesture(
  el: HTMLAudioElement,
  restoreMuted: boolean,
  restoreGain: number,
): void {
  try {
    el.muted = true;
    el.src = SILENT_WAV_DATA_URI;
    const playPromise = el.play();
    if (playPromise && typeof playPromise.then === "function") {
      void playPromise
        .then(() => {
          // Only clean up if the deck wasn't immediately repurposed for real playback
          if (el.src === SILENT_WAV_DATA_URI) {
            el.pause();
            el.muted = restoreMuted;
            setDeckVolume(el, restoreGain);
            el.removeAttribute("src");
            el.load();
          }
        })
        .catch(() => {
          if (el.src === SILENT_WAV_DATA_URI) {
            el.muted = restoreMuted;
            setDeckVolume(el, restoreGain);
          }
        });
    }
  } catch {
    // Ignore unlock errors in restricted/test environments
  }
}

async function sampleServerClockOnce(): Promise<{
  serverNowAtPerfZeroMs: number;
  rttMs: number;
} | null> {
  try {
    const t0 = performance.now();
    const res = await fetch("/api/audio/clock", {
      credentials: "same-origin",
      cache: "no-store",
    });
    const t1 = performance.now();
    if (!res.ok) return null;
    const payload = (await res.json()) as {
      success?: boolean;
      data?: { serverNowMs?: number };
    };
    const serverNowMs = payload.data?.serverNowMs;
    if (typeof serverNowMs !== "number" || !Number.isFinite(serverNowMs)) {
      return null;
    }
    const rttMs = Math.max(0, t1 - t0);
    const serverNowAtPerfZeroMs = serverNowMs - (t0 + rttMs / 2);
    return { serverNowAtPerfZeroMs, rttMs };
  } catch {
    return null;
  }
}

function oppositeSlot(slot: DeckSlot): DeckSlot {
  return slot === "A" ? "B" : "A";
}

function revokeBlobUrlSafe(url: string | null | undefined): void {
  if (!url || !url.startsWith("blob:")) return;
  try {
    URL.revokeObjectURL(url);
  } catch {
    // Ignore revoke errors
  }
}

export function useWebAudioListener(options?: {
  canControlRoom?: boolean;
}): WebAudioListenerHandle {
  const canControlRoom = options?.canControlRoom ?? true;
  const connectionStatus = usePlayerStore((s) => s.connectionStatus);
  const webAudio = usePlayerStore((s) => s.playbackState.webAudio);
  const currentTrack = usePlayerStore((s) => s.playbackState.currentTrack);
  const isRoomPlaying = usePlayerStore((s) => s.playbackState.isPlaying);
  const isLoadingTrack = usePlayerStore((s) => s.isLoadingTrack);
  const preloadedTrackId = usePlayerStore(
    (s) => s.playbackState.preloadedTrackId,
  );
  const nextQueueTrackId = usePlayerStore(
    (s) => s.playbackState.queue[0]?.videoId ?? null,
  );

  const featureEnabled = Boolean(webAudio?.featureEnabled);
  const mode = webAudio?.mode ?? "host";
  const listenerCount = webAudio?.listenerCount ?? 0;
  const streamAvailable = featureEnabled && mode !== "host";
  const serverDecoupledDefault = webAudio?.decoupledDefault ?? true;
  const canAdjustLocalVolume = canFadeAudioVolume();

  const [isListening, setIsListening] = useState(false);
  const [isLocalPaused, setIsLocalPaused] = useState(false);
  const [isConnecting, setIsConnecting] = useState(false);
  const [localMuted, setLocalMuted] = useState(false);
  const [localVolume, setLocalVolumeState] = useState<number>(readStoredVolume);
  const [preCachedTrackId, setPreCachedTrackId] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [decoupledPref, setDecoupledPref] = useState<boolean | null>(() =>
    readStoredBool(STORAGE_KEY_DECOUPLED),
  );
  const [allowDecoupledSkipSeek, setAllowDecoupledSkipSeekState] =
    useState<boolean>(
      () => readStoredBool(STORAGE_KEY_DECOUPLED_SKIP_SEEK) ?? false,
    );

  const decoupledMode = decoupledPref ?? serverDecoupledDefault;
  const isRadioOnlyControl = isListening && (decoupledMode || !canControlRoom);
  const canSkipAndSeek =
    canControlRoom && (!isRadioOnlyControl || allowDecoupledSkipSeek);

  // Fixed Dual-Deck Pool (deckA / deckB): BOTH unlocked in the initial user gesture!
  const decksRef = useRef<{
    A: HTMLAudioElement | null;
    B: HTMLAudioElement | null;
  }>({ A: null, B: null });
  const activeSlotRef = useRef<DeckSlot>("A");
  const outgoingSlotRef = useRef<DeckSlot | null>(null);
  const standbyLoadedRef = useRef<{
    slot: DeckSlot;
    videoId: string;
    fromBlob: boolean;
  } | null>(null);
  // Track active ObjectURLs per deck + RAM pre-cache so we revoke cleanly with zero leaks
  const deckBlobUrlsRef = useRef<{ A: string | null; B: string | null }>({
    A: null,
    B: null,
  });
  const precacheRef = useRef<{ videoId: string; blobUrl: string } | null>(null);
  const precacheAbortRef = useRef<AbortController | null>(null);

  const crossfadeTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const desiredListeningRef = useRef(false);
  const localPausedRef = useRef(false);
  const localMutedRef = useRef(false);
  const localVolumeRef = useRef(localVolume);
  const loadedTrackIdRef = useRef<string | null>(null);
  const lastSeekAtRef = useRef(0);
  const serverNowAtPerfZeroRef = useRef<number | null>(null);
  const fineLockTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fineLockAttemptsRemainingRef = useRef(0);
  const fineLockAttemptIndexRef = useRef(0);
  const adaptiveWarmSeekLeadRef = useRef(WEBKIT_WARM_SEEK_DEFAULT_LEAD_SEC);
  const pendingAdaptiveLeadRef = useRef<number | null>(null);
  const syncEpochRef = useRef(0);

  const getMasterGain = useCallback((): number => {
    return canFadeAudioVolume()
      ? Math.max(0, Math.min(1, localVolumeRef.current / 100))
      : 1;
  }, []);

  const revokeDeckBlobIfUnused = useCallback((slot: DeckSlot) => {
    const url = deckBlobUrlsRef.current[slot];
    deckBlobUrlsRef.current[slot] = null;
    if (!url) return;
    const other = oppositeSlot(slot);
    if (
      deckBlobUrlsRef.current[other] === url ||
      precacheRef.current?.blobUrl === url
    ) {
      return;
    }
    revokeBlobUrlSafe(url);
  }, []);

  const clearPrecacheRefs = useCallback(() => {
    if (precacheAbortRef.current) {
      precacheAbortRef.current.abort();
      precacheAbortRef.current = null;
    }
    const existing = precacheRef.current;
    precacheRef.current = null;
    if (
      existing &&
      deckBlobUrlsRef.current.A !== existing.blobUrl &&
      deckBlobUrlsRef.current.B !== existing.blobUrl
    ) {
      revokeBlobUrlSafe(existing.blobUrl);
    }
  }, []);

  const computeAuthoritativeTargetPosition = useCallback((): number => {
    const store = usePlayerStore.getState();
    const { playbackState, isLoadingTrack: loading } = store;
    if (loading || !playbackState.currentTrack) {
      return 0;
    }
    if (!playbackState.isPlaying) {
      return Math.max(0, playbackState.position);
    }

    if (
      serverNowAtPerfZeroRef.current !== null &&
      typeof playbackState.syncedAt === "number" &&
      Number.isFinite(playbackState.syncedAt)
    ) {
      const estimatedServerNowMs =
        serverNowAtPerfZeroRef.current + performance.now();
      const elapsedSec = Math.max(
        0,
        (estimatedServerNowMs - playbackState.syncedAt) / 1000,
      );
      const next = playbackState.position + elapsedSec;
      return playbackState.duration > 0
        ? Math.min(playbackState.duration, next)
        : next;
    }

    return getLivePlaybackPosition(store);
  }, []);

  const calibrateClock = useCallback(async () => {
    const samples: Array<{ serverNowAtPerfZeroMs: number; rttMs: number }> = [];
    for (let i = 0; i < 4; i++) {
      const sample = await sampleServerClockOnce();
      if (sample) {
        samples.push(sample);
      }
    }
    if (samples.length === 0) return;
    const candidates = samples.length > 1 ? samples.slice(1) : samples;
    let best = candidates[0]!;
    for (const candidate of candidates) {
      if (candidate.rttMs < best.rttMs) {
        best = candidate;
      }
    }
    serverNowAtPerfZeroRef.current = best.serverNowAtPerfZeroMs;
  }, []);

  const clearFineLockTimer = useCallback(() => {
    if (fineLockTimerRef.current !== null) {
      clearTimeout(fineLockTimerRef.current);
      fineLockTimerRef.current = null;
    }
  }, []);

  const armWebKitFineLock = useCallback(() => {
    if (!isWebKitBrowser()) return;
    clearFineLockTimer();
    fineLockAttemptsRemainingRef.current = 2;
    fineLockAttemptIndexRef.current = 0;
    pendingAdaptiveLeadRef.current = null;
  }, [clearFineLockTimer]);

  const scheduleWebKitFineLockCheck = useCallback(
    (audio: HTMLAudioElement, delayMs: number) => {
      if (!isWebKitBrowser()) return;
      clearFineLockTimer();
      fineLockTimerRef.current = setTimeout(() => {
        fineLockTimerRef.current = null;
        const store = usePlayerStore.getState();
        const activeDeck = decksRef.current[activeSlotRef.current];
        if (
          !desiredListeningRef.current ||
          localPausedRef.current ||
          audio !== activeDeck ||
          !store.playbackState.currentTrack ||
          !store.playbackState.isPlaying ||
          store.isLoadingTrack ||
          audio.paused ||
          audio.seeking ||
          audio.readyState < 3
        ) {
          return;
        }

        const targetPos = computeAuthoritativeTargetPosition();
        const drift = audio.currentTime - targetPos;

        if (pendingAdaptiveLeadRef.current !== null) {
          adaptiveWarmSeekLeadRef.current = updateAdaptiveSeekLead(
            pendingAdaptiveLeadRef.current,
            drift,
          );
          pendingAdaptiveLeadRef.current = null;
        }

        if (fineLockAttemptsRemainingRef.current <= 0) {
          return;
        }

        const decision = computeWebKitFineSnap(
          audio.currentTime,
          targetPos,
          adaptiveWarmSeekLeadRef.current,
          fineLockAttemptIndexRef.current,
        );

        if (!decision.shouldSnap) {
          fineLockAttemptsRemainingRef.current = 0;
          return;
        }

        if (
          Number.isFinite(audio.duration) &&
          decision.seekTo < Math.max(0, audio.duration - 0.5)
        ) {
          const appliedLead = adaptiveWarmSeekLeadRef.current;
          fineLockAttemptsRemainingRef.current -= 1;
          fineLockAttemptIndexRef.current += 1;
          pendingAdaptiveLeadRef.current = appliedLead;
          setDeckPlaybackRate(audio, 1.0);
          if (setDeckCurrentTime(audio, decision.seekTo)) {
            lastSeekAtRef.current = performance.now();
          } else {
            fineLockAttemptsRemainingRef.current = 0;
            pendingAdaptiveLeadRef.current = null;
          }
        }
      }, delayMs);
    },
    [clearFineLockTimer, computeAuthoritativeTargetPosition],
  );

  const stopActiveCrossfade = useCallback(() => {
    if (crossfadeTimerRef.current !== null) {
      clearInterval(crossfadeTimerRef.current);
      crossfadeTimerRef.current = null;
    }
    const outSlot = outgoingSlotRef.current;
    outgoingSlotRef.current = null;
    if (outSlot) {
      const outDeck = decksRef.current[outSlot];
      if (outDeck) {
        pauseAndResetDeck(outDeck, getMasterGain());
      }
      revokeDeckBlobIfUnused(outSlot);
      if (standbyLoadedRef.current?.slot === outSlot) {
        standbyLoadedRef.current = null;
      }
    }
    const activeDeck = decksRef.current[activeSlotRef.current];
    if (activeDeck) {
      setDeckVolume(activeDeck, getMasterGain());
    }
  }, [getMasterGain, revokeDeckBlobIfUnused]);

  const createDeckForSlot = useCallback(
    (slot: DeckSlot): HTMLAudioElement | null => {
      if (typeof Audio === "undefined") return null;

      const audio = new Audio();
      audio.preload = "auto";
      audio.setAttribute("playsinline", "true");
      const audioWithPitch = audio as HTMLAudioElement & {
        preservesPitch?: boolean;
        webkitPreservesPitch?: boolean;
      };
      audioWithPitch.preservesPitch = true;
      audioWithPitch.webkitPreservesPitch = true;

      audio.addEventListener("playing", () => {
        if (
          !desiredListeningRef.current ||
          localPausedRef.current ||
          activeSlotRef.current !== slot
        ) {
          return;
        }
        setIsConnecting(false);
        setErrorMessage(null);
        if (
          isWebKitBrowser() &&
          (fineLockAttemptsRemainingRef.current > 0 ||
            pendingAdaptiveLeadRef.current !== null)
        ) {
          const delayMs = pendingAdaptiveLeadRef.current !== null ? 380 : 320;
          scheduleWebKitFineLockCheck(audio, delayMs);
        }
      });

      audio.addEventListener("seeked", () => {
        if (
          !desiredListeningRef.current ||
          localPausedRef.current ||
          activeSlotRef.current !== slot ||
          audio.paused
        ) {
          return;
        }
        if (isWebKitBrowser() && pendingAdaptiveLeadRef.current !== null) {
          scheduleWebKitFineLockCheck(audio, 380);
        }
      });

      audio.addEventListener("waiting", () => {
        if (
          !desiredListeningRef.current ||
          localPausedRef.current ||
          activeSlotRef.current !== slot
        ) {
          return;
        }
        if (usePlayerStore.getState().playbackState.isPlaying) {
          setIsConnecting(true);
        }
      });

      audio.addEventListener("canplay", () => {
        if (!desiredListeningRef.current || activeSlotRef.current !== slot) {
          return;
        }
        setIsConnecting(false);
      });

      return audio;
    },
    [scheduleWebKitFineLockCheck],
  );

  const ensureDeckPool = useCallback((): {
    A: HTMLAudioElement;
    B: HTMLAudioElement;
  } | null => {
    if (typeof Audio === "undefined") return null;
    if (!decksRef.current.A) {
      decksRef.current.A = createDeckForSlot("A");
    }
    if (!decksRef.current.B) {
      decksRef.current.B = createDeckForSlot("B");
    }
    if (!decksRef.current.A || !decksRef.current.B) {
      return null;
    }
    return { A: decksRef.current.A, B: decksRef.current.B };
  }, [createDeckForSlot]);

  const detachAllDecks = useCallback(() => {
    syncEpochRef.current += 1;
    clearFineLockTimer();
    stopActiveCrossfade();
    clearPrecacheRefs();
    fineLockAttemptsRemainingRef.current = 0;
    pendingAdaptiveLeadRef.current = null;
    loadedTrackIdRef.current = null;
    standbyLoadedRef.current = null;

    for (const slot of ["A", "B"] as const) {
      const deck = decksRef.current[slot];
      if (deck) {
        pauseAndResetDeck(deck, getMasterGain());
      }
      revokeDeckBlobIfUnused(slot);
    }
  }, [
    clearFineLockTimer,
    clearPrecacheRefs,
    getMasterGain,
    revokeDeckBlobIfUnused,
    stopActiveCrossfade,
  ]);

  const runPlayConfirmedCrossfade = useCallback(
    (
      outSlot: DeckSlot,
      inSlot: DeckSlot,
      outgoing: HTMLAudioElement,
      incoming: HTMLAudioElement,
      durationMs: number,
      startedAtServerMs?: number,
    ) => {
      if (crossfadeTimerRef.current !== null) {
        clearInterval(crossfadeTimerRef.current);
        crossfadeTimerRef.current = null;
      }
      outgoingSlotRef.current = outSlot;

      let initialElapsedMs = 0;
      if (
        typeof startedAtServerMs === "number" &&
        Number.isFinite(startedAtServerMs) &&
        serverNowAtPerfZeroRef.current !== null
      ) {
        const estimatedServerNowMs =
          serverNowAtPerfZeroRef.current + performance.now();
        initialElapsedMs = Math.max(
          0,
          Math.min(durationMs * 0.4, estimatedServerNowMs - startedAtServerMs),
        );
      }

      const localOriginMs = performance.now() - initialElapsedMs;

      const applyTick = () => {
        if (
          outgoingSlotRef.current !== outSlot ||
          activeSlotRef.current !== inSlot ||
          localPausedRef.current
        ) {
          return;
        }
        const elapsedMs = performance.now() - localOriginMs;
        const fade = computeEqualPowerFadeVolumes(
          elapsedMs,
          durationMs,
          getMasterGain(),
        );
        setDeckVolume(outgoing, fade.outgoingVolume);
        setDeckVolume(incoming, fade.incomingVolume);
        if (fade.done) {
          stopActiveCrossfade();
        }
      };

      applyTick();
      crossfadeTimerRef.current = setInterval(applyTick, CROSSFADE_TICK_MS);
    },
    [getMasterGain, stopActiveCrossfade],
  );

  const syncAudioToTrackAndRoom = useCallback(
    async (
      videoId: string | null,
      shouldPlay: boolean,
      forceSeek: boolean = false,
    ) => {
      const pool = ensureDeckPool();
      if (!pool) return;

      const epoch = ++syncEpochRef.current;
      const currentSlot = activeSlotRef.current;
      const currentDeck = pool[currentSlot];

      if (!videoId) {
        stopActiveCrossfade();
        currentDeck.pause();
        loadedTrackIdRef.current = null;
        setIsConnecting(false);
        return;
      }

      if (localPausedRef.current) {
        stopActiveCrossfade();
        currentDeck.pause();
        setIsConnecting(false);
        return;
      }

      const store = usePlayerStore.getState();
      const targetPos = computeAuthoritativeTargetPosition();
      const prevTrackId = loadedTrackIdRef.current;
      const trackChanged = prevTrackId !== videoId;
      const webKit = isWebKitBrowser();
      const initialLead = webKit ? WEBKIT_INITIAL_SEEK_LEAD_SEC : SEEK_LEAD_SEC;
      const warmLead = webKit ? adaptiveWarmSeekLeadRef.current : SEEK_LEAD_SEC;
      const supportsFade = canFadeAudioVolume();
      const masterGain = getMasterGain();

      let activeSlot: DeckSlot = currentSlot;
      let activeDeck: HTMLAudioElement = currentDeck;
      let crossfadePlan: {
        outSlot: DeckSlot;
        inSlot: DeckSlot;
        outgoing: HTMLAudioElement;
        durationMs: number;
        startedAt?: number;
      } | null = null;

      if (trackChanged) {
        const serverCrossfade = store.playbackState.activeCrossfade;
        const settings = store.playbackState.playbackSettings;
        const matchesServerCrossfade = Boolean(
          serverCrossfade &&
            prevTrackId &&
            serverCrossfade.fromTrackId === prevTrackId &&
            serverCrossfade.toTrackId === videoId &&
            serverCrossfade.durationMs >= 500,
        );
        const matchesNaturalEofFallback = Boolean(
          !serverCrossfade &&
            settings.crossfadeEnabled &&
            prevTrackId &&
            !currentDeck.paused &&
            Number.isFinite(currentDeck.duration) &&
            currentDeck.duration > settings.crossfadeDurationSeconds &&
            currentDeck.duration - currentDeck.currentTime <=
              settings.crossfadeDurationSeconds + 2.5,
        );

        const shouldCrossfade =
          supportsFade &&
          shouldPlay &&
          Boolean(prevTrackId) &&
          !currentDeck.paused &&
          (matchesServerCrossfade || matchesNaturalEofFallback);

        const standbySlot = oppositeSlot(currentSlot);
        const standbyAlreadyLoaded =
          standbyLoadedRef.current?.slot === standbySlot &&
          standbyLoadedRef.current.videoId === videoId;
        const cachedBlobUrl =
          precacheRef.current?.videoId === videoId
            ? precacheRef.current.blobUrl
            : null;

        if (shouldCrossfade) {
          // Stop any stale older crossfade without disturbing currentDeck (the outgoing track)
          if (crossfadeTimerRef.current !== null) {
            clearInterval(crossfadeTimerRef.current);
            crossfadeTimerRef.current = null;
          }
          if (outgoingSlotRef.current && outgoingSlotRef.current !== currentSlot) {
            const staleSlot = outgoingSlotRef.current;
            pauseAndResetDeck(pool[staleSlot], masterGain);
            revokeDeckBlobIfUnused(staleSlot);
            outgoingSlotRef.current = null;
          }

          activeSlot = standbySlot;
          activeDeck = pool[standbySlot];
          activeSlotRef.current = standbySlot;
          crossfadePlan = {
            outSlot: currentSlot,
            inSlot: standbySlot,
            outgoing: currentDeck,
            durationMs: matchesServerCrossfade
              ? serverCrossfade!.durationMs
              : settings.crossfadeDurationSeconds * 1000,
            startedAt: matchesServerCrossfade
              ? serverCrossfade!.startedAt
              : undefined,
          };

          // Incoming starts silent; outgoing stays at FULL volume until incoming.play() actually starts!
          setDeckVolume(activeDeck, 0);
        } else {
          stopActiveCrossfade();
          if (standbyAlreadyLoaded && supportsFade) {
            // Instant swap to pre-loaded RAM Blob standby deck (0ms network wait!)
            pauseAndResetDeck(currentDeck, masterGain);
            revokeDeckBlobIfUnused(currentSlot);
            activeSlot = standbySlot;
            activeDeck = pool[standbySlot];
            activeSlotRef.current = standbySlot;
          }
        }

        const isUsingPreloadedStandby =
          activeSlot === standbySlot && standbyAlreadyLoaded;
        if (isUsingPreloadedStandby) {
          standbyLoadedRef.current = null;
        }

        loadedTrackIdRef.current = videoId;
        setDeckPlaybackRate(activeDeck, 1.0);
        if (!crossfadePlan) {
          setDeckVolume(activeDeck, masterGain);
        }
        if (shouldPlay) {
          armWebKitFineLock();
        }

        if (!isUsingPreloadedStandby) {
          revokeDeckBlobIfUnused(activeSlot);
          const sourceUrl = cachedBlobUrl ?? buildTrackAudioUrl(videoId);
          deckBlobUrlsRef.current[activeSlot] = cachedBlobUrl;
          setIsConnecting(!cachedBlobUrl && shouldPlay);
          loadDeckSource(activeDeck, sourceUrl);

          const deckForSeek = activeDeck;
          const slotForSeek = activeSlot;
          const seekOnceMetadataReady = () => {
            if (
              loadedTrackIdRef.current !== videoId ||
              activeSlotRef.current !== slotForSeek
            ) {
              return;
            }
            const pos = computeAuthoritativeTargetPosition();
            const seekTarget = pos + (cachedBlobUrl ? warmLead : initialLead);
            if (
              seekTarget > 0.15 &&
              Number.isFinite(deckForSeek.duration) &&
              seekTarget < deckForSeek.duration - 0.5 &&
              setDeckCurrentTime(deckForSeek, seekTarget)
            ) {
              lastSeekAtRef.current = performance.now();
            }
          };

          activeDeck.addEventListener("loadedmetadata", seekOnceMetadataReady, {
            once: true,
          });
        } else {
          setIsConnecting(false);
          if (activeDeck.readyState >= 1) {
            const seekTarget = targetPos + warmLead;
            if (
              seekTarget > 0.15 &&
              Number.isFinite(activeDeck.duration) &&
              seekTarget < activeDeck.duration - 0.5 &&
              setDeckCurrentTime(activeDeck, seekTarget)
            ) {
              lastSeekAtRef.current = performance.now();
            }
          }
        }
      } else if (forceSeek && activeDeck.readyState >= 1) {
        if (shouldPlay) {
          armWebKitFineLock();
        }
        if (
          Math.abs(activeDeck.currentTime - targetPos) > 0.12 &&
          setDeckCurrentTime(activeDeck, Math.max(0, targetPos + warmLead))
        ) {
          lastSeekAtRef.current = performance.now();
        }
      }

      setDeckMuted(activeDeck, localMutedRef.current);
      if (crossfadePlan) {
        setDeckMuted(crossfadePlan.outgoing, localMutedRef.current);
      }

      if (shouldPlay) {
        try {
          await activeDeck.play();
          // Only abort/pause if listening was stopped, locally paused, or another track/deck took over.
          // NEVER pause the active deck when a redundant sync call for the SAME track bumped syncEpochRef!
          if (
            !desiredListeningRef.current ||
            localPausedRef.current ||
            activeSlotRef.current !== activeSlot ||
            loadedTrackIdRef.current !== videoId
          ) {
            if (activeSlotRef.current !== activeSlot || !desiredListeningRef.current || localPausedRef.current) {
              activeDeck.pause();
            }
            return;
          }
          if (syncEpochRef.current !== epoch) {
            return;
          }
          setIsConnecting(false);
          setErrorMessage(null);

          // PLAY-CONFIRMED CROSSFADE: Start fading outgoing down ONLY after incoming is genuinely playing!
          if (crossfadePlan) {
            const plan = crossfadePlan;
            const startFade = () => {
              if (
                syncEpochRef.current !== epoch ||
                localPausedRef.current ||
                activeSlotRef.current !== plan.inSlot
              ) {
                return;
              }
              runPlayConfirmedCrossfade(
                plan.outSlot,
                plan.inSlot,
                plan.outgoing,
                activeDeck,
                plan.durationMs,
                plan.startedAt,
              );
            };

            if (activeDeck.readyState >= 3) {
              startFade();
            } else {
              let started = false;
              const onceReady = () => {
                if (started) return;
                started = true;
                startFade();
              };
              activeDeck.addEventListener("playing", onceReady, { once: true });
              setTimeout(onceReady, 1500);
            }
          }
        } catch (err) {
          if (crossfadePlan) {
            pauseAndResetDeck(crossfadePlan.outgoing, masterGain);
            revokeDeckBlobIfUnused(crossfadePlan.outSlot);
            outgoingSlotRef.current = null;
            setDeckVolume(activeDeck, masterGain);
          }
          setIsConnecting(false);
          setErrorMessage(
            err instanceof Error ? err.message : "無法啟動網頁音訊播放",
          );
        }
      } else {
        clearFineLockTimer();
        stopActiveCrossfade();
        fineLockAttemptsRemainingRef.current = 0;
        pendingAdaptiveLeadRef.current = null;
        activeDeck.pause();
        setDeckPlaybackRate(activeDeck, 1.0);
        setIsConnecting(false);
      }
    },
    [
      armWebKitFineLock,
      clearFineLockTimer,
      computeAuthoritativeTargetPosition,
      ensureDeckPool,
      getMasterGain,
      revokeDeckBlobIfUnused,
      runPlayConfirmedCrossfade,
      stopActiveCrossfade,
    ],
  );

  const stopListening = useCallback(() => {
    desiredListeningRef.current = false;
    localPausedRef.current = false;
    detachAllDecks();
    sendPlaybackSocketMessage({ type: "web_listener", listening: false });
    setIsListening(false);
    setIsLocalPaused(false);
    setIsConnecting(false);
    setPreCachedTrackId(null);
    setErrorMessage(null);
  }, [detachAllDecks]);

  const startListening = useCallback(async () => {
    if (!streamAvailable) {
      setErrorMessage("目前未開啟網頁同步收聽模式");
      return;
    }
    const pool = ensureDeckPool();
    if (!pool) {
      setErrorMessage("此瀏覽器不支援音訊播放");
      return;
    }

    desiredListeningRef.current = true;
    localPausedRef.current = false;
    setIsListening(true);
    setIsLocalPaused(false);
    setErrorMessage(null);
    sendPlaybackSocketMessage({ type: "web_listener", listening: true });

    // Kick off NTP clock calibration in parallel (never blocks iOS user-gesture audio.play()!)
    void calibrateClock();

    const store = usePlayerStore.getState();
    const activeVideoId = store.playbackState.currentTrack?.videoId ?? null;
    const shouldPlay =
      Boolean(activeVideoId) &&
      store.playbackState.isPlaying &&
      !store.isLoadingTrack;

    const currentSlot = activeSlotRef.current;
    const standbySlot = oppositeSlot(currentSlot);
    const gain = getMasterGain();

    // CRITICAL: Unlock the standby deck INSIDE this exact user click gesture so future
    // crossfades on Safari & Chrome NEVER hit NotAllowedError!
    unlockDeckInUserGesture(pool[standbySlot], localMutedRef.current, gain);

    if (activeVideoId) {
      await syncAudioToTrackAndRoom(activeVideoId, shouldPlay, true);
    } else {
      unlockDeckInUserGesture(pool[currentSlot], localMutedRef.current, gain);
      setIsConnecting(false);
    }
  }, [
    calibrateClock,
    ensureDeckPool,
    getMasterGain,
    streamAvailable,
    syncAudioToTrackAndRoom,
  ]);

  const pauseLocal = useCallback(() => {
    if (!desiredListeningRef.current) return;
    localPausedRef.current = true;
    setIsLocalPaused(true);
    setIsConnecting(false);
    clearFineLockTimer();
    stopActiveCrossfade();
    fineLockAttemptsRemainingRef.current = 0;
    pendingAdaptiveLeadRef.current = null;
    const activeDeck = decksRef.current[activeSlotRef.current];
    if (activeDeck) {
      activeDeck.pause();
      setDeckPlaybackRate(activeDeck, 1.0);
    }
    sendPlaybackSocketMessage({ type: "web_listener", listening: false });
  }, [clearFineLockTimer, stopActiveCrossfade]);

  const resumeLocal = useCallback(async () => {
    if (!desiredListeningRef.current) {
      await startListening();
      return;
    }
    localPausedRef.current = false;
    setIsLocalPaused(false);
    setErrorMessage(null);
    sendPlaybackSocketMessage({ type: "web_listener", listening: true });

    const store = usePlayerStore.getState();
    const activeVideoId = store.playbackState.currentTrack?.videoId ?? null;
    const shouldPlay =
      Boolean(activeVideoId) &&
      store.playbackState.isPlaying &&
      !store.isLoadingTrack;

    await syncAudioToTrackAndRoom(activeVideoId, shouldPlay, true);
  }, [startListening, syncAudioToTrackAndRoom]);

  const toggleLocalPlayPause = useCallback(async () => {
    if (!desiredListeningRef.current) {
      await startListening();
      return;
    }
    if (localPausedRef.current) {
      await resumeLocal();
    } else {
      pauseLocal();
    }
  }, [pauseLocal, resumeLocal, startListening]);

  const toggleListening = useCallback(async () => {
    if (desiredListeningRef.current || isListening) {
      stopListening();
      return;
    }
    await startListening();
  }, [isListening, startListening, stopListening]);

  const toggleLocalMute = useCallback(() => {
    setLocalMuted((prev) => {
      const next = !prev;
      localMutedRef.current = next;
      if (decksRef.current.A) setDeckMuted(decksRef.current.A, next);
      if (decksRef.current.B) setDeckMuted(decksRef.current.B, next);
      return next;
    });
  }, []);

  const setLocalVolume = useCallback((volume: number) => {
    const clamped = Math.max(0, Math.min(100, Math.round(volume)));
    localVolumeRef.current = clamped;
    setLocalVolumeState(clamped);
    try {
      localStorage.setItem(STORAGE_KEY_LOCAL_VOLUME, String(clamped));
    } catch {
      // Ignore storage errors
    }
    // If not currently mid-crossfade, apply immediately to active deck (crossfade tick reads ref directly)
    if (crossfadeTimerRef.current === null && canFadeAudioVolume()) {
      const activeDeck = decksRef.current[activeSlotRef.current];
      if (activeDeck) {
        setDeckVolume(activeDeck, clamped / 100);
      }
    }
  }, []);

  const setDecoupledMode = useCallback((enabled: boolean) => {
    setDecoupledPref(enabled);
    try {
      localStorage.setItem(STORAGE_KEY_DECOUPLED, String(enabled));
    } catch {
      // Ignore storage errors
    }
  }, []);

  const setAllowDecoupledSkipSeek = useCallback((enabled: boolean) => {
    setAllowDecoupledSkipSeekState(enabled);
    try {
      localStorage.setItem(STORAGE_KEY_DECOUPLED_SKIP_SEEK, String(enabled));
    } catch {
      // Ignore storage errors
    }
  }, []);

  // Proactively pre-calibrate NTP clock as soon as WS connects & web streaming is available
  useEffect(() => {
    if (connectionStatus === "connected" && streamAvailable) {
      void calibrateClock();
    }
  }, [connectionStatus, streamAvailable, calibrateClock]);

  // Re-announce active listener presence whenever WebSocket reconnects while actively listening
  useEffect(() => {
    if (connectionStatus === "connected" && isListening && !isLocalPaused) {
      sendPlaybackSocketMessage({ type: "web_listener", listening: true });
    }
  }, [connectionStatus, isListening, isLocalPaused]);

  // Periodic NTP clock recalibration while listening
  useEffect(() => {
    if (!isListening || isLocalPaused) return;
    const timer = setInterval(() => {
      void calibrateClock();
    }, CLOCK_RECALIBRATE_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [isListening, isLocalPaused, calibrateClock]);

  // React to track changes & play/pause state transitions when NOT locally paused
  useEffect(() => {
    if (!isListening || !desiredListeningRef.current || isLocalPaused) return;
    const videoId = currentTrack?.videoId ?? null;
    const shouldPlay = Boolean(videoId) && isRoomPlaying && !isLoadingTrack;
    // Skip redundant sync if startListening/resumeLocal already initiated playback for this exact track
    const activeDeck = decksRef.current[activeSlotRef.current];
    if (
      videoId &&
      shouldPlay &&
      loadedTrackIdRef.current === videoId &&
      activeDeck &&
      !activeDeck.paused
    ) {
      return;
    }
    const timer = window.setTimeout(() => {
      void syncAudioToTrackAndRoom(videoId, shouldPlay, shouldPlay);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [
    isListening,
    isLocalPaused,
    currentTrack?.videoId,
    isRoomPlaying,
    isLoadingTrack,
    syncAudioToTrackAndRoom,
  ]);

  // True Next-Track Full-Audio RAM Blob Pre-Cache:
  // Downloads the upcoming track (~3-4 MB M4A, hard-capped at 25 MB) into local RAM Blob
  // so dual-deck crossfade (Desktop/Android) & gapless switch (iOS) fire with 0ms network stall!
  const nextCandidateId = preloadedTrackId || nextQueueTrackId || null;

  useEffect(() => {
    if (
      !isListening ||
      isLocalPaused ||
      !isRoomPlaying ||
      isLoadingTrack ||
      !nextCandidateId ||
      nextCandidateId === currentTrack?.videoId
    ) {
      return;
    }

    const loadBlobIntoStandbyDeck = (videoId: string, blobUrl: string) => {
      if (!canFadeAudioVolume()) return;
      const pool = decksRef.current;
      const standbySlot = oppositeSlot(activeSlotRef.current);
      // Do not overwrite standby while it is still finishing a fade-out!
      if (outgoingSlotRef.current === standbySlot) return;
      const standbyDeck = pool[standbySlot];
      if (!standbyDeck) return;
      if (
        standbyLoadedRef.current?.slot === standbySlot &&
        standbyLoadedRef.current.videoId === videoId
      ) {
        return;
      }

      revokeDeckBlobIfUnused(standbySlot);
      deckBlobUrlsRef.current[standbySlot] = blobUrl;
      setDeckMuted(standbyDeck, localMutedRef.current);
      setDeckPlaybackRate(standbyDeck, 1.0);
      setDeckVolume(standbyDeck, getMasterGain());
      loadDeckSource(standbyDeck, blobUrl);
      standbyLoadedRef.current = {
        slot: standbySlot,
        videoId,
        fromBlob: true,
      };
    };

    if (precacheRef.current?.videoId === nextCandidateId) {
      loadBlobIntoStandbyDeck(nextCandidateId, precacheRef.current.blobUrl);
      return;
    }

    const controller = new AbortController();
    precacheAbortRef.current = controller;

    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const res = await fetch(buildTrackAudioUrl(nextCandidateId), {
            credentials: "same-origin",
            signal: controller.signal,
          });
          if (!res.ok) {
            await res.body?.cancel().catch(() => {});
            return;
          }
          if (!shouldPrecacheTrackByLength(res.headers.get("content-length"))) {
            await res.body?.cancel().catch(() => {});
            return;
          }
          const blob = await res.blob();
          if (
            controller.signal.aborted ||
            blob.size <= 0 ||
            blob.size > MAX_PRECACHE_BYTES
          ) {
            return;
          }

          const blobUrl = URL.createObjectURL(blob);
          const previous = precacheRef.current;
          precacheRef.current = { videoId: nextCandidateId, blobUrl };
          setPreCachedTrackId(nextCandidateId);

          if (
            previous &&
            previous.blobUrl !== blobUrl &&
            deckBlobUrlsRef.current.A !== previous.blobUrl &&
            deckBlobUrlsRef.current.B !== previous.blobUrl
          ) {
            revokeBlobUrlSafe(previous.blobUrl);
          }

          loadBlobIntoStandbyDeck(nextCandidateId, blobUrl);
        } catch {
          // Aborted or network error — will cleanly fall back to live HTTP 206 streaming
        }
      })();
    }, PRECACHE_SETTLE_DELAY_MS);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
      if (precacheAbortRef.current === controller) {
        precacheAbortRef.current = null;
      }
    };
  }, [
    isListening,
    isLocalPaused,
    isRoomPlaying,
    isLoadingTrack,
    nextCandidateId,
    currentTrack?.videoId,
    getMasterGain,
    revokeDeckBlobIfUnused,
  ]);

  // Phase-Lock Drift Controller (1s cadence; WebKit-safe zero-playbackRate-churn on iOS/macOS Safari)
  useEffect(() => {
    if (!isListening || isLocalPaused) return;
    const webKit = isWebKitBrowser();
    const seekCooldownMs = webKit ? 6000 : 2000;

    const timer = setInterval(() => {
      const audio = decksRef.current[activeSlotRef.current];
      const store = usePlayerStore.getState();
      if (
        !audio ||
        !desiredListeningRef.current ||
        localPausedRef.current ||
        !store.playbackState.currentTrack ||
        !store.playbackState.isPlaying ||
        store.isLoadingTrack ||
        audio.paused ||
        audio.seeking ||
        audio.readyState < 3
      ) {
        return;
      }

      const targetPos = computeAuthoritativeTargetPosition();
      const adj = computeSyncAdjustment(audio.currentTime, targetPos, {
        webKit,
        seekLeadSec: webKit ? adaptiveWarmSeekLeadRef.current : SEEK_LEAD_SEC,
      });

      if (adj.kind === "locked") {
        if (audio.playbackRate !== 1.0) {
          setDeckPlaybackRate(audio, 1.0);
        }
      } else if (adj.kind === "elastic") {
        if (Math.abs(audio.playbackRate - adj.playbackRate) >= 0.01) {
          setDeckPlaybackRate(audio, adj.playbackRate);
        }
      } else if (adj.kind === "seek") {
        const now = performance.now();
        if (now - lastSeekAtRef.current < seekCooldownMs) {
          return;
        }
        if (
          Number.isFinite(audio.duration) &&
          adj.seekTo < Math.max(0, audio.duration - 0.5)
        ) {
          if (audio.playbackRate !== 1.0) {
            setDeckPlaybackRate(audio, 1.0);
          }
          if (webKit) {
            pendingAdaptiveLeadRef.current = adaptiveWarmSeekLeadRef.current;
          }
          if (setDeckCurrentTime(audio, adj.seekTo)) {
            lastSeekAtRef.current = now;
          }
        }
      }
    }, SYNC_INTERVAL_MS);

    return () => clearInterval(timer);
  }, [isListening, isLocalPaused, computeAuthoritativeTargetPosition]);

  // Automatically stop listening if server switches back to host-only mode
  useEffect(() => {
    if (!streamAvailable && desiredListeningRef.current) {
      desiredListeningRef.current = false;
      localPausedRef.current = false;
      detachAllDecks();
      sendPlaybackSocketMessage({ type: "web_listener", listening: false });
      const timer = setTimeout(() => {
        setIsListening(false);
        setIsLocalPaused(false);
        setIsConnecting(false);
        setPreCachedTrackId(null);
      }, 0);
      return () => clearTimeout(timer);
    }
  }, [streamAvailable, detachAllDecks]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      if (desiredListeningRef.current && !localPausedRef.current) {
        sendPlaybackSocketMessage({ type: "web_listener", listening: false });
      }
      desiredListeningRef.current = false;
      localPausedRef.current = false;
      detachAllDecks();
    };
  }, [detachAllDecks]);

  // Native iOS / Desktop Lock-Screen MediaSession (respects Apple Music Radio decoupled mode!)
  useEffect(() => {
    if (
      typeof navigator === "undefined" ||
      !("mediaSession" in navigator) ||
      !navigator.mediaSession
    ) {
      return;
    }

    if (!isListening) {
      navigator.mediaSession.playbackState = "none";
      return;
    }

    const locallyPlaying = isRoomPlaying && !isLocalPaused;
    navigator.mediaSession.playbackState = locallyPlaying
      ? "playing"
      : "paused";

    if (currentTrack && typeof MediaMetadata !== "undefined") {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: currentTrack.title,
        artist: currentTrack.artist,
        album: currentTrack.album?.name || "SONA Sound Room",
        artwork: currentTrack.thumbnail
          ? [
              {
                src: currentTrack.thumbnail,
                sizes: "512x512",
                type: "image/jpeg",
              },
            ]
          : [],
      });

      const store = usePlayerStore.getState();
      const dur = store.playbackState.duration || currentTrack.duration;
      const pos = computeAuthoritativeTargetPosition();
      if (
        typeof navigator.mediaSession.setPositionState === "function" &&
        Number.isFinite(dur) &&
        dur > 0
      ) {
        try {
          navigator.mediaSession.setPositionState({
            duration: dur,
            playbackRate: locallyPlaying ? 1 : 0,
            position: Math.max(0, Math.min(dur, pos)),
          });
        } catch {
          // Ignore MediaSession position errors
        }
      }
    }

    try {
      navigator.mediaSession.setActionHandler("play", () => {
        if (isRadioOnlyControl) {
          void resumeLocal();
        } else if (canControlRoom) {
          void api.play();
        } else {
          void resumeLocal();
        }
      });
      navigator.mediaSession.setActionHandler("pause", () => {
        if (isRadioOnlyControl) {
          pauseLocal();
        } else if (canControlRoom) {
          void api.pause();
        } else {
          pauseLocal();
        }
      });
      navigator.mediaSession.setActionHandler(
        "nexttrack",
        canSkipAndSeek
          ? () => {
              void api.skip();
            }
          : null,
      );
      navigator.mediaSession.setActionHandler(
        "seekto",
        canSkipAndSeek
          ? (details) => {
              if (typeof details.seekTime === "number") {
                void api.seek(details.seekTime);
              }
            }
          : null,
      );
    } catch {
      // Some browsers restrict specific MediaSession actions
    }
  }, [
    canControlRoom,
    canSkipAndSeek,
    computeAuthoritativeTargetPosition,
    currentTrack,
    isListening,
    isLocalPaused,
    isRadioOnlyControl,
    isRoomPlaying,
    pauseLocal,
    resumeLocal,
  ]);

  return {
    streamAvailable,
    isListening,
    isLocalPaused,
    isConnecting,
    localMuted,
    localVolume,
    canAdjustLocalVolume,
    decoupledMode,
    allowDecoupledSkipSeek,
    isRadioOnlyControl,
    canSkipAndSeek,
    preCachedTrackId,
    listenerCount,
    mode,
    errorMessage,
    toggleListening,
    stopListening,
    pauseLocal,
    resumeLocal,
    toggleLocalPlayPause,
    toggleLocalMute,
    setLocalVolume,
    setDecoupledMode,
    setAllowDecoupledSkipSeek,
  };
}
