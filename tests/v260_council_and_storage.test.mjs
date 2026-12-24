// v2.6.0 Wave A1: Review Council engine, Studio ownership / presets / SQLite storage and in-place scoped snapshots.
// Council seats are in-memory mocks (no CLI is started). Databases and project folders live in os.tmpdir().
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DB_FILENAME, DB_SCHEMA_VERSION, openDatabase, readFullState, readMeta, writeFullState, queryUsageSummary } from "../server/db_store.mjs";
import { createCouncilEngine, createSharedPlan, extractCouncilPatch, isCouncilRunOutdated, mergeSharedPlan, selectCouncilSeats, tallyCouncilVotes, DEFAULT_COUNCIL_WEIGHTS } from "../server/council.mjs";
import { departmentsOverlap, effectiveAuditChanges, normalizeDeptPath, resolveOwner, scanRepoForSuggestions, validateOwnership, MAX_OWNED_PATHS_PER_DEPT } from "../server/studio_ownership.mjs";
import { buildDepartmentsFromPreset, createCustomDepartment, CODE_ONLY_SUFFIX, STUDIO_ADDONS, STUDIO_ICON_PALETTE, STUDIO_PRESETS } from "../server/studio_presets.mjs";
import { createStudioStore, recordUsageEvent, PAUSED_ON_RESTART, STUDIO_MEMORY_MAX_ACTIVE, STUDIO_MEMORY_MAX_CHARS } from "../server/studio_store.mjs";
import { compareSnapshot, createScopedSnapshots, createSnapshot, inspectRestoreJournal, pruneClosedSnapshots, restoreSelectedFiles, rollbackClimbAttempt, safeRelFile, scanOwnedFiles, SNAPSHOT_DIR } from "../server/scoped_snapshots.mjs";
import { collectAttachmentRefs, createStorageHygiene } from "../server/storage_hygiene.mjs";
import { StateStore } from "../server/state_store.mjs";
import { createEncryptedBackup, decryptBackupFile, BACKUP_DISPOSABLE_STUDIO, BACKUP_STORES } from "../server/backup_sync.mjs";

const temps = [];
const closers = [];
const tmp = (name) => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `hmd-v260-${name}-`))); temps.push(d); return d; };
after(() => {
  for (const c of closers) { try { c(); } catch { /* already closed */ } }
  for (const d of temps) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } }
});
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const put = (root, rel, text) => { const p = path.join(root, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p; };
const read = (root, rel) => fs.readFileSync(path.join(root, rel), "utf8");
function openStudio(opts = {}) {
  const dir = tmp("db");
  const { db } = openDatabase(path.join(dir, DB_FILENAME));
  closers.push(() => db.close());
  return { dir, db, store: createStudioStore(db, { dataDir: dir, ...opts }) };
}

// ================================================================================================ council
const fence = (o) => `My answer.\n\n\`\`\`council-patch\n${JSON.stringify(o, null, 2)}\n\`\`\`\n`;
const patchOf = (choice, sections, signoff = { status: "APPROVE", reason: "fine" }) => ({ vote: { choice, evidence: ["a.mjs:1"], reason: `because ${choice}` }, sections, signoff });
const SAME = { decision: "Ship it", evidence: "Tests pass", roadmap: "1. Merge", risks: "None known" };
/** Engine whose seats answer from script[round](seatId); every call is recorded. */
function mockCouncil(script, over = {}) {
  const calls = [];
  const engine = createCouncilEngine({
    runSeat: async (req) => { calls.push(req); return script[req.round]?.(req.seat.id, req) ?? `${req.round} answer of ${req.seat.id}`; },
    getQueenSeat: () => ({ providerId: "claude", model: "claude-opus-5-6" }),
    ...over,
  });
  return { engine, calls, of: (round) => calls.filter((c) => c.round === round) };
}
const base = { projectId: "p1", threadId: "t1", topic: "Ship the parser?", contextText: "EVIDENCE-TEXT-42" };

describe("council: seats and cost", () => {
  const ids = (o) => selectCouncilSeats(o).seats.map((s) => s.id);
  test("Opus Queen -> Fable, Astra, Neon; Fable Queen -> Opus fills in", () => {
    assert.deepEqual(ids({ queen: { providerId: "claude", model: "claude-opus-5-6" } }), ["fable", "codex", "gemini"]);
    assert.deepEqual(ids({ queen: { providerId: "claude", model: "claude-fable-5-2" } }), ["codex", "gemini", "claude"]);
    assert.deepEqual(ids({ queen: "gemini" }), ["fable", "codex", "claude"]);
    assert.equal(ids({ queen: { providerId: "gclaude", model: "" }, requested: ["claude", "codex"] }).join(), "codex", "the same model through another provider is still the Queen");
  });
  test("the untouched stored default gets the new seats; a user's own list is respected and never topped up", () => {
    assert.deepEqual(ids({ queen: "claude", settings: { council: { seats: ["fable", "codex", "gclaude"] } } }), ["fable", "codex", "gemini"]);
    assert.deepEqual(ids({ queen: "claude", settings: { council: { seats: ["codex", "qwen"] } } }), ["codex", "qwen"]);
    assert.deepEqual(ids({ queen: "codex", settings: { council: { seats: ["codex", "qwen"] } } }), ["qwen"]);
  });
  test("legacy seats move once; Settings saving the whole block is no choice; a real choice of the old list sticks", () => {
    const old = ["fable", "codex", "gclaude"]; const boot = (dir, settings) => { if (settings) fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ version: 1, settings })); const s = new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "swarm.json"), storage: "json" }); closers.push(() => s.close?.()); return s; };
    const dir = tmp("seats"); const s = boot(dir, { council: { seats: old, quick: ["codex"] } });
    assert.deepEqual([s.state.settings.council.seats, s.state.settings.councilSeatsUserEdited], [["fable", "codex", "gemini"], false]);
    s.updateSettings({ council: { seats: ["fable", "codex", "gemini"], quick: ["claude"] } }); assert.equal(s.state.settings.councilSeatsUserEdited, false, "the seats did not change");
    s.updateSettings({ council: { seats: old, quick: ["claude"] } }); assert.equal(s.state.settings.councilSeatsUserEdited, true);
    assert.deepEqual(selectCouncilSeats({ settings: s.state.settings, queen: "qwen" }).seats.map((x) => x.id), old, "now it is the user's own list");
    s.saveNow?.(); s.flush?.(); assert.deepEqual(boot(dir).state.settings.council.seats, old, "and it is never migrated again");
    const own = boot(tmp("own"), { council: { seats: ["codex", "qwen"], quick: ["codex"] } }).state.settings; assert.deepEqual([own.council.seats, own.councilSeatsUserEdited], [["codex", "qwen"], true]);
    assert.equal(boot(tmp("new")).state.settings.councilSeatsUserEdited, false);
  });
  test("SAVE locks and missing CLIs are skipped with a reason", () => {
    const r = selectCouncilSeats({ queen: "qwen", providers: { fable: { prio: "save" }, codex: { available: false }, gemini: {}, claude: {} } });
    assert.deepEqual(r.seats.map((s) => s.id), ["gemini", "claude"]);
    assert.deepEqual(r.excluded, [{ id: "fable", reason: "save_lock" }, { id: "codex", reason: "unavailable" }]);
    assert.equal(ids({ queen: "claude", providers: {} }).length, 3, "no discovery result yet is not 'nothing installed'");
  });
  test("estimateCost quotes seats x 3 rounds before anything runs", () => {
    const { engine, calls } = mockCouncil({});
    const c = engine.estimateCost({});
    assert.equal(c.seatsCount, 3); assert.equal(c.rounds, 3); assert.equal(c.minHighCalls, 9);
    assert.match(c.note, /9 High calls.*12/);
    assert.equal(engine.estimateCost({ seats: ["codex", "gemini"] }).minHighCalls, 6);
    assert.equal(calls.length, 0);
  });
});

