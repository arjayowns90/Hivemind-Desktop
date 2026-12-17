// v1.3.24 chat reading backdrop: the shading is COMPLETELY decoupled from the "Queen Bee is thinking" line.
// Symptom: the backing shadow flickered / jumped every time the thinking line appeared, hid, or moved.
// Root cause (v1.3.22): columnBottom() took the thinking row's presence + offsetTop as input, so the column's bottom edge
// moved whenever that row toggled. Rule now: bottom = last real row (message / bee card) + fixed BACKDROP_BOTTOM_PAD_PX,
// and the thinking row is never measured. Pure fake-DOM tests (no browser).
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { columnBottom, isThinkingRow, onlyThinkingChange, createChatBackdrop, BACKDROP_TAIL_PX, BACKDROP_BOTTOM_PAD_PX } from "../web/chat_backdrop.js";
import * as mod from "../web/chat_backdrop.js";

function E(tag, { cls = "", attrs = {}, text = "", h = 20, top = 0 } = {}, kids = []) {
  const n = { tagName: tag.toUpperCase(), classes: new Set(cls.split(/\s+/).filter(Boolean)), attrs, children: kids, ownText: text, offsetHeight: h, offsetTop: top };
  n.classList = { contains: (c) => n.classes.has(c) };
  n.hasAttribute = (a) => a in n.attrs;
  Object.defineProperty(n, "textContent", { configurable: true, get: () => n.ownText + n.children.map((k) => k.textContent).join("") });
  const all = (x) => x.children.flatMap((k) => [k, ...all(k)]);
  const one = (d, s) => { const a = s.match(/^\[([\w-]+)\]$/); if (a) return a[1] in d.attrs; const [t, ...c] = s.split("."); return (!t || d.tagName === t.toUpperCase()) && c.every((k) => d.classes.has(k)); };
  n.querySelectorAll = (sel) => all(n).filter((d) => sel.split(",").some((s) => one(d, s.trim().split(/\s+/).pop())));
  n.querySelector = (sel) => n.querySelectorAll(sel)[0] || null;
  return n;
}
const queenMsg = (t, o) => E("div", { cls: "msg queen", ...o }, [E("div", { cls: "msg-body" }, [E("p", { text: t })])]);
const liveBee = (o) => E("div", { cls: "msg", ...o }, [E("div"), E("div", { cls: "wcard collapsed" }, [E("div", { cls: "wcard-h", text: "Claude Opus · 05:01" })])]);
// a thinking row that THROWS if anything reads its geometry: proves the column never measures it
const typing = (o = {}) => { const n = E("div", { cls: "typing", attrs: { "data-typing": "" } }, [E("span", { cls: "typing-label", text: "Queen Bee is thinking" })]);
  for (const k of ["offsetTop", "offsetHeight", "getBoundingClientRect", "textContent"]) Object.defineProperty(n, k, { configurable: true, get() { if (o.strict !== false) throw new Error(`thinking row ${k} read`); return 0; } });
  return n; };

// live harness: mutable list children, captured MutationObserver / ResizeObserver callbacks, manual frame flush
// (rAF callbacks, then the ResizeObserver notifications queued by observe(): v1.3.25 measures there), style-write count
const harness = (kids) => {
  const g = globalThis; const saved = { raf: g.requestAnimationFrame, gcs: g.getComputedStyle, ael: g.addEventListener, mo: g.MutationObserver, ro: g.ResizeObserver };
  const q = []; let mo = null; let writes = 0; let roCb = null; let roDue = 0;
  g.requestAnimationFrame = (f) => { q.push(f); return q.length; }; g.getComputedStyle = () => ({ paddingLeft: "20", paddingRight: "20" }); g.addEventListener = () => {};
  g.MutationObserver = class { constructor(cb) { mo = cb; } observe() {} };
  g.ResizeObserver = class { constructor(cb) { roCb = cb; } observe() { roDue++; } unobserve() {} };
  const style = new Proxy({ setProperty() {} }, { set(t, k, v) { if (t[k] !== v) writes++; t[k] = v; return true; } });
  const doc = { createElement: () => ({ className: "", id: "", hidden: false, style, setAttribute() {} }) };
  const list = { children: kids, offsetLeft: 0, offsetWidth: 800 };
  const scroller = { clientWidth: 800, prepend() {} };
  const restore = () => { Object.assign(g, { requestAnimationFrame: saved.raf, getComputedStyle: saved.gcs, addEventListener: saved.ael, MutationObserver: saved.mo, ResizeObserver: saved.ro }); };
  const fake = { requestAnimationFrame: g.requestAnimationFrame, getComputedStyle: g.getComputedStyle, addEventListener: g.addEventListener, MutationObserver: g.MutationObserver, ResizeObserver: g.ResizeObserver };
  const run = (fn) => { Object.assign(g, fake); try { return fn(); } finally { restore(); } }; // fakes only while the column code runs
  const drain = () => { while (q.length || roDue) { while (q.length) q.shift()(); if (roDue) { roDue = 0; roCb?.([]); } } };
  try {
    const bd = createChatBackdrop({ scroller, list, doc, options: () => ({ feather: 40 }) });
    drain();
    return { el: bd.el, list, pending: () => q.length + roDue, writes: () => writes,
      mutate: (recs) => run(() => mo?.(recs)), sync: () => run(() => { bd.sync(); drain(); }), flush: () => run(drain) };
  } finally { restore(); }
};
const bottom = (el) => parseFloat(el.style.top) + parseFloat(el.style.height);
const box = (el) => JSON.stringify([el.hidden, el.style.top, el.style.left, el.style.width, el.style.height]);

