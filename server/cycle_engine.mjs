// v2.6.0 shared bounded cycle engine: ONE engine and ONE job registry behind Honey Climb, Ever-Buzz and Studio jobs.
//
//  - Every limit lives in CYCLE_DEFAULTS / CYCLE_CEILINGS. A ceiling can never be raised by a job, a spec or a caller.
//  - A job ends with status "stopped" on END NOW / Stop now, but "parked" on an update hold or an app shutdown, so the
//    user keeps Resume. Only resumeJob(id, { userInitiated: true }) restarts a parked job: protocol changes and work
//    timers have no path into it.
//  - Stopping cancels waits, rests and AbortControllers FIRST, then kills the tracked processes and waits for proof.
//  - Quota spend is monotonic: a 5h / weekly reset never refunds it, and missing / stale telemetry fails closed.
//  - Launches are reserved for the worst case of a whole attempt before anything starts.
//  - Resting is only possible once every model CLI of the job has exited (0 tokens while waiting).
// This module starts no process itself: callers hand tracked run handles to trackRun().
import crypto from "node:crypto";

export const CYCLE_DEFAULTS = Object.freeze({
  CLIMB_DEFAULT_ATTEMPTS: 5,
  CLIMB_PLATEAU: 2,
  CLIMB_BASELINE_SAMPLES: 5,
  EVER_BUZZ_DEFAULT_HOURS: 4,
  EVER_BUZZ_NO_PROGRESS: 2,
});

export const CYCLE_CEILINGS = Object.freeze({
  STUDIO_MAX_LAUNCHES: 24, // hard cap per job, overrides any attempt count
  CLIMB_MAX_ATTEMPTS: 10,
  CLIMB_MAX_MINUTES: 120,
  EVER_BUZZ_MAX_HOURS: 12,
  EVER_BUZZ_MAX_CYCLES: 12,
  EVER_BUZZ_CYCLE_MINUTES: 45,
  AUTONOMOUS_5H_LAUNCH_CEILING: 70, // no new launch at >= 70 % 5h usage
  AUTONOMOUS_5H_DELTA_CAP: 15,
  AUTONOMOUS_WEEKLY_DELTA_CAP: 10,
  PICTURE_MAX_ATTEMPTS: 5,
  SOUND_MAX_CLIP_SEC: 30,
  SOUND_MAX_ATTEMPTS: 5,
  VIDEO_MAX_CLIP_SEC: 10,
  VIDEO_MAX_ATTEMPTS: 4,
});

/**
 * v2.7.2: launch limit of a Studio JOB (Queen -> Leads -> workers). It grows with the departments the job dispatched, never
 * below the old flat 24 and never above the ceiling. Honey Climb and Ever-Buzz keep CYCLE_CEILINGS.STUDIO_MAX_LAUNCHES.
 */
export const STUDIO_MIN_LAUNCHES = 24;
export const STUDIO_LAUNCHES_PER_DEPT = 16;
export const STUDIO_MAX_LAUNCHES_CEILING = 240;
/** `stored` = the limit the job already has: it is only ever raised, and the ceiling always wins. */
export function studioLaunchLimit(departments, stored = 0) {
  const n = Number.isInteger(departments) && departments > 0 ? departments : 0;
  const had = Number.isInteger(stored) && stored > 0 ? stored : 0;
  return Math.min(STUDIO_MAX_LAUNCHES_CEILING, Math.max(STUDIO_MIN_LAUNCHES, had, n * STUDIO_LAUNCHES_PER_DEPT));
}

/** v2.7.2: time limit of a Studio job, scaled the same way. Climbs keep CYCLE_CEILINGS.CLIMB_MAX_MINUTES (120). */
export const STUDIO_MIN_MINUTES = 120;
export const STUDIO_MINUTES_PER_DEPT = 30;
export const STUDIO_MAX_MINUTES_CEILING = 720;
export function studioMinuteLimit(departments, stored = 0) {
  const n = Number.isInteger(departments) && departments > 0 ? departments : 0;
  const had = Number.isFinite(stored) && stored > 0 ? stored : 0;
  return Math.min(STUDIO_MAX_MINUTES_CEILING, Math.max(STUDIO_MIN_MINUTES, had, n * STUDIO_MINUTES_PER_DEPT));
}

/** Usage telemetry older than this is treated as unavailable. */
export const TELEMETRY_MAX_AGE_MS = 15 * 60_000;
/** A reading stamped further in the future than this is a clock problem, not fresh data. */
const TELEMETRY_FUTURE_SKEW_MS = 5 * 60_000;
/** resetsAt values closer than this are the same window (providers round and jitter the timestamp). */
const RESET_JITTER_MS = 2 * 60_000;
/** A reading may wobble down by this many points without counting as a window reset. */
const DROP_JITTER_PCT = 1;
const MAX_REST_MS = CYCLE_CEILINGS.EVER_BUZZ_MAX_HOURS * 3600_000;
const DEADLINE_TICK_MS = 60_000;

