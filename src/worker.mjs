import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { withPageCDP } from "./cdp.mjs";
import { isDedicatedChromeRunning, launchDedicatedChrome } from "./chrome.mjs";
import { ensureRuntimeDirs } from "./config.mjs";
import {
  checkCreditAffordability,
  creditsExhaustionSummary,
  estimateMinimumCredits,
  recordCredits,
} from "./credits.mjs";
import {
  downloadChatOutputs,
  durationToSliderIndex,
  ensureProjectReady,
  exportClipWithCDP,
  pollChatState,
  readLiveCredits,
  resolveImageModelLabel,
  resolveModelLabel,
  submitJobInNewChat,
} from "./driver.mjs";
import {
  IPC_VERSION,
  WORKER_VERSION,
  createIpcServer,
  ipcRequest,
  validateLocalImageFile,
} from "./ipc.mjs";
import { inspectMediaFile } from "./media.mjs";
import {
  JobStore,
  TERMINAL_STATES,
  getEffectiveSettings,
  readCreditsSnapshot,
  readReadySnapshot,
  recommendedClientAction,
  writeReadySnapshot,
  writeSettings,
} from "./store.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN_SCRIPT = path.resolve(__dirname, "..", "bin", "google-flow-mcp.mjs");

export function pollIntervalMs(activeCount) {
  if (activeCount <= 1) return 3000;
  if (activeCount <= 3) return 4000;
  return 6000;
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const LOCK_CORRUPT_GRACE_MS = 5000;
const RECLAIM_STALE_MS = 5000;

function inspectRunnerLock(cfg, { corruptGraceMs = LOCK_CORRUPT_GRACE_MS } = {}) {
  let stat;
  try {
    stat = fs.lstatSync(cfg.runnerLockPath);
  } catch (err) {
    if (err.code === "ENOENT") return { status: "missing" };
    throw err;
  }
  if (!stat.isFile()) {
    return { status: "non_file", ino: stat.ino };
  }
  let raw = "";
  try {
    raw = fs.readFileSync(cfg.runnerLockPath, "utf-8");
  } catch (err) {
    if (err.code === "ENOENT") return { status: "missing" };
    return { status: "corrupt_fresh", ino: stat.ino };
  }
  try {
    const info = JSON.parse(raw);
    if (Number.isInteger(info?.pid) && info.pid > 0) {
      if (isProcessAlive(info.pid)) {
        return {
          status: "alive",
          pid: info.pid,
          startedAt: info.startedAt || null,
          socketPath: info.socketPath || cfg.socketPath,
          ino: stat.ino,
        };
      }
      return {
        status: "dead",
        pid: info.pid,
        startedAt: info.startedAt || null,
        socketPath: info.socketPath || cfg.socketPath,
        ino: stat.ino,
      };
    }
  } catch {}
  const ageMs = Date.now() - stat.mtimeMs;
  if (ageMs < corruptGraceMs) {
    return { status: "corrupt_fresh", ino: stat.ino, ageMs };
  }
  return { status: "corrupt_stale", ino: stat.ino, ageMs };
}

export function getRunnerStatus(cfg) {
  try {
    const inspected = inspectRunnerLock(cfg);
    if (inspected.status === "alive") {
      return {
        alive: true,
        pid: inspected.pid,
        startedAt: inspected.startedAt,
        socketPath: inspected.socketPath,
      };
    }
    return { alive: false, pid: null, startedAt: null, socketPath: cfg.socketPath };
  } catch {
    return { alive: false, pid: null, startedAt: null, socketPath: cfg.socketPath };
  }
}

export function acquireRunnerLock(cfg, { corruptGraceMs = LOCK_CORRUPT_GRACE_MS } = {}) {
  ensureRuntimeDirs(cfg);
  const payload = JSON.stringify({
    pid: process.pid,
    version: WORKER_VERSION,
    startedAt: Date.now(),
    socketPath: cfg.socketPath,
  });
  const tmpLockPath = path.join(
    cfg.home,
    `runner.lock.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`
  );
  fs.writeFileSync(tmpLockPath, payload, { mode: 0o600, flag: "wx" });
  let lockFd = fs.openSync(tmpLockPath, "r");
  const myIno = fs.fstatSync(lockFd).ino;

  const cleanupTmp = (closeFd) => {
    try {
      fs.unlinkSync(tmpLockPath);
    } catch {}
    if (closeFd && lockFd !== null) {
      try {
        fs.closeSync(lockFd);
      } catch {}
      lockFd = null;
    }
  };

  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        fs.linkSync(tmpLockPath, cfg.runnerLockPath);
        cleanupTmp(false);
        return { fd: lockFd, ino: myIno, pid: process.pid, path: cfg.runnerLockPath };
      } catch (err) {
        if (err.code !== "EEXIST") throw err;
        const cur = inspectRunnerLock(cfg, { corruptGraceMs });
        if (cur.status === "missing") {
          continue;
        }
        if (
          cur.status === "alive" ||
          cur.status === "corrupt_fresh" ||
          cur.status === "non_file"
        ) {
          cleanupTmp(true);
          return null;
        }

        // Reclaim dead or stale-corrupt lock strictly under an exclusive .reclaim guard
        const reclaimPath = `${cfg.runnerLockPath}.reclaim`;
        let reclaimFd = null;
        try {
          reclaimFd = fs.openSync(reclaimPath, "wx", 0o600);
        } catch (rErr) {
          if (rErr.code !== "EEXIST") throw rErr;
          try {
            const rStat = fs.lstatSync(reclaimPath);
            if (Date.now() - rStat.mtimeMs > RECLAIM_STALE_MS) {
              fs.unlinkSync(reclaimPath);
              continue;
            }
          } catch {}
          cleanupTmp(true);
          return null;
        }

        try {
          const verify = inspectRunnerLock(cfg, { corruptGraceMs });
          if (verify.status === "missing") {
            fs.linkSync(tmpLockPath, cfg.runnerLockPath);
            cleanupTmp(false);
            return { fd: lockFd, ino: myIno, pid: process.pid, path: cfg.runnerLockPath };
          }
          if (
            (verify.status === "dead" || verify.status === "corrupt_stale") &&
            verify.ino === cur.ino
          ) {
            const tombstone = path.join(
              cfg.home,
              `runner.lock.stale.${process.pid}.${crypto.randomBytes(4).toString("hex")}`
            );
            try {
              fs.renameSync(cfg.runnerLockPath, tombstone);
              try {
                fs.unlinkSync(tombstone);
              } catch {}
            } catch (renErr) {
              if (renErr.code !== "ENOENT") throw renErr;
            }
            fs.linkSync(tmpLockPath, cfg.runnerLockPath);
            cleanupTmp(false);
            return { fd: lockFd, ino: myIno, pid: process.pid, path: cfg.runnerLockPath };
          }
          cleanupTmp(true);
          return null;
        } finally {
          try {
            fs.closeSync(reclaimFd);
          } catch {}
          try {
            fs.unlinkSync(reclaimPath);
          } catch {}
        }
      }
    }
    cleanupTmp(true);
    return null;
  } catch (err) {
    cleanupTmp(true);
    throw err;
  }
}

