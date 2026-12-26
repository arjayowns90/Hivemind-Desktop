// docs/DESIGN_RULES.md as data (single parser for the guard suite AND the worker prompt builder).
//
// Shared contract: `## Mechanism: <Name>` sections; every rule is `### <RULE-ID>: <Title>` followed by
// `- Applies-To:` (comma-separated path globs), `- Guard:` (`<guard-file-stem>:<check-id>` or `MANUAL`), `- Rule:` and
// optional `- Safe-Wrapper:` and `- Exceptions:` lines. At most MANUAL_CAP rules may be MANUAL.
// v2.9.0: `- Exceptions:` = "`predicate_id` (what is allowed); `other_id` (...)". Rules of EXCEPTIONS_REQUIRED_RE must have one.
//
// Exposes:
//  - parseDesignRules(text) / validateDesignRules(parsed)          (doc_sync guard + tests)
//  - resolveDesignRulesForTask({ projectPath, item })            (worker prompt builder: only the matching rules)
//  - checkFixGuardGate(results, { projectPath })                  (completion audit for `fix` bees)
import fs from "node:fs";
import path from "node:path";

export const DESIGN_RULES_DOC = "docs/DESIGN_RULES.md";
export const GUARDS_DIR = "tests/guards";
export const MANUAL_CAP = 5;
export const GUARD_ID_RE = /^[a-z0-9_]+:[a-z0-9][a-z0-9-]*$/;
/** Rules that are never absolute: they name their exceptions (MTH-01). */
export const EXCEPTIONS_REQUIRED_RE = /^(?:WRK-23|MTH-\d+)$/;
const EXCEPTION_RE = /^`([a-z][a-z0-9_]{2,63})`\s*(?:\([^()]+\))?$/;
export const NO_NEW_GUARD_MARK = "NO_NEW_GUARD_REASON:";
const NO_NEW_GUARD_RE = /NO_NEW_GUARD_REASON:[ \t]*([^\r\n]*)/;

/** Bee task types that edit code and therefore get design rules in their brief. */
export const RULE_TASK_TYPES = Object.freeze(["code", "fix", "build", "test", "boilerplate"]);

/** Plain task-text keywords that pull in a whole mechanism (word-boundary, case-insensitive). */
export const MECHANISM_KEYWORDS = Object.freeze({
  "Windows & GPU": ["webview2", "webview", "gpu", "dwm", "hwnd", "win32", "compositor", "compositing", "transparent window", "flicker", "glitch", "black screen", "popout", "backdrop-filter", "will-change", "pinch"],
  "Menus & Overlays": ["menu", "menus", "context menu", "popover", "overlay", "overlays", "tooltip", "tooltips", "toast", "airspace", "modal", "dock-head", "browser bar", "chevron", "divider", "dividers"],
  "Background Commands": ["spawn", "child process", "subprocess", "console window", "conhost", "powershell", "cmd.exe", "execfile", "windowshide", "creation_flags", "create_no_window"],
  Audio: ["audio", "volume mixer", "sound", "audio session"],
  "Startup & Updates": ["splash", "startup", "boot", "updater", "update installer", "installer", "nsis", "handoff", "reveal", "auto-update"],
  Settings: ["setting", "settings", "hardware acceleration", "aspect ratio", "layout profile", "preferences"],
  Workers: ["orchestrator", "worker prompt", "worker brief", "completion gate", "completion audit", "guard suite", "design rules", "design_rules", "run_guards", "queen bee", "worktree", "worktrees"],
  "Hive Studio": ["hive studio", "department lead", "department leads", "pollen queue", "wax seal", "scoped snapshot", "scoped snapshots"],
  "Production Methods": ["production contract", "production gate", "production method", "proof seal", "placeholder art", "method contract", "methods.json"],
  "Honey Climb": ["honey climb", "ever-buzz", "climb spec"],
  Telemetry: ["telemetry", "usage bar", "usage bars", "live usage", "usage window", "usage windows"],
  "App Actions": ["app action", "app actions", "action card", "action cards", "app_lookup", "app_actions", "app setting registry", "ask queen bee"],
  "Media Studio": ["media studio", "storyboard", "comfyui", "higgsfield", "motion sketch", "spend gate", "gpu lease"],
  "Model Catalog": ["model catalog", "models.json", "model picker", "agy models", "model refresh", "seat model", "model pin", "model pins"],
  "Data & Isolation": ["backup", "restore", "compact", "compaction", "shutdown", "flush", "vault", "browser-data", "browser import", "private tab", "incognito", "autofill", "diff comment", "draft", "planned.md"],
});

