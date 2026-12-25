import { useCallback, useEffect, useRef, useState } from "react";
import { usePlayerStore } from "@/stores/playerStore";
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

export function useWebAudioListener(options?: {
  canControlRoom?: boolean;
}): WebAudioListenerHandle {
  const canControlRoom = options?.canControlRoom ?? true;
  const webAudio = usePlayerStore((s) => s.playbackState.webAudio);
  const currentTrack = usePlayerStore((s) => s.playbackState.currentTrack);
  const isRoomPlaying = usePlayerStore((s) => s.playbackState.isPlaying);

  const featureEnabled = Boolean(webAudio?.featureEnabled);
  const mode = webAudio?.mode ?? "host";
  const listenerCount = webAudio?.listenerCount ?? 0;
  const streamUrl = webAudio?.streamUrl || "/api/audio/live";
  const encoderAvailable = webAudio?.encoderAvailable ?? true;
  const streamAvailable =
    featureEnabled && mode !== "host" && encoderAvailable;

  const [isListening, setIsListening] = useState(false);
  const [isConnecting, setIsConnecting] = useState(false);
  const [localMuted, setLocalMuted] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const desiredListeningRef = useRef(false);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const streamAvailableRef = useRef(streamAvailable);
  const streamUrlRef = useRef(streamUrl);

  useEffect(() => {
    streamAvailableRef.current = streamAvailable;
    streamUrlRef.current = streamUrl;
  }, [streamAvailable, streamUrl]);

  const clearReconnectTimer = useCallback(() => {
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
  }, []);

  const detachAudioElement = useCallback(() => {
    clearReconnectTimer();
    const el = audioRef.current;
    if (!el) return;
    try {
      el.pause();
      el.removeAttribute("src");
      el.load();
    } catch {
      // Ignore detach errors in non-browser/test environments
    }
  }, [clearReconnectTimer]);

  const stopListening = useCallback(() => {
    desiredListeningRef.current = false;
    detachAudioElement();
    setIsListening(false);
    setIsConnecting(false);
    setErrorMessage(null);
  }, [detachAudioElement]);

  const ensureAudioElement = useCallback((): HTMLAudioElement | null => {
    if (typeof Audio === "undefined") {
      return null;
    }
    if (audioRef.current) {
      return audioRef.current;
    }

    const audio = new Audio();
    audio.preload = "none";
    audio.setAttribute("playsinline", "true");

    const scheduleReconnect = () => {
      if (!desiredListeningRef.current || !streamAvailableRef.current) {
        return;
      }
      clearReconnectTimer();
      setIsConnecting(true);
      reconnectTimerRef.current = setTimeout(() => {
        if (!desiredListeningRef.current || !streamAvailableRef.current) {
          return;
        }
        const sep = streamUrlRef.current.includes("?") ? "&" : "?";
        audio.src = `${streamUrlRef.current}${sep}t=${Date.now()}`;
        void audio.play().catch(() => {
          // If auto-reconnect blocked by browser policy, stop gracefully
          desiredListeningRef.current = false;
          setIsListening(false);
          setIsConnecting(false);
        });
      }, 1500);
    };

    audio.addEventListener("playing", () => {
      if (!desiredListeningRef.current) return;
      setIsListening(true);
      setIsConnecting(false);
      setErrorMessage(null);
    });

    audio.addEventListener("waiting", () => {
      if (!desiredListeningRef.current) return;
      setIsConnecting(true);
    });

    audio.addEventListener("ended", scheduleReconnect);
    audio.addEventListener("error", scheduleReconnect);

    audioRef.current = audio;
    return audio;
  }, [clearReconnectTimer]);

  const startListening = useCallback(async () => {
    if (!streamAvailableRef.current) {
      setErrorMessage("目前未開啟網頁串流模式");
      return;
    }
    const audio = ensureAudioElement();
    if (!audio) {
      setErrorMessage("此瀏覽器不支援音訊播放");
      return;
    }

    clearReconnectTimer();
    desiredListeningRef.current = true;
    setIsConnecting(true);
    setErrorMessage(null);

    const sep = streamUrlRef.current.includes("?") ? "&" : "?";
    audio.src = `${streamUrlRef.current}${sep}t=${Date.now()}`;
    audio.muted = localMuted || !isRoomPlaying;

    try {
      await audio.play();
      setIsListening(true);
      setIsConnecting(false);
    } catch (err) {
      desiredListeningRef.current = false;
      detachAudioElement();
      setIsListening(false);
      setIsConnecting(false);
      setErrorMessage(
        err instanceof Error ? err.message : "無法啟動網頁音訊串流",
      );
    }
  }, [
    clearReconnectTimer,
    detachAudioElement,
    ensureAudioElement,
    isRoomPlaying,
    localMuted,
  ]);

  const toggleListening = useCallback(async () => {
    if (desiredListeningRef.current || isListening || isConnecting) {
      stopListening();
      return;
    }
    await startListening();
  }, [isConnecting, isListening, startListening, stopListening]);

  const toggleLocalMute = useCallback(() => {
    setLocalMuted((prev) => {
      const next = !prev;
      if (audioRef.current) {
        audioRef.current.muted = next;
      }
      return next;
    });
  }, []);

  // Instant mute on room pause (keeps Safari <audio> gesture alive without 2s native buffer tail!)
  useEffect(() => {
    const el = audioRef.current;
    if (!el || !isListening) return;
    el.muted = localMuted || !isRoomPlaying;
  }, [isListening, isRoomPlaying, localMuted]);

  // Automatically drop stream if server switches back to host-only mode
  useEffect(() => {
    if (!streamAvailable && desiredListeningRef.current) {
      desiredListeningRef.current = false;
      detachAudioElement();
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
      desiredListeningRef.current = false;
      detachAudioElement();
    };
  }, [detachAudioElement]);

  // iOS / Desktop Lock-Screen Media Session integration while listening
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
        album: currentTrack.album?.name || "SONA Live Room",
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
    }

    try {
      navigator.mediaSession.setActionHandler("play", () => {
        if (canControlRoom) {
          void api.play();
        } else if (audioRef.current) {
          audioRef.current.muted = false;
          setLocalMuted(false);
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
    } catch {
      // Some browsers restrict specific MediaSession actions
    }
  }, [canControlRoom, currentTrack, isListening, isRoomPlaying, stopListening]);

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
