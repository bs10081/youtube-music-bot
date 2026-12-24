import { useEffect, useMemo, useState } from "react";
import { Disc3 } from "lucide-react";
import {
  getCleanVideoThumbnailCandidates,
  getOptimizedThumbnail,
  isYouTubeVideoThumbnail,
  ThumbnailQuality,
} from "@/utils/thumbnail";
import {
  detectArtworkFraming,
  type ArtworkFramingMode,
} from "@/utils/artworkFraming";
import type { Track } from "@/types";

interface VinylSleeveProps {
  track: Track | null;
  isPlaying: boolean;
  badgeText?: string;
  className?: string;
  sizeStyle?: React.CSSProperties;
  interactive?: boolean;
  onClick?: () => void;
}

/**
 * SONA 12 吋黑膠／彩膠唱片總成：
 * - YouTube Music 官方正方形封面：滿版 12 吋無邊框黑膠封套
 * - YouTube 16:9 縮圖內嵌 1:1 專輯封面（例如 "- Topic" Art Track）：
 *   經 64×36 Canvas 像素偵測左右純色留邊後，精準置中裁切還原 1:1 滿版封面，
 *   並保留通透浮層「● VIDEO EDITION · 1:1」典藏識別！
 * - YouTube 真正的 16:9 寬銀幕 MV：
 *   切換為「● VIDEO EDITION · 16:9」Criterion 風格電影寬銀幕典藏封套！
 */
export function VinylSleeve({
  track,
  isPlaying,
  badgeText,
  className,
  sizeStyle,
  interactive = false,
  onClick,
}: VinylSleeveProps) {
  const isKnownVideo = isYouTubeVideoThumbnail(track?.thumbnail);
  const isTopicArtist = Boolean(
    track?.artist && /\s*-\s*topic\s*$/i.test(track.artist),
  );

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
  const [framingMode, setFramingMode] = useState<ArtworkFramingMode>(() =>
    !isKnownVideo ? "square" : isTopicArtist ? "pillarboxed-square" : "widescreen",
  );

  useEffect(() => {
    setCandidateIdx(0);
    setFramingMode(
      !isKnownVideo ? "square" : isTopicArtist ? "pillarboxed-square" : "widescreen",
    );
  }, [track?.videoId, track?.thumbnail, isKnownVideo, isTopicArtist]);

  const activeUrl = candidates[candidateIdx];
  const isVideoWidescreen = Boolean(track && framingMode === "widescreen");
  const isVideoSquare = Boolean(
    track && isKnownVideo && framingMode !== "widescreen",
  );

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

    const detected = detectArtworkFraming(img, {
      artist: track?.artist,
      cacheKey: activeUrl,
    });
    setFramingMode(detected);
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

      {/* 12-inch Sleeve:
          1. Pure Square (YouTube Music)
          2. 1:1 Full-Bleed + VIDEO EDITION 1:1 Archival Overlay (Pillarboxed YouTube Art Track)
          3. 16:9 Cinema Edition Film Jacket (True Widescreen YouTube MV) */}
      <div
        key={track?.videoId ?? "empty"}
        className={`sona-sleeve-front sona-record-enter ${
          isVideoWidescreen
            ? "is-video"
            : isVideoSquare
              ? "is-video-square"
              : ""
        }`}
      >
        {!activeUrl ? (
          <div className="grid h-full w-full place-items-center text-[var(--ink-3)]">
            <div className="flex flex-col items-center gap-3">
              <Disc3 size={52} strokeWidth={1.1} />
              <span className="sona-eyebrow">NO RECORD LOADED</span>
            </div>
          </div>
        ) : isVideoWidescreen ? (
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
                crossOrigin="anonymous"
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
        ) : isVideoSquare ? (
          <div className="sona-video-square-wrap">
            <img
              src={activeUrl}
              alt={track?.title ?? ""}
              crossOrigin="anonymous"
              decoding="async"
              onLoad={handleImageLoad}
              onError={advanceFallback}
            />
            <div className="sona-video-square-chrome" aria-hidden="true">
              <div className="sona-video-jacket-top">
                <span className="sona-video-jacket-tag is-on-art">
                  <i className="sona-video-dot" />
                  VIDEO EDITION
                </span>
                <span className="mono text-[8.5px] tracking-[0.14em] text-white/75">
                  1:1
                </span>
              </div>
              <div className="sona-video-square-foot">
                <span className="sona-video-square-title">{track?.title}</span>
                <span className="sona-video-square-artist">{track?.artist}</span>
              </div>
            </div>
          </div>
        ) : (
          <img
            src={activeUrl}
            alt={track?.title ?? ""}
            crossOrigin="anonymous"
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
        className={`sona-vinyl-assembly ${isPlaying ? "is-playing" : ""} ${className ?? ""}`}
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
      className={`sona-vinyl-assembly pointer-events-none ${isPlaying ? "is-playing" : ""} ${className ?? ""}`}
      style={sizeStyle}
    >
      {inner}
    </div>
  );
}
