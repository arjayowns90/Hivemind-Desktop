// Mechanism: Background Commands — no console window ever flashes and children never see the access token
// (docs/DESIGN_RULES.md BG-01..BG-05). Node checks cover server/ and scripts/; the Rust check covers every
// `Command::new` (and raw CreateProcess / ShellExecute / WinExec) that can run on Windows anywhere under src-tauri/.
import path from "node:path";
import { pathToFileURL } from "node:url";
import { blockAfter, findCalls, matchParen, stripJsComments, verdict } from "./_scan.mjs";

export const guardMeta = {
  id: "background_commands",
  mechanism: "Background Commands",
  rules: [
    "background_commands:node-spawn-hidden",
    "background_commands:wrappers-hide-and-strip",
    "background_commands:powershell-hidden-args",
    "background_commands:rust-no-console",
    "background_commands:cli-update-gated",
  ],
};

/** The safe wrapper module (allowed to call child_process directly). */
export const WRAPPER_FILE = "server/subprocess.mjs";
/** Folders whose Node code may start child processes; each raw call must pass windowsHide: true itself. */
export const NODE_SPAWN_DIRS = Object.freeze(["server", "scripts"]);
/** child_process entry points (and their injectable *Impl twins) that must pass windowsHide: true. */
const RAW_NAMES = "spawn|spawnSync|execFile|execFileSync|execSync|exec|fork";
const RAW_CALL_RE = new RegExp(`(?<![.\\w$])(?:${RAW_NAMES}|spawnImpl|execFileImpl|forkImpl)\\s*\\(`);
/** Rust launches that never need CREATE_NO_WINDOW: argv[0] literals that only exist off Windows. */
const RUST_UNIX_ONLY_PROGRAM = /^"\/(?:usr\/)?(?:s?bin|local\/bin)\//;
/**
 * Narrow, justified exceptions for Rust launches that are SUPPOSED to be user-visible. Each entry must still match a
 * real call (a stale entry fails the check), so the list can never silently grow wider than the code.
 */
export const RUST_VISIBLE_ALLOWLIST = Object.freeze([
  {
    file: "src-tauri/src/lib.rs",
    fn: "handoff_to_new_version",
    program: "exe",
    why: "starts the freshly installed GUI-subsystem hivemind-desktop.exe (windows_subsystem = \"windows\") after a one-click update; its window is the point, and CREATE_NO_WINDOW is ignored for GUI programs",
  },
]);

/** child_process namespace / renamed bindings in a file: `import * as cp`, `import cp`, `require("child_process")`, `{ spawn as sp }`. */
function childProcessAliases(src) {
  const ns = new Set();
  const renamed = new Set();
  const from = String.raw`["'](?:node:)?child_process["']`;
  for (const m of src.matchAll(new RegExp(String.raw`import\s+(?:\*\s+as\s+)?([A-Za-z_$][\w$]*)\s*(?:,\s*\{[^}]*\})?\s*from\s*${from}`, "g"))) ns.add(m[1]);
  for (const m of src.matchAll(new RegExp(String.raw`(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:await\s+import|require)\(\s*${from}\s*\)`, "g"))) ns.add(m[1]);
  for (const m of src.matchAll(new RegExp(String.raw`(?:import\s*\{([^}]*)\}\s*from|(?:const|let|var)\s*\{([^}]*)\}\s*=\s*(?:await\s+import|require)\(\s*)\s*${from}`, "g"))) {
    for (const part of (m[1] || m[2] || "").split(",")) {
      const r = new RegExp(String.raw`^\s*(?:${RAW_NAMES})\s*(?:as|:)\s*([A-Za-z_$][\w$]*)\s*$`).exec(part);
      if (r) renamed.add(r[1]);
    }
  }
  return { ns: [...ns], renamed: [...renamed] };
}

