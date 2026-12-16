// v1.2.30 Global, per-panel, per-project and per-chat custom backgrounds + local folder slideshows.
// Pure Node built-ins. Settings (settings.bgMode / bgSlideshow / panelBackgrounds / projectBackgrounds /
// threadBackgrounds) are validated here; images are streamed same-origin ONLY from folders the user picked:
//  - a file name is one plain name, or (with includeSubfolders) up to SLIDE_MAX_DEPTH plain names joined by "/"; no
//    "\", ":", NUL, "." or ".." parts, an allowed image extension (.png .jpg .jpeg .webp .avif), and its canonical
//    (realpath) location must sit INSIDE the canonical folder, so symlinks / junctions / "../" can never escape it.
//  - the recursive scan never follows a symlinked / junction folder and stops at depth 5 and 2,000 images.
// v1.3.x Zone backgrounds: backgrounds are set per whole ZONE only - Global (bgMode / bgSlideshow), Left Sidebar,
// Right Sidebar and Main Chat (settings.zoneBackgrounds). Per-card panelBackgrounds are legacy: kept on disk untouched,
// never rendered, migrated once (Bees -> Right Sidebar, Chat -> Main Chat) by migrateZoneBackgrounds().
// Main Chat resolution: this chat (threadBackgrounds) -> this project (projectBackgrounds) -> the Main Chat zone
// (zoneBackgrounds.main_chat) -> the global background.
//  - zone / project / chat single images are uploaded (same size + magic-byte checks as the global image) and stored
//    as <dataDir>/panel_bg/z-<zoneId>.<ext>, p-<projectId>.<ext> or t-<threadId>.<ext>.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export const BG_MODES = Object.freeze(["none", "pattern", "image", "slideshow"]);
export const BG_TRANSITIONS = Object.freeze(["crossfade", "kenburns", "slide", "blur", "instant"]);
export const BG_ORDERS = Object.freeze(["shuffle", "sequential"]);
export const PANEL_BG_MODES = Object.freeze(["global", "none", "image", "slideshow"]);
/** Every dock panel that can carry its own background ("sidebar" / "usage" are accepted aliases). */
export const BG_PANEL_IDS = Object.freeze(["chat", "threads", "charts", "models", "protocol", "bees", "plan", "board", "diffs", "terminal", "browser", "scheduled", "arcade", "sketch", "metrics"]);
export const BG_PANEL_ALIASES = Object.freeze({ sidebar: "threads", usage: "charts" });
/** v1.3.x Whole-zone background targets (the Global zone is bgMode / bgSlideshow). */
export const BG_ZONE_IDS = Object.freeze(["left_sidebar", "right_sidebar", "main_chat"]);
export const BG_ZONE_ALIASES = Object.freeze({ left: "left_sidebar", right: "right_sidebar", chat: "main_chat", main: "main_chat" });
export const SLIDE_EXTS = Object.freeze([".png", ".jpg", ".jpeg", ".webp", ".avif"]);
export const SLIDE_MIME = Object.freeze({ ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".avif": "image/avif" });
export const SLIDE_INTERVAL_RANGE = Object.freeze([5, 86_400]); // 5 s .. 24 h
export const SLIDE_TRANSITION_MS_RANGE = Object.freeze([0, 10_000]);
export const SLIDE_MAX_FILES = 5_000;
/** Recursive (includeSubfolders) scan bounds: folder depth below the picked folder, and total images. */
export const SLIDE_MAX_DEPTH = 5;
export const SLIDE_MAX_RECURSIVE = 2_000;
/** At most this many per-project / per-chat background entries are kept. */
export const SCOPED_BG_MAX = 500;
const SCOPE_ID_RE = /^[\w-]{1,80}$/;
export const SLIDE_MAX_BYTES = 40 * 1024 * 1024;
export const DEFAULT_SLIDESHOW = Object.freeze({ folder: "", intervalSec: 60, transition: "crossfade", transitionMs: 1200, order: "shuffle", paused: false, includeSubfolders: true, animation: "none", animationSec: 32 });
/** v1.3.10 image animation ids (same list as BG_ANIMATIONS in web/bg_slideshow.js) and the pan cycle clamp (seconds). */
export const BG_ANIMATION_IDS = Object.freeze(["none", "pan_zoom", "pan_lr", "pan_rl", "pan_tb", "pan_bt", "pan_diag_lr", "pan_diag_rl", "zoom_in", "zoom_out"]);
export const BG_ANIM_SEC_RANGE = Object.freeze([8, 120]);
/** A finite number clamped to 8..120 s (rounded); throws on anything that is not a number. */
export function clampAnimSec(v, label = "animationSec") {
  if (typeof v !== "number" || !Number.isFinite(v)) fail(`${label} must be a number of seconds`);
  return Math.min(BG_ANIM_SEC_RANGE[1], Math.max(BG_ANIM_SEC_RANGE[0], Math.round(v)));
}

