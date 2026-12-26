// Plugins, Skills, Rules, MCP manager and Cross-CLI plugin bridges. Zero external dependencies.
// Every filesystem root (home folder, data folder, active project) is injectable so tests run fully isolated.
//
// SECURITY: MCP environment variable values and header / bearer token values are NEVER returned by any function that
// feeds the HTTP API — they are replaced by MASK ("••••"). Keys stay visible. Bridges never write MASK anywhere and never
// overwrite an existing server definition in a target CLI config; every modified config gets a timestamped .bak first.
//
// Owns: skills, rule files, MCP servers and UI themes of this PC: finding them, showing them safely, copying them between CLIs.
// Does NOT own: plugins of the CLIs (cli_plugins.mjs), sandboxed v2 plugins (plugins.mjs), the on and off switches (state_store.mjs).
// Data flow: folders and config files -> records -> snapshot for the UI and a short summary for prompts. Bridge: plan -> apply.
// Partners: orchestrator.mjs (rules and skills in prompts), index.mjs (routes, MCP file for bees), cli_plugins.mjs, extensions_panel.js.
// Rules: PLG-03, PLG-04, DAT-04, DAT-05. Secret values are masked before they leave this file.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execHiddenAsync } from "./subprocess.mjs";
import { isPaidMcpDef, paidClaudeServers, paidMcpDenyNames } from "./paid_mcp.mjs"; // v2.11.0 (MED-05)

// ==== Limits, name patterns and defaults ====
export const MASK = "••••";
export const SKILL_BODY_CAP = 16 * 1024;
export const PLUGIN_CSS_MAX = 512 * 1024;
const SKILL_FILE_MAX = 256 * 1024;
const PLUGIN_COPY_MAX_FILES = 400;
const PLUGIN_COPY_MAX_BYTES = 8 * 1024 * 1024;
export const GITHUB_URL_RE = /^https:\/\/github\.com\/(?!\.+(?:\/|$))[A-Za-z0-9._-]+\/(?!\.+(?:\.git)?$)[A-Za-z0-9._-]+(?:\.git)?$/;
export const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const MCP_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const SECRET_NAME_RE = /token|secret|passw|pwd|api[-_]?key|apikey|auth|bearer|cred|cookie|session|private|access[-_]?key|client[-_]?secret|(?:^|[-_])key$/i;
export const BRIDGE_TARGETS = Object.freeze(["antigravity", "claude", "codex", "qwen", "copilot"]);
export const BUILTIN_SLASH_TOKENS = Object.freeze(["g", "o", "a", "f", "n", "q", "c", "l", "d", "oc", "low", "med", "high", "extra"]);

export const DEFAULT_EXTENSIONS = Object.freeze({ disabledSkills: Object.freeze([]), disabledRules: Object.freeze([]), disabledMcp: Object.freeze([]), enabledPlugins: Object.freeze([]) });
const EXT_LISTS = ["disabledSkills", "disabledRules", "disabledMcp", "enabledPlugins"];
const EXT_ID_RE = /^[\w:./@+-]{1,200}$/;

// ==== On and off lists ====

/** Bring a stored settings.extensions value onto the current shape (never throws). */
export function normalizeExtensions(v) {
  const out = {};
  for (const k of EXT_LISTS) {
    const list = Array.isArray(v?.[k]) ? v[k] : [];
    out[k] = [...new Set(list.filter((x) => typeof x === "string" && EXT_ID_RE.test(x)))].slice(0, 2000);
  }
  return out;
}

const KIND_LIST = { skill: ["disabledSkills", false], rule: ["disabledRules", false], mcp: ["disabledMcp", false], plugin: ["enabledPlugins", true] };

/** Return a new extensions settings object with one item toggled. Throws on a bad kind / id. */
export function toggleExtension(ext, { kind, id, enabled } = {}) {
  const spec = KIND_LIST[kind];
  if (!spec) throw new Error("kind must be one of skill, rule, mcp, plugin");
  if (typeof id !== "string" || !EXT_ID_RE.test(id)) throw new Error("invalid id");
  if (typeof enabled !== "boolean") throw new Error("enabled must be true or false");
  const [list, isAllowList] = spec;
  const out = normalizeExtensions(ext);
  const want = isAllowList ? enabled : !enabled; // allow-list holds enabled ids, deny-lists hold disabled ids
  const set = new Set(out[list]);
  if (want) set.add(id); else set.delete(id);
  out[list] = [...set];
  return out;
}

// ==== Small parsers — frontmatter and the part of TOML that configs use ====

/** Parse a leading YAML frontmatter block (`---` ... `---`): flat `key: value` pairs, quotes, block scalars. */
export function parseFrontmatter(text) {
  const s = String(text || "").replace(/^﻿/, "");
  const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(s);
  if (!m) return { attrs: {}, body: s };
  const attrs = {};
  const lines = m[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(lines[i]);
    if (!kv) continue;
    const key = kv[1];
    let val = kv[2].trim();
    if (/^[>|][+-]?$/.test(val)) { // block scalar
      const parts = [];
      while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]) || lines[i + 1].trim() === ""))
        parts.push(lines[++i].trim());
      val = val.startsWith(">") ? parts.join(" ").replace(/\s+/g, " ").trim() : parts.join("\n").trim();
    } else if (/^"(.*)"$/.test(val)) {
      try { val = JSON.parse(val); } catch { val = val.slice(1, -1); }
    } else if (/^'(.*)'$/.test(val)) {
      val = val.slice(1, -1).replace(/''/g, "'");
    } else {
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1]) && !/^\s+-\s/.test(lines[i + 1]))
        val += ` ${lines[++i].trim()}`; // folded plain scalar
      val = val.replace(/\s+#.*$/, "");
    }
    if (typeof val === "string" && val.length <= 4000) attrs[key] = val;
  }
  return { attrs, body: s.slice(m[0].length) };
}

/** Minimal TOML value parser (strings, numbers, booleans, arrays, inline tables). */
function parseTomlValue(src) {
  let i = 0;
  const ws = () => { while (i < src.length && /[ \t\r\n]/.test(src[i])) i++; };
  const val = () => {
    ws();
    const c = src[i];
    if (c === '"') {
      if (src.startsWith('"""', i)) {
        const end = src.indexOf('"""', i + 3);
        const v = src.slice(i + 3, end < 0 ? src.length : end);
        i = end < 0 ? src.length : end + 3;
        return v.replace(/^\r?\n/, "");
      }
      let out = "";
      i++;
      while (i < src.length && src[i] !== '"') {
        if (src[i] === "\\") {
          const n = src[i + 1];
          const map = { n: "\n", t: "\t", r: "\r", '"': '"', "\\": "\\", b: "\b", f: "\f" };
          if (n === "u" || n === "U") {
            const len = n === "u" ? 4 : 8;
            out += String.fromCodePoint(parseInt(src.slice(i + 2, i + 2 + len), 16) || 0x3f);
            i += 2 + len;
            continue;
          }
          out += map[n] ?? n;
          i += 2;
          continue;
        }
        out += src[i++];
      }
      i++;
      return out;
    }
    if (c === "'") {
      if (src.startsWith("'''", i)) {
        const end = src.indexOf("'''", i + 3);
        const v = src.slice(i + 3, end < 0 ? src.length : end);
        i = end < 0 ? src.length : end + 3;
        return v.replace(/^\r?\n/, "");
      }
      const end = src.indexOf("'", i + 1);
      const v = src.slice(i + 1, end < 0 ? src.length : end);
      i = end < 0 ? src.length : end + 1;
      return v;
    }
    if (c === "[") {
      i++;
      const arr = [];
      for (;;) {
        ws();
        if (src[i] === "#") {
          while (i < src.length && src[i] !== "\n") i++;
          continue;
        }
        if (src[i] === "]" || i >= src.length) {
          i++;
          break;
        }
        arr.push(val());
        ws();
        if (src[i] === ",") i++;
      }
      return arr;
    }
    if (c === "{") {
      i++;
      const obj = Object.create(null);
      for (;;) {
        ws();
        if (src[i] === "}" || i >= src.length) {
          i++;
          break;
        }
        const km = /^("(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_.-]+)\s*=\s*/.exec(src.slice(i));
        if (!km) {
          i = src.length;
          break;
        }
        i += km[0].length;
        obj[safeTomlKey(unquoteKey(km[1]))] = val();
        ws();
        if (src[i] === ",") i++;
      }
      return obj;
    }
    const m = /^[^,\]}\r\n#]+/.exec(src.slice(i));
    const raw = (m ? m[0] : "").trim();
    i += m ? m[0].length : 1;
    if (raw === "true") return true; if (raw === "false") return false;
    if (/^[+-]?\d[\d_]*(\.\d+)?([eE][+-]?\d+)?$/.test(raw)) return Number(raw.replace(/_/g, ""));
    return raw;
  };
  const v = val();
  return { value: v, rest: src.slice(i) };
}
function unquoteKey(k) {
  if (k.startsWith('"')) { try { return JSON.parse(k); } catch { return k.slice(1, -1); } }
  if (k.startsWith("'")) return k.slice(1, -1);
  return k;
}
const FORBIDDEN_TOML_KEYS = new Set(["__proto__", "constructor", "prototype"]);
function safeTomlKey(k) {
  if (FORBIDDEN_TOML_KEYS.has(k)) throw new Error(`forbidden TOML key: ${k}`);
  return k;
}
function splitTomlKey(k) {
  const parts = [];
  const re = /\s*("(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)\s*(?:\.|$)/g;
  let m;
  while ((m = re.exec(k)) && m[0]) parts.push(safeTomlKey(unquoteKey(m[1])));
  return parts;
}

/** Lightweight TOML reader: enough for `[mcp_servers.<name>]` / `[mcp_servers.<name>.env]` tables. */
export function parseToml(text) {
  const root = Object.create(null);
  let cur = root;
  let src = String(text || "").replace(/^﻿/, "");
  while (src.length) {
    const nl = src.indexOf("\n");
    const line = (nl < 0 ? src : src.slice(0, nl)).trim();
    if (!line || line.startsWith("#")) {
      src = nl < 0 ? "" : src.slice(nl + 1);
      continue;
    }
    const tm = /^\[\[?([^\]]+)\]\]?\s*(?:#.*)?$/.exec(line);
    if (tm) {
      cur = root;
      for (const part of splitTomlKey(tm[1])) {
        if (!cur[part] || typeof cur[part] !== "object" || Array.isArray(cur[part])) cur[part] = Object.create(null);
        cur = cur[part];
      }
      src = nl < 0 ? "" : src.slice(nl + 1);
      continue;
    }
    const km = /^\s*("(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_.-]+)\s*=\s*/.exec(src);
    if (!km) {
      src = nl < 0 ? "" : src.slice(nl + 1);
      continue;
    }
    const { value, rest } = parseTomlValue(src.slice(km[0].length));
    const keys = splitTomlKey(km[1]);
    let tgt = cur;
    for (const k of keys.slice(0, -1)) {
      if (!tgt[k] || typeof tgt[k] !== "object") tgt[k] = Object.create(null);
      tgt = tgt[k];
    }
    tgt[keys[keys.length - 1]] = value;
    const after = rest.indexOf("\n");
    src = after < 0 ? "" : rest.slice(after + 1);
  }
  return root;
}

const readText = (p, max = SKILL_FILE_MAX) => { try { const st = fs.statSync(p); if (!st.isFile() || st.size > max) return null; return fs.readFileSync(p, "utf8"); } catch { return null; } };
const readJson = (p) => {
  const t = readText(p, 16 * 1024 * 1024);
  if (t == null) return null;
  try { return JSON.parse(t.replace(/^﻿/, "")); } catch { return null; }
};
const listDirs = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => e.name).sort(); } catch { return []; } };
export const slugify = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);

