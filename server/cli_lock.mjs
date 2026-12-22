// v2.5.0 (V2M-04): ONE shared per-CLI safety lock + the ONE provider-seat -> CLI map.
// A binary update / plugin mutation of a CLI (claude, agy, codex, ...) holds that CLI's lock; it fails fast with
// CLI_BUSY while a bee or Queen / Direct run uses the CLI or another mutation already holds it. A run that starts while
// an update holds its CLI waits visibly (`waitFree()`) and re-checks `holder()` in the same synchronous tick as its spawn
// (server/runners.mjs), so no update can ever swap a binary under a live run. No npm dependencies, no timers kept alive.
// v2.5.1 (#13): the exclusion is two-way. Interactive terminals and plugin probes registerActivity() in the same
// synchronous tick as their spawn: an update is refused while one is open, and one is refused while an update runs.
import { execFile } from "node:child_process";
import { execHidden } from "./subprocess.mjs";

/** The single provider-seat -> CLI binary map (an `:account` suffix is stripped by seatToCli()). */
export const SEAT_TO_CLI = Object.freeze({
  claude: "claude", fable: "claude",
  gclaude: "agy", gemini: "agy", agy: "agy",
  codex: "codex",
  opencode: "opencode", cursor: "cursor", grok: "grok", qwen: "qwen", copilot: "copilot", aider: "aider",
});

/** Friendly names for visible "Waiting for … update" statuses. */
export const CLI_DISPLAY_NAMES = Object.freeze({
  claude: "Claude Code", agy: "Antigravity CLI", codex: "Codex CLI", opencode: "OpenCode", cursor: "Cursor Agent CLI",
  grok: "Grok CLI", qwen: "Qwen Code", copilot: "GitHub Copilot CLI", aider: "Aider",
});

/** Worker statuses that mean "this bee is using (or about to use) its CLI". */
export const ACTIVE_WORKER_STATUSES = Object.freeze(["working", "queued", "launching", "starting"]);
/**
 * A run started while an update holds its CLI waits at most this long before it fails with a clear message. Longer than
 * the longest hold (300 s binary update, 180 s plugin mutation), so a slow update never fails a waiting run.
 */
export const CLI_WAIT_TIMEOUT_MS = 330_000;
export const CLI_WAIT_POLL_MS = 200;

const CLI_ID_RE = /^[a-z][a-z0-9_-]{0,31}$/;

/** provider id (`claude`, `gclaude:work`, …) -> CLI id, or null for local servers / unknown seats. */
export function seatToCli(providerId) {
  const seat = String(providerId || "").split(":")[0].toLowerCase();
  return Object.hasOwn(SEAT_TO_CLI, seat) ? SEAT_TO_CLI[seat] : null;
}

/** CLI ids busy because of worker records: ONLY working / queued / launching / starting bees count. */
export function cliIdsFromWorkers(workers) {
  const out = new Set();
  for (const w of Array.isArray(workers) ? workers : []) {
    if (!w || !ACTIVE_WORKER_STATUSES.includes(w.status)) continue;
    const cli = seatToCli(w.providerId || w.provider);
    if (cli) out.add(cli);
  }
  return out;
}

/** CLI ids busy because of live runs (runners.listRuns()): records carry no status — presence means active. */
export function cliIdsFromRuns(runs) {
  const out = new Set();
  for (const r of Array.isArray(runs) ? runs : []) {
    if (!r) continue;
    const cli = seatToCli(r.providerId || r.provider);
    if (cli) out.add(cli);
  }
  return out;
}

// ---------------------------------------------------------------- v2.5.1 activities (terminals, plugin probes)
// Process-wide on purpose: a CLI binary is shared by every lock instance, and terminal.mjs is built without one.
const activities = new Map(); // cli -> Map(id -> kind)
const updating = new Map(); // cli -> number of "binary-update" locks held
const ACTIVITY_TEXT = Object.freeze({ terminal: "an open terminal is using this CLI — close it first", "plugin-probe": "a plugin check is using this CLI — try again in a moment" });

/** Does a binary update hold this CLI right now? Synchronous: check and spawn in the same tick. */
export function isCliUpdating(cli) { return (updating.get(cli) || 0) > 0; }

/**
 * Mark `cli` as in use by a terminal / plugin probe. Returns false (and registers nothing) while an update holds it;
 * otherwise the caller spawns in the SAME tick and must unregisterActivity() when the process ends or fails to start.
 */
