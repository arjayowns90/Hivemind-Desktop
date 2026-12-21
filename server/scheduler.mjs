import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { writeJsonAtomic } from "./state_store.mjs";
import { parseSlash } from "./router.mjs";

/** v1.2.2: gap between scheduled tasks that came due in the same tick (e.g. missed while HMD was closed). */
export const DEFAULT_STAGGER_MS = 10_000;
/** v1.2.26 audit R3: a scheduled run that has not finished after this long is marked failed and stopped. */
export const DEFAULT_RUN_TIMEOUT_MS = 2 * 3600 * 1000;
/** v1.2.26 audit R3: how far ahead a cron expression is searched (covers every leap day). */
export const CRON_SCAN_YEARS = 8;

const daily = (timeHHMM) => ({ kind: "daily", timeHHMM });
const weekly = (dayOfWeek) => ({ kind: "weekly", dayOfWeek, timeHHMM: "09:00" });
export const templates = [
  ["Daily Repo Digest", "Summarize yesterday's commits, open diffs, and next priorities every morning.", daily("09:00")],
  ["Dependency & Security Check", "Audit packages and config for risky changes every week.", weekly(1)],
  ["Nightly Test Sweep", "Run the project test suite and flag regressions every night.", daily("23:00")],
  ["PR & Branch Cleanup", "List stale branches and uncommitted work every Friday.", weekly(5)],
  ["Docs & README Drift", "Check whether docs still match the latest code every Monday.", weekly(1)],
  ["Quota Reset Resume", "Check live usage windows and draft the next wave plan.", { kind: "interval", everyMinutes: 240 }],
].map(([title, prompt, schedule]) => ({ title, prompt, schedule }));

const TIMED_OUT = Symbol("timed out");

function requireValue(condition, message) {
  if (!condition) throw new Error(message);
}

function cronField(field, min, max) {
  const values = new Set();
  for (const part of field.split(",")) {
    const m = /^(?:\*(?:\/(\d+))?|(\d+)(?:-(\d+))?)$/.exec(part);
    requireValue(m, "Invalid cron field: " + part);
    const start = m[2] === undefined ? min : Number(m[2]);
    const end = m[2] === undefined ? max : Number(m[3] ?? m[2]);
    const step = Number(m[1] ?? 1);
    requireValue(start >= min && end <= max && start <= end && Number.isSafeInteger(step) && step > 0, "Invalid cron range or step: " + part);
    for (let i = start; i <= end; i += step) values.add(i);
  }
  return values;
}

