// FlexLayout docking engine (zero dependencies): renders the active layout tree (web/flex_tree.js) as nested
// row / col splits with draggable splitters and tab stacks. Any panel's tab is a drag handle: drag it over a pane to
// get a 5-zone drop overlay (Left / Right / Top / Bottom split, or Stack as Tab in the center; the outer dock edge
// wraps the whole layout). Panel DOM elements are MOVED between panes (never re-created), so chat scroll, terminal
// output, canvases and listeners survive every drag, drop and profile switch.
import { PANEL_IDS, PANEL_TITLES, ZONE_LABELS, ROOT_TARGET, activeTree, applyLayoutOp, visiblePanels, hasPanel } from "./flex_tree.js";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const div = (cls) => { const d = document.createElement("div"); if (cls) d.className = cls; return d; };
const DRAG_START_PX = 6;
const ROOT_EDGE_PX = 16;
const MIN_PANE_PX = { row: 150, col: 60 }; // col 60: the Commands strip may be dragged down to one row of pills
// v1.2 responsive pane attributes (see paneShape): labels collapse to icon-only below NARROW_PX, extra-compact below
// TIGHT_PX, and wide + short panes (top / bottom edge docks) switch column-style panels to a horizontal strip.
export const NARROW_PX = 360;
export const TIGHT_PX = 250;
export const HORIZONTAL = Object.freeze({ minWidth: 340, maxHeight: 210, minRatio: 1.75 });
/** Pure: the data attributes for a pane of `width` x `height` CSS px. */
export function paneShape(width, height, { narrow = NARROW_PX, tight = TIGHT_PX } = {}) {
  const w = Number(width) || 0; const h = Number(height) || 0;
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
      const el = e.target; const box = e.contentBoxSize?.[0];
      const w = box ? box.inlineSize : e.contentRect.width; const h = box ? box.blockSize : e.contentRect.height;
      applyPaneShape(el, w, h, el.classList.contains("topbar") ? TOPBAR_SHAPE : undefined);
    }
  })
  : null;
/** Keep `el`'s responsive data attributes in sync with its size (used for the top bar; panes are observed on render). */
export function observeShape(el) { if (el && shapeObserver) { shapeObserver.observe(el); const r = el.getBoundingClientRect(); applyPaneShape(el, r.width, r.height, el.classList.contains("topbar") ? TOPBAR_SHAPE : undefined); } }
const SCROLLERS = ".chat-scroll, .term-out, .diff-view, .file-list, .stream, .models, .bees";

/**
 * createDock(root, {
 *   store,                         // element holding every [data-panel] element while it is not shown
 *   getLayout(),                   // current layout settings object
 *   commit(layout, { render }),    // persist a changed layout (render: false for live splitter resizes)
 *   fixedTree,                     // pop-out windows: render this tree, no editing
 *   onVisibility(panelId, shown), onPopout(panelId), onRedock(panelId), notify(text)
 * })
 */
