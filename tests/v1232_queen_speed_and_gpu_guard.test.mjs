// v1.2.32 Queen speed & gaming upgrades (fully offline: fake runners, synthetic temp data dirs only):
//   1. Fast Coordinator vs Deep Queen: quick / routine turns run on the Fast Coordinator slot (settings.taskModels
//      .coordinator, default Claude Code Sonnet 5.5 Medium); /queen (/deep), complex plans, root-cause debugging, worker
//      failure recovery and release / wave sign-off reviews escalate to Deep Queen (Fable 5.2 High). Toggle OFF (settings
//      .fastCoordinatorEnabled = false) -> Deep Queen for every turn. Persisted + validated; the tier rides on the message.
//   2. Smart small-task batching guidance in the Queen's delegation rules.
//   3. Single consolidated batch review: a clean bee 1 of 2 never wakes the Queen; bee 2 wakes ONE review; a failing
//      bee wakes a review immediately while its siblings still run.
//   4. GPU-only anti-lockup guard: at 95 % VRAM (a game running) plain coding / build / test bees still start, while
//      gpu: true and Unreal / Blender / Ollama style jobs are held by maxVramPct. CPU / RAM guards still apply.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StateStore, DEFAULT_SAFETY, normalizeSafety } from "../server/state_store.mjs";
import { buildRouterState, parseSlash, pickCoordinator, DEFAULT_COORDINATOR_MODEL, TASK_MODEL_SLOTS } from "../server/router.mjs";
import { Orchestrator, buildQueenContext, parseQueenOutput, chooseQueenTier, scoutRule, BATCHING_RULE_MARK, CONSOLIDATED_REVIEW_MARK, WORKER_SPEED_MARK, WORKER_SPEED_RULES } from "../server/orchestrator.mjs";
import { checkHardwareGuards, isGpuItem, isHeavyItem, HardwareService, HARDWARE_GUARD_DEFAULTS } from "../server/hardware.mjs";

const GB = 1024 ** 3;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const read = (...p) => fs.readFileSync(path.join(import.meta.dirname, "..", ...p), "utf8");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v1232q-"));
async function waitFor(fn, { timeoutMs = 8000, what = "condition" } = {}) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

const PROVIDERS = () => ({
  fable: { id: "fable", runner: "claude", tier: "flagship", capabilities: ["queen", "plan", "review"], queenOnly: true, readOnly: true, quotaGroup: "claude", available: true, model: "claude-fable-5-2" },
  claude: { id: "claude", runner: "claude", tier: "flagship", capabilities: ["code", "fix", "build", "test", "read_heavy"], quotaGroup: "claude", available: true, model: "claude-opus-5-5" },
  codex: { id: "codex", runner: "codex", tier: "flagship", capabilities: ["code", "fix", "build", "test"], quotaGroup: "codex", available: true },
});
const QUEEN_TEXT = (dispatch = []) => `REPLY_TO_USER:\n- On it.\n\nDISPATCH_PLAN:\n\`\`\`json\n${JSON.stringify(dispatch)}\n\`\`\``;
const TEST_SPECS = { cpuModel: "Test CPU", cpuCores: 8, totalRamGb: 32, gpuModel: "Test GPU 16GB", vramTotalGb: 16, platform: "test", detectedAt: 1 };

function makeStore(d) {
  return new StateStore({ dataDir: d, swarmStatePath: path.join(d, "shared.json") });
}

