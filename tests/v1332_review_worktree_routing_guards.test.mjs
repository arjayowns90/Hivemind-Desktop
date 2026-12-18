// v1.3.32 permanent guard tests for the 5 review/worktree/routing fixes:
// 1. reviewPrompt displays each worker's UNMERGED worktree branch + project-wide unmerged worktree list.
// 2. reviewPrompt displays each worker's routing reason and instruct Queen not to hold pre-approved releases for side questions.
// 3. finish() excludes newer user messages (at > turn.startedAt) from batchIds so they are never double-answered.
// 4. preferSafePoolsForLoops defaults to false (Model Controls drag order strictly followed on loops unless opted in).
// 5. Headless read-only agy Queen receives AGY_QUEEN_NO_TOOLS_NOTE so it never aborts with ReadFile permission denied.
// 6. Undo system message in server/index.mjs lists restored/removed file paths.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Orchestrator, AGY_QUEEN_NO_TOOLS_NOTE } from "../server/orchestrator.mjs";
import { DEFAULT_SAFETY } from "../server/runners.mjs";
import { DEFAULT_SAFETY as STORE_SAFETY } from "../server/state_store.mjs";
import { pickForTask } from "../server/router.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function makeStore() {
  const msgs = new Map([["t1", []]]);
  const workers = new Map();
  return {
    state: { settings: { safety: { ...DEFAULT_SAFETY } } },
    getProtocol: () => "full_tilt",
    getSafety: () => ({ ...DEFAULT_SAFETY }),
    getThread: (id) => (id === "t1" ? { id: "t1", mode: "turbo", projectId: "p1" } : null),
    getWorker: (id) => workers.get(id) || null,
    upsertWorker: (w) => { const n = { ...(workers.get(w.id) || {}), ...w }; workers.set(w.id, n); return n; },
    addMessage: (tid, m) => { const row = { id: `m_${(msgs.get(tid) || []).length + 1}`, at: Date.now(), ...m }; if (!msgs.has(tid)) msgs.set(tid, []); msgs.get(tid).push(row); return row; },
    getMessages: (tid) => msgs.get(tid) || [],
    updateMessageMeta: () => {},
  };
}

describe("v1.3.32 review, worktree & routing guards", () => {
  test("1. preferSafePoolsForLoops defaults to false in runner and store, and loops follow Model Controls drag order", () => {
    assert.equal(DEFAULT_SAFETY.preferSafePoolsForLoops, false);
    assert.equal(STORE_SAFETY.preferSafePoolsForLoops, false);
    const st = {
      protocol: "full_tilt",
      activeCount: 0,
      claudeActive: 0,
      order: ["claude", "gemini"],
      safety: { ...DEFAULT_SAFETY },
      providers: {
        claude: { id: "claude", runner: "claude", tier: "flagship", capabilities: ["code"], quotaGroup: "claude", prio: "normal", weeklyDelta: -20, available: true },
        gemini: { id: "gemini", runner: "agy", tier: "flagship", capabilities: ["code"], quotaGroup: "gemini", prio: "normal", weeklyDelta: -10, available: true },
      },
    };
    assert.equal(pickForTask("code", st, { loop: true }).providerId, "claude", "loop follows drag order by default");
    assert.equal(pickForTask("code", { ...st, safety: { ...DEFAULT_SAFETY, preferSafePoolsForLoops: true } }, { loop: true }).providerId, "gemini", "opt-in flag still demotes consumer claude");
  });

  test("2. reviewPrompt prints UNMERGED worktree branch, project-wide unmerged list, routing reason, and non-hold rule", () => {
    const orch = new Orchestrator({ store: makeStore(), getRouterState: async () => ({}), runners: {} });
    const prompt = orch.reviewPrompt({
      context: "ctx",
      userText: "Add sketch pad paste",
      results: [{
        workerId: "w_1",
        name: "Sketch pad paste",
        providerId: "claude",
        ok: true,
        reason: "#1 eligible under-pace in drag order",
        item: { task: "Add paste" },
        worktree: { branch: "hmd/w_1" },
        text: "Done.",
      }],
      unmergedWorktrees: [{ branch: "hmd/w_1", name: "Sketch pad paste" }, { branch: "hmd/w_old", name: "Old task" }],
    });
    assert.match(prompt, /Worktree: hmd\/w_1 \(UNMERGED/);
    assert.match(prompt, /Routing: #1 eligible under-pace in drag order/);
    assert.match(prompt, /Unmerged worktrees in this project/);
    assert.match(prompt, /hmd\/w_old \(Old task\)/);
    assert.match(prompt, /NEVER claim all features are ready to ship/);
    assert.match(prompt, /do NOT put the release on hold to ask an unrelated side question/);
    assert.match(prompt, /ignore any newer user message/i);
  });

  test("3. finish() excludes newer user messages arriving after turn.startedAt from batchIds", async () => {
    const store = makeStore();
    store.addMessage("t1", { role: "user", text: "original request", at: 1000 });
    const newer = store.addMessage("t1", { role: "user", text: "side question while bee ran", at: 5000 });
    let capturedExclude = null;
    const orch = new Orchestrator({
      store,
      getRouterState: async () => ({}),
      runners: {},
      worktrees: { list: async () => ({ worktrees: [{ workerId: "w_old", branch: "hmd/w_old" }] }) },
    });
    let capturedPrompt = "";
    orch.runQueen = async ({ buildPrompt }) => {
      capturedPrompt = await buildPrompt({ resuming: false, runHint: {} });
      return { ok: true, text: "REPLY_TO_USER:\nAll good.\n\nDISPATCH_PLAN:\n[]", providerId: "fable" };
    };
    const ctxFn = ({ excludeIds }) => { capturedExclude = excludeIds; return "ctx"; };
    ctxFn.commit = () => {};
    await orch.finish(
      "t1",
      { id: "p1", name: "Demo", path: ROOT },
      [{ workerId: "w_1", name: "Bee 1", providerId: "claude", ok: true, item: { task: "t" }, text: "ok" }],
      "original request",
      ctxFn,
      false,
      { id: "turn1", startedAt: 2000, stopped: false },
    );
    assert.ok(capturedExclude?.has(newer.id), "newer user message must be excluded from batch review history");
    assert.match(capturedPrompt, /hmd\/w_old/, "unmerged project worktree must appear in finish() reviewPrompt");
  });

  test("4. read-only agy Queen receives AGY_QUEEN_NO_TOOLS_NOTE so it never calls ReadFile", async () => {
    const store = makeStore();
    let seenPrompt = "";
    const orch = new Orchestrator({
      store,
      getRouterState: async () => ({}),
      runners: {
        startRun: ({ prompt }) => { seenPrompt = prompt; return { runId: "r1", pid: 1, promise: Promise.resolve({ ok: true, text: "ok" }) }; },
      },
    });
    await orch.runProvider({
      provider: { id: "gemini", runner: "agy", model: "gemini-4-neon" },
      prompt: "hello",
      cwd: ROOT,
      readOnly: true,
      role: "queen",
      workerId: "q_1",
      threadId: "t1",
      task: "plan",
    });
    assert.ok(seenPrompt.includes(AGY_QUEEN_NO_TOOLS_NOTE));
    assert.match(seenPrompt, /do NOT call `read_file`/);
  });

  test("5. server/index.mjs Undo message includes restored/removed filenames", () => {
    const idx = fs.readFileSync(path.join(ROOT, "server", "index.mjs"), "utf8");
    assert.match(idx, /Undid this turn's file changes:.*undoList/);
  });
});
