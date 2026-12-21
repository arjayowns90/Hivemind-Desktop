// v1.2.3 press-and-hold pane move (holdMove): press anywhere on a pane body and hold still for `ms` (500 ms by
// default, clamped 300-3000) -> the pane is picked up and dragged like its tab. A progress ring grows at the pointer
// from `ringAt`; moving more than `slop` px, the wheel, a right-click, Esc or leaving the window cancels. Inputs,
// buttons, links, code blocks, canvases, iframes, scrollbars and the composer are never hold targets.
import { HOLD_MOVE_MS, HOLD_SLOP_PX } from "./flex_tree.js";

export const HOLD_LIMITS = Object.freeze({ min: 300, max: 3000 });
export const HOLD_EXCLUDE = "input, textarea, select, button, a[href], pre, code, canvas, iframe, video, [contenteditable], [contenteditable=''], [contenteditable='true'], .composer-wrap, .dock-head, .dock-strip, .dock-popped, .term-out, [data-no-hold], .sp-grip, .composer-resize, .dock-splitter, .resize-handle, [data-resize], .turn-scrubber, [data-no-drag], .mcard, .sp-draw, .sp-pin, .sp-comment-pop, .sp-anno-bar, .sp-anno-list, .br-canvas, .br-tabs, .br-bar, .br-stage, .br-url, .br-edge, .br-edge-splitter, .br-mid-split, .br-more-pop, [data-drag-space]";
export const clampHoldMs = (ms) => Math.max(HOLD_LIMITS.min, Math.min(HOLD_LIMITS.max, Math.round(Number(ms) || HOLD_MOVE_MS)));

// v1.2.7 immediate pane drag: a left-press on the slim label line or on EMPTY panel background that moves past 6 px
// picks the pane up at once (no 500 ms hold). Interactive controls, list rows, draggable provider cards, chat text,
// visualizations, iframes, splitters and scrollbars never start it, so clicking, text selection and card reordering
// work exactly as before. Alt+drag (without Ctrl, so AltGr typing is safe) moves the pane from anywhere but text fields.
export const BODY_DRAG_EXCLUDE = [
  "button", "a", "input", "textarea", "select", "option", "label", "summary", "details > *", "[role='button']", "[role='slider']", "[role='tab']", "[role='menuitem']",
  "[draggable='true']", "[contenteditable]", "[tabindex]:not([tabindex='-1'])", "img", "svg", "canvas", "video", "iframe", "pre", "code",
  ".provider-card", ".mcard", ".thread-item", ".project-item", ".sb-list", ".chat-list", "#chatList", ".chat-scroll", ".msg", ".viz", ".viz-frame",
  ".composer-wrap", ".term-out", ".dock-splitter", ".dock-edge-tab", ".dock-strip", ".dock-popped", ".dock-tab", "[data-drag-panel]", "[data-close]",
  ".resize-handle", "[data-resize]", "[data-no-drag]", "[data-no-hold]",
  ".sp-grip", ".composer-resize", // v1.2.10: every divider / resizer is excluded explicitly (they have no text -> "empty")
  ".turn-scrubber", // v1.2.10 Chat Turn Scrubber: clicking / scrubbing the history rail never moves the pane
  ".diff-view", ".stream", ".insp-out", ".sp-body", ".sched-main", // v1.2.7: text selection from their padding never drags
  ".sp-draw", ".sp-pin", ".sp-comment-pop", ".sp-anno-bar", ".sp-anno-list", // v1.2.18 Wave 3: sketching / typing a comment never moves the pane
  ".br-canvas", ".br-tabs", ".br-bar", ".br-stage", ".br-url", ".br-edge", ".br-edge-splitter", ".br-mid-split", ".br-more-pop", "[data-drag-space]", // v1.2.22 / v1.3.0 Built-in Browser: clicking / dragging / typing never moves the pane
].join(", ");
export const ALT_DRAG_EXCLUDE = "input, textarea, select, iframe, [contenteditable], .dock-splitter, .br-edge-splitter, .br-mid-split, .dock-edge-tab, .dock-strip, .sp-grip, .composer-resize, .resize-handle, [data-resize], .turn-scrubber, [data-no-drag], .mcard";