const isObj = (v) => v != null && typeof v === "object" && !Array.isArray(v);
const intIn = (v, [lo, hi]) => Number.isInteger(v) && v >= lo && v <= hi;
const fail = (msg, status = 400) => { throw Object.assign(new Error(msg), { status }); };

/** Canonical panel id ("sidebar" -> "threads", "usage" -> "charts") or null. */
export function bgPanelId(id) {
  const k = String(id ?? "").trim();
  const c = BG_PANEL_ALIASES[k] || k;
  return BG_PANEL_IDS.includes(c) ? c : null;
}

/** Canonical zone id ("left" -> "left_sidebar", "chat" -> "main_chat") or null. */
export function bgZoneId(id) {
  const k = String(id ?? "").trim();
  const c = Object.hasOwn(BG_ZONE_ALIASES, k) ? BG_ZONE_ALIASES[k] : k;
  return BG_ZONE_IDS.includes(c) ? c : null;
}

/** Shape-check a folder path string (absolute, no NUL, bounded). Returns the trimmed path or throws. */
export function checkFolderString(folder) {
  if (typeof folder !== "string") fail("folder must be a path string");
  const f = folder.trim();
  if (!f) fail("folder must not be empty");
  if (f.length > 1024 || f.includes("\0")) fail("folder path is not valid");
  if (!path.isAbsolute(f)) fail("folder must be an absolute path");
  return f;
}

/** The canonical (realpath) form of an existing folder. Throws 400 when it is missing or not a directory. */
export function canonicalFolder(folder) {
  const f = checkFolderString(folder);
  let real;
  try { real = fs.realpathSync.native(f); } catch { fail("folder not found"); }
  let st; try { st = fs.statSync(real); } catch { fail("folder not found"); }
  if (!st.isDirectory()) fail("folder is not a directory");
  return real;
}

const hasSlideExt = (name) => SLIDE_EXTS.includes(path.extname(name).toLowerCase());

/** Is `name` one plain file name with an allowed image extension? */
export function isSafeImageName(name) {
  if (typeof name !== "string" || !name || name.length > 255) return false;
  if (/[\\/:\0]/.test(name) || name === "." || name === ".." || name.includes("..")) return false;
  if (name !== path.basename(name)) return false;
  return hasSlideExt(name);
}

/** Is `rel` a safe relative image path: 1..SLIDE_MAX_DEPTH+1 plain names joined by "/", the last an image? */
export function isSafeImageRelPath(rel) {
  if (typeof rel !== "string" || !rel || rel.length > 1024) return false;
  const parts = rel.split("/");
  if (parts.length > SLIDE_MAX_DEPTH + 1) return false;
  const dirOk = (n) => n && n.length <= 255 && !/[\\:\0]/.test(n) && n !== "." && n !== ".." && !n.includes("..") && n === path.basename(n);
  return parts.slice(0, -1).every(dirOk) && isSafeImageName(parts[parts.length - 1]);
}
const natural = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
/** Is the canonical `file` inside the canonical folder `root` (not the folder itself, no "..")? */
const inside = (root, file) => { const r = path.relative(root, file); return Boolean(r) && !r.startsWith("..") && !path.isAbsolute(r); };

/**
 * Image files (allowed extensions only, natural order) of a folder. Direct children only, or with
 * `includeSubfolders` every subfolder too (bounded: depth SLIDE_MAX_DEPTH, SLIDE_MAX_RECURSIVE images; symlinked /
 * junction folders are never followed and every folder's canonical path must stay inside the picked one).
 * Nested images are returned as "Sub/Dir/name.png" (always "/").
 */
