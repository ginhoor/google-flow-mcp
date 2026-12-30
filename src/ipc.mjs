import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { ensureSocketParentDir } from "./config.mjs";
import {
  checkCreditAffordability,
  creditsExhaustionSummary,
  estimateMinimumCredits,
} from "./credits.mjs";
import {
  IMAGE_MODEL_ALIASES,
  THINKING_ALIASES,
  VIDEO_MODEL_ALIASES,
  durationToSliderIndex,
  resolveImageModelLabel,
  resolveModelLabel,
} from "./driver.mjs";
import {
  ALLOWED_IMAGE_EXTENSIONS,
  guessMimeType,
  isVideoLikePath,
} from "./media.mjs";
import {
  ALL_JOB_STATES,
  REQUEST_ID_RE,
  TERMINAL_STATES,
  getEffectiveSettings,
  readCreditsSnapshot,
  recommendedClientAction,
} from "./store.mjs";

export const IPC_VERSION = "1";
export const WORKER_VERSION = "0.4.1";
export const DEFAULT_MAX_BODY_BYTES = 256 * 1024; // 256 KiB

export const VIDEO_ASPECT_RATIOS = new Set(["16:9", "9:16"]);
export const IMAGE_ASPECT_RATIOS = new Set([
  "1:1",
  "16:9",
  "9:16",
  "4:3",
  "3:4",
  "3:2",
  "2:3",
  "4:5",
  "5:4",
  "21:9",
  "4:1",
  "8:1",
  "1:4",
  "1:8",
]);
export const VIDEO_DOWNLOAD_QUALITIES = new Set([
  "original",
  "gif",
  "360p",
  "720p",
  "1080p",
  "4k",
]);
export const IMAGE_DOWNLOAD_QUALITIES = new Set(["original", "1k", "2k", "4k", "8k"]);
export const ALL_EXPORT_QUALITIES = new Set([
  ...VIDEO_DOWNLOAD_QUALITIES,
  ...IMAGE_DOWNLOAD_QUALITIES,
]);
export const VALID_JOB_KINDS = new Set(["video", "image", "animate", "export"]);

const RESERVED_JOB_SUBPATHS = new Set(["video", "image", "animate"]);

export class IpcError extends Error {
  constructor(status, code, message, { retryable = false, details = {} } = {}) {
    super(message);
    this.name = "IpcError";
    this.status = status;
    this.code = code;
    this.retryable = Boolean(retryable);
    this.details = details && typeof details === "object" ? details : {};
  }
}