/** Is `child` inside (or equal to) `parent` once both are fully resolved? */
export function isInside(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === "" || (!!rel && !rel.startsWith("..") && !path.isAbsolute(rel));
}

// ==== Skills — found per CLI, never through a link (PLG-04) ====

/** Every skills root with its source tag. plugin roots hold `<plugin>/skills/<skill>/SKILL.md`. */
export function skillRoots({ homeDir = os.homedir(), dataDir = null, projectPath = null } = {}) {
  const roots = [
    { source: "antigravity", dir: path.join(homeDir, ".gemini", "config", "skills"), plugin: false },
    { source: "antigravity-plugin", dir: path.join(homeDir, ".gemini", "config", "plugins"), plugin: true },
    { source: "claude-code", dir: path.join(homeDir, ".claude", "skills"), plugin: false },
    // v2.5.0: Codex user skills (`.system` and other dot-folders are skipped by listDirs)
    { source: "codex", dir: path.join(homeDir, ".codex", "skills"), plugin: false },
  ];
  if (projectPath) roots.push({ source: "project", dir: path.join(projectPath, ".claude", "skills"), plugin: false });
  if (projectPath) roots.push({ source: "project-agents", dir: path.join(projectPath, ".agents", "skills"), plugin: false });
  if (dataDir) roots.push({ source: "hmd-plugin", dir: path.join(dataDir, "plugins"), plugin: true });
  return roots;
}

const isLinkLike = (p) => { try { return fs.lstatSync(p).isSymbolicLink(); } catch { return true; } };
const realOrNull = (p) => {
  try { return fs.realpathSync.native ? fs.realpathSync.native(p) : fs.realpathSync(p); } catch { return null; }
};

/**
 * v2.5.0 (PLG-03): a SKILL.md is read only when neither the file nor its skill folder is a symlink / junction / reparse
 * point (`fs.lstatSync`) AND its canonical `fs.realpathSync` path stays inside the canonical skills root. Returns the
 * file path, or null (skipped) when anything escapes or cannot be verified.
 */
export function safeSkillFile(root, skillDir) {
  const file = path.join(skillDir, "SKILL.md");
  if (!root || !isInside(root, file) || isLinkLike(skillDir) || isLinkLike(file)) return null;
  try { if (!fs.lstatSync(skillDir).isDirectory() || !fs.lstatSync(file).isFile()) return null; } catch { return null; }
  const realRoot = realOrNull(root);
  const realFile = realOrNull(file);
  if (!realRoot || !realFile || !isInside(realRoot, realFile)) return null;
  return file;
}

/**
 * v2.5.0 (PLG-03): a Bridge skill destination (`<skillsDir>/<slug>/SKILL.md`) is written only when no EXISTING component
 * from the skills root down to the file is a symlink / junction, and the deepest existing ancestor's canonical realpath
 * stays inside the canonical skills root (or the root's own existing parent when the root is not created yet).
 */
export function safeBridgeDest(root, dest) {
  if (!root || !isInside(root, dest) || path.resolve(root) === path.resolve(dest)) return false;
  const chain = [];
  for (let p = path.resolve(dest); ; p = path.dirname(p)) {
    chain.push(p);
    if (p === path.resolve(root) || path.dirname(p) === p) break;
  }
  let deepest = null;
  for (const p of chain) {
    let st = null;
    try { st = fs.lstatSync(p); } catch { continue; }
    if (st.isSymbolicLink()) return false;
    if (!deepest) deepest = p;
  }
  if (!deepest) return true; // nothing exists yet below the root's parent chain we checked
  const realRoot = realOrNull(root);
  const realDeep = realOrNull(deepest);
  if (!realDeep) return false;
  if (realRoot) return isInside(realRoot, realDeep);
  const realParent = realOrNull(path.dirname(path.resolve(root)));
  return Boolean(realParent) && isInside(realParent, realDeep);
}

/** v2.5.0: deterministic short tag that keeps two folders slugifying to the same id (`a.b` vs `a-b`) apart. */
const folderTag = (folder) => crypto.createHash("sha256").update(String(folder), "utf8").digest("hex").slice(0, 8);

function skillRecord({ source, skillDir, folder, plugin, disabled, root }) {
  const file = safeSkillFile(root, skillDir);
  if (!file) return null;
  const text = readText(file);
  if (text == null) return null;
  const { attrs } = parseFrontmatter(text);
  const name = String(attrs.name || folder).trim().slice(0, 80) || folder;
  const slug = slugify(attrs.name || folder) || slugify(folder);
  if (!slug) return null;
  const id = `${source}:${plugin ? `${plugin}/` : ""}${slugify(folder) || slug}`;
  return { id, folder, slug, name, description: String(attrs.description || "").trim().slice(0, 500), source, plugin: plugin || null, path: file, enabled: !disabled.has(id), bytes: Buffer.byteLength(text) };
}

/** Discover SKILL.md skills from every root. Disabled ids come from settings.extensions.disabledSkills. */
export function discoverSkills({ homeDir = os.homedir(), dataDir = null, projectPath = null, extensions = DEFAULT_EXTENSIONS } = {}) {
  const disabled = new Set(normalizeExtensions(extensions).disabledSkills);
  const enabledPlugins = new Set(normalizeExtensions(extensions).enabledPlugins);
  const out = [];
  for (const r of skillRoots({ homeDir, dataDir, projectPath })) {
    if (!r.plugin) {
      for (const folder of listDirs(r.dir)) {
        const s = skillRecord({ source: r.source, skillDir: path.join(r.dir, folder), folder, disabled, root: r.dir });
        if (s) out.push(s);
      }
      continue;
    }
    for (const plugin of listDirs(r.dir)) {
      if (r.source === "hmd-plugin" && !enabledPlugins.has(plugin))
        continue; // a disabled HMD plugin contributes no skills
      const sd = path.join(r.dir, plugin, "skills");
      for (const folder of listDirs(sd)) {
        const s = skillRecord({ source: r.source, skillDir: path.join(sd, folder), folder, plugin, disabled, root: r.dir });
        if (s) out.push(s);
      }
    }
  }
  // v2.5.0: collision-resistant ids. A folder whose name already IS its slug keeps the historical id; any other folder
  // that would collide with it (`a.b` / `a b` vs `a-b`) gets a deterministic `+<8 hex>` folder tag (EXT_ID_RE-safe), so every id is unique.
  const byId = new Map();
  for (const s of out) {
    if (!byId.has(s.id)) byId.set(s.id, []);
    byId.get(s.id).push(s);
  }
  for (const group of byId.values()) {
    if (group.length < 2) continue;
    const keep = group.find((s) => s.folder === slugify(s.folder)) || null;
    for (const s of group) {
      if (s === keep) continue;
      s.id = `${s.id}+${folderTag(s.folder)}`;
      s.enabled = !disabled.has(s.id);
    }
  }
  for (const s of out) delete s.folder;
  return out;
}

// ==== Rules — project first, cuts are always named (DAT-05) ====
/** v1.2.15: Hivemind Desktop's own global rules file (<dataDir>/rules.md), highest priority. */
export const HMD_RULES_FILE = "rules.md";
/**
 * v1.2.15 / v2.4.2 (H5): cap of the rule text injected into the Queen's context (all files together, deduplicated).
 * 32K chars sits well inside every CLI's 64-256 KB single-turn byte cap (real profiles already passed the old 10K).
 */
export const RULES_TEXT_CAP = 32_000;
/**
 * v2.4.2 (H5): budget priority when rules do not fit. Project rules (AGENTS.md / CLAUDE.md) come FIRST, then the
 * Hivemind rules.md, then inherited global CLI rule files - so a big global file can never silently cut project rules.
 * (The text keeps discovery order; only the space is allocated by this priority.)
 */
export const RULE_SCOPE_PRIORITY = Object.freeze({ project: 0, global: 1, user: 2 });
/** Room reserved per file for an explicit truncation marker. */
const RULE_MARK_RESERVE = 200;
const rulePriority = (r) => RULE_SCOPE_PRIORITY[r?.scope] ?? (r?.source === "project" ? 0 : r?.source === "hivemind" ? 1 : 2);
/** `…[rules truncated: N chars omitted from <file>]` */
export const rulesTruncatedMarker = (n, file) => `…[rules truncated: ${Number(n).toLocaleString("en-US")} chars omitted from ${String(file || "rules").slice(0, 120)}]`;
/** v1.2.15: biggest rule file ever read (bigger files are skipped, never half-parsed into a prompt). */
export const RULE_FILE_MAX = 256 * 1024;

/** The global rule files other CLIs keep (read-only sources for the one-click import). */
export function globalRuleSources(homeDir = os.homedir()) {
  return [
    { id: "user:GEMINI.md", source: "antigravity", label: "Antigravity Global Rules", file: path.join(homeDir, ".gemini", "GEMINI.md") },
    { id: "user:CLAUDE.md", source: "claude-code", label: "Claude Code Global Rules", file: path.join(homeDir, ".claude", "CLAUDE.md") },
    { id: "user:AGENTS.md", source: "codex", label: "Codex Global Rules", file: path.join(homeDir, ".codex", "AGENTS.md") },
  ];
}

/**
 * Discover rule / memory files, highest priority first: <dataDir>/rules.md (Hivemind Desktop Global Rules),
 * <home>/.gemini/GEMINI.md, <home>/.claude/CLAUDE.md, <home>/.codex/AGENTS.md, then <project>/AGENTS.md and
 * <project>/CLAUDE.md. Disabled ids come from settings.extensions.disabledRules.
 */
