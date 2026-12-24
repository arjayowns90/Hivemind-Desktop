// v2.9.1: required art is art the game uses; a hidden Godot capture that never knowingly shows a window or films a menu; the approved
// production contract in every worktree and never in a merge. Offline and window-free: real git repositories, a real SQLite database,
// fake engines and fake CLIs. No Godot, no sd-cli.exe and no browser is ever started.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

import { createWorktreeManager, seedRefFor } from "../server/git_worktrees.mjs";
import { CAPTURE_GUARD_LINE, isMenuLike, pickProofScene, scanWindowCalls, windowCallsIn } from "../server/godot_capture.mjs";
import { createTrackedRunner, validateVerifierCommand } from "../server/hill_verify.mjs";
import { auditObligations, findConsumers } from "../server/method_checks.mjs";
import { applyMethodUpgrade, auditProjectMethods } from "../server/methods_upgrade.mjs";
import { BASELINE_FILE, EXPORT_FILES, canonicalContract, validateContract } from "../server/methods.mjs";
import { Orchestrator } from "../server/orchestrator.mjs";
import { productionGateOf } from "../server/production_gate.mjs";
import { buildGodotCaptureCommand, captureFrames } from "../server/proof_capture.mjs";
import { buildRouterState } from "../server/router.mjs";
import { StateStore } from "../server/state_store.mjs";
import { createStudioServices } from "../server/studio_services.mjs";
import { execHiddenAsync } from "../server/subprocess.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v291-")); const closers = [];
after(async () => {
  for (const c of closers) { try { await c(); } catch { /* already closed */ } }
  try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }); } catch { /* a slow antivirus may still hold a file */ }
});
let seq = 0;
const tmp = (tag) => { const d = path.join(root, `${tag}-${++seq}`); fs.mkdirSync(d, { recursive: true }); return d; };
const write = (dir, rel, data) => { const f = path.join(dir, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, data); };
const read = (dir, rel) => fs.readFileSync(path.join(dir, rel), "utf8");
const lf = (s) => s.replace(/\r\n/g, "\n");
async function git(cwd, ...args) { const r = await execHiddenAsync("git", args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }); if (!r.ok) throw new Error(`git ${args.join(" ")}: ${r.stderr || r.error}`); return r.stdout.trim(); }

const CRC = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
function png(w, h, at) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set(at(x, y), y * (w * 3 + 1) + 1 + x * 3);
  const chunk = (type, data) => { const b = Buffer.concat([Buffer.from(type, "latin1"), data]); let c = 0xffffffff; for (const v of b) c = CRC[(c ^ v) & 255] ^ (c >>> 8); const out = Buffer.alloc(b.length + 8); out.writeUInt32BE(data.length, 0); b.copy(out, 4); out.writeUInt32BE((c ^ 0xffffffff) >>> 0, b.length + 4); return out; };
  const head = Buffer.alloc(13); head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
const art = (n = 0) => png(64, 36, (x, y) => (x >= 4 + n * 6 && x < 16 + n * 6 && y > 10 && y < 26 ? [230, 170, 40] : [20 + y, 30, 60]));
const flat = () => png(64, 36, () => [12, 12, 12]);
const PILLAR = (over = {}) => ({ id: "world", title: "World art", methodId: "sprites", candidates: [{ id: "sprites", title: "Painted sprites" }, { id: "meshes", title: "3D meshes" }], observables: [{ id: "real", text: "Real painted art", level: "must" }], ...over });
const DRAFT = (over = {}) => ({ pillars: [PILLAR()], obligations: [], rules: [], ...over });
function makeStore(dir) {
  const dataDir = tmp("data"); const store = new StateStore({ dataDir, swarmStatePath: path.join(dataDir, "swarm.json"), storage: "sqlite" }); closers.push(() => store.close?.());
  return { store, dataDir, dir, pid: store.addProject({ name: "Demo", path: dir }).id, gate: productionGateOf(store) };
}
const approve = (gate, pid, draft = DRAFT()) => { const d = gate.saveDraft({ projectId: pid, contract: draft }); return gate.approve({ projectId: pid, revision: d.revision, contractHash: d.contractHash, userInitiated: true }); };

