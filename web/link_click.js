// v2.3 Chat link clicks: one shared table (server/state_store.mjs validates settings.linkClick with it, web/app.js
// dispatches with it, Settings › Chat Links renders it). A left-click on a chat link is classified into one of eight
// file types and runs the action the user picked for that type. Right-click menus keep offering every action.
//
// Defaults: web pages open in the built-in Browser; images open in the full-window viewer (v2.8.4, SET-07); code, Markdown
// and audio / video open in the chat's Side Panel; PDFs open in the built-in Browser (a LOCAL PDF can never load from Hivemind's own server inside the Browser -
// native_browser.rs blocks it on purpose - so it falls back to the default app); folders and anything else open in
// File Explorer.

export const LINK_CLICK_TYPES = Object.freeze(["web", "image", "code", "markdown", "pdf", "media", "folder", "other"]);

/** Allowlist of real actions per type (first entry is not necessarily the default - see LINK_CLICK_DEFAULTS). */
export const LINK_CLICK_OPTIONS = Object.freeze({
  web: Object.freeze(["browser", "external"]),
  image: Object.freeze(["side_panel", "lightbox", "default", "explorer"]),
  code: Object.freeze(["side_panel", "default", "explorer"]),
  markdown: Object.freeze(["side_panel", "default", "explorer"]),
  pdf: Object.freeze(["browser", "default", "explorer"]),
  media: Object.freeze(["side_panel", "default", "explorer"]),
  folder: Object.freeze(["explorer", "default"]),
  other: Object.freeze(["side_panel", "default", "explorer"]),
});

export const LINK_CLICK_DEFAULTS = Object.freeze({
  web: "browser", image: "lightbox", code: "side_panel", markdown: "side_panel",
  pdf: "browser", media: "side_panel", folder: "explorer", other: "explorer",
});

export const LINK_CLICK_TYPE_LABELS = Object.freeze({
  web: "Web pages", image: "Images", code: "Code & text files", markdown: "Markdown",
  pdf: "PDFs", media: "Audio & video", folder: "Folders", other: "Other files",
});
export const LINK_CLICK_TYPE_HINTS = Object.freeze({
  web: "http:// and https:// links",
  image: ".png .jpg .gif .webp .svg …",
  code: ".js .py .rs .json .txt .log …",
  markdown: ".md .markdown .mdx",
  pdf: "Web PDFs open in the built-in Browser; local PDFs fall back to the default app",
  media: ".mp4 .webm .mov .mp3 .wav .ogg …",
  folder: "Folder paths",
  other: "Anything else (Side Panel shows text or file info)",
});
export const LINK_CLICK_ACTION_LABELS = Object.freeze({
  browser: "Built-in Browser", external: "System browser", side_panel: "Side Panel",
  lightbox: "Full-window viewer", default: "Default app", explorer: "File Explorer",
});

