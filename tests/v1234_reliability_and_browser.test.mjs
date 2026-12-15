// v1.2.34 Wave 1: silence watchdog, agy denied-tool / blank replies, protocol switching from Normal / Full Tilt, and the
// Chrome-style address bar of the built-in browser.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as runners from "../server/runners.mjs";
import { StateStore, normalizeSafety, DEFAULT_SAFETY } from "../server/state_store.mjs";
import { Orchestrator, AGY_READONLY_NOTE, looksLikeResumeFailure } from "../server/orchestrator.mjs";
import { buildRouterState } from "../server/router.mjs";
import { detectProtocolChange, detectChoiceProtocolChange, permissionTargetProtocol } from "../server/chat_protocol.mjs";
import { resolveAddressInput, createBrowserEngine, findSystemBrowser } from "../server/browser_engine.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v1234rel-"));
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* ignore */ } });
let n = 0;
const tmp = (name) => { const d = path.join(tmpRoot, `${name}-${++n}`); fs.mkdirSync(d, { recursive: true }); return d; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, what, ms = 10_000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) if (await fn()) return; assert.fail(`timed out: ${what}`); };
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const node = (script, opts) => runners.spawnTracked(process.execPath, ["-e", script], { providerId: "dummy", ...opts });

/** A fake CLI launched the way the real ones are (a Node shim on Windows). */
function fakeCli(name, body) {
  const dir = tmp(name); const script = path.join(dir, "cli.mjs");
  fs.writeFileSync(script, body);
  const shim = path.join(dir, process.platform === "win32" ? `${name}.cmd` : name);
  if (process.platform === "win32") fs.writeFileSync(shim, `@ECHO off\r\nnode "%~dp0\\cli.mjs" %*\r\n`);
  else { fs.writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`); fs.chmodSync(shim, 0o755); }
  return shim;
}
const DENIED = { event: "result", result: { conversation_id: "c1", status: "SUCCESS", response: "", denied_actions: [{ action: "command", display_name: "Bash" }] } };

// ============================================================ 1. silence watchdog
describe("1. silence watchdog", { timeout: 60_000 }, () => {
  after(() => { runners.configureSafety({}); runners.resetClaudeGate(); });

  test("settings.safety: defaults, 0 = off, ranges, persistence", () => {
    assert.equal(DEFAULT_SAFETY.workerStallSec, 360); assert.equal(DEFAULT_SAFETY.queenStallSec, 240);
    for (const v of [0, 60, 3600]) assert.equal(normalizeSafety({ workerStallSec: v }).workerStallSec, v);
    for (const v of [0, 60, 1800]) assert.equal(normalizeSafety({ queenStallSec: v }).queenStallSec, v);
    for (const bad of [-1, 1, 59, 3601, 90.5, "360", null]) assert.throws(() => normalizeSafety({ workerStallSec: bad }), /workerStallSec must be 0 \(off\)/);
    assert.throws(() => normalizeSafety({ queenStallSec: 1801 }), /queenStallSec/);
    const dir = tmp("safety"); const open = () => new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "b.json") });
    open().setSafety({ workerStallSec: 0, queenStallSec: 120 });
    assert.equal(open().getSafety().workerStallSec, 0); assert.equal(open().getSafety().queenStallSec, 120);
  });

  test("a silent child is killed with its whole tree, reported as stalled, and leaves activeRuns at once", async () => {
    const pidFile = path.join(tmp("tree"), "pid");
    const run = node(`const c=require("node:child_process").spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore"});require("node:fs").writeFileSync(${JSON.stringify(pidFile)},String(c.pid));setInterval(()=>{},1000)`, { stallTimeoutMs: 1500 });
    assert.ok(runners.isRunActive(run.runId));
    const r = await run.done;
    assert.equal(r.stalled, true); assert.equal(r.stopped, false); assert.equal(r.error, "stalled: no output for 1.5s");
    assert.equal(runners.isRunActive(run.runId), false);
    const grandchild = Number(fs.readFileSync(pidFile, "utf8"));
    await waitFor(() => !pidAlive(run.pid) && !pidAlive(grandchild), "child and grandchild are gone");
  });

  test("stdout and stderr both restart the timer: a busy child outlives its window", async () => {
    for (const stream of ["stdout", "stderr"]) {
      const run = node(`let i=0;const t=setInterval(()=>{process.${stream}.write("tick\\n");if(++i===10)clearInterval(t)},200)`, { stallTimeoutMs: 1200 });
      const t0 = Date.now(); const r = await run.done;
      assert.equal(r.code, 0, `${stream}: ${r.error}`); assert.equal(r.stalled, undefined);
      assert.ok(Date.now() - t0 > 1500, "ran longer than one window");
    }
  });

  test("0 = off, and a user Stop is never relabelled as a stall", async () => {
    const off = node("setTimeout(()=>{},900)", { stallTimeoutMs: 0 });
    assert.equal((await off.done).code, 0);
    const run = node("setInterval(()=>{},1000)", { stallTimeoutMs: 30_000 });
    await runners.stopRun(run.runId);
    const r = await run.done;
    assert.equal(r.stopped, true); assert.equal(r.stalled, undefined);
  });

  test("startRun: a stalled claude run releases the concurrency gate for the next one", async () => {
    runners.configureSafety({ claudeMaxConcurrent: 1, claudeCooldownSec: 0 }); runners.resetClaudeGate();
    const hang = { id: "claude", runner: "claude", model: "m", binPath: fakeCli("hang", "setInterval(() => {}, 1000);\n") };
    const fine = { ...hang, binPath: fakeCli("fine", `console.log(JSON.stringify({ type: "result", result: "hello" }));\n`) };
    const a = runners.startRun({ provider: hang, prompt: "x", readOnly: true, stallTimeoutMs: 800 });
    const b = runners.startRun({ provider: fine, prompt: "y", readOnly: true, stallTimeoutMs: 20_000 });
    const ra = await a.promise;
    assert.equal(ra.ok, false); assert.equal(ra.stalled, true); assert.match(ra.error, /^stalled: no output for/);
    const rb = await b.promise;
    assert.equal(rb.ok, true, rb.error || rb.stderr); assert.equal(rb.text, "hello");
    assert.equal(runners.claudeStatus().active, 0);
  });

  test("claude runs stream partial messages (the heartbeat) and the parser ignores them", () => {
    assert.ok(runners.buildClaudeArgs({ model: "m", readOnly: true }).includes("--include-partial-messages"));
    const p = runners.createStreamParser("claude");
    assert.deepEqual(p.push(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "He" } } })), []);
    p.push(JSON.stringify({ type: "result", result: "Hello" }));
    assert.equal(p.finish().text, "Hello");
  });

  test("a stalled resume is not mistaken for a bad session id", () => {
    assert.equal(looksLikeResumeFailure({ ok: false, text: "", stalled: true }), false);
    assert.equal(looksLikeResumeFailure({ ok: false, text: "" }), true);
  });
});

