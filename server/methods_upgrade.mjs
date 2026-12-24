// v2.9.0 Phase 7 (docs/DESIGN_RULES.md MTH-01..MTH-08): Read-Only Existing-Project Audit & Non-Destructive Checkpointed
// Production Methods Upgrade.
//
//  - auditProjectMethods() is STRICTLY READ-ONLY: zero files created/modified/deleted, zero SQLite rows written.
//  - applyMethodUpgrade() requires explicit user approval (approvedBy === "user_click"), creates a non-destructive
//    checkpoint backup FIRST, persists the authoritative contract revision + locked Wave 0 gate in SQLite, and writes
//    hash-checked exports (docs/production/methods.json, assets.json, PRODUCTION_METHODS.md, baseline.json).
//  - Legacy placeholder debt recorded in baseline.json is tracked separately from newly introduced regressions.
//
// Owns: looking at an older project, proposing a contract for it, and applying that contract after the user's click.
// Does NOT own: the contract rules (methods.mjs), the gate (production_gate.mjs), the detectors (method_checks.mjs).
// Data flow: audit: files -> profile -> proposal and debt, nothing written. Apply: backup -> revision and gate -> exports -> baseline.
// Partners: v2_routes.mjs (routes), web/methods_upgrade.js (dialog), checkpoints.mjs, godot_capture.mjs, proof_capture.mjs.
// Rules: MTH-01, MTH-02, MTH-05, MTH-06.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { snapshotTree } from "./checkpoints.mjs";
import { canonicalJson, createMethodStore } from "./db_store.mjs";
import { validateVerifierCommand } from "./hill_verify.mjs";
import { pickProofScene } from "./godot_capture.mjs";
import { RASTER, auditObligations, findConsumers, inspectImageFile, isAssetFile, runDetectors } from "./method_checks.mjs";
import {
  BASELINE_FILE,
  EXPORT_DIR,
  EXPORT_FILES,
  METHODS_SCHEMA_VERSION,
  canonicalContract,
  checkExportDrift,
  hashContract,
  hashInputs,
  serializeContract,
  validateContract,
  validateGlob,
  writeExports,
} from "./methods.mjs";
import { productionGateOf } from "./production_gate.mjs";
import { probeToolchain } from "./proof_capture.mjs";
import { SCAN_SKIP_DIRS, detectGameEngine } from "./studio_ownership.mjs";
import { arr, isObj } from "./shared_utils.mjs";

export { BASELINE_FILE };
export const METHODS_UPGRADE_PATH = /^\/api\/projects\/([A-Za-z0-9._:-]{1,128})\/methods\/(audit|upgrade)$/;

// ==== Limits and file kinds ====
const MAX_SCAN_ENTRIES = 25_000;
const MAX_SCAN_FILES = 4_000;
const MAX_HASH_BYTES = 4 * 1024 * 1024;
const MAX_UPGRADE_BODY_BYTES = 1024 * 1024;
const SKIP_DIRS = new Set([
  ...SCAN_SKIP_DIRS,
  "build",
  "out",
  ".godot",
  ".import",
  "library",
  "temp",
  "obj",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".cache",
  "coverage",
  "__pycache__",
  ".venv",
  "venv",
]);

const SOURCE_EXTS = new Set([
  ".gd", ".gdshader", ".tscn", ".tres", ".cs", ".cpp", ".cc", ".c", ".h", ".hpp",
  ".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".vue", ".svelte", ".html", ".css", ".scss",
  ".rs", ".go", ".py", ".rb", ".lua", ".java", ".kt", ".swift", ".sh", ".ps1",
]);
const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".tga", ".psd", ".exr", ".hdr", ".svg"]);
const MODEL_EXTS = new Set([".glb", ".gltf", ".fbx", ".obj", ".blend", ".uasset", ".umap"]);
const AUDIO_EXTS = new Set([".wav", ".ogg", ".mp3", ".flac"]);
const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__|spec)\/|(?:\.|_)(?:test|spec)\.[a-z0-9]+$|^test_[^/]+\.[a-z0-9]+$/i;

const slash = (p) => String(p ?? "").replace(/\\/g, "/").replace(/^\.\//, "");
const extOf = (p) => path.posix.extname(slash(p)).toLowerCase();
const httpError = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });
const prettyJson = (v) => `${JSON.stringify(JSON.parse(canonicalJson(v)), null, 2)}\n`;

// ==== Scan — bounded, read only, never through a link ====
function safeSha256File(root, rel) {
  try {
    const abs = path.join(root, rel);
    const st = fs.lstatSync(abs);
    if (!st.isFile() || st.size > MAX_HASH_BYTES) return null;
    return crypto.createHash("sha256").update(fs.readFileSync(abs)).digest("hex");
  } catch {
    return null;
  }
}

function readJsonQuiet(file) {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size > MAX_HASH_BYTES) return null;
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** Bounded read-only project scan (never follows symlinks, skips build/VCS output). */
function scanProjectTree(projectDir) {
  const files = [];
  const topDirs = new Set();
  const topFiles = new Set();
  let entries = 0;
  let truncated = false;

  const visit = (rel, depth) => {
    if (truncated) return;
    let ents;
    try {
      ents = fs.readdirSync(path.join(projectDir, rel), { withFileTypes: true });
    } catch {
      return;
    }
    ents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of ents) {
      if (++entries > MAX_SCAN_ENTRIES || files.length >= MAX_SCAN_FILES) {
        truncated = true;
        return;
      }
      if (e.isSymbolicLink()) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      const lower = e.name.toLowerCase();
      if (e.isDirectory()) {
        if (lower.startsWith(".") || SKIP_DIRS.has(lower) || r.toLowerCase() === EXPORT_DIR) continue;
        if (depth === 0) topDirs.add(e.name);
        visit(r, depth + 1);
      } else if (e.isFile()) {
        if (depth === 0) topFiles.add(e.name);
        files.push(r);
      }
    }
  };

  visit("", 0);
  return { files, topDirs: [...topDirs], topFiles: [...topFiles], truncated };
}

