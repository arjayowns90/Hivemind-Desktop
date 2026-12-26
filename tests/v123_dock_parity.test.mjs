// v1.2.3 Wave 1: multi-level docking engine — layout model v2 (closed / back / collapsed / rail / px, per-profile options),
// the pure divider-drag engine (push-through, never-pull, edge-first docking at 24 px, rails, snap, catch), double-click
// step-down, swap / reorder / mirror / duplicate, undo history, multi-chat panes, and static wiring of the dock engine.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as F from "../web/flex_tree.js";
import { mergeEdgeTabs, edgeTabLabel, insertSlot, DEFAULT_BINDINGS, DOCK_ACTIONS } from "../web/flex_dock.js";
import { clampHoldMs, HOLD_LIMITS } from "../web/hold_move.js";
import { panelMenu, projectMenu } from "../web/menu_items.js";
import { normalizeItems, SEPARATOR } from "../web/context_menu.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(root, ...p), "utf8");
const minimal = F.builtinTree("Minimalist Gen 1");
const K = (px, min, o = {}) => ({ px, min, ...o });
const labels = (items) => normalizeItems(items).map((i) => (i === SEPARATOR ? "-" : i.label));

describe("v1.2.3 layout model v2", () => {
  test("v1 trees and layouts stay byte-identical; defaults carry version 3 (v1.2.22) + profileOpts", () => {
    for (const n of F.BUILTIN_PROFILE_NAMES) { const t = F.builtinTree(n); assert.deepEqual(F.validateTree(t), t); assert.equal(JSON.stringify(t).includes("closed"), false); }
    const d = F.defaultLayout(); assert.equal(d.version, F.LAYOUT_VERSION); assert.deepEqual(d.profileOpts, {});
    const m = F.migrateLayout({ locked: true, profiles: { Mine: minimal } }); // a v1 layout (no version)
    assert.equal(m.version, F.LAYOUT_VERSION); assert.deepEqual(m.profiles.Mine, minimal); // minimal already holds "browser", "plan", "sketch" & "media": nothing added
    assert.equal(F.normalizeLayout({}).version, F.LAYOUT_VERSION); assert.ok(F.LAYOUT_VERSION >= 3);
  });
  test("strict validation of the new node flags", () => {
    const ok = { type: "row", sizes: [50, 50], children: [{ type: "tabs", panels: ["threads"], closed: true, back: 20, rail: "icon64" }, { type: "tabs", panels: ["chat"], collapsed: false, px: 300 }] };
    const v = F.validateTree(ok);
    assert.equal(v.children[0].closed, true); assert.equal(v.children[0].back, 20); assert.equal(v.children[0].rail, "icon64"); assert.equal(v.children[1].px, 300); assert.equal("collapsed" in v.children[1], false);
    for (const [patch, re] of [[{ closed: "yes" }, /closed/], [{ back: 500 }, /back/], [{ rail: "wide" }, /rail/], [{ px: 3.5 }, /px/], [{ px: 9000 }, /px/], [{ collapsed: 1 }, /collapsed/]]) {
      assert.throws(() => F.validateTree({ type: "row", sizes: [1, 1], children: [{ type: "tabs", panels: ["chat"], ...patch }, { type: "tabs", panels: ["bees"] }] }), re, JSON.stringify(patch));
    }
    assert.throws(() => F.validateTree({ type: "row", sizes: [1, 1], rail: "icon64", children: [{ type: "tabs", panels: ["chat"] }, { type: "tabs", panels: ["bees"] }] }), /only tab stacks/);
  });
  test("per-profile options: strict normalize, lenient migrate, defaults, setOpts op", () => {
    assert.deepEqual(F.normalizeProfileOpts({ gap: 4, padding: 8, radius: 6, snapPct: 5, mirror: true, titleBarH: 0, topBarH: 44, animateLayout: false, autoSwitchMargin: 10, minSizes: { chat: { w: 300, h: 120 } } }),
      { gap: 4, padding: 8, radius: 6, snapPct: 5, mirror: true, titleBarH: 0, topBarH: 44, animateLayout: false, autoSwitchMargin: 10, minSizes: { chat: { w: 300, h: 120 } } });
    for (const [bad, re] of [[{ gap: 33 }, /gap/], [{ snapPct: 3 }, /snapPct/], [{ titleBarH: 10 }, /titleBarH/], [{ mirror: "y" }, /mirror/], [{ minSizes: { evil: { w: 50 } } }, /unknown panel/], [{ minSizes: { chat: { w: 5 } } }, /minSizes\.chat\.w/], [{ bogus: 1 }, /unknown layout option/]]) assert.throws(() => F.normalizeProfileOpts(bad), re);
    assert.deepEqual(F.migrateProfileOpts({ gap: 4, snapPct: 3, junk: 1 }), { gap: 4 });
    assert.equal(F.profileOptions(F.defaultLayout()).autoSwitchMargin, 8);
    const L = F.normalizeLayout({ profileOpts: { "Coding Focus": { radius: 8 } } });
    assert.deepEqual(L.profileOpts, { "Coding Focus": { radius: 8 } });
    assert.throws(() => F.normalizeLayout({ profileOpts: { "Coding Focus": { radius: 99 } } }), /radius/);
    const r = F.applyLayoutOp(F.defaultLayout(), { kind: "setOpts", opts: { snapPct: 2 } });
    assert.equal(r.changed, true); assert.equal(F.profileOptions(r.layout).snapPct, 2);
    assert.equal(F.migrateLayout({ profileOpts: { Ghost: { gap: 2 }, Monitoring: { gap: 2, snapPct: 7 } } }).profileOpts.Monitoring.gap, 2);
  });
  test("dock closed keeps the place + size (back); open restores it exactly; nothing else moves", () => {
    const d = F.dockPanel(minimal, "threads");
    const left = d.children[0];
    assert.equal(left.children[0].closed, true); assert.equal(left.children[0].back, minimal.children[0].sizes[0]); // v1.2.18/v1.3.0: merged Projects & Threads pane (76%)
    assert.deepEqual(left.sizes, minimal.children[0].sizes, "siblings keep their stored sizes");
    assert.ok(!F.visiblePanels(d).includes("threads")); assert.deepEqual(F.closedPanels(d), ["threads"]); assert.ok(F.hasPanel(d, "threads"));
    assert.deepEqual(F.openPanel(d, "threads"), minimal);
    assert.deepEqual(F.activatePanel(d, "threads"), minimal, "activating a docked panel re-opens it");
    // a whole column docks as one; the last open pane never docks (rule 14)
    let t = F.dockAt(minimal, [0]); assert.equal(t.children[0].closed, true);
    const one = F.validateTree({ type: "row", sizes: [50, 50], children: [{ type: "tabs", panels: ["chat"] }, { type: "tabs", panels: ["bees"], closed: true }] });
    assert.equal(F.dockPanel(one, "chat"), one);
    assert.equal(F.applyLayoutOp({ ...F.defaultLayout(), profiles: { "Minimalist Gen 1": one } }, { kind: "dock", panel: "chat" }).reason, "last panel");
    t = F.closedNodes(F.dockPanel(F.dockPanel(minimal, "threads"), "bees"));
    assert.deepEqual(t.map((c) => c.panels), [["threads"], ["bees"]]);
  });
  test("collapse / rail / swap / reorder / mirror", () => {
    const c = F.setCollapsed(minimal, "metrics", true);
    assert.equal(F.findTabs(c, "metrics").node.collapsed, true); assert.ok(!F.visiblePanels(c).includes("metrics"));
    assert.deepEqual(F.activatePanel(c, "metrics"), minimal, "activating expands it");
    assert.equal(F.findTabs(F.setRail(minimal, "threads", "icon64"), "threads").node.rail, "icon64");
    assert.equal(F.setRail(minimal, "chat", "icon64"), minimal, "only list panes have rails");
    assert.deepEqual([F.nextRailStep(null), F.nextRailStep("icon64"), F.nextRailStep("slim40")], ["icon64", "slim40", "close"]);
    const s = F.swapPanels(minimal, "threads", "bees");
    assert.deepEqual(F.findTabs(s, "threads").path, F.findTabs(minimal, "bees").path); assert.deepEqual(F.findTabs(s, "bees").path, F.findTabs(minimal, "threads").path);
    const s2 = F.swapPanels(minimal, "diffs", "bees"); // a tab out of a bigger stack trades with the target's active panel
    assert.ok(F.findTabs(s2, "bees").node.panels.includes("chat")); assert.equal(F.findTabs(s2, "diffs").node.active, "diffs"); assert.deepEqual(F.findTabs(s2, "diffs").node.panels, ["diffs"]);
    const r = F.reorderTab(minimal, "arcade", "chat", 0);
    assert.deepEqual(F.findTabs(r, "chat").node.panels, ["arcade", "chat", "plan", "diffs", "terminal", "browser", "board", "scheduled", "sketch", "media"]);
    assert.deepEqual(F.findTabs(F.reorderTab(minimal, "chat", "chat", 3), "chat").node.panels, ["plan", "diffs", "chat", "terminal", "browser", "board", "arcade", "scheduled", "sketch", "media"]);
    const m = F.mirrorTree(minimal);
    assert.deepEqual(m.sizes, [40, 46, 14]); assert.deepEqual(F.mirrorTree(m), minimal, "mirror round trip");
    const op = F.applyLayoutOp(F.defaultLayout(), { kind: "mirror" });
    assert.equal(F.profileOptions(op.layout).mirror, true);
  });
  test("lock guard: rearranging is refused, open + activate still work", () => {
    const docked = F.applyLayoutOp(F.defaultLayout(), { kind: "dock", panel: "bees" }).layout;
    const L = { ...docked, locked: true };
    for (const op of [{ kind: "swap", panel: "threads", target: "bees" }, { kind: "dock", panel: "threads" }, { kind: "collapse", panel: "metrics" }, { kind: "rail", panel: "threads", rail: "icon64" }, { kind: "reorder", panel: "arcade", target: "chat", slot: 0 }, { kind: "mirror" }, { kind: "setOpts", opts: { gap: 2 } }]) assert.equal(F.applyLayoutOp(L, op).reason, "locked", op.kind);
    const o = F.applyLayoutOp(L, { kind: "open", panel: "bees" });
    assert.equal(o.changed, true); assert.ok(F.visiblePanels(o.tree).includes("bees"));
  });
  test("profiles: duplicate (with options), rename a built-in as a copy", () => {
    let L = F.setProfileOpts(F.defaultLayout(), "Coding Focus", { gap: 6 });
    L = F.duplicateProfile(L, "Coding Focus");
    assert.equal(L.active, "Coding Focus copy"); assert.deepEqual(F.profileTree(L, "Coding Focus copy"), F.builtinTree("Coding Focus")); assert.equal(F.profileOptions(L).gap, 6);
    assert.equal(F.duplicateProfile(L, "Coding Focus").active, "Coding Focus copy 2");
    const R = F.renameBuiltinProfile(F.recordAspectProfile(F.defaultLayout(), "superwide_32_9", "Monitoring"), "Monitoring", "My Monitor");
    assert.ok(F.isBuiltinProfile("Monitoring")); assert.equal(R.active, "My Monitor"); assert.equal(R.aspectProfiles.superwide_32_9, "My Monitor");
    assert.throws(() => F.renameBuiltinProfile(R, "Coding Focus", "My Monitor"), /already exists/);
    assert.throws(() => F.renameProfile(R, "Coding Focus", "X"), /built-in/, "the old API still refuses");
  });
  test("multi-chat panes: chat:<threadId> ids validate, are capped, and dock like any pane", () => {
    assert.equal(F.isChatPane("chat:thr_1"), true); assert.equal(F.isChatPane("chat:../x"), false); assert.equal(F.isChatPane("chat"), false);
    assert.equal(F.threadOfPane(F.chatPaneId("thr_9")), "thr_9"); assert.equal(F.panelTitle("chat:thr_9", "Ideas"), "Chat · Ideas");
    const t = F.splitDrop(minimal, "chat:thr_1", "chat", "right");
    assert.deepEqual(F.validateTree(t), t); assert.ok(F.visiblePanels(t).includes("chat:thr_1"));
    assert.throws(() => F.validateTree({ type: "tabs", panels: ["chat:<script>"] }), /unknown panel/);
    const many = { type: "tabs", panels: Array.from({ length: F.MAX_CHAT_PANES + 1 }, (_, i) => `chat:t${i}`) };
    assert.throws(() => F.validateTree(many), /at most 6 chat-thread panes/);
    const L = F.normalizeLayout({ profiles: { Mine: t }, active: "Mine" });
    assert.ok(F.hasPanel(F.activeTree(L), "chat:thr_1"));
    assert.equal(F.applyLayoutOp(L, { kind: "swap", panel: "chat:thr_2", target: "bees" }).changed, true, "a new chat pane dropped in the center stacks");
  });
});

