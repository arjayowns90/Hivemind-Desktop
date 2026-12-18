// v1.3.26 Unified spellcheck: Hivemind's own checker (web/spell.js) draws the red wavy underlines in every chat box
// (web/spell_underline.js) and native WebView2 spellcheck is OFF there, so "Add to dictionary" / "Ignore" / a picked
// suggestion / the Settings switch clear the squiggles at once. Millisecond tests: tiny fake DOM + the REAL engine,
// dictionary and right-click menu path (no browser launched).
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createSpellEngine } from "../web/spell.js";
import { createSpellController, isSpellableField } from "../web/spell_ui.js";
import { createSpellUnderlines, misspelledRanges, LAYER_TEXT_PROPS, MANAGED_ATTR, MARK_CLASS } from "../web/spell_underline.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const DICT_TEXT = read("web", "spell_dict.txt");

// ---------------------------------------------------------------- minimal fake DOM (only what the controller touches)
class FakeNode {
  constructor(doc) { this.ownerDocument = doc; this.parentNode = null; this.childNodes = []; }
  get isConnected() { let n = this; while (n.parentNode) n = n.parentNode; return n === this.ownerDocument.body; }
  get parentElement() { return this.parentNode; }
  get firstChild() { return this.childNodes[0] || null; }
  appendChild(c) {
    if (c.isFragment) { for (const k of [...c.childNodes]) this.appendChild(k); c.childNodes = []; return c; }
    c.parentNode?.removeChild(c); c.parentNode = this; this.childNodes.push(c); return c;
  }
  removeChild(c) { this.childNodes = this.childNodes.filter((x) => x !== c); c.parentNode = null; return c; }
  replaceChildren(...kids) { for (const k of [...this.childNodes]) this.removeChild(k); for (const k of kids) this.appendChild(k); }
  remove() { this.parentNode?.removeChild(this); }
  get textContent() { return this.nodeValue ?? this.childNodes.map((c) => c.textContent).join(""); }
  set textContent(v) { this.replaceChildren(this.ownerDocument.createTextNode(String(v))); }
}
class FakeEl extends FakeNode {
  constructor(doc, tag) {
    super(doc); this.tagName = tag.toUpperCase(); this.attrs = new Map(); this.style = {}; this.hidden = false;
    this.listeners = new Map(); this.className = ""; this.scrollTop = 0; this.scrollLeft = 0;
    this.offsetLeft = 4; this.offsetTop = 6; this.offsetWidth = 300; this.offsetHeight = 60; this.clientWidth = 286; this.clientHeight = 58;
  }
  setAttribute(k, v) { this.attrs.set(k, String(v)); }
  getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
  hasAttribute(k) { return this.attrs.has(k); }
  addEventListener(t, fn) { if (!this.listeners.has(t)) this.listeners.set(t, new Set()); this.listeners.get(t).add(fn); }
  removeEventListener(t, fn) { this.listeners.get(t)?.delete(fn); }
  dispatch(type, init = {}) { const e = { type, target: this, ...init }; for (const fn of [...(this.listeners.get(type) || [])]) fn(e); }
  closest(sel) { return sel.split(",").some((s) => s.trim().toUpperCase().startsWith(this.tagName)) ? this : null; }
  contains(n) { while (n) { if (n === this) return true; n = n.parentNode; } return false; }
  insertAdjacentElement(where, el) {
    assert.equal(where, "afterend");
    const p = this.parentNode; el.parentNode?.removeChild(el);
    p.childNodes.splice(p.childNodes.indexOf(this) + 1, 0, el); el.parentNode = p; return el;
  }
  querySelectorAll(sel) {
    const out = []; const want = sel === `textarea[${MANAGED_ATTR}]`;
    const walk = (n) => { for (const c of n.childNodes) { if (c instanceof FakeEl) { if (want && c.tagName === "TEXTAREA" && c.hasAttribute(MANAGED_ATTR)) out.push(c); walk(c); } } };
    walk(this); return out;
  }
  marks() { return this.childNodes.filter((c) => c.className === MARK_CLASS).map((c) => c.textContent); }
}
class FakeTextArea extends FakeEl {
  constructor(doc) { super(doc, "textarea"); this._v = ""; this.selectionStart = 0; this.selectionEnd = 0; this.readOnly = false; this.disabled = false; this.spellcheck = true; }
  get value() { return this._v; }
  set value(v) { this._v = String(v); this.selectionStart = this.selectionEnd = this._v.length; }
  focus() { this.ownerDocument.activeElement = this; }
  setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b; }
  setRangeText(rep, a, b) { this._v = this._v.slice(0, a) + rep + this._v.slice(b); this.selectionStart = this.selectionEnd = a + rep.length; }
  dispatchEvent(e) { this.dispatch(e.type, { inputType: e.inputType }); return true; }
}
function fakeDoc() {
  const doc = { activeElement: null, listeners: [] };
  doc.body = new FakeEl(doc, "body");
  doc.createElement = (t) => (t === "textarea" ? new FakeTextArea(doc) : new FakeEl(doc, t));
  doc.createTextNode = (v) => { const n = new FakeNode(doc); n.nodeValue = String(v); return n; };
  doc.createDocumentFragment = () => { const f = new FakeNode(doc); f.isFragment = true; return f; };
  doc.querySelectorAll = (s) => doc.body.querySelectorAll(s);
  doc.addEventListener = (...a) => doc.listeners.push(a);
  doc.execCommand = () => false; // forces the setRangeText + "input" fallback path in replaceRangeWithUndo
  return doc;
}
function fakeWin() {
  const observers = [];
  class RO { constructor(cb) { this.cb = cb; this.targets = new Set(); observers.push(this); } observe(t) { this.targets.add(t); } unobserve(t) { this.targets.delete(t); } disconnect() { this.targets.clear(); } }
  const computed = { fontFamily: "Segoe UI", fontSize: "13px", lineHeight: "20px", paddingTop: "10px", paddingRight: "12px", paddingBottom: "10px", paddingLeft: "12px",
    borderTopWidth: "1px", borderRightWidth: "1px", borderBottomWidth: "1px", borderLeftWidth: "1px", whiteSpace: "pre-wrap", overflowWrap: "break-word", letterSpacing: "normal" };
  return { ResizeObserver: RO, observers, listeners: {}, getComputedStyle: () => computed,
    addEventListener(t, fn) { this.listeners[t] = fn; }, removeEventListener(t) { delete this.listeners[t]; } };
}
const tick = () => new Promise((r) => queueMicrotask(r));