export function discoverRules({ homeDir = os.homedir(), dataDir = null, projectPath = null, extensions = DEFAULT_EXTENSIONS } = {}) {
  const disabled = new Set(normalizeExtensions(extensions).disabledRules);
  const cands = [];
  if (dataDir) cands.push({ id: "hmd:rules.md", source: "hivemind", scope: "global", label: "Hivemind Desktop Global Rules", file: path.join(dataDir, HMD_RULES_FILE) });
  for (const g of globalRuleSources(homeDir)) cands.push({ ...g, scope: "user" });
  if (projectPath) {
    cands.push({ id: "project:AGENTS.md", source: "project", scope: "project", label: "Project AGENTS.md", file: path.join(projectPath, "AGENTS.md") });
    cands.push({ id: "project:CLAUDE.md", source: "project", scope: "project", label: "Project CLAUDE.md", file: path.join(projectPath, "CLAUDE.md") });
  }
  const out = [];
  for (const c of cands) {
    let st;
    try { st = fs.statSync(c.file); } catch { continue; }
    if (!st.isFile()) continue;
    out.push({ id: c.id, name: path.basename(c.file), label: c.label, source: c.source, scope: c.scope, path: c.file, bytes: st.size, enabled: !disabled.has(c.id) });
  }
  return out;
}

const normPara = (p) => p.replace(/\s+/g, " ").trim().toLowerCase();
/** v1.2.15: short structural paragraphs (---, *** , ``` fences, a bare heading mark) are never deduplicated. */
const isStructuralPara = (k) => k.length < 8 || /^(?:[-*_=]{3,}|[`~]{3,}[\w+-]*|#+)$/.test(k);
/**
 * v1.2.15: keep the paragraphs of one file that no EARLIER file / text already has (cross-file dedupe only: repeats
 * inside the same file and structural lines are kept). Adds this file's paragraphs to `seen` afterwards.
 */
function freshParagraphs(raw, seen) {
  const keep = [];
  const mine = [];
  for (const para of raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split(/\n{2,}/)) {
    const k = normPara(para);
    if (!k) continue;
    if (!isStructuralPara(k)) {
      if (seen.has(k)) continue;
      mine.push(k);
    }
    keep.push(para.trimEnd());
  }
  for (const k of mine) seen.add(k);
  return keep.some((p) => !isStructuralPara(normPara(p))) ? keep : [];
}

/**
 * v1.2.15 / v2.4.2 (H5): the TEXT of every enabled rule file (discovery order), deduplicated (identical files and
 * identical paragraphs from different files are kept once - the HIGHER-priority file keeps a shared paragraph; repeats
 * inside one file and structural lines like --- or ``` fences are kept) and capped at `cap` chars. Space is allocated
 * project rules first (RULE_SCOPE_PRIORITY); whatever does not fit is cut from the lowest-priority files and replaced
 * by an explicit rulesTruncatedMarker() line - never a silent slice.
 * Returns { text, hash (sha256 hex, 16 chars), files: [{ id, label, path, chars }], truncated, omitted: [{ id, label,
 * path, omittedChars }] } - text "" when none. `sections` (non-enumerable) lets fitRulesSections() re-fit a smaller cap.
 */
export function loadRulesText(rules, { cap = RULES_TEXT_CAP } = {}) {
  const list = (rules || []).filter((x) => x && x.enabled !== false);
  const ordered = list.map((r, order) => ({ r, order, rank: rulePriority(r) })).sort((a, b) => a.rank - b.rank || a.order - b.order);
  const seen = new Set();
  const sections = [];
  for (const { r, order, rank } of ordered) {
    if (Number(r.bytes) > RULE_FILE_MAX) continue;
    const raw = readText(r.path, RULE_FILE_MAX);
    if (raw == null) continue;
    const keep = freshParagraphs(raw, seen);
    if (!keep.length) continue;
    const label = r.label || r.name;
    sections.push({ id: r.id, label, path: r.path, file: path.basename(String(r.path || label)), rank, order, head: `### ${label} (${r.path})`, body: keep.join("\n\n").trim() });
  }
  return fitRulesSections(sections, cap);
}

/** v2.4.2 (H5): fit prepared rule sections into `cap` chars by priority (see loadRulesText); used for worker caps too. */
export function fitRulesSections(sections, cap = RULES_TEXT_CAP) {
  const secs = Array.isArray(sections) ? sections : [];
  const total = secs.reduce((n, x) => n + x.head.length + 1 + x.body.length + 2, 0);
  const budget = total <= cap ? cap : Math.max(0, cap - RULE_MARK_RESERVE * secs.length);
  const alloc = new Map();
  let used = 0;
  for (const x of [...secs].sort((a, b) => a.rank - b.rank || a.order - b.order)) {
    const room = budget - used - x.head.length - 3;
    let body = x.body;
    if (room < 200) body = "";
    else if (body.length > room) {
      const nl = body.lastIndexOf("\n", room);
      body = body.slice(0, nl > room * 0.6 ? nl : room).trimEnd();
    }
    if (body) used += x.head.length + 3 + body.length;
    alloc.set(x, body);
  }
  const parts = [];
  const files = [];
  const omitted = [];
  for (const x of [...secs].sort((a, b) => a.order - b.order)) {
    const body = alloc.get(x) || "";
    const lost = x.body.length - body.length;
    const mark = lost > 0 ? rulesTruncatedMarker(lost, x.file || x.label) : "";
    if (lost > 0) omitted.push({ id: x.id, label: x.label, path: x.path, omittedChars: lost });
    if (body) {
      parts.push(`${x.head}\n${body}${mark ? `\n${mark}` : ""}`);
      files.push({ id: x.id, label: x.label, path: x.path, chars: body.length });
    } else if (mark) parts.push(mark);
  }
  const text = parts.join("\n\n");
  const out = { text, hash: text ? crypto.createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16) : null, files, truncated: omitted.length > 0, omitted };
  Object.defineProperty(out, "sections", { value: secs, enumerable: false });
  return out;
}

/** v1.2.15: read <dataDir>/rules.md ("" when missing). */
export function readGlobalRules(dataDir) {
  if (!dataDir) return "";
  return readText(path.join(dataDir, HMD_RULES_FILE)) ?? "";
}

/** v1.2.15: biggest rules.md the API accepts. */
export const GLOBAL_RULES_MAX = 64 * 1024;

/** v1.2.15: atomically write <dataDir>/rules.md (string, at most GLOBAL_RULES_MAX bytes, LF line endings). */
export function writeGlobalRules(dataDir, text) {
  if (!dataDir) throw Object.assign(new Error("no data folder"), { status: 500 });
  if (typeof text !== "string") throw Object.assign(new Error("text must be a string"), { status: 400 });
  const clean = text.replace(/\r\n?/g, "\n").replace(/\u0000/g, "");
  if (Buffer.byteLength(clean, "utf8") > GLOBAL_RULES_MAX)
    throw Object.assign(new Error(`rules.md is limited to ${GLOBAL_RULES_MAX / 1024} KB`), { status: 413 });
  fs.mkdirSync(dataDir, { recursive: true });
  writeAtomic(path.join(dataDir, HMD_RULES_FILE), clean.endsWith("\n") || !clean ? clean : `${clean}\n`);
  return { path: path.join(dataDir, HMD_RULES_FILE), bytes: Buffer.byteLength(clean, "utf8") };
}

/**
 * v1.2.15 one-click import (read-only on the other CLIs' files): merge the chosen global rule files
 * (antigravity / claude-code / codex) into ONE rules.md text. Paragraphs already in `current` or in an earlier source
 * are skipped, so importing twice adds nothing. Returns { text, imported: [{ source, label, path, chars }], added }.
 */
export function buildRulesImport({ homeDir = os.homedir(), current = "", sources = ["antigravity", "claude-code", "codex"] } = {}) {
  const seen = new Set(String(current || "").replace(/\r\n?/g, "\n").split(/\n{2,}/).map(normPara).filter(Boolean));
  const blocks = [];
  const imported = [];
  let added = 0;
  for (const g of globalRuleSources(homeDir)) {
    if (!sources.includes(g.source)) continue;
    let st;
    try { st = fs.statSync(g.file); } catch { continue; }
    if (!st.isFile() || st.size > RULE_FILE_MAX) continue;
    const raw = readText(g.file);
    if (raw == null) continue;
    const keep = freshParagraphs(raw, seen);
    imported.push({ source: g.source, label: g.label, path: g.file, chars: keep.join("\n\n").length });
    if (!keep.length) continue;
    added += keep.length;
    blocks.push(`## Imported from ${g.label}\n\n${keep.join("\n\n")}`);
  }
  const base = String(current || "").replace(/\r\n?/g, "\n").trimEnd();
  const text = [base, ...blocks].filter(Boolean).join("\n\n");
  return { text: text ? `${text}\n` : "", imported, added };
}

// ==== Skills in prompts — order, slash names and the summary (PLG-03) ====
/** Load a skill's SKILL.md body (frontmatter stripped), capped to `cap` bytes. */
export function loadSkillBody(skill, cap = SKILL_BODY_CAP) {
  const text = readText(skill?.path);
  if (text == null) return null;
  const body = parseFrontmatter(text).body.trim();
  const buf = Buffer.from(body, "utf8");
  if (buf.length <= cap) return body;
  return `${buf.subarray(0, cap).toString("utf8").replace(/�+$/, "")}\n…[skill truncated at ${Math.round(cap / 1024)} KB]`;
}

/**
 * v2.5.0: the ONE skill source priority (slash resolution, summary order, dedupe). Unknown sources rank LAST
 * (`skillRank()`), never ahead of "project".
 */
export const SKILL_PRIORITY = Object.freeze(["project", "project-agents", "hmd-plugin", "claude-code", "antigravity", "antigravity-plugin", "codex"]);
export const skillRank = (source) => { const idx = SKILL_PRIORITY.indexOf(source); return idx < 0 ? 999 : idx; };
/** v2.5.0: skill sources each CLI already loads natively (its bees need no summary line for them). */
export const NATIVE_SKILL_SOURCES = Object.freeze({
  claude: Object.freeze(["claude-code", "project"]),
  agy: Object.freeze(["antigravity", "antigravity-plugin"]),
  codex: Object.freeze(["codex", "project-agents"]),
});
/** v2.5.0: CLI id -> its Cross-CLI Bridge target. */
export const CLI_BRIDGE_TARGET = Object.freeze({ claude: "claude", agy: "antigravity", codex: "codex" });

