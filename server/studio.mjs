// v2.6.0 Hive Studio: Queen (tier 1) -> persistent Department Leads (tier 2) -> workers (tier 3).
//
//  - The Queen hands briefs to departments (DEPT_DISPATCH). Each department's Lead, a hidden persistent thread, plans
//    its Pollen Queue, workers work through it (Isolated + Full Tilt: independent tasks at the same time, else one by
//    one), and the Lead reviews and reports back (DEPT_REPORT).
//  - The user's own words travel word for word with their SHA-256. A prompt that would carry a clipped copy is not sent.
//  - Isolated workspace: every worker gets its own hmd/* worktree off the job's integration branch. The user's checkout
//    is only touched by an explicit Merge. Checkpointed workspace: no worktrees, one writer at a time, and a file
//    snapshot before the first writer of every task (no snapshot = no launch).
//  - A department only ever changes files it effectively owns. Shared files go through one arbitrated grant at a time.
//  - Nothing here resumes, arms or merges by itself: those are the user's clicks.
//
// The orchestrator is injected as a getter, so this module never imports it.
//
// Does NOT own: starting processes (orchestrator.mjs), saved rows (studio_store.mjs), path rules (studio_ownership.mjs), the gate's verdict.
// Data flow: Queen reply -> start -> departments -> tasks -> bees -> audit -> integration branch -> Wax Seal -> Queen review -> Merge or Keep.
// Partners: cycle_engine.mjs (limits), hill_climb.mjs (climb engines), git_worktrees.mjs, production_gate.mjs, proof_capture.mjs.
// Rules: HST-01 to HST-11 (tiers, words, writing, limits), MTH-02 to MTH-08 (gate and proof), HIL-01 to HIL-03, PST-01, WRK-11.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CYCLE_CEILINGS, createQuotaGate, createStudioBudget, heldError, raiseStudioBudget, reserveAttempt, studioLaunchLimit, studioMinuteLimit } from "./cycle_engine.mjs";
import { createClimbArmory, createGitWorkspace, providerFamily, runEverBuzz, runHoneyClimb, validateClimbSpec, validateEverBuzzSpec } from "./hill_climb.mjs";
import { runCheckCommand, runTrackedCommand } from "./hill_verify.mjs";
import { git } from "./checkpoints.mjs";
import { LEAD_NO_POPUP_RULE, NO_POPUP_RULES } from "./headless_rules.mjs";
import { jsonEnd } from "./json_scan.mjs";
import { OBLIGATION_ID_RE } from "./methods.mjs";
import { describeHits, isAssetFile } from "./method_checks.mjs";
import { productionGateOf } from "./production_gate.mjs";
import { hashFiles } from "./proof_capture.mjs";
import { hungRunFeedback } from "./run_watch.mjs";
import { isScoutItem, isToollessQueenRunner, pickForTask, pickLead, withRoutingPrefs } from "./router.mjs";
import { effectiveSpecialty, normalizeSpecialty, specialtyChoices } from "./specialties.mjs";
import { applyPlannedOps, normalizeProjectStudio } from "./state_store.mjs";
import { detectGameEngine, effectiveAuditChanges, resolveOwner, scanRepoForSuggestions } from "./studio_ownership.mjs";
import { STUDIO_ADDONS, STUDIO_ICON_PALETTE, STUDIO_PRESETS, buildDepartmentsFromPreset, createCustomDepartment, normalizeEngine, sharedPathsFor } from "./studio_presets.mjs";
import { cleanOwns, normalizeOwnedPath, pathsOverlap } from "./wave_planner.mjs";
import { isObj } from "./shared_utils.mjs";

// ==== Limits and states — the fixed numbers, and which status means what ====
export const STUDIO_MAX_TIER = 3;
export const STUDIO_MAX_ATTEMPTS = 3;
/** v2.8.3 (WRK-24): attempts of a task once one of them hung (polling or past the run ceiling): one corrective retry. */
export const STUDIO_TIMEOUT_ATTEMPTS = 2;
/** Extra tries after a merge conflict with a sibling's work. They are not the worker's fault, so they are not logic attempts. */
export const STUDIO_CONFLICT_RETRIES = 2;
/** Launches one job may get back because a provider turned them away for quota. Beyond it they count like any other launch. */
export const STUDIO_MAX_QUOTA_REFUNDS = 48;
/** Extra planning rounds a Lead may ask for, and extra dispatch rounds the Queen's own review may ask for. */
const LEAD_REWORK_ROUNDS = 2;
const QUEEN_REWORK_ROUNDS = 1;
const MAX_TASKS_PER_PLAN = 8;
/** Waiting tasks named in the summary (the total is always sent, HST-06 keeps /api/state slim). */
const QUEUE_VIEW_MAX = 40;
const MAX_OUTSIDE_FILES = 200;
/** Start of every refusal that keeps an Isolated job out of the project folder (server/orchestrator.mjs). The job is parked on it. */
export const STUDIO_ISOLATION_LOST = "Isolated workspace unavailable";
const MAX_MEMORY_PER_REPORT = 5;
const SUMMARY_CHARS = 600;
const LEAD_STATE_TTL_MS = 30_000;
const EVIDENCE_DIFF_CHARS = 120_000;

/** Job statuses. "ready" waits for the user's Merge / Keep. */
const RUNNING_JOB = Object.freeze(["planning", "working", "reviewing"]);
const PAUSED_JOB = Object.freeze(["parked", "paused_on_restart"]);
const CLOSED_JOB = Object.freeze(["merged", "kept", "cancelled", "orphaned"]);
/** One of these keeps a second job, and the next Start Work wave, from starting. */
const HOLDING_JOB = Object.freeze([...RUNNING_JOB, ...PAUSED_JOB, "ready"]);
const OPEN_TASK = Object.freeze(["queued", "working", "paused_on_restart"]);
/** v2.9.0 (HST-12): "blocked_asset" = a picture task without a free generator, and the tasks that need it. Only they wait. */
const LOST_TASK = Object.freeze(["failed", "blocked", "blocked_asset", "skipped", "cancelled"]);
/** What a Lead may plan. Everything else becomes one of these, so no invented type ever reaches the router. */
export const LEAD_TASK_TYPES = Object.freeze(["code", "test", "docs", "audit", "image_gen"]);
const TASK_TYPE_ALIASES = Object.freeze({ tests: "test", doc: "docs", documentation: "docs", read: "audit", scout: "audit", review: "audit", image: "image_gen", images: "image_gen", art: "image_gen" });
export const leadTaskType = (v) => {
  const t = typeof v === "string" ? v.trim().toLowerCase() : "";
  return LEAD_TASK_TYPES.includes(t) ? t : Object.hasOwn(TASK_TYPE_ALIASES, t) ? TASK_TYPE_ALIASES[t] : "code";
};

/** v2.9.0 (MTH-04): what a Lead is told when its job may only do part of the work. */
const GATE_MODE_TEXT = Object.freeze({
  read_only: "\n- The production gate is closed and this job is READ-ONLY: plan research and audits only. No task of this job can write.",
  proof: "\n- The production gate is closed and this is a PROOF job: build only the smallest real example of the hardest case. The server limits the bee starts and the new asset files.",
});

const oneLine = (s, max = 200) => { const t = String(s ?? "").replace(/\s+/g, " ").trim(); return t.length > max ? `${t.slice(0, max - 1)}…` : t; };
const httpError = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });
const sha256 = (s) => crypto.createHash("sha256").update(String(s), "utf8").digest("hex");
const newId = (prefix) => `${prefix}_${crypto.randomBytes(6).toString("hex")}`;

// ==== The user's words — carried unchanged, with their hash (HST-03) ====

/** The user's own words, byte for byte, with their hash. Goes into every Lead and worker prompt. */
export function directiveBlock(directive) {
  if (!directive?.text) return "";
  return `The user's request, word for word (it outranks every brief below):\n<<<USER_DIRECTIVE ${directive.id} sha256=${directive.sha256}\n${directive.text}\nUSER_DIRECTIVE>>>`;
}

/** Is the complete, unchanged directive in this final prompt (after any clipping)? */
export function verifyDirective(prompt, directive) {
  if (!directive?.text) return { ok: false, reason: "directive_missing" };
  const head = `<<<USER_DIRECTIVE ${directive.id} sha256=${directive.sha256}\n`;
  const text = String(prompt ?? "");
  const at = text.indexOf(head);
  if (at < 0) return { ok: false, reason: "directive_missing" };
  const from = at + head.length;
  // Cut by the saved length, not by searching for the end mark: the user's own text may contain that mark.
  const body = text.slice(from, from + directive.text.length);
  if (sha256(body) !== directive.sha256 || !text.startsWith("\nUSER_DIRECTIVE>>>", from + directive.text.length)) return { ok: false, reason: "directive_clipped" };
  return { ok: true, reason: null };
}

/** Retry #2 (the third attempt) thinks harder: medium -> high. Every other effort stays what it was. */
export function effortForAttempt(base, attempt) {
  if (attempt < STUDIO_MAX_ATTEMPTS) return base || null;
  return !base || base === "medium" ? "high" : base;
}

// ==== Replies and plans — read the markers, then decide what waits for what (HST-02, HST-09) ====

/**
 * Take every `MARKER:` + JSON section out of a reply. Only a marker at the start of a line counts, and only whitespace
 * or a code fence may stand between it and its JSON. -> { text (without those sections), values, error }
 */
