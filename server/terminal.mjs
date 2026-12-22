// Interactive raw CLI terminal bridge for the "CLI Terminal" tab.
// Launches ONE whitelisted interactive session at a time (PowerShell or an official, discovered CLI binary) with
// piped stdio, streams stdout / stderr chunks to the UI (SSE `terminal` events) and forwards typed input to stdin.
// Only the whitelisted kinds can be started: the UI can never pass an arbitrary command line.
// Note: pipes are not a pseudo-console. Full-screen TUIs that insist on a real TTY may fall back to their
// line / print mode; PowerShell and line-oriented CLIs work fully interactively.
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { CliBusyError, isCliUpdating, registerActivity, unregisterActivity } from "./cli_lock.mjs";
import { whichOnPath } from "./discovery.mjs";
import { killProcessTree, stripAccessToken } from "./runners.mjs";
import { psHiddenArgs, resolveDirectCommand, spawnHidden, withZeroFlashEnv, wrapWithExecHelper } from "./subprocess.mjs";

export const TERMINAL_KINDS = Object.freeze({
  powershell: { label: "PowerShell", cli: null },
  claude: { label: "Claude CLI", cli: "claude" },
  codex: { label: "Codex CLI", cli: "codex" },
  agy: { label: "Antigravity CLI", cli: "agy" },
  qwen: { label: "Qwen CLI", cli: "qwen" },
});

/**
 * v1.2.23 interactive CLI sign-in commands. Only these whitelisted CLIs can be launched by POST /api/setup/signin,
 * always using the server-discovered binary path and a real native TTY terminal window (required by TUI-based
 * sign-in flows such as Qwen Code / OpenCode and cleaner for browser-OAuth flows like Claude / Copilot / Codex / agy).
 */
export const SIGNIN_LAUNCH_CMDS = Object.freeze({
  claude: Object.freeze({ label: "Claude Code", args: Object.freeze(["auth", "login"]), display: "claude auth login", hint: "Complete Claude Code sign-in in your browser, then close this window." }),
  codex: Object.freeze({ label: "Codex", args: Object.freeze(["login"]), display: "codex login", hint: "Complete Codex sign-in in your browser, then close this window." }),
  agy: Object.freeze({ label: "Antigravity", args: Object.freeze(["login"]), display: "agy login", hint: "Complete Antigravity sign-in in your browser, then close this window." }),
  copilot: Object.freeze({ label: "GitHub Copilot", args: Object.freeze(["login"]), display: "copilot login", hint: "Complete GitHub Copilot sign-in in your browser, then close this window." }),
  qwen: Object.freeze({ label: "Qwen Code", args: Object.freeze([]), display: "qwen", hint: "Pick your sign-in option (or type /auth), finish login, then type /exit or close this window." }),
  opencode: Object.freeze({ label: "OpenCode", args: Object.freeze(["auth", "login"]), display: "opencode auth login", hint: "Pick a provider to sign in, then close this window." }),
});

// Static Windows PowerShell inner script for the interactive sign-in console. Zero user data is interpolated: the
// discovered executable path, JSON argv array, title and hint arrive solely through inherited environment variables.
const WIN_SIGNIN_INNER = [
  "try { $Host.UI.RawUI.WindowTitle = $env:HMD_SIGNIN_TITLE } catch {}",
  "if ($env:HMD_SIGNIN_HINT) { Write-Host $env:HMD_SIGNIN_HINT -ForegroundColor Yellow; Write-Host '' }",
  "$a = @()",
  "if ($env:HMD_SIGNIN_ARGS) { $p = ConvertFrom-Json $env:HMD_SIGNIN_ARGS; if ($null -ne $p) { $a = @($p) } }",
  "& $env:HMD_SIGNIN_EXE @a",
  "$code = $LASTEXITCODE",
  "if ($code -and $code -ne 0) { Write-Host ''; Read-Host \"Sign-in exited with code $code - press Enter to close\" }",
].join("; ");
const WIN_SIGNIN_INNER_B64 = Buffer.from(WIN_SIGNIN_INNER, "utf16le").toString("base64");
const WIN_SIGNIN_LAUNCHER = `Start-Process -FilePath 'powershell.exe' -WindowStyle Normal -ArgumentList '-NoLogo','-NoProfile','-EncodedCommand','${WIN_SIGNIN_INNER_B64}' -Wait`;