// ============================================================ orchestrator harness
const PROVIDERS = () => ({
  fable: { id: "fable", label: "Queen Bee", cli: "claude", runner: "claude", model: "claude-fable-5-2", effort: "high", tier: "flagship", capabilities: ["queen", "plan", "review"], queenOnly: true, readOnly: true, defaultPrio: "burn", available: true, binPath: "claude" },
  claude: { id: "claude", label: "Claude CLI", cli: "claude", runner: "claude", model: "claude-opus-5-5", tier: "flagship", capabilities: ["code", "review", "read_heavy", "summarize"], defaultPrio: "burn", available: true, binPath: "claude" },
  gemini: { id: "gemini", label: "Gemini", cli: "agy", runner: "agy", model: "gemini-4-neon", tier: "flagship", capabilities: ["code", "read_heavy"], defaultPrio: "normal", available: true, binPath: "agy" },
});
const plan = (t, dispatch = []) => `REPLY_TO_USER:\n${t}\nDISPATCH_PLAN:\n\`\`\`json\n${JSON.stringify(dispatch)}\n\`\`\``;
const ok = (text) => ({ ok: true, code: 0, text, steps: [] });
const denied = () => ({ ok: false, code: 0, text: "", steps: [], error: "agy headless permission denied (Bash) — no output produced", deniedActions: DENIED.result.denied_actions });

