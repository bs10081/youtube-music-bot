import type { LyricLine } from "../types/index.ts";
import { parseLrc } from "../utils/lrc.ts";
import { log } from "../utils/logger.ts";

const PROVIDER_TIMEOUT_MS = 6_000;

/**
 * 常用繁→簡字形對照表，用於跨華語／日語曲庫（如網易雲、酷狗）比對候選歌名與歌手。
 */
const TC_TO_SC_MAP: Record<string, string> = {
  後: "后", 來: "来", 們: "们", 著: "着", 愛: "爱", 說: "说", 夢: "梦",
  讓: "让", 這: "这", 為: "为", 與: "与", 時: "时", 聽: "听", 開: "开",
  關: "关", 見: "见", 誰: "谁", 飛: "飞", 點: "点", 無: "无", 裡: "里",
  過: "过", 還: "还", 遠: "远", 風: "风", 雲: "云", 華: "华", 樂: "乐",
  淚: "泪", 紅: "红", 藍: "蓝", 書: "书", 話: "话", 語: "语", 詞: "词",
  聲: "声", 響: "响", 靜: "静", 動: "动", 記: "记", 憶: "忆", 總: "总",
  會: "会", 沒: "没", 對: "对", 錯: "错", 給: "给", 從: "从", 當: "当",
  經: "经", 個: "个", 樣: "样", 麼: "么", 嗎: "吗", 麗: "丽", 黃: "黄",
  國: "国", 臺: "台", 灣: "湾", 體: "体", 實: "实", 際: "际", 寫: "写",
  畫: "画", 變: "变", 邊: "边", 進: "进", 退: "退", 連: "连", 續: "续",
  斷: "断", 絕: "绝", 獨: "独", 離: "离", 歸: "归", 雙: "双", 隻: "只",
  歡: "欢", 難: "难", 傷: "伤", 痛: "痛", 願: "愿", 認: "认",
  識: "识", 謝: "谢", 問: "问", 題: "题", 滿: "满", 溫: "温", 暖: "暖",
  陽: "阳", 陰: "阴", 輕: "轻", 重: "重", 終: "终", 於: "于", 頭: "头",
  發: "发", 覺: "觉", 擁: "拥", 抱: "抱", 掙: "挣", 脫: "脱", 執: "执",
  戀: "恋", 塵: "尘", 煙: "烟", 燈: "灯", 滅: "灭", 燒: "烧", 燦: "灿",
  爛: "烂", 碎: "碎", 殘: "残", 舊: "旧", 歲: "岁", 節: "节", 氣: "气",
};

export interface CleanedTrackQuery {
  title: string;
  artist: string;
  duration?: number;
}

export interface MultiSourceLyricsResult {
  lines: LyricLine[];
  provider: "lrclib" | "lrclib-search" | "netease" | "kugou" | "plain" | "none";
}

function foldTraditionalToSimplified(text: string): string {
  let out = "";
  for (const ch of text) {
    out += TC_TO_SC_MAP[ch] ?? ch;
  }
  return out;
}

function normalizeForCompare(text: string): string {
  return foldTraditionalToSimplified(text.normalize("NFKC").toLowerCase())
    .replace(/[\s\p{P}\p{S}]+/gu, "")
    .trim();
}

function diceSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) {
    return a.includes(b) || b.includes(a) ? 0.8 : 0;
  }

  const bigramsA = new Map<string, number>();
  for (let i = 0; i < a.length - 1; i++) {
    const bg = a.slice(i, i + 2);
    bigramsA.set(bg, (bigramsA.get(bg) ?? 0) + 1);
  }

  let overlap = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const bg = b.slice(i, i + 2);
    const count = bigramsA.get(bg) ?? 0;
    if (count > 0) {
      overlap++;
      bigramsA.set(bg, count - 1);
    }
  }

  return (2 * overlap) / (a.length - 1 + (b.length - 1));
}

