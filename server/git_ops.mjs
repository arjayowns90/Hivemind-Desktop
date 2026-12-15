// v1.2.5 Wave 3: Commit, Push & Open PR controls for the Diffs panel.
//
// HARD SAFETY RULE: nothing here runs on its own. Every mutating action is triggered only by an explicit user click
// plus an inline confirmation in the Diffs panel (the HTTP endpoints also require { confirm: true }). Never `--force`,
// never a shell string: argv arrays only, strictly validated branch / remote / message inputs, and every git / gh
// process goes through execHiddenAsync (zero console flash on Windows 10).
import fs from "node:fs";
import path from "node:path";
import { execHiddenAsync } from "./subprocess.mjs";
import { git, repoRoot, headCommit, safeRelPath, isSafeRef, resolveBaseBranch, parseNameStatusZ } from "./checkpoints.mjs";

export const COMMIT_MESSAGE_MAX = 5000;
export const REMOTE_RE = /^[A-Za-z0-9][\w.-]{0,99}$/;
const FORCE_RE = /^(?:-f|--force(?:-with-lease|-if-includes)?(?:=.*)?|\+.*)$/;

const fail = (msg, status = 400, extra = {}) => Object.assign(new Error(msg), { status, ...extra });
const errText = (r, fallback) => String(r?.stderr || r?.error || fallback).trim().slice(0, 600);

/** A non-empty commit message (no NUL, at most 5000 chars). Returns the trimmed message or throws 400. */
export function validateCommitMessage(m) {
  if (typeof m !== "string") throw fail("commit message required");
  const s = m.replace(/\r\n/g, "\n").trim();
  if (!s) throw fail("commit message cannot be empty");
  if (s.length > COMMIT_MESSAGE_MAX) throw fail(`commit message is longer than ${COMMIT_MESSAGE_MAX} characters`);
  if (s.includes("\0")) throw fail("commit message contains a NUL character");
  return s;
}

/** A plain local branch name (git check-ref-format rules, plus never starting with "-" or "+"). */
export function validateBranchName(b) {
  if (!isSafeRef(b) || b.startsWith("+") || b === "HEAD") throw fail("invalid branch name");
  return b;
}

export function validateRemote(r = "origin") {
  if (typeof r !== "string" || !REMOTE_RE.test(r)) throw fail("invalid remote name");
  return r;
}

/** argv for a push. Never contains --force / -f / +refspec (asserted). */
export function pushArgs(remote, branch) {
  const args = ["push", "-u", validateRemote(remote), validateBranchName(branch)];
  if (args.some((a) => FORCE_RE.test(a))) throw fail("force push is never allowed", 403);
  return args;
}

