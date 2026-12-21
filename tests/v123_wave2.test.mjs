// v1.2.3 Wave 2: Discord-style Keybinds (model, strict server validation, live wiring), visual layout editor + layout
// settings, 11 background patterns / chat-only scope / window effect / edge borders, close to tray + notifications +
// start with Windows settings, zero-flash bootstrap, Ctrl+K Quick Search and Export chat to Markdown.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as K from "../web/keybinds.js";
import { fuzzyScore, rankItems } from "../web/quick_search.js";
import * as F from "../web/flex_tree.js";
import { gestureCombo, DEFAULT_BINDINGS } from "../web/flex_dock.js";
import { PATTERN_LABELS, DEFAULT_APPEARANCE as WEB_APPEARANCE, BG_SCOPE_LABELS, WINDOW_EFFECT_LABELS } from "../web/customizer.js";
import { PATTERNS, BG_SCOPES, WINDOW_EFFECTS, DEFAULT_APPEARANCE, normalizeAppearance, migrateAppearance } from "../server/appearance.mjs";
import { StateStore, normalizeUiSettings, DEFAULT_WINDOW_SETTINGS } from "../server/state_store.mjs";
import { threadToMarkdown, markdownFileName, uiBootstrap, safeScriptJson, injectBootstrap } from "../server/chat_export.mjs";
import { threadMenu } from "../web/menu_items.js";
import { normalizeItems } from "../web/context_menu.js";
import { startServer } from "../server/index.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(root, ...p), "utf8");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "hmd-w2-"));

