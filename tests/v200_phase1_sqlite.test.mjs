// v2.0 Phase 1 guards: SQLite storage engine, lossless verified migration, downgrade safety, FTS search, usage ledger,
// worker-thread client. Every test works in os.tmpdir() only; the real app data folder is never touched.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import {
  DB_FILENAME, DB_SCHEMA_VERSION, PRE_V2_BACKUP_NAME, openDatabase, readMeta, writeFullState, readFullState, canonicalJson, sha256Hex,
  recordUsageEvent, queryUsageSummary, searchMessagesDb, ftsQueryFrom, checkpoint, createDbWorkerClient,
} from "../server/db_store.mjs";
import { migrateStateJsonToSqlite, V2_MARKER_NAME } from "../server/db_migrate.mjs";
import { StateStore, resolveStorageMode, V2_MARKER_FILE } from "../server/state_store.mjs";
import { startServer } from "../server/index.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v200-p1-"));
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* Windows may hold a handle briefly */ } });
let n = 0;
const tmp = (name) => { const d = path.join(tmpRoot, `${name}-${++n}`); fs.mkdirSync(d, { recursive: true }); return d; };
const store = (d, extra = {}) => new StateStore({ dataDir: d, swarmStatePath: path.join(d, "swarm.json"), ...extra });

function complexState() {
  return {
    version: 1,
    zFutureField: { nested: [1, { deep: "keep me", n: null }], flag: true },
    settings: { style: "minimal", palette: "obsidian", displayName: "", unknownSetting: { a: [3, 2, 1] }, voice: { mode: "local" } },
    order: ["claude", "codex"],
    priorities: { claude: 1 },
    protocol: "hivemind",
    activeProjectId: "p1",
    projects: [{ id: "p1", name: "Alpha", path: "/work/alpha", extra: { x: 1 } }, { id: "p2", name: "Beta" }],
    threads: [
      { id: "t1", title: "Unicode 🐝 thread", projectId: "p1", updatedAt: 1700000000500, custom: [1, 2] },
      { id: "t2", title: "Second", projectId: null, updatedAt: 1700000000100 },
      { id: "t3", title: "Empty list", updatedAt: 1 },
    ],
    messages: {
      t1: [
        { id: "m1", threadId: "t1", role: "user", text: "Hello hive 🐝 — naïve café 日本語 search target", meta: {}, at: 1700000000001 },
        { id: "m2", threadId: "t1", role: "queen", text: "Second reply about honeycomb", meta: { providerId: "claude", dispatch: [] }, at: 1700000000002, usage: { inputTokens: 5 } },
        { id: "m3", threadId: "t1", role: "worker", text: "third: a:b foo* \"quoted\" NOT OR AND", meta: { weird: JSON.parse('{"__proto__":{"polluted":true}}') }, at: 1700000000003 },
      ],
      t2: [{ id: "m4", threadId: "t2", role: "user", text: "honeycomb lattice in another thread", at: 1700000000004, unknownMsgField: [null, false] }],
      t3: [],
    },
    workers: [{ id: "w1", threadId: "t1", status: "done", updatedAt: 1700000000009, name: "Fix bee", output: "ok", steps: [{ k: 1 }] }],
    quotaPaused: {},
    flags: { a: 1 },
    numbers: [0, -1, 1.5, 1e21, 9007199254740991],
  };
}

describe("v2.0 Phase 1 openDatabase", () => {
  test("creates schema v1, WAL mode, device_id and detects FTS5", () => {
    const d = tmp("open");
    const { db, hasFts5 } = openDatabase(path.join(d, DB_FILENAME));
    try {
      assert.equal(hasFts5, true, "this Node build ships FTS5");
      assert.equal(String(db.prepare("PRAGMA journal_mode").get().journal_mode).toLowerCase(), "wal");
      assert.equal(Number(db.prepare("PRAGMA foreign_keys").get().foreign_keys), 1);
      assert.equal(Number(db.prepare("PRAGMA busy_timeout").get().timeout), 5000);
      const meta = readMeta(db);
      assert.equal(Number(meta.schema_version), DB_SCHEMA_VERSION);
      assert.match(meta.device_id, /^dev_[0-9a-f]{12}$/);
      const names = db.prepare("SELECT name FROM sqlite_master").all().map((r) => r.name);
      for (const t of ["meta", "kv", "projects", "threads", "messages", "messages_fts", "workers", "usage_events", "sync_revisions", "workers_updated"]) assert.ok(names.includes(t), t);
      assert.ok(db.prepare("PRAGMA index_list(messages)").all().some((r) => r.unique), "messages has the unique (thread_id, seq) index");
    } finally { db.close(); }
    const again = openDatabase(path.join(d, DB_FILENAME));
    try { assert.match(readMeta(again.db).device_id, /^dev_/); } finally { again.db.close(); }
  });

  test("refuses a database written by a newer schema", () => {
    const p = path.join(tmp("future"), DB_FILENAME);
    const { db } = openDatabase(p);
    db.prepare("UPDATE meta SET value = '99' WHERE key = 'schema_version'").run();
    db.close();
    assert.throws(() => openDatabase(p), /newer/);
  });

  test("canonicalJson sorts keys deterministically and keeps array order", () => {
    assert.equal(canonicalJson({ b: 1, a: { d: [3, 1], c: undefined } }), '{"a":{"d":[3,1]},"b":1}');
    assert.equal(canonicalJson({ a: 1, b: 2 }), canonicalJson({ b: 2, a: 1 }));
  });
});