const MAC_SIGNIN_APPLESCRIPT = [
  "on run argv",
  '  set cmd to ""',
  "  repeat with a in argv",
  '    set cmd to cmd & quoted form of a & " "',
  "  end repeat",
  '  tell application "Terminal"',
  "    do script cmd",
  "    activate",
  "  end tell",
  "end run",
].join("\n");

const LINUX_TERMINALS = Object.freeze([
  ["x-terminal-emulator", "-e"],
  ["gnome-terminal", "--"],
  ["konsole", "-e"],
  ["xfce4-terminal", "-e"],
  ["xterm", "-e"],
]);

/**
 * Pure helper: build the native interactive-terminal launch spec for one whitelisted CLI sign-in, or null when no
 * external terminal emulator is available on Linux (the caller falls back to the built-in CLI Terminal tab).
 */
export function buildSignInLaunch(cli, binPath, { platform = process.platform, env = process.env, resolveOptions, which = whichOnPath } = {}) {
  const spec = SIGNIN_LAUNCH_CMDS[cli];
  if (!spec) throw Object.assign(new Error(`unsupported sign-in CLI '${cli}' (use ${Object.keys(SIGNIN_LAUNCH_CMDS).join(", ")})`), { status: 400 });
  const bin = typeof binPath === "string" ? binPath.trim() : "";
  if (!bin || /[\0\r\n]/.test(bin)) throw Object.assign(new Error("invalid CLI binary path"), { status: 400 });
  const resolved = resolveDirectCommand(bin, spec.args, { platform, ...(resolveOptions || {}) });
  // Direct Node shims (`qwen.cmd` -> `node cli-entry.js`) bypass PowerShell `.ps1` execution policy; non-Node `.cmd`
  // files still execute natively inside the new interactive PowerShell console via `& $env:HMD_SIGNIN_EXE @a`.
  const targetExe = resolved.viaCmd ? bin : resolved.file;
  const targetArgs = resolved.viaCmd ? [...spec.args] : [...resolved.args];
  const cleanEnv = withZeroFlashEnv(stripAccessToken(env || process.env));
  delete cleanEnv.HIVEMIND_EXEC_HELPER;
  delete cleanEnv.NO_COLOR;
  delete cleanEnv.FORCE_COLOR;
  delete cleanEnv.TERM;
  if (platform === "win32") {
    return {
      mode: "external", cli, label: spec.label, display: spec.display, targetExe, targetArgs,
      file: "powershell.exe",
      args: psHiddenArgs(["-Command", WIN_SIGNIN_LAUNCHER]),
      env: {
        ...cleanEnv,
        HMD_SIGNIN_EXE: targetExe,
        HMD_SIGNIN_ARGS: JSON.stringify(targetArgs),
        HMD_SIGNIN_TITLE: `Hivemind — Sign in to ${spec.label}`,
        HMD_SIGNIN_HINT: spec.hint,
      },
    };
  }
  if (platform === "darwin") {
    return {
      mode: "external", cli, label: spec.label, display: spec.display, targetExe, targetArgs,
      file: "osascript",
      args: ["-e", MAC_SIGNIN_APPLESCRIPT, "--", targetExe, ...targetArgs],
      env: cleanEnv,
    };
  }
  for (const [term, flag] of LINUX_TERMINALS) {
    const found = which(term, { env: cleanEnv, platform });
    if (found) {
      return {
        mode: "external", cli, label: spec.label, display: spec.display, targetExe, targetArgs,
        file: found,
        args: [flag, targetExe, ...targetArgs],
        env: cleanEnv,
      };
    }
  }
  return null;
}

