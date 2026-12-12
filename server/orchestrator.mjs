// Direct Queen Bee orchestrator: Queen (read-only) plans -> code-enforced routing -> workers -> mandatory Queen review.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseSlash, pickForTask, protocolAllowsStart, isExhausted, isConsumerClaude, workerCap, TASK_TYPES, CHEAP_TASKS, CODE_TASKS } from "./router.mjs";
import { applyPlannedOps, CLI_SESSION_RUNNERS, SESSION_ID_RE, directSessionKey } from "./state_store.mjs";
import { buildModelCatalog, findCatalogModel } from "./discovery.mjs";
import { formatHardwareContext, isHeavyItem } from "./hardware.mjs";
import { NO_EFFORT } from "./runners.mjs";
import { computeThreadContext, compactMessages } from "./context_meter.mjs";
import { appendNote, formatNoteEntry, notesStatus } from "./notes_relay.mjs";
import { pushCheckpoint, patchCheckpoint } from "./checkpoints.mjs";

/** v1.2.2 Direct Bee Steering modes (POST /api/workers/:id/steer). */
export const STEER_MODES = Object.freeze(["append", "followup", "interrupt"]);
export const STEER_TEXT_MAX = 8000;
const QUEUED_STATUSES = ["queued", "starting"];

/** v1.2.5: messages a thread can hold while its Queen is busy (FIFO). */
export const MESSAGE_QUEUE_MAX = 20;

/**
 * v1.2.5: did a `--resume <id>` / `exec resume <id>` run fail because the CLI could not open that session (deleted /
 * moved session file, other machine, ...)? Then the orchestrator retries once as a fresh session with the handoff.
 */
export const RESUME_FAILURE_RE = /no conversation found|session[^\n]{0,40}not found|not found[^\n]{0,40}session|could not (?:find|resume|load)[^\n]{0,40}(?:session|conversation|thread)|unknown (?:session|thread)|no such (?:session|thread)|thread[^\n]{0,20}not found|invalid session/i;
export function looksLikeResumeFailure(res) {
  if (!res || res.ok || res.stopped) return false;
  return !String(res.text || "").trim() || RESUME_FAILURE_RE.test(`${res.stderr || ""}\n${res.error || ""}\n${res.text || ""}`);
}

/** Review Council scorecards the Queen adds after reviewing worker results (parsed from REVIEW_SCORES). */
export const REVIEW_SCORES_FORMAT = `Also score every worker you reviewed (append this section at the end):

REVIEW_SCORES:
\`\`\`json
[{"workerId": "<worker id from the headings above>", "score": 0-10, "verdict": "approve|revise|reject", "notes": "<one short sentence>"}]
\`\`\``;

export const QUEEN_FORMAT = `Answer in EXACTLY this format (markers on their own lines):

REPLY_TO_USER:
<markdown reply for the user>

DISPATCH_PLAN:
\`\`\`json
[{"task": "<self-contained worker instructions>", "taskType": "code|fix|build|test|read_heavy|web_research|summarize|boilerplate", "provider": "<optional provider id>", "effort": "low|medium|high|xhigh", "readOnly": false, "loop": false, "heavy": false}]
\`\`\`

PLANNED_OPS:
\`\`\`json
{"queenSignedOff": false, "ops": [{"op": "tick", "match": "<unique text of a planned.md item>"}, {"op": "append_wave", "title": "<wave title>", "items": ["..."]}]}
\`\`\`

Use an empty array [] when no workers are needed. Only set queenSignedOff to true after reviewing finished, verified work.`;

const DELEGATION_RULES = [
  "Bulk reading, log digests, codebase scans, web research, doc drafting, simple formatting -> taskType read_heavy / web_research / summarize / boilerplate (routed to local or budget models first).",
  "Standard coding, UI, bug fixes, refactors, builds, tests -> taskType code / fix / build / test (routed in the user's left-to-right priority order).",
  "Architecture, tough diagnosis and final sign-off stay with the Queen (you). You are strictly read-only: never edit files yourself.",
  "SAVE seats are never auto-dispatched. Protocol rules are enforced in code; do not try to bypass them.",
  "Mark genuinely automated multi-step / rework loops with \"loop\": true; in loops consumer claude.exe is ranked after the other eligible seats (the drag order is otherwise kept).",
  "At most settings.safety.maxParallelWorkers workers run at once (extra items queue), and only localMaxConcurrent local-model inferences.",
  "Hardware anti-lockup guards are enforced in code: new workers queue while free RAM < minFreeRamGb, local / heavy items wait while GPU or VRAM is above maxGpuPct / maxVramPct, and only one \"heavy\": true (or build / test) item runs at a time. Workers launch one by one (staggered), each after a fresh free-RAM read.",
];

/** Minimum gap between two worker launches in production (tests inject 0..50 ms). */
export const DEFAULT_LAUNCH_STAGGER_MS = 3000;

// v1.2.5: native Queen replies carry the same "Worked for 1m 2s · Ran 2 commands, read 3 files" activity as imported
// chats. Runner tool events ({ type: "tool", name, detail }) become compact { kind, name, summary } rows (newest 40).
const TOOL_KIND = [[/^(bash|shell|powershell|command|exec)/i, "command"], [/^(edit|write|multiedit|notebookedit|apply_patch|file_change)/i, "edit"], [/^(read|view|cat)/i, "read"], [/^(grep|glob|search|find|ls|websearch|webfetch)/i, "search"], [/^(task|agent)/i, "agent"]];
export function activitySteps(steps) {
  const out = [];
  for (const s of Array.isArray(steps) ? steps : []) {
    if (!s || s.type !== "tool") continue;
    const name = String(s.name || "tool").slice(0, 80);
    const kind = (TOOL_KIND.find(([re]) => re.test(name)) || [null, "tool"])[1];
    out.push({ kind, name, summary: String(s.detail ?? "").slice(0, 240), status: "done" });
  }
  return out.slice(-40);
}
/** { durationMs, steps? } for a Queen reply's message meta. */
export function queenActivityMeta(q) {
  const meta = {};
  if (Number(q?.durationMs) > 0) meta.durationMs = Math.round(Number(q.durationMs));
  const steps = activitySteps(q?.steps);
  if (steps.length) meta.steps = steps;
  return meta;
}

/** Deep-scrub every string inside a value (worker events / steps) with fn. */
function scrubDeep(v, fn, depth = 0) {
  if (typeof v === "string") return fn(v);
  if (!v || typeof v !== "object" || depth > 6) return v;
  if (Array.isArray(v)) return v.map((x) => scrubDeep(x, fn, depth + 1));
  const o = {};
  for (const [k, x] of Object.entries(v)) o[k] = scrubDeep(x, fn, depth + 1);
  return o;
}

const fmtPct = (v) => (v == null ? "—" : `${Number(v).toFixed(1)}%`);

/** v1.2.5: how many threads the Queen's read-only workspace index lists (newest first). */
export const QUEEN_THREAD_INDEX_LIMIT = 25;

const SOURCE_LABELS = { claude: "Claude Code", codex: "Codex", antigravity: "Antigravity" };
const oneLine = (v, max) => String(v || "").replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim().slice(0, max);

/**
 * v1.2.5 Queen cross-thread awareness: a compact, read-only index of the newest workspace threads (every CLI import
 * source plus native Hivemind chats). Metadata only (title, source, message count, updated date, id); never message
 * text, so the token cost stays tiny and no history or secret can leak into the prompt. The scrubber still runs over
 * titles. Returns [] when there is nothing to list besides the active thread.
 */
export function buildThreadIndex({ threads = [], messageCount = () => 0, activeThreadId = null, projects = [], limit = QUEEN_THREAD_INDEX_LIMIT, scrub = (x) => x } = {}) {
  const list = (Array.isArray(threads) ? threads : []).filter((t) => t && t.id && !t.archived);
  if (!list.length || (list.length === 1 && list[0].id === activeThreadId)) return [];
  const byProject = new Map((projects || []).map((p) => [p.id, p.name]));
  const newest = [...list].sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0)).slice(0, Math.max(1, limit));
  const lines = ["", `## Available workspace threads (read-only index, newest ${newest.length} of ${list.length})`];
  for (const t of newest) {
    const src = t.importedFrom ? (SOURCE_LABELS[t.importedFrom] || oneLine(t.importedFrom, 24)) : "Hivemind";
    const updated = Number(t.updatedAt) ? new Date(Number(t.updatedAt)).toISOString().slice(0, 10) : "—";
    const proj = t.projectId && byProject.get(t.projectId) ? ` · project ${oneLine(byProject.get(t.projectId), 60)}` : "";
    let n = 0; try { n = Number(messageCount(t.id)) || 0; } catch { n = 0; }
    lines.push(`- "${scrub(oneLine(t.title, 80) || "Untitled")}" · ${src} · ${n} msg · updated ${updated}${proj} · id ${t.id}${t.id === activeThreadId ? " (this thread)" : ""}`);
  }
  lines.push(
    "Only titles and metadata are listed here; you cannot read these histories directly. If the user asks about another chat,",
    "name the matching thread(s) above and ask them to attach it with @ or the + menu (Attach thread context), or ask which thread to inspect.",
    "A read-only Markdown export of any thread is served locally at GET /api/threads/<id>/markdown. Never repeat tokens, keys or secrets.",
  );
  return lines;
}

/** Build the Queen Bee's live context frame. */
export function buildQueenContext({ protocol, routerState, telemetry, project, thread, messages = [], board = null, hardware = null, maxHistory = 20, extensions = null, skill = null, threadIndex = null, resuming = false }) {
  const lines = [];
  lines.push("# Hivemind Desktop — Queen Bee context");
  lines.push(`Protocol: ${protocol}`);
  if (project) lines.push(`Active project: ${project.name} (${project.path})${project.plannedPath ? ` · plan: ${project.plannedPath}` : ""}`);
  if (thread) lines.push(`Thread: ${thread.title}`);
  // v1.2.5: tell the Queen what she can actually see on disk.
  lines.push(project?.path
    ? `Workspace access: read-only access to the active project folder (cwd = ${project.path}). You run inside it, so you may list and read its files.`
    : "Workspace access: no project is selected, so there is no project folder (cwd). Ask the user to pick or add a project if files are needed.");
  lines.push("", "## Providers (priority order, live usage)");
  const provs = routerState?.providers || {};
  (routerState?.order || Object.keys(provs)).forEach((id, i) => {
    const p = provs[id]; if (!p) return;
    const t = telemetry?.providers?.[id] || {};
    lines.push(`#${i + 1} ${id} [${p.tier}] ${String(p.prio || "").toUpperCase()} ${p.available ? "available" : "missing"} · 7d ${fmtPct(t.weeklyPct)} (pace ${fmtPct(t.weeklyPacePct)}) · 5h ${fmtPct(t.fiveHPct)} · caps: ${(p.capabilities || []).join(",")}`);
  });
  if (hardware) lines.push("", ...formatHardwareContext(hardware));
  lines.push("", "## Delegation rules", ...DELEGATION_RULES.map((r) => `- ${r}`));
  // v1.2: enabled skills + rule files (Plugins / Skills / MCP manager), and the skill the user triggered with /<name>.
  const ext = Array.isArray(extensions) ? extensions : (extensions?.summary || []);
  if (ext.length) lines.push("", "## Skills & rules", ...ext);
  if (skill?.body) lines.push("", `## Active skill: /${skill.slug} (${skill.source})`, "Follow these skill instructions for this request:", "", skill.body);
  if (board) lines.push("", "## Board", `Active workers: ${board.active?.length || 0}${board.title ? ` · ${board.title}` : ""}`);
  if (Array.isArray(threadIndex) && threadIndex.length) lines.push(...threadIndex);
  // v1.2.5: a resumed CLI session already holds the real conversation, so no history is pasted again.
  if (resuming) lines.push("", "## Session", "This turn continues your own native CLI session for this thread: the earlier turns are already in your history.");
  const hist = !resuming && maxHistory > 0 ? messages.slice(-maxHistory) : [];
  if (hist.length) {
    lines.push("", "## Recent thread history");
    for (const m of hist) lines.push(`[${m.role}] ${m.text}`);
  }
  return lines.join("\n");
}

