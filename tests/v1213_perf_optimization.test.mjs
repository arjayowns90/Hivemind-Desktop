// v1.2.13 performance regression suite: snappy divider drags on heavy workspaces.
//  - rAF coalescing on all three dividers (.dock-splitter, .sp-grip, .composer-resize): 120 rapid pointermoves never
//    write layout synchronously, at most one write lands per animation frame, the pending write is flushed on release
//    (exact final size), and no resize cursor / body class is ever left behind.
//  - background work (SSE state / providers / metrics / live worker text, Turn Scrubber re-measure) waits while a
//    divider is dragged and runs once when it ends; unchanged panels keep their DOM (signature guard).
//  - chat messages use content-visibility: auto without breaking chat rendering, stick-to-bottom or the Turn Scrubber
//    click-to-jump (it lands exactly on the turn).
//  - zero overflow-x: auto | scroll in web/styles.css; no CSS transition on resized panes.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { frameCoalescer, isResizing, onResizeEnd, clearResizeCursor, beginResize, RESIZE_BODY_CLASSES } from "../web/hold_move.js";
import { pinToBottom } from "../web/render_utils.js";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { seedScrubberChats, openCdpPage, WIDE_CHAT_JS, markCenterJs } from "../scripts/v1210_scrubber_proof.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const classList = () => { const s = new Set(); return { add: (...c) => c.forEach((x) => s.add(x)), remove: (...c) => c.forEach((x) => s.delete(x)), contains: (c) => s.has(c), toggle: (c, on) => (on ? s.add(c) : s.delete(c)) }; };
const fakeRaf = () => { let q = new Map(); let id = 0; return { raf: (fn) => { q.set(++id, fn); return id; }, caf: (i) => q.delete(i), frame() { const fns = [...q.values()]; q = new Map(); fns.forEach((f) => f(performance.now())); }, get size() { return q.size; } }; };

describe("v1.2.13 unit: frameCoalescer — max one write per frame, flush on release", () => {
  test("120 rapid moves -> zero synchronous writes, exactly one write per frame with the LATEST pointer", () => {
    const f = fakeRaf(); let x = 0; const writes = [];
    const c = frameCoalescer(() => writes.push(x), f);
    for (let i = 1; i <= 120; i++) { x = i; c.schedule(); }
    assert.deepEqual(writes, [], "nothing written synchronously while the mouse fires");
    assert.equal(f.size, 1, "one frame request, however many moves");
    f.frame(); assert.deepEqual(writes, [120], "one write with the latest position");
    f.frame(); assert.deepEqual(writes, [120], "no stray write without a new move");
    for (let i = 121; i <= 240; i++) { x = i; c.schedule(); }
    c.flush(); assert.deepEqual(writes, [120, 240], "flush applies the pending position at once (pointerup)");
    f.frame(); assert.deepEqual(writes, [120, 240], "the cancelled frame never writes again");
    x = 999; c.schedule(); c.cancel(); f.frame(); c.flush(); assert.deepEqual(writes, [120, 240], "cancel drops a pending write");
    assert.equal(c.pending, false);
  });
  test("works without requestAnimationFrame (timer fallback) and flush with nothing pending is a no-op", async () => {
    let n = 0; const c = frameCoalescer(() => n++, { raf: null, caf: null });
    c.flush(); assert.equal(n, 0);
    c.schedule(); c.schedule(); await sleep(40); assert.equal(n, 1);
  });
});

