import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getConfig } from "../src/config.mjs";
import { buildChromeArgs } from "../src/chrome.mjs";
import { JobStore, readSettings, writeSettings } from "../src/store.mjs";
import { classifyFlowPage, extractCreditCandidates } from "../src/flow.mjs";
import {
  durationToSliderIndex,
  matchDownloadMenuItem,
  parseCreditsFromText,
  resolveImageModelLabel,
  resolveModelLabel,
  resolveThinkingLabels,
} from "../src/driver.mjs";
import { handleRpcRequest } from "../src/mcp.mjs";

function makeTempConfig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "google-flow-mcp-test-"));
  const cfg = getConfig({
    GOOGLE_FLOW_WORKER_HOME: dir,
    GOOGLE_FLOW_CDP_PORT: "9299",
  });
  return { dir, cfg };
}

test("config enforces loopback CDP host and isolated runtime paths", () => {
  const { dir, cfg } = makeTempConfig();
  try {
    assert.equal(cfg.cdpHost, "127.0.0.1");
    assert.equal(cfg.cdpPort, 9299);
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

test("JobStore & settings persist clip URLs, credits, and project URL", () => {
  const { dir, cfg } = makeTempConfig();
  try {
    writeSettings(cfg, { defaultProjectUrl: "https://flow.google.com/project/abc" });
    assert.equal(readSettings(cfg).defaultProjectUrl, "https://flow.google.com/project/abc");

    const store = new JobStore(cfg);
    const job = store.createJob({
      kind: "image",
      model: "Nano Banana 3",
      resolution: "2K",
      durationS: null,
      prompt: "test image",
      estimatedCredits: 0,
    });
    assert.equal(job.state, "queued");
    assert.equal(job.kind, "image");
    assert.equal(job.estimated_credits, 0);

    const updated = store.updateJob(job.id, {
      state: "done",
      credits_after: 25000,
      clip_urls_json: JSON.stringify(["https://flow.google.com/project/abc/edit/img1"]),
      output_paths_json: JSON.stringify(["/tmp/out.png"]),
      preview_path: "/tmp/out.png",
    });
    assert.equal(updated.state, "done");
    assert.equal(updated.credits_after, 25000);
    assert.deepEqual(updated.clip_urls, ["https://flow.google.com/project/abc/edit/img1"]);
    store.close();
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

test("MCP JSON-RPC exposes all 10 v0.3.0 tools and serves flow_list_jobs", async () => {
  const { dir, cfg } = makeTempConfig();
  try {
    const init = await handleRpcRequest({ jsonrpc: "2.0", id: 1, method: "initialize" }, cfg);
    assert.equal(init.result.serverInfo.name, "google-flow-mcp");
    assert.equal(init.result.serverInfo.version, "0.3.0");

    const list = await handleRpcRequest({ jsonrpc: "2.0", id: 2, method: "tools/list" }, cfg);
    const names = list.result.tools.map((t) => t.name);
    for (const expected of [
      "flow_health",
      "flow_credits",
      "flow_launch",
      "flow_generate_video",
      "flow_generate_image",
      "flow_animate_frames",
      "flow_download_clip",
      "flow_list_jobs",
      "flow_inspect",
      "flow_stop",
    ]) {
      assert.ok(names.includes(expected), `Missing MCP tool: ${expected}`);
    }

    const jobs = await handleRpcRequest(
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "flow_list_jobs", arguments: {} } },
      cfg
    );
    const parsed = JSON.parse(jobs.result.content[0].text);
    assert.equal(parsed.summary.total, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