export function listSlideFolder(folder, { max = SLIDE_MAX_FILES, includeSubfolders = false, maxDepth = SLIDE_MAX_DEPTH } = {}) {
  const real = canonicalFolder(folder);
  let ents;
  try { ents = fs.readdirSync(real, { withFileTypes: true }); } catch { fail("folder cannot be read"); }
  if (!includeSubfolders) {
    const names = ents.filter((d) => d.isFile() && isSafeImageName(d.name)).map((d) => d.name).sort(natural);
    return { folder: real, images: names.slice(0, max), total: names.length };
  }
  const cap = Math.min(max, SLIDE_MAX_RECURSIVE);
  const out = []; let truncated = false;
  const walk = (dir, rel, depth, list) => {
    const files = []; const dirs = [];
    for (const d of list) {
      if (d.isSymbolicLink()) continue; // never follow links (files or folders) while scanning
      if (d.isFile() && isSafeImageName(d.name)) files.push(d.name);
      else if (d.isDirectory() && depth < maxDepth && isSafeImageRelPath(`${rel}${d.name}/x.png`)) dirs.push(d.name);
    }
    for (const n of files.sort(natural)) { if (out.length >= cap) { truncated = true; return; } out.push(rel + n); }
    for (const n of dirs.sort(natural)) {
      if (out.length >= cap) { truncated = true; return; }
      const sub = path.join(dir, n);
      let canon; try { canon = fs.realpathSync.native(sub); } catch { continue; }
      if (!inside(real, canon)) continue; // a junction / mount that escapes the picked folder
      let kids; try { kids = fs.readdirSync(sub, { withFileTypes: true }); } catch { continue; }
      walk(sub, `${rel}${n}/`, depth + 1, kids);
    }
  };
  walk(real, "", 0, ents);
  return { folder: real, images: out, total: out.length, truncated };
}

/**
 * Resolve one image inside a folder for streaming. Throws 400 / 403 / 404 on anything unsafe or missing.
 * Returns { file, mime, size }.
 */
export function resolveSlideFile(folder, name) {
  const real = canonicalFolder(folder);
  if (!isSafeImageRelPath(name)) fail("not an allowed image file name", 403);
  const parts = name.split("/");
  const joined = path.join(real, ...parts);
  let file;
  try { file = fs.realpathSync.native(joined); } catch { fail("image not found", 404); }
  // the canonical file must be exactly <canonical folder>/<name> (a symlink / junction anywhere on the way is refused)
  const same = (a, b) => (process.platform === "win32" || process.platform === "darwin" ? a.toLowerCase() === b.toLowerCase() : a === b);
  if (!inside(real, file) || !same(file, joined)) fail("image is outside the folder", 403);
  if (!hasSlideExt(file)) fail("not an allowed image file", 403);
  let st; try { st = fs.statSync(file); } catch { fail("image not found", 404); }
  if (!st.isFile()) fail("image not found", 404);
  if (st.size > SLIDE_MAX_BYTES) fail("image is too large", 413);
  return { file, mime: SLIDE_MIME[path.extname(file).toLowerCase()], size: st.size };
}

/** Same folder? (case-insensitive on Windows, separators normalised) */
export function sameFolder(a, b) {
  if (!a || !b) return false;
  const n = (p) => path.resolve(String(p)).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? n(a).toLowerCase() === n(b).toLowerCase() : n(a) === n(b);
}

/** Folders the user picked (global + every zone / project / chat slideshow). Only these are listed / streamed. */
export function allowedSlideFolders(settings = {}) {
  const out = [];
  const g = settings.bgSlideshow?.folder; if (g) out.push(g);
  for (const k of ["zoneBackgrounds", "projectBackgrounds", "threadBackgrounds"]) {
    for (const v of Object.values(isObj(settings[k]) ? settings[k] : {})) if (v?.folder) out.push(v.folder);
  }
  return out;
}

// ------------------------------------------------------------------ settings validation

