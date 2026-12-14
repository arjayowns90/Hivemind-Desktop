// v1.2.31 worker bubbles start closed proof:
// Newly dispatched worker bubbles start CLOSED (both while working and after finishing), their header timer keeps
// ticking, opening one survives live streaming updates and completion, a second closed bubble stays closed,
// reloading returns all worker bubbles to CLOSED, and sibling "Worked for ..." summary rows also start closed.
// Headless Chrome (--headless=new) only; zero visible windows; no real model process starts.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const BROWSER = findBrowser();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitTwoFrames = (page) =>
  page.evaluate(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))`);

describe("v1.2.31 worker bubbles start closed by default (headless Chrome)", { skip: BROWSER ? false : "no Chrome / Edge on this machine", timeout: 120_000 }, () => {
  let demo;
  let page;
  let tid;

  const readCard = (id) =>
    page.evaluate(`(() => {
      const c = document.querySelector('#chatList .wcard[data-card="${id}"]');
      if (!c) return null;
      const h = c.querySelector(".wcard-h");
      const b = c.querySelector(".wcard-b");
      const t = c.querySelector(".wcard-time");
      const hr = h.getBoundingClientRect();
      return {
        collapsed: c.classList.contains("collapsed"),
        headVisible: hr.height > 0 && hr.height <= 32,
        bodyShown: getComputedStyle(b).display !== "none",
        timeText: t ? t.textContent.trim() : "",
        bodyText: b ? b.textContent.trim() : "",
        hx: hr.left + hr.width / 2,
        hy: hr.top + hr.height / 2,
      };
    })()`);

  before(async () => {
    demo = await startDemo({
      port: 0,
      names: { user: "Demo", projects: ["alpha-app", "beta-app"] },
      serverOptions: { requireAuth: true },
    });
    tid = demo.app.store.state.threads[0].id;
    // Add a Queen message with a sibling "Worked for ..." summary row to verify its default too
    demo.app.store.addMessage(tid, {
      role: "queen",
      text: "Sibling summary check.",
      meta: { durationMs: 18_000, steps: [{ kind: "read", name: "read", summary: "README.md", status: "done" }] },
    });
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1440, height: 900 });
    await waitTwoFrames(page);
  });

  after(async () => {
    if (page) await page.close();
    try { await demo?.close(); } catch { /* closed */ }
    await rmDirRetry(demo?.dataDir);
  });

  test("newly dispatched fake worker starts closed and its header timer still ticks live", async () => {
    const startedAt = Date.now() - 12_000;
    demo.app.store.upsertWorker({
      id: "w_fake_live_1",
      name: "Audit bee",
      role: "worker",
      threadId: tid,
      providerId: "claude",
      status: "working",
      task: "Run a long synthetic audit task brief that must stay tucked inside the closed bubble.",
      startedAt,
    });
    demo.app.store.upsertWorker({
      id: "w_fake_live_2",
      name: "Sibling bee",
      role: "worker",
      threadId: tid,
      providerId: "codex",
      status: "working",
      task: "Second fake worker that stays closed.",
      startedAt,
    });
    demo.app.broadcast("state", { reason: "test_update" });

    await page.waitFor(`!!document.querySelector('#chatList .wcard[data-card="w_fake_live_1"]')`);
    await waitTwoFrames(page);

    const c1 = await readCard("w_fake_live_1");
    assert.equal(c1.collapsed, true, "new worker bubble starts closed");
    assert.equal(c1.bodyShown, false, "body is hidden while closed");
    assert.equal(c1.headVisible, true, "one-line header stays visible");
    assert.match(c1.timeText, /^\d{2}:\d{2}/, `header shows elapsed timer (${c1.timeText})`);

    const t0 = c1.timeText;
    await page.waitFor(`(() => { const t = document.querySelector('#chatList .wcard[data-card="w_fake_live_1"] .wcard-time')?.textContent?.trim(); return Boolean(t && t !== ${JSON.stringify(t0)}); })()`, 3500);
    await waitTwoFrames(page);
    const c1Later = await readCard("w_fake_live_1");
    assert.notEqual(c1Later.timeText, t0, `live timer ticks while closed (${t0} -> ${c1Later.timeText})`);
    assert.equal(c1Later.collapsed, true, "ticking timer never pops the bubble open");

    // Sibling "Worked for ..." summary row also starts closed by default
    const stepsOpen = await page.evaluate(`document.querySelector("#chatList .msg-steps")?.open`);
    assert.equal(stepsOpen, false, "sibling Worked for summary starts closed");
  });

  test("clicking the header opens the bubble and it stays open across live streaming updates and completion", async () => {
    const beforeClick = await readCard("w_fake_live_1");
    await page.click(beforeClick.hx, beforeClick.hy);
    await waitTwoFrames(page);

    const opened = await readCard("w_fake_live_1");
    assert.equal(opened.collapsed, false, "clicking header opens worker bubble");
    assert.equal(opened.bodyShown, true, "body is visible after opening");

    // Emit live streaming chunks and state refresh
    demo.app.broadcast("worker_event", { workerId: "w_fake_live_1", threadId: tid, role: "worker", event: { type: "text", text: "Streaming chunk 1: checking module layout...\n" } });
    demo.app.broadcast("worker_event", { workerId: "w_fake_live_2", threadId: tid, role: "worker", event: { type: "text", text: "Sibling chunk 1...\n" } });
    await page.waitFor(`document.querySelector('#chatList .wcard[data-card="w_fake_live_1"] .wcard-b')?.textContent.includes("Streaming chunk 1")`);
    await waitTwoFrames(page);

    const duringStream1 = await readCard("w_fake_live_1");
    const duringStream2 = await readCard("w_fake_live_2");
    assert.equal(duringStream1.collapsed, false, "opened bubble stays open across live streaming update");
    assert.equal(duringStream1.bodyShown, true, "opened bubble body stays visible");
    assert.equal(duringStream2.collapsed, true, "untouched sibling worker stays closed across live streaming update");

    // Finish both workers and add their persisted worker messages
    const endedAt = Date.now();
    demo.app.store.upsertWorker({
      id: "w_fake_live_1",
      name: "Audit bee",
      role: "worker",
      threadId: tid,
      providerId: "claude",
      status: "done",
      task: "Run a long synthetic audit task brief that must stay tucked inside the closed bubble.",
      startedAt: endedAt - 20_000,
      endedAt,
    });
    demo.app.store.addMessage(tid, {
      role: "worker",
      text: "Audit bee finished cleanly.",
      meta: { workerId: "w_fake_live_1", worker: "Audit bee", providerId: "claude", ok: true },
    });
    demo.app.store.upsertWorker({
      id: "w_fake_live_2",
      name: "Sibling bee",
      role: "worker",
      threadId: tid,
      providerId: "codex",
      status: "done",
      task: "Second fake worker that stays closed.",
      startedAt: endedAt - 20_000,
      endedAt,
    });
    demo.app.store.addMessage(tid, {
      role: "worker",
      text: "Sibling bee finished cleanly.",
      meta: { workerId: "w_fake_live_2", worker: "Sibling bee", providerId: "codex", ok: true },
    });
    demo.app.broadcast("state", { reason: "test_update" });

    await page.waitFor(`document.querySelector('#chatList .wcard[data-card="w_fake_live_1"] .wcard-time')?.textContent.includes("done")`);
    await waitTwoFrames(page);

    const finished1 = await readCard("w_fake_live_1");
    const finished2 = await readCard("w_fake_live_2");
    assert.equal(finished1.collapsed, false, "opened bubble stays open after worker finishes");
    assert.equal(finished2.collapsed, true, "closed bubble stays closed after worker finishes");
  });

  test("reloading the page returns all worker bubbles to closed", async () => {
    await page.S("Page.reload", { ignoreCache: false });
    await page.waitFor(`!!document.querySelector('#chatList .wcard[data-card="w_fake_live_1"]')`, 10_000);
    await waitTwoFrames(page);

    const afterReload1 = await readCard("w_fake_live_1");
    const afterReload2 = await readCard("w_fake_live_2");
    assert.equal(afterReload1.collapsed, true, "previously opened worker bubble returns to closed on reload");
    assert.equal(afterReload1.bodyShown, false, "body hidden after reload");
    assert.equal(afterReload2.collapsed, true, "closed worker bubble remains closed on reload");
    assert.deepEqual(page.errors, []);
  });
});