/** Find an ENABLED skill for a `/<token>` slash trigger (slug, folder or name match). Built-ins never resolve. */
export function findSkillForSlash(skills, token) {
  const t = slugify(String(token || "").replace(/^\//, ""));
  if (!t || BUILTIN_SLASH_TOKENS.includes(t)) return null;
  const enabled = (skills || []).filter((s) => s.enabled);
  const hits = enabled.filter((s) => s.slug === t || slugify(s.name) === t || s.id.endsWith(`/${t}`) || s.id.endsWith(`:${t}`));
  hits.sort((a, b) => skillRank(a.source) - skillRank(b.source));
  return hits[0] || null;
}

/**
 * Compact summary of enabled skills + rules for the Queen Bee context and worker briefs. v2.5.0 (PLG-03): skills are
 * sorted by SKILL_PRIORITY, deduplicated by slug and — for a bee's `cli` — stripped of the skills that CLI already
 * loads natively, all BEFORE the `maxSkills` slice (so Codex skills never crowd out project skills). `cli: null`
 * (the Queen) stays unfiltered.
 */
export function extensionsSummary({ skills = [], rules = [] } = {}, { maxSkills = 40, cli = null } = {}) {
  const lines = [];
  const native = cli && Object.hasOwn(NATIVE_SKILL_SOURCES, cli) ? new Set(NATIVE_SKILL_SOURCES[cli]) : null;
  const seenSlugs = new Set();
  const on = skills
    .filter((s) => s.enabled)
    .map((s, order) => ({ s, order }))
    .sort((a, b) => skillRank(a.s.source) - skillRank(b.s.source) || a.order - b.order)
    .map(({ s }) => s)
    .filter((s) => {
      if (seenSlugs.has(s.slug)) return false;
      seenSlugs.add(s.slug);
      return true;
    })
    .filter((s) => !native || !native.has(s.source));
  const rl = rules.filter((r) => r.enabled);
  if (!on.length && !rl.length) return lines;
  if (on.length) {
    lines.push(`Enabled skills (${on.length}; read a matching skill's SKILL.md before planning/dispatching and fold key checklists into worker briefs; the user can also trigger one with /<skill-name>):`);
    for (const s of on.slice(0, maxSkills)) lines.push(`- /${s.slug} [${s.source}]${s.path ? ` (${s.path})` : ""}${s.description ? ` — ${s.description.slice(0, 160)}` : ""}`);
    if (on.length > maxSkills) lines.push(`- …and ${on.length - maxSkills} more`);
  }
  if (rl.length)
    lines.push(`Active rule files (follow them): ${rl.map((r) => `${r.name} [${r.scope}] ${r.path}`).join(" · ")}`);
  return lines;
}

// ==== MCP servers — read, masked and planned for Claude bees ====

/** Is this name / value pair secret-looking? (Used for args and URL query parameters.) */
const secretish = (k) => SECRET_NAME_RE.test(String(k || ""));

/** Mask every env / header value and every secret-looking arg or URL query value. Keys stay visible. */
export function maskServer(def) {
  const out = {};
  if (typeof def.command === "string") out.command = def.command;
  if (Array.isArray(def.args)) {
    const a = def.args.map(String);
    out.args = a.map((x, i) => {
      const prev = i > 0 ? a[i - 1] : "";
      if (/[a-z][a-z0-9+.-]*:\/\//i.test(x)) return maskUrl(x);
      const kv = /^(--?[\w-]+)=(.*)$/.exec(x);
      if (kv) {
        if (secretish(kv[1])) return `${kv[1]}=${MASK}`;
        if (/^--?header$|^-H$/i.test(kv[1])) return `${kv[1]}=${maskHeaderArg(kv[2])}`;
        if (/[a-z][a-z0-9+.-]*:\/\//i.test(kv[2])) return `${kv[1]}=${maskUrl(kv[2])}`;
      }
      if (/^--?[\w-]+$/.test(prev) && secretish(prev)) return MASK;
      if (/^--?header$|^-H$/i.test(prev)) return maskHeaderArg(x);
      if (/^(?:sk|ghp|gho|github_pat|xox[abp]|glpat|AKIA)[-_A-Za-z0-9]{8,}/.test(x) || /\b(?:Bearer|Basic)\s+\S+/i.test(x))
        return maskHeaderArg(x);
      return x;
    });
  }
  if (typeof def.url === "string") out.url = maskUrl(def.url);
  const env = def.env && typeof def.env === "object" ? def.env : null;
  if (env) out.env = Object.fromEntries(Object.keys(env).map((k) => [k, MASK]));
  const headers = def.headers && typeof def.headers === "object" ? def.headers : (def.http_headers && typeof def.http_headers === "object" ? def.http_headers : null);
  if (headers) out.headers = Object.fromEntries(Object.keys(headers).map((k) => [k, MASK]));
  if (typeof def.bearer_token === "string" || typeof def.bearerToken === "string") out.bearerToken = MASK;
  if (typeof def.bearer_token_env_var === "string") out.bearerTokenEnvVar = def.bearer_token_env_var;
  if (typeof def.type === "string") out.type = def.type;
  return out;
}
function maskHeaderArg(s) {
  const str = String(s || "");
  const hdr = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(str);
  if (hdr) return `${hdr[1]}: ${MASK}`;
  if (/\b(?:Bearer|Basic)\s+\S+/i.test(str)) return str.replace(/(\b(?:Bearer|Basic)\s+)\S+/gi, `$1${MASK}`);
  return MASK;
}
function maskUrl(u) {
  const raw = String(u || "");
  try {
    const url = new URL(raw);
    let out = raw;
    if (url.username || url.password) {
      url.username = url.username ? "__HMD_MASK__" : "";
      url.password = url.password ? "__HMD_MASK__" : "";
      out = url.toString();
    } else {
      out = url.toString();
    }
    let changed = out !== raw;
    for (const k of [...url.searchParams.keys()]) {
      if (secretish(k)) {
        url.searchParams.set(k, "__HMD_MASK__");
        changed = true;
      }
    }
    return changed ? url.toString().replace(/__HMD_MASK__/g, MASK) : raw;
  } catch {
    return raw
      .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/@\s:]+)?(?::([^/@\s]+))?@/gi, (_, p, u1, p1) => `${p}${u1 ? MASK : ""}${p1 ? `:${MASK}` : ""}@`)
      .replace(/([?&][^=&]*(?:token|key|secret|auth|passw|pwd)[^=&]*=)[^&]*/gi, `$1${MASK}`);
  }
}
const hasInlineSecret = (def) => {
  const m = maskServer(def);
  return JSON.stringify({ a: m.args, u: m.url, b: m.bearerToken }).includes(MASK);
};

/**
 * MCP config locations. NOTE: "claude-code" is the Claude Code user config (which also holds account data). It is
 * read ONLY here, ONLY to extract its top-level `mcpServers` map (masked before it leaves this module), and it is NEVER
 * written: Claude Code bridges target the active project's .mcp.json instead.
 */
export function mcpConfigPaths({ homeDir = os.homedir(), dataDir = null } = {}) {
  return {
    antigravity: path.join(homeDir, ".gemini", "antigravity", "mcp_config.json"),
    "claude-code": path.join(homeDir, ".claude.json"),
    "claude-settings": path.join(homeDir, ".claude", "settings.json"),
    codex: path.join(homeDir, ".codex", "config.toml"),
    qwen: path.join(homeDir, ".qwen", "settings.json"),
    copilot: path.join(homeDir, ".copilot", "mcp-config.json"),
    hmd: dataDir ? path.join(dataDir, "mcp_servers.json") : null,
  };
}

/** Raw (UNMASKED) MCP server definitions per source. Internal only: never send this over HTTP. */
export function readMcpRaw({ homeDir = os.homedir(), dataDir = null } = {}) {
  const P = mcpConfigPaths({ homeDir, dataDir });
  const out = [];
  const addMap = (source, file, map) => {
    if (!map || typeof map !== "object" || Array.isArray(map)) return;
    for (const [name, def] of Object.entries(map))
      if (def && typeof def === "object" && MCP_NAME_RE.test(name)) out.push({ source, file, name, def });
  };
  addMap("antigravity", P.antigravity, readJson(P.antigravity)?.mcpServers);
  addMap("claude-code", P["claude-code"], readJson(P["claude-code"])?.mcpServers); // only mcpServers is kept
  addMap("claude-code", P["claude-settings"], readJson(P["claude-settings"])?.mcpServers);
  const toml = readText(P.codex, 4 * 1024 * 1024);
  if (toml != null) {
    try { addMap("codex", P.codex, parseToml(toml).mcp_servers); } catch { /* unparseable: skipped */ }
  }
  if (P.hmd) addMap("hmd", P.hmd, readJson(P.hmd)?.mcpServers);
  return out;
}

/** MCP servers for the API: every secret value masked. */
export function discoverMcpServers({ homeDir = os.homedir(), dataDir = null, extensions = DEFAULT_EXTENSIONS } = {}) {
  const disabled = new Set(normalizeExtensions(extensions).disabledMcp);
  return readMcpRaw({ homeDir, dataDir }).map(({ source, name, def }) => {
    const id = `${source}:${name}`;
    const m = maskServer(def);
    return { id, name, source, transport: m.url ? "http" : "stdio", ...m, envKeys: Object.keys(m.env || {}), enabled: !disabled.has(id) && def.disabled !== true && def.enabled !== false, editable: source === "hmd" };
  });
}

/** v2.11.0 (MED-05): the paid servers every writable Claude run is denied (configDir = the run's own account folder, if any). */
export function paidDenyList({ homeDir = os.homedir(), cwd = null, configDir = null } = {}) {
  const file = mcpConfigPaths({ homeDir })["claude-code"];
  const places = [{ file, dir: path.join(homeDir, ".claude") }, ...(configDir ? [{ file: path.join(configDir, path.basename(file)), dir: configDir }] : [])];
  return paidMcpDenyNames(paidClaudeServers({ places, cwd }));
}

/** v2.11.0 (MED-05): paid servers in the settings of CLIs that Hivemind cannot switch off per run. Names only, for the warning. */
export function paidServerReport({ homeDir = os.homedir(), dataDir = null } = {}) {
  const P = mcpConfigPaths({ homeDir, dataDir }); const out = [];
  // read directly and not through readMcpRaw(): that one leaves out names it cannot use, such as "Higgsfield AI"
  const add = (cli, map) => { if (map && typeof map === "object" && !Array.isArray(map)) for (const [name, def] of Object.entries(map)) if (isPaidMcpDef(def, name) && def.enabled !== false && def.disabled !== true) out.push({ cli, name: name.replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 80) }); };
  const toml = readText(P.codex, 4 * 1024 * 1024); let codex = null; try { codex = toml == null ? null : parseToml(toml).mcp_servers; } catch { codex = null; }
  add("Antigravity", readJson(P.antigravity)?.mcpServers); add("Gemini", readJson(path.join(homeDir, ".gemini", "settings.json"))?.mcpServers); add("Codex", codex);
  add("Qwen", readJson(P.qwen)?.mcpServers); add("Copilot", readJson(P.copilot)?.mcpServers); add("Cursor", readJson(path.join(homeDir, ".cursor", "mcp.json"))?.mcpServers);
  return out;
}

/** v2.11.0: Claude Code reads a server with only a `url` as a local command and drops it; it needs the kind spelled out. */
export const claudeMcpDef = (def) => (typeof def?.url === "string" && typeof def.command !== "string" && !["http", "sse", "ws", "streamable-http"].includes(def.type) ? { ...def, type: "http" } : def);