/** Validate + merge a bgSlideshow patch. `checkFolder(folder)` (default: must exist) runs for a non-empty folder. */
export function normalizeSlideshow(patch, cur = DEFAULT_SLIDESHOW, { checkFolder = canonicalFolder } = {}) {
  if (!isObj(patch)) fail("bgSlideshow must be an object");
  const out = { ...DEFAULT_SLIDESHOW, ...(isObj(cur) ? cur : {}) };
  if ("folder" in patch) {
    if (patch.folder === "" || patch.folder === null) out.folder = "";
    else { checkFolderString(patch.folder); checkFolder(patch.folder.trim()); out.folder = patch.folder.trim(); }
  }
  if ("intervalSec" in patch) { if (!intIn(patch.intervalSec, SLIDE_INTERVAL_RANGE)) fail(`bgSlideshow.intervalSec must be an integer from ${SLIDE_INTERVAL_RANGE[0]} to ${SLIDE_INTERVAL_RANGE[1]}`); out.intervalSec = patch.intervalSec; }
  if ("transition" in patch) { if (!BG_TRANSITIONS.includes(patch.transition)) fail(`bgSlideshow.transition must be one of ${BG_TRANSITIONS.join(", ")}`); out.transition = patch.transition; }
  if ("transitionMs" in patch) { if (!intIn(patch.transitionMs, SLIDE_TRANSITION_MS_RANGE)) fail(`bgSlideshow.transitionMs must be an integer from 0 to ${SLIDE_TRANSITION_MS_RANGE[1]}`); out.transitionMs = patch.transitionMs; }
  if ("order" in patch) { if (!BG_ORDERS.includes(patch.order)) fail(`bgSlideshow.order must be one of ${BG_ORDERS.join(", ")}`); out.order = patch.order; }
  if ("paused" in patch) { if (typeof patch.paused !== "boolean") fail("bgSlideshow.paused must be true or false"); out.paused = patch.paused; }
  if ("includeSubfolders" in patch) { if (typeof patch.includeSubfolders !== "boolean") fail("bgSlideshow.includeSubfolders must be true or false"); out.includeSubfolders = patch.includeSubfolders; }
  if ("animation" in patch) { if (!BG_ANIMATION_IDS.includes(patch.animation)) fail(`bgSlideshow.animation must be one of ${BG_ANIMATION_IDS.join(", ")}`); out.animation = patch.animation; }
  if ("animationSec" in patch) out.animationSec = clampAnimSec(patch.animationSec, "bgSlideshow.animationSec");
  for (const k of Object.keys(out)) if (!(k in DEFAULT_SLIDESHOW)) delete out[k];
  return out;
}

/** Validate one panel override. Returns the clean entry, or null for mode "global" (= no override). */
export function normalizePanelBackground(v, cur = null, { checkFolder = canonicalFolder } = {}) {
  if (v === null) return null;
  if (!isObj(v)) fail("a panel background must be an object");
  const base = isObj(cur) ? cur : {};
  const mode = "mode" in v ? v.mode : base.mode || "global";
  if (!PANEL_BG_MODES.includes(mode)) fail(`panel background mode must be one of ${PANEL_BG_MODES.join(", ")}`);
  if (mode === "global") return null;
  const out = { mode };
  // imagePath / imageVersion are set by the upload endpoint only (kept from the current entry)
  if (base.imagePath && IMAGE_PATH_RE.test(base.imagePath)) { out.imagePath = base.imagePath; if (Number.isFinite(base.imageVersion)) out.imageVersion = base.imageVersion; }
  const folder = "folder" in v ? v.folder : base.folder;
  if (folder) { checkFolderString(folder); if ("folder" in v) checkFolder(folder.trim()); out.folder = folder.trim(); }
  const pick = (k, ok, msg) => { const x = k in v ? v[k] : base[k]; if (x === undefined || x === null) return; if (!ok(x)) fail(msg); out[k] = x; };
  pick("intervalSec", (x) => intIn(x, SLIDE_INTERVAL_RANGE), `panel intervalSec must be an integer from ${SLIDE_INTERVAL_RANGE[0]} to ${SLIDE_INTERVAL_RANGE[1]}`);
  pick("transition", (x) => BG_TRANSITIONS.includes(x), `panel transition must be one of ${BG_TRANSITIONS.join(", ")}`);
  pick("opacity", (x) => intIn(x, [5, 100]), "panel opacity must be an integer from 5 to 100");
  pick("blur", (x) => intIn(x, [0, 24]), "panel blur must be an integer from 0 to 24");
  pick("includeSubfolders", (x) => typeof x === "boolean", "includeSubfolders must be true or false");
  // v1.3.10 null / absent animation = follow the default (Pan & Zoom for sidebars, the global animation elsewhere)
  pick("animation", (x) => BG_ANIMATION_IDS.includes(x), `background animation must be one of ${BG_ANIMATION_IDS.join(", ")}`);
  { const x = "animationSec" in v ? v.animationSec : base.animationSec; if (x !== undefined && x !== null) out.animationSec = clampAnimSec(x); }
  if (mode === "image" && !out.imagePath) fail("set a panel image by uploading one first");
  if (mode === "slideshow" && !out.folder) fail("a panel slideshow needs a folder");
  return out;
}

