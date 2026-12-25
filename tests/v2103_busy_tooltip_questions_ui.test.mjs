// v2.10.3 in real headless Chrome (HST-13, MNU-12, WRK-27 client side):
//  1. the finished / paused Studio card hides for every kind of running work and comes back once, without a flash
//  2. no tooltip text ever leaves its dark box, and the box stays inside the window, also in small windows
//  3. a question box the user types in is never replaced, moved or blurred by a newer question, in the main chat and in
//     a split pane, also while an earlier answer is being changed
// Synthetic data and a fake runner only.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { choiceRevision, pendingChoiceCards } from "../web/render_utils.js";
import { placeTipY } from "../web/usage_chart.js";
import * as runners from "../server/runners.mjs";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const LONG = `C:/Work/projects/${"a_very_long_folder_name_without_any_break_".repeat(6)}/final_render_output_0001.png`;

// ------------------------------------------------------------------ the real functions of web/app.js, without a page
const APP = fs.readFileSync(new URL("../web/app.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const cut = (from, to) => { const a = APP.indexOf(from); const b = APP.indexOf(to, a); assert.ok(a >= 0 && b > a, `${from} … ${to}`); return APP.slice(a, b); };
describe("busy state (web/app.js)", () => {
  function lab() {
    const S = { threadId: "t", busy: new Set(), thinking: new Map(), thinkingSince: new Map(), activity: new Map(), st: { workers: [] } };
    const timers = new Map(); let n = 0; const drawn = [];
    const src = `${cut("function setThinking(", "// ---- v1.2.5 Edit & Resend")}\n${cut("function threadIsBusy(", "function renderStopButton() {")}\nreturn { setThinking, clearThinking, noteThinking, setThreadBusy, syncBusyFrom, threadIsBusy, isNewestTurnFact, ask: () => ++busySeq };`;
    const f = new Function("S", "renderChat", "renderQueue", "renderChatPanes", "renderStopButton", "renderProtocol", "setTimeout", "clearTimeout", src)(S, () => drawn.push("chat"), () => {}, () => drawn.push("panes"), () => {}, () => {}, (fn) => { timers.set(++n, fn); return n; }, (id) => timers.delete(id));
    return { S, drawn, timers, ...f, tick: () => { for (const [id, fn] of [...timers]) { timers.delete(id); fn(); } } };
  }
  test("busy counts and draws at once; idle settles first, then clears and draws once", () => {
    const l = lab(); l.setThreadBusy("t", true); assert.equal(l.threadIsBusy("t"), true); assert.deepEqual(l.drawn, ["chat"]);
    l.setThreadBusy("t", true); assert.equal(l.drawn.length, 1, "no redraw without a flip");
    l.setThreadBusy("t", false); l.setThreadBusy("t", false); assert.equal(l.threadIsBusy("t"), true); assert.equal(l.timers.size, 1);
    l.tick(); assert.equal(l.threadIsBusy("t"), false); assert.deepEqual(l.drawn, ["chat", "chat"]);
    l.setThreadBusy("t", true); l.setThreadBusy("t", false); l.setThreadBusy("t", true); l.tick(); assert.equal(l.threadIsBusy("t"), true, "the next turn cancels the pending idle");
    l.setThreadBusy("other", true); assert.equal(l.drawn.at(-1), "panes");
  });
  test("Stop is idle at once, and a snapshot from before the click cannot bring the turn back", () => {
    const l = lab(); l.setThreadBusy("t", true); l.setThinking("t", "queen"); l.setThreadBusy("t", false); const old = l.ask();
    l.clearThinking("t"); l.setThreadBusy("t", false, { now: true });
    assert.equal(l.threadIsBusy("t"), false); assert.equal(l.timers.size, 0, "no timer left behind");
    l.syncBusyFrom(["t"], old); assert.equal(l.threadIsBusy("t"), false);
    l.syncBusyFrom(["t"], l.ask()); assert.equal(l.threadIsBusy("t"), true, "a later snapshot is believed");
  });
  test("Regenerate: an older idle snapshot or an old idle timer cannot erase the new turn", () => {
    const l = lab(); l.setThreadBusy("t", true); l.setThreadBusy("t", false); const old = l.ask();
    l.setThreadBusy("t", true); l.setThinking("t", "thinking");
    l.syncBusyFrom([], old); l.tick(); assert.equal(l.S.busy.has("t"), true); assert.equal(l.S.thinking.get("t"), "thinking");
  });
  test("a thinking indicator that outlived its turn ends with the next idle snapshot, a fresh one never does", () => {
    const l = lab(); l.setThinking("t", "queen"); l.setThreadBusy("t", true); l.setThreadBusy("t", false); l.tick(); // the final thinking and idle events were lost, a "queue" event cleared the turn
    assert.equal(l.threadIsBusy("t"), true, "stuck"); l.syncBusyFrom([], l.ask()); assert.equal(l.threadIsBusy("t"), false);
    const old = l.ask(); l.noteThinking("t", "review"); l.syncBusyFrom([], old); assert.equal(l.S.thinking.get("t"), "review");
    l.syncBusyFrom(null, l.ask()); assert.equal(l.S.thinking.get("t"), "review", "an unreadable list changes nothing");
  });
  test("snapshots and queue answers share one order", () => {
    const l = lab(); const queue = l.ask(); const snap = l.ask(); l.syncBusyFrom(["t"], snap);
    assert.equal(l.isNewestTurnFact("t", queue), false, "an older queue answer (idle) loses against the newer snapshot (busy)");
    assert.equal(l.isNewestTurnFact("never seen", queue), false, "the snapshot spoke for every thread");
    const queue2 = l.ask(); const snap2 = l.ask(); l.setThreadBusy("t", true, { since: snap2 }); l.syncBusyFrom([], queue2); l.tick(); assert.equal(l.threadIsBusy("t"), true);
  });
});

describe("settled cards (web/app.js)", () => {
  const card = (answer, resolvedAt) => ({ id: "m", meta: { questions: answer ? { status: "answered", items: [{}], summary: answer, resolvedAt } : { status: "pending", items: [{}] } } });
  function lab(first) {
    const S = { st: { messages: { t: [first] } } };
    const src = `let busySeq = 0;\n${cut("const settledChoices = new Map();", "function getChoiceDraft(")}\nreturn { settledChoices, keepSettledChoices, isOldChoice, settleChoice, rememberChoice, ask: () => ++busySeq };`;
    return { S, ...new Function("S", "choiceRevision", src)(S, choiceRevision), shown: (list = S.st.messages) => list.t[0].meta.questions.summary || list.t[0].meta.questions.status };
  }
  test("a changed answer shows at once, and neither an older snapshot nor an older event brings the first one back", () => {
    const l = lab(card("A", 100)); const before = l.ask();
    l.settleChoice("t", "m", { status: "answered", summary: "B", resolvedAt: 200 }); assert.equal(l.shown(), "B");
    for (const old of [card(null), card("A", 100)]) { const messages = { t: [old] }; l.keepSettledChoices(messages, before); assert.equal(l.shown(messages), "B"); assert.equal(l.isOldChoice("t", "m", card(null).meta.questions), true); }
    assert.equal(l.isOldChoice("t", "m", card("A", 100).meta.questions), true); assert.equal(l.isOldChoice("t", "m", card("B", 200).meta.questions), false); assert.equal(l.isOldChoice("t", "m", card("C", 300).meta.questions), false);
    const newer = { t: [card("C", 300)] }; l.keepSettledChoices(newer, l.ask()); assert.equal(l.shown(newer), "C", "a change made elsewhere wins");
    l.settleChoice("t", "m", { status: "answered", summary: "A", resolvedAt: 100 }); assert.equal(l.shown(), "B", "the event was faster than the answer of the click");
  });
  test("an entry is forgotten only by a snapshot that was requested after the click, and not while the thread still loads", () => {
    const l = lab(card(null)); const before = l.ask(); l.settleChoice("t", "m", { status: "answered", summary: "A", resolvedAt: 100 });
    l.keepSettledChoices({ t: [card("A", 100)] }, before); assert.equal(l.settledChoices.size, 1);
    l.S.threadLoads = new Map([["t", {}]]); l.keepSettledChoices({ t: [card("A", 100)] }, l.ask()); assert.equal(l.settledChoices.size, 1);
    l.S.threadLoads.clear(); l.keepSettledChoices({ t: [card("A", 100)] }, l.ask()); assert.equal(l.settledChoices.size, 0);
    assert.equal(l.isOldChoice("t", "m", card(null).meta.questions), true, "the card on screen still protects itself");
    for (let i = 0; i < 500; i++) l.rememberChoice("gone", `x${i}`, card("A", 1).meta.questions);
    l.keepSettledChoices({}, l.ask()); assert.equal(l.settledChoices.size, 0, "deleted chats leave nothing behind");
  });
  test("a click on a waiting question says where it stands, and what to finish first", () => {
    const S = { st: { messages: { t: ["a", "b", "c", "d"].map((id) => ({ id, role: "system", meta: { questions: { status: "pending", items: [{}] } } })) } } };
    const text = new Function("S", "pendingChoiceCards", `${cut("function queuedChoiceText(", "function expandChoiceDockFor(")}\nreturn queuedChoiceText;`)(S, pendingChoiceCards);
    assert.match(text("t", "b", false), /next in line — answer or dismiss the current/); assert.match(text("t", "d", false), /#3 in queue — answer or dismiss/);
    assert.match(text("t", "a", true), /next in line/); assert.match(text("t", "c", true), /#3 in queue/); assert.doesNotMatch(text("t", "c", true), /dismiss/);
  });
});

test("the Live Usage tooltip goes above, else below, else is cut at the roomier side, and never leaves its pane", () => {
  assert.deepEqual(placeTipY({ top: 100, bottom: 114, tipH: 40, hi: 200 }), { top: 54, maxH: 0 });
  assert.deepEqual(placeTipY({ top: 10, bottom: 24, tipH: 40, hi: 200 }), { top: 30, maxH: 0 });
  assert.deepEqual(placeTipY({ top: 40, bottom: 54, tipH: 90, hi: 90 }), { top: 0, maxH: 34 });
  assert.deepEqual(placeTipY({ top: 10, bottom: 24, tipH: 90, hi: 90 }), { top: 30, maxH: 60 });
  for (let top = -30; top < 80; top += 7) for (const tipH of [21, 60, 300]) for (const hi of [10, 40, 90]) for (const lo of [0, 5]) { const p = placeTipY({ top, bottom: top + 12, tipH, lo, hi }); assert.ok(p.top >= lo - 1 && p.top + (p.maxH || tipH) <= hi + 1, JSON.stringify({ top, tipH, lo, hi, p })); }
});

describe("v2.10.3 real headless Chrome", { skip: findBrowser() ? false : "no Chrome / Edge found", timeout: 240_000 }, () => {
  let demo; let page; let store; let orch; let job;
  const ev = (s) => page.evaluate(s);
  const quiet = () => ({ ok: true, code: 0, text: "REPLY_TO_USER:\nok\nDISPATCH_PLAN:\n[]", steps: [] });
  before(async () => {
    demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app"] }, serverOptions: { requireAuth: true, runners: { ...runners, startRun: () => ({ runId: "fake", pid: null, promise: Promise.resolve(quiet()) }), stopRun: async () => ({ ok: true }) } } });
    ({ store, orchestrator: orch } = demo.app);
    for (const w of store.state.workers) if (["working", "queued", "starting"].includes(w.status)) store.upsertWorker({ id: w.id, status: "done", endedAt: Date.now() });
    store.setStudioSummaryProvider(() => (job ? { enabled: true, workspace: "isolated_worktrees", departments: [], activeJob: job } : null));
    page = await openCdpPage(`${demo.url}/?noReveal=1#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1360, height: 860 });
  });
  after(async () => { await page?.close(); try { await demo?.close(); } catch { /* closed */ } await rmDirRetry(demo?.dataDir); });

  const thread = (title) => { const id = store.addThread({ title, projectId: demo.projectId }).id; store.addMessage(id, { role: "user", text: `Hello ${title}` }); return id; };
  const ask = (tid, question, options = ["Red", "Blue"]) => orch.offerQuestions(tid, [{ question, multiSelect: false, options }]);
  const key = async (k, code, text = "") => { await page.S("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", key: k, windowsVirtualKeyCode: code, ...(text ? { text } : {}) }); await page.S("Input.dispatchKeyEvent", { type: "keyUp", key: k, windowsVirtualKeyCode: code }); };
  const type = (text) => page.S("Input.insertText", { text });
  const box = (dock = "#choiceDock") => ev(`(() => { const d = document.querySelector(${JSON.stringify(dock)}); const i = d.querySelector(".choice-other"); const b = d.querySelector("[data-choice-queue-badge]"); return { card: d.querySelector("[data-choice-card]")?.dataset.choiceCard || null, val: i?.value, focused: document.activeElement === i, mark: Boolean(i?.__mine), caret: i?.selectionStart, badge: b && !b.hidden ? b.textContent : "", reopen: Boolean(d.querySelector("[data-choice-reopen]")) }; })()`);
  const startTyping = async (text, dock = "#choiceDock") => { await ev(`(() => { const i = document.querySelector(${JSON.stringify(`${dock} .choice-other`)}); i.__mine = true; i.focus(); return true; })()`); await type(text); };
  const splitPane = async (tid) => { assert.equal(await ev(`window.__hmd.dock.move("chat:${tid}", "chat", "right")`), true); const sel = `.chatpane[data-chat-thread="${tid}"]`; await page.waitFor(`!!document.querySelector('${sel}')`, 4000); return sel; };
  const closePane = (tid) => ev(`window.__hmd.dock.apply({ kind: "hidePanel", panel: "chat:${tid}" }, { chip: null }); true`);

  describe("Studio card", () => {
    const finished = `/Studio job finished/.test(document.getElementById("chatList").textContent)`;
    const paused = `/Studio job paused/.test(document.getElementById("chatList").textContent)`;
    let tid;
    before(async () => {
      tid = thread("Studio chat");
      store.state.projects.find((p) => p.id === demo.projectId).studio = { enabled: true };
      job = { id: "job_1", threadId: tid, status: "done", workspace: "isolated_worktrees", pollenDone: 1, pollenTotal: 1, launchesUsed: 1, launchesMax: 24, waxSeal: { status: "passed" } };
      await page.openThread(tid);
      await page.waitFor(finished, 6000);
    });
    after(() => { job = null; });

    test("hides while Queen Bee's turn runs, a bee waits or works, and comes back", async () => {
      orch.markBusy(tid, 1); await page.waitFor(`!${finished}`, 3000);
      orch.markBusy(tid, -1); await page.waitFor(finished, 3000);
      for (const status of ["queued", "starting", "working"]) {
        store.upsertWorker({ id: "bee_1", threadId: tid, role: "worker", status, task: "build", startedAt: Date.now() }); demo.app.broadcast("worker", { id: "bee_1", threadId: tid, status });
        await page.waitFor(`!${finished}`, 3000);
      }
      store.upsertWorker({ id: "bee_1", status: "done", endedAt: Date.now() }); demo.app.broadcast("worker", { id: "bee_1", threadId: tid, status: "done" });
      await page.waitFor(finished, 3000);
    });

    test("a page reload in the middle of a turn, between two runs, never shows the card", async () => {
      orch.markBusy(tid, 1);
      await page.openThread(tid);
      await sleep(400);
      assert.equal(await ev(finished), false, "the server says the turn is live, no bee record does");
      orch.markBusy(tid, -1); await page.waitFor(finished, 3000);
    });

    test("a missed end-of-turn event cannot hide the card for good: the next state refresh corrects it", async () => {
      demo.app.broadcast("queen_busy", { threadId: tid, busy: true }); await page.waitFor(`!${finished}`, 3000);
      await sleep(200); demo.app.broadcast("state", {});
      await page.waitFor(finished, 3000);
    });

    test("a stuck thinking indicator cannot hide the card either, and Stop shows it at once", async () => {
      demo.app.broadcast("queen_busy", { threadId: tid, busy: true }); demo.app.broadcast("orchestrator", { threadId: tid, phase: "queen" }); demo.app.broadcast("queue", { threadId: tid, busy: false, items: [] });
      await sleep(250); assert.equal(await ev(`!!document.querySelector("#chatList [data-typing]")`), true, "her last events were lost");
      demo.app.broadcast("state", {}); await page.waitFor(finished, 3000); assert.equal(await ev(`!!document.querySelector("#chatList [data-typing]")`), false);
      demo.app.broadcast("queen_busy", { threadId: tid, busy: true }); demo.app.broadcast("orchestrator", { threadId: tid, phase: "queen" }); await page.waitFor(`!${finished}`, 3000);
      await ev(`document.getElementById("btnStop").click(); true`); await page.waitFor(finished, 3000);
    });

    test("one turn handing over to the next queued message does not flash the card", async () => {
      orch.markBusy(tid, 1); await page.waitFor(`!${finished}`, 3000); await sleep(300);
      await ev(`(() => { window.__flash = 0; const l = document.getElementById("chatList"); window.__mo = new MutationObserver(() => { if (/Studio job finished/.test(l.textContent)) window.__flash++; }); window.__mo.observe(l, { childList: true, subtree: true }); return true; })()`);
      for (let i = 0; i < 6; i++) { orch.markBusy(tid, -1); orch.markBusy(tid, 1); await sleep(40); }
      await sleep(300);
      assert.equal(await ev(`window.__mo.disconnect(); window.__flash`), 0);
      orch.markBusy(tid, -1); await page.waitFor(finished, 3000);
    });

    test("the paused card follows the same rule", async () => {
      job = { ...job, status: "paused_on_restart" }; demo.app.broadcast("state", {}); await page.waitFor(paused, 3000);
      orch.markBusy(tid, 1); await page.waitFor(`!${paused}`, 3000);
      orch.markBusy(tid, -1); await page.waitFor(paused, 3000);
      job = { ...job, status: "done" };
    });

    test("a split pane never holds a stale card and shows the live indicator of its own chat", async () => {
      const other = thread("Beside"); await page.openThread(other); const sel = await splitPane(tid);
      orch.markBusy(tid, 1); demo.app.broadcast("orchestrator", { threadId: tid, phase: "queen" });
      await page.waitFor(`!!document.querySelector('${sel} [data-typing]')`, 3000);
      assert.equal(await ev(`document.querySelectorAll('${sel} .hs-card').length`), 0);
      orch.markBusy(tid, -1); await page.waitFor(`!document.querySelector('${sel} [data-typing]')`, 3000);
      await closePane(tid);
    });
  });

  describe("tooltips", () => {
    const measure = async (style, tipText, cls = "") => {
      await ev(`(() => { document.getElementById("tipProbe")?.remove(); const h = document.createElement("div"); h.className = ${JSON.stringify(cls)}; h.id = "tipProbe"; h.style.cssText = "position:fixed;z-index:5000;" + ${JSON.stringify(style)}; h.dataset.tip = ${JSON.stringify(tipText)}; document.body.append(h); h.dispatchEvent(new PointerEvent("pointerover", { bubbles: true })); return true; })()`);
      return ev(`(() => { const t = document.getElementById("tooltip"); const r = t.getBoundingClientRect(); const h = document.getElementById("tipProbe").getBoundingClientRect(); const g = document.createRange(); g.selectNodeContents(t); const x = [...g.getClientRects()]; const hit = r.left < h.right && r.right > h.left && r.top < h.bottom && r.bottom > h.top; const out = { shown: !t.hidden, l: r.left, t: r.top, r: r.right, b: r.bottom, W: innerWidth, H: innerHeight, textR: Math.max(...x.map((c) => c.right)), textB: Math.max(...x.map((c) => c.bottom)), clip: getComputedStyle(t).overflowY, hit }; document.getElementById("tipProbe").remove(); return out; })()`);
    };
    const fits = (m, what) => {
      assert.equal(m.shown, true, what);
      assert.ok(m.l >= 0 && m.t >= 0 && m.r <= m.W + 0.5 && m.b <= m.H + 0.5, `${what}: box inside the window ${JSON.stringify(m)}`);
      assert.ok(m.textR <= m.r + 0.5 && (m.clip === "hidden" || m.textB <= m.b + 0.5), `${what}: text inside the box ${JSON.stringify(m)}`);
      assert.equal(m.hit, false, `${what}: the hovered control stays free ${JSON.stringify(m)}`);
    };
    test("long paths stay in the box at every edge, in wide, narrow and very low windows", async () => {
      for (const [w, h] of [[1360, 860], [420, 700], [240, 500], [900, 180]]) {
        await page.S("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: false }); await sleep(150);
        for (const [name, css] of Object.entries({ "top left": "left:0;top:0", "top right": "right:0;top:0", "bottom left": "left:0;bottom:0", "bottom right": "right:0;bottom:0", middle: "left:45%;top:45%" }))
          for (const text of [LONG, `Open file · ${LONG}`, "Copy code", "word ".repeat(400)]) fits(await measure(`${css};width:60px;height:20px`, text), `${w}x${h} ${name} ${text.length}`);
      }
      await page.S("Emulation.setDeviceMetricsOverride", { width: 1360, height: 860, deviceScaleFactor: 1, mobile: false }); await sleep(150);
    });
    test("a control as tall as the window still gets a tooltip that ends inside the window", async () => {
      for (const h of [860, 180]) {
        await page.S("Emulation.setDeviceMetricsOverride", { width: 900, height: h, deviceScaleFactor: 1, mobile: false }); await sleep(150);
        const m = await measure("left:40px;top:0;width:60px;height:100vh", "word ".repeat(4000));
        assert.ok(m.t >= 0 && m.b <= m.H + 0.5 && m.clip === "hidden", JSON.stringify(m));
      }
      await page.S("Emulation.setDeviceMetricsOverride", { width: 1360, height: 860, deviceScaleFactor: 1, mobile: false }); await sleep(150);
    });
    test("the real Live Usage tooltip stays inside a short pane", async () => {
      await page.waitFor(`!!document.querySelector("#usage [data-u]")`, 8000);
      for (const h of [400, 120, 60, 36]) {
        const all = await ev(`(() => { const root = document.getElementById("usage"); const pane = root.closest(".dock-body"); const old = pane.style.cssText; pane.style.cssText += ";flex:none;height:${h}px;max-height:${h}px"; const out = [];
          for (const t of root.querySelectorAll("[data-u]")) { if (!t.getClientRects().length) continue; t.scrollIntoView({ block: "nearest" }); const c = t.getBoundingClientRect(); t.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, clientX: c.left + 5, clientY: c.top + 2 })); const tip = document.getElementById("uTip"); const r = tip.getBoundingClientRect(); const p = pane.getBoundingClientRect(); out.push({ hidden: tip.hidden, t: r.top - p.top, b: p.bottom - r.bottom, w: innerHeight - r.bottom, h: r.height }); }
          root.dispatchEvent(new PointerEvent("pointerleave")); pane.style.cssText = old; return out; })()`);
        const shown = all.filter((r) => !r.hidden); assert.ok(shown.length, `tooltips were measured at ${h}px`);
        for (const r of shown) assert.ok(r.t >= -1 && r.b >= -1 && r.w >= -1 && r.h > 0, `${h}px: ${JSON.stringify(r)}`);
      }
    });
    test("the Live Usage tooltip keeps a long unbroken label inside its own box", async () => {
      const m = await ev(`(() => { const p = document.createElement("div"); p.style.cssText = "position:fixed;left:0;top:0;width:240px;height:200px"; p.innerHTML = '<div class="u-tip" style="left:200px"></div>'; document.body.append(p); const t = p.firstElementChild; t.textContent = ${JSON.stringify("x".repeat(300))}; const r = t.getBoundingClientRect(); const g = document.createRange(); g.selectNodeContents(t); const right = Math.max(...[...g.getClientRects()].map((c) => c.right)); p.remove(); return { w: r.width, r: r.right, right }; })()`);
      assert.ok(m.w > 200 && m.w <= 240, `uses the panel width, also from a position far right ${JSON.stringify(m)}`);
      assert.ok(m.right <= m.r + 0.5, JSON.stringify(m));
    });
  });

  describe("question boxes", () => {
    test("typing in the main chat: a newer question only raises the counter, through every kind of redraw", async () => {
      const tid = thread("Typing main"); const q1 = ask(tid, "First?"); await page.openThread(tid);
      await startTyping("half a senten");
      const q2 = ask(tid, "Second?"); await page.waitFor(`document.querySelector("#choiceDock [data-choice-queue-badge]")?.textContent === "+1 queued"`, 3000);
      ask(tid, "Third?"); store.addMessage(tid, { role: "system", text: "note" }); orch.markBusy(tid, 1); orch.markBusy(tid, -1); demo.app.broadcast("state", {});
      await page.waitFor(`document.querySelector("#choiceDock [data-choice-queue-badge]")?.textContent === "+2 queued"`, 3000);
      await sleep(400); await type("ce");
      assert.deepEqual(await box(), { card: q1.id, val: "half a sentence", focused: true, mark: true, caret: 15, badge: "+2 queued", reopen: false });
      // a click on the row of a later question keeps the order and puts the cursor back into the text
      await ev(`document.querySelector('#chatList [data-choice-status="${q2.id}"]').click(); true`); await sleep(100);
      const b = await box(); assert.equal(b.card, q1.id); assert.equal(b.val, "half a sentence"); assert.equal(b.focused, true);
      assert.match(await ev(`document.getElementById("toast").textContent`), /next in line/);
      // Enter sends the first answer; the second box is ready for the keyboard and starts empty
      await key("Enter", 13, "\r"); await page.waitFor(`document.querySelector("#choiceDock [data-choice-card]")?.dataset.choiceCard === "${q2.id}"`, 4000); await sleep(300);
      const next = await box(); assert.equal(next.val, ""); assert.equal(next.badge, "+1 queued");
      assert.equal(await ev(`document.getElementById("choiceDock").contains(document.activeElement)`), true, "1-9 work at once in the next box");
      await key("2", 50, "2"); assert.equal(await ev(`document.querySelector("#choiceDock .choice-opt.selected")?.dataset.choiceOpt`), "Blue");
      await key("Escape", 27); assert.equal(await ev(`document.querySelector("#choiceDock .choice-panel.is-collapsed [data-choice-queue-badge]").textContent`), "+1 queued");
      assert.deepEqual(store.getMessages(tid).filter((m) => m.meta?.fromChoiceCard).map((m) => m.text), ["half a sentence"]);
    });

    test("an answered card never comes back, even when an older state snapshot lands late", async () => {
      const tid = thread("Late state"); const q1 = ask(tid, "First?"); const q2 = ask(tid, "Second?"); await page.openThread(tid);
      const stale = JSON.stringify(q1.meta.questions);
      await ev(`document.querySelector('#choiceDock [data-choice-opt="Red"]').click(); document.querySelector('#choiceDock [data-choice-submit]').click(); true`);
      await page.waitFor(`document.querySelector("#choiceDock [data-choice-card]")?.dataset.choiceCard === "${q2.id}"`, 4000);
      demo.app.broadcast("message_meta", { id: q1.id, threadId: tid, meta: { questions: JSON.parse(stale) } }); await sleep(200);
      assert.equal((await box()).card, q2.id);
    });

    test("typing in a split pane is just as safe", async () => {
      const tid = thread("Typing pane"); const q1 = ask(tid, "First?"); const other = thread("Main beside"); await page.openThread(other); const dock = `${await splitPane(tid)} .cp-choice-dock`;
      await page.waitFor(`!!document.querySelector('${dock} .choice-other')`, 4000);
      await startTyping("in the pan", dock);
      ask(tid, "Second?"); store.addMessage(other, { role: "system", text: "noise" }); demo.app.broadcast("orchestrator", { threadId: tid, phase: "queen" }); demo.app.broadcast("state", {});
      await page.waitFor(`document.querySelector('${dock} [data-choice-queue-badge]')?.textContent === "+1 queued"`, 3000); await sleep(400); await type("e");
      const b = await box(dock); assert.deepEqual([b.card, b.val, b.focused, b.mark], [q1.id, "in the pane", true, true]);
      await closePane(tid);
    });

    test("changing an earlier answer: a new question waits, and the change is accepted", async () => {
      const tid = thread("Changing"); const q1 = ask(tid, "First?");
      await orch.respondQuestions(tid, q1.id, { answers: [{ selected: ["Red"] }] }); await sleep(300);
      await page.openThread(tid); await ev(`document.querySelector('[data-choice-change="${q1.id}"]').click(); true`); await page.waitFor(`!!document.querySelector('#choiceDock [data-choice-reopen="1"]')`, 3000);
      await startTyping("gree");
      await ev(`document.querySelector('[data-choice-change="${q1.id}"]').click(); true`); await sleep(100);
      assert.deepEqual([(await box()).val, (await box()).focused], ["gree", true], "a second click on Change answer keeps the text");
      const q2 = ask(tid, "Second?"); demo.app.broadcast("state", {}); await page.waitFor(`document.querySelector("#choiceDock [data-choice-queue-badge]")?.textContent === "+1 queued"`, 3000); await sleep(400); await type("n");
      const b = await box(); assert.deepEqual([b.card, b.val, b.focused, b.mark, b.reopen], [q1.id, "green", true, true, true]);
      await key("Enter", 13, "\r"); await page.waitFor(`document.querySelector("#choiceDock [data-choice-card]")?.dataset.choiceCard === "${q2.id}"`, 4000);
      assert.equal(store.getMessages(tid).find((m) => m.id === q1.id).meta.questions.summary, "green");
      // an event that carries the first answer arrives late: the changed one stays on screen
      const now = store.getMessages(tid).find((m) => m.id === q1.id).meta.questions;
      demo.app.broadcast("message_meta", { id: q1.id, threadId: tid, meta: { questions: { ...now, summary: "Red", answers: [{ selected: ["Red"] }], resolvedAt: now.resolvedAt - 5 } } }); await sleep(250);
      assert.equal(await ev(`document.querySelector('[data-choice-resolved="${q1.id}"] .choice-done').textContent`), "green");
    });

    test("a second click on Change answer unfolds a folded box with its text", async () => {
      const tid = thread("Folded"); const q1 = ask(tid, "First?"); await orch.respondQuestions(tid, q1.id, { answers: [{ selected: ["Red"] }] }); await sleep(300); await page.openThread(tid);
      const change = () => ev(`document.querySelector('[data-choice-change="${q1.id}"]').click(); true`);
      await change(); await page.waitFor(`!!document.querySelector('#choiceDock [data-choice-reopen="1"]')`, 3000); await startTyping("teal");
      await ev(`document.querySelector("#choiceDock [data-choice-collapse]").click(); true`); await page.waitFor(`!!document.querySelector("#choiceDock .choice-panel.is-collapsed")`, 2000);
      await change(); await sleep(100); const b = await box(); assert.deepEqual([b.card, b.val, b.focused, b.reopen], [q1.id, "teal", true, true]);
    });

    test("text for one question never slides into the next one when the first is settled elsewhere", async () => {
      const tid = thread("Elsewhere"); const q1 = ask(tid, "First?"); const q2 = ask(tid, "Second?"); await page.openThread(tid);
      await startTyping("for the first");
      await orch.respondQuestions(tid, q1.id, { answers: [{ selected: ["Red"] }] });
      await page.waitFor(`document.querySelector("#choiceDock [data-choice-card]")?.dataset.choiceCard === "${q2.id}"`, 4000);
      await type("tail"); const b = await box(); assert.equal(b.val, ""); assert.equal(b.focused, false);
    });

    test("the page raised no errors", () => assert.deepEqual(page.errors, []));
  });
});