const MAX_RULES = 16;
const MAX_BLOCK_CHARS = 4000;

// ------------------------------------------------------------------------------------------------ parsing

const clean = (s) => String(s || "").replace(/`/g, "").trim();

/**
 * Parse the doc. Returns { mechanisms: [{ name, rules }], rules: [{ id, title, mechanism, appliesTo, guard, manual,
 * rule, safeWrapper, exceptions: [predicate id] | null, line }], errors: [string] } (errors = structural problems found while reading).
 */
export function parseDesignRules(text) {
  const lines = String(text || "").replace(/\r\n?/g, "\n").split("\n");
  const mechanisms = [];
  const rules = [];
  const errors = [];
  let mech = null;
  let rule = null;
  let fence = false;
  lines.forEach((raw, i) => {
    if (/^\s*```/.test(raw)) { fence = !fence; return; }
    if (fence) return;
    const m = /^##\s+Mechanism:\s*(.+?)\s*$/.exec(raw);
    if (m) { mech = { name: m[1], rules: [] }; mechanisms.push(mech); rule = null; return; }
    if (/^##\s/.test(raw)) { mech = null; rule = null; return; }
    const h = /^###\s+([A-Z][A-Z0-9]*-[0-9][A-Za-z0-9]*):\s*(.+?)\s*$/.exec(raw);
    if (h) {
      rule = { id: h[1], title: h[2], mechanism: mech ? mech.name : "", appliesTo: [], guard: "", manual: false, rule: "", safeWrapper: "", exceptions: null, exceptionsText: "", line: i + 1 };
      if (!mech) errors.push(`line ${i + 1}: rule ${h[1]} is outside a '## Mechanism:' section`);
      else mech.rules.push(rule);
      rules.push(rule);
      return;
    }
    if (/^###\s/.test(raw)) {
      if (mech) errors.push(`line ${i + 1}: heading is not '### <RULE-ID>: <Title>': ${raw.trim().slice(0, 80)}`);
      rule = null;
      return;
    }
    if (!rule) return;
    const md = /^\s*(?:[-*]\s+)?(?:\*\*)?(Applies-To|Guard|Rule|Safe-Wrapper|Exceptions)(?:\*\*)?:\s*(.*)$/i.exec(raw);
    if (!md) return;
    const key = md[1].toLowerCase();
    const value = md[2].trim();
    if (key === "applies-to") rule.appliesTo = value.split(",").map(clean).filter(Boolean);
    else if (key === "guard") { rule.guard = clean(value); rule.manual = /^MANUAL$/i.test(rule.guard); }
    else if (key === "rule") rule.rule = value;
    else if (key === "exceptions") {
      if (rule.exceptions) errors.push(`${rule.id}: two Exceptions lines`);
      const parts = value.split(";").map((s) => s.trim().replace(/\.$/, "")).filter(Boolean); const ids = parts.map((s) => EXCEPTION_RE.exec(s)?.[1] || null);
      if (!parts.length || ids.includes(null)) errors.push(`${rule.id}: Exceptions must be "\`predicate_id\` (what is allowed); ..."`);
      rule.exceptions = ids.filter(Boolean); rule.exceptionsText = value;
    }
    else rule.safeWrapper = value;
  });
  return { mechanisms, rules, errors };
}

