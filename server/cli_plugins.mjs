// v2.5.0 (PLG-01 / PLG-02): the SOLE spawner of native CLI plugin commands (`claude plugin …`, `agy plugin …`,
// `codex plugin …`) and the unified plugin catalog engine behind Settings › Extensions & Plugins.
//
// - Every command goes through `execHiddenAsync` (BG-01..BG-03): fixed argv arrays, never a shell, bounded `timeout`
//   and `maxBuffer`; output is untrusted data (UTF-8 BOM stripped before `JSON.parse`, every field re-validated).
// - Discovery is strictly dormant: nothing probes at startup and `GET /api/extensions` never calls in here. Probes run
//   only from the `/api/cli-plugins/*` routes (panel open / explicit Refresh), single-flight per CLI, keep the last
//   known-good snapshot on failure / timeout and are skipped while a mutation / update holds that CLI (`cliLock`).
// - Mutations are two-step: `planMutation()` validates the target SERVER-SIDE (a Browse install sends only
//   `{ cli, catalogId }`; the argv id is resolved from the current `available` snapshot) and returns a single-use
//   5-minute plan token; `applyMutation()` runs it under `cliLock.withLock()` (409 CLI_BUSY when busy), never with
//   `-y`, hands a plugin's declared shell / fetch command back for explicit approval (`--accept-command <server-held
//   sha256>`) and always re-probes the installed list before reporting `verified | unchanged | unverified | failed`.
// - `<dataDir>/cli_plugins_cache.json` is disposable (BACKUP_DISPOSABLE, DAT-03) and stores ids, names, versions,
//   review tiers and timestamps only — never an exePath, env, token or local path (DAT-04).
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { execHiddenAsync } from "./subprocess.mjs";
import { writeJsonAtomic } from "./state_store.mjs";
import { CliBusyError, execWithTreeKill, registerActivity, unregisterActivity } from "./cli_lock.mjs";
import { parseToml, parseFrontmatter, GITHUB_URL_RE, computeReach } from "./extensions.mjs";

export const CLI_PLUGINS_CACHE_FILE = "cli_plugins_cache.json";
export const PLUGIN_CLIS = Object.freeze(["claude", "agy", "codex"]);
export const PLUGIN_ACTIONS = Object.freeze(["install", "uninstall", "enable", "disable", "update"]);
export const LIST_TIMEOUT_MS = 8_000;
export const AVAILABLE_TIMEOUT_MS = 20_000;
export const HELP_TIMEOUT_MS = 8_000;
export const MUTATION_TIMEOUT_MS = 180_000;
export const LIST_MAX_BUFFER = 2 * 1024 * 1024;
export const AVAILABLE_MAX_BUFFER = 16 * 1024 * 1024;
export const HELP_MAX_BUFFER = 1024 * 1024;
export const MUTATION_MAX_BUFFER = 4 * 1024 * 1024;
export const DIRECTORY_CACHE_MAX_BYTES = 16 * 1024 * 1024;
export const DIRECTORY_CACHE_REL = Object.freeze([".claude", "plugins", "plugin-directory-cache-v2.json"]);
export const MAX_CATALOG_LIMIT = 48;
export const DEFAULT_CATALOG_LIMIT = 24;
export const MAX_QUERY_CHARS = 80;
export const MAX_SHELVES = 8;
export const SHELF_ITEMS = 6;
export const PLAN_TTL_MS = 5 * 60_000;
export const ACCEPT_TTL_MS = 5 * 60_000;
export const PLAN_MAX = 64;
/** Every argv plugin id component: `<name>` or `<name>@<marketplace>`; no leading `-`, slash, space or shell metachar. */
export const PLUGIN_TARGET_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}(?:@[A-Za-z0-9][A-Za-z0-9._-]{0,80})?$/;
const SHA256_RE = /^[a-f0-9]{64}$/i;
const SHA_RE = /^[a-f0-9]{7,64}$/i;
export const REVIEW_TIERS = Object.freeze(["anthropic", "partner", "none"]);
export const PLUGIN_TYPES = Object.freeze(["skills", "connectors", "plugins", "themes"]);
/** Deterministic keyword categories (first match wins; "Other" otherwise). No popularity data exists, so no "Popular". */
export const CATEGORY_KEYWORDS = Object.freeze([
  ["Code review & testing", /\b(?:review|lint|linter|testing|tests?|quality|coverage|debug)/i],
  ["Git & GitHub", /\b(?:git|github|gitlab|pull request|commit|branch)/i],
  ["Cloud & DevOps", /\b(?:aws|azure|gcp|cloud|deploy|docker|kubernetes|k8s|devops|terraform|vercel|netlify|ci\/cd)\b/i],
  ["Data & databases", /\b(?:sql|database|postgres|mysql|mongo|supabase|data|analytics|bigquery)/i],
  ["Design & frontend", /\b(?:design|figma|frontend|react|css|tailwind|ui|ux)\b/i],
  ["Docs & writing", /\b(?:docs?|documentation|writing|markdown|notion|confluence)\b/i],
  ["Productivity", /\b(?:slack|jira|linear|asana|calendar|email|productivity|notes?)\b/i],
  ["Security", /\b(?:security|secrets?|vuln|vulnerability|audit|compliance)\b/i],
]);

const AGY_CHILD_ENV = Object.freeze({ AGY_CLI_DISABLE_AUTO_UPDATE: "true" });
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

/** Untrusted CLI / file text -> JSON-ready text (a UTF-8 BOM breaks JSON.parse). */
export const stripBom = (t) => String(t ?? "").replace(/^\uFEFF/, "");

class PluginError extends Error {
  constructor(message, status = 400, extra = {}) { super(message); this.status = status; Object.assign(this, extra); }
}

/** Strict argv id validation (PLG-01): returns the id or throws 400. */
export function validatePluginTarget(id) {
  if (typeof id !== "string" || !id || id.length > 163) throw new PluginError("invalid plugin id");
  if (id.startsWith("-") || id.includes("..") || /\s/.test(id) || CONTROL_RE.test(id) || /[\\/]/.test(id)) throw new PluginError("invalid plugin id");
  if (!PLUGIN_TARGET_RE.test(id)) throw new PluginError("invalid plugin id");
  return id;
}
export function isValidPluginTarget(id) { try { validatePluginTarget(id); return true; } catch { return false; } }

const str = (v, max = 200) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max) : "");
const bool = (v, dflt = false) => (typeof v === "boolean" ? v : dflt);
/** Strict EXACT review-tier allowlist (never a substring match: "unofficial" / "unreviewed" are "none"). */
export const REVIEW_TIER_ALLOWLIST = Object.freeze({ anthropic: "anthropic", official: "anthropic", partner: "partner" });
export const reviewTierOf = (v) => {
  const t = typeof v === "string" ? v.trim().toLowerCase() : "";
  return Object.prototype.hasOwnProperty.call(REVIEW_TIER_ALLOWLIST, t) ? REVIEW_TIER_ALLOWLIST[t] : "none";
};
/**
 * A reviewed listing keeps its badge ONLY when its published sha matches `reviewedCommit`; a published entry with a
 * missing / different sha is `unpinned` (review badge dropped). Details-only listings (no published entry) keep the
 * listed tier, so the local directory renders reviewed shelves before the `available` probe finishes.
 */
