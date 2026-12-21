// v1.2.29 Start Work & Stop Work timers. A "start" timer switches the protocol to Full Tilt / Normal and starts work
// (held queues drained, the next open planned.md wave sent to Queen Bee); a "stop" timer switches to END NOW (every
// worker process tree killed) or Wind Down. Persisted in state.json under settings.workTimers.
//
// Reliability: the engine arms a short-horizon setTimeout for the nearest target AND runs a 1 s wall-clock heartbeat,
// so a timer missed while the PC slept / hibernated / the clock jumped fires on the first tick after wake. When the
// start and stop timers are both due in the same tick, STOP always wins (start is skipped and advanced).

export const WORK_TIMER_KINDS = Object.freeze(["start", "stop"]);
export const START_PROTOCOLS = Object.freeze(["full_tilt", "normal"]);
export const STOP_MODES = Object.freeze(["end_now", "wind_down"]);
export const REPEATS = Object.freeze(["once", "daily"]);
export const HEARTBEAT_MS = 1000;
/** Longest single setTimeout the engine arms (the heartbeat covers everything beyond it). */
export const ARM_HORIZON_MS = 60_000;
/** An explicit targetAt may be at most this far ahead. */
export const MAX_AHEAD_MS = 400 * 24 * 3600 * 1000;
const HOUR = 3600_000;
const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const ID_RE = /^[\w-]{1,128}$/;
const FORBIDDEN_KEYS = ["__proto__", "constructor", "prototype"];

export const DEFAULT_WORK_TIMERS = Object.freeze({
  start: Object.freeze({ enabled: false, time: "09:00", repeat: "once", protocol: "full_tilt", targetAt: null, projectId: null, threadId: null, lastFiredAt: null, lastResult: null }),
  stop: Object.freeze({ enabled: false, time: "17:00", repeat: "once", mode: "end_now", targetAt: null, lastFiredAt: null, lastResult: null }),
});

const ALLOWED_KEYS = {
  start: ["enabled", "time", "repeat", "protocol", "targetAt", "projectId", "threadId"],
  stop: ["enabled", "time", "repeat", "mode", "targetAt"],
};

const isObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const bad = (message) => Object.assign(new Error(message), { status: 400 });
const finitePos = (v) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null);

/** "HH:MM" -> true when it is a valid 24-hour wall-clock time. */
export function isValidHHMM(v) { return typeof v === "string" && HHMM_RE.test(v); }

/** Local wall-clock "HH:MM" of an epoch ms. */
export function hhmmOf(ms) {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/**
 * Next local wall-clock occurrence of HH:MM strictly after nowMs: today when still ahead, else tomorrow.
 * DST-safe: the calendar day is advanced with setDate (never + 24 h), so a 23 h / 25 h day still lands on HH:MM; a
 * wall time skipped by a spring-forward jump resolves to the first instant after the jump; a repeated fall-back time
 * fires once (the first occurrence; the next computation from just after it lands on tomorrow).
 */
export function computeNextTargetAt(timeHHMM, nowMs) {
  const m = HHMM_RE.exec(String(timeHHMM ?? ""));
  if (!m) throw bad("Time must be HH:MM (00:00–23:59)");
  if (!Number.isFinite(nowMs)) throw bad("now must be a finite epoch ms");
  const h = Number(m[1]); const mi = Number(m[2]);
  const d = new Date(nowMs);
  d.setHours(h, mi, 0, 0);
  if (+d <= nowMs) { d.setDate(d.getDate() + 1); d.setHours(h, mi, 0, 0); }
  return +d;
}

/** Parse an explicit target: epoch ms number, numeric string, or ISO date string. null when absent / invalid. */
export function parseTargetAt(v) {
  if (v == null || v === "") return null;
  if (typeof v === "number") return Number.isFinite(v) && v > 0 ? Math.round(v) : NaN;
  if (typeof v !== "string" || v.length > 64) return NaN;
  if (/^\d{10,16}$/.test(v)) return Number(v);
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : NaN;
}

function cleanTimer(kind, v) {
  const base = DEFAULT_WORK_TIMERS[kind];
  const o = isObj(v) ? v : {};
  const t = { ...base };
  t.enabled = o.enabled === true;
  t.time = isValidHHMM(o.time) ? o.time : base.time;
  t.repeat = REPEATS.includes(o.repeat) ? o.repeat : "once";
  if (kind === "start") {
    t.protocol = START_PROTOCOLS.includes(o.protocol) ? o.protocol : base.protocol;
    t.projectId = typeof o.projectId === "string" && ID_RE.test(o.projectId) ? o.projectId : null;
    t.threadId = typeof o.threadId === "string" && ID_RE.test(o.threadId) ? o.threadId : null;
  } else {
    t.mode = STOP_MODES.includes(o.mode) ? o.mode : base.mode;
  }
  t.targetAt = t.enabled ? finitePos(o.targetAt) : null;
  t.lastFiredAt = finitePos(o.lastFiredAt);
  t.lastResult = typeof o.lastResult === "string" && o.lastResult ? o.lastResult.slice(0, 240) : null;
  return t;
}

/** Minutes-since-midnight of the pre-v2.2.2 shipped Stop Work default (a personal value, never a neutral default). */
const LEGACY_STOP_DEFAULT_MINUTES = 9 * 60 + 58;
const minutesOf = (hhmm) => (isValidHHMM(hhmm) ? Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5)) : -1);

