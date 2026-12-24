// FlexLayout docking engine (zero dependencies): renders the active layout tree (web/flex_tree.js) as nested
// row / col splits with draggable splitters and tab stacks. Any panel's tab is a drag handle: drag it over a pane to
// get a 5-zone drop overlay (Left / Right / Top / Bottom split, or Swap in the center — Shift held = Stack as Tab; the
// outer dock edge wraps the whole layout). Panel DOM elements are MOVED between panes (never re-created), so chat
// scroll, terminal output, canvases and listeners survive every drag, drop and profile switch.
//
// v1.2.3 (layout v2): push-through splitters with never-pull, per-pane minimums, live drag-to-dock at
// 24 px (edge first; dragging back re-opens in the same drag), 64 / 40 px icon rails, snap (Alt skips), 6 px line
// catching, whole pixels, Esc cancels; edge tabs (10 x 56) where docked panes went, 26 px collapsed strips,
// Ctrl+middle-click docks a pane (closes the Browser), press-and-hold body moves (web/hold_move.js), tab reordering with a 3 px marker, a
// 20-step undo history with an 8 s Undo chip, and chat-thread panes ("chat:<threadId>").
//
// Owns: drawing the layout as panes and splitters, every drag on them, docked edge tabs, undo, and the gesture actions.
// Does NOT own: the layout rules and sizes (flex_tree.js, pure), saving a layout (app.js), what a panel shows.
// Data flow: press -> hit test -> layout op -> applyLayoutOp in flex_tree.js -> commit saves it -> render moves the panels.
// Partners: flex_tree.js (model), app.js (store of layouts), hold_move.js (press and hold), browser_panel.js (its own bars).
// Rules: MNU-05, MNU-06, MNU-09, GPU-10 (no layout reads while moving), SET-03 (each screen shape keeps its own layout).
import {
  PANEL_IDS, PANEL_TITLES, STAGE_PANELS, ZONE_LABELS, ROOT_TARGET, COMMANDS_PANEL, activeTree, applyLayoutOp, visiblePanels, hasPanel, findTabs, attachesCommands, isMergedStage, isPanelClosed, isSidebarModule,
  isPanelId, isChatPane, panelTitle, isOpenNode, GESTURE_CLOSABLE_PANELS, isSidebarPanel, canRail, isRigidNode, railPx, closedNodes, listPanels, profileOptions, minAlong, scaleMins, planDividerDrag, catchLine,
  snapLine, doubleClickStep, outerSide, pushUndo, popUndo, profileSnapshot, restoreProfileSnapshot, COLLAPSED_PX, COMMANDS_BOX_PX, EDGE_DROP_PX, EDGE_STRIP_PX, EDGE_TAB, UNDO_CHIP_MS, MAX_CHAT_PANES, DEFAULT_PROFILE_OPTS, nudgeSizes,
} from "./flex_tree.js";
import { canBodyDrag, onScrollbar, clearResizeCursor, cssZoom } from "./hold_move.js";
import { chevronSvg } from "./browser_bar_layout.js";
import { esc } from "./shared_utils.js";

// ==== Gesture defaults and pane shapes — pure helpers ====
const div = (cls) => { const d = document.createElement("div"); if (cls) d.className = cls; return d; };
const DRAG_START_PX = 6;
const ROOT_EDGE_PX = EDGE_DROP_PX; // v1.2.3: 22 px outer-edge drop zone (was 16)
const PANE_EDGE_FRAC = 0.28;
const MIN_PANE_PX = { row: 150, col: 60 }; // fallback minimums (per-panel minimums come from flex_tree DEFAULT_MIN_SIZES / profile options)
const CLICK_SLOP_PX = 3;
/** v2.3 MNU-09: presses on these inside a [data-drag-space] strip stay ordinary clicks / edits (never a panel drag). */
const DRAG_SPACE_SKIP = "button, input, textarea, select, a[href], label, [contenteditable], [role='button'], [data-no-drag], .dock-acts";
const TAB_STRIP_SLOP = { above: 10, below: 14 };
/** Gestures a future Keybinds page can re-map: gesture -> action name (see DOCK_ACTIONS). */
export const DEFAULT_BINDINGS = Object.freeze({ "divider.dblclick": "stepDown", "pane.ctrlMiddle": "dockClosed", "layout.undo": "undo" });
export const DOCK_ACTIONS = Object.freeze({
  stepDown: "Step the outer pane down (icons → slim → docked)",
  equalize: "Split the two neighbours evenly",
  dockClosed: "Dock the pane closed (edge tab)",
  closePane: "Close the pane (same as its × button)",
  undo: "Undo the last layout change",
  none: "Do nothing",
});
// v1.2 responsive pane attributes (see paneShape): labels collapse to icon-only below NARROW_PX, extra-compact below
// TIGHT_PX, and wide + short panes (top / bottom edge docks) switch column-style panels to a horizontal strip.
export const NARROW_PX = 360;
export const TIGHT_PX = 250;
export const HORIZONTAL = Object.freeze({ minWidth: 340, maxHeight: 210, minRatio: 1.75 });
/** Pure: the data attributes for a pane of `width` x `height` CSS px. */
export function paneShape(width, height, { narrow = NARROW_PX, tight = TIGHT_PX } = {}) {
  const w = Number(width) || 0;
  const h = Number(height) || 0;
  return {
    narrow: w > 0 && w < narrow,
    tight: w > 0 && w < tight,
    horizontal: w >= HORIZONTAL.minWidth && h > 0 && h <= HORIZONTAL.maxHeight && w / Math.max(1, h) >= HORIZONTAL.minRatio,
  };
}
/** Write paneShape() onto an element as data-narrow="1" / data-tight="1" / data-orient="horizontal|vertical" (only on change). */
export function applyPaneShape(el, width, height, opts) {
  const s = paneShape(width, height, opts);
  const set = (k, v) => { if (v == null) { if (k in el.dataset) delete el.dataset[k]; } else if (el.dataset[k] !== v) el.dataset[k] = v; };
  set("narrow", s.narrow ? "1" : null);
  set("tight", s.tight ? "1" : null);
  set("orient", s.horizontal ? "horizontal" : "vertical");
  return s;
}
/** Thresholds for the window-wide top bar (it is never as narrow as a pane). */
export const TOPBAR_SHAPE = Object.freeze({ narrow: 1020, tight: 760 });
const shapeObserver = typeof ResizeObserver === "function"
  ? new ResizeObserver((entries) => {
    for (const e of entries) {
      const el = e.target;
      const box = e.contentBoxSize?.[0];
      const w = box ? box.inlineSize : e.contentRect.width;
      const h = box ? box.blockSize : e.contentRect.height;
      applyPaneShape(el, w, h, el.classList.contains("topbar") ? TOPBAR_SHAPE : undefined);
    }
  })
  : null;
/** Keep `el`'s responsive data attributes in sync with its size (used for the top bar; panes are observed on render). */
export function observeShape(el) { if (el && shapeObserver) { shapeObserver.observe(el); const r = el.getBoundingClientRect(); applyPaneShape(el, r.width, r.height, el.classList.contains("topbar") ? TOPBAR_SHAPE : undefined); } }
export const SCROLLERS = ".chat-scroll, .term-out, .diff-view, .file-list, .stream, .models, .bees, #threadList";
const reducedMotion = () => {
  try { return matchMedia("(prefers-reduced-motion: reduce)").matches; } catch { return false; }
};

// ==== Edge tab and gesture maths — pure helpers ====
/**
 * Pure: merge edge tabs that sit on the same kind of edge within `gap` px of each other (mergeEdgeTabs).
 * items: [{ dir: "row" | "col", pos, cross, entries: [...] }] -> merged list (entries concatenated, first item's place).
 */
export function mergeEdgeTabs(items, gap = EDGE_TAB.merge) {
  const out = [];
  for (const it of [...items].sort((a, b) => (a.dir === b.dir ? a.pos - b.pos || a.cross - b.cross : a.dir < b.dir ? -1 : 1))) {
    const near = out.find((o) => o.dir === it.dir && Math.abs(o.pos - it.pos) < gap && Math.abs(o.cross - it.cross) < gap);
    if (near) near.entries.push(...it.entries); else out.push({ ...it, entries: [...it.entries] });
  }
  return out;
}
/** Pure: start offset (px, along the split axis) of an edge tab `size` px thick whose docked run sits at `pos`:
 *  a leading run (left / top) starts AT the box edge, a trailing run (right / bottom) ends at it, a middle run is
 *  centred in the line's reserved gutter. */
export function edgeTabOffset(side, pos, size) {
  if (side === "left" || side === "top") return pos;
  if (side === "right" || side === "bottom") return pos - size;
  return pos - size / 2;
}
/** v1.3.25 pure: the part of a cell the user SEES along the split axis. A tucked auto-hide column (`ah` = its window
 *  side) shows only its thin strip (its own rect) or, while open, an overlay `size` px wide growing in from that side. */
export function visibleSpan({ start, end, ah = "", open = false, size = 0 }) {
  if (!ah || !open || !(size > 0)) return { start, end, tucked: Boolean(ah) };
  if (ah === "right" || ah === "bottom") return { start: end - size, end, tucked: true };
  return { start, end: start + size, tucked: true };
}
/** v1.3.25 pure: where a docked run's edge tab anchors along the split axis (`prev` / `next` = visibleSpan of the open
 *  cells around it, null at the box ends). A run beside a tucked auto-hide column hugs that column's VISIBLE edge (its
 *  strip, or its open overlay), so the tab follows the sidebar and is never covered by it; otherwise the v1.3.24 rules.
 *  `arrow` keeps the chevron pointing the way it always did; `gutter` = the line between is a real draggable gutter. */
export function edgeRunAnchor({ row = true, prev = null, next = null, boxStart = 0, boxEnd = 0 }) {
  const [a, b, mid] = row ? ["left", "right", "mid-v"] : ["top", "bottom", "mid-h"];
  if (prev && next) {
    if (next.tucked && !prev.tucked) return { pos: next.start, side: b, arrow: mid, gutter: false };
    if (prev.tucked && !next.tucked) return { pos: prev.end, side: a, arrow: mid, gutter: false };
    return { pos: (prev.end + next.start) / 2, side: mid, arrow: mid, gutter: !prev.tucked && !next.tucked };
  }
  if (prev) return { pos: boxEnd, side: b, arrow: b, gutter: false };
  return { pos: boxStart, side: a, arrow: a, gutter: false };
}
/** visibleSpan of a dock cell, `o` = the root's client left (row) / top (col)'s client rect (reads the auto-hide state auto_hide.js writes). */
function seenSpan(cell, row, o) {
  const r = cell.getBoundingClientRect();
  const ah = cell.classList.contains("ah-cell") ? cell.dataset.ah || "" : "";
  const zoom = (r.width && cell.offsetWidth ? r.width / cell.offsetWidth : 1) || 1;
  const size = (parseFloat(cell.style.getPropertyValue("--ah-size")) || 0) * zoom;
  return visibleSpan({ start: (row ? r.left : r.top) - o, end: (row ? r.right : r.bottom) - o, ah, open: cell.classList.contains("ah-open"), size });
}
/** Pure: the tooltip of an edge tab: "Show X (then Y, Z)". */
export const edgeTabLabel = (names) => `Show ${names[0]}${names.length > 1 ? ` (then ${names.slice(1).join(", ")})` : ""}`;
/** Pure: insertion slot among tab midpoints (`mids` in strip order) for pointer coordinate `x`. */
export const insertSlot = (mids, x) => {
  let k = 0;
  while (k < mids.length && x > mids[k]) k++;
  return k;
};

