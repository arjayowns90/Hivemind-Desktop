// v1.2.30 Global custom backgrounds + local folder slideshows; v1.3.x whole-ZONE backgrounds.
//  - Global: settings.bgMode ("none" | "pattern" | "image" | "slideshow") + settings.bgSlideshow (folder, hang time,
//    transition, speed, shuffle / in order, paused). The slideshow paints behind every pane (inside #appBg).
//  - Zones: settings.zoneBackgrounds[zoneId] = { mode: "none" | "image" | "slideshow", ... } for left_sidebar,
//    right_sidebar and main_chat; a zone without an override follows the global background. Sidebar zones paint ONE
//    layer (.zbg-layer) on the whole outer sidebar column (it spans every docked panel and slides with Auto-Hide);
//    Main Chat paints on the chat pane body. Per-card panelBackgrounds are legacy and never rendered.
//  - Main Chat: settings.threadBackgrounds[threadId] (this chat) > settings.projectBackgrounds[projectId] (every chat of
//    that project) > zoneBackgrounds.main_chat > the global background.
//  - Two layers per host (::before / ::after) swap with Crossfade, Ken Burns zoom, Slide, Blur dissolve or Instant.
//  - v1.3.10 Image animation (BG_ANIMATIONS): a slow, endless back-and-forth pan / zoom of the image inside its host
//    (background-position + the CSS `scale` property, so it never fights the Slide / Ken Burns `transform`). Sidebar
//    zones default to "pan_zoom"; every other target follows the global animation (default "none").
//  - Zero work while hidden: every timer stops on document.hidden (minimised / background window) and resumes on show.
// Pure helpers (top of file) are exported for Node tests; the DOM parts only run in the browser.
import { edgeSideOf } from "./auto_hide.js";

export const HANG_PRESETS = Object.freeze([[15, "15s"], [30, "30s"], [60, "1m"], [300, "5m"], [900, "15m"], [1800, "30m"], [3600, "1h"]]);
export const TRANSITIONS = Object.freeze([["crossfade", "Crossfade"], ["kenburns", "Ken Burns zoom"], ["slide", "Slide"], ["blur", "Blur dissolve"], ["instant", "Instant"]]);
export const BG_MODE_LABELS = Object.freeze([["none", "Solid"], ["pattern", "Pattern"], ["image", "Custom Image"], ["slideshow", "Folder slideshow"]]);
export const DEFAULT_SLIDESHOW = Object.freeze({ folder: "", intervalSec: 60, transition: "crossfade", transitionMs: 1200, order: "shuffle", paused: false, includeSubfolders: true, animation: "none", animationSec: 32 });
/** v1.3.10 Image animations (id, label). Each one glides back and forth (alternate, ease-in-out) without a hard jump. */
export const BG_ANIMATIONS = Object.freeze([["none", "None (static)"], ["pan_zoom", "Pan & Zoom (Left ↔ Right)"], ["pan_lr", "Pan Left → Right"], ["pan_rl", "Pan Right → Left"], ["pan_tb", "Pan Top → Bottom"], ["pan_bt", "Pan Bottom → Top"], ["pan_diag_lr", "Pan Diagonal ↘"], ["pan_diag_rl", "Pan Diagonal ↙"], ["zoom_in", "Slow Zoom In"], ["zoom_out", "Slow Zoom Out"]]);
export const BG_ANIMATION_IDS = Object.freeze(BG_ANIMATIONS.map(([id]) => id));
/** Pan cycle length in seconds: default and clamp range. */
export const BG_ANIM_SEC_DEFAULT = 32;
export const BG_ANIM_SEC_RANGE = Object.freeze([8, 120]);
/** Zones whose image / slideshow pans by default (narrow columns would otherwise only ever show the image centre). */
export const BG_ANIM_ZONE_DEFAULTS = Object.freeze({ left_sidebar: "pan_zoom", right_sidebar: "pan_zoom" });
/** A valid animation id, or `fallback`. */
export const bgAnimId = (v, fallback = "none") => (BG_ANIMATION_IDS.includes(v) ? v : fallback);
/** Pan cycle seconds clamped to 8..120 (default 32). */
export function bgAnimSec(v) {
  const n = Math.round(Number(v));
  if (v == null || v === "" || !Number.isFinite(n)) return BG_ANIM_SEC_DEFAULT;
  return Math.min(BG_ANIM_SEC_RANGE[1], Math.max(BG_ANIM_SEC_RANGE[0], n));
}
/** v1.3.28 Speed-slider wording that matches the animation: zoom-only modes say "Zoom speed", pan-only modes
 *  "Pan speed", Pan & Zoom "Pan & zoom speed", and None / anything else the neutral "Animation speed". */
export function bgSpeedLabel(id) {
  const a = bgAnimId(id);
  if (a.startsWith("zoom_")) return { label: "Zoom speed", hint: "One zoom in or out, 10–90 s" };
  if (a === "pan_zoom") return { label: "Pan & zoom speed", hint: "One sweep, 10–90 s" };
  if (a.startsWith("pan_")) return { label: "Pan speed", hint: "One sweep, 10–90 s" };
  return { label: "Animation speed", hint: "One cycle, 10–90 s" };
}
/** Title Case for the zone rows ("Zoom Speed", "Pan & Zoom Speed"), matching their "Image Animation" heading. */
export const bgSpeedTitle = (id) => bgSpeedLabel(id).label.replace(/\b[a-z]/g, (c) => c.toUpperCase());
export const bgAnimLabel = (id) => (BG_ANIMATIONS.find(([k]) => k === id) || BG_ANIMATIONS[0])[1];
/** v1.3.x Whole-zone background targets, in the order Settings lists them (Global is the section above). */
export const BG_ZONES = Object.freeze([["left_sidebar", "Left Sidebar"], ["right_sidebar", "Right Sidebar"], ["main_chat", "Main Chat"]]);
export const BG_ZONE_IDS = Object.freeze(BG_ZONES.map(([id]) => id));
const ZONE_ALIAS = { left: "left_sidebar", right: "right_sidebar", chat: "main_chat", main: "main_chat" };
export const bgZoneId = (id) => { const k = String(id ?? ""); const c = Object.hasOwn(ZONE_ALIAS, k) ? ZONE_ALIAS[k] : k; return BG_ZONE_IDS.includes(c) ? c : null; };
export const zoneLabel = (id) => (BG_ZONES.find(([z]) => z === id) || [id, id])[1];
const isObj = (v) => v != null && typeof v === "object" && !Array.isArray(v);
const isChatPanel = (p) => p === "chat" || String(p).startsWith("chat:");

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
 * What a zone shows: { source: "global" } when it follows the global background, otherwise
 * { source: "zone", ownerId: zoneId, mode: "none" | "image" | "slideshow", ...config } (slideshow fields default to the global ones).
 */
