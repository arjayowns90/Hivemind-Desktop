// v1.3.8 Whole-ZONE backgrounds: Global, Left Sidebar, Right Sidebar and Main Chat only (no per-card targets).
//  (a) storage / API: zoneBackgrounds validation, zone image keys, StateStore persistence, HTTP zone uploads
//  (b) one-time migration: legacy Bees panel bg -> Right Sidebar (image copied, never deleted; never overwrites an
//      existing Right Sidebar bg; never re-runs), legacy Chat panel bg -> Main Chat, legacy cards never render
//  (c) Main Chat precedence: this chat > this project > Main Chat zone > Global
//  (d) UI wiring: sidebar zone detection, ONE layer on the whole sidebar column, right-click menus edit the whole zone,
//      CSS guard (static, no hover will-change / backdrop-filter churn), headless Chrome pixel proof incl. Auto-Hide
// Synthetic temp data only: never the real app state, never the network, never a real credential.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { effectiveChatBg, effectiveZoneBg, zoneBgSummary, sidebarZoneCells, zoneHostOf, zoneOfPanel, createBackgrounds, BG_ZONE_IDS as WEB_ZONES } from "../web/bg_slideshow.js";
import { panelMenu } from "../web/menu_items.js";
import { normalizeZoneBackgrounds, migrateZoneBackgrounds, copyPanelImage, findPanelImage, bgImageKey, bgZoneId, BG_ZONE_IDS, allowedSlideFolders } from "../server/backgrounds.mjs";
import { StateStore } from "../server/state_store.mjs";
import { rmDirRetry, findBrowser } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const mkTmp = (n) => fs.mkdtempSync(path.join(process.env.HMD_PROOF_TMP || os.tmpdir(), `hmd-v138z-${n}-`));
const BROWSER = findBrowser();

// tiny flat-colour PNG writer / reader (synthetic test images only)
const CRC = (() => { const t = new Int32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; } return t; })();
const crc32 = (buf) => { let c = -1; for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0; };
const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type, "latin1"), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td)); return Buffer.concat([len, td, crc]); };
function flatPng(w, h, r, g, b) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = y * (w * 3 + 1) + 1 + x * 3; raw[i] = r; raw[i + 1] = g; raw[i + 2] = b; }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
function decodePng(buf) {
  let pos = 8; let w = 0; let h = 0; let ct = 0; const idat = [];
  while (pos < buf.length) { const len = buf.readUInt32BE(pos); const type = buf.subarray(pos + 4, pos + 8).toString("latin1"); const data = buf.subarray(pos + 8, pos + 8 + len); if (type === "IHDR") { w = data.readUInt32BE(0); h = data.readUInt32BE(4); ct = data[9]; } else if (type === "IDAT") idat.push(data); else if (type === "IEND") break; pos += 12 + len; }
  const bpp = ct === 6 ? 4 : 3; const raw = zlib.inflateSync(Buffer.concat(idat)); const stride = w * bpp; const out = Buffer.alloc(h * stride);
  const paeth = (a, b, c) => { const p = a + b - c; const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); return pa <= pb && pa <= pc ? a : pb <= pc ? b : c; };
  for (let y = 0; y < h; y++) { const f = raw[y * (stride + 1)]; const rIn = y * (stride + 1) + 1; const rOut = y * stride; for (let x = 0; x < stride; x++) { const v = raw[rIn + x]; const a = x >= bpp ? out[rOut + x - bpp] : 0; const b = y > 0 ? out[rOut - stride + x] : 0; const c = x >= bpp && y > 0 ? out[rOut - stride + x - bpp] : 0; out[rOut + x] = (v + (f === 0 ? 0 : f === 1 ? a : f === 2 ? b : f === 3 ? ((a + b) >> 1) : paeth(a, b, c))) & 0xff; } }
  return { w, h, at(x, y) { const i = Math.round(y) * stride + Math.round(x) * bpp; return [out[i], out[i + 1], out[i + 2]]; } };
}

