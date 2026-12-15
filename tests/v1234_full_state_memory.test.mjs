// v1.2.34 Full State Memory: the interface mirror (<dataDir>/ui_memory.json), unsent drafts + chat box height per
// thread, scroll spots, panel layout / folds / filters / zoom / auto-hide / Quick Launch, all back after a restart,
// even when the app comes up on another local address.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createUiMemory, UI_MEMORY_FILE } from "../server/ui_memory.mjs";
import { StateStore } from "../server/state_store.mjs";
import { memoryPlan, isMemoryKey } from "../web/ui_memory.js";
import { createComposerMemory, storableAttachment } from "../web/composer_memory.js";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const BROWSER = findBrowser();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "hmd-mem-"));
const memStorage = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), m }; };

describe("v1.2.34 unit: interface memory file", () => {
  test("merges, forgets on null, survives a restart, ignores foreign keys and the access token", () => {
    const dir = tmp();
    try {
      const a = createUiMemory(dir, { now: () => 5000 });
      a.write({ hmd_thread: "t1", hmd_tab: "diffs", other: "x", hmd_access_token: "secret", hmd_mem_at: "1" }, 4000);
      a.write({ hmd_tab: null }, 4500);
      const b = createUiMemory(dir);
      assert.deepEqual(b.read(), { at: 4500, values: { hmd_thread: "t1" } });
      assert.ok(!fs.readFileSync(path.join(dir, UI_MEMORY_FILE), "utf8").includes("secret"));
      assert.equal(a.write({ hmd_x: "1" }, 9e15).at, 5000, "a clock from the future is clamped to now");
      assert.throws(() => a.write([]), /object/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  test("a damaged file starts empty instead of failing", () => {
    const dir = tmp();
    try { fs.writeFileSync(path.join(dir, UI_MEMORY_FILE), "{oops"); assert.deepEqual(createUiMemory(dir).read(), { at: 0, values: {} }); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  test("newest copy wins at startup", () => {
    assert.equal(memoryPlan({ localAt: 0, savedAt: 0, hasLocal: false }), "none");
    assert.equal(memoryPlan({ localAt: 0, savedAt: 0, hasLocal: true }), "push", "first start after the update keeps what the browser has");
    assert.equal(memoryPlan({ localAt: 0, savedAt: 9, hasLocal: false }), "restore", "another port = empty storage");
    assert.equal(memoryPlan({ localAt: 0, savedAt: 9, hasLocal: true }), "fill");
    assert.equal(memoryPlan({ localAt: 5, savedAt: 9, hasLocal: true }), "restore");
    assert.equal(memoryPlan({ localAt: 9, savedAt: 5, hasLocal: true }), "push");
    assert.equal(memoryPlan({ localAt: 9, savedAt: 9, hasLocal: true }), "none");
    assert.ok(isMemoryKey("hmd_fold_proj_p1") && !isMemoryKey("hmd_access_token") && !isMemoryKey("hmd_mem_at") && !isMemoryKey("foo"));
  });
  test("app.js loads the memory before every other module; drafts never enter the page itself", () => {
    assert.match(read("web/app.js").split("\n")[0], /^import \{ uiMemory \} from "\.\/ui_memory\.js"/);
    assert.match(read("server/index.mjs"), /memAt: uiMemory\.at\(\)/);
  });
});

describe("v1.2.34 unit: drafts + chat box height per thread", () => {
  test("each thread keeps its own text, images and height; empty = forgotten", () => {
    const st = memStorage(); const a = createComposerMemory({ storage: st });
    a.save("t1", { text: "half a thought", attachments: [{ id: "a", name: "p.png", dataUrl: "data:image/png;base64,AA", bytes: 2 }, { name: "busy", busy: true }] });
    a.save("", { text: "new chat draft" }); a.setHeight("t1", 120.4); a.setHeight("t2", 80);
    const b = new Map(createComposerMemory({ storage: st }).all());
    assert.equal(b.get("t1").text, "half a thought");
    assert.deepEqual(b.get("t1").attachments, [{ id: "a", name: "p.png", dataUrl: "data:image/png;base64,AA", bytes: 2 }]);
    assert.equal(b.get("").text, "new chat draft");
    assert.equal(a.height("t1"), 120); assert.equal(a.height("t2"), 80); assert.equal(a.height("t3"), null);
    a.forget("t1");
    assert.ok(!new Map(a.all()).has("t1")); assert.equal(a.height("t1"), null);
  });
  test("typing does not rewrite the stored images", () => {
    const st = memStorage(); const a = createComposerMemory({ storage: st }); const att = [{ id: "a", name: "p", dataUrl: "data:x" }];
    a.save("t", { text: "1", attachments: att });
    const writes = []; const set = st.setItem; st.setItem = (k, v) => { writes.push(k); set(k, v); };
    a.save("t", { text: "12", attachments: att });
    assert.deepEqual(writes, ["hmd_drafts"]);
  });
  test("damaged storage reads as nothing; functions and open annotations are not stored", () => {
    const st = memStorage(); st.setItem("hmd_drafts", "nope"); assert.deepEqual(createComposerMemory({ storage: st }).all(), []);
    assert.equal(storableAttachment({ name: "x" }), null);
    assert.deepEqual(storableAttachment({ name: "x", text: "t", annotationTarget: "q", fn() {} }), { name: "x", text: "t" });
  });
});

describe("v1.2.34 window bounds, layout and settings reach the disk", () => {
  test("window_state.json covers the main window and every pop-out", () => {
    const rs = read("src-tauri/src/lib.rs");
    assert.match(rs, /label == "main" \|\| label\.starts_with\("popout-"\)/);
    assert.match(rs, /entry\.maximized = maximized;/);
  });
  test("a panel move made just before closing is still sent", () => {
    assert.match(read("web/app.js"), /addEventListener\("pagehide", \(\) => \{\n  if \(!layoutSaveT\) return;/);
  });
  test("Quick Launch position, auto-hide and shortcuts survive a store restart", () => {
    const dir = tmp(); const opts = { dataDir: dir, swarmStatePath: path.join(dir, "none.json") };
    try {
      const s = new StateStore(opts); s.addQuickLaunch({ label: "Docs", target: "https://example.com" }); s.updateQuickLaunch({ dock: "app-left", autoHide: true });
      const q = new StateStore(opts).getQuickLaunch();
      assert.equal(q.dock, "app-left"); assert.equal(q.autoHide, true); assert.equal(q.items[0].label, "Docs");
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("v1.2.34 real headless Chrome: everything comes back on another address with empty browser storage", { skip: BROWSER ? false : "no Chrome / Edge found" }, () => {
  let demo; let a; let b; let t1; let t2;
  before(async () => {
    demo = await startDemo({ port: 0, serverOptions: { requireAuth: true } });
    const st = demo.app.store;
    t1 = st.addThread({ projectId: demo.projectId, title: "Alpha" }).id; t2 = st.addThread({ projectId: demo.projectId, title: "Beta" }).id;
    for (const t of [t1, t2]) for (let i = 0; i < 10; i++) { st.addMessage(t, { role: "user", text: `Question ${i}` }); st.addMessage(t, { role: "queen", text: `Answer ${i}\n\n${"A line of text in the reply.\n\n".repeat(8)}` }); }
  });
  after(async () => { await a?.close(); await b?.close(); await demo?.close(); await rmDirRetry(demo?.dataDir); });
  const anchor = `(() => { const s = document.getElementById("chatScroll"); const t = s.getBoundingClientRect().top; const el = [...document.querySelectorAll("#chatList > [data-mi]")].find((e) => e.getBoundingClientRect().bottom > t); return { mi: Number(el.dataset.mi), off: Math.round(t - el.getBoundingClientRect().top) }; })()`;
  const tok = () => `/#token=${encodeURIComponent(demo.app.accessToken)}`;

  test("set things up on the first address, then open a fresh browser on a second one", async () => {
    a = await openCdpPage(`${demo.url}${tok()}`);
    await a.openThread(t2);
    await a.evaluate(`(() => { const c = document.getElementById("composer"); c.value = "draft for beta"; c.dispatchEvent(new Event("input")); return true; })()`);
    await a.openThread(t1); await sleep(700);
    assert.equal(await a.evaluate(`document.getElementById("composer").value`), "", "Alpha has no draft");
    await a.evaluate(`(() => { const c = document.getElementById("composer"); c.value = "draft for alpha"; c.dispatchEvent(new Event("input")); document.getElementById("chatScroll").scrollTop = 700; return true; })()`);
    // chat box height of Alpha by dragging its line
    const g = await a.evaluate(`(() => { const r = document.getElementById("composerResize").getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
    await a.hoverAt(...g); await a.mouse("mousePressed", ...g); await a.mouse("mouseMoved", g[0], g[1] - 40); await a.mouse("mouseMoved", g[0], g[1] - 70); await a.mouse("mouseReleased", g[0], g[1] - 70, { buttons: 0 });
    await a.evaluate(`(() => {
      localStorage.setItem("hmd_pane_zoom", JSON.stringify({ bees: 120 })); localStorage.setItem("hmd_usage_mode", "minimal"); localStorage.setItem("hmd_browser_url", "https://example.com/page");
      document.querySelector("#bees [data-toggle-finished]")?.click();
      window.__hmd.autoHide.toggle("threads"); window.__hmd.quickLaunch.setDock("app-top"); return true; })()`);
    await sleep(1200);
    const spot = await a.evaluate(anchor);
    const h = await a.evaluate(`document.getElementById("composer").style.height`);
    const folded = await a.evaluate(`localStorage.getItem("hmd_bees_finished")`);
    assert.ok(parseFloat(h) >= 90, `chat box is taller (${h})`);
    assert.deepEqual(a.errors, []);
    await a.close(); a = null;

    b = await openCdpPage(`${demo.url.replace("127.0.0.1", "localhost")}${tok()}`); // another origin + another browser profile
    await sleep(900);
    const r = await b.evaluate(`({ origin: location.host, thread: localStorage.getItem("hmd_thread"), draft: document.getElementById("composer").value, h: document.getElementById("composer").style.height,
      zoom: localStorage.getItem("hmd_pane_zoom"), usage: window.__hmd.usage.mode, bees: localStorage.getItem("hmd_bees_finished"), ah: window.__hmd.autoHide.units.map((u) => u.side), ql: window.__hmd.quickLaunch.state.placed, url: document.querySelector(".br-url").value, plan: window.__hmd.uiMemory.plan })`);
    assert.equal(r.plan, "restore");
    assert.equal(r.thread, t1); assert.equal(r.draft, "draft for alpha"); assert.equal(r.h, h, "chat box height");
    assert.equal(r.zoom, '{"bees":120}'); assert.equal(r.usage, "minimal"); assert.equal(r.bees, folded);
    assert.deepEqual(r.ah, ["left"]); assert.equal(r.ql, "app-top"); assert.equal(r.url, "https://example.com/page");
    const back = await b.evaluate(anchor);
    assert.equal(back.mi, spot.mi); assert.ok(Math.abs(back.off - spot.off) <= 3, `scroll spot ${JSON.stringify(back)} vs ${JSON.stringify(spot)}`);
    // Beta still has its own draft and the automatic height
    await b.evaluate(`document.querySelector('#threadList li[data-id="${t2}"]').click()`); await sleep(500);
    assert.equal(await b.evaluate(`document.getElementById("composer").value`), "draft for beta");
    assert.ok(parseFloat(await b.evaluate(`document.getElementById("composer").style.height`)) < 60);
    assert.deepEqual(b.errors, []);
  });
  test("the page itself never contains a draft, and the memory needs the access token", async () => {
    const html = await (await fetch(demo.url)).text();
    assert.ok(!html.includes("draft for")); assert.match(html, /"memAt":\d+/);
    assert.equal((await fetch(`${demo.url}/api/ui-memory`)).status, 401);
  });
});
