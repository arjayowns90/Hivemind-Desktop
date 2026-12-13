// v1.2.24 full 1:1 parity audit regression suite:
// 1. Kernel Job Object reaping (reapTree: true) on every bee run; terminal.mjs keeps reapTree: false
// 2. Tray close notification when bees are busy + "Stop All Bees & Exit" tray menu item
// 3. END NOW hard stop race fix (stopAllTurns before killAll)
// 4. FULL TILT Queen auto-rework loop (while NORMAL stays suggested-only)
// 5. Quota-reset auto-resume (resumeQuotaPaused wired into scheduleResetWake)
// 6. Pending permission cards pause drainQueue + composer jump banner
// 7. Auto-loaded skill SKILL.md paths in extensionsSummary
// 8. Multi-folder projects (extraFolders in state_store, API, planned.md discovery, orchestrator, UI)
// 9. Instant background patterns & custom images auto-adjusting opaque panelAlpha to 84%
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { StateStore } from "../server/state_store.mjs";
import { Orchestrator, buildQueenContext } from "../server/orchestrator.mjs";
import { extensionsSummary } from "../server/extensions.mjs";
import { startServer } from "../server/index.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

function tmpDir(prefix = "hmd-audit-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// Project/extra folders outside AppData (since cleanPermissionPath blocks AppData on Windows).
function tmpWorkspaceDir(prefix = "hmd-audit-ws-") {
  return fs.mkdtempSync(path.join(ROOT, prefix));
}

function makeRouterState(store, { workerPct = 10 } = {}) {
  const mk = (id, label, runner, extra = {}) => ({
    id, label, runner, tier: "flagship", available: true, enabled: true, prio: "normal",
    capabilities: ["code", "fix", "build", "test", "review"],
    weeklyPct: workerPct, fiveHPct: workerPct, ...extra,
  });
  return async () => ({
    protocol: store.getProtocol(),
    activeCount: 0,
    order: ["claude", "codex", "fable"],
    providers: {
      fable: mk("fable", "Queen Fable", "claude", { weeklyPct: 5, fiveHPct: 5, queenOnly: true }),
      claude: mk("claude", "Claude Opus", "claude"),
      codex: mk("codex", "Codex Astra", "codex"),
    },
    telemetry: { providers: {} },
  });
}

function makeFakeRunners(handler) {
  let seq = 0;
  return {
    startRun(opts) {
      const runId = `run_${++seq}`;
      return {
        runId,
        pid: 1000 + seq,
        promise: Promise.resolve().then(() => handler(opts)),
      };
    },
    stopRun: async () => ({ ok: true }),
    scrubSecrets: (s) => s,
  };
}

function makeStore(dir) {
  return new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "swarm_state.json") });
}

test("0. StateStore refuses non-object constructor argument so tests can never write to live %APPDATA%", () => {
  assert.throws(() => new StateStore("C:\\fake\\path"), /options object/i);
});

test("1. runners.mjs enables reapTree: true on spawnTracked while terminal.mjs keeps reapTree: false", () => {
  const runnersSrc = read("server/runners.mjs");
  const termSrc = read("server/terminal.mjs");
  assert.match(runnersSrc, /spawnTracked[\s\S]*?reapTree:\s*true/, "spawnTracked must bind bees into a kill-on-close Job Object");
  assert.match(termSrc, /reapTree:\s*false/, "interactive terminal must keep reapTree: false");
});