export function releaseRunnerLock(cfg, lock) {
  if (!lock) return false;
  let unlinked = false;
  try {
    const curStat = fs.lstatSync(cfg.runnerLockPath);
    if (curStat.isFile() && curStat.ino === lock.ino) {
      let pidMatches = true;
      try {
        const parsed = JSON.parse(fs.readFileSync(cfg.runnerLockPath, "utf-8"));
        pidMatches = parsed?.pid === lock.pid;
      } catch {}
      if (pidMatches) {
        fs.unlinkSync(cfg.runnerLockPath);
        unlinked = true;
      }
    }
  } catch (err) {
    if (err.code !== "ENOENT") {
      // ignore cleanup errors on shutdown
    }
  } finally {
    try {
      if (typeof lock.fd === "number") fs.closeSync(lock.fd);
    } catch {}
  }
  return unlinked;
}

async function probeWorkerHealth(socketPath, timeoutMs = 250) {
  try {
    const res = await ipcRequest(socketPath, {
      method: "GET",
      path: "/v1/health",
      timeoutMs,
    });
    if (res.status === 200 && res.data?.ok === true && Number.isInteger(res.data?.pid)) {
      return res.data;
    }
  } catch {}
  return null;
}

export async function ensureWorkerRunning(cfg, { timeoutMs = 6000 } = {}) {
  const existingHealth = await probeWorkerHealth(cfg.socketPath, 250);
  if (existingHealth) {
    return {
      ok: true,
      alive: true,
      pid: existingHealth.pid,
      startedAt: getRunnerStatus(cfg).startedAt,
      socket_path: cfg.socketPath,
      ready: true,
      reused: true,
      ipc_version: existingHealth.ipc_version || IPC_VERSION,
    };
  }

  const st = getRunnerStatus(cfg);
  let reused = st.alive;
  if (!st.alive) {
    ensureRuntimeDirs(cfg);
    const logFd = fs.openSync(cfg.runnerLogPath, "a", 0o600);
    const child = spawn(process.execPath, [BIN_SCRIPT, "worker"], {
      detached: true,
      stdio: ["ignore", logFd, logFd],
      env: {
        ...process.env,
        GOOGLE_FLOW_WORKER_HOME: cfg.home,
        GOOGLE_FLOW_WORKER_SOCK: cfg.socketPath,
        GOOGLE_FLOW_CDP_HOST: cfg.cdpHost,
        GOOGLE_FLOW_CDP_PORT: String(cfg.cdpPort),
        GOOGLE_FLOW_IDLE_EXIT_MS: String(cfg.idleExitMs),
      },
    });
    child.unref();
    fs.closeSync(logFd);
  }

  const deadline = Date.now() + Math.max(200, timeoutMs);
  while (Date.now() < deadline) {
    const health = await probeWorkerHealth(cfg.socketPath, 200);
    if (health) {
      return {
        ok: true,
        alive: true,
        pid: health.pid,
        startedAt: getRunnerStatus(cfg).startedAt,
        socket_path: cfg.socketPath,
        ready: true,
        reused,
        ipc_version: health.ipc_version || IPC_VERSION,
      };
    }
    await sleep(20);
  }

  const cur = getRunnerStatus(cfg);
  return {
    ok: false,
    alive: cur.alive,
    pid: cur.pid,
    startedAt: cur.startedAt,
    socket_path: cfg.socketPath,
    ready: false,
    reused: false,
    ipc_version: IPC_VERSION,
    error: cur.alive ? "worker_socket_unavailable" : "worker_failed_to_start",
  };
}

function logWorker(cfg, msg) {
  try {
    fs.appendFileSync(cfg.runnerLogPath, `[${new Date().toISOString()}] ${msg}\n`);
  } catch {}
}

function createDefaultDriverOps() {
  return {
    isChromeRunning: (cfg) => isDedicatedChromeRunning(cfg),
    launchChrome: (cfg, opts) => launchDedicatedChrome(cfg, opts),
    withCDP: (cdpBaseUrl, fn) => withPageCDP(cdpBaseUrl, fn),
    ensureProjectReady: (cdp, cfg) => ensureProjectReady(cdp, cfg),
    readLiveCredits: (cdp, cfg) => readLiveCredits(cdp, cfg),
    pollChatState: (cdp, job) => pollChatState(cdp, job),
    downloadChatOutputs: (cdp, cfg, job, tiles) => downloadChatOutputs(cdp, cfg, job, tiles),
    submitJobInNewChat: (cdp, cfg, job, opts) => submitJobInNewChat(cdp, cfg, job, opts),
    exportClip: (cdp, cfg, job) => {
      const req = job.request || {};
      return exportClipWithCDP(cdp, cfg, {
        clipUrl: req.clip_url,
        quality: req.quality || "original",
        outputDir: req.output_dir || cfg.downloadsDir,
        filenamePrefix: `flow_export_${req.source_job_id || job.id}_${req.quality || "original"}`,
      });
    },
    async refreshLiveCredits(cfg) {
      const status = await this.isChromeRunning(cfg);
      if (!status.running) {
        await this.launchChrome(cfg, { focus: false });
      }
      return this.withCDP(cfg.cdpBaseUrl, async (cdp) => {
        await this.ensureProjectReady(cdp, cfg);
        return this.readLiveCredits(cdp, cfg);
      });
    },
  };
}

function enrichExportResult(exported, job) {
  const req = job.request || {};
  let meta = null;
  if (exported?.path && fs.existsSync(exported.path)) {
    try {
      meta = inspectMediaFile(exported.path, exported.preview || null);
    } catch {}
  }
  const outputPath = exported?.path || meta?.path || null;
  const preview = exported?.preview || null;
  const exportEntry = {
    export_job_id: job.id,
    source_job_id: req.source_job_id || null,
    source_kind: req.source_kind || null,
    clip_index: req.clip_index ?? 0,
    clip_url: exported?.clip_url || req.clip_url || null,
    quality: req.quality || exported?.quality || "original",
    selected_option: exported?.selected_option ?? null,
    available_options: Array.isArray(exported?.available_options)
      ? exported.available_options
      : [],
    path: outputPath,
    filename:
      exported?.filename ||
      exported?.suggestedFilename ||
      meta?.filename ||
      (outputPath ? path.basename(outputPath) : null),
    bytes: exported?.bytes ?? meta?.bytes ?? null,
    sha256: exported?.sha256 ?? meta?.sha256 ?? null,
    mime_type: exported?.mime_type ?? meta?.mime_type ?? null,
    width: exported?.width ?? meta?.width ?? preview?.width ?? null,
    height: exported?.height ?? meta?.height ?? preview?.height ?? null,
    codec: exported?.codec ?? meta?.codec ?? preview?.codec ?? null,
    duration_s: exported?.duration_s ?? meta?.duration_s ?? preview?.duration_s ?? null,
    preview_path: exported?.preview_path ?? meta?.preview_path ?? preview?.preview_path ?? null,
    preview,
    completed_at: Date.now(),
    completed_at_iso: new Date().toISOString(),
  };

  const resultObj = {
    job_id: job.id,
    kind: "export",
    state: "done",
    source_job_id: exportEntry.source_job_id,
    source_kind: exportEntry.source_kind,
    clip_index: exportEntry.clip_index,
    clip_url: exportEntry.clip_url,
    quality: exportEntry.quality,
    selected_option: exportEntry.selected_option,
    available_options: exportEntry.available_options,
    output: exportEntry,
    downloads: [exportEntry],
  };

  return { exportEntry, resultObj };
}