/**
 * v2.2.2 one-time load migration: a stored Stop Work timer that still sits untouched on the old personal default
 * (disabled, never fired) moves to the neutral 17:00 default. Armed, fired or user-chosen times are kept as-is.
 */
export function migrateWorkTimers(v) {
  const t = normalizeWorkTimers(v);
  const s = t.stop;
  if (s.enabled === false && !s.lastFiredAt && minutesOf(s.time) === LEGACY_STOP_DEFAULT_MINUTES) t.stop = { ...s, time: DEFAULT_WORK_TIMERS.stop.time };
  return t;
}

/** Lenient (loading state.json): anything damaged falls back to the defaults; never throws. */
export function normalizeWorkTimers(v) {
  const o = isObj(v) ? v : {};
  return { start: cleanTimer("start", o.start), stop: cleanTimer("stop", o.stop) };
}

function rejectForbidden(obj, where) {
  for (const k of FORBIDDEN_KEYS) if (Object.hasOwn(obj, k)) throw bad(`forbidden key '${k}' in ${where}`);
}

/**
 * Strict (POST /api/work-timers): validate a { start?, stop? } patch and merge it onto `current`. Unknown / prototype
 * keys, bad HH:MM, unknown protocol / mode / repeat and past or absurd targets are rejected with a 400.
 * Setting time or targetAt without `enabled` arms the timer. Returns the full next timers object.
 * isKnownProject / isKnownThread (optional) validate start.projectId / start.threadId.
 */
export function applyWorkTimersPatch(current, patch, nowMs, { isKnownProject = null, isKnownThread = null } = {}) {
  if (!isObj(patch)) throw bad("body must be a JSON object");
  rejectForbidden(patch, "body");
  for (const k of Object.keys(patch)) if (!WORK_TIMER_KINDS.includes(k)) throw bad(`unknown key '${k}' (use start and/or stop)`);
  if (!WORK_TIMER_KINDS.some((k) => k in patch)) throw bad("send a start and/or stop timer");
  const cur = normalizeWorkTimers(current);
  const next = { start: { ...cur.start }, stop: { ...cur.stop } };
  for (const kind of WORK_TIMER_KINDS) {
    if (!(kind in patch)) continue;
    const p = patch[kind];
    if (!isObj(p)) throw bad(`${kind} must be an object`);
    rejectForbidden(p, kind);
    for (const k of Object.keys(p)) if (!ALLOWED_KEYS[kind].includes(k)) throw bad(`unknown ${kind} key '${k}'`);
    const t = next[kind];
    if ("enabled" in p && typeof p.enabled !== "boolean") throw bad(`${kind}.enabled must be true or false`);
    if ("time" in p && !isValidHHMM(p.time)) throw bad(`${kind}.time must be HH:MM (00:00–23:59)`);
    if ("repeat" in p && !REPEATS.includes(p.repeat)) throw bad(`${kind}.repeat must be one of ${REPEATS.join(", ")}`);
    if (kind === "start" && "protocol" in p && !START_PROTOCOLS.includes(p.protocol)) throw bad(`start.protocol must be one of ${START_PROTOCOLS.join(", ")}`);
    if (kind === "stop" && "mode" in p && !STOP_MODES.includes(p.mode)) throw bad(`stop.mode must be one of ${STOP_MODES.join(", ")}`);
    for (const k of ["projectId", "threadId"]) {
      if (!(k in p) || p[k] === null || p[k] === "") continue;
      if (typeof p[k] !== "string" || !ID_RE.test(p[k])) throw bad(`start.${k} must be an id string or null`);
      const known = k === "projectId" ? isKnownProject : isKnownThread;
      if (known && !known(p[k])) throw bad(`unknown start.${k}`);
    }
    let explicit = null;
    if ("targetAt" in p && p.targetAt != null && p.targetAt !== "") {
      explicit = parseTargetAt(p.targetAt);
      if (!Number.isFinite(explicit)) throw bad(`${kind}.targetAt must be an ISO date or epoch ms`);
      if (explicit <= nowMs - 2000) throw bad(`${kind}.targetAt is in the past`);
      if (explicit > nowMs + MAX_AHEAD_MS) throw bad(`${kind}.targetAt is too far ahead`);
    }
    for (const k of ["enabled", "time", "repeat", "protocol", "mode"]) if (k in p) t[k] = p[k];
    for (const k of ["projectId", "threadId"]) if (k in p) t[k] = p[k] || null;
    if (explicit !== null && !("time" in p)) t.time = hhmmOf(explicit);
    if (!("enabled" in p) && ("time" in p || explicit !== null)) t.enabled = true;
    if (!t.enabled) t.targetAt = null;
    else if (explicit !== null) t.targetAt = explicit;
    else if ("time" in p || "enabled" in p || "repeat" in p || t.targetAt === null) t.targetAt = computeNextTargetAt(t.time, nowMs);
  }
  return next;
}

