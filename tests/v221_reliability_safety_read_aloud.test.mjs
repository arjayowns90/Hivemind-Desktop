// v2.2.1 Reliability, Safety, Privacy, and Read Aloud (True OpenAI TTS + Dedicated Voice Setting) tests.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { StateStore, READ_ALOUD_ENGINES } from "../server/state_store.mjs";
import { createVoiceService, OPENAI_TTS_URL } from "../server/voice.mjs";
import { createEncryptedBackup, restoreEncryptedBackup, BACKUP_STORES } from "../server/backup_sync.mjs";
import { createWorktreeManager } from "../server/git_worktrees.mjs";
import { createStreamParser } from "../server/runners.mjs";
import { Orchestrator } from "../server/orchestrator.mjs";
import { buildRouting, buildSetupPlan, applySetupPlan, recommendSetupFromProviders } from "../server/setup_defaults.mjs";
import { createAudioFocus } from "../web/audio_focus.js";
import { projectScopedKey } from "../web/v2_ui_bridge.js";
import { permissionCardHtml } from "../web/render_utils.js";

const tmpDir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

describe("v2.2.1 DAT-01: Non-destructive compaction archive", () => {
  it("archives original transcript before compaction and keeps EVERY snapshot (v2.4.2: no 2-snapshot cap)", () => {
    const dir = tmpDir("hmd-v221-compact-");
    try {
      const store = new StateStore({ dataDir: dir });
      const t = store.addThread({ title: "Compact Test" });
      store.addMessage(t.id, { role: "user", text: "First detailed question about architecture" });
      store.addMessage(t.id, { role: "queen", text: "First detailed architectural answer" });
      store.addMessage(t.id, { role: "user", text: "Second follow-up with edge cases" });
      store.addMessage(t.id, { role: "queen", text: "Second detailed response" });

      // Compact transcript
      store.setMessages(t.id, [{ role: "system", text: "Compacted summary of conversation 1", meta: { compacted: true } }]);
      const arch1 = store.getCompactedArchive(t.id);
      assert.equal(arch1.length, 1);
      assert.equal(arch1[0].count, 4);
      assert.equal(arch1[0].messages[0].text, "First detailed question about architecture");

      // Add more messages and compact twice more -> all 3 snapshots kept (v2.4.2 DAT-01)
      store.addMessage(t.id, { role: "user", text: "Round 2 msg" });
      store.setMessages(t.id, [{ role: "system", text: "Compacted summary 2", meta: { compacted: true } }]);
      store.addMessage(t.id, { role: "user", text: "Round 3 msg" });
      store.setMessages(t.id, [{ role: "system", text: "Compacted summary 3", meta: { compacted: true } }]);

      const arch3 = store.getCompactedArchive(t.id);
      assert.equal(arch3.length, 3, "every compaction snapshot is kept");
      assert.equal(arch3[0].messages[0].text, "First detailed question about architecture", "the original transcript survives compaction #3");
      assert.ok(arch3[2].messages.some((m) => m.text === "Round 3 msg"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("v2.2.1 DAT-03: Full encrypted backup includes browser_data, scheduled_tasks, workflows, and attachments", () => {
  it("round-trips all registered persistent stores and attachments safely", async () => {
    const srcDir = tmpDir("hmd-v221-bk-src-");
    const dstDir = tmpDir("hmd-v221-bk-dst-");
    const outFile = path.join(srcDir, "test.hmdbackup");
    try {
      const store = new StateStore({ dataDir: srcDir });
      store.addThread({ title: "Backed Up Thread" });
      store.flush();

      fs.writeFileSync(path.join(srcDir, "browser_data.json"), JSON.stringify({ bookmarks: [{ title: "Docs", url: "https://example.com" }] }), "utf8");
      fs.writeFileSync(path.join(srcDir, "scheduled_tasks.json"), JSON.stringify({ jobs: [{ id: "j1", name: "Nightly" }] }), "utf8");
      fs.writeFileSync(path.join(srcDir, "workflows.json"), JSON.stringify({ workflows: [{ id: "wf1", name: "Review" }] }), "utf8");
      fs.writeFileSync(path.join(srcDir, "workflow_runs.json"), JSON.stringify({ runs: [] }), "utf8");
      fs.mkdirSync(path.join(srcDir, "attachments"), { recursive: true });
      fs.writeFileSync(path.join(srcDir, "attachments", "sample.txt"), "hello attachment", "utf8");

      for (const s of ["browser_data.json", "scheduled_tasks.json", "workflows.json", "workflow_runs.json"]) assert.ok(BACKUP_STORES.includes(s), s);

      await createEncryptedBackup({ dataDir: srcDir, outPath: outFile, password: "strong-test-password-99", includeVault: false });
      const res = await restoreEncryptedBackup({ filePath: outFile, password: "strong-test-password-99", dataDir: dstDir, backupExisting: false });
      assert.equal(res.ok, true);
      assert.deepEqual(res.restoredStores.sort(), ["browser_data.json", "scheduled_tasks.json", "workflow_runs.json", "workflows.json"]);
      assert.equal(res.restoredAttachments, 1);

      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dstDir, "browser_data.json"), "utf8")), { bookmarks: [{ title: "Docs", url: "https://example.com" }] });
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dstDir, "scheduled_tasks.json"), "utf8")), { jobs: [{ id: "j1", name: "Nightly" }] });
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dstDir, "workflows.json"), "utf8")), { workflows: [{ id: "wf1", name: "Review" }] });
      assert.equal(fs.readFileSync(path.join(dstDir, "attachments", "sample.txt"), "utf8"), "hello attachment");
    } finally {
      fs.rmSync(srcDir, { recursive: true, force: true });
      fs.rmSync(dstDir, { recursive: true, force: true });
    }
  });
});

