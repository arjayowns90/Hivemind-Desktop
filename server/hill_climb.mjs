// v2.6.0 Honey Climb and Ever-Buzz: the two autonomous clients of server/cycle_engine.mjs.
//
//  Honey Climb = try -> verify -> keep only a strictly better checkpoint, revert everything else.
//  Ever-Buzz   = a bounded marathon of work cycles that rests with 0 tokens in between.
//
// HIL-01: a climb starts only from a complete, locked spec that the USER armed. The Lead may propose one, but no AI,
// Turbo, Start Work timer or Ever-Buzz can arm it, and any change to the spec or the workspace invalidates the arming.
//
// The caller (Wave B) injects everything that talks to a model: worker(), critic(), review(), signOff(), runCycle().
// This module decides, measures, charges launches, reverts and stops. It never trusts a model's own claim of success.
//
// Owns: the rules of both long jobs: what a valid spec is, who may arm it, what counts as better, and when it ends.
// Does NOT own: limits, launch budget, quota and stop order (cycle_engine.mjs), the measuring (hill_verify.mjs), the bees (studio.mjs).
// Data flow: proposed spec -> user arms it -> attempt -> checks and measurement -> keep or restore -> next attempt or end.
// Partners: studio.mjs (gives worker and critic, saves state), cycle_engine.mjs, hill_verify.mjs, image_metrics.mjs, checkpoints.mjs.
// Rules: HIL-01, HIL-02, HIL-03, PST-01, HST-08 (a stopped job is marked first, its processes end after).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { changedFiles, diffTrees, restoreFiles, safeRelPath, snapshotTree } from "./checkpoints.mjs";
import { CYCLE_CEILINGS, CYCLE_DEFAULTS, CycleError, createJobBudget, createQuotaGate, isHeld, raceAbort, reserveAttempt } from "./cycle_engine.mjs";
import { globToRegExp, normalizeRulePath } from "./design_rules.mjs";
import {
  capturePicture, checkBaseline, isStrictImprovement, measureCandidate, measureNumeric, numericVerifierProblems, projectFile, reachesTarget,
  runCapture, runCheckCommand, runTrackedCommand, validateVerifierCommand, verifierCommand, verifySound, verifyVideo,
} from "./hill_verify.mjs";
import { comparePngBuffers, decodePng, findReferenceCopies, sha256 } from "./image_metrics.mjs";
import { isObj } from "./shared_utils.mjs";

export const CLIMB_KINDS = Object.freeze(["numeric", "picture", "constrained_perf_visual", "sound", "video"]);
export const CONSTRAINED_MODES = Object.freeze(["perf_under_visual_guard", "visual_under_perf_floor"]);
const VISUAL_KINDS = Object.freeze(["picture", "constrained_perf_visual", "video"]);
const NUMERIC_KINDS = Object.freeze(["numeric", "constrained_perf_visual"]);
const ARM_TTL_MS = 15 * 60_000;

const fail = (code, message, extra) => { throw new CycleError(code, message, extra); };
const isAborted = (e) => e?.code === "ERR_ABORTED";

// ==== Spec lock — complete, narrow, measurable, then frozen with a hash ====

