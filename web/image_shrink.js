// Built-in browser image auto-shrink + validation (zero external libraries).
// Runs in a dedicated Web Worker (web/image_shrink_worker.js) using OffscreenCanvas + createImageBitmap so large
// images never freeze composer typing, with an automatic main-thread canvas fallback when Worker / OffscreenCanvas
// are unavailable.
//
// Chosen model-safe target (satisfied by every supported provider):
//   - Input limit:  25 MB (25 * 1024 * 1024 bytes) — agrees with backend MAX_IMAGE_ATTACHMENT_BYTES.
//   - Target bytes: 3,000,000 bytes (~2.86 MiB) — under GitHub Copilot's 3.00 MiB cap, Bedrock's 5 MB base64 cap
//                   (~3.75 MB raw), Claude API / Qwen 10 MB, and OpenAI / Gemini 20 MB caps.
//   - Target dim:   2000 px max long edge — under Claude's multi-image 2000-3000 px cap & 8000 px single cap,
//                   OpenAI's 2048 px high-detail box, Gemini's 3072 px cap, and Qwen's 3584-4096 px cap.

export const MAX_IMAGE_INPUT_BYTES = 25 * 1024 * 1024;
export const TARGET_IMAGE_BYTES = 3 * 1000 * 1000;
export const TARGET_MAX_DIM = 2000;
export const SUPPORTED_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

const EXT_FOR_MIME = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };

