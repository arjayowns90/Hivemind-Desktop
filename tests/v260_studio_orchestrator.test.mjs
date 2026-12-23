// v2.6.0 Wave B: Hive Studio orchestration, wiring and routes. Offline and window-free: fake CLIs, real git repositories,
// a real SQLite database and a real loopback server, all in temp folders.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

import { startServer } from "../server/index.mjs";
import { createWorktreeManager } from "../server/git_worktrees.mjs";
import { Orchestrator, projectWriteKey, sameTree } from "../server/orchestrator.mjs";
import { buildRouterState, pickLead } from "../server/router.mjs";
import { StateStore, isUserVisibleThread } from "../server/state_store.mjs";
import { STUDIO_MAX_PARALLEL_DEPARTMENTS, createStudio, detectSealChecks, directiveBlock, effortForAttempt, findConflictMarkers, parseLeadReply, parseQueenDispatch, takeMarker, verifyDirective } from "../server/studio.mjs";
import { createStudioServices } from "../server/studio_services.mjs";
import { execHiddenAsync } from "../server/subprocess.mjs";
import { auditBatchChanges, planWave } from "../server/wave_planner.mjs";
import { workersToKanbanCards } from "../web/v2_ui_bridge.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v260-studio-"));
const closers = [];
after(async () => {
  for (const c of closers) { try { await c(); } catch { /* already closed */ } }
  try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }); } catch { /* a slow antivirus may still hold a file */ }
});
let seq = 0;
const tmp = (tag) => { const d = path.join(root, `${tag}-${++seq}`); fs.mkdirSync(d, { recursive: true }); return d; };
const write = (dir, rel, text) => { const f = path.join(dir, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
const read = (dir, rel) => fs.readFileSync(path.join(dir, rel), "utf8");
const exists = (dir, rel) => fs.existsSync(path.join(dir, rel));
const sha = (s) => crypto.createHash("sha256").update(s, "utf8").digest("hex");
const json = (marker, v) => `${marker}:\n\`\`\`json\n${JSON.stringify(v)}\n\`\`\``;
async function until(fn, what, ms = 45_000) {
  const t0 = Date.now();
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 10)); }
}
async function git(cwd, ...args) {
  const r = await execHiddenAsync("git", args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  if (!r.ok) throw new Error(`git ${args.join(" ")}: ${r.stderr || r.error}`);
  return r.stdout.trim();
}
/** A small two-folder project; its test script passes unless a file called BROKEN exists. */
async function makeRepo({ withGit = true, planned = true } = {}) {
  const dir = tmp("repo");
  write(dir, "ui/view.txt", "view\n"); write(dir, "core/calc.txt", "calc\n"); write(dir, "shared/api.txt", "api\n");
  write(dir, "check.mjs", 'import fs from "node:fs"; process.exit(fs.existsSync("BROKEN") || fs.existsSync("ui/BROKEN") ? 1 : 0);\n');
  write(dir, "package.json", JSON.stringify({ name: "demo", scripts: { test: "node check.mjs" } }));
  if (planned) write(dir, "planned.md", "# Plan\n\n## Wave 1\n- [ ] Build the view\n- [ ] Build the calc\n");
  if (!withGit) return dir;
  await git(dir, "init", "-q", "-b", "main");
  for (const [k, v] of [["core.autocrlf", "false"], ["commit.gpgsign", "false"], ["user.name", "Test Bee"], ["user.email", "bee@example.invalid"], ["core.hooksPath", path.join(dir, ".no-hooks")]]) await git(dir, "config", k, v);
  await git(dir, "add", "-A"); await git(dir, "commit", "-q", "-m", "initial");
  return dir;
}

const PROVIDERS = () => ({
  fable: { id: "fable", label: "Queen Fable", cli: "claude", runner: "claude", model: "claude-fable-5-2", effort: "high", tier: "flagship", quotaGroup: "claude", capabilities: ["queen", "plan", "review"], queenOnly: true, defaultPrio: "burn", available: true },
  claude: { id: "claude", label: "Claude Opus", cli: "claude", runner: "claude", model: "claude-opus-5-6", effort: "medium", tier: "flagship", quotaGroup: "claude", capabilities: ["code", "fix", "build", "test", "review", "read_heavy", "summarize"], defaultPrio: "burn", available: true },
  codex: { id: "codex", label: "Codex Astra", cli: "codex", runner: "codex", model: "gpt-6.3-astra", effort: "medium", tier: "flagship", quotaGroup: "codex", capabilities: ["code", "fix", "build", "test", "review", "read_heavy", "summarize"], defaultPrio: "normal", available: true },
  gemini: { id: "gemini", label: "Gemini Neon", cli: "agy", runner: "agy", model: "gemini-4-neon", effort: "medium", tier: "mid", quotaGroup: "gemini", capabilities: ["code", "review", "read_heavy", "summarize"], defaultPrio: "normal", available: true },
});
const stateWith = ({ telemetry = {}, priorities = {}, providers = PROVIDERS(), order = ["claude", "codex", "gemini"] } = {}) => buildRouterState({ providers, telemetry, priorities, enabled: {}, order, protocol: "full_tilt", safety: {}, claudeActive: 0 });

const kindOf = (o) => (/## Studio job finished/.test(o.prompt) ? "queen_review" : /## Now: plan the work/.test(o.prompt) ? "plan" : /## Now: review/.test(o.prompt) ? "lead_review"
  : /You are a worker of the/.test(o.prompt) ? "worker" : /ROUND \d/.test(o.prompt) ? "council" : /^Improve one measured result/.test(o.prompt) ? "climb" : /^You work in cycles/.test(o.prompt) ? "buzz" : "queen");
const deptOf = (o) => /(?:Lead of (?:the )?|worker of the )"([^"]+)"/.exec(o.prompt)?.[1] || null;

/** Fake CLIs. script(kind, options, helpers) returns the answer; helpers.hang() stays alive until it is stopped. */
function fakeRunners(script) {
  const live = new Map(); const log = []; let n = 0; let peak = 0;
  const api = {
    log, live, killedAll: 0, get peak() { return peak; },
    startRun(o) {
      const runId = `run_${++n}`; const kind = kindOf(o); let end;
      const stopped = new Promise((r) => { end = r; });
      const rec = { runId, kind, dept: deptOf(o), o, at: n }; log.push(rec);
      live.set(runId, { end, rec }); peak = Math.max(peak, live.size);
      // a real CLI needs a moment before it edits anything, so a run stopped right after its start does nothing
      const answer = new Promise((r) => setTimeout(r, 5)).then(() => (live.has(runId) ? script : () => "")(kind, o, { hang: () => new Promise(() => {}), dept: rec.dept, rec }))
        .then((t) => (typeof t === "string" ? { ok: true, text: t, steps: [] } : { ok: true, steps: [], text: "", ...t }), (e) => ({ ok: false, text: "", steps: [], error: e.message }));
      const promise = Promise.race([answer, stopped]).then((r) => { live.delete(runId); return r; });
      return { runId, pid: 0, promise };
    },
    stopRun: async (id) => { live.get(id)?.end({ ok: false, stopped: true, text: "", steps: [], error: "stopped" }); return { ok: true, confirmed: true }; },
    killAll: async () => { api.killedAll++; const ids = [...live.keys()]; for (const id of ids) live.get(id)?.end({ ok: false, stopped: true, text: "", steps: [], error: "killed" }); return ids; },
    listRuns: () => [...live.keys()].map((runId) => ({ runId })),
  };
  return api;
}

const TASK = (task, extra = {}) => ({ name: "Step", task, taskType: "code", ...extra });
/** Queen dispatches to `to`; every Lead plans one task; workers write one file in their department folder. */
const happyScript = ({ to = ["UI", "Core"], over = {} } = {}) => (kind, o, h) => {
  if (over[kind]) { const r = over[kind](o, h); if (r !== undefined) return r; }
  if (kind === "queen") return `REPLY_TO_USER:\nOn it.\n\n${json("DEPT_DISPATCH", { departments: to.map((d) => (typeof d === "string" ? { dept: d, brief: `Do the ${d} part` } : d)) })}`;
  if (kind === "plan") return json("DEPT_DISPATCH", { tasks: [TASK(`Improve ${h.dept}`)] });
  if (kind === "worker") { const f = h.dept === "UI" ? "ui/new.txt" : "core/new.txt"; write(o.cwd, f, `${h.dept}\n`); return `Wrote ${f}.`; }
  if (kind === "lead_review") return json("DEPT_REPORT", { status: "done", summary: `${h.dept} is finished`, memory: [{ kind: "decision", text: `${h.dept} remembers this` }] });
  if (kind === "queen_review") return "REPLY_TO_USER:\nBoth parts are done.";
  return "ok";
};

async function makeHive({ script = happyScript(), workspace = "isolated_worktrees", repo = null, studio = {}, protocol = "full_tilt", departments = true, services = {}, routerState = null } = {}) {
  const dataDir = tmp("data"); const dir = repo || await makeRepo();
  const store = new StateStore({ dataDir, swarmStatePath: path.join(dataDir, "swarm.json"), storage: "sqlite" });
  store.setProtocol(protocol);
   const project = store.addProject({ name: "Demo", path: dir });
  store.updateProject(project.id, { studio: { enabled: true, workspace, ...studio } });
  const thread = store.addThread({ title: "Chat", projectId: project.id });
  const runners = fakeRunners(script); const events = [];
  const worktrees = createWorktreeManager({ dataDir });
  const getRouterState = routerState || (async () => stateWith());
  let orch = null;
  const emit = (type, data) => events.push({ type, data });
  const hive = createStudioServices({ store, dataDir, orchestrator: () => orch, runners, worktrees, emit, getRouterState, getTelemetry: async () => ({ providers: Object.fromEntries(["claude", "codex", "gemini"].map((id) => [id, { fiveHPct: 5, weeklyPct: 5, fiveHAt: Date.now(), weeklyAt: Date.now(), at: Date.now() }])) }), ...services });
  orch = new Orchestrator({ store, getRouterState, runners, emit, worktrees, studio: hive.studio, jobRegistry: { ...hive.registry, stopAll: hive.stopAll, activeCount: hive.activeCount }, launchStaggerMs: 0 });
  orch.launchStaggerMs = 0;
  const ids = {};
  if (departments) for (const [name, owns] of [["UI", ["ui"]], ["Core", ["core"]]]) ids[name] = hive.studio.createDept({ projectId: project.id, name, owns, icon: "🐝" }).id;
  closers.push(async () => { hive.close(); await hive.stopAll("shutdown"); store.close?.(); });
  const h = {
    store, dir, dataDir, project: () => store.getProject(project.id), pid: project.id, tid: thread.id, runners, hive, studio: hive.studio, orch, worktrees, events, ids, rows: () => store.studioStore,
    say: (text) => orch.handleMessage(thread.id, text),
    async job() { return until(() => hive.studio.jobs(project.id)[0], "a Studio job"); },
    async finish(status = "ready") { const j = await h.job(); await hive.studio.whenDone(j.id); const now = hive.studio.job(j.id); assert.equal(now.status, status, now.reason || ""); return now; },
    texts: (role) => store.getMessages(thread.id).filter((m) => !role || m.role === role).map((m) => m.text),
  };
  return h;
}

// ==================================================================================================== v2.6.2 permission cards (WRK-21)
describe("v2.6.2 a Studio job and permission cards", () => {
  const QUEEN = (o, h) => `REPLY_TO_USER:\nOn it.\n\n${json("DEPT_DISPATCH", { departments: [{ dept: "UI", brief: "Do the UI part" }] })}\n\n${json("PERMISSION_REQUESTS", [{ kind: "web_search", label: "Search the web" }])}`;
  const card = (h) => h.store.getMessages(h.tid).find((m) => m.meta?.permission);
  test("a started job: Allow only grants, no second job is queued, and the chat is told when the final review ends", async () => {
    const h = await makeHive({ script: happyScript({ over: { queen: QUEEN } }) }); await h.say("build it"); await h.job();
    const r = await h.orch.respondPermission(h.tid, card(h).id, "once"); assert.equal(r.retried, false); assert.equal((h.orch.messageQueues.get(h.tid) || []).length, 0);
    await h.finish(); assert.equal(h.runners.log.filter((x) => x.kind === "queen").length, 1); assert.equal(h.hive.studio.jobs(h.pid).length, 1);
    await until(() => h.runners.log.some((x) => x.kind === "queen_review") && h.events.filter((e) => e.type === "orchestrator" && e.data.threadId === h.tid).at(-1)?.data.phase === "queen_idle", "queen_idle after the Studio review", 5000);
  });
  test("a job that could not start keeps the retry", async () => {
    const h = await makeHive({ script: happyScript({ over: { queen: QUEEN } }) }); h.orch.startStudioJob = () => ({ ok: false, reason: "test" });
    await h.say("build it"); assert.equal(card(h).meta.permission.retry.text, "build it");
  });
});

