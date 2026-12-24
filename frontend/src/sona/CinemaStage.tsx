import { useEffect, useRef, useState } from "react";
import { Disc3, Minimize2 } from "lucide-react";
import { getLivePlaybackPosition, usePlayerStore } from "@/stores/playerStore";
import { formatTime } from "@/utils/format";
import { LyricsPane } from "./LyricsPane";
import { VinylSleeve } from "./VinylSleeve";

export function CinemaStage({
  exiting = false,
  onExit,
}: {
  exiting?: boolean;
  onExit: () => void;
}) {
  const track = usePlayerStore((s) => s.playbackState.currentTrack);
  const isPlaying = usePlayerStore((s) => s.playbackState.isPlaying);
  const duration = usePlayerStore((s) => s.playbackState.duration);
  const [idleCursor, setIdleCursor] = useState(false);
  const beamRef = useRef<HTMLDivElement>(null);
  const timeRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    const wake = () => {
      setIdleCursor(false);
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => setIdleCursor(true), 3000);
    };
    wake();
    window.addEventListener("mousemove", wake, { passive: true });
    window.addEventListener("touchstart", wake, { passive: true });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onExit();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      if (idleTimer) clearTimeout(idleTimer);
      window.removeEventListener("mousemove", wake);
      window.removeEventListener("touchstart", wake);
      window.removeEventListener("keydown", onKey);
    };
  }, [onExit]);

  useEffect(() => {
    let rafId = 0;
    const tick = () => {
      const state = usePlayerStore.getState();
      const pos = getLivePlaybackPosition(state);
      const dur = state.playbackState.duration;
      const pct = dur > 0 ? Math.min(100, (pos / dur) * 100) : 0;
      if (beamRef.current) {
        beamRef.current.style.setProperty("--live-progress", `${pct.toFixed(3)}%`);
      }
      if (timeRef.current) {
        timeRef.current.textContent = `${formatTime(pos)} / ${formatTime(dur)}`;
      }
      if (state.playbackState.isPlaying) {
        rafId = requestAnimationFrame(tick);
      }
    };
    tick();
    return () => cancelAnimationFrame(rafId);
  }, [isPlaying, duration, track?.videoId]);

  return (
    <div
      className={`sona-cinema ${idleCursor ? "cursor-hidden" : ""} ${exiting ? "is-exiting" : ""}`}
      role="region"
      aria-label="SONA 全螢幕影院歌詞舞台"
    >
      <div className="sona-deck-aura" aria-hidden="true" />
      <button
        type="button"
        className="sona-cinema-exit"
        onClick={onExit}
        aria-label="離開影院舞台"
      >
        <Minimize2 size={13} />
        <span>EXIT STAGE · ESC</span>
      </button>

      {!track ? (
        <div className="col-span-full sona-empty">
          <Disc3 size={56} strokeWidth={1.1} />
          <h3>SONA EXHIBITION STAGE</h3>
          <p>等待任一裝置點播音樂，唱片與空間歌詞將自動點亮。</p>
        </div>
      ) : (
        <>
          <div className="sona-cinema-stage-left flex flex-col items-center gap-8 md:items-start">
            <VinylSleeve
              track={track}
              isPlaying={isPlaying}
              sizeStyle={{ width: "clamp(240px, 42vh, 380px)" }}
            />

            <div className="max-w-md space-y-2 text-center md:text-left">
              <div className="flex items-center justify-center gap-2 md:justify-start">
                <span className={`sona-led ${isPlaying ? "is-playing" : "is-live"}`} />
                <span className="sona-eyebrow">
                  {isPlaying ? "NOW SPINNING" : "PAUSED"} ·{" "}
                  <span ref={timeRef}>0:00 / {formatTime(duration)}</span>
                </span>
              </div>
              <h1 className="m-0 font-[var(--font-display)] text-2xl font-bold tracking-tight text-[var(--ink)] md:text-4xl">
                {track.title}
              </h1>
              <p className="m-0 text-base text-[var(--ink-2)] md:text-lg">
                {track.artist}
              </p>
            </div>
          </div>

          <div className="sona-cinema-stage-right h-[78dvh] min-h-0 flex flex-col">
            <LyricsPane cinema />
          </div>
        </>
      )}

      <div className="sona-cinema-beam" aria-hidden="true">
        <div ref={beamRef} className="sona-cinema-beam-fill" />
      </div>
    </div>
  );
}