describe("v1.2.3 Wave 2: keybinds model", () => {
  test("every spec action exists, grouped in the three Discord-style groups", () => {
    const ids = K.KEYBIND_ACTIONS.map((a) => a.id);
    for (const id of ["divider.stepDown", "divider.equalize", "layout.editor", "layout.emergencyReset", "layout.dockPane", "layout.undo", "layout.mirror", "layout.lock",
      "nav.quickSearch", "nav.cycleTabs", "nav.panel1", "nav.panel6", "nav.zoomIn", "nav.zoomOut", "nav.zoomReset", "nav.newThread", "nav.settings",
      "hive.startPause", "hive.fullTilt", "hive.normal", "hive.windDown", "hive.voice", "hive.metrics", "hive.quit"]) assert.ok(ids.includes(id), id);
    assert.deepEqual(K.KEYBIND_GROUPS.map((g) => g[1]), ["Layout & Docking", "Navigation & Panels", "Hive & App"]);
    for (const a of K.KEYBIND_ACTIONS) assert.ok(K.KEYBIND_GROUPS.some(([g]) => g === a.group), a.id);
    assert.equal(new Set(ids).size, ids.length, "unique action ids");
  });
  test("defaults: Alt+L, Ctrl+Alt+Shift+L, Ctrl+MiddleClick, Ctrl+Z, Ctrl+K, Ctrl+Tab, Ctrl+Alt+1..6, Ctrl+= / - / 0, divider double-click", () => {
    const by = Object.fromEntries(K.DEFAULT_KEYBINDS.map((r) => [r.action, r.shortcut]));
    assert.deepEqual([by["layout.editor"], by["layout.emergencyReset"], by["layout.dockPane"], by["layout.undo"], by["nav.quickSearch"], by["nav.cycleTabs"], by["divider.stepDown"]],
      ["Alt+L", "Ctrl+Alt+Shift+L", "Ctrl+MiddleClick", "Ctrl+Z", "Ctrl+K", "Ctrl+Tab", "DblClick"]);
    for (let i = 1; i <= 6; i++) assert.equal(by[`nav.panel${i}`], `Ctrl+Alt+${i}`);
    assert.deepEqual([by["nav.zoomIn"], by["nav.zoomOut"], by["nav.zoomReset"], by["nav.settings"]], ["Ctrl+=", "Ctrl+-", "Ctrl+0", "Ctrl+,"]);
    assert.equal(K.findConflicts(K.DEFAULT_KEYBINDS).size, 0, "the defaults never conflict");
    assert.deepEqual(K.normalizeKeybinds(K.defaultKeybinds()), K.defaultKeybinds(), "defaults pass strict validation");
  });
  test("shortcut grammar: canonical modifier order, F-keys alone, gestures, readable errors", () => {
    assert.equal(K.normalizeShortcut("shift+alt+ctrl+l"), "Ctrl+Alt+Shift+L");
    assert.equal(K.normalizeShortcut("Control+k"), "Ctrl+K");
    assert.equal(K.normalizeShortcut("F8"), "F8");
    assert.equal(K.normalizeShortcut("Ctrl+DblClick"), "Ctrl+DblClick");
    assert.equal(K.normalizeShortcut(""), "");
    for (const [bad, re] of [["K", /needs Ctrl, Alt or Win/], ["Shift+K", /needs/], ["Ctrl+Ctrl+K", /repeated/], ["Hyper+K", /unknown or repeated modifier/], ["Ctrl+Banana", /unknown key/], [42, /must be text/]]) {
      assert.throws(() => K.normalizeShortcut(bad), re, String(bad));
    }
  });
  test("each action only takes the right kind of trigger", () => {
    assert.equal(K.shortcutFitsAction("DblClick", "divider.equalize"), true);
    assert.equal(K.shortcutFitsAction("Ctrl+K", "divider.equalize"), false, "divider actions are mouse gestures");
    assert.equal(K.shortcutFitsAction("Ctrl+MiddleClick", "layout.dockPane"), true);
    assert.equal(K.shortcutFitsAction("Ctrl+D", "layout.dockPane"), true, "pane actions also take a key (hovered pane)");
    assert.equal(K.shortcutFitsAction("DblClick", "layout.dockPane"), false);
    assert.equal(K.shortcutFitsAction("Ctrl+MiddleClick", "nav.quickSearch"), false);
  });
  test("strict normalize (server) vs lenient migrate (load)", () => {
    for (const [bad, re] of [[{}, /must be a list/], [[{ id: "a", action: "nope", shortcut: "" }], /unknown action/], [[{ id: "a", action: "hive.quit", shortcut: "Q" }], /needs/],
      [[{ id: "a", action: "hive.quit", shortcut: "Ctrl+Q", enabled: "yes" }], /enabled/], [[{ id: "a b", action: "hive.quit", shortcut: "" }], /id must be/],
      [[{ id: "a", action: "hive.quit", shortcut: "", extra: 1 }], /unknown field/], [[{ id: "a", action: "hive.quit", shortcut: "" }, { id: "a", action: "hive.voice", shortcut: "" }], /duplicate/],
      [Array.from({ length: 65 }, (_, i) => ({ id: `r${i}`, action: "hive.quit", shortcut: "" })), /at most 64/]]) {
      assert.throws(() => K.normalizeKeybinds(bad), re);
    }
    assert.deepEqual(K.normalizeKeybinds([{ id: "x", action: "hive.quit", shortcut: "ctrl+q" }]), [{ id: "x", action: "hive.quit", shortcut: "Ctrl+Q", enabled: true }]);
    assert.deepEqual(K.migrateKeybinds(null), K.defaultKeybinds(), "missing -> defaults (backward compatible)");
    assert.deepEqual(K.migrateKeybinds([{ id: "a", action: "zzz" }, { id: "b", action: "hive.quit", shortcut: "Ctrl+Q", enabled: false }]), [{ id: "b", action: "hive.quit", shortcut: "Ctrl+Q", enabled: false }]);
    assert.deepEqual(K.migrateKeybinds([]), [], "an empty list stays empty (the user deleted every row)");
  });
  test("conflicts: two ENABLED rows, same shortcut, same scope", () => {
    const rows = [...K.defaultKeybinds(), { id: "x", action: "hive.quit", shortcut: "Ctrl+K", enabled: true }, { id: "y", action: "hive.voice", shortcut: "Ctrl+K", enabled: false },
      { id: "z", action: "divider.equalize", shortcut: "Ctrl+MiddleClick", enabled: true }];
    assert.deepEqual([...K.findConflicts(rows)].sort(), ["def-nav.quickSearch", "x"], "disabled rows and other scopes (divider vs pane gesture) never conflict");
  });
  test("live key map: first enabled row wins; gestures go to the dock engine", () => {
    const rows = [{ id: "a", action: "divider.equalize", shortcut: "DblClick", enabled: true }, { id: "b", action: "divider.stepDown", shortcut: "DblClick", enabled: true },
      { id: "c", action: "layout.dockPane", shortcut: "Alt+MiddleClick", enabled: true }, { id: "d", action: "hive.quit", shortcut: "Ctrl+Q", enabled: true }, { id: "e", action: "hive.voice", shortcut: "Ctrl+Q", enabled: true },
      { id: "f", action: "nav.zoomIn", shortcut: "", enabled: true }, { id: "g", action: "layout.mirror", shortcut: "Ctrl+M", enabled: false }];
    const m = K.buildKeymap(rows);
    assert.deepEqual(m.divider, { DblClick: "equalize" });
    assert.deepEqual(m.pane, { "Alt+MiddleClick": "dockClosed" });
    assert.deepEqual([...m.keys], [["Ctrl+Q", "hive.quit"]]);
    assert.equal(K.shortcutFor(rows, "hive.quit"), "Ctrl+Q"); assert.equal(K.shortcutFor(rows, "layout.mirror"), "");
  });
  test("keyboard events -> combos (layout independent, numpad + shift-plus handled)", () => {
    assert.equal(K.comboFromKeyEvent({ key: "k", code: "KeyK", ctrlKey: true }), "Ctrl+K");
    assert.equal(K.comboFromKeyEvent({ key: "L", code: "KeyL", ctrlKey: true, altKey: true, shiftKey: true }), "Ctrl+Alt+Shift+L");
    assert.equal(K.comboFromKeyEvent({ key: "+", code: "NumpadAdd", ctrlKey: true }), "Ctrl+=");
    assert.equal(K.comboFromKeyEvent({ key: "-", code: "Minus", ctrlKey: true }), "Ctrl+-");
    assert.equal(K.comboFromKeyEvent({ key: "1", code: "Digit1", ctrlKey: true, altKey: true }), "Ctrl+Alt+1");
    assert.equal(K.comboFromKeyEvent({ key: "Tab", code: "Tab", ctrlKey: true, shiftKey: true }), "Ctrl+Shift+Tab");
    assert.equal(K.comboFromKeyEvent({ key: "Control", code: "ControlLeft", ctrlKey: true }), null, "bare modifier");
    assert.equal(K.gestureFromEvent({ ctrlKey: true }, "MiddleClick"), "Ctrl+MiddleClick");
    assert.equal(gestureCombo({ altKey: true, shiftKey: true }, "DblClick"), "Alt+Shift+DblClick", "flex_dock uses the same grammar");
    assert.deepEqual(K.shortcutParts("Ctrl+MiddleClick"), ["Ctrl", "Middle-click"]);
    assert.equal(K.isTypingTarget({ tagName: "TEXTAREA" }), true); assert.equal(K.isTypingTarget({ tagName: "DIV" }), false);
  });
});

