import fs from "node:fs";
import { spawn } from "node:child_process";
import { CDPClient, getBrowserVersion, listTargets, pickFlowTarget } from "./cdp.mjs";
import { ensureRuntimeDirs } from "./config.mjs";

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function buildChromeArgs(cfg) {
  return [
    `--user-data-dir=${cfg.profileDir}`,
    `--app=${cfg.flowUrl}`,
    `--remote-debugging-address=${cfg.cdpHost}`,
    `--remote-debugging-port=${cfg.cdpPort}`,
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--no-first-run",
    "--no-default-browser-check",
    "--window-size=1280,860",
  ];
}

export async function isDedicatedChromeRunning(cfg) {
  try {
    const version = await getBrowserVersion(cfg.cdpBaseUrl, 1500);
    return { running: true, version };
  } catch {
    return { running: false, version: null };
  }
}

export async function launchDedicatedChrome(cfg, { focus = false, waitMs = 15000 } = {}) {
  ensureRuntimeDirs(cfg);
  if (!fs.existsSync(cfg.chromeBin)) {
    throw new Error(`Google Chrome not found at ${cfg.chromeBin}`);
  }

  const existing = await isDedicatedChromeRunning(cfg);
  let launched = false;

  if (!existing.running) {
    const logFd = fs.openSync(cfg.chromeLogPath, "a");
    const args = buildChromeArgs(cfg);
    const child = spawn(cfg.chromeBin, args, {
      detached: true,
      stdio: ["ignore", logFd, logFd],
    });
    child.unref();
    fs.closeSync(logFd);
    launched = true;

    const deadline = Date.now() + waitMs;
    let ready = false;
    while (Date.now() < deadline) {
      await sleep(300);
      const status = await isDedicatedChromeRunning(cfg);
      if (status.running) {
        ready = true;
        break;
      }
    }
    if (!ready) {
      throw new Error(
        `Dedicated Flow Chrome did not open CDP on ${cfg.cdpBaseUrl} within ${waitMs}ms (see ${cfg.chromeLogPath})`
      );
    }
  }

  const version = await getBrowserVersion(cfg.cdpBaseUrl, 3000);
  const targets = await listTargets(cfg.cdpBaseUrl, 3000);
  const target = pickFlowTarget(targets);

  if (focus && target?.webSocketDebuggerUrl) {
    const client = new CDPClient(target.webSocketDebuggerUrl);
    await client.connect(4000);
    try {
      await client.send("Page.bringToFront");
    } finally {
      client.close();
    }
  }

  return {
    launched,
    cdpBaseUrl: cfg.cdpBaseUrl,
    browser: version.Browser,
    targetUrl: target?.url || null,
    targetTitle: target?.title || null,
    profileDir: cfg.profileDir,
  };
}

export async function stopDedicatedChrome(cfg) {
  const existing = await isDedicatedChromeRunning(cfg);
  if (!existing.running) {
    return { stopped: false, reason: "not_running" };
  }
  const wsUrl = existing.version?.webSocketDebuggerUrl;
  if (!wsUrl) {
    throw new Error("Browser WebSocket URL unavailable; refusing unsafe process kill");
  }
  const client = new CDPClient(wsUrl);
  await client.connect(4000);
  try {
    await client.send("Browser.close", {}, 5000);
  } finally {
    client.close();
  }
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    await sleep(250);
    const check = await isDedicatedChromeRunning(cfg);
    if (!check.running) {
      return { stopped: true };
    }
  }
  return { stopped: false, reason: "still_exiting" };
}
