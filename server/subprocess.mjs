// Zero-flash subprocess helpers (Windows 10 / 11). Every background child process started by the server goes through
// here so no console window (conhost.exe) can ever flash on screen:
//  - windowsHide: true is forced on every spawn / execFile.
//  - npm-style `.cmd` / `.bat` shims that only launch a Node script are resolved to `node <script.js>` directly, so
//    cmd.exe is never spawned for them. cmd.exe /d /s /c is only a fallback for non-Node batch files.
//  - PowerShell always gets -NoLogo -NoProfile -NonInteractive -WindowStyle Hidden.
//  - The server's per-launch HIVEMIND_ACCESS_TOKEN is stripped from every child environment.
//  - Single exception: launchDesktop() (v1.2.2 chat links) starts GUI launchers only (see GUI_LAUNCHERS).
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/**
 * v1.2.4 zero-flash environment for every background child. `AGY_CLI_DISABLE_AUTO_UPDATE=true` (agy honours only "true", never "1") is Antigravity's official
 * switch that stops `agy.exe` from starting its detached `agy.exe --bg-updater`, whose `agy.exe --version` grandchild
 * ran without CREATE_NO_WINDOW and flashed a black console on Windows 10. A value the user set explicitly wins.
 */
export const ZERO_FLASH_ENV = Object.freeze({ AGY_CLI_DISABLE_AUTO_UPDATE: "true" });
export function withZeroFlashEnv(env) {
  const out = { ...env };
  for (const [k, v] of Object.entries(ZERO_FLASH_ENV)) if (out[k] === undefined) out[k] = v;
  return out;
}

/** Copy of env without the server's per-launch API access token (any letter case): child processes never see it. */
export function stripAccessToken(env = process.env) {
  const out = { ...env };
  for (const k of Object.keys(out)) if (k.toUpperCase() === "HIVEMIND_ACCESS_TOKEN") delete out[k];
  return out;
}

