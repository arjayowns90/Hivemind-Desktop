// v1.3.0 App-Wide Camera-Lens Zoom (v1.3.31: Left Alt + Mouse wheel; Ctrl + Shift + 0 resets).
// Pure optical magnification of #appRoot around the mouse cursor without reflowing layout or touching saved --ui-scale.

export const LENS_MIN = 1;
export const LENS_MAX = 3;
export const LENS_STEP = 0.15;
/** v1.3.31: the ONE default scroll-zoom bind. Shift+wheel stays normal sideways scrolling. The browser-tab copy in
 *  src-tauri/src/native_browser.rs (BROWSER_UX_INIT_JS + the VK_LMENU GetKeyState guard) must match — a test pins both. */
export const LENS_WHEEL_BIND = "Left Alt+Mouse wheel";
export const LENS_RESET_BIND = "Ctrl+Shift+0";

/** Left Alt held alone. A DOM WheelEvent only has `altKey` (no side), so the caller tracks `AltLeft` itself and passes
 *  it in. Right Alt / AltGr (arrives as Ctrl+Alt), Shift, Ctrl and Win never zoom. */
export const isLensWheel = (e, leftAltDown) =>
  Boolean(e && leftAltDown && e.altKey && !e.ctrlKey && !e.shiftKey && !e.metaKey && Number(e.deltaY));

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
 * Attach Left Alt + Mouse wheel optical magnification onto `target` (#appRoot) with a tiny unobtrusive reset pill.
 * `checkLeftAlt` (optional) queries the OS physical Left Alt state when a wheel event arrives while another pane or
 * app owns keyboard focus; `onLeftAltChange` (optional) relays local Left Alt transitions to sibling panes.
 */
export function createLensZoom(target, { onChange = () => {}, checkLeftAlt = null, onLeftAltChange = null } = {}) {
  const doc = target.ownerDocument;
  const win = doc.defaultView || globalThis;
  let scale = 1;
  let tx = 0;
  let ty = 0;
  // Which Alt key is physically down (WheelEvent.altKey cannot tell Left from Right).
  let leftAlt = false;
  let rightAlt = false;
  let zoomedWhileAlt = false;
  let probeGen = 0;
  let destroyed = false;
  const notifyLeftAlt = (down) => { try { onLeftAltChange?.(down); } catch {} };
  const clearAlt = () => {
    const had = leftAlt;
    leftAlt = false;
    rightAlt = false;
    zoomedWhileAlt = false;
    probeGen++;
    if (had) notifyLeftAlt(false);
  };

  const pill = doc.createElement("button");
  pill.type = "button";
  pill.className = "lens-pill";
  pill.hidden = true;
  pill.setAttribute("aria-label", "Reset camera-lens zoom");
  pill.dataset.tip = `Camera-lens zoom (${LENS_WHEEL_BIND}; ${LENS_RESET_BIND} to reset)`;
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

  function applyWheelStep(deltaY, x, y) {
    zoomedWhileAlt = true;
    const next = nextLensScale(scale, Number(deltaY));
    if (next === scale) return;
    const step = stepLensViewport({
      scale, tx, ty, nextScale: next,
      x, y,
      width: win.innerWidth || 1, height: win.innerHeight || 1,
    });
    scale = step.scale;
    tx = step.tx;
    ty = step.ty;
    apply();
  }

  const onWheel = (e) => {
    if (!e?.altKey) {
      if (leftAlt || rightAlt) {
        const had = leftAlt;
        leftAlt = false;
        rightAlt = false;
        probeGen++;
        if (had) notifyLeftAlt(false);
      }
    }
    if (rightAlt) return;
    if (isLensWheel(e, leftAlt)) {
      e.preventDefault();
      e.stopPropagation();
      applyWheelStep(e.deltaY, e.clientX, e.clientY);
      return;
    }
    // Cross-pane / cross-app fallback: focus was in another pane or app so keydown(AltLeft) never fired here.
    if (!leftAlt && typeof checkLeftAlt === "function" && isLensWheel(e, true)) {
      const gen = probeGen;
      const dy = Number(e.deltaY);
      const cx = e.clientX;
      const cy = e.clientY;
      const finish = (held, sync) => {
        if (destroyed || gen !== probeGen) return;
        if (held) {
          leftAlt = true;
          rightAlt = false;
          if (sync) { e.preventDefault(); e.stopPropagation(); }
          applyWheelStep(dy, cx, cy);
        } else {
          leftAlt = false;
          rightAlt = true;
        }
      };
      try {
        const res = checkLeftAlt();
        if (res && typeof res.then === "function") {
          res.then((held) => finish(Boolean(held), false), () => {});
        } else {
          finish(Boolean(res), true);
        }
      } catch {}
    }
  };

  const onKeyDown = (e) => {
    if (e.code === "AltLeft") {
      if (!e.repeat) { zoomedWhileAlt = false; notifyLeftAlt(true); }
      leftAlt = true;
      rightAlt = false;
      probeGen++;
      return;
    }
    if (e.code === "AltRight") { rightAlt = true; probeGen++; return; }
    if (scale > 1 && e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey && (e.key === "0" || e.code === "Digit0")) {
      e.preventDefault();
      e.stopPropagation();
      reset();
    }
  };

  const onKeyUp = (e) => {
    if (e.code === "AltRight") { rightAlt = false; probeGen++; return; }
    if (e.code !== "AltLeft") return;
    leftAlt = false;
    probeGen++;
    notifyLeftAlt(false);
    if (zoomedWhileAlt) e.preventDefault(); // a Left Alt + wheel zoom must not end in Alt menu-focus activation
    zoomedWhileAlt = false;
  };
  const onVisibility = () => { if (doc.visibilityState !== "visible") clearAlt(); };

  pill.addEventListener("click", reset);
  win.addEventListener("wheel", onWheel, { capture: true, passive: false });
  win.addEventListener("keydown", onKeyDown, true);
  win.addEventListener("keyup", onKeyUp, true);
  win.addEventListener("blur", clearAlt);
  doc.addEventListener("visibilitychange", onVisibility);

  return {
    get scale() { return scale; },
    reset,
    /** Sync Left Alt state from a sibling WebView2 pane (e.g. active browser tab). */
    setLeftAlt(down) {
      if (destroyed) return;
      const next = Boolean(down);
      leftAlt = next;
      if (next) rightAlt = false;
      else zoomedWhileAlt = false;
      probeGen++;
    },
    /** Mark that a zoom happened in a sibling pane while Left Alt was held here (keeps Alt menu suppression active). */
    noteExternalZoom() {
      if (leftAlt) zoomedWhileAlt = true;
    },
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
      destroyed = true;
      probeGen++;
      reset();
      pill.remove();
      win.removeEventListener("wheel", onWheel, true);
      win.removeEventListener("keydown", onKeyDown, true);
      win.removeEventListener("keyup", onKeyUp, true);
      win.removeEventListener("blur", clearAlt);
      doc.removeEventListener("visibilitychange", onVisibility);
    },
  };
}