describe("v1.2.3 divider drag engine (dock rules)", () => {
  const four = [K(300, 150), K(300, 150), K(300, 150), K(300, 150)];
  test("push-through: the nearest pane gives way first, then the next; never-pull behind the line", () => {
    assert.deepEqual(F.planDividerDrag(four, 0, 100).px, [400, 200, 300, 300]);
    assert.deepEqual(F.planDividerDrag(four, 0, 300).px, [600, 150, 150, 300]);
    assert.deepEqual(F.planDividerDrag(four, 1, 100).px, [300, 400, 200, 300], "the pane behind the line (index 0) is never pulled");
    assert.deepEqual(F.planDividerDrag(four, 1, -100).px, [300, 200, 400, 300]);
    assert.equal(F.planDividerDrag(four, 0, 0), null);
  });
  test("edge-first docking at max(24, min - 24) past the stop; surplus to the next pane; reopens on drag back", () => {
    const stuck = F.planDividerDrag(four, 0, 500); // 450 is everything at its minimum
    assert.deepEqual(stuck.px, [750, 150, 150, 150]); assert.deepEqual(stuck.closed, [false, false, false, false]);
    const at = F.planDividerDrag(four, 0, 450 + 126); // the far (edge) pane docks first
    assert.deepEqual(at.closed, [false, false, false, true]); assert.deepEqual(at.px, [876, 150, 174, 0]);
    assert.equal(F.planDividerDrag(four, 0, 450 + 125).closed[3], false);
    assert.deepEqual(F.planDividerDrag(four, 0, 1000).closed, [false, true, true, true]);
    assert.deepEqual(F.planDividerDrag(four, 0, 300).closed, [false, false, false, false], "same snapshot, smaller delta: everything open again");
    assert.equal(F.dragCloses({ px: 150, min: 150, delta: 150, room: 24, rail: false }), true);
    assert.equal(F.dragCloses({ px: 150, min: 150, delta: 140, room: 24, rail: false }), false);
    assert.equal(F.dragCloses({ px: 64, min: 120, delta: 41, room: 0, rail: true }), true);
  });
  test("rails: full -> 64 px icons -> 40 px slim -> docked; a rail re-opens past half-way", () => {
    const rk = [K(200, 120, { canRail: true }), K(800, 150)];
    const at = (d) => F.planDividerDrag(rk, 0, d);
    assert.deepEqual(at(-80).px, [120, 880]); assert.equal(at(-80).rail[0], null);
    assert.equal(at(-130).rail[0], "icon64"); assert.equal(at(-130).px[0], 64);
    assert.equal(at(-150).rail[0], "slim40"); assert.equal(at(-150).px[0], 40);
    assert.equal(at(-190).closed[0], true);
    assert.equal(F.planDividerDrag(rk, 0, -190, { row: false }).rail[0], null, "no rails in a column");
    const back = [K(64, 120, { canRail: true, rail: "icon64" }), K(800, 150)];
    assert.equal(F.planDividerDrag(back, 0, 10).rail[0], "icon64");
    const open = F.planDividerDrag(back, 0, 40); assert.equal(open.rail[0], null); assert.deepEqual(open.px, [120, 744]);
  });
  test("rigid boxes move with the line; collapsed strips are fixed", () => {
    const col = [K(300, 60), K(72, 72, { rigid: true }), K(500, 60)];
    assert.deepEqual(F.planDividerDrag(col, 0, 50).px, [350, 72, 450], "the Commands box keeps its height");
    const strip = [K(300, 150), K(26, 26, { fixed: true }), K(300, 150)];
    assert.deepEqual(F.planDividerDrag(strip, 0, 40).px, [340, 26, 260]);
  });
  test("snap, catch, minimum scaling, double-click step-down, whole pixels", () => {
    assert.equal(F.snapLine(333, 1000, 5), 350); assert.equal(F.snapLine(333, 1000, 0), 333);
    assert.equal(F.catchLine(203, [100, 205, 400]), 205); assert.equal(F.catchLine(190, [100, 205]), 190);
    assert.deepEqual(F.scaleMins([150, 150], 200), [100, 100]); assert.deepEqual(F.scaleMins([150, 150], 400), [150, 150]);
    assert.equal(F.minAlong(minimal, "w"), 52 + 150 + 150, "v1.2.18: the left sidebar column (Threads + Metrics) drags down to its 52 px icon rail"); assert.equal(F.minAlong(F.setCollapsed(minimal, "metrics", true).children[0], "h"), 60 + 26);
    assert.equal(F.outerSide(100, 1000), "a"); assert.equal(F.outerSide(900, 1000), "b");
    assert.deepEqual(F.doubleClickStep({ outer: "a", a: { canRail: true, rail: null }, b: {} }), { side: "a", action: "icon64" });
    assert.deepEqual(F.doubleClickStep({ outer: "a", a: { canRail: true, rail: "slim40" }, b: {} }), { side: "a", action: "close" });
    assert.deepEqual(F.doubleClickStep({ outer: "b", a: {}, b: { canRail: true }, row: false }), { side: "b", action: "close" }, "a horizontal line docks");
    assert.equal(F.doubleClickStep({ outer: "a", a: { closable: false }, b: {} }), null);
    const px = F.pixelizeTree(minimal, (p) => (p.length === 1 ? [201.4, 660.2, 578.4][p[0]] : null));
    assert.deepEqual(px.children.map((c) => c.px), [201, undefined, 578]);
  });
  test("resize op: sizes + docked + rails in one write; back remembers the pre-drag size", () => {
    const r = F.applyResize(minimal, [], { sizes: [10, 50, 40], close: [0] });
    assert.equal(r.children[0].closed, true); assert.equal(r.children[0].back, 10);
    const rr = F.applyResize(minimal, [0], { rail: { 0: "icon64" } });
    assert.equal(rr.children[0].children[0].rail, "icon64");
    assert.equal(F.applyResize(minimal, [], { close: [0, 1, 2] }), minimal, "never docks everything");
  });
  test("hysteresis: no flip-flop near a ratio boundary", () => {
    assert.equal(F.aspectBucket(1960, 1000), "ultrawide_21_9");
    assert.equal(F.aspectBucketSticky(1960, 1000, "standard_16_9", 8), "standard_16_9");
    assert.equal(F.aspectBucketSticky(2300, 1000, "standard_16_9", 8), "ultrawide_21_9");
    assert.equal(F.aspectBucketSticky(1960, 1000, "standard_16_9", 0), "ultrawide_21_9");
  });
  test("undo history keeps the last 20 snapshots", () => {
    let s = []; for (let i = 0; i < 25; i++) s = F.pushUndo(s, { n: i });
    assert.equal(s.length, F.UNDO_LIMIT); assert.equal(s[0].n, 5);
    const p = F.popUndo(s); assert.equal(p.layout.n, 24); assert.equal(p.stack.length, 19);
    assert.deepEqual(F.popUndo([]), { stack: [], layout: null });
  });
});

