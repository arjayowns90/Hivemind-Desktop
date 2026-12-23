// Board & Graph tab: honeycomb canvas graph (Queen hub + worker hexes + animated pulses), live task stream table,
// and the Worker Inspector drawer with clickable Review Council scorecards and iteration history.
// v1.2.30: a "This Project | All Hives" toggle; All Hives draws every project as its own honeycomb cluster (Queen hex,
// name, wave badge, worker hexes) on a balanced grid with pan / zoom / fit-all; clicking a hive switches project.
import { esc, providerColor, longName, fmtElapsed } from "./api.js";
import { beeDisplayName } from "./bees_panel.js"; // v1.2.15: readable bee names, never the raw id
import { cssZoom } from "./hold_move.js"; // v1.3.0: accurate pointer/wheel coords under UI scale != 100%

const TWO_PI = Math.PI * 2;

/** Pure: convert viewport pointer coords into canvas CSS-px (or world-space in All Hives) accounting for CSS zoom. */
export function canvasPointerToWorld({ clientX, clientY, rect, zoom = 1, mode = "project", view = { k: 1, x: 0, y: 0 } } = {}) {
  const z = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  const sx = (clientX - (rect?.left || 0)) / z;
  const sy = (clientY - (rect?.top || 0)) / z;
  return mode === "all" ? { x: (sx - (view?.x || 0)) / (view?.k || 1), y: (sy - (view?.y || 0)) / (view?.k || 1) } : { x: sx, y: sy };
}

/** Pure: contrast-checked canvas palette for dark vs light themes. */
export function boardThemePalette(light = false) {
  if (light) {
    return {
      grid: "rgba(15,23,42,0.08)",
      edgeIdle: "rgba(15,23,42,0.16)",
      edgeWorking: "rgba(37,99,235,0.55)",
      queenFill: "rgba(239,68,68,0.14)",
      queenFillBusy: "rgba(239,68,68,0.22)",
      queenTitle: "#991b1b",
      queenSub: "#475569",
      queenSubBusy: "#92400e",
      hexFill: "rgba(255,255,255,0.95)",
      hexHoverFill: "rgba(241,245,249,0.98)",
      hexHoverStroke: "#1e293b",
      workerName: "#1e293b",
      workerSub: "#475569",
      emptyText: "#475569",
      haloIdleFill: "rgba(15,23,42,0.025)",
      haloIdleStroke: "rgba(15,23,42,0.16)",
      haloHotStroke: "rgba(15,23,42,0.36)",
      haloActiveStroke: "rgba(217,119,6,0.92)",
      hiveTitle: "#1e293b",
      hiveTitleActive: "#b45309",
      badgeIdleBg: "rgba(15,23,42,0.07)",
      badgeIdleText: "#475569",
      badgeBusyBg: "rgba(245,158,11,0.18)",
      badgeBusyText: "#92400e",
      badgeAwaitBg: "rgba(239,68,68,0.16)",
      badgeAwaitText: "#991b1b",
      progTrack: "rgba(15,23,42,0.12)",
      hiveEdgeIdle: "rgba(15,23,42,0.14)",
    };
  }
  return {
    grid: "rgba(255,255,255,0.035)",
    edgeIdle: "rgba(255,255,255,0.08)",
    edgeWorking: "rgba(96,165,250,0.45)",
    queenFill: "rgba(239,68,68,0.16)",
    queenFillBusy: "rgba(239,68,68,0.2)",
    queenTitle: "#fecaca",
    queenSub: "#9ca3af",
    queenSubBusy: "#fde68a",
    hexFill: "rgba(17,19,23,0.92)",
    hexHoverFill: "rgba(255,255,255,0.09)",
    hexHoverStroke: "#fff",
    workerName: "#e5e7eb",
    workerSub: "#9ca3af",
    emptyText: "#6b7280",
    haloIdleFill: "rgba(255,255,255,0.018)",
    haloIdleStroke: "rgba(255,255,255,0.1)",
    haloHotStroke: "rgba(255,255,255,0.28)",
    haloActiveStroke: "rgba(245,185,66,0.9)",
    hiveTitle: "#e5e7eb",
    hiveTitleActive: "#fcd34d",
    badgeIdleBg: "rgba(255,255,255,0.05)",
    badgeIdleText: "#9ca3af",
    badgeBusyBg: "rgba(245,185,66,0.16)",
    badgeBusyText: "#fde68a",
    badgeAwaitBg: "rgba(248,113,113,0.16)",
    badgeAwaitText: "#fca5a5",
    progTrack: "rgba(255,255,255,0.08)",
    hiveEdgeIdle: "rgba(255,255,255,0.07)",
  };
}

