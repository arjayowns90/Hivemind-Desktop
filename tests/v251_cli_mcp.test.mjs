// v2.5.1 Track 2: strict / corrupt-safe MCP config writes (#2), npm only for genuine npm installs (#12), and two-way
// exclusion between CLI updates and bees / terminals / plugin probes, tree kill and the startup check (#13).
import { test, describe, after, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import * as X from "../server/extensions.mjs";
import * as L from "../server/cli_lock.mjs";
import { createCliWatcher, detectInstallChannel, AUTO_UPDATE_INTERVAL_MS, CLI_WATCHER_STATE_FILE, UPDATE_TIMEOUT_MS } from "../server/cli_watcher.mjs";
import { createCliPlugins, MUTATION_TIMEOUT_MS } from "../server/cli_plugins.mjs";
import { TerminalManager, launchSignInTerminal } from "../server/terminal.mjs";
import { execHiddenAsync } from "../server/subprocess.mjs";

const ROOT = fs.mkdtempSync(path.join(process.env.HMD_PROOF_TMP || os.tmpdir(), "hmd-v251-t2-"));
after(() => { try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* best effort */ } });
let seq = 0;
const tmp = () => { const d = path.join(ROOT, `d${++seq}`); fs.mkdirSync(d); return d; };
const settle = () => new Promise((r) => setImmediate(r));
const SECRET = "sk-super-secret-value";
const mcpFile = (d) => path.join(d, "mcp_servers.json");
const baks = (d) => fs.readdirSync(d).filter((f) => /\.corrupt\.\d+\.bak$/.test(f));
const grab = (fn) => { try { fn(); } catch (e) { return e; } return assert.fail("expected a throw"); };

