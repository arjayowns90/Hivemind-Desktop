// Pure-logic unit tests for the offline spelling engine (web/spell.js), context-menu items (web/menu_items.js),
// state_store persistence (server/state_store.mjs), and license / CSS guards.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createSpellEngine, osaDistance, shouldSkipWord, wordAt, wordEndingAt, applyCase } from "../web/spell.js";
import { editMenu, spellMenuItems } from "../web/menu_items.js";
import { normalizeItems } from "../web/context_menu.js";
import { StateStore, normalizeSpellDictionary, normalizeSpellWord } from "../server/state_store.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DICT_PATH = path.join(ROOT, "web", "spell_dict.txt");
const DICT_TEXT = fs.readFileSync(DICT_PATH, "utf8");

function loadedEngine(opts = {}) {
  const e = createSpellEngine(opts);
  e.loadFromText(DICT_TEXT);
  return e;
}

describe("spell engine: lazy loading, dictionary variants (US + UK/AU) and ranking", () => {
  test("starts unloaded (0 ms boot cost) and loads cleanly via loadText", async () => {
    let calls = 0;
    const e = createSpellEngine({
      loadText: async () => { calls++; return DICT_TEXT; },
    });
    assert.equal(e.isLoaded(), false);
    assert.equal(calls, 0);
    await Promise.all([e.ensureLoaded(), e.ensureLoaded()]);
    assert.equal(calls, 1, "concurrent ensureLoaded calls share one load");
    assert.equal(e.isLoaded(), true);
    assert.ok(e.stats().wordCount > 50_000, `expected >50k words, got ${e.stats().wordCount}`);
  });

  test("accepts both American and British / Australian spellings as known (never flagged or changed)", () => {
    const e = loadedEngine();
    const pairs = [
      ["color", "colour"],
      ["organize", "organise"],
      ["center", "centre"],
      ["aluminum", "aluminium"],
      ["behavior", "behaviour"],
      ["favorite", "favourite"],
      ["analyze", "analyse"],
      ["defense", "defence"],
      ["traveling", "travelling"],
      ["tire", "tyre"],
      ["gray", "grey"],
      ["jail", "gaol"],
      ["program", "programme"],
      ["catalog", "catalogue"],
      ["license", "licence"],
      ["practice", "practise"],
      ["canceled", "cancelled"],
      ["modeling", "modelling"],
      ["maneuver", "manoeuvre"],
      ["check", "cheque"],
    ];
    for (const [us, uk] of pairs) {
      assert.equal(e.isKnown(us), true, `US spelling known: ${us}`);
      assert.equal(e.isKnown(uk), true, `UK/AU spelling known: ${uk}`);
      assert.deepEqual(e.suggest(us), [], `no suggestions for valid US: ${us}`);
      assert.deepEqual(e.suggest(uk), [], `no suggestions for valid UK/AU: ${uk}`);
      assert.equal(e.autoCorrect(us), null, `never auto-corrects US: ${us}`);
      assert.equal(e.autoCorrect(uk), null, `never auto-corrects UK/AU: ${uk}`);
    }
    // Contractions and possessives
    for (const w of ["don't", "can't", "won't", "it's", "they're", "user's", "colour's", "color's"]) {
      assert.equal(e.isKnown(w), true, `known: ${w}`);
    }
  });

  test("ranks suggestions by edit distance first, then word frequency; preserves casing and respects max", () => {
    const e = loadedEngine();
    assert.equal(e.suggest("teh", 5)[0], "the");
    assert.equal(e.suggest("recieve", 5)[0], "receive");
    assert.equal(e.suggest("seperate", 5)[0], "separate");
    assert.equal(e.suggest("definately", 5)[0], "definitely");
    assert.equal(e.suggest("tommorow", 5)[0], "tomorrow");
    assert.equal(e.suggest("Teh", 5)[0], "The");
    assert.equal(e.suggest("Recieve", 5)[0], "Receive");
    assert.ok(e.suggest("teh", 3).length <= 3);
    assert.ok(e.suggest("teh", 5).length <= 5);
    assert.equal(osaDistance("teh", "the", 2), 1);
    assert.equal(osaDistance("tommorow", "tomorrow", 2), 2);
    assert.equal(applyCase("the", "Teh"), "The");
    assert.equal(applyCase("receive", "RECIEVE"), "RECEIVE");
    assert.equal(applyCase("i'm", "im"), "I'm");
  });

  test("autoCorrect confidence rule: fixes clear typos and leaves ambiguous or gibberish words alone", () => {
    const e = loadedEngine();
    const shouldFix = [
      ["teh", "the"],
      ["adn", "and"],
      ["taht", "that"],
      ["waht", "what"],
      ["tihs", "this"],
      ["becuase", "because"],
      ["recieve", "receive"],
      ["seperate", "separate"],
      ["definately", "definitely"],
      ["thier", "their"],
      ["freind", "friend"],
      ["neccessary", "necessary"],
      ["occurence", "occurrence"],
      ["accomodate", "accommodate"],
      ["enviroment", "environment"],
      ["goverment", "government"],
      ["buisness", "business"],
      ["tommorow", "tomorrow"],
      ["Teh", "The"],
      ["Recieve", "Receive"],
    ];
    for (const [typo, expected] of shouldFix) {
      const r = e.autoCorrect(typo);
      assert.ok(r, `expected auto-correct for ${typo}`);
      assert.equal(r.replacement, expected, `${typo} -> ${expected}`);
    }
    // Ambiguous, short, or nonsense words -> do nothing
    for (const leave of ["helo", "caat", "fooo", "xzqwkj", "te", "fo", "ot"]) {
      assert.equal(e.autoCorrect(leave), null, `should leave ambiguous/short word alone: ${leave}`);
    }
  });

  test("personal dictionary (addWord), ignoreWord and session markRestored", () => {
    const saved = [];
    const e = loadedEngine({ onSavePersonal: (list, added) => saved.push([added, list]) });
    assert.equal(e.isKnown("flurbnix"), false);
    assert.equal(e.addWord("Flurbnix"), true);
    assert.equal(e.isKnown("flurbnix"), true);
    assert.equal(e.isKnown("FLURBNIX"), true);
    assert.deepEqual(saved, [["flurbnix", ["flurbnix"]]]);

    assert.equal(e.isKnown("zorbqux"), false);
    e.ignoreWord("zorbqux");
    assert.equal(e.isKnown("zorbqux"), true);
    assert.deepEqual(e.getPersonalWords(), ["flurbnix"], "ignoreWord does not write to personal dictionary");

    assert.equal(e.autoCorrect("recieve")?.replacement, "receive");
    e.markRestored("recieve");
    assert.equal(e.autoCorrect("recieve"), null, "restored word is not auto-corrected again in session");
  });
});