export function computeNextRun(schedule, fromMs) {
  const s = schedule || {};
  if (s.kind === "once") {
    const at = Date.parse(s.runAt);
    requireValue(typeof s.runAt === "string" && Number.isFinite(at), "Enter a valid run date");
    return at > fromMs ? at : null;
  }
  if (s.kind === "interval") {
    requireValue(Number.isInteger(s.everyMinutes) && s.everyMinutes >= 5 && s.everyMinutes <= 10080, "Interval must be 5–10080 whole minutes");
    return fromMs + s.everyMinutes * 60000;
  }
  if (s.kind === "daily" || s.kind === "weekly") {
    requireValue(/^([01]\d|2[0-3]):[0-5]\d$/.test(s.timeHHMM), "Time must be HH:MM");
    const date = new Date(fromMs);
    const [h, m] = s.timeHHMM.split(":").map(Number);
    if (s.kind === "weekly") {
      requireValue(Number.isInteger(s.dayOfWeek) && s.dayOfWeek >= 0 && s.dayOfWeek <= 6, "Weekday must be 0–6");
      date.setDate(date.getDate() + (7 + s.dayOfWeek - date.getDay()) % 7);
    }
    date.setHours(h, m, 0, 0);
    if (+date <= fromMs) {
      date.setDate(date.getDate() + (s.kind === "weekly" ? 7 : 1));
      date.setHours(h, m, 0, 0);
    }
    return +date;
  }
  requireValue(s.kind === "cron", "Unknown schedule type");
  const fields = String(s.cron ?? "").trim().split(/\s+/);
  requireValue(fields.length === 5, "Cron requires five fields: minute hour day month weekday");
  const bounds = [[0,59],[0,23],[1,31],[1,12],[0,7]];
  const [minute, hour, dom, month, dow] = fields.map((f, i) => cronField(f, ...bounds[i]));
  if (dow.has(7)) dow.add(0);
  const bothRestricted = !fields[2].startsWith("*") && !fields[4].startsWith("*");
  // v1.2.26 audit R2: the cron scan walked real minutes and matched LOCAL wall-clock fields, so on a DST fall-back day
  // "30 1 * * *" matched both 01:30 EDT and 01:30 EST (fired twice), and on a spring-forward day "30 2 * * *" never
  // matched the skipped hour (fired 0 times). Now a repeated wall-clock minute is skipped and a wall-clock minute that
  // a forward jump skipped fires once at the first instant after the jump (vixie-cron semantics: only for jobs with a
  // fixed hour field; "*"/"*/n" hour jobs keep following real elapsed time).
  const fixedHour = !fields[1].startsWith("*");
  const matchUTC = (u) => { // u: Date whose UTC fields hold a local wall-clock time
    if (!minute.has(u.getUTCMinutes()) || !hour.has(u.getUTCHours()) || !month.has(1 + u.getUTCMonth())) return false;
    const a = dom.has(u.getUTCDate()), b = dow.has(u.getUTCDay());
    return bothRestricted ? a || b : a && b;
  };
  const wallOf = (ms) => ms - new Date(ms).getTimezoneOffset() * 60000;
  const d = new Date(), u = new Date();
  const first = (Math.floor(fromMs / 60000) + 1) * 60000;
  // v1.2.26 audit R3: scan DAYS first (up to CRON_SCAN_YEARS ahead: month / day-of-month / weekday on the local
  // calendar day), then walk minutes only inside a matching day. The old 366-day minute walk cost ~45 ms for an
  // impossible date ("0 0 30 2 *") and wrongly answered "no upcoming occurrence" for a leap day ("0 0 29 2 *").
  const dayMatches = (day) => {
    if (!month.has(1 + day.getMonth())) return false;
    const a = dom.has(day.getDate()), b = dow.has(day.getDay());
    return bothRestricted ? a || b : a && b;
  };
  const scanMinutes = (from, to) => { // the minute walk (with the DST rules) over real instants [from, to)
    let prevOff = new Date(from - 60000).getTimezoneOffset();
    for (let t = from; t < to; t += 60000) {
      d.setTime(t);
      const off = d.getTimezoneOffset();
      if (fixedHour && off < prevOff) { // clocks jumped forward right before t: wall minutes (wall(t) - gap, wall(t)) never existed
        const wall = t - off * 60000;
        for (let k = 1; k <= prevOff - off; k++) { u.setTime(wall - k * 60000); if (matchUTC(u)) return t; }
      }
      prevOff = off;
      u.setTime(t - off * 60000);
      if (!matchUTC(u)) continue;
      const before = new Date(t - 3 * 3600000).getTimezoneOffset();
      if (fixedHour && off > before) { // clocks fell back within the last 3 h: is this wall minute a repeat of an earlier instant?
        const e = t - (off - before) * 60000;
        if (wallOf(e) === t - off * 60000) continue;
      }
      return t;
    }
    return null;
  };
  // fast reject: a day-of-month that no chosen month ever has (Feb 30, Apr 31, ...) and no weekday alternative
  if (fields[4].startsWith("*")) {
    const MONTH_DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    if (![...month].some((mo) => [...dom].some((dd) => dd <= MONTH_DAYS[mo - 1]))) return null;
  }
  const start = new Date(first);
  const y0 = start.getFullYear(), m0 = start.getMonth(), d0 = start.getDate();
  const maxDays = Math.ceil(CRON_SCAN_YEARS * 366);
  for (let i = 0; i <= maxDays; i++) {
    const day = new Date(y0, m0, d0 + i);
    if (!dayMatches(day)) continue;
    // a matching day is walked to 3 h past its end, so a wall minute skipped by a forward jump at midnight still fires
    const from = Math.max(first, +day);
    const to = +new Date(y0, m0, d0 + i + 1) + 3 * 3600000;
    const t = scanMinutes(from, to);
    if (t !== null) return t;
  }
  return null;
}

/**
 * staggerMs: missed / simultaneously-due tasks fire this far apart instead of all in the same tick.
 * getProviderPrio(id) -> "burn" | "normal" | "save" | null: a targeted task (e.g. /n) is skipped while its provider is on
 * SAVE unless the task sets overrideSave: true. sleep(ms) is injectable for tests.
 */
