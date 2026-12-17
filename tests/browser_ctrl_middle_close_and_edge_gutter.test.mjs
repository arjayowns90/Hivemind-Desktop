// Regression guards:
//  (2) Ctrl+middle-click on the Browser pane CLOSES it (the × "remove" path) instead of docking it into an edge tab;
//      every other pane still docks. One resolver serves the main UI pointer path and the live-page relay.
//  (3) A docked-shut pane's edge tab sits flush in its own reserved gutter on the edge it docked to, never centred
//      over the neighbouring pane's content (the chat text).
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { paneMiddleAction, MIDDLE_DOCK_OVERRIDES, DOCK_ACTIONS, DEFAULT_BINDINGS, edgeTabOffset, edgeTabThick } from "../web/flex_dock.js";
import * as F from "../web/flex_tree.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");

describe("Ctrl+middle-click closes the Browser (never docks it)", () => {
  test("default bindings: Browser -> closePane, every other pane -> dockClosed", () => {
    assert.equal(paneMiddleAction("browser", "Ctrl+MiddleClick"), "closePane");
    assert.equal(paneMiddleAction("browser", "Ctrl+Shift+MiddleClick"), "closePane");
    assert.equal(paneMiddleAction("browser", "Meta+MiddleClick"), "closePane");
    for (const id of ["chat", "threads", "charts", "terminal", "diffs"]) assert.equal(paneMiddleAction(id, "Ctrl+MiddleClick"), "dockClosed", id);
    assert.equal(paneMiddleAction("browser", "MiddleClick"), null, "plain middle-click is not a pane gesture");
    assert.equal(paneMiddleAction("browser", "Shift+MiddleClick"), null);
    assert.equal(DEFAULT_BINDINGS["pane.ctrlMiddle"], "dockClosed", "global default unchanged");
    assert.deepEqual(MIDDLE_DOCK_OVERRIDES, { browser: "closePane" });
    assert.ok("closePane" in DOCK_ACTIONS);
  });

  test("Settings › Keybinds gesture maps: a dock gesture on the Browser closes it; other actions are respected", () => {
    const gestures = (pane) => ({ divider: {}, pane });
    assert.equal(paneMiddleAction("browser", "Alt+MiddleClick", { gestures: gestures({ "Alt+MiddleClick": "dockClosed" }) }), "closePane");
    assert.equal(paneMiddleAction("chat", "Alt+MiddleClick", { gestures: gestures({ "Alt+MiddleClick": "dockClosed" }) }), "dockClosed");
    assert.equal(paneMiddleAction("browser", "Ctrl+MiddleClick", { gestures: gestures({ "Ctrl+MiddleClick": "undo" }) }), "undo");
    assert.equal(paneMiddleAction("browser", "Ctrl+MiddleClick", { gestures: gestures({}) }), null, "unbound gesture does nothing");
    assert.equal(paneMiddleAction("browser", "Ctrl+MiddleClick", { binds: { ...DEFAULT_BINDINGS, "pane.ctrlMiddle": "none" } }), "none");
  });

  test("closePane = the × remove op: Browser leaves the tree, NO docked edge tab is left behind", () => {
    const split = F.applyLayoutOp(F.defaultLayout(), { kind: "move", panel: "browser", target: "chat", zone: "right" });
    assert.equal(split.changed, true);
    const closed = F.applyLayoutOp(split.layout, { kind: "remove", panel: "browser" });
    assert.equal(closed.changed, true);
    assert.equal(F.findTabs(closed.tree, "browser"), null, "Browser removed from the layout");
    assert.equal(F.closedNodes(closed.tree).length, 0, "nothing docked into an edge tab");
    assert.equal(F.visiblePanels(closed.tree).includes("chat"), true);
  });

  test("both paths share the one resolver: main UI pointerdown (flex_dock) and live-page relay (app.js)", () => {
    const dock = read("web", "flex_dock.js"); const app = read("web", "app.js");
    assert.match(dock, /const name = paneMiddleAction\(pane\.dataset\.active, combo, \{ gestures, binds \}\);/);
    assert.match(dock, /case "closePane": \{[^}]*apply\(\{ kind: "remove", panel: id \}\)/);
    assert.match(dock, /paneMiddleAction: \(pane, combo\) => paneMiddleAction\(/);
    assert.match(app, /onPaneMiddleClick: \(combo\) => \{[\s\S]{0,200}dock\.paneMiddleAction\(pane, combo\)/);
    assert.doesNotMatch(app, /dock\.bindings\["pane\.ctrlMiddle"\]/, "no second copy of the gesture resolver in app.js");
    assert.doesNotMatch(dock, /e\.ctrlKey \|\| e\.metaKey \? binds\["pane\.ctrlMiddle"\]/, "old dock-only resolver is gone");
  });

  test("shortcut hint tells the user the Browser closes", () => {
    assert.match(read("web", "keybinds.js"), /label: "Dock focused pane closed \(middle-click closes the Browser\)"/);
  });
});

describe("docked edge tab sits flush in its own gutter, never over chat text", () => {
  test("edgeTabOffset: leading run starts at the box edge, trailing run ends at it, middle run centred in the gutter", () => {
    assert.equal(edgeTabOffset("left", 120, 11), 120);
    assert.equal(edgeTabOffset("top", 40, 14), 40);
    assert.equal(edgeTabOffset("right", 900, 11), 889);
    assert.equal(edgeTabOffset("bottom", 700, 16), 684);
    assert.equal(edgeTabOffset("mid-v", 505.5, 11), 500);
  });

  test("middle run (chat | docked Browser | right column): the tab fills the reserved gutter exactly, zero overlap", () => {
    for (const count of [1, 2, 3, 4]) {
      const gutter = edgeTabThick(count); // flex-basis of the line next to the docked run (CSS var --edge-tab-w)
      const chatRight = 742.25; const nextLeft = chatRight + gutter;
      const pos = (chatRight + nextLeft) / 2; // drawEdges: midpoint of prev.right and next.left
      const left = edgeTabOffset("mid-v", pos, gutter);
      assert.ok(left >= chatRight - 1e-9, `count ${count}: tab starts at/after the chat pane's right edge`);
      assert.ok(left + gutter <= nextLeft + 1e-9, `count ${count}: tab ends at/before the next pane`);
    }
    assert.deepEqual([1, 2, 3].map(edgeTabThick), [11, 14, 16]);
  });

  test("flex_dock reserves the gutter (splitter + outer box sides) and positions on the run's own edge", () => {
    const dock = read("web", "flex_dock.js");
    assert.match(dock, /const docked = dockedBetween\(node, groups\[k - 1\]\.idx\[groups\[k - 1\]\.idx\.length - 1\], g\.idx\[0\]\);/);
    assert.match(dock, /sp\.dataset\.edgeTab = String\(docked\); sp\.style\.setProperty\("--edge-tab-w", `\$\{edgeTabThick\(docked\)\}px`\)/);
    assert.match(dock, /box\.dataset\.edgeStart = String\(lead\)/);
    assert.match(dock, /box\.dataset\.edgeEnd = String\(tail\)/);
    assert.match(dock, /const thick = edgeTabThick\(count\);/);
    assert.match(dock, /const left = row \? edgeTabOffset\(side, it\.pos, w\) : it\.cross - w \/ 2;/);
    assert.doesNotMatch(dock, /side === "right" \? rr\.width - w|side === "bottom" \? rr\.height - h/, "never snaps a nested run's tab to the root edge");
  });

  test("CSS: gutter flex-basis + centred 1 px line + outer padding, no transitions on resized panes", () => {
    const css = read("web", "styles.css");
    assert.match(css, /\.dock-root \.dock-split > \.dock-splitter\[data-edge-tab\] \{ flex-basis: max\(var\(--edge-tab-w, 11px\), var\(--dock-gap, 0px\)\); background: transparent;/);
    assert.match(css, /\.dock-split\.row\[data-edge-start\] \{ padding-left: var\(--edge-start-w\); \} \.dock-split\.row\[data-edge-end\] \{ padding-right: var\(--edge-end-w\); \}/);
    assert.match(css, /\.dock-split\.col\[data-edge-start\] \{ padding-top: var\(--edge-start-w\); \} \.dock-split\.col\[data-edge-end\] \{ padding-bottom: var\(--edge-end-w\); \}/);
    const rules = css.match(/[^{}]*\[data-edge-(tab|start|end)\][^{}]*\{[^{}]*\}/g) || [];
    assert.ok(rules.length >= 5);
    for (const r of rules) assert.doesNotMatch(r, /transition|will-change|backdrop-filter/, r);
  });
});

// ---------------------------------------------------------------- v1.3.24 follow-up: strict close / dock rules
describe("rule 1: Ctrl+middle-click may close ONLY the Browser pane", () => {
  test("no other panel (sidebars, chat, stage panels) ever resolves to closePane", () => {
    assert.deepEqual(F.GESTURE_CLOSABLE_PANELS, ["browser"]);
    const maps = [null, { divider: {}, pane: { "Ctrl+MiddleClick": "dockClosed", "Alt+MiddleClick": "dockClosed", "Shift+MiddleClick": "dockClosed" } }];
    for (const id of F.PANEL_IDS.filter((p) => p !== "browser")) {
      for (const gestures of maps) for (const combo of ["Ctrl+MiddleClick", "Ctrl+Shift+MiddleClick", "Alt+MiddleClick", "Shift+MiddleClick"]) {
        assert.notEqual(paneMiddleAction(id, combo, { gestures }), "closePane", `${id} ${combo}`);
      }
    }
  });
  test("the closePane action itself refuses every pane but the Browser (even if a remapped gesture reached it)", () => {
    const dock = read("web", "flex_dock.js");
    assert.match(dock, /case "closePane": \{[^}]*return GESTURE_CLOSABLE_PANELS\.includes\(id\) && apply\(\{ kind: "remove", panel: id \}\);/);
    assert.match(dock, /MIDDLE_DOCK_OVERRIDES = Object\.freeze\(Object\.fromEntries\(GESTURE_CLOSABLE_PANELS\.map/);
  });
});

describe("rule 2: sidebars are never closed - their most-closed state is docked shut", () => {
  test("a remove (× / Close panel) on every sidebar docks it and keeps it in the layout", () => {
    assert.deepEqual([...F.SIDEBAR_PANELS].sort(), ["bees", "charts", "metrics", "models", "protocol", "threads"]);
    let checked = 0;
    for (const id of F.SIDEBAR_PANELS) {
      const lay = F.defaultLayout();
      if (!F.findTabs(F.activeTree(lay), id) || F.isPanelClosed(F.activeTree(lay), id)) continue;
      const r = F.applyLayoutOp(lay, { kind: "remove", panel: id });
      assert.equal(r.changed, true, id);
      assert.ok(F.findTabs(r.tree, id), `${id} is still in the layout (never removed)`);
      assert.equal(F.isPanelClosed(r.tree, id), true, `${id} is docked shut`);
      checked++;
    }
    assert.ok(checked >= 4, `checked ${checked} sidebars`);
  });
  test("non-sidebar panels still close normally (the Browser leaves the layout)", () => {
    const split = F.applyLayoutOp(F.defaultLayout(), { kind: "move", panel: "browser", target: "chat", zone: "right" });
    const r = F.applyLayoutOp(split.layout, { kind: "remove", panel: "browser" });
    assert.equal(r.changed, true); assert.equal(F.findTabs(r.tree, "browser"), null);
  });
  test("sidebar × says it docks (UI matches the rule)", () => {
    assert.match(read("web", "flex_dock.js"), /isSidebarPanel\(p\) \? `Dock \$\{esc\(titleFor\(p\)\)\} shut \(sidebars never close\)`/);
  });
});

describe("rule 3: Chat can never be closed, docked shut or collapsed on the Chat tab", () => {
  const onChat = () => { const lay = F.defaultLayout(); assert.equal(F.chatOnScreen(F.activeTree(lay)), true, "default = Chat tab"); return lay; };
  const refused = (lay, op) => { const r = F.applyLayoutOp(lay, op); assert.equal(r.changed, false, JSON.stringify(op)); assert.equal(r.reason, "chat stays open", JSON.stringify(op)); };
  test("remove / dock (panel + path) / collapse / divider close are all refused", () => {
    const lay = onChat(); const f = F.findTabs(F.activeTree(lay), "chat");
    refused(lay, { kind: "remove", panel: "chat" });
    refused(lay, { kind: "dock", panel: "chat" });
    refused(lay, { kind: "dock", path: f.path });
    refused(lay, { kind: "collapse", panel: "chat", on: true });
    refused(lay, { kind: "resize", path: f.path.slice(0, -1), close: [f.path[f.path.length - 1]] });
  });
  test("split view still works: bring the Browser in beside Chat, Chat stays undockable, Browser closes", () => {
    const split = F.applyLayoutOp(onChat(), { kind: "move", panel: "browser", target: "chat", zone: "right" });
    assert.equal(split.changed, true);
    assert.ok(F.visiblePanels(split.tree).includes("chat") && F.visiblePanels(split.tree).includes("browser"));
    refused(split.layout, { kind: "dock", panel: "chat" });
    refused(split.layout, { kind: "remove", panel: "chat" });
    const docked = F.applyLayoutOp(split.layout, { kind: "dock", panel: "browser" });
    assert.equal(docked.changed, true, "the Browser beside Chat can still dock");
    assert.equal(F.chatOnScreen(docked.tree), true);
  });
  test("switching to another top-bar tab is still allowed (it leaves the Chat tab, Chat's stack stays open)", () => {
    const r = F.applyLayoutOp(onChat(), { kind: "activateStage", panel: "terminal" });
    assert.equal(r.changed, true);
    assert.equal(F.isPanelClosed(r.tree, "chat"), false);
  });
  test("Chat has no × and the refusal is explained to the user", () => {
    const dock = read("web", "flex_dock.js");
    assert.match(dock, /\$\{fixedTree \|\| p === "chat" \? "" : `<span class="x" data-close=/);
    assert.match(dock, /r\.reason === "chat stays open"\) \{ notify\?\.\(/);
    assert.match(read("web", "flex_tree.js"), /if \(chatOnScreen\(tree\) && !chatStackOpen\(next\)\) return \{ layout, tree, changed: false, reason: "chat stays open" \};/);
  });
});
