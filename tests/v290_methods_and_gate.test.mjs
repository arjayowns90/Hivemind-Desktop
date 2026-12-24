// v2.9.0 production contract, proof gate, proof capture, reviewer, routes and the pivot card (phases 1 to 5).
// Offline and window-free: fake CLIs, a fake engine, real git repositories, a real SQLite database and a real loopback server.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

import { startServer } from "../server/index.mjs";
import { createWorktreeManager } from "../server/git_worktrees.mjs";
import { validateCaptureCommand } from "../server/hill_verify.mjs";
import { sha256 } from "../server/image_metrics.mjs";
import { auditObligations, runDetectors } from "../server/method_checks.mjs";
import { applyMethodUpgrade, auditProjectMethods, registerMethodsUpgradeRoutes } from "../server/methods_upgrade.mjs";
import { BUILTIN_METHOD_RULES, EXPORT_FILES, PREDICATES, canonicalContract, checkExportDrift, hashContract, validateContract } from "../server/methods.mjs";
import { Orchestrator } from "../server/orchestrator.mjs";
import { MAX_PIVOTS, computeVerdict, productionGateOf } from "../server/production_gate.mjs";
import { DESKTOP_MIN_WIDTH, buildGodotCaptureCommand, captureFrames, createProofService, godotViewport, probeToolchain, proveOutput, verifyCaptureProvenance } from "../server/proof_capture.mjs";
import { buildRouterState } from "../server/router.mjs";
import { effectiveSpecialty } from "../server/specialties.mjs";
import { StateStore } from "../server/state_store.mjs";
import { parseLeadReply, proofSeats } from "../server/studio.mjs";
import { hintRank, FOLDER_HINTS } from "../server/studio_folder_hints.mjs";
import { STUDIO_PRESETS, buildDepartmentsFromPreset, sharedPathsFor } from "../server/studio_presets.mjs";
import { createStudioServices } from "../server/studio_services.mjs";
import { execHiddenAsync } from "../server/subprocess.mjs";
import { confirmMethodLimit, judgeObservables, parseFindings, toGateCritic } from "../server/visual_critic.mjs";
import { PLATEAU_TEXT, createPivotCard, focusPillar, hasPivotCard, pivotCardHtml } from "../web/pivot_card.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v290-")); const closers = [];
after(async () => {
  for (const c of closers) { try { await c(); } catch { /* already closed */ } }
  try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }); } catch { /* a slow antivirus may still hold a file */ }
});
let seq = 0;
const tmp = (tag) => { const d = path.join(root, `${tag}-${++seq}`); fs.mkdirSync(d, { recursive: true }); return d; };
const write = (dir, rel, data) => { const f = path.join(dir, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, data); };
const json = (marker, v) => `${marker}:\n\`\`\`json\n${JSON.stringify(v)}\n\`\`\``;
async function until(fn, what, ms = 45_000) { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 10)); } }
async function git(cwd, ...args) { const r = await execHiddenAsync("git", args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }); if (!r.ok) throw new Error(`git ${args.join(" ")}: ${r.stderr || r.error}`); return r.stdout.trim(); }

const CRC = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
/** A small RGB PNG; at(x, y) -> [r, g, b]. */
function png(w, h, at) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set(at(x, y), y * (w * 3 + 1) + 1 + x * 3);
  const chunk = (type, data) => { const b = Buffer.concat([Buffer.from(type, "latin1"), data]); let c = 0xffffffff; for (const v of b) c = CRC[(c ^ v) & 255] ^ (c >>> 8); const out = Buffer.alloc(b.length + 8); out.writeUInt32BE(data.length, 0); b.copy(out, 4); out.writeUInt32BE((c ^ 0xffffffff) >>> 0, b.length + 4); return out; };
  const head = Buffer.alloc(13); head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
/** A dark scene with a bright box at column n: n decides where, so two of them show motion. */
const scene = (n = 0, w = 64, h = 36) => png(w, h, (x, y) => (x >= 4 + n * 6 && x < 16 + n * 6 && y > 10 && y < 26 ? [230, 170, 40] : [20 + y, 30, 60]));
const flat = (w = 64, h = 36) => png(w, h, () => [12, 12, 12]);

const PILLAR = (over = {}) => ({ id: "world", title: "World art", methodId: "sprites", candidates: [{ id: "sprites", title: "Painted sprites" }, { id: "meshes", title: "3D meshes" }, { id: "photos", title: "Photo cards" }], observables: [{ id: "real", text: "Real painted art", level: "must" }, { id: "light", text: "Soft light", level: "should" }], ...over });
const DRAFT = (over = {}) => ({ pillars: [PILLAR()], obligations: [], rules: [], ...over });
const RULE = (over = {}, x = {}) => ({ id: "NO-STANDIN", title: "No stand-ins", type: "ban", enforcedBy: "critic", exceptions: [{ id: "hud", predicateId: "registered_vector_or_hud", grantedBy: "blueprint_approval", scope: { paths: ["ui/hud/**"] }, expires: ["contract_change"], requiresInstead: "Look at it", ceiling: "PASS", recordedAs: "waived", ...x }], ...over });
const check = (draft) => validateContract(canonicalContract(draft));
const SAY = (real, light, more = {}) => ({ maker: "openai", observables: { real, light }, ...more });

function makeStore({ dataDir = tmp("data"), dir = tmp("proj") } = {}) {
  const store = new StateStore({ dataDir, swarmStatePath: path.join(dataDir, "swarm.json"), storage: "sqlite" }); closers.push(() => store.close?.());
  const project = store.addProject({ name: "Demo", path: dir });
  return { store, dataDir, dir, pid: project.id, gate: productionGateOf(store) };
}
function approve(gate, pid, draft = DRAFT()) { const d = gate.saveDraft({ projectId: pid, contract: draft }); return gate.approve({ projectId: pid, revision: d.revision, contractHash: d.contractHash, userInitiated: true }); }
const shot = (hash = "h1", more = {}) => ({ ok: true, blank: false, hash, integrationHash: "work1", source: "server", ...more });
const judge = (gate, pid, critics, more = {}) => gate.recordVerdict(pid, "world", { integrationHash: more.integrationHash || "work1", capture: shot("h1", { integrationHash: more.integrationHash || "work1" }), critics, ...more });

// ==================================================================================================== phase 1
describe("phase 1: departments, folders, Lead answers, capture switches", () => {
  test("the game preset has an art department, and art folders lead to it", () => {
    const withArt = Object.entries(STUDIO_PRESETS).filter(([, p]) => p.departments.some((d) => d.id === "art")); assert.ok(withArt.length);
    const art = buildDepartmentsFromPreset(withArt[0][0]).find((d) => /art/i.test(d.name)); assert.equal(effectiveSpecialty(art), "visual_art"); assert.doesNotMatch(art.scope, /never generates meshes/);
    for (const folder of ["assets", "art"]) assert.ok(hintRank(folder, FOLDER_HINTS.art) >= 0, `${folder}/ belongs to art`);
  });
  test("shared paths follow the engine", () => {
    const id = Object.keys(STUDIO_PRESETS).find((k) => STUDIO_PRESETS[k].sharedPathsByEngine); const of = (engine) => sharedPathsFor(id, { engine });
    assert.ok(of("godot").some((p) => /project\.godot/.test(p))); assert.ok(!of("unreal").some((p) => /project\.godot/.test(p))); assert.notDeepEqual(of("unity"), of("godot"));
    assert.ok(sharedPathsFor(id, { engine: "godot", root: "game" }).includes("game/project.godot"));
  });
  test("a Lead's task only keeps known fields, and produces must be a plain id", () => {
    const r = parseLeadReply(json("DEPT_DISPATCH", { tasks: [{ task: "Paint", taskType: "image_gen", produces: "hero_sprite", exec: "rm", approved: true }, { task: "Two", produces: "../x y" }, { task: "Three", taskType: "root_shell" }] }));
    assert.equal(r.tasks[0].produces, "hero_sprite"); assert.equal(r.tasks[0].taskType, "image_gen"); assert.ok(!("exec" in r.tasks[0]) && !("approved" in r.tasks[0]));
    assert.ok(!("produces" in r.tasks[1])); assert.notEqual(r.tasks[2].taskType, "root_shell");
  });
  test("a proof picture needs a real renderer (WRK-23)", () => {
    const say = (...args) => validateCaptureCommand({ cmd: "engine", args }, { resolve: false });
    for (const a of [["--headless"], ["-NullRHI"], ["-nullrhi"], ["-nographics"], ["--rendering-driver", "dummy"], ["--display-driver=headless"]]) assert.equal(say(...a).ok, false, a.join(" "));
    assert.match(say("--headless").reason, /real renderer/); assert.equal(say("--rendering-driver", "vulkan").ok, true);
    assert.equal(validateCaptureCommand({ cmd: "powershell", args: [] }, { resolve: false }).ok, false);
  });
});

// ==================================================================================================== phase 2
describe("phase 2: contract, exceptions, export", () => {
  test("the method tables are additive: the schema version stays, and a contract survives a restart", () => {
    const h = makeStore(); const tables = h.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'method_%' ORDER BY name").all().map((r) => r.name);
    assert.deepEqual(tables, ["method_attempts", "method_evidence", "method_gates", "method_grants", "method_revisions"]);
    assert.equal(Number(h.store.db.prepare("PRAGMA user_version").get().user_version) <= 1, true);
    approve(h.gate, h.pid); h.store.close();
    const again = new StateStore({ dataDir: h.dataDir, swarmStatePath: path.join(h.dataDir, "swarm.json"), storage: "sqlite" }); closers.push(() => again.close?.());
    assert.equal(productionGateOf(again).status(h.pid).approved, true);
  });
  test("every rule names complete exceptions of the server's own list", () => {
    assert.equal(check(DRAFT({ rules: [RULE()] })).ok, true);
    const bad = (rule, re) => { const r = check(DRAFT({ rules: [rule] })); assert.equal(r.ok, false); assert.match(r.errors.join("\n"), re); };
    bad(RULE({ exceptions: undefined }), /exceptions\[\] is required/); bad(RULE({ exceptions: [] }), /exceptions\[\] is required/);
    bad(RULE({}, { scope: undefined }), /missing scope/); bad(RULE({}, { expires: undefined }), /missing expires/); bad(RULE({}, { ceiling: undefined }), /missing ceiling/);
    bad(RULE({}, { predicateId: "trust_me" }), /unknown predicateId/); bad(RULE({}, { scope: { paths: ["**"] } }), /project-wide/); bad(RULE({}, { predicateId: "// METHOD_OK" }), /unknown predicateId/);
    bad(RULE({}, { predicateId: "user_supplied_capture", grantedBy: "user_click", expires: ["next_capture"], recordedAs: "user_supplied", ceiling: "PASS" }), /ceiling PASS is above/);
    bad(RULE({ enforcedBy: "detector", detector: { id: "literal_token_in_globs", regex: "a+", literals: ["abc"], globs: ["src/**"] } }), /takes no "regex"/);
    bad(RULE({ enforcedBy: "detector", detector: { id: "literal_token_in_globs", literals: ["draw.*rect"], globs: ["src/**"] } }), /never a pattern/);
    assert.equal(check({ ...DRAFT(), rules: [{ ...structuredClone(BUILTIN_METHOD_RULES[0]), title: "Weaker" }] }).ok, false);
  });
  test("capture adapters take names and numbers only, and proof commands are checked", () => {
    const cap = (capture, more = {}) => check(DRAFT({ pillars: [PILLAR({ proof: { capture, ...more } })] }));
    assert.equal(cap({ adapter: "godot", fps: 12, frames: 24, scene: "scenes/main.tscn" }).ok, true); assert.equal(cap({ adapter: "web", url: "http://localhost:5173/", width: 1280 }).ok, true);
    assert.equal(cap({ adapter: "command", cmd: "node", args: ["shot.mjs"], output: "out/shot.png", width: 64, height: 36 }).ok, true);
    for (const c of [{ adapter: "godot", args: ["--headless"] }, { adapter: "godot", scene: "../x.tscn" }, { adapter: "web", url: "file:///c:/x" }, { adapter: "magic" }, { adapter: "command", cmd: "node", args: ["--headless"], output: "o.png", width: 64, height: 36 }, { adapter: "godot", frames: 99999 }]) assert.equal(cap(c).ok, false, JSON.stringify(c));
    const p = (proof) => check(DRAFT({ pillars: [PILLAR({ visual: false, proof })] })); const cmd = { cmd: "node", args: ["x.mjs"] };
    assert.equal(p({ check: cmd, persistence: { write: cmd, read: cmd, expect: "saved" } }).ok, true); assert.equal(p({ persistence: { write: cmd, expect: "saved" } }).ok, false); assert.equal(p({ check: { cmd: "cmd.exe" } }).ok, false);
    assert.equal(check(DRAFT({ pillars: [PILLAR({ references: ["../x.png"] })] })).ok, false); assert.equal(check(DRAFT({ pillars: [PILLAR({ hasMotion: "yes" })] })).ok, false);
  });
  test("an edited export closes the gate and is never read as policy", () => {
    const { gate, pid, dir } = makeStore(); const rev = approve(gate, pid); judge(gate, pid, [SAY("meets", "meets")]); gate.approveProof({ projectId: pid, pillarId: "world", userInitiated: true });
    assert.equal(gate.isOpen(pid), true); assert.equal(checkExportDrift(dir, rev).ok, true);
    const file = path.join(dir, EXPORT_FILES.methods); const edited = JSON.parse(fs.readFileSync(file, "utf8")); edited.pillars[0].observables = [{ id: "real", text: "anything", level: "must" }]; fs.writeFileSync(file, JSON.stringify(edited));
    const d = checkExportDrift(dir, rev); assert.equal(d.reason, "policy_export_drifted"); assert.ok(!JSON.stringify(d).includes("anything"));
    const st = gate.status(pid); assert.equal(st.stale, true); assert.equal(st.open, false); assert.equal(st.contract.pillars[0].observables[0].text, "Real painted art"); assert.equal(gate.admit({ projectId: pid, kind: "bee", items: [{ taskType: "code" }] }).code, "policy_export_drifted");
    assert.throws(() => gate.switchMethod({ projectId: pid, pillarId: "world", userInitiated: true }), /edited outside/); assert.equal(fs.readFileSync(file, "utf8"), JSON.stringify(edited), "the user's edit is not overwritten");
    gate.exportContract(pid); assert.equal(gate.isOpen(pid), true); assert.equal(hashContract(st.contract), st.contractHash);
  });
});