export const IMAGE_EXTS = Object.freeze(["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "ico", "avif"]);
export const MARKDOWN_EXTS = Object.freeze(["md", "markdown", "mdx", "mdown", "mkd"]);
export const VIDEO_EXTS = Object.freeze(["mp4", "m4v", "webm", "mov", "ogv", "mkv"]);
export const AUDIO_EXTS = Object.freeze(["mp3", "wav", "ogg", "oga", "m4a", "flac", "aac", "opus", "weba"]);
export const MEDIA_EXTS = Object.freeze([...VIDEO_EXTS, ...AUDIO_EXTS]);
export const CODE_EXTS = Object.freeze([
  "txt", "log", "csv", "tsv", "json", "jsonc", "json5", "jsonl", "ndjson", "yaml", "yml", "toml", "ini", "cfg", "conf", "env", "properties", "xml", "html", "htm", "css", "scss", "sass", "less",
  "js", "mjs", "cjs", "jsx", "ts", "mts", "cts", "tsx", "vue", "svelte", "astro", "py", "pyw", "pyi", "rb", "go", "rs", "java", "kt", "kts", "scala", "groovy", "gradle",
  "c", "h", "cc", "cpp", "cxx", "hpp", "hh", "cs", "fs", "vb", "swift", "m", "mm", "php", "pl", "pm", "lua", "r", "dart", "zig", "nim", "ex", "exs", "erl", "hs", "clj", "elm",
  "sh", "bash", "zsh", "fish", "ps1", "psm1", "psd1", "bat", "cmd", "sql", "graphql", "gql", "proto", "nsh", "nsi", "tex", "rst", "adoc", "diff", "patch", "lock", "gitignore", "gitattributes", "editorconfig", "dockerfile", "makefile", "cmake",
]);
/** Extensionless file names that are plain text (README, Makefile, …): never treated as folders. */
const TEXT_NAMES = new Set(["readme", "license", "licence", "makefile", "dockerfile", "changelog", "authors", "contributing", "notice", "copying", "procfile", "gemfile", "rakefile", "jenkinsfile", "vagrantfile", "brewfile"]);

const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);

/** Lower-case extension of a path / URL path ("" when none). Query strings and #fragments are ignored. */
export function linkExtension(target) {
  let s = String(target ?? "").trim();
  s = s.replace(/[?#].*$/, "");
  const base = s.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "";
  const i = base.lastIndexOf(".");
  return i > 0 && i < base.length - 1 ? base.slice(i + 1).toLowerCase() : "";
}

/**
 * Which of the eight link types a chat link is. `kind` is the renderer's coarse kind ("web" | "image" | "file", see
 * classifyLink() in web/render_utils.js); `target` is the link target (URL, local path or /api/attachments/...).
 */
export function classifyLinkTarget(kind, target) {
  const t = String(target ?? "").trim();
  if (kind === "web" || /^https?:\/\//i.test(t)) {
    let p = ""; try { p = new URL(t).pathname; } catch { p = t; }
    return linkExtension(p) === "pdf" ? "pdf" : "web";
  }
  if (kind === "image" || /^(?:data:image\/|blob:)/i.test(t)) return "image";
  if (!t) return "other";
  if (/[\\/]$/.test(t)) return "folder";
  const ext = linkExtension(t);
  if (!ext) {
    const base = (t.split(/[\\/]/).pop() || "").toLowerCase();
    if (TEXT_NAMES.has(base) || base.startsWith(".")) return "code";
    return "folder"; // a bare name with no extension is (almost always) a directory; Explorer handles both cleanly
  }
  if (ext === "pdf") return "pdf";
  if (IMAGE_EXTS.includes(ext)) return "image";
  if (MARKDOWN_EXTS.includes(ext)) return "markdown";
  if (MEDIA_EXTS.includes(ext)) return "media";
  if (CODE_EXTS.includes(ext)) return "code";
  return "other";
}

/** "video" | "audio" | null for a media path. */
export const mediaKind = (target) => { const e = linkExtension(target); return VIDEO_EXTS.includes(e) ? "video" : AUDIO_EXTS.includes(e) ? "audio" : null; };

/**
 * Validated settings.linkClick: every type present, every value from its allowlist. `patch` entries merge onto `base`
 * (null / "" resets one type to its default). strict: throw on an unknown type or action instead of dropping it.
 */
export function normalizeLinkClick(patch, base = LINK_CLICK_DEFAULTS, { strict = false } = {}) {
  const out = { ...LINK_CLICK_DEFAULTS };
  if (isObj(base)) for (const k of LINK_CLICK_TYPES) if (LINK_CLICK_OPTIONS[k].includes(base[k])) out[k] = base[k];
  if (patch == null) return out;
  if (!isObj(patch)) { if (strict) throw new Error("linkClick must be an object of { fileType: action }"); return out; }
  for (const [k, v] of Object.entries(patch)) {
    if (!LINK_CLICK_TYPES.includes(k)) { if (strict) throw new Error(`linkClick: unknown file type "${String(k).slice(0, 40)}" (use ${LINK_CLICK_TYPES.join(", ")})`); continue; }
    if (v === null || v === "") { out[k] = LINK_CLICK_DEFAULTS[k]; continue; }
    if (!LINK_CLICK_OPTIONS[k].includes(v)) { if (strict) throw new Error(`linkClick.${k} must be one of ${LINK_CLICK_OPTIONS[k].join(", ")}`); continue; }
    out[k] = v;
  }
  return out;
}

/** The action a left-click runs for `type` under `settings` (always a valid action for that type). */
export function linkClickAction(settings, type) {
  const t = LINK_CLICK_TYPES.includes(type) ? type : "other";
  const v = isObj(settings?.linkClick) ? settings.linkClick[t] : null;
  return LINK_CLICK_OPTIONS[t].includes(v) ? v : LINK_CLICK_DEFAULTS[t];
}
