// Learned auto-corrections: a right-click spelling pick (typo -> correction) is saved, fires in live auto-correct
// BEFORE the ambiguous built-in guesser (recive -> receive) with the typed casing, can be updated, removed from
// Options > Typing & Spelling, and keeps the Ctrl+Z / Backspace one-key undo. Pure Node: fake DOM, no browser.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createSpellEngine } from "../web/spell.js";
import { createSpellController } from "../web/spell_ui.js";
import { learnedCorrectionsHtml, learnedPairs, wireLearnedCorrections } from "../web/spell_learned_ui.js";
import { StateStore, normalizeSpellLearned } from "../server/state_store.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const DICT_TEXT = read("web", "spell_dict.txt");

function loadedEngine() { const e = createSpellEngine(); e.loadFromText(DICT_TEXT); return e; }

// ---------------------------------------------------------------- minimal fake DOM (only what the controller touches)
class FakeEl {
  constructor(doc, tag) { this.ownerDocument = doc; this.tagName = tag.toUpperCase(); this.parentNode = null; this.attrs = new Map(); this.listeners = new Map(); this.hidden = false; this.innerHTML = ""; }
  get isConnected() { return true; }
  setAttribute(k, v) { this.attrs.set(k, String(v)); }
  getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
  hasAttribute(k) { return this.attrs.has(k); }
  addEventListener(t, fn) { if (!this.listeners.has(t)) this.listeners.set(t, new Set()); this.listeners.get(t).add(fn); }
  dispatch(type, init = {}) {
    const e = { type, target: this, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, ...init };
    for (const fn of [...(this.listeners.get(type) || [])]) fn(e);
    return e;
  }
  closest(sel) { return sel.split(",").some((s) => s.trim().toUpperCase().startsWith(this.tagName)) ? this : null; }
  contains(n) { while (n) { if (n === this) return true; n = n.parentNode; } return false; }
}
class FakeTextArea extends FakeEl {
  constructor(doc) { super(doc, "textarea"); this._v = ""; this.selectionStart = 0; this.selectionEnd = 0; this.readOnly = false; this.disabled = false; this.spellcheck = true; }
  get value() { return this._v; }
  set value(v) { this._v = String(v); this.selectionStart = this.selectionEnd = this._v.length; }
  focus() { this.ownerDocument.activeElement = this; }
  setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b; }
  setRangeText(rep, a, b) { this._v = this._v.slice(0, a) + rep + this._v.slice(b); this.selectionStart = this.selectionEnd = a + rep.length; }
  dispatchEvent(e) { this.dispatch(e.type, { inputType: e.inputType }); return true; }
  /** Simulate typing one character at the caret (the browser inserts it, then fires "input"). */
  type(ch) {
    const at = this.selectionStart;
    this._v = this._v.slice(0, at) + ch + this._v.slice(this.selectionEnd);
    this.selectionStart = this.selectionEnd = at + ch.length;
    this.dispatch("input", { inputType: "insertText", data: ch });
  }
  typeText(s) { for (const ch of s) this.type(ch); }
  key(key, mods = {}) { return this.dispatch("keydown", { key, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...mods }); }
}
function fakeDoc() {
  const doc = { activeElement: null, listeners: [] };
  doc.createElement = (t) => (t === "textarea" ? new FakeTextArea(doc) : new FakeEl(doc, t));
  doc.addEventListener = (...a) => doc.listeners.push(a);
  doc.execCommand = () => false; // forces the setRangeText fallback path in replaceRangeWithUndo
  return doc;
}

