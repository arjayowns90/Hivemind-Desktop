// v1.2.34 Auto-hide: tuck a sidebar (or the Quick Launch bar) off the edge, leaving a slim hover strip.
//
// The tucked panel gives its room to the workspace. Hovering the strip (and ONLY the strip; on the Chat tab, left / right
// sidebars also open from the old cursor zone, see sidebarHoverMode) slides the panel out as an overlay ABOVE the
// workspace (nothing else moves), and it slides back ~250 ms after the pointer leaves, unless something in it is still
// in use: a focused text field, an open menu or dropdown, or a held mouse button (drag).
//
// createReveal()   hover / grace / "still in use" behaviour for one tucked element (also used by quick_launch.js)
// createAutoHide() the dock side: which edge column a panel belongs to, remembered by panel id across restarts

export const AUTO_HIDE_KEY = "hmd_autohide";
export const TOPBAR_AUTOHIDE_KEY = "hmd_autohide_topbar";
export const STRIP_PX = 8;
export const GRACE_MS = 250;
export const BROWSER_EDGE_HOLD_MS = 200;
/** Tolerance (px) past the strip's own thickness that still counts as "on the strip" (sub-pixel / zoom rounding). */
export const EDGE_STRIP_SLOP = 2;
/** How far past the strip's inner edge (px) a neighbouring control is looked for, and the spread along the edge. */
export const EDGE_CONTROL_PROBE = Object.freeze([4, 16, 32]);
export const EDGE_CONTROL_SPREAD = Object.freeze([-24, 0, 24]);
/** Generic "this is something you click / drag / type into" — element and ARIA role based, never a tab or id list. */
export const EDGE_CONTROL = "button, a[href], input, select, textarea, canvas, iframe, video, [contenteditable=true], [role=button], [role=slider], [role=tab], [role=menuitem], [role=checkbox], [role=radio], [role=switch], [role=toolbar], [tabindex]:not([tabindex='-1'])";
const SLIDE_MS = 200;
const TYPING = "input:not([type=button]):not([type=submit]):not([type=checkbox]):not([type=radio]):not([type=file]), textarea, select, [contenteditable=true]";

/** Persisted Auto-Hide HMD Top Bar state (true = auto-hide enabled). */
export function readTopBarAutoHide(storage = globalThis.localStorage) {
  try { return storage?.getItem?.(TOPBAR_AUTOHIDE_KEY) === "1"; } catch { return false; }
}
export function writeTopBarAutoHide(on, storage = globalThis.localStorage) {
  const v = Boolean(on);
  try {
    if (v) storage?.setItem?.(TOPBAR_AUTOHIDE_KEY, "1");
    else storage?.removeItem?.(TOPBAR_AUTOHIDE_KEY);
  } catch { /* storage blocked */ }
  return v;
}

/** Stored panel ids (bad JSON / bad ids dropped). */
export function readAutoHide(storage = globalThis.localStorage) {
  try { const a = JSON.parse(storage?.getItem?.(AUTO_HIDE_KEY) || "[]"); return Array.isArray(a) ? [...new Set(a.filter((x) => typeof x === "string" && x && x.length < 120))].slice(0, 40) : []; } catch { return []; }
}

/** Why an open overlay must stay open right now ("" = it may close). Pure, unit-tested. */
export function stayOpenReason({ hovered = false, typing = false, menuOpen = false, dropdownOpen = false, pressed = false, dragging = false } = {}) {
  return hovered ? "hover" : pressed || dragging ? "drag" : typing ? "typing" : menuOpen ? "menu" : dropdownOpen ? "dropdown" : "";
}

/**
 * THE reveal hit-zone — the single source of truth for every tucked edge (left/right sidebars, top bar, Quick Launch,
 * Browser bar) in every tab. A closed edge reveals ONLY while the pointer is on its own thin edge strip: the outer
 * `band` px of the tucked host, measured from the window-side edge. Nothing past that strip (toolbars, colour pickers,
 * canvases, game controls, the turn scrubber, inputs) can ever pull a panel out. Pure, unit-tested.
 */
export function onEdgeStrip({ x, y, rect, side, band = STRIP_PX + EDGE_STRIP_SLOP } = {}) {
  if (!rect || !Number.isFinite(x) || !Number.isFinite(y) || !(band > 0)) return false;
  const inX = x >= rect.left && x <= rect.right; const inY = y >= rect.top && y <= rect.bottom;
  if (side === "left") return inY && x >= rect.left && x <= rect.left + band;
  if (side === "right") return inY && x <= rect.right && x >= rect.right - band;
  if (side === "top") return inX && y >= rect.top && y <= rect.top + band;
  if (side === "bottom") return inX && y <= rect.bottom && y >= rect.bottom - band;
  return false;
}

