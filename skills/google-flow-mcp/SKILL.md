---
name: google-flow-mcp
description: Generate videos (Omni 1.2 Flash / Veo 3.1 Lite), images (Nano Banana 3), start/end frame animations, and 720p/1080p/4K/8K upscaled exports via the local isolated Google Flow Chrome --app worker (`google_flow` MCP server), with real-time credit fail-fast monitoring and Gemini-Worker-style bounded parallel queue scheduling.
---

# Google Flow Local MCP (`google_flow`)

Use the `google_flow` MCP server whenever the user asks to generate videos, images, or start/end frame animations using **Google Flow** (`flow.google.com`) monthly credits rather than Gemini App or Antigravity 5-hour/weekly quotas.

## Available MCP Tools (14)

- **Health & Credits**:
  - `flow_health` — check isolated Chrome (`127.0.0.1:9224`), auth state, cached Flow credits, `credits_exhausted`, `max_running`, and queue stats.
  - `flow_credits` — read live (or cached) Google Flow credit balance, monthly reset time, and subscription tier.
  - `flow_launch` / `flow_stop` — start/focus or cleanly stop ONLY the dedicated Flow Chrome window.
- **Generation (Supports Sync `wait: true` & Async Parallel `wait: false` + `request_id`)**:
  - `flow_generate_video` — `/video` direct mode (`omni`, `veo-lite`, `veo-lite-lp`; `9:16` / `16:9`; `360p` / `720p`; `3..15s`; `x1..x4`; local reference `attachments`; `download_quality`; `max_credits`).
  - `flow_generate_image` — `/image` direct mode (`nano-banana-3` / `2.1` / `2-lite`; 14 aspect ratios; `1K` / `2K`; `low` / `medium` / `high` thinking; `x1..x4`; `4k` / `8k` export).
  - `flow_animate_frames` — `/animate` direct mode (`start_frame` + optional `end_frame`).
- **Parallel Queue Control (Gemini Worker Pattern)**:
  - `flow_status` — inspect background worker scheduler, active parallel jobs, queue depth, and credit cache (or a single `job_id`).
  - `flow_result_by_id` — fetch completed downloads/previews for an async `job_id` (optional `wait_seconds: 0..45`).
  - `flow_cancel_job` — cancel queued job immediately (0 credits) or cancel running job (`force: true` frees stuck slot).
  - `flow_settings` — read/update live `max_running` (`1..5`, default `2`), `max_credits`, and `cooldown_ms`.
  - `flow_download_clip` / `flow_list_jobs` / `flow_inspect`.

## Parallel Batch & Safety Rules

1. **Zero-Token Parallel Dispatch**: When dispatching multiple jobs, call `flow_generate_video` / `flow_generate_image` / `flow_animate_frames` with `wait: false` and unique `request_id`, then arm zero-token `google-flow-mcp watch <id1> <id2> ... --all` in the shell, and read outputs via `flow_result_by_id`.
2. **Immediate Credit Fail-Fast**: If any tool returns `credits_exhausted` (`client_action: "top_up_or_wait_for_credits_reset"`), stop submitting paid tasks immediately; queued unaffordable jobs are automatically fast-failed rather than hanging.
3. **Never Resend `unconfirmed` Jobs**: If a job is `unconfirmed`, inspect Flow manually rather than re-submitting blindly.
4. **Never Bypass Auth/CAPTCHA**: On `needs_login` or `human_verification`, pause and ask the user to complete verification inside `/Applications/Google Flow Worker.app`.
5. **Cost-Saving Scouting**: Generate candidates at `360p` (1 credit/s), inspect 2×2 preview PNGs, then upscale winners via `flow_download_clip(quality="720p")` (verified 0 extra credits).