function makeOrch({ protocol = "normal", respond, agyCoordinator = false, without = [], ...extra } = {}) {
  const dir = tmp("orch");
  const store = new StateStore({ dataDir: path.join(dir, "state"), swarmStatePath: path.join(dir, "board.json") });
  store.setProtocol(protocol);
  if (agyCoordinator) store.state.settings.taskModels = { ...(store.state.settings.taskModels || {}), coordinator: { providerId: "gemini", model: "gemini-4-neon", effort: "low" } };
  const providers = PROVIDERS(); for (const id of without) delete providers[id];
  const calls = [];
  const orch = new Orchestrator({
    store, launchStaggerMs: 0, guardRetryMs: 10,
    getRouterState: async () => buildRouterState({ providers, priorities: store.state.priorities, order: Object.keys(providers), protocol: store.getProtocol() }),
    runners: {
      startRun(opts) {
        const call = { providerId: opts.provider.id, runner: opts.provider.runner, prompt: opts.prompt, stallTimeoutMs: opts.stallTimeoutMs, protocol: store.getProtocol() };
        calls.push(call);
        return { runId: `r${calls.length}`, pid: 1, promise: Promise.resolve().then(() => (respond ? respond(call) : ok(plan("Sure.")))) };
      },
      async stopRun() { return { ok: true }; }, async killAll() { return []; },
    },
    ...extra,
  });
  const tid = store.addThread({ title: "t" }).id;
  const idle = async () => { await sleep(20); await waitFor(() => !orch.isThreadBusy(tid), "thread idle"); };
  return { store, orch, calls, tid, idle, msgs: () => store.getMessages(tid), say: (text) => orch.handleMessage(tid, text, { chatText: text }) };
}
const noBlankBubbles = (o) => assert.ok(o.msgs().every((m) => String(m.text || "").trim()), `no blank message: ${JSON.stringify(o.msgs().map((m) => [m.role, m.text]))}`);
const queenTexts = (o) => o.msgs().filter((m) => m.role === "queen").map((m) => m.text);

describe("1b. watchdog in the orchestrator", { timeout: 60_000 }, () => {
  const BEE = [{ task: "Fix it", taskType: "fix", provider: "claude" }];
  const isReview = (c) => c.prompt.includes("## Worker results");

  test("Queen runs use queenStallSec, bees use workerStallSec, 0 switches it off", async () => {
    const o = makeOrch({ respond: (c) => ok(isReview(c) ? plan("Reviewed.") : c.providerId === "claude" ? "bee done" : plan("On it.", BEE)) });
    await o.say("fix the login bug");
    assert.equal(o.calls.find((c) => c.providerId === "fable").stallTimeoutMs, 240_000);
    assert.equal(o.calls.find((c) => c.providerId === "claude").stallTimeoutMs, 360_000);
    o.store.setSafety({ workerStallSec: 0, queenStallSec: 0 }); o.calls.length = 0;
    await o.say("fix the login bug again");
    assert.ok(o.calls.length >= 2 && o.calls.every((c) => c.stallTimeoutMs === 0));
  });

  test("a stalled bee ends as failed with the reason, frees its slot, and the review is told", async () => {
    const error = "stalled: no output for 360s";
    const o = makeOrch({ without: ["gemini"], respond: (c) => (isReview(c) ? ok(plan("It stalled.")) : c.providerId === "claude" ? { ok: false, text: "Reading files", steps: [], stalled: true, error } : ok(plan("On it.", BEE))) });
    await o.say("fix the login bug");
    const w = o.store.state.workers.find((x) => x.role === "worker");
    assert.equal(w.status, "failed"); assert.equal(w.error, error);
    assert.equal(o.orch.activeWorkers.size, 0); assert.equal(o.orch.workerSlots().queued, 0);
    assert.match(o.msgs().find((m) => m.role === "worker").text, /Reading files[\s\S]*stalled: no output for 360s/);
    assert.match(o.calls.find(isReview).prompt, /stalled: no output for 360s/);
  });
});