describe("v2.0 Phase 1 lossless migration", () => {
  test("round-trips complex state (unicode, order, unknown fields) and leaves state.json untouched", () => {
    const d = tmp("migrate");
    const src = complexState();
    const raw = JSON.stringify(src);
    fs.writeFileSync(path.join(d, "state.json"), raw);
    const r = migrateStateJsonToSqlite(d);
    assert.equal(r.status, "migrated");
    assert.equal(r.sha256, sha256Hex(canonicalJson(JSON.parse(raw))));
    assert.equal(fs.readFileSync(path.join(d, "state.json"), "utf8"), raw, "state.json untouched");
    assert.equal(fs.readFileSync(path.join(d, PRE_V2_BACKUP_NAME), "utf8"), raw, "pre-v2 backup is a byte copy");
    assert.equal(fs.readFileSync(path.join(d, V2_MARKER_FILE), "utf8"), "2.0.0\n");
    assert.equal(V2_MARKER_NAME, V2_MARKER_FILE);
    assert.ok(!fs.existsSync(path.join(d, `${DB_FILENAME}.tmp`)));
    const { db } = openDatabase(r.dbPath, { readOnly: true });
    try {
      const back = readFullState(db);
      assert.equal(sha256Hex(canonicalJson(back)), r.sha256);
      assert.deepEqual(back, JSON.parse(raw));
      assert.deepEqual(Object.keys(back), Object.keys(src), "top-level key order kept");
      assert.deepEqual(back.messages.t1.map((m) => m.id), ["m1", "m2", "m3"]);
      assert.deepEqual(back.messages.t3, []);
      assert.equal(Object.getPrototypeOf(back.messages.t1[2].meta.weird), Object.prototype, "no prototype pollution");
      assert.ok(Object.hasOwn(back.messages.t1[2].meta.weird, "__proto__"), "__proto__ key kept as plain data");
      assert.equal({}.polluted, undefined);
      assert.equal(back.zFutureField.nested[1].deep, "keep me");
    } finally { db.close(); }
    assert.equal(migrateStateJsonToSqlite(d).status, "already_migrated");
  });

  test("non-table-shaped values (corrupt shapes) are still stored verbatim", () => {
    const d = tmp("odd");
    const odd = { projects: "not an array", threads: [null, 7, { id: "x" }, { id: "x" }], messages: { t: "bad" }, workers: [] };
    fs.writeFileSync(path.join(d, "state.json"), JSON.stringify(odd));
    const r = migrateStateJsonToSqlite(d);
    const { db } = openDatabase(r.dbPath);
    try { assert.deepEqual(readFullState(db), odd); } finally { db.close(); }
  });

  test("a leftover hivemind.db.tmp is cleaned and the migration retried", () => {
    const d = tmp("leftover");
    fs.writeFileSync(path.join(d, "state.json"), JSON.stringify(complexState()));
    fs.writeFileSync(path.join(d, `${DB_FILENAME}.tmp`), "garbage from a crashed attempt");
    fs.writeFileSync(path.join(d, `${DB_FILENAME}.tmp-wal`), "garbage");
    const r = migrateStateJsonToSqlite(d);
    assert.equal(r.status, "migrated");
    assert.ok(!fs.existsSync(path.join(d, `${DB_FILENAME}.tmp`)) && !fs.existsSync(path.join(d, `${DB_FILENAME}.tmp-wal`)));
    const { db } = openDatabase(r.dbPath);
    try { assert.equal(readFullState(db).threads.length, 3); } finally { db.close(); }
  });

  test("hivemind.db without the marker (crash after rename) is verified and finished", () => {
    const d = tmp("nomarker");
    fs.writeFileSync(path.join(d, "state.json"), JSON.stringify(complexState()));
    migrateStateJsonToSqlite(d);
    fs.unlinkSync(path.join(d, V2_MARKER_FILE));
    fs.unlinkSync(path.join(d, PRE_V2_BACKUP_NAME));
    const r = migrateStateJsonToSqlite(d);
    assert.equal(r.status, "already_migrated");
    assert.ok(fs.existsSync(path.join(d, V2_MARKER_FILE)));
    assert.ok(fs.existsSync(path.join(d, PRE_V2_BACKUP_NAME)));
  });

  test("corrupt state.json throws without creating hivemind.db or the marker", () => {
    const d = tmp("corrupt");
    fs.writeFileSync(path.join(d, "state.json"), "{ not json");
    assert.throws(() => migrateStateJsonToSqlite(d), /not valid JSON/);
    for (const f of [DB_FILENAME, `${DB_FILENAME}.tmp`, V2_MARKER_FILE, PRE_V2_BACKUP_NAME]) assert.ok(!fs.existsSync(path.join(d, f)), f);
    assert.equal(fs.readFileSync(path.join(d, "state.json"), "utf8"), "{ not json");
  });

  test("no state.json creates a fresh database and marker", () => {
    const d = tmp("fresh");
    const r = migrateStateJsonToSqlite(d);
    assert.equal(r.status, "fresh");
    assert.ok(fs.existsSync(r.dbPath) && fs.existsSync(r.markerPath));
  });
});