// v1.2.10 defense in depth: anything that SHOWS a resize cursor (inline or computed: col-resize, row-resize, ns-resize,
// ew-resize, nwse-resize, ...) is a divider and must never start a pane move or a press-and-hold pick-up.
const RESIZE_CURSOR = /resize/i;
/** True when `el`'s inline or computed cursor is a resize cursor (safe without a DOM / getComputedStyle). */
export function hasResizeCursor(el) {
  if (!el || el.nodeType !== 1) return false;
  if (RESIZE_CURSOR.test(el.style?.cursor || "")) return true;
  const gcs = el.ownerDocument?.defaultView?.getComputedStyle || (typeof getComputedStyle === "function" ? getComputedStyle : null);
  if (!gcs) return false;
  try { return RESIZE_CURSOR.test(gcs(el)?.cursor || ""); } catch { return false; }
}
/** Pure: true when `el` holds no visible text of its own (padding / gap / container background, not a text run). */
export function isEmptySpace(el) {
  if (!el) return false;
  for (const n of el.childNodes || []) if (n.nodeType === 3 && /\S/.test(n.nodeValue || "")) return false;
  return true;
}
/**
 * Pure: may a left-press on `target` start an immediate pane drag?
 * { inHead } presses on the slim label line (its label text is a drag handle too); { alt } = Alt+drag fallback.
 */
export function canBodyDrag(target, { inHead = false, alt = false } = {}) {
  if (!target?.closest) return false;
  if (hasResizeCursor(target)) return false; // v1.2.10: no divider (present or future) can ever start a pane drag
  if (alt) return !target.closest(ALT_DRAG_EXCLUDE);
  if (target.closest(BODY_DRAG_EXCLUDE)) return false;
  return inHead || isEmptySpace(target);
}

// v1.2.10 divider drags (.sp-grip, .composer-resize): one shared, idempotent lifecycle so the page-wide resize cursor
// can never get stuck. The press is stopped from reaching any ancestor pane-drag / hold listener, and endResize() runs
// on whichever comes first: pointerup / pointercancel / mouseup / lost pointer capture / window blur / Escape.
export const RESIZE_BODY_CLASSES = Object.freeze(["dock-resize-x", "dock-resize-y", "dock-resizing"]);
/** Effective CSS zoom factor on `el` (1 at 100 % UI scale). Converts viewport rects / pointer deltas to CSS px. */
export function cssZoom(el) {
  if (!el) return 1;
  if (Number.isFinite(el.currentCSSZoom) && el.currentCSSZoom > 0) return el.currentCSSZoom;
  const ow = el.offsetWidth;
  if (ow > 0 && el.getBoundingClientRect) {
    const z = el.getBoundingClientRect().width / ow;
    if (Number.isFinite(z) && z > 0.1 && z < 10) return z;
  }
  const root = el.ownerDocument?.documentElement;
  const gcs = el.ownerDocument?.defaultView?.getComputedStyle || (typeof getComputedStyle === "function" ? getComputedStyle : null);
  if (root && gcs) {
    const z = parseFloat(gcs(root).getPropertyValue("--ui-scale"));
    if (Number.isFinite(z) && z > 0.1 && z < 10) return z;
  }
  return 1;
}
// v1.2.13: background work (SSE state / metrics redraws, scrubber re-measure) waits while any divider is dragged and
// runs once right after the drag ends (onResizeEnd listeners fire whenever the resize classes are cleared).
const resizeEndFns = new Set();
/** True while any divider drag is under way (one of RESIZE_BODY_CLASSES is on <body>). */
export function isResizing(doc = globalThis.document) {
  const cl = doc?.body?.classList; if (!cl) return false;
  return RESIZE_BODY_CLASSES.some((c) => cl.contains(c));
}
/** Run `fn` every time a divider drag ends; returns an unsubscribe function. */
export function onResizeEnd(fn) { resizeEndFns.add(fn); return () => resizeEndFns.delete(fn); }
/** Remove every page-wide resize cursor / class (used when a panel drag starts or ends, and by endResize). */
export function clearResizeCursor(doc = globalThis.document) {
  const b = doc?.body; if (!b) return;
  const was = isResizing(doc);
  b.classList.remove(...RESIZE_BODY_CLASSES);
  if (RESIZE_CURSOR.test(b.style.cursor || "")) b.style.cursor = "";
  if (b.style.userSelect === "none") b.style.userSelect = "";
  // listeners run after the drag's own end handler (commit / storage) has finished, never in the middle of it
  if (was && resizeEndFns.size) {
    const run = () => { if (isResizing(doc)) return; for (const fn of [...resizeEndFns]) { try { fn(); } catch (err) { console.warn("[resize] end listener", err); } } };
    if (typeof queueMicrotask === "function") queueMicrotask(run); else Promise.resolve().then(run);
  }
}
/**
 * v1.2.13 frame coalescing for divider drags: gaming mice fire 500-1000 pointermoves a second, but the screen only
 * shows one frame per vsync. schedule() queues `apply` for the next animation frame (at most once per frame); flush()
 * runs a pending apply right now (pointerup / cancel / blur / Escape), cancel() drops it.
 */
