// v2.8.4 (WRK-25) Local image generator: the ONE place that ever starts stable-diffusion.cpp (`sd-cli`).
// The user's own install folder holds a config.json (engine, model paths, defaults). This module
//  - finds and validates that folder by looking at files only (the program is never started to "probe" it),
//  - builds a fixed argument list from a cleaned prompt (sd-cli loads files named inside a prompt: `<lora:...>`),
//  - runs one render at a time on the one GPU, with a queue, a time limit, Stop / END NOW and the hardware guards,
//  - hands bees a short-lived token that works on POST /api/tools/local-image and nowhere else.
// No request ever names a server path: reference pictures arrive as bytes and are staged under names made here.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { sniffImage } from "./local_open.mjs";
import { treeKiller } from "./runners.mjs";
import { spawnHidden } from "./subprocess.mjs";

export const LOCAL_IMAGE_TOKEN_HEADER = "x-hivemind-local-image-token";
export const LOCAL_IMAGE_ROUTE = "/api/tools/local-image";
export const LOCAL_IMAGE_CONFIG_FILE = "config.json";
/** The only program names that may be started. Never a batch file (cmd.exe would parse the prompt), never the server binary. */
export const SD_CLI_BASENAMES = Object.freeze(["sd-cli.exe", "sd.exe", "sd-cli"]);
export const PROMPT_MAX_CHARS = 4000;
/** Longer than this is refused before any cleaning, so a huge crafted prompt costs nothing. */
export const PROMPT_RAW_MAX_CHARS = 16_000;
const CLEAN_PASSES = 8;
export const MAX_PIXELS = 1_048_576;
export const DIM_MIN = 256;
export const DIM_MAX = 1536;
export const MAX_REFS = 4;
export const REF_MAX_BYTES = 15 * 1024 * 1024;
export const REFS_TOTAL_MAX_BYTES = 30 * 1024 * 1024;
/** Request body cap of the bee route: 30 MB of references as base64, plus the prompt. */
export const LOCAL_IMAGE_BODY_MAX = Math.ceil((REFS_TOTAL_MAX_BYTES * 4) / 3) + 256 * 1024;
export const LOCAL_IMAGE_TIMEOUT_MS = 300_000;
export const TOKEN_MAX_IMAGES = 24;
const TOKEN_TTL_MS = 12 * 3600_000;
const OUTPUT_MAX_BYTES = 40 * 1024 * 1024;
const CONFIG_MAX_BYTES = 64 * 1024;
const TAIL_BYTES = 16 * 1024;
const REF_EXTS = Object.freeze([".png", ".jpg", ".webp"]);

const isObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const httpError = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const underTests = () => Boolean(process.env.NODE_TEST_CONTEXT);

// ---------------------------------------------------------------- install folder

/** A folder that was only seen on a drive. It is shown to the user and used after they press Save, never before. */
const UNCONFIRMED = "found on this PC";

/** Why a path may not be used, judged from its text alone (looking at \\host\share would already contact that host), or null. */
export function unsafeInstallPath(p, { platform = process.platform } = {}) {
  if (typeof p !== "string" || !p.trim()) return "no folder is set";
  if (/[\x00-\x1f\x7f]/.test(p)) return "the path contains control characters";
  if (p.length > 1024) return "the path is too long";
  if (/^[\\/]{2}/.test(p)) return "network and device paths are not allowed";
  if (platform === "win32") {
    if (!/^[A-Za-z]:[\\/]/.test(p)) return "use a full path such as C:\\LocalImageGen";
    if (p.slice(2).includes(":")) return "the path contains a second ':'";
  } else if (!path.isAbsolute(p)) return "use a full path";
  if (p.split(/[\\/]/).includes("..")) return "the path contains a parent-folder step";
  return null;
}
const canon = (p) => { const r = path.resolve(p).replace(/[\\/]+$/, ""); return process.platform === "win32" ? r.toLowerCase() : r; };
/** Segment-aware: is `child` the folder `parent` or inside it? */
export function insideDir(child, parent) {
  const c = canon(child); const p = canon(parent);
  return c === p || c.startsWith(p + path.sep);
}
const realOrNull = (p) => { try { return fs.realpathSync.native(p); } catch { return null; } };