// ---------------------------------------------------------------- minimal fake DOM (enough for the dock zone logic)
class FakeEl {
  constructor(cls = "", data = {}) {
    this._cls = new Set(String(cls).split(/\s+/).filter(Boolean)); this.dataset = { ...data }; this.children = []; this.parentElement = null; this._root = false; this._props = new Map(); this.attrs = {};
    const self = this;
    this.classList = { contains: (c) => self._cls.has(c), add: (...c) => c.forEach((x) => self._cls.add(x)), remove: (...c) => c.forEach((x) => self._cls.delete(x)), toggle: (c, on) => (on ?? !self._cls.has(c) ? self._cls.add(c) : self._cls.delete(c)) };
    this.style = { setProperty: (k, v) => self._props.set(k, String(v)), removeProperty: (k) => self._props.delete(k), getPropertyValue: (k) => self._props.get(k) || "" };
  }
  get className() { return [...this._cls].join(" "); } set className(v) { this._cls = new Set(String(v).split(/\s+/).filter(Boolean)); }
  get offsetWidth() { return 100; }
  get isConnected() { let e = this; while (e) { if (e._root) return true; e = e.parentElement; } return false; }
  setAttribute(k, v) { this.attrs[k] = v; }
  appendChild(c) { c.parentElement?.children.splice(c.parentElement.children.indexOf(c), 1); c.parentElement = this; this.children.push(c); return c; }
  prepend(c) { c.parentElement?.children.splice(c.parentElement.children.indexOf(c), 1); c.parentElement = this; this.children.unshift(c); }
  remove() { if (this.parentElement) { this.parentElement.children.splice(this.parentElement.children.indexOf(this), 1); this.parentElement = null; } }
  get firstElementChild() { return this.children[0] || null; }
  _all() { const out = []; const walk = (e) => { for (const c of e.children) { out.push(c); walk(c); } }; walk(this); return out; }
  _match(sel) { const m = /^\.([\w-]+)(?:\[data-([\w-]+)\])?$/.exec(sel); if (!m) return false; if (!this._cls.has(m[1])) return false; if (!m[2]) return true; const k = m[2].replace(/-(\w)/g, (_, c) => c.toUpperCase()); return this.dataset[k] != null; }
  querySelectorAll(sel) { return this._all().filter((e) => e._match(sel)); }
  querySelector() { return null; }
}
const pane = (id) => { const p = new FakeEl("dock-pane", { active: id }); p.appendChild(new FakeEl("dock-body")); return p; };
const cell = (child) => { const c = new FakeEl("dock-cell"); c.appendChild(child); return c; };
const split = (dir, ...cells) => { const s = new FakeEl(`dock-split ${dir}`); cells.forEach((c, i) => { if (i) s.appendChild(new FakeEl("dock-splitter")); s.appendChild(c); }); return s; };
/** #dock: [Left: threads] | [Centre col: protocol / chat] | [Right col: bees / models] */
function fakeDock() {
  const root = new FakeEl("dock-root"); root._root = true;
  const cL = cell(pane("threads"));
  const cC = cell(split("col", cell(pane("protocol")), cell(pane("chat"))));
  const rightCol = split("col", cell(pane("bees")), cell(pane("models")));
  const cR = cell(rightCol);
  root.appendChild(split("row", cL, cC, cR));
  return { root, cL, cC, cR, rightCol };
}
const fakeDoc = (root) => ({ addEventListener() {}, body: { dataset: {} }, getElementById: (id) => (id === "dock" ? root : null), querySelector: () => null, querySelectorAll: () => [], createElement: () => new FakeEl() });

