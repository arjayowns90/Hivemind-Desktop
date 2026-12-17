// Visual & surface customizer settings (settings.appearance) + the optional custom background image.
// Pure Node built-ins. The background image is stored as <dataDir>/bg_image.<ext> (one file at most) and served
// same-origin from GET /api/appearance/background; uploads are size- and MIME-checked (declared type AND magic bytes).
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

/**
 * Whole-app style presets (settings.style). minimal = Antigravity-like default, command = Command Center Gen 2;
 * v1.2.7 adds codex (Codex / GPT desktop look) and claude (Claude Code desktop look). Pure skins: every panel, the
 * FlexLayout dock, keybinds, the customizer and all Hive features work the same in each.
 */
export const STYLES = Object.freeze(["minimal", "command", "codex", "claude"]);
export const STYLE_LABELS = Object.freeze({ minimal: "Minimalist Gen 1", command: "Command Center Gen 2", codex: "Codex / GPT", claude: "Claude Code" });
/** A stored / bootstrapped style value, or "minimal" when it is not one of STYLES. */
export const cleanStyle = (v) => (STYLES.includes(v) ? v : "minimal");
export const SURFACES = Object.freeze(["solid", "pattern", "image"]);
export const PATTERNS = Object.freeze(["none", "hex", "dots", "carbon", "topo", "circuit", "grid", "diagonal", "honeyfine", "waves", "stars"]);
/** v1.2.3 Wave 2: where the pattern / image shows ("app" = behind every pane, "chat" = only behind the chat). */
export const BG_SCOPES = Object.freeze(["app", "chat"]);
/** v1.2.3 Wave 2: Windows 11 backdrop behind the window (graceful no-op on Windows 10). */
export const WINDOW_EFFECTS = Object.freeze(["none", "mica", "acrylic"]);
export const FONTS = Object.freeze(["system", "inter", "mono"]);
export const DENSITIES = Object.freeze(["compact", "balanced", "cozy"]);
export const SEASON_MODES = Object.freeze(["off", "winter", "spring", "summer", "autumn"]);
/** Providers with a user-pickable bar color (local = every local model server). */
export const PROVIDER_COLOR_KEYS = Object.freeze(["gclaude", "claude", "fable", "codex", "gemini", "qwen", "local"]);
export const DEFAULT_PROVIDER_COLORS = Object.freeze({ gclaude: "#a855f7", claude: "#f59e0b", fable: "#f43f5e", codex: "#10b981", gemini: "#3b82f6", qwen: "#06b6d4", local: "#94a3b8" });
/** Defaults of earlier versions: a stored value equal to one of these follows the current default instead. */
export const LEGACY_DIVIDER_DEFAULTS = Object.freeze(["#262a33"]);
export const APPEARANCE_RANGES = Object.freeze({ dividerWidth: [1, 4], panelAlpha: [0, 100], panelBlur: [0, 24], bgDim: [0, 90], scale: [85, 120], chatBackdropOpacity: [0, 100], chatBackdropFeather: [12, 80], chatBackdropWidth: [0, 100] });
export const DEFAULT_APPEARANCE = Object.freeze({
  dividerColor: "#3c4043", dividerWidth: 1, surface: "solid", pattern: "hex", panelAlpha: 100, panelBlur: 0, bgDim: 0,
  providerColors: Object.freeze({}), font: "system", density: "balanced", scale: 100, season: "off", bgImage: null,
  // v1.2.3 Wave 2 (visual layout controls): background scope, window effect, pane edge borders ("" = theme color)
  bgScope: "app", windowEffect: "none", edgeBorders: false, edgeBorderColor: "",
  // v1.3.13: optional solid background color override ("" = theme default, or #rrggbb)
  bgColor: "",
  // v1.2.4: optional custom chat icons per CLI (key -> data:image/...;base64 URL, <= 128 KB each)
  cliIcons: Object.freeze({}),
  // v1.2.34: feathered dark reading column behind the chat text (darkness %, edge softness px, width 0-100% from text to full pane)
  chatBackdrop: true, chatBackdropOpacity: 55, chatBackdropFeather: 40, chatBackdropWidth: 0,
});

