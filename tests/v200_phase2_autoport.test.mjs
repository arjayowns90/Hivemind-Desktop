// v2.0.0 Phase 2 Pass 2F (Pillar #9): auto-port worktree preview manager.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ALLOWED_PREVIEW_COMMANDS, previewCommandName, validatePreviewCommand,
  allocateFreePort, parseListeningUrl, waitForHttpReady, createPreviewManager,
} from "../server/worktree_preview.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC = fs.readFileSync(path.join(ROOT, "server", "worktree_preview.mjs"), "utf8");
const CWD = os.tmpdir();

// Tiny dev servers written as real .mjs files (the real dev-server launcher contract; `node -e` is rejected).
// PORT_CHILD honours process.env.PORT; LOG_CHILD ignores it and prints its URL.
const SCRIPT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-autoport-"));
after(() => { try { fs.rmSync(SCRIPT_DIR, { recursive: true, force: true }); } catch { /* ignore */ } });
function script(name, body) { const f = path.join(SCRIPT_DIR, name); fs.writeFileSync(f, body); return f; }
const PORT_CHILD = script("port_child.mjs", "import http from 'node:http';http.createServer((q,s)=>s.end('ok')).listen(Number(process.env.PORT),process.env.HOST,()=>console.log('ready'));\n");
const LOG_CHILD = script("log_child.mjs", "import http from 'node:http';const s=http.createServer((q,r)=>r.end('ok'));s.listen(0,'0.0.0.0',()=>console.log('  \\u001b[32m➜\\u001b[39m  Local:   http://0.0.0.0:'+s.address().port+'/'));\n");
const CRASH_CHILD = script("crash_child.mjs", "console.error('boom');process.exit(3);\n");
const HANG_CHILD = script("hang_child.mjs", "setInterval(()=>{},1000);\n");

const managers = [];
function mgr(opts) { const m = createPreviewManager(opts); managers.push(m); return m; }
after(async () => { for (const m of managers) await m.stopAll(); });

function canConnect(port) {
  return new Promise((resolve) => {
    const s = net.connect({ port, host: "127.0.0.1" });
    s.once("connect", () => { s.destroy(); resolve(true); });
    s.once("error", () => resolve(false));
  });
}

function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } }

test("allocateFreePort returns a real unused loopback port", async () => {
  const port = await allocateFreePort();
  assert.ok(Number.isInteger(port) && port >= 1024 && port <= 65535, `port ${port}`);
  // It was closed again, so it can be bound right away.
  const srv = net.createServer();
  await new Promise((res, rej) => { srv.once("error", rej); srv.listen(port, "127.0.0.1", res); });
  await new Promise((res) => srv.close(res));
  const a = await allocateFreePort();
  const b = await allocateFreePort({ host: "127.0.0.1" });
  assert.ok(a > 0 && b > 0);
});

test("parseListeningUrl handles common dev servers and only accepts loopback", () => {
  assert.equal(parseListeningUrl("  ➜  Local:   http://localhost:5173/"), "http://localhost:5173/");
  assert.equal(parseListeningUrl("  \u001b[32m➜\u001b[39m  Local:   http://localhost:\u001b[1m5174\u001b[22m/"), "http://localhost:5174/");
  assert.equal(parseListeningUrl("   - Local:        http://localhost:3000"), "http://localhost:3000/");
  assert.equal(parseListeningUrl("┃ Local    http://127.0.0.1:4321/"), "http://127.0.0.1:4321/");
  assert.equal(parseListeningUrl("Server running at http://127.0.0.1:8080/app"), "http://127.0.0.1:8080/");
  assert.equal(parseListeningUrl("App listening on port 4321"), "http://127.0.0.1:4321/");
  assert.equal(parseListeningUrl("listening on port: 3000"), "http://127.0.0.1:3000/");
  assert.equal(parseListeningUrl("Network: http://0.0.0.0:5173/"), "http://127.0.0.1:5173/");
  assert.equal(parseListeningUrl("http://[::1]:5000/"), "http://localhost:5000/");
  assert.equal(parseListeningUrl("Docs at https://example.com"), null);
  assert.equal(parseListeningUrl("Network: http://192.168.1.20:5173/"), null);
  assert.equal(parseListeningUrl("http://evil.example:3000/ then http://localhost:3001/"), "http://localhost:3001/");
  assert.equal(parseListeningUrl("http://localhost:99999/"), null);
  assert.equal(parseListeningUrl("compiled successfully"), null);
  assert.equal(parseListeningUrl(""), null);
  assert.equal(parseListeningUrl(null), null);
});

