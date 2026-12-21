// v2.4.2 Wave 3 (3-AI real-profile stress audit H4, M4, M5, M6, M7, M8, M9, M12):
//  1. BRW-07: sibling bees in one thread drive DISTINCT agent tabs, page steps on one tab are serialized, revoking a
//     bee's token releases its unviewed tab (a tab the user watches is kept), and the server request timeout strictly
//     exceeds the native load + settle + snapshot + screenshot budget.
//  2. M9 / CTX-01: the capability picker stays pinned to the thread the message was typed in across a thread switch.
//  3. M7 / M8 / WRK-12: Start Work armed behind an unrelated busy turn burns no pass, and a denied permission card never
//     leaves the plan run wedged in "waiting".
//  4. M12 / AUD-06: voice_level reset() schedules the idle AudioContext suspend.
//  5. M6 / AUD-08: the Rust same-device anchor recovery unit test exists (it runs under `cargo test`).
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createAgentBrowser, beeTabId, chatTabId, tabIdForRecord, DEFAULT_REQUEST_TIMEOUT_MS, NATIVE_STEP_BUDGET_MS,
  NATIVE_LOAD_MS, NATIVE_SETTLE_MS, NATIVE_SNAPSHOT_MS, NATIVE_SHOT_MS, CHAT_AGENT_TAB,
} from "../server/agent_browser.mjs";
import * as T from "../web/browser_tabs.js";
import { capPickTarget } from "../web/capability_picker.js";
import { createOutputLevelMeter, IDLE_SUSPEND_MS } from "../web/voice_level.js";
import { Orchestrator } from "../server/orchestrator.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const tick = () => new Promise((r) => setImmediate(r));

/** An agent browser whose native host is scripted: every request is recorded and answered by `answer(req)`. */
function harness({ answer = () => ({ ok: true, pageUrl: "https://example.com/" }) } = {}) {
  const sent = []; const broadcasts = [];
  let ab = null;
  ab = createAgentBrowser({
    hostConnected: () => true,
    broadcast: (type, data) => broadcasts.push({ type, data }),
    send: (type, data) => {
      sent.push({ type, data });
      if (type !== "agent_browser_request") return;
      Promise.resolve(answer(data)).then((result) => { if (result !== undefined) ab.deliver({ requestId: data.requestId, ok: true, result }); });
    },
  });
  return { ab, sent, broadcasts };
}

