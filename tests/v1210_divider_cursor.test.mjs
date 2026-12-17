// v1.2.10 divider regression suite: dragging a divider line must ONLY resize, never pick the pane up into the
// move-panel docking UI ("Chat -> Dock Right of Chat"), and the page-wide resize cursor must never get stuck.
// Root causes fixed:
//   1. web/hold_move.js: BODY_DRAG_EXCLUDE / HOLD_EXCLUDE / ALT_DRAG_EXCLUDE did not list .sp-grip (the Side Preview
//      edge) or .composer-resize; both are text-less strips, so isEmptySpace() said "empty panel space" and the dock
//      turned the divider press into a pane move. Now every divider is listed in all three, and canBodyDrag / the hold
//      eligibility also refuse anything showing a resize cursor (inline or computed).
//   2. the divider handlers only cleaned up on the handle's own pointerup / pointercancel; a stolen drag, a lost
//      focus or Esc left body.dock-resize-x / -y (cursor: col-resize !important) behind. Now one idempotent
//      endResize() runs on pointerup / pointercancel / mouseup / lost capture / window blur / Escape, and the dock
//      clears stale resize cursors when a panel drag starts or ends.
// Part 1 is pure (node), part 2 drags the REAL dividers with real mouse input in headless Chrome / Edge over the
// DevTools protocol against the synthetic demo server (offline, zero npm dependencies).
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { canBodyDrag, hasResizeCursor, beginResize, clearResizeCursor, BODY_DRAG_EXCLUDE, HOLD_EXCLUDE, ALT_DRAG_EXCLUDE, RESIZE_BODY_CLASSES } from "../web/hold_move.js";
import { findBrowser, stopBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { groupTurns, layoutMarks, markIndexOf, activeTurnAt, plainSnippet, shortTime, scrubberFits, MAX_MARKS, MIN_PANE_W, MIN_GAP_PX } from "../web/turn_scrubber.js";
import { seedScrubberChats, openCdpPage, markCenterJs, WIDE_CHAT_JS } from "../scripts/v1210_scrubber_proof.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DIVIDERS = [".sp-grip", ".composer-resize", ".dock-splitter", ".resize-handle", "[data-resize]"];

// ------------------------------------------------------------------ tiny DOM stand-ins (node)
function fakeEl(spec, parent = null, { text = "", cursor = "", computed = null } = {}) {
  const [, tag = "div", rest = ""] = /^([a-z0-9]*)(.*)$/i.exec(spec);
  const el = { nodeType: 1, tag: tag || "div", classes: [], id: "", attrs: {}, parentElement: parent, style: { cursor }, childNodes: text ? [{ nodeType: 3, nodeValue: text }] : [] };
  for (const m of rest.matchAll(/\.([\w-]+)|#([\w-]+)|\[([\w-]+)(?:='([^']*)')?\]/g)) { if (m[1]) el.classes.push(m[1]); else if (m[2]) el.id = m[2]; else el.attrs[m[3]] = m[4] ?? ""; }
  if (computed) el.ownerDocument = { defaultView: { getComputedStyle: () => ({ cursor: computed }) } };
  const matchOne = (node, sel) => {
    if (/[\s>:]/.test(sel)) return false;
    const [, t = "", r = ""] = /^([a-z0-9]*)(.*)$/i.exec(sel);
    if (t && node.tag !== t) return false;
    for (const m of r.matchAll(/\.([\w-]+)|#([\w-]+)|\[([\w-]+)(?:='([^']*)')?\]/g)) {
      if (m[1] && !node.classes.includes(m[1])) return false;
      if (m[2] && node.id !== m[2]) return false;
      if (m[3] && (!(m[3] in node.attrs) || (m[4] !== undefined && node.attrs[m[3]] !== m[4]))) return false;
    }
    return true;
  };
  el.closest = (list) => { const sels = list.split(",").map((x) => x.trim()); for (let n = el; n; n = n.parentElement) if (sels.some((x) => matchOne(n, x))) return n; return null; };
  return el;
}
const classList = () => { const s = new Set(); return { add: (...c) => c.forEach((x) => s.add(x)), remove: (...c) => c.forEach((x) => s.delete(x)), contains: (c) => s.has(c), get size() { return s.size; } }; };
function fakeResizeEnv() {
  const win = new EventTarget();
  const body = { classList: classList(), style: { cursor: "", userSelect: "" } };
  const doc = { body, defaultView: win };
  const handle = new EventTarget(); handle.ownerDocument = doc; handle.classList = classList();
  const captured = []; handle.setPointerCapture = (id) => captured.push(id); handle.releasePointerCapture = () => {};
  return { win, body, doc, handle, captured };
}
const ev = (type, props = {}) => Object.assign(new Event(type, { cancelable: true }), props);

describe("v1.2.10 unit: no divider can ever start a pane move", () => {
  const pane = fakeEl(".dock-pane"); const body = fakeEl(".dock-body", pane); const chat = fakeEl(".dpanel#view-chat", body);
  const aside = fakeEl("aside.side-preview#sidePreview", chat);
  const fixtures = {
    ".sp-grip": fakeEl(".sp-grip#spGrip[role='separator']", aside),
    ".composer-resize": fakeEl(".composer-resize#composerResize[role='separator']", fakeEl("div.composer-wrap#composerWrap", chat)),
    ".composer-resize (bare)": fakeEl(".composer-resize", chat),
    ".dock-splitter": fakeEl(".dock-splitter[role='separator']", fakeEl(".dock-split.row")),
    ".resize-handle": fakeEl(".resize-handle", chat),
    "[data-resize]": fakeEl("div[data-resize]", chat),
  };

  test("every divider is listed in BODY_DRAG_EXCLUDE, HOLD_EXCLUDE and ALT_DRAG_EXCLUDE", () => {
    for (const list of [BODY_DRAG_EXCLUDE, HOLD_EXCLUDE, ALT_DRAG_EXCLUDE]) {
      const sels = list.split(",").map((s) => s.trim());
      for (const d of DIVIDERS) assert.ok(sels.includes(d), `${d} in ${list.slice(0, 40)}…`);
    }
  });

  test("canBodyDrag is false for .sp-grip / .composer-resize / .dock-splitter / .resize-handle / [data-resize] (normal + Alt)", () => {
    for (const [name, el] of Object.entries(fixtures)) {
      assert.equal(canBodyDrag(el), false, `${name}`);
      assert.equal(canBodyDrag(el, { alt: true }), false, `${name} (Alt)`);
      assert.equal(canBodyDrag(el, { inHead: true }), false, `${name} (label line)`);
    }
    // the v1.2.9 bug shape: a text-less strip inside empty panel space used to qualify
    assert.equal(canBodyDrag(fakeEl("div", aside)), true, "plain empty space still drags (feature kept)");
  });

  test("defense in depth: any inline or computed *-resize cursor refuses the drag (normal + Alt)", () => {
    for (const c of ["col-resize", "row-resize", "ns-resize", "ew-resize", "nwse-resize", "nesw-resize", "e-resize", "N-RESIZE"]) {
      const inline = fakeEl("div.future-divider", chat, { cursor: c });
      const computed = fakeEl("div.future-divider", chat, { computed: c });
      assert.equal(hasResizeCursor(inline), true, `inline ${c}`); assert.equal(hasResizeCursor(computed), true, `computed ${c}`);
      for (const el of [inline, computed]) { assert.equal(canBodyDrag(el), false, c); assert.equal(canBodyDrag(el, { alt: true }), false, `${c} Alt`); }
    }
    for (const c of ["", "default", "pointer", "grab", "auto"]) assert.equal(hasResizeCursor(fakeEl("div", chat, { cursor: c, computed: c || "auto" })), false, `'${c}' is not a resize cursor`);
    assert.equal(hasResizeCursor(null), false); assert.equal(hasResizeCursor({ nodeType: 3 }), false);
    const throwing = fakeEl("div", chat); throwing.ownerDocument = { defaultView: { getComputedStyle: () => { throw new Error("detached"); } } };
    assert.equal(hasResizeCursor(throwing), false, "a throwing getComputedStyle is safely guarded");
  });

  test("press-and-hold eligibility refuses dividers too (HOLD_EXCLUDE + resize cursor)", () => {
    const src = read("web", "hold_move.js");
    assert.match(src, /if \(e\.target\.closest\(HOLD_EXCLUDE\) \|\| hasResizeCursor\(e\.target\)\) return null;/);
    assert.match(src, /if \(hasResizeCursor\(target\)\) return false;[^\n]*\n {2}if \(alt\)/, "checked BEFORE the Alt branch");
  });
});

describe("v1.2.10 unit: beginResize() — stopPropagation + one idempotent endResize on every exit path", () => {
  const exits = {
    pointerup: (w) => w.dispatchEvent(ev("pointerup")),
    pointercancel: (w) => w.dispatchEvent(ev("pointercancel")),
    mouseup: (w) => w.dispatchEvent(ev("mouseup")),
    blur: (w) => w.dispatchEvent(ev("blur")),
    Escape: (w) => w.dispatchEvent(ev("keydown", { key: "Escape" })),
    lostpointercapture: (w, h) => h.dispatchEvent(ev("lostpointercapture")),
  };
  for (const [name, fire] of Object.entries(exits)) {
    test(`${name} restores cursor / user-select / classes exactly once`, () => {
      const { win, body, handle, captured } = fakeResizeEnv();
      let stopped = false; let prevented = false; const moves = []; const ends = [];
      const down = { pointerId: 7, clientX: 10, clientY: 10, preventDefault: () => { prevented = true; }, stopPropagation: () => { stopped = true; } };
      const end = beginResize(down, handle, { axis: name === "mouseup" ? "y" : "x", onMove: (e) => moves.push(e.clientX), onEnd: (e, info) => ends.push(info) });
      assert.ok(stopped && prevented, "press stopped from reaching ancestor pane-drag / hold listeners");
      assert.deepEqual(captured, [7]);
      assert.ok(handle.classList.contains("drag"));
      assert.ok(body.classList.contains(name === "mouseup" ? "dock-resize-y" : "dock-resize-x"));
      assert.match(body.style.cursor, /resize/); assert.equal(body.style.userSelect, "none");
      win.dispatchEvent(ev("pointermove", { clientX: 42 })); assert.deepEqual(moves, [42]);
      fire(win, handle);
      assert.equal(body.style.cursor, ""); assert.equal(body.style.userSelect, "");
      for (const c of RESIZE_BODY_CLASSES) assert.equal(body.classList.contains(c), false, c);
      assert.equal(handle.classList.contains("drag"), false);
      assert.equal(ends.length, 1); assert.equal(ends[0].cancelled, !["pointerup", "mouseup"].includes(name));
      // idempotent: every other exit path afterwards is a no-op, and moves are no longer forwarded
      for (const f of Object.values(exits)) f(win, handle); end(); end();
      win.dispatchEvent(ev("pointermove", { clientX: 99 }));
      assert.equal(ends.length, 1, "endResize ran exactly once"); assert.deepEqual(moves, [42]);
    });
  }
  test("Escape during a divider drag is swallowed (it must not also close the Side Preview)", () => {
    const { win, handle } = fakeResizeEnv();
    beginResize({ pointerId: 1, preventDefault() {}, stopPropagation() {} }, handle, {});
    const esc = ev("keydown", { key: "Escape" }); win.dispatchEvent(esc);
    assert.equal(esc.defaultPrevented, true);
    assert.equal(esc.cancelBubble, true, "propagation stopped (window capture phase: the app's Esc-closes-preview handler never sees it)");
  });
  test("clearResizeCursor only clears resize cursors (never a non-resize inline cursor)", () => {
    const body = { classList: classList(), style: { cursor: "col-resize", userSelect: "none" } };
    body.classList.add("dock-resize-x", "dock-resize-y", "dock-resizing", "dock-dragging");
    clearResizeCursor({ body });
    assert.equal(body.style.cursor, ""); assert.equal(body.style.userSelect, "");
    assert.equal(body.classList.contains("dock-dragging"), true, "panel-drag class untouched");
    const b2 = { classList: classList(), style: { cursor: "wait", userSelect: "" } }; clearResizeCursor({ body: b2 }); assert.equal(b2.style.cursor, "wait");
    clearResizeCursor(null); clearResizeCursor({}); // no DOM: no throw
  });
});

describe("v1.2.10 static wiring: every divider handler uses the hardened lifecycle", () => {
  test(".sp-grip (side_preview.js) and .composer-resize (app.js) go through beginResize + stop mousedown", () => {
    const sp = read("web", "side_preview.js"); const app = read("web", "app.js");
    assert.match(sp, /^import \{ beginResize \} from "\.\/hold_move\.js";/m);
    assert.match(sp, /beginResize\(e, grip, \{\s*axis: "x",/);
    assert.match(sp, /grip\.addEventListener\("mousedown", \(e\) => e\.stopPropagation\(\)\)/);
    assert.match(app, /^import \{ createHoldMove, beginResize \} from "\.\/hold_move\.js";/m);
    assert.match(app, /beginResize\(e, grip, \{\s*axis: "y",/);
    assert.match(app, /grip\.addEventListener\("mousedown", \(e\) => e\.stopPropagation\(\)\);/);
    for (const src of [sp, app]) assert.doesNotMatch(src, /grip\.addEventListener\("pointerup"/, "no handle-only cleanup left");
  });
  test(".dock-splitter (flex_dock.js): stopPropagation, window pointerup / mouseup / pointercancel / blur, cursor reset, stale-cursor clearing", () => {
    const dock = read("web", "flex_dock.js");
    assert.match(dock, /if \(sp && root\.contains\(sp\)\) \{ e\.stopPropagation\(\); if \(!locked\(\) && !sp\.dataset\.fixed\) startResize\(e, sp\); return; \}/);
    const fn = dock.slice(dock.indexOf("function startResize(e, sp)"), dock.indexOf("function commitPlan("));
    for (const t of ['window.addEventListener("pointerup", up, true)', 'window.addEventListener("mouseup", up, true)', 'window.addEventListener("pointercancel", lost, true)', 'window.addEventListener("blur", lost, true)', 'window.addEventListener("keydown", key, true)',
      'window.removeEventListener("pointerup", up, true)', 'window.removeEventListener("blur", lost, true)', "clearResizeCursor(document)", 'document.body.style.cursor = ""; document.body.style.userSelect = "";', "if (finished) return; finished = true;"]) assert.ok(fn.includes(t), t);
    assert.match(dock, /function endDrag\(\) \{[^}]*if \(!resizing\) clearResizeCursor\(document\);/);
    assert.match(dock, /function startVisual\(id, x, y\) \{\n\s*if \(!resizing\) clearResizeCursor\(document\);/);
  });
});

// ------------------------------------------------------------------ real headless Chrome drags
const BROWSER = findBrowser();

async function openPage(baseUrl, token, { width = 1440, height = 900 } = {}) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-drag-"));
  const browser = spawn(BROWSER, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--disable-background-networking", "--disable-sync", "--disable-component-update", "--mute-audio", `--window-size=${width},${height}`, "--force-device-scale-factor=1", "about:blank"], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
  const wsUrl = await new Promise((resolve, reject) => {
    let buf = ""; const t = setTimeout(() => reject(new Error("browser did not start")), 20000);
    browser.stderr.on("data", (c) => { buf += c; const m = /DevTools listening on (ws:\/\/\S+)/.exec(buf); if (m) { clearTimeout(t); resolve(m[1]); } });
    browser.on("exit", (code) => { clearTimeout(t); reject(new Error(`browser exited (${code})`)); });
  });
  const ws = new WebSocket(wsUrl); await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0; const pending = new Map(); let sessionId = null; const errors = [];
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && pending.has(msg.id)) { const p = pending.get(msg.id); pending.delete(msg.id); if (msg.error) p.reject(new Error(msg.error.message)); else p.resolve(msg.result); return; }
    if (msg.sessionId === sessionId && msg.method === "Runtime.exceptionThrown") errors.push(msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text);
  };
  const send = (method, params = {}, sid) => new Promise((resolve, reject) => { const i = ++id; pending.set(i, { resolve, reject }); ws.send(JSON.stringify({ id: i, method, params, ...(sid ? { sessionId: sid } : {}) })); });
  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  ({ sessionId } = await send("Target.attachToTarget", { targetId, flatten: true }));
  const S = (m, p) => send(m, p, sessionId);
  await S("Runtime.enable"); await S("Page.enable");
  await S("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  const evaluate = async (expression) => { const r = await S("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(`evaluate: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`); return r.result.value; };
  const waitFor = async (expr, ms = 20000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await evaluate(expr)) return true; await sleep(80); } throw new Error(`timeout waiting for: ${expr}`); };
  await S("Page.navigate", { url: `${baseUrl}/#token=${encodeURIComponent(token)}` });
  await waitFor("document.readyState === 'complete' && !!window.__hmd");
  await waitFor("document.querySelectorAll('#dock .dock-pane').length > 0");
  await sleep(800);
  // real mouse input (Chrome turns these into pointerdown / pointermove / pointerup + mouse events)
  const mouse = async (type, x, y, { buttons = 1, modifiers = 0 } = {}) => S("Input.dispatchMouseEvent", { type, x, y, button: type === "mouseMoved" && !buttons ? "none" : "left", buttons, clickCount: type === "mouseMoved" ? 0 : 1, modifiers });
  const press = (x, y, o) => mouse("mousePressed", x, y, o);
  const moveTo = async (x0, y0, x1, y1, o, steps = 8) => { for (let i = 1; i <= steps; i++) { await mouse("mouseMoved", Math.round(x0 + ((x1 - x0) * i) / steps), Math.round(y0 + ((y1 - y0) * i) / steps), o); await sleep(16); } };
  const release = (x, y, o) => mouse("mouseReleased", x, y, { buttons: 0, ...o });
  const key = async (k) => { const code = k === "Escape" ? 27 : 0; await S("Input.dispatchKeyEvent", { type: "rawKeyDown", key: k, code: k, windowsVirtualKeyCode: code }); await S("Input.dispatchKeyEvent", { type: "keyUp", key: k, code: k, windowsVirtualKeyCode: code }); };
  const close = async () => { try { ws.close(); } catch { /* closed */ } await stopBrowser(browser); return rmDirRetry(profile); };
  return { evaluate, waitFor, press, moveTo, release, mouse, key, close, errors };
}

// page-side recorder: did the move-panel UI (ghost, drop overlay, body.dock-dragging, hold ring) EVER show up?
const RECORDER_JS = `(() => {
  const st = window.__divRec = { ghost: false, drop: false, dragging: false, ring: false, cursorsDuring: new Set() };
  const check = () => {
    const vis = (sel) => [...document.querySelectorAll(sel)].some((el) => !el.hidden && getComputedStyle(el).display !== "none");
    st.ghost ||= vis(".dock-ghost"); st.drop ||= vis(".dock-drop"); st.ring ||= vis(".hold-ring");
    st.dragging ||= document.body.classList.contains("dock-dragging");
  };
  const mo = new MutationObserver(check); mo.observe(document.body, { subtree: true, attributes: true, attributeFilter: ["hidden", "class", "style"] });
  for (const t of ["pointermove", "pointerdown", "pointerup"]) window.addEventListener(t, check, true);
  window.__divRecReset = () => { Object.assign(st, { ghost: false, drop: false, dragging: false, ring: false }); };
  return true;
})()`;
const STATE_JS = `(() => ({
  inlineCursor: document.body.style.cursor, userSelect: document.body.style.userSelect,
  resizeX: document.body.classList.contains("dock-resize-x"), resizeY: document.body.classList.contains("dock-resize-y"), resizing: document.body.classList.contains("dock-resizing"),
  bodyCursor: getComputedStyle(document.body).cursor, gripDrag: !!document.querySelector(".sp-grip.drag, .composer-resize.drag, .dock-splitter.drag"),
  moveUi: { ...window.__divRec, cursorsDuring: undefined },
}))()`;
const center = (sel) => `(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null; el.scrollIntoView?.({ block: "nearest" }); const r = el.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), w: r.width, h: r.height }; })()`;
const NO_MOVE_UI = { ghost: false, drop: false, dragging: false, ring: false };
function assertClean(s, label) {
  assert.equal(s.inlineCursor, "", `${label}: body.style.cursor restored`);
  assert.equal(s.userSelect, "", `${label}: body.style.userSelect restored`);
  assert.equal(s.resizeX, false, `${label}: dock-resize-x removed`); assert.equal(s.resizeY, false, `${label}: dock-resize-y removed`); assert.equal(s.resizing, false, `${label}: dock-resizing removed`);
  assert.doesNotMatch(s.bodyCursor, /resize/, `${label}: computed body cursor is no longer a resize cursor (${s.bodyCursor})`);
  assert.equal(s.gripDrag, false, `${label}: no divider left in .drag`);
}

describe("v1.2.10 real headless Chrome: dragging dividers resizes only, never moves panels, never sticks the cursor", { skip: BROWSER ? false : "no Chrome / Edge on this machine" }, () => {
  let demo = null; let page = null;
  before(async () => {
    demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app", "billing-service"] }, serverOptions: { requireAuth: true } });
    page = await openPage(demo.url, demo.app.accessToken);
    await page.evaluate(RECORDER_JS);
  });
  after(async () => { const removed = await page?.close(); assert.notEqual(removed, false, "temp Chrome profile removed"); try { await demo?.close(); } catch { /* closed */ } await rmDirRetry(demo?.dataDir); });

  const openSidePreview = async () => {
    await page.evaluate(`(() => { const sp = document.getElementById("sidePreview"); sp.hidden = false; document.getElementById("view-chat").classList.add("sp-open"); return true; })()`);
    await page.waitFor(`document.getElementById("sidePreview").getBoundingClientRect().width > 200 && getComputedStyle(document.getElementById("spGrip")).cursor === "col-resize"`);
  };
  const spWidth = () => page.evaluate(`Math.round(document.getElementById("sidePreview").getBoundingClientRect().width)`);

  test("in the real page canBodyDrag refuses .sp-grip / .composer-resize / .dock-splitter and any resize-cursor element", async () => {
    await openSidePreview();
    const r = await page.evaluate(`(async () => {
      const { canBodyDrag, hasResizeCursor } = await import("/hold_move.js");
      const q = (s) => document.querySelector(s);
      const probe = document.createElement("div"); probe.style.cssText = "width:20px;height:20px"; q("#view-chat").appendChild(probe);
      const out = {};
      for (const s of ["#spGrip", "#composerResize", ".dock-split.row > .dock-splitter", ".dock-split.col > .dock-splitter"]) { const el = q(s); out[s] = el ? [canBodyDrag(el), canBodyDrag(el, { alt: true })] : "missing"; }
      out.emptySpace = canBodyDrag(probe);
      for (const c of ["col-resize", "row-resize", "ns-resize"]) { probe.style.cursor = c; out[c] = [hasResizeCursor(probe), canBodyDrag(probe), canBodyDrag(probe, { alt: true })]; }
      probe.style.cursor = ""; const st = document.createElement("style"); st.textContent = ".x-future-divider { cursor: ew-resize }"; document.head.appendChild(st);
      probe.className = "x-future-divider"; out.computed = [hasResizeCursor(probe), canBodyDrag(probe), canBodyDrag(probe, { alt: true })];
      probe.remove(); st.remove();
      return out;
    })()`);
    assert.deepEqual(r["#spGrip"], [false, false], ".sp-grip");
    assert.deepEqual(r["#composerResize"], [false, false], ".composer-resize");
    assert.deepEqual(r[".dock-split.row > .dock-splitter"], [false, false], "row .dock-splitter");
    if (r[".dock-split.col > .dock-splitter"] !== "missing") assert.deepEqual(r[".dock-split.col > .dock-splitter"], [false, false], "col .dock-splitter");
    assert.equal(r.emptySpace, true, "a plain empty strip in Chat still drags (control)");
    for (const c of ["col-resize", "row-resize", "ns-resize"]) assert.deepEqual(r[c], [true, false, false], c);
    assert.deepEqual(r.computed, [true, false, false], "a stylesheet (computed) ew-resize cursor");
  });

  test("Side Preview .sp-grip: drag resizes the preview, never shows .dock-drop / .dock-ghost, cursor restored on release", async () => {
    await openSidePreview(); await page.evaluate("window.__divRecReset(); true");
    const g = await page.evaluate(center("#spGrip")); assert.ok(g, "grip visible");
    const w0 = await spWidth();
    await page.mouse("mouseMoved", g.x, g.y, { buttons: 0 }); await page.press(g.x, g.y);
    await page.moveTo(g.x, g.y, g.x + 140, g.y + 30); // narrower (the preview is capped at 70 % of the chat width)
    const during = await page.evaluate(STATE_JS);
    assert.equal(during.resizeX, true, "dock-resize-x while dragging"); assert.equal(during.inlineCursor, "col-resize"); assert.equal(during.gripDrag, true);
    await page.release(g.x + 140, g.y + 30); await sleep(60);
    const w1 = await spWidth();
    const after = await page.evaluate(STATE_JS);
    console.log(`  live proof .sp-grip: width ${w0}px -> ${w1}px; during=${during.bodyCursor}; after=${after.bodyCursor}; moveUi=${JSON.stringify(after.moveUi)}`);
    assert.ok(w0 - w1 >= 100, `preview narrowed by the drag (${w0} -> ${w1})`);
    assert.deepEqual(after.moveUi, NO_MOVE_UI, "no move-panel UI ever appeared");
    assertClean(after, ".sp-grip release");
    assert.equal(await page.evaluate(`localStorage.getItem("hmd_sp_w")`), String(w1), "width remembered");
  });

  test("Side Preview .sp-grip: window blur mid-drag restores the cursor; moving on with the button down never starts a pane move", async () => {
    await page.evaluate("window.__divRecReset(); true");
    const g = await page.evaluate(center("#spGrip")); const w0 = await spWidth();
    await page.press(g.x, g.y); await page.moveTo(g.x, g.y, g.x - 60, g.y);
    assert.equal((await page.evaluate(STATE_JS)).resizeX, true);
    await page.evaluate(`window.dispatchEvent(new Event("blur")); true`);
    assertClean(await page.evaluate(STATE_JS), ".sp-grip blur");
    const w1 = await spWidth();
    await page.moveTo(g.x - 60, g.y, g.x + 200, g.y + 120); // still holding the button after focus came back
    assert.equal(await spWidth(), w1, "the ended resize no longer follows the pointer");
    await page.release(g.x + 200, g.y + 120); await sleep(60);
    const s = await page.evaluate(STATE_JS);
    assert.ok(w1 - w0 >= 40, `resized before the blur (${w0} -> ${w1})`);
    assert.deepEqual(s.moveUi, NO_MOVE_UI, "no move-panel UI"); assertClean(s, ".sp-grip after blur + release");
  });

  test("Side Preview .sp-grip: Escape ends the drag, restores the cursor and does NOT close the preview", async () => {
    await page.evaluate("window.__divRecReset(); true");
    const g = await page.evaluate(center("#spGrip"));
    await page.press(g.x, g.y); await page.moveTo(g.x, g.y, g.x - 40, g.y);
    await page.key("Escape");
    assertClean(await page.evaluate(STATE_JS), ".sp-grip Escape");
    assert.equal(await page.evaluate(`!document.getElementById("sidePreview").hidden`), true, "preview still open");
    await page.release(g.x - 40, g.y);
    assert.deepEqual((await page.evaluate(STATE_JS)).moveUi, NO_MOVE_UI);
  });

  test("Side Preview .sp-grip: Alt+drag and a long still hold never pick up the Chat pane", async () => {
    await page.evaluate("window.__divRecReset(); true");
    const g = await page.evaluate(center("#spGrip"));
    await page.press(g.x, g.y, { modifiers: 1 }); await page.moveTo(g.x, g.y, g.x - 50, g.y + 60, { modifiers: 1 }); await page.release(g.x - 50, g.y + 60, { modifiers: 1 }); await sleep(60);
    let s = await page.evaluate(STATE_JS); assert.deepEqual(s.moveUi, NO_MOVE_UI, "Alt+drag"); assertClean(s, "Alt+drag");
    const g2 = await page.evaluate(center("#spGrip"));
    await page.press(g2.x, g2.y); await sleep(1100); await page.release(g2.x, g2.y); await sleep(60);
    s = await page.evaluate(STATE_JS); assert.deepEqual(s.moveUi, NO_MOVE_UI, "press-and-hold"); assertClean(s, "press-and-hold");
    await page.evaluate(`(() => { document.getElementById("sidePreview").hidden = true; document.getElementById("view-chat").classList.remove("sp-open"); return true; })()`);
  });

  test(".composer-resize: drag resizes the chat box, never shows move-panel UI, cursor restored on release / blur / Escape", async () => {
    await page.evaluate("window.__divRecReset(); true");
    const hOf = () => page.evaluate(`Math.round(document.getElementById("composer").getBoundingClientRect().height)`);
    const g = await page.evaluate(center("#composerResize")); assert.ok(g && g.w > 20, "composer divider visible");
    const h0 = await hOf();
    await page.press(g.x, g.y); await page.moveTo(g.x, g.y, g.x + 10, g.y - 90);
    const during = await page.evaluate(STATE_JS);
    assert.equal(during.resizeY, true, "dock-resize-y while dragging"); assert.equal(during.inlineCursor, "row-resize");
    await page.release(g.x + 10, g.y - 90); await sleep(60);
    const h1 = await hOf(); const after = await page.evaluate(STATE_JS);
    console.log(`  live proof .composer-resize: height ${h0}px -> ${h1}px; during=${during.bodyCursor}; after=${after.bodyCursor}; moveUi=${JSON.stringify(after.moveUi)}`);
    assert.ok(h1 - h0 >= 60, `chat box grew (${h0} -> ${h1})`);
    assert.deepEqual(after.moveUi, NO_MOVE_UI); assertClean(after, ".composer-resize release");
    for (const exit of ["blur", "Escape"]) {
      const g2 = await page.evaluate(center("#composerResize"));
      await page.press(g2.x, g2.y); await page.moveTo(g2.x, g2.y, g2.x, g2.y + 30);
      assert.equal((await page.evaluate(STATE_JS)).resizeY, true);
      if (exit === "blur") await page.evaluate(`window.dispatchEvent(new Event("blur")); true`); else await page.key("Escape");
      assertClean(await page.evaluate(STATE_JS), `.composer-resize ${exit}`);
      await page.moveTo(g2.x, g2.y + 30, g2.x - 150, g2.y - 150); await page.release(g2.x - 150, g2.y - 150); await sleep(60);
      const s = await page.evaluate(STATE_JS); assert.deepEqual(s.moveUi, NO_MOVE_UI, exit); assertClean(s, `.composer-resize ${exit} + release`);
    }
    await page.evaluate(`document.getElementById("composerResize").dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); true`); // reset
  });

  // the widest row divider between two real panes
  const SPLITTER_JS = `(() => {
    const sps = [...document.querySelectorAll("#dock .dock-split.row > .dock-splitter")].filter((s) => !s.dataset.fixed && s.offsetParent && getComputedStyle(s).visibility !== "hidden");
    const pick = sps.map((s) => ({ s, a: s.previousElementSibling, b: s.nextElementSibling })).filter((x) => x.a && x.b && x.a.getBoundingClientRect().width > 200 && x.b.getBoundingClientRect().width > 200)
      .sort((p, q) => q.a.getBoundingClientRect().height - p.a.getBoundingClientRect().height)[0];
    if (!pick) return null;
    document.querySelectorAll("[data-v1210]").forEach((e) => e.removeAttribute("data-v1210"));
    pick.s.dataset.v1210 = "sp"; pick.a.dataset.v1210 = "a";
    const r = pick.s.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + Math.min(r.height / 2, 300)), aw: Math.round(pick.a.getBoundingClientRect().width) };
  })()`;
  const aWidth = () => page.evaluate(`Math.round(document.querySelector("[data-v1210='a']").getBoundingClientRect().width)`);

  test(".dock-splitter: drag resizes the panes, never moves a panel, dock-resize-x removed on release", async () => {
    await page.evaluate("window.__divRecReset(); true");
    const g = await page.evaluate(SPLITTER_JS); assert.ok(g, "a draggable row divider between two panes");
    await page.press(g.x, g.y); await page.moveTo(g.x, g.y, g.x + 80, g.y + 20);
    const during = await page.evaluate(STATE_JS);
    assert.equal(during.resizeX, true, "dock-resize-x while dragging"); assert.equal(during.resizing, true);
    await page.release(g.x + 80, g.y + 20); await sleep(250);
    const g1 = await page.evaluate(SPLITTER_JS); const after = await page.evaluate(STATE_JS);
    console.log(`  live proof .dock-splitter: left pane ${g.aw}px -> ${g1?.aw}px; during=${during.bodyCursor}; after=${after.bodyCursor}; moveUi=${JSON.stringify(after.moveUi)}`);
    assert.ok(g1 && Math.abs(g1.aw - g.aw) >= 40, `left pane resized (${g.aw} -> ${g1?.aw})`);
    assert.deepEqual(after.moveUi, NO_MOVE_UI); assertClean(after, ".dock-splitter release");
  });

  for (const exit of ["blur", "Escape"]) {
    test(`.dock-splitter: ${exit} mid-drag cancels (layout restored) and removes dock-resize-x / -y`, async () => {
      await page.evaluate("window.__divRecReset(); true");
      const g = await page.evaluate(SPLITTER_JS); assert.ok(g);
      await page.press(g.x, g.y); await page.moveTo(g.x, g.y, g.x - 90, g.y);
      await sleep(60); assert.ok(Math.abs((await aWidth()) - g.aw) >= 40, "live preview moved");
      assert.equal((await page.evaluate(STATE_JS)).resizeX, true);
      if (exit === "blur") await page.evaluate(`window.dispatchEvent(new Event("blur")); true`); else await page.key("Escape");
      assertClean(await page.evaluate(STATE_JS), `.dock-splitter ${exit}`);
      await page.moveTo(g.x - 90, g.y, g.x - 240, g.y + 160); await page.release(g.x - 240, g.y + 160); await sleep(250);
      const s = await page.evaluate(STATE_JS);
      assert.ok(Math.abs((await aWidth()) - g.aw) <= 2, `${exit} restored the pre-drag sizes`);
      assert.deepEqual(s.moveUi, NO_MOVE_UI, exit); assertClean(s, `.dock-splitter ${exit} + release`);
    });
  }

  test("a stale resize cursor is cleared when a real panel drag starts and ends (empty pane space still moves panes)", async () => {
    await page.evaluate(`(() => { document.body.classList.add("dock-resize-x"); document.body.style.cursor = "col-resize"; window.__divRecReset(); return true; })()`);
    const p = await page.evaluate(`(() => { const h = [...document.querySelectorAll("#dock .dock-pane .dock-head")].find((x) => x.offsetParent && x.getBoundingClientRect().width > 200); if (!h) return null; const r = h.getBoundingClientRect(); const t = h.querySelector(".dock-acts"); const right = t ? t.getBoundingClientRect().left : r.right; return { x: Math.round((r.left + right) / 2), y: Math.round(r.top + r.height / 2) }; })()`);
    assert.ok(p, "a pane label line");
    await page.evaluate(`(() => { document.body.classList.remove("dock-resize-x"); document.body.style.cursor = ""; return true; })()`); // the press itself must not hit a resize cursor
    await page.press(p.x, p.y);
    await page.evaluate(`(() => { document.body.classList.add("dock-resize-y"); document.body.style.cursor = "row-resize"; return true; })()`); // stale state injected after the press
    await page.moveTo(p.x, p.y, p.x + 120, p.y + 90);
    const during = await page.evaluate(STATE_JS);
    assert.equal(during.moveUi.dragging, true, "control: the label line still starts a real panel drag");
    assert.equal(during.resizeY, false, "startVisual cleared the stale dock-resize-y"); assert.equal(during.inlineCursor, "", "…and the inline resize cursor");
    await page.key("Escape"); await page.release(p.x + 120, p.y + 90); await sleep(120);
    await page.evaluate(`(() => { document.body.classList.add("dock-resize-x"); return true; })()`);
    const p2 = await page.evaluate(`(() => { const h = [...document.querySelectorAll("#dock .dock-pane .dock-head")].find((x) => x.offsetParent && x.getBoundingClientRect().width > 200); const r = h.getBoundingClientRect(); const t = h.querySelector(".dock-acts"); const right = t ? t.getBoundingClientRect().left : r.right; return { x: Math.round((r.left + right) / 2), y: Math.round(r.top + r.height / 2) }; })()`);
    await page.evaluate(`(() => { document.body.classList.remove("dock-resize-x"); return true; })()`);
    await page.press(p2.x, p2.y); await page.moveTo(p2.x, p2.y, p2.x + 30, p2.y + 30);
    await page.evaluate(`(() => { document.body.classList.add("dock-resize-x"); return true; })()`);
    await page.release(p2.x, p2.y); await sleep(200); // released back on its own spot: endDrag() runs, nothing moves
    assertClean(await page.evaluate(STATE_JS), "endDrag");
    assert.deepEqual(page.errors, [], "0 uncaught exceptions in the page");
  });
});

// ================================================================== v1.2.10 Chat Turn Scrubber
describe("v1.2.10 Chat Turn Scrubber unit: turn pairing, compression, snippets", () => {
  test("groupTurns pairs each user prompt with its reply; unpaired / leading messages become standalone turns", () => {
    const t = groupTurns([
      { role: "queen", text: "Welcome" }, // no prompt before it -> standalone
      { role: "user", text: "first", at: 1000 }, { role: "queen", text: "reply one" }, { role: "worker", text: "worker log" },
      { role: "user", text: "second" }, // followed by another user message -> unpaired
      { role: "user", text: "third" }, { role: "assistant", text: "reply three" },
    ]);
    assert.deepEqual(t.map((x) => [x.idx, x.firstMi, x.mis, x.prompt, x.reply]), [
      [0, 0, [0], "", "Welcome"], [1, 1, [1, 2, 3], "first", "reply one"], [2, 4, [4], "second", ""], [3, 5, [5, 6], "third", "reply three"],
    ]);
    assert.equal(t[1].at, 1000);
    assert.deepEqual(groupTurns(null), []); assert.deepEqual(groupTurns([]), []);
    assert.equal(groupTurns([{ role: "user", text: "x", meta: { a: 1 } }], { textOf: (m) => `T:${m.text}` })[0].prompt, "T:x", "custom textOf");
  });

  test("layoutMarks: 1..600 turns at every scroll position -> always <= 28 marks, ordered, every turn covered once, latest turn is the bottom dot", () => {
    for (const n of [1, 2, 3, 10, 27, 28, 29, 30, 45, 100, 333, 500, 600]) {
      for (const a of new Set([0, 1, Math.floor(n / 3), Math.floor(n / 2), n - 15, n - 2, n - 1].filter((x) => x >= 0 && x < n))) {
        for (const max of [MAX_MARKS, 12, 4]) {
          const { marks, capTop } = layoutMarks(n, a, { max });
          assert.ok(marks.length <= max, `n=${n} a=${a} max=${max}: ${marks.length} marks`);
          assert.equal(marks[0].from, 0, "starts at turn 1"); assert.equal(marks.at(-1).to, n - 1, "ends at the latest turn");
          for (let i = 1; i < marks.length; i++) assert.equal(marks[i].from, marks[i - 1].to + 1, `contiguous n=${n} a=${a} i=${i}`);
          assert.deepEqual([marks.at(-1).kind, marks.at(-1).turn], ["dot", n - 1], "latest turn = bottom dot");
          const k = markIndexOf(marks, a); assert.ok(k >= 0, "active turn has a mark");
          if (n > max) assert.equal(marks[k].kind, "dot", "the active turn is always a full dot when compressed");
          if (n <= max) { assert.ok(marks.every((m) => m.kind === "dot" && m.from === m.to)); assert.equal(capTop, false); }
        }
      }
    }
    const big = layoutMarks(500, 499);
    assert.equal(big.marks.length, 28); assert.equal(big.capTop, true, "^ cap when earlier turns exist above the dot window");
    assert.ok(big.marks.filter((m) => m.kind === "tick").length >= 10, "older turns fold into ticks");
    assert.deepEqual(big.marks.slice(0, 3).map((m) => m.kind), ["tick", "tick", "tick"], "ticks toward the top");
    assert.equal(layoutMarks(500, 0).capTop, false, "no cap when the window already starts at turn 1");
    assert.deepEqual(layoutMarks(0, 0), { marks: [], capTop: false });
  });

  test("activeTurnAt binary-searches cached turn tops (no layout reads per scroll)", () => {
    const tops = [0, 100, 250, 600, 900];
    assert.deepEqual([-5, 0, 99, 100, 300, 899, 5000].map((y) => activeTurnAt(tops, y)), [0, 0, 0, 1, 2, 3, 4]);
    assert.equal(activeTurnAt([], 10), -1);
  });

  test("plainSnippet strips fences, inline code, headings, bullets, emphasis, links and tags; shortTime is a short local time", () => {
    assert.equal(plainSnippet("# Title\n\nSome **bold** and _it_ `code` [link](http://x) ![img](a.png)\n```js\nconst secret = 1;\n```\n- item one\n> quoted <b>tag</b>"), "Title Some bold and it code link img item one quoted tag");
    assert.equal(plainSnippet("```\nonly code\n```"), "");
    assert.equal(plainSnippet("x".repeat(50), 10), `${"x".repeat(9)}…`);
    assert.match(shortTime(Date.UTC(2026, 11, 1, 16, 22)), /^\d{1,2}[:.]\d{2}(\s?[AP]M)?$/i);
    assert.equal(shortTime(0), ""); assert.equal(shortTime("nope"), "");
  });

  test("auto-hide rule: >= 2 turns AND pane >= 900 px AND a >= 40 px left margin", () => {
    assert.equal(MIN_PANE_W, 900); assert.equal(MIN_GAP_PX, 40);
    assert.equal(scrubberFits({ paneW: 1100, gap: 140, turns: 40 }), true);
    assert.equal(scrubberFits({ paneW: 1100, gap: 140, turns: 1 }), false, "fewer than 2 turns");
    assert.equal(scrubberFits({ paneW: 899, gap: 140, turns: 40 }), false, "narrow pane");
    assert.equal(scrubberFits({ paneW: 1100, gap: 39, turns: 40 }), false, "no comfortable left margin (Side Preview open)");
  });

  test(".turn-scrubber / [data-no-drag] are in BODY_DRAG_EXCLUDE, HOLD_EXCLUDE and ALT_DRAG_EXCLUDE; canBodyDrag refuses them", () => {
    for (const list of [BODY_DRAG_EXCLUDE, HOLD_EXCLUDE, ALT_DRAG_EXCLUDE]) {
      const sels = list.split(",").map((s) => s.trim());
      assert.ok(sels.includes(".turn-scrubber"), `.turn-scrubber in ${list.slice(0, 30)}…`); assert.ok(sels.includes("[data-no-drag]"), `[data-no-drag] in ${list.slice(0, 30)}…`);
    }
    const chat = fakeEl(".dpanel#view-chat", fakeEl(".dock-body", fakeEl(".dock-pane")));
    const rail = fakeEl("nav.turn-scrubber[data-no-drag]", chat); const track = fakeEl("div.ts-track", rail);
    for (const el of [rail, track]) for (const o of [{}, { alt: true }, { inHead: true }]) assert.equal(canBodyDrag(el, o), false, JSON.stringify(o));
  });

  test("static: module + wiring, rAF scroll sync, ResizeObserver, pointerdown stopped, no horizontal scrolling anywhere", () => {
    const mod = read("web", "turn_scrubber.js"); const app = read("web", "app.js"); const css = read("web", "styles.css");
    assert.match(app, /^import \{ createTurnScrubber \} from "\.\/turn_scrubber\.js";/m);
    assert.match(app, /const turnScrubber = createTurnScrubber\(\{\s*host: \$\("#view-chat"\), scroller: chatScroll, list: \$\("#chatList"\),/);
    assert.match(app, /scrollChat\(force \|\| Boolean\(pend\)\); \}\n {2}turnScrubber\.update\(\);/, "refreshed after every chat render (v1.2.34: after the scroll restore / rest pin)");
    assert.ok(app.indexOf("const turnScrubber = createTurnScrubber(") < app.indexOf("function renderChat("), "declared before renderChat (TDZ-safe)");
    assert.match(mod, /requestAnimationFrame/); assert.match(mod, /ResizeObserver/);
    assert.match(mod, /rail\.addEventListener\("pointerdown", \(e\) => \{\s*stop\(e\);/); assert.match(mod, /rail\.addEventListener\("mousedown", stop\)/);
    assert.match(mod, /setAttribute\("data-no-drag", ""\)/);
    assert.doesNotMatch(css, /overflow-x:\s*(auto|scroll)/); assert.doesNotMatch(mod, /overflow-x:\s*(auto|scroll)/);
    const block = css.slice(css.indexOf("v1.2.10 Chat Turn Scrubber"));
    for (const k of [".turn-scrubber {", ".ts-card {", "-webkit-line-clamp: 3", '.ts-mark.ts-on::before', 'body[data-palette="light"] .turn-scrubber', 'body[data-style="command"] .ts-card', 'body[data-style="codex"] .ts-card', 'body[data-style="claude"] .ts-card', "@keyframes ts-pulse"]) assert.ok(block.includes(k), k);
    assert.match(block, /@keyframes ts-pulse[^}]*\}[^}]*\}/); assert.match(block, /animation: ts-pulse 500ms/);
  });
});

describe("v1.2.10 Chat Turn Scrubber real headless Chrome", { skip: BROWSER ? false : "no Chrome / Edge on this machine" }, () => {
  let demo = null; let page = null; let ids = null;
  const st = () => page.evaluate("window.__hmd.turnScrubber()");
  const rect = (sel) => page.evaluate(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e || e.hidden) return null; const r = e.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height }; })()`);
  const cardInfo = () => page.evaluate(`(() => { const c = document.querySelector(".turn-scrubber .ts-card"); if (!c || c.hidden) return null; const r = c.getBoundingClientRect(); const cs = getComputedStyle(c);
    return { title: c.querySelector(".ts-title").textContent, snip: c.querySelector(".ts-snip").textContent, count: c.querySelector(".ts-count").textContent, time: c.querySelector(".ts-time").textContent, l: r.left, t: r.top, b: r.bottom, bg: cs.backgroundColor, color: cs.color, titleH: c.querySelector(".ts-title").getBoundingClientRect().height, snipLines: Math.round(c.querySelector(".ts-snip").getBoundingClientRect().height / parseFloat(getComputedStyle(c.querySelector(".ts-snip")).lineHeight)) }; })()`);
  const settle = () => sleep(220);
  before(async () => {
    demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app", "billing-service"] }, serverOptions: { requireAuth: true } });
    ids = seedScrubberChats(demo.app.store, demo.projectId);
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { browserPath: BROWSER });
    await page.openThread(ids.many);
    await page.evaluate(WIDE_CHAT_JS); await sleep(500);
    await page.evaluate(RECORDER_JS);
    await page.waitFor("window.__hmd.turnScrubber().visible");
  });
  after(async () => { const removed = await page?.close(); assert.notEqual(removed, false, "temp Chrome profile removed"); try { await demo?.close(); } catch { /* closed */ } await rmDirRetry(demo?.dataDir); });

  test("the rail sits in the left margin of the chat column (never over chat text), bounded marks, active = latest at the bottom", async () => {
    const s = await st(); const rail = await rect(".turn-scrubber"); const list = await rect("#chatList"); const sc = await rect("#chatScroll");
    assert.equal(s.turns, 40); assert.ok(s.marks.length <= 28, `${s.marks.length} marks`); assert.equal(s.active, 39, "scrolled to the bottom -> latest turn active");
    assert.ok(rail.r <= list.l, `rail (right ${rail.r}) is left of the chat column (${list.l})`); assert.ok(rail.l >= sc.l, "inside the chat pane");
    assert.ok(rail.t >= sc.t && rail.b <= sc.b, "fits vertically inside the chat pane (never scrolls / overflows)");
    const ov = await page.evaluate(`(() => { const r = document.querySelector(".turn-scrubber").getBoundingClientRect(); return [...document.querySelectorAll("#chatList .msg-body, #chatList .msg-bubble")].some((m) => { const b = m.getBoundingClientRect(); return b.left < r.right && b.right > r.left && b.top < r.bottom && b.bottom > r.top; }); })()`);
    assert.equal(ov, false, "no message overlaps the rail");
    const marks = await page.evaluate(`[...document.querySelectorAll(".turn-scrubber .ts-mark")].map((b) => b.className)`);
    assert.match(marks.at(-1), /ts-dot/); assert.match(marks.at(-1), /ts-last/); assert.match(marks.at(-1), /ts-on/);
    assert.ok(marks.some((c) => /ts-tick/.test(c)), "compressed older turns render as ticks"); assert.ok(await rect(".turn-scrubber [data-ts-cap]"), "^ cap shown");
    const colors = await page.evaluate(`(() => { const on = getComputedStyle(document.querySelector(".ts-mark.ts-on"), "::before").backgroundColor; const plain = getComputedStyle(document.querySelector(".ts-mark:not(.ts-on):not(.ts-last)"), "::before").backgroundColor; return { on, plain }; })()`);
    assert.equal(colors.on, "rgb(255, 255, 255)", "active dot glows crisp white on dark"); assert.notEqual(colors.plain, colors.on);
    assert.equal(await page.evaluate(`getComputedStyle(document.getElementById("chatScroll")).overflowX`), "hidden");
  });

  test("hovering a dot shows the preview card: prompt title, stripped reply snippet, '<N> of <Total>', short time; clamped in the pane", async () => {
    const s = await st();
    const i = s.marks.findIndex((m) => m.kind === "dot" && m.turn === 34); assert.ok(i >= 0, "turn 35 is a dot");
    const c = await page.evaluate(markCenterJs(i)); await page.hoverAt(c.x + 40, c.y); await page.hoverAt(c.x, c.y); await settle();
    const card = await cardInfo(); assert.ok(card, "card visible");
    assert.equal(card.title, ids.prompt(34)); assert.equal(card.count, "35 of 40");
    assert.match(card.snip, /^Done\. Updated .* in src\/module_35\.ts and added \d focused tests; all pass\./); assert.doesNotMatch(card.snip, /\*\*|`|```|export const/, "markdown + fenced code stripped");
    assert.match(card.time, /^\d{1,2}[:.]\d{2}(\s?[AP]M)?$/i);
    assert.ok(card.snipLines <= 3, `snippet clamped to 3 lines (${card.snipLines})`); assert.ok(card.titleH < 22, "1-line title");
    const rail = await rect(".turn-scrubber"); const sc = await rect("#chatScroll");
    assert.ok(card.l > rail.r, "card floats just right of the rail"); assert.ok(card.t >= sc.t && card.b <= sc.b, "card clamped inside the chat pane");
    // top-most mark: the card is clamped (never clipped off the top)
    const top = await page.evaluate(markCenterJs(0)); await page.hoverAt(top.x, top.y); await settle();
    const c0 = await cardInfo(); assert.ok(c0 && c0.t >= sc.t && c0.b <= sc.b, "top mark card clamped"); assert.equal(c0.count, "1 of 40");
    await page.hoverAt(c.x + 600, c.y); await settle(); assert.equal(await cardInfo(), null, "card hides when the pointer leaves");
  });

  test("clicking a dot scrolls #chatList to that exact turn with a 500 ms pulse; scrolling updates the active dot", async () => {
    await page.evaluate(`document.getElementById("chatScroll").scrollTop = 0; true`); await settle();
    assert.equal((await st()).active, 0, "scroll to top -> turn 1 active");
    const s = await st(); const i = s.marks.findIndex((m) => m.kind === "dot" && m.turn >= 8); const turn = s.marks[i].turn;
    const c = await page.evaluate(markCenterJs(i)); await page.click(c.x, c.y);
    await sleep(60); assert.equal(await page.evaluate(`!!document.querySelector("#chatList .ts-pulse")`), true, "highlight pulse");
    await page.waitFor(`(() => { const el = document.querySelector('#chatList [data-mi="${turn * 2}"]'); const sc = document.getElementById("chatScroll"); return Math.abs(el.getBoundingClientRect().top - sc.getBoundingClientRect().top - 12) < 4; })()`, 4000);
    await sleep(600); assert.equal(await page.evaluate(`!!document.querySelector("#chatList .ts-pulse")`), false, "pulse removed after 500 ms");
    assert.equal((await st()).active, turn, `active dot follows the jump (turn ${turn + 1})`);
    // plain scrolling (rAF-throttled) moves the active dot
    await page.evaluate(`(() => { const sc = document.getElementById("chatScroll"); const el = document.querySelector('#chatList [data-mi="${20 * 2}"]'); sc.scrollTop += el.getBoundingClientRect().top - sc.getBoundingClientRect().top - 2; return true; })()`); await settle();
    assert.equal((await st()).active, 20, "scrolling updates the active turn");
    assert.equal(await page.evaluate(`document.querySelectorAll(".turn-scrubber .ts-on").length`), 1, "exactly one active mark");
  });

  test("500-turn thread: 28 marks max, fits the viewport, ^ cap jumps to the first turn", async () => {
    await page.openThread(ids.huge); await page.evaluate(WIDE_CHAT_JS); await page.waitFor("window.__hmd.turnScrubber().visible");
    await page.evaluate(RECORDER_JS);
    const s = await st(); const rail = await rect(".turn-scrubber"); const sc = await rect("#chatScroll");
    assert.equal(s.turns, 500); assert.ok(s.marks.length <= 28); assert.equal(s.capTop, true);
    assert.ok(rail.h < sc.h && rail.t >= sc.t && rail.b <= sc.b, `rail ${rail.h}px fits the ${sc.h}px pane`);
    assert.equal(await page.evaluate(`(() => { const r = document.querySelector(".turn-scrubber"); return r.scrollHeight <= r.clientHeight + 1 && r.scrollWidth <= r.clientWidth + 1; })()`), true, "never overflows");
    const c = await page.evaluate(markCenterJs("cap")); assert.ok(c, "^ cap"); await page.click(c.x, c.y);
    await page.waitFor(`document.getElementById("chatScroll").scrollTop < 2`, 8000); await settle();
    const s2 = await st(); assert.equal(s2.active, 0, "jumped to turn 1"); assert.equal(s2.capTop, false, "window now starts at turn 1 -> no cap");
    assert.ok(s2.marks.length <= 28);
  });

  test("dragging / holding / Alt+dragging on .turn-scrubber NEVER opens the move-panel UI", async () => {
    await page.evaluate("window.__divRecReset(); true");
    const r = await rect(".turn-scrubber"); const x = Math.round(r.l + r.w / 2); const y = Math.round(r.t + r.h / 2);
    await page.mouse("mouseMoved", x, y, { buttons: 0 }); await page.mouse("mousePressed", x, y);
    for (let k = 1; k <= 10; k++) { await page.mouse("mouseMoved", x + k * 18, y + k * 9); await sleep(16); }
    const during = await page.evaluate(STATE_JS); assert.deepEqual(during.moveUi, NO_MOVE_UI, "plain drag");
    await page.mouse("mouseReleased", x + 180, y + 90, { buttons: 0 }); await sleep(80);
    await page.mouse("mousePressed", x, y); await sleep(1100); await page.mouse("mouseReleased", x, y, { buttons: 0 }); await sleep(80);
    assert.deepEqual((await page.evaluate(STATE_JS)).moveUi, NO_MOVE_UI, "press-and-hold");
    await page.mouse("mousePressed", x, y, { modifiers: 1 }); for (let k = 1; k <= 8; k++) { await page.mouse("mouseMoved", x + k * 20, y + k * 12, { modifiers: 1 }); await sleep(16); }
    await page.mouse("mouseReleased", x + 160, y + 96, { buttons: 0, modifiers: 1 }); await sleep(80);
    assert.deepEqual((await page.evaluate(STATE_JS)).moveUi, NO_MOVE_UI, "Alt+drag");
    // vertical scrub: card follows the pointer, release jumps there
    await page.mouse("mouseMoved", x, r.t + 4, { buttons: 0 }); await page.mouse("mousePressed", x, r.t + 4);
    for (let k = 1; k <= 6; k++) { await page.mouse("mouseMoved", x, Math.round(r.t + 4 + (k * (r.h - 8)) / 6)); await sleep(20); }
    assert.ok(await cardInfo(), "card shows while scrubbing"); await page.mouse("mouseReleased", x, Math.round(r.b - 4), { buttons: 0 }); await sleep(80);
    assert.deepEqual((await page.evaluate(STATE_JS)).moveUi, NO_MOVE_UI, "scrub");
    assert.equal((await page.evaluate("window.__hmd.dock.visiblePanels()")).includes("chat"), true, "Chat pane still in place");
  });

  test("all 4 styles x Dark / Light palettes render the card cleanly (light = dark active dot on a white card)", async () => {
    const orig = await page.evaluate(`({ style: document.body.dataset.style || "", palette: document.body.dataset.palette || "" })`);
    for (const style of ["minimal", "command", "codex", "claude"]) for (const palette of ["", "obsidian", "light"]) {
      await page.evaluate(`(() => { document.body.dataset.style = ${JSON.stringify(style)}; if (${JSON.stringify(palette)}) document.body.dataset.palette = ${JSON.stringify(palette)}; else delete document.body.dataset.palette; window.dispatchEvent(new Event("resize")); return true; })()`);
      await page.waitFor("window.__hmd.turnScrubber().visible", 4000);
      await settle();
      const c = await page.evaluate(markCenterJs(2)); await page.hoverAt(c.x + 30, c.y); await page.hoverAt(c.x, c.y); await settle();
      const card = await cardInfo(); assert.ok(card, `${style}/${palette || "dark"} card`);
      assert.match(card.count, /^\d+ of 500$/);
      const lum = (rgb) => { const [r, g, b] = rgb.match(/\d+/g).map(Number); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
      if (palette === "light") { assert.ok(lum(card.bg) > 200, `${style} light card is light (${card.bg})`); assert.ok(lum(card.color) < 90, "dark text"); }
      else { assert.ok(lum(card.bg) < 90, `${style}/${palette || "dark"} card is dark (${card.bg})`); assert.ok(lum(card.color) > 180, "light text"); }
      const on = await page.evaluate(`getComputedStyle(document.querySelector(".ts-mark.ts-on"), "::before").backgroundColor`);
      if (palette === "light") assert.ok(lum(on) < 90, `light: high-contrast dark active dot (${on})`); else assert.equal(on, "rgb(255, 255, 255)");
    }
    await page.evaluate(`(() => { document.body.dataset.style = ${JSON.stringify(orig.style)}; if (${JSON.stringify(orig.palette)}) document.body.dataset.palette = ${JSON.stringify(orig.palette)}; else delete document.body.dataset.palette; return true; })()`);
    await page.hoverAt(1300, 400);
  });

  test("auto-hides when the pane is narrow, when Side Preview squeezes the chat column, and for chats with fewer than 2 turns", async () => {
    const vis = async () => (await st()).visible && !(await page.evaluate(`document.querySelector(".turn-scrubber").hidden`));
    assert.equal(await vis(), true);
    await page.evaluate(`(() => { const sp = document.getElementById("sidePreview"); sp.hidden = false; document.getElementById("view-chat").classList.add("sp-open"); return true; })()`); await settle(); await settle();
    assert.equal(await vis(), false, "Side Preview open -> no comfortable left margin -> hidden");
    await page.evaluate(`(() => { document.getElementById("sidePreview").hidden = true; document.getElementById("view-chat").classList.remove("sp-open"); return true; })()`); await settle(); await settle();
    assert.equal(await vis(), true, "comes back when the preview closes");
    await page.viewport(1000, 900); await settle(); await settle();
    assert.equal(await vis(), false, "narrow window / pane -> hidden");
    await page.viewport(1440, 900); await settle(); await settle();
    assert.equal(await vis(), true, "wide again -> shown");
    await page.openThread(ids.single); await page.evaluate(WIDE_CHAT_JS); await sleep(400);
    assert.equal((await st()).turns, 1); assert.equal(await vis(), false, "1 turn -> hidden");
    assert.deepEqual(page.errors, [], "0 uncaught exceptions in the page");
  });
});

describe("v1.2.10 version, changelog, wiring, privacy", () => {
  test("version synced everywhere; CHANGELOG v1.2.10 entry; zero npm dependencies; suite wired into npm test", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
    assert.match(JSON.parse(read("src-tauri", "tauri.conf.json")).version, /^\d+\.\d+\.\d+$/);
    assert.match(read("src-tauri", "Cargo.toml"), /^version = "\d+\.\d+\.\d+"$/m);
    assert.match(read("src-tauri", "Cargo.lock"), /name = "hivemind-desktop"\r?\nversion = "\d+\.\d+\.\d+"/);
    assert.match(read("README.md"), /CHANGELOG\.md/);
    const log = read("CHANGELOG.md");
    assert.ok(log.indexOf("## v1.2.10") > 0 && log.indexOf("## v1.2.10") < log.indexOf("## v1.2.9"), "v1.2.10 is the newest entry");
    const v = log.slice(log.indexOf("## v1.2.10"), log.indexOf("## v1.2.9"));
    for (const k of ["Side Preview", "Dock Right of Chat", "resize cursor", "Esc", "Chat Turn Scrubber"]) assert.ok(v.includes(k), k);
    assert.deepEqual(Object.keys(pkg.dependencies || {}), []); assert.deepEqual(Object.keys(pkg.devDependencies || {}), []);
    assert.match(pkg.scripts.test, /tests\/v1210_divider_cursor\.test\.mjs/);
  });
  test("privacy: zero personal names, paths, handles or secrets in the v1.2.10 files", () => {
    const terms = new Set();
    const add = (val) => { const t = String(val || "").trim().toLowerCase(); if (t.length >= 3 && !/\s/.test(t) && !["user", "admin", "runner", "root", "owner", "test", "build"].includes(t)) terms.add(t); };
    try { add(os.userInfo().username); } catch { /* none */ }
    add(path.basename(os.homedir()));
    for (const f of ["web/hold_move.js", "web/side_preview.js", "web/flex_dock.js", "web/app.js", "tests/v1210_divider_cursor.test.mjs", "CHANGELOG.md", "README.md", "web/turn_scrubber.js", "web/styles.css", "scripts/v1210_scrubber_proof.mjs"]) {
      const src = read(...f.split("/")).toLowerCase();
      for (const t of terms) assert.ok(!new RegExp(`\\b${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(src), `${f} contains a personal term`);
      assert.doesNotMatch(src, /[a-z]:\\users\\|\/home\/[a-z]|sk-ant-[a-z0-9]|ghp_[a-z0-9]{20}/, f);
    }
  });
});
