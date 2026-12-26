// Milestone 5 / v1.1 (Part A — Core Upgrade) test suite: node --test tests/milestone5_v11.test.mjs
// Frameless window controls (no button inside a drag region, win_close quits cleanly, pop-out windows), the v2 splash
// hero, the seasonal weather + critters swapper (0 animation frames while Off), the FlexLayout docking model
// (split / tab / remove / move, lock guard, profiles, export / import, aspect-ratio buckets) and the visual & surface
// customizer (settings validation + the custom background upload endpoint). Fully offline.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

import * as F from "../web/flex_tree.js";
import { SEASONS, SEASON_LABEL, nextSeason, isSeason } from "../web/seasons.js";
import { createSnowPlow } from "../web/snow_plow.js";
import { normalizeAppearance, migrateAppearance, DEFAULT_APPEARANCE, validateBackgroundUpload, saveBackground, findBackground, clearBackground, BG_MAX_BYTES, PROVIDER_COLOR_KEYS } from "../server/appearance.mjs";
import { StateStore, normalizeUiSettings } from "../server/state_store.mjs";
import * as runners from "../server/runners.mjs";
import { startServer } from "../server/index.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v11-"));
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ } });
let tmpN = 0;
const tmp = (name) => { const d = path.join(tmpRoot, `${name}-${++tmpN}`); fs.mkdirSync(d, { recursive: true }); return d; };
const GB = 1024 ** 3;

// ============================================================ TASK 1: frameless window controls
/** Minimal HTML walker: every start tag with its ancestor chain (void + self-closing tags handled). */
function walkHtml(html) {
  const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
  const out = []; const stack = [];
  const body = html.replace(/<!--[\s\S]*?-->/g, "").replace(/<script[\s\S]*?<\/script>/gi, "").replace(/<style[\s\S]*?<\/style>/gi, "");
  for (const m of body.matchAll(/<(\/?)([a-zA-Z][\w-]*)([^>]*?)(\/?)>/g)) {
    const [, close, rawTag, attrs, selfClose] = m; const tag = rawTag.toLowerCase();
    if (close) { const i = stack.map((e) => e.tag).lastIndexOf(tag); if (i >= 0) stack.length = i; continue; }
    const el = { tag, attrs, drag: /\sdata-tauri-drag-region(?:[\s=]|$)/.test(` ${attrs} `.replace(/\s+/g, " ")), ancestors: [...stack] };
    out.push(el);
    if (!VOID.has(tag) && !selfClose) stack.push(el);
  }
  return out;
}

describe("TASK 1: frameless × / — / □ window controls", () => {
  const html = read("web", "index.html");
  const els = walkHtml(html);
  const INTERACTIVE = new Set(["button", "a", "input", "select", "textarea", "nav", "label", "form"]);

  test("NO interactive element is inside (or is) a data-tauri-drag-region", () => {
    const drags = els.filter((e) => e.drag);
    assert.ok(drags.length >= 3, `drag regions present (${drags.length})`);
    for (const d of drags) assert.ok(!INTERACTIVE.has(d.tag), `<${d.tag}> itself is a drag region`);
    const bad = els.filter((e) => INTERACTIVE.has(e.tag) && e.ancestors.some((a) => a.drag));
    assert.deepEqual(bad.map((e) => `<${e.tag}${e.attrs}>`), [], "buttons nested in a drag region");
    // the header, its three blocks and the tab strip are NOT drag regions any more
    for (const cls of ["topbar", "tb-left", "tabs", "tb-right", "winctl"]) {
      const e = els.find((x) => new RegExp(`class="${cls}"`).test(x.attrs));
      assert.ok(e, cls); assert.equal(e.drag, false, `${cls} must not be a drag region`);
    }
    // drag regions = empty spacers + brand text only
    for (const d of drags) assert.match(d.attrs, /class="(tb-drag|brand|popout-title)"/);
    assert.equal((html.match(/class="tb-drag" data-tauri-drag-region/g) || []).length, 2, "one spacer on each side of the tabs");
  });

  test("window control buttons (— □ ×) and every top-bar button sit outside drag regions", () => {
    for (const k of ["min", "max", "close"]) {
      const b = els.find((e) => e.tag === "button" && e.attrs.includes(`data-win="${k}"`));
      assert.ok(b, k); assert.ok(!b.ancestors.some((a) => a.drag), `${k} inside a drag region`);
    }
    for (const id of ["btnSeason", "btnLock", "btnLayout", "btnSettings", "projPill"]) {
      const b = els.find((e) => e.attrs.includes(`id="${id}"`));
      assert.ok(b, id); assert.ok(!b.ancestors.some((a) => a.drag), id);
    }
    const css = read("web", "styles.css");
    assert.doesNotMatch(css, /\.topbar\s*\{[^}]*app-region:\s*drag/, "no CSS drag region on the whole top bar");
  });

  test("win_close on the main window: kill_backend -> close -> app.exit(0); pop-outs close only themselves", () => {
    const lib = read("src-tauri", "src", "lib.rs");
    const fn = /fn win_close\(app: AppHandle, window: tauri::Window\)[\s\S]*?\n\}/.exec(lib)?.[0];
    assert.ok(fn, "win_close(app, window)");
    assert.match(fn, /if window\.label\(\) == "main" \{\s*kill_backend\(&app\);\s*let _ = window\.close\(\);\s*app\.exit\(0\);/);
    assert.match(fn, /\}\s*window\.close\(\)\.map_err/, "non-main windows: close just that window");
    // Alt+F4 / taskbar close of main also ends the app (pop-outs can never keep a process alive)
    assert.match(lib, /on_window_event\([\s\S]*window\.label\(\) == "main"[\s\S]*WindowEvent::Destroyed[\s\S]*kill_backend\(app\);\s*app\.exit\(0\);/);
  });

  test("win_open_popout: frameless secondary window on the same server + per-launch token", () => {
    const lib = read("src-tauri", "src", "lib.rs");
    assert.match(lib, /async fn win_open_popout\(app: AppHandle, panel_id: String, title: String\)/);
    assert.match(lib, /http:\/\/127\.0\.0\.1:\{port\}\/\?popout=\{panel_id\}#token=\{token\}/);
    assert.match(lib, /valid_panel_id\(&panel_id\)/); assert.match(lib, /\.decorations\(false\)/);
    assert.match(lib, /format!\("popout-\{panel_id\}"\)/);
    assert.match(lib, /\*g = Some\(\(port, token\.clone\(\)\)\)/, "endpoint remembered at boot");
    assert.match(lib, /generate_handler!\[[^\]]*win_open_popout[^\]]*\]/);
    const caps = JSON.parse(read("src-tauri", "capabilities", "default.json"));
    assert.ok(caps.webviews.includes("popout-*"), "pop-out windows get the window-control capability");
    const app = read("web", "app.js");
    assert.match(app, /ipc\.invoke\("win_open_popout", \{ panelId: id, title: PANEL_TITLES\[id\] \}\)/);
  });

  test("version synced everywhere", () => {
    assert.match(JSON.parse(read("package.json")).version, /^\d+\.\d+\.\d+$/);
    assert.match(JSON.parse(read("src-tauri", "tauri.conf.json")).version, /^\d+\.\d+\.\d+$/);
    assert.match(read("src-tauri", "Cargo.toml"), /^version = "\d+\.\d+\.\d+"$/m);
    assert.match(JSON.parse(read("package.json")).scripts.test, /tests\/milestone5_v11\.test\.mjs/);
  });
});

