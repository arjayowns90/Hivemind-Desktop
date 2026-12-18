// v1.3.29 thread isolation: workers, checkpoints, reviews, question / permission cards and WORKER_ACTIONS from one chat
// thread never leak into another. Regression for: Thread A's Queen "## Board" listed Thread B's live bees.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StateStore } from "../server/state_store.mjs";
import { buildRouterState } from "../server/router.mjs";
import { Orchestrator, buildQueenContext } from "../server/orchestrator.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v1329-iso-"));
const read = (...p) => fs.readFileSync(path.join(import.meta.dirname, "..", ...p), "utf8");
const PROVIDERS = () => ({
  claude: { id: "claude", runner: "claude", tier: "flagship", capabilities: ["queen", "code", "fix"], quotaGroup: "claude", available: true, model: "claude-opus-5-5" },
  codex: { id: "codex", runner: "codex", tier: "flagship", capabilities: ["code", "fix"], quotaGroup: "codex", available: true },
});

/** Two threads (A = this chat, B = another chat), each with live bees + a checkpoint. */
function setup() {
  const d = tmp();
  const store = new StateStore({ dataDir: d, swarmStatePath: path.join(d, "shared.json") });
  const stopped = []; const steered = []; const undone = [];
  const orch = new Orchestrator({
    store,
    runners: { stopRun: async (runId) => { stopped.push(runId); return { ok: true }; }, startRun: () => ({ runId: "r", pid: null, promise: new Promise(() => {}) }) },
    getRouterState: async () => buildRouterState({ providers: PROVIDERS(), order: ["claude", "codex"], protocol: "full_tilt" }),
    undoCheckpoint: async (args) => { undone.push(args); return { ok: true }; },
  });
  orch.steer = async (id, opts) => { steered.push({ id, ...opts }); return { mode: opts.mode }; };
  const A = store.addThread({ title: "Hivemind Desktop" });
  const B = store.addThread({ title: "Other chat" });
  store.upsertWorker({ id: "w_a1", name: "Board filter", providerId: "claude", status: "working", threadId: A.id });
  store.upsertWorker({ id: "w_b1", name: "Hotkey fix toast", providerId: "codex", status: "working", threadId: B.id });
  store.upsertWorker({ id: "w_b2", name: "Arm Shift F3", providerId: "claude", status: "queued", threadId: B.id });
  for (const [id, run] of [["w_a1", "run_a1"], ["w_b1", "run_b1"]]) { orch.activeWorkers.add(id); orch.runIdOf.set(id, run); }
  orch.activeWorkers.add("w_orphan"); // live process with no worker record (thread unknown)
  store.updateThread(A.id, { checkpoints: [{ checkpointId: "cp_A1", at: 1 }] });
  store.updateThread(B.id, { checkpoints: [{ checkpointId: "cp_B1", at: 2 }] });
  return { d, store, orch, A, B, stopped, steered, undone, done: () => fs.rmSync(d, { recursive: true, force: true }) };
}

