// v2.9.0 Phase 6 (DAT-11, MTH-01, MTH-03): the Method Architect and step 4 of the Guided Project Creator. Offline: scripted models
// and seats, temp folders inside <repo>/.tmp, headless Chrome.
//  1. the engine: properties, asset arithmetic, proposal checks, challenge and one repair, the open contract;
//  2. the service: investigation, approval bound to answers + pictures + contract, scaffold into files and SQLite;
//  3. real browser: investigating, decisions, approve, a changed answer, Cancel, a kept draft, an open method.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parsePlannedDetailed } from "../server/index.mjs";
import {
  CHALLENGE_QUESTIONS, DISCOVERY_ID, FALSE_PASS_QUESTION, IMAGE_LIMITS, MISSING_ART_ID, RECOMMEND_LABEL, assetMath, buildOfflineUnresolvedContract, contractFromProposal, deriveProperties, discoverMethods, waveZeroItems,
} from "../server/method_architect.mjs";
import { checkExportDrift, hashContract, validateContract } from "../server/methods.mjs";
import { productionGateOf } from "../server/production_gate.mjs";
import { WIZARD_STEP_IDS, WIZARD_TYPES, buildBlueprintFiles } from "../server/project_wizard.mjs";
import * as runners from "../server/runners.mjs";
import { methodFoot, methodStepHtml } from "../web/method_step.js";
import { DRAFT_KEY, WIZARD_STEPS, readDraft, wizardHtml } from "../web/project_wizard.js";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."); const BROWSER = findBrowser();
fs.mkdirSync(path.join(ROOT, ".tmp"), { recursive: true }); const WORK = fs.mkdtempSync(path.join(ROOT, ".tmp", "hmd-p6-")); after(() => rmDirRetry(WORK));
let seq = 0; const parentDir = () => { const d = path.join(WORK, `parent-${++seq}`); fs.mkdirSync(d, { recursive: true }); return d; };
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"); const PNG2 = Buffer.concat([PNG, Buffer.from("x")]);
const HERE = { godot: { available: true }, node: { available: true }, localImage: { available: true } };
const BRIEF = { title: "Neon Alley", pitch: "A side view brawler. One fighter throws a heavy punch at a crowd of 150 enemies.", hints: WIZARD_TYPES.game_dev.hints, paths: { art: ["assets/**"], ui: ["scripts/ui/**"], code: ["scripts/combat/**", "scripts/ui/**"] }, capture: { adapter: "godot", fps: 12, frames: 24 } };

const FRAMES = { id: "keyframes", title: "Frame-by-Frame Keyframe Sprites", family: "drawn-frames", points: ["Matches realistic anatomy cleanly", "No joint pinching on heavy punches"], needs: ["godot", "localImage"], proofImages: 12, totalImages: 300 };
const PUPPET = { id: "puppet", title: "Cutout Skeleton Puppet", family: "skeletal-rig", points: ["Few pictures"], needs: ["godot"], proofImages: 2, totalImages: 40 };
const PROPOSAL = (over = {}, more = {}) => ({
  pillars: [{ id: "fighter", title: "The playable fighter", visual: true, hasMotion: true, persists: false, interactive: true, hardestCase: "One fighter doing idle, jab and heavy punch", recommendedId: "keyframes", candidates: [FRAMES, PUPPET], observables: [{ id: "arms", level: "must", text: "Both arms keep their length through the punch" }], ...over }],
  decisions: [{ id: "budget", question: "How much art is fine?", hint: "best look", options: [{ id: "less", label: "Fewer pictures, stiffer moves", pillarId: "fighter", methodId: "puppet" }] }],
  bans: [{ title: "Never build the fighter from a bone rig", pillarId: "fighter", methodId: "keyframes", literals: ["Skeleton2D"], paths: ["scripts/**"] }], ...more,
});
const FINE = { flaws: [{ pillarId: "fighter", methodId: "puppet", severity: "risk", risk: "A single standing sheet warps on attack arcs" }], falsePass: { answer: "no", why: "The heavy punch is exactly what a rig gets wrong." } };
/** askModel that answers stage by stage and remembers what it was asked. */
const model = (answers) => { const asked = []; const ask = async (q) => { asked.push(q); const a = answers[q.stage]; const v = typeof a === "function" ? a(q) : a; return typeof v === "string" || v == null ? v : `Here it is:\n${JSON.stringify(v)}`; }; return Object.assign(ask, { asked }); };
const find = (answers, more = {}) => discoverMethods({ brief: BRIEF, toolchain: HERE, askModel: typeof answers === "function" ? answers : model(answers), ...more });
const isOpen = (r, re) => { assert.equal(r.status, "unresolved"); assert.match(r.reason, re); assert.equal(r.proposal, null); assert.deepEqual(validateContract(r.contract), { ok: true, errors: [] }); assert.ok(r.contract.pillars.every((p) => p.methodId === null && !p.candidates.length)); assert.equal(waveZeroItems(r.contract).length, 1); };

