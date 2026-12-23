// v2.6.1 Bug 2: a YouTube video never reached (or never kept) fullscreen. Entering fullscreen resizes Hivemind's window, the
// page behind it reflows, and any "something is over the page" reason hid the page — which kicked it out of fullscreen again.
// Pure state-machine tests against a fake shell that follows native_browser.rs (no window, no browser).
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createNativeView } from "../web/native_view.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(root, ...p), "utf8").replace(/\r\n/g, "\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DOCK = { x: 300, y: 80, width: 900, height: 700 }; const MONITOR = { x: 0, y: 0, width: 1920, height: 1080 };

/** The shell's side: bounds are ignored in fullscreen, a hide leaves fullscreen only when it says so. */
async function rig() {
  const s = { fs: false, wanted: false, bounds: null, pre: null, kicked: 0, calls: [], uiKnows: false, box: { ...DOCK } };
  const exit = () => { if (!s.fs) return; s.fs = false; s.bounds = s.pre; };
  s.enter = () => { s.fs = true; s.pre = s.bounds; s.bounds = MONITOR; };
  s.pageExit = exit;
  Object.defineProperty(s, "visible", { get: () => s.fs || s.wanted });
  const invoke = async (cmd, a = {}) => {
    const c = cmd.replace("browser_native_", ""); s.calls.push([c, a]);
    if (c === "open") { s.wanted = a.visible; s.bounds = { x: a.x, y: a.y, width: a.width, height: a.height }; }
    if (c === "bounds" && !s.fs) s.bounds = { ...a };
    if (c === "visible") { if (!a.visible && a.exitFullscreen === true && s.fs) { s.kicked++; exit(); } s.wanted = a.visible; }
    if (c === "nav" && a.action === "exit_fullscreen") { s.kicked++; exit(); }
    if (c === "capture") throw new Error("no picture");
  };
  const view = createNativeView({ invoke, measure: () => (s.uiKnows ? { ...MONITOR } : { ...s.box }), isFullscreen: () => s.uiKnows, stillMaxMs: 5 });
  await view.setActive(true); await view.open("https://www.youtube.com/watch?v=x"); s.calls.length = 0;
  return { s, view };
}
const NON_MODAL = ["drag", "menu", "autohide", "notice", "lens", "br-bar-ah", "sidebar-anim"];

describe("fullscreen state machine", () => {
  for (const reason of NON_MODAL) test(`"${reason}" never ends fullscreen, whether it comes before or after the UI knows`, async () => {
    const { s, view } = await rig();
    s.enter(); await view.setObscured(reason, true); // the window grew, the page event has not arrived yet
    assert.equal(s.fs, true, "still fullscreen"); assert.equal(s.kicked, 0); assert.equal(s.visible, true);
    s.uiKnows = true; await view.refit(); assert.equal(s.visible, true); assert.equal(s.wanted, true, "the UI asks for the page again");
    await view.setObscured(reason, false); await view.setObscured(reason, true); assert.equal(s.fs, true);
    s.pageExit(); s.uiKnows = false; await view.refit(); assert.equal(s.visible, false, "back in the dock the overlay counts again");
    await view.setObscured(reason, false); assert.equal(s.visible, true);
  });
  test("a page squeezed to nothing by the reflow does not end fullscreen", async () => {
    const { s, view } = await rig(); s.enter(); s.box = { x: 0, y: 0, width: 1, height: 1 }; await view.sync();
    assert.equal(s.fs, true); assert.equal(s.kicked, 0);
    s.pageExit(); s.box = { ...DOCK }; await view.refit(); assert.deepEqual(s.bounds, DOCK); assert.equal(s.visible, true);
  });
  test("a dialog ends fullscreen, also one that opens before the UI knows, and the page returns to its dock place", async () => {
    for (const knows of [false, true]) {
      const { s, view } = await rig(); s.enter(); s.uiKnows = knows;
      await view.setObscured("modal", true); assert.equal(s.fs, false, `knows=${knows}`); assert.equal(s.visible, false);
      s.uiKnows = false; await view.setObscured("modal", false); assert.equal(s.visible, true); assert.deepEqual(s.bounds, DOCK);
    }
  });
  test("a dialog over an already ignored overlay still ends fullscreen", async () => {
    const { s, view } = await rig(); s.enter(); await view.setObscured("notice", true); assert.equal(s.fs, true); // hidden only on paper
    await view.setObscured("modal", true); assert.equal(s.fs, false); assert.equal(s.visible, false);
  });
  test("leaving the Browser panel ends fullscreen", async () => {
    const { s, view } = await rig(); s.enter(); await view.setObscured("menu", true); await view.setActive(false);
    assert.equal(s.fs, false); assert.equal(s.visible, false);
  });
  test("after fullscreen the dock place is sent again even when it did not change", async () => {
    const { s, view } = await rig(); s.enter(); s.uiKnows = true; await view.refit(); s.calls.length = 0;
    s.pageExit(); s.bounds = MONITOR; s.uiKnows = false; await view.refit();
    assert.deepEqual(s.bounds, DOCK); await view.refit(); assert.equal(s.calls.filter((c) => c[0] === "bounds").length, 2);
  });
  test("60 random overlay changes around fullscreen settle right", async () => {
    const { s, view } = await rig(); let seed = 11; let activations = 0; let deactivations = 0; let toggles = 0;
    const rnd = (n) => ((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) >>> 16) % n; // exact integers, high bits only
    for (let i = 0; i < 60; i++) {
      const k = rnd(9);
      if (k === 8) { toggles++; if (s.fs) s.pageExit(); else s.enter(); s.uiKnows = s.fs; view.refit(); }
      else { const on = rnd(2) === 1; if (on) activations++; else deactivations++; view.setObscured(NON_MODAL[k % NON_MODAL.length], on); }
      if (rnd(3) === 0) await sleep(rnd(4));
    }
    assert.ok(activations > 0 && deactivations > 0 && toggles > 0, `the walk covers everything: ${JSON.stringify({ activations, deactivations, toggles })}`);
    assert.equal(s.kicked, 0); await view.refit(); if (s.fs) { s.pageExit(); s.uiKnows = false; } for (const r of NON_MODAL) view.setObscured(r, false); await view.refit();
    assert.equal(s.visible, true); assert.deepEqual(s.bounds, DOCK);
  });
});

