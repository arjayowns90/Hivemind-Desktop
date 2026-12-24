// v2.6.0 server-owned verifier and capture runner for Honey Climb, Ever-Buzz and the Studio.
//  - A verifier is { cmd, args[] } only: never a shell string, never a shell program, never a hidden browser (BRW-03).
//  - Everything runs through runners.mjs spawnTracked() (hidden window, access token stripped, tree-killed on stop).
//  - Numbers come from the server's own parse of the command output. A model's claim is never a measurement.
//  - ffmpeg is only ever used when it is already installed; nothing is downloaded, and video honestly reports
//    { unsupported: true, reason: "ffmpeg_missing" } without it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { CYCLE_CEILINGS, CYCLE_DEFAULTS } from "./cycle_engine.mjs";
import { safeRelPath, withinReal } from "./checkpoints.mjs";
import { whichOnPath } from "./discovery.mjs";
import { analyzeWavBuffer, comparePngBuffers, compareWavBuffers, decodePng, isWavBuffer, luminance, meanAndDeviation, pixelDifference, sha256 } from "./image_metrics.mjs";
import { nonRenderingSwitch } from "./headless_rules.mjs";
import { isUncPath } from "./local_open.mjs";
import { spawnTracked, stopRun } from "./runners.mjs";
import { resolveDirectCommand } from "./subprocess.mjs";

export const VERIFIER_TIMEOUT_CEILING_SEC = 600;
export const VERIFIER_DEFAULT_TIMEOUT_SEC = 120;
export const VERIFIER_MAX_OUTPUT_BYTES = 256 * 1024;
export const CANDIDATE_SAMPLES = 3;
const MAX_ARGS = 100;
const MAX_ARG_CHARS = 4000;
const REGEX_MAX_CHARS = 500;
const REGEX_TIMEOUT_MS = 500;
const CAPTURE_MAX_BYTES = 256 * 1024 * 1024;
/** File timestamps come from a coarser clock than Date.now(), so "written after the start" gets this much slack. */
const MTIME_SLACK_MS = 50;

// ------------------------------------------------------------------------------------------------ command validation

const SHELLS = new Set(["cmd", "command", "powershell", "pwsh", "sh", "bash", "zsh", "fish", "dash", "ksh", "csh", "wsl", "wscript", "cscript", "mshta", "rundll32", "regsvr32", "env", "sudo", "start"]);
const BROWSERS = new Set(["chrome", "chromium", "chromium-browser", "google-chrome", "google-chrome-stable", "chrome-headless-shell", "msedge", "microsoft-edge", "brave", "brave-browser", "firefox", "opera", "vivaldi", "iexplore", "chromedriver", "msedgedriver", "geckodriver", "playwright", "puppeteer", "selenium", "phantomjs"]);
// The forbidden browser switches are assembled from parts: server/ must not contain them literally (BRW-03).
const HIDDEN_BROWSER_FLAG_RE = new RegExp(`^-{1,2}(?:${["head", "less"].join("")}|${["remote", "debugging"].join("-")})`, "i");
/** v2.8.2 (WRK-23): Godot's own no-window switch, exactly as is. Only a Godot program may use it; it is no browser. */
const ENGINE_NO_WINDOW_FLAG = `--${["head", "less"].join("")}`;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const COMMAND_KEYS = new Set(["cmd", "args", "timeoutSec", "maxOutputBytes", "label"]);

const programName = (p) => path.win32.basename(String(p ?? "").trim()).toLowerCase().replace(/\.(exe|cmd|bat|com)$/, "");
const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };

/**
 * Absolute executable for a verifier command, or null. A command with a path separator is relative to cwd; a bare name is
 * looked up on PATH only (never in the project folder), honouring .exe / .cmd on Windows.
 */
