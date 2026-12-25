// Choice card "Change answer" reopen flow:
//  - Pure unit checks for latestChoiceCardId and choiceCardHtml (latest answered vs older locked, reopened preselection, Cancel)
//  - Server API checks for POST /api/questions/respond with change: true (latest-only, double-submit still 409,
//    imported/read-only blocked with 403, busy thread queues like a normal user message, zero real CLI processes)
//  - Headless Chrome (--headless=new) end-to-end test with real clicks & keys (Enter / Space / Escape):
//    multi-question cards stay editable together before submit, Change answer appears only on the latest answered card,
//    reopening preselects old picks, Escape cancels without sending, resubmitting sends exactly one new user message
//    and updates the card, state survives reload and thread switch, older cards stay locked, imported & read-only
//    threads never show Change answer, and dark + light presets both render cleanly.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { choiceCardHtml, choicePanelHtml, latestChoiceCardId } from "../web/render_utils.js";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe("unit: latestChoiceCardId & choiceCardHtml reopen states", () => {
  test("latestChoiceCardId returns the last choice card id in a message list", () => {
    const msgs = [
      { id: "m1", role: "user", text: "hi" },
      { id: "m2", role: "system", meta: { questions: { id: "q1", status: "answered", items: [{ question: "Q1?", options: ["A", "B"] }] } } },
      { id: "m3", role: "queen", text: "ok" },
      { id: "m4", role: "system", meta: { questions: { id: "q2", status: "answered", items: [{ question: "Q2?", options: ["C", "D"] }] } } },
    ];
    assert.equal(latestChoiceCardId(msgs), "m4");
    assert.equal(latestChoiceCardId([{ id: "m1", role: "user", text: "hi" }]), null);
  });

  test("choiceCardHtml shows Change answer only when canChange is true on an answered card, and preselects picks when reopened", () => {
    const msg = {
      id: "m_card",
      role: "system",
      meta: {
        questions: {
          id: "qc_1",
          status: "answered",
          summary: "1. Target?: Web, Desktop\n2. Mode?: Fast, custom note",
          items: [
            { question: "Target?", multiSelect: true, options: ["Web", "Desktop", "CLI"] },
            { question: "Mode?", multiSelect: false, options: ["Fast", "Full"] },
          ],
          answers: [
            { question: "Target?", selected: ["Web", "Desktop"] },
            { question: "Mode?", selected: ["Fast"], other: "custom note" },
          ],
        },
      },
    };
    const locked = choiceCardHtml(msg, 0, { canChange: false });
    assert.match(locked, /choice-answered/);
    assert.doesNotMatch(locked, /data-choice-change/);

    const editable = choiceCardHtml(msg, 0, { canChange: true });
    assert.match(editable, /data-choice-change="m_card"/);
    assert.match(editable, />Change answer<\/button>/);

    const reopenedQ1 = choicePanelHtml(msg, { step: 0, reopened: true, answers: msg.meta.questions.answers });
    assert.match(reopenedQ1, /data-choice-reopen="1"/);
    assert.match(reopenedQ1, /class="choice-opt selected" aria-pressed="true"[^>]*data-choice-opt="Web"/);
    assert.match(reopenedQ1, /class="choice-opt selected" aria-pressed="true"[^>]*data-choice-opt="Desktop"/);
    assert.match(reopenedQ1, /class="choice-opt" aria-pressed="false"[^>]*data-choice-opt="CLI"/);
    assert.match(reopenedQ1, /data-choice-cancel="m_card"/);
    assert.doesNotMatch(reopenedQ1, /data-choice-dismiss/);

    const reopenedQ2 = choicePanelHtml(msg, { step: 1, reopened: true, answers: msg.meta.questions.answers });
    assert.match(reopenedQ2, /class="choice-opt selected" aria-pressed="true"[^>]*data-choice-opt="Fast"/);
    assert.match(reopenedQ2, /value="custom note"/);
    assert.match(reopenedQ2, /data-choice-cancel="m_card"/);
    assert.doesNotMatch(reopenedQ2, /data-choice-dismiss/);

    const dismissed = choiceCardHtml({
      id: "m_dis",
      meta: { questions: { id: "qc_2", status: "dismissed", items: [{ question: "Skip?", options: ["Yes", "No"] }] } },
    }, 1, { canChange: true });
    assert.doesNotMatch(dismissed, /data-choice-change/);
  });
});

