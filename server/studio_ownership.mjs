// v2.6.0 Studio: the ONE deterministic resolver for "which department owns this file". Setup, routing, planning and
// write audits all call this module, so they can never disagree.
//
// Rules:
//  - Departments own literal repo-relative folder prefixes only (no globs). A trailing `/**` is accepted and stripped.
//  - Queen-only `sharedPaths` are checked first and always win, even over a deeper department folder.
//  - Otherwise the deepest whole-segment prefix wins; `world` never matches `worldgen/x`.
//  - The same folder on two active departments is a validation error, never a list-order tie-break.
//  - Everything else belongs to the Queen ("unowned").
// Node built-ins only; read-only (the scanner never writes and never follows links).
import fs from "node:fs";
import path from "node:path";
import { APP_HINTS, GAME_HINTS, hintRank } from "./studio_folder_hints.mjs";

export const MAX_OWNED_PATHS_PER_DEPT = 64;
export const MAX_REPO_SUGGESTIONS = 12;
const MAX_PATH_CHARS = 400;

/** Windows compares paths case-insensitively; every function takes `{ caseInsensitive }` to override this. */
export const defaultCaseInsensitive = () => process.platform === "win32";
const foldOf = (opts) => {
  const ci = opts?.caseInsensitive ?? defaultCaseInsensitive();
  return (p) => (ci ? p.toLowerCase() : p);
};

const fail = (error, message) => ({ ok: false, path: null, error, message });

/** Checks shared by folder prefixes and file paths. Returns { ok, path } with forward slashes, or { ok: false, error, message }. */
function normalizeRel(input) {
  if (typeof input !== "string") return fail("not_a_string", "A path must be text.");
  if (/[\u0000-\u001f\u007f]/.test(input)) return fail("control_characters", "A path cannot contain control characters.");
  let s = input.trim().normalize("NFC").replace(/\\/g, "/");
  if (!s) return fail("empty", "Enter a folder inside the project.");
  if (s.length > MAX_PATH_CHARS) return fail("too_long", `A path can be at most ${MAX_PATH_CHARS} characters.`);
  if (/^[a-z]:/i.test(s)) return fail("absolute_path", `"${input}" starts with a drive letter; use a path inside the project.`);
  if (s.startsWith("/")) return fail("absolute_path", `"${input}" is an absolute or network path; use a path inside the project.`);
  if (s.includes(":")) return fail("colon", `"${input}" contains ":", which is not allowed.`);
  while (s.startsWith("./")) s = s.slice(2);
  s = s.replace(/\/+$/, "");
  if (!s || s === ".") return fail("empty", "A department cannot own the whole project; pick a folder inside it.");
  const segs = s.split("/");
  if (segs.includes("..")) return fail("parent_traversal", `"${input}" contains "..", which is not allowed.`);
  if (segs.some((x) => !x || x === ".")) return fail("bad_segment", `"${input}" has an empty or "." folder name in it.`);
  return { ok: true, path: segs.join("/") };
}

/**
 * Normalize one owned folder prefix. Returns { ok: true, path } or { ok: false, path: null, error, message }.
 * Accepts backslashes, a leading "./", trailing slashes and one trailing "/**"; every other wildcard is rejected.
 */
export function normalizeDeptPath(input) {
  const raw = typeof input === "string" ? input.trim().replace(/\\/g, "/").replace(/\/\*\*\/?$/, "/") : input;
  if (typeof raw === "string" && /[*?]/.test(raw)) return fail("wildcard", `"${input}" contains a wildcard; pick a folder instead.`);
  const r = normalizeRel(typeof input === "string" && /[\u0000-\u001f\u007f]/.test(input) ? input : raw);
  if (!r.ok) return r;
  // Windows silently drops trailing dots / spaces, so "Config." would be a second name for "Config".
  if (r.path.split("/").some((s) => /[. ]$/.test(s) || /^ /.test(s))) return fail("bad_segment", `"${input}" has a folder name that starts or ends with a space or ends with a dot.`);
  return r;
}

const isArchived = (d) => Boolean(d?.archived || d?.archivedAt || d?.archived_at);
const activeDepts = (list) => (Array.isArray(list) ? list : []).filter((d) => d && !isArchived(d));
const isInside = (child, parent) => child === parent || child.startsWith(`${parent}/`);

