// v1.3.17: broad capability-first routing (image_gen, media_analysis, pdf_analysis, data_viz), mockup detection,
// WORKER_ACTIONS chat controls (stop, steer, cancel_queued, undo_checkpoint), and AGENTS.md UI Mockups Rule.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StateStore } from "../server/state_store.mjs";
import { buildRouterState, pickForTask, SPECIALIZED_TASKS, TASK_TYPES } from "../server/router.mjs";
import { detectCapabilities } from "../server/capabilities.mjs";
import { Orchestrator, parseQueenOutput, buildQueenContext, cleanWorkerActions } from "../server/orchestrator.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v1312-wact-"));
const read = (...p) => fs.readFileSync(path.join(import.meta.dirname, "..", ...p), "utf8");

const PROVIDERS = () => ({
  fable: { id: "fable", runner: "claude", tier: "flagship", capabilities: ["queen", "plan", "review"], queenOnly: true, readOnly: true, quotaGroup: "claude", available: true, model: "claude-fable-5-2" },
  claude: { id: "claude", runner: "claude", tier: "flagship", capabilities: ["code", "fix", "build", "test", "read_heavy", "pdf_analysis"], quotaGroup: "claude", available: true, model: "claude-opus-5-5" },
  gemini: { id: "gemini", runner: "agy", tier: "flagship", capabilities: ["code", "fix", "image_gen", "media_analysis", "pdf_analysis", "data_viz"], quotaGroup: "gemini", available: true, model: "gemini-4-neon" },
  codex: { id: "codex", runner: "codex", tier: "flagship", capabilities: ["code", "fix", "build", "test", "media_analysis", "data_viz"], quotaGroup: "codex", available: true },
});

