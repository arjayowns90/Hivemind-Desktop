// Bug 2 regression suite: a lone Alt press/release must be cancelled so it never wakes
// Windows menu mode or steals focus from the chat box, while Alt+Enter, Alt+L, Ctrl+Alt
// (AltGr), Alt+Space, and Alt+F4 keep working as before.
// Zero real model processes are ever started (fake runner only).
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

async function waitFor(fn, { timeout = 6000, step = 25, what = "condition" } = {}) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeout) throw new Error(`timed out waiting for ${what}`);
    await sleep(step);
  }
}

function fakeRunners() {
  const live = new Map();
  const starts = [];
  const done = (res) => ({ ok: false, code: null, stopped: true, text: "", steps: [], ...res });
  return {
    releaseAll() {
      for (const [id, r] of live) {
        live.delete(id);
        r(done({}));
      }
    },
    runners: {
      ...runners,
      startRun(opts) {
        const runId = `fake_alt_${starts.length + 1}`;
        starts.push({ runId, providerId: opts.provider?.id || null });
        let resolve;
        const promise = new Promise((r) => { resolve = r; });
        live.set(runId, resolve);
        return { runId, pid: null, promise };
      },
      async stopRun(runId) {
        const r = live.get(runId);
        if (!r) return { runId, ok: false, error: "not running" };
        live.delete(runId);
        r(done({}));
        return { runId, ok: true, confirmed: true };
      },
    },
  };
}