function hex(ctx, cx, cy, r) {
  ctx.beginPath();
  for (let i = 0; i < 6; i++) { const a = Math.PI / 6 + (i * Math.PI) / 3; const x = cx + Math.cos(a) * r, y = cy + Math.sin(a) * r; i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); }
  ctx.closePath();
}

// ------------------------------------------------------------------ v1.2.30 multi-hive ("All Hives") model + layout
export const GRAPH_MODES = Object.freeze(["project", "all"]);
export const GRAPH_MODE_KEY = "hmd_graph_mode";
/** Worker hexes shown per hive cluster (active first, then the most recent). */
export const HIVE_MAX_WORKERS = 12;
const FIN = new Set(["done", "failed", "stopped", "blocked"]);
const wTime = (w) => Number(w?.endedAt) || Number(w?.startedAt) || Number(w?.queuedAt) || Number(w?.updatedAt) || 0;

/** Is any thread of this project waiting on the user (pending plan approval, choice card or permission card)? */
export function threadAwaitsUser(thread, messages) {
  if (thread?.pendingApproval) return true;
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1, n = 0; i >= 0 && n < 40; i--, n++) {
    const m = list[i]?.meta;
    if (m?.permission?.status === "pending" || m?.questions?.status === "pending") return true;
  }
  return false;
}

/**
 * One hive per project: { id, name, active, working, queued, workers (<= HIVE_MAX_WORKERS, working first), total,
 * awaiting, wave: { title, done, total } | null }. Workers belong to a project through their thread (or an explicit
 * projectId / worktree.projectId). Queen review records are not drawn as worker hexes.
 */
export function hiveModel({ projects = [], threads = [], workers = [], messages = {}, planned = {}, activeProjectId = null } = {}) {
  const tp = new Map();
  for (const t of Array.isArray(threads) ? threads : []) if (t?.id) tp.set(t.id, t.projectId || null);
  const byProject = new Map();
  for (const w of Array.isArray(workers) ? workers : []) {
    if (!w || w.role === "queen") continue;
    const pid = w.projectId || w.worktree?.projectId || (w.threadId ? tp.get(w.threadId) : null);
    if (!pid) continue;
    if (!byProject.has(pid)) byProject.set(pid, []);
    byProject.get(pid).push(w);
  }
  return (Array.isArray(projects) ? projects : []).filter((p) => p?.id).map((p) => {
    const all = byProject.get(p.id) || [];
    const working = all.filter((w) => w.status === "working").length;
    const queued = all.filter((w) => w.status === "queued" || w.status === "starting").length;
    const live = all.filter((w) => !FIN.has(w.status)).sort((a, b) => wTime(b) - wTime(a));
    const done = all.filter((w) => FIN.has(w.status)).sort((a, b) => wTime(b) - wTime(a));
    const shown = [...live, ...done].slice(0, HIVE_MAX_WORKERS);
    const awaiting = (Array.isArray(threads) ? threads : []).some((t) => t?.projectId === p.id && !t.archived && threadAwaitsUser(t, messages?.[t.id]));
    const cur = planned?.[p.id];
    const wave = cur && typeof cur.title === "string" ? { title: cur.title, done: Number(cur.done) || 0, total: Number(cur.total) || 0 } : null;
    return { id: p.id, name: String(p.name || "Project"), active: p.id === activeProjectId, working, queued, workers: shown, total: all.length, awaiting, wave };
  });
}

/** Balanced grid for n hive clusters on a w x h canvas: { cols, rows, cellW, cellH }. */
export function hiveGrid(n, w = 1200, h = 600) {
  const count = Math.max(1, n | 0);
  const aspect = Math.max(0.3, w / Math.max(1, h));
  let cols = Math.max(1, Math.min(count, Math.round(Math.sqrt(count * aspect))));
  let rows = Math.ceil(count / cols);
  while (cols > 1 && Math.ceil(count / (cols - 1)) === rows) { cols--; rows = Math.ceil(count / cols); }
  return { cols, rows, cellW: w / cols, cellH: h / rows };
}

/** Axial honeycomb ring coordinates (pointy-top) around a center, enough for n cells. */
function ringCoords(n, maxRing = 5) {
  const DIRS = [[1, 0], [1, -1], [0, -1], [-1, 0], [-1, 1], [0, 1]];
  const ring = [];
  for (let k = 1; ring.length < n && k < maxRing; k++) {
    let q = DIRS[4][0] * k, s = DIRS[4][1] * k;
    for (let d = 0; d < 6; d++) for (let j = 0; j < k; j++) { ring.push([q, s]); q += DIRS[d][0]; s += DIRS[d][1]; }
  }
  return ring;
}

