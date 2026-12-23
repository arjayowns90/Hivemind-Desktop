// v1.3.0 Wave 3: Full Chrome Browser Parity, Browser Security Lock-Down & Stability regression tests.
// 100% headless / window-free / offline: never launches live GUI desktop windows or touches real user data folders.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  createBrowserStore, parseBookmarksImport, normalizeBrowserSettings, DEFAULT_BROWSER_SETTINGS,
} from "../server/browser_store.mjs";
import { startServer } from "../server/index.mjs";
import {
  URL_MAX, SEARCH_ENGINES, searchUrl, resolveAddressInput, rankOmniboxSuggestions,
} from "../web/address_bar.js";
import * as T from "../web/browser_tabs.js";
import { stripItems } from "../web/browser_strip.js";
import { createNativeView } from "../web/native_view.js";
import { groupHistoryByDay } from "../web/browser_data.js";
import { buildKeymap, defaultKeybinds } from "../web/keybinds.js";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8").replace(/\r\n/g, "\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-brp130-"));
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ } });
let tmpSeq = 0;
const tmp = (n) => { const d = path.join(tmpRoot, `${n}-${++tmpSeq}`); fs.mkdirSync(d, { recursive: true }); return d; };

const quietServerOpts = (root, extra = {}) => ({
  port: 0,
  dataDir: path.join(root, "data"),
  swarmStatePath: path.join(root, "swarm.json"),
  homeDir: path.join(root, "home"),
  startScheduler: false,
  liveSyncOptions: false,
  workTimerOptions: false,
  discover: async () => ({ clis: {}, local: {}, providers: {} }),
  agyRunner: async () => ({ ok: false, providers: {}, buckets: {} }),
  telemetryPaths: Object.fromEntries(["claudeRl", "fableRl", "codexRl", "codexSessions", "ownClaudeRl", "ownFableRl"].map((k) => [k, path.join(root, "no-tel", k)])),
  hardwareOptions: { probe: async () => ({}), freemem: () => 32 * 1024 ** 3, gpuLiveProbe: async () => null },
  openLocal: async () => ({ ok: true }),
  ...extra,
});

