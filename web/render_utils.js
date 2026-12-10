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
