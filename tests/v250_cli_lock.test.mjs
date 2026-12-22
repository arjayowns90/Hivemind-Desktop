// v2.5.0 (V2M-04): the shared per-CLI safety lock — one SEAT_TO_CLI map (gclaude runs on agy), workers and live runs
// normalized separately, fail-fast CLI_BUSY for mutations, never-leaking withLock, visible waitFree for runs, the runner
// waiting for an update and spawning in the same tick, and the consolidated /api/v2/cli-updates/* routes.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SEAT_TO_CLI, seatToCli, cliIdsFromWorkers, cliIdsFromRuns, createCliLock, CliBusyError, CLI_WAIT_TIMEOUT_MS } from "../server/cli_lock.mjs";
import { createV2Router, activeCliIdsFromWorkers, CLI_UPDATE_TOGGLES } from "../server/v2_routes.mjs";
import * as runners from "../server/runners.mjs";
import { StateStore } from "../server/state_store.mjs";
import { Orchestrator, looksLikeResumeFailure, queenSessionCompatible } from "../server/orchestrator.mjs";
import { buildRouterState } from "../server/router.mjs";

const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `hmd-v250-lock-${name}-`));
const tick = () => new Promise((r) => setImmediate(r));

test("SEAT_TO_CLI is the one frozen seat -> CLI map; gclaude / gemini run on agy; :account suffixes are stripped", () => {
  assert.ok(Object.isFrozen(SEAT_TO_CLI));
  assert.deepEqual({ ...SEAT_TO_CLI }, {
    claude: "claude", fable: "claude", gclaude: "agy", gemini: "agy", agy: "agy", codex: "codex",
    opencode: "opencode", cursor: "cursor", grok: "grok", qwen: "qwen", copilot: "copilot", aider: "aider",
  });
  assert.equal(seatToCli("gclaude"), "agy", "the live v2.4 bug mapped gclaude to claude");
  assert.equal(seatToCli("gclaude:work"), "agy");
  assert.equal(seatToCli("claude:acct2"), "claude");
  assert.equal(seatToCli("ollama"), null);
  assert.equal(seatToCli(undefined), null);
  assert.ok(activeCliIdsFromWorkers([{ provider: "gclaude", status: "working" }]).has("agy"));
  assert.equal(activeCliIdsFromWorkers([{ provider: "gclaude", status: "working" }]).has("claude"), false);
});

test("busy(): workers count only working / queued / launching / starting; EVERY live run counts (no status field)", () => {
  const workers = [
    { providerId: "claude", status: "working" }, { providerId: "codex", status: "done" }, { provider: "gemini", status: "queued" },
    { providerId: "grok", status: "failed" }, { providerId: "cursor", status: "starting" }, null,
  ];
  assert.deepEqual([...cliIdsFromWorkers(workers)].sort(), ["agy", "claude", "cursor"]);
  // runners.listRuns() records: { runId, pid, providerId, kind, startedAt, label } — never filtered by status
  const runs = [{ runId: "r1", providerId: "codex", kind: "codex" }, { runId: "r2", providerId: "fable", kind: "claude-queued" }, { runId: "r3", providerId: "ollama", kind: "local" }];
  assert.deepEqual([...cliIdsFromRuns(runs)].sort(), ["claude", "codex"]);
  const lock = createCliLock({ getWorkers: () => workers, getRuns: () => runs });
  assert.deepEqual([...lock.busy()].sort(), ["agy", "claude", "codex", "cursor"]);
  // a throwing source never breaks the lock
  const safe = createCliLock({ getWorkers: () => { throw new Error("boom"); }, getRuns: () => runs });
  assert.deepEqual([...safe.busy()].sort(), ["claude", "codex"]);
});