/** Turn one or both timers off. kind: "start" | "stop" | "all". */
export function clearWorkTimers(current, kind) {
  if (!["start", "stop", "all"].includes(kind)) throw bad("kind must be start, stop or all");
  const next = normalizeWorkTimers(current);
  for (const k of kind === "all" ? WORK_TIMER_KINDS : [kind]) next[k] = { ...next[k], enabled: false, targetAt: null };
  return next;
}

/** Public view: the timers plus live remaining times (what GET /api/work-timers and the SSE event carry). */
export function workTimersView(timers, nowMs) {
  const t = normalizeWorkTimers(timers);
  const rem = (x) => (x.enabled && x.targetAt != null ? Math.max(0, x.targetAt - nowMs) : null);
  return { ...t, nowMs, startRemainingMs: rem(t.start), stopRemainingMs: rem(t.stop) };
}

/** State of one timer after it fired (or was skipped) at nowMs: once -> disarmed; daily -> tomorrow's HH:MM. */
export function advanceAfterFire(timer, nowMs, lastResult) {
  const daily = timer.repeat === "daily";
  let targetAt = null;
  if (daily) { try { targetAt = computeNextTargetAt(timer.time, nowMs); } catch { targetAt = null; } }
  return { ...timer, enabled: daily && targetAt !== null, targetAt: daily ? targetAt : null, lastFiredAt: nowMs, lastResult: lastResult ? String(lastResult).slice(0, 240) : null };
}

/**
 * The engine. store: { getWorkTimers(), setWorkTimers(next) }. fireStart(timer) / fireStop(timer) perform the real
 * actions and resolve to { ok, message } (timer.scheduledFor = the target that came due). emit(type, data) -> SSE.
 */