test("waitForHttpReady succeeds against a real ephemeral server", async () => {
  const srv = http.createServer((q, s) => { s.statusCode = 404; s.end("nope"); });
  await new Promise((res) => srv.listen(0, "127.0.0.1", res));
  const url = `http://127.0.0.1:${srv.address().port}/`;
  try {
    const r = await waitForHttpReady(url, { timeoutMs: 3000 });
    assert.deepEqual(r, { ok: true, status: 404, url });
  } finally { await new Promise((res) => srv.close(res)); }
});

test("waitForHttpReady times out on an unreachable port and aborts on signal", async () => {
  const port = await allocateFreePort();
  const t0 = Date.now();
  const r = await waitForHttpReady(`http://127.0.0.1:${port}/`, { timeoutMs: 400, intervalMs: 50 });
  assert.deepEqual(r, { ok: false, reason: "timeout" });
  assert.ok(Date.now() - t0 < 3000);

  const ac = new AbortController();
  setTimeout(() => ac.abort(), 100);
  const r2 = await waitForHttpReady(`http://127.0.0.1:${port}/`, { timeoutMs: 10_000, intervalMs: 50, signal: ac.signal });
  assert.deepEqual(r2, { ok: false, reason: "aborted" });

  const pre = new AbortController(); pre.abort();
  assert.deepEqual(await waitForHttpReady("http://127.0.0.1:1/", { signal: pre.signal }), { ok: false, reason: "aborted" });
});

test("preview manager starts a real PORT-respecting child, lists, stops, stopAll", async () => {
  const m = mgr();
  const a = await m.start({ id: "wt-a", worktreePath: CWD, cmd: process.execPath, args: [PORT_CHILD], readyTimeoutMs: 15000 });
  assert.equal(a.status, "ready", JSON.stringify(m.get("wt-a") || a));
  assert.equal(a.url, `http://127.0.0.1:${a.port}/`);
  assert.ok(a.pid > 0 && typeof a.startedAt === "string");
  assert.ok(await canConnect(a.port));

  const list = m.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].id, "wt-a");
  assert.equal(list[0].worktreePath, CWD);
  assert.ok(Array.isArray(list[0].logs));
  assert.equal(m.get("wt-a").status, "ready");
  await assert.rejects(m.start({ id: "wt-a", worktreePath: CWD, cmd: process.execPath, args: [PORT_CHILD] }), /already running/);

  assert.deepEqual(await m.stop("wt-a"), { ok: true, stopped: true });
  assert.equal(m.get("wt-a"), null);
  assert.equal(m.list().length, 0);
  assert.equal(await canConnect(a.port), false);
  assert.equal(pidAlive(a.pid), false);
  assert.deepEqual(await m.stop("wt-a"), { ok: true, stopped: false });

  const b = await m.start({ id: "wt-b", worktreePath: CWD, cmd: process.execPath, args: [PORT_CHILD] });
  const c = await m.start({ id: "wt-c", worktreePath: CWD, cmd: process.execPath, args: [PORT_CHILD] });
  assert.equal(b.status, "ready");
  assert.equal(c.status, "ready");
  assert.notEqual(b.port, c.port);
  assert.equal(m.list().length, 2);
  const all = await m.stopAll();
  assert.equal(all.stopped, 2);
  assert.equal(m.list().length, 0);
  assert.equal(pidAlive(b.pid), false);
  assert.equal(pidAlive(c.pid), false);
});

test("preview manager falls back to the URL the dev server prints when it ignores PORT", async () => {
  const m = mgr();
  const r = await m.start({ id: "wt-log", worktreePath: CWD, cmd: process.execPath, args: [LOG_CHILD] });
  assert.equal(r.status, "ready", JSON.stringify(m.get("wt-log")));
  const printed = Number(new URL(r.url).port);
  assert.notEqual(printed, r.port, "child ignored PORT, so the URL must come from its log");
  assert.equal(r.url, `http://127.0.0.1:${printed}/`);
  assert.ok(m.get("wt-log").logs.some((l) => l.includes("Local:")));
  await m.stop("wt-log");
  assert.equal(await canConnect(printed), false);
  assert.equal(pidAlive(r.pid), false);
});

