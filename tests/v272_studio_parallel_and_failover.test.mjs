// v2.7.2: true Studio parallelism, quota failover for Leads and workers, launch limits that scale with the departments, the
// QUEUED (N) list, and the bugs found next to them. Offline: fake CLIs, real git repositories, a real SQLite database.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import * as CYCLE from "../server/cycle_engine.mjs";
import { createWorktreeManager } from "../server/git_worktrees.mjs";
import { validateClimbSpec, validateEverBuzzSpec } from "../server/hill_climb.mjs";
import { Orchestrator, classifyWorkerFailure, looksLikeResumeFailure, quotaCooldownMs } from "../server/orchestrator.mjs";
import { buildRouterState, pickLead } from "../server/router.mjs";
import { StateStore } from "../server/state_store.mjs";
import { STUDIO_CONFLICT_RETRIES, STUDIO_MAX_QUOTA_REFUNDS, directiveBlock, parseLeadReply, taskWaits } from "../server/studio.mjs";
import { createStudioServices } from "../server/studio_services.mjs";
import { execHiddenAsync } from "../server/subprocess.mjs";
import { beesHtml, studioQueue } from "../web/bees_panel.js";
import { macroHtml } from "../web/studio_hive_view.js";
import { LAUNCH_LIMIT_TEXT, studioSetupHtml } from "../web/studio_setup.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v272-studio-"));
const closers = [];
after(async () => {
  for (const c of closers) { try { await c(); } catch { /* already closed */ } }
  try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }); } catch { /* a slow antivirus may still hold a file */ }
});
let seq = 0;
const tmp = (tag) => { const d = path.join(root, `${tag}-${++seq}`); fs.mkdirSync(d, { recursive: true }); return d; };
const write = (dir, rel, text) => { const f = path.join(dir, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
const has = (dir, rel) => fs.existsSync(path.join(dir, rel));
const json = (marker, v) => `${marker}:\n\`\`\`json\n${JSON.stringify(v)}\n\`\`\``;
async function until(fn, what, ms = 60_000) {
  const t0 = Date.now();
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 10)); }
}
async function git(cwd, ...args) {
  const r = await execHiddenAsync("git", args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  if (!r.ok) throw new Error(`git ${args.join(" ")}: ${r.stderr || r.error}`);
  return r.stdout.trim();
}
async function makeRepo() {
  const dir = tmp("repo");
  write(dir, "ui/view.txt", "one\ntwo\nthree\n"); write(dir, "core/calc.txt", "calc\n"); write(dir, "check.mjs", "process.exit(0);\n");
  write(dir, "package.json", JSON.stringify({ name: "demo", scripts: { test: "node check.mjs" } }));
  await git(dir, "init", "-q", "-b", "main");
  for (const [k, v] of [["core.autocrlf", "false"], ["commit.gpgsign", "false"], ["user.name", "Test Bee"], ["user.email", "bee@example.invalid"], ["core.hooksPath", path.join(dir, ".no-hooks")]]) await git(dir, "config", k, v);
  await git(dir, "add", "-A"); await git(dir, "commit", "-q", "-m", "initial");
  return dir;
}

const seat = (id, o = {}) => ({ id, label: id, cli: id, runner: id, model: `${id}-m`, effort: "medium", tier: "flagship", quotaGroup: id, capabilities: ["code", "fix", "test", "review", "read_heavy", "summarize"], defaultPrio: "normal", available: true, ...o });
const PROVIDERS = () => ({
  fable: seat("fable", { cli: "claude", runner: "claude", quotaGroup: "claude", capabilities: ["queen", "plan", "review"], queenOnly: true }),
  claude: seat("claude"), codex: seat("codex"),
  gemini: seat("gemini", { cli: "agy", runner: "agy", capabilities: ["code", "review", "read_heavy", "summarize"] }),
});
const stateWith = ({ order = ["claude", "codex", "gemini"], priorities = {} } = {}) => buildRouterState({ providers: PROVIDERS(), telemetry: {}, priorities, enabled: {}, order, protocol: "full_tilt", safety: {}, claudeActive: 0 });
const kindOf = (o) => (/## Studio job finished/.test(o.prompt) ? "queen_review" : /## Now: plan the work/.test(o.prompt) ? "plan" : /## Now: review/.test(o.prompt) ? "lead_review" : /You are a worker of the/.test(o.prompt) ? "worker" : "queen");
const deptOf = (o) => /(?:Lead of (?:the )?|worker of the )"([^"]+)"/.exec(o.prompt)?.[1] || null;
/** The "## Task" text of a worker prompt, e.g. "A". */
const taskOf = (o) => /## Task\n(.*)/.exec(o.prompt)?.[1] || null;
const QUOTA = { ok: false, text: "", error: "RESOURCE_EXHAUSTED: Individual quota reached. Resets in 30m44s" };