/**
 * Which hover rule a tucked edge uses right now (pure, unit-tested):
 * - "cursor": Chat tab (and no Browser on screen), left / right sidebars only — the old behaviour: the panel opens as
 *   soon as the mouse cursor crosses where the panel used to sit (inCursorZone), not only on the thin strip.
 * - "strip": every other tab, the top bar, Quick Launch and Browser bars — the strict thin-edge-strip rule below.
 */
export function sidebarHoverMode({ side = "", chatActive = false, browserActive = false } = {}) {
  return (side === "left" || side === "right") && chatActive && !browserActive ? "cursor" : "strip";
}

/** Chat-only "cursor" zone: pointer (x, y) is inside the hidden panel's old footprint, `reach` px in from its window edge. */
export function inCursorZone({ x, y, rect, side, reach } = {}) {
  if (!rect || !Number.isFinite(x) || !Number.isFinite(y) || !(reach > 0)) return false;
  if (y < rect.top || y > rect.bottom) return false;
  if (side === "left") return x >= rect.left && x <= rect.left + reach;
  if (side === "right") return x <= rect.right && x >= rect.right - reach;
  return false;
}

/**
 * What a pointer does to a CLOSED tucked edge: { reveal, holdMs }. Pure, unit-tested.
 * - Off the strip, or with a mouse button held (drawing, scrubbing, slider / divider drags): never reveals.
 * - Browser view, or a control sits right beside the strip: reveal after resting edgeHoldMs (an overshoot past a
 *   control onto the strip never pops the panel; resting there deliberately still opens it).
 * - Otherwise: reveal at once.
 */
export function edgeRevealPlan({ onStrip = false, buttons = 0, browserActive = false, besideControl = false, edgeHoldMs = BROWSER_EDGE_HOLD_MS } = {}) {
  if (!onStrip || Number(buttons)) return { reveal: false, holdMs: 0 };
  const hold = Math.max(0, Number.isFinite(Number(edgeHoldMs)) ? Number(edgeHoldMs) : BROWSER_EDGE_HOLD_MS);
  return { reveal: true, holdMs: browserActive || besideControl ? hold : 0 };
}

/**
 * True when an interactive control (any tab, any panel: matched by role/element, never by a tab or id list) sits
 * within EDGE_CONTROL_PROBE px of the strip's inner edge, around pointer (x, y). Elements inside `host` are ignored.
 */
export function controlBesideStrip(doc, { x, y, side, rect, host = null } = {}) {
  if (!doc?.elementFromPoint || !rect || !Number.isFinite(x) || !Number.isFinite(y)) return false;
  for (const d of EDGE_CONTROL_PROBE) {
    for (const s of EDGE_CONTROL_SPREAD) {
      const p = side === "left" ? [rect.right + d, y + s] : side === "right" ? [rect.left - d, y + s]
        : side === "top" ? [x + s, rect.bottom + d] : side === "bottom" ? [x + s, rect.top - d] : null;
      if (!p) return false;
      const el = doc.elementFromPoint(p[0], p[1]);
      if (el && !(host && host.contains?.(el)) && el.closest?.(EDGE_CONTROL)) return true;
    }
  }
  return false;
}

/**
 * v1.3.27 opt-in marker for a control that lives INSIDE a sidebar's footprint (e.g. a chat history rail). Generic: any
 * panel can set it; auto_hide.js never names a specific control. The guard reads the control's real box every move, so
 * it works wherever the control lands (chat column gap, dock gap / edge-tab gutter, zoom, any chat or thread source).
 */
export const EDGE_GUARD = "[data-edge-guard]";
/** px above / below a guarded control's box that still counts as heading for it (the approach corridor). */
export const EDGE_GUARD_PAD = 24;

/**
 * Pure: pointer row y is in the approach corridor of a guarded control box that overlaps this edge's footprint
 * (`reach` px in from the window-side edge of `rect`). Corridor = the control's span along the edge +/- pad.
 */
export function inGuardCorridor({ x, y, side, rect, reach, guards = [], pad = EDGE_GUARD_PAD } = {}) {
  if (!rect || !(reach > 0) || !Array.isArray(guards) || !guards.length) return false;
  const vert = side === "left" || side === "right";
  if (!vert && side !== "top" && side !== "bottom") return false;
  const p = vert ? y : x; if (!Number.isFinite(p)) return false;
  const lo = side === "left" ? rect.left : side === "right" ? rect.right - reach : side === "top" ? rect.top : rect.bottom - reach;
  const hi = lo + reach;
  return guards.some((g) => {
    if (!g || !(g.right > g.left) || !(g.bottom > g.top)) return false;
    const [a0, a1, b0, b1] = vert ? [g.left, g.right, g.top, g.bottom] : [g.top, g.bottom, g.left, g.right];
    return a1 >= lo && a0 <= hi && p >= b0 - pad && p <= b1 + pad;
  });
}