// ------------------------------------------------------------------ v1.2.4 custom CLI chat icons
export const CLI_ICON_KEYS = Object.freeze(["antigravity", "claude", "codex", "qwen", "copilot", "local"]);
export const CLI_ICON_MAX_BYTES = 128 * 1024;
const CLI_ICON_URL = /^data:image\/(png|jpeg|webp|svg\+xml);base64,([A-Za-z0-9+/]+={0,2})$/;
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
 * Validate one custom CLI icon: a base64 data URL of PNG / JPEG / WebP / SVG, <= 128 KB decoded, whose content
 * matches its declared type (magic bytes; SVG must be an <svg> document without <script>). Throws on anything else.
 * The UI only ever renders these as <img src="data:..."> (never inline SVG markup).
 */
export function validateCliIcon(key, value) {
  if (!CLI_ICON_KEYS.includes(key)) throw new Error(`appearance.cliIcons: unknown CLI '${String(key).slice(0, 40)}' (use ${CLI_ICON_KEYS.join(", ")})`);
  if (typeof value !== "string" || value.length > Math.ceil((CLI_ICON_MAX_BYTES * 4) / 3) + 64) throw new Error(`appearance.cliIcons.${key} must be an image data URL up to 128 KB`);
  const m = CLI_ICON_URL.exec(value);
  if (!m) throw new Error(`appearance.cliIcons.${key} must be a base64 PNG, JPEG, WebP or SVG data URL`);
  const buf = Buffer.from(m[2], "base64");
  if (!buf.length) throw new Error(`appearance.cliIcons.${key} is empty`);
  if (buf.length > CLI_ICON_MAX_BYTES) throw new Error(`appearance.cliIcons.${key} is larger than 128 KB`);
  const mime = `image/${m[1]}`;
  if (mime === "image/svg+xml") {
    const text = buf.toString("utf8").replace(/^\uFEFF/, "");
    if (!startsWithSvgRoot(text) || !/<\/svg\s*>$/i.test(text.trimEnd()) || /<script\b/i.test(text)) throw new Error(`appearance.cliIcons.${key}: file content is not an SVG image`);
  } else if (magicType(buf) !== mime) throw new Error(`appearance.cliIcons.${key}: file content does not match its image type`);
  return value;
}

const HEX = /^#[0-9a-f]{6}$/i;
const intIn = (v, [lo, hi]) => Number.isInteger(v) && v >= lo && v <= hi;
const isObj = (v) => v != null && typeof v === "object" && !Array.isArray(v);

