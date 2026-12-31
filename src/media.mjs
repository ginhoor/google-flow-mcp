import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const ALLOWED_IMAGE_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".bmp",
  ".heic",
  ".heif",
]);

const MIME_BY_EXT = Object.freeze(
  Object.assign(Object.create(null), {
    ".mp4": "video/mp4",
    ".mov": "video/quicktime",
    ".webm": "video/webm",
    ".gif": "image/gif",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".bmp": "image/bmp",
    ".heic": "image/heic",
    ".heif": "image/heif",
  })
);

export function guessMimeType(filePath) {
  const ext = path.extname(String(filePath || "")).toLowerCase();
  return Object.hasOwn(MIME_BY_EXT, ext) ? MIME_BY_EXT[ext] : "application/octet-stream";
}

export function isImageFilePath(filePath) {
  const ext = path.extname(String(filePath || "")).toLowerCase();
  return ALLOWED_IMAGE_EXTENSIONS.has(ext) && ext !== ".gif";
}

export function isVideoLikePath(filePath) {
  const ext = path.extname(String(filePath || "")).toLowerCase();
  return ext === ".mp4" || ext === ".mov" || ext === ".webm" || ext === ".gif";
}

export function computeFileSha256(filePath) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(65536);
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      hash.update(n === buf.length ? buf : buf.subarray(0, n));
    }
    return hash.digest("hex");
  } finally {
    fs.closeSync(fd);
  }
}

export function readImageDimensions(filePath) {
  try {
    const fd = fs.openSync(filePath, "r");
    let buf;
    try {
      const stat = fs.fstatSync(fd);
      const readLen = Math.min(stat.size, 65536);
      if (readLen < 12) return { width: null, height: null };
      buf = Buffer.allocUnsafe(readLen);
      fs.readSync(fd, buf, 0, readLen, 0);
    } finally {
      fs.closeSync(fd);
    }

    // PNG: 8-byte signature + IHDR chunk (width @ 16, height @ 20)
    if (
      buf.length >= 24 &&
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47
    ) {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }

    // GIF: GIF87a / GIF89a (width @ 6, height @ 8 LE)
    if (
      buf.length >= 10 &&
      buf[0] === 0x47 &&
      buf[1] === 0x49 &&
      buf[2] === 0x46 &&
      buf[3] === 0x38
    ) {
      return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
    }

    // WebP: RIFF....WEBP
    if (
      buf.length >= 30 &&
      buf.toString("ascii", 0, 4) === "RIFF" &&
      buf.toString("ascii", 8, 12) === "WEBP"
    ) {
      const chunk = buf.toString("ascii", 12, 16);
      if (chunk === "VP8X" && buf.length >= 30) {
        const w = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
        const h = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
        return { width: w, height: h };
      }
      if (chunk === "VP8 " && buf.length >= 30 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
        const w = buf.readUInt16LE(26) & 0x3fff;
        const h = buf.readUInt16LE(28) & 0x3fff;
        return { width: w, height: h };
      }
      if (chunk === "VP8L" && buf.length >= 25 && buf[20] === 0x2f) {
        const bits = buf.readUInt32LE(21);
        const w = (bits & 0x3fff) + 1;
        const h = ((bits >> 14) & 0x3fff) + 1;
        return { width: w, height: h };
      }
    }

    // JPEG: SOI (FF D8), scan SOF markers
    if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
      let offset = 2;
      while (offset + 9 < buf.length) {
        if (buf[offset] !== 0xff) {
          offset++;
          continue;
        }
        while (offset < buf.length && buf[offset] === 0xff) offset++;
        if (offset >= buf.length) break;
        const marker = buf[offset++];
        if (marker === 0xd9 || marker === 0xda) break;
        if (offset + 2 > buf.length) break;
        const segLen = buf.readUInt16BE(offset);
        if (segLen < 2 || offset + segLen > buf.length) break;
        const isSof =
          (marker >= 0xc0 && marker <= 0xc3) ||
          (marker >= 0xc5 && marker <= 0xc7) ||
          (marker >= 0xc9 && marker <= 0xcb) ||
          (marker >= 0xcd && marker <= 0xcf);
        if (isSof && segLen >= 7) {
          const height = buf.readUInt16BE(offset + 3);
          const width = buf.readUInt16BE(offset + 5);
          return { width, height };
        }
        offset += segLen;
      }
    }
  } catch {}
  return { width: null, height: null };
}

export function inspectMediaFile(filePath, preview = null) {
  const resolved = path.resolve(filePath);
  const stat = fs.statSync(resolved);
  const sha256 = computeFileSha256(resolved);
  const mimeType = guessMimeType(resolved);
  let width = preview?.width ?? null;
  let height = preview?.height ?? null;
  if ((width === null || height === null) && mimeType.startsWith("image/")) {
    const dims = readImageDimensions(resolved);
    width = dims.width;
    height = dims.height;
  }
  return {
    path: resolved,
    filename: path.basename(resolved),
    bytes: stat.size,
    sha256,
    mime_type: mimeType,
    width,
    height,
    codec: preview?.codec ?? null,
    duration_s: preview?.duration_s ?? null,
    preview_path: preview?.preview_path ?? null,
  };
}
