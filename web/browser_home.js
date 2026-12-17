// v1.3.12 Browser New Tab / Home page: hero + live clock, home omnibar, Speed Dial, Local Dev strip, Recent sites.
// Lives INSIDE the existing .br-idle element of web/browser_panel.js (one unified DOM, no native popups, no new
// OS surface). Speed Dial / Recent are plain localStorage lists. Pure helpers are exported for fast Node tests.
// GPU rules (docs/DESIGN_RULES.md): static gradients only, no backdrop-filter / will-change, one clock interval
// that only runs while the page is on screen.

export const HOME_SHORTCUTS_KEY = "hmd_browser_home_shortcuts_v1";
export const HOME_RECENT_KEY = "hmd_browser_home_recent_v1";
export const RECENT_CAP = 8;
export const SHORTCUT_CAP = 24;
export const DEV_SERVERS = Object.freeze(["localhost:3000", "localhost:5173", "localhost:8080", "localhost:1420"]);
export const DEFAULT_SHORTCUTS = Object.freeze([
  { id: "d-google", title: "Google", url: "https://www.google.com" },
  { id: "d-youtube", title: "YouTube", url: "https://www.youtube.com" },
  { id: "d-github", title: "GitHub", url: "https://github.com" },
  { id: "d-reddit", title: "Reddit", url: "https://www.reddit.com" },
  { id: "d-mdn", title: "MDN Web Docs", url: "https://developer.mozilla.org" },
  { id: "d-so", title: "Stack Overflow", url: "https://stackoverflow.com" },
  { id: "d-wiki", title: "Wikipedia", url: "https://www.wikipedia.org" },
].map((s) => Object.freeze(s)));

const LOCAL_RE = /^(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\]|[\w-]+\.localhost)(?::\d+)?$/i;

/** "example.com/docs" -> "https://example.com/docs", "localhost:3000" -> "http://localhost:3000". "" when not a usable site. */
export function normalizeShortcutUrl(raw) {
  let s = String(raw || "").trim();
  if (!s || /\s/.test(s)) return "";
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `${LOCAL_RE.test(s.split("/")[0]) ? "http" : "https"}://${s}`;
  try {
    const u = new URL(s);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    if (u.username || u.password || !u.hostname) return "";
    if (!u.hostname.includes(".") && !LOCAL_RE.test(u.host)) return "";
    const out = u.href;
    return u.pathname === "/" && !u.search && !u.hash ? out.replace(/\/$/, "") : out;
  } catch { return ""; }
}
/** Short domain shown under a card: "https://www.example.com/docs" -> "example.com". */
export function shortDomain(url) {
  try { return new URL(url).host.replace(/^www\./, ""); } catch { return String(url || ""); }
}
export const isLocalUrl = (url) => { try { return LOCAL_RE.test(new URL(url).host); } catch { return false; } };
/** One clean letter for the fallback tile (title first, then the domain). */
export function monogram(title, url) {
  const src = String(title || "").trim() || shortDomain(url);
  const ch = [...src].find((c) => /[\p{L}\p{N}]/u.test(c));
  return ch ? ch.toUpperCase() : "•";
}
/** Stable hue (0-359) per domain, so a monogram tile keeps its colour between restarts. */
export function monogramHue(url) {
  const s = shortDomain(url); let h = 0;
  for (let i = 0; i < s.length; i += 1) h = (h * 31 + s.charCodeAt(i)) % 360;
  return h;
}
export function greetingFor(date) {
  const h = date.getHours();
  return h < 5 ? "Good evening" : h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening";
}
export const formatTime = (d) => d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
export const formatDate = (d) => d.toLocaleDateString([], { weekday: "long", month: "long", day: "numeric" });

const cleanList = (v) => (Array.isArray(v) ? v : []).filter((s) => s && typeof s === "object").map((s) => ({
  id: String(s.id || ""), title: String(s.title || "").slice(0, 80), url: normalizeShortcutUrl(s.url),
})).filter((s) => s.id && s.url);

