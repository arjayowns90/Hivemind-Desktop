// v1.3.15 Browser New Tab / Home page (web/browser_home.js): pure helpers, a fake-DOM run of the component
// (search submit -> go(), Speed Dial add / edit / remove persistence, Recent sites tracking, clock interval lifecycle),
// panel wiring (same go() as the address bar, live-picture toggle + privacy note kept) and the GPU CSS guard.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  normalizeShortcutUrl, shortDomain, monogram, monogramHue, greetingFor, isLocalUrl,
  readShortcuts, writeShortcuts, upsertShortcut, removeShortcut, addRecent, readRecent,
  DEFAULT_SHORTCUTS, DEV_SERVERS, RECENT_CAP, HOME_SHORTCUTS_KEY, HOME_RECENT_KEY,
  homeMarkup, createBrowserHome,
} from "../web/browser_home.js";
import { QUICK_LAUNCH } from "../web/browser_panel.js";

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
function memStore(init = {}) {
  const m = new Map(Object.entries(init));
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), m };
}

/** Smallest DOM the home page needs (no browser): one stub per selector, listeners captured by type. */
function fakeHome(opts = {}) {
  const nodes = new Map(); const on = new Map();
  const node = (sel) => {
    if (!nodes.has(sel)) {
      const n = { sel, innerHTML: "", textContent: "", hidden: sel === ".bh-recent" || sel === ".bh-modal", placeholder: "", value: "",
        listeners: {}, addEventListener(t, fn) { this.listeners[t] = fn; }, querySelectorAll: () => [], focus() {} };
      if (sel === ".bh-dialog") n.elements = { title: { value: "", focus() {} }, url: { value: "", focus() {} } };
      nodes.set(sel, n);
    }
    return nodes.get(sel);
  };
  const el = { querySelector: node, contains: () => true, addEventListener(t, fn) { on.set(t, fn); } };
  const calls = []; const timers = { set: 0, cleared: 0 };
  const storage = opts.storage || memStore();
  const home = createBrowserHome(el, { esc, storage, go: (v, o) => calls.push([v, o]), now: () => new Date(2026, 11, 17, 9, 5),
    setIntervalImpl: () => { timers.set += 1; return 42; }, clearIntervalImpl: () => { timers.cleared += 1; } });
  const click = (bh, id) => on.get("click")({ target: { closest: (s) => (s === "[data-bh]" ? { dataset: { bh, id } } : null) } });
  const submitDialog = (title, url) => { const d = node(".bh-dialog"); d.elements.title.value = title; d.elements.url.value = url; d.listeners.submit({ preventDefault() {} }); };
  return { home, node, calls, timers, storage, click, submitDialog };
}

