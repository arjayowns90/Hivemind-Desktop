// v1.2.3 chat import: ONE shared, pure (no DOM, no Node APIs) cleaner for user turns copied out of CLI session logs.
// Used by server/chat_import.mjs at import time AND by web/render_utils.js as a render-time safety net, so even an
// older imported message never shows raw <USER_REQUEST> / <ADDITIONAL_METADATA> wrappers.
//
// Wrapper blocks are only recognised when their tag starts a line (that is how the CLIs write them), so prose that merely
// MENTIONS a tag inline - e.g. "unwrap `<USER_REQUEST>` please" - is never mangled.

/** Blocks dropped entirely (with their contents). */
export const STRIP_BLOCK_TAGS = Object.freeze([
  "ADDITIONAL_METADATA", "USER_SETTINGS_CHANGE", "CONTEXT_SUMMARY", "SYSTEM_MESSAGE", "environment_context", "INSTRUCTIONS",
  "user_instructions", "system-reminder", "turn_aborted", "external_browser_tabs",
]);
/** Blocks whose inner text is the real user text (the tags themselves are removed). */
export const UNWRAP_TAGS = Object.freeze(["USER_REQUEST", "send_user_message_question_reply"]);

const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const blockRe = (tag) => new RegExp(`(^|\\n)[ \\t]*<${reEsc(tag)}(?:\\s[^>\\n]*)?>[\\s\\S]*?</${reEsc(tag)}>[ \\t]*(?=\\n|$)`, "g");
const unwrapRe = (tag) => new RegExp(`(^|\\n)[ \\t]*<${reEsc(tag)}(?:\\s[^>\\n]*)?>\\n?([\\s\\S]*?)\\n?[ \\t]*</${reEsc(tag)}>[ \\t]*(?=\\n|$)`, "g");
const STRIP_RES = STRIP_BLOCK_TAGS.map(blockRe);
const UNWRAP_RES = UNWRAP_TAGS.map(unwrapRe);
// <external_codex_apps_...>...</external_codex_apps_...> and similar generated blocks with a variable tag suffix
const VAR_BLOCK_RE = /(^|\n)[ \t]*<(external_codex_apps_[\w-]*|task-notification|scheduled-task)(?:\s[^>\n]*)?>[\s\S]*?<\/\2>[ \t]*(?=\n|$)/g;

const IMG_EXT = /\.(?:png|jpe?g|gif|webp|bmp)$/i;
const MY_REQUEST = /(?:^|\n)#{1,3}[ \t]*My request:[ \t]*\n?/g;

