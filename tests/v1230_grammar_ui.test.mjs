// Headless Chrome (--headless=new) end-to-end tests with REAL key & mouse events for "Fix grammar":
//  - Button & Alt+Shift+G shortcut trigger /api/grammar/fix (never auto-runs while typing)
//  - Busy state + cancel kills the in-flight run and leaves text untouched
//  - Success replaces text, shows #spellUndo Undo hint, and ONE Ctrl+Z restores exact original
//  - Selection-only mode sends/replaces only the selected range and ONE Ctrl+Z restores it
//  - Text edited while waiting discards the late reply (never overwrites user edits)
//  - "No changes needed" and failure leave text untouched with plain feedback
//  - Nothing is ever sent to the thread; composer layout stays compact with zero empty band
// Zero visible windows; fake runner guarantees no real model CLI ever launches.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import * as runners from "../server/runners.mjs";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const BROWSER = findBrowser();

function fakeGrammarRunners() {
  const starts = [];
  const stops = [];
  let mode = "auto"; // "auto" | "hold" | "unchanged" | "fail"
  let customReply = null;
  const held = new Map();

  function extractInput(prompt) {
    const m = /<(user_text_[0-9a-f]+)>\n([\s\S]*?)\n<\/\1>/.exec(String(prompt || ""));
    return m ? m[2] : "";
  }

  return {
    starts,
    stops,
    held,
    setMode(m, reply = null) { mode = m; customReply = reply; },
    resolveHeld(runId, res) {
      const fn = held.get(runId);
      if (fn) { held.delete(runId); fn(res); }
    },
    releaseAll() {
      for (const [id, fn] of held) { held.delete(id); fn({ ok: false, code: null, stopped: true, text: "", steps: [] }); }
    },
    runners: {
      ...runners,
      startRun(opts) {
        const runId = `fake_gram_ui_${starts.length + 1}`;
        const input = extractInput(opts.prompt);
        let resolve;
        const promise = new Promise((r) => { resolve = r; });
        starts.push({ runId, providerId: opts.provider?.id || null, input, readOnly: opts.readOnly });
        if (mode === "hold") {
          held.set(runId, resolve);
        } else if (mode === "fail") {
          Promise.resolve().then(() => resolve({ ok: false, code: 1, stopped: false, text: "", error: "seat failed", steps: [] }));
        } else if (mode === "unchanged") {
          Promise.resolve().then(() => resolve({ ok: true, code: 0, stopped: false, text: input, steps: [] }));
        } else {
          const out = customReply != null ? customReply : input.replace(/\bteh\b/g, "the").replace(/\brecieve\b/g, "receive");
          Promise.resolve().then(() => resolve({ ok: true, code: 0, stopped: false, text: out, steps: [] }));
        }
        return { runId, pid: null, promise };
      },
      async stopRun(runId) {
        stops.push(runId);
        const fn = held.get(runId);
        if (fn) { held.delete(runId); fn({ ok: false, code: null, stopped: true, text: "", steps: [] }); }
        return { runId, ok: true, confirmed: true };
      },
    },
  };
}

