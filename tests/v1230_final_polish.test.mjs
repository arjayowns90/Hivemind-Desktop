// v1.2.30 final polish batch.
//  (a) muted "— Imported" top-bar project pill for an imported chat with no project; centered chat title header
//  (b) background folder slideshows: folder / file validation (no "../" traversal, images only), HTTP endpoints only
//      serve folders the user picked; per-panel overrides + reset to global; Background ▸ menu
//  (c) #btnRefresh can never stay stuck gold (error, stalled request, re-entrant clicks); bounded server probes
//  (d) an expired weekly reset reads 0 % (flagged "reset") instead of vanishing; live Claude Code OAuth usage parser
//      (mocked fetch + fake temp credentials only: never the network, never the real ~/.claude)
//  (e) headless Chrome 1440×900 proofs with synthetic demo data + generated temp images (never the real app state)
//  (f) replying to an imported CLI chat auto-forks it into a new native Hivemind chat (the import stays untouched)
// Proof screenshots go to $HMD_PROOF_DIR (or the temp folder) and never into the repository.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { projectPillState, chatHeaderModel, importSourceLabel, IMPORTED_PILL_LABEL, composerPlaceholder, COMPOSER_PLACEHOLDER, IMPORTED_FORK_PLACEHOLDER } from "../web/chat_header.js";
import { createRefreshButton, REFRESH_TIMEOUT_MS } from "../web/refresh_button.js";
import { effectiveZoneBg, zoneBgSummary, fmtHang, shuffledOrder, slideUrl, bgZoneId as webZoneId, HANG_PRESETS, TRANSITIONS, createBackgrounds } from "../web/bg_slideshow.js";
import { usageRows, weeklyResetPassed } from "../web/usage_chart.js";
import { panelMenu } from "../web/menu_items.js";
import {
  listSlideFolder, resolveSlideFile, isSafeImageName, normalizeSlideshow, normalizeZoneBackgrounds, migrateBackgrounds, allowedSlideFolders, bgZoneId, SLIDE_EXTS,
} from "../server/backgrounds.mjs";
import { parseOauthUsage, fetchClaudeOauthUsage, readClaudeOauthToken, OAUTH_USAGE_URL, OAUTH_USAGE_BETA } from "../server/claude_oauth_usage.mjs";
import { buildTelemetry, normalizeReading, createTelemetry, withTimeout, PROBE_TIMEOUT_MS } from "../server/telemetry.mjs";
import { StateStore } from "../server/state_store.mjs";
import { rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mkTmp = (n) => fs.mkdtempSync(path.join(os.tmpdir(), `hmd-v1230-${n}-`));
const FAKE_TOKEN = "sk-ant-oat01-FAKE-v1230-TOKEN-never-leak-0000";

// ---- tiny dependency-free PNG writer (synthetic gradient + soft honeycomb rings) for the slideshow fixtures
const CRC = (() => { const t = new Int32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; } return t; })();
const crc32 = (buf) => { let c = -1; for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0; };
const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type, "latin1"), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td)); return Buffer.concat([len, td, crc]); };
export function makePng(w, h, [r1, g1, b1], [r2, g2, b2]) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0;
    for (let x = 0; x < w; x++) {
      const t = (x / w + y / h) / 2;
      const cx = (x % 90) - 45; const cy = (y % 78) - 39; const ring = Math.abs(Math.hypot(cx, cy) - 26) < 2 ? 26 : 0;
      const i = y * (w * 3 + 1) + 1 + x * 3;
      raw[i] = Math.min(255, r1 + (r2 - r1) * t + ring); raw[i + 1] = Math.min(255, g1 + (g2 - g1) * t + ring); raw[i + 2] = Math.min(255, b1 + (b2 - b1) * t + ring);
    }
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
function makeImageFolder(root, n = 4) {
  const dir = path.join(root, "slides"); fs.mkdirSync(dir, { recursive: true });
  const palettes = [[[46, 26, 84], [214, 120, 40]], [[12, 54, 84], [40, 170, 150]], [[70, 18, 40], [240, 170, 60]], [[20, 30, 60], [120, 90, 220]], [[30, 60, 30], [200, 200, 90]]];
  for (let i = 0; i < n; i++) fs.writeFileSync(path.join(dir, `slide_${i + 1}.png`), makePng(320, 200, ...palettes[i % palettes.length]));
  fs.writeFileSync(path.join(dir, "notes.txt"), "not an image");
  fs.writeFileSync(path.join(dir, "script.js"), "alert(1)");
  fs.mkdirSync(path.join(dir, "nested.png")); // a folder with an image-like name is never listed
  return dir;
}

// ============================================================ (a) top-bar pill + chat header
describe("v1.2.30 (a) muted Imported pill + centered chat header", () => {
  const projects = [{ id: "p1", name: "atlas-web" }, { id: "p2", name: "nova-api" }];
  test("an imported chat with no project shows the muted '— Imported' pill, never an unrelated project", () => {
    const s = projectPillState({ thread: { id: "t", importedFrom: "antigravity", projectId: null, title: "x" }, projects, activeProjectId: "p1" });
    assert.equal(s.label, IMPORTED_PILL_LABEL); assert.equal(s.label, "— Imported");
    assert.equal(s.muted, true); assert.equal(s.projectId, null); assert.match(s.tip, /Antigravity/);
    // a stale projectId that no longer exists is treated as unassigned too
    assert.equal(projectPillState({ thread: { importedFrom: "codex", projectId: "gone" }, projects, activeProjectId: "p1" }).label, "— Imported");
  });
  test("an imported chat assigned to a project folder (and native chats) show the project normally", () => {
    const a = projectPillState({ thread: { importedFrom: "claude", projectId: "p2" }, projects, activeProjectId: "p1" });
    assert.deepEqual([a.label, a.muted, a.projectId], ["nova-api", false, "p2"]);
    const n = projectPillState({ thread: { projectId: "p1" }, projects, activeProjectId: "p1" });
    assert.deepEqual([n.label, n.muted], ["atlas-web", false]);
    assert.equal(projectPillState({ thread: null, projects: [], activeProjectId: null }).label, "No project");
  });
  test("the chat header shows the title + source / project tag and follows switch / rename / new chat", () => {
    const imp = chatHeaderModel({ thread: { title: "Design review", importedFrom: "antigravity" }, projects });
    assert.deepEqual([imp.title, imp.tag, imp.tagKind], ["Design review", "Antigravity", "import"]);
    assert.equal(chatHeaderModel({ thread: { title: "x", importedFrom: "claude" } }).tag, "Claude Code");
    assert.equal(chatHeaderModel({ thread: { title: "x", importedFrom: "codex" } }).tag, "Codex");
    const nat = chatHeaderModel({ thread: { title: "Auth sync", projectId: "p1" }, projects });
    assert.deepEqual([nat.title, nat.tag, nat.tagKind], ["Auth sync", "atlas-web", "project"]);
    assert.equal(chatHeaderModel({ thread: { title: "Renamed!", projectId: "p1" }, projects }).title, "Renamed!");
    const fresh = chatHeaderModel({ thread: null, projects, newChat: true, activeProjectId: "p2" });
    assert.deepEqual([fresh.title, fresh.tag, fresh.empty], ["New chat", "nova-api", true]);
    assert.equal(chatHeaderModel({ thread: { title: "   " } }).title, "Untitled chat");
    assert.equal(importSourceLabel("qwen"), "Qwen Code"); assert.equal(importSourceLabel("zed"), "Zed"); assert.equal(importSourceLabel(""), "");
  });
  test("app.js wires the pill + header renderer and index.html has the header slot", () => {
    const app = fs.readFileSync(path.join(ROOT, "web", "app.js"), "utf8");
    const html = fs.readFileSync(path.join(ROOT, "web", "index.html"), "utf8");
    assert.ok(app.includes("function renderTopContext()") && app.includes("projectPillState({") && app.includes("chatHeaderModel({"));
    assert.match(html, /id="chatHead"[\s\S]*id="chatHeadTitle"[\s\S]*id="chatHeadTag"/);
  });
});

