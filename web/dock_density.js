// v1.2.30 right-dock auto density: LIVE USAGE, MODEL CONTROLS, PROTOCOL & WAVE and BEES never show an inner scrollbar.
// Each panel gets data-density="normal" | "compact" | "ultrathin" from what actually FITS its pane body: one
// ResizeObserver watches the pane bodies and the panel contents, and (one frame later, never inside the observer
// callback) tries the levels in order and keeps the first one whose content fits. The ultrathin forms are single
// strips sized to fit DENSITY_FLOOR_PX, which flex_tree uses as the panes' minimum drag height, so a splitter can
// never squeeze a panel below its strip.
import { DENSITY_FLOOR_PX } from "./flex_tree.js";

export { DENSITY_FLOOR_PX };
/** Panel id -> its density levels, roomiest first. */
export const DENSITY_LEVELS = Object.freeze({
  charts: Object.freeze(["normal", "compact", "ultrathin"]),
  models: Object.freeze(["normal", "compact", "ultrathin"]),
  protocol: Object.freeze(["normal", "compact", "ultrathin"]),
  bees: Object.freeze(["normal", "compact", "ultrathin"]),
});
export const DENSITY_PANELS = Object.freeze(Object.keys(DENSITY_LEVELS));

/** Pure: the first level whose content fits (`fits(level)` true), else the last (thinnest) level. */
export function pickDensity(levels, fits) {
  for (const lv of levels) if (fits(lv)) return lv;
  return levels[levels.length - 1];
}
/** Pure: does a scroll box hold its content without a scrollbar (1 px rounding slack)? */
export const fitsBox = ({ scrollHeight, clientHeight }) => scrollHeight <= clientHeight + 1;

/**
 * v1.2.30 zero-gap thresholds. A panel steps DOWN as soon as its content needs more than `clientHeight - LEAD_PX`
 * (it changes form BEFORE anything could overflow, never after), and only steps back UP to a roomier level once the
 * pane grew `UP_HYST_PX` past the height where it stepped down, or that level fits with `UP_HYST_PX` to spare (no
 * flip-flopping while a splitter hovers at the edge; a window that grows a lot, e.g. on maximise, steps up at once).
 */
export const LEAD_PX = 1;
export const UP_HYST_PX = 8;
/** Panels whose natural content height is measured for the thresholds (Bees sizes its own archive to the pane). */
export const MEASURED_PANELS = Object.freeze(["charts", "models", "protocol"]);
/**
 * Pure: may `level` be used? `need` = its natural content height (px, null = unknown), `room` = the body's
 * clientHeight, `roomier` = it is roomier than the level shown now. `overflow` = the live scrollHeight check.
 */
export function levelFits({ need = null, room, roomier = false, overflow = false, downRoom = null }) {
  if (overflow) return false; // content taller than the box by even 1 px: never keep it
  if (need == null || !Number.isFinite(room)) return true;
  if (need + LEAD_PX > room) return false;
  if (!roomier) return true;
  return need + UP_HYST_PX <= room || (Number.isFinite(downRoom) && room >= downRoom + UP_HYST_PX);
}

/**
 * createDockDensity({ panels: { id: dpanelEl }, contents: { id: [innerEl...] }, levels: { id: () => string[] | null } })
 *  -> { refit(), schedule(), refresh(id), densityOf(id), disconnect() }
 * `contents` are watched too, so a re-render that grows / shrinks a panel's content re-picks its density.
 * `levels` may narrow a panel's choices for now (e.g. no ultrathin while a panel the user opened needs to show).
 * The pane bodies of LIVE USAGE / MODEL CONTROLS / PROTOCOL & WAVE are overflow-y: hidden (styles.css), so a browser
 * scrollbar can never paint on them; `data-dd-scroll` is set only in the one case where even the tightest ALLOWED
 * level does not fit (e.g. the opened ⏱ timer panel in a very short pane), so nothing is ever unreachable.
 */
