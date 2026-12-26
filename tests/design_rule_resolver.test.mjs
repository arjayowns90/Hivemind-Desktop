// v2.1.7: docs/DESIGN_RULES.md as data — parser, path / mechanism matching, MANUAL cap, worker prompt injection and the
// fix-bee regression-guard completion gate (server/design_rules.mjs, server/orchestrator.mjs, server/wave_planner.mjs).
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as D from "../server/design_rules.mjs";
import { Orchestrator } from "../server/orchestrator.mjs";
import { formatAuditBlock } from "../server/wave_planner.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const REAL_DOC = fs.readFileSync(path.join(ROOT, "docs", "DESIGN_RULES.md"), "utf8");

const MINI_DOC = [
  "# Rules", "", "Intro prose is ignored.", "",
  "## Mechanism: Windows & GPU", "",
  "### GPU-01: No popup windows",
  "- Applies-To: src-tauri/**, `web/airspace.js`",
  "- Guard: `gpu_surface:no-popup-hwnd`",
  "- Rule: Never create WS_POPUP windows.",
  "- Safe-Wrapper: DOM menus",
  "",
  "### GPU-00: Gate",
  "- Applies-To: src-tauri/**",
  "- Guard: MANUAL",
  "- Rule: Ask the gate questions.",
  "",
  "## Mechanism: Audio", "",
  "### AUD-01: Event driven",
  "- Applies-To: src-tauri/src/audio_branding.rs",
  "- Guard: audio:event-driven-no-poll",
  "- Rule: No polling timers.",
  "",
  "```", "### FAKE-01: inside a code fence is ignored", "```",
  "## Mechanism: Workers", "",
  "### WRK-01: Stdin prompts",
  "- Applies-To: server/subprocess.mjs, server/runners.mjs",
  "- Guard: workers:prompt-stdin-only",
  "- Rule: Prompts go through stdin.",
].join("\r\n"); // CRLF on purpose: Windows checkouts

const tmpDirs = [];
function projectWith(doc) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-rules-"));
  tmpDirs.push(dir);
  if (doc != null) { fs.mkdirSync(path.join(dir, "docs"), { recursive: true }); fs.writeFileSync(path.join(dir, "docs", "DESIGN_RULES.md"), doc); }
  return dir;
}
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

describe("parseDesignRules / validateDesignRules", () => {
  test("parses mechanisms, rule headings and metadata (CRLF, backticks, code fences)", () => {
    const p = D.parseDesignRules(MINI_DOC);
    assert.deepEqual(p.mechanisms.map((m) => m.name), ["Windows & GPU", "Audio", "Workers"]);
    assert.deepEqual(p.rules.map((r) => r.id), ["GPU-01", "GPU-00", "AUD-01", "WRK-01"]);
    const g = p.rules[0];
    assert.equal(g.mechanism, "Windows & GPU");
    assert.deepEqual(g.appliesTo, ["src-tauri/**", "web/airspace.js"]);
    assert.equal(g.guard, "gpu_surface:no-popup-hwnd");
    assert.equal(g.manual, false);
    assert.equal(g.safeWrapper, "DOM menus");
    assert.equal(p.rules[1].manual, true);
    assert.deepEqual(p.errors, []);
    assert.deepEqual(D.validateDesignRules(p), { errors: [], manualCount: 1 });
  });

  test("the real docs/DESIGN_RULES.md follows the contract: 16 mechanisms, unique ids, <= 5 MANUAL", () => {
    const p = D.parseDesignRules(REAL_DOC);
    assert.deepEqual(p.mechanisms.map((m) => m.name), ["Windows & GPU", "Menus & Overlays", "Background Commands", "Model Catalog", "CLI Plugins", "Audio", "Startup & Updates", "Settings", "Workers", "Hive Studio", "Production Methods", "Honey Climb", "Telemetry", "App Actions", "Media Studio", "Data & Isolation"]);
    const v = D.validateDesignRules(p);
    assert.deepEqual(v.errors, []);
    assert.ok(v.manualCount <= D.MANUAL_CAP);
    assert.ok(D.MECHANISM_KEYWORDS["App Actions"]?.length, "a bee working on the cards gets the ACT rules");
    for (const r of p.rules) assert.ok(r.manual || D.GUARD_ID_RE.test(r.guard), `${r.id} guard id`);
  });

  test("flags missing fields, bad guard ids, duplicates and rules outside a mechanism", () => {
    const doc = [
      "### ORPHAN-1: Outside", "- Applies-To: x", "- Guard: MANUAL", "- Rule: r",
      "## Mechanism: Settings",
      "### SET-01: Ok", "- Applies-To: a", "- Guard: settings:ok", "- Rule: r",
      "### SET-01: Duplicate", "- Applies-To: a", "- Guard: settings:dup", "- Rule: r",
      "### SET-02: No applies", "- Guard: Settings:Bad Id", "- Rule: r",
      "### SET-03: No rule", "- Applies-To: a", "- Guard: settings:x",
      "### not a rule heading",
    ].join("\n");
    const { errors } = D.validateDesignRules(D.parseDesignRules(doc));
    const all = errors.join("\n");
    assert.match(all, /ORPHAN-1 is outside a '## Mechanism:' section/);
    assert.match(all, /SET-01: duplicate rule id/);
    assert.match(all, /SET-02: missing Applies-To/);
    assert.match(all, /SET-02: Guard 'Settings:Bad Id' is not/);
    assert.match(all, /SET-03: missing Rule/);
    assert.match(all, /heading is not '### <RULE-ID>: <Title>'/);
  });

  test("MANUAL cap: 5 is allowed, 6 is an error", () => {
    const doc = (n) => ["## Mechanism: Workers", ...Array.from({ length: n }, (_, i) => `### WRK-${i + 1}: M${i}\n- Applies-To: a\n- Guard: MANUAL\n- Rule: r`)].join("\n");
    assert.deepEqual(D.validateDesignRules(D.parseDesignRules(doc(5))), { errors: [], manualCount: 5 });
    const six = D.validateDesignRules(D.parseDesignRules(doc(6)));
    assert.equal(six.manualCount, 6);
    assert.deepEqual(six.errors, ["6 MANUAL rules (cap 5)"]);
  });
});

