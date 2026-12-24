// v2.6.0 Studio tab: the sub-bar (Hive View · Kanban · Graph · Council) and the Hive View itself.
//   Macro: a cutaway of the golden stacked hive. Every department is one room of exactly the same size on one flat grid;
//          rooms never connect to each other and none is ranked above another. Active rooms glow in place.
//   Micro: one department room with its Lead bee, worker bees, the 🌼 Pollen Queue and an inspector.
// Pure DOM + inline SVG inside the main window (GPU-00): no canvas, no WebGL, no extra surface. The *Html functions are
// pure strings (unit-tested in Node); createStudioTab() owns state, clicks, pan / zoom and loading.
//
// Owns: the Studio tab bar, the hive map, the inside of a room, its inspectors, and pan and zoom of the map.
// Does NOT own: departments and jobs (server/studio.mjs), the Kanban and Graph boards (board_graph.js), the climb and job cards (hill_card.js).
// Data flow: app state -> render -> *Html strings -> paint. A click -> Studio route -> server event -> the next render.
// Partners: bees_panel.js (bee pictures, status), hill_card.js (numbers, seals), studio_council_view.js, project_wizard.js (paint).
// Rules: GPU-00, MNU-08, MNU-10, HST-05 (any number of rooms), HST-06 (details on demand), HIL-02 (measured numbers only).
import { esc } from "./api.js";
import { beeSprite, beeDisplayName, modelLabel, deptStatus, deptMatches, deptClimb, isDeptActive, activeDepts, isRunLive } from "./bees_panel.js";
import { climbDelta, fmtNum, jobPhase, waxSealText, everBuzzFormHtml } from "./hill_card.js";
import { createCouncilPane } from "./studio_council_view.js";
import { cssZoom } from "./hold_move.js";
import { arr } from "./shared_utils.js";

// ==== Small readers — counts, plurals and lists that may be missing ====
const int = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Math.floor(Number(v))) : 0);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** "7/144": the limit is the job's own (it grows with its departments), never a number the UI made up. */
const launchesText = (job) => `${int(job?.launchesUsed)}${int(job?.launchesMax) ? `/${int(job.launchesMax)}` : ""}`;
const val = (v) => (v && typeof v === "object" ? v.median ?? v.value ?? null : v ?? null);
const isNum = (v) => v !== null && v !== "" && v !== undefined && Number.isFinite(Number(v));
const bySort = (list) => arr(list).filter((d) => d && d.id && !d.archivedAt && d.archived !== true).map((d, i) => [d, i]).sort((a, b) => (Number(a[0].sort) || 0) - (Number(b[0].sort) || 0) || a[1] - b[1]).map((x) => x[0]);

export const STUDIO_SUBS = Object.freeze([["hive", "Hive View"], ["kanban", "Kanban"], ["graph", "Graph"], ["council", "Council"]]);
/** All / Active / Idle chips appear above this many departments. */
export const FILTER_CHIPS_MIN = 8;

// ==== Tab bar — views, search and filter chips ====
export function studioBarHtml({ sub = "graph", enabled = false, departments = [], filter = "all", query = "", inRoom = false } = {}) {
  const list = bySort(departments);
  const act = list.filter(isDeptActive).length;
  const seg = STUDIO_SUBS.map(([id, label]) => `<button type="button" role="tab" data-studio-sub="${id}" class="${sub === id ? "on" : ""}" aria-selected="${sub === id}">${label}</button>`).join("");
  const macro = enabled && sub === "hive" && !inRoom;
  const chips = macro && list.length > FILTER_CHIPS_MIN ? `<div class="hs-filters" role="group" aria-label="Show rooms">${[["all", "All", list.length], ["active", "Active", act], ["idle", "Idle", list.length - act]].map(([id, label, n]) => `<button type="button" data-studio-filter="${id}" class="${filter === id ? "on" : ""}" aria-pressed="${filter === id}">${label} (${n})</button>`).join("")}</div>` : "";
  return `<div class="hs-seg" role="tablist" aria-label="Studio view">${seg}</div>${chips}<span class="hs-bar-sp"></span>`
    + (macro ? `<input type="search" class="hs-search" data-keep="studio-filter" data-studio-query placeholder="Filter rooms…" aria-label="Filter rooms" value="${esc(query)}" spellcheck="false" autocomplete="off">` : "")
    + (enabled ? `<button type="button" class="btn sm" data-studio-add>+ Add Dept</button>` : "")
    + `<button type="button" class="btn sm" data-studio-wizard data-tip="Guided Creator — start a new project step by step" aria-label="Guided Creator">✨<span> Guided Creator</span></button><button type="button" class="btn sm" data-studio-setup>⚙ Studio Setup</button>`;
}

export function enablePromptHtml({ projectName = "", busy = false } = {}) {
  if (!projectName)
    return `<div class="hs-prompt" data-studio-off><div class="hs-prompt-ico" aria-hidden="true">⬢</div><h2>Open a project to use Hive Studio</h2><p>Studio gives one project its own departments. Pick a project in the sidebar, or create a new one step by step.</p><div class="hs-prompt-acts"><button type="button" class="btn primary" data-studio-wizard>✨ Guided Creator</button></div></div>`;
  return `<div class="hs-prompt" data-studio-off><div class="hs-prompt-ico" aria-hidden="true">⬢</div><h2>Hive Studio is off for ${esc(projectName)}</h2><p>Split this project into departments. Each one gets its own Lead bee, folders and memory, and the Queen hands work to the right one. Your chats and bees keep working as they do now.</p><div class="hs-prompt-acts"><button type="button" class="btn primary" data-studio-enable${busy ? " disabled" : ""}>${busy ? "Turning on…" : "Enable Hive Studio"}</button><button type="button" class="btn" data-studio-setup>Look at the setup first</button><button type="button" class="btn" data-studio-wizard>✨ Guided Creator</button></div></div>`;
}

// ==== Hive map — equal rooms on one flat grid ====
/** One size for every room; only the number of columns follows the department count. Pure. */
export function hiveGeometry(count) {
  const n = int(count);
  const big = n <= 9;
  const cols = n <= 1 ? 1 : n <= 8 ? 2 : n === 9 ? 3 : n <= 16 ? 4 : 5;
  const rows = Math.max(1, Math.ceil(n / cols));
  const [rw, rh, gap] = big ? [196, 62, 14] : [156, 54, 12];
  const gridW = n ? cols * rw + (cols - 1) * gap : 320;
  const gridH = n ? rows * rh + (rows - 1) * gap : 130;
  const wall = 62;
  const pad = 30;
  const cap = 46;
  const full = Math.max(gridW, 300) / 2 + pad + wall;
  const neck = Math.min(full, Math.max(full * 0.58, 214));
  const width = Math.ceil(full * 2 + 24);
  const gridTop = cap + 20 + 116; const sealTop = gridTop + gridH + 26; const shellBottom = sealTop + 92;
  return { n, cols, rows, rw, rh, gap, gridW, gridH, wall, pad, cap, full, neck, width, gridTop, sealTop, shellBottom, height: shellBottom + 74 };
}

