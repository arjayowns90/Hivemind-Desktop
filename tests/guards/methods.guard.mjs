// Mechanism: Production Methods — exceptions are mandatory data, only the server grants them, proof comes before scaling, the
// verdict has one order and a merge is never a proof (docs/DESIGN_RULES.md MTH-01..MTH-08). Structure and pure self-tests only:
// anything with files, git, a database or fake bees lives in tests/v290_methods_and_gate.test.mjs.
import path from "node:path";
import { pathToFileURL } from "node:url";
import { blockAfter, matchParen, stripJsComments, verdict } from "./_scan.mjs";

export const guardMeta = {
  id: "methods",
  mechanism: "Production Methods",
  rules: ["methods:contract-and-exceptions", "methods:server-only-grants", "methods:rejected-methods-stay-out", "methods:one-admission", "methods:detectors-and-obligations", "methods:current-real-capture", "methods:verdict-order", "methods:merge-is-not-proof"],
};

const METHODS = "server/methods.mjs"; const GATE = "server/production_gate.mjs"; const CHECKS = "server/method_checks.mjs"; const STUDIO = "server/studio.mjs"; const ORCH = "server/orchestrator.mjs"; const ROUTES = "server/v2_routes.mjs"; const DB = "server/db_store.mjs";
const TREES = "server/git_worktrees.mjs"; const SCENE = "server/godot_capture.mjs"; const UPGRADE = "server/methods_upgrade.mjs";
const PROOF = "server/proof_capture.mjs"; const CRITIC = "server/visual_critic.mjs"; const CARD = "web/pivot_card.js";

/** Body of a function or method whose head matches `re`, brace matched; "" when missing. */
const bodyOf = (src, re) => { const m = re.exec(src); if (!m) return ""; const close = matchParen(src, src.indexOf("(", m.index)); return close < 0 ? "" : blockAfter(src, close); };
const fn = (src, name) => bodyOf(src, new RegExp(`\\n\\s*(?:export\\s+)?(?:async\\s+)?function ${name}\\(`));
const method = (src, name) => bodyOf(src, new RegExp(`\\n\\s+(?:async\\s+)?${name}\\(`));
const before = (src, a, b) => { const i = src.search(a); const j = src.search(b); return i >= 0 && j >= 0 && i < j; };
const PREDICATE_IDS = ["user_approved_greybox", "registered_vector_or_hud", "capture_ladder_rung", "approved_playtest", "no_visual_output", "single_maker_connected", "hard_constraint_single_method", "local_or_supplied_evidence", "bounded_proof_work", "user_continue_unproven", "user_edited_export", "user_supplied_capture", "user_override_unproven"];

