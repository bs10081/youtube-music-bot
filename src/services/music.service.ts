import { Innertube, Log, UniversalCache } from "youtubei.js";
import { spawn } from "node:child_process";
import type {
  AlbumDetails,
  ArtistDetails,
  ArtistSection,
  DiscoverCollectionItem,
  DiscoverItem,
  DiscoverTrackItem,
  PlaylistDetails,
  Track,
  TrackAlbum,
  LyricLine,
  StreamUrlResult,
  SearchResult,
  TrackSearchResult,
  CollectionSearchResult,
  SearchCollectionKind,
} from "../types/index.ts";
import { log } from "../utils/logger.ts";
import { join } from "node:path";
import { existsSync, mkdirSync } from "node:fs";
import {
  getYtDlpCommandTimeoutMs,
  getYtDlpCliArgs,
  getYtDlpDualStreamCliArgs,
  getYtDlpExecutable,
  getYtDlpFailureHint,
  getYtDlpM4aCliArgs,
  getYtDlpMetadataArgs,
  parseYtDlpDualStreamOutput,
  parseYtDlpStreamUrlOutput,
  resolveStreamCacheExpiresAt,
} from "../utils/ytdlp.ts";
import { isWebStreamFeatureEnabled } from "./web-audio-stream.service.ts";
import { __resetAppCacheStoreForTests, getAppCacheStore } from "./app-db.ts";
import { fetchMultiSourceLyrics } from "./lyrics.service.ts";
import {
  parseYouTubeUrl,
  type ParsedYouTubeUrl,
  type ParsedYouTubeCollection,
} from "../utils/youtube-url.ts";

// 確保緩存目錄存在
const cacheDir = join(process.cwd(), ".cache", "youtubei");
if (!existsSync(cacheDir)) {
  mkdirSync(cacheDir, { recursive: true });
}

// 初始化 YouTube 客戶端（單例 + 併發去重，避免多請求同時重複初始化）
let ytClient: Innertube | null = null;
let ytClientInFlight: Promise<Innertube> | null = null;

async function getClient() {
  if (ytClient) {
    return ytClient;
  }

  if (ytClientInFlight) {
    return ytClientInFlight;
  }

  ytClientInFlight = (async () => {
    Log.setLevel(Log.Level.ERROR);
    log.info("Initializing YouTube client");

    // 抽流已由混合抽流管線處理，不下載無用的 base.js player（初始化快 3.1x）
    const client = await Innertube.create({
      retrieve_player: false,
      cache: new UniversalCache(true, cacheDir),
    });

    ytClient = client;
    log.info("YouTube client initialized", {
      retrievePlayer: false,
    });
    return client;
  })().finally(() => {
    ytClientInFlight = null;
  });

  return ytClientInFlight;
}

type MixPanelThumbnail =
  | string
  | Array<{ url?: string | null; width?: number | null; height?: number | null }>
  | {
      contents?: Array<{
        url?: string | null;
        width?: number | null;
        height?: number | null;
      }>;
    }
  | null
  | undefined;

type MixPanelItem = {
  video_id?: string;
  id?: string;
  title?: string | { text?: string };
  artists?: Array<{
    name?: string;
    channel_id?: string;
    endpoint?: { payload?: { browseId?: string } };
  }>;
  author?:
    | string
    | {
        name?: string;
        channel_id?: string;
        endpoint?: { payload?: { browseId?: string } };
      };
  album?: { id?: string; name?: string };
  thumbnail?: MixPanelThumbnail;
  thumbnails?: MixPanelThumbnail;
  duration?: number | { seconds?: number };
};

type MusicItemArtist = {
  name?: string;
  channel_id?: string;
  id?: string;
  endpoint?: { payload?: { browseId?: string } };
};

type MusicItemAlbum = {
  id?: string;
  name?: string;
};

type MusicItemThumbnail =
  | string
  | {
      contents?: Array<{ url?: string | null }>;
    }
  | null;

type MusicSearchItem = {
  id?: string;
  title?: string;
  artists?: MusicItemArtist[];
  album?: MusicItemAlbum;
  duration?: number | { seconds?: number };
  thumbnail?: MusicItemThumbnail;
};

type SearchVideoItem = {
  id?: string;
  video_id?: string;
  title?: string | { text?: string };
  author?: string | { name?: string };
  duration?: number | { seconds?: number };
  thumbnails?: Array<{ url?: string }>;
};

type ThumbnailLike =
  | Array<{ url?: string | null }>
  | {
      contents?: Array<{ url?: string | null }>;
    }
  | null
  | undefined;

type YtDlpEntry = {
  id?: string;
  url?: string;
  title?: string;
  uploader?: string;
  channel?: string;
  artist?: string;
  duration?: number;
  thumbnail?: string;
  thumbnails?: Array<{ url?: string | null }>;
};

type YtDlpMetadata = {
  id?: string;
  title?: string;
  uploader?: string;
  channel?: string;
  artist?: string;
  creator?: string;
  playlist_uploader?: string;
  album?: string;
  thumbnail?: string;
  thumbnails?: Array<{ url?: string | null }>;
  entries?: Array<YtDlpEntry | null>;
  playlist_count?: number | string;
};

type MusicEntityArtist = {
  name?: string;
  channel_id?: string;
  endpoint?: {
    payload?: {
      browseId?: string;
    };
  };
};

function getMixTrackArtistName(item: MixPanelItem): string {
  if (Array.isArray(item.artists)) {
    const names = item.artists
      .map((artist) => artist?.name?.trim())
      .filter((name): name is string => Boolean(name));

    if (names.length > 0) {
      return names.join(", ");
    }
  }

  if (typeof item.author === "string" && item.author.trim()) {
    return item.author;
  }

  if (
    typeof item.author === "object" &&
    typeof item.author?.name === "string" &&
    item.author.name.trim()
  ) {
    return item.author.name;
  }

  return "Unknown";
}

function getMixTrackArtistId(item: MixPanelItem): string | undefined {
  if (Array.isArray(item.artists)) {
    for (const artist of item.artists) {
      const id =
        artist?.channel_id?.trim() ||
        artist?.endpoint?.payload?.browseId?.trim();
      if (id && id.startsWith("UC")) {
        return id;
      }
    }
  }

  if (typeof item.author === "object" && item.author) {
    const id =
      item.author.channel_id?.trim() ||
      item.author.endpoint?.payload?.browseId?.trim();
    if (id && id.startsWith("UC")) {
      return id;
    }
  }

  return undefined;
}

function getMixTrackThumbnail(
  item: MixPanelItem,
  videoId: string,
): string {
  const extractBest = (
    src: MixPanelThumbnail,
  ): string | undefined => {
    if (!src) return undefined;
    if (typeof src === "string") return src.trim() || undefined;
    const list = Array.isArray(src) ? src : src.contents;
    if (!Array.isArray(list) || list.length === 0) return undefined;

    const valid = list.filter(
      (entry): entry is { url: string; width?: number | null; height?: number | null } =>
        typeof entry?.url === "string" && entry.url.trim().length > 0,
    );
    if (valid.length === 0) return undefined;

    const sized = valid.filter(
      (entry) =>
        typeof entry.width === "number" &&
        typeof entry.height === "number" &&
        entry.width > 0 &&
        entry.height > 0,
    );
    if (sized.length > 0) {
      return [...sized].sort(
        (a, b) => (b.width! * b.height!) - (a.width! * a.height!),
      )[0]!.url.trim();
    }

    return valid[valid.length - 1]!.url.trim();
  };

  return (
    extractBest(item.thumbnail) ??
    extractBest(item.thumbnails) ??
    `https://img.youtube.com/vi/${videoId}/mqdefault.jpg`
  );
}

export function normalizeMixTracks(
  contents: unknown[],
  seedVideoId: string,
  limit: number,
): Track[] {
  const tracks: Track[] = [];
  const seen = new Set<string>([seedVideoId]);

  for (const item of contents) {
    const video = item as MixPanelItem;
    const itemVideoId = video.video_id || video.id;

    if (!itemVideoId || seen.has(itemVideoId)) {
      continue;
    }

    const title =
      typeof video.title === "string" ? video.title : video.title?.text;
    if (!title || !title.trim()) {
      continue;
    }

    const duration =
      typeof video.duration === "number"
        ? video.duration
        : video.duration?.seconds || 0;

    const artistId = getMixTrackArtistId(video);
    const album =
      video.album?.id?.trim() && video.album?.name?.trim()
        ? { id: video.album.id.trim(), name: video.album.name.trim() }
        : undefined;

    const normalized: Track = {
      videoId: itemVideoId,
      title,
      artist: getMixTrackArtistName(video),
      duration,
      thumbnail: getMixTrackThumbnail(video, itemVideoId),
      ...(artistId ? { artistId } : {}),
      ...(album ? { album } : {}),
    };

    seen.add(itemVideoId);
    tracks.push(normalized);

    if (tracks.length >= limit) {
      break;
    }
  }

  return tracks;
}

function getDurationSeconds(
  duration: number | { seconds?: number } | undefined,
): number {
  if (typeof duration === "number") {
    return duration;
  }

  return duration?.seconds || 0;
}

function getThumbnailUrl(
  thumbnail: MusicItemThumbnail | undefined,
  fallbackUrl?: string,
): string | undefined {
  if (typeof thumbnail === "string" && thumbnail.trim()) {
    return thumbnail;
  }

  if (!thumbnail || typeof thumbnail !== "object") {
    return fallbackUrl;
  }

  const url = thumbnail.contents
    ?.find((item: { url?: string | null }) => item?.url?.trim())
    ?.url?.trim();
  return url || fallbackUrl;
}

