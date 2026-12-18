// v1.3.10 Background image animation (pan / zoom) for single images and folder slideshows.
//  (a) BG_ANIMATIONS list + client / server agree
//  (b) defaults & precedence: sidebars pan & zoom, Main Chat / project / chat follow the global animation, overrides win
//  (c) server normalization: whitelist, animationSec clamp 8..120, lenient state-file load keeps the entry
//  (d) createSlideHost: data-bgs-anim / --bgs-anim-s / data-bgs-suspended on setImage AND setSlideshow; live change
//  (e) controller: #appBg single-image animation, live animation change never restarts a slideshow
//  (f) Settings HTML: global Image animation select + Pan speed slider, per-zone selects
//  (g) CSS guard: keyframes, pause, reduced motion, no hover / will-change / backdrop-filter in the animation rules
// Pure Node, fake DOM only: no browser, no network, no real app state.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BG_ANIMATIONS, BG_ANIMATION_IDS, bgAnimSec, effectiveZoneBg, effectiveChatBg, createSlideHost, createBackgrounds, DEFAULT_SLIDESHOW as WEB_DEFAULT } from "../web/bg_slideshow.js";
import { BG_ANIMATION_IDS as SRV_IDS, normalizeSlideshow, normalizeZoneBackgrounds, normalizeScopedBackgrounds, migrateBackgrounds, DEFAULT_SLIDESHOW as SRV_DEFAULT } from "../server/backgrounds.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
// preload() in the slideshow uses Image: resolve immediately in Node
globalThis.Image ??= class { set src(_v) { queueMicrotask(() => this.onload?.()); } };

