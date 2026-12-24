import crypto from "node:crypto";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { ensureRuntimeDirs } from "./config.mjs";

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
  fs.writeFileSync(cfg.settingsPath, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
  return next;
}

export class JobStore {
  constructor(cfg) {
    this.cfg = cfg;
    ensureRuntimeDirs(cfg);
    this.db = new DatabaseSync(cfg.dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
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
        estimated_credits INTEGER,
        credits_after INTEGER,
        clip_urls_json TEXT NOT NULL DEFAULT '[]',
        output_paths_json TEXT NOT NULL DEFAULT '[]',
        preview_path TEXT,
        error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_jobs_created_at ON jobs(created_at DESC);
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
    ];
    for (const [col, def] of additions) {
      if (!existing.has(col)) {
        this.db.exec(`ALTER TABLE jobs ADD COLUMN ${col} ${def}`);
      }
    }
  }

  createJob({
    kind = "video",
    model = "omni",
    resolution = "720p",
    durationS = 8,
    aspectRatio = "9:16",
    prompt,
    attachments = [],
    estimatedCredits = null,
  }) {
    const id = crypto.randomBytes(8).toString("hex");
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO jobs (
          id, state, kind, model, resolution, duration_s, aspect_ratio,
          prompt, attachments_json, estimated_credits, created_at, updated_at
        ) VALUES (?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        kind,
        model,
        resolution,
        durationS,
        aspectRatio,
        prompt,
        JSON.stringify(attachments),
        estimatedCredits,
        now,
        now
      );
    return this.getJob(id);
  }

  updateJob(id, patch) {
    const allowed = new Set([
      "state",
      "estimated_credits",
      "credits_after",
      "clip_urls_json",
      "output_paths_json",
      "preview_path",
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
    this.db.prepare(`UPDATE jobs SET ${cols.join(", ")} WHERE id = ?`).run(...vals);
    return this.getJob(id);
  }

  getJob(id) {
    const row = this.db.prepare("SELECT * FROM jobs WHERE id = ?").get(id);
    return row ? hydrateJob(row) : null;
  }

  listJobs(limit = 20) {
    const rows = this.db
      .prepare("SELECT * FROM jobs ORDER BY created_at DESC LIMIT ?")
      .all(limit);
    return rows.map(hydrateJob);
  }

  summary() {
    const rows = this.db
      .prepare("SELECT state, COUNT(*) AS count FROM jobs GROUP BY state")
      .all();
    const counts = { total: 0 };
    for (const r of rows) {
      counts[r.state] = Number(r.count);
      counts.total += Number(r.count);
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
    estimated_credits: row.estimated_credits,
    credits_after: row.credits_after ?? null,
    clip_urls: JSON.parse(row.clip_urls_json || "[]"),
    output_paths: JSON.parse(row.output_paths_json || "[]"),
    preview_path: row.preview_path,
    error: row.error,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}