function cleanArtistName(rawArtist: string): string {
  return rawArtist
    .replace(/\s*-\s*Topic\s*$/i, "")
    .replace(/\s*VEVO\s*$/i, "")
    .replace(/\s*(Official(\s+Artist)?(\s+Channel)?|Music\s+Channel)\s*$/i, "")
    .replace(/\s*官方頻道\s*$/i, "")
    .trim();
}

function cleanTrackTitle(rawTitle: string): string {
  return rawTitle
    // 移除常見 MV / 官方 / 畫質 / 歌詞括號雜訊
    .replace(
      /\s*[\(\[【「][^)\]】」]*(?:official\s*(?:music\s*)?(?:video|mv|audio|lyric(?:s)?)|music\s*video|\bmv\b|lyric(?:s)?\s*video|4k|hd|hq|remaster(?:ed)?|公式|完整版|歌詞版|高音質|動態歌詞)[^)\]】」]*[\)\]】」]/gi,
      "",
    )
    .replace(/\s*[\(\[](?:feat\.?|ft\.?|featuring)\s+[^\)\]]+[\)\]]/gi, "")
    .replace(/\s+(?:feat\.?|ft\.?)\s+.+$/i, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/**
 * 清理 YouTube 曲名與頻道雜訊，提升第三方歌詞庫命中率：
 * - 去除 `- Topic` / `VEVO` / `Official Music Video` / `[MV]` / `【公式】`
 * - 處理 `Artist - Title` 影片標題格式（例如 `Rick Astley - Never Gonna Give You Up (Official MV)`）
 */
export function normalizeTrackForLyrics(
  rawTitle: string,
  rawArtist: string,
  duration?: number,
): CleanedTrackQuery {
  let artist = cleanArtistName(rawArtist);
  let title = cleanTrackTitle(rawTitle);

  // 處理 YouTube 影片常見的 "歌手 - 歌名" 標題
  const dashMatch = title.match(/^([^|–—-]{2,40})\s+[-–—]\s+(.{2,})$/);
  if (dashMatch?.[1] && dashMatch[2]) {
    const left = dashMatch[1].trim();
    const right = dashMatch[2].trim();
    const normLeft = normalizeForCompare(left);
    const normArtist = normalizeForCompare(artist);
    if (
      !normArtist ||
      normArtist === "unknown" ||
      normLeft === normArtist ||
      normLeft.includes(normArtist) ||
      normArtist.includes(normLeft)
    ) {
      title = right;
      if (!artist || artist.toLowerCase() === "unknown") {
        artist = left;
      }
    }
  }

  // 處理 "A-Lin [ 後來的我們 Here, After, Us ]" 這類方括號內含真實歌名的華語 MV 標題
  const bracketTitle = rawTitle.match(/\[\s*([^\[\]]{2,40})\s*\]/);
  if (
    bracketTitle?.[1] &&
    (title.includes("|") || title.length > 36) &&
    !/mv|official|4k|hd|audio|live/i.test(bracketTitle[1])
  ) {
    const extracted = bracketTitle[1].trim();
    // 優先取中文字段（如 "後來的我們 Here, After, Us" -> "後來的我們"）
    const cjkLead = extracted.match(/^([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}0-9\s]{2,24})/u);
    title = (cjkLead?.[1] || extracted).trim();
  }

  return {
    title: title || rawTitle.trim(),
    artist: artist || rawArtist.trim(),
    ...(typeof duration === "number" && Number.isFinite(duration) && duration > 0
      ? { duration: Math.round(duration) }
      : {}),
  };
}