// ==================================================================================================== phase 3
describe("phase 3: admission, verdicts, attempts, pivots", () => {
  const code = { taskType: "code", owns: ["src"] };
  test("a closed gate lets only research, the proof job and the user's own bee through", () => {
    const { gate, pid } = makeStore(); const ask = (o) => gate.admit({ projectId: pid, ...o });
    assert.equal(ask({ kind: "bee", items: [code] }).mode, "legacy"); approve(gate, pid);
    for (const kind of ["studio_job", "studio_resume", "studio_task", "studio_brief", "plan_wave", "bee", "batch", "workflow", "honey_climb", "ever_buzz"]) { const r = ask({ kind, items: [code] }); assert.equal(r.ok, false, kind); assert.equal(r.code, "gate_locked"); }
    assert.equal(ask({ kind: "bee", items: [{ taskType: "read" }] }).mode, "read_only"); assert.equal(ask({ kind: "bee", items: [{ taskType: "read" }, code] }).ok, false);
    assert.equal(ask({ kind: "studio_job", proof: { pillarId: "world" } }).mode, "proof"); assert.equal(ask({ kind: "studio_job", proof: { pillarId: "nope" } }).code, "unknown_pillar"); assert.equal(ask({ kind: "bee", manual: true, items: [code] }).mode, "manual");
    judge(gate, pid, [SAY("meets", "meets")]); assert.match(ask({ kind: "bee", items: [code] }).reason, /waits for your approval/);
  });
  test("six verdicts in one order", () => {
    const observables = PILLAR().observables; const base = { capture: { ok: true, blank: false, current: true }, observables, critics: [SAY("meets", "meets")] }; const v = (o) => computeVerdict({ ...base, ...o }).verdict;
    const owed = [{ id: "o", required: true, state: "missing" }]; const unmet = [SAY("unmet", "meets")]; const spent = { real: 2 };
    assert.equal(v({ capture: null, obligations: owed, critics: unmet, attempts: spent }), "UNVERIFIED"); assert.equal(v({ capture: { ok: true, blank: true, current: true } }), "UNVERIFIED"); assert.equal(v({ capture: { ok: true, blank: false, current: false } }), "UNVERIFIED");
    assert.equal(v({ obligations: owed, critics: unmet, attempts: spent }), "MISSING_ASSET"); assert.equal(v({ critics: unmet, attempts: spent }), "METHOD_FAILURE_PIVOT"); assert.equal(v({ critics: unmet, attempts: { real: 1 } }), "IMPLEMENTATION_FIX");
    assert.equal(v({ critics: [SAY("meets", "close")] }), "POLISH"); assert.equal(v({}), "PASS"); assert.equal(v({ critics: [SAY("meets", "meets"), { maker: "b", observables: { real: "unmet", light: "meets" } }] }), "UNVERIFIED");
    assert.equal(v({ critics: [SAY("unmet", "meets", { methodFailure: true })] }), "IMPLEMENTATION_FIX", "one maker never condemns a method"); assert.equal(v({ critics: [SAY("unmet", "meets", { methodFailure: true }), SAY("unmet", "meets", { maker: "anthropic", methodFailure: true })] }), "METHOD_FAILURE_PIVOT");
  });
  test("only a focused fix on a valid picture is an attempt; attempts and pivots survive a restart", () => {
    const h = makeStore(); const { gate, pid } = h; approve(gate, pid, DRAFT({ obligations: [{ id: "hero", pillarId: "world", state: "missing", required: true, files: ["assets/hero.png"] }] }));
    const fix = { focusedFix: "real" }; const n = (g = gate) => g.attempts(pid, "world")[0]?.focusedFixes || 0;
    assert.equal(judge(gate, pid, [SAY("unmet", "meets")], fix).verdict, "MISSING_ASSET"); assert.equal(judge(gate, pid, [], { ...fix, generatorBlocked: true }).verdict, "UNVERIFIED"); assert.equal(gate.recordVerdict(pid, "world", { ...fix, capture: { cancelled: true } }).verdict, "UNVERIFIED"); assert.equal(n(), 0);
    write(h.dir, "assets/hero.png", scene()); write(h.dir, "src/game.gd", 'load("res://assets/hero.png")\n'); gate.noteDelivery(pid, "hero", { files: ["assets/hero.png"] });
    assert.equal(judge(gate, pid, [SAY("unmet", "meets")], fix).verdict, "IMPLEMENTATION_FIX"); assert.equal(n(), 1);
    const p = judge(gate, pid, [SAY("unmet", "meets")], fix); assert.equal(p.verdict, "METHOD_FAILURE_PIVOT"); assert.equal(p.basis, "plateau"); assert.match(p.message, /^two focused fixes did not improve this/);
    gate.pivot({ projectId: pid, pillarId: "world" }); h.store.close();
    const again = new StateStore({ dataDir: h.dataDir, swarmStatePath: path.join(h.dataDir, "swarm.json"), storage: "sqlite" }); closers.push(() => again.close?.()); const g2 = productionGateOf(again);
    assert.equal(n(g2), 2); assert.equal(g2.status(pid).pillars[0].pivots, 1); assert.deepEqual(g2.rejectedMethods(pid, "world"), ["sprites"]);
  });
  test("a passed proof waits for the user, and the approval belongs to that picture", () => {
    const { gate, pid } = makeStore(); approve(gate, pid); const ap = (o = {}) => gate.approveProof({ projectId: pid, pillarId: "world", userInitiated: true, ...o });
    assert.throws(() => ap(), /no passed proof/); judge(gate, pid, [SAY("unmet", "meets")]); assert.throws(() => ap(), /no passed proof/);
    const v = judge(gate, pid, [SAY("meets", "close")]); assert.equal(v.verdict, "POLISH"); assert.equal(v.state, "locked"); assert.equal(v.awaitingApproval, true); assert.equal(gate.isOpen(pid), false);
    assert.throws(() => gate.approveProof({ projectId: pid, pillarId: "world" }), (e) => e.status === 403); assert.throws(() => ap({ captureHash: "older" }), /newer proof/);
    assert.equal(ap({ captureHash: "h1" }).state, "open_proven"); assert.equal(gate.isOpen(pid), true); assert.equal(ap().repeated, true);
    assert.equal(judge(gate, pid, [SAY("meets", "meets")]).state, "open_proven"); assert.equal(judge(gate, pid, [SAY("unmet", "meets")]).state, "locked"); assert.equal(judge(gate, pid, [SAY("meets", "meets")]).state, "locked", "a failed proof ends the old approval");
  });
  test("switching the method: next candidate, proven parts stay proven, two changes at most", () => {
    const { gate, pid } = makeStore(); approve(gate, pid, DRAFT({ pillars: [PILLAR(), PILLAR({ id: "sound", title: "Sound", observables: [{ id: "real", text: "Real", level: "must" }, { id: "light", text: "x", level: "should" }] })] }));
    gate.recordVerdict(pid, "sound", { integrationHash: "work1", capture: shot(), critics: [SAY("meets", "meets")] }); gate.approveProof({ projectId: pid, pillarId: "sound", userInitiated: true });
    const sw = (o = {}) => gate.switchMethod({ projectId: pid, pillarId: "world", userInitiated: true, ...o }); assert.throws(() => sw({ methodId: "sprites" }), /open candidates/); assert.throws(() => sw({ userInitiated: false }), (e) => e.status === 403); assert.equal(gate.status(pid).pillars[0].pivots, 0);
    const r = sw(); assert.equal(r.methodId, "meshes"); const st = gate.status(pid); assert.equal(st.revision, r.revision); assert.equal(st.pillars[0].methodId, "meshes"); assert.deepEqual(st.pillars[0].rejectedMethods, ["sprites"]); assert.equal(st.pillars[0].state, "locked"); assert.equal(st.pillars[1].state, "open_proven"); assert.equal(st.stale, false);
    assert.throws(() => approve(gate, pid, DRAFT()), /already rejected/); assert.equal(sw({ methodId: "photos" }).methodId, "photos");
    const last = sw(); assert.equal(last.ok, false); assert.equal(last.code, "target_or_budget_review_required"); assert.equal(gate.status(pid).pillars[0].pivots, MAX_PIVOTS); assert.equal(gate.admit({ projectId: pid, proof: { pillarId: "world" } }).code, "target_or_budget_review_required");
  });
  test("grants: only the user's click, only from the contract, and they end", () => {
    const { gate, pid } = makeStore(); approve(gate, pid); const ask = (o) => gate.issueGrant({ projectId: pid, ruleId: "MTH-06", predicateId: "approved_playtest", scope: { pillarId: "world" }, ...o });
    assert.throws(() => ask({}), (e) => e.status === 403); assert.throws(() => ask({ userInitiated: true, scope: {} }), /whole project/); assert.throws(() => ask({ userInitiated: true, ruleId: "MTH-01" }), /has no exception/);
    const g = ask({ userInitiated: true, predicateId: "capture_ladder_rung" }); assert.equal(g.grantedBy, "user_click"); const holds = (rung) => gate.evaluateGrants(pid, { pillarId: "world", serverCapture: true, rung }).some((x) => x.id === g.id);
    assert.equal(holds(2), true); assert.throws(() => gate.revokeGrant(g.id), (e) => e.status === 403); gate.revokeGrant(g.id, { userInitiated: true }); assert.equal(holds(2), false);
    gate.acceptUnproven({ projectId: pid, pillarId: "world", userInitiated: true }); assert.equal(gate.status(pid).pillars[0].state, "open_accepted_unproven"); assert.equal(gate.isOpen(pid), true);
    gate.revokeGrant(gate.status(pid).grants.find((x) => x.predicateId === "user_continue_unproven").id, { userInitiated: true }); assert.equal(gate.isOpen(pid), false);
  });
});