// ============================================================ (a) storage / API
describe("v1.3.8 (a) zone storage + API", () => {
  test("zone ids, aliases, image keys and validation (per-card ids refused)", () => {
    assert.deepEqual([...BG_ZONE_IDS], ["left_sidebar", "right_sidebar", "main_chat"]); assert.deepEqual([...WEB_ZONES], [...BG_ZONE_IDS], "client and server agree");
    assert.equal(bgZoneId("right"), "right_sidebar"); assert.equal(bgZoneId("bees"), null); assert.equal(bgZoneId("constructor"), null);
    assert.equal(bgImageKey("zone", "left_sidebar"), "z-left_sidebar"); assert.equal(bgImageKey("zone", "../x"), null);
    const z = normalizeZoneBackgrounds({ right_sidebar: { mode: "none" }, left: { mode: "none", opacity: 60 } });
    assert.deepEqual(z, { right_sidebar: { mode: "none" }, left_sidebar: { mode: "none", opacity: 60 } });
    assert.throws(() => normalizeZoneBackgrounds({ bees: { mode: "none" } }), /unknown zone/);
    assert.throws(() => normalizeZoneBackgrounds({ left_sidebar: { mode: "spin" } }), /mode/);
    assert.deepEqual(normalizeZoneBackgrounds({ right_sidebar: null }, z), { left_sidebar: { mode: "none", opacity: 60 } });
    assert.deepEqual(allowedSlideFolders({ zoneBackgrounds: { left_sidebar: { folder: "L" } } }), ["L"]);
  });
  test("HTTP: zone uploads + settings patches; per-card targets refused; token required", async () => {
    const demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["alpha-app"] }, serverOptions: { requireAuth: true } });
    try {
      const H = { "x-hivemind-token": demo.app.accessToken, "content-type": "application/json" };
      const post = (p, b) => fetch(`${demo.url}${p}`, { method: "POST", headers: H, body: JSON.stringify(b) });
      const dataUrl = `data:image/png;base64,${flatPng(8, 8, 0, 0, 255).toString("base64")}`;
      for (const zone of BG_ZONE_IDS) {
        const r = await (await post("/api/bg/panel-image", { scope: "zone", targetId: zone, dataUrl })).json();
        assert.equal(r.zoneBackgrounds[zone].mode, "image"); assert.equal(r.zoneBackgrounds[zone].imagePath, `z-${zone}.png`);
        assert.equal((await fetch(`${demo.url}/api/bg/panel-image?scope=zone&id=${zone}`, { headers: H })).status, 200);
      }
      assert.equal((await fetch(`${demo.url}/api/bg/panel-image?scope=zone&id=left_sidebar`)).status, 401, "token required");
      assert.equal((await post("/api/bg/panel-image", { scope: "zone", targetId: "bees", dataUrl })).status, 400);
      assert.equal((await post("/api/bg/panel-image", { panelId: "bees", dataUrl })).status, 400, "legacy per-card upload refused");
      assert.equal((await post("/api/settings", { panelBackgrounds: { bees: { mode: "none" } } })).status, 400, "legacy per-card patch refused");
      const s = await (await post("/api/settings", { zoneBackgrounds: { right_sidebar: { mode: "none" }, left_sidebar: null } })).json();
      assert.equal(s.zoneBackgrounds.right_sidebar.mode, "none"); assert.equal(s.zoneBackgrounds.left_sidebar, undefined);
      const cl = await (await post("/api/bg/panel-image", { scope: "zone", targetId: "main_chat", clear: true })).json();
      assert.equal(cl.zoneBackgrounds.main_chat, undefined);
      assert.equal(findPanelImage(demo.dataDir, "z-main_chat"), null, "cleared zone image is removed");
    } finally { try { await demo.close(); } catch { /* closed */ } await rmDirRetry(demo.dataDir); }
  });
});

