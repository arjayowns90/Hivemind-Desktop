// Headless Chrome (--headless=new) end-to-end tests with REAL key & mouse events for:
//  (A) Right-click dark spelling menu in #composer, edit-and-resend (.msg-edit-ta) and split-pane mini composer,
//      replacing only the clicked word with native Ctrl+Z undo, plus Add to dictionary (persists across reload) & Ignore.
//  (B) Live auto-correct in #composer on space/punctuation/Enter, 1-key Ctrl+Z & Backspace undo, clickable Undo hint,
//      session no-recorrect after undo, every skip rule, paste untouched, Settings switch off/on, Enter-to-send.
// Zero visible windows; fake runner guarantees no real model CLI ever launches.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import * as runners from "../server/runners.mjs";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const BROWSER = findBrowser();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeRunners() {
  const live = new Map(); const starts = [];
  const done = (res) => ({ ok: true, code: 0, stopped: false, text: "OK", steps: [], ...res });
  return {
    starts,
    releaseAll() { for (const [id, r] of live) { live.delete(id); r(done({ stopped: true })); } },
    runners: {
      ...runners,
      startRun(opts) {
        const runId = `fake_spell_${starts.length + 1}`;
        starts.push({ runId, providerId: opts.provider?.id || null });
        let resolve; const promise = new Promise((r) => { resolve = r; });
        live.set(runId, resolve);
        return { runId, pid: null, promise };
      },
      async stopRun(runId) {
        const r = live.get(runId);
        if (!r) return { runId, ok: false, error: "not running" };
        live.delete(runId); r(done({ stopped: true }));
        return { runId, ok: true, confirmed: true };
      },
    },
  };
}

