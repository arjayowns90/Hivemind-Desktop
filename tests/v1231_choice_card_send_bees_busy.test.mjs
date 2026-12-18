// Bug 1 regression suite: answering a Queen Bee choice card while worker bees are running
// must send immediately without queueing, without stopping any worker bee, without touching
// the user's unsent chat box draft, and with exactly one user message per submit (including
// multi-question cards, Change answer reopen, and double-clicks).
// Zero real model processes are ever started (fake runner only).
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import * as runners from "../server/runners.mjs";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, { timeout = 6000, step = 25, what = "condition" } = {}) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeout) throw new Error(`timed out waiting for ${what}`);
    await sleep(step);
  }
}

/** Fake runner: every run stays pending until stopped or released. Zero real CLIs spawned. */
function fakeRunners() {
  const live = new Map();
  const starts = [];
  const stops = [];
  const done = (res) => ({ ok: false, code: null, stopped: true, text: "", steps: [], ...res });
  return {
    starts,
    stops,
    releaseAll() {
      for (const [id, r] of live) {
        live.delete(id);
        r(done({}));
      }
    },
    runners: {
      ...runners,
      startRun(opts) {
        const runId = `fake_run_${starts.length + 1}`;
        starts.push({ runId, providerId: opts.provider?.id || null });
        let resolve;
        const promise = new Promise((r) => { resolve = r; });
        live.set(runId, resolve);
        return { runId, pid: null, promise };
      },
      async stopRun(runId) {
        stops.push(runId);
        const r = live.get(runId);
        if (!r) return { runId, ok: false, error: "not running" };
        live.delete(runId);
        r(done({}));
        return { runId, ok: true, confirmed: true };
      },
    },
  };
}