const pts = (list) => list.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
const CABLES = ["#8b5cf6", "#3b82f6", "#22d3ee", "#fbbf24", "#f97316", "#ef4444", "#22c55e"]; // decorative rainbow braid
/** The hive itself: stacked hexagonal slabs, a dark cut-open interior with a golden rim, and the cable braid. */
export function hiveShellSvg(g) {
  const cx = g.width / 2;
  const top = g.cap;
  const tierH = 32;
  const span = g.shellBottom - top;
  const T = Math.max(6, Math.round(span / tierH));
  const th = span / T;
  const ease = (t) => 1 - (1 - t) ** 2;
  const half = (yMid) => {
    if (yMid < g.gridTop)
      return g.neck + (g.full - g.neck) * ease(Math.max(0, Math.min(1, (yMid - top) / (g.gridTop - top - th))));
    const low = g.sealTop - 10;
    if (yMid > low) return g.neck + (g.full - g.neck) * (1 - ((yMid - low) / (g.shellBottom - low)) ** 1.5);
    return g.full;
  };
  const tiers = Array.from({ length: T }, (_, i) => {
    const y = top + i * th;
    return { y, hw: half(y + th / 2) };
  });
  const slabs = tiers.map(({ y, hw }, i) => {
    const y1 = y + th - 3;
    const f = 20;
    const L = cx - hw;
    const R = cx + hw;
    const hole = (x, d) => `<ellipse cx="${x.toFixed(1)}" cy="${(y + th * 0.5).toFixed(1)}" rx="${d}" ry="${(d * 1.2).toFixed(1)}" fill="#fff3b0" opacity=".85"/>`;
    return `<polygon points="${pts([[L, y + 7], [L + f, y], [R - f, y], [R, y + 7], [R, y1 - 5], [R - f, y1], [L + f, y1], [L, y1 - 5]])}" fill="url(#hsAmber)"/>`
      + `<polygon points="${pts([[L, y + 7], [L + f, y], [L + f, y1], [L, y1 - 5]])}" fill="#7a3f06" opacity=".5"/><polygon points="${pts([[R, y + 7], [R - f, y], [R - f, y1], [R, y1 - 5]])}" fill="#7a3f06" opacity=".5"/>`
      + `<path d="M${L.toFixed(1)} ${(y + 7).toFixed(1)}L${(L + f).toFixed(1)} ${y.toFixed(1)}H${(R - f).toFixed(1)}L${R.toFixed(1)} ${(y + 7).toFixed(1)}" fill="none" stroke="#ffe08a" stroke-width="1.4"/><path d="M${(L + f).toFixed(1)} ${(y1 + 1.5).toFixed(1)}H${(R - f).toFixed(1)}" stroke="#ffc93d" stroke-width="2.4"/>`
      + (i % 3 === 1 ? hole(L + 36, 3.4) : "") + (i % 4 === 2 ? hole(R - 38, 3.8) : "");
  }).join("");
  const inner = tiers.slice(1, -1);
  const w = (t) => t.hw - g.wall;
  const right = inner.flatMap((t) => [[cx + w(t), t.y], [cx + w(t), t.y + th]]);
  const left = [...inner].reverse().flatMap((t) => [[cx - w(t), t.y + th], [cx - w(t), t.y]]);
  const cut = pts([...right, ...left]);
  const n0 = tiers[0].hw;
  const capPoly = pts([[cx - n0 + 20, top], [cx - n0 * 0.7, top - 34], [cx + n0 * 0.7, top - 34], [cx + n0 - 20, top], [cx + n0 * 0.72, top + 14], [cx - n0 * 0.72, top + 14]]);
  const by = g.shellBottom - 4;
  const cables = CABLES.map((c, i) => {
    const o = (i - 3) * 11;
    return `<path d="M${cx + o * 1.5} ${by}C${cx + o * 1.5} ${by + 26} ${cx + o * 0.75} ${by + 24} ${cx + o * 0.8} ${by + 44}S${cx + o * 1.3} ${by + 66} ${cx + o * 1.7} ${by + 78}" fill="none" stroke="#0b0c0f" stroke-width="10"/><path d="M${cx + o * 1.5} ${by}C${cx + o * 1.5} ${by + 26} ${cx + o * 0.75} ${by + 24} ${cx + o * 0.8} ${by + 44}S${cx + o * 1.3} ${by + 66} ${cx + o * 1.7} ${by + 78}" fill="none" stroke="${c}" stroke-width="7" stroke-dasharray="5 1.4"/>`;
  }).join("");
  return `<svg class="hs-shell" width="${g.width}" height="${g.height}" viewBox="0 0 ${g.width} ${g.height}" aria-hidden="true"><defs><linearGradient id="hsAmber" x1="0" x2="1"><stop offset="0" stop-color="#b45f0a"/><stop offset=".14" stop-color="#f2a01f"/><stop offset=".5" stop-color="#ffc246"/><stop offset=".86" stop-color="#f2a01f"/><stop offset="1" stop-color="#b45f0a"/></linearGradient>`
    + `<linearGradient id="hsCut" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#1b1a19"/><stop offset=".5" stop-color="#111317"/><stop offset="1" stop-color="#171614"/></linearGradient><pattern id="hsComb" width="28" height="48.5" patternUnits="userSpaceOnUse"><path d="M14 0v8M14 40.5v8M14 8l14 8v16.5l-14 8-14-8V16z" fill="none" stroke="#ffe9a8" stroke-width="1.6" opacity=".75"/></pattern></defs>`
    + `${cables}<rect x="${cx - 46}" y="${by + 36}" width="92" height="9" rx="4" fill="#23262c" stroke="#4a4e54"/>${slabs}<polygon points="${capPoly}" fill="#f7ad2c"/><polygon points="${capPoly}" fill="url(#hsComb)" stroke="#ffe08a" stroke-width="1.6"/>`
    + `<polygon points="${cut}" fill="url(#hsCut)" stroke="#ffd76a" stroke-width="5" stroke-linejoin="round"/><polygon points="${cut}" fill="none" stroke="#8a4b08" stroke-width="1.5" stroke-linejoin="round"/></svg>`;
}

export function filterRooms(departments, { filter = "all", query = "" } = {}) {
  return bySort(departments).filter((d) => (filter === "active" ? isDeptActive(d) : filter === "idle" ? !isDeptActive(d) : true) && deptMatches(d, query));
}

export function roomHtml(d, job = null) {
  const st = deptStatus(d, job);
  const on = isDeptActive(d);
  return `<button type="button" class="hs-room hs-${esc(st.key)}${on ? " on" : ""}" data-room="${esc(d.id)}" data-tip="${esc([d.name, d.scope].filter(Boolean).join(" · "))}"><span class="hs-room-ico" aria-hidden="true">${esc(d.icon || "🐝")}</span><span class="hs-room-t"><b>${esc(d.name)}</b><span class="hs-room-st">${on ? `<i class="hs-dot" aria-hidden="true"></i>` : ""}${esc(st.label)}</span></span></button>`;
}

