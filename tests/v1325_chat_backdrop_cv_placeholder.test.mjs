// v1.3.25 chat reading backdrop: the column's bottom edge flickered below the "Queen Bee is thinking" line while Queen
// worked (v1.3.22 and v1.3.24 fixes did not stop it).
// Root cause: every chat row (.msg / .sp-msg) is `content-visibility: auto; contain-intrinsic-size: auto 120px`
// (web/styles.css). A row that renderChat() just inserted or replaced is only a 120 px placeholder until the browser's
// first content-visibility check, which per the HTML "update the rendering" steps runs AFTER requestAnimationFrame
// callbacks and BEFORE ResizeObserver callbacks. The column measured in a rAF, so it read the 120 px placeholder,
// painted a wrong bottom edge for a frame, then snapped back. While bees work, renderChat() replaces the live bee card
// every ~200 ms (its timer / streamed text changes), so the edge jumped again and again right under the thinking line.
// Rule now: the column measures only after layout is final (inside the ResizeObserver callback), never in a rAF.
// Frame-accurate fake DOM (no browser): rAF -> layout + content-visibility sizing -> ResizeObserver -> paint.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createChatBackdrop, BACKDROP_TAIL_PX, BACKDROP_BOTTOM_PAD_PX } from "../web/chat_backdrop.js";

const CV_PLACEHOLDER_PX = 120; // contain-intrinsic-size: auto 120px on .msg / .sp-msg
const PAD_TOP = 16; const GAP = 18;

// ---- fake DOM: tag, classes, attrs, children, text; selectors: tag / .a.b / [attr] / "A B" / ","
// Rows with class msg / sp-msg model content-visibility: auto. A freshly inserted row reads the 120 px placeholder
// until the frame's layout step sizes it; offsetTop is the real flow position from the sibling heights.
function E(tag, { cls = "", attrs = {}, text = "", h = 20 } = {}, kids = []) {
  const n = { tagName: tag.toUpperCase(), classes: new Set(cls.split(/\s+/).filter(Boolean)), attrs, children: kids, ownText: text, realH: h, fresh: true, parent: null, list: null };
  for (const k of kids) k.parent = n;
  n.classList = { contains: (c) => n.classes.has(c) };
  n.hasAttribute = (a) => a in n.attrs;
  n.cv = n.classes.has("msg") || n.classes.has("sp-msg");
  Object.defineProperty(n, "offsetHeight", { get: () => (n.cv && n.fresh ? CV_PLACEHOLDER_PX : n.realH) });
  Object.defineProperty(n, "offsetTop", { get: () => { let y = PAD_TOP; for (const r of n.list.children) { if (r === n) return y; y += r.offsetHeight + GAP; } return y; } });
  Object.defineProperty(n, "textContent", { get: () => n.ownText + n.children.map((k) => k.textContent).join("") });
  n.querySelectorAll = (sel) => all(n).filter((d) => sel.split(",").some((s) => matchChain(d, s.trim().split(/\s+/), n)));
  n.querySelector = (sel) => n.querySelectorAll(sel)[0] || null;
  return n;
}
const all = (n) => n.children.flatMap((k) => [k, ...all(k)]);
const matchOne = (n, s) => {
  const attr = s.match(/^\[([\w-]+)\]$/); if (attr) return attr[1] in n.attrs;
  const [tag, ...cls] = s.split("."); return (!tag || n.tagName === tag.toUpperCase()) && cls.every((c) => n.classes.has(c));
};
const matchChain = (n, parts, root) => {
  if (!matchOne(n, parts[parts.length - 1])) return false;
  if (parts.length === 1) return true;
  for (let p = n.parent; p && p !== root; p = p.parent) if (matchChain(p, parts.slice(0, -1), root)) return true;
  return false;
};

// the exact top-level row shapes renderChat() (web/app.js) puts into #chatList
const userMsg = (t, h) => E("div", { cls: "msg user", attrs: { "data-mi": "" }, h }, [E("div", { cls: "msg-body msg-bubble" }, [E("p", { text: t })]), E("div", { cls: "msg-user-tools" }, [E("button", { cls: "mf-btn msg-edit-btn", text: "✎" })])]);
const queenMsg = (t, h) => E("div", { cls: "msg queen", attrs: { "data-mi": "" }, h }, [E("div", { cls: "msg-body" }, [E("p", { text: t })]), E("div", { cls: "msg-foot" }, [E("span", { cls: "mf-who queen", text: "Queen Bee · Fable 5.2 High" })])]);
// live bee: `<div class="msg"><div></div>${workerCard(w, liveText, { live: true })}</div>` (header carries a ticking timer)
const liveBee = (secs, h) => E("div", { cls: "msg", h }, [E("div"), E("div", { cls: "wcard collapsed", attrs: { "data-card": "w_1" } }, [
  E("div", { cls: "wcard-h" }, [E("span", { cls: "wcard-name", text: "Fix bee 1" }), E("span", { text: `· 0:${String(secs).padStart(2, "0")}` })]),
  E("div", { cls: "wcard-b" }, [E("div", { text: "Fix the login bug" }), E("p", { text: "_working…_" })])])]);
// typingHtml(): a top-level row, never wrapped in a .msg
const typing = () => E("div", { cls: "typing", attrs: { "data-typing": "", role: "status" }, h: 22 }, [E("span", { cls: "typing-dots" }), E("span", { cls: "typing-label", text: "Queen Bee is thinking" }), E("span", { cls: "typing-time", attrs: { "data-typing-time": "" }, text: "12s" }), E("span", { cls: "typing-act", attrs: { "data-typing-act": "" } })]);

