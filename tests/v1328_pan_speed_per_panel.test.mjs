// v1.3.28 Pan speed for Global AND each panel page (Left Side Panel, Right Side Panel, Main Chat).
// Root cause guarded here: the data model always supported zoneBackgrounds[zone].animationSec (with a Global
// fallback), but the panel pages never rendered a Pan speed control, and Global HID its slider when the animation
// was None, so Pan speed seemed to vanish. Now:
//  (a) every panel page's Motion card has a Pan speed slider right below Image Animation
//  (b) per-panel speeds save to zoneBackgrounds[zone].animationSec independently; null = follow Global again
//  (c) unset panels fall back to the Global pan speed; old saved settings load unchanged
//  (d) Pan speed stays visible: disabled + dimmed when the animation is None, enabled when animated (Global + panels)
// Pure Node, fake DOM only: no browser, no network, no real app state.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { BG_ANIMATION_IDS, bgSpeedLabel, BG_ZONE_IDS, effectiveZoneBg, createSlideHost, createBackgrounds } from "../web/bg_slideshow.js";
import { normalizeZoneBackgrounds, migrateBackgrounds } from "../server/backgrounds.mjs";

const IMG = { mode: "image", imagePath: "x.png" };
const DOC = { addEventListener() {}, body: { dataset: {} }, getElementById: () => null };
const make = (s, api = async () => s) => createBackgrounds({ api, getSettings: () => s, getAppearance: () => ({ surface: "image", bgImage: { ext: "png", version: 1 } }), doc: DOC });
/** The Motion card of one zone row. */
const motion = (h, id) => { const m = new RegExp(`<div class="opt-zone-motion" data-zbg-motion="${id}"[^>]*>([\\s\\S]*?)</div>\\s*</div>\\s*</div>`).exec(h); assert.ok(m, `motion card ${id}`); return m[1]; };
const panInput = (h, id) => { const m = new RegExp(`<input type="range" class="rng" data-zbg-pan="${id}"[^>]*>`).exec(h); assert.ok(m, `pan slider ${id}`); return m[0]; };

describe("v1.3.28 (a) Pan speed controls exist on Global + every panel page", () => {
  test("Global keeps its Pan speed slider right below Image animation", () => {
    const h = make({ bgMode: "image", bgSlideshow: { animation: "pan_lr", animationSec: 40 } }).settingsHtml();
    assert.match(h, /data-bgs-anim-wrap>Image animation<select[\s\S]*?<\/label>\s*<label class="field" data-bgs-pan-wrap><span data-bgs-speed-label>Pan speed</);
  });
  test("Left Side Panel, Right Side Panel and Main Chat each get their own slider below Image Animation", () => {
    const h = make({ zoneBackgrounds: { left_sidebar: IMG, right_sidebar: IMG, main_chat: IMG } }).settingsHtml();
    assert.deepEqual([...BG_ZONE_IDS], ["left_sidebar", "right_sidebar", "main_chat"]);
    for (const id of BG_ZONE_IDS) {
      const m = motion(h, id);
      assert.ok(m.indexOf("Image Animation") < m.indexOf("data-zbg-speed-label"), `${id}: speed row sits below Image Animation`);
      assert.match(m, new RegExp(`data-zbg-pan="${id}" min="10" max="90" step="1"`));
      assert.match(m, new RegExp(`data-zbg-panv="${id}"`));
    }
  });
});

describe("v1.3.28 (b) independent per-panel speeds persist", () => {
  test("slider change saves only that panel's animationSec; Use Global clears it", async () => {
    const calls = []; const s = { zoneBackgrounds: { left_sidebar: IMG, right_sidebar: IMG, main_chat: IMG } };
    const bg = make(s, async (p, b) => { calls.push([p, b]); return s; });
    await bg.setZoneAnimationSec("left_sidebar", "20");
    await bg.setZoneAnimationSec("main_chat", 75);
    await bg.setZoneAnimationSec("right_sidebar", null);
    assert.deepEqual(calls, [
      ["/api/settings", { zoneBackgrounds: { left_sidebar: { animationSec: 20 } } }],
      ["/api/settings", { zoneBackgrounds: { main_chat: { animationSec: 75 } } }],
      ["/api/settings", { zoneBackgrounds: { right_sidebar: { animationSec: null } } }],
    ]);
  });
  test("a panel without its own image/folder cannot save a speed (nothing to animate)", async () => {
    const calls = []; const s = {};
    await make(s, async (p, b) => { calls.push([p, b]); return s; }).setZoneAnimationSec("left_sidebar", 30);
    assert.equal(calls.length, 0);
  });
  test("server keeps each zone's speed independent, keeps other fields, and null resets to Global", () => {
    const ok = { checkFolder: () => {} };
    // imagePath is only ever kept from the stored entry (set by the upload endpoint)
    let z = { left_sidebar: { mode: "image", imagePath: "z-left_sidebar.png", imageVersion: 3, animation: "pan_lr" }, right_sidebar: { mode: "image", imagePath: "z-right_sidebar.png" } };
    z = normalizeZoneBackgrounds({ left_sidebar: { animationSec: 20 } }, z, ok);
    z = normalizeZoneBackgrounds({ right_sidebar: { animationSec: 70 } }, z, ok);
    assert.equal(z.left_sidebar.animationSec, 20); assert.equal(z.left_sidebar.animation, "pan_lr"); assert.equal(z.left_sidebar.imagePath, "z-left_sidebar.png");
    assert.equal(z.right_sidebar.animationSec, 70);
    z = normalizeZoneBackgrounds({ left_sidebar: { animationSec: null } }, z, ok);
    assert.equal("animationSec" in z.left_sidebar, false, "null = follow Global");
    assert.equal(z.left_sidebar.animation, "pan_lr"); assert.equal(z.right_sidebar.animationSec, 70);
  });
});