const numIn = (v, lo, hi, dflt) => { const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN; return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt; };
/** Any requested size -> multiples of 16, each side 256..1536, at most MAX_PIXELS in total (the shape is kept). */
export function clampSize(width, height, { width: dw = 1024, height: dh = 1024 } = {}) {
  const snap = (n) => Math.min(DIM_MAX, Math.max(DIM_MIN, Math.round(n / 16) * 16));
  let w = snap(numIn(width, DIM_MIN, DIM_MAX, dw)); let h = snap(numIn(height, DIM_MIN, DIM_MAX, dh));
  if (w * h > MAX_PIXELS) {
    const k = Math.sqrt(MAX_PIXELS / (w * h));
    w = Math.max(DIM_MIN, Math.floor((w * k) / 16) * 16); h = Math.max(DIM_MIN, Math.floor((h * k) / 16) * 16);
  }
  return { width: w, height: h };
}
export const clampSteps = (v, dflt = 4) => Math.round(numIn(v, 1, 30, dflt));
export const clampCfg = (v, dflt = 1) => Math.round(numIn(v, 0.5, 12, dflt) * 100) / 100;

/** "flux2-klein-9b" -> "FLUX.2 Klein 9B" (shown in the UI; only plain characters survive). */
export function presetLabel(preset) {
  const s = String(preset || "").replace(/[^\w. -]/g, "").trim().slice(0, 60);
  if (!s) return "stable-diffusion.cpp";
  return s.replace(/^flux[.-]?(\d)/i, "FLUX.$1").split(/[-_ ]+/).map((w) => (/^\d+b$/i.test(w) ? w.toUpperCase() : /^[a-z]/.test(w) ? w[0].toUpperCase() + w.slice(1) : w)).join(" ");
}

/**
 * Validate one install folder by reading config.json and looking at the four files it names.
 * blockedRoots = folders a bee can write to (projects, worktrees, attachments): a program there could be swapped for another.
 * -> { ok: true, dir, config } | { ok: false, error }. Never starts anything; unknown config fields are ignored.
 */
export function validateInstall(dir, { blockedRoots = [], platform = process.platform } = {}) {
  const no = (error) => ({ ok: false, error });
  const shape = unsafeInstallPath(dir, { platform });
  if (shape) return no(shape);
  const root = realOrNull(dir);
  if (!root) return no("the folder does not exist");
  if (/^[\\/]{2}/.test(root)) return no("network and device paths are not allowed");
  try { if (!fs.statSync(root).isDirectory()) return no("that is not a folder"); } catch { return no("the folder cannot be read"); }
  const blocked = blockedRoots.filter((b) => typeof b === "string" && b && !/^[\\/]{2}/.test(b)).flatMap((b) => [b, realOrNull(b)]).filter(Boolean);
  const inBlocked = (p) => blocked.some((b) => insideDir(p, b));
  if (inBlocked(root) || inBlocked(dir)) return no("the folder is inside a project or working folder that bees can write to; move it somewhere else");

  /** One file of the install: textually fine, a regular file, and really inside the install folder (links resolved). */
  const fileAt = (value, what) => {
    if (typeof value !== "string" || !value.trim()) return { error: `config.json has no ${what}` };
    const abs = path.isAbsolute(value) || /^[A-Za-z]:/.test(value) || /^[\\/]/.test(value) ? value : path.join(root, value);
    const bad = unsafeInstallPath(abs, { platform });
    if (bad) return { error: `${what}: ${bad}` };
    const real = realOrNull(abs);
    if (!real) return { error: `${what}: the file does not exist` };
    if (!insideDir(real, root) || canon(real) === canon(root)) return { error: `${what}: the file is outside the install folder` };
    if (inBlocked(real)) return { error: `${what}: the file is inside a folder that bees can write to` };
    let st; try { st = fs.statSync(real); } catch { return { error: `${what}: the file cannot be read` }; }
    if (!st.isFile()) return { error: `${what}: that is not a normal file` };
    if (!st.size) return { error: `${what}: the file is empty` };
    return { real, size: st.size, named: abs };
  };
  const cf = fileAt(path.join(root, LOCAL_IMAGE_CONFIG_FILE), "config.json");
  if (cf.error) return no(cf.error);
  if (cf.size > CONFIG_MAX_BYTES) return no("config.json is too large");
  let raw;
  // PowerShell writes a UTF-8 byte order mark, which JSON.parse() refuses
  try { raw = JSON.parse(fs.readFileSync(cf.real, "utf8").replace(/^\uFEFF/, "")); } catch { return no("config.json is not valid JSON"); }
  if (!isObj(raw)) return no("config.json must be a JSON object");
  if (raw.engine !== undefined && raw.engine !== "stable-diffusion.cpp") return no("config.json names an unknown engine (only stable-diffusion.cpp is supported)");
  const paths = {};
  for (const key of ["cliPath", "diffusionModel", "llm", "vae"]) {
    const f = fileAt(raw[key], key);
    if (f.error) return no(f.error);
    paths[key] = f.real;
    if (key === "cliPath" && ![f.named, f.real].every((p) => SD_CLI_BASENAMES.includes(path.basename(p).toLowerCase()))) return no(`cliPath must be one of ${SD_CLI_BASENAMES.join(", ")}`);
  }
  const preset = typeof raw.preset === "string" ? raw.preset.replace(/[^\w.-]/g, "").slice(0, 60) : "";
  const size = clampSize(raw.defaultWidth, raw.defaultHeight);
  const config = Object.freeze({
    ...paths, preset, label: presetLabel(preset),
    defaultSteps: clampSteps(raw.defaultSteps), defaultCfgScale: clampCfg(raw.defaultCfgScale), defaultWidth: size.width, defaultHeight: size.height,
    offloadToCpu: raw.offloadToCpu !== false, supportsReferenceImages: raw.supportsReferenceImages !== false,
  });
  return { ok: true, dir: root, config };
}

