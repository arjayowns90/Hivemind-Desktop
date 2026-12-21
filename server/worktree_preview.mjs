// v2.0.0 Phase 2 (Pillar #9): auto-port dev-server previews for isolated git worktrees.
//  - Every preview gets a real OS-allocated free loopback port (bind port 0, read it, close) injected as PORT / HOST.
//  - Children are started ONLY through subprocess.mjs spawnHidden (windowsHide forced, argv only, never a shell).
//  - stdout / stderr are scanned for the URL the dev server actually printed (fallback when it ignores PORT); only
//    loopback URLs are ever accepted, so a preview can never point the app at an external host.
//  - Failure, timeout, early exit, stop() and stopAll() always kill the whole process tree: no orphan servers.
//  - Beta-1 Fix 1: the executable must be a known local dev-server launcher (ALLOWED_PREVIEW_COMMANDS); shells, system
//    tools, inline-code flags (node -e, python -c, ...) and shell metacharacters are rejected before anything spawns.
import fs from "node:fs";
import net from "node:net";
import http from "node:http";
import path from "node:path";
import { spawnHidden, execHiddenAsync } from "./subprocess.mjs";
import { isUncPath } from "./local_open.mjs";

/** Executable basenames (lower-case, without .exe/.cmd/.bat) a preview may launch. Everything else is rejected. */
export const ALLOWED_PREVIEW_COMMANDS = Object.freeze(new Set([
  "npm", "pnpm", "yarn", "bun", "npx", "node", "vite", "next", "astro", "deno", "python", "python3", "uvicorn",
  "cargo", "go", "ruby", "php", "http-server", "serve", "live-server",
]));

