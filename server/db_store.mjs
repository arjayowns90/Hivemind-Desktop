// v2.0 Phase 1: SQLite storage engine on Node's built-in node:sqlite (zero third-party dependencies).
// See docs/V2_PHASE1_SPEC.md for the schema, the lossless round-trip contract and the threading model.
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import crypto from "node:crypto";

export const DB_FILENAME = "hivemind.db";
export const DB_SCHEMA_VERSION = 1;
export const PRE_V2_BACKUP_NAME = "state.json.pre-v2-backup.bak";

/** Top-level state keys stored in their own tables (only when the value has the expected container shape). */
export const TABLE_KEYS = Object.freeze(["projects", "threads", "workers", "messages"]);

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, seq INTEGER NOT NULL, in_table INTEGER NOT NULL DEFAULT 0, value TEXT) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS projects (seq INTEGER PRIMARY KEY, id TEXT, payload TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS projects_id ON projects(id);
CREATE TABLE IF NOT EXISTS threads (seq INTEGER PRIMARY KEY, id TEXT, project_id TEXT, updated_at INTEGER, payload TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS threads_id ON threads(id);
CREATE INDEX IF NOT EXISTS threads_updated ON threads(updated_at);
CREATE TABLE IF NOT EXISTS message_lists (thread_id TEXT PRIMARY KEY, seq INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS messages (
  rowid INTEGER PRIMARY KEY, thread_id TEXT NOT NULL, seq INTEGER NOT NULL, id TEXT, role TEXT, at INTEGER,
  text TEXT NOT NULL DEFAULT '', payload TEXT NOT NULL, UNIQUE (thread_id, seq)
);
CREATE INDEX IF NOT EXISTS messages_id ON messages(id);
CREATE TABLE IF NOT EXISTS workers (seq INTEGER PRIMARY KEY, id TEXT, thread_id TEXT, status TEXT, updated_at INTEGER, payload TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS workers_id ON workers(id);
CREATE INDEX IF NOT EXISTS workers_updated ON workers(updated_at);
CREATE TABLE IF NOT EXISTS usage_events (
  id TEXT PRIMARY KEY, at INTEGER NOT NULL, project_id TEXT, thread_id TEXT, worker_id TEXT, provider TEXT, model TEXT,
  account_id TEXT, task_type TEXT, input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_write_tokens INTEGER NOT NULL DEFAULT 0, cost_usd REAL NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS usage_at ON usage_events(at);
CREATE INDEX IF NOT EXISTS usage_project ON usage_events(project_id, at);
-- v2.4.2 (DAT-01): append-only pre-compaction transcripts. Rows are only ever INSERTed (never updated, never trimmed)
-- and live outside writeFullState(), so a whole-state save can never drop them. Additive table: schema_version unchanged.
CREATE TABLE IF NOT EXISTS compacted_archives (
  id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id TEXT NOT NULL, compacted_at INTEGER NOT NULL, summary TEXT,
  message_count INTEGER NOT NULL, payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS compacted_archives_thread ON compacted_archives(thread_id, id);
CREATE TABLE IF NOT EXISTS sync_revisions (
  device_id TEXT NOT NULL, revision INTEGER NOT NULL, sha256 TEXT NOT NULL, applied_at INTEGER NOT NULL, filename TEXT NOT NULL,
  PRIMARY KEY (device_id, revision)
);
-- v2.6.0 Studio departments, Pollen Queue, Honey Climb and Review Council. Additive tables like compacted_archives
-- (schema_version unchanged): written row by row by server/studio_store.mjs, never touched by writeFullState().
CREATE TABLE IF NOT EXISTS studio_departments (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, name TEXT NOT NULL, icon TEXT NOT NULL DEFAULT '🐝', scope TEXT NOT NULL DEFAULT '',
  owns_json TEXT NOT NULL DEFAULT '[]', thread_id TEXT, lead_slot_json TEXT, memory_mode TEXT NOT NULL DEFAULT 'inherit',
  climb_mode TEXT NOT NULL DEFAULT 'inherit', pinned INTEGER NOT NULL DEFAULT 0, sort INTEGER NOT NULL DEFAULT 0,
  archived_at INTEGER, updated_at INTEGER NOT NULL, specialty TEXT
);
CREATE INDEX IF NOT EXISTS studio_departments_project ON studio_departments(project_id, sort);
CREATE TABLE IF NOT EXISTS studio_memory (
  id TEXT PRIMARY KEY, dept_id TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, paths_json TEXT NOT NULL DEFAULT '[]',
  source TEXT NOT NULL, pinned INTEGER NOT NULL DEFAULT 0, superseded_by TEXT, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS studio_memory_dept ON studio_memory(dept_id, created_at);
CREATE TABLE IF NOT EXISTS studio_directives (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, job_id TEXT, message_id TEXT, text TEXT NOT NULL, sha256 TEXT NOT NULL,
  amends_id TEXT, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS studio_directives_project ON studio_directives(project_id, created_at);
CREATE TABLE IF NOT EXISTS studio_jobs (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, thread_id TEXT NOT NULL, status TEXT NOT NULL, workspace TEXT NOT NULL,
  directive_id TEXT, integration_ref TEXT, lead_pick_json TEXT, plan_run_id TEXT, council_json TEXT, limits_json TEXT NOT NULL,
  spent_json TEXT NOT NULL, reason TEXT, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS studio_jobs_project ON studio_jobs(project_id, updated_at);
CREATE TABLE IF NOT EXISTS studio_tasks (
  id TEXT PRIMARY KEY, job_id TEXT NOT NULL, dept_id TEXT NOT NULL, parent_id TEXT, tier INTEGER NOT NULL, worker_id TEXT,
  claim_token TEXT, status TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 0, brief TEXT NOT NULL, base_commit TEXT,
  head_commit TEXT, snapshot_id TEXT, verdict TEXT, score REAL, summary TEXT, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS studio_tasks_job ON studio_tasks(job_id, dept_id, status);
CREATE INDEX IF NOT EXISTS studio_tasks_dept ON studio_tasks(dept_id, status);
CREATE TABLE IF NOT EXISTS studio_snapshots (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, job_id TEXT, run_id TEXT, attempt INTEGER, owns_json TEXT NOT NULL,
  manifest_path TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS studio_snapshots_project ON studio_snapshots(project_id, created_at);
CREATE TABLE IF NOT EXISTS studio_plan_ticks (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, job_id TEXT NOT NULL, plan_rev TEXT, items_json TEXT NOT NULL,
  status TEXT NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS studio_plan_ticks_job ON studio_plan_ticks(job_id);
CREATE TABLE IF NOT EXISTS hill_runs (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, dept_id TEXT, job_id TEXT, thread_id TEXT, kind TEXT NOT NULL,
  spec_json TEXT NOT NULL, spec_sha TEXT NOT NULL, status TEXT NOT NULL, baseline_json TEXT, best_json TEXT, best_commit TEXT,
  spent_json TEXT NOT NULL, deadline_at INTEGER, reason TEXT, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS hill_runs_project ON hill_runs(project_id, updated_at);
CREATE TABLE IF NOT EXISTS hill_attempts (
  run_id TEXT NOT NULL, n INTEGER NOT NULL, commit_sha TEXT, snapshot_id TEXT, worker_id TEXT, measures_json TEXT,
  guards_json TEXT, visual_json TEXT, decision TEXT, reason TEXT, at INTEGER NOT NULL, PRIMARY KEY (run_id, n)
);
CREATE TABLE IF NOT EXISTS council_runs (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, thread_id TEXT, source_json TEXT, target_hash TEXT, topic TEXT,
  status TEXT NOT NULL, result_json TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS council_runs_project ON council_runs(project_id, created_at);
CREATE TABLE IF NOT EXISTS method_revisions (
  project_id TEXT NOT NULL, revision INTEGER NOT NULL, status TEXT NOT NULL, input_hash TEXT, contract_hash TEXT NOT NULL,
  contract_json TEXT NOT NULL, approved_at INTEGER, approved_by TEXT, created_at INTEGER NOT NULL, PRIMARY KEY (project_id, revision)
);
CREATE TABLE IF NOT EXISTS method_grants (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, revision INTEGER NOT NULL, rule_id TEXT NOT NULL, exception_id TEXT NOT NULL,
  predicate_id TEXT NOT NULL, granted_by TEXT NOT NULL, scope_json TEXT NOT NULL, expires_at INTEGER, expires_on_event TEXT,
  ceiling TEXT NOT NULL, recorded_as TEXT NOT NULL, reason TEXT, evidence_json TEXT, revoked_at INTEGER, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS method_grants_project ON method_grants(project_id, revision);
CREATE TABLE IF NOT EXISTS method_gates (
  project_id TEXT NOT NULL, pillar_id TEXT NOT NULL, revision INTEGER NOT NULL,
  gate_state TEXT NOT NULL CHECK (gate_state IN ('locked', 'open_proven', 'open_accepted_unproven')),
  verdict TEXT, updated_at INTEGER NOT NULL, details_json TEXT, PRIMARY KEY (project_id, pillar_id)
);
CREATE TABLE IF NOT EXISTS method_attempts (
  project_id TEXT NOT NULL, pillar_id TEXT NOT NULL, observable_id TEXT NOT NULL, revision INTEGER NOT NULL,
  focused_fixes INTEGER NOT NULL DEFAULT 0, pivots_used INTEGER NOT NULL DEFAULT 0, last_verdict TEXT, updated_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, pillar_id, observable_id, revision)
);
CREATE TABLE IF NOT EXISTS method_evidence (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, revision INTEGER NOT NULL, pillar_id TEXT NOT NULL, capture_hash TEXT,
  recipe_hash TEXT, integration_hash TEXT, evidence_grade TEXT, payload_json TEXT, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS method_evidence_pillar ON method_evidence(project_id, pillar_id, revision, created_at);
CREATE TABLE IF NOT EXISTS media_boards (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, parent_id TEXT, kind TEXT, sort INTEGER NOT NULL DEFAULT 0,
  rev INTEGER NOT NULL DEFAULT 1, data_json TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS media_boards_project ON media_boards(project_id, sort, created_at);
CREATE TABLE IF NOT EXISTS media_shots (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, parent_id TEXT, kind TEXT, sort INTEGER NOT NULL DEFAULT 0,
  rev INTEGER NOT NULL DEFAULT 1, data_json TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS media_shots_project ON media_shots(project_id, sort, created_at);
CREATE TABLE IF NOT EXISTS media_bible (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, parent_id TEXT, kind TEXT, sort INTEGER NOT NULL DEFAULT 0,
  rev INTEGER NOT NULL DEFAULT 1, data_json TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS media_bible_project ON media_bible(project_id, sort, created_at);
CREATE TABLE IF NOT EXISTS media_assets (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, parent_id TEXT, kind TEXT, sort INTEGER NOT NULL DEFAULT 0,
  rev INTEGER NOT NULL DEFAULT 1, data_json TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS media_assets_project ON media_assets(project_id, sort, created_at);
CREATE TABLE IF NOT EXISTS media_runs (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, parent_id TEXT, kind TEXT, sort INTEGER NOT NULL DEFAULT 0,
  rev INTEGER NOT NULL DEFAULT 1, data_json TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS media_runs_project ON media_runs(project_id, sort, created_at);
`;

// External-content FTS5 index over messages.text, kept in sync by triggers (rowid is stable across upserts).
const FTS_SQL = `
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(text, content='messages', content_rowid='rowid', tokenize='unicode61 remove_diacritics 2');
CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, text) VALUES (new.rowid, new.text);
END;
CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
END;
CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE OF text ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
  INSERT INTO messages_fts(rowid, text) VALUES (new.rowid, new.text);
END;
`;

const isPlainObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const toJson = (v) => { const s = JSON.stringify(v); return s === undefined ? "null" : s; };
const intOrNull = (v) => (Number.isFinite(Number(v)) && v !== null && v !== "" && typeof v !== "boolean" ? Math.trunc(Number(v)) : null);
const strOrNull = (v) => (typeof v === "string" && v ? v : null);
/** Own-property assignment that is safe for keys like "__proto__" (JSON.parse creates them as own data properties). */
const setOwn = (obj, k, v) => { Object.defineProperty(obj, k, { value: v, writable: true, enumerable: true, configurable: true }); };

/** Deterministic JSON: object keys sorted recursively, array order kept, undefined / functions dropped like JSON.stringify. */
export function canonicalJson(obj) {
  const norm = (v) => {
    if (v && typeof v === "object" && typeof v.toJSON === "function") v = v.toJSON();
    if (Array.isArray(v)) return v.map((x) => { const n = norm(x); return n === undefined ? null : n; });
    if (v && typeof v === "object") {
      const out = {};
      for (const k of Object.keys(v).sort()) { const n = norm(v[k]); if (n !== undefined) setOwn(out, k, n); }
      return out;
    }
    if (typeof v === "function" || typeof v === "symbol") return undefined;
    return v;
  };
  const s = JSON.stringify(norm(obj));
  return s === undefined ? "null" : s;
}

export const sha256Hex = (s) => crypto.createHash("sha256").update(String(s), "utf8").digest("hex");

/** v2.8.0: columns added to tables that already exist on users' PCs. Additive only, so schema_version stays as it is. */
const ADDED_COLUMNS = Object.freeze([["studio_departments", "specialty", "TEXT"]]);
function addMissingColumns(db) {
  for (const [table, column, type] of ADDED_COLUMNS) {
    if (db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column)) continue;
    try { db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`); } catch (e) { if (!/duplicate column/i.test(String(e?.message))) throw e; } // another connection was faster
  }
}

function hasFtsTable(db) {
  return Boolean(db.prepare("SELECT 1 AS x FROM sqlite_master WHERE name = 'messages_fts'").get());
}

/**
 * Open (and create / upgrade) a Hivemind SQLite database. Writable connections get WAL + synchronous=NORMAL +
 * foreign_keys + busy_timeout, the v1 schema, an FTS5 index when the SQLite build has FTS5, schema_version and a
 * random device_id. Returns { db, hasFts5 }. Throws when the file was written by a newer schema.
 */
export function openDatabase(dbPath, { readOnly = false } = {}) {
  const db = new DatabaseSync(dbPath, readOnly ? { readOnly: true } : {});
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    if (readOnly) return { db, hasFts5: hasFtsTable(db) };
    db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;");
    db.exec(SCHEMA_SQL);
    addMissingColumns(db);
    let hasFts5 = false;
    try { db.exec(FTS_SQL); hasFts5 = true; } catch { hasFts5 = hasFtsTable(db); }
    const get = db.prepare("SELECT value FROM meta WHERE key = ?");
    const put = db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)");
    const found = Number(get.get("schema_version")?.value);
    if (Number.isFinite(found) && found > DB_SCHEMA_VERSION) {
      throw new Error(`${DB_FILENAME} uses schema v${found}, newer than this build supports (v${DB_SCHEMA_VERSION}). Update Hivemind Desktop.`);
    }
    const now = String(Date.now());
    put.run("schema_version", String(DB_SCHEMA_VERSION));
    put.run("device_id", `dev_${crypto.randomBytes(6).toString("hex")}`);
    put.run("revision", "0");
    put.run("created_at", now);
    put.run("updated_at", now);
    return { db, hasFts5 };
  } catch (e) {
    try { db.close(); } catch { /* ignore */ }
    throw e;
  }
}

/** meta table as a plain object ({ schema_version, device_id, revision, created_at, updated_at, ... }). */
export function readMeta(db) {
  const out = {};
  for (const r of db.prepare("SELECT key, value FROM meta").all()) out[r.key] = r.value;
  return out;
}

/** Run fn inside BEGIN IMMEDIATE ... COMMIT, rolling back on any error. */
export function inTransaction(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const r = fn();
    db.exec("COMMIT");
    return r;
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch { /* already rolled back */ }
    throw e;
  }
}

/** Whether a top-level value can live in its dedicated table (otherwise it is stored verbatim in kv). */
function tableShaped(key, v) {
  if (key === "messages") return isPlainObject(v) && Object.values(v).every(Array.isArray);
  return Array.isArray(v);
}

/**
 * Persist a whole state object (the state.json shape) in one transaction. Every array entry is stored as its full JSON
 * payload, so no field is ever lost; messages are upserted by (thread_id, seq) so unchanged rows are not re-indexed.
 * Top-level keys that are not table-shaped (including unknown keys) go to kv verbatim, in their original key order.
 */
export function writeFullState(db, state) {
  if (!isPlainObject(state)) throw new TypeError("writeFullState requires a plain state object");
  inTransaction(db, () => {
    db.exec("DELETE FROM kv");
    const kvPut = db.prepare("INSERT INTO kv (key, seq, in_table, value) VALUES (?, ?, ?, ?)");
    let seq = 0;
    const tableKeys = new Set();
    for (const k of Object.keys(state)) {
      const v = state[k];
      if (v === undefined || typeof v === "function" || typeof v === "symbol") continue;
      if (TABLE_KEYS.includes(k) && tableShaped(k, v)) { kvPut.run(k, seq++, 1, null); tableKeys.add(k); }
      else kvPut.run(k, seq++, 0, toJson(v));
    }
    for (const t of ["projects", "threads", "workers"]) db.exec(`DELETE FROM ${t}`);
    if (tableKeys.has("projects")) {
      const ins = db.prepare("INSERT INTO projects (seq, id, payload) VALUES (?, ?, ?)");
      state.projects.forEach((p, i) => ins.run(i, strOrNull(p?.id), toJson(p)));
    }
    if (tableKeys.has("threads")) {
      const ins = db.prepare("INSERT INTO threads (seq, id, project_id, updated_at, payload) VALUES (?, ?, ?, ?, ?)");
      state.threads.forEach((t, i) => ins.run(i, strOrNull(t?.id), strOrNull(t?.projectId), intOrNull(t?.updatedAt), toJson(t)));
    }
    if (tableKeys.has("workers")) {
      const ins = db.prepare("INSERT INTO workers (seq, id, thread_id, status, updated_at, payload) VALUES (?, ?, ?, ?, ?, ?)");
      state.workers.forEach((w, i) => ins.run(i, strOrNull(w?.id), strOrNull(w?.threadId), strOrNull(w?.status), intOrNull(w?.updatedAt), toJson(w)));
    }
    writeMessages(db, tableKeys.has("messages") ? state.messages : null);
    db.prepare("INSERT INTO meta (key, value) VALUES ('revision', '1') ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)").run();
    db.prepare("INSERT INTO meta (key, value) VALUES ('updated_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(Date.now()));
  });
}

function writeMessages(db, messages) {
  if (!messages) { db.exec("DELETE FROM messages; DELETE FROM message_lists;"); return; }
  const tids = Object.keys(messages);
  db.exec("DELETE FROM message_lists");
  const listIns = db.prepare("INSERT INTO message_lists (thread_id, seq) VALUES (?, ?)");
  tids.forEach((tid, i) => listIns.run(tid, i));
  // Drop rows of threads that no longer have a list, and the tail of lists that got shorter.
  db.exec("DELETE FROM messages WHERE thread_id NOT IN (SELECT thread_id FROM message_lists)");
  const trim = db.prepare("DELETE FROM messages WHERE thread_id = ? AND seq >= ?");
  const upsert = db.prepare(`INSERT INTO messages (thread_id, seq, id, role, at, text, payload) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(thread_id, seq) DO UPDATE SET id = excluded.id, role = excluded.role, at = excluded.at, text = excluded.text, payload = excluded.payload
    WHERE messages.payload IS NOT excluded.payload`);
  for (const tid of tids) {
    const list = messages[tid];
    trim.run(tid, list.length);
    for (let i = 0; i < list.length; i++) {
      const m = list[i];
      upsert.run(tid, i, strOrNull(m?.id), strOrNull(m?.role), intOrNull(m?.at), typeof m?.text === "string" ? m.text : "", toJson(m));
    }
  }
}

/** Rebuild the plain state object written by writeFullState (exact key order, array order and unknown fields). */
export function readFullState(db) {
  const state = {};
  const rows = db.prepare("SELECT key, in_table, value FROM kv ORDER BY seq").all();
  for (const r of rows) {
    if (!r.in_table) { setOwn(state, r.key, JSON.parse(r.value)); continue; }
    if (r.key === "messages") {
      const messages = {};
      for (const l of db.prepare("SELECT thread_id FROM message_lists ORDER BY seq").all()) setOwn(messages, l.thread_id, []);
      for (const m of db.prepare("SELECT m.thread_id, m.payload FROM messages m JOIN message_lists l ON l.thread_id = m.thread_id ORDER BY l.seq, m.seq").all()) {
        messages[m.thread_id].push(JSON.parse(m.payload));
      }
      setOwn(state, "messages", messages);
    } else if (TABLE_KEYS.includes(r.key)) {
      setOwn(state, r.key, db.prepare(`SELECT payload FROM ${r.key} ORDER BY seq`).all().map((x) => JSON.parse(x.payload)));
    }
  }
  return state;
}

// ---------------------------------------------------------------- v2.9.0 (MTH-02) production contract
export const GATE_STATES = Object.freeze(["locked", "open_proven", "open_accepted_unproven"]);
/** The pivots of a pillar outlive its revisions, so they sit in one row of their own: no observable, revision 0. */
const PIVOT_ROW = Object.freeze({ observable: "", revision: 0 });

/**
 * The five method_* tables: contract revisions, exception grants, gates, attempts and evidence. SQLite is the authority; the
 * files in docs/production are copies of it. Plain rows in, plain objects out; the rules live in server/methods.mjs and
 * server/production_gate.mjs.
 */
export function createMethodStore(db, { now = Date.now } = {}) {
  const parse = (s, fallback = null) => { try { return s == null ? fallback : JSON.parse(s); } catch { return fallback; } };
  const id = (prefix) => `${prefix}_${crypto.randomBytes(8).toString("hex")}`;
  const revisionOf = (r) => r && { projectId: r.project_id, revision: r.revision, status: r.status, inputHash: r.input_hash, contractHash: r.contract_hash, contract: parse(r.contract_json), approvedAt: r.approved_at, approvedBy: r.approved_by, createdAt: r.created_at };
  const grantOf = (r) => r && {
    id: r.id, projectId: r.project_id, revision: r.revision, ruleId: r.rule_id, exceptionId: r.exception_id, predicateId: r.predicate_id, grantedBy: r.granted_by, scope: parse(r.scope_json, {}),
    expiresAt: r.expires_at, expiresOn: r.expires_on_event ? r.expires_on_event.split(",") : [], ceiling: r.ceiling, recordedAs: r.recorded_as, reason: r.reason, evidence: parse(r.evidence_json), revokedAt: r.revoked_at, createdAt: r.created_at,
  };
  const gateOf = (r) => r && { projectId: r.project_id, pillarId: r.pillar_id, revision: r.revision, state: r.gate_state, verdict: r.verdict, updatedAt: r.updated_at, details: parse(r.details_json, {}) };
  const attemptOf = (r) => r && { projectId: r.project_id, pillarId: r.pillar_id, observableId: r.observable_id, revision: r.revision, focusedFixes: r.focused_fixes, pivotsUsed: r.pivots_used, lastVerdict: r.last_verdict, updatedAt: r.updated_at };
  const evidenceOf = (r) => r && { id: r.id, projectId: r.project_id, revision: r.revision, pillarId: r.pillar_id, captureHash: r.capture_hash, recipeHash: r.recipe_hash, integrationHash: r.integration_hash, grade: r.evidence_grade, payload: parse(r.payload_json, {}), createdAt: r.created_at };
  const getAttempt = (projectId, pillarId, observableId, revision) => attemptOf(stmt(db, "SELECT * FROM method_attempts WHERE project_id = ? AND pillar_id = ? AND observable_id = ? AND revision = ?").get(projectId, pillarId, observableId, revision)) || null;
  return {
    transaction: (fn) => (db.isTransaction ? fn() : inTransaction(db, fn)),
    // revisions
    nextRevision: (projectId) => Number(stmt(db, "SELECT COALESCE(MAX(revision), 0) + 1 AS n FROM method_revisions WHERE project_id = ?").get(projectId).n),
    addRevision({ projectId, revision, status, inputHash = null, contractHash, contractJson }) {
      stmt(db, "INSERT INTO method_revisions (project_id, revision, status, input_hash, contract_hash, contract_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(projectId, revision, status, inputHash, contractHash, contractJson, now());
      return this.getRevision(projectId, revision);
    },
    getRevision: (projectId, revision) => revisionOf(stmt(db, "SELECT * FROM method_revisions WHERE project_id = ? AND revision = ?").get(projectId, revision)) || null,
    listRevisions: (projectId) => stmt(db, "SELECT * FROM method_revisions WHERE project_id = ? ORDER BY revision").all(projectId).map(revisionOf),
    /** The approved revision, else the newest open draft, else null (= a legacy project). */
    activeRevision: (projectId) => revisionOf(stmt(db, "SELECT * FROM method_revisions WHERE project_id = ? AND status <> 'superseded' ORDER BY (status = 'approved') DESC, revision DESC LIMIT 1").get(projectId)) || null,
    hasContract: (projectId) => Boolean(stmt(db, "SELECT 1 AS x FROM method_revisions WHERE project_id = ? LIMIT 1").get(projectId)),
    approveRevision(projectId, revision, approvedBy) {
      stmt(db, "UPDATE method_revisions SET status = 'superseded' WHERE project_id = ? AND revision <> ?").run(projectId, revision);
      stmt(db, "UPDATE method_revisions SET status = 'approved', approved_at = ?, approved_by = ? WHERE project_id = ? AND revision = ?").run(now(), approvedBy, projectId, revision);
      return this.getRevision(projectId, revision);
    },
    // grants
    addGrant(g) {
      const row = { id: g.id || id("grant"), at: now() };
      stmt(db, "INSERT INTO method_grants (id, project_id, revision, rule_id, exception_id, predicate_id, granted_by, scope_json, expires_at, expires_on_event, ceiling, recorded_as, reason, evidence_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(row.id, g.projectId, g.revision, g.ruleId, g.exceptionId, g.predicateId, g.grantedBy, canonicalJson(g.scope || {}), intOrNull(g.expiresAt), (g.expiresOn || []).join(",") || null, g.ceiling, g.recordedAs, strOrNull(g.reason), g.evidence == null ? null : canonicalJson(g.evidence), row.at);
      return this.getGrant(row.id);
    },
    getGrant: (grantId) => grantOf(stmt(db, "SELECT * FROM method_grants WHERE id = ?").get(grantId)) || null,
    listGrants: (projectId) => stmt(db, "SELECT * FROM method_grants WHERE project_id = ? ORDER BY created_at, id").all(projectId).map(grantOf),
    revokeGrant: (grantId) => Number(stmt(db, "UPDATE method_grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(now(), grantId).changes) > 0,
    // gates
    getGate: (projectId, pillarId) => gateOf(stmt(db, "SELECT * FROM method_gates WHERE project_id = ? AND pillar_id = ?").get(projectId, pillarId)) || null,
    listGates: (projectId) => stmt(db, "SELECT * FROM method_gates WHERE project_id = ? ORDER BY pillar_id").all(projectId).map(gateOf),
    setGate({ projectId, pillarId, revision, state, verdict = null, details = {} }) {
      if (!GATE_STATES.includes(state)) throw new Error(`Unknown gate state: ${String(state).slice(0, 40)}`);
      stmt(db, "INSERT INTO method_gates (project_id, pillar_id, revision, gate_state, verdict, updated_at, details_json) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(project_id, pillar_id) DO UPDATE SET revision = excluded.revision, gate_state = excluded.gate_state, verdict = excluded.verdict, updated_at = excluded.updated_at, details_json = excluded.details_json")
        .run(projectId, pillarId, revision, state, verdict, now(), canonicalJson(details || {}));
      return this.getGate(projectId, pillarId);
    },
    /** Gates of pillars the approved contract no longer has. */
    dropGatesExcept(projectId, pillarIds) { for (const g of this.listGates(projectId)) if (!pillarIds.includes(g.pillarId)) stmt(db, "DELETE FROM method_gates WHERE project_id = ? AND pillar_id = ?").run(projectId, g.pillarId); },
    // attempts
    getAttempt,
    listAttempts: (projectId, pillarId, revision) => stmt(db, "SELECT * FROM method_attempts WHERE project_id = ? AND pillar_id = ? AND revision = ? AND observable_id <> '' ORDER BY observable_id").all(projectId, pillarId, revision).map(attemptOf),
    countFix(projectId, pillarId, observableId, revision, verdict = null) {
      stmt(db, "INSERT INTO method_attempts (project_id, pillar_id, observable_id, revision, focused_fixes, last_verdict, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?) ON CONFLICT(project_id, pillar_id, observable_id, revision) DO UPDATE SET focused_fixes = focused_fixes + 1, last_verdict = excluded.last_verdict, updated_at = excluded.updated_at")
        .run(projectId, pillarId, observableId, revision, verdict, now());
      return getAttempt(projectId, pillarId, observableId, revision);
    },
    pivots: (projectId, pillarId) => getAttempt(projectId, pillarId, PIVOT_ROW.observable, PIVOT_ROW.revision)?.pivotsUsed || 0,
    countPivot(projectId, pillarId) {
      stmt(db, "INSERT INTO method_attempts (project_id, pillar_id, observable_id, revision, pivots_used, updated_at) VALUES (?, ?, ?, ?, 1, ?) ON CONFLICT(project_id, pillar_id, observable_id, revision) DO UPDATE SET pivots_used = pivots_used + 1, updated_at = excluded.updated_at")
        .run(projectId, pillarId, PIVOT_ROW.observable, PIVOT_ROW.revision, now());
      return this.pivots(projectId, pillarId);
    },
    // evidence
    addEvidence({ projectId, revision, pillarId, captureHash = null, recipeHash = null, integrationHash = null, grade = null, payload = {} }) {
      const key = id("ev");
      stmt(db, "INSERT INTO method_evidence (id, project_id, revision, pillar_id, capture_hash, recipe_hash, integration_hash, evidence_grade, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(key, projectId, revision, pillarId, captureHash, recipeHash, integrationHash, grade, canonicalJson(payload || {}), now());
      return evidenceOf(stmt(db, "SELECT * FROM method_evidence WHERE id = ?").get(key));
    },
    listEvidence: (projectId, { pillarId = null, revision = null, grade = null } = {}) => stmt(db, "SELECT * FROM method_evidence WHERE project_id = ? ORDER BY created_at, rowid").all(projectId).map(evidenceOf)
      .filter((e) => (pillarId === null || e.pillarId === pillarId) && (revision === null || e.revision === revision) && (grade === null || e.grade === grade)),
  };
}

// ---------------------------------------------------------------- v2.4.2 (DAT-06) incremental per-row writes
// Routine saves (a new chat message, a streaming worker tick, one settings key) touch ONE row each instead of
// re-writing every kv / thread / worker row and re-upserting every message like writeFullState() does. Rows keep the
// exact payload shape writeFullState() produces, so readFullState() returns the identical state either way.
// writeFullState() stays the path for bulk changes (compaction, thread deletion, restore, migration, save({ full })).
const stmtCache = new WeakMap();
function stmt(db, sql) {
  let m = stmtCache.get(db);
  if (!m) { m = new Map(); stmtCache.set(db, m); }
  let s = m.get(sql);
  if (!s) { s = db.prepare(sql); m.set(sql, s); }
  return s;
}

/** Keys whose rows live in their own table (kv in_table = 1) in this database; incremental writes need them. */
export function tableBackedKeys(db) {
  return new Set(stmt(db, "SELECT key FROM kv WHERE in_table = 1").all().map((r) => r.key));
}

/** Upsert ONE message row at (threadId, seq) and make sure the thread has a message_lists entry (appended last). */
export function appendMessageRow(db, threadId, seq, msg) {
  const tid = String(threadId);
  stmt(db, "INSERT OR IGNORE INTO message_lists (thread_id, seq) SELECT ?, COALESCE(MAX(seq), -1) + 1 FROM message_lists").run(tid);
  stmt(db, `INSERT INTO messages (thread_id, seq, id, role, at, text, payload) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(thread_id, seq) DO UPDATE SET id = excluded.id, role = excluded.role, at = excluded.at, text = excluded.text, payload = excluded.payload
    WHERE messages.payload IS NOT excluded.payload`)
    .run(tid, Math.trunc(Number(seq)), strOrNull(msg?.id), strOrNull(msg?.role), intOrNull(msg?.at), typeof msg?.text === "string" ? msg.text : "", toJson(msg));
}

/** Rewrite ONE thread header row (matched by id, its position kept). Returns false when no row has that id. */
export function updateThreadMetaRow(db, thread) {
  if (!strOrNull(thread?.id)) return false;
  const r = stmt(db, "UPDATE threads SET project_id = ?, updated_at = ?, payload = ? WHERE id = ?")
    .run(strOrNull(thread.projectId), intOrNull(thread.updatedAt), toJson(thread), thread.id);
  return Number(r.changes) > 0;
}

/** Update ONE worker row by id, or append it after the last row (array order is kept). */
export function upsertWorkerRow(db, worker) {
  const id = strOrNull(worker?.id);
  if (!id) throw new TypeError("upsertWorkerRow requires a worker id");
  const vals = [strOrNull(worker.threadId), strOrNull(worker.status), intOrNull(worker.updatedAt), toJson(worker)];
  const r = stmt(db, "UPDATE workers SET thread_id = ?, status = ?, updated_at = ?, payload = ? WHERE id = ?").run(...vals, id);
  if (Number(r.changes) > 0) return;
  stmt(db, "INSERT INTO workers (seq, id, thread_id, status, updated_at, payload) SELECT COALESCE(MAX(seq), -1) + 1, ?, ?, ?, ?, ? FROM workers").run(id, ...vals);
}

/** Delete worker rows whose id is not in keepIds (capped finished history). Returns the number of rows removed. */
export function pruneWorkerRows(db, keepIds) {
  const keep = JSON.stringify([...(keepIds || [])].filter((x) => typeof x === "string"));
  const r = stmt(db, "DELETE FROM workers WHERE id IS NULL OR id NOT IN (SELECT value FROM json_each(?))").run(keep);
  return Number(r.changes) || 0;
}

/** Upsert ONE non-table top-level key in kv (appended in key order when new); undefined deletes it. */
export function upsertKvKey(db, key, value) {
  const k = String(key);
  if (TABLE_KEYS.includes(k)) throw new TypeError(`upsertKvKey: ${k} lives in its own table`);
  if (value === undefined || typeof value === "function" || typeof value === "symbol") { stmt(db, "DELETE FROM kv WHERE key = ? AND in_table = 0").run(k); return; }
  stmt(db, `INSERT INTO kv (key, seq, in_table, value) SELECT ?, COALESCE(MAX(seq), -1) + 1, 0, ? FROM kv WHERE true
    ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE kv.in_table = 0`).run(k, toJson(value));
}

function bumpRevision(db) {
  stmt(db, "INSERT INTO meta (key, value) VALUES ('revision', '1') ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)").run();
  stmt(db, "INSERT INTO meta (key, value) VALUES ('updated_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(Date.now()));
}

/**
 * Write a batch of changed rows in ONE small transaction: { messages: [{ threadId, seq, msg }], threads: [thread],
 * workers: [worker], keepWorkerIds: [id] | null, kv: [[key, value]] }. Returns false (and rolls back, writing
 * nothing) when a thread row is missing, so the caller falls back to writeFullState().
 */
export function writeRowsIncremental(db, { messages = [], threads = [], workers = [], keepWorkerIds = null, kv = [] } = {}) {
  const MISSING = Symbol("missing-row");
  try {
    inTransaction(db, () => {
      for (const t of threads) if (!updateThreadMetaRow(db, t)) throw MISSING;
      for (const m of messages) appendMessageRow(db, m.threadId, m.seq, m.msg);
      if (keepWorkerIds) pruneWorkerRows(db, keepWorkerIds);
      for (const w of workers) upsertWorkerRow(db, w);
      for (const [k, v] of kv) upsertKvKey(db, k, v);
      bumpRevision(db);
    });
  } catch (e) {
    if (e === MISSING) return false;
    throw e;
  }
  return true;
}

// ---------------------------------------------------------------- v2.4.2 (DAT-01) durable compaction archives
/**
 * Append ONE full pre-compaction snapshot ({ messages: [...] }) for a thread. Append-only: there is no update, trim or
 * delete helper for this table. Returns { id, compactedAt, count }.
 */
export function appendCompactedArchive(db, { threadId, compactedAt = Date.now(), summary = null, messages = [] } = {}) {
  if (!threadId) throw new TypeError("appendCompactedArchive requires a threadId");
  const list = Array.isArray(messages) ? messages : [];
  const at = intOrNull(compactedAt) ?? Date.now();
  const r = db.prepare("INSERT INTO compacted_archives (thread_id, compacted_at, summary, message_count, payload) VALUES (?, ?, ?, ?, ?)")
    .run(String(threadId), at, typeof summary === "string" ? summary : null, list.length, toJson({ messages: list }));
  return { id: Number(r.lastInsertRowid), compactedAt: at, count: list.length };
}

/** Every archived snapshot of a thread, oldest first: [{ id, at, count, summary, messages }]. */
export function readCompactedArchives(db, threadId) {
  return db.prepare("SELECT id, compacted_at, summary, message_count, payload FROM compacted_archives WHERE thread_id = ? ORDER BY id").all(String(threadId)).map((r) => {
    let messages = [];
    try { const p = JSON.parse(r.payload); messages = Array.isArray(p?.messages) ? p.messages : []; } catch { messages = []; }
    return { id: Number(r.id), at: Number(r.compacted_at), count: Number(r.message_count), summary: r.summary ?? null, messages };
  });
}

/** { count, latestAt } of a thread's archive (lightweight metadata kept on the thread object). */
export function compactedArchiveMeta(db, threadId) {
  const r = db.prepare("SELECT COUNT(*) AS n, MAX(compacted_at) AS latest FROM compacted_archives WHERE thread_id = ?").get(String(threadId)) || {};
  return { count: Number(r.n) || 0, latestAt: r.latest == null ? null : Number(r.latest) };
}

/**
 * One-time, idempotent migration: move legacy `thread.compactedArchive` snapshot arrays (v2.2.1 - v2.4.1 kept them
 * inside thread.payload) into compacted_archives. A snapshot already present (same thread, time and count) is never
 * inserted twice. Mutates `state.threads` (array -> { count, latestAt } in compactedArchiveMeta) and returns the
 * number of snapshots moved; the caller saves the slimmer state afterwards.
 */
export function migrateCompactedArchives(db, state) {
  const threads = Array.isArray(state?.threads) ? state.threads : [];
  if (!threads.some((t) => Array.isArray(t?.compactedArchive))) return 0;
  let moved = 0;
  inTransaction(db, () => {
    const exists = db.prepare("SELECT 1 AS x FROM compacted_archives WHERE thread_id = ? AND compacted_at = ? AND message_count = ? LIMIT 1");
    for (const t of threads) {
      if (!t?.id || !Array.isArray(t.compactedArchive)) continue;
      for (const snap of t.compactedArchive) {
        const msgs = Array.isArray(snap?.messages) ? snap.messages : [];
        const at = intOrNull(snap?.at) ?? 0;
        if (exists.get(String(t.id), at, msgs.length)) continue;
        appendCompactedArchive(db, { threadId: t.id, compactedAt: at, summary: typeof snap?.summary === "string" ? snap.summary : null, messages: msgs });
        moved++;
      }
    }
  });
  for (const t of threads) {
    if (!t?.id || !Array.isArray(t.compactedArchive)) continue;
    delete t.compactedArchive;
    t.compactedArchiveMeta = compactedArchiveMeta(db, t.id);
  }
  return moved;
}

/** For a JSON-target restore of a SQLite bundle: put every archived snapshot back on its thread (`compactedArchive`). */
export function foldCompactedArchivesIntoState(db, state) {
  let has = false;
  try { has = Boolean(db.prepare("SELECT 1 AS x FROM sqlite_master WHERE name = 'compacted_archives'").get()); } catch { has = false; }
  if (!has || !Array.isArray(state?.threads)) return state;
  for (const t of state.threads) {
    if (!t?.id) continue;
    const snaps = readCompactedArchives(db, t.id);
    if (!snaps.length) continue;
    t.compactedArchive = snaps.map(({ id, ...s }) => s);
    delete t.compactedArchiveMeta;
  }
  return state;
}

// ---------------------------------------------------------------- usage / cost ledger (Phase 2 reads this)
const usageInt = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Math.round(Number(v)) : 0);

/** Record one usage event. Accepts snake_case or camelCase fields. Returns the stored id. */
export function recordUsageEvent(db, ev = {}) {
  const pick = (a, b) => (ev[a] !== undefined ? ev[a] : ev[b]);
  const cost = Number(pick("cost_usd", "costUsd"));
  const row = {
    id: strOrNull(ev.id) || `use_${crypto.randomBytes(8).toString("hex")}`,
    at: intOrNull(ev.at) ?? Date.now(),
    project_id: strOrNull(pick("project_id", "projectId")), thread_id: strOrNull(pick("thread_id", "threadId")),
    worker_id: strOrNull(pick("worker_id", "workerId")), provider: strOrNull(ev.provider), model: strOrNull(ev.model),
    account_id: strOrNull(pick("account_id", "accountId")), task_type: strOrNull(pick("task_type", "taskType")),
    input_tokens: usageInt(pick("input_tokens", "inputTokens")), output_tokens: usageInt(pick("output_tokens", "outputTokens")),
    cache_read_tokens: usageInt(pick("cache_read_tokens", "cacheReadTokens")), cache_write_tokens: usageInt(pick("cache_write_tokens", "cacheWriteTokens")),
    cost_usd: Number.isFinite(cost) && cost >= 0 ? cost : 0, duration_ms: usageInt(pick("duration_ms", "durationMs")),
  };
  db.prepare(`INSERT OR REPLACE INTO usage_events (id, at, project_id, thread_id, worker_id, provider, model, account_id, task_type,
    input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, duration_ms)
    VALUES (:id, :at, :project_id, :thread_id, :worker_id, :provider, :model, :account_id, :task_type,
    :input_tokens, :output_tokens, :cache_read_tokens, :cache_write_tokens, :cost_usd, :duration_ms)`).run(row);
  return row.id;
}

const USAGE_GROUPS = Object.freeze({ byProject: "project_id", byProvider: "provider", byModel: "model", byTaskType: "task_type", byAccount: "account_id" });
const SUM_COLS = `COUNT(*) AS events, COALESCE(SUM(input_tokens), 0) AS inputTokens, COALESCE(SUM(output_tokens), 0) AS outputTokens,
  COALESCE(SUM(cache_read_tokens), 0) AS cacheReadTokens, COALESCE(SUM(cache_write_tokens), 0) AS cacheWriteTokens,
  COALESCE(SUM(cost_usd), 0) AS costUsd, COALESCE(SUM(duration_ms), 0) AS durationMs`;

/** Aggregate usage: { totals, byProject, byProvider, byModel, byTaskType, byAccount } (each group row: { key, ...sums }). */
export function queryUsageSummary(db, { since = null, projectId = null, provider = null } = {}) {
  const where = []; const params = {};
  if (intOrNull(since) != null) { where.push("at >= :since"); params.since = intOrNull(since); }
  if (projectId) { where.push("project_id = :projectId"); params.projectId = String(projectId); }
  if (provider) { where.push("provider = :provider"); params.provider = String(provider); }
  const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const plain = (r) => ({ ...r, costUsd: Math.round(Number(r.costUsd) * 1e6) / 1e6 });
  const out = { totals: plain(db.prepare(`SELECT ${SUM_COLS} FROM usage_events ${w}`).get(params)) };
  for (const [name, col] of Object.entries(USAGE_GROUPS)) {
    out[name] = db.prepare(`SELECT ${col} AS key, ${SUM_COLS} FROM usage_events ${w} GROUP BY ${col} ORDER BY costUsd DESC, events DESC, key`).all(params).map(plain);
  }
  return out;
}

// ---------------------------------------------------------------- search
/** Turn arbitrary user text into a safe FTS5 query: every word becomes a quoted prefix term ("foo"*), implicitly ANDed. */
export function ftsQueryFrom(q) {
  const words = String(q ?? "").slice(0, 200).match(/[\p{L}\p{N}_]+/gu) || [];
  return words.slice(0, 16).map((w) => `"${w}"*`).join(" ");
}

/**
 * Message search. FTS5 MATCH (sanitized, never a syntax error) when available, parameterized LIKE otherwise.
 * Returns [{ threadId, messageIndex, messageId, role, at, snippet }] newest first.
 */
export function searchMessagesDb(db, hasFts5, query, { limit = 50, threadId = null } = {}) {
  const q = String(query ?? "").trim();
  if (q.length < 2) return [];
  const lim = Math.max(1, Math.min(500, Number(limit) || 50));
  const params = { lim };
  let sql;
  if (hasFts5) {
    const fts = ftsQueryFrom(q);
    if (!fts) return [];
    params.fts = fts;
    sql = `SELECT m.thread_id, m.seq, m.id, m.role, m.at, m.text FROM messages_fts f JOIN messages m ON m.rowid = f.rowid
      WHERE messages_fts MATCH :fts ${threadId ? "AND m.thread_id = :tid" : ""} ORDER BY m.at DESC, m.rowid DESC LIMIT :lim`;
  } else {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 16);
    const conds = words.map((w, i) => { params[`w${i}`] = `%${w.replace(/[\\%_]/g, (c) => `\\${c}`)}%`; return `lower(m.text) LIKE :w${i} ESCAPE '\\'`; });
    sql = `SELECT m.thread_id, m.seq, m.id, m.role, m.at, m.text FROM messages m WHERE ${conds.join(" AND ")}
      ${threadId ? "AND m.thread_id = :tid" : ""} ORDER BY m.at DESC, m.rowid DESC LIMIT :lim`;
  }
  if (threadId) params.tid = String(threadId);
  const first = (q.match(/[\p{L}\p{N}_]+/u) || [q])[0].toLowerCase();
  return db.prepare(sql).all(params).map((r) => {
    const text = String(r.text || "");
    const at = Math.max(0, text.toLowerCase().indexOf(first));
    const start = Math.max(0, at - 70);
    const raw = text.slice(start, at + first.length + 70).replace(/\s/g, " ");
    return { threadId: r.thread_id, messageIndex: r.seq, messageId: r.id, role: r.role, at: r.at, snippet: `${start > 0 ? "…" : ""}${raw}${start + raw.length < text.length ? "…" : ""}` };
  });
}

/** PRAGMA wal_checkpoint(PASSIVE | FULL | RESTART | TRUNCATE). Returns { busy, log, checkpointed }. */
export function checkpoint(db, mode = "PASSIVE") {
  const m = String(mode).toUpperCase();
  if (!["PASSIVE", "FULL", "RESTART", "TRUNCATE"].includes(m)) throw new Error(`bad checkpoint mode: ${mode}`);
  const r = db.prepare(`PRAGMA wal_checkpoint(${m})`).get() || {};
  return { busy: r.busy, log: r.log, checkpointed: r.checkpointed };
}

/** PRAGMA quick_check; throws unless the database reports "ok". */
export function quickCheck(db) {
  const rows = db.prepare("PRAGMA quick_check").all();
  const vals = rows.map((r) => Object.values(r)[0]);
  if (vals.length !== 1 || vals[0] !== "ok") throw new Error(`${DB_FILENAME} failed integrity check: ${vals.slice(0, 5).join("; ")}`);
  return true;
}

// ---------------------------------------------------------------- worker thread client
/**
 * Lazy worker_threads client for heavy reads (search, usage summary, online backup, checkpoint) so synchronous
 * node:sqlite calls never block the main HTTP / SSE event loop. The worker is unref'd while idle; close() shuts it down.
 */
export function createDbWorkerClient(dbPath) {
  let worker = null; let nextId = 1; let closed = false;
  const pending = new Map();
  const failAll = (err) => { for (const p of pending.values()) p.reject(err); pending.clear(); };
  const startWorker = () => {
    worker = new Worker(new URL("./db_worker.mjs", import.meta.url));
    worker.on("message", (msg) => {
      const p = pending.get(msg?.id);
      if (!p) return;
      pending.delete(msg.id);
      if (!pending.size) worker?.unref();
      if (msg.ok) p.resolve(msg.result); else p.reject(Object.assign(new Error(msg.error || "db worker error"), { code: msg.code }));
    });
    worker.on("error", (e) => { failAll(e); worker = null; });
    worker.on("exit", (code) => { if (pending.size) failAll(new Error(`db worker exited (${code})`)); worker = null; });
    worker.unref();
  };
  const request = (op, payload = {}) => {
    if (closed) return Promise.reject(new Error("db worker client is closed"));
    if (!worker) startWorker();
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      worker.ref();
      worker.postMessage({ id, op, dbPath, payload });
    });
  };
  return {
    request,
    ping: () => request("ping"),
    search: (query, opts = {}) => request("search", { query, ...opts }),
    backup: (destPath) => request("backup", { destPath }),
    usageSummary: (filter = {}) => request("usageSummary", filter),
    checkpoint: (mode = "PASSIVE") => request("checkpoint", { mode }),
    get running() { return Boolean(worker); },
    async close() {
      if (closed) return;
      closed = true;
      const w = worker;
      if (!w) return;
      try {
        const id = nextId++;
        await new Promise((resolve) => { pending.set(id, { resolve, reject: resolve }); w.ref(); w.postMessage({ id, op: "close", dbPath }); });
      } catch { /* terminating anyway */ }
      await w.terminate();
      worker = null;
    },
  };
}