export function effectiveZoneBg(zoneId, settings = {}) {
  const id = bgZoneId(zoneId);
  const o = id && isObj(settings.zoneBackgrounds) && Object.hasOwn(settings.zoneBackgrounds, id) ? settings.zoneBackgrounds[id] : null;
  if (!o || !o.mode || o.mode === "global") return { source: "global" };
  return entryBg("zone", o, settings, id);
}
/** The animation a target uses when its entry has none saved: sidebar zones pan & zoom, the rest follow the global one. */
export const defaultAnimationFor = (ownerId, settings = {}) => (Object.hasOwn(BG_ANIM_ZONE_DEFAULTS, ownerId) ? BG_ANIM_ZONE_DEFAULTS[ownerId] : bgAnimId(slideshowOf(settings).animation));
/** One override entry with the global slideshow fields filled in. */
function entryBg(source, o, settings, ownerId) {
  const g = slideshowOf(settings);
  return { source, ownerId, mode: o.mode, imagePath: o.imagePath || "", imageVersion: o.imageVersion || 0, folder: o.folder || "", intervalSec: o.intervalSec || g.intervalSec, transition: o.transition || g.transition, transitionMs: g.transitionMs, order: g.order, paused: g.paused, includeSubfolders: typeof o.includeSubfolders === "boolean" ? o.includeSubfolders : g.includeSubfolders !== false, opacity: o.opacity ?? 100, blur: o.blur ?? 0,
    animation: BG_ANIMATION_IDS.includes(o.animation) ? o.animation : defaultAnimationFor(source === "zone" ? ownerId : null, settings),
    animationSec: bgAnimSec(o.animationSec ?? g.animationSec) };
}
const scopedEntry = (settings, map, id) => { const o = id && isObj(settings?.[map]) && Object.hasOwn(settings[map], id) ? settings[map][id] : null; return o && o.mode && o.mode !== "global" ? o : null; };

/**
 * Main Chat precedence: what the Chat pane shows for a chat.
 *  1. this chat (threadBackgrounds[threadId])  2. its project (projectBackgrounds[projectId])
 *  3. the Main Chat zone (zoneBackgrounds.main_chat)  4. { source: "global" } (the app-wide background).
 */
export function effectiveChatBg(settings = {}, { threadId = null, projectId = null } = {}) {
  const t = scopedEntry(settings, "threadBackgrounds", threadId); if (t) return entryBg("thread", t, settings, threadId);
  const p = scopedEntry(settings, "projectBackgrounds", projectId); if (p) return entryBg("project", p, settings, projectId);
  return effectiveZoneBg("main_chat", settings);
}
/** Short status of an effective entry for the Settings lists. */
function entrySummary(e) {
  if (!e || e.source === "global") return "Global";
  if (e.mode === "none") return "None (solid)";
  if (e.mode === "image") return "Custom image";
  const name = String(e.folder).split(/[\\/]/).filter(Boolean).pop() || e.folder;
  return `Slideshow · ${name}${e.includeSubfolders ? " (+ subfolders)" : ""} · ${fmtHang(e.intervalSec)}`;
}
/** Short status of a project override for the Settings list. */
export function projectBgSummary(projectId, settings = {}) {
  const o = scopedEntry(settings, "projectBackgrounds", projectId);
  return o ? entrySummary(entryBg("project", o, settings, projectId)) : "Global";
}
/** v2.3 Short status of one chat's own Main Chat override for Settings › Background ("Global" when it follows the next level). */
export function threadBgSummary(threadId, settings = {}) {
  const o = scopedEntry(settings, "threadBackgrounds", threadId);
  return o ? entrySummary(entryBg("thread", o, settings, threadId)) : "Global";
}
/** Short status of a zone override for the Settings list. */
export const zoneBgSummary = (zoneId, settings = {}) => entrySummary(effectiveZoneBg(zoneId, settings));

