// v1.3.0 Wave 6: Unified 50/50 Dockable Browser Bar layout model (pure, no DOM; unit-tested in Node).
// Persisted under an `hmd_*` localStorage key so web/ui_memory.js automatically mirrors it across restarts & ports.

export const BROWSER_BAR_LAYOUT_KEY = "hmd_browser_bar_layout_v1";
export const BAR_EDGES = Object.freeze(["top", "bottom", "left", "right"]);
export const BAR_EDGE_LABELS = Object.freeze({ top: "Top", bottom: "Bottom", left: "Left", right: "Right" });

export const BAR_LIMITS = Object.freeze({
  splitMin: 10,
  splitMax: 90,
  splitDockPct: 8,
  splitDockPx: 96,
  hMin: 32,
  hMax: 72,
  hDefault: 36,
  hCollapseFloor: 22,
  wMin: 150,
  wMax: 420,
  wDefault: 220,
  wCollapseFloor: 96,
});

export const DEFAULT_BAR_LAYOUT = Object.freeze({
  tabsEdge: "top",
  addrEdge: "top",
  splitPct: 50,
  tabsDockedShut: false,
  addrDockedShut: false,
  topH: BAR_LIMITS.hDefault,
  bottomH: BAR_LIMITS.hDefault,
  leftW: BAR_LIMITS.wDefault,
  rightW: BAR_LIMITS.wDefault,
  collapsed: Object.freeze({ top: false, bottom: false, left: false, right: false }),
  autoHide: false,
});

const clamp = (v, lo, hi, fallback) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(lo, Math.min(hi, n));
};

export function clampSplitPct(pct) {
  return Math.round(clamp(pct, BAR_LIMITS.splitMin, BAR_LIMITS.splitMax, 50) * 10) / 10;
}

/**
 * Pure middle-divider drag math: resizes smoothly across 10%..90%, and when dragged all the way
 * to either edge (<= 8% or within 96px on horizontal bars, 64px on vertical bars) docks that half
 * SHUT right on that edge, leaving behind a sleek slimline arrow tab to click and restore it.
 */
export function midSplitDragAction(posPx, spanPx, sharedEdge = "top") {
  const span = Math.max(1, Number(spanPx) || 1);
  const pos = Number(posPx);
  if (!Number.isFinite(pos)) return { mode: "resize", pct: 50, visualPct: 50 };
  const rawPct = (pos / span) * 100;
  const vert = isVerticalEdge(sharedEdge);
  const edgePx = Math.min(vert ? 64 : BAR_LIMITS.splitDockPx, span * 0.14);
  if (rawPct <= BAR_LIMITS.splitDockPct || pos <= edgePx) {
    return { mode: "shut", strip: "tabs", side: vert ? "top" : "left", visualPct: 4 };
  }
  if (rawPct >= 100 - BAR_LIMITS.splitDockPct || (span - pos) <= edgePx) {
    return { mode: "shut", strip: "addr", side: vert ? "bottom" : "right", visualPct: 96 };
  }
  const pct = clampSplitPct(rawPct);
  return { mode: "resize", pct, visualPct: pct };
}

export function isValidEdge(edge) {
  return typeof edge === "string" && BAR_EDGES.includes(edge);
}

export function isVerticalEdge(edge) {
  return edge === "left" || edge === "right";
}

export function normalizeBarLayout(raw) {
  let o = raw;
  if (typeof o === "string") {
    try { o = JSON.parse(o); } catch { o = null; }
  }
  if (!o || typeof o !== "object") {
    return { ...DEFAULT_BAR_LAYOUT, collapsed: { ...DEFAULT_BAR_LAYOUT.collapsed } };
  }
  const c = o.collapsed && typeof o.collapsed === "object" ? o.collapsed : {};
  const tabsEdge = isValidEdge(o.tabsEdge) ? o.tabsEdge : DEFAULT_BAR_LAYOUT.tabsEdge;
  const addrEdge = isValidEdge(o.addrEdge) ? o.addrEdge : DEFAULT_BAR_LAYOUT.addrEdge;
  const shared = tabsEdge === addrEdge;
  // In-bar dock-shut only applies when both strips share an edge; single-strip edges use collapsed[edge].
  const tabsDockedShut = shared && Boolean(o.tabsDockedShut);
  const addrDockedShut = shared && !tabsDockedShut && Boolean(o.addrDockedShut);
  return {
    tabsEdge,
    addrEdge,
    splitPct: clampSplitPct(o.splitPct ?? DEFAULT_BAR_LAYOUT.splitPct),
    tabsDockedShut,
    addrDockedShut,
    topH: Math.round(clamp(o.topH, BAR_LIMITS.hMin, BAR_LIMITS.hMax, BAR_LIMITS.hDefault)),
    bottomH: Math.round(clamp(o.bottomH, BAR_LIMITS.hMin, BAR_LIMITS.hMax, BAR_LIMITS.hDefault)),
    leftW: Math.round(clamp(o.leftW, BAR_LIMITS.wMin, BAR_LIMITS.wMax, BAR_LIMITS.wDefault)),
    rightW: Math.round(clamp(o.rightW, BAR_LIMITS.wMin, BAR_LIMITS.wMax, BAR_LIMITS.wDefault)),
    collapsed: {
      top: Boolean(c.top),
      bottom: Boolean(c.bottom),
      left: Boolean(c.left),
      right: Boolean(c.right),
    },
    autoHide: Boolean(o.autoHide),
  };
}

