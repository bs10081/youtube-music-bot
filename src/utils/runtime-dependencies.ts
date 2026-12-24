import { log } from "./logger.ts";
import {
  getYtDlpCookiesStatus,
  getYtDlpExecutable,
  getYtDlpExtractorArgs,
} from "./ytdlp.ts";

export type DependencyProbeResult = {
  available: boolean;
  executable: string;
  version?: string;
  error?: string;
};

export type YtDlpDependencyProbeResult = DependencyProbeResult & {
  extractorArgs: string;
  cookiesConfigured: boolean;
  cookiesReadable: boolean;
};

export type RuntimeDependencyStatus = {
  bun: DependencyProbeResult;
  mpv: DependencyProbeResult;
  deno: DependencyProbeResult;
  ytDlp: YtDlpDependencyProbeResult;
  cachedAt: string;
};

const PROBE_TIMEOUT_MS = 12_000;
const CACHE_TTL_MS = 5 * 60 * 1000;

let cachedStatus: RuntimeDependencyStatus | null = null;
let cacheExpiresAt = 0;
let inFlightProbe: Promise<RuntimeDependencyStatus> | null = null;

export function getMpvExecutable(): string {
  const configuredPath = process.env.MPV_PATH?.trim();
  if (configuredPath) {
    return configuredPath;
  }

  return process.platform === "win32" ? "mpv.exe" : "mpv";
}

