// v1.2.5 Wave 3: isolated git worktrees for parallel writable worker bees.
//
// Each isolated bee gets `git worktree add -b hmd/<workerId> <dataDir>/worktrees/<projectHash>/<workerId> HEAD`, so
// parallel bees never overwrite each other's files and the user's repo folder never gains untracked worktree folders.
// Merge-back is an explicit user action: the bee's changes are committed on its own hmd/* branch, conflicts are
// detected up front with `git merge-tree --write-tree` (nothing is touched when they exist), and only a clean merge
// runs `git merge --no-ff` into the branch checked out in the main working tree (which must be clean).
// Removal only ever deletes worktrees inside our own data folder and branches named hmd/*.
// Every git call goes through execHiddenAsync (zero console flash on Windows 10, argv only).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { git, repoRoot, headCommit, snapshotTree, diffTrees, changedFiles } from "./checkpoints.mjs";

export const WORKER_ID_RE = /^[A-Za-z0-9][\w-]{0,79}$/;
export const HMD_BRANCH_RE = /^hmd\/[A-Za-z0-9][\w-]{0,79}$/;
export const isWorkerId = (s) => typeof s === "string" && WORKER_ID_RE.test(s);
export const branchFor = (workerId) => `hmd/${workerId}`;

const fail = (msg, status = 400, extra = {}) => Object.assign(new Error(msg), { status, ...extra });
const errText = (r, fallback) => String(r?.stderr || r?.error || fallback).trim().slice(0, 600);
const samePath = (a, b) => {
  const n = (p) => path.resolve(p).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? n(a).toLowerCase() === n(b).toLowerCase() : n(a) === n(b);
};
const isInside = (child, parent) => {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
};

/** Short stable id for a repo root (case-insensitive on Windows). */
export function projectHash(root) {
  const key = path.resolve(root).replace(/[\\/]+$/, "");
  return crypto.createHash("sha256").update(process.platform === "win32" ? key.toLowerCase() : key).digest("hex").slice(0, 12);
}

