// v1.3.35 permanent guard tests for the Stage A audit fixes:
//   - publish_release.mjs git preflight (dirty tree / unpushed / unmerged hmd/* / extra worktrees / tag mismatch)
//     and target_commitish pinning
//   - planWave never fuses a build / ship / release job into a fix / code job (separate bees, ship waits)
//   - state.json: compact JSON, rolling last-good backup restore, saveDirty retry, WORKER_HISTORY_MAX === 500
//   - UNC paths rejected on /api/attachments/resolve-paths and /api/browser-data/downloads/open
//   - hard per-CLI prompt byte cap (agy 48 KB) keeps the trailing user message; safeSlice never splits a pair
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { gitPreflight, readAppVersions } from "../scripts/publish_release.mjs";
import { planWave, isShipOrBuild } from "../server/wave_planner.mjs";
import { StateStore, WORKER_HISTORY_MAX, LAST_GOOD_SUFFIX, V2_MARKER_FILE, refreshLastGoodBackup } from "../server/state_store.mjs";
import { startServer, resolveLocalAttachmentPaths } from "../server/index.mjs";
import { isUncPath } from "../server/local_open.mjs";
import { safeSlice, clipMiddle, clipMiddleBytes, fitPromptBytes, packHistory, cliPromptMaxBytes } from "../server/context_meter.mjs";
import { Orchestrator } from "../server/orchestrator.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v1335-"));
let seq = 0;
const tmp = (n) => { const d = path.join(tmpRoot, `${n}-${++seq}`); fs.mkdirSync(d, { recursive: true }); return d; };
process.on("exit", () => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ } });

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const bytes = (s) => Buffer.byteLength(s, "utf8");