// ============================================================ (b) one-time migration
describe("v1.3.8 (b) Bees -> Right Sidebar one-time migration", () => {
  test("pure: Bees slideshow / image -> Right Sidebar, Chat -> Main Chat, never overwrites, never re-runs", () => {
    const calls = [];
    const copyImage = (from, to) => { calls.push([from, to]); return { imagePath: `${to}.png` }; };
    const legacy = { panelBackgrounds: { bees: { mode: "slideshow", folder: "C:\\Art", intervalSec: 30, transition: "blur", opacity: 70 }, chat: { mode: "image", imagePath: "chat.png", imageVersion: 4 }, models: { mode: "none" } } };
    const a = migrateZoneBackgrounds(legacy, { copyImage });
    assert.deepEqual(a.zoneBackgrounds.right_sidebar, { mode: "slideshow", folder: "C:\\Art", intervalSec: 30, transition: "blur", opacity: 70 }, "settings preserved");
    assert.deepEqual(a.zoneBackgrounds.main_chat, { mode: "image", imagePath: "z-main_chat.png", imageVersion: 4 });
    assert.deepEqual(calls, [["chat", "z-main_chat"]], "only image entries are copied");
    assert.equal(a.zoneBackgrounds.left_sidebar, undefined, "other cards are not promoted");
    assert.deepEqual(a.moved, [["bees", "right_sidebar"], ["chat", "main_chat"]]); assert.equal(a.bgZonesMigrated, true);
    // Right Sidebar already has a background -> untouched
    const keep = { mode: "none" };
    const b = migrateZoneBackgrounds({ ...legacy, zoneBackgrounds: { right_sidebar: keep } }, { copyImage });
    assert.deepEqual(b.zoneBackgrounds.right_sidebar, keep); assert.ok(!b.moved.some(([p]) => p === "bees"));
    // already migrated -> nothing happens (a later cleared Right Sidebar is never refilled)
    const c = migrateZoneBackgrounds({ ...legacy, bgZonesMigrated: true }, { copyImage });
    assert.deepEqual(c.zoneBackgrounds, {}); assert.equal(c.changed, false);
    // a missing legacy image file -> the image entry is skipped (never a broken zone)
    const d = migrateZoneBackgrounds({ panelBackgrounds: { bees: { mode: "image", imagePath: "bees.png" } } }, { copyImage: () => null });
    assert.equal(d.zoneBackgrounds.right_sidebar, undefined);
  });
  test("copyPanelImage copies (never moves / overwrites)", () => {
    const dir = mkTmp("copy");
    try {
      fs.mkdirSync(path.join(dir, "panel_bg")); const png = flatPng(4, 4, 1, 2, 3);
      fs.writeFileSync(path.join(dir, "panel_bg", "bees.png"), png);
      assert.deepEqual(copyPanelImage(dir, "bees", "z-right_sidebar"), { imagePath: "z-right_sidebar.png" });
      assert.ok(fs.existsSync(path.join(dir, "panel_bg", "bees.png")), "source kept");
      assert.deepEqual(fs.readFileSync(path.join(dir, "panel_bg", "z-right_sidebar.png")), png);
      fs.writeFileSync(path.join(dir, "panel_bg", "z-right_sidebar.png"), Buffer.from("KEEP"));
      assert.deepEqual(copyPanelImage(dir, "bees", "z-right_sidebar"), { imagePath: "z-right_sidebar.png" });
      assert.equal(fs.readFileSync(path.join(dir, "panel_bg", "z-right_sidebar.png"), "utf8"), "KEEP", "existing target never overwritten");
      assert.equal(copyPanelImage(dir, "models", "z-right_sidebar"), null, "missing source");
      assert.equal(copyPanelImage(dir, "bees", "z-../x"), null, "bad target key");
    } finally { rmDirRetry(dir); }
  });
  const legacyStore = (dir, settingsPatch, files = {}) => {
    const dataDir = path.join(dir, "data"); const mk = () => new StateStore({ dataDir, swarmStatePath: path.join(dataDir, "swarm.json") });
    mk().save();
    const sp = path.join(dataDir, "state.json"); const st = JSON.parse(fs.readFileSync(sp, "utf8"));
    delete st.settings.bgZonesMigrated; delete st.settings.zoneBackgrounds; Object.assign(st.settings, settingsPatch);
    fs.writeFileSync(sp, JSON.stringify(st));
    fs.mkdirSync(path.join(dataDir, "panel_bg"), { recursive: true });
    for (const [n, b] of Object.entries(files)) fs.writeFileSync(path.join(dataDir, "panel_bg", n), b);
    return { dataDir, mk };
  };
  test("StateStore start-up: Bees image -> Right Sidebar (file copied, legacy kept), persisted, runs once", () => {
    const dir = mkTmp("mig");
    try {
      const png = flatPng(4, 4, 9, 9, 9);
      const { dataDir, mk } = legacyStore(dir, { panelBackgrounds: { bees: { mode: "image", imagePath: "bees.png", imageVersion: 3, opacity: 80 }, threads: { mode: "none" } } }, { "bees.png": png });
      const s1 = mk();
      assert.deepEqual(s1.state.settings.zoneBackgrounds.right_sidebar, { mode: "image", imagePath: "z-right_sidebar.png", imageVersion: 3, opacity: 80 });
      assert.deepEqual(s1.bgZoneMigration, [["bees", "right_sidebar"]]);
      assert.ok(fs.existsSync(path.join(dataDir, "panel_bg", "bees.png")), "the user's original image is never deleted");
      assert.deepEqual(fs.readFileSync(path.join(dataDir, "panel_bg", "z-right_sidebar.png")), png);
      assert.ok(s1.state.settings.panelBackgrounds.bees, "legacy entry kept on disk (non-destructive) but never rendered");
      const onDisk = JSON.parse(fs.readFileSync(path.join(dataDir, "state.json"), "utf8")).settings;
      assert.equal(onDisk.bgZonesMigrated, true); assert.equal(onDisk.zoneBackgrounds.right_sidebar.imagePath, "z-right_sidebar.png", "saved right away");
      // the user clears the Right Sidebar: a restart must NOT bring the Bees background back
      s1.updateSettings({ zoneBackgrounds: { right_sidebar: null } });
      const s2 = mk();
      assert.equal(s2.state.settings.zoneBackgrounds.right_sidebar, undefined, "one-time only");
      assert.deepEqual(s2.bgZoneMigration, []);
    } finally { rmDirRetry(dir); }
  });
  test("StateStore start-up: an existing Right Sidebar background is never overwritten by Bees", () => {
    const dir = mkTmp("keep");
    try {
      const { dataDir, mk } = legacyStore(dir, { panelBackgrounds: { bees: { mode: "image", imagePath: "bees.png", imageVersion: 3 } }, zoneBackgrounds: { right_sidebar: { mode: "slideshow", folder: "C:\\Mine" } } }, { "bees.png": flatPng(4, 4, 1, 1, 1) });
      const s = mk();
      assert.deepEqual(s.state.settings.zoneBackgrounds.right_sidebar, { mode: "slideshow", folder: "C:\\Mine" });
      assert.equal(fs.existsSync(path.join(dataDir, "panel_bg", "z-right_sidebar.png")), false, "no copy made");
      assert.equal(s.state.settings.bgZonesMigrated, true);
    } finally { rmDirRetry(dir); }
  });
});