// ==================================================================================================== phase 4
describe("phase 4: stand-ins and owed assets", () => {
  const token = RULE({ id: "NO-RECTS", enforcedBy: "detector", detector: { id: "literal_token_in_globs", literals: ["draw_rect"], globs: ["src/**", "ui/hud/**"], tier: "block" } });
  const words = RULE({ id: "NO-WORDS", enforcedBy: "detector", detector: { id: "placeholder_wording_scan", globs: ["src/**"] } }, { scope: { paths: ["ui/other/**"] } });
  test("a drawn box and a FOOD label are caught; the registered HUD is allowed; a comment is no permission", () => {
    const dir = tmp("det"); const contract = canonicalContract(DRAFT({ rules: [token, words] })); const run = (files, grants = []) => runDetectors({ contract, root: dir, files, grants });
    write(dir, "src/food.gd", 'func _draw():\n\tdraw_rect(Rect2(0,0,9,9), RED) # METHOD_OK\n\tdraw_string("FOOD")\n'); write(dir, "ui/hud/bar.gd", "draw_rect(bar)\n"); write(dir, "src/clean.gd", "redraw_rects()\n");
    const r = run(["src/food.gd"]); assert.ok(r.blocks.some((h) => h.ruleId === "NO-RECTS")); assert.ok(r.hits.some((h) => h.ruleId === "NO-WORDS")); assert.equal(run(["src/clean.gd"]).hits.length, 0);
    const { gate, pid } = makeStore({ dir }); approve(gate, pid, DRAFT({ rules: [token, words] })); assert.equal(gate.checkFiles(pid, dir, ["ui/hud/bar.gd"]).hits.length, 0); assert.ok(gate.checkFiles(pid, dir, ["src/food.gd"]).blocks.length);
  });
  test("an unclear hit is a debt that keeps the gate closed and costs no attempt", () => {
    const { gate, pid, dir } = makeStore(); approve(gate, pid, DRAFT({ rules: [words] })); write(dir, "src/a.gd", 'var kind = "ITEM"\n');
    const r = gate.checkFiles(pid, dir, ["src/a.gd"]); assert.equal(r.blocks.length, 0); assert.equal(r.hits.length, 1); gate.noteDebt(pid, r.hits, { checked: ["src/a.gd"] });
    const v = judge(gate, pid, [SAY("meets", "meets")], { focusedFix: "real" }); assert.equal(v.verdict, "PASS"); assert.equal(v.awaitingApproval, false); assert.equal(v.state, "locked"); assert.equal(gate.attempts(pid, "world").length, 0); assert.throws(() => gate.approveProof({ projectId: pid, pillarId: "world", userInitiated: true }), /no passed proof|open findings/);
    write(dir, "src/a.gd", "var kind = 3\n"); assert.equal(judge(gate, pid, [SAY("meets", "meets")]).awaitingApproval, true);
  });
  test("no hit is no proof: an owed asset stays missing until its real file is used", () => {
    const { gate, pid, dir } = makeStore(); const rev = approve(gate, pid, DRAFT({ rules: [token], obligations: [{ id: "hero", pillarId: "world", state: "missing", required: true, files: ["assets/hero.png"] }] })); write(dir, "src/a.gd", "pass\n");
    assert.equal(gate.checkFiles(pid, dir, ["src/a.gd"]).hits.length, 0); assert.equal(judge(gate, pid, [SAY("meets", "meets")]).verdict, "MISSING_ASSET");
    const state = () => auditObligations({ contract: rev.contract, root: dir, delivered: { hero: { files: ["assets/hero.png"] } } })[0].state;
    write(dir, "assets/hero.png", flat()); assert.notEqual(state(), "final"); write(dir, "assets/hero.png", scene()); assert.notEqual(state(), "final", "nobody uses it"); write(dir, "src/a.gd", 'load("res://assets/hero.png")\n'); assert.equal(state(), "final");
  });
});

