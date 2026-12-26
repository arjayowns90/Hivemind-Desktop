// WRK-28: no emoji and no icon characters on the GitHub page. The one checker shared by scripts/publish_release.mjs and
// tests/guards/gates.guard.mjs (a module of its own, like readme_gallery.mjs: the publisher imports the guard runner).
// This file names the banned characters by code point only, so it holds none itself. See docs/GITHUB_PAGE_GUIDE.md.

/** The files on the GitHub page that must stay plain text. */
export const PLAIN_TEXT_DOCS = Object.freeze(["README.md", "CHANGELOG.md", "docs/GITHUB_PAGE_GUIDE.md"]);

/** Unicode lists these three as pictographs, but they are ordinary print signs: copyright, registered, trade mark. */
const ALLOWED = new Set(["\u00A9", "\u00AE", "\u2122"]);

const BANNED_RE = new RegExp(`[${[
  "\\p{Extended_Pictographic}\\p{Regional_Indicator}\\p{Emoji_Modifier}", // emoji, flags, skin tones
  "\\u200D\\u20E3\\uFE0E\\uFE0F\\u{E0020}-\\u{E007F}", // the invisible parts emoji are built from
  "\\u2194-\\u21FF\\u27F0-\\u27FF\\u2900-\\u297F\\u2B00-\\u2BFF", // icon arrows (plain left, up, right, down stay allowed)
  "\\u221E\\u22EE", // infinity badge, vertical dots
  "\\u2261\\u229E\\u22A0\\u29C9", // math signs used as menu, plus, close and copy icons
  "\\u2300-\\u2307\\u230C-\\u23FF\\u2460-\\u24FF\\u2580-\\u27BF", // technical (not the ceiling and floor brackets), circled, block, shape, symbol and dingbat characters
  "\\u{1F000}-\\u{1FAFF}", // every picture block
  "\\p{Co}", // private use, all three areas: icon fonts
  "\\uFFFD\\0", // unreadable bytes: the file is not UTF-8, so nothing in it can be trusted
].join("")}]`, "gu");

/** The only named HTML entities a page may use: plain print signs. Any other name is refused, so no icon name can be missed. */
const PLAIN_ENTITIES = new Set(("amp lt gt quot apos nbsp ndash mdash hellip middot bull copy reg trade times larr uarr rarr darr "
  + "lsquo rsquo ldquo rdquo lsaquo rsaquo laquo raquo deg plusmn minus le ge ne lceil rceil lfloor rfloor").split(" "));
/** Browsers accept any number of leading zeros and a missing semicolon in a numeric entity. */
const ENTITY_RE = /&#0*(\d+);?|&#[xX]0*([0-9a-fA-F]+);?|&([A-Za-z][A-Za-z0-9]*);/g;

/** GitHub shortcodes such as the word bee between two colons, alone or in a row. Needs a letter, so times and table rules
 *  never match, and may not touch a word, colon or slash, so guard IDs, code paths, CSS states and file:line never match. */
const SHORTCODE_RE = /(?<![A-Za-z0-9_:/\\])(?::(?:[+-]1|100|1234|(?=[a-z0-9_+-]*[a-z])[a-z0-9_+-]+):)+(?![A-Za-z0-9_:/\\])/g;
/** GitHub leaves shortcodes alone in links and inside the HTML code tag. It still decodes entities there. */
const NO_SHORTCODE_RE = /(?<!\\)<code\b[^>]*>[\s\S]*?<\/code>|https?:\/\/[^\s<>()]+/gi;

const blank = (s) => s.replace(/[^\n]/g, " ");

