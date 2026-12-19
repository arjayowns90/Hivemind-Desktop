// v1.3.0 Wave 2: Hive Orchestration & Reliability Core regression suite.
// 100% window-free, offline, synthetic temp dirs only (never touches real user data or spawns live GUI windows).
// Covers all 8 reliability areas:
//   1. Persistent quota auto-resume (nextResetDelayMs filtering, StateStore persistence, role-aware resume, wake triggers)
//   2. Real mid-wave worker failover (429/stall/spawn retry once, clean worktree discard) + unified Deep Queen auto-rework
//   3. Preserve user rules, active /skill body, extensions summary, and web:true across every auto-rework round
//   4. Fast Coordinator SAVE lock, 85% Claude 5h reserve, accurate rate-limit attribution & Windows EBUSY retry
//   5. Git worktree hygiene (conflict-before-commit, fallback git identity, auto-prune, Round 2 composition, project write lock)
//   6. Process lifecycle, stall watchdog (await killProcessTree, runLocal stallTimeoutMs, POSIX SIGTERM->SIGKILL, shutdown flush)
//   7. Protocol-switch races (full_tilt->normal, mid-batch wind_down), syncTick stopAllTurns, writeSwarmState retry, compact clears cliSessions, local context length
//   8. state.json bloat containment (60 compact steps, 64 KB output, debounced writes), proof-backed review, token usage sum
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { buildRouterState, nextResetDelayMs, pickCoordinator, DEFAULT_COORDINATOR_MODEL } from "../server/router.mjs";
import { StateStore, compactWorkerForDisk, WORKER_PERSIST_STEPS_MAX, WORKER_PERSIST_OUTPUT_MAX, readJsonWithRetry } from "../server/state_store.mjs";
import { Orchestrator, classifyWorkerFailure, isRetryableWorkerFailure, sumUsage, extractTestSummary } from "../server/orchestrator.mjs";
import { createTelemetry, recordClaudeRateLimit, readClaudeRateLimits, renameSyncWithRetry } from "../server/telemetry.mjs";
import { createWorktreeManager } from "../server/git_worktrees.mjs";
import { createCheckpointService } from "../server/checkpoints.mjs";
import { probeLocalEndpoint, buildProviders } from "../server/discovery.mjs";
import { computeThreadContext } from "../server/context_meter.mjs";
import * as runners from "../server/runners.mjs";
import { execHiddenAsync } from "../server/subprocess.mjs";
import { startServer } from "../server/index.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v130-w2-"));
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }); } catch { /* ignore */ } });

let seq = 0;
const tmp = (tag) => { const d = path.join(tmpRoot, `${tag}-${++seq}`); fs.mkdirSync(d, { recursive: true }); return d; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const writeF = (dir, rel, text) => { const f = path.join(dir, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
const readF = (dir, rel) => fs.readFileSync(path.join(dir, rel), "utf8");
async function waitFor(fn, { timeoutMs = 10_000, stepMs = 15, what = "condition" } = {}) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await sleep(stepMs);
  }
}

async function gitCmd(cwd, ...args) {
  const r = await execHiddenAsync("git", args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  if (!r.ok) throw new Error(`git ${args.join(" ")} failed: ${r.stderr || r.error}`);
  return r.stdout;
}

async function initRepo(tag = "repo", { withIdentity = true } = {}) {
  const dir = tmp(tag);
  await gitCmd(dir, "init", "-q", "-b", "main");
  await gitCmd(dir, "config", "core.autocrlf", "false");
  await gitCmd(dir, "config", "commit.gpgsign", "false");
  await gitCmd(dir, "config", "core.hooksPath", path.join(dir, ".no-hooks"));
  if (withIdentity) {
    await gitCmd(dir, "config", "user.name", "Test Bee");
    await gitCmd(dir, "config", "user.email", "bee@example.invalid");
  }
  writeF(dir, "a.txt", "alpha\n");
  writeF(dir, "b.txt", "bravo\n");
  await gitCmd(dir, "add", "-A");
  await gitCmd(dir, "-c", "user.name=Init", "-c", "user.email=init@example.invalid", "commit", "-q", "-m", "initial");
  return dir;
}

const makeStore = (dir, extra = {}) => new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "swarm.json"), ...extra });

const BASE_PROVIDERS = () => ({
  fable: { id: "fable", label: "Queen Fable", cli: "claude", runner: "claude", model: "claude-fable-5-2", effort: "high", tier: "flagship", quotaGroup: "claude", capabilities: ["queen", "plan", "review"], queenOnly: true, readOnly: true, defaultPrio: "burn", available: true },
  claude: { id: "claude", label: "Claude Opus", cli: "claude", runner: "claude", model: "claude-opus-5-5", effort: "medium", tier: "flagship", quotaGroup: "claude", capabilities: ["code", "fix", "build", "test", "review", "read_heavy", "summarize"], defaultPrio: "burn", available: true },
  codex: { id: "codex", label: "Codex Astra", cli: "codex", runner: "codex", model: "gpt-6.3-astra", effort: "medium", tier: "flagship", quotaGroup: "codex", capabilities: ["code", "fix", "build", "test", "review", "read_heavy", "summarize"], defaultPrio: "normal", available: true },
  qwen: { id: "qwen", label: "Qwen Code", cli: "qwen", runner: "qwen", model: "", effort: "medium", tier: "budget", quotaGroup: "qwen", capabilities: ["read_heavy", "web_research", "summarize", "code", "boilerplate"], defaultPrio: "normal", available: true },
});

const queenReply = (reply, dispatch = [], ops = null) => [
  `REPLY_TO_USER:\n${reply}`,
  `DISPATCH_PLAN:\n\`\`\`json\n${JSON.stringify(dispatch)}\n\`\`\``,
  ...(ops ? [`PLANNED_OPS:\n\`\`\`json\n${JSON.stringify(ops)}\n\`\`\``] : []),
].join("\n\n");

