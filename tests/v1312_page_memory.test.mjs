// v1.3.17 built-in Browser page memory: video second + scroll offset survive an app restart / discarded tab.
// Fast unit tests only: the pure tab model, the real page script (src-tauri/src/page_state_init.js) driven by a tiny
// fake DOM with a fake clock, and source wiring checks for the Rust bridge and the Browser panel.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as T from "../web/browser_tabs.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const PAGE_JS = read("src-tauri", "src", "page_state_init.js");
const YT = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
const YT_B = "https://www.youtube.com/watch?v=9bZkp7q19f0";

const withTab = (url) => T.updateTab(T.createTabsState(), "t1", { url });

describe("page memory model (web/browser_tabs.js)", () => {
  test("page keys: YouTube video id in every address form; time / tracking params and plain anchors never change the key", () => {
    for (const u of [YT, `${YT}&t=30s`, "https://youtu.be/dQw4w9WgXcQ?t=12", "https://m.youtube.com/watch?v=dQw4w9WgXcQ&pp=x", "https://www.youtube.com/shorts/dQw4w9WgXcQ", "https://music.youtube.com/watch?v=dQw4w9WgXcQ&list=L"]) {
      assert.equal(T.pageStateKey(u), "yt:dQw4w9WgXcQ", u);
    }
    assert.notEqual(T.pageStateKey(YT), T.pageStateKey(YT_B));
    assert.equal(T.pageStateKey("https://Example.com/a?b=1&t=40&utm_source=x#section"), "https://example.com/a?b=1");
    assert.equal(T.pageStateKey("https://mail.example.com/#/inbox"), "https://mail.example.com/#/inbox", "hash routes are pages");
    assert.notEqual(T.pageStateKey("https://example.com/list?start=0"), T.pageStateKey("https://example.com/list?start=20"), "real paging params stay");
    for (const bad of ["", "about:blank", "file:///C:/x", "javascript:alert(1)", null]) assert.equal(T.pageStateKey(bad), "");
  });

  test("media seconds: not-started, finished, ended and junk are not worth resuming", () => {
    assert.equal(T.mediaSecond({ t: 512.44, d: 900 }), 512.4);
    assert.equal(T.mediaSecond({ t: 0, d: 900 }), 0);
    assert.equal(T.mediaSecond({ t: 1.2, d: 900 }), 0);
    assert.equal(T.mediaSecond({ t: 897, d: 900 }), 0, "near the very end");
    assert.equal(T.mediaSecond({ t: 300, d: 900, ended: true }), 0);
    assert.equal(T.mediaSecond({ t: null }), 0);
    assert.equal(T.mediaSecond({ t: 120, d: null }), 120, "unknown duration still saves");
  });

  test("saves + restores a YouTube second and scroll offset, keyed by video id", () => {
    let s = withTab(YT);
    s = T.recordPageState(s, "t1", { url: YT, t: 512.4, d: 900, ended: false, sx: 0, sy: 640, mid: "dQw4w9WgXcQ" }, 1000);
    assert.deepEqual(s.tabs[0].pageState, { key: "yt:dQw4w9WgXcQ", t: 512.4, sx: 0, sy: 640, at: 1000 });
    assert.deepEqual(T.restorePlan(s.tabs[0].pageState, YT), { t: 512.4, sx: 0, sy: 640 });
    assert.equal(T.restorePlan(s.tabs[0].pageState, YT_B), null, "video B never gets video A's second");
  });

  test("a fresher saved second beats a stale &t= in the saved address", () => {
    let s = withTab(`${YT}&t=30`);
    s = T.recordPageState(s, "t1", { url: `${YT}&t=30`, t: 1500, d: 3600, sx: 0, sy: 0, mid: "dQw4w9WgXcQ" });
    assert.equal(T.restorePlan(s.tabs[0].pageState, `${YT}&t=30`).t, 1500);
    assert.equal(T.restorePlan(s.tabs[0].pageState, `${YT}&t=30s&pp=abc`).t, 1500);
  });

  test("SPA switch A -> B in one tab: B's player lagging on A (mid mismatch) never stamps A's second onto B", () => {
    let s = withTab(YT);
    s = T.recordPageState(s, "t1", { url: YT, t: 700, d: 900, sx: 0, sy: 0, mid: "dQw4w9WgXcQ" });
    s = T.updateTab(s, "t1", { url: YT_B });
    s = T.recordPageState(s, "t1", { url: YT_B, t: 705, d: 900, sx: 0, sy: 0, mid: "dQw4w9WgXcQ" }); // player still on A
    assert.equal(s.tabs[0].pageState, null, "B starts from nothing");
    s = T.recordPageState(s, "t1", { url: YT_B, t: 42, d: 300, sx: 0, sy: 0, mid: "9bZkp7q19f0" });
    assert.deepEqual([s.tabs[0].pageState.key, s.tabs[0].pageState.t], ["yt:9bZkp7q19f0", 42]);
  });

  test("unknown values (mid-restore / ad / loading) keep the saved ones of the same page; other sites are ignored", () => {
    let s = withTab(YT);
    s = T.recordPageState(s, "t1", { url: YT, t: 512, d: 900, sx: 0, sy: 800, mid: "" });
    const held = T.recordPageState(s, "t1", { url: YT, t: null, d: null, sx: null, sy: null, mid: "" });
    assert.equal(held, s, "nothing changes");
    const scrolled = T.recordPageState(s, "t1", { url: YT, t: null, sx: 0, sy: 0 });
    assert.deepEqual([scrolled.tabs[0].pageState.t, scrolled.tabs[0].pageState.sy], [512, 0], "scrolling back to the top is saved");
    assert.equal(T.recordPageState(s, "t1", { url: "https://evil.example/", t: 99, sx: 5, sy: 5 }), s);
    const done = T.recordPageState(s, "t1", { url: YT, t: 899, d: 900, sx: 0, sy: 0 });
    assert.equal(done.tabs[0].pageState, null, "a finished video with no scroll clears the spot");
  });

  test("scroll offset of a regular page saves and restores; the anchor in the address does not matter", () => {
    const url = "https://docs.example.com/guide/intro?lang=en";
    let s = withTab(url);
    s = T.recordPageState(s, "t1", { url: `${url}#install`, t: null, sx: 12, sy: 4321.6 });
    assert.deepEqual(T.restorePlan(s.tabs[0].pageState, url), { t: 0, sx: 12, sy: 4322 });
  });

  test("persists through serialize -> normalize; private tabs never persist their spot", () => {
    let s = withTab(YT);
    s = T.recordPageState(s, "t1", { url: YT, t: 512.4, d: 900, sx: 0, sy: 640 }, 7);
    s = T.addTab(s, { url: "https://example.com/", private: true });
    s = T.recordPageState(s, "t2", { url: "https://example.com/", t: null, sx: 0, sy: 999 });
    const json = T.serializeTabsState(s);
    assert.ok(!json.includes("999"));
    const back = T.normalizeTabsState(json);
    assert.deepEqual(back.tabs[0].pageState, { key: "yt:dQw4w9WgXcQ", t: 512.4, sx: 0, sy: 640, at: 7 });
  });

  test("backward compatible: older saved tabs without pageState load cleanly and save without the field", () => {
    const old = JSON.stringify({ v: 1, activeId: "t1", groups: [], closed: [], tabs: [{ id: "t1", url: YT, title: "x", favicon: "", pinned: false, groupId: null, muted: false, zoom: 1 }] });
    const s = T.normalizeTabsState(old);
    assert.equal(s.tabs[0].pageState, null);
    assert.equal(T.serializeTabsState(s), old, "byte-identical save for tabs without a spot");
    const junk = T.normalizeTabsState({ tabs: [{ id: "t1", url: YT, pageState: { key: "javascript:x", t: 5 } }, { id: "t2", url: YT, pageState: "nope" }, { id: "t3", url: YT, pageState: { key: "yt:dQw4w9WgXcQ", t: -4, sy: "x" } }] });
    assert.deepEqual(junk.tabs.map((t) => t.pageState), [null, null, null]);
  });
});

