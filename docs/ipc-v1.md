# Google Flow Worker — Local UDS HTTP IPC v1 Contract

- **Status**: Frozen (Stage 1)
- **IPC Version**: `"1"`
- **Transport**: HTTP/1.1 over local Unix Domain Socket (UDS) — **never TCP / LAN / public bind**
- **Runtime**: Zero-dependency Node.js >= 22.5 (`node:http`, `node:net`, `node:sqlite`)
- **Audience**: Stage 2 gateway clients (e.g., `gemini-worker-gateway`) and local automation callers

---

## 1. Architecture & Single-Writer Ownership

`google-flow-mcp worker` runs a single resident background process per runtime home directory:

1. **Exclusive lock (`runner.lock`, mode `0600`)**: Written atomically to a temp file and linked via POSIX `link(2)` (eliminating 0-byte lock TOCTOU windows). Stale lock reclamation is serialized under a `.reclaim` guard with inode re-verification and a 5s grace period for fresh files. On exit, the worker verifies the on-disk inode and PID still belong to itself before unlinking.
2. **In-process HTTP-over-UDS server (`worker.sock`, mode `0600`)**: Started immediately after acquiring `runner.lock` inside the same process that owns the SQLite queue (`queue.sqlite`) and serial Chrome CDP execution loop.
3. **Stale socket recovery**: Only after holding `runner.lock`, the worker calls `lstat` on `worker.sock` and refuses to touch any non-socket path (regular file, directory, or symlink). Only a confirmed Unix socket inode whose connect probe fails (`ECONNREFUSED`) is unlinked. If an active listener responds, startup aborts rather than clobbering it.
4. **Zero-TOCTOU permissions**: Parent directory is enforced at `0700` (excluding shared system temp roots); `process.umask(0o177)` wraps `server.listen(socketPath)` and `chmod(0o600)` is applied immediately on listen.
5. **Atomic shutdown cleanup**: On `SIGTERM`, `SIGINT`, or idle timeout exit, the worker wakes any active long-pollers, closes the HTTP server, verifies socket inode ownership before unlinking `worker.sock`, closes SQLite, and removes `runner.lock` only if still owned by this process.
6. **Lazy Chrome launch**: Starting the worker or serving read-only / enqueue endpoints (`ensure-worker`, `GET /v1/health`, `GET /v1/credits?refresh=0`, `GET /v1/jobs*`, `POST /v1/jobs/*`, `POST /v1/jobs/:id/cancel`) **never launches Chrome**. Dedicated Chrome (`127.0.0.1:9224`) is launched on demand only when executing live generation, download/export, or `GET /v1/credits?refresh=1`.

---

## 2. Socket Path & Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `GOOGLE_FLOW_WORKER_HOME` | `~/Library/Application Support/Google Flow Worker` | Isolated runtime directory (`0700`) holding `queue.sqlite`, `credits.json`, `settings.json`, `ready.json`, `runner.lock`, `chrome-profile/`, `downloads/`, `previews/`. |
| `GOOGLE_FLOW_WORKER_SOCK` | `<GOOGLE_FLOW_WORKER_HOME>/worker.sock` | Unix Domain Socket path (`0600`). Override for isolated testing. |
| `GOOGLE_FLOW_IDLE_EXIT_MS` | `600000` (10 minutes) | Idle timeout in milliseconds before the worker exits cleanly when there are **0 active/queued jobs**, **0 pending credits refreshes**, and **0 active UDS HTTP requests** (including long-polls). Set to `0` to disable idle exit. Also configurable via `settings.json` (`idle_exit_ms`). |
| `GOOGLE_FLOW_CDP_HOST` | `127.0.0.1` | Loopback-only CDP host (`127.0.0.1` or `localhost`). |
| `GOOGLE_FLOW_CDP_PORT` | `9224` | Dedicated isolated Chrome CDP port. |

> **macOS `sun_path` limit**: Unix domain socket paths on macOS are limited to 104 bytes. Keep custom `GOOGLE_FLOW_WORKER_SOCK` override paths short (e.g. `/tmp/gf-test-xxxx/w.sock`).