test("tryAcquire: ok / locked (holder) / running; release is idempotent; withLock always releases and throws CLI_BUSY", async () => {
  let runs = [];
  const lock = createCliLock({ getRuns: () => runs, now: () => 1000 });
  const a = lock.tryAcquire("claude", { op: "binary-update", label: "Updating Claude CLI" });
  assert.equal(a.ok, true);
  assert.deepEqual(lock.holder("claude"), { cli: "claude", op: "binary-update", label: "Updating Claude CLI", since: 1000 });
  const b = lock.tryAcquire("claude", { op: "plugin-install" });
  assert.deepEqual({ ok: b.ok, code: b.code, reason: b.reason, op: b.holder.op }, { ok: false, code: "CLI_BUSY", reason: "locked", op: "binary-update" });
  a.release(); a.release();
  assert.equal(lock.holder("claude"), null);
  runs = [{ providerId: "claude:acct" }];
  const c = lock.tryAcquire("claude");
  assert.deepEqual({ ok: c.ok, code: c.code, reason: c.reason }, { ok: false, code: "CLI_BUSY", reason: "running" });
  runs = [];

  await assert.rejects(lock.withLock("agy", { op: "binary-update" }, async () => { assert.ok(lock.holder("agy")); throw new Error("install failed"); }), /install failed/);
  assert.equal(lock.holder("agy"), null, "released after a throw");
  assert.equal(await lock.withLock("agy", {}, async () => 42), 42);
  const held = lock.tryAcquire("codex", { op: "binary-update", label: "Updating Codex" });
  const err = await lock.withLock("codex", { op: "plugin-install" }, async () => "never").catch((e) => e);
  assert.ok(err instanceof CliBusyError);
  assert.equal(err.code, "CLI_BUSY"); assert.equal(err.status, 409); assert.equal(err.reason, "locked"); assert.equal(err.holder.op, "binary-update");
  held.release();
  assert.deepEqual(lock.holders(), []);
  assert.throws(() => lock.tryAcquire("../x"), /invalid CLI id/);
});

test("waitFree: immediate when free, onWait once, wakes on release, times out, aborts", async () => {
  assert.equal(CLI_WAIT_TIMEOUT_MS, 150_000);
  const lock = createCliLock();
  assert.deepEqual(await lock.waitFree("claude"), { ok: true });
  const h = lock.tryAcquire("claude", { op: "binary-update", label: "Updating Claude CLI" });
  const seen = [];
  const p = lock.waitFree("claude", { pollMs: 5000, onWait: (x) => seen.push(x.op) });
  await tick();
  h.release();
  assert.deepEqual(await p, { ok: true }, "woken by release (not by the 5 s poll)");
  assert.deepEqual(seen, ["binary-update"]);
  const h2 = lock.tryAcquire("claude", { op: "binary-update" });
  const t = await lock.waitFree("claude", { timeoutMs: 30, pollMs: 10 });
  assert.equal(t.ok, false); assert.equal(t.reason, "timeout"); assert.equal(t.holder.op, "binary-update");
  const ac = new AbortController();
  const q = lock.waitFree("claude", { signal: ac.signal, pollMs: 5000 });
  ac.abort();
  assert.equal((await q).reason, "aborted");
  h2.release();
});

test("runner: a run started while an update holds its CLI waits visibly (tracked, stoppable) and spawns after release", async () => {
  const lock = createCliLock({ getRuns: () => runners.listRuns() });
  assert.equal(runners.configureCliLock(lock), true);
  try {
    const provider = { id: "codex", runner: "codex", label: "Codex", binPath: process.execPath, model: "" };
    const upd = lock.tryAcquire("codex", { op: "binary-update", label: "Updating Codex CLI" });
    const events = [];
    const r = runners.startRun({ provider, prompt: "hi", cwd: os.tmpdir(), onEvent: (e) => events.push(e) });
    assert.equal(r.pid, null, "nothing spawned while the update holds codex");
    const rec = runners.listRuns().find((x) => x.runId === r.runId);
    assert.equal(rec.kind, "cli-wait");
    assert.ok(lock.busy().has("codex"), "the waiting run makes codex busy: no second mutation can start");
    await tick();
    assert.ok(events.some((e) => e.type === "status" && /Waiting for Codex CLI update/.test(e.text)), JSON.stringify(events));
    assert.equal(events.some((e) => e.type === "started"), false);
    upd.release();
    const res = await r.promise;
    assert.ok(events.some((e) => e.type === "started" && e.pid > 0), "spawned once the lock was released");
    assert.equal(typeof res.code, "number");
    assert.equal(runners.listRuns().some((x) => x.runId === r.runId), false);

    // Stop while waiting -> cancelled, nothing spawned
    const upd2 = lock.tryAcquire("codex", { op: "binary-update" });
    const ev2 = [];
    const r2 = runners.startRun({ provider, prompt: "hi", cwd: os.tmpdir(), onEvent: (e) => ev2.push(e) });
    const st = await runners.stopRun(r2.runId);
    assert.equal(st.ok, true);
    const res2 = await r2.promise;
    assert.equal(res2.stopped, true);
    assert.match(res2.error, /cancelled while waiting/);
    assert.equal(ev2.some((e) => e.type === "started"), false);
    upd2.release();

    // free CLI: the unchanged synchronous fast path (pid right away)
    const r3 = runners.startRun({ provider, prompt: "hi", cwd: os.tmpdir() });
    assert.ok(r3.pid > 0);
    await r3.promise;
  } finally { runners.configureCliLock(null); }
});

