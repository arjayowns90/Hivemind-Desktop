// v2.0 Phase 1 Pass 1B: unified encrypted backup (`.hmdbackup`) + immutable snapshot folder sync.
// Contract: docs/V2_PHASE1_SPEC.md §4. Node built-ins only (node:crypto, node:sqlite, node:zlib, node:fs, node:path).
//
// File layout:  "HMDBK1" (6 bytes) | uint32 BE header length | canonical-JSON header (UTF-8) | 16-byte GCM tag | ciphertext
// Ciphertext = AES-256-GCM( gzip( bundle ) ) - v2.4.2 bundle v3 = magic | raw blobs | JSON index | uint32 index length
// (legacy v1 / v2 single-JSON bundles still restore), key = scrypt(password, salt, 32, { N: 16384, r: 8, p: 1 }),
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
import fsp from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { DatabaseSync, backup as sqliteBackup } from "node:sqlite";
import { DB_FILENAME, DB_SCHEMA_VERSION, canonicalJson, openDatabase, readMeta, readFullState, writeFullState, quickCheck, checkpoint, foldCompactedArchivesIntoState } from "./db_store.mjs";
import { V2_MARKER_NAME } from "./db_migrate.mjs";
import { insideWithoutLinks, isUncPath } from "./local_open.mjs";
import { createPasswordVault } from "./password_vault.mjs";
import { hygieneLock, reconcileQuarantineForBackup, enforceBackupRetention, HYGIENE_STATE_FILE, HYGIENE_TRASH_DIR } from "./storage_hygiene.mjs"; // v2.4.3 DAT-03 / DAT-09 / DAT-10
import { MACHINE_LOCAL_FILE } from "./voice_models.mjs"; // v2.4.3 SET-06 machine-local models folder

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
const PASSWORD_MIN = 4; // decrypt / restore: archives made before v2.5.1 may use a password this short
export const EXPORT_PASSWORD_MIN = 12; // v2.5.1: every NEW encrypted file
const PASSWORD_MAX = 1024;
const MAX_PLAIN_BYTES = 2 * 1024 * 1024 * 1024; // gunzip ceiling (2 GiB: DB + 512 MiB attachments + plugins) so a crafted file cannot exhaust memory
const gunzipAsync = promisify(zlib.gunzip);
const gzipAsync = promisify(zlib.gzip);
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