describe("v1.2.13 unit: isResizing / onResizeEnd — deferred work runs once, after the drag's own end handler", () => {
  const env = () => ({ body: { classList: classList(), style: { cursor: "", userSelect: "" } } });
  test("listeners fire once per drag end, in a microtask, never for a plain panel-drag cleanup", async () => {
    const doc = env(); let n = 0; const off = onResizeEnd(() => n++);
    try {
      assert.equal(isResizing(doc), false);
      clearResizeCursor(doc); await null; assert.equal(n, 0, "no resize was active -> no callback");
      doc.body.classList.add("dock-resize-x"); assert.equal(isResizing(doc), true);
      clearResizeCursor(doc); assert.equal(n, 0, "not synchronous (the drag's commit / storage runs first)");
      await null; assert.equal(n, 1, "runs right after");
      for (const c of RESIZE_BODY_CLASSES) { doc.body.classList.add(c); assert.equal(isResizing(doc), true, c); doc.body.classList.remove(c); }
      doc.body.classList.add("dock-resize-y"); clearResizeCursor(doc); doc.body.classList.add("dock-resize-x"); await null;
      assert.equal(n, 1, "a new drag that started before the microtask keeps the work deferred");
      clearResizeCursor(doc); await null; assert.equal(n, 2);
    } finally { off(); }
    doc.body.classList.add("dock-resize-x"); clearResizeCursor(doc); await null; assert.equal(n, 2, "unsubscribed");
    assert.equal(isResizing(null), false); assert.equal(isResizing({}), false);
  });
  test("beginResize still forwards every move synchronously (v1.2.10 contract) — callers coalesce", () => {
    const win = new EventTarget(); const body = { classList: classList(), style: { cursor: "", userSelect: "" } };
    const doc = { body, defaultView: win }; const handle = new EventTarget(); handle.ownerDocument = doc; handle.classList = classList(); handle.setPointerCapture = () => {};
    const seen = []; const end = beginResize({ pointerId: 1, preventDefault() {}, stopPropagation() {} }, handle, { axis: "x", onMove: (e) => seen.push(e.clientX) });
    for (let i = 0; i < 120; i++) { const e = new Event("pointermove"); e.clientX = i; win.dispatchEvent(e); }
    assert.equal(seen.length, 120); end();
  });
});

describe("v1.2.13 unit: pinToBottom — stick-to-bottom settles while content-visibility heights grow", () => {
  const scroller = (h0) => Object.assign(new EventTarget(), { scrollHeight: h0, clientHeight: 500, scrollTop: 0, isConnected: true });
  test("re-pins while the height grows, stops once stable", () => {
    const f = fakeRaf(); const el = scroller(3000); let top = 0;
    // like a real scroller: scrollTop stops at scrollHeight - clientHeight
    Object.defineProperty(el, "scrollTop", { get: () => top, set(v) { top = Math.max(0, Math.min(v, el.scrollHeight - el.clientHeight)); } });
    pinToBottom(el, { raf: f.raf });
    assert.equal(el.scrollTop, 2500);
    el.scrollHeight = 3400; f.frame(); assert.equal(el.scrollTop, 2900, "followed the growth");
    el.scrollHeight = 3520; f.frame(); assert.equal(el.scrollTop, 3020);
    f.frame(); f.frame(); assert.equal(f.size, 0, "stable for two frames (v1.2.34) -> done");
  });
  test("a wheel / press by the user cancels it; the frame cap bounds it", () => {
    const f = fakeRaf(); const el = scroller(1000);
    pinToBottom(el, { raf: f.raf }); el.dispatchEvent(new Event("wheel")); el.scrollTop = 200; el.scrollHeight = 1500; f.frame();
    assert.equal(el.scrollTop, 200, "user scroll wins");
    const g = fakeRaf(); const e2 = scroller(1000); pinToBottom(e2, { raf: g.raf, frames: 3 });
    for (let i = 0; i < 10; i++) { e2.scrollHeight += 100; g.frame(); }
    assert.equal(e2.scrollTop, 1200, "at most 3 pins"); assert.equal(pinToBottom(null)(), undefined);
  });
});

