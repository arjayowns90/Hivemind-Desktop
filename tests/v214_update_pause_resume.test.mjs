// v2.1.4 top-bar Update: pause-and-auto-resume when bees are still working.
// Fast, in-process: real StateStore + Orchestrator, fake runs and a fake installer (nothing is downloaded or started).
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StateStore } from "../server/state_store.mjs";
import { Orchestrator, buildUpdateResumePrompt } from "../server/orchestrator.mjs";
import { buildRouterState } from "../server/router.mjs";
import { createUpdateGate } from "../server/update_gate.mjs";
import { updateCardView, UPDATE_PENDING_TITLE, isUpdating } from "../web/update_ui.js";
import { startServer } from "../server/index.mjs";

const ROOT = fs.mkdtempSync(path.join(process.env.HMD_PROOF_TMP || os.tmpdir(), "hmd-v214-"));
after(() => { try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* best effort */ } });
let n = 0;
const tmp = () => { const d = path.join(ROOT, `d${n++}`); fs.mkdirSync(d, { recursive: true }); return d; };

const PROVIDERS = {
  fable: { id: "fable", label: "Queen", tier: "flagship", runner: "claude", binPath: "fake", capabilities: ["queen", "plan", "review"], queenOnly: true, readOnly: true, quotaGroup: "claude", defaultPrio: "burn", available: true, model: "claude-fable-5-2" },
  codex: { id: "codex", label: "Codex", tier: "flagship", runner: "codex", binPath: "fake", capabilities: ["code", "fix"], quotaGroup: "codex", defaultPrio: "burn", available: true },
};
const QUEEN_OK = "REPLY_TO_USER:\nok\n\nDISPATCH_PLAN:\n```json\n[]\n```";

/** Wait on a real condition (never a guessed sleep): yields to the event loop until fn() is true. */
async function until(fn, label = "condition", max = 2000) {
  for (let i = 0; i < max; i++) { if (fn()) return; await new Promise((r) => setImmediate(r)); }
  throw new Error(`timed out waiting for ${label}`);
}

function fakeInstaller({ installThrows = null } = {}) {
  const inst = {
    installs: 0, cancels: 0, stage: "idle",
    preflight: () => ({ latest: "9.9.9", updateAvailable: true }),
    busy: () => ["downloading", "verifying", "installing"].includes(inst.stage),
    progress: () => ({ stage: inst.stage, version: "9.9.9" }),
    install() { if (installThrows) throw installThrows; inst.installs++; inst.stage = "downloading"; return { stage: "downloading", version: "9.9.9" }; },
    cancel() { inst.cancels++; return { stage: inst.stage }; },
  };
  return inst;
}

/**
 * One "app session": store + orchestrator + gate. Every run is a controllable fake: Queen runs answer at once with an
 * empty plan, bee runs stay working until finish(id) / stopRun.
 */
function session({ dataDir = tmp(), storage = "json", installer = fakeInstaller(), protocol = "normal" } = {}) {
  const calls = []; const live = new Map(); let seq = 0; let gate = null;
  const store = new StateStore({ dataDir, swarmStatePath: path.join(dataDir, "shared.json"), storage, onChange: (type) => { if (type === "worker") gate?.check(); } });
  if (store.getProtocol() !== protocol) store.setProtocol(protocol);
  const getRouterState = async () => buildRouterState({ providers: PROVIDERS, order: ["codex", "fable"], protocol: store.getProtocol(), safety: { ...store.getSafety(), apiKeyModeActive: false } });
  const startRun = (o) => {
    const runId = `r${++seq}`;
    calls.push({ runId, provider: o.provider.id, prompt: String(o.prompt || ""), readOnly: o.readOnly });
    if (o.provider.id === "fable") return { runId, pid: null, promise: Promise.resolve({ ok: true, text: QUEEN_OK, steps: [], providerId: "fable" }) };
    let resolve; const promise = new Promise((r) => { resolve = r; });
    live.set(runId, resolve);
    return { runId, pid: null, promise };
  };
  const stopRun = async (runId) => { const r = live.get(runId); if (!r) return { ok: false, error: "not running" }; live.delete(runId); r({ ok: false, stopped: true, text: "", steps: [] }); return { ok: true }; };
  const orch = new Orchestrator({ store, getRouterState, runners: { startRun, stopRun }, launchStaggerMs: 0 });
  const events = [];
  gate = createUpdateGate({ orchestrator: orch, store, installer, emit: (v) => events.push(v) });
  const finishAll = () => { for (const [id, r] of [...live]) { live.delete(id); r({ ok: true, text: "done", steps: [] }); } };
  return { store, orch, gate, installer, calls, live, events, finishAll, dataDir };
}