export function sanitizeErrorText(input) {
  if (input === null || input === undefined) return null;
  let text = String(input);
  // Strip stack trace lines if accidentally included
  const stackIdx = text.search(/\n\s+at\s+/);
  if (stackIdx > 0) {
    text = text.slice(0, stackIdx);
  }
  text = text
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "<redacted-email>")
    .replace(
      /(Authorization\s*:\s*)(?:(?:Bearer|Basic|Digest|Token)\s+)?[^\s,;]+/gi,
      "$1<redacted>"
    )
    .replace(/\b(?:Bearer|Basic|Digest)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "<redacted-auth>")
    .replace(/(Cookie\s*:\s*)[^\r\n]+/gi, "$1<redacted>")
    .replace(/\bya29\.[0-9A-Za-z._-]{10,}/g, "<redacted-token>")
    .replace(/\bAIza[0-9A-Za-z_-]{20,}/g, "<redacted-key>")
    .replace(
      /([?&](?:token|key|api_key|apikey|sig|signature|auth|cookie|session|secret|access_token|refresh_token|id_token|client_secret)=)[^&\s]+/gi,
      "$1<redacted>"
    )
    .replace(/\/Users\/[^/\s'"]+/g, "~")
    .replace(/\/home\/[^/\s'"]+/g, "~")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length > 500) {
    text = `${text.slice(0, 497)}...`;
  }
  return text;
}

function sanitizeDetails(details) {
  if (!details || typeof details !== "object") return {};
  const out = {};
  for (const [k, v] of Object.entries(details)) {
    if (typeof v === "string") {
      out[k] = sanitizeErrorText(v);
    } else if (Array.isArray(v)) {
      out[k] = v.map((item) =>
        typeof item === "string"
          ? sanitizeErrorText(item)
          : item && typeof item === "object"
          ? sanitizeDetails(item)
          : item
      );
    } else if (v && typeof v === "object") {
      out[k] = sanitizeDetails(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function parseIntegerField(value, name, { min, max, defaultValue } = {}) {
  if (value === undefined || value === null) return defaultValue;
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new IpcError(400, "invalid_request", `${name} must be an integer`);
  }
  if (min !== undefined && value < min) {
    throw new IpcError(400, "invalid_request", `${name} must be >= ${min}`);
  }
  if (max !== undefined && value > max) {
    throw new IpcError(400, "invalid_request", `${name} must be <= ${max}`);
  }
  return value;
}

function validateRequestId(requestId) {
  if (requestId === undefined || requestId === null || requestId === "") return null;
  if (typeof requestId !== "string" || !REQUEST_ID_RE.test(requestId)) {
    throw new IpcError(
      400,
      "invalid_request",
      `Invalid request_id: must match ${REQUEST_ID_RE}`
    );
  }
  return requestId;
}

export function validateLocalImageFile(filePath, fieldName, { requireAbsolute = true } = {}) {
  if (typeof filePath !== "string" || !filePath.trim() || filePath.includes("\0")) {
    throw new IpcError(400, "invalid_request", `${fieldName} must be a valid local file path`);
  }
  if (requireAbsolute && !path.isAbsolute(filePath)) {
    throw new IpcError(
      400,
      "invalid_request",
      `${fieldName} must be an absolute local file path`
    );
  }
  const resolved = path.resolve(filePath);
  const ext = path.extname(resolved).toLowerCase();
  if (!ALLOWED_IMAGE_EXTENSIONS.has(ext)) {
    throw new IpcError(
      400,
      "invalid_request",
      `Invalid ${fieldName} extension "${ext || "(none)"}": allowed extensions are ${Array.from(ALLOWED_IMAGE_EXTENSIONS).join(", ")}`
    );
  }
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new IpcError(400, "invalid_request", `${fieldName} not found: ${path.basename(resolved)}`);
  }
  if (!stat.isFile()) {
    throw new IpcError(400, "invalid_request", `${fieldName} must be a regular file`);
  }
  return resolved;
}

function validateOutputDir(outputDir, fallback) {
  if (outputDir === undefined || outputDir === null || outputDir === "") return fallback;
  if (typeof outputDir !== "string" || !outputDir.trim() || outputDir.includes("\0")) {
    throw new IpcError(400, "invalid_request", "output_dir must be a valid directory path");
  }
  if (!path.isAbsolute(outputDir)) {
    throw new IpcError(400, "invalid_request", "output_dir must be an absolute directory path");
  }
  const resolved = path.resolve(outputDir);
  if (fs.existsSync(resolved)) {
    let stat;
    try {
      stat = fs.statSync(resolved);
    } catch {
      throw new IpcError(400, "invalid_request", "output_dir is not accessible");
    }
    if (!stat.isDirectory()) {
      throw new IpcError(400, "invalid_request", "output_dir exists and is not a directory");
    }
  }
  return resolved;
}

function validateAttachments(attachments) {
  if (attachments === undefined || attachments === null) return [];
  if (!Array.isArray(attachments)) {
    throw new IpcError(400, "invalid_request", "attachments must be an array of local file paths");
  }
  if (attachments.length > 10) {
    throw new IpcError(400, "invalid_request", "attachments supports at most 10 files");
  }
  return attachments.map((p, idx) => validateLocalImageFile(p, `attachments[${idx}]`));
}

export function validateIpcJobRequest(cfg, kind, opts = {}) {
  if (!opts || typeof opts !== "object" || Array.isArray(opts)) {
    throw new IpcError(400, "invalid_request", "Request body must be a JSON object");
  }
  const settings = getEffectiveSettings(cfg);
  const requestId = validateRequestId(opts.request_id);
  const maxCredits = parseIntegerField(opts.max_credits, "max_credits", {
    min: 0,
    max: 10000,
    defaultValue: settings.max_credits,
  });
  const count = parseIntegerField(opts.count, "count", {
    min: 1,
    max: 4,
    defaultValue: 1,
  });
  const outputDir = validateOutputDir(opts.output_dir, cfg.downloadsDir);
  const acceptUploadTerms =
    opts.accept_upload_terms === undefined ? true : Boolean(opts.accept_upload_terms);

  if (kind === "image") {
    if (typeof opts.prompt !== "string" || !opts.prompt.trim()) {
      throw new IpcError(400, "invalid_request", "prompt is required");
    }
    const modelRaw = opts.model === undefined || opts.model === null ? "nano-banana-3" : opts.model;
    if (
      typeof modelRaw !== "string" ||
      !Object.hasOwn(IMAGE_MODEL_ALIASES, modelRaw.trim().toLowerCase())
    ) {
      throw new IpcError(
        400,
        "invalid_request",
        `Invalid image model: expected one of nano-banana-3, nano-banana-2.1, nano-banana-2-lite`
      );
    }
    const aspectRatio = opts.aspect_ratio ?? "9:16";
    if (typeof aspectRatio !== "string" || !IMAGE_ASPECT_RATIOS.has(aspectRatio)) {
      throw new IpcError(
        400,
        "invalid_request",
        `Invalid aspect_ratio: expected one of ${Array.from(IMAGE_ASPECT_RATIOS).join(", ")}`
      );
    }
    const resRaw = opts.resolution === undefined || opts.resolution === null ? "2K" : opts.resolution;
    if (typeof resRaw !== "string" || !["1K", "2K"].includes(resRaw.toUpperCase())) {
      throw new IpcError(400, "invalid_request", "Invalid image resolution: expected 1K or 2K");
    }
    const resolution = resRaw.toUpperCase();
    const thinkingRaw =
      opts.thinking === undefined || opts.thinking === null ? "medium" : opts.thinking;
    if (
      typeof thinkingRaw !== "string" ||
      !Object.hasOwn(THINKING_ALIASES, thinkingRaw.trim().toLowerCase())
    ) {
      throw new IpcError(400, "invalid_request", "Invalid thinking level: expected low, medium, or high");
    }
    const dlRaw =
      opts.download_quality === undefined || opts.download_quality === null
        ? "original"
        : opts.download_quality;
    if (typeof dlRaw !== "string" || !IMAGE_DOWNLOAD_QUALITIES.has(dlRaw.toLowerCase())) {
      throw new IpcError(
        400,
        "invalid_request",
        `Invalid download_quality for image: expected one of ${Array.from(IMAGE_DOWNLOAD_QUALITIES).join(", ")}`
      );
    }
    const timeoutS = parseIntegerField(opts.timeout_s, "timeout_s", {
      min: 30,
      max: 300,
      defaultValue: 180,
    });
    const attachments = validateAttachments(opts.attachments);
    const req = {
      kind: "image",
      prompt: opts.prompt.trim(),
      attachments,
      model: modelRaw.trim().toLowerCase(),
      aspect_ratio: aspectRatio,
      resolution,
      thinking: thinkingRaw.trim().toLowerCase(),
      count,
      download_quality: dlRaw.toLowerCase(),
      output_dir: outputDir,
      max_credits: maxCredits,
      timeout_s: timeoutS,
      accept_upload_terms: acceptUploadTerms,
    };
    const est = estimateMinimumCredits(req);
    return {
      req,
      modelLabel: resolveImageModelLabel(req.model),
      estimatedCredits: est,
      attachments,
      requestId,
    };
  }

  // Shared validation for video & animate
  const modelRaw = opts.model === undefined || opts.model === null ? "omni" : opts.model;
  if (
    typeof modelRaw !== "string" ||
    !Object.hasOwn(VIDEO_MODEL_ALIASES, modelRaw.trim().toLowerCase())
  ) {
    throw new IpcError(
      400,
      "invalid_request",
      "Invalid video model: expected one of omni, veo-lite, veo-lite-lp"
    );
  }
  const aspectRatio = opts.aspect_ratio ?? "9:16";
  if (typeof aspectRatio !== "string" || !VIDEO_ASPECT_RATIOS.has(aspectRatio)) {
    throw new IpcError(400, "invalid_request", "Invalid aspect_ratio: expected 16:9 or 9:16");
  }
  const resolutionRaw =
    opts.resolution === undefined || opts.resolution === null ? "720p" : opts.resolution;
  if (typeof resolutionRaw !== "string" || !["360p", "720p"].includes(resolutionRaw.toLowerCase())) {
    throw new IpcError(400, "invalid_request", "Invalid resolution: expected 360p or 720p");
  }
  const resolution = resolutionRaw.toLowerCase();
  const duration = parseIntegerField(opts.duration, "duration", {
    min: 3,
    max: 15,
    defaultValue: 8,
  });
  durationToSliderIndex(duration);
  const dlRaw =
    opts.download_quality === undefined || opts.download_quality === null
      ? "original"
      : opts.download_quality;
  if (typeof dlRaw !== "string" || !VIDEO_DOWNLOAD_QUALITIES.has(dlRaw.toLowerCase())) {
    throw new IpcError(
      400,
      "invalid_request",
      `Invalid download_quality for ${kind}: expected one of ${Array.from(VIDEO_DOWNLOAD_QUALITIES).join(", ")}`
    );
  }
  const timeoutS = parseIntegerField(opts.timeout_s, "timeout_s", {
    min: 30,
    max: 600,
    defaultValue: 300,
  });

  if (kind === "animate") {
    if (!opts.start_frame) {
      throw new IpcError(400, "invalid_request", "start_frame is required");
    }
    const startFrame = validateLocalImageFile(opts.start_frame, "start_frame");
    let endFrame = null;
    if (opts.end_frame !== undefined && opts.end_frame !== null && opts.end_frame !== "") {
      endFrame = validateLocalImageFile(opts.end_frame, "end_frame");
    }
    if (opts.prompt !== undefined && opts.prompt !== null && typeof opts.prompt !== "string") {
      throw new IpcError(400, "invalid_request", "prompt must be a string");
    }
    const prompt = String(
      opts.prompt || "Smooth natural cinematic motion transitioning cleanly between frames."
    ).trim();
    const req = {
      kind: "animate",
      start_frame: startFrame,
      end_frame: endFrame,
      prompt,
      model: modelRaw.trim().toLowerCase(),
      aspect_ratio: aspectRatio,
      resolution,
      duration,
      count,
      download_quality: dlRaw.toLowerCase(),
      output_dir: outputDir,
      max_credits: maxCredits,
      timeout_s: timeoutS,
      accept_upload_terms: acceptUploadTerms,
    };
    const est = estimateMinimumCredits(req);
    return {
      req,
      modelLabel: resolveModelLabel(req.model),
      estimatedCredits: est,
      attachments: [startFrame, ...(endFrame ? [endFrame] : [])],
      requestId,
    };
  }

  // video
  if (typeof opts.prompt !== "string" || !opts.prompt.trim()) {
    throw new IpcError(400, "invalid_request", "prompt is required");
  }
  const attachments = validateAttachments(opts.attachments);
  const req = {
    kind: "video",
    prompt: opts.prompt.trim(),
    attachments,
    model: modelRaw.trim().toLowerCase(),
    aspect_ratio: aspectRatio,
    resolution,
    duration,
    count,
    download_quality: dlRaw.toLowerCase(),
    output_dir: outputDir,
    max_credits: maxCredits,
    timeout_s: timeoutS,
    accept_upload_terms: acceptUploadTerms,
  };
  const est = estimateMinimumCredits(req);
  return {
    req,
    modelLabel: resolveModelLabel(req.model),
    estimatedCredits: est,
    attachments,
    requestId,
  };
}

export function validateIpcExportRequest(cfg, store, sourceJobId, body = {}) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new IpcError(400, "invalid_request", "Request body must be a JSON object");
  }
  const clipIndex = parseIntegerField(body.clip_index, "clip_index", {
    min: 0,
    max: 16,
    defaultValue: 0,
  });
  const qualityRaw =
    body.quality === undefined || body.quality === null ? "original" : body.quality;
  if (typeof qualityRaw !== "string" || !ALL_EXPORT_QUALITIES.has(qualityRaw.trim().toLowerCase())) {
    throw new IpcError(
      400,
      "invalid_request",
      `Invalid quality: expected one of ${Array.from(ALL_EXPORT_QUALITIES).join(", ")}`
    );
  }
  const quality = qualityRaw.trim().toLowerCase();
  const requestId = validateRequestId(body.request_id);
  const outputDir = validateOutputDir(body.output_dir, cfg.downloadsDir);

  const sourceJob = store.getJob(sourceJobId);
  if (!sourceJob) {
    throw new IpcError(404, "job_not_found", `Job not found: ${sourceJobId}`, {
      details: { job_id: sourceJobId },
    });
  }
  if (sourceJob.kind === "export") {
    throw new IpcError(
      422,
      "unsupported_export",
      "Cannot export from an export job; reference the original video, image, or animate job",
      { details: { source_job_id: sourceJobId, source_kind: sourceJob.kind } }
    );
  }
  if (sourceJob.state !== "done") {
    throw new IpcError(
      422,
      "unsupported_export",
      `Source job must be in 'done' state before export (current state: ${sourceJob.state})`,
      { details: { source_job_id: sourceJobId, state: sourceJob.state } }
    );
  }
  const clipUrls = Array.isArray(sourceJob.clip_urls) ? sourceJob.clip_urls : [];
  if (clipUrls.length === 0 || clipIndex >= clipUrls.length) {
    throw new IpcError(
      422,
      "unsupported_export",
      `Clip index ${clipIndex} is unavailable for job ${sourceJobId} (available clips: ${clipUrls.length})`,
      {
        details: {
          source_job_id: sourceJobId,
          clip_index: clipIndex,
          available_clips: clipUrls.length,
        },
      }
    );
  }

  const allowed =
    sourceJob.kind === "image" ? IMAGE_DOWNLOAD_QUALITIES : VIDEO_DOWNLOAD_QUALITIES;
  if (!allowed.has(quality)) {
    throw new IpcError(
      422,
      "unsupported_export",
      `Export quality "${quality}" is not supported for ${sourceJob.kind} jobs`,
      {
        details: {
          source_job_id: sourceJobId,
          source_kind: sourceJob.kind,
          quality,
          allowed_qualities: Array.from(allowed),
        },
      }
    );
  }

  const clipUrl = clipUrls[clipIndex];
  const req = {
    kind: "export",
    source_job_id: sourceJob.id,
    source_kind: sourceJob.kind,
    clip_index: clipIndex,
    clip_url: clipUrl,
    quality,
    output_dir: outputDir,
  };
  return { req, sourceJob, clipIndex, clipUrl, quality, requestId };
}

function extractJobErrorCode(job) {
  const err = String(job?.error || "");
  if (!err) return null;
  const prefixMatch = err.match(/^([a-z][a-z0-9_]+)(?::|$)/);
  if (prefixMatch) return prefixMatch[1];
  if (err.includes("needs_login") || err.includes("human_verification")) {
    return "flow_blocked";
  }
  return "job_error";
}

function normalizeOutputItem(entry, index, job) {
  const filePath = typeof entry === "string" ? entry : entry.path;
  const mimeType = entry?.mime_type || guessMimeType(filePath);
  const isVideo =
    mimeType.startsWith("video/") ||
    mimeType === "image/gif" ||
    (job.kind !== "image" && job.request?.source_kind !== "image" && isVideoLikePath(filePath));
  const previewObj = entry?.preview || null;
  return {
    index,
    kind: isVideo ? "video" : "image",
    path: filePath,
    filename: entry?.filename || entry?.suggestedFilename || (filePath ? path.basename(filePath) : null),
    mime_type: mimeType,
    bytes: entry?.bytes ?? null,
    sha256: entry?.sha256 ?? null,
    width: entry?.width ?? previewObj?.width ?? null,
    height: entry?.height ?? previewObj?.height ?? null,
    codec: entry?.codec ?? previewObj?.codec ?? null,
    duration_s: entry?.duration_s ?? previewObj?.duration_s ?? null,
    quality: entry?.quality ?? job.request?.quality ?? job.request?.download_quality ?? "original",
    selected_option: entry?.selected_option ?? null,
    clip_url: entry?.clip_url ?? job.clip_urls?.[index] ?? null,
    preview_path: entry?.preview_path ?? previewObj?.preview_path ?? null,
  };
}

export function formatIpcJob(cfg, job, store = null, runtime = null) {
  const creditsSnap = readCreditsSnapshot(cfg);
  const blockedReason = runtime?.getBlockedReason ? sanitizeErrorText(runtime.getBlockedReason()) : null;
  const pos = store && job.state === "queued" ? store.queuePosition(job.id) : null;
  const req = job.request || {};

  let rawOutputs = [];
  if (Array.isArray(job.result?.downloads) && job.result.downloads.length > 0) {
    rawOutputs = job.result.downloads;
  } else if (job.result?.output && typeof job.result.output === "object") {
    rawOutputs = [job.result.output];
  } else if (Array.isArray(job.output_paths) && job.output_paths.length > 0) {
    rawOutputs = job.output_paths.map((p, idx) => ({
      path: p,
      clip_url: job.clip_urls?.[idx] ?? null,
      preview_path: idx === 0 ? job.preview_path : null,
    }));
  }

  const outputs = rawOutputs.map((entry, idx) => normalizeOutputItem(entry, idx, job));
  const videos = outputs.filter((o) => o.kind === "video");
  const images = outputs.filter((o) => o.kind === "image");
  const previews = [];
  for (let i = 0; i < outputs.length; i++) {
    const raw = rawOutputs[i];
    const pPath = outputs[i].preview_path;
    if (pPath) {
      previews.push({
        index: i,
        path: pPath,
        source_path: outputs[i].path,
        width: raw?.preview?.width ?? outputs[i].width ?? null,
        height: raw?.preview?.height ?? outputs[i].height ?? null,
        codec: raw?.preview?.codec ?? outputs[i].codec ?? null,
        duration_s: raw?.preview?.duration_s ?? outputs[i].duration_s ?? null,
      });
    }
  }
  if (previews.length === 0 && job.preview_path) {
    previews.push({
      index: 0,
      path: job.preview_path,
      source_path: outputs[0]?.path ?? null,
      width: outputs[0]?.width ?? null,
      height: outputs[0]?.height ?? null,
      codec: outputs[0]?.codec ?? null,
      duration_s: outputs[0]?.duration_s ?? null,
    });
  }

  const toIso = (ts) => (Number.isFinite(ts) ? new Date(ts).toISOString() : null);

  return {
    job_id: job.id,
    kind: job.kind,
    state: job.state,
    progress: job.progress_text ?? null,
    queue_position: pos,
    request_id: job.request_id ?? null,
    estimated_credits: job.estimated_credits ?? null,
    credits_after: job.credits_after ?? null,
    credits_remaining: job.credits_after ?? creditsSnap?.credits ?? null,
    credits_reset_text: creditsSnap?.reset_text ?? null,
    cancel_requested: Boolean(job.cancel_requested),
    provider_meta: {
      provider: "google_flow",
      kind: job.kind,
      model: job.model ?? null,
      model_input: req.model ?? null,
      aspect_ratio: job.aspect_ratio ?? null,
      resolution: job.resolution ?? null,
      duration_s: job.duration_s ?? null,
      thinking: req.thinking ?? null,
      count: req.count ?? (job.kind === "export" ? 1 : null),
      download_quality: req.download_quality ?? req.quality ?? "original",
      chat_url: job.chat_url ?? null,
      clip_urls: Array.isArray(job.clip_urls) ? job.clip_urls : [],
      source_job_id: req.source_job_id ?? null,
      source_kind: req.source_kind ?? null,
      clip_index: req.clip_index ?? null,
      quality: req.quality ?? null,
    },
    outputs,
    videos,
    images,
    previews,
    exports: Array.isArray(job.result?.exports) ? job.result.exports : [],
    error: sanitizeErrorText(job.error),
    error_code: extractJobErrorCode(job),
    blocked_reason: blockedReason,
    client_action: recommendedClientAction(job, { blocked_reason: blockedReason }),
    timestamps: {
      created_at: job.created_at ?? null,
      created_at_iso: toIso(job.created_at),
      updated_at: job.updated_at ?? null,
      updated_at_iso: toIso(job.updated_at),
      last_activity_at: job.last_activity_at ?? null,
      last_activity_at_iso: toIso(job.last_activity_at),
    },
  };
}

function formatCreditsPayload(snap, { refreshed = false } = {}) {
  const exhaust = creditsExhaustionSummary(snap);
  return {
    refreshed,
    source: snap?.source || "cache_empty",
    credits: snap?.credits ?? null,
    credits_reset_text: snap?.reset_text ?? null,
    plan_tier: snap?.plan_tier ?? null,
    fetched_at: snap?.fetched_at ?? null,
    fetched_at_iso: snap?.fetched_at_iso ?? null,
    ...exhaust,
  };
}

function sendJson(res, status, payload, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return;
  const body = Buffer.from(JSON.stringify(payload) + "\n", "utf-8");
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(body.length),
    "cache-control": "no-store",
    ...extraHeaders,
  });
  res.end(body);
}