/** Saved shortcuts, or the defaults when nothing was ever saved (an emptied list stays empty). */
export function readShortcuts(storage) {
  let raw = null; try { raw = storage?.getItem(HOME_SHORTCUTS_KEY); } catch { /* storage blocked */ }
  if (raw == null) return DEFAULT_SHORTCUTS.map((s) => ({ ...s }));
  try { return cleanList(JSON.parse(raw)).slice(0, SHORTCUT_CAP); } catch { return DEFAULT_SHORTCUTS.map((s) => ({ ...s })); }
}
export function writeShortcuts(storage, list) {
  try { storage?.setItem(HOME_SHORTCUTS_KEY, JSON.stringify(cleanList(list).slice(0, SHORTCUT_CAP))); } catch { /* storage blocked */ }
}
/** Add (or, with id, edit) a shortcut. Throws a user-readable Error on a bad address or a full grid. */
export function upsertShortcut(list, { id = "", title = "", url = "" }, makeId = () => `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`) {
  const clean = normalizeShortcutUrl(url);
  if (!clean) throw new Error("That does not look like a web address");
  const name = String(title || "").trim().slice(0, 80) || shortDomain(clean);
  if (id && list.some((s) => s.id === id)) return list.map((s) => (s.id === id ? { ...s, title: name, url: clean } : s));
  if (list.some((s) => s.url === clean)) throw new Error("That shortcut is already on your home page");
  if (list.length >= SHORTCUT_CAP) throw new Error(`Up to ${SHORTCUT_CAP} shortcuts — remove one first`);
  return [...list, { id: makeId(), title: name, url: clean }];
}
export const removeShortcut = (list, id) => list.filter((s) => s.id !== id);