// ============================================================ 2. agy denied tools / blank replies
describe("2. agy denied tools and blank Queen replies", { timeout: 60_000 }, () => {
  test("parser: denied_actions + empty response is an error; a real reply next to a denied tool is not", () => {
    const p = runners.createStreamParser("agy");
    const evs = p.push(JSON.stringify(DENIED)); const r = p.finish();
    assert.equal(r.isError, true); assert.equal(r.text, ""); assert.equal(r.deniedActions.length, 1);
    assert.equal(r.error, "agy headless permission denied (Bash) — no output produced");
    assert.ok(evs.some((e) => e.type === "error" && e.text === r.error));
    const q = runners.createStreamParser("agy");
    q.push(JSON.stringify({ ...DENIED, result: { ...DENIED.result, response: "Here you go" } }));
    assert.equal(q.finish().isError, false); assert.equal(q.finish().text, "Here you go"); assert.equal(q.finish().error, null);
  });

  test("startRun reports ok: false with the plain reason although agy exits 0", async () => {
    const provider = { id: "gemini", runner: "agy", model: "gemini-4-neon", binPath: fakeCli("agy", `console.log(${JSON.stringify(JSON.stringify(DENIED))});\n`) };
    const r = await runners.startRun({ provider, prompt: "x", readOnly: true }).promise;
    assert.equal(r.code, 0); assert.equal(r.ok, false); assert.match(r.error, /permission denied \(Bash\)/); assert.equal(r.deniedActions.length, 1);
  });

  test("read-only agy gets exact git allow rules (no globs: agy ignores them); writable runs do not", () => {
    const ro = runners.buildAgyArgs({ model: "gemini-4-neon", effort: "low", readOnly: true });
    const { allow } = JSON.parse(ro[ro.indexOf("--settings") + 1]).permissions;
    assert.ok(allow.includes("command(git status)")); assert.ok(allow.every((r) => /^command\(git (?:status|log|diff)[ a-z-]*\)$/.test(r)));
    assert.ok(!runners.buildAgyArgs({ model: "gemini-4-neon", readOnly: false }).includes("--settings"));
  });

  test("denied Fast Coordinator on agy -> Deep Queen answers, with a note and no blank bubble", async () => {
    const o = makeOrch({ agyCoordinator: true, respond: (c) => (c.runner === "agy" ? denied() : ok(plan("The branch is main."))) });
    const r = await o.say("what branch are we on?");
    assert.equal(r.ok, true);
    assert.deepEqual(o.calls.map((c) => c.providerId), ["gemini", "fable"]);
    assert.ok(o.calls[0].prompt.startsWith(AGY_READONLY_NOTE)); assert.match(AGY_READONLY_NOTE, /NEVER call `run_command`/);
    assert.ok(!o.calls[1].prompt.includes(AGY_READONLY_NOTE), "only agy gets the note");
    assert.match(o.msgs().find((m) => m.meta?.queenFallback).text, /^Fast Coordinator .*returned an empty reply \(tool permission denied: Bash\), so Deep Queen is taking over/);
    assert.deepEqual(queenTexts(o), ["The branch is main."]); noBlankBubbles(o);
  });

  test("a blank 'ok' reply and a stalled one fall back the same way", async () => {
    for (const bad of [ok("  \n"), { ok: false, text: "", steps: [], stalled: true, error: "stalled: no output for 240s" }]) {
      const o = makeOrch({ agyCoordinator: true, respond: (c) => (c.runner === "agy" ? bad : ok(plan("Answered."))) });
      await o.say("hello there");
      assert.deepEqual(queenTexts(o), ["Answered."]); noBlankBubbles(o);
    }
  });

  test("when nobody answers: one plain system notice, never a Queen bubble", async () => {
    const both = makeOrch({ agyCoordinator: true, respond: (c) => (c.runner === "agy" ? denied() : ok("")) });
    const r = await both.say("what branch are we on?");
    assert.equal(r.ok, false); assert.equal(both.calls.length, 2, "exactly one fallback");
    assert.deepEqual(queenTexts(both), []);
    assert.match(both.msgs().at(-1).text, /Fast Coordinator returned an empty reply \(tool permission denied: Bash\)\. Deep Queen could not answer either: Queen Bee returned an empty reply/);
    noBlankBubbles(both);
    const alone = makeOrch({ protocol: "end_now", agyCoordinator: true, without: ["fable", "claude"], respond: () => denied() });
    await alone.say("what branch are we on?");
    assert.equal(alone.calls.length, 1, "no pointless retry on the same seat");
    assert.match(alone.msgs().at(-1).text, /Fast Coordinator returned an empty reply \(tool permission denied: Bash\)/); noBlankBubbles(alone);
  });
});