/** A shared entry such as ".uproject" (a dot + letters, no folder) also protects every file with that extension. */
const EXTENSION_TOKENS = new Set([".uproject", ".uplugin", ".sln"]);

/** Lookup tables built once per call: folded path -> [dept ids], folded shared prefixes, shared extensions. */
function buildIndex({ departments, sharedPaths } = {}, opts) {
  const fold = foldOf(opts);
  const owned = new Map();
  for (const d of activeDepts(departments)) {
    for (const p of Array.isArray(d.owns) ? d.owns : []) {
      const n = normalizeDeptPath(p);
      if (!n.ok) continue;
      const k = fold(n.path);
      const e = owned.get(k) || { path: n.path, deptIds: [] };
      if (!e.deptIds.includes(d.id)) e.deptIds.push(d.id);
      owned.set(k, e);
    }
  }
  const shared = new Map();
  const extensions = [];
  for (const p of Array.isArray(sharedPaths) ? sharedPaths : []) {
    const n = normalizeDeptPath(p);
    if (!n.ok) continue;
    shared.set(fold(n.path), n.path);
    if (EXTENSION_TOKENS.has(n.path.toLowerCase())) extensions.push(n.path.toLowerCase());
  }
  return { fold, owned, shared, extensions };
}

const queen = (reason, extra = {}) => ({ owner: "queen", deptId: null, reason, ...extra });

function resolveWithIndex(filePath, ix) {
  const n = normalizeRel(filePath);
  if (!n.ok) return queen("invalid_path", { error: n.error });
  const segs = ix.fold(n.path).split("/");
  for (let i = 1; i <= segs.length; i++) {
    const hit = ix.shared.get(segs.slice(0, i).join("/"));
    if (hit !== undefined) return queen("shared", { matchedPath: hit });
  }
  const lower = n.path.toLowerCase();
  const ext = ix.extensions.find((e) => lower.endsWith(e));
  if (ext) return queen("shared", { matchedPath: ext });
  for (let i = segs.length; i >= 1; i--) {
    const hit = ix.owned.get(segs.slice(0, i).join("/"));
    if (!hit) continue;
    if (hit.deptIds.length > 1) return queen("conflict", { matchedPath: hit.path, conflicts: [...hit.deptIds] });
    return { owner: hit.deptIds[0], deptId: hit.deptIds[0], reason: "owned", matchedPath: hit.path };
  }
  return queen("unowned");
}

/**
 * Owner of one file: { owner: "queen" | <dept id>, deptId, reason, matchedPath? }.
 * reason: "shared" | "owned" | "unowned" | "conflict" (two departments list the same folder) | "invalid_path".
 */
export function resolveOwner(filePath, config = {}, opts = {}) {
  return resolveWithIndex(filePath, buildIndex(config, opts));
}

/**
 * Validate a whole ownership setup. Returns { ok, errors, departments, sharedPaths } where departments / sharedPaths
 * carry normalized paths. Error codes: invalid_path, too_many_paths, inside_shared, duplicate_path. Archived
 * departments are normalized but never conflict. Nothing is ever truncated.
 */
export function validateOwnership({ departments = [], sharedPaths = [] } = {}, opts = {}) {
  const fold = foldOf(opts);
  const errors = [];
  const cleanList = (list, deptId) => {
    const out = new Map();
    for (const p of Array.isArray(list) ? list : []) {
      const n = normalizeDeptPath(p);
      if (!n.ok) { errors.push({ code: "invalid_path", deptId, path: String(p), detail: n.error, message: n.message }); continue; }
      if (!out.has(fold(n.path))) out.set(fold(n.path), n.path);
    }
    return out;
  };
  const shared = cleanList(sharedPaths, null);
  const seen = new Map();
  const cleanDepts = [];
  for (const d of Array.isArray(departments) ? departments : []) {
    const owns = cleanList(d?.owns, d?.id ?? null);
    cleanDepts.push({ ...d, owns: [...owns.values()] });
    if (owns.size > MAX_OWNED_PATHS_PER_DEPT) {
      errors.push({ code: "too_many_paths", deptId: d.id, path: null, count: owns.size, message: `"${d.name || d.id}" lists ${owns.size} folders; the limit is ${MAX_OWNED_PATHS_PER_DEPT}. Use a parent folder or split the department.` });
    }
    if (isArchived(d)) continue;
    for (const [k, p] of owns) {
      for (const [sk, sp] of shared) {
        if (isInside(k, sk)) errors.push({ code: "inside_shared", deptId: d.id, path: p, conflictsWith: sp, message: `"${p}" is inside the Queen-only path "${sp}".` });
      }
      const other = seen.get(k);
      if (other) errors.push({ code: "duplicate_path", deptId: d.id, path: p, conflictsWith: other.id, message: `"${p}" already belongs to "${other.name || other.id}".` });
      else seen.set(k, d);
    }
  }
  return { ok: errors.length === 0, errors, departments: cleanDepts, sharedPaths: [...shared.values()] };
}

