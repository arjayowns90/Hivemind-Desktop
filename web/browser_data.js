// v1.3.0 Everyday Chrome parity UI & data store controller for #view-browser:
// Bookmarks bar, Star popover (Ctrl+D), Omnibox autocomplete dropdown, History drawer (Ctrl+H),
// Downloads drawer (Ctrl+J) with live Pause/Resume/Cancel & risky-download confirm,
// Browser Settings & Clear Browsing Data drawer, Find bar (Ctrl+F), and View Source viewer (Ctrl+U).
import { SEARCH_ENGINES, DEFAULT_HOMEPAGE, rankOmniboxSuggestions } from "./address_bar.js";
import { hostOf, faviconSrc } from "./browser_strip.js";

export { DEFAULT_HOMEPAGE };

const DEFAULT_SETTINGS = Object.freeze({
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

const fmtBytes = (n) => {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  if (v < 1024 ** 3) return `${(v / (1024 * 1024)).toFixed(1)} MB`;
  return `${(v / 1024 ** 3).toFixed(2)} GB`;
};

const dayBucket = (ts, now = Date.now()) => {
  const d0 = new Date(now); d0.setHours(0, 0, 0, 0);
  const startToday = d0.getTime();
  const startYesterday = startToday - 86_400_000;
  if ((Number(ts) || 0) >= startToday) return "Today";
  if ((Number(ts) || 0) >= startYesterday) return "Yesterday";
  return "Older";
};

const fmtTime = (ts) => {
  try { return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }); }
  catch { return ""; }
};

/**
 * Pure helper to group history rows by Today / Yesterday / Older.
 */
export function groupHistoryByDay(items, now = Date.now()) {
  const groups = { Today: [], Yesterday: [], Older: [] };
  for (const it of items || []) groups[dayBucket(it.visitedAt, now)].push(it);
  return Object.entries(groups).filter(([, list]) => list.length > 0);
}

/**
 * Create the Chrome-parity data & drawer controller attached to a Browser panel root.
 */
/** v2.4.2 (DAT-07): download states sent to the server (and so to disk); "progress" ticks stay client-side. */
export const PERSISTED_DOWNLOAD_STATES = Object.freeze(["started", "paused", "resumed", "done", "failed", "canceled"]);
export const shouldPersistDownload = (state) => PERSISTED_DOWNLOAD_STATES.includes(state || "started");
/** How long a page's visits wait for the matching "loaded" / "title" visit before one history POST goes out. */
export const VISIT_COALESCE_MS = 400;

/**
 * v2.4.2 (DAT-07): coalesce rapid visits of the same URL (a page load reports its title, then "loaded"). push() resolves
 * the LAST visit of a burst with the merged { url, title, favicon } and every earlier one with null.
 */
