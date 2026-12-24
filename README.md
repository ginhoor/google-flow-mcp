# google-flow-mcp

[English](README.en.md)

**零第三方依赖（Node 24 原生 `WebSocket` + `node:sqlite` + CDP）的 Google Flow 本地 MCP 服务、多对话并发调度队列与后台独立 Chrome `--app` 托管器。**

把 **Google Flow**（`flow.google.com`）的 **Omni 1.2 Flash 视频生成、Nano Banana 3 生图、首尾帧动画 `/animate`、以及 720p / 1080p / 4K / 8K 高清重塑导出** 直接接入你的 **Antigravity / Claude Code / Claude Desktop / Cursor / Codex**，后台静默运行、不抢前台窗口、不占剪贴板，**专花 Google AI Ultra / Pro 每月自带的 Google Flow 点数，完全不碰 Gemini App 与 Antigravity 的 5 小时 / 周额度**。

---

> [!WARNING]
> **合规与账号风控声明（使用前请务必阅读）**
>
> - Google Flow 目前**没有公开官方 API**，本项目通过 Chrome DevTools Protocol (CDP) 驱动你本机已手动登录的正版 Chrome 独立窗口实现个人效率辅助，**属于非官方网页自动化方案**。
> - Google Flow 页面受 **reCAPTCHA** 与 Google《服务条款》保护。任何网页自动化工具都**无法保证 0% 风控风险**——高频连打、多账号池化、商业转售或尝试绕过人机校验均可能导致异常活动限制、Flow 访问受限或账号风险。
> - 本项目内置严格护栏：**仅限本机单账号个人自用**、保守并发上限（默认 `max_running = 2`，硬上限 `5`）、串行提交冷却抖动、扣点上限门禁（`max_credits`）、**实时额度监控立即失败**，且**绝不绕过登录 / 2FA / reCAPTCHA**（遇到校验自动 `blocked` 并转人工手点）。
> - 如果你的场景要求 **100% 官方 SLA 与绝对零封号风险**，请优先领取 Google AI Ultra 自带的每月 Google AI Studio / Cloud API 抵用金，直接调用官方 **Gemini Developer API（`gemini-omni-1.2-flash` / Veo）**。

---

## 为什么做这个工具？

| 入口 | 消耗的额度池 | 实测感受 |
| --- | --- | --- |
| Gemini 桌面端 / 网页端生视频 | **Gemini App 5h + 周额度** | 几条 10s 视频就能打掉近一半 5h 窗口，会挤占日常对话与深度调研额度 |
| **Google Flow（本工具）** | **月度专属 Google Flow 点数**（Ultra 20x 为 `25,000 点/月 + 50 点/日`；Ultra 5x 为 `10,000 点/月`；Pro 为 `1,000 点/月`） | **与 Gemini App / Antigravity 5h 与周额度完全隔离**；Omni 1.2 Flash 360p 仅 `1 点/秒`、720p `3 点/秒`，Nano Banana 3 生图 Ultra 档实测 **`0 点`** |

---

## 核心架构特性（v0.4.0）

1. **四层实时额度监控与立即失败（`credits_exhausted`）**：
   - 自动维护持久化 `credits.json` 快照（活跃时每 60s 与每次任务完成自动刷新，并在 `flow_health` / `flow_status` 实时暴露 `credits` 与 `credits_exhausted`）。
   - **入队前即刻拦截**：余额不足时 `<5ms` 直接失败并返回 `credits_exhausted`，不把任务堆进队列空等。
   - **调度前拦截 + 级联清理**：余额不足时立即将所有超出剩余点数的排队任务批量快速失败（`0` 点数任务不受影响）。
   - **提交前实读核验 + 运行期横幅检测**：点击生成前核对 Flow 面板实时 `"生成将消耗 N 个点数"`（同时校验 `max_credits` 与剩余余额），运行期如出现“点数不足 / not enough credits”立即刷新余额并快速失败。
