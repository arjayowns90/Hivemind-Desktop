// v1.3.27 regression guard: hovering / clicking / scrubbing the chat history dots (turn scrubber) never pops the
// auto-hide left sidebar out over the pointer, in EVERY chat: the "Hivemind Desktop" chat, any other HMD chat, and
// imported Antigravity / Claude Code / Codex chats.
// Root cause: the old guard only probed 3 fixed pixel columns (4 / 16 / 32 px past the 8 px strip). The dots sit at
// "scroller left + min(30, gap / 2) - 10" plus any dock gap / edge-tab gutter, so in most layouts they landed past the
// probe and the Chat cursor zone opened right under the pointer. Fix: the rail declares itself (data-edge-guard) and
// auto_hide.js reads its REAL box (controlNearEdge -> inGuardCorridor), wherever it lands.
// This drives the REAL createTurnScrubber (placement) + REAL createReveal (sidebar) through a tiny fake DOM:
// pure node, milliseconds, no browser.
import { describe, test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createTurnScrubber } from "../web/turn_scrubber.js";
import {
  createReveal, controlBesideStrip, controlNearEdge, inGuardCorridor, edgeGuardRects, EDGE_GUARD, STRIP_PX, BROWSER_EDGE_HOLD_MS,
} from "../web/auto_hide.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const H = 900; const TOP = 38; const REACH = 260;
const STRIP = { left: 0, top: TOP, right: STRIP_PX, bottom: H };
const box = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height });
const inside = (r, x, y) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;

const emitter = () => {
  const m = new Map();
  return {
    addEventListener(t, fn) { if (!m.has(t)) m.set(t, []); m.get(t).push(fn); },
    removeEventListener(t, fn) { m.set(t, (m.get(t) || []).filter((f) => f !== fn)); },
    fire(t, e) { for (const fn of [...(m.get(t) || [])]) fn(e); },
  };
};

/** Minimal element: attributes, style, rect, and the few queries the scrubber makes. */
function fakeEl(doc, tag, rect = null) {
  const attrs = new Map(); const kids = {};
  const e = {
    ...emitter(), tagName: tag.toUpperCase(), ownerDocument: doc, hidden: false, id: "", className: "", dataset: {}, tabIndex: -1,
    isConnected: true, childElementCount: 0, offsetWidth: rect?.width || 0, offsetHeight: 0, scrollTop: 0, scrollHeight: 4000, clientHeight: rect?.height || 0,
    style: { setProperty(k, v) { this[k] = v; }, removeProperty(k) { delete this[k]; }, getPropertyValue(k) { return this[k] || ""; } },
    classList: { add() {}, remove() {}, contains: () => false, toggle() {} },
    setAttribute(k, v) { attrs.set(k, String(v)); }, getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null), hasAttribute: (k) => attrs.has(k),
    appendChild(c) { c.parentNode = e; doc.all.push(c); return c; }, remove() {}, contains: (n) => n === e,
    matches: () => false, closest(sel) { return /\[tabindex\]/.test(sel) && e.tabIndex >= 0 ? e : null; },
    querySelector: (sel) => kids[sel] || null, querySelectorAll: () => [], scrollTo() {},
    getBoundingClientRect: () => rect || box(0, 0, 0, 0),
    set innerHTML(v) { if (String(v).includes("ts-track")) { kids[".ts-track"] = fakeEl(doc, "div"); kids[".ts-card"] = fakeEl(doc, "div"); } },
    _kids: kids,
  };
  return e;
}

/**
 * One chat layout: the dock's tucked left strip at x 0..8, then `chatLeft` = where the chat pane starts (splitter /
 * dock gap / edge-tab gutter), `paneW` = chat scroller width. Builds the REAL turn scrubber for `messages` and a REAL
 * left-sidebar reveal in Chat cursor-zone mode reading the same document.
 */