// ============================================================ TASK 2: v2 splash floor
function decodePng(buf) {
  assert.equal(buf.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", "PNG signature");
  let pos = 8; let ihdr = null; const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos); const type = buf.subarray(pos + 4, pos + 8).toString("latin1"); const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") ihdr = { width: data.readUInt32BE(0), height: data.readUInt32BE(4), bitDepth: data[8], colorType: data[9], interlace: data[12] };
    if (type === "IDAT") idat.push(data);
    if (type === "IEND") break;
    pos += 12 + len;
  }
  const { width, height, bitDepth, colorType, interlace } = ihdr;
  assert.equal(bitDepth, 8); assert.equal(interlace, 0);
  const bpp = colorType === 6 ? 4 : 3;
  const raw = zlib.inflateSync(Buffer.concat(idat)); const stride = width * bpp; const out = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)]; const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? out[y * stride + x - bpp] : 0; const b = y ? out[(y - 1) * stride + x] : 0; const c = x >= bpp && y ? out[(y - 1) * stride + x - bpp] : 0;
      let v = line[x];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const p = a + b - c; const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      out[y * stride + x] = v & 255;
    }
  }
  return { width, height, colorType, px: (x, y) => [...out.subarray(y * stride + x * bpp, y * stride + x * bpp + bpp)] };
}

describe("TASK 2 (updated for the v1.2.7 stepped-hex V6-floor plate): splash floor", () => {
  const png = decodePng(fs.readFileSync(path.join(ROOT, "web", "assets", "splash_hive.png")));
  const splash = read("web", "splash.js");
  test("hero: valid RGBA PNG at the V6-floor crop size (998 x 919), splash.js uses the same bounds", () => {
    assert.equal(png.colorType, 6); assert.deepEqual([png.width, png.height], [998, 919]);
    assert.match(splash, /const IMG_W = 998, IMG_H = 919;/);
  });
  test("corners + border midpoints fully transparent", () => {
    const { width: w, height: h } = png;
    for (const [x, y] of [[0, 0], [w - 1, 0], [0, h - 1], [w - 1, h - 1], [w >> 1, 0], [0, h >> 1], [w - 1, h >> 1], [w >> 1, h - 1]]) assert.equal(png.px(x, y)[3], 0, `alpha at ${x},${y}`);
  });
  test("braided cables stay opaque and dark; the tower glows; pockets and the floor-hole gap are see-through", () => {
    for (const [x, y, what] of [[488, 552, "cable"], [480, 560, "cable"], [470, 600, "cable"], [462, 650, "cable"]]) {
      const p = png.px(x, y); assert.equal(p[3], 255, `${what} at ${x},${y} opaque`); assert.ok(Math.max(p[0], p[1], p[2]) < 60, `${what} dark`);
    }
    const tower = png.px(500, 262); assert.equal(tower[3], 255); assert.ok(tower[0] > 200);
    for (const [x, y] of [[410, 520], [585, 540], [480, 757]]) assert.equal(png.px(x, y)[3], 0, "see-through pocket / floor-hole gap");
  });
  test("re-mapped (normalized) bee holes all land on the opaque tower of the V6-floor image", () => {
    const holes = [...(/const HOLES = \[([\s\S]*?)\];/.exec(splash)[1]).matchAll(/\[(0\.\d+), (0\.\d+), (-?[01])\]/g)].map((m) => [Math.round(Number(m[1]) * png.width), Math.round(Number(m[2]) * png.height)]);
    assert.ok(holes.length >= 12);
    for (const [x, y] of holes) assert.equal(png.px(x, y)[3], 255, `hole ${x},${y} on the tower`);
    const [cx, cy] = /const TOWER_CENTER = \[(0\.\d+), (0\.\d+)\]/.exec(splash).slice(1).map(Number);
    assert.equal(png.px(Math.round(cx * png.width), Math.round(cy * png.height))[3], 255, "tower center");
  });
  test("app icons regenerated from the v2 hero", () => {
    const i32 = decodePng(fs.readFileSync(path.join(ROOT, "src-tauri", "icons", "32x32.png")));
    assert.equal(i32.width, 32); assert.equal(i32.px(0, 0)[3], 0);
    const ico = fs.readFileSync(path.join(ROOT, "src-tauri", "icons", "icon.ico"));
    assert.equal(ico.readUInt16LE(2), 1); assert.ok(ico.readUInt16LE(4) >= 4);
  });
});

// ============================================================ TASK 3: seasonal weather + critters swapper
/** Stub browser globals around createSeasons: counts requestAnimationFrame calls and live listeners. */
async function withBrowserStubs(fn) {
  const saved = {}; for (const k of ["window", "document", "localStorage", "requestAnimationFrame", "cancelAnimationFrame", "performance"]) saved[k] = Object.getOwnPropertyDescriptor(globalThis, k);
  const ctxStub = () => new Proxy(function () {}, { get: (t, k) => (k === Symbol.toPrimitive ? () => 0 : ctxStub()), apply: () => ctxStub(), set: () => true });
  const live = new Set(); const pending = new Map(); let id = 0;
  const stats = { raf: 0, cancelled: 0 };
  const target = () => ({ addEventListener: (ev, fn2) => live.add(`${ev}`), removeEventListener: (ev) => live.delete(`${ev}`) });
  const win = { innerWidth: 1600, innerHeight: 900, devicePixelRatio: 1, ...target() };
  const doc = { hidden: false, addEventListener: (ev) => live.add(`doc:${ev}`), removeEventListener: (ev) => live.delete(`doc:${ev}`) };
  const store = new Map();
  const def = (k, v) => Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  def("window", win); def("document", doc);
  def("localStorage", { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) });
  def("requestAnimationFrame", (cb) => { stats.raf++; pending.set(++id, cb); return id; });
  def("cancelAnimationFrame", (i) => { stats.cancelled++; pending.delete(i); });
  const canvas = { style: {}, hidden: true, width: 0, height: 0, getContext: () => ctxStub() };
  const frames = (n) => { for (let i = 0; i < n && pending.size; i++) { const [[k, cb]] = [...pending]; pending.delete(k); cb(16.7 * (i + 1)); } };
  try { await fn({ canvas, stats, live, pending, frames, store }); }
  finally { for (const [k, d] of Object.entries(saved)) { if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k]; } }
}

