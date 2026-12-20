// v1.2.5 Wave 3: per-turn checkpoints, "What changed this turn" diffs and safe Undo of a turn's file changes.
//
// A checkpoint is a git TREE object written from a throwaway index:
//   GIT_INDEX_FILE=<temp copy of the real index>  git add -A  ->  git write-tree
// This captures tracked AND untracked (non-ignored) files while the user's real HEAD, real index, branches and
// `git stash list` stay 100 % untouched (only content-addressed blob / tree objects are added to the object store,
// exactly like `git stash create` would). Restoring uses the same trick in reverse (`git read-tree` + `git
// checkout-index` into a temp index), so the real index is never rewritten either.
//
// Every git call goes through execHiddenAsync (zero console flash on Windows 10, token stripped, argv only).
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execHiddenAsync, findGitRoot } from "./subprocess.mjs";

export const CHECKPOINTS_MAX = 50;
export const DIFF_MAX_CHARS = 1_500_000;
export const UNTRACKED_PREVIEW_MAX_FILES = 40;
export const UNTRACKED_PREVIEW_MAX_BYTES = 64 * 1024;
const TREE_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
export const isTreeId = (s) => typeof s === "string" && TREE_RE.test(s);

/**
 * Run git with an argv array (never a shell string). Resolves { ok, code, stdout, stderr, error } and never rejects.
 * GIT_TERMINAL_PROMPT=0 so a missing credential can never hang a hidden process waiting on a console prompt.
 */
// v1.2.26 audit R2: these were inherited from process.env, so a server started from inside a git hook / `git rebase
// --exec` (GIT_DIR, GIT_INDEX_FILE, GIT_WORK_TREE ... are exported there) ran every checkpoint / worktree / merge
// command against THAT repo instead of the project folder's (snapshot of the wrong repo, worktree commits landing in
// another repository, or "not a git repository" for every project). Only explicitly passed values are kept.
const GIT_LOCATION_ENV = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE", "GIT_PREFIX"];
export function git(args, { cwd, env = null, timeout = 60_000, maxBuffer = 64 * 1024 * 1024, runProc = execHiddenAsync, disableFsmonitor = true } = {}) {
  const inherited = { ...process.env };
  for (const k of Object.keys(inherited)) if (GIT_LOCATION_ENV.includes(k.toUpperCase())) delete inherited[k];
  const fullEnv = { ...inherited, GIT_TERMINAL_PROMPT: "0", ...(env || {}) };
  const prefix = disableFsmonitor ? ["--no-optional-locks", "-c", "core.fsmonitor=false"] : ["--no-optional-locks"];
  return runProc("git", [...prefix, ...args.map(String)], { cwd, env: fullEnv, timeout, maxBuffer, windowsHide: true });
}

/** Repo top-level for a folder, or null (pure fs pre-check first, so non-git folders never spawn git). */
export async function repoRoot(dir) {
  if (!dir || !fs.existsSync(dir) || !findGitRoot(dir)) return null;
  const r = await git(["rev-parse", "--show-toplevel"], { cwd: dir });
  return r.ok && r.stdout.trim() ? path.resolve(r.stdout.trim()) : null;
}

/** HEAD commit id or null (unborn branch). */
export async function headCommit(root) {
  const r = await git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { cwd: root });
  return r.ok && r.stdout.trim() ? r.stdout.trim() : null;
}

const tempIndexPath = () => path.join(os.tmpdir(), `hmd-idx-${process.pid}-${crypto.randomBytes(6).toString("hex")}`);
const rmQuiet = (f) => { for (const x of [f, `${f}.lock`]) { try { fs.rmSync(x, { force: true }); } catch { /* best effort */ } } };

/**
 * Snapshot the whole working tree (tracked + untracked, .gitignore honoured) into a git tree object.
 * Returns { ok, tree, root } or { ok: false, error }. The user's real index file is only READ (copied as a seed so
 * `git add -A` can reuse its stat cache); HEAD, refs and the stash are never written.
 */
