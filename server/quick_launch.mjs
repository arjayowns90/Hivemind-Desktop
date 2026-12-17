// v1.2.34 Quick Launch bar: shortcut records, validation, "latest build" resolution and the launch command.
//
// Safety rules:
//  - Nothing in this module starts a program. launchPlan() only RETURNS an argv command; the one caller that runs it is
//    POST /api/quick-launch/:id/launch, which demands an explicit user click ({ click: true }). Queen Bee and the
//    worker bees can only suggest a shortcut (addedBy: "queen"), they can never open one.
//  - Web targets are http(s) only; local targets go through resolveLocalPath (no UNC, wildcards or alternate streams).
//  - A program (.exe, script, …) that Queen Bee suggested asks the user to confirm its full path the first time.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { validateWebUrl, resolveLocalPath, isBlockedExtension, openCommand } from "./local_open.mjs";

export const QL_DOCKS = Object.freeze(["chat-bottom", "chat-top", "chat-left", "chat-right", "app-bottom", "app-top", "app-left", "app-right"]);
export const QL_DEFAULT_DOCK = "chat-bottom";
export const QL_MAX_ITEMS = 60;
export const QL_LABEL_MAX = 40;
/** At most this many shortcut suggestions per Queen Bee turn. */
export const QL_MAX_PER_TURN = 3;
const DISMISSED_MAX = 100;
const SCAN_MAX = 20_000;

