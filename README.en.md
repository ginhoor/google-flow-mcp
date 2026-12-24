# google-flow-mcp

[中文文档](README.md)

A **zero-dependency** Node.js (>=22.5, built-in `WebSocket` + `node:sqlite`) local MCP server and isolated Chrome `--app` background worker for **Google Flow** (`flow.google.com`).

Drive Google Flow's direct **`/video` (Omni 1.2 Flash / Veo 3.1 Lite)**, **`/image` (Nano Banana 3)**, **`/animate` (start/end frame transitions)**, and **server-side 720p / 1080p / 4K / 8K upscaled exports** straight from Antigravity, Claude Code, Claude Desktop, Cursor, or Codex—spending your monthly **Google Flow credits** without touching Gemini App or Antigravity 5-hour/weekly quotas.

> [!WARNING]
> **Terms of Service & Account Risk Notice**
>
> Google Flow does not offer a public developer API and is protected by reCAPTCHA and Google's Terms of Service. Any unofficial browser automation carries non-zero policy/rate-limit risk if abused. This project is strictly intended for **personal, single-account, low-frequency local productivity**—it enforces serial cooldown pacing, live `max_credits` caps, and **never bypasses login, 2FA, or CAPTCHA challenges** (pausing with `blocked` for manual handling in the visible window). For 100% official SLA / production workloads, use the official **Gemini Developer API** (`gemini-omni-1.2-flash` / Veo) with your monthly Google AI Studio credits.

## Key Features

- **Isolated Chrome `--app` Window (PWA-like UX without sharing daily Chrome)**: Uses a dedicated `--user-data-dir` (`~/Library/Application Support/Google Flow Worker/chrome-profile`), loopback-only CDP (`127.0.0.1:9224`), and anti-throttling flags so you can leave it behind other windows or on macOS Space 2 with zero focus stealing, zero OS file pickers, and zero clipboard interference.
- **Direct Slash Modes (Skip Agent)**:
  - `flow_generate_video` (`/video`): `omni` (`Omni 1.2 Flash`), `veo-lite`, `veo-lite-lp`; `9:16` / `16:9`; `360p` / `720p`; `3–15s`; `x1–x4`; silent reference image uploads; automatic `ffmpeg` 2×2 keyframe preview grids.
  - `flow_generate_image` (`/image`): `nano-banana-3` / `2.1` / `2-lite`; 14 aspect ratios; `1K` / `2K` base + `4K` / `8K` upscaled download; `low` / `medium` / `high` thinking levels.
  - `flow_animate_frames` (`/animate`): start frame + optional end frame animation.
  - `flow_download_clip`: re-download or upscale any past job by `job_id` or `clip_url`.
- **Zero `npm install`**: Built purely on Node.js >= 22.5 stdlib (`WebSocket`, `node:sqlite`, `fetch`, `node:test`).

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
2. Verify live credit balance:
   ```sh
   google-flow-mcp credits
   ```
3. Print your MCP config snippet anytime:
   ```sh
   google-flow-mcp print-mcp-config
   ```

## License

MIT