export function createDock(root, { store, getLayout, commit, fixedTree = null, onVisibility, onPopout, onRedock, notify } = {}) {
  const els = new Map();
  for (const el of store.querySelectorAll("[data-panel]")) els.set(el.dataset.panel, el);
  const titles = { ...PANEL_TITLES };
  const popped = new Set();
  let visible = new Set();
  let tree = null;
  const scrollMemo = new Map();
  let observedPanes = [];

  const locked = () => Boolean(fixedTree) || Boolean(getLayout()?.locked);
  const kindOf = (id) => (els.get(id)?.classList.contains("fill") ? "fill" : "scroll");

  function park() {
    for (const [id, el] of els) {
      if (el.parentElement === store) continue;
      const body = el.parentElement;
      const memo = { body: body?.scrollTop || 0, inner: [...el.querySelectorAll(SCROLLERS)].map((x) => x.scrollTop) };
      scrollMemo.set(id, memo);
      store.appendChild(el);
    }
  }
  function restoreScroll(id, body) {
    const memo = scrollMemo.get(id); if (!memo) return;
    body.scrollTop = memo.body;
    [...els.get(id).querySelectorAll(SCROLLERS)].forEach((x, i) => { if (memo.inner[i] != null) x.scrollTop = memo.inner[i]; });
  }

  function buildPane(node) {
    const pane = div("dock-pane");
    pane.dataset.active = node.active;
    pane.dataset.tone = els.get(node.active)?.dataset.tone || "main";
    pane.dataset.kind = kindOf(node.active);
    const head = div("dock-head");
    const strip = div("dock-tabs");
    for (const p of node.panels) {
      const b = document.createElement("button");
      b.type = "button"; b.className = `dock-tab${p === node.active ? " on" : ""}`; b.dataset.panel = p;
      b.title = `${titles[p]} — drag to dock anywhere`;
      b.innerHTML = `<span class="grip" aria-hidden="true"></span><span class="t">${esc(titles[p])}</span>${fixedTree ? "" : `<span class="x" data-close="${p}" title="Close ${esc(titles[p])} (re-open from the Layout menu)">×</span>`}`;
      strip.appendChild(b);
    }
    head.appendChild(strip);
    if (!fixedTree) {
      const acts = div("dock-acts");
      acts.innerHTML = `<button type="button" class="dock-act" data-popout="${node.active}" data-tip="Pop out ${esc(titles[node.active])} into its own window (multi-monitor)" aria-label="Pop out">↗</button>`;
      head.appendChild(acts);
    }
    const body = div(`dock-body ${kindOf(node.active)}`);
    if (popped.has(node.active) && !fixedTree) {
      body.innerHTML = `<button type="button" class="dock-popped" data-redock="${node.active}"><span class="pi">↗</span><b>${esc(titles[node.active])}</b><span>Popped out — Click to re-dock</span></button>`;
    } else {
      body.appendChild(els.get(node.active));
    }
    pane.append(head, body);
    pane.dataset.orient = "vertical";
    return { pane, body, id: node.active };
  }

  function build(node, path, restore) {
    if (node.type === "tabs") { const r = buildPane(node); restore.push(r); return r.pane; }
    const box = div(`dock-split ${node.type}`);
    box.dataset.path = JSON.stringify(path);
    node.children.forEach((c, i) => {
      if (i) { const sp = div("dock-splitter"); sp.dataset.index = String(i); sp.setAttribute("role", "separator"); box.appendChild(sp); }
      const cell = div("dock-cell");
      cell.style.flex = `${node.sizes[i]} 1 0px`;
      cell.appendChild(build(c, [...path, i], restore));
      box.appendChild(cell);
    });
    return box;
  }

  function render() {
    tree = fixedTree || activeTree(getLayout());
    root.classList.toggle("locked", locked());
    root.classList.toggle("fixed", Boolean(fixedTree));
    park();
    root.textContent = "";
    const restore = [];
    root.appendChild(build(tree, [], restore));
    if (shapeObserver) { // responsive icon-only collapse + horizontal edge-dock mode for every pane
      for (const p of observedPanes) shapeObserver.unobserve(p);
      observedPanes = restore.map((r) => r.pane);
      for (const p of observedPanes) shapeObserver.observe(p);
    }
    for (const r of restore) if (!popped.has(r.id) || fixedTree) restoreScroll(r.id, r.body);
    const next = new Set(visiblePanels(tree).filter((p) => fixedTree || !popped.has(p)));
    const changed = [];
    for (const p of PANEL_IDS) if (visible.has(p) !== next.has(p)) changed.push([p, next.has(p)]);
    visible = next;
    for (const [p, on] of changed) { try { onVisibility?.(p, on); } catch (e) { console.warn("[dock] visibility", p, e); } }
  }

  function apply(op, { render: rerender = true } = {}) {
    const r = applyLayoutOp(getLayout(), op);
    if (r.reason === "locked") { notify?.("Layout is locked — unlock it (padlock) to rearrange panels"); return false; }
    if (!r.changed) return false;
    commit(r.layout, { render: rerender });
    if (rerender) render();
    return true;
  }

  // ------------------------------------------------------------------ clicks
  root.addEventListener("click", (e) => {
    if (suppressClick) { suppressClick = false; return; }
    const close = e.target.closest("[data-close]");
    if (close) { e.stopPropagation(); apply({ kind: "remove", panel: close.dataset.close }); return; }
    const pop = e.target.closest("[data-popout]");
    if (pop) { onPopout?.(pop.dataset.popout); return; }
    const re = e.target.closest("[data-redock]");
    if (re) { onRedock?.(re.dataset.redock); return; }
    const tab = e.target.closest(".dock-tab");
    if (tab && !fixedTree) apply({ kind: "activate", panel: tab.dataset.panel });
  });

  // ------------------------------------------------------------------ drag a panel (pointer events: works in WebView2)
  let drag = null; let suppressClick = false;
  const overlay = div("dock-drop"); overlay.hidden = true; overlay.innerHTML = `<span class="dz-label"></span>`;
  const compass = div("dock-compass"); compass.hidden = true;
  compass.innerHTML = ["top", "left", "center", "right", "bottom"].map((z) => `<i data-z="${z}" title="${ZONE_LABELS[z]}"></i>`).join("");
  const ghost = div("dock-ghost"); ghost.hidden = true;
  document.body.append(overlay, compass, ghost);

  function hitTest(x, y) {
    const rr = root.getBoundingClientRect();
    if (x < rr.left || x > rr.right || y < rr.top || y > rr.bottom) return null;
    const edges = { left: x - rr.left, right: rr.right - x, top: y - rr.top, bottom: rr.bottom - y };
    const [ez, ev] = Object.entries(edges).sort((a, b) => a[1] - b[1])[0];
    if (ev <= ROOT_EDGE_PX) return { target: ROOT_TARGET, zone: ez, rect: zoneRect(rr, ez, 0.28), pane: null };
    const under = document.elementFromPoint(x, y);
    const pane = under?.closest?.(".dock-pane");
    if (!pane || !root.contains(pane)) return null;
    const pr = pane.getBoundingClientRect();
    const hb = pane.querySelector(".dock-head").getBoundingClientRect();
    let zone = "center";
    if (y > hb.bottom) {
      const d = { left: (x - pr.left) / pr.width, right: (pr.right - x) / pr.width, top: (y - pr.top) / pr.height, bottom: (pr.bottom - y) / pr.height };
      const [z, v] = Object.entries(d).sort((a, b) => a[1] - b[1])[0];
      if (v < 0.3) zone = z;
    }
    return { target: pane.dataset.active, zone, rect: zoneRect(pr, zone, 0.5), pane };
  }
  function zoneRect(r, zone, f) {
    if (zone === "left") return { left: r.left, top: r.top, width: r.width * f, height: r.height };
    if (zone === "right") return { left: r.right - r.width * f, top: r.top, width: r.width * f, height: r.height };
    if (zone === "top") return { left: r.left, top: r.top, width: r.width, height: r.height * f };
    if (zone === "bottom") return { left: r.left, top: r.bottom - r.height * f, width: r.width, height: r.height * f };
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  }
  function showDrop(h) {
    if (!h) { overlay.hidden = true; compass.hidden = true; return; }
    Object.assign(overlay.style, { left: `${h.rect.left + 3}px`, top: `${h.rect.top + 3}px`, width: `${Math.max(0, h.rect.width - 6)}px`, height: `${Math.max(0, h.rect.height - 6)}px` });
    overlay.dataset.zone = h.zone;
    overlay.querySelector(".dz-label").textContent = h.target === ROOT_TARGET ? `Dock edge · ${ZONE_LABELS[h.zone]}` : ZONE_LABELS[h.zone];
    overlay.hidden = false;
    if (h.pane) {
      const pr = h.pane.getBoundingClientRect();
      Object.assign(compass.style, { left: `${pr.left + pr.width / 2 - 45}px`, top: `${pr.top + pr.height / 2 - 45}px` });
      compass.querySelectorAll("i").forEach((i) => i.classList.toggle("on", i.dataset.z === h.zone));
      compass.hidden = false;
    } else compass.hidden = true;
  }
  function endDrag() {
    overlay.hidden = true; compass.hidden = true; ghost.hidden = true;
    document.body.classList.remove("dock-dragging");
    drag = null;
  }

  root.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    const sp = e.target.closest(".dock-splitter");
    if (sp && root.contains(sp)) { if (!locked()) startResize(e, sp); return; }
    const tab = e.target.closest(".dock-tab");
    if (!tab || locked() || e.target.closest("[data-close]")) return;
    drag = { id: tab.dataset.panel, x0: e.clientX, y0: e.clientY, started: false, tab, hit: null };
    try { tab.setPointerCapture(e.pointerId); } catch { /* synthetic event */ }
  });
  root.addEventListener("pointermove", (e) => {
    if (!drag) return;
    if (!drag.started) {
      if (Math.hypot(e.clientX - drag.x0, e.clientY - drag.y0) < DRAG_START_PX) return;
      drag.started = true;
      document.body.classList.add("dock-dragging");
      ghost.textContent = titles[drag.id]; ghost.hidden = false;
    }
    Object.assign(ghost.style, { left: `${e.clientX + 12}px`, top: `${e.clientY + 10}px` });
    drag.hit = hitTest(e.clientX, e.clientY);
    showDrop(drag.hit);
  });
  const finish = (e, cancel = false) => {
    if (!drag) return;
    const d = drag;
    endDrag();
    if (!d.started) return; // a plain click: handled by the click listener (activate)
    suppressClick = true; setTimeout(() => { suppressClick = false; }, 0);
    const h = cancel ? null : hitTest(e.clientX, e.clientY);
    if (!h) return;
    if (h.target === d.id && h.zone === "center") return;
    if (apply({ kind: "move", panel: d.id, target: h.target, zone: h.zone })) notify?.(`${titles[d.id]} → ${h.target === ROOT_TARGET ? "dock edge" : titles[h.target]} · ${ZONE_LABELS[h.zone]}`);
  };
  root.addEventListener("pointerup", (e) => finish(e));
  root.addEventListener("pointercancel", (e) => finish(e, true));
  window.addEventListener("keydown", (e) => { if (e.key === "Escape" && drag?.started) { endDrag(); suppressClick = true; } });

  // ------------------------------------------------------------------ splitters
  function startResize(e, sp) {
    const box = sp.parentElement; const i = Number(sp.dataset.index);
    const dir = box.classList.contains("row") ? "row" : "col";
    const cells = [...box.children].filter((c) => c.classList.contains("dock-cell"));
    const sizes = cells.map((c) => parseFloat(c.style.flexGrow) || 1);
    const px = cells.reduce((a, c) => a + (dir === "row" ? c.getBoundingClientRect().width : c.getBoundingClientRect().height), 0);
    const unit = px / sizes.reduce((a, b) => a + b, 0);
    const a0 = sizes[i - 1]; const b0 = sizes[i];
    const min = MIN_PANE_PX[dir] / unit;
    const start = dir === "row" ? e.clientX : e.clientY;
    sp.classList.add("drag"); document.body.classList.add(dir === "row" ? "dock-resize-x" : "dock-resize-y");
    try { sp.setPointerCapture(e.pointerId); } catch { /* synthetic */ }
    let raf = 0; let last = null;
    const move = (ev) => {
      let du = ((dir === "row" ? ev.clientX : ev.clientY) - start) / unit;
      du = Math.max(-(a0 - min), Math.min(b0 - min, du));
      if (a0 + b0 <= 2 * min) du = 0;
      last = [a0 + du, b0 - du];
      if (!raf) raf = requestAnimationFrame(() => { raf = 0; cells[i - 1].style.flexGrow = String(last[0]); cells[i].style.flexGrow = String(last[1]); });
    };
    const up = () => {
      sp.removeEventListener("pointermove", move); sp.removeEventListener("pointerup", up); sp.removeEventListener("pointercancel", up);
      sp.classList.remove("drag"); document.body.classList.remove("dock-resize-x", "dock-resize-y");
      if (raf) cancelAnimationFrame(raf);
      if (!last) return;
      sizes[i - 1] = last[0]; sizes[i] = last[1];
      cells[i - 1].style.flexGrow = String(last[0]); cells[i].style.flexGrow = String(last[1]);
      apply({ kind: "sizes", path: JSON.parse(box.dataset.path), sizes }, { render: false });
    };
    sp.addEventListener("pointermove", move); sp.addEventListener("pointerup", up); sp.addEventListener("pointercancel", up);
  }
  root.addEventListener("dblclick", (e) => { // double-click a splitter: split its two neighbours evenly
    const sp = e.target.closest(".dock-splitter"); if (!sp || locked()) return;
    const box = sp.parentElement; const i = Number(sp.dataset.index);
    const sizes = [...box.children].filter((c) => c.classList.contains("dock-cell")).map((c) => parseFloat(c.style.flexGrow) || 1);
    const avg = (sizes[i - 1] + sizes[i]) / 2; sizes[i - 1] = avg; sizes[i] = avg;
    apply({ kind: "sizes", path: JSON.parse(box.dataset.path), sizes });
  });

  return {
    render,
    get tree() { return tree; },
    isVisible: (id) => visible.has(id),
    visiblePanels: () => [...visible],
    hasPanel: (id) => hasPanel(tree, id),
    /** Show a panel: make it the active tab of its stack, or re-open it into the center stack. */
    activate(id) {
      if (!PANEL_IDS.includes(id)) return false;
      if (fixedTree) return hasPanel(tree, id);
      if (popped.has(id)) { onPopout?.(id); return true; }
      if (!hasPanel(tree, id)) {
        if (locked()) { notify?.(`${titles[id]} is closed — unlock the layout to re-open it`); return false; }
        return apply({ kind: "add", panel: id });
      }
      if (visible.has(id)) return true;
      return apply({ kind: "activate", panel: id });
    },
    reopen(id, near) { return apply({ kind: "add", panel: id, near }); },
    setTitle(id, text) {
      if (titles[id] === text) return;
      titles[id] = text;
      for (const t of root.querySelectorAll(`.dock-tab[data-panel="${id}"] .t`)) t.textContent = text;
    },
    setPopped(id, on) {
      if (on === popped.has(id)) return;
      if (on) popped.add(id); else popped.delete(id);
      render();
    },
    isPopped: (id) => popped.has(id),
    popped: () => [...popped],
  };
}