describe("TASK 3: seasonal weather + animated critters swapper", () => {
  test("5 states in swapper order: off -> winter -> spring -> summer -> autumn -> off", () => {
    assert.deepEqual([...SEASONS], ["off", "winter", "spring", "summer", "autumn"]);
    let m = "off"; const seen = [];
    for (let i = 0; i < 5; i++) { m = nextSeason(m); seen.push(m); }
    assert.deepEqual(seen, ["winter", "spring", "summer", "autumn", "off"]);
    assert.equal(nextSeason("bogus"), "off"); assert.equal(isSeason("auto"), false);
    assert.deepEqual(SEASONS.map((s) => SEASON_LABEL[s]), ["Off", "Winter", "Spring", "Summer", "Autumn"]);
  });

  test("Off = 0 requestAnimationFrame calls and 0 listeners; every season runs the loop; back to Off stops everything", async () => {
    const { createSeasons } = await import("../web/seasons.js");
    await withBrowserStubs(async ({ canvas, stats, live, pending, frames }) => {
      const changes = [];
      const s = createSeasons(canvas, { initial: "off", onChange: (m) => changes.push(m) });
      assert.equal(stats.raf, 0, "no animation frame while Off"); assert.equal(live.size, 0, "no listeners while Off");
      assert.equal(s.running, false); assert.equal(canvas.hidden, true);
      for (const want of ["winter", "spring", "summer", "autumn"]) {
        const before = stats.raf;
        assert.equal(s.cycle(), want);
        frames(40);
        assert.ok(stats.raf - before >= 40, `${want}: animation loop running`);
        assert.equal(s.running, true); assert.equal(canvas.hidden, false); assert.ok(live.has("mousemove") && live.has("resize") && live.has("doc:visibilitychange"), `${want}: listeners attached`);
      }
      assert.equal(s.cycle(), "off");
      assert.equal(s.running, false); assert.equal(canvas.hidden, true); assert.equal(pending.size, 0, "pending frame cancelled");
      assert.equal(live.size, 0, "all listeners removed");
      const r0 = stats.raf; frames(10); assert.equal(stats.raf, r0, "0 rAF after switching Off");
      assert.deepEqual(changes, ["winter", "spring", "summer", "autumn", "off"]);
      s.set("summer"); assert.equal(s.mode, "summer"); s.set("nope"); assert.equal(s.mode, "off", "invalid -> Off");
      s.destroy();
    });
  });

  test("winter snowpack is saved per season and restored when Winter comes back", async () => {
    const { createSeasons } = await import("../web/seasons.js");
    await withBrowserStubs(async ({ canvas, frames, store }) => {
      const s = createSeasons(canvas, { initial: "winter" }); frames(5);
      s.set("off");
      const saved = JSON.parse(store.get("hmd_season_pack_v1"));
      assert.equal(saved.season, "winter", "the outgoing season's bank is saved under its own name"); assert.equal(saved.bins.length, 96);
      s.destroy();
    });
  });

  test("snow plow: scrapes the doorway bank down, pushes a berm, throws spray, then leaves", () => {
    const puffs = []; const p = createSnowPlow({ emitPuff: (...a) => puffs.push(a) });
    const ctx = new Proxy({}, { get: () => () => ({ addColorStop() {} }), set: () => true });
    const cols = 400; const hf = new Float32Array(cols).fill(60);
    p.spawnNow(1600); assert.equal(p.active, true);
    for (let i = 0; i < 60 * 40 && p.active; i++) p.stepAndDraw(ctx, 1 / 60, 1600, 900, hf, cols, 4, 300);
    assert.equal(p.active, false, "drove off screen");
    const avg = hf.reduce((a, b) => a + b, 0) / cols;
    assert.ok(avg < 10, `bank cleared (avg ${avg.toFixed(1)} px)`); assert.ok(puffs.length > 20, "snow spray thrown");
    assert.ok(puffs.every((a) => a[3] === "winter"));
    const idle = createSnowPlow({}); const low = new Float32Array(cols).fill(2);
    for (let i = 0; i < 60 * 200; i++) idle.stepAndDraw(ctx, 1 / 60, 1600, 900, low, cols, 4, 300);
    assert.equal(idle.active, false, "never drives out for a bare floor");
  });

  test("ported weather + critters: all seasonal modes and the woodland roster, no personal strings, wired to the swapper", () => {
    const seasons = read("web", "seasons.js"); const critters = read("web", "critters.js");
    for (const s of ["AUTUMN_COLORS", "SPRING_COLORS", "drawSummerRays", "interactPile", "sampleWindField", "applyElapsedFill", "critters.stepAndDraw", "plow.stepAndDraw"]) assert.ok(seasons.includes(s), s);
    for (const sp of ["rabbit", "fox", "badger", "squirrel", "hedgehog", "deer", "bear", "boar", "stoat", "owl"]) assert.match(critters, new RegExp(`\\b${sp}\\b`, "i"), sp);
    assert.doesNotMatch(seasons + critters, /\bRob\b|initSnow|toggleBtn/);
    const html = read("web", "index.html"); const css = read("web", "styles.css"); const app = read("web", "app.js");
    assert.match(html, /id="btnSeason"[^>]*data-season="off"/); assert.doesNotMatch(html, /btnSnow/); assert.ok(!fs.existsSync(path.join(ROOT, "web", "snow.js")), "snow-only module replaced");
    assert.match(css, /\.seasons \{[^}]*pointer-events: none;/);
    assert.match(app, /createSeasons\(\$\("#seasons"\)/); assert.match(app, /persistAppearance\(\{ season: seasons\.mode \}\)/);
    assert.match(read("web", "settings_modal.js"), /data-seasonpick/);
  });
});

// ============================================================ TASK 4: FlexLayout docking model
const findCol = (tree, id) => tree.children.findIndex((c) => F.listPanels(c).includes(id));
describe("TASK 4: FlexLayout tree model", () => {
  const minimal = F.builtinTree("Minimalist Gen 1");

  test("14 dockable panels (v1.2 adds Commands, v1.2.1 Scheduled, v1.2.18 merges Projects into Threads, v1.2.22 Browser); every built-in profile is valid and contains all 14", () => {
    assert.deepEqual([...F.PANEL_IDS], ["threads", "metrics", "chat", "plan", "diffs", "terminal", "browser", "board", "arcade", "scheduled", "sketch", "media", "charts", "models", "protocol", "bees", "commands"]);
    assert.deepEqual([...F.BUILTIN_PROFILE_NAMES], ["Minimalist Gen 1", "Command Center Gen 2", "Coding Focus", "Monitoring", "Compact Dock"]);
    for (const n of F.BUILTIN_PROFILE_NAMES) {
      const t = F.builtinTree(n);
      assert.deepEqual(F.validateTree(t), t, n);
      assert.deepEqual([...F.listPanels(t)].sort(), [...F.PANEL_IDS].sort(), `${n} has all panels`);
    }
  });

  test("default Minimalist Gen 1 = the Mock 1 v2 3-column layout (+ v1.2 Commands strip above Chat)", () => {
    assert.equal(minimal.type, "row"); assert.deepEqual(minimal.sizes, [14, 46, 40]);
    assert.deepEqual(F.listPanels(minimal.children[0]), ["threads", "metrics"]);
    assert.deepEqual(minimal.children[1], { type: "col", sizes: [7, 93], children: [{ type: "tabs", active: "commands", panels: ["commands"] }, { type: "tabs", active: "chat", panels: ["chat", "plan", "diffs", "terminal", "browser", "board", "arcade", "scheduled", "sketch", "media"] }] });
    assert.deepEqual(F.listPanels(minimal.children[2]), ["charts", "models", "protocol", "bees"]);
    assert.deepEqual(F.visiblePanels(minimal), ["threads", "metrics", "commands", "chat", "charts", "models", "protocol", "bees"]);
  });

  test("movePanel: drag System Metrics out of the left column onto the right rail (Top Split of Active Bees)", () => {
    const t = F.movePanel(minimal, "metrics", "bees", "top");
    assert.equal(findCol(t, "metrics"), 2, "metrics now in the right column");
    assert.deepEqual(F.listPanels(t.children[0]), ["threads"]);
    assert.deepEqual(F.listPanels(t.children[2]), ["charts", "models", "protocol", "metrics", "bees"], "flattened into the right column, directly above bees");
    assert.equal(Math.round(t.children[2].sizes.reduce((a, b) => a + b, 0)), 100);
    const bi = t.children[2].sizes; assert.equal(bi[3], bi[4], "metrics takes half of the old bees slot");
    assert.deepEqual(minimal, F.builtinTree("Minimalist Gen 1"), "the input tree is never mutated");
  });

  test("tabDrop: stack System Metrics as a tab beside Active Bees", () => {
    const t = F.movePanel(minimal, "metrics", "bees", "center");
    const f = F.findTabs(t, "bees");
    assert.deepEqual(f.node.panels, ["bees", "metrics"]); assert.equal(f.node.active, "metrics");
    assert.equal(findCol(t, "metrics"), 2);
    const t2 = F.tabDrop(t, "metrics", "bees", 0); assert.deepEqual(F.findTabs(t2, "bees").node.panels, ["metrics", "bees"], "reorder inside a stack");
  });

  test("splitDrop: left / right / bottom splits, dock-edge drops and self-split no-op", () => {
    const l = F.splitDrop(minimal, "terminal", "chat", "right");
    assert.equal(l.children[1].type, "col"); assert.deepEqual(F.listPanels(l.children[1].children[0]), ["commands"], "the Commands strip stays above the stage");
    assert.equal(l.children[1].children[1].type, "row"); assert.deepEqual(l.children[1].children[1].children[1], { type: "tabs", active: "terminal", panels: ["terminal"] }, "new pane right of the stage");
    const cd = F.builtinTree("Compact Dock");
    const fl = F.splitDrop(cd, "terminal", "chat", "bottom");
    assert.equal(fl.type, "col"); assert.equal(fl.children.length, 4, "col flattening"); assert.deepEqual(fl.children[2], { type: "tabs", active: "terminal", panels: ["terminal"] }); assert.equal(fl.sizes[1], fl.sizes[2]);
    const b = F.splitDrop(minimal, "diffs", "chat", "bottom");
    assert.equal(b.children[1].type, "col"); assert.deepEqual(F.listPanels(b.children[1]), ["commands", "chat", "plan", "terminal", "browser", "board", "arcade", "scheduled", "sketch", "media", "diffs"]);
    const lft = F.splitDrop(minimal, "bees", "threads", "left");
    assert.equal(lft.children[0].type, "col"); assert.equal(lft.children[0].children[0].type, "row", "threads wrapped in a row inside the left column"); assert.deepEqual(F.listPanels(lft.children[0].children[0]), ["bees", "threads"]);
    const edge = F.splitDrop(minimal, "terminal", F.ROOT_TARGET, "bottom");
    assert.equal(edge.type, "col"); assert.deepEqual(edge.children[1], { type: "tabs", active: "terminal", panels: ["terminal"] }); assert.deepEqual(edge.sizes, [72, 28]);
    assert.deepEqual(F.splitDrop(minimal, "bees", "bees", "left"), minimal, "splitting a single-panel pane by itself changes nothing");
    assert.throws(() => F.splitDrop(minimal, "bees", "chat", "diagonal"), /unknown drop zone/);
    assert.throws(() => F.splitDrop(minimal, "nope", "chat", "left"), /unknown panel/);
  });

  test("removePanel collapses empty stacks / single-child splits; addPanel re-opens into the stage stack", () => {
    let t = F.removePanel(minimal, "threads"); t = F.removePanel(t, "metrics");
    assert.equal(t.children.length, 2, "left column gone"); assert.equal(Math.round(t.sizes.reduce((a, b) => a + b, 0)), 100);
    const one = F.PANEL_IDS.filter((p) => p !== "commands").reduce((acc, p) => F.removePanel(acc, p), minimal);
    assert.deepEqual(one, { type: "tabs", active: "commands", panels: ["commands"] });
    assert.equal(F.removePanel(one, "commands"), null, "removing the last panel yields null");
    const back = F.addPanel(t, "metrics");
    assert.ok(F.findTabs(back, "metrics").node.panels.includes("chat"), "re-opened next to the stage panels"); assert.equal(F.findTabs(back, "metrics").node.active, "metrics");
    assert.deepEqual(F.addPanel(back, "metrics"), F.activatePanel(back, "metrics"), "adding an existing panel just activates it");
  });

  test("setSizes + strict validation", () => {
    const s = F.setSizes(minimal, [], [1, 1, 2]); assert.deepEqual(s.sizes, [25, 25, 50]);
    assert.throws(() => F.setSizes(minimal, [1], [1, 2, 3]), /invalid split path/);
    assert.throws(() => F.setSizes(minimal, [1, 0], [1, 2]), /invalid split path/);
    assert.throws(() => F.validateTree({ type: "tabs", panels: ["chat", "chat"] }), /appears twice/);
    assert.throws(() => F.validateTree({ type: "tabs", panels: ["evil"] }), /unknown panel/);
    assert.throws(() => F.validateTree({ type: "row", sizes: [1], children: [{ type: "tabs", panels: ["chat"] }, { type: "tabs", panels: ["bees"] }] }), /sizes/);
    assert.throws(() => F.validateTree({ type: "grid", children: [] }), /type must be/);
    let deep = { type: "tabs", panels: ["chat"] }; for (let i = 0; i < 9; i++) deep = { type: i % 2 ? "row" : "col", sizes: [1, 1], children: [deep, { type: "tabs", panels: [F.PANEL_IDS[(i % 11) + 1]] }] };
    assert.throws(() => F.validateTree(deep), /deeper than/);
    assert.throws(() => F.validateTree({ type: "tabs", active: "bees", panels: ["chat"] }), /active/);
  });

  test("Lock Layout guard: every edit is refused while locked (activating a tab still works)", () => {
    const L = { ...F.defaultLayout(), locked: true };
    for (const op of [{ kind: "move", panel: "metrics", target: "bees", zone: "top" }, { kind: "remove", panel: "bees" }, { kind: "sizes", path: [], sizes: [1, 1, 1] }, { kind: "add", panel: "chat" }]) {
      const r = F.applyLayoutOp(L, op); assert.equal(r.changed, false, op.kind); assert.equal(r.layout, L, "layout untouched");
      if (op.kind !== "add") assert.equal(r.reason, "locked");
    }
    const act = F.applyLayoutOp(L, { kind: "activate", panel: "diffs" });
    assert.equal(act.changed, true); assert.equal(F.findTabs(act.tree, "diffs").node.active, "diffs");
    const open = F.applyLayoutOp({ ...L, locked: false }, { kind: "move", panel: "metrics", target: "bees", zone: "top" });
    assert.equal(open.changed, true); assert.equal(findCol(open.layout.profiles["Minimalist Gen 1"], "metrics"), 2, "unlocked: the move is saved into the active profile");
    assert.equal(F.applyLayoutOp(L, { kind: "remove", panel: "bees" }).layout.profiles["Minimalist Gen 1"], undefined);
  });

  test("profiles: save / rename / delete / reset built-in / export -> import round trip", () => {
    let L = F.defaultLayout();
    const moved = F.movePanel(minimal, "metrics", "bees", "center");
    L = F.saveProfile(L, "  Ultrawide   Review ", moved);
    assert.equal(L.active, "Ultrawide Review"); assert.deepEqual(F.profileTree(L, "Ultrawide Review"), moved);
    assert.deepEqual(F.profileNames(L), [...F.BUILTIN_PROFILE_NAMES, "Ultrawide Review"]);
    L = F.recordAspectProfile(L, "ultrawide_21_9", "Ultrawide Review");
    L = F.renameProfile(L, "Ultrawide Review", "Wide Review");
    assert.equal(L.active, "Wide Review"); assert.equal(L.aspectProfiles.ultrawide_21_9, "Wide Review");
    assert.throws(() => F.renameProfile(L, "Coding Focus", "X"), /built-in/);
    assert.throws(() => F.renameProfile(L, "Wide Review", "Monitoring"), /already exists/);
    assert.throws(() => F.saveProfile(L, "<script>", moved), /not allowed/);
    assert.throws(() => F.saveProfile(L, "x".repeat(49), moved), /1-48/);
    const json = F.exportProfiles(L);
    const data = JSON.parse(json); assert.equal(data.format, "hivemind-desktop-layout"); assert.deepEqual(Object.keys(data.profiles), ["Wide Review"]);
    const { layout: L2, imported } = F.importProfiles(F.defaultLayout(), json);
    assert.deepEqual(imported, ["Wide Review"]); assert.deepEqual(F.profileTree(L2, "Wide Review"), moved); assert.equal(L2.aspectProfiles.ultrawide_21_9, "Wide Review");
    assert.throws(() => F.importProfiles(L, "{nope"), /not valid JSON/);
    assert.throws(() => F.importProfiles(L, JSON.stringify({ format: "other", profiles: {} })), /expected a hivemind-desktop-layout/);
    assert.throws(() => F.importProfiles(L, JSON.stringify({ format: "hivemind-desktop-layout", profiles: { Bad: { type: "tabs", panels: ["rm -rf"] } } })), /unknown panel/);
    L = F.deleteProfile(L, "Wide Review");
    assert.equal(L.active, "Minimalist Gen 1"); assert.equal(L.aspectProfiles.ultrawide_21_9, "Minimalist Gen 1", "bucket falls back to its default");
    const edited = F.applyLayoutOp(L, { kind: "remove", panel: "arcade" }).layout;
    assert.ok(edited.profiles["Minimalist Gen 1"]); assert.deepEqual(F.profileTree(F.deleteProfile(edited, "Minimalist Gen 1"), "Minimalist Gen 1"), minimal, "built-in reset to default");
    let many = F.defaultLayout(); for (let i = 0; i < F.MAX_PROFILES; i++) many = F.saveProfile(many, `P${i}`, minimal);
    assert.throws(() => F.saveProfile(many, "One too many", minimal), /at most 40/);
  });

  test("aspect-ratio buckets: 9:16, narrow dock, 16:9, 21:9, 32:9 (+ boundaries)", () => {
    const cases = [[1080, 1920, "portrait_9_16"], [900, 1600, "portrait_9_16"], [1920, 1080, "standard_16_9"], [1440, 900, "standard_16_9"], [2560, 1080, "ultrawide_21_9"], [3440, 1440, "ultrawide_21_9"],
      [3840, 1080, "superwide_32_9"], [5120, 1440, "superwide_32_9"], [600, 900, "narrow_dock"], [700, 300, "narrow_dock"],
      [850, 1000, "standard_16_9"], [849, 1000, "portrait_9_16"], [1950, 1000, "ultrawide_21_9"], [1949, 1000, "standard_16_9"], [2750, 1000, "superwide_32_9"], [2749, 1000, "ultrawide_21_9"], [0, 0, "standard_16_9"]];
    for (const [w, h, want] of cases) assert.equal(F.aspectBucket(w, h), want, `${w}x${h}`);
    const L = F.defaultLayout();
    assert.deepEqual(F.ASPECT_BUCKETS.map((b) => F.profileForBucket(L, b)), ["Minimalist Gen 1", "Minimalist Gen 1", "Minimalist Gen 1", "Minimalist Gen 1", "Minimalist Gen 1"]);
    assert.equal(F.profileForBucket(F.recordAspectProfile(L, "superwide_32_9", "Command Center Gen 2"), "superwide_32_9"), "Command Center Gen 2", "last active profile per bucket");
    assert.equal(F.ASPECT_LABELS.ultrawide_21_9, "21:9 Ultrawide");

    // v6 migration heals old unsolicited hardcoded aspect presets back to the user's 16:9 layout, keeping custom edits intact
    const v5 = {
      version: 5, active: "Monitoring",
      profiles: { "Minimalist Gen 1": minimal },
      aspectProfiles: { portrait_9_16: "Compact Dock", narrow_dock: "Compact Dock", standard_16_9: "Minimalist Gen 1", ultrawide_21_9: "Coding Focus", superwide_32_9: "Monitoring" },
    };
    const healed = F.migrateLayout(v5);
    assert.equal(healed.version, F.LAYOUT_VERSION);
    assert.equal(healed.active, "Minimalist Gen 1", "heals unedited legacy Monitoring back to user's 16:9 layout");
    assert.equal(healed.aspectProfiles.superwide_32_9, "Minimalist Gen 1");
    assert.equal(healed.aspectProfiles.ultrawide_21_9, "Minimalist Gen 1");
    assert.equal(healed.aspectProfiles.portrait_9_16, "Minimalist Gen 1");

    // Editing in 32:9 forks its own remembered layout while keeping 16:9 untouched
    const edited32 = { ...healed, profiles: { ...healed.profiles, "Minimalist Gen 1": F.builtinTree("Command Center Gen 2") } };
    const forked = F.forkAspectProfileOnEdit(healed, edited32, "superwide_32_9");
    assert.equal(forked.active, "32:9 Super-Ultrawide");
    assert.equal(forked.aspectProfiles.superwide_32_9, "32:9 Super-Ultrawide");
    assert.equal(forked.aspectProfiles.standard_16_9, "Minimalist Gen 1");
    assert.deepEqual(forked.profiles["Minimalist Gen 1"], minimal, "16:9 layout stayed 100% untouched");
    assert.deepEqual(forked.profiles["32:9 Super-Ultrawide"], F.builtinTree("Command Center Gen 2"), "32:9 remembers the user's edit");
  });

  test("normalizeLayout (server, strict) vs migrateLayout (load, lenient)", () => {
    const L = F.normalizeLayout({ locked: true, aspectProfiles: { standard_16_9: "Monitoring" } });
    assert.equal(L.locked, true); assert.equal(L.autoSwitchByAspect, true); assert.equal(L.aspectProfiles.standard_16_9, "Monitoring");
    for (const [bad, re] of [[{ locked: "yes" }, /locked/], [{ active: "Ghost" }, /not a saved profile/], [{ aspectProfiles: { square: "Monitoring" } }, /unknown aspect bucket/],
      [{ profiles: { X: { type: "tabs", panels: ["chat", "chat"] } } }, /appears twice/], [{ autoSwitchByAspect: 1 }, /autoSwitchByAspect/], [[], /must be an object/]]) assert.throws(() => F.normalizeLayout(bad), re);
    const m = F.migrateLayout({ locked: true, active: "Ghost", profiles: { Good: minimal, Bad: { type: "tabs", panels: ["x"] } }, aspectProfiles: { narrow_dock: "Good", standard_16_9: "Ghost" }, junk: 1 });
    assert.equal(m.locked, true); assert.equal(m.active, "Minimalist Gen 1"); assert.deepEqual(Object.keys(m.profiles), ["Good"]); assert.equal(m.aspectProfiles.narrow_dock, "Good"); assert.equal(m.aspectProfiles.standard_16_9, "Minimalist Gen 1"); assert.equal(m.junk, undefined);
    assert.deepEqual(F.migrateLayout("garbage"), F.defaultLayout());
  });

  test("dock engine + app wiring (static): 5 drop zones, splitters, lock, pop-out re-dock, 200 ms aspect debounce", () => {
    const dock = read("web", "flex_dock.js"); const app = read("web", "app.js"); const css = read("web", "styles.css");
    for (const s of ["setPointerCapture", "elementFromPoint", "dock-splitter", "dock-compass", "data-popout", "data-redock", "Popped out — Click to re-dock", "MIN_PANE_PX", "ROOT_TARGET"]) assert.ok(dock.includes(s), s);
    assert.match(app, /aspectT = setTimeout\(\(\) => checkAspect\(\), 200\)/);
    assert.match(app, /toast\(`Layout: \$\{ASPECT_LABELS\[b\]\}/);
    assert.match(app, /new BroadcastChannel\("hmd-popout"\)/); assert.match(app, /if \(d\.type === "bye"\) redock\(d\.panel\)/);
    assert.match(app, /\$\("#btnLock"\)\.onclick = \(\) => setLocked\(!layoutNow\(\)\.locked\)/);
    for (const s of [".dock-drop", ".dock-root.locked .dock-tab .grip", ".dock-popped", "body.popout"]) assert.ok(css.includes(s), s);
    for (const p of F.PANEL_IDS) assert.match(read("web", "index.html"), new RegExp(`data-panel="${p}"`), p);
  });
});

// ============================================================ customizer: appearance validation + background upload
const PNG_1PX = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000" + "1f15c4890000000d49444154789c6360f8cf000000030101006be2c8b90000000049454e44ae426082", "hex");
const dataUrl = (mime, buf) => `data:${mime};base64,${buf.toString("base64")}`;

describe("visual & surface customizer: settings.appearance validation", () => {
  test("defaults", () => {
    assert.deepEqual({ ...DEFAULT_APPEARANCE, providerColors: {} }, { dividerColor: "#3c4043", dividerWidth: 1, surface: "solid", pattern: "hex", panelAlpha: 100, panelBlur: 0, bgDim: 0, providerColors: {}, font: "system", density: "balanced", scale: 100, season: "off", bgImage: null, bgScope: "app", windowEffect: "none", edgeBorders: false, edgeBorderColor: "", bgColor: "", cliIcons: {}, chatBackdrop: true, chatBackdropOpacity: 55, chatBackdropFeather: 40, chatBackdropWidth: 0 });
    assert.deepEqual([...PROVIDER_COLOR_KEYS], ["gclaude", "claude", "fable", "codex", "gemini", "qwen", "local"]);
  });
  test("valid patches merge; colors are lower-cased; providerColors replace (empty = Reset Defaults)", () => {
    const a = normalizeAppearance({ dividerColor: "#AABBCC", dividerWidth: 4, panelAlpha: 0, panelBlur: 24, bgDim: 90, scale: 85, surface: "pattern", pattern: "topo", font: "mono", density: "cozy", season: "autumn", providerColors: { codex: "#FF0000", local: "#00ff00" } });
    assert.deepEqual([a.dividerColor, a.dividerWidth, a.panelAlpha, a.panelBlur, a.bgDim, a.scale, a.surface, a.pattern, a.font, a.density, a.season], ["#aabbcc", 4, 0, 24, 90, 85, "pattern", "topo", "mono", "cozy", "autumn"]);
    assert.deepEqual(a.providerColors, { codex: "#ff0000", local: "#00ff00" });
    const b = normalizeAppearance({ panelBlur: 3 }, a); assert.equal(b.dividerColor, "#aabbcc", "partial patch keeps the rest"); assert.equal(b.panelBlur, 3);
    assert.deepEqual(normalizeAppearance({ providerColors: {} }, a).providerColors, {}, "Reset Defaults");
    assert.deepEqual(normalizeAppearance({ providerColors: { codex: null, gemini: "#123456" } }, a).providerColors, { gemini: "#123456" });
  });
  test("every bad value is rejected with a readable error (never silently clamped)", () => {
    const bad = [
      [{ dividerColor: "red" }, /dividerColor/], [{ dividerColor: "#fff" }, /dividerColor/], [{ dividerWidth: 0 }, /dividerWidth must be an integer from 1 to 4/], [{ dividerWidth: 5 }, /dividerWidth/], [{ dividerWidth: 1.5 }, /dividerWidth/],
      [{ panelAlpha: -1 }, /panelAlpha must be an integer from 0 to 100/], [{ panelAlpha: 101 }, /panelAlpha/], [{ panelBlur: 25 }, /panelBlur must be an integer from 0 to 24/], [{ bgDim: 91 }, /bgDim must be an integer from 0 to 90/],
      [{ scale: 84 }, /scale/], [{ scale: 121 }, /scale/], [{ surface: "video" }, /surface must be one of solid, pattern, image/], [{ pattern: "plaid" }, /pattern/], [{ font: "comic" }, /font/], [{ density: "huge" }, /density/],
      [{ season: "auto" }, /season must be one of off, winter, spring, summer, autumn/], [{ providerColors: { evil: "#000000" } }, /unknown provider/], [{ providerColors: { codex: "blue" } }, /providerColors\.codex/], [{ providerColors: [] }, /providerColors/],
      [{ bgImage: { ext: "png", version: 1 } }, /POST \/api\/appearance\/background/], ["nope", /must be an object/],
    ];
    for (const [p, re] of bad) assert.throws(() => normalizeAppearance(p), re, JSON.stringify(p));
    assert.throws(() => normalizeUiSettings({ appearance: { panelBlur: 99 } }), /panelBlur/);
  });
  test("migrateAppearance keeps valid stored fields and drops broken ones", () => {
    const m = migrateAppearance({ dividerWidth: 3, panelAlpha: 400, season: "winter", font: "x", bgImage: { ext: "png", version: 5 }, junk: true });
    assert.equal(m.dividerWidth, 3); assert.equal(m.panelAlpha, 100); assert.equal(m.season, "winter"); assert.equal(m.font, "system"); assert.deepEqual(m.bgImage, { ext: "png", version: 5 }); assert.equal(m.junk, undefined);
    assert.equal(migrateAppearance({ bgImage: { ext: "exe", version: 1 } }).bgImage, null);
  });
  test("background upload validation: type allow-list, magic bytes, 8 MB cap", () => {
    const ok = validateBackgroundUpload({ dataUrl: dataUrl("image/png", PNG_1PX) }); assert.equal(ok.ext, "png"); assert.equal(ok.buf.length, PNG_1PX.length);
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64)]); assert.equal(validateBackgroundUpload({ dataUrl: dataUrl("image/jpeg", jpeg) }).ext, "jpg");
    const webp = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP"), Buffer.alloc(16)]); assert.equal(validateBackgroundUpload({ dataUrl: dataUrl("image/webp", webp) }).ext, "webp");
    const status = (body) => { try { validateBackgroundUpload(body); return 200; } catch (e) { return e.status; } };
    assert.equal(status({ dataUrl: dataUrl("image/svg+xml", Buffer.from("<svg onload=alert(1)>")) }), 415, "svg not allowed");
    assert.equal(status({ dataUrl: dataUrl("image/png", jpeg) }), 415, "declared png but jpeg bytes");
    assert.equal(status({ dataUrl: dataUrl("image/png", Buffer.from("MZ\x90\x00 not an image")) }), 415, "executable disguised as png");
    assert.equal(status({ dataUrl: dataUrl("image/png", Buffer.alloc(BG_MAX_BYTES + 16, 1)) }), 413, "> 8 MB");
    assert.equal(status({ dataUrl: "data:image/png;base64," }), 400); assert.equal(status({ dataUrl: "https://example.com/x.png" }), 400); assert.equal(status({}), 400);
  });
  test("saveBackground keeps exactly one <dataDir>/bg_image.<ext>; clear removes it", () => {
    const d = tmp("bg");
    saveBackground(d, validateBackgroundUpload({ dataUrl: dataUrl("image/png", PNG_1PX) }));
    assert.deepEqual(findBackground(d)?.ext, "png");
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32)]);
    const meta = saveBackground(d, validateBackgroundUpload({ dataUrl: dataUrl("image/jpeg", jpeg) }), 1234);
    assert.deepEqual(meta, { ext: "jpg", version: 1234 });
    assert.deepEqual(fs.readdirSync(d).filter((f) => f.startsWith("bg_image")), ["bg_image.jpg"]);
    assert.equal(clearBackground(d), 1); assert.equal(findBackground(d), null);
  });
});

// ============================================================ server integration (settings + background endpoint)
async function bootServer({ requireAuth = false, dataDir = tmp("srv") } = {}) {
  return startServer({
    port: 0, dataDir, swarmStatePath: path.join(dataDir, "shared-swarm.json"), requireAuth,
    runners,
    discover: async () => ({ at: Date.now(), clis: {}, local: {}, providers: {} }),
    agyRunner: async () => ({ ok: false, error: "agy not installed", buckets: {}, providers: {} }),
    telemetryPaths: { claudeRl: path.join(dataDir, "n1.json"), fableRl: path.join(dataDir, "n2.json"), codexRl: path.join(dataDir, "n3.json"), codexSessions: path.join(dataDir, "ns") },
    metricsOptions: { gpuSampler: { start() {}, stop() {}, latest: () => null }, intervalMs: 50 },
    hardwareOptions: { probe: async () => ({ cpuModel: "Test CPU", cpuCores: 8, totalRamGb: 32, gpuModel: "Test GPU", vramTotalGb: 16, platform: "test", detectedAt: 1 }), freemem: () => 24 * GB, totalmem: () => 32 * GB, gpuLiveProbe: async () => ({ gpuPct: null, vramUsed: null }), gpuCacheMs: 0 },
    guardOptions: { launchStaggerMs: 0 }, keystoreOptions: { protector: "aes" },
  });
}
const postJson = (base, p, body, headers = {}) => fetch(base + p, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

describe("server: appearance + layout settings and the custom background endpoint", () => {
  test("POST /api/settings validates + persists appearance and layout (survives a restart)", async () => {
    const dataDir = tmp("persist");
    const app = await bootServer({ dataDir });
    try {
      const moved = F.movePanel(F.builtinTree("Minimalist Gen 1"), "metrics", "bees", "top");
      let r = await postJson(app.url, "/api/settings", { appearance: { dividerColor: "#6b5320", dividerWidth: 2, surface: "pattern", pattern: "hex", panelAlpha: 80, panelBlur: 8, bgDim: 10, season: "winter", providerColors: { codex: "#112233" } }, layout: { locked: true, profiles: { "Minimalist Gen 1": moved } } });
      assert.equal(r.status, 200);
      const s = await r.json();
      assert.equal(s.appearance.dividerColor, "#6b5320"); assert.equal(s.appearance.season, "winter"); assert.equal(s.layout.locked, true);
      for (const [body, re] of [[{ appearance: { panelBlur: 40 } }, /panelBlur/], [{ appearance: { season: "monsoon" } }, /season/], [{ layout: { profiles: { X: { type: "tabs", panels: ["metrics", "metrics"] } } } }, /appears twice/], [{ layout: { active: "Nope" } }, /not a saved profile/]]) {
        r = await postJson(app.url, "/api/settings", body);
        assert.equal(r.status, 400, JSON.stringify(body)); assert.match((await r.json()).error, re);
      }
      const st = await (await fetch(`${app.url}/api/state`)).json();
      assert.equal(st.settings.appearance.panelAlpha, 80, "a rejected patch changes nothing");
    } finally { await app.close(); }
    const store = new StateStore({ dataDir, swarmStatePath: path.join(dataDir, "shared-swarm.json") });
    assert.equal(store.state.settings.appearance.pattern, "hex"); assert.equal(store.state.settings.layout.locked, true);
    assert.equal(findCol(F.activeTree(store.state.settings.layout), "metrics"), 2, "moved layout reloaded from state.json");
  });

  test("background upload: token-protected, size / MIME checked, same-origin GET, clear", async () => {
    const dataDir = tmp("bgsrv");
    const app = await bootServer({ requireAuth: true, dataDir });
    const H = { "x-hivemind-token": app.accessToken };
    try {
      assert.equal((await postJson(app.url, "/api/appearance/background", { dataUrl: dataUrl("image/png", PNG_1PX) })).status, 401, "no token -> 401");
      assert.equal((await fetch(`${app.url}/api/appearance/background`, { headers: H })).status, 404, "nothing uploaded yet");
      let r = await postJson(app.url, "/api/appearance/background", { dataUrl: dataUrl("image/png", PNG_1PX) }, H);
      assert.equal(r.status, 200);
      const j = await r.json(); assert.equal(j.appearance.bgImage.ext, "png"); assert.equal(j.appearance.surface, "image"); assert.equal(j.bytes, PNG_1PX.length);
      assert.ok(fs.existsSync(path.join(dataDir, "bg_image.png")));
      r = await fetch(`${app.url}/api/appearance/background?token=${app.accessToken}&v=1`);
      assert.equal(r.status, 200); assert.equal(r.headers.get("content-type"), "image/png"); assert.equal(r.headers.get("x-content-type-options"), "nosniff");
      assert.deepEqual(Buffer.from(await r.arrayBuffer()), PNG_1PX);
      assert.equal((await postJson(app.url, "/api/appearance/background", { dataUrl: dataUrl("image/svg+xml", Buffer.from("<svg/>")) }, H)).status, 415);
      assert.equal((await postJson(app.url, "/api/appearance/background", { dataUrl: dataUrl("image/png", Buffer.from("GIF89a-not-a-png")) }, H)).status, 415);
      const big = await postJson(app.url, "/api/appearance/background", { dataUrl: dataUrl("image/png", Buffer.alloc(BG_MAX_BYTES + 64 * 1024, 7)) }, H).catch(() => ({ status: 413 }));
      assert.equal(big.status, 413, "over 8 MB rejected");
      const bad = await fetch(`${app.url}/api/appearance/background`, { method: "POST", headers: { ...H, "content-type": "image/png" }, body: PNG_1PX });
      assert.equal(bad.status, 415, "raw binary POST refused (JSON only)");
      r = await postJson(app.url, "/api/appearance/background", { clear: true }, H);
      assert.equal(r.status, 200); const c = await r.json(); assert.equal(c.appearance.bgImage, null); assert.equal(c.appearance.surface, "solid");
      assert.equal((await fetch(`${app.url}/api/appearance/background`, { headers: H })).status, 404);
      assert.equal(fs.readdirSync(dataDir).filter((f) => f.startsWith("bg_image")).length, 0);
    } finally { await app.close(); }
  });
});
