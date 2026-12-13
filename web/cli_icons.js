// v1.2.4: original color-matched signature badges per CLI (hand-made geometric inline SVG, no logo files) plus the
// optional user-supplied custom icons (settings.appearance.cliIcons: key -> data:image/...;base64 URL).
// Pure module (no DOM access at import time) so it can be unit-tested in Node.
// SECURITY: a custom icon is ONLY ever emitted as <img src="data:image/..."> with an attribute-escaped src, never as
// raw SVG markup, so scripts / handlers inside an uploaded SVG can never run in the app document.

export const CLI_ICON_KEYS = Object.freeze(["antigravity", "claude", "codex", "qwen", "copilot", "local"]);
export const CLI_ICON_LABELS = Object.freeze({ antigravity: "Antigravity", claude: "Claude Code", codex: "GPT / Codex", qwen: "Qwen", copilot: "Copilot", local: "Local models" });
/** Signature colors (each built-in badge contains its color). */
export const CLI_ICON_COLORS = Object.freeze({ antigravity: "#a855f7", claude: "#f59e0b", codex: "#10b981", qwen: "#06b6d4", copilot: "#6366f1", local: "#10b981", hivemind: "#f5b301", neutral: "#6b7280" });
export const CLI_ICON_MAX_BYTES = 128 * 1024;
export const CLI_ICON_MIME = Object.freeze(["image/png", "image/jpeg", "image/webp", "image/svg+xml"]);
export const CLI_ICON_ACCEPT = ".png,.jpg,.jpeg,.webp,.svg,image/png,image/jpeg,image/webp,image/svg+xml";

const escAttr = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const ALIASES = {
  antigravity: "antigravity", gclaude: "antigravity", gemini: "antigravity", "antigravity-plugin": "antigravity",
  claude: "claude", fable: "claude", "claude-code": "claude",
  codex: "codex", gpt: "codex", openai: "codex",
  qwen: "qwen",
  copilot: "copilot",
  local: "local", ollama: "local", lmstudio: "local",
};
/** Map a chat source ("antigravity" | "claude" | "codex") or a provider id to an icon key ("neutral" if unknown). */
export function cliIconKey(sourceOrProviderId) {
  const id = String(sourceOrProviderId ?? "").trim().toLowerCase();
  if (ALIASES[id]) return ALIASES[id];
  if (id.startsWith("local:")) return "local";
  return "neutral";
}

