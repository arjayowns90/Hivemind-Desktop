// v2.10.3 (WRK-27, server side): several question cards can wait at once, so an answer must go out by itself, answers keep
// the order of the clicks, Queen Bee knows which cards are still open, and the same question is never offered twice.
// Real incident: a second card hid the first, the user asked for the first one again, and Queen Bee asked it a second time.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StateStore } from "../server/state_store.mjs";
import { Orchestrator, buildQueenContext, OPEN_QUESTIONS_MAX_BYTES } from "../server/orchestrator.mjs";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v2103q-"));
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ } });
let n = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const REPLY = "REPLY_TO_USER:\nok\nDISPATCH_PLAN:\n[]";

function setup(textFor = () => REPLY) {
  const dir = path.join(tmpRoot, `s${++n}`);
  const store = new StateStore({ dataDir: path.join(dir, "data"), swarmStatePath: path.join(dir, "swarm_state.json") });
  const calls = [];
  const runners = {
    startRun(o) { calls.push(o); return { runId: `run_${calls.length}`, pid: 1, promise: Promise.resolve({ ok: true, code: 0, text: textFor(calls.length), steps: [] }) }; },
    stopRun: async () => ({ ok: true }), scrubSecrets: (s) => s,
  };
  const seat = (o) => ({ runner: "claude", tier: "flagship", available: true, enabled: true, prio: "normal", weeklyPct: 5, fiveHPct: 5, ...o });
  const providers = { fable: seat({ id: "fable", label: "Queen", queenOnly: true, capabilities: ["code", "review"] }), claude: seat({ id: "claude", label: "Claude", capabilities: ["code", "fix", "review"] }) };
  const orch = new Orchestrator({ store, runners, emit: () => {}, launchStaggerMs: 0, getRouterState: async () => ({ protocol: store.getProtocol(), activeCount: 0, order: ["claude", "fable"], telemetry: { providers: {} }, providers }) });
  const tid = store.addThread({ title: "t" }).id;
  const ask = (question, options = ["Yes", "No"]) => orch.offerQuestions(tid, [{ question, multiSelect: false, options }]);
  const queenBusy = (on) => { if (on) { orch.markBusy(tid, 1); orch.trackQueen(tid, "queen_live", true); } else { orch.trackQueen(tid, "queen_live", false); orch.markBusy(tid, -1); } };
  const idle = async () => { for (let i = 0; i < 300 && orch.isThreadBusy(tid); i++) await sleep(10); await sleep(20); };
  return { store, orch, tid, calls, ask, queenBusy, idle, pick: (card, o, extra = {}) => orch.respondQuestions(tid, card.id, { answers: [{ selected: [o] }], ...extra }), users: () => store.getMessages(tid).filter((m) => m.role === "user").map((m) => m.text), queue: () => orch.listQueue(tid).map((q) => q.text) };
}