export async function snapshotTree(dir) {
  const root = await repoRoot(dir);
  if (!root) return { ok: false, noGit: true, error: "not a git repository" };
  const tmp = tempIndexPath();
  try {
    const ip = await git(["rev-parse", "--git-path", "index"], { cwd: root });
    const real = ip.ok ? path.resolve(root, ip.stdout.trim()) : null;
    if (real && fs.existsSync(real)) fs.copyFileSync(real, tmp);
    const env = { GIT_INDEX_FILE: tmp };
    let add = await git(["add", "-A", "--", "."], { cwd: root, env });
    if (!add.ok) { rmQuiet(tmp); add = await git(["add", "-A", "--", "."], { cwd: root, env }); } // unusual seed index: start empty
    if (!add.ok) return { ok: false, error: (add.stderr || add.error || "git add failed").trim().slice(0, 400) };
    const wt = await git(["write-tree"], { cwd: root, env });
    const tree = wt.stdout.trim();
    if (!wt.ok || !isTreeId(tree)) return { ok: false, error: (wt.stderr || wt.error || "git write-tree failed").trim().slice(0, 400) };
    return { ok: true, tree, root };
  } finally { rmQuiet(tmp); }
}

/** Parse `git diff --name-status -z --no-renames` output into [{ status, path }]. */
export function parseNameStatusZ(out) {
  const parts = String(out || "").split("\0").filter((x) => x !== "");
  const files = [];
  for (let i = 0; i + 1 < parts.length; i += 2) files.push({ status: parts[i].trim().charAt(0) || "M", path: parts[i + 1] });
  return files;
}

/** Files that differ between two trees / commits: [{ status: A|M|D|T, path }] (repo-relative, forward slashes). */
export async function changedFiles(root, from, to) {
  const r = await git(["diff", "--name-status", "-z", "--no-renames", "--no-ext-diff", from, to, "--"], { cwd: root });
  if (!r.ok) throw Object.assign(new Error((r.stderr || r.error || "git diff failed").trim().slice(0, 400)), { status: 500 });
  return parseNameStatusZ(r.stdout);
}

const cap = (s) => (s.length > DIFF_MAX_CHARS ? { diff: `${s.slice(0, DIFF_MAX_CHARS)}\n… diff truncated (${s.length - DIFF_MAX_CHARS} more chars)`, truncated: true } : { diff: s, truncated: false });

/** Unified diff between two trees / commits (binary files shown as "Binary files differ"). */
export async function diffTrees(root, from, to, { paths = [] } = {}) {
  const r = await git(["diff", "--no-color", "--no-ext-diff", "--no-renames", from, to, "--", ...paths], { cwd: root, env: paths.length ? { GIT_LITERAL_PATHSPECS: "1" } : null });
  if (!r.ok) throw Object.assign(new Error((r.stderr || r.error || "git diff failed").trim().slice(0, 400)), { status: 500 });
  return cap(r.stdout);
}

/** True when the path is a plain repo-relative path that stays inside the repo. */
export function safeRelPath(p) {
  if (typeof p !== "string" || !p || p.length > 4096 || p.includes("\0")) return false;
  if (path.isAbsolute(p) || /^[a-zA-Z]:/.test(p) || p.startsWith("/") || p.startsWith("\\")) return false;
  return !p.split(/[\\/]+/).some((seg) => seg === ".." || seg.toLowerCase() === ".git");
}

const realOf = (p) => (fs.realpathSync.native || fs.realpathSync)(p);
const samePath = (a, b) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
/** True when `real` is the real repo root itself or strictly inside it (case-insensitive on Windows). */
export function withinReal(rootReal, real) {
  if (!rootReal || !real) return false;
  if (samePath(real, rootReal)) return true;
  const base = rootReal.endsWith(path.sep) ? rootReal : rootReal + path.sep;
  return samePath(real.slice(0, base.length), base);
}

/**
 * Symlink / junction containment for Undo: resolve the real path of the nearest EXISTING folder above `abs` and require
 * it to stay inside the real repo root. A parent folder that is (or passes through) a symlink or junction pointing
 * outside the repo makes the path unsafe, so Undo never deletes or rewrites a file outside the repo.
 */