// One browser frame per the HTML "update the rendering" steps: rAF callbacks -> style / layout with the first
// content-visibility: auto sizing -> ResizeObserver broadcast (loops while observations are active) -> paint.
function mountFrames(rows) {
  const g = globalThis; const keys = ["requestAnimationFrame", "getComputedStyle", "addEventListener", "MutationObserver", "ResizeObserver"];
  const saved = Object.fromEntries(keys.map((k) => [k, g[k]]));
  const list = { children: [], offsetLeft: 0, offsetWidth: 800 };
  Object.defineProperty(list, "offsetHeight", { get: () => list.children.reduce((s, r) => s + r.offsetHeight + GAP, PAD_TOP) });
  const scroller = { clientWidth: 800, offsetHeight: 900, prepend() {} };
  let rafs = []; let mo = null; let ro = null;
  const fake = {
    requestAnimationFrame: (f) => { rafs.push(f); return rafs.length; },
    getComputedStyle: () => ({ paddingLeft: "20", paddingRight: "20" }),
    addEventListener: () => {},
    MutationObserver: class { constructor(cb) { mo = cb; } observe() {} },
    ResizeObserver: class {
      constructor(cb) { this.cb = cb; this.obs = new Map(); ro = this; } // target -> last reported height (-1 = new)
      observe(t) { this.obs.set(t, -1); } unobserve(t) { this.obs.delete(t); }
      active() { return [...this.obs].filter(([t, last]) => t.offsetHeight !== last); }
    },
  };
  const run = (fn) => { Object.assign(g, fake); try { return fn(); } finally { Object.assign(g, saved); } };
  const place = (r) => { r.list = list; return r; };
  list.children.push(...rows.map(place));
  const bd = run(() => createChatBackdrop({ scroller, list, doc: { createElement: () => ({ className: "", id: "", hidden: false, style: { setProperty() {} }, setAttribute() {} }) }, options: () => ({ feather: 40 }) }));
  const painted = [];
  const frame = () => run(() => {
    const cbs = rafs; rafs = []; for (const f of cbs) f(); // 1. animation frame callbacks
    for (const r of list.children) r.fresh = false; // 2. layout: on-screen content-visibility rows get their real size
    for (let i = 0; i < 8; i++) { const act = ro?.active() || []; if (!act.length) break; for (const [t] of act) ro.obs.set(t, t.offsetHeight); ro.cb(act.map(([target]) => ({ target }))); } // 3.
    const s = bd.el.style; painted.push(bd.el.hidden ? null : parseFloat(s.top) + parseFloat(s.height)); // 4. paint
    return painted.at(-1);
  });
  // renderChat(): DOM change in a task, then the MutationObserver microtask
  const render = (fn) => { const before = [...list.children]; fn(list.children); list.children.forEach(place);
    const added = list.children.filter((r) => !before.includes(r)); const removed = before.filter((r) => !list.children.includes(r));
    run(() => mo?.([{ addedNodes: added, removedNodes: removed }])); };
  frame(); frame();
  return { list, frame, render, painted, el: bd.el };
}
// the column bottom from REAL (final layout) heights only: anchor bottom + fixed pad + bottom fade tail
const trueBottom = (z) => { let y = PAD_TOP; for (const r of z.list.children) { if (r === z) return y + r.realH + BACKDROP_BOTTOM_PAD_PX + BACKDROP_TAIL_PX; y += r.realH + GAP; } return null; };

describe("v1.3.25 backdrop: never paints from a content-visibility placeholder size", () => {
  test("THE BUG: live bee card replaced every ~200 ms while Queen thinks -> every painted frame has the true bottom edge", () => {
    const h = mountFrames([userMsg("Fix the login bug", 46), liveBee(1, 64), typing()]);
    assert.equal(h.painted.at(-1), trueBottom(h.list.children[1]), "settled start");
    for (let s = 2; s <= 8; s++) {
      h.render((kids) => { kids[1] = liveBee(s, 64); }); // renderChat(): sig changed -> list.children[i].replaceWith(nextEl)
      const want = trueBottom(h.list.children[1]);
      for (let f = 0; f < 3; f++) assert.equal(h.frame(), want, `bee tick ${s}, frame ${f}: column edge jumped (placeholder ${CV_PLACEHOLDER_PX}px read)`);
    }
  });
  test("send: user message + thinking line appended in one render -> first painted frame already correct", () => {
    const h = mountFrames([userMsg("Hi", 46), queenMsg("Hello! How can I help?", 72)]);
    h.render((kids) => { kids.push(userMsg("Fix the login bug please", 46), typing()); });
    const want = trueBottom(h.list.children[2]);
    assert.equal(h.frame(), want, "first frame after send");
    assert.equal(h.frame(), want, "and it stays put");
  });
  test("a row ABOVE the anchor is replaced (message_meta) -> anchor top uses real heights in the same frame", () => {
    const h = mountFrames([userMsg("Fix it", 46), queenMsg("On it. Spawning a bee.", 72), liveBee(3, 64), typing()]);
    h.render((kids) => { kids[1] = queenMsg("On it. Spawning a bee.", 72); });
    assert.equal(h.frame(), trueBottom(h.list.children[2]));
  });
  test("guard: the column is measured in the ResizeObserver callback (post-layout), never straight from a rAF", () => {
    const src = readFileSync(new URL("../web/chat_backdrop.js", import.meta.url), "utf8");
    assert.ok(/new ResizeObserver\(measure\)/.test(src), "RO callback measures directly");
    assert.ok(!/new ResizeObserver\(\(\) => sync\(\)\)/.test(src), "RO must not defer the measure to the next rAF");
    const css = readFileSync(new URL("../web/styles.css", import.meta.url), "utf8");
    assert.match(css, /\.msg, \.sp-msg \{ content-visibility: auto; contain-intrinsic-size: auto 120px;/, "placeholder rule this test models");
  });
});