// ==================================================================================================== Bug 1
describe("bug 1: required art is art the game uses", () => {
  const audit = (dir, more = {}) => auditProjectMethods({ projectDir: dir, toolchain: {}, ...more });
  const owed = (a) => a.proposedContract.obligations;
  /** The Rungbreakers layout: the game in a sub-folder, work-in-progress pictures and their manifest beside it. */
  function game() {
    const dir = tmp("rung"); write(dir, "game/project.godot", "[application]\n");
    for (let i = 0; i < 14; i++) write(dir, `art_source/comparison_${i}.png`, art(i % 6));
    write(dir, "art_source/manifest.json", JSON.stringify({ files: Array.from({ length: 14 }, (_, i) => `comparison_${i}.png`).concat("loose.png") }));
    write(dir, "game/art/hero.png", art(1)); write(dir, "game/art/loose.png", art(2)); write(dir, "game/scripts/hero.gd", 'extends Node\nvar t = preload("res://art/hero.png")\n');
    return dir;
  }
  test("the Rungbreakers layout: only the used picture is required, and the proposal passes the gate's own audit", async () => {
    const dir = game(); const a = await audit(dir); assert.equal(a.validation.ok, true);
    assert.deepEqual(owed(a), [{ id: "existing_art_assets", pillarId: "visual_slice", state: "final", required: true, files: ["game/art/hero.png"], consumers: ["game/**"] }]);
    assert.equal(auditObligations({ contract: a.proposedContract, root: dir })[0].state, "final"); assert.equal(a.baselineDebt.missingObligations, 0);
  });
  test("a scratch manifest vouches for nothing; the gate's own search still looks everywhere", async () => {
    const dir = game(); fs.rmSync(path.join(dir, "game/scripts/hero.gd")); const [o] = owed(await audit(dir));
    assert.equal(o.required, false); assert.deepEqual(o.files, ["game/art/hero.png", "game/art/loose.png"]);
    const want = [{ key: "k", file: "game/art/loose.png", names: ["loose.png"], consumers: [] }]; assert.equal(findConsumers(dir, want).found.get("k"), "art_source/manifest.json"); assert.equal(findConsumers(dir, want, { skip: (r) => r === "art_source" }).found.size, 0);
  });
  test("only scratch art, ignored folders or odd names: nothing is asked; no picture at all: the hero art is still owed", async () => {
    const dir = tmp("scratch"); write(dir, "project.godot", ""); write(dir, "a.gd", 'var x = ["comparison_1.png", "c.png", "ref.png"]\n');
    for (const f of ["art/comparison_1.png", "Concepts/c.png", "wip/ref.png", "art/hero@2x.png"]) write(dir, f, art()); write(dir, "wip/.gdignore", ""); assert.deepEqual(owed(await audit(dir)), []);
    const none = tmp("none"); write(none, "project.godot", ""); assert.deepEqual(owed(await audit(none)).map((o) => [o.id, o.state, o.required]), [["hero_art_asset", "missing", true]]);
  });
  test("two files of one name are told apart by their folder; art named while the game runs is never required", async () => {
    const dir = tmp("dup"); write(dir, "project.godot", ""); write(dir, "art/red/idle.png", art()); write(dir, "art/blue/idle.png", art(2)); write(dir, "art/walk_1.png", art(3));
    write(dir, "a.gd", 'var a = load("res://art/red/idle.png")\nvar b = load("res://art/walk_%d.png" % 1)\n'); const [o] = owed(await audit(dir)); assert.deepEqual([o.required, o.files], [true, ["art/red/idle.png"]]);
  });
  test("one flat picture does not sink the others, more than twelve are capped, and flat stand-ins alone stay owed", async () => {
    const dir = tmp("many"); write(dir, "project.godot", ""); const names = Array.from({ length: 15 }, (_, i) => `art/s${String(i).padStart(2, "0")}.png`);
    names.forEach((f, i) => write(dir, f, i === 0 ? flat() : art(i % 6))); write(dir, "a.gd", names.map((f) => `load("res://${f}")`).join("\n")); const [o] = owed(await audit(dir)); assert.equal(o.required, true); assert.deepEqual(o.files, names.slice(1, 13));
    const poor = tmp("poor"); write(poor, "project.godot", ""); write(poor, "art/box.png", flat()); write(poor, "a.gd", 'load("res://art/box.png")\n'); assert.deepEqual(owed(await audit(poor)).map((x) => [x.state, x.required]), [["placeholder", true]]);
  });
  test("a broken approved contract is repaired only by the user's click, and only where it is broken", async () => {
    const dir = game(); write(dir, "game/project.godot", '[application]\nrun/main_scene="res://title.tscn"\n'); write(dir, "game/title.tscn", ""); write(dir, "game/proof.tscn", ""); const h = makeStore(dir); const first = (await audit(dir)).proposedContract;
    const broken = structuredClone(first); broken.obligations = [{ id: "existing_art_assets", pillarId: "visual_slice", state: "final", required: true, files: ["art_source/wip.png"] }]; write(dir, "art_source/wip.png", art()); delete broken.pillars[0].proof.capture.scene; broken.pillars[0].title = "My own words";
    await applyMethodUpgrade({ projectDir: dir, projectId: h.pid, db: h.store, proposedContract: broken, approvedBy: "user_click" }); assert.equal(h.gate.obligations(h.pid, dir)[0].state, "missing");
    const a = await audit(dir, { projectId: h.pid, db: h.store }); assert.equal(a.repair.changes.length, 2); assert.equal(h.gate.status(h.pid).revision, 1, "the audit saves nothing"); assert.ok(!("contract" in a.existingContract));
    assert.equal(a.repair.contract.pillars[0].title, "My own words"); assert.equal(a.repair.contract.pillars[0].proof.capture.scene, "proof.tscn"); assert.deepEqual(a.repair.contract.obligations[0].files, ["game/art/hero.png"]);
    await assert.rejects(applyMethodUpgrade({ projectDir: dir, projectId: h.pid, db: h.store, proposedContract: a.repair.contract }), (e) => e.status === 403);
    const r = await applyMethodUpgrade({ projectDir: dir, projectId: h.pid, db: h.store, proposedContract: a.repair.contract, baselineDebt: a.baselineDebt, approvedBy: "user_click" }); assert.equal(r.revision, 2); assert.equal(h.gate.obligations(h.pid, dir)[0].state, "final");
    assert.equal((await audit(dir, { projectId: h.pid, db: h.store })).repair, null, "nothing is left to repair");
  });
  test("the upgrade dialog shows the repair and the scene, with names as plain text", async () => {
    await import("../web/methods_upgrade.js"); const html = (audit) => globalThis.HivemindMethodsUpgrade.renderAuditUpgradeHtml({ audit: { proposedContract: { pillars: [{ title: "Fresh" }], rules: [] }, ...audit } });
    const h = html({ existingContract: { revision: 3 }, repair: { contract: { pillars: [{ title: "Mine" }], rules: [] }, changes: ["<img src=x>"] }, proofScene: { ok: true, scene: "a<b>.tscn" } });
    assert.match(h, /Repair Your Approved Contract \(Revision 3\)/); assert.match(h, /have to be renewed/); assert.match(h, /Mine/); assert.doesNotMatch(h, /Fresh|<img src=x>|a<b>/);
    const plain = html({ repair: null, proofScene: { ok: false, detail: "it is a menu" } }); assert.match(plain, /Fresh/); assert.match(plain, /No proof scene yet: it is a menu/); assert.doesNotMatch(plain, /data-mu-repair/);
  });
});

