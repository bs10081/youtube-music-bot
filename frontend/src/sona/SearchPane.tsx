import { useMemo, useState } from "react";
import {
  ArrowUpRight,
  Heart,
  ListPlus,
  Loader2,
  Music2,
  Plus,
  Radio,
  Search,
} from "lucide-react";
import { api } from "@/services/api";
import { getCurrentRequester, useLibraryStore } from "@/stores/libraryStore";
import { usePlayerStore } from "@/stores/playerStore";
import { useToast } from "@/components/ui/toast";
import { formatTime } from "@/utils/format";
import { getOptimizedThumbnail, ThumbnailQuality } from "@/utils/thumbnail";
import type { CollectionSearchResult, SearchResult, Track } from "@/types";
import type { SonaEntityTarget } from "./LiveDeck";

interface SearchPaneProps {
  query: string;
  results: SearchResult[];
  isSearching: boolean;
  onInspectEntity: (entity: SonaEntityTarget) => void;
  onClearSearch: () => void;
}

export function SearchPane({
  query,
  results,
  isSearching,
  onInspectEntity,
  onClearSearch,
}: SearchPaneProps) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const connected = usePlayerStore((s) => s.connectionStatus === "connected");
  const favorites = useLibraryStore((s) => s.snapshot?.favorites);
  const libraryReady = useLibraryStore((s) => s.ready);
  const { showToast } = useToast();

  const favIds = useMemo(
    () => new Set((favorites ?? []).map((f) => f.videoId)),
    [favorites],
  );

  const addTrack = async (track: Track, mix = false) => {
    if (!connected || busyId) return;
    setBusyId(track.videoId);
    try {
      const requester = getCurrentRequester(useLibraryStore.getState().snapshot);
      if (mix) {
        const res = await api.createMix(track, requester);
        if (!res.success || !res.data) throw new Error(res.error || "建立 Mix 失敗");
        void useLibraryStore.getState().saveMix(track, res.data.tracks);
        showToast({ message: `已啟動 Mix（+${res.data.count} 首）`, type: "success" });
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

  const addCollection = async (col: CollectionSearchResult) => {
    if (!connected || busyId) return;
    setBusyId(col.id);
    try {
      const requester = getCurrentRequester(useLibraryStore.getState().snapshot);
      const res = await api.addTracksToQueue(col.tracks, requester);
      if (!res.success || !res.data) throw new Error(res.error || "加入失敗");
      showToast({ message: `已加入 ${res.data.count} 首歌曲`, type: "success" });
    } catch (e) {
      showToast({ message: e instanceof Error ? e.message : "操作失敗", type: "error" });
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="flex flex-col gap-5">
      <header className="flex items-center justify-between border-b border-[var(--hairline)] pb-3">
        <div>
          <span className="sona-eyebrow">
            LIVE OMNIBAR QUERY // 「{query}」
          </span>
          <p className="m-0 mt-1 text-xs text-[var(--ink-2)]">
            {isSearching
              ? "正在即時檢索 YouTube Music 目錄…"
              : `找到 ${results.length} 筆結果，點擊立即排入房間佇列`}
          </p>
        </div>
        <button
          type="button"
          className="sona-btn-outline h-8 px-3 text-xs"
          onClick={onClearSearch}
        >
          返回工作區
        </button>
      </header>

      {isSearching ? (
        <div className="sona-empty">
          <Loader2 size={28} className="animate-spin text-[var(--vermilion)]" />
          <span className="sona-eyebrow">QUERYING ARCHIVE…</span>
        </div>
      ) : results.length === 0 ? (
        <div className="sona-empty">
          <Search size={32} strokeWidth={1.2} />
          <h3>查無符合項目</h3>
          <p>試試看歌手名、英文歌名，或直接貼上完整的 YouTube / 歌單網址。</p>
        </div>
      ) : (
        <div className="sona-ledger">
          {results.map((item, idx) => {
            const thumb = item.thumbnail
              ? getOptimizedThumbnail(item.thumbnail, ThumbnailQuality.MEDIUM)
              : undefined;

            if (item.kind !== "track") {
              return (
                <div key={`${item.kind}:${item.id}`} className="sona-row">
                  <span className="sona-row-idx">
                    {String(idx + 1).padStart(2, "0")}
                  </span>
                  <div className="sona-row-thumb">
                    {thumb ? (
                      <img src={thumb} alt={item.title} loading="lazy" />
                    ) : (
                      <Music2 size={15} className="text-[var(--ink-3)]" />
                    )}
                  </div>
                  <div className="sona-row-main">
                    <div className="sona-row-title">
                      <span className="sona-chip is-accent">
                        {item.kind.toUpperCase()}
                      </span>
                      <span className="text">{item.title}</span>
                    </div>
                    <div className="sona-row-sub">
                      {item.artist ? (
                        <button
                          type="button"
                          className="sona-link-inline"
                          onClick={() =>
                            onInspectEntity({
                              kind: "artist",
                              id: item.tracks[0]?.artistId,
                              name: item.artist,
                            })
                          }
                        >
                          {item.artist}
                        </button>
                      ) : null}{" "}
                      · {item.trackCount} 首歌曲
                    </div>
                  </div>
                  <div className="sona-row-actions">
                    {(item.kind === "album" || item.kind === "playlist") && (
                      <button
                        type="button"
                        className="sona-tool-btn h-8 w-8"
                        aria-label={`檢視 ${item.title}`}
                        onClick={() =>
                          onInspectEntity({
                            kind: item.kind as "album" | "playlist",
                            id: item.id,
                            name: item.title,
                          })
                        }
                      >
                        <ArrowUpRight size={15} />
                      </button>
                    )}
                    <button
                      type="button"
                      className="sona-btn-solid h-8 px-3 text-xs"
                      disabled={busyId === item.id || !connected}
                      onClick={() => void addCollection(item)}
                    >
                      {busyId === item.id ? (
                        <Loader2 size={13} className="animate-spin" />
                      ) : (
                        <Plus size={14} />
                      )}
                      <span>全部加入</span>
                    </button>
                  </div>
                </div>
              );
            }

            const isFav = favIds.has(item.track.videoId);
            return (
              <div key={`track:${item.id}`} className="sona-row group">
                <span className="sona-row-idx">
                  {String(idx + 1).padStart(2, "0")}
                </span>
                <div className="sona-row-thumb">
                  {thumb ? (
                    <img src={thumb} alt={item.title} loading="lazy" />
                  ) : (
                    <Music2 size={15} className="text-[var(--ink-3)]" />
                  )}
                </div>
                <div className="sona-row-main">
                  <div className="sona-row-title">
                    <span className="text" title={item.title}>
                      {item.title}
                    </span>
                  </div>
                  <div className="sona-row-sub">
                    {item.artist ? (
                      <button
                        type="button"
                        className="sona-link-inline"
                        onClick={() =>
                          onInspectEntity({
                            kind: "artist",
                            id: item.track.artistId,
                            name: item.artist,
                          })
                        }
                      >
                        {item.artist}
                      </button>
                    ) : null}
                    {item.track.album && (
                      <>
                        {" · "}
                        <button
                          type="button"
                          className="sona-link-inline"
                          onClick={() =>
                            onInspectEntity({
                              kind: "album",
                              id: item.track.album!.id,
                              name: item.track.album!.name,
                            })
                          }
                        >
                          {item.track.album.name}
                        </button>
                      </>
                    )}
                    {item.duration > 0 && (
                      <span className="mono ml-2 text-[11px] text-[var(--ink-3)]">
                        {formatTime(item.duration)}
                      </span>
                    )}
                  </div>
                </div>
                <div className="sona-row-actions">
                  <button
                    type="button"
                    className={`sona-tool-btn h-8 w-8 ${isFav ? "is-active" : ""}`}
                    disabled={!libraryReady}
                    aria-label={isFav ? "取消收藏" : "收藏"}
                    onClick={() =>
                      void useLibraryStore.getState().toggleFavorite(item.track)
                    }
                  >
                    <Heart size={14} fill={isFav ? "currentColor" : "none"} />
                  </button>
                  <button
                    type="button"
                    className="sona-tool-btn h-8 w-8"
                    disabled={!libraryReady}
                    aria-label="加入歌單"
                    onClick={() =>
                      useLibraryStore.getState().openPlaylistPicker(item.track)
                    }
                  >
                    <ListPlus size={14} />
                  </button>
                  <button
                    type="button"
                    className="sona-tool-btn h-8 w-8"
                    disabled={busyId === item.id || !connected}
                    aria-label={`建立 Mix：${item.title}`}
                    title="建立電台 Mix"
                    onClick={() => void addTrack(item.track, true)}
                  >
                    <Radio size={14} />
                  </button>
                  <button
                    type="button"
                    className="sona-btn-solid h-8 px-3 text-xs"
                    disabled={busyId === item.id || !connected}
                    aria-label={`加入佇列：${item.title}`}
                    onClick={() => void addTrack(item.track, false)}
                  >
                    {busyId === item.id ? (
                      <Loader2 size={13} className="animate-spin" />
                    ) : (
                      <Plus size={14} />
                    )}
                    <span>加入</span>
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
