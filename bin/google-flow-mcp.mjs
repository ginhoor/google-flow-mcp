#!/usr/bin/env node
import os from "node:os";
import path from "node:path";
import { getConfig } from "../src/config.mjs";
import { launchDedicatedChrome, stopDedicatedChrome } from "../src/chrome.mjs";
import { healthCheck, inspectPage } from "../src/flow.mjs";
import {
  animateFrames,
  downloadClip,
  generateImage,
  generateVideo,
  getFlowCredits,
} from "../src/driver.mjs";
import { withPageCDP } from "../src/cdp.mjs";
import { JobStore } from "../src/store.mjs";
import { runMcpStdio } from "../src/mcp.mjs";

const cfg = getConfig();
const [cmd = "health", ...rest] = process.argv.slice(2);

function parseFlags(argv) {
  const opts = { attachments: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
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
      case "--timeout":
        opts.timeout_s = Number.parseInt(next(), 10);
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
      console.log(JSON.stringify(await getFlowCredits(cfg), null, 2));
      return;
    }
    case "video": {
      const opts = parseFlags(rest);
      console.log(JSON.stringify(await generateVideo(cfg, opts), null, 2));
      return;
    }
    case "image": {
      const opts = parseFlags(rest);
      console.log(JSON.stringify(await generateImage(cfg, opts), null, 2));
      return;
    }
    case "animate": {
      const opts = parseFlags(rest);
      console.log(JSON.stringify(await animateFrames(cfg, opts), null, 2));
      return;
    }
    case "download": {
      const opts = parseFlags(rest);
      console.log(
        JSON.stringify(
          await downloadClip(cfg, {
            jobId: opts.job_id || null,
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
      const store = new JobStore(cfg);
      console.log(JSON.stringify({ summary: store.summary(), jobs: store.listJobs(20) }, null, 2));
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
        "Usage: google-flow-mcp <mcp|launch [--focus]|health|credits|video|image|animate|download|inspect|screenshot [path]|jobs|print-mcp-config|stop>"
      );
      process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(JSON.stringify({ error: err.message }, null, 2));
  process.exitCode = 1;
});
