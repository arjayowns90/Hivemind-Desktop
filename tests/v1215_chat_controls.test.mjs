// v1.2.15 chat controls regression suite.
//  1. Stop must stop: every launch phase (slot queue, launch lock / stagger, RAM guard, runId mismatch, steer follow-up,
//     interrupt relaunch, Direct chat), one click (kill confirmed, one retry), a stopped bee is never relaunched, real
//     failures are errors, and a turn whose bees were ALL stopped by the user is not reviewed.
//  2. Chat-box Stop (POST /api/threads/:id/stop): Queen / Direct + bees stopped, review skipped, queue held.
//  3. Send now / Alt+Enter: a running Queen is stopped (her partial plan never dispatches); with only bees running they
//     keep working and the new Queen turn starts at once (one Queen per thread, order kept, busy accounting right).
//  4. Short bee names (given, generated, legacy) - the raw id is never a name.
//  5. Chat images open the full-window lightbox.  6. Effort default medium.  7. Start / Pause label.
//  8. Split-out chat panes use the live typing indicator.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { StateStore, cleanBeeName, nextBeeName, legacyBeeName } from "../server/state_store.mjs";
import { Orchestrator, parseQueenOutput, buildQueenContext, QUEEN_FORMAT } from "../server/orchestrator.mjs";
import { buildRouterState } from "../server/router.mjs";
import * as runners from "../server/runners.mjs";
import { startServer } from "../server/index.mjs";
import { threadToMarkdown } from "../server/chat_export.mjs";
import { beeName, beeDisplayName, beesHtml } from "../web/bees_panel.js";
import { beeDisplayName as steerName } from "../web/composer_menu.js";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { seedScrubberChats, openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v1215cc-"));
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ } });
let n = 0;
const tmp = (name) => { const d = path.join(tmpRoot, `${name}-${++n}`); fs.mkdirSync(d, { recursive: true }); return d; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, { timeout = 6000, step = 10, what = "condition" } = {}) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeout) throw new Error(`timed out waiting for ${what}`);
    await sleep(step);
  }
}

const PROVIDERS = () => ({
  fable: { id: "fable", label: "Queen Bee · Fable 5.2 High", cli: "claude", runner: "claude", model: "claude-fable-5-2", effort: "high", tier: "flagship", capabilities: ["queen", "plan", "review"], queenOnly: true, readOnly: true, defaultPrio: "burn", available: true, binPath: "claude" },
  claude: { id: "claude", label: "Claude CLI · Opus 5.5", cli: "claude", runner: "claude", model: "claude-opus-5-5", tier: "flagship", capabilities: ["code", "review", "read_heavy", "web_research", "summarize"], defaultPrio: "burn", available: true, binPath: "claude" },
  qwen: { id: "qwen", label: "Qwen Code", cli: "qwen", runner: "qwen", model: "", tier: "budget", capabilities: ["code", "read_heavy", "summarize"], defaultPrio: "burn", available: true, binPath: "qwen" },
});
const HOLD = Symbol("hold");
const ok = (text) => ({ ok: true, code: 0, text, steps: [] });
const plan = (t, dispatch = []) => `REPLY_TO_USER:\n${t}\nDISPATCH_PLAN:\n\`\`\`json\n${JSON.stringify(dispatch)}\n\`\`\``;
const isReview = (c) => c.prompt.includes("## Worker results");
const newMsg = (c) => /## New message from the user\n([^\n]*)/.exec(c.prompt)?.[1] || null;

/**
 * Orchestrator with a real StateStore and a scriptable fake runner. respond(call) returns a result (finished at once)
 * or HOLD (pending until finish() / stopRun). A stopped run resolves with { stopped: true, text: call.partial }.
 */
function makeOrch({ respond = () => ok("done"), providers = PROVIDERS(), launchStaggerMs = 0, checkGuards = null, maxWorkers = null, protocol = null, stopRun = null } = {}) {
  const dir = tmp("orch");
  const store = new StateStore({ dataDir: path.join(dir, "state"), swarmStatePath: path.join(dir, "board.json") });
  if (protocol) store.setProtocol(protocol);
  const calls = []; const pending = new Map(); const stops = []; const events = [];
  const q = { live: 0, max: 0 };
  const fakeRunners = {
    startRun(opts) {
      const i = calls.length + 1; const runId = `run_${i}`;
      const call = { i, runId, providerId: opts.provider.id, prompt: opts.prompt, effort: opts.effort, hasEffort: "effort" in opts, resume: opts.resume ?? null, done: false, partial: "" };
      calls.push(call);
      const queen = opts.provider.id === "fable";
      if (queen) { q.live++; q.max = Math.max(q.max, q.live); }
      let resolve;
      const promise = new Promise((r) => { resolve = r; }).then((res) => { call.done = true; if (queen) q.live--; return res; });
      pending.set(runId, { resolve, call });
      const out = respond(call, i);
      if (out !== HOLD) { pending.delete(runId); resolve(out); }
      return { runId, pid: 1000 + i, promise };
    },
    async stopRun(runId, opts) {
      stops.push({ runId, opts });
      if (stopRun) return stopRun(runId, opts);
      const p = pending.get(runId);
      if (!p) return { runId, ok: false, error: "not running" };
      pending.delete(runId);
      p.resolve({ ok: false, code: null, stopped: true, text: p.call.partial || "", steps: [] });
      return { runId, ok: true, confirmed: true };
    },
  };
  const orch = new Orchestrator({
    store, runners: fakeRunners, emit: (t, d) => events.push([t, d]), launchStaggerMs, guardRetryMs: 10, checkGuards,
    getRouterState: async () => buildRouterState({ providers, priorities: store.state.priorities, order: Object.keys(providers), protocol: store.getProtocol() }),
  });
  if (maxWorkers != null) orch.maxWorkers = () => maxWorkers;
  const finish = (pred, res) => {
    for (const [runId, p] of pending) if (pred(p.call)) { pending.delete(runId); p.resolve(res); return p.call; }
    throw new Error("no pending run matched");
  };
  const thread = () => store.addThread({ title: "t" }).id;
  const send = (tid, text, options = {}) => { store.addMessage(tid, { role: "user", text }); return orch.handleMessage(tid, text, options); };
  const worker = (task, status = null) => store.state.workers.find((w) => w.task === task && (!status || w.status === status)) || null;
  const userTexts = (tid) => store.getMessages(tid).filter((m) => m.role === "user").map((m) => m.text);
  const pendingCall = (pred) => [...pending.values()].map((p) => p.call).find(pred) || null;
  return { store, orch, calls, pending, stops, events, q, finish, thread, send, worker, userTexts, pendingCall };
}
const twoBees = [{ task: "Task A", taskType: "fix", provider: "claude" }, { task: "Task B", taskType: "fix", provider: "claude" }];
const beeCalls = (o, task) => o.calls.filter((c) => c.providerId !== "fable" && c.prompt.includes(task));