export async function runWorkerLoop(cfg, options = {}) {
  const {
    idleExitMs: idleExitOverride = undefined,
    enableIpc = true,
    handleSignals = true,
    abortSignal = null,
    maxBodyBytes = undefined,
    onReady = null,
    driverOps: customDriverOps = null,
  } = options;

  const lock = acquireRunnerLock(cfg);
  if (lock === null) {
    return { alreadyRunning: true };
  }

  const ops = { ...createDefaultDriverOps(), ...(customDriverOps || {}) };
  const store = new JobStore(cfg);
  let lastPollCursor = -1;
  let lastSubmitAt = 0;
  let lastCreditsRefreshAt = 0;
  let idleSince = Date.now();
  let blockedReason = null;
  let uiBusy = false;
  let pendingCreditsRefresh = null;
  let shuttingDown = false;
  let ipc = null;

  let wakeResolve = null;
  const notifyWake = () => {
    if (wakeResolve) {
      const r = wakeResolve;
      wakeResolve = null;
      r();
    }
  };
  const waitInterruptible = (ms) => {
    if (shuttingDown || ms <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (wakeResolve === finish) wakeResolve = null;
        resolve();
      };
      wakeResolve = finish;
      const timer = setTimeout(finish, ms);
    });
  };

  const resolveIdleExitMs = (settings) => {
    if (Number.isInteger(idleExitOverride) && idleExitOverride >= 0) {
      return idleExitOverride;
    }
    return settings.idle_exit_ms;
  };

  const writeReady = (state, extras = {}) => {
    const settings = getEffectiveSettings(cfg);
    const activeRows = store.listByStates(["starting", "sending", "running", "downloading"]);
    const queuedRows = store.listByStates(["queued"]);
    const creditsSnap = readCreditsSnapshot(cfg);
    const exhaust = creditsExhaustionSummary(creditsSnap);
    writeReadySnapshot(cfg, {
      pid: process.pid,
      version: WORKER_VERSION,
      ipc_version: IPC_VERSION,
      socket_path: cfg.socketPath,
      state,
      max_running: settings.max_running,
      active_count: activeRows.length,
      queued_count: queuedRows.length,
      active_jobs: activeRows.map((j) => ({
        id: j.id,
        kind: j.kind,
        state: j.state,
        progress: j.progress_text,
        chat_url: j.chat_url,
      })),
      blocked_reason: blockedReason,
      credits: creditsSnap?.credits ?? null,
      credits_reset_text: creditsSnap?.reset_text ?? null,
      credits_fetched_at: creditsSnap?.fetched_at ?? null,
      plan_tier: creditsSnap?.plan_tier ?? null,
      ...exhaust,
      updated_at: Date.now(),
      ...extras,
    });
  };

  const stop = () => {
    shuttingDown = true;
    notifyWake();
  };

  const onSignal = (sig) => {
    logWorker(cfg, `Received ${sig}; shutting down cleanly`);
    stop();
  };
  const onAbort = () => stop();

  if (handleSignals) {
    process.on("SIGTERM", onSignal);
    process.on("SIGINT", onSignal);
  }
  if (abortSignal) {
    if (abortSignal.aborted) {
      shuttingDown = true;
    } else {
      abortSignal.addEventListener("abort", onAbort, { once: true });
    }
  }

  try {
    const recovered = store.recoverInterrupted();
    if (recovered > 0) {
      logWorker(cfg, `Recovered ${recovered} interrupted jobs`);
    }

    if (enableIpc) {
      ipc = createIpcServer({
        cfg,
        store,
        maxBodyBytes,
        runtime: {
          isUiBusy: () => uiBusy,
          isCreditsRefreshInFlight: () => Boolean(pendingCreditsRefresh),
          getBlockedReason: () => blockedReason,
          touchActivity: () => {
            idleSince = Date.now();
          },
        },
        onWake: notifyWake,
        onJobChanged: (jobId) => {
          idleSince = Date.now();
          ipc?.notifyWaiters(jobId);
        },
        requestLiveCredits: () => {
          if (shuttingDown) {
            return Promise.reject(new Error("Worker is shutting down"));
          }
          if (uiBusy || pendingCreditsRefresh || store.summary().active > 0) {
            const err = new Error("Worker is busy with active or queued jobs");
            err.code = "busy";
            return Promise.reject(err);
          }
          return new Promise((resolve, reject) => {
            pendingCreditsRefresh = { resolve, reject };
            idleSince = Date.now();
            notifyWake();
          });
        },
      });
      await ipc.start();
    }

    writeReady("idle");
    if (typeof onReady === "function") {
      onReady({ socketPath: cfg.socketPath, ipc, stop });
    }

    while (!shuttingDown) {
      const settings = getEffectiveSettings(cfg);
      const runningRows = store.listByStates(["running", "downloading"]);
      const queuedRows = store.listByStates(["queued"]);

      // Serialized live credits refresh ONLY when completely idle
      if (pendingCreditsRefresh && runningRows.length === 0 && queuedRows.length === 0) {
        const req = pendingCreditsRefresh;
        pendingCreditsRefresh = null;
        uiBusy = true;
        idleSince = Date.now();
        writeReady("busy");
        try {
          const fresh = await ops.refreshLiveCredits(cfg);
          blockedReason = null;
          lastCreditsRefreshAt = Date.now();
          const snap =
            fresh && (fresh.credits !== null || fresh.reset_text || fresh.plan_tier)
              ? recordCredits(cfg, fresh, "live")
              : readCreditsSnapshot(cfg);
          req.resolve({ snapshot: snap, refreshed: true });
        } catch (err) {
          if (err?.authState) {
            blockedReason = err.message;
            ipc?.notifyWaiters("*");
          }
          req.reject(err);
        } finally {
          uiBusy = false;
          idleSince = Date.now();
          writeReady(blockedReason ? "blocked" : "idle");
        }
        continue;
      }

      if (runningRows.length === 0 && queuedRows.length === 0) {
        writeReady(blockedReason ? "blocked" : "idle");
        const effectiveIdleExitMs = resolveIdleExitMs(settings);
        const activeHttp = ipc ? ipc.getStats().activeRequests : 0;
        if (
          effectiveIdleExitMs > 0 &&
          activeHttp === 0 &&
          !pendingCreditsRefresh &&
          Date.now() - idleSince >= effectiveIdleExitMs
        ) {
          logWorker(cfg, "Worker idle timeout reached; exiting cleanly");
          break;
        }
        const waitMs =
          effectiveIdleExitMs > 0
            ? Math.max(25, Math.min(1000, effectiveIdleExitMs - (Date.now() - idleSince)))
            : 1000;
        await waitInterruptible(waitMs);
        continue;
      }

      // If a live credits refresh raced in right as a job arrived, fail it cleanly with busy
      if (pendingCreditsRefresh) {
        const req = pendingCreditsRefresh;
        pendingCreditsRefresh = null;
        const busyErr = new Error("Worker became busy with queued jobs");
        busyErr.code = "busy";
        req.reject(busyErr);
      }

      idleSince = Date.now();
      uiBusy = true;
      writeReady("busy");

      try {
        const chromeStatus = await ops.isChromeRunning(cfg);
        if (!chromeStatus.running) {
          await ops.launchChrome(cfg, { focus: false });
        }

        await ops.withCDP(cfg.cdpBaseUrl, async (cdp) => {
          await ops.ensureProjectReady(cdp, cfg);
          blockedReason = null;

          const hasGenerationWork =
            store.listByStates(["running"]).length > 0 ||
            store.listByStates(["queued"]).some((j) => j.kind !== "export");

          // 1. Refresh credits snapshot periodically (60s when active) or if missing
          const cachedCreds = readCreditsSnapshot(cfg);
          const needCreditsRefresh =
            hasGenerationWork &&
            (!cachedCreds ||
              cachedCreds.credits === null ||
              Date.now() - lastCreditsRefreshAt >= 60_000);
          let liveCreds = cachedCreds;
          if (needCreditsRefresh) {
            const fresh = await ops.readLiveCredits(cdp, cfg);
            lastCreditsRefreshAt = Date.now();
            if (fresh && fresh.credits !== null) {
              liveCreds = recordCredits(cfg, fresh, "worker");
            }
          }

          // 2. Immediate fail-fast drain of any unaffordable queued jobs!
          if (liveCreds && liveCreds.credits !== null) {
            const drained = store.failUnaffordableQueuedJobs(
              liveCreds.credits,
              liveCreds.reset_text
            );
            for (const d of drained) {
              logWorker(cfg, `Fast-failed queued job ${d.id}: ${d.error}`);
              ipc?.notifyWaiters(d.id);
            }
          }

          // 3. Round-robin poll all currently running jobs (fair cursor, no starvation!)
          const activeNow = store.listByStates(["running"]);
          if (activeNow.length === 0) {
            lastPollCursor = -1;
          } else {
            for (let step = 0; step < activeNow.length; step++) {
              if (shuttingDown) break;
              const idx = (lastPollCursor + 1 + step) % activeNow.length;
              const job = store.getJob(activeNow[idx].id);
              if (!job || job.state !== "running") continue;
              lastPollCursor = idx;

              if (job.cancel_requested) {
                store.updateJob(job.id, { state: "canceled", error: "canceled_by_user" });
                ipc?.notifyWaiters(job.id);
                logWorker(cfg, `Canceled running job ${job.id}`);
                continue;
              }

              if (!job.chat_url) {
                store.updateJob(job.id, {
                  state: "unconfirmed",
                  error: "missing_chat_url_check_flow",
                });
                ipc?.notifyWaiters(job.id);
                continue;
              }

              const poll = await ops.pollChatState(cdp, job);
              if (poll.status === "credits_exhausted") {
                const fresh = await ops.readLiveCredits(cdp, cfg);
                lastCreditsRefreshAt = Date.now();
                store.updateJobIfNotTerminal(job.id, { state: "error", error: poll.error });
                ipc?.notifyWaiters(job.id);
                if (fresh && fresh.credits !== null) {
                  const drained = store.failUnaffordableQueuedJobs(fresh.credits, fresh.reset_text);
                  for (const d of drained) ipc?.notifyWaiters(d.id);
                }
                logWorker(cfg, `Job ${job.id} hit credits_exhausted: ${poll.error}`);
                continue;
              }

              if (poll.status === "failed") {
                store.updateJobIfNotTerminal(job.id, { state: "error", error: poll.error });
                ipc?.notifyWaiters(job.id);
                logWorker(cfg, `Job ${job.id} failed: ${poll.error}`);
                continue;
              }

              if (poll.status === "ready_to_download") {
                const { updated: enteredDl } = store.updateJobIfNotTerminal(job.id, {
                  state: "downloading",
                  progress_text: "downloading",
                  last_activity_at: Date.now(),
                });
                if (!enteredDl) continue;
                writeReady("busy");
                ipc?.notifyWaiters(job.id);
                try {
                  const { downloads, clipUrls } = await ops.downloadChatOutputs(
                    cdp,
                    cfg,
                    job,
                    poll.tiles
                  );
                  const fresh = await ops.readLiveCredits(cdp, cfg);
                  lastCreditsRefreshAt = Date.now();
                  const latestBeforeDone = store.getJob(job.id);
                  if (!latestBeforeDone || TERMINAL_STATES.has(latestBeforeDone.state)) {
                    logWorker(
                      cfg,
                      `Skipping download completion write for terminal job ${job.id} (state=${latestBeforeDone?.state})`
                    );
                    continue;
                  }
                  const outputPaths = downloads.map((d) => d.path);
                  const firstPreview =
                    downloads.find((d) => d.preview?.preview_path)?.preview?.preview_path ||
                    outputPaths[0] ||
                    null;

                  const resultObj = {
                    job_id: job.id,
                    kind: job.kind,
                    state: "done",
                    chat_url: job.chat_url,
                    model: job.model,
                    aspect_ratio: job.aspect_ratio,
                    resolution: job.resolution,
                    duration_s: job.duration_s,
                    count: downloads.length,
                    estimated_credits: job.estimated_credits,
                    credits_after: fresh?.credits ?? null,
                    reset_text: fresh?.reset_text ?? null,
                    downloads,
                  };
                  const { updated } = store.updateJobIfNotTerminal(job.id, {
                    state: "done",
                    credits_after: fresh?.credits ?? null,
                    clip_urls_json: JSON.stringify(clipUrls),
                    output_paths_json: JSON.stringify(outputPaths),
                    preview_path: firstPreview,
                    result_json: JSON.stringify(resultObj),
                    progress_text: "100%",
                    last_activity_at: Date.now(),
                  });
                  if (updated) {
                    ipc?.notifyWaiters(job.id);
                    logWorker(
                      cfg,
                      `Job ${job.id} done (${downloads.length} files, credits_after=${fresh?.credits})`
                    );
                  }
                  if (fresh && fresh.credits !== null) {
                    const drained = store.failUnaffordableQueuedJobs(fresh.credits, fresh.reset_text);
                    for (const d of drained) ipc?.notifyWaiters(d.id);
                  }
                } catch (dlErr) {
                  const { updated } = store.updateJobIfNotTerminal(job.id, {
                    state: "error",
                    error: `download_failed: ${dlErr.message}`,
                  });
                  if (updated) {
                    ipc?.notifyWaiters(job.id);
                    logWorker(cfg, `Job ${job.id} download error: ${dlErr.message}`);
                  }
                }
                continue;
              }

              // Still running — update activity & check stall timeout
              const changed = poll.progressText !== job.progress_text;
              const now = Date.now();
              if (changed) {
                store.updateJobIfNotTerminal(job.id, {
                  progress_text: poll.progressText,
                  last_activity_at: now,
                });
              } else {
                const timeoutMs = (job.request?.timeout_s || 300) * 1000;
                const idleFor = now - (job.last_activity_at || job.updated_at || now);
                if (idleFor > timeoutMs) {
                  const { updated } = store.updateJobIfNotTerminal(job.id, {
                    state: "error",
                    error: `stalled_timeout: no progress for ${Math.round(idleFor / 1000)}s`,
                  });
                  if (updated) {
                    ipc?.notifyWaiters(job.id);
                    logWorker(cfg, `Job ${job.id} stalled_timeout`);
                  }
                }
              }
            }
          }

          // 4a. Execute at most one queued `export` job serially inside the CDP session
          if (!shuttingDown) {
            const queuedExports = store
              .listByStates(["queued"])
              .filter((j) => j.kind === "export");
            if (queuedExports.length > 0) {
              const expJob = store.getJob(queuedExports[0].id);
              if (expJob && expJob.state === "queued") {
                if (expJob.cancel_requested) {
                  store.updateJobIfNotTerminal(expJob.id, {
                    state: "canceled",
                    error: "canceled_before_send",
                  });
                  ipc?.notifyWaiters(expJob.id);
                } else {
                  const { updated: enteredExp } = store.updateJobIfNotTerminal(expJob.id, {
                    state: "downloading",
                    progress_text: "exporting",
                    last_activity_at: Date.now(),
                  });
                  if (enteredExp) {
                    writeReady("busy");
                    ipc?.notifyWaiters(expJob.id);
                    try {
                      const exported = await ops.exportClip(cdp, cfg, expJob);
                      const latestBeforeDone = store.getJob(expJob.id);
                      if (!latestBeforeDone || TERMINAL_STATES.has(latestBeforeDone.state)) {
                        logWorker(
                          cfg,
                          `Skipping export completion write for terminal job ${expJob.id} (state=${latestBeforeDone?.state})`
                        );
                      } else {
                        const { exportEntry, resultObj } = enrichExportResult(exported, expJob);
                        const req = expJob.request || {};
                        const previewPath =
                          exportEntry.preview_path ||
                          (req.source_kind === "image" ? exportEntry.path : null);
                        const { updated } = store.updateJobIfNotTerminal(expJob.id, {
                          state: "done",
                          clip_urls_json: JSON.stringify(
                            exportEntry.clip_url ? [exportEntry.clip_url] : []
                          ),
                          output_paths_json: JSON.stringify(
                            exportEntry.path ? [exportEntry.path] : []
                          ),
                          preview_path: previewPath,
                          result_json: JSON.stringify(resultObj),
                          progress_text: "100%",
                          last_activity_at: Date.now(),
                        });
                        if (updated) {
                          if (req.source_job_id) {
                            store.appendSourceJobExport(req.source_job_id, exportEntry);
                            ipc?.notifyWaiters(req.source_job_id);
                          }
                          ipc?.notifyWaiters(expJob.id);
                          logWorker(
                            cfg,
                            `Export job ${expJob.id} done (${exportEntry.quality} -> ${exportEntry.path})`
                          );
                        }
                      }
                    } catch (expErr) {
                      if (expErr?.authState) {
                        blockedReason = expErr.message;
                        store.updateJobIfNotTerminal(expJob.id, {
                          state: "queued",
                          progress_text: null,
                        });
                        ipc?.notifyWaiters("*");
                        logWorker(
                          cfg,
                          `Blocked on auth while exporting ${expJob.id}: ${expErr.message}`
                        );
                      } else if (
                        expErr?.code === "unsupported_export" ||
                        /not found in menu/i.test(String(expErr?.message || ""))
                      ) {
                        const { updated } = store.updateJobIfNotTerminal(expJob.id, {
                          state: "error",
                          error: `unsupported_export: ${expErr.message}`,
                        });
                        if (updated) {
                          ipc?.notifyWaiters(expJob.id);
                          logWorker(cfg, `Export job ${expJob.id} unsupported: ${expErr.message}`);
                        }
                      } else {
                        const { updated } = store.updateJobIfNotTerminal(expJob.id, {
                          state: "error",
                          error: `export_failed: ${expErr.message}`,
                        });
                        if (updated) {
                          ipc?.notifyWaiters(expJob.id);
                          logWorker(cfg, `Export job ${expJob.id} error: ${expErr.message}`);
                        }
                      }
                    }
                  }
                }
              }
            }
          }

          // 4b. Dispatch queued generation jobs up to max_running with conservative cooldown pacing
          if (!shuttingDown) {
            const stillRunning = store.listByStates(["running", "downloading"]).length;
            const remainingSlots = settings.max_running - stillRunning;
            const nextQueued = store
              .listByStates(["queued"])
              .filter((j) => j.kind !== "export");

            if (remainingSlots > 0 && nextQueued.length > 0) {
              const job = nextQueued[0];
              const elapsed = Date.now() - lastSubmitAt;
              if (lastSubmitAt > 0 && elapsed < settings.cooldown_ms) {
                await waitInterruptible(
                  settings.cooldown_ms - elapsed + Math.floor(Math.random() * 600)
                );
              }
              if (shuttingDown) return;

              const freshJob = store.getJob(job.id);
              if (freshJob && freshJob.state === "queued") {
                const latestCreds = readCreditsSnapshot(cfg);
                const aff = checkCreditAffordability(freshJob.estimated_credits ?? 0, latestCreds, {
                  maxAgeMs: 180_000,
                });
                if (!aff.affordable) {
                  store.updateJobIfNotTerminal(freshJob.id, { state: "error", error: aff.reason });
                  ipc?.notifyWaiters(freshJob.id);
                  const drained = store.failUnaffordableQueuedJobs(
                    aff.credits,
                    latestCreds?.reset_text
                  );
                  for (const d of drained) ipc?.notifyWaiters(d.id);
                  logWorker(cfg, `Pre-dispatch fail-fast ${freshJob.id}: ${aff.reason}`);
                } else {
                  const { updated: enteredStart } = store.updateJobIfNotTerminal(freshJob.id, {
                    state: "starting",
                    last_activity_at: Date.now(),
                  });
                  if (enteredStart) {
                    writeReady("busy");
                    let pressed = false;
                    try {
                      const submitted = await ops.submitJobInNewChat(cdp, cfg, freshJob, {
                        availableCredits: latestCreds?.credits ?? null,
                        resetText: latestCreds?.reset_text ?? null,
                        onBeforePress: async (conf) => {
                          pressed = true;
                          store.updateJobIfNotTerminal(freshJob.id, {
                            state: "sending",
                            estimated_credits: conf.estimatedCredits ?? freshJob.estimated_credits,
                            last_activity_at: Date.now(),
                          });
                        },
                      });
                      lastSubmitAt = Date.now();
                      const { updated } = store.updateJobIfNotTerminal(freshJob.id, {
                        state: "running",
                        chat_url: submitted.chatUrl,
                        estimated_credits: submitted.estimatedCredits,
                        progress_text: "0%",
                        last_activity_at: Date.now(),
                      });
                      if (updated) {
                        ipc?.notifyWaiters(freshJob.id);
                        logWorker(
                          cfg,
                          `Dispatched job ${freshJob.id} (${freshJob.kind}) -> ${submitted.chatUrl} (est=${submitted.estimatedCredits} credits)`
                        );
                      }
                    } catch (err) {
                      if (err.code === "credits_exhausted") {
                        const fresh = await ops.readLiveCredits(cdp, cfg).catch(() => ({}));
                        lastCreditsRefreshAt = Date.now();
                        store.updateJobIfNotTerminal(freshJob.id, {
                          state: "error",
                          error: err.message,
                        });
                        ipc?.notifyWaiters(freshJob.id);
                        if (fresh && fresh.credits !== null && fresh.credits !== undefined) {
                          const drained = store.failUnaffordableQueuedJobs(
                            fresh.credits,
                            fresh.reset_text
                          );
                          for (const d of drained) ipc?.notifyWaiters(d.id);
                        } else if ((freshJob.estimated_credits ?? 0) > 0) {
                          const drained = store.failUnaffordableQueuedJobs(
                            0,
                            latestCreds?.reset_text
                          );
                          for (const d of drained) ipc?.notifyWaiters(d.id);
                        }
                        logWorker(cfg, `Submit credits_exhausted ${freshJob.id}: ${err.message}`);
                      } else if (err.code === "credit_cap_exceeded") {
                        store.updateJobIfNotTerminal(freshJob.id, {
                          state: "error",
                          error: err.message,
                        });
                        ipc?.notifyWaiters(freshJob.id);
                        logWorker(cfg, `Submit credit_cap_exceeded ${freshJob.id}: ${err.message}`);
                      } else if (err.authState) {
                        blockedReason = err.message;
                        store.updateJobIfNotTerminal(freshJob.id, { state: "queued" });
                        ipc?.notifyWaiters("*");
                        logWorker(
                          cfg,
                          `Blocked on auth while dispatching ${freshJob.id}: ${err.message}`
                        );
                      } else if (pressed || err.pressed) {
                        store.updateJobIfNotTerminal(freshJob.id, {
                          state: "unconfirmed",
                          error: err.message,
                        });
                        ipc?.notifyWaiters(freshJob.id);
                        logWorker(cfg, `Job ${freshJob.id} unconfirmed after press: ${err.message}`);
                      } else {
                        store.updateJobIfNotTerminal(freshJob.id, {
                          state: "error",
                          error: err.message,
                        });
                        ipc?.notifyWaiters(freshJob.id);
                        logWorker(cfg, `Job ${freshJob.id} launch error: ${err.message}`);
                      }
                    }
                  }
                }
              }
            }
          }
        });
      } catch (err) {
        if (err?.authState) {
          blockedReason = err.message;
          ipc?.notifyWaiters("*");
        }
        logWorker(cfg, `Tick error: ${err.message}`);
      } finally {
        uiBusy = false;
      }

      if (shuttingDown) break;
      const activeCount = store.listByStates(["running", "downloading"]).length;
      const remainingQueued = store.listByStates(["queued"]);
      writeReady(
        blockedReason ? "blocked" : activeCount > 0 || remainingQueued.length > 0 ? "busy" : "idle"
      );

      // Avoid artificial multi-second stall when more queued exports are ready right away
      if (
        !blockedReason &&
        activeCount === 0 &&
        remainingQueued.some((j) => j.kind === "export")
      ) {
        await waitInterruptible(25);
      } else {
        await waitInterruptible(pollIntervalMs(activeCount));
      }
    }
  } finally {
    if (handleSignals) {
      process.removeListener("SIGTERM", onSignal);
      process.removeListener("SIGINT", onSignal);
    }
    if (abortSignal) {
      abortSignal.removeEventListener("abort", onAbort);
    }
    if (pendingCreditsRefresh) {
      const req = pendingCreditsRefresh;
      pendingCreditsRefresh = null;
      req.reject(new Error("Worker is shutting down"));
    }
    if (ipc) {
      try {
        await ipc.close();
      } catch {}
    }
    try {
      store.close();
    } catch {}
    releaseRunnerLock(cfg, lock);
  }
  return { exited: true };
}