function fakeRunners(script) {
  const live = new Map(); const log = []; let n = 0;
  return {
    log, live,
    startRun(o) {
      const runId = `run_${++n}`; const kind = kindOf(o); let end; const stopped = new Promise((r) => { end = r; });
      const rec = { runId, kind, dept: deptOf(o), task: taskOf(o), provider: o.provider.id, o }; log.push(rec); live.set(runId, { end });
      const answer = new Promise((r) => setTimeout(r, 5)).then(() => (live.has(runId) ? script(kind, o, rec) : ""))
        .then((t) => (typeof t === "string" ? { ok: true, text: t, steps: [] } : { ok: true, steps: [], text: "", ...t }), (e) => ({ ok: false, text: "", steps: [], error: e.message }));
      return { runId, pid: 0, promise: Promise.race([answer, stopped]).then((r) => { live.delete(runId); return r; }) };
    },
    stopRun: async (id) => { live.get(id)?.end({ ok: false, stopped: true, text: "", steps: [], error: "stopped" }); return { ok: true, confirmed: true }; },
    killAll: async () => { for (const id of [...live.keys()]) live.get(id)?.end({ ok: false, stopped: true, text: "", steps: [], error: "killed" }); return []; },
    listRuns: () => [...live.keys()].map((runId) => ({ runId })),
  };
}
const T = (task, extra = {}) => ({ name: task, task, taskType: "code", needs: [], ...extra });
/** to: departments the Queen briefs; plans: { dept: tasks }; worker(o, rec) edits o.cwd. */
const script = ({ to = ["UI"], plans = {}, worker = null, quota = () => false, over = {} } = {}) => async (kind, o, rec) => {
  if (kind !== "queen" && kind !== "queen_review" && quota(rec)) return QUOTA;
  const r = over[kind] ? await over[kind](o, rec) : undefined; if (r !== undefined) return r;
  if (kind === "queen") return `REPLY_TO_USER:\nOn it.\n\n${json("DEPT_DISPATCH", { departments: to.map((d) => (typeof d === "string" ? { dept: d, brief: `Do ${d}` } : d)) })}`;
  if (kind === "plan") return json("DEPT_DISPATCH", { tasks: plans[rec.dept] || [T(`Improve ${rec.dept}`)] });
  if (kind === "worker") { const w = worker ? await worker(o, rec) : undefined; if (w !== undefined) return w; write(o.cwd, `${rec.dept.toLowerCase()}/${rec.task.replace(/\W+/g, "_")}.txt`, `${rec.task}\n`); return "done"; }
  if (kind === "lead_review") return json("DEPT_REPORT", { status: "done", summary: `${rec.dept} is finished` });
  return "REPLY_TO_USER:\nDone.";
};
async function makeHive({ run, workspace = "isolated_worktrees", protocol = "full_tilt", slots = 6, depts = ["UI", "Core"], router = {}, orchOptions = {} }) {
  const dataDir = tmp("data"); const dir = await makeRepo();
  const store = new StateStore({ dataDir, swarmStatePath: path.join(dataDir, "swarm.json"), storage: "sqlite" });
  store.setProtocol(protocol); store.updateSettings({ safety: { maxParallelWorkers: slots }, specialtyRouting: false }); // these tests are about the quota order; tests/v280_* covers specialties
  const project = store.addProject({ name: "Demo", path: dir }); store.updateProject(project.id, { studio: { enabled: true, workspace } });
  const thread = store.addThread({ title: "Chat", projectId: project.id });
  const runners = fakeRunners(run); const worktrees = createWorktreeManager({ dataDir }); let orch = null;
  const getRouterState = async () => stateWith(router);
  const hive = createStudioServices({ store, dataDir, orchestrator: () => orch, runners, worktrees, emit: () => {}, getRouterState, getTelemetry: async () => ({ providers: {} }) });
  orch = new Orchestrator({ store, getRouterState, runners, emit: () => {}, worktrees, studio: hive.studio, jobRegistry: { ...hive.registry, stopAll: hive.stopAll, activeCount: hive.activeCount }, launchStaggerMs: 0, ...orchOptions });
  orch.launchStaggerMs = 0;
  const ids = {}; for (const name of depts) ids[name] = hive.studio.createDept({ projectId: project.id, name, owns: [name.toLowerCase()], icon: "🎨" }).id;
  closers.push(async () => { hive.close(); await hive.stopAll("shutdown"); store.close?.(); });
  const h = {
    store, dir, runners, hive, studio: hive.studio, orch, worktrees, ids, pid: project.id, tid: thread.id, rows: () => store.studioStore,
    job: () => until(() => hive.studio.jobs(project.id)[0], "a Studio job"),
    async go() { await orch.handleMessage(thread.id, "go"); return h.job(); },
    async finish(status = "ready") { const j = await h.job(); await hive.studio.whenDone(j.id); const now = hive.studio.job(j.id); assert.equal(now.status, status, now.reason || ""); return now; },
    tasks: (tier = 3) => h.rows().listTasks(hive.studio.jobs(project.id)[0].id).filter((t) => t.tier === tier),
    of: (kind) => runners.log.filter((r) => r.kind === kind),
    active: () => hive.studio.summary(project.id).activeJob,
    show: (rel, ref) => git(dir, "show", `${ref}:${rel}`),
    branches: async () => (await git(dir, "branch", "--list", "hmd/*", "--format=%(refname:short)")).split("\n").filter(Boolean),
  };
  return h;
}
/** Everyone waits here until `n` are inside at once. */
function barrier(n) { let inside = 0; let peak = 0; return { get peak() { return peak; }, async meet() { inside++; peak = Math.max(peak, inside); await until(() => peak >= n, `${n} at the same time (peak ${peak})`, 45_000); inside--; } }; }

// ==================================================================================================== pure parts
describe("v2.7.2 pure parts", () => {
  const waits = (...tasks) => taskWaits(tasks.map((t, i) => ({ id: `t${i}`, name: `T${i}`, needs: [], files: [], ...t })));
  test("taskWaits: needs, shared files, read-only tasks, unknown names and old plans", () => {
    assert.deepEqual(waits({}, {}, {}).map((w) => [w.needs, w.after]), [[[], []], [[], []], [[], []]], "independent");
    assert.deepEqual(waits({ needs: ["t1"] }, {})[0].needs, ["t1"], "a later task, any case");
    assert.deepEqual(waits({ name: "Fix" }, { name: "Fix" }, { needs: ["Fix"] })[2].needs, ["t1"], "the nearest earlier one of that name");
    assert.deepEqual(waits({ files: ["ui/a"] }, { files: ["ui\\a/b.txt"] }, { files: ["ui/ab"] }).map((w) => w.after), [[], ["t0"], []]);
    assert.deepEqual(waits({ files: ["ui/a.txt"] }, { files: ["ui/*.txt"] }, { files: ["**"] }).map((w) => w.after), [[], ["t0"], ["t0", "t1"]], "a pattern counts as its folder");
    assert.deepEqual(waits({}, { readOnly: true }, { readOnly: true }, { readOnly: true, needs: ["T0"] }).map((w) => w.after), [[], ["t0"], ["t0"], []]);
    const odd = waits({}, {}, { needs: ["nobody"] })[2]; assert.deepEqual(odd.unknown, ["nobody"]); assert.deepEqual(odd.after, ["t0", "t1"], "never a guess: list order");
    assert.deepEqual(waits({ needs: undefined }, { needs: undefined })[1].after, ["t0"], "a job planned by v2.7.1 keeps its order");
    assert.deepEqual(waits({ needs: ["T0"] })[0], { needs: [], after: [], unknown: [], circular: [] }, "a task never waits for itself");
  });
  test("a Lead may name needs and files", () => {
    const [t] = parseLeadReply(json("DEPT_DISPATCH", { tasks: [{ name: "B", task: "x", needs: ["A"], files: ["ui/b.txt"] }] })).tasks;
    assert.deepEqual([t.needs, t.files], [["A"], ["ui/b.txt"]]);
  });
  test("RESOURCE_EXHAUSTED is a quota failure in any case; the reset time is read from the error", () => {
    for (const error of ["RESOURCE_EXHAUSTED", "rpc error: code = resource_exhausted desc = x", "Resource has been exhausted (e.g. check quota)."]) assert.equal(classifyWorkerFailure({ ok: false, error }), "quota", error);
    assert.equal(classifyWorkerFailure({ ok: true, text: "RESOURCE_EXHAUSTED" }), null); assert.equal(classifyWorkerFailure({ ok: false, error: "resource exhausted_files.txt missing" }), "error");
    assert.equal(quotaCooldownMs(QUOTA), (30 * 60 + 44) * 1000); assert.equal(quotaCooldownMs({ error: "429 rate limit, try again in 5 minutes" }), 300_000);
    assert.equal(quotaCooldownMs({ error: "quota exceeded" }), 900_000); assert.equal(quotaCooldownMs({ error: "429" }), 120_000);
    assert.equal(quotaCooldownMs({ error: "quota reached, resets in 900 h" }), 86_400_000, "never believed beyond a day");
    assert.equal(quotaCooldownMs({ rateLimits: [{ status: "rejected", resetsAt: 2_000 }] }, 1_400_000), 600_000);
  });
  test("pickLead never returns or suggests an excluded seat, not even a pinned one", () => {
    const st = stateWith(); const pick = (exclude, dept = {}) => pickLead(st, { queenProviderId: "fable", exclude, dept });
    assert.equal(pick([]).providerId, "codex", "another pool than the Queen's"); assert.equal(pick(["codex"]).providerId, "claude");
    const pinned = pick(["codex"], { modelPin: { providerId: "codex", model: "", effort: null } }); assert.equal(pinned.providerId, "claude"); assert.match(pinned.skippedNote, /pinned Lead codex was skipped: out of quota/);
    const none = pick(["claude", "codex", "gemini"]); assert.equal(none.ok, false); assert.equal(none.suggestedProviderId, null);
  });
});