export function pinnedReview(l, a) {
  const listed = l?.reviewTier || "none";
  if (!a || !l?.reviewedCommit) return { reviewTier: listed, unpinned: false };
  const sha = typeof a.sha === "string" ? a.sha.toLowerCase() : "";
  const rc = String(l.reviewedCommit).toLowerCase();
  const match = Boolean(sha) && (sha.startsWith(rc) || rc.startsWith(sha));
  return match ? { reviewTier: listed, unpinned: false } : { reviewTier: "none", unpinned: true };
}
/** Max bytes of a plugin-declared command shown for approval (never truncated: larger ones are refused). */
export const SHOWN_COMMAND_MAX_BYTES = 16 * 1024;
/**
 * A plugin's declared command for approval, VERBATIM: newlines (\n, \r) and tabs are kept; every other control /
 * bidi-override character is rendered as a visible `\u{XXXX}` escape (never silently dropped or collapsed). Returns
 * null when the text is missing, empty or larger than SHOWN_COMMAND_MAX_BYTES (no approval token is ever issued then).
 */
export function shownCommandText(v) {
  if (typeof v !== "string" || !v.trim()) return null;
  if (Buffer.byteLength(v, "utf8") > SHOWN_COMMAND_MAX_BYTES) return null;
  return v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, (ch) => `\\u{${ch.codePointAt(0).toString(16).toUpperCase().padStart(4, "0")}}`);
}
/**
 * Real `plugin-directory-cache-v2.json` review state: `checks.review.state === "done"` + `checks.review.by.type`
 * ("anthropic" | "partner"); `state === "none"` (or anything else) is unreviewed. Legacy / flat fields stay a fallback.
 */
export function listingReviewTier(l) {
  const st = l?.checks?.review?.state;
  if (typeof st === "string" && st) return st === "done" ? reviewTierOf(l.checks.review.by?.type) : "none";
  return reviewTierOf(l?.reviewTier || l?.review_tier || l?.review?.tier || l?.publisher_type || l?.publisherType);
}
/** Claude's own plugin directory marketplace: `entryNames` maps a listing to a BARE slug inside it. */
export const CLAUDE_DIRECTORY_MARKETPLACE = "anthropic-plugin-directory";
/**
 * `entryNames[catalogId]` -> the `<name>@<marketplace>` pluginId of the CURRENT available snapshot. The real cache
 * stores a bare slug ("superpowers") while `plugin list --available --json` reports "superpowers@anthropic-plugin-directory",
 * so a bare slug that is not itself available resolves to `<slug>@anthropic-plugin-directory`. Membership is still
 * checked by the caller (`has`); this never invents an id that is not in the snapshot.
 */