// ============================================================ (b) backgrounds + slideshow folders
describe("v1.2.30 (b) folder slideshow validation + per-panel backgrounds", () => {
  let root; let folder;
  before(() => { root = mkTmp("bg"); folder = makeImageFolder(root, 4); fs.writeFileSync(path.join(root, "secret.png"), makePng(4, 4, [0, 0, 0], [9, 9, 9])); });
  after(() => rmDirRetry(root));

  test("listing returns only direct image files (.png .jpg .jpeg .webp .avif), naturally sorted", () => {
    fs.writeFileSync(path.join(folder, "slide_10.PNG"), makePng(4, 4, [1, 1, 1], [2, 2, 2]));
    const r = listSlideFolder(folder);
    assert.deepEqual(r.images, ["slide_1.png", "slide_2.png", "slide_3.png", "slide_4.png", "slide_10.PNG"]);
    assert.deepEqual(SLIDE_EXTS, [".png", ".jpg", ".jpeg", ".webp", ".avif"]);
    fs.unlinkSync(path.join(folder, "slide_10.PNG"));
    assert.throws(() => listSlideFolder(path.join(root, "missing")), /not found/);
    assert.throws(() => listSlideFolder("relative/folder"), /absolute/);
    assert.throws(() => listSlideFolder(path.join(folder, "slide_1.png")), /not a directory/);
  });
  test("file resolution blocks ../ traversal, separators, non-images and escapes", () => {
    assert.ok(resolveSlideFile(folder, "slide_1.png").file.endsWith("slide_1.png"));
    for (const bad of ["../secret.png", "..\\secret.png", "sub/slide_1.png", "sub\\slide_1.png", "C:secret.png", "..", ".", "", "notes.txt", "script.js", "slide_1.png\0.txt", path.join(root, "secret.png")]) {
      assert.throws(() => resolveSlideFile(folder, bad), (e) => e.status === 403 || e.status === 404, `blocked: ${JSON.stringify(bad)}`);
      assert.equal(isSafeImageName(bad), false, bad);
    }
    assert.throws(() => resolveSlideFile(folder, "missing.png"), (e) => e.status === 404);
    assert.throws(() => resolveSlideFile(folder, "nested.png"), (e) => e.status === 404);
    // a symlink inside the folder that points outside it is refused (skipped where symlinks need admin rights)
    let linked = false; try { fs.symlinkSync(path.join(root, "secret.png"), path.join(folder, "link.png")); linked = true; } catch { /* no symlink rights */ }
    if (linked) { assert.throws(() => resolveSlideFile(folder, "link.png"), (e) => e.status === 403); fs.unlinkSync(path.join(folder, "link.png")); }
  });
  test("settings validation: slideshow + zone overrides, aliases, reset to global, lenient migration", () => {
    const g = normalizeSlideshow({ folder, intervalSec: 300, transition: "kenburns", transitionMs: 900, order: "sequential", paused: true });
    assert.deepEqual(g, { folder, intervalSec: 300, transition: "kenburns", transitionMs: 900, order: "sequential", paused: true, includeSubfolders: true, animation: "none", animationSec: 32 }); // v1.3.10 animation defaults
    assert.throws(() => normalizeSlideshow({ folder: path.join(root, "nope") }), /not found/);
    assert.throws(() => normalizeSlideshow({ intervalSec: 2 }), /intervalSec/);
    assert.throws(() => normalizeSlideshow({ transition: "spin" }), /transition/);
    let zb = normalizeZoneBackgrounds({ main_chat: { mode: "slideshow", folder, intervalSec: 15 }, left: { mode: "none" }, right_sidebar: { mode: "slideshow", folder } });
    assert.deepEqual(Object.keys(zb).sort(), ["left_sidebar", "main_chat", "right_sidebar"]);
    assert.deepEqual(zb.main_chat, { mode: "slideshow", folder, intervalSec: 15 });
    zb = normalizeZoneBackgrounds({ chat: null, left_sidebar: { mode: "global" } }, zb); // reset = override removed
    assert.deepEqual(Object.keys(zb), ["right_sidebar"]);
    assert.throws(() => normalizeZoneBackgrounds({ bees: { mode: "none" } }), /unknown zone/, "per-card targets are refused");
    assert.throws(() => normalizeZoneBackgrounds({ main_chat: { mode: "image" } }), /upload/);
    assert.throws(() => normalizeZoneBackgrounds({ main_chat: { mode: "slideshow" } }), /folder/);
    assert.equal(bgZoneId("left"), "left_sidebar"); assert.equal(bgZoneId("chat"), "main_chat"); assert.equal(bgZoneId("../x"), null); assert.equal(bgZoneId("__proto__"), null);
    const m = migrateBackgrounds({ bgMode: "warp", bgSlideshow: { intervalSec: -4, folder: "C:\\gone", transition: "blur" }, zoneBackgrounds: { main_chat: { mode: "slideshow", folder: "C:\\gone" }, bogus: { mode: "none" }, right_sidebar: { mode: "spin" } } });
    assert.equal(m.bgMode, "none"); assert.equal(m.bgSlideshow.intervalSec, 60); assert.equal(m.bgSlideshow.transition, "blur");
    assert.deepEqual(Object.keys(m.zoneBackgrounds), ["main_chat"]);
    assert.deepEqual(allowedSlideFolders({ bgSlideshow: { folder: "A" }, zoneBackgrounds: { main_chat: { folder: "B" }, left_sidebar: { mode: "none" } }, panelBackgrounds: { bees: { folder: "LEGACY" } } }), ["A", "B"], "legacy per-card folders are no longer streamed");
  });
  test("StateStore persists bgMode / bgSlideshow / zoneBackgrounds and resets a zone to global", () => {
    const dataDir = path.join(root, "store");
    const store = new StateStore({ dataDir, swarmStatePath: path.join(dataDir, "swarm.json") });
    assert.equal(store.state.settings.bgMode, "none"); assert.deepEqual(store.state.settings.zoneBackgrounds, {});
    assert.throws(() => store.updateSettings({ bgMode: "slideshow" }), /folder/);
    assert.throws(() => store.updateSettings({ panelBackgrounds: { bees: { mode: "none" } } }), /zone backgrounds/, "per-card patches are refused");
    store.updateSettings({ bgMode: "slideshow", bgSlideshow: { folder, intervalSec: 30 }, zoneBackgrounds: { main_chat: { mode: "slideshow", folder }, right_sidebar: { mode: "none" } } });
    store.setPanelBackgroundImage("left_sidebar", { imagePath: "z-left_sidebar.png", imageVersion: 5 }, "zone");
    const again = new StateStore({ dataDir, swarmStatePath: path.join(dataDir, "swarm.json") });
    assert.equal(again.state.settings.bgMode, "slideshow"); assert.equal(again.state.settings.bgSlideshow.intervalSec, 30);
    assert.deepEqual(Object.keys(again.state.settings.zoneBackgrounds).sort(), ["left_sidebar", "main_chat", "right_sidebar"]);
    again.updateSettings({ zoneBackgrounds: { main_chat: null } });
    again.setPanelBackgroundImage("left_sidebar", null, "zone");
    assert.deepEqual(Object.keys(again.state.settings.zoneBackgrounds), ["right_sidebar"]);
  });
  test("client helpers: effective zone background falls back to global; summaries; hang presets; shuffle", () => {
    const s = { bgSlideshow: { folder: "G", intervalSec: 300, transition: "slide", includeSubfolders: false }, zoneBackgrounds: { main_chat: { mode: "slideshow", folder: "C" }, right_sidebar: { mode: "none" }, left_sidebar: { mode: "image", imagePath: "z-left_sidebar.png", imageVersion: 2 } } };
    assert.deepEqual(effectiveZoneBg("left_sidebar", { zoneBackgrounds: {} }), { source: "global" });
    const c = effectiveZoneBg("main_chat", s); assert.deepEqual([c.mode, c.folder, c.intervalSec, c.transition], ["slideshow", "C", 300, "slide"]);
    assert.equal(zoneBgSummary("right_sidebar", s), "None (solid)"); assert.equal(zoneBgSummary("left_sidebar", s), "Custom image"); assert.equal(zoneBgSummary("left_sidebar", {}), "Global");
    assert.equal(zoneBgSummary("main_chat", s), "Slideshow · C · 5m");
    assert.deepEqual(HANG_PRESETS.map(([, l]) => l), ["15s", "30s", "1m", "5m", "15m", "30m", "1h"]);
    assert.deepEqual(TRANSITIONS.map(([k]) => k), ["crossfade", "kenburns", "slide", "blur", "instant"]);
    assert.equal(fmtHang(90), "1m 30s"); assert.equal(fmtHang(5400), "1h 30m");
    const o = shuffledOrder(10, (() => { let x = 0.3; return () => (x = (x * 9301 + 0.49297) % 1); })()); assert.deepEqual([...o].sort((a, b) => a - b), [...Array(10).keys()]);
    assert.equal(slideUrl("C:\\P", "a b.png"), "/api/bg/image?folder=C%3A%5CP&name=a%20b.png");
    assert.equal(webZoneId("right"), "right_sidebar");
  });
  test("right-click Background ▸ menu: a panel outside the sidebars only offers Global (zone menus: tests/v138_zone_backgrounds.test.mjs)", () => {
    const settings = { zoneBackgrounds: {} };
    const bg = createBackgrounds({ api: async () => ({}), getSettings: () => settings, doc: { addEventListener() {}, body: { dataset: {} }, getElementById: () => null, querySelector: () => null } });
    const ctx = { panelBackground: (id) => bg.menu(id), paneState: () => ({}) };
    for (const id of ["threads", "charts", "models", "protocol", "bees", "plan", "board", "diffs", "terminal"]) {
      const items = panelMenu(id, ctx); assert.equal(items[0].label, "Background", id);
      const labels = items[0].submenu.filter((x) => x !== "-" && !x.hidden).map((x) => x.label);
      assert.ok(labels.includes("Global: Set image / slideshow…"), id);
      assert.ok(!labels.some((l) => /panel image|panel slideshow/i.test(l)), `${id}: no per-card items`);
    }
    for (const id of ["chat", "chat:t1"]) assert.ok(panelMenu(id, ctx)[0].submenu.some((x) => x.label === "Main Chat: Set image…"), id);
    assert.equal(panelMenu("bees", { paneState: () => ({}) })[0].label, "Pop out window ↗", "no Background item without the controller (older callers unchanged)");
    const app = fs.readFileSync(path.join(ROOT, "web", "app.js"), "utf8");
    assert.ok(app.includes("panelBackground: (id) => backgrounds.menu(id)"));
    assert.ok(app.includes("edit: (st, target) => { menuSelectTarget = target; return editMenu(st, menuCtx); }"), "text fields / selections still get Cut / Copy / Paste first");
  });
});

