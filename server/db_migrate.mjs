// v2.0 Phase 1: lossless, verified, crash-resumable state.json -> hivemind.db migration.
// state.json is never modified or deleted; it is also copied once to state.json.pre-v2-backup.bak.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DB_FILENAME, PRE_V2_BACKUP_NAME, openDatabase, writeFullState, readFullState, canonicalJson, sha256Hex, checkpoint, quickCheck } from "./db_store.mjs";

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

function verifyExisting(dbPath) {
  const { db } = openDatabase(dbPath);
  try { quickCheck(db); } finally { db.close(); }
}

/**
 * Migrate <dataDir>/state.json into <dataDir>/hivemind.db. Returns
 * { status: "already_migrated" | "migrated" | "fresh", dbPath, backupPath?, markerPath, sha256? }.
 * Throws (writing neither hivemind.db nor the marker) on corrupt state.json or a round-trip mismatch.
 */
export function migrateStateJsonToSqlite(dataDir, { now = Date.now } = {}) {
  void now; // reserved for timestamped diagnostics; kept for a stable signature
  fs.mkdirSync(dataDir, { recursive: true });
  const statePath = path.join(dataDir, "state.json");
  const dbPath = path.join(dataDir, DB_FILENAME);
  const tmpPath = `${dbPath}.tmp`;
  const markerPath = path.join(dataDir, V2_MARKER_NAME);
  const backupPath = path.join(dataDir, PRE_V2_BACKUP_NAME);

  if (fs.existsSync(dbPath)) {
    verifyExisting(dbPath);
    for (const p of sidecars(tmpPath)) rmIfExists(p);
    if (fs.existsSync(markerPath)) return { status: "already_migrated", dbPath, markerPath, ...(fs.existsSync(backupPath) ? { backupPath } : {}) };
    // Interrupted right after the rename: finish the remaining (idempotent) steps.
    const bak = ensurePreV2Backup(statePath, backupPath);
    writeMarkerAtomic(markerPath);
    return { status: "already_migrated", dbPath, markerPath, ...(bak ? { backupPath: bak } : {}) };
  }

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
