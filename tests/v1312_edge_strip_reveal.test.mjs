// v1.3.15 guard: a tucked edge (left/right sidebar, top bar, Quick Launch, Browser bar) reveals ONLY from its own
// thin edge strip, in every tab. Controls beside the strip (Sketchpad colour, arcade game canvas, chat turn scrubber,
// Schedule / Board & Graph buttons) never pull a panel out. One generic rule in web/auto_hide.js, no tab or id list.
// Pure DOM-free fakes + node:test mock timers: runs in milliseconds, no browser.
import { describe, test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createReveal, onEdgeStrip, edgeRevealPlan, controlBesideStrip, EDGE_CONTROL, STRIP_PX, BROWSER_EDGE_HOLD_MS, GRACE_MS,
  sidebarHoverMode, inCursorZone,
} from "../web/auto_hide.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const W = 1440; const H = 900;
const SEL = EDGE_CONTROL.split(",").map((s) => s.trim());

/** Fake element: `kind` is a selector term ("input", "canvas", "button", "div"...). closest() matches EDGE_CONTROL terms. */
const el = (kind) => ({ kind, closest(sel) { return sel.split(",").map((s) => s.trim()).includes(kind) ? this : null; } });
const inside = (r, x, y) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
const target = () => {
  const m = new Map();
  return {
    addEventListener(t, fn) { if (!m.has(t)) m.set(t, []); m.get(t).push(fn); },
    removeEventListener(t, fn) { m.set(t, (m.get(t) || []).filter((f) => f !== fn)); },
    fire(t, e) { for (const fn of [...(m.get(t) || [])]) fn(e); },
  };
};

/** A window with one tucked edge host on `side` and some controls placed in the content beside it. */
function env({ side = "left", controls = [], browser = false, chat = false, reach = 0 } = {}) {
  const mode = { chat, browser };
  const win = { ...target(), innerWidth: W, innerHeight: H };
  const plain = el("div");
  const doc = {
    defaultView: win, activeElement: null, body: { matches: () => false },
    getElementById: () => null,
    elementFromPoint: (x, y) => controls.find((c) => inside(c.rect, x, y))?.el || plain,
  };
  const rect = side === "left" ? { left: 0, top: 38, right: STRIP_PX, bottom: H }
    : side === "right" ? { left: W - STRIP_PX, top: 38, right: W, bottom: H }
      : side === "top" ? { left: 0, top: 0, right: W, bottom: 6 } : { left: 0, top: H - STRIP_PX, right: W, bottom: H };
  const classes = new Set(); let hover = false;
  const panel = { contains: () => false, querySelector: () => null };
  const host = {
    ...target(), ownerDocument: doc,
    classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c) },
    matches: (s) => (s === ":hover" ? hover : false), contains: (n) => n === host || n === panel,
    getBoundingClientRect: () => rect,
  };
  const reveal = createReveal({
    host, panel, side, isBrowserMode: () => mode.browser, isChatMode: () => mode.chat, getReach: reach ? () => reach : null,
  });
  const at = (x, y, buttons = 0) => ({ clientX: x, clientY: y, buttons });
  return {
    reveal, rect, win, host, doc, mode,
    setHover(on) { hover = on; },
    enter(x, y, buttons = 0) { hover = true; host.fire("pointerenter", at(x, y, buttons)); },
    hostMove(x, y, buttons = 0) { host.fire("pointermove", at(x, y, buttons)); },
    winMove(x, y, buttons = 0) { win.fire("pointermove", at(x, y, buttons)); },
    leave(x, y) { hover = false; host.fire("pointerleave", at(x, y)); },
  };
}

// Real control placements next to the left / right / top edges
const SKETCH_COLOUR = { rect: { left: 12, top: 44, right: 40, bottom: 70 }, el: el("input") }; // Sketchpad top-left pen colour
const SKETCH_CANVAS = { rect: { left: 8, top: 80, right: 900, bottom: 800 }, el: el("canvas") };
const SCRUBBER_DOTS = { rect: { left: 14, top: 340, right: 34, bottom: 520 }, el: el("button") }; // chat turn scrubber dots
const GAME_CANVAS = { rect: { left: 400, top: 60, right: W - STRIP_PX, bottom: 860 }, el: el("canvas") }; // arcade game
const TOP_TOOLBAR = { rect: { left: 0, top: 6, right: W, bottom: 40 }, el: el("[role=toolbar]") };

