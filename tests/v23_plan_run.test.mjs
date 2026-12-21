// v2.3 WRK-12 whole-plan Start Work. A real server on a temp dataDir with a scripted fake Queen that ticks planned.md
// like real work would. Proves the ONE entry point (POST /api/planned/start-run, shared with the Start Work timer)
// and the turn-exit auto-advance with every safety gate:
//  1. auto-advance Wave 1 -> Wave 2 -> Wave 3 -> one completion message
//  2. waits on a pending plan approval / question / permission card (never auto-approves)
//  3. stops on an error turn
//  4. stops after 2 consecutive zero-progress passes on one wave
//  5. stops after 3 attempts on one wave
//  6. Wind Down pauses (armed) and Start resumes; End Now clears the run
//  7. an app restart loads a "running" run as "paused_on_restart" and spawns zero bees
//  8. a quota pause holds the run and resumeQuotaPaused() continues through the rest of the plan
// Every test uses throwaway temp folders (never the real app data).
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startServer } from "../server/index.mjs";
import { StateStore, PLAN_RUN_ARMED, normalizePlanRuns } from "../server/state_store.mjs";
import * as realRunners from "../server/runners.mjs";
import { planRunPrompt, PLAN_RUN_MAX_ATTEMPTS, PLAN_RUN_MAX_ZERO_PASSES } from "../server/orchestrator.mjs";
import { rmDirRetry } from "../scripts/boot_probe.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TOKEN = "plan-run-test-token";
const PROVIDERS = Object.fromEntries(["codex", "fable"].map((id) => [id, { id, available: true, tier: "flagship", defaultPrio: "burn",
  queenOnly: id === "fable", capabilities: id === "fable" ? ["queen", "review"] : ["code"] }]));
const NO_DISPATCH = "REPLY_TO_USER:\nWorked through the wave.\n\nDISPATCH_PLAN:\n```json\n[]\n```";
const DISPATCH = 'REPLY_TO_USER:\nStarting the wave.\n\nDISPATCH_PLAN:\n```json\n[{"task":"Build the thing","taskType":"fix","provider":"codex"}]\n```';
const THREE_WAVES = "# Plan\n\n## Wave 1 — Setup\n- [ ] Repo\n- [ ] CI\n\n## Wave 2 — Build\n- [ ] Feature\n\n## Wave 3 — Ship\n- [ ] Notes\n- [ ] Tag\n";
const START_RE = /^Start Work \(whole plan\): /;