/** Live boxes of every visible guarded control outside `host`. */
export function edgeGuardRects(doc, host = null) {
  const out = [];
  for (const g of doc?.querySelectorAll?.(EDGE_GUARD) || []) {
    if (g.hidden || (host && host.contains?.(g))) continue;
    const r = g.getBoundingClientRect?.(); if (r && r.width > 0 && r.height > 0) out.push(r);
  }
  return out;
}

/**
 * THE one "a control is beside / inside this edge" test used by both reveal rules (strip rest + Chat cursor zone):
 * a declared guarded control's real box (inGuardCorridor), or any interactive control right beside the strip
 * (controlBesideStrip). reach = the panel's footprint; without one, only the strip + probe distance counts.
 */
export function controlNearEdge(doc, { x, y, side, rect, host = null, reach = 0 } = {}) {
  if (!rect) return false;
  const thick = side === "left" || side === "right" ? rect.right - rect.left : rect.bottom - rect.top;
  const span = reach > 0 ? reach : thick + EDGE_CONTROL_PROBE[EDGE_CONTROL_PROBE.length - 1];
  return inGuardCorridor({ x, y, side, rect, reach: span, guards: edgeGuardRects(doc, host) })
    || controlBesideStrip(doc, { x, y, side, rect, host });
}

/**
 * `host` holds the strip and the sliding `panel`. Adds .ah-open while shown.
 * isMenuOpen(): a right-click menu is open (it lives outside the panel). isHeld(host): the pointer is on the native
 * Browser page inside it (this document can't see that). side: which window edge the strip hugs; the panel reveals
 * ONLY from that strip (onEdgeStrip + edgeRevealPlan: instant, or after edgeHoldMs on Browser / beside a control).
 * Never from a wider zone, except left / right sidebars on the Chat tab (isChatMode + getReach: sidebarHoverMode "cursor"). beforeOpen / afterClose coordinate native overlays
 * so the sliding panel is always on top from frame 0. Returns { open, close, isOpen, destroy }.
 */