const QUOTE_RE = /^(?: {0,3}> ?)+/;
const BLOCK_START_RE = /^\s*(?:[-*+]\s|\d{1,9}[.)]\s|#{1,6}(?:\s|$)|\||[-=*_]{3,}\s*$)/; // bullet, number, heading, table row, rule
const ONE_LINE_RE = /^\s*(?:#{1,6}(?:\s|$)|\||[-=*_]{3,}\s*$)/; // blocks that end with their own line

/** The Markdown blocks of a text, as lists of lines. A code span never reaches from one block into the next. */
function blocksOf(lines) {
  const blocks = [];
  let open = false; let depth = 0;
  for (const line of lines) {
    const quote = QUOTE_RE.exec(line)?.[0] ?? "";
    const text = line.slice(quote.length);
    const level = quote.split(">").length - 1;
    const empty = !text.trim();
    if (!open || empty || level > depth || BLOCK_START_RE.test(text)) blocks.push([line]);
    else blocks.at(-1).push(line);
    open = !empty && !ONE_LINE_RE.test(text);
    depth = level;
  }
  return blocks;
}

/** One block with its code spans blanked. A span ends with as many backticks as it began with; an escaped backtick opens none. */
function blankSpans(block) {
  let out = ""; let at = 0;
  for (const m of block.matchAll(/\\[\s\S]|`+/g)) {
    if (m.index < at || m[0][0] !== "`") continue;
    const from = m.index + m[0].length;
    const close = [...block.slice(from).matchAll(/`+/g)].find((c) => c[0].length === m[0].length);
    if (!close) continue;
    const end = from + close.index + close[0].length;
    out += block.slice(at, m.index) + blank(block.slice(m.index, end));
    at = end;
  }
  return out + block.slice(at);
}

/** The text with fenced code and code spans blanked (same length): GitHub shows shortcodes and entities there as typed. */
function withoutCode(text) {
  let fence = "";
  const lines = text.split("\n").map((line) => {
    const mark = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (mark && mark[1][0] === fence[0] && mark[1].length >= fence.length && !mark[2].trim()) fence = "";
      return blank(line);
    }
    if (mark && !(mark[1][0] === "`" && mark[2].includes("`"))) { fence = mark[1]; return blank(line); }
    return line;
  });
  return blocksOf(lines).map((block) => blankSpans(block.join("\n"))).join("\n");
}

const codePoint = (ch) => `U+${ch.codePointAt(0).toString(16).toUpperCase().padStart(4, "0")}`;
const isBanned = (ch) => !ALLOWED.has(ch) && ch.search(BANNED_RE) >= 0;

/** Every emoji or icon character in a Markdown text: [{ line, what }], in reading order. Empty = the text is clean. */
export function findEmoji(value) {
  const text = String(value ?? "").replace(/\r\n?/g, "\n");
  const hits = [];
  const add = (index, what) => hits.push({ index, what });
  let unreadable = false; // one report is enough: a UTF-16 file has such a character on every line
  for (const m of text.matchAll(BANNED_RE)) {
    if (m[0] === "\uFFFD" || m[0] === "\0") {
      if (!unreadable) add(m.index, "unreadable character (save the file as UTF-8)");
      unreadable = true;
    } else if (!ALLOWED.has(m[0])) add(m.index, codePoint(m[0]));
  }
  const prose = withoutCode(text);
  for (const m of prose.replace(NO_SHORTCODE_RE, blank).matchAll(SHORTCODE_RE)) add(m.index, `emoji shortcode ${m[0]} (put code in backticks)`);
  for (const m of prose.matchAll(ENTITY_RE)) {
    const code = m[1] ? Number(m[1]) : m[2] ? parseInt(m[2], 16) : null;
    if (code == null) { if (!PLAIN_ENTITIES.has(m[3])) add(m.index, `HTML entity ${m[0]} (not a plain print sign)`); }
    else if (Number.isSafeInteger(code) && code <= 0x10FFFF && isBanned(String.fromCodePoint(code))) add(m.index, `icon entity ${m[0]}`);
  }
  hits.sort((a, b) => a.index - b.index);
  let line = 1; let at = 0;
  return hits.map(({ index, what }) => {
    for (; at < index; at++) if (text[at] === "\n") line++;
    return { line, what };
  });
}

/** One problem line per affected text line: "README.md:12: emoji or icon character U+2728". Pass the raw bytes of a file
 *  from disk, so that a file in another encoding is refused as a whole. */
export function plainTextProblems(name, value) {
  let text = value;
  if (value instanceof Uint8Array) {
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(value); } catch { return [`${name}: not valid UTF-8 (save the file as UTF-8)`]; }
  }
  const byLine = new Map();
  for (const { line, what } of findEmoji(text)) byLine.set(line, [...(byLine.get(line) || []), what]);
  return [...byLine].map(([line, whats]) => `${name}:${line}: emoji or icon character ${[...new Set(whats)].join(", ")}`);
}
