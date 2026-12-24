import fs from "node:fs";
import path from "node:path";
import { withPageCDP } from "./cdp.mjs";
import { isDedicatedChromeRunning, launchDedicatedChrome } from "./chrome.mjs";
import { ensureRuntimeDirs } from "./config.mjs";
import { classifyFlowPage, createPreviewGrid } from "./flow.mjs";
import { JobStore, readSettings, writeSettings } from "./store.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const VIDEO_MODEL_ALIASES = {
  omni: "Omni 1.2 Flash",
  "omni-1.2-flash": "Omni 1.2 Flash",
  "omni-flash": "Omni 1.2 Flash",
  "veo-lite": "Veo 3.1 - Lite",
  "veo-3.1-lite": "Veo 3.1 - Lite",
  "veo-lite-lp": "Veo 3.1 - Lite [Lower Priority]",
  "veo-3.1-lite-lp": "Veo 3.1 - Lite [Lower Priority]",
};

const IMAGE_MODEL_ALIASES = {
  "nano-banana-3": "Nano Banana 3",
  nb3: "Nano Banana 3",
  "nano-banana-2.1": "Nano Banana 2.1",
  "nb2.1": "Nano Banana 2.1",
  "nano-banana-2-lite": "Nano Banana 2 Lite",
  "nb2-lite": "Nano Banana 2 Lite",
};

const THINKING_ALIASES = {
  low: { zh: "低", en: "Low" },
  medium: { zh: "中", en: "Medium" },
  high: { zh: "高", en: "High" },
  "低": { zh: "低", en: "Low" },
  "中": { zh: "中", en: "Medium" },
  "高": { zh: "高", en: "High" },
};

export function resolveModelLabel(model = "omni") {
  const key = String(model || "omni").trim().toLowerCase();
  return VIDEO_MODEL_ALIASES[key] || String(model);
}

export function resolveImageModelLabel(model = "nano-banana-3") {
  const key = String(model || "nano-banana-3").trim().toLowerCase();
  return IMAGE_MODEL_ALIASES[key] || String(model);
}

export function resolveThinkingLabels(level = "medium") {
  const key = String(level || "medium").trim().toLowerCase();
  return THINKING_ALIASES[key] || THINKING_ALIASES.medium;
}

export function durationToSliderIndex(durationS) {
  const d = Number.parseInt(String(durationS), 10);
  if (!Number.isInteger(d) || d < 3 || d > 15) {
    throw new Error(`Invalid duration=${durationS}: Google Flow Omni supports 3..15 seconds`);
  }
  return d - 3;
}

export function matchDownloadMenuItem(items, quality = "original") {
  const q = String(quality || "original").toLowerCase();
  if (!Array.isArray(items) || items.length === 0) return null;
  if (q === "gif" || q === "270p") {
    return items.find((m) => /gif|270p/i.test(m.text)) || null;
  }
  if (q === "original" || q === "orig") {
    return (
      items.find((m) => /原始尺寸|原始大小|original/i.test(m.text)) ||
      items.find((m) => !/gif/i.test(m.text)) ||
      items[0]
    );
  }
  if (q === "360p") return items.find((m) => /360p/i.test(m.text)) || null;
  if (q === "720p") return items.find((m) => /720p/i.test(m.text)) || null;
  if (q === "1080p") return items.find((m) => /1080p/i.test(m.text)) || null;
  if (q === "1k") return items.find((m) => /\b1k\b/i.test(m.text)) || null;
  if (q === "2k") return items.find((m) => /\b2k\b/i.test(m.text)) || null;
  if (q === "4k" || q === "2160p") return items.find((m) => /4k|2160p/i.test(m.text)) || null;
  if (q === "8k") return items.find((m) => /\b8k\b/i.test(m.text)) || null;
  return items.find((m) => m.text.toLowerCase().includes(q)) || null;
}

export function parseCreditsFromText(text) {
  const s = String(text || "");
  const m =
    s.match(/([\d,]+)\s*个\s*Google Flow\s*点数/i) ||
    s.match(/([\d,]+)\s*(?:Google Flow\s*)?credits/i);
  const credits = m ? Number.parseInt(m[1].replace(/,/g, ""), 10) : null;
  const resetMatch =
    s.match(/重置时间[：:]\s*([^\n]+)/) || s.match(/Resets?\s*(?:on|at)?[:\s]+([^\n]+)/i);
  const tierMatch = s.match(/\b(ULTRA|PRO|PLUS)\b/);
  return {
    credits,
    reset_text: resetMatch ? resetMatch[1].trim() : null,
    plan_tier: tierMatch ? tierMatch[1] : null,
  };
}

let inProcessQueue = Promise.resolve();
let lastSubmitAt = 0;

async function enforcePacingCooldown() {
  const minIntervalMs = Number.parseInt(process.env.GOOGLE_FLOW_COOLDOWN_MS || "2500", 10);
  if (!Number.isFinite(minIntervalMs) || minIntervalMs <= 0) return;
  const elapsed = Date.now() - lastSubmitAt;
  if (lastSubmitAt > 0 && elapsed < minIntervalMs) {
    const jitter = Math.floor(Math.random() * 800);
    await sleep(minIntervalMs - elapsed + jitter);
  }
  lastSubmitAt = Date.now();
}

function withFlowLock(cfg, fn) {
  const run = async () => {
    ensureRuntimeDirs(cfg);
    const lockPath = path.join(cfg.home, "worker.lock");
    const deadline = Date.now() + 60000;
    let fd = null;
    while (fd === null) {
      try {
        fd = fs.openSync(lockPath, "wx");
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
      } catch (err) {
        if (err.code !== "EEXIST") throw err;
        try {
          const raw = fs.readFileSync(lockPath, "utf-8");
          const info = JSON.parse(raw);
          let alive = false;
          if (Number.isInteger(info?.pid) && info.pid > 0) {
            try {
              process.kill(info.pid, 0);
              alive = true;
            } catch {}
          }
          const stat = fs.statSync(lockPath);
          if (!alive || Date.now() - stat.mtimeMs > 10 * 60 * 1000) {
            fs.unlinkSync(lockPath);
            continue;
          }
        } catch {}
        if (Date.now() > deadline) {
          throw new Error("Another google-flow-mcp task is currently active; try again shortly.");
        }
        await sleep(400);
      }
    }
    try {
      return await fn();
    } finally {
      try {
        fs.closeSync(fd);
      } catch {}
      try {
        fs.unlinkSync(lockPath);
      } catch {}
    }
  };

  const next = inProcessQueue.then(run, run);
  inProcessQueue = next.catch(() => {});
  return next;
}