export function createReveal({
  host, panel, side = "", isBrowserMode = () => false, isChatMode = () => false, getReach = null, edgeHoldMs = BROWSER_EDGE_HOLD_MS,
  beforeOpen = null, afterClose = null, isMenuOpen = () => false, isDropdownOpen = () => false, isDragging = () => false, isHeld = () => false,
  onChange = () => {}, grace = GRACE_MS, startOpen = false,
}) {
  const doc = host.ownerDocument; const win = doc.defaultView || globalThis;
  let timer = 0; let holdTimer = 0; let closeTimer = 0; let openSeq = 0; let alive = true;
  let pressed = false; let open = false; let menuHere = false; let edgeOver = false; let inZone = false; let prepared = false;
  /** Live check on every event, so a tab switch applies at once (no cached mode). */
  const reachPx = () => (getReach ? Number(getReach()) || 0 : 0);
  const cursorMode = () => Boolean(getReach) && sidebarHoverMode({ side, chatActive: Boolean(isChatMode()), browserActive: Boolean(isBrowserMode()) }) === "cursor";
  const releasePrepared = () => { if (!prepared) return; prepared = false; if (afterClose) Promise.resolve(afterClose()).catch(() => {}); };
  const reason = () => {
    const f = doc.activeElement; const menu = isMenuOpen();
    if (!menu) menuHere = false;
    return stayOpenReason({
      hovered: edgeOver || (inZone && cursorMode()) || host.matches(":hover") || isHeld(host), pressed, dragging: doc.body.matches(".dock-dragging, .dock-resizing") || Boolean(isDragging()),
      typing: Boolean(f && panel.contains(f) && f.matches(TYPING)), menuOpen: menu && menuHere,
      dropdownOpen: Boolean(isDropdownOpen() || panel.querySelector('[aria-haspopup][aria-expanded="true"]')),
    });
  };
  const cancelHold = () => { clearTimeout(holdTimer); holdTimer = 0; };
  const arm = () => { clearTimeout(timer); timer = setTimeout(() => { if (!open) return; if (reason()) arm(); else set(false); }, grace); };
  const commitOpen = (armAfter = false) => {
    clearTimeout(closeTimer); closeTimer = 0;
    if (open) { clearTimeout(timer); if (armAfter) arm(); return; }
    const my = ++openSeq;
    const finish = () => {
      if (!alive || my !== openSeq) { if (!open) releasePrepared(); return; }
      clearTimeout(timer); open = true; host.classList.add("ah-open"); onChange(true);
      if (armAfter) arm();
    };
    if (beforeOpen) { prepared = true; Promise.resolve(beforeOpen()).catch(() => {}).then(finish); }
    else finish();
  };
  const set = (on) => {
    cancelHold(); clearTimeout(timer);
    if (on) { commitOpen(false); return; }
    openSeq++;
    if (!open) { releasePrepared(); return; }
    open = false; host.classList.remove("ah-open"); onChange(false);
    if (afterClose) {
      clearTimeout(closeTimer);
      closeTimer = setTimeout(() => { closeTimer = 0; if (!open) releasePrepared(); }, SLIDE_MS);
    }
  };
  /** Host rect used for the strip hit test; a top edge flush with the window counts from y = 0 (Win11 resize border). */
  const stripRect = () => {
    const r = host.getBoundingClientRect();
    return side === "top" && r.top <= 8 ? { left: r.left, right: r.right, top: 0, bottom: r.bottom } : r;
  };
  const blocked = () => {
    if (doc.body.matches(".dock-dragging, .dock-resizing")) return true;
    const modal = doc.getElementById("modalBack"); return Boolean(modal && !modal.hidden);
  };
  /** Pointer is on (or just left) this edge's strip: apply the one reveal rule (onEdgeStrip + edgeRevealPlan). */
  const consider = (e) => {
    const x = e?.clientX ?? NaN; const y = e?.clientY ?? NaN; const rect = stripRect();
    if (!onEdgeStrip({ x, y, rect, side })) {
      // top edge only: small hysteresis so a hold is not cancelled by a 1-2 px wobble just under the strip
      if (side === "top" && Number.isFinite(y) && y <= rect.top + STRIP_PX + EDGE_STRIP_SLOP + 6 && y >= rect.top - 2) return;
      if (edgeOver || holdTimer) { edgeOver = false; cancelHold(); if (open) arm(); }
      return;
    }
    edgeOver = true; clearTimeout(timer);
    if (open || holdTimer || blocked()) return;
    const browserActive = Boolean(isBrowserMode());
    const plan = edgeRevealPlan({
      onStrip: true, buttons: Number(e?.buttons) || 0, browserActive, edgeHoldMs,
      besideControl: !browserActive && controlNearEdge(doc, { x, y, side, rect, host, reach: reachPx() }),
    });
    if (!plan.reveal) return;
    if (plan.holdMs > 0) holdTimer = setTimeout(() => { holdTimer = 0; if (alive && edgeOver) commitOpen(false); }, plan.holdMs);
    else commitOpen(false);
  };
  const leave = (e) => {
    // On Windows 11 frameless windows, nudging up into the top resize edge (y <= 10) fires pointerleave;
    // keep an active top-edge hold timer alive until the pointer actually moves away downward (y > 16).
    if (!open && side === "top" && holdTimer && e && Number.isFinite(e.clientY) && e.clientY <= 10 && host.getBoundingClientRect().top <= 8) return;
    edgeOver = false; cancelHold(); openSeq++; if (open) arm();
  };
  /**
   * Chat-only cursor zone (sidebarHoverMode "cursor"): opens at once anywhere in the panel's old footprint. The strip
   * itself keeps its own rule above; the approach corridor beside an edge control (e.g. chat turn dots) never pops it.
   */
  const cursorMove = (e) => {
    if (!cursorMode()) { if (inZone) { inZone = false; if (open) arm(); } return; }
    const x = e?.clientX ?? NaN; const y = e?.clientY ?? NaN; const rect = host.getBoundingClientRect();
    const hit = !Number(e?.buttons) && !blocked() && inCursorZone({ x, y, rect, side, reach: getReach() })
      && (open || inZone || !controlNearEdge(doc, { x, y, side, rect, host, reach: reachPx() }));
    if (hit) { inZone = true; clearTimeout(timer); if (!open) commitOpen(false); }
    else if (inZone) { inZone = false; if (open) arm(); }
  };
  /** The tab changed: drop a stale cursor-zone hover at once (no pointer move needed). */
  const modeChanged = () => { if (inZone && !cursorMode()) { inZone = false; if (open) arm(); } };
  const down = () => { pressed = true; };
  const up = () => { if (!pressed) return; pressed = false; if (open) arm(); };
  const menu = () => { menuHere = true; if (open) arm(); };
  const blur = () => { edgeOver = false; inZone = false; cancelHold(); up(); if (open) arm(); };
  // The strip is the host while tucked: entering / moving on it is the only way in. The top edge also watches the
  // window, because Windows 11 frameless windows swallow pointerenter in the top resize border.
  host.addEventListener("pointerenter", consider); host.addEventListener("pointermove", consider, { passive: true }); host.addEventListener("pointerleave", leave);
  host.addEventListener("pointerdown", down); host.addEventListener("contextmenu", menu);
  win.addEventListener("pointerup", up, true); win.addEventListener("pointercancel", up, true); win.addEventListener("blur", blur);
  if (side === "top") win.addEventListener("pointermove", consider, { passive: true });
  const watchCursor = Boolean(getReach) && (side === "left" || side === "right");
  if (watchCursor) win.addEventListener("pointermove", cursorMove, { passive: true });
  if (startOpen) { open = true; host.classList.add("ah-open"); arm(); }
  return {
    open: () => { cancelHold(); commitOpen(true); }, close: () => { edgeOver = false; inZone = false; set(false); }, get isOpen() { return open; }, reason, modeChanged,
    destroy() {
      alive = false; openSeq++; clearTimeout(timer); cancelHold(); clearTimeout(closeTimer);
      const wasOpen = open;
      open = false; edgeOver = false; inZone = false; host.classList.remove("ah-open");
      if (wasOpen) onChange(false);
      releasePrepared();
      host.removeEventListener("pointerenter", consider); host.removeEventListener("pointermove", consider); host.removeEventListener("pointerleave", leave);
      host.removeEventListener("pointerdown", down); host.removeEventListener("contextmenu", menu);
      win.removeEventListener("pointerup", up, true); win.removeEventListener("pointercancel", up, true); win.removeEventListener("blur", blur);
      if (side === "top") win.removeEventListener("pointermove", consider);
      if (watchCursor) win.removeEventListener("pointermove", cursorMove);
    },
  };
}