export function registerActivity(cli, id, { kind = "terminal" } = {}) {
  assertCli(cli);
  if (isCliUpdating(cli)) return false;
  if (!activities.has(cli)) activities.set(cli, new Map());
  activities.get(cli).set(String(id), kind);
  return true;
}

/** Idempotent: safe to call from exit, close, error and finally alike. */
export function unregisterActivity(cli, id) {
  const m = activities.get(cli);
  if (!m?.delete(String(id))) return false;
  if (!m.size) activities.delete(cli);
  return true;
}

/** Why an update of `cli` must wait for a terminal / probe, or null when none is active. */
export function activityReason(cli) {
  const m = activities.get(cli);
  if (!m?.size) return null;
  const kinds = [...m.values()];
  return ACTIVITY_TEXT[kinds.includes("terminal") ? "terminal" : kinds[0]] || "this CLI is in use";
}

// ---------------------------------------------------------------- v2.5.1 bounded exec that kills the whole tree
/** Extra time for our own tree kill before Node's execFile timeout (direct child only) steps in as a backstop. */
export const TREE_KILL_GRACE_MS = 8_000;

/** Kill a process and everything it started. Resolves once taskkill has finished (never rejects). */
export function killTree(pid) {
  return new Promise((resolve) => {
    if (!pid) return resolve(false);
    if (process.platform !== "win32") {
      try { process.kill(-pid, "SIGKILL"); return resolve(true); } catch { /* not a group leader */ }
      try { process.kill(pid, "SIGKILL"); return resolve(true); } catch { return resolve(false); }
    }
    execHidden("taskkill", ["/F", "/T", "/PID", String(pid)], { timeout: 5_000 }, (err) => resolve(!err));
  });
}

/**
 * Run `execImpl` (execHiddenAsync or a test double) with `opts.timeout` enforced on the whole process TREE. Node's own
 * timeout kills only the direct child, which would leave e.g. npm's node process replacing a binary after the caller
 * released its lock. Resolves only after the kill has been attempted, so awaiting it inside withLock() is enough.
 */
export async function execWithTreeKill(execImpl, file, args, opts = {}, { killImpl = killTree, graceMs = TREE_KILL_GRACE_MS } = {}) {
  const ms = Number(opts.timeout) || 0;
  let child = null; let timer = null; let backstop = null;
  const run = Promise.resolve(execImpl(file, args, {
    ...opts,
    execHelper: opts.execHelper !== undefined ? opts.execHelper : (process.env.HIVEMIND_EXEC_HELPER || null),
    execFileImpl: (f, a, o, cb) => { child = execFile(f, a, { ...o, windowsHide: true, timeout: ms ? ms + graceMs : 0 }, cb); return child; },
  }));
  if (!ms) return run;
  const expired = Symbol("expired");
  try {
    const first = await Promise.race([run, new Promise((resolve) => { timer = setTimeout(resolve, ms, expired); })]);
    if (first !== expired) return first;
    run.catch(() => {}); // the late answer of a killed command is never used
    if (child?.pid) await killImpl(child.pid); // run tree-kill even if wrapper exited, to catch surviving grandchildren
    // let the killed child close its pipes; bounded, so a stuck process can never hold the lock for good
    const late = await Promise.race([run.catch(() => null), new Promise((resolve) => { backstop = setTimeout(resolve, graceMs, null); })]);
    return { ...(late || { stdout: "", stderr: "", code: null }), ok: false, timedOut: true, error: `timed out after ${Math.round(ms / 1000)} s` };
  } finally {
    clearTimeout(timer);
    clearTimeout(backstop);
  }
}

export class CliBusyError extends Error {
  constructor(cli, reason, holder = null) {
    super(reason === "active" ? `${CLI_DISPLAY_NAMES[cli] || cli} is busy: ${activityReason(cli) || "it is in use"}` : reason === "running" ? `${CLI_DISPLAY_NAMES[cli] || cli} is in use by a running bee — try again when it finishes` : `${CLI_DISPLAY_NAMES[cli] || cli} is busy: ${holder?.label || holder?.op || "another update or install"} is running`);
    this.code = "CLI_BUSY";
    this.status = 409;
    this.cli = cli;
    this.reason = reason;
    this.holder = holder;
  }
}

function assertCli(cli) {
  if (typeof cli !== "string" || !CLI_ID_RE.test(cli)) throw new Error(`invalid CLI id: ${String(cli).slice(0, 40)}`);
}