export function createDockDensity({ panels, contents = {}, levels = {} }) {
  const els = Object.entries(panels || {}).filter(([id, el]) => el && DENSITY_LEVELS[id]);
  let raf = 0;
  const watched = new Set();
  const downRoom = new Map(); // panel id -> the body height at which it last stepped down (up-hysteresis anchor)
  const ro = typeof ResizeObserver === "function" ? new ResizeObserver(() => schedule()) : null;
  const watch = (el) => { if (ro && el && !watched.has(el)) { watched.add(el); ro.observe(el); } };
  /** Natural content height of the panel at its current level: the panel at min-height 0 + the body's padding. */
  function needOf(el, body) {
    el.classList.add("dd-measure");
    const cs = getComputedStyle(body);
    // offsetHeight stays in the same unzoomed CSS pixel space as body.clientHeight under --ui-scale / zoom.
    const h = el.offsetHeight + (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
    el.classList.remove("dd-measure");
    return Math.ceil(h);
  }
  function fitOne(id, el) {
    const body = el.parentElement;
    if (!body?.classList?.contains("dock-body") || !el.isConnected) return;
    watch(body);
    const was = el.dataset.density;
    // the body must not scroll, and neither may a content box that clips (Bees sizes #bees to the pane)
    const inner = contents[id] || [];
    const allowed = levels[id]?.() || DENSITY_LEVELS[id];
    const order = DENSITY_LEVELS[id];
    const cur = allowed.includes(was) ? order.indexOf(was) : -1;
    const measured = MEASURED_PANELS.includes(id);
    let lastFits = true; const rooms = {};
    const lv = pickDensity(allowed, (level) => {
      el.dataset.density = level;
      const overflow = !fitsBox(body) || inner.some((c) => c.isConnected && !fitsBox(c));
      const room = rooms[level] = body.clientHeight;
      const ok = levelFits({ need: measured ? needOf(el, body) : null, room, roomier: cur >= 0 && order.indexOf(level) < cur, overflow, downRoom: downRoom.get(id) });
      lastFits = !overflow;
      return ok;
    });
    if (cur >= 0 && order.indexOf(lv) > cur) downRoom.set(id, rooms[was] ?? body.clientHeight); // stepped down here
    else if (order.indexOf(lv) < cur) downRoom.delete(id);
    if (el.dataset.density !== lv) { el.dataset.density = lv; lastFits = fitsBox(body) && inner.every((c) => !c.isConnected || fitsBox(c)); }
    if (!lastFits) el.dataset.ddScroll = ""; else delete el.dataset.ddScroll;
    if (lv !== was) el.dispatchEvent(new CustomEvent("hmd-density", { bubbles: true, detail: { panel: id, density: lv } }));
  }
  function refit() {
    raf = 0;
    for (const el of watched) if (!el.isConnected) { ro?.unobserve(el); watched.delete(el); } // bodies of old renders
    for (const [id, el] of els) { watch(el); fitOne(id, el); }
  }
  function schedule() { if (!raf) raf = requestAnimationFrame(refit); }
  for (const [id, el] of els) { watch(el); for (const c of contents[id] || []) watch(c); if (!el.dataset.density) el.dataset.density = "normal"; }
  schedule();
  /** v2.6.1: a panel swapped its whole content (LIVE USAGE's Ledger): re-pick now, as if shown for the first time. */
  function refresh(id) {
    const el = els.find(([x]) => x === id)?.[1]; if (!el) return;
    downRoom.delete(id); el.dataset.density = DENSITY_LEVELS[id][0]; fitOne(id, el); schedule();
  }
  return {
    refit,
    schedule,
    refresh,
    densityOf: (id) => panels?.[id]?.dataset?.density || null,
    disconnect() { if (raf) cancelAnimationFrame(raf); ro?.disconnect(); watched.clear(); },
  };
}