describe("BRW-07 per-bee agent browser isolation", () => {
  test("two parallel bees in the same thread get distinct agent tab keys", async () => {
    const { ab, sent } = harness();
    const a = ab.mintToken({ scope: "thread:t1", threadId: "t1", label: "Bee A", tabKey: "bee:w_a" });
    const b = ab.mintToken({ scope: "thread:t1", threadId: "t1", label: "Bee B", tabKey: "bee:w_b" });
    ab.approveOrigin("thread:t1", "https://example.com"); // per-chat approval is shared across the thread's bees
    const ra = ab.authenticate(a.token); const rb = ab.authenticate(b.token);
    await Promise.all([ab.runAction(ra, { action: "navigate", url: "https://example.com/a" }), ab.runAction(rb, { action: "navigate", url: "https://example.com/b" })]);
    const tabs = sent.filter((x) => x.type === "agent_browser_request").map((x) => x.data.tabId);
    assert.equal(new Set(tabs).size, 2, `each bee drives its own tab: ${tabs.join(", ")}`);
    assert.deepEqual(new Set(tabs), new Set([beeTabId("w_a"), beeTabId("w_b")]));
    for (const id of tabs) assert.ok(T.isAgentTabId(id), `${id} is a valid native agent tab id`);
    assert.equal(tabIdForRecord(ra), beeTabId("w_a"));
    assert.notEqual(beeTabId("w_a"), beeTabId("w_b"));
    // chat "open <url>" is per thread, never one global agent-chat tab
    assert.notEqual(chatTabId("t1"), chatTabId("t2"));
    assert.notEqual(chatTabId("t1"), CHAT_AGENT_TAB);
    assert.ok(T.isAgentTabId(chatTabId("t1")));
    ab.close();
  });

  test("the per-tab lock serializes concurrent actions on one tab (other tabs run in parallel)", async () => {
    const order = []; const gates = [];
    const { ab } = harness({ answer: (req) => { order.push(`start:${req.action}:${req.tabId}`); return new Promise((r) => gates.push(() => { order.push(`end:${req.action}:${req.tabId}`); r({ ok: true, pageUrl: "https://example.com/" }); })); } });
    const a = ab.mintToken({ scope: "thread:t1", threadId: "t1", tabKey: "bee:w_a" });
    ab.approveOrigin("thread:t1", "https://example.com");
    const ra = ab.authenticate(a.token);
    const p1 = ab.runAction(ra, { action: "navigate", url: "https://example.com/" });
    await tick(); await tick();
    const p2 = ab.runAction(ra, { action: "wait", ms: 0 }); // same tab, issued while #1 is in flight
    await tick(); await tick();
    assert.equal(gates.length, 1, "the second step on the same tab must wait for the first to settle");
    gates.shift()();
    await p1;
    for (let i = 0; i < 10 && !gates.length; i++) await tick();
    assert.equal(gates.length, 1, "the second step starts only after the first finished");
    gates.shift()();
    await p2;
    const tab = beeTabId("w_a");
    assert.deepEqual(order, [`start:navigate:${tab}`, `end:navigate:${tab}`, `start:wait:${tab}`, `end:wait:${tab}`]);
    // withTabLock itself: strictly one at a time per tab, independent across tabs
    const seen = []; let running = 0; let maxRunning = 0;
    const job = (id, ms) => ab.withTabLock(id, async () => { running++; maxRunning = Math.max(maxRunning, running); seen.push(id); await new Promise((r) => setTimeout(r, ms)); running--; });
    await Promise.all([job("agent-x", 15), job("agent-x", 5), job("agent-x", 1)]);
    assert.equal(maxRunning, 1);
    const errs = await Promise.all([ab.withTabLock("agent-y", () => { throw new Error("boom"); }).catch((e) => e.message), ab.withTabLock("agent-y", () => "next")]);
    assert.deepEqual(errs, ["boom", "next"], "a failed step never blocks the tab's queue");
    ab.close();
  });

  test("revoking a bee's token releases its tab; the Browser keeps a tab the user is watching", async () => {
    const { ab, sent, broadcasts } = harness();
    const a = ab.mintToken({ scope: "thread:t1", threadId: "t1", tabKey: "bee:w_a" });
    const idle = ab.mintToken({ scope: "thread:t1", threadId: "t1", tabKey: "bee:w_idle" });
    ab.approveOrigin("thread:t1", "https://example.com");
    await ab.runAction(ab.authenticate(a.token), { action: "navigate", url: "https://example.com/" });
    assert.ok(ab.revokeToken(a.id));
    const rel = sent.filter((x) => x.type === "agent_tab_release");
    assert.deepEqual(rel.map((x) => x.data), [{ tabId: beeTabId("w_a"), threadId: "t1" }]);
    assert.ok(broadcasts.some((x) => x.type === "agent_browser_active" && x.data.active === false && x.data.tabId === beeTabId("w_a")), "the Watch Agent pill ends too");
    ab.revokeToken(idle.id); // never opened a page: nothing to release
    assert.equal(sent.filter((x) => x.type === "agent_tab_release").length, 1);

    // Browser side: unviewed -> close; in front / watched / pinned -> keep (agent lock cleared by the panel)
    const watched = beeTabId("w_watch"); const unviewed = beeTabId("w_a"); const pinned = beeTabId("w_pin");
    let s = T.createTabsState({});
    const userTab = s.activeId;
    for (const id of [watched, unviewed, pinned]) s = T.addTab(s, { agentId: id, url: "https://example.com/", activate: false, lastActiveAt: 1 });
    s = T.togglePinTab(s, pinned);
    assert.equal(T.agentTabReleaseDecision(s, unviewed), "close");
    assert.equal(T.agentTabReleaseDecision(s, pinned), "keep");
    assert.equal(T.agentTabReleaseDecision(s, watched, { watchedIds: new Set([watched]) }), "keep", "a tab opened via Watch Agent stays");
    const front = T.setActiveTab(s, watched);
    assert.equal(T.agentTabReleaseDecision(front, watched), "keep", "the tab the user is looking at right now stays");
    assert.equal(T.agentTabReleaseDecision(s, userTab), "none", "user tabs are never agent-released");
    const closed = T.closeAgentTabs(s, [unviewed]);
    assert.equal(T.tabById(closed, unviewed), null);
    assert.deepEqual(closed.closed, s.closed, "released agent tabs never pollute Reopen closed tab");
    assert.equal(T.closeAgentTabs(s, [userTab]), s, "closeAgentTabs never touches a user tab");
    ab.close();
  });

  test("idle, unviewed agent tabs are capped so none leak indefinitely", () => {
    let s = T.createTabsState({});
    const ids = Array.from({ length: T.MAX_IDLE_AGENT_TABS + 3 }, (_, i) => beeTabId(`w_${i}`));
    ids.forEach((id, i) => { s = T.addTab(s, { agentId: id, url: "https://example.com/", activate: false, lastActiveAt: 100 + i }); });
    const owned = new Set([ids[0]]); // a bee still drives the oldest one
    const extra = T.pickExcessIdleAgentTabs(s, owned, { watchedIds: new Set([ids[1]]) });
    assert.deepEqual(extra, ids.slice(2, 3), "only the oldest idle, unowned, unwatched tabs beyond the cap close");
    assert.ok(!extra.includes(ids[0]) && !extra.includes(ids[1]));
    assert.deepEqual(T.pickExcessIdleAgentTabs(s, new Set(ids)), []);
  });

  test("the server request timeout strictly exceeds the native step budget", () => {
    assert.equal(NATIVE_STEP_BUDGET_MS, NATIVE_LOAD_MS + NATIVE_SETTLE_MS + NATIVE_SNAPSHOT_MS + NATIVE_SHOT_MS);
    assert.equal(NATIVE_STEP_BUDGET_MS, 25_900);
    assert.ok(DEFAULT_REQUEST_TIMEOUT_MS > NATIVE_STEP_BUDGET_MS, `${DEFAULT_REQUEST_TIMEOUT_MS} > ${NATIVE_STEP_BUDGET_MS}`);
    const nb = read("src-tauri/src/native_browser.rs");
    assert.match(nb, /const AGENT_LOAD_TIMEOUT: Duration = Duration::from_secs\(15\);/);
    assert.match(nb, /const AGENT_SHOT_TIMEOUT: Duration = Duration::from_millis\(2500\);/);
  });

  test("each bee run carries its own bee:<workerId> tab key end to end", () => {
    assert.match(read("server/orchestrator.mjs"), /browserTabKey: `bee:\$\{workerId\}`/);
    assert.match(read("server/runners.mjs"), /mintRunBrowserEnv\(\{ scope: browserScope, label: provider\.label \|\| provider\.id, tabKey: browserTabKey \}\)/);
    assert.match(read("server/index.mjs"), /agentBrowser\.mintToken\(\{ scope, threadId: [^}]*label, tabKey \}\)/);
    assert.match(read("web/app.js"), /on\("agent_tab_release", \(d\) => \{ try \{ browserPanel\.releaseAgentTab\(d\?\.tabId\);/);
  });
});

describe("M9 capability picker thread pinning", () => {
  test("capPickTarget keeps the original thread across a thread switch and refuses a gone thread", () => {
    const threads = [{ id: "t_orig" }, { id: "t_new" }];
    const p = { threadId: "t_orig", payload: { text: "hi" } };
    // the user switched to t_new while the picker was awaiting a choice
    assert.deepEqual(capPickTarget(p, { currentThreadId: "t_new", threads }), { threadId: "t_orig", ok: true, switched: true, reason: "" });
    assert.deepEqual(capPickTarget(p, { currentThreadId: "t_orig", threads }), { threadId: "t_orig", ok: true, switched: false, reason: "" });
    const gone = capPickTarget(p, { currentThreadId: "t_new", threads: [{ id: "t_new" }] });
    assert.equal(gone.ok, false); assert.equal(gone.threadId, "t_orig"); assert.equal(gone.reason, "thread-gone");
    assert.equal(capPickTarget({}, { currentThreadId: "t_new", threads }).ok, false, "never falls back to the focused thread");
  });

  test("app.js pins the thread BEFORE the awaits and resends only to it", () => {
    const app = read("web/app.js");
    const send = app.slice(app.indexOf("async function sendInner("), app.indexOf("function composerAfterSend("));
    assert.ok(send.indexOf("const sendThreadId = S.threadId;") < send.indexOf("await api(`/api/threads/${sendThreadId}/message`"));
    assert.match(send, /openCapPicker\(\{ threadId: sendThreadId,/);
    const res = app.slice(app.indexOf("async function resolveCapPicker("), app.indexOf("$(\"#capPick\").addEventListener"));
    assert.match(res, /capPickTarget\(p, \{ currentThreadId: S\.threadId/);
    assert.match(res, /await api\(`\/api\/threads\/\$\{origThreadId\}\/message`/);
    assert.doesNotMatch(res, /\/api\/threads\/\$\{S\.threadId\}/);
    assert.match(res, /afterSent\(sent, p\.attachments, \{ threadId: origThreadId/);
  });
});

/** A minimal orchestrator `this` around one project / thread with a scripted planned.md. */
function planHarness({ waves = [{ title: "Wave 1", done: 0, total: 2 }], busy = false, card = null } = {}) {
  let run = null; const notices = []; const submitted = [];
  const thread = { id: "t1", projectId: "p1", updatedAt: 1 };
  const self = Object.create(Orchestrator.prototype);
  Object.assign(self, {
    updateHold: false,
    quotaPaused: new Set(),
    store: {
      state: { activeProjectId: "p1", threads: [thread] },
      getProject: (id) => (id === "p1" ? { id: "p1" } : null),
      getProtocol: () => "normal",
      getPlanRun: () => run,
      planRunForThread: (tid) => (run && run.threadId === tid ? run : null),
      setPlanRun: (_pid, next) => { run = next ? { ...next } : null; return run; },
      getThread: (id) => (id === "t1" ? thread : null),
      addThread: () => thread,
      addMessage: (_tid, m) => notices.push(m),
      getMessages: () => self._messages || [],
      updateMessageMeta: (_tid, id, meta) => { const m = (self._messages || []).find((x) => x.id === id); if (m) m.meta = { ...m.meta, ...meta }; },
    },
    planWaves: () => waves.map((w) => ({ ...w })),
    pendingCard: () => card,
    isThreadBusy: () => busy,
    hasQueued: () => false,
    activeWorkerCount: () => 0,
    submitMessage: (tid, msg) => { submitted.push({ tid, msg }); return { queued: false }; },
    emit: () => {}, notifyPermission: () => {}, emitQueue: () => {}, drainQueue: () => {},
    hasPendingPermissions: () => false, hasPendingQuestions: () => false,
  });
  return { self, get run() { return run; }, notices, submitted, setBusy(v) { busy = v; }, setCard(v) { card = v; } };
}

describe("M7 / M8 Start Work lifecycle", () => {
  test("Start Work armed while an unrelated turn is busy does NOT burn attemptsOnWave", () => {
    const h = planHarness({ busy: true });
    const out = h.self.startPlanRun({ projectId: "p1" });
    assert.equal(out.armed, true);
    assert.equal(h.run.attemptsOnWave, 0, "no wave pass dispatched yet");
    assert.equal(h.submitted.length, 0);
    h.setBusy(false);
    // the UNRELATED turn ends (even with an error of its own): pass #1 starts cleanly
    const adv = h.self.advancePlanRun("t1", { turn: {}, result: { ok: false, error: "unrelated failure" } });
    assert.equal(adv.action, "dispatched");
    assert.equal(adv.attempt, 1);
    assert.equal(h.run.attemptsOnWave, 1);
    assert.equal(h.run.status, "running");
    assert.match(h.submitted[0].msg.text, /attempt|Wave 1/i);
    // the real wave turn then ends without progress: that is attempt #2 (the counting is unchanged)
    const again = h.self.advancePlanRun("t1", { turn: {}, result: { ok: true } });
    assert.equal(again.attempt, 2);
  });

  test("an immediately dispatched Start counts its own pass as attempt #1", () => {
    const h = planHarness();
    const out = h.self.startPlanRun({ projectId: "p1" });
    assert.equal(out.started, true);
    assert.equal(h.run.attemptsOnWave, 1);
    assert.equal(h.submitted.length, 1);
  });

  test("denying a permission card never leaves planRun stuck in \"waiting\"", async () => {
    const h = planHarness({ card: "permission" });
    h.self.startPlanRun({ projectId: "p1" });
    assert.equal(h.run.status, "waiting");
    h.self._messages = [{ id: "m1", meta: { permission: { kind: "web_search", status: "pending" } } }];
    h.setCard(null); // the denied card was the last one
    const res = await h.self.respondPermission("t1", "m1", "deny");
    assert.equal(res.status, "denied");
    assert.notEqual(h.run.status, "waiting");
    assert.equal(h.run.status, "stopped");
    assert.equal(h.run.active, false);
    assert.match(h.run.reason, /permission denied/);
    assert.ok(h.notices.some((m) => /denied the web search permission card/.test(m.text)), "a clear chat notice explains it");
    assert.equal(res.planRun.status, "stopped");
  });

  test("a denial while another card still waits keeps the run waiting for THAT card", async () => {
    const h = planHarness({ card: "permission" });
    h.self.startPlanRun({ projectId: "p1" });
    h.self._messages = [{ id: "m1", meta: { permission: { kind: "web_search", status: "pending" } } }];
    const res = await h.self.respondPermission("t1", "m1", "deny");
    assert.equal(res.planRun, undefined);
    assert.equal(h.run.status, "waiting");
  });
});

describe("M12 voice level idle suspend", () => {
  test("reset() schedules the idle AudioContext suspend; a new tap cancels it", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let suspended = 0;
    const node = () => ({ connect() {}, disconnect() {}, fftSize: 512, getByteTimeDomainData() {} });
    const ctx = { state: "running", destination: {}, resume: async () => {}, suspend: async () => { suspended++; ctx.state = "suspended"; },
      createAnalyser: node, createMediaElementSource: node, createMediaStreamSource: node };
    const meter = createOutputLevelMeter({ makeContext: () => ctx, now: () => 0 });
    assert.ok(meter.tapElement({}));
    meter.reset(); // Stop: drops the sentence tap
    assert.equal(meter.tapCount, 0);
    t.mock.timers.tick(IDLE_SUSPEND_MS + 1);
    assert.equal(suspended, 1, "the idle AudioContext is suspended after Stop");
    await new Promise((r) => setImmediate(r)); // v2.4.3: the in-flight suspend() settles before the context is reused

    ctx.state = "running"; suspended = 0;
    meter.tapElement({});
    meter.reset();
    meter.tapElement({}); // a new sentence right after Stop clears the pending suspend
    t.mock.timers.tick(IDLE_SUSPEND_MS + 1);
    assert.equal(suspended, 0, "never suspend under a live tap");
  });
});

describe("M6 Volume Mixer same-device anchor recovery", () => {
  test("audio_branding.rs reopens a disconnected anchor on the same device (unit test runs under cargo test)", () => {
    const rs = read("src-tauri/src/audio_branding.rs");
    assert.match(rs, /fn same_device_anchor_reopens_after_disconnect_with_backoff_and_cap\(\)/);
    assert.match(rs, /Msg::Forget\(key\) => brander\.forget_and_recover\(&key\)/);
    assert.match(rs, /AnchorStep::ReopenMissing => \{\}/);
    assert.doesNotMatch(rs, /id == self\.anchor_device && self\.anchors\.len\(\) == ANCHOR_KINDS\.len\(\)/);
  });
});
