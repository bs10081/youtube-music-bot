import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  AudioLines,
  Compass,
  Disc3,
  Headphones,
  Library,
  ListMusic,
  Loader2,
  Maximize2,
  Moon,
  Pause,
  Play,
  Search,
  Settings2,
  SkipForward,
  Sun,
  X,
} from "lucide-react";
import { useWebSocket } from "@/hooks/useWebSocket";
import { useLibraryPlaybackSync } from "@/hooks/useLibraryPlaybackSync";
import { useLibrarySync } from "@/hooks/useLibrarySync";
import { useArtworkTheme } from "@/hooks/useArtworkTheme";
import { useWebAudioListener } from "@/hooks/useWebAudioListener";
import { useRoomAuth } from "@/hooks/useRoomAuth";
import { usePlayerStore } from "@/stores/playerStore";
import { api } from "@/services/api";
import { ToastProvider } from "@/components/ui/toast";
import type { SearchResult } from "@/types";
import { LiveDeck, type SonaEntityTarget } from "./LiveDeck";
import { LyricsPane } from "./LyricsPane";
import { QueuePane } from "./QueuePane";
import { CratesPane } from "./CratesPane";
import { VaultPane } from "./VaultPane";
import { SearchPane } from "./SearchPane";
import { EntityInspector } from "./EntityInspector";
import { CinemaStage } from "./CinemaStage";
import { AcousticRackDialog } from "./AcousticRackDialog";
import { PlaylistPickerModal } from "./PlaylistPickerModal";
import { RoomLockScreen } from "./RoomLockScreen";

export type WorkspaceTab = "lyrics" | "queue" | "crates" | "vault";
type MobileView = "deck" | WorkspaceTab;
type PaneMotion = "forward" | "backward" | "drill" | "back" | "search" | "none";

const TAB_ORDER: Record<WorkspaceTab, number> = {
  lyrics: 0,
  queue: 1,
  crates: 2,
  vault: 3,
};

const MOBILE_ORDER: Record<MobileView, number> = {
  deck: 0,
  lyrics: 1,
  queue: 2,
  crates: 3,
  vault: 4,
};

function initialStage(): boolean {
  const params = new URLSearchParams(window.location.search);
  return (
    window.location.pathname === "/stage" ||
    params.get("stage") === "1" ||
    params.get("stage") === "true"
  );
}

function initialTheme(): "carbon" | "alabaster" {
  try {
    return localStorage.getItem("sona-theme") === "alabaster"
      ? "alabaster"
      : "carbon";
  } catch {
    return "carbon";
  }
}

function initialSolid(): boolean {
  try {
    return localStorage.getItem("sona-material") === "solid";
  } catch {
    return false;
  }
}

function initialVinylFinish(): "colored" | "classic" {
  try {
    return localStorage.getItem("sona-vinyl") === "classic"
      ? "classic"
      : "colored";
  } catch {
    return "colored";
  }
}

