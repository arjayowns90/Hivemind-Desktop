// v1.2.1 Bees panel (formerly "Active Bees"): four fixed sections, top to bottom —
//   1. 👑 QUEEN BEE (REVIEW & ESCALATION)  red card, crowned pixel-art Queen, effort chevrons, Fable pill, live / idle readout
//   2. ⏳ QUEUED (N)                        waiting bees (slot / cooldown / hardware guard / quota reset) + 1-click cancel ×
//   3. 🐝 BUZZING NOW (N)                   live provider-colored bee cards, ticking timers, Stop ■
//   4. ▾ FINISHED (N)                       collapsible responsive card grid with ✓ / ✕ / • corner badges (click -> Inspector)
//                                           v1.2.30: newest 50 cards + "Show 50 more (X remaining)" / "Show all", true
//                                           per-status totals and a filter that searches the whole history
// Pure string rendering (no DOM), so the section order and markup are unit-tested in Node.

import { cliIconSvg, cliIconKey } from "./cli_icons.js";
import { activityTiming, idleLabel, sanitizeActivityText, WORKER_STALL_SEC } from "./worker_activity.js";

export const BEE_SECTIONS = Object.freeze(["queen", "queued", "buzzing", "finished"]);
export const SECTION_LABELS = Object.freeze({
  queen: "👑 QUEEN BEE (REVIEW & ESCALATION)", queued: "⏳ QUEUED", buzzing: "🐝 BUZZING NOW", finished: "FINISHED",
});
export const FINISHED_STATUSES = Object.freeze(["done", "failed", "stopped", "blocked"]);
/** v1.2.30: finished cards rendered per page (the history itself is unlimited). */
export const FINISHED_PAGE = 50;
/** Show the finished-history filter box once the history is longer than one page. */
export const FINISHED_FILTER_MIN = FINISHED_PAGE;

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const isQueen = (w) => w?.role === "queen";
/** v1.2.15: task type -> short label for generated bee names ("Fix bee 2"); mirrors server/state_store.mjs. */
export const BEE_TASK_LABELS = Object.freeze({
  code: "Code", fix: "Fix", build: "Build", test: "Test", read_heavy: "Reader", web_research: "Research",
  summarize: "Summary", boilerplate: "Draft", queen: "Queen", plan: "Plan", review: "Review",
});
const ID_LIKE = /^(?:w|queen|direct|run|q)_[\w-]*$|^[a-z0-9]{8,}(?:_[a-z0-9]+)+$/i;
/**
 * v1.2.15: readable name for any worker record, never its raw id (the id stays in data-id / tooltips). Order: the
 * stored name, a Direct chat's model label, else "<Task> bee <n>" (n from the dispatch index inside an old id).
 */
export function beeName(w) {
  if (!w) return "Worker bee";
  const own = typeof w.name === "string" ? w.name.trim() : "";
  if (own && !ID_LIKE.test(own)) return own;
  if (w.role === "direct") return String(w.modelLabel || "").trim() || "Direct chat";
  const base = `${BEE_TASK_LABELS[w.taskType] || "Worker"} bee`;
  const idx = /^w_[a-z0-9]+_(\d+)_/i.exec(String(w.id || ""));
  return idx ? `${base} ${Number(idx[1]) + 1}` : base;
}
/** v1.2.5: visible bee name. The Queen is always "Queen Bee" (never a raw id like queen_mxiv3iyf_uvyu); data-id keeps the real id. */
export function beeDisplayName(w) {
  if (!w) return "Queen Bee";
  if (isQueen(w) || /^queen[_-]/i.test(String(w.id || ""))) return "Queen Bee";
  if (w.role === "direct") return (typeof w.name === "string" && w.name.trim() && !ID_LIKE.test(w.name.trim()) ? w.name.trim() : "") || "Direct chat"; // v1.2.6
  return beeName(w);
}

// ---------------------------------------------------------------- pixel-art bee sprite (16 x 10 grid, crisp edges)
// w wing · h head · B body · S stripe · E eye · T stinger · l leg · a antenna · C crown (queen only, replaces antennae)
const SPRITE = Object.freeze([
  "........ww.ww...",
  ".......wwwwwww..",
  "..a..a.wwwwwww..",
  "...aa...wwwww...",
  "..hhh.BBSBBSBB..",
  ".hhhhhBBSBBSBBB.",
  ".hEhhhBBSBBSBBBT",
  ".hhhhhBBSBBSBBB.",
  "..hhh.BBSBBSBB..",
  "...l...l...l....",
]);
const CROWN = Object.freeze(["", "", ".C.C.C", ".CCCCC"]);