// ------------------------------------------------------------------------------------------------ 1. Stop must stop
describe("v1.2.15 Stop: every launch phase", { timeout: 60_000 }, () => {
  test("queued for a worker slot: one stop cancels it, it never launches; the bee that finished is still reviewed", async () => {
    const o = makeOrch({ protocol: "full_tilt", maxWorkers: 1, respond: (c) => (c.providerId === "fable" ? ok(isReview(c) ? plan("reviewed") : plan("two bees", twoBees)) : HOLD) });
    const tid = o.thread(); const turn = o.send(tid, "go");
    await waitFor(() => o.worker("Task A", "working"), { what: "A buzzing" });
    const B = o.worker("Task B", "queued"); assert.ok(B, "B waits for the only slot");
    const r = await o.orch.stopWorker(B.id);
    assert.equal(r.ok, true); assert.equal(r.cancelled, true);
    o.finish((c) => c.prompt.includes("Task A"), ok("A done"));
    await turn;
    assert.equal(beeCalls(o, "Task B").length, 0, "B never launched");
    assert.deepEqual([o.store.getWorker(B.id).status, o.store.getWorker(B.id).stoppedByUser], ["blocked", true]);
    const review = o.calls.find(isReview);
    assert.ok(review, "a bee finished normally, so the review still runs");
    assert.match(review.prompt, /Task: Task A/); assert.doesNotMatch(review.prompt, /Task: Task B/);
    assert.match(review.prompt, /1 more bee\(s\) of this turn were stopped by the user/);
  });

  test("inside the launch lock (stagger): a bee stopped there is never launched (it used to start anyway)", async () => {
    const o = makeOrch({ protocol: "full_tilt", launchStaggerMs: 400, respond: (c) => (c.providerId === "fable" ? ok(isReview(c) ? plan("reviewed") : plan("two bees", twoBees)) : HOLD) });
    const tid = o.thread(); const turn = o.send(tid, "go");
    await waitFor(() => beeCalls(o, "Task A").length, { what: "A launched" });
    // B now holds the launch lock and waits out the stagger (v1.2.15 de-flake: wait for that state, not a fixed 60 ms)
    const B = await waitFor(() => { const w = o.worker("Task B"); return w && o.orch.queuedIds.has(w.id) && !o.orch.slotWaiters.some((x) => x.workerId === w.id) ? w : null; }, { what: "B inside the launch lock" });
    assert.equal(B.status, "queued"); assert.ok(o.orch.queuedIds.has(B.id));
    assert.equal(o.orch.slotWaiters.some((w) => w.workerId === B.id), false, "B is past the slot queue");
    assert.equal((await o.orch.stopWorker(B.id)).ok, true);
    await sleep(600);
    assert.equal(beeCalls(o, "Task B").length, 0, "never launched after the stagger");
    o.finish((c) => c.prompt.includes("Task A"), ok("A done"));
    await turn;
    assert.equal(o.store.getWorker(B.id).status, "blocked");
  });

  test("during the RAM / hardware guard check and while waiting on a guard: never launched", async () => {
    let gate = null;
    const checkGuards = async ({ item }) => {
      if (item.task === "Task A") { await new Promise((r) => { gate = r; }); return { ok: true }; }
      return { ok: false, guard: "minFreeRamGb", reason: "anti-lockup: free RAM is low" };
    };
    const o = makeOrch({ protocol: "full_tilt", checkGuards, respond: (c) => (c.providerId === "fable" ? ok(isReview(c) ? plan("reviewed") : plan("two bees", twoBees)) : HOLD) });
    const tid = o.thread(); const turn = o.send(tid, "go");
    await waitFor(() => gate, { what: "A in the guard check" });
    const A = o.worker("Task A");
    assert.equal((await o.orch.stopWorker(A.id)).ok, true);
    gate();
    await waitFor(() => o.events.some(([t, d]) => t === "orchestrator" && d.phase === "guard_wait"), { what: "B held by a guard" });
    const B = o.worker("Task B");
    assert.equal((await o.orch.stopWorker(B.id)).cancelled, true);
    await turn;
    assert.equal(o.calls.filter((c) => c.providerId === "claude").length, 0, "neither bee launched");
    assert.deepEqual([o.store.getWorker(A.id).status, o.store.getWorker(B.id).status], ["blocked", "blocked"]);
    assert.equal(o.calls.filter(isReview).length, 0, "every bee stopped by the user: no review");
  });

  test("runId mismatch: Stop hits the live run even when the record holds a stale runId; all stopped -> no review, one line", async () => {
    const o = makeOrch({ respond: (c) => (c.providerId === "fable" ? ok(plan("one bee", [twoBees[0]])) : HOLD) });
    const tid = o.thread(); const turn = o.send(tid, "go");
    const A = await waitFor(() => o.worker("Task A", "working"), { what: "A buzzing" });
    const live = beeCalls(o, "Task A")[0].runId;
    o.store.upsertWorker({ id: A.id, runId: "run_stale" });
    const r = await o.orch.stopWorker(A.id);
    assert.equal(r.ok, true); assert.equal(r.runId, live);
    assert.deepEqual(o.stops.map((s) => s.runId), [live]);
    assert.equal(o.stops[0].opts?.confirm, true, "the kill is confirmed");
    const res = await turn;
    assert.equal(res.reason, "all_stopped");
    assert.equal(o.store.getWorker(A.id).status, "stopped");
    assert.equal(o.calls.filter((c) => c.providerId === "fable").length, 1, "no Queen review run");
    const sys = o.store.getMessages(tid).filter((m) => m.role === "system").map((m) => m.text);
    assert.deepEqual(sys, ["You stopped the bee of this turn, so Queen Bee did not review it."]);
    assert.equal(o.events.filter(([t, d]) => t === "orchestrator" && d.phase === "done").length, 1);
  });

  test("steer follow-up: a stopped bee never runs its queued follow-up and refuses new steering", async () => {
    const o = makeOrch({ respond: (c) => (c.providerId === "fable" ? ok(isReview(c) ? plan("reviewed") : plan("one bee", [twoBees[0]])) : HOLD) });
    const tid = o.thread(); const turn = o.send(tid, "go");
    const A = await waitFor(() => o.worker("Task A", "working"), { what: "A buzzing" });
    await o.orch.steer(A.id, { mode: "followup", text: "also do X" });
    assert.equal((await o.orch.stopWorker(A.id)).ok, true);
    await turn;
    assert.equal(o.calls.filter((c) => c.providerId === "claude").length, 1, "no follow-up run");
    await assert.rejects(o.orch.steer(A.id, { mode: "followup", text: "again" }), (e) => e.status === 409);
  });

  test("interrupt relaunch: Stop right after an interrupt ends the bee for good (no further run)", async () => {
    const o = makeOrch({ respond: (c) => (c.providerId === "fable" ? ok(isReview(c) ? plan("reviewed") : plan("one bee", [twoBees[0]])) : HOLD) });
    const tid = o.thread(); const turn = o.send(tid, "go");
    const A = await waitFor(() => o.worker("Task A", "working"), { what: "A buzzing" });
    await o.orch.steer(A.id, { mode: "interrupt", text: "change of plan" });
    assert.equal((await o.orch.stopWorker(A.id)).ok, true);
    await turn;
    const runs = o.calls.filter((c) => c.providerId === "claude");
    assert.ok(runs.length <= 2, "at most the interrupt relaunch, never another");
    assert.ok(runs.every((c) => c.done), "nothing left running");
    assert.equal(o.store.getWorker(A.id).status, "stopped");
  });

  test("sticky flag at the shared launch point: runProvider refuses a user-stopped worker (follow-up / rework / fallback)", async () => {
    const o = makeOrch(); const tid = o.thread();
    o.orch.markUserStopped("w_sticky");
    const r = await o.orch.runProvider({ provider: PROVIDERS().claude, prompt: "p", role: "worker", workerId: "w_sticky", threadId: tid, task: "t" });
    assert.deepEqual([r.ok, r.stopped, r.userStopped], [false, true, true]);
    assert.equal(o.calls.length, 0, "no process started");
    assert.equal(o.store.getWorker("w_sticky").status, "stopped");
  });

  test("Direct chat: stopped while waiting for a slot, or while waiting for the per-thread Queen lock -> never launched", async () => {
    const dm = { providerId: "claude", model: "claude-opus-5-5", label: "Opus 5.5" };
    const o = makeOrch({ maxWorkers: 0, respond: () => HOLD });
    const tid = o.thread(); o.store.patchThread(tid, { directModel: dm });
    const turn = o.send(tid, "hello");
    const d = await waitFor(() => o.store.state.workers.find((w) => w.role === "direct" && w.status === "queued"), { what: "direct queued" });
    assert.equal((await o.orch.stopWorker(d.id)).cancelled, true);
    await turn;
    assert.equal(o.calls.length, 0);

    const o2 = makeOrch({ respond: () => HOLD });
    const t2 = o2.thread(); o2.store.patchThread(t2, { directModel: dm });
    let release; o2.orch.withQueenLock(t2, () => new Promise((r) => { release = r; }));
    const turn2 = o2.send(t2, "hello");
    const d2 = await waitFor(() => { const w = o2.store.state.workers.find((x) => x.role === "direct"); return w && !o2.orch.queuedIds.has(w.id) ? w : null; }, { what: "direct past its slot" });
    const r = await o2.orch.stopWorker(d2.id);
    assert.equal(r.ok, true); assert.equal(r.notRunning, true);
    release();
    await turn2;
    assert.equal(o2.calls.length, 0, "the Direct run never started");
    assert.equal(o2.store.getWorker(d2.id).status, "stopped");
  });
});