// ============================================================ 1. Persistent Quota Auto-Resume
describe("1. Persistent Quota Auto-Resume", () => {
  test("nextResetDelayMs skips SAVE, disabled, unavailable, needsSignIn, needsApiKey, and local providers", () => {
    const now = 1_700_000_000_000;
    const providers = {
      saveSeat: { id: "saveSeat", tier: "flagship", available: true, enabled: true, prio: "save", weeklyPct: 100, weeklyResetsAt: now + 60_000 },
      disabledSeat: { id: "disabledSeat", tier: "flagship", available: true, enabled: false, prio: "burn", weeklyPct: 100, weeklyResetsAt: now + 90_000 },
      missingSeat: { id: "missingSeat", tier: "flagship", available: false, enabled: true, prio: "burn", weeklyPct: 100, weeklyResetsAt: now + 120_000 },
      needsLogin: { id: "needsLogin", tier: "flagship", available: true, enabled: true, needsSignIn: true, prio: "burn", weeklyPct: 100, weeklyResetsAt: now + 150_000 },
      needsKey: { id: "needsKey", tier: "mid", available: true, enabled: true, needsApiKey: true, prio: "burn", weeklyPct: 100, weeklyResetsAt: now + 180_000 },
      localSeat: { id: "localSeat", tier: "local", available: true, enabled: true, prio: "burn", weeklyPct: 100, weeklyResetsAt: now + 30_000 },
      realSeat: { id: "realSeat", tier: "flagship", available: true, enabled: true, prio: "normal", weeklyPct: 100, weeklyResetsAt: now + 600_000, fiveHPct: 10, fiveHResetsAt: now + 50_000 },
    };
    // Must ignore all ineligible/SAVE seats AND ignore realSeat's non-capped 5h reset (picking its capped weekly reset!)
    assert.equal(nextResetDelayMs({ providers }, { nowMs: now, bufferMs: 120_000 }), 600_000 + 120_000);
    // When only SAVE/disabled/unavailable seats are exhausted -> null
    delete providers.realSeat;
    assert.equal(nextResetDelayMs({ providers }, { nowMs: now, bufferMs: 120_000 }), null);
  });

  test("quotaPaused persists across StateStore/Orchestrator restarts, never resumes under end_now/wind_down or manual stop, and checks actual paused capability", async () => {
    const dir = tmp("qp-persist");
    const store1 = makeStore(dir);
    store1.setProtocol("full_tilt");
    const thWeb = store1.addThread({ title: "Web research paused" });
    const thCode = store1.addThread({ title: "Code paused" });

    // Only qwen supports web_research; codex supports code only. Both start capped.
    let qwenPct = 100;
    let codexPct = 100;
    const makeProviders = () => ({
      fable: { ...BASE_PROVIDERS().fable },
      codex: { ...BASE_PROVIDERS().codex, capabilities: ["code", "fix", "build", "test", "review"] },
      qwen: { ...BASE_PROVIDERS().qwen, capabilities: ["web_research", "read_heavy", "summarize"] },
    });
    const makeRouter = (st) => async () => buildRouterState({
      providers: makeProviders(),
      telemetry: { codex: { weeklyPct: codexPct }, qwen: { weeklyPct: qwenPct }, fable: { weeklyPct: 5 } },
      priorities: { fable: "burn", codex: "burn", qwen: "burn" },
      order: ["codex", "qwen", "fable"],
      protocol: st.getProtocol(),
    });
    const started = [];
    const makeRunners = () => ({
      startRun(opts) {
        started.push({ id: opts.provider.id, task: opts.prompt });
        if (opts.provider.id === "fable") {
          const isReview = opts.prompt.includes("## Worker results");
          const isWeb = /research online/i.test(opts.prompt);
          return {
            runId: `r_${started.length}`, pid: 1,
            promise: Promise.resolve({
              ok: true,
              text: isReview
                ? queenReply("Reviewed.")
                : queenReply("Dispatching.", [{ name: isWeb ? "Web scout" : "Coder", task: isWeb ? "Search docs" : "Write code", taskType: isWeb ? "web_research" : "code" }]),
              steps: [],
            }),
          };
        }
        return { runId: `w_${started.length}`, pid: 2, promise: Promise.resolve({ ok: true, text: "done", steps: [] }) };
      },
      stopRun: async () => ({ ok: true }),
      killAll: async () => [],
    });

    const orch1 = new Orchestrator({ store: store1, getRouterState: makeRouter(store1), runners: makeRunners(), launchStaggerMs: 0 });
    await orch1.handleMessage(thWeb.id, "Please research online");
    await orch1.handleMessage(thCode.id, "Implement feature");
    assert.equal(orch1.quotaPaused.has(thWeb.id), true);
    assert.equal(orch1.quotaPaused.has(thCode.id), true);
    assert.deepEqual(orch1.quotaPaused.get(thWeb.id).taskTypes, ["web_research"]);
    assert.deepEqual(orch1.quotaPaused.get(thCode.id).taskTypes, ["code"]);

    // Simulate full server restart: reload StateStore + new Orchestrator from disk!
    const store2 = makeStore(dir);
    const orch2 = new Orchestrator({ store: store2, getRouterState: makeRouter(store2), runners: makeRunners(), launchStaggerMs: 0 });
    assert.equal(orch2.quotaPaused.has(thWeb.id), true, "web_research paused wave survived restart");
    assert.equal(orch2.quotaPaused.has(thCode.id), true, "code paused wave survived restart");

    // Unblock ONLY qwen (web_research), leaving codex (code) still 100% capped!
    qwenPct = 5;
    codexPct = 100;
    // Under wind_down / end_now -> NEVER auto-resume!
    store2.setProtocol("wind_down");
    assert.deepEqual((await orch2.resumeQuotaPaused()).resumed, []);
    store2.setProtocol("end_now");
    assert.deepEqual((await orch2.resumeQuotaPaused()).resumed, []);

    // Back to full_tilt -> ONLY thWeb (web_research) resumes; thCode (code) stays paused!
    store2.setProtocol("full_tilt");
    const r1 = await orch2.resumeQuotaPaused();
    assert.deepEqual(r1.resumed, [thWeb.id], "web_research resumed even though code is still capped");
    assert.equal(orch2.quotaPaused.has(thWeb.id), false);
    assert.equal(orch2.quotaPaused.has(thCode.id), true, "code stays paused while code providers remain capped");
    await waitFor(() => !orch2.isThreadBusy(thWeb.id), { what: "thWeb resumed turn finished" });

    // Manual stop clears persisted quotaPaused across restart!
    await orch2.stopThread(thCode.id);
    const store3 = makeStore(dir);
    assert.equal(Object.keys(store3.getQuotaPaused()).length, 0, "manual stop cleared persisted quotaPaused");
  });

  test("server wires scheduleResetWake on startup (when quotaPaused exists), quota_paused, telemetry_rate_limit, and /api/telemetry/refresh", async () => {
    const dir = tmp("srv-wake");
    const storeSeed = makeStore(path.join(dir, "state"));
    storeSeed.setProtocol("full_tilt");
    const th = storeSeed.addThread({ title: "Wake on startup" });
    storeSeed.setQuotaPaused({ [th.id]: { text: "Continue wave", options: {}, at: Date.now(), reason: "capped", taskTypes: ["code"] } });

    let discoverCalls = 0;
    const app = await startServer({
      port: 0, dataDir: path.join(dir, "state"), swarmStatePath: path.join(dir, "board.json"), homeDir: dir,
      accessToken: "wake-tok", startScheduler: false, liveSyncOptions: false, workTimerOptions: false,
      telemetryPaths: Object.fromEntries(["claudeRl", "fableRl", "codexRl", "codexSessions", "ownClaudeRl", "ownFableRl", "usageCache"].map((k) => [k, path.join(dir, "tel", k)])),
      discover: async () => {
        discoverCalls++;
        return { clis: {}, local: {}, providers: BASE_PROVIDERS() };
      },
      agyRunner: async () => ({ ok: false, providers: {}, buckets: {} }),
      hardwareOptions: { probe: async () => ({}), freemem: () => 32 * 1024 ** 3, gpuLiveProbe: async () => null },
      runners: { startRun: () => ({ runId: "r", promise: Promise.resolve({ ok: true, text: queenReply("ok"), steps: [] }) }), stopRun: async () => ({ ok: true }), killAll: async () => [] },
    });
    try {
      await waitFor(() => discoverCalls >= 1, { what: "startup scheduleResetWake called getRouterState/discover" });
      assert.equal(app.orchestrator.quotaPaused.has(th.id), true);
      const src = fs.readFileSync(path.join(ROOT, "server", "index.mjs"), "utf8");
      assert.match(src, /if \(type === "quota_paused"\) scheduleResetWake\(\);/);
      assert.match(src, /broadcast\("telemetry_rate_limit"[\s\S]{0,160}scheduleResetWake\(\);/);
      assert.match(src, /orchestrator\.quotaPaused\.size > 0[\s\S]{0,120}scheduleResetWake\(\);/);
    } finally { await app.close(); }
  });
});

// ============================================================ 2. Mid-Wave Worker Failover & Unified Auto-Rework
describe("2. Mid-Wave Worker Failover & Unified Auto-Rework", () => {
  test("mid-wave failover retries once on next eligible non-SAVE provider (429 / stall / spawn), discards half-finished worktree cleanly, and never touches SAVE", async () => {
    const repo = await initRepo("failover-wt");
    const data = tmp("failover-data");
    const store = makeStore(data);
    store.setProtocol("full_tilt");
    store.setPriority({ order: ["claude", "codex", "qwen", "fable"], id: "qwen", prio: "save" });
    const proj = store.addProject({ name: "FailoverProj", path: repo });
    const th = store.addThread({ projectId: proj.id, title: "Failover" });
    const worktrees = createWorktreeManager({ dataDir: data });

    const attempts = [];
    const events = [];
    const orch = new Orchestrator({
      store, worktrees, launchStaggerMs: 0,
      emit: (type, ev) => events.push({ type, ...ev }),
      getRouterState: async () => buildRouterState({
        providers: BASE_PROVIDERS(),
        priorities: { fable: "burn", claude: "burn", codex: "normal", qwen: "save" },
        order: ["claude", "codex", "qwen", "fable"],
        protocol: store.getProtocol(),
      }),
      runners: {
        startRun(opts) {
          attempts.push({ providerId: opts.provider.id, cwd: opts.cwd });
          if (opts.provider.id === "claude") {
            // Attempt 1 writes half-finished junk into its isolated worktree, then fails with HTTP 429!
            writeF(opts.cwd, "half_baked.txt", "dirty attempt 1\n");
            return {
              runId: `r_${attempts.length}`, pid: 10,
              promise: Promise.resolve({
                ok: false, code: 1, text: "", steps: [], error: "HTTP 429 too many requests: rate limit exceeded",
                usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.01 },
              }),
            };
          }
          // Attempt 2 on codex MUST NOT see half_baked.txt from attempt 1!
          const sawJunk = fs.existsSync(path.join(opts.cwd, "half_baked.txt"));
          writeF(opts.cwd, "clean_fix.txt", `fixed cleanly (sawJunk=${sawJunk})\n`);
          return {
            runId: `r_${attempts.length}`, pid: 11,
            promise: Promise.resolve({
              ok: true, code: 0, text: `done (sawJunk=${sawJunk})`, steps: [],
              usage: { inputTokens: 250, outputTokens: 80, cacheReadTokens: 50, cacheWriteTokens: 0, costUsd: 0.03 },
            }),
          };
        },
        stopRun: async () => ({ ok: true }),
      },
    });

    const results = await orch.runWorkers({
      threadId: th.id, project: proj,
      items: [{ name: "Build fix", task: "Fix build", taskType: "code", worktree: true }],
    });

    assert.deepEqual(attempts.map((a) => a.providerId), ["claude", "codex"], "retried once on next eligible non-SAVE provider");
    assert.equal(results[0].ok, true);
    assert.equal(results[0].providerId, "codex");
    assert.equal(results[0].failoverFrom, "claude");
    assert.match(results[0].text, /sawJunk=false/, "attempt 1 half-finished worktree discarded before attempt 2 started");
    assert.ok(events.some((e) => e.type === "orchestrator" && e.phase === "worker_failover" && e.from === "claude" && e.to === "codex"));
    // Token usage summed across attempt 1 + attempt 2 (Area 8)!
    assert.equal(results[0].usage.inputTokens, 350);
    assert.equal(results[0].usage.outputTokens, 100);
    assert.equal(results[0].usage.costUsd, 0.04);

    // Also verify retryable detector covers stall & spawn errors, and rejects normal logic errors or user stops
    assert.equal(isRetryableWorkerFailure({ ok: false, stalled: true, error: "stalled: no output for 60s" }), true);
    assert.equal(isRetryableWorkerFailure({ ok: false, error: "spawn codex ENOENT" }), true);
    assert.equal(isRetryableWorkerFailure({ ok: false, error: "AssertionError: expected 1 to equal 2" }), false);
    assert.equal(isRetryableWorkerFailure({ ok: false, userStopped: true, stalled: true }), false);

    // When only SAVE provider remains, failover MUST NOT use SAVE!
    const saveCalls = [];
    const orchSave = new Orchestrator({
      store, launchStaggerMs: 0,
      getRouterState: async () => buildRouterState({
        providers: BASE_PROVIDERS(),
        priorities: { fable: "burn", claude: "burn", codex: "save", qwen: "save" },
        order: ["claude", "codex", "qwen", "fable"],
        protocol: store.getProtocol(),
      }),
      runners: {
        startRun(opts) {
          saveCalls.push(opts.provider.id);
          return { runId: "rs", pid: 1, promise: Promise.resolve({ ok: false, code: 1, text: "", steps: [], error: "429 rate limit" }) };
        },
      },
    });
    const rSave = await orchSave.runWorkers({ threadId: th.id, items: [{ task: "Do work", taskType: "code" }] });
    assert.deepEqual(saveCalls, ["claude"], "SAVE providers are never used for failover");
    assert.equal(rSave[0].ok, false);
  });

  test("failureWake + finish under FULL TILT stays on Deep Queen (never downgrades to Fast Coordinator), includes failed Bee 1, and triggers unified auto-rework", async () => {
    const dir = tmp("rework-wake");
    const store = makeStore(dir);
    store.setProtocol("full_tilt");
    const th = store.addThread({ title: "Unified rework" });

    const queenCalls = [];
    const bees = new Map();
    let reworkRan = 0;

    const orch = new Orchestrator({
      store, launchStaggerMs: 0, maxReworkRounds: 2,
      getRouterState: async () => buildRouterState({
        providers: BASE_PROVIDERS(),
        priorities: { fable: "burn", claude: "burn", codex: "normal", qwen: "save" },
        order: ["claude", "codex", "fable"],
        protocol: store.getProtocol(),
      }),
      runners: {
        startRun(opts) {
          if (opts.provider.id === "fable") {
            queenCalls.push({ model: opts.model ?? null, effort: opts.effort, prompt: opts.prompt });
            const isEarly = opts.prompt.includes("## Early failure review");
            const isFinalReview = opts.prompt.includes("## Worker results") && !isEarly;
            if (!isEarly && !isFinalReview) {
              return { runId: "q1", pid: 1, promise: Promise.resolve({ ok: true, text: queenReply("Starting.", [{ name: "Bee one", task: "task one", taskType: "code" }, { name: "Bee two", task: "task two", taskType: "code" }]), steps: [] }) };
            }
            if (isEarly) {
              return { runId: "q2", pid: 1, promise: Promise.resolve({ ok: true, text: queenReply("Bee one failed; fix in rework.", [{ name: "Fix bee one", task: "fix task one", taskType: "fix" }]), steps: [] }) };
            }
            if (reworkRan === 0) {
              return { runId: "q3", pid: 1, promise: Promise.resolve({ ok: true, text: queenReply("Launching unified rework for Bee one.", [{ name: "Rework bee one", task: "rework task one", taskType: "fix" }]), steps: [] }) };
            }
            return { runId: "q4", pid: 1, promise: Promise.resolve({ ok: true, text: queenReply("All clean.", [], { queenSignedOff: true, ops: [] }), steps: [] }) };
          }
          if (opts.prompt.includes("rework task one")) {
            reworkRan++;
            return { runId: "w_rework", pid: 4, promise: Promise.resolve({ ok: true, code: 0, text: "rework fixed", steps: [] }) };
          }
          const key = /task (one|two)/.exec(opts.prompt)?.[1] || "x";
          let resolve;
          const promise = new Promise((r) => { resolve = r; });
          bees.set(key, (ok) => resolve(ok ? { ok: true, code: 0, text: `${key} ok`, steps: [] } : { ok: false, code: 1, text: "", error: "unit test assertion failed", steps: [] }));
          return { runId: `w_${key}`, pid: 2, promise };
        },
        stopRun: async () => ({ ok: true }),
      },
    });

    const turn = orch.handleMessage(th.id, "Do both tasks");
    await waitFor(() => bees.size === 2, { what: "both bees started" });
    bees.get("one")(false); // non-retryable test assertion failure -> wakes early failure review
    await waitFor(() => queenCalls.length === 2, { what: "early failure review" });
    bees.get("two")(true);
    await turn;

    assert.equal(reworkRan, 1, "FULL TILT unified auto-rework dispatched fix for Bee one");
    const finishReview = queenCalls[2];
    assert.equal(finishReview.model, null, "finish() review stayed on Deep Queen (not downgraded to Fast Coordinator Sonnet)");
    assert.equal(finishReview.effort, "high");
    assert.match(finishReview.prompt, /Earlier failed bee\(s\) in this batch/);
    assert.match(finishReview.prompt, /Bee one/);
    assert.match(finishReview.prompt, /unit test assertion failed/);
  });
});