2. **复刻 `gemini-worker-mcp` 的单窗口多对话并发队列引擎**：
   - **后台单所有权调度器（`google-flow-mcp worker`）**：按需自动拉起、`runner.lock` 单例保护、空闲 10 分钟自动优雅退出；SQLite WAL 持久化任务队列，支持 `request_id` 幂等去重。
   - **真并行零串单**：每个并发任务在同一个独立 Chrome `--app` 窗口内通过 `发起新对话` 绑定专属 `/project/<pid>/chat/<uuid>` URL（默认 `max_running = 2`，可通过 `flow_settings` 在 `1–5` 之间调节），轮询游标公平推进、互不串图不饿死。
   - **崩溃安全状态机**：`starting` / `sending` 阶段若进程异常中断，重启自动置为 `unconfirmed`（**严禁自动重发造成重复扣点**）；`running` 在途任务热重启后自动无缝续接下载。
   - **零 Token 并发守望**：支持 `wait: false`（CLI `--no-wait`）非阻塞批量派单，搭配 `google-flow-mcp watch <id1> <id2> --all` 阻塞守望，完成后一次取回全部结果。
3. **伪 PWA 独立窗口，后台满速零干扰**：
   - 独立 `--user-data-dir`（`~/Library/Application Support/Google Flow Worker/chrome-profile`）+ `--app=https://flow.google.com/` + 防后台降频参数，和日常 Chrome **完全隔离进程与 Cookie**，后台静默传图与落盘，**不抢鼠标键盘、不抢前台焦点、不碰剪贴板、不污染 `~/Downloads`**。
4. **跳过智能体，直达三大原生指令 + 省点重塑工作流**：
   - `/video`：**Omni 1.2 Flash** / **Veo 3.1 - Lite**（`9:16` / `16:9`、`360p` / `720p`、`3–15 秒`、`x1–x4`、参考图强锁、自动 `ffmpeg` 2×2 关键帧预览图）
   - `/image`：**Nano Banana 3 / 2.1 / 2 Lite**（14 种宽高比、`1K` / `2K`、思考等级 `低 / 中 / 高`、`x1–x4`、参考图编辑与 `4K / 8K` 高清重塑）
   - `/animate`：**起始帧 + 可选结束帧** 双帧过渡动画
   - **省点实测**：`360p`（`1 点/秒`）抽卡 + 挑中后选 `720p 已高清重塑` 导出不额外扣点，成本仅直出 720p 的 1/3。

---

## 3 分钟快速安装（macOS）

### 前置依赖