/** Crisp pixel-art bee in the provider color (`crown` = the Queen). Horizontal runs are merged into one rect each. */
export function beeSprite(color, { size = 28, crown = false } = {}) {
  const fills = { w: "#d8ecff", h: color, B: color, S: "#1b1407", E: "#101114", T: "#1b1407", l: "#1b1407", a: "#1b1407", C: "#ffd54a" };
  const grid = SPRITE.map((row, y) => {
    if (!crown) return row;
    const c = CROWN[y] || "";
    let r = row;
    if (y === 2 || y === 3) r = r.slice(0, 1) + "....." + r.slice(6); // no antennae under the crown
    return [...r].map((ch, x) => (c[x] === "C" ? "C" : ch)).join("");
  });
  const rects = [];
  grid.forEach((row, y) => {
    for (let x = 0; x < row.length;) {
      const ch = row[x];
      if (ch === "." || !fills[ch]) { x++; continue; }
      let n = 1; while (row[x + n] === ch) n++;
      rects.push(`<rect x="${x}" y="${y}" width="${n}" height="1" fill="${esc(fills[ch])}"${ch === "w" ? ' opacity=".8" class="bz-wing"' : ""}/>`);
      x += n;
    }
  });
  return `<svg class="bz-sprite" width="${size}" height="${Math.round((size * 10) / 16)}" viewBox="0 0 16 10" shape-rendering="crispEdges" aria-hidden="true">${rects.join("")}</svg>`;
}

/** Effort chevrons (^, ^^, ^^^, ^^^^ for low / medium / high / xhigh). */
export function effortLevel(effort) { return { low: 1, medium: 2, med: 2, high: 3, xhigh: 4, extra: 4 }[String(effort || "").toLowerCase()] || 0; }
export function effortChevrons(effort) {
  const n = effortLevel(effort); if (!n) return "";
  const gap = 3.4; const h = Math.ceil(5 + (n - 1) * gap);
  const paths = Array.from({ length: n }, (_, i) => { const y = 1.2 + i * gap; return `<path d="M1.5 ${(y + 2.6).toFixed(1)} 5.5 ${y.toFixed(1)} 9.5 ${(y + 2.6).toFixed(1)}"/>`; }).join("");
  const label = { 1: "Low", 2: "Medium", 3: "High", 4: "Extra-high" }[n];
  return `<span class="bz-eff" data-effort="${n}" title="Effort: ${label}" aria-label="Effort: ${label}"><svg width="11" height="${h}" viewBox="0 0 11 ${h}" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${paths}</svg></span>`;
}

/** v1.2.30: a worker timestamp (epoch ms, digit string or ISO string) as epoch ms; 0 when missing / unparseable. */
export function beeTimeMs(v) {
  if (typeof v === "number") return Number.isFinite(v) && v > 0 ? v : 0;
  if (typeof v !== "string" || !v.trim()) return 0;
  const t = v.trim();
  const n = /^\d+(?:\.\d+)?$/.test(t) ? Number(t) : Date.parse(t);
  return Number.isFinite(n) && n > 0 ? n : 0;
}
/** v1.2.30: when a bee finished (endedAt || finishedAt || updatedAt || startedAt), numbers and ISO strings alike. */
export const beeFinishedMs = (w) => beeTimeMs(w?.endedAt) || beeTimeMs(w?.finishedAt) || beeTimeMs(w?.updatedAt) || beeTimeMs(w?.startedAt);

/** v1.2.30: does a bee match the finished-history filter? Every word must appear in its name / task / summary / model / id. */
export function beeMatches(w, q) {
  const words = String(q || "").toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = [beeDisplayName(w), w.name, w.id, w.task, w.summary, w.role, w.model, w.modelLabel, w.providerId, w.status, w.wave, w.error]
    .filter((x) => typeof x === "string" && x).join("\n").toLowerCase();
  return words.every((x) => hay.includes(x));
}

/** v1.2.30: finished totals per status ({ done, failed, blocked, stopped }) over the whole history. */
export function finishedTally(finished = []) {
  const t = { done: 0, failed: 0, blocked: 0, stopped: 0 };
  for (const w of finished) if (w.status in t) t[w.status]++;
  return t;
}

/**
 * v2.1.7: idle / stall row of a running bee ("last active 12s ago" or a stall warning). data-act-at carries the last
 * activity time so the app's existing 1 s timer tick rewrites only this text (textContent) and the .stalled class.
 */
export function beeIdleHtml(w, now = Date.now()) {
  const stallSec = Number(w?.stallAfterSec) > 0 ? Number(w.stallAfterSec) : WORKER_STALL_SEC;
  const at = Number(w?.lastActivityAt) || Number(w?.startedAt) || 0;
  if (!at) return "";
  const { idleSec, stalled } = activityTiming({ startedAt: Number(w.startedAt) || at, lastActivityAt: at }, now, stallSec);
  return `<div class="bz-idle${stalled ? " stalled" : ""}" data-bz-idle="${esc(w.id)}" data-act-at="${esc(at)}" data-stall-sec="${esc(stallSec)}" aria-live="off">${esc(idleLabel(idleSec, stallSec))}</div>`;
}