/**
 * Merge a panelBackgrounds patch ({ [panelId]: entry | null }) onto `cur`. null / { mode: "global" } removes the
 * override (reset to the global background). Unknown panels throw.
 */
export function normalizePanelBackgrounds(patch, cur = {}, opts = {}) {
  if (!isObj(patch)) fail("panelBackgrounds must map panel ids to background settings");
  const out = { ...(isObj(cur) ? cur : {}) };
  for (const [rawId, v] of Object.entries(patch)) {
    const id = bgPanelId(rawId);
    if (!id) fail(`panelBackgrounds: unknown panel '${String(rawId).slice(0, 40)}'`);
    const next = normalizePanelBackground(v, out[id], opts);
    if (next) out[id] = next; else delete out[id];
  }
  return out;
}

/**
 * v1.3.x Merge a zoneBackgrounds patch ({ [zoneId]: entry | null }) onto `cur`. null / { mode: "global" } removes the
 * zone override (that zone follows the global background again). Unknown zones throw.
 */
export function normalizeZoneBackgrounds(patch, cur = {}, opts = {}) {
  if (!isObj(patch)) fail("zoneBackgrounds must map zone ids to background settings");
  const out = { ...(isObj(cur) ? cur : {}) };
  for (const [rawId, v] of Object.entries(patch)) {
    const id = bgZoneId(rawId);
    if (!id) fail(`zoneBackgrounds: unknown zone '${String(rawId).slice(0, 40)}' (use ${BG_ZONE_IDS.join(", ")})`);
    const next = normalizePanelBackground(v, out[id], opts);
    if (next) out[id] = next; else delete out[id];
  }
  return out;
}

/**
 * v1.2.30 Chat -> Project -> Global: merge a projectBackgrounds / threadBackgrounds patch ({ [id]: entry | null })
 * onto `cur`. Entries take the same fields as a panel override; null / { mode: "global" } removes the override (the
 * chat then follows its project, the Chat panel override, then the global background). Ids must look like app ids.
 */
export function normalizeScopedBackgrounds(patch, cur = {}, { label = "background", ...opts } = {}) {
  if (!isObj(patch)) fail(`${label} must map ids to background settings`);
  const out = { ...(isObj(cur) ? cur : {}) };
  for (const [id, v] of Object.entries(patch)) {
    if (!SCOPE_ID_RE.test(id) || id === "__proto__" || id === "constructor" || id === "prototype") fail(`${label}: '${String(id).slice(0, 40)}' is not a valid id`);
    const next = normalizePanelBackground(v, out[id], opts);
    if (next) out[id] = next; else delete out[id];
  }
  if (Object.keys(out).length > SCOPED_BG_MAX) fail(`${label}: at most ${SCOPED_BG_MAX} entries`);
  return out;
}

export function normalizeBgMode(v) {
  if (!BG_MODES.includes(v)) fail(`bgMode must be one of ${BG_MODES.join(", ")}`);
  return v;
}

