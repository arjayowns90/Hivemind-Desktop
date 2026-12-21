// v1.3.0 Wave 6: Unified 50/50 Dockable Browser Bar, ••• Overflow Menu, Independent Top Bar & Browser Bar Auto-Hide,
// and Google Default Homepage — pure unit tests + real headless Chrome E2E (mocked desktop shell).
// 100% headless / window-free / offline: never launches live GUI desktop windows or touches real user data folders.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  BROWSER_BAR_LAYOUT_KEY, BAR_EDGES, BAR_LIMITS, DEFAULT_BAR_LAYOUT,
  normalizeBarLayout, readBarLayout, writeBarLayout, edgeAssignments, activeEdges,
  clampSplitPct, midSplitDragAction, resizeEdgeResult, barEdgeForPoint, dropZoneRect, barDropTarget,
  chevronSvg, pushEdgeDock, removeEdgeDock, popEdgeDock, syncEdgeDock,
} from "../web/browser_bar_layout.js";
import { dockAt, openAt } from "../web/flex_tree.js";
import * as contextMenuMod from "../web/context_menu.js";
import {
  TOPBAR_AUTOHIDE_KEY, readTopBarAutoHide, writeTopBarAutoHide,
  edgeRevealPlan, BROWSER_EDGE_HOLD_MS,
} from "../web/auto_hide.js";
import { isMemoryKey } from "../web/ui_memory.js";
import { topBarMenu } from "../web/menu_items.js";
import { DEFAULT_HOMEPAGE as ADDR_HOME } from "../web/address_bar.js";
import { DEFAULT_HOMEPAGE as STORE_HOME, DEFAULT_BROWSER_SETTINGS, createBrowserStore } from "../server/browser_store.mjs";
import { DEFAULT_HOMEPAGE as TABS_HOME } from "../web/browser_tabs.js";
import { DEFAULT_HOMEPAGE as DATA_HOME } from "../web/browser_data.js";
import { DEFAULT_HOMEPAGE as PANEL_HOME } from "../web/browser_panel.js";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8").replace(/\r\n/g, "\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BROWSER = findBrowser();

class MemStorage {
  constructor() { this.m = new Map(); }
  getItem(k) { return this.m.has(k) ? this.m.get(k) : null; }
  setItem(k, v) { this.m.set(k, String(v)); }
  removeItem(k) { this.m.delete(k); }
}

