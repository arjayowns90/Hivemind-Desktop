// Shared, read-once repo index for the permanent guard suite (tests/guards/*.guard.mjs, run by scripts/run_guards.mjs).
// One synchronous walk reads every source file (JS/MJS/CJS, Rust, CSS, HTML, JSON, Markdown, NSIS, PowerShell, Python,
// TOML, YAML workflows) into memory; every guard queries this index instead of touching the disk again, so the whole suite stays < 2 s.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const SKIP_DIRS = Object.freeze(["node_modules", "target", "dist", ".git", "mockups"]);
export const SCAN_EXTS = Object.freeze([".js", ".mjs", ".cjs", ".rs", ".css", ".html", ".json", ".md", ".nsh", ".nsi", ".ps1", ".py", ".toml", ".yml", ".yaml"]);
const MAX_FILE_BYTES = 4 * 1024 * 1024;

/** v2.4.5: one source file as utf8 text with CRLF normalized to LF, so guard regexes and mutation anchors (written
 *  against LF sources) never fail on a Windows `core.autocrlf=true` checkout. */
export const normalizeEol = (text) => String(text).replace(/\r\n/g, "\n");
export function readSourceText(abs) { return normalizeEol(fs.readFileSync(abs, "utf8")); }

/** Walk `root` once and return Map<repo-relative posix path, utf8 text (LF-normalized)>. */
export function indexRepo(root = REPO_ROOT, { skipDirs = SKIP_DIRS, exts = SCAN_EXTS } = {}) {
  const files = new Map();
  const skip = new Set(skipDirs);
  const extSet = new Set(exts);
  const walk = (abs, rel) => {
    let entries;
    try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      const childAbs = path.join(abs, e.name);
      if (e.isDirectory()) { if (!skip.has(e.name)) walk(childAbs, childRel); continue; }
      if (!e.isFile() || !extSet.has(path.extname(e.name).toLowerCase())) continue;
      try {
        const st = fs.statSync(childAbs);
        if (st.size <= MAX_FILE_BYTES) files.set(childRel, readSourceText(childAbs));
      } catch { /* unreadable: skipped */ }
    }
  };
  walk(root, "");
  return files;
}