/** v1.2.5: file HMD writes for Claude bees (enabled HMD-managed MCP servers only; same folder as mcp_servers.json). */
export const CLAUDE_BEES_MCP_FILE = "claude_bees_mcp.json";

/**
 * v1.2.5 Claude bee MCP launch plan. Claude Code already loads its own configured servers (user + project scope), so
 * bees no longer pass `--strict-mcp-config`. Enabled HMD-managed servers (source "hmd") are added through a generated
 * `--mcp-config` file; Claude Code servers switched OFF in the Extensions manager are blocked by tool prefix.
 * Returns { config: { mcpServers } | null, disallow: [names], enabled: n }.
 */
export function claudeMcpPlan({ homeDir = os.homedir(), dataDir = null, extensions = DEFAULT_EXTENSIONS } = {}) {
  const disabled = new Set(normalizeExtensions(extensions).disabledMcp);
  const servers = {};
  const disallow = new Set();
  const paid = new Set();
  for (const { source, name, def } of readMcpRaw({ homeDir, dataDir })) {
    const on = !disabled.has(`${source}:${name}`) && def.disabled !== true && def.enabled !== false;
    if (isPaidMcpDef(def, name)) { // v2.11.0 (MED-05): never handed to a bee, whoever registered it
      if (source === "hmd" || source === "claude-code") paid.add(name);
    } else if (source === "hmd" && on) {
      const { disabled: _d, enabled: _e, ...rest } = def;
      servers[name] = claudeMcpDef(rest);
    } else if (source === "claude-code" && !on) disallow.add(name);
  }
  for (const n of Object.keys(servers)) disallow.delete(n); // an enabled HMD server of the same name wins
  for (const n of paid) { disallow.add(n); delete servers[n]; } // ... except over a paid one
  const n = Object.keys(servers).length;
  return { config: n ? { mcpServers: servers } : null, disallow: [...disallow].sort(), enabled: n };
}

/**
 * Write (or remove) <dataDir>/claude_bees_mcp.json for Claude bees. Returns { mcpConfig: path | null, disallow }.
 * The file holds only HMD-managed servers the user enabled (they already live in <dataDir>/mcp_servers.json).
 */
export function writeClaudeMcpConfig({ homeDir = os.homedir(), dataDir = null, extensions = DEFAULT_EXTENSIONS } = {}) {
  const plan = claudeMcpPlan({ homeDir, dataDir, extensions });
  const file = dataDir ? path.join(dataDir, CLAUDE_BEES_MCP_FILE) : null;
  if (!file) return { mcpConfig: null, disallow: plan.disallow, enabled: plan.enabled };
  if (!plan.config) {
    try { fs.rmSync(file, { force: true }); } catch { /* best effort */ }
    return { mcpConfig: null, disallow: plan.disallow, enabled: 0 };
  }
  writeAtomic(file, `${JSON.stringify(plan.config, null, 2)}\n`);
  return { mcpConfig: file, disallow: plan.disallow, enabled: plan.enabled };
}

// ==== Writing MCP config — one change at a time, a damaged file is copied and left alone ====

/** Offset of the first syntax error in `s` (JSON.parse messages quote file text, so they are never used), or -1. */
function jsonErrorOffset(s) {
  const WS = /[ \t\r\n]*/y;
  const STR = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;
  const LIT = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/y;
  let i = 0;
  const eat = (re) => {
    re.lastIndex = i;
    if (!re.test(s)) return false;
    i = re.lastIndex;
    return true;
  };
  const stack = []; // "}" | "]" per open container
  let want = "value"; // value | first (value or "]") | key | firstKey (key or "}") | next ("," or a close)
  for (;;) {
    eat(WS);
    const c = s[i];
    if (want === "next") {
      if (!stack.length) return i < s.length ? i : -1;
      if (c === stack.at(-1)) {
        stack.pop();
        i++;
        continue;
      }
      if (c !== ",") return i;
      i++;
      want = stack.at(-1) === "}" ? "key" : "value";
    } else if (want === "key" || want === "firstKey") {
      if (want === "firstKey" && c === "}") {
        stack.pop();
        i++;
        want = "next";
        continue;
      }
      if (!eat(STR)) return i;
      eat(WS);
      if (s[i] !== ":") return i;
      i++;
      want = "value";
    } else if (want === "first" && c === "]") {
      stack.pop();
      i++;
      want = "next";
    } else if (c === "{") {
      stack.push("}");
      i++;
      want = "firstKey";
    } else if (c === "[") {
      stack.push("]");
      i++;
      want = "first";
    } else if (eat(STR) || eat(LIT)) want = "next";
    else return i;
  }
}

/**
 * Read a JSON file without ever confusing "missing" with "damaged":
 * { status: "missing" } | { status: "ok", data } | { status: "corrupt", line, column, position }.
 * A UTF-8 BOM is stripped (position counts from after it). File text is never part of the result or of an error. A file
 * that exists but cannot be read throws, so a caller never treats it as empty and overwrites it.
 */
export function readJsonStrict(filePath) {
  let raw;
  try { raw = fs.readFileSync(filePath); } catch (e) {
    if (e?.code === "ENOENT") return { status: "missing" };
    throw Object.assign(new Error(`could not read ${path.basename(filePath)} (${e?.code || "read error"})`), { code: e?.code, status: 500, statusCode: 500 });
  }
  let text;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(raw); } catch {
    return { status: "corrupt", line: 1, column: 1, position: 0 };
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  try { return { status: "ok", data: JSON.parse(text) }; } catch {
    let position = 0;
    try {
      position = Math.max(0, jsonErrorOffset(text));
    } catch { /* a single multi-MB string can exceed the regex stack */ }
    const before = text.slice(0, position);
    return { status: "corrupt", line: before.split("\n").length, column: position - before.lastIndexOf("\n"), position };
  }
}

/** Private byte-for-byte copy of a damaged config: <file>.corrupt.<ts>.bak. An identical earlier copy is reused. */
function backupCorrupt(file) {
  const bytes = fs.readFileSync(file);
  const dir = path.dirname(file);
  const prefix = `${path.basename(file)}.corrupt.`;
  for (const n of fs.readdirSync(dir)) {
    if (!n.startsWith(prefix) || !n.endsWith(".bak")) continue;
    try {
      if (fs.readFileSync(path.join(dir, n)).equals(bytes)) return path.join(dir, n);
    } catch { /* unreadable: make a new one */ }
  }
  for (let ts = Date.now(); ; ts++) {
    const b = path.join(dir, `${prefix}${ts}.bak`);
    try { fs.writeFileSync(b, bytes, { flag: "wx", mode: 0o600 }); return b; } catch (e) { if (e?.code !== "EEXIST") throw e; }
  }
}

/**
 * The current config object for a read-modify-write ({} when missing or blank). A damaged file, or one whose root /
 * `mcpServers` is not an object, is backed up, left untouched and refused with 409 MCP_CONFIG_CORRUPT.
 */
function readMcpConfigForWrite(file) {
  const isObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
  const r = readJsonStrict(file);
  if (r.status === "missing") return {};
  if (r.status === "ok" && isObj(r.data) && (r.data.mcpServers === undefined || isObj(r.data.mcpServers)))
    return r.data;
  if (r.status === "corrupt" && /^\uFEFF?\s*$/.test(fs.readFileSync(file, "utf8"))) return {}; // blank: nothing to lose
  let backupFile = null;
  try { backupFile = path.basename(backupCorrupt(file)); } catch { /* the original stays in place either way */ }
  const where = r.status === "corrupt" ? `is not valid JSON (line ${r.line}, column ${r.column}, position ${r.position})` : "does not hold an MCP server map";
  throw Object.assign(new Error(`${path.basename(file)} ${where}. It was left unchanged${backupFile ? ` and copied to ${backupFile}` : ""} — fix the file and try again`), {
    statusCode: 409, status: 409, code: "MCP_CONFIG_CORRUPT", backupFile, ...(r.status === "corrupt" ? { line: r.line, column: r.column, position: r.position } : {}),
  });
}

const mcpQueues = new Map(); // absolute config path -> tail of its mutation queue
/** Run `fn` after every earlier queued mutation of the same config file has settled (a failure never blocks the next). */
export function queueMcpMutation(file, fn) {
  const key = process.platform === "win32" ? path.resolve(file).toLowerCase() : path.resolve(file);
  const run = (mcpQueues.get(key) || Promise.resolve()).then(fn);
  const tail = run.then(() => {}, () => {}).then(() => { if (mcpQueues.get(key) === tail) mcpQueues.delete(key); });
  mcpQueues.set(key, tail);
  return run;
}

/** Queued form of upsertCustomMcp() for async callers. */
export async function upsertCustomMcpAsync(dataDir, body = {}) {
  if (!dataDir) throw new Error("no data folder");
  return queueMcpMutation(path.join(dataDir, "mcp_servers.json"), () => upsertCustomMcp(dataDir, body));
}

/**
 * Validate + apply an add / update / delete of an HMD-managed MCP server in <dataDir>/mcp_servers.json. The whole
 * read-modify-write is synchronous, so direct calls and queued ones can never interleave inside this process.
 */
export function upsertCustomMcp(dataDir, body = {}) {
  if (!dataDir) throw new Error("no data folder");
  const file = path.join(dataDir, "mcp_servers.json");
  const cur = readMcpConfigForWrite(file);
  const servers = { ...cur.mcpServers };
  const action = body.action || (body.delete === true ? "delete" : "upsert");
  const name = body.name;
  if (typeof name !== "string" || !MCP_NAME_RE.test(name))
    throw new Error("name must be 1-64 letters, digits, dot, dash or underscore");
  if (action === "delete") {
    if (!servers[name]) throw new Error("unknown custom MCP server");
    delete servers[name];
  } else if (action === "upsert") {
    const prev = servers[name] || {};
    const def = {};
    const command = typeof body.command === "string" ? body.command.trim() : "";
    const url = typeof body.url === "string" ? body.url.trim() : "";
    if (!command && !url) throw new Error("command or url required");
    if (command && url) throw new Error("use either command or url, not both");
    if (command) {
      if (command.length > 400 || /[\r\n\0]/.test(command)) throw new Error("command must be a single line of at most 400 characters");
      def.command = command;
      const args = body.args == null ? [] : body.args;
      if (!Array.isArray(args) || args.length > 64 || !args.every((a) => typeof a === "string" && a.length <= 1000 && !/[\r\n\0]/.test(a)))
        throw new Error("args must be a list of at most 64 single-line strings");
      if (args.includes(MASK)) throw new Error("args must not contain the masked placeholder");
      def.args = args;
    } else {
      if (!/^https?:\/\/[^\s]+$/i.test(url) || url.length > 1000 || url.includes(MASK))
        throw new Error("url must be an http(s) URL");
      def.type = "http"; // v2.11.0: without it Claude Code takes the entry for a local command
      def.url = url;
    }
    for (const field of ["env", "headers"]) {
      const v = body[field];
      if (v == null) continue;
      if (typeof v !== "object" || Array.isArray(v) || Object.keys(v).length > 64)
        throw new Error(`${field} must be an object of at most 64 entries`);
      const clean = {};
      for (const [k, x] of Object.entries(v)) {
        if (field === "env" ? !ENV_KEY_RE.test(k) : !/^[A-Za-z0-9-]{1,128}$/.test(k))
          throw new Error(`${field} key '${String(k).slice(0, 40)}' is not valid`);
        if (typeof x !== "string" || x.length > 4096 || /[\r\n\0]/.test(x))
          throw new Error(`${field} values must be single-line strings`);
        // The UI only ever sees MASK: sending it back means "keep the stored value" (never overwrite a real secret).
        if (x === MASK) {
          if (typeof prev[field]?.[k] === "string") clean[k] = prev[field][k];
          continue;
        }
        clean[k] = x;
      }
      if (Object.keys(clean).length) def[field] = clean;
    }
    servers[name] = def;
  } else throw new Error("action must be upsert or delete");
  fs.mkdirSync(dataDir, { recursive: true });
  writeAtomic(file, JSON.stringify({ ...cur, mcpServers: servers }, null, 2));
  return { ok: true, action, name };
}