// ==================================================================================================== Bug 2
describe("bug 2: a hidden capture stays hidden and films the game", () => {
  const calls = (src, o) => windowCallsIn(src, o).map((h) => h.line); const G = CAPTURE_GUARD_LINE;
  const exe = () => { const f = path.join(tmp("bin"), process.platform === "win32" ? "godot.exe" : "godot"); fs.writeFileSync(f, "x", { mode: 0o755 }); return f; };
  /** A capture with a fake engine: { result, runs: [{ args, env }] }. */
  async function film(dir, { capture = null, holds = () => [] } = {}) {
    const runs = []; const runCmd = async (c, o) => { runs.push({ args: c.args, env: o.env }); const at = c.args.indexOf("--write-movie"); if (at >= 0) for (let i = 0; i < 4; i++) fs.writeFileSync(c.args[at + 1].replace(".png", `0000000${i}.png`), art(i)); else if (capture?.output) write(dir, capture.output, art()); return { ok: true, code: 0, stdout: "", stderr: "" }; };
    const result = await captureFrames({ pillar: PILLAR(capture ? { proof: { capture } } : {}), cwd: dir, outDir: tmp("out"), toolchain: { godot: { path: exe() } }, holds, runCmd }); return { result, runs };
  }
  const project = (files = {}, main = "fight.tscn") => { const dir = tmp("godot"); write(dir, "project.godot", `[application]\n${main ? `run/main_scene="${main.startsWith("uid:") ? main : `res://${main}`}"\n` : ""}`); if (main && !main.startsWith("uid:")) write(dir, main, "[gd_scene format=3]\n"); for (const [f, t] of Object.entries(files)) write(dir, f, t); return dir; };

  test("the launch is windowed, and no switch may show it", () => {
    const make = (extraArgs) => buildGodotCaptureCommand({ godotPath: "/opt/godot", projectDir: root, outDir: root, extraArgs });
    assert.ok(["--windowed", "--single-window"].every((a) => make([]).command.args.includes(a))); for (const a of ["--fullscreen", "-f", "--maximized", "-m", "--always-on-top", "-t", "--Fullscreen"]) assert.equal(make([a]).ok, false, a); assert.equal(make(["--disable-vsync"]).ok, true);
  });
  test("fullscreen reached only through a class_name helper: refused with file and line, and nothing is launched", async () => {
    const dir = project({ "fight.gd": "func _ready():\n\tUiSettingsModel.shared().apply_all()\n", "addons/ui/settings_model.gd": "class_name UiSettingsModel\nfunc apply_all():\n\tvar mode = saved()\n\tDisplayServer.window_set_mode(mode)\n" });
    const { result, runs } = await film(dir); assert.equal(result.reason, "fullscreen_risk"); assert.match(result.detail, /addons\/ui\/settings_model\.gd:4/); assert.ok(result.detail.includes(G)); assert.deepEqual(runs, []); assert.ok(!fs.existsSync(path.join(dir, ".godot")));
    write(dir, "addons/ui/settings_model.gd", `class_name UiSettingsModel\nfunc apply_all():\n\t${G}\n\tvar mode = saved()\n\tDisplayServer.window_set_mode(mode)\n`); assert.equal((await film(dir)).result.ok, true, "the advised line is enough");
  });
  test("what counts as a window call", () => {
    for (const l of ["DisplayServer.window_set_mode(mode)", "DisplayServer.window_set_mode.call_deferred(mode)", 'DisplayServer.call_deferred("window_set_mode", m)', "DisplayServer.window_set_position(p)", "DisplayServer.window_set_current_screen(1)", "get_window().mode = m", "get_tree().root.mode = Window.MODE_FULLSCREEN", "get_window().position.x += 4", "get_window().move_to_center()", 'get_window().set_deferred("mode", 3)', "holder.win.mode = Window.MODE_FULLSCREEN", "OS.window_fullscreen = true"]) assert.deepEqual(calls(`func a():\n\t${l}\n`), [2], l);
    assert.deepEqual(calls("var w := get_window()\nfunc a():\n\tw.mode = m\n"), [3]); assert.deepEqual(calls("func a(win: Window):\n\twin.position = p\n"), [2]);
    for (const l of ["var all = [DisplayServer.WINDOW_MODE_FULLSCREEN, Window.MODE_WINDOWED]", "# DisplayServer.window_set_mode(m)", 'print("call window_set_mode(3) later")', "if get_window().mode == m: pass", "player.position = p", "enemy.mode = 2", "body.mode = RigidBody2D.MODE_STATIC", "DisplayServer.window_get_mode()", "get_window().title = t"]) assert.deepEqual(calls(`func a():\n\t${l}\n`), [], l);
  });
  test("only an early return before the call, in the same function, is a guard", () => {
    const set = "DisplayServer.window_set_mode(m)"; const ok = (body) => assert.deepEqual(calls(body), [], body); const bad = (body) => assert.equal(calls(body).length, 1, body);
    ok(`func a():\n\t${G}\n\tif x:\n\t\t${set}\n`); ok(`func a():\n\tif OS.has_feature("movie") or OS.has_environment("HIVEMIND_CAPTURE"):\n\t\tprint(1)\n\t\treturn\n\t${set}\n`); ok(`func a():\n\tif (OS.get_environment("HIVEMIND_CAPTURE") != ""): return false\n\t${set}\n`);
    bad(`var c = OS.has_environment("HIVEMIND_CAPTURE")\nfunc b():\n\t${G}\nfunc a():\n\t${set}\n`); bad(`func a():\n\t${set}\n\t${G}\n`); bad(`func a():\n\tif x:\n\t\t${G}\n\t${set}\n`); bad(`func a():\n\tif x:\n\t\t${G}\n\telse:\n\t\t${set}\n`);
    bad(`func a():\n\tif not OS.has_environment("HIVEMIND_CAPTURE"): return\n\t${set}\n`); bad(`func a():\n\tif x and OS.has_environment("HIVEMIND_CAPTURE"): return\n\t${set}\n`); bad(`func a():\n\tif x: pass\n\telif OS.has_environment("HIVEMIND_CAPTURE"): return\n\t${set}\n`);
    bad(`func a():\n\tif OS.has_environment("HIVEMIND_CAPTURE"):\n\t\t${set}\n\t\treturn\n`); bad(`func a():\n\t# ${G}\n\t${set}\n`); bad(`func a():\n\tif OS.has_environment("HIVEMIND_CAPTURE"):\n\t\tprint(1)\n\t${set}\n`);
  });
  test("C# follows the same rules", () => {
    const cs = (body) => calls(`class A {\n void B(){\n${body}\n }\n}\n`, { cs: true }); const guard = 'if (OS.HasEnvironment("HIVEMIND_CAPTURE")) return;'; const set = "DisplayServer.WindowSetMode(mode);";
    assert.deepEqual(cs(set), [3]); assert.deepEqual(cs("GetWindow().Mode = m;"), [3]); assert.deepEqual(cs("GetTree().Root.Mode = Window.ModeEnum.Fullscreen;"), [3]); assert.deepEqual(cs(`/* x */ ${guard}\n if (x) { ${set} }`), []); assert.deepEqual(cs(`if (OS.HasFeature("movie")) { return; }\n${set}`), []);
    assert.deepEqual(cs(`if (x) { ${guard} }\n${set}`), [4]); assert.deepEqual(cs(`if (x) y(); else ${guard}\n${set}`), [4]); assert.deepEqual(cs(`// ${guard}\n${set}`), [4]); assert.deepEqual(cs("var a = Window.ModeEnum.Fullscreen; Position = p;"), []);
  });
  test("a script that cannot be checked stops the capture too", async () => {
    const dir = project({ "big.gd": Buffer.alloc(5 * 1024 * 1024, 35) }); assert.equal(scanWindowCalls(dir).reason, "scan_incomplete"); const { result, runs } = await film(dir); assert.equal(result.reason, "scan_incomplete"); assert.deepEqual(runs, []);
  });
  test("both launches carry HIVEMIND_CAPTURE; a contract cannot bring variables of its own", async () => {
    const { result, runs } = await film(project()); assert.equal(result.ok, true, result.detail); assert.deepEqual(runs.map((r) => r.env), [{ HIVEMIND_CAPTURE: "1" }, { HIVEMIND_CAPTURE: "1" }]); assert.ok(runs[0].args.includes("--import"));
    assert.equal(validateVerifierCommand({ cmd: "node", env: { HIVEMIND_CAPTURE: "0" } }, { resolve: false }).ok, false); assert.equal(validateContract(canonicalContract(DRAFT({ pillars: [PILLAR({ proof: { capture: { adapter: "godot", env: { A: "1" } } } })] }))).ok, false);
    let seen = null; const run = createTrackedRunner({ launch: (_f, _a, o) => { seen = o; throw new Error("stop"); } }); const cmd = { file: "x", args: [], timeoutMs: 1000, maxOutputBytes: 10 }; await run(cmd, { env: { HIVEMIND_CAPTURE: "1" } }); assert.equal(seen.env.HIVEMIND_CAPTURE, "1"); assert.ok(Object.keys(seen.env).length > 1, "the normal variables stay"); await run(cmd); assert.ok(!("env" in seen));
  });
  test("a project command that starts Godot gets the same checks, whatever the user allowed", async () => {
    const dir = project({ "a.gd": "func a():\n\tDisplayServer.window_set_mode(3)\n" }); const holds = () => ["capture_ladder_rung", "approved_playtest"].map((predicateId) => ({ predicateId, grantedBy: "user_click" })); const g = exe();
    const go = (cmd, args) => film(dir, { holds, capture: { adapter: "command", cmd, args, output: "shot.png", width: 64, height: 36 } });
    for (const [cmd, args] of [[g, ["--path", "."]], [process.execPath, ["run.mjs", g]]]) { const r = await go(cmd, args); assert.equal(r.result.reason, "fullscreen_risk", r.result.detail); assert.deepEqual(r.runs, []); }
    fs.rmSync(path.join(dir, "a.gd")); const f = await go(g, ["--path", ".", "-f"]); assert.equal(f.result.reason, "fullscreen_risk"); assert.deepEqual(f.runs, []); const fine = await go(g, ["--path", "."]); assert.equal(fine.result.ok, true, fine.result.detail); assert.deepEqual(fine.runs[0].env, { HIVEMIND_CAPTURE: "1" });
  });
  test("a game that boots into its title is not filmed there", async () => {
    const dir = project({ "a/level_1.tscn": "", "a/level_2.tscn": "" }, "ui/title_screen.tscn"); const { result, runs } = await film(dir); assert.equal(result.reason, "proof_scene_needed"); assert.match(result.detail, /ui\/title_screen\.tscn/); assert.deepEqual(runs, []);
    const own = await film(dir, { capture: { adapter: "godot", scene: "a/level_2.tscn" } }); assert.equal(own.result.ok, true); assert.equal(own.runs[1].args.at(-1), "res://a/level_2.tscn");
    fs.rmSync(path.join(dir, "a/level_2.tscn")); assert.equal((await film(dir)).runs[1].args.at(-1), "res://a/level_1.tscn", "the only level is clear"); write(dir, "qa/proof.tscn", ""); assert.equal((await film(dir)).runs[1].args.at(-1), "res://qa/proof.tscn");
  });
  test("scene names: uid paths, Control games, capture points and projects without a main scene", () => {
    const uid = project({ "boot.tscn": '[gd_scene load_steps=2 format=3 uid="uid://abc"]\n', "x.tscn": '[gd_scene format=3 uid="uid://def"]\n' }, "uid://abc"); const p = pickProofScene(uid); assert.deepEqual([p.ok, p.mainScene, p.reason], [false, "boot.tscn", "proof_scene_needed"]);
    const cards = pickProofScene(project({ "table.tscn": '[gd_scene format=3]\n[node name="T" type="Control"]\n', "capture_point.tscn": "" }, "table.tscn")); assert.deepEqual([cards.ok, cards.source, cards.scene], [true, "main", null]);
    assert.deepEqual([pickProofScene(project({}, null)).ok, pickProofScene(project({ "addons/x/proof.tscn": "" }, null)).source], [true, "none"]); assert.ok(isMenuLike("MainMenu.tscn") && isMenuLike("level_menu.tscn") && !isMenuLike("boot_arena.tscn") && !isMenuLike("untitled.tscn"));
  });
});

