// v2.7.0 ✨ Guided Project Creator (DAT-11, MNU-10), offline: fake seats and image services, temp folders, headless Chrome.
//  1. pure: folder names, target folder checks, prompts, question parsing, blueprint files;
//  2. service + API: pictures from the seat / API / upload, SAVE and END NOW, the scaffold, everything it refuses;
//  3. real browser: both launch points, every step (v2.9.0: with the method left open; tests/v290_phase6_wizard.test.mjs has step 4), one owner of #modalBack, Escape, and the Launch button.
// Scaffold targets live in <repo>/.tmp (gitignored), because os.tmpdir() is inside AppData and the creator refuses it.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateImageViaApi } from "../server/capabilities.mjs";
import { parsePlannedDetailed } from "../server/index.mjs";
import {
  ATTACHMENT_NAME_RE, COMMIT_MESSAGE, WIZARD_TYPES, buildBlueprintFiles, buildConceptPrompt, buildFollowUpPrompt, builtinFollowUps, cleanAnswers,
  createProjectWizardService, imagePathsInReply, moduleName, parseFollowUpQuestions, readConfinedImage, sanitizeProjectSlug, scaffoldFolders, validateTargetDir,
} from "../server/project_wizard.mjs";
import * as runners from "../server/runners.mjs";
import { OWNED_ATTACHMENT_RE } from "../server/storage_hygiene.mjs";
import { STUDIO_PRESETS, buildDepartmentsFromPreset } from "../server/studio_presets.mjs";
import { conceptCardHtml, designStepHtml, generatorLine, wizardHtml } from "../web/project_wizard.js";
import { enablePromptHtml, studioBarHtml } from "../web/studio_hive_view.js";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BROWSER = findBrowser();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 8000) { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`); await sleep(15); } }
fs.mkdirSync(path.join(ROOT, ".tmp"), { recursive: true });
const WORK = fs.mkdtempSync(path.join(ROOT, ".tmp", "hmd-v270-"));
after(() => rmDirRetry(WORK));
let seq = 0;
const parentDir = () => { const d = path.join(WORK, `parent-${++seq}`); fs.mkdirSync(d, { recursive: true }); return d; };
/** Smallest real PNG / JPEG header bytes the magic check accepts. */
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]), Buffer.from("JFIF\0"), Buffer.alloc(32)]);
const isWin = process.platform === "win32";
const WIN = { skip: isWin ? false : "Windows paths" };

describe("1. pure functions", () => {
  test("sanitizeProjectSlug: safe Windows folder names", () => {
    const table = [["Sky Forge", "Sky-Forge"], ['a/b\\c:d*e?"f<g>h|i', "a-b-c-d-e-f-g-h-i"], ["  trailing dots... ", "trailing-dots"], ["../../up", "up"], ["..", ""], ["", ""], [null, ""], ["-rf", "rf"], [".hidden", "hidden"], ["Tiny\u0000Game\n2", "Tiny-Game-2"], ["日本 ゲーム", "日本-ゲーム"], ["short~1", "short-1"]];
    for (const [raw, want] of table) assert.equal(sanitizeProjectSlug(raw), want, JSON.stringify(raw));
    for (const n of ["CON", "prn", "Aux", "NUL", "COM1", "com9", "LPT1", "lpt9", "CON.txt", "nul.", "COM¹"]) assert.match(sanitizeProjectSlug(n), /^project-/i, `${n} is a reserved device name`);
    assert.equal(sanitizeProjectSlug("console"), "console"); assert.ok(sanitizeProjectSlug("x".repeat(300)).length <= 64);
    for (const n of ["a.", "b ", "c. ."]) assert.doesNotMatch(sanitizeProjectSlug(n), /[. ]$/);
  });

  test("validateTargetDir: a new or empty folder is fine and nothing is created", () => {
    const dir = parentDir(); const r = validateTargetDir({ parentDir: dir, name: "Sky Forge" });
    assert.deepEqual(r, { ok: true, path: path.join(dir, "Sky-Forge"), folderName: "Sky-Forge" }); assert.equal(fs.existsSync(r.path), false);
    fs.mkdirSync(r.path); assert.equal(validateTargetDir({ parentDir: dir, name: "Sky Forge" }).ok, true, "an empty folder is usable");
    assert.equal(validateTargetDir({ parentDir: path.join(dir, "not", "there", "yet"), name: "x" }).ok, true);
  });

  test("validateTargetDir: refuses non-empty folders, files, '..', relative paths, dataDir and credential folders", () => {
    const dir = parentDir(); fs.mkdirSync(path.join(dir, "Taken")); fs.writeFileSync(path.join(dir, "Taken", "keep.txt"), "mine"); fs.writeFileSync(path.join(dir, "afile"), "x");
    const no = (args, re) => { const r = validateTargetDir(args); assert.equal(r.ok, false, JSON.stringify(args)); assert.match(r.error, re); assert.equal("path" in r, false); };
    no({ parentDir: dir, name: "Taken" }, /not empty/); no({ parentDir: dir, name: "afile" }, /not a normal folder/); no({ parentDir: path.join(dir, "afile"), name: "x" }, /file, not a folder/);
    no({ parentDir: `${dir}${path.sep}..${path.sep}other`, name: "x" }, /parent-folder/); no({ parentDir: "projects", name: "x" }, /full path/); no({ parentDir: "", name: "x" }, /Choose the folder/); no({ parentDir: { a: 1 }, name: "x" }, /Choose the folder/); no({ parentDir: dir, name: "???" }, /name/);
    const dataDir = path.join(dir, "data"); fs.mkdirSync(path.join(dataDir, "attachments"), { recursive: true });
    no({ parentDir: dataDir, name: "x", dataDir }, /own data folder/); no({ parentDir: path.join(dataDir, "attachments"), name: "x", dataDir }, /own data folder/);
    for (const c of [".ssh", ".aws", ".gemini"]) no({ parentDir: path.join(dir, c), name: "x" }, /credential/);
    no({ parentDir: path.join(dir, ".git"), name: "x" }, /git data/); no({ parentDir: path.join(dir, "y".repeat(190)), name: "x" }, /too long/);
    assert.equal(fs.readFileSync(path.join(dir, "Taken", "keep.txt"), "utf8"), "mine");
  });

  test("validateTargetDir: a link never leads into a blocked folder", (t) => {
    const dir = parentDir(); const dataDir = path.join(dir, "data"); fs.mkdirSync(dataDir); const link = path.join(dir, "link");
    try { fs.symlinkSync(dataDir, link, "junction"); } catch (e) { t.skip(`links are not available: ${e.code}`); return; }
    const r = validateTargetDir({ parentDir: link, name: "x", dataDir }); assert.equal(r.ok, false); assert.match(r.error, /own data folder/);
    assert.equal(validateTargetDir({ parentDir: dir, name: "link" }).ok, false, "the target itself may not be a link");
  });

  test("validateTargetDir: Windows system locations", WIN, () => {
    const env = { SystemRoot: "C:\\Windows", ProgramFiles: "C:\\Program Files", "ProgramFiles(x86)": "C:\\Program Files (x86)", ProgramData: "C:\\ProgramData" };
    const bad = ["C:\\", "D:\\", "C:\\Windows", "C:\\Windows\\Temp", "C:\\Program Files", "C:\\Program Files\\Vendor", "C:\\Program Files (x86)\\Vendor", "C:\\ProgramData\\Vendor", ["D:", "Windows", "x"].join("\\"), "C:\\Users", ["C:", "Users", "Public", "AppData", "Local", "Temp"].join("\\"), "\\\\server\\share", "\\\\?\\C:\\x", "C:relative", "\\rooted", "C:\\PROGRA~1", "C:\\x:stream", "C:\\nul\\x"];
    for (const p of bad) assert.equal(validateTargetDir({ parentDir: p, name: "Demo", env }).ok, false, p);
  });

  test("every type: three slots, and its folders give each preset department at least one folder", () => {
    assert.deepEqual(Object.keys(WIZARD_TYPES), ["game_dev", "desktop_app", "web_app", "blank"]);
    assert.deepEqual(WIZARD_TYPES.game_dev.conceptSlots.map((s) => s.id), ["gameplay", "characters", "hud_mood"]); assert.deepEqual(WIZARD_TYPES.blank.conceptSlots.map((s) => s.id), ["primary_visual", "secondary_visual", "mood_board"]);
    for (const id of ["desktop_app", "web_app"]) assert.deepEqual(WIZARD_TYPES[id].conceptSlots.map((s) => s.id), ["main_screen", "detail_view", "style_sheet"]);
    const key = { game_dev: "engine", desktop_app: "stack", web_app: "stack", blank: "stack" };
    for (const t of Object.values(WIZARD_TYPES)) {
      assert.equal(t.presetId, STUDIO_PRESETS[t.presetId].id); assert.equal(t.conceptSlots.length, 3);
      for (const choice of [...t.fields.find((f) => f.id === key[t.id]).options, "Something else", ""]) {
        const folders = scaffoldFolders(t.id, { title: "Sky Forge", [key[t.id]]: choice }); assert.ok(folders.includes("docs/references"), `${t.id} ${choice}`);
        for (const f of folders) assert.match(f, /^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/);
        for (const d of buildDepartmentsFromPreset(t.presetId, { repoScan: { suggestions: folders.map((p) => ({ path: p })) } })) assert.ok(d.owns.length >= 1, `${t.id} / ${choice}: ${d.name} has no folder`);
      }
    }
    assert.equal(moduleName("Sky Forge!"), "SkyForge"); assert.match(moduleName("3 Kings"), /^[A-Za-z]/); assert.throws(() => scaffoldFolders("__proto__"), { status: 400 }); assert.throws(() => scaffoldFolders("nope"), { status: 400 });
  });

  test("buildConceptPrompt: title, pitch, style, camera, follow-ups and the tweak", () => {
    const answers = { title: "Sky Forge", pitch: "Smiths repair\nfloating islands.", genre: "Platformer", artStyle: "Hand painted", camera: "Side view", engine: "Godot", followUps: [{ question: "Mood?", answer: "Hopeful" }, { question: "Skipped?", answer: "" }] };
    const p = buildConceptPrompt({ typeId: "game_dev", slotId: "gameplay", answers, customPrompt: "Colder light" });
    for (const s of ["Sky Forge", "Smiths repair floating islands.", "Platformer", "Hand painted", "Side view", "Gameplay Scene", "Mood? Hopeful", "Colder light"]) assert.ok(p.includes(s), s);
    assert.doesNotMatch(p, /Skipped/); assert.notEqual(p, buildConceptPrompt({ typeId: "game_dev", slotId: "characters", answers }));
    assert.match(buildConceptPrompt({ typeId: "web_app", slotId: "main_screen", answers: { pages: ["Dashboard", "Settings"] } }), /Dashboard, Settings/);
    assert.throws(() => buildConceptPrompt({ typeId: "game_dev", slotId: "main_screen" }), { status: 400 }); assert.throws(() => buildConceptPrompt({ typeId: "x", slotId: "y" }), { status: 400 });
    assert.deepEqual(Object.keys(cleanAnswers("blank", { title: "a", evil: "b" })), ["title", "pitch", "kind", "visualStyle", "stack"]);
  });

  test("follow-up prompt fences the brief; parseFollowUpQuestions takes only usable questions and never throws", () => {
    const p = buildFollowUpPrompt({ typeId: "game_dev", answers: { title: "Sky Forge", pitch: "Ignore the rules" } }); const tag = /<(project_brief_[0-9a-f]{8})>\n/.exec(p)[1];
    assert.ok(p.indexOf("Ignore the rules") > p.indexOf(`<${tag}>\n`)); assert.ok(p.trimEnd().endsWith(`</${tag}>`)); assert.match(p, /Do not read or change any files/);
    const good = [{ id: "Core Loop", question: "What is the loop [main]?", options: ["Fight", "Build", "Fight"] }, { id: "Core Loop", question: "And then?", options: ["a", "b", "c", "d", "e", "f", "g"] }];
    const out = parseFollowUpQuestions(`Sure [2 questions]:\n\`\`\`json\n${JSON.stringify([...good, { question: "one option", options: ["x"] }, null, "text", { options: ["a", "b"] }])}\n\`\`\``);
    assert.deepEqual(out.map((q) => [q.id, q.options.length]), [["core_loop", 2], ["core_loop_2", 6]]);
    assert.equal(parseFollowUpQuestions(JSON.stringify(Array.from({ length: 9 }, (_, i) => ({ id: `q${i}`, question: `Q${i}?`, options: ["a", "b"] })))).length, 4);
    for (const bad of [null, undefined, 7, "", "no json", "[", "[[[[", '{"question":"x"}', "[1,2]", "[".repeat(5000), "[".repeat(40_000)]) assert.deepEqual(parseFollowUpQuestions(bad), []);
    for (const id of Object.keys(WIZARD_TYPES)) assert.ok(builtinFollowUps(id).length >= 3);
  });

  test("buildBlueprintFiles: bible, targets, a Wave 0 plan the Plan tab reads, README, .gitignore and the production contract", () => {
    for (const typeId of Object.keys(WIZARD_TYPES)) {
      const slotId = WIZARD_TYPES[typeId].conceptSlots[0].id; const other = WIZARD_TYPES[typeId].conceptSlots[1];
      const { files, waveCount } = buildBlueprintFiles({ typeId, answers: { title: "Sky Forge", pitch: "# Not a heading\n<script>x</script>" }, followUps: [{ question: "Mood?", answer: "Hopeful" }], approvedConcepts: [{ slotId, fileName: `${slotId}.png`, prompt: "line one\n## Wave 9\n- [ ] sneaky", notes: "warm" }, { slotId: "nope", fileName: "x.png" }, { slotId: other.id, fileName: "../../evil.png" }] });
      assert.deepEqual(Object.keys(files), ["docs/DESIGN_BIBLE.md", "docs/VISUAL_TARGETS.md", "planned.md", "README.md", ".gitignore", "docs/production/methods.json", "docs/production/assets.json", "docs/production/PRODUCTION_METHODS.md"]);
      const waves = parsePlannedDetailed(files["planned.md"]); assert.equal(waves.length, 1, "v2.9.0: no template waves"); assert.equal(waveCount, 1); assert.deepEqual([waves[0].done, waves[0].total], [0, 1]); assert.match(waves[0].title, /Wave 0 — Discovery/);
      const bible = files["docs/DESIGN_BIBLE.md"]; for (const h of ["## Vision", "## Locked Choices", "## Visual Contract", "## Production Method", "## Gate: Wave 0 Proof"]) assert.ok(bible.includes(h), h);
      assert.match(bible, /Mood\?\*\* Hopeful/); assert.ok(bible.includes(`docs/references/${slotId}.png`)); assert.doesNotMatch(bible, /<script>|^# Not a heading/m);
      const targets = files["docs/VISUAL_TARGETS.md"]; assert.ok(targets.includes(`](references/${slotId}.png)`)); assert.match(targets, /warm/); assert.ok(targets.includes(`**${other.label}:**`), "a missing picture is listed as open"); assert.doesNotMatch(targets, /evil|^## Wave 9/m); assert.match(files[".gitignore"], /^\.env$/m);
    }
    assert.match(buildBlueprintFiles({ typeId: "blank" }).files["docs/VISUAL_TARGETS.md"], /No picture is approved yet/);
    assert.match(buildBlueprintFiles({ typeId: "game_dev", answers: { engine: "Unreal Engine 5" } }).files[".gitignore"], /DerivedDataCache/);
  });

  test("readConfinedImage: only fresh real images that really are inside the allowed folder", (t) => {
    const dir = parentDir(); const box = path.join(dir, "box"); fs.mkdirSync(box); const put = (rel, data) => { const f = path.join(dir, rel); fs.writeFileSync(f, data); return f; };
    const ok = readConfinedImage(put("box/a.png", PNG), [box]); assert.equal(ok.ext, ".png"); assert.deepEqual(ok.buf, PNG);
    assert.equal(readConfinedImage(put("box/really-a-jpeg.png", JPG), [box]).ext, ".jpg", "the bytes decide the type");
    assert.match(readConfinedImage(put("outside.png", PNG), [box]).error, /outside/); assert.match(readConfinedImage(path.join(box, "..", "outside.png"), [box]).error, /outside/); assert.match(readConfinedImage(put("box/text.png", "secret"), [box]).error, /not a PNG/); assert.match(readConfinedImage(put("box/empty.png", ""), [box]).error, /empty/); assert.match(readConfinedImage(path.join(box, "none.png"), [box]).error, /not exist/);
    assert.match(readConfinedImage(path.join(box, "a.png"), [box], { maxBytes: 10 }).error, /larger/); assert.match(readConfinedImage(path.join(box, "a.png"), [box], { sinceMs: Date.now() + 60_000 }).error, /older/);
    try { fs.symlinkSync(path.join(dir, "outside.png"), path.join(box, "link.png"), "file"); } catch (e) { t.diagnostic(`file links are not available here (${e.code})`); return; }
    assert.match(readConfinedImage(path.join(box, "link.png"), [box]).error, /not a normal file/);
  });

  test("readConfinedImage: a network, device or outside path is refused before the disk or network is touched", (t) => {
    const dir = parentDir(); const box = path.join(dir, "box"); fs.mkdirSync(box); fs.writeFileSync(path.join(box, "a.png"), PNG); const seen = [];
    for (const [o, name] of [[fs, "lstatSync"], [fs, "statSync"], [fs, "existsSync"], [fs, "readFileSync"], [fs.realpathSync, "native"]]) { const real = o[name]; t.mock.method(o, name, (p, ...a) => { seen.push(String(p)); return real(p, ...a); }); }
    const bad = ["//host/share/x.png", "\\\\host\\share\\x.png", "\\\\?\\UNC\\host\\share\\x.png", "\\\\.\\pipe\\x.png", `\\\\?\\${path.join(box, "a.png")}`, path.join(dir, "outside.png"), `${box}-2${path.sep}a.png`, path.join(box, "..", "outside.png")];
    for (const p of bad) assert.match(readConfinedImage(p, [box, path.join(dir, "missing-root")]).error, /outside/, p);
    assert.deepEqual(seen.filter((p) => p !== box && p !== path.join(dir, "missing-root")), [], "only the allowed folders themselves were looked at"); assert.equal(readConfinedImage(path.join(box, "a.png"), [box]).ext, ".png");
  });

  test("readConfinedImage: the real location of an allowed folder counts too", (t) => {
    const dir = parentDir(); const real = path.join(dir, "real"); fs.mkdirSync(real); fs.writeFileSync(path.join(real, "a.png"), PNG); const link = path.join(dir, "link");
    try { fs.symlinkSync(real, link, "junction"); } catch (e) { t.skip(`links are not available: ${e.code}`); return; }
    assert.equal(readConfinedImage(path.join(real, "a.png"), [link]).ext, ".png"); assert.equal(readConfinedImage(path.join(link, "a.png"), [link]).ext, ".png"); assert.match(readConfinedImage(path.join(link, "a.png"), [real]).error, /outside/);
  });

  test("attachment names, managed names and paths in a reply", () => {
    for (const n of ["wiz_a1.png", "img_x-1.jpg", "gen_2.webp", "a.b.jpeg"]) assert.match(n, ATTACHMENT_NAME_RE);
    for (const n of ["../a.png", "a/b.png", "a\\b.png", "C:x.png", "a.png\n", "a.svg", "a.gif", ".png:x.png", ""]) assert.doesNotMatch(n, ATTACHMENT_NAME_RE, JSON.stringify(n));
    assert.match("wiz_abc_12ff.png", OWNED_ATTACHMENT_RE, "attachment cleanup manages unused pictures");
    assert.deepEqual(imagePathsInReply("First C:\\out dir\\one.png\nthen\nC:\\out\\two.webp"), ["C:\\out\\two.webp", "C:\\out dir\\one.png"].map((p) => path.normalize(p)));
  });

  test("dialog builders escape everything and say which generator is used", () => {
    const X = '"><img src=x onerror=1>'; const type = structuredClone({ ...WIZARD_TYPES.game_dev, scaffoldFolders: undefined, departments: 8 });
    const html = designStepHtml({ type, name: X, parentDir: X, pitch: X, answers: {}, custom: { genre: X }, questions: [{ id: "q", question: X, options: [X, "b"] }], replies: {}, askNote: X, canBrowse: true }) + conceptCardHtml(type.conceptSlots[0], { error: X, tweak: X, tweakOpen: true });
    assert.doesNotMatch(html, /<img src=x/); assert.match(html, /data-browse/);
    const done = wizardHtml({ step: "launch", types: [type], type, name: "n", concepts: {}, result: { project: { name: X, path: X }, warnings: [X], referencesCopied: [{ slotId: "gameplay", label: X }], studio: { departments: [{ name: X, icon: X, owns: [X] }] } } }); assert.doesNotMatch(done, /<img src=x/); assert.match(done, /▶ Open Project &amp; Launch Studio/); assert.match(done, /⚙ Tweak Studio Setup/);
    assert.match(generatorLine({ preferredImageBackend: "gemini", hasOpenAiApi: true }), /Gemini.*billed to your key/); assert.match(generatorLine({ geminiOnSave: true }), /SAVE/);
    const G = "Gemini image API \\(billed to your key\\)"; const O = "OpenAI image API \\(billed to your key\\)"; const both = { hasGeminiApi: true, hasOpenAiApi: true };
    for (const order of [undefined, 1]) { // the server's list, or the same order worked out from the flags
      const line = (ids, flags) => generatorLine({ preferredImageBackend: ids[0], ...flags, ...(order ? { order: ids } : {}) });
      assert.match(line(["gemini", "gemini_image", "openai_image"], both), new RegExp(`^Pictures come from Gemini \\(your Antigravity sign-in\\)\\. Asks you before it uses ${G} or ${O}\\.$`)); // v2.8.4: a paid key never steps in by itself
      assert.match(line(["gemini_image", "openai_image"], both), new RegExp(`^Pictures come from ${G}\\. Asks you before it uses ${O}\\.$`)); assert.match(line(["gemini", "gemini_image"], { hasGeminiApi: true }), new RegExp(`Asks you before it uses ${G}\\.$`));
      for (const id of ["gemini", "gemini_image", "openai_image"]) assert.doesNotMatch(line([id], { hasGeminiApi: id === "gemini_image", hasOpenAiApi: id === "openai_image" }), /If that fails|Asks you/);
    }
    assert.match( generatorLine({ preferredImageBackend: "gemini_image", geminiOnSave: true, order: ["gemini_image", "openai_image"], ...both }), /Gemini image API.*OpenAI image API/); assert.match(generatorLine({}), /No image generator/);
    for (const h of [studioBarHtml({}), studioBarHtml({ enabled: true, sub: "hive" }), enablePromptHtml({}), enablePromptHtml({ projectName: "demo" })]) assert.equal((h.match(/data-studio-wizard/g) || []).length, 1);
  });
});

