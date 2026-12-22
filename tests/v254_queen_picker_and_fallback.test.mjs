// v2.5.4 (WRK-19): Customizable Deep Queen Bee picker (settings.taskModels.queen) + native-CLI-first Queen &
// Fast Coordinator fallback + CLI version gate + effort forwarding + v2.5.3 custom-wizard upgrade migration.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildRouterState, pickForTask, pickQueen, pickCoordinator,
  TASK_MODEL_SLOTS, DEFAULT_QUEEN_MODEL, DEFAULT_COORDINATOR_MODEL,
} from "../server/router.mjs";
import { StateStore } from "../server/state_store.mjs";
import { Orchestrator, preferWarmQueenTier } from "../server/orchestrator.mjs";
import { applyModelOverlay } from "../server/model_updater.mjs";
import { buildRouting } from "../server/setup_defaults.mjs";
import { coordinatorRoutingHtml, scoutModelOptions, DEFAULT_QUEEN_SLOT } from "../web/settings_modal.js";
import { beesHtml } from "../web/bees_panel.js";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v254-queen-"));
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {} });

const BASE_PROVIDERS = () => ({
  fable: { id: "fable", runner: "claude", tier: "flagship", quotaGroup: "claude", model: "claude-fable-5-2", capabilities: ["queen", "plan", "review"], queenOnly: true, prio: "burn", available: true },
  claude: { id: "claude", runner: "claude", tier: "flagship", quotaGroup: "claude", model: "claude-opus-5-5", capabilities: ["code", "review", "read_heavy"], prio: "normal", available: true },
  gclaude: { id: "gclaude", runner: "agy", tier: "flagship", quotaGroup: "agy-3p", model: "claude-opus-5-5", capabilities: ["code", "review", "read_heavy"], prio: "normal", available: true },
  gemini: { id: "gemini", runner: "agy", tier: "flagship", quotaGroup: "agy-gemini", model: "gemini-4-neon", capabilities: ["code", "review", "read_heavy"], prio: "normal", available: true },
  codex: { id: "codex", runner: "codex", tier: "flagship", quotaGroup: "codex", model: "gpt-6.3-astra", capabilities: ["code", "review", "read_heavy"], prio: "normal", available: true },
});

