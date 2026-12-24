import { useMemo, useState } from "react";
import {
  GripVertical,
  Heart,
  ListMusic,
  ListPlus,
  Loader2,
  Music2,
  Trash2,
  X,
} from "lucide-react";
import { usePlayerStore } from "@/stores/playerStore";
import { useLibraryStore } from "@/stores/libraryStore";
import { api } from "@/services/api";
import { useToast } from "@/components/ui/toast";
import { formatTime } from "@/utils/format";
import { reorderItems } from "@/utils/reorder";
import { getOptimizedThumbnail, ThumbnailQuality } from "@/utils/thumbnail";
import type { Track } from "@/types";
import type { SonaEntityTarget } from "./LiveDeck";

export function QueuePane({
  onInspectEntity,
  onFocusSearch,
}: {
  onInspectEntity: (entity: SonaEntityTarget) => void;
  onFocusSearch: () => void;
}) {
  const queue = usePlayerStore((s) => s.playbackState.queue);
  const preloadedTrackId = usePlayerStore((s) => s.playbackState.preloadedTrackId);
  const updatePlaybackState = usePlayerStore((s) => s.updatePlaybackState);
  const favorites = useLibraryStore((s) => s.snapshot?.favorites);
  const libraryReady = useLibraryStore((s) => s.ready);
  const { showToast } = useToast();

  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dropIndex, setDropIndex] = useState<number | null>(null);
  const [removingIdx, setRemovingIdx] = useState<number | null>(null);
  const [clearing, setClearing] = useState(false);

  const favIds = useMemo(
    () => new Set((favorites ?? []).map((f) => f.videoId)),
    [favorites],
  );

  const totalDuration = useMemo(
    () => queue.reduce((acc, t) => acc + (t.duration || 0), 0),
    [queue],
  );

  const handleRemove = async (index: number) => {
    setRemovingIdx(index);
    try {
      const res = await api.removeFromQueue(index);
      if (!res.success) {
        showToast({ message: res.error || "移除失敗", type: "error" });
      }
    } finally {
      setRemovingIdx(null);
    }
  };

  const handleClear = async () => {
    if (queue.length === 0 || clearing) return;
    if (!window.confirm(`清空待播佇列（${queue.length} 首）？目前播放歌曲將保留。`)) {
      return;
    }
    setClearing(true);
    try {
      const res = await api.clearQueue();
      if (res.success) {
        updatePlaybackState({ queue: [] });
        showToast({ message: "已清空待播佇列", type: "success" });
      } else {
        showToast({ message: res.error || "清空失敗", type: "error" });
      }
    } finally {
      setClearing(false);
    }
  };

  const handleReorder = async (from: number, to: number) => {
    if (from === to || from < 0 || to < 0 || from >= queue.length || to >= queue.length) {
      return;
    }
    const previous = queue;
    updatePlaybackState({ queue: reorderItems(queue, from, to) });
    const res = await api.reorderQueue(from, to);
    if (!res.success) {
      updatePlaybackState({ queue: previous });
      showToast({ message: res.error || "排序更新失敗", type: "error" });
    }
  };

  const toggleFav = async (track: Track) => {
    if (!libraryReady) return;
    await useLibraryStore.getState().toggleFavorite(track);
  };

  return (
    <div className="flex flex-col gap-5">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--hairline)] pb-3.5">
        <div>
          <span className="sona-eyebrow">
            SHARED ROOM LEDGER · {String(queue.length).padStart(2, "0")} TRACKS ·{" "}
            {formatTime(totalDuration)}
          </span>
          <p className="m-0 mt-1 text-xs text-[var(--ink-2)]">
            拖曳任意曲目即可即時重排，第一首會自動於背景溫熱預載。
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            className="sona-btn-outline h-8 px-3 text-xs"
            onClick={onFocusSearch}
          >
            + 點歌
          </button>
          <button
            type="button"
            disabled={queue.length === 0 || clearing}
            onClick={() => void handleClear()}
            className="inline-flex h-8 items-center gap-1.5 rounded-[5px] border border-[var(--signal-err)]/40 bg-[var(--signal-err-soft)] px-3 text-xs font-semibold text-[var(--signal-err)] disabled:border-[var(--hairline)] disabled:bg-transparent disabled:text-[var(--ink-3)]"
          >
            {clearing ? <Loader2 size={13} className="animate-spin" /> : <Trash2 size={13} />}
            <span>清空</span>
          </button>
        </div>
      </header>

      {queue.length === 0 ? (
        <div className="sona-empty">
          <ListMusic size={34} strokeWidth={1.2} />
          <h3>待播清單目前為空</h3>
          <p>在上方 Omnibar 搜尋或貼上 YouTube 連結，或開啟左腔無線電台自動續播。</p>
          <button
            type="button"
            className="sona-btn-solid mt-2"
            onClick={onFocusSearch}
          >
            立即搜尋點歌
          </button>
        </div>
      ) : (
        <div className="sona-ledger">
          {queue.map((track, idx) => {
            const isNext = idx === 0;
            const isPreloaded = isNext && preloadedTrackId === track.videoId;
            const isFav = favIds.has(track.videoId);
            const thumb = track.thumbnail
              ? getOptimizedThumbnail(track.thumbnail, ThumbnailQuality.MEDIUM)
              : undefined;

            return (
              <div
                key={`${track.videoId}-${idx}`}
                draggable
                onDragStart={() => setDragIndex(idx)}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDropIndex(idx);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  if (dragIndex !== null) void handleReorder(dragIndex, idx);
                  setDragIndex(null);
                  setDropIndex(null);
                }}
                onDragEnd={() => {
                  setDragIndex(null);
                  setDropIndex(null);
                }}
                className={`sona-row group ${isNext ? "is-highlight" : ""} ${
                  dragIndex === idx ? "opacity-40" : ""
                } ${dropIndex === idx && dragIndex !== idx ? "border-t-2 border-t-[var(--vermilion)]" : ""}`}
              >
                <div className="flex items-center justify-center gap-0.5 text-[var(--ink-3)] cursor-grab active:cursor-grabbing">
                  <GripVertical size={12} className="opacity-50 group-hover:opacity-100" />
                  <span className="sona-row-idx">
                    {String(idx + 1).padStart(2, "0")}
                  </span>
                </div>

                <div className="sona-row-thumb">
                  {thumb ? (
                    <img src={thumb} alt={track.title} loading="lazy" decoding="async" />
                  ) : (
                    <Music2 size={16} className="text-[var(--ink-3)]" />
                  )}
                </div>

                <div className="sona-row-main">
                  <div className="sona-row-title">
                    {isNext && (
                      <span className={`sona-chip ${isPreloaded ? "is-hot" : "is-accent"}`}>
                        {isPreloaded ? "READY" : "NEXT"}
                      </span>
                    )}
                    {track.radioGenerated && (
                      <span className="sona-chip">RADIO</span>
                    )}
                    <span className="text" title={track.title}>
                      {track.title}
                    </span>
                  </div>
                  <div className="sona-row-sub">
                    {track.artistId ? (
                      <button
                        type="button"
                        className="sona-link-inline"
                        onClick={() =>
                          onInspectEntity({
                            kind: "artist",
                            id: track.artistId!,
                            name: track.artist,
                          })
                        }
                      >
                        {track.artist}
                      </button>
                    ) : (
                      <span>{track.artist}</span>
                    )}
                    {track.duration > 0 && (
                      <span className="mono ml-2 text-[11px] text-[var(--ink-3)]">
                        {formatTime(track.duration)}
                      </span>
                    )}
                    {track.requestedBy?.profileName && (
                      <span className="mono ml-2 text-[10px] uppercase text-[var(--ink-3)]">
                        · {track.requestedBy.profileName}
                      </span>
                    )}
                  </div>
                </div>

                <div className="sona-row-actions">
                  <button
                    type="button"
                    className={`sona-tool-btn h-8 w-8 ${isFav ? "is-active" : "opacity-0 group-hover:opacity-100 focus-visible:opacity-100"}`}
                    disabled={!libraryReady}
                    aria-label={isFav ? "取消收藏" : "收藏"}
                    onClick={() => void toggleFav(track)}
                  >
                    <Heart size={14} fill={isFav ? "currentColor" : "none"} />
                  </button>
                  <button
                    type="button"
                    className="sona-tool-btn h-8 w-8 opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
                    disabled={!libraryReady}
                    aria-label="加入歌單"
                    onClick={() => useLibraryStore.getState().openPlaylistPicker(track)}
                  >
                    <ListPlus size={14} />
                  </button>
                  <button
                    type="button"
                    className="sona-tool-btn h-8 w-8 text-[var(--ink-3)] hover:text-[var(--signal-err)]"
                    disabled={removingIdx === idx}
                    aria-label={`移除 ${track.title}`}
                    onClick={() => void handleRemove(idx)}
                  >
                    <X size={15} />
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
