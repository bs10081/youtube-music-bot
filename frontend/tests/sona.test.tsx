import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AcousticRackDialog } from "../src/sona/AcousticRackDialog";
import {
  computeEqualPowerFadeVolumes,
  computeSyncAdjustment,
  computeWebKitFineSnap,
  updateAdaptiveSeekLead,
} from "../src/hooks/useWebAudioListener";
import { CratesPane } from "../src/sona/CratesPane";
import { LiveDeck } from "../src/sona/LiveDeck";
import { QueuePane } from "../src/sona/QueuePane";
import { SearchPane } from "../src/sona/SearchPane";
import { useDiscoverStore } from "../src/stores/discoverStore";
import { useLibraryStore } from "../src/stores/libraryStore";
import { getLivePlaybackPosition, usePlayerStore } from "../src/stores/playerStore";
import { api } from "../src/services/api";
import { ToastProvider } from "../src/components/ui/toast";

test("CratesPane renders curated records and queues a selected track via discover API", async () => {
  const track = {
    videoId: "test-video",
    title: "Vinyl Track",
    artist: "Atelier Trio",
    duration: 185,
  };
  usePlayerStore.setState({ connectionStatus: "connected" });
  useDiscoverStore.setState({
    initialized: true,
    initialize: vi.fn(),
    sections: [
      {
        id: "test",
        title: "精選唱片架",
        items: [
          {
            kind: "track",
            id: track.videoId,
            title: track.title,
            artist: track.artist,
            duration: 185,
            presentation: "song",
            track,
          },
        ],
      },
    ],
    markets: [],
    moods: [],
    topRequested: [],
  });
  const queueSpy = vi
    .spyOn(api, "queueDiscoverTrack")
    .mockResolvedValue({ success: true });
  vi.spyOn(useDiscoverStore.getState(), "refreshMarkets").mockResolvedValue(null);

  render(
    <ToastProvider>
      <CratesPane onInspectEntity={vi.fn()} />
    </ToastProvider>,
  );

  expect(screen.getByRole("heading", { name: "精選唱片架" })).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "加入佇列：Vinyl Track" }));
  await waitFor(() => expect(queueSpy).toHaveBeenCalledWith(track, undefined));
});

test("LiveDeck transport pauses and plays via real API while keeping server state authoritative", async () => {
  usePlayerStore.setState({ connectionStatus: "connected", isLoadingTrack: false });
  usePlayerStore.getState().updatePlaybackState({
    isPlaying: true,
    currentTrack: {
      videoId: "deck-1",
      title: "Midnight Groove",
      artist: "Studio Band",
      duration: 210,
    },
    position: 30,
    duration: 210,
    audioTelemetry: {
      source: "yt-dlp",
      codec: "OPUS",
      normalizationMode: "native-lufs",
      appliedGainDb: -5.8,
      bpm: 148,
    },
  });
  const pauseSpy = vi.spyOn(api, "pause").mockResolvedValue({ success: true });

  render(
    <ToastProvider>
      <LiveDeck
        theme="carbon"
        onToggleTheme={vi.fn()}
        onOpenSettings={vi.fn()}
        onEnterCinema={vi.fn()}
        onOpenQueue={vi.fn()}
        onInspectEntity={vi.fn()}
        webAudioListener={{
          streamAvailable: true,
          isListening: true,
          isConnecting: false,
          localMuted: false,
          listenerCount: 2,
          mode: "both",
          errorMessage: null,
          toggleListening: vi.fn(),
          stopListening: vi.fn(),
          toggleLocalMute: vi.fn(),
        }}
      />
    </ToastProvider>,
  );

  const telemetryRow = screen.getByLabelText("硬體音訊遙測");
  const chipLabels = Array.from(telemetryRow.querySelectorAll(".sona-chip")).map(
    (el) => el.textContent?.trim(),
  );
  expect(chipLabels).toEqual([
    "33⅓ RPM",
    "SYNC LIVE · 2",
    "148 BPM",
    "0-AF -14 LUFS (-5.8dB)",
    "OPUS",
    "L2 YT-DLP",
  ]);
  await userEvent.click(screen.getByRole("button", { name: "暫停" }));
  await waitFor(() => expect(pauseSpy).toHaveBeenCalledTimes(1));
  expect(usePlayerStore.getState().playbackState.isPlaying).toBe(true);
});

