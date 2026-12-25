import { useEffect, useState } from "react";
import {
  ArrowUpRight,
  Heart,
  ListPlus,
  Loader2,
  Music2,
  Play,
  Plus,
  Radio,
  RefreshCw,
} from "lucide-react";
import { useDiscoverStore } from "@/stores/discoverStore";
import { usePlayerStore } from "@/stores/playerStore";
import { getCurrentRequester, useLibraryStore } from "@/stores/libraryStore";
import { api } from "@/services/api";
import { useToast } from "@/components/ui/toast";
import { getOptimizedThumbnail, ThumbnailQuality } from "@/utils/thumbnail";
import type { DiscoverItem, DiscoverMarketCode, Track } from "@/types";
import type { SonaEntityTarget } from "./LiveDeck";

function CrateCard({
  item,
  onInspectEntity,
}: {
  item: DiscoverItem;
  onInspectEntity: (entity: SonaEntityTarget) => void;
}) {
  const [busy, setBusy] = useState(false);
  const connected = usePlayerStore((s) => s.connectionStatus === "connected");
  const isFav = useLibraryStore(
    (s) =>
      item.kind === "track" &&
      Boolean(s.snapshot?.favorites.some((f) => f.videoId === item.track.videoId)),
  );
  const libraryReady = useLibraryStore((s) => s.ready);
  const { showToast } = useToast();

  const thumb = item.thumbnail
    ? getOptimizedThumbnail(item.thumbnail, ThumbnailQuality.STANDARD)
    : undefined;

  const queueOrMix = async (mix = false) => {
    if (busy || !connected) return;
    setBusy(true);
    try {
      const requester = getCurrentRequester(useLibraryStore.getState().snapshot);
      if (mix && item.kind === "track") {
        const res = await api.createMix(item.track, requester);
        if (!res.success || !res.data) throw new Error(res.error || "建立 Mix 失敗");
        void useLibraryStore.getState().saveMix(item.track, res.data.tracks);
        showToast({ message: `已啟動 Mix（+${res.data.count} 首）`, type: "success" });
      } else {
        const res =
          item.kind === "track"
            ? await api.queueDiscoverTrack(item.track, requester)
            : await api.queueDiscoverCollection(item.kind, item.id, requester);
        if (!res.success) throw new Error(res.error || "加入佇列失敗");
        showToast({ message: `已加入佇列：${item.title}`, type: "success" });
      }
      void useDiscoverStore.getState().refreshMarkets();
    } catch (e) {
      showToast({
        message: e instanceof Error ? e.message : "操作失敗",
        type: "error",
      });
    } finally {
      setBusy(false);
    }
  };

  const openEntity = () => {
    if (item.kind === "album" || item.kind === "playlist") {
      onInspectEntity({ kind: item.kind, id: item.id, name: item.title });
    }
  };

  return (
    <article className="sona-crate-card">
      <div className="sona-crate-art">
        {thumb ? (
          <img src={thumb} alt={item.title} loading="lazy" decoding="async" />
        ) : (
          <div className="grid h-full w-full place-items-center text-[var(--ink-3)]">
            <Music2 size={28} strokeWidth={1.2} />
          </div>
        )}
        <span className="mono absolute left-2 top-2 rounded bg-black/70 px-1.5 py-0.5 text-[9px] font-semibold tracking-wider text-white/90">
          {item.kind === "track"
            ? item.presentation === "video"
              ? "MV"
              : "TRK"
            : item.kind === "album"
              ? "LP"
              : "SET"}
        </span>
        <button
          type="button"
          className="sona-crate-add"
          aria-label={`加入佇列：${item.title}`}
          disabled={busy || !connected}
          onClick={() => void queueOrMix(false)}
        >
          {busy ? (
            <Loader2 size={15} className="animate-spin" />
          ) : (
            <Plus size={17} strokeWidth={2.4} />
          )}
        </button>
      </div>

      <div className="mt-2.5 min-w-0">
        {item.kind === "track" ? (
          <h4
            className="m-0 truncate text-[13px] font-semibold text-[var(--ink)]"
            title={item.title}
          >
            {item.title}
          </h4>
        ) : (
          <button
            type="button"
            className="flex w-full items-center gap-1 border-0 bg-transparent p-0 text-left text-[13px] font-semibold text-[var(--ink)] hover:text-[var(--accent)]"
            onClick={openEntity}
          >
            <span className="truncate">{item.title}</span>
            <ArrowUpRight size={13} className="shrink-0 opacity-60" />
          </button>
        )}

        <div className="mt-0.5 truncate text-[11.5px] text-[var(--ink-2)]">
          {item.artist ? (
            <button
              type="button"
              className="sona-link-inline"
              onClick={() =>
                onInspectEntity({
                  kind: "artist",
                  id:
                    item.artistId ??
                    (item.kind === "track" ? item.track.artistId : undefined),
                  name: item.artist,
                })
              }
            >
              {item.artist}
            </button>
          ) : null}
        </div>

        <div className="mt-1.5 flex items-center justify-between">
          {item.kind === "track" ? (
            <>
              <button
                type="button"
                className="mono inline-flex items-center gap-1 border-0 bg-transparent p-0 text-[10px] font-medium tracking-wider text-[var(--ink-3)] hover:text-[var(--vermilion)]"
                disabled={busy || !connected}
                aria-label={`建立 Mix：${item.title}`}
                onClick={() => void queueOrMix(true)}
              >
                <Radio size={11} />
                MIX
              </button>
              <div className="flex items-center gap-0.5">
                <button
                  type="button"
                  className={`sona-tool-btn h-6 w-6 ${isFav ? "is-active" : ""}`}
                  disabled={!libraryReady}
                  aria-label={isFav ? "取消收藏" : "收藏"}
                  onClick={() =>
                    void useLibraryStore.getState().toggleFavorite(item.track)
                  }
                >
                  <Heart size={12} fill={isFav ? "currentColor" : "none"} />
                </button>
                <button
                  type="button"
                  className="sona-tool-btn h-6 w-6"
                  disabled={!libraryReady}
                  aria-label="加入歌單"
                  onClick={() =>
                    useLibraryStore.getState().openPlaylistPicker(item.track)
                  }
                >
                  <ListPlus size={12} />
                </button>
              </div>
            </>
          ) : (
            <button
              type="button"
              className="mono inline-flex items-center gap-1 border-0 bg-transparent p-0 text-[10px] tracking-wider text-[var(--ink-3)] hover:text-[var(--accent)]"
              onClick={openEntity}
            >
              OPEN {item.kind === "album" ? "LP" : "SET"}
              <ArrowUpRight size={11} />
            </button>
          )}
        </div>
      </div>
    </article>
  );
}