describe("v1.2.15 Stop: one click, confirmed, real failures reported", { timeout: 60_000 }, () => {
  test("runners.stopRun({ confirm }) kills a real process tree and confirms it is gone", async () => {
    const run = runners.spawnTracked(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { providerId: "dummy" });
    const r = await runners.stopRun(run.runId, { confirm: true });
    assert.deepEqual([r.ok, r.confirmed, r.retried], [true, true, false]);
    assert.equal(runners.isRunActive(run.runId), false);
    await run.done;
    assert.throws(() => process.kill(run.pid, 0), "the process is gone");
  });

  test("stopRun({ confirm }): still there after the kill -> retried once; never gone -> ok: false with an error", async () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
    const exited = new Promise((r) => child.on("exit", r));
    const id = `run_test_retry_${Date.now()}`;
    runners.activeRuns.set(id, { runId: id, pid: child.pid, providerId: "t", kind: "cli", startedAt: Date.now(), stopped: false, child: { kill: () => { runners.activeRuns.delete(id); } } });
    const r = await runners.stopRun(id, { confirm: true, confirmMs: 150 });
    assert.deepEqual([r.ok, r.retried], [true, true]);
    await exited;
    const id2 = `run_test_stuck_${Date.now()}`;
    runners.activeRuns.set(id2, { runId: id2, pid: child.pid, providerId: "t", kind: "cli", startedAt: Date.now(), stopped: false, child: { kill() {} } });
    const r2 = await runners.stopRun(id2, { confirm: true, confirmMs: 100 });
    runners.activeRuns.delete(id2);
    assert.deepEqual([r2.ok, r2.retried], [false, true]); assert.ok(r2.error);
  });

  test("one stopWorker call is enough; a kill that fails is an error (not a silent 'stopped'), the bee stays visible", async () => {
    const o = makeOrch({ respond: (c) => (c.providerId === "fable" ? ok(plan("one bee", [twoBees[0]])) : HOLD) });
    const tid = o.thread(); const turn = o.send(tid, "go");
    const A = await waitFor(() => o.worker("Task A", "working"), { what: "A buzzing" });
    const r = await o.orch.stopWorker(A.id);
    assert.equal(r.ok, true); assert.equal(o.stops.length, 1, "exactly one stop request");
    await turn; assert.equal(o.store.getWorker(A.id).status, "stopped");

    const bad = makeOrch({ respond: (c) => (c.providerId === "fable" ? ok(plan("one bee", [twoBees[0]])) : HOLD), stopRun: async () => ({ ok: false, error: "Access is denied." }) });
    const t2 = bad.thread(); bad.send(t2, "go");
    const B = await waitFor(() => bad.worker("Task A", "working"), { what: "bee buzzing" });
    const r2 = await bad.orch.stopWorker(B.id);
    assert.equal(r2.ok, false); assert.match(r2.error, /Could not stop Fix bee 1: Access is denied\./);
    assert.equal(bad.store.getWorker(B.id).stopping, false); assert.equal(bad.store.getWorker(B.id).status, "working");
    bad.finish(() => true, ok("done anyway"));
  });

  test("already finished: Stop never relabels it; an unknown id is reported not found", async () => {
    const o = makeOrch();
    o.store.upsertWorker({ id: "w_fin", status: "done" });
    assert.deepEqual(await o.orch.stopWorker("w_fin"), { ok: true, alreadyFinished: true, status: "done", workerId: "w_fin" });
    assert.equal((await o.orch.stopWorker("w_nobody")).notFound, true);
  });
});