// ==================================================================================================== pickLead
describe("pickLead", () => {
  const usage = (fiveHPct, extra = {}) => ({ weeklyPct: 10, fiveHPct, weeklyResetsAt: Date.now() + 86_400_000, fiveHResetsAt: Date.now() + 3_600_000, ...extra });

  test("prefers a different quota pool than the Queen and shows the 1-click alternative with a reason", () => {
    const p = pickLead(stateWith(), { explain: true, dept: {}, queenProviderId: "fable" });
    assert.equal(p.ok, true); assert.equal(p.providerId, "codex");
    assert.match(p.reason, /separate from Queen Bee/);
    assert.equal(p.suggestedModel, "claude-opus-5-6"); assert.ok(p.suggestedLabel); assert.match(p.suggestedReason, /shares/);
    assert.equal(p.poolWarning, null);
  });

  test("the pool rule is a preference, not a filter: the Queen's own pool leads when nothing else is free", () => {
    const providers = PROVIDERS(); delete providers.codex; delete providers.gemini;
    const p = pickLead(stateWith({ providers }), { queenProviderId: "fable" });
    assert.equal(p.providerId, "claude"); assert.match(p.poolWarning, /Shares/);
  });

  test("the 85 % cap counts for every pool, not only Claude, and the swap is named", () => {
    const p = pickLead(stateWith({ telemetry: { codex: usage(85) } }), { queenProviderId: "fable" });
    assert.equal(p.providerId, "claude"); assert.match(p.skippedNote, /Codex/);
    const under = pickLead(stateWith({ telemetry: { codex: usage(84) } }), { queenProviderId: "fable" });
    assert.equal(under.providerId, "codex");
  });

  test("SAVE locks a seat, and an explicit pin on it is skipped with a note", () => {
    const st = stateWith({ priorities: { codex: "save" } });
    assert.equal(pickLead(st, { queenProviderId: "fable" }).providerId, "claude");
    const pinned = pickLead(st, { dept: { modelPin: { providerId: "codex", model: "gpt-6.3-astra", effort: "high" } }, queenProviderId: "fable" });
    assert.equal(pinned.providerId, "claude"); assert.match(pinned.skippedNote, /pinned/i);
  });

  test("a working pin wins with its own model and effort", () => {
    const p = pickLead(stateWith(), { dept: { modelPin: { providerId: "claude", model: "claude-opus-5-6", effort: "high" } }, queenProviderId: "fable" });
    assert.deepEqual([p.providerId, p.model, p.effort, p.pinned], ["claude", "claude-opus-5-6", "high", true]);
  });

  test("never falls back to agy silently: it is only a visible suggestion", () => {
    const p = pickLead(stateWith({ priorities: { codex: "save", claude: "save" } }), { queenProviderId: "fable" });
    assert.equal(p.ok, false);
    assert.notEqual(p.providerId, "gemini");
    assert.equal(p.suggestedProviderId, "gemini"); assert.ok(p.suggestedReason);
  });
});

// ==================================================================================================== wave planner
describe("wave planner with departments", () => {
  test("different departments on the same folder are sequenced, never fused, in Full Tilt", () => {
    const items = [{ task: "Edit the api one way", owns: ["shared"], deptId: "a", taskType: "code" }, { task: "Edit the api another way", owns: ["shared/api.txt"], deptId: "b", taskType: "code" }];
    const { planned } = planWave(items, { parallel: true, worktrees: true });
    assert.equal(planned.length, 2, "still two jobs");
    assert.deepEqual(planned[1].waitForIndices, [0]);
  });
  test("departments without a common folder stay parallel", () => {
    const { planned } = planWave([{ task: "A", owns: ["ui"], deptId: "a", taskType: "code" }, { task: "B", owns: ["core"], deptId: "b", taskType: "code" }], { parallel: true, worktrees: true });
    assert.deepEqual(planned.map((p) => p.waitForIndices || []), [[], []]);
  });
  test("a parent department may not edit its child's folder", () => {
    const studio = { departments: [{ id: "art", name: "Art", owns: ["assets"] }, { id: "maps", name: "Maps", owns: ["assets/maps"] }], sharedPaths: ["shared"] };
    const result = (files) => [{ ok: true, workerId: "w1", name: "Bee", item: { deptId: "art", owns: ["assets"] }, diffStat: { files } }];
    const bad = auditBatchChanges(result(["assets/icon.png", "assets/maps/town.map", "shared/api.txt"]), { studio });
    assert.deepEqual(bad.ownerViolations[0].violations.map((v) => v.path).sort(), ["assets/maps/town.map", "shared/api.txt"]);
    assert.equal(auditBatchChanges(result(["assets/icon.png"]), { studio }).ownerViolations.length, 0);
    assert.equal("ownerViolations" in auditBatchChanges(result(["x"])), false, "the old shape without Studio");
  });
});