export function parentInsideRepo(rootReal, abs) {
  let d = path.dirname(abs);
  for (;;) {
    try { return withinReal(rootReal, realOf(d)); } catch (e) {
      if (e?.code !== "ENOENT" && e?.code !== "ENOTDIR") return false;
      const up = path.dirname(d);
      if (up === d) return false;
      d = up;
    }
  }
}

/**
 * Restore the files a turn touched (from -> to) back to `from`:
 *   - files modified / deleted / type-changed during the turn are rewritten from `from`
 *   - files ADDED during the turn are deleted (and now-empty parent folders removed)
 * Anything else in the working tree is never touched. Uses a throwaway index (real index untouched).
 * Paths whose parent folder resolves (through a symlink / junction) outside the real repo root are skipped.
 * Returns { restored: [...], removed: [...], skipped: [...], failed: [{ path, error }], partial }.
 * opts (tests): runGit (git runner), chunkSize.
 */
export async function restoreFiles(root, from, to, { runGit = git, chunkSize = 100, onlyPaths = null } = {}) {
  if (!isTreeId(from) || !isTreeId(to)) throw Object.assign(new Error("invalid checkpoint tree"), { status: 400 });
  const onlySet = Array.isArray(onlyPaths) && onlyPaths.length ? new Set(onlyPaths.filter(safeRelPath)) : null;
  const files = (await changedFiles(root, from, to)).filter((f) => safeRelPath(f.path) && (!onlySet || onlySet.has(f.path)));
  const restore = files.filter((f) => f.status !== "A").map((f) => f.path);
  const remove = files.filter((f) => f.status === "A").map((f) => f.path);
  const rootAbs = path.resolve(root);
  let rootReal;
  try { rootReal = realOf(rootAbs); } catch { throw Object.assign(new Error("project folder not found"), { status: 404 }); }
  const contained = (rel) => { const abs = path.resolve(rootAbs, rel); return abs.startsWith(rootAbs + path.sep) && parentInsideRepo(rootReal, abs); };
  const skipped = [];
  const removed = [];
  const failed = [];
  // v1.2.26 audit R3: RESTORE FIRST, then delete. Before, added files were deleted first and a checkout failure mid-way
  // threw a 500 with the tree half-undone and no report. A failed chunk is now retried file by file and whatever still
  // fails is reported in `failed` (partial: true) instead of throwing.
  const restored = [];
  const restoreSafe = restore.filter((rel) => (contained(rel) ? true : (skipped.push(rel), false)));
  if (restoreSafe.length) {
    const tmp = tempIndexPath();
    const env = { GIT_INDEX_FILE: tmp };
    try {
      const rt = await runGit(["read-tree", from], { cwd: root, env });
      if (!rt.ok) throw Object.assign(new Error((rt.stderr || rt.error || "git read-tree failed").trim().slice(0, 400)), { status: 500 }); // nothing changed yet
      const step = Math.max(1, chunkSize | 0);
      for (let i = 0; i < restoreSafe.length; i += step) {
        const chunk = restoreSafe.slice(i, i + step);
        const co = await runGit(["checkout-index", "-f", "--", ...chunk], { cwd: root, env });
        if (co.ok) { restored.push(...chunk); continue; }
        for (const rel of chunk) {
          const one = await runGit(["checkout-index", "-f", "--", rel], { cwd: root, env });
          if (one.ok) restored.push(rel);
          else failed.push({ path: rel, error: (one.stderr || one.error || "git checkout-index failed").trim().slice(0, 200) });
        }
      }
    } finally { rmQuiet(tmp); }
  }
  for (const rel of remove) {
    const abs = path.resolve(rootAbs, rel);
    if (!contained(rel)) { skipped.push(rel); continue; } // parent is a symlink / junction leading outside the repo
    try {
      const st = fs.lstatSync(abs);
      if (st.isFile() || st.isSymbolicLink()) { fs.rmSync(abs, { force: true }); removed.push(rel); }
    } catch (e) {
      if (e?.code !== "ENOENT") failed.push({ path: rel, error: String(e?.message || e).slice(0, 200) });
      continue;
    }
    // tidy up folders the turn created and that are empty now (never the repo root)
    for (let d = path.dirname(abs); d.startsWith(rootAbs + path.sep); d = path.dirname(d)) {
      try { if (fs.lstatSync(d).isSymbolicLink() || !withinReal(rootReal, realOf(d)) || fs.readdirSync(d).length) break; fs.rmdirSync(d); } catch { break; }
    }
  }
  return { restored, removed, skipped, failed, partial: failed.length > 0 };
}