// ============================================================ 3. Preserve Rules, Skills & Web in Auto-Rework
describe("3. Preserve User Rules, Skills & Web Flags in Auto-Rework Rounds", () => {
  test("Round 2 auto-rework preserves global rules, active /skill body, extensions summary, and web:true", async () => {
    const dir = tmp("rework-brief");
    const store = makeStore(dir);
    store.setProtocol("full_tilt");
    const th = store.addThread({ title: "Brief preservation" });

    const workerCalls = [];
    let qCount = 0;
    const orch = new Orchestrator({
      store, launchStaggerMs: 0, maxReworkRounds: 2,
      getRules: async () => ({ text: "RULE_TOKEN_ALPHA: Always run strict checks.", hash: "h1", files: ["rules.md"] }),
      getExtensions: async () => ({ summary: ["EXT_TOKEN_BETA: lint-plugin enabled"] }),
      resolveSkill: async (name) => (name === "deploy-check" ? { slug: "deploy-check", name: "deploy-check", source: "user", body: "SKILL_TOKEN_GAMMA: Verify checksums." } : null),
      getRouterState: async () => buildRouterState({
        providers: BASE_PROVIDERS(),
        priorities: { fable: "burn", claude: "burn", codex: "normal" },
        order: ["claude", "codex", "fable"],
        protocol: store.getProtocol(),
      }),
      runners: {
        startRun(opts) {
          if (opts.provider.id === "fable") {
            qCount++;
            if (qCount === 1) return { runId: "q1", pid: 1, promise: Promise.resolve({ ok: true, text: queenReply("R1", [{ name: "Round one", task: "Step 1", taskType: "code" }]), steps: [] }) };
            if (qCount === 2) return { runId: "q2", pid: 1, promise: Promise.resolve({ ok: true, text: queenReply("R2", [{ name: "Round two", task: "Step 2 rework", taskType: "fix" }]), steps: [] }) };
            return { runId: "q3", pid: 1, promise: Promise.resolve({ ok: true, text: queenReply("Done."), steps: [] }) };
          }
          workerCalls.push({ prompt: opts.prompt, web: opts.web });
          return { runId: `w${workerCalls.length}`, pid: 2, promise: Promise.resolve({ ok: true, code: 0, text: "ok", steps: [] }) };
        },
        stopRun: async () => ({ ok: true }),
      },
    });

    await orch.handleMessage(th.id, "/deploy-check run release audit", { webSearch: true });
    assert.equal(workerCalls.length, 2, "Round 1 and Round 2 both ran");
    for (const [i, call] of workerCalls.entries()) {
      assert.match(call.prompt, /RULE_TOKEN_ALPHA/, `round ${i + 1} kept user rules`);
      assert.match(call.prompt, /EXT_TOKEN_BETA/, `round ${i + 1} kept extensions summary`);
      assert.match(call.prompt, /SKILL_TOKEN_GAMMA/, `round ${i + 1} kept active /skill body`);
      assert.equal(call.web, true, `round ${i + 1} preserved web: true`);
    }
  });
});

