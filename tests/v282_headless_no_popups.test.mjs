// v2.8.2 (WRK-23): a Studio bee started Godot without --headless and its window popped up while the user was working.
// Every worker, Studio Lead and Queen prompt now carries the No pop-ups / headless-only rule. Offline: fake CLIs, one
// temporary git repository, a temporary data folder; no engine, browser or window is ever started.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { cliPromptMaxBytes } from "../server/context_meter.mjs";
import { createWorktreeManager } from "../server/git_worktrees.mjs";
import { LEAD_NO_POPUP_RULE, NO_POPUP_MARK, NO_POPUP_REMINDER, NO_POPUP_RULES, QUEEN_NO_POPUP_RULE } from "../server/headless_rules.mjs";
import { Orchestrator, QUEEN_FORMAT, WORKER_SPEED_RULES, buildQueenContext } from "../server/orchestrator.mjs";
import { buildRouterState } from "../server/router.mjs";
import { StateStore } from "../server/state_store.mjs";
import { createStudioServices } from "../server/studio_services.mjs";
import { execHiddenAsync } from "../server/subprocess.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v282-"));
const closers = [];
after(async () => {
  for (const c of closers) { try { await c(); } catch { /* already closed */ } }
  try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }); } catch { /* a slow antivirus may still hold a file */ }
});
const bytes = (s) => Buffer.byteLength(s, "utf8");
const count = (s, part) => s.split(part).length - 1;

/** Every tool family the rule must name, with the switch that keeps it off the screen. */
const FLAGS = [
  ["Godot", /Godot[^.;]*`--headless`/], ["Godot dummy renderer", /`--rendering-driver dummy`/],
  ["Unreal", /Unreal[^.;]*`-NullRHI -unattended -nop4 -nosplash`/], ["Unity", /Unity[^.;]*`-batchmode -nographics -quit`/],
  ["Blender", /Blender[^.;]*`-b` \/ `--background`/], ["browsers", /[Bb]rowsers[^.;]*`--headless=new`/], ["Playwright", /Playwright/], ["Electron", /Electron/],
];
function assertFullRule(prompt, who) {
  assert.equal(count(prompt, NO_POPUP_MARK), 1, `${who}: the rule is there exactly once`);
  for (const [name, re] of FLAGS) assert.match(prompt, re, `${who}: ${name}`);
  assert.match(prompt, /NEVER open a visible window/, who);
  assert.match(prompt, /only when the user explicitly asks to launch, play or preview/i, who);
  assert.match(prompt, /GPU screenshot[^\n]*offscreen[^\n]*ask first/, who);
  assert.match(prompt, /cannot be verified headless or needs[^\n]*eyes or hands[^\n]*headed window for this next test\?[^\n]*only after approval/i, who);
}

const fakeOrch = () => ({
  projectExtraFolders: () => [], grantedFolders: () => [], standaloneCwd: () => root, followups: new Map(), handoffNotesBlock: () => "", steerNotes: new Map(),
  heavyWorkers: new Set(), runProvider: (o) => o, safeUpsertWorker: () => {},
});
const pickOf = (id, runner = id) => ({ provider: { id, runner }, providerId: id });
const launch = (item, { pick = pickOf("claude"), fake = fakeOrch() } = {}) => Orchestrator.prototype.launchWorker.call(fake, item, pick, { workerId: "w1", threadId: "t1", project: null, manual: false, heavy: false }).prompt;
const steer = (item, previous = null) => Orchestrator.prototype.runSteered.call(fakeOrch(), item, pickOf("claude"), { workerId: "w1", threadId: "t1", project: null, manual: false, heavy: false, previous, step: { kind: "followup", text: "also check the menu" } }).prompt;