describe("v1.3.28 (c) apply + Global fallback + backwards compatibility", () => {
  const s = { bgSlideshow: { animation: "pan_lr", animationSec: 50 }, zoneBackgrounds: { left_sidebar: { ...IMG, animationSec: 20 }, right_sidebar: IMG, main_chat: { ...IMG, animationSec: 80 } } };
  test("effective speed: own value wins, unset panel follows Global", () => {
    assert.equal(effectiveZoneBg("left_sidebar", s).animationSec, 20);
    assert.equal(effectiveZoneBg("right_sidebar", s).animationSec, 50);
    assert.equal(effectiveZoneBg("main_chat", s).animationSec, 80);
  });
  test("each panel's player gets its own --bgs-anim-s", () => {
    const got = {};
    for (const id of BG_ZONE_IDS) {
      const props = new Map();
      const el = { dataset: {}, classList: { add() {}, remove() {} }, style: { setProperty: (k, v) => props.set(k, v), removeProperty: (k) => props.delete(k) }, querySelector: () => null };
      const e = effectiveZoneBg(id, s);
      createSlideHost(el, { withToken: (u) => u }).setImage("/x.png", { animation: e.animation, animationSec: e.animationSec });
      got[id] = props.get("--bgs-anim-s");
    }
    assert.deepEqual(got, { left_sidebar: "20s", right_sidebar: "50s", main_chat: "80s" });
  });
  test("slider shows own value or the Global fallback with a Use Global reset only when overridden", () => {
    const h = make(s).settingsHtml();
    assert.match(panInput(h, "left_sidebar"), /value="20"/);
    assert.match(panInput(h, "right_sidebar"), /value="50"/);
    assert.match(motion(h, "right_sidebar"), /Following Global \(50s\)/);
    assert.match(motion(h, "left_sidebar"), /data-zbg-pan-reset="left_sidebar"/);
    assert.doesNotMatch(motion(h, "right_sidebar"), /data-zbg-pan-reset/);
  });
  test("old saved settings (no per-zone animationSec) load unchanged and follow Global", () => {
    const old = { bgMode: "slideshow", bgSlideshow: { folder: "C:\\W", animation: "zoom_in", animationSec: 44 }, zoneBackgrounds: { left_sidebar: IMG, main_chat: { ...IMG, animation: "pan_rl" } } };
    const m = migrateBackgrounds(old);
    assert.deepEqual(m.zoneBackgrounds, { left_sidebar: IMG, main_chat: { ...IMG, animation: "pan_rl" } });
    assert.equal(effectiveZoneBg("left_sidebar", m).animationSec, 44);
    assert.equal(effectiveZoneBg("main_chat", m).animationSec, 44);
  });
});

