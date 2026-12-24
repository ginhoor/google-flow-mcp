import fs from "node:fs";
import path from "node:path";

export async function fetchJson(url, timeoutMs = 4000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} from ${url}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

export async function getBrowserVersion(cdpBaseUrl, timeoutMs = 3000) {
  return fetchJson(`${cdpBaseUrl}/json/version`, timeoutMs);
}

export async function listTargets(cdpBaseUrl, timeoutMs = 3000) {
  return fetchJson(`${cdpBaseUrl}/json/list`, timeoutMs);
}

export function pickFlowTarget(targets) {
  if (!Array.isArray(targets)) return null;
  const pages = targets.filter((t) => t.type === "page" && t.webSocketDebuggerUrl);
  const flowPage = pages.find(
    (t) =>
      typeof t.url === "string" &&
      (t.url.startsWith("https://flow.google.com") ||
        t.url.startsWith("https://labs.google/fx/tools/flow"))
  );
  if (flowPage) return flowPage;
  const authPage = pages.find(
    (t) => typeof t.url === "string" && t.url.startsWith("https://accounts.google.com")
  );
  if (authPage) return authPage;
  return pages[0] || null;
}

export class CDPClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.closed = false;
  }

  async connect(timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {}
        reject(new Error(`CDP connect timeout (${timeoutMs}ms): ${this.wsUrl}`));
      }, timeoutMs);

      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve(this);
      });

      ws.addEventListener("error", (ev) => {
        clearTimeout(timer);
        reject(new Error(`CDP WebSocket error: ${ev?.message || "connection failed"}`));
      });

      ws.addEventListener("message", (ev) => {
        let msg;
        try {
          msg = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        if (typeof msg.id === "number") {
          const entry = this.pending.get(msg.id);
          if (!entry) return;
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) {
            entry.reject(
              new Error(`CDP ${entry.method} failed: ${msg.error.message || JSON.stringify(msg.error)}`)
            );
          } else {
            entry.resolve(msg.result ?? {});
          }
          return;
        }
        if (msg.method) {
          const handlers = this.listeners.get(msg.method);
          if (handlers) {
            for (const fn of handlers) {
              try {
                fn(msg.params ?? {});
              } catch {}
            }
          }
        }
      });

      ws.addEventListener("close", () => {
        this.closed = true;
        for (const [, entry] of this.pending) {
          clearTimeout(entry.timer);
          entry.reject(new Error(`CDP closed while awaiting ${entry.method}`));
        }
        this.pending.clear();
      });
    });
  }

  on(eventName, handler) {
    if (!this.listeners.has(eventName)) {
      this.listeners.set(eventName, new Set());
    }
    this.listeners.get(eventName).add(handler);
    return () => this.listeners.get(eventName)?.delete(handler);
  }

  send(method, params = {}, timeoutMs = 15000) {
    if (!this.ws || this.closed || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`CDP socket not open for ${method}`));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout (${timeoutMs}ms): ${method}`));
      }, timeoutMs);
      this.pending.set(id, { method, resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalJS(expression, { awaitPromise = true, timeoutMs = 15000 } = {}) {
    const res = await this.send(
      "Runtime.evaluate",
      {
        expression,
        returnByValue: true,
        awaitPromise,
      },
      timeoutMs
    );
    if (res.exceptionDetails) {
      const text =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        "Runtime.evaluate exception";
      throw new Error(text);
    }
    return res.result?.value;
  }

  async move(x, y) {
    await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  }

  async click(x, y) {
    await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await this.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x,
      y,
      button: "left",
      clickCount: 1,
    });
    await this.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x,
      y,
      button: "left",
      clickCount: 1,
    });
  }

  async pressKey(key, code = key, windowsVirtualKeyCode = 0) {
    await this.send("Input.dispatchKeyEvent", {
      type: "keyDown",
      key,
      code,
      windowsVirtualKeyCode,
    });
    await this.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key,
      code,
      windowsVirtualKeyCode,
    });
  }

  async pressEscape() {
    await this.pressKey("Escape", "Escape", 27);
  }

  async navigate(url) {
    await this.send("Page.enable");
    await this.send("Page.navigate", { url });
  }

  async uploadViaFileChooser(triggerFn, filePaths, timeoutMs = 8000) {
    await this.send("Page.enable");
    await this.send("DOM.enable");
    await this.send("Page.setInterceptFileChooserDialog", { enabled: true });
    try {
      let resolveChooser;
      const chooserPromise = new Promise((resolve) => {
        resolveChooser = resolve;
      });
      const off = this.on("Page.fileChooserOpened", (params) => {
        off();
        resolveChooser(params);
      });

      await triggerFn();

      const chooser = await Promise.race([
        chooserPromise,
        new Promise((resolve) => setTimeout(() => resolve(null), timeoutMs)),
      ]);
      off();

      if (!chooser?.backendNodeId) {
        throw new Error("Timed out waiting for Chrome file chooser interception");
      }
      await this.send("DOM.setFileInputFiles", {
        backendNodeId: chooser.backendNodeId,
        files: filePaths,
      });
      return chooser;
    } finally {
      try {
        await this.send("Page.setInterceptFileChooserDialog", { enabled: false });
      } catch {}
    }
  }

  async waitForDownload(triggerFn, downloadDir, { timeoutMs = 120000, filenamePrefix = "" } = {}) {
    fs.mkdirSync(downloadDir, { recursive: true });
    await this.send("Browser.setDownloadBehavior", {
      behavior: "allowAndName",
      downloadPath: downloadDir,
      eventsEnabled: true,
    });

    let beginEvent = null;
    let doneResolve;
    let doneReject;
    const donePromise = new Promise((resolve, reject) => {
      doneResolve = resolve;
      doneReject = reject;
    });

    const offBegin = this.on("Browser.downloadWillBegin", (p) => {
      if (!beginEvent) {
        beginEvent = p;
      }
    });
    const offProg = this.on("Browser.downloadProgress", (p) => {
      if (beginEvent && p.guid !== beginEvent.guid) return;
      if (p.state === "completed") {
        doneResolve(p);
      } else if (p.state === "canceled") {
        doneReject(new Error("Chrome download was canceled"));
      }
    });

    const timer = setTimeout(() => {
      doneReject(new Error(`Timed out waiting for download (${timeoutMs}ms)`));
    }, timeoutMs);

    try {
      await triggerFn();
      const progress = await donePromise;
      const guid = beginEvent?.guid || progress.guid;
      const suggested = sanitizeFilename(beginEvent?.suggestedFilename || `${guid}.mp4`);
      const rawPath = progress.filePath || path.join(downloadDir, guid);
      const finalName = filenamePrefix ? `${filenamePrefix}_${suggested}` : suggested;
      let finalPath = path.join(downloadDir, finalName);
      if (fs.existsSync(finalPath)) {
        const ext = path.extname(finalName);
        const stem = path.basename(finalName, ext);
        finalPath = path.join(downloadDir, `${stem}_${Date.now()}${ext}`);
      }
      if (fs.existsSync(rawPath) && path.resolve(rawPath) !== path.resolve(finalPath)) {
        fs.renameSync(rawPath, finalPath);
      } else if (!fs.existsSync(finalPath)) {
        throw new Error(`Downloaded file missing at ${rawPath}`);
      }
      return {
        path: finalPath,
        suggestedFilename: suggested,
        bytes: fs.statSync(finalPath).size,
      };
    } finally {
      clearTimeout(timer);
      offBegin();
      offProg();
    }
  }

  async captureScreenshot(outPath) {
    const { data } = await this.send("Page.captureScreenshot", {
      format: "png",
      fromSurface: true,
    });
    fs.writeFileSync(outPath, Buffer.from(data, "base64"));
    return outPath;
  }

  close() {
    this.closed = true;
    try {
      this.ws?.close();
    } catch {}
  }
}

export function sanitizeFilename(name) {
  return String(name || "download.mp4")
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 120) || "download.mp4";
}

export async function withPageCDP(cdpBaseUrl, fn) {
  const targets = await listTargets(cdpBaseUrl);
  const target = pickFlowTarget(targets);
  if (!target) {
    throw new Error(`No page target found on ${cdpBaseUrl}`);
  }
  const client = new CDPClient(target.webSocketDebuggerUrl);
  await client.connect();
  try {
    return await fn(client, target);
  } finally {
    client.close();
  }
}