---

## 3. Worker Wakeup Protocol (`ensure-worker`)

Callers (such as a local gateway) should ensure the resident UDS worker is up before sending HTTP requests (or on `ENOENT` / `ECONNREFUSED` recovery):

```sh
google-flow-mcp ensure-worker
```

- **Latency**: `<200ms` cold start (spawns detached `worker` and polls `GET /v1/health` over UDS every 20ms); `<50ms` warm reuse.
- **No implicit Chrome launch**: Returns as soon as UDS `/v1/health` returns `200 OK`; does **not** launch or probe Chrome.
- **Concurrent safety**: Safe to invoke concurrently from multiple clients; only one worker wins `runner.lock`, and all callers receive the winning worker's PID and socket path.

### Success Response (stdout JSON, exit code `0`)

```json
{
  "ok": true,
  "pid": 48120,
  "socket_path": "~/Library/Application Support/Google Flow Worker/worker.sock",
  "ready": true,
  "reused": false,
  "ipc_version": "1"
}
```

### Failure Response (stdout JSON, exit code `1`)

```json
{
  "ok": false,
  "pid": null,
  "socket_path": "~/Library/Application Support/Google Flow Worker/worker.sock",
  "ready": false,
  "reused": false,
  "ipc_version": "1",
  "error": "worker_failed_to_start"
}
```

---

## 4. Transport Limits & Unified Error Contract