// ------------------------------------------------------------------------------------------------ 1. publish preflight
describe("v1.3.35 publish_release.mjs git preflight", () => {
  const SHA = "a".repeat(40);
  const VERS = { "package.json": "9.8.7", "src-tauri/tauri.conf.json": "9.8.7", "src-tauri/Cargo.toml": "9.8.7" };
  const fakeGit = (over = {}) => {
    const answers = {
      "rev-parse HEAD": SHA,
      "status --porcelain": "",
      "rev-parse --abbrev-ref --symbolic-full-name @{u}": "origin/main",
      "rev-list --count @{u}..HEAD": "0",
      "branch --no-merged HEAD --list hmd/*": "",
      "worktree list --porcelain": `worktree /repo\nHEAD ${SHA}\nbranch refs/heads/main\n`,
      ...over,
    };
    return (args) => {
      const key = args.join(" ");
      if (key.startsWith("rev-parse -q --verify refs/tags/")) { if (over.tag !== undefined) return over.tag; throw new Error("no tag"); }
      const v = answers[key];
      if (v instanceof Error) throw v;
      if (v === undefined) throw new Error(`unexpected git ${key}`);
      return v;
    };
  };

  test("a clean, pushed, merged tree with matching versions passes and returns the HEAD sha", () => {
    const r = gitPreflight({ tag: "v9.8.7", git: fakeGit(), versions: VERS });
    assert.deepEqual(r.errors, []);
    assert.equal(r.ok, true);
    assert.equal(r.headSha, SHA);
  });

  test("dirty tree, unpushed commits, unmerged hmd/* branches, extra worktrees and a tag mismatch are all refused", () => {
    assert.match(gitPreflight({ tag: "v9.8.7", git: fakeGit({ "status --porcelain": " M server/a.mjs\n?? x.txt" }), versions: VERS }).errors.join("\n"), /working tree is not clean \(2 changed/);
    assert.match(gitPreflight({ tag: "v9.8.7", git: fakeGit({ "rev-list --count @{u}..HEAD": "3" }), versions: VERS }).errors.join("\n"), /3 unpushed commit/);
    const unmerged = gitPreflight({ tag: "v9.8.7", git: fakeGit({ "branch --no-merged HEAD --list hmd/*": "  hmd/w_abc\n+ hmd/w_def" }), versions: VERS });
    assert.equal(unmerged.ok, false);
    assert.match(unmerged.errors.join("\n"), /2 unmerged hmd\/\* bee branch\(es\): hmd\/w_abc, hmd\/w_def/);
    const wts = gitPreflight({ tag: "v9.8.7", git: fakeGit({ "worktree list --porcelain": "worktree /repo\nHEAD x\n\nworktree /repo/.wt/w1\nHEAD y\n" }), versions: VERS });
    assert.match(wts.errors.join("\n"), /1 extra git worktree/);
    const mismatch = gitPreflight({ tag: "v9.8.8", git: fakeGit(), versions: VERS });
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.errors.filter((e) => /does not match/.test(e)).length, 3, "all three version files are compared");
    const cargoOff = gitPreflight({ tag: "v9.8.7", git: fakeGit(), versions: { ...VERS, "src-tauri/Cargo.toml": "9.8.6" } });
    assert.match(cargoOff.errors.join("\n"), /src-tauri\/Cargo\.toml version 9\.8\.6/);
    assert.match(gitPreflight({ tag: "latest", git: fakeGit(), versions: VERS }).errors.join("\n"), /not vX\.Y\.Z/);
    assert.match(gitPreflight({ tag: "v9.8.7", git: fakeGit({ tag: "b".repeat(40) }), versions: VERS }).errors.join("\n"), /local tag v9\.8\.7 points at bbbbbbbbbbbb/);
  });

  test("no upstream configured skips only the unpushed check", () => {
    const r = gitPreflight({ tag: "v9.8.7", git: fakeGit({ "rev-parse --abbrev-ref --symbolic-full-name @{u}": new Error("no upstream") }), versions: VERS });
    assert.equal(r.ok, true, r.errors.join("; "));
  });

  test("readAppVersions reads all three files; the script pins target_commitish and supports --skip-git-check", () => {
    const v = readAppVersions(ROOT);
    assert.deepEqual(Object.keys(v).sort(), ["package.json", "src-tauri/Cargo.toml", "src-tauri/tauri.conf.json"]);
    assert.equal(v["package.json"], JSON.parse(read("package.json")).version);
    // v2.4.5: line-ending tolerant (a CRLF checkout hid the "\n  const plan" anchor, so indexOf returned -1)
    const src = read("scripts", "publish_release.mjs").replace(/\r\n/g, "\n");
    assert.match(src, /target_commitish: targetCommitish/);
    assert.match(src, /"--skip-git-check"/);
    const preflightAt = src.indexOf("gitPreflight({ tag: cfg.tag })");
    const githubAt = src.indexOf("listAllReleases(cfg.repo);\n  const plan");
    assert.ok(preflightAt >= 0, "gitPreflight({ tag: cfg.tag }) call found");
    assert.ok(githubAt >= 0, "first GitHub call (listAllReleases + plan) found");
    assert.ok(preflightAt < githubAt, "preflight runs before any GitHub call");
  });

  test("the CLI exits 1 on a failed preflight BEFORE any GitHub call (mismatched tag)", () => {
    const d = tmp("pub");
    const notes = path.join(d, "notes.md"); fs.writeFileSync(notes, "notes");
    const exe = path.join(d, "setup.exe"); fs.writeFileSync(exe, "MZ"); fs.writeFileSync(`${exe}.sig`, "sig");
    const r = spawnSync(process.execPath, [path.join(ROOT, "scripts", "publish_release.mjs"), "--tag", "v0.0.0", "--notes-file", notes, "--installer", exe, "--repo", "example-owner/example-repo"], { cwd: ROOT, encoding: "utf8", windowsHide: true, timeout: 60_000 });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /GIT PREFLIGHT FAILED/);
    assert.match(r.stderr, /tag v0\.0\.0 does not match package\.json/);
  });
});