function validateAndNormalizeRequest(cfg, kind, opts) {
  const settings = getEffectiveSettings(cfg);
  const maxCredits = opts.max_credits ?? settings.max_credits;
  const count = opts.count ?? 1;
  if (![1, 2, 3, 4].includes(count)) {
    throw new Error(`Invalid count: ${count} (expected 1..4)`);
  }

  if (kind === "image") {
    if (!opts.prompt || !String(opts.prompt).trim()) throw new Error("prompt is required");
    const resolution = opts.resolution || "2K";
    if (!["1K", "2K"].includes(resolution)) {
      throw new Error(`Invalid image resolution: ${resolution} (expected 1K or 2K)`);
    }
    const model = opts.model || "nano-banana-3";
    const req = {
      kind: "image",
      prompt: String(opts.prompt).trim(),
      attachments: Array.isArray(opts.attachments) ? opts.attachments.map((p) => path.resolve(p)) : [],
      model,
      aspect_ratio: opts.aspect_ratio || "9:16",
      resolution,
      thinking: opts.thinking || "medium",
      count,
      download_quality: opts.download_quality || "original",
      output_dir: opts.output_dir ? path.resolve(opts.output_dir) : cfg.downloadsDir,
      max_credits: maxCredits,
      timeout_s: opts.timeout_s || 180,
      accept_upload_terms: opts.accept_upload_terms !== false,
    };
    const est = estimateMinimumCredits(req);
    return { req, modelLabel: resolveImageModelLabel(model), estimatedCredits: est };
  }

  if (kind === "animate") {
    if (!opts.start_frame) throw new Error("start_frame is required");
    const startFrame = validateLocalImageFile(opts.start_frame, "start_frame", {
      requireAbsolute: false,
    });
    const endFrame = opts.end_frame
      ? validateLocalImageFile(opts.end_frame, "end_frame", { requireAbsolute: false })
      : null;

    const aspectRatio = opts.aspect_ratio || "9:16";
    if (!["16:9", "9:16"].includes(aspectRatio)) {
      throw new Error(`Invalid aspect_ratio: ${aspectRatio} (expected 16:9 or 9:16)`);
    }
    const resolution = opts.resolution || "720p";
    if (!["360p", "720p"].includes(resolution)) {
      throw new Error(`Invalid resolution: ${resolution} (expected 360p or 720p)`);
    }
    const duration = opts.duration ?? 8;
    durationToSliderIndex(duration);
    const model = opts.model || "omni";

    const req = {
      kind: "animate",
      start_frame: startFrame,
      end_frame: endFrame,
      prompt: String(
        opts.prompt || "Smooth natural cinematic motion transitioning cleanly between frames."
      ).trim(),
      model,
      aspect_ratio: aspectRatio,
      resolution,
      duration,
      count,
      download_quality: opts.download_quality || "original",
      output_dir: opts.output_dir ? path.resolve(opts.output_dir) : cfg.downloadsDir,
      max_credits: maxCredits,
      timeout_s: opts.timeout_s || 300,
      accept_upload_terms: opts.accept_upload_terms !== false,
    };
    const est = estimateMinimumCredits(req);
    return { req, modelLabel: resolveModelLabel(model), estimatedCredits: est };
  }

  // video
  if (!opts.prompt || !String(opts.prompt).trim()) throw new Error("prompt is required");
  const aspectRatio = opts.aspect_ratio || "9:16";
  if (!["16:9", "9:16"].includes(aspectRatio)) {
    throw new Error(`Invalid aspect_ratio: ${aspectRatio} (expected 16:9 or 9:16)`);
  }
  const resolution = opts.resolution || "720p";
  if (!["360p", "720p"].includes(resolution)) {
    throw new Error(`Invalid resolution: ${resolution} (expected 360p or 720p)`);
  }
  const duration = opts.duration ?? 8;
  durationToSliderIndex(duration);
  const model = opts.model || "omni";

  const attachments = Array.isArray(opts.attachments) ? opts.attachments.map((p) => path.resolve(p)) : [];
  for (const a of attachments) {
    if (!fs.existsSync(a)) throw new Error(`Attachment not found: ${a}`);
  }

  const req = {
    kind: "video",
    prompt: String(opts.prompt).trim(),
    attachments,
    model,
    aspect_ratio: aspectRatio,
    resolution,
    duration,
    count,
    download_quality: opts.download_quality || "original",
    output_dir: opts.output_dir ? path.resolve(opts.output_dir) : cfg.downloadsDir,
    max_credits: maxCredits,
    timeout_s: opts.timeout_s || 300,
    accept_upload_terms: opts.accept_upload_terms !== false,
  };
  const est = estimateMinimumCredits(req);
  return { req, modelLabel: resolveModelLabel(model), estimatedCredits: est };
}

