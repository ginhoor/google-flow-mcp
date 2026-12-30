import fs from "node:fs";
import path from "node:path";
import { withPageCDP } from "./cdp.mjs";
import { isDedicatedChromeRunning, launchDedicatedChrome } from "./chrome.mjs";
import { detectInsufficientCreditsText, recordCredits } from "./credits.mjs";
import { classifyFlowPage, createPreviewGrid } from "./flow.mjs";
import { inspectMediaFile } from "./media.mjs";
import { JobStore, readSettings, writeSettings } from "./store.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const VIDEO_MODEL_ALIASES = Object.freeze(
  Object.assign(Object.create(null), {
    omni: "Omni 1.2 Flash",
    "omni-1.2-flash": "Omni 1.2 Flash",
    "omni-flash": "Omni 1.2 Flash",
    "omni 1.2 flash": "Omni 1.2 Flash",
    "veo-lite": "Veo 3.1 - Lite",
    "veo-3.1-lite": "Veo 3.1 - Lite",
    "veo 3.1 - lite": "Veo 3.1 - Lite",
    "veo-lite-lp": "Veo 3.1 - Lite [Lower Priority]",
    "veo-3.1-lite-lp": "Veo 3.1 - Lite [Lower Priority]",
    "veo 3.1 - lite [lower priority]": "Veo 3.1 - Lite [Lower Priority]",
  })
);

export const IMAGE_MODEL_ALIASES = Object.freeze(
  Object.assign(Object.create(null), {
    "nano-banana-3": "Nano Banana 3",
    nb3: "Nano Banana 3",
    "nano banana 3": "Nano Banana 3",
    "nano-banana-2.1": "Nano Banana 2.1",
    "nb2.1": "Nano Banana 2.1",
    "nano banana 2.1": "Nano Banana 2.1",
    "nano-banana-2-lite": "Nano Banana 2 Lite",
    "nb2-lite": "Nano Banana 2 Lite",
    "nano banana 2 lite": "Nano Banana 2 Lite",
  })
);

export const THINKING_ALIASES = Object.freeze(
  Object.assign(Object.create(null), {
    low: { zh: "低", en: "Low" },
    medium: { zh: "中", en: "Medium" },
    high: { zh: "高", en: "High" },
    "低": { zh: "低", en: "Low" },
    "中": { zh: "中", en: "Medium" },
    "高": { zh: "高", en: "High" },
  })
);

export function resolveModelLabel(model = "omni") {
  const key = String(model || "omni").trim().toLowerCase();
  return Object.hasOwn(VIDEO_MODEL_ALIASES, key) ? VIDEO_MODEL_ALIASES[key] : String(model);
}

export function resolveImageModelLabel(model = "nano-banana-3") {
  const key = String(model || "nano-banana-3").trim().toLowerCase();
  return Object.hasOwn(IMAGE_MODEL_ALIASES, key) ? IMAGE_MODEL_ALIASES[key] : String(model);
}

export function resolveThinkingLabels(level = "medium") {
  const key = String(level || "medium").trim().toLowerCase();
  return Object.hasOwn(THINKING_ALIASES, key) ? THINKING_ALIASES[key] : THINKING_ALIASES.medium;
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

export async function waitForTextbox(cdp, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await cdp.evalJS(`Boolean(document.querySelector('[role="textbox"]'))`);
    if (ok) return true;
    await sleep(300);
  }
  return false;
}

export async function closeAccountPopover(cdp) {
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
  if (closed) await sleep(300);
}

export async function dismissBlockingOverlays(cdp) {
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
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
    if (!clicked) break;
    await cdp.click(clicked.x, clicked.y);
    await sleep(400);
  }
}