describe("v2.0 Phase 1 StateStore storage modes", () => {
  test("after migration json mode hits the downgrade guard; sqlite mode opens and reads everything", () => {
    const d = tmp("store");
    fs.writeFileSync(path.join(d, "state.json"), JSON.stringify(complexState()));
    migrateStateJsonToSqlite(d);
    assert.throws(() => store(d, { storage: "json" }), /v2\.0/i);
    const auto = store(d);
    try { assert.equal(auto.storage, "sqlite"); } finally { auto.close(); }
    const s = store(d, { storage: "sqlite" });
    try {
      assert.equal(s.storage, "sqlite");
      assert.deepEqual(s.state.threads.map((t) => t.id), ["t1", "t2", "t3"]);
      assert.deepEqual(s.state.messages.t1.map((m) => m.text), complexState().messages.t1.map((m) => m.text));
      assert.equal(s.state.zFutureField.nested[1].deep, "keep me", "unknown top-level fields survive the StateStore load");
    } finally { s.close(); }
  });

  test("sqlite mode migrates on startup, persists saves, and records usage", () => {
    const d = tmp("store2");
    fs.writeFileSync(path.join(d, "state.json"), JSON.stringify(complexState()));
    const s = store(d, { storage: "sqlite" });
    let msgId;
    try {
      assert.equal(s.migration.status, "migrated");
      msgId = s.addMessage("t1", { role: "queen", text: "persisted via sqlite 🐝", meta: { providerId: "codex", model: "gpt-x" }, usage: { inputTokens: 10, outputTokens: 4, costUsd: 0.25 } }).id;
    } finally { s.close(); }
    s.close(); // idempotent
    const raw = fs.readFileSync(path.join(d, "state.json"), "utf8");
    assert.ok(!raw.includes("persisted via sqlite"), "state.json is never written in sqlite mode");
    const s2 = store(d, { storage: "sqlite" });
    try {
      assert.equal(s2.migration.status, "already_migrated");
      assert.equal(s2.state.messages.t1.at(-1).id, msgId);
      const sum = queryUsageSummary(s2.db);
      assert.equal(sum.totals.events, 1);
      assert.equal(sum.byProject[0].key, "p1");
      assert.equal(sum.byProvider[0].key, "codex");
      assert.equal(sum.byModel[0].key, "gpt-x");
      assert.equal(sum.byTaskType[0].key, "queen");
      assert.equal(sum.totals.costUsd, 0.25);
    } finally { s2.close(); }
  });

  test("json mode stays the default and recordUsage is a no-op there", () => {
    const d = tmp("json");
    const s = store(d);
    assert.equal(s.storage, "json");
    assert.equal(s.recordUsage({ inputTokens: 1 }), null);
    s.save();
    assert.ok(fs.existsSync(path.join(d, "state.json")));
    assert.ok(!fs.existsSync(path.join(d, DB_FILENAME)) && !fs.existsSync(path.join(d, V2_MARKER_FILE)));
    s.close();
    assert.throws(() => store(d, { storage: "bogus" }), /storage/);
  });

  test("v2.0.0 startServer defaults to sqlite, auto-migrates state.json safely, and honours HIVEMIND_STORAGE=json", async () => {
    assert.equal(resolveStorageMode(undefined, {}, "sqlite"), "sqlite");
    assert.equal(resolveStorageMode(undefined, { HIVEMIND_STORAGE: "json" }, "sqlite"), "json");
    assert.equal(resolveStorageMode(undefined, { HIVEMIND_STORAGE: "sqlite" }, "json"), "sqlite");
    const d = tmp("srv-sqlite");
    fs.writeFileSync(path.join(d, "state.json"), JSON.stringify(complexState()));
    const app = await startServer({ dataDir: d, swarmStatePath: path.join(d, "swarm.json"), port: 0, requireAuth: true, updatePollMs: 0 });
    try {
      assert.equal(app.store.storage, "sqlite");
      assert.equal(app.store.migration?.status, "migrated");
      assert.ok(fs.existsSync(path.join(d, DB_FILENAME)));
      assert.ok(fs.existsSync(path.join(d, PRE_V2_BACKUP_NAME)));
      assert.ok(fs.existsSync(path.join(d, V2_MARKER_FILE)));
    } finally {
      await app.close();
    }
    const d2 = tmp("srv-json");
    const appJson = await startServer({ dataDir: d2, swarmStatePath: path.join(d2, "swarm.json"), port: 0, requireAuth: true, updatePollMs: 0, storage: "json" });
    try {
      assert.equal(appJson.store.storage, "json");
      assert.ok(!fs.existsSync(path.join(d2, DB_FILENAME)));
    } finally {
      await appJson.close();
    }
  });
});

