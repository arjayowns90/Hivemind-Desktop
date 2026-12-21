// v1.3.0 Persistent Browser Store (<dataDir>/browser_data.json).
// Stores History, Bookmarks (with folders + Netscape HTML / Chrome JSON import), Downloads log, per-origin zoom,
// site permissions, and browser settings atomically. Private tabs NEVER write to history, downloads, or disk.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { writeFileAtomic } from "./state_store.mjs";
import { DEFAULT_HOMEPAGE } from "../web/address_bar.js";

export { DEFAULT_HOMEPAGE };
export const HISTORY_MAX = 5000;
export const BOOKMARKS_MAX = 5000;
export const DOWNLOADS_MAX = 500;
/** v2.4.2 (DAT-07): non-critical updates (history visits, Google badge) coalesce into one write this long after the last. */
export const BROWSER_SAVE_DEBOUNCE_MS = 500;
/** Download states that reach disk; live "progress" ticks stay in memory only. */
export const DOWNLOAD_PERSIST_STATES = Object.freeze(["started", "paused", "resumed", "done", "failed", "canceled"]);
export const SEARCH_ENGINE_IDS = Object.freeze(["google", "duckduckgo", "bing", "brave", "perplexity", "custom"]);
export const TRACKING_LEVELS = Object.freeze(["none", "basic", "balanced", "strict"]);
export const POPUP_POLICIES = Object.freeze(["signin_only", "allow", "block"]);
export const PERMISSION_KINDS = Object.freeze(["microphone", "camera", "geolocation", "notifications", "clipboard"]);
export const PERMISSION_VALUES = Object.freeze(["allow", "deny", "default"]);

export const DEFAULT_BROWSER_SETTINGS = Object.freeze({
  searchEngine: "google",
  customSearchUrl: "",
  homepage: DEFAULT_HOMEPAGE,
  newTabUrl: DEFAULT_HOMEPAGE,
  showBookmarksBar: false,
  downloadsDir: "",
  askDownloadConfirm: false,
  trackingPrevention: "none",
  popupPolicy: "signin_only",
  perSiteZoom: true,
  pageBarDocking: true,
});

const httpErr = (msg, status = 400) => Object.assign(new Error(msg), { status });
const cleanText = (v, max = 300) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max) : "");
const newId = (prefix) => `${prefix}_${crypto.randomBytes(6).toString("hex")}`;

export function cleanHttpUrl(raw, max = 8192) {
  if (typeof raw !== "string") return "";
  const s = raw.trim();
  if (!s || s.length > max || /[\u0000-\u001f\u007f]/.test(s)) return "";
  try {
    const u = new URL(s);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    if (u.username || u.password) return "";
    return u.href;
  } catch {
    return "";
  }
}

export function cleanOrigin(raw) {
  const u = cleanHttpUrl(raw, 2048);
  if (!u) return "";
  try {
    return new URL(u).origin;
  } catch {
    return "";
  }
}