async function closeAccountPopover(cdp) {
  const closed = await cdp.evalJS(`(() => {
    const body = document.body?.innerText || "";
    if (!body.includes("退出所有账号") && !body.includes("Sign out of all accounts")) return false;
    const closeBtn = Array.from(document.querySelectorAll('button')).find(b => {
      const r = b.getBoundingClientRect();
      const t = (b.innerText || "").trim();
      return r.width > 0 && r.height > 0 && r.left > 240 && r.left < 660 && r.top > 200 && r.top < 420 && t === "close";
    });
    if (closeBtn) {
      closeBtn.click();
      return true;
    }
    const acct = document.querySelector('[aria-label="账号详情"], [aria-label="Account details"]');
    if (acct) {
      acct.click();
      return true;
    }
    return false;
  })()`);
  if (closed) {
    await sleep(300);
  }
}

async function dismissBlockingOverlays(cdp) {
  await closeAccountPopover(cdp);
  for (let i = 0; i < 3; i++) {
    const clicked = await cdp.evalJS(`(() => {
      const visible = (el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const btn = Array.from(document.querySelectorAll('button')).find(b => {
        if (!visible(b)) return false;
        const t = (b.innerText || "").trim();
        return t === "跳过" || t === "Skip" || t === "开始使用" || t === "Get started";
      });
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, text: btn.innerText.trim() };
    })()`);
    if (!clicked) break;
    await cdp.click(clicked.x, clicked.y);
    await sleep(400);
  }
}

async function ensureAuthenticated(cdp) {
  const snap = await cdp.evalJS(`({
    url: location.href,
    title: document.title,
    bodySnippet: (document.body?.innerText || "").slice(0, 1200),
  })`);
  const cls = classifyFlowPage(snap);
  if (cls.blocked) {
    const err = new Error(`${cls.auth_state}: ${cls.action_required}`);
    err.authState = cls.auth_state;
    throw err;
  }
  return snap;
}