- macOS 13+ 与正版 [Google Chrome](https://www.google.com/chrome/)
- Node.js >= 22.5（推荐 `brew install node`，零 `npm install`）
- 可选：`ffmpeg`（启用视频 2×2 关键帧预览图，推荐 `brew install ffmpeg`）

### 第一步：克隆并一键安装

```sh
git clone https://github.com/ginhoor/google-flow-mcp.git
cd google-flow-mcp

# 基础安装（单测 + 软链 ~/.local/bin/google-flow-mcp + 安装 /Applications/Google Flow Worker.app）
./scripts/install.sh

# 自动注册到 Antigravity 并安装 Skill：
./scripts/install.sh --register-antigravity --install-skill

# 如果你用 Claude Code：
./scripts/install.sh --register-claude-code
```

### 第二步：首次手动登录一次 Google Flow

```sh
google-flow-mcp launch --focus
# 或者直接双击 /Applications/Google Flow Worker.app
```

点击页面上的 **「使用 Google Flow 创建」** 并手动登录你的 Google 账号；进入工作台后，把该窗口**叠在底层或放到 macOS 独立桌面（Space 2）**即可（不要点黄色最小化或按 `Cmd+H`）。

验证实时点数与健康状态：

```sh
google-flow-mcp credits
google-flow-mcp health
```

### 第三步：接入你的 AI 客户端（MCP）

运行 `google-flow-mcp print-mcp-config` 即可输出本机精确配置：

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

---

## 全部 14 个 MCP 工具

| 工具名 | 作用 |
| --- | --- |
| `flow_health` | 检查独立 Chrome、CDP、登录态、实时点数缓存、`credits_exhausted` 与并发配置 |
| `flow_credits` | 读取实时（`refresh: true`）或缓存 Google Flow 点数、重置时间与会员档位 |
| `flow_launch` | 启动或唤出独立 Chrome `--app` Flow 窗口 |
| `flow_generate_video` | `/video` 直出视频（支持同步 `wait: true` 或异步并发 `wait: false` + `request_id`） |
| `flow_generate_image` | `/image` 直出图片（Nano Banana 3，14 种比例 + 4K/8K 导出，支持并发） |
| `flow_animate_frames` | `/animate` 首尾帧过渡动画（支持并发） |
| `flow_status` | 查看后台调度器状态、并发在途任务、排队深度、剩余点数或单个 `job_id` |
| `flow_result_by_id` | 读取异步任务结果与落盘文件（可选等待 `0–45s`） |
| `flow_cancel_job` | 立即取消排队任务（不扣点），或取消运行中任务（`force: true` 立即释放并发槽） |
| `flow_settings` | 动态读取/修改并发上限 `max_running`（`1..5`）、`max_credits` 与 `cooldown_ms` |
| `flow_download_clip` | 按 `job_id` 或 `clip_url` 重新下载或服务端高清重塑（`gif/original/720p/1080p/4k/8k`） |
| `flow_list_jobs` | 按状态筛选查询本地 SQLite 历史任务与点数消耗 |
| `flow_inspect` | 只读抓取当前页面控件结构，便于排查页面改版 |
| `flow_stop` | 仅通过 `127.0.0.1:9224` 关闭独立 Flow Chrome 实例（绝不影响日常浏览器） |

---

## 并发批跑与 CLI 示例

```sh
# 1. 调整并发上限（默认 2，硬上限 5）
google-flow-mcp settings --max-running 3 --max-credits 120

# 2. 异步并发提交多条任务（毫秒级返回 job_id，额度不足直接 credits_exhausted 报错）
J1=$(google-flow-mcp video --no-wait --request-id shot-01 \
  --model omni --aspect-ratio 9:16 --resolution 360p --duration 8 --quality 720p \
  --attach /path/to/ref1.png --prompt "Shot 1 prompt" | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).job_id)')

J2=$(google-flow-mcp video --no-wait --request-id shot-02 \
  --model omni --aspect-ratio 9:16 --resolution 360p --duration 8 --quality 720p \
  --attach /path/to/ref2.png --prompt "Shot 2 prompt" | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).job_id)')

# 3. 零 Token 阻塞守望全部并发任务完成
google-flow-mcp watch "$J1" "$J2" --all

# 4. 单条同步生成（Nano Banana 3 2K -> 4K 导出，Ultra 档 0 点数）
google-flow-mcp image \
  --model nano-banana-3 --aspect-ratio 3:4 --resolution 2K --thinking medium --quality 4k \
  --prompt "Minimalist ceramic pour-over coffee on sunlit oak desk, 35mm film grain"

# 5. 首尾帧双帧动画（/animate）
google-flow-mcp animate \
  --start-frame /path/to/frame_start.png --end-frame /path/to/frame_end.png \
  --model omni --aspect-ratio 9:16 --resolution 360p --duration 5 --quality 720p \
  --prompt "Smooth natural camera motion transitioning cleanly between start and end frame"

# 6. 取消排队任务或查看实时队列状态
google-flow-mcp status
google-flow-mcp cancel <job_id>
```

---

## 运行目录与环境变量

所有运行态文件均隔离保存在 `~/Library/Application Support/Google Flow Worker/`（可通过 `GOOGLE_FLOW_WORKER_HOME` 自定义）：

- `chrome-profile/` — 独立 Flow Chrome Profile（与日常浏览器隔离）
- `downloads/` & `previews/` — 落盘成片与 `ffmpeg` 2×2 预览图
- `queue.sqlite` — 本地 SQLite WAL 任务队列与台账
- `credits.json` & `ready.json` — 实时点数快照与调度器健康状态
- `runner.lock` & `runner.log` — 后台单所有权调度器锁与运行日志
- `settings.json` — 默认项目 URL 与 `max_running` / `max_credits` / `cooldown_ms`

## License

MIT