test("preview manager reports failure on early exit and timeout and leaves no orphan", async () => {
  const m = mgr();
  const crash = await m.start({ id: "wt-crash", worktreePath: CWD, cmd: process.execPath, args: [CRASH_CHILD] });
  assert.equal(crash.status, "failed");
  assert.match(crash.reason, /exited/);
  assert.ok(crash.logs.includes("boom"));
  assert.equal(m.list().length, 0);

  const hang = await m.start({ id: "wt-hang", worktreePath: CWD, cmd: process.execPath, args: [HANG_CHILD], readyTimeoutMs: 500 });
  assert.equal(hang.status, "failed");
  assert.match(hang.reason, /timeout/);
  assert.equal(m.list().length, 0);
  assert.equal(pidAlive(hang.pid), false);
});

test("preview manager rejects UNC paths, bad ids and enforces maxPreviews", async () => {
  let spawned = 0;
  const fakeChild = () => {
    const listeners = {};
    return { pid: 0, exitCode: null, signalCode: null, stdout: null, stderr: null, on: (e, f) => { listeners[e] = f; }, once: () => {} };
  };
  const m = mgr({ spawnImpl: () => { spawned++; return fakeChild(); }, killImpl: async () => ({ ok: true }), maxPreviews: 1 });
  await assert.rejects(m.start({ id: "u", worktreePath: "\\\\server\\share\\repo", cmd: "npm" }), /UNC/);
  await assert.rejects(m.start({ id: "u", worktreePath: "//server/share/repo", cmd: "npm" }), /UNC/);
  await assert.rejects(m.start({ id: "../x", worktreePath: CWD, cmd: "npm" }), /invalid preview id/);
  await assert.rejects(m.start({ id: "", worktreePath: CWD, cmd: "npm" }), /invalid preview id/);
  assert.equal(spawned, 0);

  const first = m.start({ id: "one", worktreePath: CWD, cmd: "npm", args: ["run", "dev"], readyTimeoutMs: 300 });
  await assert.rejects(m.start({ id: "two", worktreePath: CWD, cmd: "npm" }), /too many previews/);
  const r = await first;
  assert.equal(r.status, "failed");
  assert.equal(m.list().length, 0);
});

test("spawn options: cwd = worktree, injected PORT/HOST, never a shell", async () => {
  let seen = null;
  const m = mgr({
    spawnImpl: (file, args, opts) => { seen = { file, args, opts }; throw new Error("no spawn in test"); },
    killImpl: async () => ({ ok: true }),
  });
  const r = await m.start({ id: "opt", worktreePath: CWD, cmd: "npm", args: ["run", "dev"], env: { FOO: "1" }, portEnvVar: "VITE_PORT" });
  assert.equal(r.status, "failed");
  assert.equal(seen.opts.cwd, CWD);
  assert.equal(seen.opts.shell, undefined);
  assert.equal(seen.opts.windowsHide, true);
  assert.equal(seen.opts.env.FOO, "1");
  assert.equal(seen.opts.env.HOST, "127.0.0.1");
  assert.equal(seen.opts.env.VITE_PORT, String(r.port));
  assert.deepEqual(seen.args, ["run", "dev"]);
});

