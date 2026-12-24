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
import { git, repoRoot, headCommit, snapshotTree, diffTrees, changedFiles, isSafeRef } from "./checkpoints.mjs";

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
  // v2.6.0: worktrees of a live or parked Studio job (its integration branch starts out empty, which pruneClean() would
  // otherwise read as "nothing in it, delete").
  const held = new Set();
  const hold = (workerId) => { if (isWorkerId(workerId)) held.add(workerId); };
  const release = (workerId) => held.delete(workerId);

  const needRoot = async (projectPath) => {
    const root = await repoRoot(projectPath);
    if (!root) throw fail("not a git repository");
    return root;
  };

  /** Fallback git identity args (-c user.name=... -c user.email=...) only when missing in git config. */
  async function commitIdentity(cwd) {
    const [n, e] = await Promise.all([git(["config", "user.name"], { cwd }), git(["config", "user.email"], { cwd })]);
    const name = n.ok && n.stdout.trim() ? n.stdout.trim() : null;
    const email = e.ok && e.stdout.trim() ? e.stdout.trim() : null;
    const args = [];
    const env = {};
    if (!name) { args.push("-c", "user.name=Hivemind"); env.GIT_AUTHOR_NAME = "Hivemind"; env.GIT_COMMITTER_NAME = "Hivemind"; }
    if (!email) { args.push("-c", "user.email=hivemind@local"); env.GIT_AUTHOR_EMAIL = "hivemind@local"; env.GIT_COMMITTER_EMAIL = "hivemind@local"; }
    return { args, env };
  }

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
   * v1.3.0: optional `baseRef` (e.g. an unmerged Round 1 `hmd/*` branch or commit) bases Round 2 off Round 1's work.
   */
  async function create(projectPath, workerId, { baseRef = null } = {}) {
    if (!isWorkerId(workerId)) return null;
    const root = await repoRoot(projectPath);
    if (!root) return null;
    let baseCommit = null;
    let baseLabel = null;
    if (typeof baseRef === "string" && baseRef && isSafeRef(baseRef)) {
      const br = await git(["rev-parse", "--verify", "--quiet", `${baseRef}^{commit}`], { cwd: root });
      if (br.ok && br.stdout.trim()) { baseCommit = br.stdout.trim(); baseLabel = baseRef; }
    }
    if (!baseCommit) baseCommit = await headCommit(root);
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
    return { path: dir, cwd: fs.existsSync(cwd) ? cwd : dir, branch, base: baseLabel || (sb.ok ? sb.stdout.trim() : null), baseCommit, root, projectHash: projectHash(root), createdAt: Date.now() };
  }

  /**
   * v2.6.0: commit a worktree's changes are measured from. Default: where its branch left the main checkout's HEAD.
   * With baseRef (a Studio worker forked off the job's integration branch) it is where the branch left THAT ref, so a
   * worker is never blamed for the other departments' work it started from. An unknown baseRef throws (never a silent
   * fallback to HEAD, which would report a wrong diff). strict: an unknown checkout HEAD or merge-base throws as well
   * (WRK-10). Measured from the branch's own tip, committed work would look like "no changes" and be cleaned away.
   */
  async function forkPointOf(root, wt, baseRef = null, { strict = false } = {}) {
    if (baseRef) {
      const mb = await git(["merge-base", await resolveCommit(root, baseRef), wt.branch], { cwd: root });
      if (!mb.ok || !mb.stdout.trim()) throw fail("the base of this worktree could not be found", 409);
      return mb.stdout.trim();
    }
    const mainHead = await headCommit(root);
    const mb = mainHead ? await git(["merge-base", mainHead, wt.branch], { cwd: root }) : { ok: false };
    if (mb.ok && mb.stdout.trim()) return mb.stdout.trim();
    if (strict) throw fail("the commit this worktree started from could not be found, so its changes are unknown", 409);
    return wt.head;
  }

  async function resolveCommit(root, ref) {
    if (typeof ref !== "string" || !ref || !isSafeRef(ref)) throw fail("invalid base reference");
    const r = await git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { cwd: root });
    if (!r.ok || !r.stdout.trim()) throw fail("unknown base reference", 404);
    return r.stdout.trim();
  }

  /**
   * Compact `git diff --stat` + changed file list for one worktree (committed + uncommitted + untracked). Clean-up trusts
   * `empty`, so an unknown starting point throws instead of being guessed.
   */
  async function diffStat(projectPath, workerId, { baseRef = null } = {}) {
    const { root, wt } = await find(projectPath, workerId);
    if (!wt) throw fail("unknown worktree", 404);
    const forkPoint = await forkPointOf(root, wt, baseRef, { strict: true });
    const snap = await snapshotTree(wt.path);
    if (!snap.ok) throw fail(snap.error || "snapshot failed", 500);
    const files = await changedFiles(wt.path, forkPoint, snap.tree);
    let stat = "";
    if (files.length) {
      const st = await git(["diff", "--stat", "--no-color", "--no-ext-diff", forkPoint, snap.tree, "--"], { cwd: wt.path });
      if (st.ok) stat = st.stdout.trim();
    }
    return { workerId, branch: wt.branch, path: wt.path, files, stat, empty: files.length === 0 };
  }

  /** Commit pending worktree changes onto its own hmd/* branch (with fallback identity), e.g. before Round 2 branches off it. */
  async function commitSnapshot(projectPath, workerId, message = "") {
    const { wt } = await find(projectPath, workerId);
    if (!wt) throw fail("unknown worktree", 404);
    if (!HMD_BRANCH_RE.test(wt.branch)) throw fail("refusing: not an hmd/* branch", 403);
    const add = await git(["add", "-A", "--", "."], { cwd: wt.path });
    if (!add.ok) throw fail(errText(add, "git add failed in the worktree"), 500);
    const staged = await git(["diff", "--cached", "--quiet"], { cwd: wt.path });
    if (staged.code === 1) {
      const id = await commitIdentity(wt.path);
      const c = await git([...id.args, "commit", "-m", String(message || `Hivemind worker ${workerId}`).slice(0, 500)], { cwd: wt.path, env: id.env });
      if (!c.ok) throw fail(errText(c, "git commit failed in the worktree"), 500);
    }
    return { committed: staged.code === 1, branch: wt.branch, head: await headCommit(wt.path) };
  }

  /** Everything the bee changed vs the commit its branch forked from (committed + uncommitted + untracked). */
  async function diff(projectPath, workerId, { baseRef = null } = {}) {
    const { root, wt } = await find(projectPath, workerId);
    if (!wt) throw fail("unknown worktree", 404);
    const forkPoint = await forkPointOf(root, wt, baseRef);
    const snap = await snapshotTree(wt.path);
    if (!snap.ok) throw fail(snap.error || "snapshot failed", 500);
    const files = await changedFiles(wt.path, forkPoint, snap.tree);
    return { workerId, branch: wt.branch, path: wt.path, files, ...(await diffTrees(wt.path, forkPoint, snap.tree)) };
  }

  /**
   * Merge the bee's work back (explicit user action only). Refuses when the main working tree is dirty, the main
   * worktree is on a detached HEAD, or the merge would conflict (exact conflicted paths returned; NOTHING is touched —
   * conflict check runs on a detached snapshot commit BEFORE committing onto the worktree branch!).
   * Uses fallback git identity (-c user.name=Hivemind -c user.email=hivemind@local) when git config lacks one, and
   * rolls back the worktree commit cleanly if the main merge unexpectedly fails.
   */
  async function merge(projectPath, workerId, { message = "", removeAfter = false, ownFiles = [] } = {}) {
    const { root, wt } = await find(projectPath, workerId);
    if (!wt) throw fail("unknown worktree", 404);
    if (!HMD_BRANCH_RE.test(wt.branch)) throw fail("refusing: not an hmd/* branch", 403);
    const into = await git(["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: root });
    if (!into.ok || !into.stdout.trim()) throw fail("refusing to merge: the main working tree is on a detached HEAD", 409);
    const dirty = await git(["status", "--porcelain=v1", "-z", "--untracked-files=all"], { cwd: root });
    if (!dirty.ok) throw fail(errText(dirty, "git status failed"), 500);
    const dirtyFiles = dirty.stdout.split("\0").filter(Boolean).map((l) => l.slice(3)).filter((f) => !ownFiles.includes(f)); // v2.9.0: ownFiles = unchanged copies the server itself wrote (docs/production)
    if (dirtyFiles.length) throw fail("refusing to merge: the main working tree has uncommitted changes — commit or stash them first", 409, { dirty: dirtyFiles.slice(0, 50) });

    // 1. Build a detached candidate commit from the worktree snapshot WITHOUT mutating wt.branch or its index!
    const origHead = await headCommit(wt.path);
    const origTreeR = origHead ? await git(["rev-parse", `${origHead}^{tree}`], { cwd: wt.path }) : { ok: false };
    const snap = await snapshotTree(wt.path);
    if (!snap.ok) throw fail(snap.error || "snapshot failed in the worktree", 500);
    const hasPending = !origTreeR.ok || snap.tree !== origTreeR.stdout.trim();
    const id = await commitIdentity(root);
    let candidate = origHead || wt.branch;
    if (hasPending && origHead) {
      const ct = await git([...id.args, "commit-tree", snap.tree, "-p", origHead, "-m", `Hivemind worker ${workerId}`], { cwd: wt.path, env: id.env });
      if (!ct.ok || !ct.stdout.trim()) throw fail(errText(ct, "git commit-tree failed in the worktree"), 500);
      candidate = ct.stdout.trim();
    }

    // 2. Anything to merge at all?
    const ahead = await git(["rev-list", "--count", `HEAD..${candidate}`], { cwd: root });
    if (ahead.ok && Number(ahead.stdout.trim()) === 0) {
      return { merged: false, nothingToMerge: true, into: into.stdout.trim(), branch: wt.branch };
    }

    // 3. Conflict check BEFORE mutating/committing inside the worktree or main tree!
    // core.quotepath=false keeps non-ASCII names verbatim in conflicts[].
    const mt = await git(["-c", "core.quotepath=false", "merge-tree", "--write-tree", "--name-only", "--no-messages", "HEAD", candidate], { cwd: root });
    if (mt.code === 1) {
      const conflicts = mt.stdout.split(/\r?\n/).slice(1).map((s) => s.trim()).filter(Boolean);
      throw fail(`merge refused: ${conflicts.length} conflicting file(s)`, 409, { conflicts });
    }
    if (!mt.ok) {
      // very old git without merge-tree --write-tree: try the merge against candidate and abort on conflict (tree is clean)
      const m = await git(["merge", "--no-ff", "--no-commit", candidate], { cwd: root });
      if (!m.ok) {
        const u = await git(["-c", "core.quotepath=false", "diff", "--name-only", "--diff-filter=U"], { cwd: root });
        await git(["merge", "--abort"], { cwd: root });
        throw fail("merge refused: conflicts", 409, { conflicts: u.stdout.split(/\r?\n/).filter(Boolean) });
      }
      await git(["merge", "--abort"], { cwd: root });
    }

    // 4. Conflict-free! Commit the bee's pending work onto its own hmd/* branch (with fallback identity).
    let committedInWorktree = false;
    if (hasPending) {
      const add = await git(["add", "-A", "--", "."], { cwd: wt.path });
      if (!add.ok) throw fail(errText(add, "git add failed in the worktree"), 500);
      const staged = await git(["diff", "--cached", "--quiet"], { cwd: wt.path });
      if (staged.code === 1) {
        const c = await git([...id.args, "commit", "-m", `Hivemind worker ${workerId}`], { cwd: wt.path, env: id.env });
        if (!c.ok) throw fail(errText(c, "git commit failed in the worktree"), 500);
        committedInWorktree = true;
      }
    }

    // 5. Merge into main; if anything fails unexpectedly, abort AND roll back the worktree commit cleanly.
    const msg = String(message || "").trim().slice(0, 2000) || `Merge ${wt.branch} (Hivemind worker)`;
    const m = await git([...id.args, "merge", "--no-ff", "--no-edit", "-m", msg, wt.branch], { cwd: root, env: id.env });
    if (!m.ok) {
      await git(["merge", "--abort"], { cwd: root });
      if (committedInWorktree && origHead) await git(["reset", "--mixed", origHead], { cwd: wt.path });
      throw fail(`merge failed: ${errText(m, "git merge failed")}`, 409);
    }
    const head = await headCommit(root);
    let cleanedUp = false;
    if (removeAfter) {
      try { await remove(projectPath, workerId); cleanedUp = true; } catch { /* best effort */ }
    }
    return { merged: true, into: into.stdout.trim(), branch: wt.branch, commit: head, ...(cleanedUp ? { cleanedUp: true } : {}) };
  }

  /**
   * Automatically prune empty (0-diff), failed/stopped, or already-merged worktrees + hmd/* branches.
   * NEVER auto-deletes an active worktree or any worktree that still holds unmerged user/worker changes!
   */
  async function pruneClean(projectPath, { activeWorkerIds = new Set(), failedOrStoppedIds = new Set() } = {}) {
    const { root, worktrees } = await list(projectPath);
    if (!root) return { pruned: [], kept: [] };
    const active = activeWorkerIds instanceof Set ? activeWorkerIds : new Set(activeWorkerIds || []);
    const discard = failedOrStoppedIds instanceof Set ? failedOrStoppedIds : new Set(failedOrStoppedIds || []);
    const pruned = []; const kept = [];
    for (const w of worktrees) {
      if (active.has(w.workerId) || held.has(w.workerId)) { kept.push(w.workerId); continue; }
      let shouldRemove = discard.has(w.workerId);
      if (!shouldRemove) {
        try {
          const st = await diffStat(projectPath, w.workerId);
          if (st.empty) shouldRemove = true;
          else {
            const clean = await git(["status", "--porcelain=v1", "--untracked-files=all"], { cwd: w.path });
            const merged = clean.ok && !clean.stdout.trim() && (await git(["merge-base", "--is-ancestor", w.branch, "HEAD"], { cwd: root })).ok;
            if (merged) shouldRemove = true;
          }
        } catch { shouldRemove = false; }
      }
      if (shouldRemove) {
        try { await remove(projectPath, w.workerId); pruned.push(w.workerId); } catch { kept.push(w.workerId); }
      } else {
        kept.push(w.workerId);
      }
    }
    return { pruned, kept };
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

  /**
   * v2.2.1 (WRK-10): Safe worktree removal wrapper. Inspects `diffStat()` first and REFUSES to remove any non-empty
   * or uninspectable worktree unless `forceDiscard: true` is explicitly passed. Only verified-empty or already-merged
   * clean worktrees are removed automatically. v2.6.0: with baseRef, "empty" and "merged" are measured against that ref
   * (a Studio worker already integrated into its job's branch may go; the job's branch itself is still unmerged).
   */
  async function removeSafe(projectPath, workerId, { forceDiscard = false, baseRef = null } = {}) {
    if (!forceDiscard) {
      let ds = null;
      try { ds = await diffStat(projectPath, workerId, { baseRef }); } catch { ds = null; }
      if (!ds) return { ok: false, removed: false, preserved: true, reason: "worktree diff uninspectable — preserved" };
      if (!ds.empty) {
        let merged = false;
        try {
          const root = await needRoot(projectPath);
          const { wt } = await find(projectPath, workerId);
          if (wt) {
            const clean = await git(["status", "--porcelain=v1", "--untracked-files=all"], { cwd: wt.path });
            merged = clean.ok && !clean.stdout.trim() && (await git(["merge-base", "--is-ancestor", branchFor(workerId), baseRef ? await resolveCommit(root, baseRef) : "HEAD"], { cwd: root })).ok;
          }
        } catch { merged = false; }
        if (!merged) return { ok: false, removed: false, preserved: true, reason: "worktree has unmerged edits — preserved", files: ds.files };
      }
    }
    const r = await remove(projectPath, workerId);
    return { ...r, removed: true, preserved: false };
  }

  /**
   * v2.6.0 🍯 Honey Climb Resume: put one of OUR worktrees back to an exact git TREE (the best checkpoint of a climb).
   * Whatever is there now is first committed on a side commit of its own, which the branch never contains, so an unfinished
   * attempt can still be looked up by its id (until git tidies up) and never travels with a merge. The switch itself is resetTo(): same containment
   * checks, ignored files stay. Returns { ok, changed, setAside: <commit id> | null, head }.
   */
  async function resetToTree({ worktreePath, tree, expectedBranch, message = "" } = {}) {
    if (typeof tree !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(tree)) throw fail("refusing: a full tree id is required");
    const cwd = await ownWorktree(worktreePath, expectedBranch);
    if (!(await git(["cat-file", "-e", `${tree}^{tree}`], { cwd })).ok) throw fail("the saved checkpoint is no longer in this repository", 409);
    const now = await snapshotTree(cwd);
    if (!now.ok) throw fail(now.error || "snapshot failed", 500);
    const parent = await headCommit(cwd);
    if (!parent) throw fail("the worktree has no commit", 409);
    if (now.tree === tree) return { ok: true, changed: false, setAside: null, head: parent };
    const id = await commitIdentity(cwd);
    const commit = async (t, text) => {
      const c = await git([...id.args, "commit-tree", t, "-p", parent, "-m", text], { cwd, env: id.env });
      if (!c.ok) throw fail(errText(c, "git commit-tree failed in the worktree"), 500);
      return c.stdout.trim();
    };
    const setAside = await commit(now.tree, `${message || "Hivemind"}: unfinished attempt, set aside`);
    const best = await commit(tree, `${message || "Hivemind"}: best checkpoint`);
    const r = await resetTo({ worktreePath, commitSha: best, expectedBranch });
    const after = await snapshotTree(cwd);
    if (!after.ok || after.tree !== tree) throw fail("the worktree could not be put back to its checkpoint", 500);
    return { ok: true, changed: true, setAside, head: r.head };
  }

  /** One of OUR worktrees by folder: inside <dataDir>/worktrees/<hash>/, a real git top level, on its own hmd/* branch. */
  async function ownWorktree(worktreePath, expectedBranch) {
    if (typeof expectedBranch !== "string" || !HMD_BRANCH_RE.test(expectedBranch)) throw fail("refusing: not an hmd/* branch", 403);
    if (typeof worktreePath !== "string" || !worktreePath || !path.isAbsolute(worktreePath)) throw fail("refusing: invalid worktree path", 403);
    let real; let base;
    try { real = fs.realpathSync.native(worktreePath); base = fs.realpathSync.native(path.join(dataDir, "worktrees")); } catch { throw fail("unknown worktree", 404); }
    // exactly <base>/<projectHash>/<workerId>, after resolving links: never a parent, a sub-folder or a linked folder
    if (!isInside(real, base) || path.relative(base, real).split(path.sep).length !== 2) throw fail("refusing: worktree outside the Hivemind data folder", 403);
    if (branchFor(path.basename(real)) !== expectedBranch) throw fail("refusing: that worktree belongs to another branch", 403);
    // a folder whose .git link is gone would make git climb into whatever repository contains it
    const top = await git(["rev-parse", "--show-toplevel"], { cwd: real });
    let topReal = null;
    try { topReal = top.ok ? fs.realpathSync.native(top.stdout.trim()) : null; } catch { topReal = null; }
    if (!topReal || !samePath(topReal, real)) throw fail("refusing: that folder is not a git worktree of its own", 409);
    const head = await git(["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: real });
    if (!head.ok || head.stdout.trim() !== expectedBranch) throw fail(`refusing: the worktree is not on ${expectedBranch}`, 409);
    return real;
  }

  const isClean = async (cwd) => {
    const r = await git(["status", "--porcelain=v1", "--untracked-files=all"], { cwd });
    if (!r.ok) throw fail(errText(r, "git status failed"), 500);
    return !r.stdout.trim();
  };

  /**
   * v2.6.0 Studio: merge one of our hmd/* branches into another one, inside the target's own worktree. The user's
   * checkout and branches are never touched. Both sides must be committed (commitSnapshot() first); a conflict throws
   * 409 with { conflicts } before anything changes. Returns { merged, nothingToMerge?, from, into, before, commit }.
   */
  async function integrate({ fromBranch, intoBranch, root: projectPath } = {}) {
    for (const b of [fromBranch, intoBranch]) if (typeof b !== "string" || !HMD_BRANCH_RE.test(b)) throw fail("refusing: not an hmd/* branch", 403);
    if (fromBranch === intoBranch) throw fail("refusing: a branch cannot be merged into itself");
    const { root, worktrees } = await list(projectPath);
    if (!root) throw fail("not a git repository");
    const from = worktrees.find((w) => w.branch === fromBranch);
    const into = worktrees.find((w) => w.branch === intoBranch);
    if (!from || !into) throw fail(`unknown worktree for ${from ? intoBranch : fromBranch}`, 404);
    const cwd = await ownWorktree(into.path, intoBranch);
    if (!(await isClean(cwd))) throw fail(`refusing to integrate: ${intoBranch} has uncommitted changes`, 409);
    if (!(await isClean(from.path))) throw fail(`refusing to integrate: ${fromBranch} has uncommitted changes`, 409);
    const before = await headCommit(cwd);
    const candidate = await resolveCommit(root, fromBranch);
    if ((await git(["merge-base", "--is-ancestor", candidate, before], { cwd })).ok) return { merged: false, nothingToMerge: true, from: fromBranch, into: intoBranch, before, commit: before };
    const mt = await git(["-c", "core.quotepath=false", "merge-tree", "--write-tree", "--name-only", "--no-messages", before, candidate], { cwd });
    if (mt.code === 1) {
      const conflicts = mt.stdout.split(/\r?\n/).slice(1).map((s) => s.trim()).filter(Boolean);
      throw fail(`integration refused: ${conflicts.length} conflicting file(s)`, 409, { conflicts });
    }
    const id = await commitIdentity(cwd);
    const m = await git([...id.args, "merge", "--no-ff", "--no-edit", "-m", `Integrate ${fromBranch} (Hivemind Studio)`, candidate], { cwd, env: id.env });
    if (!m.ok) { // also covers an old git without merge-tree --write-tree
      const u = await git(["-c", "core.quotepath=false", "diff", "--name-only", "--diff-filter=U"], { cwd });
      await git(["merge", "--abort"], { cwd });
      throw fail(`integration failed: ${errText(m, "git merge failed")}`, 409, { conflicts: u.ok ? u.stdout.split(/\r?\n/).filter(Boolean) : [] });
    }
    return { merged: true, from: fromBranch, into: intoBranch, before, commit: await headCommit(cwd) };
  }

  /**
   * v2.6.0 Studio: put one of OUR worktrees back to an exact commit (before a retry / after a rejected attempt). Discards
   * its uncommitted and untracked files; ignored files (node_modules, build caches) stay. Every containment check in
   * ownWorktree() must pass first, so this can never reset the user's checkout. Returns { ok, head, branch }.
   */
  async function resetTo({ worktreePath, commitSha, expectedBranch } = {}) {
    if (typeof commitSha !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(commitSha)) throw fail("refusing: a full commit id is required");
    const cwd = await ownWorktree(worktreePath, expectedBranch);
    const sha = await resolveCommit(cwd, commitSha);
    const r = await git(["reset", "--hard", sha], { cwd });
    if (!r.ok) throw fail(errText(r, "git reset failed in the worktree"), 500);
    const c = await git(["clean", "-fd"], { cwd });
    if (!c.ok) throw fail(errText(c, "git clean failed in the worktree"), 500);
    const head = await headCommit(cwd);
    if (head !== sha || !(await isClean(cwd))) throw fail("the worktree could not be reset cleanly", 500);
    return { ok: true, head, branch: expectedBranch };
  }

  return { baseDir, list, find, create, diff, diffStat, commitSnapshot, merge, remove, removeSafe, pruneClean, integrate, resetTo, resetToTree, hold, release, isHeld: (workerId) => held.has(workerId) };
}