function SonaConsole() {
  const {
    session: authSession,
    ready: authReady,
    unlockWithToken,
    logout: logoutAuth,
  } = useRoomAuth();
  const isLocked = authReady && authSession.authEnabled && !authSession.role;

  useWebSocket(authReady && !isLocked);
  useLibraryPlaybackSync();
  useLibrarySync();
  useArtworkTheme();
  const webAudioListener = useWebAudioListener({
    canControlRoom: authSession.canControl,
  });

  const [tab, setTab] = useState<WorkspaceTab>("crates");
  const [mobileView, setMobileView] = useState<MobileView>("crates");
  const [paneMotion, setPaneMotion] = useState<PaneMotion>("none");
  const [entityStack, setEntityStack] = useState<SonaEntityTarget[]>([]);
  const [cinema, setCinema] = useState<boolean>(initialStage);
  const [cinemaExiting, setCinemaExiting] = useState(false);
  const [theme, setTheme] = useState<"carbon" | "alabaster">(initialTheme);
  const [solid, setSolid] = useState<boolean>(initialSolid);
  const [vinylFinish, setVinylFinish] = useState<"colored" | "classic">(
    initialVinylFinish,
  );
  const [settingsOpen, setSettingsOpen] = useState(false);

  // Sliding Vermilion Index Rail refs
  const indexTabsRef = useRef<HTMLDivElement>(null);
  const tabBtnRefs = useRef<Record<WorkspaceTab, HTMLButtonElement | null>>({
    lyrics: null,
    queue: null,
    crates: null,
    vault: null,
  });
  const [railMetrics, setRailMetrics] = useState<{ x: number; w: number; visible: boolean }>({
    x: 0,
    w: 0,
    visible: false,
  });

  // Live Omnibar Search State
  const [query, setQuery] = useState("");
  const [searchResults, setSearchResults] = useState<SearchResult[]>([]);
  const [isSearching, setIsSearching] = useState(false);
  const [mobileSearchOpen, setMobileSearchOpen] = useState(false);
  const omnibarRef = useRef<HTMLInputElement>(null);

  const track = usePlayerStore((s) => s.playbackState.currentTrack);
  const isPlaying = usePlayerStore((s) => s.playbackState.isPlaying);
  const queueCount = usePlayerStore((s) => s.playbackState.queue.length);
  const connected = usePlayerStore((s) => s.connectionStatus === "connected");

  const activeEntity = entityStack.at(-1) ?? null;
  const hasQuery = query.trim().length > 0;
  const showIndexRail = !hasQuery && !activeEntity;

  const measureIndexRail = useCallback(() => {
    const btn = tabBtnRefs.current[tab];
    if (!btn) return;
    setRailMetrics({
      x: btn.offsetLeft,
      w: btn.offsetWidth,
      visible: showIndexRail,
    });
  }, [tab, showIndexRail]);

  useLayoutEffect(() => {
    measureIndexRail();
    const container = indexTabsRef.current;
    if (!container || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measureIndexRail);
    ro.observe(container);
    return () => ro.disconnect();
  }, [measureIndexRail, queueCount]);

  // Apply theme & material
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.documentElement.classList.toggle("dark", theme === "carbon");
    const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (meta) meta.content = theme === "carbon" ? "#0b0b0d" : "#f5f2eb";
    try {
      localStorage.setItem("sona-theme", theme);
    } catch {
      // ignore
    }
  }, [theme]);

  useEffect(() => {
    document.documentElement.dataset.material = solid ? "solid" : "kinetic";
    try {
      localStorage.setItem("sona-material", solid ? "solid" : "kinetic");
    } catch {
      // ignore
    }
  }, [solid]);

  useEffect(() => {
    document.documentElement.dataset.vinyl = vinylFinish;
    try {
      localStorage.setItem("sona-vinyl", vinylFinish);
    } catch {
      // ignore
    }
  }, [vinylFinish]);

  // Debounced live Omnibar search
  useEffect(() => {
    const trimmed = query.trim();
    if (trimmed.length < 2) {
      setSearchResults([]);
      setIsSearching(false);
      return;
    }

    let cancelled = false;
    setIsSearching(true);
    const timer = setTimeout(async () => {
      try {
        const res = await api.search(trimmed);
        if (!cancelled && res.success && res.data) {
          setSearchResults(res.data);
        }
      } finally {
        if (!cancelled) setIsSearching(false);
      }
    }, 280);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query]);

  const closeCinema = useCallback(() => {
    if (!cinema || cinemaExiting) return;
    setCinemaExiting(true);
    const url = new URL(window.location.href);
    url.searchParams.delete("stage");
    if (url.pathname === "/stage") url.pathname = "/";
    window.history.replaceState(null, "", url);
    window.setTimeout(() => {
      setCinema(false);
      setCinemaExiting(false);
    }, 220);
  }, [cinema, cinemaExiting]);

  const toggleCinema = useCallback(() => {
    if (cinema) {
      closeCinema();
      return;
    }
    const url = new URL(window.location.href);
    url.searchParams.set("stage", "1");
    window.history.replaceState(null, "", url);
    setCinemaExiting(false);
    setCinema(true);
  }, [cinema, closeCinema]);

  const focusOmnibar = useCallback(() => {
    setEntityStack([]);
    setPaneMotion("search");
    setMobileSearchOpen(true);
    requestAnimationFrame(() => omnibarRef.current?.focus());
  }, []);

  const inspectEntity = useCallback((entity: SonaEntityTarget) => {
    setQuery("");
    setMobileSearchOpen(false);
    setPaneMotion("drill");
    setEntityStack((prev) => [...prev, entity]);
    setMobileView((v) => (v === "deck" ? "crates" : v));
  }, []);

  const switchTab = useCallback((next: WorkspaceTab) => {
    setPaneMotion((prevMotion) => {
      if (next === tab) return prevMotion;
      return TAB_ORDER[next] > TAB_ORDER[tab] ? "forward" : "backward";
    });
    setTab(next);
    setMobileView(next);
    setEntityStack([]);
    setQuery("");
    setMobileSearchOpen(false);
  }, [tab]);

  // Global keyboard shortcuts (⌘K / / / Space / F / 1-4 / Shift+→)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const editing = Boolean(
        target &&
          (target.tagName === "INPUT" ||
            target.tagName === "TEXTAREA" ||
            target.tagName === "SELECT" ||
            target.isContentEditable),
      );

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        focusOmnibar();
        return;
      }

      if (editing && e.key === "Escape" && target === omnibarRef.current) {
        setQuery("");
        setMobileSearchOpen(false);
        omnibarRef.current?.blur();
        return;
      }

      if (editing || e.metaKey || e.ctrlKey || e.altKey) return;

      if (e.key === "/") {
        e.preventDefault();
        focusOmnibar();
      } else if (e.key.toLowerCase() === "f") {
        e.preventDefault();
        toggleCinema();
      } else if (
        e.code === "Space" &&
        target?.tagName !== "BUTTON" &&
        target?.tagName !== "A"
      ) {
        e.preventDefault();
        const st = usePlayerStore.getState();
        if (st.connectionStatus !== "connected") return;
        if (webAudioListener.isRadioOnlyControl) {
          if (st.playbackState.isPlaying) {
            void webAudioListener.toggleLocalPlayPause();
          }
          return;
        }
        if (st.playbackState.isPlaying) void api.pause();
        else if (st.playbackState.currentTrack || st.playbackState.queue.length > 0) {
          void api.play();
        }
      } else if (e.shiftKey && e.key === "ArrowRight") {
        if (!webAudioListener.canSkipAndSeek) return;
        e.preventDefault();
        void api.skip();
      } else if (e.key === "1") {
        switchTab("lyrics");
      } else if (e.key === "2") {
        switchTab("queue");
      } else if (e.key === "3") {
        switchTab("crates");
      } else if (e.key === "4") {
        switchTab("vault");
      }
    };

    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [
    focusOmnibar,
    switchTab,
    toggleCinema,
    webAudioListener,
  ]);

  const activePaneKey = hasQuery
    ? "search"
    : activeEntity
      ? `entity:${activeEntity.kind}:${activeEntity.id ?? activeEntity.name}`
      : `tab:${tab}`;

  const activeMotionClass = hasQuery
    ? "sona-motion-search"
    : paneMotion !== "none"
      ? `sona-motion-${paneMotion}`
      : "";

  const workspaceContent = hasQuery ? (
    <SearchPane
      query={query}
      results={searchResults}
      isSearching={isSearching}
      onInspectEntity={inspectEntity}
      onClearSearch={() => {
        setPaneMotion("back");
        setQuery("");
        setMobileSearchOpen(false);
      }}
    />
  ) : activeEntity ? (
    <EntityInspector
      entity={activeEntity}
      onBack={() => {
        setPaneMotion("back");
        setEntityStack((s) => s.slice(0, -1));
      }}
      onInspectEntity={inspectEntity}
    />
  ) : tab === "lyrics" ? (
    <LyricsPane />
  ) : tab === "queue" ? (
    <QueuePane
      onInspectEntity={inspectEntity}
      onFocusSearch={focusOmnibar}
    />
  ) : tab === "crates" ? (
    <CratesPane onInspectEntity={inspectEntity} />
  ) : (
    <VaultPane />
  );

  const isUrl = /^https?:\/\/(www\.)?(youtube\.com|youtu\.be|music\.youtube\.com)/i.test(
    query.trim(),
  );

  if (!authReady) {
    return (
      <div className="flex min-h-[100dvh] w-full items-center justify-center bg-[var(--deck-bg)] text-[var(--ink)]">
        <div className="flex items-center gap-2.5">
          <span className="sona-led is-live" aria-hidden="true" />
          <span className="sona-wordmark">SONA</span>
        </div>
      </div>
    );
  }

  if (isLocked) {
    return <RoomLockScreen onUnlock={unlockWithToken} />;
  }

  return (
    <>
      <div className="sona-grain" aria-hidden="true" />

      {/* =====================================================================
          DESKTOP SPLIT MONOLITH (Zero Top Nav, Zero Floating Bottom Bar!)
          ===================================================================== */}
      <div className="sona-shell">
        <LiveDeck
          theme={theme}
          onToggleTheme={() =>
            setTheme((t) => (t === "carbon" ? "alabaster" : "carbon"))
          }
          onOpenSettings={() => setSettingsOpen(true)}
          onEnterCinema={toggleCinema}
          onOpenQueue={() => switchTab("queue")}
          onInspectEntity={inspectEntity}
          webAudioListener={webAudioListener}
        />

        <main className="sona-workspace" aria-label="音樂工作室">
          {/* Integrated Live Omnibar */}
          <div className="sona-omnibar">
            {isSearching ? (
              <Loader2 size={16} className="animate-spin text-[var(--vermilion)]" />
            ) : (
              <Search size={16} className="text-[var(--ink-3)]" />
            )}
            <input
              ref={omnibarRef}
              type="text"
              className="sona-omnibar-input"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜尋歌名、歌手，或貼上音樂與歌單連結…"
              aria-label="全域搜尋與點歌輸入列"
            />
            {isUrl && <span className="sona-chip is-hot">URL</span>}
            {query ? (
              <button
                type="button"
                className="sona-tool-btn h-7 w-7"
                aria-label="清除搜尋"
                onClick={() => setQuery("")}
              >
                <X size={14} />
              </button>
            ) : (
              <kbd className="sona-kbd">⌘K</kbd>
            )}
          </div>

          {/* Minimalist Swiss Numbered Index Bar with Sliding Vermilion Rail */}
          <nav className="sona-index-bar" aria-label="工作區切換">
            <div ref={indexTabsRef} className="sona-index-tabs">
              {(
                [
                  ["lyrics", "01", "歌詞"],
                  ["queue", "02", "佇列"],
                  ["crates", "03", "探索"],
                  ["vault", "04", "曲庫"],
                ] as const
              ).map(([id, num, label]) => (
                <button
                  key={id}
                  ref={(el) => {
                    tabBtnRefs.current[id] = el;
                  }}
                  type="button"
                  className="sona-index-btn"
                  aria-current={!hasQuery && !activeEntity && tab === id ? "page" : undefined}
                  onClick={() => switchTab(id)}
                >
                  <span className="num">{num}</span>
                  <span>{label}</span>
                  {id === "queue" && queueCount > 0 && (
                    <span className="sona-index-count">
                      {String(queueCount).padStart(2, "0")}
                    </span>
                  )}
                </button>
              ))}
              <span
                className="sona-index-rail"
                aria-hidden="true"
                style={{
                  transform: `translate3d(${railMetrics.x}px, 0, 0)`,
                  width: `${railMetrics.w}px`,
                  opacity: railMetrics.visible && railMetrics.w > 0 ? 1 : 0,
                }}
              />
            </div>

            <div className="hidden items-center gap-2 xl:flex">
              <span className="sona-eyebrow">KEYS 1-4 · SPACE · F</span>
            </div>
          </nav>

          {/* Right Chamber Active Pane with Choreographed Motion */}
          <div
            className={`sona-pane ${!hasQuery && !activeEntity && tab === "lyrics" ? "is-lyrics" : ""}`}
          >
            <div
              key={activePaneKey}
              className={`sona-pane-stage ${!hasQuery && !activeEntity && tab === "lyrics" ? "is-lyrics" : ""} ${activeMotionClass}`}
            >
              {workspaceContent}
            </div>
          </div>
        </main>
      </div>

      {/* =====================================================================
          MOBILE POCKET CONSOLE (< 960px)
          ===================================================================== */}
      <div className="sona-mobile-shell">
        <header className="sona-m-header">
          <div className="sona-logo">
            <span
              className={`sona-led ${
                !connected ? "is-err" : isPlaying ? "is-playing" : "is-live"
              }`}
            />
            <span className="sona-wordmark">SONA</span>
          </div>

          <div className="flex items-center gap-1">
            {webAudioListener.streamAvailable && (
              <button
                type="button"
                className={`sona-listen-btn ${
                  webAudioListener.isListening ? "is-listening" : ""
                }`}
                aria-label={
                  webAudioListener.isListening
                    ? "停止網頁收聽"
                    : "開啟網頁直播收聽"
                }
                aria-pressed={webAudioListener.isListening}
                onClick={() => void webAudioListener.toggleListening()}
              >
                {webAudioListener.isConnecting ? (
                  <Loader2 size={13} className="animate-spin" />
                ) : (
                  <Headphones size={13} />
                )}
                <span>
                  {webAudioListener.isListening
                    ? webAudioListener.isLocalPaused
                      ? "已暫停"
                      : "收聽中"
                    : webAudioListener.isConnecting
                      ? "連線中"
                      : "收聽"}
                </span>
              </button>
            )}
            <button
              type="button"
              className={`sona-tool-btn ${mobileSearchOpen ? "is-active" : ""}`}
              aria-label="搜尋音樂"
              onClick={() => setMobileSearchOpen((o) => !o)}
            >
              <Search size={16} />
            </button>
            <button
              type="button"
              className="sona-tool-btn"
              aria-label="影院舞台"
              onClick={toggleCinema}
            >
              <Maximize2 size={15} />
            </button>
            <button
              type="button"
              className="sona-tool-btn"
              aria-label="切換主題"
              onClick={() =>
                setTheme((t) => (t === "carbon" ? "alabaster" : "carbon"))
              }
            >
              {theme === "carbon" ? <Sun size={15} /> : <Moon size={15} />}
            </button>
            <button
              type="button"
              className="sona-tool-btn"
              aria-label="開啟設定"
              onClick={() => setSettingsOpen(true)}
            >
              <Settings2 size={16} />
            </button>
          </div>
        </header>

        {mobileSearchOpen && (
          <div className="sona-omnibar">
            <Search size={15} className="text-[var(--ink-3)]" />
            <input
              type="text"
              autoFocus
              className="sona-omnibar-input"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜尋曲目或貼上音樂連結…"
            />
            <button
              type="button"
              className="sona-tool-btn h-7 w-7"
              onClick={() => {
                setQuery("");
                setMobileSearchOpen(false);
              }}
            >
              <X size={14} />
            </button>
          </div>
        )}

        <div className="sona-m-body">
          {mobileView === "deck" && !hasQuery && !activeEntity ? (
            <div key="mobile:deck" className={`flex h-full min-h-0 flex-1 flex-col ${activeMotionClass}`}>
              <LiveDeck
                hideHeader
                theme={theme}
                onToggleTheme={() =>
                  setTheme((t) => (t === "carbon" ? "alabaster" : "carbon"))
                }
                onOpenSettings={() => setSettingsOpen(true)}
                onEnterCinema={toggleCinema}
                onOpenQueue={() => switchTab("queue")}
                onInspectEntity={inspectEntity}
                webAudioListener={webAudioListener}
              />
            </div>
          ) : (
            <div
              className={`sona-pane ${!hasQuery && !activeEntity && mobileView === "lyrics" ? "is-lyrics" : ""}`}
            >
              <div
                key={`mobile:${activePaneKey}`}
                className={`sona-pane-stage ${!hasQuery && !activeEntity && mobileView === "lyrics" ? "is-lyrics" : ""} ${activeMotionClass}`}
              >
                {workspaceContent}
              </div>
            </div>
          )}
        </div>

        {/* Compact Now-Spinning Strip when away from Deck */}
        {mobileView !== "deck" && track && (
          <div className="sona-m-mini">
            <button
              type="button"
              className="flex min-w-0 flex-1 items-center gap-2.5 border-0 bg-transparent p-0 text-left"
              onClick={() => setMobileView("deck")}
            >
              <span className={`sona-led shrink-0 ${isPlaying ? "is-playing" : "is-live"}`} />
              <div className="min-w-0">
                <strong className="block truncate text-xs font-semibold">
                  {track.title}
                </strong>
                <small className="block truncate text-[11px] text-[var(--ink-2)]">
                  {track.artist}
                </small>
              </div>
            </button>
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                className="sona-tool-btn h-8 w-8"
                aria-label={
                  webAudioListener.isRadioOnlyControl
                    ? webAudioListener.isLocalPaused
                      ? "回到直播"
                      : "暫停本機收聽"
                    : isPlaying
                      ? "暫停"
                      : "播放"
                }
                disabled={webAudioListener.isRadioOnlyControl && !isPlaying}
                onClick={() => {
                  if (webAudioListener.isRadioOnlyControl) {
                    void webAudioListener.toggleLocalPlayPause();
                  } else {
                    void (isPlaying ? api.pause() : api.play());
                  }
                }}
              >
                {webAudioListener.isRadioOnlyControl ? (
                  webAudioListener.isLocalPaused || !isPlaying ? (
                    <Play size={15} fill="currentColor" />
                  ) : (
                    <Pause size={15} fill="currentColor" />
                  )
                ) : isPlaying ? (
                  <Pause size={15} fill="currentColor" />
                ) : (
                  <Play size={15} fill="currentColor" />
                )}
              </button>
              {webAudioListener.canSkipAndSeek && (
                <button
                  type="button"
                  className="sona-tool-btn h-8 w-8"
                  aria-label="下一首"
                  onClick={() => void api.skip()}
                >
                  <SkipForward size={15} />
                </button>
              )}
            </div>
          </div>
        )}

        {/* 5-Key Pocket Console Bar */}
        <nav className="sona-m-nav" aria-label="行動導覽">
          {(
            [
              ["deck", "唱盤", Disc3],
              ["lyrics", "歌詞", AudioLines],
              ["queue", "佇列", ListMusic],
              ["crates", "探索", Compass],
              ["vault", "曲庫", Library],
            ] as const
          ).map(([id, label, Icon]) => (
            <button
              key={id}
              type="button"
              aria-current={mobileView === id ? "page" : undefined}
              onClick={() => {
                if (id === "deck") {
                  setPaneMotion(
                    MOBILE_ORDER.deck < MOBILE_ORDER[mobileView]
                      ? "backward"
                      : "none",
                  );
                  setMobileView("deck");
                  setEntityStack([]);
                  setQuery("");
                  setMobileSearchOpen(false);
                } else {
                  setPaneMotion(
                    MOBILE_ORDER[id] > MOBILE_ORDER[mobileView]
                      ? "forward"
                      : MOBILE_ORDER[id] < MOBILE_ORDER[mobileView]
                        ? "backward"
                        : "none",
                  );
                  setTab(id);
                  setMobileView(id);
                  setEntityStack([]);
                  setQuery("");
                  setMobileSearchOpen(false);
                }
              }}
            >
              <Icon size={17} />
              <span>{label}</span>
            </button>
          ))}
        </nav>
      </div>

      {/* Overlays */}
      {cinema && <CinemaStage exiting={cinemaExiting} onExit={closeCinema} />}
      <AcousticRackDialog
        open={settingsOpen}
        onOpenChange={setSettingsOpen}
        theme={theme}
        onThemeChange={setTheme}
        vinylFinish={vinylFinish}
        onVinylFinishChange={setVinylFinish}
        solid={solid}
        onSolidChange={setSolid}
        authSession={authSession}
        onLogout={logoutAuth}
        webAudioListener={webAudioListener}
      />
      <PlaylistPickerModal />
    </>
  );
}

export default function SonaApp() {
  return (
    <ToastProvider>
      <SonaConsole />
    </ToastProvider>
  );
}