// ============================================================ 4. Fast Coordinator SAVE Lock, 85% Reserve & Telemetry
describe("4. Fast Coordinator SAVE Lock, 85% Reserve & Telemetry", () => {
  test("pickCoordinator respects claude SAVE lock and 85% 5h worker reserve; spills cleanly to next non-SAVE candidate", () => {
    const provs = BASE_PROVIDERS();
    // 1. claude on SAVE while fable is BURN -> MUST NOT short-circuit onto fable! Spills to codex.
    const stSave = buildRouterState({
      providers: provs,
      priorities: { fable: "burn", claude: "save", codex: "normal", qwen: "save" },
      order: ["claude", "codex", "fable"],
      protocol: "normal",
    });
    const pSave = pickCoordinator(stSave, DEFAULT_COORDINATOR_MODEL);
    assert.equal(pSave.ok, true);
    assert.equal(pSave.providerId, "codex", "spilled cleanly to codex instead of bypassing claude SAVE via fable");
    assert.equal(pSave.model, "", "fallback uses spillover seat's own model, never claude-sonnet-5-5");
    assert.equal(pSave.fallback, true);

    // 2. claude at 86% 5h (above 85% reserve!) while fable is BURN -> MUST NOT burn Fable's 15% reserve with Sonnet!
    const st86 = buildRouterState({
      providers: provs,
      telemetry: { claude: { fiveHPct: 86, weeklyPct: 20 }, fable: { fiveHPct: 86, weeklyPct: 20 }, codex: { fiveHPct: 10, weeklyPct: 10 } },
      priorities: { fable: "burn", claude: "burn", codex: "normal", qwen: "save" },
      order: ["claude", "codex", "fable"],
      protocol: "normal",
    });
    const p86 = pickCoordinator(st86, DEFAULT_COORDINATOR_MODEL);
    assert.equal(p86.ok, true);
    assert.equal(p86.providerId, "codex", "85% Claude 5h reserve enforced for non-Fable Fast Coordinator (Sonnet)");

    // 3. When claude is on SAVE AND all other review seats are also on SAVE -> returns { ok: false }, never bypasses SAVE via fable!
    const stAllSave = buildRouterState({
      providers: provs,
      priorities: { fable: "burn", claude: "save", codex: "save", qwen: "save" },
      order: ["claude", "codex", "fable"],
      protocol: "normal",
    });
    const pNone = pickCoordinator(stAllSave, DEFAULT_COORDINATOR_MODEL);
    assert.equal(pNone.ok, false);
    assert.match(pNone.reason, /SAVE/);
  });

  test("rate-limit telemetry routes by actual executed model (Sonnet on Queen seat never corrupts ownFableRl) and retries on Windows EBUSY", () => {
    const dir = tmp("rl-attr");
    const ownClaude = path.join(dir, "own_claude.json");
    const ownFable = path.join(dir, "own_fable.json");
    const now = 1_750_000_000_000;

    const tel = createTelemetry({
      getProviders: async () => BASE_PROVIDERS(),
      getAgyPath: async () => null,
      paths: { claudeRl: path.join(dir, "none1"), fableRl: path.join(dir, "none2"), codexRl: path.join(dir, "none3"), codexSessions: path.join(dir, "none4"), ownClaudeRl: ownClaude, ownFableRl: ownFable, usageCache: null },
      now: () => now,
    });

    // Sonnet running on providerId "fable" emits 7d 72% -> MUST write ownClaudeRl, NEVER ownFableRl!
    tel.recordRateLimit("fable", { rateLimitType: "seven_day", utilization: 0.72, resetsAt: Math.round(now / 1000) + 86400 }, "claude-sonnet-5-5");
    assert.equal(fs.existsSync(ownFable), false, "Sonnet rate limit must NEVER create/corrupt ownFableRl");
    const clRead = readClaudeRateLimits(ownClaude, "claude");
    assert.equal(clRead.weeklyPct, 72);
    assert.equal(clRead.model, "claude-sonnet-5-5");

    // Deep Queen running Fable emits 7d 18% -> writes ownFableRl!
    tel.recordRateLimit("fable", { rateLimitType: "seven_day", utilization: 0.18, resetsAt: Math.round(now / 1000) + 86400 }, "claude-fable-5-2");
    const fbRead = readClaudeRateLimits(ownFable, "fable");
    assert.equal(fbRead.weeklyPct, 18);
    assert.equal(fbRead.model, "claude-fable-5-2");

    // Windows EBUSY retry in recordClaudeRateLimit & renameSyncWithRetry
    const rlFile = path.join(dir, "ebusy_rl.json");
    let renameTries = 0;
    const sleeps = [];
    const rec = recordClaudeRateLimit(
      rlFile,
      { rateLimitType: "five_hour", utilization: 0.45, resetsAt: Math.round(now / 1000) + 3600 },
      {
        model: "claude-opus-5-5",
        nowMs: now,
        renameOpts: {
          retries: 5, delayMs: 5,
          sleepImpl: (ms) => sleeps.push(ms),
          renameImpl: (src, dst) => {
            renameTries++;
            if (renameTries < 3) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
            fs.renameSync(src, dst);
          },
        },
      },
    );
    assert.ok(rec, "succeeded after transient EBUSY");
    assert.equal(renameTries, 3);
    assert.equal(sleeps.length, 2);
    assert.equal(readClaudeRateLimits(rlFile, "claude").fiveHPct, 45);
    assert.equal(typeof renameSyncWithRetry, "function");
  });
});

// ============================================================ 5. Git Worktree Hygiene, Conflict-Before-Commit & Project Write Lock
describe("5. Git Worktree Hygiene, Conflict-Before-Commit & Project Write Lock", () => {
  test("conflict check runs BEFORE committing inside worktree; fallback git identity works with no user.name/email", async () => {
    // Repo with NO git user.name / user.email configured anywhere
    const repo = await initRepo("wt-noid", { withIdentity: false });
    const data = tmp("wt-noid-data");
    const wt = createWorktreeManager({ dataDir: data });
    const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
    const prevSystem = process.env.GIT_CONFIG_NOSYSTEM;
    const emptyCfg = path.join(data, "empty.gitconfig");
    fs.writeFileSync(emptyCfg, "");
    process.env.GIT_CONFIG_GLOBAL = emptyCfg;
    process.env.GIT_CONFIG_NOSYSTEM = "1";
    try {
      // 1. Conflicting worktree edit: merge MUST refuse with 409 AND NOT commit onto wt.branch!
      const wConf = await wt.create(repo, "w_conf_1");
      const origWtHead = (await gitCmd(wConf.path, "rev-parse", "HEAD")).trim();
      writeF(wConf.path, "a.txt", "bee conflict version\n");
      writeF(repo, "a.txt", "main conflict version\n");
      await gitCmd(repo, "-c", "user.name=User", "-c", "user.email=u@example.invalid", "commit", "-q", "-am", "main edit");

      await assert.rejects(wt.merge(repo, "w_conf_1"), (e) => {
        assert.equal(e.status, 409);
        assert.deepEqual(e.conflicts, ["a.txt"]);
        return true;
      });
      assert.equal((await gitCmd(wConf.path, "rev-parse", "HEAD")).trim(), origWtHead, "refused merge did NOT commit onto wt.branch");
      assert.match(await gitCmd(wConf.path, "status", "--porcelain"), /M a\.txt/, "worktree pending change left untouched");

      // 2. Clean worktree merge with NO configured git identity -> succeeds using fallback Hivemind identity + removeAfter cleans up!
      const wClean = await wt.create(repo, "w_clean_2");
      writeF(wClean.path, "c.txt", "hello fallback identity\n");
      const m = await wt.merge(repo, "w_clean_2", { removeAfter: true });
      assert.equal(m.merged, true);
      assert.equal(m.cleanedUp, true);
      assert.equal(readF(repo, "c.txt"), "hello fallback identity\n");
      assert.equal(fs.existsSync(wClean.path), false, "merged worktree removed automatically");
      assert.doesNotMatch(await gitCmd(repo, "branch", "--list"), /hmd\/w_clean_2/, "merged branch deleted");

      // 3. pruneClean removes empty worktree & failed worktree, NEVER removes unmerged changes!
      const wEmpty = await wt.create(repo, "w_empty_3");
      const wFail = await wt.create(repo, "w_fail_4");
      writeF(wFail.path, "partial.txt", "failed bee junk\n");
      const pruned = await wt.pruneClean(repo, { failedOrStoppedIds: new Set(["w_fail_4"]) });
      assert.ok(pruned.pruned.includes("w_empty_3"), "0-diff empty worktree pruned");
      assert.ok(pruned.pruned.includes("w_fail_4"), "failed worktree pruned");
      assert.ok(pruned.kept.includes("w_conf_1"), "unmerged worktree NEVER auto-deleted");
      assert.equal(fs.existsSync(wEmpty.path), false);
      assert.equal(fs.existsSync(wFail.path), false);
      assert.equal(fs.existsSync(wConf.path), true);
    } finally {
      if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
      if (prevSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM; else process.env.GIT_CONFIG_NOSYSTEM = prevSystem;
    }
  });

  test("auto-prunes 0-diff/failed worktrees, includes git diff --stat in Queen review, and bases Round 2 rework off Round 1 worktree branch", async () => {
    const repo = await initRepo("wt-rework");
    const data = tmp("wt-rework-data");
    const store = makeStore(data);
    store.setProtocol("full_tilt");
    const proj = store.addProject({ name: "ReworkRepo", path: repo });
    const th = store.addThread({ projectId: proj.id, title: "Rework wt" });
    const worktrees = createWorktreeManager({ dataDir: data });

    const reviewPrompts = [];
    let round2SawRound1File = false;
    let qStep = 0;

    const orch = new Orchestrator({
      store, worktrees, launchStaggerMs: 0, maxReworkRounds: 2,
      getRouterState: async () => buildRouterState({
        providers: BASE_PROVIDERS(),
        priorities: { fable: "burn", claude: "burn", codex: "normal" },
        order: ["claude", "codex", "fable"],
        protocol: store.getProtocol(),
      }),
      runners: {
        startRun(opts) {
          if (opts.provider.id === "fable") {
            qStep++;
            if (opts.prompt.includes("## Worker results")) reviewPrompts.push(opts.prompt);
            if (qStep === 1) {
              return {
                runId: "q1", pid: 1,
                promise: Promise.resolve({
                  ok: true,
                  text: queenReply("R1", [
                    { name: "Feature bee", task: "create round1 file", taskType: "code" },
                    { name: "Noop bee", task: "inspect only noop", taskType: "code" },
                  ]),
                  steps: [],
                }),
              };
            }
            if (qStep === 2) {
              return {
                runId: "q2", pid: 1,
                promise: Promise.resolve({
                  ok: true,
                  text: queenReply("R2 rework", [{ name: "Extend bee", task: "extend round1 file", taskType: "fix" }]),
                  steps: [],
                }),
              };
            }
            return { runId: "q3", pid: 1, promise: Promise.resolve({ ok: true, text: queenReply("Signed off.", [], { queenSignedOff: true, ops: [] }), steps: [] }) };
          }
          if (opts.prompt.includes("create round1 file")) {
            writeF(opts.cwd, "round1.txt", "line1 from round 1\n");
            return { runId: "w1", pid: 2, promise: Promise.resolve({ ok: true, code: 0, text: "created round1.txt\nℹ tests 5\nℹ pass 5\nℹ fail 0", steps: [] }) };
          }
          if (opts.prompt.includes("inspect only noop")) {
            // 0 diffs -> worktree should be auto-pruned!
            return { runId: "w2", pid: 3, promise: Promise.resolve({ ok: true, code: 0, text: "no changes needed", steps: [] }) };
          }
          if (opts.prompt.includes("extend round1 file")) {
            round2SawRound1File = fs.existsSync(path.join(opts.cwd, "round1.txt"));
            writeF(opts.cwd, "round2.txt", "line2 from round 2\n");
            return { runId: "w3", pid: 4, promise: Promise.resolve({ ok: true, code: 0, text: "extended round1\nℹ tests 6\nℹ pass 6\nℹ fail 0", steps: [] }) };
          }
          return { runId: "wx", pid: 5, promise: Promise.resolve({ ok: true, code: 0, text: "ok", steps: [] }) };
        },
        stopRun: async () => ({ ok: true }),
      },
    });

    await orch.handleMessage(th.id, "Build feature across two rounds");
    assert.equal(round2SawRound1File, true, "Round 2 rework worktree started from Round 1's branch and preserved round1.txt!");
    assert.ok(reviewPrompts.length >= 2);
    assert.match(reviewPrompts[0], /Git diff --stat:/, "Queen review includes real git diff --stat before merge");
    assert.match(reviewPrompts[0], /round1\.txt/, "diff --stat names changed file");
    assert.match(reviewPrompts[0], /exit 0/, "Queen review includes exit code");
    assert.match(reviewPrompts[0], /Test summary:[\s\S]*pass 5/, "Queen review includes extracted test summary");

    // Empty 0-diff worktree ("Noop bee") was automatically pruned; non-empty worktrees stay intact!
    const remaining = (await worktrees.list(repo)).worktrees;
    const noopWorker = store.state.workers.find((w) => w.name === "Noop bee");
    assert.ok(noopWorker.worktreeRemovedAt, "0-diff worktree auto-pruned");
    assert.ok(!remaining.some((w) => w.workerId === noopWorker.id));
    assert.ok(remaining.length >= 1, "unmerged non-empty worktrees preserved for user review/merge");
  });

  test("per-project write lock isolates concurrent single-bee threads on same project.path via worktree (or serializes when worktrees off)", async () => {
    const repo = await initRepo("proj-lock");
    const data = tmp("proj-lock-data");
    const store = makeStore(data);
    store.setProtocol("full_tilt");
    const proj = store.addProject({ name: "SharedRepo", path: repo });
    const th1 = store.addThread({ projectId: proj.id, title: "T1" });
    const th2 = store.addThread({ projectId: proj.id, title: "T2" });
    const worktrees = createWorktreeManager({ dataDir: data });
    const checkpoints = createCheckpointService();

    const cwds = {};
    const resolvers = {};
    const orch = new Orchestrator({
      store, worktrees, checkpoints, launchStaggerMs: 0,
      getRouterState: async () => buildRouterState({
        providers: BASE_PROVIDERS(),
        priorities: { claude: "burn", codex: "normal", fable: "burn" },
        order: ["claude", "codex", "fable"],
        protocol: store.getProtocol(),
      }),
      runners: {
        startRun(opts) {
          const tag = opts.prompt.includes("THREAD_ONE") ? "t1" : "t2";
          cwds[tag] = opts.cwd;
          writeF(opts.cwd, `${tag}.txt`, `${tag}\n`);
          return {
            runId: `r_${tag}`, pid: 1,
            promise: new Promise((resolve) => { resolvers[tag] = () => resolve({ ok: true, code: 0, text: `${tag} ok`, steps: [] }); }),
          };
        },
      },
    });

    // Thread 1 launches 1 writable bee (runs directly in repo); while still active, Thread 2 launches 1 writable bee on same repo!
    const p1 = orch.runWorkers({ threadId: th1.id, project: proj, items: [{ task: "THREAD_ONE edit", taskType: "code" }] });
    await waitFor(() => Boolean(resolvers.t1), { what: "thread 1 bee running" });
    const p2 = orch.runWorkers({ threadId: th2.id, project: proj, items: [{ task: "THREAD_TWO edit", taskType: "code" }] });
    await waitFor(() => Boolean(resolvers.t2), { what: "thread 2 bee running" });

    assert.equal(path.resolve(cwds.t1), path.resolve(repo), "first thread writes in repo");
    assert.notEqual(path.resolve(cwds.t2), path.resolve(repo), "second concurrent thread automatically isolated into a worktree");
    assert.ok(cwds.t2.startsWith(path.join(data, "worktrees")), "thread 2 cwd is inside managed worktrees dir");

    resolvers.t1();
    resolvers.t2();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1[0].ok, true);
    assert.equal(r2[0].ok, true);

    // With useGitWorktrees = false, two concurrent threads serialize cleanly (never overlap on disk)!
    store.setSafety({ useGitWorktrees: false });
    let activeDirect = 0; let maxDirect = 0;
    const orchSerial = new Orchestrator({
      store, worktrees, checkpoints, launchStaggerMs: 0, guardRetryMs: 20,
      getRouterState: async () => buildRouterState({
        providers: BASE_PROVIDERS(),
        priorities: { claude: "burn", codex: "normal", fable: "burn" },
        order: ["claude", "codex", "fable"],
        protocol: store.getProtocol(),
      }),
      runners: {
        startRun() {
          activeDirect++;
          maxDirect = Math.max(maxDirect, activeDirect);
          return {
            runId: `s_${Math.random()}`, pid: 1,
            promise: sleep(80).then(() => { activeDirect--; return { ok: true, code: 0, text: "ok", steps: [] }; }),
          };
        },
      },
    });
    await Promise.all([
      orchSerial.runWorkers({ threadId: th1.id, project: proj, items: [{ task: "S1", taskType: "code" }] }),
      orchSerial.runWorkers({ threadId: th2.id, project: proj, items: [{ task: "S2", taskType: "code" }] }),
    ]);
    assert.equal(maxDirect, 1, "without worktrees, per-project write lock serialized concurrent threads cleanly");
  });
});

