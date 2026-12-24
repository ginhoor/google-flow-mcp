import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { clampMaxRunning, getConfig } from "../src/config.mjs";
import { buildChromeArgs } from "../src/chrome.mjs";
import {
  JobStore,
  readCreditsSnapshot,
  readSettings,
  recommendedClientAction,
  writeCreditsSnapshot,
  writeSettings,
} from "../src/store.mjs";
import { classifyFlowPage, extractCreditCandidates } from "../src/flow.mjs";
import {
  checkCreditAffordability,
  creditsExhaustionSummary,
  detectInsufficientCreditsText,
  estimateMinimumCredits,
} from "../src/credits.mjs";
import {
  buildEditUrlFromTile,
  durationToSliderIndex,
  extractStandaloneProgressPercents,
  matchDownloadMenuItem,
  parseCreditsFromText,
  resolveImageModelLabel,
  resolveModelLabel,
  resolveThinkingLabels,
} from "../src/driver.mjs";
import {
  cancelJob,
  configureSettings,
  getStatus,
  pollIntervalMs,
  submitOrRunJob,
} from "../src/worker.mjs";
import { handleRpcRequest } from "../src/mcp.mjs";

function makeTempConfig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "google-flow-mcp-test-"));
  const cfg = getConfig({
    GOOGLE_FLOW_WORKER_HOME: dir,
    GOOGLE_FLOW_CDP_PORT: "9299",
  });
  return { dir, cfg };
}