describe("#2 MCP config", () => {
  test("readJsonStrict: missing, ok (BOM), corrupt with a position and no file text", () => {
    const f = path.join(tmp(), "a.json");
    assert.deepEqual(X.readJsonStrict(f), { status: "missing" });
    fs.writeFileSync(f, '\uFEFF{"a":[1,-2.5e3,"\\u00e9",{}],"b":null}');
    assert.deepEqual(X.readJsonStrict(f), { status: "ok", data: { a: [1, -2500, "é", {}], b: null } });
    fs.writeFileSync(f, `{\n  "token": "${SECRET}",\n  oops\n}`);
    const r = X.readJsonStrict(f);
    assert.deepEqual([r.status, r.line, r.column], ["corrupt", 3, 3]);
    assert.equal(fs.readFileSync(f, "utf8")[r.position], "o");
    assert.equal(JSON.stringify(r).includes("secret"), false);
    assert.throws(() => X.readJsonStrict(path.dirname(f)), (e) => e.statusCode === 500, "unreadable is never reported as missing");
  });

  test("the reported position is the first syntax error", () => {
    const f = path.join(tmp(), "a.json");
    for (const [text, pos] of [["{", 1], ['{"a":1,}', 7], ["[1,]", 3], ['{"a" 1}', 5], ["[1 2]", 3], ["{} x", 3], ["01", 1], ['["a\nb"]', 1], ['{"a":tru}', 5], ["\0\0\0", 0], ["[}", 1]]) {
      fs.writeFileSync(f, text);
      assert.equal(X.readJsonStrict(f).position, pos, JSON.stringify(text));
    }
  });

  test("upsert on a BOM-prefixed config keeps every server and other top-level keys", () => {
    const d = tmp();
    fs.writeFileSync(mcpFile(d), `\uFEFF${JSON.stringify({ note: "mine", mcpServers: { old: { command: "node", env: { K: SECRET } } } })}`);
    X.upsertCustomMcp(d, { name: "fresh", command: "node" });
    const j = JSON.parse(fs.readFileSync(mcpFile(d), "utf8"));
    assert.deepEqual(Object.keys(j.mcpServers), ["old", "fresh"]);
    assert.equal(j.mcpServers.old.env.K, SECRET); assert.equal(j.note, "mine");
    assert.deepEqual(fs.readdirSync(d), ["mcp_servers.json"], "no backup and no temp file left");
  });

  test("a corrupt config: 409, position only, original untouched, one private backup, for upsert and delete", () => {
    const d = tmp();
    const text = `{"mcpServers":{"a":{"command":"node","env":{"K":"${SECRET}"}}} ${SECRET}`;
    fs.writeFileSync(mcpFile(d), text);
    for (const body of [{ name: "b", command: "node" }, { name: "a", action: "delete" }]) {
      const e = grab(() => X.upsertCustomMcp(d, body));
      assert.deepEqual([e.statusCode, e.status, e.code], [409, 409, "MCP_CONFIG_CORRUPT"]);
      assert.match(e.message, /line 1, column \d+, position \d+/);
      assert.equal(`${e.message}${e.stack}${JSON.stringify(e)}${e.cause || ""}`.includes(SECRET), false);
      assert.equal(e.message.includes(d), false, "no private folder in the message");
      assert.equal(fs.readFileSync(mcpFile(d), "utf8"), text);
    }
    assert.equal(baks(d).length, 1, "an identical damaged file is copied once, not on every retry");
    assert.equal(fs.readFileSync(path.join(d, baks(d)[0]), "utf8"), text);
    if (process.platform !== "win32") assert.equal(fs.statSync(path.join(d, baks(d)[0])).mode & 0o777, 0o600);
  });

  test("valid JSON of the wrong shape is refused too; a blank file is a fresh start", () => {
    for (const text of ["[1]", '{"mcpServers":["x"]}']) {
      const d = tmp(); fs.writeFileSync(mcpFile(d), text);
      assert.equal(grab(() => X.upsertCustomMcp(d, { name: "b", command: "node" })).code, "MCP_CONFIG_CORRUPT");
      assert.equal(fs.readFileSync(mcpFile(d), "utf8"), text);
    }
    const d = tmp(); fs.writeFileSync(mcpFile(d), "\uFEFF \n");
    assert.equal(X.upsertCustomMcp(d, { name: "b", command: "node" }).ok, true);
  });

  test("concurrent upserts serialize: none is lost, order is kept, a failure does not block the queue", async () => {
    const d = tmp();
    const jobs = Array.from({ length: 25 }, (_, i) => X.upsertCustomMcpAsync(d, { name: `s${i}`, command: "node" }));
    const bad = X.upsertCustomMcpAsync(d, { name: "../x", command: "node" });
    X.upsertCustomMcp(d, { name: "direct", command: "node" });
    const last = X.upsertCustomMcpAsync(d, { name: "last", command: "node" });
    await assert.rejects(bad, /name must be/);
    await Promise.all([...jobs, last]);
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(mcpFile(d), "utf8")).mcpServers), ["direct", ...jobs.map((_, i) => `s${i}`), "last"]);

    const log = [];
    await Promise.all([1, 2].map((n) => X.queueMcpMutation(mcpFile(d), async () => { log.push(`in${n}`); await settle(); log.push(`out${n}`); })));
    assert.deepEqual(log, ["in1", "out1", "in2", "out2"]);
  });

  test("rename: brief EPERM / EBUSY is retried; a lasting one fails with the original intact and no temp file", () => {
    const d = tmp();
    X.upsertCustomMcp(d, { name: "a", command: "node" });
    const before = fs.readFileSync(mcpFile(d), "utf8");
    const real = fs.renameSync; let n = 0;
    const m = mock.method(fs, "renameSync", (a, b) => { if (++n <= 2) throw Object.assign(new Error("busy"), { code: n === 1 ? "EPERM" : "EBUSY" }); return real(a, b); });
    try {
      X.upsertCustomMcp(d, { name: "b", command: "node" });
      assert.equal(n, 3);
      const mid = fs.readFileSync(mcpFile(d), "utf8");
      assert.notEqual(mid, before);
      m.mock.mockImplementation(() => { n++; throw Object.assign(new Error("busy"), { code: "EPERM" }); });
      n = 0;
      assert.equal(grab(() => X.upsertCustomMcp(d, { name: "c", command: "node" })).code, "EPERM");
      assert.equal(n, 16, "bounded");
      assert.equal(fs.readFileSync(mcpFile(d), "utf8"), mid);
      assert.deepEqual(fs.readdirSync(d), ["mcp_servers.json"]);
    } finally { m.mock.restore(); }
  });

  test("applyBridge: a target damaged after planning is backed up, left untouched and reported without its text", () => {
    const home = tmp(); const data = tmp();
    X.upsertCustomMcp(data, { name: "tool", command: "node" });
    const file = X.mcpConfigPaths({ homeDir: home }).qwen;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{"theme":"x"}');
    const damaged = `{"apiKey":"${SECRET}" ${SECRET}`;
    // the plan sees the good file; the damaged one appears before the write
    const real = fs.existsSync; let swapped = false; let seen = 0;
    const m = mock.method(fs, "existsSync", (p) => { if (p === file && ++seen === 2) { swapped = true; fs.writeFileSync(file, damaged); } return real(p); });
    let r;
    try { r = X.applyBridge({ targets: ["qwen"], includeSkills: false, includeRules: false, homeDir: home, dataDir: data }); } finally { m.mock.restore(); }
    assert.equal(swapped, true);
    const a = r.actions.find((x) => x.name === "tool");
    assert.equal(a.action, "skip"); assert.match(a.reason, /position \d+/);
    assert.equal(JSON.stringify(r).includes(SECRET), false);
    assert.equal(fs.readFileSync(file, "utf8"), damaged);
    assert.equal(baks(path.dirname(file)).length, 1);
  });
});