/** v2.5.1: the stricter rule for NEW encrypted exports and sync snapshots. Never used to open an existing archive. */
export function validateExportPassword(password) {
  validatePassword(password);
  if (password.length < EXPORT_PASSWORD_MIN) throw backupErr(`Use a backup password of at least ${EXPORT_PASSWORD_MIN} characters for new backups`);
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
      return { sourceType: "sqlite", dbBytes: await fsp.readFile(tmp), meta };
    } finally { rmDbFiles(tmp); }
  }
  const statePath = path.join(dataDir, STATE_FILE);
  if (fs.existsSync(statePath)) {
    const stateJson = await fsp.readFile(statePath, "utf8");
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

/**
 * v2.2.1 / v2.4.2 (DAT-03): registered persistent user-config stores included in encrypted backups (legacy v1 / v2
 * restores stay valid). `.json` stores are JSON-validated before restore; TEXT_STORES (rules.md) are restored verbatim.
 */
export const BACKUP_STORES = Object.freeze([
  "browser_data.json", "scheduled_tasks.json", "workflows.json", "workflow_runs.json",
  "rules.md", "mcp_servers.json", "adblock.json", "cli_watcher_state.json", "plugins.json",
  "media_store.json", // v2.11.0: Media Studio rows of a JSON-mode profile (SQLite profiles carry them in hivemind.db)
]);
const TEXT_STORES = new Set(["rules.md"]);
/** v2.4.2: installed plugin code (<dataDir>/plugins-v2/**) travels with plugins.json so restored plugins can run. */
export const BACKUP_PLUGIN_DIR = "plugins-v2";
/**
 * v2.4.2: machine-local secrets that are deliberately NEVER exported: paired remote devices (hashed device tokens),
 * the vault / secrets keys and per-machine audit logs. Saved browser logins travel only re-wrapped (includeVault).
 */
export const BACKUP_MACHINE_LOCAL = Object.freeze(["remote_devices.json", "remote_audit.jsonl", "secrets.key", "secrets.bin", "browser_vault.bin", MACHINE_LOCAL_FILE]);
/** v2.5.0 (MOD-02): the model catalog cache (written only by server/model_updater.mjs; rebuilt on the next refresh). */
export const MODELS_CATALOG_CACHE_FILE = "models_catalog_cache.json";
/** v2.5.0 (PLG-02): the native CLI plugin snapshot cache (written only by server/cli_plugins.mjs; re-probed on demand). */
export const CLI_PLUGINS_CACHE_FILE = "cli_plugins_cache.json";
/**
 * v2.4.3 (DAT-03 / DAT-10): disposable per-machine hygiene data that is never exported nor restored: the 30-day
 * quarantine folder and the hygiene ledger / config. v2.5.0: plus the model catalog cache (per-machine CLI evidence)
 * and the CLI plugin snapshot cache.
 */
export const BACKUP_DISPOSABLE = Object.freeze([HYGIENE_TRASH_DIR, HYGIENE_STATE_FILE, MODELS_CATALOG_CACHE_FILE, CLI_PLUGINS_CACHE_FILE]);
/**
 * v2.6.0 (DAT-03): disposable per-machine folders of the Studio (in-place undo copies, Honey Climb screen captures).
 * They can hold gigabytes and only make sense next to this PC's project folders, so they never travel either; after a
 * restore, reconcileOrphanedSnapshots() (server/studio_store.mjs) disables Undo for jobs whose copies are missing.
 */
export const BACKUP_DISPOSABLE_STUDIO = Object.freeze(["studio-snapshots", "honey-climb-captures", "proof-captures"]);
/**
 * v2.11.0 (MED-06): Media Studio files that stay on this PC. Finished renders are NOT disposable: they are never deleted
 * by the app, they are only too large for a portable backup, so every export reports their count, size and folder.
 */
export const BACKUP_MEDIA_RENDERS = Object.freeze(["media-library/*/renders", "media-staging"]);
const NEVER_EXPORTED = new Set([...BACKUP_MACHINE_LOCAL, ...BACKUP_DISPOSABLE, ...BACKUP_DISPOSABLE_STUDIO, ...BACKUP_MEDIA_RENDERS]);
export const BACKUP_MEDIA_DIR = "media-library";
/** v2.11.0: own ceiling for reference pictures and frames, so they can never push chat attachments out of a backup. */
export const BACKUP_MEDIA_MAX_BYTES = 256 * 1024 * 1024;
/**
 * v2.4.2 (H1): generous safe ceiling for managed attachments (512 MiB). Real profiles (hundreds of files, 100+ MB)
 * back up completely; only when a ceiling is genuinely hit are the NEWEST files kept first, and every file left out is
 * reported in `skippedAttachments` (never a silent success). Callers may pass a smaller `maxAttachmentBytes`.
 */
export const BACKUP_ATT_MAX_BYTES = 512 * 1024 * 1024;
export const BUNDLE_MANIFEST_VERSION = 3;
/** v3 plaintext: magic | raw blobs (db / state, attachments, plugin files) | JSON index | uint32 BE JSON length. */
const BUNDLE3_MAGIC = Buffer.from("HMDBUNDLE3\n", "ascii");
const SAFE_ATT_NAME = /^[\w.-]{1,120}$/;
const PLUGIN_MAX_FILES = 5000;
const DECRYPT_SLICE = 8 * 1024 * 1024;

const attachmentCap = (v) => { const n = Math.floor(Number(v)); return Number.isFinite(n) && n > 0 ? Math.min(n, BACKUP_ATT_MAX_BYTES) : BACKUP_ATT_MAX_BYTES; };

/** Relative plugin path (forward slashes) when it is safe to write under plugins-v2, else null. */
export function safePluginRelPath(rel) {
  if (typeof rel !== "string" || !rel || rel.length > 260 || /[\u0000-\u001f:*?"<>|]/.test(rel) || /^[\\/]/.test(rel)) return null;
  const segs = rel.split(/[\\/]+/);
  if (segs.some((s) => !s || s === "." || s === "..")) return null;
  return segs.join("/");
}

/** "<projectId>/refs/<file>" when it is safe to write under media-library, else null (renders are never accepted). */
export function safeMediaRelPath(rel) {
  const p = safePluginRelPath(rel);
  return p && /^[\w-]{1,80}\/refs\/[\w-]{1,80}\.[a-z0-9]{2,5}$/.test(p) ? p : null;
}

/** Reference files (newest first under their own ceiling) plus an honest count of the renders that stay here. */
async function collectMediaFiles(dir, { maxBytes = BACKUP_MEDIA_MAX_BYTES } = {}) {
  const root = path.join(dir, BACKUP_MEDIA_DIR);
  const found = []; const skippedMediaFiles = []; const excludedRenders = { count: 0, bytes: 0, folder: root };
  const skip = (name, reason, size) => skippedMediaFiles.push({ name: String(name).slice(0, 200), ...(size === undefined ? {} : { size }), reason });
  /** The entries of one folder. A folder that is really somewhere else, or cannot be read, is reported and never followed. */
  const names = async (d, label) => {
    try { await fsp.lstat(d); } catch (e) { if (e?.code !== "ENOENT") skip(label, String(e?.code || "read_error")); return []; }
    if (!insideWithoutLinks(dir, d)) { skip(label, "link"); return []; }
    try { return await fsp.readdir(d, { withFileTypes: true }); } catch (e) { skip(label, String(e?.code || "read_error")); return []; }
  };
  for (const p of await names(root, BACKUP_MEDIA_DIR)) {
    if (p.isSymbolicLink()) { skip(p.name, "link"); continue; }
    if (!p.isDirectory()) continue;
    for (const f of await names(path.join(root, p.name, "refs"), `${p.name}/refs`)) {
      const rel = `${p.name}/refs/${f.name}`;
      if (f.isSymbolicLink()) { skip(rel, "link"); continue; }
      if (!f.isFile()) { skip(rel, "not_a_file"); continue; }
      if (!safeMediaRelPath(rel)) { skip(rel, "unsafe_name"); continue; }
      const fp = path.join(root, p.name, "refs", f.name);
      try { const st = await fsp.lstat(fp); found.push({ rel, fp, size: st.size, mtimeMs: st.mtimeMs }); } catch (e) { skip(rel, String(e?.code || "read_error")); }
    }
    for (const f of await names(path.join(root, p.name, "renders"), `${p.name}/renders`)) {
      if (!f.isFile()) continue;
      try { excludedRenders.bytes += (await fsp.lstat(path.join(root, p.name, "renders", f.name))).size; excludedRenders.count++; } catch { /* gone meanwhile */ }
    }
  }
  const mediaFiles = []; let used = 0;
  for (const f of found.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.rel < b.rel ? -1 : 1))) {
    if (used + f.size > maxBytes) { skip(f.rel, "exceeds_backup_cap", f.size); continue; }
    used += f.size; mediaFiles.push(f);
  }
  return { mediaFiles, skippedMediaFiles, excludedRenders };
}

async function listPluginFiles(dir) {
  const root = path.join(dir, BACKUP_PLUGIN_DIR);
  const out = [];
  const walk = async (abs, rel) => {
    let ents = [];
    try { ents = await fsp.readdir(abs, { withFileTypes: true }); } catch { return; }
    ents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of ents) {
      if (out.length >= PLUGIN_MAX_FILES) return;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isSymbolicLink() || !safePluginRelPath(r)) continue;
      if (e.isDirectory()) await walk(path.join(abs, e.name), r);
      else if (e.isFile()) out.push({ rel: r, fp: path.join(abs, e.name) });
    }
  };
  await walk(root, "");
  return out;
}

