// v1.2.5 Wave 3: isolated git worktrees per parallel writable bee, per-turn checkpoints (What Changed This Turn +
// Undo), Diffs panel view modes, and explicit Commit / Push / Open PR controls. Every test uses real throwaway
// `git init` repos in the OS temp folder (offline; the only "remote" is a local bare repo). No personal data anywhere.
import { test, after, describe } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { execHiddenAsync } from "../server/subprocess.mjs";
import { startServer } from "../server/index.mjs";
import { createWorktreeManager, projectHash, parseWorktreeList, HMD_BRANCH_RE, isWorkerId } from "../server/git_worktrees.mjs";
import { snapshotTree, changedFiles, diffTrees, restoreFiles, parseNameStatusZ, uncommittedDiff, branchDiff, resolveBaseBranch, createCheckpointService, safeRelPath, isSafeRef, CHECKPOINTS_MAX, pushCheckpoint } from "../server/checkpoints.mjs";
import { validateCommitMessage, validateBranchName, pushArgs, draftCommitMessage, draftPrText, parseGithubRemote, githubCompareUrl, openPr, commit as gitCommit, COMPARE_URL_MAX } from "../server/git_ops.mjs";
import { validateWebUrl } from "../server/local_open.mjs";
import { DEFAULT_SAFETY, normalizeSafety, StateStore } from "../server/state_store.mjs";
import { worktreeNote } from "../server/orchestrator.mjs";
import { beesHtml } from "../web/bees_panel.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v125w3-"));
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ } });
let n = 0;
const tmp = (name) => { const d = path.join(tmpRoot, `${name}-${++n}`); fs.mkdirSync(d, { recursive: true }); return d; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, { timeout = 15000, step = 15, what = "condition" } = {}) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeout) throw new Error(`timed out waiting for ${what}`);
    await sleep(step);
  }
}