test("#5 waitFree never answers ok to a cancelled caller (pre-aborted, or abort + release in the same synchronous turn)", async () => {
  const lock = createCliLock();
  const pre = new AbortController(); pre.abort();
  assert.equal((await lock.waitFree("claude", { signal: pre.signal })).reason, "aborted", "aborted even while the CLI is free");
  const h = lock.tryAcquire("claude", { op: "binary-update" });
  const ac = new AbortController();
  const p = lock.waitFree("claude", { signal: ac.signal, pollMs: 5000 });
  await tick();
  ac.abort(); h.release(); // same tick: the release wakes the waiter, but the abort must still win
  const r = await p;
  assert.equal(r.ok, false); assert.equal(r.reason, "aborted");
});

test("#5 runner: stopRun({ confirm: true }) on a queued run is final — a release in the same tick never spawns it", async () => {
  const lock = createCliLock({ getRuns: () => runners.listRuns() });
  runners.configureCliLock(lock);
  try {
    const provider = { id: "codex", runner: "codex", label: "Codex", binPath: process.execPath, model: "" };
    const upd = lock.tryAcquire("codex", { op: "binary-update" });
    const ev = [];
    const r = runners.startRun({ provider, prompt: "hi", cwd: os.tmpdir(), onEvent: (e) => ev.push(e) });
    await tick();
    const stopP = runners.stopRun(r.runId, { confirm: true });
    upd.release(); // released in the same synchronous turn as the Stop
    const st = await stopP;
    assert.equal(st.confirmed, true);
    const res = await r.promise;
    assert.equal(res.stopped, true);
    assert.equal(ev.some((e) => e.type === "started"), false, "a confirmed Stop never lets the queued launch spawn");
    assert.equal(runners.listRuns().some((x) => x.runId === r.runId), false);
  } finally { runners.configureCliLock(null); }
});

test("#6 runner: a queued WRITABLE run re-reads the live permission after waitFree and cancels on a Read-Only downgrade", async () => {
  const lock = createCliLock({ getRuns: () => runners.listRuns() });
  runners.configureCliLock(lock);
  try {
    const provider = { id: "codex", runner: "codex", label: "Codex", binPath: process.execPath, model: "" };
    let mode = "turbo"; const checks = [];
    const checkPermission = () => { checks.push(mode); return mode === "turbo" ? { ok: true } : { ok: false }; };
    const upd = lock.tryAcquire("codex", { op: "binary-update" });
    const ev = [];
    const r = runners.startRun({ provider, prompt: "hi", cwd: os.tmpdir(), readOnly: false, checkPermission, onEvent: (e) => ev.push(e) });
    await tick();
    mode = "readonly"; // the user downgraded the chat while the run waited
    upd.release();
    const res = await r.promise;
    assert.equal(res.ok, false); assert.equal(res.permissionDowngraded, true);
    assert.equal(res.error, runners.PERMISSION_DOWNGRADED_ERROR);
    assert.equal(ev.some((e) => e.type === "started"), false, "the stale writable invocation never spawned");
    assert.deepEqual(checks, ["readonly"], "checked once, right before the launch");
    // a read-only run never consults it; a still-Turbo run spawns normally
    assert.equal(runners.permissionRevalidator(checkPermission, true), null);
    mode = "turbo";
    const upd2 = lock.tryAcquire("codex", { op: "binary-update" });
    const ev2 = [];
    const r2 = runners.startRun({ provider, prompt: "hi", cwd: os.tmpdir(), readOnly: false, checkPermission, onEvent: (e) => ev2.push(e) });
    await tick(); upd2.release();
    await r2.promise;
    assert.ok(ev2.some((e) => e.type === "started"));
  } finally { runners.configureCliLock(null); }
});