// ------------------------------------------------------------------------------------------------ 3. Send now / Alt+Enter
describe("v1.2.15 Send now", { timeout: 60_000 }, () => {
  test("Queen writing a reply: her run is stopped, her partial plan never dispatches, the chosen message goes now, the rest keep order", async () => {
    const o = makeOrch({
      respond: (c) => {
        if (c.providerId !== "fable") return ok("bee done");
        if (newMsg(c) === "first") { c.partial = plan("On it", [twoBees[0]]); return HOLD; }
        return ok(plan(`answer to ${newMsg(c)}`));
      },
    });
    const tid = o.thread();
    o.orch.submitMessage(tid, { text: "first" });
    await waitFor(() => o.pendingCall((c) => newMsg(c) === "first"), { what: "Queen writing" });
    const ids = ["m2", "m3", "m4"].map((t) => o.orch.submitMessage(tid, { text: t }).queueId);
    const r = await o.orch.sendQueuedNow(tid, ids[1]);
    assert.deepEqual([r.ok, r.mode, r.stopped, r.dispatched], [true, "queen", 1, true]);
    await waitFor(() => !o.orch.isThreadBusy(tid) && !o.orch.listQueue(tid).length, { what: "all drained" });
    assert.equal(o.calls.filter((c) => c.providerId === "claude").length, 0, "the stopped Queen's plan was never dispatched");
    assert.deepEqual(o.userTexts(tid), ["first", "m3", "m2", "m4"]);
    const stopped = o.store.getMessages(tid).find((m) => m.meta?.stopped && m.role === "queen");
    assert.ok(stopped && /_\(stopped\)_/.test(stopped.text) && stopped.meta.ignoredDispatch === 1);
    assert.equal(o.q.max, 1, "never two Queen processes at once");
  });

  test("only bees running: the bees keep working, the new Queen turn starts right away, the review waits for her; order + busy stay right", async () => {
    const o = makeOrch({
      respond: (c) => {
        if (c.providerId !== "fable") return HOLD;
        if (isReview(c)) return ok(plan("reviewed"));
        if (newMsg(c) === "first") return ok(plan("one bee", [twoBees[0]]));
        return HOLD;
      },
    });
    const tid = o.thread();
    o.orch.submitMessage(tid, { text: "first" });
    await waitFor(() => o.worker("Task A", "working"), { what: "bee buzzing" });
    const q2 = o.orch.submitMessage(tid, { text: "m2" }).queueId;
    const q3 = o.orch.submitMessage(tid, { text: "m3" }).queueId;
    const r = await o.orch.sendQueuedNow(tid, q3);
    assert.deepEqual([r.ok, r.mode, r.stopped, r.dispatched], [true, "bees", 0, true]);
    await waitFor(() => o.pendingCall((c) => newMsg(c) === "m3"), { what: "Queen started for m3" });
    assert.equal(o.stops.length, 0, "the bee was not stopped");
    assert.equal(o.worker("Task A").status, "working");
    assert.deepEqual(o.orch.listQueue(tid).map((x) => x.id), [q2], "m2 still waits its turn");
    o.finish((c) => c.prompt.includes("Task A"), ok("A done")); // the bee finishes -> its review needs the Queen
    await sleep(80);
    assert.equal(o.calls.filter(isReview).length, 0, "the review waits for the running Queen (per-thread lock)");
    o.finish((c) => newMsg(c) === "m3", ok(plan("answer m3")));
    await waitFor(() => o.calls.filter(isReview).length === 1, { what: "review after m3" });
    await waitFor(() => o.pendingCall((c) => newMsg(c) === "m2"), { what: "m2 dispatched after both turns" });
    o.finish((c) => newMsg(c) === "m2", ok(plan("answer m2")));
    await waitFor(() => !o.orch.isThreadBusy(tid), { what: "idle" });
    assert.deepEqual(o.userTexts(tid), ["first", "m3", "m2"]);
    assert.equal(o.q.max, 1, "one Queen process per thread at a time");
    assert.equal(o.orch.activeQueenByThread.has(tid), false); assert.equal(o.orch.listQueue(tid).length, 0);
  });

  test("Alt+Enter (submitNow): busy -> Send-now semantics without queueing; idle -> a plain send", async () => {
    const o = makeOrch({ respond: (c) => (newMsg(c) === "first" ? HOLD : ok(plan(`re ${newMsg(c)}`))) });
    const tid = o.thread();
    const idle = await o.orch.submitNow(tid, { text: "first" });
    assert.deepEqual([idle.queued, idle.mode], [false, "idle"]);
    await waitFor(() => o.pendingCall((c) => newMsg(c) === "first"), { what: "Queen running" });
    const queued = o.orch.submitMessage(tid, { text: "later" }).queueId;
    const now = await o.orch.submitNow(tid, { text: "urgent" });
    assert.deepEqual([now.queued, now.mode, now.stopped], [false, "queen", 1]);
    assert.ok(now.messageId);
    await waitFor(() => !o.orch.isThreadBusy(tid) && !o.orch.listQueue(tid).length, { what: "drained" });
    assert.deepEqual(o.userTexts(tid), ["first", "urgent", "later"]);
    assert.equal(o.store.getMessages(tid).find((m) => m.text === "urgent").meta?.queued, undefined, "never shown as a queued message");
    assert.ok(queued);
  });
});