// ==================================================================================================== Bug 3
describe("bug 3: the approved contract in every worktree, never in a merge", { concurrency: 4 }, () => {
  const DOCS = Object.values(EXPORT_FILES); const ALL = [...DOCS, BASELINE_FILE]; let n = 0;
  async function setup({ sub = "", crlf = false, ignored = false, committed = false } = {}) {
    const repo = tmp("repo"); const dir = path.join(repo, sub); fs.mkdirSync(dir, { recursive: true }); await git(repo, "init", "-q", "-b", "main");
    for (const [k, v] of [["core.autocrlf", String(crlf)], ["commit.gpgsign", "false"], ["user.name", "Test Bee"], ["user.email", "bee@example.invalid"], ["core.hooksPath", path.join(repo, ".no-hooks")]]) await git(repo, "config", k, v);
    write(dir, "src/a.txt", "one\n"); if (ignored) write(repo, ".gitignore", "docs/production/\n"); await git(repo, "add", "-A"); await git(repo, "commit", "-q", "-m", "initial");
    const h = makeStore(dir); await applyMethodUpgrade({ projectDir: dir, projectId: h.pid, db: h.store, proposedContract: canonicalContract(DRAFT()), approvedBy: "user_click" }); if (committed) { await git(repo, "add", "-A"); await git(repo, "commit", "-q", "-m", "docs"); }
    const wt = createWorktreeManager({ dataDir: h.dataDir, productionFiles: () => h.gate.productionFiles(h.pid) }); const pre = sub ? `${sub}/` : "";
    const main = () => JSON.stringify(ALL.map((f) => { try { return fs.readFileSync(path.join(dir, f)).toString("base64"); } catch { return null; } }));
    return { ...h, repo, dir, wt, pre, main, id: () => `w_${++n}`, merge: (id, o = {}) => wt.merge(dir, id, { ownFiles: h.gate.ownFiles(h.pid, dir), ...o }), status: () => git(repo, "status", "--porcelain"), headDocs: () => git(repo, "ls-tree", "-r", "--name-only", "HEAD", "--", `${pre}docs`), switchMethod: () => h.gate.switchMethod({ projectId: h.pid, pillarId: "world", userInitiated: true }) };
  }
  /** One bee from start to clean-up. Whatever main holds, its production files, index and status stay as they were. */
  async function roundTrip(h) {
    const before = h.main(); const status = await h.status(); const docs = await h.headDocs(); const base = await git(h.repo, "rev-parse", "HEAD"); const id = h.id(); const w = await h.wt.create(h.dir, id);
    assert.equal(w.baseCommit, base); for (const f of ALL) assert.equal(lf(read(w.cwd, f)), lf(read(h.dir, f)), f); assert.equal((await h.wt.diffStat(h.dir, id)).empty, true, "the files of the server are no change");
    write(w.cwd, "src/new.txt", `${id}\n`); assert.deepEqual((await h.wt.diffStat(h.dir, id)).files.map((f) => f.path), [`${h.pre}src/new.txt`]); assert.doesNotMatch((await h.wt.diff(h.dir, id)).diff, /docs\/production/);
    const r = await h.merge(id); assert.equal(r.merged, true); assert.equal(lf(read(h.dir, "src/new.txt")), `${id}\n`); assert.equal(h.main(), before, "main's files are untouched"); assert.equal(await h.status(), status); assert.equal(await h.headDocs(), docs);
    assert.equal((await h.wt.removeSafe(h.dir, id)).removed, true); assert.equal(fs.existsSync(w.path), false); await assert.rejects(git(h.repo, "rev-parse", "--verify", seedRefFor(id)));
  }
  test("main holds the files untracked", async () => roundTrip(await setup()));
  test("main holds them ignored", async () => roundTrip(await setup({ ignored: true })));
  test("main holds them committed, then newer and uncommitted after a method switch", async () => { const h = await setup({ committed: true }); await roundTrip(h); h.switchMethod(); assert.match(await h.status(), /M docs\/production\/methods\.json/); await roundTrip(h); });
  test("a project in a sub-folder", async () => roundTrip(await setup({ sub: "game" })));
  test("a repository with autocrlf", async () => { const h = await setup({ crlf: true }); await roundTrip(h); const w = await h.wt.create(h.dir, h.id()); assert.match(read(w.cwd, EXPORT_FILES.methods), /\r\n/); });
  test("an ignored folder with newer bytes in main than in the worktree", async () => { const h = await setup({ ignored: true }); const id = h.id(); const w = await h.wt.create(h.dir, id); write(w.cwd, "src/b.txt", "b\n"); h.switchMethod(); const now = h.main(); assert.equal((await h.merge(id)).merged, true); assert.equal(h.main(), now); });
  test("staged production files stop the merge with a clear answer", async () => {
    const h = await setup(); const id = h.id(); const w = await h.wt.create(h.dir, id); write(w.cwd, "src/b.txt", "b\n"); await git(h.repo, "add", EXPORT_FILES.methods); const head = await git(h.repo, "rev-parse", "HEAD");
    await assert.rejects(h.merge(id), (e) => e.status === 409 && /staged/.test(e.message)); assert.equal(await git(h.repo, "rev-parse", "HEAD"), head); await git(h.repo, "reset", "-q"); assert.equal((await h.merge(id)).merged, true);
  });
  test("other uncommitted work still refuses the merge, also with the same name in another folder", async () => {
    const h = await setup({ sub: "game" }); const id = h.id(); const w = await h.wt.create(h.dir, id); write(w.cwd, "src/b.txt", "b\n"); write(h.repo, EXPORT_FILES.methods, "not ours"); await assert.rejects(h.merge(id), (e) => e.status === 409 && e.dirty.includes(EXPORT_FILES.methods));
  });
  test("the user commits the files while the bee works", async () => {
    const h = await setup(); const id = h.id(); const w = await h.wt.create(h.dir, id); write(w.cwd, "src/b.txt", "b\n"); await git(h.repo, "add", "-A"); await git(h.repo, "commit", "-q", "-m", "docs"); const before = h.main(); assert.equal((await h.merge(id)).merged, true); assert.equal(h.main(), before); assert.equal((await h.headDocs()).split("\n").length, 4); assert.equal(await h.status(), "");
  });
  test("an edited or deleted copy is seen at once and stops the merge; nothing is touched", async () => {
    const h = await setup(); const base = JSON.parse(read(h.dir, BASELINE_FILE));
    for (const [file, act] of [[EXPORT_FILES.methods, (f) => fs.appendFileSync(f, " ")], [EXPORT_FILES.readme, (f) => fs.rmSync(f)], [BASELINE_FILE, (f) => fs.writeFileSync(f, JSON.stringify({ ...base, totalHits: 99 }))]]) {
      const id = h.id(); const w = await h.wt.create(h.dir, id); write(w.cwd, "src/b.txt", "b\n"); act(path.join(w.cwd, file)); const files = (await h.wt.diffStat(h.dir, id)).files.map((f) => f.path); assert.ok(files.includes(file), file); assert.ok(h.gate.checkFiles(h.pid, w.cwd, files).blocks.some((b) => b.ruleId === "MTH-02") || file === EXPORT_FILES.methods, "MTH-02 names it");
      const [main, bee] = [await git(h.repo, "rev-parse", "HEAD"), await git(w.path, "rev-parse", "HEAD")]; await assert.rejects(h.merge(id), (e) => e.status === 409 && e.code === "production_docs_changed" && e.files.includes(file)); assert.deepEqual([await git(h.repo, "rev-parse", "HEAD"), await git(w.path, "rev-parse", "HEAD")], [main, bee]);
      assert.equal((await h.wt.removeSafe(h.dir, id)).preserved, true);
    }
  });
  test("a worktree with nothing but the files: nothing to merge, and it is cleaned up", async () => {
    const h = await setup(); const id = h.id(); await h.wt.create(h.dir, id); const head = await git(h.repo, "rev-parse", "HEAD"); const r = await h.merge(id); assert.deepEqual([r.merged, r.nothingToMerge], [false, true]); assert.equal(await git(h.repo, "rev-parse", "HEAD"), head); assert.deepEqual((await h.wt.pruneClean(h.dir)).pruned, [id]);
  });
  test("a retry (resetTo) keeps the files", async () => {
    const h = await setup({ ignored: true }); const id = h.id(); const w = await h.wt.create(h.dir, id); const start = await git(w.path, "rev-parse", "HEAD"); write(w.cwd, "src/bad.txt", "x"); fs.rmSync(path.join(w.cwd, EXPORT_FILES.methods)); await h.wt.commitSnapshot(h.dir, id);
    await h.wt.resetTo({ worktreePath: w.path, commitSha: start, expectedBranch: w.branch }); assert.ok(ALL.every((f) => fs.existsSync(path.join(w.cwd, f)))); assert.equal((await h.wt.diffStat(h.dir, id)).empty, true);
  });
  test("a resumed job gets the new contract; its start commit and its earlier work stay", async () => {
    const h = await setup(); const id = h.id(); const w = await h.wt.create(h.dir, id); write(w.cwd, "src/early.txt", "e\n"); await h.wt.commitSnapshot(h.dir, id); write(w.cwd, "src/pending.txt", "p\n"); h.switchMethod();
    const changed = async () => (await git(w.path, "diff", "--name-only", await h.wt.diffBase(h.dir, id, w.baseCommit), "HEAD")).split("\n"); assert.equal((await h.wt.syncSeed(h.dir, id, { baseCommit: w.baseCommit })).changed, true); assert.equal(read(w.cwd, EXPORT_FILES.methods), read(h.dir, EXPORT_FILES.methods));
    assert.deepEqual(await changed(), ["src/early.txt"]); assert.ok(fs.existsSync(path.join(w.cwd, "src/pending.txt"))); assert.equal((await h.wt.syncSeed(h.dir, id)).changed, false);
    fs.appendFileSync(path.join(w.cwd, EXPORT_FILES.assets), " "); h.gate.pivot({ projectId: h.pid, pillarId: "world", userInitiated: true }); approve(h.gate, h.pid, DRAFT({ pillars: [PILLAR({ methodId: "third", candidates: [{ id: "third", title: "Third" }] })] })); assert.equal((await h.wt.syncSeed(h.dir, id)).reason, "edited", "a bee's edit is never covered up"); assert.ok((await h.wt.diffStat(h.dir, id)).files.some((f) => f.path === EXPORT_FILES.assets));
  });
  test("a worktree from before v2.9.1 merges as before, and gets the files when its job is resumed", async () => {
    const h = await setup(); const old = createWorktreeManager({ dataDir: h.dataDir }); const [a, b] = [h.id(), h.id()]; for (const id of [a, b]) { const w = await old.create(h.dir, id); assert.ok(!fs.existsSync(path.join(w.cwd, EXPORT_FILES.methods))); write(w.cwd, `src/${id}.txt`, "x\n"); }
    assert.equal((await h.merge(a)).merged, true); const { wt: w } = await h.wt.find(h.dir, b); assert.equal((await h.wt.syncSeed(h.dir, b)).changed, true); assert.ok(fs.existsSync(path.join(w.path, EXPORT_FILES.methods))); assert.equal((await h.merge(b)).merged, true); assert.equal(await h.headDocs(), "");
  });
  test("round 2 on top of round 1, merged in either order", async () => {
    for (const order of [[0, 1], [1, 0]]) {
      const h = await setup(); const before = h.main(); const ids = [h.id(), h.id()]; const w1 = await h.wt.create(h.dir, ids[0]); write(w1.cwd, "src/r1.txt", "1\n"); await h.wt.commitSnapshot(h.dir, ids[0]); const w2 = await h.wt.create(h.dir, ids[1], { baseRef: w1.branch }); write(w2.cwd, "src/r2.txt", "2\n");
      assert.deepEqual((await h.wt.diffStat(h.dir, ids[1], { baseRef: w1.branch })).files.map((f) => f.path), ["src/r2.txt"]); for (const i of order) await h.merge(ids[i]); assert.ok(["r1", "r2"].every((f) => fs.existsSync(path.join(h.dir, `src/${f}.txt`)))); assert.equal(await h.headDocs(), ""); assert.equal(h.main(), before);
      for (const id of ids) assert.equal((await h.wt.removeSafe(h.dir, id)).removed, true);
    }
  });
  test("a conflict is found before anything changes, and the worktree keeps its files", async () => {
    const h = await setup(); const id = h.id(); const w = await h.wt.create(h.dir, id); write(w.cwd, "src/a.txt", "bee\n"); write(h.dir, "src/a.txt", "user\n"); await git(h.repo, "commit", "-qam", "user"); const tip = await git(w.path, "rev-parse", "HEAD"); await assert.rejects(h.merge(id), (e) => e.status === 409 && e.conflicts.includes("src/a.txt")); assert.equal(await git(w.path, "rev-parse", "HEAD"), tip); assert.ok(fs.existsSync(path.join(w.cwd, EXPORT_FILES.methods)));
  });
  test("a merge that git refuses at the end puts the bee's branch back", async () => {
    const h = await setup(); const id = h.id(); const w = await h.wt.create(h.dir, id); write(w.cwd, "src/b.txt", "b\n"); const tip = await git(w.path, "rev-parse", "HEAD"); const hooks = path.join(h.repo, ".git", "stop"); write(hooks, "commit-msg", "#!/bin/sh\nexit 1\n"); fs.chmodSync(path.join(hooks, "commit-msg"), 0o755); await git(h.repo, "config", "core.hooksPath", hooks); await git(h.repo, "config", "extensions.worktreeConfig", "true"); await git(w.path, "config", "--worktree", "core.hooksPath", path.join(h.repo, ".none"));
    await assert.rejects(h.merge(id), (e) => e.status === 409); assert.equal(await git(w.path, "rev-parse", "HEAD"), tip); assert.equal(read(w.cwd, "src/b.txt"), "b\n"); await git(h.repo, "config", "core.hooksPath", path.join(h.repo, ".none")); assert.equal((await h.merge(id)).merged, true);
  });
  test("files that cannot be prepared leave no worktree behind; no contract means no change", async () => {
    const h = await setup(); const bad = createWorktreeManager({ dataDir: h.dataDir, productionFiles: () => { throw new Error("unreadable"); } }); assert.equal(await bad.create(h.dir, "w_bad"), null); assert.equal(await git(h.repo, "branch", "--list", "hmd/*"), "");
    const none = createWorktreeManager({ dataDir: h.dataDir, productionFiles: () => null }); const w = await none.create(h.dir, "w_none"); assert.equal(await git(w.path, "rev-parse", "HEAD"), w.baseCommit); await assert.rejects(git(h.repo, "rev-parse", "--verify", seedRefFor("w_none")));
  });
});