describe("choice card submit while worker bees are running (headless Chrome)", { skip: findBrowser() ? false : "no Chrome / Edge found", timeout: 180_000 }, () => {
  let demo;
  let page;
  let fake;
  let orch;
  let store;

  before(async () => {
    fake = fakeRunners();
    demo = await startDemo({
      port: 0,
      names: { user: "Demo", projects: ["acme-web-app"] },
      serverOptions: { requireAuth: true, runners: fake.runners },
    });
    ({ orchestrator: orch, store } = demo.app);
    for (const w of store.state.workers) {
      if (["working", "queued", "starting"].includes(w.status)) {
        store.upsertWorker({ id: w.id, status: "done", endedAt: Date.now() });
      }
    }
    page = await openCdpPage(`${demo.url}/?noReveal=1#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1360, height: 860 });
  });

  after(async () => {
    fake?.releaseAll();
    const removed = await page?.close();
    assert.notEqual(removed, false, "temp Chrome profile removed");
    try { await demo?.close(); } catch { /* closed */ }
    await rmDirRetry(demo?.dataDir);
  });

  const clickEl = async (selector) => {
    const pt = await page.evaluate(`(async () => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const sc = document.getElementById("chatScroll");
      if (sc) {
        sc.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
        sc.dispatchEvent(new WheelEvent("wheel", { deltaY: -40, bubbles: true }));
      }
      el.scrollIntoView({ block: "center" });
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`);
    assert.ok(pt, `element not found for click: ${selector}`);
    await page.click(pt.x, pt.y);
  };

  test("multi-question card + Change answer + double-click send immediately while fake worker bee runs, keeping draft and worker intact", async () => {
    // Use a FRESH native thread (seeded demo chats are imported and behave differently on send).
    const tid = store.addThread({ title: "Fresh Choice Card Bees Test", projectId: demo.projectId }).id;
    const workerId = "fake_worker_bee_1";
    const fakeWorkerRunId = "fake_worker_run_1";

    // Simulate an active turn whose Queen finished dispatching and is now waiting on a running worker bee:
    // activeQueenByThread has count >= 1, threadQueens is empty, and the worker bee is actively working.
    store.upsertWorker({ id: workerId, threadId: tid, role: "worker", status: "working", task: "Background build", startedAt: Date.now() });
    orch.activeWorkers.add(workerId);
    orch.runIdOf.set(workerId, fakeWorkerRunId);
    orch.markBusy(tid, 1);

    try {
      const card = orch.offerQuestions(tid, [
        { question: "Pick target?", multiSelect: false, options: ["(Recommended) Web", "Desktop"] },
        { question: "Pick cadence?", multiSelect: true, options: ["Fast", "Careful"] },
      ]);
      await page.openThread(tid);
      await page.waitFor(`!!document.querySelector('#choiceDock [data-choice-card="${card.id}"][data-choice-step="0"]')`, 8000);

      // Leave an unsent draft in the chat box before answering the card.
      const draft = "Unsent draft stays untouched";
      await page.evaluate(`(() => { const c = document.getElementById("composer"); c.focus(); c.value = ${JSON.stringify(draft)}; c.dispatchEvent(new Event("input")); return true; })()`);

      // Answer Q1 and click Continue -> multi-question card MUST NOT send after Q1.
      await clickEl(`#choiceDock [data-choice-card="${card.id}"] [data-choice-q="0"][data-choice-opt="(Recommended) Web"]`);
      await clickEl(`#choiceDock [data-choice-card="${card.id}"] [data-choice-continue]`);
      await page.waitFor(`!!document.querySelector('#choiceDock [data-choice-card="${card.id}"][data-choice-step="1"]')`, 4000);
      await sleep(150);
      assert.equal(store.getMessages(tid).filter((m) => m.role === "user").length, 0, "multi-question card must not send after Q1");

      // Answer Q2 -> still MUST NOT send before Submit is clicked.
      await clickEl(`#choiceDock [data-choice-card="${card.id}"] [data-choice-q="1"][data-choice-opt="Fast"]`);
      await sleep(150);
      assert.equal(store.getMessages(tid).filter((m) => m.role === "user").length, 0, "multi-question card must not send before submit");

      // Double-click Submit -> sends ONCE, immediately, without queueing, without stopping the worker bee.
      const submitPt = await page.evaluate(`(async () => {
        const el = document.querySelector('#choiceDock [data-choice-card="${card.id}"] [data-choice-submit]');
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      })()`);
      await page.click(submitPt.x, submitPt.y);
      await page.click(submitPt.x, submitPt.y);

      await waitFor(() => store.getMessages(tid).filter((m) => m.role === "user").length === 1, { what: "choice answer user message" });
      await sleep(250);

      const userMsgs1 = store.getMessages(tid).filter((m) => m.role === "user");
      assert.equal(userMsgs1.length, 1, "exactly one user message on double-click submit");
      assert.match(userMsgs1[0].text, /1\. Pick target\?: \(Recommended\) Web/);
      assert.match(userMsgs1[0].text, /2\. Pick cadence\?: Fast/);
      assert.equal(orch.listQueue(tid).length, 0, "nothing left in queue while only worker bees run");
      assert.equal(await page.evaluate(`document.querySelectorAll("#queueRow .qchip").length`), 0, "no queue chip rendered");
      assert.equal(store.state.workers.find((w) => w.id === workerId)?.status, "working", "fake worker bee was not stopped");
      assert.ok(!fake.stops.includes(fakeWorkerRunId), "worker bee run was never interrupted");
      assert.equal(await page.evaluate(`document.getElementById("composer").value`), draft, "chat box draft kept untouched");

      // Clear any Queen run that the choice answer started so only the worker bee is running again,
      // then wait for its stop message to settle before reopening the card.
      // handleMessageTurn awaits extensions / rules / telemetry / hardware / worktree list / router state before
      // runQueen registers the Queen run (often 300-500 ms after the user message lands), so wait for that run to
      // exist first; otherwise the stop loop below is a no-op, the Queen starts later, and the reopened answer queues.
      await waitFor(() => orch.queenRunsOf(tid).length > 0, { what: "queen run started by the choice answer" });
      for (const qid of orch.queenRunsOf(tid)) await orch.stopWorker(qid, { reason: "test-reset" });
      await waitFor(() => orch.queenRunsOf(tid).length === 0, { what: "queen settled for reopen check" });
      await sleep(300);
      assert.equal(orch.isThreadBusy(tid), true, "thread still busy because worker bee is running");

      await page.waitFor(`!!document.querySelector('[data-choice-change="${card.id}"]')`, 8000);
      await clickEl(`[data-choice-change="${card.id}"]`);
      await page.waitFor(`!!document.querySelector('#choiceDock [data-choice-card="${card.id}"][data-choice-reopen="1"]')`, 6000);
      await clickEl(`#choiceDock [data-choice-card="${card.id}"] [data-choice-q="0"][data-choice-opt="Desktop"]`);
      await page.waitFor(`document.querySelector('#choiceDock [data-choice-card="${card.id}"] [data-choice-q="0"][data-choice-opt="Desktop"]')?.classList.contains("selected")`, 3000);
      await clickEl(`#choiceDock [data-choice-card="${card.id}"] [data-choice-continue]`);
      await page.waitFor(`!!document.querySelector('#choiceDock [data-choice-card="${card.id}"][data-choice-step="1"]')`, 4000);

      const reopenSubmitPt = await page.evaluate(`(async () => {
        const el = document.querySelector('#choiceDock [data-choice-card="${card.id}"] [data-choice-submit]');
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      })()`);
      await page.click(reopenSubmitPt.x, reopenSubmitPt.y);
      await page.click(reopenSubmitPt.x, reopenSubmitPt.y);

      await waitFor(() => store.getMessages(tid).filter((m) => m.role === "user").length === 2, { what: "reopened choice answer user message" });
      await sleep(250);

      const userMsgs2 = store.getMessages(tid).filter((m) => m.role === "user");
      assert.equal(userMsgs2.length, 2, "Change answer double-click sends exactly one new user message");
      assert.match(userMsgs2[1].text, /1\. Pick target\?: Desktop/);
      assert.equal(orch.listQueue(tid).length, 0, "Change answer leaves nothing in queue while only worker bees run");
      assert.equal(store.state.workers.find((w) => w.id === workerId)?.status, "working", "fake worker bee still running after Change answer");
      assert.equal(await page.evaluate(`document.getElementById("composer").value`), draft, "chat box draft still untouched after Change answer");
    } finally {
      orch.activeWorkers.delete(workerId);
      orch.runIdOf.delete(workerId);
      orch.markBusy(tid, -1);
      store.upsertWorker({ id: workerId, status: "done", endedAt: Date.now() });
      fake.releaseAll();
    }
  });

  test("when Queen Bee herself is mid-reply, choice answer queues at front with bypassHold without stopping Queen", async () => {
    const tid = store.addThread({ title: "Fresh Choice Card Queen Busy", projectId: demo.projectId }).id;
    const card = orch.offerQuestions(tid, [{ question: "Proceed?", multiSelect: false, options: ["Yes", "No"] }]);

    orch.markBusy(tid, 1);
    orch.trackQueen(tid, "queen_live_1", true);
    try {
      const r = await orch.respondQuestions(tid, card.id, { answers: [{ selected: ["Yes"] }] });
      assert.equal(r.ok, true);
      assert.equal(r.sent, "queued");
      assert.equal(r.queued, true);
      assert.equal(r.mode, "queen");
      assert.equal(orch.listQueue(tid).length, 1);
      assert.equal(orch.listQueue(tid)[0].text, "Yes");
      assert.equal(orch.messageQueues.get(tid)[0].bypassHold, true);
    } finally {
      orch.trackQueen(tid, "queen_live_1", false);
      orch.markBusy(tid, -1);
      orch.messageQueues.delete(tid);
    }
  });
});