test("#6 orchestrator: writablePermissionCheck follows the LIVE thread mode (Direct needs Turbo, bees need non-Read-Only)", () => {
  let mode = "turbo";
  const orch = new Orchestrator({ store: { getThread: () => ({ permissionMode: mode }), getSafety: () => ({}) }, runners: { startRun() {} }, launchStaggerMs: 0 });
  const direct = orch.writablePermissionCheck("t1", "direct");
  const worker = orch.writablePermissionCheck("t1", "worker");
  assert.equal(direct().ok, true); assert.equal(worker().ok, true);
  mode = "review";
  assert.equal(direct().ok, false); assert.equal(worker().ok, true);
  mode = "readonly";
  assert.equal(worker().ok, false); assert.match(worker().error, /Read-Only/);
});

test("#10 warm Queen sessions are only resumed for the same tier and the same explicitly requested model", async () => {
  assert.equal(queenSessionCompatible({ sessionTier: "fast", tier: "deep" }), false);
  assert.equal(queenSessionCompatible({ sessionTier: "deep", tier: "deep", sessionModel: "claude-opus-5-5" }), true, "an auto-promoted default keeps the warm session");
  assert.equal(queenSessionCompatible({ sessionModel: "claude-sonnet-5-5", explicitModel: "claude-fable-5-2" }), false);
  assert.equal(queenSessionCompatible({ sessionModel: "claude-sonnet-5-5", explicitModel: "claude-sonnet-5-5" }), true);
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v250-warm-"));
  const store = new StateStore({ dataDir: data, swarmStatePath: path.join(data, "s.json"), storage: "json" });
  const th = store.addThread({ title: "t" });
  const PROVS = { fable: { id: "fable", label: "Fable", tier: "flagship", runner: "claude", binPath: "fake", capabilities: ["queen", "plan", "review"], queenOnly: true, readOnly: true, quotaGroup: "claude", defaultPrio: "burn", available: true, model: "claude-fable-5-2", modelSource: "builtin" } };
  const calls = [];
  const orch = new Orchestrator({
    store, launchStaggerMs: 0,
    getRouterState: async () => buildRouterState({ providers: PROVS, order: ["fable"], protocol: store.getProtocol(), safety: { ...store.getSafety(), apiKeyModeActive: false } }),
    runners: { startRun: ({ model, resume }) => { calls.push({ model: model || null, resume: resume || null }); return { runId: `r${calls.length}`, pid: null, promise: Promise.resolve({ ok: true, text: "ok", steps: [], sessionId: `sess-${String(calls.length).padStart(4, "0")}-bbbb` }) }; } },
  });
  // a Fast Coordinator (Sonnet on the Queen seat) left a warm session behind
  store.setCliSession(th.id, "claude", "sess-fast-0001", "claude-sonnet-5-5");
  store.addMessage(th.id, { role: "queen", text: "fast reply", meta: { providerId: "fable", queenTier: "fast" } });
  await orch.runQueen({ threadId: th.id, prompt: "deep please", tier: { tier: "deep", reason: "explicit" } });
  assert.deepEqual(calls[0], { model: null, resume: null }, "Deep Fable never resumes the Fast Sonnet session");
  store.addMessage(th.id, { role: "queen", text: "deep reply", meta: { providerId: "fable", queenTier: "deep" } });
  await orch.runQueen({ threadId: th.id, prompt: "again", tier: { tier: "deep", reason: "explicit" } });
  assert.equal(calls[1].resume, "sess-0001-bbbb", "same tier stays warm");
});