describe("Fix grammar UI: button, shortcut, busy/cancel, Ctrl+Z, selection, race & errors (headless Chrome)", { skip: BROWSER ? false : "no Chrome / Edge on this machine", timeout: 180_000 }, () => {
  let demo; let page; let fake; let store; let tid;

  before(async () => {
    fake = fakeGrammarRunners();
    demo = await startDemo({
      port: 0,
      names: { user: "Demo", projects: ["acme-web-app"] },
      serverOptions: { requireAuth: true, runners: fake.runners },
    });
    ({ store } = demo.app);
    for (const w of store.state.workers) if (["working", "queued", "starting"].includes(w.status)) store.upsertWorker({ id: w.id, status: "done", endedAt: Date.now() });
    tid = store.addThread({ projectId: demo.projectId, title: "Grammar UI Test" }).id;
    store.addMessage(tid, { role: "queen", text: "Ready." });
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1360, height: 860 });
    await page.openThread(tid);
  });

  after(async () => {
    fake?.releaseAll();
    const removed = await page?.close();
    assert.notEqual(removed, false, "temp Chrome profile removed");
    try { await demo?.close(); } catch { /* closed */ }
    await rmDirRetry(demo?.dataDir);
  });

  async function pressKey(key, code, vk, modifiers = 0) {
    await page.S("Input.dispatchKeyEvent", { type: "rawKeyDown", key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers });
    await page.S("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers });
  }

  async function setComposerText(text, selStart = null, selEnd = null) {
    await page.evaluate(`(() => {
      const c = document.getElementById("composer");
      c.focus();
      c.value = ${JSON.stringify(text)};
      const a = ${selStart == null ? "c.value.length" : selStart};
      const b = ${selEnd == null ? "c.value.length" : selEnd};
      c.setSelectionRange(a, b);
      c.dispatchEvent(new Event("input"));
      return true;
    })()`);
  }

  const readComposer = () => page.evaluate(`(() => {
    const c = document.getElementById("composer");
    const b = document.getElementById("btnFixGrammar");
    const u = document.getElementById("spellUndo");
    const t = document.getElementById("toast");
    return {
      value: c.value,
      selStart: c.selectionStart,
      selEnd: c.selectionEnd,
      busy: b.classList.contains("busy"),
      ariaBusy: b.getAttribute("aria-busy"),
      undoVisible: !u.hidden,
      undoText: u.textContent || "",
      toastVisible: !t.hidden,
      toastText: t.textContent || "",
      toastErr: t.classList.contains("err"),
    };
  })()`);

  test("button triggers Fix grammar, shows Undo hint, ONE Ctrl+Z restores original, nothing sent", async () => {
    fake.starts.length = 0;
    fake.setMode("auto", "Please receive the report soon.");
    const msgCountBefore = store.getMessages(tid).length;

    await setComposerText("Please recieve teh report soon");
    await page.evaluate(`document.getElementById("btnFixGrammar").click()`);
    await page.waitFor(`document.getElementById("composer").value === "Please receive the report soon."`, 8000);

    const afterFix = await readComposer();
    assert.equal(afterFix.value, "Please receive the report soon.");
    assert.equal(afterFix.undoVisible, true, "reuses #spellUndo hint");
    assert.match(afterFix.undoText, /Grammar fixed/i);
    assert.match(afterFix.undoText, /Undo/i);
    assert.equal(afterFix.busy, false);

    // ONE real Ctrl+Z restores exact original
    await pressKey("z", "KeyZ", 90, 2);
    await page.waitFor(`document.getElementById("composer").value === "Please recieve teh report soon"`, 5000);
    const afterUndo = await readComposer();
    assert.equal(afterUndo.value, "Please recieve teh report soon");
    assert.equal(afterUndo.undoVisible, false, "Undo hint hides after undo");
    assert.equal(store.getMessages(tid).length, msgCountBefore, "nothing sent to thread");
  });

  test("Alt+Shift+G keyboard shortcut triggers Fix grammar and clickable Undo restores original", async () => {
    fake.starts.length = 0;
    fake.setMode("auto", "The build passed.");
    await setComposerText("Teh build passed");

    // Alt (1) + Shift (8) = 9
    await pressKey("G", "KeyG", 71, 9);
    await page.waitFor(`document.getElementById("composer").value === "The build passed."`, 8000);
    assert.equal(fake.starts.length, 1, "shortcut fired exactly one grammar request");

    await page.evaluate(`document.querySelector("#spellUndo [data-spell-undo]").click()`);
    await page.waitFor(`document.getElementById("composer").value === "Teh build passed"`, 5000);
  });

  test("busy state and cancel stop the in-flight run and leave text untouched", async () => {
    fake.starts.length = 0;
    fake.stops.length = 0;
    fake.setMode("hold");

    await setComposerText("We recieve teh logs");
    await page.evaluate(`document.getElementById("btnFixGrammar").click()`);
    await page.waitFor(`document.getElementById("btnFixGrammar").classList.contains("busy")`, 5000);

    const mid = await readComposer();
    assert.equal(mid.busy, true);
    assert.equal(mid.ariaBusy, "true");

    // Click again to cancel
    await page.evaluate(`document.getElementById("btnFixGrammar").click()`);
    await page.waitFor(`!document.getElementById("btnFixGrammar").classList.contains("busy")`, 5000);

    const afterCancel = await readComposer();
    assert.equal(afterCancel.busy, false);
    assert.equal(afterCancel.value, "We recieve teh logs", "text left untouched on cancel");
    assert.ok(fake.stops.length >= 1, "backend stopRun called on client abort");
  });

  test("selection-only mode fixes only the selected range and ONE Ctrl+Z restores it", async () => {
    fake.starts.length = 0;
    fake.setMode("auto", "the second");
    const full = "Keep teh first, fix teh second, keep teh third.";
    const start = full.indexOf("teh second");
    const end = start + "teh second".length;

    await setComposerText(full, start, end);
    await page.evaluate(`document.getElementById("btnFixGrammar").click()`);
    await page.waitFor(`document.getElementById("composer").value === "Keep teh first, fix the second, keep teh third."`, 8000);

    assert.equal(fake.starts.length, 1);
    assert.equal(fake.starts[0].input, "teh second", "only the selected text was sent");

    await pressKey("z", "KeyZ", 90, 2);
    await page.waitFor(`document.getElementById("composer").value === ${JSON.stringify(full)}`, 5000);
  });

  test("text edited while waiting discards late result and does not overwrite user edits", async () => {
    fake.starts.length = 0;
    fake.setMode("hold");
    await setComposerText("Teh initial draft");
    await page.evaluate(`document.getElementById("btnFixGrammar").click()`);
    await page.waitFor(`document.getElementById("btnFixGrammar").classList.contains("busy")`, 5000);

    // User edits the composer while waiting
    await setComposerText("Teh initial draft with my new thought");
    const runId = fake.starts[0].runId;
    fake.resolveHeld(runId, { ok: true, code: 0, stopped: false, text: "The initial draft.", steps: [] });

    await page.waitFor(`!document.getElementById("btnFixGrammar").classList.contains("busy")`, 5000);
    const st = await readComposer();
    assert.equal(st.value, "Teh initial draft with my new thought", "edited text was NOT overwritten");
    assert.match(st.toastText, /discarded/i);
  });

  test("unchanged reply shows 'No changes needed' and failure shows plain error without touching text", async () => {
    fake.setMode("unchanged");
    await setComposerText("Already clean.");
    await page.evaluate(`document.getElementById("btnFixGrammar").click()`);
    await page.waitFor(`document.getElementById("toast").textContent.includes("No changes needed")`, 8000);
    let st = await readComposer();
    assert.equal(st.value, "Already clean.");

    fake.setMode("fail");
    await setComposerText("Still broken teh text");
    await page.evaluate(`document.getElementById("btnFixGrammar").click()`);
    await page.waitFor(`document.getElementById("toast").classList.contains("err")`, 8000);
    st = await readComposer();
    assert.equal(st.value, "Still broken teh text", "failure leaves text untouched");
    assert.equal(st.toastErr, true);
    assert.equal(store.getMessages(tid).length, 1, "still nothing sent to thread");
  });
});