describe("1. the engine", () => {
  test("properties come from the words and pictures; the type only fills gaps; no method is named", () => {
    const of = (b, c) => { const p = deriveProperties(b, c); return [p.hasVisualOutput, p.hasMotion, p.persistsData, p.interactiveInput]; };
    assert.deepEqual(of("A command-line tool that renames files"), [false, false, false, true]); assert.deepEqual(of("A text-only story without pictures or animation"), [false, false, false, false]);
    assert.deepEqual(of("A courier punches a storm boss. Progress is saved."), [true, true, true, false]);
    assert.deepEqual(of({ title: "X", hints: { hasVisualOutput: true, hasMotion: true } }), [true, true, false, false]); assert.deepEqual(of({ pitch: "A command-line quiz with no graphics", hints: WIZARD_TYPES.game_dev.hints }), [false, false, false, true], "the text beats the type");
    assert.deepEqual(of("A command-line tool", [{ label: "Main" }])[0], true, "an approved picture means there is something to look at");
    const p = deriveProperties(BRIEF); assert.match(p.hardestCase, /150 enemies/); assert.deepEqual(p.pillars[0].observables.map((o) => o.id), ["base-look", "base-motion", "base-input"]); assert.ok(p.pillars[0].observables[0].text.includes("150 enemies"));
    for (const t of Object.values(WIZARD_TYPES)) assert.doesNotMatch(JSON.stringify(deriveProperties({ title: "X", hints: t.hints })), /sprite|skeleton|react|shader|mesh|keyframe/i);
  });

  test("asset arithmetic follows the generator's real limits and never plans with a paid service", () => {
    const m = assetMath({ proofImages: 12, totalImages: 300 }, HERE); assert.deepEqual(m.proof, { images: 12, bees: 1, queueRounds: 2, minutes: 6 }); assert.deepEqual([m.total.bees, m.total.minutes, m.paidFallback], [13, 150, false]); assert.match(m.text, /12 proof pictures \(about 6 min on the local GPU\)/);
    const none = assetMath({ proofImages: 12 }, {}); assert.equal(none.proof.minutes, null); assert.match(none.text, /must be supplied or wait/); assert.equal(assetMath({}, HERE).text, "No new pictures needed"); assert.deepEqual([IMAGE_LIMITS.atOnce, IMAGE_LIMITS.queue, IMAGE_LIMITS.perToken], [1, 8, 24]);
  });

  test("a sound proposal: two questions, a valid contract, scoped exceptions, curated detectors", async () => {
    const ask = model({ propose: PROPOSAL(), challenge: FINE }); const r = await find(ask); assert.equal(r.status, "resolved", r.reason); assert.equal(r.repaired, false); assert.deepEqual(ask.asked.map((q) => q.stage), ["propose", "challenge"]);
    assert.ok(ask.asked[1].prompt.includes(FALSE_PASS_QUESTION)); assert.match(ask.asked[0].prompt, /1 at a time, 8 waiting at most, 24 per worker/);
    const c = r.contract; assert.deepEqual(validateContract(c), { ok: true, errors: [] }); assert.equal(c.pillars[0].methodId, "keyframes"); assert.deepEqual(c.pillars[0].candidates[1].challenged, [FINE.flaws[0].risk]);
    const own = c.rules.filter((x) => !/^MTH/.test(x.id)); assert.deepEqual(own.map((x) => [x.id, x.detector.id]), [["NO-FLAT-ART", "flat_or_tiny_image"], ["NO-STANDIN", "placeholder_wording_scan"], ["BAN-1", "literal_token_in_globs"]]);
    for (const x of own) { assert.ok(x.exceptions.length); for (const e of x.exceptions) assert.ok(e.scope.paths?.length || e.scope.pillarId, `${x.id}: a named scope`); }
    assert.deepEqual(c.obligations.map((o) => [o.id, o.state]), [["fighter-proof-art", "missing"]]); assert.ok(c.pillars[0].observables.some((o) => o.id === "base-motion"), "the server's own observables stay");
    assert.ok(r.proposal.decisions.length <= 3); assert.equal(r.proposal.decisions[0].id, MISSING_ART_ID); assert.ok(r.proposal.decisions.every((d) => d.options[0].label === RECOMMEND_LABEL));
  });

  test("the browser's copy gives the same contract again; another answer gives another one; policy cannot be sent in", async () => {
    const r = await find({ propose: PROPOSAL(), challenge: FINE }); const again = (picks = {}, proposal = r.proposal) => contractFromProposal({ proposal, picks, brief: BRIEF }); const copy = JSON.parse(JSON.stringify(r.proposal));
    assert.deepEqual(again({}, copy).proposal, r.proposal, "reading a clean proposal changes nothing"); assert.equal(again({}, copy).contractHash, hashContract(r.contract));
    const other = again({ budget: "less" }); assert.equal(other.contract.pillars[0].methodId, "puppet"); assert.notEqual(other.contractHash, again().contractHash); assert.ok(!other.contract.rules.some((x) => x.id === "BAN-1"), "a ban belongs to its method");
    assert.throws(() => again({ budget: "zzz" }), /unknown answer/); assert.throws(() => again({ nope: "x" }), /unknown decision/); assert.throws(() => again({}, { ...copy, falsePass: null }), /never challenged/); assert.throws(() => again({}, { ...copy, pillars: [] }), /not usable/);
    const forged = structuredClone(copy); forged.pillars[0].proof = { capture: { cmd: "evil" } }; forged.rules = [{ id: "MTH-04" }]; forged.pillars[0].observables = []; assert.deepEqual(again({}, forged).contract.pillars[0].proof, r.contract.pillars[0].proof); assert.ok(again({}, forged).contract.pillars[0].observables.length >= 3);
  });

  test("a blocking flaw or a proof that could lie gets exactly one repair", async () => {
    const lie = { flaws: [], falsePass: { answer: "yes", why: "A still picture would pass.", missing: "the punch in motion" } }; const better = PROPOSAL({ observables: [{ id: "swing", level: "must", text: "The punch is seen from wind-up to recovery" }] });
    const ask = model({ propose: PROPOSAL(), challenge: lie, repair: better }); const r = await find(ask); assert.equal(r.status, "resolved", r.reason); assert.equal(r.repaired, true); assert.deepEqual(ask.asked.map((q) => q.stage), ["propose", "challenge", "repair"]); assert.match(ask.asked[2].prompt, /A still picture would pass.*the punch in motion/);
    isOpen(await find({ propose: PROPOSAL(), challenge: lie, repair: PROPOSAL() }), /could still pass/);
    const block = { ...FINE, flaws: [{ pillarId: "fighter", methodId: "keyframes", severity: "blocking", risk: "Frames drift between pictures" }] }; isOpen(await find({ propose: PROPOSAL(), challenge: block, repair: PROPOSAL() }), /left a blocking flaw.*Frames drift/); assert.equal((await find({ propose: PROPOSAL(), challenge: block, repair: PROPOSAL({ recommendedId: "puppet" }) })).contract.pillars[0].methodId, "puppet");
  });

  test("one family twice, a rejected method, too much art, a missing hard part and a pattern are refused", async () => {
    const bad = (over, re, more = {}, extra = {}) => find({ propose: PROPOSAL(over, extra), challenge: FINE, repair: PROPOSAL(over, extra) }, more).then((r) => isOpen(r, re));
    await bad({ candidates: [FRAMES, { ...FRAMES, id: "k2", title: "Keyframe Sprites" }] }, /two methods/); await bad({}, /two methods/, { rejectedMethods: ["puppet"] }); await bad({}, /two methods/, { rejectedMethods: [{ title: "Cutout Skeleton Puppet" }] });
    await bad({ candidates: [{ ...FRAMES, proofImages: 80 }, PUPPET] }, /at most 24/); await bad({ hasMotion: false }, /project moves/); await bad({ visual: false }, /something to look at|command that checks/); await bad({ hardestCase: "" }, /hardest case/); await bad({ recommendedId: "x" }, /recommendedId/);
    await bad({}, /would not be valid.*literal/, {}, { bans: [{ title: "x", pillarId: "fighter", literals: ["a.*b"], paths: ["scripts/**"] }] });
    const cli = { brief: { title: "Ren", pitch: "A command-line tool that renames files" } }; const part = (check) => ({ pillars: [{ ...PROPOSAL().pillars[0], visual: false, hasMotion: false, ...(check ? { check } : {}) }] }); const run = (check) => find({ propose: part(check), challenge: FINE, repair: part(check) }, cli);
    assert.deepEqual((await run({ cmd: "node", args: ["--test", "tests/a.test.mjs"] })).contract.pillars[0].proof.check, { cmd: "node", args: ["--test", "tests/a.test.mjs"] }); isOpen(await run(null), /command that checks/); isOpen(await run({ cmd: "node", args: ["-e", "1"] }), /not code inside/); isOpen(await run({ cmd: "powershell", args: ["x"] }), /must start with one of/);
  });

  test("offline, broken, silent and cancelled: an open contract with one blocking task, never a guess", async () => {
    isOpen(await find({}, { askModel: null }), /No AI tool/); isOpen(await find({ propose: "I would rather chat." }), /could not be read/); isOpen(await find({ propose: () => { throw new Error("boom"); } }), /boom/); isOpen(await find({ propose: PROPOSAL(), challenge: { flaws: [] } }), /gave no answer to/); isOpen(await find({ propose: "{".repeat(50_000) }), /could not be read/);
    const ctl = new AbortController(); const ask = model({ propose: () => { ctl.abort(); return PROPOSAL(); }, challenge: FINE }); const r = await find(ask, { signal: ctl.signal }); isOpen(r, /cancelled/); assert.equal(r.cancelled, true); assert.equal(ask.asked.length, 1, "nothing is asked after Cancel");
    const c = buildOfflineUnresolvedContract({ brief: BRIEF, reason: "offline" }); assert.deepEqual([c.status, c.discovery.id, c.discovery.wave, c.discovery.blocking, c.obligations.length], ["unresolved", DISCOVERY_ID, 0, true, 0]); assert.deepEqual(c.discovery.questions, [...CHALLENGE_QUESTIONS]); assert.doesNotMatch(CHALLENGE_QUESTIONS.join(" "), /sprite|skeleton|react|shader|mesh/i);
  });

  test("audit and pivot use the same engine and keep the existing parts; an unknown mode is refused", async () => {
    const brief = { ...BRIEF, pillars: [{ id: "fighter", title: "Fighter", visual: true }] }; const ask = model({ propose: PROPOSAL(), challenge: FINE }); const r = await find(ask, { brief, mode: "pivot" }); assert.equal(r.contract.mode, "pivot"); assert.match(ask.asked[0].prompt, /failed its proof[\s\S]*Keep these pillar ids: fighter/);
    isOpen(await find({ propose: PROPOSAL({ id: "other" }), challenge: { ...FINE, flaws: [] }, repair: PROPOSAL({ id: "other" }) }, { brief, mode: "audit" }), /"fighter" of the existing contract is missing/); assert.deepEqual(buildOfflineUnresolvedContract({ brief }).pillars.map((p) => p.id), ["fighter"]); await assert.rejects(find({}, { mode: "x" }), /Unknown mode/);
  });

  test("the plan is Wave 0 of the contract and nothing else", async () => {
    const r = await find({ propose: PROPOSAL(), challenge: FINE }); const { files, contract } = buildBlueprintFiles({ typeId: "game_dev", answers: { title: "Neon Alley", engine: "Godot" }, contract: { ...r.contract, revision: 1 } }); const waves = parsePlannedDetailed(files["planned.md"]);
    assert.equal(waves.length, 1); assert.match(waves[0].title, /^Wave 0 — Proof Gate/); assert.equal(waves[0].total, waveZeroItems(contract).length); assert.match(files["planned.md"], /Keyframe Sprites/); assert.doesNotMatch(files["planned.md"], /Wave [1-9]/); assert.equal(hashContract(JSON.parse(files["docs/production/methods.json"])), hashContract(contract));
    assert.doesNotMatch(fs.readFileSync(path.join(ROOT, "server/project_wizard.mjs"), "utf8"), /\b(?:WAVES|SLICE)\b/);
  });
});

