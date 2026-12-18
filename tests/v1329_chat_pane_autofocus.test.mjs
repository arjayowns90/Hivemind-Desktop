// v1.3.29 regression guard: click-anywhere-to-focus on the Chat pane.
// A plain click on empty space / plain message text puts the caret in the chat box with preventScroll: true (draft kept);
// links, buttons, inputs, the history-dots rail, text selections, drag-selects, right / modifier clicks and open
// menus never steal focus. Drives the REAL installChatPaneFocus through a tiny fake DOM: pure node, milliseconds.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { installChatPaneFocus, clickDecision, composerUsable } from "../web/chat_pane_focus.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// ---- tiny selector matcher: compound simple selectors (tag #id .class [attr] [attr="v"] :not(...)), comma lists
function matchCompound(el, sel) {
  if (/\s|>/.test(sel.replace(/\[[^\]]*\]/g, "").replace(/:not\([^)]*\)/g, ""))) return false; // descendant combinators: unused here
  let rest = sel;
  const nots = []; rest = rest.replace(/:not\(([^)]*)\)/g, (_, s) => { nots.push(s); return ""; });
  const attrs = []; rest = rest.replace(/\[([\w-]+)(?:="([^"]*)")?\]/g, (_, k, v) => { attrs.push([k, v]); return ""; });
  const ids = []; rest = rest.replace(/#([\w-]+)/g, (_, v) => { ids.push(v); return ""; });
  const cls = []; rest = rest.replace(/\.([\w-]+)/g, (_, v) => { cls.push(v); return ""; });
  const tag = rest.trim();
  if (tag && tag !== "*" && el.tagName.toLowerCase() !== tag) return false;
  if (ids.some((v) => el.id !== v)) return false;
  if (cls.some((v) => !el.classes.has(v))) return false;
  if (attrs.some(([k, v]) => !el.attrs.has(k) || (v !== undefined && el.attrs.get(k) !== v))) return false;
  if (nots.some((s) => matchCompound(el, s))) return false;
  return true;
}
const matches = (el, list) => list.split(/,\s*/).some((s) => matchCompound(el, s.trim()));

function makeDoc() {
  const doc = { all: [], activeElement: null };
  doc.querySelector = (sel) => doc.all.find((el) => el.isConnected && matches(el, sel)) || null;
  return doc;
}
function el(doc, tag, { id = "", cls = "", attrs = {}, parent = null, cursor = "auto" } = {}) {
  const lis = new Map();
  const e = {
    tagName: tag.toUpperCase(), id, classes: new Set(cls.split(/\s+/).filter(Boolean)), attrs: new Map(Object.entries(attrs)),
    parentNode: parent, isConnected: true, disabled: false, readOnly: false, value: "", _cursor: cursor, ownerDocument: doc,
    focusCalls: [],
    get hidden() { return this.attrs.has("hidden"); },
    set hidden(v) { if (v) this.attrs.set("hidden", ""); else this.attrs.delete("hidden"); },
    matches(sel) { return matches(e, sel); },
    closest(sel) { for (let n = e; n; n = n.parentNode) if (matches(n, sel)) return n; return null; },
    contains(n) { for (; n; n = n.parentNode) if (n === e) return true; return false; },
    getClientRects() { for (let n = e; n; n = n.parentNode) if (n.hidden) return []; return [{}]; },
    focus(opts) { e.focusCalls.push(opts); doc.activeElement = e; },
    addEventListener(t, fn, cap) { const k = `${t}:${Boolean(cap)}`; if (!lis.has(k)) lis.set(k, []); lis.get(k).push(fn); },
    removeEventListener(t, fn, cap) { const k = `${t}:${Boolean(cap)}`; lis.set(k, (lis.get(k) || []).filter((f) => f !== fn)); },
    fire(t, ev, cap = false) { for (const fn of lis.get(`${t}:${cap}`) || []) fn(ev); },
  };
  doc.all.push(e);
  return e;
}

/** The real Chat pane shape (index.html #view-chat) + a turn-scrubber rail like turn_scrubber.js mounts. */
function chatEnv({ selection = "" } = {}) {
  const doc = makeDoc();
  const pane = el(doc, "section", { id: "view-chat", cls: "dpanel fill view", attrs: { "data-panel": "chat" } });
  const scroll = el(doc, "div", { id: "chatScroll", cls: "chat-scroll", parent: pane });
  const list = el(doc, "div", { id: "chatList", cls: "chat", parent: scroll });
  const msg = el(doc, "div", { cls: "msg", parent: list });
  const p = el(doc, "p", { parent: msg });
  const link = el(doc, "a", { attrs: { href: "https://example.com" }, parent: p });
  const copyBtn = el(doc, "button", { cls: "copy-btn", parent: msg });
  const copyIcon = el(doc, "span", { parent: copyBtn });
  const editTa = el(doc, "textarea", { cls: "msg-edit-ta", parent: msg });
  const cardHead = el(doc, "div", { cls: "custom-card", parent: msg, cursor: "pointer" });
  const rail = el(doc, "div", { cls: "turn-scrubber", attrs: { "data-edge-guard": "", tabindex: "0" }, parent: pane });
  const dot = el(doc, "button", { cls: "ts-dot", attrs: { tabindex: "-1", "data-ts": "0" }, parent: rail });
  const track = el(doc, "div", { cls: "ts-track", parent: rail });
  const find = el(doc, "div", { id: "chatFind", cls: "chat-find", attrs: { role: "search", hidden: "" }, parent: pane });
  const findInput = el(doc, "input", { attrs: { type: "search" }, parent: find });
  const wrap = el(doc, "div", { id: "composerWrap", cls: "composer-wrap", parent: pane });
  const menu = el(doc, "section", { id: "composerMenu", cls: "composer-menu", attrs: { hidden: "" }, parent: wrap });
  const box = el(doc, "div", { id: "composerBox", cls: "composer", attrs: { "data-voice": "off" }, parent: wrap });
  const composer = el(doc, "textarea", { id: "composer", parent: box });
  composer.value = "half-written draft";
  const outsideBtn = el(doc, "button", { id: "elsewhere" });
  const win = {
    document: doc,
    selection,
    getSelection() { return { toString: () => win.selection }; },
    getComputedStyle: (n) => ({ cursor: n._cursor }),
  };
  let blocked = false;
  const dispose = installChatPaneFocus({ pane, composer, isBlocked: () => blocked, win });
  const click = (target, { x = 100, y = 100, downX = x, downY = y, button = 0, detail = 1, mods = {}, noDown = false } = {}) => {
    if (!noDown) pane.fire("pointerdown", { target, button, clientX: downX, clientY: downY }, true);
    pane.fire("click", { target, button, detail, clientX: x, clientY: y, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, defaultPrevented: false, ...mods });
  };
  return { doc, pane, scroll, list, msg, p, link, copyBtn, copyIcon, editTa, cardHead, rail, dot, track, find, findInput, wrap, menu, box, composer, outsideBtn, win, click, dispose, setBlocked: (v) => { blocked = v; } };
}

describe("v1.3.29 chat pane click-anywhere-to-focus", () => {
  test("clicking empty pane space focuses the chat box with preventScroll: true", () => {
    const env = chatEnv();
    env.click(env.scroll);
    assert.deepEqual(env.composer.focusCalls, [{ preventScroll: true }]);
    assert.equal(env.doc.activeElement, env.composer);
  });

  test("clicking plain message text / composer padding focuses it too, and the draft is never touched", () => {
    for (const k of ["p", "msg", "list", "wrap", "box"]) {
      const env = chatEnv();
      env.click(env[k]);
      assert.deepEqual(env.composer.focusCalls, [{ preventScroll: true }], `click on ${k}`);
      assert.equal(env.composer.value, "half-written draft");
    }
  });

  test("links, buttons (and their icons), inputs, message edit boxes and custom clickables never steal focus", () => {
    for (const k of ["link", "copyBtn", "copyIcon", "editTa", "findInput", "cardHead"]) {
      const env = chatEnv();
      env.find.hidden = false;
      env.click(env[k]);
      assert.equal(env.composer.focusCalls.length, 0, `click on ${k} must not focus the chat box`);
    }
  });

  test("the history-dots rail (dots, track, rail itself) never steals focus", () => {
    for (const k of ["rail", "dot", "track"]) {
      const env = chatEnv();
      env.click(env[k]);
      assert.equal(env.composer.focusCalls.length, 0, `click on ${k}`);
    }
  });

  test("a non-empty text selection or a double-click word select never steals focus", () => {
    const env = chatEnv({ selection: "selected words" });
    env.click(env.p);
    assert.equal(env.composer.focusCalls.length, 0);
    const env2 = chatEnv();
    env2.click(env2.p, { detail: 2 });
    assert.equal(env2.composer.focusCalls.length, 0);
  });

  test("a drag-select (pointer moved > 4 px between press and release) never steals focus; a 3 px jitter still focuses", () => {
    const env = chatEnv();
    env.click(env.p, { downX: 100, downY: 100, x: 160, y: 100 });
    assert.equal(env.composer.focusCalls.length, 0);
    env.click(env.p, { downX: 100, downY: 100, x: 100, y: 105 });
    assert.equal(env.composer.focusCalls.length, 0);
    env.click(env.p, { downX: 100, downY: 100, x: 103, y: 97 });
    assert.equal(env.composer.focusCalls.length, 1);
  });

  test("right-click, middle-click and Ctrl / Meta / Alt / Shift clicks never steal focus", () => {
    const env = chatEnv();
    env.click(env.scroll, { button: 2 });
    env.click(env.scroll, { button: 1 });
    for (const m of ["ctrlKey", "metaKey", "altKey", "shiftKey"]) env.click(env.scroll, { mods: { [m]: true } });
    assert.equal(env.composer.focusCalls.length, 0);
  });

  test("an open menu / modal (DOM or app state, even if it closed on pointerdown) never steals focus", () => {
    const env = chatEnv();
    env.menu.hidden = false;
    env.click(env.scroll);
    assert.equal(env.composer.focusCalls.length, 0, "composer menu open");
    // menu open at press time, closed by an outside-click handler before the click lands
    env.pane.fire("pointerdown", { target: env.scroll, button: 0, clientX: 1, clientY: 1 }, true);
    env.menu.hidden = true;
    env.pane.fire("click", { target: env.scroll, button: 0, detail: 1, clientX: 1, clientY: 1 });
    assert.equal(env.composer.focusCalls.length, 0, "menu closed between press and click");
    env.setBlocked(true);
    env.click(env.scroll);
    assert.equal(env.composer.focusCalls.length, 0, "Settings / context menu / Quick Search open");
    env.setBlocked(false);
    env.click(env.scroll);
    assert.equal(env.composer.focusCalls.length, 1, "nothing open any more");
  });

  test("a hidden, disabled, read-only or voice-mode chat box is never focused", () => {
    const cases = [
      (e) => { e.composer.disabled = true; },
      (e) => { e.composer.readOnly = true; },
      (e) => { e.box.attrs.set("data-voice", "on"); },
      (e) => { e.wrap.hidden = true; },
    ];
    for (const [i, apply] of cases.entries()) {
      const env = chatEnv(); apply(env);
      assert.equal(composerUsable(env.composer), false, `case ${i}`);
      env.click(env.scroll);
      assert.equal(env.composer.focusCalls.length, 0, `case ${i}`);
    }
  });

  test("clicks outside the pane, already-handled clicks and the chat box itself are left alone; dispose unhooks", () => {
    const env = chatEnv();
    env.click(env.outsideBtn);
    env.pane.fire("click", { target: env.scroll, button: 0, detail: 1, defaultPrevented: true });
    env.click(env.composer);
    assert.equal(env.composer.focusCalls.length, 0);
    assert.equal(clickDecision({ event: { target: env.scroll, button: 0, detail: 1 }, pane: env.pane, composer: env.composer, doc: env.doc }), "focus");
    env.dispose();
    env.click(env.scroll);
    assert.equal(env.composer.focusCalls.length, 0);
  });

  test("app.js wires it once on the real Chat pane + chat box", () => {
    const app = fs.readFileSync(path.join(ROOT, "web", "app.js"), "utf8");
    assert.match(app, /import \{ installChatPaneFocus \} from "\.\/chat_pane_focus\.js";/);
    const calls = app.match(/installChatPaneFocus\(\{/g) || [];
    assert.equal(calls.length, 1);
    assert.match(app, /installChatPaneFocus\(\{\s*pane: \$\("#view-chat"\), composer,/);
    const html = fs.readFileSync(path.join(ROOT, "web", "index.html"), "utf8");
    assert.match(html, /<section class="dpanel fill view" data-panel="chat" id="view-chat">/);
    assert.match(html, /<textarea id="composer"/);
  });
});
