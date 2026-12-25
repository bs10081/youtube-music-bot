import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { AudioLines } from "lucide-react";
import { usePlayerStore } from "@/stores/playerStore";
import { useLyricSync } from "@/hooks/useLyricSync";
import { api } from "@/services/api";
import { useToast } from "@/components/ui/toast";
import { formatTime } from "@/utils/format";
import { calculateLyricScrollTop } from "@/utils/lyricsAlignment";

export function LyricsPane({ cinema = false }: { cinema?: boolean }) {
  const lyrics = usePlayerStore((s) => s.lyrics);
  const currentTrack = usePlayerStore((s) => s.playbackState.currentTrack);
  const isPlaying = usePlayerStore((s) => s.playbackState.isPlaying);
  const updatePlaybackState = usePlayerStore((s) => s.updatePlaybackState);
  const { currentIndex } = useLyricSync();
  const { showToast } = useToast();

  const containerRef = useRef<HTMLDivElement>(null);
  const activeLineRef = useRef<HTMLButtonElement>(null);
  const manualUntilRef = useRef(0);
  const [viewportHeight, setViewportHeight] = useState(0);
  const [isCompactPortrait, setIsCompactPortrait] = useState(() => {
    if (typeof window === "undefined" || !window.matchMedia) {
      return false;
    }
    return window.matchMedia("(max-width: 959px) and (orientation: portrait)").matches;
  });

  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) {
      return;
    }
    const mq = window.matchMedia("(max-width: 959px) and (orientation: portrait)");
    const onChange = (event: MediaQueryListEvent) => setIsCompactPortrait(event.matches);
    mq.addEventListener?.("change", onChange);
    return () => mq.removeEventListener?.("change", onChange);
  }, []);

  const isPortraitCinema = cinema && isCompactPortrait;

  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const sync = () => setViewportHeight(el.clientHeight);
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, [lyrics.length]);

  const scrollToActive = useCallback(
    (behavior: ScrollBehavior = "smooth") => {
      const container = containerRef.current;
      const activeEl = activeLineRef.current;
      if (!container || !activeEl || container.clientHeight <= 0) return;

      const target = calculateLyricScrollTop({
        activeOffsetTop: activeEl.offsetTop,
        activeHeight: activeEl.offsetHeight,
        viewportHeight: container.clientHeight,
        scrollHeight: container.scrollHeight,
        anchorRatio: isPortraitCinema ? 0.32 : 0.5,
      });
      const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      container.scrollTo({ top: target, behavior: reduce ? "auto" : behavior });
    },
    [isPortraitCinema],
  );

  useEffect(() => {
    if (lyrics.length === 0) return;
    if (performance.now() < manualUntilRef.current) return;
    const frame = requestAnimationFrame(() => scrollToActive("smooth"));
    return () => cancelAnimationFrame(frame);
  }, [currentIndex, lyrics.length, viewportHeight, scrollToActive]);

  useEffect(() => {
    manualUntilRef.current = 0;
    const frame = requestAnimationFrame(() => scrollToActive("auto"));
    return () => cancelAnimationFrame(frame);
  }, [currentTrack?.videoId, scrollToActive]);

  const seekTo = async (time: number) => {
    if (!currentTrack || !Number.isFinite(time) || time < 0) return;
    manualUntilRef.current = 0;
    try {
      if (!isPlaying) {
        const playRes = await api.play();
        if (!playRes.success) {
          showToast({ message: playRes.error || "恢復播放失敗", type: "error" });
          return;
        }
      }
      updatePlaybackState({ position: time, isPlaying: true });
      const res = await api.seek(time);
      if (!res.success) {
        showToast({ message: res.error || "跳轉失敗", type: "error" });
      }
    } catch {
      showToast({ message: "跳轉失敗", type: "error" });
    }
  };

  if (!currentTrack) {
    return (
      <div className="sona-empty flex-1">
        <AudioLines size={34} strokeWidth={1.2} />
        <h3>空間歌詞待機中</h3>
        <p>點播任意歌曲後，同步時間軸歌詞會即時投影於此，點擊任一句即可跳轉。</p>
      </div>
    );
  }

  if (lyrics.length === 0) {
    return (
      <div className="sona-empty flex-1">
        <AudioLines size={34} strokeWidth={1.2} />
        <h3>純粹器樂或無時間軸歌詞</h3>
        <p>「{currentTrack.title}」目前沒有同步歌詞資料，靜心享受原音演出。</p>
      </div>
    );
  }

  const isStaticLyrics = lyrics.length > 0 && lyrics.every((l) => l.time < 0);

  if (isStaticLyrics) {
    return (
      <div className="sona-lyrics-mask">
        <div className="sona-lyrics-scroll py-8">
          <div className="mb-5 flex items-center gap-2 px-3">
            <span className="sona-chip">STATIC LYRICS</span>
            <span className="sona-eyebrow">無時間軸純文字歌詞</span>
          </div>
          <div className="flex flex-col gap-2 px-3 pb-16">
            {lyrics.map((line, index) => (
              <p
                key={`static-${index}`}
                className="m-0 font-[var(--font-display)] text-[clamp(1.05rem,1.35vw,1.28rem)] font-medium leading-[1.7] tracking-tight text-[var(--ink-2)]"
              >
                {line.text}
              </p>
            ))}
          </div>
        </div>
      </div>
    );
  }

  const topSpacer = isPortraitCinema
    ? Math.max(18, Math.round(viewportHeight * 0.12))
    : Math.max(72, Math.round(viewportHeight * 0.26));
  const bottomSpacer = isPortraitCinema
    ? Math.max(96, Math.round(viewportHeight * 0.42))
    : topSpacer;

  return (
    <div className={`sona-lyrics-mask ${cinema ? "is-cinema" : ""}`}>
      <div
        ref={containerRef}
        className="sona-lyrics-scroll"
        onWheel={() => {
          manualUntilRef.current = performance.now() + 2500;
        }}
        onTouchStart={() => {
          manualUntilRef.current = performance.now() + 2500;
        }}
      >
        <div className="flex flex-col gap-1">
          <div style={{ height: topSpacer }} aria-hidden="true" />
          {lyrics.map((line, index) => {
            const isActive = index === currentIndex;
            const dist = currentIndex < 0 ? index : Math.abs(index - currentIndex);
            const isNear = dist === 1 || (currentIndex < 0 && index === 0);
            const opacity =
              currentIndex < 0
                ? index === 0
                  ? 0.9
                  : Math.max(0.28, 0.72 - index * 0.08)
                : isActive
                  ? 1
                  : dist === 1
                    ? 0.58
                    : dist === 2
                      ? 0.36
                      : Math.max(0.18, 0.28 - (dist - 2) * 0.035);

            return (
              <button
                key={`${line.time}-${index}`}
                ref={isActive ? activeLineRef : null}
                type="button"
                data-lyric-index={index}
                onClick={() => void seekTo(line.time)}
                aria-label={`跳轉到 ${formatTime(line.time)}：${line.text}`}
                className={`sona-lyric-row ${isActive ? "is-active" : isNear ? "is-near" : ""}`}
                style={{
                  opacity,
                  transform: `scale(${isActive ? 1.012 : 0.99})`,
                }}
              >
                <span className="sona-lyric-ts">{formatTime(line.time)}</span>
                <span className="flex-1">{line.text || "· · ·"}</span>
              </button>
            );
          })}
          <div style={{ height: bottomSpacer }} aria-hidden="true" />
        </div>
      </div>
    </div>
  );
}