// ------------------------------------------------------------------------------------------------ 2. service
const SEAT = { calls: [], hold: null, propose: PROPOSAL(), challenge: FINE, down: false };
const stageOf = (p) => (/^Another expert proposed/.test(p) ? "challenge" : /^Repair this proposal/.test(p) ? "repair" : /hardest parts should be made/.test(p) ? "propose" : null);
async function makeDemo() {
  let n = 0; const stops = new Map();
  const answer = async (o) => { const stage = stageOf(o.prompt); if (!stage) return { ok: false, text: "", error: "unexpected" }; SEAT.calls.push({ stage, readOnly: o.readOnly, provider: o.provider.id, pictures: fs.readdirSync(o.cwd), prompt: o.prompt }); if (SEAT.hold) await SEAT.hold; return SEAT.down ? { ok: false, text: "", error: "seat down" } : { ok: true, text: JSON.stringify(SEAT[stage]) }; };
  const startRun = (o) => { const id = `p6-${++n}`; let stop; const stopped = new Promise((r) => { stop = () => r({ ok: false, stopped: true, text: "", error: "stopped" }); }); stops.set(id, stop); return { runId: id, pid: null, promise: Promise.race([stopped, answer(o).then((r) => ({ code: 0, steps: [], ...r }))]) }; };
  const demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app", "billing-service"] }, serverOptions: { requireAuth: true, capabilityEnv: {}, runners: { ...runners, startRun, stopRun: async (id) => { stops.get(id)?.(); return { ok: true }; } } } }); demo.app.orchestrator.launchStaggerMs = 0; const token = demo.app.accessToken;
  const post = async (route, body, { signal } = {}) => { const r = await fetch(`${demo.url}/api/v2/wizard/${route}`, { method: "POST", signal, headers: { "x-hivemind-token": token, "content-type": "application/json" }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => null) }; };
  const att = path.join(demo.dataDir, "attachments"); fs.mkdirSync(att, { recursive: true }); fs.writeFileSync(path.join(att, "wiz_a_1.png"), PNG); fs.writeFileSync(path.join(att, "wiz_b_2.png"), PNG2);
  return { demo, token, post, att, store: demo.app.store, stages: () => fs.readdirSync(att).filter((f) => f.startsWith("wiz_stage_")), close: async () => { await demo.close(); await rmDirRetry(path.dirname(demo.dataDir)); } };
}
const until = async (fn, what, ms = 8000) => { const t0 = Date.now(); while (!(await fn())) { if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 15)); } };