function fakeEl() {
  const props = new Map(); const cls = new Set();
  return { dataset: {}, offsetWidth: 100, isConnected: true, children: [],
    classList: { add: (c) => cls.add(c), remove: (c) => cls.delete(c), contains: (c) => cls.has(c) },
    style: { setProperty: (k, v) => props.set(k, String(v)), removeProperty: (k) => props.delete(k), getPropertyValue: (k) => props.get(k) || "" },
    querySelector: () => null, prepend() {}, setAttribute() {} };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("v1.3.10 (a) BG_ANIMATIONS", () => {
  test("exact ids + labels, client and server agree, defaults", () => {
    assert.deepEqual([...BG_ANIMATION_IDS], ["none", "pan_zoom", "pan_lr", "pan_rl", "pan_tb", "pan_bt", "pan_diag_lr", "pan_diag_rl", "zoom_in", "zoom_out"]);
    assert.deepEqual([...SRV_IDS], [...BG_ANIMATION_IDS], "server whitelist matches the client list");
    assert.equal(Object.fromEntries(BG_ANIMATIONS).pan_zoom, "Pan & Zoom (Left ↔ Right)");
    assert.equal(Object.fromEntries(BG_ANIMATIONS).none, "None (static)");
    assert.equal(WEB_DEFAULT.animation, "none"); assert.equal(WEB_DEFAULT.animationSec, 32);
    assert.equal(SRV_DEFAULT.animation, "none"); assert.equal(SRV_DEFAULT.animationSec, 32);
    assert.equal(bgAnimSec(undefined), 32); assert.equal(bgAnimSec(2), 8); assert.equal(bgAnimSec(999), 120); assert.equal(bgAnimSec("45.4"), 45);
  });
});

describe("v1.3.10 (b) defaults & precedence", () => {
  const img = { mode: "image", imagePath: "x.png" }; const show = { mode: "slideshow", folder: "C:\\P" };
  test("sidebars default to pan_zoom for image AND slideshow (existing entries without animation included)", () => {
    for (const zone of ["left_sidebar", "right_sidebar"]) for (const e of [img, show]) {
      const r = effectiveZoneBg(zone, { zoneBackgrounds: { [zone]: e } });
      assert.equal(r.animation, "pan_zoom", `${zone} ${e.mode}`); assert.equal(r.animationSec, 32);
    }
    // the global animation does not override the sidebar default
    assert.equal(effectiveZoneBg("left_sidebar", { bgSlideshow: { animation: "zoom_in" }, zoneBackgrounds: { left_sidebar: img } }).animation, "pan_zoom");
    assert.deepEqual(effectiveZoneBg("left_sidebar", {}), { source: "global" }, "no zone entry = follows global, unchanged");
  });
  test("explicit overrides win (none, pan_lr, pan_rl, pan_tb ...) and per-entry animationSec", () => {
    for (const a of ["none", "pan_lr", "pan_rl", "pan_tb", "pan_bt", "pan_diag_lr", "pan_diag_rl", "zoom_in", "zoom_out"]) {
      assert.equal(effectiveZoneBg("right_sidebar", { zoneBackgrounds: { right_sidebar: { ...img, animation: a } } }).animation, a);
    }
    assert.equal(effectiveZoneBg("right_sidebar", { zoneBackgrounds: { right_sidebar: { ...img, animation: "bogus" } } }).animation, "pan_zoom", "invalid id falls back to the default");
    assert.equal(effectiveZoneBg("left_sidebar", { bgSlideshow: { animationSec: 60 }, zoneBackgrounds: { left_sidebar: img } }).animationSec, 60, "global speed");
    assert.equal(effectiveZoneBg("left_sidebar", { bgSlideshow: { animationSec: 60 }, zoneBackgrounds: { left_sidebar: { ...img, animationSec: 20 } } }).animationSec, 20, "zone speed wins");
  });
  test("main_chat / project / thread follow the global animation (default none)", () => {
    const base = { zoneBackgrounds: { main_chat: img }, projectBackgrounds: { p1: show }, threadBackgrounds: { t1: img } };
    assert.equal(effectiveZoneBg("main_chat", base).animation, "none");
    assert.equal(effectiveChatBg(base, { projectId: "p1" }).animation, "none");
    const s = { ...base, bgSlideshow: { animation: "pan_tb" } };
    assert.equal(effectiveZoneBg("main_chat", s).animation, "pan_tb");
    assert.equal(effectiveChatBg(s, { projectId: "p1" }).animation, "pan_tb");
    assert.equal(effectiveChatBg(s, { threadId: "t1", projectId: "p1" }).animation, "pan_tb");
    assert.equal(effectiveChatBg({ ...s, threadBackgrounds: { t1: { ...img, animation: "none" } } }, { threadId: "t1" }).animation, "none", "a chat can turn it off");
  });
});

describe("v1.3.10 (c) server normalization", () => {
  const lenient = { checkFolder: () => {} };
  test("bgSlideshow: whitelist + clamp", () => {
    const o = normalizeSlideshow({ animation: "pan_rl", animationSec: 200 }, undefined, lenient);
    assert.equal(o.animation, "pan_rl"); assert.equal(o.animationSec, 120);
    assert.equal(normalizeSlideshow({ animationSec: 1 }, o, lenient).animationSec, 8);
    assert.equal(normalizeSlideshow({ intervalSec: 30 }, o, lenient).animation, "pan_rl", "kept on unrelated patches");
    assert.throws(() => normalizeSlideshow({ animation: "spin" }, o, lenient), /animation must be one of/);
    assert.throws(() => normalizeSlideshow({ animationSec: "fast" }, o, lenient), /animationSec/);
  });
  test("zone / project / thread entries persist animation + animationSec; null clears; bad ids refused", () => {
    let z = normalizeZoneBackgrounds({ left_sidebar: { mode: "slideshow", folder: "C:\\P", animation: "none", animationSec: 5 } }, {}, lenient);
    assert.deepEqual(z.left_sidebar, { mode: "slideshow", folder: "C:\\P", animation: "none", animationSec: 8 });
    z = normalizeZoneBackgrounds({ left_sidebar: { animation: "pan_lr" } }, z, lenient);
    assert.equal(z.left_sidebar.animation, "pan_lr"); assert.equal(z.left_sidebar.mode, "slideshow", "an animation-only patch keeps the zone");
    z = normalizeZoneBackgrounds({ left_sidebar: { animation: null } }, z, lenient);
    assert.ok(!("animation" in z.left_sidebar), "null = back to the default");
    assert.throws(() => normalizeZoneBackgrounds({ left_sidebar: { animation: "<x>" } }, z, lenient), /animation must be one of/);
    for (const label of ["projectBackgrounds", "threadBackgrounds"]) {
      const p = normalizeScopedBackgrounds({ a1: { mode: "slideshow", folder: "C:\\P", animation: "zoom_out", animationSec: 40 } }, {}, { label, ...lenient });
      assert.deepEqual(p.a1, { mode: "slideshow", folder: "C:\\P", animation: "zoom_out", animationSec: 40 });
    }
  });
  test("lenient state-file load: a bad animation is dropped, the entry is kept", () => {
    const m = migrateBackgrounds({ bgSlideshow: { animation: "warp", animationSec: 50 }, zoneBackgrounds: { right_sidebar: { mode: "slideshow", folder: "C:\\P", animation: "warp" } }, threadBackgrounds: { t1: { mode: "none", animation: "pan_bt" } } });
    assert.equal(m.bgSlideshow.animation, "none"); assert.equal(m.bgSlideshow.animationSec, 50);
    assert.deepEqual(m.zoneBackgrounds.right_sidebar, { mode: "slideshow", folder: "C:\\P" });
    assert.equal(m.threadBackgrounds.t1.animation, "pan_bt");
  });
});

describe("v1.3.10 (d) createSlideHost", () => {
  test("setImage applies data-bgs-anim + --bgs-anim-s; none removes it; clear wipes everything", () => {
    const el = fakeEl(); const h = createSlideHost(el, { loadList: async () => [] });
    h.setImage("/a.png", { animation: "pan_zoom", animationSec: 40 });
    assert.equal(el.dataset.bgsAnim, "pan_zoom"); assert.equal(el.style.getPropertyValue("--bgs-anim-s"), "40s");
    assert.equal(el.dataset.bgsSuspended, undefined);
    h.setAnimation("pan_tb", 500); assert.equal(el.dataset.bgsAnim, "pan_tb"); assert.equal(el.style.getPropertyValue("--bgs-anim-s"), "120s");
    h.setImage("/b.png", { animation: "none" }); assert.equal(el.dataset.bgsAnim, undefined); assert.equal(el.style.getPropertyValue("--bgs-anim-s"), "");
    h.setImage("/b.png", { animation: "zoom_in" }); h.suspend(true); assert.equal(el.dataset.bgsSuspended, "true");
    h.suspend(false); assert.equal(el.dataset.bgsSuspended, undefined);
    h.clear(); assert.equal(el.dataset.bgsAnim, undefined); assert.equal(el.dataset.bgsSuspended, undefined); assert.equal(el.style.getPropertyValue("--bgs-anim-s"), "");
  });
  test("setSlideshow applies the animation; suspend / pause set data-bgs-suspended; live change does not reload", async () => {
    const el = fakeEl(); let loads = 0;
    const h = createSlideHost(el, { loadList: async () => { loads++; return ["1.png", "2.png"]; } });
    await h.setSlideshow({ folder: "C:\\P", animation: "pan_lr", animationSec: 20 }); await tick();
    assert.equal(el.dataset.bgsAnim, "pan_lr"); assert.equal(el.style.getPropertyValue("--bgs-anim-s"), "20s"); assert.equal(loads, 1);
    h.suspend(true); assert.equal(el.dataset.bgsSuspended, "true"); h.suspend(false); assert.equal(el.dataset.bgsSuspended, undefined);
    h.setPaused(true); assert.equal(el.dataset.bgsSuspended, "true"); h.setPaused(false); assert.equal(el.dataset.bgsSuspended, undefined);
    const before = el.style.getPropertyValue("--bgs-a") + el.style.getPropertyValue("--bgs-b");
    h.setAnimation("pan_rl", 30);
    assert.equal(el.dataset.bgsAnim, "pan_rl"); assert.equal(loads, 1, "no folder reload");
    assert.equal(el.style.getPropertyValue("--bgs-a") + el.style.getPropertyValue("--bgs-b"), before, "same image stays");
    h.clear();
  });
});

describe("v1.3.10 (e) controller", () => {
  const doc = (appBg) => ({ addEventListener() {}, body: { dataset: {} }, getElementById: (id) => (id === "appBg" ? appBg : null), querySelector: () => null, querySelectorAll: () => [], createElement: () => fakeEl() });
  test("#appBg gets data-bgs-anim for the single global image; removed for none / slideshow", () => {
    const appBg = fakeEl(); let s = { bgMode: "image", bgSlideshow: { animation: "pan_diag_lr", animationSec: 50 } };
    const bg = createBackgrounds({ api: async () => ({}), getSettings: () => s, doc: doc(appBg) });
    bg.apply(s); assert.equal(appBg.dataset.bgsAnim, "pan_diag_lr"); assert.equal(appBg.style.getPropertyValue("--bgs-anim-s"), "50s");
    s = { bgMode: "image", bgSlideshow: { animation: "none" } }; bg.apply(s); assert.equal(appBg.dataset.bgsAnim, undefined);
  });
  test("changing only the global animation never restarts the global slideshow", async () => {
    const appBg = fakeEl(); const host = fakeEl(); appBg.querySelector = () => host; let lists = 0;
    let s = { bgMode: "slideshow", bgSlideshow: { folder: "C:\\P", animation: "none" } };
    const bg = createBackgrounds({ api: async () => { lists++; return { images: ["1.png", "2.png"] }; }, getSettings: () => s, doc: doc(appBg) });
    bg.apply(s); await tick(); await tick();
    assert.equal(lists, 1); assert.equal(host.dataset.bgsAnim, undefined);
    s = { bgMode: "slideshow", bgSlideshow: { folder: "C:\\P", animation: "zoom_out", animationSec: 70 } }; bg.apply(s); await tick();
    assert.equal(lists, 1, "folder not re-listed"); assert.equal(host.dataset.bgsAnim, "zoom_out"); assert.equal(host.style.getPropertyValue("--bgs-anim-s"), "70s");
    assert.equal(appBg.dataset.bgsAnim, undefined, "#appBg itself is not animated in slideshow mode");
    bg.global.clear();
  });
});

describe("v1.3.10 (f) Settings HTML", () => {
  const html = (s) => createBackgrounds({ api: async () => ({}), getSettings: () => s, doc: { addEventListener() {}, body: { dataset: {} }, getElementById: () => null } }).settingsHtml();
  const selected = (h, attr) => { const m = new RegExp(`<select[^>]*${attr}[^>]*>([\\s\\S]*?)</select>`).exec(h); assert.ok(m, `select ${attr}`); return (/<option value="([^"]*)" selected>/.exec(m[1]) || [])[1]; };
  test("global Image animation select (all 10 options) + Pan speed slider 10-90 s", () => {
    const h = html({ bgSlideshow: { animation: "pan_bt", animationSec: 44 } });
    assert.equal(selected(h, "data-bgs-anim"), "pan_bt");
    assert.equal((/<select data-bgs-anim>([\s\S]*?)<\/select>/.exec(h)[1].match(/<option/g) || []).length, 10);
    assert.match(h, /Image animation/); assert.match(h, /<span data-bgs-speed-label>Pan speed<\/span> <b class="rv" data-bgs-animv>44s<\/b><input type="range" class="rng" data-bgs-anim-sec min="10" max="90"[^>]*value="44"/);
  });
  test("zone rows: sidebars select Pan & Zoom by default, Main Chat offers Follow global; saved overrides selected", () => {
    const img = { mode: "image", imagePath: "x.png" };
    let h = html({ zoneBackgrounds: { left_sidebar: img, right_sidebar: img, main_chat: img } });
    assert.equal(selected(h, 'data-zbg-anim="left_sidebar"'), "pan_zoom");
    assert.equal(selected(h, 'data-zbg-anim="right_sidebar"'), "pan_zoom");
    assert.equal(selected(h, 'data-zbg-anim="main_chat"'), "");
    assert.match(h, /<option value="" selected>Follow global \(None \(static\)\)<\/option>/);
    assert.match(h, /Pan &amp; Zoom \(Left ↔ Right\)/);
    h = html({ zoneBackgrounds: { left_sidebar: { ...img, animation: "none" }, main_chat: { ...img, animation: "pan_lr" } } });
    assert.equal(selected(h, 'data-zbg-anim="left_sidebar"'), "none"); assert.equal(selected(h, 'data-zbg-anim="main_chat"'), "pan_lr");
    assert.match(h, /data-zbg-anim="right_sidebar"[^>]*disabled/, "a zone without an image / folder cannot pick an animation yet");
  });
  test("zone select saves straight to zoneBackgrounds[zone].animation", async () => {
    const calls = []; const s = { zoneBackgrounds: { left_sidebar: { mode: "image", imagePath: "x.png" } } };
    const bg = createBackgrounds({ api: async (p, b) => { calls.push([p, b]); return s; }, getSettings: () => s, doc: { addEventListener() {}, body: { dataset: {} }, getElementById: () => null } });
    await bg.setZoneAnimation("left_sidebar", "pan_rl");
    await bg.setZoneAnimation("left_sidebar", "");
    assert.deepEqual(calls, [["/api/settings", { zoneBackgrounds: { left_sidebar: { animation: "pan_rl" } } }], ["/api/settings", { zoneBackgrounds: { left_sidebar: { animation: null } } }]]);
  });
});

describe("v1.3.10 (g) CSS guard", () => {
  const css = read("web", "styles.css").replace(/\/\*[\s\S]*?\*\//g, "");
  test("keyframes for every animation, alternate ease-in-out, pause + reduced motion", () => {
    for (const id of BG_ANIMATION_IDS.filter((x) => x !== "none")) {
      assert.match(css, new RegExp(`\\.bgs-host\\[data-bgs-anim="${id}"\\]::before, \\.bgs-host\\[data-bgs-anim="${id}"\\]::after, body\\[data-surface="image"\\] \\.app-bg\\[data-bgs-anim="${id}"\\] \\{ animation: [\\w-]+ var\\(--bgs-anim-s, 32s\\) ease-in-out infinite alternate; \\}`), id);
    }
    assert.match(css, /@keyframes bgs-pan-zoom \{ from \{ background-position: 0% 50%; scale: 1; \} to \{ background-position: 100% 50%; scale: 1\.08; \} \}/);
    assert.match(css, /@keyframes bgs-pan-lr \{ from \{ background-position: 0% 50%; \} to \{ background-position: 100% 50%; \} \}/);
    assert.match(css, /\.bgs-host\[data-bgs-suspended="true"\]::before, \.bgs-host\[data-bgs-suspended="true"\]::after, \.app-bg\[data-bgs-suspended="true"\] \{ animation-play-state: paused; \}/);
    assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{ \.bgs-host::before, \.bgs-host::after, \.app-bg \{ animation: none !important;/);
  });
  test("animation rules never use hover, will-change or backdrop-filter", () => {
    const rules = css.split("}").filter((r) => /bgs-anim|bgs-suspended|@keyframes bgs-/.test(r));
    assert.ok(rules.length >= 12);
    for (const r of rules) assert.ok(!/:hover|will-change|backdrop-filter/.test(r), r.trim().slice(0, 100));
  });
});