function chatEnv({ chatLeft, paneW, messages, threadId }) {
  const win = { ...emitter(), requestAnimationFrame: (fn) => { fn(); return 1; }, setTimeout, clearTimeout };
  const plain = fakeEl(null, "div");
  const doc = {
    ...emitter(), all: [], defaultView: win, activeElement: null, body: { matches: () => false },
    getElementById: () => null, createElement: (t) => fakeEl(doc, t),
    querySelectorAll(sel) { // only the attribute selectors auto_hide.js asks for
      const m = /^\[([\w-]+)\]$/.exec(sel); return m ? doc.all.filter((n) => n.hasAttribute(m[1])) : [];
    },
    elementFromPoint: (x, y) => doc.all.find((n) => !n.hidden && n.tabIndex >= 0 && inside(n.getBoundingClientRect(), x, y)) || plain,
  };
  plain.ownerDocument = doc;
  const hostR = box(chatLeft, TOP, paneW, H - TOP);
  const host = fakeEl(doc, "section", hostR);
  const scroller = fakeEl(doc, "div", box(chatLeft, TOP + 30, paneW, H - TOP - 130));
  const listW = Math.min(820, paneW);
  const list = fakeEl(doc, "div", box(chatLeft + (paneW - listW) / 2, TOP + 30, listW, 3000));
  list.querySelector = (sel) => { const mi = Number(/data-mi="(\d+)"/.exec(sel)?.[1]); return Number.isFinite(mi) ? fakeEl(doc, "div", box(0, TOP + 30 + mi * 80, 10, 60)) : null; };
  const scrubber = createTurnScrubber({ host, scroller, list, getMessages: () => messages, threadKey: () => threadId });
  const rail = scrubber.el;
  rail.getBoundingClientRect = () => box(hostR.left + parseFloat(rail.style.left), hostR.top + parseFloat(rail.style.top), 20, parseFloat(rail.style.height));
  scrubber.update();

  const classes = new Set(); let hover = false;
  const panel = { contains: () => false, querySelector: () => null };
  const strip = { ...emitter(), ownerDocument: doc, classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c) },
    matches: (s) => (s === ":hover" ? hover : false), contains: (n) => n === strip || n === panel, getBoundingClientRect: () => STRIP };
  const reveal = createReveal({ host: strip, panel, side: "left", isChatMode: () => true, isBrowserMode: () => false, getReach: () => REACH });
  const at = (x, y, buttons = 0) => ({ clientX: x, clientY: y, buttons });
  return {
    doc, rail, scrubber, reveal,
    move: (x, y, buttons = 0) => win.fire("pointermove", at(x, y, buttons)),
    up: () => win.fire("pointerup", at(0, 0)),
    enter: (x, y) => { hover = true; strip.fire("pointerenter", at(x, y)); },
    leave: (x, y) => { hover = false; strip.fire("pointerleave", at(x, y)); },
  };
}

const native = (n, tag) => Array.from({ length: n * 2 }, (_, i) => ({ id: `${tag}${i}`, role: i % 2 ? "queen" : "user", text: `${tag} turn ${i >> 1}`, at: 1 + i }));
const imported = (n, source) => Array.from({ length: n * 2 }, (_, i) => ({
  id: `${source}${i}`, role: i % 2 ? "assistant" : "user", text: `${source} turn ${i >> 1}`, at: 1 + i, meta: { imported: true, source },
}));

// Layouts: the "Hivemind Desktop" chat where the dots happened to sit inside the old 4/16/32 px probe, and the other
// chats where they land further in (wider column gap, dock gap, docked-shut edge-tab gutter) -> the old probe missed.
const CHATS = [
  { name: "'Hivemind Desktop' HMD chat", chatLeft: 9, paneW: 900, messages: native(40, "hd"), oldProbeSaw: true },
  { name: "another HMD chat", chatLeft: 22, paneW: 1200, messages: native(6, "hmd") },
  { name: "imported Antigravity chat", chatLeft: 24, paneW: 1100, messages: imported(12, "antigravity") },
  { name: "imported Claude Code chat", chatLeft: 8 + 11 + 8, paneW: 1300, messages: imported(30, "claude") },
  { name: "imported Codex chat", chatLeft: 30, paneW: 1000, messages: imported(3, "codex") },
];