describe("2. investigate, approve, scaffold", { timeout: 60_000 }, () => {
  let s; before(async () => { s = await makeDemo(); }); after(async () => { await s?.close(); });
  const input = (over = {}) => ({ typeId: "game_dev", name: "Neon Alley", answers: { pitch: BRIEF.pitch, engine: "Godot", camera: "Side view" }, followUps: [{ question: "Mood?", answer: "Grim" }], approvedConcepts: [{ slotId: "gameplay", attachmentName: "wiz_a_1.png" }], ...over });
  const investigate = async (over) => { const r = await s.post("method", input(over)); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
  const approve = async (r, over = {}, picks = {}) => s.post("method-approve", { ...input(over), proposal: r.proposal, picks, inputHash: r.inputHash }); const receipt = (r, a, picks = {}) => ({ proposal: r.proposal, picks, inputHash: a.inputHash, contractHash: a.contractHash });

  test("investigation: read-only seats that see the approved pictures, then nothing is left behind", async () => {
    SEAT.calls.length = 0; const r = await investigate(); assert.equal(r.status, "resolved", r.reason); assert.deepEqual(SEAT.calls.map((c) => [c.stage, c.readOnly, c.pictures]), [["propose", true, ["gameplay.png"]], ["challenge", true, ["gameplay.png"]]]); assert.match(SEAT.calls[0].prompt, /Mood\? Grim/); assert.notEqual(SEAT.calls[0].provider, SEAT.calls[1].provider, "another maker challenges when one is free");
    assert.deepEqual(s.stages(), []); assert.match(r.proposal.pillars[0].candidates[0].math, /12 proof pictures/); assert.match(r.summary.wave0[0].proof, /independent critic/); assert.match(r.summary.rules.join(), /approved HUD\/vector UI/); assert.equal((await s.post("method", input({ approvedConcepts: [{ slotId: "gameplay", attachmentName: "../x.png" }] }))).status, 400);
  });

  test("approved: files, commit and SQLite agree, the gate is closed, and only the chosen greybox folder is free", async () => {
    const r = await investigate(); const picks = { [MISSING_ART_ID]: "greybox" }; const a = await approve(r, {}, picks); assert.equal(a.status, 200, JSON.stringify(a.body)); const dir = parentDir(); const b = await s.post("scaffold", { ...input(), parentDir: dir, method: receipt(r, a.body, picks) }); assert.equal(b.status, 201, JSON.stringify(b.body)); assert.deepEqual(b.body.warnings, []);
    const id = b.body.project.id; const gate = productionGateOf(s.store); const st = gate.status(id); assert.deepEqual([st.revision, st.approved, st.resolved, st.open, st.stale, st.contractHash], [1, true, true, false, false, a.body.contractHash]); const row = s.store.methodStore.getRevision(id, 1); assert.equal(row.inputHash, r.inputHash); assert.equal(checkExportDrift(b.body.project.path, row).ok, true);
    assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: b.body.project.path, encoding: "utf8", windowsHide: true }).trim(), "", "the committed contract is the approved one"); assert.deepEqual(st.contract.pillars[0].references, ["docs/references/gameplay.png"]);
    assert.deepEqual(st.grants.filter((g) => g.predicateId === "user_approved_greybox").map((g) => [g.scope.paths, g.ceiling]), [[["assets/**"], "MISSING_ASSET"]]); assert.equal(gate.admit({ projectId: id, items: [{ taskType: "code", owns: ["scripts/combat"] }] }).ok, false); assert.equal(gate.admit({ projectId: id, proof: { pillarId: "fighter" } }).ok, true);
    assert.deepEqual([b.body.method.status, b.body.method.active, b.body.waveCount], ["resolved", true, 1]); assert.match(s.store.getMessages(b.body.thread.id)[0].text, /Keyframe Sprites/);
  });

  test("any changed answer, follow-up, picture or method ends the approval, before a file is written", async () => {
    const r = await investigate(); const a = (await approve(r)).body; const dir = parentDir(); const projects = s.store.state.projects.length;
    const changed = [{ name: "Neon Alley 2" }, { answers: { ...input().answers, camera: "Top down" } }, { followUps: [] }, { approvedConcepts: [] }, { approvedConcepts: [{ slotId: "gameplay", attachmentName: "wiz_b_2.png" }] }];
    for (const over of changed) { const x = await s.post("scaffold", { ...input(over), parentDir: dir, method: receipt(r, a) }); assert.deepEqual([x.status, x.body.code], [409, "method_approval_stale"], JSON.stringify(over)); assert.equal((await approve(r, over)).body.code, "method_approval_stale"); }
    for (const m of [receipt(r, a, { budget: "less" }), { ...receipt(r, a), contractHash: "x" }]) assert.equal((await s.post("scaffold", { ...input(), parentDir: dir, method: m })).body.code, "method_approval_stale"); assert.equal((await s.post("scaffold", { ...input(), parentDir: dir, method: { ...receipt(r, a), proposal: null } })).status, 400);
    assert.deepEqual(fs.readdirSync(dir), []); assert.equal(s.store.state.projects.length, projects); const same = path.join(s.att, "wiz_c_3.png"); fs.writeFileSync(same, PNG); assert.equal((await approve(r, { approvedConcepts: [{ slotId: "gameplay", attachmentName: "wiz_c_3.png" }] })).status, 200, "the picture counts, not its file name");
  });

  test("no AI: the project starts undecided, and only research may run", async () => {
    SEAT.down = true; const r = await investigate(); SEAT.down = false; assert.equal(r.status, "unresolved"); assert.match(r.reason, /seat down/); const b = await s.post("scaffold", { ...input(), parentDir: parentDir(), method: { unresolved: true, reason: r.reason } }); assert.equal(b.status, 201); assert.deepEqual(b.body.warnings, []); const gate = productionGateOf(s.store); const id = b.body.project.id; const st = gate.status(id);
    assert.deepEqual([st.approved, st.resolved, st.open], [false, false, false]); const row = s.store.methodStore.getRevision(id, 1); assert.equal(row.status, "unresolved"); assert.equal(checkExportDrift(b.body.project.path, row).ok, true); assert.equal(gate.admit({ projectId: id, items: [{ taskType: "code" }] }).ok, false); assert.equal(gate.admit({ projectId: id, discovery: true }).ok, true);
    const plan = fs.readFileSync(path.join(b.body.project.path, "planned.md"), "utf8"); assert.equal(parsePlannedDetailed(plan)[0].total, 1); assert.doesNotMatch(plan, /Wave [1-9]/);
  });

  test("END NOW refuses the investigation, and closing the dialog stops the running seat", async () => {
    s.store.setProtocol("end_now"); SEAT.calls.length = 0; assert.equal((await s.post("method", input())).status, 409); s.store.setProtocol("normal"); assert.equal(SEAT.calls.length, 0);
    SEAT.hold = new Promise(() => {}); const ctl = new AbortController(); const req = s.post("method", input(), { signal: ctl.signal }).catch((e) => e.name); await until(() => SEAT.calls.length === 1, "the seat"); ctl.abort(); assert.equal(await req, "AbortError"); await until(() => !s.stages().length && s.store.state.workers.filter((w) => w.role === "wizard").every((w) => !["working", "queued"].includes(w.status)), "the seat to stop"); SEAT.hold = null; assert.equal(SEAT.calls.length, 1, "no second question");
  });
});