export async function ensureAuthenticated(cdp) {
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

export async function ensureProjectReady(cdp, cfg) {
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
      await sleep(1000);
      url = await cdp.evalJS("location.href");
    }
  }

  let match = url.match(/^(https:\/\/flow\.google\.com\/project\/[^/?#]+)/);
  if (!match) {
    const settings = readSettings(cfg);
    if (
      settings.defaultProjectUrl &&
      /^https:\/\/flow\.google\.com\/project\/[^/?#]+$/.test(settings.defaultProjectUrl)
    ) {
      await cdp.navigate(settings.defaultProjectUrl);
      await waitForTextbox(cdp, 10000);
      url = await cdp.evalJS("location.href");
      match = url.match(/^(https:\/\/flow\.google\.com\/project\/[^/?#]+)/);
    }
  }

  if (!match) {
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
    await waitForTextbox(cdp, 12000);
    await dismissBlockingOverlays(cdp);
    url = await cdp.evalJS("location.href");
    match = url.match(/^(https:\/\/flow\.google\.com\/project\/[^/?#]+)/);
  }

  if (!match) {
    throw new Error(`Failed to enter Google Flow project workspace (current URL: ${url})`);
  }
  await dismissBlockingOverlays(cdp);
  writeSettings(cfg, { defaultProjectUrl: match[1] });
  return match[1];
}

export async function openNewChat(cdp, cfg) {
  const projectUrl = await ensureProjectReady(cdp, cfg);

  // Prefer instant SPA button "发起新对话"
  const newChatPt = await cdp.evalJS(`(() => {
    const b = document.querySelector('button[aria-label="发起新对话"], button[aria-label*="New chat"]');
    if (!b) return null;
    const r = b.getBoundingClientRect();
    return r.width > 0 ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
  })()`);
  if (newChatPt) {
    await cdp.click(newChatPt.x, newChatPt.y);
    await sleep(600);
  } else {
    await cdp.navigate(`${projectUrl}/chat/new`);
    await waitForTextbox(cdp, 12000);
  }
  await dismissBlockingOverlays(cdp);
  if (!(await waitForTextbox(cdp, 8000))) {
    throw new Error("Flow new chat composer textbox did not mount");
  }
  return projectUrl;
}

export async function openChatUrl(cdp, chatUrl) {
  const current = await cdp.evalJS("location.href");
  if (current === chatUrl) {
    await dismissBlockingOverlays(cdp);
    return;
  }

  // If on edit page, back first
  if (/\/edit\//.test(current)) {
    const back = await cdp.evalJS(`(() => {
      const b = document.querySelector('button[aria-label*="返回"], button[aria-label*="Back"]');
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
    if (back) {
      await cdp.click(back.x, back.y);
      await sleep(700);
    }
  }

  // Prefer instant SPA sidebar click if matching chat link is visible
  const relPath = new URL(chatUrl).pathname;
  const linkPt = await cdp.evalJS(`(() => {
    const a = Array.from(document.querySelectorAll('a')).find(el => el.getAttribute('href') === ${JSON.stringify(relPath)});
    if (!a) return null;
    const r = a.getBoundingClientRect();
    return r.width > 0 && r.height > 0 ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
  })()`);
  if (linkPt) {
    await cdp.click(linkPt.x, linkPt.y);
    await sleep(700);
  } else {
    await cdp.navigate(chatUrl);
    await waitForTextbox(cdp, 12000);
  }
  await dismissBlockingOverlays(cdp);
}

export async function readLiveCredits(cdp, cfg = null) {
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
  if (cfg && parsed.credits !== null) {
    recordCredits(cfg, parsed, "live");
  }
  return parsed;
}

export async function getFlowCredits(cfg) {
  const running = await isDedicatedChromeRunning(cfg);
  if (!running.running) {
    await launchDedicatedChrome(cfg, { focus: false });
  }
  return withPageCDP(cfg.cdpBaseUrl, async (cdp) => {
    const projectUrl = await ensureProjectReady(cdp, cfg);
    const info = await readLiveCredits(cdp, cfg);
    return { project_url: projectUrl, ...info };
  });
}

async function switchDirectCommand(cdp, slashCommand) {
  const removeCmd = await cdp.evalJS(`(() => {
    const b = document.querySelector('button[aria-label="移除命令"], button[aria-label*="Remove command"]');
    if (!b) return null;
    const r = b.getBoundingClientRect();
    return r.width > 0 ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
  })()`);
  if (removeCmd) {
    await cdp.click(removeCmd.x, removeCmd.y);
    await sleep(350);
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
  await sleep(600);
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
        return r.width > 0 && r.top > 500 && re.test((el.innerText || "").trim());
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
      bodySnippet: body.slice(-1000),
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
  if (resolution) await clickRadioInSettings(cdp, `^${resolution}\\b`);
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
      if (curVal < sliderIndex) await cdp.pressKey("ArrowRight", "ArrowRight", 39);
      else await cdp.pressKey("ArrowLeft", "ArrowLeft", 37);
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
    insufficientBanner: detectInsufficientCreditsText(summary.bodySnippet),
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
  if (resolution) await clickRadioInSettings(cdp, `^${resolution}$`);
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
    insufficientBanner: detectInsufficientCreditsText(summary.bodySnippet),
  };
}

/**
 * Prepare and submit a single queued job in its own fresh isolated Flow chat (/project/<pid>/chat/new).
 * Enforces live credit balance + max_credits BEFORE clicking Generate.
 * Tracks `pressed` so failures after clicking Generate transition cleanly to `unconfirmed` (never double-spent).
 */
export async function submitJobInNewChat(cdp, cfg, job, { availableCredits, resetText, onBeforePress }) {
  const req = job.request || {};
  const projectUrl = await openNewChat(cdp, cfg);

  const slashCmd = job.kind === "image" ? "/image" : job.kind === "animate" ? "/animate" : "/video";
  await switchDirectCommand(cdp, slashCmd);
  await clearComposerAttachmentsAndText(cdp);

  if (job.kind === "animate") {
    await attachAnimateSlot(cdp, "^(开始|Start)$", req.start_frame, {
      acceptUploadTerms: req.accept_upload_terms !== false,
    });
    if (req.end_frame) {
      await attachAnimateSlot(cdp, "^(结束|End)$", req.end_frame, {
        acceptUploadTerms: req.accept_upload_terms !== false,
      });
    }
  } else if (Array.isArray(req.attachments) && req.attachments.length > 0) {
    await attachReferenceImages(cdp, req.attachments, {
      acceptUploadTerms: req.accept_upload_terms !== false,
    });
  }

  let conf;
  if (job.kind === "image") {
    conf = await configureImageSettings(cdp, {
      model: req.model || "nano-banana-3",
      aspectRatio: req.aspect_ratio || "9:16",
      resolution: req.resolution || "2K",
      thinking: req.thinking || "medium",
      count: req.count || 1,
    });
  } else {
    conf = await configureVideoSettings(cdp, {
      model: req.model || "omni",
      aspectRatio: req.aspect_ratio || "9:16",
      resolution: req.resolution || "720p",
      duration: req.duration || 8,
      count: req.count || 1,
    });
  }

  const liveCost = conf.estimatedCredits ?? job.estimated_credits ?? 0;
  const maxCredits = req.max_credits ?? cfg.maxCreditsPerJob;

  if (conf.insufficientBanner) {
    const err = new Error(`credits_exhausted: ${conf.insufficientBanner}`);
    err.code = "credits_exhausted";
    throw err;
  }
  if (liveCost > maxCredits) {
    const err = new Error(
      `credit_cap_exceeded: Flow estimates ${liveCost} credits (> max_credits=${maxCredits})`
    );
    err.code = "credit_cap_exceeded";
    throw err;
  }
  if (liveCost > 0 && availableCredits !== null && availableCredits !== undefined && availableCredits < liveCost) {
    const suffix = resetText ? ` (resets ${resetText})` : "";
    const err = new Error(
      `credits_exhausted: need ${liveCost} Flow credits, only ${availableCredits} remaining${suffix}`
    );
    err.code = "credits_exhausted";
    throw err;
  }

  if (req.prompt && String(req.prompt).trim()) {
    await cdp.evalJS(`(() => {
      const box = document.querySelector('[role="textbox"]');
      box.focus();
      document.execCommand("insertText", false, ${JSON.stringify(String(req.prompt).trim())});
    })()`);
    await sleep(350);
  }

  const sendState = await cdp.evalJS(`(() => {
    const b = document.querySelector('button[aria-label="开始生成"], button[aria-label*="Generate"]');
    const body = document.body?.innerText || "";
    if (!b) return { missing: true, body: body.slice(-800) };
    const r = b.getBoundingClientRect();
    return {
      missing: false,
      disabled: Boolean(b.disabled || b.getAttribute("aria-disabled") === "true"),
      x: r.x + r.width / 2,
      y: r.y + r.height / 2,
      body: body.slice(-800),
    };
  })()`);

  const preSendCreditErr = detectInsufficientCreditsText(sendState.body);
  if (preSendCreditErr) {
    const err = new Error(`credits_exhausted: ${preSendCreditErr}`);
    err.code = "credits_exhausted";
    throw err;
  }
  if (sendState.missing || sendState.disabled) {
    throw new Error("send_not_ready: Generate button is disabled or missing");
  }

  if (onBeforePress) {
    await onBeforePress(conf);
  }

  // Commit point: mark pressed = true so any failure after click becomes `unconfirmed`
  await cdp.click(sendState.x, sendState.y);

  // Wait up to 12s for Flow to bind a unique /project/<pid>/chat/<uuid> URL (or show immediate credit error)
  let chatUrl = null;
  for (let i = 0; i < 24; i++) {
    await sleep(500);
    const snap = await cdp.evalJS(`({
      url: location.href,
      body: (document.body?.innerText || "").slice(-1000),
    })`);
    const creditErr = detectInsufficientCreditsText(snap.body);
    if (creditErr) {
      const err = new Error(`credits_exhausted: ${creditErr}`);
      err.code = "credits_exhausted";
      throw err;
    }
    if (/\/project\/[^/]+\/chat\/(?!new)[a-z0-9-]+/i.test(snap.url)) {
      chatUrl = snap.url;
      break;
    }
  }

  if (!chatUrl) {
    const err = new Error("chat_bind_unconfirmed: Generate was clicked but chat URL did not transition from /chat/new");
    err.pressed = true;
    throw err;
  }

  return {
    projectUrl,
    chatUrl,
    conf,
    estimatedCredits: liveCost,
  };
}

export function buildEditUrlFromTile(chatUrl, tileId) {
  if (!chatUrl || !tileId) return null;
  const cleaned = String(tileId).trim();
  if (!cleaned) return null;
  const m = String(chatUrl).match(/^(https?:\/\/[^/]+\/project\/[^/?#]+)/i);
  if (!m) return null;
  return `${m[1]}/edit/${encodeURIComponent(cleaned)}`;
}

/**
 * Filter leaf UI text candidates from reply/gallery regions to keep only standalone
 * generation-progress badges (e.g. "42%", "生成中 67%"), ignoring percentages embedded
 * inside user prompt bubbles (e.g. "85% opacity", "100% cotton").
 */
export function extractStandaloneProgressPercents(candidates) {
  if (!Array.isArray(candidates)) return [];
  const out = [];
  for (const raw of candidates) {
    const cleaned = String(raw || "").replace(/\s+/g, " ").trim();
    if (!cleaned || cleaned.length > 24) continue;
    const m = cleaned.match(/^(?:(?:生成中|排队中|Generating|Queued)\s*)?(\d{1,3}%)$/i);
    if (!m) continue;
    const pctNum = Number.parseInt(m[1], 10);
    if (Number.isInteger(pctNum) && pctNum >= 0 && pctNum <= 100) {
      out.push(m[1]);
    }
  }
  return out;
}

/**
 * Inspect an isolated running job's chat thread without waiting.
 */
export async function pollChatState(cdp, job) {
  await openChatUrl(cdp, job.chat_url);
  await ensureAuthenticated(cdp);

  const req = job.request || {};
  const count = req.count || 1;
  const tileSelector =
    job.kind === "image"
      ? 'img[alt="显示用户图片的图块"], img[alt*="image tile" i]'
      : 'img[alt="生成的视频缩略图"], img[alt*="Generated video" i]';

  const snap = await cdp.evalJS(`(() => {
    const tiles = Array.from(document.querySelectorAll(${JSON.stringify(tileSelector)}))
      .map(img => {
        const r = img.getBoundingClientRect();
        const card = img.closest('[data-tile-id]');
        const tileId = card ? card.getAttribute('data-tile-id') : null;
        return { src: img.src, tileId, x: r.x + r.width / 2, y: r.y + r.height / 2, left: r.x, w: r.width, h: r.height };
      })
      .filter(t => t.left > 240 && t.w > 100 && t.h > 100);
    const replyRoots = Array.from(
      document.querySelectorAll('.agent-reply, flow-chat-media-gallery, [role="progressbar"]')
    );
    const searchRoots = replyRoots.length > 0 ? replyRoots : [];
    const pctCandidates = [];
    const seenEls = new Set();
    for (const root of searchRoots) {
      if (root.getAttribute && root.getAttribute('role') === 'progressbar') {
        const val = root.getAttribute('aria-valuenow');
        if (val !== null && val !== '') {
          const n = Number.parseInt(val, 10);
          if (Number.isInteger(n) && n >= 0 && n < 100) pctCandidates.push(n + '%');
        }
      }
      const leaves = root.querySelectorAll ? Array.from(root.querySelectorAll('*')) : [];
      for (const el of leaves) {
        if (seenEls.has(el)) continue;
        seenEls.add(el);
        if (el.children && el.children.length > 0) continue;
        const r = el.getBoundingClientRect();
        if (r.x <= 240 || r.width <= 0 || r.height <= 0) continue;
        const t = (el.textContent || "").replace(/\\s+/g, " ").trim();
        if (t && t.length <= 24 && t.includes('%')) {
          pctCandidates.push(t);
        }
      }
    }
    const fails = Array.from(document.querySelectorAll('.agent-reply div, flow-chat-media-gallery div, .cdk-overlay-container div'))
      .filter(d => {
        const r = d.getBoundingClientRect();
        const t = (d.innerText || "").trim();
        return r.x > 240 && r.width > 100 && r.width < 520 && r.height > 80 && r.height < 420 &&
          (/^(?:warning\\s*)?(?:失败|Failed)\\b/i.test(t) || /This result was blocked|我们将退还本次生成的费用|couldn't generate|failed to generate/i.test(t));
      })
      .map(d => (d.innerText || "").replace(/\\s+/g, " ").trim().slice(0, 240));
    const replyAndOverlayText = Array.from(
      document.querySelectorAll('.agent-reply, .cdk-overlay-container, [role="alert"], [role="status"]')
    )
      .map(el => (el.innerText || "").trim())
      .filter(Boolean)
      .join("\\n")
      .slice(-1500);
    return { tiles, fails, pctCandidates, replyAndOverlayText };
  })()`);

  const pcts = extractStandaloneProgressPercents(snap.pctCandidates);
  const creditBanner = detectInsufficientCreditsText(snap.replyAndOverlayText || "");
  if (creditBanner) {
    return { status: "credits_exhausted", error: `credits_exhausted: ${creditBanner}` };
  }
  if (snap.tiles.length >= count && pcts.length === 0) {
    return { status: "ready_to_download", tiles: snap.tiles.slice(0, count) };
  }
  if (snap.fails.length > 0 && pcts.length === 0 && snap.tiles.length === 0) {
    return { status: "failed", error: `Google Flow generation failed: ${snap.fails[0]}` };
  }
  return {
    status: "running",
    progressText: pcts.join(",") || (snap.tiles.length > 0 ? `${snap.tiles.length}/${count}` : "running"),
    tileCount: snap.tiles.length,
  };
}

export async function downloadFromCurrentEditPage(cdp, cfg, { quality = "original", outputDir, filenamePrefix }) {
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
  const meta = inspectMediaFile(dl.path, preview);

  return {
    ...dl,
    filename: meta.filename,
    sha256: meta.sha256,
    mime_type: meta.mime_type,
    width: meta.width,
    height: meta.height,
    codec: meta.codec,
    duration_s: meta.duration_s,
    preview_path: meta.preview_path,
    selected_option: targetItem.text,
    available_options: items.map((i) => i.text),
    preview,
  };
}

export async function downloadChatOutputs(cdp, cfg, job, tiles) {
  const req = job.request || {};
  const downloadQuality = req.download_quality || "original";
  const outputDir = req.output_dir || cfg.downloadsDir;

  const downloads = [];
  const clipUrls = [];
  for (let idx = 0; idx < tiles.length; idx++) {
    let tileId = tiles[idx].tileId || null;
    let tilePt = null;
    if (!tileId) {
      await openChatUrl(cdp, job.chat_url);
      const targetSrc = tiles[idx].src;
      const found = await cdp.evalJS(`(() => {
        const img = Array.from(document.querySelectorAll('img')).find(i => {
          const r = i.getBoundingClientRect();
          return i.src === ${JSON.stringify(targetSrc)} && r.x > 240 && r.width > 100 && r.height > 100;
        });
        if (!img) return null;
        const card = img.closest('[data-tile-id]');
        const r = img.getBoundingClientRect();
        return {
          tileId: card ? card.getAttribute('data-tile-id') : null,
          x: r.x + r.width / 2,
          y: r.y + r.height / 2,
        };
      })()`);
      if (!found) continue;
      tileId = found.tileId || null;
      tilePt = found;
    }

    let editUrl = null;
    const directEditUrl = buildEditUrlFromTile(job.chat_url, tileId);
    if (directEditUrl) {
      await cdp.navigate(directEditUrl);
      for (let w = 0; w < 30; w++) {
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
    }

    // Fallback: click tile in chat view if direct /edit/<data-tile-id> was unavailable.
    if (!editUrl) {
      await openChatUrl(cdp, job.chat_url);
      if (!tilePt) {
        const targetSrc = tiles[idx].src;
        tilePt = await cdp.evalJS(`(() => {
          const img = Array.from(document.querySelectorAll('img')).find(i => {
            const r = i.getBoundingClientRect();
            return i.src === ${JSON.stringify(targetSrc)} && r.x > 240 && r.width > 100 && r.height > 100;
          });
          if (!img) return null;
          const r = img.getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        })()`);
      }
      if (tilePt) {
        await cdp.click(tilePt.x, tilePt.y);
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

    // Navigate back to chat thread cleanly if more tiles remain
    if (idx + 1 < tiles.length) {
      await openChatUrl(cdp, job.chat_url);
    }
  }

  return { downloads, clipUrls };
}

export async function exportClipWithCDP(
  cdp,
  cfg,
  { clipUrl, quality = "original", outputDir = cfg.downloadsDir, filenamePrefix = null }
) {
  await cdp.navigate(clipUrl);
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
    filenamePrefix: filenamePrefix || `flow_export_${quality}`,
  });
  return {
    clip_url: clipUrl,
    quality,
    ...dl,
  };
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

  return withPageCDP(cfg.cdpBaseUrl, async (cdp) => {
    return exportClipWithCDP(cdp, cfg, {
      clipUrl: targetUrl,
      quality,
      outputDir,
      filenamePrefix: `flow_export_${quality}`,
    });
  });
}
