// v2.6.0 Studio in-place safety net: copy a department's own files before a bee may touch them, show exactly what
// changed afterwards, and put back only the files the user picked.
//
// Made for projects where a second checkout is not practical (large Unreal projects, no version control at all):
//  - Plain file copies in <dataDir>/studio-snapshots/<projectHash>/, outside the project. No version-control command is
//    ever run, so the user's branches, index and uncommitted work are never touched.
//  - No complete snapshot, no launch: any unreadable, changing or locked file, or a blown budget, refuses (ok: false).
//  - A file is replaced only when its live SHA-256 still equals what the user reviewed. A mismatch is a conflict and the
//    file is left alone. The current version is copied to rejected/ first.
//  - Replacing is temp file (same folder) + rename, with every step in an append-only journal, so an interrupted restore
//    is reported as partial and never continues by itself.
//
// Layout: <projectHash>/blobs/<sha256>  manifests/<snapshotId>.json  rejected/<restoreId>/<path>  journals/<restoreId>.jsonl
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { defaultCaseInsensitive, normalizeDeptPath } from "./studio_ownership.mjs";

export const SNAPSHOT_DIR = "studio-snapshots";
export const DEFAULT_MAX_BYTES = 2 * 1024 * 1024 * 1024;
export const DEFAULT_MAX_FILES = 20000;
/** Files outside the department are only listed (size + time), never copied; this bounds that list. */
export const DEFAULT_MAX_OUTSIDE = 200_000;
/** An automatic rollback is only for a short, explicitly named list of files. */
export const MAX_ROLLBACK_FILES = 50;
const COPY_CONCURRENCY = 8;
/** Snapshots being saved right now, and the running clean-up (a promise): the two never overlap. */
let creating = 0;
let pruning = null;
const YIELD_EVERY = 50;
const SNAPSHOT_ID_RE = /^snap_[a-z0-9]{1,16}_[a-f0-9]{12}$/;
const SHA_RE = /^[a-f0-9]{64}$/;

/** Unreal's generated folders, matched with their exact spelling so a web app's own `saved/` folder still counts. */
const UE_CHURN_DIRS = new Set(["Binaries", "Intermediate", "DerivedDataCache", "Saved"]);
const TOOL_CHURN_DIRS = new Set([".git", "node_modules"]);
const isChurnDir = (name) => UE_CHURN_DIRS.has(name) || TOOL_CHURN_DIRS.has(name.toLowerCase());

const refuse = (error, message, extra = {}) => ({ ok: false, error, message, ...extra });
const yieldNow = () => new Promise((r) => setImmediate(r));
const rand = (n) => crypto.randomBytes(n).toString("hex");
const byRel = (a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0);
const keyOf = (p) => (defaultCaseInsensitive() ? p.toLowerCase() : p);
const insideKey = (child, parent) => child === parent || child.startsWith(`${parent}/`);
const lstatOrNull = (p) => { try { return fs.lstatSync(p); } catch (e) { if (e?.code === "ENOENT" || e?.code === "ENOTDIR") return null; throw e; } };
/** Real path of p for comparisons; a part that does not exist yet is kept as typed under its nearest existing folder. */
function canon(p) {
  let cur = path.resolve(p);
  const rest = [];
  for (;;) {
    try { cur = fs.realpathSync.native(cur); break; } catch { /* not created yet: try its parent */ }
    const up = path.dirname(cur);
    if (up === cur) break;
    rest.unshift(path.basename(cur));
    cur = up;
  }
  return keyOf(path.join(cur, ...rest).replace(/[\\/]+$/, ""));
}

/**
 * One project-relative file path with forward slashes, or null when it is unsafe: absolute, drive letter, network path,
 * "..", ":" (NTFS alternate data stream), control characters, or a name Windows would silently rewrite.
 */
export function safeRelFile(rel) {
  if (typeof rel !== "string" || !rel || rel.length > 1024 || /[\u0000-\u001f:]/.test(rel)) return null;
  const s = rel.replace(/\\/g, "/");
  if (s.startsWith("/")) return null;
  const segs = s.split("/");
  if (segs.some((x) => !x || x === "." || x === ".." || (process.platform === "win32" && /[. ]$/.test(x)))) return null;
  return s;
}

/** Streamed SHA-256 of a file. */
async function hashFile(fp) {
  const h = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(fp, { highWaterMark: 1024 * 1024 })) h.update(chunk);
  return h.digest("hex");
}

/**
 * True when every folder from the project root down to `rel`'s parent is a real folder (missing ones are fine).
 * A junction or symlink on the way would make us read or write somewhere else.
 */
function parentsAreReal(root, rel) {
  let cur = root;
  for (const seg of rel.split("/").slice(0, -1)) {
    cur = path.join(cur, seg);
    const st = lstatOrNull(cur);
    if (!st) return true;
    if (st.isSymbolicLink() || !st.isDirectory() || isReparseDir(cur)) return false;
  }
  return true;
}

/** Windows reparse check beyond symlinks / junctions: the folder's real path must be itself, not some other place. */
function isReparseDir(abs) {
  if (process.platform !== "win32") return false;
  try {
    const parent = fs.realpathSync.native(path.dirname(abs));
    return fs.realpathSync.native(abs).toLowerCase() !== path.join(parent, path.basename(abs)).toLowerCase();
  } catch { return true; }
}