/** Format a byte count into a short human-readable string ("840 KB", "6.2 MB"). */
export function formatBytes(n) {
  const b = Number(n) || 0;
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${Math.round(b / 1024)} KB`;
  return `${(b / (1024 * 1024)).toFixed(1).replace(/\.0$/, "")} MB`;
}

/** Swap a filename's extension when the output MIME type changes (e.g. photo.png -> photo.webp). */
export function renameExtForMime(name, mime) {
  const ext = EXT_FOR_MIME[mime];
  if (!ext) return name;
  const s = String(name || `image.${ext}`);
  if (/\.(?:png|jpe?g|gif|webp)$/i.test(s)) return s.replace(/\.(?:png|jpe?g|gif|webp)$/i, `.${ext}`);
  return `${s}.${ext}`;
}

/**
 * Detect whether raw GIF bytes contain more than one image frame (animated GIF).
 * Pure binary walk over GIF87a/GIF89a blocks — zero libraries.
 */
export function isAnimatedGifBytes(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (b.length < 14) return false;
  // "GIF87a" or "GIF89a"
  if (b[0] !== 0x47 || b[1] !== 0x49 || b[2] !== 0x46 || b[3] !== 0x38 || (b[4] !== 0x37 && b[4] !== 0x39) || b[5] !== 0x61) {
    return false;
  }
  let pos = 13;
  const packed = b[10];
  if (packed & 0x80) {
    const gctSize = 3 * (1 << ((packed & 0x07) + 1));
    pos += gctSize;
  }
  let frames = 0;
  const skipSubBlocks = () => {
    while (pos < b.length) {
      const len = b[pos++];
      if (len === 0) break;
      pos += len;
    }
  };
  while (pos < b.length) {
    const intro = b[pos++];
    if (intro === 0x3b) break; // trailer
    if (intro === 0x2c) { // Image Descriptor
      frames++;
      if (frames >= 2) return true;
      if (pos + 9 > b.length) break;
      const ipacked = b[pos + 8];
      pos += 9;
      if (ipacked & 0x80) pos += 3 * (1 << ((ipacked & 0x07) + 1));
      if (pos >= b.length) break;
      pos++; // LZW minimum code size
      skipSubBlocks();
    } else if (intro === 0x21) { // Extension
      if (pos >= b.length) break;
      pos++; // label
      skipSubBlocks();
    } else {
      break; // malformed
    }
  }
  return false;
}

/**
 * Lightweight header parser for PNG / JPEG / GIF / WebP natural dimensions.
 * Returns { width, height } or null if unrecognized.
 */
export function readImageDimensions(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  // PNG: 8-byte sig + IHDR chunk (width at 16, height at 20, big-endian)
  if (b.length >= 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
    return { width: dv.getUint32(16, false), height: dv.getUint32(20, false) };
  }
  // GIF: 6-byte sig + logical screen width (6) & height (8), little-endian
  if (b.length >= 10 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) {
    return { width: dv.getUint16(6, true), height: dv.getUint16(8, true) };
  }
  // WebP: RIFF....WEBP + VP8X / VP8L / VP8
  if (b.length >= 30 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
      b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) {
    const chunk = String.fromCharCode(b[12], b[13], b[14], b[15]);
    if (chunk === "VP8X" && b.length >= 30) {
      const w = 1 + (b[24] | (b[25] << 8) | (b[26] << 16));
      const h = 1 + (b[27] | (b[28] << 8) | (b[29] << 16));
      return { width: w, height: h };
    }
    if (chunk === "VP8L" && b.length >= 25) {
      const bits = dv.getUint32(21, true);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
    if (chunk === "VP8 " && b.length >= 30 && b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a) {
      return { width: dv.getUint16(26, true) & 0x3fff, height: dv.getUint16(28, true) & 0x3fff };
    }
  }
  // JPEG: walk markers to SOF0/1/2/3/5/6/7/9/10/11/13/14/15
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    let pos = 2;
    while (pos + 4 < b.length) {
      if (b[pos] !== 0xff) break;
      while (pos < b.length && b[pos] === 0xff) pos++;
      if (pos >= b.length) break;
      const marker = b[pos++];
      if (marker === 0xd9 || marker === 0xda) break; // EOI or SOS
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue; // standalone
      if (pos + 2 > b.length) break;
      const len = dv.getUint16(pos, false);
      if (len < 2 || pos + len > b.length) break;
      const isSof = (marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) ||
                    (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf);
      if (isSof && len >= 7) {
        return { height: dv.getUint16(pos + 3, false), width: dv.getUint16(pos + 5, false) };
      }
      pos += len;
    }
  }
  return null;
}

/** Convert a Blob to a base64 data URL using FileReader. */
function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(typeof fr.result === "string" ? fr.result : "");
    fr.onerror = () => reject(new Error("Could not read image data"));
    fr.readAsDataURL(blob);
  });
}

let workerInst = null;
let workerNextId = 1;
const workerPending = new Map();

function getWorker() {
  if (typeof Worker !== "function" || typeof OffscreenCanvas !== "function" || typeof createImageBitmap !== "function") {
    return null;
  }
  if (workerInst) return workerInst;
  try {
    const w = new Worker(new URL("./image_shrink_worker.js", import.meta.url), { type: "module" });
    w.onmessage = (e) => {
      const { id, ok, result, error } = e.data || {};
      const p = workerPending.get(id);
      if (!p) return;
      workerPending.delete(id);
      if (ok) p.resolve(result);
      else p.reject(new Error(error || "Image shrink failed"));
    };
    w.onerror = (ev) => {
      const err = new Error(ev?.message || "Image shrink worker error");
      for (const [, p] of workerPending) p.reject(err);
      workerPending.clear();
      try { w.terminate(); } catch { /* ignore */ }
      workerInst = null;
    };
    workerInst = w;
    return w;
  } catch {
    return null;
  }
}

/** Main-thread canvas fallback when Worker or OffscreenCanvas is unavailable. */
async function shrinkOnMainThread(file, { targetBytes, maxDim }) {
  const url = URL.createObjectURL(file);
  let img;
  try {
    img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Could not decode image"));
      el.src = url;
    });
  } finally {
    URL.revokeObjectURL(url);
  }
  const origWidth = img.naturalWidth || img.width;
  const origHeight = img.naturalHeight || img.height;
  if (!origWidth || !origHeight) throw new Error("Image has zero dimensions");

  const startScale = Math.min(1, maxDim / Math.max(origWidth, origHeight));
  let w = Math.max(1, Math.round(origWidth * startScale));
  let h = Math.max(1, Math.round(origHeight * startScale));

  const drawCanvas = (cw, ch) => {
    const c = document.createElement("canvas");
    c.width = cw;
    c.height = ch;
    const ctx = c.getContext("2d");
    ctx.drawImage(img, 0, 0, cw, ch);
    return { c, ctx };
  };

  let hasAlpha = false;
  if (file.type !== "image/jpeg") {
    const sw = Math.min(w, 256);
    const sh = Math.max(1, Math.round((h * sw) / w));
    const { ctx } = drawCanvas(sw, sh);
    const data = ctx.getImageData(0, 0, sw, sh).data;
    for (let i = 3; i < data.length; i += 4) {
      if (data[i] < 255) { hasAlpha = true; break; }
    }
  }

  const encode = (canvas, mime, q) => new Promise((resolve) => canvas.toBlob((b) => resolve(b), mime, q));

  const tryEncode = async (cw, ch) => {
    const { c } = drawCanvas(cw, ch);
    if (hasAlpha) {
      if (file.type === "image/png" && cw * ch <= 1600 * 1600) {
        const png = await encode(c, "image/png");
        if (png && png.size > 0 && png.size <= targetBytes) return { blob: png, mime: "image/png" };
      }
      for (const q of [0.9, 0.82, 0.72, 0.6, 0.48]) {
        const wb = await encode(c, "image/webp", q);
        if (wb && wb.type === "image/webp" && wb.size > 0 && wb.size <= targetBytes) return { blob: wb, mime: "image/webp" };
      }
      const png = await encode(c, "image/png");
      if (png && png.size > 0 && png.size <= targetBytes) return { blob: png, mime: "image/png" };
      return null;
    }
    if (file.type === "image/png") {
      const png = await encode(c, "image/png");
      if (png && png.size > 0 && png.size <= targetBytes) return { blob: png, mime: "image/png" };
    }
    const lossyMime = file.type === "image/jpeg" ? "image/jpeg" : "image/webp";
    for (const q of [0.88, 0.8, 0.7, 0.58, 0.46]) {
      const b = await encode(c, lossyMime, q);
      if (b && b.type === lossyMime && b.size > 0 && b.size <= targetBytes) return { blob: b, mime: lossyMime };
    }
    if (lossyMime !== "image/jpeg") {
      for (const q of [0.86, 0.76, 0.64, 0.5]) {
        const b = await encode(c, "image/jpeg", q);
        if (b && b.size > 0 && b.size <= targetBytes) return { blob: b, mime: "image/jpeg" };
      }
    }
    return null;
  };

  for (let step = 0; step < 6; step++) {
    const hit = await tryEncode(w, h);
    if (hit) {
      const dataUrl = await blobToDataUrl(hit.blob);
      return { dataUrl, mime: hit.mime, width: w, height: h, origWidth, origHeight, bytes: hit.blob.size };
    }
    w = Math.max(1, Math.round(w * 0.8));
    h = Math.max(1, Math.round(h * 0.8));
  }
  throw new Error("Could not shrink image below the model size limit");
}

/**
 * Validate and prepare one image File/Blob for chat attachment.
 * - Rejects > 25 MB immediately with a plain error.
 * - Passes images <= targetBytes AND <= maxDim through untouched, byte-for-byte.
 * - Refuses animated GIFs larger than target with a plain error (never corrupts animation).
 * - Shrinks larger images off the main thread when Worker + OffscreenCanvas are available.
 */
export async function prepareImageAttachment(file, {
  name = file?.name || "image.png",
  maxInputBytes = MAX_IMAGE_INPUT_BYTES,
  targetBytes = TARGET_IMAGE_BYTES,
  maxDim = TARGET_MAX_DIM,
} = {}) {
  if (!file || typeof file.size !== "number") throw new Error(`Could not read ${name}`);
  if (!SUPPORTED_IMAGE_MIMES.has(file.type)) {
    throw new Error(`${name} is not a supported image (PNG, JPEG, GIF or WebP)`);
  }
  if (file.size === 0) throw new Error(`${name} is empty`);
  if (file.size > maxInputBytes) {
    throw new Error(`${name} is larger than ${Math.round(maxInputBytes / (1024 * 1024))} MB`);
  }

  const origBytes = file.size;
  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);
  const dims = readImageDimensions(bytes);
  const isAnimGif = file.type === "image/gif" && isAnimatedGifBytes(bytes);

  const fitsBytes = origBytes <= targetBytes;
  const fitsDims = dims ? (dims.width > 0 && dims.height > 0 && Math.max(dims.width, dims.height) <= maxDim) : false;

  // Byte-for-byte passthrough when already within the safe target.
  if (fitsBytes && (fitsDims || isAnimGif)) {
    const dataUrl = await blobToDataUrl(file);
    if (!dataUrl || !dataUrl.startsWith("data:image/")) throw new Error(`Could not read ${name}`);
    return {
      name,
      dataUrl,
      mime: file.type,
      width: dims?.width || 0,
      height: dims?.height || 0,
      origWidth: dims?.width || 0,
      origHeight: dims?.height || 0,
      origBytes,
      bytes: origBytes,
      shrunk: false,
    };
  }

  // Animated GIF over the model-safe target: refuse cleanly rather than destroying animation.
  if (isAnimGif) {
    throw new Error(`${name} is an animated GIF larger than ${formatBytes(targetBytes)} and cannot be shrunk without losing animation`);
  }

  // Shrink off-main-thread when Worker + OffscreenCanvas are available; fall back to main thread otherwise.
  let out;
  const worker = getWorker();
  if (worker) {
    const id = workerNextId++;
    const blob = new Blob([buf], { type: file.type });
    out = await new Promise((resolve, reject) => {
      workerPending.set(id, { resolve, reject });
      worker.postMessage({ id, blob, type: file.type, targetBytes, maxDim });
    });
  } else {
    out = await shrinkOnMainThread(file, { targetBytes, maxDim });
  }

  if (!out || !out.dataUrl || !/^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(out.dataUrl) || !out.bytes || out.bytes > targetBytes) {
    throw new Error(`Could not shrink ${name} — the image may be corrupted or unsupported`);
  }

  return {
    name: renameExtForMime(name, out.mime),
    dataUrl: out.dataUrl,
    mime: out.mime,
    width: out.width,
    height: out.height,
    origWidth: out.origWidth,
    origHeight: out.origHeight,
    origBytes,
    bytes: out.bytes,
    shrunk: true,
  };
}

/** Build a clear tooltip / note for an attachment chip (shows shrink details when shrunk). */
export function attachmentChipTip(a) {
  if (!a) return "";
  if (a.busy) return `Shrinking ${a.name} so every model can read it…`;
  if (a.shrunk && a.origBytes && a.bytes) {
    const dim = a.width && a.height ? ` (${a.width}×${a.height})` : "";
    return `Shrunk ${formatBytes(a.origBytes)} → ${formatBytes(a.bytes)}${dim} · View full size`;
  }
  return "View full size";
}
