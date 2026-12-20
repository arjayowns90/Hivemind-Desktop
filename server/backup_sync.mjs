// v2.0 Phase 1 Pass 1B: unified encrypted backup (`.hmdbackup`) + immutable snapshot folder sync.
// Contract: docs/V2_PHASE1_SPEC.md §4. Node built-ins only (node:crypto, node:sqlite, node:zlib, node:fs, node:path).
//
// File layout:  "HMDBK1" (6 bytes) | uint32 BE header length | canonical-JSON header (UTF-8) | 16-byte GCM tag | ciphertext
// Ciphertext = AES-256-GCM( gzip( JSON bundle ) ), key = scrypt(password, salt, 32, { N: 16384, r: 8, p: 1 }),
// AAD = the exact header bytes, so changing any header field (or any ciphertext byte) fails decryption.
//
// Safety rules:
// - A live WAL database is never raw-copied: the source is always SQLite's online backup API.
// - Saved browser logins are decrypted in memory only and re-wrapped under the backup password inside the bundle;
//   on restore they are handed to `vaultImport`, which re-encrypts them with the local OS vault. No plaintext on disk.
// - A wrong password or a tampered byte throws before anything in the data folder is touched.
// - Sync snapshots are immutable files; pruning only ever removes this device's own oldest snapshots, and the live
//   data folder can never be used as (or live inside) the sync folder.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { DatabaseSync, backup as sqliteBackup } from "node:sqlite";
import { DB_FILENAME, DB_SCHEMA_VERSION, canonicalJson, openDatabase, readMeta, readFullState, writeFullState, quickCheck, checkpoint } from "./db_store.mjs";
import { V2_MARKER_NAME } from "./db_migrate.mjs";
import { isUncPath } from "./local_open.mjs";
import { createPasswordVault } from "./password_vault.mjs";

export const BACKUP_MAGIC = "HMDBK1";
export const BACKUP_EXT = ".hmdbackup";
export const BACKUP_FORMAT = 1;
export const KDF_PARAMS = Object.freeze({ N: 16384, r: 8, p: 1, keyLen: 32 });
export const SYNC_STATE_FILE = "sync_state.json";
export const RESTORE_STAGE_DIR = "restore-staged";
export const SYNC_FILE_RE = /^hmd-sync-([A-Za-z0-9_]{1,64})-r(\d{1,12})-(\d{1,16})\.hmdbackup$/;
export const LIVE_DB_IN_SYNC_ERROR = "Live database folder cannot be used as a sync folder";
export const WRONG_PASSWORD_ERROR = "Wrong password or corrupted backup";

const STATE_FILE = "state.json";
const MAGIC_BUF = Buffer.from(BACKUP_MAGIC, "ascii");
const SALT_LEN = 32;
const IV_LEN = 12;
const TAG_LEN = 16;
const HEADER_MAX = 16 * 1024;
const PASSWORD_MIN = 4;
const PASSWORD_MAX = 1024;
const MAX_PLAIN_BYTES = 1024 * 1024 * 1024; // gunzip ceiling (1 GiB) so a crafted file cannot exhaust memory
const PUBLIC_HEADER_OMIT = new Set(["salt", "iv"]);

function backupErr(message, status = 400, code = "EBACKUP") {
  return Object.assign(new Error(message), { status, code });
}

const sleepSync = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* best effort */ } };
const rand = () => crypto.randomBytes(6).toString("hex");
const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const rmQuiet = (p) => { try { fs.rmSync(p, { force: true }); } catch { /* ignore */ } };
const rmDbFiles = (p) => { for (const s of ["", "-wal", "-shm", "-journal"]) rmQuiet(p + s); };

/** Absolute, local (non-UNC, no NUL) path or a 400 error. */
export function assertLocalPath(p, label = "path") {
  if (typeof p !== "string" || !p.trim()) throw backupErr(`${label} is required`);
  if (isUncPath(p)) throw backupErr(`${label}: network (UNC) paths are not allowed`);
  if (p.includes("\0")) throw backupErr(`${label} is invalid`);
  if (!path.isAbsolute(p.trim())) throw backupErr(`${label} must be an absolute path`);
  return path.resolve(p.trim());
}

/** Non-empty string of at least 4 characters, or a 400 error. */
export function validatePassword(password) {
  if (typeof password !== "string" || password.length < PASSWORD_MIN) throw backupErr(`Backup password must be at least ${PASSWORD_MIN} characters`);
  if (password.length > PASSWORD_MAX) throw backupErr(`Backup password must be at most ${PASSWORD_MAX} characters`);
  return password;
}

/** A device id safe for filenames (letters, digits, underscore). */
export function safeDeviceId(id) {
  return String(id ?? "").replace(/[^A-Za-z0-9_]/g, "_").slice(0, 64) || "dev_unknown";
}