/** Depth-first walk with lstat on every entry; links are never followed. onDir returns false to skip a folder. */
async function walk(absRoot, relRoot, { onFile, onDir, onSkip, onError }) {
  let n = 0;
  const stack = [[absRoot, relRoot]];
  while (stack.length) {
    const [abs, rel] = stack.pop();
    let names;
    try { names = fs.readdirSync(abs).sort(); } catch (e) { onError(rel, e); continue; }
    const dirs = [];
    for (const name of names) {
      if (++n % YIELD_EVERY === 0) await yieldNow();
      const r = rel ? `${rel}/${name}` : name;
      if (!safeRelFile(name)) { onSkip(r, "unsafe_name"); continue; }
      const p = path.join(abs, name);
      let st;
      try { st = lstatOrNull(p); } catch (e) { onError(r, e); continue; }
      if (!st) continue; // vanished while walking
      if (st.isSymbolicLink()) { onSkip(r, "link"); continue; }
      if (st.isDirectory()) {
        const verdict = onDir(r, name);
        if (verdict === false) continue;
        if (isReparseDir(p)) onSkip(r, "link"); else dirs.push([p, r]);
      } else if (st.isFile()) {
        if (onFile(r, p, st) === false) return;
      } else onSkip(r, "special_file");
    }
    for (const d of dirs.reverse()) stack.push(d);
  }
}

/** Normalize and check a folder list. Returns { ok, paths } or a refusal. */
function cleanFolders(list) {
  const paths = [];
  for (const p of Array.isArray(list) ? list : []) {
    const n = normalizeDeptPath(p);
    if (!n.ok) return refuse("invalid_path", n.message, { path: String(p) });
    if (n.path.split("/").some(isChurnDir)) return refuse("owned_path_is_build_output", `"${n.path}" is build output and cannot be saved for Undo.`, { path: n.path });
    if (!paths.some((x) => keyOf(x) === keyOf(n.path))) paths.push(n.path);
  }
  return { ok: true, paths };
}

/**
 * List the regular files inside `owns` (minus `exclude`, the folders of nested departments). Links, junctions, unsafe
 * names and build output are skipped and reported. Returns { ok, files: [{ relPath, absPath, size, mtimeMs, mode }],
 * bytes, skipped, errors }; ok is false when the budget is exceeded or something could not be read.
 */
export async function scanOwnedFiles(projectPath, owns, { exclude = [], maxBytes = DEFAULT_MAX_BYTES, maxFiles = DEFAULT_MAX_FILES } = {}) {
  const own = cleanFolders(owns);
  if (!own.ok) return { ...own, files: [], bytes: 0, skipped: [], errors: [] };
  const ex = cleanFolders(exclude);
  if (!ex.ok) return { ...ex, files: [], bytes: 0, skipped: [], errors: [] };
  const exKeys = ex.paths.map(keyOf);
  const excluded = (rel) => exKeys.some((e) => insideKey(keyOf(rel), e));
  const files = new Map();
  const skipped = [];
  const errors = [];
  let bytes = 0;
  let over = false;
  const add = (relPath, absPath, st) => {
    if (excluded(relPath) || files.has(keyOf(relPath))) return true;
    files.set(keyOf(relPath), { relPath, absPath, size: st.size, mtimeMs: st.mtimeMs, mode: st.mode });
    bytes += st.size;
    over = files.size > maxFiles || bytes > maxBytes;
    return !over;
  };
  const onSkip = (relPath, reason) => skipped.push({ relPath, reason });
  const onError = (relPath, e) => errors.push({ relPath, error: String(e?.code || e?.message || e) });
  for (const root of own.paths) {
    if (over) break;
    const abs = path.join(projectPath, root);
    if (!parentsAreReal(projectPath, root)) { onSkip(root, "link"); continue; }
    const st = lstatOrNull(abs);
    if (!st) continue; // a department may own a folder that does not exist yet
    if (st.isSymbolicLink() || (st.isDirectory() && isReparseDir(abs))) { onSkip(root, "link"); continue; }
    if (st.isFile()) { add(root, abs, st); continue; }
    await walk(abs, root, {
      onFile: add, onSkip, onError,
      onDir: (rel, name) => { if (isChurnDir(name)) { onSkip(rel, "build_output"); return false; } return !excluded(rel); },
    });
  }
  const list = [...files.values()].sort(byRel);
  const base = { files: list, bytes, skipped, errors };
  if (over) return refuse("over_budget", `This department has more than ${maxFiles} files or ${Math.round(maxBytes / (1024 * 1024))} MB to save. Choose smaller folders or use a worktree.`, base);
  if (errors.length) return refuse("unreadable", `${errors.length} file(s) or folder(s) could not be read.`, base);
  return { ok: true, ...base };
}

