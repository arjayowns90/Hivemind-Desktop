// Unified runners for official CLIs + local model servers, with process-tree tracking and killing.
// Prompts go through stdin wherever the CLI supports it (never through a shell command line).
// Full assistant output is always kept untruncated, alongside a structured step stream.
//
// Does NOT own: which seat runs (router.mjs), when a bee may start (orchestrator.mjs), or what an update does (cli_lock.mjs).
// Data flow: orchestrator -> startRun -> safety gate and CLI lock -> hidden child process -> stream parser -> events -> one result.
// Partners: subprocess.mjs (hidden launch), run_watch.mjs (awake clock, polls), keystore.mjs (scrubbing), extra_clis.mjs (more CLIs).
// Rules: WRK-01 (prompts over stdin), WRK-24 (every run ends), V2M-04 (CLI lock), BG-01 and BG-02 (no windows, no token), BRW-04, WRK-26.
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scrubWorkerText } from "./keystore.mjs";
import { paidDenyList } from "./extensions.mjs"; // v2.11.0 (MED-05)
import { stripAccessToken, resolveDirectCommand, wrapWithExecHelper, execHidden, execHiddenAsync, psHiddenArgs, withZeroFlashEnv } from "./subprocess.mjs";
import { isValidModelId, MODEL_ID_RE } from "./discovery.mjs";
import { getExtraCliSpec } from "./extra_clis.mjs"; // v2.4 Wave C2: Cursor CLI / Grok Build adapters (stdin-only)
import { ACCOUNT_ENV_VARS } from "./account_pool.mjs"; // v2.4 Wave C2: per-run pooled account config dir
import { createAwakeClock, createPollClassifier, deadlineError, pollError, sleepGap, watchTick } from "./run_watch.mjs"; // v2.8.3 (WRK-24)
import { seatToCli, CLI_DISPLAY_NAMES, CLI_WAIT_TIMEOUT_MS } from "./cli_lock.mjs"; // v2.5.0 shared per-CLI safety lock

export { stripAccessToken, isValidModelId, MODEL_ID_RE };

// ==== Live runs — the one list of everything that can be stopped, and the tree kill ====
/** runId -> { runId, pid, providerId, kind, startedAt, child?, abort?, done } */
export const activeRuns = new Map();
const listeners = new Set();
export function onRunsChanged(fn) { listeners.add(fn); return () => listeners.delete(fn); }
function changed() { for (const fn of listeners) { try { fn(listRuns()); } catch { /* listener error */ } } }

export function listRuns() {
  return [...activeRuns.values()].map(({ runId, pid, providerId, kind, startedAt, label }) => ({ runId, pid, providerId, kind, startedAt, label }));
}

const isWin = process.platform === "win32";

/**
 * Kill a whole OS process tree. Windows: taskkill /T /F.
 * POSIX: SIGTERM to the process group (and pid), wait up to graceMs for exit, then escalate to SIGKILL.
 */
export function killProcessTree(pid, { timeoutMs = 5000, graceMs = 1500, platform = process.platform, killImpl = process.kill } = {}) {
  return new Promise((resolve) => {
    if (!pid) return resolve({ pid, ok: false, error: "no pid" });
    if (platform === "win32") {
      execHidden("taskkill", ["/PID", String(pid), "/T", "/F"], { timeout: timeoutMs }, (err, stdout, stderr) => {
        resolve({ pid, ok: !err, error: err ? String(stderr || err.message).trim().slice(0, 200) : null });
      });
      return;
    }
    let ok = false;
    const tryKill = (target, sig) => { try { killImpl(target, sig); return true; } catch { return false; } };
    // The minus sign means the whole process group, so the programs this one started end with it.
    if (tryKill(-pid, "SIGTERM")) ok = true;
    if (tryKill(pid, "SIGTERM")) ok = true;
    const isAlive = () => tryKill(-pid, 0) || tryKill(pid, 0);
    if (!ok || !isAlive()) return resolve({ pid, ok, escalated: false });
    const deadline = Date.now() + Math.max(0, Math.min(graceMs, timeoutMs));
    const poll = () => {
      if (!isAlive()) return resolve({ pid, ok, escalated: false });
      if (Date.now() >= deadline) {
        if (tryKill(-pid, "SIGKILL")) ok = true;
        if (tryKill(pid, "SIGKILL")) ok = true;
        return resolve({ pid, ok, escalated: true });
      }
      const t = setTimeout(poll, Math.min(50, Math.max(1, deadline - Date.now())));
      t.unref?.();
    };
    const t = setTimeout(poll, Math.min(50, Math.max(1, deadline - Date.now())));
    t.unref?.();
  });
}

// ==== CLI lock — no run starts on a program that is being replaced (V2M-04) ====
// While a binary update / plugin install holds a CLI (server/cli_lock.mjs), a new run of that CLI waits visibly instead
// of spawning a binary that is being replaced. The FINAL holder() check and the spawn (+ activeRuns.set inside
// spawnTracked) happen in ONE synchronous tick, so an update can never start in between.
let cliLock = null;
/** Hand the runner the ONE shared lock (server/index.mjs). null = no lock (isolated tests). */
export function configureCliLock(lock = null) {
  cliLock = lock && typeof lock.holder === "function" && typeof lock.waitFree === "function" ? lock : null;
  return Boolean(cliLock);
}
/** The CLI a provider runs on (claude / agy / codex / …) or null for local servers. */
export function runCliOf(provider) {
  return seatToCli(provider?.id) || (typeof provider?.cli === "string" && provider.cli ? provider.cli : null);
}
const cliWaitText = (cli, holder) => `Waiting for ${CLI_DISPLAY_NAMES[cli] || cli} ${holder?.op === "binary-update" ? "update" : "install"}…`;
/**
 * Spawn only once no update / install holds `cli`. -> { ok: true, handle } | { ok: false, reason, holder }
 * ZERO await between the final cliLock.holder() check and the child process launch.
 */
async function spawnWhenCliFree(cli, launch, { signal = null, onEvent = null, timeoutMs = CLI_WAIT_TIMEOUT_MS, isCancelled = null, revalidate = null } = {}) {
  for (;;) {
    // v2.5.0 (#5): cancellation is checked synchronously right before launch (a Stop during / right after the wait wins)
    if (signal?.aborted || isCancelled?.()) return { ok: false, reason: "aborted", holder: null };
    const held = cliLock && cli ? cliLock.holder(cli) : null;
    if (!held) {
      // v2.5.0 (#6): re-read the LIVE permission before a queued launch — a chat downgraded to Read-Only while this
      // writable run waited is cancelled cleanly instead of spawning with stale writable args.
      const perm = revalidate ? revalidate() : null;
      if (perm) return { ok: false, reason: "permission", error: perm, holder: null };
      return { ok: true, handle: launch() }; // same synchronous tick as the holder() + cancellation checks
    }
    const w = await cliLock.waitFree(cli, { timeoutMs, signal, onWait: (h) => onEvent?.({ type: "status", text: cliWaitText(cli, h) }) });
    if (!w.ok) return { ok: false, reason: w.reason, holder: w.holder || held };
  }
}

/** v2.5.0 (#6): the error text of a queued writable launch whose permission was downgraded meanwhile (null = still allowed). */
export const PERMISSION_DOWNGRADED_ERROR = "conversation permission changed to Read-Only while this run was waiting — the writable launch was cancelled";
export function permissionRevalidator(checkPermission, readOnly) {
  if (readOnly || typeof checkPermission !== "function") return null;
  return () => {
    let v;
    try {
      v = checkPermission({ readOnly: false });
    } catch (e) {
      return String(e?.message || e) || PERMISSION_DOWNGRADED_ERROR;
    }
    if (v === true || v?.ok === true) return null;
    return (v && typeof v === "object" && v.error) ? String(v.error) : PERMISSION_DOWNGRADED_ERROR;
  };
}

// ==== Stop — one run, or every run at once ====
/** v1.2.15: is this run still tracked (its process tree not yet closed)? */
export function isRunActive(runId) { return activeRuns.has(runId); }

const sleepMs = (ms) => new Promise((r) => {
  const t = setTimeout(r, ms);
  t.unref?.();
});
/** Wait until a run leaves the tracked set (its process closed). true = gone within ms. */
async function waitRunGone(runId, ms) {
  const until = Date.now() + Math.max(0, ms);
  while (activeRuns.has(runId)) {
    if (Date.now() >= until) return false;
    await sleepMs(40);
  }
  return true;
}

/**
 * Stop one tracked run (process tree or local fetch).
 * v1.2.15 { confirm: true } (the Stop buttons): after the kill, wait until the process really closed; if it is still
 * there after confirmMs, kill once more (tree kill + direct child kill) and wait again. ok = the process is gone.
 * END NOW (killAll) keeps the fire-and-forget kill.
 */
export async function stopRun(runId, { confirm = false, confirmMs = 4000 } = {}) {
  const r = activeRuns.get(runId);
  if (!r) return { runId, ok: false, error: "not running" };
  r.stopped = true;
  r.cancelWatchdogs?.(); // v2.8.3 (WRK-24): the user's Stop owns this kill from here on
  if (r.abort) {
    // v2.5.0 (#5): abort() is synchronous and every queued launch re-checks signal.aborted / rec.stopped in the SAME
    // tick as spawn(), so once this returns no queued launch of this run can still start a process.
    r.abort.abort();
    // claude-queued: the record is replaced by the spawned child under the same runId, so only drop the queued one
    if (activeRuns.get(runId) === r) {
      activeRuns.delete(runId);
      changed();
    }
    return { runId, ok: true, kind: "local", confirmed: true };
  }
  const res = await killProcessTree(r.pid);
  if (!confirm) return { runId, ...res };
  if (await waitRunGone(runId, confirmMs)) return { runId, pid: r.pid, ok: true, confirmed: true, retried: false };
  const again = await killProcessTree(r.pid);
  try { r.child?.kill?.("SIGKILL"); } catch { /* already gone */ }
  const gone = await waitRunGone(runId, confirmMs);
  return { runId, pid: r.pid, ok: gone, confirmed: gone, retried: true, error: gone ? null : (again.error || res.error || "the process is still running after two stop attempts") };
}

/**
 * END NOW: kill every tracked run.
 * v2.6.0 { confirm: true } (jobRegistry.stopAll, before a workspace is measured or reverted): resolves only once every
 * process really exited, or reports ok: false for the ones that did not. A run that turned from "queued" into a real
 * process between the listing and its stop is caught by one more pass.
 */
export async function killAll({ confirm = false, confirmMs = 4000 } = {}) {
  const stopEach = () => Promise.all([...activeRuns.keys()].map((id) => stopRun(id, confirm ? { confirm: true, confirmMs } : {})));
  const first = await stopEach();
  if (!confirm || !activeRuns.size) return first;
  const again = await stopEach();
  return [...first.filter((r) => !again.some((x) => x.runId === r.runId)), ...again];
}

// ==== Claude account safety — how many Claude runs at once, how far apart, and which keys they see ====
// Consumer-login claude.exe: cap simultaneous processes and space out headless `claude -p` starts.
// API-key mode (opt-in AND an API key present in the environment) bypasses both limits.
// The clock/timer are injectable so tests can drive cooldowns deterministically without real waits.

