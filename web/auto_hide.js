// v1.2.34 Auto-hide: tuck a sidebar (or the Quick Launch bar) off the edge, leaving a slim hover strip.
//
// The tucked panel gives its room to the workspace. Hovering the strip slides the panel out as an overlay ABOVE the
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
export const SCRUBBER_SAFE_PAD = Object.freeze({ x: 36, y: 36 });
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

/** On Browser: require pushing to the 8 px edge and holding 0.2 s; on Chat/other views: fast wide divider-line greet. */
export function autoHideTrigger({ browserActive = false, edgeHoldMs = BROWSER_EDGE_HOLD_MS } = {}) {
  return browserActive ? { useDividerZone: false, holdMs: Math.max(0, Number(edgeHoldMs) || 0) } : { useDividerZone: true, holdMs: 0 };
}

/** Stored panel ids (bad JSON / bad ids dropped). */
export function readAutoHide(storage = globalThis.localStorage) {
  try { const a = JSON.parse(storage?.getItem?.(AUTO_HIDE_KEY) || "[]"); return Array.isArray(a) ? [...new Set(a.filter((x) => typeof x === "string" && x && x.length < 120))].slice(0, 40) : []; } catch { return []; }
}

/** Why an open overlay must stay open right now ("" = it may close). Pure, unit-tested. */
export function stayOpenReason({ hovered = false, typing = false, menuOpen = false, dropdownOpen = false, pressed = false, dragging = false } = {}) {
  return hovered ? "hover" : pressed || dragging ? "drag" : typing ? "typing" : menuOpen ? "menu" : dropdownOpen ? "dropdown" : "";
}

/** True when pointer (x, y) is inside a padded rectangle (pure, unit-tested). */
export function inSafeRect({ x, y, rect, padX = SCRUBBER_SAFE_PAD.x, padY = SCRUBBER_SAFE_PAD.y } = {}) {
  if (!rect || !(rect.width > 0) || !(rect.height > 0) || !Number.isFinite(x) || !Number.isFinite(y)) return false;
  return x >= rect.left - padX && x <= rect.right + padX && y >= rect.top - padY && y <= rect.bottom + padY;
}

/** True when pointer (x, y) sits vertically in the #turnScrubber horizontal band (used to add a brief edge-hold on the strip). */
export function inTurnScrubberYBand(doc, y, { padY = SCRUBBER_SAFE_PAD.y } = {}) {
  const rail = doc?.getElementById?.("turnScrubber");
  if (!rail || rail.hidden || !rail.querySelector?.(".ts-mark")) return false;
  const rr = rail.getBoundingClientRect?.();
  if (!rr || !(rr.width > 0) || !(rr.height > 0) || !Number.isFinite(y)) return false;
  return y >= rr.top - padY && y <= rr.bottom + padY;
}

/**
 * True when pointer (x, y) sits inside the horizontal approach corridor or safe-zone around the visible Chat
 * turn-history bubbles (#turnScrubber) or its preview card (.ts-card), or while actively scrubbing #turnScrubber.
 * Covers the horizontal approach band [top - padY .. bottom + padY] on the side where #turnScrubber lives,
 * EXCEPT right on the outer edge strip line itself (<= STRIP_PX + 2 from edge) so pushing all the way to the
 * edge line and holding briefly still opens the sidebar without moving up or down.
 */
export function inTurnScrubberSafeZone(doc, x, y, { padX = SCRUBBER_SAFE_PAD.x, padY = SCRUBBER_SAFE_PAD.y, side = "", hostRect = null } = {}) {
  const rail = doc?.getElementById?.("turnScrubber");
  if (!rail || rail.hidden) return false;
  if (rail.dataset?.scrubbing === "1") return true;
  if (!rail.querySelector?.(".ts-mark")) return false;
  const rr = rail.getBoundingClientRect?.();
  if (!rr || !(rr.width > 0) || !(rr.height > 0) || !Number.isFinite(x) || !Number.isFinite(y)) return false;
  // Match side when supplied so a left-edge scrubber never blocks the opposite right-edge sidebar
  const winW = doc?.defaultView?.innerWidth || 0;
  if (side && winW > 0) {
    const railSide = (rr.left + rr.width / 2) <= winW / 2 ? "left" : "right";
    if (side !== railSide) return false;
  }
  // Pushing all the way onto the thin outer edge strip itself (<= STRIP_PX + 2) is NOT suppressed so hovering the line opens the panel!
  const edgeLimit = STRIP_PX + 2;
  if (side === "left") {
    const leftEdge = hostRect && Number.isFinite(hostRect.left) ? hostRect.left : 0;
    if (x <= leftEdge + edgeLimit) return false;
  } else if (side === "right") {
    const rightEdge = hostRect && Number.isFinite(hostRect.right) ? hostRect.right : winW;
    if (rightEdge > 0 && x >= rightEdge - edgeLimit) return false;
  }
  // Full horizontal approach corridor across the divider trigger band between top and bottom of the dots
  if (y >= rr.top - padY && y <= rr.bottom + padY) {
    if (side === "left" || side === "right") return true;
    if (inSafeRect({ x, y, rect: rr, padX, padY })) return true;
  }
  const card = rail.querySelector?.(".ts-card");
  if (card && !card.hidden && inSafeRect({ x, y, rect: card.getBoundingClientRect?.(), padX: 16, padY: 16 })) return true;
  return false;
}

