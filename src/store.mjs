import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { clampMaxRunning, ensureRuntimeDirs } from "./config.mjs";

export const TERMINAL_STATES = new Set(["done", "error", "canceled", "unconfirmed"]);
export const ACTIVE_STATES = new Set(["queued", "starting", "sending", "running", "downloading"]);
export const ALL_JOB_STATES = new Set([...ACTIVE_STATES, ...TERMINAL_STATES]);
export const REQUEST_ID_RE = /^[a-zA-Z0-9._:-]{1,120}$/;

function writeJsonAtomic(filePath, obj) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

export function readSettings(cfg) {
  try {
    if (fs.existsSync(cfg.settingsPath)) {
      return JSON.parse(fs.readFileSync(cfg.settingsPath, "utf-8"));
    }
  } catch {}
  return {};
}

export function writeSettings(cfg, patch) {
  ensureRuntimeDirs(cfg);
  const cur = readSettings(cfg);
  const next = { ...cur, ...patch, updatedAt: new Date().toISOString() };
  if (next.max_running !== undefined) {
    next.max_running = clampMaxRunning(next.max_running);
  }
  writeJsonAtomic(cfg.settingsPath, next);
  return next;
}

export function getEffectiveSettings(cfg) {
  const saved = readSettings(cfg);
  return {
    defaultProjectUrl: saved.defaultProjectUrl || null,
    max_running: clampMaxRunning(saved.max_running ?? cfg.maxRunning),
    max_credits:
      Number.isInteger(saved.max_credits) && saved.max_credits >= 0
        ? saved.max_credits
        : cfg.maxCreditsPerJob,
    cooldown_ms:
      Number.isInteger(saved.cooldown_ms) && saved.cooldown_ms >= 0
        ? saved.cooldown_ms
        : cfg.cooldownMs,
    idle_exit_ms:
      Number.isInteger(saved.idle_exit_ms) && saved.idle_exit_ms >= 0
        ? saved.idle_exit_ms
        : cfg.idleExitMs,
  };
}

export function readReadySnapshot(cfg) {
  try {
    if (fs.existsSync(cfg.readyPath)) {
      return JSON.parse(fs.readFileSync(cfg.readyPath, "utf-8"));
    }
  } catch {}
  return null;
}

export function writeReadySnapshot(cfg, snap) {
  ensureRuntimeDirs(cfg);
  writeJsonAtomic(cfg.readyPath, snap);
}

export function readCreditsSnapshot(cfg) {
  try {
    if (fs.existsSync(cfg.creditsPath)) {
      return JSON.parse(fs.readFileSync(cfg.creditsPath, "utf-8"));
    }
  } catch {}
  return null;
}

export function writeCreditsSnapshot(cfg, snap) {
  ensureRuntimeDirs(cfg);
  const now = Date.now();
  const payload = {
    credits: snap.credits ?? null,
    reset_text: snap.reset_text ?? null,
    plan_tier: snap.plan_tier ?? null,
    source: snap.source || "live",
    fetched_at: snap.fetched_at || now,
    fetched_at_iso: new Date(snap.fetched_at || now).toISOString(),
  };
  writeJsonAtomic(cfg.creditsPath, payload);
  return payload;
}

export function recommendedClientAction(job, runnerSnap = null) {
  if (!job) return "check_flow_health";
  const err = String(job.error || "");
  if (job.state === "done") return "inspect_generated_media";
  if (job.state === "unconfirmed") return "inspect_flow_do_not_resend";
  if (job.state === "canceled") return "stopped_no_rollback";
  if (job.state === "error") {
    if (err.startsWith("credits_exhausted")) return "top_up_or_wait_for_credits_reset";
    if (err.startsWith("credit_cap_exceeded")) return "increase_max_credits_or_lower_spec";
    if (err.includes("needs_login") || err.includes("human_verification")) {
      return "complete_verification_in_flow_window";
    }
    return "inspect_error_before_retry";
  }
  if (runnerSnap?.blocked_reason) {
    return "complete_verification_in_flow_window";
  }
  if (job.state === "queued") return "watch_or_wait";
  return "watch_or_wait";
}