describe("spell engine: skip rules (code, slash commands, mentions, URLs, paths, digits, underscores, CamelCase, ALL CAPS)", () => {
  test("every skip rule blocks autoCorrect and shouldSkipWord", () => {
    const e = loadedEngine();
    const cases = [
      ["inline code span", "run `recieve` now", "recieve"],
      ["code fence backticks", "```\nrecieve\n```", "recieve"],
      ["code fence tildes", "~~~\nrecieve\n~~~", "recieve"],
      ["slash command", "/recieve now", "recieve"],
      ["@mention", "ask @recieve about it", "recieve"],
      ["URL", "see https://recieve.example.com/test here", "recieve"],
      ["www URL", "visit www.recieve.org today", "recieve"],
      ["Unix file path", "edit src/recieve/app.js now", "recieve"],
      ["backslash file path", "open dir\\recieve\\file.txt now", "recieve"],
      ["filename with extension", "open recieve.js now", "recieve"],
      ["word with digits", "check recieve2 now", "recieve"],
      ["word with underscore", "call my_recieve now", "recieve"],
      ["CamelCase", "call recieveData now", "recieveData"],
      ["ALL CAPS", "use RECIEVE now", "RECIEVE"],
      ["CLI flag", "pass --recieve now", "recieve"],
    ];
    for (const [label, text, sub] of cases) {
      const start = text.indexOf(sub);
      const end = start + sub.length;
      assert.equal(shouldSkipWord(text, start, end, { forAutoCorrect: true }), true, `skip rule failed: ${label}`);
      assert.equal(e.autoCorrect(sub, text, start, end), null, `autoCorrect must skip: ${label}`);
    }
  });

  test("normal prose, trailing sentence punctuation, and text AFTER closed code spans ARE eligible", () => {
    const e = loadedEngine();
    const okCases = [
      ["plain sentence", "please recieve this", "recieve"],
      ["trailing period", "please recieve.", "recieve"],
      ["trailing comma", "please recieve, thanks", "recieve"],
      ["trailing colon", "recieve: hello", "recieve"],
      ["after closed inline code", "run `cmd` and recieve now", "recieve"],
      ["after closed code fence", "```\ncode\n```\nplease recieve now", "recieve"],
      ["parenthesised word", "(recieve) ok", "recieve"],
    ];
    for (const [label, text, sub] of okCases) {
      const start = text.indexOf(sub);
      const end = start + sub.length;
      assert.equal(shouldSkipWord(text, start, end, { forAutoCorrect: true }), false, `should NOT skip: ${label}`);
      assert.equal(e.autoCorrect(sub, text, start, end)?.replacement, "receive", `should fix: ${label}`);
    }
  });

  test("wordAt and wordEndingAt handle quotes and boundaries cleanly", () => {
    assert.deepEqual(wordAt("hello 'recieve' world", 9), { word: "recieve", start: 7, end: 14 });
    assert.deepEqual(wordAt("hello don't world", 8), { word: "don't", start: 6, end: 11 });
    assert.equal(wordAt("hello   world", 6), null);
    assert.deepEqual(wordEndingAt("hello recieve ", 13), { word: "recieve", start: 6, end: 13 });
  });
});