// ==================================================================================================== pure parts
describe("Studio building blocks", () => {
  test("directive: word for word with its hash; a clipped or edited copy is refused", () => {
    const text = "Make it golden.\n```json\n{\"a\": 1}\n```\n  keep   spaces — ünïcode 🐝";
    const d = { id: "dir_1", text, sha256: sha(text) };
    const prompt = `head\n${directiveBlock(d)}\ntail`;
    assert.deepEqual(verifyDirective(prompt, d), { ok: true, reason: null });
    assert.equal(verifyDirective(prompt.replace("golden", "silver"), d).reason, "directive_clipped");
    assert.equal(verifyDirective(prompt.slice(0, prompt.indexOf("ünï")), d).reason, "directive_clipped");
    assert.equal(verifyDirective("nothing here", d).reason, "directive_missing");
  });
  test("retry #2 raises medium to high and leaves every other effort alone", () => {
    assert.deepEqual([1, 2, 3].map((n) => effortForAttempt("medium", n)), ["medium", "medium", "high"]);
    assert.deepEqual([effortForAttempt("low", 3), effortForAttempt("high", 3), effortForAttempt(null, 1), effortForAttempt(null, 3)], ["low", "high", null, "high"]);
  });
  test("markers: JSON with braces inside strings, several sections, a broken one is reported", () => {
    const r = takeMarker(`Hi\n${json("DEPT_DISPATCH", { a: "}{ ```" })}\nbye`, "DEPT_DISPATCH");
    assert.deepEqual(r.values, [{ a: "}{ ```" }]); assert.match(r.text, /^Hi[\s\S]*bye$/);
    assert.ok(takeMarker('DEPT_DISPATCH:\n{"a": [1', "DEPT_DISPATCH").error);
    assert.equal(takeMarker("I would write DEPT_DISPATCH: later", "DEPT_DISPATCH").values.length, 0);
    assert.deepEqual(parseQueenDispatch(json("DEPT_DISPATCH", { departments: [{ dept: "UI", brief: "x", needs: ["Core"] }] })).entries, [{ dept: "UI", brief: "x", needs: ["Core"] }]);
    const lead = parseLeadReply(`${json("DEPT_REPORT", { status: "done", summary: "ok", memory: [{ kind: "rule", text: "t" }] })}\n${json("SHARED_FILE_REQUEST", { paths: ["a"], task: "b" })}`);
    assert.equal(lead.report.status, "done"); assert.equal(lead.sharedRequests.length, 1);
  });
  test("Wax Seal checks come from the project itself; a missing one is named, not passed", () => {
    const dir = tmp("seal"); write(dir, "package.json", JSON.stringify({ scripts: { test: "node check.mjs", typecheck: "echo \"Error: no test specified\"" } }));
    const r = detectSealChecks(dir);
    assert.deepEqual(r.checks.map((c) => c.label), ["test"]); assert.deepEqual(r.checks[0].command.args, ["check.mjs"]);
    write(dir, "package.json", JSON.stringify({ scripts: { test: "node check.mjs" }, dependencies: { x: "1" } }));
    assert.match(detectSealChecks(dir).skipped[0], /node_modules/);
    write(dir, "a.txt", "<<<<<<< ours\na\n=======\nb\n>>>>>>> theirs\n"); write(dir, "b.md", "Title\n=======\n");
    assert.deepEqual(findConflictMarkers(dir, ["a.txt", "b.md", "gone.txt"]), ["a.txt"]);
  });
});

// ==================================================================================================== lifecycle
describe("Studio jobs in isolated worktrees", { concurrency: 2 }, () => {
  test("Queen -> Leads -> workers -> Wax Seal -> Queen review -> Merge; the checkout only changes on Merge", async () => {
    const seen = [];
    const h = await makeHive({ script: (k, o, x) => { seen.push(k); return happyScript({ over: { queen_review: () => `REPLY_TO_USER:\nDone.\n\n${json("PLANNED_OPS", { queenSignedOff: true, ops: [{ op: "tick", match: "Build the view" }] })}` } })(k, o, x); } });
    const words = "Please build the view and the calc.\n\nKeep it   exactly like this: {\"x\": 1}";
    await h.say(words);
    const job = await h.finish();
    assert.equal(job.waxSeal.status, "passed"); assert.match(job.waxSeal.summary, /test passed/);
    assert.equal(job.pollenDone, 2); assert.equal(job.pollenTotal, 2); assert.equal(job.launchesUsed, 6);
    assert.equal(seen.at(-1), "queen_review", "the seal ran before the Queen's review");
    const review = h.runners.log.find((r) => r.kind === "queen_review");
    assert.match(review.o.prompt, /Wax Seal\npassed/);
    // tier 2 and 3 both carry the user's words, byte for byte, with the hash
    for (const r of h.runners.log.filter((x) => ["plan", "lead_review", "worker"].includes(x.kind))) {
      assert.ok(r.o.prompt.includes(`sha256=${sha(words)}\n${words}\nUSER_DIRECTIVE>>>`), r.kind);
      assert.equal(r.o.noSubagents, true);
      assert.equal(r.o.readOnly, r.kind !== "worker");
    }
    assert.equal(exists(h.dir, "ui/new.txt"), false, "nothing in the checkout yet");
    h.studio.flush(); const last = h.events.filter((e) => e.type === "studio_update").at(-1).data; assert.equal(last.projectId, h.pid); assert.equal(last.summary.activeJob.status, "ready");
    const pollen = h.events.filter((e) => e.type === "pollen_update").at(-1).data; assert.deepEqual(Object.keys(pollen).sort(), ["deptId", "jobId", "projectId", "tasks"]); assert.equal(pollen.tasks[0].status, "done");
    assert.match(read(h.dir, "planned.md"), /- \[ \] Build the view/, "not ticked before the user accepts");
    const { job: done } = await h.studio.acceptJob(job.id, "merge");
    assert.equal(done.status, "merged");
    assert.equal(read(h.dir, "ui/new.txt"), "UI\n"); assert.equal(read(h.dir, "core/new.txt"), "Core\n");
    assert.match(read(h.dir, "planned.md"), /- \[x\] Build the view/); assert.match(read(h.dir, "planned.md"), /- \[ \] Build the calc/);
    assert.equal(await git(h.dir, "status", "--porcelain"), "", "the merge left a clean checkout");
    assert.deepEqual(h.rows().listActiveMemory(h.ids.UI).map((m) => m.text), ["UI remembers this"]);
    assert.equal(h.studio.holdFor(h.pid), null);
    await assert.rejects(h.studio.acceptJob(job.id, "merge"), (e) => e.status === 409);
  });

  test("independent departments run in parallel, `needs` puts them in order", async () => {
    const run = async (to) => {
      let active = 0; let peak = 0; const order = [];
      const h = await makeHive({ script: happyScript({ to, over: { worker: async (o, x) => {
        active++; peak = Math.max(peak, active); order.push(x.dept);
        if (typeof to[0] === "string") await until(() => peak === 2, "the other department at the same time", 20_000); // a slow git must not hide the overlap
        active--; write(o.cwd, x.dept === "UI" ? "ui/n.txt" : "core/n.txt", "x"); return "ok";
      } } }) });
      await h.say("go"); await h.finish(); return { peak, order };
    };
    const [a, b] = await Promise.all([run(["UI", "Core"]), run([{ dept: "UI", brief: "after core", needs: ["Core"] }, "Core"])]);
    assert.equal(a.peak, 2); assert.equal(b.peak, 1); assert.deepEqual(b.order, ["Core", "UI"]);
    assert.equal(STUDIO_MAX_PARALLEL_DEPARTMENTS, 3);
  });

  test("a worker that edits another department is rejected; retry #2 runs at high effort and can still succeed", async () => {
    let n = 0;
    const h = await makeHive({ script: happyScript({ to: ["UI"], over: { plan: () => json("DEPT_DISPATCH", { tasks: [TASK("Fix it", { effort: "medium" })] }), worker: (o) => { n++; if (n < 3) { write(o.cwd, "core/calc.txt", `stolen ${n}\n`); return "done"; } write(o.cwd, "ui/ok.txt", "ok"); return "done"; } } }) });
    await h.say("go"); const job = await h.finish();
    const w = h.runners.log.filter((r) => r.kind === "worker");
    assert.deepEqual(w.map((r) => r.o.effort), ["medium", "medium", "high"]);
    assert.match(w[1].o.prompt, /Attempt 2[\s\S]*core\/calc\.txt \(owned by Core\)/);
    await h.studio.acceptJob(job.id, "merge");
    assert.equal(read(h.dir, "core/calc.txt"), "calc\n", "the rejected edits never reached the branch");
    assert.equal(read(h.dir, "ui/ok.txt"), "ok");
  });

  test("a failed Wax Seal blocks Merge but not Keep; Keep leaves the checkout alone and ticks on the branch", async () => {
    const h = await makeHive({ script: happyScript({ to: ["UI"], over: { worker: (o) => { write(o.cwd, "ui/BROKEN", "x"); return "done"; }, queen_review: () => `REPLY_TO_USER:\nIt fails.\n\n${json("PLANNED_OPS", { queenSignedOff: true, ops: [{ op: "tick", match: "Build the view" }] })}` } }) });
    await h.say("go"); const job = await h.finish();
    assert.equal(job.waxSeal.status, "failed"); assert.match(job.waxSeal.summary, /test failed/);
    await assert.rejects(h.studio.acceptJob(job.id, "merge"), (e) => e.status === 409 && /Wax Seal/.test(e.message));
    const { job: kept } = await h.studio.acceptJob(job.id, "keep");
    assert.equal(kept.status, "kept"); assert.equal(exists(h.dir, "ui/BROKEN"), false);
    assert.match(read(h.dir, "planned.md"), /- \[ \] Build the view/);
    assert.match(await git(h.dir, "show", `${job.integrationRef}:planned.md`), /- \[x\] Build the view/);
  });

  test("shared files go through one grant; a file of another department goes to that department", async () => {
    const h = await makeHive({ studio: { sharedPaths: ["shared"] }, script: happyScript({ to: ["UI"], over: {
      plan: () => `${json("DEPT_DISPATCH", { tasks: [TASK("Use the api")] })}\n${json("SHARED_FILE_REQUEST", { paths: ["shared/api.txt", "core/calc.txt"], task: "Add a field", reason: "needed" })}`,
      worker: (o, x) => { if (/Files you may change: shared\/api\.txt/.test(o.prompt)) write(o.cwd, "shared/api.txt", "api v2\n"); else write(o.cwd, x.dept === "UI" ? "ui/u.txt" : "core/calc.txt", "new\n"); return "ok"; },
    } }) });
    await h.say("go"); const job = await h.finish();
    const tasks = h.rows().listTasks(job.id).filter((t) => t.tier === 3);
    assert.deepEqual(tasks.map((t) => [t.deptId === h.ids.UI ? "UI" : "Core", t.status]).sort(), [["Core", "done"], ["UI", "done"], ["UI", "done"]]);
    await h.studio.acceptJob(job.id, "merge");
    assert.equal(read(h.dir, "shared/api.txt"), "api v2\n"); assert.equal(read(h.dir, "core/calc.txt"), "new\n");
  });

  test("tier 4 is impossible, and a Pollen Queue task can only be claimed once", async () => {
    const h = await makeHive({ script: happyScript({ to: ["UI"] }) });
    await h.say("go"); const job = await h.finish();
    const lead = h.rows().listTasks(job.id).find((t) => t.tier === 2);
    const t3 = h.studio.enqueueTask({ jobId: job.id, deptId: h.ids.UI, parentId: lead.id, brief: { task: "x" } });
    assert.equal(t3.tier, 3);
    assert.throws(() => h.studio.enqueueTask({ jobId: job.id, deptId: h.ids.UI, parentId: t3.id, brief: { task: "deeper" } }), /tier-4/);
    const claims = ["w1", "w2", "w3"].map((w) => h.rows().claimTask(t3.id, w));
    assert.equal(claims.filter((c) => c.ok).length, 1);
  });

  test("every bee of a department keeps its deptId on the stored record, also when it is refused", async () => {
    const h = await makeHive(); await h.say("go"); const job = await h.finish();
    const mine = h.store.state.workers.filter((w) => w.studioJobId === job.id); const want = new Set(Object.values(h.ids));
    for (const id of want) { const of = mine.filter((w) => w.deptId === id); assert.ok(of.some((w) => w.role === "lead"), "a Lead"); assert.ok(of.some((w) => w.role === "worker"), "a worker"); }
    assert.ok(mine.every((w) => want.has(w.deptId))); assert.ok(h.store.snapshot().workers.filter((w) => w.studioJobId === job.id).every((w) => want.has(w.deptId)), "the UI gets it too");
    const cards = workersToKanbanCards(mine, { departments: h.studio.departments(h.pid) }); assert.ok(cards.length && cards.every((c) => want.has(c.deptId) && c.deptName));
    const r = await h.orch.runLead({ threadId: h.tid, project: h.project(), pick: { providerId: "codex", provider: PROVIDERS().codex }, cwd: h.dir, directive: directiveBlock("the user's words"), buildPrompt: () => "a prompt without them", record: { name: "UI Lead", deptId: h.ids.UI, studioJobId: job.id } });
    assert.equal(r.directiveBlocked, true); const refused = h.store.state.workers.find((w) => w.status === "blocked" && w.role === "lead"); assert.equal(refused?.deptId, h.ids.UI); assert.equal(refused.name, "UI Lead");
  });
  test("a clipped directive never reaches a worker", async () => {
    const h = await makeHive({ script: happyScript({ to: ["UI"] }) });
    const huge = `Keep every word. ${"0123456789abcdef ".repeat(120_000)}`; // larger than any CLI prompt limit
    const r = h.studio.start({ threadId: h.tid, project: h.project(), entries: [{ dept: "UI", brief: "x", needs: [] }], directiveText: huge });
    assert.equal(r.ok, true); await r.done;
    assert.equal(h.runners.log.filter((x) => ["plan", "worker"].includes(x.kind)).length, 0, "nothing was launched with a cut request");
    const job = h.rows().getJob(r.jobId);
    assert.match(JSON.stringify(job.spent.reports), /shortened copy is never sent/);
    assert.equal(job.status, "failed", "nothing was done, so there is nothing to accept");
  });

  test("Memory off: no CLI session is stored or resumed and nothing is remembered; Memory on resumes the Lead", async () => {
    const withSession = (over) => happyScript({ to: ["UI"], over: { ...over, plan: () => ({ text: json("DEPT_DISPATCH", { tasks: [TASK("x")] }), sessionId: "sess-1" }), lead_review: () => ({ text: json("DEPT_REPORT", { status: "done", summary: "ok", memory: [{ kind: "note", text: "secret" }] }), sessionId: "sess-1" }) } });
    const off = await makeHive({ script: withSession({}), studio: { memoryEnabled: false } });
    await off.say("go"); await off.finish();
    const th = off.store.getThread(off.rows().getDepartment(off.ids.UI).threadId);
    assert.equal(Object.keys(th.cliSessions || {}).length, 0);
    assert.ok(off.runners.log.filter((r) => ["plan", "lead_review"].includes(r.kind)).every((r) => !r.o.resume));
    assert.equal(off.rows().listActiveMemory(off.ids.UI).length, 0);
    const on = await makeHive({ script: withSession({}) });
    await on.say("go"); await on.finish();
    assert.ok(on.runners.log.find((r) => r.kind === "lead_review").o.resume, "the review continues the planning session");
    assert.equal(on.rows().listActiveMemory(on.ids.UI).length, 1);
  });

  test("an open job holds Start Work and a second job; the wave is never dispatched twice", async () => {
    let release; const gate = new Promise((r) => { release = r; });
    const h = await makeHive({ script: happyScript({ to: ["UI"], over: { worker: async (o) => { await gate; write(o.cwd, "ui/a.txt", "a"); return "ok"; } } }) });
    h.orch.readPlanned = () => ({ exists: true, projectId: h.pid, waves: [{ title: "Wave 1", done: 0, total: 2, items: [{ text: "Build the view", done: false }, { text: "Build the calc", done: false }] }] });
    await h.say("go"); const j = await h.job();
    assert.equal(h.orch.startPlanRun({ projectId: h.pid }).reason, "studio_job");
    const second = h.studio.start({ threadId: h.tid, project: h.project(), entries: [{ dept: "Core", brief: "x", needs: [] }], directiveText: "again" });
    assert.equal(second.ok, false); assert.match(second.message, /already running/);
    release(); await h.studio.whenDone(j.id);
    assert.equal(h.studio.holdFor(h.pid).status, "ready");
    assert.equal(h.orch.startPlanRun({ projectId: h.pid }).reason, "studio_job", "still held until Merge or Keep");
    await h.studio.acceptJob(j.id, "merge");
    assert.equal(h.studio.holdFor(h.pid), null);
  });

  test("Stop on the Queen's chat stops the departments too", async () => {
    const h = await makeHive({ script: happyScript({ to: ["UI", "Core"], over: { worker: (o, x) => x.hang() } }) });
    await h.say("go"); const j = await h.job();
    await until(() => h.runners.log.filter((r) => r.kind === "worker").length === 2, "both workers");
    await h.orch.stopThread(h.tid); await h.studio.whenDone(j.id);
    assert.equal(h.studio.job(j.id).status, "stopped"); assert.equal(h.runners.live.size, 0);
    assert.equal(h.runners.log.some((r) => r.kind === "queen_review"), false);
  });
});

describe("Studio jobs in a Checkpointed project", () => {
  test("no worktrees anywhere, a snapshot before every writer, Keep ticks planned.md, single files can be put back", async () => {
    const h = await makeHive({ workspace: "in_place_checkpointed", repo: await makeRepo({ withGit: false }), script: happyScript({ over: { queen_review: () => `REPLY_TO_USER:\nDone.\n\n${json("PLANNED_OPS", { queenSignedOff: true, ops: [{ op: "tick", match: "Build the calc" }] })}` } }) });
    await h.say("go"); const job = await h.finish();
    assert.equal(job.workspace, "in_place_checkpointed"); assert.ok(job.snapshotId); assert.equal(job.integrationRef, null);
    const workers = h.runners.log.filter((r) => r.kind === "worker");
    assert.ok(workers.every((r) => path.resolve(r.o.cwd) === path.resolve(h.dir)));
    assert.equal(h.rows().listSnapshots?.(h.pid)?.length ?? 3, 3, "one for the job, one per writer");
    assert.equal(fs.existsSync(path.join(h.dataDir, "worktrees")) && fs.readdirSync(path.join(h.dataDir, "worktrees")).length > 0, false);
    const diff = await h.studio.snapshotDiff(job.snapshotId);
    assert.deepEqual(diff.changedInOwns.map((c) => c.relPath).sort(), ["core/new.txt", "ui/new.txt"]);
    assert.match(read(h.dir, "planned.md"), /- \[ \] Build the calc/);
    await h.studio.snapshotRestore(job.snapshotId, { selectedPaths: [], expectedHashes: {} });
    assert.equal(exists(h.dir, "ui/new.txt"), true, "an empty selection writes nothing");
    const ui = diff.changedInOwns.find((c) => c.relPath === "ui/new.txt");
    await h.studio.snapshotRestore(job.snapshotId, { selectedPaths: ["ui/new.txt"], expectedHashes: { "ui/new.txt": ui.afterHash } });
    assert.equal(exists(h.dir, "ui/new.txt"), false); assert.equal(exists(h.dir, "core/new.txt"), true);
    await h.studio.acceptJob(job.id, "keep");
    assert.match(read(h.dir, "planned.md"), /- \[x\] Build the calc/);
  });

  test("a wrong-department edit is put back, the user's own files stay", async () => {
    const h = await makeHive({ workspace: "in_place_checkpointed", script: happyScript({ to: [{ dept: "UI", brief: "x" }], over: { worker: (o, x) => { write(o.cwd, "ui/fine.txt", "fine"); if (x.rec.at < 4) { write(o.cwd, "ui/sub/deep.txt", "y"); } return "ok"; } } }) });
    const child = h.studio.createDept({ projectId: h.pid, name: "Deep", owns: ["ui/sub"] });
    await h.say("go"); const job = await h.finish();
    assert.equal(exists(h.dir, "ui/sub/deep.txt"), false, "it belongs to the child department");
    assert.equal(read(h.dir, "ui/fine.txt"), "fine"); assert.ok(child.id); assert.equal(job.pollenDone, 1);
  });

  test("no snapshot = no launch", async () => {
    const h = await makeHive({ workspace: "in_place_checkpointed" });
    h.hive.snapshots.createSnapshot = async () => ({ ok: false, error: "disk_full", message: "the disk is full" });
    await h.say("go"); const j = await h.job(); await h.studio.whenDone(j.id);
    assert.equal(h.studio.job(j.id).status, "failed"); assert.match(h.studio.job(j.id).reason, /disk is full/);
    assert.equal(h.runners.log.some((r) => r.kind !== "queen"), false);
  });

  test("worktreesAllowed() overrides item and thread opt-ins", async () => {
    const h = await makeHive({ workspace: "in_place_checkpointed", script: () => "ok" });
    h.store.updateThread(h.tid, { useWorktrees: true });
    assert.equal(h.orch.worktreesAllowed(h.project()), false);
    const res = await h.orch.runWorkers({ threadId: h.tid, project: h.project(), items: [{ task: "a", taskType: "code", worktree: true, owns: ["ui"] }], turn: { id: "t", stopped: false } });
    assert.equal(res[0].worktree ?? null, null);
    assert.equal(path.resolve(h.runners.log.at(-1).o.cwd), path.resolve(h.dir));
    h.store.updateProject(h.pid, { studio: { workspace: "isolated_worktrees" } });
    assert.equal(h.orch.worktreesAllowed(h.project()), true);
    const src = fs.readFileSync(new URL("../server/orchestrator.mjs", import.meta.url), "utf8");
    const raw = src.split("\n").filter((l) => /useGitWorktrees/.test(l) && !/^\s*(\/\/|\*)/.test(l));
    assert.equal(raw.length, 1, `only worktreesAllowed() reads the setting:\n${raw.join("\n")}`);
  });
});

// ==================================================================================================== Studio off
describe("Studio off", () => {
  test("the Queen's prompt is byte-identical with and without the Studio services", async () => {
    const prompts = [];
    for (const wired of [false, true]) {
      const h = await makeHive({ studio: { enabled: false }, departments: wired, script: () => "REPLY_TO_USER:\nhi" });
      if (!wired) h.orch = new Orchestrator({ store: h.store, getRouterState: async () => stateWith(), runners: h.runners, emit() {}, worktrees: h.worktrees });
      const s = h.store.state; s.projects[0].name = "Demo";
      await h.orch.handleMessage(h.tid, "hello there");
      const clean = (t) => t.replaceAll(h.dir, "<DIR>").replaceAll(h.dir.replace(/\\/g, "/"), "<DIR>").replaceAll(h.dataDir, "<DATA>").replaceAll(h.pid, "<PID>").replaceAll(h.tid, "<TID>").replace(/\d{4}-\d\d-\d\d[T ][\d:.]+Z?/g, "<TIME>");
      prompts.push(clean(h.runners.log[0].o.prompt));
      assert.equal(h.runners.log[0].o.noSubagents, undefined);
    }
    assert.equal(prompts[0], prompts[1]); assert.doesNotMatch(prompts[1], /DEPT_DISPATCH|Hive Studio/);
  });

  test("a warm Queen session gets one routing line instead of the full block", async () => {
    const h = await makeHive({ script: (k) => ({ text: "REPLY_TO_USER:\nhi", sessionId: "queen-1", ok: true }) });
    await h.say("first question"); await h.say("second question");
    const [a, b] = h.runners.log.map((r) => r.o);
    assert.match(a.prompt, /permanent departments/);
    if (b.resume) { assert.match(b.prompt, /Studio routing \(DEPT_DISPATCH ids\): .*UI.*Core/); assert.doesNotMatch(b.prompt, /permanent departments/); } else assert.match(b.prompt, /permanent departments/);
    assert.ok(b.resume, "the second turn resumes the session");
  });
});

// ==================================================================================================== stops
describe("stopAll across Studio jobs", { concurrency: 2 }, () => {
  const hanging = () => makeHive({ script: happyScript({ to: ["UI"], over: { worker: (o, x) => (x.rec.at > 3 ? undefined : x.hang()) } }) });
  const running = async (h) => { await h.say("go"); const j = await h.job(); await until(() => h.runners.log.some((r) => r.kind === "worker"), "the worker"); return j; };

  test("end_now stops for good; update_hold and shutdown park, and only the user resumes", async () => {
    const [a, b, c] = await Promise.all([hanging(), hanging(), hanging()]);
    const jobs = await Promise.all([a, b, c].map(running));
    const pa = a.hive.stopAll("end_now");
    assert.equal(a.studio.job(jobs[0].id).status, "stopped", "saved before the first await");
    b.orch.setUpdateHold(true);
    assert.equal(b.studio.job(jobs[1].id).status, "parked");
    const pc = c.hive.stopAll("shutdown");
    assert.equal(c.studio.job(jobs[2].id).status, "parked");
    await Promise.all([pa, pc, b.studio.whenDone(jobs[1].id)]);
    for (const h of [a, b, c]) assert.equal(h.runners.live.size, 0);
    assert.throws(() => a.studio.resumeJob(jobs[0].id, { userInitiated: true }), (e) => e.status === 409);
    assert.throws(() => c.studio.resumeJob(jobs[2].id), (e) => e.status === 403);
    assert.throws(() => b.studio.resumeJob(jobs[1].id, { userInitiated: true }), /update/i);
    c.studio.resumeJob(jobs[2].id, { userInitiated: true });
    await c.studio.whenDone(jobs[2].id);
    assert.equal(c.studio.job(jobs[2].id).status, "ready");
    assert.equal(c.runners.log.filter((r) => r.kind === "plan").length, 1, "the plan was not made twice");
    await c.studio.acceptJob(jobs[2].id, "merge"); assert.equal(read(c.dir, "ui/new.txt"), "UI\n");
  });

  test("an app restart pauses the job and never starts a bee; update resume skips department threads", async () => {
    const h = await hanging(); const j = await running(h);
    assert.equal(h.orch.captureUpdateResume({ includeLive: true }).threads.flatMap((t) => t.bees).length, 0, "Studio bees are not captured");
    const dept = h.rows().getDepartment(h.ids.UI).threadId;
    assert.deepEqual(h.orch.resumeAfterUpdate({ threads: [{ threadId: dept, turns: [{ text: "go" }], bees: [], queued: [] }] }).resumed, []);
    h.store.flush?.();
    const store2 = new StateStore({ dataDir: h.dataDir, swarmStatePath: path.join(h.dataDir, "swarm.json"), storage: "sqlite" });
    store2.pauseActiveJobsOnBoot();
    assert.equal(store2.studioStore.getJob(j.id).status, "paused_on_restart");
    store2.close?.();
    await h.hive.stopAll("end_now");
  });

  test("Stop after the running step", async () => {
    let go; const gate = new Promise((r) => { go = r; });
    const h = await makeHive({ script: happyScript({ to: ["UI"], over: { plan: () => json("DEPT_DISPATCH", { tasks: [TASK("one"), TASK("two")] }), worker: async (o) => { await gate; write(o.cwd, "ui/1.txt", "1"); return "ok"; } } }) });
    const j = await running(h);
    const v = await h.studio.stopJob(j.id, "after_cycle"); assert.equal(v.stopAfterCycle, true);
    go(); await h.studio.whenDone(j.id);
    assert.equal(h.studio.job(j.id).status, "stopped"); assert.equal(h.runners.log.filter((r) => r.kind === "worker").length, 1);
  });

  test("switching Studio off during a job needs an answer: finish or park", async () => {
    let go; const gate = new Promise((r) => { go = r; });
    const h = await makeHive({ script: happyScript({ to: ["UI"], over: { worker: async (o) => { await gate; write(o.cwd, "ui/1.txt", "1"); return "ok"; } } }) });
    const j = await running(h);
    await assert.rejects(h.studio.setConfig({ projectId: h.pid, patch: { enabled: false } }), (e) => e.status === 409 && e.code === "job_running");
    const r = await h.studio.setConfig({ projectId: h.pid, patch: { enabled: false }, midJobAction: "park" });
    assert.equal(r.pending, true); assert.equal(h.project().studio.enabled, true);
    go(); await h.studio.whenDone(j.id);
    await until(() => h.project().studio.enabled === false, "the setting");
    assert.equal(h.studio.job(j.id).status, "parked");
  });
});

// ==================================================================================================== hidden threads
describe("department threads stay hidden", () => {
  test("snapshot, compactSnapshot and search never show them; lookups still work", async () => {
    const h = await makeHive({ script: happyScript({ to: ["UI"] }) });
    await h.say("go"); await h.finish();
    const id = h.rows().getDepartment(h.ids.UI).threadId; const th = h.store.getThread(id);
    assert.equal(th.kind, "dept"); assert.equal(isUserVisibleThread(th), false);
    for (const s of [h.store.snapshot(), h.store.compactSnapshot({ threadIds: [h.tid, id] })]) {
      assert.equal(s.threads.some((t) => t.id === id), false); assert.equal(s.messages?.[id], undefined);
    }
    assert.equal(h.store.searchMessages("Plan this brief").length, 0);
    const c = h.store.compactSnapshot({ threadIds: [] }); const sum = c.studioSummary[h.pid];
    assert.equal(sum.enabled, true); assert.equal(sum.departments.length, 2); assert.equal(sum.departments[0].memoryCount, 1);
    assert.doesNotMatch(JSON.stringify(sum), /UI remembers this/, "never memory text");
    assert.equal(sum.activeJob.launchesMax, 24);
    for (const k of ["id", "name", "icon", "scope", "owns", "pinned", "sort", "archivedAt", "memoryMode", "climbMode", "leadSlot", "status", "activeWorkerCount", "doneTaskCount", "totalTaskCount", "launchesUsed", "memoryCount", "currentTask", "startedAt", "leadSuggestion"]) assert.ok(k in sum.departments[0], k);
    assert.ok(h.studio.detail(h.ids.UI).leadMessages.length >= 2);
  });
  test("no limit on the number of departments", async () => {
    const h = await makeHive({ departments: false });
    for (let i = 0; i < 40; i++) h.studio.createDept({ projectId: h.pid, name: `Dept ${i}`, owns: [`d${i}`] });
    assert.equal(h.studio.departments(h.pid).length, 40);
  });
});

// ==================================================================================================== real engines
describe("Honey Climb and Ever-Buzz with the real engines", { concurrency: 2 }, () => {
  const climbHive = async (climb) => {
    const repo = await makeRepo(); write(repo, "ui/score.txt", "1\n"); write(repo, "bench.mjs", 'import fs from "node:fs"; console.log("score: " + fs.readFileSync("ui/score.txt", "utf8").trim());\n');
    await git(repo, "add", "-A"); await git(repo, "commit", "-q", "-m", "bench");
    const h = await makeHive({ repo, studio: { honeyClimbEnabled: true, everBuzzEnabled: true }, script: (k, o, x) => (k === "climb" || k === "buzz" ? climb(o, x) : "ok") });
    return h;
  };
  const spec = { goal: "Raise the benchmark score to 5 points", kind: "numeric", owns: ["ui"], guards: [{ cmd: "node", args: ["check.mjs"] }], verifier: { cmd: "node", args: ["bench.mjs"], regex: "score: (\\S+)", direction: "higher", target: 5 }, limits: { attempts: 3 } };
  const armIt = (h, run) => h.hive.honeyClimb.arm({ runId: run.runId, spec: run.proposal.spec, revisionHash: run.proposal.revisionHash, handsOffConsent: true, namedFiles: run.proposal.spec.owns });

  test("an armed climb measures by itself, keeps the best and never touches the checkout", async () => {
    let n = 0; const h = await climbHive((o) => { write(o.cwd, "ui/score.txt", `${[3, 2, 6][n++]}\n`); return "Changed the score file."; });
    const run = await h.hive.honeyClimb.propose({ projectId: h.pid, threadId: h.tid, deptId: h.ids.UI, spec });
    await armIt(h, run); await h.hive.honeyClimb.whenDone(run.runId);
    const v = h.hive.honeyClimb.get(run.runId);
    assert.equal(v.status, "done", v.reason); assert.equal(v.reason, "target_reached"); assert.equal(v.attempt, 3);
    assert.equal(read(h.dir, "ui/score.txt"), "1\n"); assert.equal(await git(h.dir, "show", `${v.branch}:ui/score.txt`), "6");
    assert.ok(h.runners.log.every((r) => r.kind !== "climb" || (r.o.noSubagents === true && path.resolve(r.o.cwd) !== path.resolve(h.dir))));
    assert.ok(h.events.some((e) => e.type === "honey_climb_update" && e.data.projectId === h.pid)); assert.equal(h.hive.registry.activeCount(), 0);
  });
  test("a parked climb continues only after the user's click", async () => {
    let n = 0; const h = await climbHive((o, x) => { n++; if (n === 1) return x.hang(); write(o.cwd, "ui/score.txt", "7\n"); return "ok"; });
    const run = await h.hive.honeyClimb.propose({ projectId: h.pid, threadId: h.tid, deptId: h.ids.UI, spec });
    await armIt(h, run); await until(() => n === 1, "the climb worker"); await h.hive.stopAll("shutdown"); await h.hive.honeyClimb.whenDone(run.runId);
    assert.equal(h.hive.honeyClimb.get(run.runId).status, "parked"); assert.equal(n, 1);
    await h.hive.honeyClimb.decide(run.runId, "continue"); await h.hive.honeyClimb.whenDone(run.runId);
    const v = h.hive.honeyClimb.get(run.runId);
    assert.equal(v.status, "done", v.reason); assert.equal(await git(h.dir, "show", `${v.branch}:ui/score.txt`), "7");
  });
  test("Ever-Buzz stops as soon as its own check passes; edits outside the department are taken back", async () => {
    let n = 0; const h = await climbHive((o) => { n++; if (n === 1) write(o.cwd, "core/calc.txt", "stolen\n"); else write(o.cwd, "ui/score.txt", "9\n"); return "ok"; });
    write(h.dir, "goal.mjs", 'import fs from "node:fs"; process.exit(Number(fs.readFileSync("ui/score.txt", "utf8")) >= 5 ? 0 : 1);\n'); await git(h.dir, "add", "-A"); await git(h.dir, "commit", "-q", "-m", "goal");
    const run = await h.hive.everBuzz.start({ projectId: h.pid, threadId: h.tid, deptId: h.ids.UI, goal: "Raise the score in ui/score.txt to at least 5", stopCondition: { type: "command", check: { cmd: "node", args: ["goal.mjs"] } }, maxHours: 1, maxCycles: 4 });
    await h.hive.everBuzz.whenDone(run.runId); const v = h.hive.everBuzz.get(run.runId);
    assert.equal(v.status, "done", v.reason); assert.equal(n, 2);
    assert.equal(await git(h.dir, "show", `${v.branch}:core/calc.txt`), "calc"); assert.equal(await git(h.dir, "show", `${v.branch}:ui/score.txt`), "9"); assert.equal(read(h.dir, "ui/score.txt"), "1\n");
  });

  /** An Ever-Buzz run that was parked by an app shutdown in its first cycle. usage.pct is the live 5h reading. */
  const parkedBuzz = async (onCycle = (o) => { write(o.cwd, "ui/score.txt", "9\n"); return "ok"; }) => {
    const s = { cycles: 0, usage: { pct: 5 } };
    const repo = await makeRepo(); write(repo, "ui/score.txt", "1\n"); write(repo, "goal.mjs", 'import fs from "node:fs"; process.exit(Number(fs.readFileSync("ui/score.txt", "utf8")) >= 5 ? 0 : 1);\n'); await git(repo, "add", "-A"); await git(repo, "commit", "-q", "-m", "goal");
    const h = await makeHive({ repo, studio: { everBuzzEnabled: true }, script: (k, o, x) => (k !== "buzz" ? "ok" : ++s.cycles === 1 ? x.hang() : onCycle(o, x)),
      services: { getTelemetry: async () => { const at = Date.now(); const u = { fiveHPct: s.usage.pct, weeklyPct: 5, fiveHAt: at, weeklyAt: at, at }; return { providers: { claude: u, codex: u, gemini: u } }; } } });
    const run = await h.hive.everBuzz.start({ projectId: h.pid, threadId: h.tid, deptId: h.ids.UI, goal: "Raise the score in ui/score.txt to at least 5", stopCondition: { type: "command", check: { cmd: "node", args: ["goal.mjs"] } }, maxHours: 2, maxCycles: 4, fiveHCeiling: 50 });
    await until(() => s.cycles === 1, "the first cycle"); await h.hive.stopAll("shutdown"); await h.hive.everBuzz.whenDone(run.runId);
    assert.equal(h.hive.everBuzz.get(run.runId).status, "parked");
    return { h, s, id: run.runId, eb: h.hive.everBuzz, row: () => h.rows().getHillRun(run.runId) };
  };
  const status = (n, re = /./) => (e) => e.status === n && re.test(e.message);

  test("a parked Ever-Buzz goes on only after the user's click, with its old deadline and spend", async () => {
    const { h, s, id, eb, row } = await parkedBuzz(); const before = row();
    await assert.rejects(eb.resume(id), status(403)); await assert.rejects(eb.resume(id, { userInitiated: "true" }), status(403));
    h.store.setProtocol("wind_down"); await assert.rejects(eb.resume(id, { userInitiated: true }), status(409, /Normal or Full Tilt/));
    h.store.setProtocol("full_tilt"); await new Promise((r) => setTimeout(r, 30)); assert.equal(s.cycles, 1, "a protocol change starts nothing");
    s.usage.pct = 55; await assert.rejects(eb.resume(id, { userInitiated: true }), status(409, /ceiling/)); assert.equal(eb.get(id).status, "parked"); s.usage.pct = 5;
    const both = await Promise.allSettled([eb.resume(id, { userInitiated: true }), eb.resume(id, { userInitiated: true })]);
    assert.deepEqual(both.map((r) => r.status).sort(), ["fulfilled", "rejected"], "a double click starts one run");
    assert.equal(h.hive.registry.get(id).deadlineAt, before.deadlineAt, "the pause does not extend the time limit");
    await eb.whenDone(id); const v = eb.get(id);
    assert.equal(v.status, "done", v.reason); assert.equal(v.reason, "stop_condition_met"); assert.equal(s.cycles, 2); assert.equal(v.cycle, 2);
    assert.equal(row().spent.state.budget.used, before.spent.state.budget.used + 1, "launches made before the pause still count");
    assert.equal(await git(h.dir, "show", `${v.branch}:ui/score.txt`), "9"); await assert.rejects(eb.resume(id, { userInitiated: true }), status(409, /not paused/));
  });
  test("Resume checks the goal first: already reached means no new cycle", async () => {
    const { s, id, eb, row } = await parkedBuzz(); write(row().spent.worktree.cwd, "ui/score.txt", "6\n");
    await eb.resume(id, { userInitiated: true }); await eb.whenDone(id);
    assert.equal(eb.get(id).reason, "stop_condition_met"); assert.equal(s.cycles, 1);
  });
  test("a restart keeps Resume; a passed time limit or a missing folder refuses; Stop saves the work", async () => {
    const { h, id, eb, row } = await parkedBuzz(); h.hive.registry.unregister(id); h.rows().updateHillRun(id, { status: "paused_on_restart" }); // what a new process finds
    const { deadlineAt, spent } = row();
    h.rows().updateHillRun(id, { deadlineAt: Date.now() - 1 }); await assert.rejects(eb.resume(id, { userInitiated: true }), status(409, /time limit/));
    h.rows().updateHillRun(id, { deadlineAt, spent: { ...spent, worktree: { ...spent.worktree, path: path.join(h.dir, "nope") } } }); await assert.rejects(eb.resume(id, { userInitiated: true }), status(409, /folder/));
    h.rows().updateHillRun(id, { spent }); write(spent.worktree.cwd, "ui/score.txt", "3\n");
    assert.equal((await eb.stop(id, "now")).status, "stopped"); assert.equal(await git(h.dir, "show", `${spent.worktree.branch}:ui/score.txt`), "3");
    assert.ok(h.texts("system").some((t) => /Ever-Buzz \(∞\) stopped/.test(t)));
  });
});

// ==================================================================================================== pre-ship fixes
describe("pre-ship fixes: Honey Climb", { concurrency: 2 }, () => {
  const status = (n, re = /./) => (e) => e.status === n && re.test(e.message);
  const numeric = { goal: "Raise the benchmark score to 5 points", kind: "numeric", owns: ["ui"], guards: [{ cmd: "node", args: ["check.mjs"] }], verifier: { cmd: "node", args: ["bench.mjs"], regex: "score: (\\S+)", direction: "higher", target: 5 }, limits: { attempts: 4 } };
  const climbHive = async (work, { files = {}, spec = numeric } = {}) => {
    const repo = await makeRepo(); const s = { n: 0, pct: 5 };
    for (const [k, v] of Object.entries({ "ui/score.txt": "1\n", "bench.mjs": 'import fs from "node:fs"; console.log("score: " + fs.readFileSync("ui/score.txt", "utf8").trim());\n', ...files })) write(repo, k, v);
    await git(repo, "add", "-A"); await git(repo, "commit", "-q", "-m", "bench");
    const usage = () => { const at = Date.now(); const u = { fiveHPct: s.pct, weeklyPct: 5, fiveHAt: at, weeklyAt: at }; return { providers: { claude: u, codex: u, gemini: u } }; };
    const h = await makeHive({ repo, studio: { honeyClimbEnabled: true }, script: (k, o, x) => (k === "climb" ? work(++s.n, o, x) : "ok"), services: { getTelemetry: async () => usage() } });
    const hc = h.hive.honeyClimb; const run = await hc.propose({ projectId: h.pid, threadId: h.tid, deptId: h.ids.UI, spec }); const id = run.runId;
    const arm = (r = run) => hc.arm({ runId: id, spec: r.proposal.spec, revisionHash: r.proposal.revisionHash, handsOffConsent: true, namedFiles: r.proposal.spec.owns });
    return { h, hc, id, s, arm, row: () => h.rows().getHillRun(id), end: () => hc.whenDone(id) };
  };
  /** Attempt 1 is kept (score 3); attempt 2 hangs until the app closes. Then the crash leaves half an edit behind. */
  const crashed = async () => {
    const x = await climbHive((n, o, k) => { if (n === 1) { write(o.cwd, "ui/score.txt", "3\n"); return "ok"; } if (n === 2) return k.hang(); write(o.cwd, "ui/score.txt", "7\n"); return "ok"; });
    await x.arm(); await until(() => x.s.n === 2, "the second attempt"); await x.h.hive.stopAll("shutdown"); await x.end();
    x.h.hive.registry.unregister(x.id); x.h.rows().updateHillRun(x.id, { status: "paused_on_restart" }); x.cwd = x.row().spent.worktree.cwd; write(x.cwd, "ui/score.txt", "half\n"); write(x.cwd, "ui/leftover.txt", "junk\n");
    return x;
  };

  test("Resume: a busy engine, no quota or WIND DOWN keep it parked; then it goes on from the best checkpoint with its old spend", async () => {
    const { h, hc, id, s, row, end, cwd } = await crashed(); const before = row();
    assert.equal(before.spent.state.budget.used, 2); assert.ok(before.spent.activeMs >= 0);
    h.hive.registry.register({ id: "other", kind: "ever_buzz", label: "Other job", maxMinutes: 5 });
    await assert.rejects(hc.decide(id, "continue"), status(409, /already running[^]*stays paused/)); h.hive.registry.finish("other", "done"); h.hive.registry.unregister("other");
    s.pct = 75; await assert.rejects(hc.decide(id, "continue"), status(409)); s.pct = 5;
    h.store.setProtocol("wind_down"); await assert.rejects(hc.decide(id, "continue"), status(409, /Normal or Full Tilt/)); h.store.setProtocol("full_tilt");
    assert.equal(hc.get(id).status, "paused_on_restart"); assert.equal(read(cwd, "ui/score.txt"), "half\n", "a refusal touches nothing"); assert.equal(s.n, 2);
    const both = await Promise.allSettled([hc.decide(id, "continue"), hc.decide(id, "continue")]); assert.deepEqual(both.map((r) => r.status).sort(), ["fulfilled", "rejected"], "a double click starts one run");
    await end(); const v = hc.get(id);
    assert.equal(v.status, "done", v.reason); assert.equal(v.reason, "target_reached"); assert.equal(row().spent.state.budget.used, 3, "launches before the pause still count"); assert.ok(row().spent.activeMs >= before.spent.activeMs);
    assert.equal(await git(h.dir, "show", `${v.branch}:ui/score.txt`), "7"); await assert.rejects(git(h.dir, "show", `${v.branch}:ui/leftover.txt`), /exist/);
    assert.match(v.setAside.commit, /^[a-f0-9]{40}$/); assert.equal(await git(h.dir, "show", `${v.setAside.commit}:ui/score.txt`), "half", "the unfinished attempt is set aside, not lost");
  });
  test("a changed spec must be armed again; a used-up time limit refuses", async () => {
    const { h, hc, id, s, arm, row, end } = await crashed(); const { spent, spec } = row();
    h.rows().updateHillRun(id, { spent: { ...spent, activeMs: spec.limits.maxMinutes * 60_000 } }); await assert.rejects(hc.decide(id, "continue"), status(409, /time limit/)); assert.equal(hc.get(id).status, "paused_on_restart");
    h.rows().updateHillRun(id, { spent, spec: { ...spec, verifier: { ...spec.verifier, target: 6 } } });
    await assert.rejects(hc.decide(id, "continue"), (e) => e.status === 409 && e.code === "ERR_REVISION_MISMATCH"); const again = hc.get(id);
    assert.equal(again.awaitingArm, true); assert.match(again.reason, /settings changed/); assert.equal(again.proposal.spec.verifier.target, 6); assert.equal(s.n, 2, "nothing was started");
    await arm(again); await end(); assert.equal(hc.get(id).reason, "target_reached");
  });
  test("Stop on a paused climb keeps its best result on the branch", async () => {
    const { h, hc, id, row } = await crashed(); const v = await hc.decide(id, "stop");
    assert.equal(v.status, "stopped"); assert.equal(await git(h.dir, "show", `${v.branch}:ui/score.txt`), "3"); assert.equal(read(row().spent.worktree.cwd, "ui/score.txt"), "3\n"); assert.equal(exists(row().spent.worktree.cwd, "ui/leftover.txt"), false);
    assert.ok(h.texts("system").some((t) => t.includes(v.branch))); assert.equal(read(h.dir, "ui/score.txt"), "1\n"); await assert.rejects(hc.decide(id, "continue"), status(409));
  });
  test("WIND DOWN: the running attempt finishes, then the climb parks and nothing is counted for it", async () => {
    let h; const x = await climbHive((n, o) => { if (n === 1) h.store.setProtocol("wind_down"); write(o.cwd, "ui/score.txt", `${n + 2}\n`); return "ok"; }); h = x.h;
    await x.arm(); await x.end(); const v = x.hc.get(x.id);
    assert.deepEqual([v.status, v.reason, x.s.n, v.attempt, v.launchesUsed], ["parked", "wind_down", 1, 1, 1]); assert.equal(v.best.median ?? v.best, 3);
    h.store.setProtocol("normal"); await new Promise((r) => setTimeout(r, 30)); assert.equal(x.s.n, 1, "a protocol change starts nothing");
    await x.hc.decide(x.id, "continue"); await x.end(); assert.deepEqual([x.hc.get(x.id).reason, x.hc.get(x.id).launchesUsed], ["target_reached", 3]);
  });

  /** A tiny grey PNG whose brightness is `level`. */
  const shade = (level) => {
    const table = Array.from({ length: 256 }, (_, i) => { let c = i; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; }); const crc = (b) => { let c = 0xffffffff; for (const v of b) c = table[(c ^ v) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
    const part = (type, body) => { const d = Buffer.concat([Buffer.from(type, "latin1"), body]); const o = Buffer.alloc(d.length + 8); o.writeUInt32BE(body.length, 0); d.copy(o, 4); o.writeUInt32BE(crc(d), d.length + 4); return o; };
    const head = Buffer.alloc(13); head.writeUInt32BE(32, 0); head.writeUInt32BE(32, 4); head[8] = 8; head[9] = 2;
    const raw = Buffer.alloc(32 * 97); for (let y = 0; y < 32; y++) for (let i = 0; i < 96; i++) raw[y * 97 + 1 + i] = (y * 5 + i * level) & 255;
    return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), part("IHDR", head), part("IDAT", zlib.deflateSync(raw)), part("IEND", Buffer.alloc(0))]);
  };
  test("first render: saved in its own folder before the climb is put back, shown only while the user is asked", async () => {
    const spec = { goal: "Match the lighting of the reference picture", kind: "picture", owns: ["ui"], guards: [{ cmd: "node", args: ["check.mjs"] }], reference: { path: "ref.png" }, capture: { cmd: "node", args: ["capture.mjs"], output: "out/shot.png", width: 32, height: 32 }, limits: { attempts: 1 } };
    const capture = 'import fs from "node:fs"; fs.mkdirSync("out", { recursive: true }); fs.copyFileSync("ui/pic.png", "out/shot.png"); const t = new Date(); fs.utimesSync("out/shot.png", t, t);\n';
    const { h, hc, id, arm, row, end } = await climbHive((_n, o) => { if (!o.readOnly) { write(o.cwd, "ui/pic.png", shade(3)); return "ok"; } return '{"better": "tie", "assessment": "tunable", "notes": "same"}'; }, { spec, files: { "ref.png": shade(9), "ui/pic.png": shade(2), "capture.mjs": capture, ".gitignore": "out/\n" } });
    assert.equal(hc.capture(id), null); await arm(); await until(() => { const v = hc.get(id); if (["failed", "stopped", "done"].includes(v.status)) assert.fail(`${v.status}: ${v.reason}`); return v.status === "waiting"; }, "the first render check-in");
    const v = hc.get(id); const file = path.join(h.dataDir, "honey-climb-captures", id, "first-render.png");
    assert.match(v.previewUrl, new RegExp(`^/api/v2/honey-climb/${id}/capture\\?v=\\d+$`)); assert.deepEqual(fs.readFileSync(file), shade(3)); assert.deepEqual(hc.capture(id), shade(3));
    assert.deepEqual(fs.readFileSync(path.join(row().spent.worktree.cwd, "ui/pic.png")), shade(2), "a tie was already put back, only the copy is left");
    assert.equal(JSON.stringify(row().spent.capture).includes(h.dataDir), false, "no path is stored");
    fs.rmSync(file); assert.equal(hc.get(id).previewUrl, null, "a missing picture is never offered"); assert.equal(hc.capture(id), null); fs.writeFileSync(file, shade(3));
    await hc.decide(id, "approve"); await end(); assert.equal(hc.get(id).previewUrl, null);
    h.hive.honeyClimb.boot(); assert.ok(fs.existsSync(file), "ended just now");
    const old = Date.now() - 15 * 86_400_000; h.rows().updateHillRun(id, {}); const real = h.rows().getHillRun; h.store.studioStore.getHillRun = (x) => { const r = real(x); return r && { ...r, updatedAt: old }; };
    const strange = path.join(h.dataDir, "honey-climb-captures", "hill_unknown"); fs.mkdirSync(strange); h.hive.honeyClimb.boot(); assert.equal(fs.existsSync(file), false); assert.ok(fs.existsSync(strange), "an unknown owner is kept"); h.store.studioStore.getHillRun = real;
  });
});