describe("council: patches, votes and merging", () => {
  test("extractCouncilPatch: last valid block wins, inner code fences survive, junk is null", () => {
    const inner = { ...patchOf("GO", { decision: "Use ```js\ncode\n``` here" }) };
    assert.match(extractCouncilPatch(fence(inner)).sections.decision, /```js/);
    assert.equal(extractCouncilPatch(fence(patchOf("OLD", SAME)) + fence(patchOf("NEW", SAME))).vote.choice, "NEW");
    assert.equal(extractCouncilPatch(fence(patchOf("OK", SAME)) + "```council-patch\n{broken\n```\n").vote.choice, "OK");
    assert.equal(extractCouncilPatch(fence(patchOf("CRLF", SAME)).replace(/\n/g, "\r\n")).vote.choice, "CRLF");
    assert.equal(extractCouncilPatch("```council-patch\n" + JSON.stringify(patchOf("CUT", SAME))).vote.choice, "CUT", "missing closing fence");
    for (const bad of ["", null, "no block", "```json\n{}\n```", "```council-patch\n[]\n```"]) assert.equal(extractCouncilPatch(bad), null);
    assert.equal(extractCouncilPatch(fence({ sections: { risks: ["one", "two"] } })).sections.risks, "- one\n- two");
  });
  test("weighted tally shows the headcount, the score and every holdout", () => {
    const t = tallyCouncilVotes([{ seat: "fable", choice: "Ship" }, { seat: "codex", choice: "ship." }, { seat: "gemini", choice: "Wait", reason: "no load test" }], DEFAULT_COUNCIL_WEIGHTS);
    assert.equal(t.headcount, "2-1"); assert.equal(t.winner, "Ship");
    assert.deepEqual(t.weighted, { for: 124, total: 183, pct: 67.8 });
    assert.deepEqual(t.holdouts, [{ seat: "gemini", choice: "Wait", reason: "no load test" }]);
    assert.equal(t.unanimous, false); assert.equal(t.approved, true);
  });
  test("a DISSENT signoff counts against, a missing vote is never agreement, an exact tie has no winner", () => {
    const d = tallyCouncilVotes([{ seat: "fable", choice: "Ship" }, { seat: "codex", choice: "Ship", signoff: { status: "DISSENT", reason: "unsafe" } }, { seat: "gemini" }]);
    assert.equal(d.headcount, "1-1"); assert.equal(d.holdouts[0].reason, "unsafe");
    assert.deepEqual(d.abstained.map((a) => a.seat), ["gemini"]); assert.equal(d.unanimous, false);
    const tie = tallyCouncilVotes([{ seat: "fable", choice: "A" }, { seat: "codex", choice: "B" }]);
    assert.equal(tie.tie, true); assert.equal(tie.winner, null); assert.equal(tie.approved, false);
  });
  test("mergeSharedPlan keeps a real split side by side and does not mutate its input", () => {
    const start = createSharedPlan([{ id: "fable" }, { id: "codex" }]);
    const p = (seat, d) => ({ seat, patch: extractCouncilPatch(fence(patchOf("X", { decision: d }))) });
    const v1 = mergeSharedPlan(start, "3A", [p("fable", "Use A"), p("codex", "Use B")]);
    assert.equal(start.version, 0); assert.equal(v1.sections.decision.status, "conflict");
    const v2 = mergeSharedPlan(v1, "3B", []);
    assert.equal(v2.sections.decision.status, "split");
    assert.match(v2.sections.decision.text, /\[fable\] Use A[\s\S]*\[codex\] Use B/);
  });
});

describe("council: three collaborative rounds", () => {
  test("unanimous: sections merge by themselves, 9 calls, all read-only, no Pass 3B", async () => {
    const { store } = openStudio();
    const { engine, calls, of } = mockCouncil({ "3A": () => fence(patchOf("Ship", SAME)) }, { store });
    const r = await engine.runCouncil({ ...base, targetHash: "h1", directiveIds: ["dir_1"] });
    assert.equal(r.ok, true); assert.equal(calls.length, 9); assert.equal(of("3B").length, 0);
    assert.ok(calls.every((c) => c.readOnly === true && c.effort === "high"));
    assert.equal(new Set(of("1").map((c) => c.prompt)).size, 1, "every seat gets the identical frozen evidence");
    for (const c of calls) assert.match(c.prompt, /EVIDENCE-TEXT-42/);
    for (const c of of("2")) for (const s of ["fable", "codex", "gemini"]) assert.ok(c.prompt.includes(`1 answer of ${s}`), "verbatim Round 1 answers");
    assert.ok(Object.values(r.plan.sections).every((s) => s.status === "agreed"));
    assert.equal(r.tally.headcount, "3-0"); assert.equal(r.tally.unanimous, true); assert.deepEqual(r.holdouts, []);
    const saved = engine.getRun(r.runId);
    assert.equal(saved.status, "done"); assert.equal(saved.targetHash, "h1"); assert.equal(saved.result.plan.sections.decision.text, "Ship it");
    assert.equal(isCouncilRunOutdated(saved, "h1"), false); assert.equal(isCouncilRunOutdated(saved, "h2"), true);
    const [row] = engine.listRuns("p1");
    assert.equal(row.id, r.runId); assert.equal(row.result, undefined); assert.match(row.headline, /Ship \(3-0/);
    assert.deepEqual(engine.listRuns("other"), []);
  });

  test("seats of a round run in parallel", async () => {
    let live = 0; let peak = 0;
    const engine = createCouncilEngine({ getQueenSeat: () => "claude", runSeat: async ({ round }) => { live++; peak = Math.max(peak, live); await new Promise((r) => setTimeout(r, 15)); live--; return round === "3A" ? fence(patchOf("Ship", SAME)) : "x"; } });
    await engine.runCouncil(base);
    assert.equal(peak, 3);
  });

  test("conflict: every seat co-edits in Pass 3B and the holdout stays visible", async () => {
    const { engine, of } = mockCouncil({
      "3A": (s) => fence(patchOf(s === "gemini" ? "Wait" : "Ship", { ...SAME, decision: `Plan of ${s}` })),
      "3B": (s) => fence(s === "gemini"
        ? { resolutions: { decision: { action: "REVISE", text: "Wait a week", reason: "load test missing" } }, vote: { choice: "Wait", reason: "load test missing" }, signoff: { status: "DISSENT", reason: "load test missing" } }
        : { resolutions: { decision: s === "fable" ? { action: "APPROVE" } : { action: "ACCEPT_SEAT", seat: "fable" } }, vote: { choice: "Ship" }, signoff: { status: "APPROVE" } }),
    });
    const r = await engine.runCouncil(base);
    assert.equal(of("3B").length, 3, "never one model writing the final plan alone");
    for (const c of of("3B")) for (const s of ["fable", "codex", "gemini"]) assert.ok(c.prompt.includes(`Plan of ${s}`));
    assert.equal(r.plan.sections.decision.status, "majority"); assert.equal(r.plan.sections.decision.text, "Plan of fable");
    assert.equal(r.plan.sections.roadmap.status, "agreed");
    assert.equal(r.tally.headcount, "2-1"); assert.equal(r.tally.weighted.for, 124); assert.equal(r.tally.weighted.total, 183);
    assert.deepEqual(r.holdouts, [{ seat: "gemini", choice: "Wait", reason: "load test missing" }]);
    assert.deepEqual(r.sectionHoldouts, [{ section: "decision", seat: "gemini", reason: "load test missing" }]);
  });

  test("a seat that fails later is reported as abstained, not counted as agreement", async () => {
    const { engine } = mockCouncil({ "3A": (s) => { if (s === "codex") throw new Error("quota reached"); return fence(patchOf("Ship", SAME)); }, "3B": (s) => { if (s === "codex") throw new Error("quota reached"); return fence(patchOf("Ship", SAME)); } });
    const r = await engine.runCouncil(base);
    assert.equal(r.ok, true); assert.equal(r.tally.headcount, "2-0"); assert.equal(r.tally.unanimous, false);
    assert.deepEqual(r.tally.abstained.map((a) => a.seat), ["codex"]);
    assert.ok(r.failures.some((f) => f.seat === "codex" && /quota/.test(f.reason)));
  });

  test("one usable patch is not a council: the run fails instead of publishing a one-model plan", async () => {
    const only = (s) => (s === "fable" ? fence(patchOf("Ship", SAME)) : "no block here");
    const r = await mockCouncil({ "3A": only, "3B": only }).engine.runCouncil(base);
    assert.equal(r.ok, false); assert.equal(r.status, "failed"); assert.equal(r.error, "round3_quorum");
  });

  test("cancel stops at once, even when a seat ignores the signal, and is stored as cancelled", async () => {
    const { store } = openStudio();
    const ac = new AbortController();
    const engine = createCouncilEngine({ store, getQueenSeat: () => "claude", runSeat: () => { setTimeout(() => ac.abort(), 5); return new Promise(() => {}); } });
    const r = await engine.runCouncil({ ...base, signal: ac.signal });
    assert.equal(r.status, "cancelled"); assert.equal(engine.getRun(r.runId).status, "cancelled");
  });

  test("no available seat: refused before any call", async () => {
    const { engine, calls } = mockCouncil({}, { getProviders: () => ({ fable: { prio: "save" } }) });
    const r = await engine.runCouncil(base);
    assert.equal(r.error, "no_council_seats"); assert.equal(calls.length, 0);
  });
});

// ================================================================================================ ownership
describe("studio ownership", () => {
  const CI = { caseInsensitive: true };
  const config = {
    departments: [{ id: "world", owns: ["world"] }, { id: "weather", owns: ["world/weather/**"] }, { id: "old", owns: ["legacy"], archived: true }],
    sharedPaths: ["world/weather/shared", ".uproject"],
  };
  test("shared deny layer first, then the deepest whole-segment prefix, else the Queen", () => {
    const own = (p) => resolveOwner(p, config, CI);
    assert.equal(own("world/terrain/a.cpp").deptId, "world");
    assert.equal(own("World\\Weather\\Rain.cpp").deptId, "weather");
    assert.deepEqual([own("world/weather/shared/x.h").owner, own("world/weather/shared/x.h").reason], ["queen", "shared"]);
    assert.deepEqual(own("worldgen/a.cpp"), { owner: "queen", deptId: null, reason: "unowned" });
    assert.equal(own("legacy/a.cpp").reason, "unowned", "archived departments own nothing");
    assert.equal(own("MyGame.uproject").reason, "shared");
    assert.equal(own("../secrets.txt").reason, "invalid_path");
    assert.equal(resolveOwner("World/a.cpp", config, { caseInsensitive: false }).reason, "unowned");
  });
  test("paths: trailing /** stripped, everything unsafe rejected", () => {
    assert.equal(normalizeDeptPath("./Source\\Game/**").path, "Source/Game");
    assert.equal(normalizeDeptPath("src/").path, "src");
    for (const [bad, code] of [["src/*", "wildcard"], ["**", "wildcard"], ["a/**/b", "wildcard"], ["sr?", "wildcard"], ["a/../b", "parent_traversal"], ["C:/x", "absolute_path"], ["\\\\srv\\share", "absolute_path"], ["/etc", "absolute_path"], ["ab:stream", "colon"], ["a\u0000b", "control_characters"], ["src\n", "control_characters"], ["", "empty"], [".", "empty"], ["a//b", "bad_segment"], ["Config.", "bad_segment"], [7, "not_a_string"]]) {
      const r = normalizeDeptPath(bad);
      assert.equal(r.ok, false, String(bad)); assert.equal(r.error, code, String(bad)); assert.ok(r.message);
    }
  });
  test("validateOwnership: duplicates, shared nesting and the 64-folder limit are errors, never tie-breaks", () => {
    const dup = { departments: [{ id: "a", name: "A", owns: ["src/x"] }, { id: "b", name: "B", owns: ["SRC/x"] }] };
    assert.deepEqual(validateOwnership(dup, CI).errors.map((e) => [e.code, e.deptId, e.conflictsWith]), [["duplicate_path", "b", "a"]]);
    assert.equal(validateOwnership(dup, { caseInsensitive: false }).ok, true);
    const c = resolveOwner("src/x/f.js", dup, CI);
    assert.deepEqual([c.owner, c.reason, c.conflicts], ["queen", "conflict", ["a", "b"]]);
    assert.equal(validateOwnership({ departments: [{ id: "a", owns: ["Config/sub"] }], sharedPaths: ["Config"] }, CI).errors[0].code, "inside_shared");
    assert.equal(validateOwnership(config, CI).ok, true, "a shared folder inside a department is fine");
    const many = Array.from({ length: MAX_OWNED_PATHS_PER_DEPT + 1 }, (_, i) => `d${i}`);
    const r = validateOwnership({ departments: [{ id: "a", owns: many }] });
    assert.equal(r.errors[0].code, "too_many_paths"); assert.equal(r.departments[0].owns.length, 65, "nothing is cut off");
    assert.equal(validateOwnership({ departments: [{ id: "a", owns: many.slice(1) }] }).ok, true);
  });
  test("the write audit rejects a parent editing inside a child department, both sides of a rename included", () => {
    const r = effectiveAuditChanges(["world/a.cpp", { relPath: "world/weather/b.cpp" }, { from: "world/c.cpp", to: "world/weather/c.cpp" }], "world", config, CI);
    assert.equal(r.ok, false); assert.deepEqual(r.allowed, ["world/a.cpp", "world/c.cpp"]);
    assert.deepEqual(r.violations.map((v) => [v.path, v.owner]), [["world/weather/b.cpp", "weather"], ["world/weather/c.cpp", "weather"]]);
    assert.equal(departmentsOverlap({ owns: ["world"] }, { owns: ["world/weather"] }), true);
    assert.equal(departmentsOverlap({ owns: ["world"] }, { owns: ["worldgen"] }), false);
  });
  test("repo scanner: deterministic, bounded, skips build output, changes nothing", () => {
    const d = tmp("scan");
    put(d, "MyGame.uproject", "{}");
    for (const m of ["Combat", "Weather", "UI"]) for (let i = 0; i < 3; i++) put(d, `Source/MyGame/${m}/f${i}.cpp`, "x");
    put(d, "Source/MyGame/MyGame.Build.cs", "x");
    put(d, "Plugins/Quests/Quests.uplugin", "{}"); put(d, "Plugins/Quests/Source/q.cpp", "x");
    for (const s of ["Binaries", "Intermediate", "Saved", "DerivedDataCache", "node_modules", "dist"]) put(d, `${s}/junk.cpp`, "x");
    const list = () => fs.readdirSync(d, { recursive: true }).sort().join();
    const before = list();
    const r = scanRepoForSuggestions(d);
    assert.deepEqual(scanRepoForSuggestions(d), r); assert.equal(list(), before);
    assert.equal(r.kind, "unreal");
    assert.deepEqual(r.suggestions.map((s) => s.path).sort(), ["Plugins/Quests", "Source/MyGame/Combat", "Source/MyGame/UI", "Source/MyGame/Weather"]);
    assert.equal(r.sourceFiles, 11); assert.equal(r.coveragePct, 91); assert.deepEqual(r.leftovers, ["Source/MyGame/MyGame.Build.cs"]);
    for (let i = 0; i < 20; i++) put(d, `src/mod${i}/a.js`, "x");
    assert.equal(scanRepoForSuggestions(d).suggestions.length, 12);
    assert.equal(scanRepoForSuggestions(path.join(d, "missing")).ok, false);
  });
});

// ================================================================================================ presets
describe("studio presets", () => {
  const SHAPE = ["archived", "climbMode", "icon", "id", "memoryMode", "modelPin", "name", "owns", "scope", "sort", "specialty"];
  test("9 / 4 / 4 / 0 departments in one plain shape with fresh ids", () => {
    const counts = Object.fromEntries(Object.keys(STUDIO_PRESETS).map((k) => [k, buildDepartmentsFromPreset(k).length]));
    assert.deepEqual(counts, { game_dev: 9, desktop_app: 4, web_app: 4, blank: 0 });
    const a = buildDepartmentsFromPreset("game_dev");
    for (const d of a) assert.deepEqual(Object.keys(d).sort(), SHAPE);
    assert.equal(new Set([...a, ...buildDepartmentsFromPreset("game_dev")].map((d) => d.id)).size, 18);
    assert.deepEqual(JSON.parse(JSON.stringify(STUDIO_PRESETS)), STUDIO_PRESETS);
  });
  test("add-ons: code-only suffix where promised, no procedural generation, all icons in the palette", () => {
    const all = [...STUDIO_ADDONS, ...Object.values(STUDIO_PRESETS).flatMap((p) => p.departments)];
    for (const id of ["animation", "audio", "rendering", "world"]) assert.ok(all.find((d) => d.id === id).scope.endsWith(CODE_ONLY_SUFFIX), id);
    assert.ok(!all.some((d) => /procedural/i.test(d.name)));
    assert.ok(all.every((d) => STUDIO_ICON_PALETTE.includes(d.icon)));
    for (const p of Object.values(STUDIO_PRESETS)) assert.equal(validateOwnership({ departments: p.departments, sharedPaths: p.sharedPaths }).ok, true);
  });
  test("selected keys + repo scan fill the folders; add-ons beat their parent; shared folders stay with the Queen", () => {
    const repoScan = { suggestions: [{ path: "Source/G/Combat" }, { path: "Source/G/Spells" }, { path: "Source/G/Mystery" }, { path: "Content/UI" }] };
    const r = buildDepartmentsFromPreset("game_dev", { selectedKeys: ["combat", "ui", "magic"], repoScan });
    assert.deepEqual(r.map((d) => [d.name, d.owns]), [["Combat & Abilities", ["Source/G/Combat"]], ["UI & HUD", []], ["Magic & Spells", ["Source/G/Spells"]]]);
    assert.deepEqual(buildDepartmentsFromPreset("game_dev", { selectedKeys: [] }), []);
    assert.throws(() => buildDepartmentsFromPreset("nope"), /Unknown Studio preset/);
    assert.throws(() => buildDepartmentsFromPreset("web_app", { selectedKeys: ["nope"] }), /Unknown department template/);
  });
  test("custom departments validate their fields", () => {
    assert.deepEqual(createCustomDepartment({ name: " Lore ", owns: ["docs/lore/**"] }).owns, ["docs/lore"]);
    assert.throws(() => createCustomDepartment({ name: " " }), /name/);
    assert.throws(() => createCustomDepartment({ name: "X", owns: ["*"] }), /wildcard/);
  });
});

// ================================================================================================ studio store
describe("studio store: departments", () => {
  test("additive schema: version stays 1 and whole-state saves never touch Studio rows", () => {
    const { dir, db, store } = openStudio();
    const id = store.createDepartment({ projectId: "p", name: "Core" }).department.id;
    const st = { threads: [{ id: "t" }], messages: { t: [] }, projects: [], workers: [] };
    writeFullState(db, st);
    assert.deepEqual(readFullState(db), st);
    assert.equal(DB_SCHEMA_VERSION, 1); assert.equal(readMeta(db).schema_version, "1");
    assert.equal(store.getDepartment(id).name, "Core");
    db.close();
    const re = openDatabase(path.join(dir, DB_FILENAME)); closers.push(() => re.db.close());
    assert.equal(createStudioStore(re.db).getDepartment(id).name, "Core");
  });
  for (const n of [0, 1, 3, 8, 30, 50]) {
    test(`${n} departments: no cap anywhere`, () => {
      const { store } = openStudio();
      for (let i = 0; i < n; i++) assert.equal(store.createDepartment({ projectId: "p", name: `D${i}`, owns: [`src/d${i}`] }).ok, true);
      const list = store.listDepartments("p");
      assert.equal(list.length, n); assert.deepEqual(list.map((d) => d.name), Array.from({ length: n }, (_, i) => `D${i}`));
      assert.equal(store.getStudioSummary("p").departmentCount, n);
      if (n) assert.equal(resolveOwner(`src/d${n - 1}/a.js`, { departments: list }).deptId, list.at(-1).id);
    });
  }
  test("rename keeps the id, thread and memory; preset departments store as is", () => {
    const { store } = openStudio();
    const [t] = buildDepartmentsFromPreset("web_app");
    const { department: d } = store.createDepartment({ projectId: "p", ...t, threadId: "th1", modelPin: { providerId: "codex" } });
    assert.equal(d.id, t.id); assert.deepEqual(d.modelPin, { providerId: "codex" });
    store.addMemory({ deptId: d.id, text: "Uses tabs" });
    const r = store.updateDepartment(d.id, { name: "Web UI", icon: "🎯", id: "hacked", projectId: "other" });
    assert.deepEqual([r.department.id, r.department.name, r.department.projectId, r.department.threadId], [t.id, "Web UI", "p", "th1"]);
    assert.deepEqual(store.listActiveMemory(d.id).map((m) => m.text), ["Uses tabs"]);
    assert.throws(() => store.updateDepartment(d.id, { nmae: "typo" }), /unknown field/);
  });
  test("two active departments can never store the same folder; archiving frees it", () => {
    const { store } = openStudio();
    const a = store.createDepartment({ projectId: "p", name: "A", owns: ["src/x"] }).department;
    const clash = store.createDepartment({ projectId: "p", name: "B", owns: ["src/x"] });
    assert.equal(clash.error, "ownership_conflict"); assert.equal(clash.errors[0].code, "duplicate_path");
    assert.equal(store.createDepartment({ projectId: "p2", name: "B", owns: ["src/x"] }).ok, true, "another project is unrelated");
    store.archiveDepartment(a.id);
    assert.equal(store.listDepartments("p").length, 0); assert.equal(store.listDepartments("p", { includeArchived: true })[0].archived, true);
    assert.equal(store.createDepartment({ projectId: "p", name: "B", owns: ["src/x"] }).ok, true);
    assert.equal(store.archiveDepartment(a.id, false).error, "ownership_conflict", "restoring it would create a duplicate");
  });
});

describe("studio store: memory", () => {
  const withDept = () => { let t = 1000; const s = openStudio({ now: () => t++ }); return { ...s, id: s.store.createDepartment({ projectId: "p", name: "World", owns: ["world"] }).department.id }; };
  test("40 active entries: unpinned overflow is archived, the 41st pin is refused", () => {
    const { store, id } = withDept();
    for (let i = 0; i < 41; i++) assert.equal(store.addMemory({ deptId: id, text: `note ${i}` }).ok, true);
    assert.equal(store.listActiveMemory(id).length, STUDIO_MEMORY_MAX_ACTIVE);
    assert.deepEqual(store.listArchivedMemory(id).map((m) => m.text), ["note 0"], "archived, not lost");
    for (let i = 0; i < 40; i++) assert.equal(store.addMemory({ deptId: id, text: `pin ${i}`, pinned: true }).ok, true);
    const refused = store.addMemory({ deptId: id, text: "pin 41", pinned: true });
    assert.deepEqual([refused.ok, refused.error], [false, "memory_pin_cap"]);
    assert.equal(store.listActiveMemory(id).length, 40); assert.equal(store.listArchivedMemory(id).length, 41);
  });
  test("8,000 character cap", () => {
    const { store, id } = withDept();
    assert.equal(store.addMemory({ deptId: id, text: "x".repeat(STUDIO_MEMORY_MAX_CHARS + 1) }).error, "memory_too_long");
    store.addMemory({ deptId: id, text: "a".repeat(5000) });
    assert.equal(store.addMemory({ deptId: id, text: "b".repeat(5000) }).archived.length, 1);
    store.pinMemory(store.listActiveMemory(id)[0].id);
    assert.equal(store.addMemory({ deptId: id, text: "c".repeat(5000) }).error, "memory_char_cap");
    assert.equal(store.listActiveMemory(id).length, 1);
  });
  test("supersede keeps the old version and links it", () => {
    const { store, id } = withDept();
    const m = store.addMemory({ deptId: id, text: "Port 80", paths: ["world"], pinned: true }).memory;
    const r = store.supersedeMemory(m.id, { text: "Port 81" });
    assert.deepEqual([r.memory.text, r.memory.pinned, r.memory.paths], ["Port 81", true, ["world"]]);
    assert.equal(store.listArchivedMemory(id)[0].supersededBy, r.memory.id);
    assert.equal(store.supersedeMemory(m.id, { text: "again" }).error, "already_superseded");
  });
  test("split: new permanent id, folders move, only checked and path-matched memory goes along", () => {
    const { store, id } = withDept();
    const add = (text, paths) => store.addMemory({ deptId: id, text, paths, source: "bee" }).memory.id;
    const rain = add("rain", ["world/weather/rain.cpp"]); const fog = add("fog", ["world/weather"]); const sand = add("sand", ["world/desert"]);
    const both = add("both", ["world/weather/a", "world/desert"]);
    assert.deepEqual(store.previewSplitMemory(id, ["world/weather"]).map((m) => m.id).sort(), [rain, fog, both].sort());
    const r = store.splitDepartment(id, { name: "Weather", paths: ["world/weather"], memoryIds: [rain, sand, both] });
    assert.equal(r.ok, true); assert.notEqual(r.department.id, id); assert.deepEqual(r.skippedMemory, [sand]);
    const child = store.listActiveMemory(r.department.id);
    assert.deepEqual(child.map((m) => m.text).sort(), ["both", "rain"]); assert.ok(child.every((m) => /^split:World \(.+\) \| bee$/.test(m.source)));
    assert.deepEqual(store.listActiveMemory(id).map((m) => m.text), ["fog", "sand", "both"]);
    const cfg = { departments: store.listDepartments("p") };
    assert.equal(resolveOwner("world/weather/x", cfg).deptId, r.department.id); assert.equal(resolveOwner("world/x", cfg).deptId, id);
    assert.equal(store.splitDepartment(id, { name: "Z", paths: ["elsewhere"] }).error, "path_not_owned");
    const again = store.splitDepartment(id, { name: "Dup", paths: ["world/weather"] });
    assert.equal(again.error, "ownership_conflict"); assert.deepEqual(store.getDepartment(id).owns, ["world"], "a refused split rolls back");
  });
  test("merge: attribution kept, overflow archived instead of dropped, waiting tasks follow", () => {
    const { store, id } = withDept();
    const b = store.createDepartment({ projectId: "p", name: "Weather", owns: ["sky"] }).department.id;
    for (let i = 0; i < 30; i++) { store.addMemory({ deptId: id, text: `w${i}` }); store.addMemory({ deptId: b, text: `s${i}`, pinned: i === 0 }); }
    const task = store.addTask({ jobId: "j", deptId: b, brief: "do" }).task.id;
    const claim = store.claimTask(task, "bee");
    assert.equal(store.mergeDepartments(b, id).error, "department_busy");
    store.releaseTask(task, claim.claimToken);
    const r = store.mergeDepartments(b, id);
    assert.equal(r.ok, true); assert.deepEqual(r.department.owns, ["world", "sky"]); assert.equal(r.archivedMemory.length, 20);
    const active = store.listActiveMemory(id); const archived = store.listArchivedMemory(id);
    assert.equal(active.length, 40); assert.equal(archived.length, 20);
    assert.ok(active.some((m) => m.text === "s0" && m.pinned)); assert.ok(active.some((m) => m.text === "s29"));
    assert.ok([...active, ...archived].filter((m) => m.text[0] === "s").every((m) => m.source.startsWith("merged:Weather (")));
    assert.equal(store.getDepartment(b).archived, true); assert.equal(store.getTask(task).deptId, id);
  });
  test("delete: memory needs a destination or an explicit discard", () => {
    const { store, id } = withDept();
    const b = store.createDepartment({ projectId: "p", name: "B" }).department.id;
    store.addMemory({ deptId: id, text: "keep me" });
    assert.equal(store.deleteDepartment(id).error, "memory_needs_destination"); assert.ok(store.getDepartment(id));
    assert.equal(store.deleteDepartment(id, { mergeIntoDeptId: b }).ok, true);
    assert.equal(store.getDepartment(id), null); assert.deepEqual(store.listActiveMemory(b).map((m) => m.text), ["keep me"]);
    assert.equal(store.deleteDepartment(b, { discardMemory: true }).ok, true); assert.equal(store.listActiveMemory(b).length, 0);
  });
});

describe("studio store: jobs, queue, boot and summary", () => {
  test("claimTask: exactly one winner, also across two connections", () => {
    const { dir, store } = openStudio();
    const second = openDatabase(path.join(dir, DB_FILENAME)); closers.push(() => second.db.close());
    const other = createStudioStore(second.db);
    const t2 = store.addTask({ jobId: "j", deptId: "d", tier: 2, brief: "b" }).task.id;
    const t1 = store.addTask({ jobId: "j", deptId: "d", tier: 1, brief: "a" }).task.id;
    store.addTask({ jobId: "j", deptId: "e", tier: 1, brief: "c" });
    assert.deepEqual(store.listPollenQueue("j", "d").map((t) => t.id), [t1, t2]); assert.equal(store.listPollenQueue("j").length, 3);
    const tries = Array.from({ length: 10 }, (_, i) => (i % 2 ? store : other).claimTask(t1, `bee${i}`));
    assert.equal(tries.filter((r) => r.ok).length, 1); assert.ok(tries.filter((r) => !r.ok).every((r) => r.error === "already_claimed"));
    const won = tries.find((r) => r.ok);
    assert.equal(won.task.attempt, 1); assert.equal(won.task.workerId, "bee0");
    assert.equal(store.releaseTask(t1, "claim_wrong", { status: "done" }).error, "claim_lost");
    assert.equal(store.releaseTask(t1, won.claimToken, { status: "done", verdict: "pass", score: 9.5 }).task.score, 9.5);
    assert.equal(store.claimTask(t1, "late").error, "not_queued"); assert.equal(store.claimTask("nope", "x").error, "not_found");
  });
  test("pauseActiveJobsOnBoot parks everything that was running and leaves the rest alone", () => {
    const { store } = openStudio();
    const job = (status) => store.createJob({ projectId: "p", threadId: "t", status, limits: { usd: 5 } }).job.id;
    const jobs = ["working", "resting", "running", "done", "paused"].map(job);
    const hill = store.createHillRun({ projectId: "p", kind: "perf", spec: { goal: 1 }, status: "running" }).run.id;
    const task = store.addTask({ jobId: jobs[0], deptId: "d", brief: "b" }).task.id;
    store.claimTask(task, "bee");
    const council = store.saveCouncilRun({ projectId: "p", status: "running" }).run.id;
    assert.deepEqual(store.pauseActiveJobsOnBoot(), { jobs: 3, hillRuns: 1, tasks: 1, councils: 1 });
    assert.deepEqual(jobs.map((j) => store.getJob(j).status), [PAUSED_ON_RESTART, PAUSED_ON_RESTART, PAUSED_ON_RESTART, "done", "paused"]);
    assert.equal(store.getHillRun(hill).status, PAUSED_ON_RESTART); assert.equal(store.getCouncilRun(council).status, "interrupted");
    assert.equal(store.listPollenQueue(jobs[0]).length, 0, "nothing can be picked up before Resume");
    assert.equal(store.requeuePausedTasks(jobs[0]).requeued, 1); assert.equal(store.claimTask(task, "bee2").task.attempt, 2);
    assert.deepEqual(store.pauseActiveJobsOnBoot().jobs, 0);
  });
  test("reconcileOrphanedSnapshots disables Undo when the copies are missing", () => {
    const { dir, store } = openStudio();
    put(dir, "studio-snapshots/h/manifests/ok.json", "{}");
    const j1 = store.createJob({ projectId: "p", threadId: "t", status: "done" }).job.id; const j2 = store.createJob({ projectId: "p", threadId: "t", status: "done" }).job.id;
    store.addSnapshot({ id: "s1", projectId: "p", jobId: j1, manifestPath: "studio-snapshots/h/manifests/ok.json" });
    store.addSnapshot({ id: "s2", projectId: "p", jobId: j2, manifestPath: "studio-snapshots/h/manifests/gone.json" });
    assert.deepEqual(store.reconcileOrphanedSnapshots(), { snapshots: ["s2"], jobs: [j2] });
    assert.equal(store.getSnapshot("s1").undoAvailable, true); assert.equal(store.getSnapshot("s2").undoAvailable, false);
    assert.equal(store.getJob(j1).status, "done"); assert.equal(store.getJob(j2).status, "orphaned"); assert.match(store.getJob(j2).reason, /was "done"/);
    assert.deepEqual(store.reconcileOrphanedSnapshots(), { snapshots: [], jobs: [] });
  });
  test("the summary never carries memory text, briefs or results", () => {
    const { store } = openStudio();
    const d = store.createDepartment({ projectId: "p", name: "Core", owns: ["src"] }).department.id;
    for (let i = 0; i < 40; i++) store.addMemory({ deptId: d, text: `SECRET-MEMORY ${i} ${"x".repeat(150)}`, pinned: i < 2 });
    store.addTask({ jobId: "j", deptId: d, brief: "SECRET-BRIEF" });
    const s = store.getStudioSummary("p");
    const [row] = s.departments;
    assert.deepEqual([row.memoryCount, row.memoryPinned, row.queued, row.working, row.ownsCount], [40, 2, 1, 0, 1]);
    assert.ok(!/SECRET/.test(JSON.stringify(s))); assert.ok(JSON.stringify(s).length < 1000);
  });
  test("usage events need no chat message; directives keep the exact words", () => {
    const { db, store } = openStudio();
    recordUsageEvent(db, { provider: "codex", input_tokens: 10 }); store.recordUsageEvent({ provider: "codex", input_tokens: 5 });
    assert.equal(queryUsageSummary(db).totals.inputTokens, 15); assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages").get().n, 0);
    const a = store.addDirective({ projectId: "p", text: "  Exact  words\n" }).directive;
    assert.equal(a.text, "  Exact  words\n"); assert.equal(a.sha256, sha("  Exact  words\n"));
    assert.equal(store.addDirective({ projectId: "p", text: "more", amendsId: a.id }).directive.amendsId, a.id);
  });
  test("hill attempts number themselves; plan ticks update in place", () => {
    const { store } = openStudio();
    const run = store.createHillRun({ projectId: "p", kind: "perf", spec: { a: 1 } }).run;
    assert.equal(run.specSha, sha('{"a":1}'));
    assert.equal(store.addHillAttempt({ runId: run.id, measures: { ms: 5 } }).attempt.n, 1); assert.equal(store.addHillAttempt({ runId: run.id }).attempt.n, 2);
    assert.equal(store.addHillAttempt({ runId: run.id, n: 2 }).error, "attempt_exists"); assert.deepEqual(store.listHillAttempts(run.id)[0].measures, { ms: 5 });
    const t = store.savePlanTick({ projectId: "p", jobId: "j", items: ["a"] }).tick;
    store.savePlanTick({ id: t.id, projectId: "p", jobId: "j", items: ["a", "b"], status: "done" });
    assert.deepEqual(store.listPlanTicks("j").map((x) => [x.items.length, x.status]), [[2, "done"]]);
  });
});

// ================================================================================================ snapshots
function project() {
  const dataDir = tmp("data"); const root = tmp("proj");
  put(root, "src/a.txt", "A dirty original"); put(root, "src/b.txt", "B original"); put(root, "src/deep/c.txt", "C original"); put(root, "docs/readme.md", "outside");
  return { dataDir, root, snap: (o = {}) => createSnapshot({ dataDir, projectPath: root, owns: ["src"], ...o }) };
}
const hashesOf = (diff) => Object.fromEntries(diff.changedInOwns.map((c) => [c.relPath, c.afterHash]));
const tempsIn = (root) => fs.readdirSync(root, { recursive: true }).filter((f) => /\.hmd-restore-/.test(f));

describe("scoped snapshots: saving and comparing", () => {
  test("dirty originals are saved outside the project and changes are reported exactly", async () => {
    const { dataDir, root, snap } = project();
    const s = await snap({ probeWrite: true });
    assert.equal(s.ok, true); assert.equal(s.fileCount, 3); assert.ok(s.manifestPath.startsWith(path.join(dataDir, SNAPSHOT_DIR)));
    const m = JSON.parse(fs.readFileSync(s.manifestPath, "utf8"));
    assert.equal(m.files.find((f) => f.relPath === "src/a.txt").sha256, sha("A dirty original"));
    assert.deepEqual((await compareSnapshot({ dataDir, snapshotId: s.snapshotId })).changedInOwns, []);
    put(root, "src/a.txt", "bee"); fs.rmSync(path.join(root, "src/b.txt")); put(root, "src/new.txt", "new");
    put(root, "docs/readme.md", "outside changed!"); put(root, "docs/extra.md", "x");
    for (const churn of ["Binaries/x.dll", "Intermediate/o.obj", "Saved/log.txt", "Plugins/P/Binaries/y.dll"]) put(root, churn, "build");
    const d = await compareSnapshot({ dataDir, snapshotId: s.snapshotId });
    assert.equal(d.ok, true);
    assert.deepEqual(d.changedInOwns.map((c) => [c.relPath, c.status]), [["src/a.txt", "modified"], ["src/b.txt", "deleted"], ["src/new.txt", "added"]]);
    assert.deepEqual(d.changedInOwns[0], { relPath: "src/a.txt", status: "modified", beforeHash: sha("A dirty original"), afterHash: sha("bee"), beforeSize: 16, afterSize: 3 });
    assert.deepEqual(d.outsideChanges, [{ relPath: "docs/extra.md", status: "added" }, { relPath: "docs/readme.md", status: "modified" }]);
    assert.equal(d.expectedChurnCount, 4);
  });
  test("a nested department's folder is not part of the parent snapshot", async () => {
    const { dataDir, root, snap } = project();
    const s = await snap({ exclude: ["src/deep"] });
    assert.equal(s.fileCount, 2);
    put(root, "src/deep/c.txt", "someone else");
    const d = await compareSnapshot({ dataDir, snapshotId: s.snapshotId });
    assert.deepEqual(d.changedInOwns, []); assert.deepEqual(d.outsideChanges.map((c) => c.relPath), ["src/deep/c.txt"]);
  });
  test("over budget: refused, no manifest is written", async () => {
    const { dataDir, snap } = project();
    for (const o of [{ maxFiles: 2 }, { maxBytes: 10 }]) { const r = await snap(o); assert.equal(r.ok, false); assert.equal(r.error, "over_budget"); }
    assert.equal(fs.existsSync(path.join(dataDir, SNAPSHOT_DIR)), false);
    assert.equal((await snap({ maxFiles: 3 })).ok, true, "exactly at the limit is fine");
  });
  test("a copy or manifest failure refuses the launch", async () => {
    const { snap } = project();
    const real = fs.renameSync;
    fs.renameSync = () => { throw Object.assign(new Error("disk full"), { code: "ENOSPC" }); };
    try { const r = await snap(); assert.equal(r.ok, false); assert.match(r.message, /ENOSPC/); } finally { fs.renameSync = real; }
    const realRead = fs.createReadStream;
    fs.createReadStream = () => { throw Object.assign(new Error("in use"), { code: "EBUSY" }); };
    try { const r = await snap(); assert.equal(r.ok, false); assert.equal(r.error, "copy_failed"); } finally { fs.createReadStream = realRead; }
  });
  test("read-only files are found before launch when probing", async () => {
    const { root, snap } = project();
    const f = path.join(root, "src/b.txt");
    fs.chmodSync(f, 0o444);
    let writable = true; try { fs.closeSync(fs.openSync(f, "r+")); } catch { writable = false; }
    try {
      const r = await snap({ probeWrite: true });
      if (!writable) { assert.equal(r.error, "files_locked"); assert.deepEqual(r.locked.map((l) => l.relPath), ["src/b.txt"]); }
    } finally { fs.chmodSync(f, 0o666); }
  });
  test("junctions are never followed; streams, traversal and build folders are rejected", async () => {
    const { dataDir, root, snap } = project();
    const elsewhere = tmp("elsewhere"); put(elsewhere, "secret.txt", "secret");
    fs.symlinkSync(elsewhere, path.join(root, "src", "link"), "junction");
    const scan = await scanOwnedFiles(root, ["src"]);
    assert.equal(scan.ok, true); assert.ok(!scan.files.some((f) => /secret/.test(f.relPath))); assert.deepEqual(scan.skipped, [{ relPath: "src/link", reason: "link" }]);
    assert.equal((await snap({ owns: ["src/link"] })).error, "owned_path_is_link");
    assert.equal((await scanOwnedFiles(root, ["src/link/secret.txt"])).files.length, 0, "nor through a parent folder");
    for (const bad of ["file.txt:stream", "../x", "C:\\x", "\\\\srv\\x", "/x", "a//b", ""]) assert.equal(safeRelFile(bad), null, bad);
    for (const [owns, error] of [[["src/a.txt:stream"], "invalid_path"], [["../x"], "invalid_path"], [["Saved"], "owned_path_is_build_output"], [[], "no_owned_paths"]]) assert.equal((await snap({ owns })).error, error);
    assert.equal((await createSnapshot({ dataDir: path.join(root, ".app"), projectPath: root, owns: ["src"] })).error, "store_inside_project");
    const s = await snap();
    const r = await restoreSelectedFiles({ dataDir, snapshotId: s.snapshotId, selectedPaths: ["src/a.txt:stream", "src/link/secret.txt", "docs/readme.md"], expectedHashes: { "src/link/secret.txt": sha("secret"), "docs/readme.md": sha("outside") } });
    assert.deepEqual(r.skipped.map((x) => x.reason), ["unsafe_path", "link", "outside_snapshot"]); assert.equal(read(elsewhere, "secret.txt"), "secret");
  });
});

describe("scoped snapshots: restoring", () => {
  async function changed() {
    const p = project();
    const s = await p.snap();
    put(p.root, "src/a.txt", "bee A"); fs.rmSync(path.join(p.root, "src/b.txt")); put(p.root, "src/deep/c.txt", "bee C"); put(p.root, "src/new.txt", "bee new");
    const diff = await compareSnapshot({ dataDir: p.dataDir, snapshotId: s.snapshotId });
    return { ...p, snapshotId: s.snapshotId, expectedHashes: hashesOf(diff) };
  }
  test("an empty selection writes nothing at all", async () => {
    const { dataDir, root, snapshotId, expectedHashes } = await changed();
    const list = () => [dataDir, root].map((d) => fs.readdirSync(d, { recursive: true }).sort().join()).join("|");
    const before = list();
    const r = await restoreSelectedFiles({ dataDir, snapshotId, selectedPaths: [], expectedHashes });
    assert.deepEqual([r.restored, r.skipped], [[], []]); assert.equal(list(), before); assert.equal(read(root, "src/a.txt"), "bee A");
  });
  test("only the picked files return; the replaced version is kept; unpicked edits stay", async () => {
    const { dataDir, root, snapshotId, expectedHashes } = await changed();
    const r = await createScopedSnapshots({ dataDir }).restoreSelectedFiles({ snapshotId, selectedPaths: ["src/a.txt", "src/b.txt", "src/new.txt"], expectedHashes });
    assert.equal(r.ok, true); assert.equal(r.status, "complete");
    assert.deepEqual(r.restored.map((x) => [x.relPath, x.action]), [["src/a.txt", "restored"], ["src/b.txt", "restored"], ["src/new.txt", "removed"]]);
    assert.equal(read(root, "src/a.txt"), "A dirty original"); assert.equal(read(root, "src/b.txt"), "B original"); assert.equal(fs.existsSync(path.join(root, "src/new.txt")), false);
    assert.equal(read(root, "src/deep/c.txt"), "bee C");
    assert.equal(fs.readFileSync(r.restored[0].rejectedPath, "utf8"), "bee A"); assert.equal(fs.readFileSync(r.restored[2].rejectedPath, "utf8"), "bee new");
    assert.deepEqual(tempsIn(root), []);
  });
  test("a user edit after the review is a conflict and is never overwritten", async () => {
    const { dataDir, root, snapshotId, expectedHashes } = await changed();
    put(root, "src/deep/c.txt", "USER EDIT");
    const r = await restoreSelectedFiles({ dataDir, snapshotId, selectedPaths: ["src/a.txt", "src/deep/c.txt"], expectedHashes });
    assert.equal(r.status, "partial"); assert.equal(r.restored.length, 1);
    assert.deepEqual(r.skipped, [{ relPath: "src/deep/c.txt", conflict: true, reason: "hash_mismatch", expectedHash: sha("bee C"), actualHash: sha("USER EDIT") }]);
    assert.equal(read(root, "src/deep/c.txt"), "USER EDIT");
    const none = await restoreSelectedFiles({ dataDir, snapshotId, selectedPaths: ["src/deep/c.txt"] });
    assert.equal(none.skipped[0].reason, "missing_expected_hash"); assert.equal(read(root, "src/deep/c.txt"), "USER EDIT");
  });
  test("an edit landing between backup and replace is still caught", async () => {
    const { dataDir, root, snapshotId, expectedHashes } = await changed();
    const real = fs.writeSync;
    fs.writeSync = (fd, line, ...a) => { const n = real(fd, line, ...a); if (/"step":"replace"/.test(line)) put(root, "src/a.txt", "LATE EDIT"); return n; };
    let r;
    try { r = await restoreSelectedFiles({ dataDir, snapshotId, selectedPaths: ["src/a.txt"], expectedHashes }); } finally { fs.writeSync = real; }
    assert.equal(r.skipped[0].conflict, true); assert.equal(read(root, "src/a.txt"), "LATE EDIT"); assert.deepEqual(tempsIn(root), []);
  });
  test("a locked file or a damaged saved copy skips that file only", async () => {
    const { dataDir, root, snapshotId, expectedHashes } = await changed();
    const blobs = path.join(dataDir, SNAPSHOT_DIR, fs.readdirSync(path.join(dataDir, SNAPSHOT_DIR))[0], "blobs");
    fs.writeFileSync(path.join(blobs, sha("C original")), "rotten");
    const real = fs.renameSync;
    fs.renameSync = (a, b) => { if (String(b).endsWith("a.txt")) throw Object.assign(new Error("busy"), { code: "EBUSY" }); return real(a, b); };
    let r;
    try { r = await restoreSelectedFiles({ dataDir, snapshotId, selectedPaths: ["src/a.txt", "src/deep/c.txt", "src/b.txt"], expectedHashes }); } finally { fs.renameSync = real; }
    assert.equal(r.status, "partial"); assert.deepEqual(r.skipped.map((s) => [s.relPath, s.reason]), [["src/a.txt", "locked"], ["src/deep/c.txt", "saved_copy_damaged"]]);
    assert.deepEqual([read(root, "src/a.txt"), read(root, "src/deep/c.txt"), read(root, "src/b.txt")], ["bee A", "bee C", "B original"]);
    assert.deepEqual(tempsIn(root), []);
  });
  test("a crash mid-restore is reported as partial and nothing continues by itself", async () => {
    const { dataDir, root, snapshotId, expectedHashes } = await changed();
    const journalPath = path.join(dataDir, "j.jsonl");
    await restoreSelectedFiles({ dataDir, snapshotId, selectedPaths: ["src/a.txt", "src/deep/c.txt"], expectedHashes, journalPath });
    assert.equal((await inspectRestoreJournal({ journalPath })).status, "complete");
    // Cut the journal right after the second file's "replace" line, as if the app died there, with its temp file left over.
    const lines = fs.readFileSync(journalPath, "utf8").trim().split("\n"); const cut = lines.findLastIndex((l) => /"step":"replace"/.test(l));
    fs.writeFileSync(journalPath, `${lines.slice(0, cut + 1).join("\n")}\n{"step":"do`);
    put(root, "src/deep/c.txt", "bee C"); fs.writeFileSync(JSON.parse(lines[cut]).temp, "C original");
    assert.deepEqual(await inspectRestoreJournal({ journalPath }), { ok: true, status: "partial", restored: ["src/a.txt"], pending: ["src/deep/c.txt"], unclear: [] });
    assert.equal(read(root, "src/deep/c.txt"), "bee C"); assert.deepEqual(tempsIn(root), []);
    put(root, "src/deep/c.txt", "something else");
    assert.deepEqual((await inspectRestoreJournal({ journalPath })).unclear, ["src/deep/c.txt"]);
  });
  test("missing snapshot or project: refused, nothing is recreated", async () => {
    const { dataDir, root, snapshotId, expectedHashes } = await changed();
    assert.equal((await restoreSelectedFiles({ dataDir, snapshotId: "snap_x_000000000000", selectedPaths: ["src/a.txt"], expectedHashes })).error, "snapshot_missing");
    assert.equal((await compareSnapshot({ dataDir, snapshotId: "../../evil" })).error, "invalid_snapshot");
    fs.rmSync(root, { recursive: true });
    assert.equal((await compareSnapshot({ dataDir, snapshotId })).error, "project_not_found");
    assert.equal((await restoreSelectedFiles({ dataDir, snapshotId, selectedPaths: ["src/a.txt"], expectedHashes: { "src/a.txt": null } })).error, "project_not_found");
    assert.equal(fs.existsSync(root), false);
  });
});

describe("scoped snapshots: automatic climb rollback", () => {
  async function climb() {
    const p = project();
    const s = await p.snap();
    put(p.root, "src/a.txt", "try A"); put(p.root, "src/b.txt", "try B");
    const expectedHashes = { "src/a.txt": sha("try A"), "src/b.txt": sha("try B") };
    return { ...p, run: (o = {}) => rollbackClimbAttempt({ dataDir: p.dataDir, snapshotId: s.snapshotId, handsOffConsent: true, namedFiles: ["src/a.txt", "src/b.txt"], expectedHashes, ...o }) };
  }
  test("consent, a short literal list and matching hashes are all required", async () => {
    const { root, run } = await climb();
    for (const [o, reason] of [[{ handsOffConsent: "yes" }, "consent_required"], [{ handsOffConsent: undefined }, "consent_required"], [{ namedFiles: [] }, "named_files_required"], [{ namedFiles: ["src/*"] }, "invalid_named_file"], [{ namedFiles: Array.from({ length: 51 }, (_, i) => `src/${i}`) }, "too_many_named_files"], [{ expectedHashes: undefined }, "missing_expected_hash"], [{ namedFiles: ["src/a.txt"] }, "changes_outside_named_files"]]) {
      const r = await run(o);
      assert.deepEqual([r.ok, r.parked, r.reason, r.restored], [false, true, reason, []]);
    }
    assert.equal(read(root, "src/a.txt"), "try A"); assert.deepEqual(tempsIn(root), []);
  });
  test("a clean attempt rolls back and keeps the rejected versions", async () => {
    const { root, run } = await climb();
    const r = await run();
    assert.equal(r.ok, true); assert.deepEqual([read(root, "src/a.txt"), read(root, "src/b.txt")], ["A dirty original", "B original"]);
    assert.deepEqual(r.restored.map((x) => fs.readFileSync(x.rejectedPath, "utf8")), ["try A", "try B"]);
  });
  test("any mismatch or outside change parks with nothing replaced", async () => {
    const a = await climb(); put(a.root, "src/b.txt", "USER EDIT");
    const r = await a.run();
    assert.deepEqual([r.parked, r.reason], [true, "hash_mismatch"]); assert.deepEqual([read(a.root, "src/a.txt"), read(a.root, "src/b.txt")], ["try A", "USER EDIT"]); assert.deepEqual(tempsIn(a.root), []);
    const b = await climb(); put(b.root, "docs/readme.md", "user wrote here");
    const o = await b.run();
    assert.deepEqual([o.reason, o.paths], ["changes_outside_named_files", ["docs/readme.md"]]); assert.equal(read(b.root, "src/a.txt"), "try A");
  });
});

test("scoped_snapshots.mjs starts no process and runs no git command", () => {
  const src = fs.readFileSync(new URL("../server/scoped_snapshots.mjs", import.meta.url), "utf8");
  assert.ok(!/child_process|subprocess|git_ops|\bgit (?:checkout|reset|clean|stash)\b/.test(src));
});

// ================================================================================================ hygiene + backup
describe("storage hygiene and backup", () => {
  /** One saved snapshot with its database row; `owner` is a Studio job or an Ever-Buzz run in the given status. */
  async function pruneRig() {
    const DAY = 86_400_000; let clock = Date.now() - 30 * DAY; const { dir, store } = openStudio({ now: () => clock }); const root = tmp("prune");
    const add = async (status, text, { days = 30, kind = "job", runId = "worker_unknown" } = {}) => {
      clock = Date.now() - days * DAY; put(root, "src/a.txt", text); put(root, "src/same.txt", "shared by all");
      const s = await createSnapshot({ dataDir: dir, projectPath: root, owns: ["src"] }); assert.equal(s.ok, true);
      const owner = kind === "job" ? { jobId: store.createJob({ projectId: "p", threadId: "t", status }).job.id } : kind === "buzz" ? { runId: store.createHillRun({ projectId: "p", kind: "ever_buzz", spec: { goal: "x" }, status }).run.id } : { runId };
      store.addSnapshot({ id: s.snapshotId, projectId: "p", ...owner, manifestPath: s.manifestRelPath });
      return { id: s.snapshotId, manifest: s.manifestPath, blob: path.join(path.dirname(path.dirname(s.manifestPath)), "blobs", sha(text)), shared: path.join(path.dirname(path.dirname(s.manifestPath)), "blobs", sha("shared by all")) };
    };
    return { dir, store, add, prune: (o = {}) => pruneClosedSnapshots({ dataDir: dir, studioStore: store, ...o }) };
  }
  const there = (s) => [fs.existsSync(s.manifest), fs.existsSync(s.blob)];

  test("old file copies of closed jobs go; every open, parked, fresh or unknown owner keeps its own", async () => {
    const { store, add, prune } = await pruneRig();
    const gone = []; for (const st of ["merged", "kept", "cancelled"]) gone.push(await add(st, `closed ${st}`));
    gone.push(await add("done", "closed buzz", { kind: "buzz" }));
    const kept = []; for (const st of ["planning", "working", "reviewing", "parked", "paused_on_restart", "ready", "stopped", "failed"]) kept.push(await add(st, `open ${st}`));
    kept.push(await add("merged", "accepted yesterday", { days: 1 }), await add("parked", "parked buzz", { kind: "buzz" }), await add("", "nobody knows", { kind: "none" }));
    const r = await prune();
    assert.deepEqual(r.errors, []); assert.equal(r.prunedSnapshots, 4); assert.equal(r.deletedBlobs, 4); assert.ok(r.freedBytes > 0);
    for (const s of gone) { assert.deepEqual(there(s), [false, false]); assert.equal(store.getSnapshot(s.id).status, "pruned"); assert.equal(store.getSnapshot(s.id).undoAvailable, false); }
    for (const s of kept) { assert.deepEqual(there(s), [true, true]); assert.equal(store.getSnapshot(s.id).undoAvailable, true); }
    assert.ok(fs.existsSync(kept[0].shared), "a copy another snapshot still needs stays");
    assert.deepEqual(store.reconcileOrphanedSnapshots(), { snapshots: [], jobs: [] }, "a pruned snapshot never turns its job into an orphan");
    assert.equal((await prune()).prunedSnapshots, 0);
  });
  test("ordinary Checkpointed bees: only a bee that ended over 14 days ago loses its copies", async () => {
    const DAY = 86_400_000; const { store, add, prune, dir } = await pruneRig(); const ago = (d) => Date.now() - d * DAY; const bees = {};
    const bee = async (name, rec) => { const s = await add("", `bee ${name}`, { kind: "none", runId: name }); if (rec) bees[name] = rec; return s; };
    const gone = [await bee("w_done", { status: "done", endedAt: ago(20) }), await bee("w_failed", { status: "failed", endedAt: ago(15) }), await bee("w_stopped", { status: "stopped", endedAt: ago(15) })];
    const kept = [await bee("w_fresh", { status: "done", endedAt: ago(13) }), await bee("w_live", { status: "working", endedAt: ago(20) }), await bee("w_queued", { status: "queued" }), await bee("w_notime", { status: "done" }), await bee("w_gone", null)];
    assert.equal((await prune()).prunedSnapshots, 0, "nobody can say who owns them: everything stays");
    const hygiene = createStorageHygiene({ dataDir: dir, store: { studioStore: store, getWorker: (id) => bees[id] || null, state: { workers: Object.entries(bees).map(([id, w]) => ({ id, ...w })) } }, isBusy: () => false });
    const r = await hygiene.runAutomatic(); assert.equal(r.ran, true, r.error); assert.equal(r.studioSnapshots.prunedSnapshots, 3);
    for (const s of gone) assert.deepEqual(there(s), [false, false]); for (const s of kept) assert.deepEqual(there(s), [true, true]);
  });
  test("one damaged manifest keeps every copy of its project; a locked manifest is retried", async () => {
    const { dir, store, add, prune } = await pruneRig();
    const old = await add("merged", "old"); const open = await add("working", "open"); const text = fs.readFileSync(open.manifest, "utf8");
    fs.writeFileSync(open.manifest, "{half");
    const r = await prune(); assert.equal(r.ok, false); assert.equal(r.deletedBlobs, 0); assert.deepEqual(there(old), [false, true]);
    fs.writeFileSync(open.manifest, text); fs.writeFileSync(old.manifest, text.replace(open.id, old.id)); // as if deleting it had failed last time
    assert.equal((await prune()).ok, true); assert.deepEqual(there(old), [false, false]); assert.deepEqual(there(open), [true, true]);
    store.addSnapshot({ id: "snap_x_aaaaaaaaaaaa", projectId: "p", jobId: store.createJob({ projectId: "p", threadId: "t", status: "merged" }).job.id, manifestPath: "state.json" }); put(dir, "state.json", "mine");
    await prune({ maxAgeDays: 0, now: () => Date.now() + 1000 }); assert.equal(read(dir, "state.json"), "mine", "a row that does not name its own manifest deletes nothing");
  });
  test("a clean-up and a new snapshot never overlap", async () => {
    const { add, prune, dir } = await pruneRig(); await add("merged", "reused bytes"); const root = tmp("race"); put(root, "src/a.txt", "x");
    const saving = createSnapshot({ dataDir: dir, projectPath: root, owns: ["src"] }); assert.equal((await prune()).skipped, "busy"); assert.equal((await saving).ok, true);
    const cleaning = prune(); const next = await createSnapshot({ dataDir: dir, projectPath: root, owns: ["src"] }); assert.equal((await cleaning).prunedSnapshots, 1);
    assert.equal(next.ok, true); assert.deepEqual((await compareSnapshot({ dataDir: dir, snapshotId: next.snapshotId })).changedInOwns, []);
  });
  test("the automatic storage pass prunes them, and a busy app is left alone", async () => {
    const { dir, store, add } = await pruneRig(); const s = await add("kept", "old work"); let busy = true;
    const hygiene = createStorageHygiene({ dataDir: dir, store: { studioStore: store }, isBusy: () => busy });
    assert.equal((await hygiene.runAutomatic()).ran, false); assert.deepEqual(there(s), [true, true]);
    busy = false; const r = await hygiene.runAutomatic();
    assert.equal(r.ran, true, r.error); assert.equal(r.studioSnapshots.prunedSnapshots, 1); assert.deepEqual(there(s), [false, false]);
  });
  test("Honey Climb media stays referenced; damaged rows abort; older databases are fine", async () => {
    const { dir, db, store } = openStudio();
    const run = store.createHillRun({ projectId: "p", kind: "visual", spec: { ref: "/api/attachments/img_ref1.png", clip: "/api/attachments/vid_ref.mp4", note: "see\nimg_multi.png" }, baseline: { sound: "aud_base.wav" } }).run;
    store.addHillAttempt({ runId: run.id, visual: { shot: "C:\\data\\attachments\\img_shot.png" } });
    const refs = await collectAttachmentRefs({ dataDir: dir, store: { db } });
    for (const n of ["img_ref1.png", "vid_ref.mp4", "img_multi.png", "aud_base.wav", "img_shot.png"]) assert.ok(refs.has(n), n);
    db.prepare("UPDATE hill_runs SET best_json = '{bad' WHERE id = ?").run(run.id);
    await assert.rejects(collectAttachmentRefs({ dataDir: dir, store: { db } }), /hill_runs.*malformed.*fail closed/);
    db.exec("DROP TABLE hill_runs; DROP TABLE hill_attempts;");
    assert.equal((await collectAttachmentRefs({ dataDir: dir, store: { db } })).size, 0);
  });
  test("Studio rows travel in a backup; the snapshot and capture folders do not", async () => {
    const { dir, db, store } = openStudio();
    writeFullState(db, { threads: [], messages: {}, projects: [], workers: [] });
    store.createDepartment({ projectId: "p", name: "Travels" });
    for (const f of BACKUP_DISPOSABLE_STUDIO) { put(dir, `${f}/big.bin`, "DO-NOT-EXPORT"); assert.ok(!BACKUP_STORES.includes(f)); }
    assert.deepEqual([...BACKUP_DISPOSABLE_STUDIO], ["studio-snapshots", "honey-climb-captures", "proof-captures"]);
    const outPath = path.join(tmp("bk"), "x.hmdbackup");
    await createEncryptedBackup({ dataDir: dir, outPath, password: "correct horse battery" });
    const text = JSON.stringify(await decryptBackupFile({ filePath: outPath, password: "correct horse battery" }), (k, v) => (v?.type === "Buffer" ? Buffer.from(v.data).toString("latin1") : v));
    assert.ok(!text.includes("DO-NOT-EXPORT"));
    assert.ok(text.includes("Travels"));
  });
});