/** Attachment from a path string: { kind: "image" | "file", path, name }. */
export function attachmentFromPath(p) {
  const pathStr = String(p ?? "").trim().replace(/^["'`]|["'`]$/g, "");
  if (!pathStr || pathStr.length > 2048 || /[\0\r\n]/.test(pathStr)) return null;
  const name = pathStr.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || pathStr;
  return { kind: IMG_EXT.test(pathStr) ? "image" : "file", path: pathStr, name: name.slice(0, 200) };
}

/**
 * Uploaded image / file paths mentioned in a raw user turn, BEFORE the wrappers are stripped:
 *  - Antigravity: <ADDITIONAL_METADATA> "The user has uploaded N image(s):\n- <path>" (also "file(s)")
 *  - Codex hand-offs: "# Files mentioned by the user:\n\n## <name>: <path>"
 */
export function extractUserAttachments(raw) {
  const s = String(raw ?? "");
  const out = []; const seen = new Set();
  const add = (p) => { const a = attachmentFromPath(p); if (a && !seen.has(a.path.toLowerCase())) { seen.add(a.path.toLowerCase()); out.push(a); } };
  for (const m of s.matchAll(/uploaded \d+ (?:image|file|attachment|document)\(?s?\)?:?[ \t]*\n((?:[ \t]*[-*][ \t]+[^\n]+\n?)+)/gi)) {
    for (const line of m[1].split("\n")) { const li = /^[ \t]*[-*][ \t]+(.+?)\s*$/.exec(line); if (li) add(li[1]); }
  }
  const files = /(?:^|\n)#[ \t]*Files mentioned by the user:[ \t]*\n([\s\S]*?)(?=\n#[ \t]*[^#\n]|\n##[ \t]*My request:|$)/i.exec(s);
  if (files) for (const m of files[1].matchAll(/(?:^|\n)##[ \t]*[^\n:]{1,200}:[ \t]*([^\n]+)/g)) add(m[1]);
  return out;
}

/**
 * Clean ONE raw user turn: hand-off prompt -> the text after "## My request:"; <USER_REQUEST> unwrapped; metadata /
 * settings / context / system / environment blocks dropped. Returns the trimmed user text ("" when nothing is left).
 */
export function cleanUserText(raw) {
  let s = String(raw ?? "").replace(/\r\n?/g, "\n");
  if (!s.trim()) return "";
  // Codex hand-off ("# Files mentioned by the user: ... ## My request: <text>") -> only the user's own request.
  const reqs = [...s.matchAll(MY_REQUEST)];
  if (reqs.length) { const last = reqs[reqs.length - 1]; s = s.slice(last.index + last[0].length); }
  for (const re of UNWRAP_RES) s = s.replace(re, (_, lead, inner) => `${lead}${inner}`);
  for (const re of STRIP_RES) s = s.replace(re, "$1");
  s = s.replace(VAR_BLOCK_RE, "$1");
  return s.replace(/\n{3,}/g, "\n\n").trim();
}

/** cleanUserText + extractUserAttachments in one call: { text, attachments }. */
export function cleanUserTurn(raw) {
  return { text: cleanUserText(raw), attachments: extractUserAttachments(raw) };
}

/** True when a raw string still carries an import wrapper at a line start (cheap pre-check for the render path). */
export const hasImportWrappers = (s) => /(^|\n)[ \t]*<\/?(?:USER_REQUEST|ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|CONTEXT_SUMMARY|SYSTEM_MESSAGE|environment_context|INSTRUCTIONS)\b/.test(String(s ?? "")) || /(?:^|\n)#{1,3}[ \t]*My request:/.test(String(s ?? ""));

// ---------------------------------------------------------------- v1.2.7 Codex inline visualizations + entity markers
// Codex writes a visualization reference into its reply as a private-use "entity" marker:
//   U+E200 "visualize" U+E202 {"path":"<abs>/<title>.html"} U+E201
// (and citations the same way: U+E200 "cite" U+E202 turn0search3 U+E201). Older / hand-written transcripts may use the
// readable form [[visualize:{"path":"..."}]]. Both become structured { path, title } entries; the raw marker text never
// reaches the chat, and every other entity marker (citations, unknown kinds) is dropped cleanly.
const VIZ_PATH_MAX = 1024;
const ENTITY_RE = /[ \t]?\uE200([A-Za-z_][\w-]{0,40})\uE202([^\uE200\uE201]{0,8000})\uE201/g;
const BRACKET_VIZ_RE = /[ \t]?\[\[visualize:(\{[^\n]{0,4000}?\})\]\]/g;
const STRAY_ENTITY_CHARS = /[\uE200-\uE202]/g;

/** "ai-model-ranking.html" -> "Ai model ranking" (fallback title when the file itself names none). */
export function vizTitleFromPath(p) {
  const base = String(p || "").split(/[\\/]/).pop().replace(/\.html?$/i, "").replace(/[-_]+/g, " ").trim();
  return base ? (base[0].toUpperCase() + base.slice(1)).slice(0, 120) : "Visualization";
}

/** A usable visualization path: absolute (Windows or POSIX), .html / .htm, no control characters, <= 1 KB. */
export function cleanVizPath(p) {
  if (typeof p !== "string") return null;
  const t = p.trim();
  if (!t || t.length > VIZ_PATH_MAX || /[\0-\x1f<>"|?*]/.test(t.replace(/^[A-Za-z]:/, ""))) return null;
  // v1.2.26 audit R3: any two leading slashes (\\host, //host, /\host, \/host) is a UNC / network path, not local
  if (!/^(?:[A-Za-z]:[\\/]|\/)/.test(t) || /^[\\/]{2}/.test(t)) return null;
  if (!/\.html?$/i.test(t)) return null;
  if (t.split(/[\\/]/).some((seg) => seg === "..")) return null;
  return t;
}

const vizFromJson = (json) => {
  let j = null;
  try { j = JSON.parse(json); } catch { return null; }
  const p = cleanVizPath(j?.path);
  if (!p) return null;
  const title = typeof j.title === "string" && j.title.trim() ? j.title.trim().slice(0, 120) : vizTitleFromPath(p);
  return { path: p, title };
};

/** True when a text may hold a visualization / entity marker (cheap pre-check). */
export const hasVizMarkers = (s) => { const t = String(s ?? ""); return /[\uE200-\uE202]/.test(t) || t.includes("[[visualize:"); };

/**
 * Pull every visualization marker out of an assistant text. Returns { text, visualizations: [{ path, title }] } with
 * the markers (and any other entity marker such as citations) removed and the blank lines they leave collapsed.
 */
export function extractVisualizations(raw) {
  const src = String(raw ?? "");
  if (!hasVizMarkers(src)) return { text: src, visualizations: [] };
  const out = []; const seen = new Set();
  // lead: the marker opens the reply (Codex's usual layout) -> the chart renders above the text, else below it
  const lead = /^\s*(?:\uE200visualize\uE202|\[\[visualize:)/.test(src);
  const add = (v) => { if (v && !seen.has(v.path.toLowerCase())) { seen.add(v.path.toLowerCase()); out.push(lead && !out.length ? { ...v, lead: true } : v); } };
  let text = src.replace(ENTITY_RE, (_, kind, body) => { if (kind.toLowerCase() === "visualize") add(vizFromJson(body)); return ""; });
  text = text.replace(BRACKET_VIZ_RE, (_, body) => { add(vizFromJson(body)); return ""; });
  text = text.replace(STRAY_ENTITY_CHARS, "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return { text, visualizations: out.slice(0, 12) };
}
