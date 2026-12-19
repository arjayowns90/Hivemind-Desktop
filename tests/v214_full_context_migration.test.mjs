// v2.1.4: Automatic full-context migration for legacy pre-v1.3.31 / pre-v2.1.4 chats.
// Proves that existing threads holding old CLI sessions (seeded under the old 12/20-message cap) are reset once on
// upgrade (in both SQLite and JSON storage, and after old backup restores) so the next turn re-packs the full thread
// history into a clean session, while preserving every message, untouched imported archive, and already-migrated chat.
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StateStore, FULL_CONTEXT_SCHEMA, countLegacyContextThreads, migrateFullContextV2 } from "../server/state_store.mjs";
import { Orchestrator } from "../server/orchestrator.mjs";
import { DB_FILENAME, openDatabase, writeFullState } from "../server/db_store.mjs";

const dirs = [];
function tmpDir(tag) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `hmd-v214-${tag}-`));
  dirs.push(d);
  return d;
}
after(() => { for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } } });

function makeLegacyFixture(now = 1_797_600_000_000) {
  const longMsgs = [];
  for (let i = 1; i <= 170; i++) {
    longMsgs.push({
      id: `m_${i}`,
      threadId: "thr_long_chat",
      role: i % 2 ? "user" : "queen",
      text: i === 1 ? "FIRST_TURN_RULE: keep all test launches headless with no console window" : `Turn ${i} details`,
      at: now + i * 1000,
    });
  }
  return {
    version: 1,
    importSchema: 3,
    queenCleanV4: { at: now, removedMessages: 0, removedThreads: 0 },
    projects: [{ id: "proj_1", name: "Sample App", path: "/work/sample", createdAt: now }],
    threads: [
      {
        id: "thr_long_chat", projectId: "proj_1", title: "Long legacy chat", pinned: true,
        createdAt: now, updatedAt: now + 170_000,
        cliSessions: { claude: "0f9f19b2-7a31-429d-94db-9835f1b88d73" },
        queenCtxHash: { rules: "old_r", skills: "old_s", session: "0f9f19b2-7a31-429d-94db-9835f1b88d73" },
        checkpoints: [{ checkpointId: "cp_1" }],
      },
      {
        id: "thr_imp_continued", projectId: "proj_1", title: "Continued import",
        createdAt: now, updatedAt: now + 5000,
        importedFrom: "claude", importedKey: "claude:k1",
        resumeSessionId: "a9b2d9c1-210e-425f-84a6-c2d04dc271e5",
        cliSessions: { claude: "a9b2d9c1-210e-425f-84a6-c2d04dc271e5" },
      },
      {
        id: "thr_imp_archive", projectId: null, title: "Untouched archive",
        createdAt: now, updatedAt: now + 1000,
        importedFrom: "claude", importedKey: "claude:k2",
        resumeSessionId: "11111111-aaaa-4bbb-8ccc-000000000001",
      },
      {
        id: "thr_already_v2", projectId: "proj_1", title: "Already upgraded",
        createdAt: now, updatedAt: now + 2000,
        contextSchema: FULL_CONTEXT_SCHEMA,
        cliSessions: { claude: "22222222-bbbb-4ccc-8ddd-000000000002" },
        queenCtxHash: { rules: "r2", skills: "s2", session: "22222222-bbbb-4ccc-8ddd-000000000002" },
      },
    ],
    messages: {
      thr_long_chat: longMsgs,
      thr_imp_continued: [
        { id: "c1", threadId: "thr_imp_continued", role: "user", text: "imported q", at: now, meta: { imported: true } },
        { id: "c2", threadId: "thr_imp_continued", role: "queen", text: "hivemind reply", at: now + 1000, meta: {} },
      ],
      thr_imp_archive: [
        { id: "a1", threadId: "thr_imp_archive", role: "user", text: "archive q", at: now, meta: { imported: true } },
        { id: "a2", threadId: "thr_imp_archive", role: "assistant", text: "archive a", at: now + 500, meta: { imported: true } },
      ],
      thr_already_v2: [
        { id: "v1", threadId: "thr_already_v2", role: "user", text: "hi", at: now },
      ],
    },
  };
}

