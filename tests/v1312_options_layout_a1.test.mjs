// v1.3.12 Options Layout A1: collapsible nested Category -> Subcategory tree rail, Linear-style flat rows,
// focused single-leaf view (e.g. Backgrounds > Left Side Panel), and live search with zero lost settings.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { OPTIONS_TREE, SETTINGS_SECTIONS, resolveOptionsLeaf, findOptionsLeaf } from "../web/settings_modal.js";

const read = (...p) => fs.readFileSync(path.join(import.meta.dirname, "..", ...p), "utf8");

describe("v1.3.12 Options Layout A1 nested tree & focused leaves", () => {
  test("OPTIONS_TREE organizes Backgrounds into Global, Left Side Panel, Right Side Panel, Main Chat and covers every SETTINGS_SECTIONS id", () => {
    const bgCat = OPTIONS_TREE.find((c) => c.id === "cat_backgrounds");
    assert.ok(bgCat, "Backgrounds top category exists");
    assert.deepEqual(bgCat.children.map((c) => c.label), ["Global", "Left Side Panel", "Right Side Panel", "Main Chat"]);

    // Every SETTINGS_SECTIONS id is reachable in OPTIONS_TREE (zero lost settings)
    const treeSecs = new Set();
    for (const node of OPTIONS_TREE) {
      if (node.sec) treeSecs.add(node.sec);
      for (const ch of node.children || []) treeSecs.add(ch.sec);
    }
    for (const [secId] of SETTINGS_SECTIONS) {
      assert.ok(treeSecs.has(secId), `section '${secId}' mapped in OPTIONS_TREE`);
    }
  });

  test("resolveOptionsLeaf & findOptionsLeaf map bgFocus and section shortcuts to the exact focused leaf + breadcrumb", () => {
    assert.equal(resolveOptionsLeaf("appearance", "global"), "appearance::bg_global");
    assert.equal(resolveOptionsLeaf("appearance", "left_sidebar"), "appearance::bg_left");
    assert.equal(resolveOptionsLeaf("appearance", "right_sidebar"), "appearance::bg_right");
    assert.equal(resolveOptionsLeaf("appearance", "main_chat"), "appearance::bg_chat");
    assert.equal(resolveOptionsLeaf("appearance", "project:p1"), "appearance::bg_chat");
    assert.equal(resolveOptionsLeaf("appinfo"), "appinfo");
    assert.equal(resolveOptionsLeaf("routing"), "routing");

    const left = findOptionsLeaf("appearance::bg_left");
    assert.equal(left.category.label, "Backgrounds");
    assert.equal(left.leaf.label, "Left Side Panel");
    assert.equal(left.leaf.sec, "appearance");
  });

  test("Layout A1 CSS uses clean hairline rows & nested tree guide with zero GPU-unsafe backdrop-filter/will-change", () => {
    const css = read("web", "styles.css");
    const start = css.indexOf(".modal.options-a1 {");
    assert.ok(start >= 0, "Layout A1 CSS block present");
    const block = css.slice(start, start + 3200);
    assert.match(block, /\.opt-branch \{[^}]*border-left:/);
    assert.match(block, /\.opt-leaf\.on \{[^}]*border-left-color:\s*var\(--accent\)/);
    assert.match(block, /\.opt-search \{/);
    assert.doesNotMatch(block, /backdrop-filter|will-change/i, "GPU safe");
  });
});