/** Validate + merge an appearance patch onto `cur`. Throws a readable error on any bad value (never clamps). */
export function normalizeAppearance(patch, cur = DEFAULT_APPEARANCE) {
  if (!isObj(patch)) throw new Error("appearance must be an object");
  const out = { ...DEFAULT_APPEARANCE, ...(isObj(cur) ? cur : {}), providerColors: { ...(isObj(cur?.providerColors) ? cur.providerColors : {}) }, cliIcons: { ...(isObj(cur?.cliIcons) ? cur.cliIcons : {}) } };
  if ("bgImage" in patch) throw new Error("appearance.bgImage is set by uploading an image (POST /api/appearance/background)");
  if ("dividerColor" in patch) { if (typeof patch.dividerColor !== "string" || !HEX.test(patch.dividerColor)) throw new Error("appearance.dividerColor must be a #rrggbb color"); out.dividerColor = patch.dividerColor.toLowerCase(); }
  for (const k of Object.keys(APPEARANCE_RANGES)) {
    if (!(k in patch)) continue;
    const [lo, hi] = APPEARANCE_RANGES[k];
    if (!intIn(patch[k], APPEARANCE_RANGES[k])) throw new Error(`appearance.${k} must be an integer from ${lo} to ${hi}`);
    out[k] = patch[k];
  }
  const oneOf = (k, list) => { if (k in patch) { if (!list.includes(patch[k])) throw new Error(`appearance.${k} must be one of ${list.join(", ")}`); out[k] = patch[k]; } };
  oneOf("surface", SURFACES); oneOf("pattern", PATTERNS); oneOf("font", FONTS); oneOf("density", DENSITIES); oneOf("season", SEASON_MODES);
  oneOf("bgScope", BG_SCOPES); oneOf("windowEffect", WINDOW_EFFECTS);
  if ("edgeBorders" in patch) { if (typeof patch.edgeBorders !== "boolean") throw new Error("appearance.edgeBorders must be true or false"); out.edgeBorders = patch.edgeBorders; }
  if ("chatBackdrop" in patch) { if (typeof patch.chatBackdrop !== "boolean") throw new Error("appearance.chatBackdrop must be true or false"); out.chatBackdrop = patch.chatBackdrop; }
  if ("edgeBorderColor" in patch) {
    const v = patch.edgeBorderColor;
    if (v !== "" && v !== null && (typeof v !== "string" || !HEX.test(v))) throw new Error("appearance.edgeBorderColor must be a #rrggbb color (or empty for the theme color)");
    out.edgeBorderColor = v ? v.toLowerCase() : "";
  }
  if ("bgColor" in patch) {
    const v = patch.bgColor;
    if (v !== "" && v !== null && (typeof v !== "string" || !HEX.test(v))) throw new Error("appearance.bgColor must be a #rrggbb color (or empty for the theme color)");
    out.bgColor = v ? v.toLowerCase() : "";
  }
  if ("providerColors" in patch) {
    const pc = patch.providerColors;
    if (!isObj(pc)) throw new Error("appearance.providerColors must map provider ids to #rrggbb colors");
    const next = {};
    for (const [k, v] of Object.entries(pc)) {
      if (!PROVIDER_COLOR_KEYS.includes(k)) throw new Error(`appearance.providerColors: unknown provider '${String(k).slice(0, 40)}' (use ${PROVIDER_COLOR_KEYS.join(", ")})`);
      if (v === null || v === "") continue; // reset to default
      if (typeof v !== "string" || !HEX.test(v)) throw new Error(`appearance.providerColors.${k} must be a #rrggbb color`);
      next[k] = v.toLowerCase();
    }
    out.providerColors = next; // full replacement: an empty object = Reset Defaults
  }
  if ("cliIcons" in patch) {
    const ci = patch.cliIcons;
    if (!isObj(ci)) throw new Error("appearance.cliIcons must map CLI keys to image data URLs");
    const next = {};
    for (const [k, v] of Object.entries(ci)) {
      if (v === null || v === "") { if (!CLI_ICON_KEYS.includes(k)) validateCliIcon(k, v); continue; } // reset to the built-in badge
      next[k] = validateCliIcon(k, v);
    }
    out.cliIcons = next; // full replacement (like providerColors): {} = every CLI back to its built-in badge
  }
  for (const k of Object.keys(out)) if (!(k in DEFAULT_APPEARANCE)) delete out[k];
  return out;
}

/** Lenient load of a stored appearance object: invalid fields fall back to defaults individually. */
export function migrateAppearance(stored) {
  const out = { ...DEFAULT_APPEARANCE, providerColors: {}, cliIcons: {} };
  if (!isObj(stored)) return out;
  for (const k of Object.keys(DEFAULT_APPEARANCE)) {
    if (!(k in stored) || k === "bgImage") continue;
    if (k === "cliIcons") { // per icon: a bad / oversized / unknown entry is dropped, the valid ones survive
      if (isObj(stored.cliIcons)) for (const [ck, cv] of Object.entries(stored.cliIcons)) { try { out.cliIcons[ck] = validateCliIcon(ck, cv); } catch { /* drop it */ } }
      continue;
    }
    if (k === "dividerColor" && typeof stored[k] === "string" && LEGACY_DIVIDER_DEFAULTS.includes(stored[k].toLowerCase())) continue; // v1.1 default -> v1.2 default
    try { Object.assign(out, normalizeAppearance({ [k]: stored[k] }, out)); } catch { /* keep the default */ }
  }
  const bg = stored.bgImage;
  if (isObj(bg) && Object.values(BG_TYPES).includes(bg.ext) && Number.isFinite(bg.version)) out.bgImage = { ext: bg.ext, version: bg.version };
  return out;
}