export const DEFAULT_SAFETY = Object.freeze({
  defaultPermissionMode: "turbo",
  claudeMaxConcurrent: 3, claudeCooldownSec: 5, claudeApiKeyMode: false, preferSafePoolsForLoops: false,
  maxParallelWorkers: 6, localMaxConcurrent: 1, minFreeRamGb: 6, maxCpuPct: 95, maxGpuPct: 85, maxVramPct: 85, singleHeavyTask: true,
  useGitWorktrees: true, // v1.2.5 Wave 3: isolated git worktrees for parallel writable bees (safe no-op outside git)
  workerStallSec: 360, queenStallSec: 240, // v1.2.34 silence watchdog: kill a CLI run with no output for this long (0 = off)
  workerMaxSec: 1800, queenMaxSec: 900, // v2.8.3 (WRK-24) hard run ceiling in awake time (0 = off); same values in state_store.mjs
});
let safety = { ...DEFAULT_SAFETY };
// Anthropic API key from the encrypted key store (server memory only; never logged, never persisted in plain text).
let storedAnthropicKey = null;
let storedOpenAiKey = null; // v1.2.26 audit: only ever used to scrub worker output
/** v1.2.26 audit: env credentials a child process inherits; a worker running `env` must not persist them. */
const SECRET_ENV_NAMES = Object.freeze(["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "GH_TOKEN", "GITHUB_TOKEN", "HIVEMIND_ACCESS_TOKEN"]);

/** v2.8.4 (WRK-26): local image tokens. One of a running bee stays until it is revoked; of the ended ones the last 200 (late output is still scrubbed). */
const liveImageTokens = new Set();
const retiredImageTokens = new Set();
const IMAGE_TOKENS_KEPT = 200;
function retireImageToken(token) {
  if (!liveImageTokens.delete(token)) return;
  retiredImageTokens.add(token);
  if (retiredImageTokens.size > IMAGE_TOKENS_KEPT) retiredImageTokens.delete(retiredImageTokens.values().next().value);
}
/** An environment without the image variables of an outer bee (Hivemind started from a bee's own shell). */
function withoutImageEnv(env) {
  const out = { ...env };
  for (const k of Object.keys(out)) if (/^HIVEMIND_IMAGE_/i.test(k)) delete out[k];
  return out;
}

/** v2.11.0 (MED-04): sign-in tokens to scrub. Rotated ones stay listed for a while: a late output line may still hold one. */
const signInSecrets = new Set();
const SIGN_IN_SECRETS_KEPT = 16;
/** Hand the decrypted stored Anthropic key to the runner (null clears it). Only used when claudeApiKeyMode is ON. */
export function configureSecrets({ anthropicApiKey = null, openaiApiKey = null, extra = [] } = {}) {
  storedAnthropicKey = typeof anthropicApiKey === "string" && anthropicApiKey ? anthropicApiKey : null;
  storedOpenAiKey = typeof openaiApiKey === "string" && openaiApiKey ? openaiApiKey : null;
  for (const v of extra) if (typeof v === "string" && v.length >= 8) { signInSecrets.delete(v); signInSecrets.add(v); }
  while (signInSecrets.size > SIGN_IN_SECRETS_KEPT) signInSecrets.delete(signInSecrets.values().next().value);
  pumpClaude();
  return { hasAnthropicKey: Boolean(storedAnthropicKey) };
}
/** Scrub the stored Anthropic key (and any sk-ant-... key) from worker output before it is emitted or saved. */
export function scrubSecrets(text) {
  return scrubWorkerText(text, [storedAnthropicKey, storedOpenAiKey, ...signInSecrets, ...SECRET_ENV_NAMES.map((n) => process.env[n]), ...liveImageTokens, ...retiredImageTokens]);
}
/** v1.2.26 audit R3: the secrets scrubSecrets() removes (for the streaming scrubber's half-key check; memory only). */
export function secretValues() {
  return [storedAnthropicKey, storedOpenAiKey, ...signInSecrets, ...SECRET_ENV_NAMES.map((n) => process.env[n]), ...liveImageTokens, ...retiredImageTokens].filter((v) => typeof v === "string" && v.length >= 8);
}
const claudeGate = { active: 0, lastStartAt: 0, waiters: [], timer: null };
const REAL_CLOCK = Object.freeze({ now: () => Date.now(), setTimer: (fn, ms) => setTimeout(fn, ms), clearTimer: (t) => clearTimeout(t) });
let clock = REAL_CLOCK;

export function configureSafety(s = {}) {
  const src = s && typeof s === "object" ? s : {};
  safety = Object.fromEntries(Object.keys(DEFAULT_SAFETY).map((k) => [k, k in src ? src[k] : DEFAULT_SAFETY[k]])); // known keys only
  pumpClaude();
  pumpLocal();
  return claudeStatus();
}

/** Inject a clock for tests: { now(), setTimer(fn, ms), clearTimer(t) }. Call with no argument to restore the real clock. */
export function setClaudeClock(c = null) {
  if (claudeGate.timer != null) clock.clearTimer(claudeGate.timer);
  claudeGate.timer = null;
  clock = c ? { ...REAL_CLOCK, ...c } : REAL_CLOCK;
  pumpClaude();
}

/**
 * True only when the user opted in AND an API key is present - either saved in the encrypted key store or set in the
 * environment (the key itself is never read out or logged).
 */
export function apiKeyModeActive(env = process.env) {
  return Boolean(safety.claudeApiKeyMode) && (Boolean(storedAnthropicKey) || Boolean(env.ANTHROPIC_API_KEY));
}

export function claudeLimits() {
  if (apiKeyModeActive()) return { maxConcurrent: Infinity, cooldownMs: 0, apiKeyMode: true };
  return { maxConcurrent: Math.max(1, Math.floor(safety.claudeMaxConcurrent || 1)), cooldownMs: Math.max(0, Math.floor(safety.claudeCooldownSec || 0)) * 1000, apiKeyMode: false };
}

/** Milliseconds until the cooldown allows the next claude -p start (0 = now). */
export function claudeCooldownRemainingMs() {
  const { cooldownMs } = claudeLimits();
  if (!claudeGate.lastStartAt || !cooldownMs) return 0;
  return Math.max(0, claudeGate.lastStartAt + cooldownMs - clock.now());
}

export function claudeStatus() {
  const l = claudeLimits();
  const atCap = claudeGate.active >= l.maxConcurrent;
  const cooldownRemainingMs = claudeCooldownRemainingMs();
  return {
    active: claudeGate.active, queued: claudeGate.waiters.length, lastStartAt: claudeGate.lastStartAt,
    maxConcurrent: l.maxConcurrent === Infinity ? null : l.maxConcurrent, cooldownSec: l.cooldownMs / 1000,
    cooldownRemainingMs, canStartNow: !atCap && cooldownRemainingMs === 0 && claudeGate.waiters.length === 0,
    waitReason: atCap ? "concurrency cap reached" : (cooldownRemainingMs > 0 ? "cooldown" : null),
    apiKeyModeActive: l.apiKeyMode, safety: { ...safety },
  };
}

function pumpClaude() {
  if (claudeGate.timer != null) clock.clearTimer(claudeGate.timer);
  claudeGate.timer = null;
  while (claudeGate.waiters.length) {
    const { maxConcurrent, cooldownMs } = claudeLimits();
    if (claudeGate.active >= maxConcurrent) return; // woken again by release()
    // The pause counts from the last start, not from the last finish: starts close together are what the account limit is about.
    const wait = claudeGate.lastStartAt ? claudeGate.lastStartAt + cooldownMs - clock.now() : 0;
    if (wait > 0) { claudeGate.timer = clock.setTimer(pumpClaude, wait); claudeGate.timer?.unref?.(); return; }
    const w = claudeGate.waiters.shift();
    claudeGate.active++;
    claudeGate.lastStartAt = clock.now();
    let released = false;
    w.resolve(() => {
      if (released) return;
      released = true;
      claudeGate.active--;
      pumpClaude();
    });
  }
}

/** Wait for a claude.exe slot. Resolves to a release() function; rejects if the signal aborts first. */
export function acquireClaudeSlot({ signal } = {}) {
  return new Promise((resolve, reject) => {
    const w = { resolve, reject };
    if (signal) {
      if (signal.aborted) return reject(new Error("cancelled"));
      signal.addEventListener("abort", () => {
        const i = claudeGate.waiters.indexOf(w);
        if (i >= 0) {
          claudeGate.waiters.splice(i, 1);
          reject(new Error("cancelled"));
        }
      }, { once: true });
    }
    claudeGate.waiters.push(w);
    pumpClaude();
  });
}

/** Test helper: forget cooldown/active history. */
export function resetClaudeGate() {
  if (claudeGate.timer != null) clock.clearTimer(claudeGate.timer);
  claudeGate.active = 0;
  claudeGate.lastStartAt = 0;
  claudeGate.waiters.length = 0;
  claudeGate.timer = null;
}

/**
 * Child env for consumer claude.exe. Without claudeApiKeyMode, ANTHROPIC_API_KEY is removed (any letter case) so a key
 * that happens to be set on this PC can never switch the CLI to pay-per-token API billing behind the user's back.
 * With claudeApiKeyMode ON and a key saved in the encrypted key store, that stored key is injected.
 */
export function claudeChildEnv(baseEnv = process.env) {
  const env = { ...baseEnv, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" };
  if (!safety.claudeApiKeyMode) {
    for (const k of Object.keys(env)) if (k.toUpperCase() === "ANTHROPIC_API_KEY") delete env[k];
  } else if (storedAnthropicKey) {
    // API-key mode with a key saved in the encrypted store: hand exactly that key to the child (one canonical name).
    for (const k of Object.keys(env)) if (k.toUpperCase() === "ANTHROPIC_API_KEY") delete env[k];
    env.ANTHROPIC_API_KEY = storedAnthropicKey;
  }
  return env;
}

// ==== Local model gate — how many local models may answer at once ====
// Only settings.safety.localMaxConcurrent local inferences (Ollama / LM Studio / custom) run at once, so parallel
// workers cannot exhaust VRAM / RAM. Extra local runs wait in FIFO order and can be stopped while waiting.

const localGate = { active: 0, waiters: [] };

export function localLimit() {
  const n = safety.localMaxConcurrent;
  return Number.isInteger(n) && n >= 1 ? n : 1;
}

export function localStatus() {
  return { active: localGate.active, queued: localGate.waiters.length, maxConcurrent: localLimit() };
}

function pumpLocal() {
  while (localGate.waiters.length && localGate.active < localLimit()) {
    const w = localGate.waiters.shift();
    localGate.active++;
    let released = false;
    w.resolve(() => {
      if (released) return;
      released = true;
      localGate.active--;
      pumpLocal();
    });
  }
}

/** Wait for a local-inference slot. Resolves to release(); rejects if the signal aborts first. */
export function acquireLocalSlot({ signal } = {}) {
  return new Promise((resolve, reject) => {
    const w = { resolve, reject };
    if (signal) {
      if (signal.aborted) return reject(new Error("cancelled"));
      signal.addEventListener("abort", () => {
        const i = localGate.waiters.indexOf(w);
        if (i >= 0) {
          localGate.waiters.splice(i, 1);
          reject(new Error("cancelled"));
        }
      }, { once: true });
    }
    localGate.waiters.push(w);
    pumpLocal();
  });
}

/** Test helper. */
export function resetLocalGate() {
  localGate.active = 0;
  localGate.waiters.length = 0;
}

// ==== Spawn and watchdogs — start one child, notice when it hangs, end it once (WRK-24) ====
/** v1.2.34: a watchdog that fires this much later than planned means the PC slept: the run gets a fresh window instead. */
const STALL_SLEEP_GRACE_MS = 30_000;

/**
 * Spawn a tracked child. stdout is split into lines for onLine; stderr goes to onStderr.
 * Returns { runId, pid, child, done: Promise<{ code, signal, stopped, stalled?, error? }> }.
 * v1.2.34 stallTimeoutMs (0 = off): no stdout / stderr for that long -> the process tree is killed and `done` resolves at
 * once with { stalled: true, error: "stalled: no output for <N>s" }, so the run, the Claude gate and the worker slot are
 * released immediately. Every output chunk restarts the timer.
 * v2.8.3 (WRK-24) two more watchdogs, independent of that one, whichever fires first wins; both count awake time only:
 * - pollStallMs (default 2x stallTimeoutMs, at least 10 min; off when that is off): the caller reports what the output
 *   means with markPoll() / markProgress(); pollStreakMin polls in a row spanning that long -> stallKind "poll".
 * - maxRunMs (default 0 = none, so callers with their own timeout inherit nothing): counted from this spawn -> "deadline".
 * Both resolve { stalled: true, timedOut: true, stallKind }; silence keeps timedOut: false with stallKind "silence".
 * killConfirmed (watchdog kills only): false = the process never reported its exit, so it may still be running.
 * Zero-flash: npm `.cmd` Node shims are launched as `node <script>` directly (cmd.exe never spawned); other batch
 * files fall back to cmd.exe /d /s /c with strict argument quoting. windowsHide is always on.
 */
/** v2.8.3: a bee that only polls a running command is stopped after this long at the earliest (else 2x its silence limit). */
export const POLL_STALL_MIN_MS = 600_000;
/** v2.8.3: after a kill, how long to wait for the process to really be gone before the tree is killed once more. */
const KILL_EXIT_WAIT_MS = 2000;
/** v2.8.3: the longest one tree kill may take before the exit is awaited anyway (killProcessTree gives up after 5 s). */
const KILL_CALL_MAX_MS = 8000;
/**
 * v2.8.3 (WRK-24): kill a child's process tree and wait for its real exit; a second try when the exit did not come.
 * Resolves true = the process is gone, false = it never said so (bounded: a process that refuses to die holds nobody up).
 * An "error" event is no exit: Node also emits it when a kill FAILED. It only counts for a program that never started.
 */
export function treeKiller(child, { killTree = killProcessTree, waitMs = KILL_EXIT_WAIT_MS, killMs = KILL_CALL_MAX_MS } = {}) {
  const exited = new Promise((r) => { child.once("exit", () => r(true)); child.once("error", () => { if (!child.pid) r(true); }); });
  const within = async (p, ms) => {
    let timer;
    try {
      return await Promise.race([p, new Promise((r) => { timer = setTimeout(() => r(false), ms); })]);
    } finally {
      clearTimeout(timer);
    }
  };
  return async () => {
    for (let n = 0; n < 2; n++) {
      try { await within(killTree(child.pid), killMs); } catch { /* best effort */ }
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
      if (await within(exited, waitMs)) return true;
    }
    return false;
  };
}
/** v1.3.33: max times an actively working (CPU/I/O) silent process tree may extend its stall window (10x total = 60m at 360s). */
export const STALL_MAX_EXTENSIONS = 9;
const STALL_ACTIVITY_MIN_MS = 10_000;

/**
 * v1.3.33: check whether `rootPid` or any descendant process is actively consuming CPU or disk I/O
 * across two samples 500 ms apart. Runs ONLY when a real silence timer expires (>= 10 s).
 * Zero console flash on Windows (uses execHiddenAsync + psHiddenArgs); bounded timeout; fails closed (false).
 */
export async function sampleProcessTreeActivity(rootPid, { execImpl = execHiddenAsync, platform = process.platform, sampleMs = 500 } = {}) {
  const pid = Number(rootPid);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (platform !== "win32") return false;
  const wait = Math.max(100, Math.min(2000, Math.floor(sampleMs)));
  const script = [
    `$root = ${pid}`,
    `function Get-TreeTotals($r) {`,
    `  $all = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Select-Object ProcessId, ParentProcessId, KernelModeTime, UserModeTime, ReadTransferCount, WriteTransferCount`,
    `  if (-not $all) { return $null }`,
    `  $set = New-Object 'System.Collections.Generic.HashSet[int]'`,
    `  [void]$set.Add($r)`,
    `  $changed = $true`,
    `  while ($changed) { $changed = $false; foreach ($p in $all) { if ($set.Contains([int]$p.ParentProcessId) -and -not $set.Contains([int]$p.ProcessId)) { [void]$set.Add([int]$p.ProcessId); $changed = $true } } }`,
    `  $cpu = [decimal]0; $io = [decimal]0; $cnt = 0`,
    `  foreach ($p in $all) { if ($set.Contains([int]$p.ProcessId)) { $cnt++; $cpu += [decimal]$p.KernelModeTime + [decimal]$p.UserModeTime; $io += [decimal]$p.ReadTransferCount + [decimal]$p.WriteTransferCount } }`,
    `  return @{ cnt = $cnt; cpu = $cpu; io = $io }`,
    `}`,
    `$a = Get-TreeTotals $root; if (-not $a -or $a.cnt -eq 0) { Write-Output 'IDLE'; exit 0 }`,
    `Start-Sleep -Milliseconds ${wait}`,
    `$b = Get-TreeTotals $root; if (-not $b -or $b.cnt -eq 0) { Write-Output 'IDLE'; exit 0 }`,
    `$dCpuMs = ($b.cpu - $a.cpu) / 10000; $dIo = $b.io - $a.io`,
    `if ($dCpuMs -ge 50 -or $dIo -ge 4096) { Write-Output 'ACTIVE' } else { Write-Output 'IDLE' }`,
  ].join("; ");
  try {
    const res = await execImpl("powershell.exe", psHiddenArgs(["-Command", script]), { timeout: wait + 6000 });
    return /\bACTIVE\b/.test(String(res?.stdout || ""));
  } catch {
    return false;
  }
}

export function spawnTracked(file, args = [], { cwd = process.cwd(), env = process.env, stdinText = null, providerId = "custom", kind = "cli", label = "", onLine, onStderr, runId: givenRunId = null, stallTimeoutMs = 0, checkActivity = null, maxStallExtensions = STALL_MAX_EXTENSIONS, onStallExtend = null, exitDrainMs = 1500, resultGraceMs = 4000, maxRunMs = 0, pollStallMs = null, pollStreakMin = 3, watchTickMs = null, workerId = null, now = Date.now } = {}) {
  // v1.2.24: EVERY automated bee run enters a Windows kill-on-close Job Object (`--reap-tree`), so clicking Stop,
  // END NOW, or closing Hivemind Desktop terminates 100 % of descendants (including detached/reparented subshells,
  // bash test loops, and child GUI apps). Interactive CLI Terminal / sign-in sessions still keep `reapTree: false`.
  const r = wrapWithExecHelper(resolveDirectCommand(file, args), { reapTree: true });
  const extra = r.viaCmd ? { windowsVerbatimArguments: true } : {};
  const childEnv = withZeroFlashEnv(stripAccessToken(env));
  delete childEnv.HIVEMIND_EXEC_HELPER;
  // Its own process group outside Windows, so a tree kill reaches the grandchildren too. On Windows the job object above does that.
  const child = spawn(r.file, r.args, { cwd, env: childEnv, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, detached: !isWin, ...extra });
  const runId = givenRunId || `run_${crypto.randomBytes(6).toString("hex")}`;
  const rec = { runId, pid: child.pid, providerId, kind, label, startedAt: Date.now(), child, stopped: false, ...(workerId ? { workerId } : {}) };
  activeRuns.set(runId, rec);
  changed();
  let buf = "";
  let settled = false;
  let killing = false;
  const stallMs = Number.isFinite(stallTimeoutMs) && stallTimeoutMs > 0 ? stallTimeoutMs : 0;
  const maxExt = Number.isInteger(maxStallExtensions) && maxStallExtensions >= 0 ? maxStallExtensions : STALL_MAX_EXTENSIONS;
  let stallTimer = null;
  let stallDueAt = 0;
  let onStall = null;
  let stallExtensions = 0;
  let exitTimer = null;
  let resultTimer = null;
  let childExited = false;
  const drainMs = Number.isFinite(exitDrainMs) && exitDrainMs >= 0 ? exitDrainMs : 1500;
  const resGraceMs = Number.isFinite(resultGraceMs) && resultGraceMs >= 0 ? resultGraceMs : 4000;
  // v2.8.3 (WRK-24): passive-poll streak + hard run ceiling, both in awake time that starts now, at the real spawn
  const maxMs = Number.isFinite(maxRunMs) && maxRunMs > 0 ? maxRunMs : 0;
  const pollMs = Number.isFinite(pollStallMs) && pollStallMs >= 0 ? pollStallMs : (stallMs ? Math.max(2 * stallMs, POLL_STALL_MIN_MS) : 0);
  const tick = watchTick(Math.min(maxMs || Infinity, pollMs || Infinity), watchTickMs);
  const awake = createAwakeClock({ now, sleepGapMs: sleepGap(tick) });
  let watchTimer = null;
  let pollStreak = 0;
  let pollSince = 0;
  let pollDue = 0;
  let inChunk = false;
  /** Is this run already over, being ended, or owned by someone else? Checked before a watchdog kills and after every await. */
  const finished = () => settled || killing || childExited || Boolean(resultTimer) || rec.stopped;
  const cancelWatchdogs = () => {
    clearTimeout(stallTimer);
    clearInterval(watchTimer);
  };
  rec.cancelWatchdogs = cancelWatchdogs;
  let terminateRun = async () => false;
  const killIfPolling = () => { if (pollDue) void terminateRun("poll", pollError(pollDue)); };
  const markProgress = () => {
    pollStreak = 0;
    pollDue = 0;
  };
  const markPoll = () => {
    if (!pollMs || finished()) return;
    const at = awake.read();
    if (!pollStreak) pollSince = at;
    pollStreak++;
    if (pollStreak >= pollStreakMin && at - pollSince >= pollMs) pollDue = at - pollSince;
    if (!inChunk) killIfPolling(); // inside a chunk: read it to the end first, its result or progress may be right behind
  };
  const alive = ({ resetExtensions = false } = {}) => {
    if (resetExtensions) stallExtensions = 0;
    if (!stallMs || finished()) return;
    stallDueAt = Date.now() + stallMs;
    if (stallTimer) stallTimer.refresh(); else stallTimer = setTimeout(() => onStall?.(), stallMs);
  };
  rec.keepAlive = () => {
    if (finished()) return;
    markProgress();
    alive({ resetExtensions: true });
  };
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    if (settled || killing)
      return; // a stalled run is already being killed: drop anything its dying process still prints
    alive({ resetExtensions: true });
    buf += chunk;
    let i;
    inChunk = true;
    try {
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, "");
        buf = buf.slice(i + 1);
        onLine?.(line);
      }
    } finally { inChunk = false; }
    killIfPolling();
  });
  child.stderr.on("data", (c) => {
    if (settled || killing) return;
    alive({ resetExtensions: true });
    onStderr?.(c);
  });
  child.stdin.on("error", () => { /* child exited before reading stdin */ });
  if (stdinText != null) child.stdin.end(stdinText, "utf8"); else child.stdin.end();
  let markResult = () => {};
  const done = new Promise((resolve) => {
    const fin = (code, signal, error, stallKind = null, killConfirmed = true) => {
      if (settled) return;
      settled = true;
      cancelWatchdogs();
      clearTimeout(exitTimer);
      clearTimeout(resultTimer);
      if (buf) {
        onLine?.(buf);
        buf = "";
      }
      activeRuns.delete(runId);
      changed();
      const kind = rec.stopped ? null : stallKind; // a Stop that arrives while a watchdog already kills is still the user's Stop
      resolve({ code, signal, stopped: rec.stopped, error: stallKind && !kind ? undefined : error, ...(kind ? { stalled: true, killConfirmed } : {}), timedOut: kind === "poll" || kind === "deadline", stallKind: kind });
    };
    // v1.3.0: the full process tree is gone BEFORE fin() releases worker slots & the Claude gate, so a dying child can never
    // keep writing files while the next bee starts.
    const killTree = treeKiller(child);
    // v2.8.3 (WRK-24): the ONE way a watchdog ends a run. The claim is synchronous, so of several watchdogs, a result, an
    // exit and a Stop only the first one acts, and nothing is killed or settled twice.
    terminateRun = async (stallKind, error) => {
      if (finished()) return false;
      killing = true;
      cancelWatchdogs();
      clearTimeout(exitTimer);
      rec.stalled = true;
      const gone = await killTree();
      try { child.stdout?.destroy(); } catch { /* ignore */ }
      try { child.stderr?.destroy(); } catch { /* ignore */ }
      fin(null, null, gone ? error : `${error}; its process may still be running`, stallKind, gone);
      return true;
    };
    onStall = async () => {
      if (finished()) return;
      // A timer this late means the PC was asleep. The bee was not silent, so it gets a fresh window.
      if (Date.now() - stallDueAt > STALL_SLEEP_GRACE_MS) {
        alive();
        return;
      }
      // v1.3.33: before killing a silent CLI, check whether its process tree is actually doing CPU/disk I/O
      // (e.g. a quiet multi-drive scan or long build). Only runs for real timeouts (>= 10s) or injected checkActivity.
      const probe = typeof checkActivity === "function" ? checkActivity : (stallMs >= STALL_ACTIVITY_MIN_MS ? sampleProcessTreeActivity : null);
      if (probe && stallExtensions < maxExt && child.pid) {
        // Remembered first: output that arrives while the probe runs moves this time, and that proves the bee is alive.
        const dueBeforeProbe = stallDueAt;
        let busy = false;
        try { busy = Boolean(await probe(child.pid)); } catch { busy = false; }
        if (finished() || stallDueAt !== dueBeforeProbe) return;
        if (busy) {
          stallExtensions++;
          try {
            onStallExtend?.({ extensions: stallExtensions, elapsedSec: Math.round((Date.now() - rec.startedAt) / 1000) });
          } catch { /* ignore */ }
          alive();
          return;
        }
      }
      await terminateRun("silence", `stalled: no output for ${Math.round(stallMs / 100) / 10}s`);
    };
    if (maxMs || pollMs) {
      watchTimer = setInterval(() => {
        // setImmediate: output that already arrived (the final result) is read before the run is ended
        if (awake.read() >= maxMs && maxMs) setImmediate(() => void terminateRun("deadline", deadlineError(maxMs)));
      }, tick);
      watchTimer.unref?.();
    }
    // v2.1.1: if the CLI emits its final structured `result` event but never exits (e.g. waiting on a detached
    // background grandchild or inherited stdout/stderr handle), finish cleanly after `resGraceMs` instead of
    // hanging for 360 s and falsely failing as `stalled`.
    markResult = () => {
      if (settled || killing || childExited || resultTimer || resGraceMs <= 0) return;
      cancelWatchdogs();
      resultTimer = setTimeout(async () => {
        if (settled || killing || childExited) return;
        killing = true;
        clearTimeout(exitTimer);
        await killTree();
        try { child.stdout?.destroy(); } catch { /* ignore */ }
        try { child.stderr?.destroy(); } catch { /* ignore */ }
        fin(0, null);
      }, resGraceMs);
    };
    alive();
    // v2.8.3: once it started, an error event means a failed kill, not an end; its exit / close events still end the run
    child.on("error", (e) => { if (!killing && !child.pid) fin(null, null, e.message); });
    // v2.1.1: once the CLI process itself exits, cancel the stall watchdog immediately and drain stdout/stderr
    // for at most `drainMs` — a leftover background grandchild holding an inherited pipe must never hang
    // `child.on("close")` until the stall watchdog falsely marks completed work as stalled.
    child.on("exit", (code, signal) => {
      childExited = true;
      cancelWatchdogs();
      clearTimeout(resultTimer);
      if (settled || killing) return;
      if (drainMs <= 0) {
        try { child.stdout?.destroy(); } catch { /* ignore */ }
        try { child.stderr?.destroy(); } catch { /* ignore */ }
        fin(code, signal);
        return;
      }
      exitTimer = setTimeout(() => {
        if (settled || killing) return;
        try { child.stdout?.destroy(); } catch { /* ignore */ }
        try { child.stderr?.destroy(); } catch { /* ignore */ }
        fin(code, signal);
      }, drainMs);
    });
    child.on("close", (code, signal) => { if (!killing) fin(code, signal); });
  });
  return { runId, pid: child.pid, child, done, markResult, markPoll, markProgress };
}