/** The whole hive. queen: { label, color, working }. */
export function macroHtml({ departments = [], job = null, queen = {}, filter = "all", query = "", zoomPct = 100 } = {}) {
  const all = bySort(departments);
  const shown = filterRooms(all, { filter, query });
  const g = hiveGeometry(all.length);
  const act = all.filter(isDeptActive).length;
  const left = (w) => ((g.width - w) / 2).toFixed(1);
  const seal = job?.waxSeal || { status: "idle" };
  const phase = jobPhase(job);
  const rooms = !all.length ? `<div class="hs-empty in-hive"><b>No departments yet</b><span>Start from a preset or add your own.</span><div><button type="button" class="btn sm primary" data-studio-setup>Open Studio Setup</button></div></div>`
    : !shown.length ? `<div class="hs-empty in-hive"><b>No room matches</b><button type="button" class="btn sm" data-studio-clear>Show all rooms</button></div>` : shown.map((d) => roomHtml(d, job)).join("");
  const run = phase === "live" ? `<button type="button" class="btn sm" data-job-stop="after_cycle" data-run-kind="studio" data-run-id="${esc(job.id)}">Stop after this cycle</button><button type="button" class="btn sm danger" data-job-stop="now" data-run-kind="studio" data-run-id="${esc(job.id)}">Stop job now</button>` : phase === "paused" ? `<button type="button" class="btn sm" data-job-resume="${esc(job.id)}">Resume job</button>` : "";
  return `<div class="hs-macro"><div class="hs-pan" data-hive-pan data-no-hold data-no-drag><div class="hs-hive" data-hive style="width:${g.width}px;height:${g.height}px">${hiveShellSvg(g)}`
    + `<div class="hs-queen${queen.working ? " on" : ""}" style="left:${left(236)}px;top:${g.cap + 42}px;--bc:${esc(queen.color || "var(--accent)")}" data-queen-chamber><b>👑 Queen's Chamber</b><span>${esc(queen.label || "Queen Bee")} · ${queen.working ? "Reviewing" : "Standby"}</span></div>`
    + `<div class="hs-grid" data-hive-grid data-cols="${g.cols}" style="left:${left(g.gridW)}px;top:${g.gridTop}px;width:${g.gridW}px;min-height:${g.gridH}px;grid-template-columns:${all.length && shown.length ? `repeat(${g.cols}, ${g.rw}px)` : "minmax(0, 1fr)"};grid-auto-rows:${all.length && shown.length ? `${g.rh}px` : "auto"};gap:${g.gap}px">${rooms}</div>`
    + `<button type="button" class="hs-seal hs-seal-${esc(seal.status || "idle")}" style="left:${left(236)}px;top:${g.sealTop}px" data-wax-seal${phase === "none" || phase === "closed" || seal.status === "running" ? " disabled" : ""} data-tip="${phase === "none" || phase === "closed" ? "Runs build, tests and guards once a Studio job has work to certify" : "Run build, tests and guards on this job's work"}"><b>🍯 Wax Seal</b><span>${esc(waxSealText(seal))}</span></button>`
    + `</div></div><footer class="hs-foot"><span>${plural(all.length, "Department")} (${act} active · ${all.length - act} idle)${all.length ? " · Click any room to enter" : ""}</span><span class="hs-bar-sp"></span>${run}${job?.id ? `<span>${launchesText(job)} launches used</span>` : ""}<span class="hs-zoom" role="group" aria-label="Zoom"><span data-hs-zoom-label>Zoom ${int(zoomPct)}%</span><button type="button" data-hs-zoom="-" aria-label="Zoom out">−</button><button type="button" data-hs-zoom="+" aria-label="Zoom in">+</button><button type="button" data-hs-zoom="fit">Fit</button></span></footer></div>`;
}

// ==== Inside a room — Lead, bees, waiting tasks and the inspectors ====
const SPOTS = Object.freeze([[20, 52], [80, 52], [34, 82], [66, 82], [50, 56]]); // % of the room; every spot stands on the floor and no two name tags meet
const DESK = `<svg class="hs-desk" viewBox="0 0 96 44" aria-hidden="true"><path d="M6 14 48 2l42 12-42 13z" fill="#4a4d55"/><path d="M6 14v14l42 14V27z" fill="#2b2e35"/><path d="M90 14v14L48 42V27z" fill="#22252b"/><path d="M34 3h22v12H34z" fill="#15171b" stroke="#5a5e67"/><path d="M37 6h12M37 9h8" stroke="#f5b942" stroke-width="1.2"/></svg>`;
const ROOM_SVG = `<svg class="hs-roomsvg" viewBox="0 0 640 580" preserveAspectRatio="xMidYMid meet" aria-hidden="true"><defs><linearGradient id="hsGlassL" x1="0" x2="1"><stop offset="0" stop-color="#e08a16" stop-opacity=".78"/><stop offset="1" stop-color="#ffd873" stop-opacity=".5"/></linearGradient><linearGradient id="hsGlassB" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffd873" stop-opacity=".78"/><stop offset="1" stop-color="#d9851a" stop-opacity=".52"/></linearGradient><pattern id="hsFloor" width="84" height="98" patternUnits="userSpaceOnUse" patternTransform="scale(1 .62)"><path d="M42 0v17M42 81v17M42 17l42 24v0L42 17 0 41v0M0 41v16l42 24 42-24V41" fill="none" stroke="#8a6426" stroke-width="1.5" opacity=".55"/></pattern></defs>`
  + `<polygon points="20,120 130,52 510,52 620,120 620,410 320,560 20,410" fill="#17181b" stroke="#c97a14" stroke-width="7" stroke-linejoin="round"/><polygon points="24,406 136,196 504,196 616,406 320,554" fill="#23252a"/><polygon points="24,406 136,196 504,196 616,406 320,554" fill="url(#hsFloor)"/>`
  + `<polygon points="24,122 132,56 136,196 24,406" fill="url(#hsGlassL)" stroke="#ffd76a" stroke-width="3"/><polygon points="616,122 508,56 504,196 616,406" fill="url(#hsGlassL)" stroke="#ffd76a" stroke-width="3"/><polygon points="132,56 508,56 504,196 136,196" fill="url(#hsGlassB)" stroke="#ffd76a" stroke-width="3"/>`
  + `<path d="M226 56l3 140M320 56v140M414 56l-3 140M78 89l2 212M562 89l-2 212" stroke="#fff0b8" stroke-width="2" opacity=".7"/><path d="M150 66 190 66 160 186 142 186zM430 66 448 66 428 186 420 186z" fill="#fff" opacity=".16"/><path d="M24 410 320 558 616 410" fill="none" stroke="#ffb52e" stroke-width="4"/></svg>`;