const KNOWN_DOMAIN_ERROR_STATUS = Object.freeze(
  Object.assign(Object.create(null), {
    invalid_request: { status: 400, retryable: false },
    invalid_json: { status: 400, retryable: false },
    job_not_found: { status: 404, retryable: false },
    idempotency_conflict: { status: 409, retryable: false },
    busy: { status: 409, retryable: true },
    credit_cap_exceeded: { status: 422, retryable: false },
    unsupported_export: { status: 422, retryable: false },
    credits_exhausted: { status: 429, retryable: false },
    flow_blocked: { status: 503, retryable: true },
  })
);

function sendError(res, err, extraHeaders = {}) {
  if (err instanceof IpcError) {
    const connHeaders =
      err.status === 413 || err.status === 408 ? { connection: "close" } : {};
    sendJson(
      res,
      err.status,
      {
        ok: false,
        error: {
          code: err.code,
          message: sanitizeErrorText(err.message) || err.code,
          retryable: err.retryable,
          details: sanitizeDetails(err.details),
        },
      },
      { ...connHeaders, ...extraHeaders }
    );
    return;
  }
  const rawCode = typeof err?.code === "string" ? err.code : "";
  const mapped = Object.hasOwn(KNOWN_DOMAIN_ERROR_STATUS, rawCode)
    ? KNOWN_DOMAIN_ERROR_STATUS[rawCode]
    : null;
  if (mapped) {
    const details =
      err?.details && typeof err.details === "object"
        ? err.details
        : err?.existing_job_id
        ? { existing_job_id: err.existing_job_id }
        : {};
    sendJson(
      res,
      mapped.status,
      {
        ok: false,
        error: {
          code: rawCode,
          message: sanitizeErrorText(err?.message || rawCode) || rawCode,
          retryable: mapped.retryable,
          details: sanitizeDetails(details),
        },
      },
      extraHeaders
    );
    return;
  }
  // Never leak raw Node.js error codes, stack traces, or internal details on HTTP 500
  sendJson(
    res,
    500,
    {
      ok: false,
      error: {
        code: "internal_error",
        message: "Internal server error",
        retryable: true,
        details: {},
      },
    },
    extraHeaders
  );
}