// ------------------------------------------------------------------------------------------------ 2. planWave ship / fix
describe("v1.3.35 planWave keeps build / ship jobs separate from fix jobs", () => {
  test("isShipOrBuild reads task type / name / role, never the free-form task text", () => {
    assert.equal(isShipOrBuild({ taskType: "build" }), true);
    assert.equal(isShipOrBuild({ type: "release" }), true);
    assert.equal(isShipOrBuild({ taskType: "code", name: "Ship v2" }), true);
    assert.equal(isShipOrBuild({ taskType: "fix", role: "publish" }), true);
    assert.equal(isShipOrBuild({ taskType: "fix", name: "Notes fix", task: "fix the release notes parser and publish button" }), false);
    assert.equal(isShipOrBuild(null), false);
  });

  test("a build job that needs a fix job stays its own bee and waits for it (no combined job)", () => {
    const items = [
      { name: "Login fix", taskType: "fix", task: "Fix login", owns: ["src/login.js"] },
      { name: "Build installer", taskType: "build", task: "Build the installer", needs: [0] },
    ];
    const { planned, indexMap, warnings } = planWave(items, { parallel: true, worktrees: true });
    assert.equal(planned.length, 2, "never fused");
    assert.deepEqual(indexMap, [0, 1]);
    assert.equal(planned[0].combinedCount, undefined);
    assert.equal(planned[1].combinedCount, undefined);
    assert.equal(planned[1].name, "Build installer", "the ship bee keeps its own name");
    assert.equal(planned[1].waitForWriter, true);
    assert.deepEqual(planned[1].waitForIndices, [0]);
    assert.equal(planned[1].waitForIndex, 0);
    assert.equal(planned[0].waitForWriter, undefined, "the fix job never waits on the ship job");
    assert.ok(warnings.some((w) => /Build installer kept as its own bee and waits for Login fix/.test(w)));
  });

  test("overlapping claims between a ship job and a fix job sequence them (ship second) instead of merging", () => {
    const items = [
      { name: "Release", taskType: "release", task: "Bump version", owns: ["package.json"] },
      { name: "Dep fix", taskType: "fix", task: "Fix deps", owns: ["package.json"] },
    ];
    const { planned } = planWave(items, { parallel: true, worktrees: true });
    assert.equal(planned.length, 2);
    assert.deepEqual(planned[0].waitForIndices, [1], "the release job waits for the fix job");
    assert.equal(planned[1].waitForWriter, undefined);
  });

  test("fix + fix still merge (v1.3.20 behaviour); a ship job needing both waits on the merged job", () => {
    const items = [
      { name: "A", taskType: "fix", task: "A", owns: ["src/a.js"] },
      { name: "B", taskType: "code", task: "B", owns: ["src/a.js"] },
      { name: "Ship", taskType: "build", task: "Ship it", needs: [0, 1] },
    ];
    const { planned, indexMap } = planWave(items, { parallel: true, worktrees: true });
    assert.equal(planned.length, 2);
    assert.deepEqual(indexMap, [0, 0, 1]);
    assert.equal(planned[0].combinedCount, 2);
    assert.deepEqual(planned[1].waitForIndices, [0]);
  });

  test("a two-way dependency cycle never deadlocks: ship waits for fix, never the reverse", () => {
    const items = [
      { name: "Fix", taskType: "fix", task: "F", needs: [1] },
      { name: "Build", taskType: "build", task: "B", needs: [0] },
    ];
    const { planned } = planWave(items, { parallel: true, worktrees: true });
    assert.equal(planned.length, 2);
    assert.deepEqual(planned[1].waitForIndices, [0]);
    assert.equal(planned[0].waitForWriter, undefined);
  });

  test("runtime: the ship bee starts only after its fix bee settles, holding no slot while it waits", async () => {
    const workers = new Map();
    const store = {
      state: { settings: { safety: { useGitWorktrees: false, maxParallelWorkers: 6 } } },
      getProtocol: () => "full_tilt",
      getSafety: () => ({ useGitWorktrees: false, maxParallelWorkers: 6, singleHeavyTask: false }),
      getThread: () => ({ id: "t1", mode: "turbo" }),
      getWorker: (id) => workers.get(id) || null,
      listWorkers: () => [...workers.values()],
      upsertWorker: (w) => { const next = { ...(workers.get(w.id) || {}), ...w }; workers.set(w.id, next); return next; },
      addMessage: (tid, m) => ({ id: "m1", ...m }),
      getMessages: () => [],
      updateMessageMeta: () => {},
    };
    const started = [];
    let releaseFix;
    const fixGate = new Promise((r) => { releaseFix = r; });
    const orch = new Orchestrator({
      store, launchStaggerMs: 0, getRouterState: async () => ({}),
      runners: {
        startRun: ({ prompt }) => {
          const which = prompt.includes("FIX_TASK") ? "fix" : "ship";
          started.push(which);
          return { runId: which, pid: 1, promise: which === "fix" ? fixGate.then(() => ({ ok: true, text: "fixed" })) : Promise.resolve({ ok: true, text: "shipped" }) };
        },
      },
    });
    orch.resolveWorker = async () => ({ ok: true, providerId: "claude", provider: { id: "claude", runner: "claude", model: "claude-sonnet-5-5" } });
    const runP = orch.runWorkers({
      threadId: "t1",
      items: [
        { name: "Fix bee", taskType: "fix", task: "FIX_TASK" },
        { name: "Ship bee", taskType: "build", task: "SHIP_TASK", needs: [0] },
      ],
    });
    await new Promise((r) => setTimeout(r, 60));
    assert.deepEqual(started, ["fix"], "ship has not started while the fix runs");
    assert.equal(orch.depWaiters.size, 1, "ship is waiting on its dependency");
    releaseFix();
    const res = await runP;
    assert.deepEqual(started, ["fix", "ship"]);
    assert.equal(res.length, 2);
    assert.ok(res.every((r) => r.ok), "both bees finished");
    assert.ok(res.every((r) => !r.item?.combinedCount), "no combined job");
  });
});

