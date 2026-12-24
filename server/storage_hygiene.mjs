// v2.4.3 Wave 1: built-in AppData self-cleaning & storage hygiene (docs/DESIGN_RULES.md DAT-09 / DAT-10).
//
// One single-flight async coordinator on the main thread (fs.promises, yielding with setImmediate every 25 files) that
// reuses the live SQLite connection for reference scans (no extra Worker thread). It shares ONE `hygieneLock` with
// server/backup_sync.mjs, so a cleanup never overlaps an encrypted export or a restore, and it never runs on shutdown.
//
// Safety model:
//  - Backups (DAT-09): a hard deny-list runs FIRST (live DB + sidecars, last-good copies, state.json, pre-v2 / corrupt /
//    repair copies, the v2 marker, staged restores, .hmdbackup files, symlinks / reparse points). Only files matching
//    the anchored DB / State grammars in <dataDir> itself (non-recursive, regular files, realpath inside <dataDir>) can
//    be pruned; anything else is report-only. Two independent pools keep everything younger than 14 days PLUS the 3
//    newest VALIDATED copies (quick_check / clean JSON); invalid copies never count toward those 3.
//  - Attachments (DAT-10): the reference scan is fail-closed (raw `compacted_archives.payload`, never the masking
//    readCompactedArchives()), only owned unreferenced files >= 7 days old are eligible, an automatic sweep aborts when
//    more than half of >= 20 files look orphaned, and nothing is unlinked: files move into a 30-day self-healing
//    quarantine (a GET of a quarantined file restores it and latches automatic attachment GC off).
//  - Studio snapshots (v2.6.0): only the automatic pass prunes them, and only for jobs closed for good over 14 days ago.
//  - The client never sends a path: it gets a server-issued expiring plan id and picks categories.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { DB_FILENAME, quickCheck } from "./db_store.mjs";
import { pruneClosedSnapshots } from "./scoped_snapshots.mjs"; // v2.6.0 Studio file copies

export const HYGIENE_STATE_FILE = "storage_hygiene.json";
export const HYGIENE_TRASH_DIR = "hygiene-trash";
export const LEGACY_BROWSER_PROFILE_DIR = "browser-profile";
export const NATIVE_BROWSER_PROFILE_DIR = "browser-profile-native";
export const LAST_GOOD_DB_NAME = `${DB_FILENAME}.last-good.bak`;
const DAY = 24 * 60 * 60 * 1000;
export const BACKUP_KEEP_YOUNGER_MS = 14 * DAY;
export const BACKUP_KEEP_MIN_VALID = 3;
export const ATTACHMENT_MIN_AGE_MS = 7 * DAY;
export const QUARANTINE_TTL_MS = 30 * DAY;
export const ORPHAN_TRIPWIRE_RATIO = 0.5;
export const ORPHAN_TRIPWIRE_MIN_FILES = 20;
export const PLAN_TTL_MS = 10 * 60 * 1000;
export const HYGIENE_WEEK_MS = 7 * DAY;
export const HYGIENE_FIRST_CHECK_MS = 10 * 60 * 1000;
export const HYGIENE_BUSY_RETRY_MS = 60 * 60 * 1000;
export const STALE_TMP_MS = DAY;
export const STALE_UPDATE_MS = 7 * DAY;
export const STALE_MODEL_PART_MS = 14 * DAY;
export const YIELD_EVERY = 25;
export const CLEAN_CATEGORIES = Object.freeze(["backups", "attachments", "legacy_browser_profile", "temp"]);
export const CLEAN_ACTIONS = Object.freeze(["clean", "purge_quarantine", "restore_quarantine"]);

// ------------------------------------------------------------------------------------------------ DAT-09 grammar
/** Exact names that are never touched by backup hygiene (checked BEFORE any grammar). */
export const BACKUP_DENY_EXACT = Object.freeze([
  DB_FILENAME, `${DB_FILENAME}-wal`, `${DB_FILENAME}-shm`, `${DB_FILENAME}-journal`, LAST_GOOD_DB_NAME,
  "state.json", "v2_migrated.marker",
]);
/** Name patterns that are never touched by backup hygiene (pre-v2 / corrupt / repair copies, last-good, staged restores, .hmdbackup). */
export const BACKUP_DENY_PATTERNS = Object.freeze([/pre-v2-backup/i, /\.corrupt/i, /\.repair/i, /\.last-good\./i, /^restore-staged/i, /\.hmdbackup$/i]);
/** DB pool grammar (anchored, <dataDir> only). */
export const DB_POOL_GRAMMAR = Object.freeze([/^hivemind\.db\.[\w.-]+\.bak$/, /^hivemind\.db\.bak-[\w.-]+$/]);
/** State pool grammar (anchored, <dataDir> only). */
export const STATE_POOL_GRAMMAR = Object.freeze([/^state\.backup\.[\w.-]+\.json$/, /^state\.json\.bak[\w.-]*$/]);
const SIDECARS = Object.freeze(["-wal", "-shm"]);

/** True when a <dataDir> entry name is on the hard deny-list (never pruned, whatever the grammar says). */
export function isDeniedBackupName(name) {
  const n = String(name || "");
  return BACKUP_DENY_EXACT.includes(n) || BACKUP_DENY_PATTERNS.some((re) => re.test(n));
}

/** "db" | "state" | null for a <dataDir> entry name. The deny-list runs first, so a denied name is always null. */
export function classifyBackupName(name) {
  const n = String(name || "");
  if (isDeniedBackupName(n)) return null;
  if (DB_POOL_GRAMMAR.some((re) => re.test(n))) return "db";
  if (STATE_POOL_GRAMMAR.some((re) => re.test(n))) return "state";
  return null;
}

// ------------------------------------------------------------------------------------------------ DAT-10 grammar
/** Owned managed attachments (the only files attachment GC may ever move). */
export const OWNED_ATTACHMENT_RE = /^(?:img|imp|gen|brw|wiz)_[\w-]{1,80}\.(?:png|jpg|gif|webp)$/;
/** Same shape as the GET /api/attachments/<file> route. */
export const ATTACHMENT_URL_RE = /\/api\/attachments\/([\w-]{1,80}\.(?:png|jpg|gif|webp))/g;
/** Bare owned file names (paths in bee output / prompts) also count as references: a superset is always safer. */
const OWNED_NAME_SCAN_RE = /(?<![\w-])((?:img|imp|gen|brw|wiz)_[\w-]{1,80}\.(?:png|jpg|gif|webp))/g;
/** Temp files our own atomic writers leave behind (state_store, backup_sync, chat import). */
export const OWNED_TMP_RES = Object.freeze([/\.tmp-\d+-[0-9a-f]{8}$/, /\.\d+\.[0-9a-f]{12}\.tmp$/, /^hivemind\.db\.(?:backup|restore)-[0-9a-f]{12}\.tmp(?:-wal|-shm|-journal)?$/]);
/** Working folders of the Guided Project Creator's AI runs and (v2.8.4) of the local image generator; a normal run removes its own, a crash leaves it behind. */
const WIZARD_STAGE_RE = /^wiz_stage_[\w-]{1,80}$|^limg_stage_[\w-]{1,80}$/;
const UPDATE_DIR_RE = /^upd-(\d+)\.(\d+)\.(\d+)(?:[-+][\w.]+)?-[\w]{6}$/;
const MODEL_IDS = Object.freeze(["runtime", "kokoro", "piper", "parakeet", "whisper", "zipformer", "moonshine"]);
const MODEL_PART_RE = new RegExp(`^(${MODEL_IDS.join("|")})\\.\\d+\\.part$`);