test("worktree_preview.mjs never uses shell: true or imports node:child_process directly", () => {
  assert.doesNotMatch(SRC, /shell\s*:\s*true/);
  assert.doesNotMatch(SRC, /from\s+["'](?:node:)?child_process["']/);
  assert.doesNotMatch(SRC, /require\(\s*["'](?:node:)?child_process["']\s*\)/);
  assert.match(SRC, /from "\.\/subprocess\.mjs"/);
  assert.match(SRC, /spawnHidden/);
  // Privacy: no drive letters or user-profile paths.
  assert.doesNotMatch(SRC, /\b[A-Z]:\\\\/);
  assert.doesNotMatch(SRC, /Users[\\/]/i);
});

test("Beta-1 Fix 1: ALLOWED_PREVIEW_COMMANDS is the exact dev-server launcher allowlist", () => {
  assert.ok(ALLOWED_PREVIEW_COMMANDS instanceof Set);
  assert.deepEqual([...ALLOWED_PREVIEW_COMMANDS].sort(), [
    "astro", "bun", "cargo", "deno", "go", "http-server", "live-server", "next", "node", "npm", "npx", "php", "pnpm",
    "python", "python3", "ruby", "serve", "uvicorn", "vite", "yarn",
  ]);
  for (const bad of ["cmd", "powershell", "pwsh", "sh", "bash", "zsh", "wsl", "curl", "wget", "reg", "rundll32", "mshta", "calc", "notepad"]) {
    assert.equal(ALLOWED_PREVIEW_COMMANDS.has(bad), false, bad);
  }
  assert.equal(previewCommandName("NPX.cmd"), "npx");
  assert.equal(previewCommandName("/usr/local/bin/node"), "node");
  assert.equal(previewCommandName("tools\\Node.EXE"), "node");
});

test("Beta-1 Fix 1: validatePreviewCommand accepts allowed launchers", () => {
  const ok = [
    ["npm", ["run", "dev"]], ["node", ["server.mjs"]], ["vite", ["--port", "5173"]], ["python3", ["-m", "http.server"]],
    ["npx.cmd", ["vite"]], ["pnpm.CMD", ["dev"]], ["node.exe", ["--watch", "srv.mjs"]], [process.execPath, ["srv.mjs"]],
    ["http-server", ["-p", "8080"]], ["serve", ["-p", "3000"]], ["uvicorn", ["app:app", "--reload"]], ["cargo", ["run"]],
    ["node", ["-r", "dotenv/config", "srv.mjs"]],
  ];
  for (const [cmd, args] of ok) assert.equal(validatePreviewCommand(cmd, args), null, `${cmd} ${args.join(" ")}`);
});

test("Beta-1 Fix 1: validatePreviewCommand rejects shells, system tools, unlisted paths, eval flags and metacharacters", () => {
  for (const cmd of ["cmd", "cmd.exe", "CMD.EXE", "powershell", "powershell.exe", "pwsh", "bash", "sh", "zsh", "wsl", "curl",
    "wget", "reg", "rundll32", "mshta", "calc", "calc.exe", "notepad", "./evil", "/tmp/evil", "..\\bin\\evil.exe", "node -e"]) {
    assert.match(validatePreviewCommand(cmd, []) || "", /not allowed|metacharacters/, cmd);
  }
  const evals = [
    ["node", ["-e", "require('child_process')"]], ["node", ["--eval", "1"]], ["node", ["--eval=1"]], ["node", ["-p", "1"]],
    ["node", ["--print", "1"]], ["node", ["-pe", "1"]], [process.execPath, ["-e", "1"]], ["bun", ["-e", "1"]],
    ["python", ["-c", "print(1)"]], ["python3", ["-c", "print(1)"]], ["python3", ["-Bc", "print(1)"]], ["ruby", ["-e", "1"]],
    ["php", ["-r", "echo 1;"]], ["deno", ["eval", "1"]], ["npx", ["node", "-e", "1"]], ["npm", ["exec", "--", "python", "-c", "1"]],
  ];
  for (const [cmd, args] of evals) assert.match(validatePreviewCommand(cmd, args) || "", /inline code execution/, `${cmd} ${args.join(" ")}`);
  for (const meta of ["&&", "||", ";", "|", "`", "$(", ">", "<", "\r", "\n", "\0"]) {
    assert.match(validatePreviewCommand("npm", ["run", `dev${meta}calc`]) || "", /metacharacters/, JSON.stringify(meta));
    assert.match(validatePreviewCommand(`npm${meta}calc`, []) || "", /metacharacters/, JSON.stringify(meta));
  }
  assert.equal(validatePreviewCommand("", []), "cmd is required");
  assert.equal(validatePreviewCommand("npm", "run dev"), "args must be an array");
});

test("Beta-1 Fix 1: preview manager refuses disallowed commands before spawning anything", async () => {
  let spawned = 0;
  const m = mgr({ spawnImpl: () => { spawned++; throw new Error("must not spawn"); }, killImpl: async () => ({ ok: true }) });
  await assert.rejects(m.start({ id: "x1", worktreePath: CWD, cmd: "cmd.exe", args: ["/c", "calc"] }), /not allowed/);
  await assert.rejects(m.start({ id: "x2", worktreePath: CWD, cmd: "powershell", args: [] }), /not allowed/);
  await assert.rejects(m.start({ id: "x3", worktreePath: CWD, cmd: process.execPath, args: ["-e", "1"] }), /inline code execution/);
  await assert.rejects(m.start({ id: "x4", worktreePath: CWD, cmd: "npm", args: ["run", "dev&&calc"] }), /metacharacters/);
  assert.equal(spawned, 0);
  assert.equal(m.list().length, 0);
});