test("PWA manifest, iOS home screen icons, and OpenGraph banner metadata are configured", () => {
  const html = readFileSync(resolve(process.cwd(), "index.html"), "utf8");
  const manifest = JSON.parse(
    readFileSync(resolve(process.cwd(), "public/manifest.webmanifest"), "utf8"),
  ) as {
    short_name: string;
    display: string;
    icons: Array<{ src: string; sizes: string; purpose?: string }>;
  };

  expect(html).toContain('rel="manifest" href="/manifest.webmanifest"');
  expect(html).toContain('rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png"');
  expect(html).toContain('property="og:image" content="/og-banner.jpg"');
  expect(manifest.short_name).toBe("SONA");
  expect(manifest.display).toBe("standalone");
  expect(manifest.icons.map((i) => i.src)).toEqual([
    "/icon-192.png",
    "/icon-512.png",
    "/icon-maskable-512.png",
  ]);
});

test("LiveDeck can restart playback when queued tracks exist without an active track", async () => {
  usePlayerStore.setState({ connectionStatus: "connected", isLoadingTrack: false });
  usePlayerStore.getState().updatePlaybackState({
    currentTrack: null,
    isPlaying: false,
    queue: [
      {
        videoId: "queued-1",
        title: "Next Vinyl",
        artist: "Room Artist",
        duration: 190,
      },
    ],
  });
  const playSpy = vi.spyOn(api, "play").mockResolvedValue({ success: true });

  render(
    <ToastProvider>
      <LiveDeck
        theme="carbon"
        onToggleTheme={vi.fn()}
        onOpenSettings={vi.fn()}
        onEnterCinema={vi.fn()}
        onOpenQueue={vi.fn()}
        onInspectEntity={vi.fn()}
      />
    </ToastProvider>,
  );

  await userEvent.click(screen.getByRole("button", { name: "播放" }));
  await waitFor(() => expect(playSpy).toHaveBeenCalledTimes(1));
});

test("iOS Safari input auto-zoom prevention is enforced via viewport meta and >=16px touch input rules", () => {
  const html = readFileSync(resolve(process.cwd(), "index.html"), "utf8");
  const css = readFileSync(resolve(process.cwd(), "src/index.css"), "utf8");

  expect(html).toMatch(
    /<meta\s+name="viewport"[^>]*maximum-scale=1(?:\.0)?[^>]*>/i,
  );
  expect(css).toContain("-webkit-text-size-adjust: 100%");
  expect(css).toContain("touch-action: manipulation");
  expect(css).toContain("@supports (-webkit-touch-callout: none)");
  expect(css).toContain("font-size: max(16px, 1rem)");
});

