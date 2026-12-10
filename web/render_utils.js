// Pure rendering helpers shared by the UI and the unit tests (no DOM access at import time).
import { esc } from "./api.js";

const KEYWORDS = new Set(["const", "let", "var", "function", "return", "if", "else", "for", "while", "import", "export", "from", "class", "new", "await", "async", "try", "catch", "throw", "def", "fn", "pub", "use", "struct", "impl", "true", "false", "null", "undefined", "None", "True", "False", "self", "this", "type", "interface", "enum", "match", "switch", "case", "break", "continue", "static", "public", "private"]);
const isIdStart = (c) => /[A-Za-z_$]/.test(c);
const isId = (c) => /[A-Za-z0-9_$]/.test(c);
const isDigit = (c) => c >= "0" && c <= "9";

/**
 * Single-pass syntax tinting for ONE line of raw (unescaped) code. The line is scanned exactly once into tokens
 * (string / comment / number / keyword / plain); every token's text is HTML-escaped on its own and wrapped at most
 * once. Highlighting can therefore never nest inside or corrupt earlier markup (no stray `class="str">` text), and raw
 * `<tag>` / `&` / quotes in the code always come out escaped.
 */
export function tint(code) {
  const s = String(code ?? "");
  const out = [];
  let plain = "";
  const flush = () => { if (plain) { out.push(esc(plain)); plain = ""; } };
  const wrap = (cls, text) => { flush(); out.push(`<span class="${cls}">${esc(text)}</span>`); };
  let i = 0;
  while (i < s.length) {
    const c = s[i]; const n = s[i + 1];
    // line comments: //, --  (SQL/Lua need a following space), #  (only at line start or after whitespace)
    if ((c === "/" && n === "/") || (c === "#" && (i === 0 || /\s/.test(s[i - 1])) && n !== "{" && n !== "[" && n !== "!")) { wrap("com", s.slice(i)); i = s.length; break; }
    if (c === "<" && s.startsWith("<!--", i)) { const e = s.indexOf("-->", i + 4); const end = e < 0 ? s.length : e + 3; wrap("com", s.slice(i, end)); i = end; continue; }
    if (c === "/" && n === "*") { const e = s.indexOf("*/", i + 2); const end = e < 0 ? s.length : e + 2; wrap("com", s.slice(i, end)); i = end; continue; }
    if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < s.length && s[j] !== c) j += s[j] === "\\" ? 2 : 1;
      const end = Math.min(s.length, j + 1);
      wrap("str", s.slice(i, end)); i = end; continue;
    }
    if (isDigit(c) && (i === 0 || !isId(s[i - 1]))) {
      const m = /^(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?)n?/.exec(s.slice(i));
      const tok = m ? m[0] : c;
      if (!isId(s[i + tok.length] || "")) { wrap("num", tok); i += tok.length; continue; }
    }
    if (isIdStart(c)) {
      let j = i + 1; while (j < s.length && isId(s[j])) j++;
      const word = s.slice(i, j);
      if (KEYWORDS.has(word)) wrap("kw", word); else plain += word;
      i = j; continue;
    }
    plain += c; i++;
  }
  flush();
  return out.join("");
}

/** Classify one unified-diff line and render it as a `.dl` span (code lines are tinted, meta lines escaped). */
export function diffLineHtml(l) {
  const line = String(l ?? "");
  if (/^(diff |index |\+\+\+ |--- |new file|deleted file|similarity |rename |old mode|new mode)/.test(line)) return `<span class="dl meta">${esc(line)}</span>`;
  if (line.startsWith("@@")) return `<span class="dl hunk">${esc(line)}</span>`;
  if (line.startsWith("+")) return `<span class="dl add">+${tint(line.slice(1))}</span>`;
  if (line.startsWith("-")) return `<span class="dl del">-${tint(line.slice(1))}</span>`;
  if (line.startsWith("\\")) return `<span class="dl meta">${esc(line)}</span>`;
  return `<span class="dl">${tint(line) || " "}</span>`;
}

const ATTACHMENT_PATH = /^\/api\/attachments\/[\w-]+\.(?:png|jpe?g|gif|webp)$/i;

/**
 * Inline image URLs found in a chat message, restricted to THIS app's own origin: relative `/api/attachments/...`
 * paths, or absolute URLs whose origin is exactly `origin` (window.location.origin) and whose path is an attachment
 * or image under /api/. Other local ports / hosts are never loaded.
 */
