// v1.3.29 smart auto-scroll ("stick to bottom") for the main chat list: pure state machine + app.js wiring guards.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createChatFollow, followToEnd, endGap, endTop, isAtBottom, FOLLOW_THRESHOLD_PX } from "../web/chat_autoscroll.js";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

/** Minimal scroller: clamps scrollTop like a browser and fires "scroll" only when it really moves. */
function fakeScroller({ scrollHeight = 2000, clientHeight = 500, scrollTop = 0, tail = 0 } = {}) {
  const el = {
    scrollHeight, clientHeight, tail, _top: scrollTop, onscroll: null,
    get scrollTop() { return this._top; },
    set scrollTop(v) {
      const c = Math.max(0, Math.min(v, this.scrollHeight - this.clientHeight));
      if (c === this._top) return;
      this._top = c; this.onscroll?.();
    },
    metrics() { return { scrollHeight: this.scrollHeight, scrollTop: this._top, clientHeight: this.clientHeight, tail: this.tail }; },
  };
  return el;
}
function wire(el, follow) { el.onscroll = () => follow.onScroll(el.metrics()); return el; }
const userScrollTo = (el, top) => { el.scrollTop = top; }; // a wheel / drag / key move: not noted as programmatic
const grow = (el, f, px) => { el.scrollHeight += px; return followToEnd(el, f, { tail: el.tail }); }; // new / streamed content

describe("v1.3.29 chat smart auto-scroll: geometry", () => {
  test("the end is the rest pin (cushion tail excluded)", () => {
    const m = { scrollHeight: 2000, clientHeight: 500, scrollTop: 1100, tail: 400 };
    assert.equal(endTop(m), 1100);
    assert.equal(endGap(m), 0);
    assert.equal(isAtBottom({ ...m, scrollTop: 1100 - FOLLOW_THRESHOLD_PX }), true);
    assert.equal(isAtBottom({ ...m, scrollTop: 1100 - FOLLOW_THRESHOLD_PX - 1 }), false);
    assert.ok(FOLLOW_THRESHOLD_PX >= 24 && FOLLOW_THRESHOLD_PX <= 40);
  });
});

describe("v1.3.29 chat smart auto-scroll: behaviour", () => {
  test("at the bottom: new messages and streaming growth scroll to the newest message", () => {
    const f = createChatFollow();
    const el = wire(fakeScroller({ scrollHeight: 2000, clientHeight: 500, scrollTop: 1500 }), f);
    assert.equal(grow(el, f, 300), true, "new message");
    assert.equal(el.scrollTop, 1800);
    for (let i = 0; i < 5; i++) grow(el, f, 17); // a reply streaming in
    assert.equal(el.scrollTop, el.scrollHeight - el.clientHeight);
    assert.equal(f.following, true, "our own scroll writes never unpin");
  });

  test("respects the cushion tail: rests the content end at the pin, never past it", () => {
    const f = createChatFollow();
    const el = wire(fakeScroller({ scrollHeight: 2000, clientHeight: 500, scrollTop: 1100, tail: 400 }), f);
    grow(el, f, 250);
    assert.equal(el.scrollTop, 1350);
    assert.equal(endGap(el.metrics()), 0);
  });

  test("scrolled up even a few px: new / streamed content does NOT snap the view back down", () => {
    const f = createChatFollow();
    const el = wire(fakeScroller({ scrollHeight: 2000, clientHeight: 500, scrollTop: 1500 }), f);
    userScrollTo(el, 1495); // 5 px — still inside the "near bottom" threshold, but a deliberate move up
    assert.equal(f.following, false);
    assert.equal(grow(el, f, 400), false);
    assert.equal(el.scrollTop, 1495, "position preserved");
    grow(el, f, 60);
    assert.equal(el.scrollTop, 1495);
  });

  test("scrolled far up to read history: stays put through many renders", () => {
    const f = createChatFollow();
    const el = wire(fakeScroller({ scrollHeight: 4000, clientHeight: 500, scrollTop: 3500 }), f);
    userScrollTo(el, 900);
    for (let i = 0; i < 10; i++) grow(el, f, 120);
    assert.equal(el.scrollTop, 900);
  });

  test("scrolling back down to the bottom re-enables auto-scroll", () => {
    const f = createChatFollow();
    const el = wire(fakeScroller({ scrollHeight: 2000, clientHeight: 500, scrollTop: 1500 }), f);
    userScrollTo(el, 1000); assert.equal(f.following, false);
    grow(el, f, 200); assert.equal(el.scrollTop, 1000);
    userScrollTo(el, 1690); // within the threshold of the new end (1700)
    assert.equal(f.following, true);
    grow(el, f, 150);
    assert.equal(el.scrollTop, 1850);
  });

  test("scrolling down but stopping short of the end does not re-engage", () => {
    const f = createChatFollow();
    const el = wire(fakeScroller({ scrollHeight: 2000, clientHeight: 500, scrollTop: 1500 }), f);
    userScrollTo(el, 800); userScrollTo(el, 1300);
    assert.equal(f.following, false);
    grow(el, f, 100); assert.equal(el.scrollTop, 1300);
  });

  test("sending a message (engage) pins again even when scrolled up", () => {
    const f = createChatFollow();
    const el = wire(fakeScroller({ scrollHeight: 2000, clientHeight: 500, scrollTop: 1500 }), f);
    userScrollTo(el, 700); assert.equal(f.following, false);
    f.engage(); // scrollChat(true): send / open a chat at its newest message
    grow(el, f, 120); // the user's own bubble
    assert.equal(el.scrollTop, 1620);
    grow(el, f, 300); // the reply streaming in after it
    assert.equal(el.scrollTop, 1920);
    assert.equal(f.following, true);
  });

  test("programmatic scroll writes are ignored (no false unpin), a real move afterwards still counts", () => {
    const f = createChatFollow();
    const el = wire(fakeScroller({ scrollHeight: 2000, clientHeight: 500, scrollTop: 1500 }), f);
    f.release(); f.noteProgrammatic(1200); el.scrollTop = 1200; // e.g. a restored reading spot
    assert.equal(f.following, false);
    f.engage(); f.noteProgrammatic(1400); el.scrollTop = 1400; // an app re-anchor that moves up
    assert.equal(f.following, true, "our own upward write does not unpin");
    userScrollTo(el, 1350);
    assert.equal(f.following, false, "the reader's next move up does");
  });

  test("a browser clamp when content shrinks (still at the end) never unpins", () => {
    const f = createChatFollow();
    const el = wire(fakeScroller({ scrollHeight: 2000, clientHeight: 500, scrollTop: 1500 }), f);
    el.scrollHeight = 1900; el.scrollTop = 1400; // clamp: moved up, but gap 0
    assert.equal(f.following, true);
  });

  test("never pulls a reader who scrolled into the cushion back up", () => {
    const f = createChatFollow();
    const el = wire(fakeScroller({ scrollHeight: 2000, clientHeight: 500, scrollTop: 1100, tail: 400 }), f);
    userScrollTo(el, 1300); // past the pin, into the breathing room
    assert.equal(f.following, true);
    assert.equal(grow(el, f, 50), false);
    assert.equal(el.scrollTop, 1300);
  });

  test("the very first scroll event (no previous position) still unpins a move up", () => {
    const f = createChatFollow();
    assert.equal(f.onScroll({ scrollHeight: 2000, clientHeight: 500, scrollTop: 1495 }), false);
    const g = createChatFollow({ following: false });
    assert.equal(g.onScroll({ scrollHeight: 2000, clientHeight: 500, scrollTop: 1500 }), true, "landing exactly at the end follows");
  });

  test("a hidden chat (0 height) is never scrolled", () => {
    const f = createChatFollow();
    assert.equal(f.followTarget({ scrollHeight: 2000, clientHeight: 0, scrollTop: 0, tail: 0 }), null);
  });
});

