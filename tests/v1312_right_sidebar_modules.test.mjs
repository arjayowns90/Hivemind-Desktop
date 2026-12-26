// v1.3.17 Concept 2: Right Sidebar tab-free unified docked modules (Left Sidebar "threads" stays 100% untouched).
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  SIDEBAR_MODULE_PANELS,
  isSidebarModule,
  unstackSidebarModules,
  migrateLayout,
  LAYOUT_VERSION,
  tabsNode,
  splitNode,
  listPanels,
} from "../web/flex_tree.js";

const read = (...p) => fs.readFileSync(path.join(import.meta.dirname, "..", ...p), "utf8");

describe("v1.3.17 Concept 2 Right Sidebar tab-free docked modules", () => {
  test("SIDEBAR_MODULE_PANELS covers right-sidebar modules only; Left Sidebar ('threads') is explicitly excluded", () => {
    for (const p of ["charts", "protocol", "models", "bees", "metrics"]) {
      assert.equal(isSidebarModule(p), true, `${p} is a sidebar module`);
    }
    assert.equal(isSidebarModule("threads"), false, "Left Sidebar 'threads' is NEVER touched");
    assert.equal(isSidebarModule("chat"), false, "stage panels are not sidebar modules");
  });

  test("unstackSidebarModules & LAYOUT_VERSION 8 migration un-tab protocol+models cleanly while preserving Left Sidebar", () => {
    assert.equal(LAYOUT_VERSION, 9); // v2.11.0: v9 only adds the Media tab on top
    const oldTree = splitNode("row", [
      tabsNode(["threads"], "threads"),
      tabsNode(["chat", "plan", "diffs", "terminal", "browser", "board", "arcade", "scheduled", "sketch"], "chat"),
      splitNode("col", [
        tabsNode(["charts"], "charts"),
        tabsNode(["protocol", "models"], "models"),
        tabsNode(["bees"], "bees"),
        tabsNode(["metrics"], "metrics"),
      ], [25, 25, 30, 20]),
    ], [16, 46, 38]);

    const next = unstackSidebarModules(oldTree);
    assert.deepEqual(listPanels(next.children[0]), ["threads"], "Left Sidebar untouched");
    const rightCol = next.children[2];
    assert.equal(rightCol.type, "col");
    // Every right-sidebar module is now its own single-panel pane (no hidden tabs)
    const rightLeaves = rightCol.children.map((c) => c.panels);
    assert.deepEqual(rightLeaves, [["charts"], ["protocol"], ["models"], ["bees"], ["metrics"]]);

    // Full migrateLayout v7 -> v8 -> v9 upgrades saved profiles automatically
    const migrated = migrateLayout({
      version: 7,
      active: "My Custom",
      profiles: { "My Custom": oldTree },
      aspectProfiles: { standard_16_9: "My Custom" },
    });
    assert.equal(migrated.version, 9);
    assert.ok(listPanels(migrated.profiles["My Custom"].children[1]).includes("media"), "the stage stack gains Media once");
    const profRight = migrated.profiles["My Custom"].children[2].children.map((c) => c.panels);
    assert.deepEqual(profRight, [["charts"], ["protocol"], ["models"], ["bees"], ["metrics"]]);
  });

  test("flex_dock & styles.css wire Concept 2 docked module boxes with zero GPU-unsafe blur/will-change and zero tab-stacking", () => {
    const dock = read("web", "flex_dock.js");
    assert.match(dock, /isSidebarModule\(node\.active\)\) pane\.dataset\.module = "1"/);
    assert.match(dock, /noTabStack = isSidebarModule\(id\) \|\| isSidebarModule\(pane\.dataset\.active\)/);
    assert.match(dock, /if \(!isSidebarModule\(id\)\)/);

    const css = read("web", "styles.css");
    const start = css.indexOf('.dock-pane[data-module="1"] {');
    assert.ok(start >= 0, "Concept 2 module CSS present");
    const block = css.slice(start, start + 1400);
    assert.match(block, /border-radius:\s*8px/);
    assert.match(block, /\.dock-pane\[data-module="1"\] > \.dock-head/);
    assert.match(block, /cursor:\s*grab/);
    assert.doesNotMatch(block, /backdrop-filter|will-change/i, "GPU safe: zero blur or layer churn");
  });
});