/** JSON with sorted keys, so the same spec always hashes the same. */
export function stableStringify(v) {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  if (isObj(v)) return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(",")}}`;
  return JSON.stringify(v ?? null);
}
export const specShaOf = (spec) => sha256(stableStringify(spec));
/** What the user confirms: exactly this spec on exactly this workspace state. */
export const revisionHashOf = (specSha, workspaceRevision) => sha256(`${specSha}\n${workspaceRevision}`);

function deepFreeze(v) {
  if (v && typeof v === "object" && !Object.isFrozen(v)) {
    Object.freeze(v);
    Object.values(v).forEach(deepFreeze);
  }
  return v;
}

const cleanPath = (p) => path.posix.normalize(String(p).trim().replace(/\\/g, "/")).replace(/^\.\//, "").replace(/\/+$/, "");

/** Is a repo-relative file covered by a pattern list (exact file, folder prefix, or * / ** glob)? Case-insensitive. */
export function pathInScope(file, patterns = []) {
  const f = normalizeRulePath(cleanPath(file));
  return patterns.some((p) => {
    const g = normalizeRulePath(cleanPath(p));
    if (!g || g === ".") return false;
    return /[*?]/.test(g) ? globToRegExp(g).test(f) : f === g || f.startsWith(`${g}/`);
  });
}

/** Repo files a command refers to: they decide the result, so the worker may never edit them. */
function commandFiles(cmdSpec) {
  if (!isObj(cmdSpec)) return [];
  const out = [];
  if (/^(?:npm|pnpm|yarn|bun|npx)(?:\.cmd|\.exe)?$/i.test(path.win32.basename(String(cmdSpec.cmd || "")))) out.push("package.json");
  for (const raw of [cmdSpec.cmd, ...(Array.isArray(cmdSpec.args) ? cmdSpec.args : [])]) {
    const a = String(raw ?? "").replace(/^-{1,2}[\w-]+=/, "");
    // files only: a folder argument ("eslint src/") names what is checked, not what does the checking
    if (a.startsWith("-") || !/^[\w@./\\ -]+$/.test(a) || !/\.[A-Za-z]\w{0,7}$/.test(a)) continue;
    const rel = cleanPath(a);
    if (safeRelPath(rel) && rel !== ".") out.push(rel);
  }
  return out;
}

const VAGUE_GOAL_RE = /^(?:please\s+)?(?:make|improve|fix|optimi[sz]e|polish|enhance|clean\s*up|speed\s*up)(?:\s+(?:it|this|that|everything|things|stuff|the|my|our|whole|entire|app|game|code|project|site|website|look|looks|a|bit|much|more|better|nicer|faster|good|great|prettier|cooler|cleaner|quicker|perfect|up))*[.!]*$/i;

function goalProblem(goal) {
  const g = typeof goal === "string" ? goal.trim() : "";
  if (!g) return "goal is required";
  if (g.length > 2000) return "goal is too long";
  return g.length < 12 || g.split(/\s+/).length < 3 || VAGUE_GOAL_RE.test(g) ? "goal is too vague: say what should change and how it is measured" : null;
}

function limitProblems(limits, allowed) {
  const out = [];
  for (const k of Object.keys(limits)) if (!Object.hasOwn(allowed, k)) out.push(`limits.${k} is not a known limit`);
  for (const [k, max] of Object.entries(allowed)) {
    const v = limits[k];
    const whole = k !== "maxMinutes" && k !== "hours" && k !== "cycleMinutes";
    if (!Number.isFinite(v) || v <= 0 || (whole && !Number.isInteger(v)) || v > max)
      out.push(`limits.${k} must be between 1 and ${max}`);
  }
  return out;
}

const attemptCeiling = (kind) => ({ picture: CYCLE_CEILINGS.PICTURE_MAX_ATTEMPTS, sound: CYCLE_CEILINGS.SOUND_MAX_ATTEMPTS, video: CYCLE_CEILINGS.VIDEO_MAX_ATTEMPTS }[kind] || CYCLE_CEILINGS.CLIMB_MAX_ATTEMPTS);
const SPEC_KEYS = Object.freeze(["title", "goal", "kind", "mode", "surface", "owns", "protect", "guards", "verifier", "perfFloor", "reference", "capture", "visualHonesty", "limits"]);

/**
 * HIL-01 structural lock. -> { ok: true, spec, specSha, errors: [] } with a normalized, deep-frozen spec, or
 * { ok: false, errors: [...] }. With `cwd` the commands and the reference are also checked on disk.
 *
 * Spec: goal, kind, owns[], protect[], guards[{ cmd, args }], limits { attempts, plateau, maxMinutes, maxLaunches }
 *   numeric                 verifier { cmd, args, regex | json, direction, target, minDelta?, count?, minTestCount? }
 *   picture                 reference { path }, capture { cmd, args, output, width, height }, surface "scene" | "ui"
 *   constrained_perf_visual verifier + reference + capture + mode (+ perfFloor for visual_under_perf_floor)
 *   sound / video           reference { path }, capture { cmd, args, output }
 */
export function validateClimbSpec(input, { cwd = null, resolveExe } = {}) {
  if (!isObj(input)) return { ok: false, errors: ["a climb spec object is required"] };
  const errors = [];
  const add = (e) => { if (e) errors.push(e); };
  let src;
  try { src = structuredClone(input); } catch { return { ok: false, errors: ["the spec must be plain data"] }; }
  for (const k of Object.keys(src)) if (!SPEC_KEYS.includes(k)) add(`unknown spec field: ${k.slice(0, 40)}`);
  const { kind } = src;
  if (!CLIMB_KINDS.includes(kind)) return { ok: false, errors: [...errors, goalProblem(src.goal), `kind must be one of: ${CLIMB_KINDS.join(", ")}`].filter(Boolean) };
  add(goalProblem(src.goal));

  const command = (c, name) => {
    const v = validateVerifierCommand(c, { ...(cwd ? { cwd } : { resolve: false }), ...(resolveExe ? { resolveExe } : {}) });
    if (!v.ok) add(`${name}: ${v.reason}`);
  };
  const paths = (list, name, required) => {
    if (list != null && !Array.isArray(list)) {
      add(`${name} must be a list of project paths`);
      return [];
    }
    const out = [...new Set((list || []).map((p) => (typeof p === "string" ? cleanPath(p) : "")))];
    if (required && !out.length) add(`${name} must name at least one file or folder`);
    for (const p of out) if (!p || !safeRelPath(p)) add(`${name} holds an invalid project path`);
    return out;
  };
  const owns = paths(src.owns, "owns", true);
  for (const p of owns) if (p === "." || /^[*?./]+$/.test(p)) add(`owns is too broad: "${p}" covers the whole project`);

  if (!Array.isArray(src.guards) || !src.guards.length) add("guards needs at least one check command that must keep passing");
  else src.guards.forEach((g, i) => command(g, `guards[${i}]`));

  const spec = { title: String(src.title || src.goal || "").slice(0, 200), goal: String(src.goal || "").trim(), kind, owns, guards: src.guards };
  const visual = VISUAL_KINDS.includes(kind);

  if (NUMERIC_KINDS.includes(kind)) {
    numericVerifierProblems(src.verifier).forEach(add);
    if (isObj(src.verifier)) command(verifierCommand(src.verifier), "verifier");
    spec.verifier = src.verifier;
  } else if (src.verifier != null) add(`verifier is not used by a ${kind} climb`);

  if (kind === "constrained_perf_visual") {
    if (!CONSTRAINED_MODES.includes(src.mode)) add(`mode must be one of: ${CONSTRAINED_MODES.join(", ")}`);
    spec.mode = src.mode;
    if (src.mode === "visual_under_perf_floor") {
      if (!Number.isFinite(src.perfFloor)) add("perfFloor must be a finite number");
      spec.perfFloor = src.perfFloor;
    }
  } else if (src.mode != null) add("mode is only used by a constrained_perf_visual climb");
  if (src.perfFloor != null && spec.perfFloor == null) add("perfFloor is only used by visual_under_perf_floor");
  if (NUMERIC_KINDS.includes(kind) && src.mode !== "visual_under_perf_floor" && !Number.isFinite(src.verifier?.target))
    add("verifier.target must be a finite number");

  if (kind !== "numeric") {
    const ref = isObj(src.reference) && typeof src.reference.path === "string" ? cleanPath(src.reference.path) : "";
    if (!ref || !safeRelPath(ref)) add("reference.path must be a file inside the project");
    else if ((kind === "picture" || kind === "constrained_perf_visual") && !/\.png$/i.test(ref))
      add("reference.path must be a PNG");
    else if (cwd && !fs.existsSync(projectFile(cwd, ref) || "")) add("the reference file does not exist");
    spec.reference = { path: ref };
    const { output, width, height, ...cmd } = isObj(src.capture) ? src.capture : {};
    const out = typeof output === "string" ? cleanPath(output) : "";
    if (!isObj(src.capture)) add("capture { cmd, args, output } is required");
    else {
      command(cmd, "capture");
      if (!out || !safeRelPath(out)) add("capture.output must be a file inside the project");
      else if (normalizeRulePath(out) === normalizeRulePath(ref))
        add("capture.output must not overwrite the reference");
      if (kind === "picture" || kind === "constrained_perf_visual")
        for (const [k, v] of [["width", width], ["height", height]])
          if (!Number.isInteger(v) || v < 1 || v > 16_384)
            add(`capture.${k} must be the exact expected size in pixels`);
    }
    spec.capture = { ...cmd, output: out, ...(width != null ? { width } : {}), ...(height != null ? { height } : {}) };
  } else for (const k of ["reference", "capture"]) if (src[k] != null) add(`${k} is not used by a numeric climb`);

  if (visual) {
    const surface = src.surface ?? "scene";
    if (surface !== "scene" && surface !== "ui") add('surface must be "scene" or "ui"');
    if (src.visualHonesty != null && typeof src.visualHonesty !== "boolean") add("visualHonesty must be true or false");
    spec.surface = surface;
    spec.visualHonesty = src.visualHonesty ?? (surface === "scene" || kind === "constrained_perf_visual");
  }

  const protect = paths(src.protect, "protect", false);
  spec.protect = [...new Set([
    ...protect,
    ...[...(Array.isArray(src.guards) ? src.guards : []), src.verifier, src.capture].flatMap(commandFiles),
    ...(spec.reference?.path ? [spec.reference.path] : []),
    ...(spec.capture?.output ? [spec.capture.output] : []),
  ])].sort();
  for (const p of owns) if (!/[*?]/.test(p) && pathInScope(p, spec.protect)) add(`"${p}" is protected (it decides the result) and cannot be owned`);

  const maxAttempts = attemptCeiling(kind);
  if (src.limits != null && !isObj(src.limits)) add("limits must be an object");
  const limits = {
    attempts: Math.min(CYCLE_DEFAULTS.CLIMB_DEFAULT_ATTEMPTS, maxAttempts), plateau: CYCLE_DEFAULTS.CLIMB_PLATEAU,
    maxMinutes: CYCLE_CEILINGS.CLIMB_MAX_MINUTES, maxLaunches: CYCLE_CEILINGS.STUDIO_MAX_LAUNCHES, ...(isObj(src.limits) ? src.limits : {}),
  };
  limitProblems(limits, { attempts: maxAttempts, plateau: maxAttempts, maxMinutes: CYCLE_CEILINGS.CLIMB_MAX_MINUTES, maxLaunches: CYCLE_CEILINGS.STUDIO_MAX_LAUNCHES }).forEach(add);
  spec.limits = limits;

  if (errors.length) return { ok: false, errors };
  deepFreeze(spec);
  return { ok: true, errors: [], spec, specSha: specShaOf(spec) };
}

// ==== Arming — one click of the user, one token, one use (HIL-01) ====

/**
 * Proposals and one-time arm tokens. propose() is what a Lead's DEPT_PROPOSE_CLIMB reaches: it only stores the locked
 * spec. arm() needs the user's own confirmation of exactly that spec, workspace revision and file list.
 */
export function createClimbArmory({ now = Date.now, ttlMs = ARM_TTL_MS } = {}) {
  const proposals = new Map();
  const tokens = new Map();

  function propose(input, { workspaceRevision, proposedBy = "lead", cwd = null, resolveExe } = {}) {
    if (typeof workspaceRevision !== "string" || !workspaceRevision)
      throw new TypeError("workspaceRevision is required");
    const v = validateClimbSpec(input, { cwd, resolveExe });
    if (!v.ok) return { ok: false, errors: v.errors };
    const proposalId = `climb_${crypto.randomBytes(8).toString("hex")}`;
    const p = { proposalId, spec: v.spec, specSha: v.specSha, workspaceRevision, revisionHash: revisionHashOf(v.specSha, workspaceRevision), proposedBy: String(proposedBy).slice(0, 80), armed: false };
    proposals.set(proposalId, p);
    return { ok: true, errors: [], ...p };
  }

  /**
   * userConfirmed: the user's own click. handsOffConsent: they accept that the climb edits files between checks without
   * asking each time. namedFiles: the owned paths they were shown, which must be exactly the spec's.
   */
  function arm({ proposalId, userConfirmed = false, revisionHash, handsOffConsent = false, namedFiles, source = "user" } = {}) {
    if (userConfirmed !== true || source !== "user") fail("ERR_USER_ARM_REQUIRED", "HIL-01: only the user can arm a climb");
    if (handsOffConsent !== true) fail("ERR_CONSENT_REQUIRED", "HIL-01: hands-off consent is required to arm a climb");
    const p = proposals.get(proposalId);
    if (!p) fail("ERR_PROPOSAL_NOT_FOUND", "this climb proposal no longer exists");
    if (revisionHash !== p.revisionHash) fail("ERR_REVISION_MISMATCH", "HIL-01: the spec or the workspace changed, so the climb must be confirmed again");
    const named = Array.isArray(namedFiles) ? [...new Set(namedFiles.map(cleanPath))].sort() : [];
    if (stableStringify(named) !== stableStringify([...p.spec.owns].sort()))
      fail("ERR_NAMED_FILES_MISMATCH", "HIL-01: the confirmed files are not the ones this climb would edit");
    for (const [t, a] of tokens) if (a.proposalId === proposalId) tokens.delete(t); // one live token per proposal
    const armToken = crypto.randomBytes(32).toString("hex");
    tokens.set(armToken, { proposalId, expiresAt: now() + ttlMs });
    p.armed = true;
    return { armToken, proposalId, spec: p.spec, specSha: p.specSha, revisionHash: p.revisionHash };
  }

  /** Spend a token. Any difference in spec or workspace burns it, and the user has to arm again. */
  function consume(armToken, { spec, workspaceRevision } = {}) {
    const a = tokens.get(armToken);
    if (!a) fail("ERR_NOT_ARMED", "HIL-01: this climb is not armed");
    tokens.delete(armToken);
    const p = proposals.get(a.proposalId);
    p.armed = false;
    if (now() >= a.expiresAt) fail("ERR_ARM_EXPIRED", "HIL-01: the confirmation expired, arm the climb again");
    const v = validateClimbSpec(spec ?? p.spec);
    if (!v.ok || revisionHashOf(v.specSha, workspaceRevision) !== p.revisionHash)
      fail("ERR_REVISION_MISMATCH", "HIL-01: the spec or the workspace changed after arming, arm the climb again");
    proposals.delete(a.proposalId);
    return { spec: p.spec, specSha: p.specSha };
  }

  return { propose, arm, consume, get: (id) => proposals.get(id) || null, discard: (id) => proposals.delete(id) };
}

const defaultArmory = createClimbArmory();
export const proposeClimb = (spec, opts) => defaultArmory.propose(spec, opts);
export const armClimb = (args) => defaultArmory.arm(args);

// ==== Workspace — checkpoints named by their content ====

/**
 * The workspace contract: checkpoint() returns an id that depends only on the content, so the same state always has the
 * same id. That id is also the `workspaceRevision` a climb is proposed and armed for.
 * Checkpoints here are git tree objects (server/checkpoints.mjs: HEAD, index and stash stay untouched).
 * Pass isolated: true only for a folder nobody else edits (a bee worktree): a rejected attempt restores the whole tree.
 */
export function createGitWorkspace({ root, isolated = false }) {
  const snap = async () => { const s = await snapshotTree(root); if (!s.ok) fail("ERR_WORKSPACE", s.error || "cannot snapshot the workspace"); return s; };
  return {
    isolated,
    checkpoint: async () => (await snap()).tree,
    changedFiles: async (since) => {
      const s = await snap();
      return changedFiles(s.root, since, s.tree);
    },
    diffText: async (since) => {
      const s = await snap();
      return (await diffTrees(s.root, since, s.tree)).diff;
    },
    restore: async (to) => {
      const s = await snap();
      const r = await restoreFiles(s.root, to, s.tree);
      if (r.partial || r.skipped.length || (await snap()).tree !== to)
        fail("ERR_WORKSPACE", "the workspace could not be restored completely");
    },
    readFile: async (rel) => {
      const f = projectFile(root, rel);
      try { return f ? fs.readFileSync(f) : null; } catch { return null; }
    },
  };
}

// ==== Visual honesty — generated geometry is not art (HIL-03) ====

const MESH_FILE_RE = /\.(?:fbx|obj|glb|gltf|blend\d*)$/i;
const MESH_SCRIPT_RES = Object.freeze([
  [/^\s*(?:import|from)\s+(?:bpy|bmesh)\b|\bbpy\.(?:ops|data|context|types)\b/, "bpy_script"],
  [/\b(?:marching_?cubes|metaballs?|trimesh\.|LatheGeometry|ParametricGeometry|ProceduralMeshComponent|CreateMeshSection|DynamicMeshComponent|SurfaceTool\.new|ArrayMesh\.new|add_surface_from_arrays|from_pydata)\b/i, "procedural_mesh"],
  [/\bnew\s+(?:THREE\.)?BufferGeometry\b|\bnew\s+Mesh\s*\(\s*\)/, "procedural_mesh"],
]);

/**
 * Automatic tripwires of the 3D asset policy: new mesh files, and added bpy / procedural mesh code. changedFiles holds
 * paths or { path, status }. -> { ok, tripwires: [{ kind, file }] }
 */
export function checkVisualHonestyDiff(changed = [], diffText = "") {
  const tripwires = [];
  for (const f of changed) {
    const file = typeof f === "string" ? f : f.path;
    if (f.status !== "D" && MESH_FILE_RE.test(file)) tripwires.push({ kind: "mesh_file", file });
  }
  let file = null;
  for (const line of String(diffText).split(/\r?\n/)) {
    if (line.startsWith("+++ ")) {
      file = line.slice(4).replace(/^b\//, "").trim();
      continue;
    }
    if (!line.startsWith("+")) continue;
    for (const [re, kind] of MESH_SCRIPT_RES)
      if (re.test(line.slice(1)) && !tripwires.some((t) => t.kind === kind && t.file === file))
        tripwires.push({ kind, file });
  }
  return { ok: !tripwires.length, tripwires };
}

// ==== Blind critic — another maker, asked twice with the sides swapped ====

const PROVIDER_FAMILY = Object.freeze({ claude: "anthropic", fable: "anthropic", gclaude: "anthropic", codex: "openai", gemini: "google" });
/** Seats that run the same maker's model are the same author, whatever CLI they use. */
export const providerFamily = (id) => {
  const k = String(id || "").split(":")[0].toLowerCase();
  return PROVIDER_FAMILY[k] || k;
};
export const CRITIC_ASSESSMENTS = Object.freeze(["tunable", "asset_gap", "dead_end"]);
const stripPercentages = (s) => String(s ?? "").replace(/\d+(?:[.,]\d+)?\s*(?:%|percent\b)/gi, "").replace(/[ \t]{2,}/g, " ").trim().slice(0, 2000);

/**
 * Blind A/B review by another maker's model, asked twice with A and B swapped.
 * critic({ provider, goal, reference, A, B, signal }) -> { better: "A" | "B" | "tie", assessment, notes }. It is never told
 * which side is new. charge() is called before each launch.
 * -> { verdict: "improved" | "held" | "regressed" | "disagreement" | "invalid", assessment, notes: [] }
 * Only two agreeing answers count: a disagreement or an unusable answer is no improvement and does not confirm "held".
 */
export async function runSwappedVisualCritic({ critic, workerProvider, criticProvider, goal, reference, baseline, candidate, charge = () => {}, signal = null }) {
  if (typeof critic !== "function") throw new TypeError("a critic is required");
  if (!workerProvider || !criticProvider || providerFamily(workerProvider) === providerFamily(criticProvider))
    fail("ERR_CRITIC_SAME_PROVIDER", "the visual critic must come from a different provider than the worker");
  const notes = [];
  const picks = [];
  for (const swapped of [false, true]) {
    charge();
    let r;
    try {
      r = await raceAbort(critic({ provider: criticProvider, goal, reference, A: swapped ? candidate : baseline, B: swapped ? baseline : candidate, signal }), signal);
    } catch (e) {
      if (isAborted(e) || isHeld(e) || signal?.aborted) throw e;
      return { verdict: "invalid", assessment: "tunable", notes: [stripPercentages(e?.message || e)] };
    }
    if (r?.notes) notes.push(stripPercentages(r.notes));
    if (!["A", "B", "tie"].includes(r?.better) || !CRITIC_ASSESSMENTS.includes(r?.assessment))
      return { verdict: "invalid", assessment: "tunable", notes };
    picks.push(r.better === "tie" ? "held" : (r.better === "B") !== swapped ? "improved" : "regressed");
    if (r.assessment !== "tunable")
      return { verdict: picks.length === 2 && picks[0] === picks[1] ? picks[0] : "disagreement", assessment: r.assessment, notes };
  }
  return { verdict: picks[0] === picks[1] ? picks[0] : "disagreement", assessment: "tunable", notes };
}

/** Distance of a sound from its reference (0 = same length, loudness and balance). Raw units, only for comparing takes. */
export function soundDistance(c) {
  return Math.abs(c.durationDelta) / Math.max(0.1, c.reference.durationSec) + Math.abs(c.loudnessDeltaDb) / 20 + c.bandDelta.total;
}
const SOUND_MIN_GAIN = 0.01;

// ==== Shared by both jobs — tracked commands and the status after a stop ====

/** Every CLI / check of a job goes through here: job signal, tracked in the registry, project folder as cwd. */
function boundRunner({ registry, id, cwd, runCmd }) {
  const signal = registry.signal(id);
  return (command, opts = {}) => runCmd(command, { ...opts, cwd: opts.cwd || cwd, signal: opts.signal || signal, onRun: (h) => registry.trackRun(id, h) });
}

/** Status written by a stop / park, once its processes are really gone. */
async function interrupted(registry, id) {
  await registry.whenKilled(id);
  const j = registry.get(id);
  return { status: j.status, outcome: j.reason || j.status };
}

const QUOTA_OUTCOME = "quota";

// ==== Honey Climb — try, measure, keep only a strict gain (HIL-02) ====

/**
 * Run (or resume) one armed Honey Climb.
 *
 * Required: registry, workspace (isolated), cwd, worker, workerProvider, getUsage, and either { armToken, spec? } or
 * resume: { jobId, state, spec, userInitiated: true }.
 *   worker({ attempt, spec, feedback, charge, trackRun, signal }) -> { ok, summary }   edits files inside spec.owns
 *   critic(...)                       see runSwappedVisualCritic; needs criticProvider
 *   review({ changed, diffText, .. }) -> { approved, notes }    optional mandatory review of every attempt worth keeping
 *   signOff({ state, diffText, .. })  -> { approved, notes }    optional final check, its launch is reserved from the start
 *   launchHold() -> null | reason     WIND DOWN: checked before every attempt; a reason parks the climb. A seat that is
 *                                     refused in the middle of an attempt throws heldError() (cycle_engine.mjs)
 * A worker that relaunches a CLI calls charge() before each extra launch. trackRun(handle) registers its processes.
 *
 * -> { jobId, status, outcome, state, signOff }. The workspace always ends on the best kept checkpoint.
 */
export async function runHoneyClimb(deps) {
  const {
    armory = defaultArmory, registry, workspace, cwd, runCmd = runTrackedCommand, worker, workerProvider, critic = null, criticProvider = null,
    review = null, signOff = null, getUsage, quotaPools = [workerProvider, criticProvider], ffmpegPath = null, resolveExe,
    armToken = null, resume = null, onEvent = () => {}, launchHold = () => null, now = Date.now,
  } = deps;
  if (typeof worker !== "function" || !workerProvider) throw new TypeError("worker and workerProvider are required");
  if (workspace?.isolated !== true) fail("ERR_WORKSPACE_NOT_ISOLATED", "a climb only runs in an isolated worktree: rejected attempts restore the whole folder");

  // ---- arming / resuming: no await between the last check and the registration
  const revision = await workspace.checkpoint();
  const busy = registry.busyJob();
  if (busy)
    fail("ERR_ENGINE_BUSY", `another autonomous job is already running (${busy.label || busy.id})`, { busyJobId: busy.id });
  let spec;
  let id;
  let state;
  if (resume) {
    const v = validateClimbSpec(resume.spec);
    if (!v.ok || v.specSha !== resume.state?.specSha || revision !== resume.state?.best)
      fail("ERR_REVISION_MISMATCH", "HIL-01: the spec or the workspace changed while the climb was parked, arm it again");
    const r = registry.resumeJob(resume.jobId, { userInitiated: resume.userInitiated === true });
    ({ spec } = v);
    id = resume.jobId;
    state = structuredClone(resume.state);
    if (!r.ok) return { jobId: id, status: "stopped", outcome: r.reason, state, signOff: null };
    state.budget.reserved = 0;
  } else {
    const armed = armory.consume(armToken, { spec: deps.spec, workspaceRevision: revision });
    ({ spec } = armed);
    id = registry.register({ kind: "honey_climb", label: spec.title, maxMinutes: spec.limits.maxMinutes, ...(deps.jobId ? { id: deps.jobId } : {}) }).id;
    state = { specSha: armed.specSha, best: null, anchor: null, attempt: 0, kept: 0, stale: 0, baseline: null, bestMedian: null, bestDistance: null, ready: false, firstRenderReviewed: false, pendingGate: false, budget: createJobBudget({ maxLaunches: spec.limits.maxLaunches }), quota: {}, history: [] };
  }

  let finishLifecycle;
  registry.bindLifecycle(id, new Promise((r) => { finishLifecycle = r; }));
  const signal = registry.signal(id);
  const run = boundRunner({ registry, id, cwd, runCmd });
  const verify = { cwd, runCmd: run, signal, ...(resolveExe ? { resolveExe } : {}) };
  const quota = createQuotaGate({ getUsage, pools: quotaPools, now, saved: state.quota });
  const isPicture = spec.kind === "picture" || spec.kind === "constrained_perf_visual";
  const isVisual = VISUAL_KINDS.includes(spec.kind);
  const perfGoal = spec.kind === "numeric" || spec.mode === "perf_under_visual_guard";
  const step = (p) => raceAbort(p, signal);
  const emit = (type, data = {}) => { try { onEvent({ type, jobId: id, ...data }); } catch { /* listener error */ } };
  const save = () => {
    state.quota = quota.snapshot();
    registry.setState(id, structuredClone(state));
  };
  const anchor = { picture: null, frames: null }; // what the critic compares a candidate with
  let referenceBuf = null;
  let feedback = null;
  let protectedPrint = null;

  const fingerprint = async () => {
    const out = {};
    for (const p of spec.protect) {
      if (p === spec.capture?.output || /[*?]/.test(p)) continue; // the capture writes its own output
      const buf = await workspace.readFile(p);
      out[p] = buf ? sha256(buf) : null;
    }
    return stableStringify(out);
  };
  const guardsPass = async () => {
    for (const g of spec.guards) {
      const r = await step(runCheckCommand(g, verify));
      if (!r.ok) return { ok: false, detail: r.reason };
    }
    return { ok: true };
  };
  const captureMedia = async ({ baseline = false } = {}) => {
    if (isPicture) return step(capturePicture({ capture: spec.capture, baseline, ...verify }));
    const c = await step(runCapture({ capture: spec.capture, ...verify }));
    if (!c.ok) return c;
    const args = { file: c.file, referenceFile: projectFile(cwd, spec.reference.path), ffmpegPath, runCmd: run, signal };
    return step(spec.kind === "sound" ? verifySound(args) : verifyVideo(args));
  };
  const setAnchor = (c) => {
    anchor.picture = c.buffer || null;
    anchor.frames = c.frames || null;
  };

  // ---- before the first attempt
  async function prepare() {
    const refuse = (outcome, detail = null) => ({ status: "failed", outcome, detail });
    if (isVisual && (typeof critic !== "function" || providerFamily(workerProvider) === providerFamily(criticProvider)))
      return refuse("critic_unavailable", "a visual critic from a different provider is required");
    if (spec.reference) {
      referenceBuf = await step(workspace.readFile(spec.reference.path));
      if (!referenceBuf) return refuse("reference_missing");
      if (isPicture) {
        let img;
        try { img = decodePng(referenceBuf); } catch (e) { return refuse("reference_invalid", e.message); }
        if (img.width !== spec.capture.width || img.height !== spec.capture.height)
          return refuse("reference_wrong_size", `${img.width}x${img.height} instead of ${spec.capture.width}x${spec.capture.height}`);
      }
    }
    protectedPrint = await step(fingerprint());
    if (state.ready) {
      if (isVisual) { // renders are not stored: rebuild the one the critic compares against
        try {
          await step(workspace.restore(state.anchor));
          const c = await captureMedia();
          if (!c.ok) return refuse(c.reason, c.detail);
          setAnchor(c);
        } finally { if (!signal.aborted) await workspace.restore(state.best); }
      }
      return null;
    }
    state.best = await step(workspace.checkpoint());
    state.anchor = state.best;
    save();
    const g = await guardsPass();
    if (!g.ok) return refuse("baseline_guards_failed", g.detail);
    if (spec.verifier) {
      const m = await step(measureNumeric({ verifier: spec.verifier, samples: CYCLE_DEFAULTS.CLIMB_BASELINE_SAMPLES, ...verify }));
      const c = perfGoal ? checkBaseline({ baseline: m, target: spec.verifier.target, direction: spec.verifier.direction })
        : !m.ok ? { ok: false, reason: m.reason } : { ok: reachesTarget(m.median, spec.perfFloor, spec.verifier.direction), reason: "baseline_below_floor" };
      if (!c.ok) return refuse(c.reason, m.detail);
      state.baseline = { median: m.median, noise: m.noise, count: m.count };
      state.bestMedian = m.median;
    }
    if (spec.capture) {
      const c = await captureMedia({ baseline: true });
      // a sound / video may start out broken (that is what the climb fixes), but it has to be decodable
      if (!c.ok && (c.reason === "clip_too_long" || (!c.comparison && !c.frames))) return refuse(c.reason, c.detail);
      setAnchor(c);
      if (spec.kind === "sound") state.bestDistance = c.tripwires.length ? null : soundDistance(c.comparison);
    }
    await step(workspace.restore(state.best)); // checks and captures leave no trace
    state.ready = true;
    save();
    return null;
  }

  // ---- gates of one attempt. -> { keep, reason, halt?, rendered?, targetHit?, apply? }
  const reject = (reason, extra = {}) => ({ keep: false, reason, ...extra });

  async function performanceGate() {
    const best = spec.mode === "visual_under_perf_floor" ? null : state.bestMedian;
    const minCount = state.baseline.count;
    if (best == null) {
      const m = await step(measureNumeric({ verifier: spec.verifier, samples: 3, minCount, ...verify }));
      if (!m.ok) return reject(m.reason, { detail: m.detail });
      return reachesTarget(m.median, spec.perfFloor, spec.verifier.direction) ? { keep: true, median: m.median } : reject("below_perf_floor", { median: m.median });
    }
    const m = await step(measureCandidate({ verifier: spec.verifier, best, baselineNoise: state.baseline.noise, minCount, ...verify }));
    if (!m.ok) return reject(m.reason, { detail: m.detail });
    return m.improved ? { keep: true, median: m.median, targetHit: m.confirmed } : reject("no_measured_gain", { median: m.median });
  }

  async function visualGate(charge) {
    const c = await captureMedia();
    // before anything is put back: this is the only moment the user's preview still exists
    if (c.ok || c.frames)
      emit("rendered", { attempt: state.attempt, picture: c.buffer || null, frames: c.frames || null });
    if (!c.ok) return reject(c.reason, { detail: c.detail, rendered: Boolean(c.frames) });
    const guardOnly = spec.mode === "perf_under_visual_guard";
    if (isPicture) {
      const d = comparePngBuffers(referenceBuf, c.buffer, { mode: spec.surface, prevBuf: anchor.picture });
      if (d.identicalToPrev)
        return guardOnly ? { keep: true, rendered: true, critic: "identical" } : reject("no_visual_change", { rendered: true, diagnostics: d });
    }
    const v = await runSwappedVisualCritic({
      critic: (a) => critic({ ...a, trackRun: (h) => registry.trackRun(id, h) }), workerProvider, criticProvider, goal: spec.goal, signal, charge,
      reference: isPicture ? referenceBuf : c.referenceFrames, baseline: isPicture ? anchor.picture : anchor.frames, candidate: isPicture ? c.buffer : c.frames,
    });
    const info = { rendered: true, critic: v.verdict, detail: v.notes.join("\n") || null };
    if (v.assessment !== "tunable") return reject(v.assessment, { ...info, halt: v.assessment });
    if (v.verdict === "improved") return { keep: true, ...info, newAnchor: c };
    if (v.verdict === "held" && guardOnly)
      return { keep: true, ...info }; // the anchor stays, so small losses cannot add up
    return reject(v.verdict === "regressed" ? "visual_regression" : v.verdict === "held" ? "no_visual_gain" : `critic_${v.verdict}`, info);
  }

  async function soundGate() {
    const c = await captureMedia();
    if (!c.ok) return reject(c.reason, { detail: c.detail });
    const distance = soundDistance(c.comparison);
    return state.bestDistance == null || state.bestDistance - distance > SOUND_MIN_GAIN ? { keep: true, distance } : reject("no_measured_gain", { distance });
  }

  async function evaluate(charge) {
    const changed = await step(workspace.changedFiles(state.best));
    if (await step(fingerprint()) !== protectedPrint) return reject("protected_changed", { halt: "needs_review" });
    if (!changed.length) return reject("no_change");
    const outside = changed.filter((f) => !pathInScope(f.path, spec.owns) || pathInScope(f.path, spec.protect));
    if (outside.length) return reject("scope_violation", { detail: outside.slice(0, 5).map((f) => f.path).join(", ") });
    const diffText = await step(workspace.diffText(state.best));
    if (spec.visualHonesty) {
      const h = checkVisualHonestyDiff(changed, diffText);
      if (!h.ok) return reject("asset_policy", { halt: "needs_review", tripwires: h.tripwires });
    }
    if (referenceBuf) {
      const files = [];
      for (const f of changed)
        if (f.status !== "D") files.push({ path: f.path, buffer: await step(workspace.readFile(f.path)) });
      const copies = findReferenceCopies(referenceBuf, files);
      if (copies.length)
        return reject("reference_copy", { halt: "needs_review", tripwires: copies.map((c) => ({ kind: c.kind, file: c.path })) });
    }
    const candidate = await step(workspace.checkpoint()); // exactly the worker's edits, before any check can write files
    const g = await guardsPass();
    if (!g.ok) return reject("guard_failed", { detail: g.detail });
    let result = { keep: true, reason: "improved" };
    if (spec.verifier) {
      const p = await performanceGate();
      if (!p.keep) return p;
      result = { ...result, ...p };
    }
    if (isVisual) {
      const v = await visualGate(charge);
      if (!v.keep) return { ...v, median: result.median };
      result = { ...result, ...v };
    }
    if (spec.kind === "sound") {
      const s = await soundGate();
      if (!s.keep) return s;
      result = { ...result, ...s };
    }
    if (review) {
      charge();
      const r = await step(review({ spec, attempt: state.attempt, changed, diffText, signal, trackRun: (h) => registry.trackRun(id, h) }));
      if (r?.approved !== true)
        return reject("review_rejected", { rendered: result.rendered, detail: stripPercentages(r?.notes) });
    }
    return { ...result, candidate };
  }

  async function firstRenderGate() {
    state.pendingGate = true;
    save();
    emit("first_render", { attempt: state.attempt });
    const g = await registry.waitForUser(id, { reason: "first_render" });
    if (!g.ok) fail("ERR_ABORTED", "the job was stopped");
    state.pendingGate = false;
    state.firstRenderReviewed = true;
    save();
    return g.decision === "continue";
  }

  async function attemptOnce(reservation) {
    const charge = () => {
      reservation.charge();
      save();
    };
    let r;
    try {
      charge();
      const w = await step(worker({ attempt: state.attempt, spec, feedback, signal, charge, trackRun: (h) => registry.trackRun(id, h) }));
      if (!(await step(registry.killRuns(id)))) return reject("process_left_running", { halt: "needs_review" });
      r = w?.ok === true ? await evaluate(charge) : reject("worker_failed", { detail: w?.error });
    } catch (e) {
      if (isAborted(e) || signal.aborted) throw e;
      if (isHeld(e)) {
        reservation.refund();
        save();
        throw e;
      }
      r = reject(e?.code === "ERR_LAUNCH_BUDGET" ? "launch_budget" : "attempt_failed", { detail: String(e?.message || e) });
    }
    if (!(await step(registry.killRuns(id)))) return reject("process_left_running", { halt: "needs_review" });
    return r;
  }

  // ---- the loop
  async function climb() {
    const refused = await prepare();
    if (refused) return refused;
    if (state.pendingGate && !(await firstRenderGate())) return { status: "stopped", outcome: "stopped_at_first_render" };
    // the final sign-off's launch stays reserved in every attempt, so it can never be starved
    const estimatedCalls = { worker: 1, critics: isVisual ? 2 : 0, reviews: review ? 1 : 0, signOff: signOff ? 1 : 0 };
    for (;;) {
      if (registry.get(id).stopAfterCycle) return { status: "stopped", outcome: "stopped_after_cycle" };
      if (state.stale >= spec.limits.plateau) return { status: "done", outcome: "plateau" };
      if (state.attempt >= spec.limits.attempts) return { status: "done", outcome: "attempts_exhausted" };
      if (registry.deadlinePassed(id)) return { status: "stopped", outcome: "deadline" };
      const hold = launchHold();
      if (hold) return { status: "parked", outcome: hold };
      const q = await step(quota.check());
      if (!q.allowed) return { status: "parked", outcome: QUOTA_OUTCOME, detail: q.reason };
      const res = reserveAttempt({ jobBudget: state.budget, estimatedCalls });
      if (!res.ok) return { status: "done", outcome: "launch_budget" };
      state.attempt++;
      save();
      emit("attempt", { attempt: state.attempt });
      let r;
      try { r = await attemptOnce(res.reservation); } catch (e) {
        if (!isHeld(e)) throw e;
        if (!(await step(registry.killRuns(id)))) return { status: "stopped", outcome: "process_left_running" };
        await step(workspace.restore(state.best));
        state.attempt--; // it never got its fair try, so it is not one of the user's attempts
        emit("held", { attempt: state.attempt + 1, reason: e.outcome });
        return { status: "parked", outcome: e.outcome };
      } finally { res.reservation.release(); }

      let reviewCheckpoint = null;
      if (r.keep) {
        await step(workspace.restore(r.candidate)); // drop whatever the checks wrote
        state.best = r.candidate;
        state.kept++;
        state.stale = 0;
        if (r.median != null) state.bestMedian = r.median;
        if (r.distance != null) state.bestDistance = r.distance;
        if (r.newAnchor) {
          state.anchor = r.candidate;
          setAnchor(r.newAnchor);
        }
      } else {
        if (r.halt) reviewCheckpoint = await step(workspace.checkpoint()); // kept aside for the user to look at
        await step(workspace.restore(state.best));
        state.stale++;
      }
      feedback = { kept: r.keep, reason: r.reason, detail: r.detail ?? null, critic: r.critic ?? null, median: r.median ?? null };
      state.history.push({ attempt: state.attempt, ...feedback, checkpoint: r.keep ? r.candidate : null });
      save();
      emit("decision", { attempt: state.attempt, ...feedback, tripwires: r.tripwires || [], reviewCheckpoint });
      if (r.halt)
        return { status: "stopped", outcome: r.halt, detail: r.detail ?? null, reason: r.reason, tripwires: r.tripwires || [], reviewCheckpoint };
      if (await step(fingerprint()) !== protectedPrint)
        return { status: "stopped", outcome: "needs_review", reason: "protected_changed" };
      if (r.rendered && !state.firstRenderReviewed && !(await firstRenderGate())) return { status: "stopped", outcome: "stopped_at_first_render" };
      if (r.keep && r.targetHit) return { status: "done", outcome: "target_reached" };
    }
  }

  let end;
  let signedOff = null;
  try {
    end = await climb();
    if (signOff && state.kept && end.status === "done") {
      const res = reserveAttempt({ jobBudget: state.budget, estimatedCalls: 1 });
      if (res.ok) {
        try {
          res.reservation.charge();
          const s = await step(signOff({ spec, state: structuredClone(state), signal, trackRun: (h) => registry.trackRun(id, h) }));
          signedOff = { approved: s?.approved === true, notes: stripPercentages(s?.notes) };
        } catch (e) {
          if (isAborted(e) || signal.aborted) throw e;
          if (isHeld(e)) res.reservation.refund();
          signedOff = { approved: false, notes: stripPercentages(e?.message || e) };
        } finally { res.reservation.release(); }
      } else signedOff = { approved: false, notes: "no launch was left for the sign-off" };
    }
    if (!(await step(registry.killRuns(id))))
      end = { ...end, status: "stopped", detail: "a process of this job is still running" };
  } catch (e) {
    if (isAborted(e) || signal.aborted) end = await interrupted(registry, id);
    else {
      await registry.killRuns(id); // nothing may still write while the best checkpoint is restored
      end = { status: "failed", outcome: "error", detail: String(e?.message || e) };
    }
    if (state.best) {
      try {
        await workspace.restore(state.best);
      } catch (err) {
        end = { ...end, restoreError: String(err?.message || err) };
      }
    }
  } finally { finishLifecycle(); }
  save();
  // a stop / park already wrote the final status; a run that will not die keeps the engine busy instead of finishing
  if (!signal.aborted && registry.get(id).runs === 0)
    registry.finish(id, end.status, { outcome: end.outcome, reason: end.detail || end.outcome });
  const status = registry.get(id).status;
  emit("finished", { status, outcome: end.outcome, kept: state.kept });
  return { jobId: id, ...end, status, state, signOff: signedOff };
}

// ==== Ever-Buzz — bounded cycles with a stop condition the server can check (PST-01) ====

const REFERENCE_LIMITS = Object.freeze({ minBlockStructure: 0.9, maxColorDelta: 0.1, maxEdgeDelta: 0.2 });
const BUZZ_KEYS = Object.freeze(["title", "goal", "stopCondition", "limits"]);

/**
 * -> { ok, spec, specSha, errors }. stopCondition is one of
 *   { type: "command", check: { cmd, args } }                        done when it exits 0
 *   { type: "numeric", verifier: { cmd, args, regex | json, direction, target } }
 *   { type: "reference", reference: { path }, capture: {...}, humanSignOff: true, minBlockStructure?, maxColorDelta?, maxEdgeDelta? }
 */
export function validateEverBuzzSpec(input, { cwd = null, resolveExe } = {}) {
  if (!isObj(input)) return { ok: false, errors: ["an Ever-Buzz spec object is required"] };
  const errors = [];
  const add = (e) => { if (e) errors.push(e); };
  let src;
  try { src = structuredClone(input); } catch { return { ok: false, errors: ["the spec must be plain data"] }; }
  for (const k of Object.keys(src)) if (!BUZZ_KEYS.includes(k)) add(`unknown spec field: ${k.slice(0, 40)}`);
  add(goalProblem(src.goal));
  const command = (c, name) => {
    const v = validateVerifierCommand(c, { ...(cwd ? { cwd } : { resolve: false }), ...(resolveExe ? { resolveExe } : {}) });
    if (!v.ok) add(`${name}: ${v.reason}`);
  };
  const s = src.stopCondition;
  if (s?.type === "command") command(s.check, "stopCondition.check");
  else if (s?.type === "numeric") {
    numericVerifierProblems(s.verifier).forEach(add);
    if (isObj(s.verifier)) command(verifierCommand(s.verifier), "stopCondition.verifier");
    if (!Number.isFinite(s.verifier?.target)) add("stopCondition.verifier.target must be a finite number");
  } else if (s?.type === "reference") {
    const { output, width, height, ...cmd } = isObj(s.capture) ? s.capture : {};
    command(cmd, "stopCondition.capture");
    if (!safeRelPath(output)) add("stopCondition.capture.output must be a file inside the project");
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1)
      add("stopCondition.capture needs the exact expected width and height");
    if (!safeRelPath(s.reference?.path) || !/\.png$/i.test(s.reference.path))
      add("stopCondition.reference.path must be a PNG inside the project");
    if (s.humanSignOff !== true) add("a reference stop condition needs humanSignOff: true");
    for (const k of Object.keys(REFERENCE_LIMITS))
      if (s[k] != null && !(Number.isFinite(s[k]) && s[k] >= 0 && s[k] <= 1))
        add(`stopCondition.${k} must be between 0 and 1`);
  } else add("stopCondition must be measurable: a command, a numeric target or a reference check");
  if (src.limits != null && !isObj(src.limits)) add("limits must be an object");
  const limits = {
    hours: CYCLE_DEFAULTS.EVER_BUZZ_DEFAULT_HOURS, maxCycles: CYCLE_CEILINGS.EVER_BUZZ_MAX_CYCLES, cycleMinutes: CYCLE_CEILINGS.EVER_BUZZ_CYCLE_MINUTES,
    noProgress: CYCLE_DEFAULTS.EVER_BUZZ_NO_PROGRESS, maxLaunches: CYCLE_CEILINGS.STUDIO_MAX_LAUNCHES, ...(isObj(src.limits) ? src.limits : {}),
  };
  limitProblems(limits, { hours: CYCLE_CEILINGS.EVER_BUZZ_MAX_HOURS, maxCycles: CYCLE_CEILINGS.EVER_BUZZ_MAX_CYCLES, cycleMinutes: CYCLE_CEILINGS.EVER_BUZZ_CYCLE_MINUTES, noProgress: CYCLE_DEFAULTS.EVER_BUZZ_NO_PROGRESS, maxLaunches: CYCLE_CEILINGS.STUDIO_MAX_LAUNCHES }).forEach(add);
  if (errors.length) return { ok: false, errors };
  const spec = deepFreeze({ title: String(src.title || src.goal).slice(0, 200), goal: src.goal.trim(), stopCondition: s, limits });
  return { ok: true, errors: [], spec, specSha: specShaOf(spec) };
}

/**
 * Run (or resume) one Ever-Buzz marathon. userInitiated must be the user's own click.
 *   runCycle({ cycle, spec, feedback, charge, trackRun, signal }) -> { ok, summary, rest? }
 *     launches model CLIs (charge() before EACH launch) and returns when its work is done. rest = { reason, checkFn,
 *     intervalMs, maxWaitMs } asks for a 0-token wait, e.g. for a build. It can NOT arm a Honey Climb (HIL-01).
 *   measureProgress() -> string | number   optional objective progress mark (e.g. finished checklist steps)
 * A cycle counts as progress only when the measured number moved toward the target or the progress mark changed.
 * -> { jobId, status, outcome, state }
 */
export async function runEverBuzz(deps) {
  const {
    registry, cwd, runCmd = runTrackedCommand, runCycle, measureProgress = null, getUsage, quotaPools = [], launchesPerCycle = 2,
    userInitiated = false, resume = null, resolveExe, onEvent = () => {}, launchHold = () => null, now = Date.now,
  } = deps;
  if (typeof runCycle !== "function") throw new TypeError("runCycle is required");
  if ((resume ? resume.userInitiated : userInitiated) !== true) fail("ERR_USER_REQUIRED", "only the user can start Ever-Buzz");
  const v = validateEverBuzzSpec(resume ? resume.spec : deps.spec);
  if (!v.ok) fail("ERR_INVALID_SPEC", v.errors.join("; "), { errors: v.errors });
  const { spec } = v;
  if (spec.stopCondition.type === "command" && typeof measureProgress !== "function")
    throw new TypeError("a command stop condition needs measureProgress()");
  let id;
  let state;
  if (resume) {
    if (resume.state?.specSha !== v.specSha)
      fail("ERR_REVISION_MISMATCH", "the spec changed while Ever-Buzz was parked, start it again");
    const r = registry.resumeJob(resume.jobId, { userInitiated: true });
    id = resume.jobId;
    state = structuredClone(resume.state);
    if (!r.ok) return { jobId: id, status: "stopped", outcome: r.reason, state };
    state.budget.reserved = 0;
  } else {
    id = registry.register({ kind: "ever_buzz", label: spec.title, maxMinutes: spec.limits.hours * 60, ...(deps.jobId ? { id: deps.jobId } : {}) }).id;
    state = { specSha: v.specSha, cycle: 0, stale: 0, best: null, mark: null, budget: createJobBudget({ maxLaunches: spec.limits.maxLaunches }), quota: {}, history: [] };
    registry.setState(id, structuredClone(state)); // a crash during the very first check still leaves something to resume
  }
  let finishLifecycle;
  registry.bindLifecycle(id, new Promise((r) => { finishLifecycle = r; }));
  const signal = registry.signal(id);
  const run = boundRunner({ registry, id, cwd, runCmd });
  const verify = { cwd, runCmd: run, signal, ...(resolveExe ? { resolveExe } : {}) };
  const quota = createQuotaGate({ getUsage, pools: quotaPools, now, saved: state.quota });
  const step = (p) => raceAbort(p, signal);
  const emit = (type, data = {}) => { try { onEvent({ type, jobId: id, ...data }); } catch { /* listener error */ } };
  const save = () => {
    state.quota = quota.snapshot();
    registry.setState(id, structuredClone(state));
  };
  const stop = spec.stopCondition;

  /** -> { met, value } without any model. value = the measured number, when there is one. */
  async function checkStop() {
    if (stop.type === "command") return { met: (await step(runCheckCommand(stop.check, verify))).ok, value: null };
    if (stop.type === "numeric") {
      const m = await step(measureNumeric({ verifier: stop.verifier, samples: 3, ...verify }));
      return { met: m.ok && reachesTarget(m.median, stop.verifier.target, stop.verifier.direction), value: m.ok ? m.median : null, noise: m.noise ?? 0 };
    }
    const c = await step(capturePicture({ capture: stop.capture, ...verify }));
    const file = projectFile(cwd, stop.reference.path);
    if (!c.ok || !file || !fs.existsSync(file)) return { met: false, value: null };
    let d;
    try { d = comparePngBuffers(fs.readFileSync(file), c.buffer); } catch { return { met: false, value: null }; }
    const lim = { ...REFERENCE_LIMITS, ...stop };
    return { met: d.sameSize && d.blockStructure >= lim.minBlockStructure && d.colorDelta <= lim.maxColorDelta && d.edgeDelta <= lim.maxEdgeDelta, value: d.sameSize ? d.blockStructure : null };
  }
  /** A reference check only ends the job together with the user's own sign-off. */
  async function confirmed(check) {
    if (!check.met) return false;
    if (stop.type !== "reference") return true;
    emit("sign_off", { cycle: state.cycle });
    const g = await registry.waitForUser(id, { reason: "sign_off" });
    if (!g.ok) fail("ERR_ABORTED", "the job was stopped");
    return g.decision === "approve";
  }
  // the same strict rule as a climb: noise is not progress
  const closer = ({ value, noise = 0 }) => value != null && (state.best == null || isStrictImprovement({
    direction: stop.verifier?.direction ?? "higher", best: state.best, candidate: value, minDelta: stop.type === "numeric" ? stop.verifier.minDelta ?? 0 : 0.005, baselineNoise: noise,
  }));
  const readMark = async () => (typeof measureProgress === "function" ? stableStringify(await step(measureProgress())) : null);

  async function oneCycle(reservation) {
    const ac = new AbortController();
    let timer;
    let charged = 0;
    let held = false;
    const charge = () => {
      reservation.charge();
      charged++;
      save();
    };
    try {
      const limitMs = Math.min(spec.limits.cycleMinutes * 60_000, Math.max(1, registry.get(id).deadlineAt - now()));
      timer = setTimeout(() => ac.abort(), limitMs);
      const both = AbortSignal.any([signal, ac.signal]);
      return await raceAbort(runCycle({ cycle: state.cycle, spec, feedback: state.history.at(-1) || null, charge, signal: both, trackRun: (h) => registry.trackRun(id, h) }), both);
    } catch (e) {
      if (signal.aborted) throw e;
      if (isHeld(e)) {
        held = true;
        return { ok: false, held: e.outcome };
      }
      return { ok: false, error: ac.signal.aborted ? "cycle_timeout" : String(e?.message || e) };
    } finally {
      clearTimeout(timer);
      if (!charged && !held && !signal.aborted) {
        try { charge(); } catch { /* the reservation always covers one */ }
      } // a cycle is never free
      reservation.release();
    }
  }

  async function buzz() {
    const first = await checkStop(); // also after a resume: the goal may have been reached while the job was parked
    if (await confirmed(first)) return { status: "done", outcome: resume ? "stop_condition_met" : "already_met" };
    if (!state.cycle) {
      state.best = first.value;
      state.mark = await readMark();
    }
    for (;;) {
      if (registry.get(id).stopAfterCycle) return { status: "stopped", outcome: "stopped_after_cycle" };
      if (state.stale >= spec.limits.noProgress) return { status: "done", outcome: "no_progress" };
      if (state.cycle >= spec.limits.maxCycles) return { status: "done", outcome: "cycles_exhausted" };
      if (registry.deadlinePassed(id)) return { status: "stopped", outcome: "deadline" };
      const hold = launchHold();
      if (hold) return { status: "parked", outcome: hold };
      const q = await step(quota.check());
      if (!q.allowed) return { status: "parked", outcome: QUOTA_OUTCOME, detail: q.reason };
      const res = reserveAttempt({ jobBudget: state.budget, estimatedCalls: launchesPerCycle });
      if (!res.ok) return { status: "done", outcome: "launch_budget" };
      state.cycle++;
      save();
      emit("cycle", { cycle: state.cycle });
      const r = await oneCycle(res.reservation);
      if (r?.held) state.cycle--; // refused before it started: not one of the user's cycles
      if (!(await step(registry.killRuns(id)))) return { status: "stopped", outcome: "process_left_running" };
      if (r?.held) return { status: "parked", outcome: r.held };
      if (registry.get(id).stopAfterCycle) return { status: "stopped", outcome: "stopped_after_cycle" };
      let rested = null;
      if (typeof r?.rest?.checkFn === "function") {
        emit("resting", { cycle: state.cycle, reason: r.rest.reason || "" });
        const w = await step(registry.restUntil({ jobId: id, checkFn: r.rest.checkFn, intervalMs: r.rest.intervalMs, maxWaitMs: r.rest.maxWaitMs ?? spec.limits.cycleMinutes * 60_000, reason: r.rest.reason || "waiting" }));
        rested = w.ok ? "ready" : w.reason;
      }
      const c = await checkStop();
      if (await confirmed(c)) return { status: "done", outcome: "stop_condition_met" };
      const mark = await readMark();
      const nearer = closer(c);
      const progress = nearer || (mark !== null && mark !== state.mark);
      if (nearer) state.best = c.value;
      state.mark = mark;
      state.stale = progress ? 0 : state.stale + 1;
      state.history.push({ cycle: state.cycle, ok: r?.ok === true, progress, rested, value: c.value, error: r?.error || null, summary: String(r?.summary || "").slice(0, 2000) });
      save();
      emit("cycle_done", { ...state.history.at(-1) });
    }
  }

  let end;
  try {
    end = await buzz();
    if (!(await step(registry.killRuns(id))))
      end = { ...end, status: "stopped", detail: "a process of this job is still running" };
  } catch (e) {
    end = isAborted(e) || signal.aborted ? await interrupted(registry, id) : { status: "failed", outcome: "error", detail: String(e?.message || e) };
  } finally { finishLifecycle(); }
  save();
  if (!signal.aborted && registry.get(id).runs === 0)
    registry.finish(id, end.status, { outcome: end.outcome, reason: end.detail || end.outcome });
  const status = registry.get(id).status;
  emit("finished", { status, outcome: end.outcome });
  return { jobId: id, ...end, status, state };
}