// ------------------------------------------------------------------ custom background image

export const BG_MAX_BYTES = 8 * 1024 * 1024;
export const BG_TYPES = Object.freeze({ "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" });
export const BG_MIME = Object.freeze({ png: "image/png", jpg: "image/jpeg", webp: "image/webp", gif: "image/gif" });
/** Upload request body limit: base64 inflates by 4/3, plus JSON framing. */
export const BG_BODY_LIMIT = Math.ceil((BG_MAX_BYTES * 4) / 3) + 4096;

function magicType(buf) {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.length >= 12 && buf.toString("latin1", 0, 4) === "RIFF" && buf.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  if (buf.length >= 6 && /^GIF8[79]a$/.test(buf.toString("latin1", 0, 6))) return "image/gif";
  return null;
}

/**
 * Validate an upload body { dataUrl: "data:image/<png|jpeg|webp|gif>;base64,..." }.
 * Returns { buf, ext, mime }. Throws (with .status) on a bad type, a mismatching file signature or a file > 8 MB.
 */
export function validateBackgroundUpload(body) {
  const fail = (msg, status = 400) => { throw Object.assign(new Error(msg), { status }); };
  const dataUrl = body?.dataUrl;
  if (typeof dataUrl !== "string") fail("dataUrl (data:image/...;base64,...) required");
  const m = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(dataUrl);
  if (!m) fail("background must be a base64 image data URL");
  const mime = m[1].toLowerCase();
  const ext = BG_TYPES[mime];
  if (!ext) fail("background image must be PNG, JPEG, WebP or GIF", 415);
  const approx = Math.floor((m[2].replace(/\s+/g, "").length * 3) / 4);
  if (approx > BG_MAX_BYTES + 3) fail(`background image is larger than ${BG_MAX_BYTES / 1024 / 1024} MB`, 413);
  const buf = Buffer.from(m[2], "base64");
  if (!buf.length) fail("background image is empty");
  if (buf.length > BG_MAX_BYTES) fail(`background image is larger than ${BG_MAX_BYTES / 1024 / 1024} MB`, 413);
  if (magicType(buf) !== mime) fail("file content does not match its image type", 415);
  return { buf, ext, mime };
}

const bgPath = (dataDir, ext) => path.join(dataDir, `bg_image.${ext}`);

export function findBackground(dataDir) {
  for (const ext of Object.values(BG_TYPES)) {
    const file = bgPath(dataDir, ext);
    try { if (fs.statSync(file).isFile()) return { file, ext, mime: BG_MIME[ext] }; } catch { /* not this one */ }
  }
  return null;
}

export function clearBackground(dataDir) {
  let removed = 0;
  for (const ext of Object.values(BG_TYPES)) { try { fs.unlinkSync(bgPath(dataDir, ext)); removed++; } catch { /* absent */ } }
  return removed;
}

/** Store a validated upload as the single <dataDir>/bg_image.<ext>. Returns the settings meta { ext, version }. */
export function saveBackground(dataDir, { buf, ext }, now = Date.now()) {
  fs.mkdirSync(dataDir, { recursive: true });
  const target = bgPath(dataDir, ext);
  const tmp = `${target}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmp, buf);
  for (let attempt = 0; ; attempt++) { // Windows: a reader may briefly hold the old file open
    try { fs.renameSync(tmp, target); break; } catch (e) {
      if (attempt >= 15 || !["EPERM", "EBUSY", "EACCES"].includes(e?.code)) { try { fs.unlinkSync(tmp); } catch { /* ignore */ } throw e; }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40);
    }
  }
  for (const other of Object.values(BG_TYPES)) if (other !== ext) { try { fs.unlinkSync(bgPath(dataDir, other)); } catch { /* absent */ } }
  return { ext, version: now };
}
