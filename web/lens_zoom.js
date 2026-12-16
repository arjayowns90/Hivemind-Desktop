// v1.3.0 App-Wide Camera-Lens Zoom (Ctrl + Shift + Scroll; Ctrl + Shift + 0 resets).
// Pure optical magnification of #appRoot around the mouse cursor without reflowing layout or touching saved --ui-scale.

export const LENS_MIN = 1;
export const LENS_MAX = 3;
export const LENS_STEP = 0.15;

export function clampLensScale(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return LENS_MIN;
  return Math.round(Math.max(LENS_MIN, Math.min(LENS_MAX, n)) * 100) / 100;
}

export function nextLensScale(cur, deltaY) {
  if (!Number.isFinite(deltaY) || deltaY === 0) return clampLensScale(cur);
  return clampLensScale((Number(cur) || LENS_MIN) + (deltaY < 0 ? LENS_STEP : -LENS_STEP));
}

/**
 * Compute CSS transform origin (%) and scale so optical zoom magnifies smoothly toward the cursor.
 */
export function lensGeometry({ scale = 1, x = 0, y = 0, width = 1, height = 1 } = {}) {
  const s = clampLensScale(scale);
  const ox = Math.max(0, Math.min(100, (x / Math.max(1, width)) * 100));
  const oy = Math.max(0, Math.min(100, (y / Math.max(1, height)) * 100));
  return { scale: s, originX: Math.round(ox * 10) / 10, originY: Math.round(oy * 10) / 10 };
}

/**
 * Pure cursor-anchored zoom step for `transform-origin: 0 0; transform: translate(tx, ty) scale(s)`.
 * Keeps the exact content point under viewport `(x, y)` pinned under the cursor across consecutive
 * ticks even when the mouse moves between ticks, clamped so no empty void appears at viewport edges.
 */
export function stepLensViewport({ scale = 1, tx = 0, ty = 0, nextScale = 1, x = 0, y = 0, width = 1, height = 1 } = {}) {
  const oldS = clampLensScale(scale);
  const newS = clampLensScale(nextScale);
  if (newS <= 1.001) return { scale: 1, tx: 0, ty: 0 };
  const w = Math.max(1, Number(width) || 1);
  const h = Math.max(1, Number(height) || 1);
  const cx = Math.max(0, Math.min(w, Number(x) || 0));
  const cy = Math.max(0, Math.min(h, Number(y) || 0));
  const curTx = Number.isFinite(Number(tx)) ? Number(tx) : 0;
  const curTy = Number.isFinite(Number(ty)) ? Number(ty) : 0;
  const px = (cx - curTx) / oldS;
  const py = (cy - curTy) / oldS;
  const rawTx = cx - px * newS;
  const rawTy = cy - py * newS;
  const minTx = w * (1 - newS);
  const minTy = h * (1 - newS);
  const clampedTx = Math.max(minTx, Math.min(0, rawTx));
  const clampedTy = Math.max(minTy, Math.min(0, rawTy));
  return {
    scale: newS,
    tx: Math.round(clampedTx * 10) / 10,
    ty: Math.round(clampedTy * 10) / 10,
  };
}

/**
 * Attach Ctrl+Shift+Scroll optical magnification onto `target` (#appRoot) with a tiny unobtrusive reset pill.
 */
export function createLensZoom(target, { onChange = () => {} } = {}) {
  const doc = target.ownerDocument;
  const win = doc.defaultView || globalThis;
  let scale = 1;
  let tx = 0;
  let ty = 0;

  const pill = doc.createElement("button");
  pill.type = "button";
  pill.className = "lens-pill";
  pill.hidden = true;
  pill.setAttribute("aria-label", "Reset camera-lens zoom");
  pill.dataset.tip = "Camera-lens zoom (Ctrl+Shift+0 to reset)";
  doc.body.appendChild(pill);

  function apply() {
    if (scale <= 1.001) {
      scale = 1;
      tx = 0;
      ty = 0;
      target.style.removeProperty("transform");
      target.style.removeProperty("transform-origin");
      doc.body.classList.remove("lens-zoomed");
      pill.hidden = true;
    } else {
      target.style.transformOrigin = "0 0";
      target.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
      doc.body.classList.add("lens-zoomed");
      pill.textContent = `🔍 ${Math.round(scale * 100)}% ×`;
      pill.hidden = false;
    }
    onChange(scale);
  }

  function reset() {
    if (scale === 1 && tx === 0 && ty === 0) return;
    scale = 1;
    tx = 0;
    ty = 0;
    apply();
  }

  const onWheel = (e) => {
    if (!e.ctrlKey || !e.shiftKey || e.altKey || e.metaKey || !e.deltaY) return;
    e.preventDefault();
    e.stopPropagation();
    const next = nextLensScale(scale, e.deltaY);
    if (next === scale) return;
    const step = stepLensViewport({
      scale, tx, ty, nextScale: next,
      x: e.clientX, y: e.clientY,
      width: win.innerWidth || 1, height: win.innerHeight || 1,
    });
    scale = step.scale;
    tx = step.tx;
    ty = step.ty;
    apply();
  };

  const onKeyDown = (e) => {
    if (scale > 1 && e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey && (e.key === "0" || e.code === "Digit0")) {
      e.preventDefault();
      e.stopPropagation();
      reset();
    }
  };

  pill.addEventListener("click", reset);
  win.addEventListener("wheel", onWheel, { capture: true, passive: false });
  win.addEventListener("keydown", onKeyDown, true);

  return {
    get scale() { return scale; },
    reset,
    setScale(v, pt = null) {
      const step = stepLensViewport({
        scale, tx, ty, nextScale: v,
        x: pt?.x ?? (win.innerWidth || 1) / 2,
        y: pt?.y ?? (win.innerHeight || 1) / 2,
        width: win.innerWidth || 1, height: win.innerHeight || 1,
      });
      scale = step.scale; tx = step.tx; ty = step.ty; apply();
    },
    destroy() {
      reset();
      pill.remove();
      win.removeEventListener("wheel", onWheel, true);
      win.removeEventListener("keydown", onKeyDown, true);
    },
  };
}