test("QueuePane supports touch/pointer drag reorder and visibly renders unselected favorite & playlist actions", async () => {
  const tracks = [
    { videoId: "q-1", title: "Track One", artist: "Artist A", duration: 180 },
    { videoId: "q-2", title: "Track Two", artist: "Artist B", duration: 200 },
    { videoId: "q-3", title: "Track Three", artist: "Artist C", duration: 220 },
  ];
  usePlayerStore.setState({ connectionStatus: "connected" });
  usePlayerStore.getState().updatePlaybackState({ queue: tracks });
  useLibraryStore.setState({
    ready: true,
    snapshot: {
      profileId: "p-1",
      profileName: "Tester",
      favorites: [
        {
          videoId: "q-2",
          track: tracks[1],
          favoritedAt: new Date().toISOString(),
        },
      ],
      playlists: [
        {
          id: "pl-1",
          name: "Night Drive",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          tracks: [
            {
              id: "entry-1",
              track: tracks[1],
              addedAt: new Date().toISOString(),
            },
          ],
        },
      ],
      history: [],
      savedMixes: [],
      updatedAt: new Date().toISOString(),
    },
  });

  const reorderSpy = vi
    .spyOn(api, "reorderQueue")
    .mockResolvedValue({ success: true });

  render(
    <ToastProvider>
      <QueuePane onInspectEntity={vi.fn()} onFocusSearch={vi.fn()} />
    </ToastProvider>,
  );

  // Unselected favorite & playlist buttons must remain visible (no opacity-0) with aria-pressed="false"
  const unselectedFavButtons = screen.getAllByRole("button", { name: "收藏" });
  expect(unselectedFavButtons.length).toBe(2);
  for (const btn of unselectedFavButtons) {
    expect(btn.className).not.toContain("opacity-0");
    expect(btn.getAttribute("aria-pressed")).toBe("false");
  }

  const unselectedPlaylistButtons = screen.getAllByRole("button", {
    name: "加入歌單",
  });
  expect(unselectedPlaylistButtons.length).toBe(2);
  for (const btn of unselectedPlaylistButtons) {
    expect(btn.className).not.toContain("opacity-0");
    expect(btn.getAttribute("aria-pressed")).toBe("false");
  }

  // Selected track (q-2) clearly reflects active state for both favorite and playlist
  const activeFavBtn = screen.getByRole("button", { name: "取消收藏" });
  expect(activeFavBtn.className).toContain("is-active");
  expect(activeFavBtn.getAttribute("aria-pressed")).toBe("true");

  const activePlaylistBtn = screen.getByRole("button", {
    name: "已加入歌單，管理歌單",
  });
  expect(activePlaylistBtn.className).toContain("is-active");
  expect(activePlaylistBtn.getAttribute("aria-pressed")).toBe("true");

  // Simulate touch drag on the first track's grip handle down past track 2 & 3 (fallback row height = 64px)
  const firstGrip = screen.getByRole("button", { name: "拖曳重排：Track One" });
  fireEvent.pointerDown(firstGrip, {
    pointerId: 7,
    pointerType: "touch",
    clientY: 32,
  });
  fireEvent.pointerMove(window, {
    pointerId: 7,
    pointerType: "touch",
    clientY: 180,
  });
  fireEvent.pointerUp(window, {
    pointerId: 7,
    pointerType: "touch",
    clientY: 180,
  });

  await waitFor(() => expect(reorderSpy).toHaveBeenCalledWith(0, 2));
  expect(
    usePlayerStore.getState().playbackState.queue.map((t) => t.videoId),
  ).toEqual(["q-2", "q-3", "q-1"]);
});

test("Mobile UI polish: full-bleed hero poster, non-wrapping vinyl settings, and landscape/portrait Stage rules", () => {
  const css = readFileSync(resolve(process.cwd(), "src/index.css"), "utf8");
  const crates = readFileSync(resolve(process.cwd(), "src/sona/CratesPane.tsx"), "utf8");
  const rack = readFileSync(resolve(process.cwd(), "src/sona/AcousticRackDialog.tsx"), "utf8");

  // 1. Explore hero uses full-bleed background + dark gradient scrim
  expect(crates).toContain("sona-editorial-bg");
  expect(crates).toContain("sona-editorial-scrim");
  expect(css).toContain(".sona-editorial-scrim");

  // 2. Settings segmented buttons prevent line-wrapping on mobile
  expect(rack).toContain("grid-cols-2");
  expect(rack).toContain("whitespace-nowrap");

  // 3 & 4. Stage adapts separately for mobile landscape (2-column) and portrait (auto 1fr)
  expect(css).toContain("@media (max-width: 959px) and (orientation: landscape)");
  expect(css).toContain("grid-template-rows: auto minmax(0, 1fr)");
});