/** Size + time of every file outside the department, plus how many build-output files changed since `sinceMs`. */
async function scanOutside(projectPath, owns, exclude, { max = DEFAULT_MAX_OUTSIDE, sinceMs = null } = {}) {
  const ownKeys = owns.map(keyOf);
  const exKeys = exclude.map(keyOf);
  const exInside = exKeys.filter((e) => ownKeys.some((o) => insideKey(e, o)));
  const files = new Map();
  const churnRoots = [];
  let truncated = false;
  let unreadable = 0;
  const isOwned = (rel) => { const k = keyOf(rel); return ownKeys.some((o) => insideKey(k, o)) && !exInside.some((e) => insideKey(k, e)); };
  await walk(projectPath, "", {
    onFile: (rel, _abs, st) => {
      if (isOwned(rel)) return true;
      if (files.size >= max) { truncated = true; return false; }
      files.set(keyOf(rel), [rel, st.size, st.mtimeMs]);
      return true;
    },
    onDir: (rel, name) => {
      if (isChurnDir(name)) { churnRoots.push(rel); return false; }
      const k = keyOf(rel);
      return !isOwned(rel) || exInside.some((e) => insideKey(e, k)); // enter an owned folder only to reach a nested department
    },
    onSkip: () => {},
    onError: () => { unreadable++; },
  });
  let churn = 0;
  if (sinceMs != null) {
    let seen = 0;
    for (const r of churnRoots) {
      await walk(path.join(projectPath, r), r, {
        onFile: (_rel, _abs, st) => { if (st.mtimeMs >= sinceMs) churn++; return ++seen < max; },
        onDir: () => true, onSkip: () => {}, onError: () => {},
      });
    }
  }
  return { files, truncated, unreadable, churn };
}

// ------------------------------------------------------------------------------------------------ store layout
const projectHashOf = (projectPath) => crypto.createHash("sha256").update(canon(projectPath)).digest("hex").slice(0, 16);
function storePaths(dataDir, projectHash) {
  const root = path.join(dataDir, SNAPSHOT_DIR, projectHash);
  return { root, blobs: path.join(root, "blobs"), manifests: path.join(root, "manifests"), rejected: path.join(root, "rejected"), journals: path.join(root, "journals") };
}

/** Write JSON so that it is complete on disk (fsync) before it appears under its final name. */
function writeJsonDurable(fp, value) {
  const tmp = `${fp}.${rand(6)}.tmp`;
  const fd = fs.openSync(tmp, "wx");
  try { fs.writeFileSync(fd, JSON.stringify(value)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, fp);
}

/** Load a snapshot manifest by id. Throws an Error with `code` when it is missing or damaged. */
export function readManifest({ dataDir, snapshotId }) {
  if (!SNAPSHOT_ID_RE.test(String(snapshotId))) throw Object.assign(new Error("Invalid snapshot id."), { code: "invalid_snapshot" });
  const base = path.join(dataDir, SNAPSHOT_DIR);
  let hashes = [];
  try { hashes = fs.readdirSync(base); } catch { /* none yet */ }
  for (const h of hashes) {
    if (!/^[a-f0-9]{16}$/.test(h)) continue;
    const fp = path.join(base, h, "manifests", `${snapshotId}.json`);
    if (!fs.existsSync(fp)) continue;
    let m = null;
    try { m = JSON.parse(fs.readFileSync(fp, "utf8")); } catch { /* reported below */ }
    if (m?.id !== snapshotId || !Array.isArray(m.files)) throw Object.assign(new Error("The snapshot manifest is damaged."), { code: "manifest_damaged" });
    return { manifest: m, manifestPath: fp, paths: storePaths(dataDir, h) };
  }
  throw Object.assign(new Error("The saved file copies are missing."), { code: "snapshot_missing" });
}

/** Copy one file into the blob store. The hash is of the bytes copied, and the source must not change meanwhile. */
async function storeBlob(file, blobs) {
  const tmp = path.join(blobs, `.${rand(8)}.tmp`);
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = await fsp.stat(file.absPath);
      const h = crypto.createHash("sha256");
      let size = 0;
      const out = await fsp.open(tmp, "w");
      try {
        for await (const chunk of fs.createReadStream(file.absPath, { highWaterMark: 1024 * 1024 })) { h.update(chunk); size += chunk.length; await out.writeFile(chunk); }
        await out.datasync();
      } finally { await out.close(); }
      const after = await fsp.stat(file.absPath);
      if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || size !== after.size) continue;
      const sha256 = h.digest("hex");
      const dest = path.join(blobs, sha256);
      // Always replace: an older blob under this name could be damaged, this copy was just hashed.
      await fsp.rename(tmp, dest).catch(async (e) => { if ((await hashFile(dest).catch(() => null)) !== sha256) throw e; });
      return { sha256, size, mtimeMs: after.mtimeMs };
    }
    throw Object.assign(new Error("the file kept changing while it was copied"), { code: "FILE_CHANGING" });
  } finally { await fsp.rm(tmp, { force: true }); }
}

/** Run fn over items with a small fixed concurrency; stops starting new work after the first failure. */
async function eachLimit(items, limit, fn) {
  let i = 0;
  let failed = null;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length && !failed) {
      const item = items[i++];
      try { await fn(item); } catch (e) { failed ||= { item, error: e }; }
    }
  }));
  return failed;
}

/**
 * Save every file inside `owns` before a bee starts. Returns { ok: true, snapshotId, manifestPath, manifestRelPath,
 * fileCount, bytes, skipped } once the manifest is durably on disk. ANY problem returns { ok: false, error, message }
 * and the caller must not launch. `probeWrite` also opens each file for writing (without changing it) to find files
 * another program has locked.
 */
export async function createSnapshot(opts = {}) {
  while (pruning) await pruning; // the clean-up must never delete a copy this snapshot is about to point at
  creating++;
  try { return await saveSnapshot(opts); } finally { creating--; }
}