/**
 * v2.4 Wave C1: runWorkflow(workflowId, { trigger, taskId, projectId }) -> { ok, threadId, run, error } runs a saved
 * workflow linked to a task (task.workflowId). Workflow schedules live HERE as ordinary scheduled tasks, so they show up
 * and are managed in the Scheduled panel and there is exactly one scheduler daemon.
 */
export function createScheduler({ store, dataDir, orchestrator, emit = () => {}, clock = Date.now, staggerMs = DEFAULT_STAGGER_MS, getProviderPrio = null, sleep = null, runTimeoutMs = DEFAULT_RUN_TIMEOUT_MS, runWorkflow = null }) {
  const runLimit = Number.isFinite(runTimeoutMs) && runTimeoutMs > 0 ? runTimeoutMs : DEFAULT_RUN_TIMEOUT_MS;
  const gap = Number.isFinite(staggerMs) && staggerMs >= 0 ? staggerMs : DEFAULT_STAGGER_MS;
  const wait = sleep || ((ms) => new Promise((r) => { const t = setTimeout(r, ms); t.unref?.(); }));
  const prioOf = async (id) => {
    if (!id) return null;
    try { if (getProviderPrio) return (await getProviderPrio(id)) || null; } catch { /* fall back to the stored priority */ }
    return store.state?.priorities?.[id] || null;
  };
  const file = path.join(dataDir, "scheduled_tasks.json");
  let tasks = [];
  try { const raw = JSON.parse(fs.readFileSync(file, "utf8")); if (Array.isArray(raw)) tasks = raw.filter(t => t && typeof t.id === "string"); } catch { /* missing or unreadable: start empty */ }
  const runningIds = new Set();
  const staggeredIds = new Set(); // due, waiting for their stagger turn (never double-fired by the next tick)
  let timer;
  let generation = 0; // v1.2.26 audit R2: bumped by stop() so stagger-waiting runs of an older tick never fire
  function commit(id, next) {
    writeJsonAtomic(file, next);
    tasks = next;
    emit("scheduled_update", { id });
  }
  function get(id) {
    const task = tasks.find(t => t.id === id);
    if (!task) throw Object.assign(new Error("Unknown scheduled task"), { status: 404 });
    return task;
  }
  function editable(id) {
    const t = get(id);
    if (runningIds.has(id)) throw Object.assign(new Error("Task is running"), { status: 409 });
    return t;
  }
  function save(patch, existing) {
    const now = clock();
    const t = { target: "", permissionMode: "inherit", projectId: null, enabled: true, overrideSave: false,
      id: randomUUID(), createdAt: now, lastRunAt: null, lastStatus: null, lastThreadId: null,
      lastError: null, runCount: 0, history: [], ...existing, updatedAt: now };
    for (const k of ["title","prompt","schedule","target","projectId","permissionMode","enabled","overrideSave","workflowId"]) {
      if (Object.hasOwn(patch, k)) t[k] = patch[k];
    }
    requireValue(t.schedule && typeof t.schedule === "object", "Choose a schedule");
    const sc = t.schedule;
    t.schedule = { kind: sc.kind, runAt: sc.runAt ?? null, everyMinutes: sc.everyMinutes == null ? null : Number(sc.everyMinutes),
      timeHHMM: sc.timeHHMM ?? null, dayOfWeek: sc.dayOfWeek == null ? null : Number(sc.dayOfWeek), cron: sc.cron ?? null };
    for (const k of ["title","prompt"]) {
      requireValue(typeof t[k] === "string" && t[k].trim(), "Enter a " + k);
      t[k] = t[k].trim().slice(0, k === "title" ? 120 : 8000);
    }
    requireValue(["","/g","/o","/a","/f","/n","/q","/c","/l"].includes(t.target), "Invalid target");
    requireValue(["inherit","turbo","review","readonly"].includes(t.permissionMode), "Invalid permission mode");
    if (!t.projectId) t.projectId = null;
    requireValue(t.projectId === null || !!store.getProject(t.projectId), "Unknown project");
    requireValue(typeof t.enabled === "boolean", "Enabled must be boolean");
    requireValue(typeof t.overrideSave === "boolean", "overrideSave must be true or false");
    if (t.workflowId === undefined || t.workflowId === null || t.workflowId === "") delete t.workflowId; // plain tasks keep their v1.2 shape
    else requireValue(typeof t.workflowId === "string" && /^[\w-]{1,128}$/.test(t.workflowId), "Invalid workflow id");
    if (!existing || Object.hasOwn(patch,"schedule") || existing.enabled !== t.enabled) {
      const next = computeNextRun(t.schedule, now);
      requireValue(!t.enabled || next !== null, "Schedule has no upcoming occurrence");
      t.nextRunAt = t.enabled ? next : null;
    }
    commit(t.id, existing ? tasks.map(x => x.id === t.id ? t : x) : [...tasks, t]);
    return t;
  }
  async function run(id) {
    const t = editable(id);
    runningIds.add(id);
    emit("scheduled_update", { id, running: true });
    const at = clock();
    const entry = { at, status: "done" };
    try {
      try {
        const targetId = t.target ? parseSlash(t.target).provider : null;
        let thread = store.state.threads.find(x => x.scheduledTaskId === id && x.projectId === t.projectId);
        if (["end_now","wind_down"].includes(store.getProtocol())) {
          Object.assign(entry, { status: "skipped", reason: "protocol paused" });
        } else if (targetId && t.overrideSave !== true && (await prioOf(targetId)) === "save") {
          // v1.2.2: a targeted scheduled run respects the provider's SAVE lock unless "Allow SAVE override" is ticked.
          Object.assign(entry, { status: "skipped", reason: "provider on SAVE" });
        } else if (t.workflowId) {
          // v2.4 Wave C1: a linked saved workflow — its steps go through the orchestrator's normal submitMessage path.
          if (typeof runWorkflow !== "function") throw new Error("saved workflows are not available");
          const r = await runWorkflow(t.workflowId, { trigger: "schedule", taskId: id, projectId: t.projectId });
          if (r?.threadId) entry.threadId = r.threadId;
          if (r?.run?.id) entry.workflowRunId = r.run.id;
          if (!r || r.ok === false) throw new Error(r?.error || "Workflow run failed");
        } else if (thread?.pendingApproval) {
          // v1.2.2: the previous run's plan still waits for review: never stack a duplicate user message on it.
          Object.assign(entry, { status: "skipped", reason: "pending approval unresolved", threadId: thread.id });
        } else {
          if (!thread) {
            thread = store.addThread({ projectId: t.projectId, title: t.title });
            store.updateThread(thread.id, { scheduledTaskId: id });
          }
          store.setPermission(thread.id, t.permissionMode);
          const text = (t.target ? t.target + " " : "") + t.prompt;
          entry.threadId = thread.id;
          store.addMessage(thread.id, { role: "user", text });
          // v1.2.26 audit R3: a hung turn used to keep this id in runningIds forever (never fired again, 409 on every
          // edit). The run now races a timeout: it is marked failed ("timed out"), the thread's turn is stopped and the
          // id released in the finally below.
          const turn = Promise.resolve().then(() => orchestrator.handleMessage(thread.id, text, { scheduled: true }));
          let timer = null;
          const timedOut = new Promise((resolve) => { timer = setTimeout(() => resolve(TIMED_OUT), runLimit); timer.unref?.(); });
          let result;
          try { result = await Promise.race([turn, timedOut]); } finally { clearTimeout(timer); }
          if (result === TIMED_OUT) {
            turn.catch(() => {}); // the abandoned turn may still settle later: never an unhandled rejection
            try { await orchestrator.stopThread?.(thread.id); } catch { /* best effort */ }
            throw new Error("timed out");
          }
          if (result?.ok === false) throw new Error(result.error || "Run failed");
        }
      } catch (e) {
        Object.assign(entry, { status: "failed", reason: String(e.message || e) });
      }
      const now = clock();
      // v1.2.26 audit R2: a stored schedule that no longer validates (hand-edited / older-version file, e.g. a 1-minute
      // interval) made computeNextRun THROW here, so the run was never committed, nextRunAt stayed in the past and
      // the task re-fired on every 15 s tick forever. Same for a record missing history[] / runCount. Now an
      // invalid schedule disables the task (with the reason) and the record fields are defaulted.
      let nextRunAt = null, schedErr = null;
      try { nextRunAt = t.enabled && t.schedule?.kind !== "once" ? computeNextRun(t.schedule, now) : null; } catch (e) { schedErr = String(e?.message || e); }
      const history = Array.isArray(t.history) ? t.history : [];
      const next = { ...t, enabled: nextRunAt !== null, nextRunAt, updatedAt: now, lastRunAt: at, lastStatus: entry.status,
        lastThreadId: entry.threadId ?? null, lastError: entry.status === "failed" ? entry.reason : (schedErr ? "Schedule disabled: " + schedErr : null),
        runCount: (Number.isFinite(t.runCount) ? t.runCount : 0) + Number(entry.status !== "skipped"), history: [...history, entry].slice(-20) };
      commit(id, tasks.map(x => x.id === id ? next : x));
      return next;
    } finally { runningIds.delete(id); }
  }
  // v1.2.26 audit R2: wall-clock jumped BACKWARDS (clock fixed after a wrong time, VM snapshot restore) left nextRunAt
  // far in the future (an every-5-min task could stall for days), and an enabled record with a missing / garbage
  // nextRunAt (hand-edited file) silently never fired. A nextRunAt that a monotonic clock could never produce from
  // `now` (further away than one full period, +1 h DST slack) or that is not a number is recomputed from `now`.
  const HOUR = 3600000;
  const horizonOf = (sc) => sc?.kind === "interval" ? Number(sc.everyMinutes) * 60000 + HOUR
    : sc?.kind === "daily" ? 25 * HOUR : sc?.kind === "weekly" ? 169 * HOUR : Infinity;
  function resync(now) {
    let changed = false;
    const next = tasks.map((t) => {
      if (!t.enabled || runningIds.has(t.id) || staggeredIds.has(t.id)) return t;
      const bad = typeof t.nextRunAt !== "number" || !Number.isFinite(t.nextRunAt);
      if (!bad && !(t.nextRunAt - now > horizonOf(t.schedule))) return t;
      changed = true;
      try {
        const n = computeNextRun(t.schedule, now);
        return { ...t, nextRunAt: n, enabled: n !== null, updatedAt: now };
      } catch (e) { return { ...t, nextRunAt: null, enabled: false, updatedAt: now, lastError: "Schedule disabled: " + String(e?.message || e) }; }
    });
    if (changed) commit(null, next);
  }
  async function tick() {
    const now = clock();
    const myGen = generation;
    resync(now);
    const due = tasks.filter(t => t.enabled && t.nextRunAt !== null && t.nextRunAt <= now && !runningIds.has(t.id) && !staggeredIds.has(t.id))
      .sort((a, b) => a.nextRunAt - b.nextRunAt);
    // v1.2.2: several tasks due at once (missed while HMD was closed) fire `gap` ms apart, oldest first.
    // v1.2.15: each start waits `gap` after the PREVIOUS start (chained), so a busy event loop can never squeeze two
    // launches closer together than the gap (absolute i * gap offsets could).
    for (const t of due) staggeredIds.add(t.id);
    let turnChain = Promise.resolve();
    const runs = due.map(async (t, i) => {
      const myTurn = i && gap ? turnChain.then(() => wait(gap)) : turnChain;
      turnChain = myTurn;
      try {
        await myTurn;
        // v1.2.26 audit R2: only "still exists and enabled" was re-checked after the stagger wait, so a task that was
        // Run-Now'd or rescheduled to a later time while waiting fired AGAIN (double run), and stop() never cancelled
        // queued staggered runs. Re-check that the task is still due, not already running, and the scheduler not stopped.
        if (generation !== myGen) return null;
        const cur = tasks.find(x => x.id === t.id);
        if (!cur || !cur.enabled || runningIds.has(t.id) || !(cur.nextRunAt <= clock())) return null; // deleted / paused / already run while waiting
        return await run(t.id);
      } catch (e) { emit("error", { error: String(e?.message || e) }); return null; } finally { staggeredIds.delete(t.id); }
    });
    await Promise.all(runs);
  }
  return { list: () => tasks.map(t => ({ ...t, running: runningIds.has(t.id) })), create: patch => save(patch), update: (id, patch) => save(patch, editable(id)),
    remove(id) { editable(id); commit(id, tasks.filter(t => t.id !== id)); }, run, tick,
    start() { timer ??= setInterval(() => tick().catch(e => emit("error", { error: e.message })), 15000).unref(); },
    stop() { clearInterval(timer); timer = null; generation++; } };
}
