import { execSync } from "node:child_process";
import packageJson from "../../package.json";

export interface AppMetadata {
  appVersion: string;
  gitSha: string;
  buildVersion: string;
  environment: string;
}

let cachedGitSha: string | null = null;

function readGitSha(): string {
  if (process.env.APP_GIT_SHA) {
    return process.env.APP_GIT_SHA;
  }

  if (cachedGitSha !== null) {
    return cachedGitSha;
  }

  try {
    cachedGitSha = execSync("git rev-parse --short HEAD", {
      cwd: process.cwd(),
      stdio: ["ignore", "pipe", "ignore"],
    })
      .toString()
      .trim();
  } catch {
    cachedGitSha = "dev";
  }

  return cachedGitSha;
}

export function getAppMetadata(): AppMetadata {
  const appVersion = process.env.APP_VERSION || packageJson.version;
  const gitSha = readGitSha();

  return {
    appVersion,
    gitSha,
    buildVersion: gitSha ? `${appVersion}+${gitSha}` : appVersion,
    environment: process.env.NODE_ENV || "development",
  };
}
