// v1.3.10 chat reading backdrop: the soft dark column behind the chat text must track ONLY real message text.
// Symptom 1: the column hung below the newest text as an empty dark box (it ran a 28 px tail past the last list child).
// Symptom 2: "Queen Bee is thinking", running / finished bee cards, diff-pill / permission / choice rows and tool-step
// cards started or stretched the column before any real text existed.
// Pure fake-DOM tests (no browser), covering the main chat (.msg) and split chat panes / side preview (.sp-msg).
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isReadingMessage, backdropBox, createChatBackdrop, BACKDROP_TAIL_PX, BACKDROP_BOTTOM_PAD_PX, BACKDROP_STATUS_ROWS } from "../web/chat_backdrop.js";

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

// ---- the real row shapes app.js renders into #chatList / .cp-list
const userMsg = (t, o) => E("div", { cls: "msg user", attrs: { "data-mi": "0" }, ...o }, [E("div", { cls: "msg-body msg-bubble" }, [E("p", { text: t })])]);
const queenMsg = (t, o, extra = []) => E("div", { cls: "msg queen", attrs: { "data-mi": "1" }, ...o }, [
  E("div", { cls: "msg-body" }, [...extra, ...(t ? [E("p", { text: t })] : [])]),
  E("div", { cls: "msg-foot" }, [E("span", { cls: "mf-who queen", text: "Queen Bee · Fable 5.2" }, [E("img", { cls: "cli-ico" })])]),
]);
const typing = (o) => E("div", { cls: "typing", attrs: { "data-typing": "" }, ...o }, [E("span", { cls: "typing-label", text: "Queen Bee is thinking" }), E("span", { cls: "typing-time", text: "00:29" })]);
const liveBee = (o) => E("div", { cls: "msg", ...o }, [E("div"), E("div", { cls: "wcard collapsed" }, [E("div", { cls: "wcard-h", text: "Background panning Claude Opus · 00:29" }), E("div", { cls: "wcard-b", text: "working…" })])]);
const doneBee = (o) => E("div", { cls: "msg", attrs: { "data-mi": "2" }, ...o }, [E("div"), E("div", { cls: "wcard" }, [E("div", { cls: "wcard-b", text: "Result text" })])]);
const cpRow = (o) => E("div", { cls: "msg queen cp-row", attrs: { "data-mi": "1" }, ...o }, [E("button", { text: "View turn diff" })]);
const permRow = (o) => E("div", { cls: "msg perm-row", ...o }, [E("section", { cls: "perm-card", text: "Allow Bash?" })]);
const choiceRow = (o) => E("div", { cls: "msg choice-row", ...o }, [E("div", { cls: "choice-status", text: "1 question" })]);
const approval = (o) => E("section", { cls: "approval-card", ...o }, [E("strong", { text: "Review planned work" })]);
const stepsOnly = (o) => queenMsg("", o, [E("details", { cls: "msg-steps", text: "Worked for 29s · Ran 3 tools" })]);
const stepCardOnly = (o) => queenMsg("", o, [E("section", { cls: "step-card live", text: "Read file · Edit file" })]);
const spMsg = (role, t, o) => E("div", { cls: `sp-msg ${role}`, ...o }, [E("div", { cls: "msg-head", text: role }), E("div", { cls: "msg-body" }, t ? [E("p", { text: t })] : [])]);