// ==== Command lines — which flags each CLI gets, and what a read-only run may touch ====

const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
export function normEffort(e, fallback = "medium") { return EFFORTS.includes(e) ? e : fallback; }
/** v1.2.6: effort "none" = a model without an effort control (e.g. Haiku 4.5): no --effort flag is passed at all. */
export const NO_EFFORT = "none";

// ---------------------------------------------------------------- v1.2.5 Claude bee MCP servers
// Claude bees used to start with a bare `--strict-mcp-config` and no config file, which stripped EVERY MCP server the
// user had enabled. Now: no strict flag ever; Claude loads its own configured servers, HMD-managed enabled servers are
// added with `--mcp-config <file>` and servers switched off in the Extensions manager are blocked per tool prefix.
let mcpLaunch = { mcpConfig: null, disallow: [], dataDir: null };
let fallbackMcpDir = null;
const MCP_TOOL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
/** Set the Claude bee MCP launch options: { mcpConfig: path | null, disallow: [server names], dataDir?: path }. */
export function configureMcp({ mcpConfig = null, disallow = [], dataDir = undefined } = {}) {
  mcpLaunch = {
    mcpConfig: typeof mcpConfig === "string" && mcpConfig ? mcpConfig : null,
    disallow: (Array.isArray(disallow) ? disallow : []).filter((n) => typeof n === "string" && MCP_TOOL_NAME_RE.test(n)).slice(0, 100),
    dataDir: dataDir === undefined ? mcpLaunch.dataDir : (typeof dataDir === "string" && dataDir ? dataDir : null),
  };
  return { ...mcpLaunch };
}
// v2.3 (BRW-04): per-run scoped browser token for the agent browser bridge (server/agent_browser.mjs). The hook mints a
// short-lived HIVEMIND_BROWSER_TOKEN (accepted ONLY by /api/agent-browser/action + /snapshot, never the access token,
// BG-02) before a CLI bee starts and revokes it as soon as that run ends, however it ends.
let agentBrowserHook = null;
/** hook: { mint({ scope, label, tabKey }) -> { env: { HIVEMIND_BROWSER_TOKEN, HIVEMIND_BROWSER_URL, ... }, revoke() } } | null. */
export function configureAgentBrowser(hook = null) {
  agentBrowserHook = hook && typeof hook.mint === "function" ? hook : null;
  return Boolean(agentBrowserHook);
}
/** Mint the run's browser env (never HIVEMIND_ACCESS_TOKEN). Returns { env, revoke } where revoke() is idempotent. */
export function mintRunBrowserEnv({ scope = null, label = "", tabKey = null } = {}) {
  if (!agentBrowserHook) return { env: {}, revoke: () => {} };
  let minted = null;
  try { minted = agentBrowserHook.mint({ scope, label, ...(tabKey ? { tabKey } : {}) }); } catch { minted = null; }
  const env = {};
  for (const [k, v] of Object.entries(minted?.env || {})) if (/^HIVEMIND_BROWSER_[A-Z_]+$/.test(k) && typeof v === "string") env[k] = v;
  let done = false;
  return { env, revoke: () => {
    if (done) return;
    done = true;
    try { minted?.revoke?.(); } catch { /* already gone */ }
  } };
}
// v2.8.4 (WRK-25): the same pattern for the local image generator (server/local_image.mjs): a short-lived token that opens
// POST /api/tools/local-image only. Never minted for a read-only run; revoking it also ends the picture the bee waits for.
let localImageHook = null;
/** hook: { mint({ workerId }) -> { env: { HIVEMIND_IMAGE_TOKEN, HIVEMIND_IMAGE_URL, ... }, revoke() } | null } | null. */
export function configureLocalImage(hook = null) {
  localImageHook = hook && typeof hook.mint === "function" ? hook : null;
  return Boolean(localImageHook);
}
/** Mint the run's image env (never HIVEMIND_ACCESS_TOKEN). Returns { env, revoke } where revoke() is idempotent. */
export function mintRunImageEnv({ workerId = null } = {}) {
  if (!localImageHook || !workerId) return { env: {}, revoke: () => {} };
  let minted = null;
  try { minted = localImageHook.mint({ workerId }); } catch { minted = null; }
  const env = {};
  for (const [k, v] of Object.entries(minted?.env || {})) if (/^HIVEMIND_IMAGE_[A-Z_]+$/.test(k) && typeof v === "string") env[k] = v;
  const token = env.HIVEMIND_IMAGE_TOKEN;
  if (token) liveImageTokens.add(token);
  let done = false;
  return { env, revoke: () => { if (done) return; done = true; if (token) retireImageToken(token); try { minted?.revoke?.(); } catch { /* already gone */ } } };
}
/**
 * v2.8.4 (WRK-25): this bee waits for a picture (queued or rendering), so it is not hanging: its silence and poll watchdogs
 * start over. The run's hard time limit is not moved. Returns how many live runs were told.
 */