/** Split workers into the four sections. */
export function beeSections(workers = []) {
  const list = Array.isArray(workers) ? workers.filter((w) => w && w.id) : [];
  const queens = list.filter(isQueen);
  const queen = queens.filter((w) => w.status === "working").sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))[0]
    || [...queens].sort((a, b) => (b.endedAt || b.startedAt || 0) - (a.endedAt || a.startedAt || 0))[0] || null;
  const bees = list.filter((w) => !isQueen(w));
  const queued = bees.filter((w) => w.status === "queued" || w.status === "starting").sort((a, b) => (beeTimeMs(a.queuedAt) || beeTimeMs(a.updatedAt)) - (beeTimeMs(b.queuedAt) || beeTimeMs(b.updatedAt)));
  const buzzing = bees.filter((w) => w.status === "working").sort((a, b) => beeTimeMs(a.startedAt) - beeTimeMs(b.startedAt));
  // v1.2.30: newest first on endedAt || finishedAt || updatedAt || startedAt (ms numbers or ISO strings); ties keep list order
  const finished = bees.filter((w) => FINISHED_STATUSES.includes(w.status)).map((w, i) => [w, beeFinishedMs(w), i])
    .sort((a, b) => b[1] - a[1] || b[2] - a[2]).map((x) => x[0]);
  return { queen, queued, buzzing, finished };
}

/**
 * v2.7.2 Hive Studio: work of the running job that no bee has picked up yet (activeJob.queuedTasks), with its department.
 * A task that already has a queued or buzzing bee is left out, so nothing is listed twice. -> { items, more }
 */
export function studioQueue(studio, workers = []) {
  const job = studio && studio.enabled === true ? studio.activeJob : null;
  const list = Array.isArray(job?.queuedTasks) ? job.queuedTasks.filter((t) => t && t.id) : [];
  const taken = new Set((Array.isArray(workers) ? workers : []).filter((w) => w?.studioTaskId && ["queued", "starting", "working"].includes(w.status)).map((w) => w.studioTaskId));
  const items = list.filter((t) => !taken.has(t.id));
  const depts = new Map((Array.isArray(studio?.departments) ? studio.departments : []).map((d) => [d?.id, d]));
  return { items: items.map((t) => ({ ...t, dept: depts.get(t.deptId) || null })), more: Math.max(0, (Number(job?.queuedTotal) || 0) - list.length) };
}

