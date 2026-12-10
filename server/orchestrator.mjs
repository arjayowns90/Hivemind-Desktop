// Direct Queen Bee orchestrator: Queen (read-only) plans -> code-enforced routing -> workers -> mandatory Queen review.
import { randomUUID } from "node:crypto";
import { parseSlash, pickForTask, protocolAllowsStart, isExhausted, isConsumerClaude, workerCap, TASK_TYPES, CHEAP_TASKS, CODE_TASKS } from "./router.mjs";
import { applyPlannedOps } from "./state_store.mjs";
import { formatHardwareContext, isHeavyItem } from "./hardware.mjs";
import { computeThreadContext, compactMessages } from "./context_meter.mjs";
import { appendNote, formatNoteEntry, notesStatus } from "./notes_relay.mjs";

/** v1.2.2 Direct Bee Steering modes (POST /api/workers/:id/steer). */
export const STEER_MODES = Object.freeze(["append", "followup", "interrupt"]);
export const STEER_TEXT_MAX = 8000;
const QUEUED_STATUSES = ["queued", "starting"];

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

/** Build the Queen Bee's live context frame. */
export function buildQueenContext({ protocol, routerState, telemetry, project, thread, messages = [], board = null, hardware = null, maxHistory = 20, extensions = null, skill = null }) {
  const lines = [];
  lines.push("# Hivemind Desktop — Queen Bee context");
  lines.push(`Protocol: ${protocol}`);
  if (project) lines.push(`Active project: ${project.name} (${project.path})${project.plannedPath ? ` · plan: ${project.plannedPath}` : ""}`);
  if (thread) lines.push(`Thread: ${thread.title}`);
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
  const hist = messages.slice(-maxHistory);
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
  const reply = sectionAfter(s, "REPLY_TO_USER", ["DISPATCH_PLAN", "PLANNED_OPS"]);
  const planSeg = sectionAfter(s, "DISPATCH_PLAN", ["PLANNED_OPS", "REPLY_TO_USER"]);
  const opsSeg = sectionAfter(s, "PLANNED_OPS", ["DISPATCH_PLAN", "REPLY_TO_USER"]);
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
  return { structured, reply: reply ?? (structured ? "" : s.trim()), dispatch, plannedOps };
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
  constructor({ store, getRouterState, getTelemetry = async () => null, runners, emit = () => {}, reviewCharLimit = 60_000, checkGuards = null, getHardware = null, guardRetryMs = 3000, guardMaxWaitMs = 30 * 60_000, launchStaggerMs = DEFAULT_LAUNCH_STAGGER_MS, scrub = null, getExtensions = null, resolveSkill = null, getContextInputs = null }) {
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
    const results = await this.runWorkers({ threadId, project, items: [{ task, taskType, provider: slash.provider, effort: slash.effort || "low", readOnly: true }], manual: true, approved: true });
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
  async runProvider({ provider, prompt, cwd, effort, readOnly, role, workerId, threadId, task, heavy = false, resume = null }) {
    if (role === "worker") this.activeWorkers.add(workerId);
    if (role === "worker" && heavy) this.heavyWorkers.add(workerId);
    try {
      this.safeUpsertWorker({ id: workerId, threadId, providerId: provider.id, model: provider.model, role, task, readOnly: Boolean(readOnly), effort: effort || null, status: "working", startedAt: Date.now() });
      let handle;
      try {
        handle = this.runners.startRun({
          provider, prompt, cwd, effort, readOnly, ...(resume ? { resume } : {}),
          onEvent: (ev) => this.emit("worker_event", { workerId, threadId, providerId: provider.id, event: scrubDeep(ev, this.scrub) }),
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
      if (role === "worker") this.wakeGuardWaiters(); // a finished worker may free RAM / GPU / the heavy slot
    }
  }

  async runQueen({ threadId, prompt, project, effort = "high", manualProvider = null }) {
    const st = await this.routerState();
    const pick = pickForTask("queen", st, { manual: manualProvider }); // allowed under end_now: the Queen is read-only
    if (!pick.ok) return { ok: false, error: pick.reason };
    const id = `queen_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    this.emit("orchestrator", { threadId, phase: "queen", providerId: pick.providerId });
    const res = await this.runProvider({ provider: pick.provider, prompt, cwd: project?.path, effort, readOnly: true, role: "queen", workerId: id, threadId, task: "queen" });
    return { ...res, providerId: pick.providerId };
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
  launchWorker(item, pick, { workerId, threadId, project, manual, heavy }) {
    const prompt = [
      project ? `Project: ${project.name} at ${project.path}` : "",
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
    return this.runProvider({ provider: pick.provider, prompt, cwd: project?.path, effort: item.effort, readOnly, role: "worker", workerId, threadId, task: item.task, heavy });
  }

  /** Relaunch a bee with a steering note (interrupt / follow-up). */
  runSteered(item, pick, { workerId, threadId, project, manual, heavy, previous, step }) {
    const resume = previous?.sessionId || null;
    const prior = String(previous?.text || "").trim();
    const header = step.kind === "interrupt" ? "## The user interrupted you with new steering — apply it now" : "## Follow-up from the user (your previous step finished)";
    const prompt = resume
      ? [header, step.text].join("\n")
      : [
        project ? `Project: ${project.name} at ${project.path}` : "", `Task type: ${item.taskType}`, "",
        item.brief ? `\n${item.brief}\n` : "", item.task, "",
        prior ? `## Your previous output (last 4000 chars)\n${prior.slice(-4000)}\n` : "",
        header, step.text,
      ].filter((x) => x !== "").join("\n");
    const readOnly = manual ? item.readOnly === true : (item.readOnly === true || Boolean(pick.provider?.readOnly));
    if (heavy) this.heavyWorkers.add(workerId);
    this.safeUpsertWorker({ id: workerId, endedAt: null, error: null, followups: this.followups.get(workerId)?.length || 0, lastSteer: step.kind });
    return this.runProvider({ provider: pick.provider, prompt, cwd: project?.path, effort: item.effort, readOnly, role: "worker", workerId, threadId, task: item.task, heavy, resume });
  }

  async runWorkers({ threadId, items, project, manual = false, approved = false, rework = false }) {
    const results = [];
    const blocked = (item, workerId, reason) => {
      this.queuedIds.delete(workerId); this.cancelledIds.delete(workerId); this.steerNotes.delete(workerId);
      this.safeUpsertWorker({ id: workerId, threadId, task: item.task, taskType: item.taskType, status: "blocked", error: reason });
      results.push({ item, workerId, ok: false, blocked: true, reason });
    };
    const runOne = async (item, idx) => {
      const workerId = `w_${Date.now().toString(36)}_${idx}_${Math.random().toString(36).slice(2, 6)}`;
      const heavy = isHeavyItem(item);
      const t0 = Date.now(); let announced = null; let launch = null;
      let release; let pick;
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
            if (heavy) this.heavyWorkers.add(workerId); // reserve the heavy slot before the lock is released
            this.lastLaunchAt = Date.now();
            this.queuedIds.delete(workerId);
            launch = this.launchWorker(item, pick, { workerId, threadId, project, manual, heavy });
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
          res = await this.runSteered(item, pick, { workerId, threadId, project, manual, heavy, previous: res, step });
        }
        results.push({ item, workerId, providerId: pick.providerId, reason: pick.reason, ...res });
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
    return results;
  }

  reviewPrompt({ context, userText, results }) {
    const parts = [context, "", "## Original request", userText, "", "## Worker results (review these)"];
    for (const r of results) {
      const body = String(r.text || "");
      const shown = body.length > this.reviewCharLimit ? `${body.slice(0, this.reviewCharLimit)}\n…[${body.length - this.reviewCharLimit} more chars stored in full on the worker record ${r.workerId}]` : body;
      parts.push(`### ${r.workerId} · ${r.providerId || "none"} · ${r.blocked ? "BLOCKED" : (r.ok ? "ok" : (r.stopped ? "stopped" : "failed"))}`, `Task: ${r.item.task}`, r.blocked ? `Reason: ${r.reason}` : shown, "");
    }
    parts.push("Review the work. Dispatch follow-up fixes only if needed.", QUEEN_FORMAT);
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
    const thread = this.store.getThread(threadId);
    const plan = thread?.pendingApproval;
    if (!["approve", "reject"].includes(decision)) throw new Error("invalid approval decision");
    if (!plan || (id && plan.id !== id)) throw new Error("approval is no longer pending");
    if (decision === "approve" && (this.mode(threadId) === "readonly" || this.store.getProtocol() === "end_now"))
      throw new Error("Dispatch is disabled");
    this.store.updateThread(threadId, { pendingApproval: null });
    this.store.addMessage(threadId, { role: "system", text: decision === "approve" ? "Plan approved." : "Plan rejected." });
    if (decision === "reject") return { ok: true, dispatched: 0 };
    const project = this.store.getProject(thread.projectId);
    this.applyOps(project, plan.plannedOps, threadId);
    if (!plan.items.length) return { ok: true, dispatched: 0 };
    const results = await this.runWorkers({ threadId, project, items: plan.items, manual: plan.manual, approved: true });
    return this.finish(threadId, project, results, plan.userText, plan.context, plan.research);
  }

  /** Entry point for a user chat message. */
  async handleMessage(threadId, text, options = {}) {
    const thread = this.store.getThread(threadId);
    if (!thread) throw new Error("unknown thread");
    const project = thread.projectId ? this.store.getProject(thread.projectId) : null;
    if (thread.pendingApproval) throw new Error("Resolve the pending plan first");
    if (options.draftToNotes === true) return this.draftToNotes(threadId, text);
    const slash = parseSlash(text);
    // v1.2: `/<skill-name> <rest>` loads that enabled skill's SKILL.md into the Queen / worker prompt.
    let skill = null;
    if (slash.skillCandidate && this.resolveSkill) {
      try { skill = (await this.resolveSkill(slash.skillCandidate, { project })) || null; } catch { skill = null; }
      if (skill) slash.text = slash.skillText || "";
    }
    if (options.webSearch === true) slash.text += "\n\nUse web-capable providers for web_research. Verify claims against sources and cite them.";
    if (options.deepResearch === true) slash.text += "\n\nConduct a thorough read-only research synthesis from multiple angles. Compare sources, uncertainties and conclusions.";
    let extSummary = [];
    try { extSummary = (await this.getExtensions?.({ project }))?.summary || []; } catch { extSummary = []; }
    const workerBrief = [
      options.deepResearch === true ? "Research only. Compare multiple angles and synthesize findings without editing files." : "",
      options.webSearch === true ? "Use web search where available. Cite the sources you verify." : "",
      skill?.body ? `## Skill /${skill.slug} (follow these instructions)\n${skill.body}` : "",
      extSummary.length ? `## Skills & rules\n${extSummary.join("\n")}` : "",
    ].filter(Boolean).join("\n\n");
    const withBrief = (items) => (workerBrief ? items.map((it) => ({ ...it, brief: workerBrief })) : items);
    this.emit("orchestrator", { threadId, phase: "start", slash: slash.slash, skill: skill ? skill.slug : null });

    // v1.2.2: before Queen Bee reads this thread, compact older turns once it reached the auto-compact limit.
    if (!(slash.provider && !slash.queen && this.mode(threadId) === "turbo" && !options.deepResearch)) await this.maybeAutoCompact(threadId, project);
    const telemetry = await this.getTelemetry();
    const ctxFor = async () => {
      let hardware = null;
      try { hardware = (await this.getHardware?.()) || null; } catch { hardware = null; }
      return buildQueenContext({
        protocol: this.store.getProtocol(), routerState: await this.routerState(), telemetry, project, thread,
        messages: this.store.getMessages(threadId), board: this.store.sharedBoard?.() || null, hardware,
        extensions: extSummary, skill,
      });
    };

    let results = [];
    if (this.mode(threadId) === "readonly" || (this.store.getProtocol() === "end_now" && !(slash.provider && !slash.queen))) {
      // END NOW: the Queen may still answer read-only questions, but nothing is dispatched and planned.md is untouched.
      const context = await ctxFor();
      const q = await this.runQueen({ threadId, project, effort: slash.effort || "high", prompt: `${context}\n\n## ${this.store.getProtocol() === "end_now" ? "END NOW is active" : "Read-only analysis"}\nAll workers are stopped. Answer the user read-only. Do not plan or dispatch any work (any DISPATCH_PLAN is ignored).\n\n## New message from the user\n${slash.text}\n\n${QUEEN_FORMAT}` });
      if (!q.ok && !q.text) {
        const msg = this.store.addMessage(threadId, { role: "system", text: `Queen Bee unavailable: ${q.error || "run failed"}` });
        this.emit("orchestrator", { threadId, phase: "done", ok: false, reason: "end_now" });
        return { ok: false, error: q.error, messageId: msg.id, readOnly: true };
      }
      const parsed = parseQueenOutput(q.text);
      this.store.addMessage(threadId, { role: "queen", text: (parsed.reply || q.text) + (this.mode(threadId) === "readonly" ? "\n\nRead-Only mode active — no edits or workers dispatched." : ""), meta: { providerId: q.providerId, raw: q.text, dispatch: [], readOnly: true, ignoredDispatch: parsed.dispatch.length } });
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
      const context = await ctxFor();
      const q = await this.runQueen({ threadId, project, effort: slash.effort || "high", prompt: `${context}\n\n## New message from the user\n${slash.text}\n\n${QUEEN_FORMAT}` });
      if (!q.ok && !q.text) {
        const msg = this.store.addMessage(threadId, { role: "system", text: `Queen Bee unavailable: ${q.error || "run failed"}` });
        this.emit("orchestrator", { threadId, phase: "done", ok: false });
        return { ok: false, error: q.error, messageId: msg.id };
      }
      const parsed = parseQueenOutput(q.text);
      this.store.addMessage(threadId, { role: "queen", text: parsed.reply || q.text, meta: { providerId: q.providerId, raw: q.text, dispatch: parsed.dispatch } });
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

  async finish(threadId, project, results, userText, context, research = false) {
    for (const r of results) {
      this.store.addMessage(threadId, { role: "worker", text: r.blocked ? `Blocked: ${r.reason}` : (r.text || r.error || ""), meta: { workerId: r.workerId, providerId: r.providerId || null, ok: Boolean(r.ok), stopped: Boolean(r.stopped), blocked: Boolean(r.blocked) } });
    }

    // Mandatory Queen review after workers finish (skipped only under end_now).
    if (this.store.getProtocol() === "end_now") {
      this.emit("orchestrator", { threadId, phase: "done", ok: false, reason: "end_now" });
      return { ok: false, dispatched: results.length, reviewed: false, reason: "end_now" };
    }
    this.emit("orchestrator", { threadId, phase: "review" });
    const rv = await this.runQueen({ threadId, project, prompt: this.reviewPrompt({ context, userText, results }) });
    if (rv.text) {
      const parsed = parseQueenOutput(rv.text);
      this.store.addMessage(threadId, { role: "queen", text: parsed.reply || rv.text, meta: { providerId: rv.providerId, review: true, raw: rv.text, dispatch: parsed.dispatch } });
      if (!research && parsed.plannedOps?.ops?.length && this.mode(threadId) !== "readonly") {
        if (this.mode(threadId) === "review") return this.pause(threadId, { items: [], plannedOps: parsed.plannedOps, summary: "Approve Queen’s plan updates." });
        this.applyOps(project, parsed.plannedOps, threadId);
      }
    } else {
      this.store.addMessage(threadId, { role: "system", text: `Queen review unavailable: ${rv.error || "run failed"}` });
    }
    this.emit("orchestrator", { threadId, phase: "done", ok: true });
    return { ok: true, dispatched: results.length, reviewed: Boolean(rv.text) };
  }
}

export { CHEAP_TASKS, CODE_TASKS };