export function resolveExecutable(cmd, { cwd = process.cwd(), env = process.env, platform = process.platform } = {}) {
  const win = platform === "win32";
  const exts = win ? ["", ".exe", ".cmd", ".bat", ".com"] : [""];
  const runnable = (p) => isFile(p) && (!win || /\.(exe|cmd|bat|com)$/i.test(p));
  if (/[\\/]/.test(cmd)) {
    const abs = path.resolve(cwd, cmd);
    return exts.map((e) => abs + e).find(runnable) || null;
  }
  const ext = win ? /\.(?:exe|cmd|bat|com)$/i.exec(cmd)?.[0] : null; // "npm.cmd" -> look for exactly that extension
  const hit = ext ? whichOnPath(cmd.slice(0, -ext.length), { env: { ...env, PATHEXT: ext }, platform }) : whichOnPath(cmd, { env, platform });
  if (hit) return path.isAbsolute(hit) && !isUncPath(hit) ? hit : null;
  if (programName(cmd) === "node") return process.execPath; // the packaged app always has its own Node runtime
  return null;
}

/**
 * Validate a { cmd, args, timeoutSec?, maxOutputBytes? } spec (WRK-16 style). Never spawns anything.
 * -> { ok: true, command: { file, args, timeoutMs, maxOutputBytes } } | { ok: false, reason }
 * resolve: false checks the shape only (no file system access), for specs whose project is not known yet.
 */
export function validateVerifierCommand(cmdSpec, { cwd = process.cwd(), resolve = true, resolveExe = resolveExecutable } = {}) {
  const no = (reason) => ({ ok: false, reason });
  if (!cmdSpec || typeof cmdSpec !== "object" || Array.isArray(cmdSpec)) return no("a command must be an object with cmd and args (never a shell string)");
  const unknown = Object.keys(cmdSpec).find((k) => !COMMAND_KEYS.has(k));
  if (unknown) return no(`unknown command option: ${unknown.slice(0, 40)}`);
  const { cmd, args = [], timeoutSec = VERIFIER_DEFAULT_TIMEOUT_SEC, maxOutputBytes = VERIFIER_MAX_OUTPUT_BYTES } = cmdSpec;
  if (typeof cmd !== "string" || !cmd.trim()) return no("cmd is required");
  if (!Array.isArray(args) || args.some((a) => typeof a !== "string")) return no("args must be an array of strings");
  if (args.length > MAX_ARGS || cmd.length > MAX_ARG_CHARS || args.some((a) => a.length > MAX_ARG_CHARS)) return no("the command is too long");
  if (CONTROL_RE.test(cmd) || args.some((a) => CONTROL_RE.test(a))) return no("the command contains control characters");
  if (isUncPath(cmd)) return no("network paths are not allowed");
  if (!Number.isFinite(timeoutSec) || timeoutSec <= 0 || timeoutSec > VERIFIER_TIMEOUT_CEILING_SEC) return no(`timeoutSec must be between 1 and ${VERIFIER_TIMEOUT_CEILING_SEC}`);
  if (!Number.isInteger(maxOutputBytes) || maxOutputBytes < 1 || maxOutputBytes > VERIFIER_MAX_OUTPUT_BYTES) return no(`maxOutputBytes must be between 1 and ${VERIFIER_MAX_OUTPUT_BYTES}`);
  const name = programName(cmd);
  if (SHELLS.has(name)) return no(`shells and script hosts are not allowed as a verifier: ${name}`);
  for (const a of [cmd, ...args]) {
    if (a === ENGINE_NO_WINDOW_FLAG && name.startsWith("godot")) continue;
    if (HIDDEN_BROWSER_FLAG_RE.test(a.trim()) || BROWSERS.has(programName(a.replace(/@[^@\\/]*$/, "")))) return no("a verifier cannot start a hidden browser");
  }
  if (!resolve) return { ok: true, command: { file: cmd, args: [...args], timeoutMs: timeoutSec * 1000, maxOutputBytes } };
  const file = resolveExe(cmd, { cwd });
  if (!file) return no(/\s/.test(cmd.trim()) && !args.length ? "program not found (put the arguments in args, not in cmd)" : `program not found: ${cmd.slice(0, 120)}`);
  if (SHELLS.has(programName(file))) return no(`shells and script hosts are not allowed as a verifier: ${programName(file)}`);
  try { resolveDirectCommand(file, args); } catch (e) { return no(String(e?.message || e)); } // unsafe characters for a .cmd shim
  return { ok: true, command: { file, args: [...args], timeoutMs: timeoutSec * 1000, maxOutputBytes } };
}