// ------------------------------------------------------------------------------------------------ helpers
const isObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const yieldNow = () => new Promise((r) => setImmediate(r));
const httpError = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });
const rand = (n = 6) => crypto.randomBytes(n).toString("hex");
const rankOf = (st) => Math.max(Number(st?.birthtimeMs) || 0, Number(st?.mtimeMs) || 0);

/** A counter that yields to the event loop every YIELD_EVERY calls. */
function makeTicker() {
  let n = 0;
  return async () => { if (++n % YIELD_EVERY === 0) await yieldNow(); };
}

function canon(p) {
  const r = path.resolve(p).replace(/[\\/]+$/, "");
  return process.platform === "win32" || process.platform === "darwin" ? r.toLowerCase() : r;
}
const insideDir = (child, parent) => { const c = canon(child); const p = canon(parent); return c.startsWith(p + path.sep) || c.startsWith(`${p}/`); };

/** realpath of `fp` stays directly inside `dir` (no junction / symlink escape). */
async function realInside(fp, dir) {
  try {
    const [rf, rd] = await Promise.all([fsp.realpath(fp), fsp.realpath(dir)]);
    return insideDir(rf, rd);
  } catch { return false; }
}

async function lstatOrNull(p) { try { return await fsp.lstat(p); } catch { return null; } }

/** Total bytes / files under a folder (symlinks / junctions never followed), yielding every 25 files. */
export async function folderBytes(abs, tick = makeTicker()) {
  let bytes = 0; let files = 0;
  let ents;
  try { ents = await fsp.readdir(abs, { withFileTypes: true }); } catch { return { bytes: 0, files: 0 }; }
  for (const e of ents) {
    const p = path.join(abs, e.name);
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) { const r = await folderBytes(p, tick); bytes += r.bytes; files += r.files; continue; }
    if (e.isFile()) { const st = await lstatOrNull(p); if (st && !st.isSymbolicLink()) { bytes += st.size; files++; } await tick(); }
  }
  return { bytes, files };
}

