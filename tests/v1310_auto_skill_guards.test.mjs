// v1.3.10 Automatic Engineering-Skill Activation & Proper-Fix Guard Mode (fully offline, synthetic temp dirs only):
//   1. Detects when the user flags a mistake, regression, side effect or messy workaround (isCorrectionTurn).
//   2. Automatically escalates correction turns to Deep Queen while keeping normal routine turns on Fast Coordinator.
//   3. Automatically injects PROPER_FIX_GUARD_RULES into BOTH Queen Bee and the dispatched coding worker so root-cause
//      diagnosis, sibling checks, and permanent automated guard/regression tests happen automatically without nagging.
//   4. Every coding worker also receives the concise root-cause + regression-test baseline inside WORKER_SPEED_RULES.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StateStore } from "../server/state_store.mjs";
import { buildRouterState } from "../server/router.mjs";
import {
  Orchestrator,
  buildQueenContext,
  chooseQueenTier,
  isCorrectionTurn,
  PROPER_FIX_GUARD_MARK,
  PROPER_FIX_GUARD_RULES,
  WORKER_SPEED_RULES,
} from "../server/orchestrator.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v1310-guards-"));

const PROVIDERS = () => ({
  fable: { id: "fable", runner: "claude", tier: "flagship", capabilities: ["queen", "plan", "review"], queenOnly: true, readOnly: true, quotaGroup: "claude", available: true, model: "claude-fable-5-2" },
  claude: { id: "claude", runner: "claude", tier: "flagship", capabilities: ["code", "fix", "build", "test", "read_heavy"], quotaGroup: "claude", available: true, model: "claude-opus-5-5" },
  codex: { id: "codex", runner: "codex", tier: "flagship", capabilities: ["code", "fix", "build", "test"], quotaGroup: "codex", available: true },
});

const QUEEN_TEXT = (dispatch = []) => `REPLY_TO_USER:\n- On it.\n\nDISPATCH_PLAN:\n\`\`\`json\n${JSON.stringify(dispatch)}\n\`\`\``;

describe("v1.3.10 automatic proper-fix & guard-test skill activation", () => {
  test("isCorrectionTurn detects mistake / regression / workaround feedback without false-triggering routine turns", () => {
    for (const bad of [
      "no, this is a mistake",
      "this is really bad, fix it properly",
      "you broke the sidebar width",
      "that glitch came back",
      "this is still broken after the update",
      "that's just a quick fix, do the proper fix",
      "I didn't ask for that side effect",
      "that workaround is messy, roll back and do it right",
    ]) {
      assert.equal(isCorrectionTurn(bad), true, `should trigger: ${bad}`);
      const tier = chooseQueenTier({ kind: "turn", text: bad, enabled: true });
      assert.equal(tier.tier, "deep", `should escalate to Deep Queen: ${bad}`);
      assert.match(tier.reason, /mistake|regression/i);
    }

    for (const normal of [
      "Rename the Save button to Save changes",
      "Add background panning animation options in Settings",
      "What's the status?",
      "Ship v1.3.10 now (bump, build signed installer, and push)",
      "Change the accent color to amber",
    ]) {
      assert.equal(isCorrectionTurn(normal), false, `should stay routine: ${normal}`);
      assert.equal(chooseQueenTier({ kind: "turn", text: normal, enabled: true }).tier, "fast", `should stay Fast Coordinator: ${normal}`);
    }
  });

  test("Queen context and baseline WORKER_SPEED_RULES enforce root-cause fixes + regression guard tests", () => {
    const ctx = buildQueenContext({ protocol: "normal", routerState: { providers: {}, order: [] } });
    assert.match(ctx, /Professional fix standard/i);
    assert.match(ctx, /true root cause/i);
    assert.match(ctx, /regression or guard test/i);
    assert.match(WORKER_SPEED_RULES, /NEVER apply a quick band-aid/i);
    assert.match(WORKER_SPEED_RULES, /regression\/guard test/i);
    assert.match(PROPER_FIX_GUARD_RULES, /root-cause-tracing/);
    assert.match(PROPER_FIX_GUARD_RULES, /architectural-fitness-guards/);
    assert.match(PROPER_FIX_GUARD_RULES, /Prefer a permanent guard test over adding prose to rules\.md/);
  });

  test("orchestrator: correction turn auto-injects PROPER_FIX_GUARD_RULES into BOTH Deep Queen and the coding worker; routine turn stays lean", async () => {
    const d = tmp();
    try {
      const store = new StateStore({ dataDir: d, swarmStatePath: path.join(d, "shared.json") });
      const prov = PROVIDERS();
      const runs = [];
      const startRun = ({ provider, model, effort, prompt }) => {
        runs.push({ id: provider.id, model: model ?? null, effort, prompt });
        const isQueen = provider.id === "fable";
        const isReview = isQueen && /## Worker results/.test(prompt);
        const dispatch = isQueen && !isReview ? [{ name: "Proper fix", task: "Fix the sidebar width cleanly", taskType: "fix" }] : [];
        return { runId: `r${runs.length}`, pid: null, promise: Promise.resolve({ ok: true, text: isQueen ? QUEEN_TEXT(dispatch) : "fixed with guard test", steps: [], providerId: provider.id }) };
      };
      const orch = new Orchestrator({
        store, launchStaggerMs: 0,
        runners: { startRun },
        getRouterState: async () => buildRouterState({ providers: prov, priorities: store.state.priorities, order: ["claude", "codex", "fable"], protocol: store.getProtocol(), safety: { ...store.getSafety(), apiKeyModeActive: false } }),
      });
      const th = store.addThread({ title: "auto-guard" });

      // 1. Routine turn: Fast Coordinator, no PROPER_FIX_GUARD_MARK bloat
      await orch.handleMessage(th.id, "Rename the Save button to Save changes");
      const routineQueen = runs[0];
      const routineWorker = runs[1];
      assert.equal(routineQueen.model, "claude-sonnet-5-5", "routine turn stays on Fast Coordinator");
      assert.ok(!routineQueen.prompt.includes(PROPER_FIX_GUARD_MARK), "routine Queen prompt stays lean");
      assert.ok(!routineWorker.prompt.includes(PROPER_FIX_GUARD_MARK), "routine worker stays lean");
      assert.match(routineWorker.prompt, /Fix the real root cause cleanly/, "routine worker still gets baseline professional fix rule");

      // 2. Correction turn: Deep Queen + PROPER_FIX_GUARD_RULES automatically injected into BOTH Queen and worker
      runs.length = 0;
      await orch.handleMessage(th.id, "No, this is a mistake — you broke the sidebar width again, stop doing quick fixes");
      const deepQueen = runs[0];
      const fixWorker = runs[1];
      assert.equal(deepQueen.id, "fable");
      assert.equal(deepQueen.model, null, "correction turn auto-escalates to Deep Queen");
      assert.equal(deepQueen.effort, "high");
      assert.ok(deepQueen.prompt.includes(PROPER_FIX_GUARD_MARK), "Deep Queen automatically receives PROPER_FIX_GUARD_RULES");
      assert.ok(fixWorker.prompt.includes(PROPER_FIX_GUARD_MARK), "dispatched fix worker automatically receives PROPER_FIX_GUARD_RULES");
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });
});