describe("pre-ship fixes: Studio jobs", { concurrency: 2 }, () => {
  const running = async (h) => { await h.say("go"); const j = await h.job(); await until(() => h.runners.log.some((r) => r.kind === "worker"), "the worker"); return j; };

  test("Wax Seal: no check ran = unverified, and Merge needs its own confirmation", async () => {
    const repo = await makeRepo(); write(repo, "package.json", JSON.stringify({ name: "demo", scripts: { test: "node check.mjs" }, dependencies: { x: "1" } })); await git(repo, "add", "-A"); await git(repo, "commit", "-q", "-m", "deps");
    const h = await makeHive({ repo, script: happyScript({ to: ["UI"] }) }); await h.say("go"); const job = await h.finish();
    assert.equal(job.waxSeal.status, "unverified"); assert.match(job.waxSeal.skipped[0], /node_modules/);
    for (const o of [undefined, {}, { confirmUnverified: "true" }]) await assert.rejects(h.studio.acceptJob(job.id, "merge", o), (e) => e.status === 409 && e.code === "seal_unverified");
    assert.equal(exists(h.dir, "ui/new.txt"), false); await h.studio.acceptJob(job.id, "merge", { confirmUnverified: true }); assert.equal(read(h.dir, "ui/new.txt"), "UI\n");
  });
  test("a failed seal cannot be confirmed away", async () => {
    const h = await makeHive({ script: happyScript({ to: ["UI"], over: { worker: (o) => { write(o.cwd, "ui/BROKEN", "x"); return "ok"; } } }) }); await h.say("go"); const job = await h.finish();
    await assert.rejects(h.studio.acceptJob(job.id, "merge", { confirmUnverified: true }), (e) => e.status === 409 && e.code !== "seal_unverified");
  });

  test("git worktrees switched off mid-job: no retry in the project folder, the job parks and goes on later", async () => {
    let h; let n = 0; const cwds = [];
    h = await makeHive({ script: happyScript({ to: ["UI"], over: { worker: (o) => { cwds.push(path.resolve(o.cwd)); if (++n === 1) { h.store.updateSettings({ safety: { useGitWorktrees: false } }); write(o.cwd, "core/calc.txt", "stolen\n"); return "ok"; } write(o.cwd, "ui/new.txt", "UI\n"); return "ok"; } } }) });
    await h.say("go"); const j = await h.job(); await h.studio.whenDone(j.id); const parked = h.studio.job(j.id);
    assert.equal(parked.status, "parked", parked.reason); assert.match(parked.reason, /Isolated workspace unavailable/); assert.equal(n, 1); assert.equal(await git(h.dir, "status", "--porcelain"), "", "the project folder was never touched");
    assert.throws(() => h.studio.resumeJob(j.id, { userInitiated: true }), (e) => e.status === 409 && /worktrees are switched off/.test(e.message));
    h.store.updateSettings({ safety: { useGitWorktrees: true } }); h.studio.resumeJob(j.id, { userInitiated: true }); await h.studio.whenDone(j.id);
    assert.equal(h.studio.job(j.id).status, "ready", h.studio.job(j.id).reason); assert.ok(cwds.every((c) => c !== path.resolve(h.dir)));
  });
  test("a steered or retried writer of an Isolated job is refused in every way it could lose its worktree", async () => {
    const h = await makeHive(); const wt = await h.worktrees.create(h.dir, "w_iso"); const project = h.project(); const lost = (o, item = { studio: { jobId: "j" } }) => h.orch.studioIsolationLost(item, { baseRef: "hmd/x", worktree: wt, project, ...o });
    assert.equal(lost({}), null); assert.match(lost({ worktree: null }), /missing/); assert.match(lost({ worktree: { path: path.join(h.dir, "nope") } }), /missing/);
    assert.equal(lost({ worktree: null, writes: false }), null); assert.equal(lost({ worktree: null, baseRef: null }), null, "Checkpointed"); assert.equal(lost({ worktree: null }, {}), null, "an ordinary bee");
    h.store.updateSettings({ safety: { useGitWorktrees: false } }); assert.match(lost({}), /switched off/);
  });

  test("WIND DOWN: the running worker finishes, no new seat starts, the job parks and only the user resumes it", async () => {
    let open; const gate = new Promise((r) => { open = r; });
    const h = await makeHive({ script: happyScript({ to: ["UI"], over: { worker: async (o) => { await gate; write(o.cwd, "ui/new.txt", "UI\n"); return "ok"; } } }) });
    const j = await running(h); const used = h.studio.job(j.id).launchesUsed; h.store.setProtocol("wind_down"); open(); await h.studio.whenDone(j.id); const v = h.studio.job(j.id);
    assert.equal(v.status, "parked", v.reason); assert.equal(v.launchesUsed, used, "a refused seat costs nothing"); assert.equal(h.runners.log.some((r) => ["lead_review", "queen_review"].includes(r.kind)), false);
    h.store.setProtocol("normal"); await new Promise((r) => setTimeout(r, 30)); assert.equal(h.studio.job(j.id).status, "parked");
    h.studio.resumeJob(j.id, { userInitiated: true }); await h.studio.whenDone(j.id); assert.equal(h.studio.job(j.id).status, "ready", h.studio.job(j.id).reason); assert.equal(h.runners.log.filter((r) => r.kind === "worker").length, 1, "finished work is not done twice");
  });
  test("runJobSeat under WIND DOWN: held for every role, except a council that already sits; a new council is refused", async () => {
    const h = await makeHive({ script: () => "fine" }); const seat = (role) => h.orch.runJobSeat({ provider: PROVIDERS().codex, cwd: h.dir, readOnly: true, projectId: h.pid, threadId: h.tid, role, prompt: "ROUND 1", record: { name: "x" } });
    h.store.setProtocol("wind_down"); for (const role of ["lead", "climb", "ever_buzz", "worker"]) { const r = await seat(role); assert.deepEqual([r.ok, r.held], [false, true], role); }
    assert.equal(h.runners.log.length, 0); assert.equal((await seat("council")).ok, true);
    await assert.rejects(h.hive.council.run({ projectId: h.pid, topic: "x", source: "manual" }), (e) => e.status === 409 && /Wind Down/.test(e.message));
  });

  test("an ordinary Checkpointed bee has its own snapshot; files go back one by one, never while a bee writes", async () => {
    const h = await makeHive({ workspace: "in_place_checkpointed", script: (_k, o) => { write(o.cwd, "ui/view.txt", "bee\n"); return "ok"; } });
    const [r] = await h.orch.runWorkers({ threadId: h.tid, project: h.project(), items: [{ task: "a", taskType: "code", owns: ["ui"] }], turn: { id: "t", stopped: false } });
    const w = h.store.state.workers.find((x) => x.id === r.workerId); assert.ok(w.snapshotId); assert.equal(h.store.snapshot().workers.find((x) => x.id === w.id).snapshotId, w.snapshotId, "the Bees panel gets it");
    const diff = await h.studio.snapshotDiff(w.snapshotId); const f = diff.changedInOwns.find((c) => c.relPath === "ui/view.txt"); const pick = { selectedPaths: ["ui/view.txt"], expectedHashes: { "ui/view.txt": f.afterHash } };
    const free = h.orch.claimProjectWrite(h.project(), "busy_bee"); assert.equal(h.orch.claimProjectWrite(h.project(), "second"), null);
    await assert.rejects(h.studio.snapshotRestore(w.snapshotId, pick), (e) => e.status === 409 && /editing this project/.test(e.message)); assert.equal(read(h.dir, "ui/view.txt"), "bee\n"); free();
    write(h.dir, "ui/view.txt", "mine\n"); const skipped = await h.studio.snapshotRestore(w.snapshotId, pick); assert.equal(skipped.skipped.length, 1); assert.equal(read(h.dir, "ui/view.txt"), "mine\n", "a later edit is never overwritten");
    write(h.dir, "ui/view.txt", "bee\n"); await h.studio.snapshotRestore(w.snapshotId, pick); assert.equal(read(h.dir, "ui/view.txt"), "view\n"); assert.equal(h.orch.writersIn(projectWriteKey(h.project())), 0, "the claim is given back");
  });
  test("a change outside the department's folders is a warning on the job, and stays where it is", async () => {
    const h = await makeHive({ workspace: "in_place_checkpointed", script: happyScript({ to: ["UI"], over: { worker: (o) => { write(o.cwd, "ui/new.txt", "UI\n"); write(o.cwd, "notes/todo.md", "by someone\n"); return "ok"; } } }) });
    await h.say("go"); const job = await h.finish(); assert.deepEqual([job.outsideChanges, job.outsideCount], [["notes/todo.md"], 1]); assert.equal(read(h.dir, "notes/todo.md"), "by someone\n");
  });
  test("boot: a job whose saved copies are missing offers no Undo", async () => {
    const h = await makeHive({ workspace: "in_place_checkpointed" }); await h.say("go"); const job = await h.finish();
    fs.rmSync(path.join(h.dataDir, "studio-snapshots"), { recursive: true, force: true }); h.hive.boot(); assert.equal(h.studio.job(job.id).status, "orphaned"); assert.equal(h.rows().getSnapshot(job.snapshotId).undoAvailable, false);
  });

  test("diffStat fails closed on an unknown base; pruneClean and removeSafe then keep the branch", async () => {
    const dir = await makeRepo(); const dataDir = tmp("wt"); const m = createWorktreeManager({ dataDir }); const wt = await m.create(dir, "w_keep"); write(wt.cwd, "ui/work.txt", "unmerged\n"); await m.commitSnapshot(dir, "w_keep", "work");
    assert.deepEqual((await m.diffStat(dir, "w_keep")).files.map((f) => f.path ?? f), ["ui/work.txt"]);
    await git(dir, "checkout", "-q", "--orphan", "fresh"); await git(dir, "commit", "-q", "-m", "no common history"); // now nobody can say what the branch adds
    await assert.rejects(m.diffStat(dir, "w_keep"), (e) => e.status === 409);
    const safe = await m.removeSafe(dir, "w_keep"); assert.deepEqual([safe.removed, safe.preserved], [false, true]); await m.pruneClean(dir, { activeWorkerIds: new Set() });
    assert.ok(fs.existsSync(wt.path)); assert.equal(await git(dir, "show", `${wt.branch}:ui/work.txt`), "unmerged");
  });
  test("sameTree: drive roots, UNC shares and look-alike names", { skip: process.platform !== "win32" }, () => {
    const key = (p) => projectWriteKey({ path: p }); const same = (a, b) => sameTree(key(a), key(b)) && sameTree(key(b), key(a));
    for (const [a, b] of [["C:\\", "c:\\Games\\Demo"], ["C:\\Games", "C:/games/demo/"], ["\\\\nas\\share", "\\\\NAS\\share\\proj"], ["C:\\a", "C:\\a\\"]]) assert.ok(same(a, b), `${a} ${b}`);
    for (const [a, b] of [["C:\\", `${"D"}:\\x`], ["C:\\Games", "C:\\Games2"], ["\\\\nas\\share", "\\\\nas\\share2\\x"], ["C:\\a\\b", "C:\\a\\c"]]) assert.equal(same(a, b), false, `${a} ${b}`);
  });
});