function readJsonBody(req, { maxBytes = DEFAULT_MAX_BODY_BYTES, allowEmpty = false, timeoutMs = 15_000 } = {}) {
  return new Promise((resolve, reject) => {
    const contentLengthHeader = req.headers["content-length"];
    if (contentLengthHeader !== undefined) {
      const declared = Number.parseInt(String(contentLengthHeader), 10);
      if (Number.isFinite(declared) && declared > maxBytes) {
        req.resume();
        reject(
          new IpcError(413, "payload_too_large", `Request body exceeds maximum size of ${maxBytes} bytes`, {
            retryable: false,
            details: { max_bytes: maxBytes },
          })
        );
        return;
      }
    }

    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.removeListener("data", onData);
      req.removeListener("end", onEnd);
      req.removeListener("error", onError);
      req.removeListener("aborted", onAborted);
      if (err) reject(err);
      else resolve(value);
    };

    const timer = setTimeout(() => {
      finish(
        new IpcError(408, "request_timeout", "Timed out reading request body", { retryable: true })
      );
    }, timeoutMs);

    const onData = (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        req.pause();
        finish(
          new IpcError(413, "payload_too_large", `Request body exceeds maximum size of ${maxBytes} bytes`, {
            retryable: false,
            details: { max_bytes: maxBytes },
          })
        );
        return;
      }
      chunks.push(chunk);
    };

    const onEnd = () => {
      const raw = Buffer.concat(chunks).toString("utf-8").trim();
      if (!raw) {
        if (allowEmpty) {
          finish(null, {});
          return;
        }
        finish(new IpcError(400, "invalid_json", "Request body is required and must be valid JSON"));
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch (parseErr) {
        finish(new IpcError(400, "invalid_json", `Malformed JSON body: ${parseErr.message}`));
        return;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        finish(new IpcError(400, "invalid_request", "JSON body must be an object"));
        return;
      }
      finish(null, parsed);
    };

    const onError = (err) => {
      finish(new IpcError(400, "invalid_request", `Failed reading request body: ${err.message}`));
    };

    const onAborted = () => {
      finish(new IpcError(400, "client_aborted", "Client aborted request"));
    };

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
  });
}

