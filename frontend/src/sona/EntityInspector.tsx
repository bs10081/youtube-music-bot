import { useEffect, useState } from "react";
import {
  ArrowLeft,
  ArrowUpRight,
  Loader2,
  Music2,
  Plus,
  Radio,
} from "lucide-react";
import { api } from "@/services/api";
import { usePlayerStore } from "@/stores/playerStore";
import { getCurrentRequester, useLibraryStore } from "@/stores/libraryStore";
import { useToast } from "@/components/ui/toast";
import { formatTime } from "@/utils/format";
import { getOptimizedThumbnail, ThumbnailQuality } from "@/utils/thumbnail";
import type {
  AlbumDetails,
  ArtistDetails,
  PlaylistDetails,
  Track,
} from "@/types";
import type { SonaEntityTarget } from "./LiveDeck";

/**
 * 右腔內嵌實體檢視器（取代舊版遮擋畫面的 Album / Artist / Playlist 彈窗）：
 * 在檢視整張專輯、歌手或歌單時，左腔黑膠唱盤依然全程運作並可即時控制。
 */
export function EntityInspector({
  entity,
  onBack,
  onInspectEntity,
}: {
  entity: SonaEntityTarget;
  onBack: () => void;
  onInspectEntity: (next: SonaEntityTarget) => void;
}) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [album, setAlbum] = useState<AlbumDetails | null>(null);
  const [playlist, setPlaylist] = useState<PlaylistDetails | null>(null);
  const [artist, setArtist] = useState<ArtistDetails | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const connected = usePlayerStore((s) => s.connectionStatus === "connected");
  const { showToast } = useToast();

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    setAlbum(null);
    setPlaylist(null);
    setArtist(null);

    const load = async () => {
      if (entity.kind === "album") {
        const res = await api.getAlbum(entity.id);
        if (!active) return;
        if (res.success && res.data) setAlbum(res.data);
        else setError(res.error || "無法載入專輯");
      } else if (entity.kind === "playlist") {
        const res = await api.getPlaylist(entity.id);
        if (!active) return;
        if (res.success && res.data) setPlaylist(res.data);
        else setError(res.error || "無法載入歌單");
      } else {
        const res = await api.getArtist(entity.id);
        if (!active) return;
        if (res.success && res.data) setArtist(res.data);
        else setError(res.error || "無法載入歌手資訊");
      }
      if (active) setLoading(false);
    };

    void load();
    return () => {
      active = false;
    };
  }, [entity.kind, entity.id]);

  const queueSingle = async (track: Track, mix = false) => {
    if (!connected || busyId) return;
    setBusyId(track.videoId);
    try {
      const requester = getCurrentRequester(useLibraryStore.getState().snapshot);
      if (mix) {
        const res = await api.createMix(track, requester);
        if (!res.success || !res.data) throw new Error(res.error || "建立 Mix 失敗");
        showToast({ message: `已建立 Mix（+${res.data.count} 首）`, type: "success" });
      } else {
        const res = await api.addToQueue(track, requester);
        if (!res.success) throw new Error(res.error || "加入失敗");
        showToast({ message: `已加入佇列：${track.title}`, type: "success" });
      }
    } catch (e) {
      showToast({ message: e instanceof Error ? e.message : "操作失敗", type: "error" });
    } finally {
      setBusyId(null);
    }
  };

  const queueAll = async (tracks: Track[]) => {
    if (!connected || tracks.length === 0 || busyId) return;
    setBusyId("ALL");
    try {
      const requester = getCurrentRequester(useLibraryStore.getState().snapshot);
      const res = await api.addTracksToQueue(tracks, requester);
      if (!res.success || !res.data) throw new Error(res.error || "加入失敗");
      showToast({ message: `已將 ${res.data.count} 首加入佇列`, type: "success" });
    } catch (e) {
      showToast({ message: e instanceof Error ? e.message : "操作失敗", type: "error" });
    } finally {
      setBusyId(null);
    }
  };

  const collection = album ?? playlist;

  return (
    <div className="flex flex-col gap-6">
      <div className="flex items-center justify-between border-b border-[var(--hairline)] pb-3">
        <button
          type="button"
          className="inline-flex items-center gap-2 border-0 bg-transparent p-0 text-xs font-semibold text-[var(--ink-2)] hover:text-[var(--ink)]"
          onClick={onBack}
        >
          <ArrowLeft size={14} />
          <span>返回</span>
        </button>
        <span className="sona-eyebrow">{entity.kind.toUpperCase()} MONOGRAPH</span>
      </div>

      {loading ? (
        <div className="sona-empty">
          <Loader2 size={26} className="animate-spin text-[var(--vermilion)]" />
          <span className="sona-eyebrow">LOADING {entity.name}…</span>
        </div>
      ) : error ? (
        <div className="sona-empty">
          <h3>載入失敗</h3>
          <p>{error}</p>
        </div>
      ) : collection ? (
        <>
          <div className="flex flex-col gap-5 sm:flex-row sm:items-end">
            <div className="h-36 w-36 shrink-0 overflow-hidden rounded-[4px] border border-[var(--hairline-strong)] bg-[var(--panel-bg)]">
              {collection.thumbnail ? (
                <img
                  src={collection.thumbnail}
                  alt={collection.title}
                  className="h-full w-full object-cover"
                />
              ) : (
                <div className="grid h-full w-full place-items-center text-[var(--ink-3)]">
                  <Music2 size={36} />
                </div>
              )}
            </div>
            <div className="min-w-0 flex-1 space-y-1.5">
              <span className="sona-eyebrow">
                {entity.kind === "album" ? "ALBUM" : "PLAYLIST"} ·{" "}
                {collection.tracks.length} TRACKS
              </span>
              <h2 className="m-0 font-[var(--font-display)] text-2xl font-bold tracking-tight">
                {collection.title}
              </h2>
              <p className="m-0 text-sm text-[var(--ink-2)]">
                {collection.artist}
                {collection.subtitle ? ` · ${collection.subtitle}` : ""}
              </p>
              <div className="pt-2">
                <button
                  type="button"
                  className="sona-btn-solid"
                  disabled={!connected || busyId === "ALL"}
                  onClick={() => void queueAll(collection.tracks)}
                >
                  {busyId === "ALL" ? (
                    <Loader2 size={14} className="animate-spin" />
                  ) : (
                    <Plus size={15} />
                  )}
                  <span>全部加入佇列</span>
                </button>
              </div>
            </div>
          </div>

          <div className="sona-ledger">
            {collection.tracks.map((track, idx) => (
              <div key={`${track.videoId}-${idx}`} className="sona-row group">
                <span className="sona-row-idx">
                  {String(idx + 1).padStart(2, "0")}
                </span>
                <div className="sona-row-thumb">
                  {track.thumbnail ? (
                    <img
                      src={getOptimizedThumbnail(track.thumbnail, ThumbnailQuality.MEDIUM)}
                      alt={track.title}
                      loading="lazy"
                    />
                  ) : (
                    <Music2 size={14} className="text-[var(--ink-3)]" />
                  )}
                </div>
                <div className="sona-row-main">
                  <div className="sona-row-title">
                    <span className="text">{track.title}</span>
                  </div>
                  <div className="sona-row-sub">
                    {track.artist}
                    {track.duration > 0 && (
                      <span className="mono ml-2 text-[11px] text-[var(--ink-3)]">
                        {formatTime(track.duration)}
                      </span>
                    )}
                  </div>
                </div>
                <div className="sona-row-actions">
                  <button
                    type="button"
                    className="sona-tool-btn h-8 w-8"
                    disabled={!connected || busyId === track.videoId}
                    aria-label={`建立 Mix：${track.title}`}
                    onClick={() => void queueSingle(track, true)}
                  >
                    <Radio size={14} />
                  </button>
                  <button
                    type="button"
                    className="sona-tool-btn h-8 w-8"
                    disabled={!connected || busyId === track.videoId}
                    aria-label={`加入佇列：${track.title}`}
                    onClick={() => void queueSingle(track, false)}
                  >
                    {busyId === track.videoId ? (
                      <Loader2 size={14} className="animate-spin" />
                    ) : (
                      <Plus size={16} />
                    )}
                  </button>
                </div>
              </div>
            ))}
          </div>
        </>
      ) : artist ? (
        <div className="flex flex-col gap-7">
          <div className="flex items-end gap-5">
            <div className="h-28 w-28 shrink-0 overflow-hidden rounded-full border border-[var(--hairline-strong)] bg-[var(--panel-bg)]">
              {artist.thumbnail && (
                <img
                  src={artist.thumbnail}
                  alt={artist.name}
                  className="h-full w-full object-cover"
                />
              )}
            </div>
            <div className="min-w-0">
              <span className="sona-eyebrow">
                ARTIST ARCHIVE{artist.subscriberCount ? ` · ${artist.subscriberCount}` : ""}
              </span>
              <h2 className="m-0 mt-1 font-[var(--font-display)] text-2xl font-bold tracking-tight">
                {artist.name}
              </h2>
              {artist.description && (
                <p className="m-0 mt-1.5 line-clamp-2 text-xs text-[var(--ink-2)]">
                  {artist.description}
                </p>
              )}
            </div>
          </div>

          {artist.sections.map((section) => (
            <section key={section.id} className="flex flex-col gap-3">
              <div className="flex items-center justify-between border-b border-[var(--hairline)] pb-2">
                <h3 className="m-0 text-sm font-bold">{section.title}</h3>
                <span className="sona-eyebrow">{section.items.length} ITEMS</span>
              </div>
              <div className="sona-ledger">
                {section.items.slice(0, 12).map((item, idx) => (
                  <div key={`${item.kind}:${item.id}:${idx}`} className="sona-row">
                    <span className="sona-row-idx">
                      {String(idx + 1).padStart(2, "0")}
                    </span>
                    <div className="sona-row-thumb">
                      {item.thumbnail ? (
                        <img src={item.thumbnail} alt={item.title} loading="lazy" />
                      ) : (
                        <Music2 size={14} className="text-[var(--ink-3)]" />
                      )}
                    </div>
                    <div className="sona-row-main">
                      <div className="sona-row-title">
                        <span className="text">{item.title}</span>
                      </div>
                      <div className="sona-row-sub">
                        {item.kind === "track"
                          ? item.artist
                          : item.subtitle || item.artist}
                      </div>
                    </div>
                    <div className="sona-row-actions">
                      {item.kind === "track" ? (
                        <button
                          type="button"
                          className="sona-tool-btn h-8 w-8"
                          disabled={!connected || busyId === item.id}
                          onClick={() => void queueSingle(item.track, false)}
                        >
                          <Plus size={16} />
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="sona-tool-btn h-8 w-8"
                          onClick={() =>
                            onInspectEntity({
                              kind: item.kind,
                              id: item.id,
                              name: item.title,
                            })
                          }
                        >
                          <ArrowUpRight size={15} />
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          ))}
        </div>
      ) : null}
    </div>
  );
}
