// Interactive raw CLI terminal bridge for the "CLI Terminal" tab.
// Launches ONE whitelisted interactive session at a time (PowerShell or an official, discovered CLI binary) with
// piped stdio, streams stdout / stderr chunks to the UI (SSE `terminal` events) and forwards typed input to stdin.
// Only the whitelisted kinds can be started: the UI can never pass an arbitrary command line.
// Note: pipes are not a pseudo-console. Full-screen TUIs that insist on a real TTY may fall back to their
// line / print mode; PowerShell and line-oriented CLIs work fully interactively.
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { killProcessTree, stripAccessToken } from "./runners.mjs";
import { resolveDirectCommand, withZeroFlashEnv, wrapWithExecHelper } from "./subprocess.mjs";

export const TERMINAL_KINDS = Object.freeze({
  powershell: { label: "PowerShell", cli: null },
  claude: { label: "Claude CLI", cli: "claude" },
  codex: { label: "Codex CLI", cli: "codex" },
  agy: { label: "Antigravity CLI", cli: "agy" },
  qwen: { label: "Qwen CLI", cli: "qwen" },
});

const MAX_BACKLOG = 256 * 1024;
const MAX_INPUT = 64 * 1024;
/** Output coalescing: chunks are batched per stream and flushed at most every flushMs (one SSE event per batch). */
export const TERMINAL_FLUSH_MS = 40;
/** Max characters forwarded per flush; a runaway producer beyond this is elided (the backlog keeps the tail). */
export const TERMINAL_MAX_FLUSH_CHARS = 32 * 1024;
const isWin = process.platform === "win32";

/** Default shell command for the "powershell" kind (a POSIX shell elsewhere). */
export function shellCommand(platform = process.platform) {
  if (platform === "win32") return { file: "powershell.exe", args: ["-NoLogo", "-NoProfile", "-NoExit", "-Command", "-"] };
  return { file: "/bin/sh", args: ["-i"] };
}

/** Strip ANSI / VT escape sequences (used for the plain-text backlog). */
export function stripAnsi(s) {
  // eslint-disable-next-line no-control-regex
  return String(s).replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g, "");
}

export class TerminalManager {
  /**
   * emit(type, data): SSE broadcast. resolveCommand(kind) -> { file, args, label } | null (async allowed).
   * spawnImpl / killImpl are injectable for tests.
   */
  constructor({ emit = () => {}, resolveCommand, spawnImpl = spawn, killImpl = killProcessTree, flushMs = TERMINAL_FLUSH_MS, maxFlushChars = TERMINAL_MAX_FLUSH_CHARS, onExit = null } = {}) {
    // v1.2.22: onExit({ kind, id, exitCode }) - a session ended (e.g. after a CLI sign-in): the server re-checks sign-in
    this.onExit = typeof onExit === "function" ? onExit : null;
    this.emit = emit; this.resolveCommand = resolveCommand || (async (kind) => (kind === "powershell" ? { ...shellCommand(), label: "PowerShell" } : null));
    this.spawnImpl = spawnImpl; this.killImpl = killImpl;
    this.flushMs = flushMs; this.maxFlushChars = maxFlushChars;
    this.session = null;
    this.ops = Promise.resolve(); // start / stop are serialized: a second start never races the first one's handle
  }

  /** Run fn after every earlier start / stop has settled. */
  serial(fn) {
    const p = this.ops.then(fn, fn);
    this.ops = p.catch(() => {});
    return p;
  }

  info(s = this.session) {
    if (!s) return null;
    return { id: s.id, kind: s.kind, label: s.label, pid: s.pid, startedAt: s.startedAt, running: s.running, exitCode: s.exitCode, cwd: s.cwd };
  }

  status() {
    return { session: this.info(), backlog: this.session ? this.session.backlog : "", kinds: Object.entries(TERMINAL_KINDS).map(([id, k]) => ({ id, label: k.label })) };
  }

  /** Buffer an output chunk; chunks are coalesced and emitted by flush() (at most once per flushMs per session). */
  push(s, stream, data) {
    s.backlog += data;
    if (s.backlog.length > MAX_BACKLOG) s.backlog = s.backlog.slice(-MAX_BACKLOG);
    s.pending ||= [];
    const last = s.pending[s.pending.length - 1];
    if (last && last.stream === stream) last.data += data; else s.pending.push({ stream, data });
    s.pendingChars = (s.pendingChars || 0) + data.length;
    if (!s.flushTimer) {
      s.flushTimer = setTimeout(() => this.flush(s), this.flushMs);
      s.flushTimer.unref?.();
    }
  }

  /** Emit the coalesced output of a session now. Oversized batches keep head + tail with an elision marker. */
  flush(s) {
    if (s.flushTimer) { clearTimeout(s.flushTimer); s.flushTimer = null; }
    const parts = s.pending || []; s.pending = []; const total = s.pendingChars || 0; s.pendingChars = 0;
    let budget = this.maxFlushChars; let skipped = 0;
    for (const p of parts) {
      let data = p.data;
      if (data.length > budget) {
        const head = Math.max(0, Math.floor(budget / 4)); const tail = Math.max(0, budget - head);
        skipped += data.length - head - tail;
        data = `${data.slice(0, head)}\n[… ${data.length - head - tail} characters of fast output skipped …]\n${tail ? data.slice(-tail) : ""}`;
      }
      budget = Math.max(0, budget - Math.min(budget, p.data.length));
      this.emit("terminal", { id: s.id, stream: p.stream, data, ...(skipped ? { skipped } : {}) });
    }
    s.emitted = (s.emitted || 0) + parts.length; s.received = (s.received || 0) + total;
  }