// ==== UI plugins and themes — copied in, checked, styles cleaned ====

const SAFE_REL_RE = /^(?![\\/])(?!.*(?:^|[\\/])\.\.(?:[\\/]|$))[\w./ -]{1,200}$/;

/** Validate a hivemind-plugin.json manifest. Returns a clean copy or throws. */
export function validateManifest(m) {
  if (!m || typeof m !== "object" || Array.isArray(m)) throw new Error("hivemind-plugin.json must be a JSON object");
  const str = (k, max, req = false) => {
    const v = m[k];
    if (v == null || v === "") {
      if (req) throw new Error(`manifest.${k} is required`);
      return undefined;
    }
    if (typeof v !== "string" || v.length > max || /[\r\n<>]/.test(v))
      throw new Error(`manifest.${k} must be a single-line string of at most ${max} characters`);
    return v.trim();
  };
  const id = str("id", 64, true);
  if (!PLUGIN_ID_RE.test(id))
    throw new Error("manifest.id must be lowercase letters, digits, dash or underscore (max 64)");
  const out = { id, name: str("name", 80, true), version: str("version", 32) || "0.0.0", description: str("description", 500) || "", author: str("author", 80) || "" };
  for (const k of ["cssFile", "skillsDir"]) {
    const v = str(k, 200);
    if (v === undefined) continue;
    if (!SAFE_REL_RE.test(v) || path.isAbsolute(v) || /^[A-Za-z]:/.test(v))
      throw new Error(`manifest.${k} must be a relative path inside the plugin`);
    if (k === "cssFile" && !/\.css$/i.test(v)) throw new Error("manifest.cssFile must end in .css");
    out[k] = v.replace(/\\/g, "/");
  }
  const lp = str("layoutPreset", 64);
  if (lp !== undefined) out.layoutPreset = lp;
  return out;
}

export const pluginsDir = (dataDir) => path.join(dataDir, "plugins");

function readManifest(dir) {
  const j = readJson(path.join(dir, "hivemind-plugin.json"));
  if (!j) throw new Error("hivemind-plugin.json not found or not valid JSON");
  return validateManifest(j);
}

/** Installed HMD plugins (<dataDir>/plugins/<id>/hivemind-plugin.json). */
export function listPlugins({ dataDir, extensions = DEFAULT_EXTENSIONS } = {}) {
  if (!dataDir) return [];
  const enabled = new Set(normalizeExtensions(extensions).enabledPlugins);
  const out = [];
  for (const id of listDirs(pluginsDir(dataDir))) {
    if (!PLUGIN_ID_RE.test(id)) continue;
    try {
      const m = readManifest(path.join(pluginsDir(dataDir), id));
      if (m.id !== id) continue;
      out.push({ ...m, hasCss: Boolean(m.cssFile), enabled: enabled.has(id), skills: listDirs(path.join(pluginsDir(dataDir), id, "skills")).length });
    } catch { /* invalid plugin folder: ignored */ }
  }
  return out;
}

function copyTreeSafe(src, dst, budget, rootReal) {
  const srcReal = fs.realpathSync(src);
  if (rootReal && !isInside(rootReal, srcReal)) throw new Error("plugin directory escapes the plugin folder");
  let entries;
  try { entries = fs.readdirSync(srcReal, { withFileTypes: true }); } catch { return; }
  fs.mkdirSync(dst, { recursive: true });
  for (const e of entries) {
    if (e.name === ".git" || e.isSymbolicLink()) continue;
    const s = path.join(srcReal, e.name);
    const d = path.join(dst, e.name);
    let realS;
    try { realS = fs.realpathSync(s); } catch { continue; }
    if (rootReal && !isInside(rootReal, realS)) throw new Error("plugin file escapes the plugin folder");
    if (e.isDirectory()) copyTreeSafe(realS, d, budget, rootReal);
    else if (e.isFile()) {
      const size = fs.statSync(realS).size;
      if (++budget.files > PLUGIN_COPY_MAX_FILES || (budget.bytes += size) > PLUGIN_COPY_MAX_BYTES)
        throw new Error("plugin is too large (max 400 files / 8 MB)");
      fs.copyFileSync(realS, d);
    }
  }
}

/** Copy a validated plugin folder (manifest + cssFile + skills/) into <dataDir>/plugins/<id>. */
export function installPluginFromDir(srcDir, dataDir) {
  if (!dataDir) throw new Error("no data folder");
  if (typeof srcDir !== "string" || !srcDir.trim()) throw new Error("path required");
  const src = path.resolve(srcDir);
  let st;
  try { st = fs.statSync(src); } catch { throw new Error("plugin folder not found"); }
  if (!st.isDirectory()) throw new Error("path must be a folder containing hivemind-plugin.json");
  const srcReal = fs.realpathSync(src);
  const manifestPath = path.join(srcReal, "hivemind-plugin.json");
  let manifestReal;
  try {
    manifestReal = fs.realpathSync(manifestPath);
  } catch {
    throw new Error("hivemind-plugin.json not found or not valid JSON");
  }
  if (!isInside(srcReal, manifestReal)) throw new Error("hivemind-plugin.json escapes the plugin folder");
  const m = readManifest(srcReal);
  const root = pluginsDir(dataDir);
  const dest = path.join(root, m.id);
  if (!isInside(root, dest) || dest === root) throw new Error("invalid plugin id");
  const stage = path.join(root, `.stage-${m.id}-${crypto.randomBytes(4).toString("hex")}`);
  fs.mkdirSync(stage, { recursive: true });
  try {
    fs.writeFileSync(path.join(stage, "hivemind-plugin.json"), JSON.stringify(m, null, 2));
    if (m.cssFile) {
      const css = path.resolve(srcReal, m.cssFile);
      if (!isInside(srcReal, css)) throw new Error("cssFile escapes the plugin folder");
      let cs;
      try { cs = fs.lstatSync(css); } catch { throw new Error(`cssFile ${m.cssFile} not found`); }
      if (!cs.isFile() || cs.isSymbolicLink()) throw new Error("cssFile must be a regular file");
      const cssReal = fs.realpathSync(css);
      if (!isInside(srcReal, cssReal)) throw new Error("cssFile escapes the plugin folder");
      if (cs.size > PLUGIN_CSS_MAX) throw new Error("cssFile is larger than 512 KB");
      const out = path.join(stage, m.cssFile);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.copyFileSync(cssReal, out);
    }
    const skillsSrc = path.resolve(srcReal, m.skillsDir || "skills");
    if (isInside(srcReal, skillsSrc) && fs.existsSync(skillsSrc)) {
      const sls = fs.lstatSync(skillsSrc);
      if (sls.isSymbolicLink()) throw new Error("skillsDir escapes the plugin folder");
      const skillsReal = fs.realpathSync(skillsSrc);
      if (!isInside(srcReal, skillsReal)) throw new Error("skillsDir escapes the plugin folder");
      copyTreeSafe(skillsReal, path.join(stage, "skills"), { files: 0, bytes: 0 }, srcReal);
    }
    fs.rmSync(dest, { recursive: true, force: true });
    // The new folder was complete before the old one went, so a failed copy never leaves half a plugin.
    fs.renameSync(stage, dest);
  } catch (e) {
    fs.rmSync(stage, { recursive: true, force: true });
    throw e;
  }
  return { ...m, hasCss: Boolean(m.cssFile) };
}

/** Shallow-clone a public GitHub repo into a temp folder, validate its manifest, then install it. */
export async function installPluginFromGithub(url, dataDir, { gitImpl = null } = {}) {
  if (typeof url !== "string" || !GITHUB_URL_RE.test(url.trim())) throw new Error("url must be a public GitHub repository URL (github.com/<owner>/<repo>)");
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-plugin-"));
  const dir = path.join(tmpRoot, "repo");
  try {
    const clone = gitImpl || ((u, d) => execHiddenAsync("git", ["clone", "-c", "core.symlinks=false", "-c", "core.hooksPath=/dev/null", "--depth", "1", "--no-tags", "--single-branch", "--", u, d], { timeout: 120_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "" } }));
    const r = await clone(url.trim(), dir);
    if (!r?.ok)
      throw new Error(`git clone failed: ${String(r?.error || r?.stderr || "unknown error").split(/\r?\n/)[0].slice(0, 200)}`);
    return installPluginFromDir(dir, dataDir);
  } finally { fs.rmSync(tmpRoot, { recursive: true, force: true }); }
}

/** Remove <dataDir>/plugins/<id> (strict id + containment check). */
export function uninstallPlugin(dataDir, id) {
  if (typeof id !== "string" || !PLUGIN_ID_RE.test(id))
    throw Object.assign(new Error("invalid plugin id"), { status: 400 });
  const root = pluginsDir(dataDir);
  const dir = path.join(root, id);
  if (!isInside(root, dir) || dir === path.resolve(root))
    throw Object.assign(new Error("invalid plugin id"), { status: 400 });
  if (!fs.existsSync(path.join(dir, "hivemind-plugin.json"))) throw Object.assign(new Error("plugin not installed"), { status: 404 });
  fs.rmSync(dir, { recursive: true, force: true });
  return { ok: true, id };
}