export function noteRunProgress(workerId) {
  let n = 0;
  if (workerId) for (const rec of activeRuns.values()) if (rec.workerId === workerId && rec.keepAlive) {
    rec.keepAlive();
    n++;
  }
  return n;
}
export function mcpLaunchOptions() { return { ...mcpLaunch, disallow: [...mcpLaunch.disallow] }; }

// v1.2.5: read-only Claude runs (the Queen, Read-Only mode, END NOW) run under bypassPermissions, and `--tools` only
// limits BUILT-IN tools, so they must never load an MCP server: `--strict-mcp-config` with an explicit empty config file.
// v1.3.0: kept inside <dataDir> (never predictable %TEMP%\hivemind-mcp-none.json).
export const EMPTY_MCP_CONFIG = Object.freeze({ mcpServers: {} });
/** v2.5.0 (PLG-03): read-only Claude runs pass `--settings` with every hook disabled (never `--bare`: it breaks Claude Max OAuth). */
export const CLAUDE_READONLY_SETTINGS = Object.freeze({ disableAllHooks: true });
export function emptyMcpConfigPath(dir = null) {
  let targetDir = dir || mcpLaunch.dataDir;
  if (!targetDir) {
    if (!fallbackMcpDir) fallbackMcpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-mcp-"));
    targetDir = fallbackMcpDir;
  }
  const file = path.join(targetDir, "hivemind-mcp-none.json");
  const body = JSON.stringify(EMPTY_MCP_CONFIG);
  try {
    fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
    if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== body) fs.writeFileSync(file, body, { mode: 0o600 });
  } catch { /* fall back below */ }
  return file;
}

// v1.2.14: built-in tools of a read-only Claude run (the Queen, Read-Only / Deep research runs). The two web tools are
// added ONLY for a message the user sent with 🌐 Web search or 🔬 Deep research switched on: a read-only run can read
// project files, so web access stays an explicit per-message choice instead of an always-on default.
export const CLAUDE_READONLY_TOOLS = "Read,Grep,Glob";
export const CLAUDE_WEB_TOOLS = "WebSearch,WebFetch";

