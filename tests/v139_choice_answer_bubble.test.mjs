// v1.3.9 Choice-card answers show ONLY as the card's compact "✓ … [Change answer]" pill, never as a duplicate user bubble.
//  - Unit: hiddenChoiceAnswerIndexes (answered card -> hidden; missing / pending card -> visible) and groupTurns skipping
//    hidden indexes so the turn-history dots stay aligned with the visible user turns.
//  - Static: renderChat, renderPaneMsg and the turn scrubber all use the same shared helper.
//  - Headless Chrome: main chat, split chat pane, #turnScrubber alignment, Change answer resubmit, and reload.
//    The stored answer message stays in the thread (AI context / history) while the bubble is never drawn.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { hiddenChoiceAnswerIndexes, choiceCardHtml } from "../web/render_utils.js";
import { groupTurns } from "../web/turn_scrubber.js";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const card = (id, qid, status) => ({ id, role: "system", text: "Q?", meta: { questions: { id: qid, status, summary: "Plan A", items: [{ question: "Q?", options: ["Plan A", "Plan B"] }], answers: [{ question: "Q?", selected: ["Plan A"] }] } } });

describe("unit: hiddenChoiceAnswerIndexes & groupTurns", () => {
  test("hides only user answers whose card is present and answered", () => {
    const msgs = [
      { id: "u1", role: "user", text: "start" },
      { id: "q1", role: "queen", text: "question time" },
      card("c1", "qc_1", "answered"),
      { id: "a1", role: "user", text: "Plan A", meta: { fromChoiceCard: "qc_1" } },
      { id: "q2", role: "queen", text: "doing plan A" },
      { id: "a2", role: "user", text: "orphan", meta: { fromChoiceCard: "qc_gone" } },
      card("c3", "qc_3", "pending"),
      { id: "a3", role: "user", text: "early", meta: { fromChoiceCard: "qc_3" } },
      { id: "u2", role: "user", text: "normal follow-up" },
    ];
    assert.deepEqual([...hiddenChoiceAnswerIndexes(msgs)], [3]);
    assert.equal(hiddenChoiceAnswerIndexes([]).size, 0);
    assert.equal(hiddenChoiceAnswerIndexes(null).size, 0);
  });

  test("a changed answer (two answer messages for one card) hides both", () => {
    const msgs = [card("c1", "qc_1", "answered"), { role: "user", text: "A", meta: { fromChoiceCard: "qc_1" } }, { role: "queen", text: "ok" }, { role: "user", text: "B", meta: { fromChoiceCard: "qc_1", changedChoiceCard: true } }, { role: "queen", text: "ok B" }];
    assert.deepEqual([...hiddenChoiceAnswerIndexes(msgs)], [1, 3]);
  });

  test("groupTurns skips hidden indexes: the reply joins the previous visible turn, every firstMi is a drawn message", () => {
    const msgs = [
      { role: "user", text: "start" }, { role: "queen", text: "question time" }, card("c1", "qc_1", "answered"),
      { role: "user", text: "Plan A", meta: { fromChoiceCard: "qc_1" } }, { role: "queen", text: "doing plan A" },
      { role: "user", text: "next" }, { role: "queen", text: "done" },
    ];
    const hidden = hiddenChoiceAnswerIndexes(msgs);
    const turns = groupTurns(msgs, { hiddenMis: hidden });
    assert.deepEqual(turns.map((t) => t.firstMi), [0, 5]);
    assert.deepEqual(turns[0].mis, [0, 1, 2, 4]);
    for (const t of turns) assert.ok(!hidden.has(t.firstMi));
    assert.equal(groupTurns(msgs).length, 3, "without hiddenMis the answer would be its own turn");
  });

  test("the answered card pill still carries the answer and Change answer", () => {
    const html = choiceCardHtml(card("c1", "qc_1", "answered"), 2, { canChange: true });
    assert.match(html, /choice-answered/);
    assert.match(html, /Plan A/);
    assert.match(html, /data-choice-change="c1"/);
  });
});