/**
 * Collect every registered store, the managed attachments (under the ceiling) and the plugins-v2 files. Files are only
 * stat'ed here; their bytes are streamed one at a time by encodeBundle3(), so nothing is base64-inflated in memory.
 */
async function collectBackupExtras(dir, { maxAttachmentBytes = BACKUP_ATT_MAX_BYTES, maxMediaBytes = BACKUP_MEDIA_MAX_BYTES } = {}) {
  const cap = attachmentCap(maxAttachmentBytes);
  const stores = {};
  for (const name of BACKUP_STORES) {
    if (NEVER_EXPORTED.has(name)) continue; // machine-local config + hygiene ledger / trash never travel
    const p = path.join(dir, name);
    try { if ((await fsp.stat(p)).isFile()) stores[name] = await fsp.readFile(p, "utf8"); } catch { /* not created yet */ }
  }
  const candidates = [];
  const skippedAttachments = [];
  const attDir = path.join(dir, "attachments");
  let names = [];
  try { names = (await fsp.readdir(attDir)).sort(); } catch { names = []; }
  for (const f of names) {
    const fp = path.join(attDir, f);
    try {
      const st = await fsp.lstat(fp);
      if (!st.isFile()) continue;
      if (!SAFE_ATT_NAME.test(f)) { skippedAttachments.push({ name: f.slice(0, 160), size: st.size, reason: "unsafe_name" }); continue; }
      candidates.push({ name: f, fp, size: st.size, mtimeMs: st.mtimeMs });
    } catch (e) { skippedAttachments.push({ name: f.slice(0, 160), reason: String(e?.code || "read_error") }); }
  }
  let attachments = candidates;
  if (candidates.reduce((s, c) => s + c.size, 0) > cap) {
    // only when the ceiling is genuinely hit: newest first, every file left out is reported
    attachments = [];
    let used = 0;
    for (const c of [...candidates].sort((a, b) => b.mtimeMs - a.mtimeMs || (a.name < b.name ? -1 : 1))) {
      if (used + c.size > cap) { skippedAttachments.push({ name: c.name, size: c.size, reason: "exceeds_backup_cap" }); continue; }
      used += c.size;
      attachments.push(c);
    }
    attachments.sort((a, b) => (a.name < b.name ? -1 : 1));
  }
  return { stores, attachments, pluginFiles: await listPluginFiles(dir), skippedAttachments, cap, ...(await collectMediaFiles(dir, { maxBytes: maxMediaBytes })) };
}

/**
 * v2.4.2: stream the v3 bundle plaintext. Every blob is read once (async), hashed (SHA-256) and yielded; the JSON index
 * (offsets, sizes, hashes, stores, vault, skipped list) goes LAST, so nothing is held twice and nothing is base64'd.
 * `parts` entries carry either `fp` (read from disk) or `data` (already in memory, e.g. a staged restore).
 */
async function* encodeBundle3({ sourceType, dbBytes = null, stateJson = null, vault = null, meta = {}, extras }, onIndex = () => {}) {
  yield BUNDLE3_MAGIC;
  let off = 0;
  const ref = (buf) => { const r = { off, len: buf.length, sha256: sha256(buf) }; off += buf.length; return r; };
  const skippedAttachments = [...(extras.skippedAttachments || [])];
  const skippedMediaFiles = [...(extras.skippedMediaFiles || [])];
  const index = {
    format: "hmd-bundle", manifestVersion: BUNDLE_MANIFEST_VERSION, sourceType, vault, meta: { ...meta, manifestVersion: BUNDLE_MANIFEST_VERSION },
    extras: { manifestVersion: BUNDLE_MANIFEST_VERSION, stores: extras.stores || {}, attachments: [], pluginFiles: [], skippedAttachments, mediaFiles: [], skippedMediaFiles },
  };
  if (sourceType === "sqlite") { index.db = ref(dbBytes); yield dbBytes; } else { const b = Buffer.from(String(stateJson), "utf8"); index.state = ref(b); yield b; }
  for (const a of extras.attachments || []) {
    let buf;
    try { buf = a.data ?? await fsp.readFile(a.fp); } catch (e) { skippedAttachments.push({ name: a.name, size: a.size, reason: String(e?.code || "read_error") }); continue; }
    index.extras.attachments.push({ name: a.name, ...ref(buf) });
    yield buf;
  }
  for (const p of extras.pluginFiles || []) {
    let buf;
    try { buf = p.data ?? await fsp.readFile(p.fp); } catch { continue; }
    index.extras.pluginFiles.push({ path: p.rel ?? p.path, ...ref(buf) });
    yield buf;
  }
  for (const f of extras.mediaFiles || []) { // v2.11.0 (MED-06): Media Studio references
    let buf;
    try { buf = f.data ?? await fsp.readFile(f.fp); } catch (e) { skippedMediaFiles.push({ name: f.rel, size: f.size, reason: String(e?.code || "read_error") }); continue; }
    index.extras.mediaFiles.push({ path: f.rel, ...ref(buf) });
    yield buf;
  }
  const jb = Buffer.from(JSON.stringify(index), "utf8");
  const len = Buffer.alloc(4); len.writeUInt32BE(jb.length);
  onIndex(index);
  yield jb;
  yield len;
}