function setup({ text = "", enabled = { on: true } } = {}) {
  const doc = fakeDoc(); const win = fakeWin();
  const form = doc.createElement("div"); doc.body.appendChild(form);
  const ta = doc.createElement("textarea"); ta.setAttribute(MANAGED_ATTR, ""); ta.setAttribute("spellcheck", "false"); ta.spellcheck = false;
  form.appendChild(ta); ta.value = text;
  const engine = createSpellEngine(); engine.loadFromText(DICT_TEXT);
  const marks = createSpellUnderlines({ engine, isEnabled: () => enabled.on, doc, win });
  const layer = form.childNodes[1];
  const ctl = createSpellController({ engine, doc, win });
  /** Run the REAL right-click menu item for the word at `offset` (same path as the dark context menu). */
  const menu = (offset, label) => {
    ta.setSelectionRange(offset, offset);
    const items = ctl.menuItems({ editable: true, readOnly: false, field: ta });
    const it = items.find((x) => x && x.label === label) || (label === "suggestion" ? items.find((x) => x?.strong) : null);
    assert.ok(it, `menu item ${label} exists (got ${items.map((x) => x?.label).join(", ")})`);
    it.action();
  };
  return { doc, win, form, ta, engine, marks, layer, menu, enabled };
}

describe("v1.3.26 unified spellcheck: native WebView2 spellcheck off on managed chat boxes", () => {
  test("every chat box (main, split-pane, Edit & Resend) is marked managed with spellcheck=\"false\"", () => {
    const html = read("web", "index.html"); const app = read("web", "app.js");
    assert.match(html, /<textarea id="composer"[^>]*\bspellcheck="false"[^>]*\bdata-hmd-spell\b/, "#composer");
    assert.match(app, /<textarea rows="2" spellcheck="false" data-hmd-spell[^>]*aria-label="Message this thread"/, "split-pane .cp-form chat box");
    assert.match(app, /<textarea class="msg-edit-ta"[^>]*spellcheck="false" data-hmd-spell/, "Edit & Resend box");
    assert.match(app, /createSpellUnderlines\(\{ engine: spellEngine, isEnabled: \(\) => S\.st\?\.settings\?\.spellCheck !== false \}\)/);
    assert.match(app, /restoreEditFocus\(\);\s*\n\s*spellMarks\.scan\(\);/, "renderChat attaches re-rendered / new chat boxes");
    assert.match(app, /setPersonalWords\(S\.st\.settings\?\.spellDictionary\);\s*\n\s*spellMarks\.refresh\(\);/, "state refresh applies the Settings switch");
  });

  test("attach() forces native spellcheck off and Hivemind's menu still treats the box as spellable", () => {
    const doc = fakeDoc(); const ta = doc.createElement("textarea"); doc.body.appendChild(ta);
    const engine = createSpellEngine(); engine.loadFromText(DICT_TEXT);
    const marks = createSpellUnderlines({ engine, doc, win: fakeWin() });
    assert.equal(isSpellableField(ta), true);
    marks.attach(ta);
    assert.equal(ta.spellcheck, false); assert.equal(ta.getAttribute("spellcheck"), "false"); assert.equal(ta.hasAttribute(MANAGED_ATTR), true);
    assert.equal(isSpellableField(ta), true, "managed box keeps right-click suggestions");
    const other = doc.createElement("textarea"); other.setAttribute("spellcheck", "false"); doc.body.appendChild(other);
    assert.equal(isSpellableField(other), false, "unmanaged spellcheck=false boxes (paths, keys, rules) still opt out");
  });
});