describe("v2.7.2 launch limit", () => {
  test("Studio scales with its departments between 24 and 240; the ceiling and the reservation rules hold", () => {
    assert.deepEqual([0, 1, 2, 9, 15, 40, -3, NaN].map((n) => CYCLE.studioLaunchLimit(n)), [24, 24, 32, 144, 240, 240, 24, 24]);
    assert.equal(CYCLE.studioLaunchLimit(1, 144), 144, "a stored limit is never lowered"); assert.equal(CYCLE.studioLaunchLimit(1, 9999), 240);
    const b = CYCLE.createStudioBudget({ departments: 9 }); assert.equal(CYCLE.raiseStudioBudget(b, 2), 144); assert.equal(CYCLE.raiseStudioBudget(b, 10), 160);
    b.maxLaunches = 100_000; b.used = 239;
    assert.equal(CYCLE.reserveAttempt({ jobBudget: b, estimatedCalls: 2 }).ok, false, "a tampered limit still meets the ceiling");
    const { reservation: r } = CYCLE.reserveAttempt({ jobBudget: b, estimatedCalls: 1 }); r.charge(); assert.throws(() => r.charge(), /launch limit/); assert.equal(b.used, 240);
    assert.throws(() => CYCLE.createStudioBudget({ used: -1 }), TypeError);
  });
  test("Honey Climb and Ever-Buzz stay at 24, and no plain budget can claim the Studio ceiling", () => {
    assert.equal(CYCLE.CYCLE_CEILINGS.STUDIO_MAX_LAUNCHES, 24); assert.equal(CYCLE.createJobBudget({ maxLaunches: 240 }).maxLaunches, 24);
    const copy = { ...CYCLE.createStudioBudget({ departments: 9 }), used: 24 }; assert.equal(CYCLE.reserveAttempt({ jobBudget: copy, estimatedCalls: 1 }).ok, false);
    assert.throws(() => CYCLE.raiseStudioBudget(CYCLE.createJobBudget(), 9), TypeError);
    const goal = "Finish every open step of the release plan"; const stopCondition = { type: "command", check: { cmd: "node", args: ["done.mjs"] } };
    assert.equal(validateEverBuzzSpec({ goal, stopCondition, limits: { maxLaunches: 24 } }).ok, true); assert.equal(validateEverBuzzSpec({ goal, stopCondition, limits: { maxLaunches: 25 } }).ok, false);
    const climb = validateClimbSpec({ goal, kind: "numeric", limits: { maxLaunches: 25 } }); assert.equal(climb.ok, false); assert.match(JSON.stringify(climb.errors || climb), /maxLaunches/);
  });
  test("the texts show the real limits", () => {
    assert.equal(LAUNCH_LIMIT_TEXT, `${CYCLE.STUDIO_LAUNCHES_PER_DEPT} AI launches per department, ${CYCLE.STUDIO_MIN_LAUNCHES} to ${CYCLE.STUDIO_MAX_LAUNCHES_CEILING} per job`);
    const html = studioSetupHtml({ studio: { enabled: true }, departments: [], presets: {}, addons: [] }); assert.ok(html.includes(LAUNCH_LIMIT_TEXT)); assert.doesNotMatch(html, /24 AI launches per job/);
    assert.match(macroHtml({ departments: [], job: { id: "j", status: "working", launchesUsed: 7, launchesMax: 144 } }), /7\/144 launches used/);
    assert.match(macroHtml({ departments: [], job: { id: "j", status: "working", launchesUsed: 7 } }), />7 launches used/, "no made-up limit");
  });
});