### Transport Rules
- All responses use `Content-Type: application/json; charset=utf-8` and `Cache-Control: no-store`.
- `POST` endpoints with request bodies require a JSON object (`{ ... }`). Empty bodies are permitted only on `POST /v1/jobs/:id/export` and `POST /v1/jobs/:id/cancel` (treated as `{}`).
- **Max request body size**: `262144` bytes (256 KiB). Oversized bodies fail immediately with HTTP `413` (`payload_too_large`) and `Connection: close`.
- **Timeouts**: `10s` header timeout, `15s` body read timeout; response timeout is disabled on the server to support `?wait_seconds=30` long-polling.
- **Error sanitization**: Error messages and `blocked_reason` strip stack traces, email addresses (`<redacted-email>`), `Authorization` headers (`Bearer`, `Basic`, `Digest`, `Token`), `Cookie` values, OAuth/API tokens, sensitive query parameters (`token`, `key`, `api_key`, `apikey`, `sig`, `signature`, `auth`, `cookie`, `session`, `secret`, `access_token`, `refresh_token`, `id_token`, `client_secret`), and local `/Users/<name>` / `/home/<name>` prefixes. Unhandled HTTP `500` responses always return `error.code = "internal_error"` with a generic message (never raw Node.js error codes or internal details).
- **Absolute local paths required**: All IPC file/directory inputs (`attachments`, `start_frame`, `end_frame`, `output_dir`) must be absolute paths (relative paths are rejected with `400 invalid_request` so requests never depend on the resident daemon's CWD).

### Unified Error Envelope

Every non-2xx response returns:

```json
{
  "ok": false,
  "error": {
    "code": "credits_exhausted",
    "message": "credits_exhausted: need 30 Flow credits, only 12 remaining (resets 1月1日00:00)",
    "retryable": false,
    "details": {
      "job_id": "a1b2c3d4e5f60718",
      "idempotent_replay": false,
      "required_credits": 30,
      "available_credits": 12,
      "credits_reset_text": "1月1日00:00"
    }
  }
}
```

### Error Code Table

| `error.code` | HTTP Status | `retryable` | Meaning & Gateway Handling |
| --- | :---: | :---: | --- |
| `invalid_json` | `400` | `false` | Empty required body or malformed JSON syntax. Fix request serialization. |
| `invalid_request` | `400` | `false` | Missing/invalid parameter, bad frame file path/extension, invalid query parameter (`limit`, `state`, `refresh`, `wait_seconds`). |
| `job_not_found` | `404` | `false` | Unknown `job_id` on `/v1/jobs/:id`, `/export`, or `/cancel`. |
| `not_found` | `404` | `false` | Unknown IPC route. |
| `method_not_allowed` | `405` | `false` | Unsupported HTTP method on a valid route (response includes `Allow` header). |
| `request_timeout` | `408` | `true` | Client stalled while sending request body (>15s). |
| `idempotency_conflict` | `409` | `false` | `request_id` already exists with different `kind` or parameters (`details.existing_job_id`). Generate a new `request_id`. |
| `busy` | `409` | `true` | `GET /v1/credits?refresh=1` rejected because worker has active/queued jobs or an in-flight UI transaction. `details.cached` contains the latest cached credits snapshot. |
| `payload_too_large` | `413` | `false` | Request body exceeds `262144` bytes (`details.max_bytes`). Pass local file paths, never inline base64 media. |
| `credit_cap_exceeded` | `422` | `false` | Estimated credit cost exceeds `max_credits` (`details.estimated_credits`, `details.max_credits`). |
| `unsupported_export` | `422` | `false` | Export target is not `done`, is itself an `export` job, has no matching `clip_index`, or requested `quality` is incompatible with source `kind` (`details.allowed_qualities`). |
| `credits_exhausted` | `429` | `false` | Cached credit balance is below estimated minimum cost (`details.job_id`, `details.required_credits`, `details.available_credits`, `details.credits_reset_text`). Do not retry until balance resets/tops up. |
| `flow_blocked` | `503` | `true` | Live Flow operation (`GET /v1/credits?refresh=1`) encountered sign-in, 2FA, reCAPTCHA, or unusual activity (`details.auth_state`, `details.blocked_reason`, `details.cached`). User must complete verification in the visible Flow window. |
| `internal_error` | `500` | `true` | Unexpected internal error; check worker logs. |

---

## 5. Idempotency Rules (`request_id`)

- Format: `^[a-zA-Z0-9._:-]{1,120}$` (optional on `POST /v1/jobs/video`, `/image`, `/animate`, and `/:id/export`).
- **Same `request_id` + identical normalized payload**:
  - Returns `202 Accepted` with `"idempotent_replay": true` and the original `job_id` (zero duplicate rows, zero duplicate Flow submissions).
  - If the original request failed fast with `credits_exhausted`, replay returns `429 credits_exhausted` with `details.idempotent_replay: true` and the original `details.job_id`.
- **Same `request_id` + different `kind` or parameters**:
  - Returns `409 Conflict` with `error.code = "idempotency_conflict"` and `error.details.existing_job_id`.
- **Never auto-resend `unconfirmed`**:
  - If a job enters `state: "unconfirmed"` (worker crashed or navigation timed out after clicking Generate), callers **must not** automatically submit a new `request_id`; inspect Flow first (`client_action: "inspect_flow_do_not_resend"`).

---

## 6. Endpoints Reference

### 6.1 `GET /v1/health`

Fast pure-memory / local-state health check (`<5ms`). Never connects to or launches Chrome.

**Response (`200 OK`)**

```json
{
  "ok": true,
  "ipc_version": "1",
  "worker_version": "0.4.1",
  "pid": 48120,
  "socket_path": "~/Library/Application Support/Google Flow Worker/worker.sock",
  "state": "idle",
  "active_count": 0,
  "queued_count": 0,
  "max_running": 2,
  "credits": 25000,
  "credits_reset_text": "1月1日00:00",
  "credits_fetched_at": 1798620000000,
  "credits_fetched_at_iso": "2026-12-30T11:20:00.000Z",
  "plan_tier": "ULTRA",
  "credits_exhausted": false,
  "credits_exhausted_reason": null,
  "blocked_reason": null,
  "uptime_ms": 18420
}
```

- `state`: `"idle" | "busy" | "blocked"` (`"busy"` whenever `active_count > 0`, `queued_count > 0`, a UI transaction is running, or a live credits refresh is in flight).
- HTTP status is always `200` when the IPC daemon is healthy; inspect `state`, `blocked_reason`, and `credits_exhausted` for Flow availability.

---

### 6.2 `GET /v1/credits`

Read cached or live Flow credit balance.

**Query Parameters**
- `refresh`: `"0"` (default, also `"false"`) reads `credits.json` without touching Chrome. `"1"` (also `"true"`) performs a serialized live UI credit check and writes `credits.json`.

**Response (`200 OK`)**

```json
{
  "ok": true,
  "refreshed": false,
  "source": "live",
  "credits": 25000,
  "credits_reset_text": "1月1日00:00",
  "plan_tier": "ULTRA",
  "fetched_at": 1798620000000,
  "fetched_at_iso": "2026-12-30T11:20:00.000Z",
  "credits_exhausted": false,
  "credits_exhausted_reason": null
}
```

When `credits.json` has not been populated yet, `source` is `"cache_empty"` and `credits` is `null`.

**Busy Avoidance Gate (`refresh=1` -> `409 Conflict`)**

If any job is `queued`/`starting`/`sending`/`running`/`downloading`, or a UI transaction / another credits refresh is already in flight, live refresh is skipped immediately so in-flight Flow UI work is never interrupted:

```json
{
  "ok": false,
  "error": {
    "code": "busy",
    "message": "Worker is busy with active or queued jobs; live credits refresh skipped to avoid interrupting UI transactions",
    "retryable": true,
    "details": {
      "worker_state": "busy",
      "active_count": 1,
      "queued_count": 0,
      "cached": {
        "refreshed": false,
        "source": "live",
        "credits": 25000,
        "credits_reset_text": "1月1日00:00",
        "plan_tier": "ULTRA",
        "fetched_at": 1798620000000,
        "fetched_at_iso": "2026-12-30T11:20:00.000Z",
        "credits_exhausted": false,
        "credits_exhausted_reason": null
      }
    }
  }
}
```

**Flow Blocked (`refresh=1` -> `503 Service Unavailable`)**

Returns `error.code = "flow_blocked"` with `details.auth_state` (`"needs_login" | "human_verification" | "unknown_page"`), `details.blocked_reason`, and `details.cached`.

---

### 6.3 `POST /v1/jobs/video`

Enqueue a direct `/video` generation job into SQLite and wake the worker loop.

**Request Body**

| Field | Type | Required | Default | Allowed / Constraints |
| --- | --- | :---: | --- | --- |
| `prompt` | `string` | Yes | — | Non-empty string. |
| `model` | `string` | No | `"omni"` | `omni` (`omni-1.2-flash`, `omni-flash`), `veo-lite` (`veo-3.1-lite`), `veo-lite-lp` (`veo-3.1-lite-lp`). |
| `aspect_ratio` | `string` | No | `"9:16"` | `"9:16"`, `"16:9"`. |
| `resolution` | `string` | No | `"720p"` | `"360p"` (1 credit/s on Omni), `"720p"` (3 credits/s on Omni). |
| `duration` | `integer` | No | `8` | `3..15` seconds. |
| `count` | `integer` | No | `1` | `1..4`. |
| `attachments` | `string[]` | No | `[]` | Up to 10 existing **absolute** local image file paths (`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.bmp`, `.heic`, `.heif`). |
| `download_quality` | `string` | No | `"original"` | `"original"`, `"gif"`, `"360p"`, `"720p"`, `"1080p"`, `"4k"`. |
| `max_credits` | `integer` | No | settings default (`100`) | `0..10000`. |
| `request_id` | `string` | No | `null` | Idempotency key matching `^[a-zA-Z0-9._:-]{1,120}$`. |
| `output_dir` | `string` | No | `<HOME>/downloads` | **Absolute** local output directory path. |
| `timeout_s` | `integer` | No | `300` | `30..600`. |
| `accept_upload_terms` | `boolean` | No | `true` | Auto-accept Flow upload terms modal when attaching reference images. |

**Example Request**

```json
{
  "prompt": "A serene misty mountain river at sunrise, cinematic slow drone dolly",
  "model": "omni",
  "aspect_ratio": "16:9",
  "resolution": "720p",
  "duration": 8,
  "count": 2,
  "download_quality": "original",
  "max_credits": 60,
  "request_id": "gw-vid-20261230-001",
  "output_dir": "/path/to/outputs"
}
```

**Response (`202 Accepted`)**

Returns `{ "ok": true, "idempotent_replay": false, ...FlowJob }` (see Section 7).

**Pre-enqueue Gates**
- `estimated_credits > max_credits` -> `422 credit_cap_exceeded`.
- Fresh cached `credits.json` (`<= 180s` old) has `credits < estimated_credits` -> persists audit job in `error` state and returns `429 credits_exhausted`.

---

### 6.4 `POST /v1/jobs/image`

Enqueue a direct `/image` generation job (Nano Banana 3 / 2.1 / 2 Lite).

**Request Body**

| Field | Type | Required | Default | Allowed / Constraints |
| --- | --- | :---: | --- | --- |
| `prompt` | `string` | Yes | — | Non-empty string. |
| `model` | `string` | No | `"nano-banana-3"` | `nano-banana-3` (`nb3`), `nano-banana-2.1` (`nb2.1`), `nano-banana-2-lite` (`nb2-lite`). |
| `aspect_ratio` | `string` | No | `"9:16"` | `1:1`, `16:9`, `9:16`, `4:3`, `3:4`, `3:2`, `2:3`, `4:5`, `5:4`, `21:9`, `4:1`, `8:1`, `1:4`, `1:8`. |
| `resolution` | `string` | No | `"2K"` | `"1K"`, `"2K"` (case-insensitive, normalized uppercase). |
| `thinking` | `string` | No | `"medium"` | `"low"`, `"medium"`, `"high"` (or `"低"`, `"中"`, `"高"`). |
| `count` | `integer` | No | `1` | `1..4`. |
| `attachments` | `string[]` | No | `[]` | Up to 10 existing local reference image paths. |
| `download_quality` | `string` | No | `"original"` | `"original"`, `"1k"`, `"2k"`, `"4k"`, `"8k"`. |
| `max_credits` | `integer` | No | settings default | `0..10000`. |
| `request_id` | `string` | No | `null` | Idempotency key. |
| `output_dir` | `string` | No | `<HOME>/downloads` | Local output directory path. |
| `timeout_s` | `integer` | No | `180` | `30..300`. |

**Response (`202 Accepted`)**

Returns `{ "ok": true, "idempotent_replay": false, ...FlowJob }`.

> **Credits note**: Nano Banana image models estimate `0` credits on Ultra plans (so cached `credits: 0` still permits 0-credit images, while paid models or live Flow UI exhaustion enforce `credits_exhausted`).

---

### 6.5 `POST /v1/jobs/animate`

Enqueue a direct `/animate` start-frame (and optional end-frame) video job.

**Request Body**

| Field | Type | Required | Default | Allowed / Constraints |
| --- | --- | :---: | --- | --- |
| `start_frame` | `string` | Yes | — | Existing regular **absolute** local image file path with allowed image extension (`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.bmp`, `.heic`, `.heif`). |
| `end_frame` | `string` | No | `null` | Optional existing regular **absolute** local image file path with allowed image extension. |
| `prompt` | `string` | No | `"Smooth natural cinematic motion transitioning cleanly between frames."` | Optional motion prompt. |
| `model` | `string` | No | `"omni"` | `omni`, `veo-lite`, `veo-lite-lp`. |
| `aspect_ratio` | `string` | No | `"9:16"` | `"9:16"`, `"16:9"`. |
| `resolution` | `string` | No | `"720p"` | `"360p"`, `"720p"`. |
| `duration` | `integer` | No | `8` | `3..15` seconds. |
| `count` | `integer` | No | `1` | `1..4`. |
| `download_quality` | `string` | No | `"original"` | `"original"`, `"gif"`, `"360p"`, `"720p"`, `"1080p"`, `"4k"`. |
| `max_credits` | `integer` | No | settings default | `0..10000`. |
| `request_id` | `string` | No | `null` | Idempotency key. |
| `output_dir` | `string` | No | `<HOME>/downloads` | Local output directory path. |
| `timeout_s` | `integer` | No | `300` | `30..600`. |

**Response (`202 Accepted`)**

Returns `{ "ok": true, "idempotent_replay": false, ...FlowJob }`. Invalid or missing frame files / disallowed extensions fail fast with `400 invalid_request`.

---

### 6.6 `POST /v1/jobs/:id/export`

Enqueue a **secondary high-resolution / upscaled export** for a completed Flow job (`kind: "video" | "image" | "animate"`).

Exports execute as first-class `kind: "export"` jobs strictly inside the worker's **serial Chrome CDP scheduler loop** — never concurrently with another export, poll, submit, or live credits check.

**Request Body** (empty body allowed; defaults to `{ "clip_index": 0, "quality": "original" }`)

| Field | Type | Required | Default | Allowed / Constraints |
| --- | --- | :---: | --- | --- |
| `clip_index` | `integer` | No | `0` | `0..16`, must be `< source_job.clip_urls.length`. |
| `quality` | `string` | No | `"original"` | Video/Animate: `gif`, `original`, `360p`, `720p`, `1080p`, `4k`. Image: `original`, `1k`, `2k`, `4k`, `8k`. |
| `request_id` | `string` | No | `null` | Idempotency key. |
| `output_dir` | `string` | No | `<HOME>/downloads` | Local output directory path. |

**Validation Errors**
- Source `:id` missing -> `404 job_not_found`.
- Source job not in `"done"` state, is itself `kind: "export"`, `clip_index` out of range, or `quality` incompatible with `source_job.kind` -> `422 unsupported_export`.

**Response (`202 Accepted`)**

```json
{
  "ok": true,
  "idempotent_replay": false,
  "job_id": "9f8e7d6c5b4a3210",
  "kind": "export",
  "state": "queued",
  "progress": null,
  "queue_position": 1,
  "request_id": "exp-4k-001",
  "estimated_credits": 0,
  "provider_meta": {
    "provider": "google_flow",
    "kind": "export",
    "model": "Omni 1.2 Flash",
    "aspect_ratio": "16:9",
    "resolution": "4k",
    "duration_s": 8,
    "count": 1,
    "download_quality": "4k",
    "clip_urls": ["https://flow.google.com/project/proj-1/edit/tile-1"],
    "source_job_id": "a1b2c3d4e5f60718",
    "source_kind": "video",
    "clip_index": 0,
    "quality": "4k"
  },
  "outputs": [],
  "videos": [],
  "images": [],
  "previews": [],
  "exports": [],
  "error": null,
  "error_code": null,
  "blocked_reason": null,
  "client_action": "watch_or_wait",
  "timestamps": {
    "created_at": 1798620100000,
    "created_at_iso": "2026-12-30T11:21:40.000Z",
    "updated_at": 1798620100000,
    "updated_at_iso": "2026-12-30T11:21:40.000Z",
    "last_activity_at": 1798620100000,
    "last_activity_at_iso": "2026-12-30T11:21:40.000Z"
  }
}
```

**Completion Behavior**
- Poll or long-poll `GET /v1/jobs/<export_job_id>?wait_seconds=30`.
- When `state === "done"`, `outputs[0]` (and `videos[0]` or `images[0]`) contains the exported file `path`, `filename`, `bytes`, `sha256`, `width`, `height`, `codec`, `duration_s`, `mime_type`, `quality`, `selected_option`, `clip_url`, and `preview_path` (with `previews[]` populated when a preview exists).
- The worker also appends the completed export entry to `source_job.exports` so inspecting `GET /v1/jobs/<source_job_id>` reflects all completed secondary exports.

---

### 6.7 `GET /v1/jobs/:id`

Retrieve full job state in milliseconds, with optional long-polling.

**Query Parameters**
- `wait_seconds`: Optional number in `0..30` (default `0`). Values outside `0..30` return `400 invalid_request`.
  - Returns immediately if the job is already in a terminal state (`done`, `error`, `canceled`, `unconfirmed`) or if `blocked_reason` is active.
  - Otherwise waits up to `wait_seconds` for a terminal transition or blocker event, waking in `<5ms` on in-process state changes (with a `250ms` fallback check for external CLI updates).
  - **Client disconnect cleanup**: If the client closes/aborts the connection early, all timers and waiter listeners are immediately released (zero leak).

**Response (`200 OK`)**

```json
{
  "ok": true,
  "job_id": "a1b2c3d4e5f60718",
  "kind": "video",
  "state": "done",
  "progress": "100%",
  "queue_position": null,
  "request_id": "gw-vid-20261230-001",
  "estimated_credits": 24,
  "credits_after": 24976,
  "credits_remaining": 24976,
  "credits_reset_text": "1月1日00:00",
  "cancel_requested": false,
  "provider_meta": {
    "provider": "google_flow",
    "kind": "video",
    "model": "Omni 1.2 Flash",
    "model_input": "omni",
    "aspect_ratio": "16:9",
    "resolution": "720p",
    "duration_s": 8,
    "thinking": null,
    "count": 1,
    "download_quality": "original",
    "chat_url": "https://flow.google.com/project/proj-1/chat/chat-1",
    "clip_urls": ["https://flow.google.com/project/proj-1/edit/tile-1"],
    "source_job_id": null,
    "source_kind": null,
    "clip_index": null,
    "quality": null
  },
  "outputs": [
    {
      "index": 0,
      "kind": "video",
      "path": "/path/to/outputs/flow_a1b2c3d4e5f60718_1.mp4",
      "filename": "flow_a1b2c3d4e5f60718_1.mp4",
      "mime_type": "video/mp4",
      "bytes": 6291456,
      "sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      "width": 1280,
      "height": 720,
      "codec": "h264",
      "duration_s": 8.0,
      "quality": "original",
      "selected_option": "720p 原始尺寸",
      "clip_url": "https://flow.google.com/project/proj-1/edit/tile-1",
      "preview_path": "/path/to/previews/flow_a1b2c3d4e5f60718_1_2x2.png"
    }
  ],
  "videos": [
    {
      "index": 0,
      "kind": "video",
      "path": "/path/to/outputs/flow_a1b2c3d4e5f60718_1.mp4",
      "filename": "flow_a1b2c3d4e5f60718_1.mp4",
      "mime_type": "video/mp4",
      "bytes": 6291456,
      "sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      "width": 1280,
      "height": 720,
      "codec": "h264",
      "duration_s": 8.0,
      "quality": "original",
      "selected_option": "720p 原始尺寸",
      "clip_url": "https://flow.google.com/project/proj-1/edit/tile-1",
      "preview_path": "/path/to/previews/flow_a1b2c3d4e5f60718_1_2x2.png"
    }
  ],
  "images": [],
  "previews": [
    {
      "index": 0,
      "path": "/path/to/previews/flow_a1b2c3d4e5f60718_1_2x2.png",
      "source_path": "/path/to/outputs/flow_a1b2c3d4e5f60718_1.mp4",
      "width": 1280,
      "height": 720,
      "codec": "h264",
      "duration_s": 8.0
    }
  ],
  "exports": [],
  "error": null,
  "error_code": null,
  "blocked_reason": null,
  "client_action": "inspect_generated_media",
  "timestamps": {
    "created_at": 1798620000000,
    "created_at_iso": "2026-12-30T11:20:00.000Z",
    "updated_at": 1798620045000,
    "updated_at_iso": "2026-12-30T11:20:45.000Z",
    "last_activity_at": 1798620045000,
    "last_activity_at_iso": "2026-12-30T11:20:45.000Z"
  }
}
```

---

### 6.8 `POST /v1/jobs/:id/cancel`

Cancel a queued or running job.

**Request Body** (optional; empty body defaults to `{ "force": false }`)

```json
{
  "force": false
}
```

**Semantics**
- `queued`: Immediately transitions to `state: "canceled"`, `error: "canceled_before_send"` (0 credits spent).
- `starting` / `sending` / `running` / `downloading`:
  - `force: false`: Sets `cancel_requested: true`; worker cancels safely on the next poll step (`error: "canceled_by_user"`).
  - `force: true`: Immediately marks `state: "canceled"`, `error: "force_canceled"`, freeing the concurrency slot (note: remote Google Flow generation already started is not rolled back).
- Terminal states (`done`, `error`, `canceled`, `unconfirmed`): Idempotent no-op, returns current job (`200 OK`).

**Response (`200 OK`)**

Returns `{ "ok": true, ...FlowJob }`.

---

### 6.9 `GET /v1/jobs`

List recent jobs and aggregate queue counts.

**Query Parameters**
- `limit`: Optional integer `1..100` (default `20`).
- `state`: Optional filter (`queued`, `starting`, `sending`, `running`, `downloading`, `done`, `error`, `canceled`, `unconfirmed`).
- `kind`: Optional filter (`video`, `image`, `animate`, `export`).

**Response (`200 OK`)**

```json
{
  "ok": true,
  "summary": {
    "total": 4,
    "active": 1,
    "queued": 1,
    "done": 2,
    "canceled": 1
  },
  "jobs": [
    { "...": "FlowJob object" }
  ]
}
```

---

## 7. Job State Machine

| State | Terminal? | Description |
| --- | :---: | --- |
| `queued` | No | Persisted in SQLite, waiting for serial dispatch / export slot. |
| `starting` | No | Worker claimed job and is preparing the Flow chat composer. |
| `sending` | No | Generate button clicked; awaiting Flow `/chat/<uuid>` binding. |
| `running` | No | Bound to a Flow chat URL; worker polls progress round-robin. |
| `downloading` | No | Flow finished rendering (or running an `export` job); downloading media to disk. |
| `done` | Yes | Outputs saved locally and verified. |
| `error` | Yes | Failed (`credits_exhausted`, `credit_cap_exceeded`, `stalled_timeout`, `download_failed`, `unsupported_export`, `export_failed`, `export_interrupted_retryable`, etc.). |
| `canceled` | Yes | Canceled before send (`canceled_before_send`), while running (`canceled_by_user`), or forcefully (`force_canceled`). |
| `unconfirmed` | Yes | Interrupted after clicking Generate (`runner_interrupted_check_flow` / `chat_bind_unconfirmed`). **Never auto-resend.** |

---

## 8. Security & Compatibility Invariants

1. **No TCP listener**: IPC binds exclusively to a local Unix Domain Socket (`0600`) inside a `0700` directory.
2. **No Chrome / auth bypass**: All generation, export, and live credit reads execute through the isolated Chrome `--app` profile via loopback CDP (`127.0.0.1:9224`). Never reads daily Chrome cookies, never calls undocumented Google RPCs, never bypasses login/2FA/reCAPTCHA.
3. **Serial Chrome UI ownership**: Only the single process holding `runner.lock` interacts with Flow UI; `export` jobs and `credits?refresh=1` execute strictly serially with zero concurrent page interference.
4. **100% Backwards Compatibility**: Existing `google-flow-mcp mcp` (all 14 stdio MCP tools) and all existing CLI subcommands remain unchanged and share the same SQLite store and worker daemon.

---

## 9. Stage 2 Gateway Integration Notes

- **Connection sequence**: Attempt HTTP/1.1 request over `worker.sock` (with `Host: localhost`). On `ENOENT` or `ECONNREFUSED`, run `google-flow-mcp ensure-worker` once, verify `ok === true && ready === true`, and retry the UDS request.
- **Polling strategy**: Use `GET /v1/jobs/:id?wait_seconds=25` in a loop rather than tight 1s polling to minimize syscalls and get `<5ms` completion wakeup; cancel the HTTP request immediately if the upstream caller disconnects.
- **Credits polling**: Use `GET /v1/credits` (cached) for frequent UI/health display; call `GET /v1/credits?refresh=1` only when idle and handle `409 busy` gracefully by falling back to `error.details.cached`.