// ==================================================================================================== HTTP
function request(app, method, url, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const r = http.request({ host: "127.0.0.1", port: app.port, method, path: url, headers: { "x-hivemind-token": app.accessToken, ...(data ? { "content-type": "application/json", "content-length": Buffer.byteLength(data) } : {}) } }, (res) => {
      let s = ""; res.on("data", (c) => { s += c; }); res.on("end", () => { let j = null; try { j = JSON.parse(s); } catch { /* not JSON */ } resolve({ status: res.statusCode, body: j }); });
    });
    r.on("error", reject); r.end(data);
  });
}
/** Collect the events of a real /api/events stream. */
async function listen(app) {
  const seen = []; let buf = "";
  await new Promise((resolve, reject) => {
    const r = http.get({ host: "127.0.0.1", port: app.port, path: `/api/events?token=${app.accessToken}` }, (res) => {
      res.on("data", (c) => { buf += c; for (let i; (i = buf.indexOf("\n\n")) >= 0; buf = buf.slice(i + 2)) { const d = /^data: (.*)$/m.exec(buf.slice(0, i)); if (d) { try { seen.push(JSON.parse(d[1])); } catch { /* not JSON */ } } } });
      res.on("error", () => {}); resolve();
    });
    r.on("error", reject); closers.unshift(() => r.destroy());
  });
  return seen;
}
async function makeApp({ script = happyScript(), telemetry = null, ...opts } = {}) {
  const dir = tmp("srv"); const runners = fakeRunners(script);
  const app = await startServer({
    port: 0, dataDir: path.join(dir, "state"), swarmStatePath: path.join(dir, "board.json"), homeDir: dir, accessToken: "studio-tok", startScheduler: false, liveSyncOptions: false, workTimerOptions: false, storageHygiene: false, syncPollMs: 60_000,
    telemetryPaths: Object.fromEntries(["claudeRl", "fableRl", "codexRl", "codexSessions", "ownClaudeRl", "ownFableRl", "usageCache"].map((k) => [k, path.join(dir, "tel", k)])),
    discover: async () => ({ clis: {}, local: {}, providers: PROVIDERS() }), agyRunner: async () => ({ ok: false, providers: {}, buckets: {} }),
    hardwareOptions: { probe: async () => ({}), freemem: () => 32 * 1024 ** 3, gpuLiveProbe: async () => null }, runners, ...opts,
  });
  closers.push(() => app.close());
  app.orchestrator.launchStaggerMs = 0; app.store.setProtocol("full_tilt");
  const repo = await makeRepo(); const project = app.store.addProject({ name: "Demo", path: repo }); const thread = app.store.addThread({ title: "Chat", projectId: project.id });
  const S = "/api/v2/studio";
  return { app, runners, repo, dir, pid: project.id, tid: thread.id, S, get: (u) => request(app, "GET", u), post: (u, b = {}) => request(app, "POST", u, b), patch: (u, b) => request(app, "PATCH", u, b), del: (u, b) => request(app, "DELETE", u, b) };
}
const good = (r, status = 200) => { assert.equal(r.status, status, JSON.stringify(r.body)); return r.body; };