// ==================================================================================================== Studio
describe("a Studio job with an uncommitted contract", () => {
  const PROVIDERS = () => ({
    fable: { id: "fable", label: "Queen Fable", cli: "claude", runner: "claude", model: "claude-fable-5-2", effort: "high", tier: "flagship", quotaGroup: "claude", capabilities: ["queen", "plan", "review"], queenOnly: true, defaultPrio: "burn", available: true },
    claude: { id: "claude", label: "Claude Opus", cli: "claude", runner: "claude", model: "claude-opus-5-6", effort: "medium", tier: "flagship", quotaGroup: "claude", capabilities: ["code", "fix", "build", "test", "review", "read_heavy", "summarize"], defaultPrio: "burn", available: true },
  });
  const json = (marker, v) => `${marker}:\n\`\`\`json\n${JSON.stringify(v)}\n\`\`\``;
  const kindOf = (o) => (/## Studio job finished/.test(o.prompt) ? "queen_review" : /## Now: plan the work/.test(o.prompt) ? "plan" : /## Now: review/.test(o.prompt) ? "lead_review" : /You are a worker of the/.test(o.prompt) ? "worker" : "queen");
  async function hive(work) {
    const dir = tmp("studio"); write(dir, "core/a.txt", "a\n"); write(dir, "check.mjs", "process.exit(0);\n"); write(dir, "package.json", JSON.stringify({ name: "demo", scripts: { test: "node check.mjs" } })); await git(dir, "init", "-q", "-b", "main");
    for (const [k, v] of [["core.autocrlf", "false"], ["commit.gpgsign", "false"], ["user.name", "Test Bee"], ["user.email", "bee@example.invalid"], ["core.hooksPath", path.join(dir, ".no-hooks")]]) await git(dir, "config", k, v); await git(dir, "add", "-A"); await git(dir, "commit", "-q", "-m", "initial");
    const h = makeStore(dir); const { store, dataDir, pid, gate } = h; store.setProtocol("full_tilt"); store.updateProject(pid, { studio: { enabled: true, workspace: "isolated_worktrees" } }); const thread = store.addThread({ title: "Chat", projectId: pid }); approve(gate, pid); gate.acceptUnproven({ projectId: pid, pillarId: "world", userInitiated: true });
    const say = (kind, o) => (kind === "plan" ? json("DEPT_DISPATCH", { tasks: [{ name: "Step", task: "Improve Core", taskType: "code" }] }) : kind === "worker" ? (work(o.cwd), "Wrote core/new.txt.") : kind === "lead_review" ? json("DEPT_REPORT", { status: "done", summary: "Core is finished" }) : kind === "queen_review" ? "REPLY_TO_USER:\nDone." : `REPLY_TO_USER:\nOn it.\n\n${json("DEPT_DISPATCH", { departments: [{ dept: "Core", brief: "Do the Core part" }] })}`);
    let n = 0; const runners = { startRun: (o) => { const runId = `run_${++n}`; const promise = new Promise((r) => setTimeout(r, 5)).then(() => ({ ok: true, text: say(kindOf(o), o), steps: [] })); return { runId, promise }; }, stopRun: async () => ({ ok: true, confirmed: true }), killAll: async () => [], listRuns: () => [] };
    const worktrees = createWorktreeManager({ dataDir, productionFiles: () => gate.productionFiles(pid) }); let orch = null; const getRouterState = async () => buildRouterState({ providers: PROVIDERS(), telemetry: {}, priorities: {}, enabled: {}, order: ["claude"], protocol: "full_tilt", safety: {}, claudeActive: 0 });
    const s = createStudioServices({ store, dataDir, orchestrator: () => orch, runners, worktrees, emit: () => {}, getRouterState }); orch = new Orchestrator({ store, getRouterState, runners, emit: () => {}, worktrees, studio: s.studio, jobRegistry: { ...s.registry, stopAll: s.stopAll, activeCount: s.activeCount }, launchStaggerMs: 0 }); orch.launchStaggerMs = 0;
    s.studio.createDept({ projectId: pid, name: "Core", owns: ["core", "docs"], icon: "🐝" }); closers.unshift(async () => { s.close(); await s.stopAll("shutdown"); });
    await orch.handleMessage(thread.id, "build it"); const t0 = Date.now(); while (!s.studio.jobs(pid).length) { if (Date.now() - t0 > 8000) throw new Error(`no Studio job: ${JSON.stringify(store.getThread(thread.id).messages).slice(-600)}`); await new Promise((r) => setTimeout(r, 10)); } const id = s.studio.jobs(pid)[0].id; await s.studio.whenDone(id); return { ...h, studio: s.studio, job: s.studio.job(id) };
  }
  test("the worker reads the contract, the evidence leaves it out, and main's own files survive the merge", async () => {
    let seen = null; const h = await hive((cwd) => { seen = read(cwd, EXPORT_FILES.methods); write(cwd, "core/new.txt", "new\n"); }); assert.equal(h.job.status, "ready", h.job.reason || ""); assert.equal(seen, read(h.dir, EXPORT_FILES.methods));
    const e = await h.studio.jobEvidence(h.job.id); assert.match(e.text, /core\/new\.txt/); assert.doesNotMatch(e.text, /docs\/production/); assert.ok(h.gate.status(h.pid).pillars.every((p) => !p.debt.length));
    await h.studio.acceptJob(h.job.id, "merge", { confirmQualityUnproven: true }); assert.equal(read(h.dir, "core/new.txt"), "new\n"); assert.equal(read(h.dir, EXPORT_FILES.methods), seen); assert.equal(await git(h.dir, "ls-tree", "-r", "--name-only", "HEAD", "--", "docs"), ""); assert.equal(await git(h.dir, "branch", "--list", "hmd/*"), "");
  });
  test("a worker that rewrites the contract is not taken over (MTH-02)", async () => {
    const h = await hive((cwd) => { write(cwd, "core/new.txt", "new\n"); write(cwd, EXPORT_FILES.methods, "{}"); }); const step = h.store.studioStore.listTasks(h.job.id).find((t) => t.tier === 3); assert.equal(step.status, "failed"); assert.match(step.summary, /only Hivemind writes the production contract/);
    const branch = `hmd/studio_${h.job.id}`; assert.equal(await git(h.dir, "ls-tree", "-r", "--name-only", branch, "--", "core/new.txt"), "", "its work is not in the job"); assert.equal(await git(h.dir, "show", `${branch}:${EXPORT_FILES.methods}`), read(h.dir, EXPORT_FILES.methods).trim());
  });
});

describe("project.godot fullscreen display mode guard", () => {
  test("scanWindowCalls refuses project.godot window/size/mode=3 (Godot 4.8 ignores --windowed) and allows mode=0", async () => {
    const { scanWindowCalls } = await import("../server/godot_capture.mjs");
    const dFs = tmp("godot-cfg-fs");
    write(dFs, "project.godot", "[display]\nwindow/size/mode=3\n");
    const bad = scanWindowCalls(dFs);
    assert.equal(bad.ok, false);
    assert.equal(bad.reason, "fullscreen_risk");
    assert.equal(bad.hits[0].file, "project.godot");
    const dWin = tmp("godot-cfg-win");
    write(dWin, "project.godot", "[display]\nwindow/size/mode=0\n");
    assert.equal(scanWindowCalls(dWin).ok, true);
  });
});