export function createBoard(root, { onStop, getHives = null, onSelectProject = null, loadWorker = null, storage = (typeof localStorage !== "undefined" ? localStorage : null) } = {}) {
  const fullOutputs = new Map(); // v2.4.2 DAT-08: workerId -> full output fetched on demand (compact /api/state omits it)
  let mode = "project";
  try { if (storage?.getItem(GRAPH_MODE_KEY) === "all") mode = "all"; } catch { /* default */ }
  // v2.6.0 Studio: the sub-bar and the Hive View / Council area (web/studio_hive_view.js) sit above the unchanged board
  root.innerHTML = `<div class="hs-bar" data-studio-bar></div><div class="hs-view" data-studio-view hidden></div><div class="board">
    <div class="graph-wrap"><canvas aria-label="Honeycomb worker graph"></canvas>
      <div class="graph-legend"><span><i style="background:#ef4444"></i>Queen Bee</span><span><i style="background:#60a5fa"></i>working</span><span><i style="background:#34d399"></i>done</span><span><i style="background:#6b7280"></i>stopped / failed</span></div>
      <div class="graph-head"><div class="hive-seg" role="tablist" aria-label="Honeycomb graph scope"><button type="button" role="tab" data-graph-mode="project">This Project</button><button type="button" role="tab" data-graph-mode="all">All Hives</button></div><button type="button" class="hive-fit" data-graph-fit title="Fit all hives (double-click the graph)" hidden>⤢ Fit</button></div></div>
    <div class="stream"><table class="tasks"><thead><tr><th>WORKER</th><th>PROVIDER</th><th>STATUS</th><th>TASK</th><th>ELAPSED</th></tr></thead><tbody></tbody></table></div>
    <aside class="inspector" aria-label="Worker inspector"></aside>
  </div>`;
  const canvas = root.querySelector("canvas");
  const tbody = root.querySelector("tbody");
  const insp = root.querySelector(".inspector");
  let workers = []; let council = { seats: [], quick: [] }; let visible = false; let raf = 0; let nodes = []; let selected = null; let hover = null;
  // v1.2.30 All Hives: clusters in world space + a pan / zoom view that survives project switches and data refreshes
  let hives = []; let clusters = []; let view = { k: 1, x: 0, y: 0 }; let userView = false; let hoverHive = null; let flash = null; let drag = null;
  const ro = new ResizeObserver(() => { if (visible) { layout(); if (mode === "all" && !userView) fitAll(); } });
  ro.observe(canvas);
  const seg = root.querySelector(".hive-seg"); const fitBtn = root.querySelector("[data-graph-fit]");
  const syncSeg = () => {
    seg.querySelectorAll("[data-graph-mode]").forEach((b) => { const on = b.dataset.graphMode === mode; b.classList.toggle("on", on); b.setAttribute("aria-selected", String(on)); });
    fitBtn.hidden = mode !== "all"; root.querySelector(".board").dataset.graphMode = mode;
  };
  seg.addEventListener("click", (e) => { const b = e.target.closest("[data-graph-mode]"); if (b) setMode(b.dataset.graphMode); });
  fitBtn.addEventListener("click", () => { userView = false; fitAll(); });
  function setMode(m) {
    if (!GRAPH_MODES.includes(m) || m === mode) { syncSeg(); return; }
    mode = m; try { storage?.setItem(GRAPH_MODE_KEY, m); } catch { /* not persisted */ }
    hover = null; hoverHive = null; syncSeg(); layout(); if (mode === "all" && !userView) fitAll();
  }
  syncSeg();

  const recent = () => workers.filter((w) => w.role !== "queen").slice(-14);

  function refreshHives() {
    const src = typeof getHives === "function" ? (getHives() || {}) : {};
    hives = hiveModel({ ...src, workers });
  }

  /** World-space clusters on a balanced grid (one cell per project, 1..N projects). */
  function layoutHives() {
    refreshHives();
    const w = Math.max(320, canvas.clientWidth), h = Math.max(220, canvas.clientHeight - 40);
    const g = hiveGrid(hives.length, w, h);
    const r = Math.max(14, Math.min(28, Math.min(g.cellW / 9.5, g.cellH / 8.4)));
    const size = r * 1.24;
    clusters = hives.map((hv, i) => {
      const col = i % g.cols, row = Math.floor(i / g.cols);
      const inRow = row === g.rows - 1 ? hives.length - row * g.cols : g.cols; // center a short last row
      const offset = (g.cols - inRow) * g.cellW / 2;
      const cx = offset + g.cellW * (col + 0.5), cy = 40 + g.cellH * (row + 0.5) + 6;
      const ring = ringCoords(hv.workers.length, 4);
      const ws = hv.workers.map((wk, j) => { const [q, s2] = ring[j] || [0, 0]; return { w: wk, x: cx + size * Math.sqrt(3) * (q + s2 / 2), y: cy + size * 1.5 * s2, r: r * 0.95 }; });
      const reach = (hv.workers.length > 6 ? 2 : 1) * size * 1.75 + r;
      return { hive: hv, x: cx, y: cy, r, qr: r * 1.08, reach, workers: ws };
    });
  }

  function fitAll() {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!clusters.length || !w || !h) { view = { k: 1, x: 0, y: 0 }; return; }
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const c of clusters) { x0 = Math.min(x0, c.x - c.reach - 10); x1 = Math.max(x1, c.x + c.reach + 10); y0 = Math.min(y0, c.y - c.reach - 34); y1 = Math.max(y1, c.y + c.reach + 40); }
    const k = Math.max(0.3, Math.min(1.6, Math.min(w / (x1 - x0), (h - 44) / (y1 - y0))));
    view = { k, x: w / 2 - ((x0 + x1) / 2) * k, y: 44 + (h - 44) / 2 - ((y0 + y1) / 2) * k };
  }

  function layout() {
    if (mode === "all") { layoutHives(); return; }
    const w = canvas.clientWidth, h = canvas.clientHeight;
    const list = recent();
    const r = Math.max(18, Math.min(34, Math.min(w, h) / 9));
    const cx = w / 2, cy = h / 2 + 8;
    // honeycomb rings around the Queen hub (axial coordinates, pointy-top hexes)
    const DIRS = [[1, 0], [1, -1], [0, -1], [-1, 0], [-1, 1], [0, 1]];
    const ring = [];
    for (let k = 1; ring.length < list.length && k < 5; k++) {
      let q = DIRS[4][0] * k, s = DIRS[4][1] * k;
      for (let d = 0; d < 6; d++) for (let j = 0; j < k; j++) { ring.push([q, s]); q += DIRS[d][0]; s += DIRS[d][1]; }
    }
    const size = r * 1.12;
    nodes = list.map((wk, i) => {
      const [q, s] = ring[i] || [0, 0];
      return { w: wk, x: cx + size * Math.sqrt(3) * (q + s / 2), y: cy + size * 1.5 * s, r };
    });
    nodes.queen = { x: cx, y: cy, r: r * 1.15 };
  }

  function draw(t) {
    raf = visible ? requestAnimationFrame(draw) : 0;
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    if (canvas.width !== Math.round(w * dpr)) { canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr); layout(); }
    if (!nodes.queen) layout();
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const pal = boardThemePalette(document.body?.dataset?.palette === "light");
    // faint background honeycomb
    ctx.strokeStyle = pal.grid; ctx.lineWidth = 1;
    const br = 26, bx = br * Math.sqrt(3), by = br * 1.5;
    for (let y = -br, row = 0; y < h + br; y += by, row++) for (let x = (row % 2) * bx / 2 - bx; x < w + bx; x += bx) { hex(ctx, x, y, br); ctx.stroke(); }
    if (mode === "all") { drawHives(ctx, t, dpr, w, h, pal); return; }
    const Q = nodes.queen;
    // edges + pulses
    for (const n of nodes) {
      const working = n.w.status === "working";
      ctx.strokeStyle = working ? pal.edgeWorking : pal.edgeIdle;
      ctx.lineWidth = working ? 1.5 : 1;
      ctx.beginPath(); ctx.moveTo(Q.x, Q.y); ctx.lineTo(n.x, n.y); ctx.stroke();
      if (working) {
        for (let k = 0; k < 2; k++) {
          const p = ((t / 1400) + k / 2 + n.x * 0.001) % 1;
          const px = Q.x + (n.x - Q.x) * p, py = Q.y + (n.y - Q.y) * p;
          ctx.fillStyle = `rgba(245,185,66,${0.9 - p * 0.5})`;
          ctx.beginPath(); ctx.arc(px, py, 2.6, 0, TWO_PI); ctx.fill();
        }
      }
    }
    // queen hub
    const pulse = 1 + Math.sin(t / 500) * 0.04;
    hex(ctx, Q.x, Q.y, Q.r * pulse); ctx.fillStyle = pal.queenFill; ctx.fill();
    ctx.strokeStyle = "#ef4444"; ctx.lineWidth = 2; ctx.stroke();
    ctx.fillStyle = pal.queenTitle; ctx.font = "600 11px Segoe UI, system-ui"; ctx.textAlign = "center"; ctx.textBaseline = "middle";
    ctx.fillText("Queen Bee", Q.x, Q.y - 5); ctx.fillStyle = pal.queenSub; ctx.font = "10px Segoe UI, system-ui"; ctx.fillText("Fable · High", Q.x, Q.y + 9);
    for (const n of nodes) {
      const col = n.w.status === "working" ? "#60a5fa" : n.w.status === "done" ? "#34d399" : "#6b7280";
      hex(ctx, n.x, n.y, n.r);
      ctx.fillStyle = n === hover || n.w.id === selected ? pal.hexHoverFill : pal.hexFill; ctx.fill();
      ctx.strokeStyle = col; ctx.lineWidth = n.w.id === selected ? 2.4 : 1.4; ctx.stroke();
      ctx.fillStyle = providerColor(n.w.providerId); ctx.beginPath(); ctx.arc(n.x, n.y - n.r * 0.42, 3, 0, TWO_PI); ctx.fill();
      ctx.fillStyle = pal.workerName; ctx.font = "600 10px Segoe UI, system-ui";
      const name = String(beeDisplayName(n.w)).replace(/^worker-/, ""); ctx.fillText(name.length > 12 ? name.slice(0, 11) + "…" : name, n.x, n.y + 2);
      ctx.fillStyle = pal.workerSub; ctx.font = "9.5px Segoe UI, system-ui"; ctx.fillText(longName(n.w.providerId || "").split(" ").pop(), n.x, n.y + 14);
    }
    if (!nodes.length) { ctx.fillStyle = pal.emptyText; ctx.font = "12px Segoe UI, system-ui"; ctx.fillText("No workers yet — dispatch work from Chat", w / 2, Q.y + Q.r + 24); }
  }

  function drawHives(ctx, t, dpr, w, h, pal) {
    if (!clusters.length) {
      ctx.fillStyle = pal.emptyText; ctx.font = "12px Segoe UI, system-ui"; ctx.textAlign = "center"; ctx.textBaseline = "middle";
      ctx.fillText("No projects yet — add one to see its hive", w / 2, h / 2); return;
    }
    ctx.setTransform(dpr * view.k, 0, 0, dpr * view.k, dpr * view.x, dpr * view.y);
    ctx.textAlign = "center"; ctx.textBaseline = "middle";
    for (const c of clusters) {
      const hv = c.hive; const busy = hv.working > 0; const hot = c === hoverHive;
      ctx.save();
      if (!busy) ctx.globalAlpha = hv.active || hot ? 0.88 : 0.65; // idle hives rest, dimmed
      // hive halo
      const glow = busy ? 0.55 + Math.sin(t / 420 + c.x * 0.01) * 0.25 : 0;
      hex(ctx, c.x, c.y, c.reach); ctx.fillStyle = busy ? `rgba(245,185,66,${0.05 + glow * 0.05})` : pal.haloIdleFill; ctx.fill();
      if (busy) { ctx.shadowColor = "rgba(245,185,66,0.85)"; ctx.shadowBlur = 16 + glow * 14; }
      ctx.strokeStyle = hv.active ? pal.haloActiveStroke : busy ? `rgba(245,185,66,${0.35 + glow * 0.4})` : hot ? pal.haloHotStroke : pal.haloIdleStroke;
      ctx.lineWidth = hv.active ? 2 : 1.2; ctx.stroke(); ctx.shadowBlur = 0;
      // waiting on the user: a subtle rotating alert ring
      if (hv.awaiting) {
        ctx.save(); ctx.setLineDash([6, 5]); ctx.lineDashOffset = -t / 60; ctx.strokeStyle = "rgba(248,113,113,0.85)"; ctx.lineWidth = 1.6;
        hex(ctx, c.x, c.y, c.reach + 7); ctx.stroke(); ctx.restore();
      }
      // selection flash after a click
      if (flash && flash.id === hv.id) {
        const p = Math.min(1, (t - flash.t0) / 700);
        if (p < 1) { ctx.strokeStyle = `rgba(245,185,66,${1 - p})`; ctx.lineWidth = 3; hex(ctx, c.x, c.y, c.reach + 4 + p * 22); ctx.stroke(); } else flash = null;
      }
      // edges + golden sparks to working bees
      for (const n of c.workers) {
        const working = n.w.status === "working";
        ctx.strokeStyle = working ? "rgba(245,185,66,0.5)" : pal.hiveEdgeIdle; ctx.lineWidth = working ? 1.4 : 1;
        ctx.beginPath(); ctx.moveTo(c.x, c.y); ctx.lineTo(n.x, n.y); ctx.stroke();
        if (working) for (let k = 0; k < 2; k++) {
          const p = ((t / 1300) + k / 2 + n.x * 0.002) % 1;
          ctx.fillStyle = `rgba(253,224,71,${0.95 - p * 0.55})`; ctx.beginPath(); ctx.arc(c.x + (n.x - c.x) * p, c.y + (n.y - c.y) * p, 2.4, 0, TWO_PI); ctx.fill();
        }
      }
      if (busy) for (let k = 0; k < 6; k++) { // orbiting sparks around an active hive
        const a = t / 900 + (k * TWO_PI) / 6, rr = c.reach * (0.9 + 0.08 * Math.sin(t / 300 + k));
        ctx.fillStyle = `rgba(253,224,71,${0.5 + 0.4 * Math.sin(t / 200 + k)})`; ctx.beginPath(); ctx.arc(c.x + Math.cos(a) * rr, c.y + Math.sin(a) * rr, 1.8, 0, TWO_PI); ctx.fill();
      }
      // worker hexes (fill tinted by provider / model colour, stroke by status)
      for (const n of c.workers) {
        const col = n.w.status === "working" ? "#60a5fa" : n.w.status === "done" ? "#34d399" : n.w.status === "queued" || n.w.status === "starting" ? "#fbbf24" : "#6b7280";
        hex(ctx, n.x, n.y, n.r); ctx.fillStyle = pal.hexFill; ctx.fill();
        ctx.save(); ctx.globalAlpha *= 0.22; ctx.fillStyle = providerColor(n.w.providerId); ctx.fill(); ctx.restore();
        ctx.strokeStyle = n === hover ? pal.hexHoverStroke : col; ctx.lineWidth = n.w.status === "working" ? 1.8 : 1.2; ctx.stroke();
        ctx.fillStyle = providerColor(n.w.providerId); ctx.beginPath(); ctx.arc(n.x, n.y - n.r * 0.4, 2.6, 0, TWO_PI); ctx.fill();
        ctx.fillStyle = pal.workerName; ctx.font = "600 8.5px Segoe UI, system-ui";
        const name = String(beeDisplayName(n.w)).replace(/^worker-/, ""); ctx.fillText(name.length > 10 ? name.slice(0, 9) + "…" : name, n.x, n.y + 4);
      }
      // Queen hex
      const pulse = busy ? 1 + Math.sin(t / 450) * 0.05 : 1;
      hex(ctx, c.x, c.y, c.qr * pulse); ctx.fillStyle = busy ? pal.queenFillBusy : pal.queenFill; ctx.fill();
      ctx.strokeStyle = "#ef4444"; ctx.lineWidth = 2; ctx.stroke();
      ctx.fillStyle = pal.queenTitle; ctx.font = "600 10px Segoe UI, system-ui"; ctx.fillText("Queen", c.x, c.y - 4);
      ctx.fillStyle = busy ? pal.queenSubBusy : pal.queenSub; ctx.font = "9px Segoe UI, system-ui"; ctx.fillText(busy ? `${hv.working} working` : "resting", c.x, c.y + 8);
      // header: project name + status
      const top = c.y - c.reach - 16;
      ctx.font = "700 13px Segoe UI, system-ui"; ctx.fillStyle = hv.active ? pal.hiveTitleActive : pal.hiveTitle;
      const title = hv.name.length > 26 ? hv.name.slice(0, 25) + "…" : hv.name; ctx.fillText(title, c.x, top);
      // wave badge / progress under the cluster
      const by2 = c.y + c.reach + 16;
      const label = hv.wave ? `${hv.wave.title.length > 28 ? hv.wave.title.slice(0, 27) + "…" : hv.wave.title} · ${hv.wave.done}/${hv.wave.total}` : busy ? `${hv.working} working${hv.queued ? ` · ${hv.queued} queued` : ""}` : hv.awaiting ? "waiting on you" : `idle · ${hv.total} bee${hv.total === 1 ? "" : "s"}`;
      ctx.font = "600 10px Segoe UI, system-ui"; const tw = ctx.measureText(label).width + 16;
      ctx.fillStyle = hv.awaiting ? pal.badgeAwaitBg : busy ? pal.badgeBusyBg : pal.badgeIdleBg;
      ctx.beginPath(); ctx.roundRect ? ctx.roundRect(c.x - tw / 2, by2 - 9, tw, 18, 9) : ctx.rect(c.x - tw / 2, by2 - 9, tw, 18); ctx.fill();
      ctx.fillStyle = hv.awaiting ? pal.badgeAwaitText : busy ? pal.badgeBusyText : pal.badgeIdleText; ctx.fillText(label, c.x, by2);
      if (hv.wave && hv.wave.total > 0) {
        const bw = Math.max(60, tw - 10); ctx.fillStyle = pal.progTrack; ctx.fillRect(c.x - bw / 2, by2 + 12, bw, 3);
        ctx.fillStyle = "#f5b942"; ctx.fillRect(c.x - bw / 2, by2 + 12, bw * Math.min(1, hv.wave.done / hv.wave.total), 3);
      }
      ctx.restore();
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  const toWorld = (e) => canvasPointerToWorld({ clientX: e.clientX, clientY: e.clientY, rect: canvas.getBoundingClientRect(), zoom: cssZoom(canvas), mode, view });
  const hit = (e) => {
    const { x, y } = toWorld(e);
    const list = mode === "all" ? clusters.flatMap((c) => c.workers) : nodes;
    return list.find((n) => (n.x - x) ** 2 + (n.y - y) ** 2 < n.r * n.r) || null;
  };
  /** v1.2.30: the hive cluster under the pointer (its hex halo, Queen hex or header label). */
  const hitHive = (e) => {
    if (mode !== "all") return null;
    const { x, y } = toWorld(e);
    return clusters.find((c) => ((c.x - x) ** 2 + (c.y - y) ** 2 < (c.reach + 6) ** 2) || (Math.abs(c.x - x) < c.reach && y > c.y - c.reach - 30 && y < c.y - c.reach)) || null;
  };
  /** v1.2.30: select / focus a hive (the view, mode and zoom are kept). */
  function selectHive(id) {
    const c = clusters.find((x) => x.hive.id === id);
    if (!c) return false;
    flash = { id, t0: performance.now() };
    for (const x of clusters) x.hive.active = x.hive.id === id;
    onSelectProject?.(id);
    return true;
  }
  canvas.addEventListener("mousemove", (e) => {
    if (drag) {
      const z = cssZoom(canvas) || 1;
      view.x = drag.vx + (e.clientX - drag.x) / z;
      view.y = drag.vy + (e.clientY - drag.y) / z;
      if (Math.abs(e.clientX - drag.x) + Math.abs(e.clientY - drag.y) > 4) { drag.moved = true; userView = true; }
      return;
    }
    hover = hit(e); hoverHive = hover ? null : hitHive(e); canvas.style.cursor = hover || hoverHive ? "pointer" : mode === "all" ? "grab" : "default";
  });
  canvas.addEventListener("mousedown", (e) => { if (mode === "all" && e.button === 0) drag = { x: e.clientX, y: e.clientY, vx: view.x, vy: view.y, moved: false }; });
  window.addEventListener("mouseup", () => { if (drag) setTimeout(() => { drag = null; }, 0); });
  canvas.addEventListener("click", (e) => {
    if (drag?.moved) return;
    const n = hit(e);
    if (mode === "all") {
      const c = n ? clusters.find((x) => x.workers.includes(n)) : hitHive(e);
      if (c) selectHive(c.hive.id);
      if (n) inspect(n.w.id);
      return;
    }
    if (n) inspect(n.w.id);
  });
  canvas.addEventListener("wheel", (e) => {
    if (mode !== "all") return;
    e.preventDefault();
    const r = canvas.getBoundingClientRect(); const z = cssZoom(canvas) || 1;
    const sx = (e.clientX - r.left) / z, sy = (e.clientY - r.top) / z;
    const k = Math.max(0.25, Math.min(3, view.k * Math.exp(-e.deltaY * 0.0015)));
    view = { k, x: sx - ((sx - view.x) / view.k) * k, y: sy - ((sy - view.y) / view.k) * k }; userView = true;
  }, { passive: false });
  canvas.addEventListener("dblclick", () => { if (mode === "all") { userView = false; fitAll(); } });

  function renderTable() {
    const rows = [...workers].filter((w) => w.role !== "queen").reverse().slice(0, 100);
    tbody.innerHTML = rows.length ? rows.map((w) => `<tr data-id="${esc(w.id)}">
      <td title="${esc(w.id)}"><span style="color:${providerColor(w.providerId)}">●</span> ${esc(beeDisplayName(w))}</td><td>${esc(longName(w.providerId || "—"))}</td>
      <td><span class="st-pill st-${esc(w.status)}">${esc(w.status)}</span></td><td title="${esc(w.task)}">${esc(w.task || "")}</td>
      <td>${w.startedAt ? fmtElapsed((w.endedAt || Date.now()) - w.startedAt) : "—"}</td></tr>`).join("")
      : `<tr><td colspan="5" class="muted" style="padding:16px 10px">The task stream is empty.</td></tr>`;
  }
  tbody.addEventListener("click", (e) => { const tr = e.target.closest("tr[data-id]"); if (tr) inspect(tr.dataset.id); });

  function inspect(id) {
    const listed = workers.find((x) => x.id === id);
    if (!listed) return;
    selected = id;
    // v2.4.2 DAT-08: an older finished bee arrives with only its first output line; fetch the full record once
    const w = listed.outputOmitted && fullOutputs.has(id) ? { ...listed, output: fullOutputs.get(id), outputOmitted: false } : listed;
    if (w.outputOmitted && loadWorker) {
      Promise.resolve(loadWorker(id)).then((full) => {
        if (typeof full?.output !== "string") return;
        fullOutputs.set(id, full.output);
        if (selected === id && insp.classList.contains("open")) inspect(id);
      }).catch(() => {});
    }
    const reviews = Array.isArray(w.reviews) ? w.reviews : [];
    const seats = reviews.length ? reviews : (council.seats || []).map((s) => ({ seat: s, score: null, verdict: "pending", notes: "No council review recorded for this worker yet." }));
    const iters = Array.isArray(w.iterations) && w.iterations.length ? w.iterations : [{ title: `Started on ${longName(w.providerId || "")}`, at: w.startedAt }, ...(w.endedAt ? [{ title: `Finished: ${w.status}`, at: w.endedAt }] : [])];
    insp.innerHTML = `<button class="close" aria-label="Close">×</button>
      <h3 title="${esc(w.id)}">${esc(beeDisplayName(w))}</h3>
      <div class="muted" style="font-size:12px">${esc(longName(w.providerId || ""))} · <span class="st-pill st-${esc(w.status)}">${esc(w.status)}</span>${w.readOnly === false ? " · edit mode" : w.readOnly ? " · read-only" : ""}</div>
      <div class="insp-sec"><h4>TASK</h4><div style="font-size:12.5px">${esc(w.task || "—")}</div></div>
      <div class="insp-sec"><h4>REVIEW COUNCIL SCORECARDS</h4><div class="scorecards">${seats.map((s) => {
        const sc = s.score == null ? "—" : `${s.score}/10`; const col = s.verdict === "approve" ? "#34d399" : s.verdict === "revise" ? "#fbbf24" : s.verdict === "reject" ? "#f87171" : "#9ca3af";
        return `<div class="scard"><div class="sc-top"><span>${esc(longName(s.seat))}</span><span style="color:${providerColor(s.seat)}">●</span></div><div class="sc-score">${esc(sc)}</div><div class="sc-verdict" style="color:${col}">${esc(s.verdict || "")}</div><div class="sc-notes">${esc(s.notes || "")}</div></div>`;
      }).join("")}</div></div>
      <div class="insp-sec"><h4>ITERATION HISTORY</h4><ul class="iters">${iters.map((it) => `<li><b style="color:var(--text)">${esc(it.title)}</b>${it.at ? ` <span class="muted">· ${new Date(it.at).toLocaleTimeString()}</span>` : ""}${it.detail ? `<div>${esc(it.detail)}</div>` : ""}</li>`).join("")}</ul></div>
      ${w.output || w.error ? `<div class="insp-sec"><h4>OUTPUT</h4><div class="insp-out">${esc(String(w.output || w.error).slice(-6000))}${w.outputOmitted ? "<span class=\"muted\"> … loading full output</span>" : ""}</div></div>` : ""}
      ${w.status === "working" ? `<div class="insp-sec">${w.stopping ? `<button class="btn danger sm" disabled>Stopping…</button>` : `<button class="btn danger sm" data-stop>■ Stop worker</button>`}</div>` : ""}`;
    insp.classList.add("open");
    insp.querySelector(".close").onclick = () => { insp.classList.remove("open"); selected = null; };
    insp.querySelectorAll(".scard").forEach((c) => c.addEventListener("click", () => c.classList.toggle("open")));
    insp.querySelector("[data-stop]")?.addEventListener("click", () => onStop?.(w.id));
  }

  return {
    setWorkers(list) { workers = Array.isArray(list) ? list : []; renderTable(); layout(); if (mode === "all" && !userView) fitAll(); if (selected && insp.classList.contains("open")) inspect(selected); },
    setCouncil(c) { council = c || council; },
    show() { visible = true; layout(); if (mode === "all" && !userView) fitAll(); renderTable(); if (!raf) raf = requestAnimationFrame(draw); },
    // v1.2.30 All Hives
    setMode, getMode: () => mode, selectHive, fitAll: () => { userView = false; fitAll(); },
    refresh() { layout(); if (mode === "all" && !userView) fitAll(); },
    hiveClusters: () => clusters.map((c) => ({ id: c.hive.id, name: c.hive.name, active: c.hive.active, working: c.hive.working, awaiting: c.hive.awaiting, glowing: c.hive.working > 0, workers: c.workers.length, wave: c.hive.wave, ...worldToScreen(c) })),
    hide() { visible = false; cancelAnimationFrame(raf); raf = 0; },
    inspect,
  };

  /** Screen-space (CSS px, canvas-relative) centre + radius of a cluster. */
  function worldToScreen(c) { return { sx: c.x * view.k + view.x, sy: c.y * view.k + view.y, sr: c.reach * view.k }; }
}