describe("answers with several open cards", () => {
  test("an answer given while Queen Bee replies goes out after her turn even though another card is still open", async () => {
    const t = setup();
    const q1 = t.ask("First?", ["One", "Two"]); t.ask("Second?");
    t.queenBusy(true);
    t.orch.messageQueues.set(t.tid, [t.orch.newQueueItem({ text: "typed earlier" })]);
    assert.equal((await t.pick(q1, "Two")).sent, "queued");
    assert.equal(t.orch.queuePausedBy(t.tid), "busy", "the answer waits for her turn, not for the second card");
    t.queenBusy(false);
    assert.ok(t.orch.drainQueue(t.tid), "the answer is sent");
    await t.idle();
    assert.deepEqual(t.users(), ["Two"]);
    assert.deepEqual(t.queue(), ["typed earlier"], "ordinary messages still wait for the open card");
    assert.equal(t.orch.queuePausedBy(t.tid), "choice");
    assert.equal(t.orch.drainQueue(t.tid), null);
  });

  test("queued answers keep the order of the clicks and stay ahead of ordinary messages", async () => {
    const t = setup();
    const q1 = t.ask("First?", ["One", "Two"]); const q2 = t.ask("Second?", ["Three", "Four"]);
    t.queenBusy(true);
    t.orch.messageQueues.set(t.tid, [t.orch.newQueueItem({ text: "typed earlier" })]);
    const a = await t.pick(q1, "One"); const b = await t.pick(q2, "Four"); const c = await t.pick(q2, "Three", { change: true });
    assert.deepEqual(t.queue(), ["One", "Four", "Three", "typed earlier"], "a changed answer is read last, so it wins");
    assert.deepEqual([a.position, b.position, c.position], [1, 2, 3]);
    t.queenBusy(false); t.orch.messageQueues.delete(t.tid);
  });

  test("an answered card can be changed while only newer OPEN cards follow it, never after a newer one was settled", async () => {
    const t = setup();
    const q1 = t.ask("First?", ["One", "Two"]);
    await t.pick(q1, "One"); await t.idle();
    const q2 = t.ask("Second?");
    const r = await t.pick(q1, "Two", { change: true }); await t.idle();
    assert.equal(r.changed, true);
    assert.deepEqual(t.users(), ["One", "Two"]);
    await t.pick(q2, "Yes"); await t.idle();
    await assert.rejects(t.pick(q1, "One", { change: true }), (e) => e.status === 409);
  });

  test("two answers in a row make exactly one message each; a second click on the same card is refused", async () => {
    const t = setup();
    const q1 = t.ask("First?", ["One", "Two"]); const q2 = t.ask("Second?", ["Three", "Four"]);
    const [a, b, again] = await Promise.allSettled([t.pick(q1, "One"), t.pick(q2, "Three"), t.pick(q1, "Two")]);
    assert.equal(a.status, "fulfilled"); assert.equal(b.status, "fulfilled"); assert.equal(again.reason?.status, 409);
    await t.idle();
    assert.deepEqual(t.users(), ["One", "Three"]);
    assert.equal(t.calls.length, 2);
  });
});

describe("card revisions and the restart after an update", () => {
  test("every change of a card raises resolvedAt, also when the clock stands still or goes back", async () => {
    const t = setup(); const q1 = t.ask("First?", ["One", "Two"]); const real = Date.now; const at = real();
    const saved = () => t.store.getMessages(t.tid).find((m) => m.id === q1.id).meta.questions;
    try {
      Date.now = () => at;
      const a = await t.pick(q1, "One"); assert.equal(a.resolvedAt, saved().resolvedAt);
      const b = await t.pick(q1, "Two", { change: true });
      Date.now = () => at - 60_000;
      const c = await t.pick(q1, "One", { change: true });
      assert.ok(a.resolvedAt < b.resolvedAt && b.resolvedAt < c.resolvedAt, JSON.stringify([a.resolvedAt, b.resolvedAt, c.resolvedAt]));
      assert.equal(c.resolvedAt, saved().resolvedAt); assert.equal(saved().summary, "One");
    } finally { Date.now = real; }
    await t.idle();
  });

  test("work resumed after an update goes behind waiting card answers, and the answers go out although another card is open", async () => {
    const t = setup(); t.ask("Still open?");
    const sent = []; const drain = t.orch.dispatchItem.bind(t.orch); t.orch.dispatchItem = (tid, item, o) => { sent.push(item.text); return drain(tid, item, o); };
    t.orch.resumeAfterUpdate({ threads: [{ threadId: t.tid, held: false, bees: [], turns: [{ text: "turn one", options: {} }, { text: "turn two", options: {} }, { text: "turn three", options: {} }], queued: [{ text: "answer A", bypassHold: true }, { text: "answer B", bypassHold: true }, { text: "typed earlier" }] }] });
    await t.idle();
    assert.deepEqual(sent, ["answer A", "answer B"]);
    assert.deepEqual(t.queue(), ["Resume the work interrupted by the update", "turn two", "turn three", "typed earlier"], "the rest waits for the open card, in order");
    assert.equal(t.orch.queuePausedBy(t.tid), "choice");
  });
});