// ------------------------------------------------------------------ per-thread checkpoint records

export const newCheckpointId = () => `cp_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;

/** Append a checkpoint record to thread.checkpoints (newest 50 kept). Returns the stored record. */
export function pushCheckpoint(store, threadId, cp) {
  const t = store.getThread(threadId);
  if (!t) return null;
  const list = [...(Array.isArray(t.checkpoints) ? t.checkpoints : []), cp].slice(-CHECKPOINTS_MAX);
  store.updateThread(threadId, { checkpoints: list });
  return cp;
}

/** Patch one stored checkpoint (e.g. msgId once the turn's message exists, revertedAt after Undo). */
export function patchCheckpoint(store, threadId, checkpointId, patch) {
  const t = store.getThread(threadId);
  if (!t || !Array.isArray(t.checkpoints)) return null;
  let hit = null;
  const list = t.checkpoints.map((c) => (c.checkpointId === checkpointId ? (hit = { ...c, ...patch }) : c));
  if (hit) store.updateThread(threadId, { checkpoints: list });
  return hit;
}

export function findCheckpoint(thread, checkpointId) {
  return (Array.isArray(thread?.checkpoints) ? thread.checkpoints : []).find((c) => c.checkpointId === checkpointId) || null;
}

/**
 * Service used by the orchestrator: begin(dir) snapshots before a writable turn, end(begin) snapshots after it and
 * returns the checkpoint record (or null when nothing changed / not a git project). Never throws.
 */
export function createCheckpointService() {
  return {
    async begin(dir) {
      try { const s = await snapshotTree(dir); return s.ok ? { root: s.root, beforeTree: s.tree, at: Date.now() } : null; } catch { return null; }
    },
    async end(begun, { turnIndex = null, projectId = null } = {}) {
      if (!begun) return null;
      try {
        const s = await snapshotTree(begun.root);
        if (!s.ok || s.tree === begun.beforeTree) return null;
        const files = await changedFiles(begun.root, begun.beforeTree, s.tree);
        if (!files.length) return null;
        return {
          checkpointId: newCheckpointId(), kind: "turn", turnIndex, msgId: null, projectId, root: begun.root,
          beforeTree: begun.beforeTree, afterTree: s.tree, at: Date.now(), filesChanged: files.length, files: files.slice(0, 200),
        };
      } catch { return null; }
    },
  };
}

// ------------------------------------------------------------------ Diffs panel view modes

/** Synthesised "new file" diff for an untracked file (text only, capped), so the Diffs panel previews its contents. */
export function untrackedPreview(root, rel) {
  const abs = path.resolve(root, rel);
  let buf;
  try {
    const st = fs.statSync(abs);
    if (!st.isFile()) return "";
    const fd = fs.openSync(abs, "r");
    try { buf = Buffer.alloc(Math.min(st.size, UNTRACKED_PREVIEW_MAX_BYTES)); fs.readSync(fd, buf, 0, buf.length, 0); } finally { fs.closeSync(fd); }
    const head = `diff --git a/${rel} b/${rel}\nnew file (untracked)\n--- /dev/null\n+++ b/${rel}\n`;
    if (buf.includes(0)) return `${head}Binary file (${st.size} bytes)\n`;
    const lines = buf.toString("utf8").replace(/\r\n/g, "\n").split("\n");
    if (lines[lines.length - 1] === "") lines.pop();
    return `${head}@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join("\n")}\n${st.size > buf.length ? `… preview truncated (${st.size} bytes)\n` : ""}`;
  } catch { return ""; }
}

/** Uncommitted changes vs HEAD (or the staged set), plus untracked files with a content preview. */
export async function uncommittedDiff(root, { staged = false, file = null } = {}) {
  const head = await headCommit(root);
  const pathArgs = file && safeRelPath(file) ? [file] : [];
  const args = staged ? ["diff", "--cached", "--no-color", "--no-ext-diff"] : (head ? ["diff", "HEAD", "--no-color", "--no-ext-diff"] : ["diff", "--cached", "--no-color", "--no-ext-diff"]);
  const d = await git([...args, "--", ...pathArgs], { cwd: root, env: pathArgs.length ? { GIT_LITERAL_PATHSPECS: "1" } : null });
  if (!d.ok) throw Object.assign(new Error((d.stderr || d.error || "git diff failed").trim().slice(0, 400)), { status: 500 });
  const ns = await git([...args.filter((a) => a !== "--no-color"), "--name-status", "-z", "--no-renames", "--", ...pathArgs], { cwd: root, env: pathArgs.length ? { GIT_LITERAL_PATHSPECS: "1" } : null });
  const files = ns.ok ? parseNameStatusZ(ns.stdout) : [];
  let text = d.stdout;
  const untracked = [];
  if (!staged) {
    const u = await git(["ls-files", "--others", "--exclude-standard", "-z", "--", ...pathArgs], { cwd: root });
    for (const rel of (u.ok ? u.stdout.split("\0").filter(Boolean) : [])) {
      untracked.push(rel);
      files.push({ status: "?", path: rel });
      if (untracked.length <= UNTRACKED_PREVIEW_MAX_FILES && text.length < DIFF_MAX_CHARS) text += untrackedPreview(root, rel);
    }
  }
  return { ...cap(text), files, untracked };
}

const REF_RE = /^(?!-)(?!.*\.\.)(?!.*[\s~^:?*[\\])(?!.*@\{)[\w./-]{1,200}$/;
// v1.2.26 audit R2: only whole-string rules were checked, so names git itself rejects (check-ref-format: a component
// starting with "." or ending in ".lock", an empty "a//b" component) passed as "safe" and reached git argv.
export const isSafeRef = (s) => typeof s === "string" && REF_RE.test(s) && !s.endsWith(".lock") && !s.endsWith("/") && !s.endsWith(".")
  && s.split("/").every((c) => c !== "" && !c.startsWith(".") && !c.endsWith(".lock"));

/** Base branch for "Branch vs Main": explicit (validated) or the first of main / master / origin/HEAD that exists. */
export async function resolveBaseBranch(root, wanted = "") {
  const tryRef = async (ref) => (isSafeRef(ref) && (await git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { cwd: root })).ok ? ref : null);
  if (wanted) {
    const ok = await tryRef(wanted);
    if (!ok) throw Object.assign(new Error(`unknown base branch '${String(wanted).slice(0, 80)}'`), { status: 400 });
    return ok;
  }
  for (const c of ["main", "master"]) if (await tryRef(c)) return c;
  const o = await git(["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], { cwd: root });
  if (o.ok && (await tryRef(o.stdout.trim()))) return o.stdout.trim();
  return null;
}

/** `git diff <base>...HEAD`: what the current branch adds on top of its merge-base with the base branch. */
export async function branchDiff(root, base) {
  const range = `${base}...HEAD`;
  const d = await git(["diff", "--no-color", "--no-ext-diff", range, "--"], { cwd: root });
  if (!d.ok) throw Object.assign(new Error((d.stderr || d.error || "git diff failed").trim().slice(0, 400)), { status: 500 });
  const ns = await git(["diff", "--name-status", "-z", "--no-renames", range, "--"], { cwd: root });
  return { ...cap(d.stdout), files: ns.ok ? parseNameStatusZ(ns.stdout) : [] };
}