/** Index of `(`…`)`: from the "(" at `open`, the index of its matching ")" (quotes, template strings and comments skipped). */
export function matchParen(src, open, [o, c] = ["(", ")"]) {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const ch = src[i];
    if (ch === "'" && (src[i + 2] === "'" || (src[i + 1] === "\\" && src.indexOf("'", i + 2) - i <= 10))) { // char literal ('x', '\n', '\u{..}')
      i = src[i + 2] === "'" && src[i + 1] !== "\\" ? i + 2 : src.indexOf("'", i + 3);
      continue;
    }
    if (ch === "'" && /[A-Za-z_]/.test(src[i + 1] || "") && src[i + 2] !== "'" && /[&<\s,(]/.test(src[i - 1] || "")) continue; // Rust lifetime ('a, 'static)
    if (ch === "\"" || ch === "'" || ch === "`") {
      const q = ch;
      for (i++; i < src.length && src[i] !== q; i++) if (src[i] === "\\") i++;
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") { const nl = src.indexOf("\n", i); i = nl < 0 ? src.length : nl; continue; }
    if (ch === "/" && src[i + 1] === "*") { const end = src.indexOf("*/", i + 2); i = end < 0 ? src.length : end + 1; continue; }
    if (ch === "/" && /[(,=:[!&|?{};]\s*$|\breturn\s*$/.test(src.slice(Math.max(0, i - 12), i))) { // JS regex literal
      let inClass = false;
      for (i++; i < src.length && src[i] !== "\n"; i++) {
        if (src[i] === "\\") { i++; continue; }
        if (src[i] === "[") inClass = true;
        else if (src[i] === "]") inClass = false;
        else if (src[i] === "/" && !inClass) break;
      }
      continue;
    }
    if (ch === o) depth++;
    else if (ch === c && --depth === 0) return i;
  }
  return -1;
}

/** Body text of the first `{ … }` block that starts at or after `from` (brace matched), or "". */
export function blockAfter(src, from) {
  const open = src.indexOf("{", from);
  if (open < 0) return "";
  const end = matchParen(src, open, ["{", "}"]);
  return end < 0 ? src.slice(open) : src.slice(open, end + 1);
}

/** Every call `name(args)` matched by `nameRe` (must have a capture-free pattern; flags "g" added). */
export function findCalls(src, nameRe) {
  const re = new RegExp(nameRe.source, nameRe.flags.includes("g") ? nameRe.flags : `${nameRe.flags}g`);
  const out = [];
  for (const m of src.matchAll(re)) {
    const open = src.indexOf("(", m.index);
    if (open < 0) continue;
    const close = matchParen(src, open);
    out.push({ index: m.index, name: m[0], args: close < 0 ? src.slice(open + 1, open + 2000) : src.slice(open + 1, close), line: src.slice(0, m.index).split("\n").length });
  }
  return out;
}

/** Rust source with every `#[cfg(test)]` item (normally `mod tests { … }`) removed. */
export function stripRustTests(src) {
  let out = "";
  let pos = 0;
  const re = /#\[cfg\(test\)\]/g;
  let m;
  while ((m = re.exec(src))) {
    if (m.index < pos) continue;
    out += src.slice(pos, m.index);
    const brace = src.indexOf("{", m.index);
    const semi = src.indexOf(";", m.index);
    if (brace < 0 || (semi >= 0 && semi < brace)) { pos = semi < 0 ? src.length : semi + 1; continue; }
    const end = matchParen(src, brace, ["{", "}"]);
    pos = end < 0 ? src.length : end + 1;
    out += src.slice(m.index, pos).replace(/[^\n]/g, ""); // keep line numbers stable
    re.lastIndex = pos;
  }
  return out + src.slice(pos);
}

/** JS / CSS source without `//` or `/* … *\/` comments (single-pass string-aware so `/*` inside `//` or strings never eats code). */
export function stripJsComments(src) {
  const s = String(src);
  let out = stripped.get(s);
  if (out === undefined) {
    if (stripped.size >= 1000) stripped.clear();
    out = stripComments(s);
    stripped.set(s, out);
  }
  return out;
}
/** Source text -> stripped text: several guards read the same big files, and the mutation suite runs them hundreds of times. */
const stripped = new Map();
function stripComments(s) {
  let out = "";
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    const nx = s[i + 1];
    // Preserve strings intact (single/double cannot span unescaped newline, so quotes inside regexes can't desync)
    if (ch === "\"" || ch === "'" || ch === "`") {
      const q = ch;
      out += ch;
      i++;
      while (i < s.length) {
        const c = s[i];
        if (q !== "`" && c === "\n") break;
        out += c;
        i++;
        if (c === "\\" && i < s.length) { out += s[i++]; continue; }
        if (c === q) break;
      }
      continue;
    }
    // Line comment `// ...`
    if (ch === "/" && nx === "/") {
      i += 2;
      while (i < s.length && s[i] !== "\n") i++;
      continue;
    }
    // Block comment `/* ... */` (preserve newlines for stable line numbers)
    if (ch === "/" && nx === "*") {
      i += 2;
      while (i < s.length && !(s[i] === "*" && s[i + 1] === "/")) {
        if (s[i] === "\n") out += "\n";
        i++;
      }
      if (i < s.length) i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Build the shared scan context once. Guards use:
 *  ctx.root, ctx.files (Map), ctx.text(rel) -> string | null, ctx.has(rel), ctx.list({ under, ext, exclude }) -> [{ rel, text }],
 *  ctx.rust(rel) -> non-test Rust code (cached), ctx.json(rel) -> parsed JSON (cached), ctx.guardMetas (set by the runner).
 */
export function createScanContext(root = REPO_ROOT, opts = {}) {
  const t0 = performance.now();
  const files = opts.files instanceof Map ? opts.files : indexRepo(root, opts);
  const rustCache = new Map();
  const jsonCache = new Map();
  const ctx = {
    root,
    files,
    scanMs: performance.now() - t0,
    guardMetas: [],
    text: (rel) => (files.has(rel) ? files.get(rel) : null),
    has: (rel) => files.has(rel) || fs.existsSync(path.join(root, rel)),
    list({ under = "", ext = null, exclude = [] } = {}) {
      const exts = ext ? (Array.isArray(ext) ? ext : [ext]) : null;
      const pre = under ? `${under.replace(/\/+$/, "")}/` : "";
      const out = [];
      for (const [rel, text] of files) {
        if (pre && !rel.startsWith(pre)) continue;
        if (exts && !exts.some((e) => rel.endsWith(e))) continue;
        if (exclude.some((x) => rel === x || rel.startsWith(`${x.replace(/\/+$/, "")}/`))) continue;
        out.push({ rel, text });
      }
      return out;
    },
    rust(rel) {
      if (!rustCache.has(rel)) rustCache.set(rel, files.has(rel) ? stripRustTests(files.get(rel)) : null);
      return rustCache.get(rel);
    },
    json(rel) {
      if (!jsonCache.has(rel)) { let v = null; try { v = JSON.parse(files.get(rel)); } catch { v = null; } jsonCache.set(rel, v); }
      return jsonCache.get(rel);
    },
  };
  return ctx;
}

/** Small result helpers so every guard reports the same shape: { rule, ok, detail, files? }. */
export const pass = (rule, detail = "ok") => ({ rule, ok: true, detail });
export const fail = (rule, detail, files = undefined) => ({ rule, ok: false, detail, ...(files && files.length ? { files } : {}) });
/** One result for a rule from a list of problems (empty list = pass). */
export const verdict = (rule, problems, okDetail = "ok") => (problems.length ? fail(rule, problems.slice(0, 12).join("\n") + (problems.length > 12 ? `\n…(+${problems.length - 12} more)` : ""), [...new Set(problems.map((p) => String(p).split(":")[0]))].slice(0, 20)) : pass(rule, okDetail));