/** Detect engine, project kind, and frameworks from files on disk (strictly read-only). */
function detectProjectProfile(projectDir, scan) {
  const game = detectGameEngine(projectDir);
  const pkg = readJsonQuiet(path.join(projectDir, "package.json"));
  const deps = { ...(isObj(pkg?.dependencies) ? pkg.dependencies : {}), ...(isObj(pkg?.devDependencies) ? pkg.devDependencies : {}) };
  const depNames = Object.keys(deps).map((k) => k.toLowerCase());
  const hasFile = (name) => scan.topFiles.some((f) => f.toLowerCase() === name.toLowerCase());
  const hasDir = (name) => scan.topDirs.some((d) => d.toLowerCase() === name.toLowerCase());

  const frameworks = [];
  for (const [dep, label] of [
    ["react", "React"], ["vue", "Vue"], ["svelte", "Svelte"], ["next", "Next.js"], ["vite", "Vite"],
    ["astro", "Astro"], ["express", "Express"], ["fastify", "Fastify"], ["electron", "Electron"],
    ["@tauri-apps/api", "Tauri"], ["@tauri-apps/cli", "Tauri"],
  ]) {
    if (depNames.includes(dep) && !frameworks.includes(label)) frameworks.push(label);
  }

  if (game.engine !== "generic") {
    return { kind: "game", engine: game.engine, engineRoot: game.root, frameworks: [game.engine[0].toUpperCase() + game.engine.slice(1), ...frameworks] };
  }
  const hasTauri = hasDir("src-tauri") || fs.existsSync(path.join(projectDir, "src-tauri", "Cargo.toml")) || depNames.some((d) => d.startsWith("@tauri-apps/"));
  const hasElectron = depNames.includes("electron");
  const hasCargo = hasFile("Cargo.toml");
  let cargoText = "";
  if (hasCargo) {
    try { cargoText = fs.readFileSync(path.join(projectDir, "Cargo.toml"), "utf8"); } catch { cargoText = ""; }
  }
  if (hasTauri || hasElectron || /\b(?:tauri|eframe|egui|iced|slint|wry)\b/i.test(cargoText)) {
    const engine = hasTauri ? "tauri" : hasElectron ? "electron" : "rust_desktop";
    if (hasTauri && !frameworks.includes("Tauri")) frameworks.unshift("Tauri");
    return { kind: "desktop", engine, engineRoot: "", frameworks };
  }
  const hasWebDir = hasDir("web") || hasDir("public") || hasFile("index.html") || scan.files.some((f) => f.toLowerCase().endsWith(".html"));
  if (frameworks.some((f) => ["React", "Vue", "Svelte", "Next.js", "Vite", "Astro", "Express", "Fastify"].includes(f)) || hasWebDir) {
    return { kind: "web", engine: "web", engineRoot: "", frameworks: frameworks.length ? frameworks : ["HTML/JS"] };
  }
  if (hasCargo) return { kind: "cli", engine: "rust", engineRoot: "", frameworks: ["Rust"] };
  if (hasFile("go.mod")) return { kind: "cli", engine: "go", engineRoot: "", frameworks: ["Go"] };
  if (hasFile("pyproject.toml") || hasFile("requirements.txt") || scan.files.some((f) => extOf(f) === ".py")) {
    return { kind: "cli", engine: "python", engineRoot: "", frameworks: ["Python"] };
  }
  if (pkg) return { kind: "cli", engine: "node", engineRoot: "", frameworks: ["Node.js"] };
  return { kind: "cli", engine: "custom", engineRoot: "", frameworks: [] };
}

// ==== What the scan finds — folders, test commands and art in use ====
/** Can a contract name this file or folder? Its paths take no "@", "#", "[" and the like (validateGlob), but real names have them. */
const nameable = (p) => validateGlob(p).ok && !/[*?]/.test(p);

/** Build safe, non-project-wide globs for source/asset folders present in the project. */
function scopedGlobs(files, fallbackGlobs) {
  const dirs = new Set();
  for (const f of files) {
    const seg = slash(f).split("/")[0];
    if (seg && f.includes("/") && nameable(seg)) dirs.add(`${seg}/**`);
  }
  const list = [...dirs].sort().slice(0, 12);
  return list.length ? list : fallbackGlobs;
}