describe("path / mechanism matching", () => {
  test("globs: ** any depth, * one segment, exact files", () => {
    assert.equal(D.pathMatchesGlob("src-tauri/src/lib.rs", "src-tauri/**"), true);
    assert.equal(D.pathMatchesGlob("web/themes/dark.css", "web/**/*.css"), true);
    assert.equal(D.pathMatchesGlob("web/styles.css", "web/**/*.css"), true);
    assert.equal(D.pathMatchesGlob("web/app.js", "web/**/*.css"), false);
    assert.equal(D.pathMatchesGlob("server/subprocess.mjs", "server/*.mjs"), true);
    assert.equal(D.pathMatchesGlob("server/sub/x.mjs", "server/*.mjs"), false);
    assert.equal(D.pathMatchesGlob("server/runners.mjs", "server/subprocess.mjs"), false);
  });

  test("Windows separators, absolute worktree paths, folder claims and bare file names", () => {
    assert.equal(D.pathMatchesGlob("src-tauri\\src\\audio_branding.rs", "src-tauri/src/audio_branding.rs"), true);
    assert.equal(D.pathMatchesGlob("C:\\work\\wt\\w_1\\src-tauri\\src\\lib.rs", "src-tauri/**"), true);
    assert.equal(D.pathMatchesGlob("src-tauri/", "src-tauri/src/lib.rs"), true, "a folder claim covers the files inside");
    assert.equal(D.pathMatchesGlob("web", "web/styles.css"), true);
    assert.equal(D.pathMatchesGlob("airspace.js", "web/airspace.js"), true, "bare file name matches the exact file");
    assert.equal(D.pathMatchesGlob("styles.css", "web/**/*.css"), false, "a bare name never matches a wildcard glob");
    assert.equal(D.pathMatchesGlob("tests/foo.test.mjs", "src-tauri/**"), false);
  });

  test("extractPaths finds relative, absolute and bare code paths, not URLs", () => {
    const got = D.extractPaths("Edit web/airspace.js and C:\\x\\src-tauri\\src\\lib.rs, then check lib.rs. See https://example.com/a/b.");
    assert.ok(got.includes("web/airspace.js"));
    assert.ok(got.some((p) => p.endsWith("src-tauri\\src\\lib.rs")));
    assert.ok(got.includes("lib.rs"));
    assert.ok(!got.some((p) => p.includes("example.com")));
  });

  test("mechanism keywords use word boundaries", () => {
    assert.deepEqual(D.mechanismsForText("Fix the Volume Mixer audio name"), ["Audio"]);
    assert.deepEqual(D.mechanismsForText("tooltip overlaps the button"), ["Menus & Overlays"]);
    assert.deepEqual(D.mechanismsForText("rename the soundtrack variable"), [], "'sound' inside a word does not match");
  });

  test("matchRules: path match picks only that rule; keyword pulls the mechanism; nothing = fallback", () => {
    const p = D.parseDesignRules(MINI_DOC);
    const byPath = D.matchRules(p, { paths: ["server/runners.mjs"], text: "tidy the code" });
    assert.deepEqual(byPath.rules.map((r) => r.id), ["WRK-01"]);
    assert.equal(byPath.mode, "path");
    const byKw = D.matchRules(p, { paths: [], text: "audio sessions show the wrong name" });
    assert.deepEqual(byKw.rules.map((r) => r.id), ["AUD-01"]);
    assert.equal(byKw.mode, "keyword");
    const mixed = D.matchRules(p, { paths: ["src-tauri/src/lib.rs"], text: "and the volume mixer" });
    assert.deepEqual(mixed.rules.map((r) => r.id), ["GPU-01", "GPU-00", "AUD-01"]);
    assert.equal(mixed.mode, "mixed");
    const none = D.matchRules(p, { paths: ["README.md"], text: "fix a typo" });
    assert.deepEqual(none.rules, []);
    assert.equal(none.mode, "fallback");
  });

  test("real doc: a web/styles.css task gets CSS / overlay rules but no audio, background or worker-internal rules", () => {
    const p = D.parseDesignRules(REAL_DOC);
    const ids = D.matchRules(p, { paths: ["web/styles.css"], text: "tighten padding" }).rules.map((r) => r.id);
    assert.ok(ids.includes("GPU-09") && ids.includes("MNU-04") && ids.includes("MNU-05"), ids.join());
    assert.ok(!ids.some((id) => id.startsWith("AUD-") || id.startsWith("BG-") || /^WRK-0[1-7]$/.test(id)), ids.join());
    assert.ok(ids.includes("WRK-08"), "the pre-ship checklist applies to every web change");
  });
});