  start({ kind, cwd } = {}) {
    return this.serial(() => this.startNow({ kind, cwd }));
  }

  async startNow({ kind, cwd } = {}) {
    if (!TERMINAL_KINDS[kind]) throw Object.assign(new Error(`unknown terminal kind '${kind}' (use ${Object.keys(TERMINAL_KINDS).join(", ")})`), { status: 400 });
    // Stop the previous session completely (process tree gone, exit event sent) BEFORE the handle is replaced.
    if (this.session?.running) await this.stopNow({});
    const cmd = await this.resolveCommand(kind);
    if (!cmd?.file) throw Object.assign(new Error(`${TERMINAL_KINDS[kind].label} is not installed (or not discovered yet)`), { status: 404 });
    // Zero-flash: Node .cmd shims run as `node <script>` directly; other batch files go through cmd.exe /d /s /c.
    // Never `--reap-tree` here: a browser / editor the user opens from this session (e.g. `codex login`) must outlive it.
    const r = wrapWithExecHelper(resolveDirectCommand(cmd.file, cmd.args || []), { spawnImpl: this.spawnImpl === spawn ? null : this.spawnImpl, reapTree: false });
    const file = r.file; const args = r.args; const extra = r.viaCmd ? { windowsVerbatimArguments: true } : {};
    const env = withZeroFlashEnv(stripAccessToken({ ...process.env, FORCE_COLOR: "0", NO_COLOR: "1", TERM: "dumb", ...(cmd.env || {}) }));
    delete env.HIVEMIND_EXEC_HELPER;
    const child = this.spawnImpl(file, args, { cwd: cwd || process.cwd(), env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, ...extra });
    const s = { id: `term_${crypto.randomBytes(5).toString("hex")}`, kind, label: cmd.label || TERMINAL_KINDS[kind].label, pid: child.pid ?? null, startedAt: Date.now(), running: true, exitCode: null, cwd: cwd || null, child, backlog: "" };
    this.session = s;
    child.stdout?.setEncoding?.("utf8");
    child.stderr?.setEncoding?.("utf8");
    child.stdout?.on("data", (c) => this.push(s, "stdout", c));
    child.stderr?.on("data", (c) => this.push(s, "stderr", c));
    child.stdin?.on("error", () => { /* session exited */ });
    s.exited = new Promise((resolve) => {
      let done = false;
      const fin = (code, error) => {
        if (done) return; done = true;
        s.running = false; s.exitCode = code ?? null;
        if (error) this.push(s, "stderr", `\n[failed to start: ${error}]\n`);
        this.flush(s); // all buffered output first, then the exit marker
        this.emit("terminal", { id: s.id, stream: "exit", code: s.exitCode });
        if (this.onExit) { try { this.onExit({ kind: s.kind, id: s.id, exitCode: s.exitCode }); } catch { /* never derail the exit */ } }
        resolve(s.exitCode);
      };
      child.on("error", (e) => fin(null, e.message));
      child.on("close", (code) => fin(code));
    });
    this.emit("terminal", { id: s.id, stream: "start", session: this.info(s) });
    return this.info(s);
  }

  input({ id, data } = {}) {
    const s = this.session;
    if (!s || !s.running || (id && id !== s.id)) throw Object.assign(new Error("no running terminal session"), { status: 409 });
    if (typeof data !== "string") throw Object.assign(new Error("data must be a string"), { status: 400 });
    if (data.length > MAX_INPUT) throw Object.assign(new Error("input too large"), { status: 413 });
    s.child.stdin.write(data);
    return { ok: true, id: s.id, bytes: Buffer.byteLength(data) };
  }

  /** Stop the session (kills the whole process tree). Resolves once the process has exited (max ~5 s). */
  stop({ id } = {}) {
    return this.serial(() => this.stopNow({ id }));
  }

  async stopNow({ id } = {}) {
    const s = this.session;
    if (!s || (id && id !== s.id)) return { ok: false, error: "no such session" };
    if (!s.running) return { ok: true, id: s.id, alreadyExited: true, exitCode: s.exitCode };
    try { s.child.stdin.end(); } catch { /* ignore */ }
    if (s.pid) await this.killImpl(s.pid);
    else { try { s.child.kill(); } catch { /* ignore */ } }
    const wait = (ms) => new Promise((r) => { const t = setTimeout(r, ms); t.unref?.(); });
    await Promise.race([s.exited, wait(5000)]);
    if (s.running) { // tree kill did not land: hard-kill the direct child too, so no handle is replaced while alive
      try { s.child.kill("SIGKILL"); } catch { /* ignore */ }
      await Promise.race([s.exited, wait(1500)]);
    }
    return { ok: true, id: s.id, exitCode: s.exitCode, running: s.running };
  }

  /** Stop whatever is running (END NOW / shutdown). Resolves to true when a running session was stopped. */
  async stopAll() {
    return this.serial(async () => {
      if (!this.session?.running) return false;
      await this.stopNow({});
      return true;
    });
  }
}
