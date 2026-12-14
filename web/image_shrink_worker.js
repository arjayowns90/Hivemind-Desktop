// Dedicated Web Worker for off-main-thread image auto-shrinking (OffscreenCanvas + createImageBitmap).
// Uses built-in browser APIs only; never freezes composer typing while shrinking 6-25 MB images.

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(typeof fr.result === "string" ? fr.result : "");
    fr.onerror = () => reject(new Error("Could not encode shrunk image"));
    fr.readAsDataURL(blob);
  });
}

function detectAlpha(bitmap, origType) {
  if (origType === "image/jpeg") return false;
  const sw = Math.min(bitmap.width, 256);
  const sh = Math.max(1, Math.round((bitmap.height * sw) / bitmap.width));
  const c = new OffscreenCanvas(sw, sh);
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(bitmap, 0, 0, sw, sh);
  const data = ctx.getImageData(0, 0, sw, sh).data;
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] < 255) return true;
  }
  return false;
}

async function encodeStep(bitmap, w, h, origType, hasAlpha, targetBytes) {
  const c = new OffscreenCanvas(w, h);
  const ctx = c.getContext("2d");
  ctx.drawImage(bitmap, 0, 0, w, h);

  if (hasAlpha) {
    // Keep crisp lossless PNG for smaller / sharp transparent screenshots when it already fits.
    if (origType === "image/png" && w * h <= 1600 * 1600) {
      const png = await c.convertToBlob({ type: "image/png" });
      if (png && png.size > 0 && png.size <= targetBytes) return { blob: png, mime: "image/png" };
    }
    // WebP preserves full alpha transparency with strong lossy compression.
    for (const q of [0.9, 0.82, 0.72, 0.6, 0.48]) {
      const wb = await c.convertToBlob({ type: "image/webp", quality: q });
      if (wb && wb.type === "image/webp" && wb.size > 0 && wb.size <= targetBytes) return { blob: wb, mime: "image/webp" };
    }
    const png = await c.convertToBlob({ type: "image/png" });
    if (png && png.size > 0 && png.size <= targetBytes) return { blob: png, mime: "image/png" };
    return null;
  }

  // Opaque PNG (often a screenshot / UI capture): keep lossless PNG if it fits the target.
  if (origType === "image/png") {
    const png = await c.convertToBlob({ type: "image/png" });
    if (png && png.size > 0 && png.size <= targetBytes) return { blob: png, mime: "image/png" };
  }

  // Photos or heavy PNGs: step quality down in JPEG (for JPEG sources) or WebP (for PNG/WebP/GIF).
  const primary = origType === "image/jpeg" ? "image/jpeg" : "image/webp";
  for (const q of [0.88, 0.8, 0.7, 0.58, 0.46]) {
    const b = await c.convertToBlob({ type: primary, quality: q });
    if (b && b.type === primary && b.size > 0 && b.size <= targetBytes) return { blob: b, mime: primary };
  }
  if (primary !== "image/jpeg") {
    for (const q of [0.86, 0.76, 0.64, 0.5]) {
      const b = await c.convertToBlob({ type: "image/jpeg", quality: q });
      if (b && b.size > 0 && b.size <= targetBytes) return { blob: b, mime: "image/jpeg" };
    }
  }
  return null;
}

self.onmessage = async (e) => {
  const { id, blob, type, targetBytes, maxDim } = e.data || {};
  let bitmap = null;
  try {
    bitmap = await createImageBitmap(blob);
    const origWidth = bitmap.width;
    const origHeight = bitmap.height;
    if (!origWidth || !origHeight) throw new Error("Image has zero dimensions");

    const hasAlpha = detectAlpha(bitmap, type);
    const startScale = Math.min(1, maxDim / Math.max(origWidth, origHeight));
    let w = Math.max(1, Math.round(origWidth * startScale));
    let h = Math.max(1, Math.round(origHeight * startScale));

    let chosen = null;
    for (let step = 0; step < 6; step++) {
      chosen = await encodeStep(bitmap, w, h, type, hasAlpha, targetBytes);
      if (chosen) break;
      w = Math.max(1, Math.round(w * 0.8));
      h = Math.max(1, Math.round(h * 0.8));
    }
    if (!chosen) throw new Error("Could not shrink image below the model size limit");

    const dataUrl = await blobToDataUrl(chosen.blob);
    self.postMessage({
      id,
      ok: true,
      result: {
        dataUrl,
        mime: chosen.mime,
        width: w,
        height: h,
        origWidth,
        origHeight,
        bytes: chosen.blob.size,
      },
    });
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err?.message || err || "Image shrink failed") });
  } finally {
    try { bitmap?.close?.(); } catch { /* ignore */ }
  }
};
