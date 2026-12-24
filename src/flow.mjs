import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { getBrowserVersion, listTargets, pickFlowTarget, withPageCDP } from "./cdp.mjs";
import { isDedicatedChromeRunning } from "./chrome.mjs";
import { creditsExhaustionSummary } from "./credits.mjs";
import {
  JobStore,
  getEffectiveSettings,
  readCreditsSnapshot,
  readReadySnapshot,
} from "./store.mjs";

const execFileAsync = promisify(execFile);

export function findMediaBinary(name, envKey) {
  if (envKey && process.env[envKey] && fs.existsSync(process.env[envKey])) {
    return process.env[envKey];
  }
  const candidates = [
    ...(process.env.PATH || "").split(path.delimiter).map((d) => path.join(d, name)),
    path.join(os.homedir(), ".local", "bin", name),
    path.join("/opt/homebrew/bin", name),
    path.join("/usr/local/bin", name),
  ];
  for (const p of candidates) {
    try {
      if (p && fs.existsSync(p) && fs.statSync(p).isFile()) {
        return p;
      }
    } catch {}
  }
  return null;
}

export function classifyFlowPage({ url = "", title = "", bodySnippet = "" }) {
  const lowerUrl = String(url).toLowerCase();
  const lowerBody = String(bodySnippet).toLowerCase();
  const lowerTitle = String(title).toLowerCase();

  if (
    lowerUrl.includes("recaptcha") ||
    lowerUrl.includes("/sorry/") ||
    lowerBody.includes("verify it's you") ||
    lowerBody.includes("verify you are human") ||
    lowerBody.includes("i'm not a robot") ||
    lowerBody.includes("unusual activity") ||
    lowerBody.includes("异常活动") ||
    lowerBody.includes("验证您的身份") ||
    lowerBody.includes("人机身份验证")
  ) {
    return {
      auth_state: "human_verification",
      blocked: true,
      action_required:
        "Google Flow 窗口出现登录验证、人机校验或异常活动提示，请直接切换到独立 Flow 窗口手动处理后再继续。",
    };
  }

  if (
    lowerUrl.startsWith("https://accounts.google.com") ||
    /^https:\/\/flow\.google\.com\/about(?:[/?#]|$)/.test(lowerUrl) ||
    lowerTitle.includes("sign in") ||
    lowerTitle.includes("登录") ||
    (lowerBody.includes("sign in") && !lowerBody.includes("new project") && lowerBody.length < 1500)
  ) {
    return {
      auth_state: "needs_login",
      blocked: true,
      action_required:
        "请在独立弹出的 Google Flow Chrome 窗口中点击「使用 Google Flow 创建」并手动登录你的 Google 账号（只需登录一次，独立 Profile 自动持久化）。",
    };
  }

  if (
    lowerUrl.startsWith("https://flow.google.com") ||
    lowerUrl.startsWith("https://labs.google/fx/tools/flow")
  ) {
    return {
      auth_state: "authenticated",
      blocked: false,
      action_required: null,
    };
  }

  return {
    auth_state: "unknown_page",
    blocked: true,
    action_required: `独立 Flow 窗口当前停留在 ${url || "空白页"}，请确认已打开 https://flow.google.com/。`,
  };
}

export function extractCreditCandidates(texts) {
  const matches = [];
  for (const raw of texts || []) {
    const t = String(raw || "").trim();
    if (!t || t.length > 80) continue;
    if (/(credit|credits|点数|积分|余额)/i.test(t) || /^\d{1,3}(,\d{3})+$/.test(t)) {
      const numMatch = t.match(/\b(\d{1,3}(?:,\d{3})+|\d{2,6})\b/);
      matches.push({
        text: t,
        number: numMatch ? Number.parseInt(numMatch[1].replace(/,/g, ""), 10) : null,
      });
    }
  }
  return matches.slice(0, 12);
}

function redactEmails(text) {
  return String(text || "").replace(
    /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
    "<redacted-email>"
  );
}

export async function healthCheck(cfg) {
  const store = new JobStore(cfg);
  const queue = store.summary();
  store.close();
  const settings = getEffectiveSettings(cfg);
  const creditsSnap = readCreditsSnapshot(cfg);
  const exhaust = creditsExhaustionSummary(creditsSnap);
  const readySnap = readReadySnapshot(cfg);

  const status = await isDedicatedChromeRunning(cfg);
  if (!status.running) {
    return {
      ok: false,
      chrome_running: false,
      cdp_base_url: cfg.cdpBaseUrl,
      profile_dir: cfg.profileDir,
      auth_state: "chrome_not_running",
      blocked: true,
      action_required:
        "请运行 flow_launch（或双击 /Applications/Google Flow Worker.app）启动独立 Google Flow Chrome 窗口。",
      max_running: settings.max_running,
      credits: creditsSnap?.credits ?? null,
      credits_reset_text: creditsSnap?.reset_text ?? null,
      credits_fetched_at_iso: creditsSnap?.fetched_at_iso ?? null,
      ...exhaust,
      worker_state: readySnap?.state || "idle",
      queue,
    };
  }

  const version = await getBrowserVersion(cfg.cdpBaseUrl);
  const targets = await listTargets(cfg.cdpBaseUrl);
  const target = pickFlowTarget(targets);
  if (!target) {
    return {
      ok: false,
      chrome_running: true,
      browser: version.Browser,
      cdp_base_url: cfg.cdpBaseUrl,
      auth_state: "no_page_target",
      blocked: true,
      action_required: "独立 Chrome 已运行但没有 Flow 页面，请重新调用 flow_launch。",
      queue,
    };
  }

  const snapshot = await withPageCDP(cfg.cdpBaseUrl, async (cdp) => {
    return cdp.evalJS(`(() => {
      const text = (document.body?.innerText || "").slice(0, 4000);
      const candidates = Array.from(document.querySelectorAll("button, [role='button'], span, div"))
        .map(el => (el.childElementCount === 0 ? (el.textContent || "").trim() : ""))
        .filter(t => t && t.length <= 60 && (/credit|点数|积分/i.test(t) || /^\\d{1,3}(,\\d{3})+$/.test(t)));
      return {
        url: location.href,
        title: document.title,
        readyState: document.readyState,
        visibilityState: document.visibilityState,
        bodySnippet: text.slice(0, 1200),
        creditTexts: Array.from(new Set(candidates)).slice(0, 20),
      };
    })()`);
  });

  const classified = classifyFlowPage(snapshot || {});
  const credits = extractCreditCandidates(snapshot?.creditTexts || []);

  return {
    ok: !classified.blocked && !exhaust.credits_exhausted,
    chrome_running: true,
    browser: version.Browser,
    cdp_base_url: cfg.cdpBaseUrl,
    profile_dir: cfg.profileDir,
    url: snapshot?.url || target.url,
    title: snapshot?.title || target.title,
    ready_state: snapshot?.readyState || null,
    visibility_state: snapshot?.visibilityState || null,
    ...classified,
    max_running: settings.max_running,
    credits: creditsSnap?.credits ?? null,
    credits_reset_text: creditsSnap?.reset_text ?? null,
    credits_fetched_at_iso: creditsSnap?.fetched_at_iso ?? null,
    plan_tier: creditsSnap?.plan_tier ?? null,
    ...exhaust,
    worker_state: readySnap?.state || "idle",
    credit_candidates: credits,
    queue,
  };
}

export async function inspectPage(cfg) {
  return withPageCDP(cfg.cdpBaseUrl, async (cdp, target) => {
    const dom = await cdp.evalJS(`(() => {
      const clean = (s) => (s || "").replace(/\\s+/g, " ").trim().slice(0, 120);
      const visible = (el) => {
        const r = el.getBoundingClientRect();
        const st = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && st.visibility !== "hidden" && st.display !== "none";
      };
      const buttons = Array.from(document.querySelectorAll("button, [role='button'], [role='tab'], [role='combobox']"))
        .filter(visible)
        .map(el => ({
          tag: el.tagName.toLowerCase(),
          role: el.getAttribute("role") || null,
          text: clean(el.innerText || el.textContent),
          ariaLabel: clean(el.getAttribute("aria-label")),
          ariaExpanded: el.getAttribute("aria-expanded"),
          disabled: Boolean(el.disabled || el.getAttribute("aria-disabled") === "true"),
        }))
        .filter(x => x.text || x.ariaLabel)
        .slice(0, 80);

      const inputs = Array.from(document.querySelectorAll("textarea, input, [contenteditable='true'], [role='textbox']"))
        .map(el => ({
          tag: el.tagName.toLowerCase(),
          type: el.getAttribute("type") || null,
          role: el.getAttribute("role") || null,
          placeholder: clean(el.getAttribute("placeholder") || el.getAttribute("aria-placeholder")),
          ariaLabel: clean(el.getAttribute("aria-label")),
          accept: el.getAttribute("accept") || null,
          multiple: Boolean(el.multiple),
          visible: visible(el),
        }))
        .slice(0, 30);

      const media = {
        videos: document.querySelectorAll("video").length,
        images: document.querySelectorAll("img").length,
      };

      return {
        url: location.href,
        title: document.title,
        buttons,
        inputs,
        media,
        bodyPreview: (document.body?.innerText || "").slice(0, 1200),
      };
    })()`);

    return {
      target_id: target.id,
      url: dom.url,
      title: dom.title,
      classification: classifyFlowPage({
        url: dom.url,
        title: dom.title,
        bodySnippet: dom.bodyPreview,
      }),
      media: dom.media,
      inputs: dom.inputs,
      buttons: dom.buttons.map((b) => ({
        ...b,
        text: redactEmails(b.text),
        ariaLabel: redactEmails(b.ariaLabel),
      })),
      body_preview: redactEmails(dom.bodyPreview),
    };
  });
}

export async function createPreviewGrid(videoPath, outPng) {
  const ffmpeg = findMediaBinary("ffmpeg", "FFMPEG_BIN");
  const ffprobe = findMediaBinary("ffprobe", "FFPROBE_BIN");
  if (!ffmpeg || !ffprobe) {
    return {
      preview_path: null,
      width: null,
      height: null,
      codec: null,
      duration_s: null,
      note: "ffmpeg/ffprobe not found in PATH; install ffmpeg to enable 2x2 preview grids.",
    };
  }

  const { stdout } = await execFileAsync(ffprobe, [
    "-v",
    "error",
    "-print_format",
    "json",
    "-show_format",
    "-show_streams",
    videoPath,
  ]);
  const probe = JSON.parse(stdout);
  const vStream = (probe.streams || []).find((s) => s.codec_type === "video") || {};
  const duration = Number.parseFloat(probe.format?.duration || vStream.duration || "0") || 0;

  const fps = duration > 0 ? Math.max(0.1, 4 / duration).toFixed(4) : "1";
  await execFileAsync(ffmpeg, [
    "-y",
    "-i",
    videoPath,
    "-vf",
    `fps=${fps},scale=360:-2,tile=2x2`,
    "-frames:v",
    "1",
    outPng,
  ]);

  return {
    preview_path: path.resolve(outPng),
    width: vStream.width || null,
    height: vStream.height || null,
    codec: vStream.codec_name || null,
    duration_s: duration,
  };
}