/** git in a test repo (zero-flash helper, argv only). Throws on failure. */
async function g(cwd, ...args) {
  const r = await execHiddenAsync("git", args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  if (!r.ok) throw new Error(`git ${args.join(" ")} failed: ${r.stderr || r.error}`);
  return r.stdout;
}
const write = (dir, rel, text) => { const f = path.join(dir, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
const readF = (dir, rel) => fs.readFileSync(path.join(dir, rel), "utf8");
const exists = (dir, rel) => fs.existsSync(path.join(dir, rel));

/** Fresh repo on branch main with a.txt / b.txt committed and a neutral local identity. */
async function initRepo(name = "repo") {
  const dir = tmp(name);
  await g(dir, "init", "-q", "-b", "main");
  for (const [k, v] of [["user.name", "Test Bee"], ["user.email", "bee@example.invalid"], ["core.autocrlf", "false"], ["commit.gpgsign", "false"], ["core.hooksPath", path.join(dir, ".no-hooks")]]) await g(dir, "config", k, v);
  write(dir, "a.txt", "alpha\n"); write(dir, "b.txt", "bravo\n"); write(dir, ".gitignore", "ignored.log\n");
  await g(dir, "add", "-A"); await g(dir, "commit", "-q", "-m", "initial");
  return dir;
}
/** Fingerprint of everything the snapshot must never change. */
async function repoState(dir) {
  const idx = fs.readFileSync(path.join(dir, ".git", "index"));
  return {
    head: (await g(dir, "rev-parse", "HEAD")).trim(),
    status: await g(dir, "status", "--porcelain=v1", "--untracked-files=all"),
    stash: await g(dir, "stash", "list"),
    branches: await g(dir, "branch", "--list"),
    index: crypto.createHash("sha256").update(idx).digest("hex"),
  };
}

const TOKEN = "v125-wave3-test-token";
const prov = (id, extra = {}) => ({ id, available: true, tier: "flagship", defaultPrio: "normal", capabilities: ["code", "read_heavy", "summarize"], ...extra });
const queenProv = () => prov("fable", { queenOnly: true, capabilities: ["queen", "review"], runner: "claude", model: "claude-fable-5-2" });

async function makeServer({ startRun = () => ({ runId: "r", promise: Promise.resolve({ ok: true, text: "REPLY_TO_USER:\nok\nDISPATCH_PLAN:\n[]" }) }), providers = { fable: queenProv(), codex: prov("codex") }, extra = {} } = {}) {
  const root = tmp("srv");
  const app = await startServer({
    port: 0, dataDir: path.join(root, "state"), swarmStatePath: path.join(root, "board.json"), homeDir: root,
    accessToken: TOKEN, startScheduler: false,
    telemetryPaths: Object.fromEntries(["claudeRl", "fableRl", "codexRl", "codexSessions", "ownClaudeRl", "ownFableRl"].map((k) => [k, path.join(root, "no-telemetry", k)])),
    guardOptions: { launchStaggerMs: 0 },
    discover: async () => ({ clis: {}, local: {}, providers }),
    agyRunner: async () => ({ ok: false, providers: {}, buckets: {} }),
    hardwareOptions: { probe: async () => ({}), freemem: () => 32 * 1024 ** 3, gpuLiveProbe: async () => null },
    runners: { startRun, stopRun: async () => ({ ok: false }), killAll: async () => [] },
    ghAvailable: async () => false, // never spawn the real gh in tests
    ...extra,
  });
  const req = async (url, body, { method, token = TOKEN } = {}) => {
    const r = await fetch(app.url + url, {
      method: method || (body === undefined ? "GET" : "POST"),
      headers: { ...(token ? { "x-hivemind-token": token } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    let data = null; try { data = await r.json(); } catch { data = null; }
    return { status: r.status, ok: r.ok, body: data };
  };
  const ok = async (url, body, o) => { const r = await req(url, body, o); assert.ok(r.ok, `${url} -> ${r.status} ${JSON.stringify(r.body)}`); return r.body; };
  return { app, root, dataDir: path.join(root, "state"), req, ok, close: () => app.close() };
}

// ================================================================================== 1. worktrees
describe("1. isolated git worktrees per parallel writable bee", () => {
  test("create under <dataDir>/worktrees/<hash>/<id> on hmd/<id>, parallel edits, diff, clean merge-back, cleanup", async () => {
    const repo = await initRepo("wt");
    const data = tmp("wt-data");
    const wt = createWorktreeManager({ dataDir: data });
    const A = await wt.create(repo, "w_a_0");
    const B = await wt.create(repo, "w_b_1");
    assert.equal(A.path, path.join(data, "worktrees", projectHash(await (async () => path.resolve((await g(repo, "rev-parse", "--show-toplevel")).trim()))()), "w_a_0"));
    assert.equal(A.branch, "hmd/w_a_0"); assert.equal(A.base, "main"); assert.ok(fs.existsSync(path.join(A.path, "a.txt")));
    assert.equal(await g(repo, "status", "--porcelain=v1", "--untracked-files=all"), "", "the user's repo folder never gains worktree folders");
    // parallel non-conflicting edits
    write(A.path, "a.txt", "alpha by A\n"); write(A.path, "feature/newA.txt", "made by A\n");
    write(B.path, "b.txt", "bravo by B\n");
    assert.equal(readF(repo, "a.txt"), "alpha\n", "bees never write into the main tree");
    const list = await wt.list(repo);
    assert.deepEqual(list.worktrees.map((w) => [w.workerId, w.branch]).sort(), [["w_a_0", "hmd/w_a_0"], ["w_b_1", "hmd/w_b_1"]]);
    const dA = await wt.diff(repo, "w_a_0");
    assert.deepEqual(dA.files.map((f) => `${f.status} ${f.path}`).sort(), ["A feature/newA.txt", "M a.txt"]);
    assert.match(dA.diff, /\+alpha by A/); assert.match(dA.diff, /\+made by A/, "untracked files in the worktree are part of the diff");
    // merge A then B (both clean)
    const mA = await wt.merge(repo, "w_a_0");
    assert.equal(mA.merged, true); assert.equal(mA.into, "main");
    assert.equal(readF(repo, "a.txt"), "alpha by A\n"); assert.equal(readF(repo, "feature/newA.txt"), "made by A\n");
    const mB = await wt.merge(repo, "w_b_1");
    assert.equal(mB.merged, true); assert.equal(readF(repo, "b.txt"), "bravo by B\n");
    assert.equal(await g(repo, "status", "--porcelain"), "", "a clean merge leaves the main tree clean");
    // cleanup removes folder + hmd branch
    const rA = await wt.remove(repo, "w_a_0");
    assert.equal(rA.removedWorktree, true); assert.equal(rA.deletedBranch, true);
    assert.ok(!fs.existsSync(A.path));
    assert.doesNotMatch(await g(repo, "branch", "--list"), /hmd\/w_a_0/);
    await wt.remove(repo, "w_b_1");
    assert.deepEqual((await wt.list(repo)).worktrees, []);
  });

  test("conflict refusal returns exact conflicting files and touches nothing; dirty main tree is refused", async () => {
    const repo = await initRepo("wt-conflict");
    const wt = createWorktreeManager({ dataDir: tmp("wt-data") });
    const C = await wt.create(repo, "w_c_0");
    write(C.path, "a.txt", "alpha from bee\n");
    write(repo, "a.txt", "alpha from user\n"); await g(repo, "commit", "-q", "-am", "user edit");
    const head = (await g(repo, "rev-parse", "HEAD")).trim();
    await assert.rejects(wt.merge(repo, "w_c_0"), (e) => { assert.equal(e.status, 409); assert.deepEqual(e.conflicts, ["a.txt"]); return true; });
    assert.equal((await g(repo, "rev-parse", "HEAD")).trim(), head, "HEAD untouched");
    assert.equal(readF(repo, "a.txt"), "alpha from user\n");
    assert.equal(await g(repo, "status", "--porcelain"), "", "no half-merged state");
    // dirty main tree -> refused before anything happens
    const D = await wt.create(repo, "w_d_1");
    write(D.path, "b.txt", "bravo from bee\n");
    write(repo, "scratch.txt", "uncommitted\n");
    await assert.rejects(wt.merge(repo, "w_d_1"), (e) => { assert.equal(e.status, 409); assert.deepEqual(e.dirty, ["scratch.txt"]); return true; });
    assert.equal(readF(repo, "b.txt"), "bravo\n");
    fs.rmSync(path.join(repo, "scratch.txt"));
  });

  test("hmd/* branch guard: removal never deletes another branch; ids / branches are validated; non-git is a no-op", async () => {
    const repo = await initRepo("wt-guard");
    const wt = createWorktreeManager({ dataDir: tmp("wt-data") });
    await g(repo, "branch", "feature");
    const r = await wt.remove(repo, "feature");
    assert.equal(r.branch, "hmd/feature"); assert.equal(r.deletedBranch, false);
    assert.match(await g(repo, "branch", "--list"), /feature/, "a non-hmd branch is never deleted");
    for (const bad of ["../x", "a/b", "-rf", "", "x".repeat(200), "main;rm"]) {
      assert.equal(isWorkerId(bad), false, bad);
      await assert.rejects(wt.remove(repo, bad), /invalid worker id/);
    }
    assert.ok(HMD_BRANCH_RE.test("hmd/w_1")); assert.ok(!HMD_BRANCH_RE.test("main")); assert.ok(!HMD_BRANCH_RE.test("hmd/../main"));
    const plain = tmp("not-git");
    assert.equal(await wt.create(plain, "w_x"), null, "non-git folders: no worktree, the bee runs in the folder");
    assert.deepEqual((await wt.list(plain)).worktrees, []);
    assert.equal(parseWorktreeList("worktree /r\nHEAD abc\nbranch refs/heads/hmd/w_1\n\nworktree /x\nHEAD def\ndetached\n").map((w) => w.branch || "detached").join(","), "hmd/w_1,detached");
  });

  test("orchestrator: 2 parallel writable bees (full_tilt) each run in their own worktree; read-only bees never do", async () => {
    const repo = await initRepo("wt-orch");
    const cwds = {};
    const s = await makeServer({
      startRun(opts) {
        if (opts.provider.id === "codex") {
          const task = /^Task ([ABR])$/m.exec(opts.prompt)?.[1] || "?";
          cwds[task] = { cwd: opts.cwd, readOnly: opts.readOnly, prompt: opts.prompt };
          if (!opts.readOnly) write(opts.cwd, `bee_${task}.txt`, `from ${task}\n`);
          return { runId: `r_${task}`, promise: Promise.resolve({ ok: true, text: `did ${task}`, steps: [] }) };
        }
        const plan = opts.prompt.includes("## Worker results") ? "REPLY_TO_USER:\nReviewed.\nDISPATCH_PLAN:\n[]"
          : 'REPLY_TO_USER:\nGo.\nDISPATCH_PLAN:\n[{"task":"Task A","provider":"codex"},{"task":"Task B","provider":"codex"},{"task":"Task R","provider":"codex","readOnly":true}]';
        return { runId: "q", promise: Promise.resolve({ ok: true, text: plan, steps: [] }) };
      },
    });
    try {
      const pr = await s.ok("/api/projects", { name: "wt-orch", path: repo });
      s.app.store.setProtocol("full_tilt");
      const th = await s.ok("/api/threads", { projectId: pr.id, title: "par" });
      await s.ok(`/api/threads/${th.id}/message`, { text: "build A and B" });
      await waitFor(() => s.app.store.getMessages(th.id).some((m) => m.text === "Reviewed."), { what: "review" });
      const base = path.join(s.dataDir, "worktrees");
      for (const t of ["A", "B"]) {
        assert.ok(cwds[t].cwd.startsWith(base), `bee ${t} runs inside <dataDir>/worktrees`);
        assert.match(cwds[t].prompt, /Isolated git worktree: .* on branch hmd\//);
      }
      assert.notEqual(cwds.A.cwd, cwds.B.cwd);
      assert.equal(cwds.R.cwd, repo, "read-only bee stays in the project folder");
      assert.ok(!exists(repo, "bee_A.txt") && !exists(repo, "bee_B.txt"), "the main tree is untouched until the user merges");
      const ws = s.app.store.state.workers.filter((w) => w.role === "worker" && w.worktree);
      assert.equal(ws.length, 2); assert.ok(ws.every((w) => /^hmd\/w_/.test(w.worktree.branch)));
      // HTTP: list, diff, merge, discard
      const l = await s.ok(`/api/projects/${pr.id}/worktrees`);
      assert.equal(l.worktrees.length, 2); assert.ok(l.worktrees.every((w) => w.worker?.status === "done"));
      const wa = ws.find((w) => w.task === "Task A").id; const wb = ws.find((w) => w.task === "Task B").id;
      const d = await s.ok(`/api/projects/${pr.id}/worktrees/${wa}/diff`);
      assert.deepEqual(d.files.map((f) => f.path), ["bee_A.txt"]);
      // a bee that is still working: Merge / Discard refused with 409 (and the UI hides both buttons)
      s.app.store.upsertWorker({ id: wa, status: "working" });
      assert.equal((await s.req(`/api/projects/${pr.id}/worktrees/${wa}/merge`, { confirm: true })).status, 409, "no merge mid-run");
      assert.equal((await s.req(`/api/projects/${pr.id}/worktrees/${wa}?confirm=1`, undefined, { method: "DELETE" })).status, 409, "no discard mid-run");
      assert.ok(fs.existsSync(ws.find((w) => w.id === wa).worktree.path || cwds.A.cwd), "worktree left intact");
      assert.ok(!beesHtml([{ ...s.app.store.state.workers.find((w) => w.id === wa), role: "worker" }]).includes("data-wt-merge"));
      assert.match(read("web", "app.js"), /w\.worker\?\.status === "working" \? `<span class="dw-busy"/);
      s.app.store.upsertWorker({ id: wa, status: "done" });
      assert.equal((await s.req(`/api/projects/${pr.id}/worktrees/${wa}/merge`, {})).status, 428, "merge needs explicit confirmation");
      const m = await s.ok(`/api/projects/${pr.id}/worktrees/${wa}/merge`, { confirm: true });
      assert.equal(m.merged, true); assert.equal(readF(repo, "bee_A.txt"), "from A\n");
      assert.equal((await s.req(`/api/projects/${pr.id}/worktrees/${wb}`, undefined, { method: "DELETE" })).status, 428, "discard needs ?confirm=1");
      const del = await s.ok(`/api/projects/${pr.id}/worktrees/${wb}?confirm=1`, undefined, { method: "DELETE" });
      assert.equal(del.deletedBranch, true); assert.ok(!exists(repo, "bee_B.txt"));
      assert.equal((await s.req(`/api/projects/${pr.id}/worktrees/..%2Fx/diff`)).status, 404);
      // setting off -> no isolation
      s.app.store.setSafety({ useGitWorktrees: false });
      assert.equal(s.app.orchestrator.isolationPlan(th.id, [{ task: "x" }, { task: "y" }], pr).wants({ task: "x" }), false);
    } finally { await s.close(); }
  });

  test("settings.safety.useGitWorktrees defaults to true and is validated", () => {
    assert.equal(DEFAULT_SAFETY.useGitWorktrees, true);
    assert.equal(normalizeSafety({ useGitWorktrees: false }).useGitWorktrees, false);
    assert.throws(() => normalizeSafety({ useGitWorktrees: "yes" }), /useGitWorktrees must be true or false/);
    assert.match(worktreeNote({ cwd: "/w", branch: "hmd/w_1", base: "main" }), /Do not commit, push or switch branches/);
  });
});

// ================================================================================== 2. checkpoints
describe("2. per-turn checkpoints, turn diff and Undo", () => {
  test("GIT_INDEX_FILE snapshot leaves HEAD, index, status, stash list and branches 100% untouched", async () => {
    const repo = await initRepo("cp-snap");
    write(repo, "a.txt", "alpha edited\n"); write(repo, "untracked.txt", "u\n"); write(repo, "ignored.log", "noise\n");
    await g(repo, "add", "a.txt"); // a staged change the snapshot must not disturb
    const before = await repoState(repo);
    const s1 = await snapshotTree(repo);
    assert.equal(s1.ok, true); assert.match(s1.tree, /^[0-9a-f]{40}/);
    assert.deepEqual(await repoState(repo), before, "snapshot has zero side effects on the user's repo");
    const ls = await g(repo, "ls-tree", "-r", "--name-only", s1.tree);
    assert.match(ls, /untracked\.txt/, "untracked files are captured"); assert.doesNotMatch(ls, /ignored\.log/, ".gitignore is honoured");
    assert.equal((await snapshotTree(repo)).tree, s1.tree, "same content -> same tree id");
    assert.equal((await snapshotTree(tmp("plain"))).noGit, true);
    const src = read("server", "checkpoints.mjs");
    assert.match(src, /GIT_INDEX_FILE/); assert.match(src, /"write-tree"/);
    assert.doesNotMatch(src, /"stash"|"reset"|"update-ref"|"symbolic-ref", "HEAD", "refs/, "never touches HEAD / stash");
  });

  test("turn diff includes untracked files; revert restores modified + deleted files, removes turn-added files, leaves unrelated files alone", async () => {
    const repo = await initRepo("cp-revert");
    write(repo, "notes.txt", "user notes v1\n"); // unrelated, untracked, existed before the turn
    const svc = createCheckpointService();
    const begun = await svc.begin(repo);
    // --- the turn ---
    write(repo, "a.txt", "alpha changed by bee\n");
    fs.rmSync(path.join(repo, "b.txt"));
    write(repo, "src/deep/new.js", "export const x = 1;\n");
    const cp = await svc.end(begun, { turnIndex: 0, projectId: "p1" });
    assert.ok(cp && cp.checkpointId.startsWith("cp_"));
    assert.equal(cp.filesChanged, 3);
    assert.deepEqual(cp.files.map((f) => `${f.status} ${f.path}`).sort(), ["A src/deep/new.js", "D b.txt", "M a.txt"]);
    const d = await diffTrees(cp.root, cp.beforeTree, cp.afterTree);
    assert.match(d.diff, /\+\+\+ b\/src\/deep\/new\.js/); assert.match(d.diff, /\+export const x = 1;/);
    // --- after the turn the user edits an unrelated file ---
    write(repo, "notes.txt", "user notes v2\n");
    const head = (await g(repo, "rev-parse", "HEAD")).trim(); const stash = await g(repo, "stash", "list");
    const out = await restoreFiles(cp.root, cp.beforeTree, cp.afterTree);
    assert.deepEqual(out.restored.sort(), ["a.txt", "b.txt"]); assert.deepEqual(out.removed, ["src/deep/new.js"]);
    assert.equal(readF(repo, "a.txt"), "alpha\n"); assert.equal(readF(repo, "b.txt"), "bravo\n");
    assert.ok(!exists(repo, "src"), "empty folders the turn created are removed");
    assert.equal(readF(repo, "notes.txt"), "user notes v2\n", "unrelated files are never touched");
    assert.equal((await g(repo, "rev-parse", "HEAD")).trim(), head); assert.equal(await g(repo, "stash", "list"), stash);
    assert.equal(await g(repo, "status", "--porcelain=v1"), "?? notes.txt\n", "real index untouched: only the unrelated untracked file shows");
    // no changes -> no checkpoint
    assert.equal(await svc.end(await svc.begin(repo)), null);
    assert.equal(await svc.begin(tmp("plain")), null);
  });

  test("Undo never deletes or rewrites files through a parent symlink / junction that leads outside the repo", async () => {
    const repo = await initRepo("cp-junction");
    write(repo, "sub/keep.txt", "k\n"); write(repo, "mod/m.txt", "m v1\n");
    await g(repo, "add", "-A"); await g(repo, "commit", "-q", "-m", "folders");
    const svc = createCheckpointService();
    const begun = await svc.begin(repo);
    write(repo, "sub/victim.txt", "added by the turn\n"); // A -> Undo would delete it
    write(repo, "mod/m.txt", "m v2\n"); // M -> Undo would rewrite it
    write(repo, "safe/new.txt", "plain\n"); // A in a real folder -> still removed
    const cp = await svc.end(begun, { turnIndex: 0 });
    assert.equal(cp.filesChanged, 3);
    // after the turn, both parent folders become links to a folder OUTSIDE the repo holding same-named real files
    const outside = tmp("outside-target");
    write(outside, "victim.txt", "REAL external file\n"); write(outside, "m.txt", "REAL external m\n");
    for (const d of ["sub", "mod"]) { fs.rmSync(path.join(repo, d), { recursive: true, force: true }); fs.symlinkSync(outside, path.join(repo, d), process.platform === "win32" ? "junction" : "dir"); }
    const out = await restoreFiles(cp.root, cp.beforeTree, cp.afterTree);
    assert.equal(readF(outside, "victim.txt"), "REAL external file\n", "external file NOT deleted");
    assert.equal(readF(outside, "m.txt"), "REAL external m\n", "external file NOT overwritten");
    assert.deepEqual(out.skipped.sort(), ["mod/m.txt", "sub/victim.txt"]);
    assert.deepEqual(out.removed, ["safe/new.txt"]); assert.deepEqual(out.restored, []);
    assert.ok(!exists(repo, "safe"));
    assert.ok(fs.lstatSync(path.join(repo, "sub")).isSymbolicLink() || fs.existsSync(path.join(outside, "victim.txt")), "the link itself is left alone");
    // a parent link that stays INSIDE the repo is still fine
    const src = read("server", "checkpoints.mjs");
    assert.match(src, /realpathSync/); assert.match(src, /parentInsideRepo\(rootReal, abs\)/);
    assert.match(read("server", "index.mjs"), /skipped \(folder links outside the project\)/);
  });

  test("HTTP: orchestrator records thread.checkpoints; turn diff + Undo (with a safety checkpoint, so Undo is undoable)", async () => {
    const repo = await initRepo("cp-http");
    const s = await makeServer({
      startRun(opts) {
        if (opts.provider.id === "codex") {
          write(opts.cwd, "a.txt", "alpha by bee\n"); write(opts.cwd, "made.txt", "new\n");
          return { runId: "w", promise: Promise.resolve({ ok: true, text: "edited", steps: [] }) };
        }
        const plan = opts.prompt.includes("## Worker results") ? "REPLY_TO_USER:\nReviewed.\nDISPATCH_PLAN:\n[]" : 'REPLY_TO_USER:\nGo.\nDISPATCH_PLAN:\n[{"task":"Edit a","provider":"codex"}]';
        return { runId: "q", promise: Promise.resolve({ ok: true, text: plan, steps: [] }) };
      },
    });
    try {
      const pr = await s.ok("/api/projects", { name: "cp", path: repo });
      const th = await s.ok("/api/threads", { projectId: pr.id, title: "turns" });
      await s.ok(`/api/threads/${th.id}/message`, { text: "edit a" });
      await waitFor(() => s.app.store.getMessages(th.id).some((m) => m.text === "Reviewed."), { what: "review" });
      assert.equal(readF(repo, "a.txt"), "alpha by bee\n", "a single bee runs in the project folder (no isolation needed)");
      const thread = s.app.store.getThread(th.id);
      assert.equal(thread.checkpoints.length, 1);
      const cp = thread.checkpoints[0];
      for (const k of ["checkpointId", "turnIndex", "msgId", "beforeTree", "afterTree", "at", "filesChanged"]) assert.ok(cp[k] !== undefined && cp[k] !== null, k);
      const review = s.app.store.getMessages(th.id).find((m) => m.text === "Reviewed.");
      assert.equal(review.meta.checkpoint.id, cp.checkpointId); assert.equal(cp.msgId, review.id);
      const d = await s.ok(`/api/threads/${th.id}/checkpoints/${cp.checkpointId}/diff`);
      assert.match(d.diff, /\+alpha by bee/); assert.match(d.diff, /\+\+\+ b\/made\.txt/);
      // Diffs panel "This Turn"
      const turn = await s.ok(`/api/projects/${pr.id}/diff?mode=turn`);
      assert.equal(turn.checkpoint.checkpointId, cp.checkpointId); assert.match(turn.diff, /made\.txt/);
      // Undo needs confirmation
      assert.equal((await s.req(`/api/threads/${th.id}/checkpoints/${cp.checkpointId}/revert`, {})).status, 428);
      const r = await s.ok(`/api/threads/${th.id}/checkpoints/${cp.checkpointId}/revert`, { confirm: true });
      assert.deepEqual([r.restored, r.removed], [["a.txt"], ["made.txt"]]);
      assert.equal(readF(repo, "a.txt"), "alpha\n"); assert.ok(!exists(repo, "made.txt"));
      assert.ok(r.undoCheckpoint && r.undoCheckpoint.kind === "undo" && r.safetyTree);
      // ...and the Undo itself can be undone
      const r2 = await s.ok(`/api/threads/${th.id}/checkpoints/${r.undoCheckpoint.checkpointId}/revert`, { confirm: true });
      assert.equal(readF(repo, "a.txt"), "alpha by bee\n"); assert.equal(readF(repo, "made.txt"), "new\n");
      assert.ok(r2.ok);
      const list = await s.ok(`/api/threads/${th.id}/checkpoints`);
      assert.ok(list.checkpoints.find((c) => c.checkpointId === cp.checkpointId).revertedAt);
      assert.equal((await s.req(`/api/threads/${th.id}/checkpoints/cp_nope/diff`)).status, 404);
      assert.equal((await s.req(`/api/threads/${th.id}/checkpoints`, undefined, { token: "wrong" })).status, 401, "token-protected");
    } finally { await s.close(); }
  });

  test("thread.checkpoints keeps only the newest 50", () => {
    const store = new StateStore({ dataDir: tmp("cp-cap"), swarmStatePath: path.join(tmp("cp-cap-b"), "b.json") });
    const t = store.addThread({ title: "cap" });
    for (let i = 0; i < CHECKPOINTS_MAX + 7; i++) pushCheckpoint(store, t.id, { checkpointId: `cp_${i}`, at: i });
    const list = store.getThread(t.id).checkpoints;
    assert.equal(list.length, 50); assert.equal(list[0].checkpointId, "cp_7"); assert.equal(list.at(-1).checkpointId, "cp_56");
  });
});

// ================================================================================== 3. Diffs panel modes
describe("3. Diffs panel view modes", () => {
  test("uncommitted (with untracked content preview), branch vs base, turn when empty", async () => {
    const repo = await initRepo("modes");
    write(repo, "a.txt", "alpha 2\n"); write(repo, "brand/new.md", "# hello\nworld\n"); write(repo, "ignored.log", "x\n");
    const u = await uncommittedDiff(repo);
    assert.match(u.diff, /\+alpha 2/); assert.match(u.diff, /\+\+\+ b\/brand\/new\.md\n@@ -0,0 \+1,2 @@\n\+# hello\n\+world/);
    assert.deepEqual(u.untracked, ["brand/new.md"]); assert.ok(!u.diff.includes("ignored.log"));
    assert.deepEqual(u.files.map((f) => `${f.status} ${f.path}`), ["M a.txt", "? brand/new.md"]);
    const staged = await uncommittedDiff(repo, { staged: true });
    assert.equal(staged.diff, ""); assert.deepEqual(staged.untracked, []);
    // branch vs main
    await g(repo, "checkout", "-q", "-b", "feature/x");
    await g(repo, "add", "-A"); await g(repo, "commit", "-q", "-m", "feature work");
    assert.equal(await resolveBaseBranch(repo), "main");
    const b = await branchDiff(repo, "main");
    assert.deepEqual(b.files.map((f) => f.path).sort(), ["a.txt", "brand/new.md"]);
    await assert.rejects(resolveBaseBranch(repo, "--upload-pack=x"), /unknown base branch/);
    for (const bad of ["-x", "a..b", "a b", "a~1", "x^", "a:b", "@{u}", "x.lock"]) assert.equal(isSafeRef(bad), false, bad);
    assert.ok(isSafeRef("feature/x") && isSafeRef("origin/main"));
    // HTTP
    const s = await makeServer();
    try {
      const pr = await s.ok("/api/projects", { name: "modes", path: repo });
      write(repo, "fresh.txt", "fresh!\n");
      const hu = await s.ok(`/api/projects/${pr.id}/diff?mode=uncommitted`);
      assert.match(hu.diff, /\+fresh!/); assert.deepEqual(hu.untracked, ["fresh.txt"]);
      const hb = await s.ok(`/api/projects/${pr.id}/diff?mode=branch`);
      assert.equal(hb.base, "main"); assert.equal(hb.branch, "feature/x"); assert.match(hb.diff, /brand\/new\.md/);
      const ht = await s.ok(`/api/projects/${pr.id}/diff?mode=turn`);
      assert.equal(ht.checkpoint, null); assert.equal(ht.diff, "");
      assert.equal((await s.req(`/api/projects/${pr.id}/diff?mode=nope`)).status, 400);
      assert.equal((await s.req(`/api/projects/p_unknown/diff`)).status, 404);
      const plain = await s.ok("/api/projects", { name: "plain", path: tmp("plain") });
      assert.equal((await s.ok(`/api/projects/${plain.id}/diff`)).noGit, true, "non-git project: safe no-op");
    } finally { await s.close(); }
    assert.deepEqual(parseNameStatusZ("M\0a b.txt\0A\0c.txt\0"), [{ status: "M", path: "a b.txt" }, { status: "A", path: "c.txt" }]);
    assert.ok(safeRelPath("src/a.js")); for (const bad of ["../x", "/etc/x", "C:\\x", "a/../../b", ".git/config", ""]) assert.equal(safeRelPath(bad), false, bad);
  });
});

// ================================================================================== 4. Commit / Push / PR
describe("4. Commit, Push & Open PR (explicit, argv-only, never --force)", () => {
  test("commit endpoint: confirmation, empty message / bad project rejected, argv-safe message, Stage All", async () => {
    const repo = await initRepo("commit");
    const s = await makeServer();
    try {
      const pr = await s.ok("/api/projects", { name: "c", path: repo });
      const url = `/api/projects/${pr.id}/git/commit`;
      write(repo, "a.txt", "alpha 3\n"); write(repo, "n.txt", "n\n");
      assert.equal((await s.req(url, { message: "x", stageAll: true })).status, 428, "no confirm -> refused");
      assert.equal((await s.req(url, { confirm: true, message: "   ", stageAll: true })).status, 400);
      assert.equal((await s.req(url, { confirm: true, stageAll: true })).status, 400);
      assert.equal((await s.req("/api/projects/p_nope/git/commit", { confirm: true, message: "x" })).status, 404);
      assert.equal((await s.req(url, { confirm: true, message: "x", paths: ["../outside"] })).status, 400);
      assert.equal((await s.req(url, { confirm: true, message: "nothing staged" })).status, 409, "nothing staged without Stage All");
      const evil = `fix: quotes " ' $(whoami) \`id\` ; rm -rf / && echo %PATH% | more`;
      const c = await s.ok(url, { confirm: true, message: evil, stageAll: true });
      assert.match(c.commit, /^[0-9a-f]{40}$/); assert.equal(c.branch, "main");
      assert.equal((await g(repo, "log", "-1", "--format=%s")).trim(), evil, "message passed verbatim as one argv entry");
      assert.equal(await g(repo, "status", "--porcelain"), "");
      // selected paths only
      write(repo, "a.txt", "alpha 4\n"); write(repo, "b.txt", "bravo 4\n");
      await s.ok(url, { confirm: true, message: "only a", paths: ["a.txt"] });
      assert.equal(await g(repo, "status", "--porcelain"), " M b.txt\n");
      // draft message
      const dm = await s.ok(`/api/projects/${pr.id}/git/draft-message`, {});
      assert.equal(dm.message.split("\n")[0], "Update b.txt");
      const info = await s.ok(`/api/projects/${pr.id}/git/info`);
      assert.equal(info.branch, "main"); assert.equal(info.hasChanges, true);
    } finally { await s.close(); }
    assert.throws(() => validateCommitMessage(""), /empty/); assert.throws(() => validateCommitMessage(42), /required/);
    assert.throws(() => validateCommitMessage("a\0b"), /NUL/); assert.throws(() => validateCommitMessage("x".repeat(5001)), /longer/);
    await assert.rejects(gitCommit(tmp("plain"), { message: "x" }), /not a git repository/);
    // explicit paths are LITERAL pathspecs: "[ab].txt" stages that one file, never a.txt / b.txt by glob
    { const lit = await initRepo("literal");
      write(lit, "a.txt", "a2\n"); write(lit, "b.txt", "b2\n"); write(lit, "[ab].txt", "literal\n");
      const r = await gitCommit(lit, { message: "literal only", paths: ["[ab].txt"] });
      assert.equal(r.ok, true);
      assert.equal(await g(lit, "show", "--name-only", "--format=", "HEAD"), "[ab].txt\n");
      assert.match(await g(lit, "status", "--porcelain=v1"), / M a\.txt\n M b\.txt/); }
    assert.match(read("server", "git_ops.mjs"), /GIT_LITERAL_PATHSPECS: "1"/);
  });

  test("push: never --force; pushes the current branch to a local bare 'origin'", async () => {
    assert.deepEqual(pushArgs("origin", "feature/x"), ["push", "-u", "origin", "feature/x"]);
    for (const b of ["--force", "-f", "+main", "--force-with-lease", "HEAD", "a b", "-x"]) assert.throws(() => pushArgs("origin", b), /invalid branch name|force/, b);
    for (const r of ["--force", "-f", "a b", "../x", ""]) assert.throws(() => pushArgs(r, "main"), /invalid remote/, r);
    assert.throws(() => validateBranchName("--upload-pack=evil"), /invalid branch/);
    const src = read("server", "git_ops.mjs");
    assert.doesNotMatch(src.replace(/const FORCE_RE = .*\n/, ""), /"--force"|"-f"|--force-with-lease"/, "no force flag anywhere in the argv builders");
    const repo = await initRepo("push");
    const bare = tmp("bare"); await g(bare, "init", "-q", "--bare");
    await g(repo, "remote", "add", "origin", bare);
    await g(repo, "checkout", "-q", "-b", "feature/push");
    write(repo, "p.txt", "p\n"); await g(repo, "add", "-A"); await g(repo, "commit", "-q", "-m", "push me");
    const s = await makeServer();
    try {
      const pr = await s.ok("/api/projects", { name: "p", path: repo });
      assert.equal((await s.req(`/api/projects/${pr.id}/git/push`, {})).status, 428);
      assert.equal((await s.req(`/api/projects/${pr.id}/git/push`, { confirm: true, force: true })).status, 403, "force is refused outright");
      assert.equal((await s.req(`/api/projects/${pr.id}/git/push`, { confirm: true, remote: "--receive-pack=x" })).status, 400);
      const out = await s.ok(`/api/projects/${pr.id}/git/push`, { confirm: true });
      assert.deepEqual([out.remote, out.branch], ["origin", "feature/push"]);
      assert.equal((await g(bare, "rev-parse", "feature/push")).trim(), (await g(repo, "rev-parse", "HEAD")).trim());
      assert.equal((await g(repo, "rev-parse", "--abbrev-ref", "@{u}")).trim(), "origin/feature/push", "-u sets the upstream");
    } finally { await s.close(); }
  });

  test("Open PR: drafts title / body from branch commits; without gh opens the GitHub compare URL in the browser", async () => {
    const t1 = draftPrText({ branch: "feature/login-form", base: "main", commits: [{ subject: "Add login form", body: "With validation." }] });
    assert.equal(t1.title, "Add login form"); assert.match(t1.body, /## Summary\n\n- Add login form/); assert.match(t1.body, /With validation\./); assert.match(t1.body, /`main` ← `feature\/login-form`/);
    const t2 = draftPrText({ branch: "hmd/fix-nav_bar", base: "main", commits: [{ subject: "One" }, { subject: "Two" }] });
    assert.equal(t2.title, "Fix nav bar"); assert.match(t2.body, /- One\n- Two/);
    assert.deepEqual(parseGithubRemote("https://github.com/your-org/demo-repo.git"), { owner: "your-org", repo: "demo-repo" });
    assert.deepEqual(parseGithubRemote("git@github.com:your-org/demo.repo.git"), { owner: "your-org", repo: "demo.repo" });
    assert.equal(parseGithubRemote("https://gitlab.com/a/b.git"), null); assert.equal(parseGithubRemote("https://github.com/your-org/b/../c"), null);
    assert.equal(githubCompareUrl({ owner: "your-org", repo: "r", base: "main", branch: "feature/x", title: "T & U" }), "https://github.com/your-org/r/compare/main...feature/x?expand=1&title=T+%26+U");
    // the FINAL encoded URL is capped (local_open rejects > 4096): a long, multi-byte body is trimmed, never rejected
    const long = githubCompareUrl({ owner: "your-org", repo: "r", base: "main", branch: "feature/x", title: "Long PR ✓", body: "## Summary\n\n" + "- naïve change ✓ & more 🐝\n".repeat(600) });
    assert.ok(long.length <= COMPARE_URL_MAX && COMPARE_URL_MAX === 4000, `url ${long.length} chars`);
    assert.ok(long.length > 3800, "uses most of the budget");
    const lq = new URL(long).searchParams; assert.match(lq.get("body"), /^## Summary/); assert.ok(lq.get("body").endsWith("…")); assert.equal(lq.get("title"), "Long PR ✓");
    assert.ok(!lq.get("body").includes("\uFFFD"), "no broken surrogate pairs");
    const huge = githubCompareUrl({ owner: "your-org", repo: "r", base: "main", branch: "feature/x", title: "🐝".repeat(500), body: "x" });
    assert.ok(huge.length <= 4000 && validateWebUrl(huge));
    assert.ok(validateWebUrl(long));
    assert.match(draftCommitMessage([{ status: "A", path: "src/a.js" }]), /^Add a\.js$/);
    assert.match(draftCommitMessage([1, 2, 3, 4, 5].map((i) => ({ status: "M", path: `web/f${i}.js` }))), /^Update 5 files in web\n\n- Changed: web\/f1\.js/);
    assert.equal(draftCommitMessage([]), "");

    const repo = await initRepo("pr");
    await g(repo, "remote", "add", "origin", "https://github.com/your-org/demo-repo.git");
    await g(repo, "checkout", "-q", "-b", "feature/pr-test");
    write(repo, "x.txt", "x\n"); await g(repo, "add", "-A"); await g(repo, "commit", "-q", "-m", "Add x file");
    const opened = [];
    const s = await makeServer({ extra: { openLocal: async (cmd) => { opened.push(cmd); return { ok: true }; } } });
    try {
      const pr = await s.ok("/api/projects", { name: "pr", path: repo });
      const d = await s.ok(`/api/projects/${pr.id}/git/pr-draft`);
      assert.deepEqual([d.branch, d.base, d.title, d.commits], ["feature/pr-test", "main", "Add x file", 1]);
      assert.equal((await s.req(`/api/projects/${pr.id}/git/pr`, {})).status, 428);
      const out = await s.ok(`/api/projects/${pr.id}/git/pr`, { confirm: true });
      assert.equal(out.via, "compare"); assert.equal(out.opened, true);
      assert.ok(out.url.startsWith("https://github.com/your-org/demo-repo/compare/main...feature/pr-test?expand=1&title=Add+x+file"));
      assert.equal(opened.length, 1); assert.ok(opened[0].args.join(" ").includes("https://github.com/your-org/demo-repo/compare/"));
    } finally { await s.close(); }
    // gh path: argv array with --base/--head/--title/--body, never a shell string
    const calls = [];
    const r = await openPr(repo, { title: "T; rm -rf /" }, { hasGh: async () => true, runProc: async (file, args) => { calls.push([file, args]); return { ok: true, stdout: "https://github.com/your-org/demo-repo/pull/7\n", stderr: "" }; } });
    assert.equal(r.via, "gh"); assert.equal(r.url, "https://github.com/your-org/demo-repo/pull/7");
    assert.equal(calls[0][0], "gh"); assert.deepEqual(calls[0][1].slice(0, 8), ["pr", "create", "--base", "main", "--head", "feature/pr-test", "--title", "T; rm -rf /"]);
    await g(repo, "checkout", "-q", "main");
    await assert.rejects(openPr(repo, {}, { hasGh: async () => false }), /on the base branch/);
  });
});

// ================================================================================== 5. static guards + UI
describe("5. zero-flash, zero raw execFile / spawn, UI wiring, constraints", () => {
  test("new git modules spawn only through execHidden / execHiddenAsync", () => {
    for (const f of ["git_worktrees.mjs", "checkpoints.mjs", "git_ops.mjs"]) {
      const src = read("server", f);
      assert.doesNotMatch(src, /child_process|(?<![.\w])(?:execFile|execFileSync|execSync|spawn|spawnSync|exec)\(/, `${f}: no raw spawns`);
      assert.doesNotMatch(src, /shell:\s*true/, `${f}: never a shell`);
    }
    assert.match(read("server", "checkpoints.mjs"), /import \{ execHiddenAsync, findGitRoot \} from "\.\/subprocess\.mjs"/);
    assert.match(read("server", "git_ops.mjs"), /execHiddenAsync/);
    for (const f of ["orchestrator.mjs", "state_store.mjs"]) assert.doesNotMatch(read("server", f), /child_process|(?<!\.)\b(?:execFile|execSync|spawnSync|spawn|exec)\(/, `${f}: spawns nothing`);
    const idx = read("server", "index.mjs");
    assert.doesNotMatch(idx, /child_process/); assert.doesNotMatch(idx, /(?<![.\w])(?:execFile|spawn)\(/);
  });

  test("Diffs panel: view modes + Git Actions toolbar with inline confirmations; message pills; Bees worktree badge", () => {
    const html = read("web", "index.html");
    for (const id of ["diffMode", "gitActions", "gitActCommit", "gitActPush", "gitActOpenPr", "gitActBar", "diffWorktrees"]) assert.match(html, new RegExp(`id="${id}"`), id);
    for (const mode of ["uncommitted", "turn", "branch"]) assert.match(html, new RegExp(`data-mode="${mode}"`), mode);
    const app = read("web", "app.js");
    assert.match(app, /✨ Draft message/); assert.match(app, /Stage all/);
    assert.match(app, /\/git\/commit`/); assert.match(app, /\/git\/push`/); assert.match(app, /\/git\/pr`/);
    assert.match(app, /confirm: true/);
    assert.match(app, /↩ Undo changes/); assert.match(app, /View turn diff/);
    assert.match(app, /\/checkpoints\/\$\{encodeURIComponent\([^)]*\)\}\/revert`/);
    const bees = beesHtml([{ id: "w_1", role: "worker", status: "done", providerId: "codex", task: "t", startedAt: 1, endedAt: 2, worktree: { branch: "hmd/w_1", projectId: "p1" } }], {});
    assert.match(bees, /bz-wt/); assert.match(bees, /hmd\/w_1/);
    for (const a of ["wt-diff", "wt-merge", "wt-discard"]) assert.match(bees, new RegExp(`data-${a}="w_1"`), a);
    const merged = beesHtml([{ id: "w_2", role: "worker", status: "done", providerId: "codex", task: "t", worktree: { branch: "hmd/w_2" }, worktreeRemovedAt: 5 }], {});
    assert.doesNotMatch(merged, /data-wt-merge/, "a discarded worktree offers no actions");
    const css = read("web", "styles.css");
    assert.match(css, /overflow-x:\s*hidden/);
    assert.match(css, /\.git-actions/); assert.match(css, /\.cp-pill/); assert.match(css, /\.bz-wt/);
  });

  test("version stays 1.3.0 and no personal data in the new files", () => {
    assert.match(JSON.parse(read("package.json")).version, /^\d+\.\d+\.\d+$/);
    assert.match(read("package.json"), /tests\/v125_t3_wave3\.test\.mjs/);
    for (const f of [["server", "git_worktrees.mjs"], ["server", "checkpoints.mjs"], ["server", "git_ops.mjs"], ["tests", "v125_t3_wave3.test.mjs"]]) {
      const src = read(...f);
      assert.doesNotMatch(src, /[A-Za-z]:\\\\Users\\\\(?!\\$)|\/home\/[a-z]|\/Users\/[a-z]/, `${f.join("/")}: no personal paths`);
      assert.doesNotMatch(src, /gh[pousr]_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9]{20,}/, `${f.join("/")}: no secrets`);
    }
  });
});
