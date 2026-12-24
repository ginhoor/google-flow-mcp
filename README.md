# google-flow-mcp

[English](README.en.md)

**零第三方依赖（Node 24 原生 `WebSocket` + `node:sqlite` + CDP）的 Google Flow 本地 MCP 服务与后台独立 Chrome `--app` 托管器。**

把 **Google Flow**（`flow.google.com`）的 **Omni 1.2 Flash 视频生成、Nano Banana 3 生图、首尾帧动画 `/animate`、以及 720p / 1080p / 4K / 8K 高清重塑导出** 直接接入你的 **Antigravity / Claude Code / Claude Desktop / Cursor / Codex**，后台静默运行、不抢前台窗口、不占剪贴板，**专花 Google AI Ultra / Pro 每月自带的 Google Flow 点数，完全不碰 Gemini App 与 Antigravity 的 5 小时 / 周额度**。

---

> [!WARNING]
> **合规与账号风控声明（使用前请务必阅读）**
>
> - Google Flow 目前**没有公开官方 API**，本项目通过 Chrome DevTools Protocol (CDP) 驱动你本机已手动登录的正版 Chrome 独立窗口实现个人效率辅助，**属于非官方网页自动化方案**。
> - Google Flow 页面受 **reCAPTCHA** 与 Google《服务条款》保护。任何网页自动化工具都**无法保证 0% 风控风险**——高频连打、多账号池化、商业转售或尝试绕过人机校验均可能导致异常活动限制、Flow 访问受限或账号风险。
> - 本项目内置严格护栏：**仅限本机单账号个人自用**、串行节流冷却、默认扣点上限门禁（`max_credits`）、**绝不绕过登录 / 2FA / reCAPTCHA**（遇到校验自动 `blocked` 并转人工手点）。
> - 如果你的场景要求 **100% 官方 SLA 与绝对零封号风险**，请优先领取 Google AI Ultra 自带的每月 Google AI Studio / Cloud API 抵用金，直接调用官方 **Gemini Developer API（`gemini-omni-1.2-flash` / Veo）**。

---

## 为什么做这个工具？

如果你订阅了 **Google AI Ultra（尤其是 20x 档）** 或 **Google AI Pro**，你可能遇到过这个痛点：

| 入口 | 消耗的额度池 | 实测感受 |
| --- | --- | --- |
| Gemini 桌面端 / 网页端生视频 | **Gemini App 5h + 周额度** | 几条 10s 视频就能打掉近一半 5h 窗口，会挤占日常对话与深度调研额度 |
| **Google Flow（本工具）** | **月度专属 Google Flow 点数**（Ultra 20x 为 `25,000 点/月 + 50 点/日`；Ultra 5x 为 `10,000 点/月`；Pro 为 `1,000 点/月`） | **与 Gemini App / Antigravity 5h 与周额度完全隔离**；Omni 1.2 Flash 360p 仅 `1 点/秒`、720p `3 点/秒`，Nano Banana 3 生图 Ultra 档实测 **`0 点`** |

### 核心特性

1. **伪 PWA 独立窗口，后台满速零干扰**：
   - 调用本机正版 Chrome，配合独立 `--user-data-dir`（`~/Library/Application Support/Google Flow Worker/chrome-profile`）与 `--app=https://flow.google.com/`，和日常 Chrome **完全隔离进程与 Cookie**。
   - 启用防后台降频参数，把窗口叠在底层或放到 macOS 独立桌面（Space 2），通过回环 `127.0.0.1:9224` 静默上传参考图（无系统弹窗）、生成并落盘（不污染 `~/Downloads`），**全程不抢鼠标键盘、不抢前台焦点、不碰剪贴板**。
2. **跳过智能体，直达三大原生命令**：
   - `/video`：**Omni 1.2 Flash** / **Veo 3.1 - Lite**（`9:16` / `16:9`、`360p` / `720p`、`3–15 秒`、`x1–x4`、参考图强锁、自动 `ffmpeg` 2×2 关键帧预览图）
   - `/image`：**Nano Banana 3 / 2.1 / 2 Lite**（14 种宽高比、`1K` / `2K`、思考等级 `低 / 中 / 高`、`x1–x4`、支持参考图编辑与 `4K / 8K` 高清重塑导出）
   - `/animate`：**起始帧 + 可选结束帧** 双帧过渡动画（完整支持 Omni / Veo 参数）
