import { afterEach, describe, expect, test } from "bun:test";
import {
  __resetWebAudioStreamServiceForTests,
  getWebAudioStreamService,
  isWebStreamFeatureEnabled,
  mixPcmFrames,
} from "../services/web-audio-stream.service.ts";
import api from "../routes/api.ts";

describe("WebAudioStreamService & /api/audio/mode", () => {
  const originalEnv = {
    WEB_STREAM_ENABLED: process.env.WEB_STREAM_ENABLED,
    AUDIO_OUTPUT_MODE_DEFAULT: process.env.AUDIO_OUTPUT_MODE_DEFAULT,
    ROOM_AUTH_ENABLED: process.env.ROOM_AUTH_ENABLED,
  };

  afterEach(() => {
    process.env.WEB_STREAM_ENABLED = originalEnv.WEB_STREAM_ENABLED;
    process.env.AUDIO_OUTPUT_MODE_DEFAULT = originalEnv.AUDIO_OUTPUT_MODE_DEFAULT;
    process.env.ROOM_AUTH_ENABLED = originalEnv.ROOM_AUTH_ENABLED;
    __resetWebAudioStreamServiceForTests();
  });

  test("mixPcmFrames sums stereo Int16LE frames with saturating clamp", () => {
    const a = Buffer.alloc(8);
    const b = Buffer.alloc(8);
    a.writeInt16LE(25000, 0);
    b.writeInt16LE(20000, 0); // overflows +32767 -> clamps to 32767
    a.writeInt16LE(-25000, 2);
    b.writeInt16LE(-20000, 2); // underflows -32768 -> clamps to -32768
    a.writeInt16LE(1000, 4);
    b.writeInt16LE(-400, 4); // exact 600
    a.writeInt16LE(0, 6);
    b.writeInt16LE(0, 6);

    const mixed = mixPcmFrames([a, b], 8);
    expect(mixed.readInt16LE(0)).toBe(32767);
    expect(mixed.readInt16LE(2)).toBe(-32768);
    expect(mixed.readInt16LE(4)).toBe(600);
    expect(mixed.readInt16LE(6)).toBe(0);

    // Master output gain applied directly at mixer tail (~50ms latency)
    const half = mixPcmFrames([a, b], 8, 0.5);
    expect(half.readInt16LE(4)).toBe(300);
    const muted = mixPcmFrames([a, b], 8, 0);
    expect(muted.readInt16LE(4)).toBe(0);
  });

  test("defaults to featureEnabled=false and rejects web/both mode + /api/audio/live with 403", async () => {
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
        body: JSON.stringify({ mode: "web" }),
      }),
    );
    expect(modeRes.status).toBe(403);

    const liveRes = await api.fetch(new Request("http://localhost/audio/live"));
    expect(liveRes.status).toBe(403);
  });

  test("allows switching host -> web -> both (lazy zero-overhead until listener connects) -> host", async () => {
    process.env.WEB_STREAM_ENABLED = "true";
    process.env.AUDIO_OUTPUT_MODE_DEFAULT = "host";
    delete process.env.ROOM_AUTH_ENABLED;
    __resetWebAudioStreamServiceForTests();

    const svc = getWebAudioStreamService();
    expect(svc.getStatus().featureEnabled).toBe(true);
    expect(svc.getMode()).toBe("host");
    expect(svc.isUsingPcmBus()).toBe(false);

    // Host mode cannot stream /audio/live -> 409
    const inactiveRes = await api.fetch(new Request("http://localhost/audio/live"));
    expect(inactiveRes.status).toBe(409);

    const r1 = svc.setMode("web");
    expect(r1.changed).toBe(true);
    expect(r1.busTopologyChanged).toBe(true);
    expect(svc.isUsingPcmBus()).toBe(true);

    // Switching to both with 0 listeners drops back to zero-overhead native host audio!
    const r2 = svc.setMode("both");
    expect(r2.changed).toBe(true);
    expect(r2.busTopologyChanged).toBe(true);
    expect(svc.getMode()).toBe("both");
    expect(svc.isUsingPcmBus()).toBe(false);

    // Connecting first web listener lazily activates PCM bus
    let activatedCount = 0;
    svc.onBusActivationNeeded(() => {
      activatedCount += 1;
    });
    const abort = new AbortController();
    const stream = svc.createListenerStream(abort.signal);
    const reader = stream.getReader();
    expect(svc.isUsingPcmBus()).toBe(true);
    expect(activatedCount).toBe(1);
    abort.abort();
    await reader.cancel().catch(() => {});

    const r3 = svc.setMode("host");
    expect(r3.changed).toBe(true);
    expect(r3.busTopologyChanged).toBe(true);
    expect(svc.isUsingPcmBus()).toBe(false);
  });
});