// ====================================================================================== 1. Browser Store + REST API
describe("Wave 3: server/browser_store.mjs & /api/browser-data/*", () => {
  test("History, Bookmarks, Downloads, Settings persistence & private-tab zero-leak invariant", () => {
    const dir = tmp("store");
    const store = createBrowserStore({ dataDir: dir });

    // Private visits and downloads NEVER write to disk
    assert.equal(store.recordHistory({ url: "https://secret.example/page", title: "Secret" }, { isPrivate: true }), null);
    assert.equal(store.recordHistory({ url: "https://secret.example/page", title: "Secret", private: true }), null);
    assert.equal(store.recordDownload({ name: "secret.pdf", url: "https://secret.example/a.pdf" }, { isPrivate: true }), null);
    assert.equal(store.getHistory().items.length, 0);
    assert.equal(store.getDownloads().items.length, 0);

    // Normal history + search + single delete + range clear
    const now = Date.now();
    const h1 = store.recordHistory({ url: "https://docs.example/rust", title: "Rust Book", visitedAt: now - 7_200_000 });
    const h2 = store.recordHistory({ url: "https://news.example/ai", title: "AI News", visitedAt: now - 10_000 });
    assert.equal(store.getHistory().items.length, 2);
    assert.equal(store.getHistory({ q: "rust" }).items.length, 1);
    assert.equal(store.getHistory({ q: "rust" }).items[0].id, h1.id);
    store.deleteHistory({ sinceMs: now - 60_000 });
    assert.deepEqual(store.getHistory().items.map((x) => x.id), [h1.id]);
    store.deleteHistory({ id: h1.id });
    assert.equal(store.getHistory().items.length, 0);
    assert.ok(h2.id);

    // Bookmarks CRUD + folders
    const b1 = store.addBookmark({ title: "Docs", url: "https://docs.example/", folder: "Work" });
    const b2 = store.addBookmark({ title: "Home", url: "https://home.example/", folder: "" });
    assert.equal(store.getBookmarks().bookmarks.length, 2);
    assert.deepEqual(store.getBookmarks().folders, ["Work"]);
    store.updateBookmark(b1.id, { title: "Updated Docs", folder: "Dev/Docs" });
    assert.equal(store.getBookmarks().bookmarks.find((x) => x.id === b1.id).folder, "Dev/Docs");
    assert.throws(() => store.addBookmark({ title: "Evil", url: "javascript:alert(1)" }), /http/);
    store.deleteBookmark(b2.id);
    assert.equal(store.getBookmarks().bookmarks.length, 1);

    // Downloads upsert + clear
    store.recordDownload({ id: "dl-1", name: "report.pdf", url: "https://docs.example/r.pdf", state: "started", totalBytes: 1000 });
    store.recordDownload({ id: "dl-1", name: "report.pdf", state: "done", receivedBytes: 1000, totalBytes: 1000 });
    assert.equal(store.getDownloads().items.length, 1);
    assert.equal(store.getDownloads().items[0].state, "done");

    // Settings validation & persistence across reopen
    assert.throws(() => normalizeBrowserSettings({ customSearchUrl: "https://example.com/no-placeholder" }), /%s/);
    assert.throws(() => normalizeBrowserSettings({ homepage: "file:///C:/Windows/win.ini" }), /http/);
    store.updateSettings({
      settings: { searchEngine: "duckduckgo", showBookmarksBar: true, trackingPrevention: "strict", popupPolicy: "block", askDownloadConfirm: true },
      siteZoom: { "docs.example": 1.25 },
      sitePermissions: { "https://docs.example": { notifications: "deny", camera: "allow" } },
    });
    const reopened = createBrowserStore({ dataDir: dir });
    assert.equal(reopened.getSettings().settings.searchEngine, "duckduckgo");
    assert.equal(reopened.getSettings().settings.trackingPrevention, "strict");
    assert.equal(reopened.getSettings().siteZoom["docs.example"], 1.25);
    assert.deepEqual(reopened.getSettings().sitePermissions["https://docs.example"], { notifications: "deny", camera: "allow" });
    assert.equal(reopened.getBookmarks().bookmarks.length, 1);
  });

  test("parseBookmarksImport supports BOTH Netscape HTML and Chrome/Edge JSON (rejecting unsafe schemes)", () => {
    const html = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
      <DL><p>
        <DT><H3>Bookmarks Bar</H3>
        <DL><p>
          <DT><A HREF="https://alpha.example/?a=1&amp;b=2">Alpha &amp; Co</A>
          <DT><A HREF="javascript:alert(1)">XSS</A>
          <DT><H3>Engineering</H3>
          <DL><p>
            <DT><A HREF="https://beta.example/docs">Beta Docs</A>
          </DL><p>
        </DL><p>
      </DL><p>`;
    const fromHtml = parseBookmarksImport(html);
    assert.equal(fromHtml.length, 2);
    assert.deepEqual(fromHtml.map((b) => [b.title, b.url, b.folder]), [
      ["Alpha & Co", "https://alpha.example/?a=1&b=2", ""],
      ["Beta Docs", "https://beta.example/docs", "Engineering"],
    ]);

    const chromeJson = JSON.stringify({
      roots: {
        bookmark_bar: {
          type: "folder", name: "Bookmarks bar",
          children: [
            { type: "url", name: "Gamma", url: "https://gamma.example/" },
            { type: "url", name: "Bad", url: "file:///C:/secret.txt" },
            { type: "folder", name: "Tools", children: [{ type: "url", name: "Delta", url: "https://delta.example/app" }] },
          ],
        },
      },
    });
    const fromJson = parseBookmarksImport(chromeJson);
    assert.equal(fromJson.length, 2);
    assert.deepEqual(fromJson.map((b) => [b.title, b.url, b.folder]), [
      ["Gamma", "https://gamma.example/", ""],
      ["Delta", "https://delta.example/app", "Tools"],
    ]);

    // Deduplication on repeated import
    const store = createBrowserStore({ dataDir: tmp("bm-imp") });
    const r1 = store.importBookmarks(chromeJson);
    const r2 = store.importBookmarks(chromeJson);
    assert.equal(r1.added, 2);
    assert.equal(r2.added, 0);
    assert.equal(r2.skipped, 2);
  });

  test("REST /api/browser-data/* enforces Wave 1 Origin/Auth wall and safe downloads/open", async (t) => {
    const root = tmp("rest");
    const launched = [];
    const app = await startServer(quietServerOpts(root, { requireAuth: true, openLocal: async (cmd) => { launched.push(cmd); return { ok: true }; } }));
    t.after(() => app.close());
    const auth = { "x-hivemind-token": app.accessToken, "content-type": "application/json" };

    // Cross-origin blocked by Wave 1 Origin wall
    const evil = await fetch(`${app.url}/api/browser-data/history`, { headers: { ...auth, origin: "https://evil.example" } });
    assert.equal(evil.status, 403);
    // Unauthenticated blocked
    const unauth = await fetch(`${app.url}/api/browser-data/settings`);
    assert.equal(unauth.status, 401);

    // Normal history + private skip
    await fetch(`${app.url}/api/browser-data/history`, { method: "POST", headers: auth, body: JSON.stringify({ url: "https://ok.example/1", title: "OK" }) });
    await fetch(`${app.url}/api/browser-data/history`, { method: "POST", headers: auth, body: JSON.stringify({ url: "https://priv.example/2", title: "Private", private: true }) });
    const h = await (await fetch(`${app.url}/api/browser-data/history`, { headers: auth })).json();
    assert.equal(h.items.length, 1);
    assert.equal(h.items[0].url, "https://ok.example/1");

    // Downloads open: .exe rejected (403), reveal allowed, safe .txt allowed
    const dlDir = tmp("dls");
    const exePath = path.join(dlDir, "installer.exe");
    const txtPath = path.join(dlDir, "readme.txt");
    fs.writeFileSync(exePath, "MZ");
    fs.writeFileSync(txtPath, "hello");
    const blockExe = await fetch(`${app.url}/api/browser-data/downloads/open`, { method: "POST", headers: auth, body: JSON.stringify({ path: exePath, mode: "open" }) });
    assert.equal(blockExe.status, 403);
    const revExe = await fetch(`${app.url}/api/browser-data/downloads/open`, { method: "POST", headers: auth, body: JSON.stringify({ path: exePath, mode: "reveal" }) });
    assert.equal(revExe.status, 200);
    const openTxt = await fetch(`${app.url}/api/browser-data/downloads/open`, { method: "POST", headers: auth, body: JSON.stringify({ path: txtPath, mode: "open" }) });
    assert.equal(openTxt.status, 200);
    assert.equal(launched.length, 2);

    // Settings PATCH
    const s = await (await fetch(`${app.url}/api/browser-data/settings`, { method: "PATCH", headers: auth, body: JSON.stringify({ settings: { searchEngine: "brave", showBookmarksBar: true } }) })).json();
    assert.equal(s.settings.searchEngine, "brave");
    assert.equal(s.settings.showBookmarksBar, true);
  });
});

// ====================================================================================== 2. Address Bar & Omnibox
describe("Wave 3: address_bar.js multi-search-engine, 8192 URL cap & Omnibox ranking", () => {
  test("multi-search-engine resolution + custom %s + 8192-char URL cap", () => {
    assert.equal(URL_MAX, 8192);
    assert.equal(Object.keys(SEARCH_ENGINES).length, 5);
    assert.equal(searchUrl("rust lang", { searchEngine: "duckduckgo" }), "https://duckduckgo.com/?q=rust%20lang");
    assert.equal(searchUrl("rust lang", { searchEngine: "bing" }), "https://www.bing.com/search?q=rust%20lang");
    assert.equal(searchUrl("rust lang", { searchEngine: "brave" }), "https://search.brave.com/search?q=rust%20lang");
    assert.equal(searchUrl("rust lang", { searchEngine: "perplexity" }), "https://www.perplexity.ai/search?q=rust%20lang");
    assert.equal(searchUrl("rust lang", { searchEngine: "custom", customSearchUrl: "https://kagi.com/search?q=%s" }), "https://kagi.com/search?q=rust%20lang");
    assert.equal(resolveAddressInput("how to code", { searchEngine: "duckduckgo" }).url, "https://duckduckgo.com/?q=how%20to%20code");

    const okLong = `https://example.com/${"a".repeat(5000)}`;
    assert.equal(resolveAddressInput(okLong).url, okLong);
    assert.throws(() => resolveAddressInput(`https://example.com/${"a".repeat(8200)}`), /8192/);
  });

  test("rankOmniboxSuggestions prioritizes Open Tabs > Bookmarks > History and excludes private tabs", () => {
    const out = rankOmniboxSuggestions("docs", {
      activeTabId: "t1",
      tabs: [
        { id: "t1", url: "https://docs.active.example/", title: "Active Docs", private: false },
        { id: "t2", url: "https://docs.open.example/", title: "Open Docs", private: false },
        { id: "t3", url: "https://docs.secret.example/", title: "Secret Docs", private: true },
      ],
      bookmarks: [
        { id: "b1", url: "https://docs.bookmarked.example/", title: "Docs Guide", folder: "Dev" },
      ],
      history: [
        { id: "h1", url: "https://docs.history.example/", title: "Docs Archive", visitCount: 3 },
        { id: "h2", url: "https://docs.open.example/", title: "Open Docs", visitCount: 10 }, // deduped with open tab
      ],
    });
    assert.equal(out[0].kind, "tab");
    assert.equal(out[0].tabId, "t2");
    assert.equal(out[1].kind, "bookmark");
    assert.equal(out[2].kind, "history");
    assert.ok(!out.some((x) => x.url.includes("secret.example")), "private tab excluded");
    assert.equal(out.filter((x) => x.url.includes("docs.open.example")).length, 1, "deduplicated");
  });

  test("groupHistoryByDay splits Today, Yesterday, and Older", () => {
    const now = new Date(2026, 11, 15, 14, 0, 0).getTime();
    const g = groupHistoryByDay([
      { id: "1", visitedAt: now - 1000 },
      { id: "2", visitedAt: now - 26 * 3_600_000 },
      { id: "3", visitedAt: now - 5 * 86_400_000 },
    ], now);
    assert.deepEqual(g.map(([k]) => k), ["Today", "Yesterday", "Older"]);
  });
});