let seq = 0;
const ring = (fill) => `<circle cx="12" cy="12" r="11.5" fill="${fill}"/>`;
const GLYPHS = {
  // orbit hex: a solid flat-top hexagon core inside a tilted orbit ring with one satellite, on the gclaude-to-gemini seat gradient
  antigravity: (id) => `<defs><linearGradient id="${id}" x1="2" y1="22" x2="22" y2="2" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#a855f7"/><stop offset="1" stop-color="#3b82f6"/></linearGradient></defs>${ring(`url(#${id})`)}`
    + `<ellipse cx="12" cy="12" rx="9" ry="3.6" fill="none" stroke="#fff" stroke-opacity=".7" stroke-width="1.3" transform="rotate(-24 12 12)"/>`
    + `<polygon points="8.6,12 10.3,9.05 13.7,9.05 15.4,12 13.7,14.95 10.3,14.95" fill="#fff"/>`
    + `<circle cx="20.2" cy="8.35" r="1.6" fill="#fff"/>`,
  // warm sunburst: eight rounded rays around a core
  claude: () => `${ring("#f59e0b")}<g stroke="#fff" stroke-width="1.9" stroke-linecap="round">`
    + [0, 45, 90, 135, 180, 225, 270, 315].map((a) => `<line x1="12" y1="7.4" x2="12" y2="4.6" transform="rotate(${a} 12 12)"/>`).join("")
    + `</g><circle cx="12" cy="12" r="2.9" fill="#fff"/><circle cx="12" cy="12" r="1.2" fill="#b45309"/>`,
  // hex-knot: an outer hexagon interlaced with an inner rotated hexagon
  codex: () => `${ring("#10b981")}<polygon points="12,5 18.1,8.5 18.1,15.5 12,19 5.9,15.5 5.9,8.5" fill="none" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/>`
    + `<polygon points="15.5,12 13.75,15.03 10.25,15.03 8.5,12 10.25,8.97 13.75,8.97" fill="none" stroke="#fff" stroke-opacity=".8" stroke-width="1.4" stroke-linejoin="round" transform="rotate(30 12 12)"/>`
    + `<circle cx="12" cy="12" r="1.3" fill="#fff"/>`,
  // Q-prism: a faceted rhombus with a tail
  qwen: () => `${ring("#06b6d4")}<polygon points="12,5 17.6,11 12,17 6.4,11" fill="#fff" fill-opacity=".22" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/>`
    + `<line x1="12" y1="5" x2="12" y2="17" stroke="#fff" stroke-opacity=".6" stroke-width="1"/><line x1="14.2" y1="15.4" x2="17.6" y2="18.8" stroke="#fff" stroke-width="1.9" stroke-linecap="round"/>`,
  // visor / wing: a curved shield band with two slits
  copilot: () => `${ring("#6366f1")}<path d="M4.8 11.2Q12 5.6 19.2 11.2L18.2 15.6Q12 12.6 5.8 15.6Z" fill="#fff"/>`
    + `<rect x="8.3" y="10.6" width="2.6" height="1.6" rx=".8" fill="#334155"/><rect x="13.1" y="10.6" width="2.6" height="1.6" rx=".8" fill="#334155"/>`,
  // isometric cube on slate
  local: () => `${ring("#334155")}<polygon points="12,5 18,8.5 12,12 6,8.5" fill="#6ee7b7"/><polygon points="6,8.5 12,12 12,19 6,15.5" fill="#10b981"/><polygon points="18,8.5 12,12 12,19 18,15.5" fill="#047857"/>`,
  // v1.2.17: Hivemind (native chats) - a crisp honey-gold hexagon badge with a dark inner comb cell
  hivemind: (id) => `<defs><linearGradient id="${id}" x1="4" y1="2" x2="20" y2="22" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#fcd34d"/><stop offset="1" stop-color="#d97706"/></linearGradient></defs>`
    + `<polygon points="12,.8 21.7,6.4 21.7,17.6 12,23.2 2.3,17.6 2.3,6.4" fill="url(#${id})" stroke="#b45309" stroke-width=".8" stroke-linejoin="round"/>`
    + `<polygon points="12,6.6 16.7,9.3 16.7,14.7 12,17.4 7.3,14.7 7.3,9.3" fill="#3b2304" fill-opacity=".85" stroke="#fff7d6" stroke-width="1.1" stroke-linejoin="round"/>`
    + `<circle cx="12" cy="12" r="1.7" fill="#fcd34d"/>`,
  // neutral: three linked nodes
  neutral: () => `${ring("#6b7280")}<g stroke="#fff" stroke-opacity=".7" stroke-width="1.3"><line x1="8" y1="15" x2="12" y2="7.5"/><line x1="12" y1="7.5" x2="16" y2="15"/><line x1="8" y1="15" x2="16" y2="15"/></g>`
    + `<circle cx="12" cy="7.5" r="2" fill="#fff"/><circle cx="8" cy="15" r="2" fill="#fff"/><circle cx="16" cy="15" r="2" fill="#fff"/>`,
};

/**
 * Built-in badge as an inline SVG string (key from cliIconKey; unknown keys get the neutral badge).
 * `id`: optional stable gradient id for markup that is re-rendered and memoized (e.g. the sidebar group headers), so
 * identical renders stay byte-identical; it must be unique in the document. Default: a fresh unique id per call.
 */
export function cliIconSvg(key, { size = 22, title = "", id: stableId = "" } = {}) {
  const k = Object.hasOwn(GLYPHS, key) ? key : "neutral";
  const id = stableId || `hmdcli-${k}-${++seq}`; // unique per render: several inline SVGs never collide on gradient ids
  const t = title ? `<title>${escAttr(title)}</title>` : "";
  return `<svg class="cli-svg" data-cli="${k}" viewBox="0 0 24 24" width="${Number(size) || 22}" height="${Number(size) || 22}" role="img" aria-hidden="${title ? "false" : "true"}" focusable="false">${t}${GLYPHS[k](id)}</svg>`;
}

const DATA_URL = /^data:image\/(png|jpeg|webp|svg\+xml);base64,([A-Za-z0-9+/]+={0,2})$/;
/** Cheap shape check used at render time (the full check is validateCliIconDataUrl + the server). */
export const isCliIconDataUrl = (v) => typeof v === "string" && v.length <= Math.ceil(CLI_ICON_MAX_BYTES * 4 / 3) + 64 && DATA_URL.test(v);

/**
 * Full client-side validation of a custom icon data URL (mirrors server/appearance.mjs validateCliIcon):
 * PNG / JPEG / WebP / SVG only, <= 128 KB decoded, magic bytes must match, SVG must be an <svg> document.
 * Returns null when valid, else a readable error string.
 */
export function validateCliIconDataUrl(v) {
  if (typeof v !== "string") return "icon must be a data:image URL";
  const m = DATA_URL.exec(v);
  if (!m) return "icon must be a base64 PNG, JPEG, WebP or SVG data URL";
  if (Math.floor((m[2].length * 3) / 4) > CLI_ICON_MAX_BYTES + 2) return "icon is larger than 128 KB";
  let bin;
  try { bin = atob(m[2]); } catch { return "icon data is not valid base64"; }
  if (!bin.length) return "icon is empty";
  if (bin.length > CLI_ICON_MAX_BYTES) return "icon is larger than 128 KB";
  const type = m[1];
  const ok = type === "png" ? bin.startsWith("\x89PNG\r\n\x1a\n")
    : type === "jpeg" ? bin.startsWith("\xff\xd8\xff")
    : type === "webp" ? bin.slice(0, 4) === "RIFF" && bin.slice(8, 12) === "WEBP"
    : looksLikeSvg(bin);
  return ok ? null : "file content does not match its image type";
}
function looksLikeSvg(text) {
  const s = String(text).replace(/^(?:\uFEFF|\xef\xbb\xbf)/, "");
  return startsWithSvgRoot(s) && /<\/svg\s*>$/i.test(s.trimEnd()) && !/<script\b/i.test(s);
}
const SVG_PROLOG_MAX_STEPS = 256;
/**
 * v1.2.4: linear SVG prolog scan (replaces a regex that backtracked exponentially on repeated comments). Skips ASCII
 * whitespace, `<?xml ...?>`, `<!-- ... -->` and `<!DOCTYPE ...>` with indexOf (bounded steps), then requires `<svg`
 * followed by whitespace, `>` or `/`.
 */
export function startsWithSvgRoot(text) {
  const s = String(text);
  const lower = s.slice(0, 64 * 1024 + 16).toLowerCase(); // icons are <= 128 KB; the prolog is far shorter
  let i = 0;
  for (let guard = 0; guard < SVG_PROLOG_MAX_STEPS; guard++) {
    while (i < lower.length && (lower[i] === " " || lower[i] === "\t" || lower[i] === "\n" || lower[i] === "\r" || lower[i] === "\f")) i++;
    let end = -1;
    if (lower.startsWith("<?xml", i)) { end = lower.indexOf("?>", i + 5); if (end >= 0) end += 2; }
    else if (lower.startsWith("<!--", i)) { end = lower.indexOf("-->", i + 4); if (end >= 0) end += 3; }
    else if (lower.startsWith("<!doctype", i)) { end = lower.indexOf(">", i + 9); if (end >= 0) end += 1; }
    else break;
    if (end < 0) return false;
    i = end;
  }
  if (!lower.startsWith("<svg", i)) return false;
  const c = lower[i + 4];
  return c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f" || c === ">" || c === "/";
}

/**
 * The badge HTML for a CLI key: the user's custom icon (as an <img> with an escaped data: src) when one is set,
 * else the built-in SVG badge. `custom` is settings.appearance.cliIcons.
 */
export function cliBadgeHtml(key, custom = null, { size = 22, title = "", id = "" } = {}) {
  const url = custom && Object.hasOwn(custom, key) ? custom[key] : null;
  if (CLI_ICON_KEYS.includes(key) && isCliIconDataUrl(url)) return `<img class="cli-img" src="${escAttr(url)}" width="${Number(size) || 22}" height="${Number(size) || 22}" alt="${escAttr(title)}" draggable="false">`;
  return cliIconSvg(key, { size, title, id });
}