function formatJobResponse(cfg, job, store = null) {
  const runnerSnap = readReadySnapshot(cfg);
  const creditsSnap = readCreditsSnapshot(cfg);
  const settings = getEffectiveSettings(cfg);
  const pos = store && job.state === "queued" ? store.queuePosition(job.id) : null;
  const base = {
    job_id: job.id,
    kind: job.kind,
    state: job.state,
    model: job.model,
    aspect_ratio: job.aspect_ratio,
    resolution: job.resolution,
    duration_s: job.duration_s,
    request_id: job.request_id,
    chat_url: job.chat_url,
    queue_position: pos,
    max_running: settings.max_running,
    progress: job.progress_text,
    estimated_credits: job.estimated_credits,
    credits_remaining: job.credits_after ?? creditsSnap?.credits ?? null,
    credits_reset_text: creditsSnap?.reset_text ?? null,
    cancel_requested: job.cancel_requested,
    error: job.error,
    client_action: recommendedClientAction(job, runnerSnap),
  };
  if (!TERMINAL_STATES.has(job.state)) {
    base.watch_command = `google-flow-mcp watch ${job.id}`;
  }
  if (job.state === "done" && job.result) {
    return { ...base, ...job.result, client_action: base.client_action };
  }
  if (job.output_paths?.length) {
    base.output_paths = job.output_paths;
    base.clip_urls = job.clip_urls;
    base.preview_path = job.preview_path;
  }
  return base;
}