describe("server + headless Chrome: choice card Change answer flow", () => {
  let demo;
  const call = (p, body, { token = demo.app.accessToken, method = "POST" } = {}) => fetch(demo.url + p, {
    method,
    headers: { "content-type": "application/json", ...(token ? { "x-hivemind-token": token } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

  before(async () => {
    demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app"] }, serverOptions: { requireAuth: true } });
  });
  after(async () => { try { await demo?.close(); } catch { /* closed */ } await rmDirRetry(demo?.dataDir); });

  test("server API enforces latest-only, blocks imported/read-only threads, and queues when thread is busy", async () => {
    const orch = demo.app.orchestrator;
    const store = demo.app.store;
    const tid = store.addThread({ title: "API Reopen Test", projectId: demo.projectId }).id;

    const c1 = orch.offerQuestions(tid, [{ question: "First?", multiSelect: false, options: ["Alpha", "Beta"] }]);
    assert.equal((await call("/api/questions/respond", { threadId: tid, messageId: c1.id, answers: [{ selected: ["Alpha"] }] })).status, 200);
    // Double-submit without change: true still returns 409
    assert.equal((await call("/api/questions/respond", { threadId: tid, messageId: c1.id, answers: [{ selected: ["Beta"] }] })).status, 409);

    // Wait briefly for demo turn to settle, then offer a second card
    await sleep(100);
    const c2 = orch.offerQuestions(tid, [{ question: "Second?", multiSelect: false, options: ["One", "Two"] }]);
    assert.equal((await call("/api/questions/respond", { threadId: tid, messageId: c2.id, answers: [{ selected: ["One"] }] })).status, 200);
    for (let i = 0; i < 200 && orch.isThreadBusy(tid); i++) await sleep(25); // the real turn must be over before one is simulated below
    assert.equal(orch.isThreadBusy(tid), false);

    // Older card c1 cannot be changed once c2 exists
    assert.equal((await call("/api/questions/respond", { threadId: tid, messageId: c1.id, answers: [{ selected: ["Beta"] }], change: true })).status, 409);

    // Latest card c2 CAN be changed; while Queen Bee herself is mid-reply, it queues at the front and auto-drains on finish
    orch.activeQueenByThread.set(tid, { count: 1 });
    orch.trackQueen(tid, "queen_busy_test", true);
    try {
      const rBusy = await call("/api/questions/respond", { threadId: tid, messageId: c2.id, answers: [{ selected: ["Two"] }], change: true });
      assert.equal(rBusy.status, 200);
      const jBusy = await rBusy.json();
      assert.equal(jBusy.changed, true);
      assert.equal(jBusy.queued, true);
      assert.equal(jBusy.replyText, "Two");
      assert.equal(orch.listQueue(tid).length, 1);
      assert.equal(orch.listQueue(tid)[0].text, "Two");
    } finally {
      orch.trackQueen(tid, "queen_busy_test", false);
      orch.activeQueenByThread.delete(tid);
      orch.messageQueues.delete(tid);
    }

    // Read-only thread rejects change: true with 403
    store.setPermission(tid, "readonly");
    assert.equal((await call("/api/questions/respond", { threadId: tid, messageId: c2.id, answers: [{ selected: ["One"] }], change: true })).status, 403);
    store.setPermission(tid, "turbo");

    // Imported thread rejects change: true with 403
    const imp = store.importThread({
      projectId: demo.projectId,
      title: "Imported Choices",
      importedFrom: "claude",
      importedKey: "demo:imported-choices",
      messages: [{ role: "user", text: "Start" }],
    });
    const impCard = store.addMessage(imp.thread.id, {
      role: "system",
      text: "Pick?",
      meta: { questions: { id: "qc_imp", status: "answered", summary: "A", items: [{ question: "Pick?", multiSelect: false, options: ["A", "B"] }], answers: [{ question: "Pick?", selected: ["A"] }] } },
    });
    assert.equal((await call("/api/questions/respond", { threadId: imp.thread.id, messageId: impCard.id, answers: [{ selected: ["B"] }], change: true })).status, 403);
  });

  const BROWSER = findBrowser();
  test("headless Chrome: real clicks & keys for Change answer, preselect, Escape cancel, resubmit, reload, thread switch, imported/readonly & themes", { skip: BROWSER ? false : "no Chrome / Edge" }, async () => {
    const orch = demo.app.orchestrator;
    const store = demo.app.store;

    // 1. Main native thread with two cards (Card 1 single-select, Card 2 multi-question with multi-select)
    const mainTid = store.addThread({ title: "Choice Reopen UI", projectId: demo.projectId }).id;
    const otherTid = store.addThread({ title: "Other Thread", projectId: demo.projectId }).id;
    store.addMessage(otherTid, { role: "user", text: "Hello from other thread" });

    // Read-only thread with an answered choice card
    const roTid = store.addThread({ title: "ReadOnly Choices", projectId: demo.projectId }).id;
    store.setPermission(roTid, "readonly");
    const roCard = orch.offerQuestions(roTid, [{ question: "Readonly Q?", multiSelect: false, options: ["Yes", "No"] }]);
    store.updateMessageMeta(roTid, roCard.id, {
      questions: { ...roCard.meta.questions, status: "answered", summary: "Yes", answers: [{ question: "Readonly Q?", selected: ["Yes"] }], resolvedAt: Date.now() },
    });

    // Imported thread with an answered choice card
    const imp = store.importThread({
      projectId: demo.projectId,
      title: "Imported UI Choices",
      importedFrom: "codex",
      importedKey: "demo:imported-ui-choices",
      messages: [{ role: "user", text: "Imported start" }],
    });
    const impTid = imp.thread.id;
    store.addMessage(impTid, {
      role: "system",
      text: "Imp Q?",
      meta: { questions: { id: "qc_imp_ui", status: "answered", summary: "Opt1", items: [{ question: "Imp Q?", multiSelect: false, options: ["Opt1", "Opt2"] }], answers: [{ question: "Imp Q?", selected: ["Opt1"] }] } },
    });

    // Seed Card 1 (answered) + Card 2 (pending, 2 questions shown together) on mainTid
    const card1 = orch.offerQuestions(mainTid, [{ question: "Earlier step?", multiSelect: false, options: ["Plan A", "Plan B"] }]);
    store.updateMessageMeta(mainTid, card1.id, {
      questions: { ...card1.meta.questions, status: "answered", summary: "Plan A", answers: [{ question: "Earlier step?", selected: ["Plan A"] }], resolvedAt: Date.now() },
    });
    store.addMessage(mainTid, { role: "user", text: "Plan A", meta: { fromChoiceCard: card1.meta.questions.id } });

    const card2 = orch.offerQuestions(mainTid, [
      { question: "Pick targets?", multiSelect: true, options: ["Web", "Desktop", "CLI"] },
      { question: "Rollout speed?", multiSelect: false, options: ["(Recommended) Gradual", "Immediate"] },
    ]);

    const page = await openCdpPage(`${demo.url}/?noReveal=1#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1440, height: 900 });
    const pressKey = async (key, code, keyCode) => {
      const text = key === " " ? " " : key === "Enter" ? "\r" : "";
      await page.S("Input.dispatchKeyEvent", { type: "rawKeyDown", key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode });
      if (text) await page.S("Input.dispatchKeyEvent", { type: "char", key, code, text, unmodifiedText: text, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode });
      await page.S("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode });
    };
    const clickEl = async (selector) => {
      const pt = await page.evaluate(`(async () => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; el.scrollIntoView({ block: "center" }); await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); const r = el.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
      assert.ok(pt, `element not found for click: ${selector}`);
      await page.click(pt.x, pt.y);
    };

    try {
      await page.openThread(mainTid);

      // Multi-question card docks above the composer showing one question at a time; older card1 is locked (no Change answer)
      await page.waitFor(`!!document.querySelector('#choiceDock [data-choice-card="${card2.id}"][data-choice-step="0"]')`, 8000);
      assert.equal(await page.evaluate(`document.querySelectorAll('[data-choice-change]').length`), 0, "older card stays locked while newer card is pending");

      // Pick Web + Desktop on Q1, Continue to Q2, pick Gradual, then Submit via real clicks
      await clickEl(`#choiceDock [data-choice-card="${card2.id}"] [data-choice-q="0"][data-choice-opt="Web"]`);
      await clickEl(`#choiceDock [data-choice-card="${card2.id}"] [data-choice-q="0"][data-choice-opt="Desktop"]`);
      await clickEl(`#choiceDock [data-choice-card="${card2.id}"] [data-choice-continue]`);
      await page.waitFor(`!!document.querySelector('#choiceDock [data-choice-card="${card2.id}"][data-choice-step="1"]')`, 4000);
      await clickEl(`#choiceDock [data-choice-card="${card2.id}"] [data-choice-q="1"][data-choice-opt="(Recommended) Gradual"]`);
      await clickEl(`#choiceDock [data-choice-card="${card2.id}"] [data-choice-submit]`);

      // Wait for card2 to resolve and show Change answer ONLY on card2
      await page.waitFor(`!!document.querySelector('[data-choice-change="${card2.id}"]')`, 8000);
      assert.equal(await page.evaluate(`document.querySelectorAll('[data-choice-change]').length`), 1, "only latest card has Change answer");
      assert.equal(await page.evaluate(`!!document.querySelector('[data-choice-change="${card1.id}"]')`), false, "older card1 stays locked");
      await sleep(300);

      const userCountBeforeCancel = store.getMessages(mainTid).filter((m) => m.role === "user").length;

      // Keyboard access: focus Change answer, press Enter to reopen -> docked panel preselects old picks across both pages
      await page.evaluate(`document.querySelector('[data-choice-change="${card2.id}"]').focus(); true`);
      await pressKey("Enter", "Enter", 13);
      await page.waitFor(`!!document.querySelector('#choiceDock [data-choice-card="${card2.id}"][data-choice-reopen="1"]')`, 6000);

      const preselectedQ1 = await page.evaluate(`([...document.querySelectorAll('#choiceDock [data-choice-card="${card2.id}"] .choice-opt.selected')].map((b) => b.dataset.choiceOpt))`);
      assert.deepEqual(preselectedQ1, ["Web", "Desktop"]);
      await clickEl(`#choiceDock [data-choice-next]`);
      await page.waitFor(`!!document.querySelector('#choiceDock [data-choice-card="${card2.id}"][data-choice-step="1"]')`, 4000);
      const preselectedQ2 = await page.evaluate(`([...document.querySelectorAll('#choiceDock [data-choice-card="${card2.id}"] .choice-opt.selected')].map((b) => b.dataset.choiceOpt))`);
      assert.deepEqual(preselectedQ2, ["(Recommended) Gradual"]);

      // Press Escape to cancel -> closes reopen, sends nothing, restores focus to Change answer
      await pressKey("Escape", "Escape", 27);
      await page.waitFor(`!document.querySelector('#choiceDock [data-choice-card="${card2.id}"]') && !!document.querySelector('[data-choice-change="${card2.id}"]')`, 6000);
      await sleep(200);
      assert.equal(store.getMessages(mainTid).filter((m) => m.role === "user").length, userCountBeforeCancel, "Escape cancel sends nothing");

      // Reopen via Space key, change picks (uncheck Desktop, pick CLI, Continue, switch to Immediate), and resubmit
      await page.evaluate(`document.querySelector('[data-choice-change="${card2.id}"]').focus(); true`);
      await pressKey(" ", "Space", 32);
      await page.waitFor(`!!document.querySelector('#choiceDock [data-choice-card="${card2.id}"][data-choice-reopen="1"]')`, 6000);

      await clickEl(`#choiceDock [data-choice-card="${card2.id}"] [data-choice-q="0"][data-choice-opt="Desktop"]`); // deselect Desktop
      await clickEl(`#choiceDock [data-choice-card="${card2.id}"] [data-choice-q="0"][data-choice-opt="CLI"]`);     // select CLI
      await clickEl(`#choiceDock [data-choice-card="${card2.id}"] [data-choice-continue]`);
      await page.waitFor(`!!document.querySelector('#choiceDock [data-choice-card="${card2.id}"][data-choice-step="1"]')`, 4000);
      await clickEl(`#choiceDock [data-choice-card="${card2.id}"] [data-choice-q="1"][data-choice-opt="Immediate"]`);
      await clickEl(`#choiceDock [data-choice-card="${card2.id}"] [data-choice-submit]`);

      await page.waitFor(`!document.querySelector('#choiceDock [data-choice-card="${card2.id}"]') && document.querySelector('[data-choice-resolved="${card2.id}"] .choice-done')?.textContent?.includes("Immediate")`, 8000);
      await sleep(300);

      const userMsgsAfter = store.getMessages(mainTid).filter((m) => m.role === "user");
      assert.equal(userMsgsAfter.length, userCountBeforeCancel + 1, "resubmitting sends exactly one new user message");
      assert.match(userMsgsAfter[userMsgsAfter.length - 1].text, /Web, CLI/);
      assert.match(userMsgsAfter[userMsgsAfter.length - 1].text, /Immediate/);

      // Check styling in both dark and light presets
      const darkStyle = await page.evaluate(`(() => { const b = document.querySelector('[data-choice-change="${card2.id}"]'); const cs = getComputedStyle(b); return { w: b.getBoundingClientRect().width, h: b.getBoundingClientRect().height, color: cs.color }; })()`);
      assert.ok(darkStyle.w > 40 && darkStyle.h >= 20, "Change answer button visible in dark preset");
      const paintLight = async () => {
        await page.evaluate(`document.body.dataset.palette = "light"; true`);
        await sleep(80);
        return page.evaluate(`(() => { const b = document.querySelector('[data-choice-change="${card2.id}"]'); const cs = getComputedStyle(b); return { palette: document.body.dataset.palette, w: b.getBoundingClientRect().width, color: cs.color }; })()`);
      };
      let lightStyle = await paintLight();
      for (let i = 0; i < 10 && lightStyle.palette !== "light"; i++) lightStyle = await paintLight(); // a late refresh of the turn above puts the saved palette back
      assert.equal(lightStyle.palette, "light");
      assert.ok(lightStyle.w > 40 && lightStyle.color !== darkStyle.color, "Change answer button adapts to light preset");
      await page.evaluate(`document.body.dataset.palette = "obsidian"; true`);

      // Reload survives: Change answer still on card2 only, card1 still locked, reopening preselects updated picks
      await page.openThread(mainTid);
      await page.waitFor(`!!document.querySelector('[data-choice-change="${card2.id}"]')`, 8000);
      assert.equal(await page.evaluate(`document.querySelectorAll('[data-choice-change]').length`), 1);
      assert.match(await page.evaluate(`document.querySelector('[data-choice-resolved="${card2.id}"] .choice-done').textContent`), /Immediate/);

      await clickEl(`[data-choice-change="${card2.id}"]`);
      await page.waitFor(`!!document.querySelector('#choiceDock [data-choice-card="${card2.id}"][data-choice-reopen="1"]')`, 6000);
      const reloadedPicksQ1 = await page.evaluate(`([...document.querySelectorAll('#choiceDock [data-choice-card="${card2.id}"] .choice-opt.selected')].map((b) => b.dataset.choiceOpt))`);
      assert.deepEqual(reloadedPicksQ1, ["Web", "CLI"]);
      await clickEl(`#choiceDock [data-choice-next]`);
      await page.waitFor(`!!document.querySelector('#choiceDock [data-choice-card="${card2.id}"][data-choice-step="1"]')`, 4000);
      const reloadedPicksQ2 = await page.evaluate(`([...document.querySelectorAll('#choiceDock [data-choice-card="${card2.id}"] .choice-opt.selected')].map((b) => b.dataset.choiceOpt))`);
      assert.deepEqual(reloadedPicksQ2, ["Immediate"]);
      await clickEl(`#choiceDock [data-choice-cancel="${card2.id}"]`);
      await page.waitFor(`!document.querySelector('#choiceDock [data-choice-card="${card2.id}"]') && !!document.querySelector('[data-choice-change="${card2.id}"]')`, 6000);

      // Thread switch survives: switch to otherTid and back to mainTid
      await clickEl(`li[data-id="${otherTid}"]`);
      await page.waitFor(`document.querySelector('#chatList').textContent.includes("Hello from other thread")`, 8000);
      await clickEl(`li[data-id="${mainTid}"]`);
      await page.waitFor(`!!document.querySelector('[data-choice-change="${card2.id}"]')`, 8000);
      assert.equal(await page.evaluate(`document.querySelectorAll('[data-choice-change]').length`), 1);

      // Read-only thread never shows Change answer
      await page.openThread(roTid);
      await page.waitFor(`!!document.querySelector('[data-choice-resolved="${roCard.id}"]')`, 8000);
      assert.equal(await page.evaluate(`document.querySelectorAll('[data-choice-change]').length`), 0, "read-only thread never shows Change answer");

      // Imported chat never shows Change answer
      await page.openThread(impTid);
      await page.waitFor(`!!document.querySelector('.choice-card.choice-answered')`, 8000);
      assert.equal(await page.evaluate(`document.querySelectorAll('[data-choice-change]').length`), 0, "imported chat never shows Change answer");

      assert.equal(page.errors.length, 0, `unexpected page errors: ${page.errors.join("; ")}`);
    } finally {
      await page.close();
    }
  });
});

describe("static guards: CSS overflow-x & privacy", () => {
  test("web/styles.css has no overflow-x: auto or overflow-x: scroll and new test has no personal paths", () => {
    const css = read("web", "styles.css");
    assert.doesNotMatch(css, /overflow-x\s*:\s*(?:auto|scroll)/i);
    assert.doesNotMatch(read("tests", "v1230_choice_card_reopen.test.mjs"), /[A-Z]:\\\\Users\\\\|\/Users\/|\/home\//);
  });
});