describe("v1.2.3 dock engine, menus and wiring", () => {
  test("edge tabs merge within 64 px and describe the restore order", () => {
    const m = mergeEdgeTabs([{ dir: "row", pos: 100, cross: 300, entries: ["a"] }, { dir: "row", pos: 140, cross: 320, entries: ["b"] }, { dir: "row", pos: 400, cross: 300, entries: ["c"] }, { dir: "col", pos: 110, cross: 300, entries: ["d"] }]);
    assert.deepEqual(m.map((x) => x.entries), [["d"], ["a", "b"], ["c"]]);
    assert.equal(edgeTabLabel(["Projects", "Threads"]), "Show Projects (then Threads)"); assert.equal(edgeTabLabel(["Bees"]), "Show Bees");
    assert.equal(insertSlot([10, 50, 90], 60), 2); assert.equal(insertSlot([10, 50, 90], 0), 0); assert.equal(insertSlot([10, 50, 90], 99), 3);
    assert.equal(F.EDGE_TAB.w, 10); assert.equal(F.EDGE_TAB.h, 56); assert.equal(F.CLOSE_PX, 24); assert.equal(F.COMPACT_PX, 64); assert.equal(F.SLIM_PX, 40); assert.equal(F.COLLAPSED_PX, 26); assert.equal(F.EDGE_DROP_PX, 22);
  });
  test("re-mappable gestures + hold timing", () => {
    assert.deepEqual(DEFAULT_BINDINGS, { "divider.dblclick": "stepDown", "pane.ctrlMiddle": "dockClosed", "layout.undo": "undo" });
    for (const a of Object.values(DEFAULT_BINDINGS)) assert.ok(a in DOCK_ACTIONS);
    assert.equal(clampHoldMs(100), HOLD_LIMITS.min); assert.equal(clampHoldMs(9000), HOLD_LIMITS.max); assert.equal(clampHoldMs(undefined), 500);
  });
  test("panel menu: dock / strip / rail / docked list / undo; project toggle only for the active project", () => {
    const calls = [];
    const ctx = { isLocked: () => false, paneState: () => ({ canRail: true, rail: "icon64", collapsed: true }), dockedPanels: () => [{ path: [0, 0], label: "Projects" }], canUndoLayout: () => true,
      dockPanel: (...a) => calls.push(["dock", ...a]), stepRail: (...a) => calls.push(["rail", ...a]), openDocked: (...a) => calls.push(["open", ...a]), collapsePanel: (...a) => calls.push(["collapse", ...a]), undoLayout: () => calls.push(["undo"]) };
    const items = panelMenu("threads", ctx);
    assert.deepEqual(labels(items), ["Pop out window ↗", "Lock Layout", "Close panel", "-", "Dock closed (edge tab)", "Expand strip", "Slim rail (40 px)", "Show docked panels", "Undo layout", "-", "Reset Layout"]);
    const find = (l) => normalizeItems(items).find((i) => i.label === l);
    find("Dock closed (edge tab)").action(); find("Slim rail (40 px)").action(); find("Show docked panels").submenu[0].action(); find("Expand strip").action(); find("Undo layout").action();
    assert.deepEqual(calls, [["dock", "threads"], ["rail", "threads"], ["open", [0, 0]], ["collapse", "threads", false], ["undo"]]);
    assert.ok(!labels(panelMenu("chat:t1", ctx)).includes("Pop out window ↗"), "chat-thread panes do not pop out");
    const p = { id: "p1", name: "A", path: "x" };
    // v1.2.5: the confusing pane toggle is gone from the project menu (clicking a project never docks a pane)
    assert.ok(!labels(projectMenu(p, { isActiveProject: () => true })).includes("Toggle project panes"));
    assert.ok(!labels(projectMenu(p, { isActiveProject: () => false })).includes("Toggle project panes"));
  });
  test("static wiring: Esc fix, resize engine, edge tabs, hold-move, undo, thread drag-out, CSS", () => {
    const dock = read("web", "flex_dock.js"); const app = read("web", "app.js"); const css = read("web", "styles.css"); const html = read("web", "index.html");
    assert.match(dock, /drag\.cancelled = true;/, "Esc marks the drag cancelled instead of leaving suppressClick stuck");
    assert.doesNotMatch(dock, /endDrag\(\); suppressClick = true; \} \}\);/, "the v1.2.2 Esc bug is gone");
    for (const s of ["planDividerDrag(", "catchLine(", "snapLine(", "ev.altKey", "dock-edge-tab", "dock-strip", "data-expand", "Ctrl+Z", "startHeldDrag", "runAction(binds[\"divider.dblclick\"]", "elementsFromPoint", "dock-tab-marker", "Swap with", "Stack with"]) assert.ok(dock.includes(s), s);
    for (const s of ["createHoldMove(", "chatPaneId(p.id)", "latestThreadOf(", "reorderStageTabs", "renderChatPanes()", "dock.undo()", "aspectBucketSticky("]) assert.ok(app.includes(s), s);
    assert.match(html, /id="tabs" role="tablist" data-reorder-bar/);
    for (const s of [".dock-edge-tab", ".dock-strip-btn", ".dock-undo", ".hold-ring", ".dock-tab-marker", "[data-drag-space]", ".dock-drop.edge", "inset: 0 -6px", "0 0 14px 3px", ".dock-root::after"]) assert.ok(css.includes(s), s);
    assert.doesNotMatch(css, /\boverflow-x\s*:\s*(?:auto|scroll)\b/);
    assert.match(JSON.parse(read("package.json")).version, /^\d+\.\d+\.\d+$/);
    assert.deepEqual(Object.keys(JSON.parse(read("package.json")).dependencies || {}), []);
  });
});

