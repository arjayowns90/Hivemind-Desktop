// v1.3.0 Wave 7: Universal Webpage Top-Bar & Sidebar Drag-to-Dock + Browser Bar Slimline Tooltips.
// 100% headless / window-free / offline: never launches live GUI desktop windows or touches real user data folders.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { DEFAULT_BROWSER_SETTINGS, createBrowserStore } from "../server/browser_store.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";
import { findBrowser, stopBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8").replace(/\r\n/g, "\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BROWSER = findBrowser();

/** Lightweight standalone CDP driver for testing raw webpage fixtures (without waiting for window.__hmd). */
async function openRawCdpPage({ width = 1280, height = 800, initScript = "" } = {}) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-dock-"));
  const browser = spawn(BROWSER, [
    "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`,
    "--no-first-run", "--no-default-browser-check", "--disable-extensions",
    "--disable-background-networking", "--disable-sync", "--disable-component-update",
    "--mute-audio", `--window-size=${width},${height}`, "--force-device-scale-factor=1", "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });

  const wsUrl = await new Promise((resolve, reject) => {
    let buf = "";
    const t = setTimeout(() => reject(new Error("browser did not start")), 20000);
    browser.stderr.on("data", (c) => {
      buf += c;
      const m = /DevTools listening on (ws:\/\/\S+)/.exec(buf);
      if (m) { clearTimeout(t); resolve(m[1]); }
    });
    browser.on("exit", (code) => { clearTimeout(t); reject(new Error(`browser exited (${code})`)); });
  });

  const ws = new WebSocket(wsUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0; const pending = new Map(); let sessionId = null; const errors = [];
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id); pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message)); else p.resolve(msg.result);
      return;
    }
    if (msg.sessionId === sessionId && msg.method === "Runtime.exceptionThrown") {
      errors.push(msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text);
    }
  };
  const send = (method, params = {}, sid) => new Promise((resolve, reject) => {
    const i = ++id; pending.set(i, { resolve, reject });
    ws.send(JSON.stringify({ id: i, method, params, ...(sid ? { sessionId: sid } : {}) }));
  });
  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  ({ sessionId } = await send("Target.attachToTarget", { targetId, flatten: true }));
  const S = (m, p) => send(m, p, sessionId);
  await S("Runtime.enable"); await S("Page.enable");
  await S("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  if (initScript) await S("Page.addScriptToEvaluateOnNewDocument", { source: initScript });

  const evaluate = async (expression) => {
    const r = await S("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(`evaluate: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
    return r.result.value;
  };
  const waitFor = async (expr, ms = 10000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (await evaluate(expr)) return true;
      await sleep(60);
    }
    throw new Error(`timeout waiting for: ${expr}`);
  };
  const goto = async (url) => {
    await S("Page.navigate", { url });
    await waitFor("document.readyState === 'complete'");
    await sleep(160);
  };
  const mouse = (type, x, y, { buttons = 1, clickCount = 1 } = {}) => S("Input.dispatchMouseEvent", {
    type, x, y,
    button: type === "mouseMoved" && !buttons ? "none" : "left",
    buttons,
    clickCount: type === "mouseMoved" ? 0 : clickCount,
  });
  const drag = async (x1, y1, x2, y2, steps = 6) => {
    await mouse("mouseMoved", x1, y1, { buttons: 0 });
    await mouse("mousePressed", x1, y1, { buttons: 1, clickCount: 1 });
    for (let i = 1; i <= steps; i++) {
      const f = i / steps;
      await mouse("mouseMoved", Math.round(x1 + (x2 - x1) * f), Math.round(y1 + (y2 - y1) * f), { buttons: 1 });
      await sleep(15);
    }
    await mouse("mouseReleased", x2, y2, { buttons: 0, clickCount: 1 });
    await sleep(120);
  };
  const clickAt = async (x, y) => {
    await mouse("mouseMoved", x, y, { buttons: 0 });
    await mouse("mousePressed", x, y, { buttons: 1, clickCount: 1 });
    await mouse("mouseReleased", x, y, { buttons: 0, clickCount: 1 });
    await sleep(120);
  };
  const dblclickAt = async (x, y) => {
    await mouse("mouseMoved", x, y, { buttons: 0 });
    await mouse("mousePressed", x, y, { buttons: 1, clickCount: 1 });
    await mouse("mouseReleased", x, y, { buttons: 0, clickCount: 1 });
    await sleep(30);
    await mouse("mousePressed", x, y, { buttons: 1, clickCount: 2 });
    await mouse("mouseReleased", x, y, { buttons: 0, clickCount: 2 });
    await sleep(140);
  };
  const close = async () => { try { ws.close(); } catch { /* closed */ } await stopBrowser(browser); return rmDirRetry(profile); };
  return { S, evaluate, waitFor, goto, drag, clickAt, dblclickAt, close, errors };
}

