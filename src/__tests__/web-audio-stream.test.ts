import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  __resetWebAudioStreamServiceForTests,
  getWebAudioStreamService,
  isWebStreamFeatureEnabled,
} from "../services/web-audio-stream.service.ts";
import { parseYtDlpDualStreamOutput } from "../utils/ytdlp.ts";
import { getMusicService } from "../services/music.service.ts";
import api from "../routes/api.ts";

describe("Clock-Synced Web Audio Streaming (v0.20.0)", () => {
  const originalEnv = {
    WEB_STREAM_ENABLED: process.env.WEB_STREAM_ENABLED,
    AUDIO_OUTPUT_MODE_DEFAULT: process.env.AUDIO_OUTPUT_MODE_DEFAULT,
    ROOM_AUTH_ENABLED: process.env.ROOM_AUTH_ENABLED,
  };
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    process.env.WEB_STREAM_ENABLED = originalEnv.WEB_STREAM_ENABLED;
    process.env.AUDIO_OUTPUT_MODE_DEFAULT = originalEnv.AUDIO_OUTPUT_MODE_DEFAULT;
    process.env.ROOM_AUTH_ENABLED = originalEnv.ROOM_AUTH_ENABLED;
    globalThis.fetch = originalFetch;
    __resetWebAudioStreamServiceForTests();
  });

  test("parseYtDlpDualStreamOutput extracts both Opus primary URL and iOS-native M4A webUrl in one pass", () => {
    const stdout = [
      "webm|https://rr1.googlevideo.com/videoplayback?itag=251",
      "m4a|https://rr1.googlevideo.com/videoplayback?itag=140",
    ].join("\n");

    expect(parseYtDlpDualStreamOutput(stdout)).toEqual({
      url: "https://rr1.googlevideo.com/videoplayback?itag=251",
      webUrl: "https://rr1.googlevideo.com/videoplayback?itag=140",
      webContentType: "audio/mp4",
    });
  });

  test("defaults to featureEnabled=false and rejects web/both mode + track proxy with 403", async () => {
    delete process.env.WEB_STREAM_ENABLED;
    delete process.env.ROOM_AUTH_ENABLED;
    __resetWebAudioStreamServiceForTests();

    expect(isWebStreamFeatureEnabled()).toBe(false);
    const status = getWebAudioStreamService().getStatus();
    expect(status.featureEnabled).toBe(false);
    expect(status.mode).toBe("host");

    const modeRes = await api.fetch(
      new Request("http://localhost/audio/mode", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "both" }),
      }),
    );
    expect(modeRes.status).toBe(403);

    const trackRes = await api.fetch(
      new Request("http://localhost/audio/track/IYOfGK5Zos4"),
    );
    expect(trackRes.status).toBe(403);
  });

  test("host <-> both requires ZERO host mpv respawn; only web mode mutes host (--ao=null)", () => {
    process.env.WEB_STREAM_ENABLED = "true";
    process.env.AUDIO_OUTPUT_MODE_DEFAULT = "host";
    __resetWebAudioStreamServiceForTests();

    const svc = getWebAudioStreamService();
    expect(svc.isHostMuted()).toBe(false);

    // host -> both: host audio stays 100% native ALSA/CoreAudio (no respawn!)
    const rBoth = svc.setMode("both");
    expect(rBoth.changed).toBe(true);
    expect(rBoth.hostAudioTopologyChanged).toBe(false);
    expect(svc.isHostMuted()).toBe(false);
    expect(svc.isWebListeningAllowed()).toBe(true);

    // Track listener presence accurately via WS client IDs
    svc.setListenerState("ws-1", true);
    svc.setListenerState("ws-2", true);
    expect(svc.getListenerCount()).toBe(2);
    svc.removeListener("ws-1");
    expect(svc.getListenerCount()).toBe(1);

    // both -> web: host switches to --ao=null (topology changes)
    const rWeb = svc.setMode("web");
    expect(rWeb.changed).toBe(true);
    expect(rWeb.hostAudioTopologyChanged).toBe(true);
    expect(svc.isHostMuted()).toBe(true);

    // web -> host: clears listeners and returns to native host speakers
    const rHost = svc.setMode("host");
    expect(rHost.changed).toBe(true);
    expect(rHost.hostAudioTopologyChanged).toBe(true);
    expect(svc.isHostMuted()).toBe(false);
    expect(svc.getListenerCount()).toBe(0);
  });

  test("GET /api/audio/clock returns serverNowMs and GET /api/audio/track/:videoId proxies HTTP 206 Range bytes", async () => {
    process.env.WEB_STREAM_ENABLED = "true";
    process.env.AUDIO_OUTPUT_MODE_DEFAULT = "both";
    delete process.env.ROOM_AUTH_ENABLED;
    __resetWebAudioStreamServiceForTests();

    const clockRes = await api.fetch(new Request("http://localhost/audio/clock"));
    expect(clockRes.status).toBe(200);
    const clockJson = (await clockRes.json()) as {
      success: boolean;
      data: { serverNowMs: number };
    };
    expect(clockJson.success).toBe(true);
    expect(typeof clockJson.data.serverNowMs).toBe("number");

    const musicSpy = spyOn(getMusicService(), "getWebStreamUrl").mockResolvedValue({
      url: "https://cdn.example.test/audio.m4a",
      contentType: "audio/mp4",
    });

    let capturedRange: string | null = null;
    globalThis.fetch = (async (
      _input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const headers = new Headers(init?.headers);
      capturedRange = headers.get("range");
      return new Response(new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7]), {
        status: 206,
        headers: {
          "Content-Type": "audio/mp4",
          "Content-Range": "bytes 0-7/1024",
          "Content-Length": "8",
        },
      });
    }) as typeof fetch;

    try {
      const trackRes = await api.fetch(
        new Request("http://localhost/audio/track/IYOfGK5Zos4", {
          headers: { Range: "bytes=0-7" },
        }),
      );
      expect(trackRes.status).toBe(206);
      expect(capturedRange ?? "").toBe("bytes=0-7");
      expect(trackRes.headers.get("content-type")).toBe("audio/mp4");
      expect(trackRes.headers.get("accept-ranges")).toBe("bytes");
      expect(trackRes.headers.get("content-range")).toBe("bytes 0-7/1024");
      const bytes = new Uint8Array(await trackRes.arrayBuffer());
      expect(bytes.byteLength).toBe(8);
    } finally {
      musicSpy.mockRestore();
    }
  });
});