describe("HTTP routes", { concurrency: 2 }, () => {
  test("the first-render picture: token only, by run id only, never a path from the client", async () => {
    const { app, dir, pid } = await makeApp(); const rows = app.store.studioStore; const png = Buffer.from([137, 80, 78, 71, 1, 2, 3]); const base = path.join(dir, "state", "honey-climb-captures");
    const { run } = rows.createHillRun({ projectId: pid, kind: "honey_climb", spec: { goal: "x" }, status: "running", spent: { capture: { attempt: 1, at: 5 } } }); fs.mkdirSync(path.join(base, run.id), { recursive: true }); fs.writeFileSync(path.join(base, run.id, "first-render.png"), png); fs.writeFileSync(path.join(base, "secret.png"), "secret");
    const grab = (u) => fetch(`http://127.0.0.1:${app.port}${u}`); const url = `/api/v2/honey-climb/${run.id}/capture`; const tok = `token=${app.accessToken}`;
    assert.ok([401, 403].includes((await grab(url)).status), "no token, no picture");
    const ok = await grab(`${url}?v=5&${tok}`); assert.equal(ok.status, 200); assert.equal(ok.headers.get("content-type"), "image/png"); assert.equal(ok.headers.get("x-content-type-options"), "nosniff"); assert.deepEqual(Buffer.from(await ok.arrayBuffer()), png);
    for (const bad of ["..%2Fsecret.png", "%2e%2e", "hill_none", `${run.id}%2F..%2F..`]) { const r = await grab(`/api/v2/honey-climb/${bad}/capture?${tok}`); assert.ok(r.status >= 400, bad); assert.doesNotMatch(await r.text(), /secret/); }
    const other = rows.createHillRun({ projectId: pid, kind: "honey_climb", spec: { goal: "x" }, status: "running", spent: {} }).run; assert.equal((await grab(`/api/v2/honey-climb/${other.id}/capture?${tok}`)).status, 404);
  });
  test("Studio setup: presets, config, scan, preset, departments CRUD, split, merge, memory, reorder", async () => {
    const x = await makeApp(); const { get, post, patch, del, S, pid } = x;
    const presets = good(await get(`${S}/presets`)); assert.ok(presets.presets && presets.addons && presets.icons);
    assert.equal(good(await get(`${S}/summary?projectId=${pid}`)).studio.enabled, false);
    assert.equal(good(await post(`${S}/config`, { projectId: pid, patch: { enabled: true, sharedPaths: ["shared"] } })).studio.enabled, true);
    assert.equal((await post(`${S}/config`, { projectId: pid, patch: { nonsense: 1 } })).status, 400);
    assert.equal((await patch(`/api/projects/${pid}`, { studio: { enabled: false } })).status, 400, "only through the Studio endpoint");
    const scan = good(await post(`${S}/suggest-from-repo`, { projectId: pid })); assert.ok(Array.isArray(scan.suggestions) && Array.isArray(scan.warnings) && Number.isFinite(scan.coveragePct));
    const applied = good(await post(`${S}/apply-preset`, { projectId: pid, presetId: "web_app", selectedKeys: null, repoScan: scan })); assert.ok(applied.departments.length > 1);
    for (const d of applied.departments) good(await del(`${S}/departments/${d.id}`, { discardMemory: true }));
    const mk = async (name, owns, extra = {}) => good(await post(`${S}/departments`, { projectId: pid, name, icon: "🎨", scope: "s", owns, ...extra }), 201).department;
    const ui = await mk("UI", ["ui", "assets"], { leadSlot: { providerId: "codex", model: "gpt-6.3-astra", effort: "high" }, memoryMode: "on", climbMode: "off", pinned: true }); const core = await mk("Core", ["core"]);
    assert.equal(ui.leadSlot.providerId, "codex"); assert.equal(ui.pinned, true);
    assert.equal((await post(`${S}/departments`, { projectId: pid, name: "Clash", owns: ["core"] })).status >= 400, true);
    assert.equal((await post(`${S}/departments`, { projectId: pid, name: "Glob", owns: ["a/*/b"] })).status, 400);
    assert.equal(good(await patch(`${S}/departments/${ui.id}`, { name: "Views", scope: "new" })).department.name, "Views");
    good(await post(`${S}/departments/reorder`, { projectId: pid, orderedIds: [core.id, ui.id] }));
    assert.deepEqual(good(await get(`${S}/departments?projectId=${pid}`)).departments.map((d) => d.id), [core.id, ui.id]);
    let mem = good(await post(`${S}/departments/${ui.id}/memory`, { action: "add", kind: "rule", text: "Gold only", paths: [] })).memory; assert.equal(mem.length, 1);
    assert.equal(good(await post(`${S}/departments/${ui.id}/memory`, { action: "pin", memoryId: mem[0].id })).memory[0].pinned, true);
    mem = good(await post(`${S}/departments/${ui.id}/memory`, { action: "supersede", memoryId: mem[0].id, kind: "rule", text: "Gold and black" })).memory; assert.deepEqual(mem.map((e) => e.text), ["Gold and black"]);
    const sp = good(await post(`${S}/departments/${ui.id}/split`, { newName: "Assets", newIcon: "🎨", newScope: "pictures", moveOwns: ["assets"], moveMemoryIds: [] })); assert.deepEqual(sp.child.owns, ["assets"]); assert.deepEqual(sp.parent.owns, ["ui"]);
    assert.ok(good(await post(`${S}/departments/${sp.child.id}/merge`, { targetDeptId: ui.id })).target.owns.includes("assets"));
    const detail = good(await get(`${S}/departments/${ui.id}/detail`)); for (const k of ["department", "memory", "pollenQueue", "workers", "leadMessages", "leadSuggestion"]) assert.ok(k in detail, k);
    assert.equal(good(await post(`${S}/departments/${ui.id}/memory`, { action: "clear" })).memory.length, 0);
    assert.equal(good(await patch(`${S}/departments/${core.id}`, { archived: true })).department.archived, true);
    assert.equal(good(await get(`${S}/departments?projectId=${pid}`)).departments.length, 1);
    assert.ok(good(await get(`${S}/departments?projectId=${pid}&includeArchived=1`)).departments.some((d) => d.id === core.id));
    assert.equal((await get(`${S}/departments/nope/detail`)).status, 404); assert.equal((await get(`${S}/nothing`)).status, 404); assert.equal((await get(`${S}/departments`)).status, 400);
    const state = good(await get("/api/state?compact=1")); assert.equal(state.studioSummary[pid].enabled, true); assert.equal(state.threads.some((t) => t.kind === "dept"), false);
  });

  test("a job over HTTP: jobs, wax-seal, accept, council audit, hidden thread writes refused", async () => {
    let open; const gate = new Promise((r) => { open = r; });
    const answer = async () => { await gate; return `Review.\n\`\`\`council-patch\n${JSON.stringify({ vote: { choice: "Accept", evidence: ["ui/new.txt"], reason: "fine" }, sections: { decision: "Accept", evidence: "e", roadmap: "r", risks: "none" }, signoff: { status: "APPROVE", reason: "ok" } })}\n\`\`\``; };
    const x = await makeApp({ script: happyScript({ to: ["UI"], over: { council: answer } }) }); const { get, post, S, pid, tid, app } = x;
    good(await post(`${S}/config`, { projectId: pid, patch: { enabled: true } }));
    const ui = good(await post(`${S}/departments`, { projectId: pid, name: "UI", owns: ["ui"] }), 201).department;
    await app.orchestrator.handleMessage(tid, "Build it");
    const id = good(await get(`${S}/jobs?projectId=${pid}`)).jobs[0].id; await app.hive.studio.whenDone(id);
    assert.equal(good(await get(`${S}/jobs?projectId=${pid}`)).jobs[0].status, "ready");
    assert.ok(["running", "passed"].includes(good(await post(`${S}/jobs/${id}/wax-seal`)).waxSeal.status), "answers without waiting for the checks");
    await until(async () => good(await get(`${S}/jobs?projectId=${pid}`)).jobs[0].waxSeal.status === "passed", "the Wax Seal");
    assert.equal((await post(`${S}/jobs/${id}/resume`)).status, 409); assert.equal((await post(`${S}/jobs/${id}/accept`, { action: "explode" })).status, 400); assert.equal((await post(`${S}/jobs/none/stop`, { mode: "now" })).status, 404);
    const branch = good(await get(`${S}/jobs?projectId=${pid}`)).jobs[0].integrationRef;
    const events = await listen(app);
    const est = good(await post("/api/v2/council/estimate", { projectId: pid })); assert.equal(est.rounds, 3); assert.equal(est.minHighCalls, est.seats.length * 3); assert.equal(est.seats.some((s) => s.id === app.hive.queenSeat().providerId), false, "the active Queen sits out");
    const run = good(await post("/api/v2/council/run", { projectId: pid, threadId: tid, topic: "Audit", source: "studio_job", targetHash: branch }), 201); assert.equal(run.run.status, "running");
    assert.equal((await post("/api/v2/council/run", { projectId: pid, topic: "Again", source: "manual" })).status, 409, "one at a time"); open();
    await app.hive.council.whenDone(pid); const full = await until(async () => { const r = good(await get(`/api/v2/council/runs/${run.runId}`)).run; return r.status !== "running" && r; }, "the council");
    assert.equal(full.targetHash, await git(x.repo, "rev-parse", branch), "bound to the commit it read, not to the branch name"); assert.equal(good(await get(`${S}/jobs?projectId=${pid}`)).jobs[0].integrationHead, full.targetHash);
    assert.equal(full.status, "done", JSON.stringify(full.result)); assert.match(full.result.headline, /Accept/);
    await until(() => events.some((e) => e.type === "council_update" && e.data.run.status === "done"), "council_update"); assert.ok(events.some((e) => e.type === "studio_update" && e.data.projectId === pid));
    assert.ok(events.some((e) => e.type === "council_update" && e.data.run.status === "running" && e.data.run.currentRound));
    const seat = x.runners.log.find((r) => r.kind === "council"); assert.equal(seat.o.readOnly, true); assert.equal(seat.o.effort, "high"); assert.match(seat.o.prompt, /ui\/new\.txt/, "the job's diff is the evidence");
    assert.equal(good(await get(`/api/v2/council/runs?projectId=${pid}`)).runs.length, 1); assert.equal(good(await get(`${S}/jobs?projectId=${pid}`)).jobs[0].councilRunId, run.runId);
    const deptThread = app.store.studioStore.getDepartment(ui.id).threadId;
    assert.equal((await post(`/api/threads/${deptThread}/messages`, { text: "hi" })).status, 409); assert.equal((await x.del(`/api/threads/${deptThread}`)).status, 409);
    assert.equal(good(await post(`${S}/jobs/${id}/accept`, { action: "merge" })).job.status, "merged"); assert.equal(read(x.repo, "ui/new.txt"), "UI\n");
  });

  test("one-click Undo answers 409 on a Checkpointed project and works again elsewhere", async () => {
    const { app, post, pid, tid, repo, S } = await makeApp();
    good(await post(`${S}/config`, { projectId: pid, patch: { enabled: true, workspace: "in_place_checkpointed" } }));
    const before = await git(repo, "rev-parse", "HEAD^{tree}"); write(repo, "ui/view.txt", "changed\n"); await git(repo, "add", "-A"); const afterTree = await git(repo, "write-tree");
    app.store.getThread(tid).checkpoints = [{ checkpointId: "cp_1", projectId: pid, root: repo, beforeTree: before, afterTree, at: Date.now(), filesChanged: 1, files: ["ui/view.txt"] }];
    const r = await post(`/api/threads/${tid}/checkpoints/cp_1/revert`, { confirm: true });
    assert.equal(r.status, 409); assert.match(r.body.error, /Bees panel.*"Review changed files"/); assert.equal(read(repo, "ui/view.txt"), "changed\n");
    await assert.rejects(app.orchestrator.undoCheckpoint({ threadId: tid, checkpointId: "latest" }), (e) => e.status === 409);
    good(await post(`${S}/config`, { projectId: pid, patch: { workspace: "isolated_worktrees" } }));
    good(await post(`/api/threads/${tid}/checkpoints/cp_1/revert`, { confirm: true })); assert.equal(read(repo, "ui/view.txt"), "view\n");
  });

  test("every End Now path marks the job stopped before killAll(); shutdown parks it", async () => {
    const hang = () => happyScript({ to: ["UI"], over: { worker: (o, h) => h.hang() } });
    const begin = async () => {
      const x = await makeApp({ script: hang() }); good(await x.post(`${x.S}/config`, { projectId: x.pid, patch: { enabled: true } })); good(await x.post(`${x.S}/departments`, { projectId: x.pid, name: "UI", owns: ["ui"] }), 201);
      await x.app.orchestrator.handleMessage(x.tid, "go"); await until(() => x.runners.log.some((r) => r.kind === "worker"), "the worker");
      x.id = x.app.hive.studio.jobs(x.pid)[0].id; x.status = () => x.app.hive.studio.job(x.id).status;
      const kill = x.runners.killAll; x.runners.killAll = async () => { x.atKill ??= x.status(); return kill(); };
      return x;
    };
    const [button, sync, chat, off] = await Promise.all([begin(), begin(), begin(), begin()]);
    good(await button.post("/api/protocol", { protocol: "end_now" })); assert.equal(button.atKill, "stopped");
    // Antigravity's watcher: even with no listed run, an active job alone must keep it from returning early
    sync.app.store.setSync?.(true); Object.defineProperty(sync.app.store, "syncOn", { get: () => true }); sync.app.store.sharedProtocol = () => "end_now"; sync.runners.listRuns = () => [];
    sync.app.orchestrator.busyThreadIds = () => []; sync.app.orchestrator.workerSlots = () => ({ queued: 0 });
    assert.equal(sync.app.jobRegistry.activeCount(), 1); await sync.app.syncTick(); assert.equal(sync.atKill, "stopped");
    await chat.app.orchestrator.handleMessage(chat.tid, "end now", { chatText: "end now" }); // bees are working, so the chat asks first
    const card = chat.app.store.getMessages(chat.tid).find((m) => m.meta?.permission?.status === "pending"); assert.equal(card.meta.permission.protocol, "end_now"); assert.equal(chat.status(), "working");
    await chat.app.orchestrator.respondPermission(chat.tid, card.id, "once"); assert.equal(chat.atKill, "stopped");
    good(await off.post("/api/shutdown", {})); assert.equal(off.status(), "parked");
    for (const x of [button, sync, chat]) assert.equal(x.runners.live.size, 0);
    assert.equal(button.runners.log.some((r) => r.kind === "queen_review"), false);
  });

  test("Honey Climb and Ever-Buzz: opt-in, user-armed, stoppable, never two at once", async () => {
    const climbs = []; const buzzes = [];
    const engine = (list, kind) => async (o) => {
      list.push(o);
      if (!o.registry.get(o.jobId)) o.registry.register({ id: o.jobId, kind, label: "x", maxMinutes: 10 });
      const sig = o.registry.signal(o.jobId); if (!sig.aborted) await new Promise((r) => sig.addEventListener("abort", r, { once: true }));
      return { status: o.registry.get(o.jobId).status, outcome: "stopped", state: { attempt: 1 } };
    };
    const { app, get, post, S, pid, tid, repo } = await makeApp({ studioOptions: { runClimb: engine(climbs, "honey_climb"), runBuzz: engine(buzzes, "ever_buzz") } });
    good(await post(`${S}/config`, { projectId: pid, patch: { enabled: true } }));
    const ui = good(await post(`${S}/departments`, { projectId: pid, name: "UI", owns: ["ui"] }), 201).department;
    const buzzBody = { projectId: pid, threadId: tid, deptId: ui.id, goal: "Raise the render score of the view above 5 points", stopCondition: { type: "command", check: { cmd: "node", args: ["check.mjs"] } }, maxHours: 1, maxCycles: 5, fiveHCeiling: 50 };
    assert.equal((await post("/api/v2/ever-buzz/start", buzzBody)).status, 409, "off by default");
    good(await post(`${S}/config`, { projectId: pid, patch: { everBuzzEnabled: true, honeyClimbEnabled: true } }));
    assert.equal((await post("/api/v2/ever-buzz/start", { ...buzzBody, fiveHCeiling: 90 })).status, 400);
    const buzz = good(await post("/api/v2/ever-buzz/start", buzzBody), 201).run; assert.equal(buzz.fiveHCeiling, 50); assert.equal(buzzes.length, 1);
    assert.equal((await post("/api/v2/ever-buzz/start", buzzBody)).status, 409, "one autonomous job at a time");
    assert.equal(good(await get(`${S}/summary?projectId=${pid}`)).summary.activeJob.everBuzz.runId, buzz.runId);
    assert.equal((await post(`/api/v2/ever-buzz/${buzz.runId}/resume`)).status, 409, "a running one has nothing to resume"); assert.equal((await post("/api/v2/ever-buzz/buzz_none/resume")).status, 404);
    good(await post(`/api/v2/ever-buzz/${buzz.runId}/stop`, { mode: "now" })); await app.hive.everBuzz.whenDone(buzz.runId);
    assert.equal(app.hive.everBuzz.get(buzz.runId).status, "stopped");
    write(repo, "ui/score.mjs", "console.log(1)\n"); write(repo, "bench.mjs", "console.log('SCORE 1')\n"); await git(repo, "add", "-A"); await git(repo, "commit", "-q", "-m", "bench");
    const spec = { title: "Faster", goal: "Raise the benchmark score to 5 points", kind: "numeric", owns: ["ui"], guards: [{ cmd: "node", args: ["check.mjs"] }], verifier: { cmd: "node", args: ["bench.mjs"], regex: "SCORE (\\d+)", direction: "higher", target: 5 }, limits: { attempts: 3 } };
    let run; try { run = await app.hive.honeyClimb.propose({ projectId: pid, threadId: tid, deptId: ui.id, spec }); } catch (e) { assert.fail(`${e.message} ${JSON.stringify(e.errors || "")}`); }
    assert.equal(run.awaitingArm, true); assert.equal(climbs.length, 0, "a proposal never starts by itself");
    const arm = { runId: run.runId, spec: run.proposal.spec, revisionHash: run.proposal.revisionHash, handsOffConsent: true, namedFiles: run.proposal.spec.owns };
    assert.ok((await post("/api/v2/honey-climb/arm", { ...arm, revisionHash: "wrong" })).status >= 400); assert.ok((await post("/api/v2/honey-climb/arm", { ...arm, handsOffConsent: false })).status >= 400); assert.equal(climbs.length, 0);
    good(await post("/api/v2/honey-climb/arm", arm)); assert.equal(climbs.length, 1);
    assert.equal((await post(`/api/v2/honey-climb/${run.runId}/decision`, { action: "dance" })).status, 400);
    good(await post(`/api/v2/honey-climb/${run.runId}/decision`, { action: "stop" })); await app.hive.honeyClimb.whenDone(run.runId);
    assert.equal(app.hive.honeyClimb.get(run.runId).status, "stopped", app.hive.honeyClimb.get(run.runId).reason); assert.equal(app.jobRegistry.activeCount(), 0);
  });
});