export class CycleError extends Error {
  constructor(code, message, extra = {}) { super(message); this.name = "CycleError"; this.code = code; Object.assign(this, extra); }
}
const fail = (code, message, extra) => { throw new CycleError(code, message, extra); };

// ------------------------------------------------------------------------------------------------ abortable waiting

/** Resolve "elapsed" after ms, or "aborted" as soon as the signal fires. `timers` (a Set) sees the live handle. */
export function abortableDelay(ms, { signal = null, timers = null } = {}) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve("aborted");
    const settle = (how) => {
      clearTimeout(t);
      timers?.delete(t);
      signal?.removeEventListener("abort", onAbort);
      resolve(how);
    };
    const onAbort = () => settle("aborted");
    const t = setTimeout(() => settle("elapsed"), Math.max(0, Math.min(ms, 2 ** 31 - 1)));
    timers?.add(t);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Settle with the promise, or reject with ERR_ABORTED the moment the signal fires (even if the promise never settles). */
export function raceAbort(promise, signal) {
  const p = Promise.resolve(promise);
  if (!signal) return p;
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new CycleError("ERR_ABORTED", "the job was stopped"));
    if (signal.aborted) { p.catch(() => {}); onAbort(); return; }
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/**
 * Bounded, abortable 0-token wait. checkFn({ signal }) is polled every intervalMs until it returns a truthy value.
 * -> { ok: true, value } | { ok: false, reason: "timeout" | "aborted", lastError }
 * The limit is wall-clock, so sleep / hibernation counts. A check that throws means "not ready yet" and is reported in
 * lastError; a check that hangs can never outlive maxWaitMs.
 */
export async function restUntil({ checkFn, intervalMs = 15_000, maxWaitMs, signal = null, now = Date.now, timers = null } = {}) {
  if (typeof checkFn !== "function") throw new TypeError("restUntil: checkFn is required");
  if (!Number.isFinite(maxWaitMs) || maxWaitMs <= 0) throw new TypeError("restUntil: a finite maxWaitMs is required");
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) throw new TypeError("restUntil: intervalMs must be a positive number");
  const until = now() + Math.min(maxWaitMs, MAX_REST_MS);
  let lastError = null;
  for (;;) {
    if (signal?.aborted) return { ok: false, reason: "aborted", lastError };
    const remaining = until - now();
    if (remaining <= 0) return { ok: false, reason: "timeout", lastError };
    const ac = new AbortController();
    const limit = abortableDelay(remaining, { signal: signal ? AbortSignal.any([signal, ac.signal]) : ac.signal, timers }).then((how) => ({ how }));
    const check = Promise.resolve().then(() => checkFn({ signal })).then((value) => ({ value }), (e) => ({ error: String(e?.message || e) }));
    const r = await Promise.race([check, limit]);
    ac.abort();
    if (signal?.aborted) return { ok: false, reason: "aborted", lastError };
    if (r.how) return { ok: false, reason: "timeout", lastError };
    if (r.error) lastError = r.error;
    else if (r.value) return { ok: true, value: r.value };
    await abortableDelay(Math.min(intervalMs, Math.max(0, until - now())), { signal, timers });
  }
}

// ------------------------------------------------------------------------------------------------ quota

const finiteOrNull = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

/**
 * Telemetry record (server/telemetry.mjs shape) -> { fiveH, weekly } or null when any part is missing or stale.
 * v2.10.0: `fiveH` is null for a plan without a 5h window, and only when the provider said so (`fiveHAbsent`) as recently
 * as any other reading must be. A 5h value that is merely missing still counts as no telemetry.
 */
function freshReading(reading, nowMs, maxAgeMs) {
  if (!reading || typeof reading !== "object") return null;
  const isFresh = (at) => Boolean(at) && nowMs - at <= maxAgeMs && at - nowMs <= TELEMETRY_FUTURE_SKEW_MS;
  const win = (pctKey, resetKey, atKey) => {
    const pct = finiteOrNull(reading[pctKey]);
    const at = finiteOrNull(reading[atKey]) || finiteOrNull(reading.at);
    if (pct == null || pct < 0 || !isFresh(at)) return null;
    return { pct, at, resetsAt: finiteOrNull(reading[resetKey]) || null };
  };
  const fiveH = win("fiveHPct", "fiveHResetsAt", "fiveHAt");
  const weekly = win("weeklyPct", "weeklyResetsAt", "weeklyAt");
  const noFiveH = reading.fiveHAbsent === true && reading.fiveHPct == null && isFresh(finiteOrNull(reading.fiveHAbsentAt));
  return weekly && (fiveH || noFiveH) ? { fiveH, weekly } : null;
}