// ============================================================ 3. protocol switching
describe("3. protocol switching between every state", { timeout: 60_000 }, () => {
  const ORDERS = {
    "switch to full tilt": "full_tilt", "put it in full tilt": "full_tilt", "go full tilt": "full_tilt", "full tilt": "full_tilt", "can you switch to full tilt?": "full_tilt",
    "Switch to Full Tilt and run them alongside the v1.2.34 work now": "full_tilt", "fix the header and switch to full tilt": "full_tilt", "switch from normal to full tilt": "full_tilt",
    "switch to normal": "normal", "normal mode": "normal", "back to normal please": "normal", "wind down": "wind_down", "please wind down now": "wind_down", "End now!": "end_now",
  };
  const NOT_ORDERS = [
    "should we switch to full tilt?", "what does full tilt mean?", "full tilt?", "don't switch to full tilt", "never go full tilt", "switch to full tilt later", "switch to full tilt when the tests pass",
    "switch to full tilt after this wave", "wind down tomorrow", "the full tilt button is broken", "I clicked switch to full tilt and nothing happened", "HMD ignores switch to full tilt",
    'fix "switch to full tilt" in chat', "`switch to full tilt`", "> switch to full tilt", "set the font weight to normal", "switch to normal font weight", "test normal mode in settings", "keep normal mode", "Normal",
    "add a wind down button", "the meeting should end now", "end now is broken", "go ahead and run those", "", null,
  ];

  test("detectProtocolChange: orders that name a protocol, never questions / negations / deferrals / mentions", () => {
    for (const [t, p] of Object.entries(ORDERS)) assert.equal(detectProtocolChange(t)?.protocol, p, t);
    for (const t of NOT_ORDERS) assert.equal(detectProtocolChange(t), null, String(t));
  });

  test("typed chat: Normal -> Full Tilt -> Normal, seen by the Queen of the same turn", async () => {
    const o = makeOrch();
    await o.say("switch to full tilt");
    assert.equal(o.store.getProtocol(), "full_tilt"); assert.equal(o.calls[0].protocol, "full_tilt");
    assert.equal(o.msgs().find((m) => m.meta?.protocolSwitch).text, "Switched protocol to Full Tilt per your message.");
    await o.say("switch to normal");
    assert.equal(o.store.getProtocol(), "normal");
    for (const t of NOT_ORDERS.filter(Boolean)) await o.say(t);
    assert.equal(o.store.getProtocol(), "normal"); assert.equal(o.msgs().filter((m) => m.meta?.protocolSwitch).length, 2);
  });

  test("autonomous text never switches a running protocol", async () => {
    const o = makeOrch();
    await o.orch.handleMessage(o.tid, "switch to full tilt", {});
    await o.orch.handleMessage(o.tid, "switch to full tilt", { scheduled: true, chatText: "switch to full tilt" });
    assert.equal(o.store.getProtocol(), "normal");
  });

  test("typed while the thread is busy: applies at once, and only once", async () => {
    const o = makeOrch();
    o.orch.markBusy(o.tid, 1);
    const sub = o.orch.submitMessage(o.tid, { text: "go full tilt", options: { chatText: "go full tilt" } });
    assert.equal(sub.queued, true); assert.equal(o.store.getProtocol(), "full_tilt");
    o.store.setProtocol("normal"); // the user changes their mind with the button before the queue drains
    o.orch.markBusy(o.tid, -1); o.orch.drainQueue(o.tid); await o.idle();
    assert.equal(o.store.getProtocol(), "normal");
  });

  test("'end now' typed in chat is the real END NOW (idle and busy) and starts no Queen run", async () => {
    for (const busy of [false, true]) {
      const reasons = []; let o;
      o = makeOrch({ endNow: async (r) => { o.store.latchProtocol("end_now"); o.orch.stopAllTurns(); reasons.push(r); } });
      if (busy) o.orch.markBusy(o.tid, 1);
      const sub = o.orch.submitMessage(o.tid, { text: "end now", options: { chatText: "end now" } });
      assert.equal(sub.queued, false);
      if (busy) o.orch.markBusy(o.tid, -1);
      await o.idle();
      assert.equal(o.store.getProtocol(), "end_now"); assert.equal(reasons.length, 1); assert.equal(o.calls.length, 0);
      assert.ok(o.msgs().some((m) => m.role === "user" && m.text === "end now"));
    }
    assert.match(fs.readFileSync(path.join(ROOT, "server", "index.mjs"), "utf8"), /endNow: \(reason\) => endNow\(reason\)/);
  });

  test("choice card: 'Switch to Full Tilt and run them ...' flips Normal before the answer is dispatched", async () => {
    const pick = "Switch to Full Tilt and run them alongside the v1.2.34 work now";
    const o = makeOrch();
    const card = o.orch.offerQuestions(o.tid, [{ question: "How should I run the two fixes?", options: [pick, "Stay in Normal and queue them"] }]);
    await o.orch.respondQuestions(o.tid, card.id, { answers: [{ selected: [pick] }] });
    assert.equal(o.store.getProtocol(), "full_tilt"); await o.idle();
    assert.equal(o.calls[0].protocol, "full_tilt");
    const list = o.msgs(); assert.ok(list.findIndex((m) => m.meta?.protocolSwitch) < list.findIndex((m) => m.role === "user" && m.text === pick));
    assert.equal(list.filter((m) => m.meta?.protocolSwitch).length, 1);
  });

  test("choice card answered while the Queen is mid-reply still flips right away; other answers do not", async () => {
    const o = makeOrch();
    const card = o.orch.offerQuestions(o.tid, [{ question: "Mode?", options: ["Go full tilt", "Stay in Normal"] }]);
    o.orch.markBusy(o.tid, 1); o.orch.trackQueen(o.tid, "queen_x", true);
    await o.orch.respondQuestions(o.tid, card.id, { answers: [{ selected: ["Go full tilt"] }] });
    assert.equal(o.store.getProtocol(), "full_tilt");
    const c = (question, ans) => detectChoiceProtocolChange([{ question }], [{ selected: [ans] }])?.protocol ?? null;
    assert.equal(c("Switch to Full Tilt and run both?", "Yes"), "full_tilt");
    assert.equal(c("Switch to Full Tilt and run both?", "No, not yet"), null);
    assert.equal(c("Full Tilt or Normal?", "Yes"), null);
    assert.equal(c("Which font weight?", "Normal"), null);
    assert.equal(c("When should the trial period stop?", "End now"), null, "about the user's project, not the hive");
    assert.equal(c("What should the bees do?", "Wind down"), "wind_down");
  });

  test("approval card: a Full Tilt card shows in Normal, flips on Allow, then retries", async () => {
    const o = makeOrch();
    const cards = o.orch.offerPermissions(o.tid, [{ kind: "switch_protocol", label: "Switch to Full Tilt" }], { text: "run both fixes" });
    assert.equal(cards.length, 1); assert.equal(cards[0].meta.permission.protocol, "full_tilt");
    const r = await o.orch.respondPermission(o.tid, cards[0].id, "always");
    assert.equal(r.status, "allowed"); assert.equal(o.store.getProtocol(), "full_tilt"); await o.idle();
    assert.equal(o.calls[0].protocol, "full_tilt");
    assert.equal(o.orch.offerPermissions(o.tid, [{ kind: "switch_protocol", protocol: "full_tilt" }]).length, 0, "already there");
    assert.equal(permissionTargetProtocol({ label: "Switch from Normal to Full Tilt" }), "full_tilt");
    assert.equal(permissionTargetProtocol({ label: "Switch from Full Tilt to Normal" }), null);
  });

  test("approval card: a plain 'let bees start' card lifts END NOW to Normal, and never downgrades Full Tilt", async () => {
    for (const [now, want] of [["end_now", "normal"], ["full_tilt", "full_tilt"]]) {
      const o = makeOrch({ protocol: "end_now" });
      const [card] = o.orch.offerPermissions(o.tid, [{ kind: "switch_protocol" }]);
      o.store.setProtocol(now);
      await o.orch.respondPermission(o.tid, card.id, "always");
      assert.equal(o.store.getProtocol(), want);
    }
  });
});

