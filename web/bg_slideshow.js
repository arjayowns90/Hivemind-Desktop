// v1.2.30 Global & per-panel custom backgrounds + local folder slideshows.
//  - Global: settings.bgMode ("none" | "pattern" | "image" | "slideshow") + settings.bgSlideshow (folder, hang time,
//    transition, speed, shuffle / in order, paused). The slideshow paints behind every pane (inside #appBg).
//  - Per panel: settings.panelBackgrounds[panelId] = { mode: "none" | "image" | "slideshow", ... }; a panel without an
//    override follows the global background ("one for all"). Layers are painted on the pane's .dock-body.
//  - v1.2.30 Chat -> Project -> Global: the Chat pane shows settings.threadBackgrounds[threadId] (this chat), else
//    settings.projectBackgrounds[projectId] (every chat of that project), else panelBackgrounds.chat, else the global
//    background. Folder slideshows include subfolders by default (bgSlideshow.includeSubfolders, server-bounded).
//  - Two layers per host (::before / ::after) swap with Crossfade, Ken Burns zoom, Slide, Blur dissolve or Instant.
//  - Zero work while hidden: every timer stops on document.hidden (minimised / background window) and resumes on show.
// Pure helpers (top of file) are exported for Node tests; the DOM parts only run in the browser.

export const HANG_PRESETS = Object.freeze([[15, "15s"], [30, "30s"], [60, "1m"], [300, "5m"], [900, "15m"], [1800, "30m"], [3600, "1h"]]);
export const TRANSITIONS = Object.freeze([["crossfade", "Crossfade"], ["kenburns", "Ken Burns zoom"], ["slide", "Slide"], ["blur", "Blur dissolve"], ["instant", "Instant"]]);
export const BG_MODE_LABELS = Object.freeze([["none", "None"], ["pattern", "Pattern"], ["image", "Image"], ["slideshow", "Folder slideshow"]]);
export const DEFAULT_SLIDESHOW = Object.freeze({ folder: "", intervalSec: 60, transition: "crossfade", transitionMs: 1200, order: "shuffle", paused: false, includeSubfolders: true });
/** Dock panels with a background slot, in the order Settings lists them. */
export const BG_PANELS = Object.freeze([["chat", "Chat"], ["threads", "Projects & Threads (sidebar)"], ["charts", "Live Usage"], ["models", "Model Controls"], ["protocol", "Protocol & Wave"], ["bees", "Bees"], ["plan", "Plan"], ["board", "Board & Graph"], ["diffs", "Diffs"], ["terminal", "CLI Terminal"], ["browser", "Browser"], ["scheduled", "Scheduled"], ["arcade", "Arcade"], ["sketch", "Sketchpad"], ["metrics", "System Metrics"]]);
export const BG_PANEL_IDS = Object.freeze(BG_PANELS.map(([id]) => id));
const PANEL_ALIAS = { sidebar: "threads", usage: "charts" };
export const bgPanelId = (id) => { const c = PANEL_ALIAS[id] || id; return BG_PANEL_IDS.includes(c) ? c : null; };
export const panelLabel = (id) => (BG_PANELS.find(([p]) => p === id) || [id, id])[1];
const isObj = (v) => v != null && typeof v === "object" && !Array.isArray(v);