describe("v1.3.15 edge-strip-only reveal (one rule for every tab)", () => {
  beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));
  afterEach(() => mock.timers.reset());

  test("onEdgeStrip: only the outer strip band of the host counts, on every side", () => {
    const L = { left: 0, top: 38, right: 8, bottom: 900 }; const R = { left: 1432, top: 38, right: 1440, bottom: 900 };
    assert.equal(onEdgeStrip({ x: 2, y: 400, rect: L, side: "left" }), true);
    assert.equal(onEdgeStrip({ x: STRIP_PX + 2, y: 400, rect: L, side: "left" }), true, "2 px slop for rounding");
    for (const x of [20, 26, 60, 165]) assert.equal(onEdgeStrip({ x, y: 60, rect: L, side: "left" }), false, `x=${x} is content, not strip`);
    assert.equal(onEdgeStrip({ x: 1437, y: 400, rect: R, side: "right" }), true);
    assert.equal(onEdgeStrip({ x: 1400, y: 400, rect: R, side: "right" }), false);
    assert.equal(onEdgeStrip({ x: 700, y: 4, rect: { left: 0, top: 0, right: W, bottom: 6 }, side: "top" }), true);
    assert.equal(onEdgeStrip({ x: 700, y: 20, rect: { left: 0, top: 0, right: W, bottom: 6 }, side: "top" }), false);
    assert.equal(onEdgeStrip({ x: 2, y: 400, rect: L, side: "" }), false, "no side, no hover reveal");
  });

  test("edgeRevealPlan: off strip or button held never reveals; beside a control or on Browser rests first", () => {
    assert.deepEqual(edgeRevealPlan({ onStrip: false }), { reveal: false, holdMs: 0 });
    assert.deepEqual(edgeRevealPlan({ onStrip: true, buttons: 1 }), { reveal: false, holdMs: 0 }, "drawing / scrubbing / dragging");
    assert.deepEqual(edgeRevealPlan({ onStrip: true }), { reveal: true, holdMs: 0 });
    assert.deepEqual(edgeRevealPlan({ onStrip: true, besideControl: true }), { reveal: true, holdMs: BROWSER_EDGE_HOLD_MS });
    assert.deepEqual(edgeRevealPlan({ onStrip: true, browserActive: true }), { reveal: true, holdMs: BROWSER_EDGE_HOLD_MS });
  });

  test("controlBesideStrip finds controls by element / role, never by tab", () => {
    const L = { left: 0, top: 38, right: 8, bottom: 900 };
    const doc = (c) => ({ elementFromPoint: (x, y) => (inside(c.rect, x, y) ? c.el : el("div")) });
    assert.equal(controlBesideStrip(doc(SKETCH_COLOUR), { x: 3, y: 56, side: "left", rect: L }), true);
    assert.equal(controlBesideStrip(doc(SCRUBBER_DOTS), { x: 3, y: 430, side: "left", rect: L }), true);
    assert.equal(controlBesideStrip(doc(SCRUBBER_DOTS), { x: 3, y: 700, side: "left", rect: L }), false, "plain chat text below the dots");
    assert.equal(controlBesideStrip(doc({ rect: SKETCH_COLOUR.rect, el: el("div") }), { x: 3, y: 56, side: "left", rect: L }), false);
  });

  test("Sketchpad: pointer on the top-left pen colour (and the old divider footprint) never reveals the left sidebar", () => {
    const e = env({ side: "left", controls: [SKETCH_COLOUR, SKETCH_CANVAS] });
    for (const [x, y] of [[26, 56], [20, 60], [165, 400]]) { e.winMove(x, y); e.hostMove(x, y); }
    mock.timers.tick(1000);
    assert.equal(e.reveal.isOpen, false, "content beside the edge is not a reveal zone");
    // overshooting from the colour control onto the strip and straight back: no pop
    e.enter(3, 56); mock.timers.tick(BROWSER_EDGE_HOLD_MS - 50); e.leave(30, 56); mock.timers.tick(1000);
    assert.equal(e.reveal.isOpen, false, "an overshoot onto the strip beside a control does not pop it");
    // resting on the strip beside the control still opens it on purpose
    e.enter(3, 56); mock.timers.tick(BROWSER_EDGE_HOLD_MS + 5);
    assert.equal(e.reveal.isOpen, true, "deliberate rest on the strip opens");
  });

  test("Sketchpad: a pen stroke dragged onto the strip never reveals", () => {
    const e = env({ side: "left", controls: [SKETCH_CANVAS] });
    e.enter(4, 300, 1); e.hostMove(3, 310, 1); mock.timers.tick(1000);
    assert.equal(e.reveal.isOpen, false);
  });

  test("chat turn scrubber: hovering or scrubbing the dots never reveals; the strip next to them rests first", () => {
    const e = env({ side: "left", controls: [SCRUBBER_DOTS] });
    e.winMove(24, 430); e.hostMove(24, 430); mock.timers.tick(1000);
    assert.equal(e.reveal.isOpen, false, "on the dots");
    e.enter(3, 430, 1); mock.timers.tick(1000);
    assert.equal(e.reveal.isOpen, false, "scrub drag slid onto the strip");
    e.leave(24, 430); e.enter(3, 430); mock.timers.tick(50);
    assert.equal(e.reveal.isOpen, false, "grazing the strip beside the dots");
    mock.timers.tick(BROWSER_EDGE_HOLD_MS);
    assert.equal(e.reveal.isOpen, true, "holding on the strip beside the dots still opens");
  });

  test("arcade game control by the right edge never reveals the right sidebar", () => {
    const e = env({ side: "right", controls: [GAME_CANVAS] });
    for (const x of [W - 20, W - 60, W - 250]) { e.winMove(x, 400); e.hostMove(x, 400); }
    mock.timers.tick(1000);
    assert.equal(e.reveal.isOpen, false);
  });

  test("plain edge strip (nothing interactive beside it) still reveals at once, left and right", () => {
    for (const side of ["left", "right"]) {
      const e = env({ side });
      e.enter(side === "left" ? 3 : W - 3, 600);
      assert.equal(e.reveal.isOpen, true, side);
    }
  });

  test("top bar: toolbar row under the strip never reveals; the strip itself does", () => {
    const e = env({ side: "top", controls: [TOP_TOOLBAR] });
    e.winMove(30, 20); e.winMove(700, 30); mock.timers.tick(1000);
    assert.equal(e.reveal.isOpen, false, "Sketchpad/Schedule/Board toolbars just under the top edge");
    e.winMove(700, 3); mock.timers.tick(BROWSER_EDGE_HOLD_MS + 5);
    assert.equal(e.reveal.isOpen, true);
  });

  test("Browser keeps its 0.2 s edge hold", () => {
    const e = env({ side: "left", browser: true });
    e.enter(3, 500); mock.timers.tick(100);
    assert.equal(e.reveal.isOpen, false);
    mock.timers.tick(BROWSER_EDGE_HOLD_MS);
    assert.equal(e.reveal.isOpen, true);
  });

  test("keyboard / strip click / programmatic open still works with no pointer at all", () => {
    const e = env({ side: "left", controls: [SKETCH_COLOUR] });
    e.reveal.open(); assert.equal(e.reveal.isOpen, true);
  });

  test("the rule is generic: no tab, panel or control ids, no wide divider zone in auto_hide.js", () => {
    const src = fs.readFileSync(path.join(ROOT, "web", "auto_hide.js"), "utf8");
    for (const banned of ["turnScrubber", "ts-mark", "sketch", "arcade", "scheduled", "data-tab", "inDividerZone", "useDividerZone", "SCRUBBER_SAFE_PAD"]) {
      assert.ok(!src.includes(banned), `auto_hide.js must not special-case "${banned}"`);
    }
    for (const term of ["button", "input", "select", "canvas", "[role=slider]"]) assert.ok(SEL.includes(term), term);
    const body = src.slice(src.indexOf("export function createReveal"), src.indexOf("export function makeStrip"));
    assert.equal((body.match(/onEdgeStrip\(/g) || []).length, 1, "createReveal has exactly one hit test");
    assert.ok(/edgeRevealPlan\(/.test(body), "createReveal goes through the one plan");
    for (const f of ["quick_launch.js", "browser_panel.js"]) {
      assert.ok(!/getReach/.test(fs.readFileSync(path.join(ROOT, "web", f), "utf8")), `${f} passes no wide reach`);
    }
  });
});

