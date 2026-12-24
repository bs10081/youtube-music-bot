import { checkMediaRange, runProbeCommand } from "../src/utils/playback-probe.ts";
import { getMpvExecutable } from "../src/utils/runtime-dependencies.ts";
import { getYtDlpExecutable, getYtDlpExtractorArgs } from "../src/utils/ytdlp.ts";
import { getMusicService } from "../src/services/music.service.ts";

// Run explicitly on the intended egress IP. This is not a liveness healthcheck.
const videoIds = process.argv.slice(2);
if (!videoIds.length || videoIds.some((id) => !/^[A-Za-z0-9_-]{11}$/.test(id))) {
  console.error("Usage: bun run check:playback <11-character video-id> [...video-ids]");
  process.exit(2);
}

const ytDlpVersion = runProbeCommand(
  "yt-dlp",
  getYtDlpExecutable(),
  ["--version"],
  5000,
).trim();
console.log(
  JSON.stringify({
    ytDlpVersion,
    extractorArgs: getYtDlpExtractorArgs(),
    pipeline: "hybrid (L0 cache -> L1 InnerTube -> L2 yt-dlp[bun])",
  }),
);

const musicService = getMusicService();
let failed = false;

for (const videoId of videoIds) {
  const t0 = performance.now();
  try {
    const stream = await musicService.getStreamUrl(videoId);
    const extractMs = Math.round(performance.now() - t0);
    const parsed = new URL(stream.url);
    const media = await checkMediaRange(stream.url);
    runProbeCommand(
      "mpv",
      getMpvExecutable(),
      [
        "--no-config",
        "--no-video",
        "--ao=null",
        "--ytdl=no",
        "--really-quiet",
        "--end=3",
        stream.url,
      ],
      30_000,
    );
    console.log(
      JSON.stringify({
        videoId,
        ok: true,
        source: stream.source,
        extractMs,
        codec: stream.codec ?? null,
        loudnessLkfs: stream.loudnessLkfs ?? null,
        client: parsed.searchParams.get("c"),
        itag: parsed.searchParams.get("itag"),
        ...media,
        mpvExitCode: 0,
      }),
    );
  } catch (error) {
    failed = true;
    const message = error instanceof Error ? error.message : "Playback check failed";
    console.error(
      JSON.stringify({
        videoId,
        ok: false,
        error: message.replace(/https?:\/\/\S+/g, "[URL omitted]"),
      }),
    );
  }
}

process.exit(failed ? 1 : 0);