// ------------------------------------------------------------------------------------------------ 3. state.json
describe("v1.3.35 state.json size + last-good backup", () => {
  const mk = (d) => new StateStore({ dataDir: d, swarmStatePath: path.join(d, "shared.json") });

  test("WORKER_HISTORY_MAX is 500", () => {
    assert.equal(WORKER_HISTORY_MAX, 500);
  });

  test("state.json is written as compact JSON", () => {
    const d = tmp("compact");
    const s = mk(d);
    s.upsertWorker({ id: "w_c1", role: "worker", status: "done", task: "x", startedAt: 1, endedAt: 2 });
    const raw = fs.readFileSync(path.join(d, "state.json"), "utf8");
    assert.equal(raw, JSON.stringify(JSON.parse(raw)), "no indentation / whitespace");
    assert.doesNotMatch(raw, /\n {2}"/);
  });

  test("a corrupt state.json is backed up as .corrupt.bak and restored from state.json.last-good.bak", () => {
    const d = tmp("lastgood");
    const s = mk(d);
    s.upsertWorker({ id: "w_keep", role: "worker", status: "done", task: "remember me", startedAt: 1, endedAt: 2 });
    s.upsertWorker({ id: "w_keep2", role: "worker", status: "done", task: "me too", startedAt: 3, endedAt: 4 });
    const statePath = path.join(d, "state.json");
    const bak = `${statePath}${LAST_GOOD_SUFFIX}`;
    assert.ok(fs.existsSync(bak), "last-good copy made before a later save replaced state.json");
    assert.ok(JSON.parse(fs.readFileSync(bak, "utf8")).workers.some((w) => w.id === "w_keep"));
    fs.writeFileSync(statePath, "{ this is not json");
    const again = mk(d);
    assert.equal(again.recovery.status, "corrupt");
    assert.equal(again.recovery.restoredFromLastGood, true);
    assert.ok(again.recovery.backupPath && fs.existsSync(again.recovery.backupPath) && /\.corrupt\.bak$/.test(again.recovery.backupPath));
    assert.ok(again.getWorker("w_keep"), "data came back from the last-good copy");
    assert.doesNotThrow(() => JSON.parse(fs.readFileSync(statePath, "utf8")), "the restored state was written back");
  });

  test("the last-good copy is throttled and never overwritten by a corrupt primary", () => {
    const d = tmp("throttle");
    const p = path.join(d, "state.json");
    fs.writeFileSync(p, JSON.stringify({ v: 1 }));
    let t = 1_000_000_000_000;
    assert.equal(refreshLastGoodBackup(p, { now: () => t }), true);
    fs.writeFileSync(p, JSON.stringify({ v: 2 }));
    const mtime = fs.statSync(`${p}${LAST_GOOD_SUFFIX}`).mtimeMs;
    assert.equal(refreshLastGoodBackup(p, { now: () => mtime + 60_000 }), false, "within 5 minutes: no copy");
    fs.writeFileSync(p, "{corrupt");
    assert.equal(refreshLastGoodBackup(p, { now: () => mtime + 3_600_000 }), false, "a corrupt primary is never copied");
    assert.deepEqual(JSON.parse(fs.readFileSync(`${p}${LAST_GOOD_SUFFIX}`, "utf8")), { v: 1 });
  });

  test("a failed write keeps saveDirty set so flush() retries it", () => {
    const d = tmp("dirty");
    const s = mk(d);
    const real = s.statePath;
    const blocker = path.join(d, "blocked-dir");
    fs.mkdirSync(path.join(blocker, "x"), { recursive: true }); // a non-empty directory can never be replaced by a file
    s.statePath = blocker;
    s.state.settings.v1335Probe = "pending";
    assert.throws(() => s.save());
    assert.equal(s.saveDirty, true, "still dirty after a failed write");
    s.statePath = real;
    s.flush();
    assert.equal(s.saveDirty, false);
    assert.equal(JSON.parse(fs.readFileSync(real, "utf8")).settings.v1335Probe, "pending", "the retry wrote the pending change");
  });

  test("Queen replies no longer store a duplicate meta.raw copy", () => {
    const src = read("server", "orchestrator.mjs");
    assert.doesNotMatch(src, /raw: (?:q|rv)\.text/);
  });

  test("v2 downgrade guard refuses to open a data folder with v2_migrated.marker", () => {
    const d = tmp("v2guard");
    fs.writeFileSync(path.join(d, "state.json"), JSON.stringify({ version: 1, stale: true }));
    fs.writeFileSync(path.join(d, V2_MARKER_FILE), "2.0.0\n");
    assert.throws(() => new StateStore({ dataDir: d, swarmStatePath: path.join(d, "swarm.json") }), /v2\.0/i);
    assert.equal(JSON.parse(fs.readFileSync(path.join(d, "state.json"), "utf8")).stale, true, "stale state.json was not overwritten");
  });
});

// ------------------------------------------------------------------------------------------------ 4. UNC paths
describe("v1.3.35 UNC / network paths are refused", () => {
  const UNC = ["\\\\hmd-unc-guard.invalid\\share\\a.txt", "//hmd-unc-guard.invalid/share/a.txt", "\\\\?\\UNC\\hmd-unc-guard.invalid\\share\\a.txt"];

  test("isUncPath / resolveLocalAttachmentPaths", () => {
    for (const p of UNC) assert.equal(isUncPath(p), true, p);
    for (const p of [path.join(tmpRoot, "a.txt"), "/tmp/a.txt", "relative\\a.txt", "", null]) assert.equal(isUncPath(p), false, String(p));
    assert.deepEqual(resolveLocalAttachmentPaths(UNC), []);
  });

  test("/api/attachments/resolve-paths and /api/browser-data/downloads/open answer 400", async (t) => {
    const d = tmp("unc");
    const launched = [];
    const app = await startServer({ dataDir: d, swarmStatePath: path.join(d, "swarm.json"), port: 0, requireAuth: true, updatePollMs: 0, openLocal: async (cmd) => { launched.push(cmd); return { ok: true }; } });
    t.after(() => app.close());
    const headers = { "x-hivemind-token": app.accessToken, "content-type": "application/json" };
    for (const p of UNC) {
      const r1 = await fetch(`${app.url}/api/attachments/resolve-paths`, { method: "POST", headers, body: JSON.stringify({ paths: [p] }) });
      assert.equal(r1.status, 400, `resolve-paths ${p}`);
      const r2 = await fetch(`${app.url}/api/browser-data/downloads/open`, { method: "POST", headers, body: JSON.stringify({ path: p, mode: "reveal" }) });
      assert.equal(r2.status, 400, `downloads/open ${p}`);
    }
    assert.equal(launched.length, 0, "nothing was launched");
    const local = path.join(d, "ok.txt"); fs.writeFileSync(local, "hello");
    const ok = await fetch(`${app.url}/api/attachments/resolve-paths`, { method: "POST", headers, body: JSON.stringify({ paths: [local] }) });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).items[0].content, "hello", "a normal local path still works");
  });
});