function writeJsonAtomicSync(fp, obj) {
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  const tmp = `${fp}.tmp-${process.pid}-${rand(4)}`;
  const fd = fs.openSync(tmp, "w");
  try { fs.writeSync(fd, JSON.stringify(obj, null, 2), null, "utf8"); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  try { fs.renameSync(tmp, fp); } catch (e) { try { fs.unlinkSync(tmp); } catch { /* ignore */ } throw e; }
}

// ------------------------------------------------------------------------------------------------ hygiene state
export const DEFAULT_HYGIENE_STATE = Object.freeze({
  version: 1,
  autoCleanBackups: false, // flips ON after the first confirmed manual Preview -> Clean (or follows the user's toggle)
  autoCleanBackupsUserSet: false,
  autoCleanAttachments: false, // v2.4.3: opt-in
  firstManualCleanAt: null,
  lastAutoRunAt: null,
  lastLastGoodAt: null,
  freedBytesTotal: 0,
  notice: null,
  recovery: null, // v2.5.1: a last-good restore the user has not acknowledged yet (pauses backup rotation)
});

/** Machine-local hygiene config / ledger (never exported in portable backups). */
export function readHygieneState(dataDir) {
  let raw = null;
  try { raw = JSON.parse(fs.readFileSync(path.join(dataDir, HYGIENE_STATE_FILE), "utf8")); } catch { raw = null; }
  const s = { ...DEFAULT_HYGIENE_STATE, ...(isObj(raw) ? raw : {}) };
  for (const k of ["autoCleanBackups", "autoCleanBackupsUserSet", "autoCleanAttachments"]) s[k] = s[k] === true;
  for (const k of ["firstManualCleanAt", "lastAutoRunAt", "lastLastGoodAt"]) s[k] = Number.isFinite(Number(s[k])) && s[k] !== null ? Number(s[k]) : null;
  s.freedBytesTotal = Math.max(0, Number(s.freedBytesTotal) || 0);
  s.notice = isObj(s.notice) ? { kind: String(s.notice.kind || "info").slice(0, 40), text: String(s.notice.text || "").slice(0, 400), at: Number(s.notice.at) || 0 } : null;
  s.recovery = isObj(s.recovery) ? s.recovery : null;
  return s;
}
export function writeHygieneState(dataDir, patch) {
  const next = { ...readHygieneState(dataDir), ...patch };
  writeJsonAtomicSync(path.join(dataDir, HYGIENE_STATE_FILE), next);
  return next;
}

/**
 * v2.5.1: after hivemind.db was restored from its last-good copy, every older backup may hold newer chats than the live
 * database. Until the user acknowledges the restore (POST /api/storage/config { acknowledgeRecovery: true }), no backup
 * is pruned and the last-good copy is not replaced. Persisted, so a restart does not silently resume rotation.
 */
export const pendingRecovery = (dataDir) => readHygieneState(dataDir).recovery;
export const markRecoveryPending = (dataDir, recovery) => writeHygieneState(dataDir, { recovery });

// ------------------------------------------------------------------------------------------------ the shared lock
/** One exclusive async lock shared by cleanup, backup export and restore (single-flight, FIFO). */
export function createHygieneLock() {
  let tail = Promise.resolve();
  let holder = null;
  let waiting = 0;
  return {
    get busy() { return holder !== null || waiting > 0; },
    get holder() { return holder; },
    async run(owner, fn, { wait = true } = {}) {
      if (!wait && (holder !== null || waiting > 0)) throw httpError(409, `Storage is busy (${holder || "queued"}) - try again in a moment`, { busy: holder || "queued" });
      const prev = tail;
      let release;
      tail = new Promise((r) => { release = r; });
      waiting++;
      try { await prev; } finally { waiting--; }
      holder = String(owner || "task");
      try { return await fn(); } finally { holder = null; release(); }
    },
  };
}
export const hygieneLock = createHygieneLock();

// ------------------------------------------------------------------------------------------------ DAT-09 validation
/** A DB backup counts as kept only when it opens read-only, passes PRAGMA quick_check and has the expected tables. */
export function validateDbBackup(fp) {
  let db = null;
  try {
    db = new DatabaseSync(fp, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 2000;");
    quickCheck(db);
    const names = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
    return ["meta", "kv", "threads", "messages"].every((t) => names.has(t));
  } catch { return false; } finally { try { db?.close(); } catch { /* ignore */ } }
}

/** A JSON state backup counts as kept only when it parses cleanly into the expected top-level shape. */
export async function validateStateBackup(fp) {
  try {
    const j = JSON.parse((await fsp.readFile(fp, "utf8")).replace(/^﻿/, ""));
    return isObj(j) && Array.isArray(j.threads) && isObj(j.settings);
  } catch { return false; }
}

/**
 * Inventory <dataDir> (non-recursive) and plan both retention pools. Returns
 * { pools: { db: { units, keep, prune }, state: {...} }, protected: [{ name, bytes }], unmatched: [{ name, bytes, why }] }.
 * A unit is { name, pool, bytes, rank, sidecars: [names], valid? }.
 */
export async function analyzeBackups(dataDir, { now = Date.now(), validateDb = validateDbBackup, validateState = validateStateBackup, keepYoungerMs = BACKUP_KEEP_YOUNGER_MS, keepMinValid = BACKUP_KEEP_MIN_VALID } = {}) {
  const tick = makeTicker();
  let ents = [];
  try { ents = await fsp.readdir(dataDir, { withFileTypes: true }); } catch { ents = []; }
  const files = new Map();
  for (const e of ents) {
    const st = await lstatOrNull(path.join(dataDir, e.name));
    if (st) files.set(e.name, st);
    await tick();
  }
  const protectedList = []; const unmatched = []; const units = new Map();
  const sidecarOf = (name) => { for (const s of SIDECARS) if (name.endsWith(s) && files.has(name.slice(0, -s.length))) return name.slice(0, -s.length); return null; };
  for (const [name, st] of files) {
    // 1) deny-list FIRST: never touched, whatever the grammar says
    if (isDeniedBackupName(name)) { if (st.isFile()) protectedList.push({ name, bytes: st.size }); continue; }
    if (sidecarOf(name) && classifyBackupName(sidecarOf(name))) continue; // pruned / kept with its backup as one unit
    const pool = classifyBackupName(name);
    if (!pool) { if (st.isFile() && /\.bak\b|backup/i.test(name)) unmatched.push({ name, bytes: st.size, why: "report-only (no anchored grammar)" }); continue; }
    if (st.isSymbolicLink() || !st.isFile()) { unmatched.push({ name, bytes: 0, why: "symlink / reparse point or not a regular file" }); continue; }
    if (!(await realInside(path.join(dataDir, name), dataDir))) { unmatched.push({ name, bytes: st.size, why: "resolves outside the data folder" }); continue; }
    const sidecars = SIDECARS.map((s) => `${name}${s}`).filter((n) => files.get(n)?.isFile?.());
    units.set(name, { name, pool, rank: rankOf(st), bytes: st.size + sidecars.reduce((n, s) => n + files.get(s).size, 0), sidecars });
  }
  const pools = {};
  for (const pool of ["db", "state"]) {
    const list = [...units.values()].filter((u) => u.pool === pool).sort((a, b) => b.rank - a.rank || (a.name < b.name ? 1 : -1));
    const keep = new Set();
    let validCount = 0;
    for (const u of list) {
      if (validCount < keepMinValid) {
        u.valid = pool === "db" ? Boolean(validateDb(path.join(dataDir, u.name))) : Boolean(await validateState(path.join(dataDir, u.name)));
        if (u.valid) { validCount++; keep.add(u.name); u.keptBy = "newest-valid"; await tick(); continue; }
      }
      if (now - u.rank < keepYoungerMs) { keep.add(u.name); u.keptBy = "younger-than-14-days"; }
      await tick();
    }
    pools[pool] = { units: list, keep: list.filter((u) => keep.has(u.name)), prune: list.filter((u) => !keep.has(u.name)), validKept: validCount };
  }
  return { pools, protected: protectedList, unmatched };
}

/** Delete one backup unit (file + its -wal / -shm sidecars) after re-checking each file right before acting. */
async function unlinkBackupUnit(dataDir, unit) {
  let freed = 0;
  for (const name of [unit.name, ...(unit.sidecars || [])]) {
    const fp = path.join(dataDir, name);
    const st = await lstatOrNull(fp);
    if (!st || !st.isFile() || st.isSymbolicLink() || isDeniedBackupName(name)) continue;
    if (!(await realInside(fp, dataDir))) continue;
    await fsp.unlink(fp);
    freed += st.size;
  }
  return freed;
}

/** Prune every unit the fresh analysis marks prunable (optionally restricted to `onlyNames`). */
export async function pruneBackups(dataDir, { now = Date.now(), onlyNames = null } = {}) {
  if (pendingRecovery(dataDir)) return { freedBytes: 0, pruned: [], skipped: [{ name: "backups", reason: "paused until the database restore is acknowledged" }], errors: [] };
  const a = await analyzeBackups(dataDir, { now });
  let freedBytes = 0; const pruned = []; const errors = []; const skipped = [];
  const allowed = onlyNames ? new Set(onlyNames) : null;
  const prunable = new Set([...a.pools.db.prune, ...a.pools.state.prune].map((u) => u.name));
  if (allowed) for (const n of allowed) if (!prunable.has(n)) skipped.push({ name: n, reason: "no longer prunable" });
  for (const u of [...a.pools.db.prune, ...a.pools.state.prune]) {
    if (allowed && !allowed.has(u.name)) continue;
    try { freedBytes += await unlinkBackupUnit(dataDir, u); pruned.push(u.name); } catch (e) { errors.push({ name: u.name, error: String(e?.code || e?.message || e) }); }
  }
  return { freedBytes, pruned, skipped, errors };
}

/**
 * DAT-09 writer-side cap: called after Hivemind's own backup writers create a copy, so backups never pile up again.
 * Respects the initial cleanup gate (nothing is pruned before the first confirmed manual Preview -> Clean turned
 * automatic rotation on) and never waits on the shared lock (a running export / restore wins; it retries next write).
 */
export async function enforceBackupRetention(dataDir, { now = Date.now, force = false } = {}) {
  try {
    if (!dataDir) return { ok: false, skipped: "no-data-dir" };
    if (!force && !readHygieneState(dataDir).autoCleanBackups) return { ok: true, skipped: "initial-cleanup-gate" };
    return await hygieneLock.run("backup-retention", async () => ({ ok: true, ...(await pruneBackups(dataDir, { now: Number(now()) })) }), { wait: false });
  } catch (e) { return { ok: false, skipped: e?.status === 409 ? "busy" : "error", error: String(e?.message || e) }; }
}

/**
 * Weekly `hivemind.db.last-good.bak` refresh through a SQLite online snapshot: quick_check the live DB, VACUUM INTO an
 * owned temp file, quick_check that copy, then one atomic rename. A failed step leaves the previous copy untouched.
 */
export async function refreshLastGoodDb({ dataDir, db }) {
  if (!db) return { ok: false, skipped: "json-mode" };
  if (pendingRecovery(dataDir)) return { ok: false, skipped: "recovery-unacknowledged" };
  quickCheck(db);
  const dest = path.join(dataDir, LAST_GOOD_DB_NAME);
  const tmp = path.join(dataDir, `${LAST_GOOD_DB_NAME}.${process.pid}.${rand(6)}.tmp`);
  try {
    db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
    if (!validateDbBackup(tmp)) throw new Error("the new last-good snapshot failed quick_check");
    await fsp.rename(tmp, dest);
    return { ok: true, bytes: (await fsp.stat(dest)).size };
  } finally { for (const s of ["", "-wal", "-shm", "-journal"]) { try { await fsp.rm(tmp + s, { force: true }); } catch { /* ignore */ } } }
}

// ------------------------------------------------------------------------------------------------ DAT-10 references
function addRefs(refs, text) {
  const s = String(text ?? "");
  for (const m of s.matchAll(ATTACHMENT_URL_RE)) refs.add(m[1]);
  for (const m of s.matchAll(OWNED_NAME_SCAN_RE)) refs.add(m[1]);
}

/**
 * Raw `compacted_archives.payload` scan (DAT-10): every row is strictly JSON.parse'd and regex-scanned. NEVER goes
 * through readCompactedArchives() (which masks a malformed row as []): any malformed row or query error throws, so the
 * whole sweep aborts (fail closed).
 */
export async function scanCompactedArchivesRaw(db, refs, tick = makeTicker()) {
  let last = 0;
  const q = db.prepare("SELECT id, payload FROM compacted_archives WHERE id > ? ORDER BY id LIMIT 200");
  for (;;) {
    const rows = q.all(last);
    if (!rows.length) return;
    for (const r of rows) {
      last = Number(r.id);
      let parsed;
      try { parsed = JSON.parse(String(r.payload)); } catch { throw new Error(`compacted_archives row ${r.id} is malformed - attachment cleanup aborted (fail closed)`); }
      if (parsed === null || typeof parsed !== "object") throw new Error(`compacted_archives row ${r.id} is not an archive - attachment cleanup aborted (fail closed)`);
      addRefs(refs, r.payload);
      await tick();
    }
  }
}

async function scanTablePayloads(db, table, keyCol, valCol, refs, tick) {
  let last = Number.MIN_SAFE_INTEGER;
  const q = db.prepare(`SELECT ${keyCol} AS k, ${valCol} AS v FROM ${table} WHERE ${keyCol} > ? ORDER BY ${keyCol} LIMIT 500`);
  for (;;) {
    const rows = q.all(last);
    if (!rows.length) return;
    for (const r of rows) { last = Number(r.k); addRefs(refs, r.v); await tick(); }
  }
}

/** Any managed media name in a Honey Climb row: links and bare owned names, with audio / video extensions too. */
const CLIMB_MEDIA_RES = Object.freeze([
  /\/api\/attachments\/([\w-]{1,80}\.\w{2,5})(?!\w)/g,
  /(?<![\w-])((?:img|imp|gen|brw|wiz|aud|vid)_[\w-]{1,80}\.\w{2,5})(?!\w)/g,
]);
const CLIMB_REF_COLUMNS = Object.freeze({
  hill_runs: Object.freeze(["spec_json", "baseline_json", "best_json"]),
  hill_attempts: Object.freeze(["measures_json", "guards_json", "visual_json"]),
});

/**
 * v2.6.0 (DAT-10): Honey Climb reference images / audio / video named by `hill_runs` / `hill_attempts` rows stay
 * referenced. A database from before v2.6.0 has no such tables (skipped); a malformed JSON column or a failing query
 * throws, so the whole sweep aborts (fail closed) like the raw archive scan.
 */
export async function scanHoneyClimbRefs(db, refs, tick = makeTicker()) {
  const has = db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?");
  // Decoded strings, not the raw JSON text: an escaped "\\n" right before a file name would hide it from the scan.
  const scan = (text) => {
    addRefs(refs, text);
    for (const re of CLIMB_MEDIA_RES) for (const m of text.matchAll(re)) refs.add(m[1]);
  };
  const visit = (k, v) => { scan(k); if (typeof v === "string") scan(v); return v; };
  for (const [table, cols] of Object.entries(CLIMB_REF_COLUMNS)) {
    if (!has.get(table)) continue;
    let last = Number.MIN_SAFE_INTEGER;
    const q = db.prepare(`SELECT rowid AS k, ${cols.join(", ")} FROM ${table} WHERE rowid > ? ORDER BY rowid LIMIT 200`);
    for (;;) {
      const rows = q.all(last);
      if (!rows.length) break;
      for (const r of rows) {
        last = Number(r.k);
        for (const c of cols) {
          if (r[c] == null) continue;
          try { JSON.parse(String(r[c]), visit); } catch { throw new Error(`${table} row ${r.k} has a malformed ${c} - attachment cleanup aborted (fail closed)`); }
        }
        await tick();
      }
    }
  }
}

/** JSON side stores that may also carry attachment links (drafts, scheduled prompts, workflows, saved pages). */
export const REF_SIDE_STORES = Object.freeze(["ui_memory.json", "scheduled_tasks.json", "workflows.json", "workflow_runs.json", "browser_data.json"]);

/**
 * Union of every managed attachment name referenced anywhere (DAT-10, fail closed): the dirty in-memory store state
 * (threads, messages, workers, drafts, queues), the persisted SQLite messages / threads / workers / kv payloads, the
 * RAW compacted_archives payloads, the Honey Climb rows (hill_runs / hill_attempts), JSON-mode state.json
 * (+ compactedArchive), and the JSON side stores. Throws on any read / parse / query failure so the caller aborts the
 * sweep.
 */
export async function collectAttachmentRefs({ dataDir, store = null } = {}) {
  const refs = new Set();
  const tick = makeTicker();
  if (store?.state && typeof store.state === "object") {
    for (const [k, v] of Object.entries(store.state)) {
      if (k === "messages" && isObj(v)) { for (const list of Object.values(v)) { addRefs(refs, JSON.stringify(list)); await tick(); } continue; }
      addRefs(refs, JSON.stringify(v));
      await tick();
    }
  }
  let db = store?.db || null;
  let ownDb = null;
  const dbPath = path.join(dataDir, DB_FILENAME);
  try {
    if (!db && fs.existsSync(dbPath)) { ownDb = new DatabaseSync(dbPath, { readOnly: true }); ownDb.exec("PRAGMA busy_timeout = 5000;"); db = ownDb; }
    if (db) {
      await scanTablePayloads(db, "messages", "rowid", "payload", refs, tick);
      await scanTablePayloads(db, "threads", "seq", "payload", refs, tick);
      await scanTablePayloads(db, "workers", "seq", "payload", refs, tick);
      for (const r of db.prepare("SELECT key, value FROM kv").all()) { addRefs(refs, r.value); await tick(); }
      await scanCompactedArchivesRaw(db, refs, tick);
      await scanHoneyClimbRefs(db, refs, tick);
    } else {
      const sp = path.join(dataDir, "state.json");
      if (fs.existsSync(sp)) {
        const raw = await fsp.readFile(sp, "utf8");
        JSON.parse(raw.replace(/^﻿/, "")); // fail closed: an unparseable state.json aborts the sweep
        addRefs(refs, raw); // includes JSON-mode thread.compactedArchive snapshots
      }
    }
  } finally { try { ownDb?.close(); } catch { /* ignore */ } }
  for (const name of REF_SIDE_STORES) {
    let raw;
    try { raw = await fsp.readFile(path.join(dataDir, name), "utf8"); } catch (e) { if (e?.code === "ENOENT") continue; throw e; }
    addRefs(refs, raw);
  }
  return refs;
}

// ------------------------------------------------------------------------------------------------ quarantine
const trashRoot = (dataDir, kind) => path.join(dataDir, HYGIENE_TRASH_DIR, kind);
const runIdAt = (runId) => { const m = /^r(\d{10,16})-[0-9a-f]+$/.exec(String(runId)); return m ? Number(m[1]) : 0; };
export const newRunId = (now = Date.now()) => `r${Math.trunc(now)}-${rand(3)}`;

/** Every quarantined attachment: [{ runId, name, fp, bytes, at }] (newest run first). */
export async function listQuarantinedAttachments(dataDir) {
  const root = trashRoot(dataDir, "attachments");
  const out = [];
  let runs = [];
  try { runs = (await fsp.readdir(root, { withFileTypes: true })).filter((e) => e.isDirectory() && !e.isSymbolicLink()).map((e) => e.name); } catch { return out; }
  runs.sort((a, b) => runIdAt(b) - runIdAt(a));
  for (const runId of runs) {
    let names = [];
    try { names = await fsp.readdir(path.join(root, runId)); } catch { continue; }
    for (const name of names) {
      if (!OWNED_ATTACHMENT_RE.test(name)) continue;
      const fp = path.join(root, runId, name);
      const st = await lstatOrNull(fp);
      if (st?.isFile() && !st.isSymbolicLink()) out.push({ runId, name, fp, bytes: st.size, at: runIdAt(runId) });
    }
  }
  return out;
}

async function listQuarantinedProfiles(dataDir) {
  const root = trashRoot(dataDir, LEGACY_BROWSER_PROFILE_DIR);
  const out = [];
  let runs = [];
  try { runs = (await fsp.readdir(root, { withFileTypes: true })).filter((e) => e.isDirectory() && !e.isSymbolicLink()).map((e) => e.name); } catch { return out; }
  for (const runId of runs) {
    const fp = path.join(root, runId, LEGACY_BROWSER_PROFILE_DIR);
    const st = await lstatOrNull(fp);
    if (st?.isDirectory() && !st.isSymbolicLink()) out.push({ runId, fp, at: runIdAt(runId), bytes: (await folderBytes(fp)).bytes });
  }
  return out;
}

async function removeEmptyRunDirs(dataDir) {
  for (const kind of ["attachments", LEGACY_BROWSER_PROFILE_DIR]) {
    const root = trashRoot(dataDir, kind);
    let runs = [];
    try { runs = await fsp.readdir(root); } catch { continue; }
    for (const r of runs) { try { await fsp.rmdir(path.join(root, r)); } catch { /* not empty */ } }
  }
}

/** Move a quarantined attachment back into attachments/ (only when that name is free there). */
async function restoreQuarantined(dataDir, q) {
  const dest = path.join(dataDir, "attachments", q.name);
  if (await lstatOrNull(dest)) return false;
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  await fsp.rename(q.fp, dest);
  return true;
}

/**
 * Self-heal for GET /api/attachments/<file>: a requested file missing from attachments/ but present in the quarantine
 * is atomically renamed back (newest run first). Returns true when it was restored.
 */
export async function healQuarantinedAttachment(dataDir, name) {
  if (!OWNED_ATTACHMENT_RE.test(String(name || ""))) return false;
  for (const q of await listQuarantinedAttachments(dataDir)) {
    if (q.name !== name) continue;
    try { if (await restoreQuarantined(dataDir, q)) return true; } catch { /* try an older run */ }
  }
  return false;
}

/**
 * DAT-03 / DAT-10: before an export, every quarantined attachment that is still referenced goes back into
 * attachments/ so the portable backup is complete. A failing reference scan restores EVERY quarantined file (fail closed).
 */
export async function reconcileQuarantineForBackup(dataDir, { collectRefs = null } = {}) {
  const q = await listQuarantinedAttachments(dataDir);
  if (!q.length) return { restored: 0, failClosed: false };
  let refs = null;
  try { refs = await (typeof collectRefs === "function" ? collectRefs() : collectAttachmentRefs({ dataDir })); } catch { refs = null; }
  let restored = 0;
  for (const item of q) {
    if (refs && !refs.has(item.name)) continue;
    try { if (await restoreQuarantined(dataDir, item)) restored++; } catch { /* left in quarantine; the export reports it missing */ }
  }
  await removeEmptyRunDirs(dataDir);
  return { restored, failClosed: refs === null };
}

// ------------------------------------------------------------------------------------------------ candidates
async function attachmentInventory(dataDir, refs, now) {
  const dir = path.join(dataDir, "attachments");
  const tick = makeTicker();
  let names = [];
  try { names = await fsp.readdir(dir); } catch { names = []; }
  let ownedCount = 0; let totalBytes = 0; let orphanCount = 0; let orphanBytes = 0;
  const eligible = [];
  for (const name of names) {
    const fp = path.join(dir, name);
    const st = await lstatOrNull(fp);
    await tick();
    if (!st || !st.isFile() || st.isSymbolicLink()) continue;
    totalBytes += st.size;
    if (!OWNED_ATTACHMENT_RE.test(name)) continue;
    ownedCount++;
    if (refs && refs.has(name)) continue;
    orphanCount++; orphanBytes += st.size;
    if (refs && now - (Number(st.mtimeMs) || 0) >= ATTACHMENT_MIN_AGE_MS) eligible.push({ name, bytes: st.size, mtimeMs: st.mtimeMs });
  }
  return { count: names.length, totalBytes, ownedCount, orphanCount, orphanBytes, eligible };
}

const parseVer = (v) => String(v || "").split(/[-+]/)[0].split(".").map((x) => Number(x) || 0);
function verLte(a, b) { const x = parseVer(a); const y = parseVer(b); for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) < (y[i] || 0); } return true; }