export function normalizeBrowserSettings(raw, base = DEFAULT_BROWSER_SETTINGS) {
  const cur = { ...DEFAULT_BROWSER_SETTINGS, ...(base && typeof base === "object" ? base : {}) };
  if (!raw || typeof raw !== "object") return cur;
  if (typeof raw.searchEngine === "string" && SEARCH_ENGINE_IDS.includes(raw.searchEngine)) cur.searchEngine = raw.searchEngine;
  if ("customSearchUrl" in raw) {
    const s = cleanText(raw.customSearchUrl, 2048);
    if (s === "") cur.customSearchUrl = "";
    else {
      const test = cleanHttpUrl(s.replace(/%s/g, "test"), 2048);
      if (!test || !s.includes("%s")) throw httpErr("customSearchUrl must be an http(s) URL containing %s");
      cur.customSearchUrl = s;
    }
  }
  if ("homepage" in raw) {
    const s = cleanText(raw.homepage, 2048);
    if (s === "") cur.homepage = "";
    else {
      const u = cleanHttpUrl(s, 2048);
      if (!u) throw httpErr("homepage must be a valid http(s) URL");
      cur.homepage = u;
    }
  }
  if ("newTabUrl" in raw) {
    const s = cleanText(raw.newTabUrl, 2048);
    if (s === "") cur.newTabUrl = "";
    else {
      const u = cleanHttpUrl(s, 2048);
      if (!u) throw httpErr("newTabUrl must be a valid http(s) URL");
      cur.newTabUrl = u;
    }
  }
  if (typeof raw.showBookmarksBar === "boolean") cur.showBookmarksBar = raw.showBookmarksBar;
  if ("downloadsDir" in raw) cur.downloadsDir = cleanText(raw.downloadsDir, 512);
  if (typeof raw.askDownloadConfirm === "boolean") cur.askDownloadConfirm = raw.askDownloadConfirm;
  if (typeof raw.trackingPrevention === "string" && TRACKING_LEVELS.includes(raw.trackingPrevention)) cur.trackingPrevention = raw.trackingPrevention;
  if (typeof raw.popupPolicy === "string" && POPUP_POLICIES.includes(raw.popupPolicy)) cur.popupPolicy = raw.popupPolicy;
  if (typeof raw.perSiteZoom === "boolean") cur.perSiteZoom = raw.perSiteZoom;
  if (typeof raw.pageBarDocking === "boolean") cur.pageBarDocking = raw.pageBarDocking;
  return cur;
}

export function normalizeSiteZoom(raw, base = {}) {
  const out = { ...(base && typeof base === "object" ? base : {}) };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [host, val] of Object.entries(raw)) {
    const k = cleanText(host, 255).toLowerCase();
    if (!k) continue;
    if (val === null || val === 1) { delete out[k]; continue; }
    const n = Number(val);
    if (Number.isFinite(n) && n >= 0.25 && n <= 5) out[k] = Math.round(n * 100) / 100;
  }
  // Cap map size cleanly
  const keys = Object.keys(out);
  if (keys.length > 500) for (const k of keys.slice(0, keys.length - 500)) delete out[k];
  return out;
}

export function normalizeSitePermissions(raw, base = {}) {
  const out = {};
  for (const [k, v] of Object.entries(base && typeof base === "object" ? base : {})) {
    if (v && typeof v === "object") out[k] = { ...v };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [rawOrigin, perms] of Object.entries(raw)) {
    const origin = cleanOrigin(rawOrigin);
    if (!origin) continue;
    if (perms === null) { delete out[origin]; continue; }
    if (typeof perms !== "object" || Array.isArray(perms)) continue;
    const entry = { ...(out[origin] || {}) };
    for (const [kind, decision] of Object.entries(perms)) {
      if (!PERMISSION_KINDS.includes(kind)) continue;
      if (decision === null || decision === "default") delete entry[kind];
      else if (PERMISSION_VALUES.includes(decision)) entry[kind] = decision;
    }
    if (Object.keys(entry).length) out[origin] = entry;
    else delete out[origin];
  }
  return out;
}

const decodeHtmlEntities = (s) =>
  String(s || "")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => { const c = Number(n); return c >= 32 && c <= 0x10ffff ? String.fromCodePoint(c) : ""; });

/**
 * Pure bookmarks importer: supports BOTH Chrome/Edge `Bookmarks` JSON AND Netscape Bookmark HTML.
 * Returns normalized `{ title, url, folder, createdAt }[]` (only valid `http(s)://` URLs).
 */