/** The hover strip itself (a real button: keyboard users can open the panel too). */
export function makeStrip(doc, side, label) {
  const b = doc.createElement("button");
  b.type = "button"; b.className = "ah-strip"; b.dataset.side = side; b.setAttribute("aria-label", `Show ${label}`);
  return b;
}

// ------------------------------------------------------------------ dock columns
const isCell = (el) => Boolean(el?.classList?.contains("dock-cell"));
const cellsOf = (box) => [...box.children].filter(isCell);
/** The edge a cell sits on inside the whole dock ("left" | "right" | "top" | "bottom"), or null. */
export function edgeSideOf(cell, root) {
  const box = cell.parentElement; if (!box?.classList?.contains("dock-split")) return null;
  const row = box.classList.contains("row"); const all = cellsOf(box); const i = all.indexOf(cell);
  if (all.length < 2 || (i !== 0 && i !== all.length - 1)) return null;
  const first = i === 0;
  for (let el = box.parentElement; el && el !== root; el = el.parentElement) { // every column around it must touch that edge too
    if (!isCell(el) || el.parentElement.classList.contains("row") !== row) continue;
    const sib = cellsOf(el.parentElement); if (sib[first ? 0 : sib.length - 1] !== el) return null;
  }
  return row ? (first ? "left" : "right") : first ? "top" : "bottom";
}
const panelsIn = (cell) => [...cell.querySelectorAll(".dock-tab[data-panel]")].map((t) => t.dataset.panel)
  .concat([...cell.querySelectorAll(".dock-pane[data-active]")].map((p) => p.dataset.active));