/** v1.2.33: Claude Code models without an effort control (Haiku): never sent `--effort`, whatever the slot asked for. */
export const CLAUDE_NO_EFFORT_RE = /^claude-haiku-/;
/** Claude Code's sub-agent tool (both its names; an unknown name in the deny list is ignored by the CLI). */
export const CLAUDE_SUBAGENT_TOOLS = Object.freeze(["Task", "Agent"]);
/** Absolute folder in Claude Code permission-rule form: "C:\\Art Files" -> "//c/Art Files", "/srv/art" -> "//srv/art". */
export function claudeRulePath(dir) {
  const p = path.resolve(dir).replace(/\\/g, "/").replace(/\/+$/, "");
  const m = /^([a-z]):(.*)$/i.exec(p);
  return m ? `//${m[1].toLowerCase()}${m[2]}` : `/${p}`;
}
export function buildClaudeArgs({ model, effort, readOnly, resume, addDirs = [], mcpConfig = mcpLaunch.mcpConfig, disallowMcp = mcpLaunch.disallow, emptyMcpConfig = emptyMcpConfigPath, web = false, noSubagents = false, readOnlyDirs = [], cwd = null, configDir = null, homeDir = os.homedir() }) {
  const mid = model || "claude-opus-5-5";
  // v1.2.34: partial messages are the watchdog's heartbeat (without them a long reply or file write prints nothing until
  // its whole block is finished). The stream parser ignores them; the complete messages still follow.
  const a = ["-p", "--verbose", "--output-format", "stream-json", "--include-partial-messages", "--model", mid, ...(effort === NO_EFFORT || CLAUDE_NO_EFFORT_RE.test(mid) ? [] : ["--effort", normEffort(effort, "medium")])];
  if (readOnly) {
    // No MCP servers at all: strict mode + an explicit empty config (verified on disk, else the inline JSON form).
    const f = typeof emptyMcpConfig === "function" ? emptyMcpConfig() : emptyMcpConfig;
    let ok = false;
    try {
      ok = Boolean(f) && JSON.stringify(JSON.parse(fs.readFileSync(f, "utf8"))) === JSON.stringify(EMPTY_MCP_CONFIG);
    } catch {
      ok = false;
    }
    a.push("--strict-mcp-config", "--mcp-config", ok ? f : JSON.stringify(EMPTY_MCP_CONFIG));
    a.push("--tools", web === true ? `${CLAUDE_READONLY_TOOLS},${CLAUDE_WEB_TOOLS}` : CLAUDE_READONLY_TOOLS, "--permission-mode", "bypassPermissions");
    // v2.5.0 (PLG-03): no plugin / user hook may fire inside a read-only run (fresh or resumed). Never `--bare`, which
    // also drops the Claude Max OAuth sign-in; `--settings` only switches hooks off for this one child.
    a.push("--settings", JSON.stringify(CLAUDE_READONLY_SETTINGS));
  } else {
    // Writable runs keep the user's own servers: only an existing HMD config file is added, never with strict mode.
    if (mcpConfig && fs.existsSync(mcpConfig)) a.push("--mcp-config", mcpConfig);
    const blocked = (disallowMcp || []).filter((n) => MCP_TOOL_NAME_RE.test(n));
    // v2.6.0 Studio (noSubagents): a department worker is the last tier, so the CLI's own sub-agent tool is switched off
    // v2.11.0 (MED-05): paid servers are denied on every writable run, however and wherever they were registered
    const paid = paidDenyList({ homeDir, cwd, configDir });
    const denied = [...[...new Set([...blocked, ...paid])].map((n) => `mcp__${n}`), ...(noSubagents ? CLAUDE_SUBAGENT_TOOLS : [])];
    if (denied.length) a.push("--disallowedTools", denied.join(","));
    a.push("--dangerously-skip-permissions");
    // v2.6.0 Studio (readOnlyDirs): extra project folders may be read; deny rules beat --dangerously-skip-permissions
    const ro = readOnlyDirs.filter((d) => d && fs.existsSync(d));
    if (ro.length) {
      a.push("--settings", JSON.stringify({ permissions: { deny: ro.map((d) => `Edit(${claudeRulePath(d)}/**)`) } }));
      for (const d of ro) a.push("--add-dir", d);
    }
  }
  if (resume) a.push("--resume", resume);
  for (const d of addDirs) if (d && fs.existsSync(d)) a.push("--add-dir", d);
  return a;
}

const AGY_SUFFIX_RE = /-(low|medium|high|xhigh)$/;
/**
 * v1.2.33: ONE canonical agy model id + effort pair. agy.exe rejects a model whose effort suffix disagrees with
 * `--effort` (`gemini-4-neon-medium --effort low` -> "conflicts with --effort=low"), so the flag always repeats the
 * suffix: an id that already carries a suffix keeps it (and its effort wins), "max" becomes "xhigh", and Claude /
 * Gemini Carbon top out at "high". Orchestrator ids have no effort variants: effort null = no `--effort` flag at all.
 */
export function resolveAgyModel(model, effort) {
  const m = model || "gemini-4-neon";
  if (/orchestrator/.test(m)) return { model: m, effort: null };
  const own = AGY_SUFFIX_RE.exec(m);
  if (own) return { model: m, effort: own[1] };
  let e = normEffort(effort, "medium");
  if (e === "max") e = "xhigh";
  if (e === "xhigh" && /^(claude|gemini-4-carbon)/.test(m)) e = "high";
  return { model: `${m}-${e}`, effort: e };
}

/** agy model ids carry an effort suffix (e.g. claude-opus-5-5-high). */
export function agyModelId(model, effort) { return resolveAgyModel(model, effort).model; }

/**
 * v1.2.34: shell commands a read-only agy run may use. Headless agy cannot ask for permission: any other command is
 * auto-denied and ends the turn with an empty reply. Verified live on agy 1.5.30: a rule matches the EXACT command line
 * (no globs: `command(git status*)` never matches), so extra arguments, chaining and redirects all stay denied.
 */
export const AGY_READONLY_SETTINGS = JSON.stringify({ permissions: { allow: ["git status", "git status --short", "git log", "git diff", "git diff --stat"].map((c) => `command(${c})`) } });

/**
 * v1.2.33: the prompt is NEVER on the agy command line. It is piped over stdin (print mode implied by
 * --output-format stream-json): a long Queen / Fast Coordinator prompt used to overflow the 32,767-char Windows
 * command line and crashed the launch with ENAMETOOLONG. `prompt` is accepted for call-site compatibility only.
 * v2.4.1 (WRK-17): stdin uses agy's official `--input-format stream-json` (one NDJSON user event, `agyStdinLine()`).
 * The old `--input-format text` scanner cut stdin near ~64 KB, which forced the tiny 48 KB prompt cap; stream-json
 * takes 90+ KB prompts whole (verified live), so `CLI_PROMPT_MAX_BYTES.agy` is 256 KB.
 * v2.8.0: a read-only run also gets `--mode plan`: agy itself then refuses every file write while its read tools work
 * inside the workspace (verified live on agy 1.6.3). Only `planMode: true` (this agy.exe positively has the mode) adds it: an
 * older build exits on the unknown value, so "no" and "unknown" both keep exactly the arguments the run had before.
 */
export function buildAgyArgs({ model, effort, readOnly, resume, addDirs = [], planMode = false } = {}) {
  const r = resolveAgyModel(model, effort);
  const a = ["--input-format", "stream-json", "--output-format", "stream-json", "--model", r.model, ...(r.effort ? ["--effort", r.effort] : [])];
  if (resume) a.push("--conversation", resume);
  if (readOnly && planMode === true) a.push("--mode", "plan");
  if (readOnly) a.push("--settings", AGY_READONLY_SETTINGS); else a.push("--dangerously-skip-permissions");
  for (const d of addDirs) if (d && fs.existsSync(d)) a.push("--add-dir", d);
  return a;
}

/** v2.4.1 (WRK-17): the one agy stdin line for `--input-format stream-json`: a single NDJSON user event. */
export function agyStdinLine(prompt) {
  return JSON.stringify({ event: "user", message: { role: "user", content: String(prompt ?? "") } }) + "\n";
}

/** v1.2.33: Codex reasoning effort for a model: "max" -> "xhigh"; o-series minis top out at "high". */
export function codexEffort(model, effort) {
  let e = normEffort(effort, "medium");
  if (e === "max") e = "xhigh";
  if (e === "xhigh" && /^o\d/.test(String(model || ""))) e = "high";
  return e;
}

const CODEX_SUBAGENT_FEATURES = Object.freeze(["multi_agent", "multi_agent_v2"]);
const codexFeatureCache = new Map(); // binPath|mtime -> [feature names this codex.exe knows]
/**
 * v2.6.0 Studio: which sub-agent switches this Codex build knows. Codex exits with an error on an unknown --disable
 * name, so only names its own `features list` prints are ever passed ([] = none: the prompt still forbids sub-agents).
 */
export async function probeCodexSubagentFeatures(binPath, { execImpl = execHiddenAsync } = {}) {
  let key = String(binPath || "");
  if (!key) return [];
  try { key += `|${fs.statSync(binPath).mtimeMs}`; } catch { /* a command on PATH */ }
  if (codexFeatureCache.has(key)) return codexFeatureCache.get(key);
  let found = [];
  try {
    const r = await execImpl(binPath, ["features", "list"], { timeout: 10_000, env: stripAccessToken(process.env), windowsHide: true });
    if (r?.ok === false) return [];
    const names = new Set(String(r?.stdout || "").split(/\r?\n/).map((l) => l.trim().split(/\s+/)[0]));
    found = CODEX_SUBAGENT_FEATURES.filter((n) => names.has(n));
  } catch { return []; }
  codexFeatureCache.set(key, found);
  return found;
}

export function buildCodexArgs({ model, effort, readOnly, resume, cwd, disableFeatures = [] }) {
  const common = [...disableFeatures.filter((n) => CODEX_SUBAGENT_FEATURES.includes(n)).flatMap((n) => ["--disable", n]), "--json", "--skip-git-repo-check", "-m", model || "gpt-6.3-astra", "-c", `model_reasoning_effort="${codexEffort(model || "gpt-6.3-astra", effort)}"`];
  // v1.2.5: `exec resume` keeps the sandbox through a config override (read-only Queen stays read-only).
  if (resume)
    return ["exec", "resume", resume, ...common, "-c", `sandbox_mode="${readOnly ? "read-only" : "workspace-write"}"`, "-"];
  return ["exec", ...common, "-s", readOnly ? "read-only" : "workspace-write", ...(cwd ? ["-C", cwd] : []), "-"];
}

export function buildQwenArgs({ model, readOnly }) {
  // Prompt is piped through stdin (non-interactive mode); no prompt text on the command line.
  const a = [];
  if (model) a.push("-m", model);
  if (!readOnly) a.push("--yolo");
  return a;
}

// ---- Long prompts: a temp file instead of the command line (WRK-01) ----
/**
 * Prompts longer than this never go on a command line for CLIs that cannot read stdin (Copilot `-p`, Aider, OpenCode):
 * they are written to a private temp file instead (deleted when the run ends). Well under cmd.exe's 8,191-char line
 * (non-Node `.cmd` launchers) and Windows CreateProcess's 32,767 chars, so a launch can never fail with ENAMETOOLONG.
 */
export const ARGV_PROMPT_MAX = 6000;
/** The short instruction that points a file-reading CLI at its temp prompt file. */
export function promptFileBootstrap(file) {
  return `Your complete task, instructions and context are in the file ${file} - read that whole file first, then follow it exactly.`;
}
/** Write a long prompt to a fresh private temp dir. Returns { file, dir, cleanup() }. */
export function writePromptFile(text, { tmpDir = os.tmpdir() } = {}) {
  const dir = fs.mkdtempSync(path.join(tmpDir, "hmd-prompt-"));
  const file = path.join(dir, "task.md");
  fs.writeFileSync(file, String(text || ""), { encoding: "utf8", mode: 0o600 });
  let gone = false;
  return { file, dir, cleanup() {
    if (gone) return;
    gone = true;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  } };
}

/**
 * Copilot `-p` ignores piped stdin, so a long prompt goes through `promptFile` ({ file, dir }): a short bootstrap on argv
 * plus `--add-dir <dir>` so Copilot may read it. v1.2.33 read-only (Queen / Fast Coordinator / Scout): shell and write
 * tools are explicitly denied (deny rules beat every allow), and `--allow-all-tools` is only for writable runs.
 */
export function buildCopilotArgs({ prompt, model, readOnly, promptFile = null }) {
  const a = ["-p", promptFile ? promptFileBootstrap(promptFile.file) : String(prompt || "")];
  if (promptFile) a.push("--add-dir", promptFile.dir);
  if (model) a.push("--model", model);
  if (readOnly) a.push("--deny-tool=shell", "--deny-tool=write");
  else a.push("--allow-all-tools");
  return a;
}