export function parseBookmarksImport(rawText) {
  if (typeof rawText !== "string" || !rawText.trim()) throw httpErr("bookmark import content is empty");
  const text = rawText.trim();
  const out = [];

  // 1. Chrome / Edge JSON (`{ "roots": { "bookmark_bar": ..., "other": ..., "synced": ... } }`)
  if (text.startsWith("{") || text.startsWith("[")) {
    let parsed;
    try { parsed = JSON.parse(text); } catch { throw httpErr("invalid JSON bookmark file"); }
    const walkChrome = (node, folderParts) => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) { for (const child of node) walkChrome(child, folderParts); return; }
      if (node.type === "url" || (typeof node.url === "string" && !Array.isArray(node.children))) {
        const url = cleanHttpUrl(node.url);
        if (!url) return;
        const title = cleanText(node.name || node.title || url, 200) || url;
        const folder = folderParts.filter(Boolean).join("/").slice(0, 120);
        out.push({ title, url, folder, createdAt: Date.now() });
        return;
      }
      if (Array.isArray(node.children)) {
        const name = cleanText(node.name || node.title || "", 60);
        const skipRoot = !folderParts.length && /^(bookmarks bar|bookmark bar|favorites bar|other bookmarks|mobile bookmarks|synced)$/i.test(name);
        const nextFolder = skipRoot ? folderParts : name ? [...folderParts, name] : folderParts;
        for (const child of node.children) walkChrome(child, nextFolder);
      }
    };
    if (parsed && typeof parsed === "object" && parsed.roots && typeof parsed.roots === "object") {
      for (const rootNode of Object.values(parsed.roots)) walkChrome(rootNode, []);
    } else {
      walkChrome(parsed, []);
    }
    return out.slice(0, BOOKMARKS_MAX);
  }

  // 2. Netscape Bookmark HTML (`<DL>`, `<DT><H3>Folder</H3>`, `<DT><A HREF="...">Title</A>`)
  if (!/<a\b[^>]*href\s*=/i.test(text)) throw httpErr("unsupported bookmark format (expected Chrome/Edge JSON or Netscape HTML)");
  const folderStack = [];
  let pendingFolder = null;
  const tokenRe = /<(\/?)(dl|h3|a)\b([^>]*)>([^<]*)/gi;
  let m;
  while ((m = tokenRe.exec(text)) !== null && out.length < BOOKMARKS_MAX) {
    const closing = m[1] === "/";
    const tag = m[2].toLowerCase();
    const attrs = m[3] || "";
    const inner = m[4] || "";
    if (tag === "h3" && !closing) {
      const name = cleanText(decodeHtmlEntities(inner), 60);
      if (name && !/^(bookmarks bar|bookmarks menu|favorites bar|bookmarks)$/i.test(name)) pendingFolder = name;
      else pendingFolder = "";
    } else if (tag === "dl" && !closing) {
      folderStack.push(pendingFolder || "");
      pendingFolder = null;
    } else if (tag === "dl" && closing) {
      if (folderStack.length) folderStack.pop();
      pendingFolder = null;
    } else if (tag === "a" && !closing) {
      const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
      const rawUrl = decodeHtmlEntities(hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3] ?? "");
      const url = cleanHttpUrl(rawUrl);
      if (!url) continue;
      const title = cleanText(decodeHtmlEntities(inner), 200) || url;
      const folder = folderStack.filter(Boolean).join("/").slice(0, 120);
      out.push({ title, url, folder, createdAt: Date.now() });
    }
  }
  return out;
}

function cleanGoogleAvatarUrl(raw) {
  const u = cleanHttpUrl(raw, 2048);
  if (!u || !u.startsWith("https://")) return "";
  try {
    const host = new URL(u).hostname.toLowerCase();
    if (host.endsWith(".googleusercontent.com") || host === "googleusercontent.com" || host.endsWith(".ggpht.com")) {
      return u;
    }
  } catch { /* ignore */ }
  return "";
}

export function normalizeGoogleProfile(raw) {
  if (!raw || typeof raw !== "object") {
    return { signedIn: false, name: "", email: "", avatarUrl: "", updatedAt: 0 };
  }
  const signedIn = raw.signedIn === true;
  if (!signedIn) {
    return { signedIn: false, name: "", email: "", avatarUrl: "", updatedAt: Number(raw.updatedAt) || 0 };
  }
  return {
    signedIn: true,
    name: cleanText(raw.name || "", 120),
    email: cleanText(raw.email || "", 160),
    avatarUrl: cleanGoogleAvatarUrl(raw.avatarUrl || ""),
    updatedAt: Number(raw.updatedAt) || Date.now(),
  };
}

function defaultData() {
  return {
    v: 1,
    history: [],
    bookmarks: [],
    downloads: [],
    siteZoom: {},
    sitePermissions: {},
    settings: { ...DEFAULT_BROWSER_SETTINGS },
    googleProfile: normalizeGoogleProfile(null),
  };
}