/** Absolute path of an installed plugin's CSS file (contained, regular file, <= 512 KB) or throws {status}. */
export function pluginCssFile(dataDir, id) {
  if (typeof id !== "string" || !PLUGIN_ID_RE.test(id))
    throw Object.assign(new Error("invalid plugin id"), { status: 400 });
  const dir = path.join(pluginsDir(dataDir), id);
  let m;
  try { m = readManifest(dir); } catch { throw Object.assign(new Error("plugin not installed"), { status: 404 }); }
  if (!m.cssFile) throw Object.assign(new Error("plugin has no stylesheet"), { status: 404 });
  const file = path.resolve(dir, m.cssFile);
  let real;
  try {
    real = fs.realpathSync(file);
  } catch {
    throw Object.assign(new Error("stylesheet not found"), { status: 404 });
  }
  if (!isInside(fs.realpathSync(dir), real)) throw Object.assign(new Error("forbidden"), { status: 403 });
  const st = fs.statSync(real);
  if (!st.isFile()) throw Object.assign(new Error("stylesheet not found"), { status: 404 });
  if (st.size > PLUGIN_CSS_MAX) throw Object.assign(new Error("stylesheet larger than 512 KB"), { status: 413 });
  return real;
}

/** Decode CSS backslash escapes (hex or single char) so obfuscated @import / url() cannot bypass sanitization. */
function decodeCssEscapes(s) {
  return String(s || "").replace(/\\([0-9a-fA-F]{1,6})[ \t\r\n\f]?|\\([^\r\n\f])/g, (_, hex, ch) => {
    if (ch !== undefined) return ch;
    const cp = parseInt(hex, 16);
    if (!Number.isFinite(cp) || cp === 0 || cp > 0x10ffff) return "\ufffd";
    try { return String.fromCodePoint(cp); } catch { return "\ufffd"; }
  });
}

/**
 * Sanitize plugin CSS: strip comments, strip all @import rules, and neutralize external url(...) / image-set(...)
 * references (http:, https:, protocol-relative //, or CSS-escaped variants) so a UI plugin cannot exfiltrate data.
 */
export function sanitizePluginCss(raw) {
  // 1. Remove comments (prevents comment-splitting like @im/*x*/port or u/*x*/rl)
  let s = String(raw || "").replace(/\/\*[\s\S]*?\*\//g, "");
  // 2. Decode CSS escapes for identifier/function names (e.g. u\72 l -> url, @\69 mport -> @import)
  s = decodeCssEscapes(s);
  // 3. Strip @import rules completely
  s = s.replace(/@import\b[^;\r\n]*(?:;|$)/gim, "");
  // 4. Neutralize external url(...) references (http / https / protocol-relative / ftp / file / script schemes)
  s = s.replace(/\burl\s*\(\s*([^)]*)\)/gi, (full, inner) => {
    const val = String(inner || "").trim().replace(/^['"]|['"]$/g, "").trim();
    if (/^(?:https?:|\/\/|ftp:|file:|javascript:|vbscript:)/i.test(val)) return "none";
    return full;
  });
  // 5. Neutralize direct external string URLs inside image-set(...)
  s = s.replace(/\bimage-set\s*\(([^)]*)\)/gi, (full, inner) => (/(?:https?:|\/\/)/i.test(inner) ? "none" : full));
  return s;
}

/** Read and sanitize an installed plugin's CSS file. */
export function loadPluginCss(dataDir, id) {
  const file = pluginCssFile(dataDir, id);
  return sanitizePluginCss(fs.readFileSync(file, "utf8"));
}

// ==== Bridges — plan first, then create what is missing, never replace ====

const RENAME_RETRIES = 15;
const RENAME_DELAY_MS = 40; // <= 600 ms: antivirus / indexer / another CLI holds the target
/** Temp file + rename, retrying brief Windows sharing violations. (state_store.mjs has the same loop but imports this file.) */
function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  try {
    fs.writeFileSync(tmp, text);
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(tmp, file);
        return;
      } catch (e) {
        if (!["EPERM", "EBUSY", "EACCES"].includes(e?.code) || attempt >= RENAME_RETRIES) throw e;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RENAME_DELAY_MS);
      }
    }
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
    throw e;
  }
}
const stamp = (now) => new Date(now).toISOString().replace(/[:.]/g, "-");
function backup(file, now) {
  const b = `${file}.${stamp(now)}.bak`;
  fs.copyFileSync(file, b);
  return b;
}

/** Where each target CLI keeps skills / its project rule file / its MCP config. */
export function bridgeTargetInfo(target, { homeDir = os.homedir(), projectPath = null } = {}) {
  const P = mcpConfigPaths({ homeDir });
  switch (target) {
    case "antigravity": return { skillsDir: path.join(homeDir, ".gemini", "config", "skills"), ruleFile: "AGENTS.md", mcpFile: P.antigravity, mcpFormat: "json", skillSources: ["antigravity"] };
    // Claude Code MCP servers are bridged into the active project's .mcp.json (the user config is never written).
    case "claude": return { skillsDir: path.join(homeDir, ".claude", "skills"), ruleFile: "CLAUDE.md", mcpFile: projectPath ? path.join(projectPath, ".mcp.json") : null, mcpFormat: "json", skillSources: ["claude-code"] };
    case "codex": return { skillsDir: path.join(homeDir, ".codex", "skills"), ruleFile: "AGENTS.md", mcpFile: P.codex, mcpFormat: "toml", skillSources: ["codex"] };
    case "qwen": return { skillsDir: path.join(homeDir, ".qwen", "skills"), ruleFile: "AGENTS.md", mcpFile: P.qwen, mcpFormat: "json", skillSources: [] };
    case "copilot": return { skillsDir: path.join(homeDir, ".copilot", "skills"), ruleFile: "AGENTS.md", mcpFile: P.copilot, mcpFormat: "json", skillSources: [] };
    default: return null;
  }
}

const SOURCE_TARGET = { antigravity: "antigravity", "claude-code": "claude", codex: "codex" };

/** Non-secret copy of an MCP definition for another CLI: env values with secret-looking names are left out. */
function portableMcp(def, target) {
  const out = {};
  const omitted = [];
  if (typeof def.command === "string") {
    out.command = def.command;
    if (Array.isArray(def.args)) out.args = def.args.map(String);
  }
  if (typeof def.url === "string") {
    if (target === "claude") out.type = claudeMcpDef(def).type; // v2.11.0: this key belongs to Claude Code's format only
    out.url = def.url;
  }
  if (def.env && typeof def.env === "object") {
    const env = {};
    for (const [k, v] of Object.entries(def.env)) {
      if (secretish(k) || typeof v !== "string" || v === MASK) {
        omitted.push(k);
        continue;
      }
      env[k] = v;
    }
    if (Object.keys(env).length) out.env = env;
  }
  const headers = def.headers || def.http_headers;
  if (headers && typeof headers === "object")
    omitted.push(...Object.keys(headers).map((k) => `header ${k}`)); // header values are never copied
  return { def: out, omitted };
}

const tomlKey = (k) => (/^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k));
const tomlStr = (s) => JSON.stringify(String(s));
function tomlSection(name, def) {
  const lines = ["", `[mcp_servers.${tomlKey(name)}]`];
  if (def.command) lines.push(`command = ${tomlStr(def.command)}`);
  if (def.args) lines.push(`args = [${def.args.map(tomlStr).join(", ")}]`);
  if (def.url) lines.push(`url = ${tomlStr(def.url)}`);
  if (def.env) {
    lines.push("", `[mcp_servers.${tomlKey(name)}.env]`);
    for (const [k, v] of Object.entries(def.env)) lines.push(`${tomlKey(k)} = ${tomlStr(v)}`);
  }
  return lines.join("\n");
}

/**
 * Build the bridge plan. Nothing is written. Returns { actions: [{ target, kind, path, action, reason, name? }] }.
 * opts: { targets, includeSkills, includeRules, includeMcp, homeDir, dataDir, projectPath, extensions }
 */
export function planBridge({ targets = [], includeSkills = true, includeRules = true, includeMcp = true, skillIds = null, homeDir = os.homedir(), dataDir = null, projectPath = null, extensions = DEFAULT_EXTENSIONS } = {}) {
  if (!Array.isArray(targets) || !targets.length)
    throw new Error(`targets must list at least one of ${BRIDGE_TARGETS.join(", ")}`);
  for (const t of targets)
    if (!BRIDGE_TARGETS.includes(t)) throw new Error(`unknown bridge target '${String(t).slice(0, 40)}'`);
  // v2.5.0: optional skillIds = 1-click "Share skill to other CLIs" — only these (portable SKILL.md) skills are planned
  if (skillIds != null && (!Array.isArray(skillIds) || !skillIds.length || skillIds.length > 50 || skillIds.some((x) => typeof x !== "string" || !EXT_ID_RE.test(x))))
    throw new Error("skillIds must list 1-50 skill ids");
  const only = Array.isArray(skillIds) ? new Set(skillIds) : null;
  const actions = [];
  const internal = [];
  const push = (a, op) => {
    actions.push(a);
    internal.push(op || null);
  };
  const skills = includeSkills ? discoverSkills({ homeDir, dataDir, projectPath, extensions }).filter((s) => s.enabled && (!only || only.has(s.id))) : [];
  if (only) for (const id of only) {
    const n = skills.filter((s) => s.id === id).length;
    if (n > 1) throw new Error(`skill id '${id.slice(0, 80)}' is ambiguous (${n} matches)`);
  }
  const roots = skillRoots({ homeDir, dataDir, projectPath });
  const sourceOk = (s) => roots.some((r) => isInside(r.dir, s.path) && safeSkillFile(r.dir, path.dirname(s.path)));
  const rules = includeRules ? discoverRules({ homeDir, projectPath, extensions }).filter((r) => r.enabled && r.scope === "project") : [];
  const mcp = includeMcp ? readMcpRaw({ homeDir, dataDir }).filter((x) => !new Set(normalizeExtensions(extensions).disabledMcp).has(`${x.source}:${x.name}`)) : [];

  for (const target of [...new Set(targets)]) {
    const info = bridgeTargetInfo(target, { homeDir, projectPath });
    // ---- skills: <skillsDir>/<slug>/SKILL.md. A slug the target already has (in any folder) is never copied again,
    // so skills bridged out earlier cannot round-trip back as duplicates.
    const seen = new Set();
    const nativeSlugs = new Set(skills.filter((s) => info.skillSources.includes(s.source) || isInside(info.skillsDir, s.path)).map((s) => s.slug));
    for (const s of skills) {
      if (seen.has(s.slug)) continue;
      seen.add(s.slug);
      const dest = path.join(info.skillsDir, s.slug, "SKILL.md");
      const base = { target, kind: "skill", name: s.slug, path: dest };
      if (nativeSlugs.has(s.slug) || path.resolve(dest) === path.resolve(s.path)) {
        push({ ...base, action: "skip", reason: "already native to this CLI" });
        continue;
      }
      if (!sourceOk(s)) {
        push({ ...base, action: "skip", reason: "source skill is a symlink / junction or escapes its folder" });
        continue;
      }
      if (!safeBridgeDest(info.skillsDir, dest)) { push({ ...base, action: "skip", reason: "destination is a symlink / junction or escapes the skills folder (left untouched)" }); continue; }
      const srcText = readText(s.path);
      if (srcText == null) {
        push({ ...base, action: "skip", reason: "source skill unreadable" });
        continue;
      }
      const existing = readText(dest);
      if (existing === srcText) push({ ...base, action: "skip", reason: "already up to date" });
      else if (existing != null || fs.existsSync(dest))
        push({ ...base, action: "skip", reason: "a different skill with this name already exists (left untouched)" });
      else push({ ...base, action: "create", reason: `copy SKILL.md from ${s.source}` }, { type: "skill", dest, text: srcText, root: info.skillsDir });
    }
    // ---- rules: sync project AGENTS.md <-> CLAUDE.md
    if (includeRules && projectPath) {
      const dest = path.join(projectPath, info.ruleFile);
      const src = rules.find((r) => r.name !== info.ruleFile);
      const base = { target, kind: "rule", name: info.ruleFile, path: dest };
      if (fs.existsSync(dest))
        push({ ...base, action: "skip", reason: `${info.ruleFile} already exists in the project (left untouched)` });
      else if (!src) push({ ...base, action: "skip", reason: "no enabled project rule file to sync from" });
      else if (!actions.some((a) => a.kind === "rule" && a.path === dest && a.action === "create")) {
        const text = readText(src.path, 1024 * 1024);
        if (text == null) push({ ...base, action: "skip", reason: "source rule file unreadable" });
        else push({ ...base, action: "create", reason: `sync from ${src.name}` }, { type: "rule", dest, text });
      } else push({ ...base, action: "skip", reason: "already planned for another target" });
    }
    // ---- MCP: add missing non-secret server definitions
    if (includeMcp && !info.mcpFile) {
      push({ target, kind: "mcp", name: "*", path: null, action: "skip", reason: "open a project first (Claude Code MCP servers are bridged into <project>/.mcp.json)" });
    } else if (includeMcp) {
      const existing = readExistingMcpNames(info);
      const nativeNames = new Set(mcp.filter((x) => SOURCE_TARGET[x.source] === target).map((x) => x.name));
      const adds = [];
      for (const x of mcp) {
        const base = { target, kind: "mcp", name: x.name, path: info.mcpFile };
        if (SOURCE_TARGET[x.source] === target || nativeNames.has(x.name)) {
          push({ ...base, action: "skip", reason: "already native to this CLI" });
          continue;
        }
        if (isPaidMcpDef(x.def, x.name)) { push({ ...base, action: "skip", reason: "this server can spend credits, so bees never get it" }); continue; } // v2.11.0 (MED-05)
        if (existing.names.has(x.name) || adds.some((a) => a.name === x.name)) { push({ ...base, action: "skip", reason: "server already configured in target (existing values preserved)" }); continue; }
        if (hasInlineSecret(x.def)) { push({ ...base, action: "skip", reason: "definition carries inline secrets in args / url (not copied)" }); continue; }
        if (existing.unreadable) {
          push({ ...base, action: "skip", reason: "target config is not valid JSON / TOML (left untouched)" });
          continue;
        }
        const { def, omitted } = portableMcp(x.def, target);
        adds.push({ name: x.name, def });
        push({ ...base, action: existing.exists ? "update" : "create", reason: `add from ${x.source}${omitted.length ? ` · ${omitted.length} secret env value(s) not copied (${omitted.join(", ")}) — set them in the target CLI` : ""}` }, { type: "mcp", target, info, name: x.name, def });
      }
    }
  }
  return { actions, internal };
}