// ============================================================ (c) Main Chat precedence
describe("v1.3.8 (c) Main Chat precedence: chat > project > Main Chat zone > Global", () => {
  const S = {
    bgSlideshow: { intervalSec: 60 },
    zoneBackgrounds: { main_chat: { mode: "slideshow", folder: "ZONE" }, left_sidebar: { mode: "none" } },
    projectBackgrounds: { p1: { mode: "slideshow", folder: "PROJ" } },
    threadBackgrounds: { t1: { mode: "image", imagePath: "t-t1.png", imageVersion: 2 } },
    panelBackgrounds: { chat: { mode: "slideshow", folder: "LEGACY" } },
  };
  test("every level wins over the next one", () => {
    const at = (s, ctx) => { const e = effectiveChatBg(s, ctx); return e.source === "global" ? "global" : `${e.source}:${e.folder || e.imagePath}`; };
    assert.equal(at(S, { threadId: "t1", projectId: "p1" }), "thread:t-t1.png");
    assert.equal(at(S, { threadId: "t2", projectId: "p1" }), "project:PROJ");
    assert.equal(at(S, { threadId: "t2", projectId: "p9" }), "zone:ZONE");
    assert.equal(at({ ...S, zoneBackgrounds: {} }, { threadId: "t2", projectId: "p9" }), "global", "legacy panelBackgrounds.chat is never used");
    assert.equal(at({ ...S, threadBackgrounds: { t1: { mode: "global" } } }, { threadId: "t1", projectId: "p1" }), "project:PROJ", "mode global = next level");
    assert.equal(effectiveChatBg(S, { threadId: "t2", projectId: "p9" }).ownerId, "main_chat");
    assert.equal(zoneBgSummary("main_chat", S), "Slideshow · ZONE (+ subfolders) · 1m");
    assert.equal(effectiveZoneBg("right_sidebar", S).source, "global"); assert.equal(effectiveZoneBg("left_sidebar", S).mode, "none");
  });
});