// Inline code-execution flags per interpreter. `short` = single-dash letters (also inside clusters like -pe / -Bc),
// `stop` = short flags that take the rest of the cluster as a value, `long` = --flags (also --flag=value),
// `words` = positional sub-commands that evaluate code.
const INLINE_EVAL = Object.freeze({
  node: { short: "ep", stop: "r", long: ["--eval", "--print"], words: [] },
  bun: { short: "ep", stop: "r", long: ["--eval", "--print"], words: [] },
  deno: { short: "", stop: "", long: ["--eval"], words: ["eval"] },
  python: { short: "c", stop: "WXm", long: [], words: [] },
  python3: { short: "c", stop: "WXm", long: [], words: [] },
  ruby: { short: "e", stop: "rIx", long: [], words: [] },
  php: { short: "rRBE", stop: "dcnzt", long: [], words: [] },
});
// Spec list plus the cmd.exe separators/expansions (& ^ %) because .cmd shims are run through cmd.exe /c.
// eslint-disable-next-line no-control-regex
const SHELL_META_RE = /&|\||;|`|\$\(|>|<|\^|%|\r|\n|\0/;

/** Lower-case executable basename without a trailing .exe/.cmd/.bat ("tools/NPX.cmd" -> "npx"). */
export function previewCommandName(cmd) {
  return path.win32.basename(String(cmd ?? "").trim()).toLowerCase().replace(/\.(exe|cmd|bat)$/, "");
}

function inlineEvalHit(spec, arg) {
  if (spec.words.includes(arg)) return arg;
  if (arg.startsWith("--")) {
    const name = arg.split("=", 1)[0];
    return spec.long.includes(name) ? name : null;
  }
  const m = /^-([A-Za-z]+)/.exec(arg);
  if (!m) return null;
  for (const ch of m[1]) {
    if (spec.short.includes(ch)) return `-${ch}`;
    if (spec.stop.includes(ch)) return null;
  }
  return null;
}

/**
 * Validate a preview launch. Returns null when allowed, otherwise a human-readable reason. Rules: the executable
 * basename must be in ALLOWED_PREVIEW_COMMANDS; no shell metacharacters in cmd or any arg; no inline code-execution
 * flags for node/bun/deno/python/ruby/php — including when a wrapper (npx node -e ..., npm exec -- python -c ...) runs them.
 */
export function validatePreviewCommand(cmd, args = []) {
  if (typeof cmd !== "string" || !cmd.trim()) return "cmd is required";
  if (!Array.isArray(args)) return "args must be an array";
  if (SHELL_META_RE.test(cmd)) return "cmd contains shell metacharacters";
  const name = previewCommandName(cmd);
  if (!ALLOWED_PREVIEW_COMMANDS.has(name)) return `command not allowed for previews: ${name.slice(0, 40) || "(empty)"}`;
  let spec = INLINE_EVAL[name] || null;
  for (const raw of args) {
    const arg = String(raw);
    if (SHELL_META_RE.test(arg)) return "args contain shell metacharacters";
    const nested = INLINE_EVAL[previewCommandName(arg)];
    if (nested && !arg.startsWith("-")) { spec = nested; continue; }
    const hit = spec && inlineEvalHit(spec, arg);
    if (hit) return `inline code execution flag not allowed for previews: ${hit}`;
  }
  return null;
}

/** v2.4: package.json scripts a one-click Preview may run, in preference order (as `npm run <name>`). */
export const PREVIEW_SCRIPT_NAMES = Object.freeze(["dev", "start", "preview", "serve"]);

/**
 * v2.4 Wave C1: pick the preview command for a worktree from its own package.json — `npm run <dev|start|preview|serve>`
 * — and validate it through validatePreviewCommand(). Script BODIES are never read into argv here (npm runs the
 * project's own script). Returns { cmd, args, script } or null when the folder has no usable script.
 */
export function detectPreviewCommand(worktreePath, { readFile = (f) => fs.readFileSync(f, "utf8") } = {}) {
  if (typeof worktreePath !== "string" || !path.isAbsolute(worktreePath) || isUncPath(worktreePath)) return null;
  let pkg;
  try {
    const text = readFile(path.join(worktreePath, "package.json"));
    if (typeof text !== "string" || text.length > 1024 * 1024) return null;
    pkg = JSON.parse(text);
  } catch { return null; }
  const scripts = pkg && typeof pkg === "object" && pkg.scripts && typeof pkg.scripts === "object" ? pkg.scripts : null;
  if (!scripts) return null;
  for (const name of PREVIEW_SCRIPT_NAMES) {
    if (typeof scripts[name] !== "string" || !scripts[name].trim()) continue;
    const args = ["run", name];
    if (validatePreviewCommand("npm", args) === null) return { cmd: "npm", args, script: name };
  }
  return null;
}

const LOG_LINES = 40;
const LOG_LINE_MAX = 500;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PORT_ENV_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** Bind a throwaway server to port 0 on host, read the port the OS picked, close it, return the port. */
export function allocateFreePort({ host = "127.0.0.1" } = {}) {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once("error", reject);
    srv.listen({ port: 0, host, exclusive: true }, () => {
      const addr = srv.address();
      const port = addr && typeof addr === "object" ? addr.port : 0;
      srv.close((err) => {
        if (err) return reject(err);
        if (!Number.isInteger(port) || port < 1 || port > 65535) return reject(new Error("could not allocate a free port"));
        resolve(port);
      });
    });
  });
}

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g;

function normalizeLoopbackHost(host) {
  const h = String(host || "").toLowerCase();
  if (h === "localhost") return "localhost";
  if (h === "0.0.0.0" || h === "[::]" || h === "127.0.0.1") return "127.0.0.1";
  if (h === "[::1]") return "localhost";
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h) && h.split(".").every((n) => Number(n) <= 255)) return h;
  return null;
}

function validPort(p) {
  const n = Number(p);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
}

/**
 * Parse a dev-server log line (Vite, Next.js, Astro, webpack, generic) into a normalized loopback URL
 * `http://127.0.0.1:<port>/` or `http://localhost:<port>/`. 0.0.0.0 / [::] map to 127.0.0.1. External hosts are
 * ignored. Returns null when the text holds no usable loopback URL or "listening on port N" phrase.
 */
export function parseListeningUrl(text) {
  if (text == null) return null;
  const s = String(text).replace(ANSI_RE, "").slice(0, 4096);
  const urlRe = /\bhttps?:\/\/(\[[0-9a-f:]+\]|[A-Za-z0-9.-]+):(\d{1,5})(?=[/\s"'`)\],;]|$)/gi;
  let m;
  while ((m = urlRe.exec(s))) {
    const host = normalizeLoopbackHost(m[1]);
    const port = validPort(m[2]);
    if (host && port) return `http://${host}:${port}/`;
  }
  const phrase = /\b(?:listening|running|started|serving|ready|available)\b[^\n]{0,60}?\bport\b\s*[:=]?\s*(\d{2,5})\b/i.exec(s);
  if (phrase) {
    const port = validPort(phrase[1]);
    if (port) return `http://127.0.0.1:${port}/`;
  }
  return null;
}

function probeOnce(url, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    let req = null;
    const finish = (v) => { if (done) return; done = true; try { req?.destroy(); } catch { /* ignore */ } resolve(v); };
    try {
      req = http.get(url, { agent: false, timeout: Math.max(50, timeoutMs), headers: { Connection: "close" } }, (res) => {
        const status = res.statusCode || 0;
        res.resume();
        res.on("error", () => {});
        finish({ status });
      });
      req.on("timeout", () => finish({ error: "timeout" }));
      req.on("error", (e) => finish({ error: String(e?.code || e?.message || e) }));
    } catch (e) { finish({ error: String(e?.message || e) }); }
  });
}

