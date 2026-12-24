import { useEffect, useMemo, useState } from "react";
import { Disc3 } from "lucide-react";
import {
  getCleanVideoThumbnailCandidates,
  getOptimizedThumbnail,
  isYouTubeVideoThumbnail,
  ThumbnailQuality,
} from "@/utils/thumbnail";
import type { Track } from "@/types";

interface VinylSleeveProps {
  track: Track | null;
  isPlaying: boolean;
  badgeText?: string;
  sizeStyle?: React.CSSProperties;
  interactive?: boolean;
  onClick?: () => void;
}

/**
 * SONA 12 吋黑膠／彩膠唱片總成：
 * - YouTube Music 官方正方形封面：滿版 12 吋無邊框黑膠封套
 * - YouTube 影片（16:9 / ytimg）：自動載入無黑邊 16:9 畫質（maxresdefault → hq720 → mqdefault），
 *   並切換為專屬「VIDEO EDITION · 16:9」典藏電影寬銀幕封套，徹底杜絕上下黑邊！
 */
export function VinylSleeve({
  track,
  isPlaying,
  badgeText,
  sizeStyle,
  interactive = false,
  onClick,
}: VinylSleeveProps) {
  const isKnownVideo = isYouTubeVideoThumbnail(track?.thumbnail);

  const candidates = useMemo(() => {
    if (!track?.thumbnail) return [];
    if (isKnownVideo) {
      return getCleanVideoThumbnailCandidates(track.thumbnail);
    }
    return [
      getOptimizedThumbnail(track.thumbnail, ThumbnailQuality.MAXRES),
      track.thumbnail,
    ];
  }, [track?.thumbnail, isKnownVideo]);

  const [candidateIdx, setCandidateIdx] = useState(0);
  const [detectedWide, setDetectedWide] = useState(false);

  useEffect(() => {
    setCandidateIdx(0);
    setDetectedWide(false);
  }, [track?.videoId, track?.thumbnail]);

  const activeUrl = candidates[candidateIdx];
  const isVideoSleeve = Boolean(track && (isKnownVideo || detectedWide));

  const advanceFallback = () => {
    setCandidateIdx((idx) =>
      idx + 1 < candidates.length ? idx + 1 : idx,
    );
  };

  const handleImageLoad = (e: React.SyntheticEvent<HTMLImageElement>) => {
    const img = e.currentTarget;
    // YouTube 對無 maxresdefault 的影片會回傳 120×90 灰底佔位圖，自動降級到 hq720 / mqdefault
    if (
      isKnownVideo &&
      img.naturalWidth <= 120 &&
      candidateIdx + 1 < candidates.length
    ) {
      advanceFallback();
      return;
    }

    if (img.naturalWidth > 0 && img.naturalHeight > 0) {
      const ratio = img.naturalWidth / img.naturalHeight;
      if (ratio > 1.18) {
        setDetectedWide(true);
      }
    }
  };

  const inner = (
    <>
      {/* Physical 33⅓ RPM Grooved Vinyl / Smoked Marble Colored Vinyl */}
      <div className="sona-disc" aria-hidden="true">
        <div className="sona-disc-spinner">
          <div className="sona-disc-label">
            {activeUrl && <img src={activeUrl} alt="" decoding="async" />}
            <div className="sona-disc-spindle" />
          </div>
        </div>
      </div>

      {/* 12-inch Sleeve: Square Album Art vs. Bespoke Cinema Edition 16:9 Film Jacket */}
      <div
        key={track?.videoId ?? "empty"}
        className={`sona-sleeve-front sona-record-enter ${isVideoSleeve ? "is-video" : ""}`}
      >
        {!activeUrl ? (
          <div className="grid h-full w-full place-items-center text-[var(--ink-3)]">
            <div className="flex flex-col items-center gap-3">
              <Disc3 size={52} strokeWidth={1.1} />
              <span className="sona-eyebrow">NO RECORD LOADED</span>
            </div>
          </div>
        ) : isVideoSleeve ? (
          <div className="sona-video-jacket">
            <div className="sona-video-jacket-top">
              <span className="sona-video-jacket-tag">
                <i className="sona-video-dot" aria-hidden="true" />
                VIDEO EDITION
              </span>
              <span className="mono text-[8.5px] tracking-[0.14em] text-[var(--ink-3)]">
                16:9
              </span>
            </div>

            <div className="sona-video-aperture">
              <img
                src={activeUrl}
                alt={track?.title ?? ""}
                decoding="async"
                onLoad={handleImageLoad}
                onError={advanceFallback}
              />
            </div>

            <div className="sona-video-jacket-foot">
              <span className="sona-video-jacket-title">
                {track?.title}
              </span>
              <span className="sona-video-jacket-artist">
                {track?.artist}
              </span>
            </div>
          </div>
        ) : (
          <img
            src={activeUrl}
            alt={track?.title ?? ""}
            decoding="async"
            onLoad={handleImageLoad}
            onError={advanceFallback}
          />
        )}
        {badgeText && <span className="sona-sleeve-badge">{badgeText}</span>}
      </div>
    </>
  );

  if (interactive) {
    return (
      <button
        type="button"
        className={`sona-vinyl-assembly ${isPlaying ? "is-playing" : ""}`}
        style={sizeStyle}
        onClick={onClick}
        aria-label={
          track ? `展開 ${track.title} 全螢幕影院舞台` : "展開全螢幕舞台"
        }
      >
        {inner}
      </button>
    );
  }

  return (
    <div
      className={`sona-vinyl-assembly pointer-events-none ${isPlaying ? "is-playing" : ""}`}
      style={sizeStyle}
    >
      {inner}
    </div>
  );
}