// ============================================================ (d) UI wiring
describe("v1.3.8 (d) zone UI wiring", () => {
  test("sidebar zones = the outermost left / right dock columns without the chat", () => {
    const { root, cL, cR, rightCol } = fakeDock();
    const z = sidebarZoneCells(root);
    assert.deepEqual(z.left_sidebar, [cL]); assert.deepEqual(z.right_sidebar, [cR], "the whole right column, not its inner cards");
    assert.equal(zoneHostOf(cR), rightCol);
    assert.equal(zoneOfPanel("bees", root), "right_sidebar"); assert.equal(zoneOfPanel("models", root), "right_sidebar");
    assert.equal(zoneOfPanel("threads", root), "left_sidebar"); assert.equal(zoneOfPanel("protocol", root), null, "centre panel");
    assert.equal(zoneOfPanel("chat", root), "main_chat"); assert.equal(zoneOfPanel("chat:t1", root), "main_chat");
  });
  test("one layer on the whole Right Sidebar column; cards get none; clearing removes it", () => {
    const { root, rightCol } = fakeDock();
    let settings = { zoneBackgrounds: { right_sidebar: { mode: "image", imagePath: "z-right_sidebar.png", imageVersion: 3 } }, panelBackgrounds: { bees: { mode: "image", imagePath: "bees.png" } } };
    const bg = createBackgrounds({ api: async () => ({}), getSettings: () => settings, doc: fakeDoc(root) });
    bg.watchDock(root); bg.apply(settings);
    assert.ok(rightCol.classList.contains("zbg-host")); assert.equal(rightCol.dataset.zbg, "image"); assert.equal(rightCol.dataset.zbgZone, "right_sidebar");
    const layer = rightCol.firstElementChild;
    assert.ok(layer.classList.contains("zbg-layer") && layer.classList.contains("bgs-host"));
    assert.match(layer.style.getPropertyValue("--bgs-a") + layer.style.getPropertyValue("--bgs-b"), /scope=zone&id=right_sidebar&v=3/);
    assert.equal(root.querySelectorAll(".zbg-layer").length, 1, "exactly one layer for the zone");
    for (const p of root.querySelectorAll(".dock-pane[data-active]")) for (const b of p.children) assert.equal(b.dataset.pbg, undefined, `${p.dataset.active}: no per-card background (legacy bees ignored)`);
    assert.deepEqual(bg.zoneHosts("right_sidebar"), [rightCol]);
    bg.apply(settings); assert.equal(root.querySelectorAll(".zbg-layer").length, 1, "idempotent");
    settings = { zoneBackgrounds: {} }; bg.apply(settings);
    assert.equal(root.querySelectorAll(".zbg-layer").length, 0); assert.ok(!rightCol.classList.contains("zbg-host")); assert.equal(rightCol.dataset.zbg, undefined);
  });
  test("right-click Background ▸ anywhere in a sidebar edits that whole zone", () => {
    const { root } = fakeDock();
    let settings = {};
    const bg = createBackgrounds({ api: async () => ({}), getSettings: () => settings, doc: fakeDoc(root) });
    bg.watchDock(root);
    const labels = (id) => panelMenu(id, { panelBackground: (x) => bg.menu(x), paneState: () => ({}) })[0].submenu.filter((x) => x !== "-" && !x.hidden && !x.disabled).map((x) => x.label);
    for (const id of ["bees", "models"]) assert.deepEqual(labels(id), ["Select image or folder…", "Background settings…"], id);
    assert.deepEqual(labels("threads"), ["Select image or folder…", "Background settings…"]);
    assert.equal(bg.menu("protocol"), null, "centre panels have no per-card background");
    settings = { zoneBackgrounds: { right_sidebar: { mode: "none" } } };
    assert.ok(labels("bees").includes("Clear background"));
    assert.deepEqual(labels("chat"), ["Select image or folder…", "Background settings…"], "chat menu: same clean shape as the sidebars");
  });
  test("Settings › Zone Backgrounds lists exactly Left Sidebar, Right Sidebar, Main Chat (no per-card rows)", () => {
    const bg = createBackgrounds({ api: async () => ({}), getSettings: () => ({ zoneBackgrounds: { right_sidebar: { mode: "none" } } }), doc: fakeDoc(null) });
    const html = bg.settingsHtml();
    assert.deepEqual([...html.matchAll(/data-zbg-row="([\w]+)"/g)].map((m) => m[1]), ["left_sidebar", "right_sidebar", "main_chat"]);
    // v1.3.22 Options layout: the zone list is its own [data-bg-zones] section of kicker + card rows (no <h3> heading)
    assert.ok(!/data-pbg-row|Per-Panel/.test(html)); assert.match(html, /<div class="set-sec pbg-sec" data-bg-zones>\s*<div class="pbg-list" data-zbg-list>/);
    assert.match(html, /data-zbg-row="right_sidebar">[\s\S]*?<span class="pbg-name"[^>]*>Right Sidebar<\/span><span class="pbg-state"[^>]*>None \(solid\)</);
    // Settings focus: bg_slideshow scrolls to [data-zbg-row="<zone>"]; settings_modal shows only the matching zone row
    assert.ok(read("web", "bg_slideshow.js").includes('q(`[data-zbg-row="${zf}"]`)'), "focus scrolls to the zone row");
    const modal = read("web", "settings_modal.js"); assert.ok(/r\.hidden = r\.dataset\.zbgRow !== zoneTarget/.test(modal) && !modal.includes("[data-pbg-row"), "Settings focus targets zone rows");
  });
  test("CSS guard: zone layer is static (no hover will-change / backdrop-filter churn), spans the column, hides the mirrored global slice", () => {
    const css = read("web", "styles.css");
    const zoneRules = css.replace(/\/\*[\s\S]*?\*\//g, "").split("}").filter((r) => /zbg-/.test(r));
    assert.ok(zoneRules.length >= 6, "zone rules present");
    for (const r of zoneRules) {
      assert.ok(!/:hover/.test(r), `no hover rule: ${r.trim().slice(0, 80)}`);
      assert.ok(!/will-change/.test(r), `no will-change: ${r.trim().slice(0, 80)}`);
      assert.ok(!/backdrop-filter\s*:(?!\s*none)/.test(r), `backdrop-filter only ever turned off: ${r.trim().slice(0, 80)}`);
    }
    assert.match(css, /\.zbg-host > \.zbg-layer \{ position: absolute; inset: 0; z-index: -1;/);
    assert.match(css, /\.zbg-host\[data-zbg\] > \.ah-bg-clip \{ display: none !important; \}/);
    const js = read("web", "bg_slideshow.js");
    assert.ok(!/BG_PANEL_IDS|effectivePanelBg|panelBackgrounds\b(?!\s*are legacy)/.test(js.replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "")), "the client never renders per-card panelBackgrounds");
  });
});

// ============================================================ (d) headless Chrome pixel proof (zero visible windows)
describe("v1.3.8 (d) Right Sidebar zone pixel proof incl. Auto-Hide (headless Chrome)", { skip: BROWSER ? false : "no Chrome / Edge on this machine", timeout: 180_000 }, () => {
  let demo; let page; let tmpDir; let H;
  const post = (p, body) => fetch(`${demo.url}${p}`, { method: "POST", headers: H, body: JSON.stringify(body) });
  const shot = async (name) => { const f = path.join(tmpDir, `${name}.png`); await page.screenshot(f); if (process.env.HMD_PROOF_DIR) { fs.mkdirSync(process.env.HMD_PROOF_DIR, { recursive: true }); fs.copyFileSync(f, path.join(process.env.HMD_PROOF_DIR, `v138_${name}.png`)); } return decodePng(fs.readFileSync(f)); };
  const settle = (ms = 600) => page.evaluate(`new Promise((r) => setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(() => r(true))), ${ms}))`);
  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v138z-cdp-"));
    demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["alpha-app"] }, serverOptions: { requireAuth: true } });
    H = { "x-hivemind-token": demo.app.accessToken, "content-type": "application/json" };
    assert.equal((await post("/api/appearance/background", { dataUrl: `data:image/png;base64,${flatPng(16, 16, 255, 0, 0).toString("base64")}` })).status, 200);
    assert.equal((await post("/api/settings", { appearance: { surface: "image", panelAlpha: 84, bgDim: 0, panelBlur: 0, bgScope: "app" } })).status, 200);
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1440, height: 900 });
  });
  after(async () => { if (page) await page.close(); try { await demo?.close(); } catch { /* closed */ } await rmDirRetry(demo?.dataDir); await rmDirRetry(tmpDir); });

  test("Right Sidebar image spans the whole column behind every card, stays on Auto-Hide slide-out, never on one card", async () => {
    await page.waitFor(`!!window.__hmd && !!document.querySelector("#dock .dock-pane")`, 15000);
    const info = JSON.parse(await page.evaluate(`JSON.stringify({ panes: [...document.querySelectorAll("#dock .dock-pane[data-active]")].map((p) => p.dataset.active) })`));
    assert.ok(info.panes.length > 1, "dock rendered");
    assert.equal((await post("/api/bg/panel-image", { scope: "zone", targetId: "right_sidebar", dataUrl: `data:image/png;base64,${flatPng(16, 16, 0, 0, 255).toString("base64")}` })).status, 200);
    await page.waitFor(`(() => { const h = document.querySelector('.zbg-host[data-zbg-zone="right_sidebar"]'); const l = h && h.querySelector(":scope > .zbg-layer"); return !!l && (l.dataset.bgsA === "in" || l.dataset.bgsB === "in"); })()`, 15000);
    await settle(700);
    const geo = JSON.parse(await page.evaluate(`JSON.stringify((() => {
      const h = document.querySelector('.zbg-host[data-zbg-zone="right_sidebar"]'); const l = h.querySelector(":scope > .zbg-layer");
      const hr = h.getBoundingClientRect(); const lr = l.getBoundingClientRect();
      const panes = [...h.querySelectorAll(".dock-pane[data-active]")].concat(h.matches(".dock-pane") ? [h] : []);
      const p = panes.find((x) => x.dataset.active === "models") || panes[0]; const pb = p.querySelector(":scope > .dock-body").getBoundingClientRect();
      return { host: [hr.left, hr.top, hr.width, hr.height].map(Math.round), layer: [lr.left, lr.top, lr.width, lr.height].map(Math.round), panes: panes.map((x) => x.dataset.active), layers: document.querySelectorAll(".zbg-layer").length,
        cardBg: document.querySelectorAll(".dock-body[data-pbg]").length, pt: { x: Math.round(pb.right - 14), y: Math.round(pb.bottom - 8) }, first: panes[0].dataset.active };
    })())`));
    assert.deepEqual(geo.layer, geo.host, "the layer covers the whole sidebar column");
    assert.equal(geo.layers, 1, "one zone layer"); assert.equal(geo.cardBg, 0, "no per-card background anywhere");
    const img = await shot("right_sidebar_zone_full_window");
    const px = img.at(geo.pt.x, geo.pt.y);
    assert.ok(px[2] >= 90 && px[0] <= 40, `right sidebar card shows the zone's blue through a translucent card, not the global red: rgb(${px})`);
    // Auto-Hide the right sidebar, then slide it out: the same zone layer travels with the sliding column
    const on = await page.evaluate(`window.__hmd.autoHide.toggle(${JSON.stringify(geo.first)}, true)`);
    assert.equal(on, true, "right column auto-hides");
    await page.waitFor(`!!document.querySelector('.ah-cell .ah-panel.zbg-host[data-zbg-zone="right_sidebar"] > .zbg-layer')`, 10000);
    await page.evaluate(`window.__hmd.autoHide.reveal(${JSON.stringify(geo.first)}); true`);
    await page.waitFor(`!!document.querySelector('.ah-cell.ah-open > .ah-panel.zbg-host')`, 5000);
    // keep it slid out the way a user does: the pointer rests over the open column
    const mid = JSON.parse(await page.evaluate(`JSON.stringify((() => { const r = document.querySelector('.ah-cell.ah-open > .ah-panel.zbg-host').getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })())`));
    await page.hoverAt(mid.x, mid.y);
    await settle(450);
    await page.waitFor(`!!document.querySelector('.ah-cell.ah-open > .ah-panel.zbg-host')`, 3000);
    const ah = JSON.parse(await page.evaluate(`JSON.stringify((() => { const h = document.querySelector('.ah-cell.ah-open > .ah-panel.zbg-host'); const l = h.querySelector(":scope > .zbg-layer"); const hr = h.getBoundingClientRect(); const lr = l.getBoundingClientRect(); const clip = h.querySelector(":scope > .ah-bg-clip"); const ps = [...h.querySelectorAll(".dock-pane[data-active]")]; const b = (ps.find((x) => x.dataset.active === "models") || ps[0]).querySelector(":scope > .dock-body").getBoundingClientRect(); return { host: [hr.left, hr.top, hr.width, hr.height].map(Math.round), layer: [lr.left, lr.top, lr.width, lr.height].map(Math.round), clip: clip ? getComputedStyle(clip).display : "none", pt: { x: Math.round(b.right - 14), y: Math.round(b.bottom - 8) } }; })())`));
    assert.deepEqual(ah.layer, ah.host, "layer still spans the slid-out column"); assert.equal(ah.clip, "none", "mirrored global slice hidden under a zone");
    const imgAh = await shot("right_sidebar_zone_autohide_open");
    const pAh = imgAh.at(ah.pt.x, ah.pt.y);
    assert.ok(pAh[2] >= 90 && pAh[0] <= 40, `auto-hidden column shows the zone's blue when slid out: rgb(${pAh})`);
    await page.evaluate(`window.__hmd.autoHide.toggle(${JSON.stringify(geo.first)}, false); true`);
    assert.deepEqual(page.errors, []);
  });
});