// ============================================================ (c) never-stuck Refresh
describe("v1.2.30 (c) #btnRefresh never stays stuck gold", () => {
  const fakeBtn = () => { const cls = new Set(); const attrs = {}; return { cls, attrs, disabled: false, classList: { add: (c) => cls.add(c), remove: (c) => cls.delete(c), contains: (c) => cls.has(c) }, setAttribute: (k, v) => { attrs[k] = v; }, removeAttribute: (k) => { delete attrs[k]; }, onclick: null }; };
  test("an error clears the gold state, re-enables the button and toasts the error", async () => {
    const btn = fakeBtn(); const toasts = [];
    const r = createRefreshButton(btn, { run: async () => { assert.ok(btn.cls.has("on")); assert.equal(btn.disabled, true); throw new Error("probe exploded"); }, toast: (t, o) => toasts.push([t, Boolean(o?.error)]) });
    assert.equal(await r.click(), true);
    assert.equal(btn.cls.has("on"), false); assert.equal(btn.disabled, false); assert.equal(btn.attrs["aria-busy"], undefined);
    assert.deepEqual(toasts, [["probe exploded", true]]);
  });
  test("a stalled refresh is aborted after the timeout and the button recovers; re-entrant clicks are ignored", async () => {
    const btn = fakeBtn(); const toasts = []; let calls = 0; let signal = null;
    const r = createRefreshButton(btn, { run: (s) => { calls++; signal = s; return new Promise(() => {}); }, toast: (t) => toasts.push(t), timeoutMs: 60 });
    const first = r.click();
    assert.equal(await r.click(), false, "second click while refreshing is ignored");
    assert.equal(r.refreshing, true); assert.ok(btn.cls.has("on"));
    await first;
    assert.equal(calls, 1); assert.equal(signal.aborted, true);
    assert.equal(btn.cls.has("on"), false); assert.equal(btn.disabled, false); assert.equal(r.refreshing, false);
    assert.match(toasts[0], /timed out/);
    assert.equal(REFRESH_TIMEOUT_MS, 12_000);
  });
  test("success path + the app uses the guarded button", async () => {
    const btn = fakeBtn(); const toasts = [];
    await createRefreshButton(btn, { run: async () => {}, toast: (t) => toasts.push(t) }).click();
    assert.deepEqual(toasts, ["Live usage refreshed"]); assert.equal(btn.cls.has("on"), false);
    const app = fs.readFileSync(path.join(ROOT, "web", "app.js"), "utf8");
    assert.ok(app.includes('createRefreshButton($("#btnRefresh"), {') && app.includes('api("/api/telemetry/refresh", {}, { signal })'));
    assert.ok(!app.includes('$("#btnRefresh").classList.add("on");'), "the old unguarded handler is gone");
  });
  test("server probes are bounded: a hung agy probe never hangs telemetry.get", async () => {
    assert.equal(PROBE_TIMEOUT_MS, 12_000);
    const t0 = Date.now();
    const tel = createTelemetry({ getProviders: async () => ({ gclaude: { tier: "flagship", available: true } }), getAgyPath: async () => "agy", agyRunner: () => new Promise(() => {}), probeTimeoutMs: 80, paths: { claudeRl: "/nope/a", fableRl: "/nope/b", codexRl: "/nope/c", codexSessions: "/nope/d" } });
    const snap = await tel.get({ force: true });
    assert.ok(Date.now() - t0 < 2000); assert.match(snap.agy.error, /timed out/);
    assert.equal(await withTimeout(new Promise(() => {}), 20, () => "fallback"), "fallback");
    assert.equal(await withTimeout(Promise.reject(new Error("x")), 1000, () => "fb"), "fb");
  });
});

