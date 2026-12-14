// v1.2.26 deep audit R2-B: scheduler (DST / clock jumps / stagger re-check / stop / broken records),
// checkpoints (inherited GIT_* env, ref-name rules) and git worktrees (failed-add rollback, locked remove, unicode
// conflict names). Self-contained: own temp dirs (removed in after()), throwaway git repos with local identity.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { computeNextRun, createScheduler } from "../../server/scheduler.mjs";
import { snapshotTree, isSafeRef } from "../../server/checkpoints.mjs";
import { validateBranchName } from "../../server/git_ops.mjs";
import { createWorktreeManager } from "../../server/git_worktrees.mjs";

const MIN = 60_000;
const temps = [];
const mkTemp = (prefix) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); temps.push(d); return d; };

const GIT_ENV = (() => {
  const e = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  for (const k of Object.keys(e)) if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|COMMON_DIR)$/i.test(k)) delete e[k];
  return e;
})();
const g = (cwd, ...args) => execFileSync("git", args, { cwd, env: GIT_ENV, windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const gOk = (cwd, ...args) => { try { g(cwd, ...args); return true; } catch { return false; } };
function mkRepo(prefix = "hmd-r2b-repo-") {
  const d = mkTemp(prefix);
  g(d, "init", "-q", "-b", "main");
  g(d, "config", "user.name", "Test User");
  g(d, "config", "user.email", "test@example.invalid");
  g(d, "config", "commit.gpgsign", "false");
  g(d, "config", "core.hooksPath", ".git/hooks");
  fs.writeFileSync(path.join(d, "base.txt"), "base\n");
  g(d, "add", "-A");
  g(d, "commit", "-q", "-m", "init");
  return d;
}

function withTZ(tz, fn) {
  const prev = process.env.TZ;
  process.env.TZ = tz;
  try { return fn(); } finally { if (prev === undefined) delete process.env.TZ; else process.env.TZ = prev; }
}

function mkStore() {
  const threads = [];
  return {
    state: { threads, priorities: {} },
    getProtocol: () => "normal",
    getProject: () => null,
    addThread: ({ projectId, title }) => { const th = { id: `thr_${threads.length + 1}`, projectId: projectId || null, title }; threads.push(th); return th; },
    updateThread: (id, patch) => Object.assign(threads.find((x) => x.id === id), patch),
    setPermission: () => {},
    addMessage: () => {},
  };
}
function mkSched({ now, sleep = null, tasks = null }) {
  const dataDir = mkTemp("hmd-r2b-sched-");
  if (tasks) fs.writeFileSync(path.join(dataDir, "scheduled_tasks.json"), JSON.stringify(tasks));
  const sent = [];
  const orchestrator = { handleMessage: async (id, text) => { sent.push(text); return { ok: true }; } };
  const s = createScheduler({ store: mkStore(), dataDir, orchestrator, clock: () => now.v, sleep, staggerMs: 1000 });
  return { s, sent, dataDir };
}
const rawTask = (id, extra = {}) => ({ id, title: id, prompt: `prompt ${id}`, target: "", permissionMode: "inherit", projectId: null, enabled: true,
  overrideSave: false, createdAt: 0, updatedAt: 0, lastRunAt: null, lastStatus: null, lastThreadId: null, lastError: null, runCount: 0, history: [], ...extra });

describe("R2-B. scheduler + checkpoints + worktrees: DST cron, clock jumps, stagger/stop races, broken records, GIT_* env, ref rules, worktree leak cleanup", () => {
  after(() => { for (const d of temps) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }); } catch { /* best effort */ } } });

  test("cron fixed-hour job fires exactly once on DST fall-back and spring-forward days", () => {
    withTZ("America/New_York", () => {
      const walk = (cron, fromIso, n) => { let t = Date.parse(fromIso); const out = []; for (let i = 0; i < n; i++) { t = computeNextRun({ kind: "cron", cron }, t); out.push(t); } return out; };
      // fall back 2026-11-01: 01:30 happens twice (EDT then EST); must fire once that day
      const fb = walk("30 1 * * *", "2026-11-01T00:00:00-04:00", 2);
      assert.equal(fb[0], Date.parse("2026-11-01T01:30:00-04:00"));
      assert.equal(fb[1], Date.parse("2026-11-02T01:30:00-05:00"), "no second 01:30 (EST) run on the fall-back day");
      // spring forward 2026-03-08: 02:30 never exists; must still fire once that day (right after the jump)
      const sf = walk("30 2 * * *", "2026-03-08T00:00:00-05:00", 2);
      assert.equal(sf[0], Date.parse("2026-03-08T03:00:00-04:00"), "skipped wall time fires at the first instant after the jump");
      assert.equal(sf[1], Date.parse("2026-03-09T02:30:00-04:00"));
      // wildcard-hour jobs keep following real elapsed time across fall-back (no hole)
      assert.equal(computeNextRun({ kind: "cron", cron: "30 * * * *" }, Date.parse("2026-11-01T01:30:00-04:00")), Date.parse("2026-11-01T01:30:00-05:00"));
    });
  });

  test("a stored schedule that no longer validates disables the task instead of re-firing every tick", async () => {
    const now = { v: Date.UTC(2026, 5, 1, 12, 0) };
    const { s, sent } = mkSched({ now, tasks: [rawTask("legacy", { schedule: { kind: "interval", everyMinutes: 1 }, nextRunAt: now.v - MIN, history: undefined, runCount: undefined })] });
    await s.tick();
    now.v += 15_000; await s.tick();
    now.v += 15_000; await s.tick();
    assert.equal(sent.length, 1, "ran once, not on every tick");
    const t = s.list()[0];
    assert.equal(t.enabled, false);
    assert.equal(t.nextRunAt, null);
    assert.match(t.lastError || "", /Schedule disabled/);
    assert.equal(t.runCount, 1);
    assert.equal(t.history.length, 1);
  });

  test("a task Run-Now'd while waiting for its stagger turn is not fired a second time", async () => {
    const now = { v: Date.UTC(2026, 5, 1, 12, 0) };
    let sched;
    const sleep = async () => { await sched.run("b"); }; // user clicks Run Now on b while it waits its stagger turn
    const due = { schedule: { kind: "interval", everyMinutes: 60 } };
    const { s, sent } = mkSched({ now, sleep, tasks: [rawTask("a", { ...due, nextRunAt: now.v - 2 * MIN }), rawTask("b", { ...due, nextRunAt: now.v - MIN })] });
    sched = s;
    await s.tick();
    assert.deepEqual(sent, ["prompt a", "prompt b"], "b ran exactly once (manual run), not again by the staggered tick");
  });

  test("stop() cancels staggered runs still waiting for their turn", async () => {
    const now = { v: Date.UTC(2026, 5, 1, 12, 0) };
    let sched;
    const sleep = async () => { sched.stop(); };
    const due = { schedule: { kind: "interval", everyMinutes: 60 } };
    const { s, sent } = mkSched({ now, sleep, tasks: [rawTask("a", { ...due, nextRunAt: now.v - 2 * MIN }), rawTask("b", { ...due, nextRunAt: now.v - MIN })] });
    sched = s;
    await s.tick();
    assert.deepEqual(sent, ["prompt a"], "b must not launch after stop()");
    assert.ok(s.list().find((t) => t.id === "b").nextRunAt <= now.v, "b stays due for the next start()");
  });

  test("wall clock jumping backwards does not stall an interval task; garbage nextRunAt is repaired", async () => {
    const T = Date.UTC(2026, 5, 1, 12, 0);
    const now = { v: T };
    const { s, sent } = mkSched({ now, tasks: [rawTask("junk", { schedule: { kind: "interval", everyMinutes: 30 }, nextRunAt: "soon" })] });
    const t = s.create({ title: "every 5", prompt: "tick", schedule: { kind: "interval", everyMinutes: 5 } });
    assert.equal(t.nextRunAt, T + 5 * MIN);
    now.v = T - 30 * 86400000; // clock corrected 30 days back
    await s.tick();
    const fixed = s.list().find((x) => x.id === t.id);
    assert.equal(fixed.nextRunAt, now.v + 5 * MIN, "rescheduled from the new 'now'");
    assert.equal(s.list().find((x) => x.id === "junk").nextRunAt, now.v + 30 * MIN, "non-numeric nextRunAt recomputed");
    now.v += 5 * MIN;
    await s.tick();
    assert.deepEqual(sent, ["tick"]);
  });

  test("git calls ignore an inherited GIT_DIR / GIT_INDEX_FILE (server started from a git hook)", async () => {
    const repo = mkRepo();
    const prev = { d: process.env.GIT_DIR, i: process.env.GIT_INDEX_FILE };
    process.env.GIT_DIR = path.join(mkTemp("hmd-r2b-bogus-"), "not-a-repo.git");
    process.env.GIT_INDEX_FILE = path.join(os.tmpdir(), "hmd-r2b-bogus-index");
    let snap;
    try { snap = await snapshotTree(repo); } finally {
      if (prev.d === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = prev.d;
      if (prev.i === undefined) delete process.env.GIT_INDEX_FILE; else process.env.GIT_INDEX_FILE = prev.i;
    }
    assert.equal(snap.ok, true, snap.error);
    assert.equal(snap.tree, g(repo, "rev-parse", "HEAD^{tree}").trim());
  });

  test("isSafeRef / validateBranchName follow per-component check-ref-format rules", () => {
    for (const bad of ["a/.hidden", ".x", "a.lock/b", "a//b", "-x", "a..b", "a b", "a~1", "x^", "a:b", "@{u}", "a?", "a*", "a[b", "a\\b", "a\tb", "a\u0001b", "x".repeat(201)]) {
      assert.equal(isSafeRef(bad), false, JSON.stringify(bad));
      assert.throws(() => validateBranchName(bad), /invalid branch/);
    }
    for (const ok of ["feature/x", "origin/main", "release-1.2", "a/b.c/d"]) assert.equal(isSafeRef(ok), true, ok);
  });

  test("a failed `git worktree add` rolls back its branch, folder and worktree entry (and the id stays usable)", async () => {
    const repo = mkRepo();
    const dataDir = mkTemp("hmd-r2b-data-");
    const hook = path.join(repo, ".git", "hooks", "post-checkout");
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    fs.writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const wm = createWorktreeManager({ dataDir });
    assert.equal(await wm.create(repo, "w1"), null);
    assert.equal(gOk(repo, "rev-parse", "--verify", "--quiet", "refs/heads/hmd/w1"), false, "branch rolled back");
    assert.equal(fs.existsSync(path.join(wm.baseDir(repo), "w1")), false, "folder rolled back");
    assert.equal(g(repo, "worktree", "list", "--porcelain").includes("w1"), false, "worktree entry rolled back");
    fs.rmSync(hook);
    const wt = await wm.create(repo, "w1");
    assert.ok(wt && wt.branch === "hmd/w1", "same worker id works once the failure cause is gone");
    // a pre-existing (user) branch named hmd/<id> is never deleted by the rollback
    g(repo, "branch", "hmd/keep");
    assert.equal(await wm.create(repo, "keep"), null);
    assert.equal(gOk(repo, "rev-parse", "--verify", "--quiet", "refs/heads/hmd/keep"), true);
    await wm.remove(repo, "w1");
  });

  test("remove() cleans a LOCKED worktree completely and is idempotent", async () => {
    const repo = mkRepo();
    const wm = createWorktreeManager({ dataDir: mkTemp("hmd-r2b-data-") });
    const wt = await wm.create(repo, "w2");
    assert.ok(wt);
    g(repo, "worktree", "lock", wt.path);
    const r = await wm.remove(repo, "w2");
    assert.equal(r.deletedBranch, true);
    assert.equal(gOk(repo, "rev-parse", "--verify", "--quiet", "refs/heads/hmd/w2"), false);
    assert.equal(fs.existsSync(wt.path), false);
    assert.equal(g(repo, "worktree", "list", "--porcelain").includes("w2"), false);
    const again = await wm.remove(repo, "w2");
    assert.equal(again.ok, true);
    assert.equal(again.deletedBranch, false);
  });

  test("merge conflict report lists non-ASCII file names verbatim (not C-quoted)", async () => {
    const repo = mkRepo();
    const name = "ünï dåta.txt";
    fs.writeFileSync(path.join(repo, name), "one\n");
    g(repo, "add", "-A"); g(repo, "commit", "-q", "-m", "add file");
    const wm = createWorktreeManager({ dataDir: mkTemp("hmd-r2b-data-") });
    const wt = await wm.create(repo, "w3");
    assert.ok(wt);
    fs.writeFileSync(path.join(wt.path, name), "bee\n");
    fs.writeFileSync(path.join(repo, name), "user\n");
    g(repo, "commit", "-q", "-am", "user change");
    await assert.rejects(wm.merge(repo, "w3"), (e) => { assert.equal(e.status, 409); assert.deepEqual(e.conflicts, [name]); return true; });
    await wm.remove(repo, "w3");
  });
});
