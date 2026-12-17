// v1.3.19: permanent Tauri ACL parity guard (every registered #[tauri::command] must appear in
// src-tauri/build.rs AND src-tauri/capabilities/default.json), native drag-drop wiring check,
// and trimmed context-sensitive Background right-click submenu + single Explorer image/folder picker.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createBackgrounds } from "../web/bg_slideshow.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");

function extractBracketBlock(src, anchor) {
  const start = src.indexOf(anchor);
  assert.notEqual(start, -1, `missing anchor: ${anchor}`);
  const open = src.indexOf("[", start);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "[") depth++;
    else if (src[i] === "]") {
      depth--;
      if (depth === 0) return src.slice(open + 1, i);
    }
  }
  throw new Error(`unclosed bracket after ${anchor}`);
}

class FakeEl {
  constructor(cls = "", data = {}) {
    this._cls = new Set(String(cls).split(/\s+/).filter(Boolean));
    this.dataset = { ...data };
    this.children = [];
    this.parentElement = null;
    this._root = false;
    const self = this;
    this.classList = {
      contains: (c) => self._cls.has(c),
      add: (...c) => c.forEach((x) => self._cls.add(x)),
      remove: (...c) => c.forEach((x) => self._cls.delete(x)),
    };
    this.style = { setProperty() {}, removeProperty() {}, getPropertyValue: () => "" };
  }
  get offsetWidth() { return 100; }
  get isConnected() { let e = this; while (e) { if (e._root) return true; e = e.parentElement; } return false; }
  setAttribute() {}
  appendChild(c) { c.parentElement = this; this.children.push(c); return c; }
  prepend(c) { c.parentElement = this; this.children.unshift(c); return c; }
  remove() {}
  get firstElementChild() { return this.children[0] || null; }
  _all() { const out = []; const walk = (e) => { for (const c of e.children) { out.push(c); walk(c); } }; walk(this); return out; }
  _match(sel) {
    const m = /^\.([\w-]+)(?:\[data-([\w-]+)\])?$/.exec(sel);
    if (!m || !this._cls.has(m[1])) return false;
    if (!m[2]) return true;
    const k = m[2].replace(/-(\w)/g, (_, c) => c.toUpperCase());
    return this.dataset[k] != null;
  }
  querySelectorAll(sel) { return this._all().filter((e) => e._match(sel)); }
  querySelector() { return null; }
}

function fakeDock() {
  const pane = (id) => { const p = new FakeEl("dock-pane", { active: id }); p.appendChild(new FakeEl("dock-body")); return p; };
  const cell = (child) => { const c = new FakeEl("dock-cell"); c.appendChild(child); return c; };
  const split = (dir, ...cells) => {
    const s = new FakeEl(`dock-split ${dir}`);
    cells.forEach((c, i) => { if (i) s.appendChild(new FakeEl("dock-splitter")); s.appendChild(c); });
    return s;
  };
  const root = new FakeEl("dock-root"); root._root = true;
  root.appendChild(split("row",
    cell(pane("threads")),
    cell(split("col", cell(pane("protocol")), cell(pane("chat")))),
    cell(split("col", cell(pane("bees")), cell(pane("models")))),
  ));
  return root;
}

const fakeDoc = (root) => ({
  addEventListener() {},
  body: { dataset: {} },
  getElementById: (id) => (id === "dock" ? root : null),
  querySelector: () => null,
  querySelectorAll: () => [],
  createElement: () => new FakeEl(),
});

describe("v1.3.19 Tauri ACL parity guard", () => {
  test("every registered #[tauri::command] in lib.rs is whitelisted in build.rs and capabilities/default.json", () => {
    const lib = read("src-tauri", "src", "lib.rs");
    const build = read("src-tauri", "build.rs");
    const caps = JSON.parse(read("src-tauri", "capabilities", "default.json"));

    const handlerRaw = extractBracketBlock(lib, "tauri::generate_handler![")
      .replace(/\/\/[^\n]*/g, "");
    const registered = handlerRaw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => s.split("::").pop().trim());

    const buildRaw = extractBracketBlock(build, "AppManifest::new().commands(&[");
    const buildCmds = new Set([...buildRaw.matchAll(/"([^"]+)"/g)].map((m) => m[1]));
    const capPerms = new Set(caps.permissions || []);

    assert.ok(registered.length >= 20, `expected >= 20 registered commands, got ${registered.length}`);
    assert.ok(registered.includes("win_pick_files"), "win_pick_files must be registered");
    assert.ok(registered.includes("win_pick_image_or_folder"), "win_pick_image_or_folder must be registered");

    const missingBuild = registered.filter((c) => !buildCmds.has(c));
    const missingCaps = registered.filter((c) => !capPerms.has(`allow-${c.replaceAll("_", "-")}`));

    assert.deepEqual(missingBuild, [], `commands missing from src-tauri/build.rs: ${missingBuild.join(", ")}`);
    assert.deepEqual(missingCaps, [], `commands missing allow-* permission in src-tauri/capabilities/default.json: ${missingCaps.join(", ")}`);
  });
});

