// v1.3.0 App-Wide Camera-Lens Zoom (v1.3.31: Left Alt + Mouse wheel; Ctrl + Shift + 0 resets).
// Pure optical magnification around the mouse cursor without reflowing layout or touching saved --ui-scale.
// v2.3: the zoom lands on the pane under the cursor (resolveTarget) instead of the whole #appRoot, and over the Browser
// pane it drives the page's native optical Emulation.setPageScaleFactor (routeWheel) — so a playing Browser video is
// never swapped for a frozen still picture while you zoom anywhere.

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
export function createLensZoom(target, { onChange = () => {}, checkLeftAlt = null, onLeftAltChange = null, resolveTarget = null, routeWheel = null } = {}) {
  const doc = target.ownerDocument;
  const win = doc.defaultView || globalThis;
  let scale = 1;
  let tx = 0;
  let ty = 0;
  let cur = target; // the element carrying the lens transform (a pane body, or the whole app)
  let box = null; // cur's untransformed viewport box, measured when its zoom starts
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

  const clipOf = (el) => (el && el !== target ? el.parentElement : null);
  function clear(el) {
    if (!el?.style) return;
    el.style.removeProperty("transform");
    el.style.removeProperty("transform-origin");
    clipOf(el)?.classList?.remove("lens-clip");
  }
  /** Untransformed viewport box of the element being zoomed (the whole window for the app root). */
  function measure(el) {
    if (el === target || typeof el?.getBoundingClientRect !== "function") return { left: 0, top: 0, width: win.innerWidth || 1, height: win.innerHeight || 1 };
    const r = el.getBoundingClientRect();
    return { left: r.left, top: r.top, width: Math.max(1, r.width), height: Math.max(1, r.height) };
  }
  /** Switch the lens to `el` (resetting whatever was zoomed before). */
  function useTarget(el) {
    const next = el || target;
    if (next === cur && (cur === target || cur.isConnected !== false)) return;
    clear(cur);
    cur = next; scale = 1; tx = 0; ty = 0; box = null;
  }

  function apply() {
    if (scale <= 1.001) {
      scale = 1;
      tx = 0;
      ty = 0;
      box = null;
      clear(cur);
      doc.body.classList.remove("lens-zoomed");
      pill.hidden = true;
    } else {
      clipOf(cur)?.classList?.add("lens-clip");
      cur.style.transformOrigin = "0 0";
      cur.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
      doc.body.classList.add("lens-zoomed");
      pill.textContent = `🔍 ${Math.round(scale * 100)}% ×`;
      pill.hidden = false;
    }
    onChange(scale, cur);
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
    if (typeof routeWheel === "function") {
      let handled = false;
      try { handled = Boolean(routeWheel(Number(deltaY), x, y)); } catch { handled = false; }
      if (handled) return; // the Browser page zoomed natively: nothing here moves, nothing freezes
    }
    if (typeof resolveTarget === "function") {
      let el = null;
      try { el = resolveTarget(x, y); } catch { el = null; }
      useTarget(el);
    }
    const next = nextLensScale(scale, Number(deltaY));
    if (next === scale) return;
    if (!box) box = measure(cur);
    const step = stepLensViewport({
      scale, tx, ty, nextScale: next,
      x: x - box.left, y: y - box.top,
      width: box.width, height: box.height,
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
    /** The element currently carrying the lens (a pane body, or the app root). */
    get target() { return cur; },
    setScale(v, pt = null) {
      if (!box) box = measure(cur);
      const step = stepLensViewport({
        scale, tx, ty, nextScale: v,
        x: (pt?.x ?? box.left + box.width / 2) - box.left,
        y: (pt?.y ?? box.top + box.height / 2) - box.top,
        width: box.width, height: box.height,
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