export async function run(ctx) {
  const src = (rel) => stripJsComments(ctx.text(rel) || "");
  const methods = src(METHODS); const gate = src(GATE); const checks = src(CHECKS); const studio = src(STUDIO); const orch = src(ORCH); const routes = src(ROUTES); const db = src(DB); const proof = src(PROOF); const critic = src(CRITIC); const card = src(CARD);
  const load = (rel) => import(pathToFileURL(path.join(ctx.root, rel)).href);
  const out = [];
  const check = async (rule, body) => {
    const problems = [];
    try { await body((ok, message) => { if (!ok) problems.push(message); }); } catch (e) { problems.push(`self-test failed: ${e?.message || e}`); }
    out.push(verdict(rule, problems));
  };
  const DRAFT = () => ({ pillars: [{ id: "world", title: "World", methodId: "sprites", candidates: [{ id: "sprites", title: "Sprites" }], observables: [{ id: "real", text: "Real art", level: "must" }] }], obligations: [], rules: [] });
  const RULE = (over = {}, x = {}) => ({ id: "NO-STANDIN", title: "No stand-ins", type: "ban", enforcedBy: "critic", exceptions: [{ id: "hud", predicateId: "registered_vector_or_hud", grantedBy: "blueprint_approval", scope: { paths: ["ui/hud/**"] }, expires: ["contract_change"], requiresInstead: "Look at it", ceiling: "PASS", recordedAs: "waived", ...x }], ...over });

  // MTH-01
  await check("methods:contract-and-exceptions", async (need) => {
    const M = await load(METHODS);
    const test = (rule) => M.validateContract(M.canonicalContract({ ...DRAFT(), rules: [rule] }));
    need(test(RULE()).ok, `${METHODS}: a complete rule must be valid`);
    need(!test(RULE({ exceptions: [] })).ok && !test(RULE({ exceptions: undefined })).ok, `${METHODS}: a rule without exceptions[] must be refused`);
    for (const f of ["id", "predicateId", "grantedBy", "scope", "expires", "requiresInstead", "ceiling", "recordedAs"]) need(!test(RULE({}, { [f]: undefined })).ok, `${METHODS}: an exception without ${f} must be refused`);
    need(!test(RULE({}, { scope: { paths: ["**"] } })).ok, `${METHODS}: a project-wide scope must be refused`);
    need(!test(RULE({ enforcedBy: "detector", detector: { id: "literal_token_in_globs", regex: "a+", literals: ["abc"], globs: ["src/**"] } })).ok, `${METHODS}: a pattern in a detector must be refused`);
    const v = fn(methods, "validateContract");
    need(/!Array\.isArray\(r\.exceptions\) \|\| !r\.exceptions\.length/.test(v), `${METHODS}: validateContract() must demand exceptions[]`);
    need(/for \(const f of EXCEPTION_FIELDS\)/.test(fn(methods, "checkException")), `${METHODS}: checkException() must demand every field`);
    need(/catchAll\(g\.glob\)/.test(fn(methods, "checkScope")), `${METHODS}: checkScope() must refuse the whole project`);
    need(!/\beval\s*\(|new Function|new RegExp|\bspawn|child_process/.test(methods), `${METHODS}: nothing in a contract is ever run or compiled`);
    need(/const same = hash === want;/.test(fn(methods, "checkExportDrift")) && !/JSON\.parse/.test(fn(methods, "checkExportDrift")), `${METHODS}: checkExportDrift() only compares hashes`);
    need(!/JSON\.parse|readFileSync/.test(gate), `${GATE}: policy is read from the database, never from a file`);
    for (const t of ["revisions", "grants", "gates", "attempts", "evidence"]) need(db.includes(`CREATE TABLE IF NOT EXISTS method_${t} (`), `${DB}: the additive table method_${t} is missing`);
    need(/DB_SCHEMA_VERSION = 1;/.test(db), `${DB}: additive tables need no new schema_version`);
  });

  // MTH-02
  await check("methods:server-only-grants", async (need) => {
    const { PREDICATES } = await load(METHODS);
    need(PREDICATE_IDS.every((id) => Object.hasOwn(PREDICATES, id)) && Object.keys(PREDICATES).length === PREDICATE_IDS.length, `${METHODS}: PREDICATES must be exactly the ${PREDICATE_IDS.length} known ones`);
    const issue = fn(gate, "issueGrant");
    need(/x\.grantedBy === "user_click" && userInitiated !== true/.test(issue), `${GATE}: a user_click exception needs the user's click`);
    need(/if \(!x\) throw/.test(issue) && /Object\.keys\(clean\)\.length/.test(issue), `${GATE}: issueGrant() needs an exception of the approved contract and a real scope`);
    need(/g\.revision === rev\.revision && !g\.revokedAt && !\(g\.expiresAt && g\.expiresAt <= now\(\)\)/.test(gate), `${GATE}: a grant ends with its revision, its time or a revoke`);
    need(/!alive\(g, rev\)/.test(fn(gate, "evaluateGrants")), `${GATE}: evaluateGrants() must ask alive() at every use`);
    for (const [rel, text] of [[METHODS, methods], [GATE, gate], [CHECKS, checks], [STUDIO, studio], [ORCH, orch]]) need(!/METHOD_OK/.test(text), `${rel}: a marker in code must never count as permission`);
    need(/matchesGlob\(file, EXPORT_DIR\)/.test(fn(checks, "runDetectors")), `${CHECKS}: a bee's edit of docs/production must be refused`);
    // v2.9.1: worktrees get the approved files, a diff hides them only while unchanged, and a merge leaves them behind
    const trees = src(TREES); const index = src("server/index.mjs"); const merge = fn(trees, "merge");
    need(/createWorktreeManager\(\{ dataDir, productionFiles: /.test(index), "server/index.mjs: worktrees must be created with the approved production files");
    need(/planSeed\(projectPath, root, baseCommit, baseRef\)/.test(fn(trees, "create")) && /worktrees\.syncSeed\(/.test(fn(studio, "prepareWorkspace")), `${TREES}: a new and a resumed worktree must hold the approved production files`);
    for (const name of ["diffStat", "diff"]) need(/await diffBase\(projectPath, workerId, /.test(fn(trees, name)), `${TREES}: ${name}() must compare through diffBase()`);
    need((studio.match(/await worktrees\.diffBase\(/g) || []).length === 2, `${STUDIO}: both diffs of a job must start from diffBase()`);
    need(before(merge, /code: "production_docs_changed"/, /\["add", "-A"/) && before(merge, /strip\.commit\(candidate\)/, /"merge-tree"/) && /msg, what\]/.test(merge), `${TREES}: merge() must refuse a changed production file first, then check and merge the stripped commit`);
    for (const [rel, text] of [["server/index.mjs", index], [STUDIO, studio]]) for (const m of text.matchAll(/worktrees\.merge\([^\n]*/g)) need(/ownFiles: /.test(m[0]), `${rel}: worktrees.merge() needs ownFiles`);
  });

  // MTH-03
  await check("methods:rejected-methods-stay-out", async (need) => {
    need((gate.match(/rejectedIn\(projectId, (?:full|row\.contract)\)/g) || []).length === 2, `${GATE}: saveDraft() and approve() must refuse rejected methods`);
    need(/db\(\)\.pivots\(projectId, pillarId\) >= MAX_PIVOTS/.test(fn(gate, "pivot")) && /target_or_budget_review_required/.test(fn(gate, "pivot")) && /MAX_PIVOTS = 2;/.test(gate), `${GATE}: after two pivots the user decides`);
    need(/rejectedMethods\.includes\(/.test(fn(studio, "refusedEntry")), `${STUDIO}: refusedEntry() must refuse a failed method`);
    need(/const addLeadTasks = \(ctx, entries\) => allowEntries\(ctx, entries\)/.test(studio), `${STUDIO}: addLeadTasks() must hand out allowed briefs only`);
  });

  // MTH-04
  await check("methods:one-admission", async (need) => {
    need(/const pass = admitJob\(project\.id, list\);\s*if \(!pass\.ok\) return/.test(studio), `${STUDIO}: start() must ask the gate`);
    need(/kind: "studio_resume"/.test(studio) && /if \(!pass\.ok\) throw httpError\(409/.test(fn(studio, "resumeJob")), `${STUDIO}: resumeJob() must ask the gate`);
    need(/const pass = admitTask\(ctx, dept, brief, readOnly\);\s*if \(!pass\.ok\)/.test(studio), `${STUDIO}: every task must ask the gate`);
    need(/if \(ctx\.gateMode === "read_only"\) brief\.readOnly = true;/.test(studio), `${STUDIO}: a research job is read-only whatever the Lead planned`);
    need(/kind: "plan_wave", discovery: waveZero/.test(fn(studio, "holdFor")), `${STUDIO}: holdFor() must ask the gate for a Start Work wave`);
    need((orch.match(/this\.studio\?\.holdFor\?\.\((?:project\.id|run\.projectId), \{ dispatch: true, waveZero: isProofWave\(open\.title\) \}\)/g) || []).length === 2, `${ORCH}: startPlanRun() and advancePlanRun() must ask the gate`);
    const workers = method(orch, "runWorkers");
    need(/productionGateOf\(this\.store\)\.admit\(\{[^\n]*kind: "bee", manual: /.test(workers) && /if \(!gateFor\.ok\) \{ blocked\(item, workerId, gateFor\.reason/.test(workers), `${ORCH}: runWorkers() must ask the gate before every bee`);
    need(before(workers, /kind: "bee", manual: /, /this\.launchWorker\(/), `${ORCH}: runWorkers() must ask before it launches`);
    need(/kind: "bee", manual: manual && !approved && !unattended,/.test(workers) && /manual: true, unattended: options\.scheduled === true/.test(orch), `${ORCH}: only a shortcut the user typed just now is manual, never an approved plan or a scheduled task`);
    need(/paths: item\.studio\?\.paths\?\.length \? item\.studio\.paths : \[""\]/.test(workers), `${ORCH}: only a Studio task may use a freed folder, never the Queen's "owns" label`);
    need(/if \(gateFor\.mode === "read_only" && item\.readOnly !== true\) item = \{ \.\.\.item, readOnly: true \};/.test(workers), `${ORCH}: a bee let in as research must be read-only`);
    need(/kind: "workflow" \}\);\s*if \(!gateFor\.ok\) return/.test(routes), `${ROUTES}: a saved workflow must ask the gate`);
    need((studio.match(/\n\s+needOpenGate\(store, [^\n]*"honey_climb"/g) || []).length === 2 && (studio.match(/\n\s+needOpenGate\(store, [^\n]*"ever_buzz"/g) || []).length === 2, `${STUDIO}: Honey Climb and Ever-Buzz must ask at start and at resume`);
    need((studio.match(/launchHold: \(\) => holdReason\(store, orch, \[/g) || []).length === 2, `${STUDIO}: a running climb or marathon must stop when the gate closes`);
    const admit = fn(gate, "admit");
    need(/code: "gate_unreadable"/.test(admit), `${GATE}: an unreadable contract must start nothing`);
    need(before(admit, /hasContract\(projectId\)\) return \{ ok: true, legacy: true/, /if \(manual === true\)/), `${GATE}: a legacy project is always allowed`);
    for (const way of [/if \(proof\?\.pillarId\)/, /coveredByUser\(projectId, paths/]) for (const stop of [/if \(s\.stale\) return no/, /if \(!s\.approved\) return no/, /if \(!s\.resolved\) return no/]) need(before(admit, stop, way), `${GATE}: admit() must refuse an edited, unapproved or undecided contract before any writable way in`);
    need(/\(used\.launches \|\| 0\) >= maxLaunches/.test(fn(gate, "reserveProofLaunch")) && /Math\.min\(v, max\)/.test(fn(gate, "budgetOf")), `${GATE}: the proof budget belongs to the server`);
  });

  // MTH-05
  await check("methods:detectors-and-obligations", async (need) => {
    const { inspectImage, findToken } = await load(CHECKS); const { DETECTORS, validateGlob, matchesGlob } = await load(METHODS);
    need(["literal_token_in_globs", "placeholder_wording_scan", "flat_or_tiny_image", "forbidden_file_kind"].every((id) => Object.hasOwn(DETECTORS, id) && new RegExp(`\\n  ${id}(?:\\(|:)`).test(checks)), `${CHECKS}: the four detectors must exist`);
    need(findToken("draw_rect(a)", "draw_rect") === 0 && findToken("redraw_rects(a)", "draw_rect") === -1, `${CHECKS}: a word is matched as a whole`);
    need(inspectImage(Buffer.alloc(0)).problem === "unreadable", `${CHECKS}: an empty picture is no picture`);
    need(!validateGlob("../x/**").ok && matchesGlob("art/a/b.png", "art/**"), `${METHODS}: globs stay inside the project`);
    need(!/new RegExp|child_process|\bspawn/.test(checks), `${CHECKS}: detectors never build a pattern or start a program`);
    const audit = fn(checks, "auditObligations");
    need(/if \(o\.state !== "final" && !own\) return/.test(audit) && /const gone = files\.filter\(/.test(audit) && /findConsumers\(root, wanted\)/.test(audit), `${CHECKS}: auditObligations() must look for delivery, files on disk and their use`);
    const art = fn(src(UPGRADE), "proposeArt"); need(/skip: isScratch/.test(art) && /auditObligations\(/.test(art) && /entry\(loose, false\)/.test(art), `${UPGRADE}: only art the game uses may be proposed as required, and the proposal must pass the gate's own audit`);
    need(/if \(wt && r\.blocks\.length\) return \{ reject:/.test(fn(studio, "checkMethods")), `${STUDIO}: an Isolated job must refuse a clear stand-in`);
    need(/const methods = checkMethods\([^)]*\);\s*if \(methods\.reject\) throw new Error\(methods\.reject\);\s*const merged = wt \? await integrateWorker\(ctx, wt\) : null;\s*methods\.settle\(\);/.test(studio), `${STUDIO}: the check must run before the work is taken over`);
    need(/!g\.hasContract\(ctx\.projectId\)/.test(fn(studio, "checkMethods")), `${STUDIO}: a legacy project is not checked`);
  });

  // MTH-06
  await check("methods:current-real-capture", async (need) => {
    const rec = fn(gate, "recordVerdict");
    need(/=== rev\.revision && \(cap\.recipeHash \?\? recipe\) === recipe && \(cap\.integrationHash \?\? null\) === \(facts\.integrationHash \?\? null\)/.test(rec), `${GATE}: a proof picture must belong to this revision, recipe and work`);
    need(/if \(c\.blank\) return \["UNVERIFIED"/.test(gate) && /if \(c\.current !== true\) return \["UNVERIFIED"/.test(gate), `${GATE}: a blank or old picture proves nothing`);
    need(/user_supplied_capture/.test(rec) && /addEvidence\(/.test(rec), `${GATE}: a user's picture needs a grant, and every judged picture is kept`);
    need(/validateCaptureCommand\(cmd, \{ resolve: false \}\)/.test(fn(methods, "validateContract")), `${METHODS}: the capture command of a contract must pass validateCaptureCommand()`);
    need(/\(proof \? validateCaptureCommand : validateVerifierCommand\)/.test(src("server/hill_verify.mjs")), "server/hill_verify.mjs: runCapture({ proof: true }) must use validateCaptureCommand()");
    const P = await load(PROOF); const { validateCaptureCommand } = await load("server/hill_verify.mjs");
    const shot = P.buildGodotCaptureCommand({ godotPath: "C:/tools/godot.exe", projectDir: "C:/game", outDir: "C:/out", width: 640, height: 360 }); const words = (shot.command?.args || []).join(" ");
    need(shot.ok && validateCaptureCommand(shot.command, { resolve: false }).ok && /--rendering-driver vulkan/.test(words) && /--write-movie/.test(words) && /--quit-after/.test(words), `${PROOF}: the Godot capture must use the real Vulkan renderer and end by itself`);
    need(/"--windowed", "--single-window", \.\.\.extraArgs/.test(proof) && /--windowed --single-window/.test(words) && ["--fullscreen", "-f", "--maximized", "-m", "--always-on-top", "-t"].every((a) => !P.buildGodotCaptureCommand({ godotPath: "C:/tools/godot.exe", projectDir: "C:/game", outDir: "C:/out", extraArgs: [a] }).ok), `${PROOF}: the Godot capture stays windowed, and no switch may show it`);
    const godot = fn(proof, "captureGodot"); const custom = fn(proof, "captureCommand");
    need(before(godot, /scanWindowCalls\(projectDir\)/, /runCheckCommand\(/) && before(godot, /pickProofScene\(projectDir/, /runCheckCommand\(/) && before(custom, /godotCommandRisk\(v\.command, cwd\)/, /runCmd\(/), `${PROOF}: the fullscreen scan and the scene choice come before every launch, the import included`);
    need((godot.match(/env: CAPTURE_ENV/g) || []).length === 2 && /env: CAPTURE_ENV/.test(custom), `${PROOF}: every capture launch must carry HIVEMIND_CAPTURE`);
    const S = await load(SCENE);
    need(S.windowCallsIn("func a(m):\n\tDisplayServer.window_set_mode(m)\n").length === 1 && S.windowCallsIn(`func a(m):\n\t${S.CAPTURE_GUARD_LINE}\n\tDisplayServer.window_set_mode(m)\n`).length === 0 && S.isMenuLike("ui/title_screen.tscn") && !S.isMenuLike("fight.tscn"), `${SCENE}: an unguarded window call is found, the advised line settles it, and a title scene is no proof`);
    need(!/child_process|\bspawn|writeFile/.test(src(SCENE)), `${SCENE}: it only reads`);
    const seen = fn(proof, "verifyCaptureProvenance");
    for (const [re, what] of [[/"work_changed"/, "work that changed"], [/startedAt/, "an old picture"], [/"wrong_size"/, "a wrong size"], [/blank/, "a blank picture"], [/hasMotion/, "a still picture of a moving part"], [/isReferenceCopy\(/, "a copy of a concept picture"]]) need(re.test(seen), `${PROOF}: verifyCaptureProvenance() must refuse ${what}`);
    need(!/child_process|\bfetch\s*\(|https?:\/\//.test(proof), `${PROOF}: programs start only through the tracked runner, and nothing is downloaded`);
    need(/heavyWorkers\.add\(id\)/.test(fn(src("server/studio_services.mjs"), "heavySlot")) && /acquireSlot: heavySlot/.test(src("server/studio_services.mjs")), "server/studio_services.mjs: a capture must take the heavy-task slot");
    need(/"proof-captures"/.test(src("server/backup_sync.mjs")), "server/backup_sync.mjs: proof-captures is disposable");
  });

  // MTH-07
  await check("methods:verdict-order", async (need) => {
    const { computeVerdict } = await load(GATE); const observables = [{ id: "a", level: "must" }, { id: "b", level: "should" }];
    const say = (a, b, more = {}) => [{ maker: "x", observables: { a, b }, ...more }];
    const good = { capture: { ok: true, blank: false, current: true }, observables, critics: say("meets", "meets") }; const v = (o) => computeVerdict({ ...good, ...o });
    const owed = [{ id: "o", required: true, state: "missing" }];
    need(v({}).verdict === "PASS" && v({ critics: say("meets", "close") }).verdict === "POLISH" && v({ critics: say("unmet", "meets") }).verdict === "IMPLEMENTATION_FIX", `${GATE}: PASS, POLISH and IMPLEMENTATION_FIX`);
    const plateau = v({ critics: say("unmet", "meets"), attempts: { a: 2 } });
    need(plateau.verdict === "METHOD_FAILURE_PIVOT" && plateau.basis === "plateau" && plateau.message.startsWith("two focused fixes did not improve this"), `${GATE}: two fixes without a gain are a plateau`);
    need(v({ critics: say("unmet", "meets"), attempts: { a: 2 }, obligations: owed }).verdict === "MISSING_ASSET", `${GATE}: a missing asset comes before a pivot`);
    need(v({ capture: null, obligations: owed }).verdict === "UNVERIFIED", `${GATE}: without a picture nothing is judged`);
    need(v({ ceilings: [{ predicateId: "p", ceiling: "UNVERIFIED" }] }).verdict === "UNVERIFIED", `${GATE}: a ceiling lowers the verdict`);
    need(!/score/i.test(gate), `${GATE}: a verdict has no scores`);
    need(/fix && \["IMPLEMENTATION_FIX"\]\.includes\(v\.raw\) && v\.open\.includes\(fix\)/.test(fn(gate, "recordVerdict")), `${GATE}: only a focused fix on a valid picture is an attempt`);
    need(/MAX_FOCUSED_FIXES = 2;/.test(gate), `${GATE}: two focused fixes`);
    const C = await load(CRITIC); need([...C.FINDING_STATUS].sort().join() === "cannot_tell,close,meets,misses", `${CRITIC}: the reviewer has four words`);
    need(!/score|confidence/i.test(critic) && !/\d/.test(C.parseFindings(JSON.stringify({ findings: [{ observableId: "a", status: "meets", evidence: "frame_1.png", note: "95% right, 9/10" }] }), [{ id: "a", level: "must" }], ["frame_1.png"]).findings[0].note), `${CRITIC}: the reviewer gives no numbers`);
    let asked = 0; const alone = await C.confirmMethodLimit({ first: { maker: C.makerOf("claude"), methodLimit: true, findings: [] }, seats: [{ id: "claude" }], ask: async () => { asked++; return ""; }, title: "x", observables: [] });
    need(alone.confirmed === false && alone.needs === "human" && asked === 0, `${CRITIC}: the same maker never confirms a method failure`);
  });

  // MTH-08
  await check("methods:merge-is-not-proof", async (need) => {
    const accept = fn(studio, "acceptJob");
    need(/if \(merge && qualityUnproven && confirmQualityUnproven !== true\) throw httpError\(409/.test(accept), `${STUDIO}: merging unproven work needs its own confirmation`);
    need(/const ticks = gateOpen \? pending : \[\];/.test(accept), `${STUDIO}: a closed gate ticks nothing on accept`);
    need(accept && !/setGate|acceptUnproven|recordVerdict|issueGrant/.test(accept), `${STUDIO}: a merge must never touch the gate`);
    need(/if \(ticks\.length && !gate\(\)\.isOpen\(ctx\.projectId\)\)/.test(studio), `${STUDIO}: deferTicks() must refuse ticks while the gate is closed`);
    need(/!productionGateOf\(this\.store\)\.isOpen\(project\.id\)/.test(orch), `${ORCH}: the Queen's own ticks must be refused while the gate is closed`);
    need(/return done\(mandatory \? "unverified" : "passed"/.test(fn(studio, "runWaxSeal")), `${STUDIO}: a skipped required check is never "passed"`);
    need(/sealChecksFor\(cwd, gate\(\)\.approvedChecks\(ctx\.projectId\)\)/.test(fn(studio, "runWaxSeal")), `${STUDIO}: the approved checks run in the Wax Seal`);
    need((studio.match(/\brunProofSeal\(ctx\)/g) || []).length >= 3, `${STUDIO}: the proof seal must run with the Wax Seal, also by hand`);
    need(/confirmQualityUnproven: i\.confirmQualityUnproven === true/.test(routes), `${ROUTES}: accept must pass the user's confirmation on`);
    const okay = fn(gate, "approveProof");
    need(/userInitiated !== true\) throw/.test(okay) && /details\?\.awaitingApproval !== true\) throw/.test(okay) && /captureHash !== g\.details\?\.captureHash\) throw/.test(okay), `${GATE}: only the user approves a passed proof, and only the one they saw`);
    need(/userInitiated !== true\) throw/.test(fn(gate, "switchMethod")), `${GATE}: only the user switches the method`);
    const route = fn(routes, "gateRoute");
    need(/Object\.hasOwn\(USER_EXCEPTIONS,/.test(route) && /\.grants\.some\(\(x\) => x\.id === i\.grantId\)\) throw/.test(route), `${ROUTES}: only listed exceptions, and only this project's grants`);
    need(card && !/window\.open|<dialog|popover|position:\s*fixed|backdrop-filter|will-change/.test(card), `${CARD}: the proof card is plain DOM in the chat`);
    need(card.includes('"Two focused fixes did not improve this"') && /confirmQualityUnproven: true/.test(card), `${CARD}: honest plateau words, and a confirmed merge`);
    const style = (ctx.text("web/styles.css") || "").split("\n").filter((l) => /\.pv-/.test(l)).join("\n");
    need(style && !/backdrop-filter|will-change|position:\s*fixed/.test(style), "web/styles.css: the proof card makes no extra layers");
  });
  return out;
}
