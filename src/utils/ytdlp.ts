import { accessSync, constants, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";

const DEFAULT_EXTRACTOR_ARGS = "youtube:player_client=default";
const DEFAULT_COMMAND_TIMEOUT_MS = 45_000;
const NON_DRC_AUDIO_FORMAT_SELECTOR =
  "bestaudio[format_id!$=-drc]/bestaudio/best";
const M4A_AUDIO_FORMAT_SELECTOR =
  "bestaudio[ext=m4a][format_id!$=-drc]/bestaudio[ext=m4a]/bestaudio[acodec^=mp4a]/bestaudio";
const DUAL_AUDIO_FORMAT_SELECTOR =
  "bestaudio[format_id!$=-drc]/bestaudio/best,bestaudio[ext=m4a][format_id!$=-drc]/bestaudio[ext=m4a]/bestaudio[acodec^=mp4a]";
const DEFAULT_STREAM_TTL_MS = 30 * 60 * 1000;
const STREAM_EXPIRY_SAFETY_BUFFER_MS = 10 * 60 * 1000;
const MIN_STREAM_CACHE_TTL_MS = 2 * 60 * 1000;
const MAX_STREAM_CACHE_TTL_MS = 5.5 * 60 * 60 * 1000;

export type YtDlpCookiesStatus = {
  configured: boolean;
  path: string | null;
  readable: boolean;
  error?: string;
};

export type YtDlpRuntimeProbe = {
  available: boolean;
  executable: string;
  version?: string;
  extractorArgs: string;
  cookiesConfigured: boolean;
  cookiesReadable: boolean;
  cookiesPath: string | null;
  error?: string;
};

function normalizeEnvValue(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

export function getYtDlpExecutable(): string {
  return (
    normalizeEnvValue(process.env.YTDLP_PATH) ??
    normalizeEnvValue(process.env.YT_DLP_PATH) ??
    (process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp")
  );
}

export function getYtDlpExtractorArgs(): string {
  const configured = normalizeEnvValue(process.env.YTDLP_EXTRACTOR_ARGS);
  // Older Compose deployments retain this retired profile after an image update.
  // Migrate only the old exact default; preserve deliberate custom profiles.
  if (configured === "youtube:player_client=android_vr") {
    return DEFAULT_EXTRACTOR_ARGS;
  }
  return configured ?? DEFAULT_EXTRACTOR_ARGS;
}

export function getYtDlpJsRuntimes(): string | null {
  const configured = normalizeEnvValue(process.env.YTDLP_JS_RUNTIMES);
  if (configured === "none" || configured === "off") {
    return null;
  }
  return configured ?? "bun";
}

export function getYtDlpCommandTimeoutMs(): number {
  const configuredTimeout = Number.parseInt(
    normalizeEnvValue(process.env.YTDLP_TIMEOUT_MS) ?? "",
    10,
  );

  if (Number.isFinite(configuredTimeout) && configuredTimeout > 0) {
    return configuredTimeout;
  }

  return DEFAULT_COMMAND_TIMEOUT_MS;
}

export function getYtDlpCookiesStatus(): YtDlpCookiesStatus {
  const cookiePath = normalizeEnvValue(process.env.YTDLP_COOKIES_FILE);

  if (!cookiePath) {
    return {
      configured: false,
      path: null,
      readable: false,
    };
  }

  if (!existsSync(cookiePath)) {
    return {
      configured: true,
      path: cookiePath,
      readable: false,
      error: "configured cookies file does not exist",
    };
  }

  try {
    accessSync(cookiePath, constants.R_OK);
  } catch (error) {
    return {
      configured: true,
      path: cookiePath,
      readable: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  return {
    configured: true,
    path: cookiePath,
    readable: true,
  };
}

export function getYtDlpCookiesPath(): string | null {
  const cookies = getYtDlpCookiesStatus();
  return cookies.readable ? cookies.path : null;
}

export function getYtDlpCliArgs(url: string): string[] {
  const args = [
    "--no-warnings",
    "--no-playlist",
    "-g",
    "-f",
    NON_DRC_AUDIO_FORMAT_SELECTOR,
  ];

  const jsRuntimes = getYtDlpJsRuntimes();
  if (jsRuntimes) {
    args.push("--js-runtimes", jsRuntimes);
  }

  const extractorArgs = getYtDlpExtractorArgs();
  if (extractorArgs) {
    args.push("--extractor-args", extractorArgs);
  }

  const cookiesPath = getYtDlpCookiesPath();
  if (cookiesPath) {
    args.push("--cookies", cookiesPath);
  }

  args.push(url);
  return args;
}

export function getYtDlpDualStreamCliArgs(url: string): string[] {
  const args = [
    "--no-warnings",
    "--no-playlist",
    "-f",
    DUAL_AUDIO_FORMAT_SELECTOR,
    "--print",
    "%(ext)s|%(url)s",
  ];

  const jsRuntimes = getYtDlpJsRuntimes();
  if (jsRuntimes) {
    args.push("--js-runtimes", jsRuntimes);
  }

  const extractorArgs = getYtDlpExtractorArgs();
  if (extractorArgs) {
    args.push("--extractor-args", extractorArgs);
  }

  const cookiesPath = getYtDlpCookiesPath();
  if (cookiesPath) {
    args.push("--cookies", cookiesPath);
  }

  args.push(url);
  return args;
}

export function getYtDlpM4aCliArgs(url: string): string[] {
  const args = [
    "--no-warnings",
    "--no-playlist",
    "-g",
    "-f",
    M4A_AUDIO_FORMAT_SELECTOR,
  ];

  const jsRuntimes = getYtDlpJsRuntimes();
  if (jsRuntimes) {
    args.push("--js-runtimes", jsRuntimes);
  }

  const extractorArgs = getYtDlpExtractorArgs();
  if (extractorArgs) {
    args.push("--extractor-args", extractorArgs);
  }

  const cookiesPath = getYtDlpCookiesPath();
  if (cookiesPath) {
    args.push("--cookies", cookiesPath);
  }

  args.push(url);
  return args;
}

export function parseYtDlpDualStreamOutput(stdout: string): {
  url: string;
  webUrl?: string;
  webContentType?: string;
} {
  const lines = stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  let primaryUrl: string | null = null;
  let m4aUrl: string | null = null;

  for (const line of lines) {
    const pipeIdx = line.indexOf("|");
    if (pipeIdx > 0 && pipeIdx < 16) {
      const ext = line.slice(0, pipeIdx).trim().toLowerCase();
      const candidate = line.slice(pipeIdx + 1).trim();
      try {
        const parsed = new URL(candidate);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          continue;
        }
        if (!primaryUrl) {
          primaryUrl = candidate;
        }
        if ((ext === "m4a" || ext === "mp4") && !m4aUrl) {
          m4aUrl = candidate;
        }
      } catch {
        continue;
      }
    }
  }

  if (!primaryUrl) {
    // Fallback for mocked or single-line plain URL output
    const fallbackUrl = parseYtDlpStreamUrlOutput(stdout);
    return { url: fallbackUrl };
  }

  return {
    url: primaryUrl,
    ...(m4aUrl ? { webUrl: m4aUrl, webContentType: "audio/mp4" } : {}),
  };
}

export function parseYtDlpStreamUrlOutput(stdout: string): string {
  const urls = stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  const streamUrl = urls[urls.length - 1];

  if (!streamUrl) {
    throw new Error("yt-dlp did not return a playable URL");
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(streamUrl);
  } catch {
    throw new Error("yt-dlp returned an invalid playable URL");
  }

  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new Error(
      `yt-dlp returned an unsupported playable URL protocol: ${parsedUrl.protocol}`,
    );
  }

  return streamUrl;
}

/**
 * 解析 YouTube 簽章串流 URL 的實際過期時間（通常為 6 小時），
 * 扣除安全緩衝後作為快取 TTL，取代舊版硬編碼的 10 分鐘過早淘汰。
 */
export function resolveStreamCacheExpiresAt(
  streamUrl: string,
  nowMs: number = Date.now(),
): number {
  try {
    const parsed = new URL(streamUrl);
    const expireParam = parsed.searchParams.get("expire");
    if (expireParam) {
      const expireSeconds = Number.parseInt(expireParam, 10);
      if (Number.isFinite(expireSeconds) && expireSeconds > 0) {
        const rawTtlMs = expireSeconds * 1000 - nowMs - STREAM_EXPIRY_SAFETY_BUFFER_MS;
        if (rawTtlMs > MIN_STREAM_CACHE_TTL_MS) {
          return nowMs + Math.min(rawTtlMs, MAX_STREAM_CACHE_TTL_MS);
        }
      }
    }
  } catch {
    // 非標準 URL 退回預設 TTL
  }

  return nowMs + DEFAULT_STREAM_TTL_MS;
}

export function getYtDlpFailureHint(message: string): string | null {
  const normalized = message.toLowerCase();

  if (
    normalized.includes("sign in to confirm") ||
    normalized.includes("confirm you're not a bot") ||
    normalized.includes("not a bot") ||
    normalized.includes("cookies")
  ) {
    return "YouTube may require cookies for this IP; configure YTDLP_COOKIES_FILE with a readable cookies.txt file.";
  }

  return null;
}

export function probeYtDlpRuntime(): YtDlpRuntimeProbe {
  const executable = getYtDlpExecutable();
  const cookies = getYtDlpCookiesStatus();
  const probe = spawnSync(executable, ["--version"], {
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 5000,
  });
  const base = {
    executable,
    extractorArgs: getYtDlpExtractorArgs(),
    cookiesConfigured: cookies.configured,
    cookiesReadable: cookies.readable,
    cookiesPath: cookies.path,
  };

  if (probe.error) {
    return {
      ...base,
      available: false,
      error: probe.error.message,
    };
  }

  if (probe.status !== 0) {
    return {
      ...base,
      available: false,
      error:
        probe.stderr.trim() ||
        probe.stdout.trim() ||
        `exited with code ${probe.status ?? "unknown"}`,
    };
  }

  const version =
    `${probe.stdout}`.trim().split(/\r?\n/).find(Boolean) ?? "unknown";

  return {
    ...base,
    available: true,
    version,
    error: cookies.error,
  };
}

export function getYtDlpMetadataArgs(
  url: string,
  options: {
    flatPlaylist?: boolean;
    maxPlaylistItems?: number;
    noPlaylist?: boolean;
  } = {},
): string[] {
  const args = ["--no-warnings", "--dump-single-json"];

  if (options.flatPlaylist) {
    args.push("--flat-playlist");
  }

  if (typeof options.maxPlaylistItems === "number" && options.maxPlaylistItems > 0) {
    args.push("--playlist-items", `1:${options.maxPlaylistItems}`);
  }

  if (options.noPlaylist) {
    args.push("--no-playlist");
  }

  const extractorArgs = getYtDlpExtractorArgs();
  if (extractorArgs) {
    args.push("--extractor-args", extractorArgs);
  }

  const cookiesPath = getYtDlpCookiesPath();
  if (cookiesPath) {
    args.push("--cookies", cookiesPath);
  }

  args.push(url);
  return args;
}

export function getMpvYtdlRawOptions(): string[] {
  const rawOptions: string[] = [];
  const jsRuntimes = getYtDlpJsRuntimes();
  if (jsRuntimes) {
    rawOptions.push(`js-runtimes=${jsRuntimes}`);
  }

  const extractorArgs = getYtDlpExtractorArgs();
  if (extractorArgs) {
    rawOptions.push(`extractor-args=[${extractorArgs}]`);
  }

  const cookiesPath = getYtDlpCookiesPath();
  if (cookiesPath) {
    rawOptions.push(`cookies=${cookiesPath}`);
  }

  return rawOptions;
}
