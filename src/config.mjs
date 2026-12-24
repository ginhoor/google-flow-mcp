import os from "node:os";
import path from "node:path";
import fs from "node:fs";

export const FLOW_URL = "https://flow.google.com/";
export const DEFAULT_CDP_HOST = "127.0.0.1";
export const DEFAULT_CDP_PORT = 9224;
export const DEFAULT_CHROME_BIN =
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

export function getConfig(env = process.env) {
  const home =
    env.GOOGLE_FLOW_WORKER_HOME ||
    path.join(os.homedir(), "Library", "Application Support", "Google Flow Worker");
  const cdpHost = env.GOOGLE_FLOW_CDP_HOST || DEFAULT_CDP_HOST;
  const cdpPort = Number.parseInt(env.GOOGLE_FLOW_CDP_PORT || String(DEFAULT_CDP_PORT), 10);
  const chromeBin = env.GOOGLE_FLOW_CHROME_BIN || DEFAULT_CHROME_BIN;
  const maxCreditsPerJob = Number.parseInt(env.GOOGLE_FLOW_MAX_CREDITS || "100", 10);

  if (!Number.isInteger(cdpPort) || cdpPort < 1024 || cdpPort > 65535) {
    throw new Error(`Invalid GOOGLE_FLOW_CDP_PORT: ${env.GOOGLE_FLOW_CDP_PORT}`);
  }
  if (cdpHost !== "127.0.0.1" && cdpHost !== "localhost") {
    throw new Error(`Refusing non-loopback CDP host: ${cdpHost}`);
  }

  return {
    home,
    profileDir: path.join(home, "chrome-profile"),
    downloadsDir: path.join(home, "downloads"),
    previewsDir: path.join(home, "previews"),
    dbPath: path.join(home, "queue.sqlite"),
    settingsPath: path.join(home, "settings.json"),
    chromeLogPath: path.join(home, "chrome.log"),
    cdpHost,
    cdpPort,
    cdpBaseUrl: `http://${cdpHost}:${cdpPort}`,
    chromeBin,
    flowUrl: FLOW_URL,
    maxCreditsPerJob: Number.isFinite(maxCreditsPerJob) ? maxCreditsPerJob : 100,
  };
}

export function ensureRuntimeDirs(cfg) {
  for (const dir of [cfg.home, cfg.profileDir, cfg.downloadsDir, cfg.previewsDir]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
}
