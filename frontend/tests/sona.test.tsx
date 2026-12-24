import { expect, test, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { CratesPane } from "../src/sona/CratesPane";
import { LiveDeck } from "../src/sona/LiveDeck";
import { useDiscoverStore } from "../src/stores/discoverStore";
import { usePlayerStore } from "../src/stores/playerStore";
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
      />
    </ToastProvider>,
  );

  await userEvent.click(screen.getByRole("button", { name: "暫停" }));
  await waitFor(() => expect(pauseSpy).toHaveBeenCalledTimes(1));
  expect(usePlayerStore.getState().playbackState.isPlaying).toBe(true);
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
