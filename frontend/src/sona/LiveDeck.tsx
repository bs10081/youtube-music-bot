import { useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronRight,
  Headphones,
  Heart,
  ListPlus,
  Loader2,
  Maximize2,
  Moon,
  Pause,
  Play,
  Radio,
  Settings2,
  SkipForward,
  Sun,
  Volume2,
  VolumeX,
} from "lucide-react";
import type { WebAudioListenerHandle } from "@/hooks/useWebAudioListener";
import { getLivePlaybackPosition, usePlayerStore } from "@/stores/playerStore";
import { useLibraryStore } from "@/stores/libraryStore";
import { api } from "@/services/api";
import { useToast } from "@/components/ui/toast";
import { debounce, formatTime, throttle } from "@/utils/format";
import { VinylSleeve } from "./VinylSleeve";

export type SonaEntityTarget =
  | { kind: "album"; id: string; name: string }
  | { kind: "artist"; id?: string; name: string }
  | { kind: "playlist"; id: string; name: string };

interface LiveDeckProps {
  theme: "carbon" | "alabaster";
  onToggleTheme: () => void;
  onOpenSettings: () => void;
  onEnterCinema: () => void;
  onOpenQueue: () => void;
  onInspectEntity: (entity: SonaEntityTarget) => void;
  hideHeader?: boolean;
  webAudioListener?: WebAudioListenerHandle;
}