const EFFORT = { low: "Low", medium: "Medium", high: "High", xhigh: "Extra" };
const POLLEN = { done: ["ok", "✓"], working: ["on", "●"], running: ["on", "●"], reviewing: ["on", "●"], failed: ["bad", "✕"], cancelled: ["off", "–"], skipped: ["off", "–"], paused_on_restart: ["wait", "‖"] };

/** Workers of a room: running first, then queued, then the most recent finished ones. */
export function roomWorkers(deptId, workers = [], detailWorkers = []) {
  const live = new Map(arr(workers).filter((w) => w && w.id).map((w) => [w.id, w]));
  const out = new Map();
  for (const w of [...arr(detailWorkers), ...arr(workers).filter((x) => x?.deptId === deptId)])
    if (w?.id && w.role !== "queen") out.set(w.id, { ...w, ...(live.get(w.id) || {}) });
  const rank = (w) => (w.status === "working" ? 0 : w.status === "queued" || w.status === "starting" ? 1 : 2);
  const at = (w) => Number(w.endedAt || w.startedAt || w.queuedAt) || 0;
  return [...out.values()].sort((a, b) => rank(a) - rank(b) || (rank(a) === 2 ? at(b) - at(a) : at(a) - at(b)));
}
const workerState = (w) => (w.status === "working" ? "Working" : w.status === "queued" || w.status === "starting" ? "Queued" : w.status === "done" ? "✓ Done" : w.status === "failed" ? "Failed" : w.status === "blocked" ? "Blocked" : "Stopped");
const row = (label, html) => `<div class="hs-dl"><dt>${label}</dt><dd>${html}</dd></div>`;

export function pollenQueueHtml(tasks) {
  const list = arr(tasks);
  const done = list.filter((t) => t.status === "done").length;
  return `<section class="hs-pollen" data-pollen><h4>🌼 Pollen Queue${list.length ? ` <span class="muted">${done}/${list.length} done</span>` : ""}</h4>${list.length ? `<ul data-keep-scroll="pollen">${list.map((t) => { const [cls, mark] = POLLEN[t.status] || ["wait", "○"]; return `<li class="hs-p-${cls}" data-task-status="${esc(t.status || "queued")}"><i aria-hidden="true">${mark}</i><span>${esc(t.brief || t.summary || "Task")}</span><small>${esc([t.workerName, int(t.attempt) > 1 ? `attempt ${int(t.attempt)}` : "", String(t.status || "queued").replace(/_/g, " "), t.verdict].filter(Boolean).join(" · "))}</small></li>`; }).join("")}</ul>` : `<p class="muted">No tasks yet. The Lead fills this list when the Queen hands the department work.</p>`}</section>`;
}

export function workerInspectorHtml(w, { job = null, dept = null, live = "", color = () => "#f5b942", shortName = (p) => p } = {}) {
  if (!w)
    return `<div class="hs-empty"><b>No bee selected</b><span>Click a bee in the room to see what it is doing.</span></div>`;
  const c = deptClimb(dept, job);
  const own = c && (!c.workerId || c.workerId === w.id) && w.status === "working" ? c : null;
  const files = [w.files, w.changedFiles, w.paths].find((x) => Array.isArray(x) && x.length) || [];
  const d = own ? climbDelta(own) : null;
  const a = own ? val(own.baseline) : null;
  const b = own ? val(own.best) : null;
  const visual = own && (own.kind === "picture" || own.kind === "constrained_perf_visual");
  const vs = own?.visual?.status ?? own?.visualStatus ?? null;
  const tries = int(w.attempt ?? w.retryCount);
  const log = String(live || w.output || w.lastActivityText || "").trimEnd().slice(-1600);
  return `<div class="hs-insp-w" data-inspect-worker="${esc(w.id)}"><h3>${beeSprite(color(w.providerId), { size: 26 })}<span>${esc(beeDisplayName(w))}</span></h3><div class="hs-chips"><span class="hs-chip" style="color:${esc(color(w.providerId))}">${esc(modelLabel(w, shortName))}</span><span class="hs-chip">${esc(workerState(w))}</span>${own ? `<span class="hs-chip warn">🍯 Climb ${int(own.attempt)}/${int(own.maxAttempts)}</span>` : ""}</div>`
    + `<div class="hs-acts">${w.worktree?.branch && !w.worktreeRemovedAt ? `<button type="button" class="btn sm" data-wt-diff="${esc(w.worktree.ownerId || w.id)}">View Diff</button>` : w.snapshotId || job?.snapshotId ? `<button type="button" class="btn sm" data-hs-review="${esc(w.snapshotId || job.snapshotId)}">View Diff</button>` : `<button type="button" class="btn sm" disabled data-tip="This bee has no changes of its own to compare yet">View Diff</button>`}${w.status === "working" || w.status === "queued" ? `<button type="button" class="btn sm danger" data-stop="${esc(w.id)}"${w.stopping ? " disabled" : ""}>${w.stopping ? "Stopping…" : "Stop ■"}</button>` : ""}</div>`
    + `<dl>${row("Task", esc(w.task || "—"))}${files.length ? row(files.length === 1 ? "File" : "Files", files.slice(0, 6).map((f) => `<code>${esc(typeof f === "string" ? f : f?.path || "")}</code>`).join("<br>") + (files.length > 6 ? `<br><span class="muted">+${files.length - 6} more</span>` : "")) : ""}`
    + (own && isNum(a) ? row("Performance Gate", `${esc(fmtNum(a))} → ${isNum(b) ? esc(fmtNum(b)) : "—"} ${esc(own.unit || "")}${d ? ` <span class="hs-chip ${d.better ? "ok" : "bad"}">${d.pct > 0 ? "+" : ""}${esc(d.pct.toFixed(1))}%</span>` : ""}`) : "")
    + (visual ? row("Visual Ref Gate", vs === "passed" || vs === true ? `<span class="hs-ok">Matches the reference ✓</span>` : vs === "failed" || vs === false ? `<span class="hs-bad">Does not match yet</span>` : "Not checked yet") : "")
    + (EFFORT[w.effort] ? row("Effort", `${EFFORT[w.effort]}${tries > 1 ? ` <span class="hs-chip">attempt ${tries}</span>` : ""}`) : "") + (w.routingReason ? row("Why this model", esc(w.routingReason)) : "") + (w.error ? row("Problem", `<span class="hs-bad">${esc(w.error)}</span>`) : "") + `</dl>`
    + (log ? `<pre class="hs-log" data-keep-scroll="log" aria-label="Latest output">${esc(log)}</pre>` : "") + `</div>`;
}