/** Start a turn with one working bee on thread `th` (the turn text is what a restart must resume). */
async function startBee(s, th, task = "Fix the login bug in auth.js") {
  const turn = s.orch.beginTurn(th.id, { text: "please fix login", options: {} });
  const job = s.orch.runWorkers({ threadId: th.id, items: [{ task, taskType: "code", provider: "codex", readOnly: false }], project: null, manual: true, turn })
    .finally(() => s.orch.endTurn(turn));
  await until(() => s.orch.workingCount() === 1, "bee working");
  return { turn, job };
}

describe("v2.1.4 Update pause-and-auto-resume", () => {
  test("(1) Update with 0 working bees installs immediately (no waiting prompt) and still saves work typed during download", () => {
    const s = session();
    const th = s.store.addThread({ title: "t" });
    assert.equal(s.orch.workingCount(), 0);
    const r = s.gate.request();
    assert.equal(r.stage, "downloading");
    assert.equal(s.installer.installs, 1);
    assert.equal(s.gate.view().phase, "installing", "installing immediately (never waiting)");
    assert.equal(s.store.peekUpdateResume(), null, "nothing saved while nothing is queued");
    // A message typed while downloading is held and synced to disk instead of being killed on restart
    const sub = s.orch.submitMessage(th.id, { text: "typed during download" });
    assert.equal(sub.queued, true);
    assert.deepEqual(s.store.peekUpdateResume()?.threads.find((x) => x.threadId === th.id)?.queued.map((q) => q.text), ["typed during download"]);
  });

  for (const storage of ["json", "sqlite"]) {
    test(`(2) Update with working bees pauses new work, then installs once they reach 0 (${storage})`, async () => {
      const s = session({ storage });
      const th = s.store.addThread({ title: "t" });
      const protoBefore = s.store.getProtocol();
      const { job } = await startBee(s, th);

      const r = s.gate.request();
      assert.equal(r.stage, "pending");
      assert.equal(r.pending.active, 1);
      assert.equal(s.installer.installs, 0, "waits for the working bee");
      assert.ok(s.orch.updateHold, "update hold is on");
      assert.equal(s.store.getProtocol(), protoBefore, "the saved protocol is never overwritten");
      assert.equal(s.events.at(-1)?.phase, "waiting");

      // a new chat message is queued, not dispatched
      const before = s.calls.length;
      const sub = s.orch.submitMessage(th.id, { text: "also update the docs" });
      assert.equal(sub.queued, true);
      assert.equal(s.orch.queuePausedBy(th.id), "update");
      // a new bee launch is held (never started) and remembered
      const held = await s.orch.runWorkers({ threadId: th.id, items: [{ task: "Write the release notes", taskType: "code", provider: "codex" }], project: null, manual: true });
      assert.equal(held[0].updateHeld, true);
      // a scheduled / timer turn is held too
      const sched = await s.orch.handleMessage(th.id, "nightly lint", { scheduled: true });
      assert.equal(sched.held, "update");
      assert.equal(s.calls.length, before, "no run of any kind started while waiting");

      s.finishAll(); // the working bee finishes its step
      await job;
      await until(() => s.installer.installs === 1, "auto install");
      assert.equal(s.gate.view().phase, "installing");

      const saved = s.store.peekUpdateResume();
      assert.ok(saved, "auto-resume payload saved");
      assert.equal(saved.protocol, protoBefore);
      const t = saved.threads.find((x) => x.threadId === th.id);
      assert.ok(t.turns.some((x) => x.text === "nightly lint"), "held scheduled turn saved");
      assert.ok(t.bees.some((b) => b.task === "Write the release notes" && b.state === "not_started"), "held bee saved");
      assert.deepEqual(t.queued.map((q) => q.text), ["also update the docs"], "queued message saved");

      // on disk (the same storage path a restart reads)
      s.store.close?.();
      const reopened = new StateStore({ dataDir: s.dataDir, swarmStatePath: path.join(s.dataDir, "shared.json"), storage });
      assert.deepEqual(reopened.peekUpdateResume()?.threads.find((x) => x.threadId === th.id)?.queued.map((q) => q.text), ["also update the docs"]);
      reopened.close?.();
    });
  }

  test("(3) Restart now stops working bees, saves their tasks + queued work + protocol, installs at once", async () => {
    const s = session({ protocol: "full_tilt" });
    const th = s.store.addThread({ title: "t" });
    const { job } = await startBee(s, th, "Refactor the parser");
    s.gate.request();
    s.orch.submitMessage(th.id, { text: "then run the tests" });

    await s.gate.restartNow();
    await job;
    assert.equal(s.installer.installs, 1, "install starts right away");
    assert.equal(s.live.size, 0, "the working bee was stopped");
    assert.equal(s.orch.workingCount(), 0);

    const saved = s.store.peekUpdateResume();
    assert.equal(saved.reason, "restart_now");
    assert.equal(saved.protocol, "full_tilt");
    const t = saved.threads.find((x) => x.threadId === th.id);
    const bee = t.bees.find((b) => b.task === "Refactor the parser");
    assert.equal(bee.state, "interrupted");
    assert.equal(bee.providerId, "codex");
    assert.equal(bee.readOnly, false);
    assert.ok(t.turns.some((x) => x.text === "please fix login"), "interrupted turn (thread context) saved");
    assert.deepEqual(t.queued.map((q) => q.text), ["then run the tests"]);
    await assert.rejects(() => session().gate.restartNow(), /no update is waiting/);
  });

  test("(4) startup auto-resume respects current protocol (never overwrites a newer END NOW), re-dispatches once and clears payload", async () => {
    const dataDir = tmp();
    const first = session({ dataDir, protocol: "full_tilt" });
    const th = first.store.addThread({ title: "t" });
    first.store.setUpdateResume({
      at: Date.now(), reason: "restart_now", protocol: "full_tilt", version: "9.9.9",
      threads: [{ threadId: th.id, turns: [{ text: "please fix login", options: {} }], bees: [{ task: "Refactor the parser", name: "Code bee 1", taskType: "code", providerId: "codex", readOnly: false, state: "interrupted" }], queued: [{ text: "then run the tests", prompt: "then run the tests", meta: {}, options: {} }] }],
    });
    first.store.close?.();

    const s = session({ dataDir, protocol: "full_tilt" });
    const r = s.gate.resumeOnBoot();
    assert.deepEqual(r.resumed, [th.id]);
    assert.equal(s.store.getProtocol(), "full_tilt");
    assert.equal(s.store.peekUpdateResume(), null, "cleared at once (one-shot)");
    assert.equal(s.gate.resumeOnBoot(), null, "never replays twice");

    const note = s.store.getMessages(th.id).find((m) => m.role === "system" && m.meta?.updateAutoResume);
    assert.match(note.text, /restarted for an update — automatically resuming 1 bee and 1 queued message/);
    await until(() => s.calls.filter((c) => c.provider === "fable").length >= 2, "resume turn + queued message");
    const resumeRun = s.calls.find((c) => c.provider === "fable");
    assert.match(resumeRun.prompt, /Bees to re-dispatch/);
    assert.match(resumeRun.prompt, /Refactor the parser/);
    assert.match(resumeRun.prompt, /please fix login/);
    assert.ok(s.store.getMessages(th.id).some((m) => m.role === "user" && m.text === "then run the tests"), "queued message sent after the resume turn");

    s.store.close?.();
    const third = session({ dataDir });
    assert.equal(third.gate.resumeOnBoot(), null, "cleared on disk too: a later restart resumes nothing");
  });

  test("(4b) a newer END NOW is NEVER overwritten by an older full_tilt payload; resumed work waits held", () => {
    const dataDir = tmp();
    const first = session({ dataDir, protocol: "full_tilt" });
    const th = first.store.addThread({ title: "t" });
    first.store.setUpdateResume({ at: Date.now(), protocol: "full_tilt", threads: [{ threadId: th.id, turns: [{ text: "fix it" }], bees: [], queued: [] }] });
    first.store.setProtocol("end_now"); // user hit END NOW while the update was downloading
    first.store.close?.();
    const s = session({ dataDir, protocol: "end_now" });
    s.gate.resumeOnBoot();
    assert.equal(s.store.getProtocol(), "end_now", "newer END NOW preserved");
    assert.equal(s.calls.length, 0, "nothing started under END NOW");
    assert.equal(s.orch.listQueue(th.id).length, 1);
    assert.equal(s.orch.queuePausedBy(th.id), "stopped");
    assert.deepEqual(s.orch.releaseProtocolHolds(), [th.id], "a Start releases it like any END NOW hold");
  });

  test("(4c) an expired payload is dropped, never replayed", () => {
    const s = session();
    const th = s.store.addThread({ title: "t" });
    s.store.setUpdateResume({ at: Date.now() - 4 * 24 * 3600_000, protocol: "normal", threads: [{ threadId: th.id, turns: [{ text: "old" }] }] });
    assert.equal(s.gate.resumeOnBoot(), null);
    assert.equal(s.store.peekUpdateResume(), null);
  });

  test("(5a) Cancel clears the pending update and resumes held work cleanly", async () => {
    const s = session();
    const th = s.store.addThread({ title: "t" });
    const { job } = await startBee(s, th);
    s.gate.request();
    s.orch.submitMessage(th.id, { text: "queued while waiting" });
    s.gate.cancel();
    assert.equal(s.orch.updateHold, null, "dispatching restored");
    assert.equal(s.gate.view().pending, false);
    assert.equal(s.events.at(-1).pending, false);
    assert.equal(s.store.peekUpdateResume(), null);
    assert.equal(s.installer.installs, 0);
    assert.equal(s.live.size, 1, "the working bee was never touched");
    await until(() => s.calls.some((c) => c.provider === "fable"), "queued message dispatched after cancel");
    s.finishAll(); await job;
    assert.equal(s.installer.installs, 0, "a later 0-working moment never installs after Cancel");
    assert.throws(() => s.gate.cancel(), /no update is waiting/);
  });

  test("(5b) a failed install releases the hold, clears the payload and resumes the paused work", async () => {
    const s = session();
    const th = s.store.addThread({ title: "t" });
    const { job } = await startBee(s, th);
    s.gate.request();
    s.orch.submitMessage(th.id, { text: "queued while waiting" });
    s.finishAll(); await job;
    await until(() => s.installer.installs === 1, "auto install");
    assert.ok(s.store.peekUpdateResume());

    s.gate.onProgress({ stage: "error", error: "download failed (HTTP 500)" });
    assert.equal(s.orch.updateHold, null);
    assert.equal(s.gate.view().pending, false);
    assert.equal(s.store.peekUpdateResume(), null, "never replayed on a later restart");
    assert.ok(s.store.getMessages(th.id).some((m) => m.role === "system" && /did not finish \(download failed/.test(m.text)));
    await until(() => s.calls.some((c) => c.provider === "fable"), "work resumed in this session");
  });

  test("(5c) an install that throws at trigger time never leaves Hivemind paused", async () => {
    const s = session({ installer: fakeInstaller({ installThrows: Object.assign(new Error("no installer"), { status: 409 }) }) });
    const th = s.store.addThread({ title: "t" });
    const { job } = await startBee(s, th);
    s.gate.request();
    await assert.rejects(() => s.gate.restartNow(), /no installer/);
    await job;
    assert.equal(s.orch.updateHold, null);
    assert.equal(s.store.peekUpdateResume(), null);
  });

  test("server wiring: routes go through the gate, and boot resumes a saved payload once", async () => {
    const dataDir = tmp();
    const pre = new StateStore({ dataDir, swarmStatePath: path.join(dataDir, "shared-swarm.json"), storage: "sqlite" });
    const th = pre.addThread({ title: "t" });
    // END NOW active: the resumed work is held, so no CLI run is ever started by this test
    pre.setProtocol("end_now");
    pre.setUpdateResume({ at: Date.now(), reason: "graceful", protocol: "end_now", threads: [{ threadId: th.id, turns: [{ text: "fix login" }], bees: [], queued: [] }] });
    pre.close();
    const noRun = () => { throw new Error("no run expected"); };
    const app = await startServer({
      port: 0, dataDir, swarmStatePath: path.join(dataDir, "shared-swarm.json"), storage: "sqlite", startScheduler: false, liveSyncOptions: false,
      runners: { startRun: noRun, stopRun: async () => ({ ok: true }), killAll: async () => [] },
      discover: async () => ({ at: Date.now(), clis: {}, local: {}, providers: PROVIDERS }),
      agyRunner: async () => ({ ok: false, error: "agy not installed", buckets: {}, providers: {} }),
      telemetryPaths: { claudeRl: path.join(dataDir, "c.json"), fableRl: path.join(dataDir, "f.json"), codexRl: path.join(dataDir, "x.json"), codexSessions: path.join(dataDir, "none") },
      hardwareOptions: { probe: async () => ({ cpuModel: "T", cpuCores: 8, totalRamGb: 64, gpuModel: null, vramTotalGb: null }), freemem: () => 48 * 1024 ** 3, totalmem: () => 64 * 1024 ** 3, gpuLiveProbe: async () => null },
    });
    try {
      await until(() => app.store.getMessages(th.id).some((m) => m.meta?.updateAutoResume), "boot auto-resume note");
      assert.equal(app.store.peekUpdateResume(), null, "one-shot payload cleared on boot");
      assert.equal(app.orchestrator.listQueue(th.id).length, 1, "resume turn held under END NOW");
      const post = (p) => fetch(`${app.url}${p}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      const st = await (await fetch(`${app.url}/api/updates`)).json();
      assert.deepEqual([st.pending?.pending, st.pending?.phase], [false, "idle"]);
      assert.equal((await post("/api/updates/install")).status, 409, "0 working: straight to the installer (nothing known to install here)");
      assert.equal(app.orchestrator.updateHold, null, "never paused for nothing");
      assert.equal((await post("/api/updates/restart-now")).status, 409);
      assert.equal((await post("/api/updates/cancel")).status, 409);
    } finally { await app.close(); }
  });

  test("resume prompt + UI card", () => {
    assert.equal(buildUpdateResumePrompt({ turns: [], bees: [], queued: [{ text: "x" }] }), null, "queue-only threads just drain");
    const v = updateCardView({ stage: "pending", active: 2 });
    assert.equal(v.title, UPDATE_PENDING_TITLE);
    assert.equal(UPDATE_PENDING_TITLE, "Active bees still working — will update once the next step completes");
    assert.equal(v.action, "pending");
    assert.match(v.detail, /2 still working/);
    assert.equal(isUpdating({ stage: "pending" }), true, "the Update button stays disabled while waiting");
    const ui = fs.readFileSync(new URL("../web/update_ui.js", import.meta.url), "utf8");
    assert.match(ui, /data-upd="restart">Restart now</);
    assert.match(ui, /data-upd="cancel">Cancel</);
    const app = fs.readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
    assert.doesNotMatch(app, /title: "Update now\?"/, "the old confirm box is gone");
  });

  test("(6) Council hardening: stopped queue stays held across restart (never auto-sends)", () => {
    const dataDir = tmp();
    const first = session({ dataDir, protocol: "normal" });
    const th = first.store.addThread({ title: "stopped" });
    first.orch.submitMessage(th.id, { text: "do not auto run" });
    // Hold the queue explicitly as if the user clicked Stop
    first.orch.heldQueues.add(th.id);
    const bigText = "X".repeat(55_000) + " DO_NOT_PUBLISH_TAIL";
    first.orch.messageQueues.set(th.id, [first.orch.newQueueItem({ text: bigText, prompt: bigText })]);
    const cap = first.orch.captureUpdateResume({ reason: "graceful", includeLive: false });
    assert.equal(cap.threads[0].held, true);
    first.store.setUpdateResume(cap);
    first.store.close?.();

    const s = session({ dataDir, protocol: "normal" });
    const peek = s.store.peekUpdateResume();
    assert.equal(peek.threads[0].held, true, "held survived persistence");
    assert.ok(peek.threads[0].queued[0].text.endsWith("DO_NOT_PUBLISH_TAIL"), "55k queued message NOT truncated");
    s.gate.resumeOnBoot();
    assert.equal(s.calls.length, 0, "stopped queue MUST NOT auto-dispatch after restart");
    assert.equal(s.orch.isQueueHeld(th.id), true, "queue remains held");
    s.store.close?.();
  });

  test("(7) Council hardening: late messages during download merge & survive restart AND recover()", async () => {
    const dataDir = tmp();
    const s = session({ dataDir, protocol: "full_tilt" });
    const th = s.store.addThread({ title: "late" });
    const { job } = await startBee(s, th, "Step 1");
    s.gate.request();
    await s.gate.restartNow();
    await job;
    // Now phase === "installing": user types a new message and a scheduled turn arrives during download
    s.orch.submitMessage(th.id, { text: "late message while downloading" });
    await s.orch.handleMessage(th.id, "late scheduled check", { scheduled: true, deepResearch: true });
    const saved = s.store.peekUpdateResume();
    const t = saved.threads.find((x) => x.threadId === th.id);
    assert.ok(t.queued.some((q) => q.text === "late message while downloading"), "late queued message persisted");
    assert.ok(t.turns.some((x) => x.text === "late scheduled check" && x.options.deepResearch === true), "late held turn persisted with its own options");
    assert.ok(t.bees.some((b) => b.task === "Step 1" && b.state === "interrupted"), "original interrupted bee preserved");

    // Failed install recovers BOTH original work and late work
    s.gate.onProgress({ stage: "error", error: "network drop" });
    assert.equal(s.orch.updateHold, null);
    assert.equal(s.store.peekUpdateResume(), null);
    await until(() => s.calls.some((c) => c.provider === "fable"), "recovered work dispatched");
    s.store.close?.();
  });

  test("(8) Council hardening: review-stage preamble, stagedRestore drop, pending card guard, halt error abort, dispose()", async () => {
    // (a) Review-stage preamble
    const revPrompt = buildUpdateResumePrompt({ turns: [{ text: "deploy site", stage: "review" }], bees: [] });
    assert.match(revPrompt, /bees finished their work/i);
    assert.match(revPrompt, /Do NOT re-plan or redo completed steps/i);

    // (b) Staged backup restore discards restored updateResume payload
    const sRestore = session();
    const thR = sRestore.store.addThread({ title: "r" });
    sRestore.store.setUpdateResume({ at: Date.now(), protocol: "normal", threads: [{ threadId: thR.id, turns: [{ text: "old work" }] }] });
    assert.equal(sRestore.gate.resumeOnBoot({ stagedRestore: { applied: true } }), null, "restored backup never replays old work");
    assert.equal(sRestore.store.peekUpdateResume(), null, "dropped cleanly");
    sRestore.store.close?.();

    // (c) Pending choice card blocks direct handleMessage dispatch on resume
    const dataDir = tmp();
    const sCard1 = session({ dataDir });
    const thC = sCard1.store.addThread({ title: "card" });
    sCard1.store.addMessage(thC.id, { role: "queen", text: "Choose one", meta: { questions: { id: "cc1", status: "pending", items: [{ question: "Pick?", options: ["A", "B"] }] } } });
    sCard1.store.setUpdateResume({ at: Date.now(), protocol: "normal", threads: [{ threadId: thC.id, turns: [{ text: "next step" }] }] });
    sCard1.store.close?.();
    const sCard2 = session({ dataDir });
    sCard2.gate.resumeOnBoot();
    assert.equal(sCard2.calls.length, 0, "does not bypass pending choice card");
    assert.equal(sCard2.orch.listQueue(thC.id).length, 1, "resume item queued behind pending card");
    sCard2.store.close?.();

    // (d) haltForUpdate() stop failure aborts install with 409
    const sErr = session();
    const thE = sErr.store.addThread({ title: "err" });
    const { job } = await startBee(sErr, thE, "Stubborn task");
    sErr.gate.request();
    const origHalt = sErr.orch.haltForUpdate.bind(sErr.orch);
    sErr.orch.haltForUpdate = async () => ({ stopped: 0, errors: ["process stuck"] });
    await assert.rejects(() => sErr.gate.restartNow(), (e) => e.status === 409 && /could not stop all running bees/.test(e.message));
    assert.equal(sErr.installer.installs, 0, "installer NOT started on stop error");
    sErr.orch.haltForUpdate = origHalt;
    sErr.finishAll(); await job;
    sErr.store.close?.();

    // (e) dispose() prevents cancelled event during close() from running recover()
    const sDisp = session();
    const thD = sDisp.store.addThread({ title: "disp" });
    sDisp.gate.request();
    sDisp.orch.submitMessage(thD.id, { text: "keep on disk" });
    sDisp.gate.dispose();
    sDisp.gate.onProgress({ stage: "cancelled" });
    assert.ok(sDisp.store.peekUpdateResume(), "dispose() kept saved payload intact and skipped recover()");
    sDisp.store.close?.();
  });
});