describe("v1.2.32 Fast Coordinator vs Deep Queen", () => {
  test("tier selection: routine -> fast; /queen, complex plans, debugging, failures, sign-off -> deep; OFF -> deep", () => {
    const fast = (text, extra = {}) => chooseQueenTier({ text, enabled: true, ...extra });
    for (const t of ["hi", "What's the status?", "go full tilt", "Rename the Save button to Save changes", "any update on the bees?"]) {
      assert.equal(fast(t).tier, "fast", t);
    }
    assert.equal(fast("check this", { slash: parseSlash("/queen check this") }).tier, "deep", "explicit /queen");
    assert.equal(fast("check this", { slash: parseSlash("/deep check this") }).tier, "deep", "explicit /deep");
    assert.equal(parseSlash("/queen check this").text, "check this");
    assert.equal(parseSlash("/q fix it").provider, "qwen", "/q stays the Qwen worker shortcut");
    for (const t of [
      "Design the architecture for the new sync service",
      "Plan out a multi-step migration of the settings store",
      "Find the root cause of the crash when the dock closes",
      "Debug why the composer flickers on resize",
      "Do the final release sign-off for v1.2.32",
    ]) assert.equal(fast(t).tier, "deep", t);
    assert.equal(fast("x".repeat(900)).tier, "deep", "long multi-part request");
    assert.equal(fast("hi", { research: true }).tier, "deep", "deep research");
    // Reviews
    const clean = [{ ok: true }, { ok: true }];
    assert.equal(chooseQueenTier({ kind: "review", text: "tweak the button copy", results: clean, enabled: true }).tier, "fast", "routine clean review");
    const failed = chooseQueenTier({ kind: "review", text: "tweak the button copy", results: [{ ok: true }, { ok: false, error: "tests failed" }], enabled: true });
    assert.equal(failed.tier, "deep"); assert.match(failed.reason, /failure/);
    assert.equal(chooseQueenTier({ kind: "review", text: "ship the wave 3 release", results: clean, enabled: true }).tier, "deep", "release / wave sign-off");
    assert.equal(chooseQueenTier({ kind: "failure_review", text: "x", results: [], enabled: true }).tier, "deep");
    // Toggle off
    const off = chooseQueenTier({ text: "hi", enabled: false });
    assert.equal(off.tier, "deep"); assert.match(off.reason, /off/i);
  });

  test("settings: fastCoordinatorEnabled defaults ON, coordinator slot = Sonnet 5.5 Medium; persisted, validated, reset", () => {
    const d = tmp();
    try {
      const s = makeStore(d);
      assert.equal(s.state.settings.fastCoordinatorEnabled, true);
      assert.ok(TASK_MODEL_SLOTS.includes("coordinator"));
      assert.deepEqual(s.state.settings.taskModels.coordinator, { providerId: "claude", model: "claude-sonnet-5-5", effort: "medium" });
      assert.deepEqual({ ...DEFAULT_COORDINATOR_MODEL }, { providerId: "claude", model: "claude-sonnet-5-5", effort: "medium" });
      s.updateSettings({ fastCoordinatorEnabled: false, taskModels: { coordinator: { providerId: "codex", model: "o4-mini", effort: "low" } } });
      const again = makeStore(d);
      assert.equal(again.state.settings.fastCoordinatorEnabled, false);
      assert.deepEqual(again.state.settings.taskModels.coordinator, { providerId: "codex", model: "o4-mini", effort: "low" });
      assert.equal(again.state.settings.taskModels.scout.providerId, "claude", "scout slot untouched");
      again.updateSettings({ taskModels: { coordinator: null } });
      assert.deepEqual(again.state.settings.taskModels.coordinator, { ...DEFAULT_COORDINATOR_MODEL });
      assert.throws(() => again.updateSettings({ fastCoordinatorEnabled: "yes" }), /fastCoordinatorEnabled/);
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });

  test("pickCoordinator: same-CLI slot runs on the read-only Queen seat with the fast model; SAVE / missing -> null pick", () => {
    const st = buildRouterState({ providers: PROVIDERS(), order: ["claude", "codex", "fable"], protocol: "normal" });
    const p = pickCoordinator(st, DEFAULT_COORDINATOR_MODEL);
    assert.equal(p.ok, true); assert.equal(p.providerId, "fable"); assert.equal(p.model, "claude-sonnet-5-5"); assert.equal(p.effort, "medium");
    const cx = pickCoordinator(st, { providerId: "codex", model: "o4-mini", effort: "low" });
    assert.equal(cx.ok, true); assert.equal(cx.providerId, "codex"); assert.equal(cx.model, "o4-mini");
    const saved = buildRouterState({ providers: PROVIDERS(), priorities: { codex: "save" }, order: ["claude", "codex", "fable"], protocol: "normal" });
    assert.equal(pickCoordinator(saved, { providerId: "codex", model: "o4-mini", effort: "low" }).ok, false, "SAVE seat never used");
    assert.equal(pickCoordinator(st, { providerId: "nope", model: "", effort: null }).ok, false);
  });

  test("orchestrator: quick message -> Fast Coordinator; complex plan -> Deep Queen; toggle OFF -> Deep Queen; tier on the message", async () => {
    const d = tmp();
    try {
      const store = makeStore(d);
      const prov = PROVIDERS();
      const calls = [];
      const startRun = ({ provider, model, effort, readOnly }) => {
        calls.push({ id: provider.id, model: model ?? null, effort, readOnly });
        return { runId: `r${calls.length}`, pid: null, promise: Promise.resolve({ ok: true, text: QUEEN_TEXT(), steps: [], providerId: provider.id }) };
      };
      const orch = new Orchestrator({ store, runners: { startRun }, launchStaggerMs: 0,
        getRouterState: async () => buildRouterState({ providers: prov, priorities: store.state.priorities, order: ["claude", "codex", "fable"], protocol: store.getProtocol(), safety: { ...store.getSafety(), apiKeyModeActive: false } }) });
      const th = store.addThread({ title: "speed" });
      const lastQueen = () => store.getMessages(th.id).filter((m) => m.role === "queen").at(-1);

      await orch.handleMessage(th.id, "What's the status?");
      assert.deepEqual(calls.at(-1), { id: "fable", model: "claude-sonnet-5-5", effort: "medium", readOnly: true });
      assert.equal(lastQueen().meta.queenTier, "fast"); assert.match(lastQueen().meta.queenModel, /Sonnet 5\.5 Medium/);

      await orch.handleMessage(th.id, "Design the architecture for a multi-step plugin migration");
      assert.equal(calls.at(-1).id, "claude"); assert.equal(calls.at(-1).model, "claude-opus-5-6", "Deep Queen defaults to Opus 5.6 High"); assert.equal(calls.at(-1).effort, "high");
      assert.equal(lastQueen().meta.queenTier, "deep"); assert.match(lastQueen().meta.queenModel, /Opus 5\.6 High/);

      await orch.handleMessage(th.id, "/queen hi");
      assert.equal(lastQueen().meta.queenTier, "deep");

      store.updateSettings({ fastCoordinatorEnabled: false });
      await orch.handleMessage(th.id, "hi again");
      assert.equal(calls.at(-1).model, "claude-opus-5-6"); assert.equal(calls.at(-1).effort, "high");
      assert.equal(lastQueen().meta.queenTier, "deep"); assert.match(lastQueen().meta.tierReason, /off/i);
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });

  test("Settings markup: Fast Coordinator toggle + model / effort pickers sit next to Scout in Task Routing; badge shows the tier", () => {
    const src = read("web", "settings_modal.js");
    for (const s of ["data-fastcoord", "data-coord-model", "data-coord-effort", "data-coord-reset", "Fast Coordinator", "Deep Queen", "persist({ fastCoordinatorEnabled: e.target.checked })"]) assert.ok(src.includes(s), s);
    const routing = src.slice(src.indexOf('} else if (section === "routing") {'), src.indexOf('} else if (section === "voice") {'));
    assert.ok(routing.includes("coordinatorRoutingHtml") && routing.includes("scoutRoutingHtml"), "both inside the routing section");
    const app = read("web", "app.js");
    assert.ok(app.includes("queenTierBadge"), "Queen bubble footer shows Fast Coordinator / Deep Queen");
  });
});

describe("v1.2.32 smart small-task batching + single consolidated batch review", () => {
  test("Queen delegation rules carry the batching + consolidated review guidance", () => {
    const ctx = buildQueenContext({ protocol: "full_tilt", routerState: { providers: {}, order: [] } });
    assert.ok(ctx.includes(BATCHING_RULE_MARK), "batching rule present");
    assert.match(ctx, /ONE combined (worker )?bee/i);
    assert.match(ctx, /2-4 small related tweaks/);
    assert.match(ctx, /large, independent workstreams/);
    assert.ok(ctx.includes(CONSOLIDATED_REVIEW_MARK), "consolidated review note present");
  });

  async function batchRig() {
    const d = tmp();
    const store = makeStore(d);
    store.setProtocol("full_tilt");
    const prov = PROVIDERS();
    const queenRuns = []; const bees = new Map(); let beeN = 0;
    const dispatch = [{ name: "Bee one", task: "task one", taskType: "code" }, { name: "Bee two", task: "task two", taskType: "code" }];
    const startRun = ({ provider, readOnly, prompt }) => {
      if (readOnly) {
        queenRuns.push(prompt);
        const isReview = /## Worker results/.test(prompt);
        return { runId: `q${queenRuns.length}`, pid: null, promise: Promise.resolve({ ok: true, text: QUEEN_TEXT(isReview ? [] : dispatch), steps: [], providerId: provider.id }) };
      }
      const key = /task (one|two)/.exec(prompt)?.[1] || `x${++beeN}`;
      let finish; const promise = new Promise((r) => { finish = r; });
      bees.set(key, (ok) => finish(ok ? { ok: true, text: `${key} done`, steps: [], providerId: provider.id } : { ok: false, text: "", error: `${key} tests failed`, steps: [], providerId: provider.id }));
      return { runId: `w${key}`, pid: null, promise };
    };
    const orch = new Orchestrator({ store, runners: { startRun }, launchStaggerMs: 0,
      getRouterState: async () => buildRouterState({ providers: prov, priorities: store.state.priorities, order: ["claude", "codex", "fable"], protocol: store.getProtocol(), safety: { ...store.getSafety(), apiKeyModeActive: false } }) });
    const th = store.addThread({ title: "batch" });
    return { d, store, orch, th, queenRuns, bees };
  }

  test("bee 1 of 2 finishing cleanly does NOT wake the Queen; bee 2 wakes exactly ONE consolidated review", async () => {
    const rig = await batchRig();
    try {
      const turn = rig.orch.handleMessage(rig.th.id, "Do both tasks");
      await waitFor(() => rig.bees.size === 2, { what: "both bees running" });
      assert.equal(rig.queenRuns.length, 1, "only the planning turn so far");
      rig.bees.get("one")(true);
      await sleep(120);
      assert.equal(rig.queenRuns.length, 1, "a clean bee with a running sibling never wakes a review");
      rig.bees.get("two")(true);
      await turn;
      assert.equal(rig.queenRuns.length, 2, "exactly one consolidated review");
      const review = rig.queenRuns[1];
      assert.ok(review.includes("Bee one") && review.includes("Bee two"), "the review covers the whole batch");
      assert.ok(review.includes(CONSOLIDATED_REVIEW_MARK));
      const reviews = rig.store.getMessages(rig.th.id).filter((m) => m.role === "queen" && m.meta?.review);
      assert.equal(reviews.length, 1);
    } finally { fs.rmSync(rig.d, { recursive: true, force: true }); }
  });

  test("a failing bee wakes a Deep Queen review immediately while its sibling still runs; the rest is reviewed once at the end", async () => {
    const rig = await batchRig();
    try {
      const turn = rig.orch.handleMessage(rig.th.id, "Do both tasks");
      await waitFor(() => rig.bees.size === 2, { what: "both bees running" });
      rig.bees.get("one")(false);
      await waitFor(() => rig.queenRuns.length === 2, { what: "immediate failure review" });
      assert.match(rig.queenRuns[1], /Bee one/); assert.doesNotMatch(rig.queenRuns[1], /### Bee two/, "only the failed bee so far");
      assert.match(rig.queenRuns[1], /still running/);
      const early = rig.store.getMessages(rig.th.id).filter((m) => m.role === "queen" && m.meta?.failureReview);
      assert.equal(early.length, 1); assert.equal(early[0].meta.queenTier, "deep");
      rig.bees.get("two")(true);
      await turn;
      assert.equal(rig.queenRuns.length, 3, "one consolidated review for the remaining bee");
      assert.match(rig.queenRuns[2], /### Bee two/); assert.doesNotMatch(rig.queenRuns[2], /### Bee one/, "the failed bee is not reviewed twice");
      const workerMsgs = rig.store.getMessages(rig.th.id).filter((m) => m.role === "worker");
      assert.equal(workerMsgs.length, 2, "each bee's result is posted once");
    } finally { fs.rmSync(rig.d, { recursive: true, force: true }); }
  });
});

describe("v1.2.32 GPU-only anti-lockup guard (gaming never stalls coding / build bees)", () => {
  const GAMING = { freeRamGb: 20, cpuPct: 35, gpuPct: 97, vramPct: 95 };

  test("GPU task classification: explicit gpu flag + Unreal / Blender / local LLM / CUDA / ComfyUI / NVENC heuristics", () => {
    for (const task of ["Run UnrealEditor-Cmd BuildCookRun for the shipping build", "Package the UE5 project", "Render the Blender scene", "Benchmark the model with Ollama",
      "Load the model in LM Studio", "Train the PyTorch model on CUDA", "Fine-tune with ROCm", "Run the ComfyUI workflow", "Generate images with Stable Diffusion", "Encode the trailer with h264_nvenc"]) {
      assert.equal(isGpuItem({ task, taskType: "build" }), true, task);
    }
    assert.equal(isGpuItem({ task: "Fix the login form", taskType: "code", gpu: true }), true, "explicit flag");
    for (const task of ["npm test", "cargo build --release", "Run the tauri build", "Fix the CSS of the dock", "node --test tests/*.test.mjs"]) {
      assert.equal(isGpuItem({ task, taskType: "test" }), false, task);
    }
    assert.equal(isGpuItem({ task: "Summarize the Blender docs", taskType: "summarize", readOnly: true }), false, "read-only doc work is never GPU");
    assert.equal(isGpuItem({ task: "Render the Blender scene", taskType: "build", gpu: false }), false, "explicit gpu: false wins");
    assert.equal(isHeavyItem({ task: "Render the Blender scene", taskType: "code" }), true, "GPU work is also heavy (single heavy slot)");
    assert.equal(parseQueenOutput('DISPATCH_PLAN:\n```json\n[{"task":"bake lighting","taskType":"build","gpu":true}]\n```').dispatch[0].gpu, true);
  });

  test("95 % VRAM + plenty of RAM / CPU: coding / build / test ALLOWED; gpu / Unreal / Blender / Ollama HELD by maxVramPct", () => {
    const s = { ...DEFAULT_SAFETY };
    for (const item of [{ task: "Fix the dock bug", taskType: "code" }, { task: "cargo build", taskType: "build" }, { task: "npm test", taskType: "test" }, { task: "npx tauri build", taskType: "build", heavy: true }]) {
      const r = checkHardwareGuards(s, GAMING, { isHeavy: isHeavyItem(item), isGpu: isGpuItem(item) });
      assert.deepEqual(r, { ok: true }, item.task);
    }
    for (const item of [{ task: "lightmaps", taskType: "build", gpu: true }, { task: "Unreal BuildCookRun", taskType: "build" }, { task: "Render the Blender scene", taskType: "code" }, { task: "Run the eval with Ollama", taskType: "code" }]) {
      const r = checkHardwareGuards({ ...s, maxGpuPct: 100 }, GAMING, { isHeavy: isHeavyItem(item), isGpu: isGpuItem(item) });
      assert.equal(r.ok, false, item.task); assert.equal(r.guard, "maxVramPct"); assert.match(r.reason, /VRAM at 95% \(> maxVramPct 85%\)/);
    }
    assert.equal(checkHardwareGuards(s, GAMING, { isGpu: true }).guard, "maxGpuPct", "GPU load guard still holds GPU jobs");
    assert.equal(checkHardwareGuards(s, GAMING, { isLocal: true }).guard, "maxGpuPct", "local models still held");
  });

  test("RAM and CPU guards still hold CPU-heavy work; maxCpuPct is validated and defaults to 95", () => {
    assert.equal(DEFAULT_SAFETY.maxCpuPct, 95); assert.equal(HARDWARE_GUARD_DEFAULTS.maxCpuPct, 95);
    const s = { ...DEFAULT_SAFETY };
    assert.equal(checkHardwareGuards(s, { ...GAMING, freeRamGb: 3 }, { isHeavy: true }).guard, "minFreeRamGb");
    const cpu = checkHardwareGuards(s, { ...GAMING, cpuPct: 99 }, { isHeavy: true });
    assert.equal(cpu.guard, "maxCpuPct"); assert.match(cpu.reason, /CPU at 99% \(> maxCpuPct 95%\)/);
    assert.equal(checkHardwareGuards(s, { ...GAMING, cpuPct: 99 }, {}).ok, true, "light / cloud chat bees never held by CPU");
    assert.equal(checkHardwareGuards({ ...s, maxCpuPct: 100 }, { ...GAMING, cpuPct: 99 }, { isHeavy: true }).ok, true, "100 = off");
    for (const v of [49, 101, 90.5, "90"]) assert.throws(() => normalizeSafety({ maxCpuPct: v }), /maxCpuPct/);
    assert.equal(normalizeSafety({ maxCpuPct: 80 }).maxCpuPct, 80);
  });

  test("HardwareService: a build at 95 % VRAM never probes or waits on the GPU; a gpu job does and is held", async () => {
    let probes = 0;
    const hw = new HardwareService({ probe: async () => TEST_SPECS, freemem: () => 20 * GB, totalmem: () => 32 * GB, cpuReader: () => 30, guardCpuReader: () => 30,
      gpuLiveProbe: async () => { probes++; return { gpuPct: 60, vramUsed: 15.2 * GB }; }, gpuCacheMs: 0 });
    await hw.ready;
    const build = await hw.check(DEFAULT_SAFETY, { isHeavy: true, isGpu: false });
    assert.equal(build.ok, true); assert.equal(probes, 0, "CPU build never reads the GPU");
    const gpu = await hw.check(DEFAULT_SAFETY, { isHeavy: true, isGpu: true });
    assert.equal(gpu.ok, false); assert.equal(gpu.guard, "maxVramPct"); assert.equal(probes, 1);
  });

  test("orchestrator: while a game holds 95 % VRAM, a test bee launches and an Unreal cook bee is held back", async () => {
    const d = tmp();
    try {
      const store = makeStore(d);
      const prov = PROVIDERS();
      const hw = new HardwareService({ probe: async () => TEST_SPECS, freemem: () => 20 * GB, totalmem: () => 32 * GB, cpuReader: () => 30, guardCpuReader: () => 30,
        gpuLiveProbe: async () => ({ gpuPct: 40, vramUsed: 15.2 * GB }), gpuCacheMs: 0 });
      let started = 0;
      const orch = new Orchestrator({ store, launchStaggerMs: 0, guardRetryMs: 15, guardMaxWaitMs: 150,
        checkGuards: (o) => hw.check(store.getSafety(), o),
        runners: { startRun: ({ provider }) => { started++; return { runId: "r", pid: null, promise: Promise.resolve({ ok: true, text: "ok", steps: [], providerId: provider.id }) }; } },
        getRouterState: async () => buildRouterState({ providers: prov, order: ["claude", "codex", "fable"], protocol: store.getProtocol(), safety: { ...store.getSafety(), apiKeyModeActive: false } }) });
      const r1 = await orch.runWorkers({ threadId: null, items: [{ task: "Run node --test tests/*.test.mjs", taskType: "test" }] });
      assert.equal(r1[0].ok, true, "test bee ran during gaming"); assert.equal(started, 1);
      const r2 = await orch.runWorkers({ threadId: null, items: [{ task: "UnrealEditor-Cmd BuildCookRun the game", taskType: "build" }] });
      assert.equal(r2[0].blocked, true); assert.match(r2[0].reason, /VRAM at 95% .*maxVramPct 85/); assert.equal(started, 1);
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });

  test("Settings › Hardware shows all four thresholds with the GPU-only note; Queen context explains the split", () => {
    const src = read("web", "settings_modal.js");
    const hwSec = src.slice(src.indexOf('} else if (section === "hardware") {'), src.indexOf('} else if (section === "clis") {'));
    for (const k of ['num("minFreeRamGb"', 'num("maxCpuPct"', 'num("maxGpuPct"', 'num("maxVramPct"']) assert.ok(hwSec.includes(k), k);
    assert.match(hwSec, /GPU \/ VRAM limits apply only to GPU-heavy jobs/);
    const ctx = buildQueenContext({ protocol: "normal", routerState: { providers: {}, order: [] }, hardware: { specs: TEST_SPECS, live: {}, guards: { ...HARDWARE_GUARD_DEFAULTS }, heavyActive: 0 } });
    assert.match(ctx, /maxCpuPct 95/); assert.match(ctx, /"gpu": true/);
  });
});

describe("v1.3.9 fast routine ship/push & worker speed discipline", () => {
  test("routine ship/push/build confirmations stay on Fast Coordinator; sign-off, wave review and failures stay on Deep Queen", () => {
    const clean = [{ ok: true }];
    for (const t of [
      "Ship v1.3.9 now (bump, build signed installer, and push)",
      "ship it",
      "build and push v1.3.9",
      "push the release",
    ]) {
      assert.equal(chooseQueenTier({ text: t, enabled: true }).tier, "fast", `turn: ${t}`);
      assert.equal(chooseQueenTier({ kind: "review", text: t, results: clean, enabled: true }).tier, "fast", `clean review: ${t}`);
      assert.equal(chooseQueenTier({ kind: "review", text: t, results: [{ ok: false, error: "build failed" }], enabled: true }).tier, "deep", `failed review: ${t}`);
    }
    assert.equal(chooseQueenTier({ text: "Do the release sign-off for v1.3.9", enabled: true }).tier, "deep");
    assert.equal(chooseQueenTier({ kind: "review", text: "final review of wave 2", results: clean, enabled: true }).tier, "deep");
  });

  test("scoutRule skips scouts for small 1-8 file tasks and launchWorker injects WORKER_SPEED_RULES only into non-scout workers", async () => {
    const sr = scoutRule(true, "Sonnet 5.5 Medium");
    assert.match(sr, /Do NOT spawn a scout for small or medium scoped fixes or features \(1-8 files\)/);
    assert.match(WORKER_SPEED_RULES, /NEVER launch headless Chrome/);
    assert.match(WORKER_SPEED_RULES, /NEVER run the full repo test suite/);
    assert.match(WORKER_SPEED_RULES, /NEVER call sleep\/schedule timers/);
    assert.match(WORKER_SPEED_RULES, /NEVER re-run test suites that already passed/);

    const d = tmp();
    try {
      const store = makeStore(d);
      const prov = PROVIDERS();
      const prompts = [];
      const orch = new Orchestrator({
        store, launchStaggerMs: 0,
        runners: { startRun: ({ provider, prompt }) => { prompts.push(prompt); return { runId: `r${prompts.length}`, pid: null, promise: Promise.resolve({ ok: true, text: "ok", steps: [], providerId: provider.id }) }; } },
        getRouterState: async () => buildRouterState({ providers: prov, order: ["claude", "codex", "fable"], protocol: store.getProtocol(), safety: { ...store.getSafety(), apiKeyModeActive: false } }),
      });
      await orch.runWorkers({ threadId: null, items: [{ task: "Fix button spacing", taskType: "fix" }] });
      assert.ok(prompts[0].includes(WORKER_SPEED_MARK), "coding worker receives WORKER_SPEED_RULES");
      await orch.runWorkers({ threadId: null, items: [{ task: "Scan repo", taskType: "scout", role: "scout", readOnly: true }] });
      assert.ok(!prompts[1].includes(WORKER_SPEED_MARK), "scout bee stays lean without coding speed block");
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });
});