async function tempInventory(dataDir, { now, currentVersion, stagedUpdateDir, modelsDir, activeModelIds }) {
  const items = [];
  const tick = makeTicker();
  // owned updates/upd-<ver>-* folders: version <= running, older than 7 days, not the active staged installer
  const upd = path.join(dataDir, "updates");
  let ents = [];
  try { ents = await fsp.readdir(upd, { withFileTypes: true }); } catch { ents = []; }
  for (const e of ents) {
    const m = UPDATE_DIR_RE.exec(e.name);
    if (!m || !e.isDirectory() || e.isSymbolicLink()) continue;
    const fp = path.join(upd, e.name);
    if (stagedUpdateDir && canon(fp) === canon(stagedUpdateDir)) continue;
    if (!currentVersion || !verLte(`${m[1]}.${m[2]}.${m[3]}`, currentVersion)) continue;
    const st = await lstatOrNull(fp);
    if (!st || now - rankOf(st) < STALE_UPDATE_MS) continue;
    items.push({ kind: "update", rel: `updates/${e.name}`, bytes: (await folderBytes(fp, tick)).bytes });
  }
  // owned *.tmp files (top level + attachments/) older than 24 h
  for (const sub of ["", "attachments"]) {
    let names = [];
    try { names = await fsp.readdir(path.join(dataDir, sub)); } catch { names = []; }
    for (const name of names) {
      if (!OWNED_TMP_RES.some((re) => re.test(name)) || isDeniedBackupName(name)) continue;
      const fp = path.join(dataDir, sub, name);
      const st = await lstatOrNull(fp);
      await tick();
      if (!st?.isFile() || st.isSymbolicLink() || now - (Number(st.mtimeMs) || 0) < STALE_TMP_MS) continue;
      items.push({ kind: "tmp", rel: sub ? `${sub}/${name}` : name, bytes: st.size });
    }
  }
  // v2.7.1: attachments/wiz_stage_* and limg_stage_* folders older than 24 h (a run ends within minutes, so an active one is never this old)
  let stages = [];
  try { stages = await fsp.readdir(path.join(dataDir, "attachments"), { withFileTypes: true }); } catch { stages = []; }
  for (const e of stages) {
    if (!WIZARD_STAGE_RE.test(e.name) || !e.isDirectory() || e.isSymbolicLink()) continue;
    const fp = path.join(dataDir, "attachments", e.name);
    const st = await lstatOrNull(fp);
    if (!st?.isDirectory() || now - (Number(st.mtimeMs) || 0) < STALE_TMP_MS) continue;
    items.push({ kind: "wizard-stage", rel: `attachments/${e.name}`, bytes: (await folderBytes(fp, tick)).bytes });
  }
  // idle model .part files (> 14 days, no active download job for that model)
  if (modelsDir) {
    let names = [];
    try { names = await fsp.readdir(modelsDir); } catch { names = []; }
    for (const name of names) {
      const m = MODEL_PART_RE.exec(name);
      if (!m || activeModelIds.has(m[1])) continue;
      const fp = path.join(modelsDir, name);
      const st = await lstatOrNull(fp);
      if (!st?.isFile() || st.isSymbolicLink() || now - (Number(st.mtimeMs) || 0) < STALE_MODEL_PART_MS) continue;
      items.push({ kind: "model-part", rel: `models:${name}`, bytes: st.size });
    }
  }
  return items;
}

