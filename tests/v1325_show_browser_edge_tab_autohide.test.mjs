// v1.3.25 regression guards for the docked-shut "Show Browser" edge tab beside an auto-hide (tucked) sidebar:
//  (1) The tab follows the sidebar's VISIBLE edge: flush against the thin strip while the sidebar is tucked, flush
//      against the open overlay while it is out, and the v1.3.24 gutter rule when the sidebar is pinned. It is re-anchored
//      on every auto-hide state change (the dock drew it BEFORE auto-hide tucked the column -> it floated at the old
//      open-width offset, because tucking never resizes the dock root, so no ResizeObserver tick re-drew it).
//  (2) Hovering / clicking the tab never pops the sidebar over it: the same generic rule that protects the chat turn
//      scrubber dots (controlBesideStrip, EDGE_CONTROL) now sees the tab because it sits right beside the strip.
// Pure fakes + node:test mock timers: milliseconds, no browser.
import { describe, test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { edgeRunAnchor, visibleSpan, edgeTabOffset, edgeTabThick } from "../web/flex_dock.js";
import { createReveal, controlBesideStrip, STRIP_PX, BROWSER_EDGE_HOLD_MS } from "../web/auto_hide.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const W = 1440; const H = 900; const SIDEBAR = 320; const T = edgeTabThick(1); const TAB_H = 56;

/** chat | [docked Browser gutter] | right sidebar column. Returns the tab's left x, exactly as drawEdges places it. */
function tabLeft({ tucked, open = false, pinnedW = SIDEBAR }) {
  const stripLeft = W - STRIP_PX;
  const cell = tucked ? { start: stripLeft, end: W } : { start: W - pinnedW, end: W };
  const chat = { start: 0, end: cell.start - T, tucked: false }; // the line next to the run reserves T px (its gutter)
  const next = visibleSpan({ ...cell, ah: tucked ? "right" : "", open, size: SIDEBAR });
  const a = edgeRunAnchor({ row: true, prev: chat, next, boxStart: 0, boxEnd: W });
  return { left: edgeTabOffset(a.side, a.pos, T), a, chat, next };
}

describe("(1) Show Browser tab follows the right sidebar's visible edge", () => {
  test("tucked (collapsed): flush against the strip at the window's right edge, never at the old open-width offset", () => {
    const { left, a, chat } = tabLeft({ tucked: true });
    assert.equal(left + T, W - STRIP_PX, "tab ends exactly where the strip starts");
    assert.ok(left >= chat.end, "inside its own gutter: never over chat text");
    assert.ok(left > W - SIDEBAR, "not floating where the pinned sidebar used to start");
    assert.equal(a.side, "right"); assert.equal(a.arrow, "mid-v", "chevron direction unchanged");
    assert.equal(a.gutter, false, "no drag-the-line through a tucked column");
  });

  test("tucked + open overlay: the tab rides the overlay's left edge, never covered by it", () => {
    const { left } = tabLeft({ tucked: true, open: true });
    assert.equal(left + T, W - SIDEBAR, "ends at the overlay's left edge");
  });

  test("pinned (auto-hide off): v1.3.24 gutter rule, moves with the sidebar width (resize)", () => {
    for (const w of [240, 320, 480]) {
      const { left, a } = tabLeft({ tucked: false, pinnedW: w });
      assert.equal(a.side, "mid-v"); assert.equal(a.gutter, true);
      assert.equal(left, W - w - T, `width ${w}: fills the gutter exactly`);
    }
  });

  test("mirrors for a tucked LEFT sidebar and for top / bottom columns; box-end runs unchanged", () => {
    const left = edgeRunAnchor({ row: true, prev: visibleSpan({ start: 0, end: 8, ah: "left" }), next: { start: 19, end: 900 } });
    assert.deepEqual([left.pos, left.side], [8, "left"]);
    const leftOpen = edgeRunAnchor({ row: true, prev: visibleSpan({ start: 0, end: 8, ah: "left", open: true, size: 300 }), next: { start: 19, end: 900 } });
    assert.equal(leftOpen.pos, 300);
    const bottom = edgeRunAnchor({ row: false, prev: { start: 0, end: 600 }, next: visibleSpan({ start: 892, end: 900, ah: "bottom", open: true, size: 200 }) });
    assert.deepEqual([bottom.pos, bottom.side, bottom.arrow], [700, "bottom", "mid-h"]);
    assert.deepEqual(edgeRunAnchor({ row: true, prev: { start: 0, end: 1000 }, boxEnd: W }), { pos: W, side: "right", arrow: "right", gutter: false });
    assert.deepEqual(edgeRunAnchor({ row: true, next: { start: 20, end: 1000 }, boxStart: 0 }), { pos: 0, side: "left", arrow: "left", gutter: false });
  });

  test("flex_dock re-anchors on every auto-hide change and reads the visible span; auto_hide broadcasts on #dock", () => {
    const dock = read("web", "flex_dock.js");
    assert.match(dock, /root\.addEventListener\("hmd-autohide", \(\) => \{ if \(!edgeRaf\) drawEdges\(\); \}\);/);
    assert.match(dock, /const anchor = edgeRunAnchor\(\{ row, prev: prev && seenSpan\(prev, row, o\), next: next && seenSpan\(next, row, o\)/);
    assert.match(dock, /cell\.classList\.contains\("ah-open"\)/);
    assert.match(dock, /getPropertyValue\("--ah-size"\)/);
    const ah = read("web", "auto_hide.js");
    assert.match(ah, /root\.dispatchEvent\(new CustomEvent\("hmd-autohide", \{ bubbles: true, detail \}\)\)/);
    const app = read("web", "app.js");
    assert.match(app, /const dock = createDock\(\$\("#dock"\)/); assert.match(app, /autoHide = createAutoHide\(\$\("#dock"\)/);
  });

  test("CSS: the line beside a tucked column stays only as the tab's inert gutter; no layer churn", () => {
    const css = read("web", "styles.css");
    assert.match(css, /\.ah-line:not\(\[data-edge-tab\]\) \{ display: none !important; \}/);
    const rule = css.match(/\.dock-root \.dock-split > \.dock-splitter\.ah-line\[data-edge-tab\] \{[^}]*\}/)?.[0];
    assert.ok(rule); assert.match(rule, /pointer-events: none/);
    assert.doesNotMatch(rule, /transition|will-change|backdrop-filter/);
    assert.doesNotMatch(css, /^\.ah-line \{ display: none !important; \}/m, "old blanket hide would remove the gutter");
  });
});

// ---------------------------------------------------------------- (2) hover / click protection (scrubber rule)
const target = () => {
  const m = new Map();
  return { addEventListener(t, fn) { (m.get(t) || m.set(t, []).get(t)).push(fn); }, removeEventListener(t, fn) { m.set(t, (m.get(t) || []).filter((f) => f !== fn)); }, fire(t, e) { for (const fn of [...(m.get(t) || [])]) fn(e); } };
};
const btn = { closest(sel) { return sel.split(",").map((s) => s.trim()).includes("button") ? this : null; } };
const plain = { closest: () => null };
function env({ tabX, chat = true }) {
  const tab = { left: tabX, right: tabX + T, top: 420, bottom: 420 + TAB_H };
  const win = { ...target(), innerWidth: W, innerHeight: H };
  const doc = {
    defaultView: win, activeElement: null, body: { matches: () => false }, getElementById: () => null,
    elementFromPoint: (x, y) => (x >= tab.left && x <= tab.right && y >= tab.top && y <= tab.bottom ? btn : plain),
  };
  const rect = { left: W - STRIP_PX, top: 38, right: W, bottom: H };
  const panel = { contains: () => false, querySelector: () => null };
  const classes = new Set();
  const host = { ...target(), ownerDocument: doc, classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c) }, matches: () => false, contains: (n) => n === host, getBoundingClientRect: () => rect };
  const reveal = createReveal({ host, panel, side: "right", isChatMode: () => chat, getReach: () => SIDEBAR });
  const at = (x, y, buttons = 0) => ({ clientX: x, clientY: y, buttons });
  return { reveal, doc, rect, tab, winMove: (x, y, b) => win.fire("pointermove", at(x, y, b)), enter: (x, y, b) => host.fire("pointerenter", at(x, y, b)) };
}

describe("(2) hovering / clicking Show Browser never opens the right sidebar over it", () => {
  beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));
  afterEach(() => mock.timers.reset());

  test("Chat cursor zone: hover and press on the tab (and the corridor to it) never pop the sidebar", () => {
    const e = env({ tabX: tabLeft({ tucked: true }).left });
    const cx = e.tab.left + T / 2; const cy = e.tab.top + TAB_H / 2;
    assert.equal(controlBesideStrip(e.doc, { x: cx, y: cy, side: "right", rect: e.rect }), true, "the scrubber rule sees the tab");
    e.winMove(cx, cy); e.winMove(cx, cy, 1); e.winMove(W - 150, cy); mock.timers.tick(1000);
    assert.equal(e.reveal.isOpen, false, "hover / click / approach corridor stay closed");
    e.winMove(W - 150, 700); assert.equal(e.reveal.isOpen, true, "clear of the tab the Chat zone still opens at once");
  });

  test("strip right beside the tab rests first (scrubber rule); resting deliberately still opens", () => {
    const e = env({ tabX: tabLeft({ tucked: true }).left, chat: false });
    const cy = e.tab.top + TAB_H / 2;
    e.enter(W - 3, cy); mock.timers.tick(50);
    assert.equal(e.reveal.isOpen, false, "overshoot from the tab onto the strip does not pop it");
    mock.timers.tick(BROWSER_EDGE_HOLD_MS);
    assert.equal(e.reveal.isOpen, true);
  });

  test("the old stale position (open-width offset) was unprotected: proves why the anchor fix is required", () => {
    const e = env({ tabX: W - SIDEBAR + 20 });
    e.winMove(e.tab.left + T / 2, e.tab.top + TAB_H / 2);
    assert.equal(e.reveal.isOpen, true, "a tab floating inside the zone, away from the strip, gets covered");
  });
});