describe("v2.0 Phase 1 search + usage", () => {
  const mk = () => {
    const { db, hasFts5 } = openDatabase(path.join(tmp("search"), DB_FILENAME));
    writeFullState(db, complexState());
    return { db, hasFts5 };
  };

  test("FTS5 finds text, survives hostile syntax, filters by thread", () => {
    const { db, hasFts5 } = mk();
    try {
      assert.equal(hasFts5, true);
      const hits = searchMessagesDb(db, true, "honeycomb");
      assert.deepEqual(hits.map((h) => h.messageId).sort(), ["m2", "m4"]);
      assert.deepEqual(searchMessagesDb(db, true, "honeycomb", { threadId: "t2" }).map((h) => h.messageId), ["m4"]);
      assert.deepEqual(searchMessagesDb(db, true, "café").map((h) => h.messageId), ["m1"]);
      assert.deepEqual(searchMessagesDb(db, true, "honey").map((h) => h.messageId).sort(), ["m2", "m4"], "prefix match like the v1 substring search");
      for (const q of ['"unclosed', "foo*", "a:b", "NOT OR AND", "NEAR(a b)", "(((", "-", "^x", "''"]) {
        assert.doesNotThrow(() => searchMessagesDb(db, true, q), q);
      }
      assert.deepEqual(searchMessagesDb(db, true, "NOT OR AND").map((h) => h.messageId), ["m3"], "operators are matched as plain words");
      assert.equal(ftsQueryFrom('a:b "x'), '"a"* "b"* "x"*');
      // the LIKE fallback agrees and escapes wildcards
      assert.deepEqual(searchMessagesDb(db, false, "honeycomb").map((h) => h.messageId).sort(), ["m2", "m4"]);
      assert.deepEqual(searchMessagesDb(db, false, "100%"), []);
      // index follows updates and deletes
      const st = readFullState(db);
      st.messages.t2[0].text = "rewritten";
      writeFullState(db, st);
      assert.deepEqual(searchMessagesDb(db, true, "honeycomb").map((h) => h.messageId), ["m2"]);
      assert.deepEqual(searchMessagesDb(db, true, "rewritten").map((h) => h.messageId), ["m4"]);
      delete st.messages.t1;
      writeFullState(db, st);
      assert.deepEqual(searchMessagesDb(db, true, "honeycomb"), []);
      assert.equal(checkpoint(db, "PASSIVE").busy, 0);
    } finally { db.close(); }
  });

  test("recordUsageEvent + queryUsageSummary aggregate by project / provider / model / task / account", () => {
    const { db } = mk();
    try {
      recordUsageEvent(db, { at: 1000, project_id: "p1", provider: "claude", model: "m-a", task_type: "code", account_id: "acc1", input_tokens: 100, output_tokens: 10, cost_usd: 0.5 });
      recordUsageEvent(db, { at: 2000, projectId: "p1", provider: "claude", model: "m-a", taskType: "fix", accountId: "acc2", inputTokens: 50, costUsd: 0.25 });
      recordUsageEvent(db, { at: 3000, projectId: "p2", provider: "codex", model: "m-b", taskType: "code", accountId: "acc1", outputTokens: 7, cacheReadTokens: 3, durationMs: 40 });
      const all = queryUsageSummary(db);
      assert.equal(all.totals.events, 3);
      assert.equal(all.totals.inputTokens, 150);
      assert.equal(all.totals.costUsd, 0.75);
      const by = (rows, k) => rows.find((r) => r.key === k);
      assert.equal(by(all.byProject, "p1").events, 2);
      assert.equal(by(all.byProvider, "codex").outputTokens, 7);
      assert.equal(by(all.byModel, "m-a").inputTokens, 150);
      assert.equal(by(all.byTaskType, "code").events, 2);
      assert.equal(by(all.byAccount, "acc1").events, 2);
      assert.equal(queryUsageSummary(db, { since: 2000 }).totals.events, 2);
      assert.equal(queryUsageSummary(db, { projectId: "p2" }).totals.cacheReadTokens, 3);
      assert.equal(queryUsageSummary(db, { provider: "claude" }).totals.costUsd, 0.75);
    } finally { db.close(); }
  });
});