/** PowerShell arguments that never show a window or read a profile. extraArgs are appended. */
export function psHiddenArgs(extraArgs = []) {
  return ["-NoLogo", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", ...extraArgs];
}

/** Quote one argument for a cmd.exe /s /c line. Throws on metacharacters (prompts must go through stdin). */
export function cmdQuote(a) {
  const s = String(a);
  if (/[\r\n"%^&|<>!]/.test(s)) throw new Error("unsafe argument for a .cmd shim (prompts must go through stdin)");
  return /[\s]/.test(s) || s === "" ? `"${s}"` : s;
}

const SHIM_MAX_BYTES = 64 * 1024;

/**
 * Find the Node entry script a npm / pnpm / yarn `.cmd` shim launches. Recognises the common forms:
 *   "%_prog%"  "%dp0%\node_modules\pkg\cli.js" %*
 *   "%~dp0\node.exe"  "%~dp0\..\pkg\bin\cli.js" %*
 *   node  "%~dp0\..\pkg\bin\cli.mjs" %*
 * Returns the absolute script path, or null when the shim does not run a Node script.
 */
export function parseNodeShim(text, shimPath) {
  const s = String(text || "");
  if (!/\bnode(?:\.exe)?\b|%_prog%/i.test(s)) return null;
  const m = /"%~?dp0%?\\?([^"%]+?\.(?:c|m)?js)"/i.exec(s);
  if (!m) return null;
  const rel = m[1].replace(/[\\/]+/g, path.sep);
  return path.resolve(path.dirname(shimPath), rel);
}

/**
 * Resolve how to launch `file args` without a console window.
 * Returns { file, args, direct, viaCmd, windowsVerbatimArguments? }:
 *  - direct: true  -> a Node `.cmd` shim resolved to { file: node, args: [script, ...args] } (cmd.exe NEVER spawned)
 *  - viaCmd: true  -> non-Node batch file, run through cmd.exe /d /s /c (verbatim, safely quoted)
 *  - otherwise     -> unchanged (a real .exe or a POSIX binary)
 */
export function resolveDirectCommand(file, args = [], { platform = process.platform, readFile = (p) => fs.readFileSync(p, "utf8"), exists = fs.existsSync, nodePath = process.execPath, comspec = process.env.ComSpec } = {}) {
  const list = Array.isArray(args) ? args.map(String) : [];
  const f = String(file || "");
  if (platform !== "win32" || !/\.(cmd|bat)$/i.test(f)) return { file, args: list, direct: false, viaCmd: false };
  if (/[\r\n"%^&|<>!]/.test(f)) throw new Error("unsafe .cmd/.bat path (shell metacharacters not allowed)");
  let script = null;
  try {
    const text = readFile(f);
    if (typeof text === "string" && text.length <= SHIM_MAX_BYTES) script = parseNodeShim(text, f);
  } catch { script = null; }
  if (script && exists(script)) return { file: nodePath, args: [script, ...list], direct: true, viaCmd: false };
  return {
    file: comspec || "cmd.exe",
    args: ["/d", "/s", "/c", `"${[`"${f}"`, ...list.map(cmdQuote)].join(" ")}"`],
    direct: false, viaCmd: true, windowsVerbatimArguments: true,
  };
}

function hiddenOptions(opts = {}, resolved) {
  const { resolveOptions, execFileImpl, spawnImpl, noHelper, execHelper, reapTree, ...rest } = opts; // eslint-disable-line no-unused-vars
  const env = withZeroFlashEnv(stripAccessToken(rest.env || process.env));
  delete env.HIVEMIND_EXEC_HELPER;
  const out = { ...rest, env, windowsHide: true };
  if (resolved.viaCmd) out.windowsVerbatimArguments = true;
  return out;
}

/**
 * When running inside the Tauri Windows shell, route direct `.exe` spawns through the shell's
 * `--exec-hidden` relay so Windows applies kernel `CREATE_NO_WINDOW` (0x0800_0000) and never
 * creates a flashing ConsoleWindowClass (e.g. for `agy.exe` on Windows 10).
 * v1.2.4: `reapTree: true` adds `--reap-tree`, which makes the relay put the whole tree in a kill-on-close Job Object.
 * It defaults to FALSE and only execHidden() (one-shot probes) turns it on: interactive terminal sessions and bee runs
 * must never force-kill a browser / editor / dev server the user opened from them.
 */
export function wrapWithExecHelper(resolved, opts = {}) {
  const platform = opts.resolveOptions?.platform || process.platform;
  if (platform !== "win32" || opts.noHelper) return resolved;
  // Never rewrite calls when a unit test supplies a mock execFileImpl / spawnImpl without explicitly passing execHelper.
  const helper = opts.execHelper !== undefined
    ? opts.execHelper
    : ((opts.execFileImpl || opts.spawnImpl) ? null : (process.env.HIVEMIND_EXEC_HELPER || null));
  if (!helper || resolved.file === helper) return resolved;
  const exists = opts.resolveOptions?.exists || fs.existsSync;
  if (!exists(helper)) return resolved;
  const reap = opts.reapTree === true ? ["--reap-tree"] : [];
  if (resolved.viaCmd) {
    return {
      ...resolved,
      file: helper,
      args: ["--exec-hidden-cmd", ...reap, resolved.file, resolved.args.join(" ")],
      viaCmd: false,
      windowsVerbatimArguments: false,
      viaHelper: true,
    };
  }
  return { ...resolved, file: helper, args: ["--exec-hidden", ...reap, resolved.file, ...resolved.args], viaHelper: true };
}

/**
 * execFile that never flashes a console: windowsHide forced, Node shims run directly, token stripped.
 * One-shot probes only, so the relay always reaps the whole tree (`--reap-tree`) when the command ends.
 */
export function execHidden(file, args = [], opts = {}, cb) {
  if (typeof opts === "function") { cb = opts; opts = {}; }
  const r = wrapWithExecHelper(resolveDirectCommand(file, args, opts.resolveOptions), { ...opts, reapTree: true });
  const impl = opts.execFileImpl || execFile;
  return impl(r.file, r.args, hiddenOptions(opts, r), cb);
}

/** Promise form of execHidden: resolves { ok, code, stdout, stderr, error } and never rejects. */
export function execHiddenAsync(file, args = [], opts = {}) {
  return new Promise((resolve) => {
    try {
      execHidden(file, args, { encoding: "utf8", ...opts }, (err, stdout, stderr) => {
        resolve({ ok: !err, code: err ? (err.code ?? 1) : 0, stdout: String(stdout || ""), stderr: String(stderr || ""), error: err ? String(err.message || err) : null });
      });
    } catch (e) { resolve({ ok: false, code: null, stdout: "", stderr: "", error: String(e?.message || e) }); }
  });
}

/** v1.2.2: the only programs launchDesktop() may start. All are GUI-subsystem binaries: no console window exists. */
export const GUI_LAUNCHERS = Object.freeze(["explorer.exe", "rundll32.exe", "open", "xdg-open"]);

/**
 * v1.2.2 smart chat links: start File Explorer / the default browser / the default app. argv only (never a shell),
 * token stripped from env, file restricted to GUI_LAUNCHERS. windowsHide is deliberately FALSE here: Windows passes
 * the STARTUPINFO SW_HIDE on through ShellExecute, so a hidden launch would open the folder / browser / app invisibly.
 * These are GUI programs, so no console window can flash either way.
 */
export function launchDesktop(file, args = [], { verbatim = false, timeout = 20_000, execFileImpl = execFile } = {}, cb = () => {}) {
  if (!GUI_LAUNCHERS.includes(file)) throw new Error(`not a desktop launcher: ${file}`);
  return execFileImpl(file, args.map(String), { windowsHide: false, windowsVerbatimArguments: Boolean(verbatim), env: stripAccessToken(process.env), timeout }, cb);
}

/** spawn that never flashes a console: windowsHide forced, Node shims run directly, token stripped. No `--reap-tree` by default. */
export function spawnHidden(file, args = [], opts = {}) {
  const r = wrapWithExecHelper(resolveDirectCommand(file, args, opts.resolveOptions), { ...opts, reapTree: opts.reapTree === true });
  const impl = opts.spawnImpl || spawn;
  return impl(r.file, r.args, hiddenOptions(opts, r));
}

/**
 * Nearest folder at or above `dir` that holds a `.git` entry (folder or worktree file), or null. Pure fs checks, so
 * idle non-git projects never spawn git.exe.
 */
export function findGitRoot(dir, { exists = fs.existsSync } = {}) {
  if (!dir || typeof dir !== "string") return null;
  let cur = path.resolve(dir);
  if (!exists(cur)) return null;
  for (let i = 0; i < 64; i++) {
    if (exists(path.join(cur, ".git"))) return cur;
    const up = path.dirname(cur);
    if (up === cur) return null;
    cur = up;
  }
  return null;
}