/**
 * Where to look for an install, best first: the folder saved in machine_local.json, the environment, this app's own
 * folders, then two well-known folder names on the drives the user already keeps projects on (plus C:). Only those drives
 * are looked at, so an empty card reader or a sleeping network drive is never touched.
 * allowHostDetect false (always under tests) = the saved folder and the data folder only.
 */
export function installCandidates({ savedDir = null, dataDir, env = process.env, projectPaths = [], allowHostDetect = false, platform = process.platform } = {}) {
  const out = [];
  const add = (p, source) => { if (typeof p === "string" && p.trim() && !unsafeInstallPath(p, { platform }) && !out.some((c) => canon(c.dir) === canon(p))) out.push({ dir: p, source }); };
  add(savedDir, "saved");
  if (allowHostDetect) {
    add(env.HIVEMIND_LOCAL_IMAGE_DIR, "environment");
    if (env.LOCALAPPDATA) add(path.join(env.LOCALAPPDATA, "HivemindDesktop", "LocalImageGen"), "app folder");
  }
  if (dataDir) add(path.join(dataDir, "LocalImageGen"), "data folder");
  if (allowHostDetect && platform === "win32") {
    const drives = [...new Set([...projectPaths.map((p) => /^([A-Za-z]):[\\/]/.exec(String(p || ""))?.[1]?.toUpperCase()).filter(Boolean), "C"])];
    for (const d of drives) for (const sub of ["ArtificialIntelligence\\LocalImageGen", "LocalImageGen"]) add(`${d}:\\${sub}`, UNCONFIRMED);
  }
  return out;
}

// ---------------------------------------------------------------- prompt + arguments

const ORDER_RE = /<\s*[\w-]+\s*:/;
/**
 * The prompt as sd-cli may see it. sd-cli reads `<lora:name:1>`, `<image:C:\file.png>` and friends as orders to load files,
 * so every `<word:` form goes, also one that only appears after another was taken out. The work is bounded: a longer text is
 * refused first, and what a few passes did not settle loses every "<". A leading "-" gets a space in front.
 */
export function cleanPrompt(raw) {
  if (typeof raw !== "string") throw httpError(400, "the prompt must be text");
  if (raw.length > PROMPT_RAW_MAX_CHARS) throw httpError(413, `the prompt is longer than ${PROMPT_RAW_MAX_CHARS} characters`);
  let s = raw.replace(/\x00/g, "").replace(/[\x01-\x1f\x7f-\x9f\u2028\u2029]+/g, " ");
  for (let i = 0; i < CLEAN_PASSES && ORDER_RE.test(s); i++) s = s.replace(/<\s*[\w-]+\s*:[^<>]*>/g, " ");
  if (ORDER_RE.test(s)) s = s.replace(/</g, " ");
  s = s.replace(/ {2,}/g, " ").trim().slice(0, PROMPT_MAX_CHARS).trim();
  if (typeof s.toWellFormed === "function") s = s.toWellFormed(); // never half an emoji
  return s.startsWith("-") ? ` ${s}` : s;
}

/**
 * The complete sd-cli argument list (pure). Every path comes from the validated config or from the staging folder; the
 * caller's request only ever reaches the prompt (cleaned) and clamped numbers. There is no way to add other arguments.
 */
