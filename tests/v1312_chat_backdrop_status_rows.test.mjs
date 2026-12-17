// v1.3.17 chat reading backdrop: the live status rows under the newest message must sit INSIDE the shading.
// Symptom: over a bright wallpaper the dark column stopped at the last reply's footer, leaving the live bee row
// ("Claude Opus · 05:01 >") and "Queen is thinking · 5m 29s · Writing the reply" on raw wallpaper, nearly unreadable.
// Root cause: chat_backdrop.js ended the column at the last READING message only. Rule now: real text STARTS the column,
// every visible status row below it EXTENDS it. Pure fake-DOM tests (no browser).
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isShadedRow, createChatBackdrop, BACKDROP_TAIL_PX, BACKDROP_BOTTOM_PAD_PX } from "../web/chat_backdrop.js";

// ---- tiny fake DOM: tag, classes, attrs, children, text, offset geometry; selectors: tag / .a.b / [attr] / "A B" / ","
function E(tag, { cls = "", attrs = {}, text = "", h = 20, top = 0 } = {}, kids = []) {
  const n = { tagName: tag.toUpperCase(), classes: new Set(cls.split(/\s+/).filter(Boolean)), attrs, children: kids, ownText: text, offsetHeight: h, offsetTop: top, parent: null };
  for (const k of kids) k.parent = n;
  n.classList = { contains: (c) => n.classes.has(c) };
  n.hasAttribute = (a) => a in n.attrs;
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

// the real row shapes app.js renders into #chatList / .cp-list
const userMsg = (t, o) => E("div", { cls: "msg user", ...o }, [E("div", { cls: "msg-body msg-bubble" }, [E("p", { text: t })])]);
const queenMsg = (t, o) => E("div", { cls: "msg queen", ...o }, [E("div", { cls: "msg-body" }, t ? [E("p", { text: t })] : []), E("div", { cls: "msg-foot" }, [E("span", { text: "Queen Bee · Fast Coordinator" })])]);
const typing = (o) => E("div", { cls: "typing", attrs: { "data-typing": "" }, ...o }, [E("span", { cls: "typing-label", text: "Queen is thinking" }), E("span", { cls: "typing-time", text: "5m 29s" }), E("span", { cls: "typing-act", text: "Writing the reply" })]);
const liveBee = (o) => E("div", { cls: "msg", ...o }, [E("div"), E("div", { cls: "wcard collapsed" }, [E("div", { cls: "wcard-h", text: "Claude Opus · 05:01" })])]);
const permRow = (o) => E("div", { cls: "msg perm-row", ...o }, [E("section", { cls: "perm-card", text: "Allow Bash?" })]);
const cpRow = (o) => E("div", { cls: "msg queen cp-row", ...o }, [E("button", { text: "View turn diff" })]);
const spMsg = (role, t, o) => E("div", { cls: `sp-msg ${role}`, ...o }, [E("div", { cls: "msg-body" }, [E("p", { text: t })])]);

describe("v1.3.17 backdrop: live status rows below the newest text are shaded", () => {
  // createChatBackdrop end to end over a fake scroller / list (manual rAF flush)
  const mount = (kids) => {
    const g = globalThis; const saved = { raf: g.requestAnimationFrame, gcs: g.getComputedStyle, ael: g.addEventListener };
    const q = []; g.requestAnimationFrame = (f) => { q.push(f); return q.length; }; g.getComputedStyle = () => ({ paddingLeft: "20", paddingRight: "20" }); g.addEventListener = () => {};
    const styleOf = () => { const s = { props: {} }; s.setProperty = (k, v) => { s.props[k] = v; }; return s; };
    const doc = { createElement: () => ({ className: "", id: "", hidden: false, style: styleOf(), setAttribute() {} }) };
    const list = { children: kids, offsetLeft: 0, offsetWidth: 800 };
    const scroller = { clientWidth: 800, prepend(el) { this.scrim = el; } };
    try { const bd = createChatBackdrop({ scroller, list, doc, options: () => ({ feather: 40 }) }); while (q.length) q.shift()(); return bd.el; }
    finally { g.requestAnimationFrame = saved.raf; g.getComputedStyle = saved.gcs; g.addEventListener = saved.ael; }
  };
  const bottom = (el) => parseFloat(el.style.top) + parseFloat(el.style.height);
  const PAD = BACKDROP_BOTTOM_PAD_PX + BACKDROP_TAIL_PX; // v1.3.24: fixed pad below the last real row (thinking line never measured)


  test("the screenshot case: bee row + thinking line under the reply sit inside the column", () => {
    const el = mount([userMsg("Q", { top: 40, h: 40 }), queenMsg("Answer", { top: 120, h: 80 }), liveBee({ top: 214, h: 30 }), typing({ top: 260, h: 22 })]);
    assert.equal(el.hidden, false);
    assert.equal(bottom(el), 244 + PAD, "ends a fixed pad past the bee row (244), covering the thinking line (282)");
    assert.ok(bottom(el) - BACKDROP_TAIL_PX * 2 >= 282, "fully opaque past the thinking line");
  });
  test("pill / permission rows under the reply are covered too", () => {
    const el = mount([queenMsg("Answer", { top: 40, h: 80 }), cpRow({ top: 130, h: 30 }), permRow({ top: 170, h: 60 })]);
    assert.equal(bottom(el), 230 + PAD);
  });
  test("split chat panes (.sp-msg + shared thinking row) behave the same", () => {
    const el = mount([spMsg("user", "Hi", { top: 10, h: 40 }), spMsg("queen", "Reply", { top: 60, h: 60 }), typing({ top: 130, h: 22 })]);
    assert.equal(bottom(el), 120 + PAD);
  });
  test("status rows alone still never start a column (no empty dark box before real text)", () => {
    assert.equal(mount([typing({ top: 40, h: 22 })]).hidden, true);
    assert.equal(mount([liveBee({ top: 40, h: 44 }), typing({ top: 90, h: 22 })]).hidden, true);
  });
  test("the column still starts at the first real text, not a status row above it", () => {
    const el = mount([permRow({ top: 10, h: 30 }), userMsg("Q", { top: 60, h: 40 }), typing({ top: 110, h: 22 })]);
    assert.equal(parseFloat(el.style.top), 20);
    assert.equal(bottom(el), 100 + PAD);
  });
  test("hidden rows, the empty-chat hint and blank rows never stretch it", () => {
    assert.equal(isShadedRow(typing({ h: 0 })), false, "collapsed thinking row");
    assert.equal(isShadedRow(E("div", { cls: "empty", text: "Ask Queen Bee anything" })), false);
    assert.equal(isShadedRow(E("div", { cls: "msg", text: "   " })), false);
    assert.equal(isShadedRow(null), false);
    const el = mount([queenMsg("Answer", { top: 40, h: 80 }), typing({ top: 130, h: 0 })]);
    assert.equal(bottom(el), 120 + PAD);
  });
});

describe("v1.3.17 backdrop: source guards", () => {
  test("start = first reading message, end = last shaded row after it (v1.3.24: the thinking line is never measured)", () => {
    const src = readFileSync(new URL("../web/chat_backdrop.js", import.meta.url), "utf8");
    assert.match(src, /rows\.findIndex\(isReadingMessage\)/);
    assert.match(src, /\.filter\(\(r\) => !isThinkingRow\(r\)\)/);
    assert.match(src, /filter\(isShadedRow\)\.pop\(\)/);
    assert.match(src, /columnBottom\(/);
  });
  test("thinking row + bee cards are rendered inside the measured #chatList", () => {
    const app = readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
    assert.match(app, /createChatBackdrop\(\{ scroller: chatScroll, list: \$\("#chatList"\)/);
    assert.match(app, /class="typing" data-typing/);
  });
});