export function createVisitCoalescer({ delayMs = VISIT_COALESCE_MS, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  const pending = new Map(); // url -> { visit, resolve, timer }
  return {
    push(v) {
      const url = String(v?.url || "");
      const prev = pending.get(url);
      if (prev) { clearTimer(prev.timer); prev.resolve(null); }
      const visit = { url, title: v?.title || prev?.visit.title || "", favicon: v?.favicon || prev?.visit.favicon || "" };
      return new Promise((resolve) => {
        const timer = setTimer(() => { pending.delete(url); resolve(visit); }, delayMs);
        pending.set(url, { visit, resolve, timer });
      });
    },
    get size() { return pending.size; },
  };
}

export function createBrowserData(root, {
  api, apiPatch, apiDelete, withToken, esc, toast, native = null, pickFolder = null,
  getTabs, getActiveTab, onNavigate, onOpenTab, onSwitchTab, onDownloadAction, onSettingsApplied, onFind, onOverlayChange, onDownloadsChange, onPositionOmnibox,
  onFolderMenu = null,
}) {
  let history = [];
  let bookmarks = [];
  let folders = [];
  let downloads = [];
  let pendingConfirms = new Map(); // id -> { id, name, url, path, totalBytes, dangerous, tabId }
  let settings = { ...DEFAULT_SETTINGS };
  let siteZoom = {};
  let sitePermissions = {};
  let loaded = false;

  // DOM mounts. v2.3 (MNU-07): .br-omnibox / .br-pop / .br-find are in-flow rows of .br-center and .br-drawer is an
  // in-flow column of .br-mid, so the stage shrinks beside them and the live page never freezes under them.
  const bbar = root.querySelector(".br-bbar");
  const omnibox = root.querySelector(".br-omnibox");
  const pop = root.querySelector(".br-pop");
  const drawer = root.querySelector(".br-drawer");
  const findBar = root.querySelector(".br-find");
  const urlInput = root.querySelector(".br-url");

  let activeDrawer = null; // null | "history" | "downloads" | "settings" | "source"
  let activePop = null; // null | "bookmark" | "folder:<name>"
  let omniItems = [];
  let omniIndex = -1;
  let historyQuery = "";
  let viewSourceText = "";
  let viewSourceUrl = "";

  const reqPatch = (path, body) => (typeof apiPatch === "function" ? apiPatch(path, body) : api(path, body, "PATCH"));
  const reqDelete = (path) => (typeof apiDelete === "function" ? apiDelete(path) : api(path, undefined, "DELETE"));

  function notifyOverlay() {
    const anyOpen = Boolean(activeDrawer || activePop || !omnibox.hidden || !findBar.hidden);
    onOverlayChange?.(anyOpen);
  }

  function closeAllOverlays({ keepFind = false } = {}) {
    activeDrawer = null; activePop = null;
    drawer.hidden = true; drawer.innerHTML = "";
    pop.hidden = true; pop.innerHTML = "";
    hideOmnibox();
    if (!keepFind) { findBar.hidden = true; }
    notifyOverlay();
  }

  function syncNativeConfig() {
    if (!native?.invoke) return;
    native.invoke("browser_native_configure", {
      trackingPrevention: settings.trackingPrevention,
      downloadsDir: settings.downloadsDir,
      askDownloadConfirm: settings.askDownloadConfirm,
      popupPolicy: settings.popupPolicy,
      pageBarDocking: settings.pageBarDocking !== false,
      sitePermissions,
    }).catch(() => {});
  }

  async function loadAll() {
    try {
      const [h, b, d, s] = await Promise.all([
        api("/api/browser-data/history?limit=300").catch(() => ({ items: [] })),
        api("/api/browser-data/bookmarks").catch(() => ({ bookmarks: [], folders: [] })),
        api("/api/browser-data/downloads").catch(() => ({ items: [] })),
        api("/api/browser-data/settings").catch(() => ({ settings: DEFAULT_SETTINGS, siteZoom: {}, sitePermissions: {} })),
      ]);
      history = Array.isArray(h?.items) ? h.items : [];
      bookmarks = Array.isArray(b?.bookmarks) ? b.bookmarks : [];
      folders = Array.isArray(b?.folders) ? b.folders : [];
      downloads = Array.isArray(d?.items) ? d.items : [];
      settings = { ...DEFAULT_SETTINGS, ...(s?.settings || {}) };
      siteZoom = { ...(s?.siteZoom || {}) };
      sitePermissions = { ...(s?.sitePermissions || {}) };
      loaded = true;
      renderBookmarksBar();
      syncNativeConfig();
      onSettingsApplied?.(settings);
    } catch { /* offline / mocked unit test */ }
  }

  // ---- Bookmarks helpers
  const findBookmarkByUrl = (url) => {
    const u = String(url || "").trim();
    return u ? bookmarks.find((b) => b.url === u) || null : null;
  };

  function renderBookmarksBar() {
    if (!bbar) return;
    const show = Boolean(settings.showBookmarksBar);
    bbar.hidden = !show;
    if (!show) { bbar.innerHTML = ""; return; }
    const rootItems = bookmarks.filter((b) => !b.folder);
    const folderMap = new Map();
    for (const b of bookmarks) {
      if (!b.folder) continue;
      const top = b.folder.split("/")[0];
      if (!folderMap.has(top)) folderMap.set(top, []);
      folderMap.get(top).push(b);
    }
    if (!rootItems.length && !folderMap.size) {
      bbar.innerHTML = '<span class="br-bbar-empty">No bookmarks yet — press Ctrl+D or open ••• › Bookmark to save a page</span>';
      return;
    }
    const chips = [
      ...[...folderMap.entries()].map(([name, list]) =>
        `<button type="button" class="br-bchip folder" data-bm-folder="${esc(name)}" title="${esc(name)} (${list.length})">📁 <span>${esc(name)}</span></button>`),
      ...rootItems.map((b) => {
        const fav = b.favicon ? faviconSrc(b.favicon, withToken) : "";
        const ico = fav ? `<img src="${esc(fav)}" alt="" referrerpolicy="no-referrer">` : "★";
        const tip = `${b.title} — ${b.url}${b.conflict ? ` (${b.conflict}${b.conflictSource ? ` · ${b.conflictSource}` : ""})` : ""}`;
        const badge = b.conflict ? `<span class="bi-conflict" style="margin-left:4px">${esc(b.conflict)}</span>` : "";
        return `<button type="button" class="br-bchip" data-bm-id="${esc(b.id)}" data-bm-url="${esc(b.url)}" title="${esc(tip)}">${ico}<span>${esc(b.title || hostOf(b.url) || b.url)}</span>${badge}</button>`;
      }),
    ];
    bbar.innerHTML = chips.join("");
  }

  async function deleteBookmark(id) {
    try {
      await reqDelete(`/api/browser-data/bookmarks/${encodeURIComponent(id)}`);
      bookmarks = bookmarks.filter((b) => b.id !== id);
      folders = [...new Set(bookmarks.map((b) => b.folder).filter(Boolean))].sort();
      renderBookmarksBar();
      closeAllOverlays({ keepFind: true });
      toast("Bookmark removed", { ms: 1400 });
      onSettingsApplied?.(settings);
    } catch (err) { toast(err.message || "Could not remove bookmark", { error: true }); }
  }

  /** Flat menu items for a bookmark folder (the mirrored DOM menu draws them over a playing page without a freeze). */
  function folderMenuItems(list) {
    if (!list.length) return [{ label: "Empty folder", disabled: true }];
    return [
      ...list.map((b) => ({ label: b.title || hostOf(b.url) || b.url, icon: "★", title: b.url, action: () => onNavigate?.(b.url) })),
      "-",
      { label: "Delete a bookmark", icon: "×", submenu: list.map((b) => ({ label: b.title || hostOf(b.url) || b.url, danger: true, action: () => deleteBookmark(b.id) })) },
    ];
  }

  function openFolderPopover(folderName, anchorEl) {
    const key = `folder:${folderName}`;
    if (activePop === key && !pop.hidden) { closeAllOverlays({ keepFind: true }); return; }
    closeAllOverlays({ keepFind: true });
    const list = bookmarks.filter((b) => b.folder === folderName || b.folder.startsWith(`${folderName}/`));
    if (typeof onFolderMenu === "function" && onFolderMenu(folderMenuItems(list), anchorEl)) return;
    activePop = key;
    pop.className = "br-pop br-pop-folder";
    pop.innerHTML = `
      <div class="br-pop-head"><span>📁 ${esc(folderName)}</span><button type="button" class="br-pop-x" data-brd="close-pop">×</button></div>
      <div class="br-pop-list">${list.length ? list.map((b) => `
        <div class="br-pop-row">
          <button type="button" class="br-pop-link" data-bm-open="${esc(b.url)}" title="${esc(b.url)}">${esc(b.title || hostOf(b.url))}${b.conflict ? ` <span class="bi-conflict">${esc(b.conflict)}</span>` : ""}</button>
          <button type="button" class="br-pop-del" data-bm-del="${esc(b.id)}" title="Delete">×</button>
        </div>`).join("") : '<div class="br-empty">Empty folder</div>'}
      </div>`;
    pop.hidden = false; // in-flow row above the stage (no absolute placement)
    notifyOverlay();
  }

  function openBookmarkPopover() {
    const tab = getActiveTab();
    if (!tab?.url || !/^https?:\/\//i.test(tab.url)) { toast("Open a web page first to bookmark it", { ms: 1800 }); return; }
    if (activePop === "bookmark" && !pop.hidden) { closeAllOverlays({ keepFind: true }); return; }
    closeAllOverlays({ keepFind: true });
    activePop = "bookmark";
    const existing = findBookmarkByUrl(tab.url);
    pop.className = "br-pop br-pop-bm";
    pop.innerHTML = `
      <div class="br-pop-head"><span>${existing ? "Edit bookmark" : "Bookmark this page"}</span><button type="button" class="br-pop-x" data-brd="close-pop">×</button></div>
      <form class="br-bm-form">
        <label>Name<input type="text" name="title" value="${esc(existing?.title || tab.title || hostOf(tab.url) || tab.url)}" required maxlength="200"></label>
        <label>Folder<input type="text" name="folder" list="brBmFolders" value="${esc(existing?.folder || "")}" placeholder="Bookmarks bar (leave blank)" maxlength="120">
          <datalist id="brBmFolders">${folders.map((f) => `<option value="${esc(f)}">`).join("")}</datalist>
        </label>
        <div class="br-pop-actions">
          ${existing ? `<button type="button" class="br-btn danger" data-bm-remove="${esc(existing.id)}">Remove</button>` : ""}
          <button type="submit" class="br-btn accent">${existing ? "Save" : "Done"}</button>
        </div>
      </form>`;
    pop.hidden = false;
    pop.querySelector("input[name=title]")?.focus();
    notifyOverlay();
  }

  async function saveBookmarkFromForm(form) {
    const tab = getActiveTab(); if (!tab?.url) return;
    const title = form.title.value.trim() || tab.title || tab.url;
    const folder = form.folder.value.trim();
    const existing = findBookmarkByUrl(tab.url);
    try {
      if (existing) {
        const res = await reqPatch(`/api/browser-data/bookmarks/${encodeURIComponent(existing.id)}`, { title, folder });
        if (res?.bookmark) bookmarks = bookmarks.map((b) => (b.id === existing.id ? res.bookmark : b));
      } else {
        const res = await api("/api/browser-data/bookmarks", { title, url: tab.url, folder, favicon: tab.favicon || "" });
        if (res?.bookmark) bookmarks = [...bookmarks.filter((b) => b.id !== res.bookmark.id), res.bookmark];
      }
      folders = [...new Set(bookmarks.map((b) => b.folder).filter(Boolean))].sort();
      renderBookmarksBar();
      closeAllOverlays({ keepFind: true });
      toast(existing ? "Bookmark updated" : "★ Bookmarked", { ms: 1500 });
      onSettingsApplied?.(settings);
    } catch (e) { toast(e.message || "Could not save bookmark", { error: true }); }
  }

  // ---- Omnibox autocomplete dropdown
  function hideOmnibox() {
    omniItems = []; omniIndex = -1;
    if (omnibox) { omnibox.hidden = true; omnibox.innerHTML = ""; }
  }

  function updateOmnibox(rawQuery) {
    if (!omnibox) return;
    const q = String(rawQuery || "").trim();
    const tab = getActiveTab();
    const ranked = q ? rankOmniboxSuggestions(q, { tabs: getTabs()?.tabs || [], bookmarks, history, activeTabId: tab?.id, limit: 7 }) : [];
    const engLabel = settings.searchEngine === "custom" ? "the web" : (SEARCH_ENGINES[settings.searchEngine]?.label || "Google");
    omniItems = q ? [...ranked, { kind: "search", url: q, title: `Search ${engLabel} for "${q}"` }] : [];
    omniIndex = -1;
    if (!omniItems.length) {
      if (!omnibox.hidden) { hideOmnibox(); notifyOverlay(); }
      return;
    }
    const badge = { tab: "Switch to tab", bookmark: "★", history: "🕒", search: "🔍" };
    omnibox.innerHTML = omniItems.map((it, i) => `
      <div class="br-omni-item${i === omniIndex ? " sel" : ""}" role="option" aria-selected="${i === omniIndex}" data-omni-i="${i}">
        <span class="br-omni-tag ${it.kind}">${badge[it.kind] || ""}</span>
        <span class="br-omni-title">${esc(it.title)}</span>
        <span class="br-omni-url">${it.kind === "search" ? "" : esc(it.url)}</span>
      </div>`).join("");
    omnibox.hidden = false;
    onPositionOmnibox?.(omnibox);
    notifyOverlay();
  }

  function handleOmniboxKey(e) {
    if (omnibox.hidden || !omniItems.length) return false;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      omniIndex = e.key === "ArrowDown" ? (omniIndex + 1) % omniItems.length : (omniIndex - 1 + omniItems.length) % omniItems.length;
      for (const el of omnibox.querySelectorAll(".br-omni-item")) {
        const on = Number(el.dataset.omniI) === omniIndex;
        el.classList.toggle("sel", on); el.setAttribute("aria-selected", String(on));
      }
      if (omniItems[omniIndex]?.url) urlInput.value = omniItems[omniIndex].url;
      return true;
    }
    if (e.key === "Enter" && omniIndex >= 0 && omniItems[omniIndex]) {
      e.preventDefault();
      pickOmniboxItem(omniItems[omniIndex]);
      return true;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      hideOmnibox();
      notifyOverlay();
      return true;
    }
    return false;
  }

  function pickOmniboxItem(it) {
    hideOmnibox(); notifyOverlay();
    if (!it) return;
    if (it.kind === "tab" && it.tabId) onSwitchTab?.(it.tabId);
    else onNavigate?.(it.url);
  }

  // ---- Drawers: History, Downloads, Settings, View Source
  function renderDrawer() {
    if (!activeDrawer) { drawer.hidden = true; drawer.innerHTML = ""; notifyOverlay(); return; }
    drawer.hidden = false;
    if (activeDrawer === "history") {
      const needle = historyQuery.trim().toLowerCase();
      const filtered = needle ? history.filter((h) => h.url.toLowerCase().includes(needle) || (h.title || "").toLowerCase().includes(needle)) : history;
      const groups = groupHistoryByDay(filtered);
      drawer.innerHTML = `
        <div class="br-dr-head">
          <h3>History</h3>
          <div class="br-dr-acts">
            <button type="button" class="br-btn" data-brd="open-clear">Clear browsing data…</button>
            <button type="button" class="br-pop-x" data-brd="close-drawer">×</button>
          </div>
        </div>
        <div class="br-dr-search"><input type="search" class="br-hist-q" placeholder="Search history…" value="${esc(historyQuery)}"></div>
        <div class="br-dr-body">
          ${groups.length ? groups.map(([label, list]) => `
            <div class="br-dr-sec">${esc(label)}</div>
            ${list.slice(0, 120).map((h) => `
              <div class="br-dr-row">
                <button type="button" class="br-dr-link" data-hist-open="${esc(h.url)}" title="${esc(h.url)}">
                  <span class="br-dr-t">${esc(h.title || hostOf(h.url) || h.url)}</span>
                  <span class="br-dr-u">${esc(hostOf(h.url) || h.url)} · ${esc(fmtTime(h.visitedAt))}</span>
                </button>
                <button type="button" class="br-pop-del" data-hist-del="${esc(h.id)}" title="Remove">×</button>
              </div>`).join("")}`).join("") : '<div class="br-empty">No matching browsing history</div>'}
        </div>`;
      const inp = drawer.querySelector(".br-hist-q");
      if (inp) { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); }
    } else if (activeDrawer === "downloads") {
      const confirms = [...pendingConfirms.values()];
      drawer.innerHTML = `
        <div class="br-dr-head">
          <h3>Downloads</h3>
          <div class="br-dr-acts">
            <button type="button" class="br-btn" data-brd="clear-downloads" ${downloads.length ? "" : "disabled"}>Clear list</button>
            <button type="button" class="br-pop-x" data-brd="close-drawer">×</button>
          </div>
        </div>
        <div class="br-dr-body">
          ${confirms.map((c) => `
            <div class="br-dl-warn" data-dl-confirm="${esc(c.id)}">
              <div class="br-dl-wtitle">${c.dangerous ? "⚠ Dangerous file download" : "Confirm download"}: <strong>${esc(c.name)}</strong></div>
              <div class="br-dl-wurl">${esc(c.url || "")}${c.totalBytes ? ` (${fmtBytes(c.totalBytes)})` : ""}</div>
              <div class="br-dl-wacts">
                <button type="button" class="br-btn danger" data-dl-act="reject" data-dl-id="${esc(c.id)}">Discard</button>
                <button type="button" class="br-btn accent" data-dl-act="approve" data-dl-id="${esc(c.id)}">Keep anyway</button>
              </div>
            </div>`).join("")}
          ${downloads.length ? downloads.map((d) => {
            const pct = d.totalBytes > 0 ? Math.min(100, Math.round((d.receivedBytes / d.totalBytes) * 100)) : (d.state === "done" ? 100 : 0);
            const activeDl = d.state === "started" || d.state === "progress" || d.state === "resumed";
            const paused = d.state === "paused";
            return `
              <div class="br-dl-item" data-dl-row="${esc(d.id)}">
                <div class="br-dl-top">
                  <span class="br-dl-name" title="${esc(d.path || d.name)}">${esc(d.name)}</span>
                  <span class="br-dl-state ${esc(d.state)}">${esc(d.state === "done" ? "Done" : d.state === "paused" ? "Paused" : d.state === "canceled" ? "Canceled" : d.state === "failed" ? "Failed" : `${pct}%`)}</span>
                </div>
                ${(activeDl || paused) ? `<div class="br-dl-bar"><i style="width:${pct}%"></i></div>` : ""}
                <div class="br-dl-meta">${fmtBytes(d.receivedBytes)}${d.totalBytes ? ` / ${fmtBytes(d.totalBytes)}` : ""}</div>
                <div class="br-dl-acts">
                  ${activeDl && native ? `<button type="button" class="br-btn" data-dl-act="pause" data-dl-id="${esc(d.id)}">Pause</button>` : ""}
                  ${paused && native ? `<button type="button" class="br-btn" data-dl-act="resume" data-dl-id="${esc(d.id)}">Resume</button>` : ""}
                  ${(activeDl || paused) && native ? `<button type="button" class="br-btn danger" data-dl-act="cancel" data-dl-id="${esc(d.id)}">Cancel</button>` : ""}
                  ${d.state === "done" && d.path ? `<button type="button" class="br-btn" data-dl-open="${esc(d.path)}" data-dl-mode="open">Open</button><button type="button" class="br-btn" data-dl-open="${esc(d.path)}" data-dl-mode="reveal">Show in folder</button>` : ""}
                </div>
              </div>`;
          }).join("") : (!confirms.length ? '<div class="br-empty">No downloads yet</div>' : "")}
        </div>`;
    } else if (activeDrawer === "settings") {
      const permRows = Object.entries(sitePermissions).flatMap(([origin, kinds]) =>
        Object.entries(kinds || {}).map(([kind, val]) => ({ origin, kind, val })));
      drawer.innerHTML = `
        <div class="br-dr-head">
          <h3>Browser Settings</h3>
          <button type="button" class="br-pop-x" data-brd="close-drawer">×</button>
        </div>
        <div class="br-dr-body br-set-body">
          <form class="br-set-form">
            <label>Default search engine
              <select name="searchEngine">
                ${Object.values(SEARCH_ENGINES).map((e) => `<option value="${e.id}" ${settings.searchEngine === e.id ? "selected" : ""}>${esc(e.label)}</option>`).join("")}
                <option value="custom" ${settings.searchEngine === "custom" ? "selected" : ""}>Custom (%s)</option>
              </select>
            </label>
            <label class="br-custom-eng" ${settings.searchEngine === "custom" ? "" : "hidden"}>Custom search URL (use %s for query)
              <input type="text" name="customSearchUrl" value="${esc(settings.customSearchUrl)}" placeholder="https://example.com/search?q=%s">
            </label>
            <label>Homepage URL<input type="text" name="homepage" value="${esc(settings.homepage)}" placeholder="${esc(DEFAULT_HOMEPAGE)}"></label>
            <label>New-tab URL<input type="text" name="newTabUrl" value="${esc(settings.newTabUrl)}" placeholder="${esc(DEFAULT_HOMEPAGE)}"></label>
            <label class="br-chk"><input type="checkbox" name="showBookmarksBar" ${settings.showBookmarksBar ? "checked" : ""}> Show Bookmarks Bar</label>
            <label class="br-chk"><input type="checkbox" name="perSiteZoom" ${settings.perSiteZoom ? "checked" : ""}> Remember zoom level per website (25%–500%)</label>
            <label class="br-chk"><input type="checkbox" name="pageBarDocking" ${settings.pageBarDocking !== false ? "checked" : ""}> Page bar docking grips (drag webpage top bar &amp; sidebars to dock)</label>
            <label>Downloads folder
              <span class="br-dir-row">
                <input type="text" name="downloadsDir" value="${esc(settings.downloadsDir)}" placeholder="System Downloads folder">
                ${pickFolder ? '<button type="button" class="br-btn" data-brd="pick-dl-dir">Browse…</button>' : ""}
              </span>
            </label>
            <label class="br-chk"><input type="checkbox" name="askDownloadConfirm" ${settings.askDownloadConfirm ? "checked" : ""}> Ask before saving every download</label>
            <label>Tracking prevention
              <select name="trackingPrevention">
                ${[["none", "Off (Best compatibility)"], ["basic", "Basic"], ["balanced", "Balanced"], ["strict", "Strict"]].map(([v, l]) => `<option value="${v}" ${settings.trackingPrevention === v ? "selected" : ""}>${l}</option>`).join("")}
              </select>
            </label>
            <label>Pop-up policy
              <select name="popupPolicy">
                ${[["signin_only", "Sign-in & sized pop-ups"], ["allow", "Allow pop-ups"], ["block", "Block pop-ups (OAuth sign-in still works)"]].map(([v, l]) => `<option value="${v}" ${settings.popupPolicy === v ? "selected" : ""}>${l}</option>`).join("")}
              </select>
            </label>
            <div class="br-set-acts">
              <button type="submit" class="br-btn accent">Save settings</button>
              <label class="br-btn br-import-btn">Import Bookmarks (HTML / JSON)<input type="file" accept=".html,.htm,.json,text/html,application/json" hidden data-brd="import-bm"></label>
            </div>
          </form>
          <div class="br-dr-sec">Site Permissions</div>
          <div class="br-perms">
            ${permRows.length ? permRows.map((p) => `
              <div class="br-dr-row">
                <span class="br-dr-t">${esc(p.origin)} · <em>${esc(p.kind)}</em> (${esc(p.val)})</span>
                <button type="button" class="br-pop-del" data-perm-del="${esc(p.origin)}" data-perm-kind="${esc(p.kind)}" title="Reset">×</button>
              </div>`).join("") : '<div class="br-empty">No custom site permissions saved</div>'}
          </div>
          <div class="br-dr-sec">Clear Browsing Data (Browser profile only)</div>
          <form class="br-clear-form">
            <label>Time range
              <select name="range">
                <option value="hour">Last hour</option>
                <option value="day">Last 24 hours</option>
                <option value="week">Last 7 days</option>
                <option value="all" selected>All time</option>
              </select>
            </label>
            <div class="br-clear-chks">
              <label class="br-chk"><input type="checkbox" name="history" checked> Browsing history</label>
              <label class="br-chk"><input type="checkbox" name="downloads" checked> Download history</label>
              <label class="br-chk"><input type="checkbox" name="cache" checked> Cached images &amp; files</label>
              <label class="br-chk"><input type="checkbox" name="cookies"> Cookies &amp; site sign-ins</label>
              <label class="br-chk"><input type="checkbox" name="storage"> Site storage</label>
            </div>
            <button type="submit" class="br-btn danger">Clear data</button>
          </form>
        </div>`;
    } else if (activeDrawer === "source") {
      drawer.innerHTML = `
        <div class="br-dr-head">
          <h3>Page Source</h3>
          <div class="br-dr-acts">
            <button type="button" class="br-btn" data-brd="copy-source">Copy</button>
            <button type="button" class="br-pop-x" data-brd="close-drawer">×</button>
          </div>
        </div>
        <div class="br-dr-body">
          <div class="br-src-url">${esc(viewSourceUrl)}</div>
          <pre class="br-src-pre">${esc(viewSourceText)}</pre>
        </div>`;
    }
    notifyOverlay();
  }

  function openDrawer(kind) {
    if (activeDrawer === kind && !drawer.hidden) { closeAllOverlays({ keepFind: true }); return; }
    closeAllOverlays({ keepFind: true });
    activeDrawer = kind;
    renderDrawer();
  }

  function openSource(url, text) {
    viewSourceUrl = url || ""; viewSourceText = String(text || "").slice(0, 512 * 1024);
    closeAllOverlays({ keepFind: true });
    activeDrawer = "source";
    renderDrawer();
  }

  function openFind() {
    if (!findBar) return;
    findBar.hidden = false;
    const inp = findBar.querySelector("input");
    if (inp) { inp.focus(); inp.select(); }
    notifyOverlay();
  }

  function closeFind() {
    if (!findBar) return;
    findBar.hidden = true;
    onFind?.("", false);
    notifyOverlay();
  }

  // ---- Event wiring
  bbar?.addEventListener("click", (e) => {
    const fBtn = e.target.closest("[data-bm-folder]");
    if (fBtn) { openFolderPopover(fBtn.dataset.bmFolder, fBtn); return; }
    const bBtn = e.target.closest("[data-bm-url]");
    if (bBtn) onNavigate?.(bBtn.dataset.bmUrl);
  });

  omnibox?.addEventListener("mousedown", (e) => {
    const row = e.target.closest("[data-omni-i]");
    if (!row) return;
    e.preventDefault();
    pickOmniboxItem(omniItems[Number(row.dataset.omniI)]);
  });

  pop?.addEventListener("click", async (e) => {
    if (e.target.closest('[data-brd="close-pop"]')) { closeAllOverlays({ keepFind: true }); return; }
    const openBtn = e.target.closest("[data-bm-open]");
    if (openBtn) { closeAllOverlays({ keepFind: true }); onNavigate?.(openBtn.dataset.bmOpen); return; }
    const delBtn = e.target.closest("[data-bm-del], [data-bm-remove]");
    if (delBtn) await deleteBookmark(delBtn.dataset.bmDel || delBtn.dataset.bmRemove);
  });
  pop?.addEventListener("submit", (e) => {
    if (e.target.matches(".br-bm-form")) { e.preventDefault(); saveBookmarkFromForm(e.target); }
  });

  drawer?.addEventListener("input", (e) => {
    if (e.target.matches(".br-hist-q")) { historyQuery = e.target.value; renderDrawer(); }
    if (e.target.matches('select[name="searchEngine"]')) {
      const cust = drawer.querySelector(".br-custom-eng");
      if (cust) cust.hidden = e.target.value !== "custom";
    }
  });
  drawer?.addEventListener("change", async (e) => {
    if (e.target.matches('[data-brd="import-bm"]')) {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const content = await file.text();
        const res = await api("/api/browser-data/bookmarks/import", { content });
        bookmarks = Array.isArray(res?.bookmarks) ? res.bookmarks : bookmarks;
        folders = [...new Set(bookmarks.map((b) => b.folder).filter(Boolean))].sort();
        renderBookmarksBar();
        toast(`Imported ${res?.added || 0} bookmark(s) (${res?.skipped || 0} skipped)`, { ms: 2600 });
      } catch (err) { toast(err.message || "Bookmark import failed", { error: true }); }
      e.target.value = "";
    }
  });
  drawer?.addEventListener("click", async (e) => {
    const act = e.target.closest("[data-brd]")?.dataset.brd;
    if (act === "close-drawer") { closeAllOverlays({ keepFind: true }); return; }
    if (act === "open-clear") { activeDrawer = "settings"; renderDrawer(); drawer.querySelector(".br-clear-form")?.scrollIntoView?.({ behavior: "smooth" }); return; }
    if (act === "copy-source") { try { await navigator.clipboard?.writeText(viewSourceText); toast("Source copied", { ms: 1400 }); } catch { /* */ } return; }
    if (act === "pick-dl-dir" && pickFolder) {
      const chosen = await pickFolder("Select Downloads folder").catch(() => null);
      const inp = drawer.querySelector('input[name="downloadsDir"]');
      if (chosen && inp) inp.value = chosen;
      return;
    }
    if (act === "clear-downloads") {
      try {
        await reqDelete("/api/browser-data/downloads");
        downloads = []; renderDrawer();
      } catch (err) { toast(err.message || "Failed to clear downloads", { error: true }); }
      return;
    }
    const hOpen = e.target.closest("[data-hist-open]");
    if (hOpen) { closeAllOverlays({ keepFind: true }); onOpenTab?.(hOpen.dataset.histOpen); return; }
    const hDel = e.target.closest("[data-hist-del]");
    if (hDel) {
      const id = hDel.dataset.histDel;
      try {
        await reqDelete(`/api/browser-data/history?id=${encodeURIComponent(id)}`);
        history = history.filter((h) => h.id !== id);
        renderDrawer();
      } catch (err) { toast(err.message || "Failed to remove item", { error: true }); }
      return;
    }
    const dlAct = e.target.closest("[data-dl-act]");
    if (dlAct) {
      const id = dlAct.dataset.dlId; const action = dlAct.dataset.dlAct;
      if (action === "approve" || action === "reject") pendingConfirms.delete(id);
      await onDownloadAction?.(id, action);
      onDownloadsChange?.(activeDownloadStats());
      renderDrawer();
      return;
    }
    const dlOpen = e.target.closest("[data-dl-open]");
    if (dlOpen) {
      try { await api("/api/browser-data/downloads/open", { path: dlOpen.dataset.dlOpen, mode: dlOpen.dataset.dlMode }); }
      catch (err) { toast(err.message || "Could not open file", { error: true }); }
      return;
    }
    const permDel = e.target.closest("[data-perm-del]");
    if (permDel) {
      const origin = permDel.dataset.permDel; const kind = permDel.dataset.permKind;
      try {
        const res = await reqPatch("/api/browser-data/settings", { sitePermissions: { [origin]: { [kind]: null } } });
        sitePermissions = res?.sitePermissions || sitePermissions;
        syncNativeConfig(); renderDrawer();
      } catch (err) { toast(err.message || "Could not update permission", { error: true }); }
    }
  });
  drawer?.addEventListener("submit", async (e) => {
    if (e.target.matches(".br-set-form")) {
      e.preventDefault();
      const f = e.target;
      const patch = {
        searchEngine: f.searchEngine.value,
        customSearchUrl: f.customSearchUrl.value.trim(),
        homepage: f.homepage.value.trim(),
        newTabUrl: f.newTabUrl.value.trim(),
        showBookmarksBar: Boolean(f.showBookmarksBar.checked),
        perSiteZoom: Boolean(f.perSiteZoom.checked),
        pageBarDocking: Boolean(f.pageBarDocking?.checked),
        downloadsDir: f.downloadsDir.value.trim(),
        askDownloadConfirm: Boolean(f.askDownloadConfirm.checked),
        trackingPrevention: f.trackingPrevention.value,
        popupPolicy: f.popupPolicy.value,
      };
      try {
        const res = await reqPatch("/api/browser-data/settings", { settings: patch });
        settings = { ...DEFAULT_SETTINGS, ...(res?.settings || patch) };
        renderBookmarksBar();
        syncNativeConfig();
        onSettingsApplied?.(settings);
        toast("Browser settings saved", { ms: 1600 });
      } catch (err) { toast(err.message || "Invalid setting", { error: true }); }
      return;
    }
    if (e.target.matches(".br-clear-form")) {
      e.preventDefault();
      const f = e.target;
      const range = f.range.value;
      const now = Date.now();
      const sinceMs = range === "hour" ? now - 3_600_000 : range === "day" ? now - 86_400_000 : range === "week" ? now - 7 * 86_400_000 : 0;
      const kinds = [];
      for (const k of ["history", "downloads", "cache", "cookies", "storage"]) if (f[k]?.checked) kinds.push(k);
      if (!kinds.length) { toast("Select at least one data type to clear", { ms: 1800 }); return; }
      try {
        if (kinds.includes("history")) {
          await reqDelete(`/api/browser-data/history?sinceMs=${sinceMs}`);
          history = sinceMs === 0 ? [] : history.filter((h) => (h.visitedAt || 0) < sinceMs);
        }
        if (kinds.includes("downloads")) {
          await reqDelete(`/api/browser-data/downloads?sinceMs=${sinceMs}`);
          downloads = sinceMs === 0 ? [] : downloads.filter((d) => (d.startedAt || 0) < sinceMs);
        }
        let nativeCleared = false;
        const needsNative = kinds.some((k) => k === "cache" || k === "cookies" || k === "storage");
        if (native?.invoke) {
          nativeCleared = Boolean(await native.invoke("browser_native_clear_data", { kinds, sinceMs: sinceMs || null }));
        }
        if (needsNative && !nativeCleared) {
          toast(native?.invoke ? "Open a regular (non-private) browser tab first to clear cache, cookies, or site storage" : "Built-in browser is unavailable — cache, cookies, and site storage were not cleared", { error: true, ms: 3400 });
        } else {
          toast("Cleared selected browser data", { ms: 2000 });
        }
        renderDrawer();
      } catch (err) { toast(err.message || "Clear browsing data failed", { error: true }); }
    }
  });

  findBar?.addEventListener("input", (e) => { if (e.target.matches("input")) onFind?.(e.target.value, false); });
  findBar?.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { e.preventDefault(); closeFind(); }
    else if (e.key === "Enter") { e.preventDefault(); onFind?.(e.target.value, Boolean(e.shiftKey)); }
  });
  findBar?.addEventListener("click", (e) => {
    const inp = findBar.querySelector("input");
    if (e.target.closest('[data-find="prev"]')) onFind?.(inp?.value || "", true);
    else if (e.target.closest('[data-find="next"]')) onFind?.(inp?.value || "", false);
    else if (e.target.closest('[data-find="close"]')) closeFind();
  });

  function activeDownloadStats() {
    const activeCount = downloads.filter((d) => d.state === "started" || d.state === "progress" || d.state === "resumed").length;
    const confirmCount = pendingConfirms.size;
    return { activeCount, confirmCount, needsAttention: activeCount > 0 || confirmCount > 0 };
  }

  async function toggleBookmarksBar() {
    const next = !settings.showBookmarksBar;
    settings = { ...settings, showBookmarksBar: next };
    renderBookmarksBar();
    onSettingsApplied?.(settings);
    try {
      const res = await reqPatch("/api/browser-data/settings", { settings: { showBookmarksBar: next } });
      if (res?.settings) settings = { ...DEFAULT_SETTINGS, ...res.settings };
      renderBookmarksBar();
      onSettingsApplied?.(settings);
    } catch { /* keep local toggle */ }
  }

  async function togglePageBarDocking() {
    const next = settings.pageBarDocking === false;
    settings = { ...settings, pageBarDocking: next };
    syncNativeConfig();
    onSettingsApplied?.(settings);
    try {
      const res = await reqPatch("/api/browser-data/settings", { settings: { pageBarDocking: next } });
      if (res?.settings) settings = { ...DEFAULT_SETTINGS, ...res.settings };
      syncNativeConfig();
      onSettingsApplied?.(settings);
    } catch { /* keep local toggle */ }
    return settings.pageBarDocking !== false;
  }

  const visitCoalescer = createVisitCoalescer(); // v2.4.2 (DAT-07)

  return {
    loadAll,
    get loaded() { return loaded; },
    get settings() { return settings; },
    get siteZoom() { return siteZoom; },
    get bookmarks() { return bookmarks; },
    get history() { return history; },
    get downloads() { return downloads; },
    get activeDrawer() { return activeDrawer; },
    get downloadStats() { return activeDownloadStats(); },
    toggleBookmarksBar,
    togglePageBarDocking,
    isBookmarked: (url) => Boolean(findBookmarkByUrl(url)),
    openBookmarkPopover,
    openDrawer,
    openSource,
    openFind,
    closeFind,
    closeAllOverlays,
    updateOmnibox,
    hideOmnibox: () => { if (!omnibox.hidden) { hideOmnibox(); notifyOverlay(); } },
    handleOmniboxKey,
    bookmarkMenu(id) {
      const b = bookmarks.find((x) => x.id === id); if (!b) return null;
      return [
        { label: "Open in new tab", icon: "+", action: () => onOpenTab?.(b.url) },
        { label: "Delete bookmark", icon: "×", danger: true, action: async () => {
          await reqDelete(`/api/browser-data/bookmarks/${encodeURIComponent(id)}`).catch(() => {});
          bookmarks = bookmarks.filter((x) => x.id !== id);
          folders = [...new Set(bookmarks.map((x) => x.folder).filter(Boolean))].sort();
          renderBookmarksBar();
          onSettingsApplied?.(settings);
        } },
      ];
    },
    async recordVisit({ url, title, favicon, isPrivate }) {
      if (isPrivate || !url || !/^https?:\/\//i.test(url)) return;
      // v2.4.2 (DAT-07): a page load's "title" + "loaded" visits of the same URL coalesce into ONE history POST
      const merged = await visitCoalescer.push({ url, title, favicon });
      if (!merged) return; // folded into a newer pending visit of the same page
      try {
        const res = await api("/api/browser-data/history", { url: merged.url, title: merged.title, favicon: merged.favicon, private: false });
        if (res?.item) {
          history = [res.item, ...history.filter((h) => h.id !== res.item.id && h.url !== res.item.url)].slice(0, 5000);
          if (activeDrawer === "history") renderDrawer();
        }
      } catch { /* ignore */ }
    },
    async recordDownloadEvent(ev, { isPrivate }) {
      const id = ev.id || `dl_${Date.now()}`;
      if (ev.kind === "download_confirm") {
        pendingConfirms.set(id, { ...ev, id });
        activeDrawer = "downloads";
        onDownloadsChange?.(activeDownloadStats());
        renderDrawer();
        return;
      }
      const row = {
        id, name: ev.name || "file", url: ev.url || "", path: ev.path || "",
        state: ev.state || "started", receivedBytes: Number(ev.receivedBytes) || 0, totalBytes: Number(ev.totalBytes) || 0,
        dangerous: Boolean(ev.dangerous), startedAt: Date.now(),
      };
      const idx = downloads.findIndex((d) => d.id === id);
      if (idx >= 0) downloads[idx] = { ...downloads[idx], ...row, startedAt: downloads[idx].startedAt };
      else downloads.unshift(row);
      onDownloadsChange?.(activeDownloadStats());
      if (activeDrawer === "downloads") renderDrawer();
      // v2.4.2 (DAT-07): live progress ticks stay in memory for the UI; only start / state changes reach the server
      if (!isPrivate && shouldPersistDownload(row.state)) {
        api("/api/browser-data/downloads", { ...row, private: false }).catch(() => {});
      }
    },
    async saveSiteZoom(host, zoom) {
      if (!settings.perSiteZoom || !host) return;
      const z = Math.round(Number(zoom) * 100) / 100;
      if (z === 1) delete siteZoom[host]; else siteZoom[host] = z;
      reqPatch("/api/browser-data/settings", { siteZoom: { [host]: z === 1 ? null : z } }).catch(() => {});
    },
    getSiteZoom(host) {
      if (!settings.perSiteZoom || !host) return null;
      return siteZoom[host.toLowerCase()] ?? null;
    },
    async recordPermissionPrompt(origin, permission) {
      if (!origin || !permission) return;
      toast(`Site ${origin} requested ${permission} permission — manage in Browser Settings`, { ms: 2800 });
    },
  };
}
