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
import path from "node:path";
import { fileURLToPath } from "node:url";

export const IMAGE_TYPES = Object.freeze({ ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif" });
export const PREVIEW_MAX_BYTES = 20 * 1024 * 1024;
export const CONTENT_MAX_BYTES = 256 * 1024;
/** Extensions "Open in default app" refuses (403). Windows trailing dots / spaces are stripped before the check. */
export const BLOCKED_EXTENSIONS = Object.freeze([
  ".exe", ".bat", ".cmd", ".com", ".msi", ".ps1", ".vbs", ".vbe", ".js", ".jse", ".wsf", ".scr", ".pif", ".hta", ".reg", ".lnk",
  ".msp", ".mst", ".cpl", ".msc", ".jar", ".psm1", ".psd1", ".ps1xml", ".wsh", ".ws", ".scf", ".url", ".application",
  ".appref-ms", ".settingcontent-ms", ".gadget", ".inf", ".chm", ".dll", ".sys", ".vb", ".appx", ".msix", ".appxbundle", ".msixbundle",
  ".py", ".pyw", ".pyz", ".sh", ".wsc", ".sct", ".xll", ".library-ms", ".search-ms", ".diagcab", ".theme", ".themepack", ".website",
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

/** { isFile, isDir, size } or throws 404. */
export function statTarget(abs, { statImpl = fs.statSync } = {}) {
  let st;
  try { st = statImpl(abs); } catch { throw httpError(404, "file or folder not found"); }
  return { isFile: st.isFile(), isDir: st.isDirectory(), size: st.size };
}

/** Magic-byte check: the bytes really are the image type the extension claims. */
export function sniffImage(buf, ext) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
  const e = String(ext || "").toLowerCase();
  if (e === ".png") return b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (e === ".jpg" || e === ".jpeg") return b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  if (e === ".gif") return b.length >= 6 && /^GIF8[79]a$/.test(b.subarray(0, 6).toString("latin1"));
  if (e === ".webp") return b.length >= 12 && b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP";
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
