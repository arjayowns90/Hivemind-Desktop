// v2.0 Phase 1: lossless, verified, crash-resumable state.json -> hivemind.db migration.
// state.json is never modified or deleted; it is also copied once to state.json.pre-v2-backup.bak.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { DB_FILENAME, DB_SCHEMA_VERSION, PRE_V2_BACKUP_NAME, openDatabase, writeFullState, readFullState, canonicalJson, sha256Hex, checkpoint, quickCheck } from "./db_store.mjs";
import { LAST_GOOD_DB_NAME, markRecoveryPending } from "./storage_hygiene.mjs";

/** Must equal state_store.mjs V2_MARKER_FILE (kept local to avoid a circular import; pinned by a test). */
export const V2_MARKER_NAME = "v2_migrated.marker";
export const V2_MARKER_CONTENT = "2.0.0\n";
const RETRY_CODES = ["EBUSY", "EPERM", "EACCES"];
const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
const sleepSync = (ms) => Atomics.wait(sleepBuf, 0, 0, ms);

function withRetry(fn, { retries = 15, delayMs = 40 } = {}) {
  for (let attempt = 1; ; attempt++) {
    try { return fn(); } catch (e) {
      if (!RETRY_CODES.includes(e?.code) || attempt > retries) throw e;
      sleepSync(delayMs);
    }
  }
}

const rmIfExists = (p) => withRetry(() => { try { fs.unlinkSync(p); } catch (e) { if (e?.code !== "ENOENT") throw e; } });
const sidecars = (p) => [p, `${p}-wal`, `${p}-shm`, `${p}-journal`];