function readExistingMcpNames(info) {
  if (!fs.existsSync(info.mcpFile)) return { exists: false, names: new Set() };
  const text = readText(info.mcpFile, 16 * 1024 * 1024);
  if (text == null) return { exists: true, unreadable: true, names: new Set() };
  try {
    if (info.mcpFormat === "toml")
      return { exists: true, names: new Set(Object.keys(parseToml(text).mcp_servers || {})) };
    const j = JSON.parse(text.replace(/^﻿/, ""));
    if (!j || typeof j !== "object" || Array.isArray(j)) return { exists: true, unreadable: true, names: new Set() };
    return { exists: true, names: new Set(Object.keys(j.mcpServers || {})) };
  } catch { return { exists: true, unreadable: true, names: new Set() }; }
}

/** Dry-run plan for the API. */
export function previewBridge(opts) {
  const { actions } = planBridge(opts);
  return { actions, summary: summarize(actions) };
}
const summarize = (actions) => ({ create: actions.filter((a) => a.action === "create").length, update: actions.filter((a) => a.action === "update").length, skip: actions.filter((a) => a.action === "skip").length });

/**
 * Apply the bridge plan. Skills / rules are only ever CREATED (never overwrite). MCP configs: a timestamped .bak of an
 * existing file is written first, every existing key / server / env value is preserved, and only missing servers are
 * appended. MASK is never written. Returns { actions, backups, summary }.
 */
export function applyBridge(opts = {}) {
  const now = opts.now || Date.now();
  const { actions, internal } = planBridge(opts);
  const backups = [];
  const mcpByFile = new Map();
  internal.forEach((op, i) => {
    if (!op) return;
    try {
      if (op.type === "skill" || op.type === "rule") {
        if (fs.existsSync(op.dest)) {
          actions[i] = { ...actions[i], action: "skip", reason: "appeared before apply (left untouched)" };
          return;
        }
        if (op.type === "skill" && !safeBridgeDest(op.root, op.dest)) { actions[i] = { ...actions[i], action: "skip", reason: "destination became a symlink / junction (left untouched)" }; return; }
        writeAtomic(op.dest, op.text);
        actions[i] = { ...actions[i], done: true };
      } else if (op.type === "mcp") {
        const k = op.info.mcpFile;
        if (!mcpByFile.has(k)) mcpByFile.set(k, { info: op.info, adds: [] });
        mcpByFile.get(k).adds.push({ name: op.name, def: op.def, index: i });
      }
    } catch (e) {
      actions[i] = { ...actions[i], action: "skip", reason: `failed: ${String(e?.message || e).slice(0, 160)}` };
    }
  });
  for (const [file, { info, adds }] of mcpByFile) {
    try {
      const exists = fs.existsSync(file);
      if (JSON.stringify(adds).includes(MASK)) throw new Error("refusing to write a masked placeholder");
      if (info.mcpFormat === "toml") {
        const cur = exists ? fs.readFileSync(file, "utf8") : "";
        const names = new Set(Object.keys(parseToml(cur).mcp_servers || {}));
        const fresh = adds.filter((a) => !names.has(a.name));
        if (!fresh.length) continue;
        if (exists) backups.push(backup(file, now));
        writeAtomic(file, `${cur.replace(/\s*$/, "")}${cur.trim() ? "\n" : ""}${fresh.map((a) => tomlSection(a.name, a.def)).join("\n")}\n`.replace(/^\n+/, ""));
      } else {
        const j = readMcpConfigForWrite(file); // damaged: backed up, left untouched, skipped with a position-only reason
        const servers = { ...j.mcpServers };
        let added = 0;
        for (const a of adds) if (!(a.name in servers)) {
          servers[a.name] = a.def;
          added++;
        }
        if (!added) continue;
        if (exists) backups.push(backup(file, now));
        writeAtomic(file, `${JSON.stringify({ ...j, mcpServers: servers }, null, 2)}\n`);
      }
      for (const a of adds) actions[a.index] = { ...actions[a.index], done: true };
    } catch (e) {
      for (const a of adds)
        actions[a.index] = { ...actions[a.index], action: "skip", reason: `failed: ${String(e?.message || e).slice(0, 160)}` };
    }
  }
  return { actions, backups, summary: summarize(actions) };
}

// ==== Reach — which CLI really sees a skill (PLG-03) ====

const fileSha256 = (p) => {
  const t = readText(p);
  return t == null ? null : crypto.createHash("sha256").update(t, "utf8").digest("hex");
};

/**
 * v2.5.0 (PLG-03): where does this skill / plugin really reach? -> { claude, agy, codex: "native" | "bridged" | "none",
 * accountScope: "Default account" }. "native" = that CLI loads it from its own folder; "bridged" ONLY when a
 * hash-equal SKILL.md copy exists in that CLI's skills folder (a same-name but different skill is "none"). Pooled
 * accounts use separate homes, so reach is claimed for the Default account only. Every UI reach badge comes from here.
 */
export function computeReach(item, { skills = [], homeDir = os.homedir(), projectPath = null } = {}) {
  const out = { claude: "none", agy: "none", codex: "none", accountScope: "Default account" };
  if (!item || typeof item !== "object") return out;
  if (item.kind === "plugin" && Object.hasOwn(out, item.cli)) {
    out[item.cli] = "native";
    return out;
  }
  const srcHash = item.path ? fileSha256(item.path) : null;
  for (const cli of ["claude", "agy", "codex"]) {
    const info = bridgeTargetInfo(CLI_BRIDGE_TARGET[cli], { homeDir, projectPath });
    if (NATIVE_SKILL_SOURCES[cli].includes(item.source) || (item.path && isInside(info.skillsDir, item.path))) {
      out[cli] = "native";
      continue;
    }
    if (!srcHash || !item.slug) continue;
    const own = path.join(info.skillsDir, item.slug);
    const candidates = new Set(safeSkillFile(info.skillsDir, own) ? [path.join(own, "SKILL.md")] : []);
    for (const s of Array.isArray(skills) ? skills : [])
      if (s && s.slug === item.slug && s.path && s.path !== item.path && NATIVE_SKILL_SOURCES[cli].includes(s.source))
        candidates.add(s.path);
    for (const c of candidates) if (path.resolve(c) !== path.resolve(item.path) && fileSha256(c) === srcHash) { out[cli] = "bridged"; break; }
  }
  return out;
}

/** v2.5.0: a skill that can be shared as one standalone SKILL.md (plugin-bundled skills stay with their plugin). */
export const isPortableSkill = (s) => Boolean(s && s.path && !s.plugin && path.basename(s.path) === "SKILL.md");

// ==== Snapshot for the Extensions page ====

export function extensionsSnapshot({ homeDir = os.homedir(), dataDir = null, projectPath = null, extensions = DEFAULT_EXTENSIONS } = {}) {
  const skills = discoverSkills({ homeDir, dataDir, projectPath, extensions });
  const rules = discoverRules({ homeDir, dataDir, projectPath, extensions });
  const mcpServers = discoverMcpServers({ homeDir, dataDir, extensions });
  const plugins = listPlugins({ dataDir, extensions });
  const bridges = BRIDGE_TARGETS.map((t) => {
    const i = bridgeTargetInfo(t, { homeDir, projectPath });
    return { id: t, skillsDir: i.skillsDir, ruleFile: i.ruleFile, mcpFile: i.mcpFile, installed: fs.existsSync(path.dirname(i.skillsDir)) };
  });
  return {
    skills: skills.map(({ bytes, ...s }) => s), // eslint-disable-line no-unused-vars
    rules, mcpServers, plugins, bridges,
  };
}