describe("v1.3.28 (d) Pan speed never vanishes: disabled when None, enabled when animated", () => {
  test("Global HTML: visible + disabled + note when None; enabled when animated", () => {
    const off = make({ bgMode: "image", bgSlideshow: { animation: "none" } }).settingsHtml();
    assert.match(off, /<label class="field bgs-pan-off" data-bgs-pan-wrap title="Pick an Image Animation to set its speed">/);
    assert.match(off, /data-bgs-anim-sec [^>]*disabled>/);
    const on = make({ bgMode: "image", bgSlideshow: { animation: "pan_lr" } }).settingsHtml();
    assert.match(on, /<label class="field" data-bgs-pan-wrap>/);
    assert.doesNotMatch(on, /data-bgs-anim-sec [^>]*disabled/);
  });
  test("panel rows: visible in Motion; disabled when None (incl. Main Chat following a static Global), enabled when animated", () => {
    const h = make({ zoneBackgrounds: { left_sidebar: { ...IMG, animation: "none" }, right_sidebar: IMG, main_chat: IMG } }).settingsHtml();
    assert.match(panInput(h, "left_sidebar"), /disabled/);
    assert.match(motion(h, "left_sidebar"), /class="opt-row bgs-pan-off" data-zbg-pan-row="left_sidebar" title="Pick an Image Animation to set its speed"/);
    assert.doesNotMatch(panInput(h, "right_sidebar"), /disabled/, "sidebars default to Pan & Zoom");
    assert.match(panInput(h, "main_chat"), /disabled/, "Main Chat follows Global = None");
  });

  // Fake settings container: every selector maps to one lazily-created fake element.
  function fakeContainer() {
    const els = new Map(); const ls = new Map();
    const el = (sel) => {
      if (!els.has(sel)) {
        const cls = new Set(); const attrs = new Map();
        els.set(sel, { hidden: false, disabled: false, textContent: "", value: "", innerHTML: "", dataset: {}, isConnected: true,
          classList: { toggle: (c, on) => (on ? cls.add(c) : cls.delete(c)), contains: (c) => cls.has(c), add: (c) => cls.add(c), remove: (c) => cls.delete(c) },
          setAttribute: (k, v) => attrs.set(k, v), removeAttribute: (k) => attrs.delete(k), getAttribute: (k) => attrs.get(k) ?? null,
          addEventListener: (t, f) => ls.set(`${sel}|${t}`, f), querySelectorAll: () => [], querySelector: () => null });
      }
      return els.get(sel);
    };
    return { el, ls, c: { isConnected: true, querySelector: el, querySelectorAll: () => [], dispatchEvent() {}, addEventListener() {} } };
  }
  test("Global live toggle: markGlobal disables (not hides) Pan speed when switched to None, re-enables when animated", () => {
    const s = { bgMode: "image", bgSlideshow: { animation: "pan_lr" } };
    const { el, c } = fakeContainer();
    const ui = make(s).wireSettings(c);
    assert.equal(el("[data-bgs-pan-wrap]").hidden, false); assert.equal(el("[data-bgs-anim-sec]").disabled, false);
    s.bgSlideshow = { animation: "none" }; ui.redraw();
    assert.equal(el("[data-bgs-pan-wrap]").hidden, false, "stays visible");
    assert.equal(el("[data-bgs-anim-sec]").disabled, true);
    assert.equal(el("[data-bgs-pan-wrap]").classList.contains("bgs-pan-off"), true);
    assert.equal(el("[data-bgs-pan-note]").textContent, "Pick an Image Animation to set its speed");
    s.bgSlideshow = { animation: "zoom_in" }; ui.redraw();
    assert.equal(el("[data-bgs-anim-sec]").disabled, false); assert.equal(el("[data-bgs-pan-wrap]").classList.contains("bgs-pan-off"), false);
  });
  test("panel slider change event is wired to the per-panel save", async () => {
    const calls = []; const s = { zoneBackgrounds: { right_sidebar: IMG } };
    const { ls, c } = fakeContainer();
    make(s, async (p, b) => { calls.push(b); return s; }).wireSettings(c);
    const pan = { dataset: { zbgPan: "right_sidebar" }, value: "66" }; pan.closest = (q) => (q === "input[data-zbg-pan]" ? pan : null);
    await ls.get("[data-zbg-list]|change")({ target: pan });
    assert.deepEqual(calls, [{ zoneBackgrounds: { right_sidebar: { animationSec: 66 } } }]);
  });
});