export function buildGenericArgs(cli, { prompt, readOnly, model, promptFile = null } = {}) {
  // v1.2.28: a picked / discovered model is passed with the CLI's own flag (aider --model <id>; opencode run -m
  // <provider/model>). Never a flag-looking id: the caller checked isValidModelId (no leading "-").
  // v1.2.33: a long prompt rides in promptFile (aider --message-file / opencode --file + short bootstrap); read-only
  // runs use aider --dry-run (never modifies files) and the opencode read-only "plan" agent.
  const m = typeof model === "string" && model && !model.startsWith("-") ? model : "";
  switch (cli) {
    case "aider": return [...(promptFile ? ["--message-file", promptFile.file] : ["--message", String(prompt || "")]), "--yes-always", "--no-auto-commits", ...(readOnly ? ["--dry-run"] : []), ...(m ? ["--model", m] : [])];
    case "opencode": return ["run", ...(m ? ["-m", m] : []), ...(readOnly ? ["--agent", "plan"] : []), ...(promptFile ? [promptFileBootstrap(promptFile.file), "--file", promptFile.file] : [String(prompt || "")])];
    default: return [];
  }
}

/** v1.2.33: total command-line length of a spawn (program + args, one separator each). */
export function argvLength(file, args = []) { return [file, ...args].reduce((n, s) => n + String(s).length + 1, 0); }

/**
 * v1.2.33: the exact CLI invocation of one run: { args, stdinText, parserKind, promptFile }. startRun spawns exactly
 * this, so tests can check every provider / model without a real CLI. Prompts ride on stdin for claude / agy / codex /
 * qwen; Copilot / Aider / OpenCode get a temp prompt file past ARGV_PROMPT_MAX (caller must promptFile.cleanup()).
 */
export function buildRunInvocation({ provider, fullPrompt = "", model = "", effort = "medium", readOnly = false, resume = null, addDirs = [], cwd, web = false, tmpDir, noSubagents = false, readOnlyDirs = [], disableFeatures = [], configDir = null } = {}) {
  const text = String(fullPrompt || "");
  const long = text.length > ARGV_PROMPT_MAX;
  let args;
  let stdinText = text;
  let parserKind = "text";
  let promptFile = null;
  const fileIfLong = () => (long ? (promptFile = writePromptFile(text, tmpDir ? { tmpDir } : {})) : null);
  switch (provider?.runner) {
    case "claude": args = buildClaudeArgs({ model, effort, readOnly, resume, addDirs, web: web === true, cwd, configDir }); parserKind = "claude"; // v1.2.14: web = WebSearch + WebFetch for a read-only run
      if (noSubagents || readOnlyDirs.length)
        args = buildClaudeArgs({ model, effort, readOnly, resume, addDirs, web: true === web, noSubagents, readOnlyDirs, cwd, configDir }); // v2.6.0 Studio seats only
      break;
    case "agy": args = buildAgyArgs({ model, effort, readOnly, resume, addDirs, planMode: provider.agyPlanMode }); stdinText = agyStdinLine(text); parserKind = "agy"; break; // v2.4.1: prompt over stdin as one stream-json user event
    case "codex":
      args = buildCodexArgs({ model, effort, readOnly, resume, cwd, disableFeatures });
      parserKind = "codex";
      break;
    case "qwen":
      args = buildQwenArgs({ model, readOnly });
      break;
    case "copilot":
      args = buildCopilotArgs({ prompt: text, model, readOnly, promptFile: fileIfLong() });
      stdinText = null;
      break;
    case "extra": { // v2.4 Wave C2: Cursor CLI / Grok Build — prompt over stdin only (WRK-01), never a shell
      const spec = getExtraCliSpec(provider.cli);
      if (!spec || provider.cli === "opencode") throw new Error(`unknown extra CLI '${provider?.cli}'`);
      const inv = spec.buildRunArgs(text, { readOnly, model, cwd, binPath: provider.binPath });
      args = [...inv.args];
      stdinText = inv.stdin;
      parserKind = spec.parser;
      break;
    }
    case "generic": {
      if (provider.cli === "aider" || provider.cli === "opencode") {
        args = buildGenericArgs(provider.cli, { prompt: text, readOnly, model, promptFile: fileIfLong() });
        stdinText = null;
      } else args = buildGenericArgs(provider.cli, { prompt: text, readOnly, model });
      break;
    }
    default: throw new Error(`unknown runner '${provider?.runner}'`);
  }
  return { args, stdinText, parserKind, promptFile };
}

// ==== Stream parsers — turn each CLI's own output into the same few events ====

const num = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Math.round(Number(v)) : 0);
/**
 * v1.2.5 real token / cost usage from a CLI JSON event, normalized to
 * { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, costUsd } (null when the event carries none).
 * Claude Code: result.usage (input excludes cache) + total_cost_usd. Codex: turn.completed.usage (input INCLUDES the
 * cached part, so it is split out) or the legacy token_count event.
 */
export function usageFromEvent(ev) {
  if (!ev || typeof ev !== "object") return null;
  const cost = Number.isFinite(Number(ev.total_cost_usd)) ? Number(ev.total_cost_usd) : (Number.isFinite(Number(ev.cost_usd)) ? Number(ev.cost_usd) : null);
  const codexShape = (u) => {
    const cached = num(u.cached_input_tokens);
    return { inputTokens: Math.max(0, num(u.input_tokens) - cached), outputTokens: num(u.output_tokens) + num(u.reasoning_output_tokens), cacheReadTokens: cached, cacheWriteTokens: 0, costUsd: cost };
  };
  if (ev.type === "turn.completed" && ev.usage && typeof ev.usage === "object") return codexShape(ev.usage);
  const tc = ev.msg?.type === "token_count" ? (ev.msg.info?.total_token_usage || ev.msg.info?.last_token_usage || ev.msg) : null;
  if (tc && typeof tc === "object" && ("input_tokens" in tc || "output_tokens" in tc)) {
    const out = codexShape(tc);
    // v2.1.7: Codex token_count carries BOTH cumulative total_token_usage and single-step last_token_usage.
    // Record last_token_usage as contextTokens so multi-step cumulative totals never masquerade as window size.
    const lastU = ev.msg?.info?.last_token_usage;
    if (lastU && typeof lastU === "object") {
      const lw = num(lastU.total_tokens) || (num(lastU.input_tokens) + num(lastU.output_tokens));
      if (lw > 0) out.contextTokens = lw;
    } else if (ev.msg?.info?.total_token_usage) {
      out.cumulative = true;
    }
    return out;
  }
  if (ev.type === "result" && (ev.usage || cost != null)) {
    const u = ev.usage && typeof ev.usage === "object" ? ev.usage : {};
    return { inputTokens: num(u.input_tokens), outputTokens: num(u.output_tokens), cacheReadTokens: num(u.cache_read_input_tokens), cacheWriteTokens: num(u.cache_creation_input_tokens), costUsd: cost };
  }
  return null;
}
/**
 * Tokens the model actually had in its context window at the end of that turn. v1.2.13: a turn with tool use is
 * several model calls and the CLI's result usage is the SUM over all of them (9 calls x 40K cached = "360K"), so the
 * last call's own window (usage.contextTokens, when the stream carried it) wins over the turn totals.
 */
export function usageContextTokens(u) {
  return u ? (num(u.contextTokens) || num(u.inputTokens) + num(u.cacheReadTokens) + num(u.cacheWriteTokens)) : 0;
}

/** v2.6.2: at most one "alive" event per run in this time while a CLI streams lines that carry no event of their own. */
export const ALIVE_EVENT_MS = 5_000;