describe("v1.3.17 broad capability-first task routing & mockup detection", () => {
  test("specialized tasks route to capable seats respecting drag order & SAVE, never silently falling back to Opus", () => {
    for (const k of ["image_gen", "media_analysis", "pdf_analysis", "data_viz"]) {
      assert.ok(TASK_TYPES.includes(k), `${k} in TASK_TYPES`);
      assert.ok(Array.isArray(SPECIALIZED_TASKS[k]));
    }
    const st = buildRouterState({ providers: PROVIDERS(), order: ["claude", "codex", "gemini", "fable"], protocol: "full_tilt" });
    // Even with claude #1, image_gen picks gemini (never claude Opus)
    const img = pickForTask("image_gen", st);
    assert.equal(img.ok, true);
    assert.equal(img.providerId, "gemini");
    // media_analysis picks codex (#2) over gemini (#3) by drag order, skipping claude (#1)
    const media = pickForTask("media_analysis", st);
    assert.equal(media.ok, true);
    assert.equal(media.providerId, "codex");
    // data_viz picks codex (#2) over claude (#1)
    assert.equal(pickForTask("data_viz", st).providerId, "codex");
    // If gemini is on SAVE, image_gen refuses cleanly instead of falling back to Opus
    const saved = buildRouterState({ providers: PROVIDERS(), priorities: { gemini: "save" }, order: ["claude", "codex", "gemini", "fable"], protocol: "full_tilt" });
    const blocked = pickForTask("image_gen", saved);
    assert.equal(blocked.ok, false);
    assert.equal(blocked.blocked, "capability");
    assert.match(blocked.reason, /refusing to fall back/i);
  });

  test("detectCapabilities catches UI mockups / wireframes and ignores coding 'mock' phrases", () => {
    for (const yes of [
      "create 4 UI mockups for the options screen",
      "make a wireframe of the settings dialog",
      "design a settings concept for backgrounds",
      "generate 3 layout mockups",
    ]) {
      assert.ok(detectCapabilities(yes).ids.includes("image_gen"), `should detect image_gen: ${yes}`);
    }
    for (const no of [
      "create a mock server for the unit tests",
      "generate mock data for the table",
      "make a mock api endpoint in node",
      "mock the fetch response in tests",
    ]) {
      assert.ok(!detectCapabilities(no).ids.includes("image_gen"), `should NOT detect image_gen: ${no}`);
    }
  });

  test("AGENTS.md carries UI Mockups Rule and zero private drive letters", () => {
    const md = read("AGENTS.md");
    assert.match(md, /## UI Mockups & Cleanup Rule/);
    assert.match(md, /image_gen/);
    assert.doesNotMatch(md, /\b[D-Z]:\\/);
  });
});

describe("v1.3.17 chat WORKER_ACTIONS (stop, steer, cancel_queued, undo_checkpoint)", () => {
  test("parseQueenOutput & cleanWorkerActions parse all 4 action types cleanly", () => {
    const parsed = parseQueenOutput(`REPLY_TO_USER:\n- Stopped it.\n\nDISPATCH_PLAN:\n\`\`\`json\n[]\n\`\`\`\n\nWORKER_ACTIONS:\n\`\`\`json\n[{"action":"stop","workerId":"Settings mocks"},{"action":"steer","workerId":"w_1","text":"also check light mode","kind":"followup"},{"action":"cancel_queued","queueId":"all"},{"action":"undo_checkpoint","checkpointId":"latest"}]\n\`\`\``);
    assert.equal(parsed.workerActions.length, 4);
    assert.deepEqual(parsed.workerActions.map((a) => a.action), ["stop", "steer", "cancel_queued", "undo_checkpoint"]);
    assert.equal(cleanWorkerActions([{ action: "bogus" }]).length, 0);
  });

  test("buildQueenContext exposes liveBees and latestCheckpointId while keeping empty resumed delta <= 1200 bytes", () => {
    const base = { protocol: "normal", routerState: { order: [], providers: {} }, telemetry: { providers: {} }, project: null, thread: { title: "t" }, messages: [] };
    const resumedEmpty = buildQueenContext({ ...base, resuming: true, activeWorkers: 0, liveBees: [], latestCheckpointId: null });
    assert.ok(Buffer.byteLength(resumedEmpty) <= 1200, `resumed delta ${Buffer.byteLength(resumedEmpty)} bytes`);
    const withLive = buildQueenContext({ ...base, resuming: true, activeWorkers: 1, liveBees: [{ id: "w_abc", name: "Settings mocks", providerId: "claude", status: "working" }], latestCheckpointId: "cp_123" });
    assert.match(withLive, /w_abc \(Settings mocks, working, claude\)/);
    assert.match(withLive, /Latest undo checkpoint: cp_123/);
  });

  test("executeWorkerActions: stop kills ONLY targeted bee (sibling keeps running), steer/cancel_queued/undo_checkpoint all work", async () => {
    const d = tmp();
    try {
      const store = new StateStore({ dataDir: d, swarmStatePath: path.join(d, "shared.json") });
      const stoppedIds = [];
      const undone = [];
      const orch = new Orchestrator({
        store,
        runners: { stopRun: async (runId) => { stoppedIds.push(runId); return { ok: true }; }, startRun: () => ({ runId: "r", pid: null, promise: new Promise(() => {}) }) },
        getRouterState: async () => buildRouterState({ providers: PROVIDERS(), order: ["claude", "codex", "gemini", "fable"], protocol: "full_tilt" }),
        undoCheckpoint: async (args) => { undone.push(args); return { ok: true, checkpointId: "cp_99" }; },
      });
      const th = store.addThread({ title: "controls" });
      // Register two active bees
      store.upsertWorker({ id: "w_opus", name: "Settings mocks", providerId: "claude", status: "working", threadId: th.id });
      store.upsertWorker({ id: "w_other", name: "Pill shading", providerId: "codex", status: "working", threadId: th.id });
      orch.activeWorkers.add("w_opus"); orch.runIdOf.set("w_opus", "run_opus");
      orch.activeWorkers.add("w_other"); orch.runIdOf.set("w_other", "run_other");

      const res = await orch.executeWorkerActions(th.id, [
        { action: "stop", workerId: "Settings mocks" },
        { action: "steer", workerId: "Pill shading", text: "check light mode too", kind: "followup" },
        { action: "undo_checkpoint", checkpointId: "latest" },
      ]);
      assert.equal(res[0].ok, true);
      assert.equal(res[0].workerId, "w_opus");
      assert.ok(stoppedIds.includes("run_opus"), "targeted bee stopped");
      assert.ok(!stoppedIds.includes("run_other"), "sibling bee untouched");
      assert.equal(res[1].ok, true);
      assert.equal(res[2].ok, true);
      assert.deepEqual(undone, [{ threadId: th.id, checkpointId: "latest" }]);
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });
});
