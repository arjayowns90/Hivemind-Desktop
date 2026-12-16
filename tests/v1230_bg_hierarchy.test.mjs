// v1.2.30 final clean polish pass:
//  (a) Live Usage: a post-reset 0 % weekly bar is a plain 0 % bar - zero "reset" pill / words over the track
//  (b) Chat -> Project -> Global backgrounds: this chat (threadBackgrounds) > this project (projectBackgrounds) > the
//      Chat panel override (panelBackgrounds.chat) > global; per-project / per-chat uploads; Background ▸ chat menu;
//      Settings › Project Backgrounds + "Include subfolders"
//  (c) recursive slideshow scanning (includeSubfolders): depth 5, 2,000 images, natural order, symlink / junction
//      folders never followed, traversal refused, canonical confinement on every streamed file
//  (d) Edit & Resend on an imported CLI chat forks it into a new native chat (the imported mirror is never mutated)
//  (e) headless Chrome 1440×900 full-window ship proof (written only when HMD_PROOF_DIR is set)
// Synthetic temp data only: never the real app state, never the network, never a real credential.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { effectiveChatBg, effectiveZoneBg, projectBgSummary, entryImageUrl, scopedImageUrl, DEFAULT_SLIDESHOW as WEB_DEFAULT_SLIDESHOW, createBackgrounds } from "../web/bg_slideshow.js";
import { panelMenu } from "../web/menu_items.js";
import {
  listSlideFolder, resolveSlideFile, isSafeImageRelPath, normalizeScopedBackgrounds, normalizeSlideshow, migrateBackgrounds, allowedSlideFolders, bgImageKey,
  SLIDE_MAX_DEPTH, SLIDE_MAX_RECURSIVE, DEFAULT_SLIDESHOW,
} from "../server/backgrounds.mjs";
import { claudeCredentialCandidates, discoverClaudeOauthToken, fetchClaudeOauthUsage, parseOauthUsage } from "../server/claude_oauth_usage.mjs";
import { readBrowserUsage, fillFromBrowser } from "../server/telemetry.mjs";
import { StateStore } from "../server/state_store.mjs";
import { rmDirRetry, findBrowser } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mkTmp = (n) => fs.mkdtempSync(path.join(process.env.HMD_PROOF_TMP || os.tmpdir(), `hmd-v1230h-${n}-`));
const FAKE_TOKEN = "sk-ant-oat01-FAKE-v1230h-TOKEN-never-leak-1111";

// tiny dependency-free PNG writer (soft gradient + honeycomb rings) for synthetic slideshow images
const CRC = (() => { const t = new Int32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; } return t; })();
const crc32 = (buf) => { let c = -1; for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0; };
const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type, "latin1"), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td)); return Buffer.concat([len, td, crc]); };
function makePng(w, h, [r1, g1, b1], [r2, g2, b2]) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const t = (x / w + y / h) / 2; const cx = (x % 90) - 45; const cy = (y % 78) - 39; const ring = Math.abs(Math.hypot(cx, cy) - 26) < 2 ? 26 : 0;
      const i = y * (w * 3 + 1) + 1 + x * 3;
      raw[i] = Math.min(255, r1 + (r2 - r1) * t + ring); raw[i + 1] = Math.min(255, g1 + (g2 - g1) * t + ring); raw[i + 2] = Math.min(255, b1 + (b2 - b1) * t + ring);
    }
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
const PNG = makePng(8, 8, [10, 20, 30], [200, 100, 50]);
/** <root>/art: a.png, Characters/hero_2.png, Characters/hero_10.png, Env/Night/sky.webp, deep d1..d7, notes.txt */
function makeArtTree(root, big = false) {
  const art = path.join(root, "art");
  const put = (rel, buf = PNG) => { const f = path.join(art, ...rel.split("/")); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, buf); };
  const pal = [[[46, 26, 84], [214, 120, 40]], [[12, 54, 84], [40, 170, 150]], [[70, 18, 40], [240, 170, 60]]];
  put("a.png", big ? makePng(320, 200, ...pal[0]) : PNG);
  put("Characters/hero_10.png", big ? makePng(320, 200, ...pal[1]) : PNG); put("Characters/hero_2.png", big ? makePng(320, 200, ...pal[2]) : PNG);
  put("Env/Night/sky.webp"); put("Env/notes.txt", Buffer.from("not an image"));
  put("d1/d2/d3/d4/d5/five.png"); put("d1/d2/d3/d4/d5/d6/six.png"); // depth 5 is the deepest folder scanned
  return art;
}