describe("v1.3.24 backdrop: completely decoupled from the thinking line", () => {
  test("fixed static pad below the last message clears the thinking line's slot", () => {
    const h = harness([queenMsg("Answer", { top: 40, h: 80 })]);
    assert.equal(bottom(h.el), 120 + BACKDROP_BOTTOM_PAD_PX + BACKDROP_TAIL_PX);
    assert.ok(BACKDROP_BOTTOM_PAD_PX - BACKDROP_TAIL_PX >= 26 + 22, "opaque area still covers largest row gap (26) + thinking line (22)");
  });
  test("fixed static pad below the last bee card", () => {
    const h = harness([queenMsg("Answer", { top: 40, h: 80 }), liveBee({ top: 134, h: 30 })]);
    assert.equal(bottom(h.el), 164 + BACKDROP_BOTTOM_PAD_PX + BACKDROP_TAIL_PX);
  });
  test("THE BUG: show / hide / move the thinking line -> identical box, zero style writes, no re-measure", () => {
    const kids = [queenMsg("Answer", { top: 40, h: 80 }), liveBee({ top: 134, h: 30 })];
    const h = harness(kids); const before = box(h.el); const w0 = h.writes();
    const think = typing();
    for (const top of [180, 400, 9000]) {
      kids.push(think); h.mutate([{ addedNodes: [think], removedNodes: [] }]);
      assert.equal(h.pending(), 0, "adding the thinking line schedules no measure");
      h.sync(); assert.equal(box(h.el), before, `shown at ${top}`); // a forced measure (resize) never reads it either (strict getters)
      kids.pop(); h.mutate([{ addedNodes: [], removedNodes: [think] }]);
      assert.equal(h.pending(), 0, "removing it schedules no measure");
      h.sync(); assert.equal(box(h.el), before, "hidden");
    }
    assert.equal(h.writes(), w0, "no style write at all while the thinking line toggles");
  });
  test("a tall / stale thinking row box never touches the column", () => {
    const h = harness([queenMsg("Answer", { top: 40, h: 80 }), typing()]);
    assert.equal(bottom(h.el), 120 + BACKDROP_BOTTOM_PAD_PX + BACKDROP_TAIL_PX);
  });
  test("the column still moves when real content grows or a new message lands", () => {
    const m = queenMsg("Answer", { top: 40, h: 80 }); const kids = [m, typing()];
    const h = harness(kids); const b0 = bottom(h.el);
    m.offsetHeight = 200; h.sync(); assert.equal(bottom(h.el), b0 + 120, "streaming reply grew");
    const n = queenMsg("Next", { top: 260, h: 40 }); kids.splice(1, 0, n);
    h.mutate([{ addedNodes: [n], removedNodes: [] }]); assert.equal(h.pending(), 1, "real message schedules a measure");
    h.flush(); assert.equal(bottom(h.el), 300 + BACKDROP_BOTTOM_PAD_PX + BACKDROP_TAIL_PX);
  });
  test("empty chat with only the thinking line: no column at all", () => {
    assert.equal(harness([typing()]).el.hidden, true);
  });
  test("pure rules: columnBottom takes no thinking input; onlyThinkingChange", () => {
    assert.equal(columnBottom(null), null);
    assert.equal(columnBottom({ bottom: 100 }), 100 + BACKDROP_BOTTOM_PAD_PX);
    assert.equal(columnBottom.length, 1);
    assert.equal(isThinkingRow(typing({ strict: false })), true);
    assert.equal(isThinkingRow(queenMsg("x")), false);
    assert.equal(onlyThinkingChange([{ addedNodes: [typing({ strict: false })], removedNodes: [] }]), true);
    assert.equal(onlyThinkingChange([{ addedNodes: [typing({ strict: false }), queenMsg("x")], removedNodes: [] }]), false);
  });
  test("guard: no thinking-line geometry in the column code, old offset constants gone", () => {
    const src = readFileSync(new URL("../web/chat_backdrop.js", import.meta.url), "utf8");
    assert.doesNotMatch(src, /think\.offset|THINKING_LINE_PX|THINKING_GAP_MAX_PX/);
    assert.equal("THINKING_LINE_PX" in mod, false);
    assert.match(src, /columnBottom\(\{ bottom: z\.offsetTop \+ z\.offsetHeight \}\)/);
    assert.match(src, /if \(!onlyThinkingChange\(recs\)\) sync\(\)/);
  });
});
