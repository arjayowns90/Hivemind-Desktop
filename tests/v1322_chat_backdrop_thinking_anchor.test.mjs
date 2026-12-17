// v1.3.22 chat reading backdrop: the shading must never run far below the "Queen Bee is thinking" line into empty space.
// Root cause: the column's bottom edge was the thinking row's own box (offsetTop + offsetHeight), so any extra / stale
// height on that row dragged the shading down with it. Rule now: anchor to the last real row ABOVE the thinking line,
// and a visible thinking line adds only a fixed one-line offset from its top edge (capped). Pure fake-DOM tests.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { columnBottom, isThinkingRow, createChatBackdrop, BACKDROP_TAIL_PX, THINKING_LINE_PX, THINKING_GAP_MAX_PX } from "../web/chat_backdrop.js";

function E(tag, { cls = "", attrs = {}, text = "", h = 20, top = 0 } = {}, kids = []) {
  const n = { tagName: tag.toUpperCase(), classes: new Set(cls.split(/\s+/).filter(Boolean)), attrs, children: kids, ownText: text, offsetHeight: h, offsetTop: top };
  n.classList = { contains: (c) => n.classes.has(c) };
  n.hasAttribute = (a) => a in n.attrs;
  Object.defineProperty(n, "textContent", { get: () => n.ownText + n.children.map((k) => k.textContent).join("") });
  const all = (x) => x.children.flatMap((k) => [k, ...all(k)]);
  const one = (d, s) => { const a = s.match(/^\[([\w-]+)\]$/); if (a) return a[1] in d.attrs; const [t, ...c] = s.split("."); return (!t || d.tagName === t.toUpperCase()) && c.every((k) => d.classes.has(k)); };
  n.querySelectorAll = (sel) => all(n).filter((d) => sel.split(",").some((s) => one(d, s.trim().split(/\s+/).pop())));
  n.querySelector = (sel) => n.querySelectorAll(sel)[0] || null;
  return n;
}
const queenMsg = (t, o) => E("div", { cls: "msg queen", ...o }, [E("div", { cls: "msg-body" }, [E("p", { text: t })])]);
const liveBee = (o) => E("div", { cls: "msg", ...o }, [E("div"), E("div", { cls: "wcard collapsed" }, [E("div", { cls: "wcard-h", text: "Claude Opus · 05:01" })])]);
const typing = (o) => E("div", { cls: "typing", attrs: { "data-typing": "" }, ...o }, [E("span", { cls: "typing-label", text: "Queen Bee is thinking" })]);

const mount = (kids) => {
  const g = globalThis; const saved = { raf: g.requestAnimationFrame, gcs: g.getComputedStyle, ael: g.addEventListener };
  const q = []; g.requestAnimationFrame = (f) => { q.push(f); return q.length; }; g.getComputedStyle = () => ({ paddingLeft: "20", paddingRight: "20" }); g.addEventListener = () => {};
  const styleOf = () => { const s = {}; s.setProperty = () => {}; return s; };
  const doc = { createElement: () => ({ className: "", id: "", hidden: false, style: styleOf(), setAttribute() {} }) };
  const list = { children: kids, offsetLeft: 0, offsetWidth: 800 };
  const scroller = { clientWidth: 800, prepend() {} };
  try { const bd = createChatBackdrop({ scroller, list, doc, options: () => ({ feather: 40 }) }); while (q.length) q.shift()(); return bd.el; }
  finally { g.requestAnimationFrame = saved.raf; g.getComputedStyle = saved.gcs; g.addEventListener = saved.ael; }
};
const bottom = (el) => parseFloat(el.style.top) + parseFloat(el.style.height);

describe("v1.3.22 backdrop: bottom edge anchored above the thinking line", () => {
  test("THE BUG: a tall / stale thinking row box never stretches the column into empty space", () => {
    const el = mount([queenMsg("Answer", { top: 40, h: 80 }), typing({ top: 142, h: 400 })]);
    assert.equal(bottom(el), 142 + THINKING_LINE_PX + BACKDROP_TAIL_PX, "ends one line past the thinking text, not 400 px below");
  });
  test("normal thinking line: column ends just past it (fixed one-line offset)", () => {
    const el = mount([queenMsg("Answer", { top: 40, h: 80 }), liveBee({ top: 142, h: 30 }), typing({ top: 194, h: 22 })]);
    assert.equal(bottom(el), 194 + THINKING_LINE_PX + BACKDROP_TAIL_PX);
  });
  test("a thinking row placed oddly far below the last real row is capped right under it", () => {
    const el = mount([queenMsg("Answer", { top: 40, h: 80 }), typing({ top: 900, h: 22 })]);
    assert.equal(bottom(el), 120 + THINKING_GAP_MAX_PX + THINKING_LINE_PX + BACKDROP_TAIL_PX);
  });
  test("no thinking line (or a collapsed one): column ends at the last real row", () => {
    assert.equal(bottom(mount([queenMsg("Answer", { top: 40, h: 80 })])), 120 + BACKDROP_TAIL_PX);
    assert.equal(bottom(mount([queenMsg("Answer", { top: 40, h: 80 }), typing({ top: 142, h: 0 })])), 120 + BACKDROP_TAIL_PX);
  });
  test("empty chat with only the thinking line: no column at all", () => {
    assert.equal(mount([typing({ top: 40, h: 22 })]).hidden, true);
  });
  test("columnBottom pure rules", () => {
    assert.equal(columnBottom(null, { top: 10 }), null);
    assert.equal(columnBottom({ bottom: 100 }, null), 100);
    assert.equal(columnBottom({ bottom: 100 }, { top: 116 }), 116 + THINKING_LINE_PX);
    assert.equal(columnBottom({ bottom: 100 }, { top: 5000 }), 100 + THINKING_GAP_MAX_PX + THINKING_LINE_PX);
    assert.equal(columnBottom({ bottom: 100 }, { top: 20 }), 100, "a thinking line above the anchor never moves the edge");
    assert.equal(isThinkingRow(typing()), true);
    assert.equal(isThinkingRow(queenMsg("x")), false);
  });
  test("guard: the column never reads the thinking row's height", () => {
    const src = readFileSync(new URL("../web/chat_backdrop.js", import.meta.url), "utf8");
    assert.doesNotMatch(src, /think\.offsetHeight/);
    assert.match(src, /columnBottom\(\{ bottom: z\.offsetTop \+ z\.offsetHeight \}, think && \{ top: think\.offsetTop \}\)/);
  });
});
