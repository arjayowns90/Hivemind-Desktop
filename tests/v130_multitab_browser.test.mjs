// v1.3.0 built-in Browser tabs: the pure tab / group model, shortcuts that never fight Hivemind's own, the order of the
// shell commands, the shell's isolation, the branch pill in the Diffs header, and the strip in headless Chrome.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as T from "../web/browser_tabs.js";
import { stripItems } from "../web/browser_strip.js";
import { createNativeView } from "../web/native_view.js";
import { menuHtml } from "../web/context_menu.js";
import { isMemoryKey } from "../web/ui_memory.js";
import { buildKeymap, defaultKeybinds } from "../web/keybinds.js";
import { clampLensScale, nextLensScale, lensGeometry, stepLensViewport } from "../web/lens_zoom.js";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8").replace(/\r\n/g, "\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const u = (n) => `https://${n}.example/`;
/** "a b" = tabs with those pages; names become ids t1, t2, ... */
const open = (...names) => { let s = T.updateTab(T.createTabsState(), "t1", { url: u(names[0]) }); for (const n of names.slice(1)) s = T.addTab(s, { url: u(n) }); return s; };
const show = (s) => s.tabs.map((t) => `${t.pinned ? "*" : ""}${t.url ? new URL(t.url).host.split(".")[0] : "-"}${t.groupId ? `(${t.groupId})` : ""}${t.id === s.activeId ? "!" : ""}`).join(" ");
/** The rules every operation keeps: ungrouped pinned tabs first, groups in one contiguous piece (pinned members first inside each group). */
function valid(s) {
  const ungroupedPins = s.tabs.filter((t) => t.pinned && !t.groupId).length;
  assert.ok(s.tabs.slice(0, ungroupedPins).every((t) => t.pinned && !t.groupId), `ungrouped pinned first: ${show(s)}`);
  for (const g of s.groups) {
    const at = s.tabs.map((t, i) => (t.groupId === g.id ? i : -1)).filter((i) => i >= 0);
    assert.ok(at.length, "no empty group");
    assert.equal(at.at(-1) - at[0] + 1, at.length, `${g.id} in one piece: ${show(s)}`);
    const members = at.map((i) => s.tabs[i]);
    const gPins = members.filter((t) => t.pinned).length;
    assert.ok(members.slice(0, gPins).every((t) => t.pinned), `pinned members first inside ${g.id}: ${show(s)}`);
  }
  for (const t of s.tabs) assert.ok(!t.groupId || T.groupById(s, t.groupId)); assert.ok(T.activeTab(s)); assert.equal(new Set(s.tabs.map((t) => t.id)).size, s.tabs.length);
  assert.ok(s.tabs.length >= 1 && s.tabs.length <= T.MAX_TABS && s.closed.length <= T.MAX_CLOSED);
  return s;
}

