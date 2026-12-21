// v1.3.17 Options Layout A1: collapsible nested Category -> Subcategory tree rail, Linear-style flat rows,
// focused single-leaf view (e.g. Backgrounds > Left Side Panel), and live search with zero lost settings.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { OPTIONS_TREE, SETTINGS_SECTIONS, resolveOptionsLeaf, findOptionsLeaf, settingsSearchIndex } from "../web/settings_modal.js";

const read = (...p) => fs.readFileSync(path.join(import.meta.dirname, "..", ...p), "utf8");

describe("v1.3.17 Options Layout A1 nested tree & focused leaves", () => {
  test("OPTIONS_TREE organizes Backgrounds under Appearance into Global, Left Side Panel, Right Side Panel, Main Chat and covers every SETTINGS_SECTIONS id", () => {
    const appCat = OPTIONS_TREE.find((c) => c.id === "cat_appearance");
    assert.ok(appCat, "Appearance top category exists");
    const bgCat = appCat.children.find((c) => c.id === "cat_backgrounds");
    assert.ok(bgCat, "Backgrounds nested inside Appearance");
    assert.deepEqual(bgCat.children.map((c) => c.label), ["Global", "Left Side Panel", "Right Side Panel", "Main Chat"]);

    // Every SETTINGS_SECTIONS id is reachable anywhere in the 3-level OPTIONS_TREE (zero lost settings)
    const treeSecs = new Set();
    const walk = (nodes) => {
      for (const node of nodes) {
        if (node.sec) treeSecs.add(node.sec);
        if (node.children) walk(node.children);
      }
    };
    walk(OPTIONS_TREE);
    for (const [secId] of SETTINGS_SECTIONS) {
      assert.ok(treeSecs.has(secId), `section '${secId}' mapped in OPTIONS_TREE`);
    }
  });

  test("resolveOptionsLeaf & findOptionsLeaf map bgFocus and section shortcuts to the exact focused leaf + full 3-level breadcrumb", () => {
    assert.equal(resolveOptionsLeaf("appearance", "global"), "appearance::bg_global");
    assert.equal(resolveOptionsLeaf("appearance", "left_sidebar"), "appearance::bg_left");
    assert.equal(resolveOptionsLeaf("appearance", "right_sidebar"), "appearance::bg_right");
    assert.equal(resolveOptionsLeaf("appearance", "main_chat"), "appearance::bg_chat");
    assert.equal(resolveOptionsLeaf("appearance", "project:p1"), "appearance::bg_chat");
    assert.equal(resolveOptionsLeaf("appinfo"), "appinfo");
    assert.equal(resolveOptionsLeaf("routing"), "routing");

    const left = findOptionsLeaf("appearance::bg_left");
    assert.deepEqual(left.path.map((x) => x.label), ["Appearance", "Backgrounds"]);
    assert.equal(left.category.label, "Backgrounds");
    assert.equal(left.leaf.label, "Left Side Panel");
    assert.equal(left.leaf.sec, "appearance");
  });

  test("Options Style 2 CSS uses grouped minimalist cards, indented tree guides & zero GPU-unsafe backdrop-filter/will-change", () => {
    const css = read("web", "styles.css");
    const start = css.indexOf(".modal.options-a1 {");
    assert.ok(start >= 0, "Options CSS block present");
    const end = css.indexOf(".set-msg.err {", start);
    const block = css.slice(start, end > start ? end : start + 7500);
    assert.match(block, /\.opt-branch \{[^}]*border-left:/);
    assert.match(block, /\.opt-leaf\.on \{[^}]*border-left-color:\s*var\(--accent\)/);
    assert.match(block, /\.opt-search \{/);
    assert.match(block, /\.opt-card \{/);
    assert.doesNotMatch(block, /backdrop-filter|will-change/i, "GPU safe");
  });
});

describe("v2.2.2 Quick Search indexes the real nested Options pages", () => {
  test("settingsSearchIndex() lists every OPTIONS_TREE leaf with its breadcrumb path and section", () => {
    const idx = settingsSearchIndex();
    const leaves = [];
    const walk = (nodes) => { for (const n of nodes) { if (n.children?.length) walk(n.children); else leaves.push(n.id); } };
    walk(OPTIONS_TREE);
    assert.deepEqual(idx.map((x) => x.id), leaves);
    const colors = idx.find((x) => x.id === "appearance::colors");
    assert.deepEqual([colors.sec, colors.label, colors.path], ["appearance", "Provider Colors & Icons", "Appearance › Theme & Colors"]);
    assert.match(colors.keywords, /provider bar colors/);
    for (const x of idx) assert.ok(SETTINGS_SECTIONS.some(([id]) => id === x.sec), `${x.id} opens a real section`);
    assert.ok(idx.length > SETTINGS_SECTIONS.length, "deeper than the old flat section list");
  });
});
