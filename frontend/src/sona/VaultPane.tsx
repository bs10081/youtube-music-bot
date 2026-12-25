import { useMemo, useState, type FormEvent } from "react";
import {
  ArrowLeft,
  Check,
  Copy,
  Heart,
  History,
  Laptop,
  ListMusic,
  Loader2,
  Music2,
  Play,
  Plus,
  Radio,
  Smartphone,
  Trash2,
  X,
} from "lucide-react";
import {
  getCurrentDevice,
  getCurrentRequester,
  useLibraryStore,
} from "@/stores/libraryStore";
import { usePlayerStore } from "@/stores/playerStore";
import { api } from "@/services/api";
import { useToast } from "@/components/ui/toast";
import { formatTime } from "@/utils/format";
import { getOptimizedThumbnail, ThumbnailQuality } from "@/utils/thumbnail";
import type { Track } from "@/types";

type VaultTab = "playlists" | "favorites" | "history" | "mixes" | "sync";

export function VaultPane() {
  const snapshot = useLibraryStore((s) => s.snapshot);
  const ready = useLibraryStore((s) => s.ready);
  const syncStatus = useLibraryStore((s) => s.syncStatus);
  const syncPairCode = useLibraryStore((s) => s.syncPairCode);
  const syncError = useLibraryStore((s) => s.syncError);
  const connected = usePlayerStore((s) => s.connectionStatus === "connected");
  const { showToast } = useToast();

  const [tab, setTab] = useState<VaultTab>("playlists");
  const [activePlaylistId, setActivePlaylistId] = useState<string | null>(null);
  const [newPlaylistName, setNewPlaylistName] = useState("");
  const [pairCodeInput, setPairCodeInput] = useState("");
  const [profileInput, setProfileInput] = useState("");
  const [filter, setFilter] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const playlists = snapshot?.playlists ?? [];
  const favorites = snapshot?.favorites ?? [];
  const history = snapshot?.history ?? [];
  const savedMixes = snapshot?.savedMixes ?? [];
  const pairedDevices = snapshot?.pairedDevices ?? [];
  const currentDevice = getCurrentDevice(snapshot);
  const currentRequester = getCurrentRequester(snapshot);

  const activePlaylist = useMemo(
    () => playlists.find((p) => p.id === activePlaylistId) ?? null,
    [playlists, activePlaylistId],
  );

  const q = filter.trim().toLowerCase();

  const filteredFavorites = useMemo(
    () =>
      q
        ? favorites.filter((f) =>
            `${f.track.title} ${f.track.artist}`.toLowerCase().includes(q),
          )
        : favorites,
    [favorites, q],
  );

  const filteredHistory = useMemo(
    () =>
      q
        ? history.filter((h) =>
            `${h.track.title} ${h.track.artist}`.toLowerCase().includes(q),
          )
        : history,
    [history, q],
  );

  const queueTrack = async (track: Track) => {
    if (!connected || busyId) return;
    setBusyId(track.videoId);
    try {
      const res = await api.addToQueue(track, currentRequester);
      if (!res.success) throw new Error(res.error || "加入失敗");
      showToast({ message: `已加入佇列：${track.title}`, type: "success" });
    } catch (e) {
      showToast({ message: e instanceof Error ? e.message : "操作失敗", type: "error" });
    } finally {
      setBusyId(null);
    }
  };

  const playPlaylist = async (playlistId: string, tracks: Track[], replace: boolean) => {
    if (!connected || tracks.length === 0 || busyId) return;
    setBusyId(playlistId);
    try {
      const res = replace
        ? await api.playPlaylist(playlistId, tracks, currentRequester)
        : await api.queuePlaylist(playlistId, tracks, currentRequester);
      if (!res.success) throw new Error(res.error || "播放歌單失敗");
      showToast({
        message: replace
          ? `開始播放歌單（${tracks.length} 首）`
          : `已將 ${tracks.length} 首加入佇列`,
        type: "success",
      });
    } catch (e) {
      showToast({ message: e instanceof Error ? e.message : "操作失敗", type: "error" });
    } finally {
      setBusyId(null);
    }
  };

  const handleCreatePlaylist = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = newPlaylistName.trim();
    if (!trimmed) return;
    const created = await useLibraryStore.getState().createPlaylist(trimmed);
    setNewPlaylistName("");
    setActivePlaylistId(created.id);
    showToast({ message: `已建立歌單「${created.name}」`, type: "success" });
  };

  const handlePair = async (e: FormEvent) => {
    e.preventDefault();
    const code = pairCodeInput.trim().toUpperCase();
    if (!code || !snapshot || !currentDevice) return;
    setBusyId("PAIR");
    try {
      const res = await api.pairSyncSession({
        pairCode: code,
        profileId: snapshot.profileId,
        device: {
          id: currentDevice.id,
          name: currentDevice.displayName,
          reportedName: currentDevice.reportedName,
          kind: currentDevice.kind,
          metadata: currentDevice.metadata,
        },
      });
      if (!res.success || !res.data) throw new Error(res.error || "配對碼無效");
      await useLibraryStore.getState().applySyncSession(res.data);
      setPairCodeInput("");
      showToast({ message: "裝置配對成功，已開始同步曲庫", type: "success" });
    } catch (err) {
      showToast({
        message: err instanceof Error ? err.message : "配對失敗",
        type: "error",
      });
    } finally {
      setBusyId(null);
    }
  };

  const handleUpdateProfileName = async (e: FormEvent) => {
    e.preventDefault();
    const next = profileInput.trim();
    if (!next || !snapshot?.syncSessionId) return;
    const res = await api.updateSyncProfileName(snapshot.syncSessionId, next);
    if (res.success && res.data) {
      await useLibraryStore.getState().updateProfileName(res.data.profileName);
      setProfileInput("");
      showToast({ message: `使用者名稱已更新為「${res.data.profileName}」`, type: "success" });
    }
  };

  const copyPairCode = () => {
    if (!syncPairCode) return;
    void navigator.clipboard?.writeText(syncPairCode);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  if (!ready) {
    return (
      <div className="sona-empty">
        <Loader2 size={24} className="animate-spin text-[var(--vermilion)]" />
        <span className="sona-eyebrow">OPENING PERSONAL VAULT…</span>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-5">
      {/* Sub-navigation Strip */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--hairline)] pb-3">
        <div className="sona-pill-row" role="tablist" aria-label="個人曲庫分類">
          {(
            [
              ["playlists", `歌單 (${playlists.length})`],
              ["favorites", `收藏 (${favorites.length})`],
              ["history", `紀錄 (${history.length})`],
              ["mixes", `Mix (${savedMixes.length})`],
              ["sync", `跨裝置同步`],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              className="sona-pill"
              aria-pressed={tab === id}
              onClick={() => {
                setTab(id);
                setActivePlaylistId(null);
              }}
            >
              {label}
            </button>
          ))}
        </div>

        {(tab === "favorites" || tab === "history") && (
          <input
            type="text"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="篩選歌名或歌手…"
            className="sona-input h-8 w-44 text-xs"
          />
        )}
      </div>

      {/* Choreographed Sub-Pane Transition */}
      <div
        key={`${tab}:${activePlaylistId ?? "root"}`}
        className="sona-motion-subpane flex flex-col gap-5"
      >
      {/* TAB 1: PLAYLISTS */}
      {tab === "playlists" &&
        (activePlaylist ? (
          <div className="flex flex-col gap-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  className="sona-tool-btn h-8 w-8"
                  onClick={() => setActivePlaylistId(null)}
                  aria-label="返回歌單列表"
                >
                  <ArrowLeft size={15} />
                </button>
                <div>
                  <h3 className="m-0 text-base font-bold">{activePlaylist.name}</h3>
                  <span className="sona-eyebrow">
                    {activePlaylist.tracks.length} TRACKS
                  </span>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  className="sona-btn-solid h-8 px-3 text-xs"
                  disabled={!connected || activePlaylist.tracks.length === 0}
                  onClick={() =>
                    void playPlaylist(
                      activePlaylist.id,
                      activePlaylist.tracks.map((e) => e.track),
                      true,
                    )
                  }
                >
                  <Play size={13} fill="currentColor" />
                  <span>立即播放</span>
                </button>
                <button
                  type="button"
                  className="sona-btn-outline h-8 px-3 text-xs"
                  disabled={!connected || activePlaylist.tracks.length === 0}
                  onClick={() =>
                    void playPlaylist(
                      activePlaylist.id,
                      activePlaylist.tracks.map((e) => e.track),
                      false,
                    )
                  }
                >
                  <Plus size={13} />
                  <span>加入佇列</span>
                </button>
              </div>
            </div>

            {activePlaylist.tracks.length === 0 ? (
              <div className="sona-empty">
                <ListMusic size={30} strokeWidth={1.2} />
                <h3>此歌單尚無曲目</h3>
                <p>在探索、搜尋或播放唱盤點選「＋歌單」即可將歌曲收進這裡。</p>
              </div>
            ) : (
              <div className="sona-ledger">
                {activePlaylist.tracks.map((entry, idx) => (
                  <div key={entry.id} className="sona-row group">
                    <span className="sona-row-idx">
                      {String(idx + 1).padStart(2, "0")}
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
                        />
                      ) : (
                        <Music2 size={14} className="text-[var(--ink-3)]" />
                      )}
                    </div>
                    <div className="sona-row-main">
                      <div className="sona-row-title">
                        <span className="text">{entry.track.title}</span>
                      </div>
                      <div className="sona-row-sub">
                        {entry.track.artist}
                        {entry.track.duration > 0 && (
                          <span className="mono ml-2 text-[11px] text-[var(--ink-3)]">
                            {formatTime(entry.track.duration)}
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="sona-row-actions">
                      <button
                        type="button"
                        className="sona-tool-btn h-8 w-8"
                        disabled={!connected || busyId === entry.track.videoId}
                        aria-label={`加入佇列：${entry.track.title}`}
                        onClick={() => void queueTrack(entry.track)}
                      >
                        <Plus size={15} />
                      </button>
                      <button
                        type="button"
                        className="sona-tool-btn h-8 w-8 text-[var(--ink-3)] hover:text-[var(--signal-err)]"
                        aria-label={`從歌單移除：${entry.track.title}`}
                        onClick={() =>
                          void useLibraryStore
                            .getState()
                            .removeTrackFromPlaylist(activePlaylist.id, entry.id)
                        }
                      >
                        <X size={14} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : (
          <div className="flex flex-col gap-4">
            <form onSubmit={(e) => void handleCreatePlaylist(e)} className="flex gap-2">
              <input
                type="text"
                value={newPlaylistName}
                onChange={(e) => setNewPlaylistName(e.target.value)}
                placeholder="建立新歌單名稱…"
                className="sona-input flex-1"
              />
              <button
                type="submit"
                disabled={!newPlaylistName.trim()}
                className="sona-btn-solid"
              >
                <Plus size={14} />
                <span>建立</span>
              </button>
            </form>

            {playlists.length === 0 ? (
              <div className="sona-empty">
                <ListMusic size={32} strokeWidth={1.2} />
                <h3>尚未建立任何歌單</h3>
                <p>為不同心境收攏專屬歌單，已配對的裝置都會一同記住。</p>
              </div>
            ) : (
              <div className="sona-ledger">
                {playlists.map((pl, idx) => (
                  <div key={pl.id} className="sona-row group">
                    <span className="sona-row-idx">
                      {String(idx + 1).padStart(2, "0")}
                    </span>
                    <button
                      type="button"
                      className="sona-row-thumb border-0 p-0"
                      onClick={() => setActivePlaylistId(pl.id)}
                    >
                      {pl.tracks[0]?.track.thumbnail ? (
                        <img
                          src={getOptimizedThumbnail(
                            pl.tracks[0].track.thumbnail,
                            ThumbnailQuality.MEDIUM,
                          )}
                          alt={pl.name}
                        />
                      ) : (
                        <ListMusic size={16} className="text-[var(--ink-3)]" />
                      )}
                    </button>
                    <button
                      type="button"
                      className="sona-row-main border-0 bg-transparent p-0 text-left"
                      onClick={() => setActivePlaylistId(pl.id)}
                    >
                      <div className="sona-row-title">
                        <span className="text">{pl.name}</span>
                      </div>
                      <div className="sona-row-sub">
                        {pl.tracks.length} 首歌曲
                      </div>
                    </button>
                    <div className="sona-row-actions">
                      <button
                        type="button"
                        className="sona-tool-btn h-8 w-8"
                        disabled={!connected || pl.tracks.length === 0}
                        aria-label={`播放歌單 ${pl.name}`}
                        onClick={() =>
                          void playPlaylist(
                            pl.id,
                            pl.tracks.map((e) => e.track),
                            true,
                          )
                        }
                      >
                        <Play size={14} fill="currentColor" />
                      </button>
                      <button
                        type="button"
                        className="sona-tool-btn h-8 w-8 text-[var(--ink-3)] hover:text-[var(--signal-err)]"
                        aria-label={`刪除歌單 ${pl.name}`}
                        onClick={() => {
                          if (window.confirm(`確定刪除歌單「${pl.name}」？`)) {
                            void useLibraryStore.getState().deletePlaylist(pl.id);
                          }
                        }}
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        ))}

      {/* TAB 2: FAVORITES */}
      {tab === "favorites" &&
        (filteredFavorites.length === 0 ? (
          <div className="sona-empty">
            <Heart size={32} strokeWidth={1.2} />
            <h3>尚無收藏歌曲</h3>
            <p>按下任意曲目旁的愛心，即可收進你的永久收藏清單。</p>
          </div>
        ) : (
          <div className="sona-ledger">
            {filteredFavorites.map((fav, idx) => (
              <div key={fav.videoId} className="sona-row group">
                <span className="sona-row-idx">
                  {String(idx + 1).padStart(2, "0")}
                </span>
                <div className="sona-row-thumb">
                  {fav.track.thumbnail ? (
                    <img
                      src={getOptimizedThumbnail(
                        fav.track.thumbnail,
                        ThumbnailQuality.MEDIUM,
                      )}
                      alt={fav.track.title}
                      loading="lazy"
                    />
                  ) : (
                    <Music2 size={14} className="text-[var(--ink-3)]" />
                  )}
                </div>
                <div className="sona-row-main">
                  <div className="sona-row-title">
                    <span className="text">{fav.track.title}</span>
                  </div>
                  <div className="sona-row-sub">
                    {fav.track.artist}
                    {fav.track.duration > 0 && (
                      <span className="mono ml-2 text-[11px] text-[var(--ink-3)]">
                        {formatTime(fav.track.duration)}
                      </span>
                    )}
                  </div>
                </div>
                <div className="sona-row-actions">
                  <button
                    type="button"
                    className="sona-tool-btn is-active h-8 w-8"
                    aria-label="取消收藏"
                    onClick={() =>
                      void useLibraryStore.getState().toggleFavorite(fav.track)
                    }
                  >
                    <Heart size={14} fill="currentColor" />
                  </button>
                  <button
                    type="button"
                    className="sona-tool-btn h-8 w-8"
                    disabled={!connected || busyId === fav.track.videoId}
                    aria-label={`加入佇列：${fav.track.title}`}
                    onClick={() => void queueTrack(fav.track)}
                  >
                    <Plus size={16} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        ))}

      {/* TAB 3: HISTORY */}
      {tab === "history" &&
        (filteredHistory.length === 0 ? (
          <div className="sona-empty">
            <History size={32} strokeWidth={1.2} />
            <h3>尚無播放紀錄</h3>
            <p>播放過的每一首曲目都會自動記錄於此。</p>
          </div>
        ) : (
          <div className="sona-ledger">
            {filteredHistory.slice(0, 80).map((item, idx) => (
              <div key={item.id} className="sona-row">
                <span className="sona-row-idx">
                  {String(idx + 1).padStart(2, "0")}
                </span>
                <div className="sona-row-thumb">
                  {item.track.thumbnail ? (
                    <img
                      src={getOptimizedThumbnail(
                        item.track.thumbnail,
                        ThumbnailQuality.MEDIUM,
                      )}
                      alt={item.track.title}
                      loading="lazy"
                    />
                  ) : (
                    <Music2 size={14} className="text-[var(--ink-3)]" />
                  )}
                </div>
                <div className="sona-row-main">
                  <div className="sona-row-title">
                    <span className="text">{item.track.title}</span>
                  </div>
                  <div className="sona-row-sub">{item.track.artist}</div>
                </div>
                <button
                  type="button"
                  className="sona-tool-btn h-8 w-8"
                  disabled={!connected || busyId === item.track.videoId}
                  aria-label={`再次點播：${item.track.title}`}
                  onClick={() => void queueTrack(item.track)}
                >
                  <Plus size={16} />
                </button>
              </div>
            ))}
          </div>
        ))}

      {/* TAB 4: SAVED MIXES */}
      {tab === "mixes" &&
        (savedMixes.length === 0 ? (
          <div className="sona-empty">
            <Radio size={32} strokeWidth={1.2} />
            <h3>尚無留存的電台 Mix</h3>
            <p>由任一首歌展開的延伸電台，都會留存在此供日後重溫。</p>
          </div>
        ) : (
          <div className="sona-ledger">
            {savedMixes.map((mix, idx) => (
              <div key={mix.id} className="sona-row">
                <span className="sona-row-idx">
                  {String(idx + 1).padStart(2, "0")}
                </span>
                <div className="sona-row-thumb">
                  {mix.seedTrack.thumbnail ? (
                    <img
                      src={getOptimizedThumbnail(
                        mix.seedTrack.thumbnail,
                        ThumbnailQuality.MEDIUM,
                      )}
                      alt={mix.seedTrack.title}
                    />
                  ) : (
                    <Radio size={15} className="text-[var(--ink-3)]" />
                  )}
                </div>
                <div className="sona-row-main">
                  <div className="sona-row-title">
                    <span className="sona-chip">MIX</span>
                    <span className="text">{mix.seedTrack.title}</span>
                  </div>
                  <div className="sona-row-sub">
                    {mix.seedTrack.artist} · {mix.tracks.length} 首延伸曲目
                  </div>
                </div>
                <div className="sona-row-actions">
                  <button
                    type="button"
                    className="sona-tool-btn h-8 w-8"
                    disabled={!connected}
                    aria-label="播放此 Mix"
                    onClick={() => void playPlaylist(mix.id, mix.tracks, true)}
                  >
                    <Play size={14} fill="currentColor" />
                  </button>
                  <button
                    type="button"
                    className="sona-tool-btn h-8 w-8 text-[var(--ink-3)] hover:text-[var(--signal-err)]"
                    aria-label="刪除 Mix"
                    onClick={() =>
                      void useLibraryStore.getState().deleteSavedMix(mix.id)
                    }
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        ))}

      {/* TAB 5: SERVER-PERSISTED CROSS-DEVICE SYNC */}
      {tab === "sync" && (
        <div className="flex flex-col gap-5">
          <div className="rounded-[6px] border border-[var(--hairline)] bg-[var(--panel-bg)] p-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <span className="sona-eyebrow">
                  SYNC ARCHIVE · {syncStatus.toUpperCase()}
                </span>
                <h3 className="m-0 mt-1 text-base font-bold">
                  {snapshot?.profileName || "未命名使用者"}
                </h3>
                <p className="m-0 mt-1 text-xs text-[var(--ink-2)]">
                  你的收藏與歌單會妥善留存於這間聆聽室，換部裝置也能接續原本的聽歌記憶。
                </p>
              </div>
              {syncPairCode && (
                <button
                  type="button"
                  onClick={copyPairCode}
                  className="inline-flex items-center gap-2 rounded-[5px] border border-[var(--hairline-strong)] bg-[var(--recessed-bg)] px-3.5 py-2"
                >
                  <span className="mono text-base font-bold tracking-[0.2em] text-[var(--vermilion)]">
                    {syncPairCode}
                  </span>
                  {copied ? <Check size={14} /> : <Copy size={14} />}
                </button>
              )}
            </div>

            {syncError && (
              <p className="mt-2.5 text-xs text-[var(--signal-err)]">{syncError}</p>
            )}

            <div className="mt-4 grid gap-3 sm:grid-cols-2">
              <form onSubmit={(e) => void handleUpdateProfileName(e)} className="flex gap-2">
                <input
                  type="text"
                  value={profileInput}
                  onChange={(e) => setProfileInput(e.target.value)}
                  placeholder="修改點歌顯示名稱…"
                  className="sona-input flex-1 text-xs"
                />
                <button
                  type="submit"
                  disabled={!profileInput.trim()}
                  className="sona-btn-outline h-9 px-3 text-xs"
                >
                  更名
                </button>
              </form>

              <form onSubmit={(e) => void handlePair(e)} className="flex gap-2">
                <input
                  type="text"
                  value={pairCodeInput}
                  onChange={(e) => setPairCodeInput(e.target.value)}
                  placeholder="輸入另一部裝置的 6 碼配對碼…"
                  className="sona-input mono flex-1 text-xs uppercase"
                  maxLength={6}
                />
                <button
                  type="submit"
                  disabled={pairCodeInput.trim().length < 6 || busyId === "PAIR"}
                  className="sona-btn-solid h-9 px-3 text-xs"
                >
                  配對
                </button>
              </form>
            </div>
          </div>

          <div className="flex flex-col gap-2">
            <span className="sona-eyebrow">
              PAIRED DEVICES ({pairedDevices.length})
            </span>
            <div className="sona-ledger">
              {pairedDevices.map((dev, idx) => (
                <div key={dev.id} className="sona-row">
                  <span className="sona-row-idx">
                    {String(idx + 1).padStart(2, "0")}
                  </span>
                  <div className="sona-row-thumb">
                    {dev.kind === "mobile" ? (
                      <Smartphone size={16} className="text-[var(--ink-2)]" />
                    ) : (
                      <Laptop size={16} className="text-[var(--ink-2)]" />
                    )}
                  </div>
                  <div className="sona-row-main">
                    <div className="sona-row-title">
                      <span className="text">{dev.displayName}</span>
                      {dev.isCurrentDevice && (
                        <span className="sona-chip is-accent">THIS DEVICE</span>
                      )}
                    </div>
                    <div className="sona-row-sub">
                      {dev.connected ? "目前在線" : "暫時離線，再次開啟時將自動接續"}
                    </div>
                  </div>
                  {!dev.isCurrentDevice && snapshot?.syncSessionId && (
                    <button
                      type="button"
                      className="sona-tool-btn h-8 w-8 text-[var(--ink-3)] hover:text-[var(--signal-err)]"
                      aria-label={`移除裝置 ${dev.displayName}`}
                      onClick={() =>
                        void api.removeSyncDevice(snapshot.syncSessionId!, dev.id)
                      }
                    >
                      <Trash2 size={14} />
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
      </div>
    </div>
  );
}