/** Watcher whose fake CLI has a version; `npm` / `<exe> update` bump it unless `install` overrides the answer. */
function watcher({ exe, dataDir = tmp(), lock = L.createCliLock(), install = null, latest = "2.0.0", ...opts } = {}) {
  let version = "1.0.0"; const calls = [];
  const execImpl = async (file, args, o) => {
    calls.push({ file, args: [...args], opts: o });
    if (args[0] === "--version") return { ok: true, stdout: version };
    if (args[0] === "--help") return { ok: true, stdout: "--print --model --output-format --sandbox" };
    if (install) { const r = await install(file, args, o); if (r.ok) version = "2.0.0"; return r; }
    version = "2.0.0"; return { ok: true, stdout: "" };
  };
  const fetchImpl = async () => ({ ok: true, text: async () => JSON.stringify({ version: latest }) });
  const w = createCliWatcher({ dataDir, execImpl, fetchImpl, cliLock: lock, resolveExePath: (id) => (typeof exe === "function" ? exe(id) : exe), ...opts });
  return { w, calls, lock, dataDir, npm: () => calls.filter((c) => c.file === "npm") };
}
const NPM_EXE = path.resolve("/demo/npm/claude.cmd");
const NON_NPM = [
  ["pnpm", "C:\\Tools\\AppData\\Local\\pnpm\\claude.cmd"], ["pnpm", "/srv/.local/share/pnpm/global/5/node_modules/x/cli.js"], ["pnpm", "/srv/proj/node_modules/.pnpm/x/node_modules/x/cli.js"],
  ["bun", "C:\\Tools\\.bun\\bin\\claude.exe"], ["bun", "/srv/.bun/install/global/node_modules/x/cli.js"],
  ["yarn", "C:\\Tools\\AppData\\Local\\Yarn\\bin\\claude.cmd"], ["yarn", "/srv/.config/yarn/global/node_modules/.bin/claude"],
  ["volta", "C:\\Tools\\AppData\\Local\\Volta\\bin\\claude.exe"], ["volta", "/srv/.volta/tools/image/packages/x/lib/node_modules/x/cli.js"],
  ["winget", "C:\\Tools\\Microsoft\\WinGet\\Links\\claude.exe"], ["scoop", "C:\\Tools\\scoop\\shims\\claude.cmd"],
  ["unknown", "C:\\custom\\claude.cmd"], ["unknown", "C:\\custom\\claude.ps1"], ["unknown", "/usr/bin/claude"], ["unknown", "/srv/proj/node_modules/.bin/claude"], ["unknown", "claude"],
];