// ============================================================ (a) no "reset" pill
describe("v1.2.30 (a) a post-reset 0 % weekly bar is a clean 0 % bar", () => {
  test("usage_chart.js renders no reset pill / tag / class and styles.css has no .hb-reset rule", () => {
    const js = read("web", "usage_chart.js"); const css = read("web", "styles.css");
    assert.ok(!/hb-reset|>reset<|" reset"|class="[^"]*\breset\b/.test(js), "no reset pill markup or class in the chart");
    assert.ok(!/\.hb-reset|\.hb-row\.reset|\.u-marker\.reset/.test(css), "no reset pill styles");
    assert.match(js, /return `<div class="hb-row" data-u data-pid=/, "every bar row is the same plain row");
  });
});

// ============================================================ (b) Chat -> Project -> Global
describe("v1.2.30 (b) Chat -> Project -> Global background precedence", () => {
  const S = {
    bgSlideshow: { folder: "G", intervalSec: 300, transition: "slide", includeSubfolders: true },
    zoneBackgrounds: { main_chat: { mode: "slideshow", folder: "PANEL" }, right_sidebar: { mode: "none" } },
    projectBackgrounds: { p1: { mode: "slideshow", folder: "C:\\Games\\ConceptArt" }, p2: { mode: "image", imagePath: "p-p2.png", imageVersion: 4 }, p3: { mode: "none" } },
    threadBackgrounds: { t1: { mode: "image", imagePath: "t-t1.png", imageVersion: 9 }, t9: { mode: "slideshow", folder: "T9", includeSubfolders: false } },
  };
  test("this chat > this project > Main Chat zone > global", () => {
    assert.equal(effectiveChatBg(S, { threadId: "t1", projectId: "p1" }).source, "thread", "the chat's own background wins over its project");
    const p = effectiveChatBg(S, { threadId: "t2", projectId: "p1" });
    assert.deepEqual([p.source, p.ownerId, p.mode, p.folder, p.intervalSec, p.transition, p.includeSubfolders], ["project", "p1", "slideshow", "C:\\Games\\ConceptArt", 300, "slide", true], "every chat of the project shares it");
    assert.deepEqual([effectiveChatBg(S, { threadId: "t3", projectId: "p3" }).source, effectiveChatBg(S, { threadId: "t3", projectId: "p3" }).mode], ["project", "none"]);
    const c = effectiveChatBg(S, { threadId: "t4", projectId: "p-unset" });
    assert.deepEqual([c.source, c.folder], ["zone", "PANEL"], "no chat / project override -> the Main Chat zone");
    const g = effectiveChatBg({ ...S, zoneBackgrounds: {} }, { threadId: "t4", projectId: null });
    assert.deepEqual(g, { source: "global" }, "nothing set -> the global background");
    assert.equal(effectiveChatBg(S, { threadId: "t9" }).includeSubfolders, false, "a per-entry includeSubfolders wins");
    assert.equal(effectiveChatBg({ threadBackgrounds: { t1: { mode: "global" } }, projectBackgrounds: { p1: { mode: "none" } } }, { threadId: "t1", projectId: "p1" }).source, "project", "mode global = follow the next level");
    assert.equal(effectiveChatBg({ threadBackgrounds: Object.create({ evil: { mode: "none" } }) }, { threadId: "evil" }).source, "global", "own keys only");
    // sidebar zones are independent of the Main Chat chain
    assert.equal(effectiveZoneBg("right_sidebar", S).mode, "none"); assert.deepEqual(effectiveZoneBg("left_sidebar", S), { source: "global" });
  });
  test("image URLs per scope + Settings summaries + includeSubfolders default", () => {
    assert.equal(entryImageUrl("chat", effectiveChatBg(S, { threadId: "t1" })), "/api/bg/panel-image?scope=thread&id=t1&v=9");
    assert.equal(entryImageUrl("chat", effectiveChatBg(S, { threadId: "x", projectId: "p2" })), "/api/bg/panel-image?scope=project&id=p2&v=4");
    assert.equal(scopedImageUrl("project", "p 1", 2), "/api/bg/panel-image?scope=project&id=p%201&v=2");
    assert.equal(projectBgSummary("p1", S), "Slideshow · ConceptArt (+ subfolders) · 5m");
    assert.equal(projectBgSummary("p2", S), "Custom image"); assert.equal(projectBgSummary("p3", S), "None (solid)"); assert.equal(projectBgSummary("p4", S), "Global");
    assert.equal(WEB_DEFAULT_SLIDESHOW.includeSubfolders, true); assert.equal(DEFAULT_SLIDESHOW.includeSubfolders, true);
  });
  test("right-click Background ▸ on a chat: This chat / This project (<name>) / Main Chat / Global / settings; clears only when set", () => {
    let settings = {}; let ctx = { threadId: "t1", projectId: "p1", projectName: "Starfall" };
    const bg = createBackgrounds({ api: async () => ({}), getSettings: () => settings, getChatContext: () => ctx, doc: { addEventListener() {}, body: { dataset: {} }, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] } });
    const labels = (id = "chat") => panelMenu(id, { panelBackground: (x) => bg.menu(x), paneState: () => ({}) })[0].submenu.filter((x) => x !== "-" && !x.hidden).map((x) => x.label);
    const MAIN = ["Main Chat: Set image…", "Main Chat: Set slideshow folder…", "Main Chat: None (solid)"];
    assert.deepEqual(labels(), ["This chat: Set image…", "This chat: Set slideshow folder…", "This project (Starfall): Set image…", "This project: Set slideshow folder…", ...MAIN, "Global: Set image / slideshow…", "Background & slideshow settings…"]);
    settings = { threadBackgrounds: { t1: { mode: "none" } }, projectBackgrounds: { p1: { mode: "none" } }, zoneBackgrounds: { main_chat: { mode: "none" } } };
    assert.ok(labels().includes("Clear this chat background") && labels().includes("Clear project background") && labels().includes("Clear Main Chat background"));
    ctx = { threadId: "t5", projectId: null, projectName: "" }; settings = {};
    assert.deepEqual(labels("chat:t5"), ["This chat: Set image…", "This chat: Set slideshow folder…", ...MAIN, "Global: Set image / slideshow…", "Background & slideshow settings…"], "no project -> no project items");
    assert.ok(!labels("bees").some((l) => /panel image|panel slideshow/i.test(l)), "no per-card menu on side / dock panels");
  });
  test("server validation: scoped maps, ids, reset to the next level, bounded, lenient migration, allowed folders", () => {
    const dir = mkTmp("scoped"); const art = makeArtTree(dir);
    try {
      let m = normalizeScopedBackgrounds({ p1: { mode: "slideshow", folder: art, includeSubfolders: true }, p2: { mode: "none" } }, {}, { label: "projectBackgrounds" });
      assert.deepEqual(m.p1, { mode: "slideshow", folder: art, includeSubfolders: true });
      m = normalizeScopedBackgrounds({ p2: null, p1: { mode: "global" } }, m);
      assert.deepEqual(m, {}, "null / global removes the override");
      for (const bad of ["../x", "a b", "__proto__", "x".repeat(81)]) assert.throws(() => normalizeScopedBackgrounds({ [bad]: { mode: "none" } }), /not a valid id/, bad);
      assert.throws(() => normalizeScopedBackgrounds({ p1: { mode: "slideshow", folder: path.join(dir, "missing") } }), /not found/);
      assert.throws(() => normalizeScopedBackgrounds({ p1: { mode: "slideshow", folder: art, includeSubfolders: "yes" } }), /includeSubfolders/);
      assert.throws(() => normalizeScopedBackgrounds(Object.fromEntries(Array.from({ length: 501 }, (_, i) => [`t${i}`, { mode: "none" }]))), /at most 500/);
      assert.equal(normalizeSlideshow({ includeSubfolders: false }).includeSubfolders, false);
      assert.throws(() => normalizeSlideshow({ includeSubfolders: 1 }), /includeSubfolders/);
      const mg = migrateBackgrounds({ projectBackgrounds: { p1: { mode: "slideshow", folder: "C:\\gone" }, "bad id": { mode: "none" }, p2: { mode: "spin" } }, threadBackgrounds: { t1: { mode: "image", imagePath: "t-t1.png" } } });
      assert.deepEqual(Object.keys(mg.projectBackgrounds), ["p1"]); assert.deepEqual(mg.threadBackgrounds.t1, { mode: "image", imagePath: "t-t1.png" });
      assert.deepEqual(allowedSlideFolders({ bgSlideshow: { folder: "A" }, zoneBackgrounds: { main_chat: { folder: "B" } }, projectBackgrounds: { p1: { folder: "C" } }, threadBackgrounds: { t1: { folder: "D" } } }), ["A", "B", "C", "D"]);
      assert.equal(bgImageKey("thread", "thr_1"), "t-thr_1"); assert.equal(bgImageKey("project", "p1"), "p-p1"); assert.equal(bgImageKey("zone", "right"), "z-right_sidebar"); assert.equal(bgImageKey("zone", "bees"), null);
      assert.equal(bgImageKey("thread", "../x"), null); assert.equal(bgImageKey("nope", "x"), null);
    } finally { rmDirRetry(dir); }
  });
  test("StateStore persists project / chat backgrounds and per-scope uploaded images", () => {
    const dir = mkTmp("store"); const art = makeArtTree(dir);
    try {
      const mk = () => new StateStore({ dataDir: path.join(dir, "data"), swarmStatePath: path.join(dir, "data", "swarm.json") });
      const store = mk();
      assert.deepEqual([store.state.settings.projectBackgrounds, store.state.settings.threadBackgrounds], [{}, {}]);
      const pid = store.addProject({ name: "starfall", path: dir }).id; const tid = store.addThread({ title: "Boss fight", projectId: pid }).id;
      store.updateSettings({ projectBackgrounds: { [pid]: { mode: "slideshow", folder: art } } });
      store.setPanelBackgroundImage(tid, { imagePath: `t-${tid}.png`, imageVersion: 7 }, "thread");
      assert.throws(() => store.setPanelBackgroundImage("thr_missing", { imagePath: "t-thr_missing.png", imageVersion: 1 }, "thread"), /unknown thread/);
      const again = mk();
      assert.equal(again.state.settings.projectBackgrounds[pid].folder, art);
      assert.deepEqual(again.state.settings.threadBackgrounds[tid], { mode: "image", imagePath: `t-${tid}.png`, imageVersion: 7 });
      again.setPanelBackgroundImage(tid, null, "thread"); again.updateSettings({ projectBackgrounds: { [pid]: null } });
      assert.deepEqual([again.state.settings.projectBackgrounds, again.state.settings.threadBackgrounds], [{}, {}]);
      // deleting a chat / project drops its background entry (and its stored image) too
      again.updateSettings({ projectBackgrounds: { [pid]: { mode: "none" } }, threadBackgrounds: { [tid]: { mode: "none" } } });
      again.deleteThread(tid); again.removeProject(pid);
      assert.deepEqual([again.state.settings.projectBackgrounds, again.state.settings.threadBackgrounds], [{}, {}]);
    } finally { rmDirRetry(dir); }
  });
  test("Settings › Appearance: Project Backgrounds section right after Zone Backgrounds + an Include subfolders checkbox", () => {
    const bg = createBackgrounds({ api: async () => ({}), getSettings: () => ({ bgSlideshow: { includeSubfolders: true }, projectBackgrounds: { p1: { mode: "none" } } }), getProjects: () => [{ id: "p1", name: "Starfall <b>" }, { id: "p2", name: "beta-lib" }], doc: { addEventListener() {}, body: { dataset: {} }, getElementById: () => null, querySelector: () => null } });
    const html = bg.settingsHtml();
    assert.ok(html.indexOf("data-bg-zones") > 0 && html.indexOf("data-bg-zones") < html.indexOf("data-bg-projects"), "right after Zone Backgrounds");
    assert.match(html, /<h3>Project Backgrounds<\/h3>/);
    assert.match(html, /data-prbg-row="p1"><span class="pbg-name">Starfall &lt;b&gt;<\/span><span class="pbg-state"[^>]*>None \(solid\)</, "escaped names + state");
    for (const b of ["data-prbg-img", "data-prbg-folder", "data-prbg-none", "data-prbg-reset"]) assert.equal((html.match(new RegExp(`${b}="p\\d"`, "g")) || []).length, 2, b);
    assert.match(html, /<input type="checkbox" data-bgs-sub checked> Include subfolders/);
    const app = read("web", "app.js");
    assert.ok(app.includes("getChatContext: (paneId) =>") && app.includes("getProjects: () =>"), "app.js supplies the chat context");
    assert.match(app, /if \(bgCtx !== lastBgCtx && S\.st\) \{ lastBgCtx = bgCtx; queueMicrotask\(\(\) => backgrounds\.apply/, "switching chats re-resolves the chat background");
  });
});

// ============================================================ (c) recursive scanning
describe("v1.2.30 (c) recursive subfolder slideshow scanning with traversal / symlink safety", () => {
  let dir; let art;
  before(() => { dir = mkTmp("scan"); art = makeArtTree(dir); fs.writeFileSync(path.join(dir, "secret.png"), PNG); fs.mkdirSync(path.join(dir, "outside")); fs.writeFileSync(path.join(dir, "outside", "leak.png"), PNG); });
  after(() => rmDirRetry(dir));

  test("includeSubfolders lists nested images in natural order down to depth 5 (default: direct files only)", () => {
    assert.deepEqual(listSlideFolder(art).images, ["a.png"], "flat by default (back-compat)");
    const r = listSlideFolder(art, { includeSubfolders: true });
    assert.deepEqual(r.images, ["a.png", "Characters/hero_2.png", "Characters/hero_10.png", "d1/d2/d3/d4/d5/five.png", "Env/Night/sky.webp"]);
    assert.equal(SLIDE_MAX_DEPTH, 5); assert.equal(SLIDE_MAX_RECURSIVE, 2000);
    assert.ok(!r.images.some((n) => n.includes("six.png")), "a 6th-level folder is never scanned");
    const capped = listSlideFolder(art, { includeSubfolders: true, max: 2 });
    assert.deepEqual([capped.images.length, capped.truncated], [2, true], "bounded");
    for (const n of r.images) assert.ok(resolveSlideFile(art, n).file.startsWith(fs.realpathSync.native(art)), `${n} streams from inside the folder`);
  });
  test("traversal, separators, too-deep and non-image names are refused", () => {
    for (const bad of ["../secret.png", "Characters/../../secret.png", "Characters\\hero_2.png", "/a.png", "Characters//hero_2.png", "./a.png", "C:/a.png", "d1/d2/d3/d4/d5/d6/six.png", "Env/notes.txt", "Characters/", "a.png\0x"]) {
      assert.equal(isSafeImageRelPath(bad), false, bad);
      assert.throws(() => resolveSlideFile(art, bad), (e) => e.status === 403 || e.status === 404, `blocked: ${JSON.stringify(bad)}`);
    }
    assert.throws(() => resolveSlideFile(art, "Characters/missing.png"), (e) => e.status === 404);
  });
  test("symlinked / junction folders are never followed and their files are never streamed", () => {
    let linked = false;
    try { fs.symlinkSync(path.join(dir, "outside"), path.join(art, "Escape"), process.platform === "win32" ? "junction" : "dir"); linked = true; } catch { /* no link rights */ }
    if (!linked) return;
    try {
      assert.ok(!listSlideFolder(art, { includeSubfolders: true }).images.some((n) => n.startsWith("Escape/")), "the link folder is skipped");
      assert.throws(() => resolveSlideFile(art, "Escape/leak.png"), (e) => e.status === 403, "a file reached through a link is refused");
    } finally { fs.rmSync(path.join(art, "Escape"), { recursive: false, force: true }); }
  });
});

// ============================================================ live server: HTTP scopes + Edit & Resend fork
const IMPORTED_MSGS = () => [
  { role: "user", text: "Sketch the boss arena.", at: Date.now() - 900_000 },
  { role: "assistant", text: "Here is a layout with three tiers and a lava moat.", at: Date.now() - 800_000, meta: { source: "claude" } },
  { role: "user", text: "Make the moat narrower.", at: Date.now() - 700_000 },
  { role: "assistant", text: "Narrowed it to two tiles.", at: Date.now() - 600_000, meta: { source: "claude" } },
];
const snapshot = (store, id) => JSON.stringify({ thread: store.getThread(id), messages: store.getMessages(id) });

describe("v1.2.30 (b+c+d) live server: scoped backgrounds over HTTP + Edit & Resend auto-fork", { timeout: 120_000 }, () => {
  let demo; let H; let dir; let art;
  before(async () => {
    demo = await startDemo({ port: 0, serverOptions: { requireAuth: true } });
    H = { "x-hivemind-token": demo.app.accessToken, "content-type": "application/json" };
    dir = mkTmp("http"); art = makeArtTree(dir);
  });
  after(async () => { try { await demo?.close(); } catch { /* closed */ } await rmDirRetry(demo?.dataDir); rmDirRetry(dir); });
  const u = (p) => `${demo.url}${p}`;

  test("project slideshow folder: listed with sub=1 (nested), streamed by relative name; unpicked folders 403", async () => {
    const store = demo.app.store; const pid = store.state.projects[0].id;
    const r = await fetch(u("/api/settings"), { method: "POST", headers: H, body: JSON.stringify({ projectBackgrounds: { [pid]: { mode: "slideshow", folder: art } } }) });
    assert.equal(r.status, 200);
    const flat = await (await fetch(u(`/api/bg/folder?folder=${encodeURIComponent(art)}`), { headers: H })).json();
    assert.deepEqual(flat.images, ["a.png"]);
    const deep = await (await fetch(u(`/api/bg/folder?folder=${encodeURIComponent(art)}&sub=1`), { headers: H })).json();
    assert.ok(deep.images.includes("Characters/hero_10.png") && deep.images.includes("Env/Night/sky.webp"));
    const img = await fetch(u(`/api/bg/image?folder=${encodeURIComponent(art)}&name=${encodeURIComponent("Characters/hero_2.png")}`), { headers: H });
    assert.equal(img.status, 200); assert.equal(img.headers.get("content-type"), "image/png");
    assert.equal((await fetch(u(`/api/bg/image?folder=${encodeURIComponent(art)}&name=${encodeURIComponent("Characters/../../secret.png")}`), { headers: H })).status, 403);
    assert.equal((await fetch(u(`/api/bg/folder?folder=${encodeURIComponent(dir)}&sub=1`), { headers: H })).status, 403, "the parent was never picked");
    await fetch(u("/api/settings"), { method: "POST", headers: H, body: JSON.stringify({ projectBackgrounds: { [pid]: null } }) });
    assert.equal((await fetch(u(`/api/bg/folder?folder=${encodeURIComponent(art)}`), { headers: H })).status, 403, "cleared -> no longer served");
  });
  test("per-chat / per-project uploaded images: stored per scope, served per scope, cleared back to the next level", async () => {
    const store = demo.app.store; const pid = store.state.projects[0].id; const tid = store.addThread({ title: "Arena art", projectId: pid }).id;
    const dataUrl = `data:image/png;base64,${PNG.toString("base64")}`;
    const t = await (await fetch(u("/api/bg/panel-image"), { method: "POST", headers: H, body: JSON.stringify({ scope: "thread", targetId: tid, dataUrl }) })).json();
    assert.equal(t.threadBackgrounds[tid].mode, "image"); assert.equal(t.threadBackgrounds[tid].imagePath, `t-${tid}.png`);
    const p = await (await fetch(u("/api/bg/panel-image"), { method: "POST", headers: H, body: JSON.stringify({ scope: "project", targetId: pid, dataUrl }) })).json();
    assert.equal(p.projectBackgrounds[pid].imagePath, `p-${pid}.png`);
    assert.equal((await fetch(u(`/api/bg/panel-image?scope=thread&id=${tid}`), { headers: H })).status, 200);
    assert.equal((await fetch(u(`/api/bg/panel-image?scope=project&id=${pid}`), { headers: H })).status, 200);
    assert.equal((await fetch(u("/api/bg/panel-image"), { method: "POST", headers: H, body: JSON.stringify({ scope: "thread", targetId: "thr_nope", dataUrl }) })).status, 404);
    assert.equal((await fetch(u("/api/bg/panel-image"), { method: "POST", headers: H, body: JSON.stringify({ scope: "thread", targetId: "../x", dataUrl }) })).status, 400);
    assert.equal((await fetch(u("/api/bg/panel-image"), { method: "POST", headers: H, body: JSON.stringify({ scope: "galaxy", targetId: tid, dataUrl }) })).status, 400);
    const c = await (await fetch(u("/api/bg/panel-image"), { method: "POST", headers: H, body: JSON.stringify({ scope: "thread", targetId: tid, clear: true }) })).json();
    assert.equal(c.threadBackgrounds[tid], undefined);
    assert.equal((await fetch(u(`/api/bg/panel-image?scope=thread&id=${tid}`), { headers: H })).status, 404);
    assert.equal((await fetch(u(`/api/bg/panel-image?scope=thread&id=${tid}`))).status, 401, "token required");
  });
  test("Edit & Resend on an imported CLI chat forks it into a new native chat; the imported mirror is untouched", async () => {
    const store = demo.app.store;
    const src = store.importThread({ title: "Claude Code: boss arena", importedFrom: "claude", importedKey: "demo:claude:arena", messages: IMPORTED_MSGS() }).thread;
    const before = snapshot(store, src.id); const threads = store.state.threads.length; const projects = store.state.projects.length;
    // invalid edits are refused BEFORE any fork is made
    for (const body of [{ index: 1, text: "x" }, { index: 99, text: "x" }, { index: 2, text: "  " }]) {
      assert.equal((await fetch(u(`/api/threads/${src.id}/edit-resend`), { method: "POST", headers: H, body: JSON.stringify(body) })).status, 400, JSON.stringify(body));
    }
    assert.equal(store.state.threads.length, threads, "no stray fork");
    const r = await fetch(u(`/api/threads/${src.id}/edit-resend`), { method: "POST", headers: H, body: JSON.stringify({ index: 2, text: "Make the moat wider and add a bridge." }) });
    assert.equal(r.status, 202);
    const body = await r.json();
    assert.equal(body.forkedFromImported, src.id); assert.ok(body.threadId && body.threadId !== src.id);
    const fork = store.getThread(body.threadId);
    assert.ok(fork && !fork.importedFrom && fork.copiedFrom === src.id); assert.equal(store.state.projects.length, projects, "no project created");
    const msgs = store.getMessages(body.threadId);
    assert.deepEqual(msgs.slice(0, 3).map((m) => [m.role, m.text]), [["user", "Sketch the boss arena."], ["assistant", "Here is a layout with three tiers and a lava moat."], ["user", "Make the moat wider and add a bridge."]]);
    assert.equal(msgs[2].meta.edited, true); assert.equal(msgs[2].meta.imported, undefined);
    for (let i = 0; i < 50 && demo.app.orchestrator?.isThreadBusy?.(body.threadId); i++) await sleep(100);
    assert.equal(snapshot(store, src.id), before, "the imported chat is byte-for-byte untouched");
    // a native thread still edits in place (no fork)
    const n = await (await fetch(u(`/api/threads/${body.threadId}/edit-resend`), { method: "POST", headers: H, body: JSON.stringify({ index: 0, text: "Sketch the volcano arena." }) })).json();
    assert.equal(n.forkedFromImported, undefined); assert.equal(n.threadId, body.threadId);
    const app = read("web", "app.js");
    assert.match(app, /S\.editing = null; await refreshState\(\); openForkedThread\(r\); scrollChat\(true\);/, "the client switches to the fork");
  });
});

// ============================================================ Live usage credentials discovery (fake files only)
describe("v1.2.30 Claude / Fable live usage: generic credentials discovery, never a token in any output", () => {
  test("candidates: CLAUDE_CONFIG_DIR, ~/.claude, XDG, %LOCALAPPDATA%\\Claude-Data\\* (bounded), macOS app folder", () => {
    const home = path.join(path.sep, "home", "demo");
    const ents = [{ name: "claude_profile1", isDirectory: () => true, isSymbolicLink: () => false }, { name: "evil link", isDirectory: () => true, isSymbolicLink: () => false }, { name: "linked", isDirectory: () => true, isSymbolicLink: () => true }, { name: "file.json", isDirectory: () => false }];
    const win = claudeCredentialCandidates({ env: { CLAUDE_CONFIG_DIR: path.join(home, "cfg"), LOCALAPPDATA: path.join(home, "Local") }, home, platform: "win32", listDir: () => ents });
    assert.equal(win[0], path.join(home, "cfg", ".credentials.json"));
    assert.ok(win.includes(path.join(home, ".claude", ".credentials.json")));
    assert.ok(win.includes(path.join(home, "Local", "Claude-Data", "claude_profile1", "claude-code", ".credentials.json")));
    assert.ok(!win.some((p) => p.includes("evil link") || p.includes("linked")), "odd names / links are skipped");
    const lin = claudeCredentialCandidates({ env: {}, home, platform: "linux", listDir: () => { throw new Error("never listed"); } });
    assert.deepEqual(lin, [path.join(home, ".claude", ".credentials.json"), path.join(home, ".claude", "credentials.json"), path.join(home, ".config", "claude", ".credentials.json")]);
    const src = read("server", "claude_oauth_usage.mjs");
    assert.ok(!/claude_[a-z0-9]{8,}/i.test(src.replace(/claude_profile1/g, "")) && !/Users[\\/]+\w/.test(src), "no machine-specific profile ids or user paths");
  });
  test("the first non-expired token wins; expired-only reports 'credentials expired'; the Keychain is a fallback", async () => {
    const dir = mkTmp("creds");
    try {
      const a = path.join(dir, "a.json"); const b = path.join(dir, "b.json");
      fs.writeFileSync(a, JSON.stringify({ claudeAiOauth: { accessToken: "expired-FAKE", expiresAt: Date.now() - 1000 } }));
      assert.deepEqual(await discoverClaudeOauthToken({ credsPaths: [path.join(dir, "missing.json"), a] }), { token: null, reason: "credentials expired" });
      assert.deepEqual(await discoverClaudeOauthToken({ credsPaths: [] }), { token: null, reason: "no credentials" });
      fs.writeFileSync(b, JSON.stringify({ claudeAiOauth: { accessToken: FAKE_TOKEN, expiresAt: Date.now() + 3600e3 } }));
      assert.equal((await discoverClaudeOauthToken({ credsPaths: [a, b] })).token, FAKE_TOKEN);
      assert.equal((await discoverClaudeOauthToken({ credsPaths: [a], keychain: async () => JSON.stringify({ claudeAiOauth: { accessToken: FAKE_TOKEN } }) })).token, FAKE_TOKEN);
      const results = [
        await fetchClaudeOauthUsage({ credsPaths: [a], fetchImpl: async () => { throw new Error("never"); } }),
        await fetchClaudeOauthUsage({ credsPaths: [a, b], fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ seven_day: { utilization: 8, resets_at: "2026-12-20T00:00:00Z" }, five_hour: null, limits: [{ kind: "weekly_all", group: "weekly", percent: 8, scope: null }, { kind: "weekly_scoped", group: "weekly", percent: 3, resets_at: "2026-12-19T00:00:00Z", scope: { model: { id: null, display_name: "Fable" } } }] }) }) }),
      ];
      assert.deepEqual(results[0], { ok: false, error: "credentials expired" });
      assert.equal(results[1].ok, true); assert.equal(results[1].claude.weeklyPct, 8); assert.equal(results[1].fable.weeklyPct, 3, "Fable from the limits[] list");
      assert.ok(!JSON.stringify(results).includes(FAKE_TOKEN) && !JSON.stringify(results).includes("FAKE-v1230h"));
    } finally { rmDirRetry(dir); }
  });
  test("limits[] parsing: Fable weekly scoped by model; the classic seven_day_fable still wins when present", () => {
    const now = Date.parse("2026-12-14T12:00:00Z");
    const r = parseOauthUsage({ five_hour: null, seven_day: null, limits: [{ kind: "weekly_all", group: "weekly", percent: 12, resets_at: "2026-12-18T00:00:00Z", scope: null }, { kind: "weekly_scoped", group: "weekly", percent: 0, resets_at: "2026-12-20T00:00:00Z", scope: { model: { display_name: "Fable" } } }] }, now);
    assert.deepEqual([r.claude.weeklyPct, r.fable.weeklyPct, r.fable.weeklyResetsAt], [12, 0, Date.parse("2026-12-20T00:00:00Z")]);
    assert.equal(parseOauthUsage({ seven_day_fable: { utilization: 44 }, limits: [{ group: "weekly", percent: 1, scope: { model: { display_name: "Fable" } } }] }, now).fable.weeklyPct, 44);
  });
  test("hivemind_browser_usage.json fills only the Google windows the live agy probe did not report", () => {
    const dir = mkTmp("bu");
    try {
      const f = path.join(dir, "browser.json");
      fs.writeFileSync(f, JSON.stringify({ version: 1, updated_at: 1797000000, google_claude: { weekly_used: 98, weekly_resets_at: 1797300000, weekly_at: 1797000000, five_h_used: 33, five_h_resets_at: 1797010000, five_h_at: 1797000000 }, google_gemini: { weekly_used: 15, five_h_used: "x" } }));
      const b = readBrowserUsage(f);
      assert.deepEqual([b.gclaude.weeklyPct, b.gclaude.fiveHPct, b.gclaude.weeklyResetsAt, b.gemini.weeklyPct, b.gemini.fiveHPct], [98, 33, 1797300000000, 15, null]);
      const filled = fillFromBrowser({ ok: true, buckets: {}, providers: { gclaude: { source: "agy", weeklyPct: 40, at: 1 } } }, b);
      assert.deepEqual([filled.providers.gclaude.weeklyPct, filled.providers.gclaude.fiveHPct, filled.providers.gemini.weeklyPct], [40, 33, 15], "live agy wins, the file only fills gaps");
      assert.equal(readBrowserUsage(path.join(dir, "missing.json")), null); assert.equal(fillFromBrowser(null, null), null);
    } finally { rmDirRetry(dir); }
  });
});

// ============================================================ (e) full-window ship proof
const BROWSER = findBrowser();
const PROOF_DIR = process.env.HMD_PROOF_DIR || "";
describe("v1.2.30 (e) headless Chrome 1440×900 ship proof", { skip: BROWSER ? false : "no Chrome / Edge on this machine", timeout: 180_000 }, () => {
  let demo; let page; let dir; let importedId; let pid;
  before(async () => {
    demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["starfall-game", "beta-lib"] }, serverOptions: { requireAuth: true } });
    const store = demo.app.store;
    for (const w of store.state.workers) if (["working", "queued", "starting"].includes(w.status)) store.upsertWorker({ id: w.id, status: "done", endedAt: Date.now() });
    dir = mkTmp("proof"); const art = makeArtTree(dir, true);
    pid = store.state.projects.find((p) => p.name === "starfall-game").id;
    // an imported Claude Code chat filed in the project's folder
    importedId = store.importThread({ title: "Claude Code: boss arena concept pass", projectId: pid, importedFrom: "claude", importedKey: "demo:claude:arena-proof", messages: IMPORTED_MSGS() }).thread.id;
    const sec = (ms) => Math.round(ms / 1000); // Fable's weekly window reset a minute ago: a clean 0 % bar, no pill
    fs.writeFileSync(path.join(demo.dataDir, "rl-fable.json"), JSON.stringify({ at: sec(Date.now() - 8 * 864e5), model: "claude-fable-5-2", rate_limits: { seven_day: { used_percentage: 97, resets_at: sec(Date.now() - 60_000) }, five_hour: { used_percentage: 12, resets_at: sec(Date.now() + 3 * 3600e3) } } }));
    store.updateSettings({ projectBackgrounds: { [pid]: { mode: "slideshow", folder: art, intervalSec: 60 } } });
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1440, height: 900 });
  });
  after(async () => { const removed = await page?.close(); assert.notEqual(removed, false, "temp Chrome profile removed"); try { await demo?.close(); } catch { /* closed */ } await rmDirRetry(demo?.dataDir); rmDirRetry(dir); });

  test("5 weekly bars (red Fable 0 %, zero reset pill), zero right-dock scrollbars, project slideshow, chat Background ▸ menu, fork placeholder", async () => {
    await page.openThread(importedId);
    await page.evaluate(`document.querySelector("#btnRefresh").click(); true`);
    await page.waitFor(`!document.querySelector("#btnRefresh").classList.contains("on") && document.querySelector('#wkChart .hb-row[data-pid="fable"] .hb-fill')?.style.width === "0%"`, 20000);
    const bars = JSON.parse(await page.evaluate(`JSON.stringify({ wk: [...document.querySelectorAll("#wkChart .hb-row")].map((r) => r.dataset.pid), pills: document.querySelectorAll(".hb-reset, #usage .reset").length, words: [...document.querySelectorAll("#wkChart .hb-row, #fhChart .hb-row")].map((r) => r.textContent.trim()).join(""), bg: getComputedStyle(document.querySelector('#wkChart .hb-row[data-pid="fable"] .hb-fill')).backgroundColor })`));
    assert.deepEqual(bars.wk, ["gclaude", "claude", "fable", "codex", "gemini"]);
    assert.equal(bars.pills, 0, "zero reset pills"); assert.equal(bars.words, "", "zero words over any bar"); assert.equal(bars.bg, "rgb(244, 63, 94)", "Fable is red");
    assert.equal(await page.evaluate(`document.getElementById("composer").placeholder`), "Reply to fork into a new Hivemind chat…");
    // the project's subfolder slideshow paints the chat pane (Chat -> Project -> Global)
    await page.waitFor(`(() => { const b = document.querySelector('.dock-pane[data-active="chat"] > .dock-body'); return b && b.dataset.pbg === "slideshow" && b.dataset.pbgSrc === "project" && /api\\/bg\\/image/.test(b.style.getPropertyValue("--bgs-a") + b.style.getPropertyValue("--bgs-b")); })()`, 15000);
    await page.waitFor(`document.getElementById("toast")?.hidden !== false`, 6000); // the "Live usage refreshed" toast has gone
    await sleep(1200);
    const dock = JSON.parse(await page.evaluate(`JSON.stringify(["charts", "models", "protocol", "bees"].map((id) => { const b = document.querySelector('.dpanel[data-panel="' + id + '"]').parentElement; return { id, sh: b.scrollHeight, ch: b.clientHeight, gutter: b.offsetWidth - b.clientWidth }; }))`));
    for (const d of dock) { assert.ok(d.sh <= d.ch + 1, `${d.id}: no scrollbar (${d.sh}/${d.ch})`); assert.ok(d.gutter <= 0.5, `${d.id}: no scrollbar gutter`); }
    const fin = JSON.parse(await page.evaluate(`JSON.stringify((() => { const s = document.querySelector('#bees .bz-sec[data-sec="finished"]'); return s ? { sw: getComputedStyle(s).scrollbarWidth, gutter: s.offsetWidth - s.clientWidth } : null; })())`));
    if (fin) { assert.equal(fin.sw, "none", "the Bees archive shows no resting scrollbar"); assert.ok(fin.gutter <= 0.5, `archive gutter ${fin.gutter}`); }
    await page.evaluate(`(() => { const t = document.querySelector("#chatScroll"); t.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 420, clientY: 300, button: 2 })); return true; })()`);
    await page.waitFor(`!!document.querySelector(".ctx-menu")`);
    const pos = JSON.parse(await page.evaluate(`JSON.stringify((() => { const it = [...document.querySelectorAll(".ctx-menu .ctx-item")].find((b) => /Background/.test(b.textContent)); const r = it.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })())`));
    await page.hoverAt(pos.x, pos.y);
    await page.waitFor(`document.querySelectorAll(".ctx-menu").length >= 2`, 5000);
    const sub = JSON.parse(await page.evaluate(`JSON.stringify([...document.querySelectorAll(".ctx-menu")][1].innerText)`));
    for (const l of ["This chat: Set image…", "This chat: Set slideshow folder…", "This project (starfall-game): Set image…", "This project: Set slideshow folder…", "Clear project background", "Global: Set image / slideshow…", "Background & slideshow settings…"]) assert.ok(sub.includes(l), l);
    await sleep(300);
    if (PROOF_DIR) { fs.mkdirSync(PROOF_DIR, { recursive: true }); await page.screenshot(path.join(PROOF_DIR, "v1230_final_ship_proof.png")); }
    assert.deepEqual(page.errors, []);
  });
});