export function buildSdArgs({ config, prompt, width, height, steps, cfgScale, seed, refs = [], output }) {
  const text = cleanPrompt(prompt);
  if (!text.trim()) throw httpError(400, "the prompt is empty");
  if (refs.length > MAX_REFS) throw httpError(400, `at most ${MAX_REFS} reference pictures`);
  const size = clampSize(width, height, { width: config.defaultWidth, height: config.defaultHeight });
  const n = Number(seed);
  return [
    "--diffusion-model", config.diffusionModel, "--llm", config.llm, "--vae", config.vae,
    "-p", text,
    "-W", String(size.width), "-H", String(size.height),
    "--steps", String(clampSteps(steps, config.defaultSteps)), "--cfg-scale", String(clampCfg(cfgScale, config.defaultCfgScale)),
    ...(config.preset ? ["--sampling-method", "euler"] : []),
    "--seed", String(seed != null && Number.isInteger(n) && n >= 0 && n <= 2147483647 ? n : -1),
    "--disable-image-metadata",
    ...(config.offloadToCpu !== false ? ["--offload-to-cpu"] : []),
    ...refs.flatMap((r) => ["-r", r]),
    "-o", output,
  ];
}

/** Reference pictures from a request ([{ base64 | bytes }]) -> [{ buf, ext }]. The type comes from the bytes, never the name. */
export function decodeReferences(list) {
  if (list == null) return [];
  if (!Array.isArray(list)) throw httpError(400, "references must be a list");
  if (list.length > MAX_REFS) throw httpError(400, `at most ${MAX_REFS} reference pictures`);
  const out = []; let total = 0;
  for (const [i, r] of list.entries()) {
    let buf = null;
    if (Buffer.isBuffer(r?.bytes)) buf = r.bytes;
    else if (typeof r?.base64 === "string") {
      if (r.base64.length > Math.ceil((REF_MAX_BYTES * 4) / 3) + 8) throw httpError(413, `reference ${i + 1} is larger than 15 MB`);
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(r.base64)) throw httpError(400, `reference ${i + 1} is not valid base64`);
      buf = Buffer.from(r.base64, "base64");
    }
    if (!buf?.length) throw httpError(400, `reference ${i + 1} is empty`);
    if (buf.length > REF_MAX_BYTES) throw httpError(413, `reference ${i + 1} is larger than 15 MB`);
    total += buf.length;
    if (total > REFS_TOTAL_MAX_BYTES) throw httpError(413, "the reference pictures are larger than 30 MB together");
    const ext = REF_EXTS.find((e) => sniffImage(buf, e));
    if (!ext) throw httpError(415, `reference ${i + 1} is not a PNG, JPEG or WebP picture`);
    out.push({ buf, ext });
  }
  return out;
}