describe("v1.3.29 (a) Queen Board context is scoped to its own thread", () => {
  test("liveBeesSnapshot / activeWorkerCount for Thread A exclude Thread B and orphan bees", () => {
    const s = setup();
    try {
      const a = s.orch.liveBeesSnapshot({ threadId: s.A.id }).map((b) => b.id);
      assert.deepEqual(a, ["w_a1"]);
      assert.deepEqual(s.orch.liveBeesSnapshot({ threadId: s.B.id }).map((b) => b.id).sort(), ["w_b1", "w_b2"]);
      assert.deepEqual(s.orch.liveBeesSnapshot({ threadId: null }), [], "no thread -> no bees");
      assert.equal(s.orch.activeWorkerCount(s.A.id), 1);
      assert.equal(s.orch.activeWorkerCount(s.B.id), 1);
    } finally { s.done(); }
  });

  test("buildQueenContext drops other-thread bees and shared-board entries (full + resumed frames)", () => {
    const base = { protocol: "normal", routerState: { order: [], providers: {} }, telemetry: { providers: {} }, project: null, messages: [] };
    const liveBees = [
      { id: "w_a1", name: "Board filter", status: "working", providerId: "claude", threadId: "thr_A" },
      { id: "w_b1", name: "Hotkey fix toast", status: "working", providerId: "codex", threadId: "thr_B" },
      { id: "w_b2", name: "Arm Shift F3", status: "queued", providerId: "claude", threadId: "thr_B" },
      { id: "w_x", name: "Untagged", status: "working", threadId: null },
    ];
    const board = { title: "Antigravity swarm", active: [{ id: "ag_1", status: "working", model: "gemini" }] };
    for (const resuming of [false, true]) {
      const ctx = buildQueenContext({ ...base, thread: { id: "thr_A", title: "Hivemind Desktop" }, board, liveBees, activeWorkers: 9, latestCheckpointId: "cp_A1", resuming });
      assert.match(ctx, /w_a1 \(Board filter/);
      assert.doesNotMatch(ctx, /Hotkey fix toast|Arm Shift F3|w_b1|w_b2|Untagged|ag_1|Antigravity swarm/, `resuming=${resuming}`);
      assert.match(ctx, /Latest undo checkpoint: cp_A1/);
      assert.match(ctx, resuming ? /active workers: 1\b/ : /Active workers: 1\b/, "count is this thread's working bees only");
    }
  });

  test("orchestrator Queen ctx + review fallback pass thread-scoped bees/count and never the global shared board", () => {
    const src = read("server", "orchestrator.mjs");
    assert.doesNotMatch(src, /board:\s*this\.store\.sharedBoard/, "shared board must not feed a thread's Queen Board");
    assert.doesNotMatch(src, /liveBees:\s*this\.liveBeesSnapshot\(\)/, "unscoped live bee snapshot in Queen ctx");
    assert.doesNotMatch(src, /buildQueenContext\([^\n]*activeWorkers:\s*this\.activeWorkers\.size/, "global active count in Queen ctx");
    assert.match(src, /latestCp = \[\.\.\.\(this\.store\.getThread\(threadId\)\?\.checkpoints/, "latest checkpoint comes from this thread");
  });
});

describe("v1.3.29 (b) completion routing, questions and permissions stay per-thread", () => {
  test("worker results, question cards and permission cards land only in their own thread", () => {
    const s = setup();
    try {
      const beforeB = s.store.getMessages(s.B.id).length;
      s.orch.postWorkerResult(s.A.id, { workerId: "w_a1", ok: true, text: "done A", providerId: "claude" });
      const q = s.orch.offerQuestions(s.A.id, [{ question: "Pick one?", options: ["Yes", "No"] }]);
      const p = s.orch.offerPermissions(s.A.id, [{ kind: "web_search", label: "Search the web", detail: "for docs" }]);
      assert.ok(q?.id && p.length === 1);
      assert.equal(s.store.getMessages(s.B.id).length, beforeB, "Thread B untouched");
      assert.equal(s.orch.hasPendingQuestions(s.A.id), true);
      assert.equal(s.orch.hasPendingQuestions(s.B.id), false);
      assert.equal(s.orch.hasPendingPermissions(s.A.id), true);
      assert.equal(s.orch.hasPendingPermissions(s.B.id), false);
    } finally { s.done(); }
  });

  test("answering A's cards through Thread B's id is rejected (404) and leaves both threads unchanged", async () => {
    const s = setup();
    try {
      const q = s.orch.offerQuestions(s.A.id, [{ question: "Pick one?", options: ["Yes", "No"] }]);
      const [p] = s.orch.offerPermissions(s.A.id, [{ kind: "web_search", label: "Search the web", detail: "for docs" }]);
      await assert.rejects(s.orch.respondQuestions(s.B.id, q.id, { answers: [{ selected: ["Yes"] }] }), (e) => e.status === 404);
      await assert.rejects(s.orch.respondPermission(s.B.id, p.id, "deny"), (e) => e.status === 404);
      assert.equal(s.store.getMessages(s.A.id).find((m) => m.id === q.id).meta.questions.status, "pending");
      assert.equal(s.store.getMessages(s.A.id).find((m) => m.id === p.id).meta.permission.status, "pending");
    } finally { s.done(); }
  });
});

describe("v1.3.29 (c) WORKER_ACTIONS from Thread A cannot touch Thread B", () => {
  test("stop / steer by Thread B bee name or id from Thread A are refused; own bee still works", async () => {
    const s = setup();
    try {
      const res = await s.orch.executeWorkerActions(s.A.id, [
        { action: "stop", workerId: "Hotkey fix toast" },
        { action: "stop", workerId: "w_b1" },
        { action: "steer", workerId: "Arm Shift F3", text: "x", kind: "append" },
        { action: "stop", workerId: "codex" },
        { action: "steer", workerId: "Board filter", text: "also dark mode", kind: "followup" },
      ]);
      assert.deepEqual(res.map((r) => r.ok), [false, false, false, false, true]);
      assert.deepEqual(s.stopped, [], "no Thread B run was killed");
      assert.deepEqual(s.steered.map((x) => x.id), ["w_a1"]);
      assert.equal(s.store.getWorker("w_b1").status, "working");
      assert.equal(s.store.getWorker("w_b2").status, "queued");
    } finally { s.done(); }
  });

  test("undo_checkpoint with Thread B's checkpoint id is refused; latest/own id stay bound to Thread A", async () => {
    const s = setup();
    try {
      const res = await s.orch.executeWorkerActions(s.A.id, [
        { action: "undo_checkpoint", checkpointId: "cp_B1" },
        { action: "undo_checkpoint", checkpointId: "cp_A1" },
        { action: "undo_checkpoint", checkpointId: "latest" },
      ]);
      assert.deepEqual(res.map((r) => r.ok), [false, true, true]);
      assert.deepEqual(s.undone, [{ threadId: s.A.id, checkpointId: "cp_A1" }, { threadId: s.A.id, checkpointId: "latest" }]);
    } finally { s.done(); }
  });

  test("cancel_queued all only cancels the emitting thread's queue; no threadId runs nothing", async () => {
    const s = setup();
    try {
      const cancelled = [];
      s.orch.messageQueues = new Map([[s.A.id, [{ id: "qa1" }]], [s.B.id, [{ id: "qb1" }, { id: "qb2" }]]]);
      s.orch.cancelQueuedMessage = (tid, qid) => { cancelled.push([tid, qid]); return true; };
      await s.orch.executeWorkerActions(s.A.id, [{ action: "cancel_queued", queueId: "all" }]);
      assert.deepEqual(cancelled, [[s.A.id, "qa1"]]);
      const none = await s.orch.executeWorkerActions(null, [{ action: "stop", workerId: "w_a1" }]);
      assert.equal(none[0].ok, false);
      assert.deepEqual(s.stopped, []);
    } finally { s.done(); }
  });
});
