// Offline English spelling engine (zero dependencies, lazy-loaded).
// Accepts American, British (-ise / -ize), Canadian and Australian spellings equally.
// Dictionary source: web/spell_dict.txt (SCOWL v2 + SymSpell/Google Ngram frequency bands; see docs/SPELL_NOTICE.md).

const ALPHA_WORD_RE = /^[a-zA-Z]+(?:['\u2019][a-zA-Z]+)?$/;
const LETTERS = "abcdefghijklmnopqrstuvwxyz'";
const PERSONAL_RANK = (10 << 17) | 120000; // solid everyday band so personal words can be suggested for typos of them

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

  function loadFromText(text) {
    const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
    dict = parseDictionary(text);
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
   * Ranking: edit distance ascending, then frequency rank descending (with a small tie-breaker for
   * adjacent transpositions / QWERTY-adjacent substitutions within the same frequency band).
   */
  function suggestDetailed(word, max = 5) {
    if (!dict) return [];
    const orig = String(word || "").trim();
    const norm = normalizeSpellToken(orig);
    if (!norm || norm.length < 2 || !ALPHA_WORD_RE.test(norm)) return [];
    if (isKnown(norm)) return [];

    // candidate map: lowerWord -> { word, dist, band, rank, kind, bonus }
    const found = new Map();
    const record = (cand, dist, rank, kind, bonus = 0) => {
      if (rank <= 0) return; // never suggest valid-only (nosuggest) words
      const band = rank >>> 17;
      const prev = found.get(cand);
      if (!prev || dist < prev.dist || (dist === prev.dist && (bonus > prev.bonus || rank > prev.rank))) {
        found.set(cand, { word: cand, dist, band, rank, kind, bonus });
      }
    };

    // Pass 1: exact edit-distance-1 generator (deletions, transpositions, substitutions, insertions)
    const L = norm.length;
    // Deletions
    for (let i = 0; i < L; i++) {
      const c = norm.slice(0, i) + norm.slice(i + 1);
      const r = lookupRank(c);
      if (r > 0) record(c, 1, r, "delete", 2);
    }
    // Adjacent transpositions
    for (let i = 0; i < L - 1; i++) {
      if (norm[i] === norm[i + 1]) continue;
      const c = norm.slice(0, i) + norm[i + 1] + norm[i] + norm.slice(i + 2);
      const r = lookupRank(c);
      if (r > 0) record(c, 1, r, "transpose", 4);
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
        if (r > 0) record(c, 1, r, "sub", isNearKey(ch, rep) ? 2 : 0);
      }
    }
    // Insertions
    for (let i = 0; i <= L; i++) {
      const pre = norm.slice(0, i);
      const suf = norm.slice(i);
      for (let k = 0; k < LETTERS.length; k++) {
        const c = pre + LETTERS[k] + suf;
        const r = lookupRank(c);
        if (r > 0) record(c, 1, r, LETTERS[k] === "'" ? "apostrophe" : "insert", LETTERS[k] === "'" ? 3 : 1);
      }
    }

    // Pass 2: edit-distance-2 via bitmask-prefiltered length buckets (only when Pass 1 has < max candidates)
    if (found.size < max && L >= 3) {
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
          if (d <= 2) record(w, d, ranks[i], "edit2", 0);
        }
      }
      // Also check personal dictionary at edit distance 2
      for (const pw of personal) {
        if (found.has(pw) || Math.abs(pw.length - L) > 2) continue;
        const d = osaDistance(norm, pw, 2);
        if (d <= 2) record(pw, d, PERSONAL_RANK, "edit2", 0);
      }
    }

    const list = [...found.values()];
    list.sort((a, b) => {
      if (a.dist !== b.dist) return a.dist - b.dist;
      // Within the same edit distance, compare frequency band first, then subtle edit-kind bonus, then exact rank
      if (a.band !== b.band) return b.band - a.band;
      if (a.bonus !== b.bonus) return b.bonus - a.bonus;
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
   * Conservative auto-correct confidence rule ("when in doubt, do nothing"):
   *  1. Skip if dictionary not loaded, word is known, word was restored in this session, or any skip rule applies.
   *  2. Only auto-correct to common everyday English words (band >= 7, top ~20k words).
   *  3. Edit distance 1:
   *     - Accept when there is a single edit-1 candidate in the entire dictionary, OR
   *     - Accept when the top candidate outranks the runner-up by >= 2 log-frequency bands (>= ~10x more common), OR
   *     - Accept when the top candidate is an adjacent transposition (and runner-up is not) with band >= 9 and
   *       band >= runnerUp.band + 1 (>= ~3x more common).
   *  4. Edit distance 2 (only for words of length >= 6):
   *     - Accept ONLY when top candidate is very common (band >= 9) AND either unique at dist 2 or
   *       >= 3 log-frequency bands (~30x) more common than the runner-up.
   *  5. Otherwise return null.
   */
  function autoCorrect(word, text = word, start = 0, end = word.length) {
    if (!dict) return null;
    if (shouldSkipWord(text, start, end, { forAutoCorrect: true })) return null;
    const orig = String(word || "");
    const lower = normalizeSpellToken(orig);
    if (!lower || lower.length < 3 || restored.has(lower) || isKnown(lower)) return null;

    const cands = suggestDetailed(orig, 3);
    if (!cands.length) return null;
    const best = cands[0];
    const second = cands[1] || null;
    if (best.lower === lower) return null;
    if (best.band < 7) return null;

    if (best.dist === 1) {
      if (!second || second.dist > 1) return { replacement: best.word, original: orig, dist: 1, band: best.band, reason: "unique-d1" };
      const minGap = second.band >= 10 ? 3 : 2;
      if (best.band - second.band >= minGap) return { replacement: best.word, original: orig, dist: 1, band: best.band, reason: "freq-dominant-d1" };
      if (best.kind === "transpose" && second.kind !== "transpose" && best.band >= 9 && best.band >= second.band + 1) {
        return { replacement: best.word, original: orig, dist: 1, band: best.band, reason: "transpose-d1" };
      }
      return null;
    }

    if (best.dist === 2 && lower.length >= 6 && best.band >= 9) {
      if (!second || best.band - second.band >= 3) {
        return { replacement: best.word, original: orig, dist: 2, band: best.band, reason: "dominant-d2" };
      }
    }

    return null;
  }

  function setPersonalWords(words) {
    personal.clear();
    for (const w of Array.isArray(words) ? words : []) {
      const n = normalizeSpellToken(w);
      if (n && ALPHA_WORD_RE.test(n)) personal.add(n);
    }
  }

  function addWord(word) {
    const n = normalizeSpellToken(word);
    if (!n || !ALPHA_WORD_RE.test(n)) return false;
    if (personal.has(n)) return false;
    personal.add(n);
    ignored.delete(n);
    onSavePersonal?.([...personal], n);
    return true;
  }

  function removeWord(word) {
    const n = normalizeSpellToken(word);
    if (!n || !personal.has(n)) return false;
    personal.delete(n);
    return true;
  }

  function ignoreWord(word) {
    const n = normalizeSpellToken(word);
    if (!n || !ALPHA_WORD_RE.test(n)) return false;
    ignored.add(n);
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
    stats: () => ({
      loaded: Boolean(dict),
      loadMs: Math.round(loadMs * 10) / 10,
      wordCount: dict?.wordCount || 0,
      validOnlyCount: dict?.validOnlyCount || 0,
      personalCount: personal.size,
      ignoredCount: ignored.size,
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
    getPersonalWords: () => [...personal],
    getIgnoredWords: () => [...ignored],
  };
}