export function readRecent(storage) {
  try {
    const v = JSON.parse(storage?.getItem(HOME_RECENT_KEY) || "[]");
    return (Array.isArray(v) ? v : []).filter((r) => r && /^https?:\/\//i.test(r.url || "")).slice(0, RECENT_CAP)
      .map((r) => ({ url: String(r.url), title: String(r.title || "").slice(0, 120), at: Number(r.at) || 0 }));
  } catch { return []; }
}
export function writeRecent(storage, list) {
  try { if (list.length) storage?.setItem(HOME_RECENT_KEY, JSON.stringify(list.slice(0, RECENT_CAP))); else storage?.removeItem(HOME_RECENT_KEY); } catch { /* storage blocked */ }
}
const originOf = (url) => { try { return new URL(url).origin; } catch { return ""; } };
/** Newest first, one row per site (origin), capped. Private visits and non-web pages are never kept. */
export function addRecent(list, { url, title = "", isPrivate = false }, at = Date.now()) {
  if (isPrivate || !/^https?:\/\//i.test(String(url || ""))) return list;
  const o = originOf(url); if (!o) return list;
  return [{ url: String(url), title: String(title || "").slice(0, 120), at }, ...list.filter((r) => originOf(r.url) !== o)].slice(0, RECENT_CAP);
}

/**
 * el: the .br-idle element. deps: { esc, withToken?, storage?, now?, setIntervalImpl?, clearIntervalImpl?, toast? }.
 * The page builds its own markup into el and keeps the panel's hook elements (.br-idle-sub, .br-resume, .br-mode,
 * .br-note, [data-br-go] chips) so web/browser_panel.js drives them exactly as before.
 */
export function homeMarkup({ esc, globe, nativeToggle }) {
  return `
    <div class="bh-scroll">
      <div class="bh-wrap">
        <header class="bh-hero">
          <div class="br-idle-icon bh-emblem">${globe}</div>
          <div class="bh-clock" aria-live="off"><span class="bh-time"></span><span class="bh-date"></span></div>
          <div class="br-idle-title bh-greet">Built-in Browser</div>
          <div class="br-idle-sub">Open any web page or local dev server — you and every AI model in the hive can see and use it.</div>
        </header>
        <form class="bh-search" role="search" autocomplete="off">
          <span class="bh-search-ico" aria-hidden="true">${globe}</span>
          <input class="bh-q" type="text" spellcheck="false" placeholder="Search Google or type a URL…" aria-label="Search or type a URL">
          <kbd class="bh-kbd" aria-hidden="true">Enter</kbd>
        </form>
        <button type="button" class="br-resume" data-br="resume" hidden></button>
        <section class="bh-sec" aria-label="Shortcuts">
          <div class="bh-sec-head"><span>Shortcuts</span></div>
          <div class="bh-grid"></div>
        </section>
        <section class="bh-sec" aria-label="Local dev servers">
          <div class="bh-sec-head"><span>Local dev</span></div>
          <div class="br-chips bh-dev">${DEV_SERVERS.map((u) => `<button type="button" class="br-chip bh-dev-pill" data-br-go="${esc(u)}"><span class="bh-dot" aria-hidden="true"></span>${esc(u)}</button>`).join("")}</div>
        </section>
        <section class="bh-sec bh-recent" aria-label="Recent sites" hidden>
          <div class="bh-sec-head"><span>Recent</span><button type="button" class="bh-link" data-bh="clear-recent">Clear</button></div>
          <div class="bh-recent-row"></div>
        </section>
      </div>
    </div>
    <footer class="bh-foot">
      <div class="br-note">Runs a hidden Chrome / Edge with its own isolated profile — your personal browser logins, cookies and bookmarks stay untouched.</div>
      ${nativeToggle ? `<button type="button" class="br-mode" data-br="mode"></button>` : ""}
    </footer>
    <div class="bh-modal" hidden>
      <form class="bh-dialog" role="dialog" aria-modal="true" aria-label="Shortcut" autocomplete="off">
        <div class="bh-dialog-title">Add shortcut</div>
        <label class="bh-field"><span>Name</span><input name="title" type="text" maxlength="80" spellcheck="false"></label>
        <label class="bh-field"><span>URL</span><input name="url" type="text" spellcheck="false" placeholder="example.com"></label>
        <div class="bh-err" hidden></div>
        <div class="bh-dialog-btns"><button type="button" class="bh-btn" data-bh="cancel">Cancel</button><button type="submit" class="bh-btn bh-primary">Save</button></div>
      </form>
    </div>`;
}

export function createBrowserHome(el, { esc, go, withToken = null, storage = globalThis.localStorage, now = () => new Date(),
  setIntervalImpl = globalThis.setInterval, clearIntervalImpl = globalThis.clearInterval } = {}) {
  const $ = (s) => el.querySelector(s);
  const grid = $(".bh-grid"); const recentSec = $(".bh-recent"); const recentRow = $(".bh-recent-row");
  const q = $(".bh-q"); const modal = $(".bh-modal"); const dlg = $(".bh-dialog"); const dlgErr = $(".bh-err");
  const timeEl = $(".bh-time"); const dateEl = $(".bh-date"); const greetEl = $(".bh-greet");
  let shortcuts = readShortcuts(storage); let recent = readRecent(storage);
  let editId = ""; let timer = 0; let visible = false; let isPrivate = false;

  const iconSrc = (url) => {
    if (isLocalUrl(url)) return ""; // the favicon proxy refuses private hosts: go straight to the monogram
    const raw = `/api/browser/favicon?url=${encodeURIComponent(`${originOf(url)}/favicon.ico`)}`;
    return typeof withToken === "function" ? withToken(raw) : raw;
  };
  const tile = (title, url) => {
    const src = iconSrc(url);
    return `<span class="bh-ico" style="--bh-hue:${monogramHue(url)}"><span class="bh-mono">${esc(monogram(title, url))}</span>${src ? `<img alt="" loading="lazy" decoding="async" src="${esc(src)}">` : ""}</span>`;
  };
  function renderGrid() {
    grid.innerHTML = shortcuts.map((s) => `
      <div class="bh-card" data-id="${esc(s.id)}">
        <button type="button" class="bh-card-go" data-br-go="${esc(s.url)}" title="${esc(s.url)}">${tile(s.title, s.url)}<span class="bh-card-title">${esc(s.title)}</span><span class="bh-card-host">${esc(shortDomain(s.url))}</span></button>
        <span class="bh-card-acts"><button type="button" class="bh-act" data-bh="edit" data-id="${esc(s.id)}" aria-label="Edit ${esc(s.title)}">✎</button><button type="button" class="bh-act" data-bh="remove" data-id="${esc(s.id)}" aria-label="Remove ${esc(s.title)}">×</button></span>
      </div>`).join("") + (shortcuts.length < SHORTCUT_CAP ? `<button type="button" class="bh-card bh-add" data-bh="add"><span class="bh-ico bh-plus" aria-hidden="true">+</span><span class="bh-card-title">Add shortcut</span></button>` : "");
    hookIcons(grid);
  }
  function renderRecent() {
    recentSec.hidden = isPrivate || !recent.length;
    recentRow.innerHTML = recent.map((r) => `<button type="button" class="bh-recent-item" data-br-go="${esc(r.url)}" title="${esc(r.url)}">${tile(r.title, r.url)}<span class="bh-recent-title">${esc(r.title || shortDomain(r.url))}</span></button>`).join("");
    hookIcons(recentRow);
  }
  // A favicon that fails (offline, 404, refused) is dropped so the clean monogram shows through
  function hookIcons(box) { for (const img of box.querySelectorAll(".bh-ico img")) img.addEventListener("error", () => img.remove(), { once: true }); }
  function tick() {
    const d = now(); const t = formatTime(d); const day = formatDate(d); const g = greetingFor(d);
    if (timeEl.textContent !== t) timeEl.textContent = t;
    if (dateEl.textContent !== day) dateEl.textContent = day;
    if (greetEl.textContent !== g) greetEl.textContent = g;
  }
  function stopClock() { if (timer) { clearIntervalImpl(timer); timer = 0; } }
  function openDialog(id = "") {
    editId = id; const s = shortcuts.find((x) => x.id === id);
    $(".bh-dialog-title").textContent = s ? "Edit shortcut" : "Add shortcut";
    dlg.elements.title.value = s?.title || ""; dlg.elements.url.value = s?.url || "";
    dlgErr.hidden = true; modal.hidden = false; (s ? dlg.elements.title : dlg.elements.url).focus();
  }
  function closeDialog() { modal.hidden = true; editId = ""; }

  el.addEventListener("click", (e) => {
    const b = e.target.closest("[data-bh]"); if (!b || !el.contains(b)) { if (e.target === modal) closeDialog(); return; }
    const k = b.dataset.bh;
    if (k === "add") openDialog();
    else if (k === "edit") openDialog(b.dataset.id);
    else if (k === "remove") { shortcuts = removeShortcut(shortcuts, b.dataset.id); writeShortcuts(storage, shortcuts); renderGrid(); }
    else if (k === "cancel") closeDialog();
    else if (k === "clear-recent") { recent = []; writeRecent(storage, recent); renderRecent(); }
  });
  dlg.addEventListener("submit", (e) => {
    e.preventDefault();
    try { shortcuts = upsertShortcut(shortcuts, { id: editId, title: dlg.elements.title.value, url: dlg.elements.url.value }); }
    catch (err) { dlgErr.textContent = err.message; dlgErr.hidden = false; return; }
    writeShortcuts(storage, shortcuts); closeDialog(); renderGrid();
  });
  dlg.addEventListener("keydown", (e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeDialog(); } });
  // Same navigation + URL resolution as the top address bar: the panel's go()
  $(".bh-search").addEventListener("submit", (e) => { e.preventDefault(); const v = q.value.trim(); if (!v) { q.focus(); return; } q.value = ""; go(v); });
  q.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); const v = q.value.trim(); if (!v) return; q.value = ""; go(v, { ctrlEnter: Boolean(e.ctrlKey) }); } });

  renderGrid(); renderRecent(); tick();
  return {
    /** Shown / hidden (and private or not): the clock interval only runs while the page is on screen. */
    sync({ visible: v = visible, private: p = isPrivate, engineLabel = "" } = {}) {
      if (p !== isPrivate) { isPrivate = p; renderRecent(); }
      if (engineLabel) q.placeholder = `Search ${engineLabel} or type a URL…`;
      if (v === visible) return; visible = v;
      if (v) { tick(); if (!timer) timer = setIntervalImpl(tick, 1000); } else { stopClock(); closeDialog(); }
    },
    /** A page finished loading in a normal (non-private) tab. */
    recordVisit(v) { const next = addRecent(recent, v); if (next === recent) return; recent = next; writeRecent(storage, recent); renderRecent(); },
    get shortcuts() { return shortcuts; },
    get recent() { return recent; },
    get running() { return Boolean(timer); },
    destroy() { stopClock(); },
  };
}