// ============================================================ 6. Process Lifecycle, Watchdog & Shutdown Hardening
describe("6. Process Lifecycle, Watchdog & Shutdown Hardening", { timeout: 30_000 }, () => {
  after(() => { runners.resetLocalGate(); });

  test("spawnTracked awaits killProcessTree BEFORE resolving done on stall timeout", async () => {
    const pidFile = path.join(tmp("stall-await"), "gc.pid");
    const run = runners.spawnTracked(
      process.execPath,
      ["-e", `const c=require("node:child_process").spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore"});require("node:fs").writeFileSync(${JSON.stringify(pidFile)},String(c.pid));setInterval(()=>{},1000);`],
      { providerId: "dummy", stallTimeoutMs: 700 },
    );
    await waitFor(() => fs.existsSync(pidFile), { what: "grandchild spawned" });
    const grandchild = Number(fs.readFileSync(pidFile, "utf8"));
    const res = await run.done;
    assert.equal(res.stalled, true);
    assert.equal(runners.isRunActive(run.runId), false);
    // Process tree was awaited before fin(), so child & grandchild are ALREADY dead right when done resolves!
    assert.equal(pidAlive(run.pid), false, "child already dead when done resolves");
    assert.equal(pidAlive(grandchild), false, "grandchild already dead when done resolves");
  });

  test("runLocal / startRun local supports stallTimeoutMs + firstTokenGraceMs and releases localGate on hang", async () => {
    runners.resetLocalGate();
    const enc = new TextEncoder();
    const localProv = { id: "ollama", label: "Ollama", runner: "local", localKind: "ollama", baseUrl: "http://127.0.0.1:11434", model: "llama-demo" };

    // 1. Slow first token (120ms) within firstTokenGraceMs (400ms) -> succeeds even when stallTimeoutMs is 80ms!
    const slowOk = await runners.startRun({
      provider: localProv, prompt: "hi", stallTimeoutMs: 80, firstTokenGraceMs: 400,
      fetchImpl: async () => {
        await sleep(120);
        return {
          ok: true, status: 200,
          body: (async function* () {
            yield enc.encode(JSON.stringify({ message: { content: "hello " } }) + "\n");
            await sleep(30);
            yield enc.encode(JSON.stringify({ message: { content: "world" } }) + "\n");
          })(),
        };
      },
    }).promise;
    assert.equal(slowOk.ok, true);
    assert.equal(slowOk.text, "hello world");
    assert.equal(runners.localStatus().active, 0);

    // 2. Truly hung mid-stream local request -> aborts with stalled:true AND releases localGate!
    const hung = await runners.startRun({
      provider: localProv, prompt: "hi", stallTimeoutMs: 100, firstTokenGraceMs: 150,
      fetchImpl: async (_url, init) => ({
        ok: true, status: 200,
        body: {
          [Symbol.asyncIterator]() {
            let n = 0;
            return {
              next() {
                if (n++ === 0) return Promise.resolve({ value: enc.encode(JSON.stringify({ message: { content: "part1" } }) + "\n"), done: false });
                return new Promise((_, reject) => {
                  init.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
                });
              },
            };
          },
        },
      }),
    }).promise;
    assert.equal(hung.ok, false);
    assert.equal(hung.stalled, true);
    assert.match(hung.error, /stalled: no output/);
    assert.equal(runners.localStatus().active, 0, "localGate cleanly released after stall");
  });

  test("POSIX killProcessTree escalates SIGTERM -> SIGKILL after grace period", async () => {
    const signals = [];
    let alive = true;
    const r = await runners.killProcessTree(4242, {
      platform: "linux",
      graceMs: 80,
      killImpl: (target, sig) => {
        signals.push([target, sig]);
        if (sig === "SIGKILL") alive = false;
        if (sig === 0 && !alive) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
      },
    });
    assert.equal(r.ok, true);
    assert.equal(r.escalated, true);
    assert.ok(signals.some(([t, s]) => t === -4242 && s === "SIGTERM"));
    assert.ok(signals.some(([t, s]) => t === 4242 && s === "SIGTERM"));
    assert.ok(signals.some(([t, s]) => t === -4242 && s === "SIGKILL"));
    assert.ok(signals.some(([t, s]) => t === 4242 && s === "SIGKILL"));
  });

  test("server shutdown() bounds killAll() and flushes pending state.json before exit; close() flushes debounced state", async () => {
    const dir = tmp("shutdown-flush");
    const app = await startServer({
      port: 0, dataDir: path.join(dir, "state"), swarmStatePath: path.join(dir, "board.json"), homeDir: dir,
      accessToken: "shut-tok", startScheduler: false, liveSyncOptions: false, workTimerOptions: false,
      telemetryPaths: Object.fromEntries(["claudeRl", "fableRl", "codexRl", "codexSessions", "ownClaudeRl", "ownFableRl", "usageCache"].map((k) => [k, path.join(dir, "tel", k)])),
      discover: async () => ({ clis: {}, local: {}, providers: BASE_PROVIDERS() }),
      agyRunner: async () => ({ ok: false, providers: {}, buckets: {} }),
      hardwareOptions: { probe: async () => ({}), freemem: () => 32 * 1024 ** 3, gpuLiveProbe: async () => null },
      runners: { startRun: () => ({ runId: "r", promise: Promise.resolve({ ok: true, text: "", steps: [] }) }), stopRun: async () => ({ ok: true }), killAll: async () => [] },
    });
    app.store.upsertWorker({ id: "w_deb", status: "working", task: "x" });
    app.store.upsertWorker({ id: "w_deb", pid: 99999 }); // debounced non-transition update
    assert.equal(app.store.saveDirty, true);
    await app.close();
    assert.equal(app.store.saveDirty, false, "close() flushed debounced state");
    const reloaded = makeStore(path.join(dir, "state"));
    try {
      assert.equal(reloaded.state.workers.find((w) => w.id === "w_deb").pid, 99999, "debounced update persisted on close()");
    } finally { reloaded.close(); }

    const idxSrc = fs.readFileSync(path.join(ROOT, "server", "index.mjs"), "utf8");
    assert.match(idxSrc, /shutdown = async[\s\S]*?Promise\.race\(\[realRunners\.killAll\(\)[\s\S]*?app\.store\.flush\?\.\(\)/);
  });
});

// ============================================================ 7. Protocol-Switch Races, Sync Safety & Compaction/Sessions
describe("7. Protocol-Switch Races, Sync Safety & Compaction/Sessions", () => {
  test("mid-batch full_tilt -> normal drains queued bees sequentially instead of failing as blocked:protocol", async () => {
    const dir = tmp("proto-normal");
    const store = makeStore(dir);
    store.setProtocol("full_tilt");
    const th = store.addThread({ title: "Switch to normal" });

    let active = 0; let maxActiveAfterSwitch = 0; let switched = false;
    let releaseFirst;
    const orch = new Orchestrator({
      store, launchStaggerMs: 0, guardRetryMs: 15,
      getRouterState: async () => buildRouterState({
        providers: BASE_PROVIDERS(),
        priorities: { claude: "burn", codex: "normal", fable: "burn" },
        order: ["claude", "codex", "fable"],
        protocol: store.getProtocol(),
      }),
      runners: {
        startRun(opts) {
          active++;
          if (switched) maxActiveAfterSwitch = Math.max(maxActiveAfterSwitch, active);
          if (opts.prompt.includes("ITEM_1")) {
            return {
              runId: "r1", pid: 1,
              promise: new Promise((r) => {
                releaseFirst = () => { active--; r({ ok: true, code: 0, text: "1 ok", steps: [] }); };
              }),
            };
          }
          return {
            runId: `r_${Math.random()}`, pid: 2,
            promise: sleep(40).then(() => { active--; return { ok: true, code: 0, text: "ok", steps: [] }; }),
          };
        },
      },
    });

    // Limit to 1 slot briefly? No, use stagger/switch: switch protocol right after ITEM_1 starts!
    const p = orch.runWorkers({
      threadId: th.id,
      items: [{ task: "ITEM_1", taskType: "code" }, { task: "ITEM_2", taskType: "code" }, { task: "ITEM_3", taskType: "code" }],
    });
    await waitFor(() => Boolean(releaseFirst), { what: "ITEM_1 running" });
    store.setProtocol("normal");
    switched = true;
    await sleep(30);
    releaseFirst();
    const res = await p;
    assert.equal(res.length, 3);
    assert.ok(res.every((r) => r.ok), `all 3 bees completed cleanly: ${JSON.stringify(res.map((r) => [r.ok, r.reason]))}`);
    assert.ok(maxActiveAfterSwitch <= 1, "remaining bees drained sequentially under normal");
  });

  test("mid-batch wind_down lets active bee finish cleanly without emitting spurious switch_protocol card", async () => {
    const dir = tmp("proto-wind");
    const store = makeStore(dir);
    store.setProtocol("full_tilt");
    const th = store.addThread({ title: "Wind down" });

    let releaseFirst;
    const orch = new Orchestrator({
      store, launchStaggerMs: 0, guardRetryMs: 15,
      getRouterState: async () => buildRouterState({
        providers: BASE_PROVIDERS(),
        priorities: { claude: "burn", codex: "normal", fable: "burn" },
        order: ["claude", "codex", "fable"],
        protocol: store.getProtocol(),
      }),
      runners: {
        startRun(opts) {
          if (opts.provider.id === "fable") {
            const isRev = opts.prompt.includes("## Worker results");
            return {
              runId: "q", pid: 1,
              promise: Promise.resolve({
                ok: true,
                text: isRev ? queenReply("Reviewed.") : queenReply("Go.", [{ task: "W1", taskType: "code" }, { task: "W2", taskType: "code" }]),
                steps: [],
              }),
            };
          }
          if (opts.prompt.includes("W1")) {
            return { runId: "w1", pid: 2, promise: new Promise((r) => { releaseFirst = () => r({ ok: true, code: 0, text: "W1 done", steps: [] }); }) };
          }
          return { runId: "w2", pid: 3, promise: Promise.resolve({ ok: true, code: 0, text: "W2 done", steps: [] }) };
        },
      },
    });
    // Use launchStaggerMs so W1 starts before W2 enters launch lock, then flip to wind_down mid-batch!
    orch.launchStaggerMs = 60;
    const turn = orch.handleMessage(th.id, "Run two tasks");
    await waitFor(() => Boolean(releaseFirst), { what: "W1 running" });
    store.setProtocol("wind_down");
    await sleep(90);
    releaseFirst();
    await turn;

    const perms = store.getMessages(th.id).filter((m) => m?.meta?.permission?.kind === "switch_protocol");
    assert.equal(perms.length, 0, "mid-batch wind_down must NOT emit spurious switch_protocol card");
    const w1 = store.state.workers.find((w) => w.task === "W1");
    const w2 = store.state.workers.find((w) => w.task === "W2");
    assert.equal(w1.status, "done", "active bee W1 finished cleanly");
    assert.equal(w2.status, "stopped", "unstarted bee W2 stopped cleanly");
  });

  test("syncTick calls orchestrator.stopAllTurns on external end_now; writeSwarmState survives EBUSY/partial reads; setMessages clears cliSessions", async () => {
    const dir = tmp("sync-compact");
    const swarmPath = path.join(dir, "shared_swarm.json");
    fs.writeFileSync(swarmPath, JSON.stringify({ protocol: "normal", title: "My Hive", workers: [{ id: "ext1", status: "working" }] }));

    const app = await startServer({
      port: 0, dataDir: path.join(dir, "state"), swarmStatePath: swarmPath, homeDir: dir,
      accessToken: "sync-tok", startScheduler: false, liveSyncOptions: false, workTimerOptions: false, syncPollMs: 60_000,
      telemetryPaths: Object.fromEntries(["claudeRl", "fableRl", "codexRl", "codexSessions", "ownClaudeRl", "ownFableRl", "usageCache"].map((k) => [k, path.join(dir, "tel", k)])),
      discover: async () => ({ clis: {}, local: {}, providers: BASE_PROVIDERS() }),
      agyRunner: async () => ({ ok: false, providers: {}, buckets: {} }),
      hardwareOptions: { probe: async () => ({}), freemem: () => 32 * 1024 ** 3, gpuLiveProbe: async () => null },
      runners: {
        startRun: () => ({ runId: "r", promise: Promise.resolve({ ok: true, text: "", steps: [] }) }),
        listRuns: () => [],
        stopRun: async () => ({ ok: true }),
        killAll: async () => [],
      },
    });
    try {
      app.store.setSyncAntigravity(true);
      const th = app.store.addThread({ title: "Busy turn" });
      const fakeTurn = { id: "t1", threadId: th.id, stopped: false };
      app.orchestrator.turns.set(th.id, new Set([fakeTurn]));
      app.orchestrator.markBusy(th.id, 1);
      app.orchestrator.quotaPaused.set(th.id, { text: "resume me", options: {} });

      // External tool writes end_now into shared swarm state
      fs.writeFileSync(swarmPath, JSON.stringify({ protocol: "end_now", title: "My Hive", workers: [{ id: "ext1", status: "working" }] }));
      await app.syncTick();
      assert.equal(fakeTurn.stopped, true, "syncTick called stopAllTurns and stopped in-flight turn");
      assert.equal(app.orchestrator.quotaPaused.size, 0, "syncTick cleared quotaPaused");
      app.orchestrator.markBusy(th.id, -1);

      // writeSwarmState retry preserves existing keys despite transient EBUSY read & rename
      let readAttempts = 0; let renameAttempts = 0;
      app.store.writeSwarmState({ protocol: "normal" }, {
        retries: 5, delayMs: 5, sleepImpl: () => {},
        readImpl: (p, enc) => {
          readAttempts++;
          if (readAttempts < 3) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
          return fs.readFileSync(p, enc);
        },
        renameImpl: (s, d) => {
          renameAttempts++;
          if (renameAttempts < 2) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
          fs.renameSync(s, d);
        },
      });
      assert.equal(readAttempts, 3);
      assert.equal(renameAttempts, 2);
      const merged = readJsonWithRetry(swarmPath);
      assert.equal(merged.protocol, "normal");
      assert.equal(merged.title, "My Hive", "existing swarm state keys preserved");
      assert.equal(merged.workers.length, 1, "existing external workers preserved");

      // setMessages (Compact) clears cliSessions, resumeSessionId, and queenCtxHash
      app.store.setCliSession(th.id, "claude", "sess_old_12345");
      app.store.setCliSession(th.id, "direct:codex", "codex_old_98765");
      app.store.updateThread(th.id, { resumeSessionId: "imp_old_555", queenCtxHash: { rules: "r1", skills: "s1", session: "sess_old_12345" } });
      assert.equal(app.store.cliSessionFor(th.id, "claude"), "sess_old_12345");

      app.store.setMessages(th.id, [{ id: "m_comp", role: "system", text: "Compacted", meta: { compacted: true } }]);
      assert.equal(app.store.cliSessionFor(th.id, "claude"), null, "claude session cleared after compact");
      assert.equal(app.store.cliSessionFor(th.id, "direct:codex"), null, "direct session cleared after compact");
      assert.equal(app.store.getThread(th.id).resumeSessionId, null);
      assert.equal(app.store.getThread(th.id).queenCtxHash, undefined);
    } finally { await app.close(); }
  });

  test("local model context length flows from discovery -> contextModelHint() -> computeThreadContext()", async () => {
    const probed = await probeLocalEndpoint(
      { id: "lmstudio", kind: "openai", baseUrl: "http://127.0.0.1:1234" },
      {
        fetchImpl: async () => ({
          ok: true,
          json: async () => ({ data: [{ id: "qwen-coder-32k", context_length: 32_768 }, { id: "small-8k", max_context_length: 8192 }] }),
        }),
      },
    );
    assert.equal(probed.modelContextLengths["qwen-coder-32k"], 32_768);
    assert.equal(probed.modelContextLengths["small-8k"], 8192);

    const providers = buildProviders({ local: { lmstudio: probed } });
    assert.equal(providers.lmstudio.modelContextLengths["qwen-coder-32k"], 32_768);

    const dir = tmp("local-ctx");
    const store = makeStore(dir);
    const th = store.addThread({ title: "Local chat" });
    store.patchThread(th.id, { directModel: { providerId: "lmstudio", model: "qwen-coder-32k", label: "qwen-coder-32k", effort: null } });
    const orch = new Orchestrator({
      store,
      getRouterState: async () => buildRouterState({ providers }),
      getCachedProviders: () => providers,
      runners: { startRun: () => ({ runId: "r", promise: Promise.resolve({ ok: true, text: "", steps: [] }) }) },
    });
    const hint = orch.contextModelHint(store.getThread(th.id));
    assert.equal(hint.localContextLength, 32_768, "contextModelHint returned discovered local context length instead of null");

    const ctx = computeThreadContext({ thread: store.getThread(th.id), messages: [{ role: "user", text: "hi" }], autoCompactAt: "auto", modelHint: hint });
    assert.equal(ctx.limitTokens, 32_768, "auto-compact limit uses 32K instead of 400K fallback");
  });
});

// ============================================================ 8. Contain state.json Bloat & Blocking + Proof-Backed Sign-Off
describe("8. state.json Bloat Containment, Debounced Writes, Proof-Backed Review & Token Usage Sum", () => {
  test("persisted worker.steps capped to 60 compact steps (text_delta stripped + stepCount) & output capped to 64 KB while memory keeps full data", () => {
    const dir = tmp("bloat");
    const store = makeStore(dir);
    const bigOutput = "A".repeat(20_000) + "MIDDLE".repeat(12_000) + "Z".repeat(20_000); // > 100 KB
    const manySteps = [
      ...Array.from({ length: 200 }, (_, i) => ({ type: "text_delta", text: `tok${i}` })),
      ...Array.from({ length: 90 }, (_, i) => ({ type: "tool", name: "Read", detail: `file_${i}.mjs ` + "x".repeat(600) })),
    ];
    store.upsertWorker({ id: "w_big", status: "done", output: bigOutput, steps: manySteps });

    // In memory: FULL untruncated output and full steps preserved!
    const mem = store.getWorker("w_big");
    assert.equal(mem.output.length, bigOutput.length);
    assert.equal(mem.steps.length, 290);

    // On disk (state.json): bounded!
    const disk = JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
    const dw = disk.workers.find((w) => w.id === "w_big");
    assert.ok(dw.output.length <= WORKER_PERSIST_OUTPUT_MAX, `disk output ${dw.output.length} <= ${WORKER_PERSIST_OUTPUT_MAX}`);
    assert.equal(dw.outputTruncated, true);
    assert.equal(dw.outputChars, bigOutput.length);
    assert.equal(dw.steps.length, WORKER_PERSIST_STEPS_MAX, "disk steps capped to 60");
    assert.equal(dw.stepCount, 290, "total stepCount preserved");
    assert.ok(dw.steps.every((s) => s.type !== "text_delta" && s.type !== "text"), "raw text_delta bloat dropped from state.json");
    assert.ok(dw.steps.every((s) => String(s.detail || "").length <= 401), "per-step detail capped");
    assert.equal(compactWorkerForDisk(null), null);
  });

  test("rapid non-transition upsertWorker updates coalesce into debounced writes; status transitions flush immediately", async () => {
    const dir = tmp("debounce");
    const store = makeStore(dir, { saveDebounceMs: 80 });
    let saves = 0;
    const origSave = store.save.bind(store);
    store.save = () => { saves++; return origSave(); };

    // New worker -> immediate write (1)
    store.upsertWorker({ id: "w1", status: "working", task: "stream" });
    assert.equal(saves, 1);

    // 10 rapid streaming/metadata updates (same status "working") -> 0 immediate writes!
    for (let i = 0; i < 10; i++) {
      store.upsertWorker({ id: "w1", pid: 1000 + i, steps: [{ type: "tool", name: "Bash", detail: `cmd ${i}` }] });
    }
    assert.equal(saves, 1, "10 rapid non-transition updates coalesced without blocking event loop");
    assert.equal(store.saveDirty, true);

    // Wait for debounce -> exactly 1 coalesced flush (total 2)
    await sleep(120);
    assert.equal(saves, 2, "debounced timer flushed once");
    assert.equal(store.saveDirty, false);

    // Status transition ("working" -> "done") -> immediate flush (total 3)
    store.upsertWorker({ id: "w1", status: "done", output: "finished" });
    assert.equal(saves, 3, "status transition flushed immediately");
  });

  test("extractTestSummary & sumUsage: concrete proof extraction + cumulative token/cost sum across steer relaunches", async () => {
    const noisy = "Starting run...\n" + "log line\n".repeat(40) + "ℹ tests 18\nℹ pass 18\nℹ fail 0\nAll done.";
    const summary = extractTestSummary(noisy);
    assert.match(summary, /ℹ tests 18/);
    assert.match(summary, /ℹ pass 18/);
    assert.match(summary, /ℹ fail 0/);

    const summed = sumUsage(
      { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 300, cacheWriteTokens: 50, costUsd: 0.012, contextTokens: 1500 },
      { inputTokens: 500, outputTokens: 150, cacheReadTokens: 400, cacheWriteTokens: 0, costUsd: 0.008, contextTokens: 2100 },
    );
    assert.deepEqual(summed, { inputTokens: 1500, outputTokens: 350, cacheReadTokens: 700, cacheWriteTokens: 50, costUsd: 0.02, contextTokens: 2100 });

    // End-to-end steer follow-up accumulates usage instead of overwriting attempt 1
    const dir = tmp("steer-sum");
    const store = makeStore(dir);
    const th = store.addThread({ title: "Steer usage" });
    let runN = 0; let release1;
    const orch = new Orchestrator({
      store, launchStaggerMs: 0,
      getRouterState: async () => buildRouterState({ providers: BASE_PROVIDERS(), priorities: { claude: "burn" }, order: ["claude"], protocol: "normal" }),
      runners: {
        startRun() {
          runN++;
          if (runN === 1) {
            return {
              runId: "r1", pid: 1,
              promise: new Promise((r) => {
                release1 = () => r({ ok: true, code: 0, text: "step 1", steps: [], sessionId: "sess_abc", usage: { inputTokens: 400, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.01 } });
              }),
            };
          }
          return {
            runId: "r2", pid: 2,
            promise: Promise.resolve({ ok: true, code: 0, text: "step 2", steps: [], sessionId: "sess_abc", usage: { inputTokens: 600, outputTokens: 250, cacheReadTokens: 100, cacheWriteTokens: 0, costUsd: 0.02 } }),
          };
        },
        stopRun: async () => ({ ok: true }),
      },
    });
    const runP = orch.runWorkers({ threadId: th.id, items: [{ task: "Do work", taskType: "code" }] });
    await waitFor(() => Boolean(release1), { what: "attempt 1 running" });
    const wid = store.state.workers[0].id;
    await orch.steer(wid, { mode: "followup", text: "also verify edge cases" });
    release1();
    const [res] = await runP;
    assert.equal(runN, 2);
    assert.equal(res.usage.inputTokens, 1000, "steer summed inputTokens");
    assert.equal(res.usage.outputTokens, 350, "steer summed outputTokens");
    assert.equal(res.usage.cacheReadTokens, 100);
    assert.equal(res.usage.costUsd, 0.03, "steer summed costUsd");
    assert.equal(store.getWorker(wid).usage.inputTokens, 1000, "persisted worker record carries summed usage");
  });
});

// ============================================================ 9. v2.1.1 Exit-Drain, Failure Classification & Same-Provider Retry
describe("9. v2.1.1 Worker Exit-Drain, Failure Classification & Same-Provider Retry", () => {
  test("classifyWorkerFailure separates quota, stall, spawn_error, logic error, and user stops cleanly", () => {
    assert.equal(classifyWorkerFailure({ ok: true }), null);
    assert.equal(classifyWorkerFailure({ ok: false, userStopped: true, stalled: true }), null);
    assert.equal(classifyWorkerFailure({ ok: false, stopped: true, error: "429 rate limit" }), null);
    assert.equal(classifyWorkerFailure({ ok: false, error: "HTTP 429 too many requests: rate limit exceeded" }), "quota");
    assert.equal(classifyWorkerFailure({ ok: false, error: "quota exceeded for model" }), "quota");
    assert.equal(classifyWorkerFailure({ ok: false, stalled: true, error: "stalled: no output for 360s" }), "stall");
    assert.equal(classifyWorkerFailure({ ok: false, error: "stalled: no output for 60s" }), "stall");
    assert.equal(classifyWorkerFailure({ ok: false, error: "spawn codex ENOENT" }), "spawn_error");
    assert.equal(classifyWorkerFailure({ ok: false, error: "AssertionError: expected 1 to equal 2" }), "error");
    assert.equal(classifyWorkerFailure({ ok: false, error: "Build failed with 2 compile errors" }), "error");
  });

  test("spawnTracked finishes cleanly after child exit even when a background grandchild holds stdout open (no false stall)", async () => {
    const pidFile = path.join(tmp("exit-drain"), "grandchild.pid");
    // Parent spawns a sleeping grandchild that inherits stdout, prints done, and exits 0 immediately.
    const script = [
      `const { spawn } = require("node:child_process");`,
      `const fs = require("node:fs");`,
      `const gc = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: ["ignore", process.stdout, process.stderr], windowsHide: true, detached: true });`,
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid));`,
      `gc.unref();`,
      `console.log("PARENT_FINISHED_OK");`,
      `process.exit(0);`,
    ].join(" ");
    const lines = [];
    const t0 = Date.now();
    const h = runners.spawnTracked(process.execPath, ["-e", script], {
      stallTimeoutMs: 4000,
      exitDrainMs: 200,
      checkActivity: async () => false,
      onLine: (l) => lines.push(l),
    });
    let res;
    try {
      res = await h.done;
    } finally {
      try {
        const gcPid = Number(fs.readFileSync(pidFile, "utf8").trim());
        if (gcPid > 0) process.kill(gcPid);
      } catch { /* already gone */ }
    }
    const elapsed = Date.now() - t0;
    assert.equal(res.code, 0, "resolved cleanly with exit code 0");
    assert.equal(res.stalled, undefined, "must NOT be flagged as stalled after child exited");
    assert.ok(lines.includes("PARENT_FINISHED_OK"), "captured parent stdout line");
    assert.ok(elapsed < 2500, `resolved via exitDrainMs in ${elapsed}ms instead of waiting for 4000ms stall watchdog`);
  });

  test("spawnTracked markResult finishes cleanly when CLI emits final result but hangs open on lingering handles", async () => {
    const t0 = Date.now();
    let h;
    const lines = [];
    h = runners.spawnTracked(process.execPath, ["-e", `console.log(JSON.stringify({ type: "result", result: "all good" })); setTimeout(() => {}, 30000);`], {
      stallTimeoutMs: 4000,
      resultGraceMs: 250,
      checkActivity: async () => false,
      onLine: (l) => {
        lines.push(l);
        if (l.includes('"type":"result"')) h?.markResult?.();
      },
    });
    const res = await h.done;
    const elapsed = Date.now() - t0;
    assert.equal(res.code, 0, "resolved cleanly as code 0 after resultGraceMs");
    assert.equal(res.stalled, undefined, "must NOT be marked stalled once final result arrived");
    assert.ok(lines.some((l) => l.includes("all good")));
    assert.ok(elapsed < 2500, `resolved via resultGraceMs in ${elapsed}ms instead of 4000ms stall watchdog`);
  });

  test("single stall retries ONCE on the same provider (Claude Opus) before ever switching to #2; double stall then fails over; quota fails over immediately", async () => {
    const dir = tmp("same-prov-retry");
    const store = makeStore(dir);
    store.setProtocol("full_tilt");
    const th = store.addThread({ title: "Same provider retry" });

    // (a) Single stall on claude -> retries on claude with progress nudge and succeeds (never touches codex!)
    const callsA = [];
    const eventsA = [];
    const orchA = new Orchestrator({
      store, launchStaggerMs: 0,
      emit: (type, ev) => eventsA.push({ type, ...ev }),
      getRouterState: async () => buildRouterState({
        providers: BASE_PROVIDERS(),
        priorities: { fable: "burn", claude: "burn", codex: "normal", qwen: "save" },
        order: ["claude", "codex", "qwen", "fable"],
        protocol: "full_tilt",
      }),
      runners: {
        startRun(opts) {
          callsA.push({ providerId: opts.provider.id, prompt: opts.prompt });
          if (callsA.length === 1) {
            return {
              runId: "r_a1", pid: 1,
              promise: Promise.resolve({
                ok: false, code: null, stalled: true, text: "", steps: [], error: "stalled: no output for 360s",
                usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.01 },
              }),
            };
          }
          return {
            runId: "r_a2", pid: 2,
            promise: Promise.resolve({
              ok: true, code: 0, text: "finished cleanly on retry", steps: [],
              usage: { inputTokens: 200, outputTokens: 40, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.02 },
            }),
          };
        },
        stopRun: async () => ({ ok: true }),
      },
    });
    const resA = await orchA.runWorkers({ threadId: th.id, items: [{ name: "FPS bench", task: "Run FPS bench", taskType: "code" }] });
    assert.deepEqual(callsA.map((c) => c.providerId), ["claude", "claude"], "retried on claude instead of jumping to codex");
    assert.match(callsA[1].prompt, /previous attempt timed out after silence/i, "stall retry includes progress nudge");
    assert.equal(resA[0].ok, true);
    assert.equal(resA[0].providerId, "claude");
    assert.equal(resA[0].retriedSameProvider, true);
    assert.equal(resA[0].failoverFrom, undefined, "did not fail over to another provider");
    assert.equal(resA[0].usage.inputTokens, 300, "summed usage across attempt 1 + same-provider retry");
    assert.ok(eventsA.some((e) => e.type === "orchestrator" && e.phase === "worker_retry" && e.providerId === "claude" && e.kind === "stall"));

    // (b) Double stall on claude -> retries once on claude, then fails over to codex (and never touches SAVE qwen!)
    const callsB = [];
    const orchB = new Orchestrator({
      store, launchStaggerMs: 0,
      getRouterState: async () => buildRouterState({
        providers: BASE_PROVIDERS(),
        priorities: { fable: "burn", claude: "burn", codex: "normal", qwen: "save" },
        order: ["claude", "codex", "qwen", "fable"],
        protocol: "full_tilt",
      }),
      runners: {
        startRun(opts) {
          callsB.push(opts.provider.id);
          if (opts.provider.id === "claude") {
            return {
              runId: `r_b_${callsB.length}`, pid: 1,
              promise: Promise.resolve({
                ok: false, code: null, stalled: true, text: "", steps: [], error: "stalled: no output for 360s",
                usage: { inputTokens: 50, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.01 },
              }),
            };
          }
          return {
            runId: `r_b_${callsB.length}`, pid: 2,
            promise: Promise.resolve({
              ok: true, code: 0, text: "codex finished after double claude stall", steps: [],
              usage: { inputTokens: 150, outputTokens: 25, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.02 },
            }),
          };
        },
        stopRun: async () => ({ ok: true }),
      },
    });
    const resB = await orchB.runWorkers({ threadId: th.id, items: [{ name: "Double stall", task: "Run task", taskType: "code" }] });
    assert.deepEqual(callsB, ["claude", "claude", "codex"], "tried claude twice, then failed over to codex");
    assert.equal(resB[0].ok, true);
    assert.equal(resB[0].providerId, "codex");
    assert.equal(resB[0].failoverFrom, "claude");
    assert.equal(resB[0].usage.inputTokens, 250, "summed usage across all 3 attempts");

    // (c) Real quota/429 on claude -> skips same-provider retry and fails over straight to codex!
    const callsC = [];
    const orchC = new Orchestrator({
      store, launchStaggerMs: 0,
      getRouterState: async () => buildRouterState({
        providers: BASE_PROVIDERS(),
        priorities: { fable: "burn", claude: "burn", codex: "normal", qwen: "save" },
        order: ["claude", "codex", "qwen", "fable"],
        protocol: "full_tilt",
      }),
      runners: {
        startRun(opts) {
          callsC.push(opts.provider.id);
          if (opts.provider.id === "claude") {
            return { runId: "r_c1", pid: 1, promise: Promise.resolve({ ok: false, code: 1, text: "", steps: [], error: "HTTP 429 rate limit exceeded" }) };
          }
          return { runId: "r_c2", pid: 2, promise: Promise.resolve({ ok: true, code: 0, text: "ok on codex", steps: [] }) };
        },
        stopRun: async () => ({ ok: true }),
      },
    });
    const resC = await orchC.runWorkers({ threadId: th.id, items: [{ name: "Quota failover", task: "Run task", taskType: "code" }] });
    assert.deepEqual(callsC, ["claude", "codex"], "quota 429 failed over directly to #2 without retrying capped provider");
    assert.equal(resC[0].ok, true);
    assert.equal(resC[0].providerId, "codex");
  });
});