test("#11 unsupported-model errors are never treated as a resume failure (no automatic fresh retry); explicit is a boolean flag", async () => {
  assert.equal(looksLikeResumeFailure({ ok: false, text: "", error: "API Error: 404 model: claude-opus-5-6 is not supported" }), false);
  assert.equal(looksLikeResumeFailure({ ok: false, text: "", error: "x", unsupportedModel: { model: "m" } }), false);
  assert.equal(looksLikeResumeFailure({ ok: false, text: "", error: "No conversation found with session ID" }), true);
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v250-unsup-"));
  const store = new StateStore({ dataDir: data, swarmStatePath: path.join(data, "s.json"), storage: "json" });
  const th = store.addThread({ title: "t" });
  const suppressed = []; let runs = 0;
  const latest = { id: "claude", label: "Claude · Opus 5.6", runner: "claude", binPath: "fake", model: "claude-opus-5-6", modelSource: "latest" };
  const orch = new Orchestrator({
    store, launchStaggerMs: 0, getRouterState: async () => ({ providers: {}, order: [] }),
    runners: { startRun: () => { runs++; return { runId: "r", pid: null, promise: Promise.resolve({ ok: false, text: "", steps: [], error: "invalid model: claude-opus-5-6" }) }; } },
    modelUpdates: () => ({ suppress: (seat, id) => { suppressed.push([seat, id]); return true; } }),
    getCachedProviders: () => ({}),
  });
  // the user explicitly picked the SAME id as the current default in Direct: explicit, so it is never suppressed
  await orch.runProvider({ provider: latest, model: "claude-opus-5-6", explicitModel: true, prompt: "x", readOnly: true, role: "direct", workerId: "d1", threadId: th.id, task: "t" });
  assert.equal(suppressed.length, 0);
  // the same id arriving as the auto default (explicitModel: false) is suppressed once
  await orch.runProvider({ provider: latest, model: "claude-opus-5-6", explicitModel: false, prompt: "x", readOnly: true, role: "direct", workerId: "d2", threadId: th.id, task: "t" });
  assert.deepEqual(suppressed, [["claude", "claude-opus-5-6"]]);
  assert.equal(runs, 2, "each call ran exactly once — no automatic retry");
});

function fakeStore() {
  const state = { threads: [], workers: [], projects: [], activeProjectId: null, priorities: {}, settings: { autoRefreshModels: true, autoReconcileLocal: true, modelPins: {} } };
  return {
    state,
    updateSettings(patch) {
      for (const [k, v] of Object.entries(patch)) { if (typeof v !== "boolean") throw new Error(`${k} must be true or false`); state.settings[k] = v; }
      return state.settings;
    },
  };
}
function router({ dataDir, store, cliLock = null, modelUpdates = null }) {
  let last = null;
  const v2 = createV2Router({ dataDir, store, cliLock, modelUpdates, send: (_res, status, obj) => { last = { status, json: obj }; }, readBody: async (req) => req.body ?? {} });
  const call = async (method, p, body) => { last = null; const handled = await v2.handle({ method, body }, {}, new URL(`http://127.0.0.1${p}`)); assert.notEqual(handled, false); return last; };
  return { v2, call };
}