describe("v2.0 Phase 1 worker-thread client", () => {
  test("ping, search, usage summary, online backup and clean close off the main thread", async () => {
    const d = tmp("worker");
    const dbPath = path.join(d, DB_FILENAME);
    const { db } = openDatabase(dbPath);
    writeFullState(db, complexState());
    recordUsageEvent(db, { provider: "claude", inputTokens: 9 });
    const client = createDbWorkerClient(dbPath);
    try {
      assert.equal(client.running, false, "lazy spawn");
      assert.deepEqual(await client.ping(), { pong: true, threadId: "db_worker" });
      const s = await client.search("honeycomb", { threadId: "t1" });
      assert.equal(s.hasFts5, true);
      assert.deepEqual(s.results.map((r) => r.messageId), ["m2"]);
      assert.equal((await client.usageSummary()).totals.inputTokens, 9);
      const dest = path.join(d, "backup-copy.db");
      const b = await client.backup(dest);
      assert.ok(b.pages > 0);
      const copy = new DatabaseSync(dest, { readOnly: true });
      try { assert.equal(canonicalJson(readFullState(copy)), canonicalJson(complexState())); } finally { copy.close(); }
      await client.checkpoint("PASSIVE");
      await assert.rejects(client.request("nope"), /unknown db worker op/);
    } finally {
      await client.close();
      db.close();
    }
    assert.equal(client.running, false);
    await assert.rejects(client.ping(), /closed/);
  });
});

describe("v2.0 Phase 1 spec doc", () => {
  test("docs/V2_PHASE1_SPEC.md exists, covers the contract, and has no private strings", () => {
    const doc = fs.readFileSync(path.join(root, "docs", "V2_PHASE1_SPEC.md"), "utf8");
    for (const s of ["usage_events", "sync_revisions", "messages_fts", "HMDBK1", "scrypt", "AES-256-GCM", "v2_migrated.marker", "state.json.pre-v2-backup.bak", "db_worker.mjs", "platform.mjs", "WebResourceRequested", "OpenCode", "honeycomb"]) assert.ok(doc.includes(s), s);
    assert.doesNotMatch(doc, /\b[A-Za-z]:[\\/]/, "no drive-letter paths");
    assert.doesNotMatch(doc, /[\\/](?:Users|home)[\\/]/i, "no home-folder paths");
    assert.doesNotMatch(doc, /[\w.+-]+@[\w-]+\.[\w.]+/, "no email addresses");
    const user = String(os.userInfo().username || "");
    if (user.length >= 3) assert.ok(!new RegExp(`\\b${user.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(doc), "no local account name");
    for (const f of ["server/db_store.mjs", "server/db_worker.mjs", "server/db_migrate.mjs"]) {
      assert.doesNotMatch(fs.readFileSync(path.join(root, f), "utf8"), /\b[A-Za-z]:[\\/]|[\\/]Users[\\/]/, f);
    }
  });
});
