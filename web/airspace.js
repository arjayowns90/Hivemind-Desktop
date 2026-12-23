// v1.2.34 airspace: spots every part of Hivemind's own UI that has to be ABOVE the native Browser page.
//
// The page is a native child window, so nothing in this document can be drawn over it. One watcher looks at what is
// really open (instead of a hook in every dialog, menu and drag), so an overlay added later is covered too:
//   drag      a divider, pane, card or shortcut is being dragged
//   modal     a dialog, Quick Search, the tour, an enlarged picture or the Layout Editor is open
//   menu      a flat menu that could NOT be mirrored reaches over the page (safety net only)
//   autohide  an auto-hidden column is slid out (or the Browser sits in one that is tucked away)
//   notice    anything else really drawn over the page (the 4 x 4 point probe)
// Short messages (toast, layout undo) would freeze a page you are typing in, so they move to the top bar instead.
// v2.3 (MNU-07): popovers never freeze a playing video any more. They stay in-flow (Browser find / drawer / omnibox /
// bookmark rows, the update card and lens pill in the top bar), clamp inside the Chat pane (composer, slash and context
// popovers) or open through the mirrored DOM menu engine (top-bar menus, ••• / profile / bookmark-folder menus).
// The watcher only runs while a native page is open in a visible panel: start() / stop().

const DRAG_BODY = ".dock-dragging";
const DRAG = ".dock-ghost, .mcard-ghost, .ql-drop, .br-dock-drop";
const MODAL = "#modalBack, .modal-overlay, .qs-back, .qt-root, .fls-root, #lightbox, dialog[open], .le-bar";
const MENU = ".ctx-menu:not([data-overlay-mirror='1']), .menu:not([data-overlay-mirror='1']), [role='menu']:not([data-overlay-mirror='1'])";
/** v2.3 (MNU-07): popovers that live in-flow beside the stage, so they are never a freeze reason. */
export const IN_FLOW_POPOVERS = Object.freeze([".br-find", ".br-drawer", ".br-omnibox", ".br-pop"]);
/** Popovers clamped inside the Chat pane (web/popover_room.js) — they never reach over the Browser stage. */
export const CLAMPED_POPOVERS = Object.freeze([".composer-menu", ".slash-pop", ".context-pop", ".ts-card"]);
/** Notices relocated into the top bar while the Browser is visible (web/top_notices.js). */
export const RELOCATED_NOTICES = Object.freeze([".upd-card", ".lens-pill"]);
const DODGE = "#toast, .dock-undo, .upd-card";
export const DODGE_CLASS = "over-page";
export const REASONS = Object.freeze(["drag", "modal", "menu", "autohide", "notice"]);
const MIN_GAP_MS = 50;

export const overlaps = (a, b) => a.width > 0 && a.height > 0 && b.width > 0 && b.height > 0 && a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
const isShown = (el) => !el.hidden && (el.checkVisibility ? el.checkVisibility({ visibilityProperty: true }) : el.getClientRects().length > 0);

/** The reasons that apply right now, as a Set. Also moves toasts out of the page's way. */
export function scanAirspace(stage, { modalsOnly = false } = {}) {
  const doc = stage.ownerDocument; const out = new Set(); const box = stage.getBoundingClientRect();
  const open = (sel) => [...doc.querySelectorAll(sel)].filter((el) => !stage.contains(el) && !el.contains(stage) && isShown(el));
  const over = (el) => overlaps(el.getBoundingClientRect(), box);
  if (open(MODAL).length) out.add("modal");
  if (modalsOnly) return out;
  if (doc.body.matches(DRAG_BODY) || open(DRAG).length) out.add("drag");
  if (open(MENU).some(over)) out.add("menu");
  const own = stage.closest(".ah-cell");
  const pushDock = doc.body.dataset.tab === "browser" || doc.body.dataset.browserVisible === "1";
  const blockingAh = (c) => {
    if (c === own || c.contains(stage)) return false;
    if (c.classList.contains("ah-push")) return false;
    if (pushDock && (c.classList.contains("dock-cell") || c.classList.contains("ql-host"))) return false;
    return true;
  };
  if ((own && !own.classList.contains("ah-open")) || [...doc.querySelectorAll(".ah-cell.ah-open")].some(blockingAh)) out.add("autohide");
  for (const el of doc.querySelectorAll(DODGE)) {
    if (!isShown(el)) el.classList.remove(DODGE_CLASS);
    else if (over(el)) {
      if (el.id === "toast" && el.style) el.style.bottom = "";
      el.classList.add(DODGE_CLASS);
    }
  }
  if (!out.size && box.width > 0 && box.height > 0) { // anything else on top: look at a 4 x 4 grid of points (a divider's wide grab zone is fine)
    for (let i = 0; i < 16; i++) {
      const el = doc.elementFromPoint(box.left + box.width * (0.04 + 0.92 * ((i % 4) / 3)), box.top + box.height * (0.04 + 0.92 * (Math.floor(i / 4) / 3)));
      if (el && !stage.contains(el) && !el.contains(stage) && !el.closest(`${DODGE}, #tooltip, .dock-splitter, .br-edge-splitter, .br-mid-split, .ctx-menu[data-overlay-mirror="1"]`)) { out.add("notice"); break; }
    }
  }
  return out;
}

/** onReason(reason, active) for every change; onLayout() after every look (the stage may have moved). */
export function createAirspace(stage, { onReason, onLayout = () => {}, isFullscreen = () => false }) {
  const doc = stage.ownerDocument; const win = doc.defaultView;
  let on = false; let raf = 0; let timer = 0; let poll = 0; let last = 0; let now = new Set();
  function look() {
    raf = 0; if (!on) return;
    last = performance.now();
    const next = scanAirspace(stage, { modalsOnly: Boolean(isFullscreen()) });
    for (const r of REASONS) if (next.has(r) !== now.has(r)) onReason(r, next.has(r));
    now = next; onLayout();
  }
  function soon() {
    if (!on || raf || timer) return;
    const wait = MIN_GAP_MS - (performance.now() - last);
    if (wait <= 0) raf = win.requestAnimationFrame(look);
    else timer = setTimeout(() => { timer = 0; raf = win.requestAnimationFrame(look); }, wait);
  }
  const mo = new MutationObserver(soon); const ro = new ResizeObserver(soon);
  const EVENTS = ["transitionend", "animationend", "scroll"];
  return {
    get reasons() { return [...now]; }, look, soon,
    start() {
      if (on) return; on = true;
      mo.observe(doc.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ["class", "hidden", "style", "open", "data-overlay-mirror"] });
      ro.observe(stage); win.addEventListener("resize", soon);
      for (const t of EVENTS) doc.addEventListener(t, soon, true);
      poll = setInterval(soon, 500); // a stage that only moved fires none of the above
      look();
    },
    stop() {
      if (!on) return; on = false;
      mo.disconnect(); ro.disconnect(); win.removeEventListener("resize", soon);
      for (const t of EVENTS) doc.removeEventListener(t, soon, true);
      clearInterval(poll); clearTimeout(timer); win.cancelAnimationFrame(raf); timer = 0; raf = 0;
      for (const el of doc.querySelectorAll(`.${DODGE_CLASS}`)) el.classList.remove(DODGE_CLASS);
      for (const r of now) onReason(r, false);
      now = new Set();
    },
  };
}