export function createWorkTimerEngine({ store, fireStart, fireStop, emit = () => {}, clock = Date.now, heartbeatMs = HEARTBEAT_MS, horizonMs = ARM_HORIZON_MS }) {
  let heartbeat = null; let armTimer = null; let running = false; let firing = null; let generation = 0;

  /** Repair an enabled timer without a target, and a daily target too far ahead (wall clock jumped backwards). */
  function resync(now) {
    const cur = store.getWorkTimers();
    let changed = false;
    const next = { start: { ...cur.start }, stop: { ...cur.stop } };
    for (const k of WORK_TIMER_KINDS) {
      const t = next[k];
      if (!t.enabled) { if (t.targetAt !== null) { t.targetAt = null; changed = true; } continue; }
      const far = t.repeat === "daily" && t.targetAt !== null && t.targetAt - now > 25 * HOUR;
      if (t.targetAt === null || far) {
        try { t.targetAt = computeNextTargetAt(t.time, now); } catch { t.enabled = false; t.targetAt = null; }
        changed = true;
      }
    }
    if (changed) store.setWorkTimers(next);
    return changed ? next : cur;
  }

  async function runDue() {
    const now = clock();
    const cur = resync(now);
    const stopDue = cur.stop.enabled && cur.stop.targetAt !== null && cur.stop.targetAt <= now;
    const startDue = cur.start.enabled && cur.start.targetAt !== null && cur.start.targetAt <= now;
    if (!stopDue && !startDue) return null;
    const fired = [];
    const outcome = {};
    if (stopDue) {
      let r;
      try { r = await fireStop({ ...cur.stop, scheduledFor: cur.stop.targetAt, firedAt: now }); } catch (e) { r = { ok: false, message: `Stop timer failed: ${String(e?.message || e)}` }; }
      outcome.stop = r || { ok: true };
      fired.push({ kind: "stop", mode: cur.stop.mode, scheduledFor: cur.stop.targetAt, firedAt: now, ...outcome.stop });
    }
    if (startDue && stopDue) {
      // safety first: never resume work past a stop deadline that came due in the same tick
      outcome.start = { ok: false, skipped: true, message: "Start timer skipped — the Stop timer was due at the same time (stop wins)" };
      fired.push({ kind: "start", protocol: cur.start.protocol, scheduledFor: cur.start.targetAt, firedAt: now, ...outcome.start });
    } else if (startDue) {
      let r;
      try { r = await fireStart({ ...cur.start, scheduledFor: cur.start.targetAt, firedAt: now }); } catch (e) { r = { ok: false, message: `Start timer failed: ${String(e?.message || e)}` }; }
      outcome.start = r || { ok: true };
      fired.push({ kind: "start", protocol: cur.start.protocol, scheduledFor: cur.start.targetAt, firedAt: now, ...outcome.start });
    }
    // Re-read after the (async) actions: only a timer whose target is still the one that fired is advanced, so an
    // edit made while the action ran is never overwritten.
    const latest = store.getWorkTimers();
    const next = { start: { ...latest.start }, stop: { ...latest.stop } };
    if (stopDue && latest.stop.targetAt === cur.stop.targetAt) next.stop = advanceAfterFire(latest.stop, now, outcome.stop?.message);
    if (startDue && latest.start.targetAt === cur.start.targetAt) next.start = advanceAfterFire(latest.start, now, outcome.start?.message);
    try { store.setWorkTimers(next); } catch (e) { emit("error", { error: `work timers not saved: ${String(e?.message || e)}` }); }
    emit("workTimers", { ...workTimersView(store.getWorkTimers(), clock()), fired });
    return fired;
  }

  /** One check. Concurrent calls share the in-flight run, so a timer can never fire twice in parallel. */
  function tick() {
    if (firing) return firing;
    firing = runDue().catch((e) => { emit("error", { error: `work timer: ${String(e?.message || e)}` }); return null; })
      .finally(() => { firing = null; arm(); });
    return firing;
  }

  function arm() {
    clearTimeout(armTimer); armTimer = null;
    if (!running) return;
    let cur;
    try { cur = store.getWorkTimers(); } catch { return; }
    const targets = WORK_TIMER_KINDS.map((k) => cur[k]).filter((t) => t.enabled && t.targetAt !== null).map((t) => t.targetAt);
    if (!targets.length) return;
    const delay = Math.max(0, Math.min(horizonMs, Math.min(...targets) - clock()));
    const gen = generation;
    armTimer = setTimeout(() => { if (gen === generation && running) tick(); }, delay);
    armTimer.unref?.();
  }

  return {
    tick,
    /** Re-arm after the timers changed (POST / DELETE). */
    rearm() { arm(); },
    view() { return workTimersView(store.getWorkTimers(), clock()); },
    start() {
      if (running) return;
      running = true;
      heartbeat = setInterval(() => { tick(); }, heartbeatMs);
      heartbeat.unref?.();
      tick(); // fires a timer that came due while HMD was closed / the PC slept, right on boot
    },
    async stop() {
      running = false; generation++;
      clearInterval(heartbeat); heartbeat = null;
      clearTimeout(armTimer); armTimer = null;
      try { await firing; } catch { /* settled */ }
    },
    get running() { return running; },
  };
}