// ------------------------------------------------------------------------------------------------ 2. chat-box Stop (server)
const TOKEN = "v1215-chat-controls-token";
async function makeServer({ startRun, stopRun, providers = PROVIDERS() }) {
  const root = tmp("srv");
  const app = await startServer({
    port: 0, dataDir: path.join(root, "state"), swarmStatePath: path.join(root, "board.json"), homeDir: root,
    accessToken: TOKEN, startScheduler: false, liveSyncOptions: false,
    telemetryPaths: Object.fromEntries(["claudeRl", "fableRl", "codexRl", "codexSessions", "ownClaudeRl", "ownFableRl"].map((k) => [k, path.join(root, "no-telemetry", k)])),
    guardOptions: { launchStaggerMs: 0 },
    discover: async () => ({ clis: {}, local: {}, providers }),
    agyRunner: async () => ({ ok: false, providers: {}, buckets: {} }),
    hardwareOptions: { probe: async () => ({}), freemem: () => 32 * 1024 ** 3, gpuLiveProbe: async () => null },
    runners: { startRun, stopRun, killAll: async () => [] },
  });
  const req = (url, body) => fetch(app.url + url, { method: body === undefined ? "GET" : "POST", headers: { "x-hivemind-token": TOKEN, ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const json = async (url, body) => { const r = await req(url, body); return { status: r.status, body: await r.json() }; };
  const events = [];
  const emit = app.orchestrator.emit;
  app.orchestrator.emit = (t, d) => { events.push([t, d]); return emit(t, d); };
  return { app, json, events, close: () => app.close() };
}
function scriptedRunner(respond) {
  const calls = []; const pending = new Map(); const stops = [];
  return {
    calls, pending, stops,
    startRun(opts) {
      const i = calls.length + 1; const runId = `srv_run_${i}`;
      const call = { runId, providerId: opts.provider.id, prompt: opts.prompt, partial: "" };
      calls.push(call);
      let resolve; const promise = new Promise((r) => { resolve = r; });
      pending.set(runId, { resolve, call });
      const out = respond(call);
      if (out !== HOLD) { pending.delete(runId); resolve(out); }
      return { runId, pid: 2000 + i, promise };
    },
    async stopRun(runId) {
      stops.push(runId);
      const p = pending.get(runId); if (!p) return { ok: false, error: "not running" };
      pending.delete(runId); p.resolve({ ok: false, stopped: true, text: p.call.partial, steps: [] });
      return { ok: true, confirmed: true };
    },
    finish(pred, res) { for (const [id, p] of pending) if (pred(p.call)) { pending.delete(id); p.resolve(res); return; } throw new Error("no pending run"); },
  };
}

describe("v1.2.15 chat-box Stop: POST /api/threads/:id/stop", { timeout: 60_000 }, () => {
  test("stops this thread's Queen, holds its queue (chips stay), emits done; another thread keeps running; Send now releases", async () => {
    const run = scriptedRunner((c) => (newMsg(c) === "after stop" ? ok(plan("fresh answer")) : HOLD));
    const s = await makeServer({ startRun: (o) => run.startRun(o), stopRun: (id) => run.stopRun(id) });
    try {
      const a = (await s.json("/api/threads", { title: "A" })).body.id;
      const b = (await s.json("/api/threads", { title: "B" })).body.id;
      await s.json(`/api/threads/${a}/message`, { text: "first" });
      await s.json(`/api/threads/${b}/message`, { text: "other thread" });
      await waitFor(() => run.calls.length === 2, { what: "two Queens" });
      const q = await s.json(`/api/threads/${a}/message`, { text: "after stop" });
      assert.equal(q.body.queued, true);
      const r = await s.json(`/api/threads/${a}/stop`, {});
      assert.equal(r.status, 200); assert.equal(r.body.held, true); assert.equal(r.body.stopped, 1);
      assert.deepEqual(run.stops, [run.calls.find((c) => newMsg(c) === "first").runId], "only thread A's Queen was stopped");
      assert.ok(s.events.some(([t, d]) => t === "orchestrator" && d.threadId === a && d.phase === "done" && d.reason === "stopped"));
      await waitFor(() => !s.app.orchestrator.isThreadBusy(a), { what: "A idle" });
      await sleep(80);
      const queue = (await s.json(`/api/threads/${a}/queue`)).body;
      assert.deepEqual([queue.busy, queue.held, queue.items.length], [false, true, 1], "held: the queued message did not start");
      assert.ok(s.app.store.getMessages(a).some((m) => m.role === "system" && /^Stopped by you\./.test(m.text)));
      assert.equal(s.app.orchestrator.isThreadBusy(b), true, "thread B is untouched");
      const sn = await s.json(`/api/threads/${a}/queue/${queue.items[0].id}/send-now`, {});
      assert.equal(sn.body.dispatched, true);
      await waitFor(() => s.app.store.getMessages(a).some((m) => m.role === "queen" && m.text === "fresh answer"), { what: "released message answered" });
      run.finish((c) => newMsg(c) === "other thread", ok(plan("b done")));
    } finally { await s.close(); }
  });

  test("stops buzzing bees, cancels queued bees, skips the review; a new message releases a held queue in order", async () => {
    const run = scriptedRunner((c) => {
      if (c.providerId === "claude") return HOLD;
      if (isReview(c)) return ok(plan("reviewed"));
      if (newMsg(c) === "first") return ok(plan("two bees", twoBees));
      return ok(plan(`re ${newMsg(c)}`));
    });
    const s = await makeServer({ startRun: (o) => run.startRun(o), stopRun: (id) => run.stopRun(id) });
    try {
      s.app.store.setProtocol("full_tilt");
      s.app.orchestrator.maxWorkers = () => 1;
      const a = (await s.json("/api/threads", { title: "A" })).body.id;
      await s.json(`/api/threads/${a}/message`, { text: "first" });
      await waitFor(() => s.app.store.state.workers.some((w) => w.task === "Task A" && w.status === "working"), { what: "A buzzing" });
      await s.json(`/api/threads/${a}/message`, { text: "q1" });
      const r = await s.json(`/api/threads/${a}/stop`, {});
      assert.deepEqual([r.status, r.body.stopped, r.body.cancelled, r.body.held], [200, 1, 1, true]);
      await waitFor(() => !s.app.orchestrator.isThreadBusy(a), { what: "turn ended" });
      const ws = s.app.store.state.workers.filter((w) => w.threadId === a && w.role === "worker");
      assert.deepEqual(ws.map((w) => w.status).sort(), ["blocked", "stopped"]);
      assert.equal(run.calls.filter((c) => c.providerId === "claude").length, 1, "the queued bee never launched");
      assert.equal(run.calls.filter(isReview).length, 0, "no Queen review");
      await s.json(`/api/threads/${a}/message`, { text: "q2" }); // a new message releases the held queue
      await waitFor(() => !s.app.orchestrator.isThreadBusy(a) && !s.app.orchestrator.listQueue(a).length && s.app.store.getMessages(a).filter((m) => m.role === "queen" && /^re q/.test(m.text)).length === 2, { what: "q1 then q2" });
      assert.deepEqual(s.app.store.getMessages(a).filter((m) => m.role === "user").map((m) => m.text), ["first", "q1", "q2"]);
    } finally { await s.close(); }
  });

  test("worker stop route: a failed kill is a 500 with an error; message { now: true } uses Send-now semantics", async () => {
    const run = scriptedRunner((c) => (c.providerId === "claude" ? HOLD : newMsg(c) === "first" ? ok(plan("bee", [twoBees[0]])) : HOLD));
    const s = await makeServer({ startRun: (o) => run.startRun(o), stopRun: async () => ({ ok: false, error: "Access is denied." }) });
    try {
      const a = (await s.json("/api/threads", { title: "A" })).body.id;
      await s.json(`/api/threads/${a}/message`, { text: "first" });
      const w = await waitFor(() => s.app.store.state.workers.find((x) => x.task === "Task A" && x.status === "working"), { what: "bee buzzing" });
      const r = await s.json(`/api/workers/${w.id}/stop`, {});
      assert.equal(r.status, 500); assert.match(r.body.error, /Could not stop/);
      const now = await s.json(`/api/threads/${a}/message`, { text: "urgent", now: true });
      assert.deepEqual([now.status, now.body.now, now.body.mode], [202, true, "bees"]);
      await waitFor(() => run.calls.some((c) => newMsg(c) === "urgent"), { what: "Queen started for the Alt+Enter message" });
      assert.equal(s.app.store.getWorker(w.id).status, "working", "the bee kept working");
    } finally { await s.close(); }
  });
});

// ------------------------------------------------------------------------------------------------ 4. names, 6. effort
describe("v1.2.15 short bee names", { timeout: 60_000 }, () => {
  test("QUEEN_FORMAT asks for a name; parseQueenOutput keeps a clean one and drops ids / junk", () => {
    assert.match(QUEEN_FORMAT, /"name": "<optional 2-3 plain words, max 24 chars/);
    const d = parseQueenOutput(plan("x", [
      { task: "a", name: "Login fix" }, { task: "b", name: "  Docs   scan, now!! please" }, { task: "c", name: "w_mxkojsg3_0_zxrg" },
      { task: "d", name: "Supercalifragilisticexpialidocious" }, { task: "e" }, { task: "f", name: 42 }, { task: "g", name: "Refactor the authentication" },
    ])).dispatch.map((x) => x.name);
    assert.deepEqual(d, ["Login fix", "Docs scan now", null, "Supercalifragilisticexpi", null, null, "Refactor the"]);
    assert.equal(cleanBeeName("🐝🐝"), null); assert.equal(cleanBeeName("queen_abc"), null);
  });

  test("given names are stored; missing ones become '<Task> bee <n>' per thread; reviews, chat cards and the export use them", async () => {
    const o = makeOrch({ protocol: "full_tilt", respond: (c) => (c.providerId !== "fable" ? ok("done") : isReview(c) ? ok(plan("reviewed")) : ok(plan("three", [
      { task: "T1", taskType: "fix", provider: "claude", name: "Login fix" }, { task: "T2", taskType: "fix", provider: "claude" }, { task: "T3", taskType: "fix", provider: "claude" }, { task: "T4", taskType: "web_research", provider: "claude" },
    ]))) });
    const tid = o.thread(); await o.send(tid, "go");
    assert.deepEqual(["T1", "T2", "T3", "T4"].map((t) => o.worker(t).name), ["Login fix", "Fix bee 1", "Fix bee 2", "Research bee 1"]);
    const rp = o.calls.find(isReview).prompt;
    assert.match(rp, /### Fix bee 1 · claude · ok(?: · exit \d+)?\nWorker id: w_\S+\n(?:Routing: [^\n]*\n)?Task: T2/); assert.match(rp, /### Login fix · claude · ok(?: · exit \d+)?\nWorker id: w_\S+\n(?:Routing: [^\n]*\n)?Task: T1/);
    assert.match(rp, /"workerId": "<the Worker id line of that bee above>"/, "REVIEW_SCORES still refer to bees by id");
    assert.doesNotMatch(rp, /### w_/, "review headings never use the raw worker id");
    const md = threadToMarkdown(o.store.getThread(tid), o.store.getMessages(tid));
    assert.match(md, /### Worker · Login fix/); assert.doesNotMatch(md, /w_[a-z0-9]+_\d+_/);
    assert.equal(nextBeeName(o.store.state.workers, tid, "fix"), "Fix bee 3");
  });

  test("old records get a readable name on load; the client never shows a raw id as a name", () => {
    const dir = tmp("legacy");
    fs.mkdirSync(path.join(dir, "state"), { recursive: true });
    fs.writeFileSync(path.join(dir, "state", "state.json"), JSON.stringify({ workers: [
      { id: "w_mxkojsg3_0_zxrg", role: "worker", taskType: "fix", status: "done" },
      { id: "w_mxkojsg3_2_abcd", role: "worker", status: "failed" },
      { id: "direct_mxk_ab12", role: "direct", modelLabel: "Opus 5.5", status: "done" },
      { id: "queen_mxk_ab12", role: "queen", status: "done" },
    ] }));
    const store = new StateStore({ dataDir: path.join(dir, "state"), swarmStatePath: path.join(dir, "board.json") });
    assert.deepEqual(store.state.workers.map((w) => w.name ?? null), ["Fix bee 1", "Worker bee 3", null, null]);
    assert.equal(legacyBeeName({ id: "direct_x", role: "direct", modelLabel: "Opus 5.5" }), "Opus 5.5");
    for (const w of [{ id: "w_mxkojsg3_0_zxrg", role: "worker" }, { id: "w_abc", name: "w_abc" }, { id: "x_custom_id_1234" }]) {
      assert.doesNotMatch(beeDisplayName(w), /w_|_/); assert.doesNotMatch(steerName(w), /w_|_/);
    }
    assert.equal(beeName({ id: "w_mxkojsg3_1_zz", taskType: "test" }), "Test bee 2");
    assert.equal(beeDisplayName({ id: "w_1", name: "Docs bee" }), "Docs bee");
    const html = beesHtml([{ id: "w_mxkojsg3_0_zxrg", role: "worker", status: "working", taskType: "fix", startedAt: 1 }], { now: 2 });
    assert.match(html, /<span class="bz-name">Fix bee 1<\/span>/);
    assert.match(html, /data-id="w_mxkojsg3_0_zxrg"/, "the id stays in data attributes");
    const app = read("web", "app.js"); const graph = read("web", "board_graph.js");
    assert.doesNotMatch(graph, /w\.name \|\| w\.id|n\.w\.name \|\| n\.w\.id/);
    assert.match(graph, /beeDisplayName\(w\)/);
    assert.doesNotMatch(app, /\(w\?\.role === "direct" \? \(w\?\.model \|\| "Direct model"\) : w\?\.id\)/);
    assert.match(app, /: beeDisplayName\(w\)\);/);
  });
});

describe("v1.2.15 effort default", { timeout: 60_000 }, () => {
  test("Queen rules: lowest effort that does the job, medium by default, high / xhigh only with a reason", () => {
    const ctx = buildQueenContext({ protocol: "normal", routerState: { providers: {}, order: [] } });
    assert.match(ctx, /choose the lowest effort that does the job\. medium is the default/);
    assert.match(ctx, /use high or xhigh only for genuinely hard work and say why/);
  });

  test("plan items without effort run at medium; explicit effort kept; no-effort models / runners get no effort", async () => {
    const o = makeOrch({ protocol: "full_tilt", respond: (c) => (c.providerId !== "fable" ? ok("done") : isReview(c) ? ok(plan("reviewed")) : ok(plan("go", [
      { task: "T1", taskType: "fix", provider: "claude" }, { task: "T2", taskType: "fix", provider: "claude", effort: "high" }, { task: "T3", taskType: "read_heavy", provider: "qwen" },
    ]))) });
    const tid = o.thread(); await o.send(tid, "go");
    const eff = (t) => beeCalls(o, t)[0].effort;
    assert.deepEqual([eff("T1"), eff("T2"), eff("T3")], ["medium", "high", "none"], "Qwen Code has no effort control: no effort flag");
    assert.deepEqual(["T1", "T2", "T3"].map((t) => o.worker(t).effort), ["medium", "high", null]);
    const haikuProviders = PROVIDERS(); haikuProviders.claude.model = "claude-haiku-4-5";
    const h = makeOrch({ providers: haikuProviders, respond: (c) => (c.providerId !== "fable" ? ok("done") : isReview(c) ? ok(plan("r")) : ok(plan("go", [{ task: "H1", taskType: "fix", provider: "claude" }]))) });
    const t2 = h.thread(); await h.send(t2, "go");
    assert.equal(beeCalls(h, "H1")[0].effort, "none", "Haiku 4.5: no --effort flag at all");
    assert.equal(h.worker("H1").effort, null);
  });
});

// ------------------------------------------------------------------------------------------------ static UI wiring
describe("v1.2.15 static: composer, lightbox, Start / Pause, split panes", () => {
  const app = read("web", "app.js"); const html = read("web", "index.html"); const css = read("web", "styles.css");
  test("Alt+Enter in the main composer and the split-pane composer sends { now: true }; plain Enter still queues", () => {
    assert.match(app, /if \(e\.key === "Enter" && !e\.shiftKey && !e\.isComposing\) \{ e\.preventDefault\(\); send\(\{ now: e\.altKey && !e\.ctrlKey \}\); \}/);
    assert.match(app, /\.\.\.\(now \? \{ now: true \} : \{\}\), attachments:/);
    assert.match(app, /sendNow = e\.altKey && !e\.ctrlKey; form\.requestSubmit\(\);/, "split pane: AltGr (Ctrl+Alt) never sends now");
    assert.match(app, /\{ text, \.\.\.\(now \? \{ now: true \} : \{\}\) \}/);
    assert.match(html, /id="btnSend" aria-label="Send" data-tip="Send \(Enter\) · Alt\+Enter sends right away while busy"/);
    assert.match(read("server", "index.mjs"), /body\.now === true \? await orchestrator\.submitNow\(tid, payload\) : orchestrator\.submitMessage\(tid, payload\)/);
  });
  test("Stop button next to Send while the thread is busy -> POST /api/threads/:id/stop; worker Stop shows errors", () => {
    assert.match(html, /<button class="ico sm composer-stop" id="btnStop" type="button" aria-label="Stop this chat"[^>]*hidden>/);
    assert.ok(html.indexOf('id="btnStop"') < html.indexOf('id="btnSend"'), "Stop sits right before Send");
    assert.match(app, /await api\(`\/api\/threads\/\$\{encodeURIComponent\(tid\)\}\/stop`, \{\}\)/);
    assert.match(app, /S\.busy\.has\(tid\) \|\| S\.thinking\.has\(tid\)/);
    assert.doesNotMatch(app, /catch \{ \/\* already finished \*\/ \} await refreshState\(\);/, "stop errors are no longer swallowed");
    assert.match(app, /toast\(e\.message \|\| "Stop failed", \{ error: true \}\);/);
    assert.match(css, /#btnStop\.composer-stop \{ color: #f87171; \}/);
  });
  test("lightbox: chat images, attachment tiles and composer thumbnails open #lightbox; side panel stays in the menu", () => {
    assert.match(html, /<div class="lightbox" id="lightbox" role="dialog" aria-modal="true" aria-label="[^"]+" tabindex="-1" hidden>/);
    // one helper for every surface: chat images, image attachment tiles / chips (before the generic link handler)
    assert.match(app, /const tile = el\?\.closest\?\.\("\.att-tile-link\[data-href\], \.att-chip\.lnk-image\[data-href\]"\);\n  if \(tile\) \{ openLightbox\(tile\.dataset\.href, tile\); return true; \}/);
    assert.match(app, /const img = el\?\.closest\?\.\("img\.att-img, img\.att-tile"\);/);
    assert.match(app, /if \(openImageFrom\(e\.target\)\) \{ e\.preventDefault\(\); return; \}\n  const link = e\.target\.closest\("\[data-link-kind\]"\);/, "main chat: images before links");
    assert.match(app, /if \(openImageFrom\(e\.target\)\) \{ e\.preventDefault\(\); return; \} \/\/ v1\.2\.15: images \/ image tiles/, "split-out chat panes");
    assert.match(app, /e\.target\.closest\?\.\("\.cp-list"\) && openImageFrom\(e\.target\)/, "split-out panes: keyboard");
    assert.match(app, /if \(e\.target\.closest\("\.sp-thread"\) && openImageFrom\(e\.target\)\)/, "side-pane transcript");
    assert.match(app, /if \(\(box\.id === "chatList" \|\| e\.target\.closest\?\.\("\.sp-thread"\)\) && openImageFrom\(e\.target\)\)/, "keyboard: Enter / Space");
    assert.doesNotMatch(app, /img\) sidePreview\.showImage\(/, "a click never sends an image to the side panel");
    assert.match(app, /if \(a\?\.dataUrl\) openLightbox\(a\.dataUrl, v\);/);
    assert.match(app, /if \(!\$\("#lightbox"\)\.hidden\) closeLightbox\(\);/);
    assert.match(read("web", "menu_items.js"), /label: "Open in Side Panel"/);
    assert.match(css, /\.lightbox img \{ max-width: 96vw; max-height: 94vh;[^}]*object-fit: contain;/);
  });
  test("Start / Pause: Start when paused or idle; Start while idle never sets Wind Down", () => {
    assert.match(app, /return \{ paused, running, start: paused \|\| !running \};/);
    // v2.3 (WRK-12): Start while paused resumes Normal; with an open planned.md wave (and nothing running) it resumes the whole-plan run
    assert.match(app, /if \(paused\) return wave && !running \? startPlanRun\(\{ resumeProtocol: true \}\) : setProtocol\("normal"\);/);
    assert.match(app, /if \(running\) return setProtocol\("wind_down"\);/);
    assert.doesNotMatch(app, /setProtocol\(\["wind_down", "end_now"\]\.includes\(S\.st\?\.protocol\) \? "normal" : "wind_down"\)/);
  });
  test("split-out chat panes render the live indicator (no static text) and tickTyping updates every indicator", () => {
    assert.doesNotMatch(app, /'<div class="typing">Queen Bee is thinking…<\/div>'/);
    assert.match(app, /\+ typingHtml\(tid\); \/\/ v1\.2\.15/);
    assert.match(app, /for \(const el of document\.querySelectorAll\("\[data-typing\]"\)\)/);
    assert.match(app, /el\.closest\("\[data-chat-thread\]"\)\?\.dataset\.chatThread \|\| S\.threadId/);
  });
});

// ------------------------------------------------------------------------------------------------ real headless Chrome
describe("v1.2.15 real headless Chrome: Start / Pause, Stop button, lightbox, split-pane indicator", { skip: findBrowser() ? false : "no Chrome / Edge found" }, () => {
  let demo; let page; let ids;
  before(async () => {
    demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app", "billing-service"] }, serverOptions: { requireAuth: true } });
    ids = seedScrubberChats(demo.app.store, demo.projectId);
    // v1.2.30: a message sent into an imported chat forks it into a new native thread and the view follows the fork,
    // so these Start / Stop checks run on a native copy of the seeded (imported) chat
    ids.many = demo.app.store.forkImportedToNative(ids.many).id;
    for (const w of demo.app.store.state.workers) if (["working", "queued", "starting"].includes(w.status)) demo.app.store.upsertWorker({ id: w.id, status: "done", endedAt: Date.now() });
    // v2.8.4 (SET-07): the viewer closes with a message when a picture is missing, so these are real files
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
    const diagram = path.join(demo.projectDir, "diagram.png");
    fs.mkdirSync(path.join(demo.dataDir, "attachments"), { recursive: true });
    for (const f of [diagram, ...["shot_0123456789.png", "pane_0123456789.png"].map((n) => path.join(demo.dataDir, "attachments", n))]) fs.writeFileSync(f, png);
    demo.app.store.addMessage(ids.many, { role: "user", text: "look at this", meta: { attachments: [{ name: "shot.png", url: "/api/attachments/shot_0123456789.png" }] } });
    demo.app.store.addMessage(ids.many, { role: "user", text: "and this file", meta: { attachments: [{ name: "diagram.png", path: diagram, kind: "image" }] } });
    demo.app.store.addMessage(ids.single, { role: "user", text: "pane image", meta: { attachments: [{ name: "pane.png", url: "/api/attachments/pane_0123456789.png" }] } });
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1300, height: 800 });
    await page.openThread(ids.many); await sleep(400);
  });
  after(async () => { const removed = await page?.close(); assert.notEqual(removed, false, "temp Chrome profile removed"); try { await demo?.close(); } catch { /* closed */ } await rmDirRetry(demo?.dataDir); });
  const label = () => page.evaluate(`document.querySelector("#btnStartPause .lbl").textContent`);

  test("Start / Pause reads Start when idle, Pause only while work runs; Start while idle keeps the protocol", async () => {
    assert.equal(demo.app.store.getProtocol(), "normal");
    assert.equal(await label(), "Start", "idle + Normal: Start (it used to say Pause)");
    await page.evaluate(`document.getElementById("btnStartPause").click(); true`);
    await sleep(400);
    assert.equal(demo.app.store.getProtocol(), "normal", "a click while idle never sets Wind Down");
    demo.app.broadcast("queen_busy", { threadId: ids.many, busy: true });
    await page.waitFor(`document.querySelector("#btnStartPause .lbl").textContent === "Pause"`, 3000);
    demo.app.broadcast("queen_busy", { threadId: ids.many, busy: false });
    await page.waitFor(`document.querySelector("#btnStartPause .lbl").textContent === "Start"`, 3000);
    demo.app.store.setProtocol("wind_down");
    await page.waitFor(`document.querySelector("#btnStartPause .lbl").textContent === "Start"`, 3000);
    await page.evaluate(`document.getElementById("btnStartPause").click(); true`);
    await waitFor(() => demo.app.store.getProtocol() === "normal", { what: "Start while paused resumes" });
    // v2.4.5: the demo planned.md has an open wave, so Start while paused ALSO resumes the whole-plan run (WRK-12) and
    // the thread is genuinely busy; an explicit chat Stop clears that run, so the next test starts from an idle thread.
    const activeRun = () => Object.values(demo.app.store.state.planRuns || {}).some((r) => r?.threadId === ids.many && r.active);
    await waitFor(activeRun, { what: "Start while paused resumes the open planned.md wave" });
    await page.waitFor(`!document.getElementById("btnStop").hidden`, 3000);
    await page.evaluate(`document.getElementById("btnStop").click(); true`);
    await waitFor(() => !activeRun(), { what: "chat Stop clears the plan run" });
    await page.waitFor(`document.getElementById("btnStop").hidden`, 5000);
  });

  test("the chat-box Stop button shows while the open thread is busy and stops it", async () => {
    assert.equal(await page.evaluate(`document.getElementById("btnStop").hidden`), true);
    demo.app.broadcast("orchestrator", { threadId: ids.many, phase: "queen" });
    await page.waitFor(`!document.getElementById("btnStop").hidden`, 3000);
    const before = demo.app.store.getMessages(ids.many).length;
    await page.evaluate(`document.getElementById("btnStop").click(); true`);
    await page.waitFor(`document.getElementById("btnStop").hidden && !document.querySelector("#chatList [data-typing]")`, 4000);
    assert.equal(demo.app.store.getMessages(ids.many).length, before, "nothing was running server-side: no extra line");
  });

  test("clicking a chat image opens the full-window lightbox; Escape closes it and focus returns; Enter opens it from the keyboard", async () => {
    await page.waitFor(`!!document.querySelector("#chatList img.att-img")`, 4000);
    await page.evaluate(`document.querySelector("#chatList img.att-img").scrollIntoView(); document.querySelector("#chatList img.att-img").click(); true`);
    await page.waitFor(`!document.getElementById("lightbox").hidden`, 3000);
    const st = await page.evaluate(`(() => { const lb = document.getElementById("lightbox"); const r = lb.getBoundingClientRect(); return { src: document.getElementById("lightboxImg").getAttribute("src"), focus: document.activeElement === lb, w: r.width, h: r.height, side: document.getElementById("sidePreview").classList.contains("open") }; })()`);
    assert.match(st.src, /\/api\/attachments\/shot_0123456789\.png/);
    assert.equal(st.focus, true); assert.ok(st.w >= 1200 && st.h >= 700, "covers the window");
    await page.evaluate(`document.getElementById("lightbox").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); true`);
    await page.waitFor(`document.getElementById("lightbox").hidden && document.activeElement === document.querySelector("#chatList img.att-img")`, 3000);
    await page.evaluate(`document.querySelector("#chatList img.att-img").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); true`);
    await page.waitFor(`!document.getElementById("lightbox").hidden`, 3000);
    await page.evaluate(`document.getElementById("lightbox").click(); true`);
    await page.waitFor(`document.getElementById("lightbox").hidden`, 3000);
  });

  test("a split-out chat pane shows the live typing indicator with a ticking timer", async () => {
    const opened = await page.evaluate(`window.__hmd.dock.move("chat:${ids.single}", "chat", "right")`);
    assert.notEqual(opened, false);
    await page.waitFor(`!!document.querySelector('.chatpane[data-chat-thread="${ids.single}"]')`, 4000);
    demo.app.broadcast("orchestrator", { threadId: ids.single, phase: "queen" });
    await page.waitFor(`!!document.querySelector('.chatpane[data-chat-thread="${ids.single}"] [data-typing] .typing-dots')`, 4000);
    await page.waitFor(`/^[1-9]\\d*s$/.test(document.querySelector('.chatpane[data-chat-thread="${ids.single}"] [data-typing-time]').textContent)`, 4000);
    const t = await page.evaluate(`(() => { const el = document.querySelector('.chatpane[data-chat-thread="${ids.single}"] [data-typing]'); return { label: el.querySelector(".typing-label").textContent, time: el.querySelector("[data-typing-time]").textContent }; })()`);
    assert.equal(t.label, "Queen Bee is thinking"); assert.match(t.time, /^[1-9]\d*s$/, "the pane's timer ticks");
    demo.app.broadcast("orchestrator", { threadId: ids.single, phase: "done", ok: true });
  });

  test("image attachment tiles (main chat) and images in a split-out pane open the lightbox, not the side panel", async () => {
    const tileSel = `#chatList .att-tile-link[data-href], #chatList .att-chip.lnk-image[data-href]`;
    await page.waitFor(`!!document.querySelector(${JSON.stringify(tileSel)})`, 4000);
    await page.evaluate(`document.querySelector(${JSON.stringify(tileSel)}).scrollIntoView(); document.querySelector(${JSON.stringify(tileSel)}).click(); true`);
    await page.waitFor(`!document.getElementById("lightbox").hidden`, 3000);
    let st = await page.evaluate(`({ src: document.getElementById("lightboxImg").getAttribute("src"), side: document.getElementById("sidePreview").classList.contains("open") })`);
    assert.match(st.src, /\/api\/file\/preview\?.*diagram\.png/); assert.equal(st.side, false, "the side panel stays closed");
    await page.evaluate(`document.getElementById("lightbox").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); true`);
    await page.waitFor(`document.getElementById("lightbox").hidden && document.activeElement === document.querySelector(${JSON.stringify(tileSel)})`, 3000);
    await page.evaluate(`document.querySelector(${JSON.stringify(tileSel)}).dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); true`);
    await page.waitFor(`!document.getElementById("lightbox").hidden`, 3000);
    await page.evaluate(`document.getElementById("lightbox").click(); true`);
    const paneImg = `.chatpane[data-chat-thread="${ids.single}"] img.att-img`;
    await page.waitFor(`!!document.querySelector('${paneImg}')`, 4000);
    await page.evaluate(`document.querySelector('${paneImg}').click(); true`);
    await page.waitFor(`!document.getElementById("lightbox").hidden`, 3000);
    st = await page.evaluate(`({ src: document.getElementById("lightboxImg").getAttribute("src"), side: document.getElementById("sidePreview").classList.contains("open") })`);
    assert.match(st.src, /\/api\/attachments\/pane_0123456789\.png/); assert.equal(st.side, false);
    await page.evaluate(`document.getElementById("lightbox").click(); true`);
    await page.waitFor(`document.getElementById("lightbox").hidden`, 3000);
  });

  test("no page errors", () => { assert.deepEqual(page.errors, []); });
});