function getAlbumSummary(album: MusicItemAlbum | undefined): TrackAlbum | undefined {
  const albumId = album?.id?.trim();
  const albumName = album?.name?.trim();

  if (!albumId || !albumName) {
    return undefined;
  }

  return {
    id: albumId,
    name: albumName,
  };
}

export function normalizeMusicSearchItem(item: MusicSearchItem): Track | null {
  const videoId = item.id?.trim();

  if (!videoId) {
    return null;
  }

  const fallbackThumbnail = `https://img.youtube.com/vi/${videoId}/mqdefault.jpg`;

  const artistId = getItemArtistId(item.artists);

  return {
    videoId,
    title: item.title || "Unknown",
    artist: getItemArtistName(item.artists),
    ...(artistId ? { artistId } : {}),
    duration: getDurationSeconds(item.duration),
    thumbnail: getThumbnailUrl(item.thumbnail, fallbackThumbnail),
    album: getAlbumSummary(item.album),
  };
}

function getItemArtistId(
  artists: MusicItemArtist[] | undefined,
): string | undefined {
  if (!artists) return undefined;
  for (const artist of artists) {
    const id =
      artist?.channel_id?.trim() ||
      artist?.id?.trim() ||
      artist?.endpoint?.payload?.browseId?.trim();
    if (id) return id;
  }
  return undefined;
}

function getItemArtistName(
  artists: MusicItemArtist[] | undefined,
  fallback: string = "Unknown",
): string {
  const names = artists
    ?.map((artist) => artist?.name?.trim())
    .filter((name): name is string => Boolean(name));

  if (names && names.length > 0) {
    return names.join(", ");
  }

  return fallback;
}

function getHeaderText(value: unknown): string | undefined {
  if (typeof value === "string") {
    const normalized = value.trim();
    return normalized.length > 0 ? normalized : undefined;
  }

  if (value && typeof value === "object") {
    const maybeText = value as {
      text?: unknown;
      toString?: () => string;
    };

    if (typeof maybeText.text === "string") {
      const normalized = maybeText.text.trim();
      if (normalized.length > 0) {
        return normalized;
      }
    }

    if (typeof maybeText.toString === "function") {
      const normalized = maybeText.toString().trim();
      if (normalized.length > 0 && normalized !== "[object Object]") {
        return normalized;
      }
    }
  }

  return undefined;
}

function getHeaderAuthorName(header: unknown): string | undefined {
  if (!header || typeof header !== "object") {
    return undefined;
  }

  const authorName = (header as { author?: { name?: string } }).author?.name;
  if (typeof authorName !== "string") {
    return undefined;
  }

  const normalized = authorName.trim();
  return normalized.length > 0 ? normalized : undefined;
}

function getBrowseIdFromEndpointLike(value: unknown): string | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }

  const directBrowseId = (value as { browseId?: unknown }).browseId;
  if (typeof directBrowseId === "string" && directBrowseId.trim()) {
    return directBrowseId.trim();
  }

  const endpointBrowseId = (
    value as {
      endpoint?: {
        payload?: {
          browseId?: unknown;
        };
      };
      navigationEndpoint?: {
        browseEndpoint?: {
          browseId?: unknown;
        };
      };
    }
  ).endpoint?.payload?.browseId;
  if (typeof endpointBrowseId === "string" && endpointBrowseId.trim()) {
    return endpointBrowseId.trim();
  }

  const navigationBrowseId = (
    value as {
      endpoint?: {
        payload?: {
          browseId?: unknown;
        };
      };
      navigationEndpoint?: {
        browseEndpoint?: {
          browseId?: unknown;
        };
      };
    }
  ).navigationEndpoint?.browseEndpoint?.browseId;
  if (typeof navigationBrowseId === "string" && navigationBrowseId.trim()) {
    return navigationBrowseId.trim();
  }

  return undefined;
}

function getArtistReferenceFromEntity(
  value: unknown,
): { name?: string; id?: string } {
  if (!value || typeof value !== "object") {
    return {};
  }

  return {
    name:
      getHeaderText((value as { name?: unknown }).name) ||
      getHeaderText(
        value as {
          title?: unknown;
          text?: unknown;
        },
      ),
    id: getBrowseIdFromEndpointLike(value),
  };
}

function pickArtistReference(
  ...references: Array<{ name?: string; id?: string }>
): { name?: string; id?: string } {
  for (const reference of references) {
    if (reference.name || reference.id) {
      return reference;
    }
  }

  return {};
}

function getPrimaryArtistReference(
  artists: Array<MusicEntityArtist | null | undefined> | undefined,
  fallback: { name?: string; id?: string } = {},
): { name?: string; id?: string } {
  for (const artist of artists || []) {
    const name = getHeaderText(artist?.name);
    const id = getBrowseIdFromEndpointLike(artist);

    if (name || id) {
      return {
        name,
        id,
      };
    }
  }

  return fallback;
}

function getAlbumHeaderArtistReference(
  header: unknown,
): { name?: string; id?: string } {
  if (!header || typeof header !== "object") {
    return {};
  }

  const authorReference = getArtistReferenceFromEntity(
    (header as { author?: unknown }).author,
  );
  if (authorReference.name || authorReference.id) {
    return authorReference;
  }

  const straplineReference = getArtistReferenceFromEntity(
    (header as {
      strapline_text_one?: unknown;
      straplineTextOne?: unknown;
    }).strapline_text_one,
  );
  if (straplineReference.name || straplineReference.id) {
    return straplineReference;
  }

  return getArtistReferenceFromEntity(
    (header as {
      strapline_text_one?: unknown;
      straplineTextOne?: unknown;
    }).straplineTextOne,
  );
}

function getAlbumHeaderArtistName(header: unknown): string | undefined {
  return getAlbumHeaderArtistReference(header).name;
}

function getHeaderThumbnailUrl(header: unknown): string | undefined {
  if (!header || typeof header !== "object") {
    return undefined;
  }

  const withThumbnail = header as {
    thumbnail?: { contents?: Array<{ url?: string }> } | null;
    thumbnails?: Array<{ url?: string }>;
  };

  const responsiveThumbnail = getThumbnailFromList(withThumbnail.thumbnail);
  if (responsiveThumbnail) {
    return responsiveThumbnail;
  }

  const detailThumbnail = getThumbnailFromList(withThumbnail.thumbnails);
  return detailThumbnail || undefined;
}

function getThumbnailFromList(
  thumbnails: ThumbnailLike,
  fallbackUrl?: string,
): string | undefined {
  if (!thumbnails) {
    return fallbackUrl;
  }

  if (Array.isArray(thumbnails)) {
    const validThumbnails = thumbnails.filter((item) => item?.url?.trim());

    if (validThumbnails.length === 0) {
      return fallbackUrl;
    }

    const sizedThumbnails = validThumbnails.filter(
      (item) =>
        typeof item === "object" &&
        item !== null &&
        "width" in item &&
        "height" in item &&
        Number.isFinite((item as { width?: number | null }).width) &&
        Number.isFinite((item as { height?: number | null }).height),
    );

    const thumbnailUrl =
      sizedThumbnails.length > 0
        ? [...sizedThumbnails]
            .sort((left, right) => {
              const leftArea =
                Number((left as { width?: number | null }).width) *
                Number((left as { height?: number | null }).height);
              const rightArea =
                Number((right as { width?: number | null }).width) *
                Number((right as { height?: number | null }).height);
              return rightArea - leftArea;
            })[0]
            ?.url?.trim()
        : [...validThumbnails].reverse()[0]?.url?.trim();

    return thumbnailUrl || fallbackUrl;
  }

  return getThumbnailUrl(thumbnails, fallbackUrl);
}

function createArtistTrackItem(track: Track): DiscoverTrackItem {
  return {
    kind: "track",
    id: track.videoId,
    title: track.title,
    artist: track.artist,
    artistId: track.artistId,
    thumbnail: track.thumbnail,
    duration: track.duration,
    presentation:
      track.album?.id || track.album?.name
        ? "song"
        : track.thumbnail && /(?:i\.ytimg\.com|img\.youtube\.com|ytimg\.com\/vi\/)/iu.test(track.thumbnail)
          ? "video"
          : "song",
    track,
  };
}

function createArtistCollectionItem(input: {
  kind: "album" | "playlist";
  id: string;
  title: string;
  artist: string;
  artistId?: string;
  thumbnail?: string;
  trackCount?: number;
  subtitle?: string;
}): DiscoverCollectionItem {
  return {
    kind: input.kind,
    id: input.id,
    title: input.title,
    artist: input.artist,
    artistId: input.artistId,
    thumbnail: input.thumbnail,
    trackCount: input.trackCount,
    subtitle: input.subtitle,
  };
}

function normalizeArtistSectionId(title: string, index: number): string {
  return `artist-${title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-")}-${index}`;
}