export function LiveDeck({
  theme,
  onToggleTheme,
  onOpenSettings,
  onEnterCinema,
  onOpenQueue,
  onInspectEntity,
  hideHeader = false,
  webAudioListener,
}: LiveDeckProps) {
  const connectionStatus = usePlayerStore((s) => s.connectionStatus);
  const track = usePlayerStore((s) => s.playbackState.currentTrack);
  const isPlaying = usePlayerStore((s) => s.playbackState.isPlaying);
  const duration = usePlayerStore((s) => s.playbackState.duration);
  const volume = usePlayerStore((s) => s.playbackState.volume);
  const queue = usePlayerStore((s) => s.playbackState.queue);
  const radioEnabled = usePlayerStore((s) => s.playbackState.radioEnabled);
  const preloadedTrackId = usePlayerStore((s) => s.playbackState.preloadedTrackId);
  const telemetry = usePlayerStore((s) => s.playbackState.audioTelemetry);
  const isLoadingTrack = usePlayerStore((s) => s.isLoadingTrack);
  const loadingMessage = usePlayerStore((s) => s.loadingMessage);

  const isFavorite = useLibraryStore(
    (s) =>
      Boolean(
        track && s.snapshot?.favorites.some((f) => f.videoId === track.videoId),
      ),
  );
  const libraryReady = useLibraryStore((s) => s.ready);
  const { showToast } = useToast();

  const [transportBusy, setTransportBusy] = useState(false);
  const [radioBusy, setRadioBusy] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [dragPos, setDragPos] = useState(0);
  const [displayVolume, setDisplayVolume] = useState(volume);
  const [isVolDragging, setIsVolDragging] = useState(false);

  const fillRef = useRef<HTMLDivElement>(null);
  const rangeRef = useRef<HTMLInputElement>(null);
  const elapsedRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!isVolDragging) setDisplayVolume(volume);
  }, [volume, isVolDragging]);

  const sendVolumeThrottled = useMemo(
    () => throttle((v: number) => void api.setVolume(v), 60),
    [],
  );
  const commitVolumeDebounced = useMemo(
    () =>
      debounce((v: number) => {
        void api.setVolume(v);
        setIsVolDragging(false);
      }, 80),
    [],
  );

  // 60fps 本地時鐘直寫 DOM（零 React 重繪）
  useEffect(() => {
    let rafId = 0;
    const tick = () => {
      const state = usePlayerStore.getState();
      const dur = state.playbackState.duration;
      const pos = isDragging ? dragPos : getLivePlaybackPosition(state);
      const pct = dur > 0 ? Math.min(100, Math.max(0, (pos / dur) * 100)) : 0;

      if (fillRef.current) {
        fillRef.current.style.setProperty("--live-progress", `${pct.toFixed(3)}%`);
      }
      if (rangeRef.current && !isDragging) {
        rangeRef.current.value = String(Math.round(pos));
      }
      if (elapsedRef.current) {
        elapsedRef.current.textContent = formatTime(pos);
      }

      if (state.playbackState.isPlaying && !state.isLoadingTrack && !isDragging) {
        rafId = requestAnimationFrame(tick);
      }
    };
    tick();
    return () => cancelAnimationFrame(rafId);
  }, [isPlaying, isLoadingTrack, duration, track?.videoId, isDragging, dragPos]);

  const connected = connectionStatus === "connected";
  const hasMedia = Boolean(track || queue.length > 0);
  const nextTrack = queue[0] ?? null;
  const isNextPreloaded = Boolean(
    nextTrack && preloadedTrackId && nextTrack.videoId === preloadedTrackId,
  );
  const isRadioOnlyControl = Boolean(webAudioListener?.isRadioOnlyControl);
  const isLocalPaused = Boolean(
    isRadioOnlyControl && webAudioListener?.isLocalPaused,
  );
  const canSkipAndSeek = webAudioListener
    ? webAudioListener.canSkipAndSeek
    : true;
  const effectiveVolume = isRadioOnlyControl
    ? webAudioListener?.localMuted
      ? 0
      : (webAudioListener?.localVolume ?? 100)
    : displayVolume;
  const vinylSpinning = isPlaying && !isLoadingTrack && !isLocalPaused;

  const runTransport = async (action: "toggle" | "skip") => {
    if (transportBusy || !connected || !hasMedia || isLoadingTrack) return;

    if (action === "toggle" && isRadioOnlyControl && webAudioListener) {
      if (!isPlaying) return;
      setTransportBusy(true);
      try {
        await webAudioListener.toggleLocalPlayPause();
      } finally {
        setTransportBusy(false);
      }
      return;
    }

    if (action === "skip" && !canSkipAndSeek) return;

    setTransportBusy(true);
    try {
      const res =
        action === "skip"
          ? await api.skip()
          : isPlaying
            ? await api.pause()
            : await api.play();
      if (!res.success) {
        showToast({ message: res.error || "播放控制失敗", type: "error" });
      }
    } catch {
      showToast({ message: "播放控制失敗", type: "error" });
    } finally {
      setTransportBusy(false);
    }
  };

  const toggleRadio = async () => {
    if (radioBusy || !connected) return;
    setRadioBusy(true);
    try {
      const res = await api.toggleRadio();
      if (!res.success) {
        showToast({ message: res.error || "切換電台失敗", type: "error" });
      }
    } finally {
      setRadioBusy(false);
    }
  };

  const handleSeekCommit = (seconds: number) => {
    setIsDragging(false);
    if (!canSkipAndSeek) return;
    usePlayerStore.getState().updatePlaybackState({ position: seconds });
    void api.seek(seconds);
  };

  const handleVolumeInput = (val: number) => {
    if (isRadioOnlyControl && webAudioListener) {
      if (webAudioListener.localMuted && val > 0) {
        webAudioListener.toggleLocalMute();
      }
      webAudioListener.setLocalVolume(val);
      return;
    }
    setIsVolDragging(true);
    setDisplayVolume(val);
    sendVolumeThrottled(val);
    commitVolumeDebounced(val);
  };

  const handleMuteButton = () => {
    if (isRadioOnlyControl && webAudioListener) {
      webAudioListener.toggleLocalMute();
      return;
    }
    handleVolumeInput(displayVolume === 0 ? 70 : 0);
  };

  const ledClass =
    connectionStatus === "disconnected"
      ? "is-err"
      : connectionStatus === "connecting"
        ? "is-warn"
        : isPlaying
          ? "is-playing"
          : "is-live";

  return (
    <section className="sona-deck" aria-label="主播放唱盤主控台">
      <div className="sona-deck-aura" aria-hidden="true" />

      {!hideHeader && (
        <header className="sona-deck-bar">
          <div className="sona-logo">
            <span className={`sona-led ${ledClass}`} aria-hidden="true" />
            <span className="sona-wordmark">SONA</span>
            <span className="sona-eyebrow ml-1">
              {connectionStatus === "connected"
                ? isPlaying
                  ? "ON AIR"
                  : "STANDBY"
                : connectionStatus === "connecting"
                  ? "LINKING…"
                  : "OFFLINE"}
            </span>
          </div>

          <div className="sona-bar-tools">
            {webAudioListener?.streamAvailable && (
              <button
                type="button"
                className={`sona-listen-btn ${
                  webAudioListener.isListening ? "is-listening" : ""
                }`}
                onClick={() => void webAudioListener.toggleListening()}
                aria-pressed={webAudioListener.isListening}
                aria-label={
                  webAudioListener.isListening
                    ? "停止網頁收聽"
                    : "開啟網頁直播收聽"
                }
                title="點擊在此裝置瀏覽器直接收聽直播串流"
              >
                {webAudioListener.isConnecting ? (
                  <Loader2 size={13} className="animate-spin" />
                ) : (
                  <Headphones size={13} />
                )}
                <span>
                  {webAudioListener.isListening
                    ? webAudioListener.isLocalPaused
                      ? "本機已暫停"
                      : `收聽中 · ${Math.max(1, webAudioListener.listenerCount)}`
                    : webAudioListener.isConnecting
                      ? "連線中"
                      : "網頁收聽"}
                </span>
              </button>
            )}
            <button
              type="button"
              className="sona-tool-btn"
              onClick={onEnterCinema}
              aria-label="進入全螢幕影院舞台"
              title="影院舞台 (F)"
            >
              <Maximize2 size={15} />
            </button>
            <button
              type="button"
              className="sona-tool-btn"
              onClick={onToggleTheme}
              aria-label={theme === "carbon" ? "切換至淺色石膏主題" : "切換至深色黑曜石主題"}
              title={theme === "carbon" ? "Alabaster Gallery" : "Carbon Atelier"}
            >
              {theme === "carbon" ? <Sun size={15} /> : <Moon size={15} />}
            </button>
            <button
              type="button"
              className="sona-tool-btn"
              onClick={onOpenSettings}
              aria-label="開啟聲學機架設定"
              title="聲學設定"
            >
              <Settings2 size={15} />
            </button>
          </div>
        </header>
      )}

      {/* Sculptural Turntable + Track Monograph */}
      <div className="sona-deck-stage">
        <div className="sona-turntable-wrap">
          <VinylSleeve
            track={track}
            isPlaying={vinylSpinning}
            interactive
            onClick={onEnterCinema}
            badgeText="STAGE · F"
          />
        </div>

        <div className="sona-deck-info">
          <div className="sona-deck-title-row">
            <h1 className="sona-deck-title" title={track?.title}>
              {isLoadingTrack
                ? loadingMessage || "正在輕放唱針…"
                : track?.title || "靜候第一張唱片入盤"}
            </h1>

            {track && (
              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  className={`sona-tool-btn ${isFavorite ? "is-active" : ""}`}
                  disabled={!libraryReady}
                  aria-label={isFavorite ? "取消收藏" : "收藏"}
                  aria-pressed={isFavorite}
                  onClick={() => void useLibraryStore.getState().toggleFavorite(track)}
                >
                  <Heart size={16} fill={isFavorite ? "currentColor" : "none"} />
                </button>
                <button
                  type="button"
                  className="sona-tool-btn"
                  disabled={!libraryReady}
                  aria-label="加入歌單"
                  onClick={() => useLibraryStore.getState().openPlaylistPicker(track)}
                >
                  <ListPlus size={16} />
                </button>
              </div>
            )}
          </div>

          <div className="sona-deck-artist-row">
            {track ? (
              <>
                {track.artist ? (
                  <button
                    type="button"
                    className="sona-link-inline"
                    onClick={() =>
                      onInspectEntity({
                        kind: "artist",
                        id: track.artistId,
                        name: track.artist,
                      })
                    }
                  >
                    {track.artist}
                  </button>
                ) : null}

                {track.album && (
                  <>
                    <span className="opacity-35">/</span>
                    <button
                      type="button"
                      className="sona-link-inline truncate max-w-[200px]"
                      onClick={() =>
                        onInspectEntity({
                          kind: "album",
                          id: track.album!.id,
                          name: track.album!.name,
                        })
                      }
                    >
                      {track.album.name}
                    </button>
                  </>
                )}

                {track.requestedBy?.profileName && (
                  <span className="sona-eyebrow ml-auto">
                    REQ · {track.requestedBy.profileName}
                  </span>
                )}
              </>
            ) : (
              <span className="text-[var(--ink-3)]">
                在右側搜尋曲目、貼上音樂連結，或從唱片架挑一張心儀的專輯開始。
              </span>
            )}
          </div>

          {/* Hardware Audio Telemetry (ordered by signal hierarchy: Live → Acoustic → Technical) */}
          <div className="sona-telemetry-row" aria-label="硬體音訊遙測">
            <span className={`sona-chip ${isPlaying ? "is-hot" : ""}`}>
              {isPlaying ? "33⅓ RPM" : "IDLE"}
            </span>
            {webAudioListener?.streamAvailable && (
              <span className="sona-chip is-hot">
                {isLocalPaused
                  ? "LIVE PAUSED"
                  : `${webAudioListener.mode === "both" ? "SYNC LIVE" : "WEB LIVE"}${
                      webAudioListener.listenerCount > 0
                        ? ` · ${webAudioListener.listenerCount}`
                        : ""
                    }`}
              </span>
            )}
            {typeof telemetry?.bpm === "number" && telemetry.bpm > 0 && (
              <span
                className="sona-chip is-accent"
                title="樂曲節拍速度（每分鐘拍數）"
              >
                {Math.round(telemetry.bpm)} BPM
              </span>
            )}
            {(telemetry?.normalizationMode === "native-lufs" ||
              telemetry?.normalizationMode === "lufs-static") &&
            typeof telemetry.appliedGainDb === "number" ? (
              <span className="sona-chip is-accent">
                {telemetry.normalizationMode === "native-lufs" ? "0-AF " : ""}
                -14 LUFS ({telemetry.appliedGainDb >= 0 ? "+" : ""}
                {telemetry.appliedGainDb.toFixed(1)}dB)
              </span>
            ) : telemetry?.normalizationMode === "loudnorm" ? (
              <span className="sona-chip">EBU R128</span>
            ) : null}
            <span className="sona-chip">
              {telemetry?.codec ?? "OPUS"}
              {telemetry?.bitrate ? ` ${Math.round(telemetry.bitrate / 1000)}K` : ""}
            </span>
            {telemetry?.source && (
              <span className="sona-chip">
                {telemetry.source === "youtubei" ? "L1 DIRECT" : "L2 YT-DLP"}
              </span>
            )}
            {telemetry?.warmDeck && (
              <span className="sona-chip is-accent">WARM DECK</span>
            )}
          </div>
        </div>
      </div>

      {/* Hardware Scrubber + Tactile Transport Console */}
      <div className="sona-controls-block">
        <div className="sona-timeline">
          <div className={`sona-rail-wrap ${isDragging ? "is-dragging" : ""}`}>
            <div className="sona-rail-track">
              <div ref={fillRef} className="sona-rail-fill" />
            </div>
            <input
              ref={rangeRef}
              type="range"
              aria-label={canSkipAndSeek ? "播放進度" : "直播進度（唯讀）"}
              className="sona-rail-input"
              min={0}
              max={Math.max(1, Math.round(duration))}
              step={1}
              disabled={!track || duration <= 0 || !canSkipAndSeek}
              onMouseDown={() => {
                if (canSkipAndSeek) setIsDragging(true);
              }}
              onTouchStart={() => {
                if (canSkipAndSeek) setIsDragging(true);
              }}
              onChange={(e) => {
                if (!canSkipAndSeek) return;
                setDragPos(Number(e.target.value));
                setIsDragging(true);
              }}
              onMouseUp={(e) => handleSeekCommit(Number(e.currentTarget.value))}
              onTouchEnd={(e) => handleSeekCommit(Number(e.currentTarget.value))}
              onKeyUp={(e) => {
                if (canSkipAndSeek && e.key.startsWith("Arrow")) {
                  handleSeekCommit(Number(e.currentTarget.value));
                }
              }}
            />
          </div>
          <div className="sona-time-row">
            <span ref={elapsedRef}>0:00</span>
            <span>{formatTime(duration)}</span>
          </div>
        </div>

        <div className="sona-transport-row">
          <div className="sona-transport-left">
            <button
              type="button"
              className="sona-play-btn"
              aria-label={
                isRadioOnlyControl
                  ? isLocalPaused
                    ? "回到直播"
                    : "暫停本機收聽"
                  : isPlaying
                    ? "暫停"
                    : "播放"
              }
              title={
                isRadioOnlyControl
                  ? isLocalPaused
                    ? "重新同步回房間此刻正在播放的直播"
                    : "僅暫停本機音訊（不影響房間主機音響）"
                  : undefined
              }
              disabled={
                !hasMedia ||
                !connected ||
                transportBusy ||
                isLoadingTrack ||
                (isRadioOnlyControl && !isPlaying)
              }
              onClick={() => void runTransport("toggle")}
            >
              {isLoadingTrack ? (
                <Loader2 size={15} className="animate-spin" />
              ) : isRadioOnlyControl ? (
                isLocalPaused || !isPlaying ? (
                  <Play size={15} fill="currentColor" />
                ) : (
                  <Pause size={15} fill="currentColor" />
                )
              ) : isPlaying ? (
                <Pause size={15} fill="currentColor" />
              ) : (
                <Play size={15} fill="currentColor" />
              )}
              <span>
                {isRadioOnlyControl
                  ? isLocalPaused
                    ? "LIVE"
                    : isPlaying
                      ? "PAUSE"
                      : "STANDBY"
                  : isPlaying
                    ? "PAUSE"
                    : "PLAY"}
              </span>
            </button>

            <button
              type="button"
              className="sona-hw-btn"
              aria-label="下一首"
              disabled={
                !hasMedia ||
                !connected ||
                transportBusy ||
                isLoadingTrack ||
                !canSkipAndSeek
              }
              onClick={() => void runTransport("skip")}
              title={
                canSkipAndSeek
                  ? "下一首 (Shift + →)"
                  : "獨立電台模式（僅收聽直播，不影響主機）"
              }
            >
              <SkipForward size={16} />
            </button>

            <button
              type="button"
              className={`sona-hw-btn ${radioEnabled ? "is-active" : ""}`}
              aria-label={radioEnabled ? "關閉無限電台" : "開啟無限電台"}
              aria-pressed={radioEnabled}
              disabled={!connected || radioBusy}
              onClick={() => void toggleRadio()}
              title="無限電台自動續播"
            >
              <Radio size={16} />
            </button>
          </div>

          <div className="sona-vol-fader">
            <button
              type="button"
              className="sona-tool-btn h-7 w-7 shrink-0"
              aria-label={
                isRadioOnlyControl
                  ? webAudioListener?.localMuted || effectiveVolume === 0
                    ? "取消本機靜音"
                    : "本機靜音"
                  : displayVolume === 0
                    ? "恢復音量"
                    : "靜音"
              }
              title={isRadioOnlyControl ? "本機收聽音量（不影響主機）" : "主機音量"}
              onClick={handleMuteButton}
            >
              {effectiveVolume === 0 ? (
                <VolumeX size={15} />
              ) : (
                <Volume2 size={15} />
              )}
            </button>
            <div className="sona-vol-track">
              <div className="sona-vol-bg">
                <div
                  className="sona-vol-fill"
                  style={{ width: `${effectiveVolume}%` }}
                />
              </div>
              <input
                type="range"
                aria-label={isRadioOnlyControl ? "本機收聽音量" : "播放音量"}
                className="sona-vol-input"
                min={0}
                max={100}
                step={1}
                disabled={
                  isRadioOnlyControl && !webAudioListener?.canAdjustLocalVolume
                }
                value={effectiveVolume}
                onChange={(e) => handleVolumeInput(Number(e.target.value))}
              />
            </div>
            <span className="mono w-6 text-right text-[10.5px] text-[var(--ink-3)]">
              {effectiveVolume}
            </span>
          </div>
        </div>
      </div>

      {/* Deck Footer: Always-visible Next Track Preview */}
      <button
        type="button"
        className="sona-upnext-bar"
        onClick={onOpenQueue}
        aria-label="查看待播佇列"
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="sona-eyebrow shrink-0">NEXT</span>
          {nextTrack ? (
            <span className="truncate text-xs font-medium text-[var(--ink)]">
              {nextTrack.title}{" "}
              <span className="text-[var(--ink-3)]">— {nextTrack.artist}</span>
            </span>
          ) : (
            <span className="text-xs text-[var(--ink-3)]">
              {radioEnabled ? "電台將為你延續下一曲" : "待播清單目前留白"}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {isNextPreloaded && (
            <span className="sona-chip is-accent">READY</span>
          )}
          <span className="mono text-[10.5px] text-[var(--ink-3)]">
            {String(queue.length).padStart(2, "0")}
          </span>
          <ChevronRight size={14} className="text-[var(--ink-3)]" />
        </div>
      </button>
    </section>
  );
}