test("End Now ends a Wax Seal the user started; a crash in the middle never leaves it running", async () => {
  let started; const begun = new Promise((r) => { started = r; });
  let calls = 0;
  const runCheck = async (c, { signal }) => { if (++calls === 1) return { ok: true }; started(); await new Promise((r) => signal.addEventListener("abort", r, { once: true })); return { ok: false, reason: "aborted" }; };
  const h = await makeHive({ script: happyScript({ to: ["UI"] }), services: { runCheck } });
  await h.say("go"); const job = await h.finish(); assert.equal(job.waxSeal.status, "passed");
  const seal = h.studio.sealJob(job.id); await begun; assert.equal(h.studio.job(job.id).waxSeal.status, "running");
  h.studio.boot(); assert.equal(h.studio.job(job.id).waxSeal.status, "idle", "what a restart would show");
  await h.hive.stopAll("end_now"); assert.equal((await seal).status, "idle");
  await assert.rejects(h.studio.acceptJob(job.id, "merge"), (e) => e.status === 409);
});

test("createStudio refuses to run without its database", () => {
  const s = createStudio({ store: { studioStore: null, state: { projects: [] }, getProject: () => ({ id: "p", path: ".", studio: { enabled: true } }), getProtocol: () => "normal" }, orchestrator: () => ({}), registry: { get: () => null } });
  assert.equal(s.queenBlock({ studio: { enabled: true } }), "");
  assert.equal(s.start({ threadId: "t", project: { id: "p", studio: { enabled: true } }, entries: [], directiveText: "x" }).ok, false);
  assert.throws(() => s.jobs("p"), (e) => e.status === 409);
});