export function leadInspectorHtml({ dept, detail = null, loading = false, error = "", memText = "", memKind = "rule", memoryOn = true, lead = "" } = {}) {
  const mem = arr(detail?.memory).filter((m) => !m.supersededBy);
  const msgs = arr(detail?.leadMessages);
  const owns = arr(dept?.owns);
  const s = detail?.leadSuggestion || dept?.leadSuggestion || null;
  return `<div class="hs-insp-l" data-inspect-lead><h3><span>Department Lead</span></h3><div class="hs-chips"><span class="hs-chip">${esc(lead)}</span></div>${s?.reason ? `<p class="muted">${esc(s.reason)}</p>` : ""}${s?.skippedNote ? `<p class="muted">${esc(s.skippedNote)}</p>` : ""}`
    + `<h4>Owned folders</h4>${owns.length ? `<div class="hs-chips">${owns.map((p) => `<code>${esc(p)}</code>`).join("")}</div>` : `<p class="muted">None yet. Without folders this department cannot write files.</p>`}`
    + `<h4>Memory (${mem.length})${mem.length ? ` <button type="button" class="hs-link" data-mem-clear>Clear</button>` : ""}</h4>${memoryOn ? "" : `<p class="muted">Department Memory is off, so new chats do not read these.</p>`}${error ? `<div class="hs-err">${esc(error)} <button type="button" class="btn sm" data-detail-retry>Retry</button></div>` : loading && !detail ? `<p class="muted">Loading…</p>` : mem.length ? `<ul class="hs-mem">${mem.map((m) => `<li${m.pinned ? ' class="pin"' : ""}><small>${esc(m.kind || "note")}${m.pinned ? " · pinned" : ""}</small><span>${esc(m.text)}</span><div><button type="button" class="hs-link" data-mem-pin="${esc(m.id)}" aria-pressed="${Boolean(m.pinned)}">${m.pinned ? "Unpin" : "Pin"}</button><button type="button" class="hs-link" data-mem-edit="${esc(m.id)}">Replace…</button></div></li>`).join("")}</ul>` : `<p class="muted">Nothing saved yet.</p>`}`
    + `<form class="hs-memadd" data-mem-form><select data-mem-kind data-keep="mem-kind" aria-label="Kind">${["rule", "decision", "note"].map((k) => `<option value="${k}"${k === memKind ? " selected" : ""}>${k[0].toUpperCase()}${k.slice(1)}</option>`).join("")}</select><input type="text" data-mem-text data-keep="mem-text" maxlength="2000" placeholder="Add something this department should remember" aria-label="Memory text" value="${esc(memText)}"><button type="submit" class="btn sm">Add</button></form>`
    + `<h4>Lead messages</h4>${msgs.length ? `<div class="hs-msgs">${msgs.slice(-20).map((m) => `<div><small>${esc(m.role === "user" ? "Queen" : m.role || "Lead")}</small><p>${esc(m.text)}</p></div>`).join("")}</div>` : `<p class="muted">No messages yet.</p>`}<button type="button" class="hs-link" data-dept-peek="${esc(dept?.id)}">Read the whole thread beside the chat</button></div>`;
}

export function leadLabel(d, shortName = (p) => p) {
  const pin = d?.leadSlot ?? d?.modelPin ?? null;
  const s = d?.leadSuggestion || null;
  if (s?.label) return s.label;
  if (pin?.providerId)
    return [pin.model || shortName(pin.providerId), EFFORT[pin.effort] || ""].filter(Boolean).join(" ");
  return "Auto";
}
/** inherit / on / off against the project switch. */
export const modeOn = (mode, projectOn) => (mode === "on" ? true : mode === "off" ? false : Boolean(projectOn));

export function microHtml({ dept, job = null, studio = {}, detail = null, detailLoading = false, detailError = "", workers = [], selectedId = null, tab = "worker", live = "", memText = "", memKind = "rule", color = () => "#f5b942", shortName = (p) => p } = {}) {
  if (!dept) return `<div class="hs-empty"><b>This department is gone</b><button type="button" class="btn sm" data-hs-back>← Back to Hive</button></div>`;
  const list = roomWorkers(dept.id, workers, detail?.workers);
  const seats = list.slice(0, SPOTS.length);
  const more = list.slice(SPOTS.length);
  const sel = list.find((w) => w.id === selectedId) || list[0] || null;
  const st = deptStatus(dept, job); const lead = leadLabel(dept, shortName); const climbOn = modeOn(dept.climbMode, studio?.honeyClimbEnabled); const memN = detail ? arr(detail.memory).filter((m) => !m.supersededBy).length : int(dept.memoryCount);
  const leadPid = dept.leadSuggestion?.providerId || (dept.leadSlot ?? dept.modelPin)?.providerId || null; const buzz = studio?.everBuzzEnabled && !isRunLive(job?.everBuzz) && jobPhase(job) !== "live";
  const bee = (w, i) => {
    const on = tab === "worker" && sel?.id === w.id;
    const idle = w.status !== "working";
    return `<button type="button" class="hs-bee${on ? " sel" : ""}${idle ? " rest" : ""}" data-worker-sel="${esc(w.id)}" aria-pressed="${on}" style="left:${SPOTS[i][0]}%;top:${SPOTS[i][1]}%;--bc:${esc(color(w.providerId))}">${DESK}${beeSprite(color(w.providerId), { size: 58 })}<span class="hs-tag"><b>${esc(beeDisplayName(w))}</b><small>${esc([modelLabel(w, shortName), workerState(w)].filter(Boolean).join(" · "))}</small></span></button>`;
  };
  return `<div class="hs-micro" data-micro="${esc(dept.id)}"><header class="hs-mhead"><button type="button" class="btn sm" data-hs-back>← Back to Hive</button><span class="hs-mico" aria-hidden="true">${esc(dept.icon || "🐝")}</span><div class="hs-mt"><h2>${esc(dept.name)}</h2><div class="hs-chips"><span class="hs-chip">Lead: ${esc(lead)}</span><span class="hs-chip">Spend: ${launchesText({ launchesUsed: dept.launchesUsed, launchesMax: job?.launchesMax })}</span><button type="button" class="hs-chip" data-insp-tab="lead">Memory: ${memN} ${memN === 1 ? "rule" : "rules"}</button><span class="hs-chip${climbOn ? " warn" : ""}">🍯 Climb ${climbOn ? "ON" : "OFF"}</span></div></div><span class="hs-bar-sp"></span>${buzz ? `<button type="button" class="btn sm" data-hs-buzz>Start 🐝 Ever-Buzz (∞)…</button>` : ""}<button type="button" class="btn sm" data-hs-dept-settings="${esc(dept.id)}">⚙ Dept Settings</button></header>`
    + `<div class="hs-mbody"><div class="hs-mleft"><div class="hs-stage"><div class="hs-scene">${ROOM_SVG}<button type="button" class="hs-bee lead${tab === "lead" ? " sel" : ""}${isDeptActive(dept) ? "" : " rest"}" data-insp-tab="lead" data-lead-bee aria-pressed="${tab === "lead"}" style="left:50%;top:22%;--bc:${esc(leadPid ? color(leadPid) : "var(--accent)")}">${DESK}${beeSprite(leadPid ? color(leadPid) : "#f5b942", { size: 70, crown: true })}<span class="hs-tag up"><b>Lead</b><small>${esc(lead)}</small></span></button>${seats.map(bee).join("")}${seats.length ? "" : `<div class="hs-quiet">No worker bees in this room right now</div>`}</div></div>${more.length ? `<div class="hs-more">${more.map((w) => `<button type="button" class="hs-chip" data-worker-sel="${esc(w.id)}">${esc(beeDisplayName(w))} · ${esc(workerState(w))}</button>`).join("")}</div>` : ""}${pollenQueueHtml(detail?.pollenQueue)}</div>`
    + `<aside class="hs-insp"><div class="hs-seg" role="tablist" aria-label="Inspector"><button type="button" role="tab" data-insp-tab="worker" class="${tab === "worker" ? "on" : ""}" aria-selected="${tab === "worker"}">Selected Worker</button><button type="button" role="tab" data-insp-tab="lead" class="${tab === "lead" ? "on" : ""}" aria-selected="${tab === "lead"}">Dept Lead &amp; Memory (${memN})</button></div><div class="hs-insp-b" data-keep-scroll="insp">${tab === "lead" ? leadInspectorHtml({ dept, detail, loading: detailLoading, error: detailError, memText, memKind, memoryOn: modeOn(dept.memoryMode, studio?.memoryEnabled !== false), lead }) : workerInspectorHtml(sel, { job, dept, live, color, shortName })}</div></aside></div></div>`;
}