test("routes: /api/v2/cli-updates/status | config | update-cli (CLI_BUSY-safe) | refresh | upgrade-pin; legacy routes intact", async () => {
  const dataDir = tmp("routes");
  const store = fakeStore();
  const lock = createCliLock({ getWorkers: () => store.state.workers });
  const calls = [];
  const modelUpdates = {
    status: async () => ({ seats: { claude: { model: "claude-opus-5-6", source: "latest" } }, pins: {} }),
    refresh: async (scope) => { calls.push(["refresh", scope]); return { ok: true, notices: [] }; },
    upgradePin: async (seat, modelId) => { calls.push(["upgrade", seat, modelId]); return seat === "gclaude" ? { ok: true, seat, modelId } : { ok: false, error: "that seat is not pinned" }; },
    onConfig: (patch) => calls.push(["config", patch]),
  };
  const { v2, call } = router({ dataDir, store, cliLock: lock, modelUpdates });
  try {
    const st = await call("GET", "/api/v2/cli-updates/status");
    assert.equal(st.status, 200);
    assert.equal(st.json.autoUpdateClis, false, "CLI auto-update stays OFF by default");
    assert.equal(st.json.autoRefreshModels, true, "online model refresh is ON by default");
    assert.equal(st.json.autoReconcileLocal, true);
    assert.deepEqual(CLI_UPDATE_TOGGLES, ["autoUpdateClis", "autoReconcileLocal", "autoRefreshModels"]);
    for (const id of ["claude", "agy", "codex"]) assert.ok(id in st.json.clis, id);
    assert.equal(st.json.clis.claude.channel, "unknown", "no resolved path -> unknown channel (never guessed)");
    assert.equal(st.json.models.seats.claude.model, "claude-opus-5-6");

    const cfg = await call("POST", "/api/v2/cli-updates/config", { autoRefreshModels: false, autoUpdateClis: true });
    assert.deepEqual([cfg.status, cfg.json.autoRefreshModels, cfg.json.autoUpdateClis, cfg.json.autoReconcileLocal], [200, false, true, true]);
    assert.equal(store.state.settings.autoRefreshModels, false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, "cli_watcher_state.json"), "utf8")).autoUpdateEnabled, true);
    assert.deepEqual(calls.at(-1), ["config", { autoRefreshModels: false }]);
    assert.equal((await call("POST", "/api/v2/cli-updates/config", { autoRefreshModels: "no" })).status, 400);
    assert.equal((await call("POST", "/api/v2/cli-updates/config", {})).status, 400);
    await call("POST", "/api/v2/cli-updates/config", { autoUpdateClis: false, autoRefreshModels: true });

    // update-cli: an update / install already holds claude -> refused before anything runs (no npm / no binary)
    const held = lock.tryAcquire("claude", { op: "plugin-install", label: "Installing a plugin" });
    const busy = await call("POST", "/api/v2/cli-updates/update-cli", { cliId: "claude" });
    assert.equal(busy.status, 409);
    assert.match(busy.json.error, /already running/);
    held.release();
    // a bee using claude -> refused
    store.state.workers.push({ id: "w1", providerId: "claude", status: "working" });
    const bee = await call("POST", "/api/v2/cli-updates/update-cli", { cliId: "claude" });
    assert.equal(bee.status, 409);
    assert.match(bee.json.error, /bee is actively using/);
    // the legacy route says the same
    assert.equal((await call("POST", "/api/v2/cli-watcher/claude/update", {})).status, 409);
    store.state.workers.length = 0;
    assert.equal((await call("POST", "/api/v2/cli-updates/update-cli", { cliId: "../evil" })).status, 400);
    // agy without a confirmed native path has no update method at all
    const agy = await call("POST", "/api/v2/cli-updates/update-cli", { cliId: "agy" });
    assert.equal(agy.status, 409);
    assert.match(agy.json.error, /no npm package|own installer/);

    const rf = await call("POST", "/api/v2/cli-updates/refresh", {});
    assert.equal(rf.status, 200);
    assert.deepEqual(rf.json.probed, [], "no discovery -> nothing spawned");
    assert.deepEqual(calls.find((c) => c[0] === "refresh"), ["refresh", { manual: true, network: true, local: true }]);

    assert.equal((await call("POST", "/api/v2/cli-updates/upgrade-pin", { seat: "gclaude", modelId: "claude-opus-5-6" })).status, 200);
    const refused = await call("POST", "/api/v2/cli-updates/upgrade-pin", { seat: "claude", modelId: "claude-opus-5-6" });
    assert.equal(refused.status, 409);
    assert.equal((await call("POST", "/api/v2/cli-updates/upgrade-pin", { seat: 1 })).status, 400);

    assert.equal((await call("GET", "/api/v2/cli-watcher/status")).status, 200, "legacy status route intact");
  } finally { await v2.close(); }
});