export async function submitOrRunJob(cfg, kind, opts) {
  const { req, modelLabel, estimatedCredits } = validateAndNormalizeRequest(cfg, kind, opts);

  if (estimatedCredits > req.max_credits) {
    throw new Error(
      `credit_cap_exceeded: estimated ${estimatedCredits} Flow credits (> max_credits=${req.max_credits})`
    );
  }

  // Instant enqueue-time fail-fast against fresh credits.json snapshot!
  const cachedCreds = readCreditsSnapshot(cfg);
  const aff = checkCreditAffordability(estimatedCredits, cachedCreds, { maxAgeMs: 180_000 });
  if (!aff.affordable) {
    const store = new JobStore(cfg);
    const failedJob = store.createJob({
      kind,
      model: modelLabel,
      resolution: req.resolution,
      durationS: req.duration ?? null,
      aspectRatio: req.aspect_ratio,
      prompt: req.prompt,
      attachments:
        req.attachments ||
        (req.start_frame ? [req.start_frame, ...(req.end_frame ? [req.end_frame] : [])] : []),
      request: req,
      requestId: opts.request_id || null,
      estimatedCredits,
      initialState: "error",
      initialError: aff.reason,
    });
    store.close();
    const err = new Error(aff.reason);
    err.job_id = failedJob.id;
    err.code = "credits_exhausted";
    throw err;
  }

  const store = new JobStore(cfg);
  let job;
  try {
    job = store.createJob({
      kind,
      model: modelLabel,
      resolution: req.resolution,
      durationS: req.duration ?? null,
      aspectRatio: req.aspect_ratio,
      prompt: req.prompt,
      attachments:
        req.attachments ||
        (req.start_frame ? [req.start_frame, ...(req.end_frame ? [req.end_frame] : [])] : []),
      request: req,
      requestId: opts.request_id || null,
      estimatedCredits,
    });
  } finally {
    store.close();
  }

  await ensureWorkerRunning(cfg);

  const wait = opts.wait !== false;
  if (!wait) {
    const s = new JobStore(cfg);
    const fresh = s.getJob(job.id);
    const out = formatJobResponse(cfg, fresh, s);
    s.close();
    return out;
  }

  // Blocking wait mode (default for backwards compatibility)
  const totalDeadline = Date.now() + (req.timeout_s + 180) * 1000;
  while (Date.now() < totalDeadline) {
    const s = new JobStore(cfg);
    const cur = s.getJob(job.id);
    const formatted = cur ? formatJobResponse(cfg, cur, s) : null;
    s.close();

    if (!cur) throw new Error(`Job disappeared: ${job.id}`);
    if (cur.state === "done") return formatted;
    if (cur.state === "error" || cur.state === "canceled" || cur.state === "unconfirmed") {
      const err = new Error(cur.error || `Job ended in state: ${cur.state}`);
      err.job = formatted;
      throw err;
    }

    const ready = readReadySnapshot(cfg);
    if (ready?.blocked_reason) {
      throw new Error(`worker_blocked: ${ready.blocked_reason}`);
    }
    await sleep(1000);
  }
  throw new Error(`Timed out waiting for job ${job.id}`);
}