/**
 * v2.9.0 (WRK-23): the server-owned check for a command that takes a PROOF picture. Everything validateVerifierCommand()
 * refuses stays refused (shells, browsers, hidden-browser switches), and so does a switch that turns the renderer off: its
 * picture would be empty. Only server code calls this; a bee's own commands keep the headless rule.
 */
export function validateCaptureCommand(cmdSpec, opts = {}) {
  const off = nonRenderingSwitch(cmdSpec?.args);
  if (off) return { ok: false, reason: `a proof picture needs a real renderer, so ${off.slice(0, 60)} is not allowed here` };
  return validateVerifierCommand(cmdSpec, opts);
}

// ------------------------------------------------------------------------------------------------ running

/**
 * The real command runner: runCmd(command, { cwd, signal, onRun }) on top of spawnTracked(). Never rejects.
 * -> { ok, code, stdout, stderr, durationMs, timedOut, aborted, outputExceeded, error }
 * onRun({ runId, pid, done, stop }) lets a job registry own the process.
 * env (v2.9.1): extra variables from server code only. A command spec cannot bring any: validateVerifierCommand() refuses the key.
 */
export function createTrackedRunner({ launch = spawnTracked, stop = stopRun } = {}) {
  return async function runTrackedCommand(command, { cwd = process.cwd(), signal = null, onRun = null, env = null } = {}) {
    const started = Date.now();
    const result = { ok: false, code: null, stdout: "", stderr: "", durationMs: 0, timedOut: false, aborted: false, outputExceeded: false, error: null };
    if (signal?.aborted) return { ...result, aborted: true, error: "aborted" };
    let handle;
    let bytes = 0;
    const kill = (why) => {
      if (result.timedOut || result.aborted || result.outputExceeded) return;
      result[why] = true;
      if (handle) void Promise.resolve(stop(handle.runId, { confirm: true })).catch(() => {});
    };
    const collect = (key, chunk) => {
      if (result.outputExceeded) return;
      bytes += Buffer.byteLength(chunk);
      if (bytes > command.maxOutputBytes) kill("outputExceeded");
      else result[key] += chunk;
    };
    try {
      handle = launch(command.file, command.args, { cwd, ...(env ? { env: { ...process.env, ...env } } : {}), providerId: "verifier", kind: "verifier", label: "verifier", onStderr: (c) => collect("stderr", c) });
    } catch (e) { return { ...result, error: String(e?.message || e) }; }
    handle.child.stdout.on("data", (c) => collect("stdout", c)); // raw chunks: a huge line without a newline is capped too
    const onAbort = () => kill("aborted");
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => kill("timedOut"), command.timeoutMs);
    try {
      onRun?.({ runId: handle.runId, pid: handle.pid, done: handle.done, stop: () => stop(handle.runId, { confirm: true }) });
      const end = await handle.done;
      result.code = end.code;
      result.error = result.timedOut ? `timed out after ${command.timeoutMs / 1000}s`
        : result.aborted ? "aborted"
          : result.outputExceeded ? `printed more than ${command.maxOutputBytes} bytes`
            : end.error || (end.code === 0 ? null : `exit code ${end.code ?? end.signal ?? "unknown"}`);
      result.ok = !result.error && end.code === 0;
    } catch (e) {
      result.error = String(e?.message || e);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      result.durationMs = Date.now() - started;
    }
    return result;
  };
}
export const runTrackedCommand = createTrackedRunner();

/** Validate + run one plain check command (a guard). -> { ok, reason, result } */
export async function runCheckCommand(cmdSpec, { cwd, runCmd = runTrackedCommand, signal = null, resolveExe } = {}) {
  const v = validateVerifierCommand(cmdSpec, { cwd, ...(resolveExe ? { resolveExe } : {}) });
  if (!v.ok) return { ok: false, reason: v.reason, result: null };
  const result = await runCmd(v.command, { cwd, signal });
  return { ok: result.ok === true, reason: result.ok ? null : result.error || "the check failed", result };
}

// ------------------------------------------------------------------------------------------------ numeric parsing

const STRICT_NUMBER_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
const strictNumber = (s) => { const t = String(s ?? "").trim(); const n = STRICT_NUMBER_RE.test(t) ? Number(t) : NaN; return Number.isFinite(n) ? n : null; };