describe("v2.1.4 full-context migration for legacy chats", () => {
  test("pure migrateFullContextV2 resets stale sessions, preserves untouched archives & already-upgraded threads", () => {
    const st = makeLegacyFixture();
    const counts = countLegacyContextThreads(st);
    assert.equal(counts.staleSessions, 2, "thr_long_chat and thr_imp_continued have stale sessions");
    assert.equal(counts.unstamped, 3, "three threads lack contextSchema=2");

    const res = migrateFullContextV2(st, { now: 123456 });
    assert.equal(res.resetThreads, 2);
    assert.equal(res.stampedThreads, 3);
    assert.deepEqual(res.threadIds.sort(), ["thr_imp_continued", "thr_long_chat"]);
    assert.equal(st.contextSchema, FULL_CONTEXT_SCHEMA);
    assert.equal(st.contextMigrationV2.resetThreads, 2);

    const tLong = st.threads.find((t) => t.id === "thr_long_chat");
    assert.deepEqual(tLong.cliSessions, {});
    assert.equal("queenCtxHash" in tLong, false);
    assert.equal(tLong.pinned, true, "pins preserved");
    assert.equal(tLong.checkpoints.length, 1, "checkpoints preserved");
    assert.equal(st.messages.thr_long_chat.length, 170, "all 170 messages preserved");
    assert.equal(tLong.contextSchema, FULL_CONTEXT_SCHEMA);

    const tCont = st.threads.find((t) => t.id === "thr_imp_continued");
    assert.deepEqual(tCont.cliSessions, {});
    assert.equal(tCont.resumeSessionId, null, "stale pre-Hivemind resumeSessionId cleared on continued import");
    assert.equal(tCont.contextSchema, FULL_CONTEXT_SCHEMA);

    const tArch = st.threads.find((t) => t.id === "thr_imp_archive");
    assert.equal(tArch.resumeSessionId, "11111111-aaaa-4bbb-8ccc-000000000001", "untouched archive keeps its native resumeSessionId");
    assert.equal(tArch.contextSchema, FULL_CONTEXT_SCHEMA);

    const tV2 = st.threads.find((t) => t.id === "thr_already_v2");
    assert.equal(tV2.cliSessions.claude, "22222222-bbbb-4ccc-8ddd-000000000002", "already-migrated session untouched");
    assert.equal(tV2.queenCtxHash.session, "22222222-bbbb-4ccc-8ddd-000000000002");
  });

  test("StateStore JSON mode: backs up, migrates once, persists, and stays idempotent on restart", () => {
    const dir = tmpDir("json");
    fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(makeLegacyFixture()));

    const s1 = new StateStore({ dataDir: dir, storage: "json", swarmStatePath: path.join(dir, "board.json") });
    assert.equal(s1.contextMigrationV2.resetThreads, 2);
    assert.ok(s1.contextMigrationV2BackupPath && fs.existsSync(s1.contextMigrationV2BackupPath), "timestamped backup created before clearing stale sessions");
    assert.equal(s1.cliSessionFor("thr_long_chat", "claude"), null);
    assert.equal(s1.cliSessionFor("thr_imp_continued", "claude"), null);
    assert.equal(s1.cliSessionFor("thr_imp_archive", "claude"), "11111111-aaaa-4bbb-8ccc-000000000001");
    assert.equal(s1.cliSessionFor("thr_already_v2", "claude"), "22222222-bbbb-4ccc-8ddd-000000000002");

    // New session saved after upgrade survives restart
    s1.setCliSession("thr_long_chat", "claude", "33333333-cccc-4ddd-8eee-000000000003");
    s1.close();

    const s2 = new StateStore({ dataDir: dir, storage: "json", swarmStatePath: path.join(dir, "board.json") });
    assert.equal(s2.contextMigrationV2, null, "idempotent on second boot");
    assert.equal(s2.cliSessionFor("thr_long_chat", "claude"), "33333333-cccc-4ddd-8eee-000000000003", "post-migration session preserved");
    s2.close();
  });

  test("StateStore SQLite mode (v2 default): backs up hivemind.db, migrates legacy threads, and catches restored old threads", () => {
    const dir = tmpDir("sqlite");
    const dbPath = path.join(dir, DB_FILENAME);
    const { db } = openDatabase(dbPath);
    writeFullState(db, makeLegacyFixture());
    db.close();

    const s1 = new StateStore({ dataDir: dir, storage: "sqlite", swarmStatePath: path.join(dir, "board.json") });
    assert.equal(s1.contextMigrationV2.resetThreads, 2);
    const firstBak = s1.contextMigrationV2BackupPath;
    assert.ok(firstBak && fs.existsSync(firstBak), "verified SQLite VACUUM INTO backup created");
    assert.equal(s1.cliSessionFor("thr_long_chat", "claude"), null);
    assert.equal(s1.getMessages("thr_long_chat").length, 170);
    s1.setCliSession("thr_long_chat", "claude", "44444444-dddd-4eee-8fff-000000000004");
    s1.close();

    // Simulate a legacy thread injected back (e.g. merged/restored from an older backup)
    const { db: db2 } = openDatabase(dbPath);
    const cur = new StateStore({ dataDir: dir, storage: "sqlite", swarmStatePath: path.join(dir, "board.json") });
    assert.equal(cur.contextMigrationV2, null, "second boot skips when all threads stamped");
    assert.equal(cur.cliSessionFor("thr_long_chat", "claude"), "44444444-dddd-4eee-8fff-000000000004");
    const rawState = structuredClone(cur.state);
    cur.close();
    rawState.threads.push({
      id: "thr_restored_old", projectId: "proj_1", title: "Old restored chat",
      createdAt: 1000, updatedAt: 2000,
      cliSessions: { claude: "55555555-eeee-4fff-8aaa-000000000005" },
      queenCtxHash: { rules: "old", skills: "old", session: "55555555-eeee-4fff-8aaa-000000000005" },
    });
    rawState.messages.thr_restored_old = [{ id: "r1", threadId: "thr_restored_old", role: "user", text: "old", at: 1000 }];
    writeFullState(db2, rawState);
    db2.close();

    const s3 = new StateStore({ dataDir: dir, storage: "sqlite", swarmStatePath: path.join(dir, "board.json") });
    assert.equal(s3.contextMigrationV2.resetThreads, 1, "only the newly restored legacy thread is reset");
    assert.ok(s3.contextMigrationV2BackupPath && fs.existsSync(s3.contextMigrationV2BackupPath), "fresh verified backup taken for restored legacy thread");
    assert.equal(s3.cliSessionFor("thr_restored_old", "claude"), null);
    assert.equal(s3.cliSessionFor("thr_long_chat", "claude"), "44444444-dddd-4eee-8fff-000000000004", "already-migrated thread untouched");
    s3.close();
  });

  test("cliSessionFor never falls back to stale resumeSessionId once an imported thread has Hivemind replies", () => {
    const dir = tmpDir("imp-guard");
    const store = new StateStore({ dataDir: dir, storage: "json", swarmStatePath: path.join(dir, "board.json") });
    const { thread } = store.importThread({
      title: "Imp", importedFrom: "claude", importedKey: "claude:guard1",
      resumeSessionId: "66666666-ffff-4aaa-8bbb-000000000006",
      messages: [{ role: "user", text: "from cli", at: 1000 }],
    });
    assert.equal(store.cliSessionFor(thread.id, "claude"), "66666666-ffff-4aaa-8bbb-000000000006", "untouched archive falls back");
    store.addMessage(thread.id, { role: "user", text: "first new question before queen runs" });
    assert.equal(store.cliSessionFor(thread.id, "claude"), "66666666-ffff-4aaa-8bbb-000000000006", "trailing user message before first Queen reply still resumes untouched archive");
    store.addMessage(thread.id, { role: "queen", text: "new Hivemind reply" });
    assert.equal(store.cliSessionFor(thread.id, "claude"), null, "continued import does NOT fall back to pre-Hivemind resumeSessionId");
    store.close();
  });

  test("End-to-end Orchestrator: migrated 170-message legacy thread starts fresh with ALL 170 messages (incl. turn #1), then resumes cleanly", async () => {
    const dir = tmpDir("e2e");
    fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(makeLegacyFixture()));
    const store = new StateStore({ dataDir: dir, storage: "json", swarmStatePath: path.join(dir, "board.json") });
    store.state.settings.fastCoordinatorEnabled = false;

    const calls = [];
    const runners = {
      startRun(opts) {
        calls.push({ resume: opts.resume || null, prompt: opts.prompt, providerId: opts.provider.id });
        const reply = "REPLY_TO_USER:\n- Got it, I see turn #1.\nDISPATCH_PLAN:\n[]";
        return {
          pid: 1,
          kill() {},
          promise: Promise.resolve({ ok: true, text: reply, sessionId: "77777777-aaaa-4bbb-8ccc-000000000007", steps: [] }),
        };
      },
    };
    const providers = {
      fable: { id: "fable", name: "Fable", tier: "queen", runner: "claude", available: true, prio: "normal", capabilities: ["text"] },
      claude: { id: "claude", name: "Claude", tier: "worker", runner: "claude", available: true, prio: "normal", capabilities: ["text"] },
    };
    const orch = new Orchestrator({
      store,
      runners,
      getRouterState: async () => ({ protocol: "normal", order: ["fable", "claude"], providers }),
      getTelemetry: async () => ({ providers: {} }),
    });

    await orch.handleMessage("thr_long_chat", "Do you see turn #1 now?");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].resume, null, "migrated thread does NOT resume stale pre-v1.3.31 session");
    assert.ok(calls[0].prompt.includes("FIRST_TURN_RULE: keep all test launches headless"), "turn #1 of 170 is packed into the fresh full-context prompt");
    assert.ok(calls[0].prompt.includes("Turn 170 details"), "turn #170 is also packed");
    assert.equal(store.cliSessionFor("thr_long_chat", "claude"), "77777777-aaaa-4bbb-8ccc-000000000007", "new full-context session stored");

    await orch.handleMessage("thr_long_chat", "And follow-up?");
    assert.equal(calls.length, 2);
    assert.equal(calls[1].resume, "77777777-aaaa-4bbb-8ccc-000000000007", "next turn resumes the newly seeded full-context session");
    store.close();
  });
});