describe("v2.2.1 WRK-10: Safe worktree removal preserves non-empty worktrees", () => {
  it("refuses to delete a worktree with changes unless forceDiscard is true", async () => {
    const repo = tmpDir("hmd-v221-wt-repo-");
    const wtBase = tmpDir("hmd-v221-wt-base-");
    try {
      const git = (...args) => execFileSync("git", args, { cwd: repo, stdio: "pipe" }).toString("utf8");
      git("init");
      git("config", "user.name", "Tester");
      git("config", "user.email", "tester@example.com");
      fs.writeFileSync(path.join(repo, "hello.txt"), "v1\n");
      git("add", ".");
      git("commit", "-m", "init");

      const mgr = createWorktreeManager({ dataDir: wtBase });
      const wt = await mgr.create(repo, "bee_safe_1");
      assert.ok(wt && wt.path);

      // Write an uncommitted edit inside the worktree
      fs.writeFileSync(path.join(wt.path, "hello.txt"), "v2 unsaved work\n");

      const blocked = await mgr.removeSafe(repo, "bee_safe_1");
      assert.equal(blocked.removed, false);
      assert.equal(blocked.preserved, true);
      assert.ok(fs.existsSync(wt.path), "non-empty worktree must NOT be deleted without forceDiscard");

      // Explicit forceDiscard removes it cleanly
      const forced = await mgr.removeSafe(repo, "bee_safe_1", { forceDiscard: true });
      assert.equal(forced.removed, true);
      assert.equal(fs.existsSync(wt.path), false);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(wtBase, { recursive: true, force: true });
    }
  });
});

describe("v2.2.1 A9: Stream parser handles JSON null and primitives without crashing", () => {
  it("ignores JSON null, numbers, strings, and arrays safely", () => {
    const parser = createStreamParser("claude");
    for (const line of ["null", "42", "\"hello\"", "[1,2,3]", "true", "{}"]) {
      const out = parser.push(`${line}\n`);
      assert.ok(Array.isArray(out));
    }
  });
});