function scoreLyricsCandidate(
  query: CleanedTrackQuery,
  candidate: {
    title: string;
    artists: string[];
    durationSec?: number;
  },
): number {
  const qTitle = normalizeForCompare(query.title);
  const cTitle = normalizeForCompare(candidate.title);
  if (!qTitle || !cTitle) return 0;

  const titleSim = diceSimilarity(qTitle, cTitle);
  const exactTitle = qTitle === cTitle;
  const minTitleLen = Math.min(qTitle.length, cTitle.length);
  const maxTitleLen = Math.max(qTitle.length, cTitle.length);
  const titleContained =
    minTitleLen >= 2 &&
    minTitleLen / maxTitleLen >= 0.55 &&
    (cTitle.includes(qTitle) || qTitle.includes(cTitle));

  if (!exactTitle && !titleContained && titleSim < 0.62) {
    return 0;
  }

  // 時長驗證：若雙方皆有有效時長，差距超過 14 秒直接淘汰（避免抓到同名不同歌或剪輯版）
  let durationScore = 0.2;
  if (
    query.duration &&
    candidate.durationSec &&
    candidate.durationSec > 0
  ) {
    const diff = Math.abs(query.duration - candidate.durationSec);
    if (diff > 14) {
      return 0;
    }
    durationScore = diff <= 3 ? 0.35 : diff <= 7 ? 0.25 : 0.12;
  }

  // 歌手比對
  const qArtist = normalizeForCompare(query.artist);
  let artistSim = 0;
  if (qArtist && qArtist !== "unknown") {
    for (const art of candidate.artists) {
      const cArt = normalizeForCompare(art);
      if (!cArt) continue;
      if (cArt === qArtist || cArt.includes(qArtist) || qArtist.includes(cArt)) {
        artistSim = 1;
        break;
      }
      artistSim = Math.max(artistSim, diceSimilarity(qArtist, cArt));
    }
  }

  // 防止「歌名部分重疊但歌手完全不符」的誤配（例如：捂著心跳 vs 張葉蕾《心跳》）
  const artistMatched = artistSim >= 0.45;
  const exactTitleAndCloseDuration =
    exactTitle &&
    Boolean(
      query.duration &&
        candidate.durationSec &&
        Math.abs(query.duration - candidate.durationSec) <= 5,
    );

  if (!artistMatched && !exactTitleAndCloseDuration) {
    return 0;
  }

  return (exactTitle ? 1 : titleSim) * 0.5 + artistSim * 0.35 + durationScore;
}

function parsePlainLyrics(plain: string): LyricLine[] {
  return plain
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((text) => ({ time: -1, text }));
}

function hasValidSyncedLyrics(lines: LyricLine[]): boolean {
  return lines.filter((line) => line.time >= 0 && line.text.trim().length > 0).length >= 2;
}

async function fetchLrclibExact(
  query: CleanedTrackQuery,
): Promise<{ synced: LyricLine[]; plain: LyricLine[]; transientError: boolean }> {
  const params = new URLSearchParams({
    track_name: query.title,
    artist_name: query.artist,
    ...(query.duration ? { duration: String(query.duration) } : {}),
  });

  const response = await fetch(
    `https://lrclib.net/api/get?${params.toString()}`,
    { signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS) },
  );

  if (!response.ok) {
    if (response.status === 404) {
      return { synced: [], plain: [], transientError: false };
    }
    return { synced: [], plain: [], transientError: true };
  }

  const data = (await response.json()) as {
    syncedLyrics?: string | null;
    plainLyrics?: string | null;
  };

  const synced = data.syncedLyrics ? parseLrc(data.syncedLyrics) : [];
  const plain = data.plainLyrics ? parsePlainLyrics(data.plainLyrics) : [];
  return { synced, plain, transientError: false };
}

