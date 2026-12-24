// v2.7.1: Studio Setup finds the folders of a brand-new project, plus the v2.7.0 council carry-overs (synthetic data only).
//  1. scanner: folders without code files yet are suggested, real code repos are scanned exactly as before;
//  2. preset mapping, API and dialog text for such a project;
//  3. bounded question parsing and the clean-up of crashed wizard working folders;
//  4. real browser: Escape over Settings asks before it drops anything.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseFollowUpQuestions, scaffoldFolders } from "../server/project_wizard.mjs";
import { createStorageHygiene } from "../server/storage_hygiene.mjs";
import { MAX_REPO_SUGGESTIONS, scanRepoForSuggestions } from "../server/studio_ownership.mjs";
import { STUDIO_PRESETS, buildDepartmentsFromPreset } from "../server/studio_presets.mjs";
import { presetPreviewHtml } from "../web/studio_setup.js";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const BROWSER = findBrowser();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v271-"));
after(() => rmDirRetry(WORK));
let seq = 0;
const tmp = () => { const d = path.join(WORK, `d${++seq}`); fs.mkdirSync(d); return d; };
const put = (root, rel, text = "") => { const f = path.join(root, ...rel.split("/")); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
const dirs = (root, ...rels) => { for (const r of rels) fs.mkdirSync(path.join(root, ...r.split("/")), { recursive: true }); };
const paths = (r) => r.suggestions.map((s) => s.path);
const ownsOf = (list) => Object.fromEntries(list.map((d) => [d.name, d.owns]));

/** A new game project as an AI scaffolds it: many folders, only .gitkeep and .md files. */
function gameScaffold() {
  const d = tmp();
  const keep = (base, ...names) => { for (const n of names) put(d, `${base}/${n}/.gitkeep`); };
  keep("art_source", "bosses", "characters", "concepts", "enemies", "environments", "ui", "vfx");
  keep("audio_source", "music", "sfx", "voice");
  keep("game/assets", "audio", "bosses", "characters", "fonts", "props", "ui");
  keep("game/data", "bosses", "levels", "localization");
  keep("game/scenes", "boot", "bosses", "levels", "menus");
  keep("game/scripts", "ai", "audio", "bosses", "characters", "combat", "core", "enemies", "levels", "save", "settings", "ui");
  keep("game", "shaders", "tests"); keep(".", "tools", "builds", "mockups");
  put(d, "docs/design/game_design.md", "# Design"); put(d, "README.md", "# Demo"); put(d, "planned.md", "- [ ] one"); put(d, ".gitignore", "builds/");
  dirs(d, ".git/objects", ".vscode", "node_modules/pkg", "Saved/Logs");
  return d;
}

describe("1. scanning a project that has folders but no code yet", () => {
  test("the scaffolded department folders are suggested, never the containers, skipped or hidden folders", () => {
    const d = gameScaffold(); const r = scanRepoForSuggestions(d);
    assert.deepEqual({ ok: r.ok, scaffoldOnly: r.scaffoldOnly, sourceFiles: r.sourceFiles, coveragePct: r.coveragePct, leftovers: r.leftovers, leftoverCount: r.leftoverCount, truncated: r.truncated }, { ok: true, scaffoldOnly: true, sourceFiles: 0, coveragePct: 0, leftovers: [], leftoverCount: 0, truncated: false });
    assert.equal(r.suggestions.length, MAX_REPO_SUGGESTIONS);
    for (const p of ["game/scripts/ai", "game/scripts/characters", "game/scripts/combat", "game/scripts/save", "game/scripts/ui", "game/shaders", "game/tests", "tools"]) assert.ok(paths(r).includes(p), `${p} in ${paths(r)}`);
    for (const p of ["game", "game/scripts", "game/assets", "art_source", "audio_source", "node_modules", "Saved", ".git", ".vscode"]) assert.ok(!paths(r).includes(p), p);
    for (const a of paths(r)) for (const b of paths(r)) assert.ok(a === b || !a.startsWith(`${b}/`), `${a} overlaps ${b}`);
    assert.deepEqual(r.suggestions.find((s) => s.path === "game/scripts/combat"), { path: "game/scripts/combat", name: "Combat", files: 0, scaffold: true });
    assert.deepEqual(scanRepoForSuggestions(d), r, "same tree, same answer");
  });

  test("really empty subfolders count like .gitkeep ones; Unreal, Unity and app layouts open to their feature folders", () => {
    const ue = tmp(); put(ue, "Demo.uproject", "{}"); dirs(ue, "Source/Demo/Combat", "Source/Demo/AI", "Source/Demo/UI", "Source/Plain/Public", "Source/Plain/Private");
    const u = scanRepoForSuggestions(ue); assert.equal(u.kind, "unreal"); assert.equal(u.scaffoldOnly, true); assert.deepEqual(paths(u), ["Source/Demo/AI", "Source/Demo/Combat", "Source/Demo/UI", "Source/Plain"]);
    const unity = tmp(); dirs(unity, "Assets/Scripts/Combat", "Assets/Scripts/Items", "Assets/Scenes"); assert.deepEqual(paths(scanRepoForSuggestions(unity)), ["Assets/Scenes", "Assets/Scripts/Combat", "Assets/Scripts/Items"]);
    const web = tmp(); dirs(web, "public", "server/routes", "src/components", "src/pages", "db", "tests"); assert.deepEqual(paths(scanRepoForSuggestions(web)), ["db", "public", "server", "src/components", "src/pages", "tests"]);
    const leaf = tmp(); dirs(leaf, "art_source", "game/scripts"); assert.deepEqual(paths(scanRepoForSuggestions(leaf)), ["art_source", "game/scripts"], "a group folder without subfolders is suggested itself");
  });

  test("a linked folder is never followed", (t) => {
    const d = tmp(); const outside = tmp(); dirs(outside, "combat"); dirs(d, "ui");
    try { fs.symlinkSync(outside, path.join(d, "linked"), "junction"); } catch { t.skip("links are not available"); return; }
    assert.deepEqual(paths(scanRepoForSuggestions(d)), ["ui"]);
  });

  test("one code file is enough for the normal scan: same fields and numbers as before", () => {
    const d = tmp(); for (const m of ["combat", "ui"]) for (let i = 0; i < 3; i++) put(d, `src/${m}/f${i}.js`, "x");
    put(d, "src/index.js", "x"); put(d, "src/empty_yet/.gitkeep"); put(d, "docs/a.md", "x"); put(d, "main.js", "x");
    const r = scanRepoForSuggestions(d);
    assert.deepEqual(r, { ok: true, kind: "unknown", manifests: [], suggestions: [{ path: "src/combat", name: "Combat", files: 3 }, { path: "src/ui", name: "Ui", files: 3 }], coveragePct: 75, sourceFiles: 8, scaffoldOnly: false, leftovers: ["main.js", "src/index.js"], leftoverCount: 2, truncated: false });
  });

  test("an empty folder, or one with only documents or hidden folders, still has 0 folders", () => {
    const docs = tmp(); put(docs, "README.md", "x"); dirs(docs, ".git/objects", "node_modules");
    for (const d of [tmp(), docs]) { const r = scanRepoForSuggestions(d); assert.equal(r.ok, true); assert.deepEqual(r.suggestions, []); assert.equal(r.sourceFiles, 0); assert.equal(r.coveragePct, 0); }
    assert.equal(scanRepoForSuggestions(path.join(WORK, "missing")).ok, false);
  });

  test("the entry limit also bounds the folder pass", () => {
    const d = tmp(); dirs(d, ...Array.from({ length: 40 }, (_, i) => `f${String(i).padStart(2, "0")}`));
    const r = scanRepoForSuggestions(d, { maxEntries: 5 }); assert.equal(r.truncated, true); assert.ok(r.suggestions.length <= 5);
  });
});

describe("2. from the scan to departments", () => {
  test("the eight game departments get the folders that belong to them", () => {
    const owns = ownsOf(buildDepartmentsFromPreset("game_dev", { repoScan: scanRepoForSuggestions(gameScaffold()) }));
    assert.ok(owns["Combat & Abilities"].includes("game/scripts/combat")); assert.ok(owns["Character & Movement"].includes("game/scripts/characters")); assert.ok(owns["AI & NPCs"].includes("game/scripts/ai")); assert.ok(owns["AI & NPCs"].includes("game/scripts/bosses"));
    assert.ok(owns["UI & HUD"].includes("game/scripts/ui")); assert.ok(owns["Items & Progression"].includes("game/scripts/save")); assert.deepEqual(owns["Build, Tools & Tests"], ["game/tests", "tools"]); assert.ok(owns["World Systems"].includes("game/shaders"));
  });

  test("common game folder names reach their department; a picked add-on wins over its parent", () => {
    const scan = { suggestions: ["art_source", "audio_source", "shaders", "scenes", "bosses", "save", "settings"].map((p) => ({ path: p })) };
    const base = ownsOf(buildDepartmentsFromPreset("game_dev", { repoScan: scan }));
    assert.deepEqual([base["Art & Assets"], base["World Systems"], base["AI & NPCs"], base["Items & Progression"], base["UI & HUD"]], [["art_source"], ["audio_source", "shaders", "scenes"], ["bosses"], ["save"], ["settings"]]);
    const more = ownsOf(buildDepartmentsFromPreset("game_dev", { selectedKeys: [...STUDIO_PRESETS.game_dev.departments.map((d) => d.id), "audio", "rendering", "creatures", "save"], repoScan: scan }));
    assert.deepEqual([more["Audio Systems"], more["Rendering & Shaders"], more["Creatures"], more["Save & Persistence"], more["World Systems"]], [["audio_source"], ["shaders"], ["bosses"], ["save"], ["scenes"]]);
  });

  test("every folder set the Guided Project Creator makes is found again by a later scan", () => {
    for (const [type, answers] of [["game_dev", { title: "Demo", engine: "Godot" }], ["game_dev", { title: "Demo", engine: "Unreal Engine 5" }], ["desktop_app", { stack: "Tauri" }], ["web_app", {}]]) {
      const d = tmp(); dirs(d, ...scaffoldFolders(type, answers)); const r = scanRepoForSuggestions(d); assert.equal(r.scaffoldOnly, true, type);
      const mapped = buildDepartmentsFromPreset(type, { repoScan: r }).filter((x) => x.owns.length).length; assert.ok(mapped >= STUDIO_PRESETS[type].departments.length - 1, `${type}: ${mapped} departments got folders from ${paths(r)}`);
    }
  });

  test("API: suggest-from-repo reports the scaffold and apply-preset stores the folders", async () => {
    const demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app", "billing-service"] }, serverOptions: { requireAuth: true } });
    try {
      const post = async (p, body) => { const r = await fetch(`${demo.url}/api/v2/studio/${p}`, { method: "POST", headers: { "content-type": "application/json", "x-hivemind-token": demo.app.accessToken }, body: JSON.stringify(body) }); assert.equal(r.status, 200, p); return r.json(); };
      const { id } = demo.app.store.addProject({ name: "Demo Game", path: gameScaffold() });
      const scan = await post("suggest-from-repo", { projectId: id }); assert.equal(scan.scaffoldOnly, true); assert.equal(scan.suggestions.length, MAX_REPO_SUGGESTIONS); assert.deepEqual(scan.warnings, []);
      const applied = await post("apply-preset", { projectId: id, presetId: "game_dev", selectedKeys: null, repoScan: scan }); assert.equal(applied.departments.length, 9); assert.deepEqual(applied.skipped, []);
      const owns = ownsOf(applied.departments); assert.ok(owns["Combat & Abilities"].includes("game/scripts/combat")); assert.ok(owns["Build, Tools & Tests"].includes("tools"));
      const code = tmp(); put(code, "src/ui/a.js", "x"); const real = await post("suggest-from-repo", { projectId: demo.app.store.addProject({ name: "Demo Code", path: code }).id }); assert.equal(real.scaffoldOnly, false); assert.equal(real.coveragePct, 100);
    } finally { await demo.close(); await rmDirRetry(demo.dataDir); }
  });

  test("the dialog says what was found in plain words", () => {
    const html = (data) => presetPreviewHtml({ presetId: "game_dev", presets: STUDIO_PRESETS, scan: { data } });
    const two = html({ scaffoldOnly: true, coveragePct: 0, suggestions: [{ path: "game/scripts/ai", name: "Ai", files: 0, scaffold: true }, { path: "tools", name: "Tools", files: 0, scaffold: true }] });
    assert.match(two, /<span>2 scaffold folders found \(no code files yet\)<\/span>/); assert.doesNotMatch(two, /of your source files|0 files/); assert.match(two, /data-suggest-add="1"/);
    assert.match(html({ scaffoldOnly: true, coveragePct: 0, suggestions: [{ path: "tools", files: 0, scaffold: true }] }), />1 scaffold folder found \(no code files yet\)</);
    const none = html({ scaffoldOnly: true, coveragePct: 0, suggestions: [] }); assert.match(none, />0 folders found</); assert.doesNotMatch(none, /scaffold/);
    assert.match(html({ scaffoldOnly: false, coveragePct: 82, suggestions: [{ path: "src/ai", files: 12 }] }), />1 folders found · 82% of your source files covered</);
  });
});

describe("3. bounded parsing and crash clean-up", () => {
  const GOOD = '[{"id":"mood","question":"What mood?","options":["Calm","Wild"]}]';
  test("parseFollowUpQuestions tries at most 64 '[' positions", () => {
    assert.equal(parseFollowUpQuestions(`${"[ ".repeat(63)}${GOOD}`).length, 1, "a few stray brackets are fine");
    assert.deepEqual(parseFollowUpQuestions(`${"[ ".repeat(64)}${GOOD}`), [], "position 65 is not tried any more");
    const t0 = performance.now(); assert.deepEqual(parseFollowUpQuestions("[".repeat(40_000)), []); assert.ok(performance.now() - t0 < 1000);
  });

  test("storage clean-up removes crashed wizard folders after 24 hours and nothing else", async (t) => {
    const d = tmp(); const at = path.join(d, "attachments"); const HOUR = 3_600_000;
    const stage = (name, ageH) => { put(d, `attachments/${name}/sub/gameplay.png`, "12345"); const when = new Date(Date.now() - ageH * HOUR); fs.utimesSync(path.join(at, name), when, when); };
    stage("wiz_stage_mabc12_0123456789", 25); stage("wiz_stage_mabc13_0123456789", 23); stage("wiz_stage_mabc14_0123456789", 0); stage("my_wiz_stage_folder", 900);
    put(d, "attachments/wiz_stage_file", "x"); put(d, "attachments/wiz_mabc_0123456789.png", "x"); for (const f of ["wiz_stage_file", "wiz_mabc_0123456789.png"]) fs.utimesSync(path.join(at, f), new Date(0), new Date(0));
    const outside = tmp(); put(outside, "keep.txt", "mine"); let linked = true; try { fs.symlinkSync(outside, path.join(at, "wiz_stage_link"), "junction"); } catch { linked = false; t.diagnostic("links are not available"); }
    const hygiene = createStorageHygiene({ dataDir: d }); const left = () => fs.readdirSync(at).sort();
    const sum = await hygiene.summary(); assert.deepEqual([sum.categories.temp.count, sum.categories.temp.bytes], [1, 5], "the preview lists it"); assert.equal(left().length, linked ? 7 : 6, "a preview removes nothing");
    const r = await hygiene.runAutomatic(); assert.equal(r.ran, true, r.error); assert.equal(r.temp.freedBytes, 5); assert.deepEqual(r.temp.errors, []);
    assert.deepEqual(left(), ["my_wiz_stage_folder", "wiz_mabc_0123456789.png", "wiz_stage_file", ...(linked ? ["wiz_stage_link"] : []), "wiz_stage_mabc13_0123456789", "wiz_stage_mabc14_0123456789"].sort()); assert.equal(fs.readFileSync(path.join(outside, "keep.txt"), "utf8"), "mine");
  });
});

describe("4. Escape in a dialog opened over Settings (headless Chrome)", { skip: BROWSER ? false : "no Chrome / Edge on this machine", timeout: 120_000 }, () => {
  let demo; let page;
  before(async () => { demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app", "billing-service"] }, serverOptions: { requireAuth: true } }); page = await openCdpPage(`${demo.url}/?noReveal=1#token=${encodeURIComponent(demo.app.accessToken)}`); });
  after(async () => { await page?.close(); await demo?.close(); if (demo) await rmDirRetry(demo.dataDir); });
  const ev = (x) => page.evaluate(x);
  const see = (sel) => page.waitFor(`!!document.querySelector(${JSON.stringify(sel)})`, 8000);
  const click = async (sel) => assert.equal(await ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e || e.disabled) return false; e.click(); return true; })()`), true, `click ${sel}`);
  const fill = (sel, v) => ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); e.focus(); e.value = ${JSON.stringify(v)}; e.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
  const escape = async () => { for (const type of ["keyDown", "keyUp"]) await page.S("Input.dispatchKeyEvent", { type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }); await sleep(120); };
  const state = (dialog) => ev(`({ dialog: document.querySelectorAll(".modal-overlay ${dialog}").length, ask: document.querySelectorAll(".modal-overlay [data-ok]").length, settings: !!document.querySelector("#modalBack:not([hidden]) .set-close") })`);

  /** Escape asks, Escape again keeps everything, Discard closes only this dialog. */
  async function escapeAsks(dialog, valueSel, value) {
    await escape(); assert.deepEqual(await state(dialog), { dialog: 1, ask: 1, settings: true }, "Escape asks before anything is dropped");
    await escape(); assert.deepEqual(await state(dialog), { dialog: 1, ask: 0, settings: true }, "Escape answers the question with no");
    assert.equal(await ev(`document.querySelector(${JSON.stringify(valueSel)}).value`), value, "nothing was lost");
    await escape(); await click(".modal-overlay [data-ok]"); await sleep(120); assert.deepEqual(await state(dialog), { dialog: 0, ask: 0, settings: true }, "only this dialog closed");
  }
  const openSettings = async () => { if (!(await state(".x")).settings) await click("#btnSettings"); await see("#modalBack:not([hidden]) .set-close"); };

  test("Guided Project Creator", async () => {
    await openSettings(); await click("#openWizard"); await see(".modal-overlay .pw-type"); await click('[data-type="web_app"]'); await click(".pw [data-next]"); await fill('.pw [data-text="name"]', "Demo Site");
    await escapeAsks(".pw", '.pw [data-text="name"]', "Demo Site");
  });

  test("Hive Studio Setup", async () => {
    await openSettings(); await click("#studioSetup"); await see(".modal-overlay .hs-setup [data-dept-add]"); await sleep(300); await click(".hs-setup [data-dept-add]"); await fill('.hs-setup [data-keep="name"]', "Demo Dept");
    await escapeAsks(".hs-setup", '.hs-setup [data-keep="name"]', "Demo Dept"); assert.deepEqual(page.errors, []);
  });
});