const newWindow = () => ({ start: null, last: null, lastAt: 0, resetsAt: null, spent: 0 });

/**
 * Fold one reading into a window. Consumption only ever adds up: a reset adds the new window on top. v2.10.0: a lower value
 * inside the SAME known, still running window is a live read correcting an old one, not a reset: it adds nothing and
 * refunds nothing. A drop with a moved, passed or unknown reset time is charged as a new window.
 */
function advanceWindow(w, r) {
  if (w.last == null) { Object.assign(w, { start: w.start ?? r.pct, last: r.pct, lastAt: r.at, resetsAt: r.resetsAt }); return; }
  if (r.at < w.lastAt) return; // an older reading that arrived late carries no new information
  // a new window always ends LATER; an earlier resetsAt is only a source correcting itself
  const moved = w.resetsAt != null && r.resetsAt != null && r.resetsAt - w.resetsAt > RESET_JITTER_MS;
  const expired = w.resetsAt != null && r.resetsAt == null && r.at >= w.resetsAt;
  const dropped = r.pct < w.last - DROP_JITTER_PCT;
  const sameWindow = w.resetsAt != null && r.resetsAt != null && Math.abs(r.resetsAt - w.resetsAt) <= RESET_JITTER_MS && r.at < w.resetsAt;
  const reset = moved || expired || (dropped && !sameWindow);
  if (reset) {
    w.spent += r.pct; // everything before the reset is already in `spent`
    w.last = r.pct;
  } else if (dropped) {
    w.last = r.pct;
  } else if (r.pct > w.last) {
    w.spent += r.pct - w.last;
    w.last = r.pct;
  }
  w.lastAt = r.at;
  if (reset) w.resetsAt = r.resetsAt;
  else if (r.resetsAt != null) w.resetsAt = Math.max(w.resetsAt ?? 0, r.resetsAt); // two disagreeing sources never look like resets
}

/**
 * Monotonic spend tracker for ONE quota pool.
 * check(reading) -> { allowed, reason, ...snapshot }; reasons: telemetry_unavailable, five_hour_ceiling,
 * five_hour_delta_cap, weekly_delta_cap.
 */
export function createQuotaBudget(startReading = null, { pool = "default", now = Date.now, maxAgeMs = TELEMETRY_MAX_AGE_MS, saved = null } = {}) {
  const fiveH = newWindow();
  const weekly = newWindow();
  if (saved && typeof saved === "object") {
    fiveH.start = finiteOrNull(saved.fiveHStart); fiveH.spent = Math.max(0, finiteOrNull(saved.cumulativeFiveHDelta) ?? 0);
    weekly.start = finiteOrNull(saved.weeklyStart); weekly.spent = Math.max(0, finiteOrNull(saved.cumulativeWeeklyDelta) ?? 0);
    // `last` stays null on purpose: usage made while the job was parked is not the job's, but its own spend is kept.
  }
  const observe = (reading) => {
    const r = freshReading(reading, now(), maxAgeMs);
    if (!r) return null;
    if (r.fiveH) advanceWindow(fiveH, r.fiveH);
    advanceWindow(weekly, r.weekly);
    return r;
  };
  const snapshot = () => ({
    pool,
    fiveHStart: fiveH.start, fiveHResetsAt: fiveH.resetsAt,
    weeklyStart: weekly.start, weeklyResetsAt: weekly.resetsAt,
    cumulativeFiveHDelta: fiveH.spent, cumulativeWeeklyDelta: weekly.spent,
  });
  const check = (reading) => {
    const r = observe(reading);
    const no = (reason) => ({ allowed: false, reason, ...snapshot() });
    if (!r) return no("telemetry_unavailable");
    if (r.fiveH) { // a plan without a 5h window has no 5h limits; what was spent there stays recorded
      if (r.fiveH.pct >= CYCLE_CEILINGS.AUTONOMOUS_5H_LAUNCH_CEILING) return no("five_hour_ceiling");
      if (fiveH.spent >= CYCLE_CEILINGS.AUTONOMOUS_5H_DELTA_CAP) return no("five_hour_delta_cap");
    }
    if (weekly.spent >= CYCLE_CEILINGS.AUTONOMOUS_WEEKLY_DELTA_CAP) return no("weekly_delta_cap");
    return { allowed: true, reason: null, ...snapshot() };
  };
  observe(startReading);
  return { pool, observe: (reading) => Boolean(observe(reading)), check, snapshot };
}