describe("v1.3.29 chat smart auto-scroll: app.js wiring", () => {
  const app = read("web/app.js");
  test("every chat scroll event feeds the follow state", () => {
    assert.match(app, /import \{ createChatFollow, followToEnd, isAtBottom \} from "\.\/chat_autoscroll\.js";/);
    assert.match(app, /chatScroll\.addEventListener\("scroll", \(\) => \{\n  if \(chatScroll\.clientHeight\) chatFollow\.onScroll\(chatMetrics\(\)\);/);
  });
  test("renders and late growth follow only while following (no timers)", () => {
    assert.match(app, /const followNow = !switched && !force && !chatRestoring && chatFollow\.following;/);
    assert.match(app, /if \(replies && !followNow\) \{/, "a followed reply is never marked unseen / unpinned");
    assert.match(app, /if \(followNow && !pend\) \{ if \(domMutated\) followChatEnd\(\); \}[^\n]*\n  else if \(!switched && !force && !pend && domMutated && keepTop != null/, "a scrolled-up reader keeps the keepTop / anchor restore");
    assert.match(app, /const keepChatEnd = \(\) => \{\n  if \(followChatEnd\(\)\) return;/, "ResizeObserver growth (streaming, images) follows");
    const fn = app.slice(app.indexOf("const followChatEnd = () => {"), app.indexOf("chatScroll.addEventListener(\"scroll\""));
    assert.ok(!/setTimeout|setInterval/.test(fn), "no timers in the follow path");
  });
  test("send / open re-engage; explicit jumps and restores release", () => {
    assert.match(app, /function scrollChat\(force = false\) \{\n  if \(!force\) \{ requestAnimationFrame\(\(\) => requestAnimationFrame\(updateNewPill\)\); return; \}\n  chatFollow\.engage\(\);/);
    assert.match(app, /stickBottom = false; chatAtEnd = false; chatFollow\.release\(\);/, "restoring a saved spot stops following");
    assert.match(app, /stickBottom = false; unpinChat\?\.\(\); chatFollow\.release\(\);\n {4}el\.scrollIntoView/, "Ctrl+K message jump stops following");
  });
  test("clicking in the chat pane never moves the view or re-engages follow", () => {
    const focus = read("web/chat_pane_focus.js");
    assert.match(focus, /composer\.focus\(\{ preventScroll: true \}\)/);
    assert.ok(!/scrollTop|scrollIntoView|chatFollow/.test(focus));
    assert.ok(!/addEventListener\("(pointerdown|click|mousedown)"[^\n]*chatFollow\.engage/.test(app));
  });
  test("design rules: no layer churn in the helper", () => {
    const mod = read("web/chat_autoscroll.js");
    assert.ok(!/will-change|backdrop-filter|setTimeout|setInterval|requestAnimationFrame/.test(mod.replace(/^\/\/.*$/gm, "")));
  });
});
