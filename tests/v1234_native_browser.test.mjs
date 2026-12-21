// v1.2.34 native Browser page (docked WebView2): security wiring of the shell, the hide / show state machine, the shared
// address bar rules, and the whole panel in headless Chrome against a mocked desktop shell.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createNativeView } from "../web/native_view.js";
import { resolveAddressInput } from "../web/address_bar.js";
import * as engine from "../server/browser_engine.mjs";
import { pageBounds, nextZoom } from "../web/browser_panel.js";
import { overlaps } from "../web/airspace.js";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8").replace(/\r\n/g, "\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const COMMANDS = ["open", "bounds", "visible", "nav", "capture", "close"].map((c) => `browser_native_${c}`);
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

describe("native browser: shell wiring and isolation", () => {
  const rs = read("src-tauri", "src", "native_browser.rs"); const lib = read("src-tauri", "src", "lib.rs");
  const cap = JSON.parse(read("src-tauri", "capabilities", "default.json"));
  const fn = (src, name) => { const a = src.search(new RegExp(`fn ${name}\\b`)); assert.ok(a >= 0, name); return src.slice(a, src.indexOf("\n}\n", a)); };

  test("tauri's multi-webview support is compiled in", () => {
    assert.match(read("src-tauri", "Cargo.toml"), /^tauri = \{ version = "2", features = \["tray-icon", "unstable"\] \}/m);
  });
  test("the page gets no permission: the capability names webviews, never a window the page is a child of", () => {
    assert.equal(cap.windows, undefined, "a window label would also grant every child webview of main");
    assert.deepEqual([...cap.webviews].sort(), ["main", "popout-*", "reveal", "splash"]);
    for (const w of cap.webviews) assert.ok(!new RegExp(`^${w.replace("*", ".*")}$`).test("browser-native"), w);
    for (const f of fs.readdirSync(path.join(ROOT, "src-tauri", "capabilities"))) assert.ok(f === "default.json", `unexpected capability ${f}`);
  });
  test("all six commands are registered, built, permitted, and only answer the main webview", () => {
    const handler = /generate_handler!\[([^\]]*)\]/.exec(lib)[1];
    for (const c of COMMANDS) {
      assert.ok(handler.includes(`native_browser::${c}`), c);
      assert.ok(read("src-tauri", "build.rs").includes(`"${c}"`), `build.rs ${c}`);
      assert.ok(cap.permissions.includes(`allow-${c.replace(/_/g, "-")}`), `capability ${c}`);
      assert.match(fn(rs, c), /only_host\(&webview\)\?;/, `${c} checks its caller`);
    }
  });
  test("the URL guard covers the typed address, every navigation and every new window", () => {
    for (const c of ["browser_native_open", "browser_native_nav", "popup_policy"]) assert.match(fn(rs, c), /validate_native_browser_url\(/, c);
    assert.match(rs, /\.on_navigation\(move \|u\| validate_native_browser_url\(u\.as_str\(\), port\)\.is_ok\(\)\)/);
    assert.match(rs, /\.on_new_window\(move \|u, features\| match popup_policy\(/);
  });
  test("own persistent profile in the app's data folder; created only after the start-up reveal", () => {
    assert.match(rs, /const PROFILE_DIR: &str = "browser-profile-native";/);
    assert.match(rs, /data_dir\(\)[\s\S]{0,80}\.join\(PROFILE_DIR\)/); assert.match(rs, /\.data_directory\(profile\)/);
    assert.match(fn(rs, "browser_native_open"), /revealed\.load\(Ordering::SeqCst\)[\s\S]*create\(&app, &id, url, port, at\)/);
  });
  test("side effects of a second webview in the main window are handled", () => {
    assert.ok(!lib.includes('get_webview_window("main")'), "returns nothing once main holds two webviews (tray, reveal, notifications)");
    assert.equal(lib.match(/ {4}restore_resize_borders\(&(?:main|win)\);/g).length, 2, "frameless main + pop-out windows keep their resize edges");
    assert.match(fn(rs, "create"), /raise_resize_borders\(&window\);/);
    assert.match(lib, /WindowEvent::Moved\(_\) = event \{\s+native_browser::notify_moved\(window\);/);
    assert.match(lib, /RunEvent::Exit[\s\S]{0,300}native_browser::close_page\(handle\);/);
  });
});

/** A fake desktop shell that keeps the same state as native_browser.rs. */
function fakeShell({ captureMs = 0 } = {}) {
  const s = { calls: [], exists: false, visible: false, url: "", bounds: null, captureMs, fail: null };
  s.invoke = async (cmd, a = {}) => {
    s.calls.push([cmd.replace("browser_native_", ""), a]);
    if (s.fail?.(cmd, a)) throw s.fail(cmd, a);
    if (cmd === "browser_native_open") { await sleep(1); Object.assign(s, { exists: true, visible: true, url: a.url, bounds: [a.x, a.y, a.width, a.height] }); return; }
    if (cmd === "browser_native_close") { s.exists = s.visible = false; return; }
    if (!s.exists) throw "no page is open";
    if (cmd === "browser_native_bounds") s.bounds = [a.x, a.y, a.width, a.height];
    if (cmd === "browser_native_visible") s.visible = a.visible;
    if (cmd === "browser_native_nav" && a.action === "go") s.url = a.url;
    if (cmd === "browser_native_capture") { if (s.captureMs) await sleep(s.captureMs); if (!s.visible) throw "the page is not visible right now"; return PNG; }
  };
  s.names = () => s.calls.map((c) => c[0]);
  return s;
}
const rig = async (opts = {}) => {
  const shell = fakeShell(opts); const stills = []; const box = { x: 10, y: 20, width: 800, height: 600 };
  const view = createNativeView({ invoke: shell.invoke, measure: () => ({ ...box }), still: (d) => { stills.push(d ? "on" : "off"); }, stillMaxMs: 40 });
  await view.setActive(true); await view.open("https://example.com/"); shell.calls.length = 0;
  return { shell, view, stills, box };
};

describe("native browser: on screen only when nothing of Hivemind's is above it", () => {
  test("hides on the first reason, stays hidden until the last one is gone, then returns to the current place", async () => {
    const { shell, view, stills, box } = await rig();
    assert.equal(shell.visible, true);
    await view.setObscured("modal", true); assert.equal(shell.visible, false); assert.deepEqual(shell.names(), ["capture", "visible"]); assert.deepEqual(stills, ["on"]);
    for (const r of ["menu", "drag", "autohide"]) await view.setObscured(r, true);
    Object.assign(box, { x: 50, width: 500 });
    for (const r of ["modal", "drag", "menu"]) { await view.setObscured(r, false); assert.equal(shell.visible, false, `still covered after ${r}`); }
    assert.deepEqual(shell.names(), ["capture", "visible"], "nothing sent while covered");
    await view.setObscured("autohide", false);
    assert.equal(shell.visible, true); assert.deepEqual(shell.bounds, [50, 20, 500, 600]); assert.deepEqual(stills, ["on", "off"]);
    assert.deepEqual(shell.names().slice(2), ["bounds", "visible"], "placed before it shows");
    await view.setObscured("menu", true); await view.setObscured("menu", true); await view.setObscured("menu", false); assert.equal(shell.visible, true, "a reason set twice counts once");
  });
  test("a hidden panel never shows the page, whatever clears or opens meanwhile", async () => {
    const { shell, view } = await rig();
    await view.setActive(false); assert.equal(shell.visible, false); assert.deepEqual(shell.names(), ["visible"], "no picture for a tab switch");
    await view.setObscured("menu", true); await view.setObscured("menu", false); await view.sync(); assert.equal(shell.visible, false);
    await view.open("https://example.org/"); assert.equal(shell.visible, false); assert.equal(shell.url, "https://example.org/");
    await view.setObscured("modal", true); await view.setActive(true); assert.equal(shell.visible, false, "back on the tab, dialog still open");
    await view.setObscured("modal", false); assert.equal(shell.visible, true);
  });
  test("first page created while something covers it ends up hidden", async () => {
    const shell = fakeShell(); const view = createNativeView({ invoke: shell.invoke, measure: () => ({ x: 0, y: 0, width: 9, height: 9 }) });
    await view.setActive(true); await view.setObscured("modal", true); await view.open("https://example.com/");
    assert.equal(shell.visible, false); await view.setObscured("modal", false); assert.equal(shell.visible, true);
  });
  test("a slow picture never holds the page in front; leaving the tab does not wait for it at all", async () => {
    const { shell, view, stills } = await rig({ captureMs: 400 });
    let t = performance.now(); await view.setObscured("modal", true); assert.ok(performance.now() - t < 250, "bounded"); assert.equal(shell.visible, false); assert.deepEqual(stills, []);
    await view.setObscured("modal", false);
    t = performance.now(); view.setObscured("menu", true); await sleep(1); await view.setActive(false); assert.ok(performance.now() - t < 35, "cut short"); assert.equal(shell.visible, false);
  });
  test("a menu that opens and closes at once leaves the page showing; 60 random changes always settle right", async () => {
    const { shell, view } = await rig({ captureMs: 3 });
    view.setObscured("menu", true); await view.setObscured("menu", false); await view.sync(); assert.equal(shell.visible, true);
    const R = ["drag", "modal", "menu", "autohide", "notice"]; let seed = 7; const rnd = (n) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
    for (let i = 0; i < 60; i++) { const k = rnd(6); if (k === 5) view.setActive(rnd(2) === 1); else view.setObscured(R[k], rnd(2) === 1); if (rnd(4) === 0) await sleep(rnd(5)); }
    await view.sync(); assert.equal(shell.visible, view.active && view.obscureReasons.size === 0);
    for (const r of R) view.setObscured(r, false); await view.setActive(true); assert.equal(shell.visible, true);
  });
  test("commands never overlap, and close forgets the page", async () => {
    const { shell, view } = await rig(); let busy = 0; let worst = 0; const inner = shell.invoke;
    const v2 = createNativeView({ invoke: async (c, a) => { worst = Math.max(worst, ++busy); await sleep(2); try { return await inner(c, a); } finally { busy--; } }, measure: () => ({ x: 1, y: 1, width: 50, height: 50 }) });
    await v2.setActive(true); await v2.open("https://example.com/"); v2.setObscured("menu", true); v2.setObscured("menu", false); v2.setObscured("drag", true); await v2.sync(); assert.equal(worst, 1);
    await view.close(); assert.equal(view.loaded, false); assert.equal(shell.exists, false); await assert.rejects(view.capture(), /not visible/);
    await view.setActive(false); await view.setActive(true); assert.equal(shell.visible, false);
  });
  test("a page the shell lost is created again; a refused address is reported", async () => {
    const { shell, view } = await rig(); shell.exists = false;
    await view.open("https://example.net/"); assert.equal(shell.exists, true); assert.equal(shell.url, "https://example.net/");
    shell.fail = (c, a) => (a.url ? "blocked: the built-in browser can never open Hivemind Desktop's own local server" : null);
    await assert.rejects(view.open("http://127.0.0.1:4789/"), (e) => /^blocked:/.test(String(e))); assert.equal(view.loaded, true);
  });
  test("geometry helpers: whole device pixels inside the window, zoom steps, overlap", () => {
    assert.deepEqual(pageBounds({ left: 10.4, top: 20.6, right: 110.4, bottom: 5000 }, 1000, 800, 1), { x: 10, y: 21, width: 100, height: 779 });
    const b = pageBounds({ left: 33.3, top: 7.7, right: 501.1, bottom: 300.2 }, 1000, 800, 1.25); for (const v of Object.values(b)) assert.ok(Math.abs(v * 1.25 - Math.round(v * 1.25)) < 1e-6, String(v));
    assert.deepEqual([nextZoom(1, 1), nextZoom(1, -1), nextZoom(2.5, 1), nextZoom(0.5, -1), nextZoom(1.1000000238, 1)], [1.1, 0.9, 2.5, 0.5, 1.25]);
    const r = (left, top, right, bottom) => ({ left, top, right, bottom, width: right - left, height: bottom - top });
    assert.equal(overlaps(r(0, 0, 10, 10), r(9, 9, 20, 20)), true); assert.equal(overlaps(r(0, 0, 10, 10), r(10, 0, 20, 10)), false); assert.equal(overlaps(r(5, 5, 5, 5), r(0, 0, 9, 9)), false);
  });
});

describe("native browser: one address bar for both views", () => {
  test("Chrome rules, and the server uses the very same function", () => {
    assert.equal(engine.resolveAddressInput, resolveAddressInput);
    const u = (t, o) => resolveAddressInput(t, o).url;
    assert.equal(u("youtube"), "https://www.google.com/search?q=youtube"); assert.equal(u("youtube", { ctrlEnter: true }), "https://www.youtube.com/");
    assert.equal(u("youtube.com"), "https://youtube.com"); assert.equal(u("localhost:3000"), "http://localhost:3000"); assert.equal(u("how to keep bees"), "https://www.google.com/search?q=how%20to%20keep%20bees");
    for (const bad of ["file:///C:/x", "javascript:alert(1)", "data:text/html,x", "chrome://settings"]) assert.throws(() => resolveAddressInput(bad), /only http/, bad);
  });
});

const BROWSER = findBrowser();
// the part of the desktop shell the panel talks to, with the state native_browser.rs would have
const SHELL_JS = `(() => {
  const n = window.__native = { calls: [], exists: false, visible: false, url: "", bounds: null, refuse: sessionStorage.getItem("refuse") === "1" };
  // every transformCallback gets its own id and plugin:event|listen keeps an ARRAY of handlers per event, like Tauri:
  // the v1.3.19 drag-drop listeners register after the browser's and must not replace it
  const cbs = new Map(); const listeners = {}; let nextCb = 1;
  window.__listeners = listeners;
  window.__fire = (payload) => { for (const id of listeners["browser-native-event"] || []) cbs.get(id)?.({ event: "browser-native-event", payload }); return true; };
  window.__TAURI_INTERNALS__ = { transformCallback: (f) => { const id = nextCb++; cbs.set(id, f); return id; }, invoke: async (c, a = {}) => {
    if (c === "plugin:event|listen") { (listeners[a.event] ||= []).push(a.handler); return a.handler; }
    if (!c.startsWith("browser_native_")) return c === "win_get_start_with_windows" ? false : null;
    const k = c.slice(15); n.calls.push([k, a]);
    // v2.3 (BRW-03/04): background agent tabs (browser_native_agent_action / browser_native_snapshot) never touch the front page
    if (k === "agent_action") { if (a.action === "navigate") n.agentUrl = a.url; return { ok: true, action: a.action, url: n.agentUrl || "", title: "Agent page" }; }
    if (k === "snapshot") return { url: n.agentUrl || "", title: "Agent page", text: "hello agent", links: [], interactive: [{ ref: "1", tag: "button", name: "Go" }], screenshot: null };
    if (k === "open") { if (n.refuse) throw "Command browser_native_open not found"; Object.assign(n, { exists: true, visible: true, url: a.url, bounds: a }); return null; }
    if (k === "close") { n.exists = n.visible = false; return null; }
    if (!n.exists) throw "no page is open";
    if (k === "bounds") n.bounds = a; if (k === "visible") n.visible = a.visible; if (k === "nav" && a.action === "go") n.url = a.url;
    return k === "capture" ? ${JSON.stringify(PNG)} : null;
  } };
})()`;

describe("native browser: the panel in headless Chrome (mocked desktop shell)", { skip: BROWSER ? false : "no Chrome / Edge on this machine" }, () => {
  let demo; let page; const ev = (e) => page.evaluate(e);
  const shown = (want, why) => page.waitFor(`window.__native.visible === ${want}`, 4000).catch(() => assert.fail(`page should be ${want ? "visible" : "hidden"}: ${why}`));
  const reload = async () => { await ev("location.reload(); true"); await sleep(400); await page.waitFor("document.readyState === 'complete' && !!window.__hmd && document.querySelectorAll('#dock .dock-pane').length > 0"); await sleep(500); };
  const tab = (id) => ev(`document.querySelector('.tab[data-tab="${id}"]').click(); true`);
  before(async () => {
    demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app"] }, serverOptions: { requireAuth: true } });
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`);
  });
  after(async () => { await page?.close(); await demo?.close(); await rmDirRetry(demo?.dataDir); });

  test("a plain browser tab shows the honest host-only notice (v2.3: no hidden browser, no live picture)", async () => {
    assert.equal(await ev("window.__hmd.browserPanel.isNative()"), false);
    assert.equal(await ev("document.querySelectorAll('.br-native-only, .br-mode, canvas.br-canvas').length"), 0, "no desktop-only controls, no screencast canvas");
    assert.equal(await ev("document.querySelector('.br-hostonly').hidden"), false);
    assert.equal(await ev("document.querySelector('.br-hostonly-title').textContent"), "The built-in Browser lives in the main Hivemind window");
  });
  test("in the desktop app a typed word opens as a Google search in the native page, 1:1 over the stage", async () => {
    await page.S("Page.addScriptToEvaluateOnNewDocument", { source: SHELL_JS }); await reload(); await tab("browser"); await sleep(300);
    assert.equal(await ev("window.__hmd.browserPanel.isNative()"), true);
    await ev(`(() => { const i = document.querySelector(".br-url"); i.focus(); i.value = "youtube"; i.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); return true; })()`);
    await shown(true, "opened"); assert.equal(await ev("window.__native.url"), "https://www.google.com/search?q=youtube");
    await ev(`(() => { const i = document.querySelector(".br-url"); i.value = "youtube"; i.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true })); return true; })()`);
    await page.waitFor(`window.__native.url === "https://www.youtube.com/"`);
    assert.equal(await ev("window.__native.calls.filter((c) => c[0] === 'open').length"), 1, "the same page is reused");
    await ev(`window.__hmd.browserPanel.open("file:///C:/x"); true`); await sleep(150); assert.equal(await ev("window.__native.url"), "https://www.youtube.com/", "file: never reaches the shell");
  });
  test("place follows the stage at 85 %, 120 % and 100 % UI scale", async () => {
    const unit = (await ev("window.__hmd.appearance().scale")) > 10 ? 1 : 100;
    for (const z of [85, 120, 100]) {
      await ev(`window.__hmd.setAppearance({ scale: ${z / unit} }); true`); await sleep(900);
      const r = await ev(`(() => { const s = document.getElementById("browserStage"); const b = window.__hmd.browserPanel.getBounds(); const n = window.__native.bounds; const hit = (x, y) => s.contains(document.elementFromPoint(x, y));
        return { b, n, inside: [hit(b.x + 14, b.y + 3), hit(b.x + b.width - 14, b.y + b.height - 14)], outside: [hit(b.x + 14, b.y - 3), hit(b.x - 14, b.y + 14)] }; })()`);
      for (const k of ["x", "y", "width", "height"]) assert.equal(r.n[k], r.b[k], `${z} %: ${k}`);
      assert.deepEqual([r.inside, r.outside], [[true, true], [false, false]], `${z} %: window pixels, not zoomed ones ${JSON.stringify(r.b)}`);
    }
  });
  test("Settings, a dialog, Quick Search, a menu over the page, a drag and an auto-hidden column each hide it and give it back", async () => {
    const cases = [
      ["modal", "Settings", `document.querySelector("#btnSettings").click()`, `window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))`],
      ["modal", "confirm", `void window.__hmd.confirmBox({ title: "Sure?", message: "x" })`, `window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))`],
      ["modal", "Quick Search", `window.__hmd.quickSearch()`, `(document.querySelector(".qs-back input") || document.body).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`],
      ["menu", "context menu", `(() => { const r = document.querySelector(".br-bar").getBoundingClientRect(); document.querySelector(".br-bar").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + 60, clientY: r.bottom - 4 })); })()`, `document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`],
      ["drag", "panel drag", `document.body.classList.add("dock-dragging")`, `document.body.classList.remove("dock-dragging")`],
      ["autohide", "auto-hidden column", `document.body.insertAdjacentHTML("beforeend", '<div class="ah-cell ah-open" id="ahT"></div>')`, `document.getElementById("ahT").remove()`],
      ["notice", "anything else on top", `(() => { const r = document.getElementById("browserStage").getBoundingClientRect(); const d = document.createElement("div"); d.id = "novel"; d.style.cssText = "position:fixed;z-index:999;left:" + r.left + "px;top:" + r.top + "px;width:" + r.width + "px;height:60px"; document.body.append(d); })()`, `document.getElementById("novel").remove()`],
    ];
    for (const [reason, name, on, off] of cases) {
      await shown(true, `before ${name}`); await ev(`${on}; true`); await shown(false, name);
      const st = await ev(`({ r: window.__hmd.browserPanel.nativeState.reasons, still: !document.querySelector(".br-still").hidden })`);
      assert.ok(st.r.includes(reason), `${name}: ${st.r}`); assert.equal(st.still, true, `${name}: a still picture stands in`);
      await ev(`${off}; true`); await shown(true, `after ${name}`);
    }
    await page.waitFor(`document.querySelector(".br-still").hidden`);
  });
  test("a toast moves out of the way instead of freezing the page; toolbar tips open above the bar", async () => {
    await ev(`(() => { const t = document.getElementById("toast"); const r = document.getElementById("browserStage").getBoundingClientRect(); t.hidden = false; t.textContent = "hello"; t.style.left = (r.left + r.width / 2) + "px"; return true; })()`);
    await page.waitFor(`document.getElementById("toast").classList.contains("over-page")`); await sleep(150);
    const r = await ev(`({ visible: window.__native.visible, toast: document.getElementById("toast").getBoundingClientRect().bottom, stage: window.__hmd.browserPanel.getBounds().y })`);
    assert.equal(r.visible, true); assert.ok(r.toast <= r.stage, JSON.stringify(r));
    await ev(`(() => { const t = document.getElementById("toast"); t.hidden = true; t.style.left = ""; return true; })()`); await page.waitFor(`!document.getElementById("toast").classList.contains("over-page")`);
    const c = await ev(`(() => { const r = document.querySelector('[data-br="more"]').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    await page.hoverAt(c.x, c.y); await page.waitFor(`!document.getElementById("tooltip").hidden`);
    assert.ok(await ev(`document.getElementById("tooltip").getBoundingClientRect().bottom <= document.querySelector(".br-bar").getBoundingClientRect().top`)); await sleep(200); assert.equal(await ev("window.__native.visible"), true);
    await page.hoverAt(5, 5);
  });
  test("another tab hides it at once; coming back shows the same page", async () => {
    const opens = await ev("window.__native.calls.filter((c) => c[0] === 'open').length");
    await ev(`window.__hmd.browserPanel.setActive(false); true`); await shown(false, "panel hidden"); await ev(`document.body.classList.add("dock-dragging"); document.body.classList.remove("dock-dragging"); true`); await sleep(200);
    assert.equal(await ev("window.__native.visible"), false); await ev(`window.__hmd.browserPanel.setActive(true); true`); await shown(true, "panel back");
    assert.equal(await ev("window.__native.calls.filter((c) => c[0] === 'open').length"), opens);
  });
  test("events keep the address bar, title, Back and zoom in step; the toolbar drives the page", async () => {
    await ev(`document.querySelector(".br-url").blur(); __fire({ kind: "load", url: "https://example.com/a", loading: true }); true`); assert.equal(await ev(`document.querySelector(".br-progress").hidden`), false);
    await ev(`__fire({ kind: "nav", url: "https://example.com/watch?v=1", canGoBack: true, canGoForward: false }); __fire({ kind: "title", title: "Demo video" }); __fire({ kind: "done", ok: true }); __fire({ kind: "zoom", zoom: 1.25 }); true`);
    assert.deepEqual(await ev(`({ u: document.querySelector(".br-url").value, t: __hmd.browserPanel.state.title, back: document.querySelector('[data-br="back"]').disabled, fwd: document.querySelector('[data-br="forward"]').disabled, z: document.querySelector(".br-zoomv").textContent, p: document.querySelector(".br-progress").hidden })`),
      { u: "https://example.com/watch?v=1", t: "Demo video", back: false, fwd: true, z: "125%", p: true });
    await ev(`window.__native.calls.length = 0; for (const k of ["back", "reload", "zoom-in"]) document.querySelector('[data-br="' + k + '"]').click(); document.querySelector('[data-br="more"]').click(); document.querySelector('[data-br="devtools"]').click(); true`); await sleep(150);
    assert.deepEqual(await ev(`window.__native.calls.filter((c) => c[0] === "nav").map((c) => c[1])`), [{ action: "back" }, { action: "reload" }, { action: "zoom", zoom: 1.5 }, { action: "devtools" }]);
  });
  test("an address that does not exist is tried with www., then searched", async () => {
    await ev(`window.__hmd.browserPanel.open("no-such-hive.com").then(() => true)`); assert.equal(await ev("window.__native.url"), "https://no-such-hive.com");
    await ev(`__fire({ kind: "done", ok: false, unreachable: true }); true`); await page.waitFor(`window.__native.url === "https://www.no-such-hive.com"`);
    await ev(`__fire({ kind: "done", ok: false, unreachable: true }); true`); await page.waitFor(`window.__native.url === "https://www.google.com/search?q=no-such-hive.com"`);
    await ev(`__fire({ kind: "done", ok: false, unreachable: true }); true`); await sleep(120); assert.equal(await ev("window.__native.url"), "https://www.google.com/search?q=no-such-hive.com", "no loop");
  });
  test("To Chat attaches the native capture; Annotate opens it in the Side Panel", async () => {
    await ev(`__fire({ kind: "nav", url: "https://www.example.com/a", canGoBack: false, canGoForward: false }); window.__native.calls.length = 0; document.querySelector('[data-br="more"]').click(); document.querySelector('[data-br="capture"]').click(); true`);
    await page.waitFor(`document.getElementById("attachments")?.textContent.includes("example.com.png") || document.querySelector(".composer-wrap").textContent.includes("example.com.png")`, 6000);
    assert.deepEqual(await ev(`window.__native.calls.filter((c) => c[0] === "capture").map((c) => c[1])`), [{}], "full quality, not the quick still");
    await ev(`document.querySelector('[data-br="annotate"]').click(); true`); await page.waitFor(`[...document.images].some((i) => i.src.startsWith("data:image/png") && !i.classList.contains("br-still"))`, 6000);
    assert.equal(await ev(`window.__native.calls.filter((c) => c[0] === "capture" && !c[1]?.quick).length`), 2);
  });
  test("■ closes the page; there is no live-picture mode to switch to (v2.3 BRW-03)", async () => {
    await tab("browser"); await ev(`document.querySelector('[data-br="stop"]').click(); true`); await page.waitFor("!window.__native.exists"); assert.equal(await ev(`document.querySelector(".br-idle").hidden`), false);
    assert.equal(await ev(`document.querySelector('[data-br="mode"]')`), null);
    assert.equal(await ev("window.__hmd.browserPanel.isNative()"), true);
  });
  test("an agent request opens a background agent tab, never the front tab and never a private one (v2.3 BRW-04)", async () => {
    const before = await ev("window.__hmd.browserPanel.tabs.activeId");
    const r = await ev(`window.__hmd.browserPanel.handleAgentRequest({ requestId: "r1", action: "open_and_snapshot", url: "https://example.com/", tabId: "agent-chat", background: true })`);
    assert.equal(r.ok, true); assert.equal(r.tabId, "agent-chat"); assert.equal(r.text, "hello agent"); assert.equal(r.title, "Agent page");
    assert.equal(await ev("window.__hmd.browserPanel.tabs.activeId"), before, "the user's tab in front is never hijacked");
    assert.equal(await ev(`window.__hmd.browserPanel.tabs.tabs.find((t) => t.id === "agent-chat")?.private`), false);
    assert.deepEqual(await ev(`window.__native.calls.filter((c) => c[0] === "agent_action").map((c) => [c[1].tabId, c[1].action, c[1].url])`), [["agent-chat", "navigate", "https://example.com/"]]);
    assert.equal(await ev(`window.__native.calls.some((c) => c[0] === "open" && c[1].tabId === "agent-chat")`), false, "never through the front-tab open command");
    const click = await ev(`window.__hmd.browserPanel.handleAgentRequest({ requestId: "r2", action: "click", selector: "1", tabId: "agent-chat" })`);
    assert.equal(click.ok, true); assert.equal(click.pageUrl, "https://example.com/");
    for (const bad of [`{ action: "snapshot", tabId: "agent-chat", private: true }`, `{ action: "snapshot", tabId: "t1" }`, `{ action: "click", tabId: "agent-zzz", selector: "a" }`]) {
      assert.equal(await ev(`window.__hmd.browserPanel.handleAgentRequest(${bad}).then(() => "ran", (e) => "refused")`), "refused", bad);
    }
  });
  test("a shell whose native page fails shows an honest error — never a hidden-browser fallback (v2.3 BRW-03)", async () => {
    await ev(`sessionStorage.setItem("refuse", "1"); true`); await reload(); await tab("browser"); await sleep(200);
    await ev(`window.__hidden = []; const f = window.fetch; window.fetch = (u, o) => { if (/\\/api\\/browser\\/(?!favicon)/.test(String(u))) window.__hidden.push(String(u)); return f(u, o); }; window.__hmd.browserPanel.open("example.com"); true`);
    await page.waitFor(`!document.querySelector("#view-browser .br-err").hidden`, 6000);
    assert.match(await ev(`document.querySelector("#view-browser .br-err").textContent`), /browser_native_open/);
    assert.deepEqual(await ev("window.__hidden"), [], "no hidden-browser request");
    assert.equal(await ev("window.__hmd.browserPanel.isNative()"), true);
    await ev(`sessionStorage.removeItem("refuse"); true`);
    assert.deepEqual(page.errors, []);
  });
});