/** "15s" / "1m" / "1h 30m" for a hang time in seconds. */
export function fmtHang(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (s < 60) return `${s}s`;
  if (s < 3600) return s % 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s / 60}m`;
  const h = Math.floor(s / 3600); const m = Math.round((s % 3600) / 60);
  return m ? `${h}h ${m}m` : `${h}h`;
}

/** The global slideshow config with defaults filled in. */
export const slideshowOf = (settings) => ({ ...DEFAULT_SLIDESHOW, ...(isObj(settings?.bgSlideshow) ? settings.bgSlideshow : {}) });

/**
 * What a panel shows: { source: "global" } when it follows the global background, otherwise
 * { source: "panel", mode: "none" | "image" | "slideshow", ...config } (slideshow fields default to the global ones).
 */
export function effectivePanelBg(panelId, settings = {}) {
  const id = bgPanelId(panelId);
  const o = id && isObj(settings.panelBackgrounds) ? settings.panelBackgrounds[id] : null;
  if (!o || !o.mode || o.mode === "global") return { source: "global" };
  return entryBg("panel", o, settings, id);
}
/** One override entry with the global slideshow fields filled in. */
function entryBg(source, o, settings, ownerId) {
  const g = slideshowOf(settings);
  return { source, ...(source === "panel" ? {} : { ownerId }), mode: o.mode, imagePath: o.imagePath || "", imageVersion: o.imageVersion || 0, folder: o.folder || "", intervalSec: o.intervalSec || g.intervalSec, transition: o.transition || g.transition, transitionMs: g.transitionMs, order: g.order, paused: g.paused, includeSubfolders: typeof o.includeSubfolders === "boolean" ? o.includeSubfolders : g.includeSubfolders !== false, opacity: o.opacity ?? 100, blur: o.blur ?? 0 };
}
const scopedEntry = (settings, map, id) => { const o = id && isObj(settings?.[map]) && Object.hasOwn(settings[map], id) ? settings[map][id] : null; return o && o.mode && o.mode !== "global" ? o : null; };

/**
 * v1.2.30 Chat -> Project -> Global: what the Chat pane shows for a chat.
 *  1. this chat (threadBackgrounds[threadId])  2. its project (projectBackgrounds[projectId])
 *  3. the Chat panel override (panelBackgrounds.chat)  4. { source: "global" } (the app-wide background).
 */
export function effectiveChatBg(settings = {}, { threadId = null, projectId = null } = {}) {
  const t = scopedEntry(settings, "threadBackgrounds", threadId); if (t) return entryBg("thread", t, settings, threadId);
  const p = scopedEntry(settings, "projectBackgrounds", projectId); if (p) return entryBg("project", p, settings, projectId);
  return effectivePanelBg("chat", settings);
}
/** Short status of a project override for the Settings list. */
export function projectBgSummary(projectId, settings = {}) {
  const o = scopedEntry(settings, "projectBackgrounds", projectId);
  if (!o) return "Global";
  const e = entryBg("project", o, settings, projectId);
  if (e.mode === "none") return "None (solid)";
  if (e.mode === "image") return "Custom image";
  const name = String(e.folder).split(/[\\/]/).filter(Boolean).pop() || e.folder;
  return `Slideshow · ${name}${e.includeSubfolders ? " (+ subfolders)" : ""} · ${fmtHang(e.intervalSec)}`;
}

/** Short status of a panel override for the Settings list. */
export function panelBgSummary(panelId, settings = {}) {
  const e = effectivePanelBg(panelId, settings);
  if (e.source === "global") return "Global";
  if (e.mode === "none") return "None (solid)";
  if (e.mode === "image") return "Custom image";
  const name = String(e.folder).split(/[\\/]/).filter(Boolean).pop() || e.folder;
  return `Slideshow · ${name} · ${fmtHang(e.intervalSec)}`;
}

/** Fisher-Yates order 0..n-1 (rng injectable for tests). */
export function shuffledOrder(n, rng = Math.random) {
  const a = Array.from({ length: Math.max(0, n) }, (_, i) => i);
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

/** Same-origin URL of one slideshow image (the server only serves folders the user picked). */
export const slideUrl = (folder, name) => `/api/bg/image?folder=${encodeURIComponent(folder)}&name=${encodeURIComponent(name)}`;
export const panelImageUrl = (panelId, version) => `/api/bg/panel-image?panel=${encodeURIComponent(panelId)}&v=${encodeURIComponent(version || 0)}`;
/** Uploaded image of a project / chat background (scope "project" | "thread"). */
export const scopedImageUrl = (scope, id, version) => `/api/bg/panel-image?scope=${encodeURIComponent(scope)}&id=${encodeURIComponent(id)}&v=${encodeURIComponent(version || 0)}`;
/** The image URL of an effective background entry (panel / project / thread). */
export const entryImageUrl = (panelId, e) => (e.source === "project" || e.source === "thread" ? scopedImageUrl(e.source, e.ownerId, e.imageVersion) : panelImageUrl(panelId, e.imageVersion));

// ------------------------------------------------------------------ DOM: one two-layer slideshow host

/**
 * createSlideHost(el, { loadList(folder), withToken, now }) -> { setImage(url, opts), setSlideshow(cfg), next(), prev(),
 * setPaused(b), suspend(b), clear(), status() }. The host element gets data-bgs-a / data-bgs-b ("in" | "out" | "wait")
 * and CSS variables --bgs-a / --bgs-b / --bgs-ms / --bgs-hold / --bgs-op / --bgs-blur.
 */
export function createSlideHost(el, { loadList, withToken = (u) => u, onChange = () => {} } = {}) {
  let front = "a"; let timer = null; let cfg = null; let list = []; let order = []; let pos = -1; let suspended = false; let paused = false; let seq = 0; let mode = "off";
  const set = (k, v) => { if (v == null) el.style.removeProperty(k); else el.style.setProperty(k, v); };
  const stop = () => { if (timer) { clearTimeout(timer); timer = null; } };
  function show(url, tr = cfg?.transition || "crossfade", ms = cfg?.transitionMs ?? 1200) {
    const back = front === "a" ? "b" : "a";
    el.classList.add("bgs-host");
    el.dataset.bgsTr = tr;
    set("--bgs-ms", `${tr === "instant" ? 0 : ms}ms`);
    set("--bgs-hold", `${Math.max(5, cfg?.intervalSec || 60) + 2}s`);
    el.dataset[`bgs${back.toUpperCase()}`] = "wait"; // park the incoming layer (no transition) ...
    set(`--bgs-${back}`, `url("${String(url).replace(/"/g, "%22")}")`);
    void el.offsetWidth; // ... commit it, then swap
    el.dataset[`bgs${back.toUpperCase()}`] = "in";
    el.dataset[`bgs${front.toUpperCase()}`] = el.dataset[`bgs${front.toUpperCase()}`] ? "out" : "wait";
    front = back;
  }
  const preload = (url) => new Promise((resolve) => { const img = new Image(); img.onload = img.onerror = () => resolve(); img.src = url; });
  async function step(dir = 1) {
    if (!list.length) return;
    pos = (pos + dir + order.length) % order.length;
    if (pos === 0 && dir > 0 && cfg?.order === "shuffle" && order.length > 2) order = shuffledOrder(list.length);
    const my = ++seq;
    const url = withToken(slideUrl(cfg.folder, list[order[pos]]));
    await preload(url);
    if (my !== seq || mode !== "slideshow") return;
    show(url);
    onChange();
    arm();
  }
  function arm() {
    stop();
    if (mode !== "slideshow" || paused || suspended || list.length < 2) return;
    timer = setTimeout(() => step(1), Math.max(5, cfg.intervalSec) * 1000);
  }
  return {
    async setSlideshow(next) {
      const same = mode === "slideshow" && cfg && cfg.folder === next.folder && (cfg.includeSubfolders !== false) === (next.includeSubfolders !== false);
      cfg = { ...DEFAULT_SLIDESHOW, ...next }; mode = "slideshow"; paused = Boolean(cfg.paused);
      set("--bgs-op", next.opacity != null ? String(next.opacity / 100) : null); set("--bgs-blur", next.blur ? `${next.blur}px` : null);
      if (same && list.length) { arm(); onChange(); return; }
      stop(); seq++;
      try { list = (await loadList(cfg.folder, cfg.includeSubfolders !== false)) || []; } catch { list = []; }
      if (mode !== "slideshow") return;
      order = cfg.order === "shuffle" ? shuffledOrder(list.length) : list.map((_, i) => i); pos = -1;
      if (list.length) await step(1); else onChange();
    },
    setImage(url, { opacity = null, blur = 0 } = {}) {
      stop(); seq++; mode = "image"; list = []; cfg = { ...DEFAULT_SLIDESHOW, transition: "crossfade", transitionMs: 400 };
      set("--bgs-op", opacity != null ? String(opacity / 100) : null); set("--bgs-blur", blur ? `${blur}px` : null);
      show(url, "crossfade", 400);
    },
    next: () => step(1), prev: () => step(-1),
    setPaused(b) { paused = Boolean(b); if (cfg) cfg.paused = paused; arm(); onChange(); },
    suspend(b) { suspended = Boolean(b); if (suspended) stop(); else arm(); },
    clear() {
      stop(); seq++; mode = "off"; list = []; cfg = null;
      el.classList.remove("bgs-host"); delete el.dataset.bgsA; delete el.dataset.bgsB; delete el.dataset.bgsTr;
      for (const k of ["--bgs-a", "--bgs-b", "--bgs-ms", "--bgs-hold", "--bgs-op", "--bgs-blur"]) set(k, null);
    },
    status: () => ({ mode, count: list.length, index: list.length ? order[pos] ?? 0 : -1, position: pos, paused, name: list.length && pos >= 0 ? list[order[pos]] : "" }),
    get element() { return el; },
  };
}