export function frameCoalescer(apply, { raf = globalThis.requestAnimationFrame?.bind(globalThis), caf = globalThis.cancelAnimationFrame?.bind(globalThis) } = {}) {
  let id = 0; let pending = false;
  const run = () => { id = 0; if (!pending) return; pending = false; apply(); };
  return {
    schedule() { pending = true; if (!id) id = raf ? raf(run) : setTimeout(run, 16); },
    flush() { if (id) { if (raf && caf) caf(id); else clearTimeout(id); id = 0; } run(); },
    cancel() { pending = false; if (id) { if (raf && caf) caf(id); else clearTimeout(id); id = 0; } },
    get pending() { return pending; },
  };
}
/**
 * beginResize(pointerdown, handle, { axis: "x" | "y", onMove(ev), onEnd(ev, { cancelled }) }) -> endResize
 * Starts a divider drag from `handle`; returns the idempotent endResize(ev?, cancelled?).
 */
export function beginResize(e, handle, { axis = "x", onMove, onEnd } = {}) {
  e.preventDefault?.(); e.stopPropagation?.();
  const doc = handle.ownerDocument || globalThis.document; const win = doc.defaultView || globalThis.window; const body = doc.body;
  try { handle.setPointerCapture(e.pointerId); } catch { /* synthetic */ }
  handle.classList.add("drag"); body.classList.add(axis === "x" ? "dock-resize-x" : "dock-resize-y");
  body.style.cursor = axis === "x" ? "col-resize" : "row-resize"; body.style.userSelect = "none";
  let ended = false;
  const move = (ev) => { if (!ended) onMove?.(ev); };
  const up = (ev) => endResize(ev, false);
  const lost = (ev) => { if (ev?.type === "blur" && ev.target !== win) return; endResize(ev, true); };
  const key = (ev) => { if (ev.key === "Escape") { ev.preventDefault(); ev.stopPropagation(); endResize(ev, true); } };
  function endResize(ev = null, cancelled = false) {
    if (ended) return; ended = true;
    win.removeEventListener("pointermove", move, true);
    for (const t of ["pointerup", "mouseup"]) win.removeEventListener(t, up, true);
    for (const t of ["pointercancel", "blur"]) win.removeEventListener(t, lost, true);
    handle.removeEventListener("lostpointercapture", lost);
    win.removeEventListener("keydown", key, true);
    try { handle.releasePointerCapture?.(e.pointerId); } catch { /* not captured */ }
    handle.classList.remove("drag");
    clearResizeCursor(doc);
    body.style.cursor = ""; body.style.userSelect = "";
    try { onEnd?.(ev, { cancelled }); } catch (err) { console.warn("[resize] end", err); }
  }
  win.addEventListener("pointermove", move, true);
  for (const t of ["pointerup", "mouseup"]) win.addEventListener(t, up, true);
  for (const t of ["pointercancel", "blur"]) win.addEventListener(t, lost, true);
  handle.addEventListener("lostpointercapture", lost);
  win.addEventListener("keydown", key, true);
  return endResize;
}