async function fetchLrclibSearch(
  query: CleanedTrackQuery,
): Promise<{ synced: LyricLine[]; plain: LyricLine[] }> {
  try {
    const params = new URLSearchParams({
      track_name: query.title,
      ...(query.artist && query.artist.toLowerCase() !== "unknown"
        ? { artist_name: query.artist }
        : {}),
    });

    const response = await fetch(
      `https://lrclib.net/api/search?${params.toString()}`,
      { signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS) },
    );

    if (!response.ok) {
      return { synced: [], plain: [] };
    }

    const items = (await response.json()) as Array<{
      trackName?: string;
      artistName?: string;
      duration?: number;
      syncedLyrics?: string | null;
      plainLyrics?: string | null;
    }>;

    if (!Array.isArray(items) || items.length === 0) {
      return { synced: [], plain: [] };
    }

    let bestSynced: { score: number; lines: LyricLine[] } | null = null;
    let bestPlain: { score: number; lines: LyricLine[] } | null = null;

    for (const item of items.slice(0, 12)) {
      if (!item.trackName) continue;
      const score = scoreLyricsCandidate(query, {
        title: item.trackName,
        artists: item.artistName ? [item.artistName] : [],
        durationSec: item.duration,
      });
      if (score <= 0) continue;

      if (item.syncedLyrics) {
        const parsed = parseLrc(item.syncedLyrics);
        if (hasValidSyncedLyrics(parsed) && (!bestSynced || score > bestSynced.score)) {
          bestSynced = { score, lines: parsed };
        }
      }

      if (item.plainLyrics && (!bestPlain || score > bestPlain.score)) {
        const parsedPlain = parsePlainLyrics(item.plainLyrics);
        if (parsedPlain.length >= 2) {
          bestPlain = { score, lines: parsedPlain };
        }
      }
    }

    return {
      synced: bestSynced?.lines ?? [],
      plain: bestPlain?.lines ?? [],
    };
  } catch {
    return { synced: [], plain: [] };
  }
}