/**
 * One gate over every quota pool a job uses (worker + critics). getUsage(pool) returns a telemetry record, or
 * { unmetered: true } for a local model. No pools, no reading or an error = not allowed.
 */
export function createQuotaGate({ getUsage, pools = [], now = Date.now, saved = null } = {}) {
  const names = [...new Set(pools.filter(Boolean).map(String))];
  const budgets = new Map();
  return {
    pools: names,
    async check() {
      if (typeof getUsage !== "function" || !names.length) return { allowed: false, reason: "telemetry_unavailable", pool: null };
      for (const pool of names) {
        let reading = null;
        try { reading = await getUsage(pool); } catch { reading = null; }
        if (reading?.unmetered === true) continue;
        if (!budgets.has(pool)) budgets.set(pool, createQuotaBudget(null, { pool, now, saved: saved?.[pool] || null }));
        const r = budgets.get(pool).check(reading);
        if (!r.allowed) return r;
      }
      return { allowed: true, reason: null, pool: null };
    },
    snapshot: () => ({ ...(saved || {}), ...Object.fromEntries([...budgets].map(([k, b]) => [k, b.snapshot()])) }),
  };
}

// ------------------------------------------------------------------------------------------------ holds

/**
 * A seat was refused before anything started because the app is winding down or restarting. That is a pause, never a failed
 * attempt: the engines put the attempt or cycle back, refund the launch that never happened and park (PST-01).
 */
export const heldError = (outcome = "wind_down", message = "nothing new starts right now") => Object.assign(new Error(message), { code: "ERR_LAUNCH_HELD", outcome });
export const isHeld = (e) => e?.code === "ERR_LAUNCH_HELD";

// ------------------------------------------------------------------------------------------------ launch budget

/** Plain, persistable launch budget: { maxLaunches, used, reserved }. maxLaunches is clamped to the hard cap. */
export function createJobBudget({ maxLaunches = CYCLE_CEILINGS.STUDIO_MAX_LAUNCHES, used = 0 } = {}) {
  if (!Number.isInteger(maxLaunches) || maxLaunches < 1) throw new TypeError("maxLaunches must be a positive integer");
  if (!Number.isInteger(used) || used < 0) throw new TypeError("used must be a non-negative integer");
  return { maxLaunches: Math.min(maxLaunches, CYCLE_CEILINGS.STUDIO_MAX_LAUNCHES), used, reserved: 0 };
}

/**
 * Budgets made by createStudioBudget(). Membership is the only way to the higher Studio ceiling: a climb, an Ever-Buzz spec
 * or a budget read back from the database cannot claim it, whatever its fields say.
 */
const studioBudgets = new WeakSet();
const launchCap = (b) => Math.min(b.maxLaunches, studioBudgets.has(b) ? STUDIO_MAX_LAUNCHES_CEILING : CYCLE_CEILINGS.STUDIO_MAX_LAUNCHES);

/** v2.7.2: the launch budget of one Studio job, same shape and same rules as createJobBudget(). */
export function createStudioBudget({ departments = 0, stored = 0, used = 0 } = {}) {
  if (!Number.isInteger(used) || used < 0) throw new TypeError("used must be a non-negative integer");
  const b = { maxLaunches: studioLaunchLimit(departments, stored), used, reserved: 0 };
  studioBudgets.add(b);
  return b;
}
/** The Queen's rework round brought in more departments: raise the limit (never lower it, never above the ceiling). */
export function raiseStudioBudget(budget, departments) {
  if (!studioBudgets.has(budget)) throw new TypeError("raiseStudioBudget: a budget from createStudioBudget() is required");
  budget.maxLaunches = studioLaunchLimit(departments, budget.maxLaunches);
  return budget.maxLaunches;
}

/**
 * Atomically reserve the worst-case launches of the next COMPLETE attempt, before anything is spawned. estimatedCalls
 * is a positive integer or a { worker, critics, reviews, signOff } breakdown.
 * -> { ok: true, reservation: { charge(), refund(), release(), remaining() } } | { ok: false, reason, required, available }
 * charge() is called right before every launch and is never undone, so failed, killed and retried runs all count.
 * refund() is only for a launch that was refused before any process existed (heldError), or that the provider itself turned
 * away because its quota is used up (Studio failover; the caller bounds how many): it goes back into the reservation.
 * release() returns only what was never launched.
 */