/** True when any folder of `a` equals, contains or sits inside any folder of `b`. Each side is a department or a path list. */
export function departmentsOverlap(a, b, opts = {}) {
  const fold = foldOf(opts);
  const keys = (x) => (Array.isArray(x) ? x : x?.owns || []).map(normalizeDeptPath).filter((n) => n.ok).map((n) => fold(n.path));
  const right = keys(b);
  return keys(a).some((p) => right.some((q) => isInside(p, q) || isInside(q, p)));
}

/** Every path one changed-file record touches (a rename touches both its old and new path). */
function pathsOfChange(c) {
  if (typeof c === "string") return [c];
  return [...new Set([c?.relPath, c?.path, c?.file, c?.oldPath, c?.from, c?.to].filter((x) => typeof x === "string" && x))];
}

/**
 * Audit what a department really changed against the effective owner of each file, so a parent editing inside a child
 * department's folder is a violation. Returns { ok, allowed: [path], violations: [{ path, owner, deptId, reason }] }.
 */
export function effectiveAuditChanges(changedFiles, deptId, config = {}, opts = {}) {
  const ix = buildIndex(config, opts);
  const allowed = [];
  const violations = [];
  for (const c of Array.isArray(changedFiles) ? changedFiles : []) {
    const paths = pathsOfChange(c);
    if (!paths.length) violations.push({ path: null, ...queen("invalid_path") });
    for (const p of paths) {
      const r = resolveWithIndex(p, ix);
      if (deptId != null && r.deptId === deptId) allowed.push(p); else violations.push({ path: p, ...r });
    }
  }
  return { ok: violations.length === 0, allowed, violations };
}

