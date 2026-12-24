import { readCreditsSnapshot, writeCreditsSnapshot } from "./store.mjs";

export function estimateMinimumCredits({
  kind = "video",
  model = "omni",
  resolution = "720p",
  duration = 8,
  count = 1,
}) {
  const c = Math.max(1, Number.parseInt(String(count || 1), 10) || 1);
  if (kind === "image") {
    // Nano Banana models currently cost 0 credits on Ultra; live UI check enforces exact cost for other plans
    return 0;
  }
  const m = String(model || "omni").toLowerCase();
  const d = Math.max(3, Number.parseInt(String(duration || 8), 10) || 8);
  if (m.includes("omni")) {
    const perSec = String(resolution).toLowerCase() === "360p" ? 1 : 3;
    return d * perSec * c;
  }
  if (m.includes("lower priority") || m.includes("veo-lite-lp")) {
    return 0;
  }
  // Conservative baseline for Veo Lite when live UI has not yet been queried
  return 0;
}

export function detectInsufficientCreditsText(text) {
  const s = String(text || "");
  const m = s.match(
    /(点数不足|余额不足|没有足够的.*点数|您的.*点数已用完|not enough credits|insufficient credits|out of credits|no credits remaining|upgrade to get more credits|buy more credits)/i
  );
  return m ? m[0] : null;
}

export function checkCreditAffordability(requiredCredits, snapshot, { maxAgeMs = 180_000 } = {}) {
  if (!Number.isFinite(requiredCredits) || requiredCredits <= 0) {
    return { affordable: true, reason: null, credits: snapshot?.credits ?? null };
  }
  if (!snapshot || snapshot.credits === null || snapshot.credits === undefined) {
    return { affordable: true, reason: null, credits: null, stale: true };
  }
  const age = Date.now() - Number(snapshot.fetched_at || 0);
  if (maxAgeMs > 0 && age > maxAgeMs) {
    return { affordable: true, reason: null, credits: snapshot.credits, stale: true };
  }
  if (snapshot.credits < requiredCredits) {
    const suffix = snapshot.reset_text ? ` (resets ${snapshot.reset_text})` : "";
    return {
      affordable: false,
      credits: snapshot.credits,
      reason: `credits_exhausted: need ${requiredCredits} Flow credits, only ${snapshot.credits} remaining${suffix}`,
    };
  }
  return { affordable: true, reason: null, credits: snapshot.credits, stale: false };
}

export function creditsExhaustionSummary(snapshot, { maxAgeMs = 300_000 } = {}) {
  if (!snapshot || snapshot.credits === null || snapshot.credits === undefined) {
    return { credits_exhausted: false, credits_exhausted_reason: null };
  }
  if (maxAgeMs > 0 && Date.now() - Number(snapshot.fetched_at || 0) > maxAgeMs) {
    return { credits_exhausted: false, credits_exhausted_reason: null };
  }
  if (snapshot.credits <= 0) {
    const suffix = snapshot.reset_text ? ` (resets ${snapshot.reset_text})` : "";
    return {
      credits_exhausted: true,
      credits_exhausted_reason: `credits_exhausted: 0 Flow credits remaining${suffix}`,
    };
  }
  return { credits_exhausted: false, credits_exhausted_reason: null };
}

export function recordCredits(cfg, info, source = "live") {
  if (!info || (info.credits === null && !info.reset_text && !info.plan_tier)) {
    return readCreditsSnapshot(cfg);
  }
  return writeCreditsSnapshot(cfg, { ...info, source });
}