export function inlineImageUrls(text, origin) {
  const out = [];
  const src = String(text || "");
  for (const m of src.matchAll(/https?:\/\/[^\s)<>"']+|\/api\/attachments\/[\w-]+\.(?:png|jpe?g|gif|webp)/gi)) {
    const raw = m[0];
    if (raw.startsWith("/")) {
      // relative path: must not be part of a longer absolute URL (handled by the absolute branch)
      const before = src.slice(Math.max(0, m.index - 1), m.index);
      if (/[\w.:/-]/.test(before)) continue;
      if (ATTACHMENT_PATH.test(raw)) out.push(raw);
      continue;
    }
    let u;
    try { u = new URL(raw); } catch { continue; }
    if (!origin || u.origin !== origin) continue;
    if (!/^\/api\/[\w/.-]+\.(?:png|jpe?g|gif|webp)$/i.test(u.pathname)) continue;
    out.push(u.pathname + u.search);
  }
  return [...new Set(out)];
}

// ------------------------------------------------------------------ v1.2.2 smart clickable links
// Every link in a chat message becomes an <a data-link-kind="web|image|file" data-href="..."> with NO href (so a click
// can never navigate the app window); app.js routes clicks to the default browser, the Side Preview Panel or Explorer.
// Targets are classified from the RAW text and every label / target is HTML-escaped exactly once (zero XSS).

export const IMAGE_LINK_RE = /\.(?:png|jpe?g|webp|gif)$/i;
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const DRIVE_RE = /^[a-z]:[\\/]/i;
const TRAIL_PUNCT = /[.,;:!?'"*_~]+$/; // sentence punctuation + closing markdown emphasis (**url**)

/** Drop trailing sentence punctuation and an unbalanced closing parenthesis from a bare link. */
function trimBare(s) {
  let t = s;
  for (let i = 0; i < 4; i++) {
    const before = t;
    t = t.replace(TRAIL_PUNCT, "");
    if (t.endsWith(")") && (t.match(/\(/g) || []).length < (t.match(/\)/g) || []).length) t = t.slice(0, -1);
    if (t === before) break;
  }
  return t;
}

/** Local path from a file:/// URL ("file:///C:/a%20b/x.png" -> "C:/a b/x.png"), or null (network / invalid). */
function fileUrlToPath(t) {
  if (!/^file:\/\/\//i.test(t)) return null;
  let p;
  try { p = decodeURIComponent(t.slice(7)); } catch { return null; }
  if (/^\/[a-z]:[\\/]/i.test(p)) p = p.slice(1);
  return p;
}

/**
 * Classify a link target: { kind: "web" | "image" | "file", target } or null when it must not become a link
 * (javascript: / cmd: / data: / any other scheme, UNC network paths, wildcards, control characters).
 */
export function classifyLink(raw) {
  let t = String(raw ?? "").trim();
  if (!t || t.length > 2048 || /[\0-\x1f\x7f]/.test(t)) return null;
  if (/^https?:\/\//i.test(t)) {
    let u; try { u = new URL(t); } catch { return null; }
    if ((u.protocol !== "http:" && u.protocol !== "https:") || !u.hostname) return null;
    return { kind: "web", target: u.href };
  }
  if (/^\/api\/attachments\/[\w-]+\.(?:png|jpe?g|gif|webp)$/i.test(t)) return { kind: "image", target: t };
  if (/^file:/i.test(t)) { t = fileUrlToPath(t); if (!t) return null; }
  else if (SCHEME_RE.test(t) && !DRIVE_RE.test(t)) return null;
  if (/^[\\/]{2}/.test(t) || /["*?<>|]/.test(t) || t.startsWith("#")) return null;
  t = t.replace(/#L\d+(?:-L?\d+)?$/i, ""); // file.js#L10 line anchors
  if (!DRIVE_RE.test(t)) t = t.replace(/:\d+(?::\d+)?$/, ""); // app.js:120 / app.js:120:4
  if (DRIVE_RE.test(t) ? t.indexOf(":", 2) !== -1 : t.includes(":")) return null;
  if (!t || t === "." || t === "..") return null;
  return { kind: IMAGE_LINK_RE.test(t) ? "image" : "file", target: t };
}

const WIN_PATH_FULL = /^[a-z]:[\\/][^\s<>"'`|*?]*$/i;
const REL_PATH_FULL = /^(?:\.{1,2}[\\/])?(?:[\w@.-]+[\\/])+[\w@.-]+\.(?=[A-Za-z0-9]{0,7}[A-Za-z])[A-Za-z0-9]{1,8}(?::\d+(?::\d+)?)?$/;
/** True when a whole string (e.g. an inline `code` span) is a local path or web URL worth making clickable. */
export function looksLikeLinkTarget(s) {
  const t = String(s ?? "").trim();
  return /^https?:\/\/\S+$/i.test(t) || /^file:\/\/\/\S+$/i.test(t) || WIN_PATH_FULL.test(t) || REL_PATH_FULL.test(t);
}

const LINK_TIP = { web: "Open in browser", image: "Preview image", file: "Show in Explorer" };
/** One clickable link. `labelHtml` must already be safe HTML; the target is escaped here. */
export function linkHtml(link, labelHtml) {
  const k = link.kind;
  return `<a class="lnk lnk-${k}" role="link" tabindex="0" data-link-kind="${k}" data-href="${esc(link.target)}" data-tip="${esc(`${LINK_TIP[k]} · ${link.target}`)}">${labelHtml}</a>`;
}

// code span | [label](<target>) | [label](target, one level of (parens)) | bare http(s) / file:/// URL | Windows path | relative path with a folder + extension
const INLINE_TOKEN_RE = /`([^`\n]+)`|\[([^\]\n]{1,300})\]\(<([^>\n]{1,2048})>\)|\[([^\]\n]{1,300})\]\(((?:[^()\s]|\([^()\s]*\)){1,2048})\)|((?:https?:\/\/|file:\/\/\/)[^\s<>"'`]+)|((?<![\w/\\])[a-z]:[\\/][^\s<>"'`|*?]*)|((?<![\w/\\:.@-])(?:\.{1,2}[\\/])?(?:[\w@.-]+[\\/])+[\w@.-]+\.(?=[A-Za-z0-9]{0,7}[A-Za-z])[A-Za-z0-9]{1,8}(?::\d+(?::\d+)?)?(?![\w/\\]))/gi;

/**
 * Inline markdown for ONE raw (unescaped) line: `code`, **bold**, *italic* and clickable links. Tokens are cut out of
 * the raw text first (placeholders), the rest is escaped, bold / italic applied, then the token HTML is put back, so
 * nothing in the message can inject markup.
 */
export function renderInline(raw) {
  const src = String(raw ?? "").replace(/[\0\uE000\uE001]/g, "");
  const parts = [];
  const hold = (html) => `\uE000${parts.push(html) - 1}\uE001`;
  const text = src.replace(INLINE_TOKEN_RE, (all, code, mdLabelA, mdTargetA, mdLabelB, mdTargetB, url, win, rel) => {
    if (code !== undefined) {
      const link = looksLikeLinkTarget(code) ? classifyLink(code) : null;
      return hold(link ? `<code>${linkHtml(link, esc(code))}</code>` : `<code>${esc(code)}</code>`);
    }
    if (mdLabelA !== undefined || mdLabelB !== undefined) {
      const label = mdLabelA ?? mdLabelB; const target = mdTargetA ?? mdTargetB;
      const link = classifyLink(target);
      const labelHtml = esc(label).replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>");
      return link ? hold(linkHtml(link, labelHtml)) : all;
    }
    const bare = url ?? win ?? rel;
    const trimmed = trimBare(bare);
    const rest = bare.slice(trimmed.length);
    const link = classifyLink(trimmed);
    return link ? hold(linkHtml(link, esc(trimmed))) + rest : all;
  });
  const html = esc(text)
    .replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>")
    .replace(/(^|[\s(])\*([^*\s][^*]*)\*(?=[\s).,]|$)/g, "$1<i>$2</i>");
  return html.replace(/\uE000(\d+)\uE001/g, (_, i) => parts[Number(i)] ?? "");
}

/** Every link target in a raw message ({ kind, target } list, deduped) - used by tests and the image side panel. */
export function extractLinks(raw) {
  const out = []; const seen = new Set();
  const html = String(raw ?? "").split("\n").map((l) => renderInline(l)).join("\n");
  for (const m of html.matchAll(/data-link-kind="(web|image|file)" data-href="([^"]*)"/g)) {
    const target = m[2].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
    const key = `${m[1]}|${target}`;
    if (!seen.has(key)) { seen.add(key); out.push({ kind: m[1], target }); }
  }
  return out;
}

/** File name of a local path / URL target ("C:\\a\\b.png" -> "b.png"). */
export const baseName = (p) => String(p ?? "").replace(/[\\/]+$/, "").split(/[\\/]/).pop() || String(p ?? "");