// ------------------------------------------------------------------------------------------------ 3. dialog
describe("3. the page", () => {
  test("the same named steps on both sides, escaped texts, and an old draft is not offered", () => {
    assert.deepEqual(WIZARD_STEPS.map((x) => x.id), [...WIZARD_STEP_IDS]); assert.deepEqual([...WIZARD_STEP_IDS], ["type", "design", "concept", "method", "build", "launch"]);
    const X = '"><img src=x onerror=1>'; const proposal = { decisions: [{ id: X, question: X, hint: X, options: [{ id: "recommend", label: X }] }], pillars: [{ id: "a", title: X, recommendedId: "m", candidates: [{ id: "m", title: X, points: [X], math: X, challenged: [X], missingTools: [X] }, { id: "n", title: X, points: [X], challenged: [X] }] }] };
    for (const phase of ["investigating", "decisions", "approve", "unresolved", "idle"]) { const st = { phase, note: X, picks: {}, result: { status: "x", reason: X, proposal, summary: { wave0: [{ text: X, proof: X }], rules: [X], falsePass: X } } }; assert.doesNotMatch(methodStepHtml(st) + methodFoot(st, 1).hint, /<img/, phase); }
    const store = (d) => ({ getItem: (k) => (k === DRAFT_KEY ? JSON.stringify(d) : null) }); const d = { v: 1, at: 1000, step: "method", typeId: "blank" }; assert.ok(readDraft(store(d), 2000)); assert.equal(readDraft(store(d), 1000 + 8 * 86400_000), null); assert.equal(readDraft(store({ ...d, step: 4 }), 2000), null); assert.equal(readDraft({ getItem: () => "{" }), null);
    assert.match(wizardHtml({ step: "type", types: [{ id: "blank", label: "x" }], draft: { name: X, step: "method" }, concepts: {} }), /data-draft-open/);
  });
});