describe("v1.3.15 browser home: pure helpers", () => {
  test("shortcut URLs normalise like a browser and refuse junk", () => {
    assert.equal(normalizeShortcutUrl("github.com"), "https://github.com");
    assert.equal(normalizeShortcutUrl("example.com/docs"), "https://example.com/docs");
    assert.equal(normalizeShortcutUrl("localhost:5173"), "http://localhost:5173");
    assert.equal(normalizeShortcutUrl("http://127.0.0.1:8080/app"), "http://127.0.0.1:8080/app");
    for (const bad of ["", "hello world", "javascript:alert(1)", "file:///C:/x", "https://u:p@site.com", "notadomain"]) assert.equal(normalizeShortcutUrl(bad), "", bad);
  });
  test("domain, monogram, hue, greeting, local detection", () => {
    assert.equal(shortDomain("https://www.youtube.com/watch?v=1"), "youtube.com");
    assert.equal(monogram("GitHub", "https://github.com"), "G");
    assert.equal(monogram("", "http://localhost:3000"), "L");
    assert.equal(monogramHue("https://example.com"), monogramHue("https://www.example.com/docs"), "stable per domain");
    assert.equal(greetingFor(new Date(2026, 0, 1, 8)), "Good morning");
    assert.equal(greetingFor(new Date(2026, 0, 1, 14)), "Good afternoon");
    assert.equal(greetingFor(new Date(2026, 0, 1, 21)), "Good evening");
    assert.equal(isLocalUrl("http://localhost:1420"), true); assert.equal(isLocalUrl("https://github.com"), false);
  });
  test("defaults seed once; an emptied grid stays empty; upsert / remove rules", () => {
    const s = memStore();
    assert.deepEqual(readShortcuts(s).map((x) => x.title), DEFAULT_SHORTCUTS.map((x) => x.title));
    assert.ok(readShortcuts(s).some((x) => x.url === "https://www.youtube.com") && readShortcuts(s).some((x) => x.url === "https://github.com"));
    writeShortcuts(s, []); assert.deepEqual(readShortcuts(s), []);
    s.setItem(HOME_SHORTCUTS_KEY, "{broken"); assert.equal(readShortcuts(s).length, DEFAULT_SHORTCUTS.length, "corrupt data falls back to defaults");
    let list = upsertShortcut([], { title: "", url: "news.ycombinator.com" }, () => "a");
    assert.deepEqual(list, [{ id: "a", title: "news.ycombinator.com", url: "https://news.ycombinator.com" }]);
    assert.throws(() => upsertShortcut(list, { url: "https://news.ycombinator.com" }), /already/);
    assert.throws(() => upsertShortcut(list, { url: "not a url" }), /web address/);
    list = upsertShortcut(list, { id: "a", title: "HN", url: "news.ycombinator.com" });
    assert.equal(list[0].title, "HN"); assert.equal(list.length, 1);
    assert.deepEqual(removeShortcut(list, "a"), []);
  });
  test("recent sites: newest first, one per origin, capped, private and non-web skipped", () => {
    let r = [];
    r = addRecent(r, { url: "https://docs.example.com/a", title: "A" }, 1);
    r = addRecent(r, { url: "https://example.com/", title: "E" }, 2);
    r = addRecent(r, { url: "https://docs.example.com/b", title: "B" }, 3);
    assert.deepEqual(r.map((x) => x.title), ["B", "E"]);
    assert.equal(addRecent(r, { url: "https://secret.com", isPrivate: true }), r);
    assert.equal(addRecent(r, { url: "about:blank" }), r);
    for (let i = 0; i < 20; i += 1) r = addRecent(r, { url: `https://s${i}.com` }, 10 + i);
    assert.equal(r.length, RECENT_CAP); assert.equal(r[0].url, "https://s19.com");
  });
});