export function takeMarker(reply, marker) {
  let text = String(reply ?? "");
  const values = [];
  let error = null;
  const re = new RegExp(`^[ \\t]*(?:#+[ \\t]*)?(?:\\*\\*)?${marker}(?:\\*\\*)?[ \\t]*:?(?:\\*\\*)?[ \\t]*(?:\\r?\\n)*(?:[ \\t]*\`\`\`[a-z]*[ \\t]*\\r?\\n)?\\s*(?=[[{])`, "m");
  for (let guard = 0; guard < 20; guard++) {
    const m = re.exec(text);
    if (!m) break;
    const start = m.index + m[0].length;
    const end = jsonEnd(text, start);
    if (end < 0) {
      error = `${marker}: the JSON is incomplete`;
      text = text.slice(0, m.index);
      break;
    }
    try { values.push(JSON.parse(text.slice(start, end))); } catch (e) { error = `${marker}: ${oneLine(e.message, 120)}`; }
    text = text.slice(0, m.index) + text.slice(end).replace(/^\s*```[ \t]*(?:\r?\n|$)/, "\n");
  }
  return { text: text.trim(), values, error };
}

const strings = (v, max = 40) => (Array.isArray(v) ? v : typeof v === "string" ? [v] : []).filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim()).slice(0, max);

/** Queen reply -> { text, entries: [{ dept, brief, needs }], error }. entries is null when nothing was dispatched. */
export function parseQueenDispatch(reply) {
  const r = takeMarker(reply, "DEPT_DISPATCH");
  if (!r.values.length) return { text: r.text, entries: null, error: r.error };
  const entries = r.values.flatMap((v) => (Array.isArray(v) ? v : Array.isArray(v?.departments) ? v.departments : [v]))
    .filter((e) => isObj(e) && typeof (e.dept ?? e.deptId ?? e.department) === "string" && String(e.brief ?? e.task ?? "").trim())
    .map((e) => ({
      dept: String(e.dept ?? e.deptId ?? e.department).trim(), brief: String(e.brief ?? e.task).trim(), needs: strings(e.needs),
      // v2.9.0 (MTH-04): only a wish. The server decides what a closed production gate lets through, and it enforces the limits.
      ...(typeof e.proof === "string" && OBLIGATION_ID_RE.test(e.proof) ? { proof: e.proof } : {}), ...(typeof e.method === "string" && OBLIGATION_ID_RE.test(e.method) ? { method: e.method } : {}), ...(e.readOnly === true ? { readOnly: true } : {}),
    }));
  return { text: r.text, entries: entries.length ? entries : null, error: entries.length ? r.error : r.error || "DEPT_DISPATCH: no department with a brief" };
}

/** Lead reply -> { text, tasks, report, sharedRequests, climbs, errors }. */
export function parseLeadReply(reply) {
  const errors = [];
  const take = (text, marker) => {
    const r = takeMarker(text, marker);
    if (r.error) errors.push(r.error);
    return r;
  };
  const d = take(reply, "DEPT_DISPATCH");
  const s = take(d.text, "SHARED_FILE_REQUEST");
  const c = take(s.text, "DEPT_PROPOSE_CLIMB");
  const p = take(c.text, "DEPT_REPORT");
  const tasks = d.values.flatMap((v) => (Array.isArray(v) ? v : Array.isArray(v?.tasks) ? v.tasks : [v]))
    .filter((t) => isObj(t) && String(t.task ?? t.brief ?? "").trim()).slice(0, MAX_TASKS_PER_PLAN)
    .map((t) => ({
      task: String(t.task ?? t.brief).trim(), name: oneLine(t.name, 60) || null, taskType: leadTaskType(t.taskType),
      owns: strings(t.owns), needs: strings(t.needs, 20), files: strings(t.files), readOnly: t.readOnly === true, effort: ["low", "medium", "high"].includes(t.effort) ? t.effort : null,
      provider: typeof t.provider === "string" && t.provider ? t.provider : null,
      ...(typeof t.produces === "string" && OBLIGATION_ID_RE.test(t.produces.trim()) ? { produces: t.produces.trim() } : {}), // v2.9.0: the contract obligation this task delivers
    }));
  const sharedRequests = s.values.flat().filter((r) => isObj(r) && strings(r.paths).length && String(r.task ?? "").trim())
    .map((r) => ({ paths: strings(r.paths, 10), task: String(r.task).trim(), reason: oneLine(r.reason, 300) })).slice(0, 4);
  const raw = p.values.find(isObj) || null;
  const report = raw && {
    status: ["done", "rework", "blocked"].includes(raw.status) ? raw.status : "done",
    summary: String(raw.summary ?? "").trim().slice(0, 4000),
    memory: (Array.isArray(raw.memory) ? raw.memory : []).filter((m) => isObj(m) && String(m.text ?? "").trim()).slice(0, MAX_MEMORY_PER_REPORT)
      .map((m) => ({ kind: ["rule", "decision", "note"].includes(m.kind) ? m.kind : "note", text: String(m.text).trim().slice(0, 1000), paths: strings(m.paths, 10) })),
  };
  return { text: p.text, tasks, report, sharedRequests, climbs: c.values.filter(isObj).slice(0, 1), errors };
}

/**
 * v2.7.2: who waits for whom, for tasks and for departments. `needs` and `after` hold one list of indices per item. Every
 * need counts first; list order (`after`) is only added where it does not contradict one. A need that would close a circle is
 * left out and reported, so the result can always be worked through: nobody has to guess who starts when all wait.
 * -> { on: [Set of indices], circular: [[item, need]] }
 */
export function waitGraph(needs, after) {
  const on = needs.map(() => new Set());
  const circular = [];
  const reaches = (from, to) => { const seen = new Set(); const stack = [from]; while (stack.length) { const x = stack.pop(); if (x === to) return true; if (!seen.has(x)) { seen.add(x); stack.push(...on[x]); } } return false; };
  const add = (i, j) => { if (reaches(j, i)) return false; on[i].add(j); return true; };
  needs.forEach((list, i) => list.filter((j) => j < i).forEach((j) => add(i, j))); // these alone can never close a circle
  needs.forEach((list, i) => list.filter((j) => j > i).forEach((j) => { if (!add(i, j)) circular.push([i, j]); }));
  after.forEach((list, i) => list.forEach((j) => add(i, j)));
  return { on, circular };
}

/**
 * v2.7.2: what each task of one department waits for. tasks: [{ id, name, needs, files, owns, readOnly }] in the Lead's order.
 * -> per task { needs: ids that must be DONE, after: ids that only have to be over, unknown: names nobody has, circular: names
 * it cannot wait for because they wait for it }.
 *  - `needs` names another task (the nearest earlier one of that name, else a later one).
 *  - Two tasks whose `files` / `owns` hints overlap keep the Lead's order, unless `needs` says otherwise (waitGraph()).
 *  - A read-only task without `needs` looks at finished work: it waits for the writing tasks listed before it.
 *  - Unknown names, and plans from before v2.7.2 (no `needs` list), fall back to strict list order: never a guess.
 */
export function taskWaits(tasks) {
  const key = (s) => oneLine(s, 60).toLowerCase();
  const hint = (p) => {
    const cut = String(p).trim().replace(/\\/g, "/").replace(/^(?:\.\/+)+/, "").replace(/(?:^|\/)[^/]*[*?].*$/, "");
    return cut && cut !== "." ? normalizeOwnedPath(cut) : "*";
  };
  const files = tasks.map((t) => [...(t.files || []), ...(t.owns || [])].map(hint).filter(Boolean));
  const clash = (a, b) => files[a].some((x) => files[b].some((y) => x === "*" || y === "*" || pathsOverlap(x, y)));
  const want = tasks.map((t, i) => {
    const earlier = tasks.slice(0, i).map((_, j) => j);
    if (!Array.isArray(t.needs)) return { needs: [], after: earlier, unknown: [] };
    const needs = new Set();
    const unknown = [];
    for (const n of t.needs) {
      const k = key(n);
      const same = (j) => key(tasks[j].name) === k;
      const hit = earlier.findLast(same) ?? tasks.findIndex((_, j) => j > i && same(j));
      if (hit >= 0) needs.add(hit); else if (k !== key(t.name)) unknown.push(n);
    }
    return { needs: [...needs], after: earlier.filter((j) => unknown.length || clash(i, j) || (t.readOnly && !t.needs.length && !tasks[j].readOnly)), unknown };
  });
  const { on, circular } = waitGraph(want.map((w) => w.needs), want.map((w) => w.after));
  const ids = (i, list) => list.filter((j) => on[i].has(j)).map((j) => tasks[j].id);
  return want.map((w, i) => ({ needs: ids(i, w.needs), after: ids(i, w.after), unknown: w.unknown, circular: circular.filter(([x]) => x === i).map(([, j]) => tasks[j].name) }));
}

// ==== Queen prompt — what she is told about the departments ====

export const studioOn = (project) => project?.studio?.enabled === true;
export const isInPlace = (project) => studioOn(project) && project.studio.workspace === "in_place_checkpointed";

/** One line for a warm Queen session that already saw the full block. */
export function studioRoutingIndex(departments, sharedPaths = []) {
  const list = departments.map((d) => `${d.id}=${oneLine(d.name, 40)}[${d.owns.join(",") || "no folders"}]`).join("; ");
  return `Studio routing (DEPT_DISPATCH ids): ${list}${sharedPaths.length ? `; Queen-only: ${sharedPaths.join(",")}` : ""}`;
}

export function studioQueenBlock(departments, sharedPaths = []) {
  return [
    "## Hive Studio: this project has permanent departments",
    "Each department has its own Lead with its own folders and memory. For work inside a department's folders, brief that department instead of writing a DISPATCH_PLAN. Give the outcome and the constraints; the Lead plans the steps and the workers. Questions and small talk need no dispatch.",
    ...departments.map((d) => `- ${d.id} | ${oneLine(d.name, 60)} | folders: ${d.owns.join(", ") || "none yet"}${d.scope ? ` | ${oneLine(d.scope, 200)}` : ""}`),
    sharedPaths.length ? `Shared paths no department owns: ${sharedPaths.join(", ")}` : "",
    "Append this section to dispatch (use `needs` only when a department must wait for another one):",
    "DEPT_DISPATCH:",
    "```json",
    '{"departments": [{"dept": "<department id>", "brief": "<outcome, constraints, how to check it>", "needs": ["<department id>"]}]}',
    "```",
  ].filter(Boolean).join("\n");
}

// ==== Wax Seal checks — which project checks may run, and leftover merge marks ====
// ------------------------------------------------------------------------------------------------ Wax Seal checks

const NPM_DEFAULT_TEST = /no test specified/i;
/** `node a b c` without anything a shell would have to interpret. */
const PLAIN_NODE_SCRIPT = /^node(?:\.exe)?((?:\s+[^\s|&;<>$%"'`^()!]+)+)\s*$/;

function npmCli() {
  const dirs = [path.dirname(process.execPath), ...String(process.env.PATH || process.env.Path || "").split(path.delimiter)];
  for (const d of dirs) { const f = d && path.join(d, "node_modules", "npm", "bin", "npm-cli.js"); if (f && fs.existsSync(f)) return f; }
  return null;
}

/** The project's own checks: [{ label, command }] plus the ones that cannot run here, with the reason. Pure file reads. */
export function detectSealChecks(cwd) {
  const checks = [];
  const skipped = [];
  let pkg = null;
  try { pkg = JSON.parse(fs.readFileSync(path.join(cwd, "package.json"), "utf8")); } catch { pkg = null; }
  const scripts = isObj(pkg?.scripts) ? pkg.scripts : {};
  const has = (n) => typeof scripts[n] === "string" && scripts[n].trim() && !NPM_DEFAULT_TEST.test(scripts[n]);
  const names = [["guards", "check:guards"], ["typecheck"], ["test:fast", "test"]].map((g) => g.find(has)).filter(Boolean);
  const needsModules = Object.keys({ ...pkg?.dependencies, ...pkg?.devDependencies }).length > 0 && !fs.existsSync(path.join(cwd, "node_modules"));
  for (const name of names) {
    if (needsModules) { skipped.push(`${name}: node_modules is not installed here`); continue; }
    const plain = PLAIN_NODE_SCRIPT.exec(scripts[name]);
    const cli = plain ? null : npmCli();
    if (plain)
      checks.push({ label: name, command: { cmd: process.execPath, args: plain[1].trim().split(/\s+/), timeoutSec: 600 } });
    else if (cli)
      checks.push({ label: name, command: { cmd: process.execPath, args: [cli, "run", "--silent", name], timeoutSec: 600 } });
    else skipped.push(`${name}: npm was not found`);
  }
  if (fs.existsSync(path.join(cwd, "Cargo.toml")))
    checks.push({ label: "cargo check", command: { cmd: "cargo", args: ["check", "--quiet"], timeoutSec: 600 } });
  if (fs.existsSync(path.join(cwd, "go.mod")))
    checks.push({ label: "go test", command: { cmd: "go", args: ["test", "./..."], timeoutSec: 600 } });
  return { checks, skipped };
}

/** v2.9.0: the project's own checks plus the ones the user approved with the production contract, each command once. */
export function sealChecksFor(cwd, approved = []) {
  const found = detectSealChecks(cwd);
  const key = (c) => JSON.stringify([c.command.cmd, c.command.args || []]);
  const own = new Set(approved.map(key));
  return { checks: [...approved, ...found.checks.filter((c) => !own.has(key(c)))], skipped: found.skipped };
}

/** Files that still hold an unresolved merge conflict. */
export function findConflictMarkers(cwd, files) {
  const bad = [];
  for (const f of files) {
    try {
      const abs = path.join(cwd, f);
      if (fs.statSync(abs).size > 2_000_000) continue;
      const text = fs.readFileSync(abs, "utf8");
      if (/^<{7} .*$/m.test(text) && /^>{7} .*$/m.test(text) && /^={7}\r?$/m.test(text)) bad.push(f);
    } catch { /* deleted or unreadable: nothing to scan */ }
  }
  return bad;
}

/** A started CLI process as the job registry tracks it: it knows when the process ended and how to stop it. */
const jobRun = (orch, h) => ({ runId: h.runId, done: h.promise.then(() => {}, () => {}), stop: () => orch.runners.stopRun(h.runId, { confirm: true }) });

/** FIFO mutex. */
function mutex() {
  let tail = Promise.resolve();
  return (fn) => {
    const run = tail.then(fn);
    // The next one in line runs even when this one failed. The caller still gets the error through the returned promise.
    tail = run.catch(() => {});
    return run;
  };
}

// ==== Studio service — one instance per server; everything below shares its live jobs and locks ====

/**
 * deps: { store (StateStore), orchestrator: () => Orchestrator, registry (createJobRegistry), worktrees, snapshots
 * (createScopedSnapshots), emit(type, data), getRouterState, getCachedRouterState?, queenProviderId?, runCheck?, now? }
 */
export function createStudio({
  store, orchestrator, registry, worktrees = null, snapshots = null, emit = () => {}, getRouterState = async () => ({ providers: {} }),
  queenProviderId = () => "fable", runCheck = runCheckCommand, now = Date.now, climbSummary = () => null, buzzSummary = () => null, proposeClimb = null,
  prover = () => null, // v2.9.0: createProofService() of server/proof_capture.mjs; null = no pictures are taken
}) {
  const live = new Map(); // jobId -> running context
  const locks = new Map(); // key -> mutex
  const lockFor = (key) => {
    if (!locks.has(key)) locks.set(key, mutex());
    return locks.get(key);
  };
  const orch = () => orchestrator();
  const gate = () => productionGateOf(store); // v2.9.0 (MTH-04): a project without a production contract passes everywhere
  const rows = () => store.studioStore || null;
  const needRows = () => rows() || (() => {
    throw httpError(409, "Hive Studio needs the SQLite database. This profile still runs in JSON mode.");
  })();
  const needProject = (id) => store.getProject(id) || (() => { throw httpError(404, "unknown project"); })();
  /** Store answers { ok: false, error } become HTTP errors with a readable message. */
  const must = (r) => {
    if (r?.ok) return r;
    const code = String(r?.error || "failed");
    throw httpError(code === "not_found" ? 404 : /busy|needs_destination|conflict/.test(code) ? 409 : 400, r?.message || `Studio: ${code.replace(/_/g, " ")}`, { code, details: r?.errors || r?.entries || null });
  };
  const settingsOf = (project) => normalizeProjectStudio(project?.studio);
  const sharedOf = (project) => settingsOf(project).sharedPaths || [];
  const ownership = (project) => ({ departments: rows()?.listDepartments(project.id) || [], sharedPaths: sharedOf(project) });
  const memoryOn = (project, dept) => settingsOf(project).memoryEnabled !== false && dept?.memoryMode !== "off";

  // ==== What the UI sees — short views of jobs, queues and departments ====
  let leadState = null;
  let leadStateAt = 0;
  let leadStateBusy = false;
  function refreshLeadState() {
    if (leadStateBusy || now() - leadStateAt < LEAD_STATE_TTL_MS) return;
    leadStateBusy = true;
    Promise.resolve().then(getRouterState).then((st) => {
      const first = !leadState;
      leadState = st;
      leadStateAt = now();
      if (first) for (const p of store.state?.projects || []) if (studioOn(p)) changed(p.id);
    }, () => { leadStateAt = now(); }).finally(() => { leadStateBusy = false; });
  }
  function suggestionFor(dept) {
    refreshLeadState();
    if (!leadState) return null;
    const p = pickLead(withRoutingPrefs(leadState, store.state?.settings), { explain: true, dept, queenProviderId: queenProviderId() });
    return {
      ok: p.ok, providerId: p.providerId, model: p.model, effort: p.effort, label: p.label, reason: p.reason, pinned: Boolean(p.pinned),
      suggestedProviderId: p.suggestedProviderId, suggestedModel: p.suggestedModel, suggestedEffort: p.suggestedEffort,
      suggestedLabel: p.suggestedLabel, suggestedReason: p.suggestedReason, skippedNote: p.skippedNote, poolWarning: p.poolWarning,
    };
  }

  const readBrief = (t) => {
    try {
      const b = JSON.parse(t.brief);
      return isObj(b) ? b : { task: String(t.brief) };
    } catch {
      return { task: String(t.brief) };
    }
  };
  const taskView = (t) => {
    const b = readBrief(t);
    return { id: t.id, jobId: t.jobId, deptId: t.deptId, parentId: t.parentId, tier: t.tier, status: t.status, attempt: t.attempt || 0, brief: b.task, name: b.name || null, workerId: t.workerId || null, workerName: (t.workerId && store.getWorker?.(t.workerId)?.name) || b.name || null, verdict: t.verdict || null, summary: t.summary || null };
  };
  const workerTasks = (jobId, deptId = null) => rows().listTasks(jobId).filter((t) => t.tier === STUDIO_MAX_TIER && (!deptId || t.deptId === deptId));

  /** The job the UI shows: the open one, else the last one the user has not closed yet. */
  function currentJob(projectId) {
    const jobs = rows()?.listJobs(projectId) || [];
    return jobs.find((j) => HOLDING_JOB.includes(j.status)) || (jobs[0] && !CLOSED_JOB.includes(jobs[0].status) ? jobs[0] : null);
  }

  function jobView(job) {
    const s = job.spent || {};
    const tasks = workerTasks(job.id);
    return {
      id: job.id, status: job.status, reason: job.reason || null, threadId: job.threadId, workspace: job.workspace, launchesUsed: s.launches || 0, launchesMax: studioLaunchLimit(0, job.limits?.maxLaunches),
      waxSeal: s.waxSeal || { status: "idle", summary: null, checkedAt: null }, pollenTotal: tasks.length, pollenDone: tasks.filter((t) => t.status === "done").length,
      snapshotId: s.snapshotId || null, integrationRef: job.integrationRef || null, integrationHead: s.integrationHead || null, outsideChanges: (s.outsideChanges || []).slice(0, 20), outsideCount: (s.outsideChanges || []).length, councilRunId: job.council?.runId || null, startedAt: s.startedAt || null,
      stopAfterCycle: Boolean(registry.get(job.id)?.stopAfterCycle),
      ...(s.proofSeal ? { proofSeal: s.proofSeal } : {}), ...(s.gate ? { gate: s.gate } : {}),
      ...(tasks.some((t) => t.status === "blocked_asset") ? { blockedAssets: tasks.filter((t) => t.status === "blocked_asset").slice(0, 20).map((t) => ({ taskId: t.id, resetsAt: s.blockedAssets?.[t.id]?.resetsAt || null, estimated: s.blockedAssets?.[t.id]?.estimated === true })) } : {}),
    };
  }

  /** Tasks no bee has picked up yet, and departments that have not started. Claimed tasks already show as bees. Short titles only. */
  function queueView(job, tasks) {
    const list = live.has(job.id) && RUNNING_JOB.includes(job.status) ? tasks.filter((t) => t.status === "queued" && !t.claimToken) : [];
    return { queuedTotal: list.length, queuedTasks: list.slice(0, QUEUE_VIEW_MAX).map((t) => {
      const b = readBrief(t);
      return { id: t.id, deptId: t.deptId, kind: t.tier === STUDIO_MAX_TIER ? "task" : "department", name: b.name || null, title: oneLine(b.task, 160) };
    }) };
  }

  const LEAD_PHASE = { planning: "planning", working: "working", reviewing: "reviewing" };
  function deptStatusOf(dept, job, tasks, climb) {
    if (climb?.deptId === dept.id && ["running", "waiting"].includes(climb.status)) return "climb";
    const phase = live.get(job?.id)?.depts.get(dept.id)?.status;
    if (phase) return LEAD_PHASE[phase] || phase;
    if (!job || !tasks.length) return "idle";
    const lead = tasks.find((t) => t.tier === 2);
    if (["done", "failed", "blocked"].includes(lead?.status)) return lead.status;
    return tasks.some((t) => t.status === "working") ? "working" : "idle";
  }

  /** Contract shape of state.studioSummary[projectId]. Never holds memory text. */
  function summary(projectId) {
    const project = store.getProject(projectId);
    if (!project) return null;
    const cfg = settingsOf(project);
    const s = rows();
    const base = { enabled: cfg.enabled, workspace: cfg.workspace, departments: [], activeJob: null };
    if (!s) return base;
    const job = currentJob(projectId);
    const climb = climbSummary(projectId); const everBuzz = buzzSummary(projectId);
    const all = job ? s.listTasks(job.id) : [];
    const counts = new Map(s.getStudioSummary(projectId).departments.map((d) => [d.id, d.memoryCount]));
    const working = new Map();
    for (const w of store.state?.workers || [])
      if (w?.deptId && w.status === "working") working.set(w.deptId, (working.get(w.deptId) || 0) + 1);
    base.departments = s.listDepartments(projectId, { includeArchived: true }).map((d) => {
      const mine = all.filter((t) => t.deptId === d.id);
      const jobs = mine.filter((t) => t.tier === STUDIO_MAX_TIER);
      const st = live.get(job?.id)?.depts.get(d.id);
      const cur = jobs.find((t) => t.status === "working");
      return {
        id: d.id, name: d.name, icon: d.icon, scope: d.scope, owns: d.owns, pinned: d.pinned, sort: d.sort, archivedAt: d.archivedAt,
        memoryMode: d.memoryMode, climbMode: d.climbMode, specialty: d.specialty, effectiveSpecialty: effectiveSpecialty(d), leadSlot: d.modelPin, status: deptStatusOf(d, job, mine, climb),
        activeWorkerCount: working.get(d.id) || 0, doneTaskCount: jobs.filter((t) => t.status === "done").length, totalTaskCount: jobs.length,
        launchesUsed: st?.launches ?? job?.spent?.byDept?.[d.id] ?? 0, memoryCount: counts.get(d.id) || 0,
        currentTask: cur ? oneLine(readBrief(cur).task, 160) : null, startedAt: st?.startedAt || null,
        leadSuggestion: cfg.enabled && !d.archived ? suggestionFor(d) : null,
      };
    });
    if (job || climb || everBuzz)
      base.activeJob = { ...(job ? { ...jobView(job), ...queueView(job, all) } : { id: null, status: null, workspace: cfg.workspace, launchesUsed: 0, launchesMax: CYCLE_CEILINGS.STUDIO_MAX_LAUNCHES, waxSeal: { status: "idle", summary: null, checkedAt: null }, pollenTotal: 0, pollenDone: 0, snapshotId: null, integrationRef: null, integrationHead: null, outsideChanges: [], outsideCount: 0, councilRunId: null }), climb: climb || null, everBuzz: everBuzz || null };
    return base;
  }

  const dirty = new Set();
  let dirtyTimer = null;
  function flush() { clearTimeout(dirtyTimer); dirtyTimer = null; const ids = [...dirty]; dirty.clear(); for (const id of ids) { try { emit("studio_update", { projectId: id, summary: summary(id) }); } catch { /* listener or closed database */ } } }
  function changed(projectId) { dirty.add(projectId); if (!dirtyTimer) { dirtyTimer = setTimeout(flush, 80); dirtyTimer.unref?.(); } }
  function pollenChanged(ctx, deptId) {
    emit("pollen_update", { projectId: ctx.projectId, jobId: ctx.id, deptId, tasks: workerTasks(ctx.id, deptId).map(taskView) });
    changed(ctx.projectId);
  }

  const say = (threadId, text, meta = {}) => {
    try {
      return store.addMessage(threadId, { role: "system", text, meta: { studio: true, ...meta } });
    } catch {
      return null;
    }
  };

  // ==== Saving a job — every step is written down, so a restart can park it honestly ====
  function save(ctx, patch = {}) {
    const spent = { ...(rows().getJob(ctx.id)?.spent || {}), launches: ctx.budget.used, quotaRefunds: ctx.quotaRefunds, byDept: ctx.byDept(), activeMs: ctx.activeMs + (now() - ctx.since), startedAt: ctx.startedAt, ...(patch.spent || {}) };
    rows().updateJob(ctx.id, { ...patch, spent });
    changed(ctx.projectId);
  }

  /** The registry wrote a stop / park: persist it at once, so an app that dies right now still knows. */
  function onJobChange(view) {
    if (view.kind !== "studio") return;
    const ctx = live.get(view.id);
    if (!ctx) return;
    if (["stopped", "parked"].includes(view.status) && !ctx.closed) {
      ctx.closed = true;
      ctx.turn.stopped = true;
      const reason = { end_now: "Stopped by END NOW.", update_hold: "Paused for the update. Click Resume to continue.", shutdown: "Hivemind was closed. Click Resume to continue.", deadline: "Stopped: the time limit was reached.", user_stop: "Stopped by you." }[view.reason] || view.reason || null;
      save(ctx, { status: view.status, reason });
      for (const [taskId, token] of ctx.claims)
        rows().releaseTask(taskId, token, { status: view.status === "parked" ? "paused_on_restart" : "cancelled" });
      ctx.claims.clear();
      drainQueued(ctx);
      orch().wakeGuardWaiters?.();
    } else if (view.stopAfterCycle) drainQueued(ctx);
    changed(ctx.projectId);
  }

  /** Bees that still wait for a slot never start: "after the running step" means the ones that run, not the whole queue. */
  function drainQueued(ctx) {
    for (const id of ctx.queued) { try { orch().cancelWorker?.(id); } catch { /* it already started or finished */ } }
  }

  /** Pause the job after the running seats: nothing new starts, and nobody keeps waiting for a slot (the first reason stays). */
  function parkJob(ctx, why) { ctx.park ||= why; drainQueued(ctx); }

  const halted = (ctx) => ctx.turn.stopped || registry.get(ctx.id)?.status !== "running" || store.getProtocol() === "end_now";
  /** Also true once the user asked to stop after the running step, and under WIND DOWN: running seats finish, then it parks. */
  const noMore = (ctx) => {
    if (halted(ctx) || registry.get(ctx.id)?.stopAfterCycle === true) return true;
    if (store.getProtocol() === "wind_down") ctx.park ||= "WIND DOWN is on, so no new bee is started";
    return Boolean(ctx.park);
  };

  function newContext(job, { project, directive }) {
    return {
      id: job.id, projectId: job.projectId, threadId: job.threadId, project, directive, isolated: job.workspace !== "in_place_checkpointed",
      turn: { id: job.id, stopped: false, studio: true }, budget: createStudioBudget({ stored: job.limits?.maxLaunches, used: Math.max(0, Math.trunc(Number(job.spent?.launches) || 0)) }),
      quotaRefunds: Math.max(0, Math.trunc(Number(job.spent?.quotaRefunds) || 0)), quotaOut: false,
      // departments that finished before a restart are not in ctx.depts any more, but their launches still count
      byDept() {
        return { ...(job.spent?.byDept || {}), ...Object.fromEntries([...this.depts].map(([k, v]) => [k, v.launches])) };
      },
      depts: new Map(), claims: new Map(), queued: new Set(), activeMs: job.spent?.activeMs || 0, since: now(), startedAt: job.spent?.startedAt || now(),
      gateMode: job.spent?.gate?.mode || null, proof: job.spent?.gate?.pillarId || null, integration: job.spent?.integration || null, snapshotId: job.spent?.snapshotId || null, reports: job.spent?.reports || {}, makers: new Set(job.spent?.makers || []), blockedAssets: { ...(job.spent?.blockedAssets || {}) }, outside: new Set(job.spent?.outsideChanges || []), notes: [], park: null, closed: false,
    };
  }
  function setDept(ctx, deptId, patch) {
    const cur = ctx.depts.get(deptId) || { status: "planning", startedAt: now(), launches: rows().getJob(ctx.id)?.spent?.byDept?.[deptId] || 0 };
    ctx.depts.set(deptId, { ...cur, ...patch });
    changed(ctx.projectId);
  }

  /** Count one real launch and hand its process to the job registry, which can then stop it. */
  function launchHook(ctx, deptId, reservation) {
    return (handle) => {
      reservation.charge();
      if (deptId) setDept(ctx, deptId, { launches: (ctx.depts.get(deptId)?.launches || 0) + 1 });
      registry.trackRun(ctx.id, jobRun(orch(), handle));
      save(ctx);
    };
  }

  /** The provider turned this launch away for quota: give it back, a bounded number of times per job. */
  function refundQuota(ctx, deptId, reservation) {
    if (ctx.quotaRefunds >= STUDIO_MAX_QUOTA_REFUNDS || !reservation.refund()) return;
    ctx.quotaRefunds++;
    setDept(ctx, deptId, { launches: Math.max(0, (ctx.depts.get(deptId)?.launches || 0) - 1) });
    save(ctx);
  }

  const deptCount = (jobId) => new Set(rows().listTasks(jobId).filter((t) => t.tier === 2).map((t) => t.deptId)).size;
  /** Launches and minutes follow the departments the job really dispatched, also after the Queen's rework round. They only ever go up. */
  function fitLimits(ctx) {
    const n = deptCount(ctx.id);
    const limits = rows().getJob(ctx.id)?.limits || {};
    const maxLaunches = raiseStudioBudget(ctx.budget, n);
    const maxMinutes = studioMinuteLimit(n, limits.maxMinutes);
    if (registry.get(ctx.id)) registry.raiseMinutes(ctx.id, maxMinutes);
    if (limits.maxLaunches !== maxLaunches || limits.maxMinutes !== maxMinutes)
      rows().updateJob(ctx.id, { limits: { ...limits, maxLaunches, maxMinutes } });
  }

  // ---- Pollen Queue: the only way a task comes to life ----
  /** The only way to add a task. A worker (tier 3) can never create work below itself. */
  function enqueueTask({ jobId, deptId, parentId = null, brief }) {
    const parent = parentId ? rows().getTask(parentId) : null;
    if (parentId && !parent) throw httpError(404, "unknown parent task");
    const tier = parent ? parent.tier + 1 : 2; // the Queen herself is tier 1
    if (tier > STUDIO_MAX_TIER) throw httpError(400, `Studio has three tiers (Queen, Lead, worker): a tier-${tier} task is not allowed`);
    return must(rows().addTask({ jobId, deptId, parentId, tier, brief: JSON.stringify(brief), status: "queued" })).task;
  }

  // ==== Workspace — where a bee may write, and what it really changed (HST-04, HST-07) ====
  const unionOwns = (projectId) => [...new Set((rows()?.listDepartments(projectId) || []).flatMap((d) => d.owns))];

  /** Copy the given folders before a writer starts. A refusal is final: without a snapshot nothing is launched. */
  async function takeSnapshot(project, { owns = null, jobId = null, runId = null, attempt = null } = {}) {
    const folders = owns?.length ? owns : unionOwns(project.id);
    if (!snapshots) return { ok: false, message: "file snapshots are not available" };
    if (!folders.length)
      return { ok: false, message: "no department owns a folder yet, so there is nothing to snapshot. Give a department its folders first" };
    let r;
    try {
      r = await snapshots.createSnapshot({ projectPath: project.path, owns: folders, jobId, runId, attempt });
    } catch (e) {
      r = { ok: false, message: String(e?.message || e) };
    }
    if (!r.ok) return { ok: false, message: r.message || r.error || "the snapshot failed" };
    rows()?.addSnapshot({ id: r.snapshotId, projectId: project.id, jobId, runId, attempt, owns: folders, manifestPath: r.manifestRelPath || r.manifestPath });
    return { ok: true, snapshotId: r.snapshotId, owns: folders };
  }

  async function prepareWorkspace(ctx) {
    if (!ctx.isolated) {
      if (ctx.snapshotId) return;
      const snap = await takeSnapshot(ctx.project, { jobId: ctx.id });
      if (!snap.ok) throw httpError(409, `Nothing was started: ${snap.message}.`);
      ctx.snapshotId = snap.snapshotId;
      save(ctx, { spent: { snapshotId: snap.snapshotId } });
      return;
    }
    const owner = `studio_${ctx.id}`;
    if (ctx.integration) {
      if (!fs.existsSync(ctx.integration.path))
        throw httpError(409, "The job's branch folder is gone, so it cannot be resumed.");
      worktrees.hold?.(owner);
      // v2.9.1: the contract may have a new revision since the job stopped (a method switch). Its start commit is never moved.
      try { await lockFor(`merge:${ctx.id}`)(() => worktrees.syncSeed(ctx.project.path, owner, { baseCommit: ctx.integration.baseCommit })); } catch (e) { throw httpError(409, `The job's branch could not get the current production contract, so nothing was started: ${oneLine(e?.message || e, 200)}`); }
      return;
    }
    let wt = null;
    try {
      wt = orch().worktreesAllowed(ctx.project) ? await worktrees.create(ctx.project.path, owner) : null;
    } catch {
      wt = null;
    }
    if (!wt)
      throw httpError(409, "This project cannot use isolated worktrees (it needs a git repository with a commit, and git worktrees switched on). Choose the Checkpointed workspace in Studio Setup.");
    worktrees.hold?.(owner);
    ctx.integration = { ownerId: owner, path: wt.path, cwd: wt.cwd, branch: wt.branch, baseCommit: wt.baseCommit, base: wt.base };
    save(ctx, { integrationRef: wt.branch, spent: { integration: ctx.integration } });
  }

  /** What one finished writer changed: rejected files, files to keep, notes. In-place violations are put back. */
  async function auditWorker(ctx, dept, wt, snapshotId, grants) {
    let changedFiles;
    let outside = [];
    if (wt) {
      await worktrees.commitSnapshot(ctx.project.path, wt.ownerId, `Studio ${dept.name}: ${ctx.id}`);
      changedFiles = (await worktrees.diffStat(ctx.project.path, wt.ownerId, { baseRef: ctx.integration.branch })).files;
    } else {
      const cmp = await snapshots.compareSnapshot({ snapshotId });
      if (!cmp.ok)
        return { ok: false, files: [], violations: [], error: cmp.message || cmp.error || "the changes could not be compared" };
      changedFiles = cmp.changedInOwns.map((c) => ({ path: c.relPath, afterHash: c.afterHash ?? null, status: c.status }));
      outside = cmp.outsideChanges.map((c) => c.relPath);
    }
    // The bee's own report is never asked: the changed files themselves decide whether it stayed inside its folders.
    const granted = new Set(grants);
    const audit = effectiveAuditChanges(changedFiles, dept.id, ownership(ctx.project));
    const violations = audit.violations.filter((v) => !granted.has(v.path));
    if (!wt && violations.length) {
      const bad = changedFiles.filter((c) => violations.some((v) => v.path === c.path));
      await snapshots.restoreSelectedFiles({ snapshotId, selectedPaths: bad.map((c) => c.path), expectedHashes: Object.fromEntries(bad.map((c) => [c.path, c.afterHash])) });
    }
    return { ok: violations.length === 0, files: changedFiles.map((c) => c.path || c), added: changedFiles.filter((c) => c.status === "A" || c.status === "added").map((c) => c.path), violations, outside };
  }

  function noteOutside(ctx, dept, outside) {
    if (!outside?.length) return;
    for (const f of outside) if (ctx.outside.size < MAX_OUTSIDE_FILES) ctx.outside.add(f);
    save(ctx, { spent: { outsideChanges: [...ctx.outside] } });
    ctx.notes.push(`${dept.name}: ${outside.length} file(s) outside the department folders changed during the run (possibly by the user): ${outside.slice(0, 5).join(", ")}`);
  }

  /**
   * Checkpointed: a run that ended without success may still have edited files. Foreign edits are put back at once; what stays
   * is named for the next bee, who works on top of it. "" = nothing was left behind.
   */
  async function checkLeftovers(ctx, dept, snapshotId, grants) {
    let a;
    try {
      a = await auditWorker(ctx, dept, null, snapshotId, grants);
    } catch (e) {
      a = { files: [], violations: [], error: String(e?.message || e) };
    }
    noteOutside(ctx, dept, a.outside);
    if (a.error)
      return `An earlier bee stopped partway, and its changes could not be compared (${oneLine(a.error, 160)}). Check the files of this task before you go on.`;
    const left = a.files.filter((f) => !a.violations.some((v) => v.path === f));
    return left.length ? `An earlier bee stopped partway and left changes in: ${left.slice(0, 20).join(", ")}${left.length > 20 ? ` and ${left.length - 20} more` : ""}. Look at them first, keep what is right and finish the task.` : "";
  }

  /** Merge a finished worker into the job's branch. What a read-only bee left in that folder is committed first, or git would refuse. */
  async function integrateWorker(ctx, wt) {
    await lockFor(`merge:${ctx.id}`)(() => worktrees.commitSnapshot(ctx.project.path, ctx.integration.ownerId, "Studio integration"));
    return lockFor(`merge:${ctx.id}`)(() => worktrees.integrate({ fromBranch: wt.branch, intoBranch: ctx.integration.branch, root: ctx.project.path }));
  }

  // ---- Production gate: may this task start, and does its result keep the agreed method (MTH-04) ----
  /** MTH-04: may this one task start now? A task that cannot write always may. A proof task takes one start of the server's budget. */
  function admitTask(ctx, dept, brief, readOnly) {
    if (readOnly) return { ok: true, mode: "read_only" };
    const a = gate().admit({ projectId: ctx.projectId, kind: "studio_task", paths: brief.sharedGrants?.length ? brief.sharedGrants : dept.owns, proof: ctx.proof ? { pillarId: ctx.proof } : null });
    if (!a.ok || a.mode !== "proof") return a;
    const room = gate().reserveProofLaunch(ctx.projectId, a.pillarId);
    return room.ok ? { ...a, refund: room.refund } : { ok: false, code: room.code, reason: room.reason };
  }

  /**
   * MTH-05: look at a worker's files before they are taken over. Isolated: a clear stand-in is refused (the worker tries again).
   * Checkpointed work is already in the folder, so everything found becomes a visible debt that keeps the gate closed.
   * -> { reject: reason | null, settle(): remember debts, new assets and a delivery once the work is really in }
   */
  function checkMethods(ctx, dept, task, brief, wt, audit) {
    const g = gate();
    if (!audit.files.length || !g.hasContract(ctx.projectId)) return { reject: null, settle() {} };
    const root = wt ? wt.cwd : ctx.project.path;
    const inProject = (list) => (wt ? list.map((f) => path.relative(wt.cwd, path.join(wt.path, f)).replace(/\\/g, "/")).filter((f) => f && !f.startsWith("..")) : list);
    const files = inProject(audit.files);
    const added = inProject(audit.added || []);
    const room = ctx.proof ? g.noteProofAssets(ctx.projectId, ctx.proof, added, { record: false }) : { ok: true };
    const r = g.checkFiles(ctx.projectId, root, files) || { hits: [], blocks: [], flags: [] };
    if (wt && !room.ok) return { reject: room.reason, settle() {} };
    if (wt && r.blocks.length) return { reject: `Not taken over, the production contract does not allow this: ${describeHits(r.blocks)}`, settle() {} };
    const over = room.ok ? [] : [{ key: `MTH-04|${ctx.proof}|assets`, ruleId: "MTH-04", pillarId: ctx.proof, tier: "block", file: added.find(isAssetFile) || added[0], line: null, detail: room.reason }];
    const hits = [...r.hits, ...over];
    return {
      reject: null,
      settle() {
        g.noteDebt(ctx.projectId, hits, { checked: files, jobId: ctx.id });
        if (ctx.proof && room.ok) g.noteProofAssets(ctx.projectId, ctx.proof, added);
        if (brief.produces) g.noteDelivery(ctx.projectId, brief.produces, { files, taskId: task.id });
        if (hits.length)
          ctx.notes.push(`${dept.name}: open production debt, the gate stays closed until it is settled: ${describeHits(hits)}`);
      },
    };
  }

  // ==== Workers — one task from claim to integration, with bounded retries ====
  const NOT_NOW = /\b(?:protocol|wind_down|end_now|update restart|quota|cap|rate[- ]?limit|exhausted|save|no eligible)\b/i;

  const fullTilt = () => store.getProtocol() === "full_tilt";
  /** May this job's tasks and departments overlap in time? Each writer then has its own worktree; everything else is serial. */
  const parallelJob = (ctx) => ctx.isolated && fullTilt();
  const lockIf = (on, key) => (on ? lockFor(key) : (fn) => fn());
  /** A scout type (audit) never writes: the orchestrator gives it no worktree, so it must look at the job's branch. */
  const isReadOnly = (brief) => brief.readOnly === true || isScoutItem({ taskType: brief.taskType });

  function workerPrompt(ctx, dept, brief, { attempt, feedback }) {
    const inPlace = !ctx.isolated;
    const extra = orch().projectExtraFolders?.(ctx.project) || [];
    return [
      `You are a worker of the "${dept.name}" department. Do exactly this task and nothing else. Do not start other agents or sub-agents.`,
      `Files you may change: ${(isReadOnly(brief) ? "" : [...(brief.sharedGrants?.length ? brief.sharedGrants : dept.owns)].join(", ")) || "none (read-only task)"}. A change anywhere else is rejected.`,
      extra.length ? `Read-only reference folders (never write there): ${extra.join(", ")}` : "",
      inPlace ? "You work in the project folder itself. Other people may be editing it: leave files you did not need to change alone. Do not use git." : "",
      gate().roleCard(ctx.projectId, dept.name) && `\n${gate().roleCard(ctx.projectId, dept.name)}`,
      `\n## Task\n${brief.task}`,
      `\n${NO_POPUP_RULES}`,
      feedback ? `\n## ${attempt > 1 ? `Attempt ${attempt}: what went wrong before` : "Once more: what happened before"}\n${feedback}` : "",
      '\nIf you cannot continue without an answer, end with the line "BLOCKED: <question>". Otherwise end with a short, honest summary of what you changed and what you checked.',
    ].filter(Boolean).join("\n");
  }

  /**
   * One Pollen Queue task: claim, launch, audit, integrate; up to three attempts. A seat without quota and a merge conflict
   * with a sibling are nobody's failed attempt: the task moves to the next seat, or is redone on top of the merged work.
   */
  async function runTask(ctx, task) {
    const dept = rows().getDepartment(task.deptId);
    if (!dept) return finishTask(ctx, task, null, { status: "blocked", summary: "This department no longer exists." });
    const brief = readBrief(task);
    if (ctx.gateMode === "read_only") brief.readOnly = true; // MTH-04: enforced here, whatever the Lead planned
    const grants = brief.sharedGrants || [];
    const readOnly = isReadOnly(brief);
    // Always in this order: department, shared files, project folder. Two tasks that took them the other way round could wait forever.
    return lockIf(!parallelJob(ctx), `dept:${dept.id}`)(() => lockIf(grants.length > 0, `shared:${ctx.projectId}`)(() => lockIf(!ctx.isolated && !readOnly, `write:${ctx.projectId}`)(async () => {
      if (!readOnly && !dept.owns.length && !grants.length)
        return finishTask(ctx, task, null, { status: "blocked", summary: "This department owns no folders yet, so it cannot write files." });
      let wt = null;
      let feedback = "";
      let last = "";
      let conflicts = 0;
      let redo = false;
      let maxAttempts = STUDIO_MAX_ATTEMPTS;
      let snapshotId = null; // Checkpointed: the files before this task's FIRST bee, so a later bee never hides what an earlier one changed
      try {
        for (let n = 1; n <= maxAttempts;) {
          if (noMore(ctx)) return { task, ok: false, halted: true };
          const pass = admitTask(ctx, dept, brief, readOnly);
          if (!pass.ok) {
            ctx.notes.push(`${dept.name}: a task was not started. ${pass.reason}`);
            return finishTask(ctx, task, null, { status: "blocked", summary: oneLine(pass.reason, SUMMARY_CHARS) });
          }
          const room = reserveAttempt({ jobBudget: ctx.budget, estimatedCalls: 1 });
          if (!room.ok) pass.refund?.();
          if (!room.ok)
            return finishTask(ctx, task, null, { status: "blocked", summary: `The job reached its limit of ${ctx.budget.maxLaunches} AI launches.` });
          const workerId = `w_${newId(ctx.id.slice(-6))}`;
          const claim = rows().claimTask(task.id, workerId);
          if (!claim.ok) {
            pass.refund?.();
            room.reservation.release();
            return { task, ok: false, status: "skipped", summary: claim.error };
          }
          ctx.claims.set(task.id, claim.claimToken);
          ctx.queued.add(workerId);
          const attempt = claim.task.attempt;
          // Only the holder of the claim may hand the task back. A Stop takes the claim away, so a late answer cannot overwrite its status.
          const giveBack = (patch) => {
            if (ctx.claims.get(task.id) === claim.claimToken) {
              ctx.claims.delete(task.id);
              rows().releaseTask(task.id, claim.claimToken, patch);
              pollenChanged(ctx, dept.id);
            }
          };
          pollenChanged(ctx, dept.id);
          let r = null;
          let conflict = false;
          let launched = false;
          const onHandle = launchHook(ctx, dept.id, room.reservation);
          try {
            if (!ctx.isolated && !readOnly && !snapshotId) {
              const snap = await takeSnapshot(ctx.project, { owns: [...new Set([...dept.owns, ...grants])], jobId: ctx.id, runId: workerId, attempt });
              if (!snap.ok) {
                giveBack({ status: "blocked", summary: snap.message });
                return { task, ok: false, status: "blocked", summary: `Not started: ${snap.message}` };
              }
              snapshotId = snap.snapshotId;
            }
            if (wt) { // a retry starts from what the job looks like now, never on top of a rejected attempt
              const mine = await worktrees.commitSnapshot(ctx.project.path, wt.ownerId, `Studio attempt ${attempt} (set aside)`);
              const head = await lockFor(`merge:${ctx.id}`)(() => worktrees.commitSnapshot(ctx.project.path, ctx.integration.ownerId, "Studio integration"));
              await worktrees.resetTo({ worktreePath: wt.path, commitSha: head.head, expectedBranch: wt.branch });
              if (redo) feedback += `\nYour earlier version is kept as commit ${mine.head}: look at it with "git show ${mine.head}".`;
            }
            redo = false;
            if (noMore(ctx)) {
              giveBack({ status: halted(ctx) ? "paused_on_restart" : "queued", attempt: attempt - 1 });
              return { task, ok: false, halted: true };
            }
            const item = {
              task: workerPrompt(ctx, dept, brief, { attempt: n, feedback }), name: brief.name || `${oneLine(dept.name, 24)} bee`, taskType: brief.taskType || "code",
              provider: brief.taskType === "image_gen" ? null : brief.provider || null, effort: effortForAttempt(brief.effort, n), readOnly, deptId: dept.id, specialty: effectiveSpecialty(dept), ...(grants.length ? { sharedGrants: grants } : {}),
              ...(ctx.isolated ? (readOnly ? { reviewCwd: ctx.integration.cwd } : { worktree: true }) : {}),
              studio: { workerId, jobId: ctx.id, taskId: task.id, deptId: dept.id, attempt: n, title: oneLine(brief.task, 400), files: brief.files || [], directive: ctx.directive, snapshotId, ...(ctx.proof ? { proof: ctx.proof } : {}), paths: grants.length ? grants : dept.owns, onHandle: (h) => {
                launched = true;
                onHandle(h);
              } },
            };
            const res = await orch().runWorkers({ threadId: ctx.threadId, items: [item], project: ctx.project, turn: ctx.turn, ...(ctx.isolated && !readOnly ? { baseRef: ctx.integration.branch, reuseWorktree: wt } : {}) });
            r = res[0] || { ok: false, error: "the worker did not start" };
            // A seat without quota did no work, so its launch is given back, a limited number of times per job (HST-10).
            if (r.failureKind === "quota") refundQuota(ctx, dept.id, room.reservation);
          } catch (e) {
            r = { ok: false, error: String(e?.message || e) };
          } finally {
            room.reservation.release();
            ctx.queued.delete(workerId);
            if (!launched || r?.failureKind === "quota") pass.refund?.();
          }
          if (r.worktree) wt = { ...r.worktree };
          if (launched && !readOnly && r.providerId && !ctx.makers.has(providerFamily(r.providerId))) {
            ctx.makers.add(providerFamily(r.providerId));
            save(ctx, { spent: { makers: [...ctx.makers] } });
          } // whoever built it never reviews its proof
          const said = String(r.text || "").trim();
          if (said || r.usage) {
            try {
              store.addMessage(dept.threadId, { role: "worker", text: said || r.error || "No answer.", meta: { studio: true, jobId: ctx.id, workerId, providerId: r.providerId || null, model: store.getWorker?.(workerId)?.model || null }, usage: r.usage });
            } catch { /* the thread was removed meanwhile */ }
          }
          if (r.blocked && r.userStopped && !halted(ctx) && noMore(ctx)) { // it never started: the job is pausing, so the task waits for Resume
            giveBack({ status: "paused_on_restart", attempt: attempt - 1 });
            return { task, ok: false, halted: true };
          }
          if (halted(ctx) || r.stopped || r.userStopped) {
            giveBack({ status: registry.get(ctx.id)?.status === "parked" ? "paused_on_restart" : "cancelled", summary: "Stopped." });
            return { task, ok: false, halted: halted(ctx), status: "cancelled", summary: "Stopped by you.", workerId };
          }
          if (r.blocked && !r.blockedByWorker) {
            const why = r.reason || r.error || "not started";
            if (r.blockedAsset)
              return waitForAsset(ctx, dept, task, giveBack, { why, attempt, resetsAt: r.resetsAt || null, estimated: r.resetEstimated === true, workerId });
            if (r.gateBlocked) {
              giveBack({ status: "blocked", summary: oneLine(why, SUMMARY_CHARS), attempt: attempt - 1 });
              ctx.notes.push(`${dept.name}: a task was not started. ${why}`);
              return { task, ok: false, status: "blocked", summary: why, workerId };
            }
            if (r.quotaExhausted) ctx.quotaOut = true;
            if ((r.quotaExhausted || NOT_NOW.test(why) || why.startsWith(STUDIO_ISOLATION_LOST)) && !r.directiveBlocked) {
              parkJob(ctx, why);
              giveBack({ status: "paused_on_restart", summary: why, attempt: attempt - 1 });
              return { task, ok: false, halted: true };
            }
            giveBack({ status: "blocked", summary: why });
            return { task, ok: false, status: "blocked", summary: why, workerId };
          }
          const leftovers = snapshotId && !r.ok ? await checkLeftovers(ctx, dept, snapshotId, grants) : "";
          if (r.blockedByWorker) {
            giveBack({ status: "blocked", summary: `Question: ${r.reason}` });
            return { task, ok: false, status: "blocked", summary: `The worker needs an answer: ${r.reason}`, workerId };
          }
          last = oneLine(r.error || said || "the worker failed", SUMMARY_CHARS);
          if (r.failureKind === "quota") { // the next seat takes over at once; when none is left the launch above answers quotaExhausted
            ctx.notes.push(`${r.providerId} ran out of quota, so its work moved to another seat`);
            if (leftovers) feedback = leftovers;
            giveBack({ status: "queued", summary: last, attempt: attempt - 1 });
            continue;
          }
          if (r.ok) {
            try {
              const audit = readOnly || (!wt && ctx.isolated) ? { ok: true, files: [], violations: [], outside: [] } : await auditWorker(ctx, dept, wt, snapshotId, grants);
              noteOutside(ctx, dept, audit.outside);
              store.upsertWorker?.({ id: workerId, files: audit.files.slice(0, 50), attempt: n });
              if (!audit.ok) {
                last = audit.error || `Changed files this department does not own: ${audit.violations.slice(0, 8).map((v) => `${v.path} (${v.deptId ? `owned by ${rows().getDepartment(v.deptId)?.name || v.deptId}` : v.reason})`).join(", ")}`;
              } else {
                const methods = checkMethods(ctx, dept, task, brief, wt, audit);
                if (methods.reject) throw new Error(methods.reject);
                const merged = wt ? await integrateWorker(ctx, wt) : null;
                methods.settle();
                if (merged?.commit) save(ctx, { spent: { integrationHead: merged.commit } });
                giveBack({ status: "done", summary: oneLine(said, SUMMARY_CHARS), verdict: null, snapshotId, ...(merged ? { baseCommit: merged.before || null, headCommit: merged.commit || null } : {}) });
                return { task, ok: true, status: "done", summary: said, files: audit.files, workerId };
              }
            } catch (e) {
              conflict = Boolean(e?.conflicts?.length);
              last = conflict ? `Conflicts with work that was integrated meanwhile: ${e.conflicts.slice(0, 8).join(", ")}` : oneLine(e?.message || e, SUMMARY_CHARS);
            }
          }
          if (r.timedOut) maxAttempts = STUDIO_TIMEOUT_ATTEMPTS;
          feedback = [r.timedOut ? hungRunFeedback(r) : last, leftovers].filter(Boolean).join("\n");
          if (conflict && conflicts < STUDIO_CONFLICT_RETRIES) { // not a failed attempt: redo it on top of the sibling's work
            conflicts++;
            redo = true;
            feedback = `${last}. Your folder now holds the current state with that work in it. Do your task again on top of it and keep the other change.`;
            giveBack({ status: "queued", summary: last, attempt: attempt - 1 });
            continue;
          }
          redo = conflict || Boolean(r.timedOut && r.diffStat?.empty !== true); // the retry is told where the set-aside work is
          const again = n < maxAttempts;
          giveBack({ status: again ? "queued" : "failed", summary: last });
          if (!again)
            return { task, ok: false, status: "failed", summary: `Failed after ${n} attempts: ${last}`, workerId };
          n++;
        }
        return { task, ok: false, status: "failed", summary: last };
      } finally { await dropWorktree(ctx, wt); } // merged or empty ones go, unmerged edits always stay
    })));
  }

  /** v2.9.0 (HST-12): no picture generator is free. This one task waits (no attempt is used); the job and every unrelated task go on. */
  function waitForAsset(ctx, dept, task, giveBack, { why, attempt, resetsAt, estimated, workerId }) {
    const summary = oneLine(`${why}.${resetsAt ? ` The generator is back ${estimated ? "at about" : "at"} ${new Date(resetsAt).toISOString()}.` : ""} No paid service was used.`, SUMMARY_CHARS);
    giveBack({ status: "blocked_asset", summary, attempt: attempt - 1 });
    ctx.blockedAssets[task.id] = { resetsAt, estimated, reason: oneLine(why, 300), at: now() };
    save(ctx, { spent: { blockedAssets: ctx.blockedAssets } });
    ctx.notes.push(`${dept.name}: a picture waits for a generator${resetsAt ? ` (${estimated ? "about " : ""}${new Date(resetsAt).toISOString()})` : ""}. Nothing drawn in code may stand in for it`);
    return { task, ok: false, status: "blocked_asset", summary, workerId };
  }

  function finishTask(ctx, task, token, patch) {
    rows().updateTask(task.id, patch);
    pollenChanged(ctx, task.deptId);
    return { task, ok: patch.status === "done", status: patch.status, summary: patch.summary };
  }
  /** Remove a worker's worktree once its work is in the job's branch. Unintegrated edits are always kept. */
  async function dropWorktree(ctx, wt) {
    if (!wt) return;
    try {
      await lockFor(`merge:${ctx.id}`)(() => worktrees.removeSafe(ctx.project.path, wt.ownerId, { baseRef: ctx.integration.branch }));
    } catch { /* kept: nothing is lost */ }
  }

  // ==== Leads — plan, start the bees, judge the results, report back ====
  function leadFrame(ctx, dept, brief) {
    const others = ownership(ctx.project).departments.filter((d) => d.id !== dept.id);
    const mem = memoryOn(ctx.project, dept) ? rows().listActiveMemory(dept.id) : [];
    return [
      `You are the Lead of the "${dept.name}" department. You are read-only: you plan and review, your workers edit. Never start agents or sub-agents yourself.`,
      dept.scope ? `Scope: ${dept.scope}` : "",
      `Folders you own: ${dept.owns.join(", ") || "none yet (your workers can only read)"}`,
      others.length ? `Other departments (never plan work in their folders): ${others.map((d) => `${d.name} [${d.owns.join(", ") || "none"}]`).join("; ")}` : "",
      gate().roleCard(ctx.projectId, dept.name) && `\n${gate().roleCard(ctx.projectId, dept.name)}${GATE_MODE_TEXT[ctx.gateMode] || ""}`,
      mem.length ? `\n## Department memory\n${mem.map((m) => `- (${m.kind}) ${m.text}`).join("\n")}` : "",
      `\n${NO_POPUP_RULES}`,
      `\n## Brief from Queen Bee\n${brief}`,
    ].filter(Boolean).join("\n");
  }
  const leadPlan = (ctx) => [
    "\n## Now: plan the work", `Read the code you need, then list 1 to ${MAX_TASKS_PER_PLAN} tasks. ${parallelJob(ctx) ? "Independent tasks run at the same time, each worker in its own git worktree, and are merged as they finish." : "They run one after another in this order, so a later task sees the earlier ones."} Write each task so a worker who sees nothing else can do it, and give each one its own short name.`,
    'A task that builds on another one lists that task in "needs" by name: it starts only after it is done and then sees its result. In "files" list the files or folders a task will change: tasks that share one run one after the other. Split the work so that most tasks need neither. A read-only task without "needs" waits for the writing tasks listed before it.',
    'Only a task that really gains from Fable 5.2 (story or creative writing, game design systems, dense documents) may add "provider": "fable". Never use it for routine code, builds or bulk reads.',
    LEAD_NO_POPUP_RULE,
    "DEPT_DISPATCH:", "```json", '{"tasks": [{"name": "<short, unique>", "task": "<complete instructions and how to check them>", "taskType": "code|test|docs|audit|image_gen", "effort": "low|medium|high", "readOnly": false, "needs": ["<task name>"], "files": ["<file or folder>"], "produces": "<optional: the obligation id of the production contract this task delivers>"}]}', "```",
    'Final pictures and textures are "image_gen" tasks: they go to a real picture generator, never to code that draws shapes. When no generator is free, only that task and the tasks that need it wait.',
    "When a file nobody in your department owns must change (a shared path or an unowned file), ask for it separately:",
    "SHARED_FILE_REQUEST:", "```json", '{"paths": ["<file>"], "task": "<exact change>", "reason": "<why>"}', "```",
  ].join("\n");
  const LEAD_REVIEW = (climb) => [
    "\n## Now: review", "Check the results against the brief and the user's request. Look at the files, not only at the summaries. Then report honestly; say what was not checked.",
    "DEPT_REPORT:", "```json", '{"status": "done|rework|blocked", "summary": "<what changed, what was verified, what is open>", "memory": [{"kind": "rule|decision|note", "text": "<lasting fact worth knowing next time>"}]}', "```",
    'With "rework" also append a DEPT_DISPATCH section in the planning format with only the missing tasks.',
    climb ? 'If a measurable goal is left that is worth repeated tries, you may append DEPT_PROPOSE_CLIMB: followed by a JSON climb spec (goal, kind, owns, verifier, limits). It only becomes a proposal: the user decides.' : "",
  ].filter(Boolean).join("\n");

  /** One Lead turn on the department's hidden thread. A seat that is out of quota hands the same turn to the next free seat. */
  async function lead(ctx, dept, leadTask, brief, tail) {
    let said = false;
    for (;;) {
      const st = await orch().routerState();
      const out = orch().quotaExcluded?.() || []; // read again every time: a seat whose rest is over may lead again
      const pick = pickLead(st, { explain: true, dept, queenProviderId: queenProviderId(), exclude: out });
      if (!pick.ok) {
        const why = out.length ? orch().quotaExhaustedReason?.(`the ${oneLine(dept.name, 40)} Lead's work`) || `Quota exhausted: ${pick.reason}` : pick.reason;
        if (out.length) ctx.quotaOut = true;
        parkJob(ctx, `${why}${pick.suggestedLabel ? ` (you can pin ${pick.suggestedLabel}: ${pick.suggestedReason})` : ""}`);
        return { ok: false, halted: true };
      }
      if (noMore(ctx)) return { ok: false, halted: true };
      const room = reserveAttempt({ jobBudget: ctx.budget, estimatedCalls: 1 });
      if (!room.ok) return { ok: false, error: `The job reached its limit of ${ctx.budget.maxLaunches} AI launches.` };
      if (pick.skippedNote) ctx.notes.push(`${dept.name} Lead: ${pick.skippedNote}`);
      if (!said) {
        said = true;
        try {
          store.addMessage(dept.threadId, { role: "user", text: tail.message, meta: { studio: true, jobId: ctx.id } });
        } catch { /* history only */ }
      }
      const workerId = `lead_${newId(ctx.id.slice(-6))}`;
      const ids = [workerId, `${workerId}_2`]; // _2: a session that could not be resumed starts once more
      for (const id of ids) ctx.queued.add(id); // so Stop also reaches a Lead that still waits for a free slot
      try {
        const r = await orch().runLead({
          threadId: dept.threadId, project: ctx.project, pick, cwd: ctx.isolated ? ctx.integration.cwd : ctx.project.path, turn: ctx.turn, memoryOn: memoryOn(ctx.project, dept), sessionKey: ctx.id, workerId,
          directive: ctx.directive, onHandle: launchHook(ctx, dept.id, room.reservation), readOnlyDirs: orch().projectExtraFolders?.(ctx.project) || [],
          record: { name: `${oneLine(dept.name, 30)} Lead`, deptId: dept.id, studioJobId: ctx.id, studioTaskId: leadTask.id, taskType: "lead", routingReason: oneLine(pick.reason, 300) }, task: tail.title,
          buildPrompt: ({ resuming }) => [resuming ? `You are still the Lead of "${dept.name}" (read-only).` : leadFrame(ctx, dept, brief), directiveBlock(ctx.directive), tail.message, tail.format].filter(Boolean).join("\n\n"),
        });
        if (r.failureKind === "quota") { // before its text is read: half an answer is not a plan or a report
          refundQuota(ctx, dept.id, room.reservation);
          if (halted(ctx)) return { ok: false, halted: true };
          ctx.notes.push(`${pick.providerId} ran out of quota, so its work moved to another seat`);
          continue;
        }
        // v2.8.3 (WRK-24): half an answer never enters the history; the line that replaces it keeps the reason and the usage
        const said = r.stalled || r.timedOut ? `The Lead did not finish (${oneLine(r.error || "stalled", 300)}). The partial answer was not kept.` : r.text;
        if (r.text) {
          try {
            store.addMessage(dept.threadId, { role: "worker", text: said, meta: { studio: true, lead: true, jobId: ctx.id, providerId: pick.providerId, model: pick.model }, usage: r.usage });
          } catch { /* history only */ }
        }
        if (halted(ctx) || (r.stopped && noMore(ctx))) return { ok: false, halted: true };
        if (r.held || (r.blocked && !r.directiveBlocked && NOT_NOW.test(String(r.error || "")))) {
          parkJob(ctx, r.error || "nothing new starts right now");
          return { ok: false, halted: true };
        }
        // v2.8.3 (WRK-24): half an answer is not a plan or a report
        if (r.stalled || r.timedOut) return { ok: false, error: r.error || "the Lead stalled" };
        if (!r.ok && !r.text) return { ok: false, error: r.error || "the Lead did not answer" };
        return { ok: true, ...parseLeadReply(r.text) };
      } finally {
        room.reservation.release();
        for (const id of ids) ctx.queued.delete(id);
      }
    }
  }

  /** Queue the file changes nobody in this department owns. A path of another department goes to that department. */
  function arbitrateShared(ctx, dept, leadTask, requests) {
    const made = [];
    for (const req of requests) {
      const byOwner = new Map();
      for (const p of req.paths) {
        const o = resolveOwner(p, ownership(ctx.project));
        if (o.reason === "invalid_path") {
          ctx.notes.push(`${dept.name} asked for an invalid path: ${oneLine(p, 80)}`);
          continue;
        }
        const key = o.deptId || "";
        byOwner.set(key, [...(byOwner.get(key) || []), p.replace(/\\/g, "/").replace(/^\.\//, "")]);
      }
      for (const [owner, paths] of byOwner) {
        const target = owner || dept.id;
        const brief = { task: `${req.task}\n\nOnly these files: ${paths.join(", ")}${req.reason ? `\nWhy: ${req.reason}` : ""}`, name: `${oneLine(dept.name, 20)} request`, taskType: "code", ...(owner ? {} : { sharedGrants: paths }), requestedBy: dept.id, needs: [], files: paths };
        made.push(enqueueTask({ jobId: ctx.id, deptId: target, parentId: leadTask.id, brief }));
        pollenChanged(ctx, target);
      }
    }
    return made;
  }

  /**
   * Work through one department's Pollen Queue. Isolated + Full Tilt: every task whose waits are over starts at once (the
   * orchestrator's slot pool and hardware guards decide when each bee really runs). Otherwise one task at a time. It never
   * returns while one of its tasks still runs, so nothing is left behind when the job pauses.
   */
  async function runTasks(ctx, dept, mine) {
    const running = new Map();
    const results = [];
    let stop = false;
    const start = (t) => running.set(t.id, runTask(ctx, t).catch((e) => {
      const why = oneLine(e?.message || e, SUMMARY_CHARS);
      const token = ctx.claims.get(t.id);
      if (token) {
        ctx.claims.delete(t.id);
        rows().releaseTask(t.id, token, { status: "failed", summary: why });
      } else rows().updateTask(t.id, { status: "failed", summary: why });
      return { task: t, ok: false, status: "failed", summary: why };
    }).then((r) => {
      running.delete(t.id);
      if (r.halted) {
        stop = true;
        return;
      }
      results.push(r);
      if (rows().getTask(t.id)?.status === "queued")
        rows().updateTask(t.id, { status: "failed" }); // never loop on one task
    }));
    for (;;) {
      if (ctx.park) drainQueued(ctx); // no seat left, or the settings changed: the waiting bees would only be turned away one by one
      if (!stop && !noMore(ctx)) {
        const tasks = mine();
        const status = new Map(tasks.map((t) => [t.id, t.status]));
        const briefs = tasks.map(readBrief);
        const waits = taskWaits(tasks.map((t, i) => ({ id: t.id, name: briefs[i].name, needs: briefs[i].needs, files: briefs[i].files, owns: briefs[i].owns, readOnly: isReadOnly(briefs[i]) })));
        const over = (id) => !running.has(id) && !OPEN_TASK.includes(status.get(id));
        const open = tasks.map((t, i) => ({ t, w: waits[i] })).filter(({ t }) => t.status === "queued" && !running.has(t.id));
        const lost = open.filter(({ w }) => w.needs.some((id) => over(id) && LOST_TASK.includes(status.get(id))));
        if (lost.length) { // their own dependents are found in the next pass
          for (const { t, w } of lost) {
            const asset = w.needs.every((id) => !LOST_TASK.includes(status.get(id)) || status.get(id) === "blocked_asset");
            results.push(finishTask(ctx, t, null, asset ? { status: "blocked_asset", summary: "Waits for a picture task it needs: no generator is free yet." } : { status: "skipped", summary: "Skipped: a task it needs did not finish." }));
          }
          continue;
        }
        // Asked again on every pass: the user may change the bee limit or the protocol while the department works.
        const cap = parallelJob(ctx) ? Math.max(1, orch().maxWorkers()) : 1;
        for (const { t, w } of open) {
          if (running.size >= cap) break;
          if (!w.needs.every((id) => over(id) && status.get(id) === "done") || !w.after.every(over)) continue;
          if (w.unknown.length)
            ctx.notes.push(`${dept.name}: a task needs "${oneLine(w.unknown.join(", "), 80)}", which is not in the plan, so it ran in list order`);
          if (w.circular.length)
            ctx.notes.push(`${dept.name}: a task and "${oneLine(w.circular.join(", "), 80)}" need each other, so it ran first`);
          start(t);
        } // waitGraph() leaves no circle, so something can always start
      }
      if (!running.size) return { results, halted: stop };
      await Promise.race(running.values());
    }
  }

  async function runDepartment(ctx, entry) {
    const dept = rows().getDepartment(entry.deptId);
    const leadTask = entry.leadTask;
    const fail = (status, text) => {
      rows().updateTask(leadTask.id, { status, summary: oneLine(text, SUMMARY_CHARS) });
      setDept(ctx, dept.id, { status });
      ctx.reports[dept.id] = { status, summary: text };
      save(ctx, { spent: { reports: ctx.reports } });
      return { deptId: dept.id, ok: status === "done", status, summary: text };
    }; // "done": the Lead found nothing to change, so departments behind it go on
    const pause = () => {
      if (OPEN_TASK.includes(rows().getTask(leadTask.id)?.status))
        rows().updateTask(leadTask.id, { status: "paused_on_restart" });
      return { deptId: dept.id, ok: false, halted: true };
    };
    setDept(ctx, dept.id, { status: "planning", startedAt: ctx.depts.get(dept.id)?.startedAt || now() });
    rows().updateTask(leadTask.id, { status: "working" });
    const mine = () => rows().listTasks(ctx.id).filter((t) => t.parentId === leadTask.id);
    const enqueue = (tasks) => {
      for (const t of tasks) enqueueTask({ jobId: ctx.id, deptId: dept.id, parentId: leadTask.id, brief: t });
      pollenChanged(ctx, dept.id);
    };
    if (!mine().length) {
      const plan = await lead(ctx, dept, leadTask, entry.brief, { title: `Plan: ${oneLine(entry.brief, 120)}`, message: "Plan this brief.", format: leadPlan(ctx) });
      if (plan.halted) return pause();
      if (!plan.ok) return fail("failed", plan.error);
      if (!plan.tasks.length && !plan.sharedRequests.length)
        return fail(plan.report?.status === "done" ? "done" : "blocked", plan.report?.summary || plan.text || plan.errors[0] || "The Lead planned no work.");
      enqueue(plan.tasks);
      arbitrateShared(ctx, dept, leadTask, plan.sharedRequests);
    }
    for (let round = 0; ; round++) {
      setDept(ctx, dept.id, { status: "working" });
      const { results, halted: stopped } = await runTasks(ctx, dept, mine);
      if (stopped || noMore(ctx)) return pause();
      setDept(ctx, dept.id, { status: "reviewing" });
      const list = mine().map((t) => {
        const b = readBrief(t);
        const r = results.find((x) => x.task.id === t.id);
        return `- [${t.status}] ${oneLine(b.task, 200)}\n  ${oneLine(r?.summary || t.summary || "no summary", 1500)}${r?.files?.length ? `\n  Files: ${r.files.slice(0, 20).join(", ")}` : ""}`;
      }).join("\n");
      const climbOk = climbAllowed(ctx.project, dept);
      const rep = await lead(ctx, dept, leadTask, entry.brief, { title: "Review the results", message: `Results of your workers:\n${list}`, format: LEAD_REVIEW(climbOk) });
      if (rep.halted) return pause();
      if (!rep.ok) return fail("failed", rep.error);
      const report = rep.report || { status: "blocked", summary: rep.text || rep.errors[0] || "The Lead gave no report.", memory: [] };
      if (memoryOn(ctx.project, dept))
        for (const m of report.memory)
          rows().addMemory({ deptId: dept.id, kind: m.kind, text: m.text, paths: m.paths, source: `job:${ctx.id}` });
      if (climbOk && rep.climbs.length && proposeClimb) {
        try {
          await proposeClimb({ projectId: ctx.projectId, threadId: ctx.threadId, deptId: dept.id, jobId: ctx.id, spec: rep.climbs[0] });
        } catch (e) {
          ctx.notes.push(`${dept.name}: the climb proposal was not usable (${oneLine(e?.message || e, 200)})`);
        }
      }
      const before = mine().length;
      if (round < LEAD_REWORK_ROUNDS) {
        if (report.status === "rework") enqueue(rep.tasks);
        arbitrateShared(ctx, dept, leadTask, rep.sharedRequests);
      }
      if (mine().length > before) continue;
      const failed = mine().some((t) => ["failed", "blocked", "blocked_asset", "skipped"].includes(t.status));
      const status = report.status === "done" ? "done" : "blocked"; // "rework" without any new task cannot go on by itself
      rows().updateTask(leadTask.id, { status, summary: oneLine(report.summary, SUMMARY_CHARS) });
      setDept(ctx, dept.id, { status });
      ctx.reports[dept.id] = { status, summary: report.summary, openTasks: failed };
      save(ctx, { spent: { reports: ctx.reports } });
      return { deptId: dept.id, ok: status === "done", status, summary: report.summary };
    }
  }

  /**
   * Run every department of one dispatch. Full Tilt: all independent ones at once (their bees share the orchestrator's slot
   * pool), overlapping or dependent ones in order. Normal: one department at a time.
   */
  async function runDepartments(ctx, entries) {
    const index = new Map(entries.map((e, i) => [e.deptId, i]));
    const owns = entries.map((e) => cleanOwns(rows().getDepartment(e.deptId)?.owns || []));
    const overlaps = owns.map((mine, i) => owns.flatMap((theirs, j) => (j < i && mine.some((a) => theirs.some((b) => pathsOverlap(a, b))) ? [j] : [])));
    const { on, circular } = waitGraph(entries.map((e, i) => e.needs.map((d) => index.get(d)).filter((j) => Number.isInteger(j) && j !== i)), overlaps);
    if (circular.length) ctx.notes.push("Some departments need each other, so one of them started first");
    const state = entries.map(() => "pending");
    const running = new Map();
    const out = [];
    /** Everything behind a failed department is skipped before anything starts, however the list is sorted, also while the job pauses. */
    const skipLost = () => {
      // Repeats until nothing changes: a skipped department also takes the ones behind it along.
      for (let i; (i = state.findIndex((s, k) => s === "pending" && [...on[k]].some((d) => state[d] === "failed"))) >= 0;) {
        state[i] = "failed";
        const why = "Skipped: a department this work depends on did not finish.";
        rows().updateTask(entries[i].leadTask.id, { status: "skipped", summary: why });
        ctx.reports[entries[i].deptId] = { status: "blocked", summary: why };
        setDept(ctx, entries[i].deptId, { status: "blocked" });
        save(ctx, { spent: { reports: ctx.reports } });
        out.push({ deptId: entries[i].deptId, ok: false, status: "blocked", summary: why });
      }
    };
    for (;;) {
      // Read again on every pass, so switching between Normal and Full Tilt counts from the next department on.
      const cap = fullTilt() ? entries.length : 1;
      if (!halted(ctx)) skipLost();
      if (!noMore(ctx)) {
        for (let i = 0; i < entries.length && running.size < cap; i++) {
          if (state[i] !== "pending" || ![...on[i]].every((d) => state[d] === "done")) continue;
          state[i] = "running";
          running.set(i, runDepartment(ctx, entries[i]).catch((e) => {
            const why = oneLine(e?.message || e, SUMMARY_CHARS);
            ctx.reports[entries[i].deptId] = { status: "failed", summary: why };
            rows().updateTask(entries[i].leadTask.id, { status: "failed", summary: why });
            setDept(ctx, entries[i].deptId, { status: "failed" });
            return { deptId: entries[i].deptId, ok: false, status: "failed", summary: String(e?.message || e) };
          })
            .then((r) => {
              state[i] = r.ok ? "done" : r.halted ? "halted" : "failed";
              running.delete(i);
              out.push(r);
            }));
        }
      }
      if (!running.size) return out;
      await Promise.race(running.values());
    }
  }

  // ==== Wax Seal and proof — run the project's own checks, then take the picture ====
  async function changedInJob(ctx) {
    if (ctx.isolated) {
      const { head } = await worktrees.commitSnapshot(ctx.project.path, ctx.integration.ownerId, "Studio integration");
      if (head) noteHead(ctx.id, head);
      const from = await worktrees.diffBase(ctx.project.path, ctx.integration.ownerId, ctx.integration.baseCommit); // without the production files the server itself put there
      const r = await git(["diff", "--name-only", "-z", "--no-renames", from, "HEAD", "--"], { cwd: ctx.integration.path });
      if (!r.ok) throw new Error("the job branch could not be compared");
      return { root: ctx.integration.path, files: r.stdout.split("\0").filter(Boolean) };
    }
    const cmp = await snapshots.compareSnapshot({ snapshotId: ctx.snapshotId });
    if (!cmp.ok) throw new Error(cmp.message || cmp.error || "the changes could not be compared");
    return { root: ctx.project.path, files: cmp.changedInOwns.filter((c) => c.status !== "deleted").map((c) => c.relPath) };
  }

  /** The commit a job's branch stands on. A council verdict is bound to it, so later work shows that verdict as outdated. */
  function noteHead(jobId, head) {
    const spent = rows().getJob(jobId)?.spent || {};
    if (head && spent.integrationHead !== head) rows().updateJob(jobId, { spent: { ...spent, integrationHead: head } });
    return head || null;
  }
  /** The same, read from git right now. null for a Checkpointed job or a branch folder that is gone. */
  async function integrationHead(jobId) {
    const it = needJob(jobId).spent?.integration;
    if (!it || !fs.existsSync(it.path)) return null;
    const r = await git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { cwd: it.path });
    return r.ok ? noteHead(jobId, r.stdout.trim()) : null;
  }

  /**
   * 🍯 Wax Seal: no unresolved conflicts, then the project's own checks. A check that did not run is always named, and when
   * none ran at all the answer is "unverified": nothing was proven, so it is never shown as passed.
   */
  async function runWaxSeal(ctx, { signal = null, track = null } = {}) {
    const set = (waxSeal) => {
      const spent = { ...(rows().getJob(ctx.id)?.spent || {}), waxSeal };
      rows().updateJob(ctx.id, { spent });
      changed(ctx.projectId);
      return waxSeal;
    };
    set({ status: "running", summary: null, checkedAt: null });
    const done = (status, text, skipped = []) => set({ status, summary: oneLine(text, 400), checkedAt: now(), ...(skipped.length ? { skipped: skipped.slice(0, 10).map((s) => oneLine(s, 160)) } : {}) });
    try {
      const { root, files } = await changedInJob(ctx);
      const conflicts = findConflictMarkers(root, files);
      if (conflicts.length) return done("failed", `Unresolved conflict markers in ${conflicts.slice(0, 5).join(", ")}`);
      const cwd = ctx.isolated ? ctx.integration.cwd : ctx.project.path;
      const { checks, skipped } = sealChecksFor(cwd, gate().approvedChecks(ctx.projectId));
      const passed = [];
      const optional = [];
      for (const c of checks) {
        if (signal?.aborted) return done("idle", "Stopped before all checks ran.");
        const r = await runCheck(c.command, { cwd, signal, runCmd: (cmd, o) => runTrackedCommand(cmd, { ...o, ...(track ? { onRun: track } : {}) }) });
        if (signal?.aborted) return done("idle", "Stopped before all checks ran.");
        if (!r.ok && /not found|not installed/i.test(String(r.reason)) && !r.result) {
          (c.mandatory === false ? optional : skipped).push(`${c.label}: ${oneLine(r.reason, 80)}`);
          continue;
        }
        if (!r.ok) return done("failed", `${c.label} failed: ${oneLine(r.reason, 200)}`);
        passed.push(c.label);
      }
      const mandatory = skipped.length;
      skipped.push(...optional); // v2.9.0 (MTH-08): a required check that did not run is never "passed"
      if (!passed.length)
        return done("unverified", `No project check ran, so nothing proves this work builds${skipped.length ? ` · not run: ${skipped.join("; ")}` : " · this project has no check Hivemind knows"}`, skipped);
      const ran = `${passed.join(", ")} passed`;
      return done(mandatory ? "unverified" : "passed", skipped.length ? `${ran} · not run: ${skipped.join("; ")}` : ran, skipped);
    } catch (e) { return done("failed", `The check could not run: ${oneLine(e?.message || e, 200)}`); }
  }

  /** What the work of a job is right now: its commit, or a hash over the changed files of a Checkpointed one. */
  async function workHash(ctx) {
    if (ctx.isolated) {
      await changedInJob(ctx);
      return integrationHead(ctx.id);
    }
    const cmp = await snapshots.compareSnapshot({ snapshotId: ctx.snapshotId });
    if (!cmp.ok) throw new Error(cmp.message || cmp.error || "the changes could not be compared");
    return hashFiles(ctx.project.path, cmp.changedInOwns.map((c) => c.relPath));
  }
  /**
   * v2.9.0 (MTH-06, MTH-07): between the Wax Seal and the Queen's review the server takes the proof of a proof job itself, and a
   * reviewer who built none of it looks at it. Every other job, and a project without a contract, skips this (null).
   */
  async function captureProof(ctx, { signal = null, track = null } = {}) {
    const p = prover();
    const g = gate();
    if (!p || !ctx.proof || !g.hasContract(ctx.projectId)) return null;
    const spentNow = () => rows().getJob(ctx.id)?.spent || {};
    if (spentNow().waxSeal?.status === "failed") {
      ctx.notes.push("No proof was taken, because the Wax Seal failed.");
      return null;
    }
    rows().updateJob(ctx.id, { spent: { ...spentNow(), proofSeal: { status: "running", summary: "Taking and reviewing the proof…", checkedAt: null, pillars: [], exceptions: [], debt: 0 } } });
    changed(ctx.projectId);
    try {
      const { seats, makers } = proofSeats(await getRouterState());
      const ask = async ({ seat, prompt, files }) => p.withFolder(ctx.projectId, files, async (dir) => {
        const room = reserveAttempt({ jobBudget: ctx.budget, estimatedCalls: 1 });
        if (!room.ok) throw new Error(`the job reached its limit of ${ctx.budget.maxLaunches} AI launches`);
        try {
          const r = await orch().runJobSeat({
            provider: seat.provider, readOnly: true, cwd: dir, projectId: ctx.projectId, threadId: ctx.threadId, role: "council", signal, prompt, task: "Review the proof", record: { name: "Proof reviewer", studioJobId: ctx.id, taskType: "review" },
            onHandle: (h) => {
              room.reservation.charge();
              rows().updateJob(ctx.id, { spent: { ...spentNow(), launches: ctx.budget.used } });
              if (track) track(jobRun(orch(), h));
            },
          });
          store.recordDetachedUsage({ projectId: ctx.projectId, threadId: ctx.threadId, workerId: r.workerId, provider: seat.id, model: seat.provider.model, taskType: "review", durationMs: r.durationMs, usage: r.usage });
          if (!r.ok) throw new Error(r.error || "no answer");
          return r.text;
        } finally { room.reservation.release(); }
      });
      const r = await p.prove({ projectId: ctx.projectId, pillarId: ctx.proof, cwd: ctx.isolated ? ctx.integration.cwd : ctx.project.path, integrationHash: () => workHash(ctx), seats, workerMakers: [...ctx.makers], makersConnected: makers, ask, signal, onRun: track });
      if (r.skipped) ctx.notes.push(`No proof was taken: ${r.reason}`);
      ctx.notes.push(...(r.notes || []));
      return r;
    } catch (e) {
      ctx.notes.push(`The proof could not be taken: ${oneLine(e?.message || e, 200)}`);
      return null;
    }
  }

  /**
   * v2.9.0 (MTH-08): the second seal. The Wax Seal says that the work builds; this one says whether the hard parts are proven and
   * their real assets exist. A project without a production contract has no such seal (null). It never opens or closes a gate.
   */
  function runProofSeal(ctx) {
    const g = gate();
    if (!g.hasContract(ctx.projectId)) return null;
    const set = (proofSeal) => {
      rows().updateJob(ctx.id, { spent: { ...(rows().getJob(ctx.id)?.spent || {}), proofSeal } });
      changed(ctx.projectId);
      return proofSeal;
    };
    try {
      const root = ctx.isolated ? ctx.integration.cwd : ctx.project.path;
      g.refreshDebt(ctx.projectId, root);
      const st = g.status(ctx.projectId);
      const owed = g.obligations(ctx.projectId, root).filter((o) => o.required && o.state !== "final");
      const debt = [...new Map(st.pillars.flatMap((p) => p.debt).map((d) => [d.key, d])).values()];
      const locked = st.pillars.filter((p) => !p.open);
      const [status, text] = !st.approved ? ["unverified", "The production contract is not approved yet"] : st.stale ? ["unverified", "The exported contract was edited and is not approved"]
        : debt.some((d) => d.tier === "block") ? ["failed", `Open production debt: ${describeHits(debt)}`] : owed.length ? ["missing_asset", `Final assets are missing: ${owed.slice(0, 5).map((o) => `${o.id} (${o.reason || o.state})`).join(", ")}`]
          : locked.length && locked.every((p) => p.awaitingApproval) ? ["awaiting_approval", `The proof passed and waits for your approval: ${locked.slice(0, 5).map((p) => p.title).join(", ")}`] : locked.length ? ["unverified", `Not proven yet: ${locked.slice(0, 5).map((p) => `${p.title}${p.message ? ` (${p.message})` : ""}`).join("; ")}`]
            : st.pillars.some((p) => p.state === "open_accepted_unproven") ? ["accepted_unproven", "You accepted this work without proof"] : ["proven", "Every hard part is proven and its assets are real"];
      return set({ status, summary: oneLine(text, 400), checkedAt: now(), revision: st.revision, pillars: st.pillars.slice(0, 40).map((p) => ({ id: p.id, title: oneLine(p.title, 80), state: p.state, verdict: p.verdict || "UNVERIFIED" })), exceptions: g.exceptionLines(ctx.projectId).slice(0, 20), debt: debt.length });
    } catch (e) {
      return set({ status: "unverified", summary: `The proof could not be checked: ${oneLine(e?.message || e, 200)}`, checkedAt: now(), pillars: [], exceptions: [], debt: 0 });
    }
  }
  const proofText = (p) => (p ? `${p.status}: ${p.summary}${p.pillars?.length ? `\nParts: ${p.pillars.map((x) => `${x.title}: ${x.verdict} (${x.state})`).join("; ")}` : ""}\nExceptions in force: ${p.exceptions?.length ? p.exceptions.join("; ") : "none"}` : "");

  // ==== Queen review — evidence in, sign-off or one more round out (MTH-07) ====
  /** The job a council should audit: the one on this branch (targetHash), else the job the UI shows. */
  function auditTarget(projectId, targetHash = null) {
    const jobs = rows()?.listJobs(projectId) || [];
    return (targetHash && jobs.find((j) => j.integrationRef === targetHash || j.spent?.integrationHead === targetHash)) || currentJob(projectId);
  }
  /** Frozen evidence for a council audit of one job: { text, cwd }. Reads only. */
  async function jobEvidence(jobId) {
    const job = needJob(jobId);
    const project = needProject(job.projectId);
    const it = job.spent?.integration || null;
    const names = new Map(rows().listDepartments(job.projectId, { includeArchived: true }).map((d) => [d.id, d.name]));
    let changes = "";
    if (it && fs.existsSync(it.path)) {
      const from = await worktrees.diffBase(project.path, it.ownerId, it.baseCommit).catch(() => it.baseCommit);
      const r = await git(["diff", "--no-color", "--no-ext-diff", "--stat", "--patch", from, "--"], { cwd: it.path });
      changes = r.ok ? r.stdout : "The diff could not be read.";
    } else if (!it && job.spent?.snapshotId) {
      const c = await snapshots.compareSnapshot({ snapshotId: job.spent.snapshotId });
      changes = c.ok ? c.changedInOwns.map((x) => `${x.status || "changed"} ${x.relPath}`).join("\n") : "The changed files could not be listed.";
    }
    if (changes.length > EVIDENCE_DIFF_CHARS)
      changes = `${changes.slice(0, EVIDENCE_DIFF_CHARS)}\n[${changes.length - EVIDENCE_DIFF_CHARS} more characters are not shown: read the files in the working folder]`;
    const directive = rows().getDirective(job.directiveId);
    const seal = job.spent?.waxSeal;
    const text = [
      directive ? directiveBlock(directive) : "", `Job status: ${job.status}. 🍯 Wax Seal: ${seal ? `${seal.status} (${seal.summary || "no details"})` : "not run"}`,
      job.spent?.proofSeal ? `Production proof: ${proofText(job.spent.proofSeal)}` : null,
      "Department reports (claims, not proof):", ...Object.entries(job.spent?.reports || {}).map(([id, r]) => `- ${names.get(id) || id}: ${r.status}. ${r.summary}`), "", "Changes of the job:", changes || "none",
    ].filter((x) => x !== null).join("\n");
    return { text, cwd: it && fs.existsSync(it.cwd) ? it.cwd : project.path };
  }

  const splitOps = (plannedOps) => {
    const ops = Array.isArray(plannedOps?.ops) ? plannedOps.ops : [];
    return { ticks: ops.filter((o) => ["tick", "untick"].includes(o?.op)), other: ops.filter((o) => !["tick", "untick"].includes(o?.op)), signed: plannedOps?.queenSignedOff === true };
  };
  /** Remember ticks until the work is accepted. Everything else in PLANNED_OPS may be written at once. */
  function deferTicks(ctx, plannedOps) {
    const { ticks, other, signed } = splitOps(plannedOps);
    if (ticks.length && !gate().isOpen(ctx.projectId)) say(ctx.threadId, "The plan items were not ticked: the production gate is still closed, so nothing counts as proven yet.", { studioJobId: ctx.id }); // MTH-08
    else if (ticks.length && signed)
      rows().savePlanTick({ projectId: ctx.projectId, jobId: ctx.id, items: ticks, status: "pending" });
    if (other.length) orch().applyOps(ctx.project, { queenSignedOff: signed, ops: other }, ctx.threadId);
  }

  async function queenReview(ctx, seal) {
    const proof = rows().getJob(ctx.id)?.spent?.proofSeal || null;
    const names = new Map(rows().listDepartments(ctx.projectId, { includeArchived: true }).map((d) => [d.id, d.name]));
    const reports = Object.entries(ctx.reports).map(([id, r]) => `### ${names.get(id) || id} (${id}): ${r.status}\n${r.summary}${r.openTasks ? "\n(some of its tasks failed or are blocked)" : ""}`).join("\n\n");
    const tail = [
      "## Studio job finished: review it for the user", directiveBlock(ctx.directive), `\n## Department reports\n${reports || "none"}`, `\n## 🍯 Wax Seal\n${seal.status}: ${seal.summary || "no details"}`,
      proof ? `\n## Production proof\n${proofText(proof)}\nThe Wax Seal only says that the work builds. Never call a part finished or proven that is not proven here, and name the exceptions in force.` : "",
      ctx.notes.length ? `\n## Notes\n${[...new Set(ctx.notes)].slice(0, 12).map((n) => `- ${n}`).join("\n")}` : "",
      `\nThe work is ${ctx.isolated ? `on branch ${ctx.integration.branch}, not merged yet: the user decides with Merge or Keep` : "in the project folder; the user accepts it or puts files back from the snapshot"}. Tell the user in plain words what was done, what was checked and what is still open. Never claim more than the reports and the Wax Seal show.`,
      "If planned.md items are now finished, append PLANNED_OPS (ticks are written when the user accepts the work). If something required is missing, append one DEPT_DISPATCH section with only the missing work.",
    ].filter(Boolean).join("\n");
    const q = await orch().runStudioReview({ threadId: ctx.threadId, project: ctx.project, turn: ctx.turn, tail, onHandle: (h) => registry.trackRun(ctx.id, jobRun(orch(), h)) });
    if (halted(ctx)) return { halted: true };
    if (!q.text) return { ok: false, error: q.error || "the review did not run" };
    const d = parseQueenDispatch(q.text);
    const parsed = orch().parseQueen(d.text);
    deferTicks(ctx, parsed.plannedOps);
    store.addMessage(ctx.threadId, { role: "queen", text: orch().shownReply(parsed, d.text), meta: { providerId: q.providerId, review: true, studio: true, studioJobId: ctx.id, dispatch: [] }, usage: q.usage });
    return { ok: true, entries: d.entries };
  }

  // ==== Job lifecycle — start, run, stop, resume, seal, Merge or Keep ====
  /** Match Queen entries to departments (id, else exact name). Two entries for one department become one brief. */
  function resolveEntries(projectId, entries) {
    const depts = rows().listDepartments(projectId);
    const find = (key) => depts.find((d) => d.id === key) || depts.find((d) => d.name.toLowerCase() === String(key).toLowerCase()) || null;
    const byDept = new Map();
    const unknown = [];
    for (const e of entries) {
      const d = find(e.dept);
      if (!d) {
        unknown.push(e.dept);
        continue;
      }
      const cur = byDept.get(d.id) || { deptId: d.id, brief: "", needs: [], ...(e.proof ? { proof: e.proof } : {}), ...(e.method ? { method: e.method } : {}), readOnly: true };
      if ((cur.proof || null) !== (e.proof || null))
        delete cur.proof; // two briefs for one department: only a shared wish counts
      cur.readOnly = cur.readOnly && e.readOnly === true;
      cur.brief = cur.brief ? `${cur.brief}\n\n${e.brief}` : e.brief;
      cur.needs = [...new Set([...cur.needs, ...e.needs.map((n) => find(n)?.id).filter((n) => n && n !== d.id)])];
      byDept.set(d.id, cur);
    }
    return { entries: [...byDept.values()], unknown };
  }
  function ensureThread(project, deptId) {
    const d = rows().getDepartment(deptId);
    if (d.threadId && store.getThread(d.threadId)) return d.threadId;
    const t = store.addThread({ projectId: project.id, title: `${d.name} Lead`, kind: "dept", deptId });
    rows().updateDepartment(deptId, { threadId: t.id });
    return t.id;
  }
  /** MTH-04: why this brief may not be handed out: it asks for a method that already failed, or the gate is closed for it. null = it may. */
  function refusedEntry(projectId, e, { mode = null, pillarId = null } = {}) {
    const st = gate().status(projectId);
    if (!st) return null;
    const failed = st.pillars.find((p) => (!pillarId || p.id === pillarId) && p.rejectedMethods.includes(e.method || (pillarId ? p.methodId : null)));
    if (failed)
      return `The method "${oneLine(e.method || failed.methodId, 60)}" already failed for "${oneLine(failed.title, 80)}". It is not tried again; approve a contract with another method.`;
    if (mode === "read_only") return null; // its tasks cannot write
    const a = gate().admit({ projectId, kind: "studio_brief", paths: rows().getDepartment(e.deptId)?.owns || [], proof: pillarId ? { pillarId } : null });
    return a.ok ? null : a.reason;
  }
  const allowEntries = (ctx, entries) => entries.filter((e) => {
    const why = refusedEntry(ctx.projectId, e, { mode: ctx.gateMode, pillarId: ctx.proof });
    if (why)
      ctx.notes.push(`A brief for ${rows().getDepartment(e.deptId)?.name || e.deptId} was not handed out. ${why}`);
    return !why;
  });
  const addLeadTasks = (ctx, entries) => allowEntries(ctx, entries).map((e) => { ensureThread(ctx.project, e.deptId); return { ...e, leadTask: enqueueTask({ jobId: ctx.id, deptId: e.deptId, brief: { task: e.brief, needs: e.needs } }) }; });

  /**
   * A second job, and the next Start Work wave, wait for this one. dispatch (v2.9.0, MTH-04): the caller wants to start automatic
   * work, so a closed production gate holds it too. { waveZero: true } = the proof wave, whose job is limited when it starts.
   */
  function holdFor(projectId, { dispatch = false, waveZero = false } = {}) {
    const j = (rows()?.listJobs(projectId) || []).find((x) => HOLDING_JOB.includes(x.status));
    if (j) return { jobId: j.id, status: j.status, live: live.has(j.id) };
    const a = dispatch ? gate().admit({ projectId, kind: "plan_wave", discovery: waveZero }) : null;
    return a && !a.ok ? { jobId: null, status: "gate_locked", live: false, code: a.code, reason: a.reason } : null;
  }

  /** How a new job may run: { ok, gate: null | { mode, pillarId } } or { ok: false, message }. Labels only ask; the limits are the server's. */
  function admitJob(projectId, list) {
    const pillars = new Set(list.map((e) => e.proof || null));
    const pillarId = pillars.size === 1 ? [...pillars][0] : null;
    const readOnly = list.every((e) => e.readOnly === true);
    const a = gate().admit({ projectId, kind: "studio_job", items: readOnly ? list.map(() => ({ readOnly: true })) : null, paths: list.flatMap((e) => { const o = rows().getDepartment(e.deptId)?.owns || []; return o.length ? o : [""]; }), proof: pillarId ? { pillarId } : null });
    if (!a.ok)
      return { ok: false, code: a.code, message: `${a.reason} ${a.code === "gate_locked" ? "Ask for research (read-only) or for the proof job of one part." : "Only research (read-only) can start."}` };
    const mode = { mode: a.mode, pillarId: a.pillarId || null };
    const limited = ["read_only", "proof", "exception"].includes(a.mode);
    const why = list.map((e) => refusedEntry(projectId, e, mode)).find(Boolean);
    return why ? { ok: false, code: "method_rejected", message: why } : { ok: true, gate: limited ? mode : null };
  }

  /** Start a job from a Queen DEPT_DISPATCH. Returns { ok, jobId } or { ok: false, message }; the work goes on in the background. */
  function start({ threadId, project, entries, directiveText, messageId = null, planRunId = null }) {
    if (!studioOn(project)) return { ok: false, message: "Hive Studio is off for this project." };
    if (!rows()) return { ok: false, message: "Hive Studio needs the SQLite database." };
    const proto = store.getProtocol();
    if (!["normal", "full_tilt"].includes(proto) || orch().updateHold)
      return { ok: false, message: orch().updateHold ? "An update is waiting, so no Studio job was started." : `Studio jobs need Normal or Full Tilt (now ${proto}).` };
    const hold = holdFor(project.id);
    if (hold) return { ok: false, message: hold.status === "ready" ? "The last Studio job is finished and waits for your Merge or Keep. Decide that first." : hold.status.startsWith("pa") ? "A paused Studio job is still open. Resume or stop it first." : "A Studio job is already running in this project." };
    const { entries: list, unknown } = resolveEntries(project.id, entries);
    if (!list.length) return { ok: false, message: `No such department: ${unknown.join(", ") || "none named"}.` };
    const pass = admitJob(project.id, list);
    if (!pass.ok) return { ok: false, code: pass.code, message: pass.message };
    const id = newId("job");
    const at = now();
    const dir = must(rows().addDirective({ projectId: project.id, jobId: id, messageId, text: directiveText })).directive;
    const job = must(rows().createJob({ id, projectId: project.id, threadId, status: "planning", workspace: isInPlace(project) ? "in_place_checkpointed" : "isolated_worktrees", directiveId: dir.id, planRunId, limits: { maxLaunches: studioLaunchLimit(list.length), maxMinutes: studioMinuteLimit(list.length) }, spent: { launches: 0, startedAt: at, activeMs: 0, ...(pass.gate ? { gate: pass.gate } : {}) } })).job;
    const ctx = newContext(job, { project, directive: dir });
    if (unknown.length) ctx.notes.push(`Queen Bee named departments that do not exist: ${unknown.join(", ")}`);
    registry.register({ id, kind: "studio", label: `Studio: ${oneLine(directiveText, 80)}`, maxMinutes: job.limits.maxMinutes });
    live.set(id, ctx);
    launch(ctx, () => addLeadTasks(ctx, list));
    return { ok: true, jobId: id, departments: list.map((e) => rows().getDepartment(e.deptId).name), done: ctx.done };
  }

  function launch(ctx, makeEntries) {
    ctx.done = runJob(ctx, makeEntries).catch((e) => {
      closeJob(ctx, "failed", `Studio job failed: ${oneLine(e?.message || e, 300)}`);
    }).finally(() => {
      live.delete(ctx.id);
      changed(ctx.projectId);
      const job = rows()?.getJob(ctx.id);
      if (["stopped", "failed"].includes(job?.status)) {
        releaseBranch(job);
        cancelOpenTasks(ctx.id);
      } // the automatic clean-up only ever removes the branch when it is empty
      settlePlanRun(ctx.id);
    });
    registry.bindLifecycle(ctx.id, ctx.done);
  }

  /** Tell Start Work how the job ended: an open job holds it, a stopped or failed one ends it, never a silent repeat. */
  function settlePlanRun(jobId) {
    const job = rows()?.getJob(jobId);
    if (!job) return;
    if (["stopped", "failed"].includes(job.status))
      orch().stopPlanRunFor?.(job.threadId, `the Studio job ${job.status === "failed" ? "failed" : "was stopped"}`);
    else orch().planTurnExit?.(job.threadId, { result: { ok: true } });
  }

  /** Write the final status once, unless a stop or park already did. */
  function closeJob(ctx, status, reason, { notice = true } = {}) {
    if (!ctx.closed) {
      ctx.closed = true;
      save(ctx, { status, reason: reason || null, spent: { quotaParked: status === "parked" && ctx.quotaOut } });
      registry.finish(ctx.id, status === "ready" ? "done" : status, { outcome: status, reason: reason || null });
      if (reason && notice) say(ctx.threadId, reason, { studioJobId: ctx.id });
    }
    changed(ctx.projectId);
  }

  async function runJob(ctx, makeEntries) {
    await Promise.resolve(); // the caller gets its job id before anything else happens
    await prepareWorkspace(ctx);
    let entries = makeEntries();
    fitLimits(ctx);
    const signal = registry.signal(ctx.id);
    for (let round = 0; ; round++) {
      if (!halted(ctx)) save(ctx, { status: "working" });
      if (entries.length && !noMore(ctx)) await runDepartments(ctx, entries);
      if (halted(ctx)) {
        closeJob(ctx, "stopped", "Studio job stopped.");
        return;
      }
      noMore(ctx); // WIND DOWN may have come on while the last seat finished: no seal and no Queen review then
      if (ctx.park) {
        closeJob(ctx, "parked", `Studio job paused: ${oneLine(ctx.park, 300)}. Click Resume when it can go on.`);
        return;
      }
      if (registry.get(ctx.id)?.stopAfterCycle) {
        closeJob(ctx, "stopped", "Studio job stopped after the running step, as you asked.");
        return;
      }
      save(ctx, { status: "reviewing" });
      const seal = await runWaxSeal(ctx, { signal, track: (h) => registry.trackRun(ctx.id, h) });
      if (ctx.proof && !noMore(ctx)) await captureProof(ctx, { signal, track: (h) => registry.trackRun(ctx.id, h) });
      const proof = runProofSeal(ctx);
      if (halted(ctx)) {
        closeJob(ctx, "stopped", "Studio job stopped.");
        return;
      }
      if (noMore(ctx) && ctx.park) {
        closeJob(ctx, "parked", `Studio job paused before the Queen's review: ${oneLine(ctx.park, 300)}. Click Resume when it can go on.`);
        return;
      }
      const rv = await queenReview(ctx, seal);
      if (rv.halted) {
        closeJob(ctx, "stopped", "Studio job stopped.");
        return;
      }
      if (!rv.ok) ctx.notes.push(`Queen review unavailable: ${rv.error}`);
      const next = rv.entries && round < QUEEN_REWORK_ROUNDS && store.getProtocol() === "full_tilt" && !noMore(ctx) ? resolveEntries(ctx.projectId, rv.entries).entries : [];
      if (next.length) {
        entries = addLeadTasks(ctx, next);
        fitLimits(ctx);
        continue;
      }
      if (!Object.values(ctx.reports).some((r) => r.status === "done") && !(await changedInJob(ctx)).files.length) {
        closeJob(ctx, "failed", `Studio job failed: ${oneLine(Object.values(ctx.reports)[0]?.summary || "no department finished its work", 300)}. No files were changed.`);
        return;
      }
      const how = ctx.isolated ? "Merge it into your branch or keep it on its own branch." : "Keep the changes, or put single files back from the snapshot.";
      closeJob(ctx, "ready", `Studio job finished. 🍯 Wax Seal: ${seal.status}${seal.summary ? ` (${seal.summary})` : ""}. ${proof ? `Production proof: ${proof.status.replace(/_/g, " ")} (${proof.summary}). ` : ""}${rv.ok ? "" : "The Queen review did not run. "}${how}`);
      return;
    }
  }

  const needJob = (jobId) => needRows().getJob(jobId) || (() => { throw httpError(404, "unknown Studio job"); })();

  async function stopJob(jobId, mode = "now") {
    const job = needJob(jobId);
    if (!["now", "after_cycle"].includes(mode)) throw httpError(400, "mode must be now or after_cycle");
    if (live.has(jobId)) {
      const r = await registry.stopJob(jobId, mode);
      if (!r.ok) throw httpError(500, r.error || "the job could not be stopped");
    } else if (PAUSED_JOB.includes(job.status)) {
      endPaused(job, "Stopped by you.");
    }
    return jobView(needJob(jobId));
  }
  /** A job that is over has no waiting or working tasks. */
  const cancelOpenTasks = (jobId) => {
    for (const t of rows()?.listTasks(jobId) || [])
      if (OPEN_TASK.includes(t.status)) rows().updateTask(t.id, { status: "cancelled" });
  };
  const releaseBranch = (job) => { if (job.spent?.integration) worktrees?.release?.(job.spent.integration.ownerId); };

  /** End a job that is paused, so no running context cleans up after it. */
  function endPaused(job, reason) {
    rows().updateJob(job.id, { status: "stopped", reason });
    cancelOpenTasks(job.id);
    releaseBranch(job);
    changed(job.projectId);
    settlePlanRun(job.id);
  }

  /** Only ever called from the user's click on Resume. */
  function resumeJob(jobId, { userInitiated = false } = {}) {
    if (userInitiated !== true) throw httpError(403, "only the user can resume a Studio job");
    const job = needJob(jobId);
    const pictures = job.status === "ready" ? rows().listTasks(jobId).filter((t) => t.status === "blocked_asset") : []; // v2.9.0: a finished job whose pictures still wait may go on with just those
    if ((!PAUSED_JOB.includes(job.status) && !pictures.length) || live.has(jobId))
      throw httpError(409, "This job is not paused.");
    const project = needProject(job.projectId);
    if (!studioOn(project)) throw httpError(409, "Switch Hive Studio on first.");
    if (!["normal", "full_tilt"].includes(store.getProtocol()) || orch().updateHold)
      throw httpError(409, orch().updateHold ? "An update is waiting. Resume after the restart." : "Switch to Normal or Full Tilt first.");
    const mode = job.spent?.gate || null;
    const pass = gate().admit({ projectId: job.projectId, kind: "studio_resume", items: mode?.mode === "read_only" ? [{ readOnly: true }] : null, paths: rows().listTasks(jobId).filter((t) => t.tier === 2).flatMap((t) => rows().getDepartment(t.deptId)?.owns || [""]), proof: mode?.pillarId ? { pillarId: mode.pillarId } : null });
    if (!pass.ok) throw httpError(409, `${pass.reason} This job stays as it is.`, { code: pass.code }); // MTH-04
    if ((job.workspace === "in_place_checkpointed") !== isInPlace(project))
      throw httpError(409, "The project's workspace mode changed since this job was paused. Switch it back or stop the job.");
    if (job.workspace !== "in_place_checkpointed" && !orch().worktreesAllowed(project)) throw httpError(409, "Git worktrees are switched off, and this job only works in its own isolated copy. Switch them back on in Settings › Safety, or stop the job.");
    const minutes = studioMinuteLimit(deptCount(jobId), job.limits?.maxMinutes); // a job from before v2.7.2 gets the scaled limit
    if (registry.get(jobId)) registry.unregister(jobId);
    registry.restore([{ id: jobId, kind: "studio", label: "Studio", startedAt: now() - (job.spent?.activeMs || 0), maxMinutes: minutes, status: "parked" }]);
    const r = registry.resumeJob(jobId, { userInitiated: true, source: "user" });
    if (!r.ok && pictures.length) {
      registry.unregister(jobId);
      throw httpError(409, "This job already used its whole time limit. Its finished work is safe: merge or keep it, and ask for the missing pictures in a new job.");
    }
    if (!r.ok) {
      endPaused(job, "Stopped: the time limit was reached.");
      throw httpError(409, "This job already used its whole time limit, so it was stopped.");
    }
    rows().requeuePausedTasks(jobId);
    for (const t of pictures) {
      rows().updateTask(t.id, { status: "queued" });
      if (t.parentId) rows().updateTask(t.parentId, { status: "queued" });
    }
    if (job.spent?.quotaParked)
      orch().clearQuotaCooldowns?.(); // every seat was out: the user's click means "try them again"
    rows().updateJob(jobId, { status: "working", reason: null, ...(pictures.length ? { spent: { ...job.spent, blockedAssets: {} } } : {}) });
    const ctx = newContext(rows().getJob(jobId), { project, directive: rows().getDirective(job.directiveId) });
    live.set(jobId, ctx);
    launch(ctx, () => rows().listTasks(jobId).filter((t) => t.tier === 2 && OPEN_TASK.includes(t.status)).map((t) => {
      const b = readBrief(t);
      ensureThread(project, t.deptId);
      return { deptId: t.deptId, brief: b.task, needs: b.needs || [], leadTask: t };
    }));
    return jobView(rows().getJob(jobId));
  }

  /** The user pressed Run Wax Seal on a finished job. */
  async function sealJob(jobId) {
    const job = needJob(jobId);
    if (live.has(jobId)) throw httpError(409, "The job is still running. It is sealed at the end.");
    if (CLOSED_JOB.includes(job.status) || PAUSED_JOB.includes(job.status))
      throw httpError(409, `This job is ${job.status.replace(/_/g, " ")}.`);
    const project = needProject(job.projectId);
    if (sealing.has(jobId)) throw httpError(409, "The Wax Seal is already checking this job.");
    const ac = new AbortController();
    sealing.set(jobId, ac);
    const ctx = newContext(job, { project, directive: null });
    try {
      const seal = await runWaxSeal(ctx, { signal: ac.signal });
      if (!ac.signal.aborted) await captureProof(ctx, { signal: ac.signal });
      runProofSeal(ctx);
      return seal;
    } finally {
      sealing.delete(jobId);
    }
  }
  const sealing = new Map();
  /** Before a method is given up: nothing may be working, and what the open job made is committed on its own branch, so nothing is lost. */
  async function checkpointWork(projectId) {
    needProject(projectId);
    const job = rows() ? currentJob(projectId) : null;
    if ([...live.values()].some((c) => c.projectId === projectId) || (job && sealing.has(job.id)))
      throw httpError(409, "A Studio job of this project is still running. Stop it first.", { code: "job_running", ...(job ? { jobId: job.id } : {}) });
    const it = job?.spent?.integration;
    if (!it || CLOSED_JOB.includes(job.status) || !fs.existsSync(it.path))
      return { jobId: job?.id || null, branch: null, commit: null };
    await worktrees.commitSnapshot(needProject(projectId).path, it.ownerId, "Studio: saved before the method was changed");
    return { jobId: job.id, branch: it.branch, commit: await integrationHead(job.id) };
  }

  /** Write the ticks into the planned.md of one folder. Returns false when that folder has none. */
  function writeTicks(dir, ticks) {
    const file = path.join(dir, "planned.md");
    if (!fs.existsSync(file)) return false;
    const bak = `${file}.bak`;
    const hadBak = fs.existsSync(bak);
    applyPlannedOps(file, { queenSignedOff: true, ops: ticks.flatMap((t) => t.items || []) });
    if (!hadBak) fs.rmSync(bak, { force: true });
    return true;
  }

  /** The user's Merge or Keep. planned.md ticks travel with the work: in the merge itself, or when it is kept. */
  async function acceptJob(jobId, action, { confirmUnverified = false, confirmQualityUnproven = false } = {}) {
    if (!["merge", "keep"].includes(action)) throw httpError(400, "action must be merge or keep");
    return lockFor(`accept:${jobId}`)(async () => {
      const job = needJob(jobId);
      if (live.has(jobId) || !["ready", "stopped", "failed"].includes(job.status))
        throw httpError(409, live.has(jobId) ? "The job is still running." : `This job is already ${job.status.replace(/_/g, " ")}.`);
      const project = needProject(job.projectId);
      const it = job.spent?.integration || null;
      const merge = action === "merge" && Boolean(it);
      const seal = job.spent?.waxSeal?.status;
      if (merge && seal === "unverified" && confirmUnverified !== true)
        throw httpError(409, "The 🍯 Wax Seal is unverified: no project check ran, so nothing proves this work builds. Confirm the merge, or keep the branch.", { code: "seal_unverified" });
      if (merge && seal !== "passed" && seal !== "unverified")
        throw httpError(409, "The 🍯 Wax Seal has not passed, so this job cannot be merged. Run the Wax Seal again, or keep the branch.");
      // v2.9.0 (MTH-08): taking over working code is one decision, calling it proven another. The gate is never changed here.
      const gateOpen = gate().isOpen(job.projectId);
      const qualityUnproven = !gateOpen || ["missing_asset", "failed"].includes(job.spent?.proofSeal?.status);
      if (merge && qualityUnproven && confirmQualityUnproven !== true) throw httpError(409, "The production gate is closed: the hard parts of this work are not proven yet. You can still merge the code that works; the gate stays closed. Confirm that, or keep the branch.", { code: "quality_unproven" });
      // While the gate is closed, a merge brings the code over but ticks nothing: unproven work must not look finished (MTH-08).
      const pending = rows().listPlanTicks(jobId).filter((t) => t.status === "pending");
      if (!gateOpen) for (const t of pending) rows().savePlanTick({ ...t, status: "refused" });
      const ticks = gateOpen ? pending : [];
      const mark = (status) => { for (const t of ticks) rows().savePlanTick({ ...t, status }); };
      const onBranch = it && fs.existsSync(it.path) && (await git(["ls-files", "--error-unmatch", "--", "planned.md"], { cwd: it.cwd })).ok;
      if (ticks.length && onBranch && writeTicks(it.cwd, ticks)) {
        noteHead(jobId, (await worktrees.commitSnapshot(project.path, it.ownerId, "Studio: update planned.md")).head);
        mark("on_branch");
      }
      let merged = null;
      if (merge) merged = await worktrees.merge(project.path, it.ownerId, { message: `Studio job ${jobId}`, ownFiles: gate().ownFiles(job.projectId, project.path) });
      if (ticks.length && !onBranch) {
        orch().applyOps(project, { queenSignedOff: true, ops: ticks.flatMap((t) => t.items || []) }, job.threadId);
        mark("applied");
      }
      if (merge) {
        for (const t of rows().listPlanTicks(jobId))
          if (t.status === "on_branch") rows().savePlanTick({ ...t, status: "applied" });
      }
      rows().updateJob(jobId, { status: merge ? "merged" : "kept", reason: null });
      if (it) {
        worktrees.release?.(it.ownerId);
        if (merge) {
          try { await worktrees.removeSafe(project.path, it.ownerId); } catch { /* the merged branch stays listed */ }
        }
      }
      say(job.threadId, merge ? `Studio job merged into ${merged?.into || "your branch"}.` : it ? `Studio job kept on branch ${it.branch}. It is not in your checkout yet.` : "Studio changes accepted.", { studioJobId: jobId });
      changed(job.projectId);
      if (it && !merge) orch().stopPlanRunFor?.(job.threadId, "the Studio work was kept on its own branch");
      else orch().planTurnExit?.(job.threadId, { result: { ok: true } });
      return { job: jobView(rows().getJob(jobId)), merged, ...(qualityUnproven ? { qualityUnproven: true } : {}) };
    });
  }

  // ==== Setup — presets, departments and their memory ====
  const deptView = (d) => {
    const { modelPin, archived, ...rest } = d;
    return { ...rest, leadSlot: modelPin, archived, effectiveSpecialty: effectiveSpecialty(d) };
  };
  const needDept = (id) => needRows().getDepartment(id) || (() => { throw httpError(404, "unknown department"); })();
  const FIELDS = ["name", "icon", "scope", "owns", "specialty", "memoryMode", "climbMode", "pinned", "sort", "archived"];
  function deptPatch(input) {
    const out = {};
    for (const k of FIELDS) if (input[k] !== undefined) out[k] = input[k];
    if (input.leadSlot !== undefined) out.modelPin = input.leadSlot;
    if (out.specialty !== undefined) {
      try { out.specialty = normalizeSpecialty(out.specialty); } catch (e) { throw httpError(400, e.message); }
    }
    return out;
  }

  async function setConfig({ projectId, patch, midJobAction = null }) {
    const project = needProject(projectId);
    if (!isObj(patch)) throw httpError(400, "patch must be an object");
    const next = normalizeProjectStudio(patch, { prev: project.studio, strict: true });
    if (next.enabled) needRows();
    const cur = settingsOf(project);
    const hold = holdFor(projectId);
    const structural = next.enabled !== cur.enabled || next.workspace !== cur.workspace;
    if (structural && hold?.live) {
      if (midJobAction !== "park" && midJobAction !== "finish")
        throw httpError(409, "A Studio job is running. Choose whether it should finish first or be paused.", { code: "job_running", jobId: hold.jobId });
      // Either way the running step ends first, so the change is applied afterwards and the click answers at once.
      const ctx = live.get(hold.jobId);
      if (midJobAction === "park") parkJob(ctx, "Studio settings were changed");
      void ctx.done.finally(() => {
        try { setConfigNow(projectId, patch); } catch { /* the project was removed meanwhile */ }
      });
      return { studio: cur, pending: true };
    }
    return { studio: setConfigNow(projectId, patch) };
  }
  function setConfigNow(projectId, patch) {
    const p = store.updateProject(projectId, { studio: patch });
    changed(projectId);
    return p.studio;
  }

  function createDept(input) {
    const project = needProject(input.projectId);
    const patch = deptPatch(input); // first: an unknown specialty is a 400
    const clean = createCustomDepartment(input);
    const d = must(needRows().createDepartment({ projectId: project.id, ...deptPatch({ ...clean, ...patch, leadSlot: input.leadSlot }) }, { sharedPaths: sharedOf(project) })).department;
    ensureThread(project, d.id);
    changed(project.id);
    return deptView(rows().getDepartment(d.id));
  }
  function updateDept(id, input) {
    const d = needDept(id);
    const { archived, ...patch } = deptPatch(input);
    if (archived === true && openIn(d))
      throw httpError(409, "This department is working right now. Stop the job first.");
    if (Object.keys(patch).length)
      must(rows().updateDepartment(id, patch, { sharedPaths: sharedOf(store.getProject(d.projectId)) }));
    if (archived !== undefined) must(rows().archiveDepartment(id, archived === true));
    changed(d.projectId);
    return deptView(needDept(id));
  }
  const openIn = (d) => [...live.values()].some((c) => c.projectId === d.projectId && ["planning", "working", "reviewing"].includes(c.depts.get(d.id)?.status));

  function applyPreset({ projectId, presetId, selectedKeys = null, repoScan = null, engine = null }) {
    const project = needProject(projectId);
    needRows();
    const found = detectGameEngine(project.path); // v2.9.0: the project's own files win; `engine` helps a brand new, still empty project
    const engineIs = found.engine !== "generic" ? found.engine : normalizeEngine(engine);
    const built = buildDepartmentsFromPreset(presetId, { selectedKeys, repoScan, engine: engineIs, engineRoot: found.root });
    const list = Array.isArray(built) ? built : built.departments;
    const sharedPaths = [...new Set([...sharedOf(project), ...sharedPathsFor(presetId, { engine: engineIs, root: found.root, repoScan })])];
    const have = new Set(rows().listDepartments(projectId, { includeArchived: true }).map((d) => d.name.toLowerCase()));
    const made = [];
    const skipped = [];
    for (const d of list) {
      if (have.has(d.name.toLowerCase())) {
        skipped.push({ name: d.name, reason: "a department with this name already exists" });
        continue;
      }
      const r = rows().createDepartment({ projectId, name: d.name, icon: d.icon, scope: d.scope, owns: d.owns || [], specialty: d.specialty || null }, { sharedPaths });
      if (!r.ok) {
        skipped.push({ name: d.name, reason: String(r.error).replace(/_/g, " ") });
        continue;
      }
      ensureThread(project, r.department.id);
      made.push(deptView(rows().getDepartment(r.department.id)));
    }
    const studio = setConfigNow(projectId, { presetId, sharedPaths });
    return { departments: made, skipped, studio };
  }

  function suggestFromRepo(projectId) {
    const project = needProject(projectId);
    const r = scanRepoForSuggestions(project.path);
    if (!r.ok) throw httpError(400, r.error || "the project folder could not be read");
    const warnings = [r.truncated ? "The project is very large, so only part of it was scanned." : "", r.leftoverCount ? `${r.leftoverCount} source file(s) are not covered by a suggestion.` : ""].filter(Boolean);
    return { suggestions: r.suggestions, coveragePct: r.coveragePct, scaffoldOnly: r.scaffoldOnly, sharedPaths: r.sharedPaths || [], warnings, kind: r.kind, leftovers: r.leftovers };
  }

  function detail(id) {
    const d = needDept(id);
    const job = currentJob(d.projectId);
    const workers = (store.state?.workers || []).filter((w) => w?.deptId === id).slice(-30);
    const leadMessages = (d.threadId ? store.getMessages(d.threadId) : []).slice(-40).map((m) => ({ id: m.id, role: m.role, text: String(m.text || "").slice(0, 8000), at: m.at, lead: m.meta?.lead === true }));
    return { department: deptView(d), memory: rows().listActiveMemory(id), pollenQueue: job ? workerTasks(job.id, id).map(taskView) : [], workers, leadMessages, leadSuggestion: suggestionFor(d) };
  }

  function memoryAction(id, { action, kind = "note", text = "", paths = [], memoryId = null }) {
    const d = needDept(id);
    if (memoryId && ![...rows().listActiveMemory(id), ...rows().listArchivedMemory(id)].some((m) => m.id === memoryId))
      throw httpError(404, "unknown memory entry");
    if (action === "add") must(rows().addMemory({ deptId: id, kind, text, paths: strings(paths, 20), source: "user" }));
    else if (action === "pin") {
      if (!memoryId) throw httpError(400, "memoryId is required");
      must(rows().pinMemory(memoryId, !rows().listActiveMemory(id).find((m) => m.id === memoryId)?.pinned));
    } else if (action === "supersede") {
      if (!memoryId) throw httpError(400, "memoryId is required");
      must(rows().supersedeMemory(memoryId, { kind, text, paths: strings(paths, 20), source: "user" }));
    } else if (action === "clear") { must(rows().clearMemory(id)); }
    else throw httpError(400, "action must be add, pin, supersede or clear");
    changed(d.projectId);
    return rows().listActiveMemory(id);
  }

  function split(id, { newName, newIcon, newScope, moveOwns = [], moveMemoryIds = [] }) {
    const d = needDept(id);
    if (openIn(d)) throw httpError(409, "This department is working right now. Stop the job first.");
    const r = must(rows().splitDepartment(id, { name: newName, icon: newIcon, scope: newScope, paths: strings(moveOwns, 200), memoryIds: strings(moveMemoryIds, 500) }, { sharedPaths: sharedOf(store.getProject(d.projectId)) }));
    ensureThread(store.getProject(d.projectId), r.department.id);
    changed(d.projectId);
    return { parent: deptView(r.parent), child: deptView(rows().getDepartment(r.department.id)) };
  }
  function merge(id, targetDeptId) {
    const d = needDept(id);
    needDept(targetDeptId);
    if (openIn(d)) throw httpError(409, "This department is working right now. Stop the job first.");
    const r = must(rows().mergeDepartments(id, targetDeptId));
    changed(d.projectId);
    return { target: deptView(r.department) };
  }
  function remove(id, { mergeIntoDeptId = null, discardMemory = false } = {}) {
    const d = needDept(id);
    must(rows().deleteDepartment(id, { mergeIntoDeptId, discardMemory: discardMemory === true }));
    changed(d.projectId);
    return {};
  }

  // ---- Snapshots: show and put back single files (HST-07) ----
  const needSnapshot = (id) => { const s = needRows().getSnapshot(id); if (!s) throw httpError(404, "unknown snapshot"); if (!s.undoAvailable) throw httpError(409, "The saved copies of this run are no longer on this PC."); return s; };
  async function snapshotDiff(id) {
    needSnapshot(id);
    const r = await snapshots.compareSnapshot({ snapshotId: id });
    if (!r.ok) throw httpError(409, r.message || r.error || "the files could not be compared");
    return r;
  }
  async function snapshotRestore(id, { selectedPaths = [], expectedHashes = {} } = {}) {
    const s = needSnapshot(id);
    if (!Array.isArray(selectedPaths) || !isObj(expectedHashes))
      throw httpError(400, "selectedPaths and expectedHashes are required");
    if ([...live.values()].some((c) => c.projectId === s.projectId))
      throw httpError(409, "The job is still running. Put files back once it has stopped.");
    return lockFor(`write:${s.projectId}`)(async () => {
      if (!selectedPaths.length)
        return snapshots.restoreSelectedFiles({ snapshotId: id, selectedPaths, expectedHashes });
      const free = orch().claimProjectWrite?.(store.getProject(s.projectId), `restore_${id}`);
      if (free === null) throw httpError(409, "A bee is editing this project right now. Put files back once it has finished.");
      try {
        return await snapshots.restoreSelectedFiles({ snapshotId: id, selectedPaths, expectedHashes });
      } finally {
        free?.();
        changed(s.projectId);
      }
    });
  }

  // ---- Queen prompt hook: the block the orchestrator puts in front of her message ----
  /** Text for the Queen's prompt; "" whenever Studio is off, so her prompt stays byte-identical. */
  /** v2.9.0 (MTH-04): what the Queen may still start while the production gate is closed. "" for an open gate or a legacy project. */
  function gateNote(projectId) {
    let st = null;
    try {
      st = gate().status(projectId);
    } catch {
      return "## Production gate: it could not be read, so no automatic work starts. Tell the user.";
    }
    if (!st || st.open) return "";
    const why = gate().admit({ projectId, kind: "studio_job" });
    return [
      `## Production gate: CLOSED. ${why.ok ? "" : why.reason}`,
      ...st.pillars.filter((p) => !p.open).slice(0, 12).map((p) => `- ${p.id} | ${oneLine(p.title, 80)} | ${p.verdict || "UNVERIFIED"}${p.message ? ` | ${oneLine(p.message, 160)}` : ""} | proof starts used ${p.proof.launches} of ${p.proof.maxLaunches}${p.proof.raisedByUser ? " (raised by you)" : ""}${p.rejectedMethods.length ? ` | failed methods: ${p.rejectedMethods.join(", ")}` : ""}`),
      !why.ok && why.code !== "gate_locked" ? 'The server only starts research now (add "readOnly": true to every department entry). Everything else, proof work too, is refused, whatever it is called.' : 'The server only starts two kinds of department work now: research (add "readOnly": true to every department entry) or the proof of ONE part (add "proof": "<part id>" to every department entry). Everything else is refused, whatever it is called.',
    ].join("\n");
  }
  function queenBlock(project, { full = true } = {}) {
    if (!studioOn(project) || !rows()) return "";
    const depts = rows().listDepartments(project.id);
    if (!depts.length) return "";
    const note = gateNote(project.id);
    return `${full ? studioQueenBlock(depts, sharedOf(project)) : studioRoutingIndex(depts, sharedOf(project))}${note ? `\n\n${note}` : ""}`;
  }

  return {
    enabled: studioOn, isInPlace, summary, changed, flush, onJobChange, start, stopJob, resumeJob, sealJob, acceptJob, holdFor, enqueueTask, takeSnapshot, queenBlock,
    queenBlockHash: (project) => sha256(queenBlock(project)).slice(0, 16), parseQueenDispatch,
    /** The studio job a chat Stop on this thread must stop too. */
    liveJobOf: (threadId) => [...live.values()].find((c) => c.threadId === threadId)?.id || null,
    whenDone: (jobId) => live.get(jobId)?.done || Promise.resolve(),
    jobs: (projectId) => needRows().listJobs(projectId).slice(0, 50).map(jobView), job: (id) => jobView(needJob(id)),
    auditTarget, jobEvidence, integrationHead, checkpointWork,
    linkCouncil: (jobId, runId) => {
      rows()?.updateJob(jobId, { council: { runId } });
      const j = rows()?.getJob(jobId);
      if (j) changed(j.projectId);
    },
    setConfig, applyPreset, suggestFromRepo, presets: () => ({ presets: STUDIO_PRESETS, addons: STUDIO_ADDONS, icons: STUDIO_ICON_PALETTE, specialties: specialtyChoices() }), settings: (projectId) => settingsOf(needProject(projectId)),
    departments: (projectId, o) => {
      needProject(projectId);
      return needRows().listDepartments(projectId, o).map(deptView);
    }, createDept, updateDept, detail, memoryAction, split, merge, remove,
    reorder: (projectId, ids) => {
      needProject(projectId);
      must(needRows().reorderDepartments(projectId, strings(ids, 1000)));
      changed(projectId);
    },
    snapshotDiff, snapshotRestore, ownership, needDept, climbAllowed,
    /** Boot: the kept branches of unfinished jobs must survive the automatic clean-up of empty worktrees. */
    boot() {
      for (const p of store.state?.projects || []) for (const j of rows()?.listJobs(p.id) || []) {
        if (HOLDING_JOB.includes(j.status) && j.spent?.integration) worktrees?.hold?.(j.spent.integration.ownerId);
        if (j.spent?.waxSeal?.status === "running")
          rows().updateJob(j.id, { spent: { ...j.spent, waxSeal: { status: "idle", summary: "Hivemind was closed before all checks ran.", checkedAt: null } } });
      }
    },
    /** End Now, an update or a shutdown also ends the checks the user started by hand. */
    stopSeals() { for (const ac of sealing.values()) ac.abort(); },
    close() {
      clearTimeout(dirtyTimer);
      dirtyTimer = null;
    },
  };
}

/** May this department (or, without one, this project) use Honey Climb? */
export function climbAllowed(project, dept = null) {
  if (!studioOn(project)) return false;
  if (dept?.climbMode === "on") return true;
  return dept?.climbMode !== "off" && project.studio.honeyClimbEnabled === true;
}

// ==== Honey Climb and Ever-Buzz — shared seats and hold reasons (HIL-01, PST-01) ====

/** CycleError codes -> HTTP status. Everything the user can fix is a 409 with the engine's own words. */
const cycleStatus = (e) => (e?.status ? e : httpError(/NOT_FOUND/.test(e?.code || "") ? 404 : e?.code ? 409 : 400, e?.message || String(e), { code: e?.code }));
const FINAL_RUN = ["done", "failed", "stopped", "cancelled"];
/** <dataDir>/honey-climb-captures/<runId>/first-render.png */
export const CAPTURE_DIR = "honey-climb-captures";
const CAPTURE_FILE = "first-render.png";
const CAPTURE_KEEP_MS = 14 * 86_400_000;
const MAX_CAPTURE_BYTES = 64 * 1024 * 1024;
const RUN_DIR_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/** Why the app refuses to start another seat of a climb or marathon right now, or null (PST-01: that is a pause, not a failure). */
/** v2.9.0 (MTH-04): a climb and a marathon scale work by themselves, so a closed production gate stops them too. */
const gateRefusal = (store, projectId, kind, paths) => {
  const a = productionGateOf(store).admit({ projectId, kind, paths: paths?.length ? paths : [""] });
  return a.ok ? null : a;
};
const needOpenGate = (store, projectId, kind, paths) => {
  const no = gateRefusal(store, projectId, kind, paths);
  if (no) throw httpError(409, no.reason, { code: no.code });
};
const holdReason = (store, orch, gated = null) => (store.getProtocol() === "wind_down" ? "wind_down" : orch().updateHold ? "update_hold" : gated && gateRefusal(store, ...gated) ? "production_gate" : null);
/** A seat that was refused before it started never counts as an attempt or a cycle. */
const orHeld = (r) => {
  if (r?.held) throw heldError(/wind_down/.test(r.error || "") ? "wind_down" : "update_hold", r.error);
  return r;
};

/** Why a paused climb or marathon cannot go on yet (cycle_engine.mjs quota reasons). */
const QUOTA_TEXT = Object.freeze({
  five_hour_ceiling: "The 5-hour quota is at this run's ceiling. Try again after it resets.",
  telemetry_unavailable: "There is no fresh quota reading, so nothing is started. Try again in a moment.",
  five_hour_delta_cap: "This run has already used its whole 5-hour quota share. Stop it and start a new one.",
  weekly_delta_cap: "This run has already used its whole weekly quota share. Stop it and start a new one.",
});

/** Seats a climb or marathon may use: worker, plus a critic from another maker. */
/** Reviewers for a proof, one per maker, best first, and how many makers could review at all. The same kind of seat as a climb's critic. */
export function proofSeats(state) {
  const able = Object.fromEntries(Object.entries(state?.providers || {}).filter(([, p]) => !p.queenOnly && p.available !== false && p.enabled !== false && (p.capabilities || []).includes("review") && !isToollessQueenRunner(p)).map(([id, p]) => [id, { ...p, agyPlanMode: false }]));
  const makers = new Set(Object.keys(able).map(providerFamily));
  const seats = [];
  for (const left = { ...able }; Object.keys(left).length;) {
    const c = pickLead({ ...state, providers: left }, { explain: false });
    if (!c.ok) break;
    seats.push({ id: c.provider.id, provider: c.provider });
    for (const id of Object.keys(left)) if (providerFamily(id) === providerFamily(c.provider.id)) delete left[id];
  }
  return { seats, makers: makers.size };
}

function pickSeats(state, { critic = false } = {}) {
  const w = pickForTask("code", state);
  if (!w.ok) throw httpError(409, `No worker seat is free: ${w.reason}`);
  if (!critic) return { worker: w.provider, critic: null };
  // A climb's picture critic keeps its own rule: another maker's native seat, never Fable and never headless agy (plan mode
  // only reads inside the project folder, and the pictures live outside it).
  const rest = { ...state, providers: Object.fromEntries(Object.entries(state.providers).filter(([id, p]) => !p.queenOnly && providerFamily(id) !== providerFamily(w.provider.id)).map(([id, p]) => [id, { ...p, agyPlanMode: false }])) };
  const c = pickLead(rest, { explain: false });
  if (!c.ok) throw httpError(409, "A picture climb needs a second maker's model as the critic, and none is free.");
  return { worker: w.provider, critic: c.provider };
}

/** What the climb engine is told about a bee's run. After a hang the advice is only useful whole, so it is never clipped. */
export function climbWorkerResult(r) {
  const summary = oneLine(r.text || r.error, 500);
  return r.ok ? { ok: true, summary } : { ok: false, summary, error: r.timedOut ? hungRunFeedback(r) : oneLine(r.error || "the worker failed", 500) };
}

// ==== Honey Climb — measure, keep only a strict gain, wait for the user's Arm click ====
/**
 * 🍯 Honey Climb service. A proposal is only a card: the climb starts from the user's own Arm click (HIL-01), always in
 * a worktree of its own.
 */
export function createHoneyClimbService({ store, orchestrator, registry, worktrees, studio, emit = () => {}, getUsage, dataDir, now = Date.now, runClimb = runHoneyClimb }) {
  const armory = createClimbArmory({ now });
  const orch = () => orchestrator();
  const rows = () => store.studioStore;
  const need = (id) => rows()?.getHillRun(id) || (() => { throw httpError(404, "unknown climb"); })();
  const isMine = (r) => r && r.kind !== "ever_buzz";
  const running = new Map(); // runId -> promise
  const clocks = new Map(); // runId -> { base, since }: the time this climb really ran, kept across a pause
  const resuming = new Set();

  // The first render must be on screen before the user can judge it, and the engine puts the folder back right after it
  // was made. So it is copied away while it still exists: one PNG per climb, under a name only the server ever chooses.
  const captureBase = () => path.join(dataDir, CAPTURE_DIR);
  function saveCapture(runId, e) {
    const png = Buffer.isBuffer(e.picture) ? e.picture : Array.isArray(e.frames) ? e.frames.find(Buffer.isBuffer) : null;
    if (!png || !RUN_DIR_RE.test(runId)) return;
    const dir = path.join(captureBase(), runId);
    const tmp = path.join(dir, `${CAPTURE_FILE}.tmp`);
    try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(tmp, png); fs.renameSync(tmp, path.join(dir, CAPTURE_FILE)); patchSpent(runId, { capture: { attempt: e.attempt || null, at: now() } }); }
    catch { patchSpent(runId, { capture: null }); } // no preview: the card says so and "Looks right" stays off
  }
  /** Path of the saved picture, or null. Built only from the stored run id; a link or a missing file counts as none. */
  function captureFile(run) {
    if (!run?.spent?.capture || !RUN_DIR_RE.test(run.id)) return null;
    const file = path.join(captureBase(), run.id, CAPTURE_FILE);
    try {
      const st = fs.lstatSync(file);
      if (!st.isFile() || st.size > MAX_CAPTURE_BYTES) return null;
      return fs.realpathSync.native(file) === path.join(fs.realpathSync.native(captureBase()), run.id, CAPTURE_FILE) ? file : null;
    } catch { return null; }
  }
  function capture(runId) {
    const run = need(runId);
    const f = isMine(run) ? captureFile(run) : null;
    return f ? fs.readFileSync(f) : null;
  }
  /** Pictures of climbs that ended two weeks ago. An open, paused or unknown climb keeps its picture. */
  function pruneCaptures() {
    let names = [];
    try { names = fs.readdirSync(captureBase()); } catch { return; }
    for (const id of names) {
      const run = RUN_DIR_RE.test(id) ? rows()?.getHillRun(id) : null;
      if (!run || !FINAL_RUN.includes(run.status) || !(now() - run.updatedAt > CAPTURE_KEEP_MS)) continue;
      try {
        const dir = path.join(captureBase(), id);
        if (fs.lstatSync(dir).isDirectory()) fs.rmSync(dir, { recursive: true, force: true });
      } catch { /* next start */ }
    }
  }

  function view(run) {
    if (!run) return null;
    const s = run.spent || {};
    const st = s.state || {};
    const spec = run.spec || {};
    const v = spec.verifier || {};
    const waiting = registry.get(run.id)?.status === "waiting";
    return {
      runId: run.id, kind: spec.kind || run.kind, status: waiting ? "waiting" : run.status, reason: run.reason || null, deptId: run.deptId || null, threadId: run.threadId || null, goal: spec.title || spec.goal || "",
      attempt: st.attempt || 0, maxAttempts: spec.limits?.attempts ?? null, plateau: st.stale || 0, maxPlateau: spec.limits?.plateau ?? null, baseline: run.baseline ?? null, best: run.best ?? null,
      unit: v.unit || "", direction: v.direction || null, target: v.target ?? null, guardsOk: s.guardsOk ?? null, history: (st.history || []).slice(-8), awaitingArm: run.status === "awaiting_arm", pendingGate: waiting,
      stopAfterCycle: Boolean(registry.get(run.id)?.stopAfterCycle), setAside: s.setAside || null, launchesUsed: st.budget?.used || 0, launchesMax: spec.limits?.maxLaunches ?? null,
      previewUrl: waiting && captureFile(run) ? `/api/v2/honey-climb/${encodeURIComponent(run.id)}/capture?v=${s.capture.at}` : null,
      branch: s.worktree?.branch || null, proposal: run.status === "awaiting_arm" ? { spec, revisionHash: s.revisionHash } : null,
    };
  }
  function push(id) { const r = rows()?.getHillRun(id); if (!r) return; emit("honey_climb_update", { projectId: r.projectId, run: view(r) }); studio.changed(r.projectId); }
  const patchSpent = (id, spent, rest = {}) => rows().updateHillRun(id, { ...rest, spent: { ...(need(id).spent || {}), ...spent } });

  async function propose({ projectId, threadId = null, deptId = null, jobId = null, spec }) {
    const project = store.getProject(projectId);
    if (!project) throw httpError(404, "unknown project");
    const dept = deptId ? studio.needDept(deptId) : null;
    if (!climbAllowed(project, dept)) throw httpError(409, "Honey Climb is switched off for this department.");
    if (!orch().worktreesAllowed(project))
      throw httpError(409, "Honey Climb needs isolated worktrees, because a rejected attempt puts the whole folder back.");
    if (dept) {
      const bad = effectiveAuditChanges((Array.isArray(spec?.owns) ? spec.owns : []).map((p) => ({ path: String(p).replace(/\/\*\*$/, "") })), dept.id, studio.ownership(project)).violations;
      if (bad.length)
        throw httpError(400, `The climb names files ${dept.name} does not own: ${bad.slice(0, 5).map((v) => v.path).join(", ")}`);
    }
    const id = newId("hill");
    const owner = `climb_${id}`;
    const wt = await worktrees.create(project.path, owner);
    if (!wt) throw httpError(409, "The climb's worktree could not be created.");
    const drop = () => worktrees.removeSafe(project.path, owner).catch(() => {});
    const p = armory.propose(spec, { workspaceRevision: await createGitWorkspace({ root: wt.path, isolated: true }).checkpoint(), proposedBy: deptId || "queen", cwd: wt.cwd });
    if (!p.ok) {
      await drop();
      throw httpError(400, `The climb proposal is not valid: ${p.errors.slice(0, 4).join("; ")}`, { errors: p.errors });
    }
    worktrees.hold?.(owner);
    rows().createHillRun({ id, projectId, threadId, deptId, jobId, kind: "honey_climb", spec: p.spec, status: "awaiting_arm", spent: { proposalId: p.proposalId, revisionHash: p.revisionHash, worktree: { ownerId: owner, path: wt.path, cwd: wt.cwd, branch: wt.branch } } });
    push(id);
    return view(need(id));
  }

  /** HIL-01: the user's own click, on exactly this spec and workspace. A changed spec comes back for a new confirmation. */
  async function arm({ runId, spec = null, revisionHash, handsOffConsent, namedFiles }) {
    const run = need(runId);
    if (!isMine(run) || run.status !== "awaiting_arm") throw httpError(409, "This climb is not waiting to be armed.");
    needOpenGate(store, run.projectId, "honey_climb", (spec || run.spec).owns);
    if (!["normal", "full_tilt"].includes(store.getProtocol()) || orch().updateHold)
      throw httpError(409, "Switch to Normal or Full Tilt first.");
    const wt = run.spent.worktree;
    const workspace = createGitWorkspace({ root: wt.path, isolated: true });
    const wanted = spec || run.spec;
    let proposalId = run.spent.proposalId;
    const edited = spec && JSON.stringify(spec) !== JSON.stringify(run.spec);
    if (edited || !armory.get(proposalId)) { // edited by the user, or forgotten by a restart: same content = same hash
      const p = armory.propose(wanted, { workspaceRevision: await workspace.checkpoint(), proposedBy: "user", cwd: wt.cwd });
      if (!p.ok) throw httpError(400, `The climb is not valid: ${p.errors.slice(0, 4).join("; ")}`);
      proposalId = p.proposalId;
      patchSpent(runId, { proposalId, revisionHash: p.revisionHash }, { spec: p.spec });
      push(runId);
      if (p.revisionHash !== revisionHash) throw httpError(409, "The climb or its files changed. Check the card and arm it again.", { code: "ERR_REVISION_MISMATCH" });
    }
    const seats = await seatsFor(need(runId)); // from here to the start nothing awaits, so a double click starts one climb
    if (need(runId).status !== "awaiting_arm" || running.has(runId))
      throw httpError(409, "This climb is not waiting to be armed.");
    let armed;
    try { armed = armory.arm({ proposalId, userConfirmed: true, source: "user", revisionHash, handsOffConsent: handsOffConsent === true, namedFiles }); } catch (e) { throw cycleStatus(e); }
    const busy = registry.busyJob();
    if (busy) throw httpError(409, `Another autonomous job is already running (${busy.label || busy.id}).`);
    patchSpent(runId, { state: null, activeMs: 0, capture: null });
    begin(need(runId), seats, { armToken: armed.armToken });
    return view(need(runId));
  }

  const seatsFor = async (run) => pickSeats(await orch().routerState(), { critic: ["picture", "constrained_perf_visual", "video"].includes(run.spec.kind) });

  /** Nothing awaits in here before the engine owns the run: the caller checked everything and nobody can slip in between. */
  function begin(run, seats, { armToken = null, resume = null } = {}) {
    const project = store.getProject(run.projectId);
    const wt = run.spent.worktree;
    const { spec } = run;
    const usage = (seat, r) => store.recordDetachedUsage({ projectId: run.projectId, workerId: r.workerId, provider: seat.id, model: seat.model, taskType: "climb", durationMs: r.durationMs, usage: r.usage });
    const worker = async ({ attempt, feedback, trackRun }) => { // the engine itself has already counted this launch
      const r = await orch().runJobSeat({
        provider: seats.worker, readOnly: false, cwd: wt.cwd, projectId: run.projectId, threadId: run.threadId, role: "climb", task: `🍯 ${oneLine(spec.title || spec.goal, 120)}`, record: { name: "Climb bee", deptId: run.deptId, climbRunId: run.id, attempt },
        prompt: [`Improve one measured result. Goal: ${spec.goal}`, `Edit only: ${spec.owns.join(", ")}. Never touch the check, the reference or anything else. Do not use git and do not start other agents.`, spec.verifier ? `Hivemind measures it with: ${[spec.verifier.cmd, ...(spec.verifier.args || [])].join(" ")} (${spec.verifier.direction || "higher"} is better${spec.verifier.target != null ? `, target ${spec.verifier.target}` : ""}).` : "", NO_POPUP_RULES, `Attempt ${attempt}. Make one focused change.`, feedback ? `Last attempt: ${JSON.stringify(feedback).slice(0, 3000)}` : ""].filter(Boolean).join("\n"),
        onHandle: (h) => trackRun(jobRun(orch(), h)),
      });
      orHeld(r);
      usage(seats.worker, r);
      return climbWorkerResult(r);
    };
    const critic = seats.critic && (async ({ goal, reference, A, B, trackRun }) => {
      const dir = path.join(dataDir, "climbs", run.id, newId("critic"));
      fs.mkdirSync(dir, { recursive: true });
      try {
        const files = [["reference", reference], ["A", A], ["B", B]].flatMap(([n, v]) => (Array.isArray(v) ? v : [v]).map((buf, i) => {
          const f = path.join(dir, `${n}${Array.isArray(v) ? `_${i + 1}` : ""}.png`);
          fs.writeFileSync(f, buf);
          return path.basename(f);
        }));
        const r = await orch().runJobSeat({ provider: seats.critic, readOnly: true, cwd: dir, projectId: run.projectId, threadId: run.threadId, role: "climb", task: "Compare two renders", record: { name: "Climb critic", deptId: run.deptId, climbRunId: run.id }, onHandle: (h) => trackRun(jobRun(orch(), h)), prompt: `Look at the image files in this folder: ${files.join(", ")}.\nGoal: ${goal}\nWhich of A and B is closer to the reference? Judge only what you see.\nAnswer with JSON only: {"better": "A|B|tie", "assessment": "tunable|asset_gap|dead_end", "notes": "<one sentence>"}` });
        orHeld(r);
        usage(seats.critic, r);
        const at = String(r.text || "").indexOf("{");
        const end = at < 0 ? -1 : jsonEnd(r.text, at);
        return end < 0 ? null : JSON.parse(r.text.slice(at, end));
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });
    if (!resume && registry.get(run.id)) registry.unregister(run.id);
    clocks.set(run.id, { base: resume ? run.spent.activeMs || 0 : 0, since: now() });
    rows().updateHillRun(run.id, { status: "running", reason: null });
    const p = runClimb({
      armory, registry, workspace: createGitWorkspace({ root: wt.path, isolated: true }), cwd: wt.cwd, worker, workerProvider: seats.worker.id, ...(critic ? { critic, criticProvider: seats.critic.id } : {}),
      getUsage, quotaPools: [seats.worker.id, seats.critic?.id].filter(Boolean), jobId: run.id, ...(armToken ? { armToken } : {}), ...(resume ? { resume } : {}),
      launchHold: () => holdReason(store, orch, [run.projectId, "honey_climb", spec.owns]),
      onEvent: (e) => {
        if (e.type === "rendered" && !need(run.id).spent?.state?.firstRenderReviewed) saveCapture(run.id, e);
        if (e.type === "decision") patchSpent(run.id, { guardsOk: e.reason !== "guard_failed" });
        push(run.id);
      },
    }).then(async (r) => {
      persistState(run.id, r.state);
      rows().updateHillRun(run.id, { status: r.status, reason: r.outcome || null });
      if (r.status !== "parked") {
        try {
          await worktrees.commitSnapshot(project.path, wt.ownerId, `Honey Climb: ${oneLine(spec.title || spec.goal, 80)}`);
        } catch { /* the edits stay in the worktree */ }
        worktrees.release?.(wt.ownerId);
        const gone = await worktrees.removeSafe(project.path, wt.ownerId).catch(() => null);
        if (run.threadId) {
          try {
            store.addMessage(run.threadId, { role: "system", text: `🍯 Honey Climb ${r.status}: ${oneLine(r.outcome || "", 200) || "finished"}. ${gone?.removed ? "Nothing was kept." : `The best result is on branch ${wt.branch}; merge it when you like it.`}`, meta: { studio: true, climbRunId: run.id } });
          } catch { /* notice only */ }
        }
      }
    }).catch((e) => {
      const why = oneLine(e?.message || e, 300);
      // refused before the engine took it over: a paused climb stays paused, a freshly armed one waits for a new Arm click
      if (resume && registry.get(run.id)?.status === "parked") {
        rows()?.updateHillRun(run.id, { status: "parked", reason: why });
        return;
      }
      if (!resume && e?.code === "ERR_ENGINE_BUSY" && !registry.get(run.id)) {
        rows()?.updateHillRun(run.id, { status: "awaiting_arm", reason: why });
        return;
      }
      rows()?.updateHillRun(run.id, { status: "failed", reason: why });
      if (registry.get(run.id)) {
        try {
          registry.finish(run.id, "failed", { reason: why });
        } catch { /* a process is still closing: its own stop finishes the job */ }
      }
    }).finally(() => {
      running.delete(run.id);
      clocks.delete(run.id);
      push(run.id);
    });
    running.set(run.id, p);
    push(run.id);
  }

  const activeMs = (id) => {
    const c = clocks.get(id);
    return c ? { activeMs: c.base + Math.max(0, now() - c.since) } : {};
  };
  const persistState = (id, state) => {
    if (state)
      patchSpent(id, { state, ...activeMs(id) }, { baseline: state.baseline ?? null, best: state.bestMedian != null ? { median: state.bestMedian } : state.bestDistance ?? null, bestCommit: state.best ?? null });
  };

  function onJobChange(j) {
    if (j.kind !== "honey_climb" || !rows()?.getHillRun(j.id)) return;
    persistState(j.id, j.state);
    const status = j.status === "waiting" || j.status === "resting" ? "running" : j.status;
    rows().updateHillRun(j.id, { status, reason: j.reason || null });
    push(j.id);
  }

  /** Give the best checkpoint its folder back; whatever an interrupted attempt left behind is set aside, never mixed in. */
  async function backToBest(run) {
    const wt = run.spent.worktree;
    const r = await worktrees.resetToTree({ worktreePath: wt.path, tree: run.spent.state.best, expectedBranch: wt.branch, message: `Honey Climb ${run.id}` });
    if (r.setAside) patchSpent(run.id, { setAside: { commit: r.setAside, at: now() } });
    return r;
  }

  /**
   * The user's own Resume click on a paused climb. The attempts, launches, quota spend and running time it already used go
   * on counting. Every refusal leaves it paused exactly as it was; only a changed spec sends it back to the Arm card.
   */
  async function resumeClimb(runId) {
    // Runs three times on purpose: the reads in between take a moment, and the user may stop or switch something meanwhile.
    const check = () => {
      const run = need(runId);
      const project = store.getProject(run.projectId);
      if (!PAUSED_JOB.includes(run.status)) throw httpError(409, "This climb is not paused.");
      if (running.has(runId)) throw httpError(409, "This climb is still closing. Try again in a moment.");
      if (!project) throw httpError(404, "unknown project");
      needOpenGate(store, run.projectId, "honey_climb", run.spec.owns);
      if (!climbAllowed(project, run.deptId ? rows().getDepartment(run.deptId) : null))
        throw httpError(409, "Honey Climb is switched off. Turn it on in Studio Setup.");
      if (!["normal", "full_tilt"].includes(store.getProtocol()) || orch().updateHold)
        throw httpError(409, orch().updateHold ? "An update is waiting. Resume after the restart." : "Switch to Normal or Full Tilt first.");
      if (!fs.existsSync(run.spent?.worktree?.path || ""))
        throw httpError(409, "The folder this climb worked in is gone, so it cannot go on. Stop it.");
      const busy = registry.busyJob();
      if (busy)
        throw httpError(409, `Another autonomous job is already running (${busy.label || busy.id}). This climb stays paused.`);
      return run;
    };
    if (resuming.has(runId)) throw httpError(409, "This climb is already being resumed.");
    resuming.add(runId);
    try {
      const paused = check();
      const wt = paused.spent.worktree;
      const saved = paused.spent.state;
      const v = validateClimbSpec(paused.spec, { cwd: wt.cwd });
      if (!v.ok)
        throw httpError(409, `This climb's settings are no longer valid (${v.errors.slice(0, 3).join("; ")}). Stop it and propose it again.`);
      if (!saved?.best || v.specSha !== saved.specSha) { // HIL-01: nobody armed exactly this
        if (saved?.best) await backToBest(paused);
        const p = armory.propose(paused.spec, { workspaceRevision: await createGitWorkspace({ root: wt.path, isolated: true }).checkpoint(), proposedBy: "user", cwd: wt.cwd });
        if (!p.ok) throw httpError(409, `This climb cannot be armed again: ${p.errors.slice(0, 3).join("; ")}`);
        const reason = saved?.best ? "Its settings changed while it was paused." : "It was closed before it measured anything.";
        if (registry.get(runId)) registry.unregister(runId);
        patchSpent(runId, { proposalId: p.proposalId, revisionHash: p.revisionHash, state: null, activeMs: 0 }, { spec: p.spec, status: "awaiting_arm", reason });
        push(runId);
        throw httpError(409, `${reason} Check the card and arm it again.`, { code: "ERR_REVISION_MISMATCH" });
      }
      const maxMinutes = paused.spec.limits.maxMinutes;
      if ((paused.spent.activeMs || 0) >= maxMinutes * 60_000)
        throw httpError(409, "This climb already used its whole time limit. Stop it; its best result stays on its branch.");
      const seats = await seatsFor(paused);
      const quota = await createQuotaGate({ getUsage, pools: [seats.worker.id, seats.critic?.id], now, saved: saved.quota }).check();
      if (!quota.allowed)
        throw httpError(409, QUOTA_TEXT[quota.reason] || "There is no quota left for this climb right now.", { code: quota.reason });
      check();
      try {
        await backToBest(paused);
      } catch (e) {
        throw httpError(409, `The climb's best checkpoint could not be put back, so it stays paused: ${oneLine(e?.message || e, 200)}`);
      }
      const run = check(); // the steps above took a moment; from here to the start nothing awaits
      if (registry.get(runId)) registry.unregister(runId);
      registry.restore([{ id: runId, kind: "honey_climb", label: run.spec.title, startedAt: now() - (run.spent.activeMs || 0), maxMinutes, status: "parked", state: run.spent.state }]);
      begin(run, seats, { resume: { jobId: runId, state: run.spent.state, spec: run.spec, userInitiated: true } });
    } finally { resuming.delete(runId); }
    return view(need(runId));
  }

  /** Stop on a paused climb: there is no engine left to do it, so its best result is put on its branch here. */
  async function endPaused(run) {
    if (running.has(run.id) || resuming.has(run.id))
      throw httpError(409, "This climb is busy for a moment. Try again.");
    const wt = run.spent?.worktree;
    const project = store.getProject(run.projectId);
    let gone = null;
    let kept = true;
    if (registry.get(run.id)) registry.unregister(run.id);
    rows().updateHillRun(run.id, { status: "stopped", reason: "Stopped by you." });
    if (wt && project && fs.existsSync(wt.path)) {
      try {
        if (run.spent.state?.best) await backToBest(run);
        await worktrees.commitSnapshot(project.path, wt.ownerId, `Honey Climb: ${oneLine(run.spec.title || run.spec.goal, 80)}`);
      } catch {
        kept = false; /* everything stays in the worktree as it is */
      }
      worktrees.release?.(wt.ownerId);
      gone = await worktrees.removeSafe(project.path, wt.ownerId).catch(() => null); // keeps every branch that holds work
    }
    if (run.threadId) {
      try {
        store.addMessage(run.threadId, { role: "system", text: `🍯 Honey Climb stopped by you. ${!kept ? `Its best result could not be put back; everything is still in its worktree on branch ${wt?.branch}.` : gone?.removed ? "Nothing was kept." : `The best result is on branch ${wt?.branch}; merge it when you like it.`}`, meta: { studio: true, climbRunId: run.id } });
      } catch { /* notice only */ }
    }
    push(run.id);
    return view(need(run.id));
  }

  /**
   * continue = the first render looks right (or resume a paused climb), approve = good enough, stop = end it. mode
   * "after_cycle" lets the running attempt finish first.
   */
  async function decide(runId, action, { mode = "now" } = {}) {
    const run = need(runId);
    if (!isMine(run)) throw httpError(404, "unknown climb");
    if (!["continue", "approve", "stop"].includes(action))
      throw httpError(400, "action must be continue, approve or stop");
    if (!["now", "after_cycle"].includes(mode)) throw httpError(400, "mode must be now or after_cycle");
    if (action === "stop" && PAUSED_JOB.includes(run.status)) return endPaused(run);
    if (run.status === "awaiting_arm") {
      if (action !== "stop") throw httpError(409, "Arm this climb first.");
      if (registry.get(runId)) await registry.stopJob(runId, "now");
      rows().updateHillRun(runId, { status: "cancelled", reason: "Skipped by you." });
      armory.discard(run.spent.proposalId);
      worktrees.release?.(run.spent.worktree.ownerId);
      const project = store.getProject(run.projectId);
      if (project) await worktrees.removeSafe(project.path, run.spent.worktree.ownerId).catch(() => {});
      push(runId);
      return view(need(runId));
    }
    if (PAUSED_JOB.includes(run.status)) {
      if (action !== "continue") throw httpError(409, "This climb is paused.");
      return resumeClimb(runId);
    }
    if (FINAL_RUN.includes(run.status)) throw httpError(409, "This climb has already ended.");
    if (action === "stop") {
      if (registry.get(runId)) {
        const r = await registry.stopJob(runId, mode);
        if (!r.ok) throw httpError(500, r.error || "the climb could not be stopped");
      }
      push(runId);
      return view(need(runId));
    }
    try { registry.decideGate(runId, action, { userInitiated: true }); } catch (e) { throw cycleStatus(e); }
    return view(need(runId));
  }

  const summaryOf = (projectId) => {
    const r = (rows()?.listHillRuns(projectId) || []).find((x) => isMine(x) && !FINAL_RUN.includes(x.status));
    return r ? view(r) : null;
  };
  return { propose, arm, decide, view, capture, summaryOf, onJobChange, get: (id) => view(need(id)), whenDone: (id) => running.get(id) || Promise.resolve(), boot() {
    pruneCaptures();
    for (const p of store.state?.projects || [])
      for (const r of rows()?.listHillRuns(p.id) || [])
        if (isMine(r) && !FINAL_RUN.includes(r.status) && r.spent?.worktree)
          worktrees?.hold?.(r.spent.worktree.ownerId);
  } };
}

// ==== Ever-Buzz — work in cycles until the goal, the deadline or a limit is reached (PST-01) ====
/** 🐝 Ever-Buzz (∞) service: a bounded marathon the user starts. It can propose a climb, never arm one. */
export function createEverBuzzService({ store, orchestrator, registry, worktrees, snapshots, studio, honeyClimb, emit = () => {}, getUsage, now = Date.now, runBuzz = runEverBuzz }) {
  const orch = () => orchestrator();
  const rows = () => store.studioStore;
  const need = (id) => {
    const r = rows()?.getHillRun(id);
    if (!r || r.kind !== "ever_buzz") throw httpError(404, "unknown Ever-Buzz run");
    return r;
  };
  const running = new Map();
  const usageSeen = new Map();

  function view(run) {
    const s = run.spent || {};
    const j = registry.get(run.id);
    const resting = j?.status === "resting";
    return {
      runId: run.id, status: resting ? "resting" : j?.status === "waiting" ? "waiting" : run.status, reason: run.reason || null, deptId: run.deptId || null, threadId: run.threadId || null, goal: run.spec.goal, stopCondition: run.spec.stopCondition,
      startedAt: s.startedAt || null, deadlineAt: run.deadlineAt || null, cycle: s.state?.cycle || 0, maxCycles: run.spec.limits.maxCycles, resting, restReason: resting ? j.reason || null : null,
      fiveHPct: usageSeen.get(run.id) ?? null, fiveHCeiling: s.fiveHCeiling, stopAfterCycle: Boolean(j?.stopAfterCycle), branch: s.worktree?.branch || null,
    };
  }
  function push(id) {
    const r = rows()?.getHillRun(id);
    if (!r) return;
    emit("ever_buzz_update", { projectId: r.projectId, run: view(r) });
    studio.changed(r.projectId);
  }
  const patchSpent = (id, spent, rest = {}) => rows().updateHillRun(id, { ...rest, spent: { ...(need(id).spent || {}), ...spent } });

  async function start({ projectId, threadId = null, deptId = null, goal, stopCondition, maxHours, maxCycles, fiveHCeiling = CYCLE_CEILINGS.AUTONOMOUS_5H_LAUNCH_CEILING, constrainedClimbSpec = null }) {
    const project = store.getProject(projectId);
    if (!project) throw httpError(404, "unknown project");
    if (!studioOn(project) || project.studio.everBuzzEnabled !== true)
      throw httpError(409, "Ever-Buzz is switched off for this project. Turn it on in Studio Setup.");
    if (!["normal", "full_tilt"].includes(store.getProtocol()) || orch().updateHold)
      throw httpError(409, "Switch to Normal or Full Tilt first.");
    if (!Number.isFinite(fiveHCeiling) || fiveHCeiling < 1 || fiveHCeiling > CYCLE_CEILINGS.AUTONOMOUS_5H_LAUNCH_CEILING)
      throw httpError(400, `The 5h ceiling must be between 1 and ${CYCLE_CEILINGS.AUTONOMOUS_5H_LAUNCH_CEILING} %.`);
    const dept = deptId ? studio.needDept(deptId) : null;
    if (dept && dept.projectId !== projectId) throw httpError(400, "That department belongs to another project.");
    needOpenGate(store, projectId, "ever_buzz", dept?.owns);
    const v = validateEverBuzzSpec({ goal, stopCondition, limits: { ...(maxHours != null ? { hours: maxHours } : {}), ...(maxCycles != null ? { maxCycles } : {}) } }, { cwd: project.path });
    if (!v.ok) throw httpError(400, v.errors.slice(0, 4).join("; "), { errors: v.errors });
    const busy = registry.busyJob();
    if (busy) throw httpError(409, `Another autonomous job is already running (${busy.label || busy.id}).`);
    const seats = pickSeats(await orch().routerState());
    const id = newId("buzz");
    let worktree = null;
    if (!isInPlace(project)) {
      const owner = `buzz_${id}`;
      const wt = orch().worktreesAllowed(project) ? await worktrees.create(project.path, owner).catch(() => null) : null;
      if (!wt)
        throw httpError(409, "This project cannot use isolated worktrees. Choose the Checkpointed workspace in Studio Setup.");
      worktrees.hold?.(owner);
      worktree = { ownerId: owner, path: wt.path, cwd: wt.cwd, branch: wt.branch };
    }
    const at = now();
    rows().createHillRun({ id, projectId, threadId, deptId, kind: "ever_buzz", spec: v.spec, status: "running", deadlineAt: at + v.spec.limits.hours * 3600_000, spent: { startedAt: at, fiveHCeiling, worktree } });
    let proposal = null;
    if (constrainedClimbSpec) {
      try {
        proposal = await honeyClimb.propose({ projectId, threadId, deptId, spec: constrainedClimbSpec });
      } catch (e) {
        proposal = { error: e.message };
      }
    }
    begin(need(id), seats);
    return { ...view(need(id)), ...(proposal ? { climbProposal: proposal } : {}) };
  }

  /** Quota reading for one run. At or above the user's own, lower 5h ceiling the engine sees its hard limit. */
  const usageFor = (run) => async (pool) => {
    const u = await getUsage(pool);
    if (u && Number.isFinite(u.fiveHPct)) usageSeen.set(run.id, u.fiveHPct);
    else if (u?.fiveHAbsent) usageSeen.delete(run.id); // the plan has no 5h window (any more): show no old value
    return u && u.fiveHPct >= run.spent.fiveHCeiling ? { ...u, fiveHPct: Math.max(u.fiveHPct, CYCLE_CEILINGS.AUTONOMOUS_5H_LAUNCH_CEILING) } : u;
  };

  /**
   * The user's own Resume click on a paused marathon; no timer, protocol change, bee or restart ever calls this. The
   * original deadline, launch count and quota spend go on, and the stop check runs again before the first new cycle.
   * Any refusal leaves the run paused exactly as it was.
   */
  async function resume(runId, { userInitiated = false } = {}) {
    if (userInitiated !== true) throw httpError(403, "Only you can resume Ever-Buzz.");
    const check = () => {
      const run = need(runId);
      const project = store.getProject(run.projectId);
      if (!PAUSED_JOB.includes(run.status)) throw httpError(409, "This Ever-Buzz run is not paused.");
      if (running.has(runId)) throw httpError(409, "This Ever-Buzz run is still closing. Try again in a moment.");
      if (!project) throw httpError(404, "unknown project");
      if (!studioOn(project) || project.studio.everBuzzEnabled !== true)
        throw httpError(409, "Ever-Buzz is switched off for this project. Turn it on in Studio Setup.");
      if (!["normal", "full_tilt"].includes(store.getProtocol()) || orch().updateHold)
        throw httpError(409, "Switch to Normal or Full Tilt first.");
      needOpenGate(store, run.projectId, "ever_buzz", run.deptId ? rows().getDepartment(run.deptId)?.owns : null);
      if (!run.spent?.state)
        throw httpError(409, "This run was closed before it saved anything. Stop it and start a new one.");
      if (run.spent.worktree ? !fs.existsSync(run.spent.worktree.path) : !isInPlace(project))
        throw httpError(409, "The folder this run worked in is gone or the workspace mode changed. Stop it and start a new one.");
      const busy = registry.busyJob();
      if (busy) throw httpError(409, `Another autonomous job is already running (${busy.label || busy.id}).`);
      return run;
    };
    const paused = check();
    if (now() >= paused.deadlineAt)
      throw httpError(409, "The time limit of this run has passed. Stop it and start a new one.");
    const seats = pickSeats(await orch().routerState());
    const quota = await createQuotaGate({ getUsage: usageFor(paused), pools: [seats.worker.id], now, saved: paused.spent.state.quota }).check();
    if (!quota.allowed)
      throw httpError(409, QUOTA_TEXT[quota.reason] || "There is no quota left for this run right now.", { code: quota.reason });
    // The answers from before the quota check are old by now, so the run is looked up and judged once more.
    const run = check(); // the reads above took a moment; from here to the start nothing awaits
    const { state } = run.spent;
    const { hours } = run.spec.limits;
    if (registry.get(runId)) registry.unregister(runId);
    registry.restore([{ id: runId, kind: "ever_buzz", label: run.spec.title, startedAt: run.deadlineAt - hours * 3600_000, maxMinutes: hours * 60, status: "parked", state }]);
    begin(run, seats, { jobId: runId, state, spec: run.spec, userInitiated: true });
    return view(need(runId));
  }

  function begin(run, seats, resumeFrom = null) {
    const project = store.getProject(run.projectId);
    const wt = run.spent.worktree;
    const cwd = wt?.cwd || project.path;
    const dept = run.deptId ? rows().getDepartment(run.deptId) : null;
    const workspace = wt ? createGitWorkspace({ root: wt.path, isolated: true }) : null;
    const plannedMark = () => {
      try {
        return (fs.readFileSync(path.join(cwd, "planned.md"), "utf8").match(/^\s*[-*+]\s+\[[xX]\]/gm) || []).length;
      } catch {
        return null;
      }
    };
    let lastSnapshot = null;
    let changes = Number(/changes:(\d+)/.exec(resumeFrom?.state.mark || "")?.[1]) || 0;
    const runCycle = async ({ cycle, feedback, charge, trackRun }) => {
      const before = workspace ? await workspace.checkpoint() : null;
      if (!workspace) {
        const snap = await studio.takeSnapshot(project, { owns: dept?.owns, runId: run.id, attempt: cycle });
        if (!snap.ok) return { ok: false, summary: `Not started: ${snap.message}` };
        lastSnapshot = snap.snapshotId;
      }
      const r = await orch().runJobSeat({
        provider: seats.worker, readOnly: false, cwd, projectId: run.projectId, threadId: run.threadId, role: "buzz", writeLock: workspace ? null : project, task: `🐝 ${oneLine(run.spec.goal, 120)}`, record: { name: "Ever-Buzz bee", deptId: run.deptId, everBuzzRunId: run.id },
        prompt: [`You work in cycles toward this goal: ${run.spec.goal}`, `Cycle ${cycle} of ${run.spec.limits.maxCycles}. Do the next useful step, check it, then stop. Do not start other agents and do not use git.`, dept ? `Change files only in: ${dept.owns.join(", ") || "nothing (this department owns no folders)"}` : "", `Hivemind checks by itself whether the goal is reached. Never edit that check: ${JSON.stringify(run.spec.stopCondition).slice(0, 1000)}`, NO_POPUP_RULES, orch().localImageHint?.({ runner: seats.worker.runner }) || "", feedback ? `Last cycle: ${JSON.stringify(feedback).slice(0, 3000)}` : ""].filter(Boolean).join("\n"),
        onHandle: (h) => {
          charge();
          trackRun(jobRun(orch(), h));
        },
      });
      orHeld(r);
      store.recordDetachedUsage({ projectId: run.projectId, workerId: r.workerId, provider: seats.worker.id, model: seats.worker.model, taskType: "ever_buzz", durationMs: r.durationMs, usage: r.usage });
      const files = workspace ? await workspace.changedFiles(before) : ((await snapshots.compareSnapshot({ snapshotId: lastSnapshot })).changedInOwns || []).map((c) => ({ path: c.relPath, afterHash: c.afterHash ?? null }));
      const bad = dept ? effectiveAuditChanges(files, dept.id, studio.ownership(project)).violations : [];
      if (bad.length) {
        if (workspace) await workspace.restore(before);
        else {
          const list = files.filter((f) => bad.some((b) => b.path === f.path));
          await snapshots.restoreSelectedFiles({ snapshotId: lastSnapshot, selectedPaths: list.map((f) => f.path), expectedHashes: Object.fromEntries(list.map((f) => [f.path, f.afterHash])) });
        }
        return { ok: false, summary: `Rejected: this cycle changed files the department does not own (${bad.slice(0, 5).map((b) => b.path).join(", ")}).` };
      }
      if (files.length) changes++;
      return { ok: r.ok, summary: r.timedOut ? hungRunFeedback(r) : oneLine(r.text || r.error, 800) }; // v2.8.3 (WRK-24)
    };
    const p = runBuzz({
      registry, cwd, runCycle, spec: run.spec, jobId: run.id, userInitiated: true, launchesPerCycle: 1, quotaPools: [seats.worker.id],
      measureProgress: async () => plannedMark() ?? (workspace ? workspace.checkpoint() : `changes:${changes}`),
      getUsage: usageFor(run), launchHold: () => holdReason(store, orch, [run.projectId, "ever_buzz", dept?.owns]), ...(resumeFrom ? { resume: resumeFrom } : {}), onEvent: () => push(run.id),
    }).then(async (r) => {
      patchSpent(run.id, { state: r.state }, { status: r.status, reason: r.outcome || null });
      if (r.status !== "parked") await settle(run, r);
    }).catch((e) => {
      rows()?.updateHillRun(run.id, { status: "failed", reason: oneLine(e?.message || e, 300) });
      if (registry.get(run.id)) {
        try {
          registry.finish(run.id, "failed", { reason: oneLine(e?.message || e, 200) });
        } catch { /* a process is still closing */ }
      }
    })
      .finally(() => {
        running.delete(run.id);
        push(run.id);
      });
    running.set(run.id, p);
    push(run.id);
  }

  function onJobChange(j) {
    if (j.kind !== "ever_buzz" || !rows()?.getHillRun(j.id)) return;
    patchSpent(j.id, j.state ? { state: j.state } : {}, { status: ["waiting", "resting"].includes(j.status) ? "running" : j.status, reason: j.reason || null });
    push(j.id);
  }

  /** The run is over for good: its work is committed on its own branch, and an empty worktree is removed. */
  async function settle(run, { status, outcome }) {
    const project = store.getProject(run.projectId);
    const wt = run.spent.worktree;
    let gone = null;
    if (wt && project) {
      try {
        await worktrees.commitSnapshot(project.path, wt.ownerId, `Ever-Buzz: ${oneLine(run.spec.goal, 80)}`);
      } catch { /* the edits stay in the worktree */ }
      worktrees.release?.(wt.ownerId);
      gone = await worktrees.removeSafe(project.path, wt.ownerId).catch(() => null);
    }
    if (run.threadId) {
      try {
        store.addMessage(run.threadId, { role: "system", text: `🐝 Ever-Buzz (∞) ${status}: ${oneLine(outcome || "finished", 200)}.${wt ? (gone?.removed ? " Nothing changed." : ` The work is on branch ${wt.branch}, not merged.`) : ""}`, meta: { studio: true, everBuzzRunId: run.id } });
      } catch { /* notice only */ }
    }
  }

  async function stop(runId, mode = "now") {
    const run = need(runId);
    const idle = PAUSED_JOB.includes(run.status) && !running.has(runId); // paused: no engine is left to clean up
    if (!["now", "after_cycle"].includes(mode)) throw httpError(400, "mode must be now or after_cycle");
    if (registry.get(runId)) {
      const r = await registry.stopJob(runId, mode);
      if (!r.ok) throw httpError(500, r.error || "Ever-Buzz could not be stopped");
    } else if (!FINAL_RUN.includes(run.status))
      rows().updateHillRun(runId, { status: "stopped", reason: "Stopped by you." });
    if (idle) await settle(run, { status: "stopped", outcome: "stopped by you" });
    push(runId);
    return view(need(runId));
  }

  const summaryOf = (projectId) => {
    const r = (rows()?.listHillRuns(projectId) || []).find((x) => x.kind === "ever_buzz" && !FINAL_RUN.includes(x.status));
    return r ? view(r) : null;
  };
  return { start, resume, stop, view, summaryOf, onJobChange, get: (id) => view(need(id)), whenDone: (id) => running.get(id) || Promise.resolve(), boot() { for (const p of store.state?.projects || [])
    for (const r of rows()?.listHillRuns(p.id) || [])
      if (r.kind === "ever_buzz" && !FINAL_RUN.includes(r.status) && r.spent?.worktree)
        worktrees?.hold?.(r.spent.worktree.ownerId); } };
}
