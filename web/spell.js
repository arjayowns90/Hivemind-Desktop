// Offline English spelling engine (zero dependencies, lazy-loaded).
// Accepts American, British (-ise / -ize), Canadian and Australian spellings equally.
// Dictionary source: web/spell_dict.txt (SCOWL v2 + SymSpell/Google Ngram frequency bands; see docs/SPELL_NOTICE.md).

const ALPHA_WORD_RE = /^[a-zA-Z]+(?:['\u2019][a-zA-Z]+)?$/;
const TITLE_CASE_RE = /^[A-Z][a-z]+(?:['\u2019][a-z]+)?$/;
const LETTERS = "abcdefghijklmnopqrstuvwxyz'";
const VOWELS = new Set(["a", "e", "i", "o", "u", "y"]);
const PERSONAL_RANK = (10 << 17) | 120000; // solid everyday band so personal words can be suggested for typos of them

// Common English phonetic suffix pairs (2-edit OSA swaps that represent one single spelling slip, e.g. verticle -> vertical).
const PHONETIC_SUFFIXES = [
  ["le", "al"], ["al", "le"],
  ["el", "al"], ["al", "el"],
  ["le", "el"], ["el", "le"],
  ["er", "ar"], ["ar", "er"],
  ["or", "er"], ["er", "or"],
  ["er", "re"], ["re", "er"],
  ["ce", "se"], ["se", "ce"],
  ["cy", "sy"], ["sy", "cy"],
  ["able", "ible"], ["ible", "able"],
  ["ance", "ence"], ["ence", "ance"],
  ["ant", "ent"], ["ent", "ant"],
  ["ancy", "ency"], ["ency", "ancy"],
  ["tion", "sion"], ["sion", "tion"],
  ["ly", "ally"], ["ally", "ly"],
  ["ary", "ery"], ["ery", "ary"],
  ["ory", "ery"], ["ery", "ory"],
];

// QWERTY adjacent-key map used only as a tiny tie-breaker within the same edit distance & frequency band.
const QWERTY_NEAR = {
  q: "wa", w: "qeas", e: "wrsd", r: "etdf", t: "ryfg", y: "tugh", u: "yihj", i: "uojk", o: "ipkl", p: "ol",
  a: "qwsz", s: "awedxz", d: "serfcx", f: "drtgvc", g: "ftyhbv", h: "gyujnb", j: "huikmn", k: "jiolm", l: "kop",
  z: "asx", x: "zsdc", c: "xdfv", v: "cfgb", b: "vghn", n: "bhjm", m: "njk",
};

const I_CAPS = new Set(["i", "i'm", "i've", "i'll", "i'd"]);

/** Delimiters that finish a typed word and can trigger live auto-correct (never /, \, _, @, ', -, `). */
export const AUTOCORRECT_DELIMITERS = new Set([" ", ".", ",", "!", "?", ";", ":", ")", "]", "}", '"', "\n"]);

/** Normalize smart apostrophes and lowercase for dictionary lookup. */
export function normalizeSpellToken(raw) {
  return String(raw ?? "").trim().replace(/\u2019/g, "'").toLowerCase();
}

/** 27-bit character presence bitmask (a..z + apostrophe) for fast edit-2 prefiltering. */
function charMask(w) {
  let m = 0;
  for (let i = 0; i < w.length; i++) {
    const c = w.charCodeAt(i);
    if (c >= 97 && c <= 122) m |= 1 << (c - 97);
    else if (c === 39) m |= 1 << 26;
  }
  return m;
}

/** Fast 32-bit population count. */
function popcount32(x) {
  x -= (x >>> 1) & 0x55555555;
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

/**
 * Bounded Optimal String Alignment (Damerau-Levenshtein) distance with early exit when > maxDist.
 * Single adjacent transpositions count as edit distance 1.
 */
export function osaDistance(a, b, maxDist = 2) {
  const la = a.length; const lb = b.length;
  if (Math.abs(la - lb) > maxDist) return maxDist + 1;
  if (a === b) return 0;
  if (!la) return lb;
  if (!lb) return la;

  let prev2 = new Int16Array(lb + 1);
  let prev1 = new Int16Array(lb + 1);
  let curr = new Int16Array(lb + 1);
  for (let j = 0; j <= lb; j++) prev1[j] = j;

  for (let i = 1; i <= la; i++) {
    curr[0] = i;
    let rowMin = i;
    const ca = a.charCodeAt(i - 1);
    const caPrev = i > 1 ? a.charCodeAt(i - 2) : 0;
    for (let j = 1; j <= lb; j++) {
      const cb = b.charCodeAt(j - 1);
      const cost = ca === cb ? 0 : 1;
      let v = prev1[j] + 1; // deletion
      const ins = curr[j - 1] + 1; // insertion
      if (ins < v) v = ins;
      const sub = prev1[j - 1] + cost; // substitution
      if (sub < v) v = sub;
      if (i > 1 && j > 1 && ca === b.charCodeAt(j - 2) && caPrev === cb) {
        const tr = prev2[j - 2] + 1; // adjacent transposition
        if (tr < v) v = tr;
      }
      curr[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > maxDist) return maxDist + 1;
    const tmp = prev2; prev2 = prev1; prev1 = curr; curr = tmp;
  }
  return prev1[lb];
}

/**
 * Parse web/spell_dict.txt into lookup maps and length-bucketed typed arrays.
 * File format: comment lines starting with `#`, then `<band>:<w1> <w2> ...` (band 16..1 suggestable, band 0 valid-only).
 */
export function parseDictionary(text) {
  const ranks = new Map();
  const buckets = Array.from({ length: 33 }, () => ({ words: [], masks: [], ranks: [] }));
  let wordCount = 0;
  let validOnlyCount = 0;

  const lines = String(text || "").split(/\r?\n/);
  for (const rawLine of lines) {
    if (!rawLine || rawLine[0] === "#") continue;
    const colon = rawLine.indexOf(":");
    if (colon < 1) continue;
    const band = Number(rawLine.slice(0, colon));
    if (!Number.isInteger(band) || band < 0 || band > 16) continue;
    const body = rawLine.slice(colon + 1);
    if (!body) continue;
    const words = body.split(" ");
    if (band === 0) {
      for (let i = 0; i < words.length; i++) {
        const w = words[i];
        if (!w) continue;
        if (!ranks.has(w)) { ranks.set(w, 0); validOnlyCount++; }
      }
      continue;
    }
    const base = band << 17;
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      if (!w || ranks.has(w)) continue;
      const rank = base | Math.max(1, 131071 - i);
      ranks.set(w, rank);
      wordCount++;
      const len = w.length;
      if (len >= 2 && len <= 32) {
        const b = buckets[len];
        b.words.push(w);
        b.masks.push(charMask(w));
        b.ranks.push(rank);
      }
    }
  }

  const byLen = buckets.map((b) => ({
    words: b.words,
    masks: Uint32Array.from(b.masks),
    ranks: Uint32Array.from(b.ranks),
  }));
  return { ranks, byLen, wordCount, validOnlyCount };
}

/** Preserve input casing (Title Case / ALL CAPS / lowercase) and capitalize standalone English I-contractions. */
export function applyCase(suggestion, original) {
  if (!suggestion) return suggestion;
  const orig = String(original || "");
  if (orig.length >= 2 && orig === orig.toUpperCase() && orig !== orig.toLowerCase()) {
    return suggestion.toUpperCase();
  }
  if (I_CAPS.has(suggestion)) {
    return "I" + suggestion.slice(1);
  }
  if (orig && orig[0] === orig[0].toUpperCase() && orig[0] !== orig[0].toLowerCase() && orig.slice(1) === orig.slice(1).toLowerCase()) {
    return suggestion[0].toUpperCase() + suggestion.slice(1);
  }
  return suggestion;
}

/** True when `offset` sits inside a fenced markdown code block (``` or ~~~) or an inline backtick code span. */
export function isInsideCode(text, offset) {
  const s = String(text || "");
  const limit = Math.max(0, Math.min(offset, s.length));
  let inFence = null; // "```" | "~~~" | null
  let i = 0;
  let lineStart = 0;
  while (i < limit) {
    let nl = s.indexOf("\n", i);
    if (nl < 0 || nl >= limit) nl = limit;
    const line = s.slice(lineStart, nl);
    const m = /^\s*(```|~~~)/.exec(line);
    if (m) {
      if (!inFence) inFence = m[1];
      else if (inFence === m[1]) inFence = null;
    }
    if (nl === limit) break;
    i = nl + 1;
    lineStart = i;
  }
  if (inFence) return true;
  // Inline code span on the current line: odd count of unescaped backticks before offset
  let ticks = 0;
  for (let j = lineStart; j < limit; j++) {
    if (s[j] === "`" && (j === lineStart || s[j - 1] !== "\\")) ticks++;
  }
  return (ticks % 2) === 1;
}

/**
 * Skip rules shared by auto-correct and context-menu spell-checking.
 * Never touches: code fences / inline code spans, slash commands, @mentions, URLs, emails, file paths,
 * dot-joined identifiers/filenames, CLI flags, words with digits, underscores, CamelCase, or ALL CAPS (auto-correct).
 */
export function shouldSkipWord(text, start, end, { forAutoCorrect = false } = {}) {
  const s = String(text || "");
  if (start < 0 || end <= start || end > s.length) return true;
  const word = s.slice(start, end);
  if (!ALPHA_WORD_RE.test(word)) return true;
  if (forAutoCorrect && word.length < 3) return true;

  // ALL CAPS: always skip in auto-correct; in right-click menu skip short acronyms (<= 4 chars)
  const isAllCaps = word.length >= 2 && word === word.toUpperCase() && word !== word.toLowerCase();
  if (isAllCaps && (forAutoCorrect || word.length <= 4)) return true;

  // CamelCase / mixed internal uppercase (camelCase, WebView, myVar, HTMLParser)
  if (/[a-z][A-Z]|[A-Z]{2,}[a-z]/.test(word)) return true;

  // Code fences and inline code spans
  if (isInsideCode(s, start)) return true;

  // Immediate neighbour checks: slash command, @mention, underscore identifier, digit-attached, CLI flag, dot-extension/property
  const prev = start > 0 ? s[start - 1] : "";
  const next = end < s.length ? s[end] : "";
  if (prev === "/" || prev === "@" || prev === "_" || next === "_") return true;
  if (/[0-9]/.test(prev) || /[0-9]/.test(next)) return true;
  if (prev === "-" && (start === 1 || /[\s-]/.test(s[start - 2]))) return true;
  if (prev === "." && start >= 2 && /[a-zA-Z0-9_-]/.test(s[start - 2])) return true;
  if (next === "." && end + 1 < s.length && /[a-zA-Z0-9_-]/.test(s[end + 1])) return true;

  // Inspect the surrounding whitespace-delimited token for URLs, emails, file paths, digits, underscores, slash commands
  let tokStart = start;
  while (tokStart > 0 && !/\s/.test(s[tokStart - 1])) tokStart--;
  let tokEnd = end;
  while (tokEnd < s.length && !/\s/.test(s[tokEnd])) tokEnd++;
  const rawTok = s.slice(tokStart, tokEnd);
  // Strip outer sentence wrappers only (keep internal punctuation like : / \ @ _ .)
  const tok = rawTok.replace(/^[([{<"']+/, "").replace(/[)\]}.,!?;:"'>]+$/, "");
  if (!tok) return true;
  if (tok[0] === "/" || tok[0] === "@") return true;
  if (/^(?:https?:\/\/|ftp:\/\/|mailto:|file:\/\/|www\.)/i.test(tok) || tok.includes("://")) return true;
  if (tok.includes("@") || tok.includes("/") || tok.includes("\\") || tok.includes("_")) return true;
  if (/[0-9]/.test(tok)) return true;
  // Internal colon (e.g. drive paths, localhost:8080, data:text) — note trailing colon was stripped into rawTok -> tok
  if (tok.includes(":")) return true;
  // Dot inside token (domain.com, app.js, foo.bar)
  if (tok.includes(".")) return true;

  return false;
}

const WORD_CHAR_RE = /[A-Za-z'\u2019]/;

/** Extract the word touching `offset` inside `text` (returns { word, start, end } or null). */
export function wordAt(text, offset) {
  const s = String(text || "");
  const n = s.length;
  if (!n) return null;
  let pos = Math.max(0, Math.min(offset, n));
  if (pos === n || !WORD_CHAR_RE.test(s[pos])) {
    if (pos > 0 && WORD_CHAR_RE.test(s[pos - 1])) pos--;
    else return null;
  }
  let start = pos;
  while (start > 0 && WORD_CHAR_RE.test(s[start - 1])) start--;
  let end = pos + 1;
  while (end < n && WORD_CHAR_RE.test(s[end])) end++;
  // Trim leading / trailing quote marks so 'recieve' -> recieve
  while (start < end && (s[start] === "'" || s[start] === "\u2019")) start++;
  while (end > start && (s[end - 1] === "'" || s[end - 1] === "\u2019")) end--;
  if (end <= start) return null;
  return { word: s.slice(start, end), start, end };
}

/** Extract the word immediately ending at `wordEnd` (used right before a typed delimiter or Enter). */
export function wordEndingAt(text, wordEnd) {
  const s = String(text || "");
  if (wordEnd <= 0 || wordEnd > s.length) return null;
  let end = wordEnd;
  while (end > 0 && (s[end - 1] === "'" || s[end - 1] === "\u2019")) end--;
  if (end <= 0 || !/[A-Za-z]/.test(s[end - 1])) return null;
  let start = end;
  while (start > 0 && WORD_CHAR_RE.test(s[start - 1])) start--;
  while (start < end && (s[start] === "'" || s[start] === "\u2019")) start++;
  if (end <= start) return null;
  return { word: s.slice(start, end), start, end };
}

function isNearKey(a, b) {
  const near = QWERTY_NEAR[a];
  return Boolean(near && near.includes(b));
}

function dedupLetters(w) {
  return w.replace(/(.)\1+/g, "$1");
}

function isDoubleLetterMatch(norm, cand) {
  return norm.length >= 3 && cand.length >= 3 && norm[0] === cand[0] && dedupLetters(norm) === dedupLetters(cand);
}

function isPhoneticSuffixSwap(norm, cand) {
  if (norm.length < 6 || cand.length < 6 || norm[0] !== cand[0]) return false;
  for (let i = 0; i < PHONETIC_SUFFIXES.length; i++) {
    const [a, b] = PHONETIC_SUFFIXES[i];
    if (norm.endsWith(a) && cand.endsWith(b)) {
      const stemA = norm.slice(0, -a.length);
      const stemB = cand.slice(0, -b.length);
      if (stemA.length >= 4 && stemA === stemB) return true;
    }
  }
  return false;
}

function commonPrefixLen(a, b) {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
}

function isSentenceStart(text, start) {
  if (start <= 0) return true;
  let i = start - 1;
  while (i >= 0 && /[ \t"'(\[{]/.test(text[i])) i--;
  if (i < 0) return true;
  return /[\n.!?:]/.test(text[i]);
}

function classifyEdit(norm, cand, dist, kind, editPos, chFrom, chTo) {
  const sameFirst = norm[0] === cand[0];
  if (isDoubleLetterMatch(norm, cand)) {
    return { tier: "strong", tag: "double", bonus: 8, sameFirst, structural: true };
  }
  if (isPhoneticSuffixSwap(norm, cand)) {
    return { tier: "strong", tag: "phonetic-suffix", bonus: 8, sameFirst, structural: true };
  }
  if (dist === 1) {
    if (kind === "transpose") {
      return { tier: "strong", tag: "transpose", bonus: 7, sameFirst, structural: false };
    }
    if (kind === "sub") {
      if (sameFirst && VOWELS.has(chFrom) && VOWELS.has(chTo)) {
        return { tier: "strong", tag: "vowel-sub", bonus: 6, sameFirst, structural: false };
      }
      if (sameFirst && isNearKey(chFrom, chTo)) {
        return { tier: "medium", tag: "near-key", bonus: 3, sameFirst, structural: false };
      }
      return { tier: "weak", tag: "sub", bonus: sameFirst ? 0 : -4, sameFirst, structural: false };
    }
    if (kind === "apostrophe") {
      return { tier: "medium", tag: "apostrophe", bonus: 4, sameFirst, structural: false };
    }
    if (kind === "insert") {
      if (sameFirst && editPos > 0) {
        const prev = norm[editPos - 1] || "";
        const next = norm[editPos] || "";
        const isSilent =
          (chTo === "h" && "wcstgr".includes(prev)) ||
          (chTo === "e" && editPos >= 3 && "dlrnams".includes(next)) ||
          (chTo === "d" && next === "g") ||
          (chTo === "n" && (next === "m" || prev === "r")) ||
          (chTo === "r" && editPos >= 2 && next && !VOWELS.has(next)) ||
          (chTo === "a" && (prev === "e" || next === "u")) ||
          (chTo === "u" && "gq".includes(prev));
        if (isSilent) return { tier: "strong", tag: "silent-insert", bonus: 6, sameFirst, structural: false };
      }
      return { tier: "weak", tag: "insert", bonus: sameFirst ? 1 : -4, sameFirst, structural: false };
    }
    if (kind === "delete") {
      return { tier: "weak", tag: "delete", bonus: sameFirst ? 0 : -4, sameFirst, structural: false };
    }
  }
  const pref = commonPrefixLen(norm, cand);
  return { tier: "weak", tag: "edit2", bonus: (sameFirst ? 2 : -4) + Math.min(4, Math.floor(pref / 2)), sameFirst, structural: false };
}

/**
 * Create a lazy-loaded offline spelling engine.
 * - loadText: async () => string (defaults to fetching /spell_dict.txt in browser)
 * - onSavePersonal: optional (words: string[], addedWord: string) => void
 */
export function createSpellEngine({ loadText = null, onSavePersonal = null } = {}) {
  let dict = null;
  let loadingPromise = null;
  let loadMs = 0;
  const personal = new Set();
  const ignored = new Set();
  const restored = new Set(); // words the user explicitly undid in this session (never re-corrected)
  const learned = new Map(); // typo -> correction (lowercase) learned from right-click spelling picks
  // v1.3.26: change feed - anything that can flip isKnown() (load, Add to dictionary, Ignore, personal list sync)
  // bumps `version` and notifies listeners, so every red underline redraws from this one source of truth.
  const listeners = new Set();
  let version = 0;
  function changed() {
    version++;
    for (const fn of [...listeners]) { try { fn(version); } catch { /* listener bug must not break spelling */ } }
  }

  function loadFromText(text) {
    const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
    dict = parseDictionary(text);
    changed();
    const t1 = typeof performance !== "undefined" ? performance.now() : Date.now();
    loadMs = Math.max(0, t1 - t0);
    return dict;
  }

  async function ensureLoaded() {
    if (dict) return dict;
    if (!loadingPromise) {
      loadingPromise = (async () => {
        const loader = loadText || (async () => {
          const r = await fetch("/spell_dict.txt");
          if (!r.ok) throw new Error(`spell dictionary load failed (${r.status})`);
          return r.text();
        });
        const text = await loader();
        return loadFromText(text);
      })().catch((err) => {
        loadingPromise = null;
        throw err;
      });
    }
    return loadingPromise;
  }

  function lookupRank(lower) {
    if (personal.has(lower)) return PERSONAL_RANK;
    const r = dict?.ranks.get(lower);
    return r === undefined ? -1 : r;
  }

  function isKnown(word) {
    const norm = normalizeSpellToken(word);
    if (!norm || !ALPHA_WORD_RE.test(norm)) return true;
    if (personal.has(norm) || ignored.has(norm)) return true;
    if (!dict) return true; // never flag words before dictionary is loaded
    if (dict.ranks.has(norm)) return true;
    // Possessives: <known>'s or <known>s'
    if (norm.endsWith("'s") && norm.length > 2) {
      const base = norm.slice(0, -2);
      if (personal.has(base) || ignored.has(base) || dict.ranks.has(base)) return true;
    }
    return false;
  }

  /**
   * Find ranked spelling candidates for `word` up to edit distance 2.
   * Ranking: effective edit distance ascending (single-slip structural matches such as doubled-letter shifts and
   * phonetic suffix swaps rank alongside edit-1), then plausibility-weighted frequency score descending.
   */
  function suggestDetailed(word, max = 5, { includeEdit2 = false } = {}) {
    if (!dict) return [];
    const orig = String(word || "").trim();
    const norm = normalizeSpellToken(orig);
    if (!norm || norm.length < 2 || !ALPHA_WORD_RE.test(norm)) return [];
    if (isKnown(norm)) return [];

    const found = new Map();
    const record = (cand, dist, rank, kind, editPos = -1, chFrom = "", chTo = "") => {
      if (rank <= 0) return; // never suggest valid-only (nosuggest) words
      const band = rank >>> 17;
      const cls = classifyEdit(norm, cand, dist, kind, editPos, chFrom, chTo);
      const effDist = cls.structural ? 1 : dist;
      const prev = found.get(cand);
      if (!prev || effDist < prev.effDist || (effDist === prev.effDist && (cls.bonus > prev.bonus || rank > prev.rank))) {
        found.set(cand, { word: cand, dist, effDist, band, rank, kind, ...cls, pref: commonPrefixLen(norm, cand) });
      }
    };

    // Pass 1: exact edit-distance-1 generator (deletions, transpositions, substitutions, insertions)
    const L = norm.length;
    // Deletions
    for (let i = 0; i < L; i++) {
      const c = norm.slice(0, i) + norm.slice(i + 1);
      const r = lookupRank(c);
      if (r > 0) record(c, 1, r, "delete", i, norm[i], "");
    }
    // Adjacent transpositions
    for (let i = 0; i < L - 1; i++) {
      if (norm[i] === norm[i + 1]) continue;
      const c = norm.slice(0, i) + norm[i + 1] + norm[i] + norm.slice(i + 2);
      const r = lookupRank(c);
      if (r > 0) record(c, 1, r, "transpose", i, norm[i], norm[i + 1]);
    }
    // Substitutions
    for (let i = 0; i < L; i++) {
      const pre = norm.slice(0, i);
      const suf = norm.slice(i + 1);
      const ch = norm[i];
      for (let k = 0; k < LETTERS.length; k++) {
        const rep = LETTERS[k];
        if (rep === ch) continue;
        const c = pre + rep + suf;
        const r = lookupRank(c);
        if (r > 0) record(c, 1, r, "sub", i, ch, rep);
      }
    }
    // Insertions
    for (let i = 0; i <= L; i++) {
      const pre = norm.slice(0, i);
      const suf = norm.slice(i);
      for (let k = 0; k < LETTERS.length; k++) {
        const c = pre + LETTERS[k] + suf;
        const r = lookupRank(c);
        if (r > 0) record(c, 1, r, LETTERS[k] === "'" ? "apostrophe" : "insert", i, "", LETTERS[k]);
      }
    }

    // Pass 2: edit-distance-2 via bitmask-prefiltered length buckets
    if ((includeEdit2 || found.size < max) && L >= 3) {
      const wMask = charMask(norm);
      const loLen = Math.max(2, L - 2);
      const hiLen = Math.min(32, L + 2);
      for (let len = loLen; len <= hiLen; len++) {
        const bucket = dict.byLen[len];
        if (!bucket) continue;
        const { words, masks, ranks } = bucket;
        for (let i = 0; i < words.length; i++) {
          if (popcount32(wMask ^ masks[i]) > 4) continue;
          const w = words[i];
          if (found.has(w)) continue;
          const d = osaDistance(norm, w, 2);
          if (d <= 2) record(w, d, ranks[i], "edit2");
        }
      }
      // Also check personal dictionary at edit distance 2
      for (const pw of personal) {
        if (found.has(pw) || Math.abs(pw.length - L) > 2) continue;
        const d = osaDistance(norm, pw, 2);
        if (d <= 2) record(pw, d, PERSONAL_RANK, "edit2");
      }
    }

    const list = [...found.values()].map((it) => {
      const tierW = it.structural ? 3.2 : it.tier === "strong" ? 2.4 : it.tier === "medium" ? 0.8 : (it.sameFirst ? 0 : -2.5);
      const prefW = it.dist === 2 ? Math.min(2.0, it.pref * 0.35) : 0;
      return { ...it, score: it.band + tierW + prefW };
    });
    list.sort((a, b) => {
      if (a.effDist !== b.effDist) return a.effDist - b.effDist;
      if (Math.abs(a.score - b.score) > 1e-6) return b.score - a.score;
      if (a.band !== b.band) return b.band - a.band;
      return b.rank - a.rank;
    });

    return list.slice(0, Math.max(0, max)).map((it) => ({
      ...it,
      word: applyCase(it.word, orig),
      lower: it.word,
    }));
  }

  function suggest(word, max = 5) {
    return suggestDetailed(word, max).map((c) => c.word);
  }

  /**
   * Conservative auto-correct confidence rule ("clearly one best candidate, otherwise do nothing"):
   *  1. Skip if dictionary not loaded, word is known (US/UK/AU + personal + ignored), restored in session,
   *     short (< 3 chars), matches any code/URL/path/mention/slash/digit/underscore/CamelCase/ALL CAPS skip rule,
   *     or is a mid-sentence Title Case proper noun.
   *  2. Never auto-correct via a non-transposition first-letter change (protects proper names and tool/brand names).
   *  3. Never let a non-strong edit-1 collision override a much more common same-first-letter edit-2 word (e.g. kwno -> keno vs know).
   *  4. Structural single-slip matches (doubled-letter add/remove/shift or phonetic suffix swap such as -le/-al, -er/-ar,
   *     -ly/-ally): accept when clearly dominant and above the band floor (4 lowercase / 8 Title Case).
   *  5. Other edit-1 matches: require tier-appropriate band floor (strong >= 6, medium >= 9, weak >= 11; stricter for
   *     Title Case) plus clear separation from any competing edit-1 candidate; allow unique same-first-letter
   *     insert/delete on longer lowercase words (len >= 6, band >= 7).
   *  6. Non-structural edit-2 matches (lowercase len >= 6, same first letter, band >= 9): accept only when unique
   *     or >= 3 bands ahead of the runner-up.
   *  7. Otherwise return null and leave it to the right-click suggestion menu.
   * A learned pair (the user's own right-click pick) is checked FIRST and wins over rules 2-7, so it fires even when
   * the guesser is unsure (recive -> receive). It still respects session undo, known/personal/ignored words and the
   * code/URL/path skip rules, and keeps the typed casing (Recive -> Receive, RECIVE -> RECEIVE).
   */
  function autoCorrect(word, text = word, start = 0, end = word.length) {
    if (!dict) return null;
    const learnedFix = learnedFor(word, text, start, end);
    if (learnedFix) return learnedFix;
    if (shouldSkipWord(text, start, end, { forAutoCorrect: true })) return null;
    const orig = String(word || "");
    const lower = normalizeSpellToken(orig);
    if (!lower || lower.length < 3 || restored.has(lower) || isKnown(lower)) return null;

    // Proper-noun guard: never auto-correct mid-sentence Title Case words
    const titleCased = orig.length >= 2 && TITLE_CASE_RE.test(orig);
    if (titleCased && !isSentenceStart(String(text || ""), start)) return null;

    const cands = suggestDetailed(orig, 8, { includeEdit2: true });
    if (!cands.length) return null;
    const best = cands[0];
    const second = cands[1] || null;
    if (best.lower === lower) return null;

    // Protect names/brands: never auto-correct a non-transposition first-letter edit
    if (!best.sameFirst && best.kind !== "transpose") return null;

    // Prevent an obscure edit-1 collision from overriding a much more common edit-2 word
    const bestRawD2 = cands.find((c) => c.dist === 2 && c.sameFirst);
    if (best.dist === 1 && best.tier !== "strong" && bestRawD2 && bestRawD2.band >= best.band + 3) {
      return null;
    }

    // Structural single-slip match (double-letter add/remove/shift or phonetic suffix swap)
    if (best.structural && best.sameFirst) {
      const minStructBand = titleCased ? 8 : 4;
      if (best.band < minStructBand) return null;
      const realSecond = cands.slice(1).find((c) => c.effDist === 1 && (c.sameFirst || c.kind === "transpose")) || null;
      if (!realSecond) {
        return { replacement: best.word, original: orig, dist: best.dist, band: best.band, reason: best.tag };
      }
      if (realSecond.tier === "strong" && best.band - realSecond.band < 2) return null;
      if (best.score - realSecond.score >= 1.5 && best.band >= (titleCased ? 8 : 5)) {
        return { replacement: best.word, original: orig, dist: best.dist, band: best.band, reason: `${best.tag}-dominant` };
      }
      return null;
    }

    // Edit distance 1 (non-structural)
    if (best.dist === 1) {
      const secondD1 = second && second.effDist === 1 ? second : null;

      // Longer lowercase words (len >= 6) with a unique same-first-letter insertion or deletion (e.g. priviledge, concious, shedule, truely)
      if (!titleCased && !secondD1 && lower.length >= 6 && best.sameFirst && (best.kind === "insert" || best.kind === "delete") && best.band >= 7) {
        return { replacement: best.word, original: orig, dist: 1, band: best.band, reason: `unique-d1-${best.kind}` };
      }

      const minBand = titleCased
        ? (best.tier === "strong" ? 8 : best.tier === "medium" ? 10 : 12)
        : (best.tier === "strong" ? 6 : best.tier === "medium" ? 9 : 11);
      if (best.band < minBand) return null;

      if (!secondD1) {
        return { replacement: best.word, original: orig, dist: 1, band: best.band, reason: `unique-d1-${best.tag}` };
      }

      // Short 4-letter words with a vowel substitution and an equally/more common edit-1 neighbor (e.g. vite -> vote vs site): skip
      if (lower.length <= 4 && best.tag === "vowel-sub" && secondD1.band >= best.band) return null;

      if (secondD1.tier === "strong") {
        const gap = secondD1.band >= 10 ? 3 : 2;
        if (best.tier === "strong" && best.band - secondD1.band >= gap) {
          return { replacement: best.word, original: orig, dist: 1, band: best.band, reason: `strong-dom-${best.tag}` };
        }
        return null;
      }
      if (best.tier === "strong") {
        if (secondD1.tier === "weak" && best.score - secondD1.score >= 0.4) {
          return { replacement: best.word, original: orig, dist: 1, band: best.band, reason: `strong-over-weak-${best.tag}` };
        }
        if (secondD1.tier === "medium" && best.score - secondD1.score >= 1.2) {
          return { replacement: best.word, original: orig, dist: 1, band: best.band, reason: `strong-over-med-${best.tag}` };
        }
        return null;
      }
      const minGap = secondD1.band >= 10 ? 3 : 2;
      if (best.band - secondD1.band >= minGap && best.score - secondD1.score >= minGap) {
        return { replacement: best.word, original: orig, dist: 1, band: best.band, reason: `freq-dom-${best.tag}` };
      }
      return null;
    }

    // Non-structural edit distance 2 (lowercase len >= 6, same first letter, very common word)
    if (best.dist === 2 && lower.length >= 6 && best.sameFirst && best.band >= 9 && !titleCased) {
      if (!second || (best.band - second.band >= 3 && best.score - second.score >= 3)) {
        return { replacement: best.word, original: orig, dist: 2, band: best.band, reason: "dominant-d2" };
      }
    }

    return null;
  }

  function learnedFor(word, text, start, end) {
    if (!learned.size) return null;
    const orig = String(word || "");
    const lower = normalizeSpellToken(orig);
    const fix = learned.get(lower);
    if (!fix || restored.has(lower) || isKnown(lower)) return null;
    // Same skip rules as the right-click menu the pair was learned from (code, URLs, paths, CamelCase, short acronyms)
    if (shouldSkipWord(String(text ?? orig), start, end, { forAutoCorrect: false })) return null;
    return { replacement: applyCase(fix, orig), original: orig, dist: 0, band: 0, reason: "learned" };
  }

  /** Normalize a learned pair; null for invalid or same-word (no-op) pairs. */
  function learnedPair(typo, correction) {
    const t = normalizeSpellToken(typo); const c = normalizeSpellToken(correction);
    if (!t || !c || t === c || !ALPHA_WORD_RE.test(t) || !ALPHA_WORD_RE.test(c)) return null;
    return { typo: t, correction: c };
  }

  /** Remember typo -> correction. Returns the normalized pair when it is new or changed, else null. */
  function learnCorrection(typo, correction) {
    const p = learnedPair(typo, correction);
    if (!p || learned.get(p.typo) === p.correction) return null;
    learned.delete(p.typo);
    learned.set(p.typo, p.correction);
    return p;
  }

  function forgetCorrection(typo) {
    return learned.delete(normalizeSpellToken(typo));
  }

  /** Replace the learned map from saved settings ({ typo: correction }). */
  function setLearnedCorrections(map) {
    learned.clear();
    if (!map || typeof map !== "object") return;
    for (const [t, c] of Object.entries(map)) {
      const p = learnedPair(t, c);
      if (p) learned.set(p.typo, p.correction);
    }
  }

  function setPersonalWords(words) {
    const next = new Set();
    for (const w of Array.isArray(words) ? words : []) {
      const n = normalizeSpellToken(w);
      if (n && ALPHA_WORD_RE.test(n)) next.add(n);
    }
    if (next.size === personal.size && [...next].every((n) => personal.has(n))) return; // state polls: no-op
    personal.clear();
    for (const n of next) personal.add(n);
    changed();
  }

  function addWord(word) {
    const n = normalizeSpellToken(word);
    if (!n || !ALPHA_WORD_RE.test(n)) return false;
    if (personal.has(n)) return false;
    personal.add(n);
    ignored.delete(n);
    onSavePersonal?.([...personal], n);
    changed();
    return true;
  }

  function removeWord(word) {
    const n = normalizeSpellToken(word);
    if (!n || !personal.has(n)) return false;
    personal.delete(n);
    changed();
    return true;
  }

  function ignoreWord(word) {
    const n = normalizeSpellToken(word);
    if (!n || !ALPHA_WORD_RE.test(n)) return false;
    if (ignored.has(n)) return true;
    ignored.add(n);
    changed();
    return true;
  }

  function markRestored(word) {
    const n = normalizeSpellToken(word);
    if (n) restored.add(n);
  }

  return {
    ensureLoaded,
    loadFromText,
    isLoaded: () => Boolean(dict),
    /** v1.3.26: subscribe to known-word changes; returns an unsubscribe function. */
    onChange: (fn) => { if (typeof fn !== "function") return () => {}; listeners.add(fn); return () => listeners.delete(fn); },
    get version() { return version; },
    stats: () => ({
      loaded: Boolean(dict),
      loadMs: Math.round(loadMs * 10) / 10,
      wordCount: dict?.wordCount || 0,
      validOnlyCount: dict?.validOnlyCount || 0,
      personalCount: personal.size,
      ignoredCount: ignored.size,
      learnedCount: learned.size,
    }),
    isKnown,
    suggest,
    suggestDetailed,
    autoCorrect,
    addWord,
    removeWord,
    ignoreWord,
    markRestored,
    isRestored: (w) => restored.has(normalizeSpellToken(w)),
    setPersonalWords,
    learnCorrection,
    forgetCorrection,
    setLearnedCorrections,
    getLearnedCorrections: () => Object.fromEntries(learned),
    getPersonalWords: () => [...personal],
    getIgnoredWords: () => [...ignored],
  };
}