export async function currentBranch(root) {
  const r = await git(["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: root });
  return r.ok ? r.stdout.trim() || null : null;
}

async function needRoot(projectPath) {
  const root = await repoRoot(projectPath);
  if (!root) throw fail("not a git repository");
  return root;
}

/** Toolbar info: { branch, upstream, ahead, behind, remotes, base, hasChanges }. */
export async function gitInfo(projectPath) {
  const root = await repoRoot(projectPath);
  if (!root) return { noGit: true };
  const branch = await currentBranch(root);
  const up = await git(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], { cwd: root });
  const upstream = up.ok ? up.stdout.trim() : null;
  let ahead = null; let behind = null;
  if (upstream) {
    const c = await git(["rev-list", "--left-right", "--count", `${upstream}...HEAD`], { cwd: root });
    if (c.ok) { const [b, a] = c.stdout.trim().split(/\s+/).map(Number); behind = b; ahead = a; }
  }
  const rem = await git(["remote"], { cwd: root });
  let base = null;
  try { base = await resolveBaseBranch(root); } catch { base = null; }
  const st = await git(["status", "--porcelain=v1"], { cwd: root });
  return { root, branch, upstream, ahead, behind, remotes: rem.ok ? rem.stdout.split(/\r?\n/).filter(Boolean) : [], base, hasChanges: Boolean(st.ok && st.stdout.trim()) };
}

// ------------------------------------------------------------------ ✨ Draft commit message (fast, local, editable)

const area = (p) => { const parts = p.split("/"); return parts.length > 1 ? parts[0] : null; };
const shortName = (p) => p.split("/").pop();

/** Concise commit message from name-status entries [{ status, path }] (+ optional diff text for line counts). */
export function draftCommitMessage(files = [], diffText = "") {
  const list = (Array.isArray(files) ? files : []).filter((f) => f && f.path);
  if (!list.length) return "";
  const added = list.filter((f) => f.status === "A" || f.status === "?");
  const removed = list.filter((f) => f.status === "D");
  const changed = list.filter((f) => !["A", "?", "D"].includes(f.status));
  const verb = added.length === list.length ? "Add" : removed.length === list.length ? "Remove" : "Update";
  const names = list.slice(0, 3).map((f) => shortName(f.path));
  const areas = [...new Set(list.map((f) => area(f.path)).filter(Boolean))];
  let subject = list.length <= 3 ? `${verb} ${names.join(", ")}` : `${verb} ${list.length} files${areas.length === 1 ? ` in ${areas[0]}` : ""}`;
  if (subject.length > 72) subject = `${subject.slice(0, 71)}…`;
  let plus = 0; let minus = 0;
  for (const l of String(diffText || "").split("\n")) {
    if (l.startsWith("+") && !l.startsWith("+++")) plus++;
    else if (l.startsWith("-") && !l.startsWith("---")) minus++;
  }
  const body = [];
  if (list.length > 1) {
    const line = (label, arr) => (arr.length ? `- ${label}: ${arr.slice(0, 8).map((f) => f.path).join(", ")}${arr.length > 8 ? `, +${arr.length - 8} more` : ""}` : null);
    body.push(...[line("Added", added), line("Changed", changed), line("Removed", removed)].filter(Boolean));
  }
  if (plus || minus) body.push(`${body.length ? "\n" : ""}${plus} insertion(s), ${minus} deletion(s)`);
  return body.length ? `${subject}\n\n${body.join("\n")}` : subject;
}

/** Draft from the staged set (when anything is staged) or from all uncommitted + untracked changes. */
export async function draftFromRepo(projectPath) {
  const root = await needRoot(projectPath);
  const staged = await git(["diff", "--cached", "--name-status", "-z", "--no-renames"], { cwd: root });
  let files = staged.ok ? parseNameStatusZ(staged.stdout) : [];
  let diff;
  if (files.length) diff = (await git(["diff", "--cached", "--no-color", "--no-ext-diff"], { cwd: root })).stdout;
  else {
    const head = await headCommit(root);
    const args = head ? ["diff", "HEAD"] : ["diff"];
    files = parseNameStatusZ((await git([...args, "--name-status", "-z", "--no-renames"], { cwd: root })).stdout);
    diff = (await git([...args, "--no-color", "--no-ext-diff"], { cwd: root })).stdout;
    const u = await git(["ls-files", "--others", "--exclude-standard", "-z"], { cwd: root });
    for (const p of u.ok ? u.stdout.split("\0").filter(Boolean) : []) files.push({ status: "?", path: p });
  }
  return { message: draftCommitMessage(files, diff), files, staged: Boolean(staged.ok && staged.stdout) };
}

// ------------------------------------------------------------------ Commit / Push

/**
 * Commit. stageAll: `git add -A` first; paths: stage only these repo-relative paths; neither: commit what is staged.
 * Returns { ok, commit, branch, summary }. Refuses when nothing is staged.
 */
export async function commit(projectPath, { message, stageAll = false, paths = null } = {}) {
  const msg = validateCommitMessage(message);
  const root = await needRoot(projectPath);
  if (paths != null) {
    if (!Array.isArray(paths) || paths.length > 2000 || !paths.every(safeRelPath)) throw fail("paths must be repo-relative file paths");
  }
  if (stageAll === true) {
    const a = await git(["add", "-A", "--", "."], { cwd: root });
    if (!a.ok) throw fail(errText(a, "git add failed"), 500);
  } else if (Array.isArray(paths) && paths.length) {
    for (let i = 0; i < paths.length; i += 100) {
      // literal pathspecs: a file named ":(glob)*" or "*.js" stages exactly that file, never a pattern
      const a = await git(["add", "-A", "--", ...paths.slice(i, i + 100)], { cwd: root, env: { GIT_LITERAL_PATHSPECS: "1" } });
      if (!a.ok) throw fail(errText(a, "git add failed"), 500);
    }
  }
  const staged = await git(["diff", "--cached", "--quiet"], { cwd: root });
  if (staged.code === 0) throw fail("nothing staged to commit — tick 'Stage all' or stage files first", 409);
  const c = await git(["commit", "-m", msg], { cwd: root, disableFsmonitor: false });
  if (!c.ok) throw fail(`git commit failed: ${errText(c, "unknown error")}`, 500);
  const head = await headCommit(root);
  return { ok: true, commit: head, branch: await currentBranch(root), summary: c.stdout.split(/\r?\n/)[0] || "" };
}

function validatePaths(paths) {
  if (!Array.isArray(paths) || !paths.length || paths.length > 200) throw fail("paths must be a non-empty list of 1–200 repo-relative file paths");
  const clean = [];
  for (const p of paths) {
    if (typeof p !== "string" || !p || p.startsWith("-") || !safeRelPath(p)) throw fail(`invalid file path: ${String(p).slice(0, 80)}`);
    clean.push(p);
  }
  return [...new Set(clean)];
}

/** v1.3.0: Stage specific repo-relative paths (`git add -A -- <paths>`). */
export async function stageFiles(projectPath, { paths } = {}) {
  const clean = validatePaths(paths);
  const root = await needRoot(projectPath);
  for (let i = 0; i < clean.length; i += 100) {
    const r = await git(["add", "-A", "--", ...clean.slice(i, i + 100)], { cwd: root, env: { GIT_LITERAL_PATHSPECS: "1" } });
    if (!r.ok) throw fail(`git stage failed: ${errText(r, "unknown error")}`, 500);
  }
  return { ok: true, staged: clean };
}

/** v1.3.0: Unstage specific repo-relative paths (`git reset HEAD -- <paths>`, or `git rm --cached` on unborn HEAD). */
export async function unstageFiles(projectPath, { paths } = {}) {
  const clean = validatePaths(paths);
  const root = await needRoot(projectPath);
  const hasHead = Boolean(await headCommit(root));
  for (let i = 0; i < clean.length; i += 100) {
    const batch = clean.slice(i, i + 100);
    const args = hasHead ? ["reset", "HEAD", "--", ...batch] : ["rm", "--cached", "--quiet", "--", ...batch];
    const r = await git(args, { cwd: root, env: { GIT_LITERAL_PATHSPECS: "1" } });
    if (!r.ok) throw fail(`git unstage failed: ${errText(r, "unknown error")}`, 500);
  }
  return { ok: true, unstaged: clean };
}

/** v1.3.0: Discard unstaged changes / remove untracked files for specific repo-relative paths (strict realpath containment). */
export async function revertFiles(projectPath, { paths } = {}) {
  const clean = validatePaths(paths);
  const root = await needRoot(projectPath);
  const realRoot = fs.realpathSync(root);
  const hasHead = Boolean(await headCommit(root));
  const reverted = [];
  for (const rel of clean) {
    const st = await git(["status", "--porcelain=v1", "-z", "--", rel], { cwd: root, env: { GIT_LITERAL_PATHSPECS: "1" } });
    const entry = st.ok ? st.stdout.split("\0").filter(Boolean)[0] || "" : "";
    const code = entry.slice(0, 2);
    if (code === "??") {
      const target = path.resolve(realRoot, rel);
      const relCheck = path.relative(realRoot, target);
      if (!relCheck || relCheck.startsWith("..") || path.isAbsolute(relCheck)) throw fail(`path escapes repository root: ${rel}`, 403);
      if (fs.existsSync(target)) {
        const lstat = fs.lstatSync(target);
        const parentReal = fs.realpathSync(path.dirname(target));
        const pRel = path.relative(realRoot, parentReal);
        if (pRel.startsWith("..") || path.isAbsolute(pRel)) throw fail(`path escapes repository root: ${rel}`, 403);
        if (!lstat.isSymbolicLink()) {
          const tReal = fs.realpathSync(target);
          const tRel = path.relative(realRoot, tReal);
          if (!tRel || tRel.startsWith("..") || path.isAbsolute(tRel)) throw fail(`path escapes repository root: ${rel}`, 403);
        }
        fs.rmSync(target, { recursive: false, force: true });
      }
      reverted.push(rel);
      continue;
    }
    if (code.startsWith("A") && !hasHead) {
      await git(["rm", "--cached", "--quiet", "--", rel], { cwd: root, env: { GIT_LITERAL_PATHSPECS: "1" } });
      reverted.push(rel);
      continue;
    }
    if (code.startsWith("A")) {
      // Newly staged file not in HEAD: unstage first, then remove working-tree copy inside repo
      const ur = await git(["reset", "HEAD", "--", rel], { cwd: root, env: { GIT_LITERAL_PATHSPECS: "1" } });
      if (!ur.ok) throw fail(`git revert failed: ${errText(ur, "unknown error")}`, 500);
      const target = path.resolve(realRoot, rel);
      if (fs.existsSync(target)) {
        const parentReal = fs.realpathSync(path.dirname(target));
        const pRel = path.relative(realRoot, parentReal);
        if (!pRel.startsWith("..") && !path.isAbsolute(pRel)) fs.rmSync(target, { recursive: false, force: true });
      }
      reverted.push(rel);
      continue;
    }
    const r = await git(["checkout", "--", rel], { cwd: root, env: { GIT_LITERAL_PATHSPECS: "1" } });
    if (!r.ok) throw fail(`git revert failed: ${errText(r, "unknown error")}`, 500);
    reverted.push(rel);
  }
  return { ok: true, reverted };
}

/** `git push -u <remote> <current branch>` — never --force. */
export async function push(projectPath, { remote = "origin" } = {}) {
  const root = await needRoot(projectPath);
  const branch = await currentBranch(root);
  if (!branch) throw fail("cannot push a detached HEAD — check out a branch first", 409);
  const args = pushArgs(remote, branch);
  const r = await git(args, { cwd: root, timeout: 180_000, disableFsmonitor: false });
  if (!r.ok) throw fail(`git push failed: ${errText(r, "unknown error")}`, 502);
  return { ok: true, remote, branch, output: `${r.stdout}${r.stderr}`.trim().slice(-2000) };
}

// ------------------------------------------------------------------ Open PR

/** Pure: title / body for a PR from the branch's commits [{ subject, body }]. */
export function draftPrText({ branch = "", base = "", commits = [] } = {}) {
  const list = (Array.isArray(commits) ? commits : []).filter((c) => c && String(c.subject || "").trim());
  const human = String(branch || "").replace(/^hmd\//, "").replace(/[-_/]+/g, " ").trim();
  let title = list.length === 1 ? list[0].subject.trim() : (human ? human.charAt(0).toUpperCase() + human.slice(1) : (list[0]?.subject || "Update"));
  if (title.length > 120) title = `${title.slice(0, 119)}…`;
  const lines = ["## Summary", ""];
  if (list.length) for (const c of list.slice(0, 50)) lines.push(`- ${c.subject.trim()}`);
  else lines.push(`- Changes from \`${branch}\``);
  if (list.length > 50) lines.push(`- …and ${list.length - 50} more commit(s)`);
  if (list.length === 1 && String(list[0].body || "").trim()) lines.push("", String(list[0].body).trim());
  lines.push("", `Base: \`${base}\` ← \`${branch}\``);
  return { title, body: lines.join("\n") };
}

/** Commits on HEAD that are not on base: [{ subject, body }] (newest first). */
export async function branchCommits(root, base) {
  const r = await git(["log", "--no-merges", "--format=%s%x1f%b%x1e", `${base}..HEAD`], { cwd: root });
  if (!r.ok) return [];
  return r.stdout.split("\x1e").map((x) => x.trim()).filter(Boolean).map((x) => { const [subject, body = ""] = x.split("\x1f"); return { subject: subject.trim(), body: body.trim() }; });
}

/** Parse a GitHub remote URL (https / ssh / scp-like) into { owner, repo } or null. */
export function parseGithubRemote(url) {
  const s = String(url || "").trim();
  const m = /^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|ssh:\/\/git@github\.com(?::\d+)?\/|git@github\.com:)([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/.exec(s);
  return m ? { owner: m[1], repo: m[2] } : null;
}

/** The only external URL here: the public GitHub web UI, opened in the user's browser on an explicit Open PR click. */
export const GITHUB_WEB = "https://github.com";

/** <GITHUB_WEB>/<owner>/<repo>/compare/<base>...<branch>?expand=1&title=..&body=.. */
// local_open.mjs rejects URLs over 4096 chars, so the FINAL encoded URL is capped (body trimmed first, then title).
export const COMPARE_URL_MAX = 4000;
const cutChars = (s, n) => { const a = Array.from(s); return a.length > n ? `${a.slice(0, Math.max(0, n)).join("")}…` : s; };
export function githubCompareUrl({ owner, repo, base, branch, title = "", body = "" }) {
  const enc = (b) => b.split("/").map(encodeURIComponent).join("/");
  const head = `${GITHUB_WEB}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/compare/${enc(base)}...${enc(branch)}?`;
  const build = (t, b) => { const q = new URLSearchParams({ expand: "1" }); if (t) q.set("title", t); if (b) q.set("body", b); return `${head}${q}`; };
  let t = cutChars(String(title || ""), 200);
  const fullBody = String(body || "");
  let url = build(t, fullBody);
  if (url.length <= COMPARE_URL_MAX) return url;
  // binary-search the longest body prefix (in code points, so no broken surrogate pairs) that still fits
  const chars = Array.from(fullBody);
  let lo = 0, hi = chars.length;
  while (lo < hi) { const mid = Math.ceil((lo + hi) / 2); if (build(t, cutChars(fullBody, mid)).length <= COMPARE_URL_MAX) lo = mid; else hi = mid - 1; }
  url = build(t, lo > 0 ? cutChars(fullBody, lo) : "");
  if (url.length <= COMPARE_URL_MAX) return url;
  const tc = Array.from(t); lo = 0; hi = tc.length;
  while (lo < hi) { const mid = Math.ceil((lo + hi) / 2); if (build(cutChars(t, mid), "").length <= COMPARE_URL_MAX) lo = mid; else hi = mid - 1; }
  url = build(lo > 0 ? cutChars(t, lo) : "", "");
  return url.length <= COMPARE_URL_MAX ? url : head.slice(0, -1); // absurd branch names: the bare compare page
}

/** Is the official GitHub CLI installed AND authenticated? (one hidden `gh auth status` probe) */
export async function ghAvailable({ runProc = execHiddenAsync } = {}) {
  const r = await runProc("gh", ["auth", "status"], { timeout: 15_000, windowsHide: true, env: { ...process.env, GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0" } });
  return Boolean(r.ok);
}

/** Draft { branch, base, title, body, commits } for the current branch. */
export async function draftPr(projectPath, { base = "" } = {}) {
  const root = await needRoot(projectPath);
  const branch = await currentBranch(root);
  if (!branch) throw fail("detached HEAD — check out a branch first", 409);
  const b = await resolveBaseBranch(root, base || "");
  if (!b) throw fail("no base branch found (main / master) — pass one explicitly");
  const commits = await branchCommits(root, b);
  return { root, branch, base: b.replace(/^origin\//, ""), commits, ...draftPrText({ branch, base: b.replace(/^origin\//, ""), commits }) };
}

/**
 * Open a PR for the current branch. Uses `gh pr create` when gh is installed & authenticated, otherwise returns the
 * GitHub compare URL for the caller to open in the default browser. Never pushes on its own.
 * deps: { hasGh(): Promise<boolean>, runProc } (injectable for tests).
 */
export async function openPr(projectPath, { base = "", title = "", body = "", draft = false } = {}, { hasGh = ghAvailable, runProc = execHiddenAsync } = {}) {
  const d = await draftPr(projectPath, { base });
  if (d.branch === d.base) throw fail(`you are on the base branch '${d.base}' — create a feature branch first`, 409);
  validateBranchName(d.branch); validateBranchName(d.base);
  const t = (typeof title === "string" && title.trim() ? title.trim() : d.title).replace(/[\r\n]+/g, " ").slice(0, 200);
  const b = (typeof body === "string" && body.trim() ? body : d.body).slice(0, 60_000);
  if (t.includes("\0") || b.includes("\0")) throw fail("title / body contain a NUL character");
  if (await hasGh()) {
    const args = ["pr", "create", "--base", d.base, "--head", d.branch, "--title", t, "--body", b, ...(draft ? ["--draft"] : [])];
    const r = await runProc("gh", args, { cwd: d.root, timeout: 120_000, windowsHide: true, env: { ...process.env, GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0" } });
    if (r.ok) {
      const url = (/https:\/\/github\.com\/\S+/.exec(r.stdout) || [null])[0];
      return { ok: true, via: "gh", url, branch: d.branch, base: d.base, title: t };
    }
    // fall through to the compare URL (e.g. branch not pushed yet, or a PR already exists)
    const err = errText(r, "gh pr create failed");
    const compare = await compareUrlFor(d, t, b);
    if (compare) return { ok: true, via: "compare", url: compare, ghError: err, branch: d.branch, base: d.base, title: t };
    throw fail(`gh pr create failed: ${err}`, 502);
  }
  const url = await compareUrlFor(d, t, b);
  if (!url) throw fail("the 'origin' remote is not a GitHub repository (and gh is not available)", 409);
  return { ok: true, via: "compare", url, branch: d.branch, base: d.base, title: t };
}

async function compareUrlFor(d, title, body) {
  const r = await git(["remote", "get-url", "origin"], { cwd: d.root });
  const gh = r.ok ? parseGithubRemote(r.stdout) : null;
  return gh ? githubCompareUrl({ ...gh, base: d.base, branch: d.branch, title, body }) : null;
}
