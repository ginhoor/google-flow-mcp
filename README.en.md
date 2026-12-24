# google-flow-mcp

[中文文档](README.md)

A **zero-dependency** Node.js (>=22.5, built-in `WebSocket` + `node:sqlite`) local MCP server, bounded parallel queue scheduler, and isolated Chrome `--app` background worker for **Google Flow** (`flow.google.com`).

Drive Google Flow's direct **`/video` (Omni 1.2 Flash / Veo 3.1 Lite)**, **`/image` (Nano Banana 3)**, **`/animate` (start/end frame transitions)**, and **server-side 720p / 1080p / 4K / 8K upscaled exports** straight from Antigravity, Claude Code, Claude Desktop, Cursor, or Codex—spending your monthly **Google Flow credits** without touching Gemini App or Antigravity 5-hour/weekly quotas.

> [!WARNING]
> **Terms of Service & Account Risk Notice**
>
> Google Flow does not offer a public developer API and is protected by reCAPTCHA and Google's Terms of Service. Any unofficial browser automation carries non-zero policy/rate-limit risk if abused. This project is strictly intended for **personal, single-account, low-frequency local productivity**—it enforces conservative concurrency (`max_running` 1–5, default 2), serial pacing cooldowns, live `max_credits` caps, immediate `credits_exhausted` fail-fast, and **never bypasses login, 2FA, or CAPTCHA challenges** (pausing with `blocked` for manual handling in the visible window). For 100% official SLA / production workloads, use the official **Gemini Developer API** (`gemini-omni-1.2-flash` / Veo) with your monthly Google AI Studio credits.

## Key Features (v0.4.0)

- **4-Layer Credit Monitoring & Immediate Fail-Fast (`credits_exhausted`)**: Persists live `credits.json`, fails unaffordable requests immediately at enqueue time (`<5ms`), cascade-fails unaffordable queued jobs before dispatch, verifies Flow's live `"will cost N credits"` before clicking Generate, and catches live UI insufficient-credit banners immediately.
- **Gemini-Worker-Style Single-Window Parallel Queue**:
  - Auto-spawned single-owner background worker (`runner.lock`, auto-exits after 10 min idle) backed by SQLite WAL + idempotent `request_id` deduplication.
  - Each concurrent job binds its own isolated `/project/<pid>/chat/<uuid>` inside the single `--app` window (default `max_running = 2`, range `1..5`), polled fairly via round-robin cursor.
  - Crash recovery invariant: interrupted `starting`/`sending` jobs transition to `unconfirmed` (never auto-resent); `running` jobs are seamlessly re-adopted.
  - Non-blocking parallel dispatch (`wait: false` / `--no-wait`) + zero-token `google-flow-mcp watch <job_ids...> --all` + `flow_status` / `flow_result_by_id` / `flow_cancel_job` / `flow_settings`.
- **Direct Slash Modes (Skip Agent)**: `/video` (Omni 1.2 Flash / Veo 3.1 Lite), `/image` (Nano Banana 3, 14 aspect ratios, 4K/8K export), `/animate` (start + end frame), plus `flow_download_clip` server-side upscaling and automatic `ffmpeg` 2×2 keyframe previews.
- **Zero `npm install`**: Pure Node.js >= 22.5 stdlib.

## Quick Install (macOS)

```sh
git clone https://github.com/ginhoor/google-flow-mcp.git
cd google-flow-mcp
./scripts/install.sh --register-antigravity --install-skill
# Or for Claude Code:
# ./scripts/install.sh --register-claude-code
```

1. Launch the isolated Flow window and sign in once:
   ```sh
   google-flow-mcp launch --focus
   ```
2. Verify live credits & health:
   ```sh
   google-flow-mcp credits && google-flow-mcp health
   ```
3. Run parallel jobs and watch cleanly:
   ```sh
   google-flow-mcp settings --max-running 3
   google-flow-mcp video --no-wait --resolution 360p --duration 8 --quality 720p --prompt "..."
   google-flow-mcp watch <job_id_1> <job_id_2> --all
   ```

## License

MIT