// ============================================================ (d) weekly reset + live OAuth usage
describe("v1.2.30 (d) expired weekly -> 0 % red bar + Claude Code OAuth usage", () => {
  const now = Date.parse("2026-12-14T12:00:00Z");
  const providers = { gclaude: { tier: "flagship", available: true }, claude: { tier: "flagship", available: true }, fable: { tier: "flagship", available: true }, codex: { tier: "flagship", available: true }, gemini: { tier: "flagship", available: true } };
  test("an expired Fable weekly reset reads 0 % with a reset flag instead of null (the red bar stays)", () => {
    const fable = { source: "claude-cli", weeklyPct: 97, weeklyResetsAt: now - 60_000, weeklyAt: now - 8 * 864e5, fiveHPct: 12, fiveHResetsAt: now + 3.6e6, fiveHAt: now - 1000, at: now - 1000 };
    assert.equal(normalizeReading(fable, now).weeklyPct, 0);
    const t = buildTelemetry({ providers, readings: { fable, claude: { ...fable, weeklyPct: 40, weeklyResetsAt: now + 864e5 } }, nowMs: now });
    assert.equal(t.providers.fable.weeklyPct, 0); assert.equal(t.providers.fable.weeklyResetPassed, true); assert.equal(t.providers.fable.weeklyResetsAt, now - 60_000 + 7 * 864e5, "v1.2.34: the passed weekly reset rolls forward one week");
    assert.equal(t.providers.claude.weeklyResetPassed, false);
    const rows = usageRows(Object.keys(providers).map((id) => ({ id, usage: t.providers[id] })).concat([{ id: "qwen", usage: null }]));
    assert.deepEqual(rows.map((p) => p.id), ["claude", "fable"], "only providers with readings, the same rows in both charts");
    assert.equal(weeklyResetPassed(rows[1]), true);
    const all = usageRows(["gclaude", "claude", "fable", "codex", "gemini"].map((id, i) => ({ id, usage: { weeklyPct: i === 2 ? 0 : 40, fiveHPct: i === 4 ? null : 10 } })));
    assert.equal(all.length, 5, "all 5 bars (G-Opus, Opus, Fable, Astra, Neon) in both Weekly and 5-Hour");
  });
  test("parses the OAuth usage response (five_hour / seven_day / seven_day_fable)", () => {
    const body = { five_hour: { utilization: 23, resets_at: "2026-12-14T14:00:00Z" }, seven_day: { utilization: 41.26, resets_at: "2026-12-18T09:00:00Z" }, seven_day_fable: { utilization: 0, resets_at: "2026-12-20T09:00:00Z" }, seven_day_opus: null };
    const r = parseOauthUsage(body, now);
    assert.deepEqual([r.claude.weeklyPct, r.claude.fiveHPct, r.claude.weeklyResetsAt], [41.3, 23, Date.parse("2026-12-18T09:00:00Z")]);
    assert.deepEqual([r.fable.weeklyPct, r.fable.fiveHPct, r.fable.weeklyResetsAt, r.fable.weeklyAt], [0, 23, Date.parse("2026-12-20T09:00:00Z"), now]);
    assert.equal(parseOauthUsage({ seven_day: { utilization: 12 } }, now).fable, null, "no Fable bucket -> the Fable file reading stays");
    assert.equal(parseOauthUsage({ error: { type: "x" } }, now), null);
    assert.equal(parseOauthUsage([], now), null); assert.equal(parseOauthUsage("x", now), null);
    assert.equal(parseOauthUsage({ seven_day: { utilization: 250, resets_at: 1797000000 } }, now).claude.weeklyPct, 100);
  });
  test("fetch: correct URL + headers, token never in results / errors; errors fall back cleanly", async () => {
    const dir = mkTmp("creds"); const creds = path.join(dir, ".credentials.json");
    try {
      assert.equal(readClaudeOauthToken(creds), null);
      assert.deepEqual(await fetchClaudeOauthUsage({ credsPath: creds, fetchImpl: async () => { throw new Error("must not be called"); } }), { ok: false, error: "no credentials" });
      fs.writeFileSync(creds, JSON.stringify({ claudeAiOauth: { accessToken: FAKE_TOKEN, refreshToken: "r-FAKE", expiresAt: Date.now() + 3600e3 } }));
      const seen = [];
      const ok = await fetchClaudeOauthUsage({ credsPath: creds, fetchImpl: async (url, init) => { seen.push([url, init.headers]); return { ok: true, status: 200, json: async () => ({ five_hour: { utilization: 5 }, seven_day: { utilization: 9 }, seven_day_fable: { utilization: 3 } }) }; } });
      assert.equal(seen[0][0], OAUTH_USAGE_URL); assert.equal(OAUTH_USAGE_URL, "https://api.anthropic.com/api/oauth/usage");
      assert.equal(seen[0][1].authorization, `Bearer ${FAKE_TOKEN}`); assert.equal(seen[0][1]["anthropic-beta"], OAUTH_USAGE_BETA); assert.equal(OAUTH_USAGE_BETA, "oauth-2025-04-20");
      assert.equal(ok.ok, true); assert.equal(ok.fable.weeklyPct, 3);
      const results = [ok];
      results.push(await fetchClaudeOauthUsage({ credsPath: creds, fetchImpl: async () => ({ ok: false, status: 401, json: async () => ({ token: FAKE_TOKEN }) }) }));
      results.push(await fetchClaudeOauthUsage({ credsPath: creds, fetchImpl: async () => { throw new Error(`boom ${FAKE_TOKEN}`); } }));
      results.push(await fetchClaudeOauthUsage({ credsPath: creds, fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ changed: true }) }) }));
      results.push(await fetchClaudeOauthUsage({ credsPath: creds, timeoutMs: 40, fetchImpl: (u, init) => new Promise((_, rej) => init.signal.addEventListener("abort", () => rej(Object.assign(new Error("aborted"), { name: "AbortError" })))) }));
      assert.deepEqual(results.slice(1).map((r) => r.error), ["HTTP 401", "offline", "unexpected response", "timeout"]);
      for (const r of results) assert.ok(!JSON.stringify(r).includes(FAKE_TOKEN) && !JSON.stringify(r).includes("FAKE-v1230"), "token never in any result");
      fs.writeFileSync(creds, JSON.stringify({ claudeAiOauth: { accessToken: FAKE_TOKEN, expiresAt: Date.now() - 1000 } }));
      assert.equal(readClaudeOauthToken(creds), null, "expired token is not used");
    } finally { rmDirRetry(dir); }
  });
  test("telemetry merges the live reading over stale files; an endpoint error falls back to the files", async () => {
    const dir = mkTmp("tel"); const creds = path.join(dir, ".credentials.json");
    try {
      fs.writeFileSync(creds, JSON.stringify({ claudeAiOauth: { accessToken: FAKE_TOKEN } }));
      const sec = (ms) => Math.round(ms / 1000); const t = Date.now();
      fs.writeFileSync(path.join(dir, "fable.json"), JSON.stringify({ at: sec(t - 9 * 864e5), model: "claude-fable-5-2", rate_limits: { seven_day: { used_percentage: 96, resets_at: sec(t - 3600e3) }, five_hour: { used_percentage: 4, resets_at: sec(t + 3600e3) } } }));
      fs.writeFileSync(path.join(dir, "claude.json"), JSON.stringify({ at: sec(t - 3600e3), model: "claude-opus-5-5", rate_limits: { seven_day: { used_percentage: 33, resets_at: sec(t + 2 * 864e5) } } }));
      let mode = "ok";
      const fetchImpl = async () => (mode === "ok" ? { ok: true, status: 200, json: async () => ({ five_hour: { utilization: 11 }, seven_day: { utilization: 44, resets_at: new Date(t + 3 * 864e5).toISOString() }, seven_day_fable: { utilization: 6, resets_at: new Date(t + 6 * 864e5).toISOString() } }) } : { ok: false, status: 503, json: async () => ({}) });
      const mk = () => createTelemetry({ getProviders: async () => ({ claude: providers.claude, fable: providers.fable }), getAgyPath: async () => null, paths: { claudeRl: path.join(dir, "claude.json"), fableRl: path.join(dir, "fable.json"), codexRl: path.join(dir, "x"), codexSessions: path.join(dir, "y") }, oauthUsage: { credsPath: creds, fetchImpl } });
      const live = await mk().get({ force: true });
      assert.deepEqual([live.providers.claude.weeklyPct, live.providers.fable.weeklyPct, live.providers.fable.fiveHPct], [44, 6, 11]);
      assert.equal(live.providers.fable.weeklyResetPassed, false);
      mode = "down";
      const fb = await mk().get({ force: true });
      assert.deepEqual([fb.providers.claude.weeklyPct, fb.providers.fable.weeklyPct, fb.providers.fable.weeklyResetPassed], [33, 0, true], "files + reset-to-0 % fallback");
      assert.ok(!JSON.stringify([live, fb]).includes(FAKE_TOKEN));
    } finally { rmDirRetry(dir); }
  });
  test("the server never reads real credentials under the test runner (no network in tests)", () => {
    const idx = fs.readFileSync(path.join(ROOT, "server", "index.mjs"), "utf8");
    assert.ok(idx.includes("oauthUsage: (process.env.NODE_TEST_CONTEXT && !claudeUsageFetch) ? null"));
    const src = fs.readFileSync(path.join(ROOT, "server", "claude_oauth_usage.mjs"), "utf8");
    assert.ok(!/console\.(log|warn|error|info)/.test(src), "no logging in the OAuth module");
  });
});