/** Tolerant JSON-lines parser for claude / agy / codex streams. Collects steps + full text. */
export function createStreamParser(kind) {
  const polls = createPollClassifier();
  let signal = null; // v2.8.3 (WRK-24): what the last line means for the passive-poll streak
  const steps = [];
  const texts = [];
  let result = null;
  let sessionId = null;
  let isError = false;
  let error = null;
  let deniedActions = [];
  const rateLimits = [];
  let usage = null;
  let lastCallWindow = 0; // v1.2.13 / v2.1.7: context window of the newest top-level model call (Claude assistant / Codex last_token_usage)
  let codexToolCalls = 0; // v2.1.7: Codex turn.completed usage sums across all tool steps; track steps to flag cumulative totals
  const agySegs = new Map(); const agyTools = new Set(); const agyThoughtSteps = new Map(); // chronological thinking step refs per step_index
  const agyEnvelope = (ev, out) => {
    const su = ev.event === "step_update" && ev.step_update && typeof ev.step_update === "object" ? ev.step_update : null;
    if (su && su.step_type === "agent_response" && typeof su.text_delta === "string" && su.text_delta) {
      const k = String(su.step_index ?? "");
      agySegs.set(k, (agySegs.get(k) || "") + su.text_delta);
      texts.push(su.text_delta);
      out.push({ type: "text", text: su.text_delta });
    } else if (su && /thought|think|reason/i.test(String(su.step_type || ""))) {
      const chunk = typeof su.text_delta === "string" ? su.text_delta : (typeof su.text === "string" ? su.text : "");
      if (chunk) {
        const k = String(su.step_index ?? "0");
        let stepObj = agyThoughtSteps.get(k);
        if (!stepObj) {
          stepObj = { type: "thinking", text: "" };
          agyThoughtSteps.set(k, stepObj);
          out.push(stepObj);
        }
        stepObj.text = (stepObj.text + chunk).slice(0, 400);
      }
    } else if (su && su.step_type === "tool") {
      const k = String(su.step_index ?? agyTools.size);
      if (!agyTools.has(k)) {
        agyTools.add(k);
        const params = su.tool_info?.parameters && typeof su.tool_info.parameters === "object" ? su.tool_info.parameters : {};
        const detail = Object.values(params).find((v) => typeof v === "string" && v) || "";
        out.push({ type: "tool", name: su.tool_name || su.tool_info?.name || "tool", detail: detail.slice(0, 300) });
      }
    }
    const r = ev.event === "result" && ev.result && typeof ev.result === "object" ? ev.result : null;
    if (r) {
      const t = typeof r.response === "string" ? r.response : null;
      if (t != null) result = t;
      isError = isError || Boolean(r.is_error) || (typeof r.status === "string" && r.status !== "SUCCESS");
      // v1.2.34: headless agy auto-denies a tool it would have to ask about, then reports SUCCESS with an empty response
      if (Array.isArray(r.denied_actions) && r.denied_actions.length) {
        deniedActions = r.denied_actions;
        if (!String(r.response ?? "").trim()) {
          isError = true;
          const names = [...new Set(r.denied_actions.map((d) => String((typeof d === "string" ? d : d?.display_name || d?.action) || "tool").slice(0, 60)))].join(", ");
          error = `agy headless permission denied (${names}) — no output produced`;
          out.push({ type: "error", text: error });
        }
      }
      out.push({ type: "result", text: t, isError });
    }
    if (ev.event === "error") {
      isError = true;
      const e = ev.error;
      out.push({ type: "error", text: (typeof e === "string" ? e : e?.message) || ev.message || "error" });
    }
  };
  // Final report: the CLI's own result text; for agy, when it is missing or blank, fall back to the streamed
  // agent_response segments (a killed / timed-out run never emits `result`, but its report text was streamed).
  const finalText = () => {
    if (kind === "agy" && !String(result ?? "").trim() && agySegs.size)
      return [...agySegs.values()].map((s) => s.trim()).filter(Boolean).join("\n\n");
    return result != null ? result : texts.join(kind === "agy" ? "" : "\n\n");
  };
  const push = (line) => {
    signal = null;
    const s = String(line).trim();
    if (!s) return [];
    let ev;
    try {
      ev = JSON.parse(s);
    } catch {
      steps.push({ type: "raw", text: s });
      texts.push(s);
      return [{ type: "raw", text: s }];
    }
    if (!ev || typeof ev !== "object" || Array.isArray(ev)) return [];
    signal = polls.classify(ev); // on the raw event: agyTools below drops repeated updates of one step
    const out = [];
    const sid = ev.session_id || ev.conversation_id || ev.thread_id || ev.sessionId;
    if (sid && !sessionId) {
      sessionId = sid;
      out.push({ type: "session", id: sid });
    }
    // v1.2.13: every Claude assistant message carries the usage of ITS model call (sub-agent calls are skipped)
    const mu = ev.type === "assistant" && !ev.parent_tool_use_id ? ev.message?.usage : null;
    if (mu && typeof mu === "object") {
      const w = num(mu.input_tokens) + num(mu.cache_read_input_tokens) + num(mu.cache_creation_input_tokens) + num(mu.output_tokens);
      if (w) lastCallWindow = w;
    }
    const u = usageFromEvent(ev);
    if (u) {
      if (num(u.contextTokens) > 0) lastCallWindow = num(u.contextTokens);
      if (lastCallWindow && (ev.type === "result" || ev.type === "turn.completed")) u.contextTokens = lastCallWindow;
      else if (ev.type === "turn.completed") {
        // Codex turn.completed sums input/cache across EVERY model call in the turn. Only a single-step turn (0 tool
        // calls) represents the live context window; multi-step sums are marked cumulative so the Context meter never
        // mistakes a 10-call cache sum (e.g. 963K) for a full 400K window and falsely auto-compacts the thread.
        if (codexToolCalls === 0) {
          const single = num(u.inputTokens) + num(u.cacheReadTokens) + num(u.outputTokens);
          if (single > 0) u.contextTokens = single;
        } else {
          u.cumulative = true;
        }
      }
      usage = u;
      out.push({ type: "usage", usage: u });
    }
    if (ev.type === "rate_limit_event" && ev.rate_limit_info) {
      rateLimits.push(ev.rate_limit_info);
      out.push({ type: "rate_limit", info: ev.rate_limit_info });
    }
    // Claude-style assistant message blocks
    const content = ev.message?.content;
    if (ev.type === "assistant" && Array.isArray(content)) {
      for (const b of content) {
        if (b.type === "text" && b.text) {
          texts.push(b.text);
          out.push({ type: "text", text: b.text });
        } else if (b.type === "thinking" && typeof b.thinking === "string" && b.thinking.trim())
          out.push({ type: "thinking", text: b.thinking.trim().slice(0, 400) });
        else if (b.type === "tool_use") out.push({ type: "tool", name: b.name, detail: b.input?.command || b.input?.file_path || b.input?.pattern || b.input?.description || "" });
      }
    }
    // Codex exec --json (new + legacy shapes)
    const item = ev.item;
    if (item && (ev.type === "item.completed")) {
      if (item.type === "agent_message" && item.text) {
        texts.push(item.text);
        out.push({ type: "text", text: item.text });
      } else if (item.type === "reasoning") {
        const rt = typeof item.text === "string" ? item.text : (Array.isArray(item.summary) ? item.summary.map((x) => (typeof x === "string" ? x : x?.text || "")).join(" ") : "");
        if (rt.trim()) out.push({ type: "thinking", text: rt.trim().slice(0, 400) });
      }
      else if (item.type === "command_execution") { codexToolCalls++; out.push({ type: "tool", name: "shell", detail: item.command || "" }); }
      else if (item.type === "file_change") {
        codexToolCalls++;
        out.push({ type: "tool", name: "edit", detail: (item.changes || []).map((c) => c.path).join(", ") });
      } else if (item.type) { codexToolCalls++; }
    }
    if (ev.msg?.type === "agent_reasoning" && typeof ev.msg.text === "string" && ev.msg.text.trim()) {
      out.push({ type: "thinking", text: ev.msg.text.trim().slice(0, 400) });
    }
    if (ev.msg?.type === "agent_message" && ev.msg.message) {
      texts.push(ev.msg.message);
      out.push({ type: "text", text: ev.msg.message });
    }
    // agy >= 1.5 stream-json uses an `event` envelope (no `type`): text arrives as step_update.text_delta on
    // agent_response steps and the final report as result.response. Without this branch every agy run returned "".
    if (kind === "agy" && typeof ev.event === "string") agyEnvelope(ev, out);
    // agy (legacy flat shape) / generic text events
    if (kind === "agy" && ev.type !== "result" && typeof ev.event !== "string") {
      const t = typeof ev.text === "string" ? ev.text : (typeof ev.delta === "string" ? ev.delta : (typeof ev.content === "string" ? ev.content : null));
      if (t) {
        texts.push(t);
        out.push({ type: "text", text: t });
      }
    }
    if (ev.type === "result" || (kind === "agy" && typeof ev.response === "string" && ev.status)) {
      const t = typeof ev.result === "string" ? ev.result : (typeof ev.response === "string" ? ev.response : null);
      if (t != null) result = t;
      isError = Boolean(ev.is_error) || (ev.status && ev.status !== "SUCCESS");
      out.push({ type: "result", text: t, isError });
    }
    if (ev.type === "turn.failed" || ev.type === "error") {
      isError = true;
      out.push({ type: "error", text: ev.error?.message || ev.message || "error" });
    }
    steps.push(...out.filter((x) => x.type !== "usage"));
    return out;
  };
  return {
    push,
    signal: () => signal, // "poll" | "progress" | null for the line pushed last
    lastTool: () => polls.lastTool(),
    finish: () => ({ text: finalText(), steps, sessionId, isError, rateLimits, usage, error, deniedActions }),
  };
}

// ==== Local model runner — one streamed request to Ollama or an OpenAI-style server ====

/** Default startup grace before the first token from a cold-loading local model (ms). */
export const LOCAL_FIRST_TOKEN_GRACE_MS = 180_000;

export async function runLocal({ baseUrl, localKind = "ollama", model, prompt, system, signal, onEvent, fetchImpl = globalThis.fetch, stallTimeoutMs = 0, firstTokenGraceMs = null, maxRunMs = 0, watchTickMs = null, now = Date.now } = {}) {
  const base = String(baseUrl).replace(/\/+$/, "");
  const messages = [...(system ? [{ role: "system", content: system }] : []), { role: "user", content: String(prompt || "") }];
  const isOllama = localKind === "ollama";
  const url = isOllama ? `${base}/api/chat` : `${base}/v1/chat/completions`;
  const stallMs = Number.isFinite(stallTimeoutMs) && stallTimeoutMs > 0 ? stallTimeoutMs : 0;
  const firstMs = stallMs ? (Number.isFinite(firstTokenGraceMs) && firstTokenGraceMs > 0 ? firstTokenGraceMs : Math.max(stallMs, LOCAL_FIRST_TOKEN_GRACE_MS)) : 0;
  const inner = new AbortController();
  const onParentAbort = () => inner.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) inner.abort(signal.reason);
    else signal.addEventListener("abort", onParentAbort, { once: true });
  }
  let stallTimer = null;
  let stalled = false;
  let stalledWaitMs = 0;
  let gotFirstChunk = false;
  const arm = (ms) => {
    clearTimeout(stallTimer);
    if (!ms || stalled) return;
    stallTimer = setTimeout(() => {
      stalled = true;
      stalledWaitMs = ms;
      inner.abort(new Error(`stalled: no output for ${Math.round(ms / 100) / 10}s`));
    }, ms);
    stallTimer.unref?.();
  };
  // The first answer may take long, because the model is still loading. After it, the normal silence limit counts.
  if (firstMs) arm(firstMs);
  // v2.8.3 (WRK-24): hard ceiling in awake time from this request on (never the wait for a slot). Only this request is
  // aborted; the shared Ollama / LM Studio server keeps running. The cold-start grace above counts toward it.
  const maxMs = Number.isFinite(maxRunMs) && maxRunMs > 0 ? maxRunMs : 0;
  let watchTimer = null;
  let timedOut = false;
  if (maxMs) {
    const tick = watchTick(maxMs, watchTickMs);
    const awake = createAwakeClock({ now, sleepGapMs: sleepGap(tick) });
    watchTimer = setInterval(() => {
      if (awake.read() < maxMs || inner.signal.aborted) return;
      timedOut = true;
      inner.abort(new Error(deadlineError(maxMs)));
    }, tick);
    watchTimer.unref?.();
  }
  /** Wait for p, but not past an abort: a server or a stream that ignores the signal cannot hold the local slot. */
  const orAborted = async (p) => {
    if (!stallMs && !maxMs && !signal) return p;
    let onAbort;
    const aborted = new Promise((_, rej) => {
      if (inner.signal.aborted) return rej(inner.signal.reason || new Error("aborted"));
      onAbort = () => rej(inner.signal.reason || new Error("aborted"));
      inner.signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([p, aborted]);
    } finally {
      if (onAbort) inner.signal.removeEventListener("abort", onAbort);
    }
  };
  try {
    const res = await orAborted(fetchImpl(url, {
      method: "POST", signal: inner.signal, headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, messages, stream: true }),
    }));
    if (!res.ok || !res.body) throw new Error(`local model HTTP ${res.status}`);
    const dec = new TextDecoder();
    let buf = "";
    let text = "";
    const steps = [];
    const handle = (line) => {
      let s = line.trim();
      if (!s) return;
      if (!isOllama) {
        if (!s.startsWith("data:")) return;
        s = s.slice(5).trim();
        if (s === "[DONE]") return;
      }
      let j;
      try { j = JSON.parse(s); } catch { return; }
      const t = isOllama ? j.message?.content : j.choices?.[0]?.delta?.content;
      if (t) {
        text += t;
        onEvent?.({ type: "text", text: t });
      }
    };
    const iter = res.body[Symbol.asyncIterator]();
    for (;;) {
      const next = await orAborted(iter.next());
      if (next.done) break;
      if (!gotFirstChunk) gotFirstChunk = true;
      if (stallMs) arm(stallMs);
      buf += dec.decode(next.value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        handle(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    }
    if (buf) handle(buf);
    steps.push({ type: "result", text });
    return { text, steps };
  } catch (e) {
    if (timedOut && !signal?.aborted)
      throw Object.assign(new Error(deadlineError(maxMs)), { stalled: true, timedOut: true, stallKind: "deadline" });
    if (stalled && !signal?.aborted) {
      throw Object.assign(new Error(`stalled: no output for ${Math.round(stalledWaitMs / 100) / 10}s`), { stalled: true, stallKind: "silence" });
    }
    throw e;
  } finally {
    clearTimeout(stallTimer);
    clearInterval(watchTimer);
    if (signal) signal.removeEventListener("abort", onParentAbort);
  }
}

// ==== Start a run — the one door for every CLI and local model ====

/** v2.4 Wave C2: only a provider's own config-dir variable (ACCOUNT_ENV_VARS) with a local absolute folder survives. */
const ACCOUNT_ENV_NAMES = new Set(Object.values(ACCOUNT_ENV_VARS));
export function sanitizeAccountEnv(accountEnv) {
  const out = {};
  if (!accountEnv || typeof accountEnv !== "object") return out;
  for (const [k, v] of Object.entries(accountEnv)) {
    if (!ACCOUNT_ENV_NAMES.has(k) || typeof v !== "string" || !v || v.includes("\0") || /^[\\/]{2}/.test(v) || !path.isAbsolute(v)) continue;
    out[k] = v;
  }
  return out;
}

/**
 * Effective read-only mode for a run: an explicit boolean from the caller always wins (the orchestrator passes
 * readOnly: false for a `/f` Fable edit worker and readOnly: true for every Queen run); without one, the provider's
 * catalog default applies (Fable = read-only Queen seat).
 */
export function resolveReadOnly(readOnly, provider = {}) {
  return typeof readOnly === "boolean" ? readOnly : Boolean(provider?.readOnly);
}

/**
 * Start a run for a provider. Returns { runId, pid, promise } where promise resolves to
 * { ok, code, stopped, text (full, untruncated), steps, sessionId, stderr, providerId, model, stalled?, deniedActions? }.
 * v1.2.34 stallTimeoutMs: silence watchdog for CLI runs (see spawnTracked; 0 = off).
 * v2.8.3 (WRK-24) maxRunMs / pollStallMs: the two other watchdogs. Their clock starts at the real spawn or request, never
 * while the run waits for a slot, the Claude cooldown or a CLI update. A stopped-by-watchdog run also has
 * { timedOut, stallKind: "silence" | "poll" | "deadline", lastTool? }.
 */
