---
name: google-flow-mcp
description: Generate videos (Omni 1.2 Flash / Veo 3.1 Lite), images (Nano Banana 3), start/end frame animations, and 720p/1080p/4K/8K upscaled exports via the local isolated Google Flow Chrome --app worker (`google_flow` MCP server), spending Google Flow monthly credits without consuming Gemini App or Antigravity 5-hour/weekly quotas.
---

# Google Flow Local MCP (`google_flow`)

Use the `google_flow` MCP server whenever the user asks to generate videos, images, or start/end frame animations using **Google Flow** (`flow.google.com`) credits rather than Gemini App 5-hour/weekly quotas.

## Available MCP Tools

- `flow_health` — verify isolated Chrome (`127.0.0.1:9224`), login state, and local SQLite queue.
- `flow_credits` — read live Google Flow credit balance, monthly reset time, and subscription tier.
- `flow_launch` — launch or focus the isolated Chrome `--app` Flow window (for one-time sign-in or manual review).
- `flow_generate_video` — direct `/video` mode (skips agent): supports `omni`, `veo-lite`, `veo-lite-lp`, `9:16` / `16:9`, `360p` / `720p`, `3..15s`, `x1..x4`, local reference `attachments`, `download_quality` (`original` / `720p` / `1080p` / `4k` / `gif`), and `max_credits`.
- `flow_generate_image` — direct `/image` mode (Nano Banana 3 / 2.1 / 2 Lite; 0 credits on Ultra): supports 14 aspect ratios, `1K` / `2K` base resolution, `low` / `medium` / `high` thinking, `x1..x4`, optional reference `attachments`, and `original` / `4k` / `8k` download.
- `flow_animate_frames` — direct `/animate` mode: animates from `start_frame` (required) to optional `end_frame` with full Omni/Veo video controls.
- `flow_download_clip` — download or server-side upscale (`720p` / `1080p` / `4k` / `8k` / `gif`) any previously generated asset by `job_id` or `clip_url`.
- `flow_list_jobs` / `flow_inspect` / `flow_stop`.

## Best Practices & Safety Boundaries

1. **Cost-efficient scouting workflow**: For multi-candidate video scouting, generate at `resolution: "360p"` (1 credit/s), inspect the generated 2×2 preview PNG, then call `flow_download_clip(job_id=..., quality="720p")` on winners (verified 0 extra credits for 360p → 720p upscale).
2. **Never bypass login or human verification**: If `flow_health` or any generation tool returns `needs_login` or `human_verification`, stop immediately and ask the user to sign in or complete verification inside `/Applications/Google Flow Worker.app`.
3. **Keep personal pacing conservative**: Always honor `max_credits`, avoid high-frequency automated loops, and review generated 2×2 preview grids before using assets in production.