function writeMarkerAtomic(markerPath) {
  const tmp = `${markerPath}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  const fd = fs.openSync(tmp, "w");
  try { fs.writeSync(fd, V2_MARKER_CONTENT); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  try { withRetry(() => fs.renameSync(tmp, markerPath)); } catch (e) { rmIfExists(tmp); throw e; }
}

/** Copy state.json to the pre-v2 backup once (never overwrites an existing backup). Returns the backup path or null. */
function ensurePreV2Backup(statePath, backupPath) {
  if (!fs.existsSync(statePath)) return fs.existsSync(backupPath) ? backupPath : null;
  if (!fs.existsSync(backupPath)) withRetry(() => fs.copyFileSync(statePath, backupPath, fs.constants.COPYFILE_EXCL));
  return backupPath;
}

// ---------------------------------------------------------------- v2.5.1 confirmed corruption -> last-good restore
const SQLITE_CORRUPT = 11;
const SQLITE_CORRUPT_VTAB = 267; // damaged search index only: rebuildable, never worth restoring an older database for
const SQLITE_NOTADB = 26;
const CHECK_FAILED = "EDBCHECKFAILED";
/** Quarantined corrupt databases: hivemind.db.corrupt.<ts>.bak (its sidecars are <that name>-wal / -shm / -journal). */
export const DB_QUARANTINE_RE = /^hivemind\.db\.corrupt\..+\.bak(?:-wal|-shm|-journal)?$/;

/**
 * True ONLY for confirmed corruption: SQLITE_CORRUPT, SQLITE_NOTADB, or an integrity PRAGMA that completed and reported
 * damage. SQLITE_BUSY, a full disk, I/O, permission, schema and migration errors are never corruption.
 */
export function isConfirmedDbCorruption(e) {
  if (!e) return false;
  if ([CHECK_FAILED, "SQLITE_CORRUPT", "SQLITE_NOTADB"].includes(e.code)) return true;
  if (e.code !== "ERR_SQLITE_ERROR" || e.errcode === SQLITE_CORRUPT_VTAB) return false;
  return [SQLITE_CORRUPT, SQLITE_NOTADB].includes(Number(e.errcode) & 0xff);
}

/** Run quick_check / integrity_check; a completed check that reports damage throws a confirmed-corruption error. */
function assertIntact(db, pragma) {
  const vals = db.prepare(`PRAGMA ${pragma}`).all().map((r) => Object.values(r)[0]);
  if (vals.length !== 1 || vals[0] !== "ok") throw Object.assign(new Error(`${DB_FILENAME} failed ${pragma}: ${vals.slice(0, 5).join("; ")}`), { code: CHECK_FAILED });
}

function verifyExisting(dbPath) {
  const { db } = openDatabase(dbPath);
  try { assertIntact(db, "quick_check"); } finally { db.close(); }
}

const quarantinedDbs = (dataDir) => fs.readdirSync(dataDir).filter((n) => DB_QUARANTINE_RE.test(n));
const blockedError = (why, cause) => Object.assign(
  new Error(`${DB_FILENAME} is damaged and could not be restored automatically: ${why}. No new database was created, so your files are still in the data folder. Restore a backup or contact support before starting again.`),
  { code: "EDBRECOVERYBLOCKED", cause },
);

/** Copy the last-good backup next to the database and prove the COPY is usable. Returns its path; throws when it is not. */
function stageLastGood(dataDir) {
  const src = path.join(dataDir, LAST_GOOD_DB_NAME);
  const staged = path.join(dataDir, `${DB_FILENAME}.restore-${crypto.randomBytes(6).toString("hex")}.tmp`);
  try {
    withRetry(() => fs.copyFileSync(src, staged, fs.constants.COPYFILE_EXCL));
    const db = new DatabaseSync(staged);
    try {
      db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = DELETE;"); // one self-contained file, no sidecars
      assertIntact(db, "integrity_check");
      const version = Number(db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value);
      if (!(version <= DB_SCHEMA_VERSION)) throw new Error(`unsupported schema version ${version}`);
      if (!Object.keys(readFullState(db)).length) throw new Error("it contains no saved data");
    } finally { db.close(); }
    const fd = fs.openSync(staged, "r+");
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    return staged;
  } catch (e) {
    for (const p of sidecars(staged)) { try { rmIfExists(p); } catch { /* best effort */ } }
    throw e;
  }
}

/**
 * Replace a confirmed-corrupt hivemind.db with a verified copy of hivemind.db.last-good.bak. The caller must have closed
 * every handle first. The damaged database and its sidecars are renamed together into quarantine, never deleted; a
 * failed swap puts them back. Throws EDBRECOVERYBLOCKED instead of ever continuing with an empty database.
 */
export function restoreFromLastGood(dataDir, cause, { now = Date.now } = {}) {
  if (!isConfirmedDbCorruption(cause)) throw cause;
  const dbPath = path.join(dataDir, DB_FILENAME);
  const lastGood = path.join(dataDir, LAST_GOOD_DB_NAME);
  const earlier = quarantinedDbs(dataDir);
  if (earlier.length) throw blockedError(`a damaged database was already set aside earlier (${earlier[0]})`, cause);
  let mtime;
  try { mtime = fs.statSync(lastGood).mtime; } catch (e) { throw blockedError(e?.code === "ENOENT" ? `there is no ${LAST_GOOD_DB_NAME}` : `${LAST_GOOD_DB_NAME} cannot be read (${e?.code})`, cause); }
  let staged;
  try { staged = stageLastGood(dataDir); } catch (e) { throw blockedError(`${LAST_GOOD_DB_NAME} is not usable (${e?.message || e})`, cause); }

  const quarantine = path.join(dataDir, `${DB_FILENAME}.corrupt.${Number(now())}.bak`);
  const recovery = { restoredFromLastGood: true, restoredFromDate: mtime.toISOString(), quarantinedDb: path.basename(quarantine), restoredAt: Number(now()) };
  // Persist the pending-recovery lock BEFORE swapping the database so an immediate crash never opens GC/pruning.
  try { markRecoveryPending(dataDir, recovery); } catch (e) {
    try { rmIfExists(staged); } catch { /* best effort */ }
    throw blockedError(`could not record recovery lock (${e?.code || e?.message || e})`, cause);
  }
  const moved = [];
  try {
    // Move the main database FIRST so an interrupted swap never leaves hivemind.db behind detached from its WAL.
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      if (!fs.existsSync(dbPath + suffix)) continue;
      withRetry(() => fs.renameSync(dbPath + suffix, quarantine + suffix));
      moved.push(suffix);
    }
    withRetry(() => fs.renameSync(staged, dbPath));
  } catch (e) {
    for (const suffix of moved.reverse()) { try { withRetry(() => fs.renameSync(quarantine + suffix, dbPath + suffix)); } catch { /* still safe in quarantine; the next start is blocked */ } }
    try { rmIfExists(staged); } catch { /* best effort */ }
    throw blockedError(`the files could not be swapped (${e?.code || e?.message || e})`, cause);
  }
  return recovery;
}

/**
 * Migrate <dataDir>/state.json into <dataDir>/hivemind.db. Returns
 * { status: "already_migrated" | "migrated" | "fresh", dbPath, backupPath?, markerPath, sha256?, recovery? }.
 * A confirmed-corrupt hivemind.db is replaced by its verified last-good copy first (`recovery` describes it).
 * Throws (writing neither hivemind.db nor the marker) on corrupt state.json or a round-trip mismatch.
 */
export function migrateStateJsonToSqlite(dataDir, { now = Date.now } = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const statePath = path.join(dataDir, "state.json");
  const dbPath = path.join(dataDir, DB_FILENAME);
  const tmpPath = `${dbPath}.tmp`;
  const markerPath = path.join(dataDir, V2_MARKER_NAME);
  const backupPath = path.join(dataDir, PRE_V2_BACKUP_NAME);

  if (fs.existsSync(dbPath)) {
    let recovery = null;
    try { verifyExisting(dbPath); } catch (e) {
      recovery = restoreFromLastGood(dataDir, e, { now }); // rethrows anything that is not confirmed corruption
      verifyExisting(dbPath);
    }
    const restored = recovery ? { recovery } : {};
    for (const p of sidecars(tmpPath)) rmIfExists(p);
    if (fs.existsSync(markerPath)) return { status: "already_migrated", dbPath, markerPath, ...restored, ...(fs.existsSync(backupPath) ? { backupPath } : {}) };
    // Interrupted right after the rename: finish the remaining (idempotent) steps.
    const bak = ensurePreV2Backup(statePath, backupPath);
    writeMarkerAtomic(markerPath);
    return { status: "already_migrated", dbPath, markerPath, ...restored, ...(bak ? { backupPath: bak } : {}) };
  }

  // An interrupted recovery: the damaged database is in quarantine and nothing took its place. Never start empty (or
  // re-import a stale state.json) over that.
  const orphaned = quarantinedDbs(dataDir);
  if (orphaned.length) throw blockedError(`the database is missing and a damaged one was set aside (${orphaned[0]})`);

  if (!fs.existsSync(statePath)) {
    for (const p of sidecars(tmpPath)) rmIfExists(p);
    const { db } = openDatabase(dbPath);
    try { quickCheck(db); } finally { db.close(); }
    writeMarkerAtomic(markerPath);
    return { status: "fresh", dbPath, markerPath };
  }

  // 1. Parse state.json (a corrupt file aborts before anything is written).
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(statePath, "utf8").replace(/^﻿/, ""));
  } catch (e) {
    throw new Error(`Cannot migrate to ${DB_FILENAME}: state.json is not valid JSON (${e?.message || e}). Nothing was changed.`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Cannot migrate to ${DB_FILENAME}: state.json is not a JSON object. Nothing was changed.`);
  }

  // 2. Remove any leftover temp DB from an interrupted attempt.
  for (const p of sidecars(tmpPath)) rmIfExists(p);

  // 3. Write + read back through a temp DB, then fold the WAL into the single file.
  let roundTrip;
  try {
    const { db } = openDatabase(tmpPath);
    try {
      writeFullState(db, parsed);
      roundTrip = readFullState(db);
      quickCheck(db);
      checkpoint(db, "TRUNCATE");
    } finally { db.close(); }
  } catch (e) {
    for (const p of sidecars(tmpPath)) { try { rmIfExists(p); } catch { /* best effort */ } }
    throw e;
  }

  // 4. Verify the round trip is byte-identical in canonical form.
  const before = canonicalJson(parsed);
  const after = canonicalJson(roundTrip);
  const sha256 = sha256Hex(before);
  if (before !== after || sha256 !== sha256Hex(after)) {
    for (const p of sidecars(tmpPath)) { try { rmIfExists(p); } catch { /* best effort */ } }
    throw new Error(`Migration round-trip mismatch (state.json ${sha256} vs ${DB_FILENAME} ${sha256Hex(after)}). Nothing was changed.`);
  }

  // 5. Keep a one-time copy of the original state.json (state.json itself is never touched).
  ensurePreV2Backup(statePath, backupPath);

  // 6. Atomic rename into place, then clear any temp sidecars.
  withRetry(() => fs.renameSync(tmpPath, dbPath));
  for (const p of sidecars(tmpPath)) rmIfExists(p);

  // 7. Marker last: v1.x refuses to run against this folder from now on.
  writeMarkerAtomic(markerPath);
  return { status: "migrated", dbPath, backupPath, markerPath, sha256 };
}