describe("v1.2.3 Queen review fixes: undo per profile, last pane, drop limits, AltGr", () => {
  const layoutWith = (profiles = {}, active = F.DEFAULT_PROFILE) => ({ ...F.defaultLayout(), profiles, active });

  test("Ctrl+Z after 'Save Profile' never deletes the new profile (undo snapshots only the active profile)", () => {
    let l = layoutWith();
    // an edit to the active profile is pushed on the undo stack the way flex_dock apply() does it
    let stack = F.pushUndo([], F.profileSnapshot(l));
    const edited = F.applyLayoutOp(l, { kind: "mirror" }); assert.ok(edited.changed); l = edited.layout;
    // the user saves the arrangement as a brand-new profile (app.js clears the history; even if it did not...)
    l = F.saveProfile(l, "Foo", F.activeTree(l));
    assert.ok(F.profileNames(l).includes("Foo"));
    const { layout: snap } = F.popUndo(stack);
    assert.equal(F.restoreProfileSnapshot(l, snap), null, "a snapshot of another profile is refused, never applied");
    // ...and when the original profile is active again, undo restores ONLY its tree: Foo survives
    const back = F.restoreProfileSnapshot({ ...l, active: F.DEFAULT_PROFILE }, snap);
    assert.ok(back && F.profileNames(back).includes("Foo"), "Foo kept");
    assert.deepEqual(back.profiles.Foo, l.profiles.Foo);
    assert.equal(back.profiles[F.DEFAULT_PROFILE], undefined, "the built-in edit is undone");
    assert.equal(back.profileOpts?.[F.DEFAULT_PROFILE], undefined, "its options are undone too");
    stack = F.pushUndo([], F.profileSnapshot(l));
    assert.deepEqual(Object.keys(stack[0]).sort(), ["opts", "profile", "tree"], "no whole-layout snapshots");
  });

  test("profile-level writes clear the dock undo history (static wiring)", () => {
    const app = read("web", "app.js"); const dock = read("web", "flex_dock.js");
    assert.match(dock, /clearUndo\(\) \{ undoStack = \[\];/);
    assert.match(dock, /pushUndo\(undoStack, profileSnapshot\(before\)\)/);
    assert.doesNotMatch(dock, /pushUndo\(undoStack, before\)/);
    assert.match(app, /if \(profileChange\) dock\.clearUndo\(\);/);
    for (const re of [/saveAs\(name\)[^\n]*profileChange: true/, /rename\(from, to\)[^\n]*profileChange: true/, /remove\(name\)[^\n]*profileChange: true/, /duplicate\(name\)[^\n]*profileChange: true/,
      /commitLayout\(next, \{ profileChange: true \}\)/, /commitLayout\(ed\.snapshot, \{ profileChange: true \}\)/, /commitLayout\(layout, \{ profileChange: true \}\); toast\(`Imported/]) assert.match(app, re);
  });

  test("removePanel refuses to leave an empty window (at least one open pane stays)", () => {
    const one = F.tabsNode(["chat"]);
    assert.equal(F.removePanel(one, "chat"), null);
    const l = { ...F.defaultLayout(), profiles: { Solo: one }, active: "Solo" };
    const r = F.applyLayoutOp(l, { kind: "remove", panel: "chat" });
    assert.equal(r.changed, false); assert.equal(r.reason, "last panel");
    // the only OPEN stack goes, a docked (closed) one is left: still refused
    const t = { type: "row", sizes: [30, 70], children: [{ type: "tabs", panels: ["threads"], active: "threads", closed: true, back: 30 }, { type: "tabs", panels: ["chat"], active: "chat" }] };
    assert.equal(F.removePanel(F.validateTree(t), "chat"), null);
    assert.equal(F.applyLayoutOp({ ...F.defaultLayout(), profiles: { T: F.validateTree(t) }, active: "T" }, { kind: "remove", panel: "chat" }).changed, false);
    // a normal close still works
    const two = F.splitNode("row", [F.tabsNode(["threads"]), F.tabsNode(["chat"])]);
    assert.deepEqual(F.listPanels(F.removePanel(two, "threads")), ["chat"]);
  });

  test("drops that would exceed MAX_PER_SPLIT (12) or MAX_DEPTH (8) are refused cleanly (tree stays valid)", () => {
    assert.equal(F.MAX_PER_SPLIT, 12); assert.equal(F.MAX_DEPTH, 8);
    const ids = F.PANEL_IDS.slice(0, 12);
    const wide = F.validateTree(F.splitNode("row", ids.map((p) => F.tabsNode([p]))));
    const extra = F.PANEL_IDS[12];
    assert.equal(F.splitDrop(wide, extra, ids[0], "left"), F.splitDrop(wide, extra, ids[0], "left")); // deterministic
    assert.equal(F.splitDrop(wide, extra, ids[0], "left"), wide, "13th child refused (same tree back)");
    const lw = { ...F.defaultLayout(), profiles: { W: wide }, active: "W" };
    const r = F.applyLayoutOp(lw, { kind: "move", panel: extra, target: ids[0], zone: "right" });
    assert.equal(r.changed, false); assert.equal(r.reason, "limit");
    // depth: alternating row / col nesting 8 levels deep, then one more split at the bottom
    let deep = F.tabsNode(["chat"]); const rest = F.PANEL_IDS.filter((p) => p !== "chat");
    for (let d = 0; d < 7; d++) deep = F.splitNode(d % 2 ? "row" : "col", [F.tabsNode([rest[d]]), deep]);
    deep = F.validateTree(deep);
    assert.equal(F.exceedsLimits(deep), false);
    const refused = F.splitDrop(deep, rest[8], "chat", F.validateTree(deep).type === "col" ? "left" : "top");
    assert.ok(refused === deep || !F.exceedsLimits(refused));
    const ld = { ...F.defaultLayout(), profiles: { D: deep }, active: "D" };
    let limited = 0;
    for (const zone of ["left", "right", "top", "bottom"]) {
      const out = F.applyLayoutOp(ld, { kind: "move", panel: rest[8], target: "chat", zone });
      if (out.changed) assert.doesNotThrow(() => F.validateTree(F.activeTree(out.layout)), zone);
      else { assert.equal(out.reason, "limit", zone); limited++; }
    }
    assert.ok(limited >= 2, "a split that would add a 9th level is refused");
    // a plain stack-as-tab drop is always fine
    assert.ok(F.applyLayoutOp(ld, { kind: "move", panel: rest[8], target: "chat", zone: "center" }).changed);
  });

  test("AltGr typing never fires layout shortcuts (Ctrl+Alt + printable in a text field, or AltGraph down)", async () => {
    const K = await import("../web/keybinds.js");
    const ev = (o) => ({ ctrlKey: false, altKey: false, shiftKey: false, key: "", getModifierState: () => false, ...o });
    const input = { tagName: "INPUT" }; const body = { tagName: "BODY" };
    assert.equal(K.isAltGrTyping(ev({ ctrlKey: true, altKey: true, key: "#", getModifierState: (m) => m === "AltGraph" }), body), true, "AltGraph down");
    for (const key of ["#", "{", "[", "|", "Ł", "@", "€"]) assert.equal(K.isAltGrTyping(ev({ ctrlKey: true, altKey: true, key }), input), true, key);
    assert.equal(K.isAltGrTyping(ev({ ctrlKey: true, altKey: true, key: "@" }), { tagName: "DIV", isContentEditable: true }), true);
    assert.equal(K.isAltGrTyping(ev({ ctrlKey: true, altKey: true, key: "3" }), body), false, "real Ctrl+Alt shortcuts outside text fields still work");
    assert.equal(K.isAltGrTyping(ev({ ctrlKey: true, key: "z" }), input), false);
    assert.equal(K.isAltGrTyping(ev({ ctrlKey: true, altKey: true, key: "ArrowLeft" }), input), false);
    assert.match(read("web", "app.js"), /if \(isAltGrTyping\(e, document\.activeElement\)\) return;/);
  });
});