export function readBarLayout(storage = globalThis.localStorage) {
  try {
    return normalizeBarLayout(storage?.getItem?.(BROWSER_BAR_LAYOUT_KEY));
  } catch {
    return normalizeBarLayout(null);
  }
}

export function writeBarLayout(layout, storage = globalThis.localStorage) {
  const clean = normalizeBarLayout(layout);
  try {
    storage?.setItem?.(BROWSER_BAR_LAYOUT_KEY, JSON.stringify(clean));
  } catch { /* storage blocked */ }
  return clean;
}

/** Which strips live on each of the 4 edges (order: tabs before addr when sharing an edge). */
export function edgeAssignments(layout) {
  const l = normalizeBarLayout(layout);
  const out = { top: [], bottom: [], left: [], right: [] };
  out[l.tabsEdge].push("tabs");
  out[l.addrEdge].push("addr");
  return out;
}

/** Edges that currently host at least one strip. */
export function activeEdges(layout) {
  const a = edgeAssignments(layout);
  return BAR_EDGES.filter((e) => a[e].length > 0);
}

export function edgeSizeOf(layout, edge) {
  const l = normalizeBarLayout(layout);
  if (edge === "top") return l.topH;
  if (edge === "bottom") return l.bottomH;
  if (edge === "left") return l.leftW;
  if (edge === "right") return l.rightW;
  return BAR_LIMITS.hDefault;
}

export function withEdgeSize(layout, edge, sizePx, collapsed = false) {
  const l = normalizeBarLayout(layout);
  const next = { ...l, collapsed: { ...l.collapsed, [edge]: Boolean(collapsed) } };
  if (edge === "top") next.topH = Math.round(clamp(sizePx, BAR_LIMITS.hMin, BAR_LIMITS.hMax, l.topH));
  else if (edge === "bottom") next.bottomH = Math.round(clamp(sizePx, BAR_LIMITS.hMin, BAR_LIMITS.hMax, l.bottomH));
  else if (edge === "left") next.leftW = Math.round(clamp(sizePx, BAR_LIMITS.wMin, BAR_LIMITS.wMax, l.leftW));
  else if (edge === "right") next.rightW = Math.round(clamp(sizePx, BAR_LIMITS.wMin, BAR_LIMITS.wMax, l.rightW));
  return next;
}

/** Dragging an edge-to-stage border splitter: clamps within valid limits or collapses past the minimum floor. */
export function resizeEdgeResult(edge, rawPx) {
  const v = Number(rawPx);
  if (!Number.isFinite(v)) return { sizePx: isVerticalEdge(edge) ? BAR_LIMITS.wDefault : BAR_LIMITS.hDefault, collapsed: false };
  if (isVerticalEdge(edge)) {
    if (v < BAR_LIMITS.wCollapseFloor) return { sizePx: BAR_LIMITS.wMin, collapsed: true };
    return { sizePx: Math.round(clamp(v, BAR_LIMITS.wMin, BAR_LIMITS.wMax, BAR_LIMITS.wDefault)), collapsed: false };
  }
  if (v < BAR_LIMITS.hCollapseFloor) return { sizePx: BAR_LIMITS.hMin, collapsed: true };
  return { sizePx: Math.round(clamp(v, BAR_LIMITS.hMin, BAR_LIMITS.hMax, BAR_LIMITS.hDefault)), collapsed: false };
}

/** Nearest edge of the Browser pane for a drag-to-dock pointer coordinate. */
export function barEdgeForPoint(x, y, rect) {
  if (!rect || !(rect.width > 0) || !(rect.height > 0)) return "top";
  const nx = Math.max(0, Math.min(1, (x - rect.left) / rect.width));
  const ny = Math.max(0, Math.min(1, (y - rect.top) / rect.height));
  const dists = [
    ["top", ny],
    ["bottom", 1 - ny],
    ["left", nx],
    ["right", 1 - nx],
  ];
  dists.sort((a, b) => a[1] - b[1]);
  return dists[0][0];
}