function setup({ autoCorrect = { on: true }, engine = loadedEngine() } = {}) {
  const doc = fakeDoc();
  const composer = doc.createElement("textarea");
  const learnedCalls = [];
  const ctl = createSpellController({
    engine, composer, doc, win: {}, undoRow: null,
    isAutoCorrectEnabled: () => autoCorrect.on,
    onLearnCorrection: (typo, correction) => learnedCalls.push([typo, correction]),
  });
  /** Run the REAL right-click menu suggestion item for the word at `offset`. */
  const pick = (field, offset, label) => {
    field.setSelectionRange(offset, offset);
    const items = ctl.menuItems({ editable: true, readOnly: false, field });
    const it = items.find((x) => x && x.label === label);
    assert.ok(it, `menu item ${label} exists (got ${items.map((x) => x?.label).join(", ")})`);
    it.action();
  };
  return { doc, composer, ctl, engine, learnedCalls, pick, autoCorrect };
}

describe("learned auto-corrections: engine", () => {
  test("recive is ambiguous for the built-in guesser, but a learned pair fires first with typed casing", () => {
    const e = loadedEngine();
    assert.equal(e.autoCorrect("recive", "I recive it", 2, 8), null, "premise: built-in guesser is unsure about recive");
    assert.deepEqual(e.learnCorrection("recive", "Receive"), { typo: "recive", correction: "receive" });
    assert.equal(e.autoCorrect("recive", "I recive it", 2, 8)?.replacement, "receive");
    assert.equal(e.autoCorrect("Recive", "Recive it", 0, 6)?.replacement, "Receive");
    assert.equal(e.autoCorrect("Recive", "so Recive it", 3, 9)?.replacement, "Receive", "user-taught pair beats the mid-sentence proper-noun guard");
    assert.equal(e.autoCorrect("RECIVE", "I RECIVE it", 2, 8)?.replacement, "RECEIVE", "ALL CAPS kept");
    assert.equal(e.autoCorrect("recive", "run `recive` now", 5, 11), null, "code spans still skipped");
  });

  test("no-op pairs are skipped, a different pick updates the mapping, forget removes it", () => {
    const e = loadedEngine();
    assert.equal(e.learnCorrection("Receive", "receive"), null, "same word case-insensitively");
    assert.equal(e.learnCorrection("recive", "recieve x"), null, "invalid correction");
    assert.ok(e.learnCorrection("recive", "receive"));
    assert.equal(e.learnCorrection("recive", "receive"), null, "unchanged pair is not re-saved");
    assert.deepEqual(e.learnCorrection("recive", "revive"), { typo: "recive", correction: "revive" });
    assert.equal(e.autoCorrect("recive", "recive", 0, 6)?.replacement, "revive");
    assert.deepEqual(e.getLearnedCorrections(), { recive: "revive" });
    assert.equal(e.forgetCorrection("RECIVE"), true);
    assert.equal(e.autoCorrect("recive", "recive", 0, 6), null);
  });

  test("custom dictionary words, Ignore and session undo win over a learned pair", () => {
    const e = loadedEngine();
    e.setLearnedCorrections({ recive: "receive", flurb: "flurry" });
    assert.equal(e.autoCorrect("flurb", "flurb", 0, 5)?.replacement, "flurry");
    e.setPersonalWords(["flurb"]);
    assert.equal(e.autoCorrect("flurb", "flurb", 0, 5), null, "personal dictionary word is never auto-corrected");
    e.ignoreWord("recive");
    assert.equal(e.autoCorrect("recive", "recive", 0, 6), null, "ignored word");
    const e2 = loadedEngine(); e2.setLearnedCorrections({ recive: "receive" }); e2.markRestored("recive");
    assert.equal(e2.autoCorrect("recive", "recive", 0, 6), null, "undone this session");
    e2.setLearnedCorrections({ bad: "bad", "x y": "z" });
    assert.deepEqual(e2.getLearnedCorrections(), {}, "invalid / no-op saved pairs dropped");
  });
});