/** Detect safe, contract-valid verification commands from package.json / test files (read-only). */
function detectSafeChecks(projectDir) {
  const checks = [];
  const pkg = readJsonQuiet(path.join(projectDir, "package.json"));
  const testScript = typeof pkg?.scripts?.test === "string" ? pkg.scripts.test.trim() : "";
  const plainNode = /^node(?:\.exe)?((?:\s+[^\s|&;<>$%"'`^()!]+)+)\s*$/.exec(testScript);
  if (plainNode && !/no test specified/i.test(testScript)) {
    const command = { cmd: process.execPath, args: plainNode[1].trim().split(/\s+/), timeoutSec: 120 };
    if (validateVerifierCommand(command, { resolve: false }).ok) {
      checks.push({ id: "unit_tests", label: "Project test suite", command, mandatory: true });
    }
  }
  return checks;
}

const ART_ID = "existing_art_assets";
const MAX_ART_FILES = 12;
const MAX_ART_CANDIDATES = 400;
/** Folders with source art and references: they never ship, and nothing in them shows that the game uses a picture. */
const SCRATCH_DIRS = new Set(["art_source", "source_art", "references", "concepts", "mockups", "addons"]);

/** isScratch(rel) for one project: scratch folders, comparison_* files, and folders Godot itself ignores (.gdignore). */
function scratchTest(files, engineRoot) {
  const ignored = files.filter((f) => path.posix.basename(f).toLowerCase() === ".gdignore").map((f) => path.posix.dirname(f)).filter((d) => d !== "." && d !== engineRoot).map((d) => `${d.toLowerCase()}/`);
  return (rel) => {
    const low = slash(rel).toLowerCase();
    const parts = low.split("/");
    return parts.some((p) => SCRATCH_DIRS.has(p)) || parts.at(-1).startsWith("comparison_") || ignored.some((d) => `${low}/`.startsWith(d));
  };
}
/** How code can name a picture without meaning another one: its file name, or as many folders before it as it takes. */
function namesFor(files, engineRoot) {
  const inner = (f) => (engineRoot ? f.slice(engineRoot.length + 1) : f).toLowerCase();
  const byName = new Map();
  for (const f of files) {
    const n = path.posix.basename(f).toLowerCase();
    byName.set(n, [...(byName.get(n) || []), inner(f)]);
  }
  return (f) => {
    const own = inner(f);
    const same = byName.get(path.posix.basename(own)).filter((x) => x !== own);
    const parts = own.split("/");
    for (let n = 1; n <= parts.length; n++) {
      const tail = parts.slice(-n).join("/");
      if (!same.some((x) => x === tail || x.endsWith(`/${tail}`))) return [tail];
    }
    return [`res://${own}`];
  };
}

/**
 * v2.9.1 (MTH-05): the art an upgrade may ask for. Only pictures the game itself uses become a required asset, because the
 * gate's own audit would call every other one missing for ever. Art that nothing uses yet is listed, but not required.
 */
function proposeArt({ files, allImages, detected, projectDir }) {
  const pillarId = "visual_slice"; const engineRoot = slash(detected.engineRoot); const isScratch = scratchTest(files, engineRoot);
  if (!allImages.length) return [{ id: "hero_art_asset", pillarId, state: "missing", required: true, files: ["assets/hero.png"] }];
  const candidates = allImages.filter((f) => nameable(f) && (!engineRoot || f.startsWith(`${engineRoot}/`)) && !isScratch(f)).slice(0, MAX_ART_CANDIDATES);
  if (!candidates.length)
    return []; // art is there, only not as a file of the game or under a name a contract cannot hold: do not call it missing
  const names = namesFor(candidates, engineRoot);
  const consumers = engineRoot ? [`${engineRoot}/**`] : [];
  const { found } = findConsumers(projectDir, candidates.map((f) => ({ key: f, file: f, names: names(f), consumers })), { skip: isScratch });
  const problem = (f) => (RASTER.has(extOf(f)) ? inspectImageFile(projectDir, f).problem : null);
  const real = (list) => {
    const out = [];
    for (const f of list) {
      if (out.length >= MAX_ART_FILES) break;
      if (!["flat", "unreadable"].includes(problem(f))) out.push(f);
    }
    return out;
  };
  const entry = (list, required, state = "final") => ({ id: ART_ID, pillarId, state, required, files: list, ...(consumers.length ? { consumers } : {}) });
  const wired = candidates.filter((f) => found.has(f));
  let used = real(wired);
  // the proposal must pass the gate's own audit: a file that does not is left out
  const passes = (list) => auditObligations({ contract: { obligations: [entry(list, true)] }, root: projectDir })[0].state === "final";
  if (used.length && !passes(used)) used = used.filter((f) => passes([f]));
  if (used.length) return [entry(used, true)];
  const loose = real(candidates.filter((f) => !found.has(f)));
  if (loose.length) return [entry(loose, false)];
  const flat = wired.filter((f) => problem(f) === "flat").slice(0, MAX_ART_FILES); // the game shows nothing but flat stand-ins: real art is still owed
  return flat.length ? [entry(flat, true, "placeholder")] : [];
}

/** The Godot project a capture films, relative to the audited folder: the scene picked for it and whether a contract can name it. */
function proofSceneFor(projectDir, detected) {
  if (detected.engine !== "godot") return null;
  const pick = pickProofScene(path.join(projectDir, detected.engineRoot || ""));
  return { ...pick, fill: pick.ok && ["named", "match"].includes(pick.source) && nameable(pick.scene) ? pick.scene : null };
}

// ==== Proposal — a contract that fits this project, and repair of a broken one ====
/** Build a schema-valid proposed Production Contract tailored to the detected project profile. */
function buildProposedContract({ detected, sourceFiles, assetFiles, projectDir, files, proofScene }) {
  const srcGlobs = scopedGlobs(sourceFiles, ["src/**", "scripts/**", "web/**", "app/**", "bin/**"]);
  const allImages = assetFiles.filter((f) => IMAGE_EXTS.has(extOf(f)));
  const assetGlobs = scopedGlobs(assetFiles, ["assets/**", "art/**", "sprites/**", "textures/**"]);
  const checks = detectSafeChecks(projectDir);

  const hudException = {
    id: "registered-hud",
    predicateId: "registered_vector_or_hud",
    grantedBy: "blueprint_approval",
    scope: { paths: ["ui/**", "hud/**", "scripts/ui/**", "src/ui/**"] },
    expires: ["contract_change"],
    requiresInstead: "Keep registered vector HUD / UI drawing isolated to its declared UI folders and review visually.",
    ceiling: "PASS",
    recordedAs: "waived",
  };
  const greyboxException = {
    id: "approved-greybox",
    predicateId: "user_approved_greybox",
    grantedBy: "user_click",
    scope: { paths: ["greybox/**", "prototype/**"] },
    expires: ["proof_gate"],
    requiresInstead: "Replace greybox stand-ins with final assets before opening the production gate.",
    ceiling: "MISSING_ASSET",
    recordedAs: "temporary",
  };
  const overrideException = {
    id: "named-override",
    predicateId: "user_override_unproven",
    grantedBy: "user_click",
    scope: { paths: ["tests/**", "fixtures/**"] },
    expires: ["contract_change"],
    requiresInstead: "Keep test fixtures separated from production code; overrides never count as proven.",
    ceiling: "UNVERIFIED",
    recordedAs: "accepted_unproven",
  };

  if (detected.kind === "game") {
    const primitiveLiterals = detected.engine === "godot"
      ? ["draw_rect", "draw_circle", "draw_polygon", "draw_colored_polygon"]
      : detected.engine === "unity"
        ? ["CreatePrimitive", "DrawWireCube", "Debug.DrawLine"]
        : ["DrawDebugBox", "DrawDebugSphere", "draw_rect"];
    const proofCapture = detected.engine === "godot" && (!detected.engineRoot || nameable(detected.engineRoot))
      ? { adapter: "godot", fps: 12, frames: 24, ...(detected.engineRoot ? { project: detected.engineRoot } : {}), ...(proofScene?.fill ? { scene: proofScene.fill } : {}) }
      : undefined;
    const pillars = [
      {
        id: "visual_slice",
        title: "Core visual & motion slice",
        visual: true,
        hasMotion: true,
        methodId: "authored_2d_assets",
        candidates: [
          { id: "authored_2d_assets", title: "Authored 2D / sprite pipeline" },
          { id: "authored_3d_meshes", title: "Authored 3D mesh & shader pipeline" },
          { id: "hybrid_rendered", title: "Pre-rendered 3D-to-2D sprite pipeline" },
        ],
        observables: [
          { id: "real_assets_rendered", text: "Final authored art assets render cleanly with no primitive stand-ins", level: "must" },
          { id: "motion_readability", text: "Core character and world motion reads clearly across captured frames", level: "must" },
          { id: "lighting_cohesion", text: "Lighting and palette hold cohesive atmosphere across foreground and background", level: "should" },
        ],
        proof: { maxLaunches: 12, maxNewAssets: 6, ...(proofCapture ? { capture: proofCapture } : {}) },
      },
    ];
    const obligations = proposeArt({ files, allImages, detected, projectDir });
    const rules = [
      {
        id: "NO-PRIMITIVE-ART",
        title: "Do not draw primitive stand-in shapes for missing game art",
        type: "ban",
        enforcedBy: "detector",
        pillarId: "visual_slice",
        detector: { id: "literal_token_in_globs", literals: primitiveLiterals, globs: srcGlobs, tier: "block" },
        exceptions: [hudException, greyboxException],
      },
      {
        id: "NO-PLACEHOLDER-WORDS",
        title: "Do not ship placeholder labels or stand-in art markers in gameplay code",
        type: "ban",
        enforcedBy: "detector",
        pillarId: "visual_slice",
        detector: { id: "placeholder_wording_scan", globs: srcGlobs, tier: "block" },
        exceptions: [greyboxException, overrideException],
      },
      {
        id: "NO-FLAT-IMAGES",
        title: "Reject flat single-color or tiny placeholder image assets",
        type: "ban",
        enforcedBy: "detector",
        pillarId: "visual_slice",
        detector: { id: "flat_or_tiny_image", globs: assetGlobs, tier: "block" },
        exceptions: [greyboxException],
      },
    ];
    return canonicalContract({ schemaVersion: METHODS_SCHEMA_VERSION, status: "resolved", pillars, obligations, rules, checks });
  }

  if (detected.kind === "desktop") {
    const pillars = [
      {
        id: "desktop_persistence",
        title: "Real desktop state persistence & UI fidelity",
        visual: false,
        hasMotion: false,
        methodId: "local_storage_roundtrip",
        candidates: [
          { id: "local_storage_roundtrip", title: "Durable local file / SQLite persistence with real restart verification" },
          { id: "native_keystore_store", title: "Native OS store with atomic file fallback" },
        ],
        observables: [
          { id: "persists_across_restart", text: "User changes survive a full process restart and read back identically", level: "must" },
          { id: "clean_error_handling", text: "Missing or corrupt state fails safely without silent data loss", level: "should" },
        ],
        proof: { maxLaunches: 10, maxNewAssets: 4 },
      },
    ];
    const rules = [
      {
        id: "NO-PLACEHOLDER-WORDS",
        title: "Do not ship placeholder or dummy stand-ins in production code",
        type: "ban",
        enforcedBy: "detector",
        pillarId: "desktop_persistence",
        detector: { id: "placeholder_wording_scan", globs: srcGlobs, tier: "block" },
        exceptions: [overrideException],
      },
    ];
    return canonicalContract({ schemaVersion: METHODS_SCHEMA_VERSION, status: "resolved", pillars, obligations: [], rules, checks });
  }

  if (detected.kind === "web") {
    const pillars = [
      {
        id: "web_core_flow",
        title: "End-to-end interactive web flow & real backend state",
        visual: true,
        hasMotion: false,
        methodId: "server_backed_flow",
        candidates: [
          { id: "server_backed_flow", title: "Real server-backed state transitions verified end-to-end" },
          { id: "ssr_form_flow", title: "Server-rendered transactional flow" },
        ],
        observables: [
          { id: "real_state_transition", text: "Core user flow commits a real backend/persistent state change rather than a mocked success screen", level: "must" },
          { id: "layout_clean", text: "Primary viewport renders cleanly without broken controls or placeholder text", level: "should" },
        ],
        proof: { maxLaunches: 10, maxNewAssets: 4 },
      },
    ];
    const rules = [
      {
        id: "NO-PLACEHOLDER-WORDS",
        title: "Do not ship placeholder stand-ins in web application code",
        type: "ban",
        enforcedBy: "detector",
        pillarId: "web_core_flow",
        detector: { id: "placeholder_wording_scan", globs: srcGlobs, tier: "block" },
        exceptions: [overrideException],
      },
    ];
    return canonicalContract({ schemaVersion: METHODS_SCHEMA_VERSION, status: "resolved", pillars, obligations: [], rules, checks });
  }

  // CLI / Custom project
  const pillars = [
    {
      id: "cli_behavior",
      title: "Deterministic CLI execution across varied inputs",
      visual: false,
      hasMotion: false,
      methodId: "verified_cli_pipeline",
      candidates: [
        { id: "verified_cli_pipeline", title: "Real parser & computation verified on varied non-hardcoded inputs" },
        { id: "streaming_cli_pipeline", title: "Streaming line-by-line processor" },
      ],
      observables: [
        { id: "handles_varied_input", text: "Produces accurate, deterministic output on varied inputs rather than hardcoded sample output", level: "must" },
        { id: "clear_exit_codes", text: "Returns clean exit codes and readable diagnostics on invalid input", level: "should" },
      ],
      proof: { maxLaunches: 10, maxNewAssets: 2 },
    },
  ];
  const rules = [
    {
      id: "NO-PLACEHOLDER-WORDS",
      title: "Do not ship placeholder or dummy stand-ins in CLI code",
      type: "ban",
      enforcedBy: "detector",
      pillarId: "cli_behavior",
      detector: { id: "placeholder_wording_scan", globs: srcGlobs, tier: "block" },
      exceptions: [overrideException],
    },
  ];
  return canonicalContract({ schemaVersion: METHODS_SCHEMA_VERSION, status: "resolved", pillars, obligations: [], rules, checks });
}

/**
 * v2.9.1: what is broken in a contract that is already approved, and the same contract with only that put right. Two things are
 * looked at: required art the game does not use, and a Godot capture that names no scene. Nothing is saved here: the user sees the
 * changes and approves them as a new revision, or not. -> { contract, changes: [text] } | null
 */
function repairFor({ contract, detected, projectDir, files, allImages, proofScene }) {
  if (!isObj(contract) || detected.kind !== "game") return null;
  const next = structuredClone(contract);
  delete next.revision;
  const changes = [];
  const old = arr(next.obligations).find((o) => o.id === ART_ID);
  const audit = old && old.required !== false ? auditObligations({ contract: { obligations: [old] }, root: projectDir })[0] : null;
  if (audit && audit.state !== "final") {
    const fresh = proposeArt({ files, allImages, detected, projectDir }).find((o) => o.id === ART_ID) || null;
    const put = fresh ? { ...old, state: fresh.state, required: fresh.required, files: fresh.files, consumers: fresh.consumers } : null;
    if (put && !put.consumers) delete put.consumers;
    if (allImages.length && canonicalJson(put) !== canonicalJson(old)) {
      next.obligations = next.obligations.flatMap((o) => (o !== old ? [o] : put ? [put] : []));
      changes.push(put ? `Existing art: ${put.required ? "only the pictures the game really uses are required" : "listed, but not required, because the game uses none of it yet"} (${put.files.slice(0, 4).join(", ")}${put.files.length > 4 ? ` and ${put.files.length - 4} more` : ""}).` : "Existing art: no longer required, because no picture belongs to the game itself.");
    }
  }
  for (const p of arr(next.pillars)) {
    const c = p?.proof?.capture;
    if (c?.adapter !== "godot" || c.scene || !proofScene?.fill || slash(c.project) !== slash(detected.engineRoot))
      continue;
    c.scene = proofScene.fill;
    changes.push(`Proof picture of "${p.title}": films ${proofScene.fill}.`);
  }
  return changes.length && validateContract(canonicalContract(next)).ok ? { contract: next, changes } : null;
}

// ==== What stays untouched, and old debt against new mistakes ====
/** Extract blueprint-level grants from a proposed contract so audit simulates approved exceptions accurately. */
function blueprintGrantsOf(contract) {
  const grants = [];
  for (const r of arr(contract?.rules)) {
    for (const x of arr(r?.exceptions)) {
      if (isObj(x?.scope) && !x.scope.kind && x.grantedBy === "blueprint_approval") {
        grants.push({
          id: `preview_${r.id}_${x.id}`,
          ruleId: r.id,
          exceptionId: x.id,
          predicateId: x.predicateId,
          grantedBy: x.grantedBy,
          scope: x.scope,
          ceiling: x.ceiling,
          recordedAs: x.recordedAs,
        });
      }
    }
  }
  return grants;
}

/** Identify working subsystems (code & test suites) that stay 100% intact during upgrade. */
function buildPreservationPlan({ sourceFiles, testSuites, assetFiles }) {
  const byDir = new Map();
  for (const f of sourceFiles) {
    if (TEST_FILE_RE.test(f)) continue;
    const parts = slash(f).split("/");
    const group = parts.length > 1 ? parts.slice(0, Math.min(2, parts.length - 1)).join("/") : "(root)";
    byDir.set(group, (byDir.get(group) || 0) + 1);
  }
  const preservedSystems = [];
  if (testSuites.length) {
    preservedSystems.push({
      id: "existing_tests",
      name: "Existing test suites",
      kind: "tests",
      fileCount: testSuites.length,
      sampleFiles: testSuites.slice(0, 6),
      preserve: true,
      reason: "Kept 100% intact and wired into Wax Seal verification where supported.",
    });
  }
  for (const [group, count] of [...byDir.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12)) {
    preservedSystems.push({
      id: `sys_${group.replace(/[^a-z0-9]+/gi, "_").toLowerCase()}`,
      name: group,
      kind: "code",
      fileCount: count,
      preserve: true,
      reason: "Existing source module stays untouched; only docs/production/* contract files are added.",
    });
  }
  if (assetFiles.length) {
    preservedSystems.push({
      id: "existing_assets",
      name: "Existing project assets",
      kind: "assets",
      fileCount: assetFiles.length,
      preserve: true,
      reason: "All existing art, audio, and model files stay untouched on disk.",
    });
  }
  return {
    summary: `Preserves all ${sourceFiles.length} source file(s), ${testSuites.length} test file(s), and ${assetFiles.length} asset file(s). Only adds 4 files under ${EXPORT_DIR}/.`,
    preservedSystems,
    untouchedFilesCount: sourceFiles.length + assetFiles.length,
    filesToCreate: [EXPORT_FILES.methods, EXPORT_FILES.assets, EXPORT_FILES.readme, BASELINE_FILE],
  };
}

/** Read-only check for an existing active contract in db (never writes). */
function readExistingContract(db, projectId) {
  if (!db || !projectId) return null;
  try {
    const ms = db.methodStore || (typeof db.activeRevision === "function" ? db : null);
    if (ms && typeof ms.activeRevision === "function") {
      const rev = ms.activeRevision(projectId);
      return rev ? { revision: rev.revision, status: rev.status, contractHash: rev.contractHash, contract: rev.contract } : null;
    }
    if (typeof db.prepare === "function") {
      const row = db.prepare("SELECT revision, status, contract_hash, contract_json FROM method_revisions WHERE project_id = ? AND status <> 'superseded' ORDER BY (status = 'approved') DESC, revision DESC LIMIT 1").get(projectId);
      return row ? { revision: row.revision, status: row.status, contractHash: row.contract_hash, contract: JSON.parse(row.contract_json) } : null;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Separate detector hits into inherited baseline debt vs newly introduced regressions.
 * A hit counts as inherited ONLY when its ruleId + file match a baseline item AND either the file hash is unchanged
 * or the exact (ruleId, file, detail) existed in the baseline snapshot. Newly added files or newly added placeholder
 * violations always surface in `newRegressions`.
 */
export function classifyAgainstBaseline({ hits = [], baseline = null, root = null } = {}) {
  const baseItems = arr(baseline?.items);
  if (!baseItems.length) return { inheritedDebt: [], newRegressions: [...arr(hits)] };
  const byKey = new Map();
  for (const item of baseItems) {
    const k = `${item.ruleId}|${slash(item.file).toLowerCase()}`;
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(item);
  }
  const inheritedDebt = [];
  const newRegressions = [];
  const hashCache = new Map();
  const currentHash = (file) => {
    if (!root) return null;
    const k = slash(file).toLowerCase();
    if (!hashCache.has(k)) hashCache.set(k, safeSha256File(root, file));
    return hashCache.get(k);
  };

  for (const hit of arr(hits)) {
    const k = `${hit.ruleId}|${slash(hit.file).toLowerCase()}`;
    const candidates = byKey.get(k) || [];
    const liveHash = currentHash(hit.file);
    const matched = candidates.find((b) => (
      (b.fileHash && liveHash && b.fileHash === liveHash)
      || (b.detail === hit.detail && (b.line == null || hit.line == null || b.line === hit.line))
    ));
    if (matched) inheritedDebt.push({ ...hit, inherited: true });
    else newRegressions.push({ ...hit, inherited: false });
  }
  return { inheritedDebt, newRegressions };
}

// ==== Audit — writes nothing, neither files nor rows ====
/**
 * Strictly Read-Only Existing-Project Audit.
 * Changes ZERO files on disk and ZERO rows in SQLite.
 */
export async function auditProjectMethods({ projectDir, projectId = null, db = null, toolchain = null, askModel = null } = {}) {
  if (typeof projectDir !== "string" || !projectDir.trim()) throw httpError(400, "projectDir is required");
  let st;
  try { st = fs.statSync(projectDir); } catch { st = null; }
  if (!st || !st.isDirectory()) throw httpError(404, "project folder not found");

  const scan = scanProjectTree(projectDir);
  const detected = detectProjectProfile(projectDir, scan);
  const sourceFiles = scan.files.filter((f) => SOURCE_EXTS.has(extOf(f)));
  const assetFiles = scan.files.filter(isAssetFile);
  const testSuites = scan.files.filter((f) => TEST_FILE_RE.test(f));

  const inventory = {
    totalFiles: scan.files.length,
    sourceFiles,
    sourceCount: sourceFiles.length,
    assetFiles,
    assetCount: assetFiles.length,
    assetsByKind: {
      images: assetFiles.filter((f) => IMAGE_EXTS.has(extOf(f))).length,
      models: assetFiles.filter((f) => MODEL_EXTS.has(extOf(f))).length,
      audio: assetFiles.filter((f) => AUDIO_EXTS.has(extOf(f))).length,
    },
    testSuites,
    testCount: testSuites.length,
    truncated: scan.truncated,
  };

  const proofScene = proofSceneFor(projectDir, detected);
  let proposedContract = buildProposedContract({ detected, sourceFiles, assetFiles, projectDir, files: scan.files, proofScene });
  if (typeof askModel === "function") {
    try {
      const refined = await askModel({ projectId, detected, inventory: { totalFiles: inventory.totalFiles, sourceCount: inventory.sourceCount, assetCount: inventory.assetCount, testCount: inventory.testCount }, proposedContract });
      if (isObj(refined)) {
        const candidate = canonicalContract(refined);
        if (validateContract(candidate).ok) proposedContract = candidate;
      }
    } catch {
      // Optional model refinement failure falls back cleanly to deterministic proposal.
    }
  }

  const validation = validateContract(proposedContract);
  if (!validation.ok)
    throw httpError(500, `Proposed production contract failed validation: ${validation.errors.slice(0, 4).join("; ")}`, { errors: validation.errors });

  const detectorResult = runDetectors({
    contract: proposedContract,
    root: projectDir,
    files: scan.files,
    grants: blueprintGrantsOf(proposedContract),
  });
  const obligationAudit = auditObligations({ contract: proposedContract, root: projectDir });

  const baselineDebt = {
    schemaVersion: METHODS_SCHEMA_VERSION,
    capturedAt: new Date().toISOString(),
    projectId: projectId || null,
    totalHits: detectorResult.hits.length,
    blockingHits: detectorResult.blocks.length,
    flaggedHits: detectorResult.flags.length,
    waivedHits: detectorResult.waived.length,
    missingObligations: obligationAudit.filter((o) => o.required && o.state !== "final").length,
    items: detectorResult.hits.map((h) => ({
      key: h.key,
      ruleId: h.ruleId,
      pillarId: h.pillarId || null,
      detector: h.detector,
      tier: h.tier,
      file: h.file,
      line: h.line ?? null,
      detail: h.detail,
      fileHash: safeSha256File(projectDir, h.file),
      inherited: true,
    })),
    waived: detectorResult.waived.map((w) => ({
      key: w.key,
      ruleId: w.ruleId,
      file: w.file,
      line: w.line ?? null,
      predicateId: w.predicateId,
    })),
    obligations: obligationAudit,
  };

  const preservationPlan = buildPreservationPlan({ sourceFiles, testSuites, assetFiles });
  const probedToolchain = toolchain || probeToolchain({ cwd: projectDir });
  const { contract: activeContract = null, ...existing } = readExistingContract(db, projectId) || {};
  const existingContract = existing.revision ? existing : null;
  const repair = existing.status === "approved" ? repairFor({ contract: activeContract, detected, projectDir, files: scan.files, allImages: assetFiles.filter((f) => IMAGE_EXTS.has(extOf(f))), proofScene }) : null;
  const riskLevel = baselineDebt.blockingHits > 10 ? "high" : baselineDebt.blockingHits > 0 || baselineDebt.missingObligations > 0 ? "medium" : "low";
  const effortSummary = {
    estimatedWave0Launches: Math.min(12, Math.max(2, proposedContract.pillars.length * 4)),
    pillarCount: proposedContract.pillars.length,
    ruleCount: proposedContract.rules.length,
    baselineDebtCount: baselineDebt.totalHits,
    missingObligationCount: baselineDebt.missingObligations,
    preservedSystemsCount: preservationPlan.preservedSystems.length,
    filesToWrite: preservationPlan.filesToCreate,
    riskLevel,
    summary: `Found ${inventory.sourceCount} source file(s), ${inventory.assetCount} asset(s), ${inventory.testCount} test file(s), and ${baselineDebt.totalHits} inherited debt finding(s). Zero files or database rows were modified.`,
  };

  return {
    ok: true,
    readOnly: true,
    projectId: projectId || null,
    projectDir,
    detected,
    inventory,
    proposedContract,
    validation,
    contractHash: hashContract(proposedContract),
    baselineDebt,
    preservationPlan,
    effortSummary,
    toolchain: probedToolchain,
    existingContract,
    repair,
    proofScene: proofScene && { ok: proofScene.ok, scene: proofScene.scene, source: proofScene.source, mainScene: proofScene.mainScene, detail: proofScene.detail },
  };
}

// ==== Apply — backup first, then the database, then the files ====
/** Create a non-destructive pre-upgrade checkpoint backup (git tree if git repo, else safe in-memory/manifest snapshot). */
async function defaultCreateCheckpoint({ projectDir, projectId }) {
  const snap = await snapshotTree(projectDir);
  if (snap.ok) {
    return {
      ok: true,
      kind: "git_tree",
      checkpointId: `upg_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`,
      tree: snap.tree,
      root: snap.root,
      projectId: projectId || null,
      createdAt: Date.now(),
    };
  }
  if (snap.noGit) {
    const existing = {};
    for (const rel of [EXPORT_FILES.methods, EXPORT_FILES.assets, EXPORT_FILES.readme, BASELINE_FILE]) {
      const abs = path.join(projectDir, rel);
      try {
        if (fs.lstatSync(abs).isFile()) existing[rel] = fs.readFileSync(abs, "utf8");
      } catch { /* absent before upgrade */ }
    }
    return {
      ok: true,
      kind: "pre_upgrade_manifest",
      checkpointId: `upg_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`,
      existingExportsCount: Object.keys(existing).length,
      existingExportsHashes: Object.fromEntries(Object.entries(existing).map(([k, v]) => [k, crypto.createHash("sha256").update(v, "utf8").digest("hex")])),
      projectId: projectId || null,
      createdAt: Date.now(),
    };
  }
  return { ok: false, error: snap.error || "failed to create pre-upgrade checkpoint" };
}

/** Persist the approved contract revision and locked Wave 0 gate in SQLite regardless of which db handle was supplied. */
function persistApprovedContract({ db, projectId, projectDir, proposedContract, approvedBy }) {
  if (!db) throw httpError(409, "SQLite database handle is required to save the authoritative production contract.");
  if (!projectId) throw httpError(400, "projectId is required");

  // Case 1: StateStore instance (preferred path — shares productionGateOf(store))
  if (db.methodStore && typeof db.getProject === "function" && db.getProject(projectId)) {
    const gate = productionGateOf(db);
    const draft = gate.saveDraft({
      projectId,
      contract: proposedContract,
      inputs: { source: "methods_upgrade", approvedBy, upgradedAt: Date.now() },
    });
    const rev = gate.approve({
      projectId,
      revision: draft.revision,
      contractHash: draft.contractHash,
      approvedBy,
      userInitiated: true,
    });
    return { rev, exportsWritten: true };
  }

  // Case 2: methodStore instance or raw node:sqlite DatabaseSync handle
  const ms = typeof db.addRevision === "function" ? db : typeof db.prepare === "function" ? createMethodStore(db) : null;
  if (!ms)
    throw httpError(409, "Unsupported database handle: expected StateStore, methodStore, or SQLite DatabaseSync.");

  const rev = ms.transaction(() => {
    const revision = ms.nextRevision(projectId);
    const full = canonicalContract(proposedContract, { revision });
    const v = validateContract(full);
    if (!v.ok)
      throw httpError(400, `The production contract is not valid: ${v.errors.slice(0, 5).join("; ")}`, { errors: v.errors });
    const rejected = full.pillars.filter((p) => p.methodId && arr(ms.getGate(projectId, p.id)?.details?.rejectedMethods).includes(p.methodId)).map((p) => p.methodId);
    if (rejected.length) throw httpError(409, `These methods were already rejected here: ${rejected.join(", ")}`, { errors: rejected });
    const contractHash = hashContract(full);
    ms.addRevision({
      projectId,
      revision,
      status: "draft",
      inputHash: hashInputs({ source: "methods_upgrade", approvedBy }),
      contractHash,
      contractJson: serializeContract(full),
    });
    ms.approveRevision(projectId, revision, approvedBy);
    for (const p of full.pillars) {
      const prev = ms.getGate(projectId, p.id);
      ms.setGate({
        projectId,
        pillarId: p.id,
        revision,
        state: "locked",
        details: { rejectedMethods: arr(prev?.details?.rejectedMethods) },
      });
    }
    ms.dropGatesExcept(projectId, full.pillars.map((p) => p.id));
    for (const r of full.rules) {
      for (const x of arr(r.exceptions)) {
        const named = isObj(x.scope) && !x.scope.kind;
        if (named && x.grantedBy === "blueprint_approval") {
          ms.addGrant({
            projectId,
            revision,
            ruleId: r.id,
            exceptionId: x.id,
            predicateId: x.predicateId,
            grantedBy: x.grantedBy,
            scope: x.scope,
            expiresOn: [].concat(x.expires),
            ceiling: x.ceiling,
            recordedAs: x.recordedAs,
            reason: "approved with the contract upgrade",
          });
        }
      }
    }
    return ms.getRevision(projectId, revision);
  });

  writeExports(projectDir, rev.contract);
  return { rev, exportsWritten: true };
}

/** Write docs/production/baseline.json atomically and verify containment inside projectDir. */
function writeBaselineFile(projectDir, baselinePayload) {
  const dir = path.join(projectDir, EXPORT_DIR);
  fs.mkdirSync(dir, { recursive: true });
  const back = path.relative(fs.realpathSync.native(projectDir), fs.realpathSync.native(dir));
  if (back.startsWith("..") || path.isAbsolute(back))
    throw httpError(400, `${EXPORT_DIR} leads out of the project folder`);
  const abs = path.join(projectDir, BASELINE_FILE);
  const tmp = `${abs}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, prettyJson(baselinePayload), "utf8");
  fs.renameSync(tmp, abs);
  return BASELINE_FILE;
}

/**
 * Non-Destructive Checkpointed Upgrade.
 * Refuses unless approvedBy === "user_click". Creates a checkpoint backup FIRST, saves the authoritative revision
 * + locked Wave 0 gate in SQLite, and writes docs/production/methods.json, assets.json, PRODUCTION_METHODS.md,
 * and baseline.json.
 */
export async function applyMethodUpgrade({
  projectDir,
  projectId,
  db,
  proposedContract,
  baselineDebt = null,
  approvedBy = null,
  createCheckpoint = null,
} = {}) {
  if (approvedBy !== "user_click") {
    throw httpError(403, "Only an explicit user click (approvedBy: 'user_click') can apply a production methods upgrade.");
  }
  if (typeof projectDir !== "string" || !projectDir.trim() || !fs.existsSync(projectDir)) {
    throw httpError(404, "project folder not found");
  }
  if (!isObj(proposedContract)) {
    throw httpError(400, "proposedContract is required");
  }
  const preview = canonicalContract(proposedContract);
  const v = validateContract(preview);
  if (!v.ok) {
    throw httpError(400, `The production contract is not valid: ${v.errors.slice(0, 5).join("; ")}`, { errors: v.errors });
  }

  // Step 1: Create non-destructive checkpoint backup BEFORE writing any DB row or file.
  const checkpointFn = typeof createCheckpoint === "function" ? createCheckpoint : defaultCreateCheckpoint;
  const checkpoint = await checkpointFn({ projectDir, projectId, reason: "production_methods_upgrade" });
  if (!checkpoint || checkpoint.ok === false) {
    throw httpError(409, `Upgrade aborted: checkpoint backup failed (${checkpoint?.error || "unknown error"}).`);
  }

  // Step 2: Persist authoritative revision + locked Wave 0 gate in SQLite + write methods.json, assets.json, PRODUCTION_METHODS.md.
  const { rev } = persistApprovedContract({
    db,
    projectId,
    projectDir,
    proposedContract: preview,
    approvedBy,
  });

  // Ensure exports exist on disk even if store project path differed from projectDir.
  if (checkExportDrift(projectDir, rev).reason === "policy_export_missing") {
    writeExports(projectDir, rev.contract);
  }

  // Step 3: Write baseline.json so inherited debt is tracked separately from new regressions.
  const baselinePayload = {
    schemaVersion: METHODS_SCHEMA_VERSION,
    revision: rev.revision,
    contractHash: rev.contractHash,
    projectId,
    capturedAt: baselineDebt?.capturedAt || new Date().toISOString(),
    totalHits: arr(baselineDebt?.items).length,
    blockingHits: arr(baselineDebt?.items).filter((i) => i.tier === "block").length,
    flaggedHits: arr(baselineDebt?.items).filter((i) => i.tier === "flag").length,
    missingObligations: arr(baselineDebt?.obligations).filter((o) => o.required !== false && o.state !== "final").length,
    items: arr(baselineDebt?.items),
    obligations: arr(baselineDebt?.obligations),
  };
  writeBaselineFile(projectDir, baselinePayload);

  const driftCheck = checkExportDrift(projectDir, rev);
  if (!driftCheck.ok) {
    throw httpError(500, `Export hash verification failed after upgrade (${driftCheck.reason || "drift"}).`);
  }

  return {
    ok: true,
    projectId,
    revision: rev.revision,
    contractHash: rev.contractHash,
    checkpoint,
    gateState: "locked",
    filesWritten: [EXPORT_FILES.methods, EXPORT_FILES.assets, EXPORT_FILES.readme, BASELINE_FILE],
    driftCheck,
    baselineDebt: baselinePayload,
  };
}

// ==== Routes — audit and upgrade ====
/** Read a bounded JSON request body when deps.readBody is not supplied. */
function defaultReadBody(req, maxBytes = MAX_UPGRADE_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > maxBytes) {
        req.destroy();
        reject(httpError(413, "request body too large"));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try { resolve(JSON.parse(raw)); } catch { reject(httpError(400, "invalid JSON body")); }
    });
    req.on("error", reject);
  });
}

function defaultSend(res, status, payload) {
  const data = JSON.stringify(payload);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(data) });
  res.end(data);
}

/**
 * Self-contained route helper exposing:
 *   POST /api/projects/:id/methods/audit   (strictly read-only)
 *   POST /api/projects/:id/methods/upgrade (explicit user-confirmed apply)
 *
 * Works with Express-like route registries (`routes.post(...)`), route arrays, or direct delegation from `v2_routes.mjs`.
 */
export function registerMethodsUpgradeRoutes(routes, deps = {}) {
  const {
    store = null,
    db = null,
    readBody = defaultReadBody,
    send = defaultSend,
    toolchain = null,
    askModel = null,
    createCheckpoint = null,
    onUpgraded = null,
  } = deps;

  const resolveProject = (projectId) => {
    const p = store?.getProject?.(projectId) || null;
    if (!p) throw httpError(404, "unknown project");
    return p;
  };

  async function handleAudit(req, res, projectId) {
    const project = resolveProject(projectId);
    await readBody(req, 64 * 1024);
    const result = await auditProjectMethods({
      projectDir: project.path,
      projectId: project.id,
      db: db || store,
      toolchain,
      askModel,
    });
    send(res, 200, result);
    return true;
  }

  async function handleUpgrade(req, res, projectId) {
    const project = resolveProject(projectId);
    const body = await readBody(req, MAX_UPGRADE_BODY_BYTES);
    if (body?.approvedBy !== "user_click")
      throw httpError(403, "Only an explicit user click (approvedBy: 'user_click') can apply a production methods upgrade.");
    const result = await applyMethodUpgrade({
      projectDir: project.path,
      projectId: project.id,
      db: db || store,
      proposedContract: body?.proposedContract,
      baselineDebt: body?.baselineDebt || null,
      approvedBy: body?.approvedBy,
      createCheckpoint,
    });
    try { onUpgraded?.(project.id); } catch { /* the upgrade is done; an open window reads it again later */ }
    send(res, 200, result);
    return true;
  }

  async function handle(req, res, url) {
    if (req.method !== "POST") return false;
    const pathname = typeof url === "string" ? url : url?.pathname || "";
    const m = METHODS_UPGRADE_PATH.exec(pathname);
    if (!m) return false;
    try {
      const [, projectId, action] = m;
      return action === "audit" ? await handleAudit(req, res, projectId) : await handleUpgrade(req, res, projectId);
    } catch (e) {
      const status = [400, 401, 403, 404, 409, 413, 415].includes(e?.status) ? e.status : 500;
      if (!res.headersSent)
        send(res, status, { error: String(e?.message || e).split("\n")[0].slice(0, 500), ...(e?.errors ? { errors: e.errors } : {}) });
      return true;
    }
  }

  if (routes && typeof routes.post === "function") {
    routes.post("/api/projects/:id/methods/audit", (req, res) => handleAudit(req, res, req.params?.id));
    routes.post("/api/projects/:id/methods/upgrade", (req, res) => handleUpgrade(req, res, req.params?.id));
  } else if (Array.isArray(routes)) {
    routes.push({ method: "POST", pattern: METHODS_UPGRADE_PATH, handle });
  } else if (typeof routes === "function") {
    routes({ method: "POST", pattern: METHODS_UPGRADE_PATH, handle });
  }

  return { path: METHODS_UPGRADE_PATH, handle };
}
