import type { Track } from "../types/index.ts";

const MIN_RADIO_TRACK_DURATION_SECONDS = 45;
const MAX_RADIO_TRACK_DURATION_SECONDS = 720; // 12 分鐘以上多為串燒／直播／長影片
const DEFAULT_ARTIST_COOLDOWN_WINDOW = 3;

export interface RadioSelectionOptions {
  /** 最近已播或已在佇列尾端的歌手鍵（用於歌手冷卻窗，避免連播同歌手） */
  recentArtistKeys?: string[];
  /** 暫時播放失敗的黑名單 videoId（例如地區鎖／下架曲） */
  failedTrackIds?: Set<string>;
  /** 啟用時長異常過濾（<45s 或 >12min） */
  filterAbnormalDuration?: boolean;
  /** 優先選擇官方 YouTube Music 歌曲（含 album 或 googleusercontent 正方形封面） */
  preferOfficialMusic?: boolean;
  /** 歌手冷卻視窗大小（預設最近 3 首內不連播同歌手） */
  artistCooldownWindow?: number;
}

export function normalizeArtistKey(track: Pick<Track, "artist" | "artistId">): string {
  if (track.artistId?.trim()) {
    return `id:${track.artistId.trim().toLowerCase()}`;
  }
  const cleaned = (track.artist || "")
    .replace(/\s*-\s*Topic\s*$/i, "")
    .replace(/\s*VEVO\s*$/i, "")
    .split(/[,、&/]+/)[0]
    ?.trim()
    .toLowerCase();
  return cleaned && cleaned !== "unknown" ? `name:${cleaned}` : "";
}

export function isOfficialMusicTrack(track: Track): boolean {
  if (track.album?.id) {
    return true;
  }
  return Boolean(
    track.thumbnail && /googleusercontent\.com/i.test(track.thumbnail),
  );
}

export function isValidRadioDuration(duration: number | undefined): boolean {
  if (typeof duration !== "number" || !Number.isFinite(duration) || duration <= 0) {
    // 未知時長（例如未補齊元資料的項目）保留不誤殺
    return true;
  }
  return (
    duration >= MIN_RADIO_TRACK_DURATION_SECONDS &&
    duration <= MAX_RADIO_TRACK_DURATION_SECONDS
  );
}

/**
 * Radio Engine 2.0 智慧候選挑選器：
 * - 硬過濾：已存在佇列、200 首歷史去重、失敗黑名單、異常短片／超長串燒
 * - 軟評分：官方 YouTube Music 歌曲加權＋動態歌手冷卻窗（批次內逐首更新，避免連炸同歌手）
 */
export function selectRadioCandidates(
  tracks: Track[],
  existingTrackIds: Set<string>,
  recentTrackIds: string[],
  limit: number = 5,
  options: RadioSelectionOptions = {},
): Track[] {
  const recentTrackIdSet = new Set(recentTrackIds);
  const failedTrackIds = options.failedTrackIds;
  const filterDuration = options.filterAbnormalDuration ?? false;
  const preferOfficial = options.preferOfficialMusic ?? false;
  const cooldownWindow = options.artistCooldownWindow ?? DEFAULT_ARTIST_COOLDOWN_WINDOW;

  const seenInPool = new Set<string>();
  const eligible: Track[] = [];

  for (const track of tracks) {
    if (!track.videoId) continue;
    if (seenInPool.has(track.videoId)) continue;
    if (existingTrackIds.has(track.videoId)) continue;
    if (recentTrackIdSet.has(track.videoId)) continue;
    if (failedTrackIds?.has(track.videoId)) continue;
    if (filterDuration && !isValidRadioDuration(track.duration)) continue;

    seenInPool.add(track.videoId);
    eligible.push(track);
  }

  // 若無需多樣性評分（保留最簡行為與既有測試相容），直接依原順序回傳
  if (!preferOfficial && !options.recentArtistKeys) {
    return eligible.slice(0, limit);
  }

  const artistWindow = [...(options.recentArtistKeys ?? [])].filter(Boolean);
  const remaining = [...eligible];
  const selected: Track[] = [];

  while (selected.length < limit && remaining.length > 0) {
    const cooldownSet = new Set(artistWindow.slice(-cooldownWindow));

    let bestIndex = 0;
    let bestScore = Number.NEGATIVE_INFINITY;

    for (let i = 0; i < remaining.length; i++) {
      const candidate = remaining[i]!;
      const artistKey = normalizeArtistKey(candidate);
      const inCooldown = Boolean(artistKey && cooldownSet.has(artistKey));

      // 基礎分隨原始排序微幅遞減，保留 YouTube Music 相關性順序
      let score = 100 - i * 0.6;
      if (preferOfficial && isOfficialMusicTrack(candidate)) {
        score += 24;
      }
      if (inCooldown) {
        score -= 80;
      }

      if (score > bestScore) {
        bestScore = score;
        bestIndex = i;
      }
    }

    const [picked] = remaining.splice(bestIndex, 1);
    if (!picked) break;
    selected.push(picked);

    const pickedArtist = normalizeArtistKey(picked);
    if (pickedArtist) {
      artistWindow.push(pickedArtist);
    }
  }

  return selected;
}

export function pushRecentTrackId(
  recentTrackIds: string[],
  videoId: string,
  limit: number = 200,
): string[] {
  return [videoId, ...recentTrackIds.filter((id) => id !== videoId)].slice(
    0,
    limit,
  );
}