describe("learned auto-corrections: right-click learning + live auto-correct + undo", () => {
  test("first right-click correction learns the pair once; next typed typo auto-corrects", () => {
    const { composer, learnedCalls, pick } = setup();
    composer.value = "I recive";
    pick(composer, 4, "receive");
    assert.equal(composer.value, "I receive");
    assert.deepEqual(learnedCalls, [["recive", "receive"]], "persist hook called with the normalized pair");
    composer.value = "Recive";
    pick(composer, 2, "Receive");
    assert.deepEqual(learnedCalls, [["recive", "receive"]], "same pair is not saved twice");
    composer.value = "recive";
    pick(composer, 2, "revive");
    assert.deepEqual(learnedCalls.at(-1), ["recive", "revive"], "a different pick updates the mapping");

    const s2 = setup();
    s2.engine.setLearnedCorrections({ recive: "receive" });
    s2.composer.value = "";
    s2.composer.typeText("Recive it, RECIVE ");
    assert.equal(s2.composer.value, "Receive it, RECEIVE ");
  });

  test("auto-correct toggle off: learned pair does not fire", () => {
    const s = setup({ autoCorrect: { on: false } });
    s.engine.setLearnedCorrections({ recive: "receive" });
    s.composer.typeText("recive ");
    assert.equal(s.composer.value, "recive ");
  });

  test("Ctrl+Z and Backspace undo a learned fix in one key and it is not re-applied", () => {
    for (const [key, mods] of [["z", { ctrlKey: true }], ["Backspace", {}]]) {
      const s = setup();
      s.engine.setLearnedCorrections({ recive: "receive" });
      s.composer.typeText("I recive ");
      assert.equal(s.composer.value, "I receive ");
      assert.equal(s.ctl.lastFix?.fixed, "receive");
      const ev = s.composer.key(key, mods);
      assert.equal(ev.defaultPrevented, true, `${key} handled by spell undo`);
      assert.equal(s.composer.value, "I recive ", `${key} restores the typo`);
      s.composer.typeText("and recive ");
      assert.equal(s.composer.value, "I recive and recive ", "undone word is not re-corrected this session");
    }
  });
});