describe("menu_items + StateStore + notices/CSS guards", () => {
  test("editMenu prepends up to 5 suggestions + Add to dictionary + Ignore when misspelled; omits when fine", () => {
    const calls = [];
    const info = { word: "recieve", start: 0, end: 7, suggestions: ["receive", "relieve", "received", "believe", "recipe", "extra"] };
    const spellItems = spellMenuItems(info, {
      replaceSpell: (i, s) => calls.push(["replace", i.word, s]),
      addSpellWord: (w) => calls.push(["add", w]),
      ignoreSpellWord: (w) => calls.push(["ignore", w]),
    });
    const full = normalizeItems(editMenu({ editable: true, readOnly: false, selection: "" }, { spellItems: () => spellItems }));
    const labels = full.map((it) => (it === "-" ? "-" : it.label));
    assert.deepEqual(labels, [
      "receive", "relieve", "received", "believe", "recipe",
      "-",
      "Add to dictionary", "Ignore",
      "-",
      "Cut", "Copy", "Paste", "Select All",
    ]);
    full[0].action();
    full.find((i) => i.label === "Add to dictionary").action();
    full.find((i) => i.label === "Ignore").action();
    assert.deepEqual(calls, [["replace", "recieve", "receive"], ["add", "recieve"], ["ignore", "recieve"]]);

    // When word is fine (empty spellItems): zero suggestions section
    const clean = normalizeItems(editMenu({ editable: true, readOnly: false, selection: "" }, { spellItems: () => [] }));
    assert.deepEqual(clean.map((i) => i.label), ["Cut", "Copy", "Paste", "Select All"]);
  });

  test("StateStore persists spellAutoCorrect (default true) and spellDictionary in <dataDir>/state.json only", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-spell-store-"));
    try {
      const store = new StateStore({ dataDir: dir });
      assert.equal(store.state.settings.spellAutoCorrect, true);
      assert.deepEqual(store.state.settings.spellDictionary, []);
      assert.equal(normalizeSpellWord("  Flurbnix "), "flurbnix");
      assert.equal(normalizeSpellWord("bad word!"), "");
      assert.deepEqual(normalizeSpellDictionary(["Alpha", "alpha", "beta"]), ["alpha", "beta"]);

      store.updateSettings({ spellAutoCorrect: false, spellDictionaryAdd: "Flurbnix" });
      store.updateSettings({ spellDictionaryAdd: "glorb" });
      assert.equal(store.state.settings.spellAutoCorrect, false);
      assert.deepEqual(store.state.settings.spellDictionary, ["flurbnix", "glorb"]);

      const reloaded = new StateStore({ dataDir: dir });
      assert.equal(reloaded.state.settings.spellAutoCorrect, false);
      assert.deepEqual(reloaded.state.settings.spellDictionary, ["flurbnix", "glorb"]);

      assert.throws(() => reloaded.updateSettings({ spellAutoCorrect: "yes" }));
      assert.throws(() => reloaded.updateSettings({ spellDictionaryAdd: "bad 123!" }));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("license notices recorded and styles.css never uses overflow-x: auto or scroll", () => {
    const notice = fs.readFileSync(path.join(ROOT, "docs", "SPELL_NOTICE.md"), "utf8");
    const tpl = fs.readFileSync(path.join(ROOT, "THIRD_PARTY_LICENSES.md"), "utf8");
    const css = fs.readFileSync(path.join(ROOT, "web", "styles.css"), "utf8");
    assert.ok(notice.includes("Kevin Atkinson") && notice.includes("Benjamin Titze") && notice.includes("Wolf Garbe") && notice.includes("CC BY 3.0"));
    assert.ok(tpl.includes("web/spell_dict.txt") && tpl.includes("docs/SPELL_NOTICE.md"));
    assert.ok(!/overflow-x\s*:\s*(auto|scroll)\b/i.test(css), "forbidden overflow-x rule");
  });
});