export async function getStatus(cfg, jobId = null) {
  const store = new JobStore(cfg);
  try {
    if (jobId) {
      const job = store.getJob(jobId);
      if (!job) throw new Error(`Job not found: ${jobId}`);
      return formatJobResponse(cfg, job, store);
    }
    const runner = getRunnerStatus(cfg);
    const ready = readReadySnapshot(cfg);
    const creditsSnap = readCreditsSnapshot(cfg);
    const settings = getEffectiveSettings(cfg);
    const summary = store.summary();
    const active = store.listByStates(["queued", "starting", "sending", "running", "downloading"]);
    const exhaust = creditsExhaustionSummary(creditsSnap);
    return {
      worker_alive: runner.alive,
      worker_pid: runner.pid,
      worker_state: runner.alive ? ready?.state || "running" : "idle",
      socket_path: cfg.socketPath,
      blocked_reason: runner.alive ? ready?.blocked_reason || null : null,
      max_running: settings.max_running,
      max_credits: settings.max_credits,
      cooldown_ms: settings.cooldown_ms,
      idle_exit_ms: settings.idle_exit_ms,
      credits: creditsSnap?.credits ?? null,
      credits_reset_text: creditsSnap?.reset_text ?? null,
      credits_fetched_at_iso: creditsSnap?.fetched_at_iso ?? null,
      plan_tier: creditsSnap?.plan_tier ?? null,
      ...exhaust,
      queue: summary,
      active_jobs: active.map((j) => formatJobResponse(cfg, j, store)),
    };
  } finally {
    store.close();
  }
}