// ------------------------------------------------------------------ the real page script on a fake DOM
function fakePage(href, { hidden = false } = {}) {
  let clock = 1_000_000;
  const timers = new Map(); let tid = 0;
  const target = () => {
    const ls = new Map();
    return {
      addEventListener(type, fn, opt) { if (!ls.has(type)) ls.set(type, []); ls.get(type).push({ fn, opt }); },
      removeEventListener(type, fn) { if (ls.has(type)) ls.set(type, ls.get(type).filter((l) => l.fn !== fn)); },
      fire(type, ev = {}) { for (const l of [...(ls.get(type) || [])]) l.fn({ type, isTrusted: true, ...ev }); },
    };
  };
  const posts = [];
  const win = target(); const doc = target();
  const loc = new URL(href);
  const media = [];
  const se = { scrollWidth: 1200, scrollHeight: 900 };
  const mos = []; const ros = [];
  Object.assign(win, {
    chrome: { webview: { postMessage: (m) => posts.push(m) } }, scrollX: 0, scrollY: 0, innerWidth: 1200, innerHeight: 800,
    scrollTo(x, y) { win.scrollX = x; win.scrollY = y; },
  });
  win.top = win;
  Object.assign(doc, {
    visibilityState: hidden ? "hidden" : "visible", documentElement: {}, scrollingElement: se,
    querySelectorAll: () => media, getElementById: () => null,
  });
  class MO { constructor(cb) { this.cb = cb; mos.push(this); } observe() {} disconnect() { this.cb = null; } }
  class RO { constructor(cb) { this.cb = cb; ros.push(this); } observe() {} disconnect() { this.cb = null; } }
  const fakeDate = { now: () => clock };
  const st = (fn, ms) => { timers.set(++tid, { fn, at: clock + ms }); return tid; };
  const ct = (id) => timers.delete(id);
  new Function("window", "document", "location", "setTimeout", "clearTimeout", "Date", "MutationObserver", "ResizeObserver", PAGE_JS)(
    win, doc, loc, st, ct, fakeDate, MO, RO,
  );
  const api = {
    win, doc, posts, media, se, loc,
    get api() { return win.__hmdPageState; },
    tick(ms) { clock += ms; for (const [id, t] of [...timers].sort((a, b) => a[1].at - b[1].at)) if (t.at <= clock && timers.delete(id)) t.fn(); },
    mutate() { for (const m of mos) m.cb?.([]); },
    resize() { for (const r of ros) r.cb?.([]); },
    states: () => posts.filter((p) => p.startsWith("hmd_page_state:")).map((p) => JSON.parse(p.slice(15))),
    video(props = {}) {
      const v = { tagName: "VIDEO", readyState: 0, duration: NaN, paused: true, ended: false, seeks: [], _t: 0,
        getBoundingClientRect: () => ({ width: 640, height: 360 }), ...props };
      Object.defineProperty(v, "currentTime", { get() { return v._t; }, set(x) { v._t = x; v.seeks.push(x); } });
      media.push(v); return v;
    },
    fireMedia: (v, type) => doc.fire(type, { target: v }),
    /** The browser fires `seeking` for a seek (ours or the site's). */
    siteSeek(v, to) { v._t = to; doc.fire("seeking", { target: v }); },
    settle(v) { for (let i = v.seeks.length; i > 0; i--) doc.fire("seeking", { target: v }); v.seeks = []; },
  };
  return api;
}