/**
 * Poll url with http.get until any response with status < 500 arrives. `url` may also be a function returning the
 * current URL (used by the preview manager when the dev server prints a different port). Never rejects.
 * Resolves { ok: true, status, url } or { ok: false, reason: "timeout" | "aborted" | "invalid url" }.
 */
export function waitForHttpReady(url, { timeoutMs = 15000, intervalMs = 200, signal } = {}) {
  const current = typeof url === "function" ? url : () => url;
  return new Promise((resolve) => {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    let timer = null;
    let settled = false;
    const settle = (v) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
      resolve(v);
    };
    const onAbort = () => settle({ ok: false, reason: "aborted" });
    if (signal?.aborted) return settle({ ok: false, reason: "aborted" });
    signal?.addEventListener?.("abort", onAbort, { once: true });
    const tick = async () => {
      timer = null;
      if (settled) return;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return settle({ ok: false, reason: "timeout" });
      const u = current();
      let parsed = null;
      try { parsed = new URL(u); } catch { /* invalid */ }
      if (!parsed || parsed.protocol !== "http:") return settle({ ok: false, reason: "invalid url" });
      const r = await probeOnce(u, Math.min(2000, remaining));
      if (settled) return;
      if (r.status && r.status < 500) return settle({ ok: true, status: r.status, url: u });
      const wait = Math.min(Math.max(10, intervalMs), Math.max(0, deadline - Date.now()));
      if (wait <= 0 && Date.now() >= deadline) return settle({ ok: false, reason: "timeout" });
      timer = setTimeout(tick, wait);
    };
    tick();
  });
}

/** Default tree kill: hidden `taskkill /T /F` on Windows (no console flash), process-group SIGKILL elsewhere. */
export async function killPreviewTree(pid) {
  if (!pid) return { ok: false, error: "no pid" };
  if (process.platform === "win32") {
    const r = await execHiddenAsync("taskkill", ["/PID", String(pid), "/T", "/F"], { timeout: 10_000 });
    return { ok: r.ok, error: r.ok ? null : (r.stderr || r.error || "").trim().slice(0, 200) };
  }
  let ok = false;
  try { process.kill(-pid, "SIGKILL"); ok = true; } catch { /* no group */ }
  try { process.kill(pid, "SIGKILL"); ok = true; } catch { /* gone */ }
  return { ok, error: null };
}

function waitForExit(child, timeoutMs) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return resolve(true);
    const t = setTimeout(() => resolve(false), timeoutMs);
    t.unref?.();
    child.once("exit", () => { clearTimeout(t); resolve(true); });
  });
}

/**
 * Preview manager. spawnImpl(file, args, opts) defaults to spawnHidden; killImpl(pid) defaults to killPreviewTree.
 */