/** True when pointer (x, y) crosses the original divider line into the hidden panel's footprint (viewport client coords). */
export function inDividerZone({ x, y, rect, side, reach } = {}) {
  if (!rect || !Number.isFinite(x) || !Number.isFinite(y) || !(reach > 0)) return false;
  if (side === "left") return y >= rect.top && y <= rect.bottom && x >= rect.left && x <= rect.left + reach;
  if (side === "right") return y >= rect.top && y <= rect.bottom && x <= rect.right && x >= rect.right - reach;
  if (side === "top") return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.top + reach;
  if (side === "bottom") return x >= rect.left && x <= rect.right && y <= rect.bottom && y >= rect.bottom - reach;
  return false;
}

/**
 * `host` holds the strip and the sliding `panel`. Adds .ah-open while shown.
 * isMenuOpen(): a right-click menu is open (it lives outside the panel). isHeld(host): the pointer is on the native
 * Browser page inside it (this document can't see that). side + getReach(): trigger reveal as soon as the pointer
 * crosses where the panel's original divider sat before hiding (disabled while isBrowserMode() is true, where the
 * pointer must hold on the 8 px edge strip for edgeHoldMs first). beforeOpen / afterClose coordinate native overlays
 * so the sliding panel is always on top from frame 0. Returns { open, close, isOpen, destroy }.
 */