/** 409 CLI_BUSY: this CLI's binary is being replaced right now. */
const updatingError = (cli) => new CliBusyError(cli, "locked", { op: "binary-update", label: "an update" });

/**
 * Launch a real native interactive terminal window for a whitelisted CLI sign-in, invoking onExit({ cli, exitCode })
 * once the sign-in window closes so Hivemind can re-check sign-in status automatically.
 */
export function launchSignInTerminal(cli, binPath, { platform = process.platform, env = process.env, cwd = process.cwd(), spawnImpl, onExit = null, resolveOptions, which = whichOnPath } = {}) {
  const spec = SIGNIN_LAUNCH_CMDS[cli];
  const launch = buildSignInLaunch(cli, binPath, { platform, env, resolveOptions, which });
  if (!launch) return { ok: false, fallback: "terminal", cli, label: spec.label, command: spec.display };
  // v2.5.1 (#13): registered in the same tick as the spawn, so no update can start under the sign-in window
  const activityId = `signin_${crypto.randomBytes(5).toString("hex")}`;
  if (!registerActivity(cli, activityId)) throw updatingError(cli);
  let child;
  try {
    child = spawnHidden(launch.file, launch.args, { cwd, env: launch.env, stdio: "ignore", spawnImpl, reapTree: false });
  } catch (e) { unregisterActivity(cli, activityId); throw e; }
  if (!child?.once) unregisterActivity(cli, activityId); // nothing to observe: never leak the registration
  let done = false;
  const fin = (code) => {
    unregisterActivity(cli, activityId);
    if (done) return;
    done = true;
    if (typeof onExit === "function") { try { onExit({ cli, exitCode: code ?? null }); } catch { /* never derail exit */ } }
  };
  child?.once?.("error", () => fin(null));
  child?.once?.("exit", () => unregisterActivity(cli, activityId));
  child?.once?.("close", (code) => fin(code));
  child?.unref?.();
  return { ok: true, mode: "external", cli, label: launch.label, command: launch.display, pid: child?.pid ?? null };
}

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
    const cli = TERMINAL_KINDS[kind].cli;
    if (cli && isCliUpdating(cli)) throw updatingError(cli); // before the running session is stopped for nothing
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
    const id = `term_${crypto.randomBytes(5).toString("hex")}`;
    // v2.5.1 (#13): final check + registration + spawn in ONE synchronous tick (an update may have started meanwhile)
    if (cli && !registerActivity(cli, id)) throw updatingError(cli);
    const release = () => { if (cli) unregisterActivity(cli, id); };
    let child;
    try {
      child = this.spawnImpl(file, args, { cwd: cwd || process.cwd(), env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, ...extra });
    } catch (e) { release(); throw e; }
    const s = { id, kind, label: cmd.label || TERMINAL_KINDS[kind].label, pid: child.pid ?? null, startedAt: Date.now(), running: true, exitCode: null, cwd: cwd || null, child, backlog: "" };
    this.session = s;
    child.stdout?.setEncoding?.("utf8");
    child.stderr?.setEncoding?.("utf8");
    child.stdout?.on("data", (c) => this.push(s, "stdout", c));
    child.stderr?.on("data", (c) => this.push(s, "stderr", c));
    child.stdin?.on("error", () => { /* session exited */ });
    s.exited = new Promise((resolve) => {
      let done = false;
      const fin = (code, error) => {
        release();
        if (done) return; done = true;
        s.running = false; s.exitCode = code ?? null;
        if (error) this.push(s, "stderr", `\n[failed to start: ${error}]\n`);
        this.flush(s); // all buffered output first, then the exit marker
        this.emit("terminal", { id: s.id, stream: "exit", code: s.exitCode });
        if (this.onExit) { try { this.onExit({ kind: s.kind, id: s.id, exitCode: s.exitCode }); } catch { /* never derail the exit */ } }
        resolve(s.exitCode);
      };
      child.on("error", (e) => fin(null, e.message));
      child.on("exit", release); // "close" can lag behind while a grandchild keeps the pipes open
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