describe("prompt injection (resolveDesignRulesForTask + launchWorker)", () => {
  test("block lists each matched rule with its guard / safe wrapper and the guard-runner line", () => {
    const r = D.resolveDesignRulesForTask({ parsed: D.parseDesignRules(MINI_DOC), item: { taskType: "code", task: "change web/airspace.js" } });
    assert.deepEqual(r.ruleIds, ["GPU-01"]);
    assert.equal(r.mode, "path");
    assert.equal(r.block, [
      "## Design rules for this task (auto-selected from docs/DESIGN_RULES.md — follow them before editing)",
      "- GPU-01 No popup windows: Never create WS_POPUP windows. [guard gpu_surface:no-popup-hwnd]",
      "  Safe wrapper: DOM menus",
      "Before finishing: run `node scripts/run_guards.mjs` (must exit 0).",
    ].join("\n"));
  });

  test("fix bees also get the NO_NEW_GUARD_REASON gate line; MANUAL rules are marked", () => {
    const r = D.resolveDesignRulesForTask({ parsed: D.parseDesignRules(MINI_DOC), item: { taskType: "fix", task: "x", owns: ["src-tauri"] } });
    assert.deepEqual(r.ruleIds, ["GPU-01", "GPU-00", "AUD-01"], "a folder claim covers every rule for files inside it");
    assert.match(r.block, /- GPU-00 Gate: Ask the gate questions\. \[manual check\]/);
    assert.match(r.block, /Fix gate: .*NO_NEW_GUARD_REASON: <why>/);
  });

  test("compact fallback when nothing matches; nothing at all for scouts, read-only, non-code tasks or no doc", () => {
    const parsed = D.parseDesignRules(MINI_DOC);
    const fb = D.resolveDesignRulesForTask({ parsed, item: { taskType: "code", task: "update README.md wording" } });
    assert.equal(fb.mode, "fallback");
    assert.deepEqual(fb.ruleIds, []);
    assert.match(fb.block, /No mechanism rule matched your files\. Before touching Windows & GPU, Audio, Workers code/);
    assert.ok(fb.block.split("\n").length <= 3, "fallback stays compact");
    for (const item of [{ taskType: "scout", task: "src-tauri/src/lib.rs" }, { taskType: "code", readOnly: true, task: "src-tauri/src/lib.rs" }, { taskType: "summarize", task: "src-tauri/src/lib.rs" }, { taskType: "code", role: "scout", task: "src-tauri/x" }]) {
      assert.equal(D.resolveDesignRulesForTask({ parsed, item }).block, "", JSON.stringify(item));
    }
    assert.equal(D.resolveDesignRulesForTask({ projectPath: projectWith(null), item: { taskType: "fix", task: "src-tauri/src/lib.rs" } }).block, "");
    assert.equal(D.resolveDesignRulesForTask({ projectPath: null, item: { taskType: "fix", task: "x" } }).block, "");
  });

  test("loads the project's own doc from disk and re-reads it after an edit", () => {
    const dir = projectWith(MINI_DOC);
    assert.deepEqual(D.resolveDesignRulesForTask({ projectPath: dir, item: { taskType: "code", owns: ["server/runners.mjs"] } }).ruleIds, ["WRK-01"]);
    const file = path.join(dir, "docs", "DESIGN_RULES.md");
    fs.writeFileSync(file, MINI_DOC.replace("server/subprocess.mjs, server/runners.mjs", "server/other.mjs, server/more_files_here.mjs"));
    const t = new Date(Date.now() + 5000); fs.utimesSync(file, t, t);
    assert.deepEqual(D.resolveDesignRulesForTask({ projectPath: dir, item: { taskType: "code", owns: ["server/runners.mjs"] } }).ruleIds, []);
  });

  test("the block is hard-capped and keeps its closing lines", () => {
    const many = ["## Mechanism: Workers", ...Array.from({ length: 16 }, (_, i) => `### WRK-${i + 1}: Rule ${i}\n- Applies-To: server/**\n- Guard: workers:c${i}\n- Rule: ${"x".repeat(400)}`)].join("\n");
    const r = D.resolveDesignRulesForTask({ parsed: D.parseDesignRules(many), item: { taskType: "fix", owns: ["server/a.mjs"] } });
    assert.ok(r.block.length <= 4000, `block is ${r.block.length} chars`);
    assert.match(r.block, /…\(more rules in docs\/DESIGN_RULES\.md\)\nBefore finishing: run .*\nFix gate: /);
  });

  test("launchWorker puts the matched rules into the real bee brief (and none for a scout)", () => {
    const dir = projectWith(MINI_DOC);
    const fake = { projectExtraFolders: () => [], grantedFolders: () => [], followups: new Map(), handoffNotesBlock: () => "", steerNotes: new Map(), heavyWorkers: new Set(), runProvider: (o) => o, safeUpsertWorker: () => {} };
    const pick = { provider: { id: "claude", runner: "claude" }, providerId: "claude" };
    const run = (item) => Orchestrator.prototype.launchWorker.call(fake, item, pick, { workerId: "w1", threadId: "t1", project: { name: "P", path: dir }, manual: false, heavy: false });
    const coder = run({ taskType: "fix", task: "Fix the session name in src-tauri/src/audio_branding.rs" });
    assert.match(coder.prompt, /## Design rules for this task/);
    assert.match(coder.prompt, /- AUD-01 Event driven: No polling timers\. \[guard audio:event-driven-no-poll\]/);
    assert.match(coder.prompt, /NO_NEW_GUARD_REASON/);
    assert.ok(coder.prompt.indexOf("Fix the session name") < coder.prompt.indexOf("## Design rules"), "rules follow the task text");
    const scout = run({ taskType: "scout", role: "scout", readOnly: true, task: "Read src-tauri/src/audio_branding.rs" });
    assert.doesNotMatch(scout.prompt, /Design rules/);
    const steered = Orchestrator.prototype.runSteered.call(fake, { taskType: "code", task: "edit web/airspace.js" }, pick, { workerId: "w1", threadId: "t1", project: { name: "P", path: dir }, manual: false, heavy: false, previous: null, step: { kind: "followup", text: "also this" } });
    assert.match(steered.prompt, /- GPU-01 No popup windows/, "a fresh steered relaunch keeps its rules");
  });
});

describe("fix-bee completion gate", () => {
  const fix = { taskType: "fix" };
  test("does nothing when the project has no docs/DESIGN_RULES.md", () => {
    const g = D.checkFixGuardGate([{ ok: true, workerId: "a", item: fix, diffStat: { files: ["web/app.js"] } }], { projectPath: projectWith(null) });
    assert.deepEqual(g, { applies: false, gaps: [], waived: [], satisfied: [] });
  });

  test("rules doc or tests/guards/ change = satisfied; NO_NEW_GUARD_REASON = waived; otherwise a gap", () => {
    const dir = projectWith(MINI_DOC);
    const g = D.checkFixGuardGate([
      { ok: true, workerId: "a", name: "Alpha", item: fix, diffStat: { files: [{ status: "M", path: "web/app.js" }] }, text: "fixed it" },
      { ok: true, workerId: "b", name: "Bravo", item: fix, diffStat: { files: ["web/app.js", "tests\\guards\\gpu_css.guard.mjs"] } },
      { ok: true, workerId: "c", name: "Charlie", item: fix, diffStat: { files: ["docs/DESIGN_RULES.md"] } },
      { ok: true, workerId: "d", name: "Delta", item: fix, diffStat: { files: ["web/app.js"] }, text: "done\nNO_NEW_GUARD_REASON: one-off typo in a tooltip label" },
      { ok: true, workerId: "e", name: "Echo", item: fix, text: "NO_NEW_GUARD_REASON: <why>" },
    ], { projectPath: dir });
    assert.equal(g.applies, true);
    assert.deepEqual(g.satisfied.map((x) => x.workerId), ["b", "c"]);
    assert.deepEqual(g.satisfied[0].files, ["tests/guards/gpu_css.guard.mjs"]);
    assert.deepEqual(g.waived, [{ workerId: "d", name: "Delta", reason: "one-off typo in a tooltip label" }]);
    assert.deepEqual(g.gaps, [{ workerId: "a", name: "Alpha", filesKnown: true }, { workerId: "e", name: "Echo", filesKnown: false }], "an empty / placeholder reason does not count");
  });

  test("only finished, writable fix bees are checked; the batch's files are the fallback", () => {
    const dir = projectWith(MINI_DOC);
    const g = D.checkFixGuardGate([
      { ok: true, workerId: "code", item: { taskType: "code" } },
      { ok: false, workerId: "failed", item: fix },
      { blocked: true, workerId: "blocked", item: fix },
      { ok: true, userStopped: true, workerId: "stopped", item: fix },
      { ok: true, workerId: "ro", item: { taskType: "fix", readOnly: true } },
      { ok: true, workerId: "batch", item: fix },
    ], { projectPath: dir, batchFiles: [{ status: "A", path: "tests/guards/new.guard.mjs" }] });
    assert.deepEqual(g.satisfied.map((x) => x.workerId), ["batch"]);
    assert.deepEqual(g.gaps, []);
  });

  test("formatAuditBlock reports missing regression protection (alone or with overlap flags)", () => {
    const guardGate = { applies: true, gaps: [{ workerId: "a", name: "Alpha", filesKnown: true }], waived: [{ workerId: "d", name: "Delta", reason: "one-off" }], satisfied: [] };
    assert.equal(formatAuditBlock({ overlaps: [], outOfClaim: [], guardGate }), [
      "## Fix regression-guard check (docs/DESIGN_RULES.md)",
      "- MISSING REGRESSION GUARD: fix bee Alpha changed neither docs/DESIGN_RULES.md nor tests/guards/ and gave no NO_NEW_GUARD_REASON: note",
      "- no new guard (Delta): one-off",
    ].join("\n"));
    const both = formatAuditBlock({ overlaps: [{ file: "a.js", workers: [{ name: "X" }, { name: "Y" }] }], outOfClaim: [], guardGate });
    assert.match(both, /^## File overlap & ownership check[\s\S]*- OVERLAP: a\.js edited by X, Y\n## Fix regression-guard check/);
    assert.equal(formatAuditBlock({ overlaps: [], outOfClaim: [] }), "", "nothing to flag = no block");
  });
});