// ------------------------------------------------------------------ controller (app.js)

/**
 * createBackgrounds({ api, withToken, getSettings, onSettings(settings), toast, pickFolder(title), openSettings(opts),
 *   getAppearance, setAppearance(patch), uploadGlobalImage(file), doc })
 */
export function createBackgrounds({ api, withToken = (u) => u, getSettings = () => ({}), onSettings = () => {}, toast = () => {}, pickFolder = null, openSettings = () => {}, getAppearance = () => ({}), setAppearance = () => {}, uploadGlobalImage = null, getChatContext = () => ({}), getProjects = () => [], doc = globalThis.document } = {}) {
  const loadList = async (folder, sub = true) => (await api(`/api/bg/folder?folder=${encodeURIComponent(folder)}${sub ? "&sub=1" : ""}`)).images || [];
  /** { threadId, projectId, projectName } of a chat pane ("chat" = the main chat, "chat:<threadId>" = an extra pane). */
  const chatCtx = (paneId = "chat") => { try { return getChatContext(paneId) || {}; } catch { return {}; } };
  let global = null; const panels = new Map(); // panelId -> { host, key, player }
  let lastSig = ""; let observer = null; let raf = 0; let statusCb = null;
  const notify = () => { try { statusCb?.(); } catch { /* settings closed */ } };

  function globalHost() {
    const bg = doc.getElementById("appBg"); if (!bg) return null;
    let h = bg.querySelector(".bgs-global");
    if (!h) { h = doc.createElement("div"); h.className = "bgs-global"; h.setAttribute("aria-hidden", "true"); bg.prepend(h); }
    return h;
  }
  const paneBodyOf = (id) => {
    if (String(id).startsWith("chat:")) { // extra chat panes: the pane whose active tab is that chat
      const pane = [...doc.querySelectorAll(".dock-pane")].find((x) => x.dataset.active === id);
      return pane ? pane.querySelector(":scope > .dock-body") : null;
    }
    const p = doc.querySelector(`.dpanel[data-panel="${id}"]`);
    const pane = p?.closest(".dock-pane");
    return pane && pane.dataset.active === id ? pane.querySelector(":scope > .dock-body") : null;
  };
  const extraChatPanes = () => [...(doc.querySelectorAll?.(".dock-pane") || [])].map((x) => x.dataset.active).filter((a) => typeof a === "string" && a.startsWith("chat:"));
  /** The effective background of one host: chat panes resolve Chat -> Project -> Chat panel -> Global. */
  const effectiveFor = (id, s) => (id === "chat" || String(id).startsWith("chat:") ? effectiveChatBg(s, chatCtx(id)) : effectivePanelBg(id, s));

  function applyGlobal(s) {
    const g = slideshowOf(s);
    const on = s.bgMode === "slideshow" && Boolean(g.folder);
    doc.body.dataset.bgSlides = on ? "on" : "off";
    if (!on) { global?.clear(); return; }
    const h = globalHost(); if (!h) return;
    if (!global || global.element !== h) global = createSlideHost(h, { loadList, withToken, onChange: notify });
    global.setSlideshow(g);
  }
  const clearHost = (h) => { delete h.dataset.pbg; delete h.dataset.pbgSrc; h.querySelector?.(":scope > .pbg-veil")?.remove(); };
  const ensureVeil = (h) => {
    if (!doc.createElement) return;
    let v = h.querySelector?.(":scope > .pbg-veil");
    if (!v) { v = doc.createElement("div"); v.className = "pbg-veil"; v.setAttribute("aria-hidden", "true"); h.prepend(v); }
  };
  function applyPanels(s) {
    const ids = [...BG_PANEL_IDS, ...extraChatPanes()];
    for (const id of [...panels.keys()]) if (!ids.includes(id)) { const cur = panels.get(id); cur.player.clear(); clearHost(cur.host); panels.delete(id); }
    for (const id of ids) {
      const e = effectiveFor(id, s);
      const host = e.source === "global" ? null : paneBodyOf(id);
      const cur = panels.get(id);
      const key = JSON.stringify(e);
      if (cur && (cur.host !== host || e.source === "global")) { cur.player.clear(); clearHost(cur.host); panels.delete(id); }
      if (!host) continue;
      if (panels.get(id)?.key === key) continue;
      const entry = panels.get(id) || { host, player: createSlideHost(host, { loadList, withToken, onChange: notify }) };
      entry.key = key; panels.set(id, entry);
      host.dataset.pbg = e.mode; host.dataset.pbgSrc = e.source; // "panel" | "project" | "thread"
      if (e.mode === "none") { entry.player.clear(); host.querySelector?.(":scope > .pbg-veil")?.remove(); }
      else {
        ensureVeil(host);
        if (e.mode === "image") entry.player.setImage(withToken(entryImageUrl(id, e)), { opacity: e.opacity, blur: e.blur });
        else entry.player.setSlideshow(e);
      }
    }
  }
  function apply(settings = getSettings()) {
    const s = settings || {};
    const sig = JSON.stringify([s.bgMode, s.bgSlideshow]);
    if (sig !== lastSig) { lastSig = sig; applyGlobal(s); }
    applyPanels(s);
  }
  /** Re-attach panel layers after the dock re-renders (panes rebuilt, tabs switched). */
  function watchDock(root) {
    if (!root || observer || typeof MutationObserver === "undefined") return;
    observer = new MutationObserver(() => { if (raf) return; raf = requestAnimationFrame(() => { raf = 0; applyPanels(getSettings() || {}); }); });
    observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-active"] });
  }
  // 0 % CPU / GPU in the background: stop every timer while the window is hidden / minimised
  doc.addEventListener?.("visibilitychange", () => { const h = doc.hidden; global?.suspend(h); for (const p of panels.values()) p.player.suspend(h); });

  async function save(patch) {
    const s = await api("/api/settings", patch);
    onSettings(s); apply(s); return s;
  }
  async function chooseFolder(title) {
    if (pickFolder) { try { const f = await pickFolder(title); return typeof f === "string" && f.trim() ? f.trim() : null; } catch (e) { toast(e.message, { error: true }); return null; } }
    openSettings({ focus: "global" }); toast("Paste the folder path into the slideshow folder box", { ms: 2600 });
    return null;
  }
  const pickImageFile = () => new Promise((resolve) => {
    const inp = doc.createElement("input"); inp.type = "file"; inp.accept = "image/png,image/jpeg,image/webp,image/gif"; inp.hidden = true;
    inp.onchange = () => { resolve(inp.files?.[0] || null); inp.remove(); };
    doc.body.appendChild(inp); inp.click();
  });
  const readDataUrl = (file) => new Promise((r, j) => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.onerror = () => j(new Error("could not read the file")); fr.readAsDataURL(file); });

  async function setPanelImage(panelId, file = null) {
    const id = bgPanelId(panelId); if (!id) return;
    const f = file || await pickImageFile(); if (!f) return;
    if (f.size > 8 * 1024 * 1024) { toast("Image is larger than 8 MB", { error: true }); return; }
    try { const r = await api("/api/bg/panel-image", { panelId: id, dataUrl: await readDataUrl(f) }); const s = { ...(getSettings() || {}), panelBackgrounds: r.panelBackgrounds }; onSettings(s); apply(s); toast(`${panelLabel(id)} background set`); }
    catch (e) { toast(e.message, { error: true }); }
  }
  async function setPanelFolder(panelId, folder = null) {
    const id = bgPanelId(panelId); if (!id) return;
    const f = folder || await chooseFolder(`Slideshow folder for ${panelLabel(id)}`); if (!f) return;
    try { await save({ panelBackgrounds: { [id]: { mode: "slideshow", folder: f } } }); toast(`${panelLabel(id)} slideshow on`); } catch (e) { toast(e.message, { error: true }); }
  }
  async function setPanelMode(panelId, mode) {
    const id = bgPanelId(panelId); if (!id) return;
    try {
      if (mode === "global") { await save({ panelBackgrounds: { [id]: null } }); toast(`${panelLabel(id)} follows the global background`); }
      else await save({ panelBackgrounds: { [id]: { mode } } });
    } catch (e) { toast(e.message, { error: true }); }
  }
  async function setGlobal(patch) { try { await save(patch); } catch (e) { toast(e.message, { error: true }); } }

  // ---- v1.2.30 Chat -> Project -> Global: per-chat ("thread") and per-project overrides
  const MAP = { thread: "threadBackgrounds", project: "projectBackgrounds" };
  const scopeName = (scope, name) => (scope === "thread" ? "This chat" : `Project${name ? ` ${name}` : ""}`);
  async function setScopedImage(scope, id, name = "", file = null) {
    if (!MAP[scope] || !id) return;
    const f = file || await pickImageFile(); if (!f) return;
    if (f.size > 8 * 1024 * 1024) { toast("Image is larger than 8 MB", { error: true }); return; }
    try { const r = await api("/api/bg/panel-image", { scope, targetId: id, dataUrl: await readDataUrl(f) }); const s = { ...(getSettings() || {}), [MAP[scope]]: r[MAP[scope]] }; onSettings(s); apply(s); toast(`${scopeName(scope, name)} background set`); }
    catch (e) { toast(e.message, { error: true }); }
  }
  async function setScopedFolder(scope, id, name = "", folder = null) {
    if (!MAP[scope] || !id) return;
    const f = folder || await chooseFolder(`Slideshow folder for ${scope === "thread" ? "this chat" : name || "this project"}`); if (!f) return;
    try { await save({ [MAP[scope]]: { [id]: { mode: "slideshow", folder: f } } }); toast(`${scopeName(scope, name)} slideshow on`); } catch (e) { toast(e.message, { error: true }); }
  }
  async function setScopedMode(scope, id, mode, name = "") {
    if (!MAP[scope] || !id) return;
    try {
      if (mode === "global") { await save({ [MAP[scope]]: { [id]: null } }); toast(`${scopeName(scope, name)} background cleared`); }
      else await save({ [MAP[scope]]: { [id]: { mode } } });
    } catch (e) { toast(e.message, { error: true }); }
  }

  /** Right-click "Background ▸" on a chat pane: This chat / This project / Global (Chat -> Project -> Global). */
  function chatMenu(paneId) {
    const s = getSettings() || {};
    const { threadId = null, projectId = null, projectName = "" } = chatCtx(paneId);
    const hasChat = Boolean(scopedEntry(s, "threadBackgrounds", threadId));
    const hasProj = Boolean(scopedEntry(s, "projectBackgrounds", projectId));
    const pn = String(projectName || "Project").slice(0, 40);
    return { label: "Background", icon: "🖼", submenu: [
      { label: "This chat: Set image…", icon: "▣", hidden: !threadId, action: () => setScopedImage("thread", threadId) },
      { label: "This chat: Set slideshow folder…", icon: "▤", hidden: !threadId, action: () => setScopedFolder("thread", threadId) },
      { label: "Clear this chat background", icon: "↺", hidden: !hasChat, action: () => setScopedMode("thread", threadId, "global") },
      ...(projectId ? ["-",
        { label: `This project (${pn}): Set image…`, icon: "▣", action: () => setScopedImage("project", projectId, pn) },
        { label: "This project: Set slideshow folder…", icon: "▤", action: () => setScopedFolder("project", projectId, pn) },
        { label: "Clear project background", icon: "↺", hidden: !hasProj, action: () => setScopedMode("project", projectId, "global", pn) }] : []),
      "-",
      { label: "Global: Set image / slideshow…", icon: "◎", action: () => openSettings({ focus: "global" }) },
      { label: "Background & slideshow settings…", icon: "⚙", action: () => openSettings({ focus: projectId ? `project:${projectId}` : "chat" }) },
    ] };
  }

  /** Right-click "Background ▸" submenu for a dock panel. */
  function menu(panelId) {
    if (panelId === "chat" || String(panelId).startsWith("chat:")) return chatMenu(panelId);
    const id = bgPanelId(panelId);
    if (!id) return null;
    const has = effectivePanelBg(id, getSettings() || {}).source === "panel";
    return { label: "Background", icon: "🖼", submenu: [
      { label: "Set panel image…", icon: "▣", action: () => setPanelImage(id) },
      { label: "Set panel slideshow folder…", icon: "▤", action: () => setPanelFolder(id) },
      { label: "Background & slideshow settings…", icon: "⚙", action: () => openSettings({ focus: id }) },
      { label: "Reset panel to global background", icon: "↺", hidden: !has, action: () => setPanelMode(id, "global") },
      "-",
      { label: "Set global background image / slideshow…", icon: "◎", action: () => openSettings({ focus: "global" }) },
    ] };
  }

  // ---------------------------------------------------------------- Settings › Appearance & Customizer
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  function currentMode(s) {
    if (s.bgMode === "slideshow") return "slideshow";
    const a = getAppearance() || {};
    return a.surface === "image" && a.bgImage ? "image" : a.surface === "pattern" ? "pattern" : "none";
  }
  function panelRowsHtml(s) {
    return BG_PANELS.map(([id, label]) => {
      const e = effectivePanelBg(id, s); const on = e.source === "panel";
      return `<div class="pbg-row${on ? " on" : ""}" data-pbg-row="${id}"><span class="pbg-name">${esc(label)}</span><span class="pbg-state" title="${esc(on && e.folder ? e.folder : "")}">${esc(panelBgSummary(id, s))}</span>
        <span class="pbg-acts"><button type="button" class="btn sm" data-pbg-img="${id}">Image…</button><button type="button" class="btn sm" data-pbg-folder="${id}">Folder…</button><button type="button" class="btn sm ghost" data-pbg-none="${id}"${on && e.mode === "none" ? " disabled" : ""}>None</button><button type="button" class="btn sm ghost" data-pbg-reset="${id}"${on ? "" : " disabled"} title="Back to the global background">Reset</button></span></div>`;
    }).join("");
  }
  function projectRowsHtml(s) {
    const list = (() => { try { return getProjects() || []; } catch { return []; } })();
    if (!list.length) return `<div class="muted">No projects yet — add one from the sidebar.</div>`;
    return list.map((p) => {
      const o = scopedEntry(s, "projectBackgrounds", p.id); const on = Boolean(o);
      return `<div class="pbg-row${on ? " on" : ""}" data-prbg-row="${esc(p.id)}"><span class="pbg-name">${esc(p.name || p.id)}</span><span class="pbg-state" title="${esc(on && o.folder ? o.folder : "")}">${esc(projectBgSummary(p.id, s))}</span>
        <span class="pbg-acts"><button type="button" class="btn sm" data-prbg-img="${esc(p.id)}">Image…</button><button type="button" class="btn sm" data-prbg-folder="${esc(p.id)}">Folder…</button><button type="button" class="btn sm ghost" data-prbg-none="${esc(p.id)}"${on && o.mode === "none" ? " disabled" : ""}>None</button><button type="button" class="btn sm ghost" data-prbg-reset="${esc(p.id)}"${on ? "" : " disabled"} title="Back to the Chat panel / global background">Reset</button></span></div>`;
    }).join("");
  }
  function settingsHtml() {
    const s = getSettings() || {}; const g = slideshowOf(s); const mode = currentMode(s);
    const preset = HANG_PRESETS.some(([v]) => v === g.intervalSec);
    return `<div class="set-sec bgs-sec" data-bg-global><h3>Global Background &amp; Folder Slideshow</h3><p class="desc">One background for the whole app: none, a pattern, one image, or a slideshow of a local image folder (PNG / JPEG / WebP / AVIF). The slideshow pauses while the window is hidden or minimised.</p>
      <div class="swatches" data-bgmodes>${BG_MODE_LABELS.map(([k, l]) => `<button type="button" class="swatch${k === mode ? " on" : ""}" data-bgmode="${k}">${l}</button>`).join("")}</div>
      <div class="bgs-folder"><label class="field">Slideshow folder<span class="key-row"><input type="text" data-bgs-folder spellcheck="false" placeholder="C:\\Pictures\\Wallpapers" value="${esc(g.folder)}"><button type="button" class="btn sm" data-bgs-browse>${pickFolder ? "Choose folder…" : "Use folder"}</button></span><small data-bgs-count>${g.folder ? "Folder set" : "No folder picked yet"}</small></label></div>
      <div class="grid3">
        <label class="field">Hang time <b class="rv" data-bgs-hangv>${fmtHang(g.intervalSec)}</b><span class="swatches bgs-hang">${HANG_PRESETS.map(([v, l]) => `<button type="button" class="swatch${v === g.intervalSec ? " on" : ""}" data-bgs-hang="${v}">${l}</button>`).join("")}<input type="number" class="bgs-custom" data-bgs-custom min="5" max="86400" step="1" value="${preset ? "" : g.intervalSec}" placeholder="custom s" aria-label="Custom hang time in seconds"></span></label>
        <label class="field">Transition<select data-bgs-trans>${TRANSITIONS.map(([k, l]) => `<option value="${k}"${k === g.transition ? " selected" : ""}>${l}</option>`).join("")}</select><small>How one image hands over to the next</small></label>
        <label class="field">Transition speed <b class="rv" data-bgs-msv>${(g.transitionMs / 1000).toFixed(1)}s</b><input type="range" class="rng" data-bgs-ms min="0" max="5000" step="100" value="${g.transitionMs}"><small>0–5 s</small></label>
      </div>
      <div class="bgs-ctl"><span class="swatches">${[["shuffle", "Shuffle"], ["sequential", "In order"]].map(([k, l]) => `<button type="button" class="swatch${k === g.order ? " on" : ""}" data-bgs-order="${k}">${l}</button>`).join("")}</span>
        <label class="chk bgs-sub"><input type="checkbox" data-bgs-sub${g.includeSubfolders !== false ? " checked" : ""}> Include subfolders</label>
        <span class="bgs-transport"><button type="button" class="btn sm" data-bgs-prev aria-label="Previous image">⏮ Prev</button><button type="button" class="btn sm" data-bgs-pause aria-pressed="${g.paused}">${g.paused ? "▶ Play" : "⏸ Pause"}</button><button type="button" class="btn sm" data-bgs-next aria-label="Next image">Next ⏭</button></span><span class="muted" data-bgs-status></span></div></div>
      <div class="set-sec pbg-sec" data-bg-panels><h3>Per-Panel Backgrounds</h3><p class="desc">Give any panel its own image or folder slideshow. Panels set to <b>Global</b> share the background above. Right-click a panel header or empty panel space › <b>Background</b> for the same options.</p>
        <div class="pbg-list" data-pbg-list>${panelRowsHtml(s)}</div></div>
      <div class="set-sec pbg-sec" data-bg-projects><h3>Project Backgrounds</h3><p class="desc">Give every chat inside a project the same image or folder slideshow (e.g. your game's <b>ConceptArt</b> folder; subfolders included). A chat's own background (right-click the chat › <b>Background</b> › <b>This chat</b>) wins over its project; <b>Global</b> follows the Chat panel / global background.</p>
        <div class="pbg-list" data-prbg-list>${projectRowsHtml(s)}</div></div>`;
  }
  function wireSettings(c, { focus = null } = {}) {
    const q = (sel) => c.querySelector(sel);
    const redrawPanels = () => { const l = q("[data-pbg-list]"); if (l) l.innerHTML = panelRowsHtml(getSettings() || {}); const pl = q("[data-prbg-list]"); if (pl) pl.innerHTML = projectRowsHtml(getSettings() || {}); };
    const syncStatus = () => {
      const st = q("[data-bgs-status]"); if (!st) return;
      const x = global?.status();
      st.textContent = x && x.mode === "slideshow" ? (x.count ? `Image ${x.position + 1} of ${x.count}${x.paused ? " · paused" : ""}` : "No images in this folder") : "";
      const cnt = q("[data-bgs-count]"); if (cnt && x?.mode === "slideshow") cnt.textContent = `${x.count} image${x.count === 1 ? "" : "s"} found`;
    };
    statusCb = () => { if (c.isConnected) syncStatus(); else statusCb = null; };
    const markGlobal = () => {
      const s = getSettings() || {}; const g = slideshowOf(s); const mode = currentMode(s);
      c.querySelectorAll("[data-bgmode]").forEach((b) => b.classList.toggle("on", b.dataset.bgmode === mode));
      c.querySelectorAll("[data-bgs-hang]").forEach((b) => b.classList.toggle("on", Number(b.dataset.bgsHang) === g.intervalSec));
      c.querySelectorAll("[data-bgs-order]").forEach((b) => b.classList.toggle("on", b.dataset.bgsOrder === g.order));
      const hv = q("[data-bgs-hangv]"); if (hv) hv.textContent = fmtHang(g.intervalSec);
      const pz = q("[data-bgs-pause]"); if (pz) { pz.textContent = g.paused ? "▶ Play" : "⏸ Pause"; pz.setAttribute("aria-pressed", String(g.paused)); }
      syncStatus();
    };
    const saveShow = async (patch) => { await setGlobal({ bgSlideshow: patch }); markGlobal(); };
    const useFolder = async (f) => {
      if (!f) return;
      const inp = q("[data-bgs-folder]"); if (inp) inp.value = f;
      try { await save({ bgSlideshow: { folder: f }, bgMode: "slideshow" }); if ((getAppearance()?.panelAlpha ?? 100) >= 98) setAppearance({ panelAlpha: 84 }); toast("Folder slideshow on"); } catch (e) { toast(e.message, { error: true }); }
      markGlobal();
    };
    c.querySelectorAll("[data-bgmode]").forEach((b) => (b.onclick = async () => {
      const k = b.dataset.bgmode;
      if (k === "slideshow") { const f = slideshowOf(getSettings()).folder || q("[data-bgs-folder]")?.value.trim() || await chooseFolder("Background slideshow folder"); if (f) await useFolder(f); return; }
      if (k === "image" && !getAppearance()?.bgImage) { const f = await pickImageFile(); if (!f) return; try { await uploadGlobalImage?.(f); } catch (e) { toast(e.message, { error: true }); return; } }
      setAppearance({ surface: k === "none" ? "solid" : k });
      await setGlobal({ bgMode: k }); markGlobal();
    }));
    q("[data-bgs-browse]")?.addEventListener("click", async () => {
      const typed = q("[data-bgs-folder]")?.value.trim();
      const f = pickFolder ? await chooseFolder("Background slideshow folder") : typed;
      if (!f) { toast("Type or paste a folder path first", { error: true }); return; }
      await useFolder(f);
    });
    q("[data-bgs-folder]")?.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); useFolder(e.target.value.trim()); } });
    c.querySelectorAll("[data-bgs-hang]").forEach((b) => (b.onclick = () => { const v = Number(b.dataset.bgsHang); const cu = q("[data-bgs-custom]"); if (cu) cu.value = ""; saveShow({ intervalSec: v }); }));
    q("[data-bgs-custom]")?.addEventListener("change", (e) => { const v = Math.round(Number(e.target.value)); if (Number.isInteger(v) && v >= 5 && v <= 86400) saveShow({ intervalSec: v }); else toast("Hang time must be 5 s to 24 h", { error: true }); });
    q("[data-bgs-trans]")?.addEventListener("change", (e) => saveShow({ transition: e.target.value }));
    q("[data-bgs-ms]")?.addEventListener("input", (e) => { const v = q("[data-bgs-msv]"); if (v) v.textContent = `${(Number(e.target.value) / 1000).toFixed(1)}s`; });
    q("[data-bgs-ms]")?.addEventListener("change", (e) => saveShow({ transitionMs: Number(e.target.value) }));
    c.querySelectorAll("[data-bgs-order]").forEach((b) => (b.onclick = () => saveShow({ order: b.dataset.bgsOrder })));
    q("[data-bgs-prev]")?.addEventListener("click", () => global?.prev());
    q("[data-bgs-next]")?.addEventListener("click", () => global?.next());
    q("[data-bgs-pause]")?.addEventListener("click", () => saveShow({ paused: !slideshowOf(getSettings()).paused }));
    q("[data-bgs-sub]")?.addEventListener("change", (e) => saveShow({ includeSubfolders: Boolean(e.target.checked) }));
    // browser (no native picker): a small inline path box under the row
    const askInline = (row) => new Promise((resolve) => {
      if (!row) return resolve(null);
      row.querySelector(".pbg-ask")?.remove();
      const box = doc.createElement("form"); box.className = "pbg-ask key-row";
      box.innerHTML = `<input type="text" spellcheck="false" placeholder="Folder path, e.g. C:\\Pictures\\Panels" aria-label="Panel slideshow folder"><button class="btn sm primary">Use folder</button><button type="button" class="btn sm ghost" data-x>Cancel</button>`;
      row.appendChild(box); const inp = box.querySelector("input"); inp.focus();
      box.onsubmit = (ev) => { ev.preventDefault(); const v = inp.value.trim(); box.remove(); resolve(v || null); };
      box.querySelector("[data-x]").onclick = () => { box.remove(); resolve(null); };
    });
    q("[data-pbg-list]")?.addEventListener("click", async (e) => {
      const b = e.target.closest("button"); if (!b) return;
      if (b.dataset.pbgImg) await setPanelImage(b.dataset.pbgImg);
      else if (b.dataset.pbgFolder) {
        const typed = pickFolder ? null : await askInline(b.closest(".pbg-row"));
        await setPanelFolder(b.dataset.pbgFolder, typed);
      } else if (b.dataset.pbgNone) await setPanelMode(b.dataset.pbgNone, "none");
      else if (b.dataset.pbgReset) await setPanelMode(b.dataset.pbgReset, "global");
      redrawPanels();
    });
    const projName = (id) => { try { return (getProjects() || []).find((p) => p.id === id)?.name || ""; } catch { return ""; } };
    q("[data-prbg-list]")?.addEventListener("click", async (e) => {
      const b = e.target.closest("button"); if (!b) return;
      if (b.dataset.prbgImg) await setScopedImage("project", b.dataset.prbgImg, projName(b.dataset.prbgImg));
      else if (b.dataset.prbgFolder) {
        const typed = pickFolder ? null : await askInline(b.closest(".pbg-row"));
        await setScopedFolder("project", b.dataset.prbgFolder, projName(b.dataset.prbgFolder), typed);
      } else if (b.dataset.prbgNone) await setScopedMode("project", b.dataset.prbgNone, "none", projName(b.dataset.prbgNone));
      else if (b.dataset.prbgReset) await setScopedMode("project", b.dataset.prbgReset, "global", projName(b.dataset.prbgReset));
      redrawPanels();
    });
    markGlobal();
    if (focus) {
      const pf = String(focus).startsWith("project:") ? String(focus).slice(8) : null;
      const el = focus === "global" ? q("[data-bg-global]") : pf ? [...c.querySelectorAll("[data-prbg-row]")].find((r) => r.dataset.prbgRow === pf) || q("[data-bg-projects]") : q(`[data-pbg-row="${bgPanelId(focus) || focus}"]`);
      if (el) { el.classList.add("bg-focus"); setTimeout(() => el.classList.remove("bg-focus"), 2400); }
    }
    return { redraw: () => { redrawPanels(); markGlobal(); } };
  }

  return { apply, watchDock, menu, settingsHtml, wireSettings, setPanelImage, setPanelFolder, setPanelMode, setScopedImage, setScopedFolder, setScopedMode, get global() { return global; }, panelHost: (id) => panels.get(id)?.host || null };
}
