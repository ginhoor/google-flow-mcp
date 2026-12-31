import os from "node:os";
import path from "node:path";
import fs from "node:fs";

export const FLOW_URL = "https://flow.google.com/";
export const DEFAULT_CDP_HOST = "127.0.0.1";
export const DEFAULT_CDP_PORT = 9224;
export const DEFAULT_CHROME_BIN =
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

export const DEFAULT_MAX_RUNNING = 2;
export const MAX_RUNNING_MIN = 1;
export const MAX_RUNNING_MAX = 5;
export const DEFAULT_MAX_CREDITS = 100;
export const DEFAULT_COOLDOWN_MS = 2500;
export const DEFAULT_IDLE_EXIT_MS = 10 * 60 * 1000;

export function clampMaxRunning(val) {
  const n = Number.parseInt(String(val ?? DEFAULT_MAX_RUNNING), 10);
  if (!Number.isFinite(n)) return DEFAULT_MAX_RUNNING;
  return Math.min(Math.max(n, MAX_RUNNING_MIN), MAX_RUNNING_MAX);
}

export function getConfig(env = process.env) {
  const home =
    env.GOOGLE_FLOW_WORKER_HOME ||
    path.join(os.homedir(), "Library", "Application Support", "Google Flow Worker");
  const socketPath = env.GOOGLE_FLOW_WORKER_SOCK
    ? path.resolve(env.GOOGLE_FLOW_WORKER_SOCK)
    : path.join(home, "worker.sock");
  const cdpHost = env.GOOGLE_FLOW_CDP_HOST || DEFAULT_CDP_HOST;
  const cdpPort = Number.parseInt(env.GOOGLE_FLOW_CDP_PORT || String(DEFAULT_CDP_PORT), 10);
  const chromeBin = env.GOOGLE_FLOW_CHROME_BIN || DEFAULT_CHROME_BIN;
  const maxCreditsPerJob = Number.parseInt(
    env.GOOGLE_FLOW_MAX_CREDITS || String(DEFAULT_MAX_CREDITS),
    10
  );
  const maxRunning = clampMaxRunning(env.GOOGLE_FLOW_MAX_RUNNING || DEFAULT_MAX_RUNNING);
  const cooldownMs = Number.parseInt(
    env.GOOGLE_FLOW_COOLDOWN_MS || String(DEFAULT_COOLDOWN_MS),
    10
  );
  const idleExitRaw =
    env.GOOGLE_FLOW_IDLE_EXIT_MS !== undefined && env.GOOGLE_FLOW_IDLE_EXIT_MS !== ""
      ? Number.parseInt(String(env.GOOGLE_FLOW_IDLE_EXIT_MS), 10)
      : DEFAULT_IDLE_EXIT_MS;

  if (!Number.isInteger(cdpPort) || cdpPort < 1024 || cdpPort > 65535) {
    throw new Error(`Invalid GOOGLE_FLOW_CDP_PORT: ${env.GOOGLE_FLOW_CDP_PORT}`);
  }
  if (cdpHost !== "127.0.0.1" && cdpHost !== "localhost") {
    throw new Error(`Refusing non-loopback CDP host: ${cdpHost}`);
  }
  if (!Number.isInteger(idleExitRaw) || idleExitRaw < 0) {
    throw new Error(`Invalid GOOGLE_FLOW_IDLE_EXIT_MS: ${env.GOOGLE_FLOW_IDLE_EXIT_MS}`);
  }

  return {
    home,
    socketPath,
    profileDir: path.join(home, "chrome-profile"),
    downloadsDir: path.join(home, "downloads"),
    previewsDir: path.join(home, "previews"),
    dbPath: path.join(home, "queue.sqlite"),
    settingsPath: path.join(home, "settings.json"),
    creditsPath: path.join(home, "credits.json"),
    readyPath: path.join(home, "ready.json"),
    runnerLockPath: path.join(home, "runner.lock"),
    runnerLogPath: path.join(home, "runner.log"),
    chromeLogPath: path.join(home, "chrome.log"),
    cdpHost,
    cdpPort,
    cdpBaseUrl: `http://${cdpHost}:${cdpPort}`,
    chromeBin,
    flowUrl: FLOW_URL,
    maxCreditsPerJob: Number.isFinite(maxCreditsPerJob) ? maxCreditsPerJob : DEFAULT_MAX_CREDITS,
    maxRunning,
    cooldownMs: Number.isFinite(cooldownMs) && cooldownMs >= 0 ? cooldownMs : DEFAULT_COOLDOWN_MS,
    idleExitMs: idleExitRaw,
  };
}

function isSharedTempRoot(dirPath) {
  const resolved = path.resolve(dirPath);
  const shared = new Set(["/", "/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp", path.resolve(os.tmpdir())]);
  return shared.has(resolved);
}

export function ensureSocketParentDir(socketPath) {
  const dir = path.dirname(path.resolve(socketPath));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!isSharedTempRoot(dir)) {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {}
  }
  return dir;
}

export function ensureRuntimeDirs(cfg) {
  for (const dir of [cfg.home, cfg.profileDir, cfg.downloadsDir, cfg.previewsDir]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  if (!isSharedTempRoot(cfg.home)) {
    try {
      fs.chmodSync(cfg.home, 0o700);
    } catch {}
  }
  if (cfg.socketPath) {
    ensureSocketParentDir(cfg.socketPath);
  }
}