/** Pure: true when a press at (x, y) inside `el`'s box lands on its own scrollbar gutter. */
export function onScrollbar(el, x, y) {
  if (!el?.getBoundingClientRect) return false;
  const r = el.getBoundingClientRect();
  const vbar = el.offsetWidth - el.clientWidth; const hbar = el.offsetHeight - el.clientHeight;
  return (vbar > 0 && x >= r.right - vbar) || (hbar > 0 && y >= r.bottom - hbar);
}

/**
 * createHoldMove(root, { ms, slop, ringAt, enabled(), onStart(panelId, pointerEvent, paneEl) }) -> { cancel, setMs, destroy }
 * onStart returns true when the drag really started (the next click is then swallowed).
 */
export function createHoldMove(root, { ms = HOLD_MOVE_MS, slop = HOLD_SLOP_PX, ringAt = 300, enabled = () => true, onStart } = {}) {
  let holdMs = clampHoldMs(ms);
  let press = null;
  const ring = document.createElement("div");
  ring.className = "hold-ring"; ring.hidden = true; ring.setAttribute("aria-hidden", "true");
  document.body.appendChild(ring);

  function cancel() {
    if (!press) return;
    clearTimeout(press.t); clearTimeout(press.rt);
    press.pane?.classList.remove("hold-src");
    ring.hidden = true; ring.classList.remove("run");
    press = null;
  }
  function eligible(e) {
    if (e.button !== 0 || e.ctrlKey || e.shiftKey || e.altKey || e.metaKey || e.pointerType === "touch" || !enabled()) return null;
    const body = e.target.closest?.(".dock-body"); if (!body || !root.contains(body)) return null;
    if (e.target.closest(HOLD_EXCLUDE) || hasResizeCursor(e.target)) return null;
    for (let el = e.target; el && el !== body.parentElement; el = el.parentElement) if (onScrollbar(el, e.clientX, e.clientY)) return null;
    const pane = body.closest(".dock-pane");
    return pane?.dataset.active ? pane : null;
  }
  root.addEventListener("pointerdown", (e) => {
    cancel();
    const pane = eligible(e); if (!pane) return;
    press = { x: e.clientX, y: e.clientY, pane, id: pane.dataset.active, last: e };
    const wait = Math.max(0, Math.min(ringAt, holdMs - 150));
    press.rt = setTimeout(() => {
      if (!press) return;
      Object.assign(ring.style, { left: `${press.x}px`, top: `${press.y}px` });
      ring.style.setProperty("--hold-ms", `${holdMs - wait}ms`);
      ring.hidden = false; ring.classList.remove("run"); void ring.offsetWidth; ring.classList.add("run");
      pane.classList.add("hold-src");
    }, wait);
    press.t = setTimeout(() => {
      const p = press; cancel();
      if (!p) return;
      if (onStart?.(p.id, p.last, p.pane)) {
        const stop = (ev) => { ev.stopPropagation(); ev.preventDefault(); };
        window.addEventListener("click", stop, { capture: true, once: true }); // the release click must not act
        setTimeout(() => window.removeEventListener("click", stop, { capture: true }), 60_000);
        window.addEventListener("pointerup", () => setTimeout(() => window.removeEventListener("click", stop, { capture: true }), 400), { once: true });
      }
    }, holdMs);
  });
  window.addEventListener("pointermove", (e) => {
    if (!press) return;
    press.last = e;
    if (Math.hypot(e.clientX - press.x, e.clientY - press.y) > slop) cancel();
  }, { passive: true });
  for (const ev of ["pointerup", "pointercancel", "wheel", "contextmenu", "blur", "scroll"]) window.addEventListener(ev, cancel, { passive: true, capture: ev === "scroll" });
  window.addEventListener("keydown", (e) => { if (e.key === "Escape") cancel(); });

  return {
    cancel,
    get ms() { return holdMs; },
    setMs(v) { holdMs = clampHoldMs(v); },
    destroy() { cancel(); ring.remove(); },
  };
}