export function createReveal({
  host, panel, side = "", getReach = null, isBrowserMode = () => false, edgeHoldMs = BROWSER_EDGE_HOLD_MS,
  beforeOpen = null, afterClose = null, isMenuOpen = () => false, isDropdownOpen = () => false, isDragging = () => false, isHeld = () => false,
  onChange = () => {}, grace = GRACE_MS, startOpen = false,
}) {
  const doc = host.ownerDocument; const win = doc.defaultView || globalThis;
  let timer = 0; let holdTimer = 0; let closeTimer = 0; let openSeq = 0; let alive = true;
  let pressed = false; let open = false; let menuHere = false; let inZone = false; let edgeOver = false; let prepared = false;
  const releasePrepared = () => { if (!prepared) return; prepared = false; if (afterClose) Promise.resolve(afterClose()).catch(() => {}); };
  const reason = () => {
    const f = doc.activeElement; const menu = isMenuOpen();
    if (!menu) menuHere = false;
    return stayOpenReason({
      hovered: inZone || host.matches(":hover") || isHeld(host), pressed, dragging: doc.body.matches(".dock-dragging, .dock-resizing") || Boolean(isDragging()),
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
  const isScrubberSuppressed = (e) => !open && (side === "left" || side === "right") && inTurnScrubberSafeZone(doc, e?.clientX ?? NaN, e?.clientY ?? NaN, { side, hostRect: host.getBoundingClientRect?.() });
  const enter = (e) => {
    if (isScrubberSuppressed(e)) return;
    edgeOver = true; clearTimeout(timer);
    if (open) return;
    let { holdMs } = autoHideTrigger({ browserActive: isBrowserMode(), edgeHoldMs });
    // On Chat, when hovering the outer edge strip right next to the history dots, hold briefly (0.2s) so grazing it never surprises you while holding opens it cleanly.
    if (!holdMs && (side === "left" || side === "right") && inTurnScrubberYBand(doc, e?.clientY ?? NaN)) {
      holdMs = Math.max(200, Number(edgeHoldMs) || BROWSER_EDGE_HOLD_MS);
    }
    if (holdMs > 0) {
      cancelHold();
      holdTimer = setTimeout(() => { holdTimer = 0; if (alive && edgeOver) commitOpen(false); }, holdMs);
    } else commitOpen(false);
  };
  const leave = (e) => {
    // On Windows 11 frameless windows, nudging up into the top resize edge (y <= 10) fires pointerleave;
    // keep an active top-edge hold timer alive until the pointer actually moves away downward (y > 16).
    if (!open && side === "top" && holdTimer && e && Number.isFinite(e.clientY) && e.clientY <= 10 && host.getBoundingClientRect().top <= 8) return;
    edgeOver = false; inZone = false; cancelHold(); openSeq++; if (open) arm();
  };
  const down = () => { pressed = true; };
  const up = () => { if (!pressed) return; pressed = false; if (open) arm(); };
  const menu = () => { menuHere = true; if (open) arm(); };
  const move = (e) => {
    if (!side) return;
    if (doc.body.matches(".dock-dragging, .dock-resizing")) return;
    const modal = doc.getElementById("modalBack"); if (modal && !modal.hidden) return;
    if (isScrubberSuppressed(e)) { if (inZone) { inZone = false; } return; }
    const { useDividerZone, holdMs } = autoHideTrigger({ browserActive: isBrowserMode(), edgeHoldMs });
    // Inside the history-dots Y-band on Chat, pushing all the way onto the outer edge strip (<= STRIP_PX + 2) uses a brief hold rather than instant wide-zone open
    if (useDividerZone && (side === "left" || side === "right") && inTurnScrubberYBand(doc, e.clientY)) {
      const hr = host.getBoundingClientRect();
      const onEdge = side === "left" ? e.clientX <= hr.left + STRIP_PX + 2 : e.clientX >= hr.right - STRIP_PX - 2;
      if (onEdge) {
        edgeOver = true;
        if (!open && !holdTimer) {
          const wait = Math.max(200, Number(edgeHoldMs) || BROWSER_EDGE_HOLD_MS);
          holdTimer = setTimeout(() => { holdTimer = 0; if (alive && edgeOver) commitOpen(false); }, wait);
        }
      } else if (edgeOver) {
        edgeOver = false; cancelHold();
      }
      return;
    }
    if (!useDividerZone) {
      if (inZone) { inZone = false; if (open) arm(); }
      if (side === "top") {
        const rect = host.getBoundingClientRect();
        const atWindowTop = rect.top <= 8;
        const minY = atWindowTop ? 0 : rect.top;
        const maxY = atWindowTop ? 10 : rect.bottom + 2;
        const atTopEdge = e.clientX >= rect.left && e.clientX <= rect.right && e.clientY >= minY && e.clientY <= maxY;
        if (atTopEdge) {
          edgeOver = true;
          clearTimeout(timer);
          if (!open && !holdTimer) {
            if (holdMs > 0) holdTimer = setTimeout(() => { holdTimer = 0; if (alive && edgeOver) commitOpen(false); }, holdMs);
            else commitOpen(false);
          }
        } else if (e.clientY > maxY + 6 || e.clientY < minY - 2) {
          if (edgeOver || holdTimer) {
            edgeOver = false;
            cancelHold();
            if (open) arm();
          }
        }
      }
      return;
    }
    if (!getReach) return;
    const hit = inDividerZone({ x: e.clientX, y: e.clientY, rect: host.getBoundingClientRect(), side, reach: getReach() });
    if (hit) { inZone = true; commitOpen(false); clearTimeout(timer); }
    else if (inZone) { inZone = false; if (open) arm(); }
  };
  const blur = () => { edgeOver = false; inZone = false; cancelHold(); up(); if (open) arm(); };
  host.addEventListener("pointerenter", enter); host.addEventListener("pointerleave", leave);
  host.addEventListener("pointerdown", down); host.addEventListener("contextmenu", menu);
  win.addEventListener("pointerup", up, true); win.addEventListener("pointercancel", up, true); win.addEventListener("blur", blur);
  if ((getReach || side === "top") && side) win.addEventListener("pointermove", move, { passive: true });
  if (startOpen) { open = true; host.classList.add("ah-open"); arm(); }
  return {
    open: () => { cancelHold(); commitOpen(true); }, close: () => { edgeOver = false; inZone = false; set(false); }, get isOpen() { return open; }, reason,
    destroy() {
      alive = false; openSeq++; clearTimeout(timer); cancelHold(); clearTimeout(closeTimer);
      const wasOpen = open;
      open = false; edgeOver = false; inZone = false; host.classList.remove("ah-open");
      if (wasOpen) onChange(false);
      releasePrepared();
      host.removeEventListener("pointerenter", enter); host.removeEventListener("pointerleave", leave);
      host.removeEventListener("pointerdown", down); host.removeEventListener("contextmenu", menu);
      win.removeEventListener("pointerup", up, true); win.removeEventListener("pointercancel", up, true); win.removeEventListener("blur", blur);
      if ((getReach || side === "top") && side) win.removeEventListener("pointermove", move);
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

export function createAutoHide(root, { storage = globalThis.localStorage, isMenuOpen, isHeld, isBrowserMode = () => false, beforeOpen = null, afterClose = null, titleOf = (id) => id, isLocked = () => false, onLayout = () => {}, syncFlex = null, keep = ["chat"] } = {}) {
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
        host: cell, panel, side, getReach: () => unit.sizePx * z(cell), isBrowserMode, beforeOpen, afterClose, isMenuOpen, isHeld, startOpen: wasOpen === id,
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
    reveal(panelId) { const c = edgeCell(panelId)?.cell; units.find((u) => u.cell === c)?.reveal.open(); },
    get units() { return units.map((u) => ({ id: u.id, side: u.side, open: u.reveal.isOpen, reason: u.reveal.reason() })); },
  };
}

/**
 * v1.3.0 Wave 6: Independent Auto-Hide controller for HMD's main `.topbar`.
 * Collapses `.topbar` to 0 px height with a thin top-edge trigger strip:
 * - On Chat / other regular views: glides down immediately when pointer enters top zone.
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
      getReach: () => (topbar.offsetHeight || 38) * (zoomOf() || 1),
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
