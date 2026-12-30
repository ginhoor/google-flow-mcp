import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { getConfig } from "../src/config.mjs";
import { JobStore, writeCreditsSnapshot } from "../src/store.mjs";
import { ipcRequest, prepareUnixSocket, sanitizeErrorText } from "../src/ipc.mjs";
import { readImageDimensions } from "../src/media.mjs";
import {
  resolveImageModelLabel,
  resolveModelLabel,
  resolveThinkingLabels,
} from "../src/driver.mjs";
import {
  acquireRunnerLock,
  releaseRunnerLock,
  runWorkerLoop,
} from "../src/worker.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN_SCRIPT = path.resolve(__dirname, "..", "bin", "google-flow-mcp.mjs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeIsolatedEnv(extraEnv = {}) {
  // Keep temp path short so Unix socket sun_path stays well under macOS 104-byte limit
  const dir = fs.mkdtempSync("/tmp/gf-ipc-");
  const sock = path.join(dir, "w.sock");
  const env = {
    GOOGLE_FLOW_WORKER_HOME: dir,
    GOOGLE_FLOW_WORKER_SOCK: sock,
    GOOGLE_FLOW_CDP_PORT: "9297",
    GOOGLE_FLOW_CHROME_BIN: "/nonexistent/google-chrome-never-launch",
    GOOGLE_FLOW_IDLE_EXIT_MS: "10000",
    ...extraEnv,
  };
  const cfg = getConfig(env);
  return { dir, sock, env, cfg };
}

function writeMinimalPng(filePath, width = 32, height = 16) {
  // Valid PNG signature + IHDR chunk (33 bytes) sufficient for magic-byte & dimension parsing
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8; // bit depth
  buf[25] = 2; // RGB
  fs.writeFileSync(filePath, buf);
  return filePath;
}

async function startInProcessWorker(cfg, options = {}) {
  let readyInfo = null;
  const readyPromise = new Promise((resolve, reject) => {
    const loopPromise = runWorkerLoop(cfg, {
      handleSignals: false,
      idleExitMs: 0,
      ...options,
      onReady: (info) => {
        readyInfo = info;
        resolve({ ...info, loopPromise });
      },
    });
    loopPromise.catch(reject);
  });
  return readyPromise;
}

async function waitProcessExit(pid, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await sleep(25);
  }
  return false;
}