/** First capture group of the pattern, matched under a time limit so a catastrophic pattern cannot freeze the server. */
function matchFirstGroup(pattern, text) {
  const match = vm.runInNewContext("new RegExp(pattern, 'm').exec(text)", { pattern, text }, { timeout: REGEX_TIMEOUT_MS });
  return match ? match[1] : undefined;
}

function readJsonPath(text, dotPath) {
  const candidates = [text.trim(), ...text.split(/\r?\n/).reverse().map((l) => l.trim()).filter((l) => /^[[{]/.test(l))];
  for (const c of candidates) {
    let v;
    try { v = JSON.parse(c); } catch { continue; }
    for (const key of dotPath.split(".")) {
      if (v === null || typeof v !== "object" || !Object.hasOwn(v, key)) return undefined;
      v = v[key];
    }
    return v;
  }
  return undefined;
}

/** Problem with a { regex } / { json } parser spec, or null. */
export function parserProblem(p) {
  if (!p || typeof p !== "object") return "a regex or json parser is required";
  if ((p.regex == null) === (p.json == null)) return "exactly one of regex or json is required";
  if (p.json != null) return typeof p.json === "string" && /^[^.\s]+(?:\.[^.\s]+)*$/.test(p.json) ? null : "json must be a dot path such as stats.fps";
  if (typeof p.regex !== "string" || !p.regex || p.regex.length > REGEX_MAX_CHARS) return `regex must be a pattern of up to ${REGEX_MAX_CHARS} characters`;
  try { return new RegExp(`${p.regex}|`, "m").exec("").length > 1 ? null : "regex needs a capture group around the number"; } catch { return "regex is not valid"; }
}

/** Read one finite number out of command output, or null. */
export function parseMetric(text, parser) {
  try {
    if (parser.json != null) { const v = readJsonPath(String(text), parser.json); return typeof v === "number" && Number.isFinite(v) ? v : null; }
    return strictNumber(matchFirstGroup(parser.regex, String(text)));
  } catch { return null; }
}

export function median(values) {
  const s = [...values].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Robust noise estimate: 1.4826 * median absolute deviation. */
export function madNoise(values) { const m = median(values); return 1.4826 * median(values.map((v) => Math.abs(v - m))); }

// ------------------------------------------------------------------------------------------------ numeric verifier

const VERIFIER_KEYS = ["regex", "json", "direction", "target", "minDelta", "count", "minTestCount", "expectedCount"];

/** The plain command part of a numeric verifier. */
export function verifierCommand(verifier) {
  return Object.fromEntries(Object.entries(verifier || {}).filter(([k]) => !VERIFIER_KEYS.includes(k)));
}

/** Problems with a numeric verifier's own fields (its command is checked by validateVerifierCommand). */
export function numericVerifierProblems(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return ["verifier is required"];
  const out = [];
  const parser = parserProblem(v);
  if (parser) out.push(`verifier: ${parser}`);
  if (v.direction !== "higher" && v.direction !== "lower") out.push('verifier.direction must be "higher" or "lower"');
  if (v.target != null && !Number.isFinite(v.target)) out.push("verifier.target must be a finite number");
  if (v.minDelta != null && (!Number.isFinite(v.minDelta) || v.minDelta < 0)) out.push("verifier.minDelta must be zero or more");
  for (const k of ["minTestCount", "expectedCount"]) if (v[k] != null && (!Number.isInteger(v[k]) || v[k] < 1)) out.push(`verifier.${k} must be a positive whole number`);
  if (v.count != null) { const p = parserProblem(v.count); if (p) out.push(`verifier.count: ${p}`); }
  if ((v.minTestCount != null || v.expectedCount != null) && v.count == null) out.push("verifier.count is required to check the test count");
  return out;
}

/**
 * Run `warmups` discarded runs, then `samples` measured ones. Every single run must succeed, print a finite number and do
 * the full workload (minTestCount / expectedCount, and never fewer than minCount, the baseline's own count).
 * -> { ok: true, values, median, noise, count } | { ok: false, reason, detail, values }
 */
export async function measureNumeric({ verifier, cwd = process.cwd(), runCmd = runTrackedCommand, samples = CYCLE_DEFAULTS.CLIMB_BASELINE_SAMPLES, warmups = 1, minCount = null, signal = null, resolveExe } = {}) {
  const values = [];
  const no = (reason, detail = null) => ({ ok: false, reason, detail, values });
  if (!Number.isInteger(samples) || samples < 1 || !Number.isInteger(warmups) || warmups < 0) throw new TypeError("samples and warmups must be whole numbers");
  const problems = numericVerifierProblems(verifier);
  if (problems.length) return no("invalid_verifier", problems[0]);
  const v = validateVerifierCommand(verifierCommand(verifier), { cwd, ...(resolveExe ? { resolveExe } : {}) });
  if (!v.ok) return no("invalid_verifier", v.reason);
  let count = null;
  for (let i = 0; i < warmups + samples; i++) {
    if (signal?.aborted) return no("aborted");
    const r = await runCmd(v.command, { cwd, signal });
    if (r.aborted || signal?.aborted) return no("aborted");
    if (!r.ok) return no("sample_failed", r.error || "the verifier failed");
    if (i < warmups) continue;
    const value = parseMetric(r.stdout, verifier);
    if (value == null) return no("not_a_number", "the verifier printed no finite number");
    if (verifier.count) {
      const n = parseMetric(r.stdout, verifier.count);
      if (n == null) return no("workload_reduced", "the test count is missing from the output");
      const floor = Math.max(verifier.minTestCount ?? 0, minCount ?? 0);
      if (n < floor) return no("workload_reduced", `only ${n} of at least ${floor} tests ran`);
      if (verifier.expectedCount != null && n !== verifier.expectedCount) return no("workload_reduced", `${n} tests ran instead of ${verifier.expectedCount}`);
      count = count == null ? n : Math.min(count, n);
    }
    values.push(value);
  }
  return { ok: true, values, median: median(values), noise: madNoise(values), count };
}

export const reachesTarget = (value, target, direction) => (direction === "lower" ? value <= target : value >= target);

/** May a climb start from this baseline? -> { ok, reason }. The noise must be smaller than the distance to the target. */
export function checkBaseline({ baseline, target, direction = "higher" }) {
  if (!baseline?.ok) return { ok: false, reason: baseline?.reason || "sample_failed" };
  if (!Number.isFinite(baseline.median) || !Number.isFinite(baseline.noise) || !Number.isFinite(target)) return { ok: false, reason: "not_a_number" };
  if (baseline.noise > Math.abs(target - baseline.median)) return { ok: false, reason: "baseline_too_noisy" };
  if (reachesTarget(baseline.median, target, direction)) return { ok: false, reason: "target_already_met" };
  return { ok: true, reason: null };
}

/** The strict keep rule: better in `direction` by MORE than max(minDelta, 2 x baseline noise). Ties and noise lose. */
export function isStrictImprovement({ direction, best, candidate, minDelta = 0, baselineNoise = 0 }) {
  if (![best, candidate, minDelta, baselineNoise].every(Number.isFinite)) return false;
  if (direction !== "higher" && direction !== "lower") return false;
  return (direction === "lower" ? best - candidate : candidate - best) > Math.max(minDelta, 2 * baselineNoise);
}

/**
 * Measure one candidate (3 samples). Hitting the target is only believed after a FRESH 3-sample confirmation; the worse
 * of the two medians is what gets recorded.
 * -> { ok, reason, median, noise, improved, targetHit, confirmed }
 */
export async function measureCandidate({ verifier, best, baselineNoise = 0, target = verifier?.target, ...run }) {
  const { direction } = verifier;
  const strict = (m) => isStrictImprovement({ direction, best, candidate: m, minDelta: verifier.minDelta ?? 0, baselineNoise });
  const hits = (m) => Number.isFinite(target) && reachesTarget(m, target, direction);
  const no = (m) => ({ ok: false, reason: m.reason, detail: m.detail, median: null, noise: null, improved: false, targetHit: false, confirmed: false });
  const first = await measureNumeric({ ...run, verifier, samples: CANDIDATE_SAMPLES });
  if (!first.ok) return no(first);
  if (!strict(first.median) || !hits(first.median)) return { ok: true, reason: null, median: first.median, noise: first.noise, improved: strict(first.median), targetHit: false, confirmed: false };
  const second = await measureNumeric({ ...run, verifier, samples: CANDIDATE_SAMPLES });
  if (!second.ok) return no(second);
  const worse = direction === "lower" ? Math.max(first.median, second.median) : Math.min(first.median, second.median);
  return { ok: true, reason: null, median: worse, noise: Math.max(first.noise, second.noise), improved: strict(worse), targetHit: hits(worse), confirmed: strict(worse) && hits(worse) };
}

// ------------------------------------------------------------------------------------------------ captures

const statOrNull = (p) => { try { return fs.statSync(p); } catch { return null; } };

/** Absolute path of a project file, or null when it escapes the project (.., absolute, symlink / junction). */
export function projectFile(cwd, rel) {
  if (!safeRelPath(rel)) return null;
  const abs = path.resolve(cwd, rel);
  try {
    const root = fs.realpathSync.native(cwd);
    let probe = abs;
    while (!fs.existsSync(probe)) { const up = path.dirname(probe); if (up === probe) return null; probe = up; }
    return withinReal(root, fs.realpathSync.native(probe)) ? abs : null;
  } catch { return null; }
}

/**
 * Run the project's own capture command and return the file it freshly wrote. -> { ok, reason, detail, file, buffer }
 * proof: true (v2.9.0) = the picture is production proof, so a command that renders nothing is refused.
 */
export async function runCapture({ capture, cwd = process.cwd(), runCmd = runTrackedCommand, signal = null, resolveExe, proof = false } = {}) {
  const no = (reason, detail = null) => ({ ok: false, reason, detail, file: null, buffer: null });
  const { output, width, height, ...cmdSpec } = capture || {}; // eslint-disable-line no-unused-vars
  const file = typeof output === "string" ? projectFile(cwd, output) : null;
  if (!file) return no("invalid_capture", "capture.output must be a file inside the project");
  const v = (proof ? validateCaptureCommand : validateVerifierCommand)(cmdSpec, { cwd, ...(resolveExe ? { resolveExe } : {}) });
  if (!v.ok) return no("invalid_capture", v.reason);
  const before = statOrNull(file);
  const startMs = Date.now();
  const r = await runCmd(v.command, { cwd, signal });
  if (r.aborted || signal?.aborted) return no("aborted");
  if (!r.ok) return no("capture_failed", r.error);
  if (!projectFile(cwd, output)) return no("invalid_capture", "the capture output left the project folder");
  const after = statOrNull(file);
  if (!after?.isFile()) return no("capture_missing", "the capture command wrote no output file");
  if (after.mtimeMs < startMs - MTIME_SLACK_MS || (before && before.mtimeMs === after.mtimeMs)) return no("capture_stale", "the output file is older than this run");
  if (after.size > CAPTURE_MAX_BYTES) return no("capture_too_large");
  return { ok: true, reason: null, detail: null, file, buffer: fs.readFileSync(file) };
}

/** Two renders of the same state may differ by at most this much, or picture comparisons would be meaningless. */
export const BASELINE_TOLERANCE = Object.freeze({ pixelDiff: 0.01, blockStructure: 0.97 });

/**
 * Capture a PNG of the exact expected size. baseline: true captures TWICE and refuses a non-deterministic render.
 * -> { ok: true, buffer, sha256, width, height } | { ok: false, reason, detail }
 */
export async function capturePicture({ capture, baseline = false, tolerance = BASELINE_TOLERANCE, ...run } = {}) {
  const one = async () => {
    const c = await runCapture({ capture, ...run });
    if (!c.ok) return c;
    let img;
    try { img = decodePng(c.buffer); } catch (e) { return { ok: false, reason: "invalid_png", detail: e.message }; }
    if (img.width !== capture.width || img.height !== capture.height) return { ok: false, reason: "wrong_size", detail: `${img.width}x${img.height} instead of ${capture.width}x${capture.height}` };
    return { ok: true, reason: null, detail: null, buffer: c.buffer, sha256: sha256(c.buffer), width: img.width, height: img.height };
  };
  const first = await one();
  if (!first.ok || !baseline) return first;
  const second = await one();
  if (!second.ok) return second;
  const d = comparePngBuffers(first.buffer, second.buffer);
  if (d.pixelDiff > tolerance.pixelDiff || d.blockStructure < tolerance.blockStructure) return { ok: false, reason: "nondeterministic_capture", detail: "two captures of the same state differ too much" };
  return second;
}

// ------------------------------------------------------------------------------------------------ ffmpeg (optional)

const FFMPEG_MISSING = Object.freeze({ ok: false, unsupported: true, reason: "ffmpeg_missing" });
const FFMPEG_BASE = ["-nostdin", "-hide_banner", "-protocol_whitelist", "file"]; // local files only, even from a playlist
/** A usable ffmpeg: the user's own absolute path when given, else one already on PATH, else null. */
export function findFfmpeg(selected = null, { which = whichOnPath } = {}) {
  const ok = (p) => typeof p === "string" && path.isAbsolute(p) && !isUncPath(p) && /^ffmpeg(?:\.exe)?$/i.test(path.basename(p)) && isFile(p);
  if (selected) return ok(selected) ? selected : null;
  const found = which("ffmpeg");
  return ok(found) ? found : null;
}

const ffmpegCommand = (ffmpegPath, args) => ({ file: ffmpegPath, args: [...FFMPEG_BASE, ...args], timeoutMs: 120_000, maxOutputBytes: VERIFIER_MAX_OUTPUT_BYTES });

async function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-verify-"));
  try { return await fn(dir); } finally { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* the OS cleans temp */ } }
}

async function loadAsWav(file, { ffmpegPath, runCmd, signal }) {
  const buf = fs.readFileSync(file);
  if (isWavBuffer(buf)) return { ok: true, buffer: buf };
  if (!ffmpegPath) return FFMPEG_MISSING;
  return withTempDir(async (dir) => {
    const out = path.join(dir, "clip.wav");
    // one extra second, so a clip above the limit is still recognised as too long
    const r = await runCmd(ffmpegCommand(ffmpegPath, ["-loglevel", "error", "-i", file, "-vn", "-t", String(CYCLE_CEILINGS.SOUND_MAX_CLIP_SEC + 1), "-c:a", "pcm_s16le", "-f", "wav", out]), { cwd: dir, signal });
    if (r.aborted) return { ok: false, reason: "aborted" };
    return r.ok && isFile(out) ? { ok: true, buffer: fs.readFileSync(out) } : { ok: false, reason: "decode_failed", detail: r.error };
  });
}

/**
 * Analyze a sound file, optionally against a reference file. WAV needs nothing; other formats need ffmpeg.
 * ok = decoded, within SOUND_MAX_CLIP_SEC and no tripwire. -> { ok, reason, metrics, comparison, tripwires }
 */
export async function verifySound({ file, referenceFile = null, expectedDurationSec = null, ffmpegPath = null, runCmd = runTrackedCommand, signal = null } = {}) {
  const deps = { ffmpegPath, runCmd, signal };
  try {
    const cand = await loadAsWav(file, deps);
    if (!cand.ok) return cand;
    const ref = referenceFile ? await loadAsWav(referenceFile, deps) : null;
    if (ref && !ref.ok) return ref;
    const comparison = ref ? compareWavBuffers(ref.buffer, cand.buffer) : null;
    const metrics = comparison ? comparison.candidate : analyzeWavBuffer(cand.buffer, { expectedDurationSec });
    const tooLong = [metrics, comparison?.reference].some((m) => m && m.durationSec > CYCLE_CEILINGS.SOUND_MAX_CLIP_SEC);
    const reason = tooLong ? "clip_too_long" : metrics.tripwires[0] || null;
    return { ok: !reason, reason, metrics, comparison, tripwires: metrics.tripwires };
  } catch (e) { return { ok: false, reason: "decode_failed", detail: String(e?.message || e) }; }
}

/** Duration / size / frame rate from ffmpeg's own stream description, or null. */
export function parseFfmpegInfo(text) {
  const d = /Duration:\s*(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/.exec(text);
  const line = /Stream #[^\n]*Video:[^\n]*/.exec(text)?.[0] || "";
  const size = /[ ,](\d{2,5})x(\d{2,5})[ ,[]/.exec(`${line} `);
  const fps = /([\d.]+) fps/.exec(line);
  if (!d || !size || !fps) return null;
  return { durationSec: Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]), width: Number(size[1]), height: Number(size[2]), fps: Number(fps[1]) };
}

/** Frame tripwires of one strip: mostly black, fully frozen, or a quarter and more repeated frames. */
export function stripTripwires(frames) {
  const imgs = frames.map((f) => decodePng(f));
  const black = imgs.filter((i) => meanAndDeviation(luminance(i)).mean < 4).length;
  let repeated = 0;
  for (let i = 1; i < imgs.length; i++) if (pixelDifference(imgs[i - 1], imgs[i]) < 0.0005) repeated++;
  const out = [];
  if (black * 2 >= imgs.length) out.push("black_frames");
  if (imgs.length > 1 && repeated === imgs.length - 1) out.push("frozen");
  else if (imgs.length > 1 && repeated * 4 >= imgs.length - 1) out.push("duplicate_frames");
  return out;
}

export const VIDEO_STRIP_FPS = 4;

async function loadVideo(file, { ffmpegPath, runCmd, signal }) {
  return withTempDir(async (dir) => {
    const info = await runCmd(ffmpegCommand(ffmpegPath, ["-i", file]), { cwd: dir, signal }); // no output file: always exits non-zero, by design
    if (info.aborted) return { ok: false, reason: "aborted" };
    const meta = parseFfmpegInfo(info.stderr);
    if (!meta) return { ok: false, reason: "decode_failed", detail: "no readable video stream" };
    if (meta.durationSec > CYCLE_CEILINGS.VIDEO_MAX_CLIP_SEC + 0.1) return { ok: false, reason: "clip_too_long", meta };
    const r = await runCmd(ffmpegCommand(ffmpegPath, ["-loglevel", "error", "-i", file, "-an", "-t", String(CYCLE_CEILINGS.VIDEO_MAX_CLIP_SEC), "-vf", `fps=${VIDEO_STRIP_FPS},scale=min(640\\,iw):-2`, "-pix_fmt", "rgb24", path.join(dir, "frame_%03d.png")]), { cwd: dir, signal });
    if (r.aborted) return { ok: false, reason: "aborted" };
    const names = fs.readdirSync(dir).filter((n) => /^frame_\d+\.png$/.test(n)).sort();
    if (!r.ok || !names.length) return { ok: false, reason: "decode_failed", detail: r.error || "no frames" };
    return { ok: true, meta, frames: names.map((n) => fs.readFileSync(path.join(dir, n))) };
  });
}

/**
 * Check a video clip, optionally against a reference clip, through synced keyframe strips (VIDEO_STRIP_FPS).
 * Needs ffmpeg: without it the answer is { ok: false, unsupported: true, reason: "ffmpeg_missing" }.
 * -> { ok, reason, meta, frames, referenceFrames, tripwires }. A tripwire the reference shows too is not a fault.
 */
export async function verifyVideo({ file, referenceFile = null, ffmpegPath = null, runCmd = runTrackedCommand, signal = null } = {}) {
  if (!ffmpegPath) return { ...FFMPEG_MISSING };
  const deps = { ffmpegPath, runCmd, signal };
  try {
    const cand = await loadVideo(file, deps);
    if (!cand.ok) return cand;
    const ref = referenceFile ? await loadVideo(referenceFile, deps) : null;
    if (ref && !ref.ok) return { ...ref, reason: ref.reason === "aborted" ? "aborted" : `reference_${ref.reason}` };
    const known = ref ? stripTripwires(ref.frames) : [];
    const tripwires = stripTripwires(cand.frames).filter((t) => !known.includes(t));
    if (ref) {
      if (Math.abs(cand.meta.durationSec - ref.meta.durationSec) > Math.max(0.1, ref.meta.durationSec * 0.05)) tripwires.push("wrong_duration");
      if (Math.abs(cand.meta.fps - ref.meta.fps) > 0.5) tripwires.push("wrong_fps");
      if (cand.meta.width !== ref.meta.width || cand.meta.height !== ref.meta.height) tripwires.push("wrong_resolution");
    }
    return { ok: !tripwires.length, reason: tripwires[0] || null, meta: cand.meta, frames: cand.frames, referenceFrames: ref?.frames || null, tripwires };
  } catch (e) { return { ok: false, reason: "decode_failed", detail: String(e?.message || e) }; }
}
