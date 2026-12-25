// v2.5.0 (PLG-03) skill discovery + delivery: Codex / `.agents` skill roots, the ONE SKILL_PRIORITY (unknown sources
// rank last), `bridgeTargetInfo("codex")` without self-copy, per-CLI `extensionsSummary()` filtered BEFORE the slice,
// hash-verified `computeReach()`, single-skill Share through the non-destructive Bridge, warm session model pinning and
// runtime unsupported-model suppression. Fully offline: every home / data / project folder is a temp dir and every
// CLI run is an injected fake.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as X from "../server/extensions.mjs";
import { StateStore } from "../server/state_store.mjs";
import { Orchestrator, looksLikeUnsupportedModel, itemBriefFor } from "../server/orchestrator.mjs";
import { buildRouterState } from "../server/router.mjs";
import { resolveSeatModel } from "../server/cli_models.mjs";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v250-reach-"));
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ } });
let n = 0;
const tmp = (name) => { const d = path.join(tmpRoot, `${name}-${++n}`); fs.mkdirSync(d, { recursive: true }); return d; };
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); return file; };
const skillMd = (name, desc = "") => `---\nname: ${name}\ndescription: ${desc || `${name} skill`}\n---\n# ${name}\nbody of ${name}\n`;
// Fast tier on purpose: the store runs in JSON mode in a temp dir (no SQLite, no listener) and every CLI run is an
// in-memory fake, so these orchestrator checks finish in well under 100 ms (allowlisted by name in
// scripts/test_tiers.mjs FAST_TIER_ALLOWLIST).
const makeStore = (opts) => new StateStore(opts);
const makeOrchestrator = (opts) => new Orchestrator(opts);
const sk = (source, slug, extra = {}) => ({ id: `${source}:${slug}`, slug, name: slug, source, enabled: true, path: null, description: "", ...extra });

describe("skill roots, priority and bridge target", () => {
  test("Codex user skills and <project>/.agents/skills are discovered (dot-folders like .system skipped)", () => {
    const home = tmp("home"); const project = tmp("proj");
    write(path.join(home, ".codex", "skills", "cx-one", "SKILL.md"), skillMd("cx-one"));
    write(path.join(home, ".codex", "skills", ".system", "hidden", "SKILL.md"), skillMd("hidden"));
    write(path.join(home, ".codex", "skills", ".system", "SKILL.md"), skillMd("system"));
    write(path.join(project, ".agents", "skills", "agents-one", "SKILL.md"), skillMd("agents-one"));
    const roots = X.skillRoots({ homeDir: home, projectPath: project });
    assert.ok(roots.some((r) => r.source === "codex" && r.dir === path.join(home, ".codex", "skills") && r.plugin === false));
    assert.ok(roots.some((r) => r.source === "project-agents" && r.dir === path.join(project, ".agents", "skills")));
    assert.ok(!X.skillRoots({ homeDir: home }).some((r) => r.source === "project-agents"), "no project = no .agents root");
    const skills = X.discoverSkills({ homeDir: home, projectPath: project });
    assert.deepEqual(skills.map((s) => s.id).sort(), ["codex:cx-one", "project-agents:agents-one"]);
  });

  test("SKILL_PRIORITY is the one canonical order and findSkillForSlash ranks unknown sources LAST (never -1)", () => {
    assert.deepEqual([...X.SKILL_PRIORITY], ["project", "project-agents", "hmd-plugin", "claude-code", "antigravity", "antigravity-plugin", "codex"]);
    assert.equal(X.skillRank("project"), 0);
    assert.equal(X.skillRank("mystery-source"), 999);
    const hits = [sk("mystery-source", "deploy"), sk("codex", "deploy"), sk("project", "deploy"), sk("claude-code", "deploy")];
    assert.equal(X.findSkillForSlash(hits, "deploy").source, "project", "project wins over an unknown source");
    assert.equal(X.findSkillForSlash([sk("mystery-source", "deploy"), sk("codex", "deploy")], "deploy").source, "codex", "a known source beats an unknown one");
    assert.equal(X.findSkillForSlash([sk("mystery-source", "deploy")], "deploy").source, "mystery-source", "unknown still resolves when alone");
  });

  test("bridgeTargetInfo('codex') lists codex as its own skill source, so Codex skills never copy onto themselves", () => {
    const home = tmp("home");
    assert.deepEqual(X.bridgeTargetInfo("codex", { homeDir: home }).skillSources, ["codex"]);
    write(path.join(home, ".codex", "skills", "cx-only", "SKILL.md"), skillMd("cx-only"));
    const { actions } = X.planBridge({ targets: ["codex"], includeRules: false, includeMcp: false, homeDir: home });
    const a = actions.find((x) => x.kind === "skill" && x.name === "cx-only");
    assert.equal(a.action, "skip"); assert.equal(a.reason, "already native to this CLI");
  });
});