const httpError = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });
const oneLine = (v, n) => (typeof v === "string" ? v.replace(/[\0-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, n) : "");
const isPlain = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
export const isWebTarget = (t) => /^https?:\/\//i.test(String(t || "").trim());

/** File name glob (`MyApp*_setup.exe`): `*` and `?` only, never a path. Returns the clean pattern, "" or throws 400. */
export function cleanLatestPattern(raw) {
  if (raw == null || raw === "") return "";
  const s = oneLine(raw, 160);
  if (!s) return "";
  if (/[\\/:"<>|]/.test(s) || s === "." || s === "..") throw httpError(400, "the latest-file pattern is a file name such as MyApp*_setup.exe (no folders)");
  return s;
}
export function patternToRegExp(pattern) {
  // runs of * collapse to one, so a hostile pattern can never backtrack badly
  const body = String(pattern).replace(/\*+/g, "*").replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*?").replace(/\?/g, ".");
  return new RegExp(`^${body}$`, "i");
}

/** Short icon: one emoji / up to 2 characters. Anything else is dropped (the UI then picks an icon by type). */
export function cleanIcon(raw) {
  const s = oneLine(raw, 16);
  return s && [...s].length <= 4 && !/[<>&"']/.test(s) ? s : "";
}

/** Clean http(s) URL or absolute local path. Relative paths resolve against `baseDir` (the project folder). */
export function cleanTarget(raw, { baseDir = null } = {}) {
  const s = typeof raw === "string" ? raw.trim().replace(/^"([^"]*)"$/, "$1") : "";
  if (!s) throw httpError(400, "pick a file, folder, program or web address");
  return isWebTarget(s) ? validateWebUrl(s) : resolveLocalPath(s, { baseDir });
}

const defaultLabel = (target) => {
  if (isWebTarget(target)) { try { return new URL(target).hostname.replace(/^www\./, ""); } catch { return "Link"; } }
  return path.basename(target) || target;
};

/** Validated shortcut (throws 400). */
export function normalizeItem(raw, { baseDir = null, now = Date.now } = {}) {
  if (!isPlain(raw)) throw httpError(400, "shortcut must be an object");
  const target = cleanTarget(raw.target, { baseDir });
  const latestPattern = cleanLatestPattern(raw.latestPattern);
  if (latestPattern && isWebTarget(target)) throw httpError(400, "a latest-file pattern needs a folder, not a web address");
  const item = {
    id: /^ql_[\w-]{1,40}$/.test(String(raw.id || "")) ? raw.id : `ql_${randomUUID().slice(0, 12)}`,
    label: oneLine(raw.label, QL_LABEL_MAX) || oneLine(defaultLabel(target), QL_LABEL_MAX) || "Shortcut",
    target,
    addedBy: raw.addedBy === "queen" ? "queen" : "user",
    addedAt: Number.isFinite(raw.addedAt) && raw.addedAt > 0 ? raw.addedAt : now(),
  };
  if (latestPattern) item.latestPattern = latestPattern;
  const icon = cleanIcon(raw.icon); if (icon) item.icon = icon;
  const latestKey = oneLine(raw.latestKey, 80); if (latestKey) item.latestKey = latestKey;
  if (raw.approved === true) item.approved = true;
  return item;
}

/** Corruption-safe settings.quickLaunch: { dock, autoHide, items, dismissed }. Broken items are dropped, never thrown. */
export function normalizeQuickLaunch(v) {
  const src = isPlain(v) ? v : {};
  const items = []; const ids = new Set();
  for (const raw of Array.isArray(src.items) ? src.items.slice(0, QL_MAX_ITEMS * 2) : []) {
    try { const it = normalizeItem(raw); if (!ids.has(it.id)) { ids.add(it.id); items.push(it); } } catch { /* damaged row */ }
    if (items.length >= QL_MAX_ITEMS) break;
  }
  return {
    dock: QL_DOCKS.includes(src.dock) ? src.dock : QL_DEFAULT_DOCK,
    autoHide: src.autoHide === true,
    items,
    dismissed: (Array.isArray(src.dismissed) ? src.dismissed : []).filter((x) => typeof x === "string" && x).slice(-DISMISSED_MAX),
  };
}

/** Bar options patch: { dock?, autoHide?, order? (ids) }. Throws 400 on unknown values. */
export function patchQuickLaunch(cur, patch) {
  if (!isPlain(patch)) throw httpError(400, "body must be an object");
  const next = { ...cur, items: [...cur.items] };
  if ("dock" in patch) { if (!QL_DOCKS.includes(patch.dock)) throw httpError(400, `dock must be one of ${QL_DOCKS.join(", ")}`); next.dock = patch.dock; }
  if ("autoHide" in patch) { if (typeof patch.autoHide !== "boolean") throw httpError(400, "autoHide must be true or false"); next.autoHide = patch.autoHide; }
  if ("order" in patch) {
    if (!Array.isArray(patch.order)) throw httpError(400, "order must be a list of shortcut ids");
    const at = new Map(patch.order.map((id, i) => [id, i]));
    next.items = next.items.map((it, i) => ({ it, k: at.has(it.id) ? at.get(it.id) : 1e6 + i })).sort((a, b) => a.k - b.k).map((x) => x.it);
  }
  return next;
}

const sameTarget = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const dismissKeys = (it) => [it.latestKey ? `key:${it.latestKey.toLowerCase()}` : null, `target:${it.target.toLowerCase()}`].filter(Boolean);

/**
 * Add a shortcut, or update the matching one in place: same id, same latestKey ("latest build" stays one button), or
 * the same target + pattern. Returns { state, item, updated, skipped }. A shortcut the user removed is not re-added
 * by Queen Bee (skipped: true); the user adding it again by hand clears that.
 */
export function upsertItem(cur, raw, opts = {}) {
  const fresh = normalizeItem(raw, opts);
  const byQueen = fresh.addedBy === "queen";
  if (byQueen && dismissKeys(fresh).some((k) => cur.dismissed.includes(k))) return { state: cur, item: null, updated: false, skipped: true };
  if (byQueen) delete fresh.approved;
  const items = [...cur.items];
  const key = fresh.latestKey?.toLowerCase();
  let i = raw.id ? items.findIndex((x) => x.id === raw.id) : -1;
  if (i < 0 && key) i = items.findIndex((x) => x.latestKey?.toLowerCase() === key);
  if (i < 0) i = items.findIndex((x) => sameTarget(x.target, fresh.target) && (x.latestPattern || "") === (fresh.latestPattern || ""));
  const dismissed = byQueen ? cur.dismissed : cur.dismissed.filter((k) => !dismissKeys(fresh).includes(k));
  if (i >= 0) {
    const old = items[i];
    const sameThing = sameTarget(old.target, fresh.target) && (old.latestPattern || "") === (fresh.latestPattern || "");
    const item = { ...old, ...fresh, id: old.id, addedAt: old.addedAt };
    if (sameThing && byQueen) { item.addedBy = old.addedBy; item.label = old.label; if (old.icon) item.icon = old.icon; if (old.approved) item.approved = true; } // her repeat changes nothing the user picked
    if (!fresh.latestPattern) delete item.latestPattern;
    if (!fresh.icon && !old.icon) delete item.icon;
    if (!sameThing && byQueen) delete item.approved; // a new program path must be confirmed again
    items[i] = item;
    return { state: { ...cur, items, dismissed }, item, updated: true, skipped: false };
  }
  if (items.length >= QL_MAX_ITEMS) throw httpError(400, `the Quick Launch bar holds up to ${QL_MAX_ITEMS} shortcuts`);
  items.push(fresh);
  return { state: { ...cur, items, dismissed }, item: fresh, updated: false, skipped: false };
}

export function removeItem(cur, id) {
  const it = cur.items.find((x) => x.id === id);
  if (!it) throw httpError(404, "shortcut not found");
  const dismissed = it.addedBy === "queen" ? [...cur.dismissed.filter((k) => !dismissKeys(it).includes(k)), ...dismissKeys(it)].slice(-DISMISSED_MAX) : cur.dismissed;
  return { ...cur, items: cur.items.filter((x) => x.id !== id), dismissed };
}

/** Newest file (by modified time) in the shortcut's folder that matches its pattern, or null. */
export function newestMatch(folder, pattern, { fsImpl = fs } = {}) {
  const re = patternToRegExp(pattern);
  let names; try { names = fsImpl.readdirSync(folder); } catch { return null; }
  let best = null;
  for (const name of names.slice(0, SCAN_MAX)) {
    if (!re.test(name)) continue;
    const full = path.join(folder, name);
    let st; try { st = fsImpl.statSync(full); } catch { continue; }
    if (!st.isFile()) continue;
    if (!best || st.mtimeMs > best.mtimeMs) best = { path: full, name, mtimeMs: st.mtimeMs };
  }
  return best;
}
/** Folder a pattern is searched in: the target itself when it is a folder, else the folder that holds it. */
function patternFolder(target, fsImpl) {
  try { return fsImpl.statSync(target).isDirectory() ? target : path.dirname(target); } catch { return path.dirname(target); }
}

/** What a shortcut points at right now: { kind: "url" | "folder" | "program" | "file" | "missing", resolved, name }. */
export function resolveItem(item, { fsImpl = fs } = {}) {
  if (isWebTarget(item.target)) return { kind: "url", resolved: item.target, name: defaultLabel(item.target) };
  let p = item.target;
  if (item.latestPattern) {
    const hit = newestMatch(patternFolder(item.target, fsImpl), item.latestPattern, { fsImpl });
    if (!hit) return { kind: "missing", resolved: null, name: item.latestPattern };
    p = hit.path;
  }
  let st; try { st = fsImpl.statSync(p); } catch { return { kind: "missing", resolved: null, name: path.basename(p) }; }
  return { kind: st.isDirectory() ? "folder" : isBlockedExtension(p) ? "program" : "file", resolved: p, name: path.basename(p) || p };
}

/** The bar as the UI reads it: every item plus what it resolves to. */
export function quickLaunchView(cur, opts = {}) {
  return { dock: cur.dock, autoHide: cur.autoHide, docks: QL_DOCKS, items: cur.items.map((it) => { const r = resolveItem(it, opts); return { ...it, kind: r.kind, resolved: r.resolved, resolvedName: r.name }; }) };
}

/**
 * The OS command for one user click. Throws 404 when the target is gone and 428 (needsConfirm + path) the first time a
 * program suggested by Queen Bee is opened. Returns { command, resolved, kind }; never runs anything.
 */
export function launchPlan(item, { confirm = false, platform = process.platform, fsImpl = fs } = {}) {
  const r = resolveItem(item, { fsImpl });
  if (r.kind === "missing") throw httpError(404, item.latestPattern ? `no file matching ${item.latestPattern} was found` : "file or folder not found");
  if (r.kind === "program" && item.addedBy === "queen" && !item.approved && !confirm) throw httpError(428, "confirm this program first", { needsConfirm: true, resolved: r.resolved });
  const command = r.kind === "url" ? openCommand("external", validateWebUrl(r.resolved), { platform })
    : r.kind === "folder" ? openCommand("explorer", r.resolved, { isDir: true, platform })
      : openCommand("default", r.resolved, { platform });
  return { command, resolved: r.resolved, kind: r.kind };
}

/**
 * v1.3.12 "Open in File Explorer" for one shortcut (right-click menu). Same resolution as launchPlan: a latestPattern
 * shortcut selects its newest matching file, or opens the folder it searches when nothing matches yet; a file is
 * selected, a folder is opened. Web shortcuts throw 400, a gone target 404. Returns { command, path, kind }; never runs anything.
 */
export function revealPlan(item, { platform = process.platform, fsImpl = fs } = {}) {
  if (isWebTarget(item.target)) throw httpError(400, "web shortcuts have no file to show in File Explorer");
  let p = item.target;
  if (item.latestPattern) { // no match yet: the searched folder, but only while the shortcut's own target still exists
    const hit = newestMatch(patternFolder(item.target, fsImpl), item.latestPattern, { fsImpl });
    let targetExists = true; try { fsImpl.statSync(item.target); } catch { targetExists = false; }
    p = hit?.path || (targetExists ? patternFolder(item.target, fsImpl) : item.target);
  }
  let st; try { st = fsImpl.statSync(p); } catch { throw httpError(404, `not found: ${p}`); }
  const isDir = st.isDirectory();
  return { command: openCommand("explorer", p, { isDir, platform }), path: p, kind: isDir ? "folder" : "file" };
}

/** Sanitised QUICK_LAUNCH suggestions from Queen Bee's reply (bad rows dropped, at most QL_MAX_PER_TURN). */
export function cleanQuickLaunchSuggestions(raw) {
  const list = Array.isArray(raw) ? raw : isPlain(raw) ? (Array.isArray(raw.items) ? raw.items : [raw]) : [];
  const out = [];
  for (const it of list) {
    if (!isPlain(it) || typeof it.target !== "string" || !it.target.trim() || it.target.length > 2048) continue;
    out.push({ label: oneLine(it.label, QL_LABEL_MAX), target: it.target.trim(), latestPattern: oneLine(it.latestPattern, 160), icon: cleanIcon(it.icon), latestKey: oneLine(it.latestKey, 80), addedBy: "queen" });
    if (out.length >= QL_MAX_PER_TURN) break;
  }
  return out;
}
