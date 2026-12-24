export type ArtworkFramingMode = "square" | "pillarboxed-square" | "widescreen";

const framingCache = new Map<string, ArtworkFramingMode>();
const MAX_CACHE_ENTRIES = 120;

interface StripStats {
  r: number;
  g: number;
  b: number;
  stdDev: number;
}

function measureRectStats(
  pixels: Uint8ClampedArray,
  width: number,
  x0: number,
  x1: number,
  y0: number,
  y1: number,
): StripStats {
  let count = 0;
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let sumR2 = 0;
  let sumG2 = 0;
  let sumB2 = 0;

  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const idx = (y * width + x) * 4;
      const r = pixels[idx] ?? 0;
      const g = pixels[idx + 1] ?? 0;
      const b = pixels[idx + 2] ?? 0;
      sumR += r;
      sumG += g;
      sumB += b;
      sumR2 += r * r;
      sumG2 += g * g;
      sumB2 += b * b;
      count++;
    }
  }

  if (count === 0) {
    return { r: 0, g: 0, b: 0, stdDev: 0 };
  }

  const meanR = sumR / count;
  const meanG = sumG / count;
  const meanB = sumB / count;
  const varR = Math.max(0, sumR2 / count - meanR * meanR);
  const varG = Math.max(0, sumG2 / count - meanG * meanG);
  const varB = Math.max(0, sumB2 / count - meanB * meanB);

  return {
    r: meanR,
    g: meanG,
    b: meanB,
    stdDev: Math.sqrt((varR + varG + varB) / 3),
  };
}

function rgbDistance(a: StripStats, b: StripStats): number {
  const dr = a.r - b.r;
  const dg = a.g - b.g;
  const db = a.b - b.b;
  return Math.sqrt(dr * dr + dg * dg + db * db);
}

function cacheResult(key: string, mode: ArtworkFramingMode): ArtworkFramingMode {
  if (framingCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = framingCache.keys().next().value;
    if (oldest !== undefined) framingCache.delete(oldest);
  }
  framingCache.set(key, mode);
  return mode;
}

/**
 * 透過 64×36 離屏 Canvas 像素分析（< 0.5 ms），偵測 16:9 YouTube 縮圖中是否內嵌了
 * 置中的 1:1 專輯封面（例如 YouTube Auto-Generated "- Topic" Art Track 左右純色留邊）。
 */
export function detectArtworkFraming(
  img: HTMLImageElement,
  options?: { artist?: string; cacheKey?: string },
): ArtworkFramingMode {
  const key = options?.cacheKey || img.currentSrc || img.src;
  if (key) {
    const cached = framingCache.get(key);
    if (cached) return cached;
  }

  const natW = img.naturalWidth;
  const natH = img.naturalHeight;
  if (!natW || !natH) {
    return "square";
  }

  const ratio = natW / natH;
  if (ratio <= 1.15) {
    return key ? cacheResult(key, "square") : "square";
  }

  const isTopicChannel = Boolean(
    options?.artist && /\s*-\s*topic\s*$/i.test(options.artist),
  );

  // 只對接近 16:9 的寬圖做左右純色柱狀留邊檢測
  if (typeof document !== "undefined") {
    try {
      const W = 64;
      const H = 36;
      const canvas = document.createElement("canvas");
      canvas.width = W;
      canvas.height = H;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (ctx) {
        ctx.drawImage(img, 0, 0, W, H);
        const pixels = ctx.getImageData(0, 0, W, H).data;

        // 16:9 中置中 1:1 正方形佔 x ∈ [14, 50)，左右純色留邊各佔 0..14 與 50..64
        const leftBar = measureRectStats(pixels, W, 1, 12, 2, H - 2);
        const rightBar = measureRectStats(pixels, W, W - 12, W - 1, 2, H - 2);
        const centerArt = measureRectStats(pixels, W, 16, W - 16, 2, H - 2);

        const maxBarStd = isTopicChannel ? 20 : 14;
        const maxBarDiff = isTopicChannel ? 28 : 22;
        const barDelta = rgbDistance(leftBar, rightBar);
        const centerDiff =
          (rgbDistance(leftBar, centerArt) + rgbDistance(rightBar, centerArt)) / 2;

        const hasUniformPillarboxes =
          leftBar.stdDev <= maxBarStd &&
          rightBar.stdDev <= maxBarStd &&
          barDelta <= maxBarDiff;

        const hasDistinctCenterArt =
          centerArt.stdDev >= 14 || centerDiff >= 18;

        if (hasUniformPillarboxes && hasDistinctCenterArt) {
          return key
            ? cacheResult(key, "pillarboxed-square")
            : "pillarboxed-square";
        }

        return key ? cacheResult(key, "widescreen") : "widescreen";
      }
    } catch {
      // CORS 無法讀取像素時退回頻道啟發式判斷
    }
  }

  const fallback: ArtworkFramingMode = isTopicChannel
    ? "pillarboxed-square"
    : "widescreen";
  return key ? cacheResult(key, fallback) : fallback;
}
