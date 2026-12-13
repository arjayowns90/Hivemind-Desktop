// v1.2.19 Piggyback next-prompt suggestions (zero extra AI calls). Pure + deterministic (unit-tested in Node).
//
// Queen Bee / Direct model prompts get one extra line (SUGGEST_PROMPT_HINT) asking the model to end its reply with a
// hidden <!--hmd-next: ...--> tag. The server strips that tag from the visible reply (extractNextSuggestion) and
// from live streamed text (stripPartialSuggestionTag), and the chat box shows the suggestion as a Tab-to-accept ghost.

export const SUGGEST_PROMPT_HINT = "At the very end of your final reply, optionally add one single hidden line <!--hmd-next: short 3-10 word likely next prompt the user might send--> (omit it if there is no clear next step).";
export const SUGGESTION_MAX_CHARS = 120;
export const SUGGESTION_MIN_CHARS = 2;

const TAG_RE = /<!--\s*hmd-next\s*:([\s\S]*?)-->/gi;
const OPEN = "<!--hmd-next:";

/** Clean + validate one suggestion. Returns the single-line text or null (empty, too short / long, markup, slash). */
export function cleanSuggestion(raw) {
  if (typeof raw !== "string") return null;
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(raw)) return null;
  const s = raw.replace(/\s+/g, " ").trim();
  if (s.length < SUGGESTION_MIN_CHARS || s.length > SUGGESTION_MAX_CHARS) return null;
  if (s.startsWith("/")) return null; // never hijack slash-command routing on Tab + Enter
  if (/[<>]/.test(s) || /javascript:/i.test(s)) return null; // any HTML / script tag or angle bracket is rejected
  return s;
}

/**
 * Remove every <!--hmd-next: ...--> tag (plus any trailing unterminated tag if a stream was truncated) from a reply.
 * Returns { cleanText, suggestion } where suggestion is the LAST complete tag's validated text (or null).
 */
export function extractNextSuggestion(text) {
  const src = typeof text === "string" ? text : String(text ?? "");
  let last = null; let found = false;
  let stripped = src.replace(TAG_RE, (_m, body) => { found = true; last = body; return ""; });
  const open = stripped.search(/<!--\s*hmd-next\s*:/i);
  if (open >= 0) { found = true; stripped = stripped.slice(0, open); }
  if (!found) return { cleanText: src, suggestion: null };
  // tidy the gap the tag left behind (trailing blank lines / spaces), never touching the rest of the reply
  const cleanText = stripped.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").replace(/\s+$/, "");
  return { cleanText, suggestion: cleanSuggestion(last) };
}

/**
 * Text that is safe to show while a reply streams: complete tags removed, and an unfinished trailing tag (or any
 * prefix of "<!--hmd-next:" at the very end, like "<!--h") hidden until it completes.
 */
export function stripPartialSuggestionTag(text) {
  let s = (typeof text === "string" ? text : String(text ?? "")).replace(TAG_RE, "");
  const open = s.search(/<!--\s*hmd-next\s*:/i);
  if (open >= 0) return s.slice(0, open);
  const lt = s.lastIndexOf("<");
  if (lt >= 0) {
    const tail = s.slice(lt).replace(/\s+/g, "").toLowerCase();
    if (tail.length && OPEN.startsWith(tail)) s = s.slice(0, lt);
  }
  return s;
}

/**
 * Per-run streaming filter: feed raw text chunks, get back only the newly visible part (possibly ""). Keeps the
 * whole raw text so a tag split across chunks never leaks.
 */
export function createSuggestionStreamFilter() {
  let raw = ""; let shown = 0;
  return {
    push(chunk) {
      raw += String(chunk ?? "");
      const visible = stripPartialSuggestionTag(raw);
      if (visible.length <= shown) return "";
      const out = visible.slice(shown);
      shown = visible.length;
      return out;
    },
    get raw() { return raw; },
  };
}