describe("v2.2.1 A13: Typed END NOW confirmation when workers are active", () => {
  it("requires confirmation while workers are active and invokes endNowHook when approved", async () => {
    const dir = tmpDir("hmd-v221-endnow-");
    try {
      const store = new StateStore({ dataDir: dir });
      const t = store.addThread({ title: "Protocol Test" });
      let endNowCalls = 0;
      const orch = new Orchestrator({
        store,
        getRouterState: async () => ({}),
        runners: { killAll: () => {} },
        endNow: () => { endNowCalls++; store.setProtocol("end_now"); },
      });

      // With 0 workers active, typed "end now" switches immediately without extra friction
      store.setProtocol("normal");
      const immediate = await orch.handleMessage(t.id, "end now", { chatText: "end now" });
      assert.equal(immediate.stopped, true);
      assert.equal(store.getProtocol(), "end_now");
      assert.equal(endNowCalls, 1);

      // Simulate an active worker in flight
      store.setProtocol("full_tilt");
      orch.inFlight.add("w_active_1");

      const gated = await orch.handleMessage(t.id, "END NOW", { chatText: "END NOW" });
      assert.equal(gated.stopped, true);
      assert.equal(store.getProtocol(), "full_tilt", "must NOT switch to end_now before confirmation");
      assert.equal(endNowCalls, 1);

      const permMsg = store.getMessages(t.id).find((m) => m?.meta?.permission?.kind === "switch_protocol" && m.meta.permission.protocol === "end_now");
      assert.ok(permMsg, "must offer an inline switch_protocol (end_now) confirmation card");
      assert.equal(permMsg.meta.permission.userEndNow, true);
      const html = permissionCardHtml(permMsg);
      assert.match(html, /Stop all bees \(END NOW\)/, "END NOW confirmation button must clearly warn of destructive action");

      // Approve the confirmation card -> calls endNowHook
      const approved = await orch.respondPermission(t.id, permMsg.id, "once");
      assert.equal(approved.ok, true);
      assert.equal(endNowCalls, 2);
      assert.equal(store.getProtocol(), "end_now");
      orch.inFlight.clear();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("v2.2.1 A14: Onboarding preserves SAVE priorities & supports permissionMode", () => {
  it("preserves user SAVE priorities on re-run and persists chosen permissionMode", () => {
    const dir = tmpDir("hmd-v221-setup-");
    try {
      const store = new StateStore({ dataDir: dir });
      const providers = [
        { id: "claude", available: true, installed: true },
        { id: "codex", available: true, installed: true },
        { id: "fable", available: true, installed: true },
      ];
      const rec = recommendSetupFromProviders(providers);
      const routing = buildRouting({
        queen: rec.queen,
        workers: rec.workers,
        statuses: rec.statuses,
        existingPriorities: { codex: "save", claude: "normal" },
      });
      assert.equal(routing.priorities.codex, "save", "existing SAVE priority must be preserved");

      const plan = buildSetupPlan(rec, { mode: "smart", permissionMode: "readonly" }, { existingPriorities: { codex: "save" } });
      assert.equal(plan.permissionMode, "readonly");
      assert.equal(plan.routing.priorities.codex, "save");

      applySetupPlan(store, plan);
      assert.equal(store.getSafety().defaultPermissionMode, "readonly");
      assert.equal(store.state.priorities.codex, "save");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("v2.2.1 Read Aloud Fix 1 + Fix 2 & Muted Video Audio Focus", () => {
  it("calls true OpenAI TTS when engine=openai with saved key, redacts key on error, and returns needsKey without key", async () => {
    const dir = tmpDir("hmd-v221-voice-");
    try {
      const store = new StateStore({ dataDir: dir });
      let storedKey = "";
      const keystore = {
        status: () => ({ hasOpenAiKey: Boolean(storedKey), hasAnthropicKey: false }),
        protector: "dpapi",
        getKey: async (k) => (k === "openaiApiKey" ? storedKey : null),
        setKey: async () => {},
        clearKey: async () => {},
      };
      const calls = [];
      const voice = createVoiceService({
        store,
        keystore,
        orchestrator: {},
        endNow: () => {},
        fetchImpl: async (url, init) => {
          calls.push({ url, init });
          if (storedKey === "sk-secret-fail-1234567890") {
            return { ok: false, status: 401, text: async () => `Invalid key sk-secret-fail-1234567890` };
          }
          return { ok: true, status: 200, arrayBuffer: async () => Buffer.from("ID3-mock-mp3") };
        },
      });

      assert.ok(READ_ALOUD_ENGINES.includes("openai"));
      assert.equal((await voice.status()).readAloudEngine, "match");

      await voice.updateSettings({ readAloudEngine: "openai" });
      assert.equal((await voice.status()).readAloudEngine, "openai");

      // Without OpenAI key -> 400 needsKey
      await assert.rejects(
        () => voice.tts({ text: "Hello world", engine: "openai" }),
        (err) => err.status === 400 && err.needsKey === true && err.fallback === "edge"
      );

      // With OpenAI key -> true 1-to-1 POST to OPENAI_TTS_URL
      storedKey = "sk-valid-test-key-999";
      const out = await voice.tts({ text: "Hello from true GPT Voice", engine: "openai", voice: "coral" });
      assert.equal(out.engine, "openai");
      assert.equal(out.mime, "audio/mpeg");
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, OPENAI_TTS_URL);
      assert.equal(calls[0].init.headers.authorization, "Bearer sk-valid-test-key-999");

      // Error response redacts secret key
      storedKey = "sk-secret-fail-1234567890";
      await assert.rejects(
        () => voice.tts({ text: "Should fail", engine: "openai" }),
        (err) => !String(err.message).includes("sk-secret-fail-1234567890")
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never pauses an audible tab when a muted tab starts playing", () => {
    const paused = [];
    const af = createAudioFocus({ enabled: true, pauseTab: (id) => paused.push(id) });
    af.onTabAudio("tab1", true, { muted: false });
    af.onTabAudio("tab2", true, { muted: true });
    assert.deepEqual(paused, [], "muted tab must never pause an audible tab");
    assert.deepEqual(af.snapshot().playingTabs, ["tab1"]);
  });
});

describe("v2.2.1 CTX-02: Project-scoped diff comment keys", () => {
  it("isolates storage keys per project id", () => {
    assert.equal(projectScopedKey("hmd_diff_comments_v2", "proj_a"), "hmd_diff_comments_v2::proj_a");
    assert.equal(projectScopedKey("hmd_diff_comments_v2", "proj_b"), "hmd_diff_comments_v2::proj_b");
    assert.notEqual(
      projectScopedKey("hmd_diff_comments_v2", "proj_a"),
      projectScopedKey("hmd_diff_comments_v2", "proj_b")
    );
  });
});