describe("regular bees", () => {
  test("coding, test and read-only bees get the rule once, next to the speed rules", () => {
    for (const taskType of ["code", "fix", "build", "test"]) assertFullRule(launch({ taskType, task: "Import the Godot project" }), taskType);
    assert.ok(launch({ taskType: "code", task: "x" }).includes(WORKER_SPEED_RULES));
    assertFullRule(launch({ taskType: "scout", role: "scout", readOnly: true, task: "Look around" }), "scout");
  });

  test("a steered relaunch keeps it: in full for a fresh session, as one line for a resumed one", () => {
    assertFullRule(steer({ taskType: "code", task: "Import the Godot project" }), "fresh relaunch");
    const resumed = steer({ taskType: "code", task: "Import the Godot project" }, { sessionId: "s1", text: "" });
    assert.ok(resumed.includes(NO_POPUP_REMINDER)); assert.ok(resumed.includes("also check the menu"));
    assert.ok(!resumed.includes(NO_POPUP_MARK), "the full rule is already in that session");
  });

  test("an oversized brief is clipped in the middle, never at the rule", () => {
    const pick = pickOf("gemini", "agy"); const prompt = launch({ taskType: "code", task: "step: do the thing\n".repeat(30_000) }, { pick });
    assert.ok(bytes(prompt) <= cliPromptMaxBytes({ runner: "agy", providerId: "gemini" })); assertFullRule(prompt, "clipped brief");
  });
});

describe("Direct model chat and smart capability routing", () => {
  const direct = (opts) => {
    const o = Object.create(Orchestrator.prototype);
    o.store = { state: { settings: { promptSuggestions: false } }, getThread: () => ({ id: "t1", title: "T" }), getMessages: () => [], getContextSettings: () => ({ autoCompactAt: "auto" }) };
    return o.directPrompt("t1", { text: "import the game", label: "Sonnet", ...opts });
  };
  test("a fresh session gets the full rule, a resumed one only the new message", () => {
    assertFullRule(direct({}), "direct"); assertFullRule(direct({ readOnly: true }), "direct read-only");
    assert.equal(direct({ resuming: true }).trim(), "import the game");
  });
  test("huge user rules are clipped, never the No pop-ups rule", () => {
    const runHint = { providerId: "gemini", runner: "agy" }; const prompt = direct({ rules: "Always be careful.\n".repeat(30_000), runHint });
    assert.ok(bytes(prompt) <= cliPromptMaxBytes(runHint)); assertFullRule(prompt, "clipped direct prompt");
  });
});

describe("Queen Bee", () => {
  test("QUEEN_FORMAT (sent on every turn, fresh and resumed) makes her brief departments and bees headless", () => {
    assert.ok(QUEEN_FORMAT.includes(`\n${QUEEN_NO_POPUP_RULE}\n`));
    for (const re of [/Godot `--headless`/, /Unreal `-NullRHI/, /Unity `-batchmode/, /Blender `--background`/, /browsers `--headless=new`/, /department/, /task or brief/, /human playtest/, /headed window/, /ask first with USER_QUESTIONS/, /only after approval/]) assert.match(QUEEN_NO_POPUP_RULE, re);
  });
});

test("Lead rule and reminder cover check commands and an approved headed test", () => {
  assert.match(LEAD_NO_POPUP_RULE, /Honey Climb \/ Ever-Buzz check command/); assert.match(LEAD_NO_POPUP_RULE, /Godot: `--headless`/);
  assert.match(NO_POPUP_REMINDER, /approved a headed window for this test/);
});

describe("prompt sizes", () => {
  test("the texts stay short and the resumed Queen header does not grow", () => {
    assert.ok(NO_POPUP_RULES.split("\n").length <= 5, "heading + at most 4 lines"); assert.ok(bytes(NO_POPUP_RULES) <= 1300, `${bytes(NO_POPUP_RULES)} B`);
    assert.ok(bytes(QUEEN_NO_POPUP_RULE) <= 950, `${bytes(QUEEN_NO_POPUP_RULE)} B`); assert.ok(bytes(LEAD_NO_POPUP_RULE) <= 320); assert.ok(bytes(NO_POPUP_REMINDER) <= 200);
    assert.doesNotMatch(buildQueenContext({ protocol: "normal", resuming: true, activeWorkers: 0 }), /pop-ups?/i);
  });
});

// ------------------------------------------------------------------------------------------------ Hive Studio
const json = (marker, v) => `${marker}:\n\`\`\`json\n${JSON.stringify(v)}\n\`\`\``;
async function makeRepo() {
  const dir = path.join(root, "repo"); fs.mkdirSync(path.join(dir, "game"), { recursive: true }); fs.writeFileSync(path.join(dir, "game", "main.gd"), "extends Node\n");
  const git = async (...args) => { const r = await execHiddenAsync("git", args, { cwd: dir }); assert.ok(r.ok, r.stderr || r.error); };
  await git("init", "-q", "-b", "main");
  for (const [k, v] of [["core.autocrlf", "false"], ["commit.gpgsign", "false"], ["user.name", "Test Bee"], ["user.email", "bee@example.invalid"], ["core.hooksPath", path.join(dir, ".no-hooks")]]) await git("config", k, v);
  await git("add", "-A"); await git("commit", "-q", "-m", "initial");
  return dir;
}

