import readline from "node:readline";
import { getConfig } from "./config.mjs";
import { launchDedicatedChrome, stopDedicatedChrome } from "./chrome.mjs";
import { healthCheck, inspectPage } from "./flow.mjs";
import {
  animateFrames,
  downloadClip,
  generateImage,
  generateVideo,
  getFlowCredits,
} from "./driver.mjs";
import { JobStore } from "./store.mjs";

export const SERVER_INFO = {
  name: "google-flow-mcp",
  version: "0.3.0",
};

export const TOOLS = [
  {
    name: "flow_health",
    description:
      "Check the isolated Google Flow Chrome --app background worker (CDP reachability, login/blocker state, and local SQLite queue summary).",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "flow_credits",
    description:
      "Read the live Google Flow credit balance, monthly reset timestamp, and subscription tier from the isolated Flow workspace without affecting Gemini App or Antigravity quotas.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "flow_launch",
    description:
      "Start (or reuse) the isolated Google Flow Chrome --app background window on 127.0.0.1:9224 without touching your daily Chrome profile.",
    inputSchema: {
      type: "object",
      properties: {
        focus: {
          type: "boolean",
          description:
            "Bring the isolated Flow window to the foreground (for one-time manual sign-in or browsing). Defaults to false.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "flow_generate_video",
    description:
      "Generate video in Google Flow direct /video mode (skipping the Flow agent) using Google Flow credits, with silent background reference-image upload, credit safety guard, MP4 download, and 2x2 keyframe preview.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Video prompt text." },
        attachments: {
          type: "array",
          items: { type: "string" },
          description: "Optional local reference image paths uploaded silently in the background.",
        },
        model: {
          type: "string",
          enum: ["omni", "veo-lite", "veo-lite-lp"],
          default: "omni",
          description: "omni (Omni 1.2 Flash), veo-lite (Veo 3.1 - Lite), or veo-lite-lp (Lower Priority).",
        },
        aspect_ratio: { type: "string", enum: ["9:16", "16:9"], default: "9:16" },
        resolution: {
          type: "string",
          enum: ["360p", "720p"],
          default: "720p",
          description: "Base generation resolution (360p = 1 credit/s, 720p = 3 credits/s for Omni 1.2 Flash).",
        },
        duration: { type: "integer", minimum: 3, maximum: 15, default: 8 },
        count: { type: "integer", minimum: 1, maximum: 4, default: 1 },
        download_quality: {
          type: "string",
          enum: ["original", "gif", "360p", "720p", "1080p", "4k"],
          default: "original",
          description: "Export/upscale quality to download once generated.",
        },
        output_dir: { type: "string", description: "Optional local output directory." },
        max_credits: { type: "integer", minimum: 0, maximum: 1000, default: 100 },
        timeout_s: { type: "integer", minimum: 30, maximum: 600, default: 300 },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
  },
  {
    name: "flow_generate_image",
    description:
      "Generate images in Google Flow direct /image mode (Nano Banana 3 / 2.1 / 2 Lite, 0 credits on Ultra, supports 1K/2K base and 4K/8K upscale download).",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Image prompt text." },
        attachments: {
          type: "array",
          items: { type: "string" },
          description: "Optional local reference images for image-to-image editing or style guidance.",
        },
        model: {
          type: "string",
          enum: ["nano-banana-3", "nano-banana-2.1", "nano-banana-2-lite"],
          default: "nano-banana-3",
        },
        aspect_ratio: {
          type: "string",
          default: "9:16",
          description: "Any Flow image aspect ratio: 1:1, 16:9, 9:16, 4:3, 3:4, 3:2, 2:3, 4:5, 5:4, 21:9, 4:1, 8:1, 1:4, 1:8.",
        },
        resolution: { type: "string", enum: ["1K", "2K"], default: "2K" },
        thinking: {
          type: "string",
          enum: ["low", "medium", "high"],
          default: "medium",
          description: "Reasoning depth for Nano Banana 3 (low / medium / high).",
        },
        count: { type: "integer", minimum: 1, maximum: 4, default: 1 },
        download_quality: {
          type: "string",
          enum: ["original", "1k", "2k", "4k", "8k"],
          default: "original",
        },
        output_dir: { type: "string" },
        max_credits: { type: "integer", minimum: 0, maximum: 1000, default: 100 },
        timeout_s: { type: "integer", minimum: 30, maximum: 300, default: 180 },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
  },
  {
    name: "flow_animate_frames",
    description:
      "Generate start-frame (and optional end-frame) animated video in Google Flow direct /animate mode.",
    inputSchema: {
      type: "object",
      properties: {
        start_frame: { type: "string", description: "Local path to the start frame image (required)." },
        end_frame: { type: "string", description: "Optional local path to the end frame image." },
        prompt: {
          type: "string",
          description: "Optional motion prompt describing the camera or subject transition.",
        },
        model: { type: "string", enum: ["omni", "veo-lite", "veo-lite-lp"], default: "omni" },
        aspect_ratio: { type: "string", enum: ["9:16", "16:9"], default: "9:16" },
        resolution: { type: "string", enum: ["360p", "720p"], default: "720p" },
        duration: { type: "integer", minimum: 3, maximum: 15, default: 8 },
        count: { type: "integer", minimum: 1, maximum: 4, default: 1 },
        download_quality: {
          type: "string",
          enum: ["original", "gif", "360p", "720p", "1080p", "4k"],
          default: "original",
        },
        output_dir: { type: "string" },
        max_credits: { type: "integer", minimum: 0, maximum: 1000, default: 100 },
        timeout_s: { type: "integer", minimum: 30, maximum: 600, default: 300 },
      },
      required: ["start_frame"],
      additionalProperties: false,
    },
  },
  {
    name: "flow_download_clip",
    description:
      "Download or upscale (video: gif/original/720p/1080p/4k; image: original/2k/4k/8k) a previously generated Google Flow asset by job_id or clip_url.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "Job ID returned by flow_generate_video / flow_generate_image / flow_animate_frames." },
        clip_url: { type: "string", description: "Direct Flow edit URL (/project/<pid>/edit/<cid>)." },
        clip_index: { type: "integer", minimum: 0, default: 0 },
        quality: {
          type: "string",
          enum: ["original", "gif", "360p", "720p", "1080p", "1k", "2k", "4k", "8k"],
          default: "original",
        },
        output_dir: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "flow_list_jobs",
    description: "List recent local Google Flow jobs, clip URLs, credit usage, and output paths from SQLite.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "flow_inspect",
    description: "Read-only snapshot of live Google Flow UI controls for diagnostics.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "flow_stop",
    description:
      "Cleanly close ONLY the dedicated Google Flow Chrome instance via its loopback CDP socket (never affects daily Chrome).",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
];

export async function handleRpcRequest(req, cfg = getConfig()) {
  const { id, method, params = {} } = req;

  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: params.protocolVersion || "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      },
    };
  }

  if (method === "notifications/initialized" || method === "ping") {
    return id === undefined ? null : { jsonrpc: "2.0", id, result: {} };
  }

  if (method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id,
      result: { tools: TOOLS },
    };
  }

  if (method === "tools/call") {
    const toolName = params.name;
    const args = params.arguments || {};
    try {
      let payload;
      switch (toolName) {
        case "flow_health":
          payload = await healthCheck(cfg);
          break;
        case "flow_credits":
          payload = await getFlowCredits(cfg);
          break;
        case "flow_launch":
          payload = await launchDedicatedChrome(cfg, { focus: Boolean(args.focus) });
          break;
        case "flow_generate_video":
          payload = await generateVideo(cfg, args);
          break;
        case "flow_generate_image":
          payload = await generateImage(cfg, args);
          break;
        case "flow_animate_frames":
          payload = await animateFrames(cfg, args);
          break;
        case "flow_download_clip":
          payload = await downloadClip(cfg, {
            jobId: args.job_id || null,
            clipUrl: args.clip_url || null,
            clipIndex: args.clip_index ?? 0,
            quality: args.quality || "original",
            outputDir: args.output_dir || cfg.downloadsDir,
          });
          break;
        case "flow_inspect":
          payload = await inspectPage(cfg);
          break;
        case "flow_list_jobs": {
          const store = new JobStore(cfg);
          const limit = Number.isInteger(args.limit) ? Math.min(Math.max(args.limit, 1), 100) : 20;
          payload = { jobs: store.listJobs(limit), summary: store.summary() };
          store.close();
          break;
        }
        case "flow_stop":
          payload = await stopDedicatedChrome(cfg);
          break;
        default:
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32601, message: `Unknown tool: ${toolName}` },
          };
      }
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
        },
      };
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [{ type: "text", text: JSON.stringify({ error: err.message }, null, 2) }],
        },
      };
    }
  }

  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}

export function runMcpStdio(cfg = getConfig()) {
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch (err) {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: `Parse error: ${err.message}` },
        }) + "\n"
      );
      return;
    }

    const reply = await handleRpcRequest(msg, cfg);
    if (reply) {
      process.stdout.write(JSON.stringify(reply) + "\n");
    }
  });
}