// ====================================================================================== 3. Tabs: Private, Sleeping, 60-cap, Zoom & Shortcuts
describe("Wave 3: browser_tabs.js private tabs, sleeping tabs, 60-tab cap & shortcuts", () => {
  test("soft cap is 60, live cap is 24, zoom clamps 0.25..5.0", () => {
    assert.equal(T.MAX_TABS, 60);
    assert.equal(T.MAX_LIVE_TABS, 24);
    let s = T.createTabsState();
    for (let i = 1; i < 65; i++) s = T.addTab(s, { url: `https://site${i}.example/` });
    assert.equal(s.tabs.length, 60);
    s = T.updateTab(s, "t1", { zoom: 0.25 }); assert.equal(T.tabById(s, "t1").zoom, 0.25);
    s = T.updateTab(s, "t1", { zoom: 5.0 }); assert.equal(T.tabById(s, "t1").zoom, 5.0);
    s = T.updateTab(s, "t1", { zoom: 0.1 }); assert.equal(T.tabById(s, "t1").zoom, 1);
    s = T.updateTab(s, "t1", { zoom: 6.0 }); assert.equal(T.tabById(s, "t1").zoom, 1);
  });

  test("private tabs never serialize to storage or closed-tab history", () => {
    let s = T.updateTab(T.createTabsState(), "t1", { url: "https://public.example/" });
    s = T.addTab(s, { url: "https://private.example/", private: true });
    assert.equal(T.activeTab(s).private, true);
    const json = T.serializeTabsState(s);
    assert.ok(!json.includes("private.example"), "private URL never persisted");
    const restored = T.normalizeTabsState(json);
    assert.equal(restored.tabs.length, 1);
    assert.equal(restored.activeId, "t1");
    // Closing a private tab never adds it to s.closed
    const afterClose = T.closeTab(s, "t2");
    assert.equal(afterClose.closed.length, 0);
    // Strip markup marks private and sleeping tabs cleanly
    const esc = (x) => String(x);
    const sleepingState = T.updateTab(s, "t1", { sleeping: true });
    const items = stripItems(sleepingState, { esc });
    assert.ok(items[0].cls.includes("sleeping"));
    assert.ok(items[1].cls.includes("private"));
  });

  test("pickLruEvictTab & pickIdleSleepTabs skip active, pinned, playingAudio, downloading and bee tabs", () => {
    let s = T.updateTab(T.createTabsState(), "t1", { url: "https://a.example/", lastActiveAt: 100 });
    s = T.addTab(s, { url: "https://b.example/", pinned: true, lastActiveAt: 50, activate: false });
    s = T.addTab(s, { url: "https://c.example/", lastActiveAt: 60, activate: false });
    s = T.updateTab(s, "t3", { playingAudio: true });
    s = T.addTab(s, { url: "https://d.example/", lastActiveAt: 70, activate: false }); // downloading
    s = T.addTab(s, { url: "https://e.example/", lastActiveAt: 80, activate: false }); // bee-owned
    s = T.addTab(s, { url: "https://f.example/", lastActiveAt: 90, activate: false }); // eligible oldest!
    s = T.addTab(s, { url: "https://g.example/", lastActiveAt: 200, activate: true }); // active
    const live = new Set(s.tabs.map((t) => t.id));
    const opts = { downloadingIds: new Set(["t4"]), beeTabIds: new Set(["t5"]) };
    assert.equal(T.pickLruEvictTab(s, live, opts), "t6");
    assert.deepEqual(T.pickIdleSleepTabs(s, live, { ...opts, now: 100 + T.SLEEP_IDLE_MS + 1000 }), ["t1", "t6"]);
  });

  test("all Wave 3 browser shortcuts map cleanly with zero conflicts against Hivemind defaults", () => {
    const mine = new Set(buildKeymap(defaultKeybinds()).keys.keys());
    assert.deepEqual(Object.keys(T.BROWSER_SHORTCUTS).filter((c) => mine.has(c)), []);
    for (const [combo, act] of [["Ctrl+H", "history"], ["Ctrl+D", "bookmark"], ["Ctrl+J", "downloads"], ["Ctrl+P", "print"], ["Ctrl+S", "save_page"], ["Ctrl+U", "view_source"], ["Ctrl+F", "find"], ["Ctrl+Shift+N", "new_private_tab"]]) {
      assert.equal(T.BROWSER_SHORTCUTS[combo], act);
    }
  });
});