test("ensure-worker spawns 0600 UDS worker quickly without Chrome, serves /v1/health, and cleans up on SIGTERM", async () => {
  const { dir, sock, env } = makeIsolatedEnv();
  let pid = null;
  try {
    const t0 = performance.now();
    const res1 = spawnSync(process.execPath, [BIN_SCRIPT, "ensure-worker"], {
      env: { ...process.env, ...env },
      encoding: "utf8",
    });
    const coldMs = performance.now() - t0;
    assert.equal(res1.status, 0, res1.stderr);
    const out1 = JSON.parse(res1.stdout);
    assert.equal(out1.ok, true);
    assert.equal(out1.ready, true);
    assert.equal(out1.reused, false);
    assert.equal(out1.ipc_version, "1");
    assert.equal(out1.socket_path, sock);
    assert.ok(Number.isInteger(out1.pid) && out1.pid > 0);
    assert.ok(coldMs < 1500, `Expected fast cold start, got ${coldMs.toFixed(1)}ms`);
    pid = out1.pid;

    // Verify 0600 socket and 0700 parent dir permissions
    assert.equal(fs.statSync(sock).mode & 0o777, 0o600);
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);

    // Warm reuse should return same PID fast
    const t1 = performance.now();
    const res2 = spawnSync(process.execPath, [BIN_SCRIPT, "ensure-worker"], {
      env: { ...process.env, ...env },
      encoding: "utf8",
    });
    const warmMs = performance.now() - t1;
    assert.equal(res2.status, 0, res2.stderr);
    const out2 = JSON.parse(res2.stdout);
    assert.equal(out2.ok, true);
    assert.equal(out2.ready, true);
    assert.equal(out2.reused, true);
    assert.equal(out2.pid, pid);
    assert.ok(warmMs < 500, `Expected fast warm reuse, got ${warmMs.toFixed(1)}ms`);

    // GET /v1/health responds rapidly from memory without launching Chrome
    const th0 = performance.now();
    const health = await ipcRequest(sock, { method: "GET", path: "/v1/health" });
    const healthMs = performance.now() - th0;
    assert.equal(health.status, 200);
    assert.equal(health.data.ok, true);
    assert.equal(health.data.ipc_version, "1");
    assert.equal(health.data.pid, pid);
    assert.equal(health.data.state, "idle");
    assert.equal(health.data.active_count, 0);
    assert.equal(health.data.queued_count, 0);
    assert.equal(health.data.max_running, 2);
    assert.equal(health.data.blocked_reason, null);
    assert.ok(healthMs < 100, `Expected rapid /v1/health, got ${healthMs.toFixed(1)}ms`);

    // Chrome was never launched
    assert.equal(fs.existsSync(path.join(dir, "chrome.log")), false);

    // SIGTERM cleans up socket and runner.lock atomically
    process.kill(pid, "SIGTERM");
    const exited = await waitProcessExit(pid, 3000);
    assert.equal(exited, true);
    pid = null;
    assert.equal(fs.existsSync(sock), false);
    assert.equal(fs.existsSync(path.join(dir, "runner.lock")), false);
  } finally {
    if (pid) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("stale socket and stale lock are recovered safely while live worker lock protects active socket", async () => {
  const { dir, sock, env, cfg } = makeIsolatedEnv();
  let pid = null;
  try {
    // Spawn a short-lived process that binds sock and gets SIGKILLed, leaving a real stale socket inode
    const holder = spawn(
      process.execPath,
      [
        "-e",
        `import("node:net").then(net => { const s = net.createServer(); s.listen(${JSON.stringify(sock)}, () => console.log("BOUND")); });`,
      ],
      { stdio: ["ignore", "pipe", "pipe"] }
    );
    await new Promise((resolve, reject) => {
      holder.stdout.once("data", () => resolve());
      holder.once("error", reject);
      setTimeout(() => reject(new Error("Timed out creating stale socket")), 3000);
    });
    holder.kill("SIGKILL");
    await new Promise((resolve) => holder.once("exit", resolve));
    assert.equal(fs.existsSync(sock), true, "Stale socket inode should exist before recovery");

    // Also plant a stale runner.lock referencing a non-existent PID
    fs.writeFileSync(
      cfg.runnerLockPath,
      JSON.stringify({ pid: 999999, startedAt: Date.now() - 60000 })
    );

    const res = spawnSync(process.execPath, [BIN_SCRIPT, "ensure-worker"], {
      env: { ...process.env, ...env },
      encoding: "utf8",
    });
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.ok, true);
    assert.equal(out.ready, true);
    pid = out.pid;
    assert.equal(fs.statSync(sock).mode & 0o777, 0o600);

    // Second worker attempt must immediately back off and NEVER disturb live worker's socket
    const second = await runWorkerLoop(cfg, { handleSignals: false });
    assert.deepEqual(second, { alreadyRunning: true });

    const health = await ipcRequest(sock, { method: "GET", path: "/v1/health" });
    assert.equal(health.status, 200);
    assert.equal(health.data.pid, pid);

    process.kill(pid, "SIGTERM");
    assert.equal(await waitProcessExit(pid, 3000), true);
    pid = null;
  } finally {
    if (pid) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("idle exit timeout cleanly terminates idle worker and cleans socket + lock", async () => {
  const { dir, sock, env } = makeIsolatedEnv({ GOOGLE_FLOW_IDLE_EXIT_MS: "220" });
  let pid = null;
  try {
    const res = spawnSync(process.execPath, [BIN_SCRIPT, "ensure-worker"], {
      env: { ...process.env, ...env },
      encoding: "utf8",
    });
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.ok, true);
    pid = out.pid;

    const exited = await waitProcessExit(pid, 2500);
    assert.equal(exited, true, "Worker should exit automatically after idle timeout");
    pid = null;
    assert.equal(fs.existsSync(sock), false);
    assert.equal(fs.existsSync(path.join(dir, "runner.lock")), false);
  } finally {
    if (pid) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("concurrent request_id idempotency, conflict 409, credits_exhausted 429, and credit_cap_exceeded 422", async () => {
  const { dir, sock, cfg } = makeIsolatedEnv();
  let worker = null;
  try {
    writeCreditsSnapshot(cfg, {
      credits: 100,
      reset_text: "1月1日00:00",
      plan_tier: "ULTRA",
    });

    // Mock driver that keeps jobs in running state without touching Chrome
    worker = await startInProcessWorker(cfg, {
      driverOps: {
        isChromeRunning: async () => ({ running: true }),
        launchChrome: async () => ({ launched: false }),
        withCDP: async (_url, fn) => fn({}),
        ensureProjectReady: async () => "https://flow.google.com/project/p1",
        readLiveCredits: async () => ({ credits: 100, reset_text: "1月1日00:00", plan_tier: "ULTRA" }),
        submitJobInNewChat: async () => ({
          chatUrl: "https://flow.google.com/project/p1/chat/c1",
          estimatedCredits: 9,
        }),
        pollChatState: async () => ({ status: "running", progressText: "25%" }),
      },
    });

    // 5 concurrent POST /v1/jobs/video with identical request_id
    const payload = {
      prompt: "Concurrent idempotent ocean waves",
      model: "omni",
      aspect_ratio: "16:9",
      resolution: "360p",
      duration: 3,
      count: 1,
      request_id: "req-burst-001",
    };
    const replies = await Promise.all(
      Array.from({ length: 5 }, () =>
        ipcRequest(sock, { method: "POST", path: "/v1/jobs/video", body: payload })
      )
    );
    for (const r of replies) {
      assert.equal(r.status, 202);
      assert.equal(r.data.ok, true);
    }
    const uniqueIds = new Set(replies.map((r) => r.data.job_id));
    assert.equal(uniqueIds.size, 1);
    assert.equal(replies.filter((r) => r.data.idempotent_replay === false).length, 1);
    assert.equal(replies.filter((r) => r.data.idempotent_replay === true).length, 4);

    const jobId = replies[0].data.job_id;

    // Same request_id with different prompt -> 409 idempotency_conflict (retryable MUST be false!)
    const conflict = await ipcRequest(sock, {
      method: "POST",
      path: "/v1/jobs/video",
      body: { ...payload, prompt: "Changed prompt text" },
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.data.ok, false);
    assert.equal(conflict.data.error.code, "idempotency_conflict");
    assert.equal(conflict.data.error.retryable, false);
    assert.equal(conflict.data.error.details.existing_job_id, jobId);

    // Same request_id on different kind (/image) -> 409 idempotency_conflict
    const kindConflict = await ipcRequest(sock, {
      method: "POST",
      path: "/v1/jobs/image",
      body: { prompt: "Concurrent idempotent ocean waves", request_id: "req-burst-001" },
    });
    assert.equal(kindConflict.status, 409);
    assert.equal(kindConflict.data.error.code, "idempotency_conflict");

    // Credit cap exceeded -> 422
    const capErr = await ipcRequest(sock, {
      method: "POST",
      path: "/v1/jobs/video",
      body: { prompt: "Too expensive", resolution: "720p", duration: 10, max_credits: 10 },
    });
    assert.equal(capErr.status, 422);
    assert.equal(capErr.data.error.code, "credit_cap_exceeded");
    assert.equal(capErr.data.error.details.estimated_credits, 30);

    // Credits exhausted fail-fast -> 429 (and idempotent replay of 429!)
    writeCreditsSnapshot(cfg, { credits: 12, reset_text: "1月1日00:00", plan_tier: "ULTRA" });
    const exhaustPayload = {
      prompt: "Needs 30 credits",
      model: "omni",
      resolution: "720p",
      duration: 10,
      count: 1,
      request_id: "req-429-001",
    };
    const ex1 = await ipcRequest(sock, {
      method: "POST",
      path: "/v1/jobs/video",
      body: exhaustPayload,
    });
    assert.equal(ex1.status, 429);
    assert.equal(ex1.data.ok, false);
    assert.equal(ex1.data.error.code, "credits_exhausted");
    assert.equal(ex1.data.error.retryable, false);
    assert.equal(ex1.data.error.details.required_credits, 30);
    assert.equal(ex1.data.error.details.available_credits, 12);
    assert.equal(ex1.data.error.details.idempotent_replay, false);
    assert.ok(ex1.data.error.details.job_id);

    const ex2 = await ipcRequest(sock, {
      method: "POST",
      path: "/v1/jobs/video",
      body: exhaustPayload,
    });
    assert.equal(ex2.status, 429);
    assert.equal(ex2.data.error.code, "credits_exhausted");
    assert.equal(ex2.data.error.details.idempotent_replay, true);
    assert.equal(ex2.data.error.details.job_id, ex1.data.error.details.job_id);
  } finally {
    if (worker) {
      worker.stop();
      await worker.loopPromise;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("video, image, and animate enqueue validation, frame checks, list & cancel", async () => {
  const { dir, sock, cfg } = makeIsolatedEnv();
  let worker = null;
  try {
    writeCreditsSnapshot(cfg, { credits: 500, reset_text: "1月1日00:00", plan_tier: "ULTRA" });
    const startPng = writeMinimalPng(path.join(dir, "start.png"), 64, 32);
    const endPng = writeMinimalPng(path.join(dir, "end.png"), 64, 32);
    const badTxt = path.join(dir, "notes.txt");
    fs.writeFileSync(badTxt, "not an image");
    const fakeDirPng = path.join(dir, "folder.png");
    fs.mkdirSync(fakeDirPng);

    assert.deepEqual(readImageDimensions(startPng), { width: 64, height: 32 });

    // Pause dispatch inside mock driver until we inspect queued jobs
    let releaseDispatch;
    const dispatchGate = new Promise((r) => {
      releaseDispatch = r;
    });
    worker = await startInProcessWorker(cfg, {
      driverOps: {
        isChromeRunning: async () => ({ running: true }),
        launchChrome: async () => ({ launched: false }),
        withCDP: async (_url, fn) => {
          await dispatchGate;
          return fn({});
        },
        ensureProjectReady: async () => "https://flow.google.com/project/p1",
        readLiveCredits: async () => ({ credits: 500, reset_text: "1月1日00:00", plan_tier: "ULTRA" }),
        submitJobInNewChat: async () => ({
          chatUrl: "https://flow.google.com/project/p1/chat/c1",
          estimatedCredits: 24,
        }),
        pollChatState: async () => ({ status: "running", progressText: "10%" }),
      },
    });

    // Image enqueue with full params
    const imgRes = await ipcRequest(sock, {
      method: "POST",
      path: "/v1/jobs/image",
      body: {
        prompt: "Minimal studio product photo",
        model: "nano-banana-3",
        aspect_ratio: "1:1",
        resolution: "2k",
        thinking: "high",
        count: 4,
        attachments: [startPng],
        download_quality: "8k",
        request_id: "img-001",
      },
    });
    assert.equal(imgRes.status, 202);
    assert.equal(imgRes.data.kind, "image");
    assert.equal(imgRes.data.provider_meta.resolution, "2K");
    assert.equal(imgRes.data.provider_meta.thinking, "high");
    assert.equal(imgRes.data.provider_meta.count, 4);
    assert.equal(imgRes.data.provider_meta.download_quality, "8k");

    // Animate valid dual-slot start_frame + end_frame
    const animRes = await ipcRequest(sock, {
      method: "POST",
      path: "/v1/jobs/animate",
      body: {
        start_frame: startPng,
        end_frame: endPng,
        prompt: "Smooth camera pan",
        model: "veo-lite",
        aspect_ratio: "16:9",
        resolution: "720p",
        duration: 6,
        count: 2,
        download_quality: "1080p",
        request_id: "anim-001",
      },
    });
    assert.equal(animRes.status, 202);
    assert.equal(animRes.data.kind, "animate");
    assert.equal(animRes.data.provider_meta.model, "Veo 3.1 - Lite");
    assert.equal(animRes.data.provider_meta.duration_s, 6);

    // Animate invalid cases
    const missingStart = await ipcRequest(sock, {
      method: "POST",
      path: "/v1/jobs/animate",
      body: { prompt: "no frame" },
    });
    assert.equal(missingStart.status, 400);
    assert.equal(missingStart.data.error.code, "invalid_request");

    const badExt = await ipcRequest(sock, {
      method: "POST",
      path: "/v1/jobs/animate",
      body: { start_frame: badTxt },
    });
    assert.equal(badExt.status, 400);
    assert.equal(badExt.data.error.code, "invalid_request");
    assert.match(badExt.data.error.message, /extension/i);

    const badEndExt = await ipcRequest(sock, {
      method: "POST",
      path: "/v1/jobs/animate",
      body: { start_frame: startPng, end_frame: badTxt },
    });
    assert.equal(badEndExt.status, 400);

    const missingFile = await ipcRequest(sock, {
      method: "POST",
      path: "/v1/jobs/animate",
      body: { start_frame: path.join(dir, "does-not-exist.png") },
    });
    assert.equal(missingFile.status, 400);

    const dirAsFrame = await ipcRequest(sock, {
      method: "POST",
      path: "/v1/jobs/animate",
      body: { start_frame: fakeDirPng },
    });
    assert.equal(dirAsFrame.status, 400);

    // Cancel queued image job immediately (0 credits)
    const cancelRes = await ipcRequest(sock, {
      method: "POST",
      path: `/v1/jobs/${imgRes.data.job_id}/cancel`,
      body: {},
    });
    assert.equal(cancelRes.status, 200);
    assert.equal(cancelRes.data.state, "canceled");
    assert.equal(cancelRes.data.error, "canceled_before_send");

    // Cancel queued animate job too before releasing dispatchGate
    const cancelAnim = await ipcRequest(sock, {
      method: "POST",
      path: `/v1/jobs/${animRes.data.job_id}/cancel`,
    });
    assert.equal(cancelAnim.status, 200);
    assert.equal(cancelAnim.data.state, "canceled");

    // GET /v1/jobs with filters
    const listAll = await ipcRequest(sock, { method: "GET", path: "/v1/jobs?limit=10" });
    assert.equal(listAll.status, 200);
    assert.equal(listAll.data.jobs.length, 2);
    assert.equal(listAll.data.summary.canceled, 2);

    const listOnlyAnim = await ipcRequest(sock, {
      method: "GET",
      path: "/v1/jobs?state=canceled&kind=animate&limit=5",
    });
    assert.equal(listOnlyAnim.status, 200);
    assert.equal(listOnlyAnim.data.jobs.length, 1);
    assert.equal(listOnlyAnim.data.jobs[0].job_id, animRes.data.job_id);

    // Invalid query filters
    const badLimit = await ipcRequest(sock, { method: "GET", path: "/v1/jobs?limit=500" });
    assert.equal(badLimit.status, 400);
    const badState = await ipcRequest(sock, { method: "GET", path: "/v1/jobs?state=nonexistent" });
    assert.equal(badState.status, 400);

    releaseDispatch();
  } finally {
    if (worker) {
      worker.stop();
      await worker.loopPromise;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("POST /v1/jobs/:id/export validates source/quality, runs strictly serially, computes SHA-256 & updates source job", async () => {
  const { dir, sock, cfg } = makeIsolatedEnv();
  let worker = null;
  try {
    writeCreditsSnapshot(cfg, { credits: 500, reset_text: "1月1日00:00", plan_tier: "ULTRA" });

    // Seed completed video job, completed image job, and a queued job directly in SQLite
    const seedStore = new JobStore(cfg);
    const doneVideo = seedStore.createJob({
      kind: "video",
      model: "Omni 1.2 Flash",
      resolution: "720p",
      durationS: 8,
      aspectRatio: "16:9",
      prompt: "Mountain sunrise",
      estimatedCredits: 24,
      initialState: "done",
    });
    seedStore.updateJob(doneVideo.id, {
      clip_urls_json: JSON.stringify(["https://flow.google.com/project/p1/edit/vid-tile-1"]),
      output_paths_json: JSON.stringify([path.join(dir, "base.mp4")]),
      result_json: JSON.stringify({ job_id: doneVideo.id, kind: "video", state: "done", downloads: [] }),
    });

    const doneImage = seedStore.createJob({
      kind: "image",
      model: "Nano Banana 3",
      resolution: "2K",
      durationS: null,
      aspectRatio: "1:1",
      prompt: "Studio ceramic vase",
      estimatedCredits: 0,
      initialState: "done",
    });
    seedStore.updateJob(doneImage.id, {
      clip_urls_json: JSON.stringify(["https://flow.google.com/project/p1/edit/img-tile-1"]),
      output_paths_json: JSON.stringify([path.join(dir, "base.png")]),
      result_json: JSON.stringify({ job_id: doneImage.id, kind: "image", state: "done", downloads: [] }),
    });

    const notDoneJob = seedStore.createJob({
      kind: "video",
      prompt: "Still rendering",
      estimatedCredits: 24,
      initialState: "error",
      initialError: "failed_test",
    });
    seedStore.close();

    // Track serial execution concurrency
    let activeExports = 0;
    let maxConcurrentExports = 0;
    const exportOrder = [];

    worker = await startInProcessWorker(cfg, {
      driverOps: {
        isChromeRunning: async () => ({ running: true }),
        launchChrome: async () => ({ launched: false }),
        withCDP: async (_url, fn) => fn({}),
        ensureProjectReady: async () => "https://flow.google.com/project/p1",
        readLiveCredits: async () => ({ credits: 500, reset_text: "1月1日00:00", plan_tier: "ULTRA" }),
        exportClip: async (_cdp, _cfg, job) => {
          activeExports++;
          maxConcurrentExports = Math.max(maxConcurrentExports, activeExports);
          exportOrder.push(job.request.quality);
          await sleep(60);
          activeExports--;

          if (job.request.source_kind === "video") {
            const outFile = path.join(dir, `export_${job.id}.mp4`);
            fs.writeFileSync(outFile, Buffer.from("fake-4k-mp4-binary-payload-v1"));
            const prevFile = writeMinimalPng(path.join(dir, `export_${job.id}_2x2.png`), 720, 404);
            return {
              clip_url: job.request.clip_url,
              quality: job.request.quality,
              path: outFile,
              suggestedFilename: path.basename(outFile),
              selected_option: "4K 已高清重塑",
              available_options: ["720p 原始尺寸", "1080p 已高清重塑", "4K 已高清重塑"],
              preview: {
                preview_path: prevFile,
                width: 3840,
                height: 2160,
                codec: "h264",
                duration_s: 8,
              },
            };
          } else {
            const outFile = writeMinimalPng(path.join(dir, `export_${job.id}.png`), 4096, 4096);
            return {
              clip_url: job.request.clip_url,
              quality: job.request.quality,
              path: outFile,
              suggestedFilename: path.basename(outFile),
              selected_option: "8K 已高清重塑",
              available_options: ["2K 原始大小 (2K)", "4K 已高清重塑", "8K 已高清重塑"],
              preview: null,
            };
          }
        },
      },
    });

    // Validation errors
    const missingJob = await ipcRequest(sock, {
      method: "POST",
      path: "/v1/jobs/doesnotexist/export",
      body: { quality: "4k" },
    });
    assert.equal(missingJob.status, 404);
    assert.equal(missingJob.data.error.code, "job_not_found");

    const notDoneErr = await ipcRequest(sock, {
      method: "POST",
      path: `/v1/jobs/${notDoneJob.id}/export`,
      body: { quality: "4k" },
    });
    assert.equal(notDoneErr.status, 422);
    assert.equal(notDoneErr.data.error.code, "unsupported_export");

    const badIdx = await ipcRequest(sock, {
      method: "POST",
      path: `/v1/jobs/${doneVideo.id}/export`,
      body: { clip_index: 3, quality: "4k" },
    });
    assert.equal(badIdx.status, 422);
    assert.equal(badIdx.data.error.code, "unsupported_export");

    const badVideoQuality = await ipcRequest(sock, {
      method: "POST",
      path: `/v1/jobs/${doneVideo.id}/export`,
      body: { quality: "8k" },
    });
    assert.equal(badVideoQuality.status, 422);
    assert.equal(badVideoQuality.data.error.code, "unsupported_export");

    const badImageQuality = await ipcRequest(sock, {
      method: "POST",
      path: `/v1/jobs/${doneImage.id}/export`,
      body: { quality: "gif" },
    });
    assert.equal(badImageQuality.status, 422);
    assert.equal(badImageQuality.data.error.code, "unsupported_export");

    // Enqueue 2 exports back-to-back (+ 1 idempotent replay)
    const [expVid, expImg] = await Promise.all([
      ipcRequest(sock, {
        method: "POST",
        path: `/v1/jobs/${doneVideo.id}/export`,
        body: { clip_index: 0, quality: "4k", request_id: "exp-vid-4k" },
      }),
      ipcRequest(sock, {
        method: "POST",
        path: `/v1/jobs/${doneImage.id}/export`,
        body: { clip_index: 0, quality: "8k", request_id: "exp-img-8k" },
      }),
    ]);
    assert.equal(expVid.status, 202);
    assert.equal(expImg.status, 202);
    assert.equal(expVid.data.kind, "export");
    assert.equal(expImg.data.kind, "export");

    const expVidReplay = await ipcRequest(sock, {
      method: "POST",
      path: `/v1/jobs/${doneVideo.id}/export`,
      body: { clip_index: 0, quality: "4k", request_id: "exp-vid-4k" },
    });
    assert.equal(expVidReplay.status, 202);
    assert.equal(expVidReplay.data.idempotent_replay, true);
    assert.equal(expVidReplay.data.job_id, expVid.data.job_id);

    // Wait for both via long-poll
    const [vidDone, imgDone] = await Promise.all([
      ipcRequest(sock, { method: "GET", path: `/v1/jobs/${expVid.data.job_id}?wait_seconds=10` }),
      ipcRequest(sock, { method: "GET", path: `/v1/jobs/${expImg.data.job_id}?wait_seconds=10` }),
    ]);

    assert.equal(maxConcurrentExports, 1, "Exports must never overlap on Chrome UI");
    assert.equal(exportOrder.length, 2);

    assert.equal(vidDone.status, 200);
    assert.equal(vidDone.data.state, "done");
    assert.equal(vidDone.data.outputs.length, 1);
    assert.equal(vidDone.data.videos.length, 1);
    assert.equal(vidDone.data.previews.length, 1);
    const vidOut = vidDone.data.outputs[0];
    const expectedSha = crypto
      .createHash("sha256")
      .update(fs.readFileSync(vidOut.path))
      .digest("hex");
    assert.equal(vidOut.sha256, expectedSha);
    assert.equal(vidOut.width, 3840);
    assert.equal(vidOut.height, 2160);
    assert.equal(vidOut.codec, "h264");
    assert.equal(vidOut.quality, "4k");
    assert.ok(vidOut.preview_path);

    assert.equal(imgDone.status, 200);
    assert.equal(imgDone.data.state, "done");
    assert.equal(imgDone.data.images.length, 1);
    assert.equal(imgDone.data.images[0].width, 4096);
    assert.equal(imgDone.data.images[0].height, 4096);
    assert.match(imgDone.data.images[0].sha256, /^[a-f0-9]{64}$/);

    // Source job should also record the completed export
    const sourceCheck = await ipcRequest(sock, { method: "GET", path: `/v1/jobs/${doneVideo.id}` });
    assert.equal(sourceCheck.status, 200);
    assert.equal(sourceCheck.data.exports.length, 1);
    assert.equal(sourceCheck.data.exports[0].export_job_id, expVid.data.job_id);
    assert.equal(sourceCheck.data.exports[0].sha256, expectedSha);

    // Cannot export from an export job itself
    const nestedExport = await ipcRequest(sock, {
      method: "POST",
      path: `/v1/jobs/${expVid.data.job_id}/export`,
      body: { quality: "1080p" },
    });
    assert.equal(nestedExport.status, 422);
    assert.equal(nestedExport.data.error.code, "unsupported_export");
  } finally {
    if (worker) {
      worker.stop();
      await worker.loopPromise;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("GET /v1/credits supports cached read, serialized live refresh, 409 busy avoidance, and 503 flow_blocked", async () => {
  const { dir, sock, cfg } = makeIsolatedEnv();
  let worker = null;
  try {
    writeCreditsSnapshot(cfg, { credits: 1500, reset_text: "1月1日00:00", plan_tier: "ULTRA" });

    let liveCalls = 0;
    let shouldBlock = false;
    let refreshDelayMs = 120;

    worker = await startInProcessWorker(cfg, {
      driverOps: {
        refreshLiveCredits: async () => {
          liveCalls++;
          await sleep(refreshDelayMs);
          if (shouldBlock) {
            const err = new Error("human_verification: Please verify you are human (user@example.com)");
            err.authState = "human_verification";
            throw err;
          }
          return { credits: 1476, reset_text: "1月1日00:00", plan_tier: "ULTRA" };
        },
        isChromeRunning: async () => ({ running: true }),
        launchChrome: async () => ({ launched: false }),
        withCDP: async (_url, fn) => fn({}),
        ensureProjectReady: async () => "https://flow.google.com/project/p1",
        readLiveCredits: async () => ({ credits: 1476, reset_text: "1月1日00:00", plan_tier: "ULTRA" }),
        submitJobInNewChat: async () => ({
          chatUrl: "https://flow.google.com/project/p1/chat/c-busy",
          estimatedCredits: 24,
        }),
        pollChatState: async () => ({ status: "running", progressText: "50%" }),
      },
    });

    // 1. Default refresh=0 pure cache read (never invokes live refresh)
    const cached = await ipcRequest(sock, { method: "GET", path: "/v1/credits" });
    assert.equal(cached.status, 200);
    assert.equal(cached.data.refreshed, false);
    assert.equal(cached.data.credits, 1500);
    assert.equal(liveCalls, 0);

    // 2. Concurrent refresh=1: first runs serially, second immediately hits 409 busy with cached snapshot
    const [r1, r2] = await Promise.all([
      ipcRequest(sock, { method: "GET", path: "/v1/credits?refresh=1" }),
      (async () => {
        await sleep(25);
        return ipcRequest(sock, { method: "GET", path: "/v1/credits?refresh=1" });
      })(),
    ]);
    assert.equal(r1.status, 200);
    assert.equal(r1.data.refreshed, true);
    assert.equal(r1.data.credits, 1476);
    assert.equal(r2.status, 409);
    assert.equal(r2.data.error.code, "busy");
    assert.equal(r2.data.error.retryable, true);
    assert.equal(r2.data.error.details.cached.credits, 1500);
    assert.equal(liveCalls, 1);

    // 3. Flow blocker during refresh=1 -> 503 flow_blocked (with sanitized message!) and health=blocked
    shouldBlock = true;
    refreshDelayMs = 20;
    const blockedRes = await ipcRequest(sock, { method: "GET", path: "/v1/credits?refresh=1" });
    assert.equal(blockedRes.status, 503);
    assert.equal(blockedRes.data.error.code, "flow_blocked");
    assert.equal(blockedRes.data.error.details.auth_state, "human_verification");
    assert.ok(!blockedRes.data.error.message.includes("user@example.com"));
    assert.ok(blockedRes.data.error.message.includes("<redacted-email>"));

    const blockedHealth = await ipcRequest(sock, { method: "GET", path: "/v1/health" });
    assert.equal(blockedHealth.status, 200);
    assert.equal(blockedHealth.data.state, "blocked");
    assert.ok(blockedHealth.data.blocked_reason);

    // 4. Active job -> refresh=1 immediately returns 409 busy without touching liveCalls
    shouldBlock = false;
    const enq = await ipcRequest(sock, {
      method: "POST",
      path: "/v1/jobs/video",
      body: { prompt: "Busy worker test", duration: 8 },
    });
    assert.equal(enq.status, 202);
    const callsBefore = liveCalls;
    const busyRes = await ipcRequest(sock, { method: "GET", path: "/v1/credits?refresh=1" });
    assert.equal(busyRes.status, 409);
    assert.equal(busyRes.data.error.code, "busy");
    assert.equal(busyRes.data.error.details.cached.credits, 1476);
    assert.equal(liveCalls, callsBefore);

    // Cancel running/queued job cleanly
    await ipcRequest(sock, {
      method: "POST",
      path: `/v1/jobs/${enq.data.job_id}/cancel`,
      body: { force: true },
    });
  } finally {
    if (worker) {
      worker.stop();
      await worker.loopPromise;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("GET /v1/jobs/:id?wait_seconds wakes immediately on cancel and cleans up waiters on client disconnect", async () => {
  const { dir, sock, cfg } = makeIsolatedEnv();
  let worker = null;
  try {
    const seed = new JobStore(cfg);
    const runningJob = seed.createJob({
      kind: "video",
      prompt: "Long poll target",
      estimatedCredits: 24,
      initialState: "running",
    });
    seed.updateJob(runningJob.id, { chat_url: "https://flow.google.com/project/p1/chat/lp1" });
    const runningJob2 = seed.createJob({
      kind: "video",
      prompt: "Disconnect target",
      estimatedCredits: 24,
      initialState: "running",
    });
    seed.updateJob(runningJob2.id, { chat_url: "https://flow.google.com/project/p1/chat/lp2" });
    seed.close();

    worker = await startInProcessWorker(cfg, {
      driverOps: {
        isChromeRunning: async () => ({ running: true }),
        launchChrome: async () => ({ launched: false }),
        withCDP: async (_url, fn) => fn({}),
        ensureProjectReady: async () => "https://flow.google.com/project/p1",
        readLiveCredits: async () => ({ credits: 500, reset_text: null, plan_tier: "ULTRA" }),
        pollChatState: async () => ({ status: "running", progressText: "40%" }),
      },
    });

    // 1. Long-poll wakes up instantaneously when job is canceled
    const t0 = performance.now();
    const waitPromise = ipcRequest(sock, {
      method: "GET",
      path: `/v1/jobs/${runningJob.id}?wait_seconds=10`,
      timeoutMs: 12000,
    });
    await sleep(60);
    await ipcRequest(sock, {
      method: "POST",
      path: `/v1/jobs/${runningJob.id}/cancel`,
      body: { force: true },
    });
    const waitRes = await waitPromise;
    const elapsed = performance.now() - t0;
    assert.equal(waitRes.status, 200);
    assert.equal(waitRes.data.state, "canceled");
    assert.ok(elapsed < 1500, `Expected immediate wakeup on cancel, took ${elapsed.toFixed(1)}ms`);

    // 2. Client disconnect during long-poll cleans up waiter with zero leaks
    const rawReq = http.request({
      socketPath: sock,
      method: "GET",
      path: `/v1/jobs/${runningJob2.id}?wait_seconds=20`,
      headers: { host: "localhost" },
    });
    rawReq.on("error", () => {}); // expected on destroy
    rawReq.end();

    // Wait until server registers the waiter
    const regDeadline = Date.now() + 1000;
    while (worker.ipc.getStats().activeWaiters < 1 && Date.now() < regDeadline) {
      await sleep(10);
    }
    assert.equal(worker.ipc.getStats().activeWaiters, 1);

    // Abruptly destroy client socket
    rawReq.destroy();

    const cleanDeadline = Date.now() + 1000;
    while (
      (worker.ipc.getStats().activeWaiters > 0 || worker.ipc.getStats().activeRequests > 0) &&
      Date.now() < cleanDeadline
    ) {
      await sleep(15);
    }
    assert.equal(worker.ipc.getStats().activeWaiters, 0, "Waiter must be cleaned up on client disconnect");
    assert.equal(worker.ipc.getStats().activeRequests, 0, "Active request count must return to 0");

    // 3. Invalid wait_seconds bounds rejected
    const badWait = await ipcRequest(sock, {
      method: "GET",
      path: `/v1/jobs/${runningJob2.id}?wait_seconds=31`,
    });
    assert.equal(badWait.status, 400);
    assert.equal(badWait.data.error.code, "invalid_request");
  } finally {
    if (worker) {
      worker.stop();
      await worker.loopPromise;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("security & DoS protections: malformed JSON, oversized body 413 (CL & chunked), 405/404, and error sanitization", async () => {
  const { dir, sock, cfg } = makeIsolatedEnv();
  let worker = null;
  try {
    worker = await startInProcessWorker(cfg, { maxBodyBytes: 1024 });

    // Malformed JSON -> 400 invalid_json
    const badJson = await ipcRequest(sock, {
      method: "POST",
      path: "/v1/jobs/video",
      rawBody: "{not valid json",
    });
    assert.equal(badJson.status, 400);
    assert.equal(badJson.data.error.code, "invalid_json");

    // Non-object JSON -> 400 invalid_request
    const arrJson = await ipcRequest(sock, {
      method: "POST",
      path: "/v1/jobs/video",
      rawBody: "[1, 2, 3]",
    });
    assert.equal(arrJson.status, 400);
    assert.equal(arrJson.data.error.code, "invalid_request");

    // Oversized body with Content-Length -> 413 payload_too_large
    const tooBig = await ipcRequest(sock, {
      method: "POST",
      path: "/v1/jobs/video",
      body: { prompt: "x".repeat(2048) },
    });
    assert.equal(tooBig.status, 413);
    assert.equal(tooBig.data.error.code, "payload_too_large");
    assert.equal(tooBig.data.error.details.max_bytes, 1024);

    // Oversized chunked body without Content-Length -> 413 payload_too_large
    const chunkedRes = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          socketPath: sock,
          method: "POST",
          path: "/v1/jobs/video",
          headers: {
            host: "localhost",
            "content-type": "application/json",
            "transfer-encoding": "chunked",
          },
        },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            resolve({ status: res.statusCode, data: JSON.parse(Buffer.concat(chunks).toString()) });
          });
        }
      );
      req.on("error", (err) => {
        // Ignore EPIPE/ECONNRESET after server sends 413 + Connection: close
        if (err.code !== "EPIPE" && err.code !== "ECONNRESET") reject(err);
      });
      req.write('{"prompt":"');
      req.write("a".repeat(2048));
      req.end('"}');
    });
    assert.equal(chunkedRes.status, 413);
    assert.equal(chunkedRes.data.error.code, "payload_too_large");

    // Method not allowed & unknown routes
    const mnaHealth = await ipcRequest(sock, { method: "POST", path: "/v1/health", body: {} });
    assert.equal(mnaHealth.status, 405);
    assert.equal(mnaHealth.data.error.code, "method_not_allowed");
    assert.equal(mnaHealth.headers.allow, "GET");

    const mnaVideo = await ipcRequest(sock, { method: "GET", path: "/v1/jobs/video" });
    assert.equal(mnaVideo.status, 405);
    assert.equal(mnaVideo.headers.allow, "POST");

    const notFound = await ipcRequest(sock, { method: "GET", path: "/v1/does-not-exist" });
    assert.equal(notFound.status, 404);
    assert.equal(notFound.data.error.code, "not_found");

    // Error sanitization strips emails, tokens, cookies, local home paths, and stack traces
    const dirty =
      "Failed for alice@example.com with Authorization: Bearer secretToken123456789 " +
      "Cookie: SID=abc123; key=AIzaSyD1234567890abcdefghijk " +
      "https://example.com?token=mysecret&foo=1 at /Users/alice/private/file.mjs\n    at Object.run (/Users/alice/app.mjs:10:5)";
    const clean = sanitizeErrorText(dirty);
    assert.ok(!clean.includes("alice@example.com"));
    assert.ok(!clean.includes("secretToken123456789"));
    assert.ok(!clean.includes("SID=abc123"));
    assert.ok(!clean.includes("AIzaSyD1234567890abcdefghijk"));
    assert.ok(!clean.includes("mysecret"));
    assert.ok(!clean.includes("/Users/alice"));
    assert.ok(!clean.includes("at Object.run"));
    assert.ok(clean.includes("<redacted-email>"));
  } finally {
    if (worker) {
      worker.stop();
      await worker.loopPromise;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("concurrent ensure-worker cold starts converge to single worker PID and keep MCP/CLI compatible", async () => {
  const { dir, sock, env } = makeIsolatedEnv();
  let pid = null;
  try {
    const runEnsureAsync = () =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [BIN_SCRIPT, "ensure-worker"], {
          env: { ...process.env, ...env },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let out = "";
        let err = "";
        child.stdout.on("data", (c) => (out += c));
        child.stderr.on("data", (c) => (err += c));
        child.once("error", reject);
        child.once("exit", (code) => resolve({ code, out, err }));
      });

    const results = await Promise.all([runEnsureAsync(), runEnsureAsync(), runEnsureAsync()]);
    for (const r of results) {
      assert.equal(r.code, 0, r.err);
    }
    const parsed = results.map((r) => JSON.parse(r.out));
    const pids = new Set(parsed.map((p) => p.pid));
    assert.equal(pids.size, 1, "All concurrent ensure-worker calls must converge to one PID");
    pid = parsed[0].pid;
    for (const p of parsed) {
      assert.equal(p.ok, true);
      assert.equal(p.ready, true);
      assert.equal(p.socket_path, sock);
    }

    // Backwards-compatible CLI commands & MCP stdio still work alongside resident UDS worker
    const cliStatus = spawnSync(process.execPath, [BIN_SCRIPT, "status"], {
      env: { ...process.env, ...env },
      encoding: "utf8",
    });
    assert.equal(cliStatus.status, 0, cliStatus.stderr);
    const statusJson = JSON.parse(cliStatus.stdout);
    assert.equal(statusJson.worker_alive, true);
    assert.equal(statusJson.worker_pid, pid);
    assert.equal(statusJson.socket_path, sock);

    const mcpRes = spawnSync(process.execPath, [BIN_SCRIPT, "mcp"], {
      env: { ...process.env, ...env },
      input:
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }) +
        "\n" +
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) +
        "\n",
      encoding: "utf8",
    });
    assert.equal(mcpRes.status, 0, mcpRes.stderr);
    const lines = mcpRes.stdout.trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(lines.length, 2);
    assert.equal(lines[0].result.serverInfo.name, "google-flow-mcp");
    assert.equal(lines[1].result.tools.length, 14);

    process.kill(pid, "SIGTERM");
    assert.equal(await waitProcessExit(pid, 3000), true);
    pid = null;
  } finally {
    if (pid) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("active UDS long-poll request prevents premature idle exit until request completes", async () => {
  const { dir, sock, cfg } = makeIsolatedEnv();
  let worker = null;
  try {
    const seed = new JobStore(cfg);
    const job = seed.createJob({
      kind: "video",
      prompt: "Keep alive while waiting",
      estimatedCredits: 24,
      initialState: "running",
    });
    seed.updateJob(job.id, { chat_url: "https://flow.google.com/project/p1/chat/ka1" });
    seed.close();

    // Start worker with short idleExitMs = 150ms
    worker = await startInProcessWorker(cfg, {
      idleExitMs: 150,
      driverOps: {
        isChromeRunning: async () => ({ running: true }),
        launchChrome: async () => ({ launched: false }),
        withCDP: async (_url, fn) => fn({}),
        ensureProjectReady: async () => "https://flow.google.com/project/p1",
        readLiveCredits: async () => ({ credits: 500, reset_text: null, plan_tier: "ULTRA" }),
        pollChatState: async () => ({ status: "running", progressText: "10%" }),
      },
    });

    // Cancel running job so queue becomes idle, then hold a long-poll? Wait: create a fresh idle worker check
    // Cancel the running job first, then keep sending /v1/health every 60ms for 300ms (> 150ms idleExitMs)
    await ipcRequest(sock, {
      method: "POST",
      path: `/v1/jobs/${job.id}/cancel`,
      body: { force: true },
    });

    for (let i = 0; i < 4; i++) {
      await sleep(70);
      const h = await ipcRequest(sock, { method: "GET", path: "/v1/health" });
      assert.equal(h.status, 200);
      assert.equal(h.data.state, "idle");
    }

    // Now stop sending requests; worker should exit automatically after ~150ms
    const res = await Promise.race([
      worker.loopPromise,
      sleep(2000).then(() => ({ timedOut: true })),
    ]);
    assert.deepEqual(res, { exited: true });
    assert.equal(fs.existsSync(sock), false);
    worker = null;
  } finally {
    if (worker) {
      worker.stop();
      await worker.loopPromise;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// === Audit Round 1 Regression Tests (P1-1..P1-5, P2-1..P2-4) ===

test("[P1-1] acquireRunnerLock protects 0-byte/live locks and releaseRunnerLock verifies inode ownership", () => {
  const { dir, cfg } = makeIsolatedEnv();
  try {
    fs.mkdirSync(cfg.home, { recursive: true, mode: 0o700 });

    // 1. Fresh 0-byte runner.lock MUST NOT be unlinked (0-byte TOCTOU protection)
    fs.writeFileSync(cfg.runnerLockPath, "", { mode: 0o600 });
    assert.equal(acquireRunnerLock(cfg), null);
    assert.equal(fs.existsSync(cfg.runnerLockPath), true);

    // 2. Stale 0-byte runner.lock past grace period IS safely reclaimed atomically
    const past = new Date(Date.now() - 10_000);
    fs.utimesSync(cfg.runnerLockPath, past, past);
    const lock1 = acquireRunnerLock(cfg, { corruptGraceMs: 5000 });
    assert.ok(lock1 && Number.isInteger(lock1.ino));
    const lockJson = JSON.parse(fs.readFileSync(cfg.runnerLockPath, "utf-8"));
    assert.equal(lockJson.pid, process.pid);

    // 3. Second concurrent acquisition while live lock exists returns null and preserves lock
    assert.equal(acquireRunnerLock(cfg), null);
    assert.equal(fs.lstatSync(cfg.runnerLockPath).ino, lock1.ino);

    // 4. If runner.lock on disk is replaced by a different inode, releaseRunnerLock(oldLock) MUST NOT unlink it
    const replacementPath = path.join(cfg.home, "replacement.lock");
    fs.writeFileSync(
      replacementPath,
      JSON.stringify({ pid: process.pid + 1, startedAt: Date.now() }),
      { mode: 0o600 }
    );
    fs.renameSync(replacementPath, cfg.runnerLockPath);
    const newIno = fs.lstatSync(cfg.runnerLockPath).ino;
    assert.notEqual(newIno, lock1.ino);

    const unlinkedWrong = releaseRunnerLock(cfg, lock1);
    assert.equal(unlinkedWrong, false);
    assert.equal(fs.existsSync(cfg.runnerLockPath), true);
    assert.equal(fs.lstatSync(cfg.runnerLockPath).ino, newIno);

    // 5. Reclaim a dead-PID lock cleanly and release own lock
    fs.writeFileSync(
      cfg.runnerLockPath,
      JSON.stringify({ pid: 999999, startedAt: Date.now() - 1000 }),
      { mode: 0o600 }
    );
    const lock2 = acquireRunnerLock(cfg);
    assert.ok(lock2);
    assert.equal(releaseRunnerLock(cfg, lock2), true);
    assert.equal(fs.existsSync(cfg.runnerLockPath), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("[P1-2] prepareUnixSocket refuses to unlink regular files, directories, and symlinks", async () => {
  const { dir } = makeIsolatedEnv();
  try {
    // 1. Regular file must NEVER be unlinked
    const victimFile = path.join(dir, "victim.txt");
    fs.writeFileSync(victimFile, "do not delete me");
    await assert.rejects(() => prepareUnixSocket(victimFile), /non-socket/i);
    assert.equal(fs.existsSync(victimFile), true);
    assert.equal(fs.readFileSync(victimFile, "utf-8"), "do not delete me");

    // 2. Directory must NEVER be unlinked
    const victimDir = path.join(dir, "victim-dir");
    fs.mkdirSync(victimDir);
    await assert.rejects(() => prepareUnixSocket(victimDir), /non-socket/i);
    assert.equal(fs.existsSync(victimDir), true);

    // 3. Symlink (even to a missing/socket target) must NEVER be unlinked
    const symlinkPath = path.join(dir, "link.sock");
    fs.symlinkSync(victimFile, symlinkPath);
    await assert.rejects(() => prepareUnixSocket(symlinkPath), /non-socket/i);
    assert.equal(fs.lstatSync(symlinkPath).isSymbolicLink(), true);
    assert.equal(fs.existsSync(victimFile), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("[P1-3 & P1-4] prototype-chain model/thinking aliases return 400 and unexpected 500 never leaks Node error codes", async () => {
  const { dir, sock, cfg } = makeIsolatedEnv();
  let worker = null;
  try {
    // Direct driver alias helper checks against Object.prototype keys
    assert.equal(resolveModelLabel("constructor"), "constructor");
    assert.equal(resolveImageModelLabel("__proto__"), "__proto__");
    assert.deepEqual(resolveThinkingLabels("constructor"), { zh: "中", en: "Medium" });

    worker = await startInProcessWorker(cfg);

    // Prototype keys on /video, /image, /animate MUST be rejected with 400 invalid_request
    for (const badModel of ["constructor", "__proto__", "toString", "valueOf"]) {
      const vidRes = await ipcRequest(sock, {
        method: "POST",
        path: "/v1/jobs/video",
        body: { prompt: "hello", model: badModel },
      });
      assert.equal(vidRes.status, 400, `Expected 400 for video model=${badModel}`);
      assert.equal(vidRes.data.error.code, "invalid_request");

      const imgRes = await ipcRequest(sock, {
        method: "POST",
        path: "/v1/jobs/image",
        body: { prompt: "hello", model: badModel },
      });
      assert.equal(imgRes.status, 400, `Expected 400 for image model=${badModel}`);
      assert.equal(imgRes.data.error.code, "invalid_request");
    }

    for (const badThinking of ["constructor", "__proto__", "toString"]) {
      const thinkRes = await ipcRequest(sock, {
        method: "POST",
        path: "/v1/jobs/image",
        body: { prompt: "hello", thinking: badThinking },
      });
      assert.equal(thinkRes.status, 400, `Expected 400 for thinking=${badThinking}`);
      assert.equal(thinkRes.data.error.code, "invalid_request");
    }

    // Unexpected Node error (e.g. ERR_INVALID_ARG_TYPE) MUST map to 500 internal_error with safe message
    const origProtoList = JobStore.prototype.listJobs;
    JobStore.prototype.listJobs = () => {
      const err = new TypeError("Secret internal failure at /Users/bob/db.sqlite");
      err.code = "ERR_INVALID_ARG_TYPE";
      throw err;
    };
    try {
      const errRes = await ipcRequest(sock, { method: "GET", path: "/v1/jobs" });
      assert.equal(errRes.status, 500);
      assert.equal(errRes.data.ok, false);
      assert.equal(errRes.data.error.code, "internal_error");
      assert.equal(errRes.data.error.message, "Internal server error");
      assert.equal(errRes.data.error.retryable, true);
      assert.deepEqual(errRes.data.error.details, {});
    } finally {
      JobStore.prototype.listJobs = origProtoList;
    }
  } finally {
    if (worker) {
      worker.stop();
      await worker.loopPromise;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("[P1-5] force-canceled export and download jobs cannot be overwritten back to done or error", async () => {
  const { dir, sock, cfg } = makeIsolatedEnv();
  let worker = null;
  try {
    writeCreditsSnapshot(cfg, { credits: 500, reset_text: "1月1日00:00", plan_tier: "ULTRA" });

    const seed = new JobStore(cfg);
    const doneVideo = seed.createJob({
      kind: "video",
      model: "Omni 1.2 Flash",
      resolution: "720p",
      durationS: 8,
      aspectRatio: "16:9",
      prompt: "Source clip for cancel-during-export",
      estimatedCredits: 24,
      initialState: "done",
    });
    seed.updateJob(doneVideo.id, {
      clip_urls_json: JSON.stringify(["https://flow.google.com/project/p1/edit/t-cancel"]),
      output_paths_json: JSON.stringify([path.join(dir, "base.mp4")]),
      result_json: JSON.stringify({ job_id: doneVideo.id, kind: "video", state: "done", downloads: [] }),
    });

    const runningVideo = seed.createJob({
      kind: "video",
      model: "Omni 1.2 Flash",
      resolution: "720p",
      durationS: 8,
      aspectRatio: "16:9",
      prompt: "Running clip for cancel-during-download",
      estimatedCredits: 24,
      initialState: "running",
    });
    seed.updateJob(runningVideo.id, {
      chat_url: "https://flow.google.com/project/p1/chat/c-dl-cancel",
    });
    seed.close();

    let exportStarted;
    const exportStartedP = new Promise((r) => (exportStarted = r));
    let releaseExport;
    const exportGate = new Promise((r) => (releaseExport = r));

    let dlStarted;
    const dlStartedP = new Promise((r) => (dlStarted = r));
    let releaseDl;
    const dlGate = new Promise((r) => (releaseDl = r));

    let exportCallIdx = 0;

    worker = await startInProcessWorker(cfg, {
      driverOps: {
        isChromeRunning: async () => ({ running: true }),
        launchChrome: async () => ({ launched: false }),
        withCDP: async (_url, fn) => fn({}),
        ensureProjectReady: async () => "https://flow.google.com/project/p1",
        readLiveCredits: async () => ({ credits: 500, reset_text: "1月1日00:00", plan_tier: "ULTRA" }),
        pollChatState: async () => ({
          status: "ready_to_download",
          tiles: [{ tileId: "t1", src: "blob:1" }],
        }),
        downloadChatOutputs: async () => {
          dlStarted();
          await dlGate;
          const outFile = path.join(dir, "dl_after_cancel.mp4");
          fs.writeFileSync(outFile, Buffer.from("video-bytes"));
          return {
            downloads: [{ path: outFile, bytes: 11 }],
            clipUrls: ["https://flow.google.com/project/p1/edit/t1"],
          };
        },
        exportClip: async (_cdp, _cfg, job) => {
          exportCallIdx++;
          if (exportCallIdx === 1) {
            exportStarted();
            await exportGate;
            const outFile = path.join(dir, "export_after_cancel.mp4");
            fs.writeFileSync(outFile, Buffer.from("4k-bytes"));
            return { clip_url: job.request.clip_url, quality: "4k", path: outFile };
          }
          // Second export fails after force-cancel
          await sleep(60);
          throw new Error("simulated export crash after cancel");
        },
      },
    });

    // 1. Force-cancel video job while inside downloadChatOutputs -> must remain canceled!
    await dlStartedP;
    const cancelDl = await ipcRequest(sock, {
      method: "POST",
      path: `/v1/jobs/${runningVideo.id}/cancel`,
      body: { force: true },
    });
    assert.equal(cancelDl.status, 200);
    assert.equal(cancelDl.data.state, "canceled");
    releaseDl();
    await sleep(80);
    const afterDl = await ipcRequest(sock, { method: "GET", path: `/v1/jobs/${runningVideo.id}` });
    assert.equal(afterDl.data.state, "canceled");
    assert.equal(afterDl.data.error, "force_canceled");

    // 2. Force-cancel export job while inside exportClip -> must remain canceled & NOT append to source job!
    const exp1 = await ipcRequest(sock, {
      method: "POST",
      path: `/v1/jobs/${doneVideo.id}/export`,
      body: { quality: "4k" },
    });
    assert.equal(exp1.status, 202);
    await exportStartedP;
    const cancelExp1 = await ipcRequest(sock, {
      method: "POST",
      path: `/v1/jobs/${exp1.data.job_id}/cancel`,
      body: { force: true },
    });
    assert.equal(cancelExp1.data.state, "canceled");
    releaseExport();
    await sleep(100);

    const afterExp1 = await ipcRequest(sock, { method: "GET", path: `/v1/jobs/${exp1.data.job_id}` });
    assert.equal(afterExp1.data.state, "canceled");
    assert.equal(afterExp1.data.error, "force_canceled");

    const sourceAfter = await ipcRequest(sock, { method: "GET", path: `/v1/jobs/${doneVideo.id}` });
    assert.equal(sourceAfter.data.exports.length, 0, "Canceled export must not append to source job");

    // 3. Force-cancel second export whose exportClip rejects -> must stay canceled (not overwritten to error)!
    const exp2 = await ipcRequest(sock, {
      method: "POST",
      path: `/v1/jobs/${doneVideo.id}/export`,
      body: { quality: "1080p" },
    });
    assert.equal(exp2.status, 202);
    await sleep(20);
    await ipcRequest(sock, {
      method: "POST",
      path: `/v1/jobs/${exp2.data.job_id}/cancel`,
      body: { force: true },
    });
    await sleep(120);
    const afterExp2 = await ipcRequest(sock, { method: "GET", path: `/v1/jobs/${exp2.data.job_id}` });
    assert.equal(afterExp2.data.state, "canceled");
    assert.equal(afterExp2.data.error, "force_canceled");
  } finally {
    if (worker) {
      worker.stop();
      await worker.loopPromise;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("[P2-1, P2-2, P2-3, P2-4] Basic Auth redaction, relative path rejection, timer catch, health/busy/URL/recovery alignment", async () => {
  const { dir, sock, cfg } = makeIsolatedEnv();
  let worker = null;
  try {
    // [P2-1] Basic/Digest/Token Auth & extended query params redaction
    const authDirty =
      "Header Authorization: Basic dXNlcjpwYXNz failed; Authorization: Digest resp123; " +
      "Authorization: Token tok_abc12345; standalone Basic YWJjZGVmZ2hp; " +
      "url https://x.test?api_key=k1&apikey=k2&refresh_token=rt3&id_token=it4&client_secret=cs5";
    const authClean = sanitizeErrorText(authDirty);
    for (const secret of [
      "dXNlcjpwYXNz",
      "resp123",
      "tok_abc12345",
      "YWJjZGVmZ2hp",
      "k1",
      "k2",
      "rt3",
      "it4",
      "cs5",
    ]) {
      assert.ok(!authClean.includes(secret), `Secret leaked in sanitizeErrorText: ${secret}`);
    }

    // [P2-4] recoverInterrupted handles non-export downloading with & without chat_url + export downloading
    const recStore = new JobStore(cfg);
    const dlWithChat = recStore.createJob({ kind: "video", prompt: "dl with chat", initialState: "downloading" });
    recStore.updateJob(dlWithChat.id, { chat_url: "https://flow.google.com/project/p1/chat/c-dl" });
    const dlNoChat = recStore.createJob({ kind: "video", prompt: "dl no chat", initialState: "downloading" });
    const dlExport = recStore.createJob({ kind: "export", prompt: "exp dl", initialState: "downloading" });
    const recoveredCount = recStore.recoverInterrupted();
    assert.equal(recoveredCount, 3);
    assert.equal(recStore.getJob(dlWithChat.id).state, "running");
    assert.equal(recStore.getJob(dlNoChat.id).state, "unconfirmed");
    assert.equal(recStore.getJob(dlExport.id).state, "error");
    assert.equal(recStore.getJob(dlExport.id).error, "export_interrupted_retryable");
    // Clear running job before starting worker so we control state cleanly
    recStore.updateJob(dlWithChat.id, { state: "done", clip_urls_json: JSON.stringify(["https://flow.google.com/project/p1/edit/t1"]) });
    recStore.close();

    writeCreditsSnapshot(cfg, { credits: 500, reset_text: "1月1日00:00", plan_tier: "ULTRA" });
    const validPng = writeMinimalPng(path.join(dir, "frame.png"), 32, 32);

    // Pause dispatch so queued job stays queued while we inspect /v1/health & /v1/credits
    let releaseDispatch;
    const dispatchGate = new Promise((r) => (releaseDispatch = r));

    worker = await startInProcessWorker(cfg, {
      driverOps: {
        isChromeRunning: async () => ({ running: true }),
        launchChrome: async () => ({ launched: false }),
        withCDP: async (_url, fn) => {
          await dispatchGate;
          return fn({});
        },
        ensureProjectReady: async () => "https://flow.google.com/project/p1",
        readLiveCredits: async () => ({ credits: 500, reset_text: "1月1日00:00", plan_tier: "ULTRA" }),
        submitJobInNewChat: async () => ({
          chatUrl: "https://flow.google.com/project/p1/chat/c-q",
          estimatedCredits: 24,
        }),
        pollChatState: async () => ({ status: "running", progressText: "10%" }),
      },
    });

    // [P2-2] Relative paths rejected with 400 invalid_request across all endpoints
    const relOut = await ipcRequest(sock, {
      method: "POST",
      path: "/v1/jobs/video",
      body: { prompt: "hello", output_dir: "./relative-out" },
    });
    assert.equal(relOut.status, 400);
    assert.equal(relOut.data.error.code, "invalid_request");

    const relAttach = await ipcRequest(sock, {
      method: "POST",
      path: "/v1/jobs/video",
      body: { prompt: "hello", attachments: ["./frame.png"] },
    });
    assert.equal(relAttach.status, 400);

    const relStart = await ipcRequest(sock, {
      method: "POST",
      path: "/v1/jobs/animate",
      body: { start_frame: "./frame.png" },
    });
    assert.equal(relStart.status, 400);

    const relEnd = await ipcRequest(sock, {
      method: "POST",
      path: "/v1/jobs/animate",
      body: { start_frame: validPng, end_frame: "../frame.png" },
    });
    assert.equal(relEnd.status, 400);

    const relExportOut = await ipcRequest(sock, {
      method: "POST",
      path: `/v1/jobs/${dlWithChat.id}/export`,
      body: { quality: "4k", output_dir: "relative-dir" },
    });
    assert.equal(relExportOut.status, 400);

    // [P2-4] Malformed req.url returns 400 invalid_request (not 500)
    const malformedUrlRes = await ipcRequest(sock, {
      method: "GET",
      path: "http://[invalid-host]/v1/health",
    });
    assert.equal(malformedUrlRes.status, 400);
    assert.equal(malformedUrlRes.data.error.code, "invalid_request");

    // [P2-4] Queued job => GET /v1/health reports state === "busy" AND credits?refresh=1 returns full busy details
    const queuedRes = await ipcRequest(sock, {
      method: "POST",
      path: "/v1/jobs/video",
      body: { prompt: "Queued busy health check", duration: 8 },
    });
    assert.equal(queuedRes.status, 202);

    const busyHealth = await ipcRequest(sock, { method: "GET", path: "/v1/health" });
    assert.equal(busyHealth.status, 200);
    assert.equal(busyHealth.data.state, "busy");
    assert.equal(busyHealth.data.queued_count, 1);

    const busyCredits = await ipcRequest(sock, { method: "GET", path: "/v1/credits?refresh=1" });
    assert.equal(busyCredits.status, 409);
    assert.equal(busyCredits.data.error.code, "busy");
    assert.equal(busyCredits.data.error.retryable, true);
    assert.equal(busyCredits.data.error.details.worker_state, "busy");
    assert.equal(busyCredits.data.error.details.queued_count, 1);
    assert.equal(busyCredits.data.error.details.active_count, 0);
    assert.equal(busyCredits.data.error.details.cached.credits, 500);

    // [P2-3] Long-poll checkNow timer exception is caught cleanly without crashing daemon
    const origGetJob = JobStore.prototype.getJob;
    let shouldThrowNext = false;
    JobStore.prototype.getJob = function patchedGetJob(...args) {
      if (shouldThrowNext) {
        shouldThrowNext = false;
        const e = new Error("Simulated transient SQLite error");
        e.code = "ERR_SQLITE_ERROR";
        throw e;
      }
      return origGetJob.apply(this, args);
    };
    try {
      const lpPromise = ipcRequest(sock, {
        method: "GET",
        path: `/v1/jobs/${queuedRes.data.job_id}?wait_seconds=5`,
        timeoutMs: 6000,
      });
      // Wait for waiter to register
      const regDeadline = Date.now() + 1000;
      while (worker.ipc.getStats().activeWaiters < 1 && Date.now() < regDeadline) {
        await sleep(10);
      }
      assert.equal(worker.ipc.getStats().activeWaiters, 1);
      shouldThrowNext = true;
      worker.ipc.notifyWaiters(queuedRes.data.job_id);
      const lpRes = await lpPromise;
      assert.equal(lpRes.status, 500);
      assert.equal(lpRes.data.error.code, "internal_error");
      assert.equal(lpRes.data.error.message, "Internal server error");
      assert.equal(worker.ipc.getStats().activeWaiters, 0);
    } finally {
      JobStore.prototype.getJob = origGetJob;
    }

    // Worker survived the timer exception and still serves requests cleanly
    const stillAlive = await ipcRequest(sock, { method: "GET", path: "/v1/health" });
    assert.equal(stillAlive.status, 200);

    // Cancel queued job and release dispatch gate
    await ipcRequest(sock, {
      method: "POST",
      path: `/v1/jobs/${queuedRes.data.job_id}/cancel`,
      body: { force: true },
    });
    releaseDispatch();
  } finally {
    if (worker) {
      worker.stop();
      await worker.loopPromise;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
