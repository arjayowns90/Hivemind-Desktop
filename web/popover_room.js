// v2.3 (docs/DESIGN_RULES.md MNU-07): the composer's rich popovers (model / effort / steer menu, slash commands, context
// meter) open upward from the composer. They keep their full host UI, but their height is clamped to the room left
// above the composer INSIDE the Chat pane, so they can never spill out across a live Browser stage (which would freeze
// its video under a still picture).

/** Popovers clamped by watchPopoverRoom(). */
export const ROOM_POPOVERS = Object.freeze(["#composerMenu", "#slashPop", "#contextPop"]);
/** Never squeeze a popover below this (a pane that short scrolls the popover instead). */
export const MIN_ROOM_PX = 96;

/**
 * Pure: CSS px available above `anchorTop` inside a pane whose top is `paneTop` (both viewport px), divided by the
 * pane's CSS zoom, minus a small margin. Never below MIN_ROOM_PX.
 */
export function availableRoomAbove(anchorTop, paneTop, { zoom = 1, margin = 8 } = {}) {
  const z = Number(zoom) > 0 ? Number(zoom) : 1;
  const room = (Number(anchorTop) - Number(paneTop)) / z - margin;
  return Math.max(MIN_ROOM_PX, Math.floor(Number.isFinite(room) ? room : MIN_ROOM_PX));
}

/**
 * Clamp `el` (an upward popover inside .composer-wrap) to the room above its composer in its pane by setting the
 * `--pop-room` CSS variable the stylesheet folds into max-height.
 */
export function clampPopoverRoom(el, { zoomOf = () => 1 } = {}) {
  if (!el || el.hidden) return null;
  const anchor = el.closest?.(".composer-wrap") || el.parentElement;
  const pane = el.closest?.(".dock-pane") || el.closest?.("#view-chat") || anchor?.parentElement;
  if (!anchor || !pane) return null;
  const room = availableRoomAbove(anchor.getBoundingClientRect().top, pane.getBoundingClientRect().top, { zoom: zoomOf(pane) || 1 });
  el.style.setProperty("--pop-room", `${room}px`);
  return room;
}

/** Re-clamp whenever one of the popovers opens (its `hidden` flips) or the window resizes. */
export function watchPopoverRoom(doc = document, { selectors = ROOM_POPOVERS, zoomOf = () => 1 } = {}) {
  const els = selectors.map((s) => doc.querySelector(s)).filter(Boolean);
  const run = () => { for (const el of els) clampPopoverRoom(el, { zoomOf }); };
  const mo = new MutationObserver(run);
  for (const el of els) mo.observe(el, { attributes: true, attributeFilter: ["hidden", "class"] });
  doc.defaultView?.addEventListener("resize", run);
  run();
  return { run, stop() { mo.disconnect(); doc.defaultView?.removeEventListener("resize", run); } };
}