// ====================================================================================== 1. Unit & Wiring Tests
describe("Wave 7 unit: Rust wiring, page_dock_init.js hygiene, browser_store & invariants", () => {
  test("native_browser.rs embeds page_dock_init.js, exposes configure pageBarDocking & nav actions", () => {
    const rs = read("src-tauri", "src", "native_browser.rs");
    const dockJsPath = path.join(ROOT, "src-tauri", "src", "page_dock_init.js");
    const dockJs = read("src-tauri", "src", "page_dock_init.js");

    // Syntax check page_dock_init.js directly with Node
    execFileSync(process.execPath, ["--check", dockJsPath], { stdio: "pipe", windowsHide: true });

    assert.match(rs, /include_str!\("page_dock_init\.js"\)/, "BROWSER_UX_INIT_JS embeds page_dock_init.js");
    assert.match(rs, /page_bar_docking:\s*AtomicBool/, "NativeBrowser stores page_bar_docking state");
    assert.match(rs, /page_bar_docking:\s*AtomicBool::new\(true\)/, "page_bar_docking defaults to true");
    assert.match(rs, /fn browser_native_configure\([\s\S]{0,360}page_bar_docking:\s*Option<bool>/, "browser_native_configure accepts page_bar_docking");
    assert.match(rs, /"restore_page_bars"\s*=>[\s\S]{0,140}__hmdPageDock\.restoreAll\(\)/, "browser_native_nav supports restore_page_bars");
    assert.match(rs, /"page_bar_docking"\s*=>[\s\S]{0,200}__hmdPageDock\.setEnabled/, "browser_native_nav supports page_bar_docking toggle");

    // Top-level only, closed Shadow DOM, fullscreen & print hiding, localStorage persistence
    assert.match(dockJs, /if \(window !== window\.top\) return;/);
    assert.match(dockJs, /attachShadow\(\{ mode: "closed" \}\)/);
    assert.match(dockJs, /__hmd_page_dock_v1/);
    assert.match(dockJs, /@media print/);
    assert.match(dockJs, /fullscreenElement/);
  });

  test("browser_store.mjs defaults pageBarDocking: true and persists toggling it", () => {
    assert.equal(DEFAULT_BROWSER_SETTINGS.pageBarDocking, true);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-w7-store-"));
    try {
      const store = createBrowserStore({ dataDir: dir });
      assert.equal(store.getSettings().settings.pageBarDocking, true);
      store.updateSettings({ settings: { pageBarDocking: false } });
      assert.equal(store.getSettings().settings.pageBarDocking, false);
      const reopened = createBrowserStore({ dataDir: dir });
      assert.equal(reopened.getSettings().settings.pageBarDocking, false);
      reopened.updateSettings({ settings: { pageBarDocking: true } });
      assert.equal(createBrowserStore({ dataDir: dir }).getSettings().settings.pageBarDocking, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("CSS & CSP invariants hold (zero overflow-x auto/scroll, zero inline onclick/onerror, dark .br-canvas/.br-stage)", () => {
    const css = read("web", "styles.css");
    assert.ok(!/overflow-x:\s*(auto|scroll)/.test(css), "no horizontal scrollbars in styles.css");
    assert.match(css, /\.tooltip\.tip-pill\b/, "slimline tooltip pill class present");
    assert.ok(!/\.br-canvas\s*\{[^}]*background:\s*#fff/i.test(css), ".br-canvas must not flash white #fff");
    assert.ok(!/\.br-stage\s*\{[^}]*background:\s*var\(--bg-dim/i.test(css), ".br-stage must use a real dark color, not numeric --bg-dim");
    for (const rel of [["web", "browser_panel.js"], ["web", "browser_data.js"], ["web", "browser_strip.js"], ["web", "app.js"]]) {
      const src = read(...rel);
      assert.ok(!/<[a-z][^<>]*\bon(?:click|error)\s*=/i.test(src), `no inline HTML handlers in ${rel.join("/")}`);
    }
  });
});

// ====================================================================================== 2. Headless Chrome: In-Page Engine
const YT_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>YouTube Fixture</title><style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  :root { --ytd-masthead-height: 56px; --ytd-mini-guide-width: 72px; }
  body { background: #0f0f0f; color: #fff; font-family: sans-serif; }
  #masthead-container { position: fixed; top: 0; left: 0; right: 0; height: 56px; background: #202020; z-index: 100; display: flex; align-items: center; padding: 0 16px; }
  ytd-masthead { width: 100%; height: 100%; display: flex; align-items: center; }
  ytd-mini-guide-renderer { position: fixed; top: 56px; left: 0; width: 72px; bottom: 0; background: #181818; z-index: 50; display: block; }
  ytd-page-manager { display: block; margin-top: var(--ytd-masthead-height, 56px); margin-left: var(--ytd-mini-guide-width, 72px); min-height: 700px; }
  ytd-watch-flexy { display: flex; width: 100%; min-height: 700px; }
  #primary { flex: 1 1 auto; padding: 16px; }
  #player { width: 100%; height: 420px; background: #000; }
  #player video { width: 100%; height: 100%; display: block; }
  #secondary { width: 340px; flex: 0 0 340px; min-height: 680px; background: #1a1a1a; padding: 12px; }
</style></head><body>
  <ytd-app>
    <div id="masthead-container"><ytd-masthead>YouTube Search Header</ytd-masthead></div>
    <ytd-mini-guide-renderer>Home / Shorts / Subs</ytd-mini-guide-renderer>
    <ytd-page-manager id="page-manager">
      <ytd-watch-flexy>
        <div id="primary">
          <div id="player"><video muted></video></div>
          <iframe id="childFrame" src="/iframe" width="200" height="80"></iframe>
        </div>
        <div id="secondary"><div id="secondary-inner">Up Next Recommendations</div></div>
      </ytd-watch-flexy>
    </ytd-page-manager>
  </ytd-app>
</body></html>`;

const GENERIC_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>Generic Site Fixture</title><style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { background: #111; color: #eee; font-family: sans-serif; padding-top: 64px; }
  header.site-header { position: fixed; top: 0; left: 0; right: 0; height: 64px; background: #222; z-index: 20; display: flex; align-items: center; padding: 0 20px; }
  .shell { display: flex; min-height: 736px; width: 100%; }
  aside.left-sidebar { width: 220px; flex: 0 0 220px; background: #1a1d24; padding: 16px; min-height: 736px; }
  main { flex: 1 1 auto; padding: 24px; min-height: 736px; }
  main video { width: 320px; height: 180px; display: block; background: #000; }
  aside.right-sidebar { width: 260px; flex: 0 0 260px; background: #1c1924; padding: 16px; min-height: 736px; }
</style></head><body>
  <header class="site-header">Universal Top Navigation</header>
  <div class="shell">
    <aside class="left-sidebar">Left Nav Links</aside>
    <main><article><h1>Main Document</h1><video muted></video></article></main>
    <aside class="right-sidebar">Right TOC &amp; Info</aside>
  </div>
</body></html>`;

const IFRAME_HTML = `<!doctype html><html><body><header style="height:48px;width:100%;">Embed Header</header></body></html>`;

describe("Wave 7 real headless Chrome: page_dock_init.js on YouTube & Generic pages", { skip: BROWSER ? false : "no Chrome / Edge on this machine" }, () => {
  let srv; let baseUrl; let cdp;
  const dockScript = read("src-tauri", "src", "page_dock_init.js");

  before(async () => {
    srv = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      if (req.url === "/youtube") res.end(YT_HTML);
      else if (req.url === "/generic") res.end(GENERIC_HTML);
      else res.end(IFRAME_HTML);
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    baseUrl = `http://127.0.0.1:${srv.address().port}`;
    cdp = await openRawCdpPage({ width: 1280, height: 800, initScript: dockScript });
  });

  after(async () => {
    await cdp?.close();
    if (srv) await new Promise((r) => srv.close(r));
  });

  test("1. YouTube fixture: detect top/left/right, drag-to-dock top, persist across reload, click & drag pull-tab to restore, dblclick left & right", async () => {
    await cdp.goto(`${baseUrl}/youtube`);
    await cdp.evaluate("localStorage.clear(); window.__hmdPageDock.restoreAll(); window.__hmdPageDock.rescan(); true");
    await sleep(100);

    const initSt = await cdp.evaluate("window.__hmdPageDock.getState()");
    assert.equal(initSt.enabled, true);
    assert.equal(initSt.isYouTube, true);
    assert.equal(initSt.bars.top.detected, true, "top masthead detected");
    assert.equal(initSt.bars.left.detected, true, "left mini-guide detected");
    assert.equal(initSt.bars.right.detected, true, "right #secondary detected");

    // Closed Shadow DOM host exists and shadowRoot is null; iframe is untouched
    const shadowCheck = await cdp.evaluate(`(() => {
      const h = document.querySelector('[data-hmd-page-dock="1"]');
      const f = document.getElementById("childFrame")?.contentDocument?.querySelector('[data-hmd-page-dock="1"]');
      return { mounted: Boolean(h), closed: h ? h.shadowRoot === null : false, iframeUntouched: !f };
    })()`);
    assert.deepEqual(shadowCheck, { mounted: true, closed: true, iframeUntouched: true });

    // Drag top grip (bottom of 56px masthead at y=56) UP >50% to y=10 -> docks shut!
    await cdp.drag(640, 56, 640, 10);
    const afterTopDock = await cdp.evaluate(`(() => {
      const m = document.getElementById("masthead-container");
      const pm = document.getElementById("page-manager");
      return {
        state: window.__hmdPageDock.getState().bars.top,
        mastH: Math.round(m.getBoundingClientRect().height),
        varH: getComputedStyle(document.documentElement).getPropertyValue("--ytd-masthead-height").trim(),
        pmTop: getComputedStyle(pm).marginTop,
        stored: JSON.parse(localStorage.getItem("__hmd_page_dock_v1")),
      };
    })()`);
    assert.equal(afterTopDock.state.docked, true, "top bar docked");
    assert.equal(afterTopDock.mastH, 0, "masthead collapsed to 0px");
    assert.equal(afterTopDock.varH, "0px", "--ytd-masthead-height set to 0px");
    assert.equal(afterTopDock.pmTop, "0px", "#page-manager shifts to top edge");
    assert.equal(afterTopDock.stored.top, true, "persisted to localStorage");

    // Reload page -> stays docked shut automatically from localStorage
    await cdp.goto(`${baseUrl}/youtube`);
    const afterReload = await cdp.evaluate(`({
      docked: window.__hmdPageDock.getState().bars.top.docked,
      mastH: Math.round(document.getElementById("masthead-container").getBoundingClientRect().height),
    })`);
    assert.equal(afterReload.docked, true, "top bar stayed docked across reload");
    assert.equal(afterReload.mastH, 0, "masthead still 0px after reload");

    // Click top pull-tab (top-center at x=640, y=5) -> restores immediately!
    await cdp.clickAt(640, 5);
    const afterClickRestore = await cdp.evaluate(`({
      docked: window.__hmdPageDock.getState().bars.top.docked,
      mastH: Math.round(document.getElementById("masthead-container").getBoundingClientRect().height),
      storedTop: JSON.parse(localStorage.getItem("__hmd_page_dock_v1")).top,
    })`);
    assert.equal(afterClickRestore.docked, false, "clicking pull-tab restored top bar");
    assert.equal(afterClickRestore.mastH, 56, "masthead restored to 56px");
    assert.equal(afterClickRestore.storedTop, false, "localStorage updated on restore");

    // Dock top again, then drag pull-tab DOWN >50% (y=5 -> y=48) -> restores cleanly!
    await cdp.drag(640, 56, 640, 10);
    assert.equal(await cdp.evaluate("window.__hmdPageDock.getState().bars.top.docked"), true);
    await cdp.drag(640, 5, 640, 48);
    assert.equal(await cdp.evaluate("window.__hmdPageDock.getState().bars.top.docked"), false, "dragging pull-tab down restored top bar");

    // Double-click left grip (x=72, y=300) -> docks left mini-guide shut!
    await cdp.dblclickAt(72, 300);
    const afterLeft = await cdp.evaluate(`({
      docked: window.__hmdPageDock.getState().bars.left.docked,
      guideW: Math.round(document.querySelector("ytd-mini-guide-renderer").getBoundingClientRect().width),
      pmLeft: getComputedStyle(document.getElementById("page-manager")).marginLeft,
    })`);
    assert.equal(afterLeft.docked, true, "double-click left grip docks left guide");
    assert.equal(afterLeft.guideW, 0, "left guide width collapsed to 0");
    assert.equal(afterLeft.pmLeft, "0px", "#page-manager left margin cleared");

    // Double-click right grip (x = 1280 - 340 = 940, y = 300) -> docks #secondary shut!
    await cdp.dblclickAt(940, 300);
    const afterRight = await cdp.evaluate(`({
      docked: window.__hmdPageDock.getState().bars.right.docked,
      secW: Math.round(document.getElementById("secondary").getBoundingClientRect().width),
      videoVisible: document.querySelector("#player video").getBoundingClientRect().height > 200,
    })`);
    assert.equal(afterRight.docked, true, "double-click right grip docks #secondary");
    assert.equal(afterRight.secW, 0, "#secondary collapsed to 0");
    assert.equal(afterRight.videoVisible, true, "video player remains untouched and visible");

    // restoreAll() restores every bar cleanly
    await cdp.evaluate("window.__hmdPageDock.restoreAll(); true");
    await sleep(60);
    const afterRestoreAll = await cdp.evaluate("window.__hmdPageDock.getState().bars");
    assert.equal(afterRestoreAll.top.docked, false);
    assert.equal(afterRestoreAll.left.docked, false);
    assert.equal(afterRestoreAll.right.docked, false);
    assert.equal(cdp.errors.length, 0, `no runtime errors: ${cdp.errors.join("; ")}`);
  });

  test("2. Generic webpage: auto-detect top/left/right, <50% snap-back, >50% drag-dock, zero <main>/<video> interference & setEnabled(false) cleanup", async () => {
    await cdp.goto(`${baseUrl}/generic`);
    await cdp.evaluate("localStorage.clear(); window.__hmdPageDock.restoreAll(); window.__hmdPageDock.rescan(); true");
    await sleep(100);

    const st = await cdp.evaluate("window.__hmdPageDock.getState()");
    assert.equal(st.isYouTube, false);
    assert.equal(st.bars.top.detected, true, "generic <header> detected");
    assert.equal(st.bars.left.detected, true, "generic left <aside> detected");
    assert.equal(st.bars.right.detected, true, "generic right <aside> detected");

    // Drag top grip UP less than 50% (64 -> 50 = 14px < 32px) -> springs back open!
    await cdp.drag(640, 64, 640, 50);
    assert.equal(await cdp.evaluate("window.__hmdPageDock.getState().bars.top.docked"), false, "<50% drag springs back open");
    assert.equal(await cdp.evaluate('Math.round(document.querySelector("header").getBoundingClientRect().height)'), 64);

    // Drag top grip UP > 50% (64 -> 10 = 54px >= 32px) -> docks shut & clears fixed header body padding!
    await cdp.drag(640, 64, 640, 10);
    const topShut = await cdp.evaluate(`({
      docked: window.__hmdPageDock.getState().bars.top.docked,
      headerH: Math.round(document.querySelector("header").getBoundingClientRect().height),
      bodyPadTop: getComputedStyle(document.body).paddingTop,
    })`);
    assert.equal(topShut.docked, true);
    assert.equal(topShut.headerH, 0);
    assert.equal(topShut.bodyPadTop, "0px", "body fixed-header padding cleared while docked");

    // Drag left grip LEFT > 50% (220 -> 40) -> docks left sidebar shut
    await cdp.drag(220, 360, 40, 360);
    assert.equal(await cdp.evaluate("window.__hmdPageDock.getState().bars.left.docked"), true);
    assert.equal(await cdp.evaluate('Math.round(document.querySelector(".left-sidebar").getBoundingClientRect().width)'), 0);

    // Drag right grip RIGHT > 50% (1020 -> 1220) -> docks right sidebar shut
    await cdp.drag(1020, 360, 1220, 360);
    assert.equal(await cdp.evaluate("window.__hmdPageDock.getState().bars.right.docked"), true);
    assert.equal(await cdp.evaluate('Math.round(document.querySelector(".right-sidebar").getBoundingClientRect().width)'), 0);

    // <main> and <video> are NEVER hidden
    const contentOk = await cdp.evaluate(`({
      mainW: Math.round(document.querySelector("main").getBoundingClientRect().width),
      vidH: Math.round(document.querySelector("main video").getBoundingClientRect().height),
    })`);
    assert.ok(contentOk.mainW > 1100, `main expanded to fill reclaimed space (${contentOk.mainW}px)`);
    assert.equal(contentOk.vidH, 180, "<video> untouched");

    // setEnabled(false) restores EVERY bar + body padding and removes shadow host cleanly
    await cdp.evaluate("window.__hmdPageDock.setEnabled(false); true");
    await sleep(80);
    const disabledCheck = await cdp.evaluate(`({
      enabled: window.__hmdPageDock.getState().enabled,
      hostPresent: Boolean(document.querySelector('[data-hmd-page-dock="1"]')),
      stylePresent: Boolean(document.getElementById("hmd-page-dock-css")),
      headerH: Math.round(document.querySelector("header").getBoundingClientRect().height),
      bodyPadTop: getComputedStyle(document.body).paddingTop,
      leftW: Math.round(document.querySelector(".left-sidebar").getBoundingClientRect().width),
      rightW: Math.round(document.querySelector(".right-sidebar").getBoundingClientRect().width),
    })`);
    assert.deepEqual(disabledCheck, {
      enabled: false,
      hostPresent: false,
      stylePresent: false,
      headerH: 64,
      bodyPadTop: "64px",
      leftW: 220,
      rightW: 260,
    });

    // setEnabled(true) re-mounts cleanly
    await cdp.evaluate("window.__hmdPageDock.setEnabled(true); true");
    await sleep(80);
    assert.equal(await cdp.evaluate('Boolean(document.querySelector(\'[data-hmd-page-dock="1"]\'))'), true);
    assert.equal(cdp.errors.length, 0, `no runtime errors: ${cdp.errors.join("; ")}`);
  });
});

// ====================================================================================== 3. Headless Chrome: HMD UI & Slimline Tooltips
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const SHELL_JS = `(() => {
  const n = window.__native = { calls: [], pages: {}, active: null, wanted: false, get onScreen() { return this.wanted && this.active in this.pages ? this.active : null; } }; let cb = null;
  window.__fire = (payload) => cb && cb({ payload });
  window.__TAURI_INTERNALS__ = { transformCallback: (f) => { cb = f; return 1; }, invoke: async (c, a = {}) => {
    if (!c.startsWith("browser_native_")) return c === "win_get_start_with_windows" ? false : null;
    const k = c.slice(15); n.calls.push([k, a]);
    if (k === "open") { n.pages[a.tabId] = { url: a.url, private: Boolean(a.private) }; n.active = a.tabId; n.wanted = a.visible !== false; return null; }
    if (k === "switch") { n.active = a.tabId; const has = a.tabId in n.pages; if (!has) n.wanted = false; return has; }
    if (k === "close_tab") { delete n.pages[a.tabId]; if (n.active === a.tabId) { n.active = null; n.wanted = false; } return null; }
    if (k === "close") { n.pages = {}; n.active = null; n.wanted = false; return null; }
    if (k === "visible") { n.wanted = a.visible; return null; }
    if (k === "configure" || k === "clear_data" || k === "download_action") return true;
    if (k === "nav" && a.action === "focus_host") return null;
    if (!(n.active in n.pages)) throw "no page is open";
    if (k === "nav" && a.action === "go") n.pages[a.tabId ?? n.active].url = a.url;
    return k === "capture" ? ${JSON.stringify(PNG)} : null;
  } };
})()`;

describe("Wave 7 real headless Chrome: ••• menu controls, Browser Settings toggle & slimline tooltips", { skip: BROWSER ? false : "no Chrome / Edge on this machine" }, () => {
  let demo; let page;
  const ev = (e) => page.evaluate(e);
  const ready = async () => { await sleep(350); await page.waitFor("document.readyState === 'complete' && !!window.__hmd && document.querySelectorAll('#dock .dock-pane').length > 0"); await sleep(400); };
  const click = (sel) => ev(`document.querySelector(${JSON.stringify(sel)}).click(); true`);

  before(async () => {
    demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app"] }, serverOptions: { requireAuth: true } });
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1440, height: 900 });
    await page.S("Page.addScriptToEvaluateOnNewDocument", { source: SHELL_JS });
    await ev("location.reload(); true");
    await ready();
    await click('.tab[data-tab="browser"]');
    await sleep(300);
  });

  after(async () => { await page?.close(); await demo?.close(); await rmDirRetry(demo?.dataDir); });

  test("1. ••• menu has toggle-page-dock & restore-page-bars, syncs native configure & Settings drawer", async () => {
    await ev(`window.__hmd.browserPanel.open("https://www.youtube.com/watch?v=dQw4w9WgXcQ").then(() => true)`);
    await page.waitFor(`window.__native.onScreen === "t1"`, 4000);

    await click('[data-br="more"]');
    await page.waitFor(`!document.querySelector(".br-more-pop").hidden`);

    const menuInfo = await ev(`(() => {
      const tog = document.querySelector('.br-more-pop [data-br="toggle-page-dock"]');
      const rst = document.querySelector('.br-more-pop [data-br="restore-page-bars"]');
      return { hasToggle: Boolean(tog), checked: tog?.getAttribute("aria-checked"), hasRestore: Boolean(rst), restoreDisabled: rst?.disabled };
    })()`);
    assert.deepEqual(menuInfo, { hasToggle: true, checked: "true", hasRestore: true, restoreDisabled: false });

    // Toggle off -> invokes browser_native_configure with pageBarDocking: false
    await ev("window.__native.calls.length = 0; true");
    await click('.br-more-pop [data-br="toggle-page-dock"]');
    await sleep(160);
    assert.equal(await ev(`document.querySelector('.br-more-pop [data-br="toggle-page-dock"]').getAttribute("aria-checked")`), "false");
    const cfgOff = await ev(`window.__native.calls.find(([k]) => k === "configure")?.[1]?.pageBarDocking`);
    assert.equal(cfgOff, false, "browser_native_configure synced pageBarDocking: false");

    // Toggle back on -> invokes browser_native_configure with pageBarDocking: true
    await ev("window.__native.calls.length = 0; true");
    await click('.br-more-pop [data-br="toggle-page-dock"]');
    await sleep(160);
    assert.equal(await ev(`document.querySelector('.br-more-pop [data-br="toggle-page-dock"]').getAttribute("aria-checked")`), "true");
    const cfgOn = await ev(`window.__native.calls.find(([k]) => k === "configure")?.[1]?.pageBarDocking`);
    assert.equal(cfgOn, true, "browser_native_configure synced pageBarDocking: true");

    // Click Restore hidden page bars -> invokes browser_native_nav({ action: "restore_page_bars" })
    await ev("window.__native.calls.length = 0; true");
    await click('.br-more-pop [data-br="restore-page-bars"]');
    await sleep(140);
    const rstCall = await ev(`window.__native.calls.find(([k, a]) => k === "nav" && a.action === "restore_page_bars")`);
    assert.ok(rstCall, "restore-page-bars dispatched browser_native_nav restore_page_bars");

    // Open Browser Settings drawer -> pageBarDocking checkbox present & checked
    await click('[data-br="more"]');
    await click('.br-more-pop [data-br="settings"]');
    await page.waitFor(`!document.querySelector(".br-drawer").hidden`);
    assert.equal(await ev(`Boolean(document.querySelector('.br-drawer input[name="pageBarDocking"]')?.checked)`), true, "Settings drawer has pageBarDocking toggle");
    await click('.br-drawer [data-brd="close-drawer"]');
    await sleep(100);
  });

  test("2. Browser bar & .topbar tooltips are slimline pills clear of buttons and .br-stage (ZERO airspace blink)", async () => {
    await page.waitFor(`window.__native.onScreen === "t1"`, 4000);
    await ev("window.__native.calls.length = 0; true");

    for (const [sel, expectedText] of [
      ['.br-bar [data-br="annotate"]', "Annotate page"],
      ['.br-bar [data-br="more"]', "Browser tools"],
      ['.br-bar [data-br="stop"]', "Stop browser"],
      ['.br-tabs [data-brt="new"]', "New tab"],
    ]) {
      const box = await ev(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), top: r.top, bottom: r.bottom }; })()`);
      await page.hoverAt(5, 5);
      await sleep(30);
      await page.hoverAt(box.x, box.y);
      await sleep(120);
      const tip = await ev(`(() => {
        const t = document.getElementById("tooltip");
        const r = t.getBoundingClientRect();
        return { hidden: t.hidden, pill: t.classList.contains("tip-pill"), text: t.textContent, top: r.top, bottom: r.bottom, height: r.height, onScreen: window.__native.onScreen };
      })()`);
      assert.equal(tip.hidden, false, `${sel} tooltip shown`);
      assert.equal(tip.pill, true, `${sel} uses slimline tip-pill`);
      assert.equal(tip.text, expectedText, `${sel} has crisp short label`);
      assert.ok(tip.height <= 28, `${sel} single-line slim height (${tip.height}px)`);
      assert.ok(tip.bottom <= box.top - 4, `${sel} tooltip sits cleanly above button (${tip.bottom} <= ${box.top - 4})`);
      assert.equal(tip.onScreen, "t1", `${sel} tooltip never hides WebView2`);
    }

    // Hover .topbar buttons while Browser page is live (both pinned Browser bar AND auto-hidden Browser bar!)
    for (const autoHideBar of [false, true]) {
      await ev(`window.__hmd.browserPanel.setBarAutoHide(${autoHideBar}); true`);
      await sleep(160);
      await page.waitFor(`window.__native.onScreen === "t1"`, 4000);
      await ev("window.__native.calls.length = 0; true");
      for (const sel of [".topbar .tab[data-tab='chat']", ".topbar .tab[data-tab='terminal']", ".topbar #btnSettings", '[data-br-edge-split="top"]']) {
        const box = await ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e || e.hidden) return null; const r = e.getBoundingClientRect(); if (!(r.width > 0 && r.height > 0)) return null; return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
        if (!box) continue;
        await page.hoverAt(box.x, box.y);
        await sleep(140);
        const check = await ev(`(() => {
          const t = document.getElementById("tooltip");
          const s = document.getElementById("browserStage").getBoundingClientRect();
          const r = t.getBoundingClientRect();
          const overlapsStage = !t.hidden && r.width > 0 && r.height > 0 && r.left < s.right && r.right > s.left && r.top < s.bottom && r.bottom > s.top;
          return { overlapsStage, onScreen: window.__native.onScreen, hideCalls: window.__native.calls.filter(([k, a]) => k === "visible" && a.visible === false).length };
        })()`);
        assert.equal(check.overlapsStage, false, `${sel} (barAutoHide=${autoHideBar}) tooltip never overlaps .br-stage`);
        assert.equal(check.onScreen, "t1", `${sel} (barAutoHide=${autoHideBar}) keeps WebView2 onScreen`);
        assert.equal(check.hideCalls, 0, `${sel} (barAutoHide=${autoHideBar}) zero WebView2 hide/flicker calls`);
      }
    }
    // Hard invariant: even if #tooltip is manually forced over #browserStage, airspace NEVER blanks WebView2!
    await ev(`(() => { const t = document.getElementById("tooltip"); const s = document.getElementById("browserStage").getBoundingClientRect(); t.hidden = false; t.textContent = "Forced overlap"; t.style.left = Math.round(s.left + 40) + "px"; t.style.top = Math.round(s.top + 40) + "px"; window.__native.calls.length = 0; return true; })()`);
    await sleep(180);
    assert.equal(await ev("window.__native.onScreen"), "t1", "#tooltip NEVER hides WebView2 even if overlapping");
    assert.equal(await ev(`window.__native.calls.filter(([k, a]) => k === "visible" && a.visible === false).length`), 0);
    await ev(`(() => { const t = document.getElementById("tooltip"); t.hidden = true; return true; })()`);
    await ev("window.__hmd.browserPanel.setBarAutoHide(false); true");
    await page.hoverAt(5, 5);
  });
});

// v2.6.1 (BRW-12): the bar watcher used to re-scan the whole page (layout reads included) after every burst of mutations,
// on YouTube even for each style change of the player: slow pages, slower comments.
describe("v2.6.1 real headless Chrome: watching a page costs next to nothing", { skip: BROWSER ? false : "no Chrome / Edge on this machine", timeout: 120_000 }, () => {
  let srv; let base; const pages = [];
  const SPY = `window.__spy = { observes: [], scans: 0 };
    { const o = MutationObserver.prototype.observe; MutationObserver.prototype.observe = function (t, opt) { window.__spy.observes.push({ tag: t.nodeName, subtree: Boolean(opt?.subtree), filter: opt?.attributeFilter || null }); return o.call(this, t, opt); };
      const q = Document.prototype.querySelector; Document.prototype.querySelector = function (s) { if (s === "#masthead-container") window.__spy.scans++; return q.call(this, s); };
      const a = Document.prototype.querySelectorAll; Document.prototype.querySelectorAll = function (s) { if (String(s).startsWith('header, [role="banner"]')) window.__spy.scans++; return a.call(this, s); }; }`;
  const STORM = `async (ms, step) => { const box = document.querySelector("#v261") || Object.assign(document.body.appendChild(document.createElement("section")), { id: "v261" }); const list = box.querySelector(".comments") || Object.assign(box.appendChild(document.createElement("div")), { className: "comments" });
    const v = document.querySelector("video") || document.body; const t0 = performance.now(); let n = 0;
    while (performance.now() - t0 < ms) { for (let i = 0; i < 20; i++) list.appendChild(document.createElement("p")).textContent = "comment " + n++; v.style.opacity = n % 2 ? "0.99" : "1"; list.style.paddingTop = (n % 3) + "px"; await new Promise((r) => setTimeout(r, step)); } return n; }`;
  const open = async (path) => { const c = await openRawCdpPage({ width: 1280, height: 800, initScript: `${SPY}\n${read("src-tauri", "src", "page_dock_init.js")}` }); pages.push(c); await c.goto(`${base}${path}`); await sleep(6600); return c; }; // past the last settle scan
  const spent = async (c, code) => { await c.evaluate("window.__spy.scans = 0; true"); await c.evaluate(code); return c.evaluate("window.__spy.scans"); };

  before(async () => {
    srv = http.createServer((req, res) => { res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.end(req.url === "/youtube" ? YT_HTML : req.url === "/generic" ? GENERIC_HTML : IFRAME_HTML); });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r)); base = `http://127.0.0.1:${srv.address().port}`;
  });
  after(async () => { for (const c of pages) await c.close(); if (srv) await new Promise((r) => srv.close(r)); });

  test("YouTube: no subtree observer, comments and player styles cause no scan, theater and page changes still do", async () => {
    const c = await open("/youtube"); const seen = await c.evaluate("window.__spy.observes");
    assert.ok(seen.length > 0); for (const o of seen) assert.ok(!o.subtree && !o.filter.includes("style") && o.tag !== "HTML", JSON.stringify(o));
    assert.equal(await spent(c, `(${STORM})(2500, 350)`), 0, "a comment section that keeps loading never re-scans the page");
    assert.equal((await c.evaluate("window.__hmdPageDock.getState()")).bars.right.detected, true);
    await c.evaluate(`document.querySelector("ytd-watch-flexy, ytd-watch-grid").setAttribute("theater", ""); true`); await sleep(500);
    assert.equal((await c.evaluate("window.__hmdPageDock.getState()")).bars.right.detected, false, "theater mode is noticed");
    await c.evaluate(`document.querySelector("ytd-watch-flexy, ytd-watch-grid").removeAttribute("theater"); true`); await sleep(500);
    assert.equal((await c.evaluate("window.__hmdPageDock.getState()")).bars.right.detected, true);
    assert.ok(await spent(c, `(async () => { window.dispatchEvent(new Event("yt-page-data-updated")); await new Promise((r) => setTimeout(r, 500)); })()`) >= 1, "a new page is looked at");
  });
  test("other sites: comment and style storms cause no scan, any other storm backs off, a new bar is still found", async () => {
    const c = await open("/generic"); const seen = await c.evaluate("window.__spy.observes"); assert.ok(seen.every((o) => !(o.filter || []).includes("style")), JSON.stringify(seen));
    await c.evaluate(`(${STORM})(1, 1)`); await sleep(700); // the new section itself is a structure change
    assert.equal(await spent(c, `(${STORM})(2500, 350)`), 0);
    const busy = await spent(c, `(async () => { for (let i = 0; i < 12; i++) { const d = document.createElement("div"); d.className = "tick"; document.querySelector("#v261").appendChild(d); await new Promise((r) => setTimeout(r, 350)); } })()`);
    assert.ok(busy >= 1 && busy <= 5, `an endless stream of changes backs off (${busy} scans in 4.2 s)`);
    await c.evaluate(`(() => { history.pushState({}, "", "/generic?next=1"); for (const h of document.querySelectorAll("header, nav, aside")) h.remove(); const h = document.createElement("header"); h.id = "late"; h.style.cssText = "position:fixed;top:0;left:0;width:100%;height:60px;background:#333"; document.body.prepend(h); return true; })()`);
    await sleep(900); assert.deepEqual((await c.evaluate("window.__hmdPageDock.getState()")).bars.top, { detected: true, docked: false, fullSize: 60 }, "the next page's bar");
  });
  test("v2.6.2: a flood of attribute changes is looked at once per element and never more than MAX_CHECKED of them", async () => {
    const c = await open("/generic");
    const flood = (els, times) => c.evaluate(`(async () => {
      const box = document.querySelector("#v262") || document.body.appendChild(Object.assign(document.createElement("section"), { id: "v262" })); box.replaceChildren(...Array.from({ length: ${els} }, () => document.createElement("i")));
      await new Promise((r) => setTimeout(r, 3500)); // past the scan (and its back-off) that new elements cause
      const real = Element.prototype.matches; const looked = []; Element.prototype.matches = function (s) { if (this.parentElement === box) looked.push(this); return real.call(this, s); };
      window.__spy.scans = 0; for (let t = 0; t < ${times}; t++) for (const el of box.children) el.className = "c" + t;
      await new Promise((r) => setTimeout(r, 50)); Element.prototype.matches = real; const calls = looked.length; await new Promise((r) => setTimeout(r, 2600)); return { calls, elements: new Set(looked).size, scans: window.__spy.scans }; })()`);
    const few = await flood(20, 100); assert.equal(few.elements, 20); assert.ok(few.calls <= 40, `2,000 changes on 20 elements: ${JSON.stringify(few)}`); assert.equal(few.scans, 0, "class changes on ordinary elements cause no scan");
    const many = await flood(3000, 1); assert.ok(many.elements <= 200, JSON.stringify(many)); assert.ok(many.scans >= 1, "a bigger flood counts as a change, so a bar inside it is still found");
  });
});
