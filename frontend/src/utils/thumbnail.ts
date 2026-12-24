/**
 * YouTube 縮略圖解析度級別
 */
export const ThumbnailQuality = {
  /** 120x90 */
  DEFAULT: "default",
  /** 320x180 */
  MEDIUM: "mqdefault",
  /** 480x360 */
  HIGH: "hqdefault",
  /** 640x480 */
  STANDARD: "sddefault",
  /** 1280x720 (可能不可用) */
  MAXRES: "maxresdefault",
} as const;

export type ThumbnailQuality =
  (typeof ThumbnailQuality)[keyof typeof ThumbnailQuality];

type SourceThumbnailVariant =
  | "default"
  | "mqdefault"
  | "hqdefault"
  | "sddefault"
  | "hq720"
  | "maxresdefault";

const THUMBNAIL_QUALITY_FALLBACKS: Record<ThumbnailQuality, ThumbnailQuality[]> =
  {
    [ThumbnailQuality.MAXRES]: [
      ThumbnailQuality.MAXRES,
      ThumbnailQuality.STANDARD,
      ThumbnailQuality.HIGH,
      ThumbnailQuality.MEDIUM,
      ThumbnailQuality.DEFAULT,
    ],
    [ThumbnailQuality.STANDARD]: [
      ThumbnailQuality.STANDARD,
      ThumbnailQuality.HIGH,
      ThumbnailQuality.MEDIUM,
      ThumbnailQuality.DEFAULT,
    ],
    [ThumbnailQuality.HIGH]: [
      ThumbnailQuality.HIGH,
      ThumbnailQuality.MEDIUM,
      ThumbnailQuality.DEFAULT,
    ],
    [ThumbnailQuality.MEDIUM]: [
      ThumbnailQuality.MEDIUM,
      ThumbnailQuality.DEFAULT,
    ],
    [ThumbnailQuality.DEFAULT]: [ThumbnailQuality.DEFAULT],
  };

const SOURCE_THUMBNAIL_RANK: Record<SourceThumbnailVariant, number> = {
  default: 1,
  mqdefault: 2,
  hqdefault: 3,
  sddefault: 4,
  hq720: 5,
  maxresdefault: 6,
};

const REQUESTED_THUMBNAIL_RANK: Record<ThumbnailQuality, number> = {
  [ThumbnailQuality.DEFAULT]: 1,
  [ThumbnailQuality.MEDIUM]: 2,
  [ThumbnailQuality.HIGH]: 3,
  [ThumbnailQuality.STANDARD]: 4,
  [ThumbnailQuality.MAXRES]: 6,
};

