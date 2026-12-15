// v1.2.24 Alt+Enter and the message queue (real key events in headless Chrome).
//  Case A: empty chat box + queued messages + Alt+Enter -> the OLDEST queued message of the open thread is sent now
//          (same route, toast and queue refresh as the chip's Send now). Empty queue: nothing. Plain Enter: nothing.
//  Case B: typed text + busy thread + Alt+Enter -> sent now, not queued. Plain Enter still queues.
//  AltGr (Ctrl+Alt) never triggers send-now.
// No real model process is ever launched: the server runs with a fake runner whose runs wait until they are stopped.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as runners from "../server/runners.mjs";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, { timeout = 6000, step = 20, what = "condition" } = {}) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeout) throw new Error(`timed out waiting for ${what}`);
    await sleep(step);
  }
}

/** Fake runner: every run (Queen or bee) stays pending until stopRun / releaseAll. Nothing is spawned. */
function fakeRunners() {
  const live = new Map(); const starts = []; const stops = [];
  const done = (res) => ({ ok: false, code: null, stopped: true, text: "", steps: [], ...res });
  return {
    starts, stops,
    releaseAll() { for (const [id, r] of live) { live.delete(id); r(done({})); } },
    runners: {
      ...runners,
      startRun(opts) {
        const runId = `fake_${starts.length + 1}`;
        starts.push({ runId, providerId: opts.provider?.id || null });
        let resolve; const promise = new Promise((r) => { resolve = r; });
        live.set(runId, resolve);
        return { runId, pid: null, promise };
      },
      async stopRun(runId) {
        stops.push(runId);
        const r = live.get(runId);
        if (!r) return { runId, ok: false, error: "not running" };
        live.delete(runId); r(done({}));
        return { runId, ok: true, confirmed: true };
      },
    },
  };
}