/** Lenient load: a bad saved animation / animationSec is dropped (the entry itself is kept). */
const cleanAnim = (v) => {
  if (!isObj(v)) return v;
  const o = { ...v };
  if ("animation" in o && !BG_ANIMATION_IDS.includes(o.animation)) delete o.animation;
  if ("animationSec" in o && (typeof o.animationSec !== "number" || !Number.isFinite(o.animationSec))) delete o.animationSec;
  return o;
};
/** Lenient load (state file): bad fields fall back to defaults; folders are NOT checked on disk. */
export function migrateBackgrounds(settings = {}) {
  const lenient = { checkFolder: () => {} };
  const out = { bgMode: BG_MODES.includes(settings.bgMode) ? settings.bgMode : "none", bgSlideshow: { ...DEFAULT_SLIDESHOW }, panelBackgrounds: {}, zoneBackgrounds: {}, projectBackgrounds: {}, threadBackgrounds: {}, bgZonesMigrated: settings.bgZonesMigrated === true };
  if (isObj(settings.bgSlideshow)) for (const [k, v] of Object.entries(settings.bgSlideshow)) { try { out.bgSlideshow = normalizeSlideshow({ [k]: v }, out.bgSlideshow, lenient); } catch { /* keep default */ } }
  if (isObj(settings.panelBackgrounds)) for (const [k, v] of Object.entries(settings.panelBackgrounds)) {
    const id = bgPanelId(k); if (!id) continue;
    try { const c = cleanAnim(v); const e = normalizePanelBackground(c, c, lenient); if (e) out.panelBackgrounds[id] = e; } catch { /* drop it */ }
  }
  if (isObj(settings.zoneBackgrounds)) for (const [k, v] of Object.entries(settings.zoneBackgrounds)) {
    const id = bgZoneId(k); if (!id) continue;
    try { const c = cleanAnim(v); const e = normalizePanelBackground(c, c, lenient); if (e) out.zoneBackgrounds[id] = e; } catch { /* drop it */ }
  }
  for (const k of ["projectBackgrounds", "threadBackgrounds"]) if (isObj(settings[k])) for (const [id, v] of Object.entries(settings[k])) {
    if (!SCOPE_ID_RE.test(id) || Object.keys(out[k]).length >= SCOPED_BG_MAX) continue;
    try { const c = cleanAnim(v); const e = normalizePanelBackground(c, c, lenient); if (e) out[k][id] = e; } catch { /* drop it */ }
  }
  return out;
}

// ------------------------------------------------------------------ uploaded images (zone / project / chat; legacy panel)

const PANEL_EXTS = ["png", "jpg", "webp", "gif"];
/** Stored image names: "z-<zoneId>.<ext>" (zone), "p-<projectId>.<ext>" (project), "t-<threadId>.<ext>" (chat), legacy "<panel>.<ext>". */
const IMAGE_PATH_RE = /^(?:[a-z]+|[pt]-[\w-]{1,80}|z-(?:left_sidebar|right_sidebar|main_chat))\.(png|jpg|webp|gif)$/;
export const BG_SCOPES = Object.freeze(["zone", "project", "thread"]);
/** The stored-image key of a background target, or null: ("zone", "left") -> "z-left_sidebar", ("thread", id) -> "t-<id>", legacy ("panel", "usage") -> "charts". */
export function bgImageKey(scope = "panel", id) {
  if (scope === "panel" || scope == null) return bgPanelId(id);
  if (scope === "zone") { const z = bgZoneId(id); return z ? `z-${z}` : null; }
  if ((scope === "project" || scope === "thread") && SCOPE_ID_RE.test(String(id ?? ""))) return `${scope === "project" ? "p" : "t"}-${id}`;
  return null;
}
const imageKey = (k) => {
  if (typeof k !== "string") return null;
  if (/^z-/.test(k)) return BG_ZONE_IDS.includes(k.slice(2)) ? k : null;
  return /^(?:[a-z]+|[pt]-[\w-]{1,80})$/.test(k) && (bgPanelId(k) || /^[pt]-/.test(k)) ? (bgPanelId(k) || k) : null;
};
export const PANEL_MIME = Object.freeze({ png: "image/png", jpg: "image/jpeg", webp: "image/webp", gif: "image/gif" });
const panelDir = (dataDir) => path.join(dataDir, "panel_bg");

