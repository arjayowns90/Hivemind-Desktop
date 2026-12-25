// Pure rendering helpers shared by the UI and the unit tests (no DOM access at import time).
import { esc } from "./api.js";
import { stepCardSig } from "./step_checklist.js";
import { cleanUserText, hasImportWrappers, extractVisualizations, hasVizMarkers } from "./import_text.js";

export { extractVisualizations };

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

export const IMAGE_LINK_RE = /\.(?:png|jpe?g|webp|gif|bmp|svg)$/i; // v1.2.18: + .bmp / .svg (full-window viewer)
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

// v1.2.26 audit R2: a WHOLE code span / quoted string may hold apostrophes and spaces (C:\Clients\O'Connor\a.png,
// C:\Bob's Docs\notes.md): it is delimited, so it is one path. Before, ' (and spaces) disqualified it entirely.
const WIN_PATH_FULL = /^[a-z]:[\\/](?:[^\s<>"'`|*?]|'|[ \t](?=\S))*$/i;
const REL_PATH_FULL = /^(?:\.{1,2}[\\/])?(?:[\w@.-]+[\\/])+[\w@.-]+\.(?=[A-Za-z0-9]{0,7}[A-Za-z])[A-Za-z0-9]{1,8}(?::\d+(?::\d+)?)?$/;
/** True when a whole string (e.g. an inline `code` span) is a local path or web URL worth making clickable. */
export function looksLikeLinkTarget(s) {
  const t = String(s ?? "").trim();
  return /^https?:\/\/\S+$/i.test(t) || /^file:\/\/\/\S+$/i.test(t) || WIN_PATH_FULL.test(t) || REL_PATH_FULL.test(t);
}

const LINK_TIP = { web: "Open in browser", image: "Preview image", file: "Open file" }; // v2.3: the click action follows Settings › Chat Links
/** One clickable link. `labelHtml` must already be safe HTML; the target is escaped here. */
export function linkHtml(link, labelHtml) {
  const k = link.kind;
  return `<a class="lnk lnk-${k}" role="link" tabindex="0" data-link-kind="${k}" data-href="${esc(link.target)}" data-tip="${esc(`${LINK_TIP[k]} · ${link.target}`)}">${labelHtml}</a>`;
}

// code span | [label](<target>) | [label](target, one level of (parens)) | bare http(s) / file:/// URL | Windows path | relative path with a folder + extension
const INLINE_TOKEN_RE = /`([^`\n]+)`|\[([^\]\n]{1,300})\]\(<([^>\n]{1,2048})>\)|\[([^\]\n]{1,300})\]\(((?:[^()\s]|\([^()\s]*\)){1,2048})\)|((?:https?:\/\/|file:\/\/\/)[^\s<>"'`]+)|"(?![a-z]:[^"\n]*[,;] )([a-z]:[\\/][^"\n<>|*?`]{0,1024})"|((?<![\w/\\])[a-z]:[\\/](?:[^\s<>"'`|*?]|(?<=\w)'(?=\w))*)|((?<![\w/\\:.@-])(?:\.{1,2}[\\/])?(?:[\w@.-]+[\\/])+[\w@.-]+\.(?=[A-Za-z0-9]{0,7}[A-Za-z])[A-Za-z0-9]{1,8}(?::\d+(?::\d+)?)?(?![\w/\\]))/gi;

/**
 * Inline markdown for ONE raw (unescaped) line: `code`, **bold**, *italic* and clickable links. Tokens are cut out of
 * the raw text first (placeholders), the rest is escaped, bold / italic applied, then the token HTML is put back, so
 * nothing in the message can inject markup.
 */
export function renderInline(raw) {
  const src = String(raw ?? "").replace(/[\0\uE000\uE001]/g, "");
  const parts = [];
  const hold = (html) => `\uE000${parts.push(html) - 1}\uE001`;
  const text = src.replace(INLINE_TOKEN_RE, (all, code, mdLabelA, mdTargetA, mdLabelB, mdTargetB, url, qwin, win, rel) => {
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
    if (qwin !== undefined) {
      // v1.2.26 audit R2: "C:\Bob's Docs\notes.md" (double-quoted, may contain spaces / apostrophes) = one link
      const link = /\S$/.test(qwin) ? classifyLink(qwin) : null;
      return link ? `"${hold(linkHtml(link, esc(qwin)))}"` : all;
    }
    const bare = url ?? win ?? rel;
    // v1.2.26 audit R2: bare Windows paths keep an in-word apostrophe (O'Connor) but not a trailing possessive ('s)
    const trimmed = win !== undefined ? trimBare(bare.replace(/(\.[A-Za-z0-9]{1,8})'s$/i, "$1")) : trimBare(bare);
    const rest = bare.slice(trimmed.length);
    const link = classifyLink(trimmed);
    return link ? hold(linkHtml(link, esc(trimmed))) + rest : all;
  });
  const html = esc(text)
    .replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>")
    .replace(/~~([^~\n]+)~~/g, "<s>$1</s>")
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
/** v1.2.4 Add project: a picked folder's name for an empty Name box ("" for a drive root like C:\ or a blank path). */
export const projectNameFromFolder = (p) => {
  const s = String(p ?? "").trim();
  if (!s || /^[A-Za-z]:[\\/]*$/.test(s) || /^[\\/]+$/.test(s)) return "";
  return baseName(s).trim().slice(0, 120);
};

// ------------------------------------------------------------------ v1.2.3 1:1 chat formatting
// Full markdown (headings, lists, tables, quotes, rules, fenced code with a language badge + Copy), real per-message
// timestamps, collapsible "Worked for ..." tool / task / thinking dropdowns and attachment chips. Every piece of
// message text is HTML-escaped exactly once (renderInline / esc / tint); no raw message HTML ever reaches the DOM.

/** Render-time safety net: imported user turns never show raw <USER_REQUEST> / <ADDITIONAL_METADATA> wrappers. */
export function stripImportWrappers(text) {
  const s = String(text ?? "");
  return hasImportWrappers(s) ? cleanUserText(s) : s;
}

const PLAIN_LANGS = new Set(["", "text", "txt", "plain", "plaintext", "md", "markdown", "output", "console", "log"]);
/** One fenced code block: language badge + Copy button; diff lines coloured, code tinted, everything escaped. */
export function codeBlockHtml(lang, body) {
  const l = String(lang || "").trim().toLowerCase().slice(0, 24);
  const lines = String(body ?? "").replace(/\n$/, "").split("\n");
  const isDiff = l === "diff" || l === "patch" || (!l && lines.some((x) => /^@@ /.test(x)));
  const inner = isDiff ? lines.map(diffLineHtml).join("") : lines.map((x) => (PLAIN_LANGS.has(l) ? esc(x) : tint(x))).join("\n");
  return `<div class="code-block"><div class="code-head"><span class="code-lang">${esc(l || (isDiff ? "diff" : "code"))}</span><button type="button" class="code-copy" data-copy-code data-tip="Copy code">Copy</button></div><pre class="code${isDiff ? " diff" : ""}"><code>${inner}</code></pre></div>`;
}

const LIST_RE = /^(\s*)([-*+•]|\d{1,9}[.)])\s+(.*)$/;
// ATX heading. Linear-time: a single [ \t]+ run followed by a greedy capture that always succeeds on the first try, so long
// space runs cannot trigger catastrophic backtracking. Closing #s and surrounding whitespace are trimmed in headingText().
const HEADING_RE = /^[ \t]{0,3}(#{1,6})(?:[ \t]+([^\r\n]*))?$/;
function headingText(raw) {
  let s = String(raw || "").trim();
  let k = s.length;
  while (k > 0 && s[k - 1] === "#") k--;
  if (k < s.length && (k === 0 || s[k - 1] === " " || s[k - 1] === "\t")) s = s.slice(0, k).trim();
  return s;
}
const TABLE_SEP_RE = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
// v2.0.0 rich chat: cells split on unescaped pipes outside code spans. A code span opens only on a backtick run that has a
// matching closing run of the SAME length later in the row (``a | b`` stays one cell; an unpaired ` as in it`s no longer
// swallows every later pipe of the row into one cell). \| is a literal pipe everywhere (also inside code, like GFM).
const splitRow = (line) => {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const cells = []; let cur = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "\\" && s[i + 1] === "|") { cur += "|"; i++; continue; }
    if (ch === "`") {
      let n = 1; while (s[i + n] === "`") n++;
      const fence = "`".repeat(n);
      let k = i + n; let close = -1;
      while (k < s.length) {
        const at = s.indexOf(fence, k); if (at < 0) break;
        let m = fence.length; while (s[at + m] === "`") m++;
        if (m === n) { close = at; break; }
        k = at + m;
      }
      if (close < 0) { cur += fence; i += n - 1; continue; }
      const body = s.slice(i + n, close).replace(/\\\|/g, "|");
      // ``a | b`` -> `a | b` so the single-backtick inline renderer shows one clean code span (no stray backticks)
      cur += n > 1 && !body.includes("`") && body.trim() ? `\`${body.trim()}\`` : `${fence}${body}${fence}`;
      i = close + n - 1; continue;
    }
    if (ch === "|") { cells.push(cur.trim()); cur = ""; continue; }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
};
// A body row ends the table at a blank line or at the start of another block (heading, fence, quote, rule, list item).
const TABLE_BREAK_RE = /^\s{0,3}(?:#{1,6}(?:[ \t]|$)|`{3,}|~{3,}|>|([-*_])(?:\s*\1){2,}\s*$|(?:[-*+•]|\d{1,9}[.)])\s)/;
/** True when lines[i] is a GFM table header: next line is a delimiter row with the SAME number of columns. */
const isTableStart = (lines, i) => {
  const line = lines[i]; const sep = lines[i + 1];
  return typeof sep === "string" && line.includes("|") && sep.includes("|") && sep.includes("-") && TABLE_SEP_RE.test(sep)
    && splitRow(line).length === splitRow(sep).length;
};
function tableHtml(head, sep, rows) {
  const aligns = splitRow(sep).map((c) => (/^:-+:$/.test(c) ? "center" : /-:$/.test(c) ? "right" : /^:-/.test(c) ? "left" : ""));
  const cell = (tag, c, i) => `<${tag}${aligns[i] ? ` class="al-${aligns[i]}"` : ""}>${renderInline(c)}</${tag}>`;
  const cols = splitRow(head).length;
  const fit = (cells) => { const out = cells.slice(0, cols); while (out.length < cols) out.push(""); return out; };
  return `<div class="md-table"><table><thead><tr>${fit(splitRow(head)).map((c, i) => cell("th", c, i)).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${fit(splitRow(r)).map((c, i) => cell("td", c, i)).join("")}</tr>`).join("")}</tbody></table></div>`;
}
const indentOf = (s) => s.replace(/\t/g, "    ").length;
function listHtml(items) {
  if (!items.length) return "";
  const base = items[0].indent;
  const ordered = items[0].ordered;
  const lis = []; let cur = null; let kids = [];
  const close = () => { if (cur) lis.push(`<li>${cur}${kids.length ? listHtml(kids) : ""}</li>`); cur = null; kids = []; };
  for (const it of items) {
    if (it.indent <= base + 1 || cur === null) { close(); cur = it.html; } else kids.push(it);
  }
  close();
  const start = ordered && items[0].start !== 1 ? ` start="${items[0].start}"` : "";
  return ordered ? `<ol${start}>${lis.join("")}</ol>` : `<ul>${lis.join("")}</ul>`;
}
const taskBox = (t) => t.replace(/^\[( |x|X)\]\s+/, (_, x) => (x === " " ? "☐ " : "☑ "));

/**
 * Markdown -> safe HTML for chat messages: # to #### headings, - / * / 1. lists (nested by indent, task boxes),
 * **bold** *italic* ~~strike~~ `code`, ``` fenced code ``` (language badge + Copy), | tables |, > quotes, --- rules,
 * and clickable web / local file / image links (renderInline).
 */
export function renderMarkdown(text, depth = 0) {
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  const out = []; let para = [];
  const flushPara = () => { if (para.length) { out.push(`<p>${para.map((l) => renderInline(l)).join("<br>")}</p>`); para = []; } };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = /^\s*(`{3,}|~{3,})\s*([\w+#.-]*)[^\n]*$/.exec(line);
    if (fence) {
      flushPara();
      const body = []; let j = i + 1;
      const closeRe = new RegExp(`^\\s*${fence[1][0] === "`" ? "`" : "~"}{${fence[1].length},}\\s*$`);
      while (j < lines.length && !closeRe.test(lines[j])) body.push(lines[j++]);
      out.push(codeBlockHtml(fence[2], body.join("\n")));
      i = j; continue;
    }
    if (!line.trim()) { flushPara(); continue; }
    const h = HEADING_RE.exec(line);
    if (h) { flushPara(); const n = Math.min(4, h[1].length); out.push(`<h${n} class="md-h">${renderInline(headingText(h[2]))}</h${n}>`); continue; }
    if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) { flushPara(); out.push("<hr>"); continue; }
    if (isTableStart(lines, i)) {
      flushPara();
      const rows = []; let j = i + 2;
      while (j < lines.length && lines[j].includes("|") && lines[j].trim() && !TABLE_BREAK_RE.test(lines[j])) rows.push(lines[j++]);
      out.push(tableHtml(line, lines[i + 1], rows.slice(0, 500)));
      i = j - 1; continue;
    }
    if (/^\s{0,3}>/.test(line)) {
      flushPara();
      const q = []; let j = i;
      while (j < lines.length && /^\s{0,3}>/.test(lines[j])) q.push(lines[j++].replace(/^\s{0,3}>\s?/, ""));
      out.push(`<blockquote>${depth < 4 ? renderMarkdown(q.join("\n"), depth + 1) : esc(q.join("\n"))}</blockquote>`);
      i = j - 1; continue;
    }
    const li = LIST_RE.exec(line);
    if (li) {
      flushPara();
      const items = []; let j = i;
      while (j < lines.length) {
        const m = LIST_RE.exec(lines[j]);
        if (m) { const ord = /\d/.test(m[2]); items.push({ indent: indentOf(m[1]), ordered: ord, start: ord ? parseInt(m[2], 10) : 1, html: renderInline(taskBox(m[3])) }); j++; continue; }
        if (lines[j].trim() && /^\s{2,}\S/.test(lines[j]) && items.length && !/^\s*(`{3,}|~{3,})/.test(lines[j]) && !isTableStart(lines, j)) { items[items.length - 1].html += `<br>${renderInline(lines[j].trim())}`; j++; continue; }
        break;
      }
      out.push(listHtml(items));
      i = j - 1; continue;
    }
    para.push(line.trimEnd());
  }
  flushPara();
  return out.join("");
}

// ---- per-message timestamps
const dayKey = (d, timeZone) => new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", ...(timeZone ? { timeZone } : {}) }).format(d);
/**
 * Compact message time: "7:09 PM" today, "Mon, Nov 30 · 7:09 PM" on another day this year, plus the year when older.
 * locale / timeZone are injectable (tests); the UI uses the user's own.
 */
export function formatMsgTime(at, { now = Date.now(), locale = undefined, timeZone = undefined } = {}) {
  const n = Number(at);
  if (!Number.isFinite(n) || n <= 0) return "";
  const d = new Date(n); const tz = timeZone ? { timeZone } : {};
  const time = new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit", ...tz }).format(d).replace(/[\u202f\u00a0]/g, " ");
  if (dayKey(d, timeZone) === dayKey(new Date(now), timeZone)) return time;
  const sameYear = dayKey(d, timeZone).slice(0, 4) === dayKey(new Date(now), timeZone).slice(0, 4);
  const date = new Intl.DateTimeFormat(locale, { weekday: "short", month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }), ...tz }).format(d).replace(/[\u202f\u00a0]/g, " ");
  return `${date} · ${time}`;
}
/** Full date + time for the timestamp tooltip. */
export function formatMsgTimeFull(at, { locale = undefined, timeZone = undefined } = {}) {
  const n = Number(at);
  if (!Number.isFinite(n) || n <= 0) return "";
  return new Intl.DateTimeFormat(locale, { dateStyle: "full", timeStyle: "medium", ...(timeZone ? { timeZone } : {}) }).format(new Date(n));
}
/** "<span class=msg-time>" for a message header ("" when the time is unknown). */
export function msgTimeHtml(at, opts) {
  const s = formatMsgTime(at, opts);
  return s ? `<span class="msg-time" data-tip="${esc(formatMsgTimeFull(at, opts))}">${esc(s)}</span>` : "";
}

/** "45s" · "1m 2s" · "1h 3m". */
export function fmtDuration(ms) {
  const s = Math.max(0, Math.round(Number(ms) / 1000));
  if (!Number.isFinite(s)) return "";
  if (s < 60) return `${Math.max(1, s)}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

// ---- collapsible activity (steps) + attachments
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** One-line activity summary: "Worked for 1m 2s · Ran 3 commands, edited 2 files, 4 tool calls". */
export function stepsSummary(meta = {}) {
  const steps = Array.isArray(meta?.steps) ? meta.steps : [];
  const count = (k) => steps.filter((s) => s?.kind === k).length;
  const edited = new Set(steps.filter((s) => s?.kind === "edit").map((s) => s.summary || s.name)).size;
  const parts = [];
  if (count("command")) parts.push(`ran ${plural(count("command"), "command")}`);
  if (edited) parts.push(`edited ${plural(edited, "file")}`);
  if (count("read")) parts.push(`read ${plural(count("read"), "file")}`);
  if (count("search")) parts.push(`searched ${plural(count("search"), "time")}`);
  if (count("agent")) parts.push(plural(count("agent"), "sub-agent"));
  if (count("tool")) parts.push(plural(count("tool"), "tool call"));
  if (!parts.length && count("thinking")) parts.push("thought");
  if (!parts.length && count("note")) parts.push(plural(count("note"), "update"));
  let act = parts.join(", ");
  if (act) act = act[0].toUpperCase() + act.slice(1);
  const dur = Number(meta?.durationMs) > 0 ? `Worked for ${fmtDuration(meta.durationMs)}` : "";
  return [dur, act].filter(Boolean).join(" · ");
}
const STEP_ICON = { command: "❯", edit: "✎", read: "≡", search: "⌕", agent: "◆", thinking: "✦", note: "•", tool: "⚙" };
const STEP_STATUS = { done: ["✓", "Done"], error: ["✕", "Failed"], canceled: ["–", "Canceled"] };
/** Collapsible <details class="msg-steps"> bar above an assistant reply ("" when the turn has no activity). */
export function stepsHtml(meta = {}) {
  const steps = Array.isArray(meta?.steps) ? meta.steps : [];
  const sum = stepsSummary(meta);
  if (!sum) return "";
  if (!steps.length) return `<div class="msg-worked">${esc(sum)}</div>`;
  const rows = steps.map((s) => {
    const kind = STEP_ICON[s?.kind] ? s.kind : "tool";
    const text = String(s?.summary || "");
    const link = text && looksLikeLinkTarget(text) ? classifyLink(text) : null;
    const st = STEP_STATUS[s?.status];
    return `<li class="ms-step k-${kind}${s?.status ? ` s-${esc(s.status)}` : ""}"><span class="ms-ico" aria-hidden="true">${STEP_ICON[kind]}</span><span class="ms-name">${esc(s?.name || kind)}</span>${text ? `<span class="ms-text">${link ? linkHtml(link, esc(text)) : esc(text)}</span>` : ""}${st ? `<span class="ms-st" data-tip="${st[1]}">${st[0]}</span>` : ""}</li>`;
  }).join("");
  return `<details class="msg-steps"><summary><span class="ms-caret" aria-hidden="true"></span><span class="ms-sum">${esc(sum)}</span><span class="ms-n">${steps.length}</span></summary><ol class="ms-list">${rows}</ol></details>`;
}

/**
 * Attachment chips / thumbnails. Native uploads ({ url, name }) and imported files ({ kind, path, name }) both work;
 * images open in the Side Preview Panel, files in Explorer (and both get the link right-click menu).
 * imageSrc(target) -> thumbnail URL (the app adds the access token); omitted = chips without thumbnails.
 */
export function attachmentsHtml(list, { imageSrc = null } = {}) {
  const items = Array.isArray(list) ? list : [];
  if (!items.length) return "";
  const chips = items.map((a) => {
    if (a?.url) return `<img class="att-img" src="${esc(imageSrc ? imageSrc(a.url) : a.url)}" data-src="${esc(a.url)}" alt="${esc(a.name || "image")}" tabindex="0" role="button" data-tip="${esc(a.name || "image")} · click to view full size">`;
    const name = String(a?.name || baseName(a?.path) || "attachment");
    const link = a?.path ? classifyLink(a.path) : null;
    const isImg = a?.kind === "image" || link?.kind === "image";
    if (!link) return `<span class="att-chip off"><span class="att-ico" aria-hidden="true">${isImg ? "🖼" : "📎"}</span>${esc(name)}</span>`;
    const thumb = isImg && imageSrc ? `<img class="att-thumb" src="${esc(imageSrc(link.target))}" alt="" loading="lazy">` : `<span class="att-ico" aria-hidden="true">${isImg ? "🖼" : "📎"}</span>`;
    return `<a class="att-chip lnk-${link.kind}" role="link" tabindex="0" data-link-kind="${link.kind}" data-href="${esc(link.target)}" data-tip="${esc(`${link.kind === "image" ? "View full size" : "Open file"} · ${link.target}`)}">${thumb}<span class="att-name">${esc(name)}</span></a>`;
  });
  return `<div class="thumbs att-row">${chips.join("")}</div>`;
}

// ------------------------------------------------------------------ v1.2.5 Antigravity-style chat pieces

/** Compact footer time: "now" · "5m ago" · today's clock time ("10:47") · "3d ago" (< 30 days) · else the date. */
export function relTime(at, { now = Date.now(), locale = undefined, timeZone = undefined } = {}) {
  const n = Number(at);
  if (!Number.isFinite(n) || n <= 0) return "";
  const diff = Math.max(0, now - n);
  if (diff < 60_000) return "now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (dayKey(new Date(n), timeZone) === dayKey(new Date(now), timeZone)) return formatMsgTime(n, { now, locale, timeZone });
  const days = Math.max(1, Math.floor(diff / 86_400_000));
  if (days < 30) return `${days}d ago`;
  return formatMsgTime(n, { now, locale, timeZone });
}
/** <span class="msg-time"> for the reply footer (full date + time on hover). */
export function footTimeHtml(at, opts) {
  const s = relTime(at, opts);
  const ts = Number(at);
  return s ? `<span class="msg-time"${Number.isFinite(ts) && ts > 0 ? ` data-at="${ts}"` : ""} data-tip="${esc(formatMsgTimeFull(at, opts))}">${esc(s)}</span>` : "";
}

/**
 * User-message attachments, split the Antigravity way: images become square 52 x 52 tiles perched above the bubble
 * (`tiles`), every other file stays a compact chip inside it (`chips`). Native uploads ({ url }) and imported image
 * files ({ kind: "image" | image path }) are tiles; click = Side Preview, right-click = the image menu (Explorer /
 * Default app / Copy path). An image without a usable path stays an "off" chip.
 */
export function userAttachmentsHtml(list, { imageSrc = null, large = false } = {}) {
  const items = Array.isArray(list) ? list : [];
  const tiles = []; const rest = [];
  // v1.2.7: imported chats show their real pasted screenshots as generous rounded previews (Claude Code / Codex look)
  const wrap = (html) => (tiles.length ? `<div class="att-tiles${large ? " att-large" : ""}">${html}</div>` : "");
  for (const a of items) {
    if (a?.url) {
      const name = String(a.name || "image");
      tiles.push(`<img class="att-img att-tile" src="${esc(imageSrc ? imageSrc(a.url) : a.url)}" data-src="${esc(a.url)}" alt="${esc(name)}" loading="lazy" tabindex="0" role="button" data-tip="${esc(name)} · click to view full size · right-click for more">`);
      continue;
    }
    const link = a?.path ? classifyLink(a.path) : null;
    if (link?.kind === "image" && imageSrc) {
      const name = String(a.name || baseName(a.path) || "image");
      tiles.push(`<a class="att-tile-link" role="link" tabindex="0" data-link-kind="image" data-href="${esc(link.target)}" data-tip="${esc(`${name} · click to view full size · right-click for more`)}"><img class="att-tile" src="${esc(imageSrc(link.target))}" alt="${esc(name)}" loading="lazy"></a>`);
      continue;
    }
    rest.push(a);
  }
  return { tiles: wrap(tiles.join("")), chips: attachmentsHtml(rest, { imageSrc }) };
}

// ---------------------------------------------------------------- v1.2.5 chat power-user pack (pure helpers)

/** 1.4k / 12k / 1.2M / 620 (compact token counts for the per-turn usage pill). */
export function fmtTokensShort(n) {
  const v = Math.max(0, Math.round(Number(n) || 0));
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(v >= 10_000_000 ? 0 : 1).replace(/\.0$/, "")}M`;
  if (v >= 1000) return `${(v / 1000).toFixed(v >= 10_000 ? 0 : 1).replace(/\.0$/, "")}k`;
  return String(v);
}

/** $0.012 / $1.25 / <$0.001 (null when unknown). */
export function fmtCostUsd(c) {
  const v = Number(c);
  if (c == null || !Number.isFinite(v) || v < 0) return null;
  if (v === 0) return "$0";
  if (v < 0.001) return "<$0.001";
  return `$${v < 1 ? v.toFixed(3) : v.toFixed(2)}`;
}

/**
 * Subtle per-turn usage pill for the reply footer: "1.4k in · 620 out · $0.012". "in" counts every prompt token the
 * model read (fresh input + cache reads + cache writes); the tooltip has the exact breakdown. "" without usage.
 */
export function usagePillHtml(u) {
  if (!u || typeof u !== "object") return "";
  const n = (k) => Math.max(0, Math.round(Number(u[k]) || 0));
  const inTok = n("inputTokens") + n("cacheReadTokens") + n("cacheWriteTokens");
  const out = n("outputTokens");
  const cost = fmtCostUsd(u.costUsd);
  if (!inTok && !out && !cost) return "";
  const text = [inTok ? `${fmtTokensShort(inTok)} in` : "", out ? `${fmtTokensShort(out)} out` : "", cost || ""].filter(Boolean).join(" · ");
  const tip = [`input ${n("inputTokens").toLocaleString("en-US")}`, n("cacheReadTokens") ? `cache read ${n("cacheReadTokens").toLocaleString("en-US")}` : "", n("cacheWriteTokens") ? `cache write ${n("cacheWriteTokens").toLocaleString("en-US")}` : "", `output ${out.toLocaleString("en-US")}`, cost ? `cost ${cost}` : ""].filter(Boolean).join(" · ");
  return `<span class="mf-usage" data-tip="${esc(`Real CLI usage for this turn: ${tip}`)}">${esc(text)}</span>`;
}

/** Queued-message chips above the composer (Send now / steer + Cancel ×). items: [{ id, text, position, attachments }]. */
export function queueChipsHtml(items) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return "";
  return `<span class="qchip-h">Queued for Queen Bee</span>` + list.map((q) => {
    const t = String(q.text || "").replace(/\s+/g, " ").trim();
    const short = t.length > 90 ? `${t.slice(0, 89)}…` : t;
    return `<span class="qchip" data-qid="${esc(q.id)}"><span class="qchip-n">${esc(q.position || "")}</span><span class="qchip-t" data-tip="${esc(t.slice(0, 600))}">${esc(short || "(attachments)")}</span>${q.attachments ? `<span class="qchip-a">+${esc(q.attachments)}</span>` : ""}<button type="button" class="qchip-send" data-qsend="${esc(q.id)}" data-tip="Send now (Alt+Enter on an empty chat box sends the oldest queued message) — stops a running Queen Bee / Direct reply; bees keep working">Send now</button><button type="button" class="qchip-x" data-qcancel="${esc(q.id)}" aria-label="Cancel queued message" data-tip="Cancel">×</button></span>`;
  }).join("");
}

/** Search snippet with the match wrapped in <mark> (all text escaped). */
export function snippetHtml(snippet, start, length) {
  const s = String(snippet ?? "");
  const a = Math.max(0, Math.min(s.length, Number(start) || 0));
  const b = Math.max(a, Math.min(s.length, a + (Number(length) || 0)));
  return b > a ? `${esc(s.slice(0, a))}<mark>${esc(s.slice(a, b))}</mark>${esc(s.slice(b))}` : esc(s);
}

/** Files from a paste or drop (DataTransfer) -> File[] (images first; strings ignored), at most `max`. */
export function filesFromTransfer(dt, { max = 6 } = {}) {
  const out = [];
  const push = (f) => { if (f && typeof f.name === "string" && out.length < max && !out.includes(f)) out.push(f); };
  for (const it of Array.from(dt?.items || [])) if (it?.kind === "file") push(it.getAsFile?.());
  if (!out.length) for (const f of Array.from(dt?.files || [])) push(f);
  return out.sort((x, y) => Number(/^image\//.test(y.type || "")) - Number(/^image\//.test(x.type || "")));
}

// v1.2.5: assistant footer "Copy reply" button. Shared by the main #chatList click handler and the chat panes so each
// copies from the thread it actually renders (never a different S.threadId). Returns true when the click was handled.
export function copyReplyFromClick(target, msgs, copy, textOf = (m) => m.text) {
  const btn = target?.closest?.("[data-copymsg]");
  if (!btn) return false;
  const m = (msgs || [])[Number(btn.dataset?.copymsg)];
  if (m) copy(textOf(m), "reply");
  return true;
}

// ---------------------------------------------------------------- v1.2.7 rich imported replies

/**
 * Imported reply -> { text, visualizations }: stored msg.meta.visualizations plus (render-time safety net for chats
 * imported before v1.2.7) any visualization / citation marker still inside the text. Raw markers never render.
 */
export function importedReplyParts(m) {
  const stored = Array.isArray(m?.meta?.visualizations) ? m.meta.visualizations.filter((v) => v && typeof v.path === "string") : [];
  const text = String(m?.text ?? "");
  if (!hasVizMarkers(text)) return { text, visualizations: stored };
  const ex = extractVisualizations(text);
  const seen = new Set(stored.map((v) => v.path.toLowerCase()));
  return { text: ex.text, visualizations: [...stored, ...ex.visualizations.filter((v) => !seen.has(v.path.toLowerCase()))] };
}

export const VIZ_DEFAULT_HEIGHT = 320;
/**
 * Inline visualization frames. The iframe starts without a src: the app asks POST /api/file/viz-urls for a per-file
 * URL (or learns the file is gone -> the "missing" fallback) and fills it in. sandbox="allow-scripts" only: opaque
 * origin, no same-origin access, no forms, popups or top navigation. heightOf(path) = last reported height.
 */
export function vizFramesHtml(list, { heightOf = () => 0 } = {}) {
  const items = Array.isArray(list) ? list : [];
  if (!items.length) return "";
  return items.map((v) => {
    const p = String(v.path); const title = String(v.title || "Visualization");
    const h = Math.max(80, Math.min(1600, Number(heightOf(p)) || VIZ_DEFAULT_HEIGHT));
    return `<figure class="viz" data-viz-path="${esc(p)}"><figcaption class="viz-head"><span class="viz-title" data-tip="${esc(p)}">${esc(title)}</span><span class="viz-acts"><button type="button" class="viz-act" data-viz-open="default" data-tip="Open in your browser">Open in browser</button><button type="button" class="viz-act" data-viz-open="explorer" data-tip="Show the file in Explorer">Explorer</button></span></figcaption><iframe class="viz-frame" sandbox="allow-scripts" loading="lazy" referrerpolicy="no-referrer" title="${esc(title)}" style="height:${h}px"></iframe><div class="viz-missing" hidden>This visualization file is no longer on disk.</div></figure>`;
  }).join("");
}

const FC_VISIBLE = 6;
const FC_VERB = { created: "Created", edited: "Edited", deleted: "Deleted" };
/** Card header: "Created 3 files" / "Edited 1 file" / "Changed 4 files" (mixed actions). */
export function fileChangesTitle(list) {
  const items = Array.isArray(list) ? list : [];
  const acts = new Set(items.map((c) => (FC_VERB[c?.action] ? c.action : "edited")));
  const verb = acts.size === 1 ? FC_VERB[[...acts][0]] : "Changed";
  return `${verb} ${plural(items.length, "file")}`;
}
/**
 * "Created 3 files" card at the bottom of an imported reply (Claude Code style): one row per file with its +added /
 * -removed line counts (file name = link: click = Explorer, right-click = file menu) and a "View changes" footer with
 * the totals that expands the full list when there are more than 6 files.
 */
export function fileChangesHtml(list) {
  const items = (Array.isArray(list) ? list : []).filter((c) => c && typeof c.path === "string" && c.path);
  if (!items.length) return "";
  const n = (x) => (Number.isFinite(Number(x)) ? Math.max(0, Math.round(Number(x))) : 0);
  const counts = (a, r) => `${a ? `<span class="fc-add">+${a}</span>` : ""}${r ? `<span class="fc-del">-${r}</span>` : ""}`;
  let tA = 0; let tR = 0;
  const rows = items.map((c, i) => {
    const a = n(c.added); const r = n(c.removed); tA += a; tR += r;
    const name = String(c.name || baseName(c.path) || c.path);
    const link = classifyLink(c.path);
    const label = link ? `<a class="fc-name" role="link" tabindex="0" data-link-kind="${link.kind}" data-href="${esc(link.target)}" data-tip="${esc(c.path)}">${esc(name)}</a>` : `<span class="fc-name" data-tip="${esc(c.path)}">${esc(name)}</span>`;
    const act = FC_VERB[c.action] ? c.action : "edited";
    return `<li class="fc-row fc-${act}${i >= FC_VISIBLE ? " fc-extra" : ""}"><span class="fc-ico" aria-hidden="true">&lt;&gt;</span>${label}${act === "deleted" ? `<span class="fc-tag">deleted</span>` : ""}<span class="fc-n">${counts(a, r)}</span></li>`;
  }).join("");
  const more = items.length > FC_VISIBLE ? ` data-fc-more="${items.length - FC_VISIBLE}"` : "";
  return `<div class="fc-card"${more}><div class="fc-head">${esc(fileChangesTitle(items))}</div><ul class="fc-list">${rows}</ul><button type="button" class="fc-foot" data-fc-toggle${more ? "" : " disabled"}><span>View changes</span>${counts(tA, tR)}</button></div>`;
}

/** v1.2.7 / v1.2.34: signature of one rendered chat node - ignores live-measured viz iframe heights and ticking
 *  relative footer timestamps ("1m ago" -> "2m ago"), so a minute tick or settings refresh never tears down & rebuilds
 *  unchanged message DOM nodes (which collapsed content-visibility heights and yanked scrollTop). */
export const chatPartSig = (part) => stepCardSig(part)
  .replace(/(<iframe class="viz-frame"[^>]*?) style="height:\d+px"/g, "$1")
  .replace(/(<span class="msg-time"[^>]*>)[^<]*(<\/span>)/g, "$1$2");

/**
 * v1.2.13: scroll `el` to its bottom and keep it pinned there for a few animation frames while message heights settle
 * (chat messages use content-visibility: auto, so messages never seen yet start at an estimated height and grow to
 * their real one when the bottom comes into view). Stops early once the height is stable, when the user scrolls away,
 * or on any wheel / press / key / touch in `el`. Returns cancel().
 * v1.2.29: `tail` (px, or a function returning px) is trailing breathing room below the content end (the chat's
 * Antigravity-style bottom padding): the pin lands with the newest message just above the composer, and the user can
 * still scroll further down into that room. `hold` keeps a user who already scrolled into the room where they are.
 */
export function pinToBottom(el, { frames = 24, raf = globalThis.requestAnimationFrame?.bind(globalThis), tail = 0, hold = false } = {}) {
  if (!el) return () => {};
  const STOP = ["wheel", "pointerdown", "keydown", "touchstart"];
  let n = 0; let lastH = -1; let stable = 0; let stopped = false;
  const room = () => Math.max(0, Number(typeof tail === "function" ? tail() : tail) || 0);
  const gap = () => el.scrollHeight - room() - el.scrollTop - el.clientHeight; // > 0: the content end is below the view
  const cancel = () => { if (stopped) return; stopped = true; for (const k of STOP) el.removeEventListener?.(k, cancel); };
  const pin = () => {
    if (stopped || el.isConnected === false) { cancel(); return; }
    const sameH = el.scrollHeight === lastH;
    lastH = el.scrollHeight;
    const r = room();
    if (!r) el.scrollTop = lastH;
    else { const t = Math.max(0, lastH - el.clientHeight - r); if (!(hold && el.scrollTop > t)) el.scrollTop = t; }
    const g = gap();
    if (sameH && (Math.abs(g) <= 2 || (hold && g < 0))) stable++; else stable = 0;
    if (++n >= frames || stable >= 2 || !raf) { cancel(); return; }
    raf(pin);
  };
  for (const k of STOP) el.addEventListener?.(k, cancel, { passive: true });
  pin();
  return cancel;
}

// ---------------------------------------------------------------- v1.2.13 live "thinking" indicator helpers

/** Elapsed time for the thinking indicator: "7s", "1m 05s", "1h 02m". */
export function formatElapsed(ms) {
  const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
}

/**
 * One short plain-text line for what a Queen / Direct run is doing right now, from a worker_event event
 * ({ type: "tool", name, detail } or { type: "text" }). "" when the event says nothing useful.
 */
export function activityLabel(ev) {
  if (!ev || typeof ev !== "object") return "";
  if (ev.type === "text") return "Writing the reply";
  if (ev.type !== "tool") return "";
  const name = String(ev.name || "").trim();
  const detail = String(ev.detail || "").replace(/\s+/g, " ").trim();
  // a file path shows its last two segments only ("…/middleware/rate_limit.ts"): short, and the file name stays visible
  const tail = (s, n = 56) => { const parts = s.split(/[\\/]+/).filter(Boolean); const p = parts.length > 2 ? `…/${parts.slice(-2).join("/")}` : s; return p.length > n ? `…${p.slice(-n)}` : p; };
  const head = (s, n = 56) => (s.length > n ? `${s.slice(0, n)}…` : s);
  if (/^(read|view|cat)/i.test(name)) return `Reading ${tail(detail) || "a file"}`;
  if (/^(grep|glob|search|find|ls|websearch|webfetch)/i.test(name)) return `Searching ${head(detail) || "the project"}`;
  if (/^(bash|shell|powershell|command|exec)/i.test(name)) return `Running ${head(detail) || "a command"}`;
  if (/^(edit|write|multiedit|notebookedit|apply_patch|file_change)/i.test(name)) return `Editing ${tail(detail) || "a file"}`;
  if (/^(task|agent)/i.test(name)) return "Running a sub-agent";
  return head(`${name} ${detail}`.trim(), 70);
}

/**
 * Insert one message (the payload of the SSE "message" event) into a state.messages map right away, so the chat can
 * draw it without waiting for the next full state download. Deduped by id; returns true when it was added.
 */
export function insertLiveMessage(messages, m) {
  if (!messages || typeof messages !== "object" || !m || typeof m.id !== "string" || typeof m.threadId !== "string") return false;
  const list = Array.isArray(messages[m.threadId]) ? messages[m.threadId] : (messages[m.threadId] = []);
  if (list.some((x) => x && x.id === m.id)) return false;
  list.push(m);
  return true;
}

// ---------------------------------------------------------------- v1.2.15 inline permission cards

/** Icon + plain-English kind name + the label of the "allow for good" button of one permission kind. */
export const PERMISSION_UI = Object.freeze({
  web_search: { icon: "🌐", kind: "Web search", always: "Always allow in this chat" },
  folder_access: { icon: "📁", kind: "Folder access (read-only)", always: "Always allow this folder" },
  switch_protocol: { icon: "⏯", kind: "Protocol", always: "Switch to Normal & continue" },
  shell_run: { icon: "🛠", kind: "Edits & commands", always: "Enable Request Review & continue" },
});

/**
 * Inline approval card for a role "system" message carrying meta.permission ({ id, kind, label, detail, path?, status }).
 * Pending: Allow once / Always allow (or Enable & continue) / Deny buttons (data-perm-msg + data-perm-decision);
 * resolved: a compact one-line status. "" for anything that is not a permission message.
 */
export function permissionCardHtml(m, mi = 0) {
  const p = m?.meta?.permission;
  if (!p || !PERMISSION_UI[p.kind]) return "";
  const ui = PERMISSION_UI[p.kind];
  const e = esc;
  const head = `<div class="perm-head"><span class="perm-ico" aria-hidden="true">${ui.icon}</span><span class="perm-kind">${e(ui.kind)}</span><span class="perm-label">${e(p.label)}</span></div>`;
  const detail = p.detail ? `<p class="perm-detail">${e(p.detail)}</p>` : "";
  const pathRow = p.path ? `<code class="perm-path">${e(p.path)}</code>` : "";
  if (p.status !== "pending") {
    const done = p.status === "allowed" ? (p.scope === "always" ? "Allowed for good" : "Allowed once") : "Denied";
    return `<div class="msg perm-row" data-mi="${mi}"><section class="perm-card perm-${p.status === "allowed" ? "allowed" : "denied"}" role="group" aria-label="${e(ui.kind)} request">${head}<div class="perm-done">${done}</div></section></div>`;
  }
  const id = e(m.id);
  const isEndNowConfirm = p.kind === "switch_protocol" && p.protocol === "end_now" && p.userEndNow === true;
  const once = p.kind === "switch_protocol" || p.kind === "shell_run" ? "" : `<button type="button" class="btn sm primary" data-perm-msg="${id}" data-perm-decision="once">Allow once</button>`;
  const alwaysLabel = isEndNowConfirm ? "Stop all bees (END NOW)" : ui.always;
  const alwaysCls = isEndNowConfirm ? "btn sm danger" : `btn sm${once ? "" : " primary"}`;
  const always = `<button type="button" class="${alwaysCls}" data-perm-msg="${id}" data-perm-decision="always">${e(alwaysLabel)}</button>`;
  const deny = `<button type="button" class="btn sm ghost" data-perm-msg="${id}" data-perm-decision="deny">Deny</button>`;
  return `<div class="msg perm-row" data-mi="${mi}"><section class="perm-card" role="group" aria-label="${e(ui.kind)} request">${head}${detail}${pathRow}<div class="perm-actions">${once}${always}${deny}</div></section></div>`;
}

// ---------------------------------------------------------------- v1.2.24 Queen Bee clickable choice cards & docked panel

/** Id of the latest Queen Bee choice-card message in a thread's message list (or null). */
export function latestChoiceCardId(msgs) {
  const list = Array.isArray(msgs) ? msgs : [];
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    const q = m?.meta?.questions;
    if (m?.role === "system" && q && Array.isArray(q.items) && q.items.length) return m.id || null;
  }
  return null;
}

/**
 * v2.10.3 (WRK-27): may the answer of this card still be changed? Yes when it is answered and every later card is still
 * open, so a new question that arrives while the user edits the old answer waits instead of wiping the box.
 */
export function choiceAnswerChangeable(msgs, id) {
  const cards = (Array.isArray(msgs) ? msgs : []).filter((m) => m?.role === "system" && Array.isArray(m.meta?.questions?.items) && m.meta.questions.items.length);
  const at = cards.findIndex((m) => m.id === id);
  return at >= 0 && cards[at].meta.questions.status === "answered" && cards.slice(at + 1).every((m) => m.meta.questions.status === "pending");
}

/**
 * v2.10.3 (WRK-27): how new a card's state is: 0 while it is open, then the server's own resolvedAt, which rises with every
 * changed answer. The client compares it before it takes over a card from a snapshot or an event.
 */
export function choiceRevision(q) {
  return !q || q.status === "pending" ? 0 : Number(q.resolvedAt) || 1;
}

/**
 * v1.3.9 Indexes of user messages that are choice-card answers (meta.fromChoiceCard) whose card is still in the list and
 * answered. Those turns already show as the card's compact "✓ … [Change answer]" pill, so the chat views skip the
 * duplicate bubble (main chat, split panes, turn scrubber). The stored message stays as-is for AI context and reload.
 * An answer whose card is missing or not answered stays visible, so its text is never lost from the transcript.
 */
export function hiddenChoiceAnswerIndexes(msgs) {
  const list = Array.isArray(msgs) ? msgs : [];
  const answered = new Set();
  for (const m of list) {
    const q = m?.meta?.questions;
    if (m?.role === "system" && q?.id && q.status === "answered") answered.add(q.id);
  }
  const hidden = new Set();
  if (!answered.size) return hidden;
  list.forEach((m, mi) => {
    const cid = m?.role === "user" ? m.meta?.fromChoiceCard : null;
    if (cid && answered.has(cid)) hidden.add(mi);
  });
  return hidden;
}

/** All pending Queen Bee choice-card messages in a thread in chronological FIFO order (oldest first). */
export function pendingChoiceCards(msgs) {
  const list = Array.isArray(msgs) ? msgs : [];
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const m = list[i];
    const q = m?.meta?.questions;
    if (m?.role === "system" && q && q.status === "pending" && Array.isArray(q.items) && q.items.length) out.push(m);
  }
  return out;
}

/** First (oldest) pending Queen Bee choice-card message in a thread's message list (or null) — FIFO queue so newer questions never replace the active box. */
export function pendingChoiceCard(msgs) {
  return pendingChoiceCards(msgs)[0] || null;
}

/**
 * Slim stream row for a role "system" message carrying meta.questions ({ id, status, items, answers?, summary? }).
 *  - Pending: slim one-line status ("Asking 2 questions - waiting for your answer"); the interactive panel is docked
 *    directly above the chat box (choicePanelHtml).
 *  - Answered: compact one-line summary; when `canChange` is true (latest answered card on a writable native thread),
 *    shows a "Change answer" button that reopens the docked panel with the old picks preselected.
 *  - Dismissed: slim one-line muted status.
 */
export function choiceCardHtml(m, mi = 0, { canChange = false } = {}) {
  const q = m?.meta?.questions;
  if (!q || !Array.isArray(q.items) || !q.items.length) return "";
  const e = esc;
  const id = e(m.id);
  const count = q.items.length;
  if (q.status === "pending") {
    const label = `Asking ${count} question${count === 1 ? "" : "s"} - waiting for your answer`;
    return `<div class="msg choice-row" data-mi="${mi}"><div class="choice-status" data-choice-status="${id}" role="status"><svg class="choice-status-ico" aria-hidden="true"><use href="#i-question"/></svg><span class="choice-status-txt">${e(label)}</span></div></div>`;
  }
  if (q.status === "answered") {
    const rawSummary = String(q.summary || "Answered").trim();
    const oneLine = rawSummary.replace(/\s*\r?\n\s*/g, " · ");
    const changeBtn = canChange
      ? `<button type="button" class="btn sm ghost choice-change" data-choice-change="${id}">Change answer</button>`
      : "";
    return `<div class="msg choice-row" data-mi="${mi}"><section class="choice-card choice-answered" data-choice-resolved="${id}" role="group" aria-label="Answered choices"><span class="choice-done-ico" aria-hidden="true">✓</span><span class="choice-done" title="${e(rawSummary)}">${e(oneLine)}</span>${changeBtn}</section></div>`;
  }
  return `<div class="msg choice-row" data-mi="${mi}"><section class="choice-card choice-dismissed" data-choice-resolved="${id}" role="group" aria-label="Dismissed choices"><span class="choice-done">Questions dismissed</span></section></div>`;
}

/**
 * Docked question panel shown directly above the chat box (one question at a time, or collapsed to a one-line bar).
 * `state`: { step, collapsed, answers, reopened, submitting, queued }.
 */
export function choicePanelHtml(m, state = {}) {
  const q = m?.meta?.questions;
  if (!q || !Array.isArray(q.items) || !q.items.length) return "";
  const e = esc;
  const id = e(m.id);
  const total = q.items.length;
  const step = Math.max(0, Math.min(total - 1, Number(state.step) || 0));
  const reopened = Boolean(state.reopened);
  const collapsed = Boolean(state.collapsed);
  const submitting = Boolean(state.submitting);
  const queued = Math.max(0, Number(state.queued) || 0);
  const queueBadgeHtml = `<span class="choice-queue-badge" data-choice-queue-badge${queued > 0 ? "" : " hidden"} aria-live="polite">${queued > 0 ? `+${queued} queued` : ""}</span>`;
  const closeAttr = reopened ? `data-choice-cancel="${id}"` : `data-choice-dismiss="${id}"`;
  const closeLabel = reopened ? "Cancel changing answer" : "Dismiss questions";
  const closeTip = reopened ? "Cancel" : "Dismiss";
  const disAttr = submitting ? " disabled" : "";

  if (collapsed) {
    const barLabel = `${total} question${total === 1 ? "" : "s"} waiting`;
    return `<section class="choice-panel is-collapsed" data-choice-card="${id}"${reopened ? ' data-choice-reopen="1"' : ""} data-choice-step="${step}" data-choice-total="${total}" role="region" aria-label="Pending questions" tabindex="-1"><button type="button" class="choice-bar-open" data-choice-expand aria-expanded="false"${disAttr}><svg class="choice-q-ico" aria-hidden="true"><use href="#i-question"/></svg><span class="choice-bar-txt">${e(barLabel)}</span>${queueBadgeHtml}<svg class="choice-bar-chev" aria-hidden="true"><use href="#i-chev-up"/></svg></button><button type="button" class="choice-ico-btn choice-close" ${closeAttr} aria-label="${closeLabel}" data-tip="${closeTip}"${disAttr}><svg aria-hidden="true"><use href="#i-x"/></svg></button></section>`;
  }

  const item = q.items[step];
  const multi = Boolean(item.multiSelect);
  const ansList = Array.isArray(state.answers) ? state.answers : [];
  const curAns = ansList[step] && typeof ansList[step] === "object" ? ansList[step] : {};
  const selectedSet = new Set(Array.isArray(curAns.selected) ? curAns.selected : []);
  const otherVal = typeof curAns.other === "string" ? curAns.other : "";
  const options = Array.isArray(item.options) ? item.options : [];

  const pagerHtml = total > 1
    ? `<div class="choice-pager" role="group" aria-label="Question pager"><button type="button" class="choice-ico-btn" data-choice-prev${step <= 0 || submitting ? " disabled" : ""} aria-label="Previous question" data-tip="Previous question (←)"><svg aria-hidden="true"><use href="#i-arrow-left"/></svg></button><span class="choice-page-num">${step + 1}/${total}</span><button type="button" class="choice-ico-btn" data-choice-next${step >= total - 1 || submitting ? " disabled" : ""} aria-label="Next question" data-tip="Next question (→)"><svg aria-hidden="true"><use href="#i-arrow-right"/></svg></button></div>`
    : "";

  const multiTag = multi ? `<div class="choice-multi-row"><span class="choice-multi-tag">Multi-select</span></div>` : "";
  const headHtml = `<div class="choice-panel-head"><svg class="choice-q-ico" aria-hidden="true"><use href="#i-question"/></svg><div class="choice-q-wrap"><div class="choice-q-title"><span class="choice-q-num">${step + 1}.</span> ${e(item.question)}</div>${multiTag}</div><div class="choice-head-acts">${queueBadgeHtml}${pagerHtml}<button type="button" class="choice-ico-btn" data-choice-collapse aria-label="Collapse questions" aria-expanded="true" data-tip="Collapse (Esc)"${disAttr}><svg aria-hidden="true"><use href="#i-chev-down"/></svg></button><button type="button" class="choice-ico-btn choice-close" ${closeAttr} aria-label="${closeLabel}" data-tip="${closeTip}"${disAttr}><svg aria-hidden="true"><use href="#i-x"/></svg></button></div></div>`;

  const optsHtml = options.map((opt, oi) => {
    const sel = selectedSet.has(opt);
    return `<button type="button" class="choice-opt${sel ? " selected" : ""}" aria-pressed="${sel ? "true" : "false"}" data-choice-msg="${id}" data-choice-q="${step}" data-choice-opt="${e(opt)}" data-choice-multi="${multi ? "1" : "0"}" data-choice-index="${oi}"${disAttr}><span class="choice-num">${oi + 1}</span><span class="choice-opt-txt">${e(opt)}</span>${multi ? `<span class="choice-check" aria-hidden="true">${sel ? "✓" : ""}</span>` : ""}</button>`;
  }).join("");

  const isLast = step >= total - 1;
  const canProceed = selectedSet.size > 0 || Boolean(otherVal.trim());
  const primaryLabel = isLast ? "Submit" : "Continue";
  const primaryAttr = isLast ? `data-choice-submit="${id}"` : `data-choice-continue="${id}"`;
  const primaryDisabled = !canProceed || submitting ? " disabled" : "";

  const otherRowHtml = `<div class="choice-other-row${otherVal.trim() ? " has-val" : ""}"><span class="choice-num">${options.length + 1}</span><input type="text" class="choice-other" data-choice-other="${step}" placeholder="Other (write your answer)" value="${e(otherVal)}" aria-label="Other answer for ${e(item.question)}"${disAttr}></div>`;
  const footHtml = `<div class="choice-foot"><button type="button" class="choice-skip" data-choice-skip${disAttr}>Skip</button><button type="button" class="choice-primary${canProceed ? "" : " is-dimmed"}" ${primaryAttr} data-choice-primary="${isLast ? "submit" : "continue"}"${primaryDisabled}><span>${primaryLabel}</span><span class="choice-enter-hint" aria-hidden="true">↵</span></button></div>`;
  const bottomHtml = `<div class="choice-bottom${multi ? "" : " is-inline"}">${otherRowHtml}${footHtml}</div>`;

  return `<section class="choice-panel${reopened ? " is-reopen" : ""}" data-choice-card="${id}"${reopened ? ' data-choice-reopen="1"' : ""} data-choice-step="${step}" data-choice-total="${total}" data-choice-multi="${multi ? "1" : "0"}" role="region" aria-label="Queen Bee question ${step + 1} of ${total}" tabindex="-1">${headHtml}<div class="choice-opts" data-choice-q="${step}" data-choice-multi="${multi ? "1" : "0"}">${optsHtml}</div>${bottomHtml}</section>`;
}

/** Apply a "message_meta" SSE event ({ id, threadId, meta }) to the client's message lists. true = something changed. */
export function applyMessageMeta(messages, d) {
  const list = messages && d?.threadId ? messages[d.threadId] : null;
  const m = Array.isArray(list) ? list.find((x) => x && x.id === d.id) : null;
  if (!m || !d.meta || typeof d.meta !== "object") return false;
  m.meta = d.meta;
  return true;
}