export function probeUnixSocket(socketPath, timeoutMs = 150) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ path: socketPath });
    let done = false;
    const finish = (alive) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(alive);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    sock.once("connect", () => finish(true));
    sock.once("error", () => finish(false));
  });
}

export async function prepareUnixSocket(socketPath) {
  ensureSocketParentDir(socketPath);
  let stat = null;
  try {
    stat = fs.lstatSync(socketPath);
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  if (stat) {
    if (!stat.isSocket()) {
      throw new Error(`Refusing to unlink non-socket path at ${socketPath}`);
    }
    const active = await probeUnixSocket(socketPath, 150);
    if (active) {
      throw new Error(`Refusing to overwrite active Unix socket at ${socketPath}`);
    }
    try {
      const current = fs.lstatSync(socketPath);
      if (!current.isSocket()) {
        throw new Error(`Refusing to unlink non-socket path at ${socketPath}`);
      }
      fs.unlinkSync(socketPath);
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
  }
}

export function createIpcServer({
  cfg,
  store,
  runtime,
  onWake = () => {},
  onJobChanged = () => {},
  requestLiveCredits,
  maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
}) {
  const startedAt = Date.now();
  let activeRequests = 0;
  let closing = false;
  let boundSocket = false;
  let boundSocketIno = null;
  const waiters = new Set();

  const notifyWaiters = (jobId = "*") => {
    for (const w of Array.from(waiters)) {
      if (jobId === "*" || w.jobId === jobId) {
        w.wake();
      }
    }
  };

  const handleEnqueueJob = async (kind, body) => {
    const { req, modelLabel, estimatedCredits, attachments, requestId } = validateIpcJobRequest(
      cfg,
      kind,
      body
    );

    if (estimatedCredits > req.max_credits) {
      throw new IpcError(
        422,
        "credit_cap_exceeded",
        `credit_cap_exceeded: estimated ${estimatedCredits} Flow credits (> max_credits=${req.max_credits})`,
        {
          retryable: false,
          details: { estimated_credits: estimatedCredits, max_credits: req.max_credits },
        }
      );
    }

    // Check existing request_id first so idempotent replay handles both queued and prior 429 fail-fast cleanly
    if (requestId) {
      const existingList = store.db
        .prepare("SELECT * FROM jobs WHERE dedup = ?")
        .get(requestId);
      if (existingList) {
        // Delegate equality verification to createJobWithMeta so conflict check stays single-source-of-truth
        const { job, replayed } = store.createJobWithMeta({
          kind,
          model: modelLabel,
          resolution: req.resolution,
          durationS: req.duration ?? null,
          aspectRatio: req.aspect_ratio,
          prompt: req.prompt,
          attachments,
          request: req,
          requestId,
          estimatedCredits,
        });
        if (job.state === "error" && String(job.error || "").startsWith("credits_exhausted:")) {
          const snap = readCreditsSnapshot(cfg);
          throw new IpcError(429, "credits_exhausted", job.error, {
            retryable: false,
            details: {
              job_id: job.id,
              idempotent_replay: replayed,
              required_credits: estimatedCredits,
              available_credits: snap?.credits ?? null,
              credits_reset_text: snap?.reset_text ?? null,
            },
          });
        }
        return { job, replayed };
      }
    }

    const cachedCreds = readCreditsSnapshot(cfg);
    const aff = checkCreditAffordability(estimatedCredits, cachedCreds, { maxAgeMs: 180_000 });
    if (!aff.affordable) {
      const { job: failedJob, replayed } = store.createJobWithMeta({
        kind,
        model: modelLabel,
        resolution: req.resolution,
        durationS: req.duration ?? null,
        aspectRatio: req.aspect_ratio,
        prompt: req.prompt,
        attachments,
        request: req,
        requestId,
        estimatedCredits,
        initialState: "error",
        initialError: aff.reason,
      });
      throw new IpcError(429, "credits_exhausted", aff.reason, {
        retryable: false,
        details: {
          job_id: failedJob.id,
          idempotent_replay: replayed,
          required_credits: estimatedCredits,
          available_credits: aff.credits ?? null,
          credits_reset_text: cachedCreds?.reset_text ?? null,
        },
      });
    }

    const { job, replayed } = store.createJobWithMeta({
      kind,
      model: modelLabel,
      resolution: req.resolution,
      durationS: req.duration ?? null,
      aspectRatio: req.aspect_ratio,
      prompt: req.prompt,
      attachments,
      request: req,
      requestId,
      estimatedCredits,
    });
    if (replayed && job.state === "error" && String(job.error || "").startsWith("credits_exhausted:")) {
      const snap = readCreditsSnapshot(cfg);
      throw new IpcError(429, "credits_exhausted", job.error, {
        retryable: false,
        details: {
          job_id: job.id,
          idempotent_replay: true,
          required_credits: estimatedCredits,
          available_credits: snap?.credits ?? null,
          credits_reset_text: snap?.reset_text ?? null,
        },
      });
    }
    if (!replayed) {
      onWake();
      onJobChanged(job.id);
    }
    return { job, replayed };
  };

  const handleEnqueueExport = (sourceJobId, body) => {
    const { req, sourceJob, clipIndex, clipUrl, quality, requestId } = validateIpcExportRequest(
      cfg,
      store,
      sourceJobId,
      body
    );

    const { job, replayed } = store.createJobWithMeta({
      kind: "export",
      model: sourceJob.model,
      resolution: quality,
      durationS: sourceJob.duration_s,
      aspectRatio: sourceJob.aspect_ratio,
      prompt: `export:${sourceJob.id}[${clipIndex}]@${quality}`,
      attachments: [],
      request: req,
      requestId,
      estimatedCredits: 0,
    });
    if (!replayed) {
      store.updateJob(job.id, { clip_urls_json: JSON.stringify([clipUrl]) });
      onWake();
      onJobChanged(job.id);
    }
    return { job: store.getJob(job.id), replayed };
  };

  const handleGetJobWithWait = async (req, res, jobId, waitSeconds) => {
    const job = store.getJob(jobId);
    if (!job) {
      throw new IpcError(404, "job_not_found", `Job not found: ${jobId}`, {
        details: { job_id: jobId },
      });
    }
    if (
      waitSeconds <= 0 ||
      TERMINAL_STATES.has(job.state) ||
      runtime.getBlockedReason() ||
      closing
    ) {
      sendJson(res, 200, { ok: true, ...formatIpcJob(cfg, job, store, runtime) });
      return;
    }

    const deadlineMs = Date.now() + Math.round(waitSeconds * 1000);
    await new Promise((resolve) => {
      let finished = false;
      const cleanup = () => {
        if (finished) return;
        finished = true;
        clearTimeout(deadlineTimer);
        clearInterval(fallbackTimer);
        waiters.delete(waiter);
        res.removeListener("close", onDisconnect);
        resolve();
      };

      const checkNow = (deadlineReached = false) => {
        if (finished) return;
        try {
          if (res.destroyed || res.writableEnded) {
            cleanup();
            return;
          }
          const latest = store.getJob(jobId);
          if (!latest) {
            cleanup();
            sendError(
              res,
              new IpcError(404, "job_not_found", `Job not found: ${jobId}`, {
                details: { job_id: jobId },
              })
            );
            return;
          }
          if (
            deadlineReached ||
            TERMINAL_STATES.has(latest.state) ||
            runtime.getBlockedReason() ||
            closing ||
            Date.now() >= deadlineMs
          ) {
            cleanup();
            sendJson(res, 200, { ok: true, ...formatIpcJob(cfg, latest, store, runtime) });
          }
        } catch (err) {
          cleanup();
          sendError(res, err);
        }
      };

      const onDisconnect = () => {
        if (!res.writableEnded) {
          cleanup();
        }
      };

      const waiter = { jobId, wake: () => checkNow(false), abort: cleanup };
      waiters.add(waiter);
      res.on("close", onDisconnect);

      const deadlineTimer = setTimeout(() => checkNow(true), Math.max(1, deadlineMs - Date.now()));
      const fallbackTimer = setInterval(() => checkNow(false), 250);
      if (typeof fallbackTimer.unref === "function") fallbackTimer.unref();
    });
  };

  const buildBusyCreditsError = (message) => {
    const summary = store.summary();
    const queuedCount = summary.queued || 0;
    const activeCount = Math.max(0, (summary.active || 0) - queuedCount);
    const cached = formatCreditsPayload(readCreditsSnapshot(cfg), { refreshed: false });
    return new IpcError(
      409,
      "busy",
      message ||
        "Worker is busy with active or queued jobs; live credits refresh skipped to avoid interrupting UI transactions",
      {
        retryable: true,
        details: {
          worker_state: runtime.getBlockedReason() ? "blocked" : "busy",
          active_count: activeCount,
          queued_count: queuedCount,
          cached,
        },
      }
    );
  };

  const routeRequest = async (req, res) => {
    let urlObj;
    try {
      urlObj = new URL(req.url || "/", "http://localhost");
    } catch {
      throw new IpcError(400, "invalid_request", "Malformed request URL");
    }
    const pathname = urlObj.pathname;
    const method = (req.method || "GET").toUpperCase();

    // GET /v1/health
    if (pathname === "/v1/health") {
      if (method !== "GET") {
        sendError(
          res,
          new IpcError(405, "method_not_allowed", `Method ${method} not allowed on /v1/health`),
          { allow: "GET" }
        );
        return;
      }
      const settings = getEffectiveSettings(cfg);
      const summary = store.summary();
      const queuedCount = summary.queued || 0;
      const activeCount = Math.max(0, (summary.active || 0) - queuedCount);
      const creditsSnap = readCreditsSnapshot(cfg);
      const exhaust = creditsExhaustionSummary(creditsSnap);
      const blockedReason = sanitizeErrorText(runtime.getBlockedReason());
      const state = blockedReason
        ? "blocked"
        : activeCount > 0 ||
          queuedCount > 0 ||
          runtime.isUiBusy() ||
          runtime.isCreditsRefreshInFlight()
        ? "busy"
        : "idle";
      sendJson(res, 200, {
        ok: true,
        ipc_version: IPC_VERSION,
        worker_version: WORKER_VERSION,
        pid: process.pid,
        socket_path: cfg.socketPath,
        state,
        active_count: activeCount,
        queued_count: queuedCount,
        max_running: settings.max_running,
        credits: creditsSnap?.credits ?? null,
        credits_reset_text: creditsSnap?.reset_text ?? null,
        credits_fetched_at: creditsSnap?.fetched_at ?? null,
        credits_fetched_at_iso: creditsSnap?.fetched_at_iso ?? null,
        plan_tier: creditsSnap?.plan_tier ?? null,
        ...exhaust,
        blocked_reason: blockedReason,
        uptime_ms: Date.now() - startedAt,
      });
      return;
    }

    // GET /v1/credits
    if (pathname === "/v1/credits") {
      if (method !== "GET") {
        sendError(
          res,
          new IpcError(405, "method_not_allowed", `Method ${method} not allowed on /v1/credits`),
          { allow: "GET" }
        );
        return;
      }
      const refreshRaw = urlObj.searchParams.get("refresh");
      let refresh = false;
      if (refreshRaw === null || refreshRaw === "" || refreshRaw === "0" || refreshRaw === "false") {
        refresh = false;
      } else if (refreshRaw === "1" || refreshRaw === "true") {
        refresh = true;
      } else {
        throw new IpcError(400, "invalid_request", "refresh query param must be 0 or 1");
      }

      if (!refresh) {
        const snap = readCreditsSnapshot(cfg);
        sendJson(res, 200, { ok: true, ...formatCreditsPayload(snap, { refreshed: false }) });
        return;
      }

      const summary = store.summary();
      if (
        runtime.isUiBusy() ||
        runtime.isCreditsRefreshInFlight() ||
        summary.active > 0
      ) {
        throw buildBusyCreditsError();
      }

      try {
        const result = await requestLiveCredits();
        sendJson(res, 200, {
          ok: true,
          ...formatCreditsPayload(result?.snapshot ?? readCreditsSnapshot(cfg), { refreshed: true }),
        });
      } catch (err) {
        if (err instanceof IpcError) throw err;
        if (err?.code === "busy") {
          throw buildBusyCreditsError(err.message);
        }
        if (err?.authState) {
          const cached = formatCreditsPayload(readCreditsSnapshot(cfg), { refreshed: false });
          throw new IpcError(503, "flow_blocked", err.message || "Google Flow requires manual verification", {
            retryable: true,
            details: {
              auth_state: err.authState,
              blocked_reason: sanitizeErrorText(err.message),
              cached,
            },
          });
        }
        throw new IpcError(500, "internal_error", "Failed to refresh live credits", {
          retryable: true,
        });
      }
      return;
    }

    // GET /v1/jobs
    if (pathname === "/v1/jobs") {
      if (method !== "GET") {
        sendError(
          res,
          new IpcError(405, "method_not_allowed", `Method ${method} not allowed on /v1/jobs`),
          { allow: "GET" }
        );
        return;
      }
      const limitRaw = urlObj.searchParams.get("limit");
      let limit = 20;
      if (limitRaw !== null && limitRaw !== "") {
        if (!/^\d+$/.test(limitRaw)) {
          throw new IpcError(400, "invalid_request", "limit must be an integer between 1 and 100");
        }
        limit = Number.parseInt(limitRaw, 10);
        if (limit < 1 || limit > 100) {
          throw new IpcError(400, "invalid_request", "limit must be an integer between 1 and 100");
        }
      }
      const stateFilter = urlObj.searchParams.get("state") || null;
      if (stateFilter && !ALL_JOB_STATES.has(stateFilter)) {
        throw new IpcError(
          400,
          "invalid_request",
          `Invalid state filter: expected one of ${Array.from(ALL_JOB_STATES).join(", ")}`
        );
      }
      const kindFilter = urlObj.searchParams.get("kind") || null;
      if (kindFilter && !VALID_JOB_KINDS.has(kindFilter)) {
        throw new IpcError(
          400,
          "invalid_request",
          `Invalid kind filter: expected one of ${Array.from(VALID_JOB_KINDS).join(", ")}`
        );
      }
      const jobs = store
        .listJobs(limit, stateFilter, kindFilter)
        .map((j) => formatIpcJob(cfg, j, store, runtime));
      sendJson(res, 200, {
        ok: true,
        summary: store.summary(),
        jobs,
      });
      return;
    }

    // POST /v1/jobs/video | /v1/jobs/image | /v1/jobs/animate
    if (
      pathname === "/v1/jobs/video" ||
      pathname === "/v1/jobs/image" ||
      pathname === "/v1/jobs/animate"
    ) {
      if (method !== "POST") {
        sendError(
          res,
          new IpcError(405, "method_not_allowed", `Method ${method} not allowed on ${pathname}`),
          { allow: "POST" }
        );
        return;
      }
      const kind = pathname.slice("/v1/jobs/".length);
      const body = await readJsonBody(req, { maxBytes: maxBodyBytes, allowEmpty: false });
      const { job, replayed } = await handleEnqueueJob(kind, body);
      sendJson(res, 202, {
        ok: true,
        idempotent_replay: replayed,
        ...formatIpcJob(cfg, job, store, runtime),
      });
      return;
    }

    // /v1/jobs/:id[/export|/cancel]
    if (pathname.startsWith("/v1/jobs/")) {
      const rest = pathname.slice("/v1/jobs/".length);
      const parts = rest.split("/");
      let jobId;
      try {
        jobId = decodeURIComponent(parts[0] || "");
      } catch {
        throw new IpcError(400, "invalid_request", "Malformed job id in URL path");
      }
      if (!jobId || RESERVED_JOB_SUBPATHS.has(jobId)) {
        throw new IpcError(404, "not_found", `Route not found: ${pathname}`);
      }

      if (parts.length === 1) {
        if (method !== "GET") {
          sendError(
            res,
            new IpcError(405, "method_not_allowed", `Method ${method} not allowed on /v1/jobs/:id`),
            { allow: "GET" }
          );
          return;
        }
        const waitRaw = urlObj.searchParams.get("wait_seconds");
        let waitSeconds = 0;
        if (waitRaw !== null && waitRaw !== "") {
          const parsed = Number(waitRaw);
          if (!Number.isFinite(parsed) || parsed < 0 || parsed > 30) {
            throw new IpcError(400, "invalid_request", "wait_seconds must be a number between 0 and 30");
          }
          waitSeconds = parsed;
        }
        await handleGetJobWithWait(req, res, jobId, waitSeconds);
        return;
      }

      if (parts.length === 2 && parts[1] === "export") {
        if (method !== "POST") {
          sendError(
            res,
            new IpcError(
              405,
              "method_not_allowed",
              `Method ${method} not allowed on /v1/jobs/:id/export`
            ),
            { allow: "POST" }
          );
          return;
        }
        const body = await readJsonBody(req, { maxBytes: maxBodyBytes, allowEmpty: true });
        const { job, replayed } = handleEnqueueExport(jobId, body);
        sendJson(res, 202, {
          ok: true,
          idempotent_replay: replayed,
          ...formatIpcJob(cfg, job, store, runtime),
        });
        return;
      }

      if (parts.length === 2 && parts[1] === "cancel") {
        if (method !== "POST") {
          sendError(
            res,
            new IpcError(
              405,
              "method_not_allowed",
              `Method ${method} not allowed on /v1/jobs/:id/cancel`
            ),
            { allow: "POST" }
          );
          return;
        }
        const body = await readJsonBody(req, { maxBytes: maxBodyBytes, allowEmpty: true });
        if (body.force !== undefined && typeof body.force !== "boolean") {
          throw new IpcError(400, "invalid_request", "force must be a boolean");
        }
        const existing = store.getJob(jobId);
        if (!existing) {
          throw new IpcError(404, "job_not_found", `Job not found: ${jobId}`, {
            details: { job_id: jobId },
          });
        }
        const updated = store.requestCancel(jobId, { force: Boolean(body.force) });
        notifyWaiters(jobId);
        onJobChanged(jobId);
        onWake();
        sendJson(res, 200, {
          ok: true,
          ...formatIpcJob(cfg, updated, store, runtime),
        });
        return;
      }
    }

    throw new IpcError(404, "not_found", `Route not found: ${pathname}`);
  };

  const server = http.createServer((req, res) => {
    activeRequests++;
    runtime.touchActivity?.();
    let decremented = false;
    const done = () => {
      if (decremented) return;
      decremented = true;
      activeRequests = Math.max(0, activeRequests - 1);
      runtime.touchActivity?.();
    };
    res.once("finish", done);
    res.once("close", done);

    Promise.resolve(routeRequest(req, res)).catch((err) => {
      sendError(res, err);
    });
  });

  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
  server.requestTimeout = 0; // Disabled so long-poll GET (?wait_seconds=30) is never killed prematurely

  return {
    server,
    notifyWaiters,
    getStats() {
      return {
        activeRequests,
        activeWaiters: waiters.size,
      };
    },
    async start() {
      await prepareUnixSocket(cfg.socketPath);
      const prevUmask = process.umask(0o177);
      try {
        await new Promise((resolve, reject) => {
          const onError = (err) => {
            server.removeListener("listening", onListening);
            reject(err);
          };
          const onListening = () => {
            server.removeListener("error", onError);
            resolve();
          };
          server.once("error", onError);
          server.once("listening", onListening);
          server.listen(cfg.socketPath);
        });
        boundSocket = true;
        fs.chmodSync(cfg.socketPath, 0o600);
        try {
          boundSocketIno = fs.lstatSync(cfg.socketPath).ino;
        } catch {
          boundSocketIno = null;
        }
      } finally {
        process.umask(prevUmask);
      }
      return { socketPath: cfg.socketPath };
    },
    async close() {
      if (closing) return;
      closing = true;
      for (const w of Array.from(waiters)) {
        w.wake();
      }
      await new Promise((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        const forceTimer = setTimeout(() => {
          server.closeAllConnections?.();
          finish();
        }, 500);
        if (typeof forceTimer.unref === "function") forceTimer.unref();
        server.close(() => {
          clearTimeout(forceTimer);
          finish();
        });
        server.closeIdleConnections?.();
      });
      if (boundSocket) {
        boundSocket = false;
        try {
          const curStat = fs.lstatSync(cfg.socketPath);
          if (curStat.isSocket() && (boundSocketIno === null || curStat.ino === boundSocketIno)) {
            fs.unlinkSync(cfg.socketPath);
          }
        } catch (err) {
          if (err.code !== "ENOENT") {
            // ignore cleanup errors on shutdown
          }
        }
        boundSocketIno = null;
      }
    },
  };
}

export function ipcRequest(
  socketPath,
  { method = "GET", path: reqPath = "/v1/health", body = undefined, rawBody = undefined, headers = {}, timeoutMs = 5000 } = {}
) {
  return new Promise((resolve, reject) => {
    let payload = null;
    const reqHeaders = { host: "localhost", ...headers };
    if (rawBody !== undefined) {
      payload = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody), "utf-8");
      if (!reqHeaders["content-type"]) reqHeaders["content-type"] = "application/json";
      if (!reqHeaders["content-length"]) reqHeaders["content-length"] = String(payload.length);
    } else if (body !== undefined) {
      payload = Buffer.from(JSON.stringify(body), "utf-8");
      if (!reqHeaders["content-type"]) reqHeaders["content-type"] = "application/json";
      if (!reqHeaders["content-length"]) reqHeaders["content-length"] = String(payload.length);
    }

    const req = http.request(
      {
        socketPath,
        method,
        path: reqPath,
        headers: reqHeaders,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          clearTimeout(timer);
          const raw = Buffer.concat(chunks).toString("utf-8");
          let data = null;
          try {
            data = raw ? JSON.parse(raw) : null;
          } catch {}
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            data,
            raw,
          });
        });
      }
    );

    const timer = setTimeout(() => {
      req.destroy(new Error(`IPC request timed out after ${timeoutMs}ms (${method} ${reqPath})`));
    }, timeoutMs);

    req.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    if (payload) {
      req.write(payload);
    }
    req.end();
  });
}