describe("page script (src-tauri/src/page_state_init.js) on a fake DOM", () => {
  test("posts a hello with its document token; only the top frame runs; no DOM nodes or styles are created", () => {
    const p = fakePage(YT);
    const hello = JSON.parse(p.posts.find((m) => m.startsWith("hmd_page_hello:")).slice(15));
    assert.equal(hello.url, YT); assert.equal(hello.doc, p.api.doc);
    assert.doesNotMatch(PAGE_JS, /createElement|attachShadow|appendChild|innerHTML|insertAdjacent/);
    assert.match(PAGE_JS, /window !== window\.top/);
  });

  test("capture: playing video reports every few seconds (throttled) and at once on pause / seeked / hide", () => {
    const p = fakePage("https://video.example.com/watch/42");
    const v = p.video({ readyState: 4, duration: 600, paused: false, _t: 30 });
    p.fireMedia(v, "loadedmetadata");
    p.fireMedia(v, "timeupdate");
    v._t = 31; p.tick(500); p.fireMedia(v, "timeupdate");
    assert.equal(p.states().length, 1, "second timeupdate inside the throttle window is dropped");
    v._t = 34; p.tick(2600); p.fireMedia(v, "timeupdate");
    assert.equal(p.states().at(-1).t, 34);
    v._t = 35; p.tick(100); v.paused = true; p.fireMedia(v, "pause");
    assert.equal(p.states().at(-1).t, 35, "pause reports at once");
    v._t = 200; p.fireMedia(v, "seeked");
    assert.equal(p.states().at(-1).t, 200);
    p.win.scrollY = 300; p.doc.visibilityState = "hidden"; p.doc.fire("visibilitychange");
    assert.equal(p.states().at(-1).sy, 300, "tab switch / minimise flushes");
    p.win.scrollY = 310; p.api.flush();
    assert.equal(p.states().at(-1).sy, 310, "Rust's flush on tab hide reports the latest");
  });

  test("capture: scroll is debounced; a page that never scrolled or played stays silent", () => {
    const p = fakePage("https://news.example.com/story");
    p.win.fire("pagehide");
    assert.equal(p.states().length, 0, "redirect hops / untouched pages never overwrite a saved spot");
    for (const y of [100, 400, 900]) { p.win.scrollY = y; p.win.fire("scroll"); p.tick(100); }
    assert.equal(p.states().length, 0);
    p.tick(400);
    assert.deepEqual([p.states().length, p.states()[0].sy], [1, 900]);
  });

  test("capture: an ad or a YouTube player still on the previous video reports no second", () => {
    const p = fakePage(YT);
    const v = p.video({ readyState: 4, duration: 30, paused: false, _t: 12 });
    const player = { classList: { contains: (c) => c === "ad-showing" }, getVideoData: () => ({ video_id: "dQw4w9WgXcQ" }) };
    p.doc.getElementById = (id) => (id === "movie_player" ? player : null);
    p.fireMedia(v, "pause");
    assert.equal(p.states().length, 0, "ad time is never reported as the video's second");
    player.classList.contains = () => false; player.getVideoData = () => ({ video_id: "9bZkp7q19f0" });
    p.win.scrollY = 50; p.fireMedia(v, "pause");
    assert.equal(p.states().at(-1).t, null);
    assert.equal(p.states().at(-1).mid, "9bZkp7q19f0");
  });

  test("restore: waits for real media readiness, seeks once, and reports nothing stale meanwhile", () => {
    const p = fakePage(`${YT}&t=30`);
    const v = p.video();
    assert.equal(p.api.restore({ doc: "wrong", t: 512 }), false, "another document's plan is refused");
    assert.equal(p.api.restore({ doc: p.api.doc, t: 512, sx: 0, sy: 0 }), true);
    p.mutate();
    assert.deepEqual(v.seeks, [], "no seek before metadata");
    v.readyState = 1; v.duration = 900; v._t = 30; // the site applied the stale &t=30
    p.fireMedia(v, "pause"); // any report while the restore is pending carries no second
    p.win.scrollY = 5; p.win.fire("pagehide");
    assert.equal(p.states().at(-1).t, null);
    p.fireMedia(v, "loadedmetadata");
    assert.deepEqual(v.seeks, [512], "seeks to the fresher saved second once ready");
  });

  test("restore: a late site seek (stale t= / server resume point) is undone; a user seek wins immediately", () => {
    const p = fakePage(YT);
    const v = p.video({ readyState: 4, duration: 900 });
    p.api.restore({ doc: p.api.doc, t: 512, sx: 0, sy: 0 });
    assert.deepEqual(v.seeks, [512]); p.settle(v);
    p.tick(3000); v._t = 515; p.fireMedia(v, "timeupdate");
    p.siteSeek(v, 30); // YouTube applies its own delayed checkpoint
    assert.deepEqual(v.seeks, [515], "the site's late seek is reverted to our timeline");
    p.settle(v);
    p.tick(100); p.win.fire("keydown"); p.siteSeek(v, 600); // user pressed a key and moved the playhead
    assert.deepEqual(v.seeks, [], "the user's seek is never undone");
    p.siteSeek(v, 10);
    assert.deepEqual(v.seeks, [], "restore has ended: later seeks are left alone");
    p.fireMedia(v, "pause");
    assert.equal(p.states().at(-1).t, 10, "reports resume after the restore ends");
  });

  test("restore: gives up cleanly after its bounded wait when the media never shows up", () => {
    const p = fakePage(YT);
    p.api.restore({ doc: p.api.doc, t: 512, sx: 0, sy: 0 });
    p.tick(20001);
    const v = p.video({ readyState: 4, duration: 900, _t: 40 }); p.fireMedia(v, "loadedmetadata");
    assert.deepEqual(v.seeks, [], "no seek after the deadline");
    p.fireMedia(v, "pause");
    assert.equal(p.states().at(-1).t, 40);
  });

  test("restore: scroll waits until the page is tall enough (condition-based), then lands exactly", () => {
    const p = fakePage("https://docs.example.com/guide");
    p.api.restore({ doc: p.api.doc, t: 0, sx: 0, sy: 4000 });
    assert.equal(p.win.scrollY, 0, "page is only 900px tall: wait");
    p.se.scrollHeight = 3000; p.mutate();
    assert.equal(p.win.scrollY, 0);
    p.se.scrollHeight = 6000; p.mutate(); p.mutate(); p.tick(250); // v2.6.1: measured at most every 250 ms while the page builds
    assert.equal(p.win.scrollY, 4000);
  });

  test("restore: DOM changes and page growth share one 250 ms measuring budget (BRW-12)", () => {
    const p = fakePage("https://docs.example.com/guide"); let reads = 0; let tall = 900;
    Object.defineProperty(p.se, "scrollHeight", { get() { reads++; return tall; } });
    p.api.restore({ doc: p.api.doc, t: 0, sx: 0, sy: 4000 }); reads = 0;
    const burst = () => { for (let i = 0; i < 10; i++) { p.mutate(); p.resize(); p.resize(); p.tick(20); } }; // 30 callbacks in 200 ms
    burst(); assert.equal(reads, 1, "the first change is looked at once, the rest of the burst waits");
    p.tick(50); assert.equal(reads, 2, "one trailing look");
    burst(); assert.equal(reads, 2, "the next burst waits too"); p.tick(50); assert.equal(reads, 3);
    tall = 6000; p.resize(); assert.equal(p.win.scrollY, 0); p.tick(250);
    assert.equal(p.win.scrollY, 4000, "growth alone (no mutation) still finishes the restore, at most 250 ms later");
    const done = reads; p.mutate(); p.resize(); p.tick(1000); assert.equal(reads, done, "both observers end with the restore");
  });

  test("restore: a user scroll / wheel before layout is ready wins; the deadline does a best-effort scroll", () => {
    const a = fakePage("https://docs.example.com/guide");
    a.api.restore({ doc: a.api.doc, sx: 0, sy: 4000 });
    a.tick(50); a.win.fire("wheel");
    a.se.scrollHeight = 6000; a.mutate(); a.tick(20001);
    assert.equal(a.win.scrollY, 0, "never yanks the page away from the user");
    const b = fakePage("https://docs.example.com/guide");
    b.api.restore({ doc: b.api.doc, sx: 0, sy: 4000 });
    b.se.scrollHeight = 3000; b.tick(20001);
    assert.equal(b.win.scrollY, 2200, "clamped to what the page can scroll");
  });
});