describe("v1.2.24 Alt+Enter in the chat box (real headless Chrome)", { skip: findBrowser() ? false : "no Chrome / Edge found", timeout: 180_000 }, () => {
  let demo; let page; let fake; let orch; let store;
  before(async () => {
    fake = fakeRunners();
    demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app", "billing-service"] }, serverOptions: { requireAuth: true, runners: fake.runners } });
    ({ orchestrator: orch, store } = demo.app);
    for (const w of store.state.workers) if (["working", "queued", "starting"].includes(w.status)) store.upsertWorker({ id: w.id, status: "done", endedAt: Date.now() });
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1300, height: 800 });
  });
  after(async () => {
    fake?.releaseAll();
    const removed = await page?.close(); assert.notEqual(removed, false, "temp Chrome profile removed");
    try { await demo?.close(); } catch { /* closed */ }
    await rmDirRetry(demo?.dataDir);
  });

  const MOD = { alt: 1, ctrl: 2 };
  /** A real Enter key press (CDP Input.dispatchKeyEvent) into the focused chat box. */
  async function pressEnter(modifiers = 0) {
    await page.evaluate(`document.getElementById("composer").focus(); true`);
    const k = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, modifiers };
    await page.S("Input.dispatchKeyEvent", { type: "rawKeyDown", ...k });
    await page.S("Input.dispatchKeyEvent", { type: "keyUp", ...k });
  }
  async function typeText(text) {
    await page.evaluate(`(() => { const c = document.getElementById("composer"); c.focus(); c.value = ""; c.dispatchEvent(new Event("input")); return true; })()`);
    await page.S("Input.insertText", { text });
    assert.equal(await page.evaluate(`document.getElementById("composer").value`), text);
  }
  const userTexts = (tid) => store.getMessages(tid).filter((m) => m.role === "user").map((m) => m.text);
  const queueTexts = (tid) => orch.listQueue(tid).map((q) => q.text);
  const chipCount = () => page.evaluate(`document.querySelectorAll("#queueRow .qchip").length`);

  /** A fresh thread whose Queen run is busy (held by the fake runner), with `queued` messages waiting; opened in the UI. */
  async function busyThread(title, queued = []) {
    const tid = store.addThread({ projectId: demo.projectId, title }).id;
    orch.submitMessage(tid, { text: `${title}: first task` });
    await waitFor(() => orch.isThreadBusy(tid), { what: "thread busy" });
    for (const text of queued) assert.equal(orch.submitMessage(tid, { text }).queued, true);
    await page.openThread(tid);
    await page.waitFor(`document.querySelectorAll("#queueRow .qchip").length === ${queued.length}`, 5000);
    await page.waitFor(`!document.getElementById("btnStop").hidden`, 5000);
    return tid;
  }

  test("(1) empty chat box + one queued message + Alt+Enter: that message is sent now and leaves the queue", async () => {
    const tid = await busyThread("Alt one", ["queued alpha"]);
    assert.match(await page.evaluate(`document.getElementById("btnSend").dataset.tip`), /Alt\+Enter on an empty box sends the oldest queued message now/);
    const stops0 = fake.stops.length;
    await pressEnter(MOD.alt);
    await waitFor(() => userTexts(tid).includes("queued alpha"), { what: "queued message sent" });
    assert.deepEqual(queueTexts(tid), [], "the queue is empty");
    assert.ok(fake.stops.length > stops0, "the running Queen reply was stopped (Send-now semantics)");
    await page.waitFor(`document.querySelectorAll("#queueRow .qchip").length === 0`, 4000);
    // The live event empties the queue row a moment before the request's reply fills the note: wait for it.
    await page.waitFor(`/sending your message now|Sending now/.test([...document.querySelectorAll(".toast, #toasts *, #chatStatusPill")].map((t) => t.textContent).join(" | "))`, 4000);
    const toastText = await page.evaluate(`[...document.querySelectorAll(".toast, #toasts *, #chatStatusPill")].map((t) => t.textContent).join(" | ")`);
    assert.match(toastText, /Stopped the current reply — sending your message now|Sending now/, "the same note as the chip's Send now (v1.2.34: in the status pill above the chat box)");
  });

  test("(2) two queued messages: Alt+Enter sends only the oldest", async () => {
    const tid = await busyThread("Alt two", ["queued first", "queued second"]);
    await pressEnter(MOD.alt);
    await waitFor(() => userTexts(tid).includes("queued first"), { what: "oldest sent" });
    await sleep(500);
    assert.equal(userTexts(tid).includes("queued second"), false, "the newer one is not sent");
    assert.deepEqual(queueTexts(tid), ["queued second"], "the newer one stays queued");
    await page.waitFor(`document.querySelectorAll("#queueRow .qchip").length === 1`, 4000);
  });

  test("(3) empty chat box + empty queue + Alt+Enter: nothing is sent; plain Enter on an empty box with a queue: nothing", async () => {
    const tid = await busyThread("Alt none", []);
    const msgs0 = store.getMessages(tid).length; const stops0 = fake.stops.length;
    await pressEnter(MOD.alt);
    await sleep(800);
    assert.equal(store.getMessages(tid).length, msgs0, "no message");
    assert.equal(fake.stops.length, stops0, "the running reply is not stopped");
    const tid2 = await busyThread("Plain none", ["queued plain"]);
    const msgs2 = store.getMessages(tid2).length; const stops2 = fake.stops.length;
    await pressEnter(0);
    await sleep(800);
    assert.equal(store.getMessages(tid2).length, msgs2, "plain Enter on an empty box sends nothing");
    assert.deepEqual(queueTexts(tid2), ["queued plain"]);
    assert.equal(fake.stops.length, stops2);
    assert.equal(await chipCount(), 1);
  });

  test("(4) typed text + busy thread + Alt+Enter: sent now, not queued", async () => {
    const tid = await busyThread("Alt typed", []);
    await typeText("typed now");
    await pressEnter(MOD.alt);
    await waitFor(() => userTexts(tid).includes("typed now"), { what: "typed text sent now" });
    assert.deepEqual(queueTexts(tid), [], "not queued");
    await page.waitFor(`document.getElementById("composer").value === ""`, 3000);
  });

  test("(5) plain Enter with typed text while busy: still queues", async () => {
    const tid = await busyThread("Plain typed", []);
    await typeText("typed later");
    await pressEnter(0);
    await waitFor(() => queueTexts(tid).includes("typed later"), { what: "queued" });
    assert.equal(userTexts(tid).includes("typed later"), false, "not sent yet");
    await page.waitFor(`document.querySelectorAll("#queueRow .qchip").length === 1`, 4000);
  });

  test("(6) Ctrl+Alt+Enter (AltGr) never triggers send-now", async () => {
    const tid = await busyThread("AltGr", ["queued altgr"]);
    const msgs0 = store.getMessages(tid).length; const stops0 = fake.stops.length;
    await pressEnter(MOD.alt | MOD.ctrl);
    await sleep(800);
    assert.equal(store.getMessages(tid).length, msgs0, "empty box: the queued message is not sent");
    assert.deepEqual(queueTexts(tid), ["queued altgr"]);
    assert.equal(fake.stops.length, stops0, "the running reply is not stopped");
    await typeText("altgr typed");
    await pressEnter(MOD.alt | MOD.ctrl);
    await waitFor(() => queueTexts(tid).includes("altgr typed"), { what: "typed text queued, not sent now" });
    assert.equal(userTexts(tid).includes("altgr typed"), false);
    assert.equal(fake.stops.length, stops0);
  });

  test("only the fake runner ran (no real model process); no page errors", () => {
    assert.ok(fake.starts.length > 0);
    for (const s of fake.starts) assert.match(s.runId, /^fake_\d+$/);
    assert.deepEqual(page.errors, []);
  });
});

describe("v1.2.24 Alt+Enter help text", () => {
  test("the Send button and the queue chip describe Alt+Enter on an empty chat box", () => {
    const app = read("web", "app.js"); const ru = read("web", "render_utils.js"); const tut = read("docs", "TUTORIAL.md");
    assert.ok(/\$\("#btnSend"\)\.dataset\.tip = [^\n]*Alt\+Enter on an empty box sends the oldest queued message now/.test(app), "Send button tip");
    assert.ok(/data-qsend[^\n]*Alt\+Enter on an empty chat box sends the oldest queued message/.test(ru), "chip Send now tip");
    assert.ok(/empty chat box, \*\*Alt\+Enter\*\* sends the oldest queued message/.test(tut), "tutorial");
  });
});