function normalizeArtistSectionItem(
  item: any,
  fallbackArtist: { name: string; id?: string },
): DiscoverItem | null {
  const itemType = getHeaderText(item?.item_type || item?.itemType)?.toLowerCase();
  const title = getHeaderText(item?.title) || getHeaderText(item?.name);
  const id = getHeaderText(item?.id);

  if (!title || !id) {
    return null;
  }

  const thumbnail =
    getThumbnailFromList(item?.thumbnail, undefined) ||
    getThumbnailFromList(item?.thumbnails, undefined);

  if (
    itemType === "song" ||
    itemType === "video" ||
    itemType === "non_music_track"
  ) {
    const artistReference = pickArtistReference(
      getPrimaryArtistReference(item?.artists),
      getPrimaryArtistReference(item?.authors),
      getArtistReferenceFromEntity(item?.author),
    );
    const track: Track = {
      videoId: id,
      title,
      artist: artistReference.name || fallbackArtist.name || "Unknown",
      artistId: artistReference.id || fallbackArtist.id,
      duration: getDurationSeconds(item?.duration),
      thumbnail: thumbnail || getVideoThumbnail(id),
      album:
        item?.album?.id && item?.album?.name
          ? {
              id: item.album.id,
              name: item.album.name,
            }
          : undefined,
    };

    return createArtistTrackItem(track);
  }

  if (itemType === "album" || itemType === "playlist") {
    const authorReference = pickArtistReference(
      getPrimaryArtistReference(item?.artists),
      getArtistReferenceFromEntity(item?.author),
    );
    const subtitle = [
      getHeaderText(item?.subtitle),
      getHeaderText(item?.year),
    ]
      .filter((value, index, values) => Boolean(value) && values.indexOf(value) === index)
      .join(" • ");

    return createArtistCollectionItem({
      kind: itemType,
      id,
      title,
      artist: authorReference.name || fallbackArtist.name || "Unknown",
      artistId: authorReference.id || fallbackArtist.id,
      thumbnail,
      trackCount: parseCountValue(item?.item_count),
      subtitle: subtitle || undefined,
    });
  }

  return null;
}

function normalizeArtistSection(
  section: any,
  index: number,
  fallbackArtist: { name: string; id?: string },
): ArtistSection | null {
  const title = getHeaderText(section?.header?.title) || getHeaderText(section?.title);
  if (!title) {
    return null;
  }

  const items = (section?.contents || [])
    .map((item: any) => normalizeArtistSectionItem(item, fallbackArtist))
    .filter((item: DiscoverItem | null): item is DiscoverItem => Boolean(item));

  if (items.length === 0) {
    return null;
  }

  return {
    id: normalizeArtistSectionId(title, index),
    title,
    subtitle:
      getHeaderText(section?.header?.strapline) ||
      getHeaderText(section?.bottom_text),
    items,
  };
}

function getAuthorName(
  value: unknown,
  fallback: string = "Unknown",
): string {
  const textValue = getHeaderText(value);
  if (textValue) {
    return textValue;
  }

  if (typeof value === "string") {
    const normalized = value.trim();
    return normalized.length > 0 ? normalized : fallback;
  }

  if (value && typeof value === "object") {
    const maybeAuthor = value as {
      name?: unknown;
      toString?: () => string;
    };

    if (typeof maybeAuthor.name === "string" && maybeAuthor.name.trim()) {
      return maybeAuthor.name.trim();
    }

    if (typeof maybeAuthor.toString === "function") {
      const normalized = maybeAuthor.toString().trim();
      if (normalized.length > 0 && normalized !== "[object Object]") {
        return normalized;
      }
    }
  }

  return fallback;
}

function getCollectionArtistFromSubtitle(value: unknown): string | undefined {
  const subtitle = getHeaderText(value);
  if (!subtitle) {
    return undefined;
  }

  const candidate = subtitle.split(/\s*[•·]\s*/)[0]?.trim();
  if (!candidate) {
    return undefined;
  }

  if (/^\d+(\s*(首|首歌曲|songs?|tracks?|videos?|items?))?$/i.test(candidate)) {
    return undefined;
  }

  return candidate;
}

export function resolveCollectionArtist(input: {
  kind: SearchCollectionKind;
  author?: unknown;
  subtitle?: unknown;
  metadataArtist?: string;
  metadataUploader?: string;
  metadataChannel?: string;
  metadataCreator?: string;
  metadataPlaylistUploader?: string;
  fallbackTrackArtist?: string;
}): string {
  const candidates = [
    getAuthorName(input.author, ""),
    input.metadataArtist?.trim(),
    input.metadataUploader?.trim(),
    input.metadataChannel?.trim(),
    input.metadataCreator?.trim(),
    input.metadataPlaylistUploader?.trim(),
    getCollectionArtistFromSubtitle(input.subtitle),
  ];

  for (const candidate of candidates) {
    if (candidate && candidate !== "Unknown") {
      return candidate;
    }
  }

  if (
    input.kind === "mix" &&
    input.fallbackTrackArtist &&
    input.fallbackTrackArtist !== "Unknown"
  ) {
    return input.fallbackTrackArtist;
  }

  return "Unknown";
}

function getVideoThumbnail(videoId: string): string {
  return `https://img.youtube.com/vi/${videoId}/mqdefault.jpg`;
}

function toTrackSearchResult(track: Track): TrackSearchResult {
  return {
    kind: "track",
    id: track.videoId,
    title: track.title,
    artist: track.artist,
    thumbnail: track.thumbnail,
    duration: track.duration,
    track,
  };
}

function toCollectionSearchResult(input: {
  kind: SearchCollectionKind;
  id: string;
  title: string;
  artist: string;
  thumbnail?: string;
  trackCount: number;
  tracks: Track[];
  truncated: boolean;
  subtitle?: string;
}): CollectionSearchResult {
  return {
    kind: input.kind,
    id: input.id,
    title: input.title,
    artist: input.artist,
    thumbnail: input.thumbnail,
    trackCount: input.trackCount,
    tracks: input.tracks,
    truncated: input.truncated,
    subtitle: input.subtitle,
  };
}

function normalizeSearchVideo(video: SearchVideoItem): Track | null {
  const videoId = video.id?.trim() || video.video_id?.trim();
  if (!videoId) {
    return null;
  }

  return {
    videoId,
    title:
      typeof video.title === "string"
        ? video.title
        : getHeaderText(video.title) || "Unknown",
    artist: getAuthorName(video.author),
    duration: getDurationSeconds(video.duration),
    thumbnail: getThumbnailFromList(video.thumbnails, getVideoThumbnail(videoId)),
  };
}

function normalizePlaylistTrack(
  item: {
    id?: string;
    title?: unknown;
    author?: unknown;
    thumbnails?: Array<{ url?: string | null }>;
    duration?: { seconds?: number };
    is_playable?: boolean;
  },
  fallbackAlbum?: TrackAlbum,
): Track | null {
  const videoId = item.id?.trim();
  if (!videoId || item.is_playable === false) {
    return null;
  }

  return {
    videoId,
    title: getHeaderText(item.title) || "Unknown",
    artist: getAuthorName(item.author),
    duration: item.duration?.seconds || 0,
    thumbnail: getThumbnailFromList(item.thumbnails, getVideoThumbnail(videoId)),
    album: fallbackAlbum,
  };
}

function normalizeTrackFromBasicInfo(info: unknown, fallbackVideoId: string): Track {
  const basicInfo = (info as {
    basic_info?: {
      id?: string;
      title?: string;
      author?: string;
      duration?: number;
      channel?: { name?: string | null } | null;
      thumbnail?: Array<{ url?: string | null }>;
    };
  }).basic_info;

  const videoId = basicInfo?.id?.trim() || fallbackVideoId;
  const fallbackThumbnail = getVideoThumbnail(videoId);

  return {
    videoId,
    title: basicInfo?.title?.trim() || "Unknown",
    artist:
      basicInfo?.author?.trim() ||
      basicInfo?.channel?.name?.trim() ||
      "Unknown",
    duration: basicInfo?.duration || 0,
    thumbnail: getThumbnailFromList(basicInfo?.thumbnail, fallbackThumbnail),
  };
}

function normalizeTrackFromYtDlpEntry(
  entry: YtDlpEntry,
  fallbackAlbum?: TrackAlbum,
): Track | null {
  const parsedUrl = entry.url?.trim() ? parseYouTubeUrl(entry.url.trim()) : null;
  const videoId = entry.id?.trim() || parsedUrl?.videoId;
  if (!videoId) {
    return null;
  }

  return {
    videoId,
    title: entry.title?.trim() || "Unknown",
    artist:
      entry.artist?.trim() ||
      entry.uploader?.trim() ||
      entry.channel?.trim() ||
      "Unknown",
    duration: entry.duration || 0,
    thumbnail:
      entry.thumbnail?.trim() ||
      getThumbnailFromList(entry.thumbnails, getVideoThumbnail(videoId)),
    album: fallbackAlbum,
  };
}

function parseCountValue(value: string | number | undefined): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }

  if (typeof value !== "string") {
    return undefined;
  }

  const digits = value.replace(/[^\d]/g, "");
  if (!digits) {
    return undefined;
  }

  const count = Number.parseInt(digits, 10);
  return Number.isFinite(count) ? count : undefined;
}

function dedupeSearchResults(results: SearchResult[]): SearchResult[] {
  const seen = new Set<string>();
  const deduped: SearchResult[] = [];

  for (const result of results) {
    const key = `${result.kind}:${result.id}`;
    if (seen.has(key)) {
      continue;
    }

    seen.add(key);
    deduped.push(result);
  }

  return deduped;
}

const SEARCH_CACHE_MAX_ENTRIES = 200;
const SEARCH_CACHE_TTL_MS = 10 * 60 * 1000;
const LYRICS_CACHE_MAX_ENTRIES = 400;
const LYRICS_FOUND_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const LYRICS_NOT_FOUND_TTL_MS = 24 * 60 * 60 * 1000;
const STREAM_CACHE_MAX_ENTRIES = 300;
const INNERTUBE_PLAYER_ENDPOINT =
  "https://www.youtube.com/youtubei/v1/player?prettyPrint=false";
const INNERTUBE_FASTPATH_COOLDOWN_MS = 15 * 60 * 1000;
const INNERTUBE_FASTPATH_MAX_FAILURES = 3;
const YOUTUBE_VIDEO_ID_PATTERN = /^[A-Za-z0-9_-]{11}$/;