describe("wiring (Rust bridge + Browser panel)", () => {
  const rs = read("src-tauri", "src", "native_browser.rs");
  const panel = read("web", "browser_panel.js");
  test("Rust embeds the page script, validates its messages, flushes on tab hide, and restores via a checked action", () => {
    assert.match(rs, /include_str!\("page_state_init\.js"\)/);
    assert.match(rs, /fn parse_page_msg\(/);
    assert.match(rs, /msg\.starts_with\("hmd_page_"\)/);
    assert.match(rs, /fn hide_tab[\s\S]{0,300}PAGE_STATE_FLUSH_JS[\s\S]{0,80}view\.hide\(\)/, "flush happens before the page is hidden");
    assert.match(rs, /"restore_page_state" => \{\s*let js = page_restore_js\(/);
  });
  test("Browser panel writes page state through to the saved tabs and restores only freshly built pages, once", () => {
    assert.match(panel, /ev\.kind === "page_state"[\s\S]{0,200}T\.recordPageState\(tabs, id, ev\)[\s\S]{0,80}persist\(\)/);
    assert.match(panel, /ev\.kind === "page_hello"[\s\S]{0,120}T\.restorePlan\(pendingRestore\.get\(id\), ev\.url\)[\s\S]{0,80}pendingRestore\.delete\(id\)/);
    assert.match(panel, /if \(fresh && t\?\.pageState && !t\.private\) pendingRestore\.set\(id, t\.pageState\)/);
    assert.match(panel, /pageDockedByTab\.delete\(id\); pendingRestore\.delete\(id\);/, "closed tabs drop their pending restore");
  });
});