describe("#12 update channel", () => {
  test("detectInstallChannel: only npm's own folders are npm", () => {
    for (const [ch, p] of NON_NPM) assert.equal(detectInstallChannel(p, "claude"), ch, p);
    for (const p of ["C:\\Tools\\AppData\\Roaming\\npm\\claude.cmd", "/usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js", "/srv/.npm-global/bin/claude", "/srv/.nvm/versions/node/v22/bin/claude", "C:\\nvm4w\\nodejs\\claude.cmd"]) assert.equal(detectInstallChannel(p, "claude"), "npm", p);
  });

  test("Update Now never runs anything for a non-npm channel and says what to do instead", async () => {
    for (const [ch, p] of NON_NPM) {
      const s = watcher({ exe: p });
      const r = await s.w.updateCli("claude", { forceManual: true });
      assert.deepEqual([r.ok, r.status, r.channel, s.calls.length], [false, "manual", ch, 0], p);
      assert.match(r.reason, ch === "unknown" ? /manually with its own installer/ : new RegExp(`installed with ${ch}.*second copy.*run "${ch}`), p);
    }
  });

  test("a genuine npm install is updated through npm", async () => {
    const s = watcher({ exe: NPM_EXE });
    const r = await s.w.updateCli("claude", { forceManual: true });
    assert.deepEqual([r.ok, r.channel, r.method], [true, "npm", "npm"], JSON.stringify(r));
    assert.deepEqual(s.npm().map((c) => c.args), [["install", "-g", "@anthropic-ai/claude-code@latest"]]);
  });

  test("detection, status and probing never start npm", async () => {
    const s = watcher({ exe: NPM_EXE, resolveNpm: () => assert.fail("npm must not even be looked up") });
    assert.equal(await s.w.detectChannel("claude"), "npm");
    s.w.status(); await s.w.probeCli("claude", NPM_EXE);
    assert.equal(s.calls.every((c) => c.file === NPM_EXE), true);
  });
});

const fakeChild = () => Object.assign(new EventEmitter(), { pid: null, stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: Object.assign(new EventEmitter(), { end() {}, write() {} }), kill() {} });
const cliCommand = async () => ({ file: process.execPath, args: [] });

