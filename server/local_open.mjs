// v1.2.2 smart chat links: validation + OS launch commands for "open in browser / Explorer / default app" and the
// local image preview / text copy endpoints. Pure helpers (no HTTP) so every rule is unit-tested.
//
// Safety rules:
//  - Web links: http(s) only, parsed with `new URL()`; never `file:`, `javascript:`, `cmd:` or any other scheme.
//  - Every launch is an argv array (execFile, no shell): rundll32.exe / explorer.exe / open / xdg-open. cmd.exe is
//    never involved, so nothing in a link can be interpreted as a shell command.
//  - "Open in default app" refuses executables and scripts (BLOCKED_EXTENSIONS) with 403: a link in chat can never
//    run a program.
//  - UNC / network paths (\\server\share, //server/share) are refused: opening them could leak Windows credentials.
//  - Paths may not contain NUL, quotes, wildcards or an NTFS alternate-data-stream colon.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import dns from "node:dns";
import { fileURLToPath } from "node:url";

// v1.2.18: .bmp and .svg too (chat image links open in the full-window viewer; SVG is served with a sandbox CSP)
export const IMAGE_TYPES = Object.freeze({ ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".bmp": "image/bmp", ".svg": "image/svg+xml" });
export const PREVIEW_MAX_BYTES = 20 * 1024 * 1024;
export const CONTENT_MAX_BYTES = 256 * 1024;
/** Extensions "Open in default app" refuses (403). Windows trailing dots / spaces are stripped before the check. */
export const BLOCKED_EXTENSIONS = Object.freeze([
  ".exe", ".bat", ".cmd", ".com", ".msi", ".ps1", ".vbs", ".vbe", ".js", ".jse", ".wsf", ".scr", ".pif", ".hta", ".reg", ".lnk",
  ".msp", ".mst", ".cpl", ".msc", ".jar", ".psm1", ".psd1", ".ps1xml", ".wsh", ".ws", ".scf", ".url", ".application",
  ".appref-ms", ".settingcontent-ms", ".gadget", ".inf", ".chm", ".dll", ".sys", ".vb", ".appx", ".msix", ".appxbundle", ".msixbundle",
  ".py", ".pyw", ".pyz", ".sh", ".wsc", ".sct", ".xll", ".library-ms", ".search-ms", ".diagcab", ".theme", ".themepack", ".website",
  ".xlsm", ".docm", ".pptm", ".iso", ".img", ".vhd", ".vhdx", ".appinstaller", ".jnlp", ".ps2", ".psc1", ".msh", ".command", ".app", ".pkg", ".desktop", ".appimage",
]);

const httpError = (status, message) => Object.assign(new Error(message), { status });