async function saveSnapshot({ dataDir, projectPath, owns, exclude = [], jobId = null, runId = null, attempt = null, maxBytes = DEFAULT_MAX_BYTES, maxFiles = DEFAULT_MAX_FILES, maxOutside = DEFAULT_MAX_OUTSIDE, probeWrite = false } = {}) {
  if (!dataDir || !projectPath) return refuse("bad_request", "dataDir and projectPath are required.");
  let root;
  try { root = fs.realpathSync.native(path.resolve(projectPath)); if (!fs.statSync(root).isDirectory()) throw new Error("not a folder"); } catch { return refuse("project_not_found", "The project folder does not exist."); }
  const p = storePaths(path.resolve(dataDir), projectHashOf(root));
  const storeKey = canon(path.resolve(dataDir)).replace(/\\/g, "/");
  if (insideKey(storeKey, canon(root).replace(/\\/g, "/"))) return refuse("store_inside_project", "The app data folder is inside this project, so file copies cannot be stored safely.");
  const own = cleanFolders(owns);
  if (!own.ok) return own;
  if (!own.paths.length) return refuse("no_owned_paths", "This department has no folders to save.");
  const ex = cleanFolders(exclude);
  if (!ex.ok) return ex;
  const createdAt = Date.now();
  try {
    const scan = await scanOwnedFiles(root, own.paths, { exclude: ex.paths, maxBytes, maxFiles });
    if (!scan.ok) return refuse(scan.error, scan.message, { fileCount: scan.files.length, bytes: scan.bytes, errors: scan.errors });
    const linked = scan.skipped.find((s) => s.reason === "link" && own.paths.includes(s.relPath));
    if (linked) return refuse("owned_path_is_link", `"${linked.relPath}" is a link to another place and cannot be saved safely.`, { path: linked.relPath });
    if (probeWrite) {
      const locked = [];
      await eachLimit(scan.files, COPY_CONCURRENCY, async (f) => {
        try { await (await fsp.open(f.absPath, "r+")).close(); } catch (e) { locked.push({ relPath: f.relPath, error: String(e?.code || e) }); }
      });
      if (locked.length) return refuse("files_locked", `${locked.length} file(s) are read-only or open in another program.`, { locked });
    }
    for (const d of [p.blobs, p.manifests]) fs.mkdirSync(d, { recursive: true });
    const outside = await scanOutside(root, own.paths, ex.paths, { max: maxOutside });
    const saved = new Map();
    const failed = await eachLimit(scan.files, COPY_CONCURRENCY, async (f) => { saved.set(f.relPath, await storeBlob(f, p.blobs)); });
    if (failed) return refuse("copy_failed", `"${failed.item.relPath}" could not be saved (${failed.error?.code || failed.error?.message}).`, { path: failed.item.relPath });
    const id = `snap_${createdAt.toString(36)}_${rand(6)}`;
    const manifest = {
      version: 1, id, projectPath: root, owns: own.paths, exclude: ex.paths, jobId, runId, attempt, createdAt, bytes: scan.bytes, skipped: scan.skipped,
      files: scan.files.map((f) => ({ relPath: f.relPath, ...saved.get(f.relPath), mode: f.mode })),
      outside: [...outside.files.values()], outsideTruncated: outside.truncated,
    };
    const manifestPath = path.join(p.manifests, `${id}.json`);
    writeJsonDurable(manifestPath, manifest);
    return {
      ok: true, snapshotId: id, manifestPath, manifestRelPath: path.relative(path.resolve(dataDir), manifestPath).replace(/\\/g, "/"),
      fileCount: manifest.files.length, bytes: scan.bytes, skipped: scan.skipped, outsideTruncated: outside.truncated,
    };
  } catch (e) {
    return refuse("snapshot_failed", `The files could not be saved (${e?.code || e?.message || e}).`);
  }
}

/**
 * What changed since the snapshot. Returns { ok, changedInOwns: [{ relPath, status, beforeHash, afterHash, beforeSize,
 * afterSize }], outsideChanges: [{ relPath, status }], expectedChurnCount, outsideTruncated, errors }. Owned files are
 * compared by hash; outside files by size and time. Files under build-output folders are only counted. ok is false when
 * some file could not be read, so the list may be incomplete.
 */