describe("v1.3.10 backdrop: status / activity rows never count as reading text (symptom 2)", () => {
  test("thinking row, live + finished bee cards, pill / permission / choice rows, approval card -> ignored", () => {
    for (const [name, row] of Object.entries({ typing: typing(), liveBee: liveBee(), doneBee: doneBee(), cpRow: cpRow(), permRow: permRow(), choiceRow: choiceRow(), approval: approval() }))
      assert.equal(isReadingMessage(row), false, name);
  });
  test("a reply with no text yet (only its steps bar / tool-step card / footer icon) waits", () => {
    assert.equal(isReadingMessage(queenMsg("")), false, "empty body + footer <img> badge");
    assert.equal(isReadingMessage(stepsOnly()), false, "Worked for… bar only");
    assert.equal(isReadingMessage(stepCardOnly()), false, "tool-step checklist only");
    assert.equal(isReadingMessage(queenMsg("   ")), false, "whitespace only");
  });
  test("real text, an image tile, an inline chart and the Edit & Resend box count", () => {
    assert.equal(isReadingMessage(userMsg("Hello")), true);
    assert.equal(isReadingMessage(queenMsg("Answer")), true);
    assert.equal(isReadingMessage(queenMsg("Answer", {}, [E("details", { cls: "msg-steps", text: "Worked 3s" })])), true);
    const tiles = E("div", { cls: "msg user" }, [E("div", { cls: "att-tiles" }, [E("img", { cls: "att-img att-tile" })]), E("div", { cls: "msg-body msg-bubble" })]);
    assert.equal(isReadingMessage(tiles), true, "image-only user message");
    assert.equal(isReadingMessage(queenMsg("", {}, [E("figure", { cls: "viz" })])), true, "inline chart");
    assert.equal(isReadingMessage(E("div", { cls: "msg user editing" }, [E("form", { cls: "msg-edit-form" })])), true);
  });
  test("hidden / collapsed rows and non-message nodes never count", () => {
    assert.equal(isReadingMessage(userMsg("Hi", { h: 0 })), false);
    assert.equal(isReadingMessage(E("div", { cls: "empty", text: "Ask Queen Bee anything" })), false);
    assert.equal(isReadingMessage(null), false);
  });
  test("split chat panes / side preview (.sp-msg): text counts, the shared thinking row does not", () => {
    assert.equal(isReadingMessage(spMsg("user", "Hi")), true);
    assert.equal(isReadingMessage(spMsg("queen", "Reply")), true);
    assert.equal(isReadingMessage(spMsg("queen", "")), false, "header name alone is not text");
    assert.equal(isReadingMessage(typing()), false);
  });
  test("every status class the renderers emit is on the list", () => {
    const app = readFileSync(new URL("../web/app.js", import.meta.url), "utf8") + readFileSync(new URL("../web/render_utils.js", import.meta.url), "utf8");
    for (const k of BACKDROP_STATUS_ROWS.filter((x) => x !== "empty")) assert.ok(app.includes(k), `${k} still rendered`);
    assert.match(app, /class="typing" data-typing/); assert.match(app, /class="wcard/);
  });
});

describe("v1.3.10 backdrop: the column ends at the newest real text (symptom 1)", () => {
  test("the fade is centred on the last text edge: tail = half the bottom fade, small and fixed", () => {
    const b = backdropBox({ first: { top: 20 }, last: { bottom: 500 }, textL: 200, textR: 900, width: 1100, feather: 40 });
    assert.equal(BACKDROP_TAIL_PX, 12);
    assert.equal(b.top + b.height - 500, BACKDROP_TAIL_PX, "only the soft fade passes the text");
    assert.equal(b.fadeB, BACKDROP_TAIL_PX * 2, "half the fade inside the text, half outside");
    const thin = backdropBox({ first: { top: 20 }, last: { bottom: 500 }, textL: 200, textR: 900, width: 1100, feather: 10 });
    assert.equal(thin.top + thin.height - 500, 5); assert.equal(thin.fadeB, 10);
  });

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

  test("main chat: with nothing below it, the column ends at the reply's text edge", () => {
    const el = mount([userMsg("Q", { top: 40, h: 40 }), queenMsg("Answer", { top: 120, h: 80 })]);
    assert.equal(el.hidden, false);
    assert.equal(bottom(el), 200 + BACKDROP_BOTTOM_PAD_PX + BACKDROP_TAIL_PX, "v1.3.24: fixed pad below the last row");
    // v1.3.17: live status rows BELOW real text now extend it (tests/v1312_chat_backdrop_status_rows.test.mjs)
  });
  test("main chat: only status rows (thinking, bee, empty reply) -> no column at all until real text lands", () => {
    assert.equal(mount([typing({ top: 40, h: 22 })]).hidden, true, "thinking alone");
    assert.equal(mount([liveBee({ top: 40, h: 44 }), typing({ top: 90, h: 22 })]).hidden, true, "running bee + thinking");
    assert.equal(mount([stepsOnly({ top: 40, h: 30 }), permRow({ top: 80, h: 60 })]).hidden, true, "steps-only reply + permission row");
  });
  test("main chat: a status row ABOVE the first text never starts the column early", () => {
    const el = mount([choiceRow({ top: 10, h: 30 }), userMsg("Q", { top: 60, h: 40 })]);
    assert.equal(parseFloat(el.style.top), 60 - 40, "starts one feather above the first real message (60), not the choice row (10)");
  });
  test("split chat pane markup (.sp-msg + shared typing row) sizes the same way", () => {
    const el = mount([spMsg("user", "Hi", { top: 10, h: 40 }), spMsg("queen", "Reply", { top: 60, h: 60 }), typing({ top: 130, h: 22 })]);
    assert.equal(bottom(el), 120 + BACKDROP_BOTTOM_PAD_PX + BACKDROP_TAIL_PX, "v1.3.24: fixed pad under the reply covers the thinking row");
  });
});

describe("v1.3.10 backdrop: GPU design rules", () => {
  test("scrim CSS adds no backdrop-filter / will-change / box-shadow layer", () => {
    const css = readFileSync(new URL("../web/styles.css", import.meta.url), "utf8");
    const rules = css.split("}").filter((r) => /\.chat-scrim/.test(r));
    assert.ok(rules.length >= 2);
    for (const r of rules) assert.doesNotMatch(r, /backdrop-filter|will-change|box-shadow/);
  });
  test("main chat measures through isReadingMessage (one shared filter)", () => {
    const src = readFileSync(new URL("../web/chat_backdrop.js", import.meta.url), "utf8");
    assert.match(src, /rows\.findIndex\(isReadingMessage\)/);
  });
});