export class JobStore {
  constructor(cfg) {
    this.cfg = cfg;
    ensureRuntimeDirs(cfg);
    this.db = new DatabaseSync(cfg.dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 8000;
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        state TEXT NOT NULL,
        kind TEXT NOT NULL,
        model TEXT,
        resolution TEXT,
        duration_s INTEGER,
        aspect_ratio TEXT,
        prompt TEXT NOT NULL,
        attachments_json TEXT NOT NULL DEFAULT '[]',
        request_json TEXT,
        dedup TEXT UNIQUE,
        chat_url TEXT,
        estimated_credits INTEGER,
        credits_after INTEGER,
        clip_urls_json TEXT NOT NULL DEFAULT '[]',
        output_paths_json TEXT NOT NULL DEFAULT '[]',
        preview_path TEXT,
        result_json TEXT,
        progress_text TEXT,
        cancel_requested INTEGER NOT NULL DEFAULT 0,
        last_activity_at INTEGER,
        error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_jobs_created_at ON jobs(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_jobs_state ON jobs(state, created_at ASC);
    `);
    this.ensureColumns();
  }

  ensureColumns() {
    const existing = new Set(
      this.db.prepare("PRAGMA table_info(jobs)").all().map((c) => c.name)
    );
    const additions = [
      ["credits_after", "INTEGER"],
      ["clip_urls_json", "TEXT NOT NULL DEFAULT '[]'"],
      ["request_json", "TEXT"],
      ["dedup", "TEXT"],
      ["chat_url", "TEXT"],
      ["result_json", "TEXT"],
      ["progress_text", "TEXT"],
      ["cancel_requested", "INTEGER NOT NULL DEFAULT 0"],
      ["last_activity_at", "INTEGER"],
    ];
    for (const [col, def] of additions) {
      if (!existing.has(col)) {
        this.db.exec(`ALTER TABLE jobs ADD COLUMN ${col} ${def}`);
      }
    }
    this.db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_dedup ON jobs(dedup) WHERE dedup IS NOT NULL"
    );
  }

  createJobWithMeta({
    kind = "video",
    model = "omni",
    resolution = "720p",
    durationS = 8,
    aspectRatio = "9:16",
    prompt = "",
    attachments = [],
    request = null,
    requestId = null,
    estimatedCredits = null,
    initialState = "queued",
    initialError = null,
  }) {
    const incomingReq = request ? JSON.stringify(request) : "";
    const checkExisting = (existing) => {
      const existingReq = existing.request_json || "";
      if (
        existing.kind !== kind ||
        (existingReq && incomingReq && existingReq !== incomingReq)
      ) {
        const err = new Error(
          `request_id '${requestId}' already exists with different parameters (job_id=${existing.id})`
        );
        err.code = "idempotency_conflict";
        err.existing_job_id = existing.id;
        throw err;
      }
      return { job: hydrateJob(existing), replayed: true };
    };

    if (requestId !== null && requestId !== undefined && requestId !== "") {
      if (!REQUEST_ID_RE.test(String(requestId))) {
        const err = new Error(`Invalid request_id '${requestId}': must match ${REQUEST_ID_RE}`);
        err.code = "invalid_request";
        throw err;
      }
      const existing = this.db
        .prepare("SELECT * FROM jobs WHERE dedup = ?")
        .get(String(requestId));
      if (existing) {
        return checkExisting(existing);
      }
    }

    const id = crypto.randomBytes(8).toString("hex");
    const now = Date.now();
    try {
      this.db
        .prepare(
          `INSERT INTO jobs (
            id, state, kind, model, resolution, duration_s, aspect_ratio,
            prompt, attachments_json, request_json, dedup, estimated_credits,
            error, last_activity_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          initialState,
          kind,
          model,
          resolution,
          durationS,
          aspectRatio,
          prompt,
          JSON.stringify(attachments),
          request ? JSON.stringify(request) : null,
          requestId ? String(requestId) : null,
          estimatedCredits,
          initialError,
          now,
          now,
          now
        );
    } catch (err) {
      if (
        requestId &&
        /UNIQUE constraint failed/i.test(String(err?.message || ""))
      ) {
        const existing = this.db
          .prepare("SELECT * FROM jobs WHERE dedup = ?")
          .get(String(requestId));
        if (existing) {
          return checkExisting(existing);
        }
      }
      throw err;
    }
    return { job: this.getJob(id), replayed: false };
  }

  createJob(opts) {
    return this.createJobWithMeta(opts).job;
  }

  updateJob(id, patch) {
    return this._updateJobInternal(id, patch, { onlyIfNotTerminal: false }).job;
  }

  updateJobIfNotTerminal(id, patch) {
    return this._updateJobInternal(id, patch, { onlyIfNotTerminal: true });
  }

  _updateJobInternal(id, patch, { onlyIfNotTerminal = false } = {}) {
    const allowed = new Set([
      "state",
      "chat_url",
      "estimated_credits",
      "credits_after",
      "clip_urls_json",
      "output_paths_json",
      "preview_path",
      "result_json",
      "progress_text",
      "cancel_requested",
      "last_activity_at",
      "error",
    ]);
    const cols = [];
    const vals = [];
    for (const [k, v] of Object.entries(patch)) {
      if (!allowed.has(k)) continue;
      cols.push(`${k} = ?`);
      vals.push(v);
    }
    cols.push("updated_at = ?");
    vals.push(Date.now());
    vals.push(id);
    const guard = onlyIfNotTerminal
      ? " AND state NOT IN ('done', 'error', 'canceled', 'unconfirmed')"
      : "";
    const res = this.db
      .prepare(`UPDATE jobs SET ${cols.join(", ")} WHERE id = ?${guard}`)
      .run(...vals);
    return { job: this.getJob(id), updated: Number(res.changes || 0) > 0 };
  }

  recoverInterrupted() {
    const now = Date.now();
    const res = this.db
      .prepare(
        `UPDATE jobs
         SET state = 'unconfirmed',
             error = COALESCE(error, 'runner_interrupted_check_flow'),
             updated_at = ?
         WHERE state IN ('starting', 'sending')`
      )
      .run(now);
    const expRes = this.db
      .prepare(
        `UPDATE jobs
         SET state = 'error',
             error = COALESCE(error, 'export_interrupted_retryable'),
             updated_at = ?
         WHERE kind = 'export' AND state = 'downloading'`
      )
      .run(now);
    const dlResumeRes = this.db
      .prepare(
        `UPDATE jobs
         SET state = 'running',
             progress_text = 'resuming_download',
             last_activity_at = ?,
             updated_at = ?
         WHERE kind != 'export' AND state = 'downloading' AND chat_url IS NOT NULL AND chat_url != ''`
      )
      .run(now, now);
    const dlUnconfRes = this.db
      .prepare(
        `UPDATE jobs
         SET state = 'unconfirmed',
             error = COALESCE(error, 'runner_interrupted_check_flow'),
             updated_at = ?
         WHERE kind != 'export' AND state = 'downloading' AND (chat_url IS NULL OR chat_url = '')`
      )
      .run(now);
    return (
      Number(res.changes || 0) +
      Number(expRes.changes || 0) +
      Number(dlResumeRes.changes || 0) +
      Number(dlUnconfRes.changes || 0)
    );
  }

  appendSourceJobExport(sourceJobId, exportEntry) {
    const source = this.getJob(sourceJobId);
    if (!source) return null;
    const baseResult = source.result && typeof source.result === "object" ? { ...source.result } : {};
    const exportsList = Array.isArray(baseResult.exports) ? [...baseResult.exports] : [];
    const idx = exportsList.findIndex((e) => e.export_job_id === exportEntry.export_job_id);
    if (idx >= 0) {
      exportsList[idx] = exportEntry;
    } else {
      exportsList.push(exportEntry);
    }
    baseResult.exports = exportsList;
    return this.updateJob(sourceJobId, { result_json: JSON.stringify(baseResult) });
  }

  failUnaffordableQueuedJobs(availableCredits, resetText = null) {
    if (availableCredits === null || availableCredits === undefined) return [];
    const queued = this.listByStates(["queued"]);
    const failed = [];
    for (const job of queued) {
      const need = job.estimated_credits ?? 0;
      if (need > 0 && availableCredits < need) {
        const suffix = resetText ? ` (resets ${resetText})` : "";
        const reason = `credits_exhausted: need ${need} Flow credits, only ${availableCredits} remaining${suffix}`;
        this.updateJob(job.id, { state: "error", error: reason });
        failed.push({ id: job.id, need, available: availableCredits, error: reason });
      }
    }
    return failed;
  }

  requestCancel(id, { force = false } = {}) {
    const job = this.getJob(id);
    if (!job) throw new Error(`Job not found: ${id}`);
    if (TERMINAL_STATES.has(job.state)) return job;
    if (job.state === "queued") {
      return this.updateJob(id, {
        state: "canceled",
        cancel_requested: 1,
        error: "canceled_before_send",
      });
    }
    if (force) {
      return this.updateJob(id, {
        state: "canceled",
        cancel_requested: 1,
        error: "force_canceled",
      });
    }
    return this.updateJob(id, { cancel_requested: 1 });
  }

  getJob(id) {
    const row = this.db.prepare("SELECT * FROM jobs WHERE id = ?").get(id);
    return row ? hydrateJob(row) : null;
  }

  listByStates(states) {
    const placeholders = states.map(() => "?").join(", ");
    const rows = this.db
      .prepare(`SELECT * FROM jobs WHERE state IN (${placeholders}) ORDER BY rowid ASC`)
      .all(...states);
    return rows.map(hydrateJob);
  }

  queuePosition(id) {
    const queued = this.listByStates(["queued"]);
    const idx = queued.findIndex((j) => j.id === id);
    return idx >= 0 ? idx + 1 : null;
  }

  listJobs(limit = 20, stateFilter = null, kindFilter = null) {
    const clauses = [];
    const params = [];
    if (stateFilter) {
      clauses.push("state = ?");
      params.push(stateFilter);
    }
    if (kindFilter) {
      clauses.push("kind = ?");
      params.push(kindFilter);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    params.push(limit);
    const rows = this.db
      .prepare(`SELECT * FROM jobs ${where} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
      .all(...params);
    return rows.map(hydrateJob);
  }

  summary() {
    const rows = this.db
      .prepare("SELECT state, COUNT(*) AS count FROM jobs GROUP BY state")
      .all();
    const counts = { total: 0, active: 0 };
    for (const r of rows) {
      const n = Number(r.count);
      counts[r.state] = n;
      counts.total += n;
      if (ACTIVE_STATES.has(r.state)) counts.active += n;
    }
    return counts;
  }

  close() {
    this.db.close();
  }
}

function hydrateJob(row) {
  return {
    id: row.id,
    state: row.state,
    kind: row.kind,
    model: row.model,
    resolution: row.resolution,
    duration_s: row.duration_s,
    aspect_ratio: row.aspect_ratio,
    prompt: row.prompt,
    attachments: JSON.parse(row.attachments_json || "[]"),
    request: row.request_json ? JSON.parse(row.request_json) : null,
    request_id: row.dedup || null,
    chat_url: row.chat_url || null,
    estimated_credits: row.estimated_credits,
    credits_after: row.credits_after ?? null,
    clip_urls: JSON.parse(row.clip_urls_json || "[]"),
    output_paths: JSON.parse(row.output_paths_json || "[]"),
    preview_path: row.preview_path,
    result: row.result_json ? JSON.parse(row.result_json) : null,
    progress_text: row.progress_text || null,
    cancel_requested: Boolean(row.cancel_requested),
    last_activity_at: row.last_activity_at ?? null,
    error: row.error,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}