describe("browser tabs: model", () => {
  test("open, switch, duplicate, limit", () => {
    const s = open("a", "b", "c"); assert.equal(show(s), "a b c!");
    const mid = T.addTab(s, { url: u("x"), afterId: "t1", activate: false }); assert.equal(show(mid), "a x b c!"); assert.equal(show(s), "a b c!", "the old state is untouched");
    assert.equal(show(T.duplicateTab(s, "t1")), "a a! b c"); assert.equal(T.setActiveTab(s, "nope"), s);
    let full = s; while (full.tabs.length < T.MAX_TABS) full = T.addTab(full, {}); assert.equal(T.addTab(full, { url: u("z") }), full); assert.equal(T.duplicateTab(full, "t1"), full); valid(full);
    assert.equal(T.tabById(T.addTab(s, { url: "javascript:alert(1)" }), "t4").url, "", "only web pages");
  });
  test("close picks a sensible neighbour; the last tab leaves a blank one; reopen brings tabs back", () => {
    let s = open("a", "b", "c"); s = T.closeTab(T.setActiveTab(s, "t2"), "t2"); assert.equal(show(s), "a c!"); s = T.closeTab(s, "t3"); assert.equal(show(s), "a!");
    s = T.closeTab(s, "t1"); assert.equal(show(s), "-!"); assert.equal(s.closed.length, 3); assert.equal(T.closeTab(s, s.activeId).closed.length, 3, "blank tabs are not remembered");
    s = T.reopenClosedTab(T.reopenClosedTab(s)); assert.equal(show(s), "- a c!"); assert.equal(s.closed.length, 1);
    let many = T.createTabsState(); for (let i = 0; i < 30; i++) many = T.closeTab(T.addTab(many, { url: u(`n${i}`) }), T.nextId(many)); assert.equal(many.closed.length, T.MAX_CLOSED); assert.equal(many.closed.at(-1).url, u("n29"));
    assert.equal(T.reopenClosedTab(T.createTabsState()).tabs.length, 1);
  });
  test("pinned tabs stay left when ungrouped, CAN belong to groups (pinned first inside group), and survive every bulk close", () => {
    let s = T.createGroup(open("a", "b", "c", "d"), ["t2", "t3"]);
    // Pinning a tab inside a group KEEPS it in that group (moving to the pinned front of its group!)
    s = valid(T.togglePinTab(s, "t3")); assert.equal(show(s), "a *c(g1) b(g1) d!");
    // Pinning an ungrouped tab puts it in the leftmost ungrouped pinned block
    s = valid(T.togglePinTab(s, "t4")); assert.equal(show(s), "*d! a *c(g1) b(g1)");
    // Removing a pinned tab from its group keeps it pinned and returns it to the front pinned block
    const removed = valid(T.removeTabFromGroup(s, "t3")); assert.equal(show(removed), "*d! *c a b(g1)");
    // Adding an ungrouped pinned tab into an existing group keeps it pinned inside that group!
    assert.equal(show(valid(T.addTabToGroup(removed, "t3", "g1"))), "*d! a *c(g1) b(g1)");
    // Unpinning inside a group keeps it in that group (right after the group's pinned block)
    s = valid(T.togglePinTab(s, "t3")); assert.equal(show(s), "*d! a c(g1) b(g1)");
    assert.equal(show(T.closeOtherTabs(s, "t1")), "*d! a"); assert.equal(show(T.closeTabsToRight(s, "t1")), "*d! a"); assert.equal(show(T.closeTabsToRight(T.togglePinTab(s, "t1"), "t4")), "*d! *a");
    assert.equal(show(T.addTab(s, { url: u("p"), pinned: true })), "*d *p! a c(g1) b(g1)"); assert.equal(show(T.duplicateTab(s, "t4")), "*d *d! a c(g1) b(g1)");
  });
  test("groups: create, colours, join, leave, ungroup, close, reopen", () => {
    let s = valid(T.createGroup(open("a", "b", "c", "d"), ["t2", "t4"], { title: "Docs", color: "red" })); assert.equal(show(s), "a b(g1) d(g1)! c"); assert.deepEqual(s.groups, [{ id: "g1", title: "Docs", color: "red", collapsed: false }]);
    s = valid(T.createGroup(s, ["t1"])); assert.equal(s.groups[1].color, "blue", "first free colour"); s = valid(T.addTabToGroup(s, "t3", "g1")); assert.equal(show(s), "a(g2) b(g1) d(g1)! c(g1)");
    assert.equal(show(valid(T.removeTabFromGroup(s, "t2"))), "a(g2) d(g1)! c(g1) b"); assert.equal(show(valid(T.createGroup(s, ["t4"]))), "a(g2) b(g1) c(g1) d(g3)!", "taken out of the middle without splitting it");
    assert.equal(show(T.ungroup(s, "g1")), "a(g2) b d! c"); assert.equal(T.updateGroup(s, "g1", { title: "x".repeat(99) }).groups[0].title.length, 40); assert.equal(T.updateGroup(s, "g1", { color: "beige" }), s);
    const added = valid(T.addTab(s, { groupId: "g2" })); assert.equal(show(added), "a(g2) -(g2)! b(g1) d(g1) c(g1)"); assert.equal(T.addTab(s, { url: u("e"), afterId: "t2" }).tabs[2].groupId, "g1", "a link opens in the group it came from");
    let shut = valid(T.closeGroup(s, "g1")); assert.equal(show(shut), "a(g2)!"); assert.deepEqual(shut.groups.map((g) => g.id), ["g2"]); shut = valid(T.reopenClosedTab(shut)); assert.equal(shut.tabs[1].groupId, null, "its group is gone");
    assert.equal(T.reopenClosedTab(T.closeTab(s, "t3")).tabs.find((t) => t.url === u("c")).groupId, "g1", "its group still exists");
    assert.equal(show(valid(T.createGroup(T.togglePinTab(open("a", "b"), "t1"), ["t1"]))), "*a(g1) b!", "grouping a pinned tab keeps it pinned inside the group");
    // Custom hex colors on tab groups validate, normalize lowercase, resolve via groupColorHex, and survive serialization!
    const custom = valid(T.updateGroup(s, "g1", { color: "#FF6600" }));
    assert.equal(custom.groups[0].color, "#ff6600");
    assert.equal(T.groupColorHex(custom.groups[0].color), "#ff6600");
    assert.equal(T.normalizeTabsState(T.serializeTabsState(custom)).groups[0].color, "#ff6600");
    assert.deepEqual(T.GROUP_COLORS, ["blue", "red", "yellow", "green", "pink", "purple", "cyan", "grey"]); for (const c of T.GROUP_COLORS) assert.match(T.GROUP_HEX[c], /^#[0-9a-f]{6}$/);
  });
  test("collapsing moves on to a tab that shows; going to a hidden tab unfolds its group", () => {
    let s = T.setActiveTab(T.createGroup(open("a", "b", "c", "d"), ["t2", "t3"]), "t2"); s = T.updateGroup(s, "g1", { collapsed: true }); assert.equal(show(s), "a b(g1) c(g1) d!");
    assert.deepEqual(T.visibleTabs(s).map((t) => t.id), ["t1", "t4"]); assert.equal(T.nextTabId(s, 1), "t1"); assert.equal(T.nextTabId(T.setActiveTab(s, "t1"), 1), "t4"); assert.equal(T.tabIdByIndex(s, 2), "t4");
    assert.equal(T.setActiveTab(s, "t3").groups[0].collapsed, false); const only = T.updateGroup(T.createGroup(open("a"), ["t1"]), "g1", { collapsed: true }); assert.equal(only.activeId, "t1");
    assert.equal(T.tabIdByIndex(open("a", "b", "c"), 9), "t3"); assert.equal(T.tabIdByIndex(open("a"), 5), null); assert.equal(T.nextTabId(open("a", "b", "c"), 1), "t1");
  });
  test("moving keeps pinned left and groups whole, and joins or leaves groups", () => {
    const s = T.togglePinTab(T.createGroup(open("p", "a", "b", "c", "d"), ["t3", "t4"]), "t1"); assert.equal(show(s), "*p a b(g1) c(g1) d!");
    assert.equal(show(valid(T.moveTab(s, "t5", 0))), "*p d! a b(g1) c(g1)", "never before an ungrouped pinned tab"); assert.equal(show(valid(T.moveTab(s, "t1", 4))), "*p a b(g1) c(g1) d!", "an ungrouped pinned tab stays in its block unless dragged into a group");
    assert.equal(show(valid(T.moveTab(s, "t1", 3, { targetGroupId: "g1" }))), "a *p(g1) b(g1) c(g1) d!", "dragging a pinned tab into a group keeps it pinned inside that group");
    assert.equal(show(valid(T.moveTab(s, "t5", 3))), "*p a b(g1) d(g1)! c(g1)", "dropped between two members"); assert.equal(show(valid(T.moveTab(s, "t2", 4, { targetGroupId: "g1" }))), "*p b(g1) c(g1) a(g1) d!");
    assert.equal(show(valid(T.moveTab(s, "t3", 1, { targetGroupId: null }))), "*p b a c(g1) d!"); assert.equal(show(valid(T.moveTab(s, "t5", 3, { targetGroupId: null }))).split(" ").filter((x) => x.includes("g1")).length, 2);
    assert.equal(T.moveTab(s, "t2", 1), s, "dropped where it was");
  });
  test("drop target from the pointer", () => {
    const s = T.createGroup(open("a", "b", "c", "d"), ["t2", "t3"]); // a [g1] b c d
    const items = [["tab", "t1", 0, 100], ["group", "g1", 100, 140], ["tab", "t2", 140, 240], ["tab", "t3", 240, 340], ["tab", "t4", 340, 440]].map(([kind, id, left, right]) => ({ kind, id, left, right }));
    const drop = (st, id, x) => { const d = T.dropTarget(st, id, items, x); return show(valid(T.moveTab(st, id, d.index, d))); };
    assert.equal(drop(s, "t4", 10), "d! a b(g1) c(g1)"); assert.equal(drop(s, "t4", 130), "a d(g1)! b(g1) c(g1)", "right after the label"); assert.equal(drop(s, "t4", 235), "a b(g1) d(g1)! c(g1)");
    assert.equal(drop(s, "t1", 330), "b(g1) c(g1) a(g1) d!", "over the end of the group"); assert.equal(drop(s, "t1", 350), "b(g1) c(g1) a d!", "just past it"); assert.equal(drop(s, "t2", 430), "a c(g1) d! b");
    const folded = T.updateGroup(s, "g1", { collapsed: true }); const d = T.dropTarget(folded, "t1", [items[1], { ...items[4], left: 140, right: 240 }], 135); assert.equal(show(T.moveTab(folded, "t1", d.index, d)), "b(g1) c(g1) a d!");
    const one = T.createGroup(open("a", "b"), ["t2"]); const keep = T.dropTarget(one, "t2", items.slice(0, 2), 139); assert.deepEqual([keep.index, keep.targetGroupId], [1, "g1"], "the only member keeps its group beside the label");
  });
  test("2,000 random operations never break the rules, and every state survives a restart", () => {
    let s = T.createTabsState(); let seed = 11; const rnd = (n) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n; const id = () => s.tabs[rnd(s.tabs.length)].id; const gid = () => s.groups[rnd(s.groups.length || 1)]?.id;
    const ops = [() => T.addTab(s, { url: u(`n${rnd(99)}`), afterId: rnd(2) ? id() : null }), () => T.addTab(s, { url: u("g"), groupId: gid() || null }), () => T.closeTab(s, id()), () => T.reopenClosedTab(s), () => T.duplicateTab(s, id()), () => T.setActiveTab(s, id()), () => T.togglePinTab(s, id()),
      () => T.createGroup(s, [id(), id()]), () => T.updateGroup(s, gid(), { collapsed: rnd(2) === 1 }), () => T.addTabToGroup(s, id(), gid()), () => T.removeTabFromGroup(s, id()), () => (rnd(6) ? s : T.ungroup(s, gid())), () => (rnd(9) ? s : T.closeGroup(s, gid())), () => T.moveTab(s, id(), rnd(26), { targetGroupId: [undefined, null, gid()][rnd(3)] }), () => (rnd(12) ? s : T.closeOtherTabs(s, id()))];
    for (let i = 0; i < 2000; i++) { s = valid(ops[rnd(ops.length)]()); if (i % 50 === 0) assert.equal(T.serializeTabsState(T.normalizeTabsState(T.serializeTabsState(s))), T.serializeTabsState(s)); }
  });
  test("saved state: private fields only, junk is dropped, new ids never collide", () => {
    let s = T.createGroup(open("a", "b"), ["t2"], { title: "Work" }); s = T.updateTab(s, "t1", { loading: true, playingAudio: true, canGoBack: true, muted: true, zoom: 1.25, favicon: "https://a.example/i.png" });
    const back = T.normalizeTabsState(T.serializeTabsState(s)); assert.equal(show(back), show(s)); assert.deepEqual([back.tabs[0].loading, back.tabs[0].playingAudio, back.tabs[0].canGoBack, back.tabs[0].muted, back.tabs[0].zoom], [false, false, false, true, 1.25]);
    assert.equal(T.addTab(back, {}).activeId, "t3"); assert.equal(T.createGroup(back, ["t1"]).groups[1].id, "g2");
    for (const junk of [null, "", "{", 7, [], {}, { tabs: "x" }, { tabs: [null, { id: "A B" }, { id: 3 }] }]) assert.equal(show(valid(T.normalizeTabsState(junk))), "-!");
    const odd = valid(T.normalizeTabsState({ activeId: "gone", tabs: [{ id: "x", url: "file:///C:/x", groupId: "nope", zoom: 99 }, { id: "x", url: u("dup") }, { id: "y", url: u("y"), groupId: "g7", favicon: "data:image/png,x" }], groups: [{ id: "g7", color: "plaid" }, { id: "g8" }], closed: [{ url: "javascript:1" }, { url: u("ok") }] }));
    assert.equal(show(odd), "-! y(g7)"); assert.equal(odd.groups[0].color, "grey"); assert.equal(odd.tabs[1].favicon, ""); assert.equal(odd.closed.length, 1); assert.equal(T.normalizeTabsState({ tabs: Array.from({ length: 80 }, (_, i) => ({ id: `t${i}` })) }).tabs.length, T.MAX_TABS);
    assert.equal(T.BROWSER_TABS_KEY, "hmd_browser_tabs_v1"); assert.equal(isMemoryKey(T.BROWSER_TABS_KEY), true, "mirrored by Full State Memory");
  });
});

describe("browser tabs: shortcuts never fight Hivemind's", () => {
  const key = (code, mods = "", k = "") => ({ code, key: k, ctrlKey: mods.includes("c"), shiftKey: mods.includes("s"), altKey: mods.includes("a"), metaKey: mods.includes("m") });
  const mine = new Set(buildKeymap(defaultKeybinds()).keys.keys());
  test("Chrome's keys map to actions", () => {
    for (const [e, want] of [[key("KeyT", "c"), "new_tab"], [key("KeyW", "c"), "close_tab"], [key("KeyT", "cs"), "reopen_tab"], [key("KeyL", "c"), "focus_url"], [key("KeyR", "c"), "reload"], [key("F5"), "reload"], [key("ArrowLeft", "a"), "back"], [key("ArrowRight", "a"), "forward"],
      [key("PageUp", "c"), "prev_tab"], [key("PageDown", "c"), "next_tab"], [key("F12"), "devtools"], [key("Digit1", "c"), "tab_1"], [key("Digit9", "c"), "tab_9"]]) assert.equal(T.browserShortcutFromEvent(e, mine), want, e.code);
  });
  test("every default keybind stays Hivemind's; a keybind the user adds wins too", () => {
    assert.deepEqual(Object.keys(T.BROWSER_SHORTCUTS).filter((c) => mine.has(c)), [], "zero conflicts out of the box");
    for (const e of [key("Tab", "c"), key("Tab", "cs"), key("Digit1", "ca"), key("Digit6", "ca"), key("KeyK", "c"), key("KeyL", "a"), key("Comma", "c"), key("KeyW", "cs"), key("KeyT"), key("KeyT", "cm"), key("Digit0", "c")]) assert.equal(T.browserShortcutFromEvent(e, mine), null, JSON.stringify(e));
    assert.equal(T.browserShortcutFromEvent(key("KeyT", "c"), new Set(["Ctrl+T"])), null); assert.equal(T.browserShortcutFromEvent(key("KeyT", "c"), ["Ctrl+T"]), null);
    assert.equal(T.browserShortcutFromEvent({ ...key("KeyT", "c"), isComposing: true }, mine), null); assert.equal(T.browserShortcutFromEvent({ ...key("KeyT", "c"), getModifierState: () => true }, mine), null, "AltGr is typing");
  });
  test("the shell knows the same keys", () => {
    const rs = read("src-tauri", "src", "native_browser.rs"); const table = rs.slice(rs.indexOf("fn chrome_shortcut("), rs.indexOf("#[cfg(test)]\nfn chrome_shortcut_action"));
    for (const [combo, action] of Object.entries(T.BROWSER_SHORTCUTS)) if (!action.startsWith("tab_")) assert.ok(table.includes(`hit("${action}", "${combo}")`), combo);
    assert.match(rs, /args\.SetHandled\(true\)\?;/); assert.match(rs, /const MAX_LIVE_TABS: usize = 24;/); assert.equal(T.MAX_TABS, 60); assert.equal(T.MAX_LIVE_TABS, 24);
  });
});

describe("browser tabs: shell wiring and isolation", () => {
  const rs = read("src-tauri", "src", "native_browser.rs"); const cap = JSON.parse(read("src-tauri", "capabilities", "default.json")); const lib = read("src-tauri", "src", "lib.rs");
  test("no capability reaches a tab; the new commands answer the main window only", () => {
    for (const w of cap.webviews) for (const l of ["browser-tab-default", "browser-tab-t1", "browser-tab-main"]) assert.ok(!new RegExp(`^${w.replace("*", ".*")}$`).test(l), `${w} must not match ${l}`);
    for (const c of ["browser_native_switch", "browser_native_close_tab"]) {
      assert.ok(lib.includes(`native_browser::${c},`)); assert.ok(read("src-tauri", "build.rs").includes(`"${c}"`)); assert.ok(cap.permissions.includes(`allow-${c.replace(/_/g, "-")}`));
      const a = rs.indexOf(`pub fn ${c}(`); assert.match(rs.slice(a, a + 260), /only_host\(&webview\)\?;/);
    }
  });
  test("every tab: shared profile, no tracking prevention, own events, real new tabs", () => {
    assert.equal(rs.match(/data_directory\(/g).length, 1, "one profile for all tabs"); assert.match(rs, /SetPreferredTrackingPreventionLevel\(COREWEBVIEW2_TRACKING_PREVENTION_LEVEL_NONE\)/);
    assert.match(rs, /payload\["tabId"\] = json!\(tab_id\);/); assert.match(rs, /Popup::NewTab\(u\) => \{[\s\S]{0,200}"kind": "new_tab"[\s\S]{0,120}NewWindowResponse::Deny/); assert.match(rs, /NewWindowResponse::Create \{ window: pop_win \}/);
    for (const k of ["nav", "load", "title", "zoom", "fullscreen", "download", "done", "new_tab", "audio", "favicon", "shortcut"]) assert.ok(rs.includes(`"kind": "${k}"`), k);
  });
});

describe("browser tabs: only the tab in front is ever on screen", () => {
  function shell() {
    const s = { pages: new Map(), active: null, wanted: false, calls: [], slow: 0 };
    s.invoke = async (cmd, a = {}) => {
      const c = cmd.replace("browser_native_", ""); s.calls.push([c, a.tabId ?? a.action ?? a.visible]);
      if (c === "open") { await sleep(s.slow); s.pages.set(a.tabId, a.url); s.active = a.tabId; s.wanted = true; return null; }
      if (c === "switch") { s.active = a.tabId; if (!s.pages.has(a.tabId)) s.wanted = false; return s.pages.has(a.tabId); }
      if (c === "close_tab") { s.pages.delete(a.tabId); if (s.active === a.tabId) { s.active = null; s.wanted = false; } return null; }
      if (c === "close") { s.pages.clear(); s.active = null; s.wanted = false; return null; }
      if (c === "visible") s.wanted = a.visible;
      if (!s.pages.has(s.active)) throw "no page is open";
      if (c === "nav" && a.action === "go") s.pages.set(a.tabId ?? s.active, a.url);
      return c === "capture" ? "data:image/png;base64,AA==" : null;
    };
    Object.defineProperty(s, "onScreen", { get: () => (s.wanted && s.pages.has(s.active) ? s.active : null) });
    return s;
  }
  const rig = async () => { const s = shell(); const v = createNativeView({ invoke: s.invoke, measure: () => ({ x: 1, y: 2, width: 300, height: 200 }) }); await v.setActive(true); for (const t of ["a", "b"]) { await v.switchTab(t); await v.open(`https://${t}.example/`, t); } return { s, v }; };
  test("switch, blank tab, close, close all", async () => {
    const { s, v } = await rig(); assert.equal(s.onScreen, "b"); assert.equal(await v.switchTab("a"), true); assert.equal(s.onScreen, "a"); assert.equal(s.pages.size, 2, "the other page stays alive");
    assert.equal(await v.switchTab("new"), false); assert.equal(s.onScreen, null); assert.equal(v.shown, false); const n = s.calls.length; await v.switchTab("new2"); assert.equal(s.calls.length, n, "nothing to tell the shell");
    await v.switchTab("b"); assert.equal(s.onScreen, "b"); await v.closeTab("a"); assert.equal(s.onScreen, "b"); await v.closeTab("b"); assert.equal(v.loaded, false); await v.closeTab("never-loaded"); assert.equal(s.pages.size, 0);
    await v.switchTab("a"); await v.open("https://a.example/", "a"); await v.close(); assert.deepEqual([...v.live], []); assert.equal(s.onScreen, null);
  });
  test("a covered page stays hidden through a switch and shows when the cover goes", async () => {
    const { s, v } = await rig(); await v.setObscured("menu", true); assert.equal(s.onScreen, null); await v.switchTab("a"); assert.equal(s.onScreen, null); await v.setObscured("menu", false); assert.equal(s.onScreen, "a");
    await v.setObscured("menu", true); await v.switchTab("new"); await v.switchTab("b"); assert.equal(s.onScreen, null); await v.setObscured("menu", false); assert.equal(s.onScreen, "b");
    await v.setActive(false); await v.switchTab("a"); assert.equal(s.onScreen, null, "another panel is in front"); await v.setActive(true); assert.equal(s.onScreen, "a");
  });
  test("quick clicks: a slow page never lands on top of the tab picked after it", async () => {
    const { s, v } = await rig(); s.slow = 20;
    const p = [v.switchTab("c"), v.open("https://c.example/", "c"), v.switchTab("a")]; await Promise.all(p); assert.equal(s.onScreen, "a"); assert.equal(v.tab, "a");
    const q = [v.switchTab("d"), v.switchTab("b"), v.open("https://d.example/", "d")]; assert.equal((await Promise.all(q))[2], false, "left before it loaded: nothing opens"); assert.ok(!s.pages.has("d")); assert.equal(s.onScreen, "b");
  });
});

describe("browser tabs: markup", () => {
  const esc = (x) => String(x).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
  test("strip pills: pinned have no ×, sound only where it can be muted, page text is escaped", () => {
    let s = T.updateTab(open("a", "b"), "t1", { title: '<img src=x onerror="1">', playingAudio: true }); s = T.togglePinTab(T.createGroup(s, ["t1"], { title: "<b>" }), "t2"); const it = stripItems(s, { esc, canMute: true, live: new Set(["t1"]) });
    assert.deepEqual(it.map((i) => i.key), ["t:t2", "g:g1", "t:t1"]); assert.ok(!it[0].html.includes("br-x") && it[0].cls.includes("pinned") && it[0].cls.includes("lazy")); assert.ok(it[2].html.includes('data-brt="mute"') && it[2].html.includes("br-x"));
    for (const i of it) assert.ok(!/<b>|<img src=x/.test(i.html)); assert.ok(!stripItems(s, { esc })[2].html.includes("mute"));
  });
  test("menus can tint an icon; only with a plain colour", () => {
    assert.match(menuHtml([{ label: "Red", icon: "●", color: "#f28b82" }]), /class="ctx-ico" aria-hidden="true" style="color:#f28b82">●/); assert.ok(!menuHtml([{ label: "x", color: 'red" onclick="1' }]).includes("style"));
  });
  test("the branch pill sits in the Diffs header, the red count stays in the top bar; no sideways scrollbars; version and changelog", () => {
    const html = read("web", "index.html"); const css = read("web", "styles.css"); const part = (a, b) => html.slice(html.indexOf(a), html.indexOf(b, html.indexOf(a)));
    assert.ok(!part('data-panel="threads"', 'data-panel="metrics"').includes("gitInd")); assert.match(part('id="view-diffs"', "</section>"), /<div class="pane-head"><button type="button" class="gitind" id="gitInd"/); assert.equal(html.match(/id="gitInd"/g).length, 1);
    assert.match(part('id="tabs"', "</nav>"), /data-tab="diffs"[\s\S]*?<span class="badge" id="diffBadge" hidden>/); assert.ok(!/overflow-x:\s*(auto|scroll)/.test(css)); assert.match(css, /\.br-tabs \{[^}]*height: 32px/);
    assert.match(JSON.parse(read("package.json")).version, /^\d+\.\d+\.\d+$/); assert.ok(read("package.json").includes("tests/v130_multitab_browser.test.mjs")); assert.match(read("CHANGELOG.md"), /^## v1\.3\.0$/m); assert.ok(!/^## v1\.2\.34$/m.test(read("CHANGELOG.md")));
  });
});

const BROWSER = findBrowser();
// the desktop shell as native_browser.rs behaves with tabs
const SHELL_JS = `(() => {
  const n = window.__native = { calls: [], pages: {}, active: null, wanted: false, get onScreen() { return this.wanted && this.active in this.pages ? this.active : null; } };
  // every transformCallback gets its own id and plugin:event|listen keeps an ARRAY of handlers per event, like Tauri:
  // the v1.3.19 drag-drop listeners register after the browser's and must not replace it
  const cbs = new Map(); const listeners = {}; let nextCb = 1;
  window.__listeners = listeners;
  window.__fire = (payload) => { for (const id of listeners["browser-native-event"] || []) cbs.get(id)?.({ event: "browser-native-event", payload }); return true; };
  window.__TAURI_INTERNALS__ = { transformCallback: (f) => { const id = nextCb++; cbs.set(id, f); return id; }, invoke: async (c, a = {}) => {
    if (c === "plugin:event|listen") { (listeners[a.event] ||= []).push(a.handler); return a.handler; }
    if (!c.startsWith("browser_native_")) return c === "win_get_start_with_windows" ? false : null;
    const k = c.slice(15); n.calls.push([k, a]);
    if (k === "open") { n.pages[a.tabId] = a.url; n.active = a.tabId; n.wanted = true; return null; }
    if (k === "switch") { n.active = a.tabId; const has = a.tabId in n.pages; if (!has) n.wanted = false; return has; }
    if (k === "close_tab") { delete n.pages[a.tabId]; if (n.active === a.tabId) { n.active = null; n.wanted = false; } return null; }
    if (k === "close") { n.pages = {}; n.active = null; n.wanted = false; return null; }
    if (k === "visible") n.wanted = a.visible;
    if (k === "nav" && a.action === "focus_host") return null;
    if (!(n.active in n.pages)) throw "no page is open";
    if (k === "nav" && a.action === "go") n.pages[a.tabId ?? n.active] = a.url;
    return k === "capture" ? "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==" : null;
  } };
})()`;

describe("browser tabs: the strip in headless Chrome (mocked desktop shell)", { skip: BROWSER ? false : "no Chrome / Edge on this machine" }, () => {
  let demo; let page; const ev = (e) => page.evaluate(e);
  const ready = async () => { await sleep(400); await page.waitFor("document.readyState === 'complete' && !!window.__hmd && document.querySelectorAll('#dock .dock-pane').length > 0"); await sleep(500); };
  const strip = () => ev(`[...document.querySelectorAll(".br-tablist > *")].filter((e) => !e.hidden).map((e) => e.dataset.brTab ? (e.classList.contains("pinned") ? "*" : "") + e.dataset.brTab + (e.classList.contains("on") ? "!" : "") : "[" + e.dataset.brGroup + "]").join(" ")`);
  const is = async (want, why) => { for (let i = 0; i < 40 && await strip() !== want; i++) await sleep(50); assert.equal(await strip(), want, why); };
  const onScreen = (id, why = "") => page.waitFor(`window.__native.onScreen === ${JSON.stringify(id)}`, 4000).catch(async () => assert.fail(`${why}: ${await ev("JSON.stringify([window.__native.onScreen, window.__native.active, window.__native.pages])")} instead of ${id}`));
  const mid = (sel) => ev(`(() => { const r = document.querySelector('${sel}').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, l: r.left, r: r.right }; })()`);
  const click = (sel) => ev(`document.querySelector('${sel}').click(); true`);
  const menu = async (sel, ...labels) => {
    await ev(`(() => { const r = document.querySelector('${sel}').getBoundingClientRect(); document.querySelector('${sel}').dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + 8, clientY: r.bottom - 4 })); return true; })()`);
    await page.waitFor(`!!document.querySelector(".ctx-menu")`); const all = await ev(`[...document.querySelectorAll(".ctx-menu .ctx-label")].map((e) => e.textContent)`);
    for (const l of labels) { await ev(`(() => { const b = [...document.querySelectorAll(".ctx-menu:last-of-type .ctx-item")].find((e) => e.querySelector(".ctx-label").textContent === ${JSON.stringify(l)}); if (!b) throw new Error("no item ${l}"); b.click(); return true; })()`); await sleep(60); }
    return all;
  };
  const keys = (code, key, mods = {}) => ev(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown", ${JSON.stringify({ code, key, bubbles: true, cancelable: true, ...mods })})); true`);
  before(async () => {
    demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app"] }, serverOptions: { requireAuth: true } });
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1440, height: 900 });
    await page.S("Page.addScriptToEvaluateOnNewDocument", { source: SHELL_JS }); await ev("location.reload(); true"); await ready(); await click('.tab[data-tab="browser"]'); await sleep(300);
  });
  after(async () => { await page?.close(); await demo?.close(); await rmDirRetry(demo?.dataDir); });

  test("a link for a new tab opens beside its page; both pages stay alive; + opens Google default homepage", async () => {
    await is("t1!"); await ev(`window.__hmd.browserPanel.open("https://one.example/").then(() => true)`); await onScreen("t1");
    await ev(`__fire({ kind: "new_tab", tabId: "t1", fromTabId: "t1", url: "https://two.example/" }); true`); await is("t1 t2!"); await onScreen("t2"); assert.deepEqual(await ev("window.__native.pages"), { t1: "https://one.example/", t2: "https://two.example/" });
    await click('[data-brt="new"]'); await is("t1 t2 t3!"); await onScreen("t3", "Google default new tab"); assert.equal(await ev(`document.querySelector(".br-url").value`), "https://www.google.com");
    await click('[data-br-tab="t1"]'); await onScreen("t1"); assert.equal(await ev(`document.querySelector(".br-url").value`), "https://one.example/"); assert.equal(await ev(`window.__native.calls.filter((c) => c[0] === "open").length`), 3, "switching never reloads");
  });
  test("events reach their own tab: title, icon, sound and mute in the background", async () => {
    await ev(`__fire({ kind: "title", tabId: "t2", title: "Second" }); __fire({ kind: "audio", tabId: "t2", playing: true }); __fire({ kind: "nav", tabId: "t2", url: "https://two.example/x", canGoBack: true, canGoForward: false }); __fire({ kind: "title", tabId: "gone", title: "?" }); true`);
    assert.deepEqual(await ev(`[document.querySelector('[data-br-tab="t2"] .br-title').textContent, document.querySelector(".br-url").value, document.querySelector('[data-br="back"]').disabled]`), ["Second", "https://one.example/", true]);
    await click('[data-br-tab="t2"] [data-brt="mute"]'); await sleep(60); assert.deepEqual(await ev(`window.__native.calls.findLast((c) => c[0] === "nav")[1]`), { action: "mute", tabId: "t2", muted: true }); await is("t1! t2 t3", "muting does not switch");
  });
  test("right-click a tab: pin, group; right-click a group: colour, fold; the page hides while a menu is open", async () => {
    const items = await menu('[data-br-tab="t2"]');
    for (const l of ["New tab to the right", "Reload", "Duplicate", "Unmute tab", "Pin tab", "Add to new group", "Close tab", "Close other tabs", "Close tabs to the right", "Reopen closed tab"]) assert.ok(items.includes(l), l);
    assert.ok(!items.some((l) => /^Panel/.test(l))); await ev(`document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); true`);
    await menu('[data-br-tab="t2"]', "Pin tab"); await is("*t2 t1! t3"); assert.equal(await ev(`!!document.querySelector('[data-br-tab="t2"] .br-x')`), false); const w = await mid('[data-br-tab="t2"]'); assert.ok(Math.abs(w.r - w.l - 34) < 1.5, `icon pill ${w.r - w.l}px`);
    await menu('[data-br-tab="t1"]', "Add to new group"); await is("*t2 [g1] t1! t3"); await menu('[data-br-tab="t3"]', "Add to existing group", "Blue group"); await is("*t2 [g1] t1! t3");
    await menu('[data-br-group="g1"]', "Green"); assert.equal(await ev(`getComputedStyle(document.querySelector('[data-br-group="g1"] .br-gdot')).backgroundColor`), "rgb(129, 201, 149)"); assert.equal(await ev(`getComputedStyle(document.querySelector('[data-br-tab="t3"]'), "::after").backgroundColor`), "rgb(129, 201, 149)");
    await menu('[data-br-group="g1"]', "Rename group…"); await page.waitFor(`!!document.querySelector("#modalBack form input[name=v]")`); await ev(`(() => { const f = document.querySelector("#modalBack form"); f.v.value = "Research"; f.requestSubmit(); return true; })()`); await page.waitFor(`document.querySelector('[data-br-group="g1"]').textContent === "Research"`);
    const b = await mid('[data-br-tab="t1"]'); assert.ok(b.r - b.l > 60, `a tab with room shows its title (${b.r - b.l}px)`);
    assert.ok(await ev(`getComputedStyle(document.querySelector('[data-br-tab="t1"] .br-title')).display !== "none"`), "tab title visible");
    await click('[data-br-group="g1"]'); await is("*t2! [g1]", "folded, the pinned tab takes over"); await onScreen("t2"); await click('[data-br-group="g1"]'); await is("*t2! [g1] t1 t3"); await click('[data-br-tab="t1"]'); await onScreen("t1");
    await menu('[data-br-tab="t1"]'); await page.waitFor("window.__native.onScreen === null || !document.querySelector('.ctx-menu')"); assert.equal(await ev("window.__native.onScreen"), null, "hidden under the menu"); await ev(`document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); true`); await onScreen("t1");
  });
  test("drag with the mouse: out of the group and back in; a drag is not a click", async () => {
    const drag = async (from, x) => { const a = await mid(from); await page.hoverAt(a.x, a.y); await page.mouse("mousePressed", a.x, a.y); await page.mouse("mouseMoved", (a.x + x) / 2, a.y); await page.mouse("mouseMoved", x, a.y); const mark = await ev(`!document.querySelector(".br-drop").hidden`); await page.mouse("mouseReleased", x, a.y, { buttons: 0 }); await sleep(80); assert.equal(mark, true, "drop mark"); };
    await click('[data-brt="new"]'); await is("*t2 [g1] t1 t3 t4!"); await click('[data-br-tab="t1"]'); await onScreen("t1");
    await drag('[data-br-tab="t3"]', (await mid('[data-br-tab="t4"]')).r - 4); await is("*t2 [g1] t1! t4 t3"); assert.equal(await ev(`document.querySelector('[data-br-tab="t3"]').dataset.group ?? null`), null);
    await drag('[data-br-tab="t4"]', (await mid('[data-br-tab="t1"]')).l + 6); await is("*t2 [g1] t4 t1! t3"); await drag('[data-br-tab="t2"]', (await mid('[data-br-tab="t3"]')).r - 4); await is("*t2 [g1] t4 t1! t3", "pinned stays left");
    assert.equal(await ev(`document.querySelector(".br-drop").hidden`), true); await onScreen("t1");
  });
  test("keys in the panel and in the page; Hivemind's own keybinds win", async () => {
    await ev(`document.querySelector(".br-url").focus(); true`); await keys("PageDown", "PageDown", { ctrlKey: true }); await is("*t2 [g1] t4 t1 t3!"); await ev(`document.querySelector(".br-url").focus(); true`); await keys("KeyW", "w", { ctrlKey: true }); await is("*t2 [g1] t4 t1!", "nearest tab"); await onScreen("t1");
    await ev(`__fire({ kind: "shortcut", tabId: "t1", action: "new_tab", combo: "Ctrl+T" }); true`); await page.waitFor(`document.activeElement.className === "br-url"`); await sleep(80); assert.ok(await ev(`window.__native.calls.some((c) => c[0] === "nav" && c[1].action === "focus_host")`), "the keyboard comes back to the address bar");
    await ev(`__fire({ kind: "shortcut", tabId: "t1", action: "close_tab", combo: "Ctrl+W" }); true`); await sleep(80); const n = (await strip()).split(" ").length; assert.equal(n, 5, "a page in the background gives no orders");
    await keys("Digit1", "1", { ctrlKey: true }); await is((await strip()).replace("!", "").replace("*t2", "*t2!")); await onScreen("t2"); await ev(`__fire({ kind: "shortcut", tabId: "t2", action: "close_tab", combo: "Ctrl+W" }); true`); await sleep(80); assert.ok((await strip()).startsWith("*t2!"), "Ctrl+W leaves pinned tabs alone");
    // the user gives Ctrl+T to Hivemind
    await ev(`document.querySelector("#composer").focus(); true`); const before0 = await strip(); await keys("KeyW", "w", { ctrlKey: true }); await sleep(60); assert.equal(await strip(), before0, "typing in the chat box is not the browser's business");
    const rows = [...defaultKeybinds(), { id: "kb-x", action: "nav.settings", shortcut: "Ctrl+T", enabled: true }];
    await ev(`fetch("/api/settings", { method: "POST", headers: { "content-type": "application/json", "x-hivemind-token": ${JSON.stringify(demo.app.accessToken)} }, body: JSON.stringify({ keybinds: ${JSON.stringify(rows)} }) }).then((r) => r.ok)`); await page.waitFor(`window.__hmd.keybinds().some((r) => r.id === "kb-x")`, 8000);
    await ev(`__fire({ kind: "shortcut", tabId: "t2", action: "new_tab", combo: "Ctrl+T" }); true`); await page.waitFor(`!document.querySelector("#modalBack").hidden`); assert.equal(await strip(), before0, "Settings opened, no new tab"); await ev(`window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); true`); await onScreen("t2");
  });
  test("24 tabs fit without a scrollbar and the one in front is in view; middle-click closes; + stays visible", async () => {
    await ev(`(() => { const p = window.__hmd.browserPanel; let n = 0; const go = () => p.tabs.tabs.length < 24 && n++ < 30 ? p.openTab("https://n" + n + ".example/").then(go) : true; return go(); })()`); assert.equal(await ev("window.__hmd.browserPanel.tabs.tabs.length"), 24);
    const r = await ev(`(() => { const l = document.querySelector(".br-tablist"), a = l.querySelector(".on").getBoundingClientRect(), b = l.getBoundingClientRect(), p = document.querySelector(".br-newtab").getBoundingClientRect(), h = document.querySelector(".br-tabs"), w = h.getBoundingClientRect(); return { bar: l.offsetHeight - l.clientHeight, seen: a.left >= b.left - 1 && a.right <= b.right + 1, plus: p.right <= w.right + 1 && p.width > 10, h: w.height, o: h.scrollWidth <= h.clientWidth }; })()`);
    assert.deepEqual([r.bar, r.seen, r.plus, r.o], [0, true, true, true], JSON.stringify(r)); await click('[data-brt="new"]'); assert.equal(await ev("window.__hmd.browserPanel.tabs.tabs.length"), 25); const last = await ev("window.__hmd.browserPanel.tabs.activeId");
    await ev(`document.querySelector('[data-br-tab="${last}"]').dispatchEvent(new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true })); document.querySelector('[data-br-tab="t2"]').dispatchEvent(new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true })); true`); await sleep(100);
    assert.deepEqual(await ev(`[window.__hmd.browserPanel.tabs.tabs.length, "t2" in window.__native.pages, "${last}" in window.__native.pages]`), [24, true, false]);
  });
  test("restart: tabs, pins and groups are back, nothing loads until a click", async () => {
    await menu('[data-br-tab="t2"]', "Close other tabs"); await is("*t2!"); await ev(`window.__hmd.browserPanel.openTab("https://three.example/").then(() => true)`); await click('[data-br-tab="t2"]'); await onScreen("t2"); const was = await strip(); await ev("location.reload(); true"); await ready();
    await is(was); assert.deepEqual(await ev("window.__native.pages"), {}); assert.equal(await ev(`document.querySelector(".br-url").value`), "https://two.example/x", "its address is ready");
    await click(".br-resume"); await onScreen("t2"); assert.equal(await ev("window.__native.pages.t2"), "https://two.example/x"); assert.ok(await ev(`window.__native.calls.some((c) => c[0] === "nav" && c[1].action === "mute" && c[1].muted === true)`), "still muted");
    await ev(`window.__hmd.browserPanel.open("https://link.example/").then(() => true)`); assert.equal(await ev("window.__native.pages.t2"), "https://two.example/x", "a chat link never replaces a pinned page"); assert.equal((await strip()).split(" ").length, 3);
    await click('[data-br="stop"]'); await page.waitFor("Object.keys(window.__native.pages).length === 0"); assert.equal((await strip()).split(" ").length, 3, "■ frees the memory, the tabs stay");
  });
  test("Diffs header shows the branch pill; a click refreshes; no errors on the page", async () => {
    await click('.tab[data-tab="diffs"]'); await page.waitFor(`document.querySelector("#gitInd").getBoundingClientRect().width > 20`); const r = await ev(`(() => { const p = document.querySelector("#gitInd").getBoundingClientRect(), h = document.querySelector("#view-diffs .pane-head"), b = h.getBoundingClientRect(); return { in: p.left >= b.left && p.right <= b.right, spill: h.scrollWidth - h.clientWidth, h: p.height, text: document.querySelector("#gitText").textContent, cut: document.querySelector("#gitText").scrollWidth - document.querySelector("#gitText").clientWidth }; })()`);
    assert.match(r.text, /^\S+ · \d+$/); assert.ok(r.cut <= 0, "branch and count are readable");
    assert.equal(r.in, true); assert.ok(r.spill <= 0, JSON.stringify(r)); assert.ok(r.h <= 26); await click("#gitInd"); await sleep(200); assert.deepEqual(page.errors, []);
  });
});

describe("v1.3.0 unit: camera-lens zoom, theater mode, fullscreen & fast splash", () => {
  test("lens_zoom helpers clamp 1x..3x and anchor toward cursor", () => {
    assert.equal(clampLensScale(0.2), 1);
    assert.equal(clampLensScale(5), 3);
    assert.equal(clampLensScale(NaN), 1);
    assert.equal(nextLensScale(1, -120), 1.15);
    assert.equal(nextLensScale(1.15, 120), 1);
    assert.deepEqual(lensGeometry({ scale: 1.5, x: 720, y: 450, width: 1440, height: 900 }), { scale: 1.5, originX: 50, originY: 50 });
    // Cursor-anchored multi-step zoom keeps the exact pixel under the cursor stationary across mouse moves
    const s1 = stepLensViewport({ scale: 1, tx: 0, ty: 0, nextScale: 1.5, x: 960, y: 300, width: 1440, height: 900 });
    assert.deepEqual(s1, { scale: 1.5, tx: -480, ty: -150 });
    // Move cursor to (300, 600): content point under cursor before step 2 is ((300 - (-480))/1.5, (600 - (-150))/1.5) = (520, 500)
    const s2 = stepLensViewport({ ...s1, nextScale: 2, x: 300, y: 600, width: 1440, height: 900 });
    assert.ok(Math.abs((300 - s2.tx) / s2.scale - 520) < 0.2, `cursor X stays pinned under mouse (${JSON.stringify(s2)})`);
    assert.ok(Math.abs((600 - s2.ty) / s2.scale - 500) < 0.2, `cursor Y stays pinned under mouse (${JSON.stringify(s2)})`);
    assert.deepEqual(stepLensViewport({ ...s2, nextScale: 1, x: 300, y: 600, width: 1440, height: 900 }), { scale: 1, tx: 0, ty: 0 });
  });
  test("Rust shell wires natural fast splash, background test mode, real fullscreen, YouTube full-height theater & lens zoom", () => {
    const lib = fs.readFileSync(path.join(ROOT, "src-tauri/src/lib.rs"), "utf8");
    const nb = fs.readFileSync(path.join(ROOT, "src-tauri/src/native_browser.rs"), "utf8");
    assert.match(lib, /MIN_SPLASH: Duration = Duration::ZERO/);
    assert.match(lib, /SPLASH_LINGER: Duration = Duration::ZERO/);
    assert.match(lib, /HMD_TEST_BACKGROUND/);
    assert.match(lib, /native_browser::notify_resized/);
    assert.match(nb, /set_page_fullscreen/);
    assert.match(nb, /hmd-theater-full/);
    assert.match(nb, /Emulation\.setPageScaleFactor/);
  });
});