// ============================================================ 4. address bar
/** A fake Chrome: errors maps a URL to the net error its navigation reports. */
function fakeEngine(errors, opts = {}) {
  const opened = [];
  const spawnImpl = () => {
    const child = new EventEmitter(); Object.assign(child, { pid: undefined, exitCode: null, signalCode: null, stderr: new EventEmitter(), kill: () => true });
    setImmediate(() => child.stderr.emit("data", "DevTools listening on ws://127.0.0.1:1/devtools/browser/x\n"));
    return child;
  };
  class FakeWS {
    constructor() { this.readyState = 0; setImmediate(() => { this.readyState = 1; this.onopen?.(); }); }
    send(raw) {
      const m = JSON.parse(raw); const reply = (o) => setImmediate(() => this.onmessage?.({ data: JSON.stringify(o) }));
      let result = m.method === "Target.getTargets" ? { targetInfos: [{ type: "page", targetId: "t1" }] } : m.method === "Target.attachToTarget" ? { sessionId: "s1" } : m.method === "Page.getFrameTree" ? { frameTree: { frame: { id: "f1" } } } : {};
      if (m.method === "Page.navigate") { opened.push(m.params.url); const errorText = errors[m.params.url]; result = { frameId: "f1", loaderId: `l${opened.length}`, ...(errorText ? { errorText } : {}) }; }
      reply({ id: m.id, result });
      if (m.method === "Page.navigate") {
        reply({ method: "Page.frameNavigated", sessionId: "s1", params: { frame: { id: "f1", loaderId: result.loaderId, url: result.errorText ? "chrome-error://chromewebdata/" : m.params.url } } });
        reply({ method: "Page.loadEventFired", sessionId: "s1", params: {} });
      }
    }
    close() { this.readyState = 3; }
  }
  const eng = createBrowserEngine({ dataDir: tmp("eng"), browserPath: "fake", findBrowser: () => "fake", spawnImpl, wsImpl: FakeWS, killTreeImpl: async () => ({ ok: true }), loadTimeoutMs: 500, ...opts });
  return { eng, opened };
}
const DNS = "net::ERR_NAME_NOT_RESOLVED";
const google = (q) => `https://www.google.com/search?q=${encodeURIComponent(q)}`;