async function fetchNetEaseLyrics(query: CleanedTrackQuery): Promise<LyricLine[]> {
  try {
    const keyword =
      query.artist && query.artist.toLowerCase() !== "unknown"
        ? `${query.title} ${query.artist}`
        : query.title;

    const searchRes = await fetch(
      `https://music.163.com/api/search/get/web?s=${encodeURIComponent(keyword)}&type=1&limit=6`,
      {
        headers: {
          "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
          Referer: "https://music.163.com/",
        },
        signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
      },
    );

    if (!searchRes.ok) return [];
    const searchJson = (await searchRes.json()) as {
      result?: {
        songs?: Array<{
          id?: number;
          name?: string;
          duration?: number;
          artists?: Array<{ name?: string }>;
        }>;
      };
    };

    const songs = searchJson.result?.songs ?? [];
    let bestSong: { id: number; score: number } | null = null;

    for (const song of songs) {
      if (!song.id || !song.name) continue;
      const score = scoreLyricsCandidate(query, {
        title: song.name,
        artists: (song.artists ?? [])
          .map((a) => a.name ?? "")
          .filter(Boolean),
        durationSec: song.duration ? song.duration / 1000 : undefined,
      });
      if (score > 0 && (!bestSong || score > bestSong.score)) {
        bestSong = { id: song.id, score };
      }
    }

    if (!bestSong) return [];

    const lyricRes = await fetch(
      `https://music.163.com/api/song/lyric?id=${bestSong.id}&lv=1&tv=-1`,
      {
        headers: {
          "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
          Referer: "https://music.163.com/",
        },
        signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
      },
    );

    if (!lyricRes.ok) return [];
    const lyricJson = (await lyricRes.json()) as {
      lrc?: { lyric?: string };
    };

    const rawLrc = lyricJson.lrc?.lyric;
    if (!rawLrc) return [];
    const parsed = parseLrc(rawLrc);
    return hasValidSyncedLyrics(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function fetchKugouLyrics(query: CleanedTrackQuery): Promise<LyricLine[]> {
  try {
    const keyword =
      query.artist && query.artist.toLowerCase() !== "unknown"
        ? `${query.artist} - ${query.title}`
        : query.title;

    const params = new URLSearchParams({
      ver: "1",
      man: "yes",
      client: "mobi",
      keyword,
      ...(query.duration ? { duration: String(query.duration * 1000) } : {}),
    });

    const searchRes = await fetch(
      `https://krcs.kugou.com/search?${params.toString()}`,
      { signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS) },
    );

    if (!searchRes.ok) return [];
    const searchJson = (await searchRes.json()) as {
      candidates?: Array<{
        id?: string;
        accesskey?: string;
        song?: string;
        singer?: string;
        duration?: number;
        score?: number;
      }>;
    };

    const candidates = searchJson.candidates ?? [];
    let bestCandidate: { id: string; accesskey: string; score: number } | null =
      null;

    for (const cand of candidates.slice(0, 6)) {
      if (!cand.id || !cand.accesskey || !cand.song) continue;
      const score = scoreLyricsCandidate(query, {
        title: cand.song,
        artists: cand.singer ? cand.singer.split(/[、,&/]+/) : [],
        durationSec: cand.duration ? cand.duration / 1000 : undefined,
      });
      if (score > 0 && (!bestCandidate || score > bestCandidate.score)) {
        bestCandidate = {
          id: cand.id,
          accesskey: cand.accesskey,
          score,
        };
      }
    }

    if (!bestCandidate) return [];

    const dlRes = await fetch(
      `https://lyrics.kugou.com/download?ver=1&client=pc&id=${encodeURIComponent(bestCandidate.id)}&accesskey=${encodeURIComponent(bestCandidate.accesskey)}&fmt=lrc&charset=utf8`,
      { signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS) },
    );

    if (!dlRes.ok) return [];
    const dlJson = (await dlRes.json()) as { content?: string };
    if (!dlJson.content) return [];

    const decoded = Buffer.from(dlJson.content, "base64").toString("utf8");
    const parsed = parseLrc(decoded);
    return hasValidSyncedLyrics(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * 多來源第三方歌詞擷取管線（全免費免金鑰）：
 * L1 LRCLIB 精準 → L2 LRCLIB 模糊 → L3 網易雲（日文/同人/華語極強） → L4 酷狗（華語極強） → L5 純文字靜態歌詞備援
 */
export async function fetchMultiSourceLyrics(
  rawTrackName: string,
  rawArtistName: string,
  duration?: number,
): Promise<MultiSourceLyricsResult> {
  const query = normalizeTrackForLyrics(rawTrackName, rawArtistName, duration);
  let fallbackPlain: LyricLine[] = [];

  // 1. LRCLIB Exact (/api/get)
  const exact = await fetchLrclibExact(query);
  if (exact.transientError) {
    throw new Error("LRCLIB upstream transient error");
  }
  if (exact.synced.length > 0) {
    return { lines: exact.synced, provider: "lrclib" };
  }
  if (exact.plain.length > 0) {
    fallbackPlain = exact.plain;
  }

  // 2. LRCLIB Fuzzy Search (/api/search)
  const fuzzy = await fetchLrclibSearch(query);
  if (fuzzy.synced.length > 0) {
    return { lines: fuzzy.synced, provider: "lrclib-search" };
  }
  if (fallbackPlain.length === 0 && fuzzy.plain.length > 0) {
    fallbackPlain = fuzzy.plain;
  }

  // 3. NetEase Cloud Music (極高 J-Pop / 同人 / 華語命中率)
  const netease = await fetchNetEaseLyrics(query);
  if (netease.length > 0) {
    log.info("Lyrics matched via NetEase Cloud Music", {
      title: query.title,
      artist: query.artist,
      lines: netease.length,
    });
    return { lines: netease, provider: "netease" };
  }

  // 4. Kugou Lyrics (華語 / 台灣流行極高命中率)
  const kugou = await fetchKugouLyrics(query);
  if (kugou.length > 0) {
    log.info("Lyrics matched via Kugou", {
      title: query.title,
      artist: query.artist,
      lines: kugou.length,
    });
    return { lines: kugou, provider: "kugou" };
  }

  // 5. Plain Lyrics Fallback (無時間軸靜態歌詞，仍比空白畫面好)
  if (fallbackPlain.length > 0) {
    log.info("Falling back to static plain lyrics", {
      title: query.title,
      lines: fallbackPlain.length,
    });
    return { lines: fallbackPlain, provider: "plain" };
  }

  return { lines: [], provider: "none" };
}