export function startRun({ provider, prompt, cwd = process.cwd(), model, effort, readOnly, resume = null, addDirs = [], system = "", onEvent, fetchImpl, web = false, stallTimeoutMs = 0, maxRunMs = 0, pollStallMs = null, pollStreakMin = 3, watchTickMs = null, firstTokenGraceMs = null, browserScope = null, browserTabKey = null, imageWorkerId = null, accountEnv = null, checkPermission = null, noSubagents = false, readOnlyDirs = [], disableFeatures = [] } = {}) {
  if (!provider) throw new Error("provider required");
  // v1.2.6 explicit per-run model override (Direct model chat): strictly validated, never a flag-looking value.
  if (model != null && model !== "" && !isValidModelId(model)) throw new Error("invalid model id");
  const m = model || provider.model || "";
  const eff = effort || provider.effort || "medium";
  const ro = resolveReadOnly(readOnly, provider);
  const fullPrompt = system ? `${system}\n\n${prompt}` : String(prompt || "");

  if (provider.runner === "local") {
    const abort = new AbortController();
    const runId = `run_${crypto.randomBytes(6).toString("hex")}`;
    const rec = { runId, pid: null, providerId: provider.id, kind: "local-queued", label: provider.label, startedAt: Date.now(), abort, stopped: false };
    activeRuns.set(runId, rec);
    changed();
    const ls = localStatus();
    if (ls.active >= ls.maxConcurrent)
      onEvent?.({ type: "queued", reason: "local model gate: localMaxConcurrent reached", ...ls });
    const promise = acquireLocalSlot({ signal: abort.signal }).then(
      async (release) => {
        try {
          rec.kind = "local";
          changed();
          const r = await runLocal({ baseUrl: provider.baseUrl, localKind: provider.localKind, model: m, prompt, system, signal: abort.signal, onEvent, fetchImpl, stallTimeoutMs, firstTokenGraceMs, maxRunMs, watchTickMs });
          return { ok: true, code: 0, stopped: false, timedOut: false, stallKind: null, ...r, sessionId: null, stderr: "", providerId: provider.id, model: m };
        } catch (e) {
          const isStalled = Boolean(e?.stalled) && !abort.signal.aborted;
          return { ok: false, code: null, stopped: abort.signal.aborted, ...(isStalled ? { stalled: true } : {}), timedOut: isStalled && e.timedOut === true, stallKind: isStalled ? e.stallKind || "silence" : null, text: "", steps: [], error: String(e?.message || e), providerId: provider.id, model: m };
        } finally { release(); }
      },
      () => ({ ok: false, code: null, stopped: true, text: "", steps: [], error: "cancelled while queued", providerId: provider.id, model: m }),
    ).finally(() => { if (activeRuns.delete(runId)) changed(); });
    return { runId, pid: null, promise };
  }

  if (!provider.binPath) throw new Error(`${provider.id}: CLI not installed`);
  if (m && !isValidModelId(m)) throw new Error("invalid model id"); // a CLI argument: never flag-looking
  // v1.2.33: one shared builder (prompt over stdin, or a temp prompt file for long Copilot / Aider / OpenCode prompts)
  const { args, stdinText, parserKind, promptFile } = buildRunInvocation({ provider, fullPrompt, model: m, effort: eff, readOnly: ro, resume, addDirs, cwd, web, noSubagents, readOnlyDirs, disableFeatures, configDir: sanitizeAccountEnv(accountEnv).CLAUDE_CONFIG_DIR || process.env.CLAUDE_CONFIG_DIR || null });
  const cleanupPrompt = () => promptFile?.cleanup();
  const parser = createStreamParser(parserKind);
  const rawLines = [];
  let stderr = "";
  // Claude CLI children: opt out of non-essential traffic (official env switch); this app sends no analytics itself.
  // Without API-key mode, ANTHROPIC_API_KEY is stripped so consumer claude.exe never bills the API by accident.
  // v2.3 (BRW-04): a scoped browser token for this run only (revoked in finish() / on a failed spawn)
  // v2.4.2 (BRW-07): approvals stay per chat (browserScope); the agent tab is this bee's own (browserTabKey = bee:<workerId>)
  // v2.5.3 (BRW-04): read-only runs never get a browser token
  const browser = ro ? { env: {}, revoke: () => {} } : mintRunBrowserEnv({ scope: browserScope, label: provider.label || provider.id, tabKey: browserTabKey });
  // v2.8.4 (WRK-25): a local image token, for writable runs only
  const image = ro ? { env: {}, revoke: () => {} } : mintRunImageEnv({ workerId: imageWorkerId });
  // v2.4 Wave C2: a pooled account only adds its provider's config-dir variable; spawnTracked() still strips the access
  // token from the merged env (BG-02 stripAccessToken) before the child starts.
  const env = { ...withoutImageEnv(provider.runner === "claude" ? claudeChildEnv(process.env) : process.env), ...image.env, ...sanitizeAccountEnv(accountEnv), ...browser.env };
  const spawnNow = (runId) => {
    // Declared first, because the line reader below reports polls and results back to the child it reads from.
    let handle = null;
    let lastEventAt = Date.now();
    handle = spawnTracked(provider.binPath, args, {
      cwd, env, stdinText, providerId: provider.id, kind: provider.runner, label: provider.label, runId, stallTimeoutMs, maxRunMs, pollStallMs, pollStreakMin, watchTickMs, workerId: imageWorkerId,
      onStallExtend: ({ elapsedSec }) => onEvent?.({ type: "status", text: `Running long command (${Math.max(1, Math.round(elapsedSec / 60))}m)` }),
      onLine: (line) => {
        if (parserKind === "text") {
          rawLines.push(line);
          onEvent?.({ type: "text", text: line + "\n" });
          return;
        }
        const evs = parser.push(line);
        const signal = parser.signal(); // v2.8.3 (WRK-24): a poll repeats without an event of its own, so this never looks at evs
        if (signal === "poll") handle?.markPoll?.(); else if (signal === "progress") handle?.markProgress?.();
        // v2.6.2: tool progress, tool results and thinking deltas carry no event of their own (agy streams many): a rare
        // "alive" keeps the bee's last activity honest instead of flagging a busy bee as stalled
        if (evs.length) lastEventAt = Date.now();
        else if (Date.now() - lastEventAt >= ALIVE_EVENT_MS) { lastEventAt = Date.now(); onEvent?.({ type: "alive" }); }
        for (const ev of evs) {
          onEvent?.(ev);
          if (ev.type === "result") handle?.markResult?.();
        }
      },
      onStderr: (c) => {
        stderr += c;
        onEvent?.({ type: "stderr", text: c });
      },
    });
    return handle;
  };
  const finish = ({ code, stopped, error, stalled, timedOut = false, stallKind = null, killConfirmed = true, permissionDowngraded }) => {
    cleanupPrompt(); browser.revoke(); image.revoke();
    const r = parserKind === "text" ? { text: rawLines.join("\n"), steps: [], sessionId: null, isError: false } : parser.finish();
    return { ok: code === 0 && !r.isError && !stopped, code, stopped, ...r, stderr, error: error || r.error || null, ...(stalled ? { stalled: true, killConfirmed } : {}), timedOut, stallKind, ...(stalled && parser.lastTool() ? { lastTool: parser.lastTool() } : {}), ...(permissionDowngraded ? { permissionDowngraded: true } : {}), providerId: provider.id, model: m, args: redactArgs(args) };
  };

  const runCli = runCliOf(provider);
  const revalidate = permissionRevalidator(checkPermission, ro);
  const waitFailed = (w) => finish({ code: null, stopped: w.reason === "aborted", ...(w.reason === "permission" ? { permissionDowngraded: true } : {}), error: w.reason === "aborted" ? "cancelled while waiting for a CLI update" : w.reason === "permission" ? (w.error || PERMISSION_DOWNGRADED_ERROR) : `${CLI_DISPLAY_NAMES[runCli] || runCli} is still being updated after ${Math.round(CLI_WAIT_TIMEOUT_MS / 1000)} s — try again in a moment` });
  if (provider.runner !== "claude") {
    if (!(cliLock && runCli && cliLock.holder(runCli))) { // free right now: spawn in this same tick (unchanged fast path)
      let h;
      try { h = spawnNow(null); } catch (e) { cleanupPrompt(); browser.revoke(); image.revoke(); throw e; }
      const { runId, pid, done } = h;
      return { runId, pid, promise: done.then(finish) };
    }
    // v2.5.0: an update / install holds this CLI — wait visibly (tracked + stoppable), then spawn
    const runId = `run_${crypto.randomBytes(6).toString("hex")}`;
    const abort = new AbortController();
    const waitRec = { runId, pid: null, providerId: provider.id, kind: "cli-wait", label: provider.label, startedAt: Date.now(), abort, stopped: false };
    activeRuns.set(runId, waitRec);
    changed();
    const dropWait = () => {
      if (activeRuns.get(runId)?.kind === "cli-wait") {
        activeRuns.delete(runId);
        changed();
      }
    };
    const promise = spawnWhenCliFree(runCli, () => spawnNow(runId), { signal: abort.signal, onEvent, isCancelled: () => waitRec.stopped, revalidate }).then(
      async (r) => {
        if (!r.ok) {
          dropWait();
          return waitFailed(r);
        }
        onEvent?.({ type: "started", pid: r.handle.pid });
        return finish(await r.handle.done);
      },
      (e) => { dropWait(); cleanupPrompt(); browser.revoke(); image.revoke(); throw e; },
    );
    return { runId, pid: null, promise };
  }

  // claude.exe: wait for the account safety gate (concurrency cap + cooldown) before spawning.
  const runId = `run_${crypto.randomBytes(6).toString("hex")}`;
  const abort = new AbortController();
  // Listed before it has a process, so Stop and END NOW also reach a run that still waits for its turn.
  const queuedRec = { runId, pid: null, providerId: provider.id, kind: "claude-queued", label: provider.label, startedAt: Date.now(), abort, stopped: false };
  activeRuns.set(runId, queuedRec);
  changed();
  const status = claudeStatus();
  if (!status.canStartNow)
    onEvent?.({ type: "queued", reason: `claude safety gate: ${status.waitReason || "queue"}`, waitMs: status.cooldownRemainingMs, ...status });
  const promise = acquireClaudeSlot({ signal: abort.signal }).then(
    async (release) => {
      if (abort.signal.aborted || queuedRec.stopped) {
        release();
        return finish({ code: null, stopped: true });
      }
      let h;
      try {
        // v2.5.0: a Claude Code update holding the lock makes this run wait visibly; spawn happens in the same tick as
        // the final holder() check
        const r = await spawnWhenCliFree(runCli, () => spawnNow(runId), { signal: abort.signal, onEvent, isCancelled: () => queuedRec.stopped, revalidate });
        if (!r.ok) {
          release();
          if (activeRuns.get(runId)?.kind === "claude-queued") {
            activeRuns.delete(runId);
            changed();
          }
          return waitFailed(r);
        }
        h = r.handle;
      } catch (e) {
        release(); browser.revoke(); image.revoke();
        // v1.2.26 audit: a synchronous spawn failure (e.g. an unsafe .cmd argument) must not leave a phantom
        // "claude-queued" run tracked forever (END NOW counted it, the runs list showed a ghost entry).
        if (activeRuns.get(runId)?.kind === "claude-queued") {
          activeRuns.delete(runId);
          changed();
        }
        throw e;
      }
      onEvent?.({ type: "started", pid: h.pid });
      try { return finish(await h.done); } finally { release(); }
    },
    () => finish({ code: null, stopped: true, error: "cancelled while queued" }),
  );
  return { runId, pid: null, promise };
}

/** For logs: show args without the prompt text. */
function redactArgs(args) {
  // v1.2.33: any very long argument is prompt text too (opencode's prompt may follow -m <model> / --agent plan)
  return args.map((a, i) => ((i > 0 && (args[i - 1] === "-p" || args[i - 1] === "--message" || args[i - 1] === "run") && a.length > 40) || a.length > 200 ? `<prompt ${a.length} chars>` : a));
}
