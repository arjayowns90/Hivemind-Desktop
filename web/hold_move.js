// v1.2.3 press-and-hold pane move (2cord holdMove): press anywhere on a pane body and hold still for `ms` (500 ms by
// default, clamped 300-3000) -> the pane is picked up and dragged like its tab. A progress ring grows at the pointer
// from `ringAt`; moving more than `slop` px, the wheel, a right-click, Esc or leaving the window cancels. Inputs,
// buttons, links, code blocks, canvases, iframes, scrollbars and the composer are never hold targets.
import { HOLD_MOVE_MS, HOLD_SLOP_PX } from "./flex_tree.js";

export const HOLD_LIMITS = Object.freeze({ min: 300, max: 3000 });
export const HOLD_EXCLUDE = "input, textarea, select, button, a[href], pre, code, canvas, iframe, video, [contenteditable], [contenteditable=''], [contenteditable='true'], .composer-wrap, .dock-head, .dock-strip, .dock-popped, .term-out, [data-no-hold]";
export const clampHoldMs = (ms) => Math.max(HOLD_LIMITS.min, Math.min(HOLD_LIMITS.max, Math.round(Number(ms) || HOLD_MOVE_MS)));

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
    if (e.target.closest(HOLD_EXCLUDE)) return null;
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