// ==== Dialog and repaint helpers — also used by the project creator ====
/** Another dialog lies above el's own one. A dialog opened over Settings sits inside a .modal-overlay itself, which does not count. */
export const overlayAbove = (el) => [...document.querySelectorAll(".modal-overlay")].some((o) => !o.contains(el));

/**
 * Replace el's markup only when it changed, keeping what the user was doing: focus + caret of the focused
 * [data-keep="key"] field and the scroll position of every [data-keep-scroll="key"] box. Returns true when it re-rendered.
 */
const painted = new WeakMap();
export function paint(el, html) {
  if (!el || painted.get(el) === html) return false;
  const doc = el.ownerDocument;
  const ae = doc?.activeElement;
  const inside = ae && ae !== el && el.contains(ae) ? ae : null;
  const key = inside?.dataset?.keep || null;
  let caret = null;
  try { caret = key ? [inside.selectionStart, inside.selectionEnd] : null; } catch { /* no caret */ }
  const scroll = new Map([...el.querySelectorAll("[data-keep-scroll]")].map((b) => [b.dataset.keepScroll, b.scrollTop]));
  el.innerHTML = html;
  painted.set(el, html);
  for (const b of el.querySelectorAll("[data-keep-scroll]"))
    if (scroll.get(b.dataset.keepScroll)) b.scrollTop = scroll.get(b.dataset.keepScroll);
  if (key) {
    const f = [...el.querySelectorAll("[data-keep]")].find((x) => x.dataset.keep === key);
    if (f) {
      f.focus({ preventScroll: true });
      try { if (caret?.[0] != null) f.setSelectionRange(caret[0], caret[1]); } catch { /* no caret */ }
    }
  }
  return true;
}

// ==== Controller — what is open, and one render for all of it ====
const SUB_KEY = "hmd_studio_sub";
/**
 * createStudioTab(root, deps): root is #view-board after createBoard() built it. deps:
 *  api, toast, confirmBox, promptText, modal, color, shortName, storage,
 *  getContext() -> { projectId, projectName, threadId, studio, summary, workers, queen }, liveText(workerId),
 *  board (createBoard handle), getKanban() -> the Graph | Kanban handle, cards (createStudioCards handle),
 *  openSetup({ deptId, add }), setEnabled(on), stopWorker(id), worktreeAction(btn), peekDept(dept), reviewFiles(snapshotId), refresh().
 */
