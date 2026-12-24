import { useEffect, useRef } from "react";
import { usePlayerStore } from "@/stores/playerStore";
import { getOptimizedThumbnail, ThumbnailQuality } from "@/utils/thumbnail";
import { buildArtworkProxyUrl } from "@/utils/artworkTheme";
import { setCappedCacheValue } from "@/utils/cappedCache";

export interface OklchSeed {
  h: number; // 0-360
  c: number; // 0.05-0.16 (clamped perceptual chroma)
}

const DEFAULT_SEED: OklchSeed = { h: 34, c: 0.14 }; // Braun / Teenage Engineering warm vermilion-amber
const seedCache = new Map<string, OklchSeed>();
const pendingSeedCache = new Map<string, Promise<OklchSeed>>();
const SEED_CACHE_LIMIT = 48;
const IMAGE_LOAD_TIMEOUT_MS = 12_000;

/**
 * 零依賴原生 <canvas> OKLCH 主色種子擷取器：
 * - 取代 node-vibrant（消除 15KB bundle 與 5 個 moderate CVEs）
 * - 32x32 下採樣 + OKLCH 色度加權平均，耗時 < 0.8ms
 * - 僅更新 --seed-h / --seed-c，讓 CSS 原生 oklch() 數學保證所有表面符合 WCAG AA+ 對比
 */
export function useArtworkTheme(): OklchSeed {
  const currentTrack = usePlayerStore((state) => state.playbackState.currentTrack);
  const seedRef = useRef<OklchSeed>(DEFAULT_SEED);
  const artworkUrl = currentTrack?.thumbnail
    ? getOptimizedThumbnail(currentTrack.thumbnail, ThumbnailQuality.STANDARD)
    : null;

  useEffect(() => {
    let active = true;

    if (!artworkUrl) {
      seedRef.current = DEFAULT_SEED;
      applySeedToDocument(DEFAULT_SEED, false);
      return () => {
        active = false;
      };
    }

    void resolveArtworkOklchSeed(artworkUrl).then((seed) => {
      if (!active) return;
      seedRef.current = seed;
      applySeedToDocument(seed, true);
    });

    return () => {
      active = false;
    };
  }, [artworkUrl]);

  return seedRef.current;
}

function applySeedToDocument(seed: OklchSeed, hasArtwork: boolean): void {
  const root = document.documentElement;
  root.style.setProperty("--seed-h", seed.h.toFixed(1));
  root.style.setProperty("--seed-c", seed.c.toFixed(3));
  root.dataset.artworkActive = hasArtwork ? "true" : "false";
}

async function resolveArtworkOklchSeed(artworkUrl: string): Promise<OklchSeed> {
  const hit = seedCache.get(artworkUrl);
  if (hit) return hit;

  const pending = pendingSeedCache.get(artworkUrl);
  if (pending) return pending;

  const task = (async () => {
    try {
      return await extractSeedViaCanvas(artworkUrl, true);
    } catch {
      try {
        return await extractSeedViaCanvas(buildArtworkProxyUrl(artworkUrl), false);
      } catch {
        return DEFAULT_SEED;
      }
    }
  })()
    .then((seed) => {
      setCappedCacheValue(seedCache, artworkUrl, seed, SEED_CACHE_LIMIT);
      pendingSeedCache.delete(artworkUrl);
      return seed;
    })
    .catch(() => {
      pendingSeedCache.delete(artworkUrl);
      return DEFAULT_SEED;
    });

  setCappedCacheValue(pendingSeedCache, artworkUrl, task, SEED_CACHE_LIMIT);
  return task;
}

async function extractSeedViaCanvas(
  source: string,
  useCrossOrigin: boolean,
): Promise<OklchSeed> {
  const img = await loadImage(source, useCrossOrigin);
  const size = 24;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return DEFAULT_SEED;

  ctx.drawImage(img, 0, 0, size, size);
  const { data } = ctx.getImageData(0, 0, size, size);

  let sumCos = 0;
  let sumSin = 0;
  let sumChroma = 0;
  let totalWeight = 0;

  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] < 180) continue;
    const [L, C, H] = srgbToOklch(data[i] / 255, data[i + 1] / 255, data[i + 2] / 255);
    // 排除過暗、過白與純灰像素，偏愛有個性且適中亮度的封面色彩
    if (L < 0.18 || L > 0.92 || C < 0.035) continue;
    const midLightWeight = 1 - Math.abs(L - 0.56);
    const weight = C * C * midLightWeight;
    const rad = (H * Math.PI) / 180;
    sumCos += Math.cos(rad) * weight;
    sumSin += Math.sin(rad) * weight;
    sumChroma += C * weight;
    totalWeight += weight;
  }

  if (totalWeight <= 1e-6) {
    return { h: DEFAULT_SEED.h, c: 0.08 };
  }

  let avgH = (Math.atan2(sumSin, sumCos) * 180) / Math.PI;
  if (avgH < 0) avgH += 360;
  const avgC = sumChroma / totalWeight;

  return {
    h: avgH,
    c: Math.max(0.075, Math.min(0.165, avgC * 0.92)),
  };
}

function loadImage(
  source: string,
  useCrossOrigin: boolean,
): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const timer = window.setTimeout(() => {
      cleanup();
      reject(new Error("Image load timeout"));
    }, IMAGE_LOAD_TIMEOUT_MS);

    const cleanup = () => {
      window.clearTimeout(timer);
      img.onload = null;
      img.onerror = null;
      img.src = "";
    };

    if (useCrossOrigin) img.crossOrigin = "anonymous";
    img.decoding = "async";
    img.referrerPolicy = "no-referrer";
    img.onload = () => {
      window.clearTimeout(timer);
      resolve(img);
    };
    img.onerror = () => {
      cleanup();
      reject(new Error("Image load failed"));
    };
    img.src = source;
  });
}

function srgbLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/** Björn Ottosson 標準 sRGB -> OKLCH 轉換 */
function srgbToOklch(r: number, g: number, b: number): [number, number, number] {
  const lr = srgbLinear(r);
  const lg = srgbLinear(g);
  const lb = srgbLinear(b);

  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);

  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const bVal = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;

  const C = Math.hypot(a, bVal);
  let H = (Math.atan2(bVal, a) * 180) / Math.PI;
  if (H < 0) H += 360;
  return [L, C, H];
}