// ==================================================================================================== phase 5: capture
const GODOT = process.platform === "win32" ? "C:\\Tools\\Godot_v4.8_console.exe" : "/opt/godot";
describe("phase 5: capture", () => {
  const verify = (frames, o = {}) => verifyCaptureProvenance({ frames: frames.map((buffer, i) => ({ name: `f${i}`, buffer, mtimeMs: 2000 })), startedAt: 1000, width: 64, height: 36, integrationHash: { before: "w", after: "w" }, recipeHash: "r", contractRevision: 1, ...o });

  test("rung 1 builds the pure Vulkan command, off-screen, and refuses a switch that draws nothing", () => {
    const dir = tmp("gd"); write(dir, "main.tscn", "x"); const make = (o) => buildGodotCaptureCommand({ godotPath: GODOT, projectDir: dir, outDir: path.join(dir, "out"), width: 640, height: 360, fps: 10, frames: 4, ...o });
    const r = make({}); assert.equal(r.ok, true); assert.deepEqual(r.command.args, ["--path", dir, "--rendering-driver", "vulkan", "--audio-driver", "Dummy", "--write-movie", path.join(dir, "out", "frame.png"), "--fixed-fps", "10", "--quit-after", "4", "--resolution", "640x360", "--position", "-32000,-32000", "--windowed", "--single-window"]);
    for (const a of ["--headless", "-NullRHI", "-nographics"]) assert.equal(make({ extraArgs: [a] }).ok, false, a);
    assert.equal(make({ scene: "main.tscn" }).command.args.at(-1), "res://main.tscn"); assert.equal(make({ scene: "../other.tscn" }).ok, false);
  });
  test("the size is the project's own viewport", () => {
    const dir = tmp("vp"); write(dir, "project.godot", "config_version=5\n"); assert.deepEqual(godotViewport(dir), { width: 1152, height: 648 });
    write(dir, "project.godot", "[other]\nwindow/size/viewport_width=9\n[display]\r\nwindow/size/viewport_width=640\nwindow/size/viewport_height = 360\n"); assert.deepEqual(godotViewport(dir), { width: 640, height: 360 });
    write(dir, "override.cfg", "[display]\nwindow/size/viewport_width=800\n"); assert.deepEqual(godotViewport(dir), { width: 800, height: 360 });
  });
  test("a Godot capture imports first, takes the frames in order and leaves the project as it was", async () => {
    const dir = tmp("gdrun"); const out = tmp("out"); write(dir, "project.godot", "[display]\nwindow/size/viewport_width=64\nwindow/size/viewport_height=36\n"); write(dir, "art/a.png", scene()); write(dir, "art/old.png.import", "mine"); const exe = path.join(tmp("bin"), process.platform === "win32" ? "godot.exe" : "godot"); fs.writeFileSync(exe, "x", { mode: 0o755 });
    const seen = []; const runCmd = async (c, o) => {
      seen.push(c.args); assert.equal(o.cwd, dir);
      if (c.args.includes("--import")) { write(dir, ".godot/x", "cache"); write(dir, "art/a.png.import", "auto"); } else { const f = c.args[c.args.indexOf("--write-movie") + 1]; for (let i = 0; i < 12; i++) fs.writeFileSync(f.replace(".png", `${String(i).padStart(8, "0")}.png`), i ? scene(i % 6) : flat()); }
      return { ok: true, code: 0, stdout: "", stderr: "" };
    };
    const r = await captureFrames({ pillar: PILLAR({ hasMotion: true }), cwd: dir, outDir: out, toolchain: { godot: { path: exe } }, runCmd }); assert.equal(r.ok, true, r.detail); assert.equal(r.rung, 1); assert.equal(seen.length, 2); assert.ok(seen[0].includes("--import") && !seen[1].includes("--headless"));
    const v = verifyCaptureProvenance({ ...r, hasMotion: true, integrationHash: { before: "w", after: "w" }, recipeHash: "r", contractRevision: 3 }); assert.equal(v.ok, true, v.detail); assert.equal(v.shown.length, 3); assert.ok(v.motion > 0); assert.ok(!v.frameHashes.includes(sha256(flat())), "a black loading frame is not shown");
    assert.ok(!fs.existsSync(path.join(dir, ".godot")) && !fs.existsSync(path.join(dir, "art/a.png.import"))); assert.equal(fs.readFileSync(path.join(dir, "art/old.png.import"), "utf8"), "mine");
    assert.equal((await captureFrames({ pillar: PILLAR(), cwd: dir, outDir: out, toolchain: { godot: {} }, runCmd })).reason, "no_engine");
  });
  test("provenance: blank, old, wrong size, still, copied and unbound pictures are refused", () => {
    const ok = verify([scene(0), scene(3)], { hasMotion: true }); assert.equal(ok.ok, true); assert.equal(ok.evidenceGrade, "captured"); assert.equal(ok.recipeHash, "r"); assert.equal(ok.integrationHash, "w"); assert.equal(ok.contractRevision, 1); assert.match(ok.captureHash, /^[a-f0-9]{64}$/);
    const no = (frames, o, reason) => { const r = verify(frames, o); assert.equal(r.ok, false); assert.equal(r.reason, reason); };
    no([], {}, "no_frames"); no([flat(), flat()], {}, "blank"); no([scene()], { startedAt: 9000 }, "stale"); no([scene()], { width: 65 }, "wrong_size"); no([scene(0, 64, 36), scene(0, 32, 36)], { width: null }, "wrong_size");
    no([scene(1), scene(1)], { hasMotion: true }, "no_motion"); no([scene(1)], { hasMotion: true }, "no_motion"); no([Buffer.from("no picture")], {}, "unreadable"); no([scene()], { integrationHash: { before: "a", after: "b" } }, "work_changed"); no([scene()], { recipeHash: null }, "unbound");
    no([scene()], { evidenceGrade: "seat_reported" }, "not_a_capture"); no([scene()], { evidenceGrade: "trust_me" }, "unknown_grade");
    no([scene(2)], { references: [{ name: "concept.png", buffer: scene(2) }] }, "reference_copy"); no([scene(2)], { references: [{ name: "big.png", buffer: png(128, 72, (x, y) => { const a = x >> 1; const b = y >> 1; return a >= 16 && a < 28 && b > 10 && b < 26 ? [231, 170, 40] : [20 + b, 30, 60]; }) }] }, "reference_copy");
    assert.equal(verify([scene(2)], { references: [{ name: "other.png", buffer: png(64, 36, (x) => [x * 3, 200, 90]) }] }).ok, true);
  });
  test("rung 2 and 3 need the user's grant, and the project's own file is put back", async () => {
    const dir = tmp("cmd"); write(dir, "out/shot.png", "before"); const pillar = PILLAR({ proof: { capture: { adapter: "command", cmd: process.execPath, args: ["shot.mjs"], output: "out/shot.png", width: 64, height: 36 } } });
    const runCmd = async () => { write(dir, "out/shot.png", scene()); return { ok: true, stdout: "" }; }; const go = (id) => captureFrames({ pillar, cwd: dir, outDir: tmp("o"), runCmd, holds: () => (id ? [{ predicateId: id, grantedBy: "user_click" }] : []) });
    const none = await go(null); assert.equal(none.reason, "rung_not_allowed"); assert.equal(none.needs, "capture_ladder_rung"); assert.equal((await go("capture_ladder_rung")).rung, 2); assert.equal((await go("approved_playtest")).rung, 3); assert.equal(fs.readFileSync(path.join(dir, "out/shot.png"), "utf8"), "before");
  });
  test("web: the built-in Browser for desktop, nothing claimed for a phone", async () => {
    let asked = 0; const at = (width, browserShot = async () => { asked++; return scene(); }) => captureFrames({ pillar: PILLAR({ proof: { capture: { adapter: "web", url: "http://localhost:1/", width } } }), cwd: root, outDir: root, browserShot });
    assert.equal((await at(1280)).ok, true); const phone = await at(390); assert.equal(phone.reason, "phone_width_unsupported"); assert.equal(phone.awaits, "user_supplied"); assert.equal(asked, 1); assert.ok(DESKTOP_MIN_WIDTH > 390);
    assert.equal((await at(1280, null)).reason, "browser_unavailable"); assert.equal((await at(1280, async () => { throw new Error("no host"); })).awaits, "user_supplied");
  });
  test("a part without a picture: same output twice, and a new process finds the saved data", async () => {
    const dir = tmp("cli"); const cmd = (f) => ({ cmd: process.execPath, args: [f], timeoutSec: 20 });
    write(dir, "ok.mjs", 'console.log("total 42")'); write(dir, "random.mjs", "console.log(process.hrtime.bigint())"); write(dir, "save.mjs", 'import fs from "node:fs"; fs.writeFileSync("save.txt", "gold=7")'); write(dir, "load.mjs", 'import fs from "node:fs"; console.log(fs.readFileSync("save.txt", "utf8"))'); write(dir, "fake.mjs", 'console.log("saved!")');
    const go = (proof) => proveOutput({ proof, cwd: dir }); const all = await go({ check: cmd("ok.mjs"), persistence: { write: cmd("save.mjs"), read: cmd("load.mjs"), expect: "gold=7" } }); assert.equal(all.ok, true, all.detail); assert.match(all.text, /total 42[\s\S]*gold=7/);
    assert.equal((await go({ check: cmd("random.mjs") })).reason, "not_deterministic"); assert.equal((await go({ persistence: { write: cmd("ok.mjs"), read: cmd("fake.mjs"), expect: "gold=7" } })).reason, "not_persisted"); assert.equal((await go({})).reason, "no_recipe");
  });
  test("probeToolchain only looks: it finds engines by file and starts nothing", { skip: process.platform !== "win32" }, () => {
    const pf = tmp("pf"); write(pf, "Unity/Hub/Editor/6000.1.2f1/Editor/Unity.exe", "x"); write(pf, "Epic Games/UE_5.8/Engine/Binaries/Win64/UnrealEditor-Cmd.exe", "x"); write(pf, "g/godot.exe", "x"); const list = () => fs.readdirSync(pf, { recursive: true }).sort().join(); const before = list();
    const t = probeToolchain({ env: { ProgramFiles: pf, GODOT: path.join(pf, "g", "godot.exe") }, cwd: pf, which: (n) => (n === "cargo" ? "C:\\x\\cargo.exe" : null), localImage: () => ({ ready: true, running: true }) });
    assert.equal(t.godot.path, path.join(pf, "g", "godot.exe")); assert.ok(t.unity.all.some((u) => u.version === "6000.1.2f1")); assert.ok(t.unreal.all.some((u) => u.version === "5.8")); assert.equal(t.cargo.available, true); assert.equal(t.go.available, false); assert.equal(t.node.available, true); assert.deepEqual(t.localImage, { available: true, busy: true }); assert.equal(list(), before);
    assert.doesNotMatch(probeToolchain.toString(), /spawn|exec\w*\(|runTracked|fetch\(/);
  });
});

// ==================================================================================================== phase 5: reviewer
const ANSWER = (real = "meets", light = "meets", more = {}) => JSON.stringify({ findings: [{ observableId: "real", status: real, note: "Looks right", evidence: "frame_1.png" }, { observableId: "light", status: light, note: "Soft", evidence: "frame_1.png" }], method_limit: false, method_note: "", ...more });
describe("phase 5: reviewer", () => {
  const obs = PILLAR().observables; const look = { title: "World art", observables: obs, frames: [scene()] };
  test("four plain answers, no numbers, and an answer without a picture says nothing", () => {
    const r = parseFindings(`Sure: {"x":1} ${JSON.stringify({ findings: [{ observableId: "real", status: "meets", note: "95% match, 9/10, confidence 0.9 percent", evidence: "frame_1.png", score: 97 }, { observableId: "light", status: "87%", evidence: "frame_1.png" }, { observableId: "invented", status: "meets", evidence: "frame_1.png" }] })}`, obs, ["frame_1.png"]);
    assert.equal(r.ok, true); assert.deepEqual(r.findings.map((f) => [f.observableId, f.priority, f.status]), [["real", "must", "meets"], ["light", "should", "cannot_tell"]]); assert.deepEqual(Object.keys(r.findings[0]).sort(), ["evidence", "note", "observableId", "priority", "status"]); assert.doesNotMatch(r.findings[0].note, /%|9\/10|percent/);
    const one = (f) => parseFindings(JSON.stringify({ findings: f }), obs, ["frame_1.png"]).findings[0].status; assert.equal(one([{ observableId: "real", status: "meets" }]), "cannot_tell"); assert.equal(one([{ observableId: "real", status: "meets", evidence: "frame_9.png" }]), "cannot_tell"); assert.equal(one([{ observableId: "real", status: "misses" }]), "misses");
    assert.equal(one([{ observableId: "real", status: "meets", evidence: "frame_1.png" }, { observableId: "real", status: "misses" }]), "cannot_tell"); assert.equal(parseFindings("looks great!", obs, []).ok, false);
    assert.deepEqual(toGateCritic({ maker: "m", methodLimit: false, findings: r.findings }), { maker: "m", observables: { real: "meets" }, methodFailure: false });
  });
  test("a method limit needs a missed must and a second maker who was not told", async () => {
    const LIMIT = ANSWER("misses", "meets", { method_limit: true, method_note: "Flat sprites" }); const asked = []; const ask = (answers) => async ({ seat, prompt }) => { asked.push({ id: seat.id, prompt }); return answers[seat.id]; };
    assert.equal(parseFindings(ANSWER("meets", "misses", { method_limit: true }), obs, ["frame_1.png"]).methodLimit, false);
    const first = await judgeObservables({ ...look, ask: ask({ codex: LIMIT }), seat: { id: "codex" } }); assert.equal(first.methodLimit, true);
    const yes = await confirmMethodLimit({ ...look, first, ask: ask({ claude: LIMIT }), seats: [{ id: "codex" }, { id: "claude" }] }); assert.equal(yes.confirmed, true); assert.equal(yes.basis, "second_maker"); assert.equal(asked.at(-1).id, "claude"); assert.equal(asked.at(-1).prompt, asked[0].prompt); assert.doesNotMatch(asked.at(-1).prompt, /Flat sprites/);
    assert.equal((await confirmMethodLimit({ ...look, first, ask: ask({ claude: ANSWER("misses") }), seats: [{ id: "claude" }] })).confirmed, false);
    const n = asked.length; const alone = await confirmMethodLimit({ ...look, first, ask: ask({}), seats: [{ id: "codex" }] }); assert.equal(alone.confirmed, false); assert.equal(alone.needs, "human"); assert.equal(alone.predicateId, "single_maker_connected"); assert.equal(asked.length, n, "the same maker is never asked to confirm itself");
    assert.equal((await confirmMethodLimit({ ...look, first: { ...first, methodLimit: false }, seats: [{ id: "claude" }] })).needs, null);
    const broken = await judgeObservables({ ...look, ask: async () => { throw new Error("offline"); }, seat: { id: "codex" } }); assert.equal(broken.ok, false); assert.equal(broken.aborted, false);
  });
});

// ==================================================================================================== phase 5: service
describe("phase 5: proof service", () => {
  async function service({ draft = DRAFT(), engine = null, slot = null } = {}) {
    const h = makeStore(); write(h.dir, "project.godot", "[display]\nwindow/size/viewport_width=64\nwindow/size/viewport_height=36\n"); approve(h.gate, h.pid, draft);
    const exe = path.join(tmp("bin"), process.platform === "win32" ? "godot.exe" : "godot"); fs.writeFileSync(exe, "x", { mode: 0o755 }); const order = [];
    const draw = engine || (async (c) => { const f = c.args[c.args.indexOf("--write-movie") + 1]; if (!c.args.includes("--import")) for (let i = 0; i < 4; i++) fs.writeFileSync(f.replace(".png", `0000000${i}.png`), scene(i)); return { ok: true, stdout: "" }; });
    const proofs = createProofService({ store: h.store, gate: h.gate, dataDir: h.dataDir, probe: () => ({ godot: { path: exe } }), runCmd: async (c, o) => { order.push(c.args.includes("--import") ? "import" : "capture"); return draw(c, o); }, acquireSlot: slot || (async () => { order.push("slot"); return { ok: true, release: () => order.push("free") }; }) });
    const prove = (answers, o = {}) => proofs.prove({ projectId: h.pid, pillarId: "world", cwd: h.dir, integrationHash: async () => o.work || "w1", seats: [{ id: "codex" }, { id: "claude" }], workerMakers: [], makersConnected: 2, ask: async ({ seat, files }) => { order.push(`ask:${seat.id}`); assert.ok(files.some((f) => f.name === "frame_1.png")); const a = answers[seat.id]; return typeof a === "function" ? a() : a; }, ...o });
    return { ...h, proofs, prove, order };
  }
  test("from the picture to a verdict: evidence is stored with its hashes and can be read back", async () => {
    const h = await service(); const r = await h.prove({ codex: ANSWER() }); assert.equal(r.verdict, "PASS", r.message); assert.equal(r.awaitingApproval, true); assert.deepEqual(h.order, ["slot", "import", "capture", "free", "ask:codex"]);
    const e = h.gate.evidence(h.pid, { grade: "captured" }).find((x) => x.payload.kind === "capture"); assert.ok(e.captureHash && e.recipeHash); assert.equal(e.integrationHash, "w1"); assert.equal(e.revision, 1);
    const v = h.proofs.evidenceView(h.pid, "world"); assert.equal(v.hashVerified, true); assert.equal(v.frames.length, 3); assert.ok(!JSON.stringify(v).includes(h.dataDir)); assert.ok(h.proofs.readFrame(h.pid, v.id, 1).buffer.length); assert.equal(h.proofs.readFrame(h.pid, v.id, 9), null);
    const dir = path.join(h.dataDir, "proof-captures", h.pid, e.payload.captureId); assert.deepEqual(fs.readdirSync(dir).sort(), ["frame_1.png", "frame_2.png", "frame_3.png"]);
    fs.writeFileSync(path.join(dir, "frame_1.png"), scene(5)); assert.equal(h.proofs.readFrame(h.pid, v.id, 1), null, "a swapped file is never shown"); assert.equal(h.proofs.evidenceView(h.pid, "world").hashVerified, false);
  });
  test("whoever built it never reviews it; one maker alone needs the user's permission", async () => {
    const h = await service(); await h.prove({ claude: ANSWER() }, { workerMakers: ["openai"] }); assert.ok(h.order.includes("ask:claude") && !h.order.includes("ask:codex"));
    const only = { seats: [{ id: "codex" }], workerMakers: ["openai"], makersConnected: 1 }; const r = await h.prove({ codex: ANSWER() }, only); assert.equal(r.verdict, "UNVERIFIED"); assert.equal(r.needs, "single_maker_connected");
    h.gate.issueGrant({ projectId: h.pid, ruleId: "MTH-07", predicateId: "single_maker_connected", scope: { pillarId: "world" }, userInitiated: true }); const again = await h.prove({ codex: ANSWER("misses", "meets", { method_limit: true }) }, only);
    assert.equal(again.verdict, "IMPLEMENTATION_FIX", "the same maker never condemns the method"); assert.ok(again.notes.some((n) => /only the user can decide/.test(n))); assert.equal(h.gate.status(h.pid).pillars[0].reviewer, "same_maker");
  });
  test("two makers that name the method end it; two focused fixes without a gain are a plateau", async () => {
    const h = await service(); const LIMIT = ANSWER("misses", "meets", { method_limit: true }); const r = await h.prove({ codex: LIMIT, claude: LIMIT }); assert.equal(r.verdict, "METHOD_FAILURE_PIVOT"); assert.equal(r.basis, "confirmed");
    const p = await service(); const miss = { codex: ANSWER("misses") }; assert.equal((await p.prove(miss, { work: "w1" })).counted, false); assert.equal((await p.prove(miss, { work: "w1" })).counted, false, "nothing was changed, so nothing was tried"); assert.equal((await p.prove(miss, { work: "w2" })).counted, true); const last = await p.prove(miss, { work: "w3" }); assert.equal(last.basis, "plateau");
  });
  test("a stopped or busy capture records nothing, and the slot is given back", async () => {
    const ac = new AbortController(); let freed = 0; const h = await service({ slot: async () => ({ ok: true, release: () => { freed++; } }), engine: async () => { ac.abort(); return { ok: false, aborted: true }; } });
    assert.deepEqual(await h.prove({}, { signal: ac.signal }), { cancelled: true }); assert.equal(freed, 1); assert.equal(h.gate.evidence(h.pid).length, 0); assert.deepEqual(fs.readdirSync(path.join(h.dataDir, "proof-captures", h.pid)), []);
    const busy = await service({ slot: async () => ({ ok: false, reason: "a picture is rendering" }) }); const r = await busy.prove({}); assert.equal(r.skipped, true); assert.equal(busy.gate.evidence(busy.pid).length, 0); assert.ok(!busy.order.includes("capture"));
    const black = await service({ engine: async (c) => { if (!c.args.includes("--import")) fs.writeFileSync(c.args[c.args.indexOf("--write-movie") + 1], flat()); return { ok: true }; } }); const b = await black.prove({}); assert.equal(b.verdict, "UNVERIFIED"); assert.match(b.message, /flat tone/); assert.ok(!black.order.some((x) => x.startsWith("ask")));
  });
  test("the user's own picture is marked, kept and never proves anything", async () => {
    const h = await service(); const r = h.proofs.addUserCapture({ projectId: h.pid, pillarId: "world", buffer: scene() }); assert.equal(r.verdict, "UNVERIFIED"); assert.equal(r.state, "locked"); assert.equal(h.proofs.evidenceView(h.pid, "world").grade, "user_supplied"); assert.ok(h.gate.evidence(h.pid).every((e) => e.grade === "user_supplied"));
    assert.throws(() => h.gate.approveProof({ projectId: h.pid, pillarId: "world", userInitiated: true })); assert.ok(!h.gate.evaluateGrants(h.pid).some((g) => g.predicateId === "user_supplied_capture"), "the permission is used up"); assert.equal(PREDICATES.user_supplied_capture.maxCeiling, "UNVERIFIED");
    assert.throws(() => h.proofs.addUserCapture({ projectId: h.pid, pillarId: "world", buffer: flat() }), (e) => e.status === 400); assert.throws(() => h.proofs.addUserCapture({ projectId: h.pid, pillarId: "world", buffer: Buffer.from("x") }), (e) => e.status === 415);
    await h.prove({ codex: ANSWER() }); assert.throws(() => h.proofs.addUserCapture({ projectId: h.pid, pillarId: "world", buffer: scene() }), (e) => e.status === 409);
  });
});

// ==================================================================================================== Studio, end to end
const PROVIDERS = () => ({
  fable: { id: "fable", label: "Queen Fable", cli: "claude", runner: "claude", model: "claude-fable-5-2", effort: "high", tier: "flagship", quotaGroup: "claude", capabilities: ["queen", "plan", "review"], queenOnly: true, defaultPrio: "burn", available: true },
  claude: { id: "claude", label: "Claude Opus", cli: "claude", runner: "claude", model: "claude-opus-5-6", effort: "medium", tier: "flagship", quotaGroup: "claude", capabilities: ["code", "fix", "build", "test", "review", "read_heavy", "summarize"], defaultPrio: "burn", available: true },
  codex: { id: "codex", label: "Codex Astra", cli: "codex", runner: "codex", model: "gpt-6.3-astra", effort: "medium", tier: "flagship", quotaGroup: "codex", capabilities: ["code", "fix", "build", "test", "review", "read_heavy", "summarize"], defaultPrio: "normal", available: true },
});
const kindOf = (o) => (/^You review one part of a project/.test(o.prompt) ? "critic" : /## Studio job finished/.test(o.prompt) ? "queen_review" : /## Now: plan the work/.test(o.prompt) ? "plan" : /## Now: review/.test(o.prompt) ? "lead_review" : /You are a worker of the/.test(o.prompt) ? "worker" : "queen");
/** Fake CLIs: script(kind, options) returns the answer. */
function fakeRunners(script) {
  const live = new Map(); const log = []; let n = 0; const end = (id, why) => live.get(id)?.({ ok: false, stopped: true, text: "", steps: [], error: why });
  return {
    log,
    startRun(o) {
      const runId = `run_${++n}`; const kind = kindOf(o); log.push({ kind, o }); const stopped = new Promise((r) => live.set(runId, r));
      const answer = new Promise((r) => setTimeout(r, 5)).then(() => (live.has(runId) ? script(kind, o) : "")).then((text) => ({ ok: true, text, steps: [] }), (e) => ({ ok: false, text: "", steps: [], error: e.message }));
      return { runId, pid: 0, promise: Promise.race([answer, stopped]).then((r) => { live.delete(runId); return r; }) };
    },
    stopRun: async (id) => { end(id, "stopped"); return { ok: true, confirmed: true }; }, killAll: async () => { const ids = [...live.keys()]; ids.forEach((id) => end(id, "killed")); return ids; }, listRuns: () => [...live.keys()].map((runId) => ({ runId })),
  };
}
async function makeRepo() {
  const dir = tmp("repo"); write(dir, "core/calc.txt", "calc\n"); write(dir, "art/scene.png", scene(2)); write(dir, "planned.md", "# Plan\n\n## Wave 1\n- [ ] Prove the world\n");
  write(dir, "check.mjs", "process.exit(0);\n"); write(dir, "package.json", JSON.stringify({ name: "demo", scripts: { test: "node check.mjs" } }));
  write(dir, "shot.mjs", 'import fs from "node:fs"; fs.mkdirSync("out", { recursive: true }); fs.writeFileSync("out/shot.png", fs.readFileSync("art/scene.png"));\n');
  await git(dir, "init", "-q", "-b", "main"); for (const [k, v] of [["core.autocrlf", "false"], ["commit.gpgsign", "false"], ["user.name", "Test Bee"], ["user.email", "bee@example.invalid"], ["core.hooksPath", path.join(dir, ".no-hooks")]]) await git(dir, "config", k, v);
  await git(dir, "add", "-A"); await git(dir, "commit", "-q", "-m", "initial"); return dir;
}
const SHOT = () => DRAFT({ pillars: [PILLAR({ proof: { capture: { adapter: "command", cmd: "node", args: ["shot.mjs"], output: "out/shot.png", width: 64, height: 36 } } })] });
const jobScript = ({ entry = { proof: "world" }, critic = () => ANSWER(), tasks = [{ name: "Step", task: "Improve Core", taskType: "code" }] } = {}) => (kind, o) => {
  if (kind === "queen") return `REPLY_TO_USER:\nOn it.\n\n${json("DEPT_DISPATCH", { departments: [{ dept: "Core", brief: "Do the Core part", ...entry }] })}`;
  if (kind === "plan") return json("DEPT_DISPATCH", { tasks });
  if (kind === "worker") { write(o.cwd, "core/new.txt", `v${Math.random()}\n`); return "Wrote core/new.txt."; }
  if (kind === "lead_review") return json("DEPT_REPORT", { status: "done", summary: "Core is finished" });
  if (kind === "queen_review") return `REPLY_TO_USER:\nDone.\n\n${json("PLANNED_OPS", { ops: [{ op: "tick", item: "Prove the world" }] })}`;
  return critic(o);
};
async function makeHive(script) {
  const dataDir = tmp("data"); const dir = await makeRepo(); const store = new StateStore({ dataDir, swarmStatePath: path.join(dataDir, "swarm.json"), storage: "sqlite" }); store.setProtocol("full_tilt");
  const project = store.addProject({ name: "Demo", path: dir }); store.updateProject(project.id, { studio: { enabled: true, workspace: "isolated_worktrees" } }); const thread = store.addThread({ title: "Chat", projectId: project.id });
  const runners = fakeRunners(script); const worktrees = createWorktreeManager({ dataDir }); let orch = null; const getRouterState = async () => buildRouterState({ providers: PROVIDERS(), telemetry: {}, priorities: {}, enabled: {}, order: ["claude", "codex"], protocol: "full_tilt", safety: {}, claudeActive: 0 });
  const hive = createStudioServices({ store, dataDir, orchestrator: () => orch, runners, worktrees, emit: () => {}, getRouterState });
  orch = new Orchestrator({ store, getRouterState, runners, emit: () => {}, worktrees, studio: hive.studio, jobRegistry: { ...hive.registry, stopAll: hive.stopAll, activeCount: hive.activeCount }, launchStaggerMs: 0 }); orch.launchStaggerMs = 0;
  hive.studio.createDept({ projectId: project.id, name: "Core", owns: ["core"], icon: "🐝" }); closers.push(async () => { hive.close(); await hive.stopAll("shutdown"); store.close?.(); });
  const jobs = () => hive.studio.jobs(project.id);
  return { store, dir, dataDir, runners, hive, orch, studio: hive.studio, gate: productionGateOf(store), pid: project.id, kinds: () => runners.log.map((x) => x.kind), async run(text) { const n = jobs().length; await orch.handleMessage(thread.id, text); const j = await until(() => jobs().length > n && jobs()[0], "a Studio job"); await hive.studio.whenDone(j.id); return hive.studio.job(j.id); } };
}

describe("Studio with a proof gate", () => {
  test("Wax Seal, then capture and reviewer, then the Queen; merging proves nothing; the user's approval opens the gate", async () => {
    const h = await makeHive(jobScript()); approve(h.gate, h.pid, SHOT()); h.gate.issueGrant({ projectId: h.pid, ruleId: "MTH-06", predicateId: "capture_ladder_rung", scope: { pillarId: "world" }, userInitiated: true });
    const job = await h.run("prove the world"); assert.equal(job.status, "ready", job.reason || ""); assert.equal(job.waxSeal.status, "passed"); assert.equal(job.proofSeal.status, "awaiting_approval", job.proofSeal.summary);
    const kinds = h.kinds(); assert.ok(kinds.indexOf("critic") > kinds.indexOf("lead_review") && kinds.indexOf("critic") < kinds.indexOf("queen_review")); assert.match(h.runners.log.find((x) => x.kind === "queen_review").o.prompt, /awaiting_approval/);
    const made = h.runners.log.find((x) => x.kind === "worker").o; const seen = h.runners.log.find((x) => x.kind === "critic").o; assert.notEqual(made.provider?.id ?? made.runner, seen.provider?.id ?? seen.runner, "another maker looked at it"); assert.equal(fs.existsSync(seen.cwd), false, "the reviewer's folder is gone");
    assert.equal(h.orch.heavyWorkers.size, 0); assert.equal(job.launchesUsed, kinds.filter((k) => ["plan", "worker", "lead_review", "critic"].includes(k)).length, "the reviewer counts as a launch");
    assert.equal(h.gate.evidence(h.pid).find((e) => e.payload.kind === "capture").integrationHash, job.integrationHead);
    await assert.rejects(h.studio.acceptJob(job.id, "merge"), (e) => e.code === "quality_unproven"); const r = await h.studio.acceptJob(job.id, "merge", { confirmQualityUnproven: true }); assert.equal(r.qualityUnproven, true);
    assert.ok(fs.existsSync(path.join(h.dir, "core/new.txt"))); assert.ok(!fs.existsSync(path.join(h.dir, "out"))); assert.equal(h.gate.isOpen(h.pid), false); assert.match(fs.readFileSync(path.join(h.dir, "planned.md"), "utf8"), /- \[ \] Prove the world/); assert.ok(h.store.studioStore.listPlanTicks(job.id).every((t) => t.status === "refused"));
    h.gate.approveProof({ projectId: h.pid, pillarId: "world", userInitiated: true }); assert.equal(h.gate.isOpen(h.pid), true);
  });
  test("without the permission nothing is captured and nobody is asked; a normal job is refused while the gate is closed", async () => {
    const h = await makeHive(jobScript()); approve(h.gate, h.pid, SHOT()); const job = await h.run("prove the world"); assert.equal(job.proofSeal.status, "unverified"); assert.ok(!h.kinds().includes("critic")); assert.equal(h.gate.status(h.pid).pillars[0].needs, "capture_ladder_rung");
    const saved = await h.studio.checkpointWork(h.pid); assert.equal(saved.jobId, job.id); assert.ok(saved.branch && saved.commit);
    const n = await makeHive(jobScript({ entry: {} })); approve(n.gate, n.pid, SHOT()); const project = n.store.getProject(n.pid); const r = n.studio.start({ threadId: n.store.state.threads[0].id, project, entries: [{ dept: "Core", brief: "scale up", needs: [] }], directiveText: "scale up" }); assert.equal(r.ok, false); assert.equal(r.code, "gate_locked");
  });
  test("a job without a contract runs as before: no proof seal, no reviewer", async () => {
    const h = await makeHive(jobScript({ entry: {} })); const job = await h.run("build it"); assert.equal(job.status, "ready"); assert.equal(job.proofSeal, undefined); assert.ok(!h.kinds().includes("critic")); assert.equal((await h.studio.acceptJob(job.id, "merge")).qualityUnproven, undefined);
  });
  test("a required check that cannot run leaves the Wax Seal unverified", async () => {
    const h = await makeHive(jobScript()); approve(h.gate, h.pid, { ...SHOT(), checks: [{ id: "lint", label: "Lint", command: { cmd: "no-such-program-hmd", args: [] }, mandatory: true }] }); const job = await h.run("prove the world"); assert.equal(job.waxSeal.status, "unverified"); assert.match(job.waxSeal.summary, /not run: Lint/);
  });
  test("a picture without a generator waits, and the other task still finishes", async () => {
    const h = await makeHive(jobScript({ entry: {}, tasks: [{ name: "Art", task: "Paint the hero", taskType: "image_gen" }, { name: "Code", task: "Improve Core", taskType: "code" }] })); const job = await h.run("build it"); const tasks = h.store.studioStore.listTasks(job.id).filter((t) => t.tier === 3);
    assert.deepEqual(tasks.map((t) => t.status).sort(), ["blocked_asset", "done"]); assert.equal(job.status, "ready"); assert.equal(job.blockedAssets.length, 1);
  });
  test("a reviewer seat is another maker's, never the Queen's own seat", () => {
    const r = proofSeats(buildRouterState({ providers: PROVIDERS(), telemetry: {}, priorities: {}, enabled: {}, order: ["claude", "codex"], protocol: "full_tilt", safety: {}, claudeActive: 0 })); assert.deepEqual(r.seats.map((s) => s.id).sort(), ["claude", "codex"]); assert.equal(r.makers, 2);
  });
});

// ==================================================================================================== HTTP routes
function request(app, method, url, body, { token = app.accessToken, raw = false } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const r = http.request({ host: "127.0.0.1", port: app.port, method, path: url, headers: { ...(token ? { "x-hivemind-token": token } : {}), ...(data ? { "content-type": "application/json", "content-length": Buffer.byteLength(data) } : {}) } }, (res) => {
      const parts = []; res.on("data", (c) => parts.push(c)); res.on("end", () => { const buf = Buffer.concat(parts); let j = null; if (!raw) { try { j = JSON.parse(buf.toString("utf8")); } catch { /* not JSON */ } } resolve({ status: res.statusCode, type: res.headers["content-type"], body: raw ? buf : j }); });
    }); r.on("error", reject); r.end(data);
  });
}
async function makeApp() {
  const dir = tmp("srv"); const app = await startServer({
    port: 0, dataDir: path.join(dir, "state"), swarmStatePath: path.join(dir, "board.json"), homeDir: dir, accessToken: "gate-tok", startScheduler: false, liveSyncOptions: false, workTimerOptions: false, storageHygiene: false, syncPollMs: 60_000,
    telemetryPaths: Object.fromEntries(["claudeRl", "fableRl", "codexRl", "codexSessions", "ownClaudeRl", "ownFableRl", "usageCache"].map((k) => [k, path.join(dir, "tel", k)])),
    discover: async () => ({ clis: {}, local: {}, providers: PROVIDERS() }), agyRunner: async () => ({ ok: false, providers: {}, buckets: {} }), hardwareOptions: { probe: async () => ({}), freemem: () => 32 * 1024 ** 3, gpuLiveProbe: async () => null }, runners: fakeRunners(() => "ok"),
  });
  closers.push(() => app.close()); const project = app.store.addProject({ name: "Demo", path: tmp("proj") }); const base = `/api/projects/${project.id}/production-gate`;
  return { app, base, pid: project.id, gate: productionGateOf(app.store), get: (u = "", o) => request(app, "GET", base + u, undefined, o), post: (u, b = {}, o) => request(app, "POST", base + u, b, o) };
}
describe("HTTP: /production-gate", () => {
  test("a round trip: legacy, screenshot, exceptions, approval, method switch", async () => {
    const x = await makeApp(); const legacy = await x.get(); assert.equal(legacy.status, 200); assert.equal(legacy.body.contract, null); assert.equal((await x.post("/approve-proof", { pillarId: "world" })).body.code, "no_contract");
    assert.equal((await x.get("", { token: null })).status, 401); assert.equal((await x.post("/pivot", { pillarId: "world" }, { token: "wrong" })).status, 401); assert.equal((await request(x.app, "GET", "/api/projects/nope/production-gate")).status, 404);
    approve(x.gate, x.pid); const v = (await x.get()).body; assert.equal(v.contract.approved, true); assert.equal(v.gate.open, false); assert.equal(v.pillars[0].nextMethod.id, "meshes"); assert.deepEqual(v.exceptions, []); assert.equal(v.waxSeal, null);

    const cap = await x.post("/user-capture", { pillarId: "world", dataUrl: `data:image/png;base64,${scene().toString("base64")}` }); assert.equal(cap.status, 200, JSON.stringify(cap.body)); const e = cap.body.pillars[0].evidence; assert.equal(e.grade, "user_supplied"); assert.equal(e.hashVerified, true); assert.equal(cap.body.pillars[0].verdict, "UNVERIFIED");
    const img = await request(x.app, "GET", e.frames[0].url, undefined, { raw: true }); assert.equal(img.status, 200); assert.equal(img.type, "image/png"); assert.equal(sha256(img.body), sha256(scene())); assert.equal((await request(x.app, "GET", e.frames[0].url, undefined, { token: null })).status, 401); assert.equal((await x.get("/evidence/ev_nope/1")).status, 404);
    assert.equal((await x.post("/user-capture", { pillarId: "world", dataUrl: "data:image/svg+xml;base64,AAAA" })).status, 415); assert.equal((await x.post("/approve-proof", { pillarId: "world" })).body.code, "proof_not_passed");

    const allow = (b) => x.post("/grant-exception", b); assert.equal((await allow({ predicateId: "user_override_unproven", pillarId: "world" })).status, 400); assert.equal((await allow({ predicateId: "constructor", pillarId: "world" })).status, 400); assert.equal((await allow({ predicateId: "capture_ladder_rung", pillarId: "world", ceiling: "PASS" })).status, 400); assert.equal((await allow({ predicateId: "user_approved_greybox", paths: ["**"] })).status, 400); assert.equal((await allow({ predicateId: "capture_ladder_rung", pillarId: "nope" })).status, 400);
    const g = await allow({ predicateId: "capture_ladder_rung", pillarId: "world" }); assert.equal(g.status, 200); assert.equal(g.body.exceptions[0].revocable, true); assert.equal((await x.post("/revoke-exception", { grantId: "grant_other" })).status, 404); assert.deepEqual((await x.post("/revoke-exception", { grantId: g.body.result.grantId })).body.exceptions, []);

    judge(x.gate, x.pid, [SAY("meets", "meets")]); const seen = (await x.get()).body.pillars[0]; assert.equal(seen.awaitingApproval, true); assert.equal((await x.post("/approve-proof", { pillarId: "world", captureHash: "other" })).status, 409); assert.equal((await x.post("/approve-proof", { pillarId: "world", captureHash: seen.captureHash })).body.gate.open, true);
    const p = await x.post("/pivot", { pillarId: "world" }); assert.equal(p.status, 200, JSON.stringify(p.body)); assert.equal(p.body.result.methodId, "meshes"); assert.equal(p.body.gate.open, false); assert.equal(p.body.pillars[0].pivots, 1); assert.equal(p.body.contract.revision, 2);
    assert.equal((await x.post("/pivot", { pillarId: "nope" })).status, 404); await x.post("/pivot", { pillarId: "world" }); assert.equal((await x.post("/pivot", { pillarId: "world" })).body.code, "target_or_budget_review_required"); assert.equal((await x.post("/unknown")).status, 404);
  });
});

// ==================================================================================================== the card
const VIEW = (p = {}, over = {}) => ({
  contract: { revision: 1, approved: true, resolved: true, pillars: [{ ...PILLAR(), candidates: PILLAR().candidates }] }, gate: { open: false, stale: false, maxPivots: 2, maxFocusedFixes: 2 },
  job: { id: "job_1", status: "ready", threadId: "t1", isolated: true }, waxSeal: { status: "passed", summary: "npm test passed" }, proofSeal: null, exceptions: [],
  pillars: [{ id: "world", title: "World art", state: "locked", open: false, verdict: "METHOD_FAILURE_PIVOT", basis: "plateau", message: "two focused fixes did not improve this: real", methodId: "sprites", nextMethod: { id: "meshes", title: "3D meshes" }, attempts: [{ observableId: "real", focusedFixes: 2 }], pivots: 0, reviewRequired: false, awaitingApproval: false, reviewer: "independent", captureHash: "h1",
    evidence: { id: "ev_1", grade: "captured", hashVerified: true, current: true, frames: [1, 2, 3].map((n) => ({ n, url: `/api/projects/p/production-gate/evidence/ev_1/${n}` })) }, ...p }], ...over,
});
describe("the pivot card", () => {
  const html = (v, o = {}) => pivotCardHtml({ view: v, threadId: "t1", urlOf: (u) => `${u}?token=x`, ...o });
  test("hidden for a legacy project, an open gate, another chat, a running job and an unapproved contract", () => {
    assert.equal(html(null), ""); assert.equal(html({ contract: null, gate: null }), ""); assert.equal(html(VIEW({}, { gate: { open: true } })), ""); assert.equal(html(VIEW(), { threadId: "t2" }), ""); assert.equal(html(VIEW(), { job: { id: "j", status: "working" } }), ""); assert.equal(hasPivotCard({ ...VIEW(), contract: { ...VIEW().contract, approved: false } }), false);
  });
  test("a plateau: title, both seals, three pictures, two lines and five buttons", () => {
    const h = html(VIEW()); assert.match(h, /Wave 0 Proof Gate — Scaling Paused/); assert.match(h, /hs-chip ok">Wax Seal: npm test passed/); assert.match(h, /hs-chip bad">Proof Seal: Method Pivot/); assert.equal((h.match(/data-pv-frame=/g) || []).length, 3); assert.match(h, /src="[^"]+\?token=x"/); assert.match(h, /Captured from real render · Hash verified · Independent critic/);
    assert.equal(PLATEAU_TEXT, "Two focused fixes did not improve this"); assert.ok(h.includes(`<li>${PLATEAU_TEXT}: Real painted art</li>`)); assert.equal((h.match(/<li>/g) || []).length, 2); assert.doesNotMatch(h, /\d%|method (?:has )?failed/i);
    assert.deepEqual([...h.matchAll(/<button type="button" class="btn[^>]*>([^<]+)</g)].map((m) => m[1]), ["Keep Branch", "Merge Systems Code Only", "Change Target", "Continue Without Proof", "Switch Method &amp; Re-Prove"]); assert.match(h, /btn sm primary" data-pv-pivot/); assert.match(h, /Active exceptions:<\/b> <span class="muted">none/);
  });
  test("the other states say what is true", () => {
    const ap = html(VIEW({ verdict: "PASS", basis: null, awaitingApproval: true })); assert.match(ap, /Ready for Your Approval/); assert.match(ap, /Approve Proof &amp; Unlock/); assert.doesNotMatch(ap, /data-pv-pivot/);
    const own = html(VIEW({ verdict: "UNVERIFIED", reviewer: null, awaits: "user_supplied", needs: "capture_ladder_rung", evidence: { ...VIEW().pillars[0].evidence, grade: "user_supplied" } })); assert.match(own, /Your own screenshot, so it proves nothing/); assert.doesNotMatch(own, /Captured from real render|Independent critic/); assert.match(own, /data-pv-file/); assert.match(own, /Allow Off-Screen Capture/);
    assert.match(html(VIEW({ evidence: { ...VIEW().pillars[0].evidence, hashVerified: false } })), /Changed after the capture/); assert.match(html(VIEW({ reviewRequired: true, pivots: 2 })), /Your Decision Needed/); assert.doesNotMatch(html(VIEW({ reviewRequired: true })), /data-pv-pivot/); assert.match(html(VIEW({ verdict: null, evidence: null })), /Start the Proof/);
    assert.match(html(VIEW({}, { waxSeal: { status: "failed" } })), /data-pv-merge disabled/); assert.doesNotMatch(html(VIEW({}, { job: null, waxSeal: null })), /data-pv-(?:keep|merge)|Wax Seal/);
    const ex = html(VIEW({}, { exceptions: [{ id: "g1", predicateId: "capture_ladder_rung", about: "x", scope: { pillarId: "world" }, ceiling: "PASS", grantedBy: "user_click", revocable: true }] })); assert.match(ex, /Off-screen proof capture/); assert.match(ex, /data-pv-revoke="g1"/);
    const evil = html(VIEW({ title: "<img src=x onerror=1>", message: "<script>" , verdict: "MISSING_ASSET" })); assert.doesNotMatch(evil, /<script>|<img src=x/); assert.equal(focusPillar(VIEW({}, { pillars: [{ id: "a", open: false, verdict: "UNVERIFIED" }, { id: "b", open: false, verdict: "PASS", awaitingApproval: true }] })).id, "b");
  });
  test("the clicks call the right routes, and merging says that scaling stays locked", async () => {
    const calls = []; const asked = []; let text = ""; const opened = []; let view = VIEW(); const api = async (url, body) => { calls.push([url, body]); return url.endsWith("/pivot") ? { ...VIEW({ verdict: null }), result: { ok: true, methodId: "meshes" } } : view; };
    const c = createPivotCard({ api, toast: () => {}, confirmBox: async (o) => { asked.push(o); return true; }, getContext: () => ({ projectId: "p", threadId: "t1", job: null }), rerender: () => {}, openImage: (u) => opened.push(u), prefill: (t) => { text = t; } });
    assert.deepEqual(c.cards("t1"), []); await until(() => c.ui.view, "the view", 2000); assert.equal(c.cards("t1").length, 1);
    const click = async (sel, dataset = {}) => { const node = { dataset }; c.onClick({ target: { closest: (s) => (s === sel ? node : null) } }); await new Promise((r) => setTimeout(r, 10)); };
    await click("[data-pv-frame]", { pvFrame: "/f/1" }); assert.deepEqual(opened, ["/f/1"]);
    await click("[data-pv-merge]"); assert.match(asked[0].text, /scaling stays locked/); assert.deepEqual(calls.find(([u]) => u.endsWith("/accept")), ["/api/v2/studio/jobs/job_1/accept", { action: "merge", confirmQualityUnproven: true }]);
    await click("[data-pv-target]"); assert.match(text, /Change the target of "World art"/); await click("[data-pv-pivot]"); assert.deepEqual(calls.find(([u]) => u.endsWith("/pivot"))[1], { pillarId: "world" }); assert.match(text, /Prove "World art" with the method "3D meshes"/);
    view = VIEW({ verdict: "PASS", awaitingApproval: true }); await c.load("p"); await click("[data-pv-approve]"); assert.deepEqual(calls.at(-1), ["/api/projects/p/production-gate/approve-proof", { pillarId: "world", captureHash: "h1" }]);
  });
  test("plain DOM: no window, no layer, no hover effect that costs GPU work (GPU-00, GPU-01)", () => {
    const js = fs.readFileSync(new URL("../web/pivot_card.js", import.meta.url), "utf8"); assert.doesNotMatch(js, /window\.open|invoke\(|position:\s*fixed|<dialog|popover/);
    const css = fs.readFileSync(new URL("../web/styles.css", import.meta.url), "utf8"); const mine = css.split(/\r?\n/).filter((l) => /\.pv-/.test(l)).join("\n"); assert.ok(mine); assert.doesNotMatch(mine, /backdrop-filter|will-change|transform|filter:|position:\s*fixed/);
  });
});

// ==================================================================================================== post-build audit
describe("post-build audit: no way around a closed gate", () => {
  const code = { task: "Edit", taskType: "code" }; const FREE = { ruleId: "MTH-04", predicateId: "user_continue_unproven", scope: { paths: ["proto/**"] }, userInitiated: true };
  const drift = (dir) => { const file = path.join(dir, EXPORT_FILES.methods); const good = fs.readFileSync(file); const v = JSON.parse(good); v.pillars[0].title = "Edited"; fs.writeFileSync(file, JSON.stringify(v)); return () => fs.writeFileSync(file, good); };
  test("a drifted, unapproved or unresolved contract admits neither proof nor exception work", () => {
    const h = makeStore(); approve(h.gate, h.pid); h.gate.issueGrant({ projectId: h.pid, ...FREE });
    const ask = (x, o = h) => o.gate.admit({ projectId: o.pid, kind: "bee", items: [code], ...x }); const proof = { proof: { pillarId: "world" } }; const free = { paths: ["proto"] };
    assert.equal(ask(proof).mode, "proof"); assert.equal(ask(free).mode, "exception"); const restore = drift(h.dir);
    for (const x of [proof, free]) assert.equal(ask(x).code, "policy_export_drifted"); assert.equal(ask({ discovery: true }).mode, "read_only"); assert.equal(ask({ manual: true }).mode, "manual"); restore(); assert.equal(ask(proof).mode, "proof");
    const u = makeStore(); u.gate.saveDraft({ projectId: u.pid, contract: DRAFT() }); for (const x of [proof, free]) assert.equal(ask(x, u).code, "contract_not_approved"); assert.equal(ask({ items: [{ taskType: "read" }] }, u).mode, "read_only");
    const n = makeStore(); const open = PILLAR(); delete open.methodId; approve(n.gate, n.pid, DRAFT({ status: "unresolved", pillars: [open] })); n.gate.issueGrant({ projectId: n.pid, ...FREE });
    for (const x of [proof, free]) assert.equal(ask(x, n).code, "contract_unresolved");
  });
  const PLAN = (items) => `REPLY_TO_USER:\nOn it.\n\n${json("DISPATCH_PLAN", items)}`;
  async function plain(script = () => "ok") { const h = await makeHive(script); h.store.updateProject(h.pid, { studio: { enabled: false } }); approve(h.gate, h.pid); const tid = h.store.state.threads[0].id; return { ...h, tid, thread: () => h.store.getThread(tid), blocked: () => h.store.state.workers.filter((w) => w.status === "blocked") }; }
  test("a scheduled slash task waits at the closed gate; the same line typed by the user runs", async () => {
    const h = await plain(); h.store.setPermission(h.tid, "turbo"); await h.orch.handleMessage(h.tid, "/o change core", { scheduled: true });
    assert.equal(h.blocked().length, 1); assert.ok(!h.runners.log.some((x) => /change core/.test(x.o.prompt) && x.o.readOnly === false)); assert.match(h.blocked()[0].error, /Not proven yet/);
    const m = await plain(); m.store.setPermission(m.tid, "turbo"); await m.orch.handleMessage(m.tid, "/o change core"); assert.equal(m.blocked().length, 0);
  });
  test("a scheduled slash task still runs on its chosen seat once the gate is open (the SAVE override tick keeps working)", async () => {
    const h = await plain(); h.gate.acceptUnproven({ projectId: h.pid, pillarId: "world", userInitiated: true }); h.store.setPermission(h.tid, "turbo"); const seen = []; const real = h.orch.resolveWorker.bind(h.orch); h.orch.resolveWorker = (item, o) => { seen.push(o.manual); return real(item, o); };
    await h.orch.handleMessage(h.tid, "/o change core", { scheduled: true }); assert.equal(h.blocked().length, 0); assert.equal(seen[0], true);
  });
  test("an approved Request Review plan is no manual shortcut", async () => {
    const h = await plain((kind) => (kind === "queen" ? PLAN([{ ...code, task: "One" }, { ...code, task: "Two" }]) : "ok")); h.store.setPermission(h.tid, "review");
    await h.orch.handleMessage(h.tid, "/o do both"); const plan = h.thread().pendingApproval; assert.equal(plan.items.length, 2); await h.orch.decide(h.tid, "approve", plan.id); assert.equal(h.blocked().length, 2);
  });
  test("an owns label written by the Queen opens no exception folder; a Studio task in it runs", async () => {
    const h = await plain(); h.gate.issueGrant({ projectId: h.pid, ...FREE }); const project = h.store.getProject(h.pid); const run = (item) => h.orch.runWorkers({ threadId: h.tid, project, items: [{ ...code, ...item }] });
    const [bee] = await run({ owns: ["proto"] }); assert.equal(bee.gateBlocked, true); assert.equal(bee.gateCode, "gate_locked");
    const studio = (n) => ({ studio: { workerId: `w_studio_${n}`, jobId: "job_x", taskId: null, deptId: null, attempt: 1, title: "Edit", files: [], paths: ["proto"] } }); const [task] = await run(studio(1)); assert.notEqual(task.gateBlocked, true);
  });
});

describe("post-build audit: Hivemind's own files", () => {
  const BASE = "docs/production/baseline.json"; const debt = (h) => h.gate.status(h.pid).pillars[0].debt;
  const touch = (h, files) => h.gate.noteDebt(h.pid, h.gate.checkFiles(h.pid, h.dir, files).hits, { checked: files });
  test("an edited export is a debt until its bytes are the server's again", () => {
    const h = makeStore(); approve(h.gate, h.pid); const file = path.join(h.dir, EXPORT_FILES.methods); const good = fs.readFileSync(file, "utf8");
    assert.deepEqual(h.gate.checkFiles(h.pid, h.dir, [EXPORT_FILES.methods]).hits, []);
    fs.writeFileSync(file, good.replace("World art", "Easy art")); touch(h, [EXPORT_FILES.methods]); assert.equal(debt(h).length, 1); h.gate.refreshDebt(h.pid, h.dir); assert.equal(debt(h).length, 1, "still edited");
    fs.writeFileSync(file, good.replace(/\n/g, "\r\n")); h.gate.refreshDebt(h.pid, h.dir); assert.deepEqual(debt(h), []);
    write(h.dir, "docs/production/extra.md", "x"); touch(h, ["docs/production/extra.md"]); assert.equal(debt(h).length, 1); fs.rmSync(path.join(h.dir, "docs/production/extra.md")); h.gate.refreshDebt(h.pid, h.dir); assert.deepEqual(debt(h), []);
    fs.rmSync(file); touch(h, [EXPORT_FILES.methods]); assert.equal(debt(h).length, 1, "a deleted export is a change");
  });
  test("a changed baseline.json is a finding, and it can be settled", () => {
    const h = makeStore(); const rev = approve(h.gate, h.pid); write(h.dir, BASE, JSON.stringify({ contractHash: "other" })); touch(h, [BASE]); assert.equal(debt(h).length, 1); h.gate.refreshDebt(h.pid, h.dir); assert.equal(debt(h).length, 1);
    write(h.dir, BASE, JSON.stringify({ contractHash: rev.contractHash })); assert.equal(h.gate.checkFiles(h.pid, h.dir, [BASE]).hits.length, 1, "a bee may not write it"); h.gate.refreshDebt(h.pid, h.dir); assert.deepEqual(debt(h), []);
  });
  test("after an upgrade, and after a method switch, a worktree still merges; a foreign baseline.json does not count", async () => {
    const dir = await makeRepo(); const h = makeStore({ dir }); const wt = createWorktreeManager({ dataDir: h.dataDir }); await applyMethodUpgrade({ projectDir: dir, projectId: h.pid, db: h.store, proposedContract: canonicalContract(DRAFT()), approvedBy: "user_click" });
    assert.ok(h.gate.ownFiles(h.pid, dir).includes(BASE)); const job = async (n) => { const w = await wt.create(dir, `w_merge_${n}`); write(w.path, `core/new${n}.txt`, "x\n"); return wt.merge(dir, `w_merge_${n}`, { ownFiles: h.gate.ownFiles(h.pid, dir) }); };
    assert.equal((await job(1)).merged, true); h.gate.switchMethod({ projectId: h.pid, pillarId: "world", userInitiated: true }); assert.equal((await job(2)).merged, true);
    write(dir, BASE, JSON.stringify({ contractHash: "0".repeat(64) })); assert.ok(!h.gate.ownFiles(h.pid, dir).includes(BASE)); await assert.rejects(job(3), (e) => e.status === 409);
    write(dir, BASE, "{ broken"); assert.ok(!h.gate.ownFiles(h.pid, dir).includes(BASE));
  });
});

describe("post-build audit: upgrade", () => {
  test("no approval is ever assumed", async () => {
    const h = makeStore(); await assert.rejects(applyMethodUpgrade({ projectDir: h.dir, projectId: h.pid, db: h.store, proposedContract: canonicalContract(DRAFT()) }), (e) => e.status === 403); assert.equal(h.gate.hasContract(h.pid), false);
  });
  test("POST /methods/upgrade needs approvedBy, and the open window hears about a done upgrade", async () => {
    const x = await makeApp(); const url = `/api/projects/${x.pid}/methods/upgrade`; const proposedContract = canonicalContract(DRAFT());
    for (const body of [{ proposedContract }, { proposedContract, approvedBy: null }, { proposedContract, approvedBy: "agent" }, {}]) assert.equal((await request(x.app, "POST", url, body)).status, 403); assert.equal(x.gate.hasContract(x.pid), false);
    const live = new Promise((resolve, reject) => { const r = http.get({ host: "127.0.0.1", port: x.app.port, path: "/api/events?token=gate-tok" }, (res) => { let all = ""; res.on("data", (c) => { all += c; if (/studio_update/.test(all) && all.includes(x.pid)) { r.destroy(); resolve(true); } }); }); r.on("error", (e) => (all_done ? null : reject(e))); let all_done = false; setTimeout(() => { all_done = true; r.destroy(); resolve(false); }, 5000).unref(); });
    await new Promise((r) => setTimeout(r, 100)); assert.equal((await request(x.app, "POST", url, { proposedContract, approvedBy: "user_click" })).status, 200); assert.equal(await live, true, "studio_update was sent");
  });
  test("a listener that fails does not turn a done upgrade into an error", async () => {
    const h = makeStore(); const heard = []; let sent = null; const mu = registerMethodsUpgradeRoutes(null, { store: h.store, readBody: async () => ({ proposedContract: canonicalContract(DRAFT()), approvedBy: "user_click" }), send: (_r, status) => { sent = status; }, onUpgraded: (id) => { heard.push(id); throw new Error("x"); } });
    await mu.handle({ method: "POST" }, {}, `/api/projects/${h.pid}/methods/upgrade`); assert.equal(sent, 200); assert.deepEqual(heard, [h.pid]);
  });
  test("the plain database path refuses a rejected method too", async () => {
    const h = makeStore(); approve(h.gate, h.pid); h.gate.pivot({ projectId: h.pid, pillarId: "world", userInitiated: true });
    for (const db of [h.store, h.store.methodStore, h.store.db]) await assert.rejects(applyMethodUpgrade({ projectDir: h.dir, projectId: h.pid, db, proposedContract: canonicalContract(DRAFT()), approvedBy: "user_click" }), (e) => e.status === 409 && /already rejected/.test(e.message));
    assert.equal(h.gate.status(h.pid).revision, 1);
  });
  test("odd characters in file and folder names never break the audit", async () => {
    const dir = tmp("odd"); write(dir, "project.godot", "[application]\n"); for (const f of ["art/hero@2x.png", "art/tile#1.png", "art/set[1].png", "[raw]/x.png", "art/plain.png"]) write(dir, f, scene()); write(dir, "#tools/a.gd", "extends Node\n");
    const a = await auditProjectMethods({ projectDir: dir }); assert.equal(a.validation.ok, true); assert.deepEqual(a.proposedContract.obligations[0].files, ["art/plain.png"]); assert.ok(a.proposedContract.obligations.every((o) => /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(o.id)));
    const odd = tmp("odd"); write(odd, "game[1]/project.godot", "[application]\n"); write(odd, "game[1]/hero@2x.png", scene()); const b = await auditProjectMethods({ projectDir: odd }); assert.equal(b.validation.ok, true); assert.ok(!b.proposedContract.obligations.some((o) => o.state === "missing"), "art that is there is not called missing");
  });
});

describe("post-build audit: the upgrade dialog", () => {
  const AUDIT = { detected: {}, inventory: {}, baselineDebt: {}, preservationPlan: {}, proposedContract: { pillars: [], rules: [] } };
  /** Just enough of an element for this module. */
  const node = (tag = "div") => ({ tag, innerHTML: "", hidden: false, isConnected: true, attrs: {}, on: {}, kids: [], setAttribute(k, v) { this.attrs[k] = v; }, addEventListener(t, f) { (this.on[t] ||= []).push(f); }, removeEventListener(t, f) { this.on[t] = (this.on[t] || []).filter((x) => x !== f); }, contains: () => false, querySelector: () => null, focus() {}, appendChild(k) { this.kids.push(k); k.parent = this; }, remove() { this.isConnected = false; if (this.parent) this.parent.kids = this.parent.kids.filter((k) => k !== this); }, fire(t, target) { for (const f of this.on[t] || []) f({ target }); } });
  const hit = (sel) => ({ closest: (s) => (s === sel ? {} : null) });
  async function withDom(fn) {
    await import("../web/methods_upgrade.js"); const old = globalThis.document; const body = node("body"); globalThis.document = { body, activeElement: null, createElement: node, getElementById: (id) => { throw new Error(`touched #${id}`); }, querySelector: (q) => { throw new Error(`touched ${q}`); } };
    try { await fn(globalThis.HivemindMethodsUpgrade, body); } finally { if (old === undefined) delete globalThis.document; else globalThis.document = old; }
  }
  test("with modal(): an overlay of its own, one stable root, the injected api, and onUpgraded even when it was closed meanwhile", () => withDom(async (ui, body) => {
    const calls = []; let opened = null; let root = null; let shut = 0; const done = []; let release; const wait = new Promise((r) => { release = r; });
    const modal = (html, o) => { opened = { html, o }; root = node(); return { back: { firstElementChild: root }, close: () => { shut++; } }; };
    const api = async (url, b) => { calls.push([url, b]); if (url.endsWith("/audit")) return AUDIT; await wait; return { revision: 1, filesWritten: [] }; };
    ui.openAuditUpgradeModal({ projectId: "p 1", projectName: "<b>", modal, api, onUpgraded: (r) => done.push(r.revision) });
    assert.equal(opened.o.overlay, true); assert.equal(typeof opened.o.onDismiss, "function"); assert.match(opened.html, /^<div class="modal hmd-methods-upgrade"/); assert.deepEqual(body.kids, []);
    await until(() => /Create Checkpoint/.test(root.innerHTML) && !/data-mu-apply disabled/.test(root.innerHTML), "the audit", 2000); assert.doesNotMatch(root.innerHTML, /class="modal /, "only the inside is painted again");
    root.fire("click", hit("[data-mu-apply]")); opened.o.onDismiss(); release(); await until(() => done.length, "onUpgraded", 2000); assert.deepEqual(done, [1]); assert.equal(shut, 0, "modal() already closed it");
    assert.deepEqual(calls.map(([u]) => u), ["/api/projects/p%201/methods/audit", "/api/projects/p%201/methods/upgrade"]); assert.equal(calls[1][1].approvedBy, "user_click");
  }));
  test("the close button closes through modal()", () => withDom(async (ui) => { let shut = 0; const root = node(); ui.openAuditUpgradeModal({ projectId: "p", modal: () => ({ back: { firstElementChild: root }, close: () => { shut++; } }), api: async () => AUDIT }); root.fire("click", hit("[data-mu-close]")); assert.equal(shut, 1); }));
  test("without modal(): its own overlay element, removed on close", () => withDom(async (ui, body) => {
    const h = ui.openAuditUpgradeModal({ projectId: "p", api: async () => AUDIT }); assert.equal(body.kids.length, 1); assert.match(body.kids[0].className, /modal-overlay/); h.close(); assert.deepEqual(body.kids, []);
  }));
  test("the sources never name #modalBack, and Studio Setup hands over what the dialog needs", () => {
    const js = fs.readFileSync(new URL("../web/methods_upgrade.js", import.meta.url), "utf8"); assert.doesNotMatch(js, /getElementById|["'`]#?modalBack/);
    assert.match(fs.readFileSync(new URL("../web/studio_setup.js", import.meta.url), "utf8"), /openAuditUpgradeModal\?\.\(\{ projectId: pid, projectName: c\.projectName \|\| "", modal, api, onUpgraded: \(\) => onSaved\(pid\) \}\)/);
  });
});

describe("post-build audit: going on without proof", () => {
  const html = (v, o = {}) => pivotCardHtml({ view: v, threadId: "t1", ...o }); const NEW = (over = {}) => VIEW({ verdict: null, basis: null, message: null, evidence: null, attempts: [] }, { job: null, waxSeal: null, ...over });
  test("the card shows right after an upgrade, before any job ran", () => {
    const h = html(NEW()); assert.match(h, /Start the Proof/); assert.match(h, /data-pv-continue>Continue Without Proof</);
    assert.equal(html(NEW({ gate: { open: true } })), ""); assert.equal(html(NEW({ contract: { ...VIEW().contract, approved: false } })), ""); assert.equal(html(NEW(), { job: { id: "j", status: "working" } }), "");
    assert.match(html(VIEW({ reviewRequired: true })), /data-pv-continue/);
    assert.doesNotMatch(html(VIEW({ verdict: "PASS", awaitingApproval: true })), /data-pv-continue/); assert.doesNotMatch(html(NEW({ gate: { open: false, stale: true } })), /data-pv-continue/); assert.doesNotMatch(html(NEW({ contract: { ...VIEW().contract, resolved: false } })), /data-pv-continue/);
  });
  test("it asks first, says what it means, and opens the gate only as accepted", async () => {
    const x = await makeApp(); approve(x.gate, x.pid); const asked = []; let yes = false; const c = createPivotCard({ api: async (url, body) => { const r = await request(x.app, body === undefined ? "GET" : "POST", url, body); if (r.status !== 200) throw new Error(r.body.error); return r.body; }, toast: () => {}, confirmBox: async (o) => { asked.push(o); return yes; }, getContext: () => ({ projectId: x.pid, threadId: "t1", job: null }), rerender: () => {} });
    await c.load(x.pid); assert.equal(c.cards("t1").length, 1); const click = () => c.onClick({ target: { closest: (s) => (s === "[data-pv-continue]" ? { dataset: {} } : null) } });
    click(); await until(() => asked.length === 1, "the question", 2000); await new Promise((r) => setTimeout(r, 30)); assert.equal(x.gate.isOpen(x.pid), false); assert.match(asked[0].text, /accepted_unproven/); assert.match(asked[0].text, /never .*PASS/);
    yes = true; click(); await until(() => x.gate.isOpen(x.pid), "the gate", 5000); const st = x.gate.status(x.pid); assert.equal(st.pillars[0].state, "open_accepted_unproven"); assert.notEqual(st.pillars[0].verdict, "PASS"); assert.equal(st.grants[0].predicateId, "user_continue_unproven"); await until(() => !c.cards("t1").length, "the card to go", 2000);
  });
});