describe("static: one shared helper drives every chat view", () => {
  test("renderChat, renderPaneMsg and the turn scrubber skip hidden choice answers", () => {
    const app = read("web", "app.js");
    const chat = app.slice(app.indexOf("function renderChat("), app.indexOf("// live workers of this thread"));
    assert.match(chat, /const hiddenMis = hiddenChoiceAnswerIndexes\(msgs\);/);
    assert.match(chat, /if \(hiddenMis\.has\(mi\)\) return;/);
    const pane = app.slice(app.indexOf("function renderChatPane("), app.indexOf("function renderChatPanes("));
    assert.match(pane, /const hiddenMis = hiddenChoiceAnswerIndexes\(msgs\);/);
    assert.match(pane, /if \(hiddenMis\.has\(mi\)\) return "";/);
    assert.match(app, /createTurnScrubber\(\{[\s\S]{0,400}hiddenMis: hiddenChoiceAnswerIndexes/);
  });
  test("new test has no personal paths", () => {
    assert.doesNotMatch(read("tests", "v139_choice_answer_bubble.test.mjs"), /[A-Z]:\\\\Users\\\\|\/Users\/|\/home\//);
  });
});

describe("headless Chrome: no duplicate answer bubble", () => {
  let demo;
  before(async () => { demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app"] }, serverOptions: { requireAuth: true } }); });
  after(async () => { try { await demo?.close(); } catch { /* closed */ } await rmDirRetry(demo?.dataDir); });

  const BROWSER = findBrowser();
  test("main chat, split pane, #turnScrubber, Change answer and reload", { skip: BROWSER ? false : "no Chrome / Edge" }, async () => {
    const orch = demo.app.orchestrator;
    const store = demo.app.store;
    const tid = store.addThread({ title: "Choice Bubble", projectId: demo.projectId }).id;
    const otherTid = store.addThread({ title: "Other Bubble", projectId: demo.projectId }).id;
    store.addMessage(otherTid, { role: "user", text: "other thread hello" });
    store.addMessage(tid, { role: "user", text: "Kick off the plan please" });
    store.addMessage(tid, { role: "queen", text: "I have a question for you." });
    const c = orch.offerQuestions(tid, [{ question: "Which plan?", multiSelect: false, options: ["Plan Alpha", "Plan Beta"] }]);
    store.updateMessageMeta(tid, c.id, { questions: { ...c.meta.questions, status: "answered", summary: "Plan Alpha", answers: [{ question: "Which plan?", selected: ["Plan Alpha"] }], resolvedAt: Date.now() } });
    store.addMessage(tid, { role: "user", text: "Plan Alpha", meta: { fromChoiceCard: c.meta.questions.id } });
    store.addMessage(tid, { role: "queen", text: "Running plan alpha now." });
    store.addMessage(tid, { role: "user", text: "Thanks, what next" });
    store.addMessage(tid, { role: "queen", text: "All done here." });

    const page = await openCdpPage(`${demo.url}/?noReveal=1#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1600, height: 900 });
    const clickEl = async (selector) => {
      const pt = await page.evaluate(`(async () => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; el.scrollIntoView({ block: "center" }); await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); const r = el.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
      assert.ok(pt, `element not found for click: ${selector}`);
      await page.click(pt.x, pt.y);
    };
    const userBubbles = () => page.evaluate(`[...document.querySelectorAll('#chatList > .msg.user')].map((n) => n.textContent.trim())`);
    const scrubberAligned = async () => {
      await page.evaluate(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))`);
      return page.evaluate(`(() => { const s = window.__hmd.turnScrubber(); return { turns: s.turns, firstMis: s.firstMis, allDrawn: s.firstMis.every((mi) => !!document.querySelector('#chatList > [data-mi="' + mi + '"]')), userMis: [...document.querySelectorAll('#chatList > .msg.user')].map((n) => Number(n.dataset.mi)) }; })()`);
    };
    const assertMain = async (label, answerText) => {
      const bubbles = await userBubbles();
      assert.deepEqual(bubbles.map((t) => t.replace(/✎|edited/g, "").trim()), ["Kick off the plan please", "Thanks, what next"], `${label}: only the two normal user bubbles`);
      assert.ok(!bubbles.some((t) => t.includes(answerText)), `${label}: no duplicate answer bubble`);
      const pill = await page.evaluate(`document.querySelector('[data-choice-resolved="${c.id}"] .choice-done')?.textContent || ""`);
      assert.match(pill, new RegExp(answerText), `${label}: ✓ pill shows the answer`);
      assert.equal(await page.evaluate(`document.querySelectorAll('[data-choice-change="${c.id}"]').length`), 1, `${label}: Change answer present`);
      const sc = await scrubberAligned();
      assert.equal(sc.turns, 2, `${label}: scrubber has one dot per visible user turn`);
      assert.ok(sc.allDrawn, `${label}: every scrubber turn points at a drawn node (${JSON.stringify(sc)})`);
      assert.deepEqual(sc.firstMis, sc.userMis, `${label}: dots line up with the visible user bubbles`);
    };

    try {
      await page.openThread(tid);
      await page.waitFor(`!!document.querySelector('[data-choice-change="${c.id}"]')`, 8000);
      await assertMain("initial", "Plan Alpha");

      // Change answer: reopen, pick Plan Beta, submit -> one new stored answer, still zero answer bubbles
      const storedBefore = store.getMessages(tid).filter((m) => m.role === "user").length;
      await clickEl(`[data-choice-change="${c.id}"]`);
      await page.waitFor(`!!document.querySelector('#choiceDock [data-choice-card="${c.id}"][data-choice-reopen="1"]')`, 6000);
      await clickEl(`#choiceDock [data-choice-card="${c.id}"] [data-choice-opt="Plan Beta"]`);
      await clickEl(`#choiceDock [data-choice-card="${c.id}"] [data-choice-submit]`);
      await page.waitFor(`!document.querySelector('#choiceDock [data-choice-card="${c.id}"]') && (document.querySelector('[data-choice-resolved="${c.id}"] .choice-done')?.textContent || "").includes("Plan Beta")`, 8000);
      await page.waitFor(`document.querySelectorAll('#chatList > [data-mi]').length > 0`, 4000);
      await sleep(400);
      const stored = store.getMessages(tid).filter((m) => m.role === "user");
      assert.equal(stored.length, storedBefore + 1, "change answer stores exactly one new user message (AI context kept)");
      assert.equal(stored[stored.length - 1].meta?.fromChoiceCard, c.meta.questions.id);
      assert.match(stored[stored.length - 1].text, /Plan Beta/);
      const after1 = await userBubbles();
      assert.ok(!after1.some((t) => /Plan (Alpha|Beta)/.test(t)), "no answer bubble (old or new) after Change answer");
      await assertMain("after change", "Plan Beta");

      // Reload: same result from persisted state
      await page.openThread(tid);
      await page.waitFor(`!!document.querySelector('[data-choice-change="${c.id}"]')`, 8000);
      await assertMain("after reload", "Plan Beta");

      // Split chat pane of the same thread: no answer row there either, the card pill still shows
      await page.openThread(otherTid);
      const opened = await page.evaluate(`window.__hmd.dock.move("chat:${tid}", "chat", "right")`);
      assert.equal(opened, true, "split chat pane opened");
      const paneSel = `.dock-pane[data-active="chat:${tid}"] .cp-list`;
      await page.waitFor(`!!document.querySelector('${paneSel} [data-choice-resolved="${c.id}"]')`, 8000);
      const pane = await page.evaluate(`(() => { const l = document.querySelector('${paneSel}'); return { users: [...l.querySelectorAll('.sp-msg.user')].map((n) => n.querySelector('.msg-body').textContent.trim()), pill: l.querySelector('[data-choice-resolved="${c.id}"] .choice-done').textContent }; })()`);
      assert.deepEqual(pane.users, ["Kick off the plan please", "Thanks, what next"], "split pane: only normal user messages");
      assert.match(pane.pill, /Plan Beta/);

      assert.equal(page.errors.length, 0, `unexpected page errors: ${page.errors.join("; ")}`);
    } finally {
      await page.close();
    }
  });
});