describe("v1.3.19 native drag-drop & single Explorer picker wiring", () => {
  test("lib.rs emits hmd-file-drop with emit_to and provides win_pick_image_or_folder with Use this folder", () => {
    const lib = read("src-tauri", "src", "lib.rs");
    assert.match(lib, /emit_to\(label,\s*"hmd-file-drop"/, "hmd-file-drop should use window-targeted emit_to");
    assert.doesNotMatch(lib, /window\.emit\("hmd-file-drop"/, "do not use bare window.emit for hmd-file-drop");
    assert.match(lib, /async fn win_pick_image_or_folder\(/);
    assert.match(lib, /IFileDialogCustomize/);
    assert.match(lib, /AddPushButton\([\s\S]*?"Use this folder"/);
  });

  test("web/app.js passes pickImageOrFolder, scales dropZoneAt with cssZoom, and listens to both drop channels with dedup", () => {
    const app = read("web", "app.js");
    assert.match(app, /pickImageOrFolder:[\s\S]*?win_pick_image_or_folder/);
    assert.match(app, /cssZoom\(document\.documentElement\)/);
    assert.match(app, /event:\s*"hmd-file-drop"/);
    assert.match(app, /tauri:\/\/drag-drop/);
    assert.match(app, /lastDropKey/);
  });
});

describe("v1.3.19 trimmed context-sensitive Background right-click menus", () => {
  test("sidebar menu shows only Select image or folder, conditional Clear background, and Background settings", () => {
    const root = fakeDock();
    let settings = {};
    const bg = createBackgrounds({ api: async () => ({}), getSettings: () => settings, doc: fakeDoc(root) });

    const leftEmpty = bg.menu("threads");
    const visibleEmpty = leftEmpty.submenu.filter((x) => x !== "-" && !x.hidden).map((x) => x.label);
    assert.deepEqual(visibleEmpty, ["Select image or folder…", "Background settings…"]);
    const allLabels = leftEmpty.submenu.filter((x) => x !== "-").map((x) => x.label);
    assert.ok(allLabels.includes("Clear background"), "Clear background stays present (hidden when unset)");
    assert.ok(!allLabels.some((l) => /Global:|slideshow folder|None \(solid\)/i.test(l)), `unexpected legacy items: ${allLabels.join(", ")}`);

    settings = { zoneBackgrounds: { left_sidebar: { mode: "slideshow", folder: "C:\\Wallpapers" } } };
    const visibleSet = bg.menu("threads").submenu.filter((x) => x !== "-" && !x.hidden).map((x) => x.label);
    assert.deepEqual(visibleSet, ["Select image or folder…", "Clear background", "Background settings…"]);

    assert.equal(bg.menu("protocol"), null, "non-zone centre panel has no Background submenu");
  });

  test("chat menu unifies image/folder picker and omits Global and None (solid)", () => {
    const root = fakeDock();
    const bg = createBackgrounds({
      api: async () => ({}),
      getSettings: () => ({}),
      getChatContext: () => ({ threadId: "t1", projectId: "p1", projectName: "Demo" }),
      doc: fakeDoc(root),
    });
    const labels = bg.menu("chat").submenu.filter((x) => x !== "-" && !x.hidden).map((x) => x.label);
    assert.ok(labels.includes("This chat: Select image or folder…"));
    assert.ok(labels.includes("This project (Demo): Select image or folder…"));
    assert.ok(labels.includes("Main Chat: Select image or folder…"));
    assert.ok(labels.includes("Background settings…"));
    assert.ok(!labels.some((l) => /Global:|Set slideshow folder|None \(solid\)/i.test(l)), `unexpected legacy chat items: ${labels.join(", ")}`);
  });

  test("picking a folder via pickImageOrFolder automatically saves slideshow mode", async () => {
    const root = fakeDock();
    const calls = [];
    const bg = createBackgrounds({
      api: async (url, body) => { calls.push({ url, body }); return { settings: {} }; },
      getSettings: () => ({}),
      pickImageOrFolder: async () => ({ kind: "folder", path: "C:\\Pics\\Space" }),
      doc: fakeDoc(root),
    });
    const pickItem = bg.menu("threads").submenu.find((x) => x !== "-" && x.label === "Select image or folder…");
    await pickItem.action();
    assert.ok(calls.some((c) => c.body?.zoneBackgrounds?.left_sidebar?.mode === "slideshow" && c.body?.zoneBackgrounds?.left_sidebar?.folder === "C:\\Pics\\Space"));
  });
});