type InnerTubeClientSpec = {
  name: "IOS" | "ANDROID_VR";
  clientName: string;
  clientVersion: string;
  userAgent: string;
  osName?: string;
  osVersion?: string;
  deviceModel?: string;
};

const INNERTUBE_FASTPATH_CLIENTS: readonly InnerTubeClientSpec[] = [
  {
    name: "IOS",
    clientName: "IOS",
    clientVersion: "20.10.4",
    userAgent:
      "com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)",
    osName: "iPhone",
    osVersion: "18.3.2.22D82",
    deviceModel: "iPhone16,2",
  },
  {
    name: "ANDROID_VR",
    clientName: "ANDROID_VR",
    clientVersion: "1.61.48",
    userAgent:
      "com.google.android.apps.youtube.vr.oculus/1.61.48 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip",
    osName: "Android",
    osVersion: "12L",
    deviceModel: "Quest 3",
  },
];

type InnerTubeAdaptiveFormat = {
  itag?: number;
  url?: string;
  mimeType?: string;
  bitrate?: number;
  averageBitrate?: number;
  audioQuality?: string;
  isDrc?: boolean;
  loudnessDb?: number;
};

type InnerTubePlayerPayload = {
  playabilityStatus?: { status?: string; reason?: string };
  streamingData?: { adaptiveFormats?: InnerTubeAdaptiveFormat[] };
  playerConfig?: {
    audioConfig?: {
      loudnessDb?: number;
      perceptualLoudnessDb?: number;
      trackAbsoluteLoudnessLkfs?: number;
    };
  };
};

function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function parseCodecFromMime(mimeType: string | undefined): string | undefined {
  if (!mimeType) return undefined;
  const codecMatch = /codecs="([^"]+)"/i.exec(mimeType);
  if (codecMatch?.[1]) {
    const raw = codecMatch[1].toLowerCase();
    if (raw.includes("opus")) return "OPUS";
    if (raw.includes("mp4a")) return "AAC";
    return raw.toUpperCase();
  }
  if (mimeType.includes("webm")) return "OPUS";
  if (mimeType.includes("mp4")) return "AAC";
  return undefined;
}

function resolveLoudnessLkfs(
  audioConfig:
    | {
        loudnessDb?: number;
        perceptualLoudnessDb?: number;
        trackAbsoluteLoudnessLkfs?: number;
      }
    | undefined,
): { loudnessLkfs: number | null; loudnessDb: number | null } {
  const loudnessDb =
    typeof audioConfig?.loudnessDb === "number" &&
    Number.isFinite(audioConfig.loudnessDb)
      ? audioConfig.loudnessDb
      : null;

  if (
    typeof audioConfig?.trackAbsoluteLoudnessLkfs === "number" &&
    Number.isFinite(audioConfig.trackAbsoluteLoudnessLkfs)
  ) {
    return {
      loudnessLkfs: audioConfig.trackAbsoluteLoudnessLkfs,
      loudnessDb,
    };
  }

  if (
    typeof audioConfig?.perceptualLoudnessDb === "number" &&
    Number.isFinite(audioConfig.perceptualLoudnessDb)
  ) {
    return {
      loudnessLkfs: audioConfig.perceptualLoudnessDb,
      loudnessDb,
    };
  }

  if (loudnessDb !== null) {
    // YouTube loudnessDb 是相對於 -14 LUFS 的偏移量
    return {
      loudnessLkfs: -14 + loudnessDb,
      loudnessDb,
    };
  }

  return { loudnessLkfs: null, loudnessDb: null };
}

function selectBestAudioFormat(
  formats: InnerTubeAdaptiveFormat[],
): InnerTubeAdaptiveFormat | null {
  const directAudio = formats.filter(
    (fmt) =>
      typeof fmt.url === "string" &&
      fmt.url.startsWith("https://") &&
      typeof fmt.mimeType === "string" &&
      fmt.mimeType.startsWith("audio/"),
  );

  if (directAudio.length === 0) {
    return null;
  }

  // 優先非 DRC，再依 opus 優先與高碼率排序
  const nonDrc = directAudio.filter((fmt) => !fmt.isDrc);
  const pool = nonDrc.length > 0 ? nonDrc : directAudio;

  return (
    [...pool].sort((left, right) => {
      const leftOpus = left.mimeType?.includes("opus") ? 1 : 0;
      const rightOpus = right.mimeType?.includes("opus") ? 1 : 0;
      if (leftOpus !== rightOpus) {
        return rightOpus - leftOpus;
      }
      const leftRate = left.averageBitrate ?? left.bitrate ?? 0;
      const rightRate = right.averageBitrate ?? right.bitrate ?? 0;
      return rightRate - leftRate;
    })[0] ?? null
  );
}

export type YtDlpCommandResult = {
  stdout: string;
  stderr: string;
};

export type YtDlpCommandErrorDetails = {
  executable: string;
  args: string[];
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  cause?: unknown;
};

export class YtDlpCommandError extends Error {
  readonly details: YtDlpCommandErrorDetails;

  constructor(message: string, details: YtDlpCommandErrorDetails) {
    super(message);
    this.name = "YtDlpCommandError";
    this.details = details;
  }
}

class MusicService {
  private searchCache = new Map<
    string,
    { results: SearchResult[]; expiresAt: number }
  >();
  private lyricsCache = new Map<
    string,
    { lines: LyricLine[]; expiresAt: number }
  >();
  private lyricsInFlight = new Map<string, Promise<LyricLine[]>>();
  private streamUrlCache = new Map<
    string,
    { result: StreamUrlResult; expiresAt: number }
  >();
  private streamUrlInFlight = new Map<string, Promise<StreamUrlResult>>();
  private loudnessCache = new Map<
    string,
    { loudnessLkfs: number | null; loudnessDb: number | null }
  >();
  private loudnessInFlight = new Map<
    string,
    Promise<{ loudnessLkfs: number | null; loudnessDb: number | null }>
  >();
  private fastPathConsecutiveFailures = 0;
  private fastPathDisabledUntil = 0;
  private fastPathBreakerRestored = false;

  async search(query: string, limit: number = 20): Promise<SearchResult[]> {
    const normalizedQuery = query.trim();
    const cacheKey = `${normalizedQuery}:${limit}`;
    const collectionTrackLimit = 200;

    const cachedSearch = this.searchCache.get(cacheKey);
    if (cachedSearch && cachedSearch.expiresAt > Date.now()) {
      return cachedSearch.results;
    }
    if (cachedSearch) {
      this.searchCache.delete(cacheKey);
    }

    try {
      const parsedUrl = parseYouTubeUrl(normalizedQuery);
      if (parsedUrl) {
        const resolvedResults = await this.resolveUrlSearch(
          parsedUrl,
          collectionTrackLimit,
        );
        if (resolvedResults.length > 0) {
          setBoundedMap(
            this.searchCache,
            cacheKey,
            {
              results: resolvedResults,
              expiresAt: Date.now() + SEARCH_CACHE_TTL_MS,
            },
            SEARCH_CACHE_MAX_ENTRIES,
          );
          log.info("URL search completed", {
            query: normalizedQuery,
            resultCount: resolvedResults.length,
          });
          return resolvedResults;
        }

        log.warn("URL search resolution returned no results, falling back to keyword search", {
          query: normalizedQuery,
        });
      }

      const keywordResults = await this.searchByKeyword(normalizedQuery, limit);
      setBoundedMap(
        this.searchCache,
        cacheKey,
        {
          results: keywordResults,
          expiresAt: Date.now() + SEARCH_CACHE_TTL_MS,
        },
        SEARCH_CACHE_MAX_ENTRIES,
      );
      log.info("Search completed", {
        query: normalizedQuery,
        resultCount: keywordResults.length,
      });
      return keywordResults;
    } catch (error) {
      log.error("Search failed", {
        error: error instanceof Error ? error.message : String(error),
        query: normalizedQuery,
      });
      return [];
    }
  }

  private async searchByKeyword(
    query: string,
    limit: number,
  ): Promise<SearchResult[]> {
    const yt = await getClient();
    const tracks: Track[] = [];
    const musicSearch = await yt.music.search(query, { type: "song" });
    const contents = (musicSearch as { songs?: { contents?: unknown[] } }).songs?.contents || [];

    for (const item of contents) {
      const normalizedTrack = normalizeMusicSearchItem(item as MusicSearchItem);
      if (!normalizedTrack) {
        continue;
      }

      tracks.push(normalizedTrack);
    }

    if (tracks.length === 0) {
      const search = await yt.search(query);
      const videos = (search as { videos?: SearchVideoItem[] }).videos || [];

      for (const video of videos) {
        const normalizedTrack = normalizeSearchVideo(video);
        if (!normalizedTrack) {
          continue;
        }

        tracks.push(normalizedTrack);
      }
    }

    return tracks.slice(0, limit).map(toTrackSearchResult);
  }

  private async resolveUrlSearch(
    parsedUrl: ParsedYouTubeUrl,
    limit: number,
  ): Promise<SearchResult[]> {
    const results: SearchResult[] = [];

    if (parsedUrl.videoId) {
      const track = await this.getTrackByVideoId(parsedUrl.videoId);
      if (track) {
        results.push(toTrackSearchResult(track));
      }
    }

    if (parsedUrl.collection) {
      const collection = await this.getCollectionSearchResult(
        parsedUrl.collection,
        parsedUrl.url,
        limit,
      );

      if (collection) {
        results.push(collection);
      }
    }

    return dedupeSearchResults(results);
  }