export function reserveAttempt({ jobBudget, estimatedCalls } = {}) {
  if (!jobBudget || !Number.isInteger(jobBudget.maxLaunches) || !Number.isInteger(jobBudget.used) || !Number.isInteger(jobBudget.reserved)) {
    throw new TypeError("reserveAttempt: a job budget from createJobBudget() is required");
  }
  const parts = estimatedCalls && typeof estimatedCalls === "object" ? Object.values(estimatedCalls) : [estimatedCalls];
  if (!parts.length || parts.some((n) => !Number.isInteger(n) || n < 0)) throw new TypeError("reserveAttempt: estimatedCalls must be whole numbers");
  const required = parts.reduce((a, b) => a + b, 0);
  if (required < 1) throw new TypeError("reserveAttempt: an attempt needs at least one launch");
  const available = Math.max(0, launchCap(jobBudget) - jobBudget.used - jobBudget.reserved);
  if (required > available) return { ok: false, reason: "insufficient_launch_budget", required, available };
  jobBudget.reserved += required;
  let left = required;
  let charged = 0;
  let open = true;
  return {
    ok: true,
    reservation: {
      charge() {
        if (!open) fail("ERR_LAUNCH_BUDGET", "this attempt's reservation is already closed");
        if (left > 0) { left--; jobBudget.reserved--; } else if (jobBudget.used + jobBudget.reserved >= launchCap(jobBudget)) {
          fail("ERR_LAUNCH_BUDGET", `launch limit reached (${launchCap(jobBudget)} per job)`);
        }
        jobBudget.used++;
        charged++;
        return jobBudget.used;
      },
      refund() {
        if (!open || charged < 1) return false;
        charged--; jobBudget.used--; left++; jobBudget.reserved++;
        return true;
      },
      remaining: () => left,
      release() {
        if (!open) return;
        open = false;
        jobBudget.reserved -= left;
        left = 0;
      },
    },
  };
}

// ------------------------------------------------------------------------------------------------ job registry

export const JOB_KINDS = Object.freeze(["studio", "honey_climb", "ever_buzz"]);
export const ACTIVE_STATUSES = Object.freeze(["running", "resting", "waiting"]);
/** stopAll reason -> final status. Only the user's own stop ends a job for good. */
export const STOP_ALL_STATUS = Object.freeze({ end_now: "stopped", update_hold: "parked", shutdown: "parked" });
const FINISH_STATUSES = Object.freeze(["done", "failed", "stopped", "parked"]);
const maxMinutesFor = (kind) => (kind === "ever_buzz" ? CYCLE_CEILINGS.EVER_BUZZ_MAX_HOURS * 60 : kind === "studio" ? STUDIO_MAX_MINUTES_CEILING : CYCLE_CEILINGS.CLIMB_MAX_MINUTES);

/** Resolve true when the promise settles within ms, else false. Never rejects and leaves no timer behind. */
function settledWithin(promise, ms) {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(false), ms);
    const ok = () => { clearTimeout(t); resolve(true); };
    Promise.resolve(promise).then(ok, ok);
  });
}

/**
 * The one registry of Studio / Honey Climb / Ever-Buzz jobs.
 *  - stopRun(runId): kills one tracked run (wire `(id) => runners.stopRun(id, { confirm: true })`); a run handle may
 *    bring its own stop() instead.
 *  - confirmStopped({ jobId, runIds }): optional extra proof that nothing is left; `false` = still alive.
 *  - onChange(jobView): persist / broadcast hook.
 */