export async function getResultById(cfg, jobId, { waitSeconds = 15 } = {}) {
  const clamped = Math.min(Math.max(Number(waitSeconds) || 0, 0), 45);
  const deadline = Date.now() + clamped * 1000;
  while (true) {
    const store = new JobStore(cfg);
    const job = store.getJob(jobId);
    if (!job) {
      store.close();
      throw new Error(`Job not found: ${jobId}`);
    }
    const formatted = formatJobResponse(cfg, job, store);
    store.close();

    if (TERMINAL_STATES.has(job.state)) return formatted;
    const ready = readReadySnapshot(cfg);
    if (ready?.blocked_reason && Date.now() >= deadline - clamped * 1000 + 2000) {
      return { ...formatted, worker_blocked: true, blocked_reason: ready.blocked_reason };
    }
    if (Date.now() >= deadline) return formatted;
    await sleep(800);
  }
}

export async function watchJobs(cfg, jobIds, { waitAll = false, timeoutS = 600 } = {}) {
  if (!Array.isArray(jobIds) || jobIds.length === 0) {
    throw new Error("watch requires at least one job_id");
  }
  const deadline = Date.now() + timeoutS * 1000;
  while (Date.now() < deadline) {
    const store = new JobStore(cfg);
    const jobs = jobIds.map((id) => {
      const j = store.getJob(id);
      if (!j) throw new Error(`Job not found: ${id}`);
      return formatJobResponse(cfg, j, store);
    });
    store.close();

    const ready = readReadySnapshot(cfg);
    const doneOrTerm = jobs.filter((j) => TERMINAL_STATES.has(j.state));
    const remaining = jobs.filter((j) => !TERMINAL_STATES.has(j.state));

    if (ready?.blocked_reason) {
      return {
        event: "worker_blocked",
        blocked_reason: ready.blocked_reason,
        jobs,
        remaining_active_ids: remaining.map((j) => j.job_id),
      };
    }

    if ((waitAll && remaining.length === 0) || (!waitAll && doneOrTerm.length > 0)) {
      const out = {
        event: remaining.length === 0 ? "all_completed" : "job_completed",
        completed: doneOrTerm,
        remaining_active_ids: remaining.map((j) => j.job_id),
      };
      if (remaining.length > 0) {
        out.watch_remaining_command = `google-flow-mcp watch ${remaining.map((j) => j.job_id).join(" ")}`;
      }
      return out;
    }

    await sleep(1000);
  }
  return { event: "watch_timeout", job_ids: jobIds };
}

export function cancelJob(cfg, jobId, { force = false } = {}) {
  const store = new JobStore(cfg);
  try {
    const updated = store.requestCancel(jobId, { force });
    return formatJobResponse(cfg, updated, store);
  } finally {
    store.close();
  }
}

export function configureSettings(cfg, patch = {}) {
  const next = {};
  if (patch.max_running !== undefined && patch.max_running !== null) {
    const n = Number.parseInt(String(patch.max_running), 10);
    if (!Number.isInteger(n) || n < 1 || n > 5) {
      throw new Error("max_running must be an integer between 1 and 5");
    }
    next.max_running = n;
  }
  if (patch.max_credits !== undefined && patch.max_credits !== null) {
    const n = Number.parseInt(String(patch.max_credits), 10);
    if (!Number.isInteger(n) || n < 0 || n > 10000) {
      throw new Error("max_credits must be an integer between 0 and 10000");
    }
    next.max_credits = n;
  }
  if (patch.cooldown_ms !== undefined && patch.cooldown_ms !== null) {
    const n = Number.parseInt(String(patch.cooldown_ms), 10);
    if (!Number.isInteger(n) || n < 0 || n > 60000) {
      throw new Error("cooldown_ms must be an integer between 0 and 60000");
    }
    next.cooldown_ms = n;
  }
  if (patch.idle_exit_ms !== undefined && patch.idle_exit_ms !== null) {
    const n = Number.parseInt(String(patch.idle_exit_ms), 10);
    if (!Number.isInteger(n) || n < 0 || n > 86_400_000) {
      throw new Error("idle_exit_ms must be an integer between 0 and 86400000");
    }
    next.idle_exit_ms = n;
  }
  if (Object.keys(next).length > 0) {
    writeSettings(cfg, next);
  }
  return getEffectiveSettings(cfg);
}