describe("v2.5.4 Deep Queen Bee picker, native fallback & council-hardened fixes (WRK-19)", () => {
  test("StateStore defaults taskModels.queen to Opus 5.6 High, persists custom picks, and resets on null", () => {
    const dir = fs.mkdtempSync(path.join(tmpRoot, "store-"));
    const s = new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "shared.json") });
    assert.ok(TASK_MODEL_SLOTS.includes("queen"));
    assert.deepEqual(s.state.settings.taskModels.queen, { ...DEFAULT_QUEEN_MODEL });
    assert.deepEqual({ ...DEFAULT_QUEEN_MODEL }, { providerId: "claude", model: "claude-opus-5-6", effort: "high" });

    s.updateSettings({ taskModels: { queen: { providerId: "claude", model: "claude-fable-5-2", effort: "high" } } });
    const reloaded = new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "shared.json") });
    assert.deepEqual(reloaded.state.settings.taskModels.queen, { providerId: "claude", model: "claude-fable-5-2", effort: "high" });

    reloaded.updateSettings({ taskModels: { queen: null } });
    assert.deepEqual(reloaded.state.settings.taskModels.queen, { ...DEFAULT_QUEEN_MODEL });
  });

  test("v2.5.3 custom-wizard upgrade preserves an explicit non-Claude Queen when fable was parked on SAVE", () => {
    const dir = fs.mkdtempSync(path.join(tmpRoot, "migrate-"));
    const legacy = {
      order: ["codex", "claude", "gclaude", "fable"],
      priorities: { codex: "normal", claude: "normal", fable: "save" },
      settings: {
        onboarding: { completed: true, mode: "custom" },
        taskModels: { scout: { providerId: "claude", model: "claude-sonnet-5-5", effort: "medium" }, coordinator: { providerId: "codex", model: "", effort: "medium" } },
      },
    };
    fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(legacy), "utf8");
    const store = new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "shared.json") });
    assert.equal(store.state.settings.taskModels.queen.providerId, "codex");
    assert.equal(store.state.settings.taskModels.queen.effort, "high");
  });

  test("pickQueen honors Opus 5.6 High, routes Fable 5.2 strictly through fable seat (never bypassing SAVE or weekly cap)", () => {
    const st = buildRouterState({ providers: BASE_PROVIDERS(), order: ["gclaude", "claude", "gemini", "codex", "fable"], protocol: "normal" });
    const pOpus = pickQueen(st, DEFAULT_QUEEN_MODEL);
    assert.equal(pOpus.ok, true);
    assert.equal(pOpus.providerId, "claude");
    assert.equal(pOpus.model, "claude-opus-5-6");
    assert.equal(pOpus.effort, "high");

    // Healthy Fable -> uses dedicated `fable` seat
    const pFable = pickQueen(st, { providerId: "claude", model: "claude-fable-5-2", effort: "high" });
    assert.equal(pFable.ok, true);
    assert.equal(pFable.providerId, "fable");
    assert.equal(pFable.model, "claude-fable-5-2");

    // Fable on SAVE -> MUST fall back to Opus 5.6 on claude, NEVER run claude-fable-5-2 on claude!
    const stFableSave = buildRouterState({ providers: BASE_PROVIDERS(), priorities: { fable: "save", claude: "normal", codex: "normal" }, order: ["gclaude", "claude", "codex", "fable"] });
    const pSaveFb = pickQueen(stFableSave, { providerId: "claude", model: "claude-fable-5-2", effort: "high" });
    assert.equal(pSaveFb.ok, true);
    assert.equal(pSaveFb.providerId, "claude");
    assert.equal(pSaveFb.model, "claude-opus-5-6");
    assert.equal(pSaveFb.fallback, true);

    // Fable weekly capped at 99% -> MUST NOT run claude-fable-5-2 on claude
    const stFableCap = buildRouterState({ providers: BASE_PROVIDERS(), telemetry: { fable: { weeklyPct: 99, fiveHPct: 10 }, claude: { weeklyPct: 10, fiveHPct: 10 } }, order: ["gclaude", "claude", "codex", "fable"] });
    const pCapFb = pickQueen(stFableCap, { providerId: "claude", model: "claude-fable-5-2", effort: "high" });
    assert.equal(pCapFb.ok, true);
    assert.equal(pCapFb.providerId, "claude");
    assert.equal(pCapFb.model, "claude-opus-5-6");

    // Explicit null effort ("Model default") is preserved instead of coerced to "high"
    const pNullEff = pickQueen(st, { providerId: "codex", model: "gpt-6.3-astra", effort: null });
    assert.equal(pNullEff.effort, null);
  });

  test("applyModelOverlay marks claude-opus-5-6 blocked on claude.exe < 2.1.340 and pickQueen falls back to seat default", () => {
    const oldProvs = applyModelOverlay(BASE_PROVIDERS(), null, { cliVersions: { claude: "2.1.339" } });
    assert.ok(oldProvs.claude.blockedModels.includes("claude-opus-5-6"));
    const stOld = buildRouterState({ providers: oldProvs, order: ["claude", "codex", "fable"] });
    const pOld = pickQueen(stOld, DEFAULT_QUEEN_MODEL);
    assert.equal(pOld.ok, true);
    assert.equal(pOld.providerId, "claude");
    assert.equal(pOld.model, "", "falls back to seat's resolved Opus 5.5 default (non-explicit)");

    const newProvs = applyModelOverlay(BASE_PROVIDERS(), null, { cliVersions: { claude: "2.1.354" } });
    assert.equal(newProvs.claude.model, "claude-opus-5-6");
    assert.ok(!newProvs.claude.blockedModels?.includes("claude-opus-5-6"));
    const stNew = buildRouterState({ providers: newProvs, order: ["claude", "codex", "fable"] });
    const pNew = pickQueen(stNew, DEFAULT_QUEEN_MODEL);
    assert.equal(pNew.ok, true);
    assert.equal(pNew.providerId, "claude");
    assert.equal(pNew.model, "", "already auto-promoted to 5.6 -> non-explicit so noteUnsupportedModel stays active");
  });

  test("Queen fallback prefers native CLI ahead of #1 drag-order gclaude, honors exclude, and warns on agy last resort", () => {
    const stClaudeCap = buildRouterState({ providers: BASE_PROVIDERS(), telemetry: { claude: { weeklyPct: 99, fiveHPct: 10 }, fable: { weeklyPct: 8, fiveHPct: 10 } }, order: ["gclaude", "claude", "gemini", "codex", "fable"] });
    const r1 = pickForTask("queen", stClaudeCap, { queenSlot: DEFAULT_QUEEN_MODEL });
    assert.equal(r1.providerId, "fable");

    const st5hFull = buildRouterState({ providers: BASE_PROVIDERS(), telemetry: { claude: { fiveHPct: 99 }, fable: { fiveHPct: 99 }, codex: { weeklyPct: 50, fiveHPct: 10 } }, order: ["gclaude", "claude", "gemini", "codex", "fable"] });
    const r2 = pickForTask("queen", st5hFull, { queenSlot: DEFAULT_QUEEN_MODEL });
    assert.equal(r2.providerId, "codex");

    // Legacy unslotted pickForTask("queen", { exclude: ["fable", "claude"] }) must honor exclude
    const stExcl = buildRouterState({ providers: BASE_PROVIDERS(), order: ["gclaude", "claude", "codex", "fable"] });
    const rExcl = pickForTask("queen", stExcl, { exclude: ["fable", "claude"] });
    assert.equal(rExcl.providerId, "codex");

    // Google-only -> agy last resort works with warning
    const stAgyOnly = buildRouterState({ providers: BASE_PROVIDERS(), telemetry: { claude: { fiveHPct: 99 }, fable: { fiveHPct: 99 }, codex: { weeklyPct: 99 } }, order: ["gclaude", "gemini", "claude", "codex", "fable"] });
    const r3 = pickForTask("queen", stAgyOnly, { queenSlot: DEFAULT_QUEEN_MODEL });
    assert.equal(r3.providerId, "gclaude");
    assert.match(r3.warning || "", /no direct tools/i);

    // Dispatched `review` keeps normal drag order
    assert.equal(pickForTask("review", st5hFull).providerId, "gclaude");
  });

  test("Fast Coordinator spillover skips agy when native Queen is alive, but allows warned agy Medium on Google-only PCs", () => {
    const stNativeAlive = buildRouterState({ providers: BASE_PROVIDERS(), priorities: { claude: "save", codex: "save", fable: "burn", gclaude: "normal", gemini: "normal" }, order: ["gclaude", "gemini", "claude", "codex", "fable"] });
    assert.equal(pickCoordinator(stNativeAlive, DEFAULT_COORDINATOR_MODEL).ok, false);

    // Explicit Gemini Fast Coordinator still works
    assert.equal(pickCoordinator(stNativeAlive, { providerId: "gemini", model: "gemini-4-neon", effort: "medium" }).providerId, "gemini");

    // Google-only PC (zero native Queen seats available) -> warned agy Medium spillover
    const provGOnly = BASE_PROVIDERS();
    provGOnly.claude.available = false; provGOnly.fable.available = false; provGOnly.codex.available = false;
    const stGOnly = buildRouterState({ providers: provGOnly, order: ["gclaude", "gemini", "claude", "codex", "fable"] });
    const cpG = pickCoordinator(stGOnly, DEFAULT_COORDINATOR_MODEL);
    assert.equal(cpG.ok, true);
    assert.equal(cpG.providerId, "gclaude");
    assert.equal(cpG.effort, "medium");
    assert.match(cpG.warning || "", /no direct tools/i);
  });

  test("Orchestrator honors user-selected Deep Queen effort (low/medium), labels Fable cleanly, and keeps same-Claude Fast Coordinator working", async () => {
    const dir = fs.mkdtempSync(path.join(tmpRoot, "orch-"));
    const store = new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "shared.json") });
    store.updateSettings({ taskModels: { queen: { providerId: "claude", model: "claude-opus-5-6", effort: "low" } } });
    const calls = [];
    const orch = new Orchestrator({
      store, launchStaggerMs: 0,
      getRouterState: async () => buildRouterState({ providers: BASE_PROVIDERS(), priorities: { fable: "burn", claude: "normal", codex: "normal" }, order: ["claude", "codex", "fable"], protocol: "normal" }),
      runners: {
        startRun(opts) {
          calls.push({ id: opts.provider.id, model: opts.model ?? null, effort: opts.effort });
          return { runId: `q${calls.length}`, pid: null, promise: Promise.resolve({ ok: true, sessionId: `sess_${calls.length}`, text: "REPLY_TO_USER:\nDone.\n\nDISPATCH_PLAN:\n```json\n[]\n```", steps: [], providerId: opts.provider.id }) };
        },
      },
    });
    const th = store.addThread({ title: "effort-and-tier" });

    // Deep turn must forward configured `low` effort (not hardcoded "high")
    await orch.handleMessage(th.id, "Design a multi-step migration architecture");
    assert.equal(calls.at(-1).id, "claude");
    assert.equal(calls.at(-1).effort, "low");

    // Routine follow-up on same-Claude default Sonnet Fast Coordinator must still run fast tier (Fault Line A)
    await orch.handleMessage(th.id, "What's the status?");
    assert.equal(calls.at(-1).model, "claude-sonnet-5-5");
    assert.equal(calls.at(-1).effort, "medium");

    // Cross-CLI WRK-17 still stays warm (Gemini Neon Fast + Claude Deep)
    const warm = preferWarmQueenTier({ tier: "fast", reason: "routine" }, {
      fastProviderId: "gemini", fastRunner: "agy", deepProviderId: "claude", deepRunner: "claude",
      lastQueenProviderId: "claude", sessionFor: (r) => (r === "claude" ? "sess_1" : null),
    });
    assert.equal(warm.tier, "deep");

    // Fable Deep Queen renders friendly label "Fable 5.2 High", never raw "claude-fable-5-2 High"
    assert.equal(orch.deepQueenLabel("fable", "high", "claude-fable-5-2"), "Fable 5.2 High");
  });

  test("setup_defaults preserves existing Fable SAVE lock and custom worker order when Queen is claude", () => {
    const statuses = { claude: "detected", fable: "detected", codex: "detected", gclaude: "detected", gemini: "detected" };
    const r = buildRouting({ queen: "claude", workers: ["codex", "claude", "gclaude"], statuses, existingPriorities: { fable: "save", codex: "normal", claude: "normal" } });
    assert.equal(r.priorities.fable, "save", "must not un-mute user-parked fable:save");
    assert.equal(r.order[0], "codex", "must not override custom worker order by forcing claude to #1");
  });

  test("Settings › Routing HTML & Bees panel render friendly Deep Queen controls and labels", () => {
    assert.match(scoutModelOptions([], DEFAULT_QUEEN_SLOT), /Opus 5\.6 \(Claude Code\)/);
    const catalog = [{ cli: "claude", label: "Claude Code", models: [{ providerId: "claude", model: "claude-opus-5-6", label: "Opus 5.6", available: true }, { providerId: "claude", model: "claude-fable-5-2", label: "Fable 5.2", available: true }] }];
    const html = coordinatorRoutingHtml({ fastCoordinatorEnabled: true, taskModels: { queen: DEFAULT_QUEEN_SLOT } }, catalog);
    assert.match(html, /data-queen-model/);
    assert.match(html, /data-queen-effort/);
    assert.match(html, /data-queen-reset/);
    assert.match(html, /value="claude::claude-opus-5-6" selected/);
    assert.match(beesHtml([], { queenLabel: "Opus 5.6 High", queenProviderId: "claude", queenEffort: "high" }), /Opus 5\.6 High/);
  });
});