function sectionAfter(text, marker, nextMarkers) {
  const re = new RegExp(`^\\s*(?:#+\\s*)?\\**${marker}\\**\\s*:?\\s*$|^\\s*(?:#+\\s*)?\\**${marker}\\**\\s*:\\s*`, "m");
  const m = re.exec(text);
  if (!m) return null;
  let rest = text.slice(m.index + m[0].length);
  let end = rest.length;
  for (const nm of nextMarkers) {
    const r2 = new RegExp(`^\\s*(?:#+\\s*)?\\**${nm}\\**\\s*:?`, "m").exec(rest);
    if (r2 && r2.index < end) end = r2.index;
  }
  return rest.slice(0, end).trim();
}

function extractJson(seg) {
  if (!seg) return null;
  const fence = seg.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = (fence ? fence[1] : seg).trim();
  const start = body.search(/[[{]/);
  if (start < 0) return null;
  try { return JSON.parse(body.slice(start)); } catch { /* try trimmed to last bracket */ }
  const last = Math.max(body.lastIndexOf("]"), body.lastIndexOf("}"));
  try { return JSON.parse(body.slice(start, last + 1)); } catch { return null; }
}

/** Parse the Queen's structured output. Unstructured output becomes a plain reply with no dispatch. */
export function parseQueenOutput(text) {
  const s = String(text || "");
  const markers = ["REPLY_TO_USER", "DISPATCH_PLAN", "PLANNED_OPS"];
  const reply = sectionAfter(s, "REPLY_TO_USER", ["DISPATCH_PLAN", "PLANNED_OPS", "REVIEW_SCORES"]);
  const planSeg = sectionAfter(s, "DISPATCH_PLAN", ["PLANNED_OPS", "REPLY_TO_USER", "REVIEW_SCORES"]);
  const opsSeg = sectionAfter(s, "PLANNED_OPS", ["DISPATCH_PLAN", "REPLY_TO_USER", "REVIEW_SCORES"]);
  const scoresSeg = sectionAfter(s, "REVIEW_SCORES", ["DISPATCH_PLAN", "REPLY_TO_USER", "PLANNED_OPS"]);
  let scoresRaw = extractJson(scoresSeg);
  if (scoresRaw && !Array.isArray(scoresRaw)) scoresRaw = Array.isArray(scoresRaw.reviews) ? scoresRaw.reviews : [];
  const reviews = (scoresRaw || [])
    .filter((r) => r && typeof r.workerId === "string" && r.workerId)
    .map((r) => ({ workerId: r.workerId.slice(0, 120), score: r.score ?? null, verdict: typeof r.verdict === "string" ? r.verdict.toLowerCase() : null, notes: typeof r.notes === "string" ? r.notes : "" }));
  const structured = markers.some((mk) => new RegExp(`^\\s*(?:#+\\s*)?\\**${mk}`, "m").test(s));
  let dispatch = extractJson(planSeg);
  if (!Array.isArray(dispatch)) dispatch = dispatch && Array.isArray(dispatch.workers) ? dispatch.workers : [];
  dispatch = dispatch
    .filter((d) => d && typeof d.task === "string" && d.task.trim())
    .map((d) => ({
      task: d.task.trim(),
      taskType: TASK_TYPES.includes(d.taskType) ? d.taskType : "code",
      provider: typeof d.provider === "string" && d.provider ? d.provider : null,
      effort: ["low", "medium", "high", "xhigh"].includes(d.effort) ? d.effort : null,
      readOnly: Boolean(d.readOnly),
      loop: d.loop === true || d.isLoop === true,
      heavy: d.heavy === true,
    }));
  const opsRaw = extractJson(opsSeg);
  const plannedOps = opsRaw && typeof opsRaw === "object"
    ? { queenSignedOff: opsRaw.queenSignedOff === true, ops: Array.isArray(opsRaw) ? opsRaw : (Array.isArray(opsRaw.ops) ? opsRaw.ops : []) }
    : null;
  return { structured, reply: reply ?? (structured ? "" : s.trim()), dispatch, plannedOps, reviews };
}

/**
 * Orchestrator wiring. Dependencies are injected so tests can run with fake runners.
 *  store: StateStore
 *  getRouterState(): Promise<routerState>  (providers + telemetry + priorities + protocol)
 *  getTelemetry(): Promise<telemetry>|telemetry
 *  runners: { startRun(opts) -> { runId, pid, promise } }
 *  emit(type, data)
 */
export class Orchestrator {
  /**
   * checkGuards({ isLocal, isHeavy, heavyActive, provider, item }) -> { ok } | { ok: false, reason, guard }: hardware
   *   anti-lockup check run before EVERY worker start (null = no guards). A blocked item releases its worker slot and
   *   waits (re-checked every guardRetryMs and whenever a worker finishes) for up to guardMaxWaitMs, then is blocked.
   * getHardware(): hardware snapshot injected into the Queen's context before every dispatch decision.
   */
  constructor({ store, getRouterState, getTelemetry = async () => null, runners, emit = () => {}, reviewCharLimit = 60_000, checkGuards = null, getHardware = null, guardRetryMs = 3000, guardMaxWaitMs = 30 * 60_000, launchStaggerMs = DEFAULT_LAUNCH_STAGGER_MS, scrub = null, getExtensions = null, resolveSkill = null, getContextInputs = null, worktrees = null, checkpoints = null }) {
    this.store = store; this.getRouterState = getRouterState; this.getTelemetry = getTelemetry;
    this.runners = runners; this.emit = emit; this.reviewCharLimit = reviewCharLimit;
    // v1.2: getExtensions({ project }) -> { summary: string[] }; resolveSkill(name, { project }) -> { slug, source, body } | null
    this.getExtensions = getExtensions; this.resolveSkill = resolveSkill;
    this.checkGuards = checkGuards; this.getHardware = getHardware; this.guardRetryMs = guardRetryMs; this.guardMaxWaitMs = guardMaxWaitMs;
    // Sequential launch lock: workers start one by one, at least launchStaggerMs apart, each with a fresh guard
    // (free RAM) read taken AFTER the previous worker had time to allocate its memory.
    this.launchStaggerMs = Number.isFinite(launchStaggerMs) && launchStaggerMs >= 0 ? launchStaggerMs : DEFAULT_LAUNCH_STAGGER_MS;
    this.launchChain = Promise.resolve(); this.lastLaunchAt = 0;
    // Secret scrubber for everything a worker prints (SSE events + saved output / logs).
    this.scrub = typeof scrub === "function" ? scrub : (s) => (typeof this.runners?.scrubSecrets === "function" ? this.runners.scrubSecrets(s) : s);
    this.activeWorkers = new Set();
    this.heavyWorkers = new Set();
    // Global worker-slot pool (settings.safety.maxParallelWorkers), shared by every thread.
    this.slotsInUse = 0;
    this.slotWaiters = [];
    this.guardWaiters = new Set(); // items held back by an anti-lockup guard (counted as queued)
    // v1.2.2 Context meter inputs: getContextInputs({ project }) -> { skills, rules, mcpServers } (enabled lists).
    this.getContextInputs = getContextInputs;
    // v1.2.2 Direct Bee Steering: notes appended to queued bees, follow-ups / interrupts for buzzing bees.
    this.queuedIds = new Set(); this.cancelledIds = new Set();
    this.steerNotes = new Map(); this.followups = new Map(); this.interrupts = new Map();
    // v1.2.5 one Queen turn per thread: threadId -> { count, startedAt }; messages sent meanwhile wait in a FIFO queue.
    this.activeQueenByThread = new Map();
    this.messageQueues = new Map(); // threadId -> [{ id, text, prompt, meta, options, at }]
    // v1.2.5 Wave 3 (injected by the server; null = off): worktrees = git_worktrees manager (isolated hmd/* worktree per
    // parallel writable bee), checkpoints = per-turn tree snapshots (What Changed This Turn / Undo). Git runs there,
    // never in this module.
    this.worktrees = worktrees; this.checkpoints = checkpoints;
  }

  // ------------------------------------------------ v1.2.5 per-thread Queen busy state + message queue

  isThreadBusy(threadId) { return this.activeQueenByThread.has(threadId); }

  markBusy(threadId, delta) {
    const cur = this.activeQueenByThread.get(threadId);
    const count = (cur?.count || 0) + delta;
    if (count > 0) this.activeQueenByThread.set(threadId, { count, startedAt: cur?.startedAt || Date.now() });
    else this.activeQueenByThread.delete(threadId);
    if (Boolean(cur) !== count > 0) this.emit("queen_busy", { threadId, busy: count > 0 });
  }

  /** Public view of a thread's queued messages (no prompt internals). */
  listQueue(threadId) {
    return (this.messageQueues.get(threadId) || []).map((q, i) => ({ id: q.id, text: q.text, at: q.at, position: i + 1, attachments: q.meta?.attachments?.length || 0 }));
  }

  emitQueue(threadId) { this.emit("queue", { threadId, busy: this.isThreadBusy(threadId), items: this.listQueue(threadId) }); }

  /**
   * A user message for a thread. Queen idle: the message is saved and the turn starts. Queen busy on this thread: it
   * waits in the thread's FIFO queue and is dispatched automatically as soon as the current turn finishes.
   * Draft-to-notes.md relays never use the Queen, so they are never queued.
   */
  submitMessage(threadId, { text, prompt = text, meta = {}, options = {} } = {}) {
    if (!this.store.getThread(threadId)) throw Object.assign(new Error("unknown thread"), { status: 404 });
    if (options.draftToNotes !== true && (this.isThreadBusy(threadId) || this.messageQueues.get(threadId)?.length)) {
      const list = this.messageQueues.get(threadId) || [];
      if (list.length >= MESSAGE_QUEUE_MAX) throw Object.assign(new Error(`at most ${MESSAGE_QUEUE_MAX} queued messages per thread`), { status: 429 });
      const item = { id: `q_${randomUUID().slice(0, 8)}`, text: String(text), prompt: String(prompt), meta, options, at: Date.now() };
      list.push(item);
      this.messageQueues.set(threadId, list);
      this.emitQueue(threadId);
      // Nothing running any more (e.g. the queue was held by a pending plan that is now resolved): dispatch now.
      if (!this.isThreadBusy(threadId)) this.drainQueue(threadId);
      return { queued: true, queueId: item.id, position: list.indexOf(item) + 1 };
    }
    const msg = this.store.addMessage(threadId, { role: "user", text, meta });
    this.handleMessage(threadId, prompt, options).catch((e) => this.emit("error", { threadId, error: String(e?.message || e) }));
    return { queued: false, messageId: msg.id };
  }

  /** Start the next queued message once the thread is idle (held while a plan waits for approval). */
  drainQueue(threadId) {
    const list = this.messageQueues.get(threadId);
    if (!list?.length || this.isThreadBusy(threadId)) return null;
    const thread = this.store.getThread(threadId);
    if (!thread) { this.messageQueues.delete(threadId); return null; }
    if (thread.pendingApproval) return null;
    const item = list.shift();
    if (!list.length) this.messageQueues.delete(threadId);
    let msg;
    try { msg = this.store.addMessage(threadId, { role: "user", text: item.text, meta: { ...item.meta, queued: true } }); } catch (e) {
      this.emit("error", { threadId, error: `queued message not sent: ${String(e?.message || e)}` });
      this.emitQueue(threadId);
      return null;
    }
    this.emit("orchestrator", { threadId, phase: "dequeued", queueId: item.id });
    this.handleMessage(threadId, item.prompt, item.options).catch((e) => this.emit("error", { threadId, error: String(e?.message || e) }));
    this.emitQueue(threadId);
    return { queueId: item.id, messageId: msg.id };
  }

  /** Remove one queued message (the chip's ×). */
  cancelQueuedMessage(threadId, queueId) {
    const list = this.messageQueues.get(threadId) || [];
    const i = list.findIndex((q) => q.id === queueId);
    if (i < 0) throw Object.assign(new Error("queued message not found"), { status: 404 });
    list.splice(i, 1);
    if (!list.length) this.messageQueues.delete(threadId);
    this.emitQueue(threadId);
    return { ok: true, cancelled: queueId, items: this.listQueue(threadId) };
  }

  /**
   * Send Now / Steer: move the message to the front of the queue and stop the thread's running Queen process, so the
   * current turn ends and this message is dispatched right away. Worker bees already buzzing keep running.
   */
  async sendQueuedNow(threadId, queueId) {
    const list = this.messageQueues.get(threadId) || [];
    const i = list.findIndex((q) => q.id === queueId);
    if (i < 0) throw Object.assign(new Error("queued message not found"), { status: 404 });
    list.unshift(...list.splice(i, 1));
    if (!this.isThreadBusy(threadId)) { this.drainQueue(threadId); return { ok: true, queueId, stopped: 0, dispatched: true }; }
    const queens = (this.store.state?.workers || []).filter((w) => w.threadId === threadId && (w.role === "queen" || w.role === "direct") && w.status === "working");
    let stopped = 0;
    for (const w of queens) {
      try { if ((await this.runners.stopRun?.(w.runId || w.id))?.ok) stopped++; } catch { /* already finished */ }
    }
    this.emit("orchestrator", { threadId, phase: "steer_queue", queueId, stopped });
    this.emitQueue(threadId);
    return { ok: true, queueId, stopped, dispatched: false };
  }

  async routerState() {
    const st = await this.getRouterState();
    return { ...st, protocol: this.store.getProtocol(), activeCount: this.activeWorkers.size };
  }

  maxWorkers() { return workerCap(this.store.getSafety?.()); }

  workerSlots() { return { inUse: this.slotsInUse, queued: this.slotWaiters.length + this.guardWaiters.size, max: this.maxWorkers(), active: this.activeWorkers.size }; }

  /** Number of heavy workers currently running (singleHeavyTask guard). */
  heavyActive() { return this.heavyWorkers.size; }

  /** Wait until a worker finishes, retryMs passes, or cancelQueued() runs (rejects). */
  waitForGuard(info) {
    return new Promise((resolve, reject) => {
      const w = { ...info, resolve: () => { cleanup(); resolve(); }, reject: (e) => { cleanup(); reject(e); } };
      const t = setTimeout(() => w.resolve(), this.guardRetryMs);
      t.unref?.();
      const cleanup = () => { clearTimeout(t); this.guardWaiters.delete(w); };
      this.guardWaiters.add(w);
    });
  }

  wakeGuardWaiters() { for (const w of [...this.guardWaiters]) w.resolve(); }

  /** Serialize launches: resolves to unlock() once every earlier launch attempt has finished its turn. */
  acquireLaunchLock() {
    let unlock;
    const mine = new Promise((r) => { unlock = r; });
    const prev = this.launchChain;
    this.launchChain = prev.then(() => mine);
    return prev.then(() => { let done = false; return () => { if (!done) { done = true; unlock(); } }; });
  }

  /** Inside the launch lock: wait until launchStaggerMs have passed since the previous worker launch. */
  async waitLaunchStagger() {
    const wait = this.lastLaunchAt + this.launchStaggerMs - Date.now();
    if (this.lastLaunchAt && wait > 0) await new Promise((r) => { const t = setTimeout(r, wait); t.unref?.(); });
  }

  pumpSlots() {
    while (this.slotWaiters.length && this.slotsInUse < this.maxWorkers()) {
      const w = this.slotWaiters.shift();
      this.slotsInUse++;
      let released = false;
      w.resolve(() => { if (released) return; released = true; this.slotsInUse--; this.pumpSlots(); });
    }
  }

  /** Wait for a worker slot. Resolves to release(); rejects if cancelQueued() runs first. */
  acquireWorkerSlot(workerId = null) {
    return new Promise((resolve, reject) => { this.slotWaiters.push({ resolve, reject, workerId }); this.pumpSlots(); });
  }

  /** Cancel ONE queued bee (Bees panel ×): it never starts. Returns true when it was still queued here. */
  cancelWorker(workerId) {
    if (!this.queuedIds.has(workerId)) return false;
    this.cancelledIds.add(workerId);
    const i = this.slotWaiters.findIndex((w) => w.workerId === workerId);
    if (i >= 0) this.slotWaiters.splice(i, 1)[0].reject(new Error("cancelled by user"));
    for (const g of [...this.guardWaiters]) if (g.workerId === workerId) g.reject(new Error("cancelled by user"));
    return true;
  }

  // ------------------------------------------------ v1.2.2 Direct Bee Steering

  /**
   * Steer a bee. append: add instructions to a QUEUED bee's brief before it starts. followup: queue a follow-up run
   * on a BUZZING bee (same provider / session, right after its current step). interrupt: stop the buzzing bee's
   * process tree now and immediately relaunch it (resuming its session when the CLI supports it) with the note.
   */
  async steer(workerId, { mode, text } = {}) {
    if (!STEER_MODES.includes(mode)) throw Object.assign(new Error(`mode must be one of ${STEER_MODES.join(", ")}`), { status: 400 });
    if (typeof text !== "string" || !text.trim()) throw Object.assign(new Error("text required"), { status: 400 });
    if (text.length > STEER_TEXT_MAX) throw Object.assign(new Error(`text must be at most ${STEER_TEXT_MAX} characters`), { status: 400 });
    const w = this.store.getWorker(workerId);
    if (!w || w.role === "queen") throw Object.assign(new Error("unknown bee"), { status: 404 });
    if (w.role === "direct") throw Object.assign(new Error("Direct model chat: send your next message in its thread instead (it queues until this reply finishes)"), { status: 409 });
    const note = text.trim();
    const queued = this.queuedIds.has(workerId) && QUEUED_STATUSES.includes(w.status);
    const active = this.activeWorkers.has(workerId) && w.status === "working";
    if (mode === "append") {
      if (!queued) throw Object.assign(new Error("append only works on a queued bee (use followup or interrupt for a buzzing bee)"), { status: 409 });
      const list = [...(this.steerNotes.get(workerId) || []), note];
      this.steerNotes.set(workerId, list);
      this.safeUpsertWorker({ id: workerId, steering: list });
      this.emit("orchestrator", { threadId: w.threadId, phase: "steer", mode, workerId });
      return { ok: true, mode, workerId, status: w.status, notes: list.length };
    }
    if (!active) throw Object.assign(new Error(`${mode} only works on a buzzing bee${queued ? " (use append for a queued bee)" : ""}`), { status: 409 });
    if (mode === "followup") {
      const list = [...(this.followups.get(workerId) || []), note];
      this.followups.set(workerId, list);
      this.safeUpsertWorker({ id: workerId, followups: list.length });
      this.emit("orchestrator", { threadId: w.threadId, phase: "steer", mode, workerId });
      return { ok: true, mode, workerId, status: w.status, queuedFollowups: list.length };
    }
    this.interrupts.set(workerId, [...(this.interrupts.get(workerId) || []), note]);
    this.emit("orchestrator", { threadId: w.threadId, phase: "steer", mode, workerId });
    let stopped = { ok: false };
    try { stopped = (await this.runners.stopRun?.(w.runId || workerId)) || { ok: false }; } catch (e) { stopped = { ok: false, error: String(e?.message || e) }; }
    return { ok: true, mode, workerId, status: "relaunching", stopped: Boolean(stopped.ok) };
  }

  /** Drop pending follow-ups / interrupts (the user pressed Stop on that bee). */
  dropSteer(workerId) { this.followups.delete(workerId); this.interrupts.delete(workerId); }

  /** Next steering note for a finished run: interrupts first, then queued follow-ups. */
  takeSteer(workerId) {
    for (const [map, kind] of [[this.interrupts, "interrupt"], [this.followups, "followup"]]) {
      const list = map.get(workerId);
      if (list?.length) {
        map.delete(workerId);
        return { kind, text: list.join("\n\n") };
      }
    }
    return null;
  }

  // ------------------------------------------------ v1.2.2 Context meter / auto-compact

  async threadContext(threadId, { project = null } = {}) {
    let inputs = {};
    try { inputs = (await this.getContextInputs?.({ project })) || {}; } catch { inputs = {}; }
    return computeThreadContext({ messages: this.store.getMessages(threadId), skills: inputs.skills, rules: inputs.rules, mcpServers: inputs.mcpServers, autoCompactAt: this.store.getContextSettings?.()?.autoCompactAt ?? "auto" });
  }

  /** Before the Queen runs: compact older turns when the thread reached its auto-compact limit. */
  async maybeAutoCompact(threadId, project) {
    let ctx;
    try { ctx = await this.threadContext(threadId, { project }); } catch { return null; }
    if (ctx.usedTokens < ctx.limitTokens) return null;
    const before = this.store.getMessages(threadId);
    const next = compactMessages(before);
    if (next === before || next.length >= before.length) return null;
    try { this.store.setMessages(threadId, next); } catch (e) { this.emit("error", { threadId, error: `auto-compact not saved: ${String(e?.message || e)}` }); return null; }
    const after = await this.threadContext(threadId, { project });
    const notice = { threadId, phase: "auto_compact", compactedCount: next[0]?.meta?.compactedCount || 0, beforeTokens: ctx.usedTokens, afterTokens: after.usedTokens, limitTokens: ctx.limitTokens };
    this.emit("orchestrator", notice);
    this.emit("notice", { threadId, text: `Context auto-compacted: ${ctx.usedTokens.toLocaleString("en-US")} → ${after.usedTokens.toLocaleString("en-US")} tokens` });
    return { ...notice, context: after };
  }

  // ------------------------------------------------ v1.2.2 Draft to notes.md relay (zero Queen tokens)

  /**
   * A non-Queen worker answers / structures the note read-only; HMD appends a timestamped entry to
   * <project>/notes.md (atomic write). The Queen is never called.
   */
  /** Validate a Draft-to-notes.md request (throws a 400 / 404 / 409 error). Returns { project, slash, note }. */
  draftTarget(threadId, text) {
    const thread = this.store.getThread(threadId);
    if (!thread) throw Object.assign(new Error("unknown thread"), { status: 404 });
    const project = thread.projectId ? this.store.getProject(thread.projectId) : (this.store.state?.activeProjectId ? this.store.getProject(this.store.state.activeProjectId) : null);
    if (!project?.path) throw Object.assign(new Error("Draft to notes.md needs a project (select one first)"), { status: 400 });
    const slash = parseSlash(text);
    // v1.2.6: no one-shot slash -> the thread's pinned Direct model drafts the note (exact CLI + model + effort)
    const dm = !slash.provider ? thread.directModel : null;
    if (dm?.providerId) { slash.provider = dm.providerId; slash.model = dm.model || ""; slash.effort = slash.effort || dm.effort || null; }
    if (!slash.provider || slash.queen) throw Object.assign(new Error("Draft to notes.md needs a worker model (Local, Qwen, G-Opus, Opus, Astra...), not Queen Bee"), { status: 400 });
    if (this.mode(threadId) === "readonly") throw Object.assign(new Error("Read-Only conversation: notes.md is not written"), { status: 409 });
    const note = slash.text.trim();
    if (!note) throw Object.assign(new Error("text required"), { status: 400 });
    return { project, slash, note };
  }

  async draftToNotes(threadId, text) {
    const { project, slash, note } = this.draftTarget(threadId, text);
    this.emit("orchestrator", { threadId, phase: "start", draftToNotes: true });
    const task = [
      "Draft-to-notes.md relay. Turn the user's note below into a crisp, well-structured markdown note (short answer,",
      "bullets, open questions). Keep it under 25 lines. Do NOT edit any file: Hivemind Desktop appends your answer to notes.md.",
      "", "## User note", note,
    ].join("\n");
    const taskType = ["qwen", "local", "ollama", "lmstudio"].includes(slash.provider) ? "read_heavy" : "summarize";
    const st = await this.routerState();
    if (st.providers?.[slash.provider]?.runner === "generic") {
      const why = `Draft to notes.md runs read-only, and ${st.providers[slash.provider].label || slash.provider} does not support Read-Only mode - pick another model.`;
      this.store.addMessage(threadId, { role: "system", text: `notes.md not written: ${why}` });
      this.emit("orchestrator", { threadId, phase: "done", ok: false });
      return { ok: false, error: why };
    }
    // v1.2.6: respect the model's own effort support (a no-effort model such as Haiku 4.5 gets no --effort flag at all)
    let effort = slash.effort || "low";
    const entry = typeof slash.model === "string" ? findCatalogModel(buildModelCatalog(st.providers), { providerId: slash.provider, model: slash.model }) : null;
    if (entry) effort = entry.efforts.length ? ([slash.effort, entry.defaultEffort, "low"].find((e) => entry.efforts.includes(e)) || entry.efforts[0]) : NO_EFFORT;
    const results = await this.runWorkers({ threadId, project, items: [{ task, taskType, provider: slash.provider, effort, readOnly: true, ...(typeof slash.model === "string" ? { model: slash.model } : {}) }], manual: true, approved: true });
    const r = results[0] || {};
    const answer = r.ok ? String(r.text || "").trim() : "";
    const providerId = r.providerId || slash.provider;
    let saved;
    try { saved = appendNote(project.path, formatNoteEntry({ note, answer: answer || (r.blocked ? `(worker not started: ${r.reason})` : `(worker unavailable: ${r.error || "no answer"})`), providerId })); } catch (e) {
      this.store.addMessage(threadId, { role: "system", text: `notes.md not written: ${String(e?.message || e)}` });
      this.emit("orchestrator", { threadId, phase: "done", ok: false });
      return { ok: false, error: String(e?.message || e) };
    }
    if (answer) this.store.addMessage(threadId, { role: "worker", text: answer, meta: { workerId: r.workerId || null, providerId, ok: true, draftToNotes: true } });
    this.store.addMessage(threadId, { role: "system", text: `📝 Added to notes.md (${saved.pending} pending for Queen Bee)`, meta: { draftToNotes: true, notesPath: saved.path, pending: saved.pending } });
    this.emit("notes", { projectId: project.id, ...notesStatus(project.path) });
    this.emit("orchestrator", { threadId, phase: "done", ok: true });
    return { ok: true, draftToNotes: true, providerId, notesPath: saved.path, pending: saved.pending, workerOk: Boolean(r.ok) };
  }

  /** Cancel every dispatch still waiting for a worker slot (END NOW). Returns how many were cancelled. */
  cancelQueued(reason = "cancelled") {
    const ws = this.slotWaiters.splice(0);
    for (const w of ws) w.reject(new Error(reason));
    const gs = [...this.guardWaiters];
    for (const w of gs) w.reject(new Error(reason));
    const n = ws.length + gs.length;
    if (n) this.emit("orchestrator", { phase: "cancelled_queued", count: n, reason });
    return n;
  }

  /** Persist a worker record; a failed save (locked state file) is reported, never allowed to derail the run. */
  safeUpsertWorker(w) {
    try { return this.store.upsertWorker(w); } catch (e) {
      this.emit("error", { workerId: w.id, error: `state save failed: ${String(e?.message || e)}` });
      return null;
    }
  }

  /**
   * Run one provider to completion, streaming events. Returns the runner result.
   * The worker always leaves the active set (finally), even when a state save or the runner throws, so a crash can
   * never leave NORMAL protocol permanently "one worker busy".
   */
  async runProvider({ provider, prompt, cwd, effort, readOnly, role, workerId, threadId, task, heavy = false, resume = null, model = null, record = null, web = false }) {
    if (role === "worker") this.activeWorkers.add(workerId);
    if (role === "worker" && heavy) this.heavyWorkers.add(workerId);
    try {
      // v1.2.6: model = explicit per-run model override (Direct model chat / pinned Draft model); record = extra fields
      const hasModel = typeof model === "string";
      this.safeUpsertWorker({ id: workerId, threadId, providerId: provider.id, model: hasModel ? (model || provider.model || "") : provider.model, role, task, readOnly: Boolean(readOnly), effort: effort || null, status: "working", startedAt: Date.now(), ...(record || {}) });
      let handle;
      try {
        handle = this.runners.startRun({
          provider, prompt, cwd, effort, readOnly, ...(resume ? { resume } : {}), ...(hasModel && model ? { model } : {}),
          ...(web === true ? { web: true } : {}), // v1.2.14: this message was sent with 🌐 Web search / 🔬 Deep research on
          onEvent: (ev) => this.emit("worker_event", { workerId, threadId, providerId: provider.id, role, event: scrubDeep(ev, this.scrub) }),
        });
      } catch (e) {
        this.safeUpsertWorker({ id: workerId, status: "failed", error: String(e?.message || e), endedAt: Date.now() });
        return { ok: false, text: "", steps: [], error: String(e?.message || e), providerId: provider.id };
      }
      this.safeUpsertWorker({ id: workerId, runId: handle.runId, pid: handle.pid });
      let res;
      try { res = await handle.promise; } catch (e) {
        res = { ok: false, text: "", steps: [], error: String(e?.message || e), providerId: provider.id };
      }
      // Never persist / review a secret a worker happened to print (e.g. a stored Anthropic API key).
      res = { ...res };
      for (const k of ["text", "error", "stderr"]) if (typeof res[k] === "string") res[k] = this.scrub(res[k]);
      if (Array.isArray(res.steps)) res.steps = scrubDeep(res.steps, this.scrub);
      this.safeUpsertWorker({
        id: workerId, status: res.stopped ? "stopped" : (res.ok ? "done" : "failed"), endedAt: Date.now(),
        output: res.text, steps: res.steps, sessionId: res.sessionId || null, error: res.error || (res.ok ? null : (res.stderr || "").slice(-2000)),
      });
      return res;
    } finally {
      this.activeWorkers.delete(workerId);
      this.heavyWorkers.delete(workerId);
      if (role !== "queen") this.wakeGuardWaiters(); // a finished worker / direct chat may free RAM / GPU / the heavy slot
    }
  }

  /**
   * Run the Queen for a thread. v1.2.5 true CLI session continuity: when the picked seat is Claude Code or Codex and the
   * thread has a stored session (thread.cliSessions[runner], or an imported Claude / Codex chat's resumeSessionId), the
   * run resumes that native session and the prompt skips the pasted history (buildPrompt({ resuming: true })). A resume
   * the CLI cannot open is retried once as a fresh session with the compact 20-message handoff, and the new session id
   * replaces the stale one.
   */
  async runQueen({ threadId, prompt, buildPrompt = null, project, effort = "high", manualProvider = null, web = false }) {
    const st = await this.routerState();
    const pick = pickForTask("queen", st, { manual: manualProvider }); // allowed under end_now: the Queen is read-only
    if (!pick.ok) return { ok: false, error: pick.reason };
    const runner = pick.provider?.runner;
    const continuity = Boolean(threadId) && CLI_SESSION_RUNNERS.includes(runner) && typeof this.store.cliSessionFor === "function";
    // v1.2.6: Direct model turns since the Queen's last reply are not in her native session: start fresh with the
    // pasted recent history (handoff) instead of resuming, so switching back to 👑 Queen Bee keeps the full context.
    const stored = continuity && !this.directTurnsSinceQueen(threadId) ? this.store.cliSessionFor(threadId, runner) : null;
    const make = async (resuming) => (typeof buildPrompt === "function" ? await buildPrompt({ resuming }) : prompt);
    const once = async (resume) => {
      const id = `queen_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      this.emit("orchestrator", { threadId, phase: "queen", providerId: pick.providerId, resumed: Boolean(resume) });
      return this.runProvider({ provider: pick.provider, prompt: await make(Boolean(resume)), cwd: project?.path, effort, readOnly: true, role: "queen", workerId: id, threadId, task: "queen", resume, web });
    };
    const t0 = Date.now();
    let res = await once(stored);
    let session = stored ? { runner, resumed: true } : null;
    if (stored && looksLikeResumeFailure(res)) {
      this.emit("orchestrator", { threadId, phase: "resume_fallback", providerId: pick.providerId });
      this.forgetSession(threadId, runner, stored);
      res = await once(null);
      session = { runner, resumed: false, fallback: true };
    }
    if (continuity && res.sessionId && (res.ok || String(res.text || "").trim())) {
      try { this.store.setCliSession(threadId, runner, res.sessionId); } catch (e) { this.emit("error", { threadId, error: `session id not saved: ${String(e?.message || e)}` }); }
      session = { ...(session || { runner, resumed: false }), sessionId: res.sessionId };
    }
    const out = { ...res, providerId: pick.providerId, durationMs: Date.now() - t0, ...(session ? { session } : {}) };
    if (out.stopped && !out.error) out.error = "stopped";
    return out;
  }

  /** Drop a session id the CLI could not resume (stored id or an imported chat's resumeSessionId). */
  forgetSession(threadId, runner, id) {
    try {
      const t = this.store.getThread(threadId);
      if (!t) return;
      if (t.cliSessions?.[runner] === id) this.store.setCliSession(threadId, runner, null);
      if (t.resumeSessionId === id) this.store.updateThread(threadId, { resumeSessionId: null });
    } catch { /* best effort: a fresh session id replaces it anyway */ }
  }

  /** Decide the provider for one dispatch item. Queen suggestions are honored only if routing rules allow. */
  async resolveWorker(item, { manual = false, loop = false } = {}) {
    const st = await this.routerState();
    if (manual && item.provider) return pickForTask(item.taskType, st, { manual: item.provider });
    if (item.provider) {
      const p = st.providers[item.provider];
      const gate = protocolAllowsStart(st.protocol, st.activeCount, { maxWorkers: workerCap(st.safety || this.store.getSafety?.()) });
      if (!gate.ok) return { ok: false, reason: gate.reason, blocked: "protocol" };
      const steerToSafePool = loop && st.safety?.preferSafePoolsForLoops !== false && isConsumerClaude(p, st);
      if (p && p.available !== false && p.enabled !== false && p.prio !== "save" && !p.queenOnly && !steerToSafePool) {
        // Accept the suggestion unless it is exhausted; otherwise fall back to normal routing.
        if (!isExhausted(p, "worker", st)) return { ok: true, providerId: p.id, provider: p, reason: `queen suggestion ${p.id}` };
      }
    }
    return pickForTask(item.taskType, st, { loop });
  }

  /**
   * Is this dispatch item part of a genuine automated loop? Only when the Queen flags it (loop / isLoop) or the
   * caller runs an automated rework pass. A plain multi-item batch or full_tilt wave is NOT a loop.
   */
  static isLoopItem(item, { manual = false, rework = false } = {}) {
    if (manual) return false;
    return rework === true || item?.loop === true || item?.isLoop === true;
  }

  /**
   * Start one worker NOW (called inside the launch lock). runProvider calls runners.startRun synchronously before its
   * first await, so the process exists by the time the lock is released. Returns the completion promise.
   */
  launchWorker(item, pick, { workerId, threadId, project, manual, heavy, worktree = null }) {
    const prompt = [
      project ? `Project: ${project.name} at ${worktree?.cwd || project.path}` : "",
      worktree ? worktreeNote(worktree) : "",
      `Task type: ${item.taskType}`,
      "",
      item.brief ? `\n${item.brief}\n` : "",
      item.task,
      ...(this.steerNotes.get(workerId)?.length ? ["\n## Extra instructions from the user (steering)", ...this.steerNotes.get(workerId)] : []),
    ].filter((x) => x !== "").join("\n");
    this.steerNotes.delete(workerId);
    // Manual slash workers (e.g. `/f` Fable) edit files: their explicit readOnly flag wins over the seat default.
    // Auto-routed items never get write access to a read-only seat.
    const readOnly = manual ? item.readOnly === true : (item.readOnly === true || Boolean(pick.provider?.readOnly));
    return this.runProvider({ provider: pick.provider, prompt, cwd: worktree?.cwd || project?.path, effort: item.effort, readOnly, role: "worker", workerId, threadId, task: item.task, heavy, web: item.web === true, ...(typeof item.model === "string" ? { model: item.model } : {}) });
  }

  /** Relaunch a bee with a steering note (interrupt / follow-up). */
  runSteered(item, pick, { workerId, threadId, project, manual, heavy, previous, step, worktree = null }) {
    const resume = previous?.sessionId || null;
    const prior = String(previous?.text || "").trim();
    const header = step.kind === "interrupt" ? "## The user interrupted you with new steering — apply it now" : "## Follow-up from the user (your previous step finished)";
    const prompt = resume
      ? [header, step.text].join("\n")
      : [
        project ? `Project: ${project.name} at ${worktree?.cwd || project.path}` : "", worktree ? worktreeNote(worktree) : "", `Task type: ${item.taskType}`, "",
        item.brief ? `\n${item.brief}\n` : "", item.task, "",
        prior ? `## Your previous output (last 4000 chars)\n${prior.slice(-4000)}\n` : "",
        header, step.text,
      ].filter((x) => x !== "").join("\n");
    const readOnly = manual ? item.readOnly === true : (item.readOnly === true || Boolean(pick.provider?.readOnly));
    if (heavy) this.heavyWorkers.add(workerId);
    this.safeUpsertWorker({ id: workerId, endedAt: null, error: null, followups: this.followups.get(workerId)?.length || 0, lastSteer: step.kind });
    return this.runProvider({ provider: pick.provider, prompt, cwd: worktree?.cwd || project?.path, effort: item.effort, readOnly, role: "worker", workerId, threadId, task: item.task, heavy, resume, web: item.web === true });
  }

  /**
   * v1.2.5 Wave 3: which dispatch items get an isolated git worktree. ON (settings.safety.useGitWorktrees, default true)
   * for every writable item when 2+ writable items run in parallel (full_tilt), or when the thread / item opts in
   * (thread.useWorktrees / item.worktree). Read-only items and non-git folders never get one.
   */
  isolationPlan(threadId, items, project) {
    const on = Boolean(this.worktrees && project?.path && this.store.getSafety?.()?.useGitWorktrees !== false);
    const writable = (items || []).filter((it) => it && it.readOnly !== true);
    const parallel = this.store.getProtocol() === "full_tilt" && writable.length >= 2;
    const threadOpt = this.store.getThread?.(threadId)?.useWorktrees === true;
    const wants = (it) => on && it?.readOnly !== true && (parallel || threadOpt || it?.worktree === true);
    return { wants, allIsolated: on && writable.length > 0 && writable.every(wants), anyWritable: writable.length > 0 };
  }

  async runWorkers({ threadId, items, project, manual = false, approved = false, rework = false }) {
    const results = [];
    const iso = this.isolationPlan(threadId, items, project);
    // v1.2.5 Wave 3 per-turn checkpoint: snapshot the project tree before writable bees run in it (git only, no-op else)
    let begun = null;
    if (this.checkpoints && project?.path && iso.anyWritable && !iso.allIsolated) {
      try { begun = await this.checkpoints.begin(project.path); } catch { begun = null; }
    }
    const blocked = (item, workerId, reason) => {
      this.queuedIds.delete(workerId); this.cancelledIds.delete(workerId); this.steerNotes.delete(workerId);
      this.safeUpsertWorker({ id: workerId, threadId, task: item.task, taskType: item.taskType, status: "blocked", error: reason });
      results.push({ item, workerId, ok: false, blocked: true, reason });
    };
    const runOne = async (item, idx) => {
      const workerId = `w_${Date.now().toString(36)}_${idx}_${Math.random().toString(36).slice(2, 6)}`;
      const heavy = isHeavyItem(item);
      const t0 = Date.now(); let announced = null; let launch = null;
      let release; let pick; let worktree = null;
      // v1.2.2: a visible Queued bee record (steerable with mode "append" until it launches).
      this.queuedIds.add(workerId);
      this.safeUpsertWorker({ id: workerId, threadId, role: "worker", providerId: item.provider || null, task: item.task, taskType: item.taskType, effort: item.effort || null, readOnly: Boolean(item.readOnly), status: "queued", queuedAt: t0 });
      const done = () => { this.queuedIds.delete(workerId); this.cancelledIds.delete(workerId); this.steerNotes.delete(workerId); };
      const cancelled = () => this.cancelledIds.has(workerId);
      for (;;) {
        if (cancelled()) { done(); blocked(item, workerId, "cancelled by user"); return; }
        try { release = await this.acquireWorkerSlot(workerId); } catch (e) { done(); blocked(item, workerId, `not started: ${e.message}`); return; }
        if (cancelled()) { release(); done(); blocked(item, workerId, "cancelled by user"); return; }
        if (this.store.getProtocol() === "end_now") { release(); blocked(item, workerId, "protocol end_now: no new work"); return; }
        // Launch lock: one launch decision at a time, so parallel (full_tilt) items can never all pass the RAM check
        // before any of them has allocated memory.
        const unlock = await this.acquireLaunchLock();
        let g = { ok: true };
        try {
          await this.waitLaunchStagger();
          if (this.store.getProtocol() === "end_now") { release(); blocked(item, workerId, "protocol end_now: no new work"); return; }
          try { pick = await this.resolveWorker(item, { manual, loop: Orchestrator.isLoopItem(item, { manual, rework }) }); } catch (e) { release(); done(); throw e; }
          if (!pick.ok) { release(); blocked(item, workerId, pick.reason); return; }
          if (this.checkGuards) {
            try { g = await this.checkGuards({ isLocal: pick.provider?.tier === "local", isHeavy: heavy, heavyActive: this.heavyActive(), provider: pick.provider, item }); } catch { g = { ok: true }; }
            // END NOW pressed while the (possibly slow) guard check ran: refuse to start.
            if (this.store.getProtocol() === "end_now") { release(); blocked(item, workerId, "protocol end_now: no new work (pressed during guard check)"); return; }
            if (g?.ok !== false && heavy && this.store.getSafety?.()?.singleHeavyTask !== false && this.heavyActive() >= 1) {
              g = { ok: false, guard: "singleHeavyTask", reason: "anti-lockup: a heavy task is already running (singleHeavyTask = 1 at a time)" };
            }
          }
          if (g?.ok !== false) {
            const mode = this.mode(threadId);
            if (mode === "readonly" || (mode === "review" && !approved)) {
              release(); blocked(item, workerId, "Conversation permission changed before dispatch"); return;
            }
            // v1.2.5 Wave 3: parallel writable bees each get their own git worktree (hmd/<workerId>)
            const writes = !(manual ? item.readOnly === true : (item.readOnly === true || Boolean(pick.provider?.readOnly)));
            if (writes && iso.wants(item)) {
              try { worktree = await this.worktrees.create(project.path, workerId); } catch { worktree = null; }
              if (worktree) this.safeUpsertWorker({ id: workerId, worktree: { branch: worktree.branch, path: worktree.path, base: worktree.base, projectId: project.id || null, createdAt: worktree.createdAt } });
              if (this.store.getProtocol() === "end_now") { release(); blocked(item, workerId, "protocol end_now: no new work"); return; }
            }
            if (heavy) this.heavyWorkers.add(workerId); // reserve the heavy slot before the lock is released
            this.lastLaunchAt = Date.now();
            this.queuedIds.delete(workerId);
            launch = this.launchWorker(item, pick, { workerId, threadId, project, manual, heavy, worktree });
            break;
          }
        } finally { unlock(); }
        // Anti-lockup guard: give the slot back (others may still run) and wait for pressure to drop.
        release(); release = null;
        if (Date.now() - t0 >= this.guardMaxWaitMs) { blocked(item, workerId, `${g.reason} - gave up after ${Math.round(this.guardMaxWaitMs / 1000)} s`); return; }
        if (announced !== g.guard) { announced = g.guard; this.emit("orchestrator", { threadId, phase: "guard_wait", workerId, guard: g.guard, reason: g.reason }); }
        try { await this.waitForGuard({ workerId, guard: g.guard }); } catch (e) { done(); blocked(item, workerId, `not started: ${e.message}`); return; }
      }
      // every early return above already ran done(); a launched bee is no longer queued
      this.cancelledIds.delete(workerId);
      try {
        let res = await launch;
        // v1.2.2 steering: an interrupt (process already stopped) or queued follow-up relaunches the SAME bee on the
        // same provider, resuming its CLI session when one was reported, while it still holds its worker slot.
        for (let step; (step = this.takeSteer(workerId));) {
          if (this.store.getProtocol() === "end_now") break;
          this.emit("orchestrator", { threadId, phase: "steer_run", workerId, mode: step.kind });
          res = await this.runSteered(item, pick, { workerId, threadId, project, manual, heavy, previous: res, step, worktree });
        }
        results.push({ item, workerId, providerId: pick.providerId, reason: pick.reason, ...res, ...(worktree ? { worktree: { branch: worktree.branch } } : {}) });
      } finally { release(); this.followups.delete(workerId); this.interrupts.delete(workerId); }
    };
    const protocol = this.store.getProtocol();
    if (protocol === "full_tilt") {
      // Parallel, but never more than maxParallelWorkers at once (the slot pool queues the rest).
      await Promise.all(items.map((it, i) => runOne(it, i)));
    } else {
      for (let i = 0; i < items.length; i++) {
        await runOne(items[i], i); // sequential: protocol re-checked before each start
      }
    }
    if (begun) {
      let cp = null;
      try {
        const turnIndex = Math.max(0, this.store.getMessages(threadId).filter((m) => m.role === "user").length - 1);
        cp = await this.checkpoints.end(begun, { turnIndex, projectId: project?.id || null });
        if (cp) pushCheckpoint(this.store, threadId, cp);
      } catch (e) { cp = null; this.emit("error", { threadId, error: `checkpoint not saved: ${String(e?.message || e)}` }); }
      if (cp) {
        results.checkpoint = cp;
        this.emit("checkpoint", { threadId, checkpointId: cp.checkpointId, filesChanged: cp.filesChanged });
      }
    }
    return results;
  }

  /** v1.2.5 Wave 3: tie a turn's checkpoint to the message that shows its "↩ Undo changes" / "View turn diff" pills. */
  linkCheckpoint(threadId, cp, msg) {
    if (!cp || !msg?.id) return;
    try { patchCheckpoint(this.store, threadId, cp.checkpointId, { msgId: msg.id }); } catch { /* the pill still works via meta */ }
  }

  reviewPrompt({ context, userText, results }) {
    const parts = [context, "", "## Original request", userText, "", "## Worker results (review these)"];
    for (const r of results) {
      const body = String(r.text || "");
      const shown = body.length > this.reviewCharLimit ? `${body.slice(0, this.reviewCharLimit)}\n…[${body.length - this.reviewCharLimit} more chars stored in full on the worker record ${r.workerId}]` : body;
      parts.push(`### ${r.workerId} · ${r.providerId || "none"} · ${r.blocked ? "BLOCKED" : (r.ok ? "ok" : (r.stopped ? "stopped" : "failed"))}`, `Task: ${r.item.task}`, r.blocked ? `Reason: ${r.reason}` : shown, "");
    }
    parts.push("Review the work. Dispatch follow-up fixes only if needed.", QUEEN_FORMAT, "", REVIEW_SCORES_FORMAT);
    return parts.join("\n");
  }

  applyOps(project, plannedOps, threadId) {
    if (!project?.plannedPath || !plannedOps?.ops?.length) return null;
    const r = applyPlannedOps(project.plannedPath, plannedOps);
    this.emit("planned", { threadId, ...r });
    return r;
  }

  mode(threadId) {
    return this.store.getThread?.(threadId)?.permissionMode || this.store.getSafety?.()?.defaultPermissionMode || "turbo";
  }

  pause(threadId, plan) {
    if (this.store.getThread(threadId).pendingApproval) throw new Error("Resolve the existing approval first");
    const pendingApproval = { ...plan, id: randomUUID(), createdAt: Date.now() };
    this.store.updateThread(threadId, { pendingApproval });
    this.emit("approval", { threadId, pendingApproval });
    this.emit("orchestrator", { threadId, phase: "done" });
    return { ok: true, dispatched: 0, pendingApproval };
  }

  async decide(threadId, decision, id) {
    this.markBusy(threadId, 1);
    try { return await this.decideTurn(threadId, decision, id); }
    finally { this.markBusy(threadId, -1); this.drainQueue(threadId); }
  }

  async decideTurn(threadId, decision, id) {
    const thread = this.store.getThread(threadId);
    const plan = thread?.pendingApproval;
    if (!["approve", "reject"].includes(decision)) throw new Error("invalid approval decision");
    if (!plan || (id && plan.id !== id)) throw new Error("approval is no longer pending");
    if (decision === "approve" && (this.mode(threadId) === "readonly" || this.store.getProtocol() === "end_now"))
      throw new Error("Dispatch is disabled");
    this.store.updateThread(threadId, { pendingApproval: null });
    this.store.addMessage(threadId, { role: "system", text: decision === "approve" ? "Plan approved." : "Plan rejected." });
    if (decision === "reject") return { ok: true, dispatched: 0 };
    const project = this.projectFor(thread);
    this.applyOps(project, plan.plannedOps, threadId);
    if (!plan.items.length) return { ok: true, dispatched: 0 };
    const results = await this.runWorkers({ threadId, project, items: plan.items, manual: plan.manual, approved: true });
    return this.finish(threadId, project, results, plan.userText, plan.context, plan.research);
  }

  /**
   * v1.2.5: the project whose real folder the Queen and workers run in. A thread bound to a project uses that project;
   * an unbound thread falls back to the active project (the same rule as Draft to notes.md), so the Queen always gets
   * the exact active project path as cwd instead of none.
   */
  projectFor(thread) {
    const byId = (id) => (id ? this.store.getProject?.(id) || null : null);
    if (thread?.projectId) return byId(thread.projectId);
    // v1.2.5: an imported CLI chat with no project runs in the folder it was recorded in (when that still exists), so
    // a resumed Claude Code / Codex session finds its own session files and the right workspace.
    const cwd = typeof thread?.importedCwd === "string" ? thread.importedCwd : "";
    if (cwd && path.isAbsolute(cwd)) {
      let isDir = false;
      try { isDir = fs.statSync(cwd).isDirectory(); } catch { isDir = false; }
      if (isDir) return { id: null, name: path.basename(cwd) || cwd, path: cwd, importedCwd: true };
    }
    return byId(this.store.state?.activeProjectId);
  }

  /** v1.2.5: compact read-only workspace thread index lines for the Queen context (metadata only). */
  threadIndex(activeThreadId) {
    try {
      const st = this.store.state || {};
      return buildThreadIndex({
        threads: st.threads || [], projects: st.projects || [], activeThreadId,
        messageCount: (id) => (st.messages?.[id] || []).length,
        scrub: typeof this.scrub === "function" ? this.scrub : (x) => x,
      });
    } catch { return []; }
  }

  /**
   * Entry point for a user chat message. v1.2.5: the thread is marked busy for the whole Queen turn (plan, workers,
   * review), and the next queued message is dispatched as soon as it finishes.
   */
  async handleMessage(threadId, text, options = {}) {
    if (options.draftToNotes === true) return this.handleMessageTurn(threadId, text, options);
    this.markBusy(threadId, 1);
    try { return await this.handleMessageTurn(threadId, text, options); }
    finally { this.markBusy(threadId, -1); this.drainQueue(threadId); }
  }

  async handleMessageTurn(threadId, text, options = {}) {
    const thread = this.store.getThread(threadId);
    if (!thread) throw new Error("unknown thread");
    const project = this.projectFor(thread);
    if (thread.pendingApproval) throw new Error("Resolve the pending plan first");
    if (options.draftToNotes === true) return this.draftToNotes(threadId, text);
    const slash = parseSlash(text);
    // v1.2: `/<skill-name> <rest>` loads that enabled skill's SKILL.md into the Queen / worker prompt.
    let skill = null;
    if (slash.skillCandidate && this.resolveSkill) {
      try { skill = (await this.resolveSkill(slash.skillCandidate, { project })) || null; } catch { skill = null; }
      if (skill) slash.text = slash.skillText || "";
    }
    // v1.2.14: 🌐 Web search / 🔬 Deep research give this message's read-only Claude runs (the Queen, read-only bees,
    // read-only Direct chats) the WebSearch + WebFetch tools. Before, the toggles only added a sentence to the prompt.
    const web = options.webSearch === true || options.deepResearch === true;
    if (options.webSearch === true) slash.text += "\n\nWeb access is ON for this message. If you have the WebSearch and WebFetch tools, use them yourself for quick lookups; use web-capable providers (taskType web_research) for larger research. Verify claims against sources and cite them.";
    if (options.deepResearch === true) slash.text += "\n\nConduct a thorough read-only research synthesis from multiple angles. Compare sources, uncertainties and conclusions.";
    let extSummary = [];
    try { extSummary = (await this.getExtensions?.({ project }))?.summary || []; } catch { extSummary = []; }
    const workerBrief = [
      options.deepResearch === true ? "Research only. Compare multiple angles and synthesize findings without editing files." : "",
      options.webSearch === true ? "Use web search where available. Cite the sources you verify." : "",
      skill?.body ? `## Skill /${skill.slug} (follow these instructions)\n${skill.body}` : "",
      extSummary.length ? `## Skills & rules\n${extSummary.join("\n")}` : "",
    ].filter(Boolean).join("\n\n");
    const withBrief = (items) => (workerBrief || web ? items.map((it) => ({ ...it, ...(workerBrief ? { brief: workerBrief } : {}), ...(web ? { web: true } : {}) })) : items);
    this.emit("orchestrator", { threadId, phase: "start", slash: slash.slash, skill: skill ? skill.slug : null });

    // v1.2.2: before Queen Bee reads this thread, compact older turns once it reached the auto-compact limit.
    if (!(slash.provider && !slash.queen && this.mode(threadId) === "turbo" && !options.deepResearch)) await this.maybeAutoCompact(threadId, project);
    // v1.2.6 Direct model chat: a pinned thread.directModel answers straight from its CLI (zero Queen Bee tokens). A
    // one-shot /x slash typed on this message still wins for this message only (thread.directModel is untouched).
    // Scheduled (unattended) runs and forceQueen hand-offs never take the direct path: they always follow the Hive
    // path, so the SAVE lock, Queen review and the "Allow SAVE override" tick stay in force.
    const pinned = this.store.getThread(threadId)?.directModel;
    if (pinned?.providerId && !slash.provider && options.scheduled !== true && options.forceQueen !== true) {
      return this.runDirect(threadId, { project, text: slash.text, effort: slash.effort, brief: workerBrief, readOnly: options.deepResearch === true, web });
    }
    const telemetry = await this.getTelemetry();
    const ctxFor = async ({ resuming = false } = {}) => {
      let hardware = null;
      try { hardware = (await this.getHardware?.()) || null; } catch { hardware = null; }
      return buildQueenContext({
        protocol: this.store.getProtocol(), routerState: await this.routerState(), telemetry, project, thread,
        messages: this.store.getMessages(threadId), board: this.store.sharedBoard?.() || null, hardware,
        extensions: extSummary, skill, threadIndex: this.threadIndex(threadId), resuming,
      });
    };
    // v1.2.5: the prompt is built per attempt: a resumed CLI session gets no pasted history, a fresh one the handoff.
    let lastContext = null;
    const queenPrompt = (tail) => async ({ resuming }) => { lastContext = await ctxFor({ resuming }); return `${lastContext}\n\n${tail}`; };
    const unavailable = (q) => (q.stopped ? "Queen Bee stopped — switching to your next message." : `Queen Bee unavailable: ${q.error || "run failed"}`);

    let results = [];
    if (this.mode(threadId) === "readonly" || (this.store.getProtocol() === "end_now" && !(slash.provider && !slash.queen))) {
      // END NOW: the Queen may still answer read-only questions, but nothing is dispatched and planned.md is untouched.
      const q = await this.runQueen({ threadId, project, web, effort: slash.effort || "high", buildPrompt: queenPrompt(`## ${this.store.getProtocol() === "end_now" ? "END NOW is active" : "Read-only analysis"}\nAll workers are stopped. Answer the user read-only. Do not plan or dispatch any work (any DISPATCH_PLAN is ignored).\n\n## New message from the user\n${slash.text}\n\n${QUEEN_FORMAT}`) });
      if (!q.ok && !q.text) {
        const msg = this.store.addMessage(threadId, { role: "system", text: unavailable(q) });
        this.emit("orchestrator", { threadId, phase: "done", ok: false, reason: "end_now" });
        return { ok: false, error: q.error, messageId: msg.id, readOnly: true };
      }
      const parsed = parseQueenOutput(q.text);
      this.store.addMessage(threadId, { role: "queen", text: (parsed.reply || q.text) + (this.mode(threadId) === "readonly" ? "\n\nRead-Only mode active — no edits or workers dispatched." : ""), meta: { providerId: q.providerId, raw: q.text, dispatch: [], readOnly: true, ignoredDispatch: parsed.dispatch.length, ...(q.session ? { cliSession: q.session } : {}), ...queenActivityMeta(q) }, usage: q.usage });
      this.emit("orchestrator", { threadId, phase: "done", ok: true, reason: this.mode(threadId) === "readonly" ? "readonly" : "end_now" });
      return { ok: true, dispatched: 0, readOnly: true, ignoredDispatch: parsed.dispatch.length };
    }
    if (slash.provider && !slash.queen && this.mode(threadId) === "turbo" && !options.deepResearch) {
      // Manual shortcut: dispatch straight to the named worker (SAVE overridden for this one task).
      // `/f` (and every other provider shortcut) spawns an EDITABLE worker: readOnly is explicitly false.
      const taskType = slash.provider === "qwen" || slash.provider === "local" ? "read_heavy" : "code";
      const effort = slash.effort || (slash.provider === "fable" ? "high" : null);
      results = await this.runWorkers({ threadId, items: withBrief([{ task: slash.text, taskType, provider: slash.provider, effort, readOnly: false }]), project, manual: true });
    } else {
      const q = await this.runQueen({ threadId, project, web, effort: slash.effort || "high", buildPrompt: queenPrompt(`## New message from the user\n${slash.text}\n\n${QUEEN_FORMAT}`) });
      const context = lastContext || await ctxFor();
      if (!q.ok && !q.text) {
        const msg = this.store.addMessage(threadId, { role: "system", text: unavailable(q) });
        this.emit("orchestrator", { threadId, phase: "done", ok: false });
        return { ok: false, error: q.error, messageId: msg.id };
      }
      const parsed = parseQueenOutput(q.text);
      this.store.addMessage(threadId, { role: "queen", text: parsed.reply || q.text, meta: { providerId: q.providerId, raw: q.text, dispatch: parsed.dispatch, ...(q.session ? { cliSession: q.session } : {}), ...queenActivityMeta(q) }, usage: q.usage });
      if (this.mode(threadId) === "readonly") {
        this.store.addMessage(threadId, { role: "system", text: "Read-Only mode active — no edits or workers dispatched." });
        this.emit("orchestrator", { threadId, phase: "done" });
        return { ok: true, dispatched: 0, readOnly: true };
      }
      const items = withBrief(parsed.dispatch).map(item => ({
        ...item, provider: slash.provider || item.provider, effort: slash.effort || item.effort,
        readOnly: options.deepResearch === true || item.readOnly
      }));
      if (options.deepResearch) parsed.plannedOps = null;
      if (this.mode(threadId) === "review" && (items.length || parsed.plannedOps?.ops?.length)) {
        return this.pause(threadId, { items, plannedOps: parsed.plannedOps, manual: Boolean(slash.provider),
          context, research: options.deepResearch === true, userText: slash.text, summary: parsed.reply || "Review the proposed work." });
      }
      if (parsed.plannedOps) this.applyOps(project, parsed.plannedOps, threadId);
      if (!parsed.dispatch.length) {
        this.emit("orchestrator", { threadId, phase: "done", ok: true });
        return { ok: true, dispatched: 0 };
      }
      results = await this.runWorkers({ threadId, items, project });
    }

    return this.finish(threadId, project, results, slash.text, await ctxFor(), options.deepResearch === true);
  }

  // ------------------------------------------------ v1.2.6 Direct model chat (per-thread pinned CLI + model)

  /** Did a Direct model reply land after the Queen's last reply in this thread? (Then her native session is stale.) */
  directTurnsSinceQueen(threadId) {
    const list = this.store.getMessages?.(threadId) || [];
    for (let i = list.length - 1; i >= 0; i--) {
      const m = list[i];
      if (m?.role === "queen") return false;
      if (m?.meta?.direct === true) return true;
    }
    return false;
  }

  /**
   * The native session a Direct turn on `runner` may resume: only when the thread's latest assistant reply came from
   * that same direct session (cliSessions["direct:<runner>"]), or - for an imported Claude Code / Codex chat nobody has
   * answered in Hivemind yet - the imported chat's own session. Anything in between (Queen / Hive / another CLI) means a
   * fresh session with the pasted recent history instead, so no CLI ever resumes another CLI's session id.
   */
  directResumeId(threadId, runner) {
    const key = directSessionKey(runner);
    if (!key || typeof this.store.cliSessionFor !== "function") return null;
    const list = this.store.getMessages?.(threadId) || [];
    let last = null;
    for (let i = list.length - 1; i >= 0; i--) { const m = list[i]; if (m && m.role !== "user" && m.role !== "system") { last = m; break; } }
    if (last?.meta?.direct === true) return last.meta.directSession === key ? this.store.cliSessionFor(threadId, key) : null;
    const t = this.store.getThread(threadId);
    if ((!last || last.meta?.imported === true) && t?.importedFrom === runner && typeof t.resumeSessionId === "string" && SESSION_ID_RE.test(t.resumeSessionId)) return t.resumeSessionId;
    return null;
  }

  /** Prompt for a Direct model turn (a resumed native session gets only the new message, a fresh one the handoff). */
  directPrompt(threadId, { resuming = false, project = null, readOnly = false, text = "", brief = "", label = "" } = {}) {
    const lines = [];
    if (!resuming) {
      lines.push(`You are ${label || "the selected model"}, chatting directly with the user in Hivemind Desktop (Direct model chat: no Queen Bee orchestration, answer the user yourself).`);
      lines.push(project?.path ? `Project: ${project.name} (${project.path}) - this folder is your working directory.` : "No project folder is selected.");
    }
    if (readOnly) lines.push("Permissions: READ-ONLY for this turn - do not edit files or run mutating commands; answer and analyse only.");
    else if (!resuming) lines.push("Permissions: Turbo - you may read and edit files in the project folder.");
    if (brief) lines.push("", brief);
    if (!resuming) {
      const all = this.store.getMessages(threadId) || [];
      const prior = all.length && all[all.length - 1]?.role === "user" ? all.slice(0, -1) : all;
      const hist = prior.slice(-20);
      if (hist.length) {
        lines.push("", "## Recent thread history (handoff)");
        for (const m of hist) lines.push(`[${m.role}${m.meta?.modelLabel ? ` · ${oneLine(m.meta.modelLabel, 60)}` : ""}] ${String(m.text || "").slice(0, 4000)}`);
      }
      lines.push("", "## New message from the user");
    }
    lines.push(text);
    return lines.join("\n");
  }

  /**
   * One Direct model turn: the thread's pinned { providerId, model, effort } answers straight from its CLI / local
   * server. Zero Queen Bee calls; SAVE is overridden (the user picked this model). Still honors END NOW, the worker
   * slot pool + hardware guards, the thread's permission mode (anything but Turbo runs read-only, so read-only Claude
   * runs get the strict empty MCP config), per-turn checkpoints, real usage + duration and native --resume continuity.
   * The run is a visible `role: "direct"` bee (Bees panel: Buzzing Now, Stop ■).
   */
  async runDirect(threadId, { project = null, text = "", effort = null, brief = "", readOnly: forceReadOnly = false, web = false } = {}) {
    const dm = this.store.getThread(threadId)?.directModel || null;
    const label = dm?.label || dm?.model || dm?.providerId || "Direct model";
    this.emit("orchestrator", { threadId, phase: "start", direct: true, providerId: dm?.providerId || null, model: dm?.model ?? null });
    const stop = (msgText, reason) => {
      const msg = this.store.addMessage(threadId, { role: "system", text: msgText, meta: { direct: true, providerId: dm?.providerId || null, modelLabel: label } });
      this.emit("orchestrator", { threadId, phase: "done", ok: false, direct: true, reason });
      return { ok: false, direct: true, error: msgText, reason, messageId: msg.id };
    };
    if (!dm?.providerId) return stop("No Direct model is pinned on this thread.", "missing");
    if (this.store.getProtocol() === "end_now") return stop(`END NOW is active - ${label} was not started.`, "end_now");
    const st = await this.routerState();
    const provider = st.providers?.[dm.providerId];
    const entry = findCatalogModel(buildModelCatalog(st.providers), dm);
    if (!provider || !entry) return stop(`${label} is not available on this PC any more - pick another model or 👑 Queen Bee in the model menu.`, "missing");
    if (provider.available === false || provider.enabled === false) return stop(`${label} (${provider.label || provider.id}) is not installed, not reachable or switched off - pick another model or 👑 Queen Bee.`, "unavailable");
    const eff = entry.efforts.length ? [effort, dm.effort, entry.defaultEffort].find((e) => entry.efforts.includes(e)) || null : null;
    const runEffort = eff || "none"; // "none": no effort flag at all for models without an effort control
    const workerId = `direct_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const task = `Direct chat · ${label}`;
    const record = { direct: true, modelLabel: label, cli: entry.cli };
    const model = dm.model || provider.model || "";
    const modeNow = () => this.mode(threadId);
    this.queuedIds.add(workerId);
    this.safeUpsertWorker({ id: workerId, threadId, role: "direct", providerId: provider.id, model, task, effort: eff, readOnly: forceReadOnly || modeNow() !== "turbo", status: "queued", queuedAt: Date.now(), ...record });
    const t0 = Date.now();
    let release = null;
    const blocked = (reason) => {
      this.queuedIds.delete(workerId); this.cancelledIds.delete(workerId);
      this.safeUpsertWorker({ id: workerId, status: "blocked", error: reason, endedAt: Date.now() });
      return stop(`${label} not started: ${reason}`, "blocked");
    };
    // Worker slot pool + hardware anti-lockup guards (same rules as Hive bees; no launch stagger for a live chat).
    for (;;) {
      if (this.cancelledIds.has(workerId)) return blocked("cancelled by user");
      try { release = await this.acquireWorkerSlot(workerId); } catch (e) { return blocked(e.message); }
      if (this.cancelledIds.has(workerId)) { release(); return blocked("cancelled by user"); }
      if (this.store.getProtocol() === "end_now") { release(); return blocked("protocol end_now: no new work"); }
      let g = { ok: true };
      if (this.checkGuards) {
        try { g = (await this.checkGuards({ isLocal: provider.tier === "local", isHeavy: false, heavyActive: this.heavyActive(), provider, item: { task, taskType: "code", direct: true } })) || { ok: true }; } catch { g = { ok: true }; }
      }
      if (this.store.getProtocol() === "end_now") { release(); return blocked("protocol end_now: no new work"); }
      if (g.ok !== false) break;
      release(); release = null;
      if (Date.now() - t0 >= this.guardMaxWaitMs) return blocked(`${g.reason} - gave up after ${Math.round(this.guardMaxWaitMs / 1000)} s`);
      this.safeUpsertWorker({ id: workerId, waitReason: g.reason || "hardware guard" });
      this.emit("orchestrator", { threadId, phase: "guard_wait", workerId, guard: g.guard, reason: g.reason, direct: true });
      try { await this.waitForGuard({ workerId, guard: g.guard }); } catch (e) { return blocked(e.message); }
    }
    this.queuedIds.delete(workerId); this.cancelledIds.delete(workerId);
    try {
      const mode = modeNow();
      const readOnly = forceReadOnly || mode !== "turbo";
      // Aider / OpenCode (generic runner) have no read-only switch: never launch them for a read-only turn.
      if (readOnly && provider.runner === "generic") {
        this.safeUpsertWorker({ id: workerId, status: "blocked", error: "read-only not supported", endedAt: Date.now() });
        return stop(`${label} does not support Read-Only / Request Review mode (it cannot be stopped from editing files) - it was not started. Switch this conversation to Turbo, or choose another model in the model menu.`, "readonly_unsupported");
      }
      let begun = null;
      if (!readOnly && this.checkpoints && project?.path) { try { begun = await this.checkpoints.begin(project.path); } catch { begun = null; } }
      const runner = provider.runner;
      const key = directSessionKey(runner);
      const stored = key ? this.directResumeId(threadId, runner) : null;
      const once = (resume) => {
        this.emit("orchestrator", { threadId, phase: "direct", workerId, providerId: provider.id, model, resumed: Boolean(resume) });
        const prompt = this.directPrompt(threadId, { resuming: Boolean(resume), project, readOnly, text, brief, label });
        return this.runProvider({ provider, model: dm.model || "", prompt, cwd: project?.path, effort: runEffort, readOnly, role: "direct", workerId, threadId, task, resume, record, web });
      };
      const t1 = Date.now();
      let res = await once(stored);
      let session = stored ? { runner, resumed: true } : null;
      if (stored && looksLikeResumeFailure(res)) {
        this.emit("orchestrator", { threadId, phase: "resume_fallback", providerId: provider.id, direct: true });
        this.forgetSession(threadId, key, stored);
        res = await once(null);
        session = { runner, resumed: false, fallback: true };
      }
      const durationMs = Date.now() - t1;
      if (key && res.sessionId && (res.ok || String(res.text || "").trim())) {
        try { this.store.setCliSession(threadId, key, res.sessionId); } catch (e) { this.emit("error", { threadId, error: `session id not saved: ${String(e?.message || e)}` }); }
        session = { ...(session || { runner, resumed: false }), sessionId: res.sessionId };
      }
      let cp = null;
      if (begun) {
        try {
          const turnIndex = Math.max(0, this.store.getMessages(threadId).filter((m) => m.role === "user").length - 1);
          cp = await this.checkpoints.end(begun, { turnIndex, projectId: project?.id || null });
          if (cp) pushCheckpoint(this.store, threadId, cp);
        } catch (e) { cp = null; this.emit("error", { threadId, error: `checkpoint not saved: ${String(e?.message || e)}` }); }
        if (cp) this.emit("checkpoint", { threadId, checkpointId: cp.checkpointId, filesChanged: cp.filesChanged });
      }
      const answer = String(res.text || "").trim()
        ? res.text
        : (res.stopped ? `${label} stopped.` : `${label} unavailable: ${res.error || String(res.stderr || "").trim().slice(-400) || "run failed"}`);
      const note = mode === "readonly" ? "\n\nRead-Only mode active - no edits." : (mode === "review" && readOnly && !forceReadOnly ? "\n\nRequest Review mode: Direct models answer read-only - switch to Turbo to let them edit." : "");
      const meta = {
        direct: true, directSession: key, workerId, providerId: provider.id, model, modelLabel: label, effort: eff,
        ok: Boolean(res.ok), stopped: Boolean(res.stopped), readOnly,
        ...(session ? { cliSession: session } : {}), ...queenActivityMeta({ durationMs, steps: res.steps }),
        ...(cp ? { checkpoint: { id: cp.checkpointId, filesChanged: cp.filesChanged } } : {}),
      };
      const msg = this.store.addMessage(threadId, { role: "worker", text: answer + note, meta, usage: res.usage });
      this.linkCheckpoint(threadId, cp, msg);
      this.emit("orchestrator", { threadId, phase: "done", ok: Boolean(res.ok), direct: true });
      return { ok: Boolean(res.ok), direct: true, providerId: provider.id, model, effort: eff, workerId, messageId: msg.id, stopped: Boolean(res.stopped), usage: res.usage || null, durationMs, ...(session ? { session } : {}), ...(cp ? { checkpoint: cp } : {}) };
    } finally { release?.(); }
  }

  /**
   * v1.2.5 Review Council scorecards: put the Queen's verdict / score for every reviewed worker on its worker record
   * (Board & Graph inspector). Workers the Queen did not score explicitly get a verdict derived from the review
   * (approve when it finished and no follow-up was dispatched, otherwise revise) with no numeric score.
   */
  recordReviews(results, parsed, reviewerSeat) {
    if (typeof this.store.recordReview !== "function") return [];
    const byId = new Map((parsed?.reviews || []).map((r) => [r.workerId, r]));
    const followUps = (parsed?.dispatch || []).length > 0;
    const at = Date.now(); const out = [];
    for (const r of results || []) {
      if (!r?.workerId || r.blocked) continue;
      const s = byId.get(r.workerId);
      const card = s
        ? { seat: reviewerSeat || "queen", score: s.score, verdict: s.verdict, notes: s.notes, reviewer: "Queen Bee", at }
        : { seat: reviewerSeat || "queen", score: null, verdict: r.ok && !followUps ? "approve" : "revise", notes: r.ok ? (followUps ? "Queen review dispatched follow-up work." : "Accepted in the Queen review.") : `Run ${r.stopped ? "stopped" : "failed"}; needs rework.`, reviewer: "Queen Bee", at };
      try { const rec = this.store.recordReview(r.workerId, card); if (rec) out.push(r.workerId); } catch (e) { this.emit("error", { workerId: r.workerId, error: `review not saved: ${String(e?.message || e)}` }); }
    }
    return out;
  }

  async finish(threadId, project, results, userText, context, research = false) {
    for (const r of results) {
      this.store.addMessage(threadId, { role: "worker", text: r.blocked ? `Blocked: ${r.reason}` : (r.text || r.error || ""), meta: { workerId: r.workerId, providerId: r.providerId || null, ok: Boolean(r.ok), stopped: Boolean(r.stopped), blocked: Boolean(r.blocked), ...(r.worktree ? { worktree: r.worktree } : {}) }, usage: r.usage });
    }
    // v1.2.5 Wave 3: the turn's file changes (checkpoint) ride on the turn's final assistant message
    const cp = results?.checkpoint || null;
    const cpMeta = cp ? { checkpoint: { id: cp.checkpointId, filesChanged: cp.filesChanged } } : {};
    const cpNote = () => {
      if (!cp) return;
      const msg = this.store.addMessage(threadId, { role: "system", text: `This turn changed ${cp.filesChanged} file(s).`, meta: cpMeta });
      this.linkCheckpoint(threadId, cp, msg);
    };

    // Mandatory Queen review after workers finish (skipped only under end_now).
    if (this.store.getProtocol() === "end_now") {
      cpNote();
      this.emit("orchestrator", { threadId, phase: "done", ok: false, reason: "end_now" });
      return { ok: false, dispatched: results.length, reviewed: false, reason: "end_now" };
    }
    this.emit("orchestrator", { threadId, phase: "review" });
    const rv = await this.runQueen({ threadId, project, prompt: this.reviewPrompt({ context, userText, results }) });
    if (rv.text) {
      const parsed = parseQueenOutput(rv.text);
      const reviewMsg = this.store.addMessage(threadId, { role: "queen", text: parsed.reply || rv.text, meta: { providerId: rv.providerId, review: true, raw: rv.text, dispatch: parsed.dispatch, ...(rv.session ? { cliSession: rv.session } : {}), ...queenActivityMeta(rv), ...cpMeta }, usage: rv.usage });
      this.linkCheckpoint(threadId, cp, reviewMsg);
      this.recordReviews(results, parsed, rv.providerId);
      if (!research && parsed.plannedOps?.ops?.length && this.mode(threadId) !== "readonly") {
        if (this.mode(threadId) === "review") return this.pause(threadId, { items: [], plannedOps: parsed.plannedOps, summary: "Approve Queen’s plan updates." });
        this.applyOps(project, parsed.plannedOps, threadId);
      }
    } else {
      const m = this.store.addMessage(threadId, { role: "system", text: `Queen review unavailable: ${rv.error || "run failed"}`, meta: cpMeta });
      this.linkCheckpoint(threadId, cp, m);
    }
    this.emit("orchestrator", { threadId, phase: "done", ok: true });
    return { ok: true, dispatched: results.length, reviewed: Boolean(rv.text) };
  }
}

/** v1.2.5 Wave 3: prompt note for a bee running in its own isolated git worktree. */
export function worktreeNote(wt) {
  return `Isolated git worktree: you work in ${wt.cwd} on branch ${wt.branch} (forked from ${wt.base || "HEAD"}). Edit files only here; other bees run in their own worktrees. Do not commit, push or switch branches — the user reviews and merges your changes from Hivemind.`;
}

export { CHEAP_TASKS, CODE_TASKS };