export function createStudioTab(root, deps) {
  const bar = root.querySelector("[data-studio-bar]");
  const view = root.querySelector("[data-studio-view]");
  const boardEl = root.querySelector(".board");
  const { api, toast, storage = null } = deps;
  let visible = false;
  let choice = null;
  let lastProject;
  let filter = "all";
  let query = "";
  let deptId = null;
  let tab = "worker";
  let workerId = null;
  let memText = "";
  let memKind = "rule";
  let enabling = false;
  let cam = { fit: true, k: 1, x: 0, y: 0 };
  let drag = null;
  let dragged = false;
  let boardShown = false;
  // Memory, briefs and results of a room are loaded when it is opened. They never travel with the app state (HST-06).
  const details = new Map(); // deptId -> { data, loading, error }
  try {
    const v = storage?.getItem(SUB_KEY);
    if (STUDIO_SUBS.some(([id]) => id === v)) choice = v;
  } catch { /* default */ }
  const ctx = () => deps.getContext() || {};
  const isOn = (c) => c.studio?.enabled === true;
  /** Hive View is home while Studio is ON; with Studio OFF the tab opens on the Graph exactly as before. */
  const current = (c = ctx()) => choice || (isOn(c) ? "hive" : "graph");
  const departments = (c) => arr(c.summary?.departments);
  const council = createCouncilPane({ api, toast, getProjectId: () => ctx().projectId || null, getThreadId: () => ctx().threadId || null, getCurrentHash: () => ctx().summary?.activeJob?.integrationHead || null, rerender: () => render() });

  function syncBoard(show) {
    if (show === boardShown) return;
    boardShown = show;
    if (show) deps.board.show(); else deps.board.hide();
  }
  function render() {
    if (!visible) return;
    const c = ctx();
    if (c.projectId !== lastProject) {
      lastProject = c.projectId;
      deptId = null;
      workerId = null;
      filter = "all";
      query = "";
      memText = "";
      cam = { fit: true, k: 1, x: 0, y: 0 };
    }
    const sub = current(c);
    const on = isOn(c);
    const list = departments(c);
    const dept = deptId ? list.find((d) => d.id === deptId) || null : null;
    const inRoom = on && Boolean(deptId);
    if (list.length <= FILTER_CHIPS_MIN) filter = "all"; // the chips that would reset it are hidden
    paint(bar, studioBarHtml({ sub, enabled: on, departments: list, filter, query, inRoom }));
    const graph = sub === "graph" || sub === "kanban";
    boardEl.hidden = !graph;
    view.hidden = graph;
    root.dataset.studioSub = sub;
    if (graph) {
      const k = deps.getKanban?.();
      if (k?.setView && k.view?.() !== sub) k.setView(sub);
      syncBoard(true);
      return;
    }
    syncBoard(false);
    if (sub === "council") {
      council.load();
      paint(view, council.html());
      return;
    }
    if (!on) {
      paint(view, enablePromptHtml({ projectName: c.projectId ? c.projectName || "this project" : "", busy: enabling }));
      return;
    }
    const job = c.summary?.activeJob || null;
    if (inRoom) {
      const det = details.get(deptId) || {};
      if (dept && !det.data && !det.loading && !det.error) loadDetail(deptId);
      const cur = details.get(deptId) || {};
      const pool = roomWorkers(deptId, c.workers, cur.data?.workers);
      const sel = pool.find((w) => w.id === workerId) || pool[0] || null;
      paint(view, microHtml({ dept, job, studio: c.studio, detail: cur.data || null, detailLoading: Boolean(cur.loading), detailError: cur.error || "", workers: c.workers, selectedId: sel?.id || null, tab, live: sel ? deps.liveText?.(sel.id) || "" : "", memText, memKind, color: deps.color, shortName: deps.shortName }));
      return;
    }
    if (paint(view, macroHtml({ departments: list, job, queen: c.queen || {}, filter, query, zoomPct: Math.round(cam.k * 100) })))
      applyCam();
  }

  // ==== Pan and zoom — one CSS transform, so the map stays sharp ====
  function applyCam() {
    const box = view.querySelector("[data-hive-pan]");
    const hive = view.querySelector("[data-hive]");
    if (!box || !hive) return;
    const w = hive.offsetWidth;
    const h = hive.offsetHeight;
    const W = box.clientWidth;
    const H = box.clientHeight;
    if (!w || !W) return;
    if (cam.fit) {
      cam.k = Math.max(0.25, Math.min(1.25, (W - 16) / w, (H - 12) / h));
      cam.x = (W - w * cam.k) / 2;
      cam.y = Math.max(4, (H - h * cam.k) / 2);
    }
    hive.style.transform = `translate(${cam.x.toFixed(1)}px, ${cam.y.toFixed(1)}px) scale(${cam.k.toFixed(4)})`;
    const label = view.querySelector("[data-hs-zoom-label]");
    if (label) label.textContent = `Zoom ${Math.round(cam.k * 100)}%`;
  }
  function zoomBy(f, px = null, py = null) {
    const box = view.querySelector("[data-hive-pan]");
    if (!box) return;
    const x = px ?? box.clientWidth / 2;
    const y = py ?? box.clientHeight / 2;
    const k = Math.max(0.25, Math.min(3, cam.k * f));
    const r = k / cam.k;
    cam = { fit: false, k, x: x - (x - cam.x) * r, y: y - (y - cam.y) * r };
    applyCam();
  }
  const ro = typeof ResizeObserver === "function" ? new ResizeObserver(() => {
    if (visible && cam.fit) applyCam();
  }) : null;
  ro?.observe(view);
  view.addEventListener("wheel", (e) => {
    const box = e.target.closest?.("[data-hive-pan]");
    if (!box || e.altKey || e.ctrlKey) return; // Alt / Ctrl + wheel belong to the app-wide zooms
    e.preventDefault();
    const r = box.getBoundingClientRect();
    const z = cssZoom(box);
    zoomBy(e.deltaY < 0 ? 1.1 : 1 / 1.1, (e.clientX - r.left) / z, (e.clientY - r.top) / z);
  }, { passive: false });
  view.addEventListener("pointerdown", (e) => {
    dragged = false;
    const box = e.button === 0 && e.target.closest?.("[data-hive-pan]");
    if (box) drag = { id: e.pointerId, x: e.clientX, y: e.clientY, cx: cam.x, cy: cam.y, z: cssZoom(box), box };
  });
  view.addEventListener("pointermove", (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    if (!dragged) {
      if (Math.hypot(dx, dy) < 5) return;
      dragged = true;
      try { drag.box.setPointerCapture(e.pointerId); } catch { /* pointer gone */ }
    }
    cam = { fit: false, k: cam.k, x: drag.cx + dx / drag.z, y: drag.cy + dy / drag.z };
    applyCam();
  });
  for (const t of ["pointerup", "pointercancel"]) view.addEventListener(t, () => { drag = null; });

  // ==== Data and actions — room details, memory, switching Studio on ====
  async function loadDetail(id, { quiet = false } = {}) {
    const old = details.get(id) || {};
    if (old.loading) {
      old.again = true;
      return;
    }
    const rec = { data: old.data || null, loading: true, error: "" };
    details.set(id, rec);
    if (!quiet && deptId === id) render();
    try { const r = await api(`/api/v2/studio/departments/${encodeURIComponent(id)}/detail`); rec.data = { ...r, pollenQueue: arr(r?.pollenQueue), memory: arr(r?.memory) }; } catch (e) { rec.error = `This room could not be loaded: ${e.message}`; }
    rec.loading = false;
    if (deptId === id) render();
    if (rec.again) {
      rec.again = false;
      loadDetail(id, { quiet: true });
    }
  }
  let detailT = 0;
  const detailSoon = () => {
    clearTimeout(detailT);
    detailT = setTimeout(() => {
      for (const id of [...details.keys()]) if (id !== deptId) details.delete(id);
      if (deptId && visible) loadDetail(deptId, { quiet: true });
    }, 350);
  };
  async function memory(body, okText) {
    const id = deptId;
    if (!id) return false;
    try {
      await api(`/api/v2/studio/departments/${encodeURIComponent(id)}/memory`, body);
      toast(okText, { ms: 1600 });
      await loadDetail(id, { quiet: true });
      return true;
    } catch (e) {
      toast(`Memory was not changed: ${e.message}`, { error: true });
      return false;
    }
  }

  function enter(id) {
    deptId = id;
    workerId = null;
    tab = "worker";
    memText = "";
    details.delete(id);
    render();
    const m = view.querySelector(".hs-micro");
    m?.classList.add("hs-enter");
  }
  function setSub(id, { remember = true } = {}) {
    if (!STUDIO_SUBS.some(([x]) => x === id)) return;
    if (id === "hive" && current() === "hive") deptId = null; // clicking Hive View again leaves the room
    choice = id;
    if (remember) { try { storage?.setItem(SUB_KEY, id); } catch { /* not persisted */ } }
    render();
  }
  async function enable() {
    if (enabling) return;
    enabling = true;
    render();
    try {
      await deps.setEnabled(true);
    } finally {
      enabling = false;
      render();
    }
  }
  function startBuzz() {
    const c = ctx();
    const d = departments(c).find((x) => x.id === deptId);
    if (!d) return;
    const { back, form, close } = deps.modal(everBuzzFormHtml({ deptName: d.name }));
    form.goal.focus();
    back.querySelector("[data-x]").onclick = () => close();
    form.onsubmit = async (e) => {
      e.preventDefault();
      const go = form.querySelector(".btn.primary");
      const msg = form.querySelector("[data-msg]");
      go.disabled = true;
      msg.textContent = "";
      const args = form.args.value.split("\n").map((x) => x.trim()).filter(Boolean);
      try {
        await api("/api/v2/ever-buzz/start", { projectId: c.projectId, threadId: c.threadId || null, deptId: d.id, goal: form.goal.value.trim(), stopCondition: { type: "command", check: { cmd: form.cmd.value.trim(), args } }, maxHours: Number(form.hours.value), maxCycles: Number(form.cycles.value), fiveHCeiling: Number(form.ceiling.value) });
        close();
        toast("🐝 Ever-Buzz (∞) started", { ms: 2200 });
        deps.refresh?.();
      } catch (err) {
        msg.textContent = err.message;
        go.disabled = false;
      }
    };
  }

  // ==== Events — clicks, typing, dragging and the wheel ====
  bar.addEventListener("input", (e) => {
    if (e.target.matches("[data-studio-query]")) {
      query = e.target.value;
      if (!e.isComposing) render();
    }
  });
  bar.addEventListener("compositionend", () => render());
  bar.addEventListener("click", (e) => {
    // v2.6.1: only what sits INSIDE the bar counts; render() marks an ancestor (#view-board) with data-studio-sub too
    const at = (sel) => { const el = e.target.closest(sel); return el && bar.contains(el) ? el : null; }; const s = at("button[data-studio-sub]"); if (s) { setSub(s.dataset.studioSub); return; }
    const f = at("[data-studio-filter]");
    if (f) {
      filter = f.dataset.studioFilter;
      render();
      return;
    }
    if (at("[data-studio-add]")) {
      deps.openSetup({ add: true });
      return;
    }
    if (at("[data-studio-wizard]")) {
      deps.openWizard?.();
      return;
    }
    if (at("[data-studio-setup]")) deps.openSetup({});
  });
  view.addEventListener("input", (e) => {
    if (council.onInput(e)) return;
    if (e.target.matches("[data-mem-text]")) memText = e.target.value;
  });
  view.addEventListener("change", (e) => { if (e.target.matches("[data-mem-kind]")) memKind = e.target.value; });
  view.addEventListener("submit", (e) => {
    if (council.onSubmit(e)) return;
    if (!e.target.matches("[data-mem-form]")) return;
    e.preventDefault();
    const text = memText.trim();
    if (!text) return;
    memory({ action: "add", kind: memKind, text, paths: [] }, "Remembered").then((ok) => {
      if (ok) {
        memText = "";
        render();
      }
    });
  });
  view.addEventListener("click", async (e) => {
    if (dragged) {
      dragged = false;
      return;
    } // the end of a pan is not a click
    const at = (s) => e.target.closest(s);
    const c = ctx();
    if (current(c) === "council") {
      council.onClick(e);
      return;
    }
    const room = at("[data-room]");
    if (room) {
      enter(room.dataset.room);
      return;
    }
    if (at("[data-hs-back]")) {
      const from = deptId;
      deptId = null;
      render();
      [...view.querySelectorAll("[data-room]")].find((b) => b.dataset.room === from)?.focus({ preventScroll: true });
      return;
    }
    if (at("[data-studio-enable]")) {
      enable();
      return;
    }
    if (at("[data-studio-wizard]")) {
      deps.openWizard?.();
      return;
    }
    if (at("[data-studio-setup]")) {
      deps.openSetup({});
      return;
    }
    if (at("[data-studio-clear]")) {
      filter = "all";
      query = "";
      render();
      return;
    }
    const z = at("[data-hs-zoom]");
    if (z) {
      if (z.dataset.hsZoom === "fit") {
        cam.fit = true;
        applyCam();
      } else zoomBy(z.dataset.hsZoom === "+" ? 1.2 : 1 / 1.2);
      return;
    }
    const t = at("[data-insp-tab]");
    if (t) {
      tab = t.dataset.inspTab === "lead" ? "lead" : "worker";
      render();
      return;
    }
    const w = at("[data-worker-sel]");
    if (w) {
      workerId = w.dataset.workerSel;
      tab = "worker";
      render();
      return;
    }
    const ds = at("[data-hs-dept-settings]");
    if (ds) {
      deps.openSetup({ deptId: ds.dataset.hsDeptSettings });
      return;
    }
    if (at("[data-hs-buzz]")) {
      startBuzz();
      return;
    }
    const stop = at("[data-stop]");
    if (stop) {
      deps.stopWorker(stop.dataset.stop);
      return;
    }
    const diff = at("[data-wt-diff]");
    if (diff) {
      deps.worktreeAction(diff);
      return;
    }
    const rev = at("[data-hs-review]");
    if (rev) {
      deps.reviewFiles(rev.dataset.hsReview);
      return;
    }
    const peek = at("[data-dept-peek]");
    if (peek) {
      deps.peekDept(peek.dataset.deptPeek);
      return;
    }
    if (at("[data-detail-retry]")) {
      loadDetail(deptId);
      return;
    }
    if (at("[data-wax-seal]")) {
      const id = c.summary?.activeJob?.id;
      if (!id) return;
      try {
        await api(`/api/v2/studio/jobs/${encodeURIComponent(id)}/wax-seal`, {});
        toast("🍯 Wax Seal is checking the work", { ms: 1800 });
        deps.refresh?.();
      } catch (err) {
        toast(`Wax Seal: ${err.message}`, { error: true });
      }
      return;
    }
    const mem = arr(details.get(deptId)?.data?.memory);
    const pin = at("[data-mem-pin]");
    if (pin) {
      const m = mem.find((x) => x.id === pin.dataset.memPin);
      memory({ action: "pin", memoryId: pin.dataset.memPin, pinned: !m?.pinned }, m?.pinned ? "Unpinned" : "Pinned");
      return;
    }
    const ed = at("[data-mem-edit]");
    if (ed) {
      const m = mem.find((x) => x.id === ed.dataset.memEdit);
      const text = await deps.promptText({ title: "Replace this memory", label: "New text", value: m?.text || "", max: 2000 });
      if (text && text !== m?.text)
        memory({ action: "supersede", memoryId: ed.dataset.memEdit, text, kind: m?.kind, paths: m?.paths || [] }, "Replaced");
      return;
    }
    if (at("[data-mem-clear]")) {
      const d = departments(c).find((x) => x.id === deptId);
      if (await deps.confirmBox({ title: `Clear the memory of ${d?.name || "this department"}?`, text: "Its Lead and bees start the next job without these rules and decisions.", ok: "Clear memory" }))
        memory({ action: "clear" }, "Memory cleared");
      return;
    }
    deps.cards?.onClick(e);
  });

  return {
    show() {
      visible = true;
      boardShown = false;
      render();
    },
    hide() {
      visible = false;
      boardShown = false;
      deps.board.hide();
    },
    render, setSub, council, sub: () => current(), deptId: () => deptId,
    openDept(id) {
      choice = "hive";
      if (visible) enter(id);
      else {
        deptId = id;
        details.delete(id);
        workerId = null;
        tab = "worker";
      }
    },
    openCouncil(runId) {
      setSub("council", { remember: false });
      council.load(true);
      if (runId) council.openRun(runId);
    },
    /** Studio was switched: ON goes to the Hive View, OFF back to the Graph. */
    onToggled() {
      choice = null;
      deptId = null;
      try { storage?.removeItem(SUB_KEY); } catch { /* not persisted */ }
      render();
    },
    onSummary() {
      detailSoon();
      render();
    },
    onPollen(d) {
      const rec = details.get(d?.deptId);
      if (rec?.data && Array.isArray(d.tasks)) {
        rec.data = { ...rec.data, pollenQueue: d.tasks };
        if (deptId === d.deptId) render();
      }
    },
    activeCount: () => activeDepts(departments(ctx())).length,
  };
}