/** Fisher-Yates order 0..n-1 (rng injectable for tests). */
export function shuffledOrder(n, rng = Math.random) {
  const a = Array.from({ length: Math.max(0, n) }, (_, i) => i);
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

/** Same-origin URL of one slideshow image (the server only serves folders the user picked). */
export const slideUrl = (folder, name) => `/api/bg/image?folder=${encodeURIComponent(folder)}&name=${encodeURIComponent(name)}`;
/** Uploaded image of a zone / project / chat background (scope "zone" | "project" | "thread"). */
export const scopedImageUrl = (scope, id, version) => `/api/bg/panel-image?scope=${encodeURIComponent(scope)}&id=${encodeURIComponent(id)}&v=${encodeURIComponent(version || 0)}`;
export const zoneImageUrl = (zoneId, version) => scopedImageUrl("zone", zoneId, version);
/** The image URL of an effective background entry (zone / project / thread). The first argument is ignored (legacy). */
export const entryImageUrl = (_legacyId, e) => scopedImageUrl(e.source, e.ownerId, e.imageVersion);

// ------------------------------------------------------------------ DOM: which dock cells are the sidebar zones
const panelsOfCell = (cell) => [...cell.querySelectorAll(".dock-tab[data-panel]")].map((t) => t.dataset.panel)
  .concat([...cell.querySelectorAll(".dock-pane[data-active]")].map((p) => p.dataset.active));
const isSideCell = (cell, root, side) => edgeSideOf(cell, root) === side && !panelsOfCell(cell).some(isChatPanel);
/**
 * The OUTERMOST left / right edge columns of the dock that do not hold the chat (the same columns Auto-Hide tucks):
 * { left_sidebar: [cell...], right_sidebar: [cell...] }.
 */
export function sidebarZoneCells(root) {
  const out = { left_sidebar: [], right_sidebar: [] };
  if (!root?.querySelectorAll) return out;
  for (const cell of root.querySelectorAll(".dock-cell")) {
    const side = edgeSideOf(cell, root);
    if ((side !== "left" && side !== "right") || !isSideCell(cell, root, side)) continue;
    let outer = true;
    for (let el = cell.parentElement; el && el !== root; el = el.parentElement) if (el.classList?.contains("dock-cell") && isSideCell(el, root, side)) { outer = false; break; }
    if (outer) out[side === "left" ? "left_sidebar" : "right_sidebar"].push(cell);
  }
  return out;
}
/** The element that holds a sidebar column's content (it is the element Auto-Hide slides, so the zone layer slides with it). */
export const zoneHostOf = (cell) => [...(cell?.children || [])].find((c) => !c.classList.contains("ah-strip")) || null;
/** Which zone a dock panel sits in: "main_chat" for chat panes, "left_sidebar" / "right_sidebar", or null (a centre panel). */
export function zoneOfPanel(panelId, root) {
  if (isChatPanel(panelId)) return "main_chat";
  if (!root?.querySelectorAll) return null;
  const cells = sidebarZoneCells(root);
  for (const z of ["left_sidebar", "right_sidebar"]) if (cells[z].some((c) => panelsOfCell(c).includes(panelId))) return z;
  return null;
}

// ------------------------------------------------------------------ DOM: one two-layer slideshow host

/**
 * createSlideHost(el, { loadList(folder), withToken, now }) -> { setImage(url, opts), setSlideshow(cfg), next(), prev(),
 * setPaused(b), suspend(b), clear(), status() }. The host element gets data-bgs-a / data-bgs-b ("in" | "out" | "wait")
 * and CSS variables --bgs-a / --bgs-b / --bgs-ms / --bgs-hold / --bgs-op / --bgs-blur.
 * v1.3.10 image animation: data-bgs-anim (a BG_ANIMATIONS id, absent for "none") + --bgs-anim-s (cycle seconds), and
 * data-bgs-suspended="true" while hidden or paused (CSS pauses the animation: zero work while nobody can see it).
 * setAnimation(id, sec) changes it live without reloading or restarting the slideshow.
 */
export function createSlideHost(el, { loadList, withToken = (u) => u, onChange = () => {} } = {}) {
  let front = "a"; let timer = null; let cfg = null; let list = []; let order = []; let pos = -1; let suspended = false; let paused = false; let seq = 0; let mode = "off";
  let anim = "none"; let animSec = BG_ANIM_SEC_DEFAULT;
  const set = (k, v) => { if (v == null) el.style.removeProperty(k); else el.style.setProperty(k, v); };
  const syncSuspended = () => { if (mode !== "off" && (suspended || (mode === "slideshow" && paused))) el.dataset.bgsSuspended = "true"; else delete el.dataset.bgsSuspended; };
  function applyAnim(id = anim, sec = animSec) {
    anim = bgAnimId(id); animSec = bgAnimSec(sec);
    if (mode !== "off" && anim !== "none") { el.dataset.bgsAnim = anim; set("--bgs-anim-s", `${animSec}s`); }
    else { delete el.dataset.bgsAnim; set("--bgs-anim-s", null); }
    syncSuspended();
  }
  let firstShown = false;
  let readyP = Promise.resolve();
  const stop = () => { if (timer) { clearTimeout(timer); timer = null; } };
  function show(url, tr = cfg?.transition || "crossfade", ms = cfg?.transitionMs ?? 1200) {
    const instant = !firstShown;
    firstShown = true;
    const useTr = instant ? "instant" : tr;
    const useMs = instant ? 0 : ms;
    const back = front === "a" ? "b" : "a";
    el.classList.add("bgs-host");
    el.dataset.bgsTr = useTr;
    set("--bgs-ms", `${useTr === "instant" ? 0 : useMs}ms`);
    set("--bgs-hold", `${Math.max(5, cfg?.intervalSec || 60) + 2}s`);
    el.dataset[`bgs${back.toUpperCase()}`] = "wait"; // park the incoming layer (no transition) ...
    set(`--bgs-${back}`, `url("${String(url).replace(/"/g, "%22")}")`);
    void el.offsetWidth; // ... commit it, then swap
    el.dataset[`bgs${back.toUpperCase()}`] = "in";
    el.dataset[`bgs${front.toUpperCase()}`] = el.dataset[`bgs${front.toUpperCase()}`] ? "out" : "wait";
    front = back;
  }
  const preload = (url) => new Promise((resolve) => {
    if (typeof Image === "undefined") { resolve(); return; }
    const img = new Image();
    const done = () => resolve();
    img.onload = () => { if (typeof img.decode === "function") img.decode().then(done, done); else done(); };
    img.onerror = done;
    img.src = url;
  });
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
    setSlideshow(next) {
      const run = (async () => {
      const same = mode === "slideshow" && cfg && cfg.folder === next.folder && (cfg.includeSubfolders !== false) === (next.includeSubfolders !== false);
      cfg = { ...DEFAULT_SLIDESHOW, ...next }; mode = "slideshow"; paused = Boolean(cfg.paused);
      set("--bgs-op", next.opacity != null ? String(next.opacity / 100) : null); set("--bgs-blur", next.blur ? `${next.blur}px` : null);
      applyAnim(next.animation, next.animationSec);
      if (same && list.length) { arm(); onChange(); return; }
      stop(); seq++;
      try { list = (await loadList(cfg.folder, cfg.includeSubfolders !== false)) || []; } catch { list = []; }
      if (mode !== "slideshow") return;
      order = cfg.order === "shuffle" ? shuffledOrder(list.length) : list.map((_, i) => i); pos = -1;
      if (list.length) await step(1); else onChange();
      })();
      readyP = run;
      return run;
    },
    setImage(url, { opacity = null, blur = 0, animation = "none", animationSec = BG_ANIM_SEC_DEFAULT } = {}) {
      stop(); seq++; mode = "image"; list = []; cfg = { ...DEFAULT_SLIDESHOW, transition: "crossfade", transitionMs: 400 };
      set("--bgs-op", opacity != null ? String(opacity / 100) : null); set("--bgs-blur", blur ? `${blur}px` : null);
      applyAnim(animation, animationSec);
      readyP = preload(url);
      show(url, "crossfade", 400);
    },
    whenReady: () => readyP,
    next: () => step(1), prev: () => step(-1),
    setPaused(b) { paused = Boolean(b); if (cfg) cfg.paused = paused; syncSuspended(); arm(); onChange(); },
    suspend(b) { suspended = Boolean(b); syncSuspended(); if (suspended) stop(); else arm(); },
    setAnimation(id, sec = animSec) { applyAnim(id, sec); },
    clear() {
      stop(); seq++; mode = "off"; list = []; cfg = null;
      el.classList.remove("bgs-host"); delete el.dataset.bgsA; delete el.dataset.bgsB; delete el.dataset.bgsTr; delete el.dataset.bgsAnim; delete el.dataset.bgsSuspended;
      for (const k of ["--bgs-a", "--bgs-b", "--bgs-ms", "--bgs-hold", "--bgs-op", "--bgs-blur", "--bgs-anim-s"]) set(k, null);
    },
    status: () => ({ mode, animation: mode === "off" ? "none" : anim, animationSec: animSec, count: list.length, index: list.length ? order[pos] ?? 0 : -1, position: pos, paused, name: list.length && pos >= 0 ? list[order[pos]] : "" }),
    get element() { return el; },
  };
}

// ------------------------------------------------------------------ controller (app.js)

/**
 * createBackgrounds({ api, withToken, getSettings, onSettings(settings), toast, pickFolder(title), openSettings(opts),
 *   getAppearance, setAppearance(patch), uploadGlobalImage(file), doc })
 */