async function probeExecutableAsync(
  executable: string,
): Promise<DependencyProbeResult> {
  let proc: ReturnType<typeof Bun.spawn> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;

  try {
    proc = Bun.spawn([executable, "--version"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });

    const timeoutPromise = new Promise<number>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        try {
          proc?.kill();
        } catch {
          // ignore
        }
        resolve(-1);
      }, PROBE_TIMEOUT_MS);
    });

    const exitCode = await Promise.race([proc.exited, timeoutPromise]);
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }

    const [stdoutText, stderrText] = await Promise.all([
      proc.stdout && typeof proc.stdout !== "number"
        ? new Response(proc.stdout).text().catch(() => "")
        : Promise.resolve(""),
      proc.stderr && typeof proc.stderr !== "number"
        ? new Response(proc.stderr).text().catch(() => "")
        : Promise.resolve(""),
    ]);

    if (timedOut) {
      return {
        available: false,
        executable,
        error: `Timed out after ${PROBE_TIMEOUT_MS}ms`,
      };
    }

    if (exitCode !== 0) {
      return {
        available: false,
        executable,
        error:
          stderrText.trim() ||
          stdoutText.trim() ||
          `exited with code ${exitCode}`,
      };
    }

    const versionLine =
      stdoutText.trim().split(/\r?\n/).find(Boolean) ?? "unknown";

    return {
      available: true,
      executable,
      version: versionLine,
    };
  } catch (error) {
    if (timer) {
      clearTimeout(timer);
    }
    return {
      available: false,
      executable,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function collectRuntimeDependencyStatus(): Promise<RuntimeDependencyStatus> {
  const mpvExec = getMpvExecutable();
  const ytDlpExec = getYtDlpExecutable();
  const cookies = getYtDlpCookiesStatus();

  const [mpv, ytDlpRaw, deno] = await Promise.all([
    probeExecutableAsync(mpvExec),
    probeExecutableAsync(ytDlpExec),
    probeExecutableAsync("deno"),
  ]);

  const bunVersion =
    typeof Bun !== "undefined" ? `bun ${Bun.version}` : process.version;

  return {
    bun: {
      available: true,
      executable: process.execPath || "bun",
      version: bunVersion,
    },
    mpv,
    deno,
    ytDlp: {
      ...ytDlpRaw,
      extractorArgs: getYtDlpExtractorArgs(),
      cookiesConfigured: cookies.configured,
      cookiesReadable: cookies.readable,
      error: ytDlpRaw.error ?? cookies.error,
    },
    cachedAt: new Date().toISOString(),
  };
}

function buildPendingStatus(): RuntimeDependencyStatus {
  const cookies = getYtDlpCookiesStatus();
  return {
    bun: {
      available: true,
      executable: process.execPath || "bun",
      version: typeof Bun !== "undefined" ? `bun ${Bun.version}` : process.version,
    },
    mpv: {
      available: true,
      executable: getMpvExecutable(),
      version: "probing",
    },
    deno: {
      available: false,
      executable: "deno",
      version: "optional (using bun)",
    },
    ytDlp: {
      available: true,
      executable: getYtDlpExecutable(),
      version: "probing",
      extractorArgs: getYtDlpExtractorArgs(),
      cookiesConfigured: cookies.configured,
      cookiesReadable: cookies.readable,
      error: cookies.error,
    },
    cachedAt: new Date().toISOString(),
  };
}

/**
 * 非同步探測所有外部依賴並快取，完全不阻塞 Bun 事件迴圈。
 */
export async function getRuntimeDependencyStatusAsync(
  options: { refresh?: boolean } = {},
): Promise<RuntimeDependencyStatus> {
  const now = Date.now();
  if (!options.refresh && cachedStatus && now < cacheExpiresAt) {
    return cachedStatus;
  }

  if (inFlightProbe) {
    return inFlightProbe;
  }

  inFlightProbe = collectRuntimeDependencyStatus()
    .then((status) => {
      cachedStatus = status;
      cacheExpiresAt = Date.now() + CACHE_TTL_MS;
      return status;
    })
    .finally(() => {
      inFlightProbe = null;
    });

  return inFlightProbe;
}

/**
 * 同步讀取最近一次快取的依賴狀態（0ms 零阻塞）；若尚未預熱則於背景觸發探測。
 */
export function getRuntimeDependencyStatus(): RuntimeDependencyStatus {
  if (cachedStatus) {
    if (Date.now() >= cacheExpiresAt && !inFlightProbe) {
      void getRuntimeDependencyStatusAsync({ refresh: true });
    }
    return cachedStatus;
  }

  void getRuntimeDependencyStatusAsync();
  return buildPendingStatus();
}

export function logRuntimeDependencyStatus(): void {
  void getRuntimeDependencyStatusAsync({ refresh: true }).then((status) => {
    log.info("Runtime dependency available", {
      dependency: "bun",
      executable: status.bun.executable,
      version: status.bun.version,
      purpose: "server runtime & yt-dlp EJS solver",
    });

    if (status.mpv.available) {
      log.info("Runtime dependency available", {
        dependency: "mpv",
        executable: status.mpv.executable,
        version: status.mpv.version,
        purpose: "audio playback",
      });
    } else {
      log.error("Required runtime dependency missing", {
        dependency: "mpv",
        executable: status.mpv.executable,
        purpose: "audio playback",
        error: status.mpv.error,
      });
    }

    if (status.ytDlp.available) {
      log.info("Runtime dependency available", {
        dependency: "yt-dlp",
        executable: status.ytDlp.executable,
        version: status.ytDlp.version,
        purpose: "YouTube stream extraction fallback",
        extractorArgs: status.ytDlp.extractorArgs,
        cookiesConfigured: status.ytDlp.cookiesConfigured,
        cookiesReadable: status.ytDlp.cookiesReadable,
      });
    } else {
      log.error("Required runtime dependency missing", {
        dependency: "yt-dlp",
        executable: status.ytDlp.executable,
        purpose: "YouTube stream extraction fallback",
        error: status.ytDlp.error,
      });
    }

    if (status.deno.available) {
      log.debug("Optional runtime dependency available", {
        dependency: "deno",
        executable: status.deno.executable,
        version: status.deno.version,
      });
    }
  });
}

export function __resetRuntimeDependencyCacheForTests(): void {
  cachedStatus = null;
  cacheExpiresAt = 0;
  inFlightProbe = null;
}