export function createAutoHide(root, { storage = globalThis.localStorage, isMenuOpen, isHeld, isBrowserMode = () => false, isChatMode = () => false, beforeOpen = null, afterClose = null, titleOf = (id) => id, isLocked = () => false, onLayout = () => {}, syncFlex = null, keep = ["chat"] } = {}) {
  let wanted = readAutoHide(storage);
  let units = []; let openAnchor = null;
  const save = () => { try { if (wanted.length) storage.setItem(AUTO_HIDE_KEY, JSON.stringify(wanted)); else storage.removeItem(AUTO_HIDE_KEY); } catch { /* storage blocked */ } };

  /** The outermost edge column around a panel that does not hold the chat: { cell, side } or null. */
  function edgeCell(panelId) {
    const pane = [...root.querySelectorAll(".dock-pane")].find((p) => p.dataset.active === panelId || [...p.querySelectorAll(".dock-tab")].some((t) => t.dataset.panel === panelId));
    let best = null;
    for (let el = pane?.parentElement; el && el !== root; el = el.parentElement) {
      if (!isCell(el)) continue;
      if (panelsIn(el).some((p) => keep.includes(p))) break;
      const side = edgeSideOf(el, root); if (side) best = { cell: el, side };
    }
    return best;
  }
  const z = (el) => { const r = el.getBoundingClientRect(); return r.width && el.offsetWidth ? r.width / el.offsetWidth : 1; };
  const along = (el, side) => { const r = el.getBoundingClientRect(); return (side === "left" || side === "right" ? r.width : r.height) / z(el); };

  const syncOpenState = () => {
    const doc = root.ownerDocument;
    const body = doc?.body;
    const leftUnit = units.find((u) => u.side === "left" && u.reveal.isOpen) || null;
    const rightUnit = units.find((u) => u.side === "right" && u.reveal.isOpen) || null;
    const topUnit = units.find((u) => u.side === "top" && u.reveal.isOpen) || null;
    const bottomUnit = units.find((u) => u.side === "bottom" && u.reveal.isOpen) || null;
    const leftPx = leftUnit ? leftUnit.sizePx : 0;
    const rightPx = rightUnit ? rightUnit.sizePx : 0;
    const topPx = topUnit ? topUnit.sizePx : 0;
    const bottomPx = bottomUnit ? bottomUnit.sizePx : 0;
    for (const el of [root, body]) {
      if (!el) continue;
      if (leftUnit) { el.dataset.ahOpenLeft = "1"; el.style.setProperty("--ah-open-left", `${leftPx}px`); }
      else { delete el.dataset.ahOpenLeft; el.style.removeProperty("--ah-open-left"); }
      if (rightUnit) { el.dataset.ahOpenRight = "1"; el.style.setProperty("--ah-open-right", `${rightPx}px`); }
      else { delete el.dataset.ahOpenRight; el.style.removeProperty("--ah-open-right"); }
      if (topUnit) { el.dataset.ahOpenTop = "1"; el.style.setProperty("--ah-open-top", `${topPx}px`); }
      else { delete el.dataset.ahOpenTop; el.style.removeProperty("--ah-open-top"); }
      if (bottomUnit) { el.dataset.ahOpenBottom = "1"; el.style.setProperty("--ah-open-bottom", `${bottomPx}px`); }
      else { delete el.dataset.ahOpenBottom; el.style.removeProperty("--ah-open-bottom"); }
    }
    try {
      const detail = { leftOpen: Boolean(leftUnit), leftPx, rightOpen: Boolean(rightUnit), rightPx, topOpen: Boolean(topUnit), topPx, bottomOpen: Boolean(bottomUnit), bottomPx };
      root.dispatchEvent(new CustomEvent("hmd-autohide", { bubbles: true, detail }));
    } catch { /* synthetic doc */ }
  };

  function clear() {
    for (const u of units) {
      u.reveal.destroy(); u.strip.remove(); u.bgClip?.remove();
      u.cell.classList.remove("ah-cell"); delete u.cell.dataset.ah; u.cell.style.removeProperty("--ah-size"); u.panel?.classList.remove("ah-panel");
      if (u.origFlex) u.cell.style.flex = u.origFlex;
      for (const k of ["--ah-bg-x", "--ah-bg-y", "--ah-bg-w", "--ah-bg-h", "--ah-slide-img"]) u.panel?.style.removeProperty(k);
      u.line?.classList.remove("ah-line"); u.grow?.classList.remove("ah-grow");
    }
    units = [];
    syncFlex?.();
    syncOpenState();
  }
  const syncSlideImg = (panel) => {
    const doc = root.ownerDocument;
    if (doc.body?.dataset.bgSlides !== "on") { panel.style.removeProperty("--ah-slide-img"); return; }
    const g = doc.querySelector("#appBg .bgs-global"); if (!g) return;
    const active = g.dataset.bgsB === "in" ? "--bgs-b" : "--bgs-a";
    const v = g.style.getPropertyValue(active).trim();
    if (v) panel.style.setProperty("--ah-slide-img", v);
  };
  /** Exact column share before tucking: real measured share when visible, or flex-grow share if layout hasn't painted yet. */
  function measureShare(cell, side) {
    const parent = cell.parentElement;
    const total = along(parent, side);
    const cur = along(cell, side);
    if (total > STRIP_PX * 4 && cur > STRIP_PX + 2) return cur / total;
    const sibs = cellsOf(parent);
    const g = parseFloat(cell.style.flexGrow) || 0;
    const sum = sibs.reduce((a, c) => a + (parseFloat(c.style.flexGrow) || 0), 0);
    if (g > 0 && sum > 0) return g / sum;
    return cur / Math.max(1, total);
  }
  /** Re-tuck after every dock render (the dock rebuilds its columns each time). */
  function apply() {
    const wasOpen = openAnchor; clear();
    if (!wanted.length) return;
    const found = [];
    for (const id of wanted) { const e = edgeCell(id); if (e && !found.some((f) => f.cell === e.cell)) found.push({ ...e, id, origFlex: e.cell.style.flex }); }
    for (const f of found) f.share = measureShare(f.cell, f.side); // measured before anything is tucked
    for (const f of found) {
      const { cell, side, id, origFlex } = f; const box = cell.parentElement; const panel = cell.firstElementChild;
      const kids = [...box.children]; const i = kids.indexOf(cell);
      const line = side === "left" || side === "top" ? kids[i + 1] : kids[i - 1];
      const strip = makeStrip(root.ownerDocument, side, titleOf(id));
      const bgClip = root.ownerDocument.createElement("div"); bgClip.className = "ah-bg-clip"; bgClip.setAttribute("aria-hidden", "true");
      const bgFull = root.ownerDocument.createElement("div"); bgFull.className = "ah-bg-full"; bgClip.appendChild(bgFull);
      panel.prepend(bgClip);
      cell.classList.add("ah-cell"); cell.dataset.ah = side; panel.classList.add("ah-panel"); cell.prepend(strip);
      if (line?.classList.contains("dock-splitter")) line.classList.add("ah-line");
      const unit = { ...f, origFlex, panel, strip, bgClip, line, grow: null, sizePx: 200 };
      unit.reveal = createReveal({
        host: cell, panel, side, isBrowserMode, isChatMode, getReach: () => unit.sizePx * z(cell), beforeOpen, afterClose, isMenuOpen, isHeld, startOpen: wasOpen === id,
        onChange: (on) => { if (on) syncSlideImg(panel); openAnchor = on ? id : openAnchor === id ? null : openAnchor; syncOpenState(); },
      });
      strip.addEventListener("click", () => unit.reveal.open());
      units.push(unit);
    }
    for (const u of units) { // when only fixed-width columns are left, the widest one takes the room
      const rest = cellsOf(u.cell.parentElement).filter((c) => !c.dataset.ah);
      if (rest.length && !rest.some((c) => (parseFloat(c.style.flexGrow) || 0) > 0)) { u.grow = rest.sort((a, b) => along(b, u.side) - along(a, u.side))[0]; u.grow.classList.add("ah-grow"); }
    }
    size(); openAnchor = units.some((u) => u.id === wasOpen) ? wasOpen : null;
    onLayout();
  }
  /** Overlay size = the share the column had, of the dock as it is now; also align the mirrored global background slice. */
  function size() {
    const doc = root.ownerDocument;
    const bgEl = doc.getElementById("appBg");
    const bgR = bgEl ? bgEl.getBoundingClientRect() : { left: 0, top: 0, width: doc.documentElement.clientWidth || 1440, height: doc.documentElement.clientHeight || 900 };
    for (const u of units) {
      const total = along(u.cell.parentElement, u.side); const min = u.side === "left" || u.side === "right" ? 48 : 36;
      const px = Math.round(Math.min(total * 0.9, Math.max(min, u.share * total)));
      u.sizePx = px;
      u.cell.style.setProperty("--ah-size", `${px}px`);
      const zoom = z(u.cell) || 1;
      const cr = u.cell.getBoundingClientRect();
      const leftPx = u.side === "right" ? (cr.right - bgR.left) / zoom - px : (cr.left - bgR.left) / zoom;
      const topPx = u.side === "bottom" ? (cr.bottom - bgR.top) / zoom - px : (cr.top - bgR.top) / zoom;
      u.panel.style.setProperty("--ah-bg-w", `${Math.round(bgR.width / zoom)}px`);
      u.panel.style.setProperty("--ah-bg-h", `${Math.round(bgR.height / zoom)}px`);
      u.panel.style.setProperty("--ah-bg-x", `${-Math.round(leftPx)}px`);
      u.panel.style.setProperty("--ah-bg-y", `${-Math.round(topPx)}px`);
      syncSlideImg(u.panel);
    }
    syncOpenState();
  }
  if (typeof ResizeObserver === "function") new ResizeObserver(() => { if (units.length) size(); }).observe(root);

  const activeFor = (panelId) => { const e = edgeCell(panelId); return e ? wanted.filter((id) => edgeCell(id)?.cell === e.cell) : []; };
  return {
    apply,
    /** null = this panel is not in an edge column (no menu entry), else whether it auto-hides. */
    state(panelId) { return edgeCell(panelId) ? activeFor(panelId).length > 0 : null; },
    toggle(panelId, on = null) {
      const e = edgeCell(panelId); if (!e) return null;
      const act = activeFor(panelId); const next = on == null ? !act.length : Boolean(on);
      if (next && !act.length) wanted = [...wanted, panelsIn(e.cell)[0] || panelId];
      if (!next) { wanted = wanted.filter((id) => !act.includes(id)); openAnchor = null; }
      save(); apply(); if (!units.length) onLayout();
      return next;
    },
    /** Call on every tab switch: re-applies Chat (cursor) vs other tabs (strip) hover at once. */
    syncHoverMode() { for (const u of units) u.reveal.modeChanged(); },
    reveal(panelId) { const c = edgeCell(panelId)?.cell; units.find((u) => u.cell === c)?.reveal.open(); },
    get units() { return units.map((u) => ({ id: u.id, side: u.side, open: u.reveal.isOpen, reason: u.reveal.reason() })); },
  };
}