// ------------------------------------------------------------------------------------------------ 5. byte cap + safeSlice
describe("v1.3.35 hard prompt byte cap and surrogate-safe trimming", () => {
  const AGY = 48 * 1024; // pure helper cap for the fitPromptBytes / clip tests below
  const AGY_CAP = cliPromptMaxBytes({ runner: "agy" }); // v2.4.1: the real agy cap (256 KB, stream-json stdin)

  test("safeSlice never splits a surrogate pair; clipMiddle / clipMiddleBytes never emit U+FFFD halves", () => {
    const t = `a${"😀".repeat(40)}b${"𝄞".repeat(10)}`;
    for (let i = -t.length; i <= t.length; i++) {
      for (const s of [safeSlice(t, 0, i), safeSlice(t, i), safeSlice(t, i, i + 7)]) assert.doesNotMatch(s, LONE_SURROGATE, `index ${i}`);
    }
    assert.equal(safeSlice("ab", 0, 1), "a");
    assert.equal(safeSlice("abc", -2), "bc");
    for (let n = 0; n < 120; n++) assert.doesNotMatch(clipMiddle("😀".repeat(200), n), LONE_SURROGATE, `clipMiddle ${n}`);
    for (let n = 0; n < 400; n += 7) {
      const c = clipMiddleBytes("😀é".repeat(300), n);
      assert.ok(bytes(c) <= n, `clipMiddleBytes ${n}`);
      assert.doesNotMatch(c, LONE_SURROGATE);
      assert.ok(!Buffer.from(c, "utf8").toString("utf8").includes("\uFFFD"));
    }
    const packed = packHistory([{ role: "user", text: "🚀".repeat(5000) }], { budgetTokens: 200_000, maxBytes: 4000 });
    assert.ok(packed.lines.length === 1 && bytes(packed.lines[0]) <= 4000);
    assert.doesNotMatch(packed.lines[0], LONE_SURROGATE);
  });

  test("fitPromptBytes: a huge frame is clipped in the middle, the trailing user message stays intact", () => {
    const head = `# HEADER\n${"rule line ✓ 😀\n".repeat(8000)}NEWEST_CONTEXT_LINE`;
    const tail = "## New message from the user\nplease fix the login bug 🙏 END_OF_USER_MESSAGE";
    const out = fitPromptBytes(head, tail, AGY);
    assert.ok(bytes(out) <= AGY, `${bytes(out)} <= ${AGY}`);
    assert.ok(out.endsWith(tail), "user message is last and untouched");
    assert.ok(out.startsWith("# HEADER"), "the frame header is kept");
    assert.match(out, /NEWEST_CONTEXT_LINE/, "the newest end of the frame is kept");
    assert.match(out, /bytes clipped to fit this CLI's prompt size limit/);
    assert.doesNotMatch(out, LONE_SURROGATE);
    // a tail that is itself too big keeps its start and its final instructions
    const bigTail = `## New message\nSTART ${"x".repeat(80_000)} FINAL_FORMAT_RULES`;
    const out2 = fitPromptBytes("frame", bigTail, AGY);
    assert.ok(bytes(out2) <= AGY);
    assert.ok(out2.endsWith("FINAL_FORMAT_RULES"));
    assert.ok(out2.startsWith("frame"));
    assert.equal(fitPromptBytes("a", "b", Infinity), "a\n\nb", "no cap: plain join");
    assert.equal(fitPromptBytes("a", "b", AGY), "a\n\nb", "under the cap: unchanged");
  });

  test("Direct prompt for an agy model stays <= the agy cap even when the frame (rules) alone is over it", () => {
    const o = Object.create(Orchestrator.prototype);
    const msgs = [{ role: "user", text: "old" }, { role: "queen", text: "older reply" }, { role: "user", text: "TRAILING_USER_MESSAGE 🙂" }];
    o.store = { state: { settings: { promptSuggestions: false } }, getThread: () => ({ id: "t1", title: "T" }), getMessages: () => msgs, getContextSettings: () => ({ autoCompactAt: "auto" }) };
    const runHint = { providerId: "gemini", runner: "agy" };
    const rules = `## User rules\n${"Always be careful with ünïcödé 😀.\n".repeat(12000)}`; // v2.4.1: > the 256 KB agy cap
    const p = o.directPrompt("t1", { text: "TRAILING_USER_MESSAGE 🙂", label: "Gemini", rules, runHint });
    assert.ok(bytes(p) <= cliPromptMaxBytes(runHint), `${bytes(p)} bytes`);
    assert.ok(p.endsWith("TRAILING_USER_MESSAGE 🙂"));
    assert.doesNotMatch(p, LONE_SURROGATE);
  });

  test("review prompt with a huge context stays under the agy cap with the format rules last", () => {
    const o = Object.create(Orchestrator.prototype);
    o.store = { state: { settings: { promptSuggestions: false } }, getWorker: () => null };
    o.reviewTotalChars = 12_000; o.reviewCharLimit = 6_000; o.maxReworkRounds = 4;
    const context = `# Hivemind Desktop — Queen Bee context\n${"history ✓\n".repeat(60_000)}`; // v2.4.1: > the 256 KB agy cap
    const budget = o.queenPromptBytes({ runner: "agy" });
    assert.equal(budget, AGY_CAP, "no suggestion line reserved when suggestions are off");
    const p = o.reviewPrompt({ context, userText: "do it", results: [{ workerId: "w1", name: "Fix bee", ok: true, text: "done", item: { task: "fix" } }], maxBytes: budget });
    assert.ok(bytes(p) <= AGY_CAP);
    assert.ok(p.startsWith("# Hivemind Desktop"));
    assert.match(p, /## Original request\ndo it/);
    assert.match(p, /REVIEW_SCORES/);
  });

  test("agy worker briefs are hard-capped (task end, speed rules and contract kept); claude briefs under 180 KB are untouched", async () => {
    const o = Object.create(Orchestrator.prototype);
    o.store = { state: { settings: {} }, dataDir: tmpRoot, getThread: () => null };
    o.steerNotes = new Map();
    let sent = null;
    o.runProvider = (opts) => { sent = opts.prompt; return { ok: true }; };
    const task = `Combined job\n${"step ✓ 😀 do the thing\n".repeat(30000)}TASK_END_MARKER`; // v2.4.1: > the 256 KB agy cap
    const item = { taskType: "fix", task, contract: "POST /x returns {ok:true}" };
    o.launchWorker(item, { providerId: "gemini", provider: { id: "gemini", runner: "agy" } }, { workerId: "w1", threadId: "t1", project: null });
    assert.ok(bytes(sent) <= AGY_CAP, `${bytes(sent)} bytes`);
    assert.ok(sent.startsWith("Task type: fix"));
    assert.match(sent, /TASK_END_MARKER/);
    assert.match(sent, /## Shared contract[^\n]*\nPOST \/x returns \{ok:true\}\nDo not change this contract[^\n]*BLOCKED: <your short question>$/, "the contract suffix stays last, intact");
    assert.doesNotMatch(sent, LONE_SURROGATE);
    const mid = { taskType: "fix", task: `Mid job\n${"y".repeat(100 * 1024)}` };
    o.launchWorker(mid, { providerId: "claude", provider: { id: "claude", runner: "claude" } }, { workerId: "w2", threadId: "t1", project: null });
    assert.ok(sent.includes(mid.task), "a 100 KB claude brief is not clipped");
  });
});