/** The last useful line sd-cli printed, without paths or progress bars. */
function failureLine(tail) {
  const lines = String(tail || "").replace(/\x1b\[[0-9;]*m/g, "").split(/[\r\n]+/).map((l) => l.trim()).filter((l) => l && !/^\|?[=>\s|]*\d+\/\d+/.test(l));
  const line = lines.findLast((l) => /error|fail|unable|out of|invalid/i.test(l)) || lines.at(-1) || "";
  return line.replace(/(?:[A-Za-z]:)?[\\/][^\s'"]+/g, "(file)").slice(0, 240);
}

// ---------------------------------------------------------------- service

/**
 * deps (all optional but dataDir):
 *  getSavedDir() -> machine_local.json's folder; getProjectPaths() -> project folders; getBlockedRoots() -> bee-writable folders;
 *  getSettings() -> { enabled, steps, width, height }; getProtocol(); isHeld() -> an update waits;
 *  checkHardware({ isGpu, isHeavy, heavyActive }) -> { ok, reason }; otherHeavy(workerId) -> heavy work other than this bee's own;
 *  onProgress(workerId) -> the bee is waiting for a picture, not hanging; onChange(status); onIdle() -> the GPU is free again.
 * findCandidates / spawnImpl / killTree are for tests. Without spawnImpl nothing is ever started under `node --test`, whatever is configured.
 */
export function createLocalImageService({
  dataDir, getSavedDir = () => null, getProjectPaths = () => [], getBlockedRoots = () => [], getSettings = () => ({}), getProtocol = () => "normal", isHeld = () => false,
  checkHardware = null, otherHeavy = () => 0, onProgress = null, onChange = () => {}, onIdle = () => {},
  findCandidates = installCandidates, spawnImpl = null, killTree = null, env = process.env, platform = process.platform, allowHostDetect = !underTests(),
  maxQueue = 8, timeoutMs = LOCAL_IMAGE_TIMEOUT_MS, guardWaitMs = 60_000, guardRetryMs = 3000, progressPingMs = 60_000, now = Date.now,
}) {
  const hostDetect = allowHostDetect === true && !underTests();
  const attDir = path.join(dataDir, "attachments");
  const queue = []; // waiting jobs, first in first out
  let active = null; // the one job that holds the GPU, until its process is really gone
  let closed = false;
  const tokens = new Map(); // sha256(token) -> record
  const madeBy = new Map(); // workerId -> pictures made here (newest 500 bees)
  let cache = null; // { key, install }

  const enabled = () => getSettings()?.enabled !== false;
  const blockedRoots = () => [path.join(dataDir, "worktrees"), attDir, ...getBlockedRoots()];

  const candidates = (savedDir) => findCandidates({ savedDir, dataDir, env, projectPaths: getProjectPaths(), allowHostDetect: hostDetect, platform });
  const hasConfig = (dir) => fs.existsSync(path.join(dir, LOCAL_IMAGE_CONFIG_FILE));
  /**
   * The first folder that validates (the saved one wins, and a broken saved one is reported, never skipped silently). One that
   * was only found on a drive is never used: it comes back as `found`, and the user's Save makes it the saved folder.
   */
  function findInstall() {
    const savedDir = getSavedDir();
    if (savedDir) return { source: "saved", savedDir, ...validateInstall(savedDir, { blockedRoots: blockedRoots(), platform }) };
    let firstError = null; let found = null;
    for (const c of candidates(null)) {
      if (found || !hasConfig(c.dir)) continue;
      const v = validateInstall(c.dir, { blockedRoots: blockedRoots(), platform });
      if (v.ok && c.source === UNCONFIRMED) { found = { ok: false, source: c.source, found: { dir: v.dir, modelLabel: v.config.label }, error: `Found at ${v.dir} — press Save in Settings to use it` }; continue; }
      if (v.ok) return { source: c.source, ...v };
      firstError ||= { source: c.source, savedDir: c.dir, ...v };
    }
    // a folder the user named themselves (environment, app or data folder) and that is broken matters more than a find
    return (firstError && firstError.source !== UNCONFIRMED ? firstError : found || firstError) || { ok: false, error: "no local image generator was found", missing: true };
  }
  /** Looked up once and kept until refresh(), detect(), a fresh status() or a render: a poll never waits for a sleeping drive. */
  function install({ fresh = false } = {}) {
    const key = String(getSavedDir() || "");
    if (fresh || !cache || cache.key !== key) cache = { key, install: findInstall() };
    return cache.install;
  }

  function status({ fresh = false } = {}) {
    const i = install({ fresh }); const on = enabled();
    const busy = Boolean(active);
    return {
      enabled: on, configured: i.ok === true, ready: on && i.ok === true && !closed,
      state: !i.ok || !on ? "not_configured" : busy ? "busy" : "ready", queueLength: queue.length, running: busy,
      dir: i.dir || i.savedDir || i.found?.dir || null, found: i.found || null, source: i.source || null, error: i.ok ? null : i.error, missing: i.missing === true,
      modelLabel: i.ok ? i.config.label : null, supportsReferenceImages: i.ok ? i.config.supportsReferenceImages : false,
      defaults: i.ok ? { steps: i.config.defaultSteps, cfgScale: i.config.defaultCfgScale, width: i.config.defaultWidth, height: i.config.defaultHeight } : null,
    };
  }
  const changed = () => { try { onChange(status()); } catch { /* display only */ } };
  const ping = (job) => { if (job.workerId) { try { onProgress?.(job.workerId); } catch { /* the watchdog decides */ } } };

  /** Why no new picture may start right now, or null. */
  function refusal() {
    if (closed) return "Hivemind is closing";
    const p = getProtocol();
    if (p === "end_now") return "END NOW is on, so nothing new starts";
    if (p === "wind_down") return "Wind Down is on, so nothing new starts";
    if (isHeld()) return "an update is waiting to restart Hivemind, so nothing new starts";
    return null;
  }

  /** The answer for a picture that may not start (any more), or null. Asked on arrival, when its turn comes and right before the start. */
  function barred() {
    const no = refusal(); if (no) return { ok: false, code: "protocol", error: no };
    return enabled() ? null : { ok: false, code: "disabled", error: "the local image generator is switched off in Settings" };
  }

  const cancelled = (error = "cancelled") => ({ ok: false, cancelled: true, error });
  /** Settle a job's caller exactly once. The GPU itself is only given back in release(). */
  function settle(job, result) {
    if (job.settled) return; job.settled = true;
    clearInterval(job.pingTimer);
    job.signal?.removeEventListener("abort", job.onAbort);
    ping(job);
    job.resolve(result);
  }
  function release(job) {
    if (active !== job) return;
    active = null;
    changed();
    try { onIdle(); } catch { /* waiting bees re-check by themselves */ }
    pump();
  }
  /** Stop one job: a waiting one leaves the queue, a running one is killed (its lease ends when the process is gone). */
  function cancelJob(job, error = "cancelled") {
    if (job.settled && job !== active) return false;
    job.cancelError ||= error;
    const i = queue.indexOf(job);
    if (i >= 0) { queue.splice(i, 1); settle(job, cancelled(error)); changed(); return true; }
    job.stop?.();
    return true;
  }

  function pump() {
    while (!active && queue.length) {
      const job = queue.shift();
      const no = barred(); // WIND DOWN, an update or the Settings switch came while it waited
      if (no) { settle(job, no); changed(); continue; }
      active = job;
      changed();
      run(job).then((r) => settle(job, r), (e) => settle(job, { ok: false, error: String(e?.message || e).slice(0, 300) })).finally(() => release(job));
    }
  }

  /** One look at the hardware guards. A guard that throws or gives no clear answer is no "yes". */
  async function hardwareAnswer(job) {
    try {
      const g = await checkHardware({ isLocal: false, isGpu: true, isHeavy: true, heavyActive: otherHeavy(job.workerId) });
      if (g?.ok === true) return null;
      if (g?.ok === false) return { code: "hardware_busy", error: `the GPU or memory is busy (${g.reason || "the PC is busy"})` };
    } catch { /* no reading */ }
    return { code: "hardware_unavailable", error: "the GPU and memory could not be checked, so no picture was started" };
  }
  /** The hardware guards, tried again for a while: right after another render the GPU reading is still high. null = go on. */
  async function waitForHardware(job) {
    if (!checkHardware) return null;
    const until = now() + guardWaitMs;
    for (;;) {
      const no = await hardwareAnswer(job);
      if (!no || job.cancelError || barred()) return null; // run() asks both again
      if (now() >= until) return { ok: false, ...no, retryAfterSec: 30 };
      await new Promise((r) => { const t = setTimeout(r, guardRetryMs); job.stop = () => { clearTimeout(t); r(); }; });
      job.stop = null;
      if (job.cancelError) return null;
    }
  }

  async function run(job) {
    ping(job);
    const busy = await waitForHardware(job);
    if (job.cancelError) return cancelled(job.cancelError);
    if (busy) return busy;
    const i = install({ fresh: true }); // the files may have changed since the request was accepted
    if (!i.ok) return { ok: false, code: "not_configured", error: i.error };
    if (!spawnImpl && underTests()) return { ok: false, error: "the local image generator never starts under tests" };
    const stage = path.join(attDir, `limg_stage_${crypto.randomBytes(8).toString("hex")}`);
    const startedAt = now();
    try {
      fs.mkdirSync(attDir, { recursive: true }); fs.mkdirSync(stage);
      const refs = job.refs.map((r, n) => { const f = path.join(stage, `ref_${n}${r.ext}`); fs.writeFileSync(f, r.buf, { flag: "wx" }); return f; });
      const output = path.join(stage, "out.png");
      const args = buildSdArgs({ config: i.config, ...job.options, seed: job.seed, prompt: job.prompt, refs, output });
      const no = barred(); if (no) return no; // the last look: nothing below waits before the program starts
      const res = await execute(job, i.config.cliPath, args, stage);
      if (res.cancelled) return cancelled(job.cancelError);
      if (res.timedOut) return { ok: false, error: `the picture took longer than ${Math.round(timeoutMs / 1000)} seconds` };
      if (res.error || res.code !== 0) { const why = res.error || failureLine(res.tail); return { ok: false, error: `the local generator failed${why ? `: ${why}` : ` (exit code ${res.code})`}` }; }
      let st; try { st = fs.lstatSync(output); } catch { return { ok: false, error: "the local generator saved no picture" }; }
      if (!st.isFile() || !st.size || st.size > OUTPUT_MAX_BYTES) return { ok: false, error: "the local generator saved no usable picture" };
      const buf = fs.readFileSync(output);
      if (!sniffImage(buf, ".png")) return { ok: false, error: "the local generator saved a file that is not a PNG picture" };
      if (job.workerId) { madeBy.set(job.workerId, (madeBy.get(job.workerId) || 0) + 1); if (madeBy.size > 500) madeBy.delete(madeBy.keys().next().value); }
      return { ok: true, mime: "image/png", base64: buf.toString("base64"), width: job.options.width, height: job.options.height, seed: job.seed, durationMs: Math.max(1, now() - startedAt), modelLabel: i.config.label };
    } finally {
      try { fs.rmSync(stage, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch { /* storage clean-up removes it after 24 h */ }
    }
  }

  /** Start sd-cli and wait until its process is really gone. -> { code, tail } | { cancelled } | { timedOut } | { error } */
  function execute(job, file, args, cwd) {
    return new Promise((resolve) => {
      if (job.cancelError) { resolve({ cancelled: true }); return; }
      let child;
      try { child = spawnHidden(file, args, { cwd, env, reapTree: true, stdio: ["ignore", "pipe", "pipe"], ...(spawnImpl ? { spawnImpl } : {}) }); } catch (e) { resolve({ error: `it could not be started (${e?.code || "error"})` }); return; }
      job.spawned = true;
      if (job.rec) job.rec.images++;
      let tail = ""; let ended = null; let done = false;
      const keep = (c) => { tail = (tail + String(c)).slice(-TAIL_BYTES); };
      child.stdout?.on("data", keep); child.stderr?.on("data", keep);
      const kill = treeKiller(child, killTree ? { killTree } : spawnImpl ? { killTree: async () => {} } : {});
      const finish = (r) => { if (done) return; done = true; clearTimeout(timer); job.stop = null; resolve(r); };
      /** Kill until the exit is confirmed: a second model must never load next to one that still holds the video memory. */
      const end = async (how) => {
        if (ended || done) return; ended = how;
        settle(job, how.cancelled ? cancelled(job.cancelError) : { ok: false, error: `the picture took longer than ${Math.round(timeoutMs / 1000)} seconds` });
        while (!done && !(await kill())) {
          if (closed) break; // the app is going: its kill-on-close job object takes the process with it
          await new Promise((r) => { setTimeout(r, 5000).unref?.(); });
        }
        finish(how);
      };
      const timer = setTimeout(() => void end({ timedOut: true }), timeoutMs);
      job.stop = () => void end({ cancelled: true });
      child.on("error", (e) => { if (!child.pid) finish({ error: `it could not be started (${e?.code || "error"})` }); });
      child.once("exit", (code) => { setTimeout(() => finish(ended || { code, tail }), 50); }); // the last output lines may follow the exit
    });
  }

  /**
   * Ask for one picture. Never throws for a refused or failed render: { ok: false, error, cancelled?, code?, retryAfterSec? }.
   * request: { prompt, references, width, height, steps, cfgScale, seed }. A bad request throws an error with a status.
   */
  async function generate(request = {}, { signal = null, workerId = null, rec = null } = {}) {
    if (signal?.aborted) return cancelled();
    const no = barred(); if (no) return no;
    const i = install();
    if (!i.ok) return { ok: false, code: "not_configured", error: i.error };
    const prompt = cleanPrompt(request.prompt);
    if (!prompt.trim()) throw httpError(400, "the prompt is empty");
    const refs = decodeReferences(request.references);
    if (refs.length && !i.config.supportsReferenceImages) throw httpError(400, "this local model does not take reference pictures");
    if (queue.length >= maxQueue) return { ok: false, code: "queue_full", error: `${maxQueue} pictures are already waiting`, retryAfterSec: 60 };
    const s = getSettings() || {};
    const size = clampSize(request.width ?? s.width, request.height ?? s.height, { width: i.config.defaultWidth, height: i.config.defaultHeight });
    const options = { ...size, steps: clampSteps(request.steps ?? s.steps, i.config.defaultSteps), cfgScale: clampCfg(request.cfgScale, i.config.defaultCfgScale) };
    const n = Number(request.seed);
    const seed = request.seed != null && Number.isInteger(n) && n >= 0 && n <= 2147483647 ? n : crypto.randomInt(0, 2147483647); // sd-cli's own default is always 42
    return new Promise((resolve) => {
      const job = { prompt, refs, options, seed, signal, workerId, rec, resolve, settled: false, cancelError: null, stop: null };
      job.onAbort = () => cancelJob(job);
      signal?.addEventListener("abort", job.onAbort, { once: true });
      if (workerId) { job.pingTimer = setInterval(() => ping(job), progressPingMs); job.pingTimer.unref?.(); }
      ping(job);
      queue.push(job); changed(); pump();
    });
  }

  // ---------------------------------------------------------------- bee tokens (the pattern of BRW-04)

  function mintToken({ workerId, maxImages = TOKEN_MAX_IMAGES, ttlMs = TOKEN_TTL_MS } = {}) {
    const token = crypto.randomBytes(32).toString("base64url");
    const rec = { id: `limg_${crypto.randomBytes(6).toString("hex")}`, hash: sha(token), workerId: String(workerId || ""), maxImages, images: 0, inFlight: 0, expiresAt: now() + ttlMs };
    tokens.set(rec.hash, rec);
    return { token, id: rec.id, revoke: () => revokeToken(rec.id) };
  }
  /** The live record behind a raw token (hashes compared in constant time), or null. */
  function authenticate(raw) {
    const s = String(raw || "");
    if (s.length < 32 || s.length > 256) return null;
    const h = sha(s); const rec = tokens.get(h);
    if (!rec || !crypto.timingSafeEqual(Buffer.from(rec.hash, "hex"), Buffer.from(h, "hex"))) return null;
    if (rec.expiresAt <= now()) { revokeToken(rec.id); return null; }
    return rec;
  }
  /** Still this very record, and not expired? A record can go stale while its request body arrives. */
  const isLive = (rec) => Boolean(rec) && tokens.get(rec.hash) === rec && rec.expiresAt > now();
  /** The bee's run ended: its token stops working, and so does the picture it was waiting for. */
  function revokeToken(id) {
    for (const [h, rec] of tokens) {
      if (rec.id !== id) continue;
      tokens.delete(h);
      for (const job of [...queue, ...(active ? [active] : [])]) if (job.rec === rec) cancelJob(job, "the bee that asked for this picture has ended");
      return true;
    }
    return false;
  }
  /** One picture for a bee: that its token still lives, its budget and "one at a time" are checked here, in one step with the start. */
  async function generateForToken(rec, body, { signal = null } = {}) {
    if (!isLive(rec)) throw httpError(401, "unauthorized: this local image token has ended");
    if (rec.inFlight >= 1) return { ok: false, code: "in_flight", error: "one picture at a time: wait for the running one", retryAfterSec: 15 };
    if (rec.images >= rec.maxImages) return { ok: false, code: "budget", error: `this bee already made its ${rec.maxImages} pictures` };
    rec.inFlight++;
    try {
      const { prompt, references, width, height, steps, cfgScale, seed } = isObj(body) ? body : {}; // nothing else in the body is read
      return await generate({ prompt, references, width, height, steps, cfgScale, seed }, { signal, workerId: rec.workerId || null, rec });
    } finally { rec.inFlight--; }
  }

  /** END NOW, an update restart or shutdown: every waiting and running picture ends. Resolves when the GPU is free (max. 10 s). */
  async function cancelAll(reason = "stopped") {
    const jobs = [...queue, ...(active ? [active] : [])];
    for (const job of jobs) cancelJob(job, reason);
    for (let i = 0; active && i < 200; i++) await new Promise((r) => setTimeout(r, 50));
    return jobs.length;
  }
  async function close() { closed = true; tokens.clear(); return cancelAll("Hivemind is closing"); }

  return {
    status, install, generate, generateForToken, mintToken, authenticate, revokeToken, cancelAll, stopAll: cancelAll, close,
    validate: (dir) => validateInstall(dir, { blockedRoots: blockedRoots(), platform }),
    /** Settings > Detect: search again, without the saved folder. */
    detect: () => { cache = null; for (const c of candidates(null)) { const v = validateInstall(c.dir, { blockedRoots: blockedRoots(), platform }); if (v.ok) return { ok: true, dir: v.dir, source: c.source, modelLabel: v.config.label }; } return { ok: false, error: "no local image generator was found on this PC" }; },
    refresh: () => { cache = null; changed(); return status(); },
    /** Pictures this bee made here: they say nothing about Nano Banana. */
    madeBy: (workerId) => madeBy.get(String(workerId || "")) || 0,
    get running() { return active ? 1 : 0; }, get queued() { return queue.length; },
  };
}