// ============================================================ (b2 + e) live server + headless Chrome proofs
describe("v1.2.30 (e) live server + headless Chrome 1440×900 proofs", { timeout: 240_000 }, () => {
  let demo; let page; let imgRoot; let folder; let importedId; let H;
  const proofDir = process.env.HMD_PROOF_DIR || path.join(os.tmpdir(), "hmd-v1230-proofs");
  before(async () => {
    demo = await startDemo({ port: 0, serverOptions: { requireAuth: true } });
    const store = demo.app.store;
    // HMD_PROOF_TMP (optional): a neutral parent folder for the synthetic images, so proof screenshots never show a user folder
    const tmpParent = process.env.HMD_PROOF_TMP || os.tmpdir(); fs.mkdirSync(tmpParent, { recursive: true });
    imgRoot = fs.mkdtempSync(path.join(tmpParent, "hmd-v1230-imgs-")); folder = makeImageFolder(imgRoot, 4);
    importedId = store.importThread({ title: "Antigravity design review: onboarding flow & empty states", importedFrom: "antigravity", importedKey: "demo:antigravity:design-review", messages: [
      { role: "user", text: "Review the onboarding flow and the empty states.", at: Date.now() - 900_000 },
      { role: "assistant", text: "Tightened the spacing on step 2, fixed the hero contrast and added a friendly empty state to the project list.", at: Date.now() - 800_000 },
    ] }).thread.id;
    assert.equal(store.getThread(importedId).projectId, null);
    // Fable's weekly window reset a minute ago (the CLI has not run since): must read 0 %, not vanish
    const sec = (ms) => Math.round(ms / 1000);
    fs.writeFileSync(path.join(demo.dataDir, "rl-fable.json"), JSON.stringify({ at: sec(Date.now() - 8 * 864e5), model: "claude-fable-5-2", rate_limits: { seven_day: { used_percentage: 97, resets_at: sec(Date.now() - 60_000) }, five_hour: { used_percentage: 12, resets_at: sec(Date.now() + 3 * 3600e3) } } }));
    store.updateSettings({ zoneBackgrounds: { main_chat: { mode: "slideshow", folder, intervalSec: 15, transition: "crossfade" } } });
    H = { "x-hivemind-token": demo.app.accessToken };
  });
  after(async () => { const removed = await page?.close(); assert.notEqual(removed, false, "temp Chrome profile removed"); try { await demo?.close(); } catch { /* closed */ } await rmDirRetry(demo?.dataDir); rmDirRetry(imgRoot); });

  test("HTTP: only picked folders are listed / streamed; traversal and non-images are refused", async () => {
    const u = (p) => `${demo.url}${p}`;
    const list = await (await fetch(u(`/api/bg/folder?folder=${encodeURIComponent(folder)}`), { headers: H })).json();
    assert.deepEqual(list.images, ["slide_1.png", "slide_2.png", "slide_3.png", "slide_4.png"]);
    const img = await fetch(u(`/api/bg/image?folder=${encodeURIComponent(folder)}&name=slide_2.png`), { headers: H });
    assert.equal(img.status, 200); assert.equal(img.headers.get("content-type"), "image/png"); assert.equal(img.headers.get("x-content-type-options"), "nosniff");
    const st = async (p) => (await fetch(u(p), { headers: H })).status;
    assert.equal(await st(`/api/bg/image?folder=${encodeURIComponent(folder)}&name=${encodeURIComponent("../secret.png")}`), 403);
    assert.equal(await st(`/api/bg/image?folder=${encodeURIComponent(folder)}&name=notes.txt`), 403);
    assert.equal(await st(`/api/bg/folder?folder=${encodeURIComponent(imgRoot)}`), 403, "a folder the user did not pick");
    assert.equal(await st(`/api/bg/image?folder=${encodeURIComponent(path.join(folder, ".."))}&name=secret.png`), 403);
    assert.equal((await fetch(u(`/api/bg/folder?folder=${encodeURIComponent(folder)}`))).status, 401, "token required");
    const bad = await fetch(u("/api/settings"), { method: "POST", headers: { ...H, "content-type": "application/json" }, body: JSON.stringify({ zoneBackgrounds: { main_chat: { mode: "slideshow", folder: path.join(imgRoot, "missing") } } }) });
    assert.equal(bad.status, 400);
    // zone uploaded image -> mode "image"; clear -> back to global; per-card "panel" uploads are refused
    const dataUrl = `data:image/png;base64,${makePng(64, 40, [20, 40, 90], [90, 160, 220]).toString("base64")}`;
    const J = { ...H, "content-type": "application/json" };
    assert.equal((await fetch(u("/api/bg/panel-image"), { method: "POST", headers: J, body: JSON.stringify({ panelId: "bees", dataUrl }) })).status, 400, "per-card upload refused");
    const up = await (await fetch(u("/api/bg/panel-image"), { method: "POST", headers: J, body: JSON.stringify({ scope: "zone", targetId: "right_sidebar", dataUrl }) })).json();
    assert.equal(up.zoneBackgrounds.right_sidebar.mode, "image"); assert.equal(up.zoneBackgrounds.right_sidebar.imagePath, "z-right_sidebar.png");
    assert.equal((await fetch(u("/api/bg/panel-image?scope=zone&id=right_sidebar"), { headers: H })).status, 200);
    const cl = await (await fetch(u("/api/bg/panel-image"), { method: "POST", headers: J, body: JSON.stringify({ scope: "zone", targetId: "right_sidebar", clear: true }) })).json();
    assert.equal(cl.zoneBackgrounds.right_sidebar, undefined);
    const fake = await fetch(u("/api/bg/panel-image"), { method: "POST", headers: J, body: JSON.stringify({ scope: "zone", targetId: "right_sidebar", dataUrl: `data:image/png;base64,${Buffer.from("<script>").toString("base64")}` }) });
    assert.equal(fake.status, 415);
  });

  test("proof 1: muted Imported pill, centered header, panel slideshow, Background ▸ menu, 5 weekly bars incl. red Fable 0 %", async () => {
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1440, height: 900 });
    await page.openThread(importedId);
    await page.evaluate(`document.querySelector("#btnRefresh").click(); true`);
    await page.waitFor(`!document.querySelector("#btnRefresh").classList.contains("on") && document.querySelector('#wkChart .hb-row[data-pid="fable"] .hb-fill')?.style.width === "0%"`, 20000);
    const top = JSON.parse(await page.evaluate(`JSON.stringify({ pill: document.querySelector("#projPillName").textContent, muted: document.querySelector("#projPill").classList.contains("muted"), color: getComputedStyle(document.querySelector("#projPillName")).fontStyle, title: document.querySelector("#chatHeadTitle").textContent, tag: document.querySelector("#chatHeadTag").textContent, headH: document.querySelector("#chatHead").getBoundingClientRect().height, headCx: (() => { const h = document.querySelector("#chatHead .ch-inner").getBoundingClientRect(); const v = document.querySelector("#view-chat").getBoundingClientRect(); return Math.round((h.left + h.width / 2) - (v.left + v.width / 2)); })() })`));
    assert.equal(top.pill, "— Imported"); assert.equal(top.muted, true); assert.equal(top.color, "italic");
    assert.equal(top.title, "Antigravity design review: onboarding flow & empty states"); assert.equal(top.tag, "Antigravity");
    assert.ok(top.headH >= 28 && top.headH <= 32, `slim header (${top.headH} px)`); assert.ok(Math.abs(top.headCx) <= 2, "centered");
    assert.equal(await page.evaluate(`document.getElementById("composer").placeholder`), "Reply to fork into a new Hivemind chat…", "imported chat: fork hint in the chat box");
    // bars: all 5 providers in both charts, same order; Fable red, a plain 0 % bar (no "reset" pill over the track)
    const bars = JSON.parse(await page.evaluate(`JSON.stringify({ wk: [...document.querySelectorAll("#wkChart .hb-row")].map((r) => r.dataset.pid), fh: [...document.querySelectorAll("#fhChart .hb-row")].map((r) => r.dataset.pid), fable: (() => { const r = document.querySelector('#wkChart .hb-row[data-pid="fable"]'); const f = r.querySelector(".hb-fill"); return { w: f.style.width, px: f.getBoundingClientRect().width, bg: getComputedStyle(f).backgroundColor, tag: r.querySelector(".hb-reset")?.textContent ?? null, words: r.textContent.trim() }; })() })`));
    assert.deepEqual(bars.wk, ["gclaude", "claude", "fable", "codex", "gemini"]); assert.deepEqual(bars.fh, bars.wk);
    assert.equal(bars.fable.w, "0%"); assert.equal(bars.fable.px, 0, "a clean 0 % bar"); assert.equal(bars.fable.tag, null); assert.equal(bars.fable.words, "", "no floating words over the track");
    assert.equal(bars.fable.bg, "rgb(244, 63, 94)");
    // chat panel slideshow layer active
    await page.waitFor(`(() => { const b = document.querySelector('.dock-pane[data-active="chat"] > .dock-body'); return b && b.dataset.pbg === "slideshow" && b.classList.contains("bgs-host") && /api\\/bg\\/image/.test(b.style.getPropertyValue("--bgs-a") + b.style.getPropertyValue("--bgs-b")); })()`, 15000);
    await sleep(1500); // the first crossfade settles
    // right-click empty chat space -> Background ▸ submenu
    await page.evaluate(`(() => { const t = document.querySelector("#chatScroll"); t.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 300, clientY: 380, button: 2 })); return true; })()`);
    await page.waitFor(`!!document.querySelector(".ctx-menu")`);
    const pos = JSON.parse(await page.evaluate(`JSON.stringify((() => { const it = [...document.querySelectorAll(".ctx-menu .ctx-item")].find((b) => /Background/.test(b.textContent)); const r = it.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })())`));
    await page.hoverAt(pos.x, pos.y);
    await page.waitFor(`document.querySelectorAll(".ctx-menu").length >= 2`, 5000);
    const sub = JSON.parse(await page.evaluate(`JSON.stringify([...document.querySelectorAll(".ctx-menu")][1].innerText)`));
    for (const l of ["This chat: Set image…", "This chat: Set slideshow folder…", "Main Chat: Set image…", "Global: Set image / slideshow…", "Background & slideshow settings…"]) assert.ok(sub.includes(l), l);
    await sleep(250);
    fs.mkdirSync(proofDir, { recursive: true });
    await page.screenshot(path.join(proofDir, "v1230_header_imported_bg_proof.png"));
    assert.deepEqual(page.errors, []);
  });

  test("proof 2: Settings › Appearance & Customizer — Global Folder Slideshow + Zone Backgrounds", async () => {
    const r = await fetch(`${demo.url}/api/settings`, { method: "POST", headers: { ...H, "content-type": "application/json" }, body: JSON.stringify({ bgMode: "slideshow", bgSlideshow: { folder, intervalSec: 300, transition: "kenburns", transitionMs: 1500, order: "shuffle" }, zoneBackgrounds: { left_sidebar: { mode: "none" }, right_sidebar: { mode: "slideshow", folder, intervalSec: 900, transition: "blur" } } }) });
    assert.equal(r.status, 200);
    await page.waitFor(`document.body.dataset.bgSlides === "on"`, 15000);
    // the open right-click submenu's "Background & slideshow settings…" opens Settings focused on the global section
    await page.evaluate(`(() => { const it = [...document.querySelectorAll(".ctx-menu .ctx-item")].find((b) => /Global: Set image/.test(b.textContent)); it.click(); return true; })()`);
    await page.waitFor(`!!document.querySelector("#modalBack [data-bg-global]") && !!document.querySelector("#modalBack [data-zbg-list]")`, 10000);
    await page.waitFor(`document.body.dataset.bgSlides === "on" && /Image \\d+ of 4/.test(document.querySelector("[data-bgs-status]")?.textContent || "")`, 15000);
    const ui = JSON.parse(await page.evaluate(`JSON.stringify({ hang: [...document.querySelectorAll("[data-bgs-hang]")].map((b) => b.textContent), on: document.querySelector("[data-bgs-hang].on")?.textContent, tr: [...document.querySelector("[data-bgs-trans]").options].map((o) => o.textContent), trv: document.querySelector("[data-bgs-trans]").value, mode: document.querySelector("[data-bgmode].on")?.textContent, rows: [...document.querySelectorAll("[data-zbg-row]")].map((r) => r.dataset.zbgRow + "=" + r.querySelector(".pbg-state").textContent), btns: ["[data-bgs-prev]", "[data-bgs-pause]", "[data-bgs-next]"].map((s) => !!document.querySelector(s)), focused: document.querySelector("[data-bg-global]").classList.contains("bg-focus") })`));
    assert.deepEqual(ui.hang, ["15s", "30s", "1m", "5m", "15m", "30m", "1h"]); assert.equal(ui.on, "5m");
    assert.deepEqual(ui.tr, ["Crossfade", "Ken Burns zoom", "Slide", "Blur dissolve", "Instant"]); assert.equal(ui.trv, "kenburns");
    assert.equal(ui.mode, "Folder slideshow"); assert.deepEqual(ui.btns, [true, true, true]); assert.equal(ui.focused, true);
    assert.ok(ui.rows.includes("main_chat=Slideshow · slides (+ subfolders) · 15s") && ui.rows.includes("left_sidebar=None (solid)") && ui.rows.includes("right_sidebar=Slideshow · slides (+ subfolders) · 15m"), ui.rows.join(" | "));
    assert.equal(ui.rows.length, 3, "exactly the three zones (no per-card rows)");
    // scroll so the whole global section + the per-panel list are on screen
    await page.evaluate(`(() => { const body = document.querySelector("#modalBack .set-body"); const g = document.querySelector("[data-bg-global]"); body.scrollTop += g.getBoundingClientRect().top - body.getBoundingClientRect().top - 22; return true; })()`);
    await sleep(400);
    await page.screenshot(path.join(proofDir, "v1230_slideshow_settings_proof.png"));
    // Next advances, Pause persists; hidden document stops the timers (0 % background work)
    const before = await page.evaluate(`document.querySelector("[data-bgs-status]").textContent`);
    await page.evaluate(`document.querySelector("[data-bgs-next]").click(); true`);
    await page.waitFor(`document.querySelector("[data-bgs-status]").textContent !== ${JSON.stringify(before)}`, 8000);
    await page.evaluate(`document.querySelector("[data-bgs-pause]").click(); true`);
    await page.waitFor(`document.querySelector("[data-bgs-pause]").getAttribute("aria-pressed") === "true"`, 8000);
    assert.equal(demo.app.store.state.settings.bgSlideshow.paused, true);
    assert.deepEqual(page.errors, []);
  });

  test("UI: replying in an imported chat switches the view to the new native fork; the import is untouched", async () => {
    const store = demo.app.store;
    const before = JSON.stringify({ thread: store.getThread(importedId), messages: store.getMessages(importedId) });
    await page.openThread(importedId);
    assert.equal(await page.evaluate(`document.getElementById("composer").placeholder`), "Reply to fork into a new Hivemind chat…");
    await page.evaluate(`(() => { const c = document.getElementById("composer"); c.focus(); c.value = "Ship the empty-state copy"; c.dispatchEvent(new Event("input")); c.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); return true; })()`);
    await page.waitFor(`(() => { const id = localStorage.getItem("hmd_thread"); return !!id && id !== ${JSON.stringify(importedId)}; })()`, 15000);
    const forkId = await page.evaluate(`localStorage.getItem("hmd_thread")`);
    const fork = store.getThread(forkId);
    assert.ok(fork && !fork.importedFrom && fork.copiedFrom === importedId && fork.projectId === null);
    await page.waitFor(`[...document.querySelectorAll("#chatList .msg.user")].some((m) => /Ship the empty-state copy/.test(m.textContent))`, 10000);
    const ui = JSON.parse(await page.evaluate(`JSON.stringify({ ph: document.getElementById("composer").placeholder, tag: document.getElementById("chatHeadTag").textContent, value: document.getElementById("composer").value })`));
    assert.equal(ui.ph, "Message Queen Bee or type /g /o /a /f /n...", "native fork: normal placeholder restored");
    assert.notEqual(ui.tag, "Antigravity"); assert.equal(ui.value, "", "composer cleared");
    for (let i = 0; i < 50 && demo.app.orchestrator.isThreadBusy(forkId); i++) await sleep(100);
    assert.equal(JSON.stringify({ thread: store.getThread(importedId), messages: store.getMessages(importedId) }), before, "the imported chat got nothing");
    assert.deepEqual(page.errors, []);
  });
});