/** Store a validated upload ({ buf, ext } from validateBackgroundUpload) for one panel. Returns { imagePath, imageVersion }. */
export function savePanelImage(dataDir, panelId, { buf, ext }, now = Date.now()) {
  const id = imageKey(panelId); if (!id) fail("unknown panel");
  if (!PANEL_EXTS.includes(ext)) fail("unsupported image type", 415);
  const dir = panelDir(dataDir); fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, `${id}.${ext}`);
  const tmp = `${target}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmp, buf);
  try { fs.renameSync(tmp, target); } catch (e) { try { fs.unlinkSync(tmp); } catch { /* ignore */ } throw e; }
  for (const other of PANEL_EXTS) if (other !== ext) { try { fs.unlinkSync(path.join(dir, `${id}.${other}`)); } catch { /* absent */ } }
  return { imagePath: `${id}.${ext}`, imageVersion: now };
}

export function clearPanelImage(dataDir, panelId) {
  const id = imageKey(panelId); if (!id) return 0;
  let n = 0;
  for (const ext of PANEL_EXTS) { try { fs.unlinkSync(path.join(panelDir(dataDir), `${id}.${ext}`)); n++; } catch { /* absent */ } }
  return n;
}

/**
 * Copy one stored image to another key (never deletes or overwrites anything). Returns { imagePath } of the copy, the
 * existing target when it is already there, or null when the source image is missing.
 */
export function copyPanelImage(dataDir, fromKey, toKey) {
  const src = findPanelImage(dataDir, fromKey); const to = imageKey(toKey);
  if (!src || !to) return null;
  const existing = findPanelImage(dataDir, to);
  if (existing) return { imagePath: path.basename(existing.file) };
  const ext = path.extname(src.file).slice(1).toLowerCase();
  if (!PANEL_EXTS.includes(ext)) return null;
  const target = path.join(panelDir(dataDir), `${to}.${ext}`);
  fs.copyFileSync(src.file, target, fs.constants.COPYFILE_EXCL);
  return { imagePath: `${to}.${ext}` };
}

/**
 * v1.3.x one-time migration from per-card panel backgrounds to whole-zone backgrounds (pure; `copyImage(fromKey,
 * toKey)` -> { imagePath } | null does the file copy). Bees -> Right Sidebar and Chat -> Main Chat, only when that zone
 * has no background yet. Legacy panelBackgrounds stay stored (never deleted) but are no longer rendered.
 * Returns { zoneBackgrounds, bgZonesMigrated: true, moved: [[panel, zone]], changed }.
 */
export const ZONE_MIGRATIONS = Object.freeze([["bees", "right_sidebar"], ["chat", "main_chat"]]);
export function migrateZoneBackgrounds(settings = {}, { copyImage = () => null } = {}) {
  const zones = { ...(isObj(settings.zoneBackgrounds) ? settings.zoneBackgrounds : {}) };
  if (settings.bgZonesMigrated === true) return { zoneBackgrounds: zones, bgZonesMigrated: true, moved: [], changed: false };
  const legacy = isObj(settings.panelBackgrounds) ? settings.panelBackgrounds : {};
  const moved = [];
  for (const [panel, zone] of ZONE_MIGRATIONS) {
    const src = legacy[panel];
    if (!isObj(src) || !src.mode || src.mode === "global" || zones[zone]) continue;
    const entry = { ...src };
    if (src.mode === "image" || src.imagePath) {
      let copy = null;
      try { copy = src.imagePath ? copyImage(panel, `z-${zone}`) : null; } catch { copy = null; }
      if (copy?.imagePath && IMAGE_PATH_RE.test(copy.imagePath)) entry.imagePath = copy.imagePath;
      else { delete entry.imagePath; delete entry.imageVersion; if (src.mode === "image") continue; }
    }
    zones[zone] = entry; moved.push([panel, zone]);
  }
  return { zoneBackgrounds: zones, bgZonesMigrated: true, moved, changed: true };
}

export function findPanelImage(dataDir, panelId) {
  const id = imageKey(panelId); if (!id) return null;
  for (const ext of PANEL_EXTS) {
    const file = path.join(panelDir(dataDir), `${id}.${ext}`);
    try { if (fs.statSync(file).isFile()) return { file, mime: PANEL_MIME[ext] }; } catch { /* next */ }
  }
  return null;
}