export async function compareSnapshot({ dataDir, snapshotId, maxOutside = DEFAULT_MAX_OUTSIDE }) {
  let m;
  try { m = readManifest({ dataDir, snapshotId }).manifest; } catch (e) { return refuse(e.code || "snapshot_missing", e.message); }
  if (!lstatOrNull(m.projectPath)?.isDirectory()) return refuse("project_not_found", "The project folder is not available.");
  const scan = await scanOwnedFiles(m.projectPath, m.owns, { exclude: m.exclude, maxBytes: Infinity, maxFiles: Infinity });
  const errors = [...scan.errors];
  const before = new Map(m.files.map((f) => [keyOf(f.relPath), f]));
  const changedInOwns = [];
  await eachLimit(scan.files, COPY_CONCURRENCY, async (f) => {
    const b = before.get(keyOf(f.relPath));
    before.delete(keyOf(f.relPath));
    let hash;
    try { hash = await hashFile(f.absPath); } catch (e) { errors.push({ relPath: f.relPath, error: String(e?.code || e) }); return; }
    if (b?.sha256 === hash) return;
    changedInOwns.push({ relPath: b?.relPath ?? f.relPath, status: b ? "modified" : "added", beforeHash: b?.sha256 ?? null, afterHash: hash, beforeSize: b?.size ?? null, afterSize: f.size });
  });
  const unread = new Set(errors.map((e) => keyOf(e.relPath)));
  for (const [k, b] of before) {
    if ([...unread].some((u) => insideKey(k, u))) continue; // inside an unreadable folder: unknown, not deleted
    changedInOwns.push({ relPath: b.relPath, status: "deleted", beforeHash: b.sha256, afterHash: null, beforeSize: b.size, afterSize: null });
  }

  const now = await scanOutside(m.projectPath, m.owns, m.exclude, { max: maxOutside, sinceMs: m.createdAt });
  const old = new Map(m.outside.map((x) => [keyOf(x[0]), x]));
  const outsideChanges = [];
  for (const [k, [relPath, size, mtimeMs]] of now.files) {
    const o = old.get(k);
    if (o ? o[1] !== size || o[2] !== mtimeMs : !m.outsideTruncated || mtimeMs >= m.createdAt) outsideChanges.push({ relPath, status: o ? "modified" : "added" });
  }
  for (const [k, [relPath]] of old) {
    if (!now.files.has(k) && !fs.existsSync(path.join(m.projectPath, relPath))) outsideChanges.push({ relPath, status: "deleted" });
  }
  return {
    ok: errors.length === 0, changedInOwns: changedInOwns.sort(byRel), outsideChanges: outsideChanges.sort(byRel), expectedChurnCount: now.churn,
    outsideTruncated: Boolean(m.outsideTruncated || now.truncated || now.unreadable), errors,
  };
}