test("2. src-tauri/src/lib.rs warns on hide-to-tray with active bees and exposes Stop All Bees & Exit", () => {
  const lib = read("src-tauri/src/lib.rs");
  assert.match(lib, /tray_hide_notified:\s*AtomicBool/);
  assert.match(lib, /fn notify_minimized_with_active_bees\(/);
  assert.match(lib, /"tray-stop-exit",\s*"Stop All Bees & Exit"/);
  assert.match(lib, /"tray-stop-exit"\s*\|\s*"tray-exit"\s*=>\s*\{[\s\S]*?kill_backend\(app\);\s*app\.exit\(0\);/);
  assert.match(lib, /fn win_close[\s\S]*?notify_minimized_with_active_bees\(&app\)/);
  assert.match(lib, /WindowEvent::CloseRequested[\s\S]*?notify_minimized_with_active_bees\(window\.app_handle\(\)\)/);
});

test("3. END NOW stops all active turns, holds queues, clears quotaPaused before killing runners", async () => {
  const dir = tmpDir();
  try {
    const store = makeStore(dir);
    const th = store.addThread({ title: "Stop test" });
    const orch = new Orchestrator({
      store,
      getRouterState: makeRouterState(store),
      runners: makeFakeRunners(() => ({ ok: true, text: "REPLY_TO_USER:\nDone.\nDISPATCH_PLAN:\n[]" })),
    });
    const fakeTurn = { stopped: false, phase: "queen", threadId: th.id };
    orch.turns.set(th.id, new Set([fakeTurn]));
    orch.activeWorkers.add("w1");
    orch.quotaPaused.set(th.id, { at: Date.now(), text: "continue", options: {} });
    orch.messageQueues.set(th.id, [{ id: "q1", text: "later" }]);

    orch.stopAllTurns("protocol end_now");
    assert.equal(fakeTurn.stopped, true);
    assert.equal(orch.userStopped.has("w1"), true);
    assert.equal(orch.quotaPaused.size, 0);

    const idxSrc = read("server/index.mjs");
    assert.match(idxSrc, /const endNow = async \([\s\S]*?\) => \{[\s\S]*?orchestrator\.stopAllTurns\("protocol end_now"\)[\s\S]*?runners\.killAll\(\)/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("4. FULL TILT auto-rework loop dispatches Queen follow-up DISPATCH_PLAN while NORMAL stays suggested-only", async () => {
  const dir = tmpDir();
  const projDir = tmpWorkspaceDir();
  try {
    const store = makeStore(dir);
    const proj = store.addProject({ name: "Demo", path: projDir });
    const th = store.addThread({ projectId: proj.id, title: "Auto rework" });
    store.updateThread(th.id, { permissionMode: "turbo" });
    store.setProtocol("full_tilt");

    let queenCalls = 0;
    let workerCalls = 0;
    const orch = new Orchestrator({
      store,
      getRouterState: makeRouterState(store),
      maxReworkRounds: 3,
      launchStaggerMs: 0,
      runners: makeFakeRunners((opts) => {
        if (opts.provider.id === "fable") {
          queenCalls++;
          if (queenCalls === 1) {
            return {
              ok: true,
              text: `REPLY_TO_USER:\nStarting pass 1.\nDISPATCH_PLAN:\n\`\`\`json\n[{"name":"pass-1","task":"First pass","taskType":"code"}]\n\`\`\``,
            };
          }
          if (queenCalls === 2) {
            return {
              ok: true,
              text: `REPLY_TO_USER:\nPass 1 had a gap; launching pass 2.\nDISPATCH_PLAN:\n\`\`\`json\n[{"name":"pass-2","task":"Fix gap","taskType":"code"}]\n\`\`\``,
            };
          }
          return { ok: true, text: `REPLY_TO_USER:\nAll clean.\nDISPATCH_PLAN:\n\`\`\`json\n[]\n\`\`\`` };
        }
        workerCalls++;
        return { ok: true, text: `Worker ${workerCalls} finished.` };
      }),
    });

    const out = await orch.handleMessage(th.id, "Ship it");
    assert.equal(out.ok, true);
    assert.equal(workerCalls, 2, "FULL TILT must dispatch both initial and rework waves");
    assert.equal(queenCalls, 3, "Queen must run initial plan + review 1 (rework) + review 2 (sign-off)");

    // Under NORMAL protocol, review DISPATCH_PLAN must stay suggested-only (no auto-rework).
    store.setProtocol("normal");
    const th2 = store.addThread({ projectId: proj.id, title: "Normal mode" });
    store.updateThread(th2.id, { permissionMode: "turbo" });
    queenCalls = 0;
    workerCalls = 0;
    const out2 = await orch.handleMessage(th2.id, "Ship it");
    assert.equal(out2.ok, true);
    assert.equal(workerCalls, 1, "NORMAL must NOT auto-run review DISPATCH_PLAN");
    assert.equal(queenCalls, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(projDir, { recursive: true, force: true });
  }
});

test("5. Quota-reset auto-resume retries quota-blocked threads under full_tilt/normal and skips wind_down/end_now", async () => {
  const dir = tmpDir();
  const projDir = tmpWorkspaceDir();
  try {
    const store = makeStore(dir);
    const proj = store.addProject({ name: "Demo", path: projDir });
    const th = store.addThread({ projectId: proj.id, title: "Quota test" });
    store.updateThread(th.id, { permissionMode: "turbo" });
    store.setProtocol("full_tilt");

    let workerPct = 100; // capped!
    let workerRuns = 0;
    const orch = new Orchestrator({
      store,
      getRouterState: async () => (await makeRouterState(store, { workerPct })()),
      launchStaggerMs: 0,
      runners: makeFakeRunners((opts) => {
        if (opts.provider.id === "fable") {
          if (workerRuns === 0) {
            return { ok: true, text: `REPLY_TO_USER:\nDispatching.\nDISPATCH_PLAN:\n\`\`\`json\n[{"name":"w1","task":"Work","taskType":"code"}]\n\`\`\`` };
          }
          return { ok: true, text: `REPLY_TO_USER:\nVerified.\nDISPATCH_PLAN:\n\`\`\`json\n[]\n\`\`\`` };
        }
        workerRuns++;
        return { ok: true, text: "Done." };
      }),
    });

    await orch.handleMessage(th.id, "Run wave");
    assert.equal(orch.quotaPaused.has(th.id), true, "thread must be parked in quotaPaused when workers are capped");

    // Still capped -> resumeQuotaPaused must wait.
    const stillCapped = await orch.resumeQuotaPaused();
    assert.equal(stillCapped.resumed.length, 0);

    // Quota resets, but protocol is wind_down -> must stay paused.
    workerPct = 5;
    store.setProtocol("wind_down");
    const skipped = await orch.resumeQuotaPaused();
    assert.equal(skipped.resumed.length, 0);
    assert.equal(orch.quotaPaused.has(th.id), true);

    // Back to full_tilt -> auto-resumes!
    store.setProtocol("full_tilt");
    const resumed = await orch.resumeQuotaPaused();
    assert.deepEqual(resumed.resumed, [th.id]);
    assert.equal(orch.quotaPaused.has(th.id), false);

    await new Promise((r) => setTimeout(r, 80));
    assert.equal(workerRuns, 1, "resumed thread must run its worker once quota resets");

    const idxSrc = read("server/index.mjs");
    assert.match(idxSrc, /scheduleResetWake[\s\S]*?orchestrator\.resumeQuotaPaused/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(projDir, { recursive: true, force: true });
  }
});

test("6. Pending permission cards pause drainQueue and composer shows Waiting for your approval banner", async () => {
  const dir = tmpDir();
  const extraDir = tmpWorkspaceDir();
  try {
    const store = makeStore(dir);
    const th = store.addThread({ title: "Perm queue" });
    let submitted = 0;
    const orch = new Orchestrator({
      store,
      getRouterState: makeRouterState(store),
      runners: makeFakeRunners(() => {
        submitted++;
        return { ok: true, text: "REPLY_TO_USER:\nOK.\nDISPATCH_PLAN:\n[]" };
      }),
    });

    orch.offerPermissions(
      th.id,
      [{ kind: "folder_access", path: extraDir, label: "Open extra folder", detail: "Check notes" }],
      { text: "continue", options: {} },
    );
    assert.equal(orch.hasPendingPermissions(th.id), true);

    // Enqueue a follow-up while the permission card is pending; drainQueue must stay paused.
    orch.messageQueues.set(th.id, [orch.newQueueItem({ text: "Follow-up" })]);
    orch.drainQueue(th.id);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(submitted, 0, "queued message must wait while a permission card is pending");

    // Denying the permission card clears the gate and lets the queued message run.
    const card = store.getMessages(th.id).find((m) => m.meta?.permission?.status === "pending");
    assert.ok(card);
    await orch.respondPermission(th.id, card.id, "deny");
    assert.equal(orch.hasPendingPermissions(th.id), false);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(submitted, 1, "queued message must resume once permission card is resolved");

    const appSrc = read("web/app.js");
    assert.match(appSrc, /Waiting for your approval/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(extraDir, { recursive: true, force: true });
  }
});

test("7. extensionsSummary includes exact SKILL.md paths and auto-read guidance for Queen Bee", () => {
  const lines = extensionsSummary({
    skills: [
      { slug: "research-first", source: "global", path: "C:\\skills\\research-first\\SKILL.md", description: "Look up real specs first.", enabled: true },
      { slug: "disabled-skill", source: "global", path: "C:\\skills\\disabled\\SKILL.md", description: "Should not appear.", enabled: false },
    ],
    mcp: [],
  });
  const text = lines.join("\n");
  assert.match(text, /C:\\skills\\research-first\\SKILL\.md/);
  assert.match(text, /read a matching skill's SKILL\.md before planning\/dispatching/i);
  assert.doesNotMatch(text, /disabled-skill/);
});

test("8. Multi-folder projects (extraFolders): store, planned.md discovery, API, orchestrator context & writable worker addDirs", async () => {
  const dir = tmpDir();
  const mainDir = tmpWorkspaceDir();
  const notesDir = tmpWorkspaceDir();
  try {
    fs.writeFileSync(path.join(notesDir, "planned.md"), "## Wave 1 — Setup\n- [ ] Wire extra folder\n");

    const srv = await startServer({ dataDir: dir, swarmStatePath: path.join(dir, "swarm_state.json"), port: 0, accessToken: "test-tok", liveSyncOptions: false, startScheduler: false });
    try {
      const proj = srv.store.addProject({ name: "MultiProj", path: mainDir });
      assert.equal(proj.plannedPath, null);

      // HTTP PATCH /api/projects/:id updates extraFolders & auto-discovers planned.md in the companion folder.
      const res = await fetch(`${srv.url}/api/projects/${proj.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-hivemind-token": "test-tok" },
        body: JSON.stringify({ extraFolders: [notesDir, mainDir, notesDir] }),
      });
      assert.equal(res.status, 200);
      const updated = await res.json();
      assert.deepEqual(updated.extraFolders, [path.resolve(notesDir)]);
      assert.equal(updated.plannedPath, path.join(path.resolve(notesDir), "planned.md"));

      // GET /api/planned picks up the companion folder's planned.md cleanly.
      const planRes = await fetch(`${srv.url}/api/planned?projectId=${proj.id}`, {
        headers: { "x-hivemind-token": "test-tok" },
      });
      assert.equal(planRes.status, 200);
      const planBody = await planRes.json();
      assert.equal(planBody.exists, true);
      assert.equal(planBody.waves.length, 1);

      // Orchestrator grants extraFolders automatically, prints them in Queen context, and passes addDirs to writable workers.
      const th = srv.store.addThread({ projectId: proj.id, title: "Multi chat" });
      srv.store.updateThread(th.id, { permissionMode: "turbo" });
      let workerAddDirs = null;
      const orch = new Orchestrator({
        store: srv.store,
        getRouterState: makeRouterState(srv.store),
        launchStaggerMs: 0,
        runners: makeFakeRunners((opts) => {
          if (opts.provider.id === "fable") {
            return { ok: true, text: `REPLY_TO_USER:\nGo.\nDISPATCH_PLAN:\n\`\`\`json\n[{"name":"w1","task":"Edit","taskType":"code"}]\n\`\`\`` };
          }
          workerAddDirs = opts.addDirs;
          return { ok: true, text: "Edited." };
        }),
      });
      assert.ok(orch.grantedFolders(th.id).includes(path.resolve(notesDir)));
      const ctx = buildQueenContext({ project: updated, history: [], userPrompt: "hi" });
      assert.match(ctx, /Extra project folders \(read\/write allowed\):/);
      assert.ok(ctx.includes(path.resolve(notesDir)));

      await orch.handleMessage(th.id, "Do work");
      assert.deepEqual(workerAddDirs, [path.resolve(notesDir)], "writable worker must receive project.extraFolders as addDirs");
    } finally {
      await srv.close();
    }

    const appSrc = read("web/app.js");
    assert.match(appSrc, /Extra folders \(always allowed for bees\)/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(mainDir, { recursive: true, force: true });
    fs.rmSync(notesDir, { recursive: true, force: true });
  }
});

test("9. Background patterns and custom images auto-lower opaque panelAlpha to 84% in settings_modal.js", () => {
  const modalSrc = read("web/settings_modal.js");
  assert.match(modalSrc, /ensureVisibleSurface/);
  assert.match(modalSrc, /panelAlpha:\s*84/);
  assert.match(modalSrc, /nextSurface === "solid" && ap\(\)\.panelAlpha === 84/);
  assert.match(modalSrc, /ensureVisibleSurface\("pattern"\)/);
  assert.match(modalSrc, /ensureVisibleSurface\("image"\)/);
});