describe("v1.3.15 browser home: component (fake DOM)", () => {
  test("renders Speed Dial cards with + Add shortcut, monogram tiles and data-br-go links", () => {
    const { node } = fakeHome();
    const grid = node(".bh-grid").innerHTML;
    for (const s of DEFAULT_SHORTCUTS) { assert.ok(grid.includes(`data-br-go="${s.url}"`), s.url); assert.ok(grid.includes(`>${s.title}<`), s.title); }
    assert.match(grid, /data-bh="add"[^>]*>.*Add shortcut/s);
    assert.match(grid, /data-bh="edit"/); assert.match(grid, /data-bh="remove"/);
    assert.match(grid, /class="bh-mono">G</); assert.match(grid, /\/api\/browser\/favicon\?url=https%3A%2F%2Fgithub.com%2Ffavicon.ico/);
    assert.equal(node(".bh-recent").hidden, true, "Recent hidden while empty");
    assert.equal(node(".bh-greet").textContent, "Good morning"); assert.ok(node(".bh-time").textContent.length >= 4);
  });
  test("home search submits through go() (Enter and Ctrl+Enter), blank does nothing", () => {
    const { node, calls } = fakeHome();
    const q = node(".bh-q");
    q.value = "  rust borrow checker "; node(".bh-search").listeners.submit({ preventDefault() {} });
    assert.deepEqual(calls[0], ["rust borrow checker", undefined]); assert.equal(q.value, "");
    q.value = "example"; q.listeners.keydown({ key: "Enter", ctrlKey: true, preventDefault() {} });
    assert.deepEqual(calls[1], ["example", { ctrlEnter: true }]);
    q.value = "   "; q.listeners.keydown({ key: "Enter", preventDefault() {} }); assert.equal(calls.length, 2);
  });
  test("add / edit / remove shortcuts persist across a reload", () => {
    const storage = memStore();
    const a = fakeHome({ storage });
    a.click("add"); assert.equal(a.node(".bh-modal").hidden, false, "inline dialog opens inside the page");
    a.submitDialog("Dev docs", "localhost:1420/docs");
    assert.equal(a.node(".bh-modal").hidden, true);
    const added = a.home.shortcuts.at(-1); assert.equal(added.url, "http://localhost:1420/docs");
    assert.ok(!a.node(".bh-grid").innerHTML.includes("favicon?url=http%3A%2F%2Flocalhost"), "local sites use the monogram, no proxy call");
    a.click("add"); a.submitDialog("x", "not a url");
    assert.equal(a.node(".bh-modal").hidden, false); assert.equal(a.node(".bh-err").hidden, false);
    a.click("cancel"); assert.equal(a.node(".bh-modal").hidden, true);
    a.click("edit", added.id); a.submitDialog("Tauri docs", "localhost:1420/docs");
    a.click("remove", "d-reddit");
    const b = fakeHome({ storage });
    assert.equal(b.home.shortcuts.at(-1).title, "Tauri docs");
    assert.ok(!b.home.shortcuts.some((s) => s.id === "d-reddit"));
    assert.ok(JSON.parse(storage.getItem(HOME_SHORTCUTS_KEY)).length === DEFAULT_SHORTCUTS.length);
  });
  test("recent sites track visits, dedupe, hide on private tabs, clear, and persist", () => {
    const storage = memStore();
    const a = fakeHome({ storage });
    a.home.recordVisit({ url: "https://docs.example.com/x", title: "Docs X" });
    a.home.recordVisit({ url: "https://docs.example.com/y", title: "Docs Y" });
    a.home.recordVisit({ url: "https://incognito.example", title: "P", isPrivate: true });
    assert.equal(a.home.recent.length, 1); assert.equal(a.node(".bh-recent").hidden, false);
    assert.match(a.node(".bh-recent-row").innerHTML, /data-br-go="https:\/\/docs\.example\.com\/y"/);
    assert.equal(readRecent(storage).length, 1);
    a.home.sync({ private: true }); assert.equal(a.node(".bh-recent").hidden, true, "never shown on a private tab");
    a.home.sync({ private: false }); assert.equal(a.node(".bh-recent").hidden, false);
    assert.equal(fakeHome({ storage }).home.recent[0].title, "Docs Y", "persisted");
    a.click("clear-recent"); assert.equal(a.node(".bh-recent").hidden, true); assert.equal(storage.getItem(HOME_RECENT_KEY), null);
  });
  test("one clock interval runs only while visible; hiding clears it and closes the dialog", () => {
    const { home, timers, node, click } = fakeHome();
    assert.equal(timers.set, 0, "no timer before the page is on screen");
    home.sync({ visible: true, engineLabel: "DuckDuckGo" }); home.sync({ visible: true });
    assert.equal(timers.set, 1); assert.equal(home.running, true);
    assert.equal(node(".bh-q").placeholder, "Search DuckDuckGo or type a URL…", "placeholder follows the search engine setting");
    click("add"); home.sync({ visible: false });
    assert.equal(timers.cleared, 1); assert.equal(home.running, false); assert.equal(node(".bh-modal").hidden, true);
    home.sync({ visible: true }); home.destroy(); assert.equal(timers.set, 2); assert.equal(timers.cleared, 2);
  });
});