describe("offline spelling: right-click menu + live auto-correct (real headless Chrome)", { skip: BROWSER ? false : "no Chrome / Edge on this machine", timeout: 180_000 }, () => {
  let demo; let page; let fake; let store; let tid;

  before(async () => {
    fake = fakeRunners();
    demo = await startDemo({
      port: 0,
      names: { user: "Demo", projects: ["acme-web-app"] },
      serverOptions: { requireAuth: true, runners: fake.runners },
    });
    ({ store } = demo.app);
    for (const w of store.state.workers) if (["working", "queued", "starting"].includes(w.status)) store.upsertWorker({ id: w.id, status: "done", endedAt: Date.now() });
    // Fresh native thread with one user message so Edit & Resend is available and no worker is busy
    tid = store.addThread({ projectId: demo.projectId, title: "Spell Test Chat" }).id;
    store.addMessage(tid, { role: "user", text: "Check the enviroment soon" });
    store.addMessage(tid, { role: "queen", text: "Noted." });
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

  // Real CDP key typing (fires real keyDown + char + beforeinput + input with inputType="insertText")
  async function typeChar(ch) {
    if (ch === "\n") {
      await page.S("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, modifiers: 8 });
      await page.S("Input.dispatchKeyEvent", { type: "char", text: "\r", unmodifiedText: "\r", modifiers: 8 });
      await page.S("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, modifiers: 8 });
      return;
    }
    const isAlphaNumSpace = /^[A-Za-z0-9 ]$/.test(ch);
    const vk = isAlphaNumSpace ? ch.toUpperCase().charCodeAt(0) : 0;
    await page.S("Input.dispatchKeyEvent", { type: "keyDown", key: ch, text: ch, unmodifiedText: ch, ...(vk ? { windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk } : {}) });
    await page.S("Input.dispatchKeyEvent", { type: "keyUp", key: ch, ...(vk ? { windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk } : {}) });
  }

  async function typeString(str) {
    for (const ch of str) await typeChar(ch);
  }

  async function pressKey(key, code, vk, modifiers = 0) {
    await page.S("Input.dispatchKeyEvent", { type: "rawKeyDown", key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers });
    await page.S("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers });
  }

  async function clearComposer() {
    await page.evaluate(`(() => {
      const c = document.getElementById("composer");
      c.focus();
      c.value = "";
      c.dispatchEvent(new Event("input"));
      return true;
    })()`);
    await page.waitFor(`window.__hmd.spell().loaded === true`, 8000);
  }

  async function rightClickWordIn(selector, word) {
    // Compute exact viewport coordinates of `word` inside the textarea/input using the same mirror-range geometry
    const pt = await page.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      const val = el.value || "";
      const idx = val.indexOf(${JSON.stringify(word)});
      if (idx < 0) return null;
      const mid = idx + Math.floor(${JSON.stringify(word)}.length / 2);
      const cs = getComputedStyle(el);
      const m = document.createElement("div");
      const props = ["direction","boxSizing","width","overflowX","overflowY","borderTopWidth","borderRightWidth","borderBottomWidth","borderLeftWidth","borderStyle","paddingTop","paddingRight","paddingBottom","paddingLeft","fontStyle","fontVariant","fontWeight","fontStretch","fontSize","lineHeight","fontFamily","textAlign","textTransform","textIndent","letterSpacing","wordSpacing","tabSize"];
      m.style.cssText = "position:fixed;left:-99999px;top:0;visibility:hidden;pointer-events:none;";
      for (const p of props) m.style[p] = cs[p];
      m.style.whiteSpace = el.tagName === "TEXTAREA" ? "pre-wrap" : "pre";
      m.style.wordWrap = el.tagName === "TEXTAREA" ? "break-word" : "normal";
      m.textContent = val;
      document.body.appendChild(m);
      const r = document.createRange();
      r.setStart(m.firstChild, mid);
      r.setEnd(m.firstChild, mid + 1);
      const cr = r.getBoundingClientRect();
      const mr = m.getBoundingClientRect();
      const fr = el.getBoundingClientRect();
      m.remove();
      return {
        x: Math.round(fr.left + (cr.left - mr.left) + cr.width / 2 - (el.scrollLeft || 0)),
        y: Math.round(fr.top + (cr.top - mr.top) + cr.height / 2 - (el.scrollTop || 0)),
      };
    })()`);
    assert.ok(pt, `located "${word}" in ${selector}`);
    await page.S("Input.dispatchMouseEvent", { type: "mouseMoved", x: pt.x, y: pt.y, button: "none", buttons: 0 });
    await page.S("Input.dispatchMouseEvent", { type: "mousePressed", x: pt.x, y: pt.y, button: "right", buttons: 2, clickCount: 1 });
    await page.S("Input.dispatchMouseEvent", { type: "mouseReleased", x: pt.x, y: pt.y, button: "right", buttons: 0, clickCount: 1 });
    await page.waitFor(`!!document.querySelector(".ctx-menu")`, 4000);
    return page.evaluate(`[...document.querySelectorAll(".ctx-menu .ctx-item")].map((b) => b.querySelector(".ctx-label").textContent)`);
  }

  test("dictionary stays unloaded at boot and lazy-loads on first composer focus", async () => {
    const beforeFocus = await page.evaluate(`window.__hmd.spell()`);
    assert.equal(beforeFocus.loaded, false, "dictionary not loaded before focusing any editable field");
    await clearComposer();
    const afterFocus = await page.evaluate(`window.__hmd.spell()`);
    assert.equal(afterFocus.loaded, true, "dictionary lazy-loaded after focusing composer");
    assert.ok(afterFocus.wordCount > 50_000);
  });

  test("auto-correct on space + Ctrl+Z restores exact text + restored word not re-corrected + normal undo preserved", async () => {
    await clearComposer();
    await typeString("hello recieve ");
    assert.equal(await page.evaluate(`document.getElementById("composer").value`), "hello receive ");
    assert.equal(await page.evaluate(`!document.getElementById("spellUndo").hidden`), true, "Undo hint shown");

    // Ctrl+Z right after correction restores exact typed text
    await pressKey("z", "KeyZ", 90, 2);
    assert.equal(await page.evaluate(`document.getElementById("composer").value`), "hello recieve ");
    assert.equal(await page.evaluate(`document.getElementById("spellUndo").hidden`), true, "Undo hint hidden after undo");

    // A second Ctrl+Z continues normal native undo (does NOT bounce back to "hello receive ")
    await pressKey("z", "KeyZ", 90, 2);
    const afterSecondUndo = await page.evaluate(`document.getElementById("composer").value`);
    assert.notEqual(afterSecondUndo, "hello receive ", "second Ctrl+Z must not bounce back to corrected word");

    // Typing the restored word again in this session must NOT re-correct it
    await clearComposer();
    await typeString("recieve ");
    assert.equal(await page.evaluate(`document.getElementById("composer").value`), "recieve ");
  });

  test("Backspace pressed immediately after correction restores exact text and blocks re-correction", async () => {
    await clearComposer();
    await typeString("seperate ");
    assert.equal(await page.evaluate(`document.getElementById("composer").value`), "separate ");

    await pressKey("Backspace", "Backspace", 8, 0);
    assert.equal(await page.evaluate(`document.getElementById("composer").value`), "seperate ");

    await clearComposer();
    await typeString("seperate ");
    assert.equal(await page.evaluate(`document.getElementById("composer").value`), "seperate ");
  });

  test("clicking the unobtrusive Undo hint restores the word even after typing more text", async () => {
    await clearComposer();
    await typeString("definately ok");
    assert.equal(await page.evaluate(`document.getElementById("composer").value`), "definitely ok");
    assert.equal(await page.evaluate(`!document.getElementById("spellUndo").hidden`), true);

    await page.evaluate(`document.querySelector("#spellUndo [data-spell-undo]").click(); true`);
    assert.equal(await page.evaluate(`document.getElementById("composer").value`), "definately ok");
    assert.equal(await page.evaluate(`document.getElementById("spellUndo").hidden`), true);
  });

  test("every skip rule leaves text untouched with real key events (code, slash, @mention, URL, path, digits, _, CamelCase, ALL CAPS, US/UK/AU)", async () => {
    const inputs = [
      "`becuase` ",
      "```\nbecuase\n``` ",
      "/becuase ",
      "https://becuase.example.com ",
      "src/becuase.js ",
      "becuase2 ",
      "my_becuase ",
      "becuaseNow ",
      "BECUASE ",
      "colour organise centre aluminium ",
    ];
    for (const s of inputs) {
      await clearComposer();
      await typeString(s);
      const got = await page.evaluate(`document.getElementById("composer").value`);
      assert.equal(got, s, `skip rule must preserve: ${JSON.stringify(s)}`);
    }
    // @mention: insert "@becuase" then press real Space — auto-correct must leave @becuase untouched
    await clearComposer();
    await page.evaluate(`(() => { const c = document.getElementById("composer"); c.focus(); c.value = "@becuase"; c.setSelectionRange(8, 8); return true; })()`);
    await typeChar(" ");
    assert.equal(await page.evaluate(`document.getElementById("composer").value`), "@becuase ", "skip rule must preserve @mention");
  });

  test("pasted text is never auto-corrected (even when typing a space right after)", async () => {
    await clearComposer();
    // Simulate real paste via ClipboardEvent + execCommand insertText after paste event
    await page.evaluate(`(() => {
      const c = document.getElementById("composer");
      c.focus();
      const dt = new DataTransfer();
      dt.setData("text/plain", "occurence");
      c.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
      document.execCommand("insertText", false, "occurence");
      return true;
    })()`);
    await typeChar(" ");
    assert.equal(await page.evaluate(`document.getElementById("composer").value`), "occurence ");
  });

  test("right-click on misspelled word shows dark menu with suggestions, replaces only that word, Ctrl+Z restores; fine word has no suggestions section", async () => {
    await clearComposer();
    await page.evaluate(`(() => {
      const c = document.getElementById("composer");
      c.focus();
      document.execCommand("insertText", false, "hello enviroment world");
      c.setSelectionRange(c.value.length, c.value.length);
      return true;
    })()`);

    const labels = await rightClickWordIn("#composer", "enviroment");
    assert.equal(labels[0], "environment", `expected "environment" first, got: ${labels.join(", ")}`);
    assert.ok(labels.includes("Add to dictionary"));
    assert.ok(labels.includes("Ignore"));
    assert.ok(labels.includes("Cut") && labels.includes("Copy") && labels.includes("Paste") && labels.includes("Select All"));

    // Pick top suggestion -> replaces ONLY that word
    await page.evaluate(`document.querySelector(".ctx-menu .ctx-item").click(); true`);
    assert.equal(await page.evaluate(`document.getElementById("composer").value`), "hello environment world");

    // Ctrl+Z keeps normal undo working after right-click replacement
    await pressKey("z", "KeyZ", 90, 2);
    assert.equal(await page.evaluate(`document.getElementById("composer").value`), "hello enviroment world");

    // Right-click a fine word -> no suggestions section
    const fineLabels = await rightClickWordIn("#composer", "hello");
    assert.ok(!fineLabels.includes("Add to dictionary"), `no Add to dictionary on fine word: ${fineLabels.join(", ")}`);
    assert.ok(!fineLabels.includes("Ignore"), `no Ignore on fine word: ${fineLabels.join(", ")}`);
    assert.equal(fineLabels[0], "Cut");
    await pressKey("Escape", "Escape", 27, 0);
  });

  test("right-click suggestions work in other editable fields (Edit & Resend box and split-pane mini composer)", async () => {
    await page.evaluate(`document.querySelector("[data-edit-msg]")?.click(); true`);
    await page.waitFor(`!!document.querySelector(".msg-edit-ta")`, 5000);
    const labels = await rightClickWordIn(".msg-edit-ta", "enviroment");
    assert.equal(labels[0], "environment");
    await page.evaluate(`document.querySelector(".ctx-menu .ctx-item").click(); true`);
    assert.equal(await page.evaluate(`document.querySelector(".msg-edit-ta").value`), "Check the environment soon");
    await page.evaluate(`document.querySelector("[data-edit-cancel]")?.click(); true`);

    // Split-pane mini composer (.cp-form textarea) using an existing seeded thread
    const splitTid = store.state.threads.find((t) => t.id !== tid)?.id || tid;
    await page.evaluate(`window.__hmd.dock.reopen(${JSON.stringify(`chat:${splitTid}`)}, "chat"); true`);
    await page.waitFor(`!!document.querySelector(".cp-form textarea")`, 5000);
    await page.evaluate(`(() => {
      const ta = document.querySelector(".cp-form textarea");
      ta.focus();
      document.execCommand("insertText", false, "fix definately here");
      return true;
    })()`);
    const spLabels = await rightClickWordIn(".cp-form textarea", "definately");
    assert.equal(spLabels[0], "definitely");
    await page.evaluate(`document.querySelector(".ctx-menu .ctx-item").click(); true`);
    assert.equal(await page.evaluate(`document.querySelector(".cp-form textarea").value`), "fix definitely here");
    await page.evaluate(`window.__hmd.dock.closePane(${JSON.stringify(`chat:${splitTid}`)}); true`);
  });

  test("Add to dictionary persists across reload; Ignore silences word for session only", async () => {
    await clearComposer();
    await page.evaluate(`(() => {
      const c = document.getElementById("composer");
      c.focus();
      document.execCommand("insertText", false, "flurbnix zorbqux");
      return true;
    })()`);

    // Add "flurbnix" to personal dictionary
    const l1 = await rightClickWordIn("#composer", "flurbnix");
    assert.ok(l1.includes("Add to dictionary"));
    await page.evaluate(`[...document.querySelectorAll(".ctx-menu .ctx-item")].find((b) => b.textContent.includes("Add to dictionary")).click(); true`);
    await sleep(250);
    assert.ok(store.state.settings.spellDictionary.includes("flurbnix"), "saved in app data state.json");

    // Right-clicking "flurbnix" now has no suggestions section
    const l2 = await rightClickWordIn("#composer", "flurbnix");
    assert.ok(!l2.includes("Add to dictionary"));
    await pressKey("Escape", "Escape", 27, 0);

    // Ignore "zorbqux" for session only
    const l3 = await rightClickWordIn("#composer", "zorbqux");
    assert.ok(l3.includes("Ignore"));
    await page.evaluate(`[...document.querySelectorAll(".ctx-menu .ctx-item")].find((b) => b.textContent.includes("Ignore")).click(); true`);
    const l4 = await rightClickWordIn("#composer", "zorbqux");
    assert.ok(!l4.includes("Ignore"));
    assert.ok(!store.state.settings.spellDictionary.includes("zorbqux"), "Ignore must not persist to spellDictionary");
    await pressKey("Escape", "Escape", 27, 0);

    // Reload page: "flurbnix" stays known from persisted personal dictionary
    await page.openThread(tid);
    await clearComposer();
    await page.evaluate(`(() => {
      const c = document.getElementById("composer");
      c.focus();
      document.execCommand("insertText", false, "flurbnix");
      return true;
    })()`);
    const afterReload = await rightClickWordIn("#composer", "flurbnix");
    assert.ok(!afterReload.includes("Add to dictionary"), "personal dictionary survived reload");
    await pressKey("Escape", "Escape", 27, 0);
  });

  test("Settings switch disables live auto-correct when turned off, and Enter sends text plus corrections when on", async () => {
    // Open Settings -> turn off Live spelling auto-correct
    await page.evaluate(`document.getElementById("btnSettings").click(); true`);
    await page.waitFor(`!!document.querySelector("[data-spell-autocorrect]")`, 5000);
    assert.equal(await page.evaluate(`document.querySelector("[data-spell-autocorrect]").checked`), true, "defaults ON");
    await page.evaluate(`(() => {
      const i = document.querySelector("[data-spell-autocorrect]");
      i.checked = false;
      i.dispatchEvent(new Event("change"));
      return true;
    })()`);
    await sleep(250);
    assert.equal(store.state.settings.spellAutoCorrect, false);
    await page.evaluate(`document.querySelector(".set-close").click(); true`);

    // With switch OFF, typo is NOT auto-corrected
    await clearComposer();
    await typeString("accomodate ");
    assert.equal(await page.evaluate(`document.getElementById("composer").value`), "accomodate ");

    // Turn switch back ON
    await page.evaluate(`document.getElementById("btnSettings").click(); true`);
    await page.waitFor(`!!document.querySelector("[data-spell-autocorrect]")`, 5000);
    await page.evaluate(`(() => {
      const i = document.querySelector("[data-spell-autocorrect]");
      i.checked = true;
      i.dispatchEvent(new Event("change"));
      return true;
    })()`);
    await sleep(250);
    assert.equal(store.state.settings.spellAutoCorrect, true);
    await page.evaluate(`document.querySelector(".set-close").click(); true`);

    // Type a message with a mid-sentence typo + end-of-message typo and press Enter -> sends corrected text!
    await clearComposer();
    await typeString("teh goverment");
    assert.equal(await page.evaluate(`document.getElementById("composer").value`), "the goverment");
    await pressKey("Enter", "Enter", 13, 0);
    await page.waitFor(`document.getElementById("composer").value === ""`, 5000);
    const userMsgs = store.getMessages(tid).filter((m) => m.role === "user").map((m) => m.text);
    assert.equal(userMsgs[userMsgs.length - 1], "the government", "Enter sends typed text plus final-word correction");
    // the Queen run is dispatched asynchronously (~100 ms) after the message lands: wait for it (bounded, 5 s)
    for (let i = 0; i < 100 && !fake.starts.length; i++) await sleep(50);
    assert.ok(fake.starts.length >= 1, "handled by fake runner only (zero real CLI processes)");
    assert.deepEqual(page.errors, [], "zero page errors");
  });
});
