#!/usr/bin/env node
import os from "node:os";
import path from "node:path";
import { getConfig } from "../src/config.mjs";
import { launchDedicatedChrome, stopDedicatedChrome } from "../src/chrome.mjs";
import { healthCheck, inspectPage } from "../src/flow.mjs";
import { downloadClip, getFlowCredits } from "../src/driver.mjs";
import {
  cancelJob,
  configureSettings,
  ensureWorkerRunning,
  getResultById,
  getStatus,
  runWorkerLoop,
  submitOrRunJob,
  watchJobs,
} from "../src/worker.mjs";
import { withPageCDP } from "../src/cdp.mjs";
import { JobStore, readCreditsSnapshot } from "../src/store.mjs";
import { runMcpStdio } from "../src/mcp.mjs";

const cfg = getConfig();
const [cmd = "health", ...rest] = process.argv.slice(2);

function parseFlags(argv) {
  const opts = { attachments: [], positional: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("-")) {
      opts.positional.push(a);
      continue;
    }
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${a}`);
      return argv[++i];
    };
    switch (a) {
      case "--prompt":
        opts.prompt = next();
        break;
      case "--attach":
        opts.attachments.push(next());
        break;
      case "--start-frame":
        opts.start_frame = next();
        break;
      case "--end-frame":
        opts.end_frame = next();
        break;
      case "--model":
        opts.model = next();
        break;
      case "--aspect-ratio":
        opts.aspect_ratio = next();
        break;
      case "--resolution":
        opts.resolution = next();
        break;
      case "--thinking":
        opts.thinking = next();
        break;
      case "--duration":
        opts.duration = Number.parseInt(next(), 10);
        break;
      case "--count":
        opts.count = Number.parseInt(next(), 10);
        break;
      case "--quality":
      case "--download-quality":
        opts.download_quality = next();
        opts.quality = opts.download_quality;
        break;
      case "--output-dir":
        opts.output_dir = next();
        break;
      case "--max-credits":
        opts.max_credits = Number.parseInt(next(), 10);
        break;
      case "--max-running":
        opts.max_running = Number.parseInt(next(), 10);
        break;
      case "--cooldown-ms":
        opts.cooldown_ms = Number.parseInt(next(), 10);
        break;
      case "--idle-exit-ms":
        opts.idle_exit_ms = Number.parseInt(next(), 10);
        break;
      case "--timeout":
        opts.timeout_s = Number.parseInt(next(), 10);
        break;
      case "--wait":
        opts.wait_seconds = Number.parseInt(next(), 10);
        break;
      case "--no-wait":
        opts.wait = false;
        break;
      case "--all":
        opts.wait_all = true;
        break;
      case "--request-id":
        opts.request_id = next();
        break;
      case "--job-id":
        opts.job_id = next();
        break;
      case "--clip-url":
        opts.clip_url = next();
        break;
      case "--clip-index":
        opts.clip_index = Number.parseInt(next(), 10);
        break;
      case "--state":
        opts.state = next();
        break;
      case "--cached":
        opts.cached = true;
        break;
      case "--force":
        opts.force = true;
        break;
      case "--focus":
        opts.focus = true;
        break;
      default:
        throw new Error(`Unknown flag: ${a}`);
    }
  }
  return opts;
}

async function main() {
  switch (cmd) {
    case "mcp":
      runMcpStdio(cfg);
      return;
    case "worker":
      await runWorkerLoop(cfg);
      return;
    case "ensure-worker": {
      const opts = parseFlags(rest);
      const timeoutMs =
        opts.timeout_s !== undefined && Number.isFinite(opts.timeout_s)
          ? opts.timeout_s * 1000
          : 6000;
      const res = await ensureWorkerRunning(cfg, { timeoutMs });
      console.log(
        JSON.stringify(
          {
            ok: Boolean(res.ok),
            pid: res.pid ?? null,
            socket_path: res.socket_path || cfg.socketPath,
            ready: Boolean(res.ready),
            reused: Boolean(res.reused),
            ipc_version: res.ipc_version || "1",
            ...(res.error ? { error: res.error } : {}),
          },
          null,
          2
        )
      );
      if (!res.ok) process.exitCode = 1;
      return;
    }
    case "launch": {
      const opts = parseFlags(rest);
      console.log(
        JSON.stringify(await launchDedicatedChrome(cfg, { focus: Boolean(opts.focus) }), null, 2)
      );
      return;
    }
    case "health": {
      console.log(JSON.stringify(await healthCheck(cfg), null, 2));
      return;
    }
    case "credits": {
      const opts = parseFlags(rest);
      const data = opts.cached
        ? readCreditsSnapshot(cfg) || { credits: null, source: "cache_empty" }
        : await getFlowCredits(cfg);
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    case "video": {
      const opts = parseFlags(rest);
      console.log(JSON.stringify(await submitOrRunJob(cfg, "video", opts), null, 2));
      return;
    }
    case "image": {
      const opts = parseFlags(rest);
      console.log(JSON.stringify(await submitOrRunJob(cfg, "image", opts), null, 2));
      return;
    }
    case "animate": {
      const opts = parseFlags(rest);
      console.log(JSON.stringify(await submitOrRunJob(cfg, "animate", opts), null, 2));
      return;
    }
    case "status": {
      const opts = parseFlags(rest);
      const jobId = opts.job_id || opts.positional[0] || null;
      console.log(JSON.stringify(await getStatus(cfg, jobId), null, 2));
      return;
    }
    case "result": {
      const opts = parseFlags(rest);
      const jobId = opts.job_id || opts.positional[0];
      if (!jobId) throw new Error("Usage: google-flow-mcp result <job_id> [--wait <0..45>]");
      console.log(
        JSON.stringify(
          await getResultById(cfg, jobId, { waitSeconds: opts.wait_seconds ?? 15 }),
          null,
          2
        )
      );
      return;
    }
    case "watch": {
      const opts = parseFlags(rest);
      const ids = opts.positional.length > 0 ? opts.positional : opts.job_id ? [opts.job_id] : [];
      if (ids.length === 0) {
        throw new Error("Usage: google-flow-mcp watch <job_id...> [--all] [--timeout <sec>]");
      }
      console.log(
        JSON.stringify(
          await watchJobs(cfg, ids, {
            waitAll: Boolean(opts.wait_all),
            timeoutS: opts.timeout_s || 600,
          }),
          null,
          2
        )
      );
      return;
    }
    case "cancel": {
      const opts = parseFlags(rest);
      const jobId = opts.job_id || opts.positional[0];
      if (!jobId) throw new Error("Usage: google-flow-mcp cancel <job_id> [--force]");
      console.log(JSON.stringify(cancelJob(cfg, jobId, { force: Boolean(opts.force) }), null, 2));
      return;
    }
    case "settings": {
      const opts = parseFlags(rest);
      console.log(
        JSON.stringify(
          configureSettings(cfg, {
            max_running: opts.max_running,
            max_credits: opts.max_credits,
            cooldown_ms: opts.cooldown_ms,
            idle_exit_ms: opts.idle_exit_ms,
          }),
          null,
          2
        )
      );
      return;
    }
    case "download": {
      const opts = parseFlags(rest);
      console.log(
        JSON.stringify(
          await downloadClip(cfg, {
            jobId: opts.job_id || opts.positional[0] || null,
            clipUrl: opts.clip_url || null,
            clipIndex: opts.clip_index ?? 0,
            quality: opts.quality || "original",
            outputDir: opts.output_dir || cfg.downloadsDir,
          }),
          null,
          2
        )
      );
      return;
    }
    case "inspect": {
      console.log(JSON.stringify(await inspectPage(cfg), null, 2));
      return;
    }
    case "screenshot": {
      const outPath = path.resolve(rest[0] || path.join(cfg.previewsDir, "flow-screen.png"));
      await withPageCDP(cfg.cdpBaseUrl, (cdp) => cdp.captureScreenshot(outPath));
      console.log(JSON.stringify({ screenshot: outPath }, null, 2));
      return;
    }
    case "jobs": {
      const opts = parseFlags(rest);
      const store = new JobStore(cfg);
      console.log(
        JSON.stringify(
          { summary: store.summary(), jobs: store.listJobs(20, opts.state || null) },
          null,
          2
        )
      );
      store.close();
      return;
    }
    case "print-mcp-config": {
      const binPath = path.join(os.homedir(), ".local", "bin", "google-flow-mcp");
      console.log(
        JSON.stringify(
          {
            mcpServers: {
              google_flow: {
                command: binPath,
                args: ["mcp"],
                disabled: false,
                timeoutSeconds: 600,
              },
            },
          },
          null,
          2
        )
      );
      return;
    }
    case "stop": {
      console.log(JSON.stringify(await stopDedicatedChrome(cfg), null, 2));
      return;
    }
    default:
      console.error(
        "Usage: google-flow-mcp <mcp|worker|ensure-worker|launch [--focus]|health|credits [--cached]|video|image|animate|status [job_id]|result <job_id>|watch <job_ids...> [--all]|cancel <job_id> [--force]|settings|download|inspect|screenshot [path]|jobs|print-mcp-config|stop>"
      );
      process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(
    JSON.stringify({ error: err.message, code: err.code || null, job_id: err.job_id || null }, null, 2)
  );
  process.exitCode = 1;
});