describe("Hive Studio", { timeout: 120_000 }, () => {
  test("Lead and worker prompts carry the rule, and a Lead writes the switches into her tasks", async () => {
    const seen = {}; let n = 0; let orch = null;
    const answer = (o) => {
      if (/## Studio job finished/.test(o.prompt)) return "REPLY_TO_USER:\nDone.";
      if (/## Now: plan the work/.test(o.prompt)) { seen.lead = o.prompt; return json("DEPT_DISPATCH", { tasks: [{ name: "Import", task: "Import the project", taskType: "code", needs: [] }] }); }
      if (/## Now: review/.test(o.prompt)) return json("DEPT_REPORT", { status: "done", summary: "finished" });
      if (/You are a worker of the/.test(o.prompt)) { seen.worker = o.prompt; fs.writeFileSync(path.join(o.cwd, "game", "new.gd"), "extends Node\n"); return "done"; }
      seen.queen = o.prompt; return `REPLY_TO_USER:\nOn it.\n\n${json("DEPT_DISPATCH", { departments: [{ dept: "Game", brief: "Import the Godot project" }] })}`;
    };
    const runners = {
      startRun: (o) => ({ runId: `run_${++n}`, pid: 0, promise: new Promise((r) => setTimeout(r, 5)).then(() => ({ ok: true, text: answer(o), steps: [] })) }),
      stopRun: async () => ({ ok: true, confirmed: true }), killAll: async () => [], listRuns: () => [],
    };
    const dataDir = path.join(root, "data"); fs.mkdirSync(dataDir);
    const store = new StateStore({ dataDir, swarmStatePath: path.join(dataDir, "swarm.json"), storage: "sqlite" }); store.setProtocol("full_tilt");
    const project = store.addProject({ name: "Demo", path: await makeRepo() }); store.updateProject(project.id, { studio: { enabled: true, workspace: "isolated_worktrees" } });
    const thread = store.addThread({ title: "Chat", projectId: project.id });
    const claude = { id: "claude", label: "claude", cli: "claude", runner: "claude", model: "m", effort: "medium", tier: "flagship", quotaGroup: "claude", capabilities: ["queen", "plan", "code", "fix", "test", "review", "read_heavy", "summarize"], defaultPrio: "normal", available: true };
    const getRouterState = async () => buildRouterState({ providers: { claude }, telemetry: {}, priorities: {}, enabled: {}, order: ["claude"], protocol: "full_tilt", safety: {}, claudeActive: 0 });
    const worktrees = createWorktreeManager({ dataDir });
    const hive = createStudioServices({ store, dataDir, orchestrator: () => orch, runners, worktrees, emit: () => {}, getRouterState, getTelemetry: async () => ({ providers: {} }) });
    orch = new Orchestrator({ store, getRouterState, runners, emit: () => {}, worktrees, studio: hive.studio, jobRegistry: { ...hive.registry, stopAll: hive.stopAll, activeCount: hive.activeCount }, launchStaggerMs: 0 });
    closers.push(async () => { hive.close(); await hive.stopAll("shutdown"); store.close?.(); });
    hive.studio.createDept({ projectId: project.id, name: "Game", owns: ["game"], icon: "🎮" });
    await orch.handleMessage(thread.id, "import the game");
    const t0 = Date.now(); let job = null;
    while (!(job = hive.studio.jobs(project.id)[0])) { assert.ok(Date.now() - t0 < 60_000, "a Studio job starts"); await new Promise((r) => setTimeout(r, 10)); }
    await hive.studio.whenDone(job.id);
    const done = hive.studio.job(job.id); assert.equal(done.status, "ready", done.reason || "");

    assertFullRule(seen.lead, "Lead"); assert.ok(seen.lead.includes(LEAD_NO_POPUP_RULE), "the Lead passes the switches on");
    assertFullRule(seen.worker, "Studio worker"); assert.ok(seen.worker.includes(WORKER_SPEED_RULES));
    assert.ok(seen.queen.includes(QUEEN_NO_POPUP_RULE), "Queen");
  });
});
