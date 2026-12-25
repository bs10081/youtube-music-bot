import { useCallback, useEffect, useRef, useState } from "react";
import { getLivePlaybackPosition, usePlayerStore } from "@/stores/playerStore";
import { sendPlaybackSocketMessage } from "@/hooks/useWebSocket";
import { api } from "@/services/api";

export interface WebAudioListenerHandle {
  streamAvailable: boolean;
  isListening: boolean;
  isConnecting: boolean;
  localMuted: boolean;
  listenerCount: number;
  mode: "host" | "web" | "both";
  errorMessage: string | null;
  toggleListening: () => Promise<void>;
  stopListening: () => void;
  toggleLocalMute: () => void;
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

/**
 * iOS (iPhone/iPad/iPod) locks HTMLAudioElement.volume as read-only and enforces
 * single-channel background AVPlayer; desktop browsers (Chrome, macOS Safari, Firefox, Edge)
 * and Android Chrome support native writable dual-deck <audio>.volume crossfade.
 */
export function canFadeAudioVolume(): boolean {
  if (typeof navigator === "undefined") return true;
  return !/iPhone|iPad|iPod/i.test(navigator.userAgent || "");
}

/**
 * Equal-power cosine/sine crossfade curve — matches Host mpv crossfadeToPreloaded() identically.
 */
export function computeEqualPowerFadeVolumes(
  elapsedMs: number,
  durationMs: number,
): EqualPowerFadeVolumes {
  const safeDuration = Math.max(1, Number.isFinite(durationMs) ? durationMs : 1);
  const safeElapsed = Math.max(0, Number.isFinite(elapsedMs) ? elapsedMs : 0);
  const progress = Math.min(1, safeElapsed / safeDuration);
  const outgoingVolume = Math.max(
    0,
    Math.min(1, Math.cos((progress * Math.PI) / 2)),
  );
  const incomingVolume = Math.max(
    0,
    Math.min(1, Math.sin((progress * Math.PI) / 2)),
  );
  return {
    outgoingVolume: progress >= 1 ? 0 : outgoingVolume,
    incomingVolume: progress >= 1 ? 1 : incomingVolume,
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
    typeof options?.seekLeadSec === "number" && Number.isFinite(options.seekLeadSec)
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
    // Quantize to 0.01 steps to avoid unnecessary audio-graph churn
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
 * Safari / WebKit warm post-`playing` one-shot fine-snap decision:
 * Once AVPlayer has buffered audio around targetPosition and CoreAudio is warm,
 * a single in-buffer seek eliminates the 350-800ms cold-start / seek pipeline lag
 * down to <60ms without ever mutating playbackRate.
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
    return { shouldSnap: false, seekTo: Math.max(0, targetPosition), driftSec: 0 };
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
 * If Safari landed behind (residualDrift < 0), increase lead; if ahead (residualDrift > 0), decrease lead.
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
    Math.min(WEBKIT_WARM_SEEK_MAX_LEAD_SEC, Math.round(adjusted * 1000) / 1000),
  );
}

function buildTrackAudioUrl(videoId: string): string {
  return `/api/audio/track/${encodeURIComponent(videoId)}`;
}

function setElementVolumeSafe(el: HTMLAudioElement, volume: number): void {
  try {
    el.volume = volume;
  } catch {
    // Ignore read-only volume on iOS
  }
}

function setElementPlaybackRateSafe(el: HTMLAudioElement, rate: number): void {
  el.playbackRate = rate;
}

function setElementMutedSafe(el: HTMLAudioElement, muted: boolean): void {
  el.muted = muted;
}

function setElementCurrentTimeSafe(el: HTMLAudioElement, timeSec: number): boolean {
  try {
    el.currentTime = timeSec;
    return true;
  } catch {
    return false;
  }
}

function loadAudioDeckSource(el: HTMLAudioElement, url: string): void {
  el.src = url;
  el.load();
}

function loadStandbyAudioDeck(
  el: HTMLAudioElement,
  url: string,
  muted: boolean,
): void {
  el.muted = muted;
  el.playbackRate = 1.0;
  setElementVolumeSafe(el, 1.0);
  el.src = url;
  el.load();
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
    // Estimate server epoch at performance.now() === 0 (immune to local wall-clock jumps)
    const serverNowAtPerfZeroMs = serverNowMs - (t0 + rttMs / 2);
    return { serverNowAtPerfZeroMs, rttMs };
  } catch {
    return null;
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
  const preloadedTrackId = usePlayerStore((s) => s.playbackState.preloadedTrackId);

  const featureEnabled = Boolean(webAudio?.featureEnabled);
  const mode = webAudio?.mode ?? "host";
  const listenerCount = webAudio?.listenerCount ?? 0;
  const streamAvailable = featureEnabled && mode !== "host";

  const [isListening, setIsListening] = useState(false);
  const [isConnecting, setIsConnecting] = useState(false);
  const [localMuted, setLocalMuted] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const standbyAudioRef = useRef<HTMLAudioElement | null>(null);
  const standbyTrackIdRef = useRef<string | null>(null);
  const outgoingAudioRef = useRef<HTMLAudioElement | null>(null);
  const crossfadeTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const desiredListeningRef = useRef(false);
  const loadedTrackIdRef = useRef<string | null>(null);
  const lastSeekAtRef = useRef(0);
  const serverNowAtPerfZeroRef = useRef<number | null>(null);
  const warmedTrackIdsRef = useRef(new Set<string>());
  const fineLockTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fineLockAttemptsRemainingRef = useRef(0);
  const fineLockAttemptIndexRef = useRef(0);
  const adaptiveWarmSeekLeadRef = useRef(WEBKIT_WARM_SEEK_DEFAULT_LEAD_SEC);
  const pendingAdaptiveLeadRef = useRef<number | null>(null);

  const computeAuthoritativeTargetPosition = useCallback((): number => {
    const store = usePlayerStore.getState();
    const { playbackState, isLoadingTrack: loading } = store;
    if (loading || !playbackState.currentTrack) {
      return 0;
    }
    if (!playbackState.isPlaying) {
      return Math.max(0, playbackState.position);
    }

    // Prefer NTP-calibrated server clock when syncedAt is present; fall back to local anchor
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
    if (samples.length === 0) {
      return;
    }
    // Discard the first warm-up sample (TCP/TLS handshake jitter) when we have subsequent samples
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
        if (
          !desiredListeningRef.current ||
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

        // If this measurement immediately follows a warm snap, calibrate Safari's warm seek lead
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
          try {
            const appliedLead = adaptiveWarmSeekLeadRef.current;
            fineLockAttemptsRemainingRef.current -= 1;
            fineLockAttemptIndexRef.current += 1;
            pendingAdaptiveLeadRef.current = appliedLead;
            audio.playbackRate = 1.0;
            audio.currentTime = decision.seekTo;
            lastSeekAtRef.current = performance.now();
          } catch {
            fineLockAttemptsRemainingRef.current = 0;
            pendingAdaptiveLeadRef.current = null;
          }
        }
      }, delayMs);
    },
    [clearFineLockTimer, computeAuthoritativeTargetPosition],
  );

  const releaseAudioNode = useCallback((el: HTMLAudioElement | null) => {
    if (!el) return;
    try {
      el.pause();
      el.playbackRate = 1.0;
      el.volume = 1.0;
      el.removeAttribute("src");
      el.load();
    } catch {
      // Ignore detach errors in non-browser/test environments
    }
  }, []);

  const stopActiveCrossfade = useCallback(() => {
    if (crossfadeTimerRef.current !== null) {
      clearInterval(crossfadeTimerRef.current);
      crossfadeTimerRef.current = null;
    }
    if (outgoingAudioRef.current) {
      releaseAudioNode(outgoingAudioRef.current);
      outgoingAudioRef.current = null;
    }
    if (audioRef.current) {
      try {
        audioRef.current.volume = 1.0;
      } catch {
        // Ignore read-only volume on iOS
      }
    }
  }, [releaseAudioNode]);

  const createConfiguredAudioElement = useCallback((): HTMLAudioElement | null => {
    if (typeof Audio === "undefined") {
      return null;
    }

    const audio = new Audio();
    audio.preload = "auto";
    audio.setAttribute("playsinline", "true");
    // Preserve vocal pitch during subtle 0.95x - 1.05x elastic drift catch-up
    const audioWithPitch = audio as HTMLAudioElement & {
      preservesPitch?: boolean;
      webkitPreservesPitch?: boolean;
    };
    audioWithPitch.preservesPitch = true;
    audioWithPitch.webkitPreservesPitch = true;

    audio.addEventListener("playing", () => {
      if (!desiredListeningRef.current || audio !== audioRef.current) return;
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
        audio !== audioRef.current ||
        audio.paused
      ) {
        return;
      }
      if (isWebKitBrowser() && pendingAdaptiveLeadRef.current !== null) {
        scheduleWebKitFineLockCheck(audio, 380);
      }
    });

    audio.addEventListener("waiting", () => {
      if (!desiredListeningRef.current || audio !== audioRef.current) return;
      if (usePlayerStore.getState().playbackState.isPlaying) {
        setIsConnecting(true);
      }
    });

    audio.addEventListener("canplay", () => {
      if (!desiredListeningRef.current || audio !== audioRef.current) return;
      setIsConnecting(false);
    });

    return audio;
  }, [scheduleWebKitFineLockCheck]);

  const ensureAudioElement = useCallback((): HTMLAudioElement | null => {
    if (audioRef.current) {
      return audioRef.current;
    }
    const created = createConfiguredAudioElement();
    if (created) {
      audioRef.current = created;
    }
    return created;
  }, [createConfiguredAudioElement]);

  const detachAudioElement = useCallback(() => {
    clearFineLockTimer();
    stopActiveCrossfade();
    fineLockAttemptsRemainingRef.current = 0;
    pendingAdaptiveLeadRef.current = null;
    loadedTrackIdRef.current = null;
    if (standbyAudioRef.current) {
      releaseAudioNode(standbyAudioRef.current);
      standbyAudioRef.current = null;
      standbyTrackIdRef.current = null;
    }
    if (audioRef.current) {
      releaseAudioNode(audioRef.current);
    }
  }, [clearFineLockTimer, releaseAudioNode, stopActiveCrossfade]);

  const startDualDeckCrossfade = useCallback(
    (
      outgoing: HTMLAudioElement,
      incoming: HTMLAudioElement,
      durationMs: number,
      startedAtServerMs?: number,
    ) => {
      stopActiveCrossfade();
      outgoingAudioRef.current = outgoing;

      // Align crossfade progress to Host's exact start timestamp when NTP-calibrated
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
          Math.min(durationMs * 0.6, estimatedServerNowMs - startedAtServerMs),
        );
      }

      const localOriginMs = performance.now() - initialElapsedMs;

      const applyTick = () => {
        if (outgoingAudioRef.current !== outgoing || audioRef.current !== incoming) {
          return;
        }
        const elapsedMs = performance.now() - localOriginMs;
        const fade = computeEqualPowerFadeVolumes(elapsedMs, durationMs);
        try {
          outgoing.volume = fade.outgoingVolume;
          incoming.volume = fade.incomingVolume;
        } catch {
          // Ignore read-only volume environments
        }
        if (fade.done) {
          stopActiveCrossfade();
        }
      };

      applyTick();
      crossfadeTimerRef.current = setInterval(applyTick, CROSSFADE_TICK_MS);
    },
    [stopActiveCrossfade],
  );

  const syncAudioToTrackAndRoom = useCallback(
    async (
      audio: HTMLAudioElement,
      videoId: string | null,
      shouldPlay: boolean,
      forceSeek: boolean = false,
    ) => {
      if (!videoId) {
        stopActiveCrossfade();
        audio.pause();
        loadedTrackIdRef.current = null;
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

      let activeDeck = audio;
      let isCrossfadingNow = false;
      let crossfadeDurationMs = 0;
      let crossfadeStartedAt: number | undefined;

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
            !audio.paused &&
            Number.isFinite(audio.duration) &&
            audio.duration > settings.crossfadeDurationSeconds &&
            audio.duration - audio.currentTime <=
              settings.crossfadeDurationSeconds + 2.5,
        );

        const shouldCrossfade =
          supportsFade &&
          shouldPlay &&
          Boolean(prevTrackId) &&
          !audio.paused &&
          (matchesServerCrossfade || matchesNaturalEofFallback);

        const canPromoteStandby =
          supportsFade &&
          standbyAudioRef.current !== null &&
          standbyTrackIdRef.current === videoId;

        if (shouldCrossfade) {
          const incomingDeck = canPromoteStandby
            ? standbyAudioRef.current!
            : createConfiguredAudioElement();

          if (incomingDeck) {
            if (canPromoteStandby) {
              standbyAudioRef.current = null;
              standbyTrackIdRef.current = null;
            }
            const outgoingDeck = audio;
            audioRef.current = incomingDeck;
            activeDeck = incomingDeck;
            isCrossfadingNow = true;
            crossfadeDurationMs = matchesServerCrossfade
              ? serverCrossfade!.durationMs
              : settings.crossfadeDurationSeconds * 1000;
            crossfadeStartedAt = matchesServerCrossfade
              ? serverCrossfade!.startedAt
              : undefined;

            setElementVolumeSafe(incomingDeck, 0);
            startDualDeckCrossfade(
              outgoingDeck,
              incomingDeck,
              crossfadeDurationMs,
              crossfadeStartedAt,
            );
          } else {
            stopActiveCrossfade();
          }
        } else {
          stopActiveCrossfade();
          if (canPromoteStandby && standbyAudioRef.current) {
            const promoted = standbyAudioRef.current;
            standbyAudioRef.current = null;
            standbyTrackIdRef.current = null;
            releaseAudioNode(audio);
            audioRef.current = promoted;
            activeDeck = promoted;
          }
        }

        loadedTrackIdRef.current = videoId;
        setIsConnecting(!canPromoteStandby && shouldPlay);
        setElementPlaybackRateSafe(activeDeck, 1.0);
        if (!isCrossfadingNow) {
          setElementVolumeSafe(activeDeck, 1.0);
        }
        if (shouldPlay) {
          armWebKitFineLock();
        }

        if (!canPromoteStandby) {
          loadAudioDeckSource(activeDeck, buildTrackAudioUrl(videoId));

          const deckForSeek = activeDeck;
          const seekOnceMetadataReady = () => {
            if (
              loadedTrackIdRef.current !== videoId ||
              audioRef.current !== deckForSeek
            ) {
              return;
            }
            const pos = computeAuthoritativeTargetPosition();
            const seekTarget = pos + initialLead;
            if (
              seekTarget > 0.15 &&
              Number.isFinite(deckForSeek.duration) &&
              seekTarget < deckForSeek.duration - 0.5 &&
              setElementCurrentTimeSafe(deckForSeek, seekTarget)
            ) {
              lastSeekAtRef.current = performance.now();
            }
          };

          activeDeck.addEventListener("loadedmetadata", seekOnceMetadataReady, {
            once: true,
          });
        } else if (activeDeck.readyState >= 1) {
          const seekTarget = targetPos + warmLead;
          if (
            seekTarget > 0.15 &&
            Number.isFinite(activeDeck.duration) &&
            seekTarget < activeDeck.duration - 0.5 &&
            setElementCurrentTimeSafe(activeDeck, seekTarget)
          ) {
            lastSeekAtRef.current = performance.now();
          }
        }
      } else if (forceSeek && activeDeck.readyState >= 1) {
        if (shouldPlay) {
          armWebKitFineLock();
        }
        if (
          Math.abs(activeDeck.currentTime - targetPos) > 0.12 &&
          setElementCurrentTimeSafe(activeDeck, Math.max(0, targetPos + warmLead))
        ) {
          lastSeekAtRef.current = performance.now();
        }
      }

      setElementMutedSafe(activeDeck, localMuted);
      if (outgoingAudioRef.current) {
        setElementMutedSafe(outgoingAudioRef.current, localMuted);
      }

      if (shouldPlay) {
        try {
          await activeDeck.play();
          setIsConnecting(false);
          setErrorMessage(null);
        } catch (err) {
          if (isCrossfadingNow) {
            stopActiveCrossfade();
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
        setElementPlaybackRateSafe(activeDeck, 1.0);
        setIsConnecting(false);
      }
    },
    [
      armWebKitFineLock,
      clearFineLockTimer,
      computeAuthoritativeTargetPosition,
      createConfiguredAudioElement,
      localMuted,
      releaseAudioNode,
      startDualDeckCrossfade,
      stopActiveCrossfade,
    ],
  );

  const stopListening = useCallback(() => {
    desiredListeningRef.current = false;
    detachAudioElement();
    sendPlaybackSocketMessage({ type: "web_listener", listening: false });
    setIsListening(false);
    setIsConnecting(false);
    setErrorMessage(null);
  }, [detachAudioElement]);

  const startListening = useCallback(async () => {
    if (!streamAvailable) {
      setErrorMessage("目前未開啟網頁同步收聽模式");
      return;
    }
    const audio = ensureAudioElement();
    if (!audio) {
      setErrorMessage("此瀏覽器不支援音訊播放");
      return;
    }

    desiredListeningRef.current = true;
    setIsListening(true);
    setErrorMessage(null);
    sendPlaybackSocketMessage({ type: "web_listener", listening: true });

    // Kick off NTP clock calibration in parallel (does not block iOS user-gesture audio.play()!)
    void calibrateClock();

    const store = usePlayerStore.getState();
    const activeVideoId = store.playbackState.currentTrack?.videoId ?? null;
    const shouldPlay =
      Boolean(activeVideoId) &&
      store.playbackState.isPlaying &&
      !store.isLoadingTrack;

    if (activeVideoId) {
      await syncAudioToTrackAndRoom(audio, activeVideoId, shouldPlay, true);
    } else {
      // Unlock <audio> inside the user gesture with a tiny silent WAV so iOS Safari auto-starts when the first track begins
      try {
        audio.src =
          "data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA";
        await audio.play();
        audio.pause();
      } catch {
        // Ignore silent unlock errors in restricted/test environments
      }
      setIsConnecting(false);
    }
  }, [
    calibrateClock,
    ensureAudioElement,
    streamAvailable,
    syncAudioToTrackAndRoom,
  ]);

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
      if (audioRef.current) {
        audioRef.current.muted = next;
      }
      if (outgoingAudioRef.current) {
        outgoingAudioRef.current.muted = next;
      }
      if (standbyAudioRef.current) {
        standbyAudioRef.current.muted = next;
      }
      return next;
    });
  }, []);

  // Proactively pre-calibrate NTP clock as soon as WS connects & web streaming is available
  // so clicking「收聽」starts with an already-calibrated ±5ms server clock anchor
  useEffect(() => {
    if (connectionStatus === "connected" && streamAvailable) {
      void calibrateClock();
    }
  }, [connectionStatus, streamAvailable, calibrateClock]);

  // Re-announce listener presence whenever WebSocket reconnects while listening
  useEffect(() => {
    if (connectionStatus === "connected" && isListening) {
      sendPlaybackSocketMessage({ type: "web_listener", listening: true });
    }
  }, [connectionStatus, isListening]);

  // Periodic NTP clock recalibration while listening
  useEffect(() => {
    if (!isListening) return;
    const timer = setInterval(() => {
      void calibrateClock();
    }, CLOCK_RECALIBRATE_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [isListening, calibrateClock]);

  // React to track changes & play/pause state transitions instantly
  useEffect(() => {
    if (!isListening || !desiredListeningRef.current) return;
    const audio = ensureAudioElement();
    if (!audio) return;

    const videoId = currentTrack?.videoId ?? null;
    const shouldPlay = Boolean(videoId) && isRoomPlaying && !isLoadingTrack;
    const timer = window.setTimeout(() => {
      void syncAudioToTrackAndRoom(audio, videoId, shouldPlay, shouldPlay);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [
    isListening,
    currentTrack?.videoId,
    isRoomPlaying,
    isLoadingTrack,
    ensureAudioElement,
    syncAudioToTrackAndRoom,
  ]);

  // Pre-warm the next preloaded track:
  // - On desktop/Android (writable volume): load directly into standbyAudioRef for instant <20ms dual-deck crossfade
  // - On iOS Safari: lightweight Range fetch keeps backend M4A URL warm without disturbing single-channel AVPlayer
  useEffect(() => {
    if (!isListening || !preloadedTrackId) return;
    if (preloadedTrackId === loadedTrackIdRef.current) return;

    if (canFadeAudioVolume()) {
      if (standbyTrackIdRef.current === preloadedTrackId && standbyAudioRef.current) {
        return;
      }
      const standby = standbyAudioRef.current ?? createConfiguredAudioElement();
      if (standby) {
        standbyAudioRef.current = standby;
        standbyTrackIdRef.current = preloadedTrackId;
        loadStandbyAudioDeck(
          standby,
          buildTrackAudioUrl(preloadedTrackId),
          localMuted,
        );
        return;
      }
    }

    if (warmedTrackIdsRef.current.has(preloadedTrackId)) return;
    warmedTrackIdsRef.current.add(preloadedTrackId);
    if (warmedTrackIdsRef.current.size > 40) {
      warmedTrackIdsRef.current.clear();
      warmedTrackIdsRef.current.add(preloadedTrackId);
    }
    void fetch(buildTrackAudioUrl(preloadedTrackId), {
      credentials: "same-origin",
      headers: { Range: "bytes=0-1023" },
    })
      .then((res) => res.body?.cancel().catch(() => {}))
      .catch(() => {});
  }, [isListening, preloadedTrackId, createConfiguredAudioElement, localMuted]);

  // Phase-Lock Drift Controller (1s cadence; WebKit-safe zero-playbackRate-churn on iOS/macOS Safari)
  useEffect(() => {
    if (!isListening) return;
    const webKit = isWebKitBrowser();
    const seekCooldownMs = webKit ? 6000 : 2000;

    const timer = setInterval(() => {
      const audio = audioRef.current;
      const store = usePlayerStore.getState();
      if (
        !audio ||
        !desiredListeningRef.current ||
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
          audio.playbackRate = 1.0;
        }
      } else if (adj.kind === "elastic") {
        if (Math.abs(audio.playbackRate - adj.playbackRate) >= 0.01) {
          audio.playbackRate = adj.playbackRate;
        }
      } else if (adj.kind === "seek") {
        // Avoid rapid seek loops while buffering
        const now = performance.now();
        if (now - lastSeekAtRef.current < seekCooldownMs) {
          return;
        }
        if (
          Number.isFinite(audio.duration) &&
          adj.seekTo < Math.max(0, audio.duration - 0.5)
        ) {
          try {
            if (audio.playbackRate !== 1.0) {
              audio.playbackRate = 1.0;
            }
            if (webKit) {
              pendingAdaptiveLeadRef.current = adaptiveWarmSeekLeadRef.current;
            }
            audio.currentTime = adj.seekTo;
            lastSeekAtRef.current = now;
          } catch {
            // Ignore seek failure
          }
        }
      }
    }, SYNC_INTERVAL_MS);

    return () => clearInterval(timer);
  }, [isListening, computeAuthoritativeTargetPosition]);

  // Automatically stop listening if server switches back to host-only mode
  useEffect(() => {
    if (!streamAvailable && desiredListeningRef.current) {
      desiredListeningRef.current = false;
      detachAudioElement();
      sendPlaybackSocketMessage({ type: "web_listener", listening: false });
      const timer = setTimeout(() => {
        setIsListening(false);
        setIsConnecting(false);
      }, 0);
      return () => clearTimeout(timer);
    }
  }, [streamAvailable, detachAudioElement]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      if (desiredListeningRef.current) {
        sendPlaybackSocketMessage({ type: "web_listener", listening: false });
      }
      desiredListeningRef.current = false;
      detachAudioElement();
    };
  }, [detachAudioElement]);

  // Full native iOS / Desktop Lock-Screen MediaSession (with real duration & scrubber!)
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

    navigator.mediaSession.playbackState = isRoomPlaying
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
            playbackRate: isRoomPlaying ? 1 : 0,
            position: Math.max(0, Math.min(dur, pos)),
          });
        } catch {
          // Ignore MediaSession position errors
        }
      }
    }

    try {
      navigator.mediaSession.setActionHandler("play", () => {
        if (canControlRoom) {
          void api.play();
        } else if (audioRef.current) {
          void audioRef.current.play().catch(() => {});
        }
      });
      navigator.mediaSession.setActionHandler("pause", () => {
        if (canControlRoom) {
          void api.pause();
        } else {
          stopListening();
        }
      });
      navigator.mediaSession.setActionHandler(
        "nexttrack",
        canControlRoom
          ? () => {
              void api.skip();
            }
          : null,
      );
      navigator.mediaSession.setActionHandler(
        "seekto",
        canControlRoom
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
    computeAuthoritativeTargetPosition,
    currentTrack,
    isListening,
    isRoomPlaying,
    stopListening,
  ]);

  return {
    streamAvailable,
    isListening,
    isConnecting,
    localMuted,
    listenerCount,
    mode,
    errorMessage,
    toggleListening,
    stopListening,
    toggleLocalMute,
  };
}