describe("extensionsSummary: per-CLI filter BEFORE the slice", () => {
  const skills = [
    ...Array.from({ length: 50 }, (_, i) => sk("codex", `cx-${String(i).padStart(2, "0")}`)),
    sk("claude-code", "cc-one"), sk("antigravity", "ag-one"),
    sk("project", "proj-one"), sk("project-agents", "agents-one"),
    sk("codex", "proj-one"), // same slug as the project skill -> deduped
    sk("project", "off", { enabled: false }),
  ];
  const slugsOf = (lines) => lines.filter((l) => l.startsWith("- /")).map((l) => l.slice(3).split(" ")[0]);

  test("Queen (cli: null) is unfiltered but priority-sorted + deduped before the cap", () => {
    const lines = X.extensionsSummary({ skills }, { maxSkills: 5 });
    assert.deepEqual(slugsOf(lines), ["proj-one", "agents-one", "cc-one", "ag-one", "cx-00"]);
    assert.match(lines[0], /^Enabled skills \(54;/, "54 unique enabled slugs");
    assert.match(lines.at(-1), /…and 49 more/);
  });

  test("a Codex bee drops codex + project-agents skills BEFORE slicing; Codex skills never crowd out project skills", () => {
    assert.deepEqual(slugsOf(X.extensionsSummary({ skills }, { maxSkills: 40, cli: "codex" })), ["proj-one", "cc-one", "ag-one"]);
    const agy = slugsOf(X.extensionsSummary({ skills }, { maxSkills: 3, cli: "agy" }));
    assert.deepEqual(agy, ["proj-one", "agents-one", "cc-one"], "project skills first even with 50 Codex skills and a tiny cap");
    const claude = slugsOf(X.extensionsSummary({ skills }, { maxSkills: 3, cli: "claude" }));
    assert.deepEqual(claude, ["agents-one", "ag-one", "cx-00"], "claude-code + project (.claude/skills) load natively in Claude");
    assert.deepEqual(X.extensionsSummary({ skills: [sk("codex", "only")] }, { cli: "codex" }), [], "nothing left -> no lines");
  });

  test("itemBriefFor picks the bee's own CLI brief, else the shared brief", () => {
    const item = { brief: "SHARED", briefByCli: { codex: "CODEX-ONLY" } };
    assert.equal(itemBriefFor(item, { providerId: "codex" }), "CODEX-ONLY");
    assert.equal(itemBriefFor(item, { providerId: "gclaude:work" }), "SHARED");
    assert.equal(itemBriefFor({ brief: "B" }, { provider: { id: "claude" } }), "B");
    assert.equal(itemBriefFor({}, null), "");
  });
});

describe("computeReach: native / hash-verified bridged / none, Default account only", () => {
  test("native in its own CLI, bridged only for a hash-equal copy, none for a different same-name skill", () => {
    const home = tmp("home");
    const src = write(path.join(home, ".claude", "skills", "lint-fix", "SKILL.md"), skillMd("lint-fix"));
    write(path.join(home, ".codex", "skills", "lint-fix", "SKILL.md"), skillMd("lint-fix")); // identical copy
    write(path.join(home, ".gemini", "config", "skills", "lint-fix", "SKILL.md"), skillMd("lint-fix", "a DIFFERENT skill")); // same name, other text
    const skills = X.discoverSkills({ homeDir: home });
    const item = skills.find((s) => s.id === "claude-code:lint-fix");
    assert.equal(item.path, src);
    assert.deepEqual(X.computeReach(item, { skills, homeDir: home }), { claude: "native", agy: "none", codex: "bridged", accountScope: "Default account" });
    fs.writeFileSync(path.join(home, ".codex", "skills", "lint-fix", "SKILL.md"), skillMd("lint-fix", "edited")); // copy drifted
    assert.equal(X.computeReach(item, { skills, homeDir: home }).codex, "none", "a drifted copy is no longer bridged");
    assert.deepEqual(X.computeReach({ kind: "plugin", cli: "agy" }), { claude: "none", agy: "native", codex: "none", accountScope: "Default account" });
    assert.deepEqual(X.computeReach(null), { claude: "none", agy: "none", codex: "none", accountScope: "Default account" });
  });
});

describe("single-skill Share through the non-destructive Bridge", () => {
  test("skillIds bridges only the chosen skill, never overwrites a different existing skill, and validates ids", () => {
    const home = tmp("home");
    write(path.join(home, ".claude", "skills", "share-me", "SKILL.md"), skillMd("share-me"));
    write(path.join(home, ".claude", "skills", "keep-home", "SKILL.md"), skillMd("keep-home"));
    const clash = write(path.join(home, ".gemini", "config", "skills", "share-me", "SKILL.md"), skillMd("share-me", "agy's own"));
    const opts = { homeDir: home, targets: ["codex", "antigravity"], skillIds: ["claude-code:share-me"], includeRules: false, includeMcp: false, now: 1_800_000_000_000 };
    const prev = X.previewBridge(opts);
    assert.ok(prev.actions.every((a) => a.kind === "skill" && a.name === "share-me"), "only the selected skill is planned");
    const r = X.applyBridge(opts);
    assert.equal(fs.readFileSync(path.join(home, ".codex", "skills", "share-me", "SKILL.md"), "utf8"), skillMd("share-me"));
    assert.equal(fs.readFileSync(clash, "utf8"), skillMd("share-me", "agy's own"), "the different agy skill is untouched");
    assert.equal(r.actions.find((a) => a.target === "antigravity").reason, "a different skill with this name already exists (left untouched)");
    assert.ok(!fs.existsSync(path.join(home, ".codex", "skills", "keep-home")), "unselected skills are not copied");
    assert.equal(r.summary.create, 1);
    assert.throws(() => X.planBridge({ ...opts, skillIds: [] }), /skillIds/);
    assert.throws(() => X.planBridge({ ...opts, skillIds: ["bad id with spaces"] }), /skillIds/);
    assert.equal(X.isPortableSkill({ path: "x/SKILL.md", plugin: null }), true);
    assert.equal(X.isPortableSkill({ path: "x/SKILL.md", plugin: "bundle" }), false, "plugin-bundled skills stay with their plugin");
  });
});

describe("warm session model pinning + runtime unsupported-model suppression", () => {
  const setup = () => {
    const data = tmp("data");
    const store = makeStore({ dataDir: data, swarmStatePath: path.join(data, "s.json"), storage: "json" });
    const th = store.addThread({ title: "t" });
    const PROVS = { claude: { id: "claude", label: "Claude · Opus 5.5", tier: "flagship", runner: "claude", binPath: "fake", capabilities: ["queen", "plan", "review"], queenOnly: true, readOnly: true, quotaGroup: "claude", defaultPrio: "burn", available: true, model: "claude-opus-5-5", modelSource: "builtin" } };
    return { store, th, PROVS };
  };

  test("store: cliSessionModels records the model a session STARTED with and clears with the session", () => {
    const { store, th } = setup();
    store.setCliSession(th.id, "claude", "sess-aaaa-1111", "claude-opus-5-5");
    assert.equal(store.cliSessionModelFor(th.id, "claude"), "claude-opus-5-5");
    store.setCliSession(th.id, "claude", "sess-aaaa-1111", "claude-opus-5-6"); // same session resumed -> keeps its start model
    assert.equal(store.cliSessionModelFor(th.id, "claude"), "claude-opus-5-5");
    store.setCliSession(th.id, "claude", "sess-bbbb-2222", "claude-opus-5-6"); // a fresh session
    assert.equal(store.cliSessionModelFor(th.id, "claude"), "claude-opus-5-6");
    store.setCliSession(th.id, "claude", "sess-cccc-3333"); // unknown model -> no stale pin
    assert.equal(store.cliSessionModelFor(th.id, "claude"), null);
    store.setCliSession(th.id, "claude", "sess-dddd-4444", "bad model id!");
    assert.equal(store.cliSessionModelFor(th.id, "claude"), null);
    store.setCliSession(th.id, "claude", null);
    assert.equal(store.cliSessionModelFor(th.id, "claude"), null);
  });

  test("a warm resumed Queen session keeps its starting model after a catalog refresh; a fresh session takes the new default", async () => {
    const { store, th, PROVS } = setup();
    store.updateSettings({ taskModels: { queen: { providerId: "claude", model: "", effort: "high" } } });
    const calls = [];
    let failResume = false;
    const orch = makeOrchestrator({
      store, launchStaggerMs: 0,
      getRouterState: async () => buildRouterState({ providers: PROVS, order: ["claude"], protocol: store.getProtocol(), safety: { ...store.getSafety(), apiKeyModeActive: false } }),
      runners: { startRun: ({ provider, model, resume }) => {
        calls.push({ model: model || provider.model, resume: resume || null });
        const bad = failResume && resume;
        return { runId: `r${calls.length}`, pid: null, promise: Promise.resolve(bad ? { ok: false, text: "", error: "No conversation found with session ID", steps: [] } : { ok: true, text: "hello", steps: [], sessionId: `sess-${String(calls.length).padStart(4, "0")}-aaaa` }) };
      } },
    });
    await orch.runQueen({ threadId: th.id, prompt: "one" });
    assert.deepEqual(calls[0], { model: "claude-opus-5-5", resume: null });
    assert.equal(store.cliSessionModelFor(th.id, "claude"), "claude-opus-5-5");
    // background catalog refresh auto-promotes the seat default to Opus 5.6
    PROVS.claude = { ...PROVS.claude, model: "claude-opus-5-6", label: "Claude · Opus 5.6", modelSource: "latest" };
    await orch.runQueen({ threadId: th.id, prompt: "two" });
    assert.deepEqual(calls[1], { model: "claude-opus-5-5", resume: "sess-0001-aaaa" }, "the warm session stays on the model it started with");
    // the session cannot be resumed -> the fresh fallback session starts on the new default and is recorded with it
    failResume = true;
    await orch.runQueen({ threadId: th.id, prompt: "three" });
    assert.deepEqual(calls[2], { model: "claude-opus-5-5", resume: "sess-0002-aaaa" }, "the resume attempt still used the pinned model");
    assert.deepEqual(calls[3], { model: "claude-opus-5-6", resume: null });
    assert.equal(store.cliSessionModelFor(th.id, "claude"), "claude-opus-5-6");
  });

  test("an auto-promoted model the CLI rejects is suppressed for that seat with a 'Retry with …' suggestion — no blind auto-retry", async () => {
    const { store, th } = setup();
    const suppressed = []; let runs = 0;
    const latest = { id: "claude", label: "Claude · Opus 5.6", runner: "claude", binPath: "fake", model: "claude-opus-5-6", modelSource: "latest" };
    const orch = makeOrchestrator({
      store, launchStaggerMs: 0, getRouterState: async () => ({ providers: {}, order: [] }),
      runners: { startRun: () => { runs++; return { runId: "r", pid: null, promise: Promise.resolve({ ok: false, text: "", steps: [], error: "API Error: 404 model: claude-opus-5-6 is not supported by this version" }) }; } },
      modelUpdates: () => ({ suppress: (seat, id) => { suppressed.push([seat, id]); return true; } }),
      getCachedProviders: () => ({ claude: { model: "claude-opus-5-5", label: "Claude · Opus 5.5" } }),
    });
    const workDir = tmp("work");
    const res = await orch.runProvider({ provider: latest, prompt: "x", cwd: workDir, readOnly: true, role: "queen", workerId: "q1", threadId: th.id, task: "queen" });
    assert.equal(runs, 1, "never auto-retried");
    assert.deepEqual(suppressed, [["claude", "claude-opus-5-6"]]);
    assert.deepEqual(res.unsupportedModel, { seat: "claude", providerId: "claude", model: "claude-opus-5-6", suppressed: true, retryModel: "claude-opus-5-5", suggestion: "Retry with Opus 5.5" });
    const notice = store.getMessages(th.id).find((m) => m.meta?.unsupportedModel);
    assert.match(notice.text, /Retry with Opus 5\.5/);
    // a user pin / explicit model / generic failure is never suppressed
    await orch.runProvider({ provider: { ...latest, modelSource: "pin" }, prompt: "x", cwd: workDir, readOnly: true, role: "queen", workerId: "q2", threadId: th.id, task: "queen" });
    await orch.runProvider({ provider: latest, model: "claude-opus-5-6-custom", prompt: "x", cwd: workDir, readOnly: true, role: "queen", workerId: "q3", threadId: th.id, task: "queen" });
    assert.equal(suppressed.length, 1);
    assert.equal(looksLikeUnsupportedModel("Error: rate limit exceeded (429)"), false);
    assert.equal(looksLikeUnsupportedModel("invalid model: claude-opus-5-6"), true);
    assert.equal(looksLikeUnsupportedModel("model_not_found"), true);
    assert.equal(looksLikeUnsupportedModel("not signed in"), false);
  });

  test("a seat-scoped suppression (`<seat>:<id>`) only affects that seat's resolver", () => {
    const catalog = { claude: [{ id: "claude-opus-5-5", label: "Opus 5.5" }, { id: "claude-opus-5-6", label: "Opus 5.6", minCliVersion: "2.1.0" }] };
    const base = { catalog, builtins: { claude: "claude-opus-5-5", fable: "claude-opus-5-5" }, cliVersions: { claude: "2.1.400" }, now: 1_800_000_000_000 };
    assert.equal(resolveSeatModel({ ...base, seat: "claude" }).id, "claude-opus-5-6");
    assert.equal(resolveSeatModel({ ...base, seat: "claude", suppressed: ["claude:claude-opus-5-6"] }).id, "claude-opus-5-5");
    assert.equal(resolveSeatModel({ ...base, seat: "fable", suppressed: ["claude:claude-opus-5-6"] }).id, "claude-opus-5-6", "another seat keeps it");
  });
});

describe("v2.5.0 sweep fixes: symlink-safe skills, collision-resistant ids, non-destructive model retry", () => {
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const tryLink = (target, link, type) => { try { fs.symlinkSync(target, link, type); return true; } catch { return false; } };

  test("a junction / symlinked skill folder or SKILL.md is never read, and an escaping Bridge destination is refused", (t) => {
    const home = tmp("home"); const outside = tmp("outside");
    write(path.join(outside, "evil", "SKILL.md"), skillMd("evil"));
    write(path.join(home, ".claude", "skills", "good", "SKILL.md"), skillMd("good"));
    const skillsDir = path.join(home, ".claude", "skills");
    if (!tryLink(path.join(outside, "evil"), path.join(skillsDir, "linked"), "junction")) { t.skip("cannot create a junction here"); return; }
    fs.mkdirSync(path.join(skillsDir, "filelink"));
    const fileLinked = tryLink(path.join(outside, "evil", "SKILL.md"), path.join(skillsDir, "filelink", "SKILL.md"), "file");
    const ids = X.discoverSkills({ homeDir: home }).map((s) => s.id).sort();
    assert.deepEqual(ids, ["claude-code:good"], "junction / symlinked SKILL.md skipped");
    assert.equal(X.safeSkillFile(skillsDir, path.join(skillsDir, "linked")), null);
    if (fileLinked) assert.equal(X.safeSkillFile(skillsDir, path.join(skillsDir, "filelink")), null);
    assert.ok(X.safeSkillFile(skillsDir, path.join(skillsDir, "good")));
    // Bridge: a codex destination slug folder that is a junction pointing outside is never written through
    const codexSkills = path.join(home, ".codex", "skills");
    fs.mkdirSync(codexSkills, { recursive: true });
    const sink = tmp("sink");
    assert.ok(tryLink(sink, path.join(codexSkills, "good"), "junction"));
    assert.equal(X.safeBridgeDest(codexSkills, path.join(codexSkills, "good", "SKILL.md")), false);
    assert.equal(X.safeBridgeDest(codexSkills, path.join(codexSkills, "fresh", "SKILL.md")), true);
    const r = X.applyBridge({ targets: ["codex"], includeRules: false, includeMcp: false, homeDir: home });
    const a = r.actions.find((x) => x.kind === "skill" && x.name === "good");
    assert.equal(a.action, "skip");
    assert.equal(fs.existsSync(path.join(sink, "SKILL.md")), false, "nothing written through the junction");
  });

  test("folders `a.b` and `a-b` get distinct ids; the canonical folder keeps its historical id; share plans exactly one", () => {
    const home = tmp("home");
    write(path.join(home, ".claude", "skills", "a-b", "SKILL.md"), skillMd("a-b", "dash"));
    write(path.join(home, ".claude", "skills", "a.b", "SKILL.md"), skillMd("a.b", "dot"));
    const skills = X.discoverSkills({ homeDir: home });
    const ids = skills.map((s) => s.id);
    assert.equal(new Set(ids).size, 2, "no id collision");
    assert.ok(ids.includes("claude-code:a-b"), "existing id stays valid");
    const dot = skills.find((s) => s.description === "dot");
    assert.match(dot.id, /^claude-code:a-b\+[0-9a-f]{8}$/);
    assert.equal(X.discoverSkills({ homeDir: home }).find((s) => s.description === "dot").id, dot.id, "deterministic");
    assert.equal(Object.hasOwn(dot, "folder"), false, "no internal field leaks");
    const plan = X.planBridge({ targets: ["codex"], includeRules: false, includeMcp: false, homeDir: home, skillIds: [dot.id] });
    const creates = plan.actions.filter((x) => x.kind === "skill" && x.action === "create");
    assert.equal(creates.length, 1);
    assert.equal(plan.internal.find(Boolean).text, skillMd("a.b", "dot"), "the exact matched skill, not its collision twin");
  });

  test("Retry with <model> re-sends the failed prompt WITHOUT truncating later messages or touching CLI sessions", () => {
    const data = tmp("data");
    const store = makeStore({ dataDir: data, swarmStatePath: path.join(data, "s.json"), storage: "json" });
    const th = store.addThread({ title: "t" });
    store.addMessage(th.id, { role: "user", text: "build the thing" });
    const notice = store.addMessage(th.id, { role: "system", text: "rejected", meta: { unsupportedModel: { seat: "claude", providerId: "claude", model: "claude-opus-5-6", suppressed: true, retryModel: "claude-opus-5-5", suggestion: "Retry with Opus 5.5" } } });
    store.addMessage(th.id, { role: "user", text: "a later message" });
    store.addMessage(th.id, { role: "queen", text: "a later reply" });
    store.updateThread?.(th.id, { cliSessions: { claude: "sess-keep" } });
    const before = JSON.stringify(store.getMessages(th.id));
    const sessions = JSON.stringify(store.getThread(th.id).cliSessions);
    const tgt = store.unsupportedRetryTarget(th.id, notice.id, "claude-opus-5-5");
    assert.equal(tgt.user.text, "build the thing", "the failed run's own prompt");
    assert.equal(JSON.stringify(store.getMessages(th.id)), before, "transcript untouched (no truncation)");
    assert.equal(JSON.stringify(store.getThread(th.id).cliSessions), sessions, "CLI sessions untouched");
    assert.throws(() => store.unsupportedRetryTarget(th.id, notice.id, "claude-opus-5-6"), /does not match/);
    assert.throws(() => store.unsupportedRetryTarget(th.id, "nope", "claude-opus-5-5"), /not an unsupported-model notice/);
    store.updateMessageMeta(th.id, notice.id, { unsupportedModel: { ...notice.meta.unsupportedModel, retried: true } });
    assert.throws(() => store.unsupportedRetryTarget(th.id, notice.id, "claude-opus-5-5"), /already retried/);
  });

  test("the Retry button routes through /retry-model (never edit-resend) and the server route never truncates", () => {
    const app = fs.readFileSync(path.join(ROOT, "web", "app.js"), "utf8").replace(/\r\n/g, "\n");
    const fn = app.slice(app.indexOf("async function retryUnsupportedModel("), app.indexOf("async function forkThread("));
    assert.match(fn, /\/retry-model`/);
    assert.doesNotMatch(fn, /edit-resend|regenerateReply/);
    assert.match(app, /if \(retryUm\) \{[^}]*retryUnsupportedModel\(/);
    const idx = fs.readFileSync(path.join(ROOT, "server", "index.mjs"), "utf8").replace(/\r\n/g, "\n");
    const route = idx.slice(idx.indexOf("/retry-model$/"), idx.indexOf("/api\\/workers\\/([\\w-]+)$/"));
    assert.ok(route.length > 100);
    assert.match(route, /unsupportedRetryTarget\(/);
    assert.match(route, /orchestrator\.submitMessage\(/);
    assert.doesNotMatch(route, /editResend|edit-resend|cliSessions/);
  });
});