/** http(s) URL or throws 400. Returns the normalized href. */
export function validateWebUrl(raw) {
  if (typeof raw !== "string" || !raw.trim() || raw.length > 4096) throw httpError(400, "url must be an http(s) link");
  const s = raw.trim();
  if (!/^https?:\/\//i.test(s)) throw httpError(400, "only http:// and https:// links can be opened");
  let u;
  try { u = new URL(s); } catch { throw httpError(400, "invalid url"); }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw httpError(400, "only http:// and https:// links can be opened");
  if (!u.hostname) throw httpError(400, "url needs a host");
  const href = u.href;
  if (/[\s"<>^`|\\]/.test(href)) throw httpError(400, "invalid characters in url");
  return href;
}

/** Lower-case extension with Windows trailing dots / spaces removed ("evil.exe. " -> ".exe"). */
export function effectiveExtension(p) {
  return path.extname(String(p || "").replace(/[. ]+$/, "")).toLowerCase();
}
export const isBlockedExtension = (p) => BLOCKED_EXTENSIONS.includes(effectiveExtension(p));
/** True when either the link path itself or its realpathSync target has a blocked extension (catches symlinks). */
export function isBlockedTarget(abs) {
  if (isBlockedExtension(abs)) return true;
  const real = realOrNull(abs);
  return Boolean(real && isBlockedExtension(real));
}
export const imageTypeFor = (p) => IMAGE_TYPES[effectiveExtension(p)] || null;

/**
 * Resolve a link target from chat to an absolute local path. Accepts absolute paths, file:/// URLs, paths relative to
 * `baseDir` (the project folder) and `/api/attachments/<file>` (mapped into `attachmentsDir`). Throws 400 for anything
 * unsafe. Does not check existence (see statTarget).
 */
export function resolveLocalPath(raw, { baseDir = null, attachmentsDir = null, platform = process.platform } = {}) {
  if (typeof raw !== "string" || !raw.trim() || raw.length > 2048) throw httpError(400, "path required");
  let s = raw.trim();
  if (/[\0\r\n]/.test(s)) throw httpError(400, "invalid path");
  const att = /^\/api\/attachments\/([\w-]+\.(?:png|jpe?g|gif|webp))$/i.exec(s);
  if (att) {
    if (!attachmentsDir) throw httpError(400, "attachments unavailable");
    return path.join(attachmentsDir, att[1]);
  }
  if (/^file:/i.test(s)) {
    if (!/^file:\/\/\//i.test(s) && !/^file:\/\/localhost\//i.test(s)) throw httpError(400, "network file links are not allowed");
    try { s = fileURLToPath(s.replace(/^file:\/\/localhost\//i, "file:///")); } catch { throw httpError(400, "invalid file link"); }
  } else if (/^[a-z][a-z0-9+.-]+:/i.test(s) && !/^[a-z]:[\\/]/i.test(s)) {
    throw httpError(400, "unsupported link scheme");
  }
  if (/^[\\/]{2}/.test(s)) throw httpError(400, "network (UNC) paths are not allowed");
  if (/["*?<>|]/.test(s)) throw httpError(400, "invalid characters in path");
  const win = platform === "win32" || /^[a-z]:[\\/]/i.test(s);
  if (win && s.indexOf(":", /^[a-z]:/i.test(s) ? 2 : 0) !== -1) throw httpError(400, "invalid path (alternate data streams are not allowed)");
  const isAbs = /^[a-z]:[\\/]/i.test(s) || (!win && s.startsWith("/"));
  let abs;
  if (isAbs) abs = path.resolve(s);
  else {
    if (!baseDir) throw httpError(400, "relative paths need an active project");
    abs = path.resolve(baseDir, s);
  }
  if (/^[\\/]{2}/.test(abs)) throw httpError(400, "network (UNC) paths are not allowed");
  return abs;
}

/**
 * v1.3.35: true for a UNC / network / device path (\\server\share, //server/share, \\?\UNC\..., \\.\...). Touching one
 * makes Windows open an SMB connection (possible credential leak), so local-path routes refuse them outright.
 */
export function isUncPath(p) {
  return typeof p === "string" && /^[\\/]{2}/.test(p.trim());
}

/**
 * v2.11.0 (MED-06): does `target` really lie below `root`, with no link (symlink, junction) on the way? It may not exist
 * yet; then every folder that does exist is checked. `root` itself may be reached through a link: that is the user's choice.
 */
export function insideWithoutLinks(root, target) {
  const base = path.resolve(root); const rel = path.relative(base, path.resolve(target));
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return false;
  let real; try { real = fs.realpathSync.native(base); } catch (e) { return e?.code === "ENOENT"; } // nothing there yet
  let at = base; let want = real;
  for (const part of rel.split(path.sep)) {
    at = path.join(at, part); want = path.join(want, part);
    let st; try { st = fs.lstatSync(at); } catch (e) { return e?.code === "ENOENT"; }
    if (st.isSymbolicLink()) return false;
    try { if (path.relative(want, fs.realpathSync.native(at)) !== "") return false; } catch { return false; } // any other kind of redirect
  }
  return true;
}

/** { isFile, isDir, size } or throws 404. */
export function statTarget(abs, { statImpl = fs.statSync } = {}) {
  let st;
  try { st = statImpl(abs); } catch { throw httpError(404, "file or folder not found"); }
  return { isFile: st.isFile(), isDir: st.isDirectory(), size: st.size };
}

/** v2.3 Side Panel audio / video player: the only media types /api/file/media streams (extension -> MIME). */
export const MEDIA_TYPES = Object.freeze({
  ".mp4": "video/mp4", ".m4v": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime", ".ogv": "video/ogg", ".mkv": "video/x-matroska",
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg", ".oga": "audio/ogg", ".m4a": "audio/mp4", ".flac": "audio/flac", ".aac": "audio/aac", ".opus": "audio/ogg", ".weba": "audio/webm",
});
export const mediaTypeFor = (p) => MEDIA_TYPES[effectiveExtension(p)] || null;
/** Parse a single "bytes=a-b" / "bytes=a-" / "bytes=-n" Range header against `size`: { start, end }, "unsatisfiable", or null (whole file). */
export function parseByteRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header || "").trim());
  if (!m || (!m[1] && !m[2])) return null;
  let start; let end;
  if (m[1]) { start = Number(m[1]); end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1; }
  else { start = Math.max(0, size - Number(m[2])); end = size - 1; }
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start <= end && start < size ? { start, end } : "unsatisfiable";
}

/** Magic-byte check: the bytes really are the image type the extension claims. */
export function sniffImage(buf, ext) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
  const e = String(ext || "").toLowerCase();
  if (e === ".png") return b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (e === ".jpg" || e === ".jpeg") return b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  if (e === ".gif") return b.length >= 6 && /^GIF8[79]a$/.test(b.subarray(0, 6).toString("latin1"));
  if (e === ".webp") return b.length >= 12 && b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP";
  if (e === ".bmp") return b.length >= 2 && b[0] === 0x42 && b[1] === 0x4d; // "BM"
  if (e === ".svg") return /^(?:\ufeff|\xef\xbb\xbf)?\s*<(?:\?xml|svg|!--|!DOCTYPE svg)/i.test(b.toString("latin1"));
  return false;
}

/**
 * OS launch command for an action. Always { file, args, verbatim } for execFile (never a shell).
 * kind: "external" (url) | "explorer" (path + isDir) | "default" (path).
 */
export function openCommand(kind, target, { isDir = false, platform = process.platform } = {}) {
  const t = String(target);
  if (/["\0\r\n]/.test(t)) throw httpError(400, "invalid target");
  if (platform === "win32") {
    if (kind === "external") return { file: "rundll32.exe", args: ["url.dll,FileProtocolHandler", t], verbatim: true };
    if (kind === "explorer") return isDir ? { file: "explorer.exe", args: [`"${t}"`], verbatim: true } : { file: "explorer.exe", args: [`/select,"${t}"`], verbatim: true };
    if (kind === "default") return { file: "rundll32.exe", args: ["shell32.dll,ShellExec_RunDLL", `"${t}"`], verbatim: true };
  } else if (platform === "darwin") {
    if (kind === "external") return { file: "open", args: [t], verbatim: false };
    if (kind === "explorer") return { file: "open", args: isDir ? [t] : ["-R", t], verbatim: false };
    if (kind === "default") return { file: "open", args: [t], verbatim: false };
  } else {
    if (kind === "external") return { file: "xdg-open", args: [t], verbatim: false };
    if (kind === "explorer") return { file: "xdg-open", args: [isDir ? t : path.dirname(t)], verbatim: false };
    if (kind === "default") return { file: "xdg-open", args: [t], verbatim: false };
  }
  throw httpError(400, "unknown open action");
}

/** True when the first 8 KB contain a NUL byte (binary file). */
export const looksBinary = (buf) => (Buffer.isBuffer(buf) ? buf : Buffer.from(buf || [])).subarray(0, 8192).includes(0);

// ---------------------------------------------------------------- v1.2.7 inline visualizations (GET /api/file/viz)
// Codex writes interactive charts as small HTML files and references them from its reply. Hivemind shows them inline in
// a sandboxed iframe (sandbox="allow-scripts": opaque origin, no same-origin access, no forms / popups / top
// navigation). The endpoint only ever serves .html / .htm files <= 512 KB whose REAL path (symlinks resolved) is inside
// an allowed folder, with a CSP that permits inline script / style / data: images and nothing else: zero network
// fetches, so a chart can never phone home or exfiltrate anything.

export const VIZ_MAX_BYTES = 512 * 1024;
export const VIZ_EXTENSIONS = Object.freeze([".html", ".htm"]);
// `sandbox allow-scripts`: even when a /api/file/viz URL is opened top-level (outside the iframe) the document stays an
// opaque origin with scripts sandboxed - no same-origin API access, forms, popups or navigation escape.
export const VIZ_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; sandbox allow-scripts";

// v1.3.0 hardened app shell CSP: no inline scripts, no external images, no plugins/objects, no base-uri hijacking.
export const SHELL_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' blob:; connect-src 'self' ws://127.0.0.1:* ws://localhost:* wss: https://api.openai.com; frame-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'";

/** Folders a visualization may live in: <home>/.codex/visualizations, <home>/.gemini/antigravity/brain + project folders. */
export function vizRoots({ homeDir, projectPaths = [] } = {}) {
  const out = [];
  if (homeDir) out.push(path.join(homeDir, ".codex", "visualizations"), path.join(homeDir, ".gemini", "antigravity", "brain"));
  for (const p of projectPaths) {
    if (typeof p !== "string" || !p.trim()) continue;
    const t = p.trim();
    if (!path.isAbsolute(t) || /^[\\/]{2}/.test(t) || isBroadRoot(t, homeDir)) continue;
    out.push(t);
  }
  return out;
}

/** True for a filesystem / drive root (C:\, /) or the user's home folder: never a visualization root (too broad). */
export function isBroadRoot(p, homeDir = os.homedir()) {
  const norm = (x) => { const r = path.resolve(String(x)).replace(/[\\/]+$/, ""); return /^[a-z]:/i.test(r) ? r.toLowerCase() : r; };
  const r = norm(p);
  if (r === norm(path.parse(path.resolve(String(p))).root)) return true; // "/", "C:\\", "D:/"
  return [homeDir, os.homedir()].some((h) => typeof h === "string" && h.trim() !== "" && norm(h) === r);
}

const realOrNull = (p) => { try { return fs.realpathSync.native(p); } catch { try { return fs.realpathSync(p); } catch { return null; } } };
const inside = (child, root, platform) => {
  const norm = (x) => { const r = path.resolve(x).replace(/[\\/]+$/, ""); return platform === "win32" ? r.toLowerCase() : r; };
  const c = norm(child); const r = norm(root);
  return c === r || c.startsWith(r + path.sep) || (platform === "win32" && c.startsWith(`${r}/`));
};

// v2.8.1 worktree previews: bees and Studio departments work in <dataDir>/worktrees/<project>/<job>, and their links open
// read-only in the Side Panel. Stricter than a project folder, because this is the one opening into Hivemind's own data
// folder: git internals, credential folders and secret files stay blocked by name (templates like .env.example are fine).
const WORKTREE_BLOCKED_FOLDERS = new Set([".git", ".ssh", ".aws", ".gnupg", ".kube", ".azure", ".docker", ".gemini"]);
const SECRET_FILE_RE = /^(?:\.envrc|.*\.env(?:\..+)?|.+\.(?:pem|key|p12|pfx|ppk|jks|keystore|kdbx)|id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?|\.(?:npmrc|netrc|pypirc|pgpass|htpasswd|git-credentials)|_netrc|\.?credentials(?:\.(?:json|ya?ml|toml|ini|xml|txt))?|\.?secrets?\.(?:json|ya?ml|toml|ini|txt)|client_secret.*\.json|service[-_]?account.*\.json|auth\.json)$/;
const ENV_TEMPLATE_RE = /^.*\.env\.(?:example|sample|template)$/;
/** True when any part of a path relative to worktrees/ is a git folder / file, a credential folder or a secret file. */
const isBlockedWorktreePath = (rel) => rel.split(/[\\/]+/).some((seg) => {
  const s = seg.replace(/[. ]+$/, "").toLowerCase(); // Windows ignores trailing dots / spaces
  return WORKTREE_BLOCKED_FOLDERS.has(s) || (SECRET_FILE_RE.test(s) && !ENV_TEMPLATE_RE.test(s));
});
/** Is `abs` (as written, links not resolved) inside worktreesDir? */
function inWorktrees(abs, worktreesDir, platform) {
  if (!worktreesDir) return false;
  const real = realOrNull(worktreesDir);
  return inside(abs, worktreesDir, platform) || Boolean(real && inside(abs, real, platform));
}
/** Real path of worktreesDir, or 403 when it is missing or is itself a link / junction: it must be a real folder inside dataDir. */
function realWorktreesDir(worktreesDir, platform) {
  const wtLex = path.resolve(worktreesDir);
  const real = realOrNull(wtLex); const parent = realOrNull(path.dirname(wtLex));
  let isLink = true;
  try { isLink = fs.lstatSync(wtLex).isSymbolicLink(); } catch { /* missing or unreadable: refuse */ }
  if (isLink || !real || !parent || !inside(real, parent, platform) || inside(parent, real, platform)) throw httpError(403, "the worktrees folder is missing or redirected");
  return real;
}
/**
 * Real path of a readable file inside worktreesDir. Throws 403 when it (or a link in it) leaves the folder, is a secret, is
 * not a regular file, or has a second hard link: that can be hivemind.db under a harmless name, and realpath cannot tell.
 */
function containedWorktreeFile(abs, worktreesDir, platform) {
  const root = realWorktreesDir(worktreesDir, platform);
  const sensitiveCheck = (p) => isBlockedWorktreePath(path.relative(inside(p, root, platform) ? root : worktreesDir, p));
  const real = assertContainedReadableFile(abs, { allowedRoots: [worktreesDir], sensitiveCheck, platform });
  let st;
  try { st = fs.statSync(real); } catch { throw httpError(404, "file or folder not found"); }
  if (!st.isFile() || st.nlink > 1) throw httpError(403, "only regular files without hard links can be read from a worktree");
  return real;
}

/**
 * Validate a visualization path. Returns the real absolute file path, or throws { status }: 400 bad path, 403 outside
 * every allowed folder (also when a symlink / junction points outside), 404 missing, 413 too large, 415 not .html/.htm.
 */
export function resolveVizFile(raw, { roots = [], worktreesDir = null, maxBytes = VIZ_MAX_BYTES, platform = process.platform } = {}) {
  if (typeof raw !== "string" || !raw.trim() || raw.length > 1024) throw httpError(400, "path required");
  const s = raw.trim();
  if (/[\0-\x1f"*?<>|]/.test(s)) throw httpError(400, "invalid path");
  if (/^[\\/]{2}/.test(s)) throw httpError(400, "network (UNC) paths are not allowed");
  const isAbs = /^[a-z]:[\\/]/i.test(s) || s.startsWith("/");
  if (!isAbs) throw httpError(400, "visualization path must be absolute");
  const drive = /^[a-z]:/i.test(s);
  if ((platform === "win32" || drive) && s.indexOf(":", drive ? 2 : 0) !== -1) throw httpError(400, "invalid path (alternate data streams are not allowed)");
  if (s.split(/[\\/]/).includes("..")) throw httpError(403, "path traversal is not allowed");
  if (!VIZ_EXTENSIONS.includes(effectiveExtension(s))) throw httpError(415, "only .html / .htm visualizations can be shown");
  const abs = path.resolve(s);
  const okRoots = roots.map((r) => ({ lexical: path.resolve(r), real: realOrNull(r) })).filter((r) => r.real);
  const inWt = inWorktrees(abs, worktreesDir, platform); // v2.8.1
  if (!inWt && !okRoots.some((r) => inside(abs, r.lexical, platform) || inside(abs, r.real, platform))) throw httpError(403, "outside the allowed visualization folders");
  const real = inWt ? containedWorktreeFile(abs, worktreesDir, platform) : realOrNull(abs);
  if (!real) throw httpError(404, "visualization file not found");
  if (!inWt && !okRoots.some((r) => inside(real, r.real, platform))) throw httpError(403, "visualization resolves outside the allowed folders (symlink)");
  if (!VIZ_EXTENSIONS.includes(effectiveExtension(real))) throw httpError(415, "only .html / .htm visualizations can be shown");
  let st;
  try { st = fs.statSync(real); } catch { throw httpError(404, "visualization file not found"); }
  if (!st.isFile()) throw httpError(404, "visualization file not found");
  if (st.size > maxBytes) throw httpError(413, `visualization is larger than ${Math.round(maxBytes / 1024)} KB`);
  return real;
}

/**
 * v1.3.0 file-read containment for /api/file/content and /api/file/preview.
 * Verifies realpathSync containment inside active/known project folders OR attachmentsDir,
 * and rejects any path flagged by sensitiveCheck (wrapping sensitiveFolderReason).
 * v2.8.1: files inside worktreesDir (<dataDir>/worktrees) are readable too, under the stricter containedWorktreeFile() rules.
 * Returns the canonical real path on disk, or throws { status: 403 | 404 }.
 */
export function assertContainedReadableFile(abs, { allowedRoots = [], attachmentsDir = null, worktreesDir = null, sensitiveCheck = null, platform = process.platform } = {}) {
  const resolvedAbs = path.resolve(String(abs || ""));
  const attLex = attachmentsDir ? path.resolve(attachmentsDir) : null;
  const attReal = attLex ? realOrNull(attLex) : null;
  if (attLex && (inside(resolvedAbs, attLex, platform) || (attReal && inside(resolvedAbs, attReal, platform)))) {
    const real = realOrNull(resolvedAbs);
    if (!real) throw httpError(404, "file or folder not found");
    if (!attReal || !inside(real, attReal, platform)) throw httpError(403, "path resolves outside attachments folder");
    return real;
  }
  if (inWorktrees(resolvedAbs, worktreesDir, platform)) return containedWorktreeFile(resolvedAbs, worktreesDir, platform);
  const okRoots = (Array.isArray(allowedRoots) ? allowedRoots : [])
    .filter((r) => typeof r === "string" && r.trim())
    .map((r) => ({ lexical: path.resolve(r), real: realOrNull(r) }))
    .filter((r) => r.real);
  if (!okRoots.some((r) => inside(resolvedAbs, r.lexical, platform) || inside(resolvedAbs, r.real, platform))) {
    throw httpError(403, "path is outside allowed project folders");
  }
  if (typeof sensitiveCheck === "function") {
    if (sensitiveCheck(resolvedAbs) || sensitiveCheck(path.dirname(resolvedAbs))) {
      throw httpError(403, "access to sensitive path is forbidden");
    }
  }
  const real = realOrNull(resolvedAbs);
  if (!real) {
    // Check nearest existing ancestor so a symlinked directory escaping the project still returns 403.
    let d = path.dirname(resolvedAbs);
    for (;;) {
      const dr = realOrNull(d);
      if (dr) {
        if (!okRoots.some((r) => inside(dr, r.real, platform))) throw httpError(403, "path resolves outside allowed project folders");
        if (typeof sensitiveCheck === "function" && sensitiveCheck(dr)) throw httpError(403, "access to sensitive path is forbidden");
        break;
      }
      const up = path.dirname(d);
      if (up === d) break;
      d = up;
    }
    throw httpError(404, "file or folder not found");
  }
  if (!okRoots.some((r) => inside(real, r.real, platform))) {
    throw httpError(403, "path resolves outside allowed project folders");
  }
  if (typeof sensitiveCheck === "function") {
    if (sensitiveCheck(real) || sensitiveCheck(path.dirname(real))) {
      throw httpError(403, "access to sensitive path is forbidden");
    }
  }
  return real;
}

// ---------------------------------------------------------------- v1.3.0 safe favicon proxy (SSRF-hardened)
export const FAVICON_MAX_BYTES = 64 * 1024;
const FAVICON_MAX_REDIRECTS = 5;
const FAVICON_ALLOWED_MIMES = new Set([
  "image/png", "image/jpeg", "image/jpg", "image/gif", "image/webp",
  "image/x-icon", "image/vnd.microsoft.icon", "image/bmp", "image/avif",
]);

/** True when an IPv4 or IPv6 literal is loopback, private, link-local, metadata, multicast or unspecified. */
export function isPrivateOrLoopbackIp(ip) {
  let s = String(ip || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  const zone = s.indexOf("%");
  if (zone >= 0) s = s.slice(0, zone);
  if (!s) return true;
  if (s.startsWith("::ffff:")) s = s.slice(7);
  const v = net.isIP(s);
  if (v === 4) {
    const o = s.split(".").map(Number);
    if (o[0] === 0 || o[0] === 10 || o[0] === 127) return true;
    if (o[0] === 169 && o[1] === 254) return true;
    if (o[0] === 172 && o[1] >= 16 && o[1] <= 31) return true;
    if (o[0] === 192 && o[1] === 168) return true;
    if (o[0] === 100 && o[1] >= 64 && o[1] <= 127) return true; // CGNAT
    if (o[0] >= 224) return true; // multicast / reserved
    return false;
  }
  if (v === 6) {
    if (s === "::" || s === "::1") return true;
    if (/^fe[89ab][0-9a-f]:/i.test(s)) return true; // link-local fe80::/10
    if (/^f[cd][0-9a-f]{2}:/i.test(s)) return true; // unique-local fc00::/7
    if (/^ff[0-9a-f]{2}:/i.test(s)) return true; // multicast
    if (/^0+:0*:0*:0*:0*:0*:0*:0*[01]$/.test(s)) return true;
    return false;
  }
  return true;
}

/** Validate a favicon URL (http/https only, no credentials, public non-private/loopback host + DNS IPs). */
export async function validateFaviconUrl(raw, { lookupImpl = dns.promises.lookup } = {}) {
  const href = validateWebUrl(raw);
  const u = new URL(href);
  if (u.username || u.password) throw httpError(400, "credentials in favicon url are not allowed");
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    throw httpError(403, "loopback and local hosts are not allowed");
  }
  const bare = host.replace(/^\[|\]$/g, "");
  if (net.isIP(bare)) {
    if (isPrivateOrLoopbackIp(bare)) throw httpError(403, "private or loopback IP is not allowed");
    return u.toString();
  }
  let records;
  try { records = await lookupImpl(bare, { all: true }); } catch { throw httpError(502, "could not resolve favicon host"); }
  if (!Array.isArray(records) || !records.length) throw httpError(502, "could not resolve favicon host");
  for (const rec of records) {
    if (isPrivateOrLoopbackIp(rec?.address)) throw httpError(403, "favicon host resolves to a private or loopback IP");
  }
  return u.toString();
}

/** v1.3.35: hard ceiling for a caller-supplied fetchSafeFavicon maxBytes (the Browser image-fetch route asks for 8 MB). */
export const FAVICON_FETCH_HARD_MAX_BYTES = 8 * 1024 * 1024;

/**
 * Fetch an external favicon / image safely: validates initial URL + every redirect hop, raster image only. Size cap =
 * `maxBytes` when given (a positive finite number, clamped to FAVICON_FETCH_HARD_MAX_BYTES), else 64 KB.
 */
export async function fetchSafeFavicon(raw, { fetchImpl = globalThis.fetch, lookupImpl = dns.promises.lookup, timeoutMs = 5000, maxBytes = FAVICON_MAX_BYTES } = {}) {
  const want = Number(maxBytes);
  const limit = Number.isFinite(want) && want > 0 ? Math.min(Math.floor(want), FAVICON_FETCH_HARD_MAX_BYTES) : FAVICON_MAX_BYTES;
  const limitLabel = limit >= 1024 * 1024 ? `${Math.round(limit / (1024 * 1024))} MB` : `${Math.round(limit / 1024)} KB`;
  let cur = await validateFaviconUrl(raw, { lookupImpl });
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  timer.unref?.();
  try {
    for (let hop = 0; hop <= FAVICON_MAX_REDIRECTS; hop++) {
      const res = await fetchImpl(cur, {
        signal: ac.signal,
        redirect: "manual",
        headers: { accept: "image/png,image/x-icon,image/webp,image/jpeg,image/gif,*/*;q=0.1", "user-agent": "HivemindDesktop-favicon" },
      });
      if (res.status >= 300 && res.status < 400) {
        try { await res.body?.cancel?.(); } catch { /* ignore */ }
        const loc = res.headers?.get?.("location");
        if (!loc) throw httpError(502, "favicon redirect missing location");
        let next;
        try { next = new URL(loc, cur).toString(); } catch { throw httpError(400, "invalid favicon redirect"); }
        cur = await validateFaviconUrl(next, { lookupImpl });
        continue;
      }
      if (!res.ok) throw httpError(502, `favicon upstream HTTP ${res.status}`);
      const rawCt = String(res.headers?.get?.("content-type") || "").split(";")[0].trim().toLowerCase();
      if (!FAVICON_ALLOWED_MIMES.has(rawCt)) {
        try { await res.body?.cancel?.(); } catch { /* ignore */ }
        throw httpError(415, "favicon is not a supported image type");
      }
      const cl = Number(res.headers?.get?.("content-length"));
      if (Number.isFinite(cl) && cl > limit) {
        try { await res.body?.cancel?.(); } catch { /* ignore */ }
        throw httpError(413, `favicon exceeds ${limitLabel} limit`);
      }
      const chunks = [];
      let total = 0;
      if (res.body && typeof res.body.getReader === "function") {
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > limit) {
            try { await reader.cancel(); } catch { /* ignore */ }
            throw httpError(413, `favicon exceeds ${limitLabel} limit`);
          }
          chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
        }
      } else {
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > limit) throw httpError(413, `favicon exceeds ${limitLabel} limit`);
        chunks.push(buf);
      }
      return { contentType: rawCt, body: Buffer.concat(chunks) };
    }
    throw httpError(502, "too many favicon redirects");
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Tiny runtime injected at the top of every served visualization (inline, so the CSP allows it):
 *  1. reports the document height to the parent (postMessage { hmdViz: 1, h }) so the iframe auto-sizes;
 *  2. offline chart renderer for Codex's declarative charts (<script type="application/json" data-viz-chart>): Codex
 *     mounts them with a module from its CDN, which the CSP blocks. When a [data-viz-container] stays empty, the spec
 *     (title / description / columns / rows) is drawn locally as a sorted horizontal bar chart (leaderboard / bar
 *     specs with one numeric column) or a plain table (anything else).
 */
export const VIZ_RUNTIME = `(function(){
var d=document,de=d.documentElement,last=0;
function post(){var h=Math.ceil(de.getBoundingClientRect().height);if(h&&Math.abs(h-last)>1){last=h;try{parent.postMessage({hmdViz:1,h:h},"*")}catch(e){}}}
function el(t,c,x){var e=d.createElement(t);if(c)e.className=c;if(x!=null)e.textContent=String(x);return e}
function num(v){return typeof v==="number"&&isFinite(v)}
function fmt(v){return Math.abs(v)>=1000?v.toLocaleString():String(Math.round(v*100)/100)}
function draw(box,cfg){
  var cols=Array.isArray(cfg.columns)?cfg.columns:[],rows=Array.isArray(cfg.rows)?cfg.rows.filter(Array.isArray):[];
  var wrap=el("div","hv-chart");if(cfg.title)wrap.appendChild(el("div","hv-title",cfg.title));
  if(cfg.description)wrap.appendChild(el("div","hv-desc",cfg.description));
  var li=-1,vi=-1;for(var c=0;c<cols.length;c++){var allNum=rows.length&&rows.every(function(r){return num(r[c])});if(allNum&&vi<0)vi=c;else if(!allNum&&li<0)li=c}
  var type=String((cfg.spec&&cfg.spec.type)||"bar");
  if(vi>=0&&/leaderboard|bar|rank|column/i.test(type)){
    if(li<0)li=vi===0?1:0;
    var data=rows.map(function(r){return{l:String(r[li]==null?"":r[li]),v:r[vi]}});
    if(!(cfg.spec&&cfg.spec.sortOrder==="none"))data.sort(function(a,b){return cfg.spec&&cfg.spec.sortOrder==="ascending"?a.v-b.v:b.v-a.v});
    var max=Math.max.apply(null,data.map(function(x){return x.v}).concat([0]))||1,list=el("div","hv-bars"),N=5;
    data.forEach(function(x,i){var row=el("div","hv-row"+(i>=N?" hv-more":""));row.title=x.l+" \\u00b7 "+(cols[vi]||"value")+": "+fmt(x.v);
      var bar=el("div","hv-bar");bar.style.width=Math.max(2,Math.max(0,x.v)/max*100)+"%";bar.appendChild(el("span","hv-label",x.l));
      var track=el("div","hv-track");track.appendChild(bar);row.appendChild(track);row.appendChild(el("span","hv-val",fmt(x.v)));list.appendChild(row)});
    wrap.appendChild(list);
    if(data.length>N){var b=el("button","hv-toggle","Show "+(data.length-N)+" more");b.type="button";b.onclick=function(){var on=list.classList.toggle("hv-all");b.textContent=on?"Show less":"Show "+(data.length-N)+" more";post()};wrap.appendChild(b)}
  }else{
    var t=el("table","hv-table"),hr=el("tr");cols.forEach(function(h){hr.appendChild(el("th","",h))});t.appendChild(hr);
    rows.slice(0,200).forEach(function(r){var tr=el("tr");r.forEach(function(v){tr.appendChild(el("td",num(v)?"hv-n":"",num(v)?fmt(v):v))});t.appendChild(tr)});wrap.appendChild(t);
  }
  box.appendChild(wrap);
}
function fallback(){var specs=d.querySelectorAll("script[data-viz-chart]");for(var i=0;i<specs.length;i++){var s=specs[i],root=s.closest("[data-viz-composition]")||s.parentNode,box=root&&root.querySelector("[data-viz-container]");if(!box){box=el("div");s.parentNode.insertBefore(box,s)}if(box.childElementCount)continue;var cfg=null;try{cfg=JSON.parse(s.textContent)}catch(e){}if(cfg&&typeof cfg==="object")draw(box,cfg)}post()}
if(d.readyState==="loading")d.addEventListener("DOMContentLoaded",function(){setTimeout(fallback,30)});else setTimeout(fallback,30);
addEventListener("load",function(){post();setTimeout(fallback,250)});
if(window.ResizeObserver)new ResizeObserver(post).observe(de);setInterval(post,1000);
})();`;

const VIZ_BASE_CSS = `:root{color-scheme:dark}html,body{margin:0;background:transparent;color:#e6e6e6;font:13.5px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;overflow-x:hidden}body{padding:12px 14px 10px}
html[data-hmd-theme=light]{color-scheme:light}html[data-hmd-theme=light] body{color:#1f2328}
.hv-chart{padding:2px 2px 6px}.hv-title{font-weight:600;font-size:14px;margin:0 0 2px}.hv-desc{color:#9a9a9a;font-size:12px;margin:0 0 10px}
.hv-bars{display:flex;flex-direction:column;gap:6px}.hv-row{display:flex;align-items:center;gap:10px}.hv-row.hv-more{display:none}.hv-bars.hv-all .hv-more{display:flex}
.hv-track{flex:1;min-width:0}.hv-bar{box-sizing:border-box;min-width:fit-content;height:30px;display:flex;align-items:center;padding:0 10px;border-radius:9px;background:#2c3445;transition:background .12s}
.hv-row:hover .hv-bar{background:#3a4559}.hv-label{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:#eef1f6}
.hv-val{flex:none;min-width:28px;text-align:right;font-weight:600;font-variant-numeric:tabular-nums}
html[data-hmd-theme=light] .hv-bar{background:#dfe5ef}html[data-hmd-theme=light] .hv-row:hover .hv-bar{background:#cdd6e4}html[data-hmd-theme=light] .hv-label{color:#1f2328}
.hv-toggle{margin:8px 0 0;padding:4px 8px;border:0;border-radius:6px;background:transparent;color:#9a9a9a;font:inherit;font-size:12.5px;cursor:pointer}.hv-toggle:hover{color:inherit;background:#ffffff14}
.hv-table{border-collapse:collapse;width:100%;font-size:12.5px}.hv-table th,.hv-table td{padding:4px 8px;border-bottom:1px solid #ffffff1a;text-align:left}.hv-table td.hv-n{text-align:right;font-variant-numeric:tabular-nums}`;

/** The served document: visualization HTML with the base style + runtime injected first (theme: "dark" | "light"). */
export function vizDocument(html, { theme = "dark" } = {}) {
  const t = theme === "light" ? "light" : "dark";
  const head = `<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${VIZ_BASE_CSS}</style><script>document.documentElement.setAttribute("data-hmd-theme",${JSON.stringify(t)});${VIZ_RUNTIME}</script>`;
  const src = String(html ?? "").replace(/^\uFEFF/, "");
  const m = /<head(?:\s[^>]*)?>/i.exec(src);
  if (m) return `${src.slice(0, m.index + m[0].length)}${head}${src.slice(m.index + m[0].length)}`;
  const dt = /^\s*<!doctype[^>]*>/i.exec(src);
  return dt ? `${dt[0]}${head}${src.slice(dt[0].length)}` : `<!doctype html>${head}${src}`;
}
