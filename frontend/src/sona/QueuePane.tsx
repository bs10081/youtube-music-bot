import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from "react";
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

interface RowMetric {
  top: number;
  height: number;
  mid: number;
}

interface ActiveDragSession {
  pointerId: number;
  fromIndex: number;
  overIndex: number;
  startClientY: number;
  lastClientY: number;
  startScrollTop: number;
  scrollEl: HTMLElement | null;
  rows: RowMetric[];
  draggedHeight: number;
  captureEl: HTMLElement | null;
}

interface PendingDragSession {
  pointerId: number;
  pointerType: string;
  index: number;
  startClientX: number;
  startClientY: number;
  captureEl: HTMLElement | null;
  timerId: number | null;
}

interface DragViewState {
  fromIndex: number;
  overIndex: number;
  draggedHeight: number;
}

const FALLBACK_ROW_HEIGHT = 64;
const LONG_PRESS_MS = 260;
const LONG_PRESS_MOVE_SLOP = 8;
const MOUSE_DRAG_SLOP = 5;
const AUTO_SCROLL_EDGE_PX = 56;
const AUTO_SCROLL_MAX_STEP = 10;

function computeTargetIndex(
  fromIndex: number,
  dy: number,
  rows: RowMetric[],
): number {
  if (rows.length <= 1 || fromIndex < 0 || fromIndex >= rows.length) {
    return fromIndex;
  }
  const draggedMid = rows[fromIndex].mid + dy;
  let target = fromIndex;
  if (dy > 0) {
    for (let i = fromIndex + 1; i < rows.length; i++) {
      if (draggedMid > rows[i].mid) {
        target = i;
      } else {
        break;
      }
    }
  } else if (dy < 0) {
    for (let i = fromIndex - 1; i >= 0; i--) {
      if (draggedMid < rows[i].mid) {
        target = i;
      } else {
        break;
      }
    }
  }
  return target;
}

function isInteractiveElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return Boolean(target.closest("button, a, input, select, textarea"));
}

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
  const playlists = useLibraryStore((s) => s.snapshot?.playlists);
  const libraryReady = useLibraryStore((s) => s.ready);
  const { showToast } = useToast();

  const [dragView, setDragView] = useState<DragViewState | null>(null);
  const [removingIdx, setRemovingIdx] = useState<number | null>(null);
  const [clearing, setClearing] = useState(false);

  const ledgerRef = useRef<HTMLDivElement | null>(null);
  const rowRefs = useRef<(HTMLDivElement | null)[]>([]);
  const activeDragRef = useRef<ActiveDragSession | null>(null);
  const pendingDragRef = useRef<PendingDragSession | null>(null);
  const rafRef = useRef<number | null>(null);
  const suppressClickRef = useRef(false);
  const cleanupListenersRef = useRef<(() => void) | null>(null);

  const favIds = useMemo(
    () => new Set((favorites ?? []).map((f) => f.videoId)),
    [favorites],
  );

  const playlistTrackIds = useMemo(() => {
    const ids = new Set<string>();
    for (const pl of playlists ?? []) {
      for (const entry of pl.tracks) {
        ids.add(entry.track.videoId);
      }
    }
    return ids;
  }, [playlists]);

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

  const handleReorder = useCallback(
    async (from: number, to: number) => {
      const currentQueue = usePlayerStore.getState().playbackState.queue;
      if (
        from === to ||
        from < 0 ||
        to < 0 ||
        from >= currentQueue.length ||
        to >= currentQueue.length
      ) {
        return;
      }
      const previous = currentQueue;
      updatePlaybackState({ queue: reorderItems(currentQueue, from, to) });
      const res = await api.reorderQueue(from, to);
      if (!res.success) {
        updatePlaybackState({ queue: previous });
        showToast({ message: res.error || "排序更新失敗", type: "error" });
      }
    },
    [showToast, updatePlaybackState],
  );

  const handleReorderRef = useRef(handleReorder);
  handleReorderRef.current = handleReorder;
  const beginDragRef = useRef<
    (
      index: number,
      pointerId: number,
      clientY: number,
      captureEl: HTMLElement | null,
    ) => void
  >(() => {});

  const stopAutoScroll = useCallback(() => {
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  }, []);

  const clearPendingDrag = useCallback(() => {
    const pending = pendingDragRef.current;
    if (pending) {
      if (pending.timerId !== null) {
        window.clearTimeout(pending.timerId);
      }
      pendingDragRef.current = null;
    }
  }, []);

  const updateDragPosition = useCallback((clientY: number) => {
    const session = activeDragRef.current;
    if (!session) return;
    session.lastClientY = clientY;

    const currentScrollTop = session.scrollEl ? session.scrollEl.scrollTop : 0;
    const rawDy = clientY - session.startClientY + (currentScrollTop - session.startScrollTop);

    const firstRow = session.rows[0];
    const lastRow = session.rows[session.rows.length - 1];
    const originRow = session.rows[session.fromIndex];
    const minDy = firstRow && originRow ? firstRow.top - originRow.top - 24 : rawDy;
    const maxDy =
      lastRow && originRow
        ? lastRow.top + lastRow.height - (originRow.top + originRow.height) + 24
        : rawDy;
    const clampedDy = Math.max(minDy, Math.min(maxDy, rawDy));

    const draggedEl = rowRefs.current[session.fromIndex];
    if (draggedEl) {
      draggedEl.style.transform = `translate3d(0, ${clampedDy}px, 0) scale(1.015)`;
    }

    const nextOver = computeTargetIndex(session.fromIndex, clampedDy, session.rows);
    if (nextOver !== session.overIndex) {
      session.overIndex = nextOver;
      if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
        try {
          navigator.vibrate(6);
        } catch {
          // Ignore unsupported haptics
        }
      }
      setDragView({
        fromIndex: session.fromIndex,
        overIndex: nextOver,
        draggedHeight: session.draggedHeight,
      });
    }
  }, []);

  const finishDrag = useCallback(
    (commit: boolean) => {
      stopAutoScroll();
      clearPendingDrag();
      cleanupListenersRef.current?.();
      cleanupListenersRef.current = null;

      const session = activeDragRef.current;
      if (!session) return;
      activeDragRef.current = null;

      const draggedEl = rowRefs.current[session.fromIndex];
      if (draggedEl) {
        draggedEl.style.transform = "";
      }

      try {
        session.captureEl?.releasePointerCapture?.(session.pointerId);
      } catch {
        // Ignore if pointer capture was already released
      }

      setDragView(null);

      if (commit && session.fromIndex !== session.overIndex) {
        suppressClickRef.current = true;
        window.setTimeout(() => {
          suppressClickRef.current = false;
        }, 120);
        void handleReorderRef.current(session.fromIndex, session.overIndex);
      }
    },
    [clearPendingDrag, stopAutoScroll],
  );

  const startAutoScrollLoop = useCallback(() => {
    stopAutoScroll();
    const tick = () => {
      const session = activeDragRef.current;
      if (!session) return;
      const scrollEl = session.scrollEl;
      if (scrollEl) {
        const rect = scrollEl.getBoundingClientRect();
        let delta = 0;
        if (session.lastClientY < rect.top + AUTO_SCROLL_EDGE_PX && scrollEl.scrollTop > 0) {
          const ratio = (rect.top + AUTO_SCROLL_EDGE_PX - session.lastClientY) / AUTO_SCROLL_EDGE_PX;
          delta = -Math.max(2, Math.ceil(Math.min(1, ratio) * AUTO_SCROLL_MAX_STEP));
        } else if (
          session.lastClientY > rect.bottom - AUTO_SCROLL_EDGE_PX &&
          scrollEl.scrollTop + scrollEl.clientHeight < scrollEl.scrollHeight
        ) {
          const ratio =
            (session.lastClientY - (rect.bottom - AUTO_SCROLL_EDGE_PX)) / AUTO_SCROLL_EDGE_PX;
          delta = Math.max(2, Math.ceil(Math.min(1, ratio) * AUTO_SCROLL_MAX_STEP));
        }
        if (delta !== 0) {
          scrollEl.scrollTop += delta;
          updateDragPosition(session.lastClientY);
        }
      }
      rafRef.current = window.requestAnimationFrame(tick);
    };
    rafRef.current = window.requestAnimationFrame(tick);
  }, [stopAutoScroll, updateDragPosition]);

  const attachDragListeners = useCallback(() => {
    cleanupListenersRef.current?.();

    const onPointerMove = (e: PointerEvent) => {
      const active = activeDragRef.current;
      if (active) {
        if (e.pointerId !== active.pointerId) return;
        updateDragPosition(e.clientY);
        return;
      }

      const pending = pendingDragRef.current;
      if (!pending || e.pointerId !== pending.pointerId) return;

      const dist = Math.hypot(
        e.clientX - pending.startClientX,
        e.clientY - pending.startClientY,
      );

      if (pending.pointerType === "mouse") {
        if (dist >= MOUSE_DRAG_SLOP) {
          const { index, pointerId, captureEl } = pending;
          clearPendingDrag();
          beginDragRef.current(index, pointerId, e.clientY, captureEl);
        }
      } else if (dist > LONG_PRESS_MOVE_SLOP) {
        // User is scrolling the queue normally — cancel long-press immediately
        clearPendingDrag();
        cleanupListenersRef.current?.();
        cleanupListenersRef.current = null;
      }
    };

    const onPointerUp = (e: PointerEvent) => {
      const active = activeDragRef.current;
      if (active && e.pointerId === active.pointerId) {
        finishDrag(true);
        return;
      }
      const pending = pendingDragRef.current;
      if (pending && e.pointerId === pending.pointerId) {
        clearPendingDrag();
        cleanupListenersRef.current?.();
        cleanupListenersRef.current = null;
      }
    };

    const onPointerCancel = (e: PointerEvent) => {
      const active = activeDragRef.current;
      if (active && e.pointerId === active.pointerId) {
        finishDrag(false);
        return;
      }
      const pending = pendingDragRef.current;
      if (pending && e.pointerId === pending.pointerId) {
        clearPendingDrag();
        cleanupListenersRef.current?.();
        cleanupListenersRef.current = null;
      }
    };

    // Belt-and-suspenders iOS Safari scroll lock ONLY while a drag is actively engaged
    const onTouchMove = (e: TouchEvent) => {
      if (activeDragRef.current && e.cancelable) {
        e.preventDefault();
      }
    };

    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerCancel);
    window.addEventListener("touchmove", onTouchMove, { passive: false });

    cleanupListenersRef.current = () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerCancel);
      window.removeEventListener("touchmove", onTouchMove);
    };
  }, [clearPendingDrag, finishDrag, updateDragPosition]);

  const beginDrag = useCallback(
    (
      index: number,
      pointerId: number,
      clientY: number,
      captureEl: HTMLElement | null,
    ) => {
      const currentQueue = usePlayerStore.getState().playbackState.queue;
      if (currentQueue.length <= 1 || index < 0 || index >= currentQueue.length) {
        return;
      }

      const scrollEl =
        (ledgerRef.current?.closest(".sona-pane") as HTMLElement | null) ?? null;
      const containerTop = scrollEl ? scrollEl.getBoundingClientRect().top : 0;
      const startScrollTop = scrollEl ? scrollEl.scrollTop : 0;

      const rows: RowMetric[] = currentQueue.map((_, i) => {
        const el = rowRefs.current[i];
        const rect = el?.getBoundingClientRect();
        if (rect && rect.height > 0) {
          const top = rect.top - containerTop + startScrollTop;
          return {
            top,
            height: rect.height,
            mid: top + rect.height / 2,
          };
        }
        const top = i * FALLBACK_ROW_HEIGHT;
        return {
          top,
          height: FALLBACK_ROW_HEIGHT,
          mid: top + FALLBACK_ROW_HEIGHT / 2,
        };
      });

      const draggedHeight = rows[index]?.height || FALLBACK_ROW_HEIGHT;

      try {
        captureEl?.setPointerCapture?.(pointerId);
      } catch {
        // Ignore synthetic test events without active pointer
      }

      activeDragRef.current = {
        pointerId,
        fromIndex: index,
        overIndex: index,
        startClientY: clientY,
        lastClientY: clientY,
        startScrollTop,
        scrollEl,
        rows,
        draggedHeight,
        captureEl,
      };

      if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
        try {
          navigator.vibrate(10);
        } catch {
          // Ignore unsupported haptics
        }
      }

      setDragView({
        fromIndex: index,
        overIndex: index,
        draggedHeight,
      });

      attachDragListeners();
      startAutoScrollLoop();
    },
    [attachDragListeners, startAutoScrollLoop],
  );
  beginDragRef.current = beginDrag;

  // Cancel active drag cleanly if component unmounts
  useEffect(() => {
    return () => {
      stopAutoScroll();
      clearPendingDrag();
      cleanupListenersRef.current?.();
      cleanupListenersRef.current = null;
      activeDragRef.current = null;
    };
  }, [clearPendingDrag, stopAutoScroll]);

  const handleGripPointerDown = (
    e: ReactPointerEvent<HTMLButtonElement>,
    idx: number,
  ) => {
    if (queue.length <= 1) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    e.stopPropagation();
    if (e.pointerType === "mouse") {
      e.preventDefault();
    }
    beginDrag(idx, e.pointerId, e.clientY, e.currentTarget);
  };

  const handleRowPointerDown = (
    e: ReactPointerEvent<HTMLDivElement>,
    idx: number,
  ) => {
    if (queue.length <= 1) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (isInteractiveElement(e.target)) return;

    clearPendingDrag();
    const rowEl = e.currentTarget;

    if (e.pointerType === "mouse") {
      pendingDragRef.current = {
        pointerId: e.pointerId,
        pointerType: e.pointerType,
        index: idx,
        startClientX: e.clientX,
        startClientY: e.clientY,
        captureEl: rowEl,
        timerId: null,
      };
      attachDragListeners();
      return;
    }

    // Touch / Pen on row body: activate drag after a short long-press while preserving native scroll
    const pointerId = e.pointerId;
    const startClientY = e.clientY;
    const timerId = window.setTimeout(() => {
      const pending = pendingDragRef.current;
      if (!pending || pending.pointerId !== pointerId) return;
      clearPendingDrag();
      beginDrag(idx, pointerId, startClientY, rowEl);
    }, LONG_PRESS_MS);

    pendingDragRef.current = {
      pointerId,
      pointerType: e.pointerType,
      index: idx,
      startClientX: e.clientX,
      startClientY: e.clientY,
      captureEl: rowEl,
      timerId,
    };
    attachDragListeners();
  };

  const handleGripKeyDown = (
    e: ReactKeyboardEvent<HTMLButtonElement>,
    idx: number,
  ) => {
    if (e.key === "ArrowUp" && idx > 0) {
      e.preventDefault();
      void handleReorder(idx, idx - 1);
    } else if (e.key === "ArrowDown" && idx < queue.length - 1) {
      e.preventDefault();
      void handleReorder(idx, idx + 1);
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
            拖曳左側握把或長按曲目即可上下重排，第一首會自動於背景溫熱預載。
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
        <div
          ref={ledgerRef}
          className={`sona-ledger ${dragView ? "is-dragging" : ""}`}
        >
          {queue.map((track, idx) => {
            const isNext = idx === 0;
            const isPreloaded = isNext && preloadedTrackId === track.videoId;
            const isFav = favIds.has(track.videoId);
            const inPlaylist = playlistTrackIds.has(track.videoId);
            const thumb = track.thumbnail
              ? getOptimizedThumbnail(track.thumbnail, ThumbnailQuality.MEDIUM)
              : undefined;

            const isDraggedRow = dragView?.fromIndex === idx;
            let shiftY = 0;
            if (dragView && !isDraggedRow) {
              if (
                dragView.fromIndex < dragView.overIndex &&
                idx > dragView.fromIndex &&
                idx <= dragView.overIndex
              ) {
                shiftY = -dragView.draggedHeight;
              } else if (
                dragView.fromIndex > dragView.overIndex &&
                idx >= dragView.overIndex &&
                idx < dragView.fromIndex
              ) {
                shiftY = dragView.draggedHeight;
              }
            }

            return (
              <div
                key={`${track.videoId}-${idx}`}
                ref={(el) => {
                  rowRefs.current[idx] = el;
                }}
                onPointerDown={(e) => handleRowPointerDown(e, idx)}
                onClickCapture={(e) => {
                  if (suppressClickRef.current) {
                    e.preventDefault();
                    e.stopPropagation();
                  }
                }}
                style={
                  !isDraggedRow && shiftY !== 0
                    ? { transform: `translate3d(0, ${shiftY}px, 0)` }
                    : undefined
                }
                className={`sona-row is-queue-row group ${isNext ? "is-highlight" : ""} ${
                  isDraggedRow ? "is-dragging" : ""
                }`}
              >
                <button
                  type="button"
                  className="sona-drag-handle"
                  disabled={queue.length <= 1}
                  aria-label={`拖曳重排：${track.title}`}
                  title="拖曳上下重排（或按方向鍵 ↑ ↓）"
                  onPointerDown={(e) => handleGripPointerDown(e, idx)}
                  onKeyDown={(e) => handleGripKeyDown(e, idx)}
                  onClick={(e) => e.stopPropagation()}
                >
                  <GripVertical
                    size={15}
                    className="opacity-70 group-hover:opacity-100"
                  />
                  <span className="sona-row-idx">
                    {String(idx + 1).padStart(2, "0")}
                  </span>
                </button>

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
                    className={`sona-tool-btn h-8 w-8 ${isFav ? "is-active" : ""}`}
                    disabled={!libraryReady}
                    aria-label={isFav ? "取消收藏" : "收藏"}
                    aria-pressed={isFav}
                    title={isFav ? "已收藏（點擊取消）" : "加入收藏"}
                    onClick={() => void toggleFav(track)}
                  >
                    <Heart size={14} fill={isFav ? "currentColor" : "none"} />
                  </button>
                  <button
                    type="button"
                    className={`sona-tool-btn h-8 w-8 ${inPlaylist ? "is-active" : ""}`}
                    disabled={!libraryReady}
                    aria-label={inPlaylist ? "已加入歌單，管理歌單" : "加入歌單"}
                    aria-pressed={inPlaylist}
                    title={inPlaylist ? "已收錄於歌單（點擊管理）" : "加入個人歌單"}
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