// ====================================================================================== 4. Rust & Shell Security Lock-Down Audit
describe("Wave 3: Rust shell security lock-down & stability wiring", () => {
  const rs = read("src-tauri", "src", "native_browser.rs");
  const lib = read("src-tauri", "src", "lib.rs");
  const bld = read("src-tauri", "build.rs");
  const cap = JSON.parse(read("src-tauri", "capabilities", "default.json"));
  const css = read("web", "styles.css");

  test("tracked popups, sub-frame & sub-resource guards, single native download handler, zero capabilities leaked", () => {
    assert.match(rs, /const POPUP_PREFIX: &str = "browser-popup-";/);
    assert.match(rs, /NewWindowResponse::Create \{ window: pop_win \}/);
    assert.match(rs, /add_FrameNavigationStarting/);
    // v1.3.1 GPU design rules: the global "*" filter is banned; the sub-resource guard is narrowed to loopback + hmd_port
    assert.doesNotMatch(rs, /AddWebResourceRequestedFilter\(w!\("\*"\)/);
    assert.match(rs, /format!\("\*:\/\/127\.\*:\{port\}\/\*"\)/);
    assert.match(rs, /format!\("\*:\/\/localhost:\{port\}\/\*"\)/);
    assert.match(rs, /AddWebResourceRequestedFilter\(&HSTRING::from\(pat\.as_str\(\)\), COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL\)/);
    assert.match(rs, /add_WebResourceRequested/);
    assert.match(rs, /add_DownloadStarting/);
    assert.ok(!rs.includes(".on_download("), "single native download handler only — no Tauri .on_download");
    for (const w of cap.webviews) {
      assert.ok(!new RegExp(`^${w.replace("*", ".*")}$`).test("browser-popup-1"), `${w} must never match browser-popup-1`);
      assert.ok(!new RegExp(`^${w.replace("*", ".*")}$`).test("browser-tab-t1"), `${w} must never match browser-tab-t1`);
    }
  });

  test("all 5 new Tauri commands are registered, built, permitted, and gated by only_host", () => {
    for (const c of [
      "browser_native_download_action", "browser_native_clear_data", "browser_native_configure",
      "browser_native_save_page", "browser_native_view_source",
    ]) {
      assert.ok(lib.includes(`native_browser::${c}`), `lib.rs ${c}`);
      assert.ok(bld.includes(`"${c}"`), `build.rs ${c}`);
      assert.ok(cap.permissions.includes(`allow-${c.replace(/_/g, "-")}`), `cap ${c}`);
      const at = rs.indexOf(`fn ${c}(`);
      assert.ok(at > 0, c);
      assert.match(rs.slice(at, at + 420), /only_host\(&webview\)\?;/, `${c} checks only_host`);
    }
  });

  test("all 6 stability fixes wired: pre_fs_bounds, ScaleFactorChanged, YT theater grid, COM nav, TrySuspend, no overflow-x", () => {
    assert.match(rs, /pre_fs_bounds/);
    assert.match(lib, /ScaleFactorChanged[\s\S]{0,80}notify_scale_changed/);
    assert.match(rs, /window === window\.top/);
    assert.match(rs, /var\(--ytd-masthead-height, 56px\)/);
    assert.match(rs, /ytd-watch-grid/);
    assert.match(rs, /yt-navigate-finish/);
    assert.match(rs, /core\.GoBack\(\)/);
    assert.match(rs, /core\.GoForward\(\)/);
    assert.match(rs, /core\.Stop\(\)/);
    assert.match(rs, /add_IsMutedChanged/);
    assert.match(rs, /TrySuspend/);
    assert.match(rs, /ShowPrintUI/);
    assert.match(rs, /ClearBrowsingDataInTimeRange/);
    assert.match(rs, /add_ContextMenuRequested/);
    assert.match(rs, /add_PermissionRequested/);
    assert.match(read("web", "native_view.js"), /devicePixelRatio/);
    assert.match(read("web", "airspace.js"), /\.lens-pill/);
    assert.ok(!/overflow-x:\s*(auto|scroll)/.test(css), "no horizontal scrollbars in styles.css");
  });

  test("native_view.js respects obscured state on open (never flashes visible over a modal/menu)", async () => {
    const calls = [];
    const view = createNativeView({
      invoke: async (c, a = {}) => { calls.push([c.replace("browser_native_", ""), a]); return null; },
      measure: () => ({ x: 0, y: 0, width: 600, height: 400 }),
    });
    await view.setActive(true);
    await view.setObscured("modal", true);
    await view.switchTab("t1");
    await view.open("https://example.com/", "t1", { muted: true, private: true });
    const openCall = calls.find((c) => c[0] === "open");
    assert.equal(openCall[1].visible, false);
    assert.equal(openCall[1].muted, true);
    assert.equal(openCall[1].private, true);
    assert.equal(view.shown, false);
  });
});

// ====================================================================================== 5. Headless Chrome UI Parity Tests
const BROWSER = findBrowser();
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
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
    if (k === "open") { n.pages[a.tabId] = { url: a.url, private: Boolean(a.private) }; n.active = a.tabId; n.wanted = a.visible !== false; return null; }
    if (k === "switch") { n.active = a.tabId; const has = a.tabId in n.pages; if (!has) n.wanted = false; return has; }
    if (k === "close_tab") { delete n.pages[a.tabId]; if (n.active === a.tabId) { n.active = null; n.wanted = false; } return null; }
    if (k === "close") { n.pages = {}; n.active = null; n.wanted = false; return null; }
    if (k === "visible") { n.wanted = a.visible; return null; }
    if (k === "configure" || k === "clear_data" || k === "download_action") return true;
    if (k === "view_source") return "<!doctype html><html><body>Hello Source</body></html>";
    if (k === "save_page") return "From: <Saved by Blink>\\r\\nContent-Type: text/html\\r\\n\\r\\n<h1>Saved</h1>";
    if (k === "nav" && a.action === "focus_host") return null;
    if (!(n.active in n.pages)) throw "no page is open";
    if (k === "nav" && a.action === "go") n.pages[a.tabId ?? n.active].url = a.url;
    return k === "capture" ? ${JSON.stringify(PNG)} : null;
  } };
})()`;

describe("Wave 3: headless Chrome UI parity (mocked desktop shell)", { skip: BROWSER ? false : "no Chrome / Edge on this machine" }, () => {
  let demo; let page;
  const ev = (e) => page.evaluate(e);
  const ready = async () => { await sleep(400); await page.waitFor("document.readyState === 'complete' && !!window.__hmd && document.querySelectorAll('#dock .dock-pane').length > 0"); await sleep(400); };
  const click = (sel) => ev(`document.querySelector('${sel}').click(); true`);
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

  test("Bookmarks (Ctrl+D + Bar), History (Ctrl+H), and Omnibox stay in-flow beside the LIVE native page (v2.3 MNU-07)", async () => {
    await ev(`window.__hmd.browserPanel.open("https://docs.example/guide").then(() => true)`);
    await onScreen("t1");
    await ev(`__fire({ kind: "title", tabId: "t1", title: "Docs Guide" }); __fire({ kind: "done", tabId: "t1", ok: true }); true`);
    await sleep(150);

    // Bookmark via ••• overflow menu (Ctrl+D popover)
    await click('[data-br="more"]');
    await page.waitFor(`!document.querySelector(".br-more-pop").hidden`);
    await onScreen(null, "••• menu hides HWND");
    await click('[data-br="bookmark"]');
    await page.waitFor(`!document.querySelector(".br-pop").hidden`);
    await onScreen("t1", "bookmark popover is an in-flow row: the page stays live");
    assert.ok(await ev(`document.querySelector(".br-pop").parentElement.classList.contains("br-center")`), "bookmark popover lives in .br-center");
    await ev(`(() => { const f = document.querySelector(".br-bm-form"); f.title.value = "My Guide"; f.requestSubmit(); return true; })()`);
    await page.waitFor(`document.querySelector(".br-pop").hidden`);
    await onScreen("t1", "HWND returns after bookmark saved");
    assert.equal(await ev(`document.querySelector('[data-br="bookmark"] .br-mp-star').textContent`), "★");

    // Enable Bookmarks Bar in Settings drawer (via ••• menu) and verify chip appears
    await click('[data-br="more"]');
    await click('[data-br="settings"]');
    await page.waitFor(`!document.querySelector(".br-drawer").hidden`);
    await onScreen("t1", "settings drawer is an in-flow column: the page stays live");
    assert.ok(await ev(`document.querySelector(".br-drawer").parentElement.classList.contains("br-mid")`), "drawer lives in .br-mid beside the stage");
    await ev(`(() => { const f = document.querySelector(".br-set-form"); f.showBookmarksBar.checked = true; f.searchEngine.value = "duckduckgo"; f.requestSubmit(); return true; })()`);
    await sleep(150);
    assert.equal(await ev(`document.querySelector(".br-bbar").hidden`), false);
    assert.ok(await ev(`document.querySelector(".br-bbar").textContent.includes("My Guide")`));
    assert.ok(await ev(`window.__native.calls.some((c) => c[0] === "configure")`));
    await click('[data-brd="close-drawer"]');
    await onScreen("t1");

    // History drawer via Ctrl+H shortcut event
    await ev(`__fire({ kind: "shortcut", tabId: "t1", action: "history", combo: "Ctrl+H" }); true`);
    await page.waitFor(`!document.querySelector(".br-drawer").hidden && document.querySelector(".br-drawer h3").textContent === "History"`);
    await onScreen("t1", "history drawer keeps the page live");
    assert.ok(await ev(`document.querySelector(".br-drawer").textContent.includes("Docs Guide")`));
    await click('[data-brd="close-drawer"]');
    await onScreen("t1");

    // Omnibox autocomplete is an in-flow panel under the Address strip: the page shrinks, never freezes
    await ev(`(() => { const i = document.querySelector(".br-url"); i.focus(); i.value = "guide"; i.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
    await page.waitFor(`!document.querySelector(".br-omnibox").hidden`);
    await onScreen("t1", "omnibox keeps the page live");
    assert.ok(await ev(`getComputedStyle(document.querySelector(".br-omnibox")).position !== "absolute"`), "omnibox is in-flow");
    assert.ok(await ev(`document.querySelector(".br-omnibox").textContent.includes("My Guide")`));
    await ev(`document.querySelector(".br-url").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); document.querySelector(".br-url").blur(); true`);
    await page.waitFor(`document.querySelector(".br-omnibox").hidden`);
    await onScreen("t1");
  });

  test("Downloads drawer (Ctrl+J) with risky download confirm + Clear Browsing Data", async () => {
    await ev(`__fire({ kind: "download_confirm", tabId: "t1", id: "dl-99", name: "setup.exe", url: "https://dl.example/setup.exe", dangerous: true, totalBytes: 4096 }); true`);
    await page.waitFor(`!document.querySelector(".br-drawer").hidden && !!document.querySelector('[data-dl-confirm="dl-99"]')`);
    await onScreen("t1", "downloads drawer keeps the page live");
    await click('[data-dl-act="reject"][data-dl-id="dl-99"]');
    await sleep(100);
    assert.ok(await ev(`window.__native.calls.some((c) => c[0] === "download_action" && c[1].id === "dl-99" && c[1].action === "reject")`));

    // Clear Browsing Data calls browser_native_clear_data
    await click('[data-br="more"]');
    await click('[data-br="settings"]');
    await page.waitFor(`!!document.querySelector(".br-clear-form")`);
    await ev(`document.querySelector(".br-clear-form").requestSubmit(); true`);
    await sleep(150);
    assert.ok(await ev(`window.__native.calls.some((c) => c[0] === "clear_data")`));
    await click('[data-brd="close-drawer"]');
    await onScreen("t1");
  });

  test("Private tab (Ctrl+Shift+N) passes private:true and never leaks to history", async () => {
    await click('[data-br="more"]');
    await click('[data-br="private"]');
    await sleep(100);
    const privId = await ev(`window.__hmd.browserPanel.tabs.activeId`);
    assert.equal(await ev(`document.querySelector('[data-br-tab="${privId}"]').classList.contains("private")`), true);
    await ev(`window.__hmd.browserPanel.open("https://incognito.example/secret").then(() => true)`);
    await onScreen(privId);
    assert.equal(await ev(`window.__native.pages["${privId}"].private`), true);
    await ev(`__fire({ kind: "title", tabId: "${privId}", title: "Secret Page" }); __fire({ kind: "done", tabId: "${privId}", ok: true }); true`);
    await sleep(120);
    assert.equal(await ev(`window.__hmd.browserPanel.data.history.some((h) => h.url.includes("incognito.example"))`), false);
    assert.equal(await ev(`(localStorage.getItem("hmd_browser_tabs_v1") || "").includes("incognito.example")`), false);
  });

  test("Lens Zoom over the Browser stays native & live (v2.3); a whole-app lens still decouples with reason 'lens'; fullscreen exits on modal", async () => {
    await click('[data-br-tab="t1"]');
    await onScreen("t1");
    const altWheel = (x, y) => ev(`window.dispatchEvent(new KeyboardEvent("keydown", { key: "Alt", code: "AltLeft", altKey: true, bubbles: true, cancelable: true }));
      window.dispatchEvent(new WheelEvent("wheel", { altKey: true, deltaY: -120, clientX: ${x}, clientY: ${y}, bubbles: true, cancelable: true }));
      window.dispatchEvent(new KeyboardEvent("keyup", { key: "Alt", code: "AltLeft", bubbles: true, cancelable: true })); true`);

    // v2.3: Left Alt + wheel over the Browser pane drives the page's native optical zoom — the video never freezes
    const bar = await ev(`(() => { const r = document.querySelector("#view-browser .br-url").getBoundingClientRect(); return { x: Math.round(r.left + 6), y: Math.round(r.top + r.height / 2) }; })()`);
    await ev(`window.__native.calls.length = 0; true`);
    await altWheel(bar.x, bar.y);
    await sleep(120);
    assert.ok(await ev(`window.__native.calls.some(([k, a]) => k === "lens_zoom" && a.step === "in" && a.tabId === "t1")`), "native optical lens step sent");
    assert.equal(await ev(`window.__hmd.browserPanel.nativeState.reasons.includes("lens")`), false, "no 'lens' freeze reason over the Browser");
    assert.equal(await ev(`window.__native.onScreen`), "t1", "the page stays live while zooming over the Browser");
    assert.equal(await ev(`document.querySelector("#appRoot").style.transform`), "", "the host UI is not CSS-zoomed");

    // Whole-app lens from the top bar (no pane under the cursor) still needs the still picture
    const tb = await ev(`(() => { const r = document.querySelector("#btnSettings").getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
    await altWheel(tb.x, tb.y);
    await onScreen(null, "whole-app lens zoom hides HWND");
    assert.ok(await ev(`window.__hmd.browserPanel.nativeState.reasons.includes("lens")`));
    assert.equal(await ev(`document.querySelector(".br-still").hidden`), false, "still picture scales smoothly");
    // Reset lens zoom
    await ev(`window.dispatchEvent(new KeyboardEvent("keydown", { key: "0", code: "Digit0", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true })); true`);
    await onScreen("t1", "HWND returns when lens zoom resets");

    // Fullscreen + opening HMD modal exits fullscreen and hides HWND
    await ev(`__fire({ kind: "fullscreen", tabId: "t1", on: true }); true`);
    await sleep(100);
    assert.equal(await ev(`window.__hmd.browserPanel.nativeState.fullscreen`), true);
    // v2.6.1 (BRW-11): the reflow behind the video raises overlay reasons and changes the window's shape; neither may end fullscreen
    const layoutBefore = await ev(`window.__hmd.layout().active`); await ev(`window.__native.calls.length = 0; true`);
    await ev(`window.__hmd.browserPanel.setObscured("notice", true); true`); await page.viewport(900, 1400); await sleep(700);
    assert.equal(await ev(`window.__hmd.browserPanel.nativeState.fullscreen`), true); assert.equal(await ev(`window.__hmd.layout().active`), layoutBefore, "no layout switch behind a video");
    assert.deepEqual(await ev(`window.__native.calls.filter((c) => c[0] === "visible" && !c[1].visible || c[0] === "nav")`), [], "nothing hid the page or left fullscreen");
    await page.viewport(1440, 900); await ev(`window.__hmd.browserPanel.setObscured("notice", false); true`); await sleep(400);
    await click("#btnSettings");
    await onScreen(null, "modal hides HWND even while fullscreen");
    assert.equal(await ev(`window.__hmd.browserPanel.nativeState.fullscreen`), false, "fullscreen exited on modal");
    assert.ok(await ev(`window.__native.calls.some((c) => c[0] === "nav" && c[1].action === "exit_fullscreen")`));
    await ev(`window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); true`);
    await onScreen("t1");
    assert.deepEqual(page.errors, []);
  });
});