/**
 * createDock(root, {
 *   store,                         // element holding every [data-panel] element while it is not shown
 *   getLayout(),                   // current layout settings object
 *   commit(layout, { render }),    // persist a changed layout (render: false for live splitter resizes)
 *   fixedTree,                     // pop-out windows: render this tree, no editing
 *   onVisibility(panelId, shown), onPopout(panelId), onRedock(panelId), notify(text),
 *   inlineSlot,                    // v1.2.1: { host, wrap, slot } — the Commands strip attaches inside `slot` (in the
 *                                  //   `host` panel, above the composer) when its stack sits right above the Chat stack
 *   headExtras,                    // v1.2.1: { panelId: element } shown in that panel's slimline header (main window)
 *   createPanel(id),               // v1.2.3: element for a dynamic chat-thread pane "chat:<threadId>"
 *   titleOf(id),                   // v1.2.3: title of a dynamic pane
 *   onBarReorder(bar, id, slot),   // v1.2.3: a panel dropped inside a [data-reorder-bar] strip (top-bar tabs)
 *   bindings,                      // v1.2.3: gesture -> action overrides (DEFAULT_BINDINGS)
 * })
 */
/** v1.3.24: per-panel override of the middle-click DOCK action. Ctrl+middle-click CLOSES the Browser (never docks it into
 *  an edge tab); every other pane still docks. A user who re-binds the gesture to another action keeps that action. */
export const MIDDLE_DOCK_OVERRIDES = Object.freeze(Object.fromEntries(GESTURE_CLOSABLE_PANELS.map((p) => [p, "closePane"])));
/** Pure: the dock action a middle-click `combo` on a pane showing `panelId` runs. `gestures` = Settings › Keybinds map
 *  (null = defaults), `binds` = DEFAULT_BINDINGS-style map. Single source of truth for the main UI pointer path AND
 *  the live Browser page relay (native_browser.rs `hmd_pane_middle` -> app.js onPaneMiddleClick). */
export function paneMiddleAction(panelId, combo, { gestures = null, binds = DEFAULT_BINDINGS } = {}) {
  const ctrl = /(^|\+)(Ctrl|Meta)\+/.test(String(combo || ""));
  const name = gestures ? gestures.pane?.[combo] || null : (ctrl ? binds["pane.ctrlMiddle"] || null : null);
  return name === "dockClosed" && MIDDLE_DOCK_OVERRIDES[panelId] ? MIDDLE_DOCK_OVERRIDES[panelId] : name;
}
/** Pure: thickness (px) of an edge tab holding `count` docked panes; the line next to a docked run reserves exactly
 *  this much room, so the tab sits flush in its own gutter and never covers pane content. */