const toRevision = (v) => { const n = Math.trunc(Number(v)); return Number.isFinite(n) && n >= 0 ? n : 0; };

function deriveKey(password, salt) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, KDF_PARAMS.keyLen, { N: KDF_PARAMS.N, r: KDF_PARAMS.r, p: KDF_PARAMS.p, maxmem: 64 * 1024 * 1024 }, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

function renameWithRetry(from, to) {
  for (let i = 0; ; i++) {
    try { fs.renameSync(from, to); return; } catch (e) {
      if (i >= 10 || !["EBUSY", "EPERM", "EACCES"].includes(e?.code)) throw e;
      sleepSync(50 * (i + 1));
    }
  }
}

/** tmp (0o600, fsync'd) -> rename. */
function writeFileAtomic(filePath, buf) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${rand()}.tmp`;
  try {
    const fd = fs.openSync(tmp, "wx", 0o600);
    try { fs.writeSync(fd, buf); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    renameWithRetry(tmp, filePath);
  } catch (e) { rmQuiet(tmp); throw e; }
}

function publicHeader(h) {
  const out = {};
  for (const [k, v] of Object.entries(h || {})) if (!PUBLIC_HEADER_OMIT.has(k)) out[k] = v;
  return out;
}

function validateHeader(h) {
  const b64len = (s) => (typeof s === "string" && /^[A-Za-z0-9+/]+={0,2}$/.test(s) ? Buffer.from(s, "base64").length : -1);
  if (!h || typeof h !== "object" || Array.isArray(h)) throw new Error("header is not an object");
  if (h.format !== BACKUP_FORMAT) throw new Error(`unsupported backup format ${h.format}`);
  if (h.kdf !== "scrypt" || canonicalJson(h.kdfParams) !== canonicalJson(KDF_PARAMS)) throw new Error("unsupported key derivation");
  if (h.cipher !== "aes-256-gcm") throw new Error("unsupported cipher");
  if (b64len(h.salt) !== SALT_LEN || b64len(h.iv) !== IV_LEN) throw new Error("bad salt / iv");
  if (!["sqlite", "json"].includes(h.sourceType)) throw new Error("bad sourceType");
  if (typeof h.includesVault !== "boolean") throw new Error("bad includesVault");
  if (!Number.isInteger(h.revision) || h.revision < 0 || !Number.isFinite(h.createdAt)) throw new Error("bad revision / createdAt");
  if (typeof h.deviceId !== "string" || !h.deviceId) throw new Error("bad deviceId");
  return h;
}

/** Parse magic + header (never decrypts). Throws "Not a valid Hivemind backup: ..." on any structural problem. */
function parseContainer(buf) {
  try {
    if (buf.length < MAGIC_BUF.length + 4 || !buf.subarray(0, MAGIC_BUF.length).equals(MAGIC_BUF)) throw new Error("missing HMDBK1 magic");
    const hlen = buf.readUInt32BE(MAGIC_BUF.length);
    const hStart = MAGIC_BUF.length + 4;
    if (hlen < 2 || hlen > HEADER_MAX || hStart + hlen + TAG_LEN > buf.length) throw new Error("bad header length");
    const headerBytes = buf.subarray(hStart, hStart + hlen);
    const headerText = headerBytes.toString("utf8");
    const header = JSON.parse(headerText);
    if (canonicalJson(header) !== headerText) throw new Error("header is not canonical");
    validateHeader(header);
    const tag = buf.subarray(hStart + hlen, hStart + hlen + TAG_LEN);
    const ciphertext = buf.subarray(hStart + hlen + TAG_LEN);
    return { header, headerBytes, tag, ciphertext };
  } catch (e) {
    throw backupErr(`Not a valid Hivemind backup: ${e?.message || e}`, 400, "EBADBACKUP");
  }
}

// ------------------------------------------------------------------------------------------------ source data
/** SQLite online backup of a live database into `destPath`, normalized to a single self-contained file. */
async function onlineBackupDb(dbPath, destPath, dbWorkerClient = null) {
  rmDbFiles(destPath);
  if (dbWorkerClient?.backup) await dbWorkerClient.backup(destPath);
  else {
    const src = new DatabaseSync(dbPath);
    try { src.exec("PRAGMA busy_timeout = 5000;"); await sqliteBackup(src, destPath); } finally { src.close(); }
  }
  const t = new DatabaseSync(destPath);
  let meta = {};
  try {
    t.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = DELETE;");
    quickCheck(t);
    try { meta = readMeta(t); } catch { meta = {}; }
  } finally { t.close(); }
  return meta;
}

async function readSourceData({ dataDir, dbWorkerClient }) {
  const dbPath = path.join(dataDir, DB_FILENAME);
  if (fs.existsSync(dbPath)) {
    const tmp = path.join(dataDir, `${DB_FILENAME}.backup-${rand()}.tmp`);
    try {
      const meta = await onlineBackupDb(dbPath, tmp, dbWorkerClient);
      return { sourceType: "sqlite", dbBytes: fs.readFileSync(tmp), meta };
    } finally { rmDbFiles(tmp); }
  }
  const statePath = path.join(dataDir, STATE_FILE);
  if (fs.existsSync(statePath)) {
    const stateJson = fs.readFileSync(statePath, "utf8");
    let parsed;
    try { parsed = JSON.parse(stateJson); } catch { throw backupErr(`${STATE_FILE} is not valid JSON; nothing was backed up`, 409); }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw backupErr(`${STATE_FILE} is not an object; nothing was backed up`, 409);
    return { sourceType: "json", stateJson, meta: {} };
  }
  throw backupErr(`Nothing to back up: no ${DB_FILENAME} or ${STATE_FILE} in the data folder`, 404);
}

function defaultVaultExport(dataDir) {
  if (!fs.existsSync(path.join(dataDir, "browser_vault.bin"))) return null;
  return () => createPasswordVault({ dataDir }).exportForBackup();
}

/** Build the encrypted container in memory: { container, header }. */
/** v2.2.1 (DAT-03): Registered persistent data stores included in encrypted backups (legacy v1 restores stay valid). */
export const BACKUP_STORES = Object.freeze(["browser_data.json", "scheduled_tasks.json", "workflows.json", "workflow_runs.json"]);
const BACKUP_ATT_MAX_BYTES = 25 * 1024 * 1024; // cap managed attachments bundle to 25 MB safely

function collectBackupExtras(dir) {
  const stores = {};
  for (const name of BACKUP_STORES) {
    const p = path.join(dir, name);
    try { if (fs.existsSync(p) && fs.statSync(p).isFile()) stores[name] = fs.readFileSync(p, "utf8"); } catch { /* skip unreadable */ }
  }
  const attachments = [];
  const skippedAttachments = [];
  const attDir = path.join(dir, "attachments");
  let attTotal = 0;
  try {
    if (fs.existsSync(attDir) && fs.statSync(attDir).isDirectory()) {
      for (const f of fs.readdirSync(attDir).sort()) {
        if (!/^[\w.-]{1,120}$/.test(f)) continue;
        try {
          const fp = path.join(attDir, f);
          const st = fs.statSync(fp);
          if (!st.isFile()) continue;
          if (attTotal + st.size > BACKUP_ATT_MAX_BYTES) {
            skippedAttachments.push({ name: f, reason: "exceeds_25mb_cap", size: st.size });
            continue;
          }
          attTotal += st.size;
          attachments.push({ name: f, base64: fs.readFileSync(fp).toString("base64") });
        } catch (e) {
          skippedAttachments.push({ name: f, reason: String(e?.code || "read_error") });
        }
      }
    }
  } catch { /* ignore missing attachments dir */ }
  return { manifestVersion: 2, stores, attachments, ...(skippedAttachments.length ? { skippedAttachments } : {}) };
}

function restoreBackupExtras(dir, extras, { backupExisting = true, stamp = Date.now() } = {}) {
  if (!extras || typeof extras !== "object") return { restoredStores: [], restoredAttachments: 0, extraErrors: [] };
  const restoredStores = [];
  const extraErrors = [];
  // Pre-validate all JSON stores before touching disk
  const validStores = [];
  if (extras.stores && typeof extras.stores === "object") {
    for (const name of BACKUP_STORES) {
      if (typeof extras.stores[name] !== "string") continue;
      try {
        JSON.parse(extras.stores[name]);
        validStores.push([name, extras.stores[name]]);
      } catch {
        extraErrors.push({ target: name, error: "invalid JSON in backup" });
      }
    }
  }
  for (const [name, raw] of validStores) {
    const dest = path.join(dir, name);
    try {
      if (backupExisting && fs.existsSync(dest)) {
        try { fs.copyFileSync(dest, `${dest}.pre-restore-${stamp}.bak`); } catch { /* best-effort pre-restore copy */ }
      }
      writeFileAtomic(dest, Buffer.from(raw, "utf8"));
      restoredStores.push(name);
    } catch (e) {
      extraErrors.push({ target: name, error: String(e?.message || e) });
    }
  }
  let restoredAttachments = 0;
  if (Array.isArray(extras.attachments) && extras.attachments.length) {
    const attDir = path.join(dir, "attachments");
    fs.mkdirSync(attDir, { recursive: true });
    for (const a of extras.attachments) {
      if (!a || typeof a.name !== "string" || !/^[\w.-]{1,120}$/.test(a.name) || typeof a.base64 !== "string") continue;
      try {
        writeFileAtomic(path.join(attDir, a.name), Buffer.from(a.base64, "base64"));
        restoredAttachments++;
      } catch (e) {
        extraErrors.push({ target: `attachments/${a.name}`, error: String(e?.message || e) });
      }
    }
  }
  return { restoredStores, restoredAttachments, extraErrors };
}

async function buildEncryptedBackup({ dataDir, password, includeVault = true, deviceId, revision, appVersion, dbWorkerClient, vaultExport, now = Date.now } = {}) {
  validatePassword(password);
  const dir = assertLocalPath(dataDir, "dataDir");
  const src = await readSourceData({ dataDir: dir, dbWorkerClient });
  let vault = null;
  if (includeVault) {
    const fn = typeof vaultExport === "function" ? vaultExport : defaultVaultExport(dir);
    const list = fn ? await fn() : [];
    vault = Array.isArray(list) ? list : [];
  }
  const createdAt = Number(now());
  const header = {
    format: BACKUP_FORMAT,
    kdf: "scrypt",
    kdfParams: { ...KDF_PARAMS },
    salt: crypto.randomBytes(SALT_LEN).toString("base64"),
    cipher: "aes-256-gcm",
    iv: crypto.randomBytes(IV_LEN).toString("base64"),
    deviceId: String(deviceId || src.meta?.device_id || "dev_unknown").slice(0, 128),
    revision: toRevision(revision ?? src.meta?.revision ?? 0),
    createdAt,
    includesVault: Boolean(includeVault),
    sourceType: src.sourceType,
    appVersion: String(appVersion || "").slice(0, 64),
  };
  const headerBytes = Buffer.from(canonicalJson(header), "utf8");
  const extras = collectBackupExtras(dir);
  const bundle = {
    sourceType: src.sourceType,
    ...(src.sourceType === "sqlite" ? { dbBase64: src.dbBytes.toString("base64") } : { stateJson: src.stateJson }),
    vault,
    extras,
    meta: { createdAt, deviceId: header.deviceId, revision: header.revision, manifestVersion: 2 },
  };
  const plain = Buffer.from(JSON.stringify(bundle), "utf8");
  const gz = zlib.gzipSync(plain);
  plain.fill(0);
  const key = await deriveKey(password, Buffer.from(header.salt, "base64"));
  try {
    const cipher = crypto.createCipheriv("aes-256-gcm", key, Buffer.from(header.iv, "base64"), { authTagLength: TAG_LEN });
    cipher.setAAD(headerBytes);
    const ct = Buffer.concat([cipher.update(gz), cipher.final()]);
    const len = Buffer.alloc(4); len.writeUInt32BE(headerBytes.length);
    return { container: Buffer.concat([MAGIC_BUF, len, headerBytes, cipher.getAuthTag(), ct]), header };
  } finally { key.fill(0); gz.fill(0); }
}

/**
 * Create an encrypted `.hmdbackup` of the data folder (hivemind.db via the online backup API, else state.json), with
 * the saved browser logins re-wrapped inside unless includeVault is false. Atomic write (0o600).
 */
export async function createEncryptedBackup(opts = {}) {
  const out = assertLocalPath(opts.outPath, "outPath");
  if (path.extname(out).toLowerCase() !== BACKUP_EXT) throw backupErr(`Backup file name must end with ${BACKUP_EXT}`);
  validatePassword(opts.password);
  const { container, header } = await buildEncryptedBackup(opts);
  writeFileAtomic(out, container);
  return { ok: true, outPath: out, bytes: container.length, sha256: sha256(container), header: publicHeader(header) };
}

/** Read ONLY the magic + header (never decrypts). Throws on a bad / UNC path; { valid: false } on bad content. */
export function inspectEncryptedBackup(filePath) {
  const fp = assertLocalPath(filePath, "filePath");
  let buf;
  try { buf = fs.readFileSync(fp); } catch { return { valid: false, error: "Backup file not found or unreadable" }; }
  try {
    const { header } = parseContainer(buf);
    return { valid: true, header: publicHeader(header), bytes: buf.length, sha256: sha256(buf) };
  } catch (e) {
    return { valid: false, error: String(e?.message || e) };
  }
}

/** Decrypt + verify + gunzip + parse. Throws WRONG_PASSWORD_ERROR on a bad password or any tampered byte. */
export async function decryptBackupFile({ filePath, password } = {}) {
  const fp = assertLocalPath(filePath, "filePath");
  validatePassword(password);
  let buf;
  try { buf = fs.readFileSync(fp); } catch { throw backupErr("Backup file not found or unreadable", 404); }
  const { header, headerBytes, tag, ciphertext } = parseContainer(buf);
  const key = await deriveKey(password, Buffer.from(header.salt, "base64"));
  let gz;
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(header.iv, "base64"), { authTagLength: TAG_LEN });
    decipher.setAAD(headerBytes);
    decipher.setAuthTag(tag);
    gz = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw backupErr(WRONG_PASSWORD_ERROR, 400, "EBADPASSWORD");
  } finally { key.fill(0); }
  let bundle;
  try {
    const plain = zlib.gunzipSync(gz, { maxOutputLength: MAX_PLAIN_BYTES });
    bundle = JSON.parse(plain.toString("utf8"));
    plain.fill(0);
  } catch { throw backupErr(`${WRONG_PASSWORD_ERROR} (payload unreadable)`, 400, "EBADBACKUP"); }
  if (!bundle || bundle.sourceType !== header.sourceType) throw backupErr(`${WRONG_PASSWORD_ERROR} (payload does not match header)`, 400, "EBADBACKUP");
  if (bundle.sourceType === "sqlite" && typeof bundle.dbBase64 !== "string") throw backupErr(`${WRONG_PASSWORD_ERROR} (database missing)`, 400, "EBADBACKUP");
  if (bundle.sourceType === "json" && typeof bundle.stateJson !== "string") throw backupErr(`${WRONG_PASSWORD_ERROR} (state missing)`, 400, "EBADBACKUP");
  if (bundle.vault !== null && bundle.vault !== undefined && !Array.isArray(bundle.vault)) throw backupErr(`${WRONG_PASSWORD_ERROR} (bad vault)`, 400, "EBADBACKUP");
  return { header, bundle, bytes: buf.length, sha256: sha256(buf) };
}

// ------------------------------------------------------------------------------------------------ restore
/** "sqlite" when the folder already runs v2 storage, "json" when it has only state.json, else the bundle's own type. */
function detectTargetStorage(dataDir, bundleType) {
  if (fs.existsSync(path.join(dataDir, DB_FILENAME)) || fs.existsSync(path.join(dataDir, V2_MARKER_NAME))) return "sqlite";
  if (fs.existsSync(path.join(dataDir, STATE_FILE))) return "json";
  return bundleType === "sqlite" ? "sqlite" : "json";
}

/** Write the bundle DB into tmpPath, verify it (quick_check, schema version) and return its meta. */
function materializeBundleDb(bundle, tmpPath) {
  rmDbFiles(tmpPath);
  if (bundle.sourceType === "sqlite") {
    fs.writeFileSync(tmpPath, Buffer.from(bundle.dbBase64, "base64"), { mode: 0o600 });
    const db = new DatabaseSync(tmpPath);
    try {
      db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = DELETE;");
      quickCheck(db);
      const ver = Number(readMeta(db).schema_version);
      if (Number.isFinite(ver) && ver > DB_SCHEMA_VERSION) throw backupErr(`Backup uses database schema v${ver}, newer than this build supports (v${DB_SCHEMA_VERSION}). Update Hivemind Desktop.`, 409);
    } finally { db.close(); }
    return;
  }
  let state;
  try { state = JSON.parse(bundle.stateJson); } catch { throw backupErr("Backup state is not valid JSON", 400); }
  const { db } = openDatabase(tmpPath);
  try { writeFullState(db, state); quickCheck(db); db.exec("PRAGMA journal_mode = DELETE;"); } finally { db.close(); }
}

/**
 * Apply a decrypted bundle to a data folder (no vault handling). Never leaves a half-written file: the new database is
 * verified with PRAGMA quick_check before it is renamed over the old one; the old copy is kept as *.pre-restore-<ts>.bak.
 * The device keeps its own sync device_id (a restored copy must never publish as the machine it came from).
 */
export async function applyRestorePayload({ dataDir, bundle, backupExisting = true, targetStorage = "auto", now = Date.now } = {}) {
  const dir = assertLocalPath(dataDir, "dataDir");
  fs.mkdirSync(dir, { recursive: true });
  const target = targetStorage === "sqlite" || targetStorage === "json" ? targetStorage : detectTargetStorage(dir, bundle.sourceType);
  const ts = Number(now());
  const preRestoreBackups = [];
  const dbPath = path.join(dir, DB_FILENAME);
  const statePath = path.join(dir, STATE_FILE);
  const tmp = path.join(dir, `${DB_FILENAME}.restore-${rand()}.tmp`);
  try {
    if (target === "sqlite") {
      materializeBundleDb(bundle, tmp);
      let keepDeviceId = null;
      if (fs.existsSync(dbPath)) {
        const old = new DatabaseSync(dbPath);
        try {
          old.exec("PRAGMA busy_timeout = 5000;");
          try { keepDeviceId = readMeta(old).device_id || null; } catch { keepDeviceId = null; }
          if (backupExisting) {
            const bak = path.join(dir, `${DB_FILENAME}.pre-restore-${ts}.bak`);
            await sqliteBackup(old, bak);
            preRestoreBackups.push(path.basename(bak));
          }
          checkpoint(old, "TRUNCATE"); // merge the old WAL so the stale -wal can never be replayed onto the new file
        } finally { old.close(); }
      }
      const fresh = new DatabaseSync(tmp);
      try {
        fresh.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('device_id', ?)").run(keepDeviceId || `dev_${crypto.randomBytes(6).toString("hex")}`);
        quickCheck(fresh);
      } finally { fresh.close(); }
      rmQuiet(`${dbPath}-wal`); rmQuiet(`${dbPath}-shm`); rmQuiet(`${dbPath}-journal`);
      renameWithRetry(tmp, dbPath);
    } else {
      let stateText;
      if (bundle.sourceType === "json") stateText = bundle.stateJson;
      else {
        materializeBundleDb(bundle, tmp);
        const { db } = openDatabase(tmp);
        try { stateText = JSON.stringify(readFullState(db)); } finally { db.close(); }
      }
      const parsed = JSON.parse(stateText);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw backupErr("Backup state is not an object", 400);
      if (backupExisting && fs.existsSync(statePath)) {
        const bak = path.join(dir, `${STATE_FILE}.pre-restore-${ts}.bak`);
        fs.copyFileSync(statePath, bak);
        preRestoreBackups.push(path.basename(bak));
      }
      writeFileAtomic(statePath, Buffer.from(stateText, "utf8"));
    }
  } finally { rmDbFiles(tmp); }
  const extraOut = restoreBackupExtras(dir, bundle.extras, { backupExisting, stamp: ts });
  return { targetStorage: target, preRestoreBackups, ...extraOut };
}

/** Decrypt, verify and restore a `.hmdbackup` into dataDir (offline: nothing may hold the database open). */
export async function restoreEncryptedBackup({ filePath, password, dataDir, vaultImport, backupExisting = true, targetStorage = "auto", now = Date.now } = {}) {
  assertLocalPath(dataDir, "dataDir");
  const { header, bundle } = await decryptBackupFile({ filePath, password });
  const applied = await applyRestorePayload({ dataDir, bundle, backupExisting, targetStorage, now });
  const restoredVaultCount = await importVault(bundle, vaultImport);
  return { ok: true, sourceType: bundle.sourceType, restoredVaultCount, header: publicHeader(header), ...applied };
}

async function importVault(bundle, vaultImport) {
  if (!Array.isArray(bundle.vault) || typeof vaultImport !== "function") return 0;
  const r = await vaultImport(bundle.vault);
  return Number.isFinite(r?.added) ? r.added : bundle.vault.length;
}

/**
 * Running-server restore: decrypt + verify now (wrong password fails immediately), merge the vault now, and stage the
 * data for applyStagedRestore() on the next start, so a live database / in-memory state is never swapped underneath.
 */
export async function stageEncryptedRestore({ filePath, password, dataDir, vaultImport, now = Date.now } = {}) {
  const dir = assertLocalPath(dataDir, "dataDir");
  const { header, bundle } = await decryptBackupFile({ filePath, password });
  const stageDir = path.join(dir, RESTORE_STAGE_DIR);
  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(stageDir, { recursive: true });
  const { vault, ...data } = bundle;
  writeFileAtomic(path.join(stageDir, "payload.json.gz"), zlib.gzipSync(Buffer.from(JSON.stringify(data), "utf8")));
  writeFileAtomic(path.join(stageDir, "restore.json"), Buffer.from(JSON.stringify({ stagedAt: Number(now()), sourceType: bundle.sourceType, header: publicHeader(header) }), "utf8"));
  const restoredVaultCount = await importVault({ vault }, vaultImport);
  return { ok: true, staged: true, restartRequired: true, sourceType: bundle.sourceType, restoredVaultCount, header: publicHeader(header) };
}

/** Startup hook (before the state store opens): apply a staged restore. Never throws; a failed stage is set aside. */
export async function applyStagedRestore(dataDir, { now = Date.now } = {}) {
  const stageDir = path.join(String(dataDir || ""), RESTORE_STAGE_DIR);
  const payload = path.join(stageDir, "payload.json.gz");
  if (!dataDir || !fs.existsSync(payload)) return null;
  try {
    const bundle = JSON.parse(zlib.gunzipSync(fs.readFileSync(payload), { maxOutputLength: MAX_PLAIN_BYTES }).toString("utf8"));
    const r = await applyRestorePayload({ dataDir, bundle: { ...bundle, vault: null }, backupExisting: true, now });
    fs.rmSync(stageDir, { recursive: true, force: true });
    return { ok: true, ...r };
  } catch (e) {
    try { renameWithRetry(stageDir, `${stageDir}.failed-${Number(now())}`); } catch { /* leave it */ }
    return { ok: false, error: String(e?.message || e) };
  }
}

// ------------------------------------------------------------------------------------------------ folder sync
function canonicalDir(p) {
  let r = path.resolve(p);
  try { r = fs.realpathSync.native(r); } catch { /* not created yet */ }
  r = r.replace(/[\\/]+$/, "") || r;
  return process.platform === "win32" || process.platform === "darwin" ? r.toLowerCase() : r;
}
const isInside = (child, parent) => child === parent || child.startsWith(parent + path.sep);

/** Refuse a sync folder that is, contains, or sits inside the live data folder (WAL-corruption guard). */
export function assertSyncDirSafe(dataDir, syncDir) {
  const d = canonicalDir(assertLocalPath(dataDir, "dataDir"));
  const sRaw = assertLocalPath(syncDir, "syncDir");
  const s = canonicalDir(sRaw);
  const live = [DB_FILENAME, `${DB_FILENAME}-wal`, STATE_FILE, V2_MARKER_NAME].some((f) => fs.existsSync(path.join(sRaw, f)));
  if (isInside(d, s) || isInside(s, d) || live) throw backupErr(LIVE_DB_IN_SYNC_ERROR, 400, "ESYNCLIVE");
  return sRaw;
}

/** Publish one immutable encrypted snapshot into the sync folder and prune this device's oldest beyond `retain`. */
export async function publishSyncSnapshot({ dataDir, syncDir, password, includeVault = false, deviceId, revision, retain = 10, now = Date.now, ...rest } = {}) {
  const s = assertSyncDirSafe(dataDir, syncDir);
  validatePassword(password);
  let st;
  try { st = fs.statSync(s); } catch { throw backupErr("Sync folder does not exist", 404); }
  if (!st.isDirectory()) throw backupErr("Sync folder is not a folder");
  const { container, header } = await buildEncryptedBackup({ dataDir, password, includeVault, deviceId, revision, now, ...rest });
  const safeId = safeDeviceId(header.deviceId);
  const rev = String(header.revision).padStart(6, "0");
  let ts = Number(now());
  let filename;
  for (;;) { // immutable: never overwrite an existing snapshot
    filename = `hmd-sync-${safeId}-r${rev}-${ts}${BACKUP_EXT}`;
    if (!fs.existsSync(path.join(s, filename))) break;
    ts++;
  }
  const filePath = path.join(s, filename);
  writeFileAtomic(filePath, container);
  const keep = Math.max(1, Math.trunc(Number(retain)) || 10);
  const own = [];
  for (const name of fs.readdirSync(s)) {
    const m = SYNC_FILE_RE.exec(name);
    if (m && m[1] === safeId) own.push({ name, rev: Number(m[2]), ts: Number(m[3]) });
  }
  own.sort((a, b) => b.rev - a.rev || b.ts - a.ts);
  const pruned = [];
  for (const f of own.slice(keep)) {
    if (f.name === filename) continue;
    try { fs.unlinkSync(path.join(s, f.name)); pruned.push(f.name); } catch { /* cloud client lock: retried next publish */ }
  }
  return { ok: true, filename, filePath, deviceId: header.deviceId, revision: header.revision, bytes: container.length, sha256: sha256(container), pruned };
}

/** Every valid `hmd-sync-*.hmdbackup` in the folder (header only, never decrypted), newest first. */
export function listSyncSnapshots(syncDir) {
  const s = assertLocalPath(syncDir, "syncDir");
  let names = [];
  try { names = fs.readdirSync(s); } catch { return []; }
  const out = [];
  for (const filename of names) {
    const m = SYNC_FILE_RE.exec(filename);
    if (!m) continue;
    const filePath = path.join(s, filename);
    let r;
    try { if (!fs.statSync(filePath).isFile()) continue; r = inspectEncryptedBackup(filePath); } catch { continue; }
    if (!r.valid || safeDeviceId(r.header.deviceId) !== m[1]) continue; // a renamed / spoofed file is ignored
    out.push({ filename, filePath, deviceId: r.header.deviceId, revision: r.header.revision, createdAt: r.header.createdAt, bytes: r.bytes, sha256: r.sha256, includesVault: r.header.includesVault });
  }
  out.sort((a, b) => b.createdAt - a.createdAt || b.revision - a.revision);
  return out;
}

const appliedRev = (v) => { const n = Number(v && typeof v === "object" ? v.revision : v); return Number.isFinite(n) ? n : -1; };

/**
 * up_to_date: no other device has a snapshot newer than what this device last applied from it.
 * remote_ahead: another device is ahead and the local data has not changed since the last sync (safe fast-forward).
 * conflict: another device is ahead AND local changed since the last sync -> explicit keep-local / take-remote /
 * keep-both picker; nothing is ever silently overwritten.
 */
export function detectSyncConflicts(snapshots, { localDeviceId, localRevision = 0, lastSyncedLocalRevision = null, lastAppliedByDevice = {} } = {}) {
  const latestByDevice = new Map();
  for (const s of Array.isArray(snapshots) ? snapshots : []) {
    if (!s || s.deviceId === localDeviceId) continue;
    const cur = latestByDevice.get(s.deviceId);
    if (!cur || s.revision > cur.revision || (s.revision === cur.revision && s.createdAt > cur.createdAt)) latestByDevice.set(s.deviceId, s);
  }
  const ahead = [];
  for (const [deviceId, snap] of latestByDevice) {
    const applied = appliedRev(lastAppliedByDevice?.[deviceId]);
    if (snap.revision > applied) ahead.push({ deviceId, lastAppliedRevision: applied < 0 ? null : applied, latest: snap });
  }
  ahead.sort((a, b) => b.latest.createdAt - a.latest.createdAt);
  const localDiverged = toRevision(localRevision) > toRevision(lastSyncedLocalRevision ?? 0);
  const local = { deviceId: localDeviceId || null, revision: toRevision(localRevision), lastSyncedRevision: lastSyncedLocalRevision ?? null, diverged: localDiverged };
  if (!ahead.length) return { status: "up_to_date", latestRemote: null, divergingDevices: [], local };
  return { status: localDiverged ? "conflict" : "remote_ahead", latestRemote: ahead[0].latest, divergingDevices: ahead, local };
}

// ------------------------------------------------------------------------------------------------ local sync identity
/** Small non-secret bookkeeping file: { deviceId, jsonRevision, jsonSha, lastPublished, lastAppliedByDevice }. */
export function readSyncState(dataDir) {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(dataDir, SYNC_STATE_FILE), "utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch { return {}; }
}
function writeSyncState(dataDir, st) { writeFileAtomic(path.join(dataDir, SYNC_STATE_FILE), Buffer.from(JSON.stringify(st), "utf8")); }

/**
 * { deviceId, revision } of this data folder: from the SQLite meta table when `db` is open, else a persisted random
 * device id plus a content revision of state.json (bumped whenever its bytes changed since the last publish).
 */
export function localSyncIdentity({ dataDir, db = null } = {}) {
  const dir = assertLocalPath(dataDir, "dataDir");
  if (db) {
    const meta = readMeta(db);
    return { deviceId: String(meta.device_id || "dev_unknown"), revision: toRevision(meta.revision), jsonSha: null };
  }
  const st = readSyncState(dir);
  if (!/^dev_[0-9a-f]{12}$/.test(String(st.deviceId || ""))) {
    st.deviceId = `dev_${crypto.randomBytes(6).toString("hex")}`;
    writeSyncState(dir, st);
  }
  let jsonSha = null;
  try { jsonSha = sha256(fs.readFileSync(path.join(dir, STATE_FILE))); } catch { /* no state yet */ }
  const base = toRevision(st.jsonRevision);
  return { deviceId: st.deviceId, revision: jsonSha && jsonSha !== st.jsonSha ? base + 1 : base, jsonSha };
}

function appliedFromDb(db) {
  const out = {};
  if (!db) return out;
  try { for (const r of db.prepare("SELECT device_id, MAX(revision) AS revision FROM sync_revisions GROUP BY device_id").all()) out[r.device_id] = Number(r.revision); } catch { /* old schema */ }
  return out;
}

/** Server helper: publish with this folder's identity and remember the published revision. */
export async function publishSyncForDataDir({ dataDir, db = null, ...opts } = {}) {
  assertSyncDirSafe(dataDir, opts.syncDir);
  validatePassword(opts.password);
  const id = localSyncIdentity({ dataDir, db });
  const r = await publishSyncSnapshot({ dataDir, ...opts, deviceId: id.deviceId, revision: id.revision });
  const st = readSyncState(dataDir);
  if (!db) { st.jsonRevision = id.revision; st.jsonSha = id.jsonSha; }
  st.lastPublished = { revision: id.revision, filename: r.filename, sha256: r.sha256, at: Date.now() };
  writeSyncState(dataDir, st);
  return r;
}

/** Server helper: list the folder's snapshots and classify them against this device. */
export function syncStatusForDataDir({ dataDir, syncDir, db = null } = {}) {
  assertSyncDirSafe(dataDir, syncDir);
  const snapshots = listSyncSnapshots(syncDir);
  const id = localSyncIdentity({ dataDir, db });
  const st = readSyncState(dataDir);
  const lastAppliedByDevice = { ...(st.lastAppliedByDevice && typeof st.lastAppliedByDevice === "object" ? st.lastAppliedByDevice : {}), ...appliedFromDb(db) };
  const verdict = detectSyncConflicts(snapshots, { localDeviceId: id.deviceId, localRevision: id.revision, lastSyncedLocalRevision: st.lastPublished?.revision ?? null, lastAppliedByDevice });
  return { ok: true, deviceId: id.deviceId, revision: id.revision, snapshots: snapshots.map(({ filePath, ...s }) => s), ...verdict };
}