test("config enforces loopback CDP host, isolated runtime paths, and max_running bounds", () => {
  const { dir, cfg } = makeTempConfig();
  try {
    assert.equal(cfg.cdpHost, "127.0.0.1");
    assert.equal(cfg.cdpPort, 9299);
    assert.equal(cfg.maxRunning, 2);
    assert.equal(clampMaxRunning(0), 1);
    assert.equal(clampMaxRunning(99), 5);
    assert.ok(cfg.profileDir.startsWith(dir));
    assert.throws(() => getConfig({ GOOGLE_FLOW_CDP_HOST: "0.0.0.0" }), /non-loopback/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("chrome launch args enable isolated --app window and anti-throttling", () => {
  const { dir, cfg } = makeTempConfig();
  try {
    const args = buildChromeArgs(cfg);
    assert.ok(args.includes(`--user-data-dir=${cfg.profileDir}`));
    assert.ok(args.includes("--app=https://flow.google.com/"));
    assert.ok(args.includes("--remote-debugging-address=127.0.0.1"));
    assert.ok(args.includes("--remote-debugging-port=9299"));
    assert.ok(args.includes("--disable-background-timer-throttling"));
    assert.ok(args.includes("--disable-backgrounding-occluded-windows"));
    assert.ok(args.includes("--disable-renderer-backgrounding"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("JobStore handles idempotent request_id dedup, crash recovery to unconfirmed, and cascade credit drain", () => {
  const { dir, cfg } = makeTempConfig();
  try {
    writeSettings(cfg, { defaultProjectUrl: "https://flow.google.com/project/abc" });
    assert.equal(readSettings(cfg).defaultProjectUrl, "https://flow.google.com/project/abc");

    const store = new JobStore(cfg);
    const reqA = { kind: "video", prompt: "test A", duration: 10, resolution: "720p", count: 1 };
    const j1 = store.createJob({
      kind: "video",
      prompt: "test A",
      request: reqA,
      requestId: "req-alpha-1",
      estimatedCredits: 30,
    });
    // Same request_id + same payload returns same job idempotently
    const j1Dup = store.createJob({
      kind: "video",
      prompt: "test A",
      request: reqA,
      requestId: "req-alpha-1",
      estimatedCredits: 30,
    });
    assert.equal(j1Dup.id, j1.id);

    // Same request_id + different payload throws
    assert.throws(
      () =>
        store.createJob({
          kind: "video",
          prompt: "different prompt",
          request: { ...reqA, prompt: "different prompt" },
          requestId: "req-alpha-1",
          estimatedCredits: 30,
        }),
      /different parameters/
    );

    // Crash recovery transitions starting/sending -> unconfirmed (never auto-resent!)
    store.updateJob(j1.id, { state: "sending" });
    const j2 = store.createJob({
      kind: "video",
      prompt: "queued expensive",
      estimatedCredits: 45,
    });
    const j3 = store.createJob({
      kind: "image",
      prompt: "queued free image",
      estimatedCredits: 0,
    });
    const recovered = store.recoverInterrupted();
    assert.equal(recovered, 1);
    assert.equal(store.getJob(j1.id).state, "unconfirmed");
    assert.equal(
      recommendedClientAction(store.getJob(j1.id)),
      "inspect_flow_do_not_resend"
    );

    // Cascade fail-fast drains unaffordable queued video job (need 45 > 10) while keeping 0-credit image job!
    const drained = store.failUnaffordableQueuedJobs(10, "1月1日00:00");
    assert.equal(drained.length, 1);
    assert.equal(drained[0].id, j2.id);
    assert.equal(store.getJob(j2.id).state, "error");
    assert.match(store.getJob(j2.id).error, /^credits_exhausted:/);
    assert.equal(
      recommendedClientAction(store.getJob(j2.id)),
      "top_up_or_wait_for_credits_reset"
    );
    assert.equal(store.getJob(j3.id).state, "queued");
    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("credit monitor fails fast at enqueue time when credits.json balance is insufficient", async () => {
  const { dir, cfg } = makeTempConfig();
  try {
    writeCreditsSnapshot(cfg, {
      credits: 12,
      reset_text: "1月1日00:00",
      plan_tier: "ULTRA",
    });
    assert.equal(readCreditsSnapshot(cfg).credits, 12);

    // 10s 720p Omni = 30 credits > 12 remaining -> immediate credits_exhausted fail-fast!
    await assert.rejects(
      () =>
        submitOrRunJob(cfg, "video", {
          prompt: "test fail-fast",
          model: "omni",
          resolution: "720p",
          duration: 10,
          count: 1,
          wait: false,
        }),
      (err) => {
        assert.equal(err.code, "credits_exhausted");
        assert.match(err.message, /need 30 Flow credits, only 12 remaining/);
        assert.ok(err.job_id);
        return true;
      }
    );

    // Verify the failed job was persisted cleanly in SQLite with error state
    const store = new JobStore(cfg);
    const jobs = store.listJobs(5);
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].state, "error");
    assert.match(jobs[0].error, /^credits_exhausted:/);
    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("credit estimation, exhaustion summary, and UI insufficient-credit detection work accurately", () => {
  assert.equal(estimateMinimumCredits({ kind: "video", model: "omni", resolution: "360p", duration: 10, count: 2 }), 20);
  assert.equal(estimateMinimumCredits({ kind: "video", model: "omni", resolution: "720p", duration: 8, count: 2 }), 48);
  assert.equal(estimateMinimumCredits({ kind: "image", model: "nano-banana-3", count: 4 }), 0);

  assert.ok(detectInsufficientCreditsText("抱歉，您的点数不足，请升级套餐"));
  assert.ok(detectInsufficientCreditsText("You do not have enough credits for this generation. Not enough credits."));
  assert.equal(detectInsufficientCreditsText("生成将消耗 3 个点数"), null);

  const zeroSnap = { credits: 0, reset_text: "1月1日00:00", fetched_at: Date.now() };
  assert.equal(creditsExhaustionSummary(zeroSnap).credits_exhausted, true);
  assert.equal(checkCreditAffordability(3, zeroSnap).affordable, false);
  assert.equal(checkCreditAffordability(0, zeroSnap).affordable, true);

  assert.equal(pollIntervalMs(1), 3000);
  assert.equal(pollIntervalMs(2), 4000);
  assert.equal(pollIntervalMs(5), 6000);
});

test("settings and cancelJob manage concurrency bounds and queued/running cancellation", async () => {
  const { dir, cfg } = makeTempConfig();
  try {
    const updated = configureSettings(cfg, { max_running: 4, max_credits: 150, cooldown_ms: 3000 });
    assert.equal(updated.max_running, 4);
    assert.equal(updated.max_credits, 150);
    assert.equal(updated.cooldown_ms, 3000);
    assert.throws(() => configureSettings(cfg, { max_running: 9 }), /between 1 and 5/);

    const store = new JobStore(cfg);
    const q = store.createJob({ kind: "video", prompt: "cancel me queued", estimatedCredits: 3 });
    const r = store.createJob({ kind: "video", prompt: "cancel me running", estimatedCredits: 3 });
    store.updateJob(r.id, { state: "running" });
    store.close();

    const cq = cancelJob(cfg, q.id);
    assert.equal(cq.state, "canceled");
    assert.equal(cq.error, "canceled_before_send");

    const crSoft = cancelJob(cfg, r.id);
    assert.equal(crSoft.state, "running");
    assert.equal(crSoft.cancel_requested, true);

    const crForce = cancelJob(cfg, r.id, { force: true });
    assert.equal(crForce.state, "canceled");
    assert.equal(crForce.error, "force_canceled");

    const st = await getStatus(cfg);
    assert.equal(st.max_running, 4);
    assert.equal(st.queue.canceled, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("driver helpers map duration slider, video/image models, thinking, credits, and download quality", () => {
  assert.equal(durationToSliderIndex(3), 0);
  assert.equal(durationToSliderIndex(8), 5);
  assert.equal(durationToSliderIndex(15), 12);
  assert.throws(() => durationToSliderIndex(2), /3\.\.15/);
  assert.throws(() => durationToSliderIndex(16), /3\.\.15/);

  assert.equal(resolveModelLabel("omni"), "Omni 1.2 Flash");
  assert.equal(resolveModelLabel("veo-lite"), "Veo 3.1 - Lite");
  assert.equal(resolveModelLabel("veo-lite-lp"), "Veo 3.1 - Lite [Lower Priority]");

  assert.equal(resolveImageModelLabel("nano-banana-3"), "Nano Banana 3");
  assert.equal(resolveImageModelLabel("nano-banana-2.1"), "Nano Banana 2.1");
  assert.equal(resolveImageModelLabel("nano-banana-2-lite"), "Nano Banana 2 Lite");
  assert.deepEqual(resolveThinkingLabels("high"), { zh: "高", en: "High" });

  const parsed = parseCreditsFromText("ULTRA\n25,000 个 Google Flow 点数\n重置时间：1月1日00:00");
  assert.equal(parsed.credits, 25000);
  assert.equal(parsed.plan_tier, "ULTRA");
  assert.equal(parsed.reset_text, "1月1日00:00");

  const videoMenu = [
    { text: "270p GIF 动画" },
    { text: "360p 原始尺寸" },
    { text: "720p 已高清重塑" },
  ];
  assert.equal(matchDownloadMenuItem(videoMenu, "original")?.text, "360p 原始尺寸");
  assert.equal(matchDownloadMenuItem(videoMenu, "720p")?.text, "720p 已高清重塑");
  assert.equal(matchDownloadMenuItem(videoMenu, "gif")?.text, "270p GIF 动画");

  const imageMenu = [
    { text: "2K 原始大小 (2K)" },
    { text: "4K 已高清重塑" },
    { text: "8K 已高清重塑" },
  ];
  assert.equal(matchDownloadMenuItem(imageMenu, "original")?.text, "2K 原始大小 (2K)");
  assert.equal(matchDownloadMenuItem(imageMenu, "4k")?.text, "4K 已高清重塑");
  assert.equal(matchDownloadMenuItem(imageMenu, "8k")?.text, "8K 已高清重塑");
});

test("classifyFlowPage distinguishes login, human verification, unusual activity, and authenticated states", () => {
  assert.equal(
    classifyFlowPage({ url: "https://accounts.google.com/v3/signin", title: "Sign in" }).auth_state,
    "needs_login"
  );
  assert.equal(
    classifyFlowPage({ url: "https://flow.google.com/about", title: "Google Flow" }).auth_state,
    "needs_login"
  );
  assert.equal(
    classifyFlowPage({
      url: "https://flow.google.com/",
      title: "Flow",
      bodySnippet: "Please verify you are human",
    }).auth_state,
    "human_verification"
  );
  assert.equal(
    classifyFlowPage({
      url: "https://flow.google.com/",
      title: "Flow",
      bodySnippet: "We detected unusual activity on your account",
    }).auth_state,
    "human_verification"
  );
  assert.equal(
    classifyFlowPage({ url: "https://flow.google.com/project/123", title: "Google Flow" }).auth_state,
    "authenticated"
  );
});

test("extractCreditCandidates parses formatted balances", () => {
  const res = extractCreditCandidates(["25,000 credits", "hello", "10,000"]);
  assert.equal(res.length, 2);
  assert.equal(res[0].number, 25000);
  assert.equal(res[1].number, 10000);
});

test("MCP JSON-RPC exposes all 14 v0.4.1 tools and serves status/settings/list", async () => {
  const { dir, cfg } = makeTempConfig();
  try {
    const init = await handleRpcRequest({ jsonrpc: "2.0", id: 1, method: "initialize" }, cfg);
    assert.equal(init.result.serverInfo.name, "google-flow-mcp");
    assert.equal(init.result.serverInfo.version, "0.4.1");
    assert.ok(init.result.instructions.includes("watch"));

    const list = await handleRpcRequest({ jsonrpc: "2.0", id: 2, method: "tools/list" }, cfg);
    const names = list.result.tools.map((t) => t.name);
    for (const expected of [
      "flow_health",
      "flow_credits",
      "flow_launch",
      "flow_generate_video",
      "flow_generate_image",
      "flow_animate_frames",
      "flow_status",
      "flow_result_by_id",
      "flow_cancel_job",
      "flow_settings",
      "flow_download_clip",
      "flow_list_jobs",
      "flow_inspect",
      "flow_stop",
    ]) {
      assert.ok(names.includes(expected), `Missing MCP tool: ${expected}`);
    }

    const st = await handleRpcRequest(
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "flow_status", arguments: {} } },
      cfg
    );
    const parsedSt = JSON.parse(st.result.content[0].text);
    assert.equal(parsedSt.max_running, 2);
    assert.equal(parsedSt.queue.total, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("buildEditUrlFromTile and extractStandaloneProgressPercents prevent video-tile and prompt-% bugs", () => {
  assert.equal(
    buildEditUrlFromTile(
      "https://flow.google.com/project/proj-123/chat/chat-456",
      "tile-uuid-789"
    ),
    "https://flow.google.com/project/proj-123/edit/tile-uuid-789"
  );
  assert.equal(buildEditUrlFromTile("https://flow.google.com/project/proj-123/chat/c", ""), null);
  assert.equal(buildEditUrlFromTile("https://flow.google.com/", "tile-1"), null);

  // Prompt text containing percentages (e.g. "85% opacity", "100% cotton") must NOT match as active progress!
  assert.deepEqual(
    extractStandaloneProgressPercents([
      "Keep 85% of skin visible with natural grain",
      "100% cotton fabric",
      "opacity: 85%",
      "50% discount banner",
    ]),
    []
  );
  // Real standalone Flow progress badges MUST match!
  assert.deepEqual(
    extractStandaloneProgressPercents(["42%", "生成中 67%", "Generating 15%", "0%", "99%"]),
    ["42%", "67%", "15%", "0%", "99%"]
  );
});