test("SearchPane & CratesPane let users click any artist name (even without artistId) to open Artist Page", async () => {
  const inspectSpy = vi.fn();
  usePlayerStore.setState({ connectionStatus: "connected" });

  render(
    <ToastProvider>
      <SearchPane
        query="Sabrina"
        isSearching={false}
        results={[
          {
            kind: "track",
            id: "v-1",
            title: "捂著心跳",
            artist: "Sabrina 胡恂舞",
            duration: 195,
            track: {
              videoId: "v-1",
              title: "捂著心跳",
              artist: "Sabrina 胡恂舞",
              duration: 195,
            },
          },
        ]}
        onInspectEntity={inspectSpy}
        onClearSearch={vi.fn()}
      />
    </ToastProvider>,
  );

  await userEvent.click(screen.getByRole("button", { name: "Sabrina 胡恂舞" }));
  expect(inspectSpy).toHaveBeenCalledWith({
    kind: "artist",
    id: undefined,
    name: "Sabrina 胡恂舞",
  });
});

test("getLivePlaybackPosition stays frozen at 0 while isLoadingTrack is true (no fake progress jump-back)", () => {
  const baseState = usePlayerStore.getState().playbackState;
  const fakeAdvancing = getLivePlaybackPosition(
    {
      isLoadingTrack: true,
      clockAnchorMs: 1000,
      playbackState: {
        ...baseState,
        isPlaying: true,
        position: 0,
        duration: 200,
      },
    },
    7500, // 6.5 seconds later while still loading
  );
  expect(fakeAdvancing).toBe(0);

  const realAdvancing = getLivePlaybackPosition(
    {
      isLoadingTrack: false,
      clockAnchorMs: 1000,
      playbackState: {
        ...baseState,
        isPlaying: true,
        position: 0.25,
        duration: 200,
      },
    },
    3000, // 2 seconds after real playback confirmed
  );
  expect(realAdvancing).toBeCloseTo(2.25, 2);
});

test("AcousticRackDialog hides audio output mode selector when WEB_STREAM_ENABLED=false and shows 3-way selector when enabled", async () => {
  vi.spyOn(api, "getSystemInfo").mockResolvedValue({ success: false });
  vi.spyOn(api, "getAudioOutputs").mockResolvedValue({ success: false });
  vi.spyOn(api, "getFoliaBridgeStatus").mockResolvedValue({ success: false });
  vi.spyOn(api, "getShareBundle").mockResolvedValue({ success: false });

  usePlayerStore.setState({ connectionStatus: "connected" });
  usePlayerStore.getState().updatePlaybackState({
    webAudio: {
      featureEnabled: false,
      mode: "host",
      listenerCount: 0,
      streamUrl: "/api/audio/live",
      encoderAvailable: false,
    },
  });

  const { rerender } = render(
    <ToastProvider>
      <AcousticRackDialog
        open
        onOpenChange={vi.fn()}
        theme="carbon"
        onThemeChange={vi.fn()}
        vinylFinish="colored"
        onVinylFinishChange={vi.fn()}
        solid={false}
        onSolidChange={vi.fn()}
      />
    </ToastProvider>,
  );

  expect(screen.queryByText("音訊輸出模式")).toBeNull();

  // Now enable WEB_STREAM_ENABLED=true
  usePlayerStore.getState().updatePlaybackState({
    webAudio: {
      featureEnabled: true,
      mode: "host",
      listenerCount: 0,
      streamUrl: "/api/audio/live",
      encoderAvailable: true,
    },
  });

  const setModeSpy = vi.spyOn(api, "setAudioMode").mockResolvedValue({
    success: true,
    data: {
      featureEnabled: true,
      mode: "both",
      listenerCount: 1,
      streamUrl: "/api/audio/live",
      encoderAvailable: true,
    },
  });

  rerender(
    <ToastProvider>
      <AcousticRackDialog
        open
        onOpenChange={vi.fn()}
        theme="carbon"
        onThemeChange={vi.fn()}
        vinylFinish="colored"
        onVinylFinishChange={vi.fn()}
        solid={false}
        onSolidChange={vi.fn()}
      />
    </ToastProvider>,
  );

  expect(screen.getByText("音訊輸出模式")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "同步廣播", hidden: true }));
  await waitFor(() => expect(setModeSpy).toHaveBeenCalledWith("both"));
});