// ------------------------------------------------------------------------------------------------ restore
/** Append-only journal: one JSON line per step, flushed to disk before the step it announces. */
function openJournal(fp) {
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  return (entry) => {
    const fd = fs.openSync(fp, "a");
    try { fs.writeSync(fd, `${JSON.stringify({ at: Date.now(), ...entry })}\n`); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  };
}

const liveHash = async (abs) => (lstatOrNull(abs) ? hashFile(abs) : null);
const conflict = (relPath, expectedHash, actualHash, reason = "hash_mismatch") => ({ relPath, conflict: true, reason, expectedHash, actualHash });

/** Everything one restore run needs. */
function restoreContext({ dataDir, snapshotId, journalPath }) {
  const { manifest, paths } = readManifest({ dataDir, snapshotId });
  if (!lstatOrNull(manifest.projectPath)?.isDirectory()) throw Object.assign(new Error("The project folder is not available."), { code: "project_not_found" });
  const restoreId = `restore_${Date.now().toString(36)}_${rand(4)}`;
  const jp = journalPath || path.join(paths.journals, `${restoreId}.jsonl`);
  return {
    manifest, paths, restoreId, journalPath: jp, log: openJournal(jp), root: manifest.projectPath,
    originals: new Map(manifest.files.map((f) => [keyOf(f.relPath), f])),
    ownKeys: manifest.owns.map(keyOf), exKeys: manifest.exclude.map(keyOf),
  };
}

/** The reviewed hash for a path (either slash style), or undefined when the caller did not supply one. */
function expectedFor(expectedHashes, rel) {
  const map = expectedHashes instanceof Map ? expectedHashes : new Map(Object.entries(expectedHashes || {}));
  for (const k of [rel, rel.replace(/\\/g, "/"), rel.replace(/\//g, "\\")]) if (map.has(k)) return map.get(k);
  return undefined;
}

/**
 * Check one file and get it ready: verify the live hash, copy the live file to rejected/, and stage the original next
 * to its destination. Nothing in the project is replaced yet. Returns { item } or { skip }.
 */
async function prepareFile(ctx, rawRel, expectedHashes) {
  const rel = safeRelFile(rawRel);
  if (!rel) return { skip: { relPath: String(rawRel), conflict: false, reason: "unsafe_path" } };
  const key = keyOf(rel);
  const original = ctx.originals.get(key) || null;
  const relPath = original?.relPath ?? rel;
  const skip = (reason, extra = {}) => ({ skip: { relPath, conflict: false, reason, ...extra } });
  if (!ctx.ownKeys.some((o) => insideKey(key, o)) || ctx.exKeys.some((e) => insideKey(key, e)) || rel.split("/").some(isChurnDir)) return skip("outside_snapshot");
  if (!parentsAreReal(ctx.root, relPath)) return skip("link");
  const expected = expectedFor(expectedHashes, rawRel);
  if (expected === undefined || (expected !== null && !SHA_RE.test(String(expected)))) return { skip: conflict(relPath, null, null, "missing_expected_hash") };
  const target = path.join(ctx.root, relPath);
  const st = lstatOrNull(target);
  if (st && !st.isFile()) return skip("not_a_file");
  const live = await liveHash(target);
  if (live !== expected) return { skip: conflict(relPath, expected, live) };
  if (live === (original?.sha256 ?? null)) return skip("already_original");

  let rejectedPath = null;
  if (live) {
    rejectedPath = path.join(ctx.paths.rejected, ctx.restoreId, relPath);
    await fsp.mkdir(path.dirname(rejectedPath), { recursive: true });
    await fsp.copyFile(target, rejectedPath);
    const copied = await hashFile(rejectedPath);
    if (copied !== expected) return { skip: conflict(relPath, expected, copied) };
    ctx.log({ step: "backup", relPath, rejectedPath });
  }
  let temp = null;
  if (original) {
    await fsp.mkdir(path.dirname(target), { recursive: true });
    temp = path.join(path.dirname(target), `.hmd-restore-${rand(8)}.tmp`);
    ctx.log({ step: "stage", relPath, temp });
    try {
      await fsp.copyFile(path.join(ctx.paths.blobs, original.sha256), temp, fs.constants.COPYFILE_EXCL);
      if ((await hashFile(temp)) !== original.sha256) { fs.rmSync(temp, { force: true }); return skip("saved_copy_damaged"); }
      if (process.platform !== "win32" && original.mode) fs.chmodSync(temp, original.mode & 0o777);
    } catch (e) { fs.rmSync(temp, { force: true }); throw e; }
  }
  return { item: { relPath, target, temp, rejectedPath, expected, originalHash: original?.sha256 ?? null } };
}

/** Swap one prepared file in, after checking its live hash one last time. Returns { restored } or { skip }. */
async function commitFile(ctx, item) {
  const { relPath, target, temp, expected, originalHash, rejectedPath } = item;
  const drop = () => { if (temp) fs.rmSync(temp, { force: true }); };
  const restored = { relPath, action: temp ? "restored" : "removed", rejectedPath };
  let swapped = false;
  try {
    ctx.log({ step: "replace", relPath, expectedHash: expected, originalHash, rejectedPath, temp });
    const live = await liveHash(target);
    if (live !== expected) { drop(); ctx.log({ step: "skipped", relPath, reason: "hash_mismatch" }); return { skip: conflict(relPath, expected, live) }; }
    if (temp) fs.renameSync(temp, target); else fs.unlinkSync(target);
    swapped = true;
    ctx.log({ step: "done", relPath });
    return { restored };
  } catch (e) {
    if (swapped) return { restored }; // only the journal line failed; inspectRestoreJournal() works this out by hash
    drop();
    try { ctx.log({ step: "skipped", relPath, reason: String(e?.code || e?.message || e) }); } catch { /* the journal itself is unwritable */ }
    return { skip: { relPath, conflict: false, reason: ["EBUSY", "EPERM", "EACCES"].includes(e?.code) ? "locked" : "write_failed", error: String(e?.code || e?.message || e) } };
  }
}

const uniquePaths = (list) => [...new Map((Array.isArray(list) ? list : []).map((p) => [keyOf(String(p).replace(/\\/g, "/")), p])).values()];

/**
 * Put back exactly the files the user picked. `expectedHashes` maps each path to the hash the user reviewed
 * (compareSnapshot().afterHash; null = the file was deleted). A file that changed since then is skipped with
 * { conflict: true }. An added file is removed after its copy is kept in rejected/. An empty selection writes nothing.
 * Returns { ok, status: "complete" | "partial", restored, skipped, restoreId, journalPath }.
 */
export async function restoreSelectedFiles({ dataDir, snapshotId, selectedPaths, expectedHashes, journalPath = null } = {}) {
  const selected = uniquePaths(selectedPaths);
  if (!selected.length) return { ok: true, status: "nothing_selected", restored: [], skipped: [] };
  let ctx;
  try {
    ctx = restoreContext({ dataDir, snapshotId, journalPath });
    ctx.log({ step: "begin", kind: "selected", snapshotId, root: ctx.root, files: selected.map(String) });
  } catch (e) { return refuse(e.code || "restore_failed", e.message, { restored: [], skipped: [] }); }
  const restored = [];
  const skipped = [];
  for (const rel of selected) {
    let r;
    try { r = await prepareFile(ctx, rel, expectedHashes); } catch (e) { r = { skip: { relPath: String(rel), conflict: false, reason: "write_failed", error: String(e?.code || e?.message || e) } }; }
    if (r.item) r = await commitFile(ctx, r.item);
    if (r.restored) restored.push(r.restored); else skipped.push(r.skip);
  }
  const complete = skipped.every((s) => s.reason === "already_original");
  try { ctx.log({ step: "end", status: complete ? "complete" : "partial" }); } catch { /* every file already has its own line */ }
  return { ok: complete, status: complete ? "complete" : "partial", restored, skipped, restoreId: ctx.restoreId, journalPath: ctx.journalPath };
}

/**
 * Undo one failed Honey Climb attempt without asking, allowed only with the user's hands-off consent and a short list
 * of literally named files. `expectedHashes` are the hashes the attempt itself left behind. All-or-nothing up front: any
 * change outside `namedFiles`, any hash mismatch or anything unreadable parks the climb with nothing replaced.
 * Returns { ok, parked, reason?, restored, skipped, ... }.
 */
export async function rollbackClimbAttempt({ dataDir, snapshotId, handsOffConsent, namedFiles, expectedHashes, journalPath = null } = {}) {
  const park = (reason, extra = {}) => ({ ok: false, parked: true, reason, restored: [], skipped: [], ...extra });
  if (handsOffConsent !== true) return park("consent_required");
  const named = uniquePaths(namedFiles);
  if (!named.length) return park("named_files_required");
  if (named.length > MAX_ROLLBACK_FILES) return park("too_many_named_files", { max: MAX_ROLLBACK_FILES });
  const bad = named.find((p) => !safeRelFile(p) || /[*?]/.test(p));
  if (bad !== undefined) return park("invalid_named_file", { path: String(bad) });

  const diff = await compareSnapshot({ dataDir, snapshotId });
  if (diff.error) return park(diff.error);
  if (!diff.ok || diff.outsideTruncated) return park("changes_not_fully_visible", { errors: diff.errors });
  const names = new Set(named.map((p) => keyOf(safeRelFile(p))));
  const extra = [...diff.changedInOwns.filter((c) => !names.has(keyOf(c.relPath))), ...diff.outsideChanges.filter((c) => !names.has(keyOf(c.relPath)))];
  if (extra.length) return park("changes_outside_named_files", { paths: extra.slice(0, 100).map((c) => c.relPath) });

  let ctx;
  try {
    ctx = restoreContext({ dataDir, snapshotId, journalPath });
    ctx.log({ step: "begin", kind: "climb", snapshotId, root: ctx.root, files: named });
  } catch (e) { return park(e.code || "restore_failed"); }
  const info = { restoreId: ctx.restoreId, journalPath: ctx.journalPath };
  const items = [];
  const unchanged = [];
  const abort = (reason, skipped) => {
    for (const i of items) if (i.temp) fs.rmSync(i.temp, { force: true });
    try { ctx.log({ step: "end", status: "parked", reason }); } catch { /* parked either way */ }
    return park(reason, { skipped, ...info });
  };
  for (const rel of named) {
    let r;
    try { r = await prepareFile(ctx, rel, expectedHashes); } catch (e) { return abort("write_failed", [{ relPath: rel, reason: String(e?.code || e?.message || e) }]); }
    if (r.item) items.push(r.item);
    else if (r.skip.reason === "already_original") unchanged.push(r.skip);
    else return abort(r.skip.reason, [r.skip]);
  }
  for (const i of items) {
    let live;
    try { live = await liveHash(i.target); } catch (e) { return abort("write_failed", [{ relPath: i.relPath, reason: String(e?.code || e) }]); }
    if (live !== i.expected) return abort("hash_mismatch", [conflict(i.relPath, i.expected, live)]);
  }
  const restored = [];
  while (items.length) {
    const r = await commitFile(ctx, items[0]);
    items.shift();
    if (r.skip) return { ...abort(r.skip.reason, [...unchanged, r.skip]), restored };
    restored.push(r.restored);
  }
  try { ctx.log({ step: "end", status: "complete" }); } catch { /* every file already has its own line */ }
  return { ok: true, parked: false, status: "complete", restored, skipped: unchanged, ...info };
}

/**
 * Read a restore journal after a crash. Nothing is restored or continued: each file is reported as done, not done, or
 * "unclear" (its content is neither the reviewed nor the original version). Only our own leftover temp files are removed.
 * Returns { ok, status: "complete" | "partial", restored, pending, unclear }.
 */
export async function inspectRestoreJournal({ journalPath }) {
  let lines;
  try { lines = fs.readFileSync(journalPath, "utf8").split("\n").filter(Boolean); } catch { return refuse("journal_missing", "The restore journal is missing."); }
  const entries = [];
  for (const l of lines) { try { entries.push(JSON.parse(l)); } catch { /* the line being written when the app stopped */ } }
  const begin = entries.find((e) => e.step === "begin");
  if (!begin) return refuse("journal_damaged", "The restore journal is damaged.");
  const files = new Map(begin.files.map((f) => [keyOf(String(f).replace(/\\/g, "/")), { relPath: String(f), state: "pending" }]));
  for (const e of entries) {
    if (e.temp && /[\\/]\.hmd-restore-[a-f0-9]{16}\.tmp$/.test(e.temp)) fs.rmSync(e.temp, { force: true });
    const f = e.relPath && files.get(keyOf(e.relPath));
    if (!f) continue;
    if (e.step === "replace") Object.assign(f, { state: "replacing", expected: e.expectedHash, original: e.originalHash });
    else if (e.step === "done") f.state = "restored";
    else if (e.step === "skipped") f.state = "pending";
  }
  for (const f of files.values()) {
    if (f.state !== "replacing") continue;
    const live = await liveHash(path.join(begin.root, f.relPath)).catch(() => undefined);
    f.state = live === f.original ? "restored" : live === f.expected ? "pending" : "unclear";
  }
  const pick = (state) => [...files.values()].filter((f) => f.state === state).map((f) => f.relPath);
  const end = entries.findLast((e) => e.step === "end");
  const out = { restored: pick("restored"), pending: pick("pending"), unclear: pick("unclear") };
  const complete = end?.status === "complete" || (!out.pending.length && !out.unclear.length);
  return { ok: true, status: complete ? "complete" : "partial", ...out };
}

// ------------------------------------------------------------------------------------------------ clean-up
export const SNAPSHOT_MAX_AGE_DAYS = 14;
/** Only these are decided for good. "ready", "stopped" and "failed" jobs can still be accepted, so their copies stay. */
const PRUNABLE_JOB = Object.freeze(["merged", "kept", "cancelled", "orphaned"]);
const PRUNABLE_RUN = Object.freeze(["done", "failed", "stopped", "cancelled"]);
const ENDED_WORKER = Object.freeze(["done", "failed", "stopped", "blocked", "cancelled"]);
const MANIFEST_REL_RE = /^studio-snapshots\/([a-f0-9]{16})\/manifests\/(snap_[a-z0-9]{1,16}_[a-f0-9]{12})\.json$/;
const isRealDir = (p) => { const st = lstatOrNull(p); return Boolean(st?.isDirectory()) && !st.isSymbolicLink() && !isReparseDir(p); };

/** Time the snapshot's owner was closed for good, or null while it is open, parked or unknown. */
function closedAt(row, studioStore, getWorker = null) {
  const job = row.jobId ? studioStore.getJob(row.jobId) : null;
  if (row.jobId) return job && PRUNABLE_JOB.includes(job.status) && Number.isFinite(job.updatedAt) ? job.updatedAt : null;
  const run = row.runId ? studioStore.getHillRun(row.runId) : null; // an Ever-Buzz cycle without a Studio job
  if (run) return PRUNABLE_RUN.includes(run.status) && Number.isFinite(run.updatedAt) ? run.updatedAt : null;
  // an ordinary bee of a Checkpointed project (no job at all): 14 days after it really ended
  const bee = row.runId && typeof getWorker === "function" ? getWorker(row.runId) : null;
  return bee && ENDED_WORKER.includes(bee.status) && Number.isFinite(bee.endedAt) && bee.endedAt > 0 ? bee.endedAt : null;
}

/**
 * Free the disk space of snapshots whose job was accepted or discarded (or whose ordinary bee ended) more than
 * `maxAgeDays` ago, then of file copies no remaining snapshot points at. getWorker(id) -> the bee's record or null.
 * Fail closed: an open, active, parked or unknown owner keeps everything, and one
 * unreadable manifest keeps every copy of its project. The row becomes "pruned" first, so Undo is switched off before
 * anything is gone. The versions set aside by a restore (rejected/) are never touched.
 * Returns { ok, prunedSnapshots, deletedBlobs, freedBytes, errors, skipped? }.
 */
export async function pruneClosedSnapshots({ dataDir, studioStore, getWorker = null, maxAgeDays = SNAPSHOT_MAX_AGE_DAYS, now = Date.now } = {}) {
  if (!dataDir) throw new TypeError("dataDir is required");
  if (!Number.isFinite(maxAgeDays) || maxAgeDays < 0) throw new TypeError("maxAgeDays must be zero or more");
  const out = { ok: true, prunedSnapshots: 0, deletedBlobs: 0, freedBytes: 0, errors: [] };
  if (!studioStore) return { ...out, skipped: "no_database" };
  if (creating || pruning) return { ...out, skipped: "busy" };
  let done;
  pruning = new Promise((r) => { done = r; });
  try {
    const base = path.join(path.resolve(dataDir), SNAPSHOT_DIR);
    if (!isRealDir(base)) return out;
    const cutoff = now() - maxAgeDays * 86_400_000;
    const failed = (name, e) => out.errors.push({ name, error: String(e?.code || e?.message || e) });
    const remove = async (fp, name) => {
      try { const st = lstatOrNull(fp); if (!st?.isFile()) return false; await fsp.unlink(fp); out.freedBytes += st.size; return true; } catch (e) { failed(name, e); return false; }
    };
    for (const row of studioStore.listAllSnapshots()) {
      const m = MANIFEST_REL_RE.exec(String(row.manifestPath).replace(/\\/g, "/"));
      if (!m || m[2] !== row.id) continue;
      if (row.status !== "pruned") { // an already pruned row only retries a manifest that was locked last time
        const at = closedAt(row, studioStore, getWorker);
        if (at == null || at > cutoff || !studioStore.updateSnapshotStatus(row.id, "pruned").ok) continue;
        out.prunedSnapshots++;
      }
      const p = storePaths(path.resolve(dataDir), m[1]);
      if (isRealDir(p.root) && isRealDir(p.manifests)) await remove(path.join(p.manifests, `${row.id}.json`), row.id);
    }
    for (const h of fs.readdirSync(base)) {
      const p = storePaths(path.resolve(dataDir), h);
      if (!/^[a-f0-9]{16}$/.test(h) || !isRealDir(p.root) || !isRealDir(p.manifests) || !isRealDir(p.blobs)) continue;
      const used = new Set();
      try {
        for (const name of fs.readdirSync(p.manifests)) {
          if (!name.endsWith(".json")) continue;
          const m = JSON.parse(await fsp.readFile(path.join(p.manifests, name), "utf8"));
          if (!Array.isArray(m?.files) || m.files.some((f) => !SHA_RE.test(f?.sha256))) throw new Error("the snapshot manifest is damaged");
          for (const f of m.files) used.add(f.sha256);
        }
      } catch (e) { failed(h, e); continue; }
      let n = 0;
      for (const name of fs.readdirSync(p.blobs)) {
        if (++n % YIELD_EVERY === 0) await yieldNow();
        if (SHA_RE.test(name) && !used.has(name) && await remove(path.join(p.blobs, name), name)) out.deletedBlobs++;
      }
    }
    out.ok = !out.errors.length;
    return out;
  } finally { pruning = null; done(); }
}

/** The same functions with `dataDir` filled in. */
export function createScopedSnapshots({ dataDir }) {
  const bind = (fn) => (opts = {}) => fn({ ...opts, dataDir });
  return {
    createSnapshot: bind(createSnapshot), compareSnapshot: bind(compareSnapshot), restoreSelectedFiles: bind(restoreSelectedFiles),
    rollbackClimbAttempt: bind(rollbackClimbAttempt), readManifest: bind(readManifest), pruneClosedSnapshots: bind(pruneClosedSnapshots), inspectRestoreJournal,
  };
}