/** Contract checks: unique ids, required fields, guard id format, MANUAL cap, exceptions (predicates = the known ids). Returns { errors, manualCount }. */
export function validateDesignRules(parsed, { manualCap = MANUAL_CAP, predicates = null } = {}) {
  const errors = [...(parsed?.errors || [])];
  const rules = parsed?.rules || [];
  if (!rules.length) errors.push("no rules found (expected '### <RULE-ID>: <Title>' under '## Mechanism:' sections)");
  const seen = new Set();
  for (const r of rules) {
    if (seen.has(r.id)) errors.push(`${r.id}: duplicate rule id`);
    seen.add(r.id);
    if (!r.appliesTo.length) errors.push(`${r.id}: missing Applies-To`);
    if (!r.guard) errors.push(`${r.id}: missing Guard`);
    else if (!r.manual && !GUARD_ID_RE.test(r.guard)) errors.push(`${r.id}: Guard '${r.guard}' is not '<guard-file-stem>:<check-id>' or MANUAL`);
    if (!r.rule) errors.push(`${r.id}: missing Rule`);
    if (EXCEPTIONS_REQUIRED_RE.test(r.id) && !r.exceptions?.length) errors.push(`${r.id}: missing Exceptions`);
    for (const x of r.exceptions || []) if (predicates && !predicates.includes(x)) errors.push(`${r.id}: unknown exception '${x}' (server/methods.mjs PREDICATES)`);
  }
  const manualCount = rules.filter((r) => r.manual).length;
  if (manualCount > manualCap) errors.push(`${manualCount} MANUAL rules (cap ${manualCap})`);
  return { errors, manualCount };
}

// ------------------------------------------------------------------------------------------------ matching

/** Repo-style path: forward slashes, no leading ./, no trailing /, lower case. */
export function normalizeRulePath(p) {
  return String(p || "").trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "").replace(/\/{2,}/g, "/").toLowerCase();
}

const reCache = new Map();
/** Glob -> anchored RegExp (`**` any depth, `*` one segment, `?` one char). */
export function globToRegExp(glob) {
  const g = normalizeRulePath(glob);
  if (reCache.has(g)) return reCache.get(g);
  let out = "";
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === "*" && g[i + 1] === "*") {
      if (g[i + 2] === "/") { out += "(?:.*/)?"; i += 2; } else { out += ".*"; i += 1; }
    } else if (c === "*") out += "[^/]*";
    else if (c === "?") out += "[^/]";
    else out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  const re = new RegExp(`^${out}$`);
  reCache.set(g, re);
  return re;
}

const literalPrefix = (glob) => { const g = normalizeRulePath(glob); const i = g.search(/[*?]/); return i < 0 ? g : g.slice(0, i); };

/**
 * True when a touched path (file or folder, repo-relative or absolute) falls under an Applies-To glob. Absolute paths
 * are tried at every segment boundary, a folder claim matches the rules for files inside it, and a bare file name
 * matches a glob whose last segment is that exact name.
 */
export function pathMatchesGlob(p, glob) {
  const n = normalizeRulePath(p);
  if (!n) return false;
  const re = globToRegExp(glob);
  const prefix = literalPrefix(glob);
  const segs = n.split("/");
  for (let i = 0; i < segs.length; i++) {
    const s = segs.slice(i).join("/");
    if (!s || /^[a-z]:$/.test(s)) continue;
    if (re.test(s)) return true;
    if (prefix && (prefix === s || prefix.startsWith(`${s}/`))) return true; // a folder claim covers the files inside
  }
  if (!n.includes("/")) {
    const last = normalizeRulePath(glob).split("/").pop();
    if (last && !/[*?]/.test(last) && last === n) return true;
  }
  return false;
}

const PATH_TOKEN_RE = /(?<![\w])(?:[A-Za-z]:)?[\w.\-]*(?:[\\/][\w.\-*]+)+|[\w\-]+\.(?:mjs|cjs|js|rs|css|html|json|md|nsh|nsi|toml|ps1)\b/g;
/** File / folder paths mentioned in free text (relative, absolute or a bare file name with a code extension). */
export function extractPaths(text) {
  const out = new Set();
  const noUrls = String(text || "").replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, " "); // URLs are never project files
  for (const m of noUrls.matchAll(PATH_TOKEN_RE)) {
    const t = m[0].replace(/[.,;:)]+$/, "");
    if (t.length > 1) out.add(t);
  }
  return [...out];
}

const kwCache = new Map();
function keywordRe(word) {
  if (!kwCache.has(word)) kwCache.set(word, new RegExp(`(?:^|[^a-z0-9_])${word.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:$|[^a-z0-9_])`, "i"));
  return kwCache.get(word);
}

/** Mechanism names whose keywords appear in the text. */
export function mechanismsForText(text, keywords = MECHANISM_KEYWORDS) {
  const t = String(text || "");
  return Object.keys(keywords).filter((name) => keywords[name].some((w) => keywordRe(w).test(t)));
}