/** Fixed-viewport preview rectangle for the gold drop-zone highlight while dragging a strip. */
export function dropZoneRect(edge, rect, zoom = 1) {
  const z = Number(zoom) > 0 ? Number(zoom) : 1;
  const thickH = Math.min(rect.height * 0.4, 44 * z);
  const thickW = Math.min(rect.width * 0.4, 190 * z);
  if (edge === "bottom") return { left: rect.left, top: rect.bottom - thickH, width: rect.width, height: thickH };
  if (edge === "left") return { left: rect.left, top: rect.top, width: thickW, height: rect.height };
  if (edge === "right") return { left: rect.right - thickW, top: rect.top, width: thickW, height: rect.height };
  return { left: rect.left, top: rect.top, width: rect.width, height: thickH };
}

/**
 * Pure LIFO edge-dock stack helpers (last docked -> first restored).
 * Used to collapse multiple docked bars on the same edge (e.g. Browser top bar + webpage top bar)
 * into a single military-chevron badge button that restores in reverse dock order.
 */
export function pushEdgeDock(stack, key) {
  const k = String(key || "");
  if (!k) return [...(stack || [])];
  return [...(stack || []).filter((x) => x !== k), k];
}

export function removeEdgeDock(stack, key) {
  const k = String(key || "");
  return (stack || []).filter((x) => x !== k);
}

export function popEdgeDock(stack) {
  const arr = [...(stack || [])];
  if (!arr.length) return { item: null, stack: [] };
  const item = arr.pop();
  return { item, stack: arr };
}

export function syncEdgeDock(stack, activeKeys) {
  const set = new Set(activeKeys || []);
  const kept = (stack || []).filter((x) => set.has(x));
  for (const k of set) {
    if (!kept.includes(k)) kept.push(k);
  }
  return kept;
}

/**
 * Sleek military-chevron SVG icon for docked-shut edge tabs:
 * 1 docked = 1 chevron, 2 docked = 2 stacked chevrons (Corporal badge), 3 = 3 stacked chevrons, etc.
 * Points inward from `side` ("top" -> down, "bottom" -> up, "left" -> right, "right" -> left).
 */
export function chevronSvg(count = 1, side = "top") {
  const n = Math.max(1, Math.min(4, Math.floor(Number(count) || 1)));
  const step = n >= 4 ? 2.5 : n === 3 ? 2.8 : 3.2;
  const depth = n >= 4 ? 3.0 : n === 3 ? 3.2 : 3.8;
  const topPad = 1.6;
  const totalH = Math.round((topPad * 2 + depth + (n - 1) * step) * 10) / 10;
  const lines = [];
  for (let i = 0; i < n; i++) {
    const y = Math.round((topPad + i * step) * 10) / 10;
    const tip = Math.round((y + depth) * 10) / 10;
    lines.push(`<polyline points="2.2,${y} 7,${tip} 11.8,${y}"/>`);
  }
  const s = side === "bottom" || side === "left" || side === "right" ? side : "top";
  if (s === "left" || s === "right") {
    // Rotate cleanly around center by building vertical coordinates directly (no blurry CSS rotation scaling)
    const w = totalH;
    const vLines = [];
    for (let i = 0; i < n; i++) {
      const x = Math.round((topPad + i * step) * 10) / 10;
      const tip = Math.round((x + depth) * 10) / 10;
      if (s === "left") vLines.push(`<polyline points="${x},2.2 ${tip},7 ${x},11.8"/>`);
      else vLines.push(`<polyline points="${Math.round((w - x) * 10) / 10},2.2 ${Math.round((w - tip) * 10) / 10},7 ${Math.round((w - x) * 10) / 10},11.8"/>`);
    }
    return `<svg class="dock-chev" viewBox="0 0 ${w} 14" width="${w}" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round">${vLines.join("")}</svg>`;
  }
  const hLines = s === "bottom"
    ? Array.from({ length: n }, (_, i) => {
      const y = Math.round((totalH - (topPad + i * step)) * 10) / 10;
      const tip = Math.round((y - depth) * 10) / 10;
      return `<polyline points="2.2,${y} 7,${tip} 11.8,${y}"/>`;
    })
    : lines;
  return `<svg class="dock-chev" viewBox="0 0 14 ${totalH}" width="14" height="${totalH}" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round">${hLines.join("")}</svg>`;
}