function getSourceThumbnailVariant(url: string): SourceThumbnailVariant | null {
  const match = url.match(
    /\/(default|mqdefault|hqdefault|sddefault|hq720|maxresdefault)\.(?:jpg|webp)(?:[?#].*)?$/i,
  );

  return (match?.[1]?.toLowerCase() as SourceThumbnailVariant | undefined) ?? null;
}

/**
 * 判斷縮圖是否來自 YouTube 影片縮圖（16:9 或 4:3 letterbox），而非 YouTube Music 正方形專輯封面
 */
export function isYouTubeVideoThumbnail(url: string | null | undefined): boolean {
  if (!url) return false;
  return /(?:i\.ytimg\.com|img\.youtube\.com|ytimg\.com)\/vi(?:_webp)?\//i.test(url);
}

/**
 * 取得無上下黑邊的純 16:9 YouTube 影片縮圖候選清單（maxresdefault → hq720 → mqdefault）。
 * 注意：hqdefault (480×360) 與 sddefault (640×480) 皆內嵌 4:3 上下黑邊，刻意排除於優先清單外。
 */
export function getCleanVideoThumbnailCandidates(url: string): string[] {
  if (!url) return [];

  const match = url.match(
    /(?:i\.ytimg\.com|img\.youtube\.com)\/vi(?:_webp)?\/([^/?]+)/i,
  );
  if (!match?.[1]) {
    return [url];
  }

  const videoId = match[1];
  return [
    `https://i.ytimg.com/vi/${videoId}/maxresdefault.jpg`,
    `https://i.ytimg.com/vi/${videoId}/hq720.jpg`,
    `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`,
  ];
}

/**
 * 將 YouTube 縮略圖 URL 轉換為指定解析度。
 * 為避免 hqdefault / sddefault 帶入 4:3 上下黑邊，i.ytimg 影片縮圖優先輸出純 16:9 版本。
 */
export function getHighQualityThumbnail(
  url: string,
  quality: ThumbnailQuality = ThumbnailQuality.HIGH,
): string {
  if (!url) return url;

  const youtubeVideoMatch = url.match(
    /(?:i\.ytimg\.com|img\.youtube\.com)\/vi(?:_webp)?\/([^/?]+)/i,
  );

  if (youtubeVideoMatch?.[1]) {
    const videoId = youtubeVideoMatch[1];
    // hqdefault (480x360) 與 sddefault (640x480) 皆內嵌 4:3 上下黑邊；
    // 一般卡片縮圖統一用 100% 存在且無黑邊的純 16:9 mqdefault；大圖封套由 VinylSleeve 執行 maxresdefault → hq720 → mqdefault 降級鏈
    const cleanVariant =
      quality === ThumbnailQuality.MAXRES
        ? "maxresdefault"
        : quality === ThumbnailQuality.DEFAULT
          ? "default"
          : "mqdefault";
    return `https://i.ytimg.com/vi/${videoId}/${cleanVariant}.jpg`;
  }

  return url;
}

/**
 * 針對 YouTube / YouTube Music 的縮圖 URL 做較高解析度轉換。
 * 支援標準 i.ytimg 與 lh3.googleusercontent 的 size suffix。
 */
export function getOptimizedThumbnail(
  url: string,
  quality: ThumbnailQuality = ThumbnailQuality.HIGH,
): string {
  if (!url) return url;

  const youtubeThumbnail = getHighQualityThumbnail(url, quality);
  if (youtubeThumbnail !== url) {
    return youtubeThumbnail;
  }

  if (url.includes("googleusercontent.com")) {
    const suffixPattern = /=w\d+-h\d+(-[a-z0-9-]+)?$/i;

    if (suffixPattern.test(url)) {
      if (quality === ThumbnailQuality.MAXRES) {
        return url.replace(suffixPattern, "=s1080-c-k-c0x00ffffff-no-rj");
      }

      if (quality === ThumbnailQuality.STANDARD) {
        return url.replace(suffixPattern, "=s512-c-k-c0x00ffffff-no-rj");
      }

      return url.replace(suffixPattern, "=s360-c-k-c0x00ffffff-no-rj");
    }
  }

  return url;
}

export function getOptimizedThumbnailCandidates(
  url: string,
  preferredQuality: ThumbnailQuality = ThumbnailQuality.HIGH,
): string[] {
  if (!url) {
    return [];
  }

  const generatedCandidates = THUMBNAIL_QUALITY_FALLBACKS[preferredQuality].map(
    (quality) => getOptimizedThumbnail(url, quality),
  );
  const sourceVariant = getSourceThumbnailVariant(url);
  const sourceRank = sourceVariant ? SOURCE_THUMBNAIL_RANK[sourceVariant] : 0;

  if (sourceRank <= 0) {
    return Array.from(new Set([...generatedCandidates, url].filter(Boolean)));
  }

  const higherRankCandidates: string[] = [];
  const lowerOrEqualRankCandidates: string[] = [];

  for (const candidate of generatedCandidates) {
    const candidateVariant = getSourceThumbnailVariant(candidate);
    const candidateRank = candidateVariant
      ? SOURCE_THUMBNAIL_RANK[candidateVariant]
      : REQUESTED_THUMBNAIL_RANK[preferredQuality];

    if (candidateRank > sourceRank) {
      higherRankCandidates.push(candidate);
      continue;
    }

    lowerOrEqualRankCandidates.push(candidate);
  }

  const candidates = [
    ...higherRankCandidates,
    url,
    ...lowerOrEqualRankCandidates,
  ];

  return Array.from(new Set(candidates.filter(Boolean)));
}