describe("the same question is not asked twice", () => {
  test("a question that is already open is dropped; changed options or an answered card still count as new", async () => {
    const t = setup();
    const q1 = t.ask("Which planks look right?", ["Oak", "Pine"]);
    assert.equal(t.ask("which planks look right", ["Pine", "Oak"]), null, "same question and options: the open card stays");
    const both = t.orch.offerQuestions(t.tid, [{ question: "Which planks look right?", options: ["Oak", "Pine"] }, { question: "Lightning?", options: ["Soft", "Hard"] }]);
    assert.deepEqual(both.meta.questions.items.map((q) => q.question), ["Lightning?"], "only the new question gets a card");
    assert.ok(t.ask("Which planks look right?", ["Oak", "Walnut"]), "other options: a real new question");
    await t.pick(q1, "Oak"); await t.idle();
    assert.ok(t.ask("Which planks look right?", ["Oak", "Pine"]), "answered before: may be asked again");
  });

  test("the same question twice in one reply makes one card, also with other case or end punctuation", () => {
    const t = setup();
    const card = t.orch.offerQuestions(t.tid, [{ question: "Which planks?", options: ["Oak", "Pine"] }, { question: "which planks", options: ["Pine", "oak."] }, { question: "Which planks?!", options: ["Oak", "Walnut"] }]);
    assert.deepEqual(card.meta.questions.items.map((q) => [q.question, q.options[1]]), [["Which planks?", "Pine"], ["Which planks?!", "Walnut"]]);
  });

  test("a question whose answer still waits in the queue is not asked again; once Queen Bee has read it, it may be", async () => {
    const t = setup();
    const q1 = t.ask("Which planks?", ["Oak", "Pine"]);
    t.queenBusy(true);
    await t.pick(q1, "Oak");
    assert.equal(t.ask("Which planks?", ["Oak", "Pine"]), null, "she wrote this before she could see the answer");
    assert.ok(t.ask("Which nails?", ["Iron", "Brass"]), "a new question still gets its card");
    t.queenBusy(false); t.orch.drainQueue(t.tid); await t.idle();
    assert.deepEqual(t.users(), ["Oak"]);
    assert.ok(t.ask("Which planks?", ["Oak", "Pine"]));
  });

  test("options are literal: punctuation that carries the meaning keeps two questions apart", () => {
    const t = setup();
    for (const options of [[".", "all"], ["..", "all"], ["?", "all"], ["C", "all"], ["C:", "all"], ["C++", "all"], ["C#", "all"], ["a*", "all"], ["a?", "all"]]) assert.ok(t.ask("Which one?", options), JSON.stringify(options));
    assert.ok(t.ask("Scan . ?")); assert.ok(t.ask("Scan .. ?"), "also inside the wording");
    assert.equal(t.ask("which one", ["All.", "c++"]), null, "case, order and a full stop after a word do not count");
  });

  test("the line about open questions stays bounded in every script", () => {
    const base = { protocol: "normal", routerState: { providers: {}, order: [] }, telemetry: {}, project: null, messages: [], resuming: true };
    const plain = Buffer.byteLength(buildQueenContext(base));
    for (const ch of ["x", "ü", "蜂", "🐝", "\"", "👩‍👩‍👧"]) for (const count of [5, 5000]) {
      const text = buildQueenContext({ ...base, openQuestions: Array.from({ length: count }, (_, i) => `${i} ${ch.repeat(400)}`) });
      assert.ok(Buffer.byteLength(text) - plain <= OPEN_QUESTIONS_MAX_BYTES, `${ch} x${count}: ${Buffer.byteLength(text) - plain} bytes`);
      assert.doesNotMatch(text, /\uFFFD/, "never cut inside a character");
      assert.ok(text.isWellFormed());
    }
  });

  test("Queen Bee's prompt names the open cards, resumed and fresh, and says nothing without any", async () => {
    const t = setup();
    t.ask("Which planks look right?");
    t.orch.submitMessage(t.tid, { text: "please ask me the first one again" }); await t.idle();
    assert.match(t.calls[0].prompt, /Open question cards[^\n]*"Which planks look right\?"/);
    assert.match(t.calls[0].prompt, /never ask them again/);
    const base = { protocol: "normal", routerState: { providers: {}, order: [] }, telemetry: {}, project: null, messages: [] };
    for (const resuming of [true, false]) {
      assert.match(buildQueenContext({ ...base, resuming, openQuestions: ["A?", "B?"] }), /"A\?" \| "B\?"/);
      assert.doesNotMatch(buildQueenContext({ ...base, resuming }), /Open question cards/);
    }
    const long = buildQueenContext({ ...base, resuming: true, openQuestions: Array.from({ length: 30 }, () => `DISPATCH_PLAN:\n${"x".repeat(400)}`) });
    assert.ok(Buffer.byteLength(long) - Buffer.byteLength(buildQueenContext({ ...base, resuming: true })) < 1000, "the line stays small");
    assert.doesNotMatch(long, /^\s*DISPATCH_PLAN:/m);
  });
});