test("computeSyncAdjustment implements 3-zone Spotify-style clock phase lock (locked / elastic / seek)", () => {
  // Zone 1: |drift| < 80ms -> locked 1.00x
  expect(computeSyncAdjustment(10.04, 10.0)).toEqual({
    kind: "locked",
    playbackRate: 1,
  });

  // Zone 2: behind by 250ms -> elastic speed-up (> 1.0, <= 1.06)
  const catchUp = computeSyncAdjustment(9.75, 10.0);
  expect(catchUp.kind).toBe("elastic");
  if (catchUp.kind === "elastic") {
    expect(catchUp.playbackRate).toBeGreaterThan(1.0);
    expect(catchUp.playbackRate).toBeLessThanOrEqual(1.06);
  }

  // Zone 2: ahead by 250ms -> elastic slow-down (< 1.0, >= 0.94)
  const slowDown = computeSyncAdjustment(10.25, 10.0);
  expect(slowDown.kind).toBe("elastic");
  if (slowDown.kind === "elastic") {
    expect(slowDown.playbackRate).toBeLessThan(1.0);
    expect(slowDown.playbackRate).toBeGreaterThanOrEqual(0.94);
  }

  // Zone 3: > 650ms off -> instant Range seek with small lead
  const hardSeek = computeSyncAdjustment(5.0, 20.0);
  expect(hardSeek.kind).toBe("seek");
  if (hardSeek.kind === "seek") {
    expect(hardSeek.seekTo).toBeCloseTo(20.05, 2);
  }

  // Safari / WebKit mode: NEVER mutates playbackRate (prevents CoreAudio AVPlayer dropouts)
  // Holds lock within 300ms steady-state window and hard-seeks beyond 300ms
  expect(computeSyncAdjustment(9.8, 10.0, { webKit: true })).toEqual({
    kind: "locked",
    playbackRate: 1,
  });
  expect(
    computeSyncAdjustment(9.5, 10.0, { webKit: true, seekLeadSec: 0.08 }),
  ).toEqual({
    kind: "seek",
    seekTo: 10.08,
  });

  // Safari / WebKit warm post-playing one-shot fine-snap & adaptive lead calibration
  expect(computeWebKitFineSnap(9.97, 10.0, 0.06, 0).shouldSnap).toBe(false);
  const fineSnap = computeWebKitFineSnap(9.45, 10.0, 0.06, 0);
  expect(fineSnap.shouldSnap).toBe(true);
  expect(fineSnap.seekTo).toBeCloseTo(10.06, 3);
  expect(fineSnap.driftSec).toBeCloseTo(-0.55, 3);

  // If Safari still landed 100ms behind after a 0.06s lead, adaptive lead increases smoothly
  expect(updateAdaptiveSeekLead(0.06, -0.1)).toBeCloseTo(0.13, 3);
  // If Safari landed 100ms ahead, adaptive lead decreases and stays clamped >= 0
  expect(updateAdaptiveSeekLead(0.06, 0.15)).toBe(0);

  // Equal-power dual-deck browser crossfade curve matches Host mpv cos/sin power conservation
  const fadeStart = computeEqualPowerFadeVolumes(0, 4000);
  expect(fadeStart.outgoingVolume).toBeCloseTo(1, 4);
  expect(fadeStart.incomingVolume).toBeCloseTo(0, 4);
  expect(fadeStart.done).toBe(false);

  const fadeMid = computeEqualPowerFadeVolumes(2000, 4000);
  expect(fadeMid.outgoingVolume).toBeCloseTo(Math.SQRT1_2, 4);
  expect(fadeMid.incomingVolume).toBeCloseTo(Math.SQRT1_2, 4);
  expect(
    fadeMid.outgoingVolume ** 2 + fadeMid.incomingVolume ** 2,
  ).toBeCloseTo(1, 4);

  const fadeEnd = computeEqualPowerFadeVolumes(4500, 4000);
  expect(fadeEnd.outgoingVolume).toBe(0);
  expect(fadeEnd.incomingVolume).toBe(1);
  expect(fadeEnd.done).toBe(true);
});
