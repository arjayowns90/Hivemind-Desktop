// Docked slim Queen Bee question panel end-to-end suite (headless Chrome --headless=new):
// Verifies placement & width relative to #composerBox, <=210 px height at ~600 px column for 3 options + Other,
// one question at a time, pager + back keeping picks, Multi-select tag & toggling, Other text answer,
// Continue/Submit labels & dimmed state, number keys / arrows / Enter / Escape inside panel, digits in chat box
// never picking options, Skip / Collapse / Close X, single Submit message, reload restore, thread switch,
// split pane, popout chat window, imported/read-only exclusion, and dark/light presets.
// Zero real model processes ever start.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BROWSER = findBrowser();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitTwoFrames = (page) =>
  page.evaluate(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))`);

async function pressKey(page, key, code, keyCode, text = "") {
  await page.S("Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    key,
    code,
    windowsVirtualKeyCode: keyCode,
    nativeVirtualKeyCode: keyCode,
  });
  if (text) {
    await page.S("Input.dispatchKeyEvent", {
      type: "char",
      key,
      code,
      text,
      unmodifiedText: text,
      windowsVirtualKeyCode: keyCode,
      nativeVirtualKeyCode: keyCode,
    });
  }
  await page.S("Input.dispatchKeyEvent", {
    type: "keyUp",
    key,
    code,
    windowsVirtualKeyCode: keyCode,
    nativeVirtualKeyCode: keyCode,
  });
}

async function clickSelector(page, selector) {
  const pt = await page.evaluate(`(async () => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  })()`);
  assert.ok(pt, `element not found: ${selector}`);
  await page.click(pt.x, pt.y);
}

describe("docked slim choice panel (headless Chrome)", { skip: BROWSER ? false : "no Chrome / Edge found", timeout: 180_000 }, () => {
  let demo;
  let page;
  let orch;
  let store;

  before(async () => {
    const isWin = process.platform === "win32";
    const tmpRoot = isWin && process.env.PUBLIC && fs.existsSync(process.env.PUBLIC) ? process.env.PUBLIC : os.tmpdir();
    demo = await startDemo({
      port: 0,
      tmpRoot,
      names: { user: "Demo", projects: ["acme-web-app", "billing-service"] },
      serverOptions: { requireAuth: true },
    });
    ({ orchestrator: orch, store } = demo.app);
    page = await openCdpPage(`${demo.url}/?noReveal=1#token=${encodeURIComponent(demo.app.accessToken)}`, {
      width: 1440,
      height: 900,
      browserPath: BROWSER,
    });
  });

  after(async () => {
    const removed = await page?.close();
    assert.notEqual(removed, false, "temp Chrome profile removed");
    try { await demo?.close(); } catch { /* closed */ }
    await rmDirRetry(path.dirname(demo?.dataDir || ""));
  });

  test("docked position, width, <=210px height at ~600px column, one question at a time, pager, multi-select, Other, keyboard & submit", async () => {
    const tid = store.addThread({ title: "Docked Panel Main", projectId: demo.projectId }).id;
    store.addMessage(tid, { role: "user", text: "Plan the release." });
    const card = orch.offerQuestions(tid, [
      {
        question: "How should we roll out the update?",
        multiSelect: false,
        options: ["(Recommended) Gradual rollout", "Canary 10%", "Immediate release"],
      },
      {
        question: "Which checks should run first?",
        multiSelect: true,
        options: ["Smoke tests", "Performance checks", "Visual review"],
      },
    ]);

    await page.openThread(tid);
    await page.waitFor(`!!document.querySelector('#choiceDock .choice-panel[data-choice-card="${card.id}"]')`, 8000);
    await waitTwoFrames(page);

    // 1. Placement, width, height & slim stream status
    const geo = await page.evaluate(`(() => {
      const panel = document.querySelector('#choiceDock .choice-panel');
      const box = document.querySelector('#composerBox');
      const status = document.querySelector('#chatList [data-choice-status="${card.id}"]');
      const opts = [...panel.querySelectorAll('.choice-opt')];
      const pr = panel.getBoundingClientRect();
      const br = box.getBoundingClientRect();
      const firstOptTxt = opts[0]?.querySelector('.choice-opt-txt')?.textContent || "";
      const primary = panel.querySelector('[data-choice-primary]');
      const prevBtn = panel.querySelector('[data-choice-prev]');
      const nextBtn = panel.querySelector('[data-choice-next]');
      const other = panel.querySelector('.choice-other');
      const pcs = getComputedStyle(panel);
      const bcs = getComputedStyle(box);
      return {
        panelW: pr.width,
        panelH: pr.height,
        panelLeft: pr.left,
        panelRight: pr.right,
        panelBottom: pr.bottom,
        boxW: br.width,
        boxLeft: br.left,
        boxRight: br.right,
        boxTop: br.top,
        gapPx: br.top - pr.bottom,
        streamCardCount: document.querySelectorAll('#chatList [data-choice-card]').length,
        statusText: status?.textContent?.trim() || "",
        optCount: opts.length,
        optHeights: opts.map((o) => Math.round(o.getBoundingClientRect().height)),
        firstOptTxt,
        recBadges: panel.querySelectorAll('.choice-rec').length,
        pagerText: panel.querySelector('.choice-page-num')?.textContent?.trim() || "",
        prevDisabled: Boolean(prevBtn?.disabled),
        nextDisabled: Boolean(nextBtn?.disabled),
        primaryText: primary?.textContent?.trim() || "",
        primaryDisabled: Boolean(primary?.disabled),
        primaryDimmed: Boolean(primary?.classList.contains('is-dimmed')),
        otherPlaceholder: other?.placeholder || "",
        multiTags: panel.querySelectorAll('.choice-multi-tag').length,
        panelBg: pcs.backgroundColor,
        boxBg: bcs.backgroundColor,
        panelBorder: pcs.borderTopColor,
        boxBorder: bcs.borderTopColor,
      };
    })()`);

    assert.equal(geo.streamCardCount, 0, "no full choice card in the message stream");
    assert.equal(geo.statusText, "Asking 2 questions - waiting for your answer");
    assert.ok(Math.abs(geo.panelW - geo.boxW) <= 1.5, `docked width (${geo.panelW}) matches composer width (${geo.boxW})`);
    assert.ok(Math.abs(geo.panelLeft - geo.boxLeft) <= 1.5, "aligned horizontally with composer");
    assert.ok(geo.gapPx >= 2 && geo.gapPx <= 20, `small gap above composer (${geo.gapPx}px)`);
    assert.ok(geo.panelW >= 560 && geo.panelW <= 660, `chat column near 600px (${geo.panelW}px)`);
    assert.ok(geo.panelH < 210, `3-option question height (${geo.panelH}px) must be under 210px`);
    assert.equal(geo.optCount, 3);
    for (const h of geo.optHeights) assert.ok(h >= 26 && h <= 34, `option row height (${h}px) ~28-32px`);
    assert.equal(geo.firstOptTxt, "(Recommended) Gradual rollout");
    assert.equal(geo.recBadges, 0, "(Recommended) is plain text, not a separate badge");
    assert.equal(geo.pagerText, "1/2");
    assert.equal(geo.prevDisabled, true, "prev arrow disabled on question 1");
    assert.equal(geo.nextDisabled, false, "next arrow enabled on question 1");
    assert.match(geo.primaryText, /^Continue/);
    assert.equal(geo.primaryDisabled, true, "Continue disabled until picked or typed");
    assert.equal(geo.primaryDimmed, true, "Continue dimmed until picked or typed");
    assert.equal(geo.otherPlaceholder, "Other (write your answer)");
    assert.equal(geo.multiTags, 0, "single-select has no Multi-select tag");
    assert.equal(geo.panelBg, geo.boxBg, "panel uses same surface token as composer");
    assert.equal(geo.panelBorder, geo.boxBorder, "panel uses same subtle border token as composer");

    // 2. Typing digits in the chat box MUST NEVER pick an option
    await page.evaluate(`(() => { const c = document.getElementById("composer"); c.focus(); return true; })()`);
    await pressKey(page, "1", "Digit1", 49, "1");
    await pressKey(page, "2", "Digit2", 50, "2");
    await waitTwoFrames(page);
    const afterChatDigits = await page.evaluate(`({
      composer: document.getElementById("composer").value,
      selected: document.querySelectorAll('#choiceDock .choice-opt.selected').length,
      primaryDisabled: document.querySelector('#choiceDock [data-choice-primary]').disabled,
    })`);
    assert.equal(afterChatDigits.composer, "12");
    assert.equal(afterChatDigits.selected, 0, "digits typed in chat box never pick an option");
    assert.equal(afterChatDigits.primaryDisabled, true);

    // 3. Focus inside panel -> number key "2" picks option 2, lights up Continue
    await page.evaluate(`document.querySelector('#choiceDock .choice-panel').focus(); true`);
    await pressKey(page, "2", "Digit2", 50, "2");
    await waitTwoFrames(page);
    const afterKey2 = await page.evaluate(`({
      selected: [...document.querySelectorAll('#choiceDock .choice-opt.selected')].map((b) => b.dataset.choiceOpt),
      primaryDisabled: document.querySelector('#choiceDock [data-choice-primary]').disabled,
      primaryDimmed: document.querySelector('#choiceDock [data-choice-primary]').classList.contains('is-dimmed'),
    })`);
    assert.deepEqual(afterKey2.selected, ["Canary 10%"]);
    assert.equal(afterKey2.primaryDisabled, false);
    assert.equal(afterKey2.primaryDimmed, false);

    // 4. Enter presses Continue -> moves to Q2 (multi-select), ArrowLeft returns with Q1 pick intact
    await pressKey(page, "Enter", "Enter", 13, "\r");
    await page.waitFor(`document.querySelector('#choiceDock .choice-panel')?.dataset.choiceStep === "1"`, 4000);
    await waitTwoFrames(page);

    const q2Info = await page.evaluate(`(() => {
      const p = document.querySelector('#choiceDock .choice-panel');
      return {
        pager: p.querySelector('.choice-page-num')?.textContent?.trim(),
        prevDis: p.querySelector('[data-choice-prev]').disabled,
        nextDis: p.querySelector('[data-choice-next]').disabled,
        multiTag: p.querySelector('.choice-multi-tag')?.textContent?.trim(),
        primaryText: p.querySelector('[data-choice-primary]')?.textContent?.trim(),
        primaryDisabled: p.querySelector('[data-choice-primary]').disabled,
        panelH: p.getBoundingClientRect().height,
        otherH: p.querySelector('.choice-other-row')?.getBoundingClientRect().height || 0,
      };
    })()`);
    assert.equal(q2Info.pager, "2/2");
    assert.equal(q2Info.prevDis, false);
    assert.equal(q2Info.nextDis, true, "next arrow disabled on last question");
    assert.equal(q2Info.multiTag, "Multi-select");
    assert.match(q2Info.primaryText, /^Submit/);
    assert.equal(q2Info.primaryDisabled, true, "Submit dimmed until something picked or typed on Q2");
    assert.ok(q2Info.otherH <= 40, `multi-select Other row height (${q2Info.otherH}px) must stay single-line`);
    assert.ok(q2Info.panelH < 245, `multi-select 3-option panel height (${q2Info.panelH}px) must stay compact`);

    // ArrowLeft goes back to Q1 with Canary 10% still selected; ArrowRight returns to Q2
    await pressKey(page, "ArrowLeft", "ArrowLeft", 37);
    await page.waitFor(`document.querySelector('#choiceDock .choice-panel')?.dataset.choiceStep === "0"`, 4000);
    const backPicks = await page.evaluate(`[...document.querySelectorAll('#choiceDock .choice-opt.selected')].map((b) => b.dataset.choiceOpt)`);
    assert.deepEqual(backPicks, ["Canary 10%"]);

    await pressKey(page, "ArrowRight", "ArrowRight", 39);
    await page.waitFor(`document.querySelector('#choiceDock .choice-panel')?.dataset.choiceStep === "1"`, 4000);

    // 5. Multi-select toggling via number keys (1 and 3 on, then toggle 3 off, then 2 on)
    await pressKey(page, "1", "Digit1", 49, "1");
    await pressKey(page, "3", "Digit3", 51, "3");
    await pressKey(page, "3", "Digit3", 51, "3");
    await pressKey(page, "2", "Digit2", 50, "2");
    await waitTwoFrames(page);
    const multiPicks = await page.evaluate(`[...document.querySelectorAll('#choiceDock .choice-opt.selected')].map((b) => b.dataset.choiceOpt)`);
    assert.deepEqual(multiPicks, ["Smoke tests", "Performance checks"]);

    // 6. Other input: arrows & digits typed inside Other stay inside Other (never page or toggle)
    await clickSelector(page, "#choiceDock .choice-other");
    await pressKey(page, "1", "Digit1", 49, "1");
    await pressKey(page, "ArrowLeft", "ArrowLeft", 37);
    await pressKey(page, "A", "KeyA", 65, "A");
    await waitTwoFrames(page);
    const otherCheck = await page.evaluate(`({
      step: document.querySelector('#choiceDock .choice-panel')?.dataset.choiceStep,
      val: document.querySelector('#choiceDock .choice-other')?.value,
      picks: [...document.querySelectorAll('#choiceDock .choice-opt.selected')].map((b) => b.dataset.choiceOpt),
    })`);
    assert.equal(otherCheck.step, "1", "ArrowLeft inside Other does not page");
    assert.equal(otherCheck.val, "A1", "digits and arrows edit Other text normally");
    assert.deepEqual(otherCheck.picks, ["Smoke tests", "Performance checks"], "digits inside Other do not toggle options");

    // 7. Escape collapses panel to one-line bar; click reopens it with state preserved
    await pressKey(page, "Escape", "Escape", 27);
    await page.waitFor(`!!document.querySelector('#choiceDock .choice-panel.is-collapsed')`, 4000);
    const collapsedTxt = await page.evaluate(`document.querySelector('#choiceDock .choice-bar-txt')?.textContent?.trim()`);
    assert.equal(collapsedTxt, "2 questions waiting");

    await clickSelector(page, "#choiceDock [data-choice-expand]");
    await page.waitFor(`!!document.querySelector('#choiceDock .choice-panel:not(.is-collapsed)')`, 4000);
    const expandedVal = await page.evaluate(`document.querySelector('#choiceDock .choice-other')?.value`);
    assert.equal(expandedVal, "A1");

    // 8. Reload restores the pending docked panel (with composer untouched)
    await page.openThread(tid);
    await page.waitFor(`!!document.querySelector('#choiceDock .choice-panel[data-choice-card="${card.id}"]')`, 8000);

    // 9. Complete via click + Other + Submit -> sends EXACTLY ONE user message
    const beforeUsers = store.getMessages(tid).filter((m) => m.role === "user").length;
    await clickSelector(page, `#choiceDock [data-choice-opt="(Recommended) Gradual rollout"]`);
    await clickSelector(page, `#choiceDock [data-choice-continue]`);
    await page.waitFor(`document.querySelector('#choiceDock .choice-panel')?.dataset.choiceStep === "1"`, 4000);
    await clickSelector(page, `#choiceDock [data-choice-opt="Visual review"]`);
    await page.evaluate(`(() => { const i = document.querySelector('#choiceDock .choice-other'); i.focus(); i.value = "extra note"; i.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
    await pressKey(page, "Enter", "Enter", 13, "\r");

    await page.waitFor(`document.getElementById('choiceDock').hidden && !!document.querySelector('[data-choice-resolved="${card.id}"].choice-answered')`, 8000);
    await sleep(250);

    const userMsgs = store.getMessages(tid).filter((m) => m.role === "user");
    assert.equal(userMsgs.length, beforeUsers + 1, "Submit sends exactly one user message");
    assert.match(userMsgs[userMsgs.length - 1].text, /1\. How should we roll out the update\?: \(Recommended\) Gradual rollout/);
    assert.match(userMsgs[userMsgs.length - 1].text, /2\. Which checks should run first\?: Visual review, extra note/);
  });

  test("Skip skips only current question, Close X dismisses whole card, single-question hides pager, collapse chevron works", async () => {
    const tid = store.addThread({ title: "Skip Dismiss Collapse", projectId: demo.projectId }).id;
    store.addMessage(tid, { role: "user", text: "Test skip and dismiss." });
    const card1 = orch.offerQuestions(tid, [
      { question: "First optional?", multiSelect: false, options: ["Alpha", "Beta"] },
      { question: "Second required?", multiSelect: false, options: ["Gamma", "Delta"] },
    ]);

    await page.openThread(tid);
    await page.waitFor(`!!document.querySelector('#choiceDock [data-choice-card="${card1.id}"][data-choice-step="0"]')`, 8000);

    // Skip Q1 -> moves to Q2 with Q1 skipped (not dismissed)
    await clickSelector(page, "#choiceDock [data-choice-skip]");
    await page.waitFor(`document.querySelector('#choiceDock .choice-panel')?.dataset.choiceStep === "1"`, 4000);

    // Collapse chevron shrinks to bar and reopens
    await clickSelector(page, "#choiceDock [data-choice-collapse]");
    await page.waitFor(`!!document.querySelector('#choiceDock .choice-panel.is-collapsed')`, 4000);
    await clickSelector(page, "#choiceDock [data-choice-expand]");
    await page.waitFor(`!!document.querySelector('#choiceDock .choice-panel:not(.is-collapsed)[data-choice-step="1"]')`, 4000);

    // Pick Delta on Q2 and Submit -> only Q2 appears in answer (Q1 was skipped)
    const beforeSkipUsers = store.getMessages(tid).filter((m) => m.role === "user").length;
    await clickSelector(page, `#choiceDock [data-choice-opt="Delta"]`);
    await clickSelector(page, `#choiceDock [data-choice-submit]`);
    await page.waitFor(`document.getElementById('choiceDock').hidden`, 8000);
    await sleep(200);
    const msgsAfterSkip = store.getMessages(tid).filter((m) => m.role === "user");
    assert.equal(msgsAfterSkip.length, beforeSkipUsers + 1);
    assert.doesNotMatch(msgsAfterSkip[msgsAfterSkip.length - 1].text, /First optional/);
    assert.match(msgsAfterSkip[msgsAfterSkip.length - 1].text, /2\. Second required\?: Delta/);

    // Single-question card hides pager, and Close X dismisses it
    const card2 = orch.offerQuestions(tid, [
      { question: "Solo question?", multiSelect: false, options: ["One", "Two"] },
    ]);
    await page.waitFor(`!!document.querySelector('#choiceDock [data-choice-card="${card2.id}"]')`, 8000);
    const soloInfo = await page.evaluate(`({
      pagers: document.querySelectorAll('#choiceDock .choice-pager').length,
      primaryText: document.querySelector('#choiceDock [data-choice-primary]')?.textContent?.trim(),
    })`);
    assert.equal(soloInfo.pagers, 0, "pager hidden when there is only one question");
    assert.match(soloInfo.primaryText, /^Submit/);

    await clickSelector(page, `#choiceDock [data-choice-dismiss="${card2.id}"]`);
    await page.waitFor(`document.getElementById('choiceDock').hidden && !!document.querySelector('[data-choice-resolved="${card2.id}"].choice-dismissed')`, 8000);
  });

  test("thread switch, split pane, popout chat window, imported/read-only exclusion, and dark/light presets", async () => {
    const tA = store.addThread({ title: "Thread A Pending", projectId: demo.projectId }).id;
    const tB = store.addThread({ title: "Thread B Plain", projectId: demo.projectId }).id;
    store.addMessage(tA, { role: "user", text: "Hello A" });
    store.addMessage(tB, { role: "user", text: "Hello B" });
    const cardA = orch.offerQuestions(tA, [
      { question: "Pick for A?", multiSelect: false, options: ["A1", "A2", "A3"] },
    ]);

    const roTid = store.addThread({ title: "ReadOnly Pending", projectId: demo.projectId }).id;
    store.setPermission(roTid, "readonly");
    store.addMessage(roTid, { role: "user", text: "Hello RO" });
    orch.offerQuestions(roTid, [{ question: "RO Q?", multiSelect: false, options: ["Yes", "No"] }]);

    const imp = store.importThread({
      projectId: demo.projectId,
      title: "Imported Pending",
      importedFrom: "claude",
      importedKey: "demo:imported-pending-choice",
      messages: [{ role: "user", text: "Imported start" }],
    });
    store.addMessage(imp.thread.id, {
      role: "system",
      text: "Imp Q?",
      meta: { questions: { id: "qc_imp_pend", status: "pending", items: [{ question: "Imp Q?", multiSelect: false, options: ["X", "Y"] }] } },
    });

    // Thread A shows docked panel; switching to B hides it; switching back restores it + draft untouched
    await page.openThread(tA);
    await page.waitFor(`!!document.querySelector('#choiceDock [data-choice-card="${cardA.id}"]')`, 8000);
    await page.evaluate(`(() => { const c = document.getElementById("composer"); c.value = "Draft A"; c.dispatchEvent(new Event("input")); return true; })()`);
    await clickSelector(page, `li[data-id="${tB}"]`);
    await page.waitFor(`document.getElementById('choiceDock').hidden`, 6000);
    await clickSelector(page, `li[data-id="${tA}"]`);
    await page.waitFor(`!!document.querySelector('#choiceDock [data-choice-card="${cardA.id}"]')`, 6000);
    assert.equal(await page.evaluate(`document.getElementById("composer").value`), "Draft A");

    // Light preset adapts surface + accent cleanly
    const darkBg = await page.evaluate(`getComputedStyle(document.querySelector('#choiceDock .choice-panel')).backgroundColor`);
    await page.evaluate(`document.body.dataset.palette = "light"; true`);
    await waitTwoFrames(page);
    const lightBg = await page.evaluate(`getComputedStyle(document.querySelector('#choiceDock .choice-panel')).backgroundColor`);
    assert.notEqual(lightBg, darkBg, "light preset updates panel surface");
    await page.evaluate(`document.body.dataset.palette = "obsidian"; true`);

    // Split pane showing tA docks the panel directly above its own chat form
    await page.evaluate(`(() => { window.__hmd.dock.move("chat:${tA}", "chat", "right"); return true; })()`);
    await page.waitFor(`!!document.querySelector('.chatpane[data-chat-thread="${tA}"] .cp-choice-dock [data-choice-card="${cardA.id}"]')`, 8000);
    await waitTwoFrames(page);
    const splitGeo = await page.evaluate(`(() => {
      const pane = document.querySelector('.chatpane[data-chat-thread="${tA}"]');
      const p = pane.querySelector('.cp-choice-dock .choice-panel').getBoundingClientRect();
      const f = pane.querySelector('.cp-form').getBoundingClientRect();
      return { panelBottom: p.bottom, formTop: f.top, panelW: p.width, formW: f.width };
    })()`);
    assert.ok(splitGeo.panelBottom <= splitGeo.formTop + 2, "split pane panel docks above split pane chat form");
    assert.ok(splitGeo.panelW > 120, "split pane panel has visible width");
    await page.evaluate(`(() => { window.__hmd.dock.closePane("chat:${tA}"); return true; })()`);

    // Read-only and imported threads NEVER show the docked panel
    await page.openThread(roTid);
    await waitTwoFrames(page);
    assert.equal(await page.evaluate(`document.getElementById('choiceDock').hidden`), true, "read-only thread never shows docked panel");

    await page.openThread(imp.thread.id);
    await waitTwoFrames(page);
    assert.equal(await page.evaluate(`document.getElementById('choiceDock').hidden`), true, "imported thread never shows docked panel");

    // Popped-out chat window shows the docked panel for tA
    const popPage = await openCdpPage(`${demo.url}/?popout=chat&noReveal=1#token=${encodeURIComponent(demo.app.accessToken)}`, {
      width: 780,
      height: 620,
      browserPath: BROWSER,
    });
    try {
      await popPage.openThread(tA);
      await popPage.waitFor(`!!document.querySelector('#choiceDock [data-choice-card="${cardA.id}"]')`, 8000);
      await waitTwoFrames(popPage);
      const popGeo = await popPage.evaluate(`(() => {
        const p = document.querySelector('#choiceDock .choice-panel').getBoundingClientRect();
        const b = document.querySelector('#composerBox').getBoundingClientRect();
        return { wDiff: Math.abs(p.width - b.width), gap: b.top - p.bottom };
      })()`);
      assert.ok(popGeo.wDiff <= 1.5, "popout chat panel matches composer width");
      assert.ok(popGeo.gap >= 2 && popGeo.gap <= 20, "popout chat panel docks above composer");
      assert.equal(popPage.errors.length, 0, `popout page errors: ${popPage.errors.join("; ")}`);
    } finally {
      const popRemoved = await popPage.close();
      assert.notEqual(popRemoved, false, "popout temp Chrome profile removed");
    }

    assert.equal(page.errors.length, 0, `unexpected page errors: ${page.errors.join("; ")}`);
  });

  test("reopened single-select Other clears old pick (sends only new answer) and failed Submit unlocks controls", async () => {
    const tid = store.addThread({ title: "Reopen Other & Fail Recovery", projectId: demo.projectId }).id;
    store.addMessage(tid, { role: "user", text: "Pick one option." });
    const card = orch.offerQuestions(tid, [
      { question: "Choose path?", multiSelect: false, options: ["Option A", "Option B"] },
    ]);

    await page.openThread(tid);
    await page.waitFor(`!!document.querySelector('#choiceDock [data-choice-card="${card.id}"]')`, 8000);
    await waitTwoFrames(page);

    // 1. Intercept the next /api/questions/respond to simulate a server error -> panel must unlock and toast
    await page.evaluate(`(() => {
      const orig = window.fetch.bind(window);
      let failOnce = true;
      window.__restoreFetch = () => { window.fetch = orig; };
      window.fetch = (u, o) => {
        if (failOnce && String(u).includes("/api/questions/respond")) {
          failOnce = false;
          return Promise.resolve(new Response(JSON.stringify({ error: "temporary failure" }), { status: 500, headers: { "content-type": "application/json" } }));
        }
        return orig(u, o);
      };
      return true;
    })()`);

    await clickSelector(page, `#choiceDock [data-choice-opt="Option A"]`);
    await clickSelector(page, `#choiceDock [data-choice-submit]`);
    await page.waitFor(`!document.querySelector('#choiceDock [data-choice-submit]').disabled && (document.querySelector('#toast')?.textContent || "").includes("temporary failure")`, 6000);
    await waitTwoFrames(page);
    const afterFail = await page.evaluate(`({
      stillOpen: !document.getElementById("choiceDock").hidden,
      submitDisabled: document.querySelector('#choiceDock [data-choice-submit]').disabled,
      selected: [...document.querySelectorAll('#choiceDock .choice-opt.selected')].map((b) => b.dataset.choiceOpt),
    })`);
    assert.equal(afterFail.stillOpen, true, "dock stays open after failed submit");
    assert.equal(afterFail.submitDisabled, false, "submit button unlocks after failure");
    assert.deepEqual(afterFail.selected, ["Option A"], "user pick is kept for retry");
    await page.evaluate(`window.__restoreFetch?.(); true`);

    // 2. Retry Submit succeeds -> resolves with Option A
    await clickSelector(page, `#choiceDock [data-choice-submit]`);
    await page.waitFor(`document.getElementById('choiceDock').hidden && !!document.querySelector('[data-choice-change="${card.id}"]')`, 8000);

    // 3. Click Change answer -> Option A is preselected; typing into Other clears Option A so Submit sends ONLY the new Other answer
    await clickSelector(page, `[data-choice-change="${card.id}"]`);
    await page.waitFor(`!!document.querySelector('#choiceDock [data-choice-card="${card.id}"][data-choice-reopen="1"]')`, 6000);
    assert.deepEqual(
      await page.evaluate(`[...document.querySelectorAll('#choiceDock .choice-opt.selected')].map((b) => b.dataset.choiceOpt)`),
      ["Option A"],
    );

    const beforeReopenUsers = store.getMessages(tid).filter((m) => m.role === "user").length;
    await clickSelector(page, `#choiceDock .choice-other`);
    await page.S("Input.insertText", { text: "Custom path" });
    await waitTwoFrames(page);
    const afterOther = await page.evaluate(`({
      selected: [...document.querySelectorAll('#choiceDock .choice-opt.selected')].map((b) => b.dataset.choiceOpt),
      val: document.querySelector('#choiceDock .choice-other').value,
    })`);
    assert.deepEqual(afterOther.selected, [], "typing in Other clears previous single-select pick");
    assert.equal(afterOther.val, "Custom path");

    await pressKey(page, "Enter", "Enter", 13, "\r");
    await page.waitFor(`document.getElementById('choiceDock').hidden && document.querySelector('[data-choice-resolved="${card.id}"] .choice-done')?.textContent?.trim() === "Custom path"`, 8000);
    await sleep(200);
    const userMsgs = store.getMessages(tid).filter((m) => m.role === "user");
    assert.equal(userMsgs.length, beforeReopenUsers + 1, "reopen Other sends one message");
    assert.equal(userMsgs[userMsgs.length - 1].text, "Custom path", "only the new Other answer is sent (not Option A + Custom path)");
    assert.equal(page.errors.length, 0, `unexpected page errors: ${page.errors.join("; ")}`);
  });

  test("static privacy & CSS overflow-x guard", () => {
    const css = fs.readFileSync(path.join(ROOT, "web", "styles.css"), "utf8");
    assert.doesNotMatch(css, /overflow-x\s*:\s*(?:auto|scroll)/i);
    const selfSrc = fs.readFileSync(path.join(ROOT, "tests", "v1231_choice_panel_dock.test.mjs"), "utf8");
    assert.doesNotMatch(selfSrc, /[A-Z]:\\\\Users\\\\|\/Users\/|\/home\//);
  });
});