describe("#13 two-way exclusion", () => {
  test("the wait outlasts the longest update and plugin mutation", () => {
    assert.equal(L.CLI_WAIT_TIMEOUT_MS, 330_000);
    assert.ok(L.CLI_WAIT_TIMEOUT_MS > UPDATE_TIMEOUT_MS && L.CLI_WAIT_TIMEOUT_MS > MUTATION_TIMEOUT_MS);
  });

  test("activity blocks an update, an update blocks activity, per CLI; a plugin mutation only shares", () => {
    const lock = L.createCliLock();
    assert.equal(L.registerActivity("claude", "a"), true);
    assert.equal(lock.tryAcquire("claude", { op: "binary-update" }).reason, "active");
    const mut = lock.tryAcquire("claude", { op: "plugin-mutation" });
    assert.equal(mut.ok, true); assert.equal(L.isCliUpdating("claude"), false); mut.release();
    assert.equal(L.unregisterActivity("claude", "a"), true);
    assert.equal(L.unregisterActivity("claude", "a"), false, "idempotent");
    const upd = lock.tryAcquire("claude", { op: "binary-update" });
    assert.equal(upd.ok, true); assert.equal(L.isCliUpdating("claude"), true);
    assert.equal(L.registerActivity("claude", "b"), false);
    assert.equal(L.registerActivity("codex", "b"), true); L.unregisterActivity("codex", "b");
    upd.release(); upd.release();
    assert.equal(L.isCliUpdating("claude"), false); assert.equal(L.activityReason("claude"), null);
  });

  test("terminal: open -> update is 409 CLI_BUSY; exit, close, error and a failed spawn all free the CLI", async () => {
    for (const how of ["exit", "close", "error"]) {
      const child = fakeChild();
      const tm = new TerminalManager({ resolveCommand: cliCommand, spawnImpl: () => child });
      await tm.start({ kind: "claude" });
      const s = watcher({ exe: NPM_EXE });
      const r = await s.w.updateCli("claude", { forceManual: true });
      assert.deepEqual([r.ok, r.code, r.status, s.calls.length], [false, "CLI_BUSY", "busy", 0]);
      assert.match(r.reason, /open terminal/);
      child.emit(how, how === "error" ? new Error("boom") : 0);
      assert.equal((await s.w.updateCli("claude", { forceManual: true })).ok, true, how);
    }
    const broken = new TerminalManager({ resolveCommand: cliCommand, spawnImpl: () => { throw new Error("spawn failed"); } });
    await assert.rejects(broken.start({ kind: "claude" }), /spawn failed/);
    assert.equal(L.activityReason("claude"), null);
  });

  test("terminal + sign-in are refused with 409 while an update runs, even one that starts during discovery", async () => {
    const lock = L.createCliLock(); let spawned = 0; let upd;
    const tm = new TerminalManager({ resolveCommand: async () => { upd ||= lock.tryAcquire("claude", { op: "binary-update" }); return cliCommand(); }, spawnImpl: () => { spawned++; return fakeChild(); } });
    const busy = (e) => e.code === "CLI_BUSY" && e.status === 409;
    await assert.rejects(tm.start({ kind: "claude" }), busy);
    await assert.rejects(tm.start({ kind: "claude" }), busy);
    const sign = () => launchSignInTerminal("claude", process.execPath, { spawnImpl: () => { spawned++; return child; }, which: () => "/usr/bin/xterm" });
    const child = fakeChild();
    assert.throws(sign, busy);
    assert.equal(spawned, 0);
    upd.release();
    assert.equal(sign().ok, true);
    assert.equal(lock.tryAcquire("claude", { op: "binary-update" }).reason, "active");
    child.emit("close", 0);
    assert.equal(L.activityReason("claude"), null);
  });

  test("a refused terminal leaves the running session alone", async () => {
    const lock = L.createCliLock();
    const tm = new TerminalManager({ resolveCommand: cliCommand, spawnImpl: fakeChild });
    const first = await tm.start({ kind: "powershell" });
    const upd = lock.tryAcquire("claude", { op: "binary-update" });
    await assert.rejects(tm.start({ kind: "claude" }), /busy/);
    assert.deepEqual([tm.info().id, tm.info().running], [first.id, true]);
    upd.release();
  });

  test("plugin probe: blocks an update while it runs, is released on failure, and is skipped during an update", async () => {
    const lock = L.createCliLock(); let open; let calls = 0;
    const gate = new Promise((r) => { open = r; });
    const cp = createCliPlugins({ homeDir: tmp(), dataDir: tmp(), cliLock: lock, resolveCli: async () => ({ path: process.execPath, version: "1.0.0" }), execHiddenAsync: async () => { calls++; await gate; throw new Error("probe crashed"); } });
    const p = cp.refresh("claude");
    while (!calls) await settle();
    const s = watcher({ exe: NPM_EXE, lock });
    const r = await s.w.updateCli("claude", { forceManual: true });
    assert.equal(r.code, "CLI_BUSY"); assert.match(r.reason, /plugin check/);
    open(); await p.catch(() => {});
    assert.equal(L.activityReason("claude"), null, "released in finally");
    // the update is held by ANOTHER lock instance: the process-wide flag still protects the binary
    const upd = L.createCliLock().tryAcquire("claude", { op: "binary-update" });
    const n = calls;
    await cp.refresh("claude");
    await assert.rejects(cp.detectFlags("claude"), (e) => e.code === "CLI_BUSY");
    assert.equal(calls, n, "nothing spawned");
    upd.release();
  });

  test("bee: a manual update is CLI_BUSY and nothing runs", async () => {
    const workers = [{ provider: "claude", status: "working" }];
    const s = watcher({ exe: NPM_EXE, lock: L.createCliLock({ getWorkers: () => workers }) });
    assert.equal((await s.w.updateCli("claude", { forceManual: true })).code, "CLI_BUSY");
    assert.equal(s.calls.length, 0);
  });

  test("a hanging installer is stopped at the update timeout and only then is the lock released", async () => {
    const s = watcher({ exe: NPM_EXE, install: () => new Promise(() => {}) });
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      let done = null;
      s.w.updateCli("claude", { forceManual: true }).then((r) => { done = r; });
      while (!s.npm().length) await settle();
      mock.timers.tick(UPDATE_TIMEOUT_MS - 1); await settle();
      assert.equal(done, null); assert.equal(L.isCliUpdating("claude"), true);
      mock.timers.tick(1); await settle();
      assert.equal(L.isCliUpdating("claude"), true, "still held while the killed tree winds down");
      mock.timers.tick(L.TREE_KILL_GRACE_MS); await settle(); await settle();
      assert.equal(done?.ok, false); assert.match(done.reason, /timed out after 300 s/);
      assert.equal(L.isCliUpdating("claude"), false);
    } finally { mock.timers.reset(); }
  });

  test("real processes: a timeout kills the grandchild before the lock is released", { skip: process.platform !== "win32" }, async () => {
    const pidFile = path.join(tmp(), "pid");
    const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    const script = `const c = require("child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true }); require("fs").writeFileSync(process.argv[1], String(c.pid)); setInterval(() => {}, 1000);`;
    const lock = L.createCliLock(); let heldAtKill = null;
    const r = await lock.withLock("claude", { op: "binary-update" }, () => L.execWithTreeKill(execHiddenAsync, process.execPath, ["-e", script, pidFile], { timeout: 2500 }, { killImpl: (pid) => { heldAtKill = lock.holder("claude")?.op; return L.killTree(pid); } }));
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    assert.ok(pid > 0);
    const dead = !alive(pid);
    if (!dead) process.kill(pid);
    assert.deepEqual([r.ok, r.timedOut, heldAtKill, dead], [false, true, "binary-update", true]);
    const quick = await L.execWithTreeKill(execHiddenAsync, process.execPath, ["-e", "console.log('hi')"], { timeout: 20_000 });
    assert.deepEqual([quick.ok, quick.stdout.trim()], [true, "hi"]);
  });
});