/**
 * Pick the rules that apply to a task. paths = owned / mentioned files and folders, text = task text.
 * Returns { rules, mode: "path" | "keyword" | "mixed" | "fallback", byPath: Set<id>, mechanisms: string[] }.
 */
export function matchRules(parsed, { paths = [], text = "" } = {}) {
  const rules = parsed?.rules || [];
  const byPath = new Set();
  for (const r of rules) if (paths.some((p) => r.appliesTo.some((g) => pathMatchesGlob(p, g)))) byPath.add(r.id);
  const mechs = mechanismsForText(text);
  const byKw = new Set(rules.filter((r) => mechs.includes(r.mechanism)).map((r) => r.id));
  const ids = new Set([...byPath, ...byKw]);
  if (!ids.size) return { rules: [], mode: "fallback", byPath, mechanisms: mechs };
  let picked = rules.filter((r) => ids.has(r.id));
  if (picked.length > MAX_RULES) picked = [...picked.filter((r) => byPath.has(r.id)), ...picked.filter((r) => !byPath.has(r.id))].slice(0, MAX_RULES).sort((a, b) => rules.indexOf(a) - rules.indexOf(b));
  const mode = byPath.size && byKw.size ? "mixed" : byPath.size ? "path" : "keyword";
  return { rules: picked, mode, byPath, mechanisms: mechs };
}

// ------------------------------------------------------------------------------------------------ prompt block

const FIX_GATE_LINE = `Fix gate: if this bug class can come back, add or extend its rule in ${DESIGN_RULES_DOC} and a check in ${GUARDS_DIR}/; for a one-off, non-reusable fix end your final report with \`${NO_NEW_GUARD_MARK} <why>\`.`;

/** Compact brief block for the matched rules (or the short fallback pointer). Plain text, hard-capped. */
export function formatDesignRulesBlock(match, { taskType = "code", mechanisms = [] } = {}) {
  const lines = [];
  if (match?.rules?.length) {
    lines.push(`## Design rules for this task (auto-selected from ${DESIGN_RULES_DOC} — follow them before editing)`);
    for (const r of match.rules) {
      lines.push(`- ${r.id} ${r.title}: ${r.rule}${r.manual ? " [manual check]" : ` [guard ${r.guard}]`}`);
      if (r.safeWrapper) lines.push(`  Safe wrapper: ${r.safeWrapper}`);
      if (r.exceptionsText) lines.push(`  Exceptions (only the server or the user grants them): ${r.exceptionsText}`);
    }
  } else {
    const names = mechanisms.length ? mechanisms.join(", ") : "Windows & GPU, Menus & Overlays, Background Commands, Audio, Startup & Updates, Settings, Workers, Data & Isolation";
    lines.push(`## Design rules (${DESIGN_RULES_DOC})`);
    lines.push(`No mechanism rule matched your files. Before touching ${names} code, read that '## Mechanism:' section first.`);
  }
  lines.push("Before finishing: run `node scripts/run_guards.mjs` (must exit 0).");
  if (taskType === "fix") lines.push(FIX_GATE_LINE);
  let out = lines.join("\n");
  if (out.length > MAX_BLOCK_CHARS) {
    const tail = lines.slice(-(taskType === "fix" ? 2 : 1)).join("\n");
    const head = out.slice(0, MAX_BLOCK_CHARS - tail.length - 40);
    out = `${head.slice(0, head.lastIndexOf("\n"))}\n- …(more rules in ${DESIGN_RULES_DOC})\n${tail}`;
  }
  return out;
}

const docCache = new Map(); // abs doc path -> { mtimeMs, size, parsed }

/** Parsed doc for a project folder (cached by mtime + size), or null when the project has no design rules doc. */
export function loadDesignRules(projectPath, { fsImpl = fs } = {}) {
  if (!projectPath) return null;
  const file = path.join(String(projectPath), DESIGN_RULES_DOC);
  let st;
  try { st = fsImpl.statSync(file); } catch { return null; }
  const hit = docCache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.parsed;
  let parsed;
  try { parsed = parseDesignRules(fsImpl.readFileSync(file, "utf8")); } catch { return null; }
  docCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, parsed });
  return parsed;
}

/**
 * The design-rules block for one bee. Only code-editing bees (RULE_TASK_TYPES, not read-only / scout) get one; a
 * project without docs/DESIGN_RULES.md gets nothing. Returns { block, ruleIds, mode } (block "" = add nothing).
 */