  private async getTrackByVideoId(videoId: string): Promise<Track | null> {
    try {
      const yt = await getClient();
      const info = await yt.getBasicInfo(videoId);
      return normalizeTrackFromBasicInfo(info, videoId);
    } catch (error) {
      log.warn("Failed to resolve track via youtubei.js, trying yt-dlp metadata fallback", {
        error: error instanceof Error ? error.message : String(error),
        videoId,
      });

      try {
        const youtubeUrl = `https://www.youtube.com/watch?v=${videoId}`;
        const metadata = await this.getYtDlpMetadata(youtubeUrl, {
          noPlaylist: true,
        });
        return normalizeTrackFromYtDlpEntry(metadata);
      } catch (fallbackError) {
        log.error("Failed to resolve track metadata", {
          error:
            fallbackError instanceof Error
              ? fallbackError.message
              : String(fallbackError),
          videoId,
        });
        return null;
      }
    }
  }

  private async getCollectionSearchResult(
    collection: ParsedYouTubeCollection,
    url: string,
    limit: number,
  ): Promise<CollectionSearchResult | null> {
    if (collection.kind === "album" && collection.browseId) {
      const album = await this.getAlbum(collection.browseId);
      if (album && album.tracks.length > 0) {
        const tracks = album.tracks.slice(0, limit);
        return toCollectionSearchResult({
          kind: "album",
          id: collection.id,
          title: album.title,
          artist: album.artist,
          thumbnail: album.thumbnail,
          trackCount: album.tracks.length,
          tracks,
          truncated: album.tracks.length > limit,
          subtitle: album.trackSummary || album.subtitle,
        });
      }
    }

    if (collection.playlistId) {
      const playlistResult = await this.getPlaylistSearchResult(
        collection.playlistId,
        collection.kind,
        limit,
      );

      if (playlistResult) {
        return playlistResult;
      }
    }

    return this.getCollectionSearchResultViaYtDlp(url, collection.kind, limit);
  }

  private async getPlaylistSearchResult(
    playlistId: string,
    kind: SearchCollectionKind,
    limit: number,
  ): Promise<CollectionSearchResult | null> {
    try {
      const yt = await getClient();
      const playlist = await yt.getPlaylist(playlistId);
      const info = playlist.info as {
        title?: unknown;
        author?: unknown;
        thumbnails?: Array<{ url?: string | null }>;
        total_items?: string | number;
        subtitle?: unknown;
      };
      const title = getHeaderText(info.title) || "Unknown Playlist";
      const fallbackAlbum =
        kind === "album"
          ? {
              id: playlistId,
              name: title,
            }
          : undefined;
      const tracks = playlist.items
        .map((item) => normalizePlaylistTrack(item as unknown as {
          id?: string;
          title?: unknown;
          author?: unknown;
          thumbnails?: Array<{ url?: string | null }>;
          duration?: { seconds?: number };
          is_playable?: boolean;
        }, fallbackAlbum))
        .filter((track): track is Track => Boolean(track));

      if (tracks.length === 0) {
        return null;
      }

      const totalCount = parseCountValue(info.total_items) ?? tracks.length;
      const limitedTracks = tracks.slice(0, limit);
      const truncated =
        playlist.has_continuation || totalCount > limit || tracks.length > limit;

      return toCollectionSearchResult({
        kind,
        id: playlistId,
        title,
        artist: resolveCollectionArtist({
          kind,
          author: info.author,
          subtitle: info.subtitle,
          fallbackTrackArtist: limitedTracks[0]?.artist,
        }),
        thumbnail: getThumbnailFromList(info.thumbnails, limitedTracks[0]?.thumbnail),
        trackCount: Math.max(totalCount, limitedTracks.length),
        tracks: limitedTracks,
        truncated,
        subtitle: getHeaderText(info.subtitle),
      });
    } catch (error) {
      log.warn("Failed to resolve collection via youtubei.js playlist API", {
        error: error instanceof Error ? error.message : String(error),
        kind,
        playlistId,
      });
      return null;
    }
  }

  private async getCollectionSearchResultViaYtDlp(
    url: string,
    kind: SearchCollectionKind,
    limit: number,
  ): Promise<CollectionSearchResult | null> {
    try {
      const metadata = await this.getYtDlpMetadata(url, {
        flatPlaylist: true,
        maxPlaylistItems: limit,
      });
      const title = metadata.title?.trim() || "Unknown Collection";
      const collectionId = metadata.id?.trim() || url;
      const fallbackAlbum =
        kind === "album"
          ? {
              id: collectionId,
              name: title,
            }
          : undefined;
      const tracks = (metadata.entries || [])
        .map((entry) => (entry ? normalizeTrackFromYtDlpEntry(entry, fallbackAlbum) : null))
        .filter((track): track is Track => Boolean(track));

      if (tracks.length === 0) {
        return null;
      }

      const totalCount = parseCountValue(metadata.playlist_count) ?? tracks.length;
      return toCollectionSearchResult({
        kind,
        id: collectionId,
        title,
        artist: resolveCollectionArtist({
          kind,
          metadataArtist: metadata.artist,
          metadataUploader: metadata.uploader,
          metadataChannel: metadata.channel,
          metadataCreator: metadata.creator,
          metadataPlaylistUploader: metadata.playlist_uploader,
          fallbackTrackArtist: tracks[0]?.artist,
        }),
        thumbnail:
          metadata.thumbnail?.trim() ||
          getThumbnailFromList(metadata.thumbnails, tracks[0]?.thumbnail),
        trackCount: Math.max(totalCount, tracks.length),
        tracks,
        truncated: totalCount > tracks.length,
        subtitle: kind === "album" ? metadata.album?.trim() : undefined,
      });
    } catch (error) {
      log.error("Failed to resolve collection metadata via yt-dlp", {
        error: error instanceof Error ? error.message : String(error),
        kind,
        url,
      });
      return null;
    }
  }

  async getLyrics(
    trackName: string,
    artistName: string,
    duration?: number,
  ): Promise<LyricLine[]> {
    const cacheKey = `v2:${trackName.trim().toLowerCase()}::${artistName.trim().toLowerCase()}`;
    const now = Date.now();

    const memoryHit = this.lyricsCache.get(cacheKey);
    if (memoryHit && memoryHit.expiresAt > now) {
      return memoryHit.lines;
    }
    if (memoryHit) {
      this.lyricsCache.delete(cacheKey);
    }

    const persistentHit = getAppCacheStore().get<LyricLine[]>(
      "lyrics",
      cacheKey,
      now,
    );
    if (persistentHit) {
      setBoundedMap(
        this.lyricsCache,
        cacheKey,
        { lines: persistentHit.value, expiresAt: persistentHit.expiresAt },
        LYRICS_CACHE_MAX_ENTRIES,
      );
      return persistentHit.value;
    }

    const inFlight = this.lyricsInFlight.get(cacheKey);
    if (inFlight) {
      return inFlight;
    }

    const request = (async (): Promise<LyricLine[]> => {
      try {
        const result = await fetchMultiSourceLyrics(
          trackName,
          artistName,
          duration,
        );
        const lyrics = result.lines;
        const expiresAt =
          Date.now() +
          (lyrics.length > 0 ? LYRICS_FOUND_TTL_MS : LYRICS_NOT_FOUND_TTL_MS);

        setBoundedMap(
          this.lyricsCache,
          cacheKey,
          { lines: lyrics, expiresAt },
          LYRICS_CACHE_MAX_ENTRIES,
        );
        getAppCacheStore().set("lyrics", cacheKey, lyrics, { expiresAt });
        log.info("Lyrics loaded", {
          trackName,
          provider: result.provider,
          lines: lyrics.length,
        });
        return lyrics;
      } catch (error) {
        // 5xx / 429 為暫時錯誤，絕不寫入負快取以免永久喪失歌詞
        log.error("Failed to fetch lyrics", {
          error: error instanceof Error ? error.message : String(error),
          trackName,
        });
        return [];
      } finally {
        this.lyricsInFlight.delete(cacheKey);
      }
    })();

    this.lyricsInFlight.set(cacheKey, request);
    return request;
  }

  async getAlbum(albumId: string): Promise<AlbumDetails | null> {
    try {
      const yt = await getClient();
      const album = await yt.music.getAlbum(albumId);
      const title = getHeaderText(album.header?.title) || "Unknown Album";
      const headerArtistReference = getAlbumHeaderArtistReference(album.header);
      const headerArtist = headerArtistReference.name;
      const albumThumbnail = getHeaderThumbnailUrl(album.header);
      const tracks: Track[] = [];

      for (const item of album.contents as MusicSearchItem[]) {
        const videoId = item.id?.trim();

        if (!videoId) {
          continue;
        }

        const normalizedTrack: Track = {
          videoId,
          title: getHeaderText(item.title) || "Unknown",
          artist: getItemArtistName(item.artists, headerArtist || "Unknown"),
          artistId: headerArtistReference.id,
          duration: getDurationSeconds(item.duration),
          thumbnail:
            albumThumbnail ||
            getThumbnailUrl(item.thumbnail) ||
            `https://img.youtube.com/vi/${videoId}/mqdefault.jpg`,
          album: getAlbumSummary(item.album) ?? {
            id: albumId,
            name: title,
          },
        };

        tracks.push(normalizedTrack);
      }

      const albumArtist =
        headerArtist ||
        tracks.find((track) => track.artist !== "Unknown")?.artist ||
        "Unknown";

      return {
        id: albumId,
        title,
        artist: albumArtist,
        artistId: headerArtistReference.id,
        subtitle: getHeaderText(album.header?.subtitle),
        trackSummary: getHeaderText(album.header?.second_subtitle),
        thumbnail: albumThumbnail || tracks[0]?.thumbnail,
        tracks,
      };
    } catch (error) {
      log.error("Failed to get album", {
        error: error instanceof Error ? error.message : String(error),
        albumId,
      });
      return null;
    }
  }