async function ensureProjectMediaView(cdp, cfg) {
  await ensureAuthenticated(cdp);
  await dismissBlockingOverlays(cdp);

  let url = await cdp.evalJS("location.href");
  if (/\/project\/[^/]+\/edit\//.test(url)) {
    const back = await cdp.evalJS(`(() => {
      const b = document.querySelector('button[aria-label*="返回"], button[aria-label*="Back"]');
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
    if (back) {
      await cdp.click(back.x, back.y);
      await sleep(1200);
      url = await cdp.evalJS("location.href");
    }
  }

  if (/\/project\/[^/]+\/(chat|tools|trash)/.test(url)) {
    const mediaLink = await cdp.evalJS(`(() => {
      const a = Array.from(document.querySelectorAll('a')).find(el => /所有媒体|All media/i.test(el.innerText || ""));
      if (!a) return null;
      const r = a.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
    if (mediaLink) {
      await cdp.click(mediaLink.x, mediaLink.y);
      await sleep(1200);
      url = await cdp.evalJS("location.href");
    }
  }

  if (!/^https:\/\/flow\.google\.com\/project\/[^/?#]+$/.test(url)) {
    const settings = readSettings(cfg);
    if (
      settings.defaultProjectUrl &&
      /^https:\/\/flow\.google\.com\/project\/[^/?#]+$/.test(settings.defaultProjectUrl)
    ) {
      await cdp.navigate(settings.defaultProjectUrl);
      await sleep(2200);
      url = await cdp.evalJS("location.href");
    }
  }

  if (!/^https:\/\/flow\.google\.com\/project\/[^/?#]+$/.test(url)) {
    await cdp.navigate(cfg.flowUrl);
    await sleep(2200);
    await ensureAuthenticated(cdp);
    const projTab = await cdp.evalJS(`(() => {
      const t = Array.from(document.querySelectorAll('button[role="tab"]')).find(b => /项目|Projects/i.test(b.innerText || ""));
      if (!t) return null;
      const r = t.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
    if (projTab) {
      await cdp.click(projTab.x, projTab.y);
      await sleep(1000);
    }
    const newBtn = await cdp.evalJS(`(() => {
      const b = Array.from(document.querySelectorAll('button')).find(el => /新建项目|New project/i.test(el.innerText || ""));
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
    if (!newBtn) {
      throw new Error("Could not find 'New project' button on Google Flow home page");
    }
    await cdp.click(newBtn.x, newBtn.y);
    await sleep(2500);
    await dismissBlockingOverlays(cdp);

    const mediaLink = await cdp.evalJS(`(() => {
      const a = Array.from(document.querySelectorAll('a')).find(el => /所有媒体|All media/i.test(el.innerText || ""));
      if (!a) return null;
      const r = a.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
    if (mediaLink) {
      await cdp.click(mediaLink.x, mediaLink.y);
      await sleep(1500);
    }
    url = await cdp.evalJS("location.href");
  }

  await dismissBlockingOverlays(cdp);
  const projectMatch = url.match(/^(https:\/\/flow\.google\.com\/project\/[^/?#]+)/);
  if (!projectMatch) {
    throw new Error(`Failed to enter Google Flow project media view (current URL: ${url})`);
  }
  writeSettings(cfg, { defaultProjectUrl: projectMatch[1] });
  return projectMatch[1];
}

export async function readLiveCredits(cdp) {
  const alreadyOpen = await cdp.evalJS(`(() => {
    const body = document.body?.innerText || "";
    return body.includes("退出所有账号") || body.includes("Sign out of all accounts");
  })()`);
  if (!alreadyOpen) {
    const clicked = await cdp.evalJS(`(() => {
      const el = document.querySelector('[aria-label="账号详情"], [aria-label="Account details"]');
      if (!el) return false;
      el.click();
      return true;
    })()`);
    if (!clicked) {
      return { credits: null, reset_text: null, plan_tier: null };
    }
  }
  let parsed = { credits: null, reset_text: null, plan_tier: null };
  for (let i = 0; i < 8; i++) {
    await sleep(250);
    const text = await cdp.evalJS(`document.body?.innerText || ""`);
    parsed = parseCreditsFromText(text);
    if (parsed.credits !== null) break;
  }
  await closeAccountPopover(cdp);
  return parsed;
}

export async function getFlowCredits(cfg) {
  const running = await isDedicatedChromeRunning(cfg);
  if (!running.running) {
    await launchDedicatedChrome(cfg, { focus: false });
  }
  return withFlowLock(cfg, async () => {
    return withPageCDP(cfg.cdpBaseUrl, async (cdp) => {
      const projectUrl = await ensureProjectMediaView(cdp, cfg);
      const info = await readLiveCredits(cdp);
      return { project_url: projectUrl, ...info };
    });
  });
}

async function switchDirectCommand(cdp, slashCommand) {
  // Always remove any active command chip so we start cleanly in the exact requested direct mode
  const removeCmd = await cdp.evalJS(`(() => {
    const b = document.querySelector('button[aria-label="移除命令"], button[aria-label*="Remove command"]');
    if (!b) return null;
    const r = b.getBoundingClientRect();
    return r.width > 0 ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
  })()`);
  if (removeCmd) {
    await cdp.click(removeCmd.x, removeCmd.y);
    await sleep(400);
  }

  await cdp.evalJS(`(() => {
    const box = document.querySelector('[role="textbox"]');
    if (!box) throw new Error("Prompt textbox not found");
    box.focus();
    document.execCommand("selectAll", false, null);
    document.execCommand("delete", false, null);
    document.execCommand("insertText", false, "/");
  })()`);
  await sleep(550);

  const optPt = await cdp.evalJS(`(() => {
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const el = Array.from(document.querySelectorAll('button, [role="option"], [role="menuitem"], div'))
      .find(e => visible(e) && (e.innerText || "").includes(${JSON.stringify(slashCommand)}) && (e.innerText || "").length < 60);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  if (!optPt) {
    throw new Error(`Could not find ${slashCommand} direct command in Flow slash menu`);
  }
  await cdp.click(optPt.x, optPt.y);
  await sleep(650);
}

async function clearComposerAttachmentsAndText(cdp) {
  for (let i = 0; i < 6; i++) {
    const rmPt = await cdp.evalJS(`(() => {
      const box = document.querySelector('[role="textbox"]');
      if (!box) return null;
      const boxRect = box.getBoundingClientRect();
      const closeBtns = Array.from(document.querySelectorAll('button')).filter(b => {
        const r = b.getBoundingClientRect();
        const aria = (b.getAttribute("aria-label") || "");
        const txt = (b.innerText || "").trim();
        return r.width > 0 && r.top > boxRect.top - 120 && r.bottom < boxRect.top + 10 &&
          (txt === "close" || /移除|remove|delete|clear/i.test(aria));
      });
      if (!closeBtns.length) return null;
      const r = closeBtns[0].getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
    if (!rmPt) break;
    await cdp.click(rmPt.x, rmPt.y);
    await sleep(250);
  }

  await cdp.evalJS(`(() => {
    const box = document.querySelector('[role="textbox"]');
    if (box) {
      box.focus();
      document.execCommand("selectAll", false, null);
      document.execCommand("delete", false, null);
    }
  })()`);
}

async function countComposerChips(cdp) {
  return cdp.evalJS(`(() => {
    return Array.from(document.querySelectorAll('img[alt="素材图片"], img[alt*="Asset" i], img[alt*="Ingredient" i]'))
      .filter(img => { const r = img.getBoundingClientRect(); return r.width > 16 && r.height > 16; }).length;
  })()`);
}

async function uploadAndPickViaButton(cdp, openPickerFn, rawPath, verifyDoneFn, { acceptUploadTerms = true } = {}) {
  const absPath = path.resolve(rawPath);
  if (!fs.existsSync(absPath)) {
    throw new Error(`Attachment not found: ${absPath}`);
  }
  const baseName = path.basename(absPath);

  await openPickerFn();
  await sleep(700);

  const uploadPt = await cdp.evalJS(`(() => {
    const b = Array.from(document.querySelectorAll('button')).find(el => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && /上传媒体|Upload media/i.test(el.innerText || "");
    });
    if (!b) return null;
    const r = b.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  if (!uploadPt) throw new Error("Upload media button not found in Flow asset picker");

  await cdp.uploadViaFileChooser(() => cdp.click(uploadPt.x, uploadPt.y), [absPath]);
  await sleep(1500);

  // Handle one-time upload rights confirmation dialog if displayed
  const agreePt = await cdp.evalJS(`(() => {
    const b = Array.from(document.querySelectorAll('button')).find(el => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && /^(我同意|I agree)$/i.test((el.innerText || "").trim());
    });
    if (!b) return null;
    const r = b.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  if (agreePt) {
    if (!acceptUploadTerms) {
      throw new Error(
        "First-time image upload rights dialog appeared; confirm manually or pass accept_upload_terms=true."
      );
    }
    await cdp.click(agreePt.x, agreePt.y);
    await sleep(1500);
  }

  const deadline = Date.now() + 45000;
  let picked = false;
  while (Date.now() < deadline) {
    if (await verifyDoneFn()) {
      picked = true;
      break;
    }

    const state = await cdp.evalJS(`(() => {
      const body = document.body?.innerText || "";
      const opts = Array.from(document.querySelectorAll('button[role="option"]'));
      const pickerOpen = opts.length > 0 || /上传媒体|Upload media/i.test(body);
      const topOpt = opts[0] || null;
      const topText = topOpt ? (topOpt.innerText || "").replace(/\\s+/g, " ").trim() : "";
      const uploading = /正在上传|Uploading/i.test(topText);
      const topReady = Boolean(topOpt && !uploading && topText.includes(${JSON.stringify(baseName)}));
      const r = topReady ? topOpt.getBoundingClientRect() : null;
      return {
        pickerOpen,
        uploading,
        topReady,
        target: r ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null,
      };
    })()`);

    if (!state.pickerOpen) {
      if (await verifyDoneFn()) {
        picked = true;
        break;
      }
      await openPickerFn();
      await sleep(700);
      continue;
    }
    if (state.topReady && state.target) {
      await cdp.click(state.target.x, state.target.y);
      await sleep(800);
      continue;
    }
    await sleep(800);
  }
  if (!picked) {
    await cdp.pressEscape();
    throw new Error(`Timed out verifying attached media for ${baseName}`);
  }
}

async function attachReferenceImages(cdp, filePaths, { acceptUploadTerms = true } = {}) {
  for (const rawPath of filePaths) {
    const beforeChips = await countComposerChips(cdp);
    const openPicker = async () => {
      const addPt = await cdp.evalJS(`(() => {
        const b = document.querySelector('button[aria-label="在提示框中添加素材"], button[aria-label*="Add media"]');
        if (!b) return null;
        const r = b.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      })()`);
      if (!addPt) throw new Error("Add media button not found in Flow composer");
      await cdp.click(addPt.x, addPt.y);
    };
    await uploadAndPickViaButton(
      cdp,
      openPicker,
      rawPath,
      async () => (await countComposerChips(cdp)) > beforeChips,
      { acceptUploadTerms }
    );
  }
}

async function attachAnimateSlot(cdp, slotLabelRegex, rawPath, { acceptUploadTerms = true } = {}) {
  const countSlotImgs = async () =>
    cdp.evalJS(`(() => {
      const box = document.querySelector('[role="textbox"]');
      if (!box) return 0;
      const br = box.getBoundingClientRect();
      return Array.from(document.querySelectorAll('img')).filter(img => {
        const r = img.getBoundingClientRect();
        return r.width >= 20 && r.width <= 120 && r.height >= 20 && r.height <= 120 &&
          r.left >= br.left - 30 && r.right <= br.right + 30 &&
          r.top >= br.top - 120 && r.bottom <= br.top + 10;
      }).length;
    })()`);

  const beforeImgs = await countSlotImgs();
  const openSlotPicker = async () => {
    const pt = await cdp.evalJS(`(() => {
      const re = new RegExp(${JSON.stringify(slotLabelRegex)}, "i");
      const b = Array.from(document.querySelectorAll('button')).find(el => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.top > 520 && re.test((el.innerText || "").trim());
      });
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
    if (!pt) throw new Error(`Animate frame slot button (${slotLabelRegex}) not found`);
    await cdp.click(pt.x, pt.y);
  };

  await uploadAndPickViaButton(
    cdp,
    openSlotPicker,
    rawPath,
    async () => (await countSlotImgs()) > beforeImgs,
    { acceptUploadTerms }
  );
}

async function clickRadioInSettings(cdp, regexSrc) {
  const pt = await cdp.evalJS(`(() => {
    const re = new RegExp(${JSON.stringify(regexSrc)}, "i");
    const b = Array.from(document.querySelectorAll('button[role="radio"]')).find(el => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && re.test((el.innerText || "").replace(/\\s+/g, " ").trim());
    });
    if (!b) return null;
    const r = b.getBoundingClientRect();
    return {
      x: r.x + r.width / 2,
      y: r.y + r.height / 2,
      checked:
        b.getAttribute("aria-checked") === "true" ||
        b.getAttribute("data-state") === "on" ||
        b.getAttribute("data-state") === "checked",
    };
  })()`);
  if (pt && !pt.checked) {
    await cdp.click(pt.x, pt.y);
    await sleep(300);
  }
}

async function selectModelInSettings(cdp, modelLabel) {
  const curModel = await cdp.evalJS(`(() => {
    const b = document.querySelector('button[aria-label="选择模型系列"], button[aria-label*="Select model"]');
    if (!b) return null;
    const r = b.getBoundingClientRect();
    return {
      text: (b.innerText || "").replace(/\\s+/g, " ").trim(),
      x: r.x + r.width / 2,
      y: r.y + r.height / 2,
    };
  })()`);
  if (curModel && !curModel.text.includes(modelLabel)) {
    await cdp.click(curModel.x, curModel.y);
    await sleep(450);
    const opt = await cdp.evalJS(`(() => {
      const el = Array.from(document.querySelectorAll('[role="menuitem"], [role="option"]'))
        .find(e => e.getBoundingClientRect().width > 0 && (e.innerText || "").includes(${JSON.stringify(modelLabel)}));
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
    if (!opt) {
      await cdp.pressEscape();
      await cdp.pressEscape();
      throw new Error(`Model option not found in Flow menu: ${modelLabel}`);
    }
    await cdp.click(opt.x, opt.y);
    await sleep(450);
  }
}

async function readSettingsCostSummary(cdp) {
  return cdp.evalJS(`(() => {
    const trig = document.querySelector('button[aria-label="设置触发器"], button[aria-label*="Settings trigger"]');
    const body = document.body?.innerText || "";
    const costMatch =
      body.match(/生成将消耗[\\s\\u00a0]*(\\d+)[\\s\\u00a0]*个点数/) ||
      body.match(/(?:will cost|uses?)[\\s\\u00a0]*(\\d+)[\\s\\u00a0]*credits?/i) ||
      Array.from(document.querySelectorAll('a'))
        .map(a => (a.innerText || "").trim())
        .map(t => t.match(/^(\\d+)\\s*(?:个点数|credits?)$/i))
        .find(Boolean);
    const sliderVal = document.querySelector('input[type="range"][aria-label="时长"], input[type="range"][aria-label*="Duration"]')?.value;
    return {
      trigger: trig ? trig.innerText.replace(/\\s+/g, " ").trim() : null,
      costText: costMatch ? costMatch[0] : null,
      costNum: costMatch ? Number.parseInt(costMatch[1], 10) : null,
      sliderVal: sliderVal != null ? Number(sliderVal) : null,
    };
  })()`);
}

async function configureVideoSettings(cdp, { model, aspectRatio, resolution, duration, count }) {
  const modelLabel = resolveModelLabel(model);
  const sliderIndex = durationToSliderIndex(duration);

  const trigPt = await cdp.evalJS(`(() => {
    const b = document.querySelector('button[aria-label="设置触发器"], button[aria-label*="Settings trigger"]');
    if (!b) return null;
    const r = b.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  if (!trigPt) throw new Error("Flow video settings trigger not found");
  await cdp.click(trigPt.x, trigPt.y);
  await sleep(600);

  await selectModelInSettings(cdp, modelLabel);
  await clickRadioInSettings(cdp, aspectRatio === "16:9" ? "16:9" : "9:16");
  if (resolution) {
    await clickRadioInSettings(cdp, `^${resolution}\\b`);
  }
  await clickRadioInSettings(cdp, `^x${count}$`);

  const sliderInfo = await cdp.evalJS(`(() => {
    const inp = document.querySelector('input[type="range"][aria-label="时长"], input[type="range"][aria-label*="Duration"]');
    if (!inp) return null;
    const r = inp.getBoundingClientRect();
    return {
      x: r.x,
      y: r.y,
      w: r.width,
      h: r.height,
      min: Number(inp.min || 0),
      max: Number(inp.max || 12),
      val: Number(inp.value),
    };
  })()`);
  if (sliderInfo) {
    const ratio = (sliderIndex - sliderInfo.min) / Math.max(1, sliderInfo.max - sliderInfo.min);
    const clickX = sliderInfo.x + 8 + ratio * Math.max(1, sliderInfo.w - 16);
    await cdp.click(clickX, sliderInfo.y + sliderInfo.h / 2);
    await sleep(250);

    for (let step = 0; step < 12; step++) {
      const curVal = await cdp.evalJS(
        `Number(document.querySelector('input[type="range"][aria-label="时长"], input[type="range"][aria-label*="Duration"]')?.value)`
      );
      if (curVal === sliderIndex) break;
      if (curVal < sliderIndex) {
        await cdp.pressKey("ArrowRight", "ArrowRight", 39);
      } else {
        await cdp.pressKey("ArrowLeft", "ArrowLeft", 37);
      }
      await sleep(120);
    }
  }

  await sleep(300);
  const summary = await readSettingsCostSummary(cdp);
  await cdp.pressEscape();
  await sleep(300);

  return {
    modelLabel,
    triggerLabel: summary.trigger,
    costText: summary.costText,
    estimatedCredits: Number.isFinite(summary.costNum) ? summary.costNum : null,
    actualDurationS: summary.sliderVal != null ? summary.sliderVal + 3 : duration,
  };
}

async function configureImageSettings(cdp, { model, aspectRatio, resolution, thinking, count }) {
  const modelLabel = resolveImageModelLabel(model);
  const thinkingLabels = resolveThinkingLabels(thinking);

  const trigPt = await cdp.evalJS(`(() => {
    const b = document.querySelector('button[aria-label="设置触发器"], button[aria-label*="Settings trigger"]');
    if (!b) return null;
    const r = b.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  if (!trigPt) throw new Error("Flow image settings trigger not found");
  await cdp.click(trigPt.x, trigPt.y);
  await sleep(600);

  // Aspect ratio dropdown (button[aria-label^="宽高比"] / "Aspect ratio")
  if (aspectRatio) {
    const ratioBtn = await cdp.evalJS(`(() => {
      const b = document.querySelector('button[aria-label^="宽高比"], button[aria-label^="Aspect ratio"]');
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { text: (b.innerText || "").replace(/\\s+/g, " ").trim(), x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
    if (ratioBtn && !ratioBtn.text.startsWith(aspectRatio)) {
      await cdp.click(ratioBtn.x, ratioBtn.y);
      await sleep(450);
      const opt = await cdp.evalJS(`(() => {
        const el = Array.from(document.querySelectorAll('[role="menuitemradio"], [role="menuitem"], [role="option"]'))
          .find(e => e.getBoundingClientRect().width > 0 && (e.innerText || "").trim().startsWith(${JSON.stringify(aspectRatio)}));
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      })()`);
      if (!opt) {
        await cdp.pressEscape();
        await cdp.pressEscape();
        throw new Error(`Aspect ratio not found in Flow image menu: ${aspectRatio}`);
      }
      await cdp.click(opt.x, opt.y);
      await sleep(400);
    }
  }

  await selectModelInSettings(cdp, modelLabel);
  if (resolution) {
    await clickRadioInSettings(cdp, `^${resolution}$`);
  }
  await clickRadioInSettings(cdp, `^(${thinkingLabels.zh}|${thinkingLabels.en})$`);
  await clickRadioInSettings(cdp, `^x${count}$`);

  await sleep(300);
  const summary = await readSettingsCostSummary(cdp);
  await cdp.pressEscape();
  await sleep(300);

  return {
    modelLabel,
    triggerLabel: summary.trigger,
    costText: summary.costText,
    estimatedCredits: Number.isFinite(summary.costNum) ? summary.costNum : null,
  };
}

async function downloadFromCurrentEditPage(cdp, cfg, { quality = "original", outputDir, filenamePrefix }) {
  const dlPt = await cdp.evalJS(`(() => {
    const b = document.querySelector('button[aria-label="下载媒体内容"], button[aria-label*="Download"]');
    if (!b) return null;
    const r = b.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  if (!dlPt) throw new Error("Download button not found on clip edit page");
  await cdp.click(dlPt.x, dlPt.y);
  await sleep(700);

  const items = await cdp.evalJS(`(() => {
    const clean = (s) => (s || "").replace(/\\s+/g, " ").trim();
    return Array.from(document.querySelectorAll('[role="menuitem"], [role="option"], [role="menu"] button'))
      .map(el => {
        const r = el.getBoundingClientRect();
        return {
          text: clean(el.innerText),
          cx: Math.round(r.x + r.width / 2),
          cy: Math.round(r.y + r.height / 2),
          w: Math.round(r.width),
        };
      })
      .filter(x => x.w > 0 && x.text);
  })()`);

  const targetItem = matchDownloadMenuItem(items, quality);
  if (!targetItem) {
    await cdp.pressEscape();
    throw new Error(
      `Requested download quality "${quality}" not found in menu: ${items.map((i) => i.text).join(" | ")}`
    );
  }

  const dl = await cdp.waitForDownload(
    () => cdp.click(targetItem.cx, targetItem.cy),
    outputDir || cfg.downloadsDir,
    { timeoutMs: 240000, filenamePrefix }
  );

  let preview = null;
  if (dl.path.toLowerCase().endsWith(".mp4")) {
    const previewPath = path.join(cfg.previewsDir, `${path.basename(dl.path, ".mp4")}_2x2.png`);
    preview = await createPreviewGrid(dl.path, previewPath);
  }

  return {
    ...dl,
    selected_option: targetItem.text,
    available_options: items.map((i) => i.text),
    preview,
  };
}

async function submitAndCollectMedia(cdp, cfg, store, job, {
  projectUrl,
  prompt,
  count,
  tileAltSelector,
  downloadQuality,
  outputDir,
  timeoutS,
}) {
  const beforeSnap = await cdp.evalJS(`(() => {
    const srcs = Array.from(document.querySelectorAll(${JSON.stringify(tileAltSelector)}))
      .filter(i => { const r = i.getBoundingClientRect(); return r.x > 240 && r.width > 80 && r.height > 80; })
      .map(i => i.src);
    const fails = Array.from(document.querySelectorAll('div'))
      .filter(d => {
        const r = d.getBoundingClientRect();
        const t = (d.innerText || "").trim();
        return r.x > 240 && r.width > 100 && r.width < 320 && r.height > 120 && r.height < 420 &&
          (/^(?:warning\\s*)?(?:失败|Failed)\\b/i.test(t) || /This result was blocked|我们将退还本次生成的费用|couldn't generate|failed to generate/i.test(t));
      });
    return { srcs, failCount: fails.length };
  })()`);
  const beforeSet = new Set(beforeSnap?.srcs || []);
  const beforeFailCount = beforeSnap?.failCount || 0;

  if (prompt && String(prompt).trim()) {
    await cdp.evalJS(`(() => {
      const box = document.querySelector('[role="textbox"]');
      box.focus();
      document.execCommand("insertText", false, ${JSON.stringify(String(prompt).trim())});
    })()`);
    await sleep(400);
  }

  await enforcePacingCooldown();

  const sendPt = await cdp.evalJS(`(() => {
    const b = document.querySelector('button[aria-label="开始生成"], button[aria-label*="Generate"]');
    if (!b || b.disabled) return null;
    const r = b.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  if (!sendPt) {
    throw new Error("Generate button is disabled or missing");
  }

  await cdp.click(sendPt.x, sendPt.y);
  store.updateJob(job.id, { state: "running" });

  const deadline = Date.now() + timeoutS * 1000;
  let newTiles = [];
  while (Date.now() < deadline) {
    await sleep(2500);
    await ensureAuthenticated(cdp);
    const snap = await cdp.evalJS(`(() => {
      const tiles = Array.from(document.querySelectorAll(${JSON.stringify(tileAltSelector)}))
        .map(img => {
          const r = img.getBoundingClientRect();
          return { src: img.src, x: r.x + r.width / 2, y: r.y + r.height / 2, left: r.x, w: r.width, h: r.height };
        })
        .filter(t => t.left > 240 && t.w > 80 && t.h > 80);
      const fails = Array.from(document.querySelectorAll('div'))
        .filter(d => {
          const r = d.getBoundingClientRect();
          const t = (d.innerText || "").trim();
          return r.x > 240 && r.width > 100 && r.width < 320 && r.height > 120 && r.height < 420 &&
            (/^(?:warning\\s*)?(?:失败|Failed)\\b/i.test(t) || /This result was blocked|我们将退还本次生成的费用|couldn't generate|failed to generate/i.test(t));
        })
        .map(d => (d.innerText || "").replace(/\\s+/g, " ").trim().slice(0, 220));
      const body = document.body?.innerText || "";
      const pcts = body.match(/\\b\\d{1,3}%/g) || [];
      return { tiles, fails, pcts };
    })()`);

    const fresh = snap.tiles.filter((t) => !beforeSet.has(t.src));
    if (fresh.length >= count && snap.pcts.length === 0) {
      newTiles = fresh.slice(0, count);
      break;
    }
    if (snap.fails.length > beforeFailCount && snap.pcts.length === 0 && fresh.length === 0) {
      throw new Error(`Google Flow generation failed: ${snap.fails[0]}`);
    }
  }

  if (newTiles.length === 0) {
    throw new Error(`Timed out waiting for Google Flow generation (${timeoutS}s)`);
  }

  store.updateJob(job.id, { state: "downloading" });

  const downloads = [];
  const clipUrls = [];
  for (let idx = 0; idx < newTiles.length; idx++) {
    const targetSrc = newTiles[idx].src;
    const tilePt = await cdp.evalJS(`(() => {
      const img = Array.from(document.querySelectorAll('img')).find(i => {
        const r = i.getBoundingClientRect();
        return i.src === ${JSON.stringify(targetSrc)} && r.x > 240 && r.width > 80 && r.height > 80;
      });
      if (!img) return null;
      const r = img.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
    if (!tilePt) continue;

    await cdp.click(tilePt.x, tilePt.y);

    let editUrl = null;
    for (let w = 0; w < 20; w++) {
      await sleep(500);
      const cur = await cdp.evalJS(`({
        url: location.href,
        hasDl: Boolean(document.querySelector('button[aria-label="下载媒体内容"], button[aria-label*="Download"]')),
      })`);
      if (cur.url.includes("/edit/") && cur.hasDl) {
        editUrl = cur.url;
        break;
      }
    }
    if (!editUrl) {
      throw new Error(`Media edit page did not load after clicking tile ${idx + 1}`);
    }
    clipUrls.push(editUrl);

    const dl = await downloadFromCurrentEditPage(cdp, cfg, {
      quality: downloadQuality,
      outputDir,
      filenamePrefix: `flow_${job.id}_${idx + 1}`,
    });
    downloads.push({ clip_url: editUrl, ...dl });

    const backPt = await cdp.evalJS(`(() => {
      const b = document.querySelector('button[aria-label*="返回"], button[aria-label*="Back"]');
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
    if (backPt) {
      await cdp.click(backPt.x, backPt.y);
      await sleep(1200);
    } else {
      await cdp.navigate(projectUrl);
      await sleep(1500);
    }
  }

  const creditsInfo = await readLiveCredits(cdp);
  const outputPaths = downloads.map((d) => d.path);
  const firstPreview =
    downloads.find((d) => d.preview?.preview_path)?.preview?.preview_path || outputPaths[0] || null;

  store.updateJob(job.id, {
    state: "done",
    credits_after: creditsInfo.credits,
    clip_urls_json: JSON.stringify(clipUrls),
    output_paths_json: JSON.stringify(outputPaths),
    preview_path: firstPreview,
  });

  return { downloads, creditsInfo };
}

export async function generateVideo(cfg, opts) {
  const {
    prompt,
    attachments = [],
    model = "omni",
    aspect_ratio: aspectRatio = "9:16",
    resolution = "720p",
    duration = 8,
    count = 1,
    download_quality: downloadQuality = "original",
    output_dir: outputDir = cfg.downloadsDir,
    max_credits: maxCredits = cfg.maxCreditsPerJob,
    timeout_s: timeoutS = 300,
    accept_upload_terms: acceptUploadTerms = true,
  } = opts;

  if (!prompt || !String(prompt).trim()) throw new Error("prompt is required");
  if (!["16:9", "9:16"].includes(aspectRatio)) {
    throw new Error(`Invalid aspect_ratio: ${aspectRatio} (expected 16:9 or 9:16)`);
  }
  if (!["360p", "720p"].includes(resolution)) {
    throw new Error(`Invalid resolution: ${resolution} (expected 360p or 720p)`);
  }
  if (![1, 2, 3, 4].includes(count)) throw new Error(`Invalid count: ${count} (expected 1..4)`);
  durationToSliderIndex(duration);

  const running = await isDedicatedChromeRunning(cfg);
  if (!running.running) await launchDedicatedChrome(cfg, { focus: false });

  return withFlowLock(cfg, async () => {
    const store = new JobStore(cfg);
    const job = store.createJob({
      kind: "video",
      model: resolveModelLabel(model),
      resolution,
      durationS: duration,
      aspectRatio,
      prompt: String(prompt).trim(),
      attachments,
    });

    try {
      return await withPageCDP(cfg.cdpBaseUrl, async (cdp) => {
        const projectUrl = await ensureProjectMediaView(cdp, cfg);
        await switchDirectCommand(cdp, "/video");
        await clearComposerAttachmentsAndText(cdp);

        if (attachments.length > 0) {
          await attachReferenceImages(cdp, attachments, { acceptUploadTerms });
        }

        const conf = await configureVideoSettings(cdp, {
          model,
          aspectRatio,
          resolution,
          duration,
          count,
        });

        store.updateJob(job.id, { state: "submitting", estimated_credits: conf.estimatedCredits });
        if (conf.estimatedCredits !== null && conf.estimatedCredits > maxCredits) {
          throw new Error(
            `Credit safety guard: Flow estimates ${conf.estimatedCredits} credits (> max_credits=${maxCredits}).`
          );
        }

        const { downloads, creditsInfo } = await submitAndCollectMedia(cdp, cfg, store, job, {
          projectUrl,
          prompt,
          count,
          tileAltSelector: 'img[alt="生成的视频缩略图"], img[alt*="Generated video" i]',
          downloadQuality,
          outputDir,
          timeoutS,
        });

        return {
          job_id: job.id,
          kind: "video",
          state: "done",
          project_url: projectUrl,
          model: conf.modelLabel,
          trigger: conf.triggerLabel,
          aspect_ratio: aspectRatio,
          resolution,
          duration_s: conf.actualDurationS,
          count: downloads.length,
          estimated_credits: conf.estimatedCredits,
          credits_after: creditsInfo.credits,
          reset_text: creditsInfo.reset_text,
          downloads,
        };
      });
    } catch (err) {
      store.updateJob(job.id, { state: err.authState ? "blocked" : "failed", error: err.message });
      throw err;
    } finally {
      store.close();
    }
  });
}

export async function generateImage(cfg, opts) {
  const {
    prompt,
    attachments = [],
    model = "nano-banana-3",
    aspect_ratio: aspectRatio = "9:16",
    resolution = "2K",
    thinking = "medium",
    count = 1,
    download_quality: downloadQuality = "original",
    output_dir: outputDir = cfg.downloadsDir,
    max_credits: maxCredits = cfg.maxCreditsPerJob,
    timeout_s: timeoutS = 180,
    accept_upload_terms: acceptUploadTerms = true,
  } = opts;

  if (!prompt || !String(prompt).trim()) throw new Error("prompt is required");
  if (!["1K", "2K"].includes(resolution)) {
    throw new Error(`Invalid image resolution: ${resolution} (expected 1K or 2K; use download_quality=4k/8k to upscale)`);
  }
  if (![1, 2, 3, 4].includes(count)) throw new Error(`Invalid count: ${count} (expected 1..4)`);

  const running = await isDedicatedChromeRunning(cfg);
  if (!running.running) await launchDedicatedChrome(cfg, { focus: false });

  return withFlowLock(cfg, async () => {
    const store = new JobStore(cfg);
    const job = store.createJob({
      kind: "image",
      model: resolveImageModelLabel(model),
      resolution,
      durationS: null,
      aspectRatio,
      prompt: String(prompt).trim(),
      attachments,
    });

    try {
      return await withPageCDP(cfg.cdpBaseUrl, async (cdp) => {
        const projectUrl = await ensureProjectMediaView(cdp, cfg);
        await switchDirectCommand(cdp, "/image");
        await clearComposerAttachmentsAndText(cdp);

        if (attachments.length > 0) {
          await attachReferenceImages(cdp, attachments, { acceptUploadTerms });
        }

        const conf = await configureImageSettings(cdp, {
          model,
          aspectRatio,
          resolution,
          thinking,
          count,
        });

        store.updateJob(job.id, { state: "submitting", estimated_credits: conf.estimatedCredits });
        if (conf.estimatedCredits !== null && conf.estimatedCredits > maxCredits) {
          throw new Error(
            `Credit safety guard: Flow estimates ${conf.estimatedCredits} credits (> max_credits=${maxCredits}).`
          );
        }

        const { downloads, creditsInfo } = await submitAndCollectMedia(cdp, cfg, store, job, {
          projectUrl,
          prompt,
          count,
          tileAltSelector: 'img[alt="显示用户图片的图块"], img[alt*="image tile" i]',
          downloadQuality,
          outputDir,
          timeoutS,
        });

        return {
          job_id: job.id,
          kind: "image",
          state: "done",
          project_url: projectUrl,
          model: conf.modelLabel,
          trigger: conf.triggerLabel,
          aspect_ratio: aspectRatio,
          resolution,
          thinking,
          count: downloads.length,
          estimated_credits: conf.estimatedCredits,
          credits_after: creditsInfo.credits,
          reset_text: creditsInfo.reset_text,
          downloads,
        };
      });
    } catch (err) {
      store.updateJob(job.id, { state: err.authState ? "blocked" : "failed", error: err.message });
      throw err;
    } finally {
      store.close();
    }
  });
}

export async function animateFrames(cfg, opts) {
  const {
    start_frame: startFrame,
    end_frame: endFrame = null,
    prompt = "Smooth natural cinematic motion transitioning cleanly between frames.",
    model = "omni",
    aspect_ratio: aspectRatio = "9:16",
    resolution = "720p",
    duration = 8,
    count = 1,
    download_quality: downloadQuality = "original",
    output_dir: outputDir = cfg.downloadsDir,
    max_credits: maxCredits = cfg.maxCreditsPerJob,
    timeout_s: timeoutS = 300,
    accept_upload_terms: acceptUploadTerms = true,
  } = opts;

  if (!startFrame) throw new Error("start_frame is required");
  if (!["16:9", "9:16"].includes(aspectRatio)) {
    throw new Error(`Invalid aspect_ratio: ${aspectRatio} (expected 16:9 or 9:16)`);
  }
  if (!["360p", "720p"].includes(resolution)) {
    throw new Error(`Invalid resolution: ${resolution} (expected 360p or 720p)`);
  }
  if (![1, 2, 3, 4].includes(count)) throw new Error(`Invalid count: ${count} (expected 1..4)`);
  durationToSliderIndex(duration);

  const running = await isDedicatedChromeRunning(cfg);
  if (!running.running) await launchDedicatedChrome(cfg, { focus: false });

  const frameList = endFrame ? [startFrame, endFrame] : [startFrame];

  return withFlowLock(cfg, async () => {
    const store = new JobStore(cfg);
    const job = store.createJob({
      kind: "animate",
      model: resolveModelLabel(model),
      resolution,
      durationS: duration,
      aspectRatio,
      prompt: String(prompt || "").trim(),
      attachments: frameList,
    });

    try {
      return await withPageCDP(cfg.cdpBaseUrl, async (cdp) => {
        const projectUrl = await ensureProjectMediaView(cdp, cfg);
        await switchDirectCommand(cdp, "/animate");
        await clearComposerAttachmentsAndText(cdp);

        await attachAnimateSlot(cdp, "^(开始|Start)$", startFrame, { acceptUploadTerms });
        if (endFrame) {
          await attachAnimateSlot(cdp, "^(结束|End)$", endFrame, { acceptUploadTerms });
        }

        const conf = await configureVideoSettings(cdp, {
          model,
          aspectRatio,
          resolution,
          duration,
          count,
        });

        store.updateJob(job.id, { state: "submitting", estimated_credits: conf.estimatedCredits });
        if (conf.estimatedCredits !== null && conf.estimatedCredits > maxCredits) {
          throw new Error(
            `Credit safety guard: Flow estimates ${conf.estimatedCredits} credits (> max_credits=${maxCredits}).`
          );
        }

        const { downloads, creditsInfo } = await submitAndCollectMedia(cdp, cfg, store, job, {
          projectUrl,
          prompt,
          count,
          tileAltSelector: 'img[alt="生成的视频缩略图"], img[alt*="Generated video" i]',
          downloadQuality,
          outputDir,
          timeoutS,
        });

        return {
          job_id: job.id,
          kind: "animate",
          state: "done",
          project_url: projectUrl,
          model: conf.modelLabel,
          trigger: conf.triggerLabel,
          start_frame: path.resolve(startFrame),
          end_frame: endFrame ? path.resolve(endFrame) : null,
          aspect_ratio: aspectRatio,
          resolution,
          duration_s: conf.actualDurationS,
          count: downloads.length,
          estimated_credits: conf.estimatedCredits,
          credits_after: creditsInfo.credits,
          reset_text: creditsInfo.reset_text,
          downloads,
        };
      });
    } catch (err) {
      store.updateJob(job.id, { state: err.authState ? "blocked" : "failed", error: err.message });
      throw err;
    } finally {
      store.close();
    }
  });
}

export async function downloadClip(
  cfg,
  { jobId = null, clipUrl = null, clipIndex = 0, quality = "original", outputDir = cfg.downloadsDir }
) {
  let targetUrl = clipUrl;
  if (!targetUrl && jobId) {
    const store = new JobStore(cfg);
    const job = store.getJob(jobId);
    store.close();
    if (!job) throw new Error(`Job not found: ${jobId}`);
    targetUrl = job.clip_urls?.[clipIndex] || null;
  }
  if (!targetUrl) {
    throw new Error("Provide either clip_url or a job_id that recorded clip_urls");
  }

  const running = await isDedicatedChromeRunning(cfg);
  if (!running.running) {
    await launchDedicatedChrome(cfg, { focus: false });
  }

  return withFlowLock(cfg, async () => {
    return withPageCDP(cfg.cdpBaseUrl, async (cdp) => {
      await cdp.navigate(targetUrl);
      for (let w = 0; w < 20; w++) {
        await sleep(500);
        const ready = await cdp.evalJS(
          `Boolean(document.querySelector('button[aria-label="下载媒体内容"], button[aria-label*="Download"]'))`
        );
        if (ready) break;
      }
      await ensureAuthenticated(cdp);

      const dl = await downloadFromCurrentEditPage(cdp, cfg, {
        quality,
        outputDir,
        filenamePrefix: `flow_export_${quality}`,
      });
      return {
        clip_url: targetUrl,
        quality,
        ...dl,
      };
    });
  });
}