// ====================================================================================== 1. Pure Unit Tests
describe("Wave 6 unit: dockable browser bar model, top-bar auto-hide, Google homepage & invariants", () => {
  test("browser_bar_layout defaults, normalization, split clamping, resize collapse floor & storage round-trip", () => {
    assert.equal(BROWSER_BAR_LAYOUT_KEY, "hmd_browser_bar_layout_v1");
    assert.equal(isMemoryKey(BROWSER_BAR_LAYOUT_KEY), true, "mirrored by Full State Memory");
    assert.equal(TOPBAR_AUTOHIDE_KEY, "hmd_autohide_topbar");
    assert.equal(isMemoryKey(TOPBAR_AUTOHIDE_KEY), true, "mirrored by Full State Memory");

    const def = normalizeBarLayout(null);
    assert.deepEqual(def, {
      tabsEdge: "top", addrEdge: "top", stacked: false, stackOrder: "tabs-first", splitPct: 50,
      tabsDockedShut: false, addrDockedShut: false,
      topH: 36, bottomH: 36, leftW: 220, rightW: 220,
      collapsed: { top: false, bottom: false, left: false, right: false },
      autoHide: false,
    });
    // Classic 2-row stacked mode persists on top/bottom and clears automatically on left/right or split edges
    const stk = normalizeBarLayout({ tabsEdge: "top", addrEdge: "top", stacked: true, stackOrder: "tabs-first" });
    assert.equal(stk.stacked, true);
    assert.equal(stk.stackOrder, "tabs-first");
    assert.equal(normalizeBarLayout({ tabsEdge: "left", addrEdge: "left", stacked: true }).stacked, false);
    assert.equal(normalizeBarLayout({ tabsEdge: "top", addrEdge: "bottom", stacked: true }).stacked, false);
    const rBox = { left: 0, top: 0, right: 1000, bottom: 800, width: 1000, height: 800 };
    const dropBelow = barDropTarget(500, 62, rBox, { kind: "addr", otherEdge: "top", stacked: false });
    assert.equal(dropBelow.edge, "top"); assert.equal(dropBelow.stacked, true); assert.equal(dropBelow.stackOrder, "tabs-first");
    const dropUnstack = barDropTarget(500, 36, rBox, { kind: "addr", otherEdge: "top", stacked: true });
    assert.equal(dropUnstack.edge, "top"); assert.equal(dropUnstack.stacked, false);
    const dropLeft = barDropTarget(18, 400, rBox, { kind: "tabs", otherEdge: "top", stacked: false });
    assert.equal(dropLeft.edge, "left"); assert.equal(dropLeft.stacked, false);
    // v2.3 MNU-07: menus never dodge the live Browser any more (they open at the cursor and mirror over the page), so the
    // old flip-away helper is gone for good.
    assert.equal(contextMenuMod.clampAvoidRect, undefined, "dead clampAvoidRect removed from web/context_menu.js");
    assert.equal(typeof contextMenuMod.clampToViewport, "function", "plain viewport clamping stays");
    assert.deepEqual(edgeAssignments(def), { top: ["tabs", "addr"], bottom: [], left: [], right: [] });
    assert.deepEqual(activeEdges(def), ["top"]);
    // Guard: never allows both halves shut simultaneously on a shared edge
    const bothShut = normalizeBarLayout({ tabsEdge: "top", addrEdge: "top", tabsDockedShut: true, addrDockedShut: true });
    assert.equal(bothShut.tabsDockedShut, true);
    assert.equal(bothShut.addrDockedShut, false);

    const split = normalizeBarLayout({ tabsEdge: "left", addrEdge: "right", splitPct: 99, topH: 10, leftW: 999, autoHide: true });
    assert.equal(split.tabsEdge, "left");
    assert.equal(split.addrEdge, "right");
    assert.equal(split.splitPct, BAR_LIMITS.splitMax);
    assert.equal(split.topH, BAR_LIMITS.hMin);
    assert.equal(split.leftW, BAR_LIMITS.wMax);
    assert.equal(split.autoHide, true);
    assert.deepEqual(edgeAssignments(split), { top: [], bottom: [], left: ["tabs"], right: ["addr"] });
    assert.deepEqual(activeEdges(split), ["left", "right"]);

    assert.equal(clampSplitPct(5), 10);
    assert.equal(clampSplitPct(95), 90);
    assert.equal(clampSplitPct(62.34), 62.3);

    // Middle divider drag: resizes smoothly 10..90%, pushing to either edge docks that half SHUT leaving a sleek arrow tab
    assert.deepEqual(midSplitDragAction(40, 1200, "top"), { mode: "shut", strip: "tabs", side: "left", visualPct: 4 });
    assert.deepEqual(midSplitDragAction(1160, 1200, "top"), { mode: "shut", strip: "addr", side: "right", visualPct: 96 });
    assert.deepEqual(midSplitDragAction(360, 1200, "top"), { mode: "resize", pct: 30, visualPct: 30 });
    assert.deepEqual(midSplitDragAction(20, 800, "left"), { mode: "shut", strip: "tabs", side: "top", visualPct: 4 });
    assert.deepEqual(midSplitDragAction(780, 800, "left"), { mode: "shut", strip: "addr", side: "bottom", visualPct: 96 });

    // Horizontal top/bottom bar stays fixed at 36px (never stretches taller), collapsing past floor; vertical left/right still resizes width
    assert.deepEqual(resizeEdgeResult("top", 14), { sizePx: 36, collapsed: true });
    assert.deepEqual(resizeEdgeResult("top", 48), { sizePx: 36, collapsed: false });
    assert.deepEqual(resizeEdgeResult("top", 90), { sizePx: 36, collapsed: false });
    assert.deepEqual(resizeEdgeResult("left", 70), { sizePx: 150, collapsed: true });
    assert.deepEqual(resizeEdgeResult("right", 280), { sizePx: 280, collapsed: false });

    const st = new MemStorage();
    writeBarLayout({ tabsEdge: "left", addrEdge: "top", splitPct: 37, leftW: 260, autoHide: true }, st);
    const back = readBarLayout(st);
    assert.equal(back.tabsEdge, "left");
    assert.equal(back.addrEdge, "top");
    assert.equal(back.splitPct, 37);
    assert.equal(back.leftW, 260);
    assert.equal(back.autoHide, true);

    // Military-chevron SVG stripes (1..4) & strict LIFO stack helpers
    for (const side of BAR_EDGES) {
      for (const n of [1, 2, 3, 4]) {
        const svg = chevronSvg(n, side);
        const stripes = (svg.match(/<polyline\b/g) || []).length;
        assert.equal(stripes, n, `${side} chevronSvg(${n}) draws ${n} military stripes`);
      }
    }
    let stack = [];
    stack = pushEdgeDock(stack, "bar");
    stack = pushEdgeDock(stack, "page");
    assert.deepEqual(stack, ["bar", "page"]);
    let pop1 = popEdgeDock(stack);
    assert.equal(pop1.item, "page", "LIFO: last docked (page) pops first");
    let pop2 = popEdgeDock(pop1.stack);
    assert.equal(pop2.item, "bar", "LIFO: first docked (bar) pops second");
    assert.deepEqual(removeEdgeDock(["bar", "page"], "bar"), ["page"]);
    assert.deepEqual(syncEdgeDock(["page", "bar"], ["bar", "page"]), ["page", "bar"]);

    // flex_tree LIFO dockedAt stamps: last-docked node carries higher dockedAt
    const tree0 = {
      type: "row",
      sizes: [20, 20, 60],
      children: [
        { type: "tabs", panels: ["threads"], active: "threads" },
        { type: "tabs", panels: ["bees"], active: "bees" },
        { type: "tabs", panels: ["chat"], active: "chat" },
      ],
    };
    const tree1 = dockAt(tree0, [0]);
    const tree2 = dockAt(tree1, [1]);
    assert.ok(tree2.children[1].dockedAt > tree2.children[0].dockedAt, "second docked pane has strictly greater LIFO dockedAt stamp");
    const tree3 = openAt(tree2, [1]);
    assert.equal(tree3.children[1].dockedAt, undefined, "reopening clears dockedAt");
  });

  test("barEdgeForPoint & dropZoneRect resolve all 4 edges cleanly", () => {
    const rect = { left: 100, top: 50, right: 1100, bottom: 850, width: 1000, height: 800 };
    assert.equal(barEdgeForPoint(600, 70, rect), "top");
    assert.equal(barEdgeForPoint(600, 830, rect), "bottom");
    assert.equal(barEdgeForPoint(120, 450, rect), "left");
    assert.equal(barEdgeForPoint(1080, 450, rect), "right");
    for (const edge of BAR_EDGES) {
      const z = dropZoneRect(edge, rect, 1);
      assert.ok(z.width > 0 && z.height > 0, edge);
    }
  });

  test("top-bar auto-hide storage, trigger rules & topBarMenu wiring", () => {
    const st = new MemStorage();
    assert.equal(readTopBarAutoHide(st), false);
    writeTopBarAutoHide(true, st);
    assert.equal(readTopBarAutoHide(st), true);
    writeTopBarAutoHide(false, st);
    assert.equal(readTopBarAutoHide(st), false);

    assert.deepEqual(edgeRevealPlan({ onStrip: true, browserActive: false }), { reveal: true, holdMs: 0 });
    assert.deepEqual(edgeRevealPlan({ onStrip: true, browserActive: true }), { reveal: true, holdMs: BROWSER_EDGE_HOLD_MS });

    let toggled = 0;
    const items = topBarMenu({ isLocked: () => false, topBarAutoHideState: () => true, toggleTopBarAutoHide: () => { toggled++; } });
    const ah = items.find((i) => i.label === "Auto-hide Top Bar");
    assert.ok(ah, "Auto-hide Top Bar item present");
    assert.equal(ah.checked, true);
    ah.action();
    assert.equal(toggled, 1);
  });

  test("default homepage & newTabUrl are https://www.google.com everywhere, and custom homepage is preserved", () => {
    for (const h of [ADDR_HOME, STORE_HOME, TABS_HOME, DATA_HOME, PANEL_HOME]) {
      assert.equal(h, "https://www.google.com");
    }
    assert.equal(DEFAULT_BROWSER_SETTINGS.homepage, "https://www.google.com");
    assert.equal(DEFAULT_BROWSER_SETTINGS.newTabUrl, "https://www.google.com");

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-w6-home-"));
    try {
      const store = createBrowserStore({ dataDir: dir });
      assert.equal(store.getSettings().settings.homepage, "https://www.google.com");
      assert.equal(store.getSettings().settings.newTabUrl, "https://www.google.com");
      store.updateSettings({ settings: { homepage: "https://docs.example/start", newTabUrl: "https://news.example/" } });
      const reopened = createBrowserStore({ dataDir: dir });
      assert.equal(reopened.getSettings().settings.homepage, "https://docs.example/start");
      assert.equal(reopened.getSettings().settings.newTabUrl, "https://news.example/");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // v1.3.17: the turnScrubber-only safe zone was folded into the generic strip-only reveal rule; see
  // tests/v1312_edge_strip_reveal.test.mjs (scrubber, Sketchpad colour, game controls all covered by one rule).

  test("invariants: zero overflow-x: auto|scroll in styles.css and zero inline onclick/onerror HTML attributes", () => {
    const css = read("web", "styles.css");
    assert.ok(!/overflow-x:\s*(auto|scroll)/.test(css), "no horizontal scrollbars in styles.css");
    for (const rel of [["web", "browser_panel.js"], ["web", "browser_bar_layout.js"], ["web", "browser_data.js"], ["web", "auto_hide.js"], ["web", "index.html"]]) {
      const src = read(...rel);
      assert.ok(!/<[^>]*\bon(?:click|error)\s*=/i.test(src), `no inline HTML handlers in ${rel.join("/")}`);
    }
  });
});

// ====================================================================================== 2. Headless Chrome E2E
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const SHELL_JS = `(() => {
  const n = window.__native = { calls: [], pages: {}, active: null, wanted: false, bounds: null, get onScreen() { return this.wanted && this.active in this.pages ? this.active : null; } };
  // every transformCallback gets its own id and plugin:event|listen keeps an ARRAY of handlers per event, like Tauri:
  // the v1.3.19 drag-drop listeners register after the browser's and must not replace it
  const cbs = new Map(); const listeners = {}; let nextCb = 1;
  window.__listeners = listeners;
  window.__fire = (payload) => { for (const id of listeners["browser-native-event"] || []) cbs.get(id)?.({ event: "browser-native-event", payload }); return true; };
  window.__TAURI_INTERNALS__ = { transformCallback: (f) => { const id = nextCb++; cbs.set(id, f); return id; }, invoke: async (c, a = {}) => {
    if (c === "plugin:event|listen") { (listeners[a.event] ||= []).push(a.handler); return a.handler; }
    if (!c.startsWith("browser_native_")) return c === "win_get_start_with_windows" ? false : null;
    const k = c.slice(15); n.calls.push([k, a]);
    if (k === "open") { n.pages[a.tabId] = { url: a.url, private: Boolean(a.private) }; n.active = a.tabId; n.wanted = a.visible !== false; n.bounds = { x: a.x, y: a.y, width: a.width, height: a.height }; return null; }
    if (k === "bounds") { n.bounds = { x: a.x, y: a.y, width: a.width, height: a.height }; return null; }
    if (k === "switch") { n.active = a.tabId; const has = a.tabId in n.pages; if (!has) n.wanted = false; return has; }
    if (k === "close_tab") { delete n.pages[a.tabId]; if (n.active === a.tabId) { n.active = null; n.wanted = false; } return null; }
    if (k === "close") { n.pages = {}; n.active = null; n.wanted = false; return null; }
    if (k === "visible") { n.wanted = a.visible; return null; }
    if (k === "configure" || k === "clear_data" || k === "download_action") return true;
    if (k === "view_source") return "<!doctype html><html><body>Wave 6 Source</body></html>";
    if (k === "save_page") return "From: <Saved>\\r\\nContent-Type: text/html\\r\\n\\r\\n<h1>Saved</h1>";
    if (k === "nav" && a.action === "focus_host") return null;
    if (!(n.active in n.pages)) throw "no page is open";
    if (k === "nav" && a.action === "go") n.pages[a.tabId ?? n.active].url = a.url;
    return k === "capture" ? ${JSON.stringify(PNG)} : null;
  } };
})()`;

describe("Wave 6 real headless Chrome: Unified 50/50 Bar, ••• Menu, 4-Edge Docking & Independent Auto-Hide", { skip: BROWSER ? false : "no Chrome / Edge on this machine" }, () => {
  let demo; let page;
  const ev = (e) => page.evaluate(e);
  const ready = async () => { await sleep(350); await page.waitFor("document.readyState === 'complete' && !!window.__hmd && document.querySelectorAll('#dock .dock-pane').length > 0"); await sleep(400); };
  const click = (sel) => ev(`document.querySelector(${JSON.stringify(sel)}).click(); true`);
  const rect = (sel) => ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; const r = e.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height }; })()`);
  const onScreen = (id, why = "") => page.waitFor(`window.__native.onScreen === ${JSON.stringify(id)}`, 4000).catch(async () => assert.fail(`${why}: ${await ev("JSON.stringify([window.__native.onScreen, window.__hmd.browserPanel.nativeState])")} instead of ${id}`));

  before(async () => {
    demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app"] }, serverOptions: { requireAuth: true } });
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1440, height: 900 });
    await page.S("Page.addScriptToEvaluateOnNewDocument", { source: SHELL_JS });
    await ev("location.reload(); true");
    await ready();
    await click('.tab[data-tab="browser"]');
    await sleep(300);
  });
  after(async () => { await page?.close(); await demo?.close(); await rmDirRetry(demo?.dataDir); });

  test("1. Default single-row 50/50 Browser bar with ONLY always-shown buttons & Google homepage", async () => {
    const tr = await rect(".br-tabs");
    const br = await rect(".br-bar");
    const ms = await rect(".br-mid-split");
    const es = await rect('[data-br-edge-split="top"]');
    assert.ok(tr && br && ms && es, "all bar elements rendered");
    // Same single horizontal row (~36px tall), Tabs left 50%, Address right 50%
    assert.ok(Math.abs(tr.t - br.t) <= 1, `single row top: ${tr.t} vs ${br.t}`);
    assert.ok(tr.h >= 32 && tr.h <= 42, `compact row height ${tr.h}`);
    assert.ok(tr.r <= br.l + 4, `Tabs left (${tr.r}) of Address (${br.l})`);
    assert.ok(Math.abs(tr.w - br.w) <= 14, `~50/50 split (${tr.w} vs ${br.w})`);

    // Always-shown buttons ONLY (NO Go, NO inline star, NO overflow clutter)
    const barBtns = await ev(`[...document.querySelectorAll(".br-bar [data-br]")].map((b) => b.dataset.br)`);
    // v1.3.16: + the saved-login key (hidden until a vault entry matches the page) and the Google profile badge
    assert.deepEqual(barBtns, ["back", "forward", "reload", "zoom-out", "zoom-reset", "zoom-in", "annotate", "vault-fill", "profile", "more", "stop"]);
    assert.equal(await ev(`document.querySelector(".br-bar [data-br='vault-fill']").hidden`), true, "no saved login -> key hidden");
    assert.equal(await ev(`!!document.querySelector(".br-bar [data-br='go']")`), false, "Go button hidden");
    assert.equal(await ev(`!!document.querySelector(".br-bar .br-star")`), false, "inline star moved to •••");

    // Default homepage pre-filled = Google
    assert.equal(await ev(`document.querySelector(".br-url").value`), "https://www.google.com");

    // Drag middle divider to ~30% and verify persistence
    await page.hoverAt(ms.l + ms.w / 2, ms.t + ms.h / 2);
    await page.mouse("mousePressed", ms.l + ms.w / 2, ms.t + ms.h / 2);
    const targetX = tr.l + (br.r - tr.l) * 0.3;
    await page.mouse("mouseMoved", targetX, ms.t + ms.h / 2);
    await page.mouse("mouseReleased", targetX, ms.t + ms.h / 2, { buttons: 0 });
    await sleep(120);
    const pctAfter = await ev(`window.__hmd.browserPanel.barLayout.splitPct`);
    assert.ok(pctAfter >= 22 && pctAfter <= 38, `split moved to ~30%: ${pctAfter}`);
    assert.equal(await ev(`JSON.parse(localStorage.getItem("${BROWSER_BAR_LAYOUT_KEY}")).splitPct`), pctAfter);

    // Double-click middle divider docks the outer half (Tabs) shut into its sleek chevron tab; clicking the chevron brings it right back!
    await ev(`document.querySelector(".br-mid-split").dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); true`);
    await sleep(80);
    assert.equal(await ev(`window.__hmd.browserPanel.barLayout.tabsDockedShut`), true, "double-clicking middle divider docks Tabs shut");
    await click('.br-shut-tab[data-br-unshut="tabs"]');
    await sleep(80);
    assert.equal(await ev(`window.__hmd.browserPanel.barLayout.tabsDockedShut`), false, "clicking chevron tab restores Tabs");
    await ev(`window.__hmd.browserPanel.resetBarLayout(); true`);
    await sleep(80);

    // Drag edge-to-stage border splitter taller (56px) and then past floor to collapse & expand
    await page.hoverAt(es.l + es.w / 2, es.t + es.h / 2);
    await page.mouse("mousePressed", es.l + es.w / 2, es.t + es.h / 2);
    await page.mouse("mouseMoved", es.l + es.w / 2, es.t + 22);
    await page.mouse("mouseReleased", es.l + es.w / 2, es.t + 22, { buttons: 0 });
    await sleep(120);
    assert.equal(await ev(`window.__hmd.browserPanel.barLayout.topH`), 36, "horizontal bar height stays fixed at 36px (never stretches taller)");

    const es2 = await rect('[data-br-edge-split="top"]');
    await page.mouse("mousePressed", es2.l + es2.w / 2, es2.t + es2.h / 2);
    await page.mouse("mouseMoved", es2.l + es2.w / 2, tr.t + 6);
    await page.mouse("mouseReleased", es2.l + es2.w / 2, tr.t + 6, { buttons: 0 });
    await sleep(120);
    assert.equal(await ev(`window.__hmd.browserPanel.barLayout.collapsed.top`), true, "drag past minimum collapses edge");
    assert.equal(await ev(`document.querySelector('[data-br-expand="top"]').hidden`), false, "sleek arrow expand tab visible");
    const expTop = await rect('[data-br-expand="top"]');
    assert.ok(expTop && expTop.w >= 48 && expTop.w <= 64 && expTop.h >= 10 && expTop.h <= 18, `slimline expand chevron pill (${JSON.stringify(expTop)})`);
    assert.equal(await ev(`document.querySelectorAll('[data-br-expand="top"] polyline').length`), 1, "1 chevron stripe when 1 bar docked");
    await click('[data-br-expand="top"]');
    await sleep(100);
    assert.equal(await ev(`window.__hmd.browserPanel.barLayout.collapsed.top`), false, "clicking expand restores bar");
    await ev(`window.__hmd.browserPanel.resetBarLayout(); true`);
    await page.hoverAt(5, 5);
    await sleep(80);
  });

  test("2. ••• Overflow Menu contains all secondary tools, download dot badge, and hides WebView2 via airspace", async () => {
    await ev(`window.__hmd.browserPanel.open("https://docs.example/home").then(() => true)`);
    await onScreen("t1");

    // Simulate active download -> subtle dot appears on •••
    await ev(`__fire({ kind: "download", tabId: "t1", id: "dl-w6", name: "pack.zip", state: "started", receivedBytes: 100, totalBytes: 1000 }); true`);
    await sleep(80);
    assert.equal(await ev(`document.querySelector(".br-more-dot").hidden`), false, "active download badge dot shown on •••");

    // Open ••• menu -> hides native page via airspace
    await click('[data-br="more"]');
    await page.waitFor(`!document.querySelector(".br-more-pop").hidden`);
    await onScreen(null, "••• menu hides native page");

    const items = await ev(`[...document.querySelectorAll(".br-more-pop [data-br]")].map((b) => b.dataset.br)`);
    for (const k of ["capture", "bookmark", "toggle-bbar", "home", "history", "downloads", "find", "private", "pip", "devtools", "print", "save-page", "view-source", "external", "reset-bar", "toggle-bar-autohide", "toggle-top-autohide", "settings"]) {
      assert.ok(items.includes(k), `••• menu includes ${k}`);
    }
    assert.ok(await ev(`document.querySelector(".br-more-pop").textContent.includes("↓ 1")`), "downloads count shown inside •••");

    // Complete download -> dot clears
    await ev(`__fire({ kind: "download", tabId: "t1", id: "dl-w6", name: "pack.zip", state: "done", receivedBytes: 1000, totalBytes: 1000 }); true`);
    await sleep(80);
    assert.equal(await ev(`document.querySelector(".br-more-dot").hidden`), true, "badge clears when download finishes");

    // Clicking Home inside ••• navigates to Google default homepage
    await click('.br-more-pop [data-br="home"]');
    await page.waitFor(`window.__native.pages.t1.url === "https://www.google.com"`);
    await onScreen("t1", "WebView2 returns after ••• closes");

    // Clicking + opens new tab at Google default homepage
    await click('[data-brt="new"]');
    await onScreen("t2");
    assert.equal(await ev(`window.__native.pages.t2.url`), "https://www.google.com");
    await click('[data-br-tab="t1"]');
    await onScreen("t1");

    // Dragging the middle divider keeps the live WebView2 page visible (never blanks out!)
    // Pushing all the way Left docks Tabs SHUT leaving a sleek left arrow tab; clicking it brings Tabs right back!
    const tr2 = await rect(".br-tabs");
    const br2 = await rect(".br-bar");
    const ms2 = await rect(".br-mid-split");
    await page.mouse("mousePressed", ms2.l + ms2.w / 2, ms2.t + ms2.h / 2);
    await page.mouse("mouseMoved", tr2.l + (br2.r - tr2.l) * 0.35, ms2.t + ms2.h / 2);
    await sleep(120);
    assert.equal(await ev(`window.__native.onScreen`), "t1", "live WebView2 page stays visible while dragging middle divider");
    await page.mouse("mouseMoved", tr2.l + 12, ms2.t + ms2.h / 2);
    await sleep(80);
    assert.equal(await ev(`document.querySelector(".br-shell").dataset.dockSnapEdge`), "left", "left snap highlight active");
    assert.equal(await ev(`window.__native.onScreen`), "t1", "live page STILL visible at edge snap cue");
    await page.mouse("mouseReleased", tr2.l + 12, ms2.t + ms2.h / 2, { buttons: 0 });
    await sleep(140);
    assert.equal(await ev(`window.__hmd.browserPanel.barLayout.tabsEdge`), "top", "Tabs stays on Top (does NOT jump to side rail)");
    assert.equal(await ev(`window.__hmd.browserPanel.barLayout.tabsDockedShut`), true, "pushing all the way Left docks Tabs SHUT");
    assert.equal(await ev(`document.querySelector(".br-tabs").hidden`), true, "Tabs strip collapsed shut");
    const leftShut = await rect('.br-shut-tab[data-br-unshut="tabs"]');
    assert.ok(leftShut && leftShut.w >= 10 && leftShut.w <= 18 && leftShut.h >= 20, `sleek slimline left arrow tab visible (${JSON.stringify(leftShut)})`);
    assert.equal(await ev(`document.querySelector('.br-shut-tab[data-br-unshut="tabs"]').dataset.side`), "left");
    await onScreen("t1", "live video stays ON SCREEN when Tabs docked shut");
    await click('.br-shut-tab[data-br-unshut="tabs"]');
    await sleep(120);
    assert.equal(await ev(`window.__hmd.browserPanel.barLayout.tabsDockedShut`), false, "clicking left arrow tab restores Tabs");
    assert.equal(await ev(`document.querySelector(".br-tabs").hidden`), false, "Tabs strip visible again");

    // Push all the way Right -> docks Address SHUT leaving a sleek right arrow tab; clicking it brings Address right back!
    const br3 = await rect(".br-bar");
    const ms3 = await rect(".br-mid-split");
    await page.mouse("mousePressed", ms3.l + ms3.w / 2, ms3.t + ms3.h / 2);
    await page.mouse("mouseMoved", br3.r - 12, ms3.t + ms3.h / 2);
    await sleep(80);
    assert.equal(await ev(`document.querySelector(".br-shell").dataset.dockSnapEdge`), "right", "right snap highlight active");
    await page.mouse("mouseReleased", br3.r - 12, ms3.t + ms3.h / 2, { buttons: 0 });
    await sleep(140);
    assert.equal(await ev(`window.__hmd.browserPanel.barLayout.addrEdge`), "top", "Address stays on Top (does NOT jump to side rail)");
    assert.equal(await ev(`window.__hmd.browserPanel.barLayout.addrDockedShut`), true, "pushing all the way Right docks Address SHUT");
    assert.equal(await ev(`document.querySelector(".br-bar").hidden`), true, "Address bar collapsed shut");
    const rightShut = await rect('.br-shut-tab[data-br-unshut="addr"]');
    assert.ok(rightShut && rightShut.w >= 10 && rightShut.w <= 18 && rightShut.h >= 20, `sleek slimline right arrow tab visible (${JSON.stringify(rightShut)})`);
    assert.equal(await ev(`document.querySelector('.br-shut-tab[data-br-unshut="addr"]').dataset.side`), "right");
    await onScreen("t1", "live video stays ON SCREEN when Address docked shut");
    await click('.br-shut-tab[data-br-unshut="addr"]');
    await sleep(120);
    assert.equal(await ev(`window.__hmd.browserPanel.barLayout.addrDockedShut`), false, "clicking right arrow tab restores Address");
    assert.equal(await ev(`document.querySelector(".br-bar").hidden`), false, "Address bar visible again");

    // Cross-layer deduplication + military-chevron stacking + LIFO restore on the SAME edge:
    // Case A: Browser top bar docked FIRST, then webpage top bar docked SECOND -> 1 button with 2 stacked chevrons,
    // page pull-tab suppressed, first click restores webpage top bar (LIFO!), second click restores Browser top bar!
    await ev(`window.__native.calls.length = 0; window.__hmd.browserPanel.setBarLayout({ collapsed: { top: true } }); true`);
    await sleep(80);
    assert.equal(await ev(`document.querySelectorAll('[data-br-expand="top"] polyline').length`), 1, "1 chevron for browser bar alone");
    await ev(`__fire({ kind: "page_dock", tabId: "t1", edges: { top: true, left: false, right: false }, changedEdge: "top", docked: true }); true`);
    await sleep(100);
    assert.equal(await ev(`document.querySelector('[data-br-expand="top"]').dataset.count`), "2", "single merged tab shows count=2");
    assert.equal(await ev(`document.querySelectorAll('[data-br-expand="top"] polyline').length`), 2, "2 stacked military chevrons on single tab");
    assert.ok(await ev(`window.__native.calls.some(([k, a]) => k === "nav" && a.action === "suppress_page_pulls" && a.query === "top")`), "in-page pull-tab suppressed so zero duplicate tabs appear");
    // Click 1 -> LIFO pops webpage top bar FIRST (Browser bar stays collapsed with 1 chevron!)
    await ev(`window.__native.calls.length = 0; true`);
    await click('[data-br-expand="top"]');
    await sleep(100);
    assert.ok(await ev(`window.__native.calls.some(([k, a]) => k === "nav" && a.action === "restore_page_bar" && a.query === "top")`), "first click restores last-docked webpage bar (LIFO)");
    assert.equal(await ev(`window.__hmd.browserPanel.barLayout.collapsed.top`), true, "Browser bar stays collapsed until second click");
    assert.equal(await ev(`document.querySelectorAll('[data-br-expand="top"] polyline').length`), 1, "drops back to 1 chevron");
    // Click 2 -> restores Browser top bar
    await click('[data-br-expand="top"]');
    await sleep(100);
    assert.equal(await ev(`window.__hmd.browserPanel.barLayout.collapsed.top`), false, "second click restores Browser bar");

    // Case B: Webpage top bar docked FIRST, then Browser top bar docked SECOND -> first click restores Browser bar FIRST (LIFO!) & unsuppresses page pull-tab!
    await ev(`__fire({ kind: "page_dock", tabId: "t1", edges: { top: true, left: false, right: false }, changedEdge: "top", docked: true }); true`);
    await sleep(60);
    await ev(`window.__native.calls.length = 0; window.__hmd.browserPanel.setBarLayout({ collapsed: { top: true } }); true`);
    await sleep(100);
    assert.equal(await ev(`document.querySelectorAll('[data-br-expand="top"] polyline').length`), 2, "2 chevrons when bar docked after page");
    await ev(`window.__native.calls.length = 0; true`);
    await click('[data-br-expand="top"]');
    await sleep(100);
    assert.equal(await ev(`window.__hmd.browserPanel.barLayout.collapsed.top`), false, "first click restores last-docked Browser bar (LIFO)");
    assert.ok(await ev(`window.__native.calls.some(([k, a]) => k === "nav" && a.action === "suppress_page_pulls" && a.query === "")`), "unsuppresses page pull-tab cleanly once Browser bar reopens");
    await ev(`__fire({ kind: "page_dock", tabId: "t1", edges: { top: false, left: false, right: false }, changedEdge: "top", docked: false }); true`);

    await ev(`window.__hmd.browserPanel.resetBarLayout(); true`);
    await onScreen("t1");
  });

  test("3. 4-Edge Docking (drag Tabs to Left, dock Address to Right, shared Bottom) + vertical rendering + reload persistence", async () => {
    const tabsRow = await rect(".br-tabs");
    const grip = { l: tabsRow.l + 8, t: tabsRow.t + 4, w: 4, h: tabsRow.h - 8 }; // v2.3: empty leading Tabs space (no ⋮⋮ grip), clear of the pane divider hit zone
    assert.equal(await ev(`document.querySelectorAll(".br-strip-grip").length`), 0, "no visible strip grip");
    const sh = await rect(".br-shell");
    // Drag the Tabs strip's empty space toward Left edge of Browser pane
    await page.hoverAt(grip.l + grip.w / 2, grip.t + grip.h / 2);
    await page.mouse("mousePressed", grip.l + grip.w / 2, grip.t + grip.h / 2);
    await page.mouse("mouseMoved", sh.l + 18, sh.t + sh.h / 2);
    const hasPreview = await ev(`!!document.querySelector(".br-dock-drop")`);
    assert.equal(hasPreview, true, "gold drop-zone preview shown during drag");
    await page.mouse("mouseReleased", sh.l + 18, sh.t + sh.h / 2, { buttons: 0 });
    await sleep(150);

    assert.equal(await ev(`window.__hmd.browserPanel.barLayout.tabsEdge`), "left");
    assert.equal(await ev(`window.__hmd.browserPanel.barLayout.addrEdge`), "top");
    assert.equal(await ev(`document.querySelector(".br-tabs").dataset.orient`), "vertical");
    assert.equal(await ev(`document.querySelector(".br-bar").dataset.orient`), "horizontal");

    // Dock Address strip onto Right edge via ••• layout picker -> compact vertical column with zero horizontal scroll
    await click('[data-br="more"]');
    await click('.br-more-pop [data-br-addr-edge="right"]');
    await sleep(150);
    await click('[data-br="more"]'); // close menu
    await sleep(100);
    assert.equal(await ev(`window.__hmd.browserPanel.barLayout.addrEdge`), "right");
    assert.equal(await ev(`document.querySelector(".br-bar").dataset.orient`), "vertical");
    const overflow = await ev(`(() => { const b = document.querySelector(".br-bar"); return b.scrollWidth - b.clientWidth; })()`);
    assert.ok(overflow <= 1, `vertical Address bar has zero horizontal overflow (${overflow}px)`);

    // Reload and verify layout persisted
    await ev("location.reload(); true");
    await ready();
    await click('.tab[data-tab="browser"]');
    await sleep(250);
    assert.equal(await ev(`window.__hmd.browserPanel.barLayout.tabsEdge`), "left");
    assert.equal(await ev(`window.__hmd.browserPanel.barLayout.addrEdge`), "right");

    // Dock both to Bottom -> shared single bottom row
    await ev(`window.__hmd.browserPanel.setBarLayout({ tabsEdge: "bottom", addrEdge: "bottom" }); true`);
    await sleep(120);
    const tb = await rect(".br-tabs");
    const ab = await rect(".br-bar");
    const stg = await rect("#browserStage");
    assert.ok(tb.t >= stg.b - 2 && Math.abs(tb.t - ab.t) <= 1, "shared single bottom row below stage");

    // Reset back to default Top 50/50
    await ev(`window.__hmd.browserPanel.resetBarLayout(); true`);
    await sleep(120);
    assert.equal(await ev(`window.__hmd.browserPanel.barLayout.tabsEdge`), "top");
    assert.equal(await ev(`window.__hmd.browserPanel.barLayout.addrEdge`), "top");
  });

  test("4. Independent Auto-Hide for HMD Top Bar (instant Chat, 0.2 s Browser) & Browser Bar + stacked reveal + airspace", async () => {
    // Open Settings › Layout and verify both independent toggles exist
    await click("#btnSettings");
    await page.waitFor(`!document.getElementById("modalBack").hidden`);
    await click('[data-sec="layout"]');
    await page.waitFor(`!!document.querySelector("[data-ah-topbar]") && !!document.querySelector("[data-ah-browserbar]")`);
    // Enable HMD Top Bar Auto-Hide via Settings toggle (Browser Bar stays OFF!)
    await ev(`(() => { const i = document.querySelector("[data-ah-topbar]"); i.checked = true; i.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`);
    await sleep(120);
    assert.equal(await ev(`window.__hmd.topBarAutoHide.enabled`), true);
    assert.equal(await ev(`window.__hmd.browserPanel.barAutoHide`), false, "independent: Browser Bar still pinned");
    await ev(`window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); true`);
    await sleep(200);

    // Top bar host reserves a slim 6px in-flow rail clear of WebView2 & Windows HTTOP resize border
    const th = await rect(".topbar-ah");
    assert.ok(th && th.h >= 5 && th.h <= 8, `topbar auto-hide reserves slim 6px strip (${th?.h})`);

    // On Chat tab: y=20 is off the thin top strip (Sketchpad toolbars live there) so nothing happens; y=5 glides it down
    await ev(`window.__hmd.topBarAutoHide.open(); true`);
    await sleep(100);
    await click('.tab[data-tab="chat"]');
    await sleep(150);
    await page.hoverAt(700, 400);
    await sleep(550);
    assert.equal(await ev(`window.__hmd.topBarAutoHide.isOpen`), false, "closed when pointer leaves");
    await page.hoverAt(700, 20);
    await sleep(120);
    assert.equal(await ev(`window.__hmd.topBarAutoHide.isOpen`), false, "no reveal off the strip on Chat at y=20");
    await page.hoverAt(700, 5);
    await sleep(320);
    assert.equal(await ev(`window.__hmd.topBarAutoHide.isOpen`), true, "reveals from the top strip on Chat");

    // Switch back to Browser tab with an open page
    await click('.tab[data-tab="browser"]');
    await page.hoverAt(700, 400);
    await sleep(550);
    assert.equal(await ev(`window.__hmd.topBarAutoHide.isOpen`), false);
    await ev(`window.__hmd.browserPanel.open("https://example.com/").then(() => true)`);
    const curTab = await ev(`window.__hmd.browserPanel.tabs.activeId`);
    await onScreen(curTab, "page visible on active tab");

    // On Browser tab: y=20 does NOT trigger Top Bar; y=5 (clear of Windows HTTOP) requires 0.2s hold, then opens IN-FLOW so live video NEVER freezes!
    await page.hoverAt(700, 20);
    await sleep(260);
    assert.equal(await ev(`window.__hmd.topBarAutoHide.isOpen`), false, "no accidental reveal at y=20 on Browser");
    await page.hoverAt(700, 5);
    await sleep(70);
    assert.equal(await ev(`window.__hmd.topBarAutoHide.isOpen`), false, "not open yet before 0.2s hold");
    await sleep(220);
    assert.equal(await ev(`window.__hmd.topBarAutoHide.isOpen`), true, "opens after 0.2s edge hold on Browser");
    await onScreen(curTab, "live video stays ON SCREEN (never freezes!) while auto-hidden Top Bar is open");
    const openTopRect = await rect(".topbar");
    const stageBelowTop = await rect("#browserStage");
    assert.ok(stageBelowTop.t >= openTopRect.b - 1, `stage shifts below open Top Bar (${stageBelowTop.t} >= ${openTopRect.b})`);

    // Un-autohiding HMD Top Bar while it is OPEN must NEVER leave WebView2 frozen or obscureReasons leaked
    await ev(`window.__hmd.topBarAutoHide.setEnabled(false); true`);
    await sleep(100);
    await onScreen(curTab, "un-autohiding while open keeps video LIVE");
    assert.deepEqual(await ev(`window.__hmd.browserPanel.nativeState.reasons`), [], "zero leaked obscureReasons");
    assert.equal(await ev(`document.querySelector(".br-still").hidden`), true, "still frame stays hidden");
    await ev(`window.__hmd.topBarAutoHide.setEnabled(true); true`);
    await sleep(80);

    // Clicking the slim 6px top strip opens HMD Top Bar immediately (0ms) with live video still playing
    await page.hoverAt(700, 400);
    await sleep(550);
    assert.equal(await ev(`window.__hmd.topBarAutoHide.isOpen`), false);
    await click(".topbar-ah-strip");
    await sleep(80);
    assert.equal(await ev(`window.__hmd.topBarAutoHide.isOpen`), true, "clicking top strip opens Top Bar immediately");
    await onScreen(curTab, "clicking top strip keeps video LIVE");

    // Now enable Browser Bar Auto-Hide too (BOTH auto-hidden on top!)
    await ev(`window.__hmd.browserPanel.setBarAutoHide(true); true`);
    await sleep(120);
    await page.hoverAt(700, 450);
    await sleep(600);
    assert.equal(await ev(`window.__hmd.browserPanel.barAutoHideOpen`), false);
    assert.equal(await ev(`window.__hmd.topBarAutoHide.isOpen`), false);
    const eh = await rect(".br-edge-top");
    const stageTop = (await rect("#browserStage")).t;
    assert.ok(eh && eh.h >= 5 && eh.h <= 8, `auto-hidden Browser Bar reserves slim 6px rail (${eh?.h})`);
    assert.ok(stageTop >= 11, `WebView2 stage starts cleanly below both 6px trigger strips (${stageTop}px)`);
    await onScreen(curTab, "WebView2 stays LIVE below slim strips when both bars retracted");

    // Hover top edge for 0.2s -> BOTH Top Bar and Browser Bar reveal stacked cleanly in-flow with video STILL LIVE!
    await page.hoverAt(700, 5);
    await page.waitFor(`window.__hmd.topBarAutoHide.isOpen && window.__hmd.browserPanel.barAutoHideOpen`, 2000);
    await sleep(120);
    await onScreen(curTab, "stacked open bars keep live video ON SCREEN (zero freeze!)");
    const topRect = await rect(".topbar");
    const barInnerRect = await rect(".br-edge-top > .br-edge-inner");
    const stageAfterStack = await rect("#browserStage");
    assert.ok(barInnerRect.t >= topRect.b - 1, `stacked with zero overlap: bar top ${barInnerRect.t} >= topbar bottom ${topRect.b}`);
    assert.ok(stageAfterStack.t >= barInnerRect.b - 1, `live stage sits cleanly below stacked bars (${stageAfterStack.t} >= ${barInnerRect.b})`);

    // Can also un-autohide HMD Top Bar directly via ••• menu and video returns LIVE immediately after closing •••
    await click('[data-br="more"]');
    await page.waitFor(`!document.querySelector(".br-more-pop").hidden`);
    await click('.br-more-pop [data-br="toggle-top-autohide"]');
    await sleep(120);
    assert.equal(await ev(`window.__hmd.topBarAutoHide.enabled`), false, "••• menu untoggles Top Bar Auto-Hide");
    await click('[data-br="more"]');
    await onScreen(curTab, "video returns LIVE immediately after closing •••");
    await ev(`window.__hmd.topBarAutoHide.setEnabled(true); true`);
    await sleep(80);

    // Both independent toggles survive reload
    await ev("location.reload(); true");
    await ready();
    assert.equal(await ev(`window.__hmd.topBarAutoHide.enabled`), true, "Top Bar Auto-Hide persisted");
    assert.equal(await ev(`window.__hmd.browserPanel.barAutoHide`), true, "Browser Bar Auto-Hide persisted");

    // Clean up toggles & verify zero page errors
    await ev(`window.__hmd.topBarAutoHide.setEnabled(false); window.__hmd.browserPanel.setBarAutoHide(false); true`);
    await sleep(120);
    assert.deepEqual(page.errors, []);
  });

  test("5. #turnScrubber safe-zone: hovering turn bubbles does NOT pop open closed left Auto-Hide sidebar, above/below DOES", async () => {
    // Add 6 turns to a thread and reload into Chat so #turnScrubber renders with dots
    const tid = demo.app.store.addThread({ projectId: demo.projectId, title: "Scrubber Safe Zone" }).id;
    for (let i = 1; i <= 6; i++) {
      demo.app.store.addMessage(tid, { role: "user", text: `Prompt ${i}: testing turn scrubber safe zone` });
      demo.app.store.addMessage(tid, { role: "queen", text: `Reply ${i}: keeping the bubbles clickable when auto-hide is on.` });
    }
    await ev("location.reload(); true");
    await ready();
    await click('.tab[data-tab="chat"]');
    await page.waitFor(`!!document.querySelector('#threadList li[data-id="${tid}"]')`, 4000);
    await click(`#threadList li[data-id="${tid}"]`);
    // Enable Auto-Hide on the left sidebar (threads) so Chat grows wide (>= 900px) and #turnScrubber renders near the left edge
    await ev(`window.__hmd.autoHide.toggle("threads", true); window.__hmd.autoHide.toggle("bees", true); true`);
    await page.hoverAt(700, 450);
    await page.waitFor(`!document.getElementById("turnScrubber")?.hidden && document.querySelectorAll("#turnScrubber .ts-mark").length >= 4`, 4000);
    await sleep(450);
    assert.equal(await ev(`window.__hmd.autoHide.units.find((u) => u.side === "left")?.open`), false, "left sidebar starts closed");

    const sr = await rect("#turnScrubber");
    assert.ok(sr && sr.w > 0 && sr.h > 20, `scrubber visible: ${JSON.stringify(sr)}`);
    // 1. Sweep horizontally from Chat across the wide Auto-Hide divider zone straight onto #turnScrubber -> sidebar NEVER opens!
    const midY = sr.t + sr.h / 2;
    for (const x of [300, 220, 150, 90, sr.l + sr.w / 2]) {
      await page.hoverAt(x, midY);
      await sleep(60);
      assert.equal(await ev(`window.__hmd.autoHide.units.find((u) => u.side === "left")?.open`), false, `sidebar stays CLOSED while approaching/hovering dots at x=${x}`);
    }
    const srAfter = await rect("#turnScrubber");
    assert.ok(Math.abs(srAfter.l - sr.l) <= 1, `bubbles stayed rock-steady under cursor (${sr.l} -> ${srAfter.l})`);

    // 1b. Pushing ALL the way past the dots right onto the outer edge strip line (x=3) & holding 0.2s DOES open the sidebar without moving up/down!
    await page.hoverAt(3, midY);
    await sleep(60);
    assert.equal(await ev(`window.__hmd.autoHide.units.find((u) => u.side === "left")?.open`), false, "brief graze on edge line waits 0.2s");
    await page.waitFor(`window.__hmd.autoHide.units.find((u) => u.side === "left")?.open === true`, 1500);
    assert.equal(await ev(`window.__hmd.autoHide.units.find((u) => u.side === "left")?.open`), true, "holding on the outer edge strip line opens left sidebar directly");
    await page.hoverAt(700, 450);
    await page.waitFor(`window.__hmd.autoHide.units.find((u) => u.side === "left")?.open === false`, 2000);

    // 2. Move above the safe-zone (well above sr.t - 28, inside left divider zone) -> sidebar DOES open normally!
    const aboveY = Math.max(80, sr.t - 80);
    await page.hoverAt(sr.l + sr.w / 2, aboveY);
    await page.waitFor(`window.__hmd.autoHide.units.find((u) => u.side === "left")?.open === true`, 2000);
    assert.equal(await ev(`window.__hmd.autoHide.units.find((u) => u.side === "left")?.open`), true, "pointer above safe-zone opens left sidebar normally");

    // Retract, then move below the safe-zone -> sidebar ALSO opens normally!
    await page.hoverAt(700, 450);
    await page.waitFor(`window.__hmd.autoHide.units.find((u) => u.side === "left")?.open === false`, 2000);
    const belowY = Math.min(860, sr.b + 80);
    await page.hoverAt(sr.l + sr.w / 2, belowY);
    await page.waitFor(`window.__hmd.autoHide.units.find((u) => u.side === "left")?.open === true`, 2000);
    assert.equal(await ev(`window.__hmd.autoHide.units.find((u) => u.side === "left")?.open`), true, "pointer below safe-zone opens left sidebar normally");

    // Clean up
    await ev(`window.__hmd.autoHide.toggle("threads", false); window.__hmd.autoHide.toggle("bees", false); true`);
    await sleep(120);
    assert.deepEqual(page.errors, []);
  });

  test("6. Split Chat | Browser: zero .dock-head tab strip, drag Browser top bar to move pane, zero video freeze on auto-hide side & bottom bars", async () => {
    // Split Browser out on the right side of Chat (exact side-by-side split layout)
    await ev(`window.__hmd.dock.move("browser", "chat", "right"); true`);
    await sleep(220);
    assert.equal(await ev(`document.body.dataset.tab`), "chat", "Chat is active tab while Browser is docked side-by-side");
    assert.equal(await ev(`document.body.dataset.browserVisible`), "1", "browserVisible stays 1 when split side-by-side");

    // 1. No .dock-head strip above the docked Browser pane (zero two-tone header, zero BROWSER tab)
    const headInfo = await ev(`(() => {
      const p = document.querySelector('#dock .dock-pane[data-active="browser"]');
      const h = p?.querySelector(':scope > .dock-head');
      const hr = h?.getBoundingClientRect();
      const edge = p?.querySelector('.br-edge-top')?.getBoundingClientRect();
      const pr = p?.getBoundingClientRect();
      return {
        stageAttr: p?.dataset.stage || "",
        headDisplay: h ? getComputedStyle(h).display : "",
        headH: hr ? Math.round(hr.height) : -1,
        edgeFlushDelta: edge && pr ? Math.round(Math.abs(edge.top - pr.top)) : -1,
      };
    })()`);
    assert.equal(headInfo.stageAttr, "solo", "solo stage pane marked data-stage=solo");
    assert.equal(headInfo.headDisplay, "none", "no .dock-head shown on docked Browser pane");
    assert.equal(headInfo.headH, 0, "0px .dock-head height");
    assert.ok(headInfo.edgeFlushDelta <= 1, `Browser top bar sits flush at top of pane (${JSON.stringify(headInfo)})`);

    // 2. Open a live native page in the split Browser, then open Auto-Hide Left, Right, and Bottom (Quick Launch) bars -> ZERO video freeze!
    await ev(`window.__hmd.browserPanel.open("https://example.com/live-video").then(() => true)`);
    const curTab = await ev(`window.__hmd.browserPanel.tabs.activeId`);
    await onScreen(curTab, "live page on screen in split Browser");
    await ev(`window.__hmd.autoHide.toggle("threads", true); window.__hmd.autoHide.toggle("bees", true); window.__hmd.quickLaunch.setDock("app-bottom"); window.__hmd.quickLaunch.setAutoHide(true); true`);
    await page.hoverAt(700, 400);
    await sleep(450);

    const beforeBounds = await ev(`window.__native.bounds`);
    await ev(`window.__native.calls.length = 0; true`);

    // Open Auto-Hide Left sidebar while Browser is split beside Chat -> stays visible (0 hide calls!)
    await ev(`window.__hmd.autoHide.reveal("threads"); true`);
    await sleep(220);
    assert.equal(await ev(`window.__native.onScreen`), curTab, "auto-hide Left sidebar does NOT freeze video");
    const afterLeft = await ev(`window.__native.bounds`);
    assert.ok(afterLeft.x > beforeBounds.x + 10, `Browser bounds shifted right cleanly (${beforeBounds.x} -> ${afterLeft.x})`);
    await page.hoverAt(700, 400);
    await sleep(420);
    assert.equal(await ev(`window.__native.onScreen`), curTab, "closing Left sidebar does NOT freeze video");

    // Open Auto-Hide Right sidebar right next to Browser -> expands IN-FLOW, shrinks Browser width, 0 hide calls!
    await ev(`window.__hmd.autoHide.reveal("bees"); true`);
    await sleep(220);
    assert.equal(await ev(`window.__native.onScreen`), curTab, "auto-hide Right sidebar does NOT freeze video");
    const afterRight = await ev(`window.__native.bounds`);
    assert.ok(afterRight.width < beforeBounds.width - 10, `Browser width shrank cleanly (${beforeBounds.width} -> ${afterRight.width})`);
    await page.hoverAt(700, 400);
    await sleep(420);
    assert.equal(await ev(`window.__native.onScreen`), curTab, "closing Right sidebar does NOT freeze video");

    // Open Auto-Hide Bottom Quick Launch bar -> expands IN-FLOW, shrinks Browser height, 0 hide calls!
    const preQlBounds = await ev(`window.__native.bounds`);
    await ev(`window.__hmd.quickLaunch.reveal(); true`);
    await sleep(220);
    assert.equal(await ev(`window.__native.onScreen`), curTab, "auto-hide Bottom Quick Launch bar does NOT freeze video");
    const afterBottom = await ev(`window.__native.bounds`);
    assert.ok(afterBottom.height < preQlBounds.height - 10, `Browser height shrank cleanly above Quick Launch (${preQlBounds.height} -> ${afterBottom.height})`);
    await page.hoverAt(700, 400);
    await sleep(420);
    assert.equal(await ev(`window.__native.onScreen`), curTab, "closing Bottom Quick Launch bar does NOT freeze video");

    const hideCalls = await ev(`window.__native.calls.filter(([k, a]) => k === "visible" && a.visible === false).length`);
    assert.equal(hideCalls, 0, `ZERO WebView2 hide/freeze calls across all auto-hide side & bottom bar opens/closes (got ${hideCalls})`);

    // Dragging the vertical dock divider between Chat and Browser keeps the playing video 100% LIVE (0 hide/freeze calls!)
    const preDivBounds = await ev(`window.__native.bounds`);
    const sp = await ev(`(() => {
      const bp = document.querySelector('#dock .dock-pane[data-active="browser"]');
      const cell = bp?.closest('.dock-cell');
      const s = cell?.previousElementSibling?.classList?.contains('dock-splitter') ? cell.previousElementSibling : cell?.nextElementSibling;
      if (!s) return null;
      const r = s.getBoundingClientRect();
      return { x: Math.round((r.left + r.right) / 2), y: Math.round((r.top + r.bottom) / 2) };
    })()`);
    assert.ok(sp, "found splitter next to Browser pane");
    await ev(`window.__native.calls.length = 0; true`);
    await page.hoverAt(sp.x, sp.y);
    await page.mouse("mousePressed", sp.x, sp.y);
    await page.mouse("mouseMoved", sp.x - 90, sp.y);
    await sleep(120);
    assert.equal(await ev(`window.__native.onScreen`), curTab, "video stays LIVE mid-divider drag");
    const midDivBounds = await ev(`window.__native.bounds`);
    assert.ok(midDivBounds.width > preDivBounds.width + 40, `Browser live bounds grew during divider drag (${preDivBounds.width} -> ${midDivBounds.width})`);
    await page.mouse("mouseReleased", sp.x - 90, sp.y, { buttons: 0 });
    await sleep(120);
    const divHideCalls = await ev(`window.__native.calls.filter(([k, a]) => k === "visible" && a.visible === false).length`);
    assert.equal(divHideCalls, 0, `ZERO WebView2 hide/freeze calls during dock divider drag (got ${divHideCalls})`);

    // Overlapping right-click menus (Chat near divider, Browser address bar) & ••• dropdown use the dual-surface pixel-aligned mirror:
    // host DOM renders at the EXACT cursor (x, y) (NEVER shifting left or right of dividers!), Browser Shadow DOM mirrors 1:1 -> ZERO video freeze, ZERO extra Windows windows!
    await ev(`window.__hmdTestOverlayMenu = true; window.__native.calls.length = 0; true`);
    const chatEdge = await ev(`(() => {
      const c = document.querySelector('#dock .dock-pane[data-active="chat"]').getBoundingClientRect();
      return { x: Math.round(c.right - 20), y: Math.round(c.top + c.height / 2) };
    })()`);
    await ev(`(() => {
      const el = document.elementFromPoint(${chatEdge.x}, ${chatEdge.y});
      el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: ${chatEdge.x}, clientY: ${chatEdge.y} }));
      return true;
    })()`);
    await sleep(90);
    const chatMenuCheck = await ev(`(() => {
      const m = document.querySelector(".ctx-menu");
      const r = m?.getBoundingClientRect();
      const shows = window.__native.calls.filter(([k, a]) => k === "nav" && a.action === "show_menu").map(([, a]) => JSON.parse(a.query));
      return {
        left: r ? Math.round(r.left) : null,
        top: r ? Math.round(r.top) : null,
        mirrored: m?.dataset.overlayMirror || null,
        lvl0X: shows.at(-1)?.levels?.[0]?.x ?? null,
        itemCount: shows.at(-1)?.levels?.[0]?.items?.length ?? 0,
      };
    })()`);
    assert.ok(chatMenuCheck.left !== null && Math.abs(chatMenuCheck.left - chatEdge.x) <= 2, `Chat right-click opens at EXACT cursor X (${chatMenuCheck.left} vs ${chatEdge.x})`);
    assert.equal(chatMenuCheck.mirrored, "1", "overlapping host .ctx-menu marked data-overlay-mirror=1");
    assert.ok(chatMenuCheck.lvl0X < 0, `Browser Shadow DOM mirror keeps exact negative straddle offset (got ${chatMenuCheck.lvl0X}, NOT clamped right of divider)`);
    assert.ok(chatMenuCheck.itemCount > 0, "straddling mirror payload carries real menu items");
    // Two-way hover sync from Browser half -> highlights host half cleanly
    await ev(`window.__fire({ kind: "menu_hover", tabId: "${curTab}", level: 0, index: 0 }); true`);
    await sleep(50);
    assert.equal(await ev(`document.querySelector('.ctx-menu[data-level="0"] .ctx-item[data-i="0"]')?.classList.contains("focus")`), true, "Browser hover syncs focus onto host half");

    const addrPt = await ev(`(() => {
      const r = document.querySelector(".br-url").getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`);
    await ev(`document.querySelector(".br-url").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: ${addrPt.x}, clientY: ${addrPt.y} })); true`);
    await sleep(90);
    const addrLeft = await ev(`Math.round(document.querySelector(".ctx-menu")?.getBoundingClientRect().left ?? -999)`);
    assert.ok(Math.abs(addrLeft - addrPt.x) <= 2, `Address bar right-click opens at EXACT cursor X (${addrLeft} vs ${addrPt.x})`);
    await click('[data-br="more"]');
    await sleep(90);
    const ovCheck = await ev(`({
      shows: window.__native.calls.filter(([k, a]) => k === "nav" && a.action === "show_menu").map(([, a]) => JSON.parse(a.query)),
      domCtx: document.querySelectorAll(".ctx-menu[data-overlay-mirror='1']").length,
      moreHidden: document.querySelector(".br-more-pop").hidden,
      onScreen: window.__native.onScreen,
      hides: window.__native.calls.filter(([k, a]) => k === "visible" && a.visible === false).length,
    })`);
    assert.ok(ovCheck.shows.length >= 3, `Chat near divider, Address bar, and ••• all synced to Browser Shadow DOM overlay (got ${ovCheck.shows.length})`);
    assert.ok(ovCheck.shows.every((p) => Array.isArray(p.levels) && p.levels.length > 0 && p.levels[0].items.length > 0), "all overlay sync payloads carry real levels & items");
    assert.equal(ovCheck.domCtx, 1, "mirrored host .ctx-menu active for ••• without hiding Browser");
    assert.equal(ovCheck.moreHidden, true, "ZERO blocking DOM .br-more-pop over Browser");
    assert.equal(ovCheck.onScreen, curTab, "video stayed 100% LIVE across all right-click menus and •••");
    assert.equal(ovCheck.hides, 0, `ZERO WebView2 hide/freeze calls across overlapping right-click & ••• menus (got ${ovCheck.hides})`);
    // v2.3 MNU-07: a top-bar dropdown that would reach over the live page opens through the mirrored menu engine at the
    // same spot (never pushed sideways, never a freeze); one that stays clear of the page keeps its rich DOM menu.
    await ev(`document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); window.__native.calls.length = 0; true`);
    await click("#btnLayout");
    await sleep(90);
    const topMenu = await ev(`(() => {
      const m = document.querySelector("#layoutMenu");
      const s = document.querySelector("#browserStage").getBoundingClientRect();
      const r = m.hidden ? null : m.getBoundingClientRect();
      return {
        domOpen: !m.hidden,
        domOverlaps: Boolean(r && r.left < s.right && r.right > s.left && r.top < s.bottom && r.bottom > s.top),
        mirrored: document.querySelectorAll(".ctx-menu[data-overlay-mirror='1']").length,
        styleLeft: m.style.left,
        onScreen: window.__native.onScreen,
        hides: window.__native.calls.filter(([k, a]) => k === "visible" && a.visible === false).length,
      };
    })()`);
    assert.ok(topMenu.domOpen ? !topMenu.domOverlaps : topMenu.mirrored === 1, `Layout menu is either clear of the page or mirrored over it (${JSON.stringify(topMenu)})`);
    assert.equal(topMenu.styleLeft, "", "top-bar menus are never nudged sideways (dodgeTopMenuFromBrowser is gone)");
    assert.equal(topMenu.onScreen, curTab, "video stays LIVE with the Layout menu open");
    assert.equal(topMenu.hides, 0, "ZERO WebView2 hide/freeze calls for the Layout menu");
    await ev(`document.querySelector("#layoutMenu").hidden = true; true`);
    // Pressing Escape in host dismisses BOTH host .ctx-menu and Browser overlay cleanly via hide_menu
    await ev(`document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); window.__hmdTestOverlayMenu = false; true`);
    await sleep(60);
    assert.equal(await ev(`document.querySelectorAll(".ctx-menu").length`), 0, "Escape closed host .ctx-menu");
    assert.ok(await ev(`window.__native.calls.some(([k, a]) => k === "nav" && a.action === "hide_menu")`), "Escape dismissed Browser Shadow DOM mirror via hide_menu");

    // Lens zoom notify pill (#toast.over-page) stays a compact single-line pill, NEVER a tall vertical box!
    await ev(`window.__fire({ kind: "lens", tabId: "${curTab}", scale: 1 }); true`);
    await sleep(120);
    const toastBox = await ev(`(() => {
      const t = document.getElementById("toast");
      const r = t.getBoundingClientRect();
      const s = document.getElementById("browserStage").getBoundingClientRect();
      return { text: t.textContent, hidden: t.hidden, h: Math.round(r.height), w: Math.round(r.width), bottom: Math.round(r.bottom), stageTop: Math.round(s.top) };
    })()`);
    assert.equal(toastBox.hidden, false, "lens zoom toast visible");
    assert.ok(toastBox.h > 14 && toastBox.h <= 42, `lens zoom toast is compact pill height (${toastBox.h}px, NOT a full-height box)`);
    assert.ok(toastBox.bottom <= toastBox.stageTop, `lens zoom toast sits cleanly above stage (${toastBox.bottom} <= ${toastBox.stageTop})`);

    // Double-clicking Browser edge divider docks the top bar SHUT into its chevron tab, and clicking the chevron restores it!
    const topSplit = await rect('[data-br-edge-split="top"]');
    const sxDbl = Math.round(topSplit.l + topSplit.w / 2);
    const syDbl = Math.round(topSplit.t + topSplit.h / 2);
    await page.S("Input.dispatchMouseEvent", { type: "mousePressed", x: sxDbl, y: syDbl, button: "left", clickCount: 1 });
    await page.S("Input.dispatchMouseEvent", { type: "mouseReleased", x: sxDbl, y: syDbl, button: "left", clickCount: 1 });
    await page.S("Input.dispatchMouseEvent", { type: "mousePressed", x: sxDbl, y: syDbl, button: "left", clickCount: 2 });
    await page.S("Input.dispatchMouseEvent", { type: "mouseReleased", x: sxDbl, y: syDbl, button: "left", clickCount: 2 });
    await sleep(140);
    assert.equal(await ev(`window.__hmd.browserPanel.barLayout.collapsed.top`), true, "double-clicking Browser bar divider docked bar shut");
    await click('[data-br-expand="top"]');
    await sleep(120);
    assert.equal(await ev(`window.__hmd.browserPanel.barLayout.collapsed.top`), false, "clicking edge chevron restored Browser bar");

    // Dragging empty space of .br-tabs toward the Left edge of Browser docks Tabs as a Left sidebar (NOT Browser-onto-Browser!)
    const brShell = await rect(".br-shell");
    const tabDrag = await ev(`(() => {
      const r = document.querySelector(".br-tabs").getBoundingClientRect();
      return { x: Math.round(r.right - 14), y: Math.round(r.top + r.height / 2) };
    })()`);
    await page.hoverAt(tabDrag.x, tabDrag.y);
    await page.mouse("mousePressed", tabDrag.x, tabDrag.y);
    await page.mouse("mouseMoved", brShell.l + 24, brShell.t + brShell.h / 2);
    const sideLabel = await ev(`document.querySelector(".br-dock-drop")?.textContent || ""`);
    assert.match(sideLabel, /Tabs → Left/, `dragging Tabs bar left inside Browser shows Tabs → Left (${sideLabel})`);
    await page.mouse("mouseReleased", brShell.l + 24, brShell.t + brShell.h / 2, { buttons: 0 });
    await sleep(140);
    assert.equal(await ev(`window.__hmd.browserPanel.barLayout.tabsEdge`), "left", "Tabs strip docked to Left sidebar");
    await ev(`window.__hmd.browserPanel.resetBarLayout(); true`);
    await sleep(120);

    // Clean up auto-hide toggles before pane drag check
    await ev(`window.__hmd.autoHide.toggle("threads", false); window.__hmd.autoHide.toggle("bees", false); window.__hmd.quickLaunch.setAutoHide(false); true`);
    await sleep(200);

    // 3. Drag the empty space of the Browser top bar (.br-tabs) over to the LEFT edge of Chat -> moves Browser pane to Left of Chat!
    const brBefore = await rect('#dock .dock-pane[data-active="browser"]');
    const chBefore = await rect('#dock .dock-pane[data-active="chat"]');
    assert.ok(brBefore.l > chBefore.l, "Browser starts on the right of Chat");
    const dragStart = await ev(`(() => {
      const t = document.querySelector(".br-tabs");
      const r = t.getBoundingClientRect();
      return { x: Math.round(r.right - 14), y: Math.round(r.top + r.height / 2) };
    })()`);
    const dropAt = { x: Math.round(chBefore.l + 40), y: Math.round(chBefore.t + chBefore.h / 2) };
    await page.hoverAt(dragStart.x, dragStart.y);
    await page.mouse("mousePressed", dragStart.x, dragStart.y);
    await page.mouse("mouseMoved", dragStart.x - 16, dragStart.y);
    await page.mouse("mouseMoved", dropAt.x, dropAt.y);
    assert.equal(await ev(`document.body.classList.contains("dock-dragging")`), true, "dragging empty Browser top bar starts HMD FlexLayout pane drag");
    await page.mouse("mouseReleased", dropAt.x, dropAt.y, { buttons: 0 });
    await sleep(220);

    const brAfter = await rect('#dock .dock-pane[data-active="browser"]');
    const chAfter = await rect('#dock .dock-pane[data-active="chat"]');
    assert.ok(brAfter.l < chAfter.l, `Browser moved to the LEFT of Chat by dragging its top bar (browser.l=${brAfter.l}, chat.l=${chAfter.l})`);

    // 4. Drag Address strip grip straight down below the top row -> arranges classic 2-row layout (Tabs full row 1, Address full row 2 below)!
    const addrRow = await rect(".br-bar");
    const addrGrip = { l: addrRow.l + 7, t: addrRow.t + 4, w: 4, h: addrRow.h - 8 }; // v2.3: empty leading Address space
    const sh = await rect(".br-shell");
    await page.hoverAt(addrGrip.l + addrGrip.w / 2, addrGrip.t + addrGrip.h / 2);
    await page.mouse("mousePressed", addrGrip.l + addrGrip.w / 2, addrGrip.t + addrGrip.h / 2);
    await page.mouse("mouseMoved", sh.l + sh.w / 2, sh.t + 62);
    const dropText = await ev(`document.querySelector(".br-dock-drop")?.textContent || ""`);
    assert.match(dropText, /Below Tabs \(2 rows\)/, `2-row drop preview shown (${dropText})`);
    await page.mouse("mouseReleased", sh.l + sh.w / 2, sh.t + 62, { buttons: 0 });
    await sleep(160);

    assert.equal(await ev(`window.__hmd.browserPanel.barLayout.stacked`), true, "stacked 2-row enabled");
    assert.equal(await ev(`window.__hmd.browserPanel.barLayout.stackOrder`), "tabs-first", "Tabs on row 1, Address on row 2");
    const tr2 = await rect(".br-tabs");
    const ar2 = await rect(".br-bar");
    assert.ok(ar2.t >= tr2.b - 1, `Address row (${ar2.t}) sits directly below Tabs row (${tr2.b})`);
    assert.ok(Math.abs(tr2.w - ar2.w) <= 4 && tr2.w >= sh.w - 6, `both rows span full width (${tr2.w} vs ${ar2.w} in ${sh.w})`);

    // Drag Address strip grip back into middle band to return to 1-row 50/50
    const addrRow2 = await rect(".br-bar");
    const addrGrip2 = { l: addrRow2.l + 7, t: addrRow2.t + 4, w: 4, h: addrRow2.h - 8 };
    await page.hoverAt(addrGrip2.l + addrGrip2.w / 2, addrGrip2.t + addrGrip2.h / 2);
    await page.mouse("mousePressed", addrGrip2.l + addrGrip2.w / 2, addrGrip2.t + addrGrip2.h / 2);
    await page.mouse("mouseMoved", sh.l + sh.w * 0.65, sh.t + 36);
    await page.mouse("mouseReleased", sh.l + sh.w * 0.65, sh.t + 36, { buttons: 0 });
    await sleep(160);
    assert.equal(await ev(`window.__hmd.browserPanel.barLayout.stacked`), false, "dragged back to 1-row side-by-side");
    assert.deepEqual(page.errors, []);
  });
});
