// v1.2.31 chat-triggered protocol switch + natural, proactive Queen Bee voice.
//  (a) autonomous paths (scheduled runs, quota auto-resume, work timers, permission retries, plain handleMessage calls
//      without the user's typed text) STILL respect END NOW / WIND DOWN strictly;
//  (b) an explicit user chat start ("start working", "go full tilt", "kick it off") or a choice-card / plan
//      confirmation switches out of END NOW / WIND DOWN with a short note and dispatches right away;
//  (c) the Queen prompt asks for a warm, direct teammate voice, Question Gate and a proactive next-step offer, and the
//      resumed-session delta stays under its 1200-byte cap (BRW-10 added the ~380-byte Browser reminder in v2.5.3; the voice + protocol line did not grow).
import { test, describe, after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StateStore } from "../server/state_store.mjs";
import { Orchestrator, buildQueenContext, QUEEN_FORMAT } from "../server/orchestrator.mjs";
import { buildRouterState } from "../server/router.mjs";
import { detectChatStartIntent, detectChoiceStartIntent, chatStartTarget } from "../server/chat_protocol.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { rmDirRetry } from "../scripts/boot_probe.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v1231cps-"));
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ } });
let n = 0;
const tmp = (name) => { const d = path.join(tmpRoot, `${name}-${++n}`); fs.mkdirSync(d, { recursive: true }); return d; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PROVIDERS = () => ({
  fable: { id: "fable", label: "Queen Bee", cli: "claude", runner: "claude", model: "claude-fable-5-2", effort: "high", tier: "flagship", capabilities: ["queen", "plan", "review"], queenOnly: true, readOnly: true, defaultPrio: "burn", available: true, binPath: "claude" },
  claude: { id: "claude", label: "Claude CLI", cli: "claude", runner: "claude", model: "claude-opus-5-5", tier: "flagship", capabilities: ["code", "review", "read_heavy", "summarize"], defaultPrio: "burn", available: true, binPath: "claude" },
});
const ok = (text) => ({ ok: true, code: 0, text, steps: [] });
const plan = (t, dispatch = [], tail = "") => `REPLY_TO_USER:\n${t}\nDISPATCH_PLAN:\n\`\`\`json\n${JSON.stringify(dispatch)}\n\`\`\`${tail}`;
const isReview = (c) => c.prompt.includes("## Worker results");
const BEE = [{ name: "Login fix", task: "Fix the login bug", taskType: "fix", provider: "claude" }];

function makeOrch({ protocol = null, dispatch = BEE, tail = "" } = {}) {
  const dir = tmp("orch");
  const store = new StateStore({ dataDir: path.join(dir, "state"), swarmStatePath: path.join(dir, "board.json") });
  if (protocol) store.setProtocol(protocol);
  const calls = [];
  const orch = new Orchestrator({
    store, launchStaggerMs: 0, guardRetryMs: 10,
    getRouterState: async () => buildRouterState({ providers: PROVIDERS(), priorities: store.state.priorities, order: Object.keys(PROVIDERS()), protocol: store.getProtocol() }),
    runners: {
      startRun(opts) {
        const call = { providerId: opts.provider.id, prompt: opts.prompt };
        calls.push(call);
        const text = call.providerId === "fable" ? (isReview(call) ? plan("Reviewed: done.") : plan("On it.", dispatch, tail)) : "bee done";
        return { runId: `r${calls.length}`, pid: 1, promise: Promise.resolve(ok(text)) };
      },
      async stopRun() { return { ok: true }; },
    },
  });
  const bees = () => calls.filter((c) => c.providerId !== "fable");
  return { store, orch, calls, bees, thread: () => store.addThread({ title: "t" }).id };
}
const notes = (store, tid) => store.getMessages(tid).filter((m) => m.meta?.protocolSwitch);

describe("v1.2.31 unit: detectChatStartIntent / detectChoiceStartIntent", () => {
  test("explicit start / resume / switch messages trigger, with the named mode", () => {
    const cases = {
      "switch to normal and start": "normal", "Go ahead and run those": null, "kick it off": null, "Start working": null,
      "full tilt": "full_tilt", "Full tilt!": "full_tilt", "normal mode": "normal", "go full tilt and run the bees": "full_tilt",
      "OK, resume": null, "Can you start them now?": null, "please start the build": null, "let's go": null,
      "Turn off end now and run it": null, "Switch back to Normal.": "normal", "Wait, actually go ahead": null,
      "Don't stop, keep going": null, "Run the plan in full tilt mode": "full_tilt",
    };
    for (const [text, mode] of Object.entries(cases)) {
      const r = detectChatStartIntent(text);
      assert.ok(r, `should trigger: ${text}`);
      assert.equal(r.protocol, mode, text);
    }
  });

  test("questions, negations, deferrals, conditionals, quotes and code never trigger", () => {
    for (const text of [
      "Should we start the build?", "Why did it start?", "don't start yet", "Do not run them", "start it tomorrow",
      "run them if the tests pass", "What does full tilt mean?", "How do I kick it off?", "Hold off on running those",
      "I read the `start working` docs", "> go ahead and run those", "my resume is attached", "Is normal mode slower?",
      "what happened to the bees", "We stopped the build because it failed", "Never run the plan without asking",
      "the start of the file looks wrong", "```\nstart working\n```", "", null,
    ]) assert.equal(detectChatStartIntent(text), null, `must not trigger: ${text}`);
  });

  test("choice cards: only the user's own picks count; a yes on a run/start question counts", () => {
    assert.deepEqual(detectChoiceStartIntent([{ question: "Start the 3 bees now?" }], [{ selected: ["Yes"] }]), { protocol: null, phrase: "Yes" });
    assert.equal(detectChoiceStartIntent([{ question: "Start the 3 bees now?" }], [{ selected: ["No, wait"] }]), false);
    assert.equal(detectChoiceStartIntent([{ question: "Which colour?" }], [{ selected: ["Yes"] }]), false, "yes to a non-run question");
    assert.equal(detectChoiceStartIntent([{ question: "Should I start the build?" }], [{ other: "not yet" }]), false);
    assert.equal(detectChoiceStartIntent([{ question: "Mode?" }], [{ selected: ["(Recommended) Go full tilt"] }]).protocol, "full_tilt");
  });

  test("target: named mode, else the last running protocol, else Normal", () => {
    assert.equal(chatStartTarget({ protocol: "full_tilt" }, "normal"), "full_tilt");
    assert.equal(chatStartTarget({ protocol: null }, "full_tilt"), "full_tilt");
    assert.equal(chatStartTarget({ protocol: null }, null), "normal");
    assert.equal(chatStartTarget({ protocol: "end_now" }, "wind_down"), "normal", "never switches INTO a stop protocol");
  });
});

describe("v1.2.31 (a) autonomous work still respects END NOW / WIND DOWN strictly", { timeout: 60_000 }, () => {
  test("a scheduled run with start words stays blocked under END NOW (no bee, no switch)", async () => {
    const o = makeOrch({ protocol: "end_now" });
    const tid = o.thread();
    await o.orch.handleMessage(tid, "start working on the nightly build", { scheduled: true, chatText: "start working on the nightly build" });
    assert.equal(o.store.getProtocol(), "end_now");
    assert.equal(o.bees().length, 0);
    assert.equal(notes(o.store, tid).length, 0);
  });

  test("autonomous calls without the user's typed text (timers, quota resume, retries) never switch", async () => {
    for (const proto of ["end_now", "wind_down"]) {
      const o = makeOrch({ protocol: proto });
      const tid = o.thread();
      await o.orch.handleMessage(tid, "go ahead and run those - full tilt", {});
      await o.orch.handleMessage(tid, "kick it off", { autonomous: true, chatText: "kick it off" });
      assert.equal(o.store.getProtocol(), proto, proto);
      assert.equal(o.bees().length, 0, `${proto}: no bee started`);
      assert.equal(notes(o.store, tid).length, 0);
    }
  });

  test("quota auto-resume and permission retries drop chatText (retryOptions keeps only web flags)", async () => {
    const src = fs.readFileSync(path.join(ROOT, "server", "orchestrator.mjs"), "utf8");
    const ro = src.slice(src.indexOf("function retryOptions(o)"), src.indexOf("function retryOptions(o)") + 220);
    assert.doesNotMatch(ro, /chatText|chatStartIntent/);
    assert.match(src, /quotaPaused\.set\(threadId, \{ text: retry\?\.text \|\| userText, options: retryOptions\(/);
    const idx = fs.readFileSync(path.join(ROOT, "server", "index.mjs"), "utf8");
    const timer = idx.slice(idx.indexOf("Start timer fired") - 1200, idx.indexOf("Start timer fired"));
    // v2.3 WRK-12: the timer goes through the whole-plan entry point, whose wave passes carry no chat options at all
    assert.match(timer, /startPlanRun\(\{ projectId: proj\.id, threadId: savedThread\?\.id \|\| null, source: "timer" \}\)/, "work timers use startPlanRun()");
    const passes = [...src.matchAll(/this\.submitMessage\([^;]*planRunPrompt\([^;]*;/g)].map((m) => m[0]);
    assert.equal(passes.length, 2, "startPlanRun + advancePlanRun");
    for (const p of passes) { assert.match(p, /meta: \{ planRun: true \} \}\)/); assert.doesNotMatch(p, /options|chatText|chatStartIntent/, "work timers never pass chatText"); }
  });

  test("a question about starting is answered read-only; END NOW stays on", async () => {
    const o = makeOrch({ protocol: "end_now" });
    const tid = o.thread();
    await o.orch.handleMessage(tid, "Should we start the build?", { chatText: "Should we start the build?" });
    assert.equal(o.store.getProtocol(), "end_now");
    assert.equal(o.bees().length, 0);
    const q = o.calls.find((c) => c.providerId === "fable");
    assert.match(q.prompt, /END NOW is active/);
    assert.match(q.prompt, /they can just say so in chat/);
  });
});

describe("v1.2.31 (b) explicit user chat start switches and dispatches", { timeout: 60_000 }, () => {
  test("END NOW + 'switch to normal and start' -> Normal, a note, and the planned bee runs", async () => {
    const o = makeOrch({ protocol: "end_now" });
    const tid = o.thread();
    const r = await o.orch.handleMessage(tid, "switch to normal and start", { chatText: "switch to normal and start" });
    assert.equal(o.store.getProtocol(), "normal");
    assert.equal(notes(o.store, tid).length, 1);
    assert.equal(notes(o.store, tid)[0].text, "Switched protocol to Normal per your message.");
    assert.deepEqual(notes(o.store, tid)[0].meta.protocolSwitch, { from: "end_now", to: "normal", source: "chat" });
    assert.equal(o.bees().length, 1, "the bee was dispatched in the same turn");
    assert.ok(r.ok);
    const q = o.calls.find((c) => c.providerId === "fable");
    assert.doesNotMatch(q.prompt, /END NOW is active/, "the Queen ran the normal (dispatching) path");
  });

  test("WIND DOWN + 'go full tilt' -> Full Tilt and the bee runs", async () => {
    const o = makeOrch({ protocol: "wind_down" });
    const tid = o.thread();
    await o.orch.handleMessage(tid, "go full tilt", { chatText: "go full tilt" });
    assert.equal(o.store.getProtocol(), "full_tilt");
    assert.equal(notes(o.store, tid)[0].text, "Switched protocol to Full Tilt per your message.");
    assert.equal(o.bees().length, 1);
  });

  test("'kick it off' returns to the last running protocol (Full Tilt before END NOW)", async () => {
    const o = makeOrch({ protocol: "full_tilt" });
    o.store.latchProtocol("end_now"); o.store.setProtocol("end_now");
    const tid = o.thread();
    await o.orch.handleMessage(tid, "kick it off", { chatText: "kick it off" });
    assert.equal(o.store.getProtocol(), "full_tilt");
  });

  test("submitMessage carries chatText through the queue (a message typed while busy still switches)", async () => {
    const o = makeOrch({ protocol: "end_now", dispatch: [] });
    const tid = o.thread();
    o.orch.markBusy(tid, 1);
    const sub = o.orch.submitMessage(tid, { text: "start working", options: { chatText: "start working" } });
    assert.equal(sub.queued, true);
    o.orch.markBusy(tid, -1); o.orch.drainQueue(tid);
    for (let i = 0; i < 200 && o.store.getProtocol() !== "normal"; i++) await sleep(10);
    assert.equal(o.store.getProtocol(), "normal");
  });

  test("answering a run/start choice card with Yes switches END NOW off and dispatches", async () => {
    const o = makeOrch({ protocol: "end_now" });
    const tid = o.thread();
    const card = o.orch.offerQuestions(tid, [{ question: "Start the login fix bee now?", multiSelect: false, options: ["(Recommended) Yes, start it", "No"] }]);
    const msg = o.store.getMessages(tid).find((m) => m.meta?.questions);
    assert.ok(card !== undefined && msg);
    await o.orch.respondQuestions(tid, msg.id, { answers: [{ selected: ["(Recommended) Yes, start it"] }] });
    for (let i = 0; i < 300 && !o.bees().length; i++) await sleep(10);
    assert.equal(o.store.getProtocol(), "normal");
    assert.equal(o.bees().length, 1);
  });

  test("answering 'No' on the same card keeps END NOW", async () => {
    const o = makeOrch({ protocol: "end_now" });
    const tid = o.thread();
    o.orch.offerQuestions(tid, [{ question: "Start the login fix bee now?", multiSelect: false, options: ["Yes, start it", "No, not yet"] }]);
    const msg = o.store.getMessages(tid).find((m) => m.meta?.questions);
    await o.orch.respondQuestions(tid, msg.id, { answers: [{ selected: ["No, not yet"] }] });
    for (let i = 0; i < 100 && o.calls.length < 1; i++) await sleep(10);
    await sleep(50);
    assert.equal(o.store.getProtocol(), "end_now");
    assert.equal(o.bees().length, 0);
  });

  test("approving a pending plan under WIND DOWN switches to Normal and runs it", async () => {
    const o = makeOrch({ protocol: "normal" });
    const tid = o.thread();
    o.store.setPermission(tid, "review");
    await o.orch.handleMessage(tid, "fix the login bug", { chatText: "fix the login bug" });
    assert.ok(o.store.getThread(tid).pendingApproval, "plan waits for approval");
    o.store.setProtocol("wind_down");
    const r = await o.orch.decide(tid, "approve");
    assert.equal(o.store.getProtocol(), "normal");
    assert.match(notes(o.store, tid)[0].text, /^Switched protocol to Normal because you approved the plan\.$/);
    assert.equal(r.dispatched, 1);
    assert.equal(o.bees().length, 1);
  });
});

describe("v1.2.31 (b) live server route: POST /api/messages", { timeout: 60_000 }, () => {
  let demo;
  const call = (p, body) => fetch(demo.url + p, { method: "POST", headers: { "content-type": "application/json", "x-hivemind-token": demo.app.accessToken }, body: JSON.stringify(body) });
  before(async () => { demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app"] }, serverOptions: { requireAuth: true } }); });
  after(async () => { try { await demo?.close(); } catch { /* closed */ } await rmDirRetry(demo?.dataDir); });

  test("a typed question keeps END NOW; a typed 'go ahead and run those' switches to Normal", async () => {
    const store = demo.app.store;
    store.setProtocol("end_now");
    const tid = store.addThread({ title: "Route test", projectId: demo.projectId }).id;
    assert.equal((await call(`/api/threads/${tid}/message`, { text: "Should we start the build?" })).status, 202);
    await sleep(150);
    assert.equal(store.getProtocol(), "end_now");
    for (let i = 0; i < 300 && demo.app.orchestrator.isThreadBusy(tid); i++) await sleep(20);
    assert.equal((await call(`/api/threads/${tid}/message`, { text: "Go ahead and run those" })).status, 202);
    for (let i = 0; i < 200 && store.getProtocol() !== "normal"; i++) await sleep(10);
    assert.equal(store.getProtocol(), "normal");
    assert.ok(store.getMessages(tid).some((m) => m.text === "Switched protocol to Normal per your message."));
    for (let i = 0; i < 300 && demo.app.orchestrator.isThreadBusy(tid); i++) await sleep(20);
  });
});

describe("v1.2.31 (c) natural, proactive Queen Bee voice", () => {
  test("QUEEN_FORMAT: warm direct teammate voice, Question Gate, delivery items and a next-step question", () => {
    assert.match(QUEEN_FORMAT, /warm, direct teammate talking in plain everyday English/);
    assert.match(QUEEN_FORMAT, /never robotic fragments, filler or hollow apologies/);
    assert.match(QUEEN_FORMAT, /If the user asked a question, answer it first, before any plan or edits/);
    assert.match(QUEEN_FORMAT, /concrete next-step offer phrased as a question/);
    assert.match(QUEEN_FORMAT, /USER_QUESTIONS choice cards, so the user never has to guess what to say next/);
  });

  test("fresh frame carries the voice + chat-protocol rules; resumed delta keeps them compact (< 1200 bytes)", () => {
    const rs = buildRouterState({ providers: PROVIDERS(), order: Object.keys(PROVIDERS()), protocol: "end_now" });
    const base = { protocol: "end_now", routerState: rs, telemetry: { providers: { claude: { weeklyPct: 41.2, fiveHPct: 12 } } }, project: { name: "a-rather-long-sample-project-name", path: "/work/sample" }, thread: { title: "t" }, messages: [] };
    const fresh = buildQueenContext(base);
    assert.match(fresh, /Voice: talk like a warm, proactive teammate/);
    assert.match(fresh, /Question Gate: when the user asks a question, answer it fully first/);
    assert.match(fresh, /Protocol from chat: .*Hivemind switches the protocol in code before your turn/);
    const resumed = buildQueenContext({ ...base, resuming: true, activeWorkers: 12 });
    assert.match(resumed, /Warm, direct teammate voice; answer questions first\./);
    assert.match(resumed, /End finished work with a next-step question\./);
    assert.ok(Buffer.byteLength(resumed) <= 1200, `resumed ${Buffer.byteLength(resumed)} bytes`);
  });
});

describe("v1.2.31 bee-feature fixes found in review", () => {
  test("keybinds: existing installs get Alt+Shift+G Fix grammar once, never over a taken shortcut", async () => {
    const K = await import("../web/keybinds.js");
    const r1 = K.addLaterDefaults([{ id: "a", action: "hive.quit", shortcut: "Ctrl+Q", enabled: true }], []);
    assert.deepEqual(r1.rows.map((r) => r.action), ["hive.quit", "hive.fixGrammar"]);
    assert.deepEqual(r1.seen, ["def-hive.fixGrammar"]);
    assert.deepEqual(K.addLaterDefaults([], r1.seen).rows, [], "already offered: a deleted row stays deleted");
    const clash = K.addLaterDefaults([{ id: "b", action: "hive.voice", shortcut: "Alt+Shift+G", enabled: true }], []);
    assert.deepEqual(clash.rows.map((r) => r.action), ["hive.voice"], "never steals a user's shortcut");
  });

  test("reopened single-select docked panel preselects old pick and typing in Other clears it (sends only the new answer)", async () => {
    const { choicePanelHtml } = await import("../web/render_utils.js");
    const m = { id: "m1", role: "system", meta: { questions: { id: "q1", status: "answered", summary: "A", items: [{ question: "Pick?", multiSelect: false, options: ["A", "B"] }], answers: [{ question: "Pick?", selected: ["A"] }] } } };
    const html = choicePanelHtml(m, { step: 0, reopened: true, answers: m.meta.questions.answers });
    assert.match(html, /data-choice-reopen="1"/);
    assert.match(html, /class="choice-opt selected" aria-pressed="true"[^>]*data-choice-opt="A"/);
    assert.match(html, /class="choice-opt" aria-pressed="false"[^>]*data-choice-opt="B"/);
    const app = fs.readFileSync(path.join(ROOT, "web", "app.js"), "utf8");
    assert.match(app, /if \(item && !item\.multiSelect && inp\.value\.trim\(\) && draft\.answers\[qi\]\.selected\.length\) \{\s*draft\.answers\[qi\]\.selected = \[\];/, "typing in Other on a single-select question clears the previous pick so only the new Other answer is sent");
    assert.match(app, /if \(open && e\.key === "Escape"\) \{ e\.preventDefault\(\); e\.stopPropagation\(\);/, "slash-popup Escape never also cancels a reopened card");
    assert.match(app, /if \(saved && Array\.isArray\(saved\.spellDictionary\)\) spellEngine\.setPersonalWords\(saved\.spellDictionary\)/);
    const spell = fs.readFileSync(path.join(ROOT, "web", "spell_ui.js"), "utf8");
    assert.equal((spell.match(/immediate: showHint,/g) || []).length, 2, "a silent pre-send fix never arms Backspace undo");
  });
});