// ------------------------------------------------------------------------------------------------ repo scanner
/** Folders the setup scanner never enters (lowercase). */
export const SCAN_SKIP_DIRS = Object.freeze([".git", "node_modules", "binaries", "intermediate", "deriveddatacache", "saved", "target", "dist"]);
const SKIP = new Set(SCAN_SKIP_DIRS);
/** Folders that only group real source folders, so the scanner suggests their children instead (max depth 3). */
const CONTAINERS = new Set(["source", "src", "plugins", "packages", "apps", "crates", "modules", "libs", "lib", "services", "features"]);
/** Unreal's per-module layout folders: never useful as a department folder by themselves. */
const LAYOUT_DIRS = new Set(["public", "private", "classes"]);
const SOURCE_EXT = new Set(["c", "cc", "cpp", "cxx", "h", "hh", "hpp", "inl", "cs", "usf", "ush", "rs", "js", "mjs", "cjs", "jsx", "ts", "tsx", "vue", "svelte", "css", "scss", "less", "html", "py", "go", "java", "kt", "swift", "rb", "php", "lua", "gd", "sql", "prisma", "graphql", "sh", "ps1", "tf", "yml", "yaml"]);
/** Extra grouping folders of a project that has no code files yet, and the ones that hold art or sound instead of code. */
const ASSET_GROUPS = new Set(["assets", "art_source", "audio_source"]);
const SCAFFOLD_GROUPS = new Set([...CONTAINERS, ...ASSET_GROUPS, "game", "scripts"]);
const SCAN_MAX_ENTRIES = 60_000;
const SCAN_MAX_LEFTOVERS = 50;
const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const titleOf = (p) => p.split("/").pop().replace(/([a-z\d])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").trim().replace(/^\w/, (c) => c.toUpperCase());

/** The first hint key whose words match the folder, or null. */
const hintKey = (p, hints) => Object.keys(hints).find((k) => hintRank(p, hints[k]) >= 0) || null;

/**
 * v2.9.0: which game engine a project uses, read from its own project files (the folder itself, then one level down).
 * -> { engine: "unreal" | "unity" | "godot" | "generic", root: "" | "<folder>" }
 */
export function detectGameEngine(projectPath) {
  const at = (rel) => {
    let ents; try { ents = fs.readdirSync(path.join(projectPath, rel), { withFileTypes: true }); } catch { return { engine: null, dirs: [] }; }
    const has = (test) => ents.some(test);
    const engine = has((e) => e.isFile() && /\.uproject$/i.test(e.name)) ? "unreal"
      : has((e) => e.isFile() && e.name.toLowerCase() === "project.godot") ? "godot"
        : has((e) => e.isDirectory() && e.name === "ProjectSettings") && has((e) => e.isDirectory() && e.name === "Assets") ? "unity" : null;
    return { engine, dirs: ents.filter((e) => e.isDirectory() && !e.isSymbolicLink() && !e.name.startsWith(".") && !SKIP.has(e.name.toLowerCase())).map((e) => e.name).sort(byName).slice(0, 200) };
  };
  const top = at("");
  if (top.engine) return { engine: top.engine, root: "" };
  for (const d of top.dirs) { const e = at(d).engine; if (e) return { engine: e, root: d }; }
  return { engine: "generic", root: "" };
}

/**
 * v2.7.1: folder suggestions for a project without any code file (only empty folders, .gitkeep, documents). Grouping
 * folders open to their children (depth 3). When more than 12 folders are left, the best-named folder of each department
 * comes first, code before art and sound, then the shallowest.
 */
function scaffoldSuggestions(projectPath, maxEntries) {
  let seen = 0; let truncated = false;
  const found = [];
  const foldersIn = (abs) => {
    let ents; try { ents = fs.readdirSync(abs, { withFileTypes: true }); } catch { return []; }
    const names = [];
    for (const e of ents.sort((a, b) => byName(a.name, b.name))) {
      if (++seen > maxEntries) { truncated = true; break; }
      if (e.isDirectory() && !e.isSymbolicLink() && !e.name.startsWith(".") && !SKIP.has(e.name.toLowerCase())) names.push(e.name);
    }
    return names;
  };
  const visit = (rel, depth, parentName) => {
    const name = rel.split("/").pop().toLowerCase();
    const mayOpen = depth < 3 && (SCAFFOLD_GROUPS.has(name) || parentName === "source");
    const kids = mayOpen ? foldersIn(path.join(projectPath, rel)).filter((n) => !LAYOUT_DIRS.has(n.toLowerCase())) : [];
    if (kids.length > (SCAFFOLD_GROUPS.has(name) ? 0 : 1)) for (const k of kids) visit(`${rel}/${k}`, depth + 1, name);
    else if (normalizeDeptPath(rel).ok) found.push({ path: rel, depth, asset: ASSET_GROUPS.has(name) || ASSET_GROUPS.has(parentName) });
  };
  for (const n of foldersIn(projectPath)) visit(n, 1, "");

  // "core" or "data" only name a department in an app, "levels" only in a game: rank by the kind that fits more folders
  const fits = (hints) => found.filter((c) => hintKey(c.path, hints)).length;
  const hints = fits(APP_HINTS) > fits(GAME_HINTS) ? APP_HINTS : GAME_HINTS;
  const ranked = found.map((c) => { const key = hintKey(c.path, hints); return { ...c, key, rank: key ? hintRank(c.path, hints[key]) : 0, tier: key ? Number(c.asset) : 2, nth: 0 }; })
    .sort((a, b) => a.tier - b.tier || a.rank - b.rank || a.depth - b.depth || byName(a.path, b.path));
  const used = new Map();
  for (const c of ranked) if (c.key) { c.nth = used.get(c.key) || 0; used.set(c.key, c.nth + 1); }
  const suggestions = ranked.sort((a, b) => a.tier - b.tier || a.nth - b.nth || a.depth - b.depth || byName(a.path, b.path))
    .slice(0, MAX_REPO_SUGGESTIONS)
    .sort((a, b) => byName(a.path, b.path))
    .map((c) => ({ path: c.path, name: titleOf(c.path), files: 0, scaffold: true }));
  return { suggestions, truncated };
}

/**
 * Fast read-only look at a project folder for the Studio setup screen. Same tree in, same answer out.
 * Returns { ok, kind, manifests, suggestions: [{ path, name, files }], coveragePct, sourceFiles, leftovers, truncated }:
 * at most 12 non-overlapping folders, the share of source files they cover, and what stays with the Queen.
 * `scaffoldOnly` is true when there is no code file yet; the suggestions are then plain folders ({ files: 0, scaffold: true }).
 */
export function scanRepoForSuggestions(projectPath, { maxEntries = SCAN_MAX_ENTRIES } = {}) {
  const empty = { ok: false, kind: "unknown", manifests: [], suggestions: [], coveragePct: 0, sourceFiles: 0, scaffoldOnly: false, leftovers: [], truncated: false };
  let rootStat = null;
  try { rootStat = fs.statSync(projectPath); } catch { /* reported below */ }
  if (!rootStat?.isDirectory()) return { ...empty, error: "project_not_found" };

  const manifests = [];
  let seen = 0;
  let truncated = false;
  /** Node: { rel, own: source files directly inside, total: with subfolders, dirs: [Node] } */
  const walk = (abs, rel, depth) => {
    const node = { rel, own: 0, total: 0, dirs: [], ownFiles: [] };
    let ents;
    try { ents = fs.readdirSync(abs, { withFileTypes: true }); } catch { return node; }
    ents.sort((a, b) => byName(a.name, b.name));
    for (const e of ents) {
      if (++seen > maxEntries) { truncated = true; break; }
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        if (SKIP.has(e.name.toLowerCase())) continue;
        const child = walk(path.join(abs, e.name), r, depth + 1);
        if (child.total) { node.dirs.push(child); node.total += child.total; }
      } else if (e.isFile()) {
        if (depth <= 2 && (/\.(?:uproject|uplugin)$/i.test(e.name) || e.name === "package.json" || e.name === "Cargo.toml")) manifests.push(r);
        if (SOURCE_EXT.has(path.extname(e.name).slice(1).toLowerCase())) { node.own++; node.total++; node.ownFiles.push(r); }
      }
    }
    return node;
  };
  const root = walk(projectPath, "", 0);
  const has = (re) => manifests.some((m) => re.test(m));
  const kind = has(/\.uproject$/i) ? "unreal" : has(/(?:^|\/)Cargo\.toml$/) && has(/(?:^|\/)package\.json$/) ? "desktop" : has(/(?:^|\/)Cargo\.toml$/) ? "rust" : has(/(?:^|\/)package\.json$/) ? "node" : "unknown";
  if (!root.total) {
    const s = scaffoldSuggestions(projectPath, maxEntries);
    return { ok: true, kind, manifests, suggestions: s.suggestions, coveragePct: 0, sourceFiles: 0, scaffoldOnly: true, leftovers: [], leftoverCount: 0, truncated: truncated || s.truncated };
  }

  const candidates = [];
  const visit = (node, depth, parentName) => {
    const name = node.rel.split("/").pop().toLowerCase();
    const useful = node.dirs.filter((d) => !LAYOUT_DIRS.has(d.rel.split("/").pop().toLowerCase()));
    // Source/<Module> opens one level further, so real feature folders (Source/Game/Combat) are suggested.
    const expand = depth < 3 && useful.length > 0 && (CONTAINERS.has(name) || (parentName === "source" && useful.length > 1));
    if (expand) for (const d of useful) visit(d, depth + 1, name);
    else candidates.push({ path: node.rel, name: titleOf(node.rel), files: node.total });
  };
  for (const d of root.dirs) visit(d, 1, "");
  const suggestions = candidates
    .filter((c) => normalizeDeptPath(c.path).ok && !c.path.startsWith("."))
    .sort((a, b) => b.files - a.files || byName(a.path, b.path))
    .slice(0, MAX_REPO_SUGGESTIONS);

  const covered = suggestions.reduce((n, s) => n + s.files, 0);
  const taken = new Set(suggestions.map((s) => s.path));
  const leftovers = [];
  const collect = (node) => {
    if (taken.has(node.rel)) return;
    const holds = [...taken].some((t) => t.startsWith(`${node.rel}/`));
    if (node.rel && !holds) { leftovers.push(node.rel); return; }
    leftovers.push(...node.ownFiles);
    for (const d of node.dirs) collect(d);
  };
  collect(root);

  return {
    ok: true, kind, manifests, suggestions,
    coveragePct: Math.round((covered / root.total) * 100),
    sourceFiles: root.total,
    scaffoldOnly: false,
    leftovers: leftovers.sort(byName).slice(0, SCAN_MAX_LEFTOVERS),
    leftoverCount: leftovers.length,
    truncated,
  };
}