export function createJobRegistry({ now = Date.now, stopRun = null, confirmStopped = null, onChange = null, killTimeoutMs = 8000, lifecycleTimeoutMs = 15_000 } = {}) {
  const jobs = new Map();

  const isActive = (j) => ACTIVE_STATUSES.includes(j.status) || Boolean(j.stopping) || j.runs.size > 0;
  const view = (j) => ({
    id: j.id, kind: j.kind, label: j.label, autonomous: j.autonomous, status: j.status, reason: j.reason, outcome: j.outcome,
    startedAt: j.startedAt, maxMinutes: j.maxMinutes, deadlineAt: j.deadlineAt, stopAfterCycle: j.stopAfterCycle,
    runs: j.runs.size, stopping: Boolean(j.stopping), state: j.state,
  });
  const emit = (j) => { try { onChange?.(view(j)); } catch { /* listener error */ } };
  const need = (id) => jobs.get(id) || fail("ERR_JOB_NOT_FOUND", `unknown job: ${String(id).slice(0, 80)}`);
  const setStatus = (j, status, reason = null) => { j.status = status; j.reason = reason; emit(j); };
  const clearTimers = (j) => { for (const t of j.timers) clearTimeout(t); j.timers.clear(); };
  const busyWith = (exceptId = null) => [...jobs.values()].find((j) => j.autonomous && j.id !== exceptId && isActive(j)) || null;
  const assertFree = (exceptId) => {
    const b = busyWith(exceptId);
    if (b) fail("ERR_ENGINE_BUSY", `another autonomous job is already running (${b.label || b.id})`, { busyJobId: b.id });
  };

  // Wall-clock deadline: re-checked at least every minute, so sleep / hibernation never extends it.
  function armDeadline(j) {
    const t = setTimeout(() => {
      j.timers.delete(t);
      if (!ACTIVE_STATUSES.includes(j.status)) return;
      if (now() >= j.deadlineAt) void terminate(j, "stopped", "deadline");
      else armDeadline(j);
    }, Math.max(1, Math.min(DEADLINE_TICK_MS, j.deadlineAt - now())));
    t.unref?.();
    j.timers.add(t);
  }

  function newJob({ id, kind, label, autonomous, startedAt, maxMinutes, state }) {
    return {
      id, kind, label, autonomous, startedAt, maxMinutes, state,
      deadlineAt: startedAt + maxMinutes * 60_000,
      status: "running", reason: null, outcome: null, stopAfterCycle: false,
      controller: new AbortController(), timers: new Set(), runs: new Map(), gate: null, stopping: null, killed: null, lifecycle: null,
    };
  }

  function register({ id = `job_${crypto.randomBytes(6).toString("hex")}`, kind, label = "", autonomous, startedAt = now(), maxMinutes, state = null } = {}) {
    if (!JOB_KINDS.includes(kind)) throw new TypeError(`unknown job kind: ${String(kind).slice(0, 40)}`);
    const ceiling = maxMinutesFor(kind);
    const minutes = maxMinutes ?? ceiling;
    if (!Number.isFinite(minutes) || minutes <= 0 || minutes > ceiling) throw new RangeError(`maxMinutes must be between 0 and ${ceiling}`);
    if (!Number.isFinite(startedAt) || startedAt > now()) throw new RangeError("startedAt cannot be in the future");
    if (jobs.has(id)) fail("ERR_JOB_EXISTS", `job already registered: ${id}`);
    const auto = kind !== "studio" || autonomous === true; // the two engine modes can never opt out of exclusivity
    if (auto) assertFree(id);
    const j = newJob({ id, kind, label: String(label).slice(0, 200), autonomous: auto, startedAt, maxMinutes: minutes, state });
    jobs.set(id, j);
    armDeadline(j);
    emit(j);
    return view(j);
  }

  /** v2.7.2: more departments joined a running Studio job, so its deadline moves out. Never in, never past the ceiling. */
  function raiseMinutes(id, minutes) {
    const j = need(id);
    if (j.kind !== "studio") fail("ERR_JOB_KIND", "only the time limit of a Studio job can grow");
    const next = Math.min(maxMinutesFor(j.kind), Number(minutes) || 0);
    if (next > j.maxMinutes) Object.assign(j, { maxMinutes: next, deadlineAt: j.startedAt + next * 60_000 }); // the timer re-reads it every minute
    return view(j);
  }

  function unregister(id) {
    const j = jobs.get(id);
    if (!j) return false;
    if (isActive(j)) fail("ERR_JOB_ACTIVE", "stop the job before removing it");
    clearTimers(j);
    jobs.delete(id);
    return true;
  }

  /** Kill the job's tracked processes and wait until they are really gone (one retry). -> true when none is left. */
  async function killRuns(j) {
    for (let pass = 0; pass < 2 && j.runs.size; pass++) {
      const runs = [...j.runs.values()];
      await Promise.all(runs.map(async (r) => {
        const stopped = Promise.resolve().then(() => (r.stop ? r.stop() : stopRun(r.runId))).then((res) => { if (res?.confirmed === true) j.runs.delete(r.runId); });
        await settledWithin(stopped, killTimeoutMs);
        if (j.runs.has(r.runId)) await settledWithin(r.done, killTimeoutMs);
      }));
    }
    return j.runs.size === 0;
  }

  /**
   * Stop a job. The status is written synchronously (an app that dies mid-way still keeps the right one), then waits and
   * rests are cancelled, then processes are killed. A user stop always wins over a park already in progress.
   */
  function terminate(j, status, reason) {
    if (j.stopping) {
      if (status === "stopped" && j.status === "parked") setStatus(j, "stopped", reason);
      return j.stopping;
    }
    // a finished job whose process refused to die keeps its status; only a user stop may turn "parked" into "stopped"
    if (ACTIVE_STATUSES.includes(j.status) || (status === "stopped" && j.status === "parked")) setStatus(j, status, reason);
    clearTimers(j);
    j.gate = null;
    j.controller.abort(new CycleError("ERR_ABORTED", reason));
    const runIds = [...j.runs.keys()];
    j.killed = killRuns(j);
    j.stopping = (async () => {
      let gone = await j.killed;
      if (gone && typeof confirmStopped === "function") {
        try { gone = (await confirmStopped({ jobId: j.id, runIds })) !== false; } catch { gone = false; }
      }
      const cleaned = j.lifecycle ? await settledWithin(j.lifecycle, lifecycleTimeoutMs) : true; // e.g. restoring the best checkpoint
      j.stopping = null;
      emit(j);
      return { id: j.id, ok: gone && cleaned, status: j.status, confirmed: gone, cleaned, error: gone ? null : "a process of this job is still running after two stop attempts" };
    })();
    return j.stopping;
  }

  /** mode "after_cycle": finish the current cycle first (ends at once while resting / waiting). mode "now": kill it. */
  async function stopJob(id, mode = "now") {
    const j = need(id);
    if (mode !== "after_cycle" && mode !== "now") throw new TypeError(`unknown stop mode: ${String(mode).slice(0, 40)}`);
    if (j.status === "parked" && !isActive(j)) setStatus(j, "stopped", "user_stop");
    if (!isActive(j)) return { id, ok: true, status: j.status, confirmed: true, cleaned: true, error: null };
    if (mode === "after_cycle" && j.status === "running" && !j.stopping) {
      j.stopAfterCycle = true;
      emit(j);
      return { id, ok: true, status: j.status, pending: true, confirmed: false, cleaned: false, error: null };
    }
    return terminate(j, "stopped", mode === "now" ? "user_stop" : "stopped_after_cycle");
  }

  /** Stop every active job. Jobs that are already parked stay parked, so an update never eats a Resume. */
  async function stopAll(reason) {
    const status = Object.hasOwn(STOP_ALL_STATUS, String(reason)) ? STOP_ALL_STATUS[reason] : null;
    if (!status) throw new TypeError(`unknown stopAll reason: ${String(reason).slice(0, 40)}`);
    const results = await Promise.all([...jobs.values()].filter(isActive).map((j) => terminate(j, status, reason)));
    return { ok: results.every((r) => r.ok), stopped: results.length, results };
  }

  /** The ONLY way out of "parked". Timers, protocol changes, Turbo and bees are refused. */
  function resumeJob(id, { userInitiated = false, source = "user" } = {}) {
    const j = need(id);
    if (userInitiated !== true || source !== "user") fail("ERR_USER_RESUME_REQUIRED", "only the user can resume a parked job");
    if (j.status !== "parked" || isActive(j)) fail("ERR_NOT_PARKED", `job is not parked (${j.status})`);
    if (now() >= j.deadlineAt) { setStatus(j, "stopped", "deadline"); return { ok: false, reason: "deadline_passed", job: view(j) }; }
    if (j.autonomous) assertFree(id);
    Object.assign(j, { controller: new AbortController(), stopAfterCycle: false, outcome: null, killed: null, lifecycle: null });
    armDeadline(j);
    setStatus(j, "running", "resumed");
    return { ok: true, reason: null, job: view(j) };
  }

  /** A job ended by itself. Never overrides a status that a stop / park already wrote. */
  function finish(id, status, { outcome = null, reason = null } = {}) {
    const j = need(id);
    if (!FINISH_STATUSES.includes(status)) throw new TypeError(`unknown final status: ${String(status).slice(0, 40)}`);
    if (!ACTIVE_STATUSES.includes(j.status)) return view(j);
    if (j.runs.size) fail("ERR_RUNS_ACTIVE", "a finished job cannot leave processes behind");
    clearTimers(j);
    j.gate = null;
    j.outcome = outcome;
    setStatus(j, status, reason || outcome);
    return view(j);
  }

  /** Track a live process of the job: { runId, done, stop? }. A run that starts after a stop is killed immediately. */
  function trackRun(id, handle = {}) {
    const j = need(id);
    const { runId, done } = handle;
    if (!runId || typeof done?.then !== "function") throw new TypeError("trackRun: { runId, done } is required");
    const stop = typeof handle.stop === "function" ? handle.stop : null;
    if (!stop && typeof stopRun !== "function") throw new TypeError("trackRun: the run cannot be stopped (no stop() and no registry stopRun)");
    const rec = { runId, done, stop };
    j.runs.set(runId, rec);
    const gone = () => { if (j.runs.get(runId) === rec) { j.runs.delete(runId); emit(j); } };
    done.then(gone, gone);
    if (j.controller.signal.aborted || !ACTIVE_STATUSES.includes(j.status)) { void killRuns(j); return false; }
    return true;
  }

  const assertNoRuns = (j) => { if (j.runs.size) fail("ERR_RUNS_ACTIVE", `${j.runs.size} process(es) of this job are still running`); };
  const assertLive = (j) => { if (!ACTIVE_STATUSES.includes(j.status)) fail("ERR_JOB_NOT_ACTIVE", `job is ${j.status}`); };

  function setResting(id, reason = "") {
    const j = need(id);
    assertLive(j);
    assertNoRuns(j);
    setStatus(j, "resting", String(reason).slice(0, 300));
    return view(j);
  }

  function setRunning(id, reason = null) { const j = need(id); assertLive(j); setStatus(j, "running", reason); return view(j); }

  /** 0-token rest of one job: refused while a CLI is alive, never longer than the job's deadline. */
  async function restJob({ jobId, checkFn, intervalMs = 15_000, maxWaitMs, signal = null, reason = "waiting" } = {}) {
    const j = need(jobId);
    setResting(jobId, reason);
    const own = j.controller.signal;
    const r = await restUntil({
      checkFn, intervalMs, now, timers: j.timers,
      maxWaitMs: Number.isFinite(maxWaitMs) ? Math.min(maxWaitMs, Math.max(1, j.deadlineAt - now())) : maxWaitMs,
      signal: signal ? AbortSignal.any([own, signal]) : own,
    });
    if (j.status === "resting" && !own.aborted) setStatus(j, "running");
    return r;
  }

  /** Pause for a human decision. -> { ok: true, decision } | { ok: false, reason: "aborted" }. The deadline keeps running. */
  function waitForUser(id, { reason = "review" } = {}) {
    const j = need(id);
    assertLive(j);
    assertNoRuns(j);
    if (j.gate) fail("ERR_GATE_OPEN", "the job is already waiting for the user");
    const { signal } = j.controller;
    return new Promise((resolve) => {
      const onAbort = () => resolve({ ok: false, reason: "aborted" });
      signal.addEventListener("abort", onAbort, { once: true });
      j.gate = { decide: (decision) => { signal.removeEventListener("abort", onAbort); j.gate = null; setStatus(j, "running"); resolve({ ok: true, decision }); } };
      setStatus(j, "waiting", reason);
    });
  }

  /** The user's click on a waiting card. */
  function decideGate(id, decision, { userInitiated = false } = {}) {
    const j = need(id);
    if (userInitiated !== true) fail("ERR_USER_REQUIRED", "only the user can answer this");
    if (!j.gate) fail("ERR_NO_GATE", "the job is not waiting for the user");
    j.gate.decide(decision);
    return view(j);
  }

  /** Reload persisted jobs after a restart: whatever was active comes back parked, never running. */
  function restore(records = []) {
    for (const r of Array.isArray(records) ? records : []) {
      if (!r || typeof r.id !== "string" || !JOB_KINDS.includes(r.kind) || jobs.has(r.id)) continue;
      if (!Number.isFinite(r.startedAt) || !Number.isFinite(r.maxMinutes)) continue;
      const j = newJob({ id: r.id, kind: r.kind, label: String(r.label || ""), autonomous: r.kind !== "studio" || r.autonomous === true, startedAt: r.startedAt, maxMinutes: Math.min(r.maxMinutes, maxMinutesFor(r.kind)), state: r.state ?? null });
      const live = ACTIVE_STATUSES.includes(r.status) || r.status === "parked";
      j.status = live ? "parked" : (FINISH_STATUSES.includes(r.status) ? r.status : "stopped");
      j.reason = r.status === "parked" ? (r.reason ?? null) : live ? "app_restart" : (r.reason ?? null);
      j.outcome = r.outcome ?? null;
      jobs.set(j.id, j);
    }
  }

  return {
    register, unregister, raiseMinutes, stopJob, stopAll, resumeJob, finish, trackRun, setResting, setRunning, waitForUser, decideGate, restore,
    restUntil: restJob,
    get: (id) => { const j = jobs.get(id); return j ? view(j) : null; },
    list: () => [...jobs.values()].map(view),
    listActive: () => [...jobs.values()].filter(isActive).map(view),
    activeCount: () => [...jobs.values()].filter(isActive).length,
    pendingTimers: () => [...jobs.values()].reduce((n, j) => n + j.timers.size, 0),
    busyJob: () => { const j = busyWith(); return j ? view(j) : null; },
    signal: (id) => need(id).controller.signal,
    deadlinePassed: (id) => now() >= need(id).deadlineAt,
    setState: (id, state) => { const j = need(id); j.state = state; emit(j); },
    /** The client's own promise: a stop also waits (bounded) for its cleanup, e.g. reverting a half-done attempt. */
    bindLifecycle: (id, promise) => { need(id).lifecycle = promise; },
    /** Resolves once a stop in progress has killed the job's processes. */
    whenKilled: async (id) => (need(id).killed ? need(id).killed : true),
    /** Kill leftovers of a step that already returned (a CLI that ignored its own end). */
    killRuns: (id) => killRuns(need(id)),
  };
}