/** Decode a decrypted + gunzipped plaintext: v3 framing (verified SHA-256 per blob) or a legacy v1 / v2 JSON bundle. */
export function decodeBundle(plain) {
  if (plain.length >= BUNDLE3_MAGIC.length + 4 && plain.subarray(0, BUNDLE3_MAGIC.length).equals(BUNDLE3_MAGIC)) {
    const jlen = plain.readUInt32BE(plain.length - 4);
    const jStart = plain.length - 4 - jlen;
    if (jStart < BUNDLE3_MAGIC.length) throw new Error("bad bundle index");
    const j = JSON.parse(plain.subarray(jStart, plain.length - 4).toString("utf8"));
    const base = BUNDLE3_MAGIC.length;
    const blob = (r) => {
      const o = Number(r?.off); const l = Number(r?.len);
      if (!Number.isSafeInteger(o) || !Number.isSafeInteger(l) || o < 0 || l < 0 || base + o + l > jStart) throw new Error("bad bundle blob");
      const data = plain.subarray(base + o, base + o + l);
      return { data, verified: sha256(data) === r.sha256 };
    };
    const out = { sourceType: j.sourceType, vault: j.vault ?? null, meta: j.meta || {}, manifestVersion: BUNDLE_MANIFEST_VERSION };
    if (j.sourceType === "sqlite") { const d = blob(j.db); if (!d.verified) throw new Error("database checksum mismatch"); out.dbBytes = d.data; }
    else if (j.sourceType === "json") { const s = blob(j.state); if (!s.verified) throw new Error("state checksum mismatch"); out.stateJson = s.data.toString("utf8"); }
    const ex = j.extras && typeof j.extras === "object" ? j.extras : {};
    out.extras = {
      manifestVersion: BUNDLE_MANIFEST_VERSION,
      stores: ex.stores && typeof ex.stores === "object" ? ex.stores : {},
      attachments: (Array.isArray(ex.attachments) ? ex.attachments : []).map((a) => ({ name: a?.name, sha256: a?.sha256, ...blob(a) })),
      pluginFiles: (Array.isArray(ex.pluginFiles) ? ex.pluginFiles : []).map((p) => ({ path: p?.path, sha256: p?.sha256, ...blob(p) })),
      skippedAttachments: Array.isArray(ex.skippedAttachments) ? ex.skippedAttachments : [],
      mediaFiles: (Array.isArray(ex.mediaFiles) ? ex.mediaFiles : []).map((f) => ({ path: f?.path, sha256: f?.sha256, ...blob(f) })),
      skippedMediaFiles: Array.isArray(ex.skippedMediaFiles) ? ex.skippedMediaFiles : [],
    };
    return out;
  }
  const b = JSON.parse(plain.toString("utf8")); // legacy v1 / v2 single-JSON bundle
  if (!b || typeof b !== "object" || Array.isArray(b)) throw new Error("bundle is not an object");
  const out = { ...b };
  if (typeof b.dbBase64 === "string") { out.dbBytes = Buffer.from(b.dbBase64, "base64"); delete out.dbBase64; }
  if (b.extras && typeof b.extras === "object") {
    out.extras = {
      ...b.extras,
      attachments: (Array.isArray(b.extras.attachments) ? b.extras.attachments : []).filter((a) => a && typeof a.base64 === "string").map((a) => ({ name: a.name, data: Buffer.from(a.base64, "base64"), verified: null })),
      pluginFiles: [], mediaFiles: [],
    };
  }
  return out;
}