3. **省点工作流（实测有效）**：
   - 支持先用 `360p`（`1 点/秒`）低价多候选抽卡 → 看了自动生成的 **2×2 关键帧预览图** 后 → 只对胜出片段调用 `flow_download_clip(quality="720p")` 执行服务端 **720p 已高清重塑**（实测不额外扣点，成本直接降为直出 720p 的 1/3）。
4. **纯原生零依赖**：
   - 仅需 macOS + **Node.js >= 22.5**（内置 `WebSocket` 与 `node:sqlite`）+ **Google Chrome**；**零 `npm install`**，代码完全透明可审计。

---

## 3 分钟快速安装（macOS）

### 前置依赖

- macOS 13+ 与正版 [Google Chrome](https://www.google.com/chrome/)
- Node.js >= 22.5（推荐 `brew install node`）
- 可选：`ffmpeg`（用于自动生成视频 2×2 预览图，推荐 `brew install ffmpeg`）

### 第一步：克隆并一键安装

```sh
git clone https://github.com/ginhoor/google-flow-mcp.git
cd google-flow-mcp

# 基础安装（单测 + 软链 ~/.local/bin/google-flow-mcp + 安装 /Applications/Google Flow Worker.app）
./scripts/install.sh

# 如果你想顺便自动注册到 Antigravity 并安装 Skill：
./scripts/install.sh --register-antigravity --install-skill

# 如果你用 Claude Code，可加：
./scripts/install.sh --register-claude-code
```

> 请确保 `~/.local/bin` 在你的 `PATH` 中（可在 `~/.zshrc` 添加 `export PATH="$HOME/.local/bin:$PATH"`）。

### 第二步：首次手动登录一次 Google Flow

```sh
google-flow-mcp launch --focus
# 或者直接双击 /Applications/Google Flow Worker.app
```

在弹出的独立 Google Flow 窗口中点击 **「使用 Google Flow 创建」** 并手动登录你的 Google 账号。
登录进入主界面后，把该窗口**放到后台底层或独立桌面（Space 2）**即可（注意不要点黄色最小化按钮，也不要按 `Cmd+H` 隐藏）。

验证登录态与实时剩余点数：

```sh
google-flow-mcp credits
```

### 第三步：接入你的 AI 客户端（MCP）

运行 `google-flow-mcp print-mcp-config` 即可输出本机精确配置，按你使用的客户端贴入即可：

- **Antigravity**（`~/.gemini/config/mcp_config.json`）：
  ```json
  {
    "mcpServers": {
      "google_flow": {
        "command": "/Users/<your-user>/.local/bin/google-flow-mcp",
        "args": ["mcp"],
        "disabled": false,
        "timeoutSeconds": 600
      }
    }
  }
  ```
- **Claude Code**：
  ```sh
  claude mcp add google_flow -- "$HOME/.local/bin/google-flow-mcp" mcp
  ```
- **Claude Desktop / Cursor / Codex**：在对应 MCP 配置文件的 `mcpServers` 中填入上方同一段 `command` + `args: ["mcp"]` 即可（重启或新开会话生效）。

---

## 全部 10 个 MCP 工具

| 工具名 | 作用 |
| --- | --- |
| `flow_health` | 检查独立 Chrome、CDP 连接、登录/验证状态与本地队列统计 |
| `flow_credits` | 实时读取剩余 Google Flow 点数、重置时间与会员档位 |
| `flow_launch` | 启动或唤出独立 Chrome `--app` Flow 窗口（`focus: true` 可拉到前台手操） |
| `flow_generate_video` | `/video` 直出视频（Omni 1.2 Flash / Veo 3.1 Lite，支持参考图、3–15s、360p/720p、x1–x4、自动下载与 2×2 预览） |
| `flow_generate_image` | `/image` 直出图片（Nano Banana 3 / 2.1 / 2 Lite，支持 14 种比例、1K/2K、低/中/高思考深度、参考图编辑与 4K/8K 导出） |
| `flow_animate_frames` | `/animate` 首尾帧过渡动画（必选 `start_frame`，可选 `end_frame`） |
| `flow_download_clip` | 按 `job_id` 或 `clip_url` 重新下载或服务端高清重塑（视频：`gif/original/720p/1080p/4k`；图片：`original/2k/4k/8k`） |
| `flow_list_jobs` | 查询本地 SQLite 历史任务、点数消耗、编辑页链接与落盘路径 |
| `flow_inspect` | 只读抓取当前页面控件结构，便于排查页面改版 |
| `flow_stop` | 仅通过 `127.0.0.1:9224` 关闭独立 Flow Chrome 实例（绝不影响日常浏览器） |

---

## CLI 常用示例

```sh
# 1. 查询剩余 Google Flow 点数
google-flow-mcp credits

# 2. 低价抽卡：360p 8s x2（仅 16 点），自动下载 + 生成 2x2 预览图
google-flow-mcp video \
  --model omni --aspect-ratio 9:16 --resolution 360p --duration 8 --count 2 \
  --attach /path/to/start_frame.png \
  --prompt "Natural handheld smartphone shot in soft morning window light..."

# 3. 看了预览图后，对胜出的第 1 条（clip-index 0）导出 720p 高清重塑版
google-flow-mcp download --job-id <job_id> --clip-index 0 --quality 720p

# 4. Nano Banana 3 直出 2K 图片（Ultra 档 0 点数），并直接导出 4K
google-flow-mcp image \
  --model nano-banana-3 --aspect-ratio 3:4 --resolution 2K --thinking medium --quality 4k \
  --prompt "Minimalist ceramic pour-over coffee on sunlit oak desk, 35mm film grain"

# 5. 首尾帧双帧动画（/animate）
google-flow-mcp animate \
  --start-frame /path/to/frame_start.png \
  --end-frame /path/to/frame_end.png \
  --model omni --aspect-ratio 9:16 --resolution 360p --duration 5 --quality 720p \
  --prompt "Smooth natural camera push-in transitioning cleanly from start to end frame"
```

---

## 运行目录与环境变量

所有运行态文件均隔离保存在 `~/Library/Application Support/Google Flow Worker/`（可通过 `GOOGLE_FLOW_WORKER_HOME` 自定义）：

- `chrome-profile/` — 独立 Flow 浏览器 Profile（与日常 Chrome 隔离）
- `downloads/` — 下载的 MP4 / GIF / PNG / JPG 成片
- `previews/` — `ffmpeg` 自动生成的 2×2 关键帧预览图
- `queue.sqlite` — 本地任务台账（含 `job_id`、点数消耗与 `clip_url`）
- `settings.json` — 默认复用的 Flow 项目 URL

可选环境变量：
- `GOOGLE_FLOW_CDP_PORT`（默认 `9224`，仅允许回环 `127.0.0.1`）
- `GOOGLE_FLOW_MAX_CREDITS`（单次默认扣点上限 `100`）
- `GOOGLE_FLOW_COOLDOWN_MS`（连续提交最小冷却毫秒数，默认 `2500`）
- `GOOGLE_FLOW_CHROME_BIN`（自定义 Chrome 路径）

---

## 常见问题

1. **为什么不用 Chrome 原生「安装为 PWA」？**
   Chrome 原生 PWA 底层仍共享日常 Chrome 主进程与 Default Profile，既无法独立开 CDP 调试端口，关掉日常 Chrome 也会把后台任务连带杀掉；而独立 `--user-data-dir` + `--app` 窗口外观与 PWA 相同，但进程和 Cookie 彻底物理隔离。
2. **后台运行时可以最小化窗口吗？**
   不建议点黄色最小化或按 `Cmd+H` 隐藏（macOS 窗口遮蔽/隐藏仍可能影响渲染回调）。推荐把窗口**放在其他窗口最底层**或**拖到独立桌面 Space 2**，全程完全不打扰你正常办公。
3. **遇到登录过期或 reCAPTCHA 校验怎么办？**
   MCP 会立即返回 `blocked`（`needs_login` / `human_verification`），不会尝试绕过。双击 `/Applications/Google Flow Worker.app` 切到窗口手动点完，再继续调用即可。

## License

MIT