describe("v1.2.3 Wave 2: settings persisted + validated in state.json", () => {
  test("fresh state: default keybinds, closeToTray ON (× hides to tray), trayNotifications ON, startWithWindows OFF", () => {
    const dir = tmp();
    const s = new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "none.json") });
    assert.deepEqual(s.state.settings.keybinds, K.defaultKeybinds());
    // v1.3.1 GPU design rules: hardwareAcceleration defaults ON (default-off is banned)
    assert.deepEqual(DEFAULT_WINDOW_SETTINGS, { closeToTray: true, trayNotifications: true, startWithWindows: false, hardwareAcceleration: true });
    for (const [k, v] of Object.entries(DEFAULT_WINDOW_SETTINGS)) assert.equal(s.state.settings[k], v, k);
  });
  test("closeToTray: existing installs keep ON, missing value defaults ON, and the user's OFF toggle survives reloads", () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ settings: { style: "minimal", closeToTray: true } }));
    let s = new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "none.json") });
    assert.equal(s.state.settings.closeToTray, true, "an existing install on the ON default is never forced off");
    s.updateSettings({ closeToTray: false });
    s.flush();
    s = new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "none.json") });
    assert.equal(s.state.settings.closeToTray, false, "an explicit OFF toggle is kept across restarts");
    const legacy = tmp();
    fs.writeFileSync(path.join(legacy, "state.json"), JSON.stringify({ settings: { style: "minimal" } }));
    assert.equal(new StateStore({ dataDir: legacy, swarmStatePath: path.join(dir, "none.json") }).state.settings.closeToTray, true, "a state file without the key defaults ON");
    const fresh = new StateStore({ dataDir: tmp(), swarmStatePath: path.join(dir, "none.json") });
    assert.equal(fresh.state.settings.closeToTray, true);
  });
  test("updateSettings validates strictly and survives a reload; old state files get the defaults", () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ settings: { style: "minimal", keybinds: [{ id: "old", action: "hive.quit", shortcut: "Ctrl+Q" }, { id: "bad", action: "removed.action" }], closeToTray: "maybe" } }));
    let s = new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "none.json") });
    assert.deepEqual(s.state.settings.keybinds, [{ id: "old", action: "hive.quit", shortcut: "Ctrl+Q", enabled: true }, { id: "def-hive.fixGrammar", action: "hive.fixGrammar", shortcut: "Alt+Shift+G", enabled: true }], "broken rows dropped, valid kept; v1.2.31 later default (Fix grammar) offered once");
    assert.deepEqual(s.state.settings.keybindDefaultsSeen, ["def-hive.fixGrammar"]);
    assert.equal(s.state.settings.closeToTray, true, "invalid stored value -> default");
    s.updateSettings({ keybinds: [{ id: "k1", action: "nav.quickSearch", shortcut: "ctrl+p", enabled: true }], closeToTray: false, trayNotifications: false, startWithWindows: true });
    for (const bad of [{ closeToTray: 1 }, { startWithWindows: "on" }, { trayNotifications: null }, { keybinds: [{ id: "x", action: "nav.quickSearch", shortcut: "DblClick" }] }]) {
      assert.throws(() => s.updateSettings(bad), Error, JSON.stringify(bad));
    }
    s = new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "none.json") });
    assert.deepEqual(s.state.settings.keybinds, [{ id: "k1", action: "nav.quickSearch", shortcut: "Ctrl+P", enabled: true }], "a removed later default stays removed after reload");
    assert.deepEqual([s.state.settings.closeToTray, s.state.settings.trayNotifications, s.state.settings.startWithWindows], [false, false, true]);
    assert.deepEqual(normalizeUiSettings({ closeToTray: true }), { closeToTray: true });
  });
});