describe("v1.3.15 browser home: panel wiring + markup + GPU CSS guard", () => {
  const panel = read("web/browser_panel.js");
  test("markup keeps every panel hook (idle, sub, resume, live-picture toggle, note, dev chips)", () => {
    const html = homeMarkup({ esc, globe: "<svg></svg>", nativeToggle: true });
    for (const must of ['class="br-idle-sub"', 'class="br-resume" data-br="resume" hidden', 'class="br-mode" data-br="mode"', 'class="br-note"', "isolated profile",
      'placeholder="Search Google or type a URL…"', 'class="bh-modal" hidden', 'data-bh="clear-recent"']) assert.ok(html.includes(must), must);
    assert.ok(!homeMarkup({ esc, globe: "", nativeToggle: false }).includes('data-br="mode"'), "no live-picture toggle outside the desktop app");
    for (const u of DEV_SERVERS) assert.ok(html.includes(`class="br-chip bh-dev-pill" data-br-go="${u}"`), u);
    assert.deepEqual([...DEV_SERVERS], ["localhost:3000", "localhost:5173", "localhost:8080", "localhost:1420"]);
    assert.equal(QUICK_LAUNCH, DEV_SERVERS);
    assert.ok(!/<(?:iframe|dialog)\b|window\.open\(/.test(read("web/browser_home.js")), "no native popups / new surfaces");
  });
  test("panel mounts the home inside .br-idle, navigates through the address bar's go(), and keeps the toggle + privacy note", () => {
    assert.match(panel, /<div class="br-idle">\$\{homeMarkup\(\{ esc, globe: GLOBE, nativeToggle: Boolean\(native\) \}\)\}<\/div>/);
    assert.match(panel, /createBrowserHome\(idle, \{ esc, withToken, go: \(v, o\) => go\(v, o\) \}\)/);
    assert.match(panel, /idle\.hidden = st\.running;\n\s*syncHome\(\);/);
    assert.match(panel, /active = Boolean\(on\);\n\s*syncHome\(\);/);
    assert.match(panel, /function recordVisit\(v\) \{ data\.recordVisit\(v\); home\.recordVisit\(v\); \}/);
    assert.ok(!/[^.]data\.recordVisit\(\{/.test(panel), "every visit goes through recordVisit() so Recent stays in step with History");
    assert.match(panel, /btn\("mode"\)\.textContent = nat \? "Show pages as a live picture instead" : "Use the full page view"/);
    assert.match(panel, /if \(k === "mode"\) \{ switchMode\(!usesNative\(\)\); return; \}/);
    assert.ok(panel.includes("Your sign-ins here stay in their own profile, apart from your everyday browser. AI models only see a page when you send it with To Chat or Annotate."));
    assert.match(panel, /const chip = e\.target\.closest\("\[data-br-go\]"\); if \(chip\) \{ urlInput\.value = chip\.dataset\.brGo; go\(chip\.dataset\.brGo\); return; \}/);
  });
  test("home CSS: no backdrop-filter / will-change / endless animation, 980px column, max 6 columns", () => {
    const css = read("web/styles.css");
    const a = css.indexOf("/* v1.3.15 Browser New Tab / Home page"); const b = css.indexOf("@media (prefers-reduced-motion: reduce) { .bh-card", a);
    assert.ok(a > 0 && b > a); const block = css.slice(a, b).replace(/\/\*[\s\S]*?\*\//g, "");
    assert.doesNotMatch(block, /backdrop-filter|will-change|animation\s*:|filter\s*:/);
    assert.match(block, /\.bh-wrap \{ max-width: 980px;/);
    assert.match(block, /repeat\(6, 1fr\)/);
    for (const m of block.matchAll(/transition:\s*([^;]+);/g)) for (const part of m[1].split(",")) assert.match(part.trim(), /^(?:border-color|background-color|transform|opacity) /, part);
  });
});