function restoreBackupExtras(dir, extras, { backupExisting = true, stamp = Date.now() } = {}) {
  const empty = { restoredStores: [], restoredAttachments: 0, verifiedAttachments: 0, restoredPluginFiles: 0, restoredMediaFiles: 0, extraErrors: [] };
  if (!extras || typeof extras !== "object") return empty;
  const restoredStores = [];
  const extraErrors = [];
  // Pre-validate all JSON stores before touching disk (TEXT_STORES such as rules.md are plain text)
  const validStores = [];
  if (extras.stores && typeof extras.stores === "object") {
    for (const name of BACKUP_STORES) {
      if (NEVER_EXPORTED.has(name) || typeof extras.stores[name] !== "string") continue; // never overwrite this PC's machine-local files

      if (TEXT_STORES.has(name)) { validStores.push([name, extras.stores[name]]); continue; }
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
  let verifiedAttachments = 0;
  if (Array.isArray(extras.attachments) && extras.attachments.length) {
    const attDir = path.join(dir, "attachments");
    fs.mkdirSync(attDir, { recursive: true });
    for (const a of extras.attachments) {
      if (!a || typeof a.name !== "string" || !SAFE_ATT_NAME.test(a.name) || !Buffer.isBuffer(a.data)) continue;
      if (a.verified === false) { extraErrors.push({ target: `attachments/${a.name}`, error: "checksum mismatch (not restored)" }); continue; }
      try {
        writeFileAtomic(path.join(attDir, a.name), a.data);
        restoredAttachments++;
        if (a.verified === true) verifiedAttachments++;
      } catch (e) {
        extraErrors.push({ target: `attachments/${a.name}`, error: String(e?.message || e) });
      }
    }
  }
  let restoredPluginFiles = 0;
  if (Array.isArray(extras.pluginFiles) && extras.pluginFiles.length) {
    const root = path.resolve(dir, BACKUP_PLUGIN_DIR);
    for (const p of extras.pluginFiles) {
      const rel = safePluginRelPath(p?.path);
      const dest = rel ? path.resolve(root, ...rel.split("/")) : null;
      if (!dest || !dest.startsWith(root + path.sep) || !Buffer.isBuffer(p.data)) { extraErrors.push({ target: `${BACKUP_PLUGIN_DIR}/${String(p?.path || "").slice(0, 120)}`, error: "unsafe plugin path (not restored)" }); continue; }
      if (p.verified === false) { extraErrors.push({ target: `${BACKUP_PLUGIN_DIR}/${rel}`, error: "checksum mismatch (not restored)" }); continue; }
      try { writeFileAtomic(dest, p.data); restoredPluginFiles++; } catch (e) { extraErrors.push({ target: `${BACKUP_PLUGIN_DIR}/${rel}`, error: String(e?.message || e) }); }
    }
  }
  let restoredMediaFiles = 0;
  if (Array.isArray(extras.mediaFiles) && extras.mediaFiles.length) {
    const root = path.resolve(dir, BACKUP_MEDIA_DIR);
    for (const f of extras.mediaFiles) {
      const rel = safeMediaRelPath(f?.path);
      const dest = rel ? path.resolve(root, ...rel.split("/")) : null;
      if (!dest || !dest.startsWith(root + path.sep) || !Buffer.isBuffer(f.data)) { extraErrors.push({ target: `${BACKUP_MEDIA_DIR}/${String(f?.path || "").slice(0, 120)}`, error: "unsafe media path (not restored)" }); continue; }
      if (!insideWithoutLinks(dir, dest)) { extraErrors.push({ target: `${BACKUP_MEDIA_DIR}/${rel}`, error: "the folder is a link to another place (not restored)" }); continue; }
      if (f.verified === false) { extraErrors.push({ target: `${BACKUP_MEDIA_DIR}/${rel}`, error: "checksum mismatch (not restored)" }); continue; }
      try { writeFileAtomic(dest, f.data); restoredMediaFiles++; } catch (e) { extraErrors.push({ target: `${BACKUP_MEDIA_DIR}/${rel}`, error: String(e?.message || e) }); }
    }
  }
  return { restoredStores, restoredAttachments, verifiedAttachments, restoredPluginFiles, restoredMediaFiles, extraErrors };
}

async function hashFile(fp) {
  const h = crypto.createHash("sha256");
  let bytes = 0;
  for await (const c of fs.createReadStream(fp)) { h.update(c); bytes += c.length; }
  return { bytes, sha256: h.digest("hex") };
}

/**
 * v2.4.2 (H1): build + encrypt + write the container WITHOUT blocking the event loop: the v3 bundle is streamed through
 * zlib.createGzip() and the AES-256-GCM cipher into a 0o600 tmp file (the GCM tag slot is filled in after final()),
 * fsync'd, then renamed. `outPathFor(header)` picks the final name (sync snapshots need the header first).
 * Returns { header, outPath, bytes, sha256, report } where report lists included / skipped attachments.
 */
async function writeEncryptedBackup({ dataDir, password, includeVault = true, deviceId, revision, appVersion, dbWorkerClient, vaultExport, maxAttachmentBytes, maxMediaBytes, now = Date.now } = {}, outPathFor) {
  validateExportPassword(password);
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
  const extras = await collectBackupExtras(dir, { maxAttachmentBytes, maxMediaBytes });
  const outPath = outPathFor(header);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const tmp = `${outPath}.${process.pid}.${rand()}.tmp`;
  const key = await deriveKey(password, Buffer.from(header.salt, "base64"));
  let index = null;
  let fh = null;
  try {
    fh = await fsp.open(tmp, "wx", 0o600);
    const len = Buffer.alloc(4); len.writeUInt32BE(headerBytes.length);
    const prefix = Buffer.concat([MAGIC_BUF, len, headerBytes]);
    await fh.write(prefix, 0, prefix.length, 0);
    const tagPos = prefix.length;
    await fh.write(Buffer.alloc(TAG_LEN), 0, TAG_LEN, tagPos);
    let pos = tagPos + TAG_LEN;
    const cipher = crypto.createCipheriv("aes-256-gcm", key, Buffer.from(header.iv, "base64"), { authTagLength: TAG_LEN });
    cipher.setAAD(headerBytes);
    const bundle = { sourceType: src.sourceType, dbBytes: src.dbBytes, stateJson: src.stateJson, vault, extras, meta: { createdAt, deviceId: header.deviceId, revision: header.revision } };
    await pipeline(Readable.from(encodeBundle3(bundle, (i) => { index = i; })), zlib.createGzip(), cipher, async (source) => {
      for await (const c of source) { await fh.write(c, 0, c.length, pos); pos += c.length; }
    });
    await fh.write(cipher.getAuthTag(), 0, TAG_LEN, tagPos);
    await fh.sync();
    await fh.close(); fh = null;
    renameWithRetry(tmp, outPath);
  } catch (e) {
    if (fh) { try { await fh.close(); } catch { /* ignore */ } }
    rmQuiet(tmp);
    throw e;
  } finally { key.fill(0); }
  const { bytes, sha256: digest } = await hashFile(outPath);
  const ex = index?.extras || { attachments: [], pluginFiles: [], skippedAttachments: [], stores: {} };
  const report = {
    includedAttachments: ex.attachments.length,
    includedAttachmentBytes: ex.attachments.reduce((s, a) => s + a.len, 0),
    skippedAttachments: ex.skippedAttachments,
    skippedAttachmentCount: ex.skippedAttachments.length,
    attachmentCapBytes: extras.cap,
    includedStores: Object.keys(ex.stores),
    includedPluginFiles: ex.pluginFiles.length,
    includedMediaFiles: (ex.mediaFiles || []).length,
    includedMediaBytes: (ex.mediaFiles || []).reduce((s, f) => s + f.len, 0),
    skippedMediaFiles: ex.skippedMediaFiles || [],
    mediaCapBytes: maxMediaBytes ?? BACKUP_MEDIA_MAX_BYTES,
    excludedRenders: extras.excludedRenders || { count: 0, bytes: 0, folder: null }, // never silent: these stay on this PC
    machineLocalNotExported: [...BACKUP_MACHINE_LOCAL],
  };
  return { header, outPath, bytes, sha256: digest, report };
}

/**
 * Create an encrypted `.hmdbackup` of the data folder (hivemind.db via the online backup API, else state.json), with
 * the saved browser logins re-wrapped inside unless includeVault is false. Atomic, streamed write (0o600).
 */
export async function createEncryptedBackup(opts = {}) {
  const out = assertLocalPath(opts.outPath, "outPath");
  if (path.extname(out).toLowerCase() !== BACKUP_EXT) throw backupErr(`Backup file name must end with ${BACKUP_EXT}`);
  validateExportPassword(opts.password);
  // v2.4.3 (DAT-03 / DAT-10): never overlaps a storage cleanup; still-referenced quarantined attachments go back first
  return hygieneLock.run("backup-export", async () => {
    const rec = await reconcileQuarantineForBackup(assertLocalPath(opts.dataDir, "dataDir"), { collectRefs: opts.collectAttachmentRefs });
    const r = await writeEncryptedBackup(opts, () => out);
    return { ok: true, outPath: out, bytes: r.bytes, sha256: r.sha256, header: publicHeader(r.header), ...r.report, reconciledAttachments: rec.restored };
  });
}

/**
 * v2.4.5: immutable-snapshot digest cache for listings. Keyed by the resolved path; an entry is reused only while the
 * file's nanosecond BigInt fingerprint (dev, ino, size, mtimeNs, ctimeNs) is unchanged AND it is younger than
 * DIGEST_CACHE_TTL_MS (bounded revalidation), so listSyncSnapshots() never re-reads / re-hashes an unchanged archive on
 * every status poll. Only VERIFIED valid results are cached (an invalid / unreadable file is re-checked every time).
 * Explicit inspect (no `useCache`), decrypt and restore ALWAYS read + hash the full file independently. In-memory only,
 * bounded and scan-resistant: hits refresh their LRU position, and a full cache only admits a new entry by evicting an
 * EXPIRED one, so listing more than DIGEST_CACHE_MAX files never evicts every next entry (no thrashing).
 */
export const DIGEST_CACHE_MAX = 512;
export const DIGEST_CACHE_TTL_MS = 30_000;
const digestCache = new Map();
const statFingerprint = (st) => `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
const statBig = (fp) => { try { return fs.statSync(fp, { bigint: true }); } catch { return null; } };
const digestFresh = (entry, now) => now >= entry.at && now - entry.at < DIGEST_CACHE_TTL_MS;
/** Drop every cached backup digest (tests; a restore never relies on it). */
export function clearBackupDigestCache() { digestCache.clear(); }
/** { size, max, ttlMs } of the listing digest cache (tests / diagnostics). */
export function backupDigestCacheStats() { return { size: digestCache.size, max: DIGEST_CACHE_MAX, ttlMs: DIGEST_CACHE_TTL_MS }; }
/** Store one verified entry; a full cache evicts its least-recently-used EXPIRED entry, else keeps what it has. */
function admitDigest(key, entry, now) {
  digestCache.delete(key);
  if (digestCache.size >= DIGEST_CACHE_MAX) {
    let victim;
    for (const [k, v] of digestCache) if (!digestFresh(v, now)) { victim = k; break; }
    if (victim === undefined) return false; // scan resistance: never evict a live entry for a new miss
    digestCache.delete(victim);
  }
  digestCache.set(key, entry);
  return true;
}

/**
 * Read the magic + header (never decrypts) and the file's SHA-256. Throws on a bad / UNC path; { valid: false } on bad
 * content. `{ useCache: true }` (listings only) reuses the digest of an unchanged file instead of re-reading it;
 * `now` (ms) is injectable for the revalidation TTL.
 */
export function inspectEncryptedBackup(filePath, { useCache = false, now = Date.now() } = {}) {
  const fp = assertLocalPath(filePath, "filePath");
  const key = path.resolve(fp);
  const before = useCache ? statBig(fp) : null;
  const fpr = before ? statFingerprint(before) : null;
  if (fpr) {
    const hit = digestCache.get(key);
    if (hit && hit.fpr === fpr && digestFresh(hit, now)) { digestCache.delete(key); digestCache.set(key, hit); return structuredClone(hit.result); }
  }
  let buf;
  try { buf = fs.readFileSync(fp); } catch { if (useCache) digestCache.delete(key); return { valid: false, error: "Backup file not found or unreadable" }; }
  let result;
  try {
    const { header } = parseContainer(buf);
    result = { valid: true, header: publicHeader(header), bytes: buf.length, sha256: sha256(buf) };
  } catch (e) {
    result = { valid: false, error: String(e?.message || e) };
  }
  if (!useCache) return result;
  // cache only a VALID result whose file did not change while it was read (same BigInt fingerprint before and after)
  const after = statBig(fp);
  const stable = Boolean(fpr) && result.valid && after != null && statFingerprint(after) === fpr && before.size === BigInt(result.bytes);
  if (stable) admitDigest(key, { fpr, at: now, result: structuredClone(result) }, now);
  else digestCache.delete(key);
  return result;
}

/** Decrypt + verify + gunzip + parse. Throws WRONG_PASSWORD_ERROR on a bad password or any tampered byte. */
export async function decryptBackupFile({ filePath, password } = {}) {
  const fp = assertLocalPath(filePath, "filePath");
  validatePassword(password);
  let buf;
  try { buf = await fsp.readFile(fp); } catch { throw backupErr("Backup file not found or unreadable", 404); }
  const { header, headerBytes, tag, ciphertext } = parseContainer(buf);
  const key = await deriveKey(password, Buffer.from(header.salt, "base64"));
  let gz;
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(header.iv, "base64"), { authTagLength: TAG_LEN });
    decipher.setAAD(headerBytes);
    decipher.setAuthTag(tag);
    // v2.4.2: decrypt in slices, yielding between them, so a large backup never stalls the event loop
    const parts = [];
    for (let o = 0; o < ciphertext.length; o += DECRYPT_SLICE) {
      parts.push(decipher.update(ciphertext.subarray(o, o + DECRYPT_SLICE)));
      if (o + DECRYPT_SLICE < ciphertext.length) await new Promise((r) => setImmediate(r));
    }
    parts.push(decipher.final());
    gz = Buffer.concat(parts);
  } catch {
    throw backupErr(WRONG_PASSWORD_ERROR, 400, "EBADPASSWORD");
  } finally { key.fill(0); }
  let bundle;
  try {
    bundle = decodeBundle(await gunzipAsync(gz, { maxOutputLength: MAX_PLAIN_BYTES }));
  } catch { throw backupErr(`${WRONG_PASSWORD_ERROR} (payload unreadable)`, 400, "EBADBACKUP"); }
  validateBundle(bundle, header);
  return { header, bundle, bytes: buf.length, sha256: sha256(buf) };
}

function validateBundle(bundle, header = null) {
  if (!bundle || (header && bundle.sourceType !== header.sourceType)) throw backupErr(`${WRONG_PASSWORD_ERROR} (payload does not match header)`, 400, "EBADBACKUP");
  if (bundle.sourceType === "sqlite" && !Buffer.isBuffer(bundle.dbBytes)) throw backupErr(`${WRONG_PASSWORD_ERROR} (database missing)`, 400, "EBADBACKUP");
  if (bundle.sourceType === "json" && typeof bundle.stateJson !== "string") throw backupErr(`${WRONG_PASSWORD_ERROR} (state missing)`, 400, "EBADBACKUP");
  if (bundle.vault !== null && bundle.vault !== undefined && !Array.isArray(bundle.vault)) throw backupErr(`${WRONG_PASSWORD_ERROR} (bad vault)`, 400, "EBADBACKUP");
  return bundle;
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
    fs.writeFileSync(tmpPath, bundle.dbBytes, { mode: 0o600 });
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
        try { stateText = JSON.stringify(foldCompactedArchivesIntoState(db, readFullState(db))); } finally { db.close(); } // DAT-01: archives stay with their threads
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
  const applied = await hygieneLock.run("restore", () => applyRestorePayload({ dataDir, bundle, backupExisting, targetStorage, now }));
  void enforceBackupRetention(dataDir, { now }); // v2.4.3 DAT-09 writer-side cap for the new pre-restore copy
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
export async function stageEncryptedRestore(opts = {}) {
  return hygieneLock.run("restore", () => stageEncryptedRestoreUnlocked(opts)); // v2.4.3: never overlaps a cleanup
}
async function stageEncryptedRestoreUnlocked({ filePath, password, dataDir, vaultImport, now = Date.now } = {}) {
  const dir = assertLocalPath(dataDir, "dataDir");
  const { header, bundle } = await decryptBackupFile({ filePath, password });
  const stageDir = path.join(dir, RESTORE_STAGE_DIR);
  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(stageDir, { recursive: true });
  const { vault, ...data } = bundle;
  // v2.4.2: the staged payload is the same v3 framing (no vault), gzipped asynchronously
  const ex = data.extras && typeof data.extras === "object" ? data.extras : {};
  const chunks = [];
  // Every reference picture that will not come back is named: left out of the backup itself, damaged, or with an unsafe name
  const badMedia = (ex.mediaFiles || []).filter((f) => f.verified === false || !safeMediaRelPath(f.path)).map((f) => ({ name: String(f.path || "").slice(0, 200), reason: f.verified === false ? "checksum_mismatch" : "unsafe_name" }));
  const skippedMediaFiles = [...(ex.skippedMediaFiles || []), ...badMedia];
  for await (const c of encodeBundle3({ ...data, vault: null, extras: { stores: ex.stores || {}, skippedAttachments: ex.skippedAttachments || [], attachments: (ex.attachments || []).filter((a) => a.verified !== false), pluginFiles: (ex.pluginFiles || []).filter((p) => p.verified !== false).map((p) => ({ rel: p.path, data: p.data })), mediaFiles: (ex.mediaFiles || []).filter((f) => f.verified !== false && safeMediaRelPath(f.path)).map((f) => ({ rel: f.path, data: f.data })), skippedMediaFiles } })) chunks.push(c);
  writeFileAtomic(path.join(stageDir, "payload.json.gz"), await gzipAsync(Buffer.concat(chunks)));
  writeFileAtomic(path.join(stageDir, "restore.json"), Buffer.from(JSON.stringify({ stagedAt: Number(now()), sourceType: bundle.sourceType, header: publicHeader(header) }), "utf8"));
  const restoredVaultCount = await importVault({ vault }, vaultImport);
  return { ok: true, staged: true, restartRequired: true, sourceType: bundle.sourceType, restoredVaultCount, skippedMediaFiles, header: publicHeader(header) };
}

/** Startup hook (before the state store opens): apply a staged restore. Never throws; a failed stage is set aside. */
export async function applyStagedRestore(dataDir, { now = Date.now } = {}) {
  const stageDir = path.join(String(dataDir || ""), RESTORE_STAGE_DIR);
  const payload = path.join(stageDir, "payload.json.gz");
  if (!dataDir || !fs.existsSync(payload)) return null;
  try {
    const bundle = validateBundle(decodeBundle(await gunzipAsync(await fsp.readFile(payload), { maxOutputLength: MAX_PLAIN_BYTES })));
    const r = await hygieneLock.run("restore", () => applyRestorePayload({ dataDir, bundle: { ...bundle, vault: null }, backupExisting: true, now }));
    fs.rmSync(stageDir, { recursive: true, force: true });
    void enforceBackupRetention(dataDir, { now }); // v2.4.3 DAT-09 writer-side cap for the new pre-restore copy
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
  validateExportPassword(password);
  let st;
  try { st = fs.statSync(s); } catch { throw backupErr("Sync folder does not exist", 404); }
  if (!st.isDirectory()) throw backupErr("Sync folder is not a folder");
  let filename;
  const { collectAttachmentRefs, ...restOpts } = rest;
  const { header, outPath: filePath, bytes, sha256: digest, report } = await hygieneLock.run("backup-export", async () => {
    await reconcileQuarantineForBackup(assertLocalPath(dataDir, "dataDir"), { collectRefs: collectAttachmentRefs }); // v2.4.3 DAT-03
    return writeEncryptedBackup({ dataDir, password, includeVault, deviceId, revision, now, ...restOpts }, (h) => {
    const safeId = safeDeviceId(h.deviceId);
    const rev = String(h.revision).padStart(6, "0");
    let ts = Number(now());
    for (;;) { // immutable: never overwrite an existing snapshot
      filename = `hmd-sync-${safeId}-r${rev}-${ts}${BACKUP_EXT}`;
      if (!fs.existsSync(path.join(s, filename))) break;
      ts++;
    }
    return path.join(s, filename);
    });
  });
  const safeId = safeDeviceId(header.deviceId);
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
  return { ok: true, filename, filePath, deviceId: header.deviceId, revision: header.revision, bytes, sha256: digest, pruned, ...report };
}

/** v2.4.5: true when a candidate snapshot is a symlink / reparse point, not a regular file, or resolves outside `root`. */
function snapshotEscapes(filePath, root) {
  const lst = fs.lstatSync(filePath);
  if (lst.isSymbolicLink() || !lst.isFile()) return true;
  const real = canonicalDir(fs.realpathSync.native(filePath));
  return real === root || !isInside(real, root);
}

/** Every valid `hmd-sync-*.hmdbackup` in the folder (header only, never decrypted), newest first. */
export function listSyncSnapshots(syncDir) {
  const s = assertLocalPath(syncDir, "syncDir");
  let names = [];
  try { names = fs.readdirSync(s); } catch { return []; }
  const out = [];
  let root = null;
  for (const filename of names) {
    const m = SYNC_FILE_RE.exec(filename);
    if (!m) continue;
    const filePath = path.join(s, filename);
    let r;
    try {
      // v2.4.5: never follow a symlink / reparse point, and the canonical file must stay inside the canonical sync folder
      if (snapshotEscapes(filePath, root ??= canonicalDir(fs.realpathSync.native(s)))) continue;
      r = inspectEncryptedBackup(filePath, { useCache: true });
    } catch { continue; }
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
  validateExportPassword(opts.password);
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