// ------------------------------------------------------------------------------------------------ coordinator
/**
 * createStorageHygiene({ dataDir, store, ... }) -> { summary, clean, setConfig, config, runAutomatic, startSchedule,
 * stop, healAttachment, reconcileForBackup, collectRefs, gcBlockedReason }.
 *   store: the live StateStore (in-memory state, bootProvenance, db) or null.
 *   isBusy(): true while bees / chat import / backup export / restore run (the weekly tick skips then).
 *   getModelsDirStatus(): { dir, state, isDefault } of the voice models folder.  getActiveModelIds(): Set of downloading ids.
 *   getStagedUpdateDir(): the staged installer folder (never cleaned).  currentVersion: the running app version.
 */
export function createStorageHygiene({ dataDir, store = null, isBusy = () => false, getModelsDirStatus = () => null, getActiveModelIds = () => new Set(), getStagedUpdateDir = () => null, currentVersion = null, now = Date.now, emit = () => {} } = {}) {
  if (!dataDir) throw new Error("dataDir is required");
  const plans = new Map(); // planId -> { createdAt, expiresAt, items }
  let timer = null;
  let stopped = false;
  const state = () => readHygieneState(dataDir);
  const setState = (patch) => writeHygieneState(dataDir, patch);

  /** Why attachment GC is disabled right now (boot provenance gate + live quick_check), or null. */
  function gcBlockedReason() {
    const prov = store?.bootProvenance;
    if (store && (!prov || prov.gcAllowed !== true)) return `startup did not load a healthy database (${prov?.reason || "unknown"}) - attachment cleanup is disabled until the next healthy start`;
    if (store?.db) { try { quickCheck(store.db); } catch (e) { return `database integrity check failed (${String(e?.message || e).slice(0, 120)})`; } }
    return null;
  }
  const collectRefs = () => collectAttachmentRefs({ dataDir, store });

  function makePlan(items) {
    const t = Number(now());
    for (const [id, p] of plans) if (p.expiresAt <= t) plans.delete(id);
    while (plans.size >= 8) plans.delete(plans.keys().next().value);
    const planId = `plan_${rand(12)}`;
    plans.set(planId, { createdAt: t, expiresAt: t + PLAN_TTL_MS, items });
    return { planId, expiresAt: t + PLAN_TTL_MS };
  }

  /** GET /api/storage/summary: exact breakdown + a server-issued expiring plan id (the client never sends paths). */
  async function summary() {
    const t = Number(now());
    const tick = makeTicker();
    const cfg = state();
    const fileBytes = async (name) => { const st = await lstatOrNull(path.join(dataDir, name)); return st?.isFile() ? st.size : 0; };
    const liveDb = (await fileBytes(DB_FILENAME)) + (await fileBytes(`${DB_FILENAME}-wal`)) + (await fileBytes(`${DB_FILENAME}-shm`));
    const nativeSt = await lstatOrNull(path.join(dataDir, NATIVE_BROWSER_PROFILE_DIR));
    const nativeProfile = nativeSt?.isDirectory() && !nativeSt.isSymbolicLink() ? (await folderBytes(path.join(dataDir, NATIVE_BROWSER_PROFILE_DIR), tick)).bytes : 0;
    const backups = await analyzeBackups(dataDir, { now: t });
    const prunable = [...backups.pools.db.prune, ...backups.pools.state.prune];
    const keptBackups = [...backups.pools.db.keep, ...backups.pools.state.keep];
    const blocked = gcBlockedReason();
    let refs = null; let refsError = null;
    if (!blocked) { try { refs = await collectRefs(); } catch (e) { refsError = String(e?.message || e).slice(0, 240); } }
    const att = await attachmentInventory(dataDir, refs, t);
    const legacySt = await lstatOrNull(path.join(dataDir, LEGACY_BROWSER_PROFILE_DIR));
    const legacy = legacySt?.isDirectory() && !legacySt.isSymbolicLink() ? { exists: true, bytes: (await folderBytes(path.join(dataDir, LEGACY_BROWSER_PROFILE_DIR), tick)).bytes } : { exists: false, bytes: 0 };
    const md = getModelsDirStatus() || null;
    const activeModelIds = new Set(getActiveModelIds() || []);
    const temp = await tempInventory(dataDir, { now: t, currentVersion, stagedUpdateDir: getStagedUpdateDir(), modelsDir: md && (md.state === "ok" || md.state === "default") ? md.dir : null, activeModelIds });
    const qAtt = await listQuarantinedAttachments(dataDir);
    const qProf = await listQuarantinedProfiles(dataDir);
    let voiceModels = null;
    if (md) voiceModels = { dir: md.dir, state: md.state, isDefault: Boolean(md.isDefault), bytes: md.state === "ok" || md.state === "default" ? (await folderBytes(md.dir, tick)).bytes : 0 };
    const items = {
      backups: prunable.map((u) => u.name),
      attachments: refs && !blocked ? att.eligible.map((a) => a.name) : [],
      legacy_browser_profile: legacy.exists ? [LEGACY_BROWSER_PROFILE_DIR] : [],
      temp: temp.map((x) => x.rel),
    };
    const plan = makePlan(items);
    const sum = (list) => list.reduce((n, x) => n + (x.bytes || 0), 0);
    const reclaimable = { backups: sum(prunable), attachments: items.attachments.length ? sum(att.eligible) : 0, legacy_browser_profile: legacy.bytes, temp: sum(temp) };
    const quarantinedBytes = sum(qAtt) + sum(qProf);
    const protectedBytes = liveDb + nativeProfile + sum(backups.protected) + sum(keptBackups) + (voiceModels?.bytes || 0);
    return {
      ok: true, ...plan,
      categories: {
        liveDb: { bytes: liveDb, protected: true },
        browserProfileNative: { bytes: nativeProfile, protected: true },
        attachments: { count: att.count, bytes: att.totalBytes, ownedCount: att.ownedCount, orphanCount: att.orphanCount, orphanBytes: att.orphanBytes, reclaimableCount: items.attachments.length, reclaimableBytes: reclaimable.attachments, minAgeDays: ATTACHMENT_MIN_AGE_MS / DAY, gcBlocked: blocked || refsError },
        backups: { count: prunable.length + keptBackups.length, bytes: sum(prunable) + sum(keptBackups), prunableCount: prunable.length, prunableBytes: reclaimable.backups, keptCount: keptBackups.length, keptBytes: sum(keptBackups), protectedCount: backups.protected.length, protectedBytes: sum(backups.protected), unmatched: backups.unmatched.slice(0, 50), pools: { db: { kept: backups.pools.db.keep.length, prunable: backups.pools.db.prune.length, validKept: backups.pools.db.validKept }, state: { kept: backups.pools.state.keep.length, prunable: backups.pools.state.prune.length, validKept: backups.pools.state.validKept } } },
        legacyBrowserProfile: { ...legacy, manualOnly: true },
        temp: { count: temp.length, bytes: reclaimable.temp },
        quarantine: { count: qAtt.length + qProf.length, bytes: quarantinedBytes, attachments: qAtt.length, browserProfiles: qProf.length, ttlDays: QUARANTINE_TTL_MS / DAY },
        voiceModels,
      },
      reclaimableBytes: reclaimable.backups + reclaimable.attachments + reclaimable.legacy_browser_profile + reclaimable.temp,
      quarantinedBytes, protectedBytes, freedBytes: cfg.freedBytesTotal,
      config: { autoCleanBackups: cfg.autoCleanBackups, autoCleanAttachments: cfg.autoCleanAttachments, firstManualCleanAt: cfg.firstManualCleanAt, lastAutoRunAt: cfg.lastAutoRunAt, lastLastGoodAt: cfg.lastLastGoodAt },
      notice: cfg.notice,
      recovery: cfg.recovery,
    };
  }

  /** Quarantine the given attachment names after a fresh fail-closed reference scan and a per-file re-check. */
  async function quarantineAttachments(names, { automatic = false } = {}) {
    const out = { quarantinedBytes: 0, skipped: [], errors: [] };
    const blocked = gcBlockedReason();
    if (blocked) { out.errors.push({ category: "attachments", error: blocked }); return out; }
    let refs;
    try { refs = await collectRefs(); } catch (e) { out.errors.push({ category: "attachments", error: `reference scan failed - nothing was moved (${String(e?.message || e).slice(0, 200)})` }); return out; }
    const t = Number(now());
    if (automatic) {
      const inv = await attachmentInventory(dataDir, refs, t);
      if (inv.ownedCount >= ORPHAN_TRIPWIRE_MIN_FILES && inv.orphanCount / inv.ownedCount > ORPHAN_TRIPWIRE_RATIO) {
        setState({ notice: { kind: "tripwire", text: `Automatic attachment cleanup stopped: ${inv.orphanCount} of ${inv.ownedCount} attachments looked unused (over 50%). Open Settings › Storage and use Preview to review them.`, at: t } });
        out.errors.push({ category: "attachments", error: "orphan-ratio tripwire: more than 50% of attachments look orphaned - manual preview required" });
        out.tripwire = true;
        return out;
      }
      names = inv.eligible.map((a) => a.name);
    }
    const runId = newRunId(t);
    const runDir = path.join(trashRoot(dataDir, "attachments"), runId);
    const tick = makeTicker();
    for (const name of names) {
      await tick();
      if (!OWNED_ATTACHMENT_RE.test(name)) { out.skipped.push({ name, reason: "not an owned attachment" }); continue; }
      const fp = path.join(dataDir, "attachments", name);
      const st = await lstatOrNull(fp);
      if (!st || !st.isFile() || st.isSymbolicLink()) { out.skipped.push({ name, reason: "gone or not a regular file" }); continue; }
      if (refs.has(name)) { out.skipped.push({ name, reason: "referenced" }); continue; }
      if (t - (Number(st.mtimeMs) || 0) < ATTACHMENT_MIN_AGE_MS) { out.skipped.push({ name, reason: "younger than 7 days" }); continue; }
      if (!(await realInside(fp, path.join(dataDir, "attachments")))) { out.skipped.push({ name, reason: "resolves outside attachments/" }); continue; }
      try { await fsp.mkdir(runDir, { recursive: true }); await fsp.rename(fp, path.join(runDir, name)); out.quarantinedBytes += st.size; } catch (e) { out.errors.push({ name, error: String(e?.code || e?.message || e) }); }
    }
    return out;
  }

  /** Purge quarantined items (all, or only those older than the 30-day TTL), re-checking references per file first. */
  async function purgeQuarantine({ onlyExpired = false } = {}) {
    const out = { freedBytes: 0, restored: 0, skipped: [], errors: [] };
    const t = Number(now());
    const qAtt = (await listQuarantinedAttachments(dataDir)).filter((q) => !onlyExpired || t - q.at >= QUARANTINE_TTL_MS);
    if (qAtt.length) {
      let refs;
      try { refs = await collectRefs(); } catch (e) { refs = null; out.errors.push({ category: "quarantine", error: `reference scan failed - nothing was deleted (${String(e?.message || e).slice(0, 200)})` }); }
      if (refs) {
        for (const q of qAtt) {
          if (refs.has(q.name)) { try { if (await restoreQuarantined(dataDir, q)) out.restored++; else out.skipped.push({ name: q.name, reason: "referenced (kept in quarantine)" }); } catch (e) { out.errors.push({ name: q.name, error: String(e?.code || e) }); } continue; }
          const st = await lstatOrNull(q.fp);
          if (!st?.isFile() || st.isSymbolicLink()) continue;
          try { await fsp.unlink(q.fp); out.freedBytes += st.size; } catch (e) { out.errors.push({ name: q.name, error: String(e?.code || e) }); }
        }
      }
    }
    for (const q of (await listQuarantinedProfiles(dataDir)).filter((x) => !onlyExpired || t - x.at >= QUARANTINE_TTL_MS)) {
      try { await fsp.rm(q.fp, { recursive: true, force: true, maxRetries: 2 }); out.freedBytes += q.bytes; } catch (e) { out.errors.push({ name: LEGACY_BROWSER_PROFILE_DIR, error: String(e?.code || e) }); }
    }
    await removeEmptyRunDirs(dataDir);
    return out;
  }

  async function restoreQuarantine() {
    const out = { restored: 0, skipped: [], errors: [] };
    for (const q of await listQuarantinedAttachments(dataDir)) {
      try { if (await restoreQuarantined(dataDir, q)) out.restored++; else out.skipped.push({ name: q.name, reason: "a file with that name already exists" }); } catch (e) { out.errors.push({ name: q.name, error: String(e?.code || e) }); }
    }
    for (const q of await listQuarantinedProfiles(dataDir)) {
      const dest = path.join(dataDir, LEGACY_BROWSER_PROFILE_DIR);
      if (await lstatOrNull(dest)) { out.skipped.push({ name: LEGACY_BROWSER_PROFILE_DIR, reason: "already exists" }); continue; }
      try { await fsp.rename(q.fp, dest); out.restored++; } catch (e) { out.errors.push({ name: LEGACY_BROWSER_PROFILE_DIR, error: String(e?.code || e) }); }
    }
    await removeEmptyRunDirs(dataDir);
    return out;
  }

  /** Manual-only legacy browser-profile/ retirement: exact name equality, never browser-profile-native/. */
  async function quarantineLegacyProfile() {
    const name = LEGACY_BROWSER_PROFILE_DIR;
    const fp = path.join(dataDir, name);
    const st = await lstatOrNull(fp);
    if (name !== "browser-profile" || !st || !st.isDirectory() || st.isSymbolicLink()) return { quarantinedBytes: 0, skipped: [{ name, reason: "not present" }], errors: [] };
    const bytes = (await folderBytes(fp)).bytes;
    const dest = path.join(trashRoot(dataDir, name), newRunId(Number(now())), name);
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    try { await fsp.rename(fp, dest); return { quarantinedBytes: bytes, skipped: [], errors: [] }; } catch (e) { return { quarantinedBytes: 0, skipped: [], errors: [{ name, error: e?.code === "EBUSY" || e?.code === "EPERM" ? "the folder is in use - close other apps and try again" : String(e?.code || e) }] }; }
  }

  /** Safe temp / updates cleanup for the given server-planned relative names (re-checked right before acting). */
  async function cleanTemp(rels) {
    const out = { freedBytes: 0, skipped: [], errors: [] };
    const md = getModelsDirStatus() || null;
    const fresh = await tempInventory(dataDir, { now: Number(now()), currentVersion, stagedUpdateDir: getStagedUpdateDir(), modelsDir: md && (md.state === "ok" || md.state === "default") ? md.dir : null, activeModelIds: new Set(getActiveModelIds() || []) });
    const byRel = new Map(fresh.map((x) => [x.rel, x]));
    for (const rel of rels) {
      const item = byRel.get(rel);
      if (!item) { out.skipped.push({ name: rel, reason: "no longer stale" }); continue; }
      const fp = item.kind === "model-part" ? path.join(md.dir, rel.slice("models:".length)) : path.join(dataDir, ...rel.split("/"));
      try { await fsp.rm(fp, { recursive: item.kind === "update" || item.kind === "wizard-stage", force: true }); out.freedBytes += item.bytes; } catch (e) { out.errors.push({ name: rel, error: String(e?.code || e) }); }
    }
    return out;
  }

  /** v2.6.0: a clean-up problem never stops the rest of the pass; whatever could not be judged is kept. */
  async function pruneStudioSnapshots() {
    try { return await pruneClosedSnapshots({ dataDir, studioStore: store?.studioStore || null, getWorker: (id) => store?.getWorker?.(id) || null, now: () => Number(now()) }); } catch (e) { return { ok: false, freedBytes: 0, errors: [{ name: "studio-snapshots", error: String(e?.message || e) }] }; }
  }

  /** POST /api/storage/clean { planId, categories, action } (paths come ONLY from the server-side plan). */
  async function clean(body = {}) {
    const action = body?.action ?? "clean";
    if (!CLEAN_ACTIONS.includes(action)) throw httpError(400, `action must be one of ${CLEAN_ACTIONS.join(", ")}`);
    const plan = plans.get(String(body?.planId || ""));
    if (!plan || plan.expiresAt <= Number(now())) throw httpError(409, "This storage preview expired - refresh the preview and try again", { expired: true });
    return hygieneLock.run("storage-clean", async () => {
      const res = { ok: true, action, freedBytes: 0, quarantinedBytes: 0, restored: 0, skipped: [], errors: [] };
      const merge = (r) => { res.freedBytes += r.freedBytes || 0; res.quarantinedBytes += r.quarantinedBytes || 0; res.restored += r.restored || 0; res.skipped.push(...(r.skipped || [])); res.errors.push(...(r.errors || [])); };
      if (action === "purge_quarantine") {
        if (body?.confirm !== true) throw httpError(400, "Emptying the quarantine needs an explicit confirmation");
        merge(await purgeQuarantine());
      } else if (action === "restore_quarantine") {
        merge(await restoreQuarantine());
      } else {
        const cats = Array.isArray(body?.categories) ? body.categories.filter((c) => CLEAN_CATEGORIES.includes(c)) : [];
        if (!cats.length) throw httpError(400, `pick at least one category (${CLEAN_CATEGORIES.join(", ")})`);
        if (cats.includes("legacy_browser_profile") && body?.confirm !== true) throw httpError(400, "Removing the legacy browser-profile folder needs an explicit confirmation");
        if (cats.includes("backups")) {
          const r = await pruneBackups(dataDir, { now: Number(now()), onlyNames: plan.items.backups });
          merge(r);
          const cfg = state();
          setState({ firstManualCleanAt: cfg.firstManualCleanAt ?? Number(now()), ...(cfg.autoCleanBackupsUserSet ? {} : { autoCleanBackups: true }) });
        }
        if (cats.includes("attachments") && plan.items.attachments.length) merge(await quarantineAttachments(plan.items.attachments));
        if (cats.includes("legacy_browser_profile") && plan.items.legacy_browser_profile.length) merge(await quarantineLegacyProfile());
        if (cats.includes("temp") && plan.items.temp.length) merge(await cleanTemp(plan.items.temp));
      }
      plans.delete(String(body.planId));
      if (res.freedBytes) setState({ freedBytesTotal: state().freedBytesTotal + res.freedBytes });
      res.ok = res.errors.length === 0;
      emit("storage", { action, freedBytes: res.freedBytes, quarantinedBytes: res.quarantinedBytes });
      return res;
    }, { wait: false });
  }

  /** POST /api/storage/config { autoCleanBackups?, autoCleanAttachments?, clearNotice?, acknowledgeRecovery? } */
  function setConfig(body = {}) {
    const patch = {};
    if (typeof body?.autoCleanBackups === "boolean") { patch.autoCleanBackups = body.autoCleanBackups; patch.autoCleanBackupsUserSet = true; }
    if (typeof body?.autoCleanAttachments === "boolean") patch.autoCleanAttachments = body.autoCleanAttachments;
    if (body?.clearNotice === true) patch.notice = null;
    if (body?.acknowledgeRecovery === true) { patch.recovery = null; if (store?.recovery) store.recovery.acknowledged = true; }
    const s = Object.keys(patch).length ? setState(patch) : state();
    return { ok: true, config: { autoCleanBackups: s.autoCleanBackups, autoCleanAttachments: s.autoCleanAttachments, firstManualCleanAt: s.firstManualCleanAt }, notice: s.notice, recovery: s.recovery };
  }

  /** The weekly automatic pass (never on shutdown, never while busy, never overlapping an export / restore). */
  async function runAutomatic() {
    if (stopped) return { ran: false, reason: "stopped" };
    if (isBusy()) return { ran: false, reason: "busy" };
    return hygieneLock.run("storage-auto", async () => {
      const t = Number(now());
      const report = { ran: true, temp: null, quarantine: null, backups: null, attachments: null, studioSnapshots: null, lastGood: null };
      const md = getModelsDirStatus() || null;
      const temp = await tempInventory(dataDir, { now: t, currentVersion, stagedUpdateDir: getStagedUpdateDir(), modelsDir: md && (md.state === "ok" || md.state === "default") ? md.dir : null, activeModelIds: new Set(getActiveModelIds() || []) });
      if (stopped) return { ran: false, reason: "stopped" };
      report.temp = await cleanTemp(temp.map((x) => x.rel));
      report.quarantine = await purgeQuarantine({ onlyExpired: true });
      // v2.6.0: Studio file copies of jobs accepted or discarded over 14 days ago (open and parked jobs keep theirs)
      if (store?.studioStore && !stopped) report.studioSnapshots = await pruneStudioSnapshots();
      const cfg = state();
      if (cfg.autoCleanBackups && !stopped) report.backups = await pruneBackups(dataDir, { now: t });
      if (cfg.autoCleanAttachments && !stopped) report.attachments = await quarantineAttachments([], { automatic: true });
      if (store?.db && !stopped && (!cfg.lastLastGoodAt || t - cfg.lastLastGoodAt >= HYGIENE_WEEK_MS) && !gcBlockedReason()) {
        try { report.lastGood = await refreshLastGoodDb({ dataDir, db: store.db }); } catch (e) { report.lastGood = { ok: false, error: String(e?.message || e) }; }
      }
      const freed = (report.temp?.freedBytes || 0) + (report.studioSnapshots?.freedBytes || 0) + (report.quarantine?.freedBytes || 0) + (report.backups?.freedBytes || 0);
      setState({ lastAutoRunAt: t, ...(report.lastGood?.ok ? { lastLastGoodAt: t } : {}), freedBytesTotal: state().freedBytesTotal + freed });
      return report;
    }, { wait: false }).catch((e) => ({ ran: false, reason: e?.status === 409 ? "busy" : "error", error: String(e?.message || e) }));
  }

  /** One .unref()'d timer: first check after startup settles, then weekly (persisted, so restarts never re-run early). */
  function startSchedule({ firstDelayMs = HYGIENE_FIRST_CHECK_MS, intervalMs = HYGIENE_WEEK_MS, busyRetryMs = HYGIENE_BUSY_RETRY_MS } = {}) {
    const arm = (ms) => { clearTimeout(timer); if (stopped) return; timer = setTimeout(tick, Math.max(1000, ms)); timer.unref?.(); };
    const tick = async () => {
      timer = null;
      if (stopped) return;
      if (isBusy()) return arm(busyRetryMs);
      const last = state().lastAutoRunAt;
      const since = last ? Number(now()) - last : Infinity;
      if (since < intervalMs) return arm(intervalMs - since);
      const r = await runAutomatic();
      arm(r?.ran ? intervalMs : busyRetryMs);
    };
    arm(firstDelayMs);
  }
  function stop() { stopped = true; clearTimeout(timer); timer = null; }

  /** GET /api/attachments self-heal: restore from quarantine, latch automatic attachment GC off with a visible notice. */
  async function healAttachment(name) {
    const ok = await healQuarantinedAttachment(dataDir, name);
    if (ok) {
      setState({ autoCleanAttachments: false, notice: { kind: "self-heal", text: `A quarantined attachment (${name}) was still in use and was restored automatically. Automatic attachment cleanup was turned off.`, at: Number(now()) } });
      emit("storage", { selfHealed: name });
    }
    return ok;
  }

  return {
    summary, clean, setConfig, config: state, runAutomatic, startSchedule, stop, healAttachment, gcBlockedReason, collectRefs,
    reconcileForBackup: () => reconcileQuarantineForBackup(dataDir, { collectRefs }),
  };
}