/**
 * Create the persistent browser store backed by `<dataDir>/browser_data.json`.
 */
export function createBrowserStore({ dataDir, debounceMs = BROWSER_SAVE_DEBOUNCE_MS } = {}) {
  const dir = path.resolve(String(dataDir || "."));
  const dataPath = path.join(dir, "browser_data.json");

  let data = defaultData();
  try {
    if (fs.existsSync(dataPath)) {
      const raw = JSON.parse(fs.readFileSync(dataPath, "utf8"));
      if (raw && typeof raw === "object") {
        data.history = Array.isArray(raw.history)
          ? raw.history.filter((h) => h && cleanHttpUrl(h.url)).slice(0, HISTORY_MAX)
          : [];
        data.bookmarks = Array.isArray(raw.bookmarks)
          ? raw.bookmarks.filter((b) => b && cleanHttpUrl(b.url)).slice(0, BOOKMARKS_MAX)
          : [];
        data.downloads = Array.isArray(raw.downloads)
          ? raw.downloads.filter((d) => d && typeof d.name === "string").slice(0, DOWNLOADS_MAX)
          : [];
        data.siteZoom = normalizeSiteZoom(raw.siteZoom, {});
        data.sitePermissions = normalizeSitePermissions(raw.sitePermissions, {});
        try { data.settings = normalizeBrowserSettings(raw.settings, DEFAULT_BROWSER_SETTINGS); }
        catch { data.settings = { ...DEFAULT_BROWSER_SETTINGS }; }
        data.googleProfile = normalizeGoogleProfile(raw.googleProfile);
      }
    }
  } catch {
    data = defaultData();
  }

  // v2.4.2 (DAT-07): compact JSON (no pretty-print), explicit user actions write at once, routine updates are debounced
  // (.unref()'d timer) and flush() (server close / POST /api/shutdown) writes anything pending synchronously.
  let saveTimer = null;
  let dirty = false;
  let writes = 0;
  const waitMs = Number.isFinite(debounceMs) && debounceMs >= 0 ? debounceMs : BROWSER_SAVE_DEBOUNCE_MS;
  function save() {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    dirty = false;
    try {
      fs.mkdirSync(dir, { recursive: true });
      writeFileAtomic(dataPath, JSON.stringify(data));
      writes++;
    } catch (e) { dirty = true; throw e; } // kept pending: the next save / flush() retries it
  }
  function scheduleSave() {
    dirty = true;
    if (waitMs <= 0) { save(); return; }
    if (saveTimer) return;
    saveTimer = setTimeout(() => { saveTimer = null; if (dirty) { try { save(); } catch { /* retried by flush() */ } } }, waitMs);
    saveTimer.unref?.();
  }
  function flush() {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    if (dirty) save();
  }

  return {
    dataPath,
    flush,
    get pendingWrite() { return dirty; },
    get diskWrites() { return writes; },

    // ---- History
    getHistory({ q = "", limit = 200 } = {}) {
      const needle = cleanText(q, 200).toLowerCase();
      const cap = Math.max(1, Math.min(1000, Number(limit) || 200));
      const rows = needle
        ? data.history.filter((h) => h.url.toLowerCase().includes(needle) || (h.title || "").toLowerCase().includes(needle))
        : data.history;
      return { items: rows.slice(0, cap), total: rows.length };
    },

    recordHistory(entry, { isPrivate = false } = {}) {
      if (isPrivate || entry?.private === true) return null;
      const url = cleanHttpUrl(entry?.url);
      if (!url) return null;
      const title = cleanText(entry?.title || "", 240);
      const favicon = cleanHttpUrl(entry?.favicon || "", 2048);
      const now = Number(entry?.visitedAt) || Date.now();
      // Merge consecutive duplicate visit within 10s, otherwise insert newest-first while tracking visitCount
      const existingIdx = data.history.findIndex((h) => h.url === url);
      let item;
      if (existingIdx >= 0) {
        const prev = data.history[existingIdx];
        item = {
          ...prev,
          title: title || prev.title,
          favicon: favicon || prev.favicon,
          visitedAt: now,
          visitCount: (prev.visitCount || 1) + (now - (prev.visitedAt || 0) > 10_000 ? 1 : 0),
        };
        data.history.splice(existingIdx, 1);
      } else {
        item = { id: newId("h"), url, title, favicon, visitedAt: now, visitCount: 1 };
      }
      data.history.unshift(item);
      if (data.history.length > HISTORY_MAX) data.history.length = HISTORY_MAX;
      scheduleSave(); // a page load's title + loaded visits coalesce into one write
      return item;
    },

    deleteHistory({ id = null, sinceMs = null, all = false } = {}) {
      const before = data.history.length;
      if (id) {
        data.history = data.history.filter((h) => h.id !== id);
      } else if (all || sinceMs === 0) {
        data.history = [];
      } else if (Number.isFinite(Number(sinceMs)) && Number(sinceMs) > 0) {
        const cut = Number(sinceMs);
        data.history = data.history.filter((h) => (h.visitedAt || 0) < cut);
      } else {
        data.history = [];
      }
      if (data.history.length !== before) save();
      return { removed: before - data.history.length, remaining: data.history.length };
    },

    // ---- Bookmarks
    getBookmarks() {
      const folders = [...new Set(data.bookmarks.map((b) => b.folder).filter(Boolean))].sort((a, b) => a.localeCompare(b));
      return { bookmarks: data.bookmarks.slice(), folders };
    },

    addBookmark(entry) {
      const url = cleanHttpUrl(entry?.url);
      if (!url) throw httpErr("bookmark URL must be http:// or https://");
      const title = cleanText(entry?.title || url, 200) || url;
      const folder = cleanText(entry?.folder || "", 120);
      const favicon = cleanHttpUrl(entry?.favicon || "", 2048);
      // Update existing bookmark with same URL & folder rather than duplicating
      const existing = data.bookmarks.find((b) => b.url === url && b.folder === folder);
      if (existing) {
        existing.title = title;
        if (favicon) existing.favicon = favicon;
        save();
        return existing;
      }
      if (data.bookmarks.length >= BOOKMARKS_MAX) throw httpErr(`at most ${BOOKMARKS_MAX} bookmarks can be saved`);
      const item = { id: newId("bm"), title, url, folder, favicon, createdAt: Date.now() };
      data.bookmarks.push(item);
      save();
      return item;
    },

    updateBookmark(id, patch = {}) {
      const item = data.bookmarks.find((b) => b.id === id);
      if (!item) throw httpErr("bookmark not found", 404);
      if ("url" in patch) {
        const u = cleanHttpUrl(patch.url);
        if (!u) throw httpErr("bookmark URL must be http:// or https://");
        item.url = u;
      }
      if ("title" in patch) item.title = cleanText(patch.title, 200) || item.url;
      if ("folder" in patch) item.folder = cleanText(patch.folder, 120);
      if ("favicon" in patch) item.favicon = cleanHttpUrl(patch.favicon, 2048);
      save();
      return item;
    },

    deleteBookmark(id) {
      const before = data.bookmarks.length;
      data.bookmarks = data.bookmarks.filter((b) => b.id !== id);
      if (data.bookmarks.length === before) throw httpErr("bookmark not found", 404);
      save();
      return { ok: true, id };
    },

    importBookmarks(content) {
      const parsed = parseBookmarksImport(content);
      const seen = new Set(data.bookmarks.map((b) => `${b.folder}\0${b.url}`));
      let added = 0; let skipped = 0;
      for (const b of parsed) {
        const key = `${b.folder}\0${b.url}`;
        if (seen.has(key) || data.bookmarks.length >= BOOKMARKS_MAX) { skipped++; continue; }
        seen.add(key);
        data.bookmarks.push({ id: newId("bm"), title: b.title, url: b.url, folder: b.folder, favicon: "", createdAt: b.createdAt });
        added++;
      }
      if (added) save();
      return { added, skipped, total: data.bookmarks.length, bookmarks: data.bookmarks.slice() };
    },

    // ---- v1.3.16 Unified Multi-Browser Merge (single seamless experience + duplicate conflict labels)
    mergeUnifiedImport({ bookmarks = [], history = [] } = {}) {
      let bookmarksAdded = 0;
      let bookmarksSkipped = 0;
      let bookmarksConflicts = 0;
      let historyAdded = 0;
      let historyMerged = 0;
      let historySkipped = 0;
      let dirty = false;

      // Bookmarks: exact (url + title) deduplicates silently; same URL w/ different title or same title in same folder w/ different URL is kept & tagged
      for (const raw of Array.isArray(bookmarks) ? bookmarks : []) {
        const url = cleanHttpUrl(raw?.url);
        if (!url) { bookmarksSkipped++; continue; }
        const title = cleanText(raw?.title || url, 200) || url;
        const folder = cleanText(raw?.folder || "", 120);
        const sourceLabel = cleanText(raw?.sourceLabel || "", 60);
        const titleKey = title.toLowerCase();

        const exact = data.bookmarks.find((b) => b.url === url && (b.title || "").toLowerCase() === titleKey);
        if (exact) {
          bookmarksSkipped++;
          continue;
        }
        if (data.bookmarks.length >= BOOKMARKS_MAX) {
          bookmarksSkipped++;
          continue;
        }
        const sameUrl = data.bookmarks.find((b) => b.url === url);
        const sameTitle = !sameUrl && title !== url
          ? data.bookmarks.find((b) => (b.folder || "") === folder && (b.title || "").toLowerCase() === titleKey && b.url !== url)
          : null;

        let conflict = "";
        if (sameUrl) {
          conflict = "Duplicate · different title";
          bookmarksConflicts++;
        } else if (sameTitle) {
          conflict = "Duplicate · different URL";
          bookmarksConflicts++;
        }

        const item = {
          id: newId("bm"),
          title,
          url,
          folder,
          favicon: cleanHttpUrl(raw?.favicon || "", 2048),
          createdAt: Number(raw?.createdAt) || Date.now(),
          ...(conflict ? { conflict, conflictSource: sourceLabel } : {}),
        };
        data.bookmarks.push(item);
        bookmarksAdded++;
        dirty = true;
      }

      // History: merge by exact URL (keep newest visit timestamp & best title)
      const histByUrl = new Map(data.history.map((h) => [h.url, h]));
      for (const raw of Array.isArray(history) ? history : []) {
        const url = cleanHttpUrl(raw?.url);
        if (!url) { historySkipped++; continue; }
        const title = cleanText(raw?.title || "", 240);
        const visitedAt = Number(raw?.visitedAt) || Date.now();
        const visitCount = Math.max(1, Number(raw?.visitCount) || 1);
        const existing = histByUrl.get(url);
        if (existing) {
          let changed = false;
          if (!existing.title && title) { existing.title = title; changed = true; }
          if (visitedAt > (existing.visitedAt || 0)) {
            existing.visitedAt = visitedAt;
            if (title) existing.title = title;
            changed = true;
          }
          if (visitCount > (existing.visitCount || 1)) {
            existing.visitCount = visitCount;
            changed = true;
          }
          if (changed) { historyMerged++; dirty = true; }
          else historySkipped++;
        } else {
          const item = { id: newId("h"), url, title, favicon: "", visitedAt, visitCount };
          data.history.push(item);
          histByUrl.set(url, item);
          historyAdded++;
          dirty = true;
        }
      }

      if (historyAdded > 0 || historyMerged > 0) {
        data.history.sort((a, b) => (b.visitedAt || 0) - (a.visitedAt || 0));
        if (data.history.length > HISTORY_MAX) data.history.length = HISTORY_MAX;
      }

      if (dirty) save();
      return {
        bookmarksAdded,
        bookmarksSkipped,
        bookmarksConflicts,
        historyAdded,
        historyMerged,
        historySkipped,
        totalBookmarks: data.bookmarks.length,
        totalHistory: data.history.length,
      };
    },

    // ---- v1.3.16 Cached Google Profile Badge (public avatar/name/email detected from live Google/YouTube pages)
    getGoogleProfile() {
      return { ...data.googleProfile };
    },

    setGoogleProfile(patch = {}) {
      const next = normalizeGoogleProfile({
        ...(patch && typeof patch === "object" ? patch : {}),
        updatedAt: Date.now(),
      });
      const prev = data.googleProfile || normalizeGoogleProfile(null);
      const changed = prev.signedIn !== next.signedIn
        || prev.name !== next.name
        || prev.email !== next.email
        || prev.avatarUrl !== next.avatarUrl;
      data.googleProfile = next;
      if (changed) save(); // rare (sign-in / sign-out), so it stays an immediate write
      return { ...data.googleProfile };
    },

    // ---- Downloads
    getDownloads() {
      return { items: data.downloads.slice() };
    },

    recordDownload(entry, { isPrivate = false } = {}) {
      if (isPrivate || entry?.private === true) return null;
      const name = cleanText(entry?.name || "", 200);
      if (!name) throw httpErr("download name is required");
      const id = cleanText(entry?.id || "", 64) || newId("dl");
      const url = cleanHttpUrl(entry?.url || "", 8192);
      const filePath = cleanText(entry?.path || "", 1024);
      const state = ["started", "progress", "paused", "resumed", "done", "failed", "canceled"].includes(entry?.state) ? entry.state : "started";
      const receivedBytes = Math.max(0, Number(entry?.receivedBytes) || 0);
      const totalBytes = Math.max(0, Number(entry?.totalBytes) || 0);
      const dangerous = Boolean(entry?.dangerous);
      const now = Date.now();
      const idx = data.downloads.findIndex((d) => d.id === id);
      let item;
      let prevState = null;
      if (idx >= 0) {
        const prev = data.downloads[idx];
        prevState = prev.state;
        item = {
          ...prev,
          name: name || prev.name,
          url: url || prev.url,
          path: filePath || prev.path,
          state,
          receivedBytes: receivedBytes || prev.receivedBytes,
          totalBytes: totalBytes || prev.totalBytes,
          dangerous: dangerous || prev.dangerous,
          finishedAt: ["done", "failed", "canceled"].includes(state) ? now : prev.finishedAt,
        };
        data.downloads[idx] = item;
      } else {
        item = { id, name, url, path: filePath, state, receivedBytes, totalBytes, dangerous, startedAt: now, finishedAt: null };
        data.downloads.unshift(item);
        if (data.downloads.length > DOWNLOADS_MAX) data.downloads.length = DOWNLOADS_MAX;
      }
      // v2.4.2 (DAT-07): only a new download or a state change (paused / resumed / done / failed / canceled) is written;
      // progress ticks stay in memory (the next real write or flush() carries the latest bytes)
      if (idx < 0 || (state !== prevState && DOWNLOAD_PERSIST_STATES.includes(state))) save();
      else dirty = true;
      return item;
    },

    deleteDownloads({ id = null, sinceMs = null, all = false } = {}) {
      const before = data.downloads.length;
      if (id) data.downloads = data.downloads.filter((d) => d.id !== id);
      else if (all || sinceMs === 0) data.downloads = [];
      else if (Number.isFinite(Number(sinceMs)) && Number(sinceMs) > 0) data.downloads = data.downloads.filter((d) => (d.startedAt || 0) < Number(sinceMs));
      else data.downloads = [];
      if (data.downloads.length !== before) save();
      return { removed: before - data.downloads.length, remaining: data.downloads.length };
    },

    // ---- Settings, Per-Site Zoom & Site Permissions
    getSettings() {
      return {
        settings: { ...data.settings },
        siteZoom: { ...data.siteZoom },
        sitePermissions: JSON.parse(JSON.stringify(data.sitePermissions)),
      };
    },

    updateSettings(patch = {}) {
      if (!patch || typeof patch !== "object") throw httpErr("settings patch must be an object");
      const rawSettings = patch.settings && typeof patch.settings === "object" ? patch.settings : patch;
      data.settings = normalizeBrowserSettings(rawSettings, data.settings);
      if ("siteZoom" in patch) data.siteZoom = normalizeSiteZoom(patch.siteZoom, data.siteZoom);
      if ("sitePermissions" in patch) data.sitePermissions = normalizeSitePermissions(patch.sitePermissions, data.sitePermissions);
      save();
      return this.getSettings();
    },
  };
}