describe("v1.2.3 Wave 2: visual layout appearance controls", () => {
  test("11 background patterns (5 original + 6 new), web labels == server list, every one styled + previewed", () => {
    assert.deepEqual([...PATTERNS], ["none", "hex", "dots", "carbon", "topo", "circuit", "grid", "diagonal", "honeyfine", "waves", "stars"]);
    assert.deepEqual(Object.keys(PATTERN_LABELS), [...PATTERNS]);
    assert.equal(PATTERNS.filter((p) => p !== "none").length, 10);
    const css = read("web", "styles.css");
    for (const p of PATTERNS.filter((x) => x !== "none")) {
      assert.match(css, new RegExp(`body\\[data-pattern="${p}"\\][^{]*\\{ --pat:`), `${p} pattern variable`);
      assert.match(css, new RegExp(`\\.pat-prev\\[data-pat="${p}"\\]`), `${p} preview`);
    }
  });
  test("bgScope / windowEffect / edgeBorders / edgeBorderColor: defaults, validation, migrate", () => {
    assert.deepEqual([DEFAULT_APPEARANCE.bgScope, DEFAULT_APPEARANCE.windowEffect, DEFAULT_APPEARANCE.edgeBorders, DEFAULT_APPEARANCE.edgeBorderColor], ["app", "none", false, ""]);
    assert.deepEqual({ ...WEB_APPEARANCE, providerColors: {} }, { ...DEFAULT_APPEARANCE, providerColors: {} }, "web + server defaults identical");
    assert.deepEqual([...BG_SCOPES], Object.keys(BG_SCOPE_LABELS)); assert.deepEqual([...WINDOW_EFFECTS], Object.keys(WINDOW_EFFECT_LABELS));
    const a = normalizeAppearance({ bgScope: "chat", windowEffect: "mica", edgeBorders: true, edgeBorderColor: "#AABBCC", pattern: "stars" });
    assert.deepEqual([a.bgScope, a.windowEffect, a.edgeBorders, a.edgeBorderColor, a.pattern], ["chat", "mica", true, "#aabbcc", "stars"]);
    assert.equal(normalizeAppearance({ edgeBorderColor: "" }, a).edgeBorderColor, "", "reset to the theme color");
    for (const [bad, re] of [[{ bgScope: "pane" }, /bgScope/], [{ windowEffect: "blur" }, /windowEffect/], [{ edgeBorders: 1 }, /edgeBorders/], [{ edgeBorderColor: "red" }, /edgeBorderColor/], [{ pattern: "plaid" }, /pattern/]]) assert.throws(() => normalizeAppearance(bad), re);
    assert.equal(migrateAppearance({ windowEffect: "neon", bgScope: "chat" }).windowEffect, "none"); assert.equal(migrateAppearance({ bgScope: "chat" }).bgScope, "chat");
  });
  test("chat-only scope, window effect and edge borders are wired in CSS + the customizer", () => {
    const css = read("web", "styles.css"); const cz = read("web", "customizer.js");
    assert.match(css, /body\[data-bg-scope="chat"\] \.app-bg \{ background-image: none; \}/);
    assert.match(css, /body\[data-bg-scope="chat"\]\[data-surface="pattern"\] \.dock-pane\[data-active="chat"\] > \.dock-body/);
    assert.match(css, /body\[data-surface="image"\] \.app-bg \{ background-image: var\(--bg-img\)/);
    assert.match(css, /body\.edge-borders \.dock-pane \{ box-shadow: inset 0 0 0 1px var\(--edge-border, var\(--line\)\)/);
    assert.match(css, /body\.win-effect-live/);
    for (const s of ["b.dataset.bgScope", "b.dataset.winEffect", 'classList.toggle("edge-borders"', '"--bg-img"']) assert.ok(cz.includes(s), s);
    const app = read("web", "app.js");
    assert.match(app, /shellInvoke\("win_set_window_effect", \{ effect \}\)/);
    const sm = read("web", "settings_modal.js");
    for (const s of ["data-bgscope", 'data-apsel="windowEffect"', 'data-apb="edgeBorders"', 'data-apclr="edgeBorderColor"', 'orng("gap"', 'orng("padding"', 'orng("radius"', 'orng("titleBarH"', 'orng("topBarH"']) assert.ok(sm.includes(s), s);
  });
});

describe("v1.2.3 Wave 2: layout editor + layout settings", () => {
  const minimal = F.builtinTree("Minimalist Gen 1");
  test("moveChild op reorders a split's children with their sizes; refused at the ends and while locked", () => {
    const L = { ...F.defaultLayout(), profiles: {} };
    const i = minimal.children.length > 1 ? 0 : null; assert.notEqual(i, null);
    const r = F.applyLayoutOp(L, { kind: "moveChild", path: [0], delta: 1 });
    assert.equal(r.changed, true);
    const t = F.activeTree(r.layout);
    assert.deepEqual(F.listPanels(t.children[1]), F.listPanels(minimal.children[0]));
    assert.equal(t.children[1].type, minimal.children[0].type);
    assert.equal(F.applyLayoutOp(L, { kind: "moveChild", path: [0], delta: -1 }).changed, false, "first child cannot move up");
    assert.equal(F.applyLayoutOp({ ...L, locked: true }, { kind: "moveChild", path: [0], delta: 1 }).reason, "locked");
    assert.equal(F.moveChild(minimal, [], 1), minimal, "the root never moves");
  });
  test("settings: profile actions, damping margin, per-panel table, arrangement tree, keybinds + window tabs", () => {
    const sm = read("web", "settings_modal.js");
    for (const s of ["data-pdup", "data-pexp1", "L.renameBuiltin(from, inp.value)", "data-prestore", "Restore all defaults", "data-lmargin", "L.setMargin(", "data-pvis", "data-pcol", "data-prail", 'data-pmin="${p}:w"', 'data-pmin="${p}:h"', "Icons only / Rail",
      "data-amove", "data-amirror", "data-areset", "data-asnap", "data-aeditor", "createKeybindsEditor(c,", '["keybinds", "Keybinds"]', '["window", "Window, Tray & Startup"]', 'data-wflag="closeToTray"', 'data-wflag="trayNotifications"', 'data-wflag="startWithWindows"', "data-wquit"]) assert.ok(sm.includes(s), s);
  });
  test("Alt+L editor: pane cards (Dock / Collapse / Rail / Popout) + toolbar (Snap 0/1/2/5/10, Mirror, Default, Cancel, Save, + Panel)", () => {
    const app = read("web", "app.js");
    for (const s of ["function openLayoutEditor()", "function closeLayoutEditor(save)", "function drawEditorCards()", 'data-le="dock"', 'data-le="collapse"', 'data-le="rail"', 'data-le="pop"', "data-leb-snap", "[0, 1, 2, 5, 10]",
      'data-leb="mirror"', 'data-leb="default"', 'data-leb="add"', 'data-leb="cancel"', 'data-leb="save"', "commitLayout(ed.snapshot, { profileChange: true })", "onRender: () => afterDockRender()"]) assert.ok(app.includes(s), s);
    const css = read("web", "styles.css");
    for (const s of [".le-card", ".le-bar", "body.layout-editing", ".pane-zoom-chip", ".qs-back", ".kb-row", ".kb-pill", ".ptable", ".atree"]) assert.ok(css.includes(s), s);
    assert.doesNotMatch(css, /\boverflow-x\s*:\s*(?:auto|scroll)\b/, "still zero horizontal scrollbars");
  });
  test("emergency reset + per-pane zoom (Ctrl+wheel, saved per pane, resettable)", () => {
    const app = read("web", "app.js");
    assert.match(app, /function emergencyLayoutReset\(\)[\s\S]{0,600}deleteProfile\(\{ \.\.\.l, locked: false, active: name \}, name\)/);
    assert.match(app, /addEventListener\("wheel", \(e\) => \{[\s\S]{0,300}if \(!e\.ctrlKey[\s\S]{0,400}\}, \{ passive: false \}\)/);
    assert.match(app, /const ZOOM_KEY = "hmd_pane_zoom"; const ZOOM = \{ min: 50, max: 200, step: 10 \}/);
    assert.match(app, /el\.style\.zoom = /); assert.ok(app.includes("function resetPaneZoom()"));
  });
});

describe("v1.2.3 Wave 2: live keybind wiring", () => {
  const app = read("web", "app.js"); const dock = read("web", "flex_dock.js");
  test("one dispatcher runs every keyboard shortcut from the user's rows; recorder + text fields respected", () => {
    assert.match(app, /const combo = comboFromKeyEvent\(e\); if \(!combo\) return;\s*let id = keymap\.keys\.get\(combo\);/);
    assert.match(app, /if \(e\.defaultPrevented \|\| keybindRecorder\.active \|\| e\.isComposing\) return;/);
    assert.match(app, /if \(a\.text === false && isTypingTarget\(document\.activeElement\)\) return;/);
    for (const id of K.KEYBIND_ACTIONS.filter((a) => a.kind !== "divider" && !a.panel).map((a) => a.id)) assert.ok(app.includes(`case "${id}":`), `${id} handled`);
    assert.match(app, /default: return a\?\.panel \? togglePanelSlot\(a\.panel\) : false;/);
    assert.doesNotMatch(app, /e\.key === ","\) \{ e\.preventDefault\(\); settings\.open/, "no hard-coded Ctrl+, left");
    assert.match(app, /dock\.setGestures\(\{ divider: keymap\.divider, pane: keymap\.pane \}\)/);
    assert.match(app, /api\("\/api\/settings", \{ keybinds: keybindRows \}\)/);
  });
  test("dock engine: divider double-click + middle-click gestures come from the gesture map (defaults unchanged)", () => {
    assert.deepEqual(DEFAULT_BINDINGS, { "divider.dblclick": "stepDown", "pane.ctrlMiddle": "dockClosed", "layout.undo": "undo" });
    assert.match(dock, /setGestures\(map\) \{/);
    assert.match(dock, /gestures\.divider\?\.\[gestureCombo\(e, "DblClick"\)\]/);
    assert.match(dock, /gestureCombo\(e, "MiddleClick"\)/);
    assert.match(dock, /try \{ onRender\?\.\(\); \}/);
  });
});

describe("v1.2.3 Wave 2: quick search", () => {
  test("fuzzy / substring scoring", () => {
    assert.equal(fuzzyScore("", "x"), 0);
    assert.equal(fuzzyScore("zzz", "Chat"), null);
    assert.ok(fuzzyScore("ter", "CLI Terminal") > 0);
    assert.ok(fuzzyScore("clt", "CLI Terminal") > 0, "in-order subsequence");
    assert.equal(fuzzyScore("tlc", "CLI Terminal"), null, "out of order");
    assert.ok(fuzzyScore("chat", "Chat") > fuzzyScore("chat", "Big old chat history"), "exact / early beats late");
    assert.ok(fuzzyScore("bee panel", "Bees panel") > 0, "every word must match");
    assert.equal(fuzzyScore("bee xyz", "Bees panel"), null);
  });
  test("ranking across threads, projects, panels, settings", () => {
    const items = [{ kind: "settings", label: "Keybinds" }, { kind: "thread", label: "Fix keyboard bug", sub: "imported · claude" }, { kind: "panel", label: "Terminal" }, { kind: "project", label: "Keyhole", keywords: "C:/x" }];
    assert.deepEqual(rankItems(items, "").map((i) => i.kind), ["thread", "project", "panel", "settings"], "empty query: kind order");
    const key = rankItems(items, "key").map((i) => i.label);
    assert.deepEqual(key.slice(0, 2).sort(), ["Keybinds", "Keyhole"], "word-start matches first (the shorter label wins the tie)");
    assert.equal(key[2], "Fix keyboard bug"); assert.equal(key.length, 3, "Terminal does not match");
    assert.deepEqual(rankItems(items, "claude").map((i) => i.label), ["Fix keyboard bug"], "matches the sub line too (imported chats)");
    assert.equal(rankItems(items, "zzzz").length, 0);
  });
  test("wiring: Ctrl+K palette lists every thread (imported too), project, panel, settings tab", () => {
    const app = read("web", "app.js");
    for (const s of ["createQuickSearch({", 'kind: "thread"', "imported · ${t.importedFrom}", 'kind: "project"', 'kind: "panel"', "settingsSearchIndex().map(", "settings.open(x.sec, { leaf: x.id })", 'case "nav.quickSearch": return quickSearch.toggle();']) assert.ok(app.includes(s), s);
    const qs = read("web", "quick_search.js");
    for (const s of ['"ArrowDown"', '"Enter"', '"Escape"']) assert.ok(qs.includes(s), s);
  });
});

describe("v1.2.3 Wave 2: export chat to Markdown + zero-flash bootstrap", () => {
  test("markdown: title, metadata, speaker labels, timestamps, bodies; safe file names", () => {
    const md = threadToMarkdown({ title: "Plan\nv2", createdAt: Date.UTC(2026, 0, 2, 3, 4, 5) }, [
      { role: "user", text: "hello", at: Date.UTC(2026, 0, 2, 3, 5, 0) }, { role: "assistant", text: "## hi\r\nthere", at: Date.UTC(2026, 0, 2, 3, 6, 0) }, { role: "worker", text: "", meta: { worker: "codex" } },
    ], { displayName: "Me", projectName: "Hive", now: Date.UTC(2026, 0, 3) });
    assert.match(md, /^# Plan v2\n/);
    assert.match(md, /- \*\*Project:\*\* Hive/); assert.match(md, /- \*\*Messages:\*\* 3/);
    assert.match(md, /### Me — 2026-01-02 03:05:00 UTC\n\nhello\n/);
    assert.match(md, /### Queen Bee — 2026-01-02 03:06:00 UTC\n\n## hi\nthere\n/);
    assert.match(md, /### Worker · codex\n\n_\(empty message\)_/);
    assert.equal(markdownFileName('a<b>:c"/d\\e|f?g*'), "a b c d e f g.md");
    assert.equal(markdownFileName("CON"), "chat.md"); assert.equal(markdownFileName(""), "chat.md"); assert.equal(markdownFileName("x".repeat(200)).length, 83);
  });
  test("bootstrap JSON: only public UI settings, script-safe", () => {
    const b = uiBootstrap({ style: "command", palette: "cyan", appearance: { pattern: "hex" }, layout: { active: "X" }, cliOverrides: { claude: "C:/secret" }, voice: { mode: "realtime" }, displayName: "Name", keybinds: [] });
    assert.deepEqual(Object.keys(b).sort(), ["appearance", "layout", "palette", "style", "v"]);
    const j = safeScriptJson({ a: "</script><!--x", b: "\u2028" });
    assert.ok(!j.includes("</") && !j.includes("<!--") && !j.includes("\u2028"));
    assert.deepEqual(JSON.parse(j), { a: "</script><!--x", b: "\u2028" }, "still valid JSON with the same content");
    const html = injectBootstrap('<html><body data-x="1"><p>hi</p></body></html>', { a: 1 });
    assert.match(html, /<body data-x="1">\n<script id="hmdBootstrap" type="application\/json">\{"a":1\}<\/script><p>hi<\/p>/);
    const idx = read("web", "index.html");
    assert.ok(idx.indexOf('<script src="/boot_theme.js"></script>') > idx.indexOf("<body") && idx.indexOf('<script src="/boot_theme.js"></script>') < idx.indexOf('id="appBg"'), "pre-paint script before any visible markup");
    assert.match(read("web", "boot_theme.js"), /getElementById\("hmdBootstrap"\)/);
    assert.match(read("web", "app.js"), /applyBootstrap\(\); \/\/ v1\.2\.3 Wave 2/);
  });

  describe("server endpoints", () => {
    const TOKEN = "w".repeat(64);
    let app; let dir;
    before(async () => {
      dir = tmp();
      app = await startServer({
        port: 0, dataDir: path.join(dir, "data"), swarmStatePath: path.join(dir, "swarm.json"), homeDir: dir, accessToken: TOKEN, startScheduler: false,
        discover: async () => ({ clis: {}, local: {}, providers: {} }), agyRunner: async () => ({ ok: false, providers: {}, buckets: {} }),
      });
    });
    after(async () => { await app?.close(); });
    test("GET / injects the bootstrap (style, palette, appearance, layout) and never the token / keys / paths", async () => {
      app.store.updateSettings({ style: "command", palette: "cyan", cliOverrides: { claude: "secret-path-xyz" }, appearance: { pattern: "circuit", surface: "pattern" } });
      const r = await fetch(`${app.url}/`);
      assert.equal(r.status, 200);
      assert.match(r.headers.get("content-type"), /text\/html/);
      const html = await r.text();
      const m = /<script id="hmdBootstrap" type="application\/json">([\s\S]*?)<\/script>/.exec(html);
      assert.ok(m, "bootstrap present");
      const data = JSON.parse(m[1]);
      assert.equal(data.style, "command"); assert.equal(data.palette, "cyan"); assert.equal(data.appearance.pattern, "circuit"); assert.ok(data.layout.profiles);
      assert.ok(!html.includes(TOKEN) && !html.includes("secret-path-xyz"), "no token, no CLI paths");
      assert.ok(html.indexOf('id="hmdBootstrap"') < html.indexOf("boot_theme.js"));
    });
    test("GET /api/threads/<id>/markdown: token required, attachment named after the thread", async () => {
      const t = app.store.addThread({ title: "Release notes: v1.2.3?" });
      app.store.addMessage(t.id, { role: "user", text: "ship it" });
      app.store.addMessage(t.id, { role: "assistant", text: "Shipped." });
      assert.equal((await fetch(`${app.url}/api/threads/${t.id}/markdown`)).status, 401);
      const r = await fetch(`${app.url}/api/threads/${t.id}/markdown`, { headers: { "x-hivemind-token": TOKEN } });
      assert.equal(r.status, 200);
      assert.match(r.headers.get("content-type"), /text\/markdown/);
      assert.match(r.headers.get("content-disposition"), /attachment; filename="Release notes v1.2.3.md"; filename\*=UTF-8''Release%20notes%20v1\.2\.3\.md/);
      const md = await r.text();
      assert.match(md, /^# Release notes: v1\.2\.3\?/); assert.match(md, /### You — .*\n\nship it/); assert.match(md, /### Queen Bee — .*\n\nShipped\./);
      assert.equal((await fetch(`${app.url}/api/threads/nope/markdown`, { headers: { "x-hivemind-token": TOKEN } })).status, 404);
    });
    test("settings API accepts keybinds + window switches and refuses bad ones", async () => {
      const post = (body) => fetch(`${app.url}/api/settings`, { method: "POST", headers: { "content-type": "application/json", "x-hivemind-token": TOKEN }, body: JSON.stringify(body) });
      const ok = await post({ keybinds: K.defaultKeybinds(), closeToTray: false, trayNotifications: true, startWithWindows: false });
      assert.equal(ok.status, 200);
      assert.equal((await ok.json()).closeToTray, false);
      const bad = await post({ keybinds: [{ id: "a", action: "hive.quit", shortcut: "Q" }] });
      assert.equal(bad.status, 400);
    });
  });
});

describe("v1.2.3 Wave 2: tray / exit / notifications in the web UI", () => {
  const app = read("web", "app.js");
  test("in-app Exit (Layout menu + Settings + keybind + Quick Search) uses the true-exit shell command", () => {
    assert.match(app, /async function quitApp\(\) \{\s*if \(IN_SHELL\) \{ try \{ await shellInvoke\("win_quit"\); return; \}/);
    assert.match(app, /data-lm="exit" class="lm-exit">⏻ Exit Hivemind Desktop/);
    assert.match(app, /else if \(k === "exit"\) quitApp\(\);/);
    assert.match(app, /case "hive\.quit": return quitApp\(\);/);
    assert.match(read("web", "settings_modal.js"), /data-wquit>⏻ Exit Hivemind Desktop/);
  });
  test("close to tray + start with Windows are pushed live to the shell", () => {
    assert.match(app, /shellInvoke\("win_set_close_to_tray", \{ enabled: ctt \}\)/);
    assert.match(app, /shellInvoke\("win_set_start_with_windows", \{ enabled: Boolean\(on\) \}\)/);
    assert.match(app, /shellInvoke\("win_get_start_with_windows"\)/);
  });
  test("quiet notifications only while hidden / unfocused: worker done / failed + approval requests; toggleable", () => {
    assert.match(app, /if \(POPOUT \|\| S\.st\?\.settings\?\.trayNotifications === false\) return;\s*if \(!document\.hidden && document\.hasFocus\(\)\) return;/);
    assert.match(app, /shellInvoke\("win_notify", \{ title, body \}\)\.catch\(\(\) => webNotify\(title, body\)\)/);
    assert.match(app, /\["done", "failed"\]\.includes\(w\.status\)/);
    assert.match(app, /on\("worker", \(w\) => notifyWorker\(w\)\)/); assert.match(app, /on\("approval", \(d\) => notifyApproval\(d\)\)/);
    assert.match(app, /new Notification\(title, \{ body, tag: `hmd-\$\{title\}`, silent: true \}\)/);
  });
  test("a second launch brings the running (tray-hidden) instance back instead of doing nothing", () => {
    const lib = read("src-tauri", "src", "lib.rs");
    assert.match(lib, /== ERROR_ALREADY_EXISTS;\s*if already \{\s*surface_running_instance\(\);/);
    assert.match(lib, /fn surface_running_instance\(\) \{[\s\S]*FindWindowExW[\s\S]*QueryFullProcessImageNameW[\s\S]*SW_RESTORE[\s\S]*SetForegroundWindow/);
  });
  test("thread menu: Export as Markdown", () => {
    const calls = [];
    const item = normalizeItems(threadMenu({ id: "t1", title: "T" }, { exportMarkdown: (t) => calls.push(t.id) })).find((i) => i.label === "Export as Markdown");
    item.action(); assert.deepEqual(calls, ["t1"]);
    assert.match(app, /exportMarkdown: \(t\) => exportThreadMarkdown\(t\)/);
    assert.match(app, /\/api\/threads\/\$\{encodeURIComponent\(t\.id\)\}\/markdown/);
  });
  test("hard constraints: version 1.3.0, zero npm dependencies, this suite in npm test", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.match(pkg.version, /^\d+\.\d+\.\d+$/); assert.deepEqual(Object.keys(pkg.dependencies || {}), []); assert.deepEqual(Object.keys(pkg.devDependencies || {}), []);
    assert.match(pkg.scripts.test, /tests\/v123_wave2\.test\.mjs/); assert.match(pkg.scripts.test, /tests\/v123_wave2_shell\.test\.mjs/);
  });
});