/**
 * v1.3.0 Wave 6: Independent Auto-Hide controller for HMD's main `.topbar`.
 * Collapses `.topbar` to 0 px height with a thin top-edge trigger strip:
 * - On Chat / other regular views: glides down as soon as the pointer is on the thin top strip (after a 0.2 s rest
 *   when a control sits right under the strip, see edgeRevealPlan).
 * - On Browser tab: requires cursor at the very top edge (<= 4 px) held for 0.2 s (BROWSER_EDGE_HOLD_MS).
 */
export function createTopBarAutoHide(topbar, {
  storage = globalThis.localStorage,
  isMenuOpen = () => false,
  isDropdownOpen = () => false,
  isHeld = () => false,
  isBrowserMode = () => false,
  beforeOpen = null,
  afterClose = null,
  onLayout = () => {},
  onChange = () => {},
  zoomOf = () => 1,
} = {}) {
  const doc = topbar.ownerDocument;
  let enabled = readTopBarAutoHide(storage);
  let wrap = null;
  let strip = null;
  let reveal = null;

  const syncBody = (open) => {
    const body = doc?.body;
    if (!body) return;
    if (enabled) body.dataset.ahTopbar = "1";
    else delete body.dataset.ahTopbar;
    const h = topbar.offsetHeight || 38;
    if (enabled && open) {
      body.dataset.ahTopbarOpen = "1";
      body.style.setProperty("--ah-topbar-h", `${h}px`);
    } else {
      delete body.dataset.ahTopbarOpen;
      body.style.removeProperty("--ah-topbar-h");
    }
    try {
      doc.dispatchEvent(new CustomEvent("hmd-topbar-autohide", { detail: { enabled, open: Boolean(enabled && open), height: h } }));
    } catch { /* synthetic doc */ }
  };

  function teardown() {
    reveal?.destroy(); reveal = null;
    strip?.remove(); strip = null;
    topbar.classList.remove("ah-panel");
    if (wrap?.parentElement) {
      wrap.parentElement.insertBefore(topbar, wrap);
      wrap.remove();
    }
    wrap = null;
    syncBody(false);
  }

  function apply() {
    teardown();
    if (!enabled) { onLayout(); return; }
    wrap = doc.createElement("div");
    wrap.className = "topbar-ah ah-cell ah-push";
    wrap.dataset.ah = "top";
    wrap.dataset.noHold = "";
    strip = makeStrip(doc, "top", "Top bar");
    strip.classList.add("topbar-ah-strip");
    const parent = topbar.parentElement;
    if (parent) parent.insertBefore(wrap, topbar);
    wrap.append(strip, topbar);
    topbar.classList.add("ah-panel");
    const hasTopDropdown = () => {
      if (isDropdownOpen()) return true;
      const pm = doc.getElementById("projMenu");
      const lm = doc.getElementById("layoutMenu");
      return Boolean((pm && !pm.hidden) || (lm && !lm.hidden));
    };
    const topbarFocused = () => {
      const f = doc.activeElement;
      return Boolean(f && f !== doc.body && topbar.contains(f));
    };
    reveal = createReveal({
      host: wrap,
      panel: topbar,
      side: "top",
      isBrowserMode,
      edgeHoldMs: BROWSER_EDGE_HOLD_MS,
      beforeOpen,
      afterClose,
      isMenuOpen,
      isDropdownOpen: () => hasTopDropdown() || topbarFocused(),
      isHeld,
      onChange: (on) => { syncBody(on); onChange(on); },
    });
    strip.addEventListener("click", () => reveal?.open());
    syncBody(false);
    onLayout();
  }

  apply();

  return {
    get enabled() { return enabled; },
    get isOpen() { return Boolean(reveal?.isOpen); },
    get host() { return wrap; },
    setEnabled(on) {
      const next = Boolean(on);
      if (next === enabled) return enabled;
      enabled = writeTopBarAutoHide(next, storage);
      apply();
      return enabled;
    },
    toggle() { return this.setEnabled(!enabled); },
    open() { reveal?.open(); },
    close() { reveal?.close(); },
    destroy() { teardown(); },
  };
}
