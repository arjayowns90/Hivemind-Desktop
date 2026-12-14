// Stress harness for first-attempt divider drags using REAL mouse input via Chrome DevTools Protocol
// (Input.dispatchMouseEvent, never synthetic DOM events). Exercises >= 300 drags per divider kind
// (.dock-splitter, .sp-grip, .composer-resize) across varied hit positions, hover timing, speed,
// small vs large movement, parallel-first motion, back-to-back drags, tooltips, typing/focus,
// text selection, context menus, window focus changes, iframes/browser panel, row & col splitters,
// collapsed-strip neighbours, and UI scales (100% and 125%).
//
// Usage: node scripts/divider_drag_stress.mjs [--scale-factor=1] [--json]
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { findBrowser, stopBrowser, rmDirRetry } from "./boot_probe.mjs";
import { startDemo } from "./demo_server.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BROWSER = findBrowser();
if (!BROWSER) {
  console.error("No Chrome or Edge browser found.");
  process.exit(1);
}

const JSON_OUT = process.argv.includes("--json");

async function openCdp(baseUrl, token, { width = 1440, height = 900 } = {}) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-div-stress-"));
  const browser = spawn(BROWSER, [
    "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`,
    "--no-first-run", "--no-default-browser-check", "--disable-extensions",
    "--disable-background-networking", "--disable-sync", "--disable-component-update",
    "--mute-audio", `--window-size=${width},${height}`, "--force-device-scale-factor=1", "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });

  const wsUrl = await new Promise((resolve, reject) => {
    let buf = "";
    const t = setTimeout(() => reject(new Error("browser start timeout")), 20000);
    browser.stderr.on("data", (c) => {
      buf += c;
      const m = /DevTools listening on (ws:\/\/\S+)/.exec(buf);
      if (m) { clearTimeout(t); resolve(m[1]); }
    });
    browser.on("exit", (code) => { clearTimeout(t); reject(new Error(`browser exited (${code})`)); });
  });

  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0;
  const pending = new Map();
  let sessionId = null;
  const errors = [];

  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message));
      else p.resolve(msg.result);
      return;
    }
    if (msg.sessionId === sessionId && msg.method === "Runtime.exceptionThrown") {
      errors.push(msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text);
    }
  };

  const send = (method, params = {}, sid) => new Promise((resolve, reject) => {
    const i = ++id;
    pending.set(i, { resolve, reject });
    ws.send(JSON.stringify({ id: i, method, params, ...(sid ? { sessionId: sid } : {}) }));
  });

  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  ({ sessionId } = await send("Target.attachToTarget", { targetId, flatten: true }));
  const S = (m, p) => send(m, p, sessionId);
  await S("Runtime.enable");
  await S("Page.enable");
  await S("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });

  const evaluate = async (expression) => {
    const r = await S("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) {
      throw new Error(`eval failed: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
    }
    return r.result.value;
  };
  const waitFor = async (expr, ms = 20000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (await evaluate(expr)) return true;
      await sleep(60);
    }
    throw new Error(`waitFor timeout: ${expr}`);
  };

  await S("Page.navigate", { url: `${baseUrl}/#token=${encodeURIComponent(token)}` });
  await waitFor("document.readyState === 'complete' && !!window.__hmd");
  await waitFor("document.querySelectorAll('#dock .dock-pane').length > 0");
  await sleep(600);

  const mouse = (type, x, y, { button = "left", buttons = 1, clickCount = 1, modifiers = 0 } = {}) =>
    S("Input.dispatchMouseEvent", {
      type,
      x: Math.round(x * 10) / 10,
      y: Math.round(y * 10) / 10,
      button: type === "mouseMoved" && !buttons ? "none" : button,
      buttons,
      clickCount: type === "mouseMoved" ? 0 : clickCount,
      modifiers,
    });

  const key = async (k, code = k, vk = 0, text = "") => {
    await S("Input.dispatchKeyEvent", { type: "rawKeyDown", key: k, code, windowsVirtualKeyCode: vk });
    if (text) await S("Input.dispatchKeyEvent", { type: "char", text });
    await S("Input.dispatchKeyEvent", { type: "keyUp", key: k, code, windowsVirtualKeyCode: vk });
  };

  const wait2Frames = () => evaluate("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))");

  const close = async () => {
    try { ws.close(); } catch { /* closed */ }
    await stopBrowser(browser);
    await rmDirRetry(profile);
  };

  return { S, evaluate, waitFor, wait2Frames, mouse, key, close, errors };
}

// Install read-only page-side telemetry so we can see WHY any failed drag failed without touching app code.
const INSTALL_TELEMETRY_JS = `(() => {
  const T = window.__stressDiag = { events: [], active: false };
  const tagOf = (t) => {
    if (t === window) return "window";
    if (t === document) return "document";
    if (!t || !t.tagName) return String(t);
    return t.tagName.toLowerCase() + (t.id ? "#" + t.id : "") + (t.className && typeof t.className === "string" ? "." + t.className.trim().split(/\\s+/).slice(0, 2).join(".") : "");
  };
  const push = (kind, e) => {
    if (!T.active || T.events.length > 40) return;
    T.events.push({
      kind,
      target: tagOf(e?.target),
      activeEl: tagOf(document.activeElement),
      resizing: document.body.classList.contains("dock-resize-x") || document.body.classList.contains("dock-resize-y") || document.body.classList.contains("dock-resizing"),
      defaultPrevented: !!e?.defaultPrevented,
    });
  };
  for (const ev of ["pointerdown", "mousedown", "blur", "pointercancel", "lostpointercapture", "pointerup", "mouseup"]) {
    window.addEventListener(ev, (e) => push(ev, e), true);
  }
  const mo = new MutationObserver(() => {
    if (!T.active || T.events.length > 40) return;
    T.events.push({
      kind: "bodyClass",
      classes: [...document.body.classList].filter((c) => /resize|drag/.test(c)).join(","),
      activeEl: tagOf(document.activeElement),
    });
  });
  mo.observe(document.body, { attributes: true, attributeFilter: ["class"] });
  window.__stressReset = () => { T.events = []; T.active = true; };
  window.__stressStop = () => { T.active = false; return T.events.slice(); };
  return true;
})()`;

async function probePoint(page, x, y, dividerSel) {
  return page.evaluate(`(() => {
    const el = document.elementFromPoint(${x}, ${y});
    const div = document.querySelector(${JSON.stringify(dividerSel)});
    const matched = !!(el && div && (el === div || div.contains(el) || el.closest(${JSON.stringify(dividerSel)}) === div));
    return {
      hitTag: el ? el.tagName.toLowerCase() + (el.id ? "#" + el.id : "") + (typeof el.className === "string" && el.className ? "." + el.className.trim().split(/\\s+/).slice(0, 2).join(".") : "") : null,
      cursor: el ? getComputedStyle(el).cursor : null,
      divHover: div ? div.matches(":hover") : false,
      matched,
      activeEl: document.activeElement ? document.activeElement.tagName.toLowerCase() + (document.activeElement.id ? "#" + document.activeElement.id : "") : null,
      tipVisible: !document.getElementById("tooltip")?.hidden,
    };
  })()`);
}

async function measureDivider(page, kind, sel) {
  return page.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(sel)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return null;
    if (${JSON.stringify(kind)} === "dock-row") {
      const a = el.previousElementSibling;
      return { cx: r.left + r.width / 2, cy: r.top + Math.min(r.height / 2, 260), rect: { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height }, metric: a ? a.getBoundingClientRect().width : r.left };
    }
    if (${JSON.stringify(kind)} === "dock-col") {
      const a = el.previousElementSibling;
      return { cx: r.left + Math.min(r.width / 2, 160), cy: r.top + r.height / 2, rect: { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height }, metric: a ? a.getBoundingClientRect().height : r.top };
    }
    if (${JSON.stringify(kind)} === "sp-grip") {
      const sp = document.getElementById("sidePreview");
      return { cx: r.left + r.width / 2, cy: r.top + Math.min(r.height / 2, 260), rect: { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height }, metric: sp.getBoundingClientRect().width };
    }
    if (${JSON.stringify(kind)} === "composer-resize") {
      const c = document.getElementById("composer");
      return { cx: r.left + r.width / 2, cy: r.top + r.height / 2, rect: { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height }, metric: c.getBoundingClientRect().height };
    }
    return null;
  })()`);
}

async function runSingleDrag(page, {
  kind, sel, axis, delta,
  edgeOffset = 0,          // px perpendicular from divider center (0 = center, ±5 = outer catch edge)
  hoverMs = 0,             // pause after moving pointer onto divider before pressing
  fast = false,            // fast (2 steps, 2ms) vs realistic (8 steps, 10ms)
  parallelFirst = 0,       // move parallel to the line first before moving across
  immediate = false,       // skip moving pointer away before arriving (back-to-back)
  setup = null,            // optional async setup before arrival
}) {
  if (setup) await setup();
  await page.wait2Frames();
  const m0 = await measureDivider(page, kind, sel);
  if (!m0) return { skipped: true, reason: "divider missing" };

  const x0 = m0.cx + (axis === "x" ? edgeOffset : 0);
  const y0 = m0.cy + (axis === "y" ? edgeOffset : 0);

  if (!immediate) {
    // Move from a neutral spot away from the divider, then arrive at the divider
    await page.mouse("mouseMoved", Math.max(5, x0 - 40), Math.max(5, y0 - 40), { buttons: 0 });
    await sleep(4);
  }
  await page.mouse("mouseMoved", x0, y0, { buttons: 0 });
  if (hoverMs > 0) await sleep(hoverMs);
  await page.wait2Frames();

  const beforeProbe = await probePoint(page, x0, y0, sel);

  await page.evaluate("window.__stressReset(); true");
  await page.mouse("mousePressed", x0, y0, { button: "left", buttons: 1, clickCount: 1 });

  let cx = x0;
  let cy = y0;
  if (parallelFirst) {
    const px = axis === "x" ? 0 : parallelFirst;
    const py = axis === "x" ? parallelFirst : 0;
    const pSteps = 4;
    for (let i = 1; i <= pSteps; i++) {
      await page.mouse("mouseMoved", x0 + (px * i) / pSteps, y0 + (py * i) / pSteps, { button: "left", buttons: 1 });
      await sleep(fast ? 2 : 8);
    }
    cx = x0 + px;
    cy = y0 + py;
  }

  const dx = axis === "x" ? delta : 0;
  const dy = axis === "y" ? delta : 0;
  const steps = fast ? 2 : 5;
  const stepMs = fast ? 2 : 6;
  for (let i = 1; i <= steps; i++) {
    await page.mouse("mouseMoved", cx + (dx * i) / steps, cy + (dy * i) / steps, { button: "left", buttons: 1 });
    await sleep(stepMs);
  }
  const ex = cx + dx;
  const ey = cy + dy;

  const resizingDuring = await page.evaluate(`document.body.classList.contains("dock-resize-x") || document.body.classList.contains("dock-resize-y") || document.body.classList.contains("dock-resizing")`);
  await page.mouse("mouseReleased", ex, ey, { button: "left", buttons: 0, clickCount: 1 });
  await page.wait2Frames();
  const diag = await page.evaluate("window.__stressStop()");
  const m1 = await measureDivider(page, kind, sel);

  const movedPx = m1 ? Math.abs(m1.metric - m0.metric) : 0;
  // Minimum movement expected: for 1-3px moves expect >= 0.5px, for larger moves expect >= 2px
  const minExpected = Math.abs(delta) <= 3 ? 0.5 : 2;
  const passed = movedPx >= minExpected;

  return {
    passed,
    movedPx: Math.round(movedPx * 10) / 10,
    expectedDelta: delta,
    resizingDuring,
    beforeProbe,
    diag: passed ? null : diag,
  };
}

async function runCondition(page, stats, dividerGroup, condName, count, makeOpts) {
  let attempts = 0;
  let failures = 0;
  let cursorShownFailures = 0;
  let hoverShownFailures = 0;
  let sampleFail = null;

  for (let i = 0; i < count; i++) {
    const opts = makeOpts(i);
    const res = await runSingleDrag(page, opts);
    if (res.skipped) continue;
    attempts++;
    if (!res.passed) {
      failures++;
      if (/resize/i.test(res.beforeProbe?.cursor || "")) cursorShownFailures++;
      if (res.beforeProbe?.divHover) hoverShownFailures++;
      if (!sampleFail) sampleFail = res;
    }
  }

  stats.push({
    dividerGroup,
    condition: condName,
    attempts,
    failures,
    ratePct: attempts ? Math.round((failures / attempts) * 1000) / 10 : 0,
    cursorShownFailures,
    hoverShownFailures,
    sampleFail,
  });
}

async function main() {
  const demo = await startDemo({
    port: 0,
    names: { user: "Demo", projects: ["demo-app", "demo-api"] },
    serverOptions: { requireAuth: true },
  });
  let page = null;
  try {
    page = await openCdp(demo.url, demo.app.accessToken, { width: 1440, height: 900 });
    await page.evaluate(INSTALL_TELEMETRY_JS);

    // Seed some chat messages so text selection & scrolling are realistic
    await page.evaluate(`(() => {
      const list = document.getElementById("chatList");
      if (list && list.children.length < 3) {
        const m = document.createElement("div");
        m.className = "msg";
        m.innerHTML = '<div class="msg-body">Sample chat text for selection and focus testing across divider drags.</div>';
        list.appendChild(m);
      }
      return true;
    })()`);

    const stats = [];

    // Helpers for shared setups
    const blurFocus = () => page.evaluate(`(() => { document.activeElement?.blur?.(); window.getSelection?.()?.removeAllRanges?.(); return true; })()`);
    const typeInComposer = async () => {
      await page.evaluate(`(() => { const c = document.getElementById("composer"); c.focus(); c.value = "hello world"; c.dispatchEvent(new Event("input")); return true; })()`);
    };
    const clearComposer = async () => {
      await page.evaluate(`(() => { const c = document.getElementById("composer"); c.value = ""; c.dispatchEvent(new Event("input")); c.blur(); return true; })()`);
    };
    const selectChatText = async () => {
      await page.evaluate(`(() => {
        const el = document.querySelector("#chatList .msg-body") || document.querySelector("#chatList");
        if (!el) return false;
        const r = document.createRange();
        r.selectNodeContents(el);
        const s = window.getSelection(); s.removeAllRanges(); s.addRange(r);
        return true;
      })()`);
    };
    const openAndKeepContextMenu = async () => {
      const pt = await page.evaluate(`(() => { const el = document.querySelector("#threadList"); const r = el.getBoundingClientRect(); return { x: r.left + 30, y: r.top + 80 }; })()`);
      await page.mouse("mousePressed", pt.x, pt.y, { button: "right", buttons: 2 });
      await page.mouse("mouseReleased", pt.x, pt.y, { button: "right", buttons: 0 });
      await sleep(30);
    };
    const openAndCloseContextMenu = async () => {
      await openAndKeepContextMenu();
      await page.key("Escape", "Escape", 27);
      await sleep(20);
    };
    const showTooltip = async () => {
      const pt = await page.evaluate(`(() => {
        const el = document.querySelector("#btnSend, [data-tip]");
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`);
      if (pt) {
        await page.mouse("mouseMoved", pt.x, pt.y, { buttons: 0 });
        await sleep(30);
      }
    };
    const simulateWindowRefocus = async () => {
      await page.evaluate(`(() => { window.dispatchEvent(new Event("blur")); window.dispatchEvent(new Event("focus")); return true; })()`);
      await sleep(15);
    };
    const setUiScale = async (scale) => {
      await page.evaluate(`window.__hmd.setAppearance({ scale: ${Math.round(scale * 100)} }); true`);
      await page.waitFor(`getComputedStyle(document.documentElement).getPropertyValue("--ui-scale").trim() === ${JSON.stringify(String(scale))}`);
      await page.wait2Frames();
    };
    const resetDockLayout = async () => {
      await page.evaluate(`(() => {
        const cur = window.__hmd.layout();
        window.__hmd.dock.apply({ kind: "sizes", path: [], sizes: [18, 46, 36] }, { chip: null });
        return true;
      })()`);
      await page.wait2Frames();
    };
    const setSidePreview = async (open, w = 420) => {
      await page.evaluate(`(() => {
        const sp = document.getElementById("sidePreview");
        const vc = document.getElementById("view-chat");
        sp.hidden = ${!open};
        vc.classList.toggle("sp-open", ${open});
        if (${open}) vc.style.setProperty("--sp-w", "${w}px");
        return true;
      })()`);
      await page.wait2Frames();
    };
    const resetComposerH = async (h = 100) => {
      await page.evaluate(`(() => {
        const c = document.getElementById("composer");
        const grip = document.getElementById("composerResize");
        if (${h == null}) {
          localStorage.removeItem("hmd_composer_h");
          grip.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
        } else {
          localStorage.setItem("hmd_composer_h", String(${h}));
          c.style.height = "${h}px";
        }
        return true;
      })()`);
      await page.wait2Frames();
    };

    // =========================================================================
    // 1. .dock-splitter (>= 300 drags across all conditions)
    // =========================================================================
    const ROW_SP = "#dock > .dock-split.row > .dock-splitter:not([data-fixed])";
    const COL_SP = "#dock .dock-split.col > .dock-splitter:not([data-fixed])";
    await setSidePreview(false);
    await clearComposer();

    // 1a. Center of row line, neutral focus (25 drags)
    await runCondition(page, stats, ".dock-splitter", "row center, neutral focus", 25, (i) => ({
      kind: "dock-row", sel: ROW_SP, axis: "x", delta: i % 2 === 0 ? 40 : -40,
      setup: i === 0 ? async () => { await resetDockLayout(); await blurFocus(); } : blurFocus,
    }));

    // 1b. Outer catch edge (+5px / -5px) of row line (25 drags)
    await runCondition(page, stats, ".dock-splitter", "row outer catch edge (±5px)", 25, (i) => ({
      kind: "dock-row", sel: ROW_SP, axis: "x", delta: i % 2 === 0 ? 35 : -35,
      edgeOffset: i % 2 === 0 ? 5 : -5,
      setup: blurFocus,
    }));

    // 1c. Immediate press vs hovered 120ms (20 + 20 = 40 drags)
    await runCondition(page, stats, ".dock-splitter", "row immediate press after arrival", 20, (i) => ({
      kind: "dock-row", sel: ROW_SP, axis: "x", delta: i % 2 === 0 ? 30 : -30, hoverMs: 0, setup: blurFocus,
    }));
    await runCondition(page, stats, ".dock-splitter", "row press after 80ms hover", 20, (i) => ({
      kind: "dock-row", sel: ROW_SP, axis: "x", delta: i % 2 === 0 ? 30 : -30, hoverMs: 80, setup: blurFocus,
    }));

    // 1d. Fast vs slow movement (20 + 20 = 40 drags)
    await runCondition(page, stats, ".dock-splitter", "row fast drag (2 steps @ 2ms)", 20, (i) => ({
      kind: "dock-row", sel: ROW_SP, axis: "x", delta: i % 2 === 0 ? 50 : -50, fast: true, setup: blurFocus,
    }));
    await runCondition(page, stats, ".dock-splitter", "row slow drag", 20, (i) => ({
      kind: "dock-row", sel: ROW_SP, axis: "x", delta: i % 2 === 0 ? 50 : -50, fast: false, setup: blurFocus,
    }));

    // 1e. Very small movement 1-3px vs large 80px (20 + 15 = 35 drags)
    await runCondition(page, stats, ".dock-splitter", "row tiny movement (1-3px)", 20, (i) => ({
      kind: "dock-row", sel: ROW_SP, axis: "x", delta: (i % 2 === 0 ? 1 : -1) * ((i % 3) + 1), setup: blurFocus,
    }));
    await runCondition(page, stats, ".dock-splitter", "row large movement (80px)", 15, (i) => ({
      kind: "dock-row", sel: ROW_SP, axis: "x", delta: i % 2 === 0 ? 80 : -80, setup: blurFocus,
    }));

    // 1f. Parallel-first motion along the line before moving across (20 drags)
    await runCondition(page, stats, ".dock-splitter", "row parallel-first (30px along, then across)", 20, (i) => ({
      kind: "dock-row", sel: ROW_SP, axis: "x", delta: i % 2 === 0 ? 40 : -40, parallelFirst: 30, setup: blurFocus,
    }));

    // 1g. Back-to-back drags right after previous ended (20 drags)
    await runCondition(page, stats, ".dock-splitter", "row back-to-back immediate", 20, (i) => ({
      kind: "dock-row", sel: ROW_SP, axis: "x", delta: i % 2 === 0 ? 25 : -25, immediate: i > 0, fast: true,
      setup: i === 0 ? blurFocus : null,
    }));

    // 1h. While a tooltip is showing (15 drags)
    await runCondition(page, stats, ".dock-splitter", "row while tooltip showing", 15, (i) => ({
      kind: "dock-row", sel: ROW_SP, axis: "x", delta: i % 2 === 0 ? 35 : -35, setup: async () => { await blurFocus(); await showTooltip(); },
    }));

    // 1i. Right after typing in chat box (composer focused!) (25 drags)
    await runCondition(page, stats, ".dock-splitter", "row right after typing in chat box (composer focused)", 25, (i) => ({
      kind: "dock-row", sel: ROW_SP, axis: "x", delta: i % 2 === 0 ? 35 : -35, setup: typeInComposer,
    }));
    await clearComposer();
    // 1i2. Right after focusing a button (#btnSend) (15 drags)
    await runCondition(page, stats, ".dock-splitter", "row right after button focus (#btnSend)", 15, (i) => ({
      kind: "dock-row", sel: ROW_SP, axis: "x", delta: i % 2 === 0 ? 35 : -35,
      setup: () => page.evaluate(`document.getElementById("btnSend")?.focus(); true`),
    }));

    // 1j. After selecting text in chat (15 drags)
    await runCondition(page, stats, ".dock-splitter", "row after selecting text", 15, (i) => ({
      kind: "dock-row", sel: ROW_SP, axis: "x", delta: i % 2 === 0 ? 35 : -35, setup: async () => { await blurFocus(); await selectChatText(); },
    }));

    // 1k. After context menu closed (and while context menu is open!) (15 + 15 = 30 drags)
    await runCondition(page, stats, ".dock-splitter", "row after context menu closed (Esc)", 15, (i) => ({
      kind: "dock-row", sel: ROW_SP, axis: "x", delta: i % 2 === 0 ? 35 : -35, setup: openAndCloseContextMenu,
    }));
    await runCondition(page, stats, ".dock-splitter", "row press directly while context menu open", 15, (i) => ({
      kind: "dock-row", sel: ROW_SP, axis: "x", delta: i % 2 === 0 ? 35 : -35, setup: openAndKeepContextMenu,
    }));

    // 1l. After window regained focus (15 drags)
    await runCondition(page, stats, ".dock-splitter", "row after window blur->focus", 15, (i) => ({
      kind: "dock-row", sel: ROW_SP, axis: "x", delta: i % 2 === 0 ? 35 : -35, setup: async () => { await blurFocus(); await simulateWindowRefocus(); },
    }));

    // 1m. Vertical (col) splitter — neutral focus AND composer focused (20 + 15 = 35 drags)
    await runCondition(page, stats, ".dock-splitter", "col center, neutral focus", 20, (i) => ({
      kind: "dock-col", sel: COL_SP, axis: "y", delta: i % 2 === 0 ? 30 : -30, setup: blurFocus,
    }));
    await runCondition(page, stats, ".dock-splitter", "col right after typing in chat box", 15, (i) => ({
      kind: "dock-col", sel: COL_SP, axis: "y", delta: i % 2 === 0 ? 30 : -30, setup: typeInComposer,
    }));
    await clearComposer();

    // 1n. Next to embedded iframe & built-in browser panel (15 + 15 = 30 drags)
    await page.evaluate(`(() => {
      const chat = document.getElementById("view-chat");
      let f = document.getElementById("__stressIframe");
      if (!f) {
        f = document.createElement("iframe");
        f.id = "__stressIframe";
        f.srcdoc = "<html><body style='margin:0;background:#222'>iframe</body></html>";
        f.style.cssText = "position:absolute;inset:0;width:100%;height:100%;border:0;z-index:2;";
        chat.appendChild(f);
      }
      return true;
    })()`);
    await page.wait2Frames();
    await runCondition(page, stats, ".dock-splitter", "row next to embedded iframe", 15, (i) => ({
      kind: "dock-row", sel: ROW_SP, axis: "x", delta: i % 2 === 0 ? 35 : -35, setup: blurFocus,
    }));
    await page.evaluate(`document.getElementById("__stressIframe")?.remove(); true`);

    await page.evaluate(`(() => { document.querySelector('#tabs .tab[data-tab="browser"]')?.click(); return true; })()`);
    await page.wait2Frames();
    await runCondition(page, stats, ".dock-splitter", "row next to built-in browser panel", 15, (i) => ({
      kind: "dock-row", sel: ROW_SP, axis: "x", delta: i % 2 === 0 ? 35 : -35, setup: blurFocus,
    }));
    await page.evaluate(`(() => { document.querySelector('#tabs .tab[data-tab="chat"]')?.click(); return true; })()`);
    await page.wait2Frames();

    // 1o. Collapsed-strip neighbour (15 drags)
    await page.evaluate(`(() => { window.__hmd.dock.collapse("threads", true); return true; })()`);
    await page.wait2Frames();
    await runCondition(page, stats, ".dock-splitter", "row with collapsed-strip neighbour", 15, (i) => ({
      kind: "dock-row", sel: "#dock > .dock-split.row > .dock-splitter:not([data-fixed])", axis: "x", delta: i % 2 === 0 ? 35 : -35, setup: blurFocus,
    }));
    await page.evaluate(`(() => { window.__hmd.dock.collapse("threads", false); return true; })()`);
    await page.wait2Frames();

    // 1p. At 125% UI scale (20 drags)
    await setUiScale(1.25);
    await runCondition(page, stats, ".dock-splitter", "row at 125% UI scale", 20, (i) => ({
      kind: "dock-row", sel: ROW_SP, axis: "x", delta: i % 2 === 0 ? 35 : -35, setup: blurFocus,
    }));
    await setUiScale(1);
    await resetDockLayout();

    // =========================================================================
    // 2. .sp-grip (Side Preview) (>= 300 drags across all conditions)
    // =========================================================================
    const SP_SEL = "#spGrip";
    const resetSp = async () => { await setSidePreview(true, 400); await blurFocus(); };
    await resetSp();

    await runCondition(page, stats, ".sp-grip", "center, neutral focus", 30, (i) => ({
      kind: "sp-grip", sel: SP_SEL, axis: "x", delta: i % 2 === 0 ? 40 : -40, setup: i === 0 ? resetSp : blurFocus,
    }));
    await runCondition(page, stats, ".sp-grip", "outer catch edge (±3px)", 30, (i) => ({
      kind: "sp-grip", sel: SP_SEL, axis: "x", delta: i % 2 === 0 ? 35 : -35, edgeOffset: i % 2 === 0 ? 3 : -3, setup: i === 0 ? resetSp : blurFocus,
    }));
    await runCondition(page, stats, ".sp-grip", "immediate press after arrival", 25, (i) => ({
      kind: "sp-grip", sel: SP_SEL, axis: "x", delta: i % 2 === 0 ? 30 : -30, hoverMs: 0, setup: i === 0 ? resetSp : blurFocus,
    }));
    await runCondition(page, stats, ".sp-grip", "press after 80ms hover", 25, (i) => ({
      kind: "sp-grip", sel: SP_SEL, axis: "x", delta: i % 2 === 0 ? 30 : -30, hoverMs: 80, setup: i === 0 ? resetSp : blurFocus,
    }));
    await runCondition(page, stats, ".sp-grip", "fast drag (2 steps @ 2ms)", 25, (i) => ({
      kind: "sp-grip", sel: SP_SEL, axis: "x", delta: i % 2 === 0 ? 50 : -50, fast: true, setup: i === 0 ? resetSp : blurFocus,
    }));
    await runCondition(page, stats, ".sp-grip", "tiny movement (1-3px)", 25, (i) => ({
      kind: "sp-grip", sel: SP_SEL, axis: "x", delta: (i % 2 === 0 ? 1 : -1) * ((i % 3) + 1), setup: i === 0 ? resetSp : blurFocus,
    }));
    await runCondition(page, stats, ".sp-grip", "parallel-first (30px along, then across)", 25, (i) => ({
      kind: "sp-grip", sel: SP_SEL, axis: "x", delta: i % 2 === 0 ? 40 : -40, parallelFirst: 30, setup: i === 0 ? resetSp : blurFocus,
    }));
    await runCondition(page, stats, ".sp-grip", "back-to-back immediate", 25, (i) => ({
      kind: "sp-grip", sel: SP_SEL, axis: "x", delta: i % 2 === 0 ? 25 : -25, immediate: i > 0, fast: true, setup: i === 0 ? resetSp : null,
    }));
    await runCondition(page, stats, ".sp-grip", "while tooltip showing", 20, (i) => ({
      kind: "sp-grip", sel: SP_SEL, axis: "x", delta: i % 2 === 0 ? 35 : -35, setup: async () => { if (i === 0) await resetSp(); else await blurFocus(); await showTooltip(); },
    }));
    await runCondition(page, stats, ".sp-grip", "right after typing in chat box (composer focused)", 25, (i) => ({
      kind: "sp-grip", sel: SP_SEL, axis: "x", delta: i % 2 === 0 ? 35 : -35, setup: async () => { if (i === 0) await resetSp(); await typeInComposer(); },
    }));
    await clearComposer();
    await runCondition(page, stats, ".sp-grip", "after selecting text", 20, (i) => ({
      kind: "sp-grip", sel: SP_SEL, axis: "x", delta: i % 2 === 0 ? 35 : -35, setup: async () => { if (i === 0) await resetSp(); else await blurFocus(); await selectChatText(); },
    }));
    await runCondition(page, stats, ".sp-grip", "after context menu closed (Esc)", 15, (i) => ({
      kind: "sp-grip", sel: SP_SEL, axis: "x", delta: i % 2 === 0 ? 35 : -35, setup: async () => { if (i === 0) await resetSp(); await openAndCloseContextMenu(); },
    }));
    await runCondition(page, stats, ".sp-grip", "press directly while context menu open", 15, (i) => ({
      kind: "sp-grip", sel: SP_SEL, axis: "x", delta: i % 2 === 0 ? 35 : -35, setup: async () => { if (i === 0) await resetSp(); await openAndKeepContextMenu(); },
    }));
    await runCondition(page, stats, ".sp-grip", "after window blur->focus", 15, (i) => ({
      kind: "sp-grip", sel: SP_SEL, axis: "x", delta: i % 2 === 0 ? 35 : -35, setup: async () => { if (i === 0) await resetSp(); else await blurFocus(); await simulateWindowRefocus(); },
    }));
    await setUiScale(1.25);
    await setSidePreview(true, 320);
    await runCondition(page, stats, ".sp-grip", "at 125% UI scale", 20, (i) => ({
      kind: "sp-grip", sel: SP_SEL, axis: "x", delta: i % 2 === 0 ? 35 : -35, setup: blurFocus,
    }));
    await setUiScale(1);
    await setSidePreview(false);

    // =========================================================================
    // 3. .composer-resize (Chat box handle) (>= 300 drags across all conditions)
    // =========================================================================
    const COMP_SEL = "#composerResize";
    await resetComposerH(100);

    await runCondition(page, stats, ".composer-resize", "center, neutral focus (from 100px)", 30, (i) => ({
      kind: "composer-resize", sel: COMP_SEL, axis: "y", delta: i % 2 === 0 ? -40 : 40, setup: blurFocus,
    }));
    await runCondition(page, stats, ".composer-resize", "outer catch edge (±2px)", 30, (i) => ({
      kind: "composer-resize", sel: COMP_SEL, axis: "y", delta: i % 2 === 0 ? -35 : 35, edgeOffset: i % 2 === 0 ? 2 : -2, setup: blurFocus,
    }));
    await runCondition(page, stats, ".composer-resize", "immediate press after arrival", 25, (i) => ({
      kind: "composer-resize", sel: COMP_SEL, axis: "y", delta: i % 2 === 0 ? -30 : 30, hoverMs: 0, setup: blurFocus,
    }));
    await runCondition(page, stats, ".composer-resize", "press after 80ms hover (own tooltip showing)", 25, (i) => ({
      kind: "composer-resize", sel: COMP_SEL, axis: "y", delta: i % 2 === 0 ? -30 : 30, hoverMs: 80, setup: blurFocus,
    }));
    await runCondition(page, stats, ".composer-resize", "fast drag (2 steps @ 2ms)", 25, (i) => ({
      kind: "composer-resize", sel: COMP_SEL, axis: "y", delta: i % 2 === 0 ? -50 : 50, fast: true, setup: blurFocus,
    }));
    // Tiny movement from 100px AND from default single-line (40px)!
    await resetComposerH(100);
    await runCondition(page, stats, ".composer-resize", "tiny movement (1-3px) from 100px", 20, (i) => ({
      kind: "composer-resize", sel: COMP_SEL, axis: "y", delta: (i % 2 === 0 ? -1 : 1) * ((i % 3) + 1), setup: blurFocus,
    }));
    await runCondition(page, stats, ".composer-resize", "tiny upward movement (1-3px) from default single-line", 20, (i) => ({
      kind: "composer-resize", sel: COMP_SEL, axis: "y", delta: -((i % 3) + 1),
      setup: async () => { await resetComposerH(null); await blurFocus(); },
    }));
    await resetComposerH(100);
    await runCondition(page, stats, ".composer-resize", "parallel-first (30px along, then up/down)", 25, (i) => ({
      kind: "composer-resize", sel: COMP_SEL, axis: "y", delta: i % 2 === 0 ? -40 : 40, parallelFirst: 30, setup: blurFocus,
    }));
    await runCondition(page, stats, ".composer-resize", "back-to-back immediate", 25, (i) => ({
      kind: "composer-resize", sel: COMP_SEL, axis: "y", delta: i % 2 === 0 ? -25 : 25, immediate: i > 0, fast: true, setup: i === 0 ? blurFocus : null,
    }));
    await runCondition(page, stats, ".composer-resize", "while another tooltip showing", 20, (i) => ({
      kind: "composer-resize", sel: COMP_SEL, axis: "y", delta: i % 2 === 0 ? -35 : 35, setup: async () => { await blurFocus(); await showTooltip(); },
    }));
    await runCondition(page, stats, ".composer-resize", "right after typing in chat box (composer focused)", 25, (i) => ({
      kind: "composer-resize", sel: COMP_SEL, axis: "y", delta: i % 2 === 0 ? -35 : 35, setup: typeInComposer,
    }));
    await clearComposer();
    await runCondition(page, stats, ".composer-resize", "after selecting text", 20, (i) => ({
      kind: "composer-resize", sel: COMP_SEL, axis: "y", delta: i % 2 === 0 ? -35 : 35, setup: async () => { await blurFocus(); await selectChatText(); },
    }));
    await runCondition(page, stats, ".composer-resize", "after context menu closed (Esc)", 15, (i) => ({
      kind: "composer-resize", sel: COMP_SEL, axis: "y", delta: i % 2 === 0 ? -35 : 35, setup: openAndCloseContextMenu,
    }));
    await runCondition(page, stats, ".composer-resize", "press directly while context menu open", 15, (i) => ({
      kind: "composer-resize", sel: COMP_SEL, axis: "y", delta: i % 2 === 0 ? -35 : 35, setup: openAndKeepContextMenu,
    }));
    await runCondition(page, stats, ".composer-resize", "after window blur->focus", 15, (i) => ({
      kind: "composer-resize", sel: COMP_SEL, axis: "y", delta: i % 2 === 0 ? -35 : 35, setup: async () => { await blurFocus(); await simulateWindowRefocus(); },
    }));
    await setUiScale(1.25);
    await runCondition(page, stats, ".composer-resize", "at 125% UI scale", 20, (i) => ({
      kind: "composer-resize", sel: COMP_SEL, axis: "y", delta: i % 2 === 0 ? -35 : 35, setup: blurFocus,
    }));
    await setUiScale(1);

    // Aggregate per divider kind
    const totals = {};
    for (const s of stats) {
      const t = totals[s.dividerGroup] ||= { attempts: 0, failures: 0, cursorShownFailures: 0, hoverShownFailures: 0 };
      t.attempts += s.attempts;
      t.failures += s.failures;
      t.cursorShownFailures += s.cursorShownFailures;
      t.hoverShownFailures += s.hoverShownFailures;
    }

    if (JSON_OUT) {
      console.log(JSON.stringify({ totals, stats, pageErrors: page.errors }, null, 2));
    } else {
      console.log("\n=== DIVIDER FIRST-ATTEMPT DRAG STRESS RESULTS ===");
      for (const [g, t] of Object.entries(totals)) {
        const pct = t.attempts ? ((t.failures / t.attempts) * 100).toFixed(1) : "0.0";
        console.log(`TOTAL ${g}: ${t.failures}/${t.attempts} failed (${pct}%) [cursor shown on fail: ${t.cursorShownFailures}, :hover on fail: ${t.hoverShownFailures}]`);
      }
      console.log("\nPer-condition breakdown:");
      for (const s of stats) {
        const mark = s.failures > 0 ? "FAIL" : "ok  ";
        console.log(`  [${mark}] ${s.dividerGroup.padEnd(16)} | ${s.condition.padEnd(55)} | ${String(s.failures).padStart(3)}/${String(s.attempts).padStart(3)} (${String(s.ratePct).padStart(5)}%)`);
        if (s.sampleFail) {
          console.log(`         probe: ${JSON.stringify(s.sampleFail.beforeProbe)} moved=${s.sampleFail.movedPx}px resizingDuring=${s.sampleFail.resizingDuring}`);
          console.log(`         diag : ${JSON.stringify((s.sampleFail.diag || []).slice(0, 10))}`);
        }
      }
      if (page.errors.length) console.log("\nPage errors:", page.errors);
    }
  } finally {
    await page?.close();
    try { await demo?.close(); } catch { /* closed */ }
    await rmDirRetry(demo?.dataDir);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