describe("4. step 4 in a real browser", { skip: BROWSER ? false : "no Chrome / Edge found", timeout: 120_000 }, () => {
  let s; let page; before(async () => { s = await makeDemo(); page = await openCdpPage(`${s.demo.url}/?noReveal=1#token=${s.token}`); }); after(async () => { SEAT.hold = null; await page?.close(); await s?.close(); });
  const ev = (x) => page.evaluate(x); const click = async (sel) => assert.equal(await ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e || e.disabled) return false; e.click(); return true; })()`), true, `click ${sel}`); const see = (sel, ms = 8000) => page.waitFor(`!!document.querySelector(${JSON.stringify(sel)})`, ms);
  const fill = (sel, v) => ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); e.value = ${JSON.stringify(v)}; e.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`); const text = (sel) => ev(`document.querySelector(${JSON.stringify(sel)}).innerText`); const step = () => ev(`document.querySelector('.pw-steps [aria-current]').dataset.step`);
  const toMethod = async (name, dir) => { await click("#openWizard"); await see(".pw-type"); await click('[data-type="game_dev"]'); await click(".pw [data-next]"); await fill('[data-text="name"]', name); await fill('[data-text="parentDir"]', dir); await fill('[data-text="pitch"]', BRIEF.pitch); await click(".pw [data-next]"); await see("[data-gen-all]"); await click(".pw [data-next]"); };

  test("investigate, Cancel, decide, a changed answer, approve, keep the draft, build", async () => {
    let release; SEAT.hold = new Promise((r) => { release = r; }); const dir = parentDir(); await toMethod("Neon Alley", dir); await see("[data-mt-cancel]"); assert.equal(await step(), "method"); await click("[data-mt-cancel]"); await see("[data-mt-start]"); assert.match(await text(".mt-open"), /Cancelled/); release(); SEAT.hold = null;
    await click("[data-mt-start]"); await see(".mt-decision"); assert.equal(await ev(`document.querySelectorAll(".mt-decision").length`), 2); assert.ok(await ev(`[...document.querySelectorAll(".mt-decision")].every((d) => d.querySelector(".mt-opt.on").innerText.startsWith(${JSON.stringify(RECOMMEND_LABEL)}))`));
    await click("[data-mt-decided]"); await see("[data-mt-approve]"); assert.deepEqual(await ev(`[...document.querySelectorAll(".mt-card")].map((c) => [c.querySelector("b").innerText, c.querySelector(".mt-badge").innerText, c.classList.contains("on")])`), [["Frame-by-Frame Keyframe Sprites", "Recommended", true], ["Cutout Skeleton Puppet", "Challenged Risk", false]]);
    assert.match(await text(".pw-body"), /Wave 0 Proof Gate \(Hardest Case\)[\s\S]*Active Rules & Built-In Exceptions/); assert.equal(await text(".pw-msg"), "Approval locked to your answers"); if (process.env.P6_SHOT) { await page.S("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }); const r = await page.S("Page.captureScreenshot", { format: "png" }); fs.writeFileSync(process.env.P6_SHOT, Buffer.from(r.data, "base64")); }
    await click("[data-mt-approve]"); await page.waitFor(`document.querySelector('.pw-steps [aria-current]').dataset.step === "build"`, 5000); await click(".pw [data-back]"); assert.match(await text(".pw-foot .btn.primary"), /Next/, "an unchanged approval stays");
    await click(".pw [data-back]"); await click(".pw [data-back]"); await click('[data-chip="camera"][data-opt="0"]'); await click(".pw [data-next]"); await see("[data-gen-all]"); SEAT.calls.length = 0; await click(".pw [data-next]"); await see("[data-mt-decided]"); assert.equal(SEAT.calls.length, 2, "a changed answer is investigated again");
    await click("[data-mt-decided]"); await click('[data-mt-next]'); await click('[data-mt-pick="budget"][data-opt="less"]'); assert.match(await text(".mt-card.on"), /Puppet[\s\S]*Your choice/); await click("[data-mt-approve]"); await page.waitFor(`document.querySelector('.pw-steps [aria-current]').dataset.step === "build"`, 5000);
    await click(".pw [data-close]"); await see(".modal-overlay [data-ok]"); assert.match(await text(".modal-overlay"), /kept|draft/); await click(".modal-overlay [data-ok]"); await page.waitFor(`!document.querySelector(".pw")`, 3000); await click("#openWizard"); await see("[data-draft-open]"); assert.equal(await ev(`!!document.querySelector(".pw-type.on")`), false); const asked = SEAT.calls.length; await click("[data-draft-open]"); assert.equal(await step(), "method"); assert.match(await text(".mt-card.on"), /Puppet/); assert.equal(SEAT.calls.length, asked, "a draft starts nothing");
    await click(".pw-foot [data-next]"); await click(".pw-foot [data-next]"); await see("[data-launch]", 30000); assert.match(await text(".pw-facts"), /Locked/); assert.equal(await ev(`localStorage.getItem(${JSON.stringify(DRAFT_KEY)})`), null, "a finished project leaves no draft"); const p = s.store.state.projects.find((x) => x.name === "Neon Alley"); assert.equal(productionGateOf(s.store).status(p.id).pillars[0].methodId, "puppet"); await click('[data-launch="open"]'); await page.waitFor(`!document.querySelector(".pw")`, 5000); assert.deepEqual(page.errors, []);
  });

  test("offline: an honest page, and discovery comes first", async () => {
    SEAT.down = true; await toMethod("Open Road", parentDir()); await see("[data-mt-skip]"); SEAT.down = false; assert.match(await text(".mt-open"), /still undecided[\s\S]*nothing is guessed/); await click("[data-mt-skip]"); assert.match(await text(".pw-build"), /discovery task/); await click(".pw-foot [data-next]"); await see("[data-launch]", 30000); assert.match(await text(".pw-facts"), /Open[\s\S]*discovery comes first/); assert.deepEqual(page.errors, []);
  });

  test("Audit & Upgrade opens above Studio Setup: unsaved edits stay, Escape closes one dialog, and the proof card follows", async () => {
    if (await ev(`!!document.querySelector('[data-launch="open"]')`)) await click('[data-launch="open"]'); await page.waitFor(`!document.querySelector(".pw") && /Open Road is ready/.test(document.querySelector("#chatList").innerText)`, 8000);
    await ev(`sessionStorage.clear(); delete window.__HIVEMIND_TOKEN__; true`); // only web/api.js still knows the access token
    await click("#studioSetup"); await see(".hs-setup [data-dept-add]"); assert.match(await text(".hs-setup"), /Open Road/); await page.waitFor(`!!document.querySelector(".hs-setup [data-methods-upgrade]")`, 8000); await click(".hs-setup [data-dept-add]"); await fill('.hs-setup [data-keep="name"]', "Unsaved Bees");
    const setup = `document.querySelector("#modalBack .hs-setup [data-keep=name]")?.value`; const esc = () => ev(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })), true`); const shot = async (n) => { if (!process.env.P6_SHOT_DIR) return; await page.S("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }); await new Promise((r) => setTimeout(r, 400)); fs.writeFileSync(`${process.env.P6_SHOT_DIR}/${n}.png`, Buffer.from((await page.S("Page.captureScreenshot", { format: "png" })).data, "base64")); };
    await click(".hs-setup [data-methods-upgrade]"); await page.waitFor(`!!document.querySelector(".modal-overlay .hmd-methods-upgrade [data-mu-apply]:not(:disabled)")`, 15000); assert.equal(await ev(setup), "Unsaved Bees"); assert.equal(await ev(`!!document.querySelector("#modalBack .hmd-methods-upgrade")`), false); await shot("upgrade");
    await esc(); assert.equal(await ev(`!!document.querySelector(".hmd-methods-upgrade")`), false); assert.equal(await ev(setup), "Unsaved Bees", "Escape closed only the dialog on top");
    await click(".hs-setup [data-methods-upgrade]"); await page.waitFor(`!!document.querySelector(".hmd-methods-upgrade [data-mu-apply]:not(:disabled)")`, 15000); await click("[data-mu-apply]"); await page.waitFor(`/Methods Upgraded/.test(document.querySelector(".hmd-methods-upgrade")?.innerText || "")`, 20000); assert.equal(await ev(setup), "Unsaved Bees"); await click(".hmd-methods-upgrade .primary, .hmd-methods-upgrade [data-mu-close]");
    await esc(); await see(".modal-overlay [data-ok]"); await click(".modal-overlay [data-ok]"); await page.waitFor(`!document.querySelector(".hs-setup")`, 3000);
    await see(".pv-card [data-pv-continue]", 8000); await ev(`document.querySelector('[data-tab="chat"]')?.click(); document.querySelector(".pv-card").scrollIntoView(); true`); await shot("card"); await click(".pv-card [data-pv-continue]"); await page.waitFor(`/accepted_unproven/.test(document.querySelector(".modal-back:not([hidden])")?.innerText || "")`, 3000); await shot("confirm"); assert.deepEqual(page.errors, []);
  });
});