describe("v1.2.13 static wiring", () => {
  const sp = read("web", "side_preview.js"); const app = read("web", "app.js"); const dock = read("web", "flex_dock.js"); const ts = read("web", "turn_scrubber.js");
  test(".sp-grip: rects read once on press, one --sp-w write per frame, flushed on every end path", () => {
    assert.match(sp, /const x0 = e\.clientX; const w0 = root\.getBoundingClientRect\(\)\.width; const max = maxWidth\(\);/);
    assert.match(sp, /const frame = frameCoalescer\(\(\) => \{ w = setWidth\(w0 \+ \(x0 - x\), max\); \}\);/);
    assert.match(sp, /onMove: \(ev\) => \{ x = ev\.clientX; frame\.schedule\(\); \}/);
    assert.match(sp, /onEnd: \(\) => \{\s*frame\.flush\(\);/);
  });
  test(".composer-resize: content height measured once on press, one height write per frame, flushed on end", () => {
    assert.match(app, /const prevH = composer\.style\.height; composer\.style\.height = "auto"; const content = (?:composer\.value \? )?composer\.scrollHeight(?: : COMPOSER_MIN_PX)?; composer\.style\.height = prevH;/); // v1.2.31: an empty box measures as the 1-line minimum
    assert.match(app, /onMove: \(ev\) => \{ y = ev\.clientY; frame\.schedule\(\); \}/);
    assert.match(app, /onEnd: \(\) => \{ frame\.flush\(\);/);
    const fn = app.slice(app.indexOf("const frame = frameCoalescer(() => { const h"), app.indexOf("onMove: (ev) => { y = ev.clientY"));
    assert.doesNotMatch(fn, /getBoundingClientRect|scrollHeight|autosizeComposer\(\)/, "no layout read inside the per-frame write");
  });
  test(".dock-splitter: moves only store the pointer; plan + paint once per frame; the last position is planned on release", () => {
    const fn = dock.slice(dock.indexOf("function startResize(e, sp)"), dock.indexOf("function commitPlan("));
    const move = fn.slice(fn.indexOf("const move = (ev) => {"), fn.indexOf("let finished = false;"));
    assert.match(move, /pend = \{ raw, alt: ev\.altKey \};/);
    assert.doesNotMatch(move.slice(0, move.indexOf("requestAnimationFrame")), /planDividerDrag|getBoundingClientRect|style\./, "no planning / layout in the raw move");
    assert.match(move, /if \(!raf\) raf = requestAnimationFrame\(\(\) => \{ raf = 0; plan\(\); if \(last\) paint\(last\); else restore\(\); \}\);/);
    assert.match(fn, /raf = 0; if \(!cancel\) plan\(\);/);
    assert.doesNotMatch(fn, /render\(\)/, "a splitter drag never rebuilds the dock tree");
  });
  test("background work waits for the drag: whenIdle on SSE state / providers / metrics / live text; guards on 4 panels (v1.2.18: Projects merged into Threads)", () => {
    assert.match(app, /stateTimer = setTimeout\(\(\) => whenIdle\("state", refreshState\), 120\)/);
    assert.match(app, /provTimer = setTimeout\(\(\) => whenIdle\("providers", \(\) => refreshProviders\(\)\), 300\)/);
    assert.match(app, /metricsWidget\.push\(d\.sample, \{ draw: false \}\); whenIdle\("metrics", \(\) => \{ metricsWidget\.redraw\(\); renderKpis\(\); \}\);/);
    assert.match(app, /whenIdle\("live", \(\) => renderChat\(\)\)/);
    assert.match(app, /if \(S\.layout && isResizing\(\)\) \{ idleWork\.set\("state", refreshState\); return; \}/);
    assert.match(app, /onResizeEnd\(\(\) => \{ const fns = \[\.\.\.idleWork\.values\(\)\]; idleWork\.clear\(\);/);
    for (const id of ["threadList", "models", "bees", "kpis"]) assert.match(app, new RegExp(`setHtml\\(\\$\\("#${id}"\\), `), id);
    assert.doesNotMatch(app, /\$\("#(projList|threadList|models|bees|kpis)"\)\.innerHTML =/);
  });
  test("Turn Scrubber: per-turn re-measure deferred mid-drag, no innerHTML serialization per frame, jump settles", () => {
    assert.match(ts, /const onResize = \(\) => \{ if \(isBusy\(\)\) \{ staleTops = true; schedule\(\); \} else scheduleMeasure\(\); \};/);
    assert.doesNotMatch(ts, /track\.innerHTML !== /);
    assert.match(ts, /if \(smooth\) \{ const want = wantTop\(\); if \(want != null && Math\.abs\(want - aim\) > 2\) \{ aim = want; scroller\.scrollTo\(\{ top: want, behavior: "smooth" \}\); \} \}/, "re-aims the running smooth scroll");
    assert.match(app, /isBusy: \(\) => isResizing\(\), onIdle: \(fn\) => onResizeEnd\(fn\),/);
  });
});

describe("v1.2.13 static CSS", () => {
  const css = read("web", "styles.css");
  test("content-visibility: auto + remembered intrinsic size on chat messages (.msg) and transcript rows (.sp-msg)", () => {
    assert.match(css, /^\.msg, \.sp-msg \{ content-visibility: auto; contain-intrinsic-size: auto 120px; overflow-clip-margin: 8px; \}$/m);
  });
  test("iframes / visualizations / canvases never hit-test while ANY divider is dragged", () => {
    for (const s of ["body.dock-resize-x iframe", "body.dock-resize-y iframe", "body.dock-resize-x .viz-frame", "body.dock-resize-y .viz-frame", "body.dockResizing iframe".replace("dockResizing", "dock-resizing")]) assert.ok(css.includes(s), s);
    assert.match(css, /body\.dock-resize-y canvas \{ pointer-events: none; \}/);
  });
  test("background + seasonal canvas are isolated layers", () => {
    assert.match(css, /^\.app-bg \{ contain: strict; \}$/m); assert.match(css, /^\.seasons \{ contain: strict; will-change: transform; \}$/m);
  });
  test("ZERO overflow-x: auto | scroll anywhere in web/styles.css", () => {
    assert.deepEqual(css.match(/overflow-x\s*:\s*(auto|scroll)/g) || [], []);
    assert.deepEqual(css.match(/overflow\s*:\s*[a-z]+\s+(auto|scroll)\s*[;}]/g) || [], [], "no two-value overflow with a scrolling x axis");
  });
  test("no CSS transition on resized panes (width / height / flex / all) and no `transition: all` anywhere", () => {
    assert.doesNotMatch(css, /transition\s*:\s*all\b/);
    const rules = css.replace(/\/\*[\s\S]*?\*\//g, "").match(/[^{}]+\{[^{}]*\}/g) || [];
    for (const r of rules) {
      const [sel, body] = r.split("{");
      if (!/\.(dock-(cell|pane|split|body|splitter)|side-preview|composer|chat-scroll|view)\b/.test(sel) || /::?(before|after)|\.(dock-edge-tab|dock-tab|dock-act|grip)\b/.test(sel)) continue;
      const tr = (body.match(/transition\s*:\s*([^;}]*)/) || [])[1] || "";
      assert.doesNotMatch(tr, /\b(width|height|flex|flex-basis|flex-grow|left|right|all)\b/, `${sel.trim()} { transition: ${tr} }`);
    }
  });
});

// ------------------------------------------------------------------ real headless Chrome
const BROWSER = findBrowser();
const STATE_JS = `(() => ({ x: document.body.classList.contains("dock-resize-x"), y: document.body.classList.contains("dock-resize-y"), r: document.body.classList.contains("dock-resizing"), cursor: document.body.style.cursor, sel: document.body.style.userSelect, drag: !!document.querySelector(".sp-grip.drag, .composer-resize.drag, .dock-splitter.drag") }))()`;
const CLEAN = { x: false, y: false, r: false, cursor: "", sel: "", drag: false };
// page-side burst driver: synthetic pointer events straight at the divider (pointerId 77 = never a real pointer)
const BURST_JS = `window.__burst = async ({ sel, axis, dist, n = 120, dur = 0, alt = false, watch }) => {
  const el = document.querySelector(sel); const r = el.getBoundingClientRect(); const x0 = r.left + r.width / 2; const y0 = r.top + r.height / 2;
  const ev = (type, x, y, buttons) => new PointerEvent(type, { bubbles: true, cancelable: true, composed: true, pointerId: 77, pointerType: "mouse", isPrimary: true, button: 0, buttons, clientX: x, clientY: y, altKey: alt, view: window });
  const targets = [...document.querySelectorAll(watch)];
  const mo = new MutationObserver(() => {}); for (const t of targets) mo.observe(t, { attributes: true, attributeFilter: ["style"] });
  const at = (k) => [x0 + (axis === "x" ? (dist * k) / n : 0), y0 + (axis === "y" ? (dist * k) / n : 0)];
  let frames = 0; let writeFrames = 0; let running = true;
  const tick = () => { if (!running) return; frames++; requestAnimationFrame(() => { if (mo.takeRecords().length) writeFrames++; tick(); }); };
  el.dispatchEvent(ev("pointerdown", x0, y0, 1)); mo.takeRecords(); // the press may read its start sizes once
  const out = { syncWrites: 0 };
  if (!dur) { for (let k = 1; k <= n; k++) el.dispatchEvent(ev("pointermove", ...at(k), 1)); out.syncWrites = mo.takeRecords().length; }
  else {
    tick(); const t0 = performance.now();
    await new Promise((res) => { let k = 0; const step = () => { const now = performance.now(); while (k < n && now - t0 >= (k * dur) / n) { k++; el.dispatchEvent(ev("pointermove", ...at(k), 1)); } if (k < n) setTimeout(step, 0); else res(); }; setTimeout(step, 0); });
  }
  out.resizingDuring = document.body.classList.contains(axis === "x" ? "dock-resize-x" : "dock-resize-y");
  el.dispatchEvent(ev("pointerup", ...at(n), 0));
  running = false; out.frames = frames; out.writeFrames = writeFrames; mo.disconnect();
  return out;
}; true`;

describe("v1.2.13 real headless Chrome: rAF-coalesced dividers, deferred background work, content-visibility chat", { skip: BROWSER ? false : "no Chrome / Edge on this machine" }, () => {
  let demo = null; let page = null; let ids = null;
  before(async () => {
    demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app", "billing-service"] }, serverOptions: { requireAuth: true } });
    ids = seedScrubberChats(demo.app.store, demo.projectId);
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1600, height: 1000 });
    await page.openThread(ids.huge);
    await page.evaluate(WIDE_CHAT_JS); await sleep(600);
    await page.evaluate(BURST_JS);
  });
  after(async () => { const removed = await page?.close(); assert.notEqual(removed, false, "temp Chrome profile removed"); try { await demo?.close(); } catch { /* closed */ } await rmDirRetry(demo?.dataDir); });

  const settleScroll = async () => { let last = -1; let same = 0; for (let i = 0; i < 60 && same < 4; i++) { await sleep(80); const t = await page.evaluate(`document.getElementById("chatScroll").scrollTop`); same = t === last ? same + 1 : 0; last = t; } await sleep(150); };
  const turnOffset = (turn) => page.evaluate(`(() => { const sc = document.getElementById("chatScroll"); const el = document.querySelector('#chatList [data-mi="${turn * 2}"]'); return { off: Math.round(el.getBoundingClientRect().top - sc.getBoundingClientRect().top), top: Math.round(sc.scrollTop), max: Math.round(sc.scrollHeight - sc.clientHeight) }; })()`);

  test("1000-message chat renders with content-visibility: auto, opens pinned to the very bottom, latest turn active", async () => {
    const r = await page.evaluate(`(() => { const sc = document.getElementById("chatScroll"); const m = document.querySelector("#chatList .msg"); return { n: document.querySelectorAll("#chatList [data-mi]").length, cv: getComputedStyle(m).contentVisibility, cis: getComputedStyle(m).containIntrinsicHeight, gap: sc.scrollHeight - (parseFloat(getComputedStyle(document.getElementById("chatList")).paddingBottom) - (sc.clientHeight >= 560 ? Math.round(sc.clientHeight * 0.4) : 16)) - sc.scrollTop - sc.clientHeight, last: !!document.querySelector('#chatList [data-mi="999"]').getBoundingClientRect().height }; })()`);
    assert.equal(r.n, 1000); assert.equal(r.cv, "auto"); assert.match(r.cis, /auto 120px/);
    assert.ok(Math.abs(r.gap) <= 2, `opened at the v1.2.34 rest position: the content end 40 % of the view above the composer (gap ${r.gap}px)`); assert.ok(r.last, "last message laid out");
    const s = await page.evaluate("window.__hmd.turnScrubber()");
    assert.equal(s.visible, true); assert.equal(s.turns, 500); assert.equal(s.active, 499, "latest turn active at the bottom");
  });

  test("Turn Scrubber jumps land exactly on far-away turns (estimated heights corrected), active dot follows", async () => {
    for (const turn of [120, 30, 455, 260, 0, 499]) {
      await page.evaluate(`window.__hmd.jumpToTurn(${turn}); true`); await settleScroll();
      const o = await turnOffset(turn);
      const want = turn === 0 ? null : 12;
      if (turn === 0) assert.equal(o.top, 0, "turn 1 = the very top");
      else if (o.top < o.max - 1) assert.ok(Math.abs(o.off - want) <= 3, `turn ${turn + 1} lands ${o.off}px below the top (want ${want})`);
      else assert.ok(o.off >= 0, `turn ${turn + 1} visible at the end of the chat`);
      assert.equal((await page.evaluate("window.__hmd.turnScrubber()")).active, turn, `active = turn ${turn + 1}`);
    }
  });

  test("a real mouse click on a scrubber dot scrolls to that exact turn", async () => {
    await page.evaluate(`window.__hmd.jumpToTurn(300, { smooth: false }); true`); await settleScroll();
    const s = await page.evaluate("window.__hmd.turnScrubber()");
    const i = s.marks.findIndex((m) => m.kind === "dot" && m.turn !== s.active && m.turn < 499); assert.ok(i >= 0);
    const c = await page.evaluate(markCenterJs(i)); await page.click(c.x, c.y); await settleScroll();
    const o = await turnOffset(s.marks[i].turn);
    assert.ok(Math.abs(o.off - 12) <= 3, `clicked turn ${s.marks[i].turn + 1} lands ${o.off}px below the top`);
  });

  test(".sp-grip: 120 moves in one burst -> 0 synchronous writes; release flushes the EXACT final width; cursor clean", async () => {
    await page.evaluate(`(() => { const sp = document.getElementById("sidePreview"); sp.hidden = false; document.getElementById("view-chat").classList.add("sp-open"); return true; })()`);
    await page.waitFor(`document.getElementById("sidePreview").getBoundingClientRect().width > 200`);
    const w0 = await page.evaluate(`document.getElementById("sidePreview").getBoundingClientRect().width`);
    const r = await page.evaluate(`window.__burst({ sel: "#spGrip", axis: "x", dist: -100, watch: "#view-chat" })`);
    assert.equal(r.syncWrites, 0, "no --sp-w write while the mouse fires"); assert.equal(r.resizingDuring, true);
    await sleep(50);
    const w1 = await page.evaluate(`Math.round(document.getElementById("sidePreview").getBoundingClientRect().width)`);
    assert.equal(w1, Math.round(w0 + 100), `exact final width (${w0} + 100)`);
    assert.equal(await page.evaluate(`localStorage.getItem("hmd_sp_w")`), String(w1));
    assert.deepEqual(await page.evaluate(STATE_JS), CLEAN);
    // spread over ~400 ms (a 300 Hz burst): at most one write per animation frame, final width exact
    const t = await page.evaluate(`window.__burst({ sel: "#spGrip", axis: "x", dist: 80, dur: 400, watch: "#view-chat" })`);
    assert.ok(t.writeFrames <= t.frames + 1, `${t.writeFrames} write frames for ${t.frames} frames / 120 moves`);
    assert.ok(t.writeFrames < 60, "far fewer writes than moves");
    await sleep(50);
    assert.equal(await page.evaluate(`Math.round(document.getElementById("sidePreview").getBoundingClientRect().width)`), w1 - 80, "exact final width after the slow burst");
    assert.deepEqual(await page.evaluate(STATE_JS), CLEAN);
    await page.evaluate(`(() => { document.getElementById("sidePreview").hidden = true; document.getElementById("view-chat").classList.remove("sp-open"); return true; })()`);
  });

  test(".composer-resize: 120 moves -> 0 synchronous writes; release flushes the EXACT final height; cursor clean", async () => {
    await page.evaluate(`localStorage.removeItem("hmd_composer_h"); document.getElementById("composerResize").dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); true`); await sleep(100);
    const h0 = await page.evaluate(`document.getElementById("composer").getBoundingClientRect().height`);
    const r = await page.evaluate(`window.__burst({ sel: "#composerResize", axis: "y", dist: -90, watch: "#composer" })`);
    assert.equal(r.syncWrites, 0, "no height write while the mouse fires"); assert.equal(r.resizingDuring, true);
    await sleep(50);
    const h1 = await page.evaluate(`Math.round(document.getElementById("composer").getBoundingClientRect().height)`);
    assert.equal(h1, Math.round(h0 + 90), `exact final height (${h0} + 90)`);
    assert.equal(await page.evaluate(`localStorage.getItem("hmd_composer_h")`), String(h1));
    assert.deepEqual(await page.evaluate(STATE_JS), CLEAN);
    const t = await page.evaluate(`window.__burst({ sel: "#composerResize", axis: "y", dist: 40, dur: 400, watch: "#composer" })`);
    assert.ok(t.writeFrames <= t.frames + 1 && t.writeFrames < 60, `${t.writeFrames} write frames / ${t.frames} frames`);
    await sleep(50);
    assert.equal(await page.evaluate(`Math.round(document.getElementById("composer").getBoundingClientRect().height)`), h1 - 40);
    assert.deepEqual(await page.evaluate(STATE_JS), CLEAN);
    await page.evaluate(`document.getElementById("composerResize").dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); true`);
  });

  test(".dock-splitter: 120 moves -> 0 synchronous writes, never re-renders the dock, release commits the EXACT line position", async () => {
    const SP = `.dock-split.row > .dock-splitter:not([data-fixed])`;
    const line = () => page.evaluate(`(() => { const s = document.querySelector(${JSON.stringify(SP)}); const r = s.getBoundingClientRect(); return Math.round(r.left + r.width / 2); })()`);
    await page.evaluate(`window.__paneEls = [...document.querySelectorAll("#dock .dock-pane")]; true`);
    const l0 = await line();
    const r = await page.evaluate(`window.__burst({ sel: ${JSON.stringify(SP)}, axis: "x", dist: 37, alt: true, watch: "#dock .dock-cell" })`); // Alt = no snap / catch
    assert.equal(r.syncWrites, 0, "no flex write while the mouse fires"); assert.equal(r.resizingDuring, true);
    await sleep(80);
    assert.ok(Math.abs((await line()) - (l0 + 37)) <= 1, "the line lands within 1px of where the pointer was released (sub-pixel flex rounding)");
    assert.equal(await page.evaluate(`window.__paneEls.every((p) => p.isConnected)`), true, "same pane elements (no dock rebuild)");
    assert.deepEqual(await page.evaluate(STATE_JS), CLEAN);
    const t = await page.evaluate(`window.__burst({ sel: ${JSON.stringify(SP)}, axis: "x", dist: -37, alt: true, dur: 400, watch: "#dock .dock-cell" })`);
    assert.ok(t.writeFrames <= t.frames + 1 && t.writeFrames < 60, `${t.writeFrames} write frames / ${t.frames} frames`);
    await sleep(80);
    assert.ok(Math.abs((await line()) - l0) <= 1, "back within 1px of start (sub-pixel flex rounding)");
    assert.deepEqual(await page.evaluate(STATE_JS), CLEAN);
  });

  test("SSE state pushes mid-drag wait until release, then render once (sidebar keeps its DOM when nothing changed)", async () => {
    const first = await page.evaluate(`document.querySelector("#threadList li[data-id]")?.dataset.id`);
    const before = await page.evaluate(`(() => { window.__tl = document.querySelector("#threadList").firstElementChild; return document.querySelector("#threadList").textContent; })()`);
    demo.app.broadcast("state", { probe: 1 }); await sleep(700);
    assert.equal(await page.evaluate(`document.querySelector("#threadList").firstElementChild === window.__tl`), true, "an unchanged thread list is not rebuilt");
    const g = await page.evaluate(`(() => { const r = document.getElementById("composerResize").getBoundingClientRect(); const ev = (t, b) => new PointerEvent(t, { bubbles: true, pointerId: 77, button: 0, buttons: b, clientX: r.left + r.width / 2, clientY: r.top + 1 }); window.__upGrip = () => document.getElementById("composerResize").dispatchEvent(ev("pointerup", 0)); document.getElementById("composerResize").dispatchEvent(ev("pointerdown", 1)); return document.body.classList.contains("dock-resize-y"); })()`);
    assert.equal(g, true, "divider drag in progress");
    demo.app.store.updateThread(first, { title: "Renamed while dragging" }); demo.app.broadcast("state", { probe: 2 });
    await sleep(900);
    assert.equal(await page.evaluate(`document.querySelector("#threadList").textContent`), before, "no sidebar redraw mid-drag");
    await page.evaluate(`window.__upGrip(); true`);
    await page.waitFor(`document.querySelector("#threadList").textContent.includes("Renamed while dragging")`, 5000);
    assert.deepEqual(await page.evaluate(STATE_JS), CLEAN);
  });

  test("no page errors", () => { assert.deepEqual(page.errors, []); });
});

describe("v1.2.13 release hygiene", () => {
  test("version synced everywhere + CHANGELOG entry + suite wired into npm test", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
    assert.match(pkg.scripts.test, /tests\/v1213_perf_optimization\.test\.mjs/);
    assert.match(JSON.parse(read("src-tauri", "tauri.conf.json")).version, /^\d+\.\d+\.\d+$/);
    assert.match(read("src-tauri", "Cargo.toml"), /^version = "\d+\.\d+\.\d+"$/m);
    assert.match(read("CHANGELOG.md"), /^## v1\.2\.13/m);
    assert.equal(Object.keys(pkg.dependencies || {}).length, 0, "still zero npm dependencies");
  });
  test("no temporary benchmark scripts left behind", () => {
    assert.deepEqual(fs.readdirSync(path.join(ROOT, "scripts")).filter((f) => /^_|bench/i.test(f)), []);
  });
});