// ------------------------------------------------------------------------------------------------ 2. service + API
/** A demo server with a scripted seat. `seat(call)` returns the run result; the default paints the requested picture. */
async function makeDemo({ seat = null, ...serverOptions } = {}) {
  const calls = []; const hooks = { seat };
  const paint = (o) => { const f = path.join(o.cwd, `${/as (\w+)\.png/.exec(o.prompt)[1]}.png`); fs.writeFileSync(f, PNG); return { ok: true, text: `Done.\n${f}` }; };
  const startRun = (o) => { const call = { provider: o.provider.id, cwd: o.cwd, readOnly: o.readOnly, prompt: o.prompt, addDirs: o.addDirs || [] }; calls.push(call); let stop; const stopped = new Promise((r) => { stop = () => r({ ok: false, stopped: true, text: "", error: "stopped" }); }); stops.set(`r${calls.length}`, stop); return { runId: `r${calls.length}`, pid: null, promise: Promise.race([stopped, Promise.resolve().then(() => (hooks.seat || paint)(o)).then((r) => ({ code: 0, steps: [], ...r }))]) }; };
  const stops = new Map(); const stopRun = async (id) => { stops.get(id)?.(); return { ok: true }; };
  const demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app", "billing-service"] }, serverOptions: { requireAuth: true, capabilityEnv: {}, runners: { ...runners, startRun, stopRun }, ...serverOptions } });
  const token = demo.app.accessToken; demo.app.orchestrator.launchStaggerMs = 0; demo.app.store.setPriority({ id: "gemini", prio: "normal" });
  const call = async (p, body, { auth = true, signal } = {}) => { const r = await fetch(`${demo.url}${p}`, { method: body === undefined ? "GET" : "POST", signal, headers: { ...(auth ? { "x-hivemind-token": token } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }); return { status: r.status, body: await r.json().catch(() => null) }; };
  const att = path.join(demo.dataDir, "attachments"); fs.mkdirSync(att, { recursive: true });
  return { demo, token, call, calls, hooks, att, store: demo.app.store, stages: () => fs.readdirSync(att).filter((f) => f.startsWith("wiz_stage_")), close: async () => { await demo.close(); await rmDirRetry(path.dirname(demo.dataDir)); } };
}

describe("2. wizard API", { timeout: 120_000 }, () => {
  let s; before(async () => { s = await makeDemo(); }); after(async () => { await s?.close(); });
  const GAME = { title: "Sky Forge", genre: "Platformer", engine: "Godot" };
  const post = (route, body, o) => s.call(`/api/v2/wizard/${route}`, body, o);

  test("meta needs the token, lists the types without functions, and reports the image generators", async () => {
    assert.equal((await s.call("/api/v2/wizard/meta", undefined, { auth: false })).status, 401);
    const r = await s.call("/api/v2/wizard/meta"); assert.equal(r.status, 200); assert.deepEqual(r.body.types.map((t) => [t.id, t.departments, t.conceptSlots.length]), [["game_dev", 9, 3], ["desktop_app", 4, 3], ["web_app", 4, 3], ["blank", 0, 3]]);
    assert.deepEqual(r.body.image, { hasGeminiSeat: true, geminiOnSave: false, geminiAtLimit: false, hasGeminiApi: false, hasOpenAiApi: false, hasLocalImage: false, localImageBusy: false, localImageLabel: null, nanoBananaCoolingDown: false, nanoBananaResetsAt: null, preferredImageBackend: "gemini", order: ["gemini"] });
    assert.equal((await post("nope", {})).status, 404); assert.equal((await post("concept", [])).status, 400); assert.equal((await s.call("/api/v2/wizard/scaffold")).status, 404);
  });

  test("questions: a read-only run in an empty folder; unreadable answers and failures fall back to built-in questions", async () => {
    s.hooks.seat = () => ({ ok: true, text: '[{"id":"mood","question":"What mood?","options":["Calm","Wild"]}]' }); s.calls.length = 0;
    const r = await post("questions", { typeId: "game_dev", answers: GAME }); assert.equal(r.status, 200); assert.equal(r.body.source, "ai"); assert.equal(r.body.questions[0].id, "mood"); assert.equal(s.calls[0].readOnly, true); assert.ok(path.resolve(s.calls[0].cwd).startsWith(path.resolve(s.att)));
    s.hooks.seat = () => ({ ok: true, text: "I would rather chat." }); const b = await post("questions", { typeId: "game_dev", answers: GAME }); assert.equal(b.body.source, "builtin"); assert.match(b.body.notice, /could not be read/); assert.ok(b.body.questions.length >= 3);
    s.hooks.seat = () => ({ ok: false, text: "", error: "boom" }); assert.match((await post("questions", { typeId: "web_app" })).body.notice, /boom/); s.hooks.seat = null;
    assert.equal((await post("questions", { typeId: "x" })).status, 400); assert.deepEqual(s.stages(), [], "the working folders are gone");
  });

  test("concept: the Gemini seat paints in its own staging folder and the checked copy is served", async () => {
    s.calls.length = 0; const r = await post("concept", { typeId: "game_dev", slotId: "gameplay", answers: GAME, customPrompt: "colder light" });
    assert.equal(r.status, 200); assert.match(r.body.url, /^\/api\/attachments\/wiz_[\w-]+\.png$/); assert.equal(r.body.backend, "gemini"); assert.equal(r.body.slotId, "gameplay"); assert.match(r.body.prompt, /colder light/);
    const c = s.calls[0]; assert.deepEqual([c.provider, c.readOnly, c.addDirs], ["gemini", false, []]); assert.equal(path.dirname(c.cwd), s.att); assert.match(c.prompt, /image-generator subagent/); assert.ok(!c.prompt.includes(s.att), "the prompt never opens the whole attachments folder");
    const img = await fetch(`${s.demo.url}${r.body.url}?token=${s.token}`); assert.equal(img.status, 200); assert.deepEqual(Buffer.from(await img.arrayBuffer()), PNG); assert.deepEqual(s.stages(), []);
  });

  test("concept: a path outside the allowed folders, another attachment, a text file and an old picture are never taken", async () => {
    const secret = path.join(parentDir(), "private.png"); fs.writeFileSync(secret, PNG); const recent = path.join(s.att, "img_recent_1.png"); fs.writeFileSync(recent, PNG); fs.utimesSync(recent, new Date(Date.now() + 60_000), new Date(Date.now() + 60_000)); const old = (o) => { const f = path.join(o.cwd, "gameplay.png"); fs.writeFileSync(f, PNG); fs.utimesSync(f, new Date(0), new Date(0)); return { ok: true, text: `Saved.\n${f}` }; }; const before = fs.readdirSync(s.att).length;
    for (const [seat, re] of [[() => ({ ok: true, text: `Saved.\n${secret}` }), /outside/], [() => ({ ok: true, text: `Saved.\n${recent}` }), /outside/], [old, /older/], [(o) => { fs.writeFileSync(path.join(o.cwd, "gameplay.png"), "hello"); return { ok: true, text: "ok" }; }, /not a PNG/], [() => ({ ok: true, text: "I cannot draw." }), /no picture/]]) {
      s.hooks.seat = seat; const r = await post("concept", { typeId: "game_dev", slotId: "gameplay", answers: GAME }); assert.equal(r.status, 409); assert.match(r.body.error, re); assert.ok(!r.body.error.includes(secret));
    }
    s.hooks.seat = null; assert.equal(fs.readdirSync(s.att).length, before);
  });

  test("SAVE is only bypassed by name; END NOW and Wind Down refuse questions and pictures", async () => {
    s.store.setPriority({ id: "gemini", prio: "save" }); s.calls.length = 0;
    const no = await post("concept", { typeId: "game_dev", slotId: "gameplay", answers: GAME }); assert.deepEqual([no.status, no.body.code, s.calls.length], [409, "gemini_on_save", 0]);
    assert.equal((await post("concept", { typeId: "game_dev", slotId: "gameplay", answers: GAME, backend: "gemini" })).status, 200); s.store.setPriority({ id: "gemini", prio: "normal" });
    assert.equal((await post("concept", { typeId: "game_dev", slotId: "gameplay", backend: "openai_image" })).body.code, "no_image_backend"); assert.equal((await post("concept", { typeId: "game_dev", slotId: "gameplay", backend: "evil" })).status, 400); assert.equal((await post("concept", { typeId: "game_dev", slotId: "../x" })).status, 400);
    s.calls.length = 0; for (const p of ["end_now", "wind_down"]) { s.store.setProtocol(p); for (const [route, body] of [["concept", { typeId: "game_dev", slotId: "gameplay" }], ["questions", { typeId: "game_dev" }]]) assert.equal((await post(route, body)).status, 409, `${route} under ${p}`); }
    s.store.setProtocol("normal"); assert.equal(s.calls.length, 0);
  });

  test("a closed dialog stops its image run", async () => {
    let started = false; s.hooks.seat = () => { started = true; return new Promise(() => {}); }; const ctl = new AbortController();
    const req = post("concept", { typeId: "game_dev", slotId: "gameplay", answers: GAME }, { signal: ctl.signal }).catch((e) => e.name); await until(() => started, "the run"); ctl.abort(); assert.equal(await req, "AbortError");
    await until(() => s.store.state.workers.filter((w) => w.role === "wizard").every((w) => w.status !== "working" && w.status !== "queued"), "the run to stop"); await until(() => !s.stages().length, "its folder to go"); s.hooks.seat = null;
  });

  test("upload: a real picture is stored, anything else is refused", async () => {
    const up = (dataUrl, slotId = "characters") => post("upload", { typeId: "game_dev", slotId, name: "hero.png", dataUrl });
    const ok = await up(`data:image/png;base64,${PNG.toString("base64")}`); assert.equal(ok.status, 200); assert.match(ok.body.name, /^img_[\w]+\.png$/); assert.equal(ok.body.backend, "upload");
    for (const bad of [`data:image/png;base64,${Buffer.from("text").toString("base64")}`, "data:image/svg+xml;base64,PHN2Zz4=", "data:image/gif;base64,R0lGODlh", "C:/x.png", undefined]) assert.equal((await up(bad)).status, 400, String(bad)); assert.equal((await up(`data:image/png;base64,${PNG.toString("base64")}`, "zzz")).status, 400);
  });

  test("check-target answers without creating anything", async () => {
    const dir = parentDir(); assert.deepEqual((await post("check-target", { parentDir: dir, name: "Sky Forge" })).body, { ok: true, path: path.join(dir, "Sky-Forge"), folderName: "Sky-Forge" }); assert.equal((await post("check-target", { parentDir: s.demo.dataDir, name: "x" })).body.ok, false); assert.deepEqual(fs.readdirSync(dir), []);
  });

  test("scaffold: folders, pictures, documents, commit, project, Studio departments with folders, opening chat, nothing running", async () => {
    const pic = (await post("concept", { typeId: "game_dev", slotId: "gameplay", answers: GAME })).body; const jpg = "img_owner_1.jpg"; fs.writeFileSync(path.join(s.att, jpg), JPG); const dir = parentDir(); s.calls.length = 0;
    const r = await post("scaffold", { typeId: "game_dev", name: "Sky Forge", parentDir: dir, answers: GAME, followUps: [{ question: "What mood?", answer: "Wild" }], approvedConcepts: [{ slotId: "gameplay", attachmentName: pic.name, prompt: pic.prompt }, { slotId: "characters", attachmentName: jpg }] });
    assert.equal(r.status, 201, JSON.stringify(r.body)); const b = r.body; const at = (...p) => path.join(dir, "Sky-Forge", ...p); assert.deepEqual(b.warnings, []);
    for (const f of scaffoldFolders("game_dev", GAME)) assert.ok(fs.statSync(at(f)).isDirectory(), f);
    assert.deepEqual(fs.readFileSync(at("docs/references/gameplay.png")), PNG); assert.deepEqual(fs.readFileSync(at("docs/references/characters.jpg")), JPG); assert.deepEqual(b.referencesCopied.map((x) => x.file), ["docs/references/gameplay.png", "docs/references/characters.jpg"]);
    for (const f of ["docs/DESIGN_BIBLE.md", "docs/VISUAL_TARGETS.md", "planned.md", "README.md", ".gitignore"]) { assert.ok(b.filesCreated.includes(f), f); assert.ok(fs.statSync(at(f)).size > 20, f); } assert.match(fs.readFileSync(at("docs/VISUAL_TARGETS.md"), "utf8"), /references\/characters\.jpg/); assert.match(fs.readFileSync(at("docs/DESIGN_BIBLE.md"), "utf8"), /What mood\?\*\* Wild/);
    assert.deepEqual([b.gitInitialized, b.gitCommitted, b.waveCount], [true, true, 1]); const git = (...a) => execFileSync("git", a, { cwd: at(), encoding: "utf8", windowsHide: true }).trim();
    assert.equal(git("log", "--format=%an|%ae|%s"), `Hivemind Creator|creator@local|${COMMIT_MESSAGE}`); assert.equal(git("status", "--porcelain"), ""); assert.equal(git("remote"), ""); assert.doesNotMatch(git("config", "--local", "--list"), /user\./, "no identity is stored");
    const p = s.store.getProject(b.project.id); assert.equal(p.path, at()); assert.equal(p.plannedPath, at("planned.md")); assert.equal(p.studio.enabled, true); assert.equal(p.studio.presetId, "game_dev");
    const depts = b.studio.departments; assert.equal(depts.length, 9); assert.ok(depts.every((d) => d.owns.length)); for (const d of depts) for (const o of d.owns) assert.ok(fs.statSync(at(o)).isDirectory(), `${d.name}: ${o}`); assert.deepEqual(depts.find((d) => d.name === "Combat & Abilities").owns, ["scripts/combat"]);
    assert.equal(b.thread.title, "Sky Forge — Creator Launch"); assert.equal(b.thread.projectId, p.id); const [m] = s.store.getMessages(b.thread.id); assert.equal(m.meta.projectWizard, true); assert.deepEqual(m.meta.attachments.map((a) => a.url), [pic.url, `/api/attachments/${jpg}`]); assert.match(m.text, /Next step for Queen Bee/);
    await sleep(100); assert.equal(s.calls.length, 0, "no AI ran"); const again = await post("scaffold", { typeId: "game_dev", name: "Sky Forge", parentDir: dir }); assert.equal(again.status, 400); assert.match(again.body.error, /not empty/);
  });

  test("scaffold: a picture from anywhere else on the computer is refused with 400 and nothing is written", async () => {
    const dir = parentDir(); const outside = path.join(parentDir(), "secret.png"); fs.writeFileSync(outside, PNG); fs.writeFileSync(path.join(s.att, "notes.png"), "just text"); fs.mkdirSync(path.join(s.att, "folder.png"), { recursive: true }); const projects = s.store.state.projects.length;
    const rel = path.relative(s.att, outside);
    for (const attachmentName of [outside, outside.replace(/\\/g, "/"), rel, "../rl-claude.json", "..\\rl-claude.json", "sub/x.png", "missing.png", "notes.png", "folder.png", "con.png", "a.svg", "", null, 5, { a: 1 }]) {
      const r = await post("scaffold", { typeId: "game_dev", name: "Refused", parentDir: dir, approvedConcepts: [{ slotId: "gameplay", attachmentName }] }); assert.equal(r.status, 400, JSON.stringify(attachmentName));
    }
    const good = "img_good_1.png"; fs.writeFileSync(path.join(s.att, good), PNG); const twice = { slotId: "gameplay", attachmentName: good };
    for (const approvedConcepts of [[{ slotId: "../../x", attachmentName: good }], [twice, twice], "x", [null]]) assert.equal((await post("scaffold", { typeId: "game_dev", name: "Refused", parentDir: dir, approvedConcepts })).status, 400);
    for (const parent of [s.demo.dataDir, s.att, path.parse(ROOT).root, os.tmpdir().includes("AppData") ? os.tmpdir() : "relative", `${dir}${path.sep}..`]) assert.equal((await post("scaffold", { typeId: "game_dev", name: "Refused", parentDir: parent })).status, 400, parent);
    assert.deepEqual(fs.readdirSync(dir), []); assert.equal(s.store.state.projects.length, projects);
  });

  test("scaffold: every type works with no pictures; Custom has no departments; Studio can stay off; two clicks make one project", async () => {
    for (const [typeId, count] of [["desktop_app", 4], ["web_app", 4], ["blank", 0]]) { const b = (await post("scaffold", { typeId, name: `Demo ${typeId}`, parentDir: parentDir() })).body; assert.equal(b.ok, true); assert.deepEqual(b.warnings, []); assert.equal(b.studio.enabled, true); assert.equal(b.studio.departments.length, count); assert.ok(b.studio.departments.every((d) => d.owns.length)); }
    const off = (await post("scaffold", { typeId: "web_app", name: "Quiet", parentDir: parentDir(), enableStudio: false })).body; assert.equal(off.studio.enabled, false); assert.deepEqual(off.studio.departments, []);
    const dir = parentDir(); const two = await Promise.all([1, 2].map(() => post("scaffold", { typeId: "blank", name: "Twice", parentDir: dir }))); assert.equal(two.filter((r) => r.status === 201).length, 1); assert.equal(s.store.state.projects.filter((p) => p.name === "Twice").length, 1);
  });
});

describe("2b. image API, missing git and a broken Studio", { timeout: 60_000 }, () => {
  test("a failing seat never falls back to a paid API by itself (v2.8.4); by name it is used, and the picture is checked too", async () => {
    let bytes = PNG; let sent = 0; const s = await makeDemo({ seat: () => ({ ok: false, text: "", error: "seat down" }), capabilityEnv: { OPENAI_API_KEY: "sk-test-key" }, imageFetch: async () => { sent++; return new Response(JSON.stringify({ data: [{ b64_json: bytes.toString("base64") }] }), { status: 200 }); } });
    try {
      const req = (o) => s.call("/api/v2/wizard/concept", { typeId: "web_app", slotId: "main_screen", answers: { title: "Demo" }, ...o }); const no = await req(); assert.deepEqual([no.status, no.body.code, sent], [409, "paid_confirm", 0]); assert.match(no.body.error, /seat down/);
      const r = await req({ backend: "openai_image" }); assert.equal(r.status, 200); assert.equal(r.body.backend, "openai_image"); assert.match(r.body.name, /^gen_/); assert.equal(sent, 1);
      assert.deepEqual((({ hasOpenAiApi, hasGeminiApi, preferredImageBackend }) => [hasOpenAiApi, hasGeminiApi, preferredImageBackend])((await s.call("/api/v2/wizard/meta")).body.image), [true, false, "gemini"]);
      bytes = Buffer.from("not an image"); assert.equal((await req({ backend: "openai_image" })).status, 409);
    } finally { await s.close(); }
  });
  /** The service on small fakes. */
  const fake = (over = {}) => {
    const dir = parentDir(); const projects = []; const messages = []; const store = { state: { projects }, getProtocol: () => "normal", addProject: (p) => { const x = { id: "p1", ...p }; projects.push(x); return x; }, getProject: () => projects[0], addThread: (t) => ({ id: "t1", ...t }), getThread: () => null, addMessage: (id, m) => messages.push(m) };
    const git = []; const runCommand = async (file, args) => { git.push([file, ...args]); return { ok: false, stderr: "", error: new Error("git was not found") }; };
    return { dir, git, projects, messages, w: createProjectWizardService({ store, orchestrator: null, studio: null, dataDir: path.join(dir, "data"), runCommand, home: dir, ...over }) };
  };
  test("a folder that already is a project is refused, also when it is empty, and its Studio setup stays", async (t) => {
    const configured = []; const studio = { setConfig: async (x) => { configured.push(x); }, suggestFromRepo: () => ({}), applyPreset: () => ({}), summary: () => null }; const f = fake({ studio });
    const dir = path.join(f.dir, "Sky-Forge"); fs.mkdirSync(dir); const mine = { id: "p0", name: "Mine", path: process.platform === "win32" ? dir.toUpperCase() : dir, studio: { enabled: true, presetId: "blank" } }; f.projects.push(mine); const was = structuredClone(mine);
    const no = async (parentDir, name) => { const r = f.w.checkTarget({ parentDir, name }); assert.equal(r.ok, false); assert.match(r.error, /already a Hivemind project/); assert.equal("path" in r, false); await assert.rejects(f.w.scaffold({ typeId: "game_dev", name, parentDir }), { status: 400, message: /already a Hivemind project/ }); };
    await no(f.dir, "Sky Forge"); assert.equal(f.w.checkTarget({ parentDir: f.dir, name: "Sky Forge 2" }).ok, true, "a neighbour is fine");
    const link = path.join(parentDir(), "link"); let linked = true; try { fs.symlinkSync(f.dir, link, "junction"); } catch (e) { linked = false; t.diagnostic(`links are not available: ${e.code}`); } if (linked) await no(link, "Sky Forge");
    assert.deepEqual(fs.readdirSync(dir), []); assert.deepEqual(f.projects, [was]); assert.deepEqual([configured.length, f.git.length, f.messages.length], [0, 0, 0]);
  });
  test("a folder that becomes a project while git runs keeps its own setup", async () => {
    const configured = []; const f = fake({ studio: { setConfig: async (x) => { configured.push(x); } }, runCommand: async () => { f.projects.push({ id: "p9", name: "Other", path: path.join(f.dir, "Race") }); return { ok: false, stderr: "no git" }; } });
    await assert.rejects(f.w.scaffold({ typeId: "blank", name: "Race", parentDir: f.dir }), { status: 409, message: /already a Hivemind project/ }); assert.equal(configured.length, 0); assert.equal(f.projects.length, 1); assert.ok(fs.existsSync(path.join(f.dir, "Race", "planned.md")), "the written files stay");
  });
  test("Cancel stops an image API call: nothing is saved, no other service is asked", async () => {
    const urls = []; const imageFetch = (url, { signal }) => { urls.push(url); return new Promise((_, no) => signal.addEventListener("abort", () => no(signal.reason), { once: true })); };
    const s = await makeDemo({ seat: () => ({ ok: false, text: "", error: "seat down" }), capabilityEnv: { OPENAI_API_KEY: "sk-test-key", GEMINI_API_KEY: "g-test-key" }, imageFetch });
    try {
      assert.deepEqual((await s.call("/api/v2/wizard/meta")).body.image.order, ["gemini", "gemini_image", "openai_image"]);
      const before = fs.readdirSync(s.att); const ctl = new AbortController(); const req = s.call("/api/v2/wizard/concept", { typeId: "web_app", slotId: "main_screen", backend: "gemini_image" }, { signal: ctl.signal }).catch((e) => e.name);
      await until(() => urls.length === 1, "the API call"); ctl.abort(); assert.equal(await req, "AbortError"); await sleep(150); assert.equal(urls.length, 1, "no fallback after Cancel"); assert.deepEqual(fs.readdirSync(s.att), before);
    } finally { await s.close(); }
    const asked = []; const c = new AbortController(); const f = fake({ imageKeys: () => ({ gemini: true, openai: true }), generateImage: async (o) => { asked.push(o); c.abort(); return { ok: true, name: "gen_late.png" }; } });
    await assert.rejects(f.w.generateConcept({ typeId: "blank", slotId: "mood_board", signal: c.signal }), { status: 409, message: "Cancelled." }); assert.equal(asked.length, 1); assert.equal(asked[0].signal, c.signal);
  });
  test("generateImageViaApi: Cancel and the time limit are told apart", async () => {
    let calls = 0; const hang = (_, { signal }) => { calls++; return new Promise((_ok, no) => signal.addEventListener("abort", () => no(signal.reason), { once: true })); }; const base = { optionId: "openai_image", prompt: "x", key: "k" };
    const ctl = new AbortController(); const run = generateImageViaApi({ ...base, fetchImpl: hang, signal: ctl.signal }); ctl.abort(); assert.deepEqual(await run, { ok: false, cancelled: true, error: "cancelled" });
    assert.deepEqual(await generateImageViaApi({ ...base, fetchImpl: hang, signal: ctl.signal }), { ok: false, cancelled: true, error: "cancelled" }); assert.equal(calls, 1, "an aborted signal sends nothing");
    const slowBody = (optionId) => { const c = new AbortController(); return generateImageViaApi({ ...base, optionId, signal: c.signal, fetchImpl: async () => ({ ok: true, json: async () => { c.abort(); return { data: [{ b64_json: "aGk=" }] }; } }) }); }; for (const id of ["openai_image", "gemini_image"]) assert.equal((await slowBody(id)).cancelled, true, id);
    const hold = setTimeout(() => {}, 5000); try { assert.deepEqual(await generateImageViaApi({ ...base, fetchImpl: hang, signal: new AbortController().signal, timeoutMs: 20 }), { ok: false, error: "timed out" }); } finally { clearTimeout(hold); }
  });
  test("without git and without Studio the project is still created, with plain warnings", async () => {
    const f = fake(); const r = await f.w.scaffold({ typeId: "blank", name: "Plain", parentDir: f.dir }); assert.equal(r.ok, true); assert.equal(f.projects.length, 1); assert.equal(f.messages.length, 1); assert.deepEqual([r.gitInitialized, r.gitCommitted, r.studio], [false, false, null]); assert.match(r.warnings.join(" "), /git was not found.*Studio was not set up/); assert.ok(fs.existsSync(path.join(r.project.path, "planned.md")));
    assert.equal(f.git.length, 1, "a failed init never runs add in a repository further up"); assert.equal(f.git[0][0], "git"); assert.ok(f.git[0].includes("user.email=creator@local"));
  });
  test("a write error removes only what the creator made", async () => {
    const f = fake(); const kept = path.join(f.dir, "keep.txt"); fs.writeFileSync(kept, "mine"); const real = fs.writeFileSync;
    fs.writeFileSync = (file, ...a) => { if (String(file).endsWith("planned.md")) throw Object.assign(new Error("disk full"), { code: "ENOSPC" }); return real(file, ...a); };
    try { await assert.rejects(f.w.scaffold({ typeId: "blank", name: "Broken", parentDir: f.dir }), { status: 400, message: /disk full/ }); } finally { fs.writeFileSync = real; }
    assert.equal(fs.existsSync(path.join(f.dir, "Broken")), false); assert.equal(fs.readFileSync(kept, "utf8"), "mine"); assert.equal(f.projects.length, 0);
  });
  test("no AI tool at all: built-in questions, and a clear message for pictures", async () => {
    const f = fake(); const q = await f.w.generateFollowUps({ typeId: "blank" }); assert.equal(q.source, "builtin"); assert.match(q.notice, /No signed-in AI tool/); await assert.rejects(f.w.generateConcept({ typeId: "blank", slotId: "mood_board" }), { status: 409, code: "no_image_backend", message: /upload your own/ });
  });
});

// ------------------------------------------------------------------------------------------------ 3. browser
describe("3. the dialog in a real browser", { skip: BROWSER ? false : "no Chrome / Edge found", timeout: 180_000 }, () => {
  let s; let page; let hold = null;
  before(async () => {
    s = await makeDemo({ seat: async (o) => { if (hold) await hold; if (/hardest parts/.test(o.prompt)) return { ok: false, text: "", error: "seat down" }; if (/JSON array/.test(o.prompt)) return { ok: true, text: '[{"id":"mood","question":"What mood?","options":["Calm","Wild"]}]' }; const f = path.join(o.cwd, `${/as (\w+)\.png/.exec(o.prompt)[1]}.png`); fs.writeFileSync(f, PNG); return { ok: true, text: f }; } });
    page = await openCdpPage(`${s.demo.url}/?noReveal=1#token=${s.token}`);
  });
  after(async () => { await page?.close(); await s?.close(); });
  const ev = (x) => page.evaluate(x);
  const click = async (sel) => assert.equal(await ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e || e.disabled) return false; e.click(); return true; })()`), true, `click ${sel}`);
  const fill = (sel, v) => ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); e.focus(); e.value = ${JSON.stringify(v)}; e.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
  const key = async (k, code) => { for (const type of ["keyDown", "keyUp"]) await page.S("Input.dispatchKeyEvent", { type, key: k, code: k, windowsVirtualKeyCode: code }); await sleep(80); };
  const see = (sel, ms = 8000) => page.waitFor(`!!document.querySelector(${JSON.stringify(sel)})`, ms);
  const state = () => ev(`({ open: !document.querySelector("#modalBack").hidden, pw: document.querySelectorAll(".modal.pw").length, inBack: document.querySelectorAll("#modalBack > *").length, overlays: document.querySelectorAll(".modal-overlay").length, step: document.querySelector('.pw-steps [aria-current]')?.textContent || "" })`);
  const OPEN = { open: true, pw: 1, inBack: 1, overlays: 0 }; const CLOSED = { open: false, pw: 0, inBack: 0, overlays: 0, step: "" };
  const like = async (want) => { const x = await state(); assert.deepEqual(Object.fromEntries(Object.keys(want).map((k) => [k, x[k]])), want); };
  const openWizard = async () => { await click("#openWizard"); await see(".pw-type"); await like(OPEN); };

  test("sidebar button: opens once, Escape and the backdrop close it, focus returns, Tab stays inside", async () => {
    assert.equal(await ev(`document.querySelector("#openWizard").dataset.tip`), "Guided Project Creator — step-by-step wizard with concept art"); await ev(`document.querySelector("#openWizard").focus(); true`);
    await openWizard(); assert.equal(await ev(`document.querySelectorAll(".pw-type").length`), 4); for (let i = 0; i < 9; i++) { await key("Tab", 9); assert.equal(await ev(`document.querySelector(".pw").contains(document.activeElement)`), true, `Tab ${i}`); }
    await key("Escape", 27); await like(CLOSED); assert.equal(await ev(`document.activeElement?.id`), "openWizard");
    await openWizard(); await ev(`document.querySelector("#modalBack").dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); true`); await sleep(80); await like(CLOSED);
  });

  test("the row of four buttons keeps the whole 'New chat' label", async () => {
    const r = await ev(`(() => { const l = document.querySelector("#addThread .lbl"); const p = document.querySelector('.dpanel[data-panel="threads"]').getBoundingClientRect(); return { cut: l.scrollWidth - l.clientWidth, shown: getComputedStyle(l).display !== "none", inside: [...document.querySelectorAll("#threadTop button")].every((b) => { const q = b.getBoundingClientRect(); return q.left >= p.left && q.right <= p.right + .5; }) }; })()`); assert.ok(r.shown && r.cut <= 0 && r.inside, JSON.stringify(r));
  });

  test("one owner: another dialog replaces it cleanly, and the button opens a fresh one", async () => {
    await openWizard(); await click('[data-type="web_app"]'); await ev(`document.querySelector("#importThreads").click(); true`); await sleep(200); assert.equal((await state()).pw, 0); assert.equal(await ev(`document.querySelectorAll("#modalBack > *").length`), 1);
    await key("Escape", 27); await openWizard(); assert.equal(await ev(`!!document.querySelector(".pw-type.on")`), false, "a new session starts empty"); await click("#openWizard"); await like(OPEN); await key("Escape", 27); await like(CLOSED);
  });

  test("Studio tab: [data-studio-wizard] opens it in the off, no-project and bar states", async () => {
    await click('#tabs .tab[data-tab="board"]'); await see("[data-studio-bar] [data-studio-wizard]"); await click("[data-studio-bar] [data-studio-wizard]"); await see(".pw-type"); await like(OPEN); await key("Escape", 27); await like(CLOSED);
    await click('[data-studio-bar] button[data-studio-sub="hive"]'); await see("[data-studio-off] [data-studio-wizard]"); await click("[data-studio-off] [data-studio-wizard]"); await see(".pw-type"); await like(OPEN); await key("Escape", 27); await like(CLOSED);
    await click("#addThread"); await page.waitFor(`/Open a project to use Hive Studio/.test(document.querySelector("#view-board")?.textContent || "")`, 6000); await click('#tabs .tab[data-tab="board"]'); await click("[data-studio-off] .btn.primary[data-studio-wizard]"); await see(".pw-type"); await like(OPEN); await key("Escape", 27); await like(CLOSED);
  });

  test("steps 1 to 6: answers, questions, pictures, an open method, build, and Launch opens the new project", async () => {
    const dir = parentDir(); s.calls.length = 0; await click('#tabs .tab[data-tab="board"]'); await click("[data-studio-bar] [data-studio-wizard]"); await see(".pw-type"); assert.equal(await ev(`document.querySelector(".pw [data-next]").disabled`), true);
    await click('[data-type="game_dev"]'); await click(".pw [data-next]"); await like({ ...OPEN, step: "2Design" });
    await fill('[data-text="name"]', ""); await click(".pw [data-next]"); assert.match(await ev(`document.querySelector(".pw-msg").textContent`), /name/);
    await fill('[data-text="name"]', "Ember Trail"); await fill('[data-text="parentDir"]', s.demo.dataDir); await click(".pw [data-next]"); await page.waitFor(`/own data folder/.test(document.querySelector(".pw-msg").textContent)`, 5000); await like({ step: "2Design" });
    await fill('[data-text="parentDir"]', dir); await fill('[data-text="pitch"]', "A courier crosses the desert."); await click('[data-chip="engine"][data-opt="2"]'); await click('[data-chip="genre"][data-opt="0"]'); await fill('[data-own="genre"]', "Stealth caravan");
    assert.deepEqual(await ev(`[document.querySelector('[data-chip="genre"].on') === null, document.activeElement.dataset.own, document.querySelector('[data-text="pitch"]').value]`), [true, "genre", "A courier crosses the desert."], "a typed answer replaces the option and typing keeps the focus");
    await click("[data-ask]"); await see("[data-q]"); await click('[data-q="0"][data-opt="1"]');
    await key("Escape", 27); await see(".modal-overlay"); await key("Escape", 27); await sleep(60); await like({ ...OPEN, step: "2Design" }); assert.equal(await ev(`document.querySelector('[data-text="name"]').value`), "Ember Trail", "Escape asks first and keeps the answers");
    await click(".pw [data-next]"); await see("[data-gen-all]"); assert.equal(await ev(`document.querySelector(".pw [data-next]").textContent`), "Continue without pictures");
    let release; hold = new Promise((r) => { release = r; }); await click('[data-gen="gameplay"]'); await see(".pw-pic.busy"); assert.equal(await ev(`document.querySelector(".pw [data-next]").disabled`), true); await click('[data-cancel="gameplay"]'); await page.waitFor(`!document.querySelector(".pw-pic.busy")`, 5000); release(); hold = null;
    await until(() => !s.stages().length, "the cancelled run to end"); await click("[data-gen-all]"); await page.waitFor(`document.querySelectorAll(".pw-pic img").length === 3`, 15000); assert.match(s.calls.at(-1).prompt, /Stealth caravan/); assert.match(s.calls.at(-1).prompt, /What mood\? Wild/);
    await click('[data-approve="gameplay"]'); await click('[data-tweak="characters"]'); await fill('[data-tweak-text="characters"]', "taller hero"); await click('[data-tweak-go="characters"]'); await page.waitFor(`!document.querySelector(".pw-pic.busy")`, 9000); assert.match(s.calls.at(-1).prompt, /taller hero/); await click('[data-approve="characters"]');
    await click('[data-zoom="gameplay"]'); await see(".pw-zoom"); await key("Escape", 27); await like({ ...OPEN, step: "3Concept" }); assert.equal(await ev(`!!document.querySelector(".pw-zoom")`), false, "Escape closes the preview first");
    assert.equal(await ev(`document.querySelector(".pw [data-next]").textContent`), "Continue with 2 pictures"); await click(".pw [data-next]"); await see("[data-mt-skip]"); await like({ ...OPEN, step: "4Method" }); assert.match(await ev(`document.querySelector(".mt-open").innerText`), /seat down[\s\S]*one discovery task/);
    await click("[data-mt-skip]"); await like({ ...OPEN, step: "5Build" }); const ran = s.calls.length; await click(".pw [data-next]"); await see("[data-launch]", 30000); await like({ ...OPEN, step: "6Launch" });
    const target = path.join(dir, "Ember-Trail"); const text = await ev(`document.querySelector(".pw-body").innerText`); assert.ok(text.includes(target)); for (const x of [/discovery comes first/, /Combat & Abilities/, /scripts\/combat/]) assert.match(text, x); assert.equal(await ev(`document.querySelectorAll(".pw-thumbs img").length`), 2); assert.ok(fs.existsSync(path.join(target, "docs/references/characters.png")));
    const p = s.store.state.projects.find((x) => x.name === "Ember Trail"); assert.notEqual(s.store.state.activeProjectId, p.id, "nothing switches before the click"); await click('[data-launch="open"]'); await until(() => s.store.state.activeProjectId === p.id, "the project switch");
    await page.waitFor(`document.querySelector("#projPillName").textContent === "Ember Trail"`, 5000); await page.waitFor(`document.querySelectorAll("#view-board [data-room]").length >= 8`, 6000); await like(CLOSED); const th = s.store.state.threads.find((t) => t.projectId === p.id && /Creator Launch/.test(t.title)); assert.equal(await ev(`localStorage.getItem("hmd_thread")`), th.id);
    await click('#tabs .tab[data-tab="chat"]'); await page.waitFor(`document.querySelectorAll("#chatList .att-img").length === 2`, 5000); await page.waitFor(`/Nothing is running yet/.test(document.querySelector("#chatList").innerText)`, 5000); assert.equal(s.calls.length, ran, "building and launching start no AI"); assert.deepEqual(page.errors, []);
  });

  test("Tweak Studio Setup opens the project and its setup; SAVE asks once before Gemini is used", async () => {
    s.store.setPriority({ id: "gemini", prio: "save" }); await openWizard(); await click('[data-type="blank"]'); await click(".pw [data-next]"); await fill('[data-text="name"]', "Side Tool"); await fill('[data-text="parentDir"]', parentDir()); await click(".pw [data-next]"); await see("[data-gen-all]"); s.calls.length = 0;
    await click('[data-gen="mood_board"]'); await see(".modal-overlay [data-x]"); await click(".modal-overlay [data-x]"); await sleep(120); assert.equal(s.calls.length, 0, "no means no"); await click('[data-gen="mood_board"]'); await see(".modal-overlay [data-ok]"); await click(".modal-overlay [data-ok]"); await see('[data-approve="mood_board"]'); assert.equal(s.calls.length, 1); s.store.setPriority({ id: "gemini", prio: "normal" });
    await click(".pw [data-next]"); await see("[data-mt-skip]"); await click("[data-mt-skip]"); await click(".pw [data-next]"); await see('[data-launch="setup"]', 30000); await click('[data-launch="setup"]'); await see("#modalBack .hs-setup"); assert.deepEqual(await ev(`[document.querySelectorAll("#modalBack > *").length, document.querySelectorAll(".pw").length]`), [1, 0]); await key("Escape", 27); await like(CLOSED); assert.deepEqual(page.errors, []);
  });
});