describe("lone Alt shell guard (static verification of Rust subclass)", () => {
  test("src-tauri/src/lib.rs installs alt_menu_subclass_proc on main and popout windows and only swallows SC_KEYMENU with lParam == 0", () => {
    const lib = read("src-tauri", "src", "lib.rs");
    assert.match(lib, /fn alt_menu_subclass_proc\(/);
    assert.match(lib, /msg == WM_SYSCOMMAND && \(wparam\.0 & 0xFFF0\) == SC_KEYMENU as usize && lparam\.0 == 0/);
    // v1.3.1 GPU design rules: the old WM_NCACTIVATE / LPARAM(-1) repaint trick is banned (competing non-client paint over
    // a live GPU WebView2); everything else falls through to DefSubclassProc untouched
    assert.doesNotMatch(lib, /WM_NCACTIVATE/);
    assert.doesNotMatch(lib, /LPARAM\(-1\)/);
    assert.match(lib, /DefSubclassProc\(hwnd, msg, wparam, lparam\)/);
    assert.match(lib, /RemoveWindowSubclass\(hwnd, Some\(alt_menu_subclass_proc\), subclass_id\)/);
    assert.match(lib, /install_alt_menu_guard\(&main\);/);
    assert.match(lib, /install_alt_menu_guard\(&win\);/);
  });
});

describe("lone Alt frontend guard + Alt shortcuts (headless Chrome)", { skip: findBrowser() ? false : "no Chrome / Edge found", timeout: 180_000 }, () => {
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

  const MOD = { alt: 1, ctrl: 2 };

  test("lone Alt down/up is cancelled and focus stays in chat box; Alt+Enter, Alt+L and Ctrl+Alt (AltGr) still work", async () => {
    const tid = store.addThread({ title: "Alt Guard Test Thread", projectId: demo.projectId }).id;
    store.addMessage(tid, { role: "queen", text: "Ready for keyboard check." });
    await page.openThread(tid);

    // Install bubble-phase probes after app.js listeners so we see the final defaultPrevented state.
    await page.evaluate(`(() => {
      window.__altLog = [];
      for (const type of ["keydown", "keyup"]) {
        window.addEventListener(type, (e) => {
          window.__altLog.push({ type, key: e.key, code: e.code, altKey: e.altKey, ctrlKey: e.ctrlKey, prevented: e.defaultPrevented });
        });
      }
      const c = document.getElementById("composer");
      c.focus();
      c.value = "Draft while pressing Alt";
      return true;
    })()`);

    // 1. Lone Alt down + up -> both cancelled, focus stays in #composer.
    await page.S("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Alt", code: "AltLeft", windowsVirtualKeyCode: 18, nativeVirtualKeyCode: 18, modifiers: MOD.alt });
    await page.S("Input.dispatchKeyEvent", { type: "keyUp", key: "Alt", code: "AltLeft", windowsVirtualKeyCode: 18, nativeVirtualKeyCode: 18, modifiers: 0 });
    await sleep(60);

    const loneRes = await page.evaluate(`({ activeId: document.activeElement?.id || null, log: window.__altLog.splice(0) })`);
    assert.equal(loneRes.activeId, "composer", "focus must stay in the chat box after a lone Alt press");
    assert.equal(loneRes.log.length, 2, "saw lone Alt keydown + keyup");
    assert.equal(loneRes.log[0].key, "Alt");
    assert.equal(loneRes.log[0].prevented, true, "lone Alt keydown must be cancelled");
    assert.equal(loneRes.log[1].key, "Alt");
    assert.equal(loneRes.log[1].prevented, true, "lone Alt keyup must be cancelled");

    // 2. Ctrl+Alt (AltGr) down + up -> NOT cancelled, so AltGr typing still works.
    await page.S("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Control", code: "ControlLeft", windowsVirtualKeyCode: 17, nativeVirtualKeyCode: 17, modifiers: MOD.ctrl });
    await page.S("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Alt", code: "AltRight", windowsVirtualKeyCode: 18, nativeVirtualKeyCode: 18, modifiers: MOD.ctrl | MOD.alt });
    await page.S("Input.dispatchKeyEvent", { type: "keyUp", key: "Alt", code: "AltRight", windowsVirtualKeyCode: 18, nativeVirtualKeyCode: 18, modifiers: MOD.ctrl });
    await page.S("Input.dispatchKeyEvent", { type: "keyUp", key: "Control", code: "ControlLeft", windowsVirtualKeyCode: 17, nativeVirtualKeyCode: 17, modifiers: 0 });
    await sleep(60);

    const altGrLog = await page.evaluate(`window.__altLog.splice(0)`);
    const altGrAltEvents = altGrLog.filter((e) => e.key === "Alt");
    assert.equal(altGrAltEvents.length, 2, "saw AltGr Alt keydown + keyup");
    assert.equal(altGrAltEvents[0].prevented, false, "Ctrl+Alt (AltGr) keydown must NOT be cancelled");
    assert.equal(altGrAltEvents[1].prevented, false, "Ctrl+Alt (AltGr) keyup must NOT be cancelled");

    // 3. Alt+L still toggles the Visual Layout Editor (and Escape closes it).
    await page.S("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Alt", code: "AltLeft", windowsVirtualKeyCode: 18, nativeVirtualKeyCode: 18, modifiers: MOD.alt });
    await page.S("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "l", code: "KeyL", windowsVirtualKeyCode: 76, nativeVirtualKeyCode: 76, modifiers: MOD.alt });
    await page.S("Input.dispatchKeyEvent", { type: "keyUp", key: "l", code: "KeyL", windowsVirtualKeyCode: 76, nativeVirtualKeyCode: 76, modifiers: MOD.alt });
    await page.S("Input.dispatchKeyEvent", { type: "keyUp", key: "Alt", code: "AltLeft", windowsVirtualKeyCode: 18, nativeVirtualKeyCode: 18, modifiers: 0 });
    await page.waitFor(`!!document.querySelector(".le-bar")`, 4000);
    await page.S("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
    await page.S("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
    await page.waitFor(`!document.querySelector(".le-bar")`, 4000);

    // 4. Alt+Enter in the chat box while thread is busy still sends right away (not queued).
    orch.markBusy(tid, 1);
    try {
      await page.evaluate(`(() => { const c = document.getElementById("composer"); c.focus(); c.value = "Urgent Alt+Enter message"; c.dispatchEvent(new Event("input")); return true; })()`);
      await page.S("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Alt", code: "AltLeft", windowsVirtualKeyCode: 18, nativeVirtualKeyCode: 18, modifiers: MOD.alt });
      await page.S("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, modifiers: MOD.alt });
      await page.S("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, modifiers: MOD.alt });
      await page.S("Input.dispatchKeyEvent", { type: "keyUp", key: "Alt", code: "AltLeft", windowsVirtualKeyCode: 18, nativeVirtualKeyCode: 18, modifiers: 0 });

      await waitFor(() => store.getMessages(tid).some((m) => m.role === "user" && m.text === "Urgent Alt+Enter message"), { what: "Alt+Enter immediate user message" });
      assert.equal(orch.listQueue(tid).length, 0, "Alt+Enter sent immediately instead of queueing");
    } finally {
      orch.markBusy(tid, -1);
      fake.releaseAll();
    }
  });
});