export const edgeTabThick = (count) => (count >= 3 ? 16 : count === 2 ? 14 : 11);
/** "Ctrl+Shift+MiddleClick" style combo of a mouse event (same grammar as web/keybinds.js). */
export const gestureCombo = (e, gesture) => [e.ctrlKey && "Ctrl", e.altKey && "Alt", e.shiftKey && "Shift", e.metaKey && "Meta", gesture].filter(Boolean).join("+");
// ==== The dock — panels, titles and the active tree ====
export function createDock(root, { store, getLayout, commit, fixedTree = null, onVisibility, onPopout, onRedock, notify, inlineSlot = null, headExtras = {}, createPanel = null, titleOf = null, onBarReorder = null, bindings = {}, onRender = null } = {}) {
  const els = new Map();
  for (const el of store.querySelectorAll("[data-panel]")) els.set(el.dataset.panel, el);
  const titles = { ...PANEL_TITLES };
  const popped = new Set();
  let visible = new Set();
  let tree = null;
  let opts = { ...DEFAULT_PROFILE_OPTS };
  const scrollMemo = new Map();
  let observedPanes = [];
  let attached = false; // Commands strip currently attached above the chat composer
  let lastDragEnd = 0;
  let undoStack = [];
  let resizing = null; // active divider drag ({ cancel }); declared up here because render() ends it
  const binds = { ...DEFAULT_BINDINGS, ...(bindings || {}) };
  // v1.2.3 Wave 2: full gesture maps from Settings › Keybinds ({ divider: { "DblClick": "stepDown" }, pane: { "Ctrl+MiddleClick": "dockClosed" } });
  // null = the DEFAULT_BINDINGS behaviour above.
  let gestures = null;
  // head extras go back to exactly where they came from whenever the dock re-renders
  const extraHomes = new Map(Object.entries(headExtras || {}).filter(([, el]) => el).map(([id, el]) => [id, { el, parent: el.parentElement, next: el.nextSibling }]));

  const locked = () => Boolean(fixedTree) || Boolean(getLayout()?.locked);
  /** The element of a panel; dynamic chat-thread panes are created on first use. */
  function elFor(id) {
    if (!els.has(id) && isChatPane(id) && createPanel) {
      const el = createPanel(id);
      if (el) {
        el.dataset.panel = id;
        store.appendChild(el);
        els.set(id, el);
      }
    }
    return els.get(id) || null;
  }
  const kindOf = (id) => (elFor(id)?.classList.contains("fill") ? "fill" : "scroll");
  const titleFor = (id) => titles[id] || titleOf?.(id) || panelTitle(id);

  // ==== Build — panels wait in the store, then move into fresh panes ====
  // Panels are parked before the old panes go. They are moved, never made again, so terminals and pages keep running.
  function park() {
    for (const { el, parent, next } of extraHomes.values())
      if (el.parentElement !== parent) parent.insertBefore(el, next && next.parentElement === parent ? next : null);
    for (const [id, el] of els) {
      if (el.parentElement === store) continue;
      const body = el.parentElement;
      const memo = { body: body?.scrollTop || 0, inner: [...el.querySelectorAll(SCROLLERS)].map((x) => x.scrollTop) };
      scrollMemo.set(id, memo);
      store.appendChild(el);
    }
  }
  function restoreScroll(id, body) {
    const memo = scrollMemo.get(id);
    if (!memo) return;
    body.scrollTop = memo.body;
    [...els.get(id).querySelectorAll(SCROLLERS)].forEach((x, i) => {
      if (memo.inner[i] != null) x.scrollTop = memo.inner[i];
    });
  }

  function buildPane(node, { withCommands = false, path = [], parentDir = null } = {}) {
    const pane = div("dock-pane");
    pane.dataset.active = node.active;
    pane.dataset.path = JSON.stringify(path);
    if (!fixedTree && isMergedStage(node)) pane.dataset.stage = "merged"; // switched from the top-bar tabs: no inner tab bar
    else if (!fixedTree && node.panels.length === 1 && STAGE_PANELS.includes(node.active))
      pane.dataset.stage = "solo"; // permanent rule: stage panels never show a redundant .dock-head tab strip; drag their own top bar to move/redock
    else if (!fixedTree && node.panels.length === 1 && isSidebarModule(node.active)) pane.dataset.module = "1"; // v1.3.12 Concept 2: self-contained tab-free right-sidebar docked module (Left Sidebar "threads" untouched)
    if (withCommands) pane.dataset.attached = COMMANDS_PANEL;
    if (node.rail && parentDir === "row") pane.dataset.rail = node.rail;
    const box = !fixedTree && !withCommands && parentDir === "col" && isRigidNode(node);
    if (box) pane.classList.add("dock-box");
    pane.dataset.tone = elFor(node.active)?.dataset.tone || "main";
    pane.dataset.kind = kindOf(node.active);
    const head = div("dock-head");
    if (node.panels.length === 1) head.dataset.single = ""; // v1.2.7: borderless slim label; 2+ stacked = slim inline tabs
    const strip = div("dock-tabs");
    for (const p of node.panels) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `dock-tab${p === node.active ? " on" : ""}`;
      b.dataset.panel = p;
      b.title = `${titleFor(p)} — drag to dock anywhere`;
      b.innerHTML = `<span class="grip" aria-hidden="true"></span><span class="t">${esc(titleFor(p))}</span>${fixedTree || p === "chat" ? "" : `<span class="x" data-close="${esc(p)}" title="${isSidebarPanel(p) ? `Dock ${esc(titleFor(p))} shut (sidebars never close)` : `Close ${esc(titleFor(p))} (re-open from the Layout menu)`}">×</span>`}`; // v1.3.24: Chat has no ×; a sidebar × docks it
      strip.appendChild(b);
    }
    // v2.3 MNU-09: fixed-height boxes have no ⋮⋮ grip; their label tab, empty head space and empty body space drag them
    if (box) head.dataset.dragSpace = node.active;
    head.appendChild(strip);
    if (!fixedTree) {
      const acts = div("dock-acts");
      acts.innerHTML = isChatPane(node.active) ? "" : `<button type="button" class="dock-act" data-popout="${esc(node.active)}" data-tip="Pop out ${esc(titleFor(node.active))} into its own window (multi-monitor)" aria-label="Pop out">↗</button>`;
      const extra = extraHomes.get(node.active);
      if (extra && !popped.has(node.active)) { acts.prepend(extra.el); head.classList.add("has-extras"); }
      head.appendChild(acts);
    }
    const body = div(`dock-body ${kindOf(node.active)}`);
    if (popped.has(node.active) && !fixedTree) {
      body.innerHTML = `<button type="button" class="dock-popped" data-redock="${esc(node.active)}"><span class="pi">↗</span><b>${esc(titleFor(node.active))}</b><span>Popped out — Click to re-dock</span></button>`;
    } else {
      const el = elFor(node.active);
      if (el) body.appendChild(el);
    }
    pane.append(head, body);
    pane.dataset.orient = "vertical";
    return { pane, body, id: node.active };
  }
  /** A collapsed stack: one 26 px strip with its title; a click expands it back to its saved size. */
  function buildStrip(node, path, parentDir) {
    const pane = div("dock-pane dock-strip");
    pane.dataset.active = node.active;
    pane.dataset.path = JSON.stringify(path);
    pane.dataset.collapsed = "1";
    pane.dataset.axis = parentDir === "row" ? "v" : "h";
    const names = node.panels.map(titleFor).join(" · ");
    pane.innerHTML = `<button type="button" class="dock-strip-btn" data-expand="${esc(node.active)}" title="Expand ${esc(names)}" aria-label="Expand ${esc(names)}"><span class="t">${esc(names)}</span></button>`;
    return pane;
  }

  function build(node, path, restore, o = {}) {
    if (node.type === "tabs") {
      if (node.collapsed && path.length && !fixedTree) return buildStrip(node, path, o.parentDir);
      const r = buildPane(node, { ...o, path });
      restore.push(r);
      return r.pane;
    }
    // only open children are drawn; docked ones get an edge tab (drawEdges)
    const vis = node.children.map((c, i) => ({ c, i })).filter(({ c }) => isOpenNode(c));
    if (!vis.length) return div("dock-empty");
    // Group the children into cells: an attached Commands stack shares one cell with the Chat stack below it.
    const groups = [];
    for (let k = 0; k < vis.length; k++) {
      const { c, i } = vis[k];
      if (inlineSlot && vis[k + 1]?.i === i + 1 && attachesCommands(node, i)) { groups.push({ idx: [i, i + 1], child: node.children[i + 1], path: [...path, i + 1], withCommands: true }); k++; }
      else groups.push({ idx: [i], child: c, path: [...path, i] });
    }
    if (groups.length === 1 && vis.length === node.children.length) { // e.g. the default stage column: Commands (attached) + Chat stack -> just the Chat pane
      const g = groups[0];
      if (g.withCommands) attached = true;
      return build(g.child, g.path, restore, { withCommands: g.withCommands, parentDir: o.parentDir });
    }
    const box = div(`dock-split ${node.type}`);
    box.dataset.path = JSON.stringify(path);
    let flexible = 0;
    const cells = [];
    groups.forEach((g, k) => {
      if (k) {
        const sp = div("dock-splitter"); sp.dataset.index = String(k); sp.setAttribute("role", "separator"); sp.setAttribute("aria-orientation", node.type === "row" ? "vertical" : "horizontal");
        // v1.3.24: a docked-shut run between the two cells -> this line becomes the edge tab's own gutter
        const docked = dockedBetween(node, groups[k - 1].idx[groups[k - 1].idx.length - 1], g.idx[0]);
        if (docked) { sp.dataset.edgeTab = String(docked); sp.style.setProperty("--edge-tab-w", `${edgeTabThick(docked)}px`); }
        box.appendChild(sp);
      }
      const cell = div("dock-cell");
      cell.dataset.idx = JSON.stringify(g.idx);
      const ch = g.child;
      if (ch.type === "tabs" && ch.collapsed && !fixedTree) {
        cell.style.flex = `0 0 ${COLLAPSED_PX}px`;
        cell.dataset.fixed = "collapsed";
      } else if (node.type === "row" && ch.type === "tabs" && ch.rail && canRail(ch)) {
        cell.style.flex = `0 0 ${railPx(ch.rail)}px`;
        cell.dataset.fixed = "rail";
      } else if (node.type === "col" && !g.withCommands && isRigidNode(ch) && !fixedTree) {
        cell.style.flex = `0 0 ${ch.px || COMMANDS_BOX_PX}px`;
        cell.dataset.fixed = "rigid";
      } else if (ch.px) {
        cell.style.flex = `0 1 ${ch.px}px`;
        cell.dataset.px = String(ch.px);
      } else {
        cell.style.flex = `${g.idx.reduce((a, j) => a + node.sizes[j], 0)} 1 0px`;
        flexible++;
      }
      if (g.withCommands) attached = true;
      cell.appendChild(build(ch, g.path, restore, { withCommands: g.withCommands, parentDir: node.type }));
      box.appendChild(cell);
      cells.push(cell);
    });
    if (!fixedTree) { // v1.3.24: docked runs before the first / after the last cell get a gutter on that outer side
      const lead = dockedBetween(node, -1, groups[0].idx[0]);
      const tail = dockedBetween(node, groups[groups.length - 1].idx.slice(-1)[0], node.children.length);
      if (lead) { box.dataset.edgeStart = String(lead); box.style.setProperty("--edge-start-w", `${edgeTabThick(lead)}px`); }
      if (tail) { box.dataset.edgeEnd = String(tail); box.style.setProperty("--edge-end-w", `${edgeTabThick(tail)}px`); }
    }
    if (!flexible) { // something must take the room that is left: the largest fixed-px member, else the last cell
      const pick = cells.filter((c) => c.dataset.px).sort((a, b) => Number(b.dataset.px) - Number(a.dataset.px))[0] || cells.filter((c) => c.dataset.fixed !== "collapsed").pop();
      if (pick) pick.style.flexGrow = "1";
    }
    [...box.children].forEach((sp, j, all) => { // lines that cannot move in either direction are not draggable
      if (!sp.classList.contains("dock-splitter")) return;
      const immovable = (el) => el?.classList?.contains("dock-cell") && (el.dataset.fixed === "collapsed" || el.dataset.fixed === "rigid");
      const flexBefore = all.slice(0, j).some((el) => el.classList.contains("dock-cell") && !immovable(el));
      const flexAfter = all.slice(j + 1).some((el) => el.classList.contains("dock-cell") && !immovable(el));
      if ((immovable(all[j - 1]) && immovable(all[j + 1])) || !flexBefore || !flexAfter) sp.dataset.fixed = "1";
    });
    return box;
  }
  /** v1.3.24: how many docked-shut (not open) children lie strictly between child indexes `a` and `b` (0 in a pop-out). */
  function dockedBetween(node, a, b) {
    if (fixedTree) return 0;
    let n = 0;
    for (let i = a + 1; i < b; i++) if (!isOpenNode(node.children[i])) n++;
    return n;
  }
  /** Tree sizes of a split from its rendered cells (a merged cell's grow is shared by its children pro rata). */
  function cellSizes(box, grows) {
    const node = nodeAtPath(JSON.parse(box.dataset.path));
    const cells = [...box.children].filter((c) => c.classList.contains("dock-cell"));
    const sizes = node ? [...node.sizes] : cells.map(() => 1);
    cells.forEach((c, k) => {
      if (grows[k] == null) return;
      const idx = JSON.parse(c.dataset.idx || "[]");
      const old = idx.reduce((a, j) => a + (sizes[j] || 0), 0) || 1;
      for (const j of idx) sizes[j] = ((sizes[j] || old / idx.length) * grows[k]) / old;
    });
    return sizes;
  }
  function nodeAtPath(p) {
    let n = tree;
    for (const i of p) {
      if (!n || n.type === "tabs") return null;
      n = n.children[i];
    }
    return n || null;
  }
  /** Attach / detach the Commands strip in the chat composer's inline slot. */
  function placeInline() {
    if (!inlineSlot) return;
    const { wrap, slot } = inlineSlot;
    const on = attached && !fixedTree;
    wrap.hidden = !on;
    wrap.classList.toggle("popped", on && popped.has(COMMANDS_PANEL));
    if (on && !popped.has(COMMANDS_PANEL)) slot.appendChild(els.get(COMMANDS_PANEL));
  }
  /** Per-profile look: gap / padding / radius / title bar / top bar (0 = theme default). */
  function applyOpts() {
    const set = (k, v) => { if (v) root.style.setProperty(k, `${v}px`); else root.style.removeProperty(k); };
    set("--dock-gap", opts.gap); set("--dock-pad", opts.padding); set("--dock-radius", opts.radius); set("--head-h", opts.titleBarH);
    root.toggleAttribute("data-gap", opts.gap > 0);
    root.toggleAttribute("data-radius", opts.radius > 0);
    if (!fixedTree) {
      if (opts.topBarH) document.body.style.setProperty("--topbar-h", `${opts.topBarH}px`);
      else document.body.style.removeProperty("--topbar-h");
    }
  }

  // ==== Temporary sizes — Annotate focus, never saved into the layout ====
  // ------------------------------------------------------------------ v1.2.18 temporary root sizes (Annotate focus)
  // Live-DOM-only widths for the root row's columns: { profile, widths: [px | null per root child] } (null = takes the
  // room left). Never committed, so the saved layout on disk stays intact; dropped on a profile switch or once the user
  // drags a root-level line (their drag then commits normally from what they see).
  let temp = null;
  const rootBox = () => {
    const b = root.firstElementChild;
    return b?.classList?.contains("dock-split") && b.dataset.path === "[]" ? b : null;
  };
  const rootCells = (box) => (box ? [...box.children].filter((c) => c.classList.contains("dock-cell")) : []);
  function applyTemp() {
    if (!temp) return false;
    if (fixedTree || (getLayout()?.active ?? null) !== temp.profile || tree?.type !== "row") { temp = null; return false; }
    const cells = rootCells(rootBox());
    for (const cell of cells) {
      const idx = JSON.parse(cell.dataset.idx || "[]");
      const w = idx.length === 1 ? temp.widths[idx[0]] : null;
      if (!cell.dataset.temp) {
        cell.dataset.flex0 = cell.style.flex;
        cell.dataset.temp = "1";
      }
      cell.style.flex = Number.isFinite(w) && w > 0 ? `0 0 ${Math.round(w)}px` : "1 1 0px";
    }
    return cells.length > 0;
  }
  function forgetTemp({ restore = true } = {}) {
    const had = Boolean(temp);
    temp = null;
    for (const cell of rootCells(rootBox())) {
      if (!cell.dataset.temp) continue;
      if (restore) cell.style.flex = cell.dataset.flex0 || "";
      delete cell.dataset.temp;
      delete cell.dataset.flex0;
    }
    return had;
  }

  // ==== Render — tree to panes, then scroll, edge tabs and visibility ====
  function render() {
    // v1.2.3: a re-render mid divider-drag (SSE layout push, profile switch...) ends the drag cleanly first, so no
    // stale pointer listeners, body resize classes or Escape handler outlive the splitter they belonged to.
    if (resizing) {
      try { resizing.cancel(); } catch { /* already gone */ }
      resizing = null;
    }
    tree = fixedTree || activeTree(getLayout());
    opts = fixedTree ? { ...DEFAULT_PROFILE_OPTS } : profileOptions(getLayout());
    root.classList.toggle("locked", locked());
    root.classList.toggle("fixed", Boolean(fixedTree));
    applyOpts();
    park();
    root.textContent = "";
    const restore = [];
    attached = false;
    root.appendChild(build(tree, [], restore));
    applyTemp(); // v1.2.18: an Annotate focus layout survives re-renders (never written into the layout itself)
    root.appendChild(edgeLayer);
    placeInline();
    if (shapeObserver) { // responsive icon-only collapse + horizontal edge-dock mode for every pane
      for (const p of observedPanes) shapeObserver.unobserve(p);
      observedPanes = restore.map((r) => r.pane);
      for (const p of observedPanes) shapeObserver.observe(p);
    }
    for (const r of restore) if (!popped.has(r.id) || fixedTree) restoreScroll(r.id, r.body);
    drawEdges();
    const next = new Set(visiblePanels(tree).filter((p) => fixedTree || !popped.has(p)));
    if (attached && !next.has("chat")) next.delete(COMMANDS_PANEL); // the inline strip lives inside the Chat panel
    const changed = [];
    for (const p of new Set([...PANEL_IDS, ...els.keys(), ...visible, ...next]))
      if (visible.has(p) !== next.has(p)) changed.push([p, next.has(p)]);
    visible = next;
    for (const [p, on] of changed) {
      try { onVisibility?.(p, on); } catch (e) { console.warn("[dock] visibility", p, e); }
    }
    try { onRender?.(); } catch (e) { console.warn("[dock] onRender", e); }
  }

  // ==== Edge tabs — where a docked pane went, and how it comes back ====
  const edgeLayer = div("dock-edges");
  function drawEdges() {
    edgeLayer.textContent = "";
    if (fixedTree || !root.isConnected) return;
    const rr = root.getBoundingClientRect();
    if (!rr.width || !rr.height) return;
    const items = [];
    for (const box of root.querySelectorAll(".dock-split")) {
      const path = JSON.parse(box.dataset.path);
      const node = nodeAtPath(path);
      if (!node || node.type === "tabs") continue;
      const row = node.type === "row";
      const br = box.getBoundingClientRect();
      const kids = [...box.children];
      const cellOf = new Map();
      kids.forEach((c) => {
        if (c.classList.contains("dock-cell")) for (const i of JSON.parse(c.dataset.idx)) cellOf.set(i, c);
      });
      const emit = (run, prev, next) => {
        const o = row ? rr.left : rr.top;
        const anchor = edgeRunAnchor({ row, prev: prev && seenSpan(prev, row, o), next: next && seenSpan(next, row, o), boxStart: (row ? br.left : br.top) - o, boxEnd: (row ? br.right : br.bottom) - o });
        const pos = anchor.pos;
        const cross = row ? br.top + br.height / 2 - rr.top : br.left + br.width / 2 - rr.left;
        const crossLen = row ? br.height : br.width;
        const order = prev ? run : [...run].reverse(); // the docked pane next to the open one comes back first
        const sp = anchor.gutter ? kids[kids.indexOf(next) - 1] : null; // no drag-the-line through a tucked column
        const side = anchor.side;
        items.push({ dir: node.type, side, arrow: anchor.arrow, pos, cross, crossLen, sp, entries: order.map((i) => ({ path: [...path, i], name: listPanels(node.children[i]).map(titleFor).join(" + "), dockedAt: Number(node.children[i].dockedAt) || 0 })) });
      };
      let run = [];
      let prev = null;
      node.children.forEach((c, i) => {
        if (cellOf.has(i)) {
          if (run.length) emit(run, prev, cellOf.get(i));
          run = [];
          prev = cellOf.get(i);
        } else if (!isOpenNode(c)) run.push(i);
      });
      if (run.length) emit(run, prev, null);
    }
    for (const it of mergeEdgeTabs(items)) {
      const row = it.dir === "row";
      // Strict LIFO restore order: last-docked panel comes back FIRST (fallback to natural order when unstamped)
      const entries = [...it.entries].sort((a, b) => (b.dockedAt || 0) - (a.dockedAt || 0));
      const count = entries.length;
      const side = it.side || (row ? "left" : "top");
      const len = Math.max(12, Math.min(EDGE_TAB.h, it.crossLen - 8));
      const thick = edgeTabThick(count);
      const b = document.createElement("button");
      b.type = "button"; b.className = "dock-edge-tab"; b.dataset.dir = row ? "v" : "h";
      b.dataset.side = side;
      b.dataset.paths = JSON.stringify(entries.map((e) => e.path));
      const label = edgeTabLabel(entries.map((e) => e.name));
      b.title = label;
      b.setAttribute("aria-label", label);
      if (count > 1) b.dataset.count = String(count);
      const arrow = it.arrow || side;
      const arrowSide = arrow === "mid-v" ? "left" : arrow === "mid-h" ? "top" : arrow;
      b.innerHTML = chevronSvg(count, arrowSide);
      const w = row ? thick : len;
      const h = row ? len : thick;
      // v1.3.24: flush on the docked run's OWN edge (its split box side, or the middle of the line's reserved gutter),
      // never the root edge of an unrelated box and never centred over pane content
      const left = row ? edgeTabOffset(side, it.pos, w) : it.cross - w / 2;
      const top = row ? it.cross - h / 2 : edgeTabOffset(side, it.pos, h);
      Object.assign(b.style, { left: `${Math.round(Math.max(0, Math.min(rr.width - w, left)))}px`, top: `${Math.round(Math.max(0, Math.min(rr.height - h, top)))}px`, width: `${Math.round(w)}px`, height: `${Math.round(h)}px` });
      if (it.sp) edgeSplitters.set(b, it.sp);
      edgeLayer.appendChild(b);
    }
  }
  const edgeSplitters = new WeakMap();
  let edgeRaf = 0;
  const redrawEdges = () => { if (!edgeRaf) edgeRaf = requestAnimationFrame(() => { edgeRaf = 0; drawEdges(); }); };
  if (typeof ResizeObserver === "function") new ResizeObserver(redrawEdges).observe(root);
  // v1.3.25: auto-hide tucks / untucks / opens / closes a column AFTER render() drew the tabs, without resizing the
  // root (no ResizeObserver tick). Its one state broadcast (auto_hide.js syncOpenState) re-anchors every tab at once.
  root.addEventListener("hmd-autohide", () => { if (!edgeRaf) drawEdges(); });
  function openEdgeTab(b) {
    const paths = JSON.parse(b.dataset.paths || "[]");
    if (!paths.length) return;
    const n = nodeAtPath(paths[0]);
    if (apply({ kind: "open", path: paths[0] }, { animate: n ? listPanels(n)[0] : null }))
      notify?.(`${n ? listPanels(n).map(titleFor).join(" + ") : "Panel"} re-opened`);
  }

  // ==== Apply and undo — the one door for every layout change ====
  const CHIP_OPS = { move: "Moved", swap: "Swapped", reorder: "Reordered", dock: "Docked", remove: "Closed", collapse: "Collapsed", rail: "Rail changed", mirror: "Mirrored", resize: "Docked" };
  function apply(op, { render: rerender = true, chip, animate = null } = {}) {
    const before = getLayout();
    const r = applyLayoutOp(before, op);
    if (r.reason === "locked") {
      notify?.("Layout is locked — unlock it (padlock) to rearrange panels");
      return false;
    }
    if (r.reason === "last panel" && (op.kind === "dock" || op.kind === "resize" || op.kind === "remove")) {
      notify?.("At least one pane always stays open");
      return false;
    }
    if (r.reason === "chat stays open") { notify?.("Chat always stays open on the Chat tab — split other panes in beside it"); return false; }
    if (r.reason === "limit") {
      notify?.("That drop would nest the layout too deeply (max 8 levels / 12 panes per split)");
      return false;
    }
    if (!r.changed) return false;
    // v1.2.18: a manual drag of a root-level line ends the temporary Annotate sizes (the drag commits what is on screen)
    if (temp && (op.kind === "resize" || op.kind === "sizes") && Array.isArray(op.path) && !op.path.length) forgetTemp({ restore: false });
    // active profile only; v1.2.5: feature-driven hide / show (System Metrics OFF / ON) is not a layout edit to undo
    const stageSwitchOnly = op.kind === "activateStage" && !isPanelClosed(activeTree(before), op.panel);
    if (op.kind !== "activate" && !stageSwitchOnly && op.kind !== "hidePanel" && op.kind !== "showPanel") undoStack = pushUndo(undoStack, profileSnapshot(before));
    commit(r.layout, { render: rerender });
    if (rerender) render(); else tree = r.tree; // live resizes keep the DOM, but the model must not go stale
    const text = chip === undefined ? (op.kind === "remove" && isSidebarPanel(op.panel) ? "Docked" : CHIP_OPS[op.kind]) : chip;
    if (text && !(op.kind === "resize" && !op.close?.length && !Object.keys(op.rail || {}).length)) showUndoChip(text);
    if (animate && opts.animateLayout && !reducedMotion()) {
      for (const p of root.querySelectorAll(".dock-pane")) if (p.dataset.active === animate || (p.dataset.path && JSON.stringify(op.path || []) === p.dataset.path)) { p.classList.add("opening"); setTimeout(() => p.classList.remove("opening"), 220); }
    }
    return true;
  }
  const chipEl = div("dock-undo");
  chipEl.hidden = true;
  chipEl.setAttribute("role", "status");
  chipEl.innerHTML = `<span class="du-t"></span><button type="button" data-undo>Undo</button><kbd>Ctrl+Z</kbd>`;
  let chipT = 0;
  function showUndoChip(text) {
    if (fixedTree) return;
    chipEl.querySelector(".du-t").textContent = text;
    chipEl.hidden = false;
    clearTimeout(chipT);
    chipT = setTimeout(() => { chipEl.hidden = true; }, UNDO_CHIP_MS);
  }
  chipEl.addEventListener("click", (e) => { if (e.target.closest("[data-undo]")) undo(); });
  function undo() {
    if (fixedTree) return false;
    if (getLayout()?.locked) {
      notify?.("Layout is locked — unlock it to undo layout changes");
      return false;
    }
    const { stack, layout: snap } = popUndo(undoStack);
    if (!snap) {
      notify?.("Nothing to undo");
      return false;
    }
    // Only the active profile's tree / options come back; every saved profile (and the profile list) stays as it is.
    const restored = restoreProfileSnapshot(getLayout(), snap);
    if (!restored) {
      undoStack = [];
      notify?.("Nothing to undo");
      return false;
    } // profile switched / removed since
    undoStack = stack;
    commit({ ...restored, locked: false }, { render: true });
    render();
    chipEl.hidden = true;
    notify?.("Layout change undone");
    return true;
  }

  // ==== Clicks — tabs, close buttons and edge tabs ====
  root.addEventListener("click", (e) => {
    if (suppressClick) {
      suppressClick = false;
      return;
    }
    const et = e.target.closest(".dock-edge-tab");
    if (et) {
      openEdgeTab(et);
      return;
    }
    const ex = e.target.closest("[data-expand]");
    if (ex) {
      apply({ kind: "collapse", panel: ex.dataset.expand, on: false }, { chip: null, animate: ex.dataset.expand });
      return;
    }
    const close = e.target.closest("[data-close]");
    if (close) {
      e.stopPropagation();
      apply({ kind: "remove", panel: close.dataset.close });
      return;
    }
    const pop = e.target.closest("[data-popout]");
    if (pop) {
      onPopout?.(pop.dataset.popout);
      return;
    }
    const re = e.target.closest("[data-redock]");
    if (re) {
      onRedock?.(re.dataset.redock);
      return;
    }
    const tab = e.target.closest(".dock-tab");
    if (tab && !fixedTree) apply({ kind: "activate", panel: tab.dataset.panel });
  });

  // ==== Drag a panel — pointer events, drop zones and the ghost ====
  let drag = null;
  let suppressClick = false;
  const overlay = div("dock-drop");
  overlay.hidden = true;
  overlay.innerHTML = `<span class="dz-label"></span>`;
  const compass = div("dock-compass"); compass.hidden = true;
  compass.innerHTML = ["top", "left", "center", "right", "bottom"].map((z) => `<i data-z="${z}" title="${ZONE_LABELS[z]}"></i>`).join("");
  const ghost = div("dock-ghost");
  ghost.hidden = true;
  const marker = div("dock-tab-marker"); marker.hidden = true;
  document.body.append(overlay, compass, ghost, marker, chipEl);

  const SIDE = { left: "Left of", right: "Right of", top: "Above", bottom: "Below" };
  function dropLabel(h, id) {
    if (!h) return "";
    if (h.kind === "reorder" || h.kind === "bar") return "Reorder tab";
    if (h.target === ROOT_TARGET)
      return `Dock ${h.zone[0].toUpperCase()}${h.zone.slice(1)} · along the whole ${h.zone}`;
    const t = titleFor(h.target);
    if (h.zone === "center") return h.target === id ? "(no change)" : h.stack ? `Stack with ${t}` : `Swap with ${t}`;
    return `Dock ${SIDE[h.zone]} ${t}`;
  }
  function tabStripHit(x, y, id) {
    if (!isSidebarModule(id)) {
      for (const strip of root.querySelectorAll(".dock-pane:not([data-stage]):not([data-module]) .dock-tabs")) {
        const r = strip.getBoundingClientRect();
        if (x < r.left || x > r.right || y < r.top - TAB_STRIP_SLOP.above || y > r.bottom + TAB_STRIP_SLOP.below)
          continue;
        const tabs = [...strip.querySelectorAll(".dock-tab")];
        const mids = tabs.map((t) => {
          const b = t.getBoundingClientRect();
          return (b.left + b.right) / 2;
        });
        const slot = insertSlot(mids, x);
        const at = slot < tabs.length ? tabs[slot].getBoundingClientRect().left - 2 : (tabs.length ? tabs[tabs.length - 1].getBoundingClientRect().right + 1 : r.left);
        const pane = strip.closest(".dock-pane");
        if (tabs.length === 1 && tabs[0].dataset.panel === id) return null; // its own single tab: a normal drop
        return { kind: "reorder", target: pane.dataset.active, slot, marker: { left: at, top: r.top + 2, height: r.height - 4 } };
      }
    }
    for (const bar of document.querySelectorAll("[data-reorder-bar]")) {
      const r = bar.getBoundingClientRect();
      if (!onBarReorder || x < r.left || x > r.right || y < r.top - 4 || y > r.bottom + 4) continue;
      const tabs = [...bar.querySelectorAll("[data-tab]")].filter((t) => !t.hidden);
      if (!tabs.some((t) => t.dataset.tab === id)) return null;
      const mids = tabs.map((t) => {
        const b = t.getBoundingClientRect();
        return (b.left + b.right) / 2;
      });
      const slot = insertSlot(mids, x);
      const at = slot < tabs.length ? tabs[slot].getBoundingClientRect().left - 2 : tabs[tabs.length - 1].getBoundingClientRect().right + 1;
      return { kind: "bar", bar, slot, marker: { left: at, top: r.top + 4, height: r.height - 8 } };
    }
    return null;
  }
  function hitTest(x, y, { shift = false, id = null } = {}) {
    const strip = tabStripHit(x, y, id);
    if (strip) return strip;
    const rr = root.getBoundingClientRect();
    if (x < rr.left || x > rr.right || y < rr.top || y > rr.bottom) return null;
    const edges = { left: x - rr.left, right: rr.right - x, top: y - rr.top, bottom: rr.bottom - y };
    const [ez, ev] = Object.entries(edges).sort((a, b) => a[1] - b[1])[0];
    const rootHit = { target: ROOT_TARGET, zone: ez, rect: stripRect(rr, ez), pane: null, edge: true };
    if (ev <= ROOT_EDGE_PX) return rootHit;
    const under = document.elementFromPoint(x, y);
    const pane = under?.closest?.(".dock-pane");
    if (!pane || !root.contains(pane)) return rootHit; // empty room (gaps, padding, nothing left) accepts drops too
    const pr = pane.getBoundingClientRect();
    const hb = (pane.querySelector(".dock-head") || pane).getBoundingClientRect();
    let zone = "center";
    if (y > hb.bottom || pane.classList.contains("dock-strip")) {
      const d = { left: (x - pr.left) / pr.width, right: (pr.right - x) / pr.width, top: (y - pr.top) / pr.height, bottom: (pr.bottom - y) / pr.height };
      const [z, v] = Object.entries(d).sort((a, b) => a[1] - b[1])[0];
      if (v < PANE_EDGE_FRAC) zone = z;
    }
    const noTabStack = isSidebarModule(id) || isSidebarModule(pane.dataset.active);
    return { target: pane.dataset.active, zone, stack: !noTabStack && zone === "center" && shift, rect: zoneRect(pr, zone, 0.5), pane };
  }
  function stripRect(r, zone) {
    const s = EDGE_STRIP_PX;
    if (zone === "left") return { left: r.left, top: r.top, width: s, height: r.height };
    if (zone === "right") return { left: r.right - s, top: r.top, width: s, height: r.height };
    if (zone === "top") return { left: r.left, top: r.top, width: r.width, height: s };
    return { left: r.left, top: r.bottom - s, width: r.width, height: s };
  }
  function zoneRect(r, zone, f) {
    if (zone === "left") return { left: r.left, top: r.top, width: r.width * f, height: r.height };
    if (zone === "right") return { left: r.right - r.width * f, top: r.top, width: r.width * f, height: r.height };
    if (zone === "top") return { left: r.left, top: r.top, width: r.width, height: r.height * f };
    if (zone === "bottom") return { left: r.left, top: r.bottom - r.height * f, width: r.width, height: r.height * f };
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  }
  function showDrop(h, id) {
    marker.hidden = true;
    const ga = ghost.querySelector(".dg-a");
    if (!h) {
      overlay.hidden = true;
      compass.hidden = true;
      if (ga) ga.textContent = "";
      return;
    }
    const label = dropLabel(h, id);
    if (ga) ga.textContent = label ? `→ ${label}` : "";
    if (h.kind === "reorder" || h.kind === "bar") {
      overlay.hidden = true;
      compass.hidden = true;
      Object.assign(marker.style, { left: `${Math.round(h.marker.left)}px`, top: `${Math.round(h.marker.top)}px`, height: `${Math.round(h.marker.height)}px` });
      marker.hidden = false;
      return;
    }
    Object.assign(overlay.style, { left: `${h.rect.left + 3}px`, top: `${h.rect.top + 3}px`, width: `${Math.max(0, h.rect.width - 6)}px`, height: `${Math.max(0, h.rect.height - 6)}px` });
    overlay.dataset.zone = h.zone;
    overlay.classList.toggle("edge", Boolean(h.edge));
    overlay.classList.toggle("swap", h.zone === "center" && !h.stack);
    overlay.querySelector(".dz-label").textContent = label;
    overlay.hidden = false;
    if (h.pane) {
      const pr = h.pane.getBoundingClientRect();
      Object.assign(compass.style, { left: `${pr.left + pr.width / 2 - 45}px`, top: `${pr.top + pr.height / 2 - 45}px` });
      compass.querySelectorAll("i").forEach((i) => i.classList.toggle("on", i.dataset.z === h.zone));
      compass.hidden = false;
    } else compass.hidden = true;
  }
  function endDrag() {
    overlay.hidden = true;
    compass.hidden = true;
    ghost.hidden = true;
    marker.hidden = true;
    document.body.classList.remove("dock-dragging");
    if (!resizing) clearResizeCursor(document); // v1.2.10: a panel move never leaves a stale divider cursor behind
    root.querySelectorAll(".dock-pane.drag-src").forEach((p) => p.classList.remove("drag-src"));
    drag = null;
  }
  function startVisual(id, x, y) {
    if (!resizing) clearResizeCursor(document); // v1.2.10: a stolen divider press must not keep its resize cursor
    document.body.classList.add("dock-dragging");
    ghost.innerHTML = `<b></b><span class="dg-a"></span>`;
    ghost.querySelector("b").textContent = titleFor(id);
    ghost.hidden = false;
    Object.assign(ghost.style, { left: `${x + 12}px`, top: `${y + 10}px` });
    for (const p of root.querySelectorAll(".dock-pane")) if (p.dataset.active === id) p.classList.add("drag-src");
  }
  const chatPaneCount = () => listPanels(tree).filter(isChatPane).length;
  function draggable(id) {
    if (!isPanelId(id) || locked()) return false;
    if (isChatPane(id) && !hasPanel(tree, id) && chatPaneCount() >= MAX_CHAT_PANES) {
      notify?.(`At most ${MAX_CHAT_PANES} chat-thread panes — close one first`);
      return false;
    }
    return true;
  }

  /** Start a (potential) panel drag from `handle` — a dock tab, empty Commands / box strip space or a top-bar stage tab. */
  function beginDrag(id, e, handle, { body = false } = {}) {
    if (!draggable(id) || e.button !== 0) return false;
    drag = { id, x0: e.clientX, y0: e.clientY, started: false, tab: handle, hit: null, body, pointerId: e.pointerId };
    // a pane-body press only captures the pointer once it really moves (a plain click stays a plain click)
    if (!body) { try { handle.setPointerCapture(e.pointerId); } catch { /* synthetic event */ } }
    return true;
  }
  /** v1.2.7: the pane (by its active panel) a left-press may pick up at once — slim label line or empty background. */
  function bodyDragPane(e) {
    if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || fixedTree || locked()) return null;
    const pane = e.target.closest?.(".dock-pane");
    if (!pane || !root.contains(pane) || !pane.dataset.active || pane.classList.contains("dock-strip")) return null;
    const head = e.target.closest(".dock-head");
    const body = e.target.closest(".dock-body");
    if (!head && !body) return null;
    if (!canBodyDrag(e.target, { inHead: Boolean(head), alt: e.altKey })) return null;
    if (body) for (let el = e.target; el && el !== body.parentElement; el = el.parentElement) if (onScrollbar(el, e.clientX, e.clientY)) return null;
    return pane;
  }
  /** v1.2.3: start a drag that is already under way (press-and-hold body move, a thread dragged out of its list). */
  function startHeldDrag(id, e) {
    if (!draggable(id)) return false;
    if (isChatPane(id)) elFor(id);
    drag = { id, x0: e.clientX, y0: e.clientY, started: true, held: true, hit: null };
    startVisual(id, e.clientX, e.clientY);
    try { window.getSelection?.()?.removeAllRanges(); } catch { /* no selection */ }
    drag.hit = hitTest(e.clientX, e.clientY, { shift: e.shiftKey, id });
    showDrop(drag.hit, id);
    return true;
  }
  root.addEventListener("pointerdown", (e) => {
    if (e.button === 1 && !fixedTree) { // middle-click gestures (default Ctrl+middle-click: dock this pane closed; the Browser closes)
      const combo = gestureCombo(e, "MiddleClick");
      const sp = e.target.closest(".dock-splitter");
      if (sp && root.contains(sp) && gestures?.divider?.[combo]) {
        e.preventDefault();
        if (!locked() && !sp.dataset.fixed) runAction(gestures.divider[combo], { splitter: sp });
        return;
      }
      const pane = e.target.closest(".dock-pane");
      if (!pane || !root.contains(pane)) return;
      const name = paneMiddleAction(pane.dataset.active, combo, { gestures, binds });
      if (!name) return;
      e.preventDefault();
      runAction(name, { pane });
      return;
    }
    if (e.button !== 0) return;
    const et = e.target.closest(".dock-edge-tab");
    if (et) {
      const sp = edgeSplitters.get(et);
      if (sp && !locked()) edgePress = { et, sp, x0: e.clientX, y0: e.clientY, pointerId: e.pointerId };
      return;
    }
    const sp = e.target.closest(".dock-splitter");
    if (sp && root.contains(sp)) { e.stopPropagation(); if (!locked() && !sp.dataset.fixed) startResize(e, sp); return; } // v1.2.10: never a pane drag
    const tab = e.target.closest(".dock-tab, [data-drag-panel]");
    if (tab) {
      if (!e.target.closest("[data-close]")) beginDrag(tab.dataset.panel || tab.dataset.dragPanel, e, tab);
      return;
    }
    // v2.3 MNU-09: empty space of a grip-less strip (inline Commands row, fixed-height box head) picks up its panel; a plain
    // click on a real control inside it stays a click (body drag only captures the pointer once it really moves)
    const space = e.target.closest("[data-drag-space]");
    if (space && root.contains(space)) {
      if (!fixedTree && !locked() && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.target.closest(DRAG_SPACE_SKIP))
        beginDrag(space.dataset.dragSpace, e, space, { body: true });
      return;
    }
    const pane = bodyDragPane(e); // v1.2.7 immediate click-and-drag on the slim label line / empty panel space
    if (pane) beginDrag(pane.dataset.active, e, pane, { body: true });
  });
  root.addEventListener("mousedown", (e) => { // no autoscroll on a bound middle-click
    if (e.button !== 1) return;
    const combo = gestureCombo(e, "MiddleClick");
    if (gestures ? gestures.pane?.[combo] || gestures.divider?.[combo] : e.ctrlKey || e.metaKey) e.preventDefault();
  });
  let edgePress = null; // a press on an edge tab that sits on a line: a drag moves the line, a click opens the tab
  // move / up listen on the window: a drag may start outside the dock (top-bar tabs) and its pointer is captured
  window.addEventListener("pointermove", (e) => {
    if (edgePress && Math.hypot(e.clientX - edgePress.x0, e.clientY - edgePress.y0) > CLICK_SLOP_PX) {
      const p = edgePress;
      edgePress = null;
      suppressClick = true;
      setTimeout(() => { suppressClick = false; }, 0);
      startResize({ clientX: p.x0, clientY: p.y0, pointerId: p.pointerId }, p.sp);
      return;
    }
    if (!drag || drag.cancelled) return;
    if (!drag.started) {
      if (Math.hypot(e.clientX - drag.x0, e.clientY - drag.y0) < DRAG_START_PX) return;
      drag.started = true;
      if (drag.body) { try { drag.tab?.setPointerCapture(drag.pointerId); } catch { /* released */ } try { window.getSelection?.()?.removeAllRanges(); } catch { /* none */ } }
      startVisual(drag.id, e.clientX, e.clientY);
    }
    Object.assign(ghost.style, { left: `${e.clientX + 12}px`, top: `${e.clientY + 10}px` });
    drag.hit = hitTest(e.clientX, e.clientY, { shift: e.shiftKey, id: drag.id });
    showDrop(drag.hit, drag.id);
  });
  const finish = (e, cancel = false) => {
    edgePress = null;
    if (!drag) return;
    const d = drag;
    endDrag();
    if (!d.started) return; // a plain click: handled by the click listener (activate)
    suppressClick = true;
    setTimeout(() => { suppressClick = false; }, 0); // swallow only the click of THIS release
    if (d.body) { // a body drag's release click must not reach the panel's own handlers either
      const stop = (ev) => {
        ev.stopPropagation();
        ev.preventDefault();
      };
      window.addEventListener("click", stop, { capture: true, once: true });
      setTimeout(() => window.removeEventListener("click", stop, { capture: true }), 0);
    }
    if (d.cancelled) return; // Esc already cancelled it (and stamped lastDragEnd then)
    lastDragEnd = performance.now();
    const h = cancel ? null : hitTest(e.clientX, e.clientY, { shift: e.shiftKey, id: d.id });
    drop(d.id, h);
  };
  // v1.2.26 audit R3: the drop target can vanish mid-drag (closed by a feature toggle / another window); applyLayoutOp
  // then throws "drop target ... is not in the layout". The drop is a no-op with a notice instead of an uncaught error.
  function drop(id, h) {
    try { dropUnsafe(id, h); } catch (err) {
      console.warn("[dock] drop", err);
      notify?.("That drop target is no longer in the layout — nothing was moved");
    }
  }
  function dropUnsafe(id, h) {
    if (!h) return;
    if (h.kind === "reorder") {
      apply({ kind: "reorder", panel: id, target: h.target, slot: h.slot });
      return;
    }
    if (h.kind === "bar") {
      try { onBarReorder?.(h.bar, id, h.slot); } catch (err) { console.warn("[dock] bar reorder", err); }
      return;
    }
    if (h.target === id && h.zone === "center") return;
    if (h.zone === "center" && h.target !== ROOT_TARGET && findTabs(tree, h.target)?.node.panels.includes(id)) {
      apply({ kind: "activate", panel: id });
      return;
    } // already stacked there
    const attach = id === COMMANDS_PANEL && findTabs(tree, h.target)?.node.panels.includes("chat");
    if (h.zone === "center" && !h.stack && !attach) { // center drop swaps the two panes (Shift = stack as tabs)
      if (apply({ kind: "swap", panel: id, target: h.target }, { animate: id }))
        notify?.(`${titleFor(id)} ⇄ ${titleFor(h.target)}`);
      return;
    }
    if (apply({ kind: "move", panel: id, target: h.target, zone: h.zone }, { animate: id }))
      notify?.(`${titleFor(id)} → ${h.target === ROOT_TARGET ? "dock edge" : titleFor(h.target)} · ${h.zone === "center" ? "Stack as Tab" : ZONE_LABELS[h.zone]}`);
  }
  window.addEventListener("pointerup", (e) => finish(e));
  window.addEventListener("pointercancel", (e) => finish(e, true));
  // v1.2.26 audit R2: only press-and-hold drags ended on blur. An Alt+Tab mid tab-drag loses the pointer capture without
  // a pointerup, so the ghost / drop overlay / body.dock-dragging stayed on screen and the NEXT click anywhere dropped
  // the panel where the pointer happened to be (an unintended layout move). Every drag is cancelled on blur now.
  window.addEventListener("blur", () => { if (drag) { if (drag.started) lastDragEnd = performance.now(); endDrag(); } });
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && drag?.started && !drag.cancelled) { // cancel the drag; only ITS release click is swallowed (finish)
      overlay.hidden = true;
      compass.hidden = true;
      ghost.hidden = true;
      marker.hidden = true;
      document.body.classList.remove("dock-dragging");
      root.querySelectorAll(".dock-pane.drag-src").forEach((p) => p.classList.remove("drag-src"));
      drag.cancelled = true; lastDragEnd = performance.now();
      return;
    }
    if (e.key === "Shift" && drag?.started && drag.hit?.zone === "center") {
      drag.hit.stack = true;
      showDrop(drag.hit, drag.id);
    }
  });
  window.addEventListener("keyup", (e) => {
    if (e.key === "Shift" && drag?.started && drag.hit?.zone === "center") {
      drag.hit.stack = false;
      showDrop(drag.hit, drag.id);
    }
  });

  // ==== Splitters — push through, dock at 24 px, rails, snapping and line catching ====
  function splitInfo(box) {
    const path = JSON.parse(box.dataset.path);
    const node = nodeAtPath(path);
    const dir = box.classList.contains("row") ? "row" : "col";
    const axis = dir === "row" ? "w" : "h";
    const cells = [...box.children].filter((c) => c.classList.contains("dock-cell"));
    const z = cssZoom(box);
    const len = (el) => {
      const r = el.getBoundingClientRect();
      return (dir === "row" ? r.width : r.height) / z;
    };
    const kids = cells.map((c) => {
      const idx = JSON.parse(c.dataset.idx);
      const tn = node?.children[idx[idx.length - 1]];
      const px = len(c); const ah = Boolean(c.dataset.ah); const f = ah ? "collapsed" : c.dataset.fixed; // v1.2.34: an auto-hidden column keeps its saved share
      return {
        px, idx, node: tn, ah, fixed: f === "collapsed", rigid: f === "rigid", canRail: dir === "row" && canRail(tn), rail: dir === "row" && tn?.rail ? tn.rail : null,
        min: f === "collapsed" || f === "rigid" ? px : Math.max(1, tn ? minAlong(tn, axis, opts.minSizes) : MIN_PANE_PX[dir]), closable: true,
      };
    });
    const room = kids.reduce((a, k) => a + k.px, 0);
    const scaled = scaleMins(kids.map((k) => (k.fixed || k.rigid ? 0 : k.min)), room - kids.filter((k) => k.fixed || k.rigid).reduce((a, k) => a + k.px, 0));
    kids.forEach((k, i) => { if (!k.fixed && !k.rigid) k.min = Math.min(k.min, scaled[i]); });
    return { path, node, dir, axis, cells, kids };
  }
  function startResize(e, sp) {
    e.preventDefault?.();
    const box = sp.parentElement;
    const i = Number(sp.dataset.index);
    const z = cssZoom(box);
    const info = splitInfo(box);
    const { dir, cells, kids } = info;
    const br = box.getBoundingClientRect();
    const groupPx = (dir === "row" ? br.width : br.height) / z;
    const sr = sp.getBoundingClientRect();
    const line0 = ((dir === "row" ? (sr.left + sr.right) / 2 - br.left : (sr.top + sr.bottom) / 2 - br.top)) / z;
    const start = dir === "row" ? e.clientX : e.clientY;
    const lines = [...root.querySelectorAll(`.dock-split.${dir} > .dock-splitter`)].filter((x) => x.parentElement !== box && x.offsetParent)
      .map((x) => {
        const r = x.getBoundingClientRect();
        return ((dir === "row" ? (r.left + r.right) / 2 - br.left : (r.top + r.bottom) / 2 - br.top)) / z;
      });
    const saved = cells.map((c) => c.style.flex);
    const splitters = [...box.children].filter((c) => c.classList.contains("dock-splitter"));
    sp.classList.add("drag"); root.classList.add("dock-resizing"); document.body.classList.add(dir === "row" ? "dock-resize-x" : "dock-resize-y", "dock-resizing");
    try { sp.setPointerCapture(e.pointerId); } catch { /* synthetic */ }
    // v1.2.13: every rect above is read ONCE on press; a pointermove only stores the latest pointer (gaming mice fire
    // 500-1000 Hz) and the plan + its single layout write run at most once per animation frame (flushed on release).
    let raf = 0;
    let last = null;
    let moved = 0;
    let pend = null;
    const paint = (plan) => {
      cells.forEach((c, j) => {
        if (kids[j].ah) return; // v1.3.5: CSS holds auto-hidden strips at 8 px; never clobber their saved inline flex!
        const pane = c.firstElementChild;
        if (plan.closed[j]) {
          c.style.flex = "0 0 0px";
          c.classList.add("closing");
        } else {
          c.style.flex = `0 0 ${plan.px[j]}px`;
          c.classList.remove("closing");
        }
        if (pane?.classList.contains("dock-pane")) {
          if (plan.rail[j]) pane.dataset.rail = plan.rail[j]; else delete pane.dataset.rail;
        }
      });
      // one visible line between two open panes (the dragged one always stays)
      splitters.forEach((s) => {
        s.style.visibility = "";
        s.style.flexBasis = "";
      });
      let open = 0;
      let pending = [];
      [...box.children].forEach((el) => {
        if (el.classList.contains("dock-cell")) {
          const shut = el.classList.contains("closing");
          if (!shut) {
            if (pending.length) {
              const keep = pending.includes(sp) ? sp : pending[pending.length - 1];
              for (const s of pending) if (s !== keep) hide(s);
              if (!open) hide(keep);
            }
            pending = [];
            open++;
          }
        } else if (el.classList.contains("dock-splitter")) pending.push(el);
      });
      for (const s of pending) if (s !== sp) hide(s);
    };
    const hide = (s) => {
      if (s !== sp) {
        s.style.visibility = "hidden";
        s.style.flexBasis = "0px";
      }
    };
    const restore = () => {
      cells.forEach((c, j) => {
        c.style.flex = saved[j];
        c.classList.remove("closing");
        const pane = c.firstElementChild;
        const k = kids[j];
        if (pane?.classList?.contains("dock-pane")) {
          if (k.rail) pane.dataset.rail = k.rail; else delete pane.dataset.rail;
        }
      });
      splitters.forEach((s) => {
        s.style.visibility = "";
        s.style.flexBasis = "";
      });
    };
    const plan = () => {
      if (!pend) return;
      const { raw, alt } = pend;
      pend = null;
      let at = line0 + raw;
      if (!alt) { at = snapLine(at, groupPx, opts.snapPct); at = catchLine(at, lines); }
      last = planDividerDrag(kids, i - 1, Math.round(at - line0), { row: dir === "row" });
    };
    const move = (ev) => {
      const raw = ((dir === "row" ? ev.clientX : ev.clientY) - start) / z;
      moved = Math.max(moved, Math.abs(raw));
      pend = { raw, alt: ev.altKey };
      if (!raf) raf = requestAnimationFrame(() => { raf = 0; plan(); if (last) paint(last); else restore(); });
    };
    let finished = false;
    const done = (ev, cancel) => {
      if (finished) return; finished = true;
      sp.removeEventListener("pointerup", up);
      sp.removeEventListener("pointercancel", lost);
      sp.removeEventListener("lostpointercapture", lost);
      window.removeEventListener("pointermove", move, true);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("pointerup", up, true); window.removeEventListener("mouseup", up, true);
      window.removeEventListener("pointercancel", lost, true); window.removeEventListener("blur", lost, true);
      sp.classList.remove("drag");
      root.classList.remove("dock-resizing");
      clearResizeCursor(document);
      document.body.style.cursor = ""; document.body.style.userSelect = "";
      if (raf) cancelAnimationFrame(raf);
      raf = 0; if (!cancel) plan(); // the last pointer position always counts, even when its frame never ran
      resizing = null;
      if (cancel || !last) {
        restore();
        if (!cancel && moved <= CLICK_SLOP_PX && ev) { // a click on the line: pass it through to an edge tab underneath
          const under = document.elementsFromPoint?.(ev.clientX, ev.clientY)?.find((el) => el.classList?.contains("dock-edge-tab"));
          if (under) openEdgeTab(under);
        }
        return;
      }
      commitPlan(box, info, last, saved);
    };
    const up = (ev) => done(ev, false);
    const lost = (ev) => {
      if (ev?.type === "blur" && ev.target !== window) return;
      done(null, true);
    }; // only window blur / cancel / lost capture aborts
    const key = (ev) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        done(null, true);
      }
    };
    resizing = { cancel: () => done(null, true) };
    sp.addEventListener("pointerup", up);
    sp.addEventListener("pointercancel", lost);
    sp.addEventListener("lostpointercapture", lost);
    window.addEventListener("pointermove", move, true);
    window.addEventListener("keydown", key, true);
    // v1.2.10: the release / cancel may land outside the captured line (capture refused, focus lost): the window
    // always ends it too — done() is idempotent, so the line's own pointerup + these never double-commit
    window.addEventListener("pointerup", up, true); window.addEventListener("mouseup", up, true);
    window.addEventListener("pointercancel", lost, true); window.addEventListener("blur", lost, true);
  }
  /** Turn a finished drag plan into one layout write: whole-pixel sizes (as shares), docked panes, rail steps. */
  function commitPlan(box, info, plan, saved) {
    const { path, node, cells, kids } = info;
    const close = [];
    const rail = {};
    // shares of the panes that change size: docked ones keep their old share (it is their `back` size), the open
    // ones split what is left in proportion to their new whole-pixel sizes
    let newPx = 0;
    let free = 0;
    cells.forEach((c, j) => {
      const k = kids[j];
      if (k.fixed || k.rigid || k.rail) return;
      const share = k.idx.reduce((a, x) => a + node.sizes[x], 0);
      free += share;
      if (plan.closed[j] || plan.rail[j]) free -= share; else newPx += Math.round(plan.px[j]);
    });
    const unit = newPx > 0 && free > 0 ? free / newPx : 1;
    const grows = cells.map((c, j) => {
      const k = kids[j];
      if (plan.closed[j]) {
        close.push(...k.idx);
        return null;
      }
      if ((plan.rail[j] || null) !== (k.rail || null)) for (const x of k.idx) rail[x] = plan.rail[j];
      if (k.fixed || k.rigid || plan.rail[j]) return null; // fixed sizes keep their stored share
      return Math.max(0.001, Math.round(plan.px[j]) * unit);
    });
    const sizes = cellSizes(box, grows);
    const structural = close.length || Object.keys(rail).length;
    const ok = apply({ kind: "resize", path, sizes, close, rail }, { render: Boolean(structural) });
    if (!ok) {
      cells.forEach((c, j) => {
        c.style.flex = saved[j];
        c.classList.remove("closing");
      });
      return;
    }
    if (!structural) { // keep the DOM: back to share-based flex so the panes follow the window again
      const n = nodeAtPath(path);
      cells.forEach((c, j) => {
        if (kids[j].ah) {
          c.style.flex = !c.dataset.px && !kids[j].rigid && !kids[j].rail && n ? `${kids[j].idx.reduce((a, x) => a + n.sizes[x], 0)} 1 0px` : saved[j];
        } else if (!kids[j].fixed && !kids[j].rigid && !kids[j].rail && n) {
          c.style.flex = `${kids[j].idx.reduce((a, x) => a + n.sizes[x], 0)} 1 0px`;
        }
      });
      redrawEdges();
    }
  }
  root.addEventListener("dblclick", (e) => { // double-click a splitter: the bound action (default: step-down)
    const sp = e.target.closest(".dock-splitter");
    if (!sp || locked() || sp.dataset.fixed) return;
    if (gestures) { const name = gestures.divider?.[gestureCombo(e, "DblClick")]; if (name) runAction(name, { splitter: sp }); return; }
    runAction(binds["divider.dblclick"], { splitter: sp });
  });

  // ==== Gesture actions — names from Settings, run in one place ====
  function runAction(name, ctx = {}) {
    switch (name) {
      case "none": return false;
      case "undo": return undo();
      case "closePane": { // the pane's × path (layout op "remove") - ONLY the Browser may be closed by a gesture
        const id = ctx.pane?.dataset.active;
        return GESTURE_CLOSABLE_PANELS.includes(id) && apply({ kind: "remove", panel: id });
      }
      case "dockClosed": {
        const pane = ctx.pane || null;
        const path = pane?.dataset.path ? JSON.parse(pane.dataset.path) : null;
        if (!path || !path.length) {
          notify?.("At least one pane always stays open");
          return false;
        }
        return apply({ kind: "dock", path }, { chip: `Docked ${titleFor(pane.dataset.active)}` });
      }
      case "equalize": {
        const sp = ctx.splitter;
        if (!sp) return false;
        const box = sp.parentElement;
        const i = Number(sp.dataset.index);
        const node = nodeAtPath(JSON.parse(box.dataset.path));
        const sizes = [...box.children].filter((c) => c.classList.contains("dock-cell")).map((c) => {
          const idx = JSON.parse(c.dataset.idx || "[]");
          return node && idx.length ? idx.reduce((a, j) => a + (node.sizes[j] || 0), 0) : (parseFloat(c.style.flexGrow) || 1);
        });
        const avg = (sizes[i - 1] + sizes[i]) / 2;
        sizes[i - 1] = avg;
        sizes[i] = avg;
        return apply({ kind: "sizes", path: JSON.parse(box.dataset.path), sizes: cellSizes(box, sizes) });
      }
      case "stepDown": {
        const sp = ctx.splitter;
        if (!sp) return false;
        const box = sp.parentElement;
        const i = Number(sp.dataset.index);
        const info = splitInfo(box);
        const row = info.dir === "row";
        const br = box.getBoundingClientRect();
        const sr = sp.getBoundingClientRect();
        const outer = outerSide(row ? (sr.left + sr.right) / 2 - br.left : (sr.top + sr.bottom) / 2 - br.top, row ? br.width : br.height);
        const a = info.kids[i - 1];
        const b = info.kids[i];
        const step = doubleClickStep({ outer, a: { ...a, closable: !a.fixed && !a.rigid }, b: { ...b, closable: !b.fixed && !b.rigid }, row });
        if (!step) return false;
        const k = step.side === "a" ? a : b;
        if (step.action === "close")
          return apply({ kind: "resize", path: info.path, close: k.idx }, { chip: `Docked ${listPanels(k.node).map(titleFor).join(" + ")}` });
        return apply({ kind: "rail", panel: k.node.active, rail: step.action }, { chip: step.action === "icon64" ? "Icons only" : "Slim rail" });
      }
      // v1.2.5 divider context menu: Expand / Shrink the pane before the line by 10 %, dock either neighbour, swap them
      case "expandPrev": case "shrinkPrev": {
        const d = dividerInfo(ctx.splitter);
        if (!d || d.fixed) return false;
        const totals = d.kids.map((k) => k.idx.reduce((a, x) => a + (d.node.sizes[x] || 0), 0));
        const next = nudgeSizes(totals, d.i - 1, d.i, name === "expandPrev" ? 10 : -10);
        return apply({ kind: "sizes", path: d.path, sizes: cellSizes(d.box, d.kids.map((k, j) => (j === d.i - 1 || j === d.i ? next[j] : null))) });
      }
      case "dockPrev": case "dockNext": {
        const d = dividerInfo(ctx.splitter);
        if (!d || d.fixed) return false;
        const k = d.kids[name === "dockPrev" ? d.i - 1 : d.i];
        return apply({ kind: "resize", path: d.path, close: k.idx }, { chip: `Docked ${name === "dockPrev" ? d.prevTitle : d.nextTitle}` });
      }
      case "swap": {
        const d = dividerInfo(ctx.splitter);
        if (!d?.canSwap) return false;
        const a = d.kids[d.i - 1].idx;
        return apply({ kind: "moveChild", path: [...d.path, a[a.length - 1]], delta: 1 }, { chip: `Swapped ${d.prevTitle} and ${d.nextTitle}` });
      }
      default: return false;
    }
  }
  /** v1.2.5: what a divider line separates: { box, path, node, kids, i, prevTitle, nextTitle, canSwap, fixed } or null. */
  function dividerInfo(sp) {
    if (!sp?.classList?.contains("dock-splitter") || !root.contains(sp)) return null;
    const box = sp.parentElement;
    const i = Number(sp.dataset.index);
    let info;
    try { info = splitInfo(box); } catch { return null; }
    const a = info.kids[i - 1];
    const b = info.kids[i];
    if (!a || !b || !info.node) return null;
    const label = (k) => (k.node ? listPanels(k.node).map(titleFor).join(" + ") : "pane");
    const aLast = a.idx[a.idx.length - 1];
    const bFirst = b.idx[0];
    return {
      box, path: info.path, node: info.node, kids: info.kids, i, dir: info.dir,
      prev: a.node ? listPanels(a.node)[0] : null, next: b.node ? listPanels(b.node)[0] : null,
      prevTitle: label(a), nextTitle: label(b), fixed: Boolean(sp.dataset.fixed) || Boolean(fixedTree),
      canSwap: !fixedTree && a.idx.length === 1 && b.idx.length === 1 && bFirst === aLast + 1,
    };
  }

  /** v1.3.5: re-apply each rendered cell's inline flex straight from the layout tree (used when disabling auto-hide). */
  function syncCellFlex() {
    for (const box of root.querySelectorAll(".dock-split")) {
      let path;
      try { path = JSON.parse(box.dataset.path || "[]"); } catch { continue; }
      const node = nodeAtPath(path);
      if (!node || node.type === "tabs") continue;
      for (const cell of [...box.children].filter((c) => c.classList.contains("dock-cell"))) {
        if (cell.dataset.temp) continue;
        let idx;
        try { idx = JSON.parse(cell.dataset.idx || "[]"); } catch { continue; }
        const ch = node.children[idx[idx.length - 1]];
        if (!ch) continue;
        if (ch.type === "tabs" && ch.collapsed && !fixedTree) cell.style.flex = `0 0 ${COLLAPSED_PX}px`;
        else if (node.type === "row" && ch.type === "tabs" && ch.rail && canRail(ch))
          cell.style.flex = `0 0 ${railPx(ch.rail)}px`;
        else if (node.type === "col" && isRigidNode(ch) && !fixedTree && cell.dataset.fixed === "rigid")
          cell.style.flex = `0 0 ${ch.px || COMMANDS_BOX_PX}px`;
        else if (ch.px) cell.style.flex = `0 1 ${ch.px}px`;
        else cell.style.flex = `${idx.reduce((a, j) => a + (node.sizes[j] || 0), 0)} 1 0px`;
      }
    }
  }
  // ==== Public calls ====
  const paneNode = (id) => findTabs(tree, id)?.node || null;
  return {
    render,
    syncCellFlex,
    get tree() { return tree; },
    isVisible: (id) => visible.has(id),
    visiblePanels: () => [...visible],
    hasPanel: (id) => hasPanel(tree, id),
    /** Show a panel: make it the active tab of its stack (re-opening / expanding it), or re-open it into the center stack. */
    activate(id) {
      if (!isPanelId(id)) return false;
      if (fixedTree) return hasPanel(tree, id);
      if (popped.has(id)) {
        onPopout?.(id);
        return true;
      }
      if (!hasPanel(tree, id)) {
        if (locked()) {
          notify?.(`${titleFor(id)} is closed — unlock the layout to re-open it`);
          return false;
        }
        return apply({ kind: "add", panel: id });
      }
      if (visible.has(id)) return true;
      return apply({ kind: "activate", panel: id }, { animate: id });
    },
    /** Top-bar stage tab click (v1.3.4): switches center stage; if a stage panel was docked closed, returns it to the center stage instead of re-opening its old split. */
    activateStage(id) {
      if (!isPanelId(id)) return false;
      if (fixedTree) return hasPanel(tree, id);
      if (popped.has(id)) {
        onPopout?.(id);
        return true;
      }
      if (!hasPanel(tree, id)) {
        if (locked()) {
          notify?.(`${titleFor(id)} is closed — unlock the layout to re-open it`);
          return false;
        }
        return apply({ kind: "add", panel: id });
      }
      if (visible.has(id)) return true;
      return apply({ kind: "activateStage", panel: id }, { animate: id });
    },
    reopen(id, near) { return apply({ kind: "add", panel: id, near }); },
    /** v1.2.2 context menu "Close panel" (same as its × button; refused while the layout is locked). */
    close(id) { return PANEL_IDS.includes(id) && !fixedTree ? apply({ kind: "remove", panel: id }) : false; },
    /** v1.2.3: close any pane, chat-thread panes included. */
    closePane(id) { return isPanelId(id) && !fixedTree ? apply({ kind: "remove", panel: id }) : false; },
    /** v1.2.3: dock a pane closed to an edge tab / bring it back / collapse to a strip / rail step. */
    dockPanel(id) { return !fixedTree && apply({ kind: "dock", panel: id }, { chip: `Docked ${titleFor(id)}` }); },
    openPanel(id) { return !fixedTree && apply({ kind: "open", panel: id }, { animate: id }); },
    openPath(path) {
      return !fixedTree && apply({ kind: "open", path }, { animate: (() => {
        const n = nodeAtPath(path);
        return n ? listPanels(n)[0] : null;
      })() });
    },
    collapse(id, on = true) {
      return !fixedTree && apply({ kind: "collapse", panel: id, on }, { chip: on ? `Collapsed ${titleFor(id)}` : null, animate: on ? null : id });
    },
    setRail(id, rail) { return !fixedTree && apply({ kind: "rail", panel: id, rail }); },
    stepRail(id) {
      const n = paneNode(id);
      if (!n || !canRail(n)) return false;
      const next = !n.rail ? "icon64" : n.rail === "icon64" ? "slim40" : null;
      return apply({ kind: "rail", panel: id, rail: next }, { chip: next === "icon64" ? "Icons only" : next === "slim40" ? "Slim rail" : null });
    },
    /** Toggle a group of panes (e.g. a project's panes): any shown -> dock them all, else re-open them. Only stacks
     *  made purely of `ids` are touched (never a stack that also holds other panels). */
    toggleGroup(ids) {
      if (fixedTree) return false;
      const stacks = [...new Set(ids.map((id) => findTabs(tree, id)).filter((f) => f && f.path.length && f.node.panels.every((p) => ids.includes(p))).map((f) => JSON.stringify(f.path)))].map((s) => JSON.parse(s));
      if (!stacks.length) return false;
      const anyOpen = stacks.some((p) => {
        let n = tree;
        for (const i of p) {
          if (n.closed) return false;
          n = n.children[i];
        }
        return !n.closed;
      });
      let changed = false;
      const before = getLayout();
      for (const p of anyOpen ? [...stacks].reverse() : stacks) {
        const r = applyLayoutOp(getLayout(), { kind: anyOpen ? "dock" : "open", path: p });
        if (r.reason === "locked" && anyOpen) {
          notify?.("Layout is locked — unlock it (padlock) to rearrange panels");
          return false;
        }
        if (r.changed) {
          commit(r.layout, { render: false });
          tree = activeTree(getLayout());
          changed = true;
        }
      }
      if (changed) {
        undoStack = pushUndo(undoStack, profileSnapshot(before));
        render();
        showUndoChip(anyOpen ? "Project panes docked" : "Project panes shown");
      }
      return changed;
    },
    /** State of a pane for menus: { closed, collapsed, rail, canRail, inTree }. */
    paneState(id) {
      const f = findTabs(tree, id);
      if (!f) return { inTree: false, closed: false, collapsed: false, rail: null, canRail: false };
      let closed = false;
      let n = tree;
      for (const i of f.path) {
        if (n.closed) closed = true;
        n = n.children[i];
      }
      return { inTree: true, closed: closed || Boolean(f.node.closed), collapsed: Boolean(f.node.collapsed), rail: f.node.rail || null, canRail: canRail(f.node) && nodeAtPath(f.path.slice(0, -1))?.type === "row" };
    },
    /** Docked (closed) panes: [{ path, label }] for the "Show docked panels" menu. */
    dockedPanels() {
      return fixedTree ? [] : closedNodes(tree).map((c) => ({ path: c.path, label: c.panels.map(titleFor).join(" + ") }));
    },
    undo,
    canUndo: () => undoStack.length > 0,
    /** v1.2.3: forget the layout undo history (profile switch / save / rename / delete / import, editor Cancel). */
    clearUndo() { undoStack = []; chipEl.hidden = true; },
    /** Re-mappable gestures (Wave 2 Keybinds page): bindings[gesture] = action name from DOCK_ACTIONS. */
    get bindings() { return { ...binds }; },
    setBinding(gesture, action) {
      if (!(gesture in DEFAULT_BINDINGS) || !(action in DOCK_ACTIONS)) return false;
      binds[gesture] = action;
      return true;
    },
    /** v1.2.3 Wave 2: every divider / pane mouse gesture from Settings › Keybinds (unknown actions are dropped). */
    setGestures(map) {
      const clean = (m) => Object.fromEntries(Object.entries(m || {}).filter(([, a]) => a in DOCK_ACTIONS));
      gestures = map ? { divider: clean(map.divider), pane: clean(map.pane) } : null;
      binds["divider.dblclick"] = gestures ? gestures.divider.DblClick || "none" : DEFAULT_BINDINGS["divider.dblclick"];
      binds["pane.ctrlMiddle"] = gestures ? gestures.pane["Ctrl+MiddleClick"] || "none" : DEFAULT_BINDINGS["pane.ctrlMiddle"];
    },
    get gestures() { return gestures ? { divider: { ...gestures.divider }, pane: { ...gestures.pane } } : null; },
    /** v1.3.24: the action a middle-click `combo` on `pane` runs (live Browser page relay uses this too). */
    paneMiddleAction: (pane, combo) => paneMiddleAction(pane?.dataset?.active, combo, { gestures, binds }),
    apply: (op, o) => apply(op, o),
    runAction,
    /** v1.2.5: divider context menu support (titles of both neighbours) + its actions. */
    dividerInfo: (sp) => { const d = dividerInfo(sp); return d ? { prev: d.prev, next: d.next, prevTitle: d.prevTitle, nextTitle: d.nextTitle, canSwap: d.canSwap, fixed: d.fixed, dir: d.dir } : null; },
    dividerAction: (name, sp) => (name === "equalize" ? runAction("equalize", { splitter: sp }) : runAction(name, { splitter: sp })),
    /** Move a panel like a drag & drop would (Layout menu "split out"). */
    move(id, target, zone = "right") { return apply({ kind: "move", panel: id, target, zone }); },
    /** Start a panel drag from an element outside the dock (top-bar stage tabs). */
    beginDrag,
    startHeldDrag,
    get dragging() { return Boolean(drag?.started) || Boolean(resizing); },
    /** True right after a drag ended (so the click that follows a drop can be ignored). */
    justDragged: () => performance.now() - lastDragEnd < 300,
    get commandsAttached() { return attached; },
    setTitle(id, text) {
      if (titles[id] === text) return;
      titles[id] = text;
      for (const t of root.querySelectorAll(`.dock-tab[data-panel="${CSS.escape(id)}"] .t`)) t.textContent = text;
    },
    /** v1.2.3: forget a dynamic pane's element (its thread was deleted). */
    dropPanel(id) {
      if (isChatPane(id)) {
        const el = els.get(id);
        if (el && el.parentElement === store) {
          el.remove();
          els.delete(id);
        }
      }
    },
    panelElement: (id) => elFor(id),
    setPopped(id, on) {
      if (on === popped.has(id)) return;
      if (on) popped.add(id); else popped.delete(id);
      render();
    },
    isPopped: (id) => popped.has(id),
    popped: () => [...popped],
    /** v1.2.18: panels of each root-row child (null = docked closed), or null when the root is not a row. */
    rootPanels() {
      return !fixedTree && tree?.type === "row" ? tree.children.map((c) => (isOpenNode(c) ? listPanels(c) : null)) : null;
    },
    /** v1.2.18: the root row's saved sizes (tree shares) — what restoreTemporarySizes() returns to. */
    rootSizes() { return tree?.type === "row" ? [...tree.sizes] : null; },
    /** v1.2.18: temporary live widths for the root row's columns ([px | null] per root child, null = takes the rest).
     *  Not committed (the saved layout is untouched); survives re-renders of the same profile. */
    setTemporaryRootSizes(widths) {
      if (fixedTree || tree?.type !== "row" || !Array.isArray(widths)) return false;
      temp = { profile: getLayout()?.active ?? null, widths: tree.children.map((_, i) => (Number.isFinite(widths[i]) ? widths[i] : null)) };
      const ok = applyTemp();
      redrawEdges();
      return ok;
    },
    /** v1.2.18: put the root row back to its saved sizes (false when nothing temporary was active). */
    restoreTemporarySizes() { const had = forgetTemp(); if (had) redrawEdges(); return had; },
    get hasTemporarySizes() { return Boolean(temp); },
  };
}