describe("v1.3.27 history dots never pop the auto-hide sidebar (every chat)", () => {
  beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));
  afterEach(() => mock.timers.reset());

  test("inGuardCorridor: real box inside the footprint, +/- pad rows; outside the footprint or far rows never count", () => {
    const g = [box(40, 300, 20, 200)];
    assert.equal(inGuardCorridor({ x: 50, y: 400, side: "left", rect: STRIP, reach: REACH, guards: g }), true, "on the dots");
    assert.equal(inGuardCorridor({ x: 200, y: 290, side: "left", rect: STRIP, reach: REACH, guards: g }), true, "approach row (pad)");
    assert.equal(inGuardCorridor({ x: 200, y: 700, side: "left", rect: STRIP, reach: REACH, guards: g }), false, "far row");
    assert.equal(inGuardCorridor({ x: 50, y: 400, side: "left", rect: STRIP, reach: 30, guards: g }), false, "dots outside the footprint");
    assert.equal(inGuardCorridor({ x: 50, y: 400, side: "left", rect: STRIP, reach: REACH, guards: [box(0, 0, 0, 0)] }), false, "hidden rail");
    const R = { left: 1432, top: TOP, right: 1440, bottom: H };
    assert.equal(inGuardCorridor({ x: 1390, y: 400, side: "right", rect: R, reach: REACH, guards: [box(1380, 300, 20, 200)] }), true, "mirrored right edge");
  });

  for (const c of CHATS) {
    test(`${c.name}: hover, click and scrub on the dots keep the sidebar tucked; clear of them it still opens`, () => {
      const e = chatEnv({ ...c, threadId: c.name });
      assert.equal(e.rail.hidden, false, "the real scrubber is showing dots");
      assert.equal(e.rail.getAttribute("data-edge-guard"), "", "rail declares itself to auto-hide");
      const r = e.rail.getBoundingClientRect(); const cx = r.left + 10; const mid = r.top + r.height / 2;
      assert.deepEqual(edgeGuardRects(e.doc).length, 1);
      if (!c.oldProbeSaw) assert.equal(controlBesideStrip(e.doc, { x: cx, y: mid, side: "left", rect: STRIP }), false, `old fixed probe misses dots at x ${r.left}..${r.right}`);
      assert.equal(controlNearEdge(e.doc, { x: cx, y: mid, side: "left", rect: STRIP, reach: REACH }), true, "new guard sees the real box");

      e.move(REACH - 10, mid); e.move(120, mid); // approach along the dots' row
      for (const y of [r.top + 1, mid, r.bottom - 1]) e.move(cx, y); // hover top / middle / bottom dot
      assert.equal(e.reveal.isOpen, false, "hover");
      e.move(cx, mid, 1); e.move(cx, mid + 9, 1); e.up(); e.move(cx, mid); mock.timers.tick(1000); // click + scrub
      assert.equal(e.reveal.isOpen, false, "click / scrub");

      e.move(150, Math.min(H - 5, r.bottom + 140)); // plain chat text clear of the dots
      assert.equal(e.reveal.isOpen, true, "cursor zone still opens away from the dots");
      e.scrubber.destroy();
    });

    test(`${c.name}: grazing the strip beside the dots rests first; resting deliberately still opens`, () => {
      const e = chatEnv({ ...c, threadId: c.name });
      const r = e.rail.getBoundingClientRect(); const mid = r.top + r.height / 2;
      e.enter(3, mid); mock.timers.tick(50);
      assert.equal(e.reveal.isOpen, false, "graze");
      mock.timers.tick(BROWSER_EDGE_HOLD_MS);
      assert.equal(e.reveal.isOpen, true, "deliberate rest");
      e.scrubber.destroy();
    });
  }

  test("one source of truth: one generic marker, both reveal rules use controlNearEdge, no chat-source branches", () => {
    const ah = read("web", "auto_hide.js"); const ts = read("web", "turn_scrubber.js"); const app = read("web", "app.js");
    assert.equal(EDGE_GUARD, "[data-edge-guard]");
    const body = ah.slice(ah.indexOf("export function createReveal"), ah.indexOf("export function makeStrip"));
    assert.equal((body.match(/controlNearEdge\(/g) || []).length, 2, "strip rest + cursor zone share the one test");
    assert.ok(!/controlBesideStrip\(/.test(body), "createReveal never calls the fixed probe directly");
    assert.match(ts, /rail\.setAttribute\("data-edge-guard", ""\)/);
    assert.ok(!/imported|source|antigravity|codex/i.test(ts.slice(ts.indexOf("export function createTurnScrubber"))), "scrubber has no per-source branch");
    assert.equal((app.match(/createTurnScrubber\(/g) || []).length, 1, "one scrubber instance serves every thread");
  });

  test("history-dots rail stays keyboard-focusable: tabIndex = 0 is live code, never swallowed by a trailing comment", () => {
    const ts = read("web", "turn_scrubber.js");
    const line = ts.split(/\r?\n/).find((l) => l.includes('rail.setAttribute("data-edge-guard", "")'));
    assert.ok(line, "rail setup line present");
    const code = line.split("//")[0];
    assert.match(code, /rail\.tabIndex = 0;/, "tabIndex = 0 must sit before any // comment on the rail setup line");
    const e = chatEnv({ chatLeft: 300, paneW: 900, messages: [{ role: "user", text: "a" }, { role: "assistant", text: "b" }], threadId: "t" });
    assert.equal(e.scrubber.el.tabIndex, 0, "real createTurnScrubber rail is focusable");
    e.scrubber.destroy();
  });
});