export function qualifyEntryName(mapped, has) {
  if (typeof mapped !== "string" || !mapped) return null;
  if (has(mapped) || mapped.includes("@")) return mapped;
  const q = `${mapped}@${CLAUDE_DIRECTORY_MARKETPLACE}`;
  return has(q) ? q : mapped;
}
const HTTPS_URL_RE = /^https:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?(?:\/[^\s"'<>`\\]*)?$/;
export function categoryOf(text) {
  const t = String(text || "");
  for (const [name, re] of CATEGORY_KEYWORDS) if (re.test(t)) return name;
  return "Other";
}
function typeOfComponents(c) {
  const comp = c && typeof c === "object" ? c : {};
  const has = (k) => { const v = comp[k]; return Array.isArray(v) ? v.length > 0 : typeof v === "number" ? v > 0 : v === true; };
  if (has("themes") || has("outputStyles")) return "themes";
  if (has("mcpServers") || has("mcp") || has("connectors")) return "connectors";
  if (has("skills") && !has("commands") && !has("agents") && !has("hooks")) return "skills";
  return "plugins";
}
function componentsOf(c) {
  const comp = c && typeof c === "object" ? c : {};
  const out = {};
  for (const k of ["skills", "commands", "agents", "hooks", "mcpServers", "themes"]) {
    const v = comp[k];
    const n = Array.isArray(v) ? v.length : typeof v === "number" && Number.isFinite(v) ? v : v === true ? 1 : 0;
    if (n > 0) out[k] = Math.min(9999, n);
  }
  return out;
}

/** Parse the LAST JSON line of a CLI's stdout (mutations print progress first; parsed even on a nonzero exit). */
export function parseLastJsonLine(stdout) {
  const lines = stripBom(stdout).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = stripBom(lines[i]);
    if (!/^[[{]/.test(l)) continue;
    try { return JSON.parse(l); } catch { /* not JSON: keep looking */ }
  }
  return null;
}
/** Parse a whole JSON document (BOM stripped); null on any failure. */
export function parseJsonDoc(text) {
  try { return JSON.parse(stripBom(text).trim()); } catch { return null; }
}

/** One installed plugin record from any CLI's `plugin list --json` (paths, env and unknown fields dropped). */
function normalizeInstalled(e, cli) {
  if (!e || typeof e !== "object") return null;
  const name = str(e.name, 81);
  const marketplace = str(e.marketplace || e.marketplaceName || e.source?.marketplace, 81);
  const id = str(e.id || e.pluginId || (name && marketplace ? `${name}@${marketplace}` : name), 163);
  if (!isValidPluginTarget(id)) return null;
  const builtin = cli === "claude" && (/@builtin$/i.test(id) || /^builtin$/i.test(marketplace) || e.builtin === true);
  return {
    id, name: name || id.split("@")[0], marketplace: marketplace || (id.includes("@") ? id.split("@")[1] : ""),
    version: str(e.version, 40), scope: str(e.scope, 20) || null, enabled: bool(e.enabled, e.disabled === true ? false : true),
    description: str(e.description, 300), builtin,
  };
}
/** `plugin list --json` -> { installed, builtin }. @builtin entries are toggle-only and never sit in "Your plugins". */
export function parseInstalledList(text, cli) {
  const j = parseJsonDoc(text) ?? parseLastJsonLine(text);
  const arr = Array.isArray(j) ? j : Array.isArray(j?.installed) ? j.installed : Array.isArray(j?.plugins) ? j.plugins : null;
  if (!arr) return null;
  const installed = []; const builtin = []; const seen = new Set();
  for (const e of arr.slice(0, 2000)) {
    const r = normalizeInstalled(e, cli);
    if (!r || seen.has(r.id)) continue;
    seen.add(r.id);
    (r.builtin ? builtin : installed).push(r);
  }
  return { installed, builtin };
}
/** `plugin list --available --json` -> available entries keyed by pluginId (`<name>@<marketplace>`). */
export function parseAvailableList(text) {
  const j = parseJsonDoc(text) ?? parseLastJsonLine(text);
  const arr = Array.isArray(j) ? j : Array.isArray(j?.available) ? j.available : Array.isArray(j?.plugins) ? j.plugins : null;
  if (!arr) return null;
  const out = []; const seen = new Set();
  for (const e of arr.slice(0, 20_000)) {
    if (!e || typeof e !== "object") continue;
    const name = str(e.name, 81);
    const marketplace = str(e.marketplaceName || e.marketplace || e.source?.marketplace, 81);
    const pluginId = str(e.pluginId || e.id || (name && marketplace ? `${name}@${marketplace}` : ""), 163);
    if (!isValidPluginTarget(pluginId) || seen.has(pluginId)) continue;
    seen.add(pluginId);
    const sha = str(e.source?.sha || e.sha, 64);
    out.push({
      pluginId, name: name || pluginId.split("@")[0], marketplace: marketplace || (pluginId.split("@")[1] || ""),
      description: str(e.description, 300), version: str(e.version, 40), sha: SHA_RE.test(sha) ? sha.toLowerCase() : null,
      repo: str(e.source?.repo || e.source?.url || e.repository, 200) || null, components: componentsOf(e.components),
      keywords: Array.isArray(e.keywords) ? e.keywords.map((k) => str(k, 40)).filter(Boolean).slice(0, 12) : [],
    });
  }
  return out;
}

/**
 * Claude's local plugin directory cache -> Map<catalogId, listing> (only `claude_code` surfaces kept), plus
 * entryNames (catalogId -> `<name>@<marketplace>`). Tolerates listings as an array or an id-keyed object.
 */
export function parseDirectoryCache(text) {
  const j = parseJsonDoc(text);
  if (!j || typeof j !== "object") return null;
  const rawListings = Array.isArray(j.listings) ? j.listings : j.listings && typeof j.listings === "object" ? Object.entries(j.listings).map(([k, v]) => ({ id: k, ...(v && typeof v === "object" ? v : {}) })) : [];
  const entryNames = new Map();
  if (j.entryNames && typeof j.entryNames === "object") for (const [k, v] of Object.entries(j.entryNames)) if (typeof v === "string" && isValidPluginTarget(v) && str(k, 120)) entryNames.set(str(k, 120), v);
  const listings = new Map();
  for (const l of rawListings.slice(0, 50_000)) {
    if (!l || typeof l !== "object") continue;
    const id = str(l.id || l.listingId || l.catalogId, 120);
    if (!id) continue;
    const surfaces = Array.isArray(l.surfaces) ? l.surfaces.map(String) : [];
    if (!surfaces.includes("claude_code")) continue; // only Claude Code surfaces belong in this store
    const repo = l.source?.repository && typeof l.source.repository === "object" ? l.source.repository : {};
    const reviewed = str(repo.reviewed_commit || repo.reviewedCommit || l.reviewed_commit || l.reviewedCommit, 64);
    const repoUrl = str(repo.url || l.repoUrl || l.repository, 300);
    listings.set(id, {
      catalogId: id, name: str(l.display_name || l.displayName || l.name, 120), description: str(l.description || l.summary, 300),
      reviewTier: listingReviewTier(l),
      reviewedCommit: SHA_RE.test(reviewed) ? reviewed.toLowerCase() : null,
      repoUrl: HTTPS_URL_RE.test(repoUrl) ? repoUrl : null, repoPath: str(repo.path, 200).replace(/\.\.+/g, ".") || null,
      version: str(l.release?.version || l.version, 40),
      keywords: Array.isArray(l.keywords) ? l.keywords.map((k) => str(k, 40)).filter(Boolean).slice(0, 12) : [],
      components: componentsOf(l.components),
    });
  }
  return { listings, entryNames };
}

/** The ONLY per-plugin fields `cli_plugins_cache.json` may hold (bounded strings / booleans; anything else dropped). */
export const CACHE_FIELDS = Object.freeze(["id", "pluginId", "name", "version", "enabled", "reviewTier", "marketplace", "sha", "category", "type"]);
function pickCacheFields(o) {
  const out = {};
  for (const k of CACHE_FIELDS) {
    const v = o?.[k];
    if (typeof v === "boolean") out[k] = v;
    else if (typeof v === "string" && v) out[k] = str(v, k === "name" ? 120 : 163);
  }
  return out;
}
/** Atomic, sanitized cache payload: ids / names / versions / tiers / timestamps only (DAT-04). */
export function sanitizeCacheForDisk(state, now) {
  const clis = {};
  for (const cli of PLUGIN_CLIS) {
    const s = state[cli];
    if (!s) continue;
    // strict bounded allowlist (PLG-02 / DAT-04): no free-text description / keywords / scope / repo on disk
    const plug = (p) => pickCacheFields({ id: p.id, name: p.name, marketplace: p.marketplace, version: p.version, enabled: p.enabled });
    const avail = (a) => pickCacheFields({ pluginId: a.pluginId, name: a.name, marketplace: a.marketplace, version: a.version, sha: a.sha });
    clis[cli] = {
      probedAt: s.probedAt || null, availableAt: s.availableAt || null,
      installed: (s.installed || []).map(plug), builtin: (s.builtin || []).map(plug),
      available: s.available ? s.available.map(avail) : null,
    };
  }
  return { schema: 1, savedAt: now, clis };
}

function emptyCliState() {
  return { status: "missing", installed: [], builtin: [], available: null, localSkills: [], localConnectors: [], probedAt: null, availableAt: null, error: null, installedOk: false, rev: 0, gen: 0 };
}

/** Is `child` (a canonical path) strictly inside `root` (canonical)? Case-insensitive on Windows. */
function insideRoot(root, child) {
  const rel = path.relative(process.platform === "win32" ? root.toLowerCase() : root, process.platform === "win32" ? child.toLowerCase() : child);
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}
/**
 * `<skillDir>/SKILL.md` only when neither the skill folder nor the file is a symlink / junction / reparse point
 * (`lstat`) and the canonical `realpath` stays inside the canonical root; else null.
 */
export function safeSkillFile(rootReal, skillDir) {
  try {
    const dst = fs.lstatSync(skillDir);
    if (!dst.isDirectory() || dst.isSymbolicLink()) return null;
    const f = path.join(skillDir, "SKILL.md");
    const fst = fs.lstatSync(f);
    if (!fst.isFile() || fst.isSymbolicLink() || fst.size > 256 * 1024) return null;
    const real = fs.realpathSync.native(f);
    if (!insideRoot(rootReal, real) || !insideRoot(rootReal, fs.realpathSync.native(skillDir))) return null;
    return f;
  } catch { return null; }
}

/** Local Codex fallback (immediate, read-only): ~/.codex/skills, <project>/.agents/skills, config.toml MCP servers. */
export function readCodexLocal({ homeDir, projectPath = null } = {}) {
  const skills = [];
  const scan = (dir, source) => {
    let entries = [];
    let rootReal = null;
    try { rootReal = fs.realpathSync.native(dir); entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (!e.isDirectory() || e.isSymbolicLink() || e.name.startsWith(".")) continue;
      let text = null;
      try { const f = safeSkillFile(rootReal, path.join(dir, e.name)); if (f) text = fs.readFileSync(f, "utf8"); } catch { text = null; }
      if (text == null) continue;
      const { attrs } = parseFrontmatter(text);
      skills.push({ id: `${source}:${e.name}`.slice(0, 120), name: str(attrs.name || e.name, 80), description: str(attrs.description, 300), source });
      if (skills.length >= 500) return;
    }
  };
  scan(path.join(homeDir, ".codex", "skills"), "codex");
  if (projectPath) scan(path.join(projectPath, ".agents", "skills"), "project-agents");
  const connectors = [];
  try {
    const f = path.join(homeDir, ".codex", "config.toml");
    const st = fs.statSync(f);
    if (st.isFile() && st.size <= 2 * 1024 * 1024) {
      const t = parseToml(stripBom(fs.readFileSync(f, "utf8")));
      for (const name of Object.keys(t.mcp_servers || {}).slice(0, 200)) if (/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(name)) connectors.push({ id: `codex-mcp:${name}`, name, source: "config.toml" });
    }
  } catch { /* no config */ }
  return { skills, connectors };
}

/**
 * Create the CLI plugin engine. Nothing runs until a route asks.
 * @param resolveCli async (cli) -> { path, version } | null (the discovered absolute binary; never persisted)
 * @param execHiddenAsync injectable hidden executor (tests); defaults to the BG-01 wrapper
 * @param cliLock the ONE shared per-CLI lock (server/cli_lock.mjs)
 * @param extChanged invalidates extension caches + broadcasts the existing `extensions` SSE
 * @param emit (type, payload) -> void for `cli_plugins` freshness events
 * @param helpText optional { [cli]: string } / (cli) => string to inject `plugin --help` output (tests)
 * @param projectPath () => active project folder or null (Codex `.agents/skills` fallback)
 */
export function createCliPlugins({ homeDir = os.homedir(), dataDir = null, resolveCli = async () => null, execHiddenAsync: execImpl = execHiddenAsync, cliLock = null, extChanged = null, emit = null, now = Date.now, helpText = null, projectPath = () => null } = {}) {
  const state = Object.fromEntries(PLUGIN_CLIS.map((c) => [c, emptyCliState()]));
  const inflight = new Map(); // cli -> Promise (single-flight)
  const plans = new Map(); // planToken -> plan
  const accepts = new Map(); // acceptCommandToken -> { plan, sha256, command, expiresAt }
  const flagCache = new Map(); // `${cli}@${version}` -> { json, actions }
  let cacheLoaded = null;
  let dirCache = { key: null, parsed: null };
  let catalogCache = { key: null, items: [] };
  let catalogRev = 0;

  const cachePath = () => (dataDir ? path.join(dataDir, CLI_PLUGINS_CACHE_FILE) : null);
  // v2.5.1 (#13): a timeout kills the whole process tree before the caller goes on (and releases its lock)
  const exec = (exe, args, opts) => execWithTreeKill(execImpl, exe, args, { ...opts, windowsHide: true });
  /** Run one read-only probe as a registered activity (no update can start meanwhile); null while an update holds the CLI. */
  async function whileActive(cli, fn) {
    const id = `probe_${crypto.randomBytes(5).toString("hex")}`;
    if (!registerActivity(cli, id, { kind: "plugin-probe" })) return null;
    try { return await fn(); } finally { unregisterActivity(cli, id); }
  }
  const childEnv = (cli) => (cli === "agy" ? { ...process.env, ...AGY_CHILD_ENV } : undefined);
  const notify = (cli) => { try { emit?.("cli_plugins", { cli, status: state[cli].status, at: now() }); } catch { /* best effort */ } };

  async function loadDiskCache() {
    if (cacheLoaded) return cacheLoaded;
    cacheLoaded = (async () => {
      const p = cachePath();
      if (!p) return;
      let j = null;
      try { const st = await fs.promises.stat(p); if (st.isFile() && st.size <= DIRECTORY_CACHE_MAX_BYTES) j = parseJsonDoc(await fs.promises.readFile(p, "utf8")); } catch { j = null; }
      if (!j || j.schema !== 1 || !j.clis || typeof j.clis !== "object") return;
      for (const cli of PLUGIN_CLIS) {
        const c = j.clis[cli];
        const s = state[cli];
        if (!c || s.probedAt) continue; // a live probe already ran this session
        const ins = parseInstalledList(JSON.stringify([...(Array.isArray(c.installed) ? c.installed : []), ...(Array.isArray(c.builtin) ? c.builtin : [])]), cli);
        if (ins) { s.installed = ins.installed; s.builtin = ins.builtin; s.installedOk = true; }
        if (Array.isArray(c.available)) { s.available = parseAvailableList(JSON.stringify(c.available)) || null; s.availableAt = Number(c.availableAt) || null; }
        s.probedAt = Number(c.probedAt) || null;
        s.status = "stale";
        s.rev++;
      }
      catalogRev++;
    })();
    return cacheLoaded;
  }

  function persist() {
    const p = cachePath();
    if (!p) return { ok: false };
    try { writeJsonAtomic(p, sanitizeCacheForDisk(state, now())); return { ok: true }; } catch { return { ok: false }; }
  }

  const timedOut = (res, startedAt, budget) => !res.ok && (/ETIMEDOUT|timed? ?out|SIGTERM/i.test(String(res.error || "")) || now() - startedAt >= budget - 250);

  /** Read-only `plugin list --json` (PLG-02: bounded). `underLock` = called by a mutation that holds this CLI. */
  async function probeInstalled(cli, exe, { underLock = false } = {}) {
    if (!underLock && cliLock?.holder?.(cli)) return { ok: false, skipped: "locked" };
    const t0 = now();
    const list = async () => await exec(exe, ["plugin", "list", "--json"], { timeout: LIST_TIMEOUT_MS, maxBuffer: LIST_MAX_BUFFER, ...(childEnv(cli) ? { env: childEnv(cli) } : {}) });
    const res = await (underLock ? list() : whileActive(cli, list));
    if (!res) return { ok: false, skipped: "locked" };
    const parsed = res.ok ? parseInstalledList(res.stdout, cli) : null;
    if (parsed) return { ok: true, ...parsed };
    return { ok: false, timeout: timedOut(res, t0, LIST_TIMEOUT_MS), error: str(res.error || res.stderr || "unreadable plugin list", 300) };
  }

  /** `claude plugin list --available --json` / `codex plugin list --available --json` (PLG-02: 20 s, 16 MiB, BOM strip). */
  async function probeAvailable(cli, exe) {
    if (cliLock?.holder?.(cli)) return { ok: false, skipped: "locked" };
    const t0 = now();
    const res = await whileActive(cli, async () => await exec(exe, ["plugin", "list", "--available", "--json"], { timeout: AVAILABLE_TIMEOUT_MS, maxBuffer: AVAILABLE_MAX_BUFFER }));
    if (!res) return { ok: false, skipped: "locked" };
    const list = res.ok ? parseAvailableList(stripBom(res.stdout)) : null;
    if (list) return { ok: true, available: list };
    return { ok: false, timeout: timedOut(res, t0, AVAILABLE_TIMEOUT_MS), error: str(res.error || res.stderr || "unreadable available list", 300) };
  }

  /** Claude's local plugin directory cache: async read (16 MiB cap), parsed once per (mtimeMs, size). */
  async function directory() {
    const f = path.join(homeDir, ...DIRECTORY_CACHE_REL);
    let st;
    try { st = await fs.promises.stat(f); } catch { dirCache = { key: null, parsed: null }; return null; }
    if (!st.isFile() || st.size > DIRECTORY_CACHE_MAX_BYTES) return null;
    const key = `${st.mtimeMs}:${st.size}`;
    if (dirCache.key === key) return dirCache.parsed;
    let parsed = null;
    try { parsed = parseDirectoryCache(await fs.promises.readFile(f, "utf8")); } catch { parsed = null; }
    dirCache = { key, parsed };
    catalogRev++;
    return parsed;
  }

  /** Single-flight, stale-while-revalidate refresh of one CLI. `available` = also the remote catalog. */
  function refresh(cli, { available = false } = {}) {
    if (!PLUGIN_CLIS.includes(cli)) return Promise.resolve({ ok: false, error: "unknown cli" });
    const cur = inflight.get(cli);
    if (cur) {
      if (!available || cur.available) return cur.promise;
      // a wider request (with the remote catalog) queues ONE follow-up after the running pass
      if (!cur.followUp) cur.followUp = cur.promise.then(() => { if (inflight.get(cli) === cur) inflight.delete(cli); return refresh(cli, { available: true }); });
      return cur.followUp;
    }
    const rec = { available, promise: null, followUp: null };
    rec.promise = (async () => {
      await loadDiskCache();
      const s = state[cli];
      if (cliLock?.holder?.(cli)) { if (s.status === "fresh") s.status = "stale"; return { ok: false, skipped: "locked", status: s.status }; }
      let exe = null;
      try { exe = (await resolveCli(cli))?.path || null; } catch { exe = null; }
      if (cli === "codex") { const loc = readCodexLocal({ homeDir, projectPath: safeProject() }); s.localSkills = loc.skills; s.localConnectors = loc.connectors; }
      if (!exe) { s.status = s.installedOk ? "stale" : "missing"; s.error = "CLI not found"; notify(cli); return { ok: false, status: s.status }; }
      s.status = "probing";
      notify(cli);
      const gen = s.gen; // a mutation / markStale meanwhile bumps s.gen: this probe's answer is then discarded
      const r = await probeInstalled(cli, exe);
      if (gen !== s.gen) { if (s.status === "probing") s.status = "stale"; notify(cli); return { ok: false, discarded: true, status: s.status }; }
      if (r.ok) { s.installed = r.installed; s.builtin = r.builtin; s.installedOk = true; s.probedAt = now(); s.status = "fresh"; s.error = null; s.rev++; }
      else if (r.skipped) s.status = s.installedOk ? "stale" : "missing";
      else { s.status = r.timeout ? "timeout" : "stale"; s.error = r.error || null; } // last known-good snapshot kept
      if (available && cli !== "agy") {
        const a = await probeAvailable(cli, exe);
        if (gen !== s.gen) { if (s.status === "probing") s.status = "stale"; notify(cli); return { ok: false, discarded: true, status: s.status }; }
        if (a.ok) { s.available = a.available; s.availableAt = now(); s.rev++; catalogRev++; }
        else if (!a.skipped && r.ok) { s.status = a.timeout ? "timeout" : "stale"; s.error = a.error || null; }
      }
      persist();
      notify(cli);
      return { ok: r.ok, status: s.status };
    })().finally(() => { if (inflight.get(cli) === rec && !rec.followUp) inflight.delete(cli); });
    inflight.set(cli, rec);
    return rec.promise;
  }

  const safeProject = () => { try { const p = typeof projectPath === "function" ? projectPath() : projectPath; return typeof p === "string" && p ? p : null; } catch { return null; } };

  /** cliWatcher.onUpdated(cliId): the binary changed, so its plugin snapshot (and help flags) are stale. */
  function markStale(cli) {
    if (!PLUGIN_CLIS.includes(cli)) return false;
    const s = state[cli];
    s.gen++; // any in-flight probe of the old binary is discarded
    if (s.status === "fresh") s.status = "stale";
    for (const k of [...flagCache.keys()]) if (k.startsWith(`${cli}@`)) flagCache.delete(k);
    notify(cli);
    return true;
  }

  /** `<cli> plugin --help` once per CLI version: does it take `--json` on mutations, and which verbs exist? */
  async function detectFlags(cli) {
    let info = null;
    try { info = await resolveCli(cli); } catch { info = null; }
    const key = `${cli}@${str(info?.version, 40) || "?"}`;
    if (flagCache.has(key)) return flagCache.get(key);
    let text = "";
    if (helpText) text = typeof helpText === "function" ? String(helpText(cli) || "") : String(helpText[cli] || "");
    else if (info?.path) {
      const r = await whileActive(cli, async () => await exec(info.path, ["plugin", "--help"], { timeout: HELP_TIMEOUT_MS, maxBuffer: HELP_MAX_BUFFER, ...(childEnv(cli) ? { env: childEnv(cli) } : {}) }));
      if (!r) throw new CliBusyError(cli, "locked", { op: "binary-update", label: "an update" }); // never cached as "no flags"
      text = stripBom(`${r.stdout || ""}\n${r.stderr || ""}`);
    }
    const verbs = new Set();
    for (const v of ["install", "uninstall", "enable", "disable", "update", "add", "remove"]) if (new RegExp(`(^|\\s)${v}(\\s|$)`, "m").test(text)) verbs.add(v);
    const flags = { json: /--json\b/.test(text), verbs };
    flagCache.set(key, flags);
    return flags;
  }

  // ------------------------------------------------------------------ catalog

  async function catalogItems() {
    await loadDiskCache();
    const dir = await directory(); // the local directory renders at once (details-only until `available` arrives)
    const key = `${catalogRev}:${state.claude.rev}:${state.codex.rev}:${dirCache.key}`;
    if (catalogCache.key === key) return catalogCache.items;
    const items = [];
    const installedIds = (cli) => new Set([...(state[cli].installed || []), ...(state[cli].builtin || [])].map((p) => p.id));
    // Claude: the `available` snapshot is authoritative for installability; directory listings add review tier,
    // keywords and display names. A listing whose entryName is not in `available` stays details-only.
    const cAvail = new Map((state.claude.available || []).map((a) => [a.pluginId, a]));
    const cInst = installedIds("claude");
    const usedIds = new Set();
    if (dir) {
      for (const [catalogId, l] of dir.listings) {
        const pluginId = qualifyEntryName(dir.entryNames.get(catalogId) || null, (x) => cAvail.has(x));
        const a = pluginId ? cAvail.get(pluginId) : null;
        const { reviewTier, unpinned } = pinnedReview(l, a);
        if (a) usedIds.add(pluginId);
        items.push({
          cli: "claude", catalogId, pluginId: a ? pluginId : null, installable: Boolean(a), installed: Boolean(a && cInst.has(pluginId)),
          name: l.name || a?.name || catalogId, description: l.description || a?.description || "",
          reviewTier, listedReviewTier: l.reviewTier, unpinned,
          category: categoryOf(`${l.name} ${l.description} ${(l.keywords || []).join(" ")}`), type: typeOfComponents(a?.components || l.components),
          marketplace: a?.marketplace || "", version: a?.version || l.version || "", sha: a?.sha || null, components: a?.components || l.components || {},
          reviewedCommit: l.reviewedCommit || null, repoUrl: l.repoUrl || (a?.repo && HTTPS_URL_RE.test(a.repo) ? a.repo : null), repoPath: l.repoPath || null,
        });
      }
    }
    for (const [pluginId, a] of cAvail) {
      if (usedIds.has(pluginId)) continue;
      items.push({
        cli: "claude", catalogId: pluginId, pluginId, installable: true, installed: cInst.has(pluginId), name: a.name, description: a.description,
        reviewTier: "none", listedReviewTier: "none", unpinned: false, category: categoryOf(`${a.name} ${a.description} ${a.keywords.join(" ")}`),
        type: typeOfComponents(a.components), marketplace: a.marketplace, version: a.version, sha: a.sha, components: a.components,
        reviewedCommit: null, repoUrl: a.repo && HTTPS_URL_RE.test(a.repo) ? a.repo : null, repoPath: null,
      });
    }
    const xInst = installedIds("codex");
    for (const a of state.codex.available || []) {
      items.push({
        cli: "codex", catalogId: a.pluginId, pluginId: a.pluginId, installable: true, installed: xInst.has(a.pluginId), name: a.name, description: a.description,
        reviewTier: "none", listedReviewTier: "none", unpinned: false, category: categoryOf(`${a.name} ${a.description}`), type: typeOfComponents(a.components),
        marketplace: a.marketplace, version: a.version, sha: a.sha, components: a.components,
      });
    }
    catalogCache = { key, items };
    return items;
  }

  const freshness = () => Object.fromEntries(PLUGIN_CLIS.map((c) => [c, { status: state[c].status, probedAt: state[c].probedAt, availableAt: state[c].availableAt, error: state[c].error }]));
  const providerOk = (provider, cli) => !provider || provider === "all" || provider === cli;
  const typeOk = (type, it) => !type || type === "all" || it.type === type;
  const reviewOk = (show, it) => show || it.reviewTier !== "none";

  /** Instant installed snapshot (cache / local only, never a probe). */
  async function installedSnapshot() {
    await loadDiskCache();
    const clis = {};
    for (const c of PLUGIN_CLIS) {
      const s = state[c];
      clis[c] = { status: s.status, probedAt: s.probedAt, error: s.error, installed: s.installed, builtin: s.builtin, ...(c === "codex" ? { localSkills: s.localSkills, localConnectors: s.localConnectors } : {}) };
    }
    if (!state.codex.localSkills.length && !state.codex.localConnectors.length) {
      const loc = readCodexLocal({ homeDir, projectPath: safeProject() });
      clis.codex.localSkills = loc.skills; clis.codex.localConnectors = loc.connectors;
    }
    return { clis, freshness: freshness() };
  }

  /** At most MAX_SHELVES shelves of SHELF_ITEMS: Anthropic Official, Partner Reviewed, then keyword categories. */
  async function shelves({ provider = "all", type = "all", showUnreviewed = false } = {}) {
    const all = (await catalogItems()).filter((it) => providerOk(provider, it.cli) && typeOk(type, it));
    const visible = all.filter((it) => reviewOk(showUnreviewed, it));
    // ONE shared card budget (<= MAX_CATALOG_LIMIT cards across "Your plugins" + every shelf)
    const allYours = PLUGIN_CLIS.filter((c) => providerOk(provider, c)).flatMap((c) => state[c].installed.map((p) => ({ ...p, cli: c })));
    const yourPlugins = allYours.slice(0, SHELF_ITEMS).map((p) => ({ ...p, reach: computeReach({ kind: "plugin", cli: p.cli }, { homeDir }) }));
    let budget = MAX_CATALOG_LIMIT - yourPlugins.length;
    const out = [];
    const shelf = (id, title, list) => {
      if (!list.length || out.length >= MAX_SHELVES || budget <= 0) return;
      const items = list.slice(0, Math.min(SHELF_ITEMS, budget));
      budget -= items.length;
      out.push({ id, title, total: list.length, items });
    };
    shelf("anthropic", "Anthropic Official", visible.filter((it) => it.reviewTier === "anthropic"));
    shelf("partner", "Partner Reviewed", visible.filter((it) => it.reviewTier === "partner"));
    const byCat = new Map();
    for (const it of visible) { if (!byCat.has(it.category)) byCat.set(it.category, []); byCat.get(it.category).push(it); }
    for (const [name] of CATEGORY_KEYWORDS) shelf(`cat:${name}`, name, byCat.get(name) || []);
    shelf("cat:Other", "Other", byCat.get("Other") || []);
    // "Your plugins" never lists @builtin; reach badges only from computeReach() (PLG-03)
    return {
      shelves: out, yourPlugins, yourPluginsTotal: allYours.length,
      counts: { anthropic: all.filter((i) => i.reviewTier === "anthropic").length, partner: all.filter((i) => i.reviewTier === "partner").length, unreviewed: all.filter((i) => i.reviewTier === "none").length },
      showUnreviewed: Boolean(showUnreviewed), freshness: freshness(),
    };
  }

  /** Bounded, cursor-paged catalog query (page-replace; limit clamped to MAX_CATALOG_LIMIT, q to MAX_QUERY_CHARS). */
  async function catalog({ cli = "all", type = "all", category = "", q = "", showUnreviewed = false, cursor = null, limit = DEFAULT_CATALOG_LIMIT } = {}) {
    const lim = Math.max(1, Math.min(MAX_CATALOG_LIMIT, Math.floor(Number(limit) || DEFAULT_CATALOG_LIMIT)));
    const query = String(q || "").slice(0, MAX_QUERY_CHARS).toLowerCase().trim();
    const cat = String(category || "").slice(0, 60);
    const list = (await catalogItems()).filter((it) => providerOk(cli, it.cli) && typeOk(type, it) && reviewOk(showUnreviewed, it)
      && (!cat || it.category === cat || (cat === "anthropic" && it.reviewTier === "anthropic") || (cat === "partner" && it.reviewTier === "partner"))
      && (!query || `${it.name} ${it.description} ${it.pluginId || ""}`.toLowerCase().includes(query)));
    const start = Math.max(0, Math.min(list.length, Number.parseInt(String(cursor || "0"), 10) || 0));
    const items = list.slice(start, start + lim).map((it) => (it.installed ? { ...it, reach: computeReach({ kind: "plugin", cli: it.cli }, { homeDir }) } : it));
    const next = start + items.length;
    return { items, nextCursor: next < list.length ? String(next) : null, total: list.length, state: freshness() };
  }

  /** Sanitized details + supported actions for one catalog / installed item. */
  async function item({ cli, id } = {}) {
    if (!PLUGIN_CLIS.includes(cli)) throw new PluginError("unknown cli");
    const key = str(id, 163);
    if (!key) throw new PluginError("id is required");
    const s = state[cli];
    const inst = [...s.installed, ...s.builtin].find((p) => p.id === key) || null;
    const cat = (await catalogItems()).find((it) => it.cli === cli && (it.catalogId === key || it.pluginId === key)) || null;
    if (!inst && !cat) throw new PluginError("not found", 404);
    const actions = [];
    if (inst) {
      if (inst.builtin) actions.push(inst.enabled ? "disable" : "enable");
      else if (cli === "codex") actions.push("uninstall");
      else { actions.push("uninstall", inst.enabled ? "disable" : "enable"); if (cli === "claude") actions.push("update"); }
    } else if (cat?.installable) actions.push("install");
    // PLG-03: reach badges come ONLY from computeReach() (an installed native plugin reaches its own CLI)
    return { cli, installed: inst, catalog: cat, actions, reach: computeReach(inst ? { kind: "plugin", cli } : null, { homeDir }) };
  }

  // ------------------------------------------------------------------ two-step mutations

  function prune() {
    const t = now();
    for (const [k, p] of plans) if (p.expiresAt <= t) plans.delete(k);
    for (const [k, a] of accepts) if (a.expiresAt <= t) accepts.delete(k);
    while (plans.size > PLAN_MAX) plans.delete(plans.keys().next().value);
    while (accepts.size > PLAN_MAX) accepts.delete(accepts.keys().next().value);
  }

  /** agy `+ Add` install source: a GitHub URL, or a canonical local folder (no UNC, no symlink / junction anywhere). */
  function validateAgySource(source) {
    const s = typeof source === "string" ? source.trim() : "";
    if (!s || s.length > 400 || CONTROL_RE.test(s) || s.startsWith("-")) throw new PluginError("invalid plugin source");
    if (GITHUB_URL_RE.test(s)) return { kind: "github", target: s };
    if (/^[\\/]{2}/.test(s) || !path.isAbsolute(s)) throw new PluginError("plugin folder must be an absolute local path (no UNC / network share)");
    const abs = path.resolve(s);
    if (path.parse(abs).root === abs) throw new PluginError("a drive root is not a plugin folder");
    let real;
    try { const st = fs.lstatSync(abs); if (!st.isDirectory() || st.isSymbolicLink()) throw new Error("x"); real = fs.realpathSync.native(abs); } catch { throw new PluginError("plugin folder not found (symlinks / junctions are not allowed)"); }
    if (path.resolve(real).toLowerCase() !== abs.toLowerCase()) throw new PluginError("plugin folder must not go through a symlink / junction");
    return { kind: "folder", target: abs };
  }

  async function resolveTarget({ cli, action, catalogId, id, source }) {
    if (action === "install") {
      if (cli === "agy") return { target: validateAgySource(source).target, sha: null, reviewTier: "none", cat: null };
      const key = str(catalogId, 163);
      if (!key) throw new PluginError("catalogId is required");
      const avail = new Map((state[cli].available || []).map((a) => [a.pluginId, a]));
      let pluginId = null;
      if (cli === "claude") {
        const dir = await directory();
        const mapped = qualifyEntryName(dir?.entryNames.get(key) || null, (x) => avail.has(x));
        pluginId = mapped && avail.has(mapped) ? mapped : (avail.has(key) ? key : null);
      } else pluginId = avail.has(key) ? key : null;
      if (!pluginId) throw new PluginError("this listing cannot be installed from here (not in the current available catalog — details only)", 400, { installable: false });
      validatePluginTarget(pluginId);
      const cat = (await catalogItems()).find((it) => it.cli === cli && it.pluginId === pluginId) || null;
      return { target: pluginId, sha: avail.get(pluginId).sha || null, reviewTier: cat?.reviewTier || "none", cat, avail: avail.get(pluginId) };
    }
    const key = validatePluginTarget(str(id, 163));
    if (!state[cli].installedOk) throw new PluginError("refresh the installed list first", 409);
    const inst = [...state[cli].installed, ...state[cli].builtin].find((p) => p.id === key);
    if (!inst) throw new PluginError("not an installed plugin of this CLI", 404);
    if (inst.builtin && (action === "uninstall" || action === "update")) throw new PluginError("built-in plugins can only be enabled or disabled", 400, { unsupported: true });
    return { target: key, sha: null, reviewTier: null, inst };
  }

  /** Step 1: validate + describe, store a single-use 5-minute plan token. Nothing runs. */
  async function planMutation({ cli, action, catalogId = null, id = null, source = null } = {}) {
    if (!PLUGIN_CLIS.includes(cli)) throw new PluginError("unknown cli");
    if (!PLUGIN_ACTIONS.includes(action)) throw new PluginError("unknown action");
    if (cli === "codex" && ["enable", "disable", "update"].includes(action)) throw new PluginError(`Codex CLI has no plugin ${action} command`, 400, { unsupported: true });
    if (cli === "agy" && action === "update") throw new PluginError("Antigravity CLI has no plugin update command", 400, { unsupported: true });
    await loadDiskCache();
    const r = await resolveTarget({ cli, action, catalogId, id, source });
    prune();
    const planToken = crypto.randomBytes(24).toString("base64url");
    const expiresAt = now() + PLAN_TTL_MS;
    const warnings = [];
    if (action === "install" && r.reviewTier === "none") warnings.push("Unreviewed — this plugin has not been reviewed by Anthropic or a partner. Install only if you trust its source.");
    if (r.cat?.unpinned) warnings.push("Unpinned — the published commit differs from the reviewed commit, so the review badge does not apply.");
    // bound to the exact catalog entry snapshot the user reviewed (revalidated under the lock right before spawning)
    const snapshot = action === "install" && cli !== "agy" ? entrySnapshot(r.cat, r.avail) : null;
    plans.set(planToken, { cli, action, pluginId: r.target, sha: r.sha, catalogRev, snapshot, expiresAt });
    return {
      ok: true, planToken, expiresAt, cli, action, target: r.target, scope: cli === "claude" ? "user" : null,
      source: { marketplace: r.avail?.marketplace || r.inst?.marketplace || null, sha: r.sha, repo: r.avail?.repo || null },
      components: r.avail?.components || r.cat?.components || {}, reviewTier: r.reviewTier, warnings,
    };
  }

  /** The reviewable identity of one catalog entry: what the user saw on the plan card. */
  function entrySnapshot(cat, a) {
    return { repoUrl: cat?.repoUrl || null, version: cat?.version || a?.version || "", sha: a?.sha || cat?.sha || null, reviewTier: cat?.reviewTier || "none" };
  }
  /**
   * Revalidate a plan against the CURRENT state (409 when anything moved): the plugin must still be installed (non-install)
   * or still be the same available entry with the same catalogRev, repo, version, sha and review tier (install).
   */
  async function revalidatePlan(plan) {
    const { cli, action, pluginId } = plan;
    if (action === "install" && cli === "agy") { validateAgySource(pluginId); return; } // still canonical (no symlink swapped in)
    if (action === "install") {
      const items = await catalogItems(); // may re-read the directory (bumps catalogRev when it changed)
      const a = (state[cli].available || []).find((x) => x.pluginId === pluginId);
      if (!a) throw new PluginError("the plugin is no longer in the available catalog", 409);
      if ((a.sha || null) !== (plan.sha || null)) throw new PluginError("the plugin changed since you reviewed it — review it again", 409);
      if (plan.catalogRev !== catalogRev) throw new PluginError("the plugin catalog changed since you reviewed it — review it again", 409, { code: "CATALOG_CHANGED" });
      const cat = items.find((it) => it.cli === cli && it.pluginId === pluginId) || null;
      const now2 = entrySnapshot(cat, a); const was = plan.snapshot || {};
      for (const k of ["repoUrl", "version", "sha", "reviewTier"]) if ((now2[k] ?? null) !== (was[k] ?? null)) throw new PluginError("the plugin changed since you reviewed it — review it again", 409, { code: "CATALOG_CHANGED" });
      return;
    }
    if (![...state[cli].installed, ...state[cli].builtin].some((p) => p.id === pluginId)) throw new PluginError("the plugin is no longer installed", 409);
  }

  function mutationArgv(cli, action, target, flags, acceptSha = null) {
    if (cli === "claude") {
      if (action === "install") return ["plugin", "install", target, "-s", "user", "--json", ...(acceptSha ? ["--accept-command", acceptSha] : [])];
      return ["plugin", action, target];
    }
    const verb = cli === "codex" ? (action === "install" ? "add" : "remove") : action;
    return ["plugin", verb, target, ...(flags?.json ? ["--json"] : [])];
  }

  /** Step 2: run the plan under the CLI lock, hand back a declared command for approval, re-probe and verify. */
  async function applyMutation({ planToken = null, acceptCommandToken = null } = {}) {
    prune();
    let plan; let acceptSha = null;
    if (acceptCommandToken) {
      const a = accepts.get(String(acceptCommandToken));
      accepts.delete(String(acceptCommandToken)); // single use
      if (!a) throw new PluginError("command approval expired — plan the install again", 410);
      plan = a.plan; acceptSha = a.sha256;
    } else {
      plan = plans.get(String(planToken || ""));
      plans.delete(String(planToken || "")); // single use
      if (!plan) throw new PluginError("plan expired or already used — review it again", 410);
    }
    const { cli, action, pluginId } = plan;
    // revalidate against the CURRENT snapshot (the catalog may have changed since the plan) — again under the lock below
    await revalidatePlan(plan);
    if (!(cli === "agy" && action === "install")) validatePluginTarget(pluginId);
    const flags = cli === "claude" ? null : await detectFlags(cli);
    const before = [...state[cli].installed, ...state[cli].builtin].find((p) => p.id === pluginId) || null;
    const beforeIds = new Set(state[cli].installed.map((p) => p.id));
    if (!cliLock || typeof cliLock.withLock !== "function") throw new PluginError("CLI lock unavailable", 500);
    const out = await cliLock.withLock(cli, { op: "plugin-mutation", label: `${action} ${pluginId}`.slice(0, 120) }, async () => {
      state[cli].gen++; // a probe started before this mutation can never overwrite its result
      const exe = (await resolveCli(cli))?.path || null;
      if (!exe) return { ok: false, status: "failed", error: "CLI not found" };
      // last check right before spawning (initial install AND the --accept-command retry): 409 if anything moved
      await revalidatePlan(plan);
      const argv = mutationArgv(cli, action, pluginId, flags, acceptSha);
      const res = await exec(exe, argv, { timeout: MUTATION_TIMEOUT_MS, maxBuffer: MUTATION_MAX_BUFFER, ...(childEnv(cli) ? { env: childEnv(cli) } : {}) });
      const last = parseLastJsonLine(res.stdout); // parsed even on a nonzero exit
      const shown = last && typeof last === "object" ? last.shownCommand : null;
      if (cli === "claude" && action === "install" && !acceptSha && shown && typeof shown === "object") {
        // never an approval token without the COMPLETE verbatim command text (no truncation, no newline collapse)
        const text = shownCommandText(typeof shown.command === "string" ? shown.command : shown.text);
        if (!text || !SHA256_RE.test(String(shown.sha256 || ""))) {
          return { ok: false, status: "failed", cli, action, target: pluginId, exitOk: Boolean(res.ok), message: "The plugin declared a command that cannot be shown in full (missing, empty or larger than 16 KiB), so it cannot be approved. Nothing was approved." };
        }
        const token = crypto.randomBytes(24).toString("base64url");
        const command = { text, sha256: String(shown.sha256).toLowerCase() };
        accepts.set(token, { plan, sha256: command.sha256, command, expiresAt: now() + ACCEPT_TTL_MS });
        return { ok: false, status: "needs_command_approval", command, acceptCommandToken: token, cli, action, target: pluginId };
      }
      // always re-probe under the lock before reporting
      const probe = exe ? await probeInstalled(cli, exe, { underLock: true }) : { ok: false };
      const s = state[cli];
      if (probe.ok) { s.installed = probe.installed; s.builtin = probe.builtin; s.installedOk = true; s.probedAt = now(); s.status = "fresh"; s.error = null; s.rev++; catalogRev++; }
      const after = probe.ok ? [...probe.installed, ...probe.builtin].find((p) => p.id === pluginId) || null : null;
      let status;
      if (!probe.ok) status = res.ok ? "unverified" : "failed";
      else if (action === "install") status = after ? (before ? "unchanged" : "verified") : "failed";
      else if (action === "uninstall") status = !after ? "verified" : "failed";
      else if (action === "enable" || action === "disable") status = after && after.enabled === (action === "enable") ? (before && before.enabled === after.enabled ? "unchanged" : "verified") : "failed";
      else status = after ? (before && after.version && before.version !== after.version ? "verified" : "unchanged") : "failed";
      if (cli === "agy" && action === "install" && probe.ok) status = probe.installed.some((p) => !beforeIds.has(p.id)) ? "verified" : (res.ok ? "unchanged" : "failed");
      const message = str(last?.message || last?.error || (res.ok ? "" : res.stderr || res.error), 400);
      return { ok: status === "verified" || (status === "unchanged" && res.ok), status, cli, action, target: pluginId, exitOk: Boolean(res.ok), ...(message ? { message } : {}), ...(after ? { installed: after } : {}) };
    });
    if (out.status !== "needs_command_approval") {
      persist();
      try { extChanged?.(); } catch { /* cache invalidation is best effort */ }
      notify(cli);
    }
    return out;
  }

  return Object.freeze({
    refresh, markStale, installedSnapshot, shelves, catalog, item, planMutation, applyMutation, detectFlags,
    status: freshness,
    _state: state, // tests only (read)
  });
}