describe("#13 background check", () => {
  const onlyClaude = (id) => (id === "claude" ? NPM_EXE : path.resolve(`/custom/${id}`));
  const H = 3600_000;

  test("startup check runs only when opted in and the persisted last check is over 6 h old", async () => {
    let t = 100 * H; const dataDir = tmp(); const now = () => t;
    const mk = () => watcher({ exe: onlyClaude, dataDir, now });
    const off = mk();
    assert.deepEqual(await off.w.startupCheck(), { ran: false, reason: "off" }); assert.equal(off.calls.length, 0);
    off.w.setAutoUpdate(true);
    const first = await off.w.startupCheck();
    assert.equal(first.ran, true); assert.ok(first.updated.includes("claude"));
    assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, CLI_WATCHER_STATE_FILE), "utf8")).lastAutoCheckAt, t);
    t += AUTO_UPDATE_INTERVAL_MS;
    const second = mk();
    assert.deepEqual(await second.w.startupCheck(), { ran: false, reason: "recent" }); assert.equal(second.calls.length, 0);
    t += 1;
    assert.equal((await mk().w.startupCheck()).ran, true);
    t -= 50 * H;
    assert.equal((await mk().w.startupCheck()).ran, true, "a last check in the future is stale");
  });

  test("the timer triggers it after the delay; stop cancels it", async () => {
    const run = async (stop) => {
      const s = watcher({ exe: onlyClaude, autoUpdateEnabled: true });
      mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
      try {
        s.w.startAutoUpdateTimer({ startupDelayMs: 30_000 });
        mock.timers.tick(29_999); await settle(); assert.equal(s.calls.length, 0);
        if (stop) s.w.stopAutoUpdateTimer();
        mock.timers.tick(1);
        for (let i = 0; i < 50; i++) await settle();
        s.w.stopAutoUpdateTimer();
      } finally { mock.timers.reset(); }
      return s.npm().length;
    };
    assert.equal(await run(false) > 0, true);
    assert.equal(await run(true), 0);
  });

  test("a busy CLI is skipped without a probe and is not a failure", async () => {
    const s = watcher({ exe: onlyClaude, autoUpdateEnabled: true });
    L.registerActivity("claude", "term");
    try {
      const r = await s.w.startupCheck();
      assert.match(r.skipped.find((x) => x.cliId === "claude").reason, /open terminal/);
      assert.equal(r.failed.some((x) => x.cliId === "claude"), false);
      assert.equal(s.calls.some((c) => c.file === NPM_EXE || c.file === "npm"), false);
    } finally { L.unregisterActivity("claude", "term"); }
  });

  test("failed[] is kept in lastAutoResult and status(), and cleared by a later successful update", async () => {
    let fail = true;
    const s = watcher({ exe: onlyClaude, autoUpdateEnabled: true, install: async () => (fail ? { ok: false, stderr: "EACCES: denied" } : { ok: true }) });
    const r = await s.w.autoUpdateTick();
    assert.equal(r.ok, false);
    assert.deepEqual(r.failed.find((x) => x.cliId === "claude"), { cliId: "claude", status: "failed", reason: "EACCES: denied" });
    assert.equal(r.failed.find((x) => x.cliId === "codex").status, "manual", "an unknown channel with a newer release tells the user to update it");
    assert.deepEqual(s.w.lastAutoResult.failed, r.failed);
    assert.match(s.w.status().claude.autoUpdateError.reason, /EACCES/);
    assert.equal(s.w.status().agy.autoUpdateError, null);
    fail = false;
    assert.equal((await s.w.updateCli("claude", { forceManual: true })).status, "updated");
    assert.equal(s.w.status().claude.autoUpdateError, null);
  });
});