describe("learned auto-corrections: persistence + Options list", () => {
  test("StateStore saves, updates and removes pairs without clobbering other spelling settings", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-spell-learned-"));
    try {
      const store = new StateStore({ dataDir: dir });
      assert.deepEqual(store.state.settings.spellLearned, {});
      store.updateSettings({ spellDictionaryAdd: "flurbnix", spellAutoCorrect: false });
      store.updateSettings({ spellLearnedSet: { typo: "Recive", correction: "receive" } });
      store.updateSettings({ spellLearnedSet: { typo: "teh", correction: "the" } });
      store.updateSettings({ spellLearnedSet: { typo: "recive", correction: "revive" } });
      assert.deepEqual(store.state.settings.spellLearned, { teh: "the", recive: "revive" });
      assert.deepEqual(store.state.settings.spellDictionary, ["flurbnix"], "dictionary untouched");
      assert.equal(store.state.settings.spellAutoCorrect, false, "toggle untouched");

      assert.throws(() => store.updateSettings({ spellLearnedSet: { typo: "Teh", correction: "teh" } }), /different/);
      assert.throws(() => store.updateSettings({ spellLearnedSet: { typo: "bad 1", correction: "x" } }));
      assert.throws(() => store.updateSettings({ spellLearned: ["teh"] }));

      const reloaded = new StateStore({ dataDir: dir });
      assert.deepEqual(reloaded.state.settings.spellLearned, { teh: "the", recive: "revive" });
      reloaded.updateSettings({ spellLearnedRemove: "Teh" });
      assert.deepEqual(new StateStore({ dataDir: dir }).state.settings.spellLearned, { recive: "revive" });
      reloaded.updateSettings({ spellLearned: {} });
      assert.deepEqual(new StateStore({ dataDir: dir }).state.settings.spellLearned, {});
      assert.deepEqual(new StateStore({ dataDir: dir }).state.settings.spellDictionary, ["flurbnix"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    assert.deepEqual(normalizeSpellLearned({ ok: "fine", same: "SAME", "x 1": "y" }), { ok: "fine" }, "lenient load drops corrupt pairs");
    assert.deepEqual(normalizeSpellLearned("corrupt"), {});
  });

  test("Options list renders pairs + empty state; remove saves at once and the engine stops auto-correcting", async () => {
    assert.match(learnedCorrectionsHtml({}), /data-spell-learned-empty>No learned corrections yet/);
    assert.match(learnedCorrectionsHtml({}), /data-spell-learned-clear disabled/);
    const html = learnedCorrectionsHtml({ teh: "the", recive: "receive", "<x>": "y" });
    assert.deepEqual(learnedPairs({ teh: "the", recive: "receive" }).map(([t]) => t), ["recive", "teh"], "sorted");
    assert.match(html, /<span class="sl-typo">recive<\/span><span class="sl-arrow" aria-hidden="true">→<\/span><span class="sl-fix">receive<\/span><button type="button" class="btn sm ghost sl-remove" data-spell-learned-remove="recive"/);
    assert.ok(html.includes("&lt;x&gt;") && !html.includes("<x>"), "escaped");
    assert.match(html, /3 learned corrections/);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-spell-learned-ui-"));
    try {
      const store = new StateStore({ dataDir: dir });
      store.updateSettings({ spellLearnedSet: { typo: "recive", correction: "receive" } });
      store.updateSettings({ spellLearnedSet: { typo: "teh", correction: "the" } });
      const engine = loadedEngine(); engine.setLearnedCorrections(store.state.settings.spellLearned);
      let handler = null;
      const row = { addEventListener: (t, fn) => { assert.equal(t, "click"); handler = fn; } };
      const root = { querySelector: (s) => (s === "[data-spell-learned-row]" ? row : null) };
      const saves = [];
      wireLearnedCorrections(root, {
        save: async (patch) => { saves.push(patch); return store.updateSettings(patch); },
        onSaved: (saved) => engine.setLearnedCorrections(saved.spellLearned), // app.js refreshState does the same
      });
      const btn = (attr, val) => ({ closest: (s) => (s === `[${attr}]` ? { getAttribute: () => val } : null) });
      await handler({ target: btn("data-spell-learned-remove", "recive"), preventDefault() {} });
      assert.deepEqual(saves, [{ spellLearnedRemove: "recive" }]);
      assert.deepEqual(new StateStore({ dataDir: dir }).state.settings.spellLearned, { teh: "the" }, "removed from state.json");
      assert.equal(engine.autoCorrect("recive", "recive", 0, 6), null, "no longer auto-corrects");
      assert.equal(engine.autoCorrect("teh", "teh", 0, 3)?.replacement, "the");
      await handler({ target: btn("data-spell-learned-clear", ""), preventDefault() {} });
      assert.deepEqual(saves.at(-1), { spellLearned: {} });
      assert.deepEqual(new StateStore({ dataDir: dir }).state.settings.spellLearned, {});
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("app + Options wiring guards", () => {
    const app = read("web", "app.js"); const modal = read("web", "settings_modal.js"); const css = read("web", "styles.css");
    assert.match(app, /onLearnCorrection: \(typo, correction\) => \{\s*\n\s*api\("\/api\/settings", \{ spellLearnedSet: \{ typo, correction \} \}\)/);
    assert.match(app, /spellEngine\.setLearnedCorrections\(S\.st\.settings\?\.spellLearned\);/, "state refresh syncs the engine");
    assert.match(modal, /\$\{learnedCorrectionsHtml\(st\.spellLearned\)\}/, "list lives in Typing & Spelling");
    assert.match(modal, /wireLearnedCorrections\(c, \{/);
    const block = css.split("\n").filter((l) => l.includes("spell-learned")).join("\n");
    assert.ok(block.length > 0);
    assert.doesNotMatch(block, /backdrop-filter|will-change/, "no compositor-layer churn");
  });
});