const fmtDur = (ms) => {
  const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const h = Math.floor(s / 3600); const m = Math.floor((s % 3600) / 60); const r = s % 60;
  return h ? `${h}h ${String(m).padStart(2, "0")}m` : m ? `${m}m ${String(r).padStart(2, "0")}s` : `${r}s`;
};
const firstLine = (t, n = 90) => { const s = String(t || "").replace(/```[\s\S]*?```/g, " ").replace(/[#*_`>]/g, "").split("\n").map((x) => x.trim()).find(Boolean) || ""; return s.length > n ? `${s.slice(0, n - 1)}…` : s; };
/**
 * v1.2.5 Wave 3: isolated git worktree badge (⎇ hmd/<id>) and, once the bee finished, quick View Diff / Merge /
 * Discard actions. A merged or discarded worktree only shows a muted badge (no actions).
 */
export function worktreeHtml(w, { actions = false } = {}) {
  const wt = w?.worktree;
  if (!wt || !wt.branch) return "";
  const gone = Boolean(w.worktreeRemovedAt); const merged = Boolean(w.worktreeMergedAt);
  const state = gone ? " · discarded" : merged ? " · merged" : "";
  const badge = `<span class="bz-wt${gone || merged ? " done" : ""}" data-tip="Isolated git worktree on branch ${esc(wt.branch)}${state}">⎇ ${esc(wt.branch)}${esc(state)}</span>`;
  if (!actions || gone || w.status === "working") return `<div class="bz-wt-row">${badge}</div>`; // no Merge / Discard mid-run
  const id = esc(wt.ownerId || w.id);
  return `<div class="bz-wt-row">${badge}<span class="bz-wt-acts">`
    + `<button type="button" class="bz-wt-btn" data-wt-diff="${id}" data-tip="View this bee's diff">Diff</button>`
    + (merged ? "" : `<button type="button" class="bz-wt-btn go" data-wt-merge="${id}" data-tip="Merge into the current branch (asks first)">Merge</button>`)
    + `<button type="button" class="bz-wt-btn bad" data-wt-discard="${id}" data-tip="Remove the worktree and its hmd/* branch (asks first)">Discard</button></span></div>`;
}

/** v2.6.0: a finished bee that worked in a Checkpointed project folder: its own before / after file picker (HST-07). */
const snapshotHtml = (w) => (w?.snapshotId ? `<div class="bz-wt-row"><span class="bz-wt-acts"><button type="button" class="bz-wt-btn" data-snap-review="${esc(w.snapshotId)}" data-tip="See what changed while this bee worked and pick files to put back">Review changed files</button></span></div>` : "");

/** v1.3.20/v1.3.33: one subtle escaped line for failover, combined tasks, overlap warnings, or blocked questions. */
function waveNoteHtml(w) {
  const failover = w?.failoverFrom ? `Switched from ${w.failoverFrom}${w.failoverReason ? `: ${w.failoverReason}` : ""}` : "";
  const retry = !failover && w?.retryReason ? `Retried on ${w.providerId || "same model"}: ${w.retryReason}` : "";
  const note = failover || retry || w?.overlapWarning || w?.combinedReason || (w?.status === "blocked" && w?.error ? `Blocked: ${w.error}` : "");
  return note ? `<div class="bz-role bz-wait" data-bz-note>${esc(firstLine(note, 90))}</div>` : "";
}

/**
 * v1.2.6: a Direct model chat (thread pinned to one CLI + model, no Queen Bee) gets its own "Direct" tag with the CLI
 * badge, so it never reads as a Hive wave worker. "" for every other bee.
 */
export function directTagHtml(w) {
  if (w?.role !== "direct") return "";
  return `<span class="bz-direct" data-tip="Direct model chat - answers this thread itself, no Queen Bee">${cliIconSvg(cliIconKey(w.providerId || ""), { size: 11 })}Direct</span>`;
}

const STATUS_BADGE = { done: ["ok", "✓", "Done"], failed: ["bad", "✕", "Failed"], blocked: ["bad", "✕", "Blocked"], stopped: ["off", "•", "Stopped"] };

/**
 * Full panel markup. opts: { color(pid), shortName(pid), fmtElapsed(ms), now, finishedOpen, finishedShown, finishedFilter }.
 * Live timers carry data-elapsed="<startedAt>" (ticked by the app once a second). v1.2.30: queued + buzzing bees are
 * always rendered in full; finished bees render `finishedShown` cards (default 50) of the (filtered) newest-first list.
 */
export function beesHtml(workers, { color = () => "#f5b942", shortName = (p) => p, fmtElapsed = fmtDur, now = Date.now(), finishedOpen = true, finishedShown = FINISHED_PAGE, finishedFilter = "", queenLabel = "Fable 5.2 High", queenProviderId = "fable", queenEffort = "high", studio = null } = {}) {
  const { queen, queued, buzzing, finished } = beeSections(workers);
  const pill = (w, pid, label) => `<span class="bz-pill" style="--bc:${esc(color(pid))}"${w?.routingReason ? ` data-tip="${esc(w.routingReason)}"` : ""}>${esc(label || modelLabel(w, shortName))}</span>`;
  const head = (key, n) => `<div class="bz-sec-h" data-sec-h="${key}">${esc(SECTION_LABELS[key])}${n == null ? "" : ` <span class="bz-n">(${n})</span>`}</div>`;

  // 1. Queen Bee (v2.5.4: displays the configured / active Deep Queen model, falling back to legacy label for old callers)
  const qPid = queenProviderId || "fable";
  const qColor = color(qPid);
  const qLabel = queenLabel || "Fable 5.2 High";
  const qEffort = queen?.effort || queenEffort || "high";
  let queenCard;
  if (queen && queen.status === "working") {
    queenCard = `<div class="bz-card bz-queen working" style="--bc:${esc(qColor)}" data-id="${esc(queen.id)}" data-tip="Inspect ${esc(beeDisplayName(queen))}">
      <div class="bz-av">${beeSprite(qColor, { size: 32, crown: true })}${effortChevrons(qEffort)}</div>
      <div class="bz-main"><div class="bz-row"><span class="bz-name">${esc(beeDisplayName(queen))}</span>${pill(queen, qPid, qLabel)}</div>
      <div class="bz-role">${esc(firstLine(queen.task && queen.task !== "queen" ? queen.task : "Reviewing worker results & escalations"))}</div></div>
      <div class="bz-right"><span class="bz-time" data-elapsed="${esc(queen.startedAt || "")}">${queen.startedAt ? esc(fmtElapsed(now - queen.startedAt)) : ""}</span><span class="bz-sub">reviewing</span></div></div>`;
  } else {
    const idleFrom = queen?.endedAt || null;
    queenCard = `<div class="bz-card bz-queen standby" style="--bc:${esc(qColor)}"${queen ? ` data-id="${esc(queen.id)}" data-tip="Inspect ${esc(beeDisplayName(queen))}"` : ""}>
      <div class="bz-av">${beeSprite(qColor, { size: 32, crown: true })}${effortChevrons(queenEffort || "high")}</div>
      <div class="bz-main"><div class="bz-row"><span class="bz-name">${esc(beeDisplayName(queen))}</span>${pill(queen, qPid, qLabel)}</div>
      <div class="bz-role">${queen ? `Standby · last review ${esc(queen.status || "done")} — wakes on wave sign-off or escalation` : "Standby — wakes on wave sign-off & escalation only"}</div></div>
      <div class="bz-right">${idleFrom ? `<span class="bz-time" data-elapsed="${esc(idleFrom)}">${esc(fmtElapsed(now - idleFrom))}</span>` : `<span class="bz-time">—</span>`}<span class="bz-sub">idle</span></div></div>`;
  }

  // 2. Queued (v2.7.2: with Studio on also the job's waiting tasks and departments)
  const waiting = studioQueue(studio, workers); const waitingN = waiting.items.length + waiting.more;
  const waitingHtml = waiting.items.map((t) => `<div class="bz-card queued" data-studio-task="${esc(t.id)}"${t.dept ? ` data-dept-open="${esc(t.dept.id)}" data-tip="Open ${esc(t.dept.name)} in the Hive View"` : ""}>
        <div class="bz-av" aria-hidden="true">${esc(t.dept?.icon || "🐝")}</div>
        <div class="bz-main"><div class="bz-row"><span class="bz-name">${esc(t.dept?.name || "Department")}</span></div>
        <div class="bz-role">${esc(firstLine([t.name, t.title].filter(Boolean).join(": ")) || "Task")}</div>
        <div class="bz-role bz-wait">${t.kind === "department" ? "Waiting for another department" : "Waiting for its turn"}</div></div></div>`).join("") + (waiting.more ? `<div class="bz-empty slim">+${waiting.more} more waiting</div>` : "");
  const queuedHtml = queued.length || waitingN
    ? `<div class="bz-list">${queued.map((w) => `<div class="bz-card queued" style="--bc:${esc(color(w.providerId))}" data-id="${esc(w.id)}" data-tip="Inspect ${esc(beeDisplayName(w))} · ${esc(w.id)}">
        <div class="bz-av">${beeSprite(color(w.providerId), { size: 26 })}${effortChevrons(w.effort)}</div>
        <div class="bz-main"><div class="bz-row"><span class="bz-name">${esc(beeDisplayName(w))}</span>${directTagHtml(w)}${pill(w, w.providerId)}</div>
        <div class="bz-role bz-wait">${esc(firstLine(w.waitReason || w.error || "Waiting for a free worker slot"))}</div></div>
        <div class="bz-right"><button type="button" class="bz-btn bz-cancel" data-cancel="${esc(w.id)}" aria-label="Cancel queued bee" data-tip="Cancel this queued bee">×</button></div></div>`).join("")}${waitingHtml}</div>`
    : `<div class="bz-empty slim">No bees queued.</div>`;

  // 3. Buzzing now
  const buzzHtml = buzzing.length
    ? `<div class="bz-list">${buzzing.map((w) => `<div class="bz-card working${w.stopping ? " stopping" : ""}" style="--bc:${esc(color(w.providerId))}" data-id="${esc(w.id)}" data-tip="Inspect ${esc(beeDisplayName(w))} · ${esc(w.id)}">
        <div class="bz-av">${beeSprite(color(w.providerId), { size: 30 })}${effortChevrons(w.effort)}</div>
        <div class="bz-main"><div class="bz-row"><span class="bz-name">${esc(beeDisplayName(w))}</span>${directTagHtml(w)}${pill(w, w.providerId)}</div>
        <div class="bz-role">${esc(firstLine(w.task))}</div>${waveNoteHtml(w)}<div class="bz-live" data-bz-live="${esc(w.id)}" aria-live="off">${esc(sanitizeActivityText(w.lastActivityText) || "Working…")}</div>${beeIdleHtml(w, now)}${worktreeHtml(w)}</div>
        <div class="bz-right"><span class="bz-time" data-elapsed="${esc(w.startedAt || "")}">${w.startedAt ? esc(fmtElapsed(now - w.startedAt)) : ""}</span>${w.stopping ? `<button type="button" class="bz-btn bz-stop" data-stop="${esc(w.id)}" aria-label="Stopping ${esc(beeDisplayName(w))}" data-tip="Stopping…" disabled>…</button>` : `<button type="button" class="bz-btn bz-stop" data-stop="${esc(w.id)}" aria-label="Stop ${esc(beeDisplayName(w))}" data-tip="Stop this worker">■</button>`}</div></div>`).join("")}</div>`
    : `<div class="bz-empty">No worker bees buzzing right now.</div>`;

  // 4. Finished (collapsible grid, paginated; counts are always over the whole history)
  const q = String(finishedFilter || "").trim();
  const matched = q ? finished.filter((w) => beeMatches(w, q)) : finished;
  const want = Number(finishedShown);
  const limit = want === Infinity ? Infinity : Math.max(FINISHED_PAGE, Number.isFinite(want) ? Math.floor(want) : FINISHED_PAGE);
  const shown = matched.slice(0, limit);
  const remaining = matched.length - shown.length;
  const tally = finishedTally(finished);
  const tallyHtml = finished.length ? `<div class="bz-tally" data-bz-tally>${[["done", "ok", "✓", "Done"], ["failed", "bad", "✕", "Failed"], ["blocked", "bad", "✕", "Blocked"], ["stopped", "off", "•", "Stopped"]]
    .filter(([k]) => tally[k]).map(([k, cls, mark, label]) => `<span class="bz-tl ${cls}" data-tally="${k}">${mark} ${label} (${tally[k]})</span>`).join("")}</div>` : "";
  const filterHtml = finished.length > FINISHED_FILTER_MIN || q
    ? `<div class="bz-filter"><input type="search" class="bz-filter-in" data-bz-filter placeholder="Filter ${finished.length} finished bees…" aria-label="Filter finished bees" value="${esc(q)}" spellcheck="false" autocomplete="off">${q ? `<span class="bz-filter-n" data-bz-matches="${matched.length}">${matched.length} match${matched.length === 1 ? "" : "es"}</span>` : ""}</div>` : "";
  const step = Math.min(FINISHED_PAGE, remaining);
  const moreHtml = remaining > 0 ? `<div class="bz-more" data-bz-more><button type="button" class="bz-more-btn" data-more-finished data-tip="Render the next ${step} finished bees">Show ${step} more <span class="bz-more-n">(${remaining} remaining)</span></button>`
    + `<button type="button" class="bz-more-all" data-all-finished data-tip="Render every finished bee (${matched.length})">Show all</button></div>`
    : shown.length > FINISHED_PAGE ? `<div class="bz-more" data-bz-more><button type="button" class="bz-more-all" data-less-finished data-tip="Back to the newest ${FINISHED_PAGE}">Show fewer</button></div>` : "";
  const finHtml = !finished.length ? `<div class="bz-empty slim">Nothing finished yet.</div>`
    : !finishedOpen ? ""
    : !matched.length ? `${tallyHtml}${filterHtml}<div class="bz-empty slim">No finished bees match “${esc(q)}”.</div>`
    : `${tallyHtml}${filterHtml}<div class="bz-grid" data-bz-shown="${shown.length}">${shown.map((w) => {
      const [cls, mark, label] = STATUS_BADGE[w.status] || STATUS_BADGE.stopped;
      const t0 = beeTimeMs(w.startedAt); const t1 = beeTimeMs(w.endedAt) || beeTimeMs(w.finishedAt);
      const d = t0 && t1 && t1 >= t0 ? fmtDur(t1 - t0) : "—";
      return `<div class="bz-card fin ${esc(w.status)}" style="--bc:${esc(color(w.providerId))}" data-id="${esc(w.id)}" data-tip="Open ${esc(beeDisplayName(w))} in the Inspector · ${esc(w.id)}">
        <div class="bz-av"><span class="bz-badge-wrap">${beeSprite(color(w.providerId), { size: 24 })}<span class="bz-badge ${cls}" title="${label}">${mark}</span></span>${effortChevrons(w.effort)}</div>
        <div class="bz-main"><div class="bz-row"><span class="bz-name">${esc(beeDisplayName(w))}</span>${directTagHtml(w)}<span class="bz-dur">${esc(d)}</span></div>
        <div class="bz-row"><span class="bz-role">${esc(firstLine(w.summary || w.output || w.error || w.task, 70))}</span>${pill(w, w.providerId)}</div>${waveNoteHtml(w)}${worktreeHtml(w, { actions: true })}${snapshotHtml(w)}</div></div>`;
    }).join("")}</div>${moreHtml}`;

  // v2.6.0 Hive Studio: null / OFF adds nothing at all, so the panel stays byte-identical to v2.5.4
  const hs = studio && studio.enabled === true ? studio : null;
  return (hs ? `<div class="bz-scroll" data-bz-scroll>${studioHeadHtml(hs)}` : "")
    + `<section class="bz-sec" data-sec="queen">${head("queen", null)}${queenCard}</section>`
    + (hs ? studioDepartmentsHtml(hs, { workers, color, shortName }) : "")
    + `<section class="bz-sec" data-sec="queued">${head("queued", queued.length + waitingN)}${queuedHtml}</section>`
    + `<section class="bz-sec" data-sec="buzzing">${head("buzzing", buzzing.length)}${buzzHtml}</section>`
    + `<section class="bz-sec${finishedOpen ? "" : " closed"}" data-sec="finished"><button type="button" class="bz-sec-h bz-sec-toggle" data-sec-h="finished" data-toggle-finished aria-expanded="${finishedOpen}" data-tip="${finishedOpen ? "Collapse" : "Expand"} finished bees"><span class="bz-caret" aria-hidden="true">${finishedOpen ? "▾" : "▸"}</span> ${esc(SECTION_LABELS.finished)} <span class="bz-n">(${finished.length})</span></button>${finHtml}</section>`
    + (hs ? "</div>" : "")
    + beesStripHtml({ queen, queued, waiting: waitingN, buzzing, finished, studioActive: hs ? activeDepts(hs.departments).length : null });
}

/** v1.2.30: the one-row summary the Bees panel collapses to in its ultra-thin density (CSS shows it only there). */
export function beesStripHtml({ queen = null, queued = [], waiting = 0, buzzing = [], finished = [], studioActive = null } = {}) {
  const busy = queen && queen.status === "working";
  const part = (k, n, label) => `<span class="bz-st" data-st="${k}"><b>${n}</b> ${label}</span>`;
  return `<div class="bz-strip" data-bz-strip data-tip="Bees: Queen ${busy ? "reviewing" : "on standby"} · ${queued.length + waiting} queued · ${buzzing.length} buzzing · ${finished.length} done — drag the pane taller for the full view">`
    + `<span class="bz-st bz-st-queen${busy ? " busy" : ""}" data-st="queen"><span aria-hidden="true">👑</span> Queen ${busy ? "Reviewing" : "Standby"}</span>`
    + (studioActive == null ? "" : `<span class="bz-st-sep" aria-hidden="true">·</span><span class="bz-st bz-st-studio" data-st="studio"><span aria-hidden="true">⬢</span> <b>${studioActive}</b> Active</span>`)
    + `<span class="bz-st-sep" aria-hidden="true">·</span>${part("queued", queued.length + waiting, "Queued")}`
    + `<span class="bz-st-sep" aria-hidden="true">·</span>${part("buzzing", buzzing.length, "Buzzing")}`
    + `<span class="bz-st-sep" aria-hidden="true">·</span>${part("done", finished.length, "Done")}</div>`;
}

/** Model pill text: provider short name + effort ("Astra High"), or the worker's own model label. */
export function modelLabel(w, shortName = (p) => p) {
  if (!w) return "";
  // v1.2.6: a Direct chat shows the exact pinned model ("Sonnet 5.5 Med"), not just the seat name
  const base = (w.role === "direct" && w.modelLabel) || shortName(w.providerId || "") || w.model || "";
  const eff = { low: "Low", medium: "Med", high: "High", xhigh: "XHigh" }[w.effort] || "";
  return eff ? `${base} ${eff}` : base;
}

// ================================================================== v2.6.0 Hive Studio (departments inside the Bees panel)
/** Show the department search box once a project has more than this many departments. */
export const DEPT_SEARCH_MIN = 8;
const DEPT_ACTIVE = new Set(["planning", "working", "reviewing", "climb", "blocked"]);
const n0 = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Math.floor(Number(v))) : 0);
const cleanDepts = (list) => (Array.isArray(list) ? list.filter((d) => d && d.id && !d.archivedAt && d.archived !== true) : []);

/** Is a department doing (or stuck on) something right now? */
export const isDeptActive = (d) => Boolean(d) && (DEPT_ACTIVE.has(d.status) || n0(d.activeWorkerCount) > 0);
export const activeDepts = (list) => cleanDepts(list).filter(isDeptActive);
const deptQueued = (d) => !isDeptActive(d) && n0(d.totalTaskCount) > n0(d.doneTaskCount) && d.status !== "done";
/** 0 blocked · 1 active · 2 failed (needs a look) · 3 queued work · 4 pinned · 5 idle */
export function deptRank(d) {
  if (d.status === "blocked") return 0;
  if (isDeptActive(d)) return 1;
  if (d.status === "failed") return 2;
  if (deptQueued(d)) return 3;
  return d.pinned ? 4 : 5;
}
/** Active / blocked first, then queued, pinned, idle; the user's own order inside each group. Archived ones are left out. */
export function sortDepts(list) {
  return cleanDepts(list).map((d, i) => [d, i]).sort((a, b) => deptRank(a[0]) - deptRank(b[0]) || (Number(a[0].sort) || 0) - (Number(b[0].sort) || 0) || a[1] - b[1]).map((x) => x[0]);
}
/** Every word must appear in the department's name, scope, folders or current task. */
export function deptMatches(d, q) {
  const words = String(q || "").toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = [d?.name, d?.scope, d?.currentTask, ...(Array.isArray(d?.owns) ? d.owns : [])].filter((x) => typeof x === "string").join("\n").toLowerCase();
  return words.every((w) => hay.includes(w));
}
/** The climb that belongs to a department (jobs without a deptId only match a department that is climbing itself). */
export function deptClimb(d, job) {
  const c = job?.climb;
  if (!c || !d) return null;
  return c.deptId ? (c.deptId === d.id ? c : null) : d.status === "climb" ? c : null;
}
/** One plain status line for a department: { key, label }. */
export function deptStatus(d, job = null) {
  const bees = n0(d?.activeWorkerCount); const tail = bees ? ` · ${bees} ${bees === 1 ? "bee" : "bees"}` : "";
  const key = d?.status || "idle";
  if (key === "climb") { const c = deptClimb(d, job); return { key, label: c && n0(c.maxAttempts) ? `🍯 Climb ${n0(c.attempt)}/${n0(c.maxAttempts)}` : "🍯 Climb" }; }
  const label = { planning: "Planning", working: `Working${tail}`, reviewing: "Reviewing", blocked: "Blocked", failed: "Failed", done: "Done" }[key];
  if (label) return { key, label };
  return bees ? { key: "working", label: `Working${tail}` } : deptQueued(d) ? { key: "queued", label: `Queued · ${n0(d.totalTaskCount) - n0(d.doneTaskCount)}` } : { key: "idle", label: "Idle" };
}

const ENDED = new Set(["done", "failed", "stopped", "cancelled", "finished", "parked", "paused_on_restart", "interrupted", "orphaned"]);
/** Is this climb / marathon still going (not finished, not merely proposed)? */
export const isRunLive = (r) => Boolean(r) && !ENDED.has(r.status) && !r.awaitingArm;

/** Header status pill + a slim, read-only line per running Honey Climb / Ever-Buzz. Status only: nothing here arms a run. */
export function studioHeadHtml(studio) {
  const job = studio.activeJob || null; const active = activeDepts(studio.departments).length;
  const lines = [];
  const stop = (kind, id, after) => `<span class="bz-hs-acts"><button type="button" class="bz-hs-btn" data-job-stop="after_cycle" data-run-kind="${kind}" data-run-id="${esc(id)}"${after ? " disabled" : ""}>${after ? "Stopping after this cycle" : "Stop after this cycle"}</button><button type="button" class="bz-hs-btn bad" data-job-stop="now" data-run-kind="${kind}" data-run-id="${esc(id)}">Stop job now</button></span>`;
  const eb = job?.everBuzz; const c = job?.climb;
  if (isRunLive(eb)) lines.push(`<div class="bz-hs-line" data-bz-everbuzz><span class="bz-hs-txt"><b>🐝 Ever-Buzz (∞)</b> · Cycle ${n0(eb.cycle)}/${n0(eb.maxCycles)}${eb.resting ? " · Resting (0 tokens)" : ""}</span>${stop("ever_buzz", eb.runId, eb.stopAfterCycle)}</div>`);
  if (isRunLive(c)) lines.push(`<div class="bz-hs-line" data-bz-climb><span class="bz-hs-txt"><b>🍯 Honey Climb</b> · Attempt ${n0(c.attempt)}/${n0(c.maxAttempts)}</span>${isRunLive(eb) ? "" : stop("honey_climb", c.runId, c.stopAfterCycle)}</div>`);
  return `<div class="bz-hs" data-bz-studio><span class="bz-hs-pill${active ? " on" : ""}" data-bz-studio-pill>⬢ Studio · ${active} active</span>${lines.join("")}</div>`;
}

/**
 * The expandable DEPARTMENTS section. studio: { enabled, departments, activeJob, openDepts: Set | [], idleOpen, query }.
 * Buttons only (<button aria-expanded>), never a <select>; expand state lives in the caller so re-renders keep it.
 */
export function studioDepartmentsHtml(studio, { workers = [], color = () => "#f5b942", shortName = (p) => p } = {}) {
  const all = sortDepts(studio.departments); const job = studio.activeJob || null;
  const open = new Set(studio.openDepts || []); const q = String(studio.query || "").trim();
  const row = (d) => {
    const st = deptStatus(d, job); const on = open.has(d.id);
    const bees = on ? (Array.isArray(workers) ? workers : []).filter((w) => w && w.deptId === d.id && (w.status === "working" || w.status === "queued")) : [];
    const total = n0(d.totalTaskCount);
    const body = !on ? "" : `<div class="bz-dept-b">`
      + `<div class="bz-dept-task">${esc(firstLine(d.currentTask) || (st.key === "idle" ? "Nothing running in this department." : "Working…"))}</div>`
      + bees.map((w) => `<button type="button" class="bz-dept-bee" data-dept-bee="${esc(w.id)}" style="--bc:${esc(color(w.providerId))}">${beeSprite(color(w.providerId), { size: 18 })}<span>${esc(beeDisplayName(w))}</span><small>${esc(modelLabel(w, shortName))}</small></button>`).join("")
      + `<div class="bz-dept-meta">${total ? `<span>🌼 ${n0(d.doneTaskCount)}/${total}</span>` : ""}<span>${n0(d.memoryCount)} memories</span><button type="button" class="bz-hs-btn" data-dept-open="${esc(d.id)}">Open room</button><button type="button" class="bz-hs-btn" data-dept-peek="${esc(d.id)}">Peek thread</button></div></div>`;
    return `<div class="bz-dept hs-${esc(st.key)}" data-dept="${esc(d.id)}"><button type="button" class="bz-dept-h" data-dept-toggle="${esc(d.id)}" aria-expanded="${on}"><span class="bz-caret" aria-hidden="true">${on ? "▾" : "▸"}</span><span class="bz-dept-ico" aria-hidden="true">${esc(d.icon || "🐝")}</span><span class="bz-dept-name">${esc(d.name)}</span><span class="bz-dept-st" data-dept-status="${esc(st.key)}">${esc(st.label)}</span></button>${body}</div>`;
  };
  const shown = all.filter((d) => deptMatches(d, q));
  const front = q ? shown : shown.filter((d) => deptRank(d) < 5); const idle = q ? [] : shown.filter((d) => deptRank(d) === 5);
  const search = all.length > DEPT_SEARCH_MIN || q ? `<div class="bz-filter"><input type="search" class="bz-filter-in" data-dept-filter placeholder="Filter ${all.length} departments…" aria-label="Filter departments" value="${esc(studio.query || "")}" spellcheck="false" autocomplete="off"></div>` : "";
  const idleOpen = Boolean(studio.idleOpen);
  const list = !all.length ? `<div class="bz-empty slim">No departments yet. <button type="button" class="bz-more-all" data-studio-setup>Open Studio Setup</button></div>`
    : (front.length ? `<div class="bz-depts">${front.map(row).join("")}</div>` : q ? `<div class="bz-empty slim">No department matches “${esc(q)}”.</div>` : "")
      + (idle.length ? `<button type="button" class="bz-dept-idle" data-dept-idle aria-expanded="${idleOpen}"><span class="bz-caret" aria-hidden="true">${idleOpen ? "▾" : "▸"}</span> Idle departments (${idle.length})</button>${idleOpen ? `<div class="bz-depts">${idle.map(row).join("")}</div>` : ""}` : "");
  return `<section class="bz-sec" data-sec="departments"><div class="bz-sec-h" data-sec-h="departments">DEPARTMENTS <span class="bz-n">(${all.length})</span></div>${search}${list}</section>`;
}