describe("4. Chrome-style address bar", { timeout: 60_000 }, () => {
  test("resolveAddressInput", () => {
    const u = (t, o) => resolveAddressInput(t, o).url;
    assert.equal(u("youtube"), google("youtube"));
    assert.equal(u("youtube", { ctrlEnter: true }), "https://www.youtube.com/");
    assert.equal(u("rust tauri docs"), "https://www.google.com/search?q=rust%20tauri%20docs");
    assert.equal(u("rust tauri docs", { ctrlEnter: true }), google("rust tauri docs"));
    const yt = resolveAddressInput("youtube.com");
    assert.equal(yt.url, "https://youtube.com"); assert.equal(yt.retryWithWww, true); assert.equal(yt.fallbackSearchUrl, google("youtube.com"));
    assert.equal(resolveAddressInput("www.youtube.com").retryWithWww, false);
    const urls = {
      "github.com/your-org/x": "https://github.com/your-org/x", "docs.rs": "https://docs.rs", "localhost:3000": "http://localhost:3000", localhost: "http://localhost", "127.0.0.1:8080": "http://127.0.0.1:8080",
      "devbox:8080/x": "http://devbox:8080/x", "http://a.test/x": "http://a.test/x", "https://example.com/a b": "https://example.com/a%20b", "about:blank": "about:blank",
    };
    for (const [t, url] of Object.entries(urls)) assert.equal(u(t), url, t);
    assert.equal(resolveAddressInput("https://example.com").fallbackSearchUrl, null, "an explicit scheme is never second-guessed");
    for (const t of ["node.js", "app.mjs", "1.3.0", "a@b.com", "what: is this", "c++"]) assert.equal(u(t), google(t), t);
    for (const t of ["javascript:alert(1)", "JavaScript:alert(1)", "file:///C:/x", "data:text/html,<b>a b</b>", "chrome://settings", "about:config", "view-source:https://a.com", "foo://bar", "", "   ", null]) assert.throws(() => resolveAddressInput(t), (e) => e.status === 400, String(t));
  });

  test("navigate: an unreachable domain retries www., then searches; the page that opens wins", async () => {
    const a = fakeEngine({ "https://only-www.com/": DNS });
    assert.equal((await a.eng.navigate("only-www.com")).error, null);
    assert.deepEqual(a.opened, ["https://only-www.com/", "https://www.only-www.com/"]);
    const b = fakeEngine({ "https://gone.com/x": DNS, "https://www.gone.com/x": "net::ERR_CONNECTION_REFUSED" });
    assert.equal((await b.eng.navigate("gone.com/x")).error, null);
    assert.deepEqual(b.opened, ["https://gone.com/x", "https://www.gone.com/x", google("gone.com/x")]);
  });

  test("navigate: no retry for explicit URLs, localhost, certificate errors or no internet; the error stays visible", async () => {
    const cases = [["https://gone.com", "https://gone.com/", DNS], ["localhost:3999", "http://localhost:3999/", "net::ERR_CONNECTION_REFUSED"], ["bad-cert.com", "https://bad-cert.com/", "net::ERR_CERT_DATE_INVALID"], ["off.com", "https://off.com/", "net::ERR_INTERNET_DISCONNECTED"]];
    for (const [typed, url, err] of cases) {
      const f = fakeEngine({ [url]: err });
      const st = await f.eng.navigate(typed);
      assert.deepEqual(f.opened, [url]); assert.equal(st.error, `${err} — could not load ${url}`);
      await sleep(30); assert.equal(f.eng.status().error, st.error);
    }
  });

  test("navigate: ctrlEnter works, Hivemind's own port stays blocked, the route passes ctrlEnter", async () => {
    const f = fakeEngine({}, { blockedPort: 4242 });
    await f.eng.navigate("youtube", { ctrlEnter: true }); assert.deepEqual(f.opened, ["https://www.youtube.com/"]);
    for (const t of ["localhost:4242", "127.0.0.1:4242/api/state", "http://[::1]:4242", "javascript:alert(1)"]) await assert.rejects(f.eng.navigate(t), (e) => e.status === 400, t);
    assert.equal(f.opened.length, 1);
    assert.match(fs.readFileSync(path.join(ROOT, "server", "index.mjs"), "utf8"), /browserEngine\.navigate\(body\.url, \{ ctrlEnter: Boolean\(body\.ctrlEnter\) \}\)/);
  });

  test("real Chrome: close() and an abrupt process exit (also in the middle of close) leave no browser behind", { skip: findSystemBrowser() ? false : "no Chrome / Edge on this machine" }, async () => {
    const eng = createBrowserEngine({ dataDir: tmp("real") });
    await eng.navigate("about:blank"); const pid = eng.pid; assert.ok(pidAlive(pid));
    await eng.close(); await waitFor(() => !pidAlive(pid), "Chrome gone after close()");
    const url = pathToFileURL(path.join(ROOT, "server", "browser_engine.mjs")).href;
    for (const last of ["", "eng.close();"]) {
      const script = path.join(tmp("exit"), "exit.mjs");
      fs.writeFileSync(script, `import { createBrowserEngine } from ${JSON.stringify(url)};\nconst eng = createBrowserEngine({ dataDir: ${JSON.stringify(tmp("exitdata"))} });\nawait eng.navigate("about:blank");\nprocess.stdout.write(String(eng.pid), () => { ${last} process.exit(0); });\n`);
      const child = spawn(process.execPath, [script], { windowsHide: true, stdio: ["ignore", "pipe", "inherit"] });
      let out = ""; child.stdout.on("data", (c) => { out += c; });
      await new Promise((r) => child.on("close", r));
      assert.ok(Number(out) > 0); await waitFor(() => !pidAlive(Number(out)), `Chrome gone after exit (${last || "idle"})`);
    }
  });
});