/** Parse `git worktree list --porcelain`. */
export function parseWorktreeList(out) {
  const list = []; let cur = null;
  for (const line of String(out || "").split(/\r?\n/)) {
    if (!line.trim()) { if (cur) list.push(cur); cur = null; continue; }
    const sp = line.indexOf(" ");
    const k = sp < 0 ? line : line.slice(0, sp); const v = sp < 0 ? "" : line.slice(sp + 1);
    if (k === "worktree") { if (cur) list.push(cur); cur = { path: path.resolve(v) }; continue; }
    if (!cur) continue;
    if (k === "HEAD") cur.head = v;
    else if (k === "branch") cur.branch = v.replace(/^refs\/heads\//, "");
    else if (k === "detached") cur.detached = true;
    else if (k === "locked") cur.locked = true;
    else if (k === "prunable") cur.prunable = true;
  }
  if (cur) list.push(cur);
  return list;
}

/**
 * createWorktreeManager({ dataDir }) -> { baseDir(root), create, list, find, diff, merge, remove }.
 * All methods take the project folder (any folder inside the repo); non-git folders are a safe no-op / 400.
 */
export function createWorktreeManager({ dataDir }) {
  if (!dataDir) throw new Error("dataDir required");
  const baseDir = (root) => path.join(dataDir, "worktrees", projectHash(root));

  const needRoot = async (projectPath) => {
    const root = await repoRoot(projectPath);
    if (!root) throw fail("not a git repository");
    return root;
  };

  /** Our worktrees for this repo: [{ workerId, path, branch, head }]. */
  async function list(projectPath) {
    const root = await repoRoot(projectPath);
    if (!root) return { root: null, worktrees: [], noGit: true };
    const r = await git(["worktree", "list", "--porcelain"], { cwd: root });
    if (!r.ok) throw fail(errText(r, "git worktree list failed"), 500);
    const base = baseDir(root);
    const worktrees = parseWorktreeList(r.stdout)
      .filter((w) => isInside(w.path, base) && HMD_BRANCH_RE.test(w.branch || ""))
      .map((w) => ({ workerId: path.basename(w.path), path: w.path, branch: w.branch, head: w.head || null, prunable: Boolean(w.prunable) }))
      .filter((w) => isWorkerId(w.workerId) && w.branch === branchFor(w.workerId));
    return { root, worktrees };
  }

  async function find(projectPath, workerId) {
    if (!isWorkerId(workerId)) throw fail("invalid worker id");
    const { root, worktrees } = await list(projectPath);
    if (!root) throw fail("not a git repository");
    return { root, wt: worktrees.find((w) => w.workerId === workerId) || null };
  }

  /**
   * Create an isolated worktree for one bee. Returns { path, cwd, branch, base, baseCommit, root, projectHash } or
   * null (non-git folder / repo without commits / git failure): callers then simply run in the project folder.
   */
  async function create(projectPath, workerId) {
    if (!isWorkerId(workerId)) return null;
    const root = await repoRoot(projectPath);
    if (!root) return null;
    const baseCommit = await headCommit(root);
    if (!baseCommit) return null; // unborn branch: nothing to branch from
    const sb = await git(["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: root });
    const dir = path.join(baseDir(root), workerId);
    if (fs.existsSync(dir)) return null;
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    const branch = branchFor(workerId);
    // v1.2.26 audit R2: a `worktree add` that failed AFTER git had created the branch + folder + worktree entry (a
    // failing post-checkout hook, a checkout error on an unwritable path, a timeout) returned null and leaked all
    // three: nobody records a null worktree, so nothing ever removed them, and the same worker id could never get a
    // worktree again. Now a failed add rolls back what IT created (never a pre-existing branch or foreign folder).
    const branchRef = `refs/heads/${branch}`;
    if ((await git(["rev-parse", "--verify", "--quiet", branchRef], { cwd: root })).ok) return null; // stale branch: never reuse / clobber
    const r = await git(["worktree", "add", "-b", branch, dir, baseCommit], { cwd: root });
    if (!r.ok) {
      try {
        if (isInside(dir, baseDir(root))) {
          await git(["worktree", "remove", "--force", "--force", dir], { cwd: root });
          if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
        }
        await git(["worktree", "prune"], { cwd: root });
        if ((await git(["rev-parse", "--verify", "--quiet", branchRef], { cwd: root })).ok) await git(["branch", "-D", branch], { cwd: root });
      } catch { /* best effort */ }
      return null;
    }
    // a project inside a sub-folder of the repo runs in the same sub-folder of the worktree
    const rel = path.relative(root, path.resolve(projectPath));
    const cwd = rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? path.join(dir, rel) : dir;
    return { path: dir, cwd: fs.existsSync(cwd) ? cwd : dir, branch, base: sb.ok ? sb.stdout.trim() : null, baseCommit, root, projectHash: projectHash(root), createdAt: Date.now() };
  }

  /** Everything the bee changed vs the commit its branch forked from (committed + uncommitted + untracked). */
  async function diff(projectPath, workerId) {
    const { root, wt } = await find(projectPath, workerId);
    if (!wt) throw fail("unknown worktree", 404);
    const mainHead = await headCommit(root);
    const mb = mainHead ? await git(["merge-base", mainHead, wt.branch], { cwd: root }) : { ok: false };
    const forkPoint = mb.ok ? mb.stdout.trim() : wt.head;
    const snap = await snapshotTree(wt.path);
    if (!snap.ok) throw fail(snap.error || "snapshot failed", 500);
    const files = await changedFiles(wt.path, forkPoint, snap.tree);
    return { workerId, branch: wt.branch, path: wt.path, files, ...(await diffTrees(wt.path, forkPoint, snap.tree)) };
  }

  /**
   * Merge the bee's work back (explicit user action only). Refuses when the main working tree is dirty, the main
   * worktree is on a detached HEAD, or the merge would conflict (exact conflicted paths returned; nothing touched).
   */
  async function merge(projectPath, workerId, { message = "" } = {}) {
    const { root, wt } = await find(projectPath, workerId);
    if (!wt) throw fail("unknown worktree", 404);
    if (!HMD_BRANCH_RE.test(wt.branch)) throw fail("refusing: not an hmd/* branch", 403);
    const into = await git(["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: root });
    if (!into.ok || !into.stdout.trim()) throw fail("refusing to merge: the main working tree is on a detached HEAD", 409);
    const dirty = await git(["status", "--porcelain=v1", "-z", "--untracked-files=all"], { cwd: root });
    if (!dirty.ok) throw fail(errText(dirty, "git status failed"), 500);
    const dirtyFiles = dirty.stdout.split("\0").filter(Boolean).map((l) => l.slice(3));
    if (dirtyFiles.length) throw fail("refusing to merge: the main working tree has uncommitted changes — commit or stash them first", 409, { dirty: dirtyFiles.slice(0, 50) });
    // 1. commit the bee's pending work on its own hmd/* branch (inside the isolated worktree only)
    const add = await git(["add", "-A", "--", "."], { cwd: wt.path });
    if (!add.ok) throw fail(errText(add, "git add failed in the worktree"), 500);
    const staged = await git(["diff", "--cached", "--quiet"], { cwd: wt.path });
    if (staged.code === 1) {
      const c = await git(["commit", "-m", `Hivemind worker ${workerId}`], { cwd: wt.path });
      if (!c.ok) throw fail(errText(c, "git commit failed in the worktree"), 500);
    }
    // 2. anything to merge at all?
    const ahead = await git(["rev-list", "--count", `HEAD..${wt.branch}`], { cwd: root });
    if (ahead.ok && Number(ahead.stdout.trim()) === 0) return { merged: false, nothingToMerge: true, into: into.stdout.trim(), branch: wt.branch };
    // 3. conflict check without touching any working tree
    // v1.2.26 audit R2: --name-only output is C-quoted by default, so a conflicting "ünï.txt" came back as
    // "\"\\303\\274n\\303\\257.txt\"" in conflicts[]. core.quotepath=false keeps non-ASCII names verbatim.
    const mt = await git(["-c", "core.quotepath=false", "merge-tree", "--write-tree", "--name-only", "--no-messages", "HEAD", wt.branch], { cwd: root });
    if (mt.code === 1) {
      const conflicts = mt.stdout.split(/\r?\n/).slice(1).map((s) => s.trim()).filter(Boolean);
      throw fail(`merge refused: ${conflicts.length} conflicting file(s)`, 409, { conflicts });
    }
    if (!mt.ok) {
      // very old git without merge-tree --write-tree: try the merge and abort on conflict (tree is clean, so safe)
      const m = await git(["merge", "--no-ff", "--no-commit", wt.branch], { cwd: root });
      if (!m.ok) {
        const u = await git(["-c", "core.quotepath=false", "diff", "--name-only", "--diff-filter=U"], { cwd: root });
        await git(["merge", "--abort"], { cwd: root });
        throw fail("merge refused: conflicts", 409, { conflicts: u.stdout.split(/\r?\n/).filter(Boolean) });
      }
      await git(["merge", "--abort"], { cwd: root });
    }
    const msg = String(message || "").trim().slice(0, 2000) || `Merge ${wt.branch} (Hivemind worker)`;
    const m = await git(["merge", "--no-ff", "--no-edit", "-m", msg, wt.branch], { cwd: root });
    if (!m.ok) {
      await git(["merge", "--abort"], { cwd: root });
      throw fail(`merge failed: ${errText(m, "git merge failed")}`, 409);
    }
    const head = await headCommit(root);
    return { merged: true, into: into.stdout.trim(), branch: wt.branch, commit: head };
  }

  /** Remove the worktree folder and delete its hmd/* branch (never any other branch, never outside our folder). */
  async function remove(projectPath, workerId) {
    const root = await needRoot(projectPath);
    if (!isWorkerId(workerId)) throw fail("invalid worker id");
    const branch = branchFor(workerId);
    if (!HMD_BRANCH_RE.test(branch)) throw fail("refusing: not an hmd/* branch", 403);
    const { wt } = await find(projectPath, workerId);
    const dir = path.join(baseDir(root), workerId);
    let removedWorktree = false;
    if (wt) {
      if (!isInside(wt.path, baseDir(root))) throw fail("refusing: worktree outside the Hivemind data folder", 403);
      // v1.2.26 audit R2: a single --force refuses a LOCKED worktree, and `worktree prune` keeps locked entries, so the
      // hmd/* branch stayed checked out there and `branch -D` failed: remove leaked the entry + branch. Double force.
      const r = await git(["worktree", "remove", "--force", "--force", wt.path], { cwd: root });
      removedWorktree = r.ok;
      if (!r.ok && fs.existsSync(wt.path) && samePath(wt.path, dir)) { fs.rmSync(wt.path, { recursive: true, force: true }); removedWorktree = true; }
    } else if (fs.existsSync(dir)) { fs.rmSync(dir, { recursive: true, force: true }); removedWorktree = true; }
    await git(["worktree", "prune"], { cwd: root });
    const exists = await git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: root });
    let deletedBranch = false;
    if (exists.ok) deletedBranch = (await git(["branch", "-D", branch], { cwd: root })).ok;
    return { ok: true, workerId, branch, removedWorktree, deletedBranch };
  }

  return { baseDir, list, find, create, diff, merge, remove };
}
