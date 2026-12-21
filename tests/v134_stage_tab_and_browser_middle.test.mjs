// v1.3.4: top-bar stage tab clicks return docked-closed stage panels (Browser, Diffs, Terminal, etc.) back to the
// main center stage stack instead of re-opening an old split; Ctrl+Middle-click works over live Built-in Browser pages.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as F from "../web/flex_tree.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");

describe("v1.3.4: top-bar stage tab click vs drag-to-dock", () => {
  test("docking a split Browser pane closed then clicking top-bar Browser merges it back into the main center stage", () => {
    const lay = F.defaultLayout();
    // 1. User drags Browser down to split it above Chat
    const split = F.applyLayoutOp(lay, { kind: "move", panel: "browser", target: "chat", zone: "top" });
    assert.equal(split.changed, true);
    const brSplit = F.findTabs(split.tree, "browser");
    const chSplit = F.findTabs(split.tree, "chat");
    assert.notEqual(brSplit.node, chSplit.node, "Browser is now in its own split pane");
    assert.deepEqual(brSplit.node.panels, ["browser"]);

    // 2. User Ctrl+Middle-clicks Browser to dock it closed
    const docked = F.applyLayoutOp(split.layout, { kind: "dock", panel: "browser" });
    assert.equal(docked.changed, true);
    assert.equal(F.isPanelClosed(docked.tree, "browser"), true);
    assert.equal(F.closedNodes(docked.tree).length, 1);

    // 3. User clicks the top-bar Browser button -> activateStage merges Browser back into Chat's center stack
    const switched = F.applyLayoutOp(docked.layout, { kind: "activateStage", panel: "browser" });
    assert.equal(switched.changed, true);
    assert.equal(F.isPanelClosed(switched.tree, "browser"), false);
    assert.equal(F.closedNodes(switched.tree).length, 0, "no leftover closed split / edge tab");
    const brAfter = F.findTabs(switched.tree, "browser");
    const chAfter = F.findTabs(switched.tree, "chat");
    assert.equal(brAfter.node, chAfter.node, "Browser rejoined the main center stage stack with Chat");
    assert.equal(brAfter.node.active, "browser", "center stage switched to Browser");
    assert.equal(F.visiblePanels(switched.tree).includes("browser"), true);
    assert.equal(F.visiblePanels(switched.tree).includes("chat"), false, "Chat is behind Browser in the center stage, not split below it");

    // 4. Clicking Chat at the top switches cleanly back to Chat in the same single center pane
    const backChat = F.applyLayoutOp(switched.layout, { kind: "activateStage", panel: "chat" });
    assert.equal(backChat.changed, true);
    assert.equal(F.findTabs(backChat.tree, "chat").node.active, "chat");
    assert.equal(F.visiblePanels(backChat.tree).includes("browser"), false);
  });

  test("same behavior applies to sibling stage panels (Diffs, Terminal) and works even if layout is locked", () => {
    for (const id of ["diffs", "terminal", "plan"]) {
      const lay = F.defaultLayout();
      const split = F.applyLayoutOp(lay, { kind: "move", panel: id, target: "chat", zone: "right" });
      const docked = F.applyLayoutOp(split.layout, { kind: "dock", panel: id });
      assert.equal(F.isPanelClosed(docked.tree, id), true);
      const lockedLayout = { ...docked.layout, locked: true };
      const res = F.applyLayoutOp(lockedLayout, { kind: "activateStage", panel: id });
      assert.equal(res.changed, true, `${id}: activateStage works while locked`);
      assert.equal(F.findTabs(res.tree, id).node, F.findTabs(res.tree, "chat").node, `${id} merged back into center stage`);
      assert.equal(F.findTabs(res.tree, id).node.active, id);
    }
    assert.ok(F.LOCK_SAFE_OPS.includes("activateStage"));
  });

  test("an OPEN split Browser stays split when clicked; edge tab openPanel still re-opens a docked split", () => {
    const lay = F.defaultLayout();
    const split = F.applyLayoutOp(lay, { kind: "move", panel: "browser", target: "chat", zone: "top" });
    // Still open (not closed): activateStage leaves the active split untouched
    const same = F.activateStagePanel(split.tree, "browser");
    assert.notEqual(F.findTabs(same, "browser").node, F.findTabs(same, "chat").node, "open split is preserved");

    // Docked closed + explicit edge tab click (openPanel): restores the split as before
    const docked = F.dockPanel(split.tree, "browser");
    const viaEdge = F.openPanel(docked, "browser");
    assert.equal(F.isPanelClosed(viaEdge, "browser"), false);
    assert.notEqual(F.findTabs(viaEdge, "browser").node, F.findTabs(viaEdge, "chat").node, "edge tab restores docked split");
  });

  test("non-stage panels (threads, charts, bees) still re-open in place", () => {
    const lay = F.defaultLayout();
    const docked = F.dockPanel(F.activeTree(lay), "threads");
    assert.equal(F.isPanelClosed(docked, "threads"), true);
    const back = F.activateStagePanel(docked, "threads");
    assert.equal(F.isPanelClosed(back, "threads"), false);
    assert.notEqual(F.findTabs(back, "threads").node, F.findTabs(back, "chat").node);
  });
});

describe("v1.3.4: Ctrl+Middle-click over live Built-in Browser pages", () => {
  test("native_browser.rs intercepts Ctrl+Middle-click with hardware VK_CONTROL guard and forwards pane_middle", () => {
    const rs = read("src-tauri", "src", "native_browser.rs");
    assert.match(rs, /hmd_pane_middle:Ctrl\+MiddleClick/);
    assert.match(rs, /msg\.strip_prefix\("hmd_pane_middle:"\)/);
    assert.match(rs, /"kind":\s*"pane_middle"/);
    assert.match(rs, /GetKeyState\(i32::from\(VK_CONTROL\.0\)\)\s*>=\s*0/);
  });

  test("browser_panel.js, browser_strip.js, and app.js wire pane_middle and activateStage cleanly", () => {
    const bp = read("web", "browser_panel.js");
    const bs = read("web", "browser_strip.js");
    const app = read("web", "app.js");
    assert.match(bp, /ev\.kind === "pane_middle"/);
    assert.match(bp, /onPaneMiddleClick\?\.\(ev\.combo\)/);
    // v2.3 (BRW-03): the picture-mode canvas and its pointer forwarding are gone; Ctrl+Middle-click on the native pane
    // arrives only as the pane_middle event above, so no canvas pointerdown handler may swallow it.
    assert.doesNotMatch(bp, /canvas\.addEventListener\("pointerdown"/);
    assert.match(bs, /if \(e\.ctrlKey \|\| e\.metaKey\) return;/);
    assert.match(app, /onPaneMiddleClick:/);
    assert.match(app, /dock\.activateStage\(tab\)/);
  });
});