describe("v1.3.28 (e) speed label follows the Image Animation (Zoom / Pan / Pan & zoom / Animation speed)", () => {
  test("every dropdown option maps to the right wording", () => {
    const want = { none: "Animation speed", pan_zoom: "Pan & zoom speed", pan_lr: "Pan speed", pan_rl: "Pan speed", pan_tb: "Pan speed", pan_bt: "Pan speed", pan_diag_lr: "Pan speed", pan_diag_rl: "Pan speed", zoom_in: "Zoom speed", zoom_out: "Zoom speed" };
    assert.deepEqual(Object.fromEntries(BG_ANIMATION_IDS.map((id) => [id, bgSpeedLabel(id).label])), want, "covers all 10 options");
    assert.doesNotMatch(bgSpeedLabel("zoom_in").hint, /sweep/, "zoom hint never says sweep");
    assert.equal(bgSpeedLabel("bogus").label, "Animation speed");
  });
  test("Global: Slow Zoom In renders 'Zoom speed' on first render", () => {
    const h = make({ bgMode: "image", bgSlideshow: { animation: "zoom_in" } }).settingsHtml();
    assert.match(h, /<span data-bgs-speed-label>Zoom speed<\/span>/);
    assert.match(h, /<small data-bgs-pan-note>One zoom in or out, 10–90 s<\/small>/);
    assert.doesNotMatch(h, />Pan speed</);
  });
  test("Global: switching the dropdown to Slow Zoom In relabels the slider live (and back to Pan speed)", () => {
    const s = { bgMode: "image", bgSlideshow: { animation: "pan_lr" } };
    const els = new Map(); const el = (sel) => { if (!els.has(sel)) els.set(sel, { hidden: false, disabled: false, textContent: "", value: "", innerHTML: "", dataset: {}, classList: { toggle() {}, contains: () => false, add() {}, remove() {} }, setAttribute() {}, removeAttribute() {}, addEventListener() {}, querySelectorAll: () => [], querySelector: () => null }); return els.get(sel); };
    const ui = make(s).wireSettings({ isConnected: true, querySelector: el, querySelectorAll: () => [], dispatchEvent() {}, addEventListener() {} });
    assert.equal(el("[data-bgs-speed-label]").textContent, "Pan speed");
    s.bgSlideshow = { animation: "zoom_in" }; ui.redraw();
    assert.equal(el("[data-bgs-speed-label]").textContent, "Zoom speed");
    assert.equal(el("[data-bgs-pan-note]").textContent, "One zoom in or out, 10–90 s");
    s.bgSlideshow = { animation: "pan_zoom" }; ui.redraw();
    assert.equal(el("[data-bgs-speed-label]").textContent, "Pan & zoom speed");
  });
  test("Left / Right Side Panel + Main Chat: Slow Zoom In relabels each panel's slider to Zoom Speed", () => {
    const label = (h, id) => (new RegExp(`data-zbg-speed-label="${id}">([^<]*)<`).exec(h) || [])[1];
    let h = make({ zoneBackgrounds: { left_sidebar: IMG, right_sidebar: { ...IMG, animation: "pan_tb" }, main_chat: { ...IMG, animation: "pan_lr" } } }).settingsHtml();
    assert.deepEqual(BG_ZONE_IDS.map((id) => label(h, id)), ["Pan &amp; Zoom Speed", "Pan Speed", "Pan Speed"]);
    // the zone dropdown change saves + redraws the rows, so the re-rendered rows carry the new wording
    h = make({ zoneBackgrounds: { left_sidebar: { ...IMG, animation: "zoom_in" }, right_sidebar: { ...IMG, animation: "zoom_in" }, main_chat: { ...IMG, animation: "zoom_in" } } }).settingsHtml();
    for (const id of BG_ZONE_IDS) {
      assert.equal(label(h, id), "Zoom Speed", id);
      assert.match(panInput(h, id), /aria-label="[^"]* zoom speed"/);
      assert.doesNotMatch(motion(h, id), /Pan Speed/);
    }
    // Main Chat following a Global Slow Zoom Out says Zoom Speed too
    h = make({ bgSlideshow: { animation: "zoom_out" }, zoneBackgrounds: { main_chat: IMG } }).settingsHtml();
    assert.equal(label(h, "main_chat"), "Zoom Speed");
  });
  test("panel dropdown change event saves the animation then redraws the rows (live relabel path)", async () => {
    const calls = []; const s = { zoneBackgrounds: { left_sidebar: IMG } };
    const ls = new Map(); let drawn = "";
    const list = { set innerHTML(v) { drawn = v; }, get innerHTML() { return drawn; }, querySelectorAll: () => [], addEventListener: (t, f) => ls.set(t, f) };
    const stub = { hidden: false, dataset: {}, classList: { toggle() {}, contains: () => false }, setAttribute() {}, removeAttribute() {}, addEventListener() {}, querySelectorAll: () => [] };
    const c = { isConnected: true, querySelector: (q) => (q === "[data-zbg-list]" ? list : stub), querySelectorAll: () => [], dispatchEvent() {}, addEventListener() {} };
    make(s, async (p, b) => { calls.push(b); s.zoneBackgrounds.left_sidebar = { ...IMG, ...b.zoneBackgrounds.left_sidebar }; return s; }).wireSettings(c);
    const sel = { dataset: { zbgAnim: "left_sidebar" }, value: "zoom_in" }; sel.closest = (q) => (q === "select[data-zbg-anim]" ? sel : null);
    await ls.get("change")({ target: sel });
    assert.deepEqual(calls, [{ zoneBackgrounds: { left_sidebar: { animation: "zoom_in" } } }]);
    assert.match(drawn, /data-zbg-speed-label="left_sidebar">Zoom Speed</);
  });
});