// v1.3.15b: the Chat tab keeps the OLD mouse-cursor sidebar hover (opens anywhere in the panel's old footprint);
// every other tab keeps the strict edge strip. Mode is read live on every pointer event and re-synced on tab switch.
describe("v1.3.15b Chat = cursor-zone sidebar hover, every other tab = edge strip", () => {
  beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));
  afterEach(() => mock.timers.reset());
  const REACH = 260;

  test("sidebarHoverMode: cursor only for left / right sidebars on Chat without Browser", () => {
    for (const side of ["left", "right"]) {
      assert.equal(sidebarHoverMode({ side, chatActive: true }), "cursor", side);
      assert.equal(sidebarHoverMode({ side, chatActive: false }), "strip", `${side} non-Chat tab`);
      assert.equal(sidebarHoverMode({ side, chatActive: true, browserActive: true }), "strip", `${side} Browser on screen`);
    }
    for (const side of ["top", "bottom", ""]) assert.equal(sidebarHoverMode({ side, chatActive: true }), "strip", `${side || "none"} edge`);
  });

  test("inCursorZone: the hidden panel's old footprint on left / right", () => {
    const L = { left: 0, top: 38, right: 8, bottom: 900 }; const R = { left: 1432, top: 38, right: 1440, bottom: 900 };
    assert.equal(inCursorZone({ x: 180, y: 300, rect: L, side: "left", reach: 200 }), true);
    assert.equal(inCursorZone({ x: 240, y: 300, rect: L, side: "left", reach: 200 }), false);
    assert.equal(inCursorZone({ x: 180, y: 20, rect: L, side: "left", reach: 200 }), false, "above the host");
    assert.equal(inCursorZone({ x: 1200, y: 300, rect: R, side: "right", reach: 260 }), true);
    assert.equal(inCursorZone({ x: 1100, y: 300, rect: R, side: "right", reach: 260 }), false);
    assert.equal(inCursorZone({ x: 700, y: 3, rect: R, side: "top", reach: 260 }), false, "never for top");
  });

  test("Chat: cursor anywhere in the old sidebar footprint opens left and right at once (no strip needed)", () => {
    for (const side of ["left", "right"]) {
      const e = env({ side, chat: true, reach: REACH });
      e.winMove(side === "left" ? 150 : W - 150, 600);
      assert.equal(e.reveal.isOpen, true, side);
    }
  });

  test("non-Chat tabs: the same cursor position does NOT open; only the strip does", () => {
    for (const side of ["left", "right"]) {
      const e = env({ side, chat: false, reach: REACH });
      e.winMove(side === "left" ? 150 : W - 150, 600); mock.timers.tick(1000);
      assert.equal(e.reveal.isOpen, false, `${side} stays tucked over the workspace`);
      e.enter(side === "left" ? 3 : W - 3, 600);
      assert.equal(e.reveal.isOpen, true, `${side} strip still opens`);
    }
  });

  test("Chat with Browser on screen falls back to the strip", () => {
    const e = env({ side: "left", chat: true, browser: true, reach: REACH });
    e.winMove(150, 600); mock.timers.tick(1000);
    assert.equal(e.reveal.isOpen, false);
  });

  test("Chat cursor zone: held button (text select / drag) and the turn-dot corridor never pop it", () => {
    const e = env({ side: "left", chat: true, reach: REACH, controls: [SCRUBBER_DOTS] });
    e.winMove(150, 600, 1); assert.equal(e.reveal.isOpen, false, "button held");
    e.winMove(24, 430); e.winMove(150, 430); assert.equal(e.reveal.isOpen, false, "on / beside the history dots");
    e.winMove(150, 700); assert.equal(e.reveal.isOpen, true, "clear of the dots opens at once");
  });

  test("Chat: leaving the cursor zone closes after the grace delay", () => {
    const e = env({ side: "left", chat: true, reach: REACH });
    e.winMove(150, 600); assert.equal(e.reveal.isOpen, true);
    e.winMove(600, 600); mock.timers.tick(GRACE_MS + 5);
    assert.equal(e.reveal.isOpen, false);
  });

  test("tab switch Chat -> other: stale cursor hover drops at once (no pointer move), no stuck panel", () => {
    const e = env({ side: "right", chat: true, reach: REACH });
    e.winMove(W - 150, 600); assert.equal(e.reveal.isOpen, true);
    assert.equal(e.reveal.reason(), "hover");
    e.mode.chat = false; e.reveal.modeChanged();
    assert.equal(e.reveal.reason(), "", "cursor-zone hover no longer counts off Chat");
    mock.timers.tick(GRACE_MS + 5);
    assert.equal(e.reveal.isOpen, false, "closes after grace");
    e.winMove(W - 150, 620); mock.timers.tick(1000);
    assert.equal(e.reveal.isOpen, false, "and does not re-open from the zone off Chat");
  });

  test("tab switch other -> Chat: the cursor zone works on the very next move", () => {
    const e = env({ side: "left", chat: false, reach: REACH });
    e.winMove(150, 600); assert.equal(e.reveal.isOpen, false);
    e.mode.chat = true; e.reveal.modeChanged();
    e.winMove(152, 600); assert.equal(e.reveal.isOpen, true);
  });

  test("wiring: app.js passes a live Chat check and re-syncs hover mode on every tab sync", () => {
    const app = fs.readFileSync(path.join(ROOT, "web", "app.js"), "utf8");
    assert.match(app, /isChatMode: \(\) => S\.tab === "chat" && dock\.isVisible\("chat"\)/);
    const sync = app.slice(app.indexOf("function syncTabs()"), app.indexOf("function syncTabs()") + 400);
    assert.ok(sync.includes("autoHide?.syncHoverMode()"), "syncTabs re-applies the hover mode");
    const ah = fs.readFileSync(path.join(ROOT, "web", "auto_hide.js"), "utf8");
    const cah = ah.slice(ah.indexOf("export function createAutoHide"), ah.indexOf("export function createTopBarAutoHide"));
    assert.ok(/isChatMode, getReach: \(\) => unit\.sizePx/.test(cah), "sidebars get the Chat check + reach");
    assert.ok(!/getReach/.test(ah.slice(ah.indexOf("export function createTopBarAutoHide"))), "top bar stays strip-only");
  });
});