const publicHolder = (rec) => (rec ? { cli: rec.cli, op: rec.op, label: rec.label, since: rec.since } : null);

/**
 * Create the shared lock. `getWorkers()` -> store.state.workers, `getRuns()` -> runners.listRuns(); both are read on
 * every check (never cached) and normalized SEPARATELY (runs have no status field).
 */
export function createCliLock({ getWorkers = () => [], getRuns = () => [], now = Date.now } = {}) {
  const locks = new Map(); // cli -> { cli, op, label, since }
  const wakers = new Set();
  const read = (fn) => { try { return typeof fn === "function" ? fn() : []; } catch { return []; } };

  function busy() {
    const out = cliIdsFromWorkers(read(getWorkers));
    for (const cli of cliIdsFromRuns(read(getRuns))) out.add(cli);
    return out;
  }

  function holder(cli) { return publicHolder(locks.get(cli)); }

  function tryAcquire(cli, { op = "mutation", label = "" } = {}) {
    assertCli(cli);
    if (locks.has(cli)) return { ok: false, code: "CLI_BUSY", reason: "locked", holder: holder(cli) };
    if (busy().has(cli)) return { ok: false, code: "CLI_BUSY", reason: "running", holder: null };
    // only a binary update replaces the file an open terminal / probe runs; a plugin mutation may run next to one
    const isUpdate = op === "binary-update";
    if (isUpdate && activityReason(cli)) return { ok: false, code: "CLI_BUSY", reason: "active", holder: null };
    const rec = { cli, op: String(op || "mutation").slice(0, 40), label: String(label || "").slice(0, 120), since: now() };
    locks.set(cli, rec);
    if (isUpdate) updating.set(cli, (updating.get(cli) || 0) + 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      if (locks.get(cli) === rec) locks.delete(cli);
      if (isUpdate) { const n = updating.get(cli) - 1; if (n > 0) updating.set(cli, n); else updating.delete(cli); }
      for (const wake of [...wakers]) { try { wake(); } catch { /* waiter gone */ } }
    };
    return { ok: true, release };
  }

  /** Acquire, run `fn`, ALWAYS release in finally. Throws CliBusyError (409, code CLI_BUSY) when the CLI is busy. */
  async function withLock(cli, meta, fn) {
    const got = tryAcquire(cli, meta || {});
    if (!got.ok) throw new CliBusyError(cli, got.reason, got.holder);
    try {
      return await fn();
    } finally {
      got.release();
    }
  }

  /**
   * Wait while an update / install holds `cli`. `onWait(holder)` fires once when waiting starts.
   * -> { ok: true } | { ok: false, reason: "timeout" | "aborted", holder }
   */
  async function waitFree(cli, { timeoutMs = CLI_WAIT_TIMEOUT_MS, pollMs = CLI_WAIT_POLL_MS, onWait, signal } = {}) {
    // v2.5.0 (#5): a cancelled caller never gets { ok: true } — checked before EVERY ok return, so an abort and a lock
    // release landing in the same synchronous turn still report "aborted" and the run never spawns.
    if (signal?.aborted) return { ok: false, reason: "aborted", holder: holder(cli) };
    if (!locks.has(cli)) return { ok: true };
    try { onWait?.(holder(cli)); } catch { /* status callback only */ }
    const deadline = now() + Math.max(0, Number(timeoutMs) || 0);
    const step = Math.max(10, Number(pollMs) || CLI_WAIT_POLL_MS);
    while (locks.has(cli)) {
      if (signal?.aborted) return { ok: false, reason: "aborted", holder: holder(cli) };
      const left = deadline - now();
      if (left <= 0) return { ok: false, reason: "timeout", holder: holder(cli) };
      await new Promise((resolve) => {
        let timer = null;
        const done = () => { clearTimeout(timer); wakers.delete(done); signal?.removeEventListener?.("abort", done); resolve(); };
        timer = setTimeout(done, Math.min(step, left));
        timer.unref?.();
        wakers.add(done);
        signal?.addEventListener?.("abort", done, { once: true });
      });
    }
    if (signal?.aborted) return { ok: false, reason: "aborted", holder: holder(cli) };
    return { ok: true };
  }

  /** Every current lock holder (for status views). */
  function holders() { return [...locks.values()].map(publicHolder); }

  return Object.freeze({ busy, holder, holders, tryAcquire, withLock, waitFree });
}