describe("v2.7.2 QUEUED (N)", () => {
  const departments = [{ id: "d1", name: "Combat & Gear", icon: "⚔️", status: "working", owns: [] }, { id: "d2", name: "UI", icon: "🎨", status: "idle", owns: [] }];
  const studio = (o = {}) => ({ enabled: true, departments, activeJob: { id: "j", status: "working", queuedTotal: 3, queuedTasks: [{ id: "t1", deptId: "d1", kind: "task", name: "Parry", title: 'Add "parry" & <b' }, { id: "t2", deptId: "d1", kind: "task", name: null, title: "Second" }, { id: "d2t", deptId: "d2", kind: "department", name: null, title: "Do the HUD" }], ...o } });
  const count = (html) => Number(/data-sec-h="queued">[^<]*<span class="bz-n">\((\d+)\)/.exec(html)[1]);
  test("waiting tasks are listed with department, icon and title, and counted in the header and the strip", () => {
    const html = beesHtml([], { studio: studio() }); assert.equal(count(html), 3); assert.match(html, /data-st="queued"><b>3<\/b>/);
    assert.match(html, /data-studio-task="t1" data-dept-open="d1"[\s\S]*?⚔️[\s\S]*?Combat &amp; Gear[\s\S]*?Parry: Add &quot;parry&quot; &amp; &lt;b/); assert.match(html, /Waiting for another department/); assert.doesNotMatch(html, /No bees queued/);
    assert.deepEqual([...html.matchAll(/<section class="bz-sec[^"]*" data-sec="(\w+)"/g)].map((m) => m[1]).filter((s) => s !== "departments"), ["queen", "queued", "buzzing", "finished"]);
    assert.doesNotMatch(html.slice(html.indexOf('data-studio-task="t1"'), html.indexOf('data-studio-task="t2"')), /data-cancel|data-id=/, "nothing to cancel: no bee exists yet");
  });
  test("a task that has a queued or buzzing bee is not listed twice; a finished try is", () => {
    const bee = (status, o = {}) => ({ id: `w_${status}`, providerId: "codex", status, studioTaskId: "t1", queuedAt: 1, startedAt: 1, ...o });
    assert.equal(count(beesHtml([bee("queued")], { studio: studio() })), 3, "one bee + two tasks"); assert.equal(count(beesHtml([bee("working")], { studio: studio() })), 2);
    assert.equal(count(beesHtml([bee("failed")], { studio: studio() })), 3); assert.equal(studioQueue(studio(), [bee("working")]).items.some((t) => t.id === "t1"), false);
  });
  test("a long queue keeps its real total; Studio off adds nothing", () => {
    const html = beesHtml([], { studio: studio({ queuedTotal: 50 }) }); assert.equal(count(html), 50); assert.match(html, /\+47 more waiting/);
    assert.equal(beesHtml([], { studio: { ...studio(), enabled: false } }), beesHtml([], {}));
  });
});

// ==================================================================================================== real jobs
describe("v2.7.2 parallel jobs", { concurrency: 4 }, () => {
  const NINE = ["UI", "Core", "Art", "Audio", "Maps", "Items", "Quests", "Save", "Net"];
  test("Full Tilt plans all nine departments at once; the job may use 144 launches", async () => {
    const b = barrier(9);
    const h = await makeHive({ depts: NINE, slots: 9, run: script({ to: NINE, over: { plan: async (o, r) => { await b.meet(); return json("DEPT_REPORT", { status: "done", summary: `${r.dept} has nothing to change` }); } } }) });
    await h.go(); const job = await h.finish(); assert.equal(b.peak, 9); assert.equal(job.launchesMax, 144); assert.equal(job.launchesUsed, 9);
  });
  test("the slot pool is the only limit: nine departments never run more bees than there are slots", async () => {
    let on = 0; let peak = 0;
    const h = await makeHive({ depts: NINE, slots: 4, run: script({ to: NINE, over: { plan: async (o, r) => { peak = Math.max(peak, ++on); await new Promise((x) => setTimeout(x, 40)); on--; return json("DEPT_REPORT", { status: "done", summary: r.dept }); } } }) });
    await h.go(); await h.finish(); assert.equal(peak, 4);
  });
  test("independent tasks of one department overlap; `needs` waits and sees the merged result; shared files stay in order", async () => {
    const b = barrier(2); const seen = {}; const order = [];
    const h = await makeHive({ run: script({ plans: { UI: [T("Both", { needs: ["Left", "Right"] }), T("Left", { files: ["ui/left.txt"] }), T("Right", { files: ["ui/Right.txt"] }), T("Again", { files: ["ui/left.txt"] })] }, worker: async (o, r) => {
      order.push(r.task); if (["Left", "Right"].includes(r.task)) await b.meet();
      if (r.task === "Both") seen.both = [has(o.cwd, "ui/Left.txt"), has(o.cwd, "ui/Right.txt")];
      if (r.task === "Again") seen.again = has(o.cwd, "ui/Left.txt");
    } }) });
    await h.go(); const job = await h.finish(); assert.equal(b.peak, 2); assert.deepEqual(seen, { both: [true, true], again: true }); assert.deepEqual(order.slice(0, 2).sort(), ["Left", "Right"]);
    assert.equal(job.pollenDone, 4); assert.equal(new Set(h.of("worker").map((r) => r.o.cwd)).size, 4, "every writer had its own folder"); assert.match(h.of("plan")[0].o.prompt, /run at the same time[\s\S]*"needs": \["<task name>"\]/);
    assert.deepEqual(await h.branches(), [job.integrationRef], "merged worktrees are gone");
  });
  test("a conflict with a sibling is redone on top of its work: nothing is lost and no attempt is used up", async () => {
    const b = barrier(2); const line = { A: 0, B: 1 }; const tries = { A: 0, B: 0 };
    const h = await makeHive({ run: script({ plans: { UI: [T("A", { effort: "medium" }), T("B", { effort: "medium" })] }, worker: async (o, r) => {
      if (++tries[r.task] === 1) await b.meet();
      const f = path.join(o.cwd, "ui/view.txt"); const l = fs.readFileSync(f, "utf8").split("\n"); l[line[r.task]] += ` ${r.task}`; fs.writeFileSync(f, l.join("\n")); return "done";
    } }) });
    await h.go(); const job = await h.finish(); assert.equal(await h.show("ui/view.txt", job.integrationRef), "one A\ntwo B\nthree");
    assert.equal(tries.A + tries.B, 3); const again = h.of("worker")[2]; assert.match(again.o.prompt, /Once more: what happened before\nConflicts with work that was integrated meanwhile: ui\/view\.txt[\s\S]*git show [0-9a-f]{40}/); assert.equal(again.o.effort, "medium");
    assert.deepEqual(h.tasks().map((t) => [t.status, t.attempt]), [["done", 1], ["done", 1]]);
  });
  test("a conflict that never ends is bounded, fails loudly and keeps the edits", async () => {
    let n = 0; let h;
    h = await makeHive({ run: script({ worker: async (o) => { n++; write(o.cwd, "ui/view.txt", `mine ${n}\n`); const it = h.rows().getJob((await h.job()).id).spent.integration; write(it.path, "ui/view.txt", `theirs ${n}\n`); await git(it.path, "commit", "-qam", "sibling"); return "done"; } }) });
    await h.go(); const job = await h.finish(); const [t] = h.tasks(); assert.equal(n, 3 + STUDIO_CONFLICT_RETRIES); assert.equal(t.status, "failed"); assert.match(t.summary, /Conflicts/);
    assert.equal(await h.show("ui/view.txt", job.integrationRef), `theirs ${n}`, "never clobbered"); const kept = (await h.branches()).filter((x) => x !== job.integrationRef); assert.equal(kept.length, 1); assert.equal(await h.show("ui/view.txt", kept[0]), `mine ${n}`);
  });
  test("a failed task skips only the ones that need it", async () => {
    const h = await makeHive({ run: script({ plans: { UI: [T("Bad"), T("After", { needs: ["Bad"] }), T("Last", { needs: ["After"] }), T("Free")] }, worker: (o, r) => (r.task === "Bad" ? { ok: false, error: "build failed" } : undefined) }) });
    await h.go(); await h.finish(); assert.deepEqual(h.tasks().map((t) => t.status), ["failed", "skipped", "skipped", "done"]); assert.equal(h.of("worker").filter((r) => r.task === "Bad").length, 3);
  });
  test("tasks that wait for each other still run, one by one", async () => {
    const h = await makeHive({ run: script({ plans: { UI: [T("X", { needs: ["Y"] }), T("Y", { needs: ["X"] })] } }) }); await h.go(); await h.finish(); assert.deepEqual(h.of("worker").map((r) => r.task), ["X", "Y"]);
  });
  for (const [name, o] of [["Normal", { protocol: "normal" }], ["a Checkpointed project in Full Tilt", { workspace: "in_place_checkpointed" }]]) test(`${name}: one writer at a time, in list order`, async () => {
    let on = 0; let peak = 0; const order = [];
    const h = await makeHive({ ...o, run: script({ to: ["UI", "Core"], plans: { UI: [T("U1"), T("U2")], Core: [T("C1"), T("C2")] }, worker: async (w, r) => { order.push(r.task); peak = Math.max(peak, ++on); await new Promise((x) => setTimeout(x, 30)); on--; } }) });
    await h.go(); await h.finish(); assert.equal(peak, 1); assert.ok(order.indexOf("U1") < order.indexOf("U2") && order.indexOf("C1") < order.indexOf("C2")); assert.equal(order.length, 4);
    if (o.protocol) assert.match(h.of("plan")[0].o.prompt, /run one after another in this order/);
  });
});

describe("v2.7.2 quota failover", { concurrency: 4 }, () => {
  test("a worker moves to the next seat at once: no attempt used, no launch charged, the empty seat is not asked again", async () => {
    const h = await makeHive({ run: script({ plans: { UI: [T("A", { effort: "medium" }), T("B", { needs: ["A"] })] }, quota: (r) => r.kind === "worker" && r.provider === "claude" }) });
    // workers start with claude (first in the order), Leads with codex (another pool than the Queen's)
    await h.go(); const job = await h.finish(); assert.deepEqual(h.of("worker").map((r) => r.provider), ["claude", "codex", "codex"]); assert.equal(h.of("worker")[1].o.effort, "medium");
    assert.deepEqual(h.tasks().map((t) => [t.status, t.attempt]), [["done", 1], ["done", 1]]); assert.equal(job.launchesUsed, 4, "plan, two workers, review");
    assert.equal(h.rows().getDepartment(h.ids.UI) && h.studio.summary(h.pid).departments.find((d) => d.id === h.ids.UI).launchesUsed, 4);
  });
  test("a Lead moves on too, also when its seat ran dry while it waited for a slot", async () => {
    const h = await makeHive({ slots: 1, depts: ["UI", "Core", "Art"], run: script({ to: ["UI", "Core", "Art"], quota: (r) => r.provider === "codex" }) });
    await h.go(); const job = await h.finish(); assert.equal(h.of("plan")[0].provider, "codex"); assert.equal(h.runners.log.filter((r) => r.provider === "codex" && ["plan", "worker", "lead_review"].includes(r.kind)).length, 1, "one refusal is enough for every department");
    assert.equal(job.launchesUsed, 9); assert.match(h.of("plan").at(-1).o.prompt, /You are the Lead of the/); assert.equal(job.pollenDone, 3);
  });
  test("a resumed Lead session that answers 'quota' is not started again on the same seat", async () => {
    const h = await makeHive({ run: script({ over: { plan: () => ({ text: json("DEPT_DISPATCH", { tasks: [T("A")] }), sessionId: "11111111-2222-4333-8444-555555555555" }) }, quota: (r) => r.kind === "lead_review" && r.provider === "codex" }) });
    await h.go(); await h.finish(); assert.deepEqual(h.of("lead_review").map((r) => r.provider), ["codex", "claude"]); assert.ok(h.of("lead_review")[0].o.resume, "it was a resumed session");
  });
  test("every seat out: the job parks with a clear reason and costs nothing; Resume tries again; refunds are bounded", async () => {
    let out = true; const h = await makeHive({ router: { priorities: { gemini: "save" } }, run: script({ quota: (r) => out && r.kind === "worker" }) });
    const { id } = await h.go(); const j = await h.finish("parked");
    assert.match(j.reason, /Quota exhausted: claude, codex reached the limit[\s\S]*about 31 min[\s\S]*Resume/); assert.equal(j.launchesUsed, 1, "only the plan"); assert.deepEqual(h.of("worker").map((r) => r.provider), ["claude", "codex"], "SAVE is never touched");
    assert.deepEqual(h.tasks().map((t) => [t.status, t.attempt]), [["paused_on_restart", 0]]);
    h.rows().updateJob(id, { spent: { ...h.rows().getJob(id).spent, quotaRefunds: STUDIO_MAX_QUOTA_REFUNDS } });
    h.studio.resumeJob(id, { userInitiated: true }); await h.studio.whenDone(id); assert.equal(h.studio.job(id).status, "parked"); assert.equal(h.studio.job(id).launchesUsed, 3, "beyond the refund limit a refusal counts like any launch");
    out = false; h.studio.resumeJob(id, { userInitiated: true }); await h.studio.whenDone(id); assert.equal(h.studio.job(id).status, "ready", h.studio.job(id).reason); assert.equal(h.tasks()[0].attempt, 1);
  });
  test("every Lead seat out parks as well", async () => {
    const h = await makeHive({ router: { priorities: { gemini: "save" } }, run: script({ quota: () => true }) }); await h.go(); const j = await h.finish("parked");
    assert.match(j.reason, /Quota exhausted: codex, claude/); assert.equal(j.launchesUsed, 0); assert.deepEqual(h.of("plan").map((r) => r.provider), ["codex", "claude"]);
  });
  test("a pool rests together, a rest ends, and ordinary bees are routed as before", async () => {
    const h = await makeHive({ run: script() }); await h.orch.routerState(); h.orch.noteQuotaExhausted("claude", QUOTA); assert.deepEqual(h.orch.quotaExcluded().sort(), ["claude", "fable"], "one pool"); assert.equal((await h.orch.resolveWorker({ taskType: "code" })).providerId, "claude");
    for (const v of h.orch.quotaCooldowns.values()) v.until = Date.now() - 1; assert.deepEqual(h.orch.quotaExcluded(), []); assert.equal(h.orch.quotaExhaustedReason(), null);
  });
});

describe("v2.7.2 bugs found next to them", { concurrency: 4 }, () => {
  test("the summary lists waiting tasks and departments, never the ones that run, and nothing once the job is over", async () => {
    let open; const gate = new Promise((r) => { open = r; });
    const h = await makeHive({ run: script({ to: ["UI", { dept: "Core", brief: "Core after UI", needs: ["UI"] }], plans: { UI: [T("First"), T("Second", { needs: ["First"] })] }, worker: async (o, r) => { if (r.task === "First") await gate; } }) });
    await h.go(); await until(() => h.of("worker").length === 1, "the first worker");
    const a = h.active(); assert.equal(a.queuedTotal, 2); assert.deepEqual(a.queuedTasks.map((t) => [t.kind, t.deptId, t.title]).sort(), [["department", h.ids.Core, "Core after UI"], ["task", h.ids.UI, "Second"]]);
    const bee = h.store.state.workers.find((w) => w.status === "working" && w.role === "worker"); assert.equal(bee.studioTaskId, h.tasks()[0].id);
    open(); await h.finish(); assert.equal(h.active().queuedTotal, 0);
  });
  test("a resumed job keeps the launch counts of departments that were already finished", async () => {
    let open; const gate = new Promise((r) => { open = r; }); let first = true;
    const h = await makeHive({ run: script({ to: ["UI", { dept: "Core", brief: "later", needs: ["UI"] }], worker: async (o, r) => { if (r.dept === "Core" && first) { first = false; await gate; } } }) });
    const { id } = await h.go(); await until(() => h.of("worker").some((r) => r.dept === "Core"), "Core's worker"); h.store.setProtocol("wind_down"); open(); await h.finish("parked");
    h.store.setProtocol("full_tilt"); h.studio.resumeJob(id, { userInitiated: true }); await h.studio.whenDone(id); assert.equal(h.studio.job(id).status, "ready");
    const used = h.studio.summary(h.pid).departments.map((d) => d.launchesUsed); assert.deepEqual(used, [3, 3]); assert.equal(h.studio.job(id).launchesUsed, 6);
  });
  test("Stop also ends a Lead that waits for a slot, and leaves no open task behind", async () => {
    const h = await makeHive({ slots: 1, run: script({ to: ["UI", "Core"], over: { plan: () => new Promise(() => {}) } }) });
    const other = await (async () => { await h.go(); await until(() => h.of("plan").length === 1 && h.orch.slotWaiters.length === 1, "one Lead running, one waiting"); return h.orch.slotWaiters[0].workerId; })();
    const { id } = await h.job(); await h.studio.stopJob(id, "now"); await h.studio.whenDone(id); assert.equal(h.orch.slotWaiters.length, 0); assert.equal(h.store.getWorker(other).status, "stopped");
    assert.equal(h.studio.job(id).status, "stopped"); assert.deepEqual([...h.tasks(2), ...h.tasks(3)].map((t) => t.status), ["cancelled", "cancelled"]); assert.equal(h.orch.slotsInUse, 0);
  });
  test("Stop after this cycle and Park only wait for the bees that run, not for the queue behind them", async () => {
    const run = async (act, status) => {
      let open; const gate = new Promise((r) => { open = r; }); let first = true;
      const h = await makeHive({ slots: 1, run: script({ to: ["UI", "Core"], worker: async () => { if (first) { first = false; await gate; } } }) });
      const { id } = await h.go(); await until(() => h.of("worker").length === 1 && h.orch.slotWaiters.length === 1 && h.tasks().length === 2, "one bee running, one waiting", 20_000);
      await act(h, id); open(); await h.studio.whenDone(id); assert.equal(h.studio.job(id).status, status); assert.equal(h.of("worker").length, 1); assert.equal(h.of("lead_review").length, 0); return h;
    };
    const [a, b] = await Promise.all([run((h, id) => h.studio.stopJob(id, "after_cycle"), "stopped"), run((h) => h.studio.setConfig({ projectId: h.pid, patch: { enabled: false }, midJobAction: "park" }), "parked")]);
    assert.equal(a.tasks().some((t) => ["queued", "working", "paused_on_restart"].includes(t.status)), false); assert.deepEqual(b.tasks().map((t) => [t.status, t.attempt]).sort(), [["done", 1], ["paused_on_restart", 0]]);
  });
  test("an audit task looks at the job's branch, after the tasks before it, never at the user's checkout", async () => {
    let cwd = null; let saw = null;
    const h = await makeHive({ run: script({ plans: { UI: [T("Write"), T("Check", { taskType: "audit" })] }, worker: (o, r) => { if (r.task !== "Check") return undefined; cwd = o.cwd; saw = has(o.cwd, "ui/Write.txt"); return "looks fine"; } }) });
    await h.go(); const job = await h.finish(); assert.equal(saw, true); assert.equal(path.resolve(cwd), path.resolve(h.rows().getJob(job.id).spent.integration.cwd)); assert.equal(h.of("worker")[1].o.readOnly, true); assert.match(h.of("worker")[1].o.prompt, /Files you may change: none \(read-only task\)/);
  });
  test("a department that crashes is shown as failed, not as working for ever", async () => {
    const h = await makeHive({ run: script({ to: ["UI", "Core"] }) }); const real = h.orch.runLead.bind(h.orch); h.orch.runLead = (o) => (/^UI/.test(o.record.name) ? Promise.reject(new Error("boom")) : real(o));
    await h.go(); await h.finish(); assert.deepEqual(h.tasks(2).map((t) => t.status), ["failed", "done"]); assert.equal(h.studio.summary(h.pid).departments[0].status, "failed");
  });
  test("a long wait for a free slot does not use up the time a bee may wait for the hardware guard", async () => {
    let refuse = 2; let open; const gate = new Promise((r) => { open = r; }); let n = 0;
    const h = await makeHive({ slots: 1, orchOptions: { guardRetryMs: 5, guardMaxWaitMs: 400, checkGuards: async () => (n > 0 && refuse-- > 0 ? { ok: false, guard: "ram", reason: "RAM is low" } : { ok: true }) }, run: script({ to: ["UI", "Core"], over: { plan: async () => { if (++n === 1) await gate; return json("DEPT_REPORT", { status: "done", summary: "nothing" }); } } }) });
    await h.go(); await until(() => h.orch.slotWaiters.length === 1, "a waiting Lead"); await new Promise((r) => setTimeout(r, 600)); open(); await h.finish(); assert.equal(n, 2); assert.deepEqual(h.tasks(2).map((t) => t.status), ["done", "done"]);
  });
});

// ==================================================================================================== council fixes
describe("v2.7.2 council: time limit", { concurrency: 4 }, () => {
  test("a Studio job gets 30 minutes per department, 120 to 720; only a Studio job can grow, climbs stay at 120", () => {
    assert.deepEqual([0, 1, 4, 9, 24, 30, -3, NaN].map((n) => CYCLE.studioMinuteLimit(n)), [120, 120, 120, 270, 720, 720, 120, 120]);
    assert.equal(CYCLE.studioMinuteLimit(1, 270), 270, "a stored limit is never lowered"); assert.equal(CYCLE.studioMinuteLimit(1, 99_999), 720);
    let t = 1_000; const reg = CYCLE.createJobRegistry({ now: () => t, stopRun: async () => ({ confirmed: true }) });
    assert.equal(CYCLE.CYCLE_CEILINGS.CLIMB_MAX_MINUTES, 120); assert.throws(() => reg.register({ kind: "honey_climb", maxMinutes: 121 }), RangeError); assert.throws(() => reg.register({ kind: "studio", maxMinutes: 721 }), RangeError);
    reg.register({ id: "s", kind: "studio", maxMinutes: 120 }); assert.equal(reg.raiseMinutes("s", 270).deadlineAt, 1_000 + 270 * 60_000); assert.equal(reg.raiseMinutes("s", 60).maxMinutes, 270, "never shorter"); assert.equal(reg.raiseMinutes("s", 9_999).maxMinutes, 720);
    t += 200 * 60_000; assert.equal(reg.deadlinePassed("s"), false);
    reg.register({ id: "c", kind: "honey_climb", maxMinutes: 60 }); assert.throws(() => reg.raiseMinutes("c", 120), /Studio/); assert.equal(reg.get("c").maxMinutes, 60);
    reg.restore([{ id: "old", kind: "honey_climb", startedAt: t, maxMinutes: 720, status: "parked" }]); assert.equal(reg.get("old").maxMinutes, 120);
  });
  test("nine departments may run 270 minutes; a job parked with the old 120 gets the new limit on Resume", async () => {
    const NINE = ["UI", "Core", "Art", "Audio", "Maps", "Items", "Quests", "Save", "Net"]; let open; const gate = new Promise((r) => { open = r; });
    const h = await makeHive({ depts: NINE, slots: 2, run: script({ to: NINE, over: { plan: async (o, r) => { await gate; return json("DEPT_REPORT", { status: "done", summary: r.dept }); } } }) });
    const { id } = await h.go(); await until(() => h.of("plan").length === 2, "two Leads"); assert.equal(h.hive.registry.get(id).maxMinutes, 270); assert.equal(h.rows().getJob(id).limits.maxMinutes, 270);
    h.store.setProtocol("wind_down"); open(); await h.finish("parked"); h.store.setProtocol("full_tilt");
    const job = h.rows().getJob(id); h.rows().updateJob(id, { limits: { ...job.limits, maxMinutes: 120 }, spent: { ...job.spent, activeMs: 150 * 60_000 } });
    h.studio.resumeJob(id, { userInitiated: true }); assert.equal(h.hive.registry.get(id).maxMinutes, 270); await h.studio.whenDone(id); assert.equal(h.studio.job(id).status, "ready", h.studio.job(id).reason); assert.equal(h.rows().getJob(id).limits.maxMinutes, 270);
  });
  test("a job whose whole time is used up is closed completely: no open task, no held branch, Start Work is told", async () => {
    const h = await makeHive({ router: { priorities: { gemini: "save" } }, run: script({ quota: (r) => r.kind === "worker" }) }); const { id } = await h.go(); await h.finish("parked");
    const job = h.rows().getJob(id); const owner = job.spent.integration.ownerId; assert.equal(h.worktrees.isHeld(owner), true); h.rows().updateJob(id, { spent: { ...job.spent, activeMs: 721 * 60_000 } });
    const told = []; h.orch.stopPlanRunFor = (tid) => told.push(tid);
    assert.throws(() => h.studio.resumeJob(id, { userInitiated: true }), (e) => e.status === 409 && /time limit/.test(e.message));
    assert.equal(h.studio.job(id).status, "stopped"); assert.deepEqual([...h.tasks(2), ...h.tasks(3)].map((t) => t.status), ["cancelled", "cancelled"]); assert.equal(h.worktrees.isHeld(owner), false); assert.deepEqual(told, [h.tid]);
  });
});

describe("v2.7.2 council: quota text", () => {
  test("only what the CLI itself reports counts as quota, never a bee that writes about rate limits", () => {
    const prose = "I added handling for HTTP 429 and the rate limit, RESOURCE_EXHAUSTED included.";
    assert.equal(classifyWorkerFailure({ ok: false, stalled: true, error: "stalled: no output for 360s", text: prose }), "stall"); assert.equal(classifyWorkerFailure({ ok: false, stalled: true, text: prose }), "stall");
    assert.equal(classifyWorkerFailure({ ok: false, error: "build failed", text: prose }), "error"); assert.equal(classifyWorkerFailure({ ok: false, text: prose, steps: [{ type: "error", text: "the sandbox was closed" }] }), "error");
    assert.equal(classifyWorkerFailure({ ok: false, stalled: true, error: "stalled: no output for 360s", stderr: "429 Too Many Requests, retrying" }), "quota", "the CLI said so on stderr");
    assert.equal(classifyWorkerFailure({ ok: false, error: null, text: "Claude usage limit reached" }), "quota", "an error answer without any other error text");
    const codex = { ok: false, error: null, text: "Looking at the files.", steps: [{ type: "error", text: "You've hit your usage limit. Try again in 2 hours 5 minutes." }] }; assert.equal(classifyWorkerFailure(codex), "quota", "Codex reports it as an event"); assert.equal(quotaCooldownMs(codex), 125 * 60_000);
  });
  test("the reset time is read with its real unit", () => {
    const ms = (error) => quotaCooldownMs({ error });
    assert.equal(ms("429 retry in 500 milliseconds"), 30_000); assert.equal(ms("429 retry in 1500ms"), 30_000); assert.equal(ms("429 try again in 90 secs"), 90_000); assert.equal(ms("quota reached, resets in 1 hour and 5 mins"), 65 * 60_000); assert.equal(ms("resets in 2d 3h"), 86_400_000);
    assert.equal(ms("HTTP 429\nRetry-After: 3600\nServer: x"), 3_600_000); assert.equal(ms('429 {"retry-after":"600"}'), 600_000); assert.equal(ms("429 Retry-After: 90s"), 90_000); assert.equal(ms("429 retry_after=45"), 45_000); assert.equal(ms("429, retry after 5 months"), 120_000, "an unknown unit is never guessed");
  });
  test("a run that never started is not a broken session", () => { assert.equal(looksLikeResumeFailure({ ok: false, blocked: true, text: "", error: "this seat ran out of quota while the bee waited" }), false); });
});

describe("v2.7.2 council: order of work", { concurrency: 4 }, () => {
  const waits = (...tasks) => taskWaits(tasks.map((t, i) => ({ id: `t${i}`, name: `T${i}`, needs: [], files: [], ...t })));
  test("`needs` always wins over list order, and what is left never runs in a circle", () => {
    const both = waits({ needs: ["T1"], files: ["world.js"] }, { files: ["world.js"] }); assert.deepEqual(both.map((w) => [w.needs, w.after]), [[["t1"], []], [[], []]]);
    assert.deepEqual(waits({ needs: ["T2"], files: ["a.js"] }, { files: ["a.js"] }, { needs: ["T1"] }).map((w) => w.after), [[], [], []], "also through a third task");
    assert.deepEqual(waits({ needs: ["T1"] }, { readOnly: true }).map((w) => w.after), [[], []], "an audit that a writer needs");
    const ring = waits({ needs: ["T1"] }, { needs: ["T2"] }, { needs: ["T1"] }); assert.deepEqual(ring.map((w) => w.needs), [["t1"], [], ["t1"]], "only the one need that closes the circle is dropped"); assert.deepEqual(ring[1].circular, ["T2"]);
  });
  test("a pattern with ./ in front covers its folder, and the whole project covers everything", () => {
    for (const p of ["./*.js", "*.js", ".\\*.js", "./", ".", "././**"]) assert.deepEqual(waits({ files: ["core/a.js"] }, { files: [p] })[1].after, ["t0"], p);
    assert.deepEqual(waits({ files: ["core/a.js"] }, { files: ["./ui/*.js"] })[1].after, []); assert.deepEqual(waits({ files: ["ui/a.js"] }, { files: ["./ui/*.js"] })[1].after, ["t0"]);
  });
  test("a task runs after the one it needs even when both touch one file; a circle never drags others along", async () => {
    const h = await makeHive({ run: script({ to: ["UI", "Core"], plans: { UI: [T("Use", { needs: ["Make"], files: ["ui/world.js"] }), T("Make", { files: ["ui/world.js"] })], Core: [T("Z", { needs: ["X"] }), T("X", { needs: ["Y"] }), T("Y", { needs: ["X"] })] } }) });
    await h.go(); await h.finish(); const ran = (d) => h.of("worker").filter((r) => r.dept === d).map((r) => r.task); assert.deepEqual(ran("UI"), ["Make", "Use"]); assert.equal(ran("Core")[0], "X"); assert.deepEqual(ran("Core").sort(), ["X", "Y", "Z"]);
  });
  for (const protocol of ["full_tilt", "normal"]) test(`a failed department takes everything behind it along, in any order (${protocol})`, async () => {
    const h = await makeHive({ protocol, depts: ["UI", "Core", "Art"], run: script({ to: [{ dept: "UI", brief: "a", needs: ["Core"] }, { dept: "Core", brief: "b", needs: ["Art"] }, { dept: "Art", brief: "c" }], over: { plan: (o, r) => (r.dept === "Art" ? { ok: false, error: "boom" } : undefined) } }) });
    await h.go(); await h.finish("failed"); assert.deepEqual(h.of("plan").map((r) => r.dept), ["Art"]); assert.deepEqual(h.tasks(2).map((t) => t.status), ["skipped", "skipped", "failed"]);
  });
  test("a department's `needs` wins over overlapping folders, and one with nothing to change counts as finished", async () => {
    const h = await makeHive({ depts: ["UI", "Core"], run: script({ to: [{ dept: "UI", brief: "a", needs: ["Core"] }, { dept: "Sub", brief: "b" }, { dept: "Core", brief: "c", needs: ["Sub"] }], over: { plan: (o, r) => json("DEPT_REPORT", { status: "done", summary: r.dept }) } }) });
    h.studio.createDept({ projectId: h.pid, name: "Sub", owns: ["ui/sub"], icon: "🎨" }); await h.go(); await h.finish(); assert.deepEqual(h.of("plan").map((r) => r.dept), ["Sub", "Core", "UI"]);
  });
});

describe("v2.7.2 council: hand-over between seats", { concurrency: 4 }, () => {
  for (const [what, first] of [["runs out of quota", QUOTA], ["fails", { ok: false, error: "build failed" }]]) test(`Checkpointed: a bee that ${what} partway hides nothing from the check, from Undo or from the next bee`, async () => {
    let n = 0; let stolen = null;
    const h = await makeHive({ workspace: "in_place_checkpointed", depts: ["UI"], run: script({ plans: { UI: [T("A")] }, worker: (o) => {
      if (++n === 1) { write(o.cwd, "ui/half.txt", "half\n"); write(o.cwd, "ui/view.txt", "changed\n"); write(o.cwd, "ui/sub/foreign.txt", "not mine\n"); return first; }
      stolen = has(o.cwd, "ui/sub/foreign.txt"); write(o.cwd, "ui/rest.txt", "rest\n"); return "done";
    } }) });
    h.studio.createDept({ projectId: h.pid, name: "Sub", owns: ["ui/sub"], icon: "🎨" }); await h.go(); await h.finish(); assert.equal(n, 2); assert.equal(stolen, false, "the foreign edit was put back before the next bee started"); assert.equal(has(h.dir, "ui/sub/foreign.txt"), false);
    assert.match(h.of("worker")[1].o.prompt, /left changes in: ui\/half\.txt, ui\/view\.txt/); const [t] = h.tasks(); assert.equal(t.status, "done");
    assert.deepEqual((await h.studio.snapshotDiff(t.snapshotId)).changedInOwns.map((c) => c.relPath).sort(), ["ui/half.txt", "ui/rest.txt", "ui/view.txt"]); assert.equal(h.rows().listSnapshots(h.pid).length, 2, "one for the job, one for the task");
  });
  test("an empty seat is known before any waiting bee wakes up", async () => {
    const known = []; let h;
    h = await makeHive({ slots: 2, orchOptions: { guardRetryMs: 60_000, checkGuards: async () => (h.of("plan").length === 1 && !known.length ? { ok: false, guard: "ram", reason: "RAM is low" } : { ok: true }) }, run: script({ to: ["UI", "Core"], over: { plan: async (o, r) => { if (r.provider !== "codex") return undefined; await until(() => h.orch.guardWaiters.size === 1, "a waiting Lead"); return QUOTA; } } }) });
    const real = h.orch.wakeGuardWaiters.bind(h.orch); h.orch.wakeGuardWaiters = () => { if (h.orch.guardWaiters.size) known.push(h.orch.quotaExcluded().includes("codex")); real(); };
    await h.go(); await h.finish(); assert.equal(known[0], true); assert.equal(h.of("plan").filter((r) => r.provider === "codex").length, 1);
  });
  test("a Lead turned away while it waits keeps its session and is not started a second time", async () => {
    const h = await makeHive({ run: script({ over: { plan: () => ({ text: "ok", sessionId: "11111111-2222-4333-8444-555555555555" }) } }) }); const pick = pickLead(await h.orch.routerState(), { queenProviderId: "fable" }); assert.equal(pick.providerId, "codex");
    const text = "go"; const directive = { id: "d", text, sha256: createHash("sha256").update(text).digest("hex") };
    const go = (workerId) => h.orch.runLead({ threadId: h.tid, project: h.store.getProject(h.pid), pick, cwd: h.dir, sessionKey: "j", workerId, directive, buildPrompt: () => `${directiveBlock(directive)}\n## Now: plan the work` });
    assert.equal((await go("lead_a")).ok, true); const sid = h.store.cliSessionFor(h.tid, "codex"); assert.ok(sid); h.orch.noteQuotaExhausted("codex", QUOTA);
    const r = await go("lead_b"); assert.equal(r.blocked, true); assert.equal(r.failureKind, "quota"); assert.equal(h.store.cliSessionFor(h.tid, "codex"), sid); assert.equal(h.store.getWorker("lead_b_2") ?? null, null); assert.equal(h.runners.log.length, 1);
  });
  test("a seat whose rest is over is used again by the same task and by the same Lead turn", async () => {
    const over = (h, id) => { for (const [k, v] of h.orch.quotaCooldowns) if (k.endsWith(id)) v.until = Date.now() - 1; }; const seen = { plan: 0, worker: 0 }; let h;
    h = await makeHive({ router: { priorities: { gemini: "save" } }, run: script({ quota: (r) => { if (!(r.kind in seen)) return false; const n = ++seen[r.kind]; if (n === 2) over(h, r.kind === "plan" ? "codex" : "claude"); if (n === 3) h.orch.clearQuotaCooldowns(); return n < 3; } }) });
    await h.go(); await h.finish(); assert.deepEqual(h.of("plan").map((r) => r.provider), ["codex", "claude", "codex"]); assert.deepEqual(h.of("worker").map((r) => r.provider), ["claude", "codex", "claude"]);
  });
  test("a Lead that pauses the job also ends the bees that still wait for a slot", async () => {
    let open; const gate = new Promise((r) => { open = r; }); let coreDone; const core = new Promise((r) => { coreDone = r; }); let h;
    h = await makeHive({ slots: 3, depts: ["Core", "UI", "Art"], run: script({ to: ["Core", "UI", "Art"], plans: { UI: [T("U1"), T("U2")], Art: [T("R1"), T("R2")] }, over: { plan: async (o, r) => { if (r.dept !== "Core") await until(() => h.of("worker").some((w) => w.dept === "Core"), "Core's worker"); return undefined; } }, worker: async (o, r) => { await (r.dept === "Core" ? core : gate); } }) });
    const real = h.orch.runLead.bind(h.orch); h.orch.runLead = (o) => (/^Core/.test(o.record.name) && /Review/.test(o.task) ? Promise.resolve({ ok: false, held: true, error: "held for a test", text: "" }) : real(o));
    await h.go(); await until(() => h.of("worker").length === 3 && h.orch.slotWaiters.length === 2, "three bees running, two waiting"); coreDone(); await until(() => h.orch.slotWaiters.length === 0, "the waiting bees to end", 15_000);
    const ran = h.of("worker").length; open(); await h.finish("parked"); assert.equal(h.of("worker").length, ran, "nothing started after the pause"); assert.equal(h.tasks().some((t) => ["queued", "working"].includes(t.status)), false);
  });
  test("a file that a read-only bee left in the job's branch folder costs no writer an attempt", async () => {
    let n = 0; let h; h = await makeHive({ run: script({ worker: async (o) => { n++; write(o.cwd, "ui/new.txt", "new\n"); write(h.rows().getJob((await h.job()).id).spent.integration.path, `coverage/report-${n}.txt`, "x\n"); return "done"; } }) });
    await h.go(); const job = await h.finish(); assert.equal(n, 1); assert.deepEqual(h.tasks().map((t) => [t.status, t.attempt]), [["done", 1]]); assert.equal(await h.show("ui/new.txt", job.integrationRef), "new");
  });
});