describe("v1.3.26 unified spellcheck: underlines come from Hivemind's own checker", () => {
  test("misspelled words get spans; known words, code, paths, URLs and the word being typed do not", () => {
    const { ta, layer, marks } = setup({ text: "I will recieve the enviroment `recieve` C:/recieve https://x.io/recieve ok" });
    assert.equal(layer.className, "spell-marks"); assert.equal(layer.getAttribute("aria-hidden"), "true");
    assert.deepEqual(layer.marks(), ["recieve", "enviroment"]);
    assert.equal(layer.textContent, `${ta.value} `, "mirror text matches the box 1:1 (+ trailing line keeper)");
    assert.deepEqual(marks.marksFor(ta).map((r) => [r.start, r.end]), [[7, 14], [19, 29]]);
    const engine = createSpellEngine(); engine.loadFromText(DICT_TEXT);
    assert.deepEqual(misspelledRanges("teh cat recieve", engine, { skipAt: 15 }).map((r) => r.word), ["teh"], "word at caret mid-typing is spared");
    assert.deepEqual(misspelledRanges("recieve", createSpellEngine()), [], "nothing is flagged before the dictionary loads");
  });

  test("typing redraws on input; the word in progress waits until a space", () => {
    const { ta, layer, doc } = setup();
    ta.focus();
    ta._v = "hello wrold"; ta.selectionStart = ta.selectionEnd = 11; ta.dispatch("input", { inputType: "insertText", data: "d" });
    assert.deepEqual(layer.marks(), [], "mid-word: no squiggle yet");
    assert.equal(layer.hidden, true);
    ta._v = "hello wrold "; ta.selectionStart = ta.selectionEnd = 12; ta.dispatch("input", { inputType: "insertText", data: " " });
    assert.deepEqual(layer.marks(), ["wrold"]);
    assert.equal(layer.hidden, false);
    ta._v = "hello wrold wrold"; ta.dispatch("input", { inputType: "insertFromPaste" });
    assert.deepEqual(layer.marks(), ["wrold", "wrold"], "paste re-checks everything");
    doc.activeElement = null;
  });

  test("programmatic value writes (send clears the box, draft switch) redraw with no stale squiggles", async () => {
    const { ta, layer } = setup({ text: "recieve" });
    assert.deepEqual(layer.marks(), ["recieve"]);
    ta.value = ""; await tick();
    assert.equal(layer.hidden, true); assert.deepEqual(layer.marks(), []);
    ta.value = "enviroment"; await tick();
    assert.deepEqual(layer.marks(), ["enviroment"]);
  });
});