// ============================================================ (f) auto-fork imported CLI chats on reply
const IMPORTED_MSGS = () => [
  { role: "user", text: "Review the onboarding flow.", at: Date.now() - 900_000 },
  { role: "assistant", text: "Tightened the spacing on step 2 and fixed the hero contrast.", at: Date.now() - 800_000, meta: { source: "antigravity" } },
  { role: "user", text: "Now the empty states.", at: Date.now() - 700_000 },
];
const snapshot = (store, id) => JSON.stringify({ thread: store.getThread(id), messages: store.getMessages(id) });

describe("v1.2.30 (f) replying to an imported CLI chat forks it into a new native Hivemind chat", () => {
  test("store: forkImportedToNative copies the full history into a native thread, never creates a project, leaves the import untouched", () => {
    const dir = mkTmp("fork");
    try {
      const store = new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "swarm.json") });
      const src = store.importThread({ title: "Antigravity: onboarding", importedFrom: "antigravity", importedKey: "demo:antigravity:onboarding", resumeSessionId: "11111111-2222-3333-4444-555555555555", importedCwd: dir, messages: IMPORTED_MSGS() }).thread;
      assert.equal(src.projectId, null);
      const projectsBefore = store.state.projects.length; const before = snapshot(store, src.id);
      const nt = store.forkImportedToNative(src.id);
      assert.notEqual(nt.id, src.id);
      assert.equal(nt.importedFrom, undefined); assert.equal(nt.importedKey, undefined); assert.equal(nt.syncFrozen, undefined); assert.equal(nt.resumeSessionId, undefined);
      assert.equal(nt.copiedFrom, src.id); assert.equal(nt.projectId, null); assert.equal(nt.title, "Antigravity: onboarding"); assert.equal(nt.messageCount, 3);
      assert.equal(nt.importedCwd, dir, "the recorded folder rides along, so the fork never runs in an unrelated active project");
      assert.equal(store.state.projects.length, projectsBefore, "no project created");
      assert.deepEqual(store.getMessages(nt.id).map((m) => [m.role, m.text]), store.getMessages(src.id).map((m) => [m.role, m.text]));
      assert.ok(store.getMessages(nt.id).every((m) => m.threadId === nt.id));
      // the copy is independent: a new message on the fork never reaches the import
      store.addMessage(nt.id, { role: "user", text: "Fork reply" });
      store.getMessages(nt.id)[1].meta.source = "mutated";
      assert.equal(snapshot(store, src.id), before, "imported thread byte-for-byte untouched");
      // persisted: a fresh store sees both, the import still imported
      const again = new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "swarm.json") });
      assert.equal(again.getThread(src.id).importedFrom, "antigravity"); assert.equal(again.getThread(nt.id).importedFrom, undefined);
      // native threads are refused (nothing to fork)
      assert.throws(() => store.forkImportedToNative(nt.id), /not an imported thread/);
      assert.throws(() => store.forkImportedToNative("thr_missing"), /unknown thread/);
    } finally { rmDirRetry(dir); }
  });

  test("store: folder assignment still turns an imported chat into a project as before", () => {
    const dir = mkTmp("assign"); const folder = path.join(dir, "client-site"); fs.mkdirSync(folder);
    try {
      const store = new StateStore({ dataDir: path.join(dir, "data"), swarmStatePath: path.join(dir, "data", "swarm.json") });
      const src = store.importThread({ title: "Claude Code: client site", importedFrom: "claude", importedKey: "demo:claude:client", messages: IMPORTED_MSGS() }).thread;
      const before = snapshot(store, src.id);
      const r = store.assignThreadToProject(src.id, { path: folder });
      assert.equal(r.copied, true); assert.equal(r.createdProject, true); assert.equal(r.project.name, "client-site");
      assert.equal(r.thread.projectId, r.project.id); assert.equal(r.thread.importedFrom, undefined); assert.equal(r.thread.copiedFrom, src.id);
      assert.equal(store.getMessages(r.thread.id).length, 3);
      assert.equal(snapshot(store, src.id), before, "the import stays untouched");
    } finally { rmDirRetry(dir); }
  });

  test("chat box placeholder: fork hint on imported chats, the normal hint on native chats", () => {
    assert.equal(IMPORTED_FORK_PLACEHOLDER, "Reply to fork into a new Hivemind chat…");
    assert.equal(composerPlaceholder({ importedFrom: "antigravity" }), IMPORTED_FORK_PLACEHOLDER);
    assert.equal(composerPlaceholder({ importedFrom: "codex", projectId: "p1" }), IMPORTED_FORK_PLACEHOLDER);
    assert.equal(composerPlaceholder({ projectId: "p1" }), COMPOSER_PLACEHOLDER);
    assert.equal(composerPlaceholder(null), COMPOSER_PLACEHOLDER);
    const html = fs.readFileSync(path.join(ROOT, "web", "index.html"), "utf8");
    assert.ok(html.includes(`placeholder="${COMPOSER_PLACEHOLDER}"`), "the restored placeholder matches index.html");
    const app = fs.readFileSync(path.join(ROOT, "web", "app.js"), "utf8");
    assert.ok(app.includes("composerPlaceholder(th)") && app.includes("function openForkedThread(sent)") && /await refreshState\(\);\s*openForkedThread\(sent\);/.test(app));
  });

  describe("live server: POST /message on an imported chat", { timeout: 120_000 }, () => {
    let demo; let H;
    before(async () => { demo = await startDemo({ port: 0, serverOptions: { requireAuth: true } }); H = { "x-hivemind-token": demo.app.accessToken, "content-type": "application/json" }; });
    after(async () => { try { await demo?.close(); } catch { /* closed */ } await rmDirRetry(demo?.dataDir); });

    test("the message lands on a brand-new native thread (no project created); the imported thread gets nothing", async () => {
      const store = demo.app.store;
      const src = store.importThread({ title: "Antigravity: pricing page", importedFrom: "antigravity", importedKey: "demo:antigravity:pricing", messages: IMPORTED_MSGS() }).thread;
      const before = snapshot(store, src.id); const projects = store.state.projects.length; const threads = store.state.threads.length;
      const r = await fetch(`${demo.url}/api/threads/${src.id}/message`, { method: "POST", headers: H, body: JSON.stringify({ text: "Continue: tighten the pricing table copy" }) });
      assert.equal(r.status, 202);
      const body = await r.json();
      assert.equal(body.accepted, true); assert.equal(body.forkedFromImported, src.id);
      assert.ok(body.threadId && body.threadId !== src.id); assert.equal(body.thread.id, body.threadId);
      assert.equal(body.thread.importedFrom, undefined); assert.equal(body.thread.projectId, null); assert.equal(body.thread.copiedFrom, src.id);
      assert.equal(store.state.projects.length, projects, "zero projects created"); assert.equal(store.state.threads.length, threads + 1);
      const msgs = store.getMessages(body.threadId);
      assert.deepEqual(msgs.slice(0, 3).map((m) => m.text), IMPORTED_MSGS().map((m) => m.text), "imported history preserved");
      assert.equal(msgs[3].role, "user"); assert.equal(msgs[3].text, "Continue: tighten the pricing table copy");
      for (let i = 0; i < 50 && demo.app.orchestrator?.isThreadBusy?.(body.threadId); i++) await sleep(100); // the demo run settles
      assert.equal(snapshot(store, src.id), before, "imported thread byte-for-byte untouched");
      // a native thread is not forked: same thread, no threadId / forkedFromImported in the answer
      const n = await (await fetch(`${demo.url}/api/threads/${body.threadId}/message`, { method: "POST", headers: H, body: JSON.stringify({ text: "One more", now: true }) })).json();
      assert.equal(n.accepted, true); assert.equal(n.forkedFromImported, undefined); assert.equal(n.threadId, undefined);
      assert.equal(store.state.threads.length, threads + 1);
    });
  });
});