export function resolveDesignRulesForTask({ projectPath = null, item = {}, parsed = undefined, fsImpl = fs } = {}) {
  const none = { block: "", ruleIds: [], mode: "none" };
  if (!item || item.readOnly === true || item.role === "scout") return none;
  const taskType = String(item.taskType || "code");
  if (!RULE_TASK_TYPES.includes(taskType)) return none;
  const doc = parsed === undefined ? loadDesignRules(projectPath, { fsImpl }) : parsed;
  if (!doc || !doc.rules?.length) return none;
  const text = [item.name, item.task, item.contract].filter((x) => typeof x === "string").join("\n");
  const owns = Array.isArray(item.owns) ? item.owns.map(String) : [];
  const match = matchRules(doc, { paths: [...owns, ...extractPaths(text)], text });
  return { block: formatDesignRulesBlock(match, { taskType, mechanisms: doc.mechanisms.map((m) => m.name) }), ruleIds: match.rules.map((r) => r.id), mode: match.mode };
}

// ------------------------------------------------------------------------------------------------ completion gate

const filePathOf = (f) => normalizeRulePath(typeof f === "string" ? f : f?.path);

/** True for a change that adds regression protection: the rules doc or anything under tests/guards/. */
export function isRegressionProtectionFile(f) {
  const p = filePathOf(f);
  return p === DESIGN_RULES_DOC.toLowerCase() || p.startsWith(`${GUARDS_DIR}/`);
}

/** The `NO_NEW_GUARD_REASON: <why>` text a bee gave, or "" (an empty reason does not count). */
export function noNewGuardReason(text) {
  const m = NO_NEW_GUARD_RE.exec(String(text || ""));
  const why = m ? m[1].replace(/[`*_]+$/g, "").trim() : "";
  return why.replace(/^<why>$/i, "");
}

/**
 * v2.1.7 completion gate for `fix` bees. Applies only when the project has docs/DESIGN_RULES.md. Each finished fix
 * bee must have changed docs/DESIGN_RULES.md or tests/guards/ (its worktree diff, else the whole batch's changed
 * files) or given `NO_NEW_GUARD_REASON: <why>`. Returns { applies, gaps, waived, satisfied } — never throws.
 */
export function checkFixGuardGate(results, { projectPath = null, batchFiles = null, exists = fs.existsSync, textOf = (r) => r?.text } = {}) {
  const out = { applies: false, gaps: [], waived: [], satisfied: [] };
  let has = false;
  try { has = Boolean(projectPath) && exists(path.join(String(projectPath), DESIGN_RULES_DOC)); } catch { has = false; }
  if (!has) return out;
  out.applies = true;
  for (const r of Array.isArray(results) ? results : []) {
    if (!r || r.item?.taskType !== "fix" || r.item?.readOnly === true) continue;
    if (r.blocked || r.userStopped || r.stopped || r.ok === false) continue;
    const who = { workerId: r.workerId || null, name: r.name || r.workerId || "fix bee" };
    const own = Array.isArray(r.diffStat?.files) ? r.diffStat.files : null;
    const files = own || (Array.isArray(batchFiles) ? batchFiles : null);
    const touched = (files || []).filter(isRegressionProtectionFile).map(filePathOf);
    if (touched.length) { out.satisfied.push({ ...who, files: touched }); continue; }
    const why = noNewGuardReason(textOf(r));
    if (why) { out.waived.push({ ...who, reason: why.slice(0, 200) }); continue; }
    out.gaps.push({ ...who, filesKnown: Boolean(files) });
  }
  return out;
}

/** Review lines for the gate (empty when nothing is missing). */
export function formatFixGuardGateLines(gate) {
  const lines = [];
  for (const g of gate?.gaps || []) {
    lines.push(`- MISSING REGRESSION GUARD: fix bee ${g.name} changed neither ${DESIGN_RULES_DOC} nor ${GUARDS_DIR}/ and gave no ${NO_NEW_GUARD_MARK} note${g.filesKnown ? "" : " (its changed files were not visible)"}`);
  }
  for (const w of gate?.waived || []) lines.push(`- no new guard (${w.name}): ${w.reason}`);
  return lines;
}