describe("v1.3.26 unified spellcheck: Add to dictionary / Ignore / suggestion / Settings clear squiggles at once", () => {
  test("Add to dictionary clears every occurrence of the word (and in other chat boxes too)", () => {
    const s = setup({ text: "zorblax and zorblax recieve" });
    const ta2 = s.doc.createElement("textarea"); ta2.setAttribute(MANAGED_ATTR, ""); s.form.appendChild(ta2); ta2.value = "zorblax again";
    s.marks.attach(ta2);
    assert.deepEqual(s.layer.marks(), ["zorblax", "zorblax", "recieve"]);
    assert.deepEqual(s.marks.marksFor(ta2).map((r) => r.word), ["zorblax"]);
    s.menu(2, "Add to dictionary");
    assert.deepEqual(s.layer.marks(), ["recieve"], "both occurrences cleared immediately");
    assert.deepEqual(s.marks.marksFor(ta2), [], "sibling chat box cleared too");
  });

  test("Ignore clears every occurrence immediately", () => {
    const s = setup({ text: "flimbo flimbo enviroment" });
    assert.deepEqual(s.layer.marks(), ["flimbo", "flimbo", "enviroment"]);
    s.menu(1, "Ignore");
    assert.deepEqual(s.layer.marks(), ["enviroment"]);
  });

  test("picking a suggestion replaces the word and its squiggle disappears", () => {
    const s = setup({ text: "please recieve it" });
    s.menu(9, "suggestion");
    assert.equal(s.ta.value, "please receive it");
    assert.deepEqual(s.layer.marks(), []); assert.equal(s.layer.hidden, true);
  });

  test("personal-dictionary sync from the server (and Clear dictionary) redraws; no-op polls do not", () => {
    const s = setup({ text: "zorblax" });
    const v0 = s.engine.version;
    s.engine.setPersonalWords(["zorblax"]);
    assert.deepEqual(s.layer.marks(), []);
    const v1 = s.engine.version; assert.ok(v1 > v0);
    s.engine.setPersonalWords(["zorblax"]); assert.equal(s.engine.version, v1, "same list = no redraw churn");
    s.engine.setPersonalWords([]);
    assert.deepEqual(s.layer.marks(), ["zorblax"]);
  });

  test("Settings switch off clears all underlines; on brings them back", () => {
    const s = setup({ text: "recieve enviroment" });
    assert.equal(s.layer.hidden, false);
    s.enabled.on = false; s.marks.refresh();
    assert.equal(s.layer.hidden, true); assert.deepEqual(s.layer.marks(), []); assert.deepEqual(s.marks.marksFor(s.ta), []);
    assert.equal(s.ta.getAttribute("spellcheck"), "false", "native checker stays off (no double/competing checker)");
    s.enabled.on = true; s.marks.refresh();
    assert.deepEqual(s.layer.marks(), ["recieve", "enviroment"]);
  });

  test("spellCheck setting persists (default on, strict boolean)", () => {
    const src = read("server", "state_store.mjs");
    assert.match(src, /spellCheck: true,/);
    assert.match(src, /if \(typeof this\.state\.settings\.spellCheck !== "boolean"\) this\.state\.settings\.spellCheck = true;/);
    assert.match(src, /if \("spellCheck" in patch\) \{ if \(typeof patch\.spellCheck !== "boolean"\) throw/);
    const modal = read("web", "settings_modal.js");
    assert.match(modal, /tog\("data-spell-check", st\.spellCheck !== false, "Underline misspelled words"/);
    assert.match(modal, /api\("\/api\/settings", \{ spellCheck: e\.target\.checked \}\)/);
  });
});

describe("v1.3.26 unified spellcheck: mirror / scroll / resize sync", () => {
  test("layer copies the box geometry, typography, border + scrollbar gutter and scroll offsets", () => {
    const { ta, layer } = setup({ text: "recieve" });
    assert.equal(layer.parentNode, ta.parentNode, "sibling in the same host DOM (no new surface)");
    assert.equal(ta.parentNode.childNodes.indexOf(layer), ta.parentNode.childNodes.indexOf(ta) + 1);
    assert.equal(layer.style.left, "4px"); assert.equal(layer.style.top, "6px");
    assert.equal(layer.style.width, "300px"); assert.equal(layer.style.height, "60px");
    assert.equal(layer.style.fontFamily, "Segoe UI"); assert.equal(layer.style.lineHeight, "20px"); assert.equal(layer.style.whiteSpace, "pre-wrap");
    assert.equal(layer.style.borderLeftWidth, "1px");
    assert.equal(layer.style.paddingRight, "24px", "12px padding + 12px vertical scrollbar gutter (300-286-2)");
    assert.equal(layer.style.paddingBottom, "10px", "no horizontal scrollbar");
    for (const p of ["fontSize", "letterSpacing", "overflowWrap", "wordBreak", "tabSize", "paddingTop", "paddingLeft", "borderTopWidth"]) assert.ok(LAYER_TEXT_PROPS.includes(p), p);
    ta.scrollTop = 37; ta.scrollLeft = 3; ta.dispatch("scroll");
    assert.equal(layer.scrollTop, 37); assert.equal(layer.scrollLeft, 3);
  });

  test("ResizeObserver (auto-grow / pane resize) and window resize re-sync the box; removed boxes are pruned", () => {
    const { ta, layer, win, marks, doc, form } = setup({ text: "recieve" });
    const ro = win.observers[0];
    assert.ok(ro.targets.has(ta) && ro.targets.has(form), "observes the box and its parent (sibling reflow)");
    ta.offsetHeight = 140; ta.clientHeight = 138; ta.offsetTop = 2;
    ro.cb([{ target: ta }]);
    assert.equal(layer.style.height, "140px"); assert.equal(layer.style.top, "2px");
    ta.offsetWidth = 500; ta.clientWidth = 498; win.listeners.resize();
    assert.equal(layer.style.width, "500px"); assert.equal(layer.style.paddingRight, "12px", "scrollbar gone: no gutter");
    form.remove();
    const fresh = doc.createElement("textarea"); fresh.setAttribute(MANAGED_ATTR, ""); doc.body.appendChild(fresh);
    marks.scan();
    assert.equal(marks.size, 1, "old box pruned, new box attached by scan()");
    assert.equal(ro.targets.has(ta), false);
    assert.equal(Object.prototype.hasOwnProperty.call(ta, "value"), false, "value hook removed on detach");
  });

  test("CSS layer stays a plain non-interactive DOM mirror (GPU rules: no layer hints)", () => {
    const css = read("web", "styles.css");
    const rule = css.match(/\.spell-marks \{[^}]*\}/)?.[0] || "";
    assert.match(rule, /position: absolute/); assert.match(rule, /pointer-events: none/); assert.match(rule, /color: transparent/);
    assert.match(rule, /box-sizing: border-box/); assert.match(rule, /overflow: hidden/); assert.match(rule, /border-color: transparent/);
    const all = css.match(/\.spell-marks[^{]*\{[^}]*\}/g).join("\n");
    assert.doesNotMatch(all, /will-change|backdrop-filter|transform|filter:/);
    assert.match(css, /\.spell-marks \.spell-err \{[^}]*text-decoration-style: wavy/);
    const js = read("web", "spell_underline.js");
    assert.doesNotMatch(js, /\.innerHTML|willChange|backdropFilter|style\.transform/, "DOM nodes only, no layer-promoting styles");
  });
});