describe("fullscreen wiring", () => {
  const rs = read("src-tauri", "src", "native_browser.rs"); const bp = read("web", "browser_panel.js"); const app = read("web", "app.js");
  test("the UI hears about fullscreen before the window changes", () => {
    const h = rs.slice(rs.indexOf("ContainsFullScreenElementChangedEventHandler::create")); const cb = h.slice(0, h.indexOf("add_ContainsFullScreenElementChanged"));
    assert.ok(cb.indexOf('"kind": "fullscreen"') > 0 && cb.indexOf('"kind": "fullscreen"') < cb.indexOf("set_page_fullscreen("), "event first, window second");
  });
  test("every hide says whether it may end fullscreen", () => {
    const src = read("web", "native_view.js"); assert.doesNotMatch(src, /browser_native_visible", \{ visible: false \}/); assert.match(src, /exitFullscreen/);
    assert.match(rs, /pub fn browser_native_visible\(webview: Webview, visible: bool, exit_fullscreen: Option<bool>\)/);
  });
  test("the Browser panel re-checks what is above the page and re-sends its place on every fullscreen change", () => {
    const at = bp.indexOf('ev.kind === "fullscreen"'); const body = bp.slice(at, at + 500); assert.match(body, /airspace\?*\.look\(\)/); assert.match(body, /view\.refit\(\)/);
    assert.match(bp, /createNativeView\(\{[^}]*isFullscreen: \(\) => fullscreen/);
  });
  test("overlay dialogs count as dialogs, and a fullscreen video never switches the layout profile", () => {
    assert.match(read("web", "airspace.js"), /const MODAL = "[^"]*\.modal-overlay/);
    const fn = app.slice(app.indexOf("function checkAspect("), app.indexOf('window.addEventListener("resize", () => { clearTimeout(aspectT)')); assert.match(fn, /screenFilled\(\)/);
  });
});

describe("Bug 3: pages load without waiting for Hivemind", () => {
  const rs = read("src-tauri", "src", "native_browser.rs"); const lib = read("src-tauri", "src", "lib.rs"); const code = rs.split("\n").map((l) => l.replace(/(^|[^:])\/\/.*$/, "$1")).join("\n");
  test("the clean User-Agent is known before the first tab exists, so no page is ever loaded twice", () => {
    const main = lib.indexOf('format!("main window: {e}")'); const seed = lib.indexOf("native_browser::seed_clean_user_agent(&main)"); assert.ok(main > 0 && seed > main && seed < lib.indexOf("let main = AsRef::<tauri::Webview>"), "seeded right after main is built");
    const watch = code.slice(code.indexOf("fn watch_page("), code.indexOf("fn watch_page(") + 6000); assert.doesNotMatch(watch, /core\.Reload\(\)|ua_known_before/); assert.match(watch, /apply_clean_user_agent\(core\);/);
    const fn = rs.slice(rs.indexOf("fn seed_clean_user_agent("), rs.indexOf("fn seed_clean_user_agent(") + 900); assert.doesNotMatch(fn, /SetUserAgent/, "Hivemind's own window keeps its User-Agent");
  });
  test("a blocked ad request costs no COM round trips for the page address or the environment, and gets an empty 204", () => {
    const at = code.indexOf("WebResourceRequestedEventHandler::create("); const h = code.slice(at, code.indexOf("add_WebResourceRequested(", at));
    assert.doesNotMatch(h, /\.Source\(|\.Environment\(\)/); assert.match(h, /respond\(ADBLOCK_BLOCKED_STATUS/); assert.match(h, /respond\(403/, "our own server stays a hard 403");
    assert.match(code, /const ADBLOCK_BLOCKED_STATUS: i32 = 204;/);
  });
  test("page memory never measures the page on every mutation", () => {
    const js = read("src-tauri", "src", "page_state_init.js"); assert.doesNotMatch(js, /new MutationObserver\(check\)|new MutationObserver\(\(\) => scheduleGp\(600\)\)/); assert.match(js, /CHECK_EVERY_MS/);
  });
});