async function waitUntil(fn, ms = 8000, step = 20) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timeout after ${ms} ms`);
    await sleep(step);
  }
}

/** Tick up to `count` unchecked items of the first wave that still has one. */
function tickOpen(file, count = Infinity) {
  const lines = fs.readFileSync(file, "utf8").split("\n");
  let section = -1; let target = -1; let left = count;
  for (let i = 0; i < lines.length; i++) {
    if (/^#{1,6}\s/.test(lines[i])) { section = i; if (target >= 0 && target !== section) break; continue; }
    if (/^\s*-\s+\[ \]\s/.test(lines[i]) && section >= 0 && (target < 0 || target === section) && left > 0) {
      target = section; lines[i] = lines[i].replace("[ ]", "[x]"); left--;
    }
  }
  fs.writeFileSync(file, lines.join("\n"));
}

/** A real server with a scripted fake Queen: queen({ n, prompt }) -> text | { ok: false, error } | Promise of either. */
async function boot(root, { queen = () => NO_DISPATCH } = {}) {
  const runs = [];
  let queenCalls = 0;
  const app = await startServer({
    port: 0, dataDir: path.join(root, "state"), swarmStatePath: path.join(root, "board.json"), homeDir: path.join(root, "home"), accessToken: TOKEN,
    startScheduler: false, liveSyncOptions: false, workTimerOptions: false,
    telemetryPaths: Object.fromEntries(["claudeRl", "fableRl", "codexRl", "codexSessions", "ownClaudeRl", "ownFableRl"].map((k) => [k, path.join(root, "no-telemetry", k)])),
    guardOptions: { launchStaggerMs: 0 },
    discover: async () => ({ clis: {}, local: {}, providers: PROVIDERS }),
    agyRunner: async () => ({ ok: false, providers: {}, buckets: {} }),
    hardwareOptions: { probe: async () => ({}), freemem: () => 32 * 1024 ** 3, gpuLiveProbe: async () => null },
    runners: { ...realRunners, startRun(opts) {
      const isQueen = opts.provider?.id === "fable";
      runs.push({ provider: opts.provider?.id, isQueen, at: Date.now() });
      const out = isQueen ? queen({ n: queenCalls++, prompt: String(opts.prompt || "") }) : "Done.";
      const promise = Promise.resolve(out).then((r) => (typeof r === "string"
        ? { ok: true, code: 0, text: r, steps: [], providerId: opts.provider?.id }
        : { ok: false, code: 1, text: "", steps: [], providerId: opts.provider?.id, ...r }));
      return { runId: `fake_${runs.length}`, pid: null, promise };
    } },
  });
  const H = { "content-type": "application/json", "x-hivemind-token": TOKEN };
  const call = async (method, url, body) => {
    const res = await fetch(app.url + url, { method, headers: H, body: body === undefined ? undefined : JSON.stringify(body) });
    let data = null; try { data = await res.json(); } catch { data = null; }
    return { status: res.status, data };
  };
  return { app, call, runs, store: app.store, orch: app.orchestrator, close: () => app.close() };
}

function addProject(store, root, plan = THREE_WAVES, name = "plan-app") {
  const dir = path.join(root, "projects", name);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "planned.md");
  fs.writeFileSync(file, plan);
  const proj = store.addProject({ name, path: dir });
  store.setActiveProject(proj.id);
  const th = store.addThread({ projectId: proj.id, title: "Plan work" });
  return { proj, th, file };
}
const mkRoot = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `hmd-plan-${tag}-`));
const prompts = (store, tid) => store.getMessages(tid).filter((m) => m.role === "user" && START_RE.test(m.text)).map((m) => m.text);
const systemTexts = (store, tid) => store.getMessages(tid).filter((m) => m.role === "system").map((m) => m.text);
const settled = (s, pid, tid) => { const r = s.store.getPlanRun(pid); return r && !PLAN_RUN_ARMED.includes(r.status) && !s.orch.isThreadBusy(tid); };

describe("v2.3 whole-plan Start Work (WRK-12)", () => {
  test("planRunPrompt is the one shared wave prompt", () => {
    const w = { title: "Wave 2 — Build", done: 1, total: 3 };
    assert.equal(planRunPrompt({ wave: w, index: 1, count: 3 }).split(" Finish")[0], "Start Work (whole plan): run wave 2 of 3 in planned.md: Wave 2 — Build (1/3 done).");
    assert.match(planRunPrompt({ wave: w, attempt: 2, index: 1, count: 3 }), /^Start Work \(whole plan\): continue wave 2 of 3 in planned\.md: Wave 2 — Build \(pass 2 of 3, 2 items still open\)\./);
    assert.deepEqual([PLAN_RUN_MAX_ATTEMPTS, PLAN_RUN_MAX_ZERO_PASSES], [3, 2]);
  });

  test("1. auto-advances Wave 1 -> Wave 2 -> Wave 3 and posts one completion message", async () => {
    const root = mkRoot("advance");
    let file = null;
    const s = await boot(root, { queen: () => { tickOpen(file); return NO_DISPATCH; } });
    try {
      const p = addProject(s.store, root); file = p.file;
      const r = await s.call("POST", "/api/planned/start-run", { projectId: p.proj.id, threadId: p.th.id });
      assert.equal(r.status, 200, JSON.stringify(r.data));
      assert.deepEqual([r.data.ok, r.data.started, r.data.threadId, r.data.wave], [true, true, p.th.id, "Wave 1 — Setup"]);
      assert.deepEqual((({ active, status, attemptsOnWave, zeroProgressPasses, lastOpenCount }) => ({ active, status, attemptsOnWave, zeroProgressPasses, lastOpenCount }))(r.data.planRun),
        { active: true, status: "running", attemptsOnWave: 1, zeroProgressPasses: 0, lastOpenCount: 2 });
      await waitUntil(() => settled(s, p.proj.id, p.th.id));
      const sent = prompts(s.store, p.th.id);
      assert.equal(sent.length, 3, sent.join("\n"));
      assert.match(sent[0], /run wave 1 of 3 in planned\.md: Wave 1 — Setup/);
      assert.match(sent[1], /run wave 2 of 3 in planned\.md: Wave 2 — Build/);
      assert.match(sent[2], /run wave 3 of 3 in planned\.md: Wave 3 — Ship/);
      const run = s.store.getPlanRun(p.proj.id);
      assert.deepEqual([run.active, run.status], [false, "completed"]);
      assert.equal(systemTexts(s.store, p.th.id).filter((t) => /^Start Work complete/.test(t)).length, 1, "exactly one completion message");
      assert.equal(s.runs.filter((x) => x.isQueen).length, 3);
      // nothing left: a second Start reports it instead of creating a run
      const again = await s.call("POST", "/api/planned/start-run", { projectId: p.proj.id });
      assert.equal(again.status, 409); assert.equal(again.data.reason, "no_open_wave");
    } finally { await s.close(); await rmDirRetry(root); }
  });

  test("2. waits on a pending plan approval, question or permission card and never auto-approves", async () => {
    for (const kind of ["plan", "question", "permission"]) {
      const root = mkRoot(`card-${kind}`);
      let th = null;
      const s = await boot(root, { queen: () => {
        if (kind === "plan") return DISPATCH;
        const meta = kind === "question" ? { questions: { status: "pending", items: [{ q: "Which database?" }] } } : { permission: { status: "pending", kind: "folder" } };
        s.store.addMessage(th, { role: "queen", text: "Need your input.", meta });
        return NO_DISPATCH;
      } });
      try {
        const p = addProject(s.store, root); th = p.th.id;
        if (kind === "plan") s.store.updateThread(th, { permissionMode: "review" });
        assert.equal((await s.call("POST", "/api/planned/start-run", { projectId: p.proj.id, threadId: th })).status, 200);
        await waitUntil(() => s.store.getPlanRun(p.proj.id)?.status === "waiting" && !s.orch.isThreadBusy(th));
        await sleep(300);
        const run = s.store.getPlanRun(p.proj.id);
        assert.deepEqual([run.active, run.status], [true, "waiting"], kind);
        assert.equal(prompts(s.store, th).length, 1, `${kind}: no further pass while the card waits`);
        assert.equal(s.runs.filter((x) => x.isQueen).length, 1, kind);
        assert.ok(systemTexts(s.store, th).some((t) => /^Start Work is waiting for you/.test(t)), kind);
        if (kind === "plan") {
          assert.ok(s.store.getThread(th).pendingApproval, "the plan is still waiting for the user");
          assert.equal(s.runs.filter((x) => x.provider === "codex").length, 0, "never auto-approved: no bee ran");
        }
      } finally { await s.close(); await rmDirRetry(root); }
    }
  });

  test("3. an error turn stops the run with a clear notice", async () => {
    const root = mkRoot("error");
    const s = await boot(root, { queen: () => ({ ok: false, error: "model crashed" }) });
    try {
      const p = addProject(s.store, root);
      await s.call("POST", "/api/planned/start-run", { projectId: p.proj.id, threadId: p.th.id });
      await waitUntil(() => settled(s, p.proj.id, p.th.id));
      const run = s.store.getPlanRun(p.proj.id);
      assert.deepEqual([run.active, run.status], [false, "stopped"]);
      assert.match(run.reason, /^error: /);
      assert.ok(systemTexts(s.store, p.th.id).some((t) => /^Start Work stopped: the last turn ended with an error/.test(t)));
      assert.equal(prompts(s.store, p.th.id).length, 1);
    } finally { await s.close(); await rmDirRetry(root); }
  });

  test("4. stops after 2 consecutive passes with zero checklist progress", async () => {
    const root = mkRoot("zero");
    const s = await boot(root, { queen: () => NO_DISPATCH }); // ticks nothing
    try {
      const p = addProject(s.store, root);
      await s.call("POST", "/api/planned/start-run", { projectId: p.proj.id, threadId: p.th.id });
      await waitUntil(() => settled(s, p.proj.id, p.th.id));
      const sent = prompts(s.store, p.th.id);
      assert.equal(sent.length, 2, sent.join("\n"));
      assert.match(sent[1], /continue wave 1 of 3 .*pass 2 of 3/);
      const run = s.store.getPlanRun(p.proj.id);
      assert.deepEqual([run.active, run.status, run.reason], [false, "stopped", "no checklist progress"]);
      assert.ok(systemTexts(s.store, p.th.id).some((t) => /2 passes in a row on “Wave 1 — Setup” ticked no checklist items/.test(t)));
    } finally { await s.close(); await rmDirRetry(root); }
  });

  test("5. stops after 3 attempts on the same wave (progress, but never finished)", async () => {
    const root = mkRoot("attempts");
    let file = null;
    const s = await boot(root, { queen: () => { tickOpen(file, 1); return NO_DISPATCH; } });
    try {
      const p = addProject(s.store, root, "# Plan\n\n## Wave 1 — Big\n- [ ] a\n- [ ] b\n- [ ] c\n- [ ] d\n- [ ] e\n\n## Wave 2 — Next\n- [ ] f\n"); file = p.file;
      await s.call("POST", "/api/planned/start-run", { projectId: p.proj.id, threadId: p.th.id });
      await waitUntil(() => settled(s, p.proj.id, p.th.id));
      const sent = prompts(s.store, p.th.id);
      assert.equal(sent.length, 3, sent.join("\n"));
      assert.match(sent[2], /pass 3 of 3/);
      const run = s.store.getPlanRun(p.proj.id);
      assert.deepEqual([run.active, run.status, run.reason, run.attemptsOnWave], [false, "stopped", "attempt cap", 3]);
      assert.ok(systemTexts(s.store, p.th.id).some((t) => /“Wave 1 — Big” is still open after 3 attempts \(3\/5 done\)/.test(t)));
    } finally { await s.close(); await rmDirRetry(root); }
  });

  test("6. Wind Down pauses the run (armed), Start resumes from the next open wave, End Now clears it", async () => {
    const root = mkRoot("protocol");
    let file = null; let release = null;
    const s = await boot(root, { queen: ({ n }) => {
      if (n === 0) { tickOpen(file); s.store.setProtocol("wind_down"); return NO_DISPATCH; }
      return new Promise((r) => { release = () => r(NO_DISPATCH); }); // pass 2 stays in flight until End Now
    } });
    try {
      const p = addProject(s.store, root); file = p.file;
      await s.call("POST", "/api/planned/start-run", { projectId: p.proj.id, threadId: p.th.id });
      await waitUntil(() => s.store.getPlanRun(p.proj.id)?.status === "paused" && !s.orch.isThreadBusy(p.th.id));
      await sleep(300);
      let run = s.store.getPlanRun(p.proj.id);
      assert.deepEqual([run.active, run.status], [true, "paused"], "Wind Down keeps the run armed");
      assert.equal(prompts(s.store, p.th.id).length, 1, "nothing new starts under Wind Down");
      // Start (button / timer path) resumes to Normal and continues with the next open wave
      const r = await s.call("POST", "/api/planned/start-run", { projectId: p.proj.id, resumeProtocol: true });
      assert.equal(r.status, 200, JSON.stringify(r.data));
      assert.equal(s.store.getProtocol(), "normal");
      assert.equal(r.data.wave, "Wave 2 — Build");
      await waitUntil(() => release);
      run = s.store.getPlanRun(p.proj.id);
      assert.deepEqual([run.active, run.status, run.currentWaveTitle, run.attemptsOnWave], [true, "running", "Wave 2 — Build", 1]);
      const end = await s.call("POST", "/api/protocol", { protocol: "end_now" });
      assert.equal(end.status, 200);
      assert.equal(s.store.getPlanRun(p.proj.id), null, "End Now clears the plan run completely");
      release();
      await waitUntil(() => !s.orch.isThreadBusy(p.th.id));
      await sleep(300);
      assert.equal(s.store.getPlanRun(p.proj.id), null);
      assert.equal(prompts(s.store, p.th.id).length, 2, "no pass after End Now");
      // an explicit chat Stop clears a running plan run too
      s.store.setProtocol("normal");
      const again = await s.call("POST", "/api/planned/start-run", { projectId: p.proj.id, threadId: p.th.id });
      assert.equal(again.status, 200);
      await s.call("POST", `/api/threads/${p.th.id}/stop`, {});
      assert.equal(s.store.getPlanRun(p.proj.id), null, "chat Stop clears the plan run");
    } finally { release?.(); await s.close(); await rmDirRetry(root); }
  });

  test("7. an app restart loads a running plan run as paused_on_restart and spawns zero bees", async () => {
    const root = mkRoot("restart");
    const dataDir = path.join(root, "state");
    const pre = new StateStore({ dataDir, swarmStatePath: path.join(root, "board.json") });
    let p;
    try {
      p = addProject(pre, root);
      pre.setPlanRun(p.proj.id, { projectId: p.proj.id, threadId: p.th.id, active: true, status: "running", currentWaveTitle: "Wave 1 — Setup", attemptsOnWave: 2, zeroProgressPasses: 1, lastOpenCount: 2, lastDone: 0 });
      pre.flush();
    } finally { pre.close(); }
    assert.equal(normalizePlanRuns({ x: { projectId: "x", threadId: "t", active: true, status: "waiting" } }, { boot: true }).x.status, "paused_on_restart");
    const s = await boot(root, { queen: () => NO_DISPATCH });
    try {
      const run = s.store.getPlanRun(p.proj.id);
      assert.deepEqual([run.active, run.status], [false, "paused_on_restart"]);
      await sleep(800);
      assert.equal(s.runs.length, 0, "zero bees / Queen runs on boot");
      assert.equal(prompts(s.store, p.th.id).length, 0);
      // a turn ending on that thread never advances a paused_on_restart run
      assert.equal(s.orch.advancePlanRun(p.th.id, { result: { ok: true } }).action, "none");
      // Start continues it
      const r = await s.call("POST", "/api/planned/start-run", { projectId: p.proj.id });
      assert.equal(r.status, 200, JSON.stringify(r.data));
      assert.equal(r.data.threadId, p.th.id, "the run's own thread is reused");
      await waitUntil(() => s.runs.length > 0);
    } finally { await s.close(); await rmDirRetry(root); }
  });

  test("8. a quota pause holds the run; the quota-reset resume continues through the rest of the plan", async () => {
    const root = mkRoot("quota");
    let file = null; let th = null;
    const s = await boot(root, { queen: ({ n }) => {
      if (n === 0) { s.orch.quotaPaused.set(th, { text: "Continue the wave", options: {}, at: Date.now(), reason: "codex at its cap", taskTypes: ["code"] }); return NO_DISPATCH; }
      tickOpen(file); return NO_DISPATCH;
    } });
    try {
      const p = addProject(s.store, root); file = p.file; th = p.th.id;
      await s.call("POST", "/api/planned/start-run", { projectId: p.proj.id, threadId: th });
      await waitUntil(() => s.store.getPlanRun(p.proj.id)?.status === "quota_paused" && !s.orch.isThreadBusy(th));
      await sleep(200);
      assert.equal(prompts(s.store, th).length, 1, "no pass while quota-paused");
      const res = await s.orch.resumeQuotaPaused();
      assert.deepEqual(res.resumed, [th]);
      await waitUntil(() => settled(s, p.proj.id, th));
      const run = s.store.getPlanRun(p.proj.id);
      assert.deepEqual([run.active, run.status], [false, "completed"]);
      const sent = prompts(s.store, th);
      assert.equal(sent.length, 3, sent.join("\n")); // wave 1 (paused) -> resume finished it -> wave 2 -> wave 3
      assert.match(sent[1], /Wave 2 — Build/); assert.match(sent[2], /Wave 3 — Ship/);
    } finally { await s.close(); await rmDirRetry(root); }
  });
});