export function CratesPane({
  onInspectEntity,
}: {
  onInspectEntity: (entity: SonaEntityTarget) => void;
}) {
  const store = useDiscoverStore();
  const initialize = store.initialize;
  const connected = usePlayerStore((s) => s.connectionStatus === "connected");
  const [heroBusy, setHeroBusy] = useState(false);
  const [chartBusyId, setChartBusyId] = useState<string | null>(null);
  const { showToast } = useToast();

  useEffect(() => {
    void initialize();
  }, [initialize]);

  // If initial fetch happened before WebSocket settled, auto-retry once connected (never loops on API errors)
  useEffect(() => {
    if (
      connected &&
      !store.initialized &&
      !store.feedError &&
      !store.marketsError &&
      store.sections.length === 0 &&
      !store.isFeedLoading &&
      !store.isMarketsLoading
    ) {
      void initialize();
    }
  }, [
    connected,
    initialize,
    store.initialized,
    store.feedError,
    store.marketsError,
    store.sections.length,
    store.isFeedLoading,
    store.isMarketsLoading,
  ]);

  const marketItems = store.sections
    .filter((s) => s.origin !== "personal")
    .flatMap((s) => s.items);
  const allItems = store.sections.flatMap((s) => s.items);
  // Hero 優先挑選 YouTube Music 官方正方形歌曲或專輯，避免用 16:9 YouTube MV 當主視覺
  const featured =
    marketItems.find(
      (i) => i.kind === "track" && i.presentation !== "video" && i.thumbnail,
    ) ??
    marketItems.find((i) => i.kind !== "track" && i.thumbnail) ??
    allItems.find(
      (i) => i.kind === "track" && i.presentation !== "video" && i.thumbnail,
    ) ??
    marketItems.find((i) => i.thumbnail) ??
    allItems.find((i) => i.thumbnail);

  const marketLabel =
    store.markets.find((m) => m.code === store.selectedMarket)?.label ??
    store.selectedMarket;

  const playFeatured = async (mix = false) => {
    if (!featured || heroBusy || !connected) return;
    setHeroBusy(true);
    try {
      const requester = getCurrentRequester(useLibraryStore.getState().snapshot);
      if (mix && featured.kind === "track") {
        const res = await api.createMix(featured.track, requester);
        if (!res.success || !res.data) throw new Error(res.error || "建立 Mix 失敗");
        void useLibraryStore.getState().saveMix(featured.track, res.data.tracks);
        showToast({ message: `已建立 Mix（+${res.data.count} 首）`, type: "success" });
      } else {
        const res =
          featured.kind === "track"
            ? await api.queueDiscoverTrack(featured.track, requester)
            : await api.queueDiscoverCollection(featured.kind, featured.id, requester);
        if (!res.success) throw new Error(res.error || "加入失敗");
        showToast({ message: `已加入佇列：${featured.title}`, type: "success" });
      }
      void store.refreshMarkets();
    } catch (e) {
      showToast({ message: e instanceof Error ? e.message : "操作失敗", type: "error" });
    } finally {
      setHeroBusy(false);
    }
  };

  const queueChartTrack = async (track: Track) => {
    if (chartBusyId || !connected) return;
    setChartBusyId(track.videoId);
    try {
      const requester = getCurrentRequester(useLibraryStore.getState().snapshot);
      const res = await api.queueDiscoverTrack(track, requester);
      if (!res.success) throw new Error(res.error || "加入失敗");
      showToast({ message: `已加入佇列：${track.title}`, type: "success" });
    } catch (e) {
      showToast({ message: e instanceof Error ? e.message : "操作失敗", type: "error" });
    } finally {
      setChartBusyId(null);
    }
  };

  return (
    <div className="sona-crates">
      {/* Compact Market + Mood Filter Strip */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="sona-pill-row" role="group" aria-label="音樂心情">
          <button
            type="button"
            className="sona-pill"
            aria-pressed={!store.selectedMoodKey}
            onClick={() => void store.selectMood(null)}
          >
            全部精選
          </button>
          {store.moods.map((mood) => (
            <button
              key={mood.key}
              type="button"
              className="sona-pill"
              aria-pressed={store.selectedMoodKey === mood.key}
              onClick={() => void store.selectMood(mood.key)}
            >
              {mood.label}
            </button>
          ))}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <select
            aria-label="探索市場"
            value={store.selectedMarket}
            onChange={(e) =>
              void store.selectMarket(e.target.value as DiscoverMarketCode)
            }
            className="sona-input mono h-8 px-2.5 text-[11px]"
          >
            {store.markets.length ? (
              store.markets.map((m) => (
                <option key={m.code} value={m.code}>
                  {m.code} · {m.label}
                </option>
              ))
            ) : (
              <option value="TW">TW · 台灣</option>
            )}
          </select>
          <button
            type="button"
            className="sona-tool-btn h-8 w-8"
            aria-label="重新整理推薦"
            disabled={store.isFeedLoading}
            onClick={() => {
              void store.refreshMarkets();
              void store.refreshFeed();
            }}
          >
            <RefreshCw
              size={14}
              className={store.isFeedLoading ? "animate-spin" : ""}
            />
          </button>
        </div>
      </div>

      {/* Responsive Hero Banner: Swiss Split Card on Desktop, Full-Bleed Cinema Poster on Mobile */}
      {featured && (
        <section className="sona-editorial-banner" aria-label="精選推薦">
          {featured.thumbnail && (
            <img
              src={getOptimizedThumbnail(
                featured.thumbnail,
                ThumbnailQuality.HIGH,
              )}
              alt=""
              aria-hidden="true"
              className="sona-editorial-bg"
              decoding="async"
            />
          )}
          <div className="sona-editorial-scrim" aria-hidden="true" />
          <div className="sona-editorial-content">
            <span className="sona-eyebrow sona-editorial-eyebrow">
              CRATE SELECTION // {marketLabel}
            </span>
            <h1>
              挑一張好唱片，
              <br />
              放進 <em>Sound Room.</em>
            </h1>
            <p
              className="sona-editorial-meta"
              title={`${featured.title} — ${featured.artist}`}
            >
              <span>{featured.title}</span>
              {featured.artist && (
                <>
                  {" — "}
                  <button
                    type="button"
                    className="sona-link-inline sona-editorial-artist-link"
                    onClick={() =>
                      onInspectEntity({
                        kind: "artist",
                        id:
                          featured.artistId ??
                          (featured.kind === "track"
                            ? featured.track.artistId
                            : undefined),
                        name: featured.artist,
                      })
                    }
                  >
                    {featured.artist}
                  </button>
                </>
              )}
            </p>
            <div className="mt-4 flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                className="sona-btn-solid sona-editorial-btn-primary"
                disabled={heroBusy || !connected}
                onClick={() => void playFeatured(false)}
              >
                {heroBusy ? (
                  <Loader2 size={14} className="animate-spin" />
                ) : (
                  <Play size={14} fill="currentColor" />
                )}
                <span>點播精選</span>
              </button>
              {featured.kind === "track" && (
                <button
                  type="button"
                  className="sona-btn-outline sona-editorial-btn-glass"
                  disabled={heroBusy || !connected}
                  onClick={() => void playFeatured(true)}
                >
                  <Radio size={14} />
                  <span>展開 Mix</span>
                </button>
              )}
            </div>
          </div>

          <div className="sona-editorial-cover">
            {featured.thumbnail && (
              <img
                src={getOptimizedThumbnail(
                  featured.thumbnail,
                  ThumbnailQuality.HIGH,
                )}
                alt={featured.title}
                decoding="async"
              />
            )}
          </div>
        </section>
      )}

      {store.isFeedLoading && (
        <div role="status" className="flex items-center gap-2 sona-eyebrow">
          <Loader2 size={13} className="animate-spin" />
          <span>LOADING CRATES…</span>
        </div>
      )}

      {!store.isFeedLoading &&
        !store.isMarketsLoading &&
        store.sections.length === 0 &&
        store.topRequested.length === 0 && (
          <div className="sona-empty">
            <Music2 size={32} strokeWidth={1.2} />
            <h3>唱片架正在準備中</h3>
            <p>
              {store.feedError || store.marketsError || "暫時無法取得推薦唱片，請稍後再試。"}
            </p>
            <button
              type="button"
              className="sona-btn-solid mt-2"
              onClick={() => {
                void store.refreshMarkets();
                void store.refreshFeed();
              }}
            >
              重新載入唱片架
            </button>
          </div>
        )}

      {/* Room Top Requested Swiss Ledger */}
      {store.topRequested.length > 0 && !store.selectedMoodKey && (
        <section className="flex flex-col gap-3">
          <div className="flex items-end justify-between border-b border-[var(--hairline)] pb-2.5">
            <div>
              <h2 className="m-0 text-base font-bold tracking-tight">
                房間熱播榜
              </h2>
              <span className="sona-eyebrow">LOCAL ROOM REQUEST CHART</span>
            </div>
            <span className="sona-eyebrow">
              TOP {String(store.topRequested.length).padStart(2, "0")}
            </span>
          </div>

          <div className="grid grid-cols-1 gap-x-6 xl:grid-cols-2">
            {store.topRequested.slice(0, 8).map((entry) => (
              <div key={entry.track.videoId} className="sona-row">
                <span
                  className={`sona-row-idx ${entry.rank <= 3 ? "!text-[var(--vermilion)]" : ""}`}
                >
                  {String(entry.rank).padStart(2, "0")}
                </span>
                <div className="sona-row-thumb">
                  {entry.track.thumbnail ? (
                    <img
                      src={getOptimizedThumbnail(
                        entry.track.thumbnail,
                        ThumbnailQuality.MEDIUM,
                      )}
                      alt={entry.track.title}
                      loading="lazy"
                      onError={(e) => {
                        e.currentTarget.style.display = "none";
                      }}
                    />
                  ) : (
                    <Music2 size={15} className="text-[var(--ink-3)]" />
                  )}
                </div>
                <div className="sona-row-main">
                  <div className="sona-row-title">
                    <span className="text">{entry.track.title}</span>
                  </div>
                  <div className="sona-row-sub">
                    {entry.track.artist ? (
                      <button
                        type="button"
                        className="sona-link-inline"
                        onClick={() =>
                          onInspectEntity({
                            kind: "artist",
                            id: entry.track.artistId,
                            name: entry.track.artist,
                          })
                        }
                      >
                        {entry.track.artist}
                      </button>
                    ) : null}
                    {" · "}
                    {entry.requestCount} 次點播
                  </div>
                </div>
                <button
                  type="button"
                  className="sona-tool-btn h-8 w-8"
                  aria-label={`加入佇列：${entry.track.title}`}
                  disabled={chartBusyId === entry.track.videoId || !connected}
                  onClick={() => void queueChartTrack(entry.track)}
                >
                  {chartBusyId === entry.track.videoId ? (
                    <Loader2 size={14} className="animate-spin" />
                  ) : (
                    <Plus size={16} />
                  )}
                </button>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Curated Horizontal Vinyl Shelves */}
      {store.sections.map((section) => (
        <section key={section.id} className="flex flex-col gap-3.5">
          <div className="flex items-end justify-between border-b border-[var(--hairline)] pb-2.5">
            <div>
              <h2 className="m-0 text-base font-bold tracking-tight">
                {section.title}
              </h2>
              {section.subtitle && (
                <p className="m-0 mt-0.5 text-xs text-[var(--ink-3)]">
                  {section.subtitle}
                </p>
              )}
            </div>
            <span className="sona-eyebrow">
              {String(section.items.length).padStart(2, "0")} ITEMS
            </span>
          </div>

          <div className="sona-shelf" tabIndex={0} aria-label={section.title}>
            {section.items.map((item) => (
              <CrateCard
                key={`${item.kind}:${item.id}`}
                item={item}
                onInspectEntity={onInspectEntity}
              />
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}
