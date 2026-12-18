// v2.0.0 Phase 2 (Pass 2B): Browser Tab Groups — store invariants, persistence, collapse visibility, safe markup.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  TAB_GROUP_COLORS, createTabGroupStore, groupPillHtml, groupMenuHtml, normalizeColor, fromBrowserTabState,
} from "../web/browser_tab_groups.js";
import * as T from "../web/browser_tabs.js";
import { esc } from "../web/api.js";

const SRC = fs.readFileSync(path.join(import.meta.dirname, "..", "web", "browser_tab_groups.js"), "utf8");
const HEXES = new Set(TAB_GROUP_COLORS.map((c) => c.hex.toLowerCase()));
const memStorage = () => { const m = new Map(); return { m, getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)) }; };
const tabs = (...ids) => ids.map((id) => ({ id, url: "https://example.com/", title: id, private: false }));

describe("TAB_GROUP_COLORS", () => {
  test("8 frozen presets in order with hex", () => {
    assert.deepEqual(TAB_GROUP_COLORS.map((c) => c.id), ["gold", "blue", "purple", "teal", "green", "orange", "pink", "slate"]);
    assert.ok(Object.isFrozen(TAB_GROUP_COLORS));
    for (const c of TAB_GROUP_COLORS) { assert.ok(Object.isFrozen(c)); assert.match(c.hex, /^#[0-9a-f]{6}$/i); assert.ok(c.label); }
  });
});

describe("group CRUD", () => {
  test("create defaults, trims and caps name, validates color", () => {
    const s = createTabGroupStore();
    const a = s.createGroup();
    assert.equal(a.name, "Group"); assert.equal(a.color, "blue"); assert.equal(a.collapsed, false);
    assert.deepEqual(a.tabIds, []); assert.ok(Number.isFinite(a.createdAt)); assert.ok(a.id);
    const b = s.createGroup({ name: "   " + "x".repeat(60) + "  ", color: "nope", tabIds: ["t1", "t1", "t2"] });
    assert.equal(b.name.length, 40); assert.equal(b.color, "blue"); assert.deepEqual(b.tabIds, ["t1", "t2"]);
    assert.equal(s.createGroup({ name: "  ", color: "teal" }).name, "Group");
    assert.notEqual(a.id, b.id);
  });

  test("rename / recolor / toggleCollapsed", () => {
    const s = createTabGroupStore();
    const g = s.createGroup({ name: "Work", tabIds: ["a"] });
    assert.equal(s.renameGroup(g.id, "  Research  ").name, "Research");
    assert.equal(s.renameGroup(g.id, "   "), null);
    assert.equal(s.groupOfTab("a").name, "Research");
    assert.equal(s.renameGroup("missing", "X"), null);
    assert.equal(s.setGroupColor(g.id, "purple").color, "purple");
    assert.equal(s.setGroupColor(g.id, "red;background:url(x)"), null);
    assert.equal(s.groupOfTab("a").color, "purple");
    assert.equal(s.toggleCollapsed(g.id).collapsed, true);
    assert.equal(s.toggleCollapsed(g.id).collapsed, false);
    assert.equal(s.toggleCollapsed(g.id, true).collapsed, true);
    assert.equal(s.toggleCollapsed(g.id, true).collapsed, true);
    assert.equal(s.toggleCollapsed(g.id, false).collapsed, false);
  });

  test("deleteGroup ungroups tabs without losing them", () => {
    const s = createTabGroupStore();
    const g = s.createGroup({ tabIds: ["a", "b"] });
    assert.deepEqual(s.deleteGroup(g.id), ["a", "b"]);
    assert.equal(s.listGroups().length, 0);
    assert.equal(s.groupOfTab("a"), null);
    const v = s.visibleTabs(tabs("a", "b"));
    assert.deepEqual(v.visibleTabIds, ["a", "b"]);
    assert.equal(s.deleteGroup(g.id), null);
  });

  test("listGroups returns deep clones", () => {
    const s = createTabGroupStore();
    s.createGroup({ tabIds: ["a"] });
    const l = s.listGroups(); l[0].tabIds.push("evil"); l[0].name = "hacked";
    assert.deepEqual(s.listGroups()[0].tabIds, ["a"]);
    assert.equal(s.listGroups()[0].name, "Group");
  });
});

describe("single-group invariant", () => {
  test("addTab moves tab from A to B and auto-deletes emptied A", () => {
    const s = createTabGroupStore();
    const A = s.createGroup({ name: "A", tabIds: ["t1"] });
    const B = s.createGroup({ name: "B", tabIds: ["t2"] });
    s.addTab(B.id, "t1");
    s.addTab(B.id, "t1");
    assert.deepEqual(s.groupOfTab("t1").id, B.id);
    assert.deepEqual(s.listGroups().map((g) => g.id), [B.id]);
    assert.deepEqual(s.listGroups()[0].tabIds, ["t2", "t1"]);
    assert.equal(s.listGroups().some((g) => g.id === A.id), false);
  });

  test("addTab keeps non-empty source group", () => {
    const s = createTabGroupStore();
    const A = s.createGroup({ tabIds: ["t1", "t3"] });
    const B = s.createGroup();
    s.addTab(B.id, "t1");
    assert.deepEqual(s.listGroups().find((g) => g.id === A.id).tabIds, ["t3"]);
    assert.equal(s.addTab("missing", "t9"), null);
  });

  test("createGroup steals tabs from previous groups", () => {
    const s = createTabGroupStore();
    const A = s.createGroup({ tabIds: ["t1", "t2"] });
    const B = s.createGroup({ tabIds: ["t2"] });
    assert.deepEqual(s.listGroups().find((g) => g.id === A.id).tabIds, ["t1"]);
    assert.equal(s.groupOfTab("t2").id, B.id);
    const all = s.listGroups().flatMap((g) => g.tabIds);
    assert.equal(all.length, new Set(all).size);
  });

  test("removeTab ungroups and deletes the group once empty", () => {
    const s = createTabGroupStore();
    const g = s.createGroup({ tabIds: ["a", "b"] });
    assert.deepEqual(s.removeTab("a"), { removedFrom: g.id, deletedGroup: false });
    assert.deepEqual(s.removeTab("b"), { removedFrom: g.id, deletedGroup: true });
    assert.equal(s.listGroups().length, 0);
    assert.deepEqual(s.removeTab("zzz"), { removedFrom: null, deletedGroup: false });
  });
});

describe("pruneTabs", () => {
  test("drops closed tabs and empty groups", () => {
    const s = createTabGroupStore();
    const A = s.createGroup({ tabIds: ["a", "b"] });
    const B = s.createGroup({ tabIds: ["c"] });
    const deleted = s.pruneTabs(["a", "x"]);
    assert.deepEqual(deleted, [B.id]);
    assert.deepEqual(s.listGroups().map((g) => [g.id, g.tabIds]), [[A.id, ["a"]]]);
    s.pruneTabs([]);
    assert.equal(s.listGroups().length, 0);
  });
});

describe("visibleTabs", () => {
  test("collapsed group hides its tabs; activeTabId stays visible", () => {
    const s = createTabGroupStore();
    const g = s.createGroup({ name: "G", tabIds: ["b", "c"] });
    const order = tabs("a", "b", "c", "d");
    let v = s.visibleTabs(order);
    assert.deepEqual(v.visibleTabIds, ["a", "b", "c", "d"]); assert.equal(v.hiddenCount, 0);
    s.toggleCollapsed(g.id, true);
    v = s.visibleTabs(order);
    assert.deepEqual(v.visibleTabIds, ["a", "d"]); assert.equal(v.hiddenCount, 2);
    assert.equal(v.groups.length, 1); assert.equal(v.groups[0].count, 2); assert.equal(v.groups[0].collapsed, true);
    v = s.visibleTabs(order, { activeTabId: "c" });
    assert.deepEqual(v.visibleTabIds, ["a", "c", "d"]); assert.equal(v.hiddenCount, 1);
  });

  test("group tabIds follow strip order and ignore tabs not present", () => {
    const s = createTabGroupStore();
    s.createGroup({ tabIds: ["c", "a", "gone"] });
    const v = s.visibleTabs(tabs("a", "b", "c"));
    assert.deepEqual(v.groups[0].tabIds, ["a", "c"]); assert.equal(v.groups[0].count, 2);
    assert.deepEqual(s.visibleTabs(null), { groups: [], visibleTabIds: [], hiddenCount: 0 });
  });
});

describe("persistence", () => {
  test("serialize/load round-trip + storage autoload", () => {
    const storage = memStorage();
    const s = createTabGroupStore({ storage });
    const g = s.createGroup({ name: "Docs", color: "teal", tabIds: ["a", "b"] });
    s.toggleCollapsed(g.id, true);
    assert.ok(storage.m.has("hmd_browser_tab_groups"));
    const s2 = createTabGroupStore({ storage });
    assert.deepEqual(s2.listGroups(), s.listGroups());
    const s3 = createTabGroupStore(); s3.load(s.serialize());
    assert.deepEqual(s3.listGroups(), s.listGroups());
    const custom = memStorage(); createTabGroupStore({ storage: custom, key: "k2" }).createGroup();
    assert.ok(custom.m.has("k2"));
  });

  test("corrupt data is ignored", () => {
    const s = createTabGroupStore();
    for (const bad of ["{not json", "null", "42", '"str"', '{"groups":"x"}', "[1,null,\"x\"]", undefined]) {
      assert.deepEqual(s.load(bad), []);
    }
    const storage = memStorage(); storage.setItem("hmd_browser_tab_groups", "<<<garbage");
    assert.deepEqual(createTabGroupStore({ storage }).listGroups(), []);
    const throwing = { getItem() { throw new Error("denied"); }, setItem() { throw new Error("quota"); } };
    const t = createTabGroupStore({ storage: throwing });
    assert.equal(t.createGroup({ tabIds: ["a"] }).tabIds[0], "a");
  });

  test("dedups tabIds across groups, strips hostile colors, cleans names", () => {
    const s = createTabGroupStore();
    const out = s.load(JSON.stringify({ groups: [
      { id: "g1", name: "One", color: "green", collapsed: true, tabIds: ["a", "b", "a"], createdAt: 5 },
      { id: "g2", name: "  ", color: "red;background:url(x)", collapsed: "yes", tabIds: ["b", "c", { x: 1 }] },
      { id: "g1", name: "x".repeat(99), color: "gold", tabIds: [] },
    ] }));
    assert.equal(out.length, 3);
    assert.deepEqual(out[0], { id: "g1", name: "One", color: "green", collapsed: true, tabIds: ["a", "b"], createdAt: 5 });
    assert.deepEqual(out[1].tabIds, ["c"]);
    assert.equal(out[1].color, "blue"); assert.equal(out[1].name, "Group"); assert.equal(out[1].collapsed, false);
    assert.notEqual(out[2].id, "g1"); assert.equal(out[2].name.length, 40);
    assert.equal(normalizeColor("red;background:url(x)"), "blue");
    assert.ok(!s.serialize().includes("url("));
  });
});

describe("markup", () => {
  const HOSTILE = "<script>x</script>";
  const hostileGroup = { id: 'g"><img src=x onerror=alert(1)>', name: HOSTILE, color: "red;background:url(x)", collapsed: true, tabIds: ["a", "b"] };
  const hexesIn = (html) => [...html.matchAll(/#[0-9a-f]{3,8}\b/gi)].map((m) => m[0].toLowerCase());

  test("groupPillHtml escapes, has no inline handlers, uses preset hex only", () => {
    for (const fn of [undefined, esc]) {
      const html = groupPillHtml(hostileGroup, fn ? { esc: fn } : {});
      assert.ok(!html.includes("<script>")); assert.ok(html.includes("&lt;script&gt;x&lt;/script&gt;"));
      assert.ok(!/<img/i.test(html));
      assert.ok(!/url\(/.test(html));
      assert.match(html, /data-btg-id="/);
      assert.match(html, /class="btg-count">2</);
      for (const h of hexesIn(html)) assert.ok(HEXES.has(h), h);
      assert.ok(html.includes("#4c8dff"));
    }
    const open = groupPillHtml({ id: "g", name: "Open", color: "pink", collapsed: false, tabIds: ["a"] }, { count: 7 });
    assert.ok(!open.includes("btg-count")); assert.ok(open.includes("#e85aad"));
    assert.match(groupPillHtml({ ...hostileGroup, color: "gold" }, { count: 9 }), /btg-count">9</);
    assert.equal(groupPillHtml(null), "");
  });

  test("groupMenuHtml escapes, 8 swatches, ungroup, no inline handlers", () => {
    const html = groupMenuHtml(hostileGroup, { esc });
    assert.ok(!html.includes("<script>")); assert.ok(html.includes("&lt;script&gt;"));
    assert.ok(!/<img/i.test(html)); assert.ok(!/url\(/.test(html));
    assert.equal([...html.matchAll(/data-btg-color="([a-z]+)"/g)].length, 8);
    assert.deepEqual([...html.matchAll(/data-btg-color="([a-z]+)"/g)].map((m) => m[1]), TAB_GROUP_COLORS.map((c) => c.id));
    assert.match(html, /data-btg-rename/); assert.match(html, /data-btg-ungroup/); assert.match(html, /maxlength="40"/);
    assert.match(html, /data-btg-color="blue" aria-label="Blue" aria-pressed="true"/);
    for (const h of hexesIn(html)) assert.ok(HEXES.has(h), h);
    assert.equal(groupMenuHtml(null), "");
  });

  test("no inline handler attributes in rendered tags", () => {
    const all = groupPillHtml(hostileGroup) + groupMenuHtml(hostileGroup);
    // Strip quoted attribute values (escaped user text lives there harmlessly), then look for real handler attributes.
    for (const tag of all.match(/<[^>]+>/g)) assert.ok(!/\son[a-z]+\s*=/i.test(tag.replace(/"[^"]*"/g, '""')), tag);
    assert.equal((all.match(/<button\b/g) || []).length, 1 + 8 + 1);
  });
});

describe("fromBrowserTabState (single source of truth adapter)", () => {
  test("reads the exact live browser_tabs.js groups, strip order, live palette hex", () => {
    let s = T.createTabsState();
    s = T.addTab(s, { url: "https://a.example/" }); s = T.addTab(s, { url: "https://b.example/" });
    const [t1, t2, t3] = s.tabs.map((t) => t.id);
    s = T.createGroup(s, [t3, t1], { title: "  Research  ", color: "cyan" });
    s = T.createGroup(s, [t2], { color: "#ff6600" });
    const out = fromBrowserTabState(s, { hexOf: T.groupColorHex });
    assert.deepEqual(out.map((g) => g.id), s.groups.map((g) => g.id), "same ids, same order, no copy store");
    assert.equal(out[0].name, "Research"); assert.equal(out[0].color, "cyan"); assert.equal(out[0].hex, T.GROUP_HEX.cyan);
    assert.deepEqual(out[0].tabIds, s.tabs.filter((t) => t.groupId === out[0].id).map((t) => t.id)); assert.equal(out[0].count, 2);
    assert.equal(out[1].name, "Group"); assert.equal(out[1].hex, "#ff6600");
    assert.match(groupPillHtml(out[1]), /--btg-color:#ff6600/);
    const collapsed = fromBrowserTabState(T.updateGroup(s, out[0].id, { collapsed: true }), { hexOf: T.groupColorHex });
    assert.equal(collapsed[0].collapsed, true);
    assert.match(groupPillHtml(collapsed[0]), /btg-count">2</);
  });

  test("hostile / empty input never reaches CSS and never throws", () => {
    for (const bad of [null, undefined, 5, "x", {}, { groups: "x" }]) assert.deepEqual(fromBrowserTabState(bad), []);
    const st = { tabs: [{ id: "a", groupId: "g1" }, { id: "b", groupId: "g2" }], groups: [
      { id: "g1", title: "<script>", color: "red;background:url(x)" },
      { id: "g2", title: "Two", color: "pink" },
      { id: "g3", title: "Empty", color: "blue" },
      null,
    ] };
    const out = fromBrowserTabState(st, { hexOf: () => "url(evil)" });
    assert.deepEqual(out.map((g) => g.id), ["g1", "g2"], "empty groups skipped");
    assert.equal(out[0].hex, "#4c8dff", "invalid hex falls back to the preset default");
    assert.equal(out[1].hex, "#e85aad");
    const html = out.map((g) => groupPillHtml(g)).join("");
    assert.ok(!/url\(/.test(html)); assert.ok(!html.includes("<script>"));
    assert.equal(fromBrowserTabState(st, { hexOf: () => { throw new Error("x"); } })[0].hex, "#4c8dff");
  });
});

describe("source guards", () => {
  test("no deps, no inline handlers, no banned CSS, no private paths", () => {
    assert.ok(!/^\s*import\s/m.test(SRC), "vanilla, zero imports");
    assert.ok(!/\bon(click|error|load|mouse\w*)\s*=/i.test(SRC));
    assert.ok(!/backdrop-filter|will-change|overflow-x\s*:\s*(auto|scroll)/i.test(SRC));
    assert.ok(!/[A-Za-z]:\\|\/Users\/|\/home\/|AppData/i.test(SRC));
    assert.ok(!/innerHTML\s*=/.test(SRC));
  });
});