/** Options object of a call: inline `{ … }` text, or the body of a same-file `const opts = { … }` it names. */
function callOptionsText(src, args) {
  const optVar = /,\s*([A-Za-z_$][\w$]*)\s*\)?\s*$/.exec(args)?.[1];
  if (!optVar) return args;
  const decl = new RegExp(`(?:const|let|var)\\s+${optVar.replace(/\$/g, "\\$")}\\s*=\\s*\\{`).exec(src);
  if (!decl) return args;
  const open = src.indexOf("{", decl.index);
  const close = matchParen(src, open, ["{", "}"]);
  return `${args}\n${close < 0 ? "" : src.slice(open, close + 1)}`;
}

/** Problems with one Node file's raw child_process calls (exported for tests). */
export function nodeSpawnProblems(rel, text) {
  if (!/child_process|spawnImpl|execFileImpl|forkImpl/.test(text)) return [];
  const src = stripJsComments(text);
  const { ns, renamed } = childProcessAliases(src);
  const names = [RAW_CALL_RE.source.slice(0, -"\\s*\\(".length)];
  if (ns.length) names.push(`(?<![.\\w$])(?:${ns.map((n) => n.replace(/\$/g, "\\$")).join("|")})\\s*\\.\\s*(?:${RAW_NAMES})`);
  if (renamed.length) names.push(`(?<![.\\w$])(?:${renamed.map((n) => n.replace(/\$/g, "\\$")).join("|")})`);
  const re = new RegExp(`(?:${names.join("|")})\\s*\\(`);
  const out = [];
  for (const c of findCalls(src, re)) {
    if (/^\s*(?:function|async function)\s/.test(src.slice(Math.max(0, c.index - 16), c.index + 1))) continue; // a declaration, not a call
    const label = c.name.replace(/\s*\($/, "").replace(/\s+/g, "");
    if (/^exec/.test(label) && !/child_process/.test(text)) continue; // a local helper named exec*, not child_process
    const opts = callOptionsText(src, c.args);
    if (!/windowsHide\s*:\s*true/.test(opts)) out.push(`${rel}:${c.line}: ${label}(…) without windowsHide: true (use spawnHidden/execHidden from server/subprocess.mjs, or pass it inline)`);
    if (/\bshell\s*:\s*(?!false\b|undefined\b|null\b)/.test(opts)) out.push(`${rel}:${c.line}: ${label}(…) with a shell option (spawn the program with an argv array instead)`);
    if (/^\s*["'`]cmd(?:\.exe)?["'`]/i.test(c.args) && /["'`]\/c["'`][\s\S]*["'`]start["'`]/i.test(c.args)) out.push(`${rel}:${c.line}: ${label}("cmd", ["/c", "start", …]) opens a console (launch the target directly)`);
  }
  return out;
}

/** True when a `.creation_flags(…)` inside `text` includes CREATE_NO_WINDOW (by name or the 0x0800_0000 bit). */
export function hasNoWindowFlag(text) {
  for (const m of String(text).matchAll(/\.creation_flags\s*\(/g)) {
    const open = m.index + m[0].length - 1;
    const close = matchParen(text, open);
    const arg = close < 0 ? "" : text.slice(open + 1, close);
    if (/\bCREATE_NO_WINDOW\b/.test(arg)) return true;
    for (const lit of arg.matchAll(/0x([0-9a-fA-F_]+)/g)) if ((parseInt(lit[1].replace(/_/g, ""), 16) & 0x08000000) !== 0) return true;
  }
  return false;
}

/** Is a `#[cfg(…)]` predicate guaranteed false on Windows? */
function cfgExcludesWindows(pred) {
  const p = pred.replace(/\s+/g, "");
  if (/^not\((?:windows|target_os="windows"|target_family="windows")\)$/.test(p)) return true;
  if (/windows/.test(p)) return false;
  return /^(?:unix|target_family="unix"|target_os="(?:macos|linux|ios|android|freebsd|openbsd|netbsd)")$/.test(p)
    || /^any\((?:(?:unix|target_os="[a-z]+"),?)+\)$/.test(p);
}

/** [start, end) ranges of Rust items/blocks that only compile off Windows (`#[cfg(not(windows))]`, `#[cfg(unix)]`, …). */
function nonWindowsRanges(code) {
  const ranges = [];
  for (const m of code.matchAll(/#\[cfg\(/g)) {
    const open = m.index + m[0].length - 1;
    const close = matchParen(code, open);
    if (close < 0 || !cfgExcludesWindows(code.slice(open + 1, close))) continue;
    const brace = code.indexOf("{", close);
    const semi = code.indexOf(";", close);
    if (brace < 0 || (semi >= 0 && semi < brace)) { ranges.push([m.index, semi < 0 ? code.length : semi + 1]); continue; }
    const end = matchParen(code, brace, ["{", "}"]);
    ranges.push([m.index, end < 0 ? code.length : end + 1]);
  }
  return ranges;
}

/** [{ name, start, end }] of every `fn` body (brace matched); innermost-first lookup via fnAt(). */
function fnRanges(code) {
  const out = [];
  for (const m of code.matchAll(/\bfn\s+([A-Za-z_]\w*)\s*(?:<[^{;]*?>)?\s*\(/g)) {
    const paramsClose = matchParen(code, m.index + m[0].length - 1);
    if (paramsClose < 0) continue;
    const brace = code.indexOf("{", paramsClose);
    const semi = code.indexOf(";", paramsClose);
    if (brace < 0 || (semi >= 0 && semi < brace)) continue; // trait method declaration
    const end = matchParen(code, brace, ["{", "}"]);
    out.push({ name: m[1], start: brace, end: end < 0 ? code.length : end + 1 });
  }
  return out;
}
const fnAt = (fns, i) => fns.filter((f) => f.start <= i && i < f.end).sort((a, b) => (a.end - a.start) - (b.end - b.start))[0] || null;

/** Problems with one Rust file's process launches (exported for tests). `allow` = RUST_VISIBLE_ALLOWLIST; `used` collects hit entries. */
export function rustSpawnProblems(rel, code, allow = RUST_VISIBLE_ALLOWLIST, used = new Set()) {
  if (!/Command::new|CreateProcess|ShellExecute|WinExec/.test(code)) return [];
  const out = [];
  const nonWin = nonWindowsRanges(code);
  const fns = fnRanges(code);
  const lineOf = (i) => code.slice(0, i).split("\n").length;
  const offWindows = (i) => nonWin.some(([a, b]) => a <= i && i < b);
  for (const m of code.matchAll(/\bCommand::new\s*\(/g)) {
    if (offWindows(m.index)) continue;
    const open = m.index + m[0].length - 1;
    const close = matchParen(code, open);
    const program = (close < 0 ? "" : code.slice(open + 1, close)).trim();
    if (RUST_UNIX_ONLY_PROGRAM.test(program)) continue;
    const fn = fnAt(fns, m.index);
    const hit = allow.find((a) => a.file === rel && a.fn === fn?.name && a.program === program);
    if (hit) { used.add(hit); continue; }
    const stmtEnd = code.indexOf(";", close < 0 ? m.index : close);
    if (hasNoWindowFlag(code.slice(m.index, stmtEnd < 0 ? code.length : stmtEnd))) continue;
    // `let mut cmd = Command::new(…)` + a later `cmd….creation_flags(CREATE_NO_WINDOW)` statement in the same fn
    const head = code.slice(Math.max(0, code.lastIndexOf("\n", m.index)), m.index);
    const v = /let\s+(?:mut\s+)?(\w+)\s*(?::\s*[\w:<>]+\s*)?=\s*(?:(?:std|tokio)::process::)?$/.exec(head)?.[1];
    if (v && fn) {
      const body = code.slice(m.index, fn.end);
      const stmts = [...body.matchAll(new RegExp(`(?<![\\w.])${v}\\s*\\.`, "g"))].map((s) => { const e = body.indexOf(";", s.index); return body.slice(s.index, e < 0 ? body.length : e); });
      if (stmts.some(hasNoWindowFlag)) continue;
    }
    out.push(`${rel}:${lineOf(m.index)}: Command::new(${program}) can run on Windows without .creation_flags(CREATE_NO_WINDOW)`);
  }
  for (const m of code.matchAll(/\b(?:CreateProcess(?:AsUser)?[AW]?|ShellExecute(?:Ex)?[AW]?|WinExec)\s*\(/g)) {
    if (offWindows(m.index) || /\bfn\s+$/.test(code.slice(Math.max(0, m.index - 8), m.index))) continue;
    out.push(`${rel}:${lineOf(m.index)}: raw ${m[0].replace(/\s*\($/, "")}(…) launch: use std::process::Command + CREATE_NO_WINDOW (or add a justified RUST_VISIBLE_ALLOWLIST entry)`);
  }
  return out;
}

/** PowerShell args passed as a variable (`const args = helperArgs(…)`) whose builder returns psHiddenArgs(…). */
function argsBuiltHidden(src, args) {
  const v = /^\s*["'`][^"'`]+["'`]\s*,\s*([A-Za-z_$][\w$]*)\s*[,)]?/.exec(args)?.[1];
  if (!v) return false;
  const rhs = new RegExp(`(?:const|let|var)\\s+${v}\\s*=\\s*([^;\\n]+)`).exec(src)?.[1] || "";
  if (/psHiddenArgs\(/.test(rhs)) return true;
  const fn = /^\s*([A-Za-z_$][\w$]*)\s*\(/.exec(rhs)?.[1];
  if (!fn) return false;
  const at = src.search(new RegExp(`function\\s+${fn}\\s*\\(`));
  return at >= 0 && /return\s+psHiddenArgs\(/.test(blockAfter(src, src.indexOf(")", at)));
}

export async function run(ctx) {
  const out = [];
  const server = ctx.list({ under: "server", ext: [".mjs", ".js", ".cjs"] });

  const unhidden = [];
  for (const dir of NODE_SPAWN_DIRS) {
    for (const { rel, text } of ctx.list({ under: dir, ext: [".mjs", ".js", ".cjs"] })) {
      if (rel !== WRAPPER_FILE) unhidden.push(...nodeSpawnProblems(rel, text));
    }
  }
  out.push(verdict("background_commands:node-spawn-hidden", unhidden));

  const wrap = [];
  try {
    const sp = await import(pathToFileURL(path.join(ctx.root, WRAPPER_FILE)).href);
    const env = { HIVEMIND_ACCESS_TOKEN: "secret", hivemind_access_token: "secret2", KEEP_ME: "1" };
    let spawned = null; let execd = null;
    sp.spawnHidden("git", ["status"], { env, spawnImpl: (f, a, o) => { spawned = o; return {}; }, resolveOptions: { platform: "linux" } });
    sp.execHidden("git", ["status"], { env, execFileImpl: (f, a, o) => { execd = o; return {}; }, resolveOptions: { platform: "linux" } }, () => {});
    for (const [name, o] of [["spawnHidden", spawned], ["execHidden", execd]]) {
      if (!o) { wrap.push(`${WRAPPER_FILE}: ${name} never reached its spawn implementation`); continue; }
      if (o.windowsHide !== true) wrap.push(`${WRAPPER_FILE}: ${name} must force windowsHide: true`);
      if (Object.keys(o.env || {}).some((k) => k.toUpperCase() === "HIVEMIND_ACCESS_TOKEN")) wrap.push(`${WRAPPER_FILE}: ${name} leaked HIVEMIND_ACCESS_TOKEN into the child env`);
      if (o.env?.KEEP_ME !== "1") wrap.push(`${WRAPPER_FILE}: ${name} dropped the caller's env`);
    }
  } catch (e) { wrap.push(`${WRAPPER_FILE}: wrapper self-test failed: ${e?.message || e}`); }
  if (!/childEnv\s*=\s*[^;\n]*stripAccessToken\(/.test(ctx.text("server/runners.mjs") || "")) wrap.push("server/runners.mjs: bee child env must be built with stripAccessToken()");
  out.push(verdict("background_commands:wrappers-hide-and-strip", wrap));

  const ps = [];
  for (const { rel, text } of server) {
    if (!/powershell/i.test(text)) continue;
    const src = stripJsComments(text);
    for (const c of findCalls(src, /(?<![.\w])\w+\s*\(\s*["'`](?:powershell|pwsh)(?:\.exe)?["'`]/i)) {
      if (!/psHiddenArgs\(/.test(c.args) && !argsBuiltHidden(src, c.args)) ps.push(`${rel}:${c.line}: PowerShell launched without psHiddenArgs()`);
    }
  }
  out.push(verdict("background_commands:powershell-hidden-args", ps));

  const rustBad = [];
  const used = new Set();
  for (const { rel } of ctx.list({ under: "src-tauri", ext: ".rs" })) rustBad.push(...rustSpawnProblems(rel, ctx.rust(rel), RUST_VISIBLE_ALLOWLIST, used));
  for (const a of RUST_VISIBLE_ALLOWLIST) if (!used.has(a)) rustBad.push(`${a.file}: stale RUST_VISIBLE_ALLOWLIST entry (fn ${a.fn}, Command::new(${a.program})) matches no call; remove it`);
  out.push(verdict("background_commands:rust-no-console", rustBad));
  // BG-05 (v2.4): CLI auto-update is opt-in, runs only the allowlisted npm update through the hidden executor, after the gate
  const cu = [];
  const CW = "server/cli_watcher.mjs";
  const cw = stripJsComments(ctx.text(CW) || "");
  const fnBody = (src, re) => { const m = re.exec(src); if (!m) return ""; const close = matchParen(src, src.indexOf("(", m.index)); return close < 0 ? "" : blockAfter(src, close); };
  if (!/export function createCliWatcher\(\{[^)]*\bautoUpdateEnabled = false\b/.test(cw)) cu.push(`${CW}: createCliWatcher() must default autoUpdateEnabled to false (opt-in)`);
  if (!/const defaultExec = \(file, args, opts\) => execHiddenAsync\(file, args, opts\);/.test(cw)) cu.push(`${CW}: the default executor must be execHiddenAsync (BG-01..BG-03)`);
  const upd = fnBody(cw, /\basync function updateCli\(/);
  const gateAt = upd.indexOf("canAutoUpdate(cliId");
  const execAt = upd.search(/runImpl\(npmExe, \["install", "-g", `\$\{pkg\}@latest`\], \{ timeout: UPDATE_TIMEOUT_MS \}\)/);
  if (!upd) cu.push(`${CW}: updateCli() is missing`);
  else {
    if (execAt < 0) cu.push(`${CW}: updateCli() must run exactly npm install -g <npmPackage>@latest (argv, no shell)`);
    if (gateAt < 0 || (execAt >= 0 && gateAt > execAt)) cu.push(`${CW}: updateCli() must check canAutoUpdate() BEFORE running npm`);
    if (!/NPM_PACKAGE_RE\.test\(pkg\)/.test(upd)) cu.push(`${CW}: updateCli() must validate the allowlisted npmPackage`);
    // v2.5.0 (#16): npm is the ABSOLUTE npm(.cmd) launcher from resolveNpmCommand() (a bare "npm" never starts on Windows)
    if (!/npmExe = npmCommand\(\)/.test(upd) || !/export function resolveNpmCommand\(/.test(cw)) cu.push(`${CW}: npm updates must run the absolute npm launcher resolved by resolveNpmCommand()`);
    // v2.5.0 (#15): "updated" only for a strictly newer re-probed version (semantic compare, downgrades rejected)
    if (!/compareSemver\(version, before\)/.test(upd) || !/cmp > 0 \? "updated"/.test(upd)) cu.push(`${CW}: updateCli() must report "updated" only when compareSemver(new, old) > 0`);
    if (!/previousVersion/.test(upd) || !/probeCli\(/.test(upd)) cu.push(`${CW}: updateCli() must record previousVersion and re-probe the CLI`);
    // v2.5.0: confirmed native installs run ONLY the allowlisted official `<resolved exe> update` (claude / agy / codex)
    const nativeAt = upd.search(/runImpl\(nativeExe, \[\.\.\.NATIVE_UPDATE_ARGS\[cliId\]\], \{ timeout: UPDATE_TIMEOUT_MS \}\)/);
    const lockAt = upd.indexOf('lock.withLock(cliId, { op: "binary-update"');
    if (nativeAt < 0) cu.push(`${CW}: native updates must run exactly <resolved exe> + NATIVE_UPDATE_ARGS[cliId] (argv, no shell)`);
    if (gateAt < 0 || (nativeAt >= 0 && gateAt > nativeAt)) cu.push(`${CW}: updateCli() must check canAutoUpdate() BEFORE running a native update`);
    if (lockAt < 0 || (execAt >= 0 && lockAt > execAt) || (nativeAt >= 0 && lockAt > nativeAt)) cu.push(`${CW}: every update must run inside the shared cliLock.withLock() (V2M-04)`);
    if (!/channel === "native" && meta\.nativeUpdate && Object\.hasOwn\(NATIVE_UPDATE_ARGS, cliId\) && nativeExeOk\(cliId, exe\)/.test(upd) || !/const npmOk = channel !== "native"/.test(upd)) cu.push(`${CW}: the update method must follow the detected install channel (native self-update only for a confirmed native binary, npm never for a native install)`);
  }
  if (!/export const NATIVE_UPDATE_ARGS = Object\.freeze\(\{ claude: Object\.freeze\(\["update"\]\), agy: Object\.freeze\(\["update"\]\), codex: Object\.freeze\(\["update"\]\) \}\);/.test(cw)) cu.push(`${CW}: NATIVE_UPDATE_ARGS must allowlist exactly claude / agy / codex \`update\``);
  if (!/return new RegExp\(`\^\$\{cliId\}\(\?:\\\\\.exe\)\?\$`, "i"\)\.test\(path\.basename\(exePath\)\)/.test(fnBody(cw, /\bfunction nativeExeOk\(/)) || !/path\.isAbsolute\(exePath\)/.test(fnBody(cw, /\bfunction nativeExeOk\(/))) cu.push(`${CW}: a native self-update target must be the CLI's own absolute binary`);
  if (/shell:\s*true/.test(cw)) cu.push(`${CW}: CLI updates never run through a shell`);
  const can = fnBody(cw, /\bfunction canAutoUpdate\(/);
  if (!/pinnedVersion/.test(can) || !/a bee is actively using this CLI/.test(can) || !/if \(!autoUpdate && forceManual !== true\)/.test(can)) cu.push(`${CW}: canAutoUpdate() must block pinned CLIs, CLIs a bee is using, and (unless Update Now) auto-update while off`);
  const tick = fnBody(cw, /\basync function autoUpdateTick\(/);
  if (!/^\{\s*if \(!autoUpdate \|\| autoRunning\) return/.test(tick)) cu.push(`${CW}: autoUpdateTick() must do nothing (no probe, no network) unless auto-update is on`);
  if (!/\.unref\?\.\(\)/.test(fnBody(cw, /\bfunction startAutoUpdateTimer\(/))) cu.push(`${CW}: the periodic auto-update timer must be unref()'d`);
  const v2c = fnBody(stripJsComments(ctx.text("server/v2_routes.mjs") || ""), /\basync function close\(/);
  if (!/stopAutoUpdateTimer\(\)/.test(v2c)) cu.push("server/v2_routes.mjs: v2.close() must stop the CLI auto-update timer");
  out.push(verdict("background_commands:cli-update-gated", cu));
  return out;
}