export function createBackgrounds({ api, withToken = (u) => u, getSettings = () => ({}), onSettings = () => {}, toast = () => {}, pickFolder = null, pickImageOrFolder = null, openSettings = () => {}, getAppearance = () => ({}), setAppearance = () => {}, uploadGlobalImage = null, getChatContext = () => ({}), getProjects = () => [], doc = globalThis.document } = {}) {
  const loadList = async (folder, sub = true) => (await api(`/api/bg/folder?folder=${encodeURIComponent(folder)}${sub ? "&sub=1" : ""}`)).images || [];
  /** { threadId, projectId, projectName } of a chat pane ("chat" = the main chat, "chat:<threadId>" = an extra pane). */
  const chatCtx = (paneId = "chat") => { try { return getChatContext(paneId) || {}; } catch { return {}; } };
  let global = null; const panels = new Map(); // host key ("chat" | "chat:<id>" | "left_sidebar#0" ...) -> { host, key, player, layer? }
  let lastSig = ""; let observer = null; let raf = 0; let statusCb = null; let dockRoot = null;
  const notify = () => { try { statusCb?.(); } catch { /* settings closed */ } };
  const rootEl = () => dockRoot || doc.getElementById?.("dock") || null;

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

  function applyGlobal(s) {
    const g = slideshowOf(s);
    const on = s.bgMode === "slideshow" && Boolean(g.folder);
    doc.body.dataset.bgSlides = on ? "on" : "off";
    if (!on) { global?.clear(); return; }
    const h = globalHost(); if (!h) return;
    if (!global || global.element !== h) global = createSlideHost(h, { loadList, withToken, onChange: notify });
    global.setSlideshow(g);
  }
  /** v1.3.10 global animation: the slideshow host, or #appBg itself for the single global image (CSS only animates it on body[data-surface="image"]). */
  function applyGlobalAnim(s) {
    const g = slideshowOf(s); const id = bgAnimId(g.animation); const sec = bgAnimSec(g.animationSec);
    if (s.bgMode === "slideshow" && g.folder) global?.setAnimation(id, sec);
    const bg = doc.getElementById?.("appBg"); if (!bg?.dataset) return;
    const on = s.bgMode !== "slideshow" && id !== "none";
    if (on) { bg.dataset.bgsAnim = id; bg.style?.setProperty("--bgs-anim-s", `${sec}s`); }
    else { delete bg.dataset.bgsAnim; delete bg.dataset.bgsSuspended; bg.style?.removeProperty("--bgs-anim-s"); }
  }
  /** Settings minus the animation fields: changing only the animation never reloads / restarts a slideshow. */
  const noAnim = (o) => { if (!isObj(o)) return o; const { animation, animationSec, ...rest } = o; return rest; };
  // Main Chat hosts (.dock-body of a chat pane): data-pbg + .pbg-veil. Sidebar zone hosts: .zbg-host + .zbg-layer.
  const clearHost = (h, layer = null) => {
    if (!h) return;
    delete h.dataset.pbg; delete h.dataset.pbgSrc; h.querySelector?.(":scope > .pbg-veil")?.remove();
    if (layer) { layer.remove(); h.classList?.remove("zbg-host"); delete h.dataset.zbg; delete h.dataset.zbgZone; }
  };
  const ensureVeil = (h) => {
    if (!doc.createElement) return;
    let v = h.querySelector?.(":scope > .pbg-veil");
    if (!v) { v = doc.createElement("div"); v.className = "pbg-veil"; v.setAttribute("aria-hidden", "true"); h.prepend(v); }
  };
  const makeLayer = (host) => {
    const layer = doc.createElement("div"); layer.className = "zbg-layer"; layer.setAttribute("aria-hidden", "true");
    const veil = doc.createElement("div"); veil.className = "zbg-veil"; layer.appendChild(veil);
    host.prepend(layer); return layer;
  };
  /** Every background host that exists right now: { key, kind: "chat" | "zone", host, effective }. */
  function currentHosts(s) {
    const out = [];
    for (const id of ["chat", ...extraChatPanes()]) {
      const e = effectiveChatBg(s, chatCtx(id));
      out.push({ key: id, kind: "chat", host: e.source === "global" ? null : paneBodyOf(id), e });
    }
    const sideFx = { left_sidebar: effectiveZoneBg("left_sidebar", s), right_sidebar: effectiveZoneBg("right_sidebar", s) };
    if (sideFx.left_sidebar.source === "global" && sideFx.right_sidebar.source === "global") return out; // nothing to paint: skip the dock scan
    const cells = sidebarZoneCells(rootEl());
    for (const zone of ["left_sidebar", "right_sidebar"]) {
      const e = sideFx[zone];
      cells[zone].forEach((cell, i) => out.push({ key: `${zone}#${i}`, kind: "zone", zone, host: e.source === "global" ? null : zoneHostOf(cell), e }));
    }
    return out;
  }
  function applyPanels(s) {
    const want = currentHosts(s);
    const keys = new Set(want.map((w) => w.key));
    const drop = (k) => { const cur = panels.get(k); if (!cur) return; cur.player.clear(); clearHost(cur.host, cur.layer); panels.delete(k); };
    for (const k of [...panels.keys()]) if (!keys.has(k)) drop(k);
    for (const { key: id, kind, zone, host, e } of want) {
      const cur = panels.get(id);
      const key = JSON.stringify(noAnim(e));
      if (cur && (cur.host !== host || !host || !host.isConnected || (cur.layer && cur.layer.parentElement !== host))) drop(id);
      if (!host) continue;
      if (panels.get(id)?.key === key) { if (e.mode !== "none") panels.get(id).player.setAnimation(e.animation, e.animationSec); continue; }
      let entry = panels.get(id);
      if (!entry) {
        const layer = kind === "zone" ? makeLayer(host) : null;
        entry = { host, layer, player: createSlideHost(layer || host, { loadList, withToken, onChange: notify }) };
      }
      entry.key = key; panels.set(id, entry);
      if (kind === "zone") { host.classList.add("zbg-host"); host.dataset.zbg = e.mode; host.dataset.zbgZone = zone; }
      else { host.dataset.pbg = e.mode; host.dataset.pbgSrc = e.source; } // "zone" | "project" | "thread"
      if (e.mode === "none") { entry.player.clear(); if (kind === "chat") host.querySelector?.(":scope > .pbg-veil")?.remove(); }
      else {
        if (kind === "chat") ensureVeil(host);
        if (e.mode === "image") entry.player.setImage(withToken(entryImageUrl(id, e)), { opacity: e.opacity, blur: e.blur, animation: e.animation, animationSec: e.animationSec });
        else entry.player.setSlideshow(e);
      }
    }
  }
  function apply(settings = getSettings()) {
    const s = settings || {};
    const sig = JSON.stringify([s.bgMode, noAnim(s.bgSlideshow)]);
    if (sig !== lastSig) { lastSig = sig; applyGlobal(s); }
    applyGlobalAnim(s);
    applyPanels(s);
  }
  /** Re-attach zone / chat layers after the dock re-renders (columns rebuilt, panels moved, tabs switched). */
  function watchDock(root) {
    if (root) dockRoot = root;
    if (!root || observer || typeof MutationObserver === "undefined") return;
    observer = new MutationObserver(() => { if (raf) return; raf = requestAnimationFrame(() => { raf = 0; applyPanels(getSettings() || {}); }); });
    observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-active"] });
  }
  // 0 % CPU / GPU in the background: stop every timer while the window is hidden / minimised
  doc.addEventListener?.("visibilitychange", () => {
    const h = doc.hidden; global?.suspend(h); for (const p of panels.values()) p.player.suspend(h);
    const bg = doc.getElementById?.("appBg"); if (bg?.dataset) { if (h && bg.dataset.bgsAnim) bg.dataset.bgsSuspended = "true"; else delete bg.dataset.bgsSuspended; }
  });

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

  async function pickAndApplyMedia(title, { onImageFile, onFolder }) {
    if (pickImageOrFolder) {
      let res;
      try { res = await pickImageOrFolder(title); } catch (e) { toast(e?.message || String(e), { error: true }); return; }
      if (!res?.path) return;
      if (res.kind === "folder") { await onFolder(res.path); return; }
      try {
        const resolved = await api("/api/attachments/resolve-paths", { paths: [res.path] });
        const it = Array.isArray(resolved?.items) ? resolved.items[0] : null;
        if (!it) { toast("Could not read selected file", { error: true }); return; }
        if (it.kind === "folder_ref") { await onFolder(it.path); return; }
        if (it.kind === "image" && it.dataUrl) {
          const m = /^data:([^;]+);base64,(.+)$/.exec(it.dataUrl);
          if (m) {
            const bin = atob(m[2]); const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
            await onImageFile(new File([bytes], it.name, { type: m[1] || "image/png" }));
            return;
          }
        }
        toast(it.category === "image" ? "Image is larger than 25 MB" : "Please choose an image (PNG, JPG, WebP, GIF) or click Use this folder for a slideshow", { error: true });
      } catch (e) { toast(e?.message || String(e), { error: true }); }
      return;
    }
    const f = await pickImageFile();
    if (f) await onImageFile(f);
  }
  const setZoneMedia = (zone) => pickAndApplyMedia(`Background for ${zoneLabel(zone)}`, {
    onImageFile: (f) => setZoneImage(zone, f),
    onFolder: (dir) => setZoneFolder(zone, dir),
  });

  // ---- v1.3.x whole-zone backgrounds (left_sidebar / right_sidebar / main_chat)
  async function setZoneImage(zoneId, file = null) {
    const id = bgZoneId(zoneId); if (!id) return;
    const f = file || await pickImageFile(); if (!f) return;
    if (f.size > 8 * 1024 * 1024) { toast("Image is larger than 8 MB", { error: true }); return; }
    try { const r = await api("/api/bg/panel-image", { scope: "zone", targetId: id, dataUrl: await readDataUrl(f) }); const s = { ...(getSettings() || {}), zoneBackgrounds: r.zoneBackgrounds }; onSettings(s); apply(s); toast(`${zoneLabel(id)} background set`); }
    catch (e) { toast(e.message, { error: true }); }
  }
  async function setZoneFolder(zoneId, folder = null) {
    const id = bgZoneId(zoneId); if (!id) return;
    const f = folder || await chooseFolder(`Slideshow folder for the ${zoneLabel(id)}`); if (!f) return;
    try { await save({ zoneBackgrounds: { [id]: { mode: "slideshow", folder: f } } }); toast(`${zoneLabel(id)} slideshow on`); } catch (e) { toast(e.message, { error: true }); }
  }
  async function setZoneMode(zoneId, mode) {
    const id = bgZoneId(zoneId); if (!id) return;
    try {
      if (mode === "global") { await save({ zoneBackgrounds: { [id]: null } }); toast(`${zoneLabel(id)} follows the global background`); }
      else await save({ zoneBackgrounds: { [id]: { mode } } });
    } catch (e) { toast(e.message, { error: true }); }
  }
  /** v1.3.10 save one zone's animation ("" / null = follow the default: Pan & Zoom for sidebars, the global one for Main Chat). */
  async function setZoneAnimation(zoneId, animation) {
    const id = bgZoneId(zoneId); if (!id) return;
    if (effectiveZoneBg(id, getSettings() || {}).source !== "zone") { toast(`Set a ${zoneLabel(id)} image or folder first`, { error: true }); return; }
    const v = BG_ANIMATION_IDS.includes(animation) ? animation : null;
    try { await save({ zoneBackgrounds: { [id]: { animation: v } } }); } catch (e) { toast(e.message, { error: true }); }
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

  /** v1.3.19: context-sensitive, minimal Background items for one zone (single image/folder picker + Clear when set). */
  function zoneItems(zone) {
    const has = effectiveZoneBg(zone, getSettings() || {}).source === "zone";
    return [
      { label: "Select image or folder…", icon: "▣", action: () => setZoneMedia(zone) },
      { label: "Clear background", icon: "↺", hidden: !has, action: () => setZoneMode(zone, "global") },
    ];
  }
  /** v2.3 Right-click "Background ▸" on a chat pane: the same clean shape as every sidebar menu — ONE picker (Main Chat
   *  zone), "Clear background" only when set, and "Background settings…". Per-chat and per-project backgrounds live in
   *  Settings › Appearance › Background ("This Chat Background" / "Project Backgrounds"), so nothing is lost. */
  function chatMenu(paneId) {
    const { projectId = null } = chatCtx(paneId);
    return { label: "Background", icon: "🖼", submenu: [
      ...zoneItems("main_chat"),
      { label: "Background settings…", icon: "⚙", action: () => openSettings({ focus: projectId ? `project:${projectId}` : "main_chat" }) },
    ] };
  }

  /** Right-click "Background ▸" for a dock panel: edits ONLY the zone the panel sits in (never one card). */
  function menu(panelId) {
    if (isChatPanel(panelId)) return chatMenu(panelId);
    if (!panelId) return null;
    const zone = zoneOfPanel(panelId, rootEl());
    if (!zone) return null;
    return { label: "Background", icon: "🖼", submenu: [
      ...zoneItems(zone),
      { label: "Background settings…", icon: "⚙", action: () => openSettings({ focus: zone }) },
    ] };
  }

  /** Save one zone's animation speed (seconds per sweep / zoom); null = follow the Global pan speed again. */
  async function setZoneAnimationSec(zoneId, sec) {
    const id = bgZoneId(zoneId); if (!id) return;
    if (effectiveZoneBg(id, getSettings() || {}).source !== "zone") { toast(`Set a ${zoneLabel(id)} image or folder first`, { error: true }); return; }
    const v = sec == null || sec === "" ? null : bgAnimSec(sec);
    try { await save({ zoneBackgrounds: { [id]: { animationSec: v } } }); } catch (e) { toast(e.message, { error: true }); }
  }

  // ---------------------------------------------------------------- Settings › Appearance & Customizer
  const PAN_SLIDER = [10, 90];
  const PAN_OFF_NOTE = "Pick an Image Animation to set its speed";
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  function currentMode(s) {
    if (s.bgMode === "slideshow") return "slideshow";
    const a = getAppearance() || {};
    return a.surface === "image" && a.bgImage ? "image" : a.surface === "pattern" ? "pattern" : "none";
  }
  /** v1.3.10 the compact per-zone animation <select>: sidebars show their effective animation (Pan & Zoom by default),
   *  Main Chat also offers "Follow global" (= no animation saved on the zone). Disabled until the zone has an image / slideshow. */
  function zoneAnimSelectHtml(id, s) {
    const e = effectiveZoneBg(id, s); const on = e.source === "zone" && e.mode !== "none";
    const saved = isObj(s.zoneBackgrounds?.[id]) && BG_ANIMATION_IDS.includes(s.zoneBackgrounds[id].animation) ? s.zoneBackgrounds[id].animation : "";
    const follow = !Object.hasOwn(BG_ANIM_ZONE_DEFAULTS, id);
    const sel = follow ? saved : saved || BG_ANIM_ZONE_DEFAULTS[id];
    const opts = (follow ? [["", `Follow global (${bgAnimLabel(bgAnimId(slideshowOf(s).animation))})`]] : []).concat(BG_ANIMATIONS);
    return `<select class="pbg-anim" data-zbg-anim="${id}" aria-label="${esc(zoneLabel(id))} image animation" title="${on ? "Image animation" : "Set an image or folder first"}"${on ? "" : " disabled"}>${opts.map(([k, l]) => `<option value="${k}"${k === sel ? " selected" : ""}>${esc(l)}</option>`).join("")}</select>`;
  }
  /** Pan speed row under a zone's Image Animation: always shown with the Motion card, disabled while the zone is static.
   *  No saved animationSec = the zone follows the Global pan speed (effectiveZoneBg already falls back to it). */
  function zonePanRowHtml(id, s) {
    const e = effectiveZoneBg(id, s);
    const off = e.source !== "zone" || e.mode === "none" || bgAnimId(e.animation) === "none";
    const own = isObj(s.zoneBackgrounds?.[id]) && Number.isFinite(s.zoneBackgrounds[id].animationSec);
    const sec = Math.min(PAN_SLIDER[1], Math.max(PAN_SLIDER[0], bgAnimSec(e.animationSec)));
    const sp = bgSpeedLabel(e.animation);
    const hint = off ? PAN_OFF_NOTE : own ? `This panel's own speed · ${sp.hint.charAt(0).toLowerCase()}${sp.hint.slice(1)}` : `Following Global (${bgAnimSec(slideshowOf(s).animationSec)}s)`;
    return `<div class="opt-row${off ? " bgs-pan-off" : ""}" data-zbg-pan-row="${id}"${off ? ` title="${PAN_OFF_NOTE}"` : ""}>
              <div class="opt-row-info"><span class="opt-row-title" data-zbg-speed-label="${id}">${esc(bgSpeedTitle(e.animation))}</span><span class="opt-row-hint" data-zbg-pan-note="${id}">${esc(hint)}</span></div>
              <div class="opt-row-ctl">${own && !off ? `<button type="button" class="btn sm ghost" data-zbg-pan-reset="${id}" title="Follow the Global speed">Use Global</button>` : ""}<span class="opt-range-wrap"><input type="range" class="rng" data-zbg-pan="${id}" min="${PAN_SLIDER[0]}" max="${PAN_SLIDER[1]}" step="1" value="${sec}" aria-label="${esc(zoneLabel(id))} ${esc(sp.label.toLowerCase())}"${off ? " disabled" : ""}><span class="opt-val-pill" data-zbg-panv="${id}">${sec}s</span></span></div>
            </div>`;
  }
  function zoneRowsHtml(s) {
    return BG_ZONES.map(([id, label]) => {
      const e = effectiveZoneBg(id, s); const on = e.source === "zone";
      const srcMode = !on ? "global" : e.mode;
      const hasMedia = on && (e.mode === "image" || e.mode === "slideshow");
      const imgUrl = e.mode === "image" ? withToken(zoneImageUrl(id, e.imageVersion)) : "";
      const safeImg = imgUrl ? ` style="background-image:url('${esc(imgUrl)}')"` : "";
      return `<div class="opt-zone-wrap${on ? " on" : ""}" data-zbg-row="${id}">
        <div class="opt-kicker">Panel Background</div>
        <div class="opt-card opt-zone-card">
          <div class="opt-seg" data-zbg-seg="${id}">
            <button type="button" class="swatch${srcMode === "global" ? " on" : ""}" data-zbg-reset="${id}"${on ? "" : " disabled"} title="Follow the global background">Follow Global</button>
            <button type="button" class="swatch${srcMode === "none" ? " on" : ""}" data-zbg-none="${id}"${on && e.mode === "none" ? " disabled" : ""}>Solid</button>
            <button type="button" class="swatch${srcMode === "image" ? " on" : ""}" data-zbg-img="${id}">Custom Image</button>
            <button type="button" class="swatch${srcMode === "slideshow" ? " on" : ""}" data-zbg-folder="${id}">Slideshow</button>
          </div>
          <div class="opt-img-banner opt-zone-banner"${safeImg}${srcMode === "image" ? "" : " hidden"}>
            <span class="opt-img-meta pbg-state" title="${esc(on && e.folder ? e.folder : "")}">${esc(zoneBgSummary(id, s))}</span>
            <span class="opt-img-acts"><button type="button" class="btn sm" data-zbg-img="${id}">Change Image</button><button type="button" class="btn sm ghost" data-zbg-reset="${id}">Clear</button></span>
          </div>
          <div class="opt-zone-folder"${srcMode === "slideshow" ? "" : " hidden"}>
            <div class="opt-row-info"><span class="opt-row-title">Slideshow Folder</span><span class="opt-row-hint" title="${esc(e.folder || "")}">${esc(e.folder || "No folder selected")}</span></div>
            <span class="opt-row-ctl"><button type="button" class="btn sm" data-zbg-folder="${id}">Change Folder…</button><button type="button" class="btn sm ghost" data-zbg-reset="${id}">Clear</button></span>
          </div>
          <div class="opt-zone-status"${srcMode === "image" ? " hidden" : ""}><span class="pbg-name" hidden>${esc(label)}</span><span class="pbg-state" title="${esc(on && e.folder ? e.folder : "")}">${esc(zoneBgSummary(id, s))}</span></div>
        </div>
        <div class="opt-zone-motion" data-zbg-motion="${id}"${hasMedia ? "" : " hidden"}>
          <div class="opt-kicker">Motion</div>
          <div class="opt-card">
            <div class="opt-row">
              <div class="opt-row-info"><span class="opt-row-title">Image Animation</span><span class="opt-row-hint">Slow pan or zoom across this panel's background</span></div>
              <div class="opt-row-ctl">${zoneAnimSelectHtml(id, s)}</div>
            </div>
            ${zonePanRowHtml(id, s)}
          </div>
        </div>
      </div>`;
    }).join("");
  }
  function projectRowsHtml(s) {
    const list = (() => { try { return getProjects() || []; } catch { return []; } })();
    if (!list.length) return `<div class="muted" style="padding:12px 0">No projects yet — add one from the sidebar.</div>`;
    return list.map((p) => {
      const o = scopedEntry(s, "projectBackgrounds", p.id); const on = Boolean(o);
      return `<div class="pbg-row${on ? " on" : ""}" data-prbg-row="${esc(p.id)}"><span class="pbg-name">${esc(p.name || p.id)}</span><span class="pbg-state" title="${esc(on && o.folder ? o.folder : "")}">${esc(projectBgSummary(p.id, s))}</span>
        <span class="pbg-acts"><button type="button" class="btn sm" data-prbg-img="${esc(p.id)}">Image…</button><button type="button" class="btn sm" data-prbg-folder="${esc(p.id)}">Folder…</button><button type="button" class="btn sm ghost" data-prbg-none="${esc(p.id)}"${on && o.mode === "none" ? " disabled" : ""}>Solid</button><button type="button" class="btn sm ghost" data-prbg-reset="${esc(p.id)}"${on ? "" : " disabled"} title="Back to the Main Chat zone / global background">Reset</button></span></div>`;
    }).join("");
  }
  /** v2.3 "This Chat Background": the open chat's own override (moved here from the chat right-click menu). */
  function threadRowHtml(s) {
    const { threadId = null, threadTitle = "" } = chatCtx("chat");
    if (!threadId) return `<div class="muted" style="padding:12px 0">Open a chat to give it its own background.</div>`;
    const o = scopedEntry(s, "threadBackgrounds", threadId); const on = Boolean(o);
    const name = String(threadTitle || "This chat").slice(0, 60);
    return `<div class="pbg-row${on ? " on" : ""}" data-thbg-row="${esc(threadId)}"><span class="pbg-name">${esc(name)}</span><span class="pbg-state" title="${esc(on && o.folder ? o.folder : "")}">${esc(threadBgSummary(threadId, s))}</span>
        <span class="pbg-acts"><button type="button" class="btn sm" data-thbg-img="${esc(threadId)}">Image…</button><button type="button" class="btn sm" data-thbg-folder="${esc(threadId)}">Folder…</button><button type="button" class="btn sm ghost" data-thbg-none="${esc(threadId)}"${on && o.mode === "none" ? " disabled" : ""}>Solid</button><button type="button" class="btn sm ghost" data-thbg-reset="${esc(threadId)}"${on ? "" : " disabled"} title="Back to the project / Main Chat zone / global background">Reset</button></span></div>`;
  }
  function settingsHtml() {
    const s = getSettings() || {}; const g = slideshowOf(s); const mode = currentMode(s);
    const preset = HANG_PRESETS.some(([v]) => v === g.intervalSec);
    const anim = bgAnimId(g.animation);
    const isSlide = mode === "slideshow";
    const isMedia = mode === "image" || isSlide;
    return `<div class="set-sec bgs-sec" data-bg-global>
        <div class="opt-kicker">Background Source</div>
        <div class="opt-card opt-card-pad">
          <div class="swatches opt-seg" data-bgmodes>${BG_MODE_LABELS.map(([k, l]) => `<button type="button" class="swatch${k === mode ? " on" : ""}" data-bgmode="${k}">${l}</button>`).join("")}</div>
          <div data-bg-slot="solid"${mode === "none" ? "" : " hidden"}></div>
          <div data-bg-slot="pattern"${mode === "pattern" ? "" : " hidden"}></div>
          <div data-bg-slot="image"${mode === "image" ? "" : " hidden"}></div>
          <div data-bgs-panel="slideshow"${isSlide ? "" : " hidden"}>
            <div class="bgs-folder"><label class="field">Slideshow folder<span class="key-row"><input type="text" data-bgs-folder spellcheck="false" placeholder="C:\\Pictures\\Wallpapers" value="${esc(g.folder)}"><button type="button" class="btn sm" data-bgs-browse>${pickFolder ? "Choose folder…" : "Use folder"}</button></span><small data-bgs-count>${g.folder ? "Folder set" : "No folder picked yet"}</small></label></div>
            <div class="opt-row" data-bgs-playback${g.folder ? "" : " hidden"}>
              <div class="opt-row-info"><span class="opt-row-title">Playback</span><span class="opt-row-hint" data-bgs-status></span></div>
              <div class="opt-row-ctl"><span class="bgs-transport"><button type="button" class="btn sm" data-bgs-prev aria-label="Previous image">⏮ Prev</button><button type="button" class="btn sm" data-bgs-pause aria-pressed="${g.paused}">${g.paused ? "▶ Play" : "⏸ Pause"}</button><button type="button" class="btn sm" data-bgs-next aria-label="Next image">Next ⏭</button></span></div>
            </div>
          </div>
        </div>
        <div data-bgs-timing${isSlide ? "" : " hidden"}>
          <div class="opt-kicker">Timing &amp; Transition</div>
          <div class="opt-card">
            <label class="field">Hang time <b class="rv" data-bgs-hangv>${fmtHang(g.intervalSec)}</b><span class="swatches bgs-hang">${HANG_PRESETS.map(([v, l]) => `<button type="button" class="swatch${v === g.intervalSec ? " on" : ""}" data-bgs-hang="${v}">${l}</button>`).join("")}<input type="number" class="bgs-custom" data-bgs-custom min="5" max="86400" step="1" value="${preset ? "" : g.intervalSec}" placeholder="custom s" aria-label="Custom hang time in seconds"></span></label>
            <label class="field">Transition<select data-bgs-trans>${TRANSITIONS.map(([k, l]) => `<option value="${k}"${k === g.transition ? " selected" : ""}>${l}</option>`).join("")}</select><small>How one image hands over to the next</small></label>
            <label class="field" data-bgs-trans-speed${g.transition === "instant" ? " hidden" : ""}>Transition speed <b class="rv" data-bgs-msv>${(g.transitionMs / 1000).toFixed(1)}s</b><input type="range" class="rng" data-bgs-ms min="0" max="5000" step="100" value="${g.transitionMs}"><small>0–5 s</small></label>
            <div class="opt-row">
              <div class="opt-row-info"><span class="opt-row-title">Order &amp; Subfolders</span><span class="opt-row-hint">Shuffle order and scan nested folders</span></div>
              <div class="opt-row-ctl"><span class="swatches opt-seg-sm">${[["shuffle", "Shuffle"], ["sequential", "In order"]].map(([k, l]) => `<button type="button" class="swatch${k === g.order ? " on" : ""}" data-bgs-order="${k}">${l}</button>`).join("")}</span><label class="chk bgs-sub"><input type="checkbox" data-bgs-sub${g.includeSubfolders !== false ? " checked" : ""}> Include subfolders</label></div>
            </div>
          </div>
        </div>
        <div data-bgs-display${mode === "none" ? " hidden" : ""}>
          <div class="opt-kicker" data-bgs-display-kicker>${isMedia ? "Display &amp; Motion" : "Display"}</div>
          <div class="opt-card">
            <div data-bg-slot="display"></div>
            <label class="field" data-bgs-anim-wrap${isMedia ? "" : " hidden"}>Image animation<select data-bgs-anim>${BG_ANIMATIONS.map(([k, l]) => `<option value="${k}"${k === anim ? " selected" : ""}>${esc(l)}</option>`).join("")}</select><small>Slow pan or zoom of the background image</small></label>
            <label class="field${anim === "none" ? " bgs-pan-off" : ""}" data-bgs-pan-wrap${isMedia ? "" : " hidden"}${anim === "none" ? ` title="${PAN_OFF_NOTE}"` : ""}><span data-bgs-speed-label>${esc(bgSpeedLabel(anim).label)}</span> <b class="rv" data-bgs-animv>${bgAnimSec(g.animationSec)}s</b><input type="range" class="rng" data-bgs-anim-sec min="${PAN_SLIDER[0]}" max="${PAN_SLIDER[1]}" step="1" value="${Math.min(PAN_SLIDER[1], Math.max(PAN_SLIDER[0], bgAnimSec(g.animationSec)))}"${anim === "none" ? " disabled" : ""}><small data-bgs-pan-note>${anim === "none" ? PAN_OFF_NOTE : bgSpeedLabel(anim).hint}</small></label>
          </div>
        </div>
      </div>
      <div class="set-sec pbg-sec" data-bg-zones>
        <div class="pbg-list" data-zbg-list>${zoneRowsHtml(s)}</div></div>
      <div class="set-sec pbg-sec" data-bg-thread><h3>This Chat Background</h3><p class="desc">Give only the open chat its own Main Chat image or folder slideshow (it wins over its project and the Main Chat zone).</p>
        <div class="opt-card"><div class="pbg-list" data-thbg-list>${threadRowHtml(s)}</div></div></div>
      <div class="set-sec pbg-sec" data-bg-projects><h3>Project Backgrounds</h3><p class="desc">Give every chat inside a project the same Main Chat image or folder slideshow (e.g. your game's <b>ConceptArt</b> folder; subfolders included).</p>
        <div class="opt-card"><div class="pbg-list" data-prbg-list>${projectRowsHtml(s)}</div></div></div>`;
  }
  function wireSettings(c, { focus = null } = {}) {
    const q = (sel) => c.querySelector(sel);
    let uiMode = currentMode(getSettings() || {});
    const redrawPanels = () => {
      const l = q("[data-zbg-list]");
      if (l) {
        const hid = new Set([...l.querySelectorAll("[data-zbg-row]")].filter((r) => r.hidden).map((r) => r.dataset.zbgRow));
        l.innerHTML = zoneRowsHtml(getSettings() || {});
        if (hid.size) l.querySelectorAll("[data-zbg-row]").forEach((r) => { r.hidden = hid.has(r.dataset.zbgRow); });
      }
      const pl = q("[data-prbg-list]"); if (pl) pl.innerHTML = projectRowsHtml(getSettings() || {});
      const tl = q("[data-thbg-list]"); if (tl) tl.innerHTML = threadRowHtml(getSettings() || {});
      c.dispatchEvent(new CustomEvent("hmd:bgredraw"));
    };
    const syncStatus = () => {
      const st = q("[data-bgs-status]"); if (!st) return;
      const x = global?.status();
      st.textContent = x && x.mode === "slideshow" ? (x.count ? `Image ${x.position + 1} of ${x.count}${x.paused ? " · paused" : ""}` : "No images in this folder") : "";
      const cnt = q("[data-bgs-count]"); if (cnt && x?.mode === "slideshow") cnt.textContent = `${x.count} image${x.count === 1 ? "" : "s"} found`;
    };
    statusCb = () => { if (c.isConnected) syncStatus(); else statusCb = null; };
    const markGlobal = () => {
      const s = getSettings() || {}; const g = slideshowOf(s); const actual = currentMode(s);
      const mode = uiMode || actual;
      const isSlide = mode === "slideshow";
      const isMedia = mode === "image" || isSlide;
      const anim = bgAnimId(g.animation);
      c.querySelectorAll("[data-bgmode]").forEach((b) => b.classList.toggle("on", b.dataset.bgmode === mode));
      c.querySelectorAll("[data-bgs-hang]").forEach((b) => b.classList.toggle("on", Number(b.dataset.bgsHang) === g.intervalSec));
      c.querySelectorAll("[data-bgs-order]").forEach((b) => b.classList.toggle("on", b.dataset.bgsOrder === g.order));
      const hv = q("[data-bgs-hangv]"); if (hv) hv.textContent = fmtHang(g.intervalSec);
      const pz = q("[data-bgs-pause]"); if (pz) { pz.textContent = g.paused ? "▶ Play" : "⏸ Pause"; pz.setAttribute("aria-pressed", String(g.paused)); }
      const setHide = (sel, hide) => { const el = q(sel); if (el) el.hidden = Boolean(hide); };
      setHide('[data-bg-slot="solid"]', mode !== "none");
      setHide('[data-bg-slot="pattern"]', mode !== "pattern");
      setHide('[data-bg-slot="image"]', mode !== "image");
      setHide('[data-bgs-panel="slideshow"]', !isSlide);
      setHide("[data-bgs-playback]", !isSlide || !g.folder);
      setHide("[data-bgs-timing]", !isSlide);
      setHide("[data-bgs-trans-speed]", !isSlide || g.transition === "instant");
      setHide("[data-bgs-display]", mode === "none");
      setHide("[data-bgs-anim-wrap]", !isMedia);
      setHide("[data-bgs-pan-wrap]", !isMedia);
      const pw = q("[data-bgs-pan-wrap]");
      if (pw) {
        const off = anim === "none";
        pw.classList.toggle("bgs-pan-off", off);
        if (off) pw.setAttribute("title", PAN_OFF_NOTE); else pw.removeAttribute("title");
        const r = q("[data-bgs-anim-sec]"); if (r) r.disabled = off;
        const n = q("[data-bgs-pan-note]"); if (n) n.textContent = off ? PAN_OFF_NOTE : bgSpeedLabel(anim).hint;
        const lb = q("[data-bgs-speed-label]"); if (lb) lb.textContent = bgSpeedLabel(anim).label;
      }
      const dk = q("[data-bgs-display-kicker]"); if (dk) dk.textContent = isMedia ? "Display & Motion" : "Display";
      c.dispatchEvent(new CustomEvent("hmd:bgmode", { detail: { mode } }));
      syncStatus();
    };
    const saveShow = async (patch) => { await setGlobal({ bgSlideshow: patch }); markGlobal(); };
    const useFolder = async (f) => {
      if (!f) return;
      uiMode = "slideshow";
      const inp = q("[data-bgs-folder]"); if (inp) inp.value = f;
      try { await save({ bgSlideshow: { folder: f }, bgMode: "slideshow" }); if ((getAppearance()?.panelAlpha ?? 100) >= 98) setAppearance({ panelAlpha: 84 }); toast("Folder slideshow on"); } catch (e) { toast(e.message, { error: true }); }
      markGlobal();
    };
    c.querySelectorAll("[data-bgmode]").forEach((b) => (b.onclick = async () => {
      const k = b.dataset.bgmode;
      uiMode = k;
      markGlobal();
      if (k === "slideshow") {
        const f = slideshowOf(getSettings()).folder || q("[data-bgs-folder]")?.value.trim();
        if (f) await useFolder(f);
        return;
      }
      if (k === "image" && !getAppearance()?.bgImage) {
        return; // stays cleanly on Custom Image panel so user can click Choose Image…
      }
      setAppearance({ surface: k === "none" ? "solid" : k, ...(k === "pattern" && getAppearance()?.pattern === "none" ? { pattern: "hex" } : {}) });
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
    q("[data-bgs-anim]")?.addEventListener("change", async (e) => { await saveShow({ animation: bgAnimId(e.target.value) }); redrawPanels(); });
    q("[data-bgs-anim-sec]")?.addEventListener("input", (e) => { const v = q("[data-bgs-animv]"); if (v) v.textContent = `${bgAnimSec(e.target.value)}s`; });
    q("[data-bgs-anim-sec]")?.addEventListener("change", async (e) => { await saveShow({ animationSec: bgAnimSec(e.target.value) }); redrawPanels(); });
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
    q("[data-zbg-list]")?.addEventListener("click", async (e) => {
      const b = e.target.closest("button"); if (!b) return;
      if (b.dataset.zbgImg) await setZoneImage(b.dataset.zbgImg);
      else if (b.dataset.zbgFolder) {
        const typed = pickFolder ? null : await askInline(b.closest(".opt-zone-wrap"));
        await setZoneFolder(b.dataset.zbgFolder, typed);
      } else if (b.dataset.zbgNone) await setZoneMode(b.dataset.zbgNone, "none");
      else if (b.dataset.zbgReset) await setZoneMode(b.dataset.zbgReset, "global");
      else if (b.dataset.zbgPanReset) await setZoneAnimationSec(b.dataset.zbgPanReset, null);
      redrawPanels();
    });
    q("[data-zbg-list]")?.addEventListener("change", async (e) => {
      const pan = e.target.closest?.("input[data-zbg-pan]");
      if (pan) { await setZoneAnimationSec(pan.dataset.zbgPan, pan.value); redrawPanels(); return; }
      const sel = e.target.closest?.("select[data-zbg-anim]"); if (!sel) return;
      await setZoneAnimation(sel.dataset.zbgAnim, sel.value);
      redrawPanels();
    });
    q("[data-zbg-list]")?.addEventListener("input", (e) => {
      const pan = e.target.closest?.("input[data-zbg-pan]"); if (!pan) return;
      const v = c.querySelector(`[data-zbg-panv="${pan.dataset.zbgPan}"]`); if (v) v.textContent = `${bgAnimSec(pan.value)}s`;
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
    q("[data-thbg-list]")?.addEventListener("click", async (e) => {
      const b = e.target.closest("button"); if (!b) return;
      if (b.dataset.thbgImg) await setScopedImage("thread", b.dataset.thbgImg);
      else if (b.dataset.thbgFolder) {
        const typed = pickFolder ? null : await askInline(b.closest(".pbg-row"));
        await setScopedFolder("thread", b.dataset.thbgFolder, "", typed);
      } else if (b.dataset.thbgNone) await setScopedMode("thread", b.dataset.thbgNone, "none");
      else if (b.dataset.thbgReset) await setScopedMode("thread", b.dataset.thbgReset, "global");
      redrawPanels();
    });
    markGlobal();
    if (focus) {
      const pf = String(focus).startsWith("project:") ? String(focus).slice(8) : null;
      const zf = bgZoneId(focus);
      const el = focus === "global" ? q("[data-bg-global]") : focus === "thread" ? q("[data-bg-thread]") : pf ? [...c.querySelectorAll("[data-prbg-row]")].find((r) => r.dataset.prbgRow === pf) || q("[data-bg-projects]") : zf ? q(`[data-zbg-row="${zf}"]`) : q("[data-bg-zones]");
      if (el) { el.classList.add("bg-focus"); setTimeout(() => el.classList.remove("bg-focus"), 2400); }
    }
    return { redraw: () => { redrawPanels(); markGlobal(); } };
  }

  const whenReady = () => Promise.allSettled([
    global?.whenReady?.(),
    ...[...panels.values()].map((v) => v.player?.whenReady?.()),
  ]);

  return { apply, whenReady, watchDock, menu, settingsHtml, wireSettings, setZoneAnimation, setZoneAnimationSec, setZoneImage, setZoneFolder, setZoneMode, setScopedImage, setScopedFolder, setScopedMode, zoneOf: (panelId) => zoneOfPanel(panelId, rootEl()), get global() { return global; }, panelHost: (id) => panels.get(id)?.host || null, zoneHosts: (zone) => [...panels.entries()].filter(([k]) => k.startsWith(`${zone}#`)).map(([, v]) => v.host) };
}