export function createPreviewManager({ spawnImpl = spawnHidden, killImpl = killPreviewTree, maxPreviews = 6 } = {}) {
  const active = new Map();

  const snapshot = (r) => ({
    id: r.id, worktreePath: r.worktreePath, url: r.url, port: r.port, pid: r.pid,
    status: r.status, startedAt: r.startedAt, logs: r.logs.slice(),
  });

  function pushLog(rec, line) {
    const l = String(line).replace(ANSI_RE, "").replace(/\s+$/, "");
    if (!l) return;
    rec.logs.push(l.length > LOG_LINE_MAX ? l.slice(0, LOG_LINE_MAX) : l);
    if (rec.logs.length > LOG_LINES) rec.logs.splice(0, rec.logs.length - LOG_LINES);
    if (!rec.urlFromLog) {
      const u = parseListeningUrl(l);
      if (u) { rec.url = u; rec.urlFromLog = true; }
    }
  }

  function attachStream(rec, stream) {
    if (!stream) return;
    let buf = "";
    stream.setEncoding?.("utf8");
    stream.on("data", (chunk) => {
      buf += String(chunk);
      const parts = buf.split(/\r?\n|\r/);
      buf = parts.pop() || "";
      if (buf.length > 8192) { parts.push(buf); buf = ""; }
      for (const p of parts) pushLog(rec, p);
    });
    stream.on("end", () => { if (buf) pushLog(rec, buf); buf = ""; });
    stream.on("error", () => {});
  }

  async function teardown(rec) {
    rec.stopping = true;
    const child = rec.child;
    if (child && child.exitCode === null && child.signalCode === null && rec.pid) {
      try { await killImpl(rec.pid); } catch { /* ignore */ }
      await waitForExit(child, 5000);
    }
    for (const s of [child?.stdin, child?.stdout, child?.stderr]) { try { s?.destroy(); } catch { /* ignore */ } }
    if (active.get(rec.id) === rec) active.delete(rec.id);
  }

  async function start({ id, worktreePath, cmd, args = [], env = {}, portEnvVar = "PORT", readyTimeoutMs = 15000 } = {}) {
    if (typeof id !== "string" || !ID_RE.test(id)) throw new Error("invalid preview id");
    if (typeof worktreePath !== "string" || !worktreePath.trim()) throw new Error("worktreePath is required");
    if (isUncPath(worktreePath)) throw new Error("UNC worktree paths are not allowed");
    if (typeof cmd !== "string" || !cmd.trim()) throw new Error("cmd is required");
    if (!Array.isArray(args)) throw new Error("args must be an array");
    const cmdError = validatePreviewCommand(cmd, args);
    if (cmdError) throw new Error(cmdError);
    if (typeof portEnvVar !== "string" || !PORT_ENV_RE.test(portEnvVar)) throw new Error("invalid portEnvVar");
    if (active.has(id)) throw new Error(`preview already running: ${id}`);
    if (active.size >= maxPreviews) throw new Error(`too many previews (max ${maxPreviews})`);

    const rec = {
      id, worktreePath, url: null, port: null, pid: null, status: "starting",
      startedAt: new Date().toISOString(), logs: [], child: null, urlFromLog: false, stopping: false, exited: false,
    };
    active.set(id, rec); // reserve the slot before any await so cap / duplicate checks hold under concurrency
    const fail = async (reason) => {
      rec.status = "failed";
      if (reason) pushLog(rec, `[preview] ${reason}`);
      await teardown(rec);
      return { ...snapshot(rec), reason };
    };

    try { rec.port = await allocateFreePort(); } catch (e) { return fail(`port allocation failed: ${e?.message || e}`); }
    rec.url = `http://127.0.0.1:${rec.port}/`;
    const childEnv = { ...process.env, ...env, [portEnvVar]: String(rec.port), HOST: "127.0.0.1" };
    const spawnOpts = { cwd: worktreePath, env: childEnv, stdio: ["ignore", "pipe", "pipe"], windowsHide: true };
    if (process.platform !== "win32") spawnOpts.detached = true; // own process group so the tree can be killed

    const ac = new AbortController();
    let child;
    try { child = spawnImpl(cmd, args.map(String), spawnOpts); } catch (e) { return fail(`spawn failed: ${e?.message || e}`); }
    rec.child = child;
    rec.pid = child?.pid ?? null;
    let exitReason = null;
    child.on?.("error", (e) => { exitReason = `process error: ${e?.message || e}`; rec.exited = true; ac.abort(); });
    child.on?.("exit", (code, sig) => {
      rec.exited = true;
      exitReason = exitReason || `process exited (${sig || code})`;
      ac.abort();
      if (!rec.stopping && rec.status === "ready") { rec.status = "exited"; if (active.get(id) === rec) active.delete(id); }
    });
    attachStream(rec, child.stdout);
    attachStream(rec, child.stderr);

    const r = await waitForHttpReady(() => rec.url, { timeoutMs: readyTimeoutMs, signal: ac.signal });
    if (rec.stopping) return { ...snapshot(rec), status: "failed", reason: "stopped" };
    if (!r.ok) return fail(r.reason === "aborted" ? (exitReason || "aborted") : `not ready: ${r.reason}`);
    if (rec.exited) return fail(exitReason || "process exited");
    rec.url = r.url;
    rec.status = "ready";
    return { id, url: rec.url, port: rec.port, pid: rec.pid, status: rec.status, startedAt: rec.startedAt };
  }

  async function stop(id) {
    const rec = active.get(id);
    if (!rec) return { ok: true, stopped: false };
    active.delete(id);
    await teardown(rec);
    rec.status = "stopped";
    return { ok: true, stopped: true };
  }

  async function stopAll() {
    const ids = [...active.keys()];
    const results = await Promise.all(ids.map((id) => stop(id)));
    return { ok: true, stopped: results.filter((r) => r.stopped).length };
  }

  return {
    start, stop, stopAll,
    list: () => [...active.values()].map(snapshot),
    get: (id) => { const r = active.get(id); return r ? snapshot(r) : null; },
  };
}