  async resolveArtistByName(artistName: string): Promise<ArtistDetails | null> {
    const cleaned = artistName
      .replace(/\s*-\s*Topic\s*$/i, "")
      .replace(/\s*VEVO\s*$/i, "")
      .replace(/\s*\(?(?:feat\.|ft\.|featuring)\s+[^)]*\)?/gi, "")
      .split(/[,、&/×]+/)[0]
      ?.trim();

    if (!cleaned || cleaned.toLowerCase() === "unknown") {
      return null;
    }

    const cacheKey = cleaned.toLowerCase();
    const cacheStore = getAppCacheStore();

    try {
      const cached = cacheStore.get<{ artistId: string }>("artist_resolve", cacheKey);
      if (cached?.value?.artistId) {
        return await this.getArtistDetails(cached.value.artistId);
      }
    } catch {
      // Ignore cache read failures
    }

    try {
      const yt = await getClient();
      const search = await yt.music.search(cleaned, { type: "artist" });
      const candidates =
        (search as { artists?: { contents?: Array<{ id?: string; name?: string }> } })
          .artists?.contents || [];

      const exactMatch = candidates.find(
        (c) => c?.id && c?.name?.trim().toLowerCase() === cacheKey,
      );
      const best = exactMatch ?? candidates.find((c) => Boolean(c?.id));
      const artistId = best?.id?.trim();

      if (!artistId) {
        return null;
      }

      try {
        cacheStore.set(
          "artist_resolve",
          cacheKey,
          { artistId },
          { expiresAt: Date.now() + 14 * 24 * 60 * 60 * 1000 },
        );
      } catch {
        // Ignore cache write failures
      }

      return await this.getArtistDetails(artistId);
    } catch (error) {
      log.error("Failed to resolve artist by name", {
        error: error instanceof Error ? error.message : String(error),
        artistName: cleaned,
      });
      return null;
    }
  }

  async getArtistDetails(artistId: string): Promise<ArtistDetails | null> {
    try {
      const yt = await getClient();
      const artist = await yt.music.getArtist(artistId);
      const artistHeader = artist.header as {
        thumbnail?: ThumbnailLike;
        thumbnails?: Array<{ url?: string | null }>;
        description?: unknown;
        subscription_button?: {
          subscribe_accessibility_label?: string;
        };
      } | null;
      const name = getHeaderText(artist.header?.title) || "Unknown Artist";
      const fallbackArtist = {
        id: artistId,
        name,
      };
      const sections = (artist.sections || [])
        .map((section: any, index: number) =>
          normalizeArtistSection(section, index, fallbackArtist),
        )
        .filter((section: ArtistSection | null): section is ArtistSection =>
          Boolean(section),
        );
      const heroImage =
        getHeaderThumbnailUrl(artistHeader) ||
        getThumbnailFromList(artistHeader?.thumbnail);
      const thumbnail =
        getThumbnailFromList(artistHeader?.thumbnail, heroImage) ||
        getThumbnailFromList(artistHeader?.thumbnails, heroImage) ||
        heroImage;
      const subscriptionLabel =
        artistHeader?.subscription_button?.subscribe_accessibility_label;
      const subscriberCount = subscriptionLabel
        ?.replace(/^.*?(\d[\d.,萬KMB\s]*)$/, "$1")
        ?.trim();

      return {
        id: artistId,
        name,
        description: getHeaderText(artistHeader?.description),
        subscriberCount:
          subscriberCount && subscriberCount !== subscriptionLabel
            ? subscriberCount
            : undefined,
        thumbnail,
        heroImage,
        sections,
      };
    } catch (error) {
      log.error("Failed to get artist details", {
        error: error instanceof Error ? error.message : String(error),
        artistId,
      });
      return null;
    }
  }

  async getPlaylistDetails(
    playlistId: string,
    limit: number = 200,
  ): Promise<PlaylistDetails | null> {
    try {
      const yt = await getClient();
      const playlist = await yt.getPlaylist(playlistId);
      const info = playlist.info as {
        title?: unknown;
        author?: unknown;
        thumbnails?: Array<{ url?: string | null }>;
        total_items?: string | number;
        subtitle?: unknown;
      };
      const title = getHeaderText(info.title) || "Unknown Playlist";
      const authorReference = getArtistReferenceFromEntity(info.author);
      const tracks = playlist.items
        .map((item) =>
          normalizePlaylistTrack(
            item as unknown as {
              id?: string;
              title?: unknown;
              author?: unknown;
              thumbnails?: Array<{ url?: string | null }>;
              duration?: { seconds?: number };
              is_playable?: boolean;
            },
          ),
        )
        .filter((track): track is Track => Boolean(track));

      if (tracks.length === 0) {
        return null;
      }

      const totalCount = parseCountValue(info.total_items) ?? tracks.length;
      const limitedTracks = tracks.slice(0, limit);
      const resolvedCount = Math.max(totalCount, limitedTracks.length);

      return {
        id: playlistId,
        title,
        artist: resolveCollectionArtist({
          kind: "playlist",
          author: info.author,
          subtitle: info.subtitle,
          fallbackTrackArtist: limitedTracks[0]?.artist,
        }),
        artistId: authorReference.id,
        subtitle: getHeaderText(info.subtitle),
        trackSummary: `${resolvedCount} 首歌曲`,
        thumbnail: getThumbnailFromList(
          info.thumbnails,
          limitedTracks[0]?.thumbnail,
        ),
        tracks: limitedTracks,
        truncated:
          playlist.has_continuation ||
          totalCount > limit ||
          tracks.length > limit,
      };
    } catch (error) {
      log.error("Failed to get playlist details", {
        error: error instanceof Error ? error.message : String(error),
        playlistId,
      });
      return null;
    }
  }

  async getPlaylistTracks(playlistId: string): Promise<Track[]> {
    try {
      const yt = await getClient();
      const playlist = await yt.getPlaylist(playlistId);
      const tracks = playlist.items
        .map((item) =>
          normalizePlaylistTrack(
            item as unknown as {
              id?: string;
              title?: unknown;
              author?: unknown;
              thumbnails?: Array<{ url?: string | null }>;
              duration?: { seconds?: number };
              is_playable?: boolean;
            },
          ),
        )
        .filter((track): track is Track => Boolean(track));

      if (tracks.length > 0) {
        return tracks;
      }
    } catch (error) {
      log.warn("Failed to resolve playlist via youtubei.js, trying yt-dlp metadata fallback", {
        error: error instanceof Error ? error.message : String(error),
        playlistId,
      });
    }

    try {
      const normalizedPlaylistId = playlistId.replace(/^VL/, "");
      const metadata = await this.getYtDlpMetadata(
        `https://music.youtube.com/playlist?list=${normalizedPlaylistId}`,
        {
          flatPlaylist: true,
          maxPlaylistItems: 200,
        },
      );

      return (metadata.entries || [])
        .map((entry) =>
          entry ? normalizeTrackFromYtDlpEntry(entry) : null,
        )
        .filter((track): track is Track => Boolean(track));
    } catch (fallbackError) {
      log.error("Failed to resolve playlist metadata", {
        error:
          fallbackError instanceof Error
            ? fallbackError.message
            : String(fallbackError),
        playlistId,
      });
      return [];
    }
  }

  invalidateStreamUrl(videoId: string): void {
    const normalized = videoId?.trim();
    if (!normalized) return;
    this.streamUrlCache.delete(normalized);
    try {
      getAppCacheStore().delete("stream_url", normalized);
    } catch {
      // Ignore cache delete errors
    }
    log.info("Invalidated cached stream URL", { videoId: normalized });
  }

  /**
   * 獲取直接串流 URL（三層混合抽流架構）
   * - L0: 記憶體 + SQLite 持久快取（依簽章 URL 實際 expire 動態設 TTL，最長 ~5.5 小時）
   * - L1: InnerTube /player 直連快速路徑（~96ms，含 YouTube 預計算 LUFS 響度，附跨重啟熔斷）
   * - L2: yt-dlp --js-runtimes bun 權威備援（支援所有需 EJS / cookies 的影片）
   */
  async getStreamUrl(videoId: string): Promise<StreamUrlResult> {
    const now = Date.now();
    const cachedEntry = this.streamUrlCache.get(videoId);
    if (cachedEntry && cachedEntry.expiresAt > now) {
      return {
        ...cachedEntry.result,
      };
    }

    if (cachedEntry) {
      this.streamUrlCache.delete(videoId);
    }

    const persistentEntry = getAppCacheStore().get<StreamUrlResult>(
      "stream_url",
      videoId,
      now,
    );
    if (persistentEntry) {
      // 冷啟動磁碟命中先做 ~80ms 輕量探測，避免部署前殘留的過期/403 舊 URL 讓 mpv 白卡 18 秒
      const diskUrlAlive =
        process.env.NODE_ENV === "test"
          ? true
          : await this.probeDirectStreamReachable(persistentEntry.value.url);

      if (diskUrlAlive) {
        const cachedResult: StreamUrlResult = {
          ...persistentEntry.value,
          cached: true,
        };
        setBoundedMap(
          this.streamUrlCache,
          videoId,
          {
            result: cachedResult,
            expiresAt: persistentEntry.expiresAt,
          },
          STREAM_CACHE_MAX_ENTRIES,
        );
        return { ...cachedResult };
      }

      log.warn("Evicting unreachable persisted stream URL from cold disk cache", {
        videoId,
      });
      this.invalidateStreamUrl(videoId);
    }

    const inFlight = this.streamUrlInFlight.get(videoId);
    if (inFlight) {
      return inFlight.then((result) => ({ ...result }));
    }

    const request = this.extractStreamUrl(videoId)
      .then((result) => {
        const expiresAt =
          result.expiresAt ?? resolveStreamCacheExpiresAt(result.url);
        setBoundedMap(
          this.streamUrlCache,
          videoId,
          {
            result,
            expiresAt,
          },
          STREAM_CACHE_MAX_ENTRIES,
        );
        getAppCacheStore().set("stream_url", videoId, result, { expiresAt });
        return result;
      })
      .finally(() => {
        this.streamUrlInFlight.delete(videoId);
      });

    this.streamUrlInFlight.set(videoId, request);
    return request.then((result) => ({ ...result }));
  }

  private isInnerTubeFastPathAvailable(videoId: string): boolean {
    if (process.env.DISABLE_INNERTUBE_FASTPATH === "1") {
      return false;
    }
    if (!YOUTUBE_VIDEO_ID_PATTERN.test(videoId)) {
      return false;
    }
    if (!this.fastPathBreakerRestored && process.env.NODE_ENV !== "test") {
      this.fastPathBreakerRestored = true;
      try {
        const saved = getAppCacheStore().get<{ disabledUntil: number }>(
          "stream_url",
          "__innertube_breaker__",
        );
        if (
          saved?.value?.disabledUntil &&
          saved.value.disabledUntil > this.fastPathDisabledUntil
        ) {
          this.fastPathDisabledUntil = saved.value.disabledUntil;
          log.info("Restored persisted InnerTube circuit breaker; routing directly to yt-dlp", {
            remainingSeconds: Math.max(
              0,
              Math.round((this.fastPathDisabledUntil - Date.now()) / 1000),
            ),
          });
        }
      } catch {
        // Ignore cache read error
      }
    }
    if (Date.now() < this.fastPathDisabledUntil) {
      return false;
    }
    return true;
  }

  private async probeDirectStreamReachable(url: string): Promise<boolean> {
    try {
      // 模擬 mpv 實際開流的無 Range GET（收到標頭即取消 body 零浪費），
      // 確保會對無 Range 回 403 的曲目直接退回 L2 而不誤交給 mpv
      const res = await fetch(url, {
        method: "GET",
        signal: AbortSignal.timeout(2500),
      });
      await res.body?.cancel().catch(() => {});
      const contentType = res.headers.get("content-type") ?? "";
      return (
        (res.status === 200 || res.status === 206) &&
        contentType.startsWith("audio/")
      );
    } catch {
      return false;
    }
  }

  private async fetchInnerTubePlayer(
    videoId: string,
    spec: InnerTubeClientSpec,
  ): Promise<InnerTubePlayerPayload | null> {
    try {
      const response = await fetch(INNERTUBE_PLAYER_ENDPOINT, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": spec.userAgent,
        },
        body: JSON.stringify({
          videoId,
          contentCheckOk: true,
          racyCheckOk: true,
          context: {
            client: {
              clientName: spec.clientName,
              clientVersion: spec.clientVersion,
              ...(spec.osName ? { osName: spec.osName } : {}),
              ...(spec.osVersion ? { osVersion: spec.osVersion } : {}),
              ...(spec.deviceModel ? { deviceModel: spec.deviceModel } : {}),
              hl: "zh-TW",
              gl: "TW",
            },
          },
        }),
        signal: AbortSignal.timeout(4000),
      });

      if (!response.ok) {
        return null;
      }

      return (await response.json()) as InnerTubePlayerPayload;
    } catch {
      return null;
    }
  }

  private async extractStreamUrlViaInnerTube(
    videoId: string,
  ): Promise<{ stream: StreamUrlResult | null; loudnessLkfs: number | null; loudnessDb: number | null }> {
    let discoveredLoudnessLkfs: number | null = null;
    let discoveredLoudnessDb: number | null = null;

    for (const spec of INNERTUBE_FASTPATH_CLIENTS) {
      const payload = await this.fetchInnerTubePlayer(videoId, spec);
      if (!payload) {
        continue;
      }

      const loudness = resolveLoudnessLkfs(payload.playerConfig?.audioConfig);
      if (loudness.loudnessLkfs !== null && discoveredLoudnessLkfs === null) {
        discoveredLoudnessLkfs = loudness.loudnessLkfs;
        discoveredLoudnessDb = loudness.loudnessDb;
        this.cacheTrackLoudness(videoId, loudness);
      }

      if (payload.playabilityStatus?.status !== "OK") {
        continue;
      }

      const bestFormat = selectBestAudioFormat(
        payload.streamingData?.adaptiveFormats ?? [],
      );
      if (!bestFormat?.url) {
        continue;
      }

      const reachable = await this.probeDirectStreamReachable(bestFormat.url);
      if (!reachable) {
        log.debug("InnerTube fast-path URL failed Range 206 probe", {
          videoId,
          client: spec.name,
        });
        continue;
      }

      this.fastPathConsecutiveFailures = 0;
      const expiresAt = resolveStreamCacheExpiresAt(bestFormat.url);
      const mp4Formats = (payload.streamingData?.adaptiveFormats ?? []).filter(
        (f) =>
          typeof f.url === "string" &&
          f.url.length > 0 &&
          typeof f.mimeType === "string" &&
          f.mimeType.toLowerCase().startsWith("audio/mp4"),
      );
      mp4Formats.sort(
        (a, b) =>
          (b.averageBitrate ?? b.bitrate ?? 0) -
          (a.averageBitrate ?? a.bitrate ?? 0),
      );
      const bestMp4 = mp4Formats[0];
      log.info("Stream URL obtained via InnerTube fast-path", {
        videoId,
        client: spec.name,
        codec: parseCodecFromMime(bestFormat.mimeType),
        bitrate: bestFormat.averageBitrate ?? bestFormat.bitrate,
        loudnessLkfs: discoveredLoudnessLkfs,
        hasM4aWebUrl: Boolean(bestMp4?.url),
      });

      return {
        stream: {
          url: bestFormat.url,
          ...(bestMp4?.url
            ? { webUrl: bestMp4.url, webContentType: "audio/mp4" }
            : {}),
          source: "youtubei",
          bitrate: bestFormat.averageBitrate ?? bestFormat.bitrate,
          codec: parseCodecFromMime(bestFormat.mimeType),
          loudnessLkfs: discoveredLoudnessLkfs,
          loudnessDb: discoveredLoudnessDb,
          expiresAt,
          cached: false,
        },
        loudnessLkfs: discoveredLoudnessLkfs,
        loudnessDb: discoveredLoudnessDb,
      };
    }

    this.fastPathConsecutiveFailures += 1;
    if (this.fastPathConsecutiveFailures >= INNERTUBE_FASTPATH_MAX_FAILURES) {
      this.fastPathDisabledUntil = Date.now() + INNERTUBE_FASTPATH_COOLDOWN_MS;
      if (process.env.NODE_ENV !== "test") {
        try {
          getAppCacheStore().set(
            "stream_url",
            "__innertube_breaker__",
            { disabledUntil: this.fastPathDisabledUntil },
            { expiresAt: this.fastPathDisabledUntil },
          );
        } catch {
          // Ignore cache write error
        }
      }
      log.warn("InnerTube fast-path circuit breaker opened; routing directly to yt-dlp", {
        cooldownMinutes: INNERTUBE_FASTPATH_COOLDOWN_MS / 60_000,
      });
    }

    return {
      stream: null,
      loudnessLkfs: discoveredLoudnessLkfs,
      loudnessDb: discoveredLoudnessDb,
    };
  }

  private cacheTrackLoudness(
    videoId: string,
    loudness: { loudnessLkfs: number | null; loudnessDb: number | null },
  ): void {
    if (loudness.loudnessLkfs === null) {
      return;
    }
    setBoundedMap(this.loudnessCache, videoId, loudness, 1000);
    // 母帶響度終身不變：永久快取於 SQLite（180 天 TTL）
    getAppCacheStore().set("track_loudness", videoId, loudness, {
      expiresAt: Date.now() + 180 * 24 * 60 * 60 * 1000,
    });
  }

  /**
   * 獨立且解耦於串流熔斷器的響度查詢服務：
   * L0 記憶體 / SQLite 永久表（<0.1ms）→ 輕量 IOS InnerTube /player（樹莓派 3B 實測 86ms, 100% 命中）。
   * 即使大學 IP 對串流 URL 回 403 使 L1 串流熔斷，響度查詢仍持續穩定回傳 -14 LUFS 基準。
   */
  async getTrackLoudness(
    videoId: string,
  ): Promise<{ loudnessLkfs: number | null; loudnessDb: number | null }> {
    const normalized = videoId?.trim();
    if (!normalized || !/^[A-Za-z0-9_-]{11}$/.test(normalized)) {
      return { loudnessLkfs: null, loudnessDb: null };
    }

    const memHit = this.loudnessCache.get(normalized);
    if (memHit) {
      return memHit;
    }

    const dbHit = getAppCacheStore().get<{
      loudnessLkfs: number | null;
      loudnessDb: number | null;
    }>("track_loudness", normalized);
    if (dbHit && dbHit.value.loudnessLkfs !== null) {
      setBoundedMap(this.loudnessCache, normalized, dbHit.value, 1000);
      return dbHit.value;
    }

    if (process.env.DISABLE_INNERTUBE_FASTPATH === "1") {
      return { loudnessLkfs: null, loudnessDb: null };
    }

    const inFlight = this.loudnessInFlight.get(normalized);
    if (inFlight) {
      return inFlight;
    }

    const request = (async () => {
      try {
        // 優先使用 IOS client（實測於限制網路仍回傳 200 OK 與 trackAbsoluteLoudnessLkfs）
        const iosSpec = INNERTUBE_FASTPATH_CLIENTS[0];
        if (!iosSpec) {
          return { loudnessLkfs: null, loudnessDb: null };
        }
        const payload = await this.fetchInnerTubePlayer(normalized, iosSpec);
        const loudness = resolveLoudnessLkfs(payload?.playerConfig?.audioConfig);
        if (loudness.loudnessLkfs !== null) {
          this.cacheTrackLoudness(normalized, loudness);
        }
        return loudness;
      } catch {
        return { loudnessLkfs: null, loudnessDb: null };
      } finally {
        this.loudnessInFlight.delete(normalized);
      }
    })();

    this.loudnessInFlight.set(normalized, request);
    return request;
  }

  private async extractStreamUrl(videoId: string): Promise<StreamUrlResult> {
    let loudnessLkfs: number | null = null;
    let loudnessDb: number | null = null;

    if (this.isInnerTubeFastPathAvailable(videoId)) {
      const fastResult = await this.extractStreamUrlViaInnerTube(videoId);
      if (fastResult.stream) {
        return fastResult.stream;
      }
      loudnessLkfs = fastResult.loudnessLkfs;
      loudnessDb = fastResult.loudnessDb;
    }

    // L2 權威備援：yt-dlp --js-runtimes bun，同時背景平行查永久響度（0ms 額外延遲）
    log.info("Extracting stream URL via yt-dlp", { videoId });
    const watchUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
    const extractPromise: Promise<{
      url: string;
      webUrl?: string;
      webContentType?: string;
    }> = isWebStreamFeatureEnabled()
      ? this.getDualStreamUrlViaYtDlp(watchUrl)
      : this.getStreamUrlViaYtDlp(watchUrl).then((url) => ({ url }));
    const [extracted, loudnessResult] = await Promise.all([
      extractPromise,
      loudnessLkfs !== null
        ? Promise.resolve({ loudnessLkfs, loudnessDb })
        : this.getTrackLoudness(videoId),
    ]);

    const result: StreamUrlResult = {
      url: extracted.url,
      ...(extracted.webUrl
        ? {
            webUrl: extracted.webUrl,
            webContentType: extracted.webContentType || "audio/mp4",
          }
        : {}),
      source: "yt-dlp",
    };
    if (loudnessResult.loudnessLkfs !== null) {
      result.loudnessLkfs = loudnessResult.loudnessLkfs;
      result.loudnessDb = loudnessResult.loudnessDb;
    }
    return result;
  }

  /**
   * 取得 iOS Safari / 瀏覽器原生相容的 M4A (audio/mp4) 直連串流網址，
   * 優先零延遲命中 getStreamUrl() 雙串流快取；若舊快取缺少 webUrl 則補抽一次並回寫快取。
   */
  async getWebStreamUrl(
    videoId: string,
  ): Promise<{ url: string; contentType: string }> {
    const stream = await this.getStreamUrl(videoId);
    if (stream.webUrl) {
      return {
        url: stream.webUrl,
        contentType: stream.webContentType || "audio/mp4",
      };
    }

    if (/[?&]mime=audio%2Fmp4\b/i.test(stream.url)) {
      return { url: stream.url, contentType: "audio/mp4" };
    }

    log.info("Enriching cached track with iOS-native M4A web stream URL", {
      videoId,
    });
    const watchUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
    const { stdout } = await this.runYtDlpCommand(getYtDlpM4aCliArgs(watchUrl));
    const m4aUrl = parseYtDlpStreamUrlOutput(stdout);
    const enriched: StreamUrlResult = {
      ...stream,
      webUrl: m4aUrl,
      webContentType: "audio/mp4",
    };
    const expiresAt =
      enriched.expiresAt ?? resolveStreamCacheExpiresAt(m4aUrl);
    setBoundedMap(
      this.streamUrlCache,
      videoId,
      { result: enriched, expiresAt },
      STREAM_CACHE_MAX_ENTRIES,
    );
    try {
      getAppCacheStore().set("stream_url", videoId, enriched, { expiresAt });
    } catch {
      // Ignore cache write errors
    }
    return { url: m4aUrl, contentType: "audio/mp4" };
  }

  private async getDualStreamUrlViaYtDlp(url: string): Promise<{
    url: string;
    webUrl?: string;
    webContentType?: string;
  }> {
    const { stdout } = await this.runYtDlpCommand(
      getYtDlpDualStreamCliArgs(url),
    );
    const parsed = parseYtDlpDualStreamOutput(stdout);

    log.info("Dual stream URLs obtained via yt-dlp CLI", {
      source: "yt-dlp",
      urlLength: parsed.url.length,
      hasWebM4aUrl: Boolean(parsed.webUrl),
    });

    return parsed;
  }

  private async getStreamUrlViaYtDlp(url: string): Promise<string> {
    const { stdout } = await this.runYtDlpCommand(getYtDlpCliArgs(url));
    const streamUrl = parseYtDlpStreamUrlOutput(stdout);

    log.info("Stream URL obtained via yt-dlp CLI", {
      source: "yt-dlp",
      urlLength: streamUrl.length,
      lineCount: stdout.split("\n").filter((line) => line.trim()).length,
    });

    return streamUrl;
  }

  private async getYtDlpMetadata(
    url: string,
    options: {
      flatPlaylist?: boolean;
      maxPlaylistItems?: number;
      noPlaylist?: boolean;
    } = {},
  ): Promise<YtDlpMetadata> {
    const { stdout } = await this.runYtDlpCommand(getYtDlpMetadataArgs(url, options));

    try {
      return JSON.parse(stdout) as YtDlpMetadata;
    } catch (error) {
      throw new Error(
        error instanceof Error
          ? `yt-dlp metadata JSON parse failed: ${error.message}`
          : "yt-dlp metadata JSON parse failed",
      );
    }
  }

  private async runYtDlpCommand(
    args: string[],
  ): Promise<YtDlpCommandResult> {
    return new Promise<YtDlpCommandResult>((resolve, reject) => {
      const executable = getYtDlpExecutable();
      const timeoutMs = getYtDlpCommandTimeoutMs();
      const child = spawn(executable, args, {
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      let settled = false;
      let timedOut = false;
      const timeout = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
      }, timeoutMs);

      const finishWithError = (error: YtDlpCommandError) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timeout);

        const hint = getYtDlpFailureHint(error.message);
        if (hint) {
          error.message = `${error.message} ${hint}`;
        }

        log.warn("yt-dlp command failed", {
          executable,
          args,
          exitCode: error.details.exitCode,
          signal: error.details.signal,
          timedOut: error.details.timedOut,
          stderr: error.details.stderr,
          stdout: error.details.stdout,
          error: error.message,
        });
        reject(error);
      };

      child.stdout?.on("data", (data: Buffer) => {
        stdout += data.toString();
      });

      child.stderr?.on("data", (data: Buffer) => {
        stderr += data.toString();
      });

      child.on("error", (error) => {
        finishWithError(
          new YtDlpCommandError(`Failed to start yt-dlp: ${error.message}`, {
            executable,
            args,
            stdout: stdout.trim(),
            stderr: stderr.trim(),
            timedOut,
            cause: error,
          }),
        );
      });

      child.on("exit", (code, signal) => {
        if (settled) {
          return;
        }
        clearTimeout(timeout);

        if (code !== 0) {
          const stderrText = stderr.trim();
          const stdoutText = stdout.trim();
          const message = timedOut
            ? `yt-dlp timed out after ${timeoutMs}ms`
            : stderrText ||
              stdoutText ||
              `yt-dlp exited with code ${code ?? "unknown"}`;
          finishWithError(
            new YtDlpCommandError(message, {
              executable,
              args,
              exitCode: code,
              signal,
              stdout: stdoutText,
              stderr: stderrText,
              timedOut,
            }),
          );
          return;
        }

        settled = true;
        resolve({
          stdout: stdout.trim(),
          stderr: stderr.trim(),
        });
      });
    });
  }

  /**
   * 一次取回完整 Up Next 電台候選（最多 50 首＋完整官方封面／歌手 ID／專輯），
   * 供 RadioCandidatePool 多次無網路延遲消費。
   */
  async getUpNextBatch(
    videoId: string,
    limit: number = 50,
  ): Promise<{ tracks: Track[]; continuation: string | null }> {
    log.info("Getting mix tracks", { videoId, limit });

    try {
      const yt = await getClient();
      const panel = await yt.music.getUpNext(videoId, true);
      const tracks = normalizeMixTracks(panel.contents || [], videoId, limit);
      const continuation =
        typeof (panel as { continuation?: unknown }).continuation === "string"
          ? ((panel as { continuation?: string }).continuation ?? null)
          : null;

      log.info("Mix tracks fetched", {
        count: tracks.length,
        hasContinuation: Boolean(continuation),
      });
      return { tracks, continuation };
    } catch (error) {
      log.error("Failed to get mix tracks", { error });
      return { tracks: [], continuation: null };
    }
  }

  /**
   * 獲取混合播放清單（類似 YouTube Music 的 Mix/電台功能）
   */
  async getMixTracks(videoId: string, limit: number = 15): Promise<Track[]> {
    const batch = await this.getUpNextBatch(videoId, limit);
    return batch.tracks;
  }
}

// 單例模式
let musicServiceInstance: MusicService | null = null;

export function getMusicService(): MusicService {
  if (!musicServiceInstance) {
    musicServiceInstance = new MusicService();
  }
  return musicServiceInstance;
}

export function __resetMusicServiceForTests(): void {
  musicServiceInstance = null;
  ytClient = null;
  ytClientInFlight = null;
  __resetAppCacheStoreForTests();
}
