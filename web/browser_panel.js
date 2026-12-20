// v1.2.22 / v1.3.0 Built-In Interactive Browser panel (dockable "Browser" stage tab).
// Inside the desktop app, every tab is a real docked WebView2 page (deps.native = { invoke, listen }):
// web/native_view.js decides when it is on screen, web/airspace.js spots everything that must be above it.
// Wave 3: Full Chrome parity (History, Bookmarks + Bar + Import, Omnibox autocomplete, Downloads drawer + confirm +
// live Pause/Resume/Cancel, Private tabs, Tab Sleeping + 60-tab soft cap / 24-tab live LRU cap, Browser Settings,
// Clear Browsing Data, Print / Save MHTML / View Source / Find / PiP, per-origin zoom) + all stability fixes.
// Wave 6: Unified single-row 50/50 dockable Browser bar (Tabs + Address independently dockable to Top / Left / Right /
// Bottom with draggable middle divider & edge-to-stage border splitters), ultra-clean toolbar + ••• overflow menu,
// independent Browser Bar Auto-Hide (0.2 s edge hold + WebView2 airspace), and Google default homepage.
// Pure helpers (keyEventPayload, modifiersOf, pointerButton, wheelDelta, canvasPoint) are unit-tested in Node.

import { resolveAddressInput, SEARCH_ENGINES, DEFAULT_HOMEPAGE } from "./address_bar.js";
import { createNativeView } from "./native_view.js";
import { createAirspace } from "./airspace.js";
import { beginResize, cssZoom } from "./hold_move.js";
import { LENS_RESET_BIND } from "./lens_zoom.js";
import { createReveal, makeStrip, BROWSER_EDGE_HOLD_MS } from "./auto_hide.js";
import * as T from "./browser_tabs.js";
import { createTabStrip, groupName, hostOf, tabTitle } from "./browser_strip.js";
import { createBrowserData } from "./browser_data.js";
import { DEV_SERVERS, homeMarkup, createBrowserHome } from "./browser_home.js";
import {
  BAR_EDGES, BAR_EDGE_LABELS, BAR_LIMITS, DEFAULT_BAR_LAYOUT,
  normalizeBarLayout, readBarLayout, writeBarLayout, edgeAssignments,
  edgeSizeOf, withEdgeSize, clampSplitPct, midSplitDragAction, resizeEdgeResult,
  barEdgeForPoint, dropZoneRect, barDropTarget, isVerticalEdge,
  chevronSvg, pushEdgeDock, removeEdgeDock, popEdgeDock, syncEdgeDock,
} from "./browser_bar_layout.js";

export { DEFAULT_HOMEPAGE };
/** v1.3.12: the home page Local Dev strip (the general sites live in the Speed Dial). */
export const QUICK_LAUNCH = DEV_SERVERS;
export const MOVE_THROTTLE_MS = 33;
export const VIEWPORT_DEBOUNCE_MS = 220;

/** CDP modifier bitmask: Alt 1, Ctrl 2, Meta 4, Shift 8. */
export const modifiersOf = (e) => (e?.altKey ? 1 : 0) | (e?.ctrlKey ? 2 : 0) | (e?.metaKey ? 4 : 0) | (e?.shiftKey ? 8 : 0);
/** DOM PointerEvent.button -> CDP button name. */
export const pointerButton = (b) => ({ 0: "left", 1: "middle", 2: "right", 3: "back", 4: "forward" }[b] || "left");
/** DOM WheelEvent delta (pixels / lines / pages) -> pixels. */
export function wheelDelta(e, pageH = 800) {
  const k = e?.deltaMode === 1 ? 40 : e?.deltaMode === 2 ? pageH : 1;
  return { deltaX: Math.round((Number(e?.deltaX) || 0) * k), deltaY: Math.round((Number(e?.deltaY) || 0) * k) };
}
/** Client point -> page (viewport) coordinates for a canvas shown at `rect` while the page is `vw` x `vh`. */
export function canvasPoint(clientX, clientY, rect, vw, vh) {
  const w = rect?.width || 1; const h = rect?.height || 1;
  return { x: Math.max(0, Math.min(vw, Math.round(((clientX - rect.left) * vw) / w))), y: Math.max(0, Math.min(vh, Math.round(((clientY - rect.top) * vh) / h))) };
}
const KEY_TEXT = { Enter: "\r", Tab: "\t" };
/** DOM KeyboardEvent -> /api/browser/input key payload (printable keys carry `text`, shortcuts never do). */
export function keyEventPayload(e, type) {
  const mods = modifiersOf(e);
  const p = { kind: "key", type, key: String(e.key || "").slice(0, 32), code: String(e.code || "").slice(0, 32), windowsVirtualKeyCode: Number(e.keyCode) || 0, modifiers: mods };
  if (type === "keyDown") {
    const printable = typeof e.key === "string" && [...e.key].length === 1 && !e.ctrlKey && !e.metaKey;
    const text = printable ? e.key : KEY_TEXT[e.key];
    if (text) p.text = text;
    else p.type = "rawKeyDown";
    if (e.repeat) p.autoRepeat = true;
  }
  return p;
}

const GLOBE = '<svg viewBox="0 0 24 24" aria-hidden="true"><use href="#i-globe"/></svg>';

/** v1.2.34 Full State Memory: last page shown in the built-in browser. */
export const LAST_URL_KEY = "hmd_browser_url";
/** v1.2.34: "0" = the user switched the native page off. */
export const NATIVE_KEY = "hmd_browser_native";
export const ZOOM_STEPS = Object.freeze([0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5]);
/** Next zoom step up (dir > 0) or down, from any current zoom. */
export const nextZoom = (z, dir) => (dir > 0 ? ZOOM_STEPS.find((s) => s > z + 0.005) ?? ZOOM_STEPS.at(-1) : ZOOM_STEPS.findLast((s) => s < z - 0.005) ?? ZOOM_STEPS[0]);
/** Viewport rect -> { x, y, width, height } inside the window, on whole device pixels (no blurry or 1 px off edges). */
export function pageBounds(rect, vw, vh, dpr = 1) {
  const px = (v, max) => Math.round(Math.max(0, Math.min(max, v)) * dpr) / dpr;
  const l = px(rect.left, vw); const t = px(rect.top, vh);
  return { x: l, y: t, width: Math.max(0, px(rect.right, vw) - l), height: Math.max(0, px(rect.bottom, vh) - t) };
}
/** The shell said no to this address (as opposed to: the native page does not work here). */
const isAddressError = (m) => /^(?:only http|blocked:|that does not look|addresses with)/i.test(m);

/**
 * root: the #view-browser section. deps: { api, apiPatch?, apiDelete?, withToken, esc, toast, attach(file),
 * annotate(target), openExternal(url), pickFolder?, EventSourceImpl?, native?: { invoke(cmd, args), listen(fn) },
 * attachShot?(dataUrl, name), getBlockedCombos?(), runCombo?(combo), promptText?({ title, label, value }),
 * isMenuOpen?(), getTopBarAutoHide?(), toggleTopBarAutoHide?(), onBarLayoutChange?() }.
 */
export function createBrowserPanel(root, { api, apiPatch = null, apiDelete = null, withToken, esc, toast, attach, annotate, openExternal, pickFolder = null,
  EventSourceImpl = globalThis.EventSource, native = null, attachShot = null,
  getBlockedCombos = () => new Set(), runCombo = () => {}, promptText = async () => null, promptColor = async () => null,
  isMenuOpen = () => false, openOverlayMenu = null, getTopBarAutoHide = () => false, toggleTopBarAutoHide = null, onBarLayoutChange = () => {},
  onPaneDrag = null, onPaneMiddleClick = null, paneMenu = null, openOptionsPage = null,
  onLeftAltSync = null, onLensZoom = null, onTabAudio = null, onTabMuted = null, onTabGone = null } = {}) {
  root.classList.add("br-panel");
  root.innerHTML = `
    <div class="br-shell" data-tabs-edge="top" data-addr-edge="top">
      <div class="br-edge br-edge-top" data-br-edge="top" data-no-hold>
        <div class="br-edge-inner"></div>
        <button type="button" class="br-edge-expand" data-br-expand="top" data-side="top" aria-label="Show top browser bar" data-tip="Show Browser bar" hidden><span class="br-arrow" aria-hidden="true"></span></button>
      </div>
      <div class="br-edge-splitter" data-br-edge-split="top" role="separator" aria-orientation="horizontal" aria-label="Resize top browser bar" data-tip="Resize bar" data-no-hold hidden></div>
      <div class="br-mid">
        <div class="br-edge br-edge-left" data-br-edge="left" data-no-hold hidden>
          <div class="br-edge-inner"></div>
          <button type="button" class="br-edge-expand" data-br-expand="left" data-side="left" aria-label="Show left browser bar" data-tip="Show Browser bar" hidden><span class="br-arrow" aria-hidden="true"></span></button>
        </div>
        <div class="br-edge-splitter" data-br-edge-split="left" role="separator" aria-orientation="vertical" aria-label="Resize left browser bar" data-tip="Resize bar" data-no-hold hidden></div>
        <div class="br-center">
          <div class="br-bbar" hidden data-no-hold></div>
          <div class="br-progress" hidden></div>
          <div class="br-stage" id="browserStage" data-no-hold>
            <canvas class="br-canvas" tabindex="0" aria-label="Web page (click to interact, type to send keys)" hidden></canvas>
            <img class="br-still" alt="" hidden>
            <div class="br-idle">${homeMarkup({ esc, globe: GLOBE, nativeToggle: Boolean(native) })}</div>
            <div class="br-err" hidden></div>
          </div>
        </div>
        <div class="br-edge-splitter" data-br-edge-split="right" role="separator" aria-orientation="vertical" aria-label="Resize right browser bar" data-tip="Resize bar" data-no-hold hidden></div>
        <div class="br-edge br-edge-right" data-br-edge="right" data-no-hold hidden>
          <div class="br-edge-inner"></div>
          <button type="button" class="br-edge-expand" data-br-expand="right" data-side="right" aria-label="Show right browser bar" data-tip="Show Browser bar" hidden><span class="br-arrow" aria-hidden="true"></span></button>
        </div>
      </div>
      <div class="br-edge-splitter" data-br-edge-split="bottom" role="separator" aria-orientation="horizontal" aria-label="Resize bottom browser bar" data-tip="Resize bar" data-no-hold hidden></div>
      <div class="br-edge br-edge-bottom" data-br-edge="bottom" data-no-hold hidden>
        <div class="br-edge-inner"></div>
        <button type="button" class="br-edge-expand" data-br-expand="bottom" data-side="bottom" aria-label="Show bottom browser bar" data-tip="Show Browser bar" hidden><span class="br-arrow" aria-hidden="true"></span></button>
      </div>
    </div>
    <div class="br-omnibox" role="listbox" aria-label="Address suggestions" hidden data-no-hold></div>
    <div class="br-more-pop" role="menu" aria-label="Browser menu" hidden data-no-hold></div>
    <div class="br-pop" hidden data-no-hold></div>
    <div class="br-drawer" hidden data-no-hold></div>
    <div class="br-find" hidden data-no-hold>
      <input type="text" placeholder="Find in page…" aria-label="Find in page">
      <button type="button" class="br-btn" data-find="prev" aria-label="Previous match" title="Previous">↑</button>
      <button type="button" class="br-btn" data-find="next" aria-label="Next match" title="Next">↓</button>
      <button type="button" class="br-btn" data-find="close" aria-label="Close find" title="Close">×</button>
    </div>`;

  // Create the two movable strips + middle divider once so DOM listeners and focus survive docking changes
  const tabsStripEl = document.createElement("div");
  tabsStripEl.className = "br-tabs";
  tabsStripEl.setAttribute("role", "tablist");
  tabsStripEl.setAttribute("aria-label", "Browser tabs");
  tabsStripEl.dataset.noHold = "";

  const midSplitEl = document.createElement("div");
  midSplitEl.className = "br-mid-split";
  midSplitEl.setAttribute("role", "separator");
  midSplitEl.setAttribute("aria-label", "Resize Tabs / Address split");
  midSplitEl.dataset.tip = "Resize · edge to dock shut";
  midSplitEl.dataset.brMidSplit = "";
  midSplitEl.dataset.noHold = "";

  // Sleek slimline military-chevron arrow tabs shown when Tabs or Address is docked shut inside a shared bar
  const makeShutTab = (stripKind, label, defaultSide) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "br-shut-tab";
    b.dataset.brUnshut = stripKind;
    b.dataset.side = defaultSide;
    b.dataset.tip = label;
    b.setAttribute("aria-label", label);
    b.dataset.noHold = "";
    b.innerHTML = chevronSvg(1, defaultSide);
    return b;
  };
  const tabsShutTabEl = makeShutTab("tabs", "Show Tabs", "left");
  const addrShutTabEl = makeShutTab("addr", "Show Address bar", "right");

  const addrBarEl = document.createElement("div");
  addrBarEl.className = "br-bar";
  addrBarEl.dataset.noHold = "";
  addrBarEl.innerHTML = `
    <span class="br-strip-grip" data-br-strip-drag="addr" data-tip="Drag to move or stack row" aria-label="Drag Address strip">⋮⋮</span>
    <span class="br-nav-grp">
      <button type="button" class="br-btn" data-br="back" aria-label="Back" data-tip="Back" disabled>←</button>
      <button type="button" class="br-btn" data-br="forward" aria-label="Forward" data-tip="Forward" disabled>→</button>
      <button type="button" class="br-btn" data-br="reload" aria-label="Reload" data-tip="Reload" disabled>↻</button>
    </span>
    <form class="br-form" autocomplete="off">
      <span class="br-lock" aria-hidden="true">${GLOBE}</span>
      <input class="br-url" name="url" type="text" spellcheck="false" placeholder="Search Google or type a URL..." aria-label="Address">
    </form>
    <span class="br-act-grp">
      ${native ? `<span class="br-zoom br-native-only" hidden>
        <button type="button" class="br-btn" data-br="zoom-out" aria-label="Zoom out" data-tip="Zoom out">−</button>
        <button type="button" class="br-btn br-zoomv" data-br="zoom-reset" aria-label="Reset zoom" data-tip="Reset zoom">100%</button>
        <button type="button" class="br-btn" data-br="zoom-in" aria-label="Zoom in" data-tip="Zoom in">+</button>
      </span>` : ""}
      <button type="button" class="br-btn br-wide" data-br="annotate" data-tip="Annotate page" disabled>✏<span class="lbl"> Annotate</span></button>
      <button type="button" class="br-btn br-vault-btn" data-br="vault-fill" aria-label="Autofill saved login" data-tip="Autofill saved login" hidden>🔑</button>
      <button type="button" class="br-btn br-profile-btn" data-br="profile" aria-label="Google profile" aria-haspopup="menu" aria-expanded="false" data-tip="Google profile"></button>
      <button type="button" class="br-btn br-more-btn" data-br="more" aria-label="Browser menu" aria-haspopup="menu" aria-expanded="false" data-tip="Browser tools">•••<span class="br-more-dot" hidden aria-hidden="true"></span></button>
      <button type="button" class="br-btn br-stopbtn" data-br="stop" aria-label="Stop browser" data-tip="Stop browser" disabled>■</button>
    </span>`;

  const $ = (s) => root.querySelector(s);
  const shell = $(".br-shell");
  const edgeEls = Object.fromEntries(BAR_EDGES.map((e) => [e, $(`.br-edge-${e}`)]));
  const edgeInners = Object.fromEntries(BAR_EDGES.map((e) => [e, edgeEls[e].querySelector(".br-edge-inner")]));
  const edgeSplitters = Object.fromEntries(BAR_EDGES.map((e) => [e, $(`[data-br-edge-split="${e}"]`)]));
  const edgeExpands = Object.fromEntries(BAR_EDGES.map((e) => [e, $(`[data-br-expand="${e}"]`)]));
  const morePop = $(".br-more-pop");

  // Mount default layout immediately so queries inside init find .br-tabs and .br-bar
  edgeInners.top.append(tabsStripEl, midSplitEl, addrBarEl);

  const canvas = $(".br-canvas"); const ctx = canvas.getContext("2d");
  const stage = $(".br-stage"); const urlInput = addrBarEl.querySelector(".br-url");
  const idle = $(".br-idle"); const errBox = $(".br-err"); const progress = $(".br-progress");
  const btn = (k) => root.querySelector(`[data-br="${k}"]`);

  let st = { running: false, url: "", title: "", loading: false, canGoBack: false, canGoForward: false, viewport: { width: 1280, height: 800 }, error: null };
  let active = false; let es = null; let retryT = 0;
  let page = { running: false, url: "", title: "", error: null }; let pageTab = null; let ownerless = null; let navBusy = 0; let navCount = 0;
  let editingUrl = false;
  let moreOpen = false;
  let morePopMode = "more"; // "more" | "profile"
  let moreCtxOpen = false;
  let moreCtxJustClosed = false;
  let profileCtxOpen = false;
  let profileCtxJustClosed = false;
  let googleProfile = { signedIn: false, name: "", email: "", avatarUrl: "", updatedAt: 0 };
  let originLogins = [];
  let lastVaultOrigin = "";
  let vaultReqSeq = 0;
  let stripDragging = false;
  let overlayMenuCbs = null;
  const downloadingIds = new Set(); // tab ids with active downloads (protected from LRU eviction & sleep)
  const dlTabById = new Map(); // download id -> tab id
  const beeTabIds = new Set(); // agent-opened tabs (protected from LRU eviction & sleep)

  // v1.3.0 Wave 6: Dockable Browser bar layout state (persisted in hmd_browser_bar_layout_v1)
  let barLayout = readBarLayout();
  const barReveals = new Map(); // edge -> { reveal, strip }
  let stackedTopBarOpen = false;
  let stackedTopBarH = 0;
  // Cross-layer LIFO dock stacks per edge (deduplicates collapsed Browser bar + docked webpage bar into ONE stacked chevron tab)
  const pageDockedByTab = new Map(); // tabId -> { top: bool, left: bool, right: bool }
  // v1.3.12 page memory: tabId -> the saved spot to restore once, onto the first fresh document of that same page
  const pendingRestore = new Map();
  const edgeDockStacks = { top: [], bottom: [], left: [], right: [] };
  let lastSuppressedKey = "";

  function activePageDocked() {
    const cur = pageDockedByTab.get(tabs?.activeId);
    return cur || { top: false, left: false, right: false };
  }

  function syncEdgeDockUi({ pushSuppress = true } = {}) {
    const assign = edgeAssignments(barLayout);
    const pg = activePageDocked();
    const suppressEdges = [];

    for (const edge of BAR_EDGES) {
      const strips = assign[edge];
      const barCollapsed = strips.length > 0 && !barLayout.autoHide && Boolean(barLayout.collapsed[edge]);
      const pageDocked = edge !== "bottom" && Boolean(pg[edge]);
      const activeKeys = [];
      if (barCollapsed) activeKeys.push("bar");
      if (pageDocked) activeKeys.push("page");
      edgeDockStacks[edge] = syncEdgeDock(edgeDockStacks[edge], activeKeys);

      const expEl = edgeExpands[edge];
      const edgeEl = edgeEls[edge];
      const stack = edgeDockStacks[edge];
      const count = barCollapsed ? Math.max(1, stack.length) : 1;
      if (barCollapsed && pageDocked) suppressEdges.push(edge);

      edgeEl.dataset.dockCount = String(count);
      expEl.dataset.count = String(count);
      expEl.innerHTML = chevronSvg(count, edge);
      if (barCollapsed) {
        const topItem = stack[stack.length - 1] || "bar";
        const barName = strips.length === 2 ? "Browser bar" : strips[0] === "tabs" ? "Tabs" : "Address bar";
        const pageName = edge === "top" ? "page top bar" : edge === "left" ? "page left sidebar" : "page right sidebar";
        const firstLabel = topItem === "page" ? pageName : barName;
        const lbl = count > 1 ? `Show ${firstLabel} (${count} docked)` : `Show ${firstLabel}`;
        expEl.dataset.tip = lbl;
        expEl.setAttribute("aria-label", lbl);
      }
    }

    if (pushSuppress && usesNative() && view?.loaded) {
      const key = `${tabs.activeId}|${suppressEdges.join(",")}`;
      if (key !== lastSuppressedKey) {
        lastSuppressedKey = key;
        view.nav("suppress_page_pulls", { query: suppressEdges.join(",") }).catch(() => {});
      }
    }
  }

  // v1.3.0 tabs: `tabs` is the model; `st` above always describes the tab in front
  const store = { read() { try { return localStorage.getItem(T.BROWSER_TABS_KEY); } catch { return null; } }, write(v) { try { localStorage.setItem(T.BROWSER_TABS_KEY, v); } catch { /* storage blocked */ } } };
  let saved = store.read(); let tabs = saved ? T.normalizeTabsState(saved) : T.createTabsState();
  const front = () => T.activeTab(tabs);
  // v1.2.34: the last page comes back in the address bar after a restart (nothing loads until the user goes there)
  let lastUrl = ""; try { lastUrl = localStorage.getItem(LAST_URL_KEY) || ""; } catch { /* storage blocked */ }
  let initialDefaultHome = false;
  function rememberUrl() {
    if (front()?.private || !st.running || !/^https?:\/\//i.test(st.url || "") || st.url === lastUrl) return;
    lastUrl = st.url; try { localStorage.setItem(LAST_URL_KEY, lastUrl); } catch { /* storage blocked */ }
  }
  if (!saved && lastUrl) {
    tabs = T.updateTab(tabs, tabs.activeId, { url: lastUrl });
  } else if (!saved && !lastUrl) {
    tabs = T.updateTab(tabs, tabs.activeId, { url: DEFAULT_HOMEPAGE });
    initialDefaultHome = true;
  }
  /** Saved at once (it is small); a lone untouched initial tab is not worth a first save. */
  function persist() {
    const v = T.serializeTabsState(tabs);
    if (v === saved || (saved === null && !tabs.closed.length && tabs.tabs.length === 1 && (!tabs.tabs[0].url || initialDefaultHome))) return;
    saved = v; store.write(v);
  }
  const isLive = (id) => (usesNative() ? view.live.has(id) : page.running && pageTab === id);

  // ---- v1.2.34 native page
  const still = $(".br-still"); const note = $(".br-note"); const sub = $(".br-idle-sub");
  const IDLE = { sub: sub.textContent, note: note.textContent };
  let nativeOn = Boolean(native); try { if (localStorage.getItem(NATIVE_KEY) === "0") nativeOn = false; } catch { /* storage blocked */ }
  let fullscreen = false; let waiting = ""; let pointerGone = false;
  const attempts = new Map(); // tab id -> what its address bar tries next when a page cannot be reached
  const stageBounds = () => pageBounds(fullscreen ? { left: 0, top: 0, right: innerWidth, bottom: innerHeight } : stage.getBoundingClientRect(), innerWidth, innerHeight, globalThis.devicePixelRatio || 1);
  const dropStill = () => { still.hidden = true; still.removeAttribute("src"); };
  async function showStill(dataUrl, now = false) {
    if (!dataUrl && now) { dropStill(); return; }
    if (!dataUrl) { requestAnimationFrame(() => requestAnimationFrame(() => { if (view?.shown) { still.hidden = true; still.removeAttribute("src"); } })); return; } // the live page is back in front by then
    const r = stageBounds(); const z = cssZoom(stage); // kept at its own size: a divider drag never stretches it
    still.style.width = `${r.width / z}px`; still.style.height = `${r.height / z}px`;
    still.src = dataUrl; still.hidden = false;
    await still.decode?.().catch(() => {});
  }
  const view = native ? createNativeView({ invoke: native.invoke, measure: stageBounds, still: showStill, onError: (e) => console.warn("[browser] native page", e) }) : null;
  const airspace = view ? createAirspace(stage, {
    isFullscreen: () => fullscreen,
    onReason: (r, on) => {
      if (r === "modal" && on && fullscreen && usesNative()) {
        fullscreen = false;
        view.nav("exit_fullscreen").catch(() => {});
      }
      view.setObscured(r, on);
    },
    onLayout: () => {
      if (!view.loaded) return;
      // Failsafe: if no real airspace overlay is active, clear any stale transient anim reasons so a video can never stay frozen.
      if (!airspace.reasons.length && view.obscureReasons.size) {
        let cleared = false;
        for (const r of [...view.obscureReasons]) {
          if (r === "br-bar-ah" || r.endsWith("-anim")) { view.obscureReasons.delete(r); cleared = true; }
        }
        if (cleared) view.sync();
      }
      view.sync();
    },
  }) : null;
  // Direct 60fps ResizeObserver on #browserStage so dragging any divider tracks WebView2 bounds lock-step with zero freeze
  let stageSyncRaf = 0;
  if (view && typeof ResizeObserver === "function") {
    new ResizeObserver(() => {
      if (!active || !view.loaded || !usesNative() || stageSyncRaf) return;
      stageSyncRaf = requestAnimationFrame(() => { stageSyncRaf = 0; if (active && view.loaded && usesNative()) view.sync(); });
    }).observe(stage);
  }
  // Failsafe: clicking a still frame while no modal/menu/drawer is open immediately unfreezes the live page.
  still.addEventListener("pointerdown", () => {
    if (!view?.loaded || !airspace) return;
    airspace.look();
    if (!airspace.reasons.length && view.obscureReasons.size) {
      for (const r of [...view.obscureReasons]) {
        if (r !== "lens") view.obscureReasons.delete(r);
      }
      view.sync();
    }
  });
  const usesNative = () => Boolean(view && nativeOn);
  // Keep airspace watching modals even while fullscreen!
  function watchAir() { if (airspace) { if (usesNative() && active && view.loaded) airspace.start(); else airspace.stop(); } }

  function positionOmnibox(omniEl) {
    if (!omniEl || omniEl.hidden) return;
    const z = cssZoom(root) || 1;
    const rr = root.getBoundingClientRect();
    const fr = addrBarEl.querySelector(".br-form")?.getBoundingClientRect() || urlInput.getBoundingClientRect();
    if (!rr.width || !fr.width) return;
    const edge = barLayout.addrEdge;
    const pw = rr.width / z; const ph = rr.height / z;
    const fl = (fr.left - rr.left) / z; const ft = (fr.top - rr.top) / z;
    const fw = fr.width / z; const fh = fr.height / z;
    const w = Math.min(pw - 16, Math.max(280, Math.min(560, fw + 40)));
    let left = fl;
    if (edge === "right") left = Math.max(8, fl - w - 8);
    else if (edge === "left") left = Math.min(pw - w - 8, fl + fw + 8);
    else left = Math.max(8, Math.min(pw - w - 8, fl));
    omniEl.style.left = `${Math.round(left)}px`;
    omniEl.style.right = "auto";
    omniEl.style.width = `${Math.round(w)}px`;
    if (edge === "bottom") {
      omniEl.style.top = "auto";
      omniEl.style.bottom = `${Math.max(8, Math.round(ph - ft + 4))}px`;
    } else {
      omniEl.style.bottom = "auto";
      omniEl.style.top = `${Math.max(8, Math.round(ft + fh + 4))}px`;
    }
  }

  function positionOverlays() {
    const z = cssZoom(root) || 1;
    const rr = root.getBoundingClientRect();
    const sr = stage.getBoundingClientRect();
    if (rr.width && sr.width) {
      const topOff = Math.max(8, Math.round((sr.top - rr.top) / z) + 8);
      const rightOff = Math.max(10, Math.round((rr.right - sr.right) / z) + 10);
      const botOff = Math.max(10, Math.round((rr.bottom - sr.bottom) / z) + 10);
      root.style.setProperty("--br-ov-top", `${topOff}px`);
      root.style.setProperty("--br-ov-right", `${rightOff}px`);
      root.style.setProperty("--br-ov-bottom", `${botOff}px`);
    }
    if (moreOpen) positionMoreMenu();
    const omni = $(".br-omnibox");
    if (omni && !omni.hidden) positionOmnibox(omni);
  }

  // ---- v1.3.0 Wave 3 Chrome data & drawers
  const data = createBrowserData(root, {
    api, apiPatch, apiDelete, withToken, esc, toast, native, pickFolder,
    getTabs: () => tabs,
    getActiveTab: () => front(),
    onNavigate: (url) => go(url),
    onOpenTab: (url) => openTab(url, { activate: true, focusPage: true }),
    onSwitchTab: (id) => activateTab(id, { focusPage: true }),
    onDownloadAction: async (id, action) => {
      if (native?.invoke) await native.invoke("browser_native_download_action", { id, action }).catch((e) => toast(String(e?.message || e), { error: true }));
    },
    onSettingsApplied: (s) => {
      const label = s.searchEngine === "custom" ? "the web" : (SEARCH_ENGINES[s.searchEngine]?.label || "Google");
      urlInput.placeholder = `Search ${label} or type a URL...`;
      if (initialDefaultHome && !st.running && tabs.tabs.length === 1 && !tabs.tabs[0].title && typeof s.homepage === "string" && s.homepage !== tabs.tabs[0].url) {
        tabs = T.updateTab(tabs, tabs.activeId, { url: s.homepage });
        st = frontState();
      }
      render();
      if (view?.loaded) { airspace?.soon(); view.sync(); }
    },
    onFind: (query, back) => {
      if (usesNative() && view.loaded) view.nav("find", { query, back }).catch(() => {});
    },
    onOverlayChange: () => {
      positionOverlays();
      if (view?.loaded) airspace?.soon();
    },
    onDownloadsChange: () => { renderMoreMenu(); updateMoreDot(); },
    onPositionOmnibox: (el) => positionOmnibox(el),
  });
  // ---- v1.3.12 New Tab / Home page (web/browser_home.js): lives inside .br-idle, navigates through go()
  const home = createBrowserHome(idle, { esc, withToken, go: (v, o) => go(v, o) });
  const engineLabel = () => { const e = data.settings?.searchEngine; return e === "custom" ? "the web" : (SEARCH_ENGINES[e]?.label || "Google"); };
  const syncHome = () => home.sync({ visible: active && !idle.hidden, private: Boolean(front()?.private), engineLabel: engineLabel() });
  function recordVisit(v) { data.recordVisit(v); home.recordVisit(v); }


  // ---- v1.3.0 Wave 6: ••• Overflow Menu
  function updateMoreDot() {
    const dot = addrBarEl.querySelector(".br-more-dot");
    if (!dot) return;
    const stats = data.downloadStats;
    const activeDl = stats.needsAttention || downloadingIds.size > 0;
    dot.hidden = !activeDl;
    dot.classList.toggle("warn", stats.confirmCount > 0);
  }

  function renderMoreMenu() {
    const nat = usesNative();
    const tab = front();
    const url = st.url || tab.url || "";
    const hasWebUrl = /^https?:\/\//i.test(url);
    const starred = data.isBookmarked(url);
    const dlStats = data.downloadStats;
    const dlBadge = dlStats.confirmCount > 0 ? `⚠ ${dlStats.confirmCount}` : (dlStats.activeCount > 0 || downloadingIds.size > 0) ? `↓ ${Math.max(dlStats.activeCount, downloadingIds.size)}` : "";
    const edgeBtns = (attr, cur) => BAR_EDGES.map((e) => `<button type="button" class="br-mp-pill${cur === e ? " on" : ""}" ${attr}="${e}">${BAR_EDGE_LABELS[e]}</button>`).join("");
    const topAh = Boolean(getTopBarAutoHide?.());
    const dis = st.running ? "" : " disabled";

    morePop.innerHTML = `
      <div class="br-mp-sec">
        <button type="button" class="br-mp-item" role="menuitem" data-br="capture"${dis}><span class="br-mp-ico">📷</span><span class="br-mp-lbl">To Chat (Screenshot)</span></button>
        <button type="button" class="br-mp-item${starred ? " on" : ""}" role="menuitem" data-br="bookmark"${hasWebUrl ? "" : " disabled"}><span class="br-mp-ico br-mp-star${starred ? " on" : ""}">${starred ? "★" : "☆"}</span><span class="br-mp-lbl">${starred ? "Edit bookmark" : "Bookmark this page"}</span><span class="br-mp-hint">Ctrl+D</span></button>
        <button type="button" class="br-mp-item${data.settings.showBookmarksBar ? " checked" : ""}" role="menuitem" data-br="toggle-bbar"><span class="br-mp-ico">▤</span><span class="br-mp-lbl">Bookmarks Bar</span><span class="br-mp-hint">${data.settings.showBookmarksBar ? "✓" : ""}</span></button>
        <button type="button" class="br-mp-item" role="menuitem" data-br="home"><span class="br-mp-ico">⌂</span><span class="br-mp-lbl">Home</span></button>
      </div>
      <div class="br-mp-sep"></div>
      <div class="br-mp-sec">
        <button type="button" class="br-mp-item" role="menuitem" data-br="history"><span class="br-mp-ico">🕒</span><span class="br-mp-lbl">History</span><span class="br-mp-hint">Ctrl+H</span></button>
        <button type="button" class="br-mp-item" role="menuitem" data-br="downloads"><span class="br-mp-ico">⬇</span><span class="br-mp-lbl">Downloads</span>${dlBadge ? `<span class="br-mp-badge${dlStats.confirmCount ? " warn" : ""}">${esc(dlBadge)}</span>` : '<span class="br-mp-hint">Ctrl+J</span>'}</button>
        <button type="button" class="br-mp-item" role="menuitem" data-br="find"><span class="br-mp-ico">⌕</span><span class="br-mp-lbl">Find on page</span><span class="br-mp-hint">Ctrl+F</span></button>
        <button type="button" class="br-mp-item" role="menuitem" data-br="private"><span class="br-mp-ico">🕶</span><span class="br-mp-lbl">New Private Tab</span><span class="br-mp-hint">Ctrl+Shift+N</span></button>
      </div>
      <div class="br-mp-sep"></div>
      <div class="br-mp-sec">
        ${nat ? `<button type="button" class="br-mp-item" role="menuitem" data-br="pip"${dis}><span class="br-mp-ico">⧉</span><span class="br-mp-lbl">Picture-in-Picture</span></button>
        <button type="button" class="br-mp-item" role="menuitem" data-br="devtools"${dis}><span class="br-mp-ico">&lt;/&gt;</span><span class="br-mp-lbl">DevTools / Inspect</span><span class="br-mp-hint">F12</span></button>` : ""}
        <button type="button" class="br-mp-item" role="menuitem" data-br="print"${dis}><span class="br-mp-ico">🖨</span><span class="br-mp-lbl">Print</span><span class="br-mp-hint">Ctrl+P</span></button>
        ${nat ? `<button type="button" class="br-mp-item" role="menuitem" data-br="save-page"${dis}><span class="br-mp-ico">⤓</span><span class="br-mp-lbl">Save Page</span><span class="br-mp-hint">Ctrl+S</span></button>
        <button type="button" class="br-mp-item" role="menuitem" data-br="view-source"${dis}><span class="br-mp-ico">{ }</span><span class="br-mp-lbl">View Source</span><span class="br-mp-hint">Ctrl+U</span></button>` : ""}
        <button type="button" class="br-mp-item" role="menuitem" data-br="external"${dis}><span class="br-mp-ico">↗</span><span class="br-mp-lbl">Open in Desktop Browser</span></button>
      </div>
      <div class="br-mp-sep"></div>
      <div class="br-mp-layout">
        <div class="br-mp-title">Browser Bar Layout</div>
        <div class="br-mp-row"><span class="br-mp-rlbl">Tabs</span><div class="br-mp-pills">${edgeBtns("data-br-tabs-edge", barLayout.tabsEdge)}</div></div>
        <div class="br-mp-row"><span class="br-mp-rlbl">Address</span><div class="br-mp-pills">${edgeBtns("data-br-addr-edge", barLayout.addrEdge)}</div></div>
        <div class="br-mp-row"><span class="br-mp-rlbl">Rows</span><div class="br-mp-pills">
          <button type="button" class="br-mp-pill${barLayout.tabsEdge === barLayout.addrEdge && !isVerticalEdge(barLayout.tabsEdge) && !barLayout.stacked ? " on" : ""}" data-br-stack="0">1-Row 50/50</button>
          <button type="button" class="br-mp-pill${barLayout.stacked ? " on" : ""}" data-br-stack="1">2-Row Stacked</button>
        </div></div>
        <div class="br-mp-lacts">
          ${barLayout.tabsDockedShut ? '<button type="button" class="br-mp-pill" data-br="unshut-tabs">▸ Show Tabs</button>' : ""}
          ${barLayout.addrDockedShut ? '<button type="button" class="br-mp-pill" data-br="unshut-addr">◂ Show Address</button>' : ""}
          <button type="button" class="br-mp-pill" data-br="reset-bar">↺ Reset 50/50</button>
        </div>
        <button type="button" class="br-mp-item${barLayout.autoHide ? " checked" : ""}" role="menuitemcheckbox" aria-checked="${barLayout.autoHide}" data-br="toggle-bar-autohide"><span class="br-mp-ico">⇥</span><span class="br-mp-lbl">Auto-Hide Browser Bar</span><span class="br-mp-hint">${barLayout.autoHide ? "✓" : ""}</span></button>
        ${toggleTopBarAutoHide ? `<button type="button" class="br-mp-item${topAh ? " checked" : ""}" role="menuitemcheckbox" aria-checked="${topAh}" data-br="toggle-top-autohide"><span class="br-mp-ico">⇥</span><span class="br-mp-lbl">Auto-Hide HMD Top Bar</span><span class="br-mp-hint">${topAh ? "✓" : ""}</span></button>` : ""}
        <button type="button" class="br-mp-item${data.settings.pageBarDocking !== false ? " checked" : ""}" role="menuitemcheckbox" aria-checked="${data.settings.pageBarDocking !== false}" data-br="toggle-page-dock"><span class="br-mp-ico">⊟</span><span class="br-mp-lbl">Page bar docking grips</span><span class="br-mp-hint">${data.settings.pageBarDocking !== false ? "✓" : ""}</span></button>
        <button type="button" class="br-mp-item" role="menuitem" data-br="restore-page-bars"${dis}><span class="br-mp-ico">↺</span><span class="br-mp-lbl">Restore hidden page bars</span></button>
      </div>
      <div class="br-mp-sep"></div>
      <div class="br-mp-sec">
        <button type="button" class="br-mp-item" role="menuitem" data-br="settings"><span class="br-mp-ico">⚙</span><span class="br-mp-lbl">Browser Settings &amp; Clear Data</span></button>
      </div>`;
    updateMoreDot();
  }

  const PROFILE_OUTLINE_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8.5" r="3.6"/><path d="M5.2 19.2c1.4-3.1 4.1-4.7 6.8-4.7s5.4 1.6 6.8 4.7"/></svg>';

  function renderProfileBadge() {
    const pbtn = addrBarEl.querySelector('[data-br="profile"]');
    if (!pbtn) return;
    const isPriv = Boolean(front()?.private);
    pbtn.classList.toggle("signed-in", !isPriv && Boolean(googleProfile.signedIn));
    pbtn.classList.toggle("is-private", isPriv);
    if (isPriv) {
      pbtn.innerHTML = '<span class="br-profile-priv" aria-hidden="true">🕶</span>';
      pbtn.dataset.tip = "Private tab (signed-out profile)";
      return;
    }
    if (googleProfile.signedIn) {
      const label = [googleProfile.name, googleProfile.email ? `(${googleProfile.email})` : ""].filter(Boolean).join(" ") || "Google account";
      pbtn.dataset.tip = `Google: ${label}`;
      if (googleProfile.avatarUrl) {
        pbtn.innerHTML = `<img class="br-profile-img" src="${esc(googleProfile.avatarUrl)}" alt="" referrerpolicy="no-referrer">`;
        const img = pbtn.querySelector("img");
        if (img) img.addEventListener("error", () => {
          const ch = (googleProfile.name || googleProfile.email || "G").trim().charAt(0).toUpperCase() || "G";
          pbtn.innerHTML = `<span class="br-profile-init">${esc(ch)}</span>`;
        }, { once: true });
      } else {
        const ch = (googleProfile.name || googleProfile.email || "G").trim().charAt(0).toUpperCase() || "G";
        pbtn.innerHTML = `<span class="br-profile-init">${esc(ch)}</span>`;
      }
    } else {
      pbtn.innerHTML = PROFILE_OUTLINE_SVG;
      pbtn.dataset.tip = "Sign in to Google";
    }
  }

  function renderVaultBtn() {
    const vbtn = addrBarEl.querySelector('[data-br="vault-fill"]');
    if (!vbtn) return;
    const show = Boolean(usesNative() && st.running && originLogins.length > 0);
    vbtn.hidden = !show;
    if (show) {
      vbtn.dataset.tip = originLogins.length === 1
        ? `Autofill ${originLogins[0].username || originLogins[0].name}`
        : `Autofill saved login (${originLogins.length} saved)`;
    }
  }

  function refreshVaultForCurrentUrl(rawUrl) {
    const u = String(rawUrl || "");
    let origin = "";
    try {
      const parsed = new URL(u);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") origin = parsed.origin;
    } catch { /* ignore */ }
    if (!origin) {
      lastVaultOrigin = "";
      originLogins = [];
      renderVaultBtn();
      return;
    }
    if (origin === lastVaultOrigin) { renderVaultBtn(); return; }
    lastVaultOrigin = origin;
    originLogins = []; // v2.2.1 (BRW-01): clear prior-origin credentials immediately so stale entries cannot be clicked during async fetch
    renderVaultBtn();
    const seq = ++vaultReqSeq;
    api("/api/browser-data/vault/for-origin", { url: origin, includeSecrets: false })
      .then((res) => {
        if (seq !== vaultReqSeq) return;
        originLogins = Array.isArray(res?.items) ? res.items : [];
        renderVaultBtn();
      })
      .catch(() => {
        if (seq !== vaultReqSeq) return;
        originLogins = [];
        renderVaultBtn();
      });
  }

  async function autofillLoginById(id) {
    if (!usesNative() || !st.running || !id) return;
    const targetTabId = tabs.activeId;
    const targetOrigin = lastVaultOrigin;
    try {
      const rev = await api("/api/browser-data/vault/reveal", { id });
      // v2.2.1 (BRW-01): re-verify active tab, credential origin, & live tab origin after async reveal so credentials never autofill into another site.
      let curOrigin = "";
      let revOrigin = "";
      try { curOrigin = new URL(front()?.url || "").origin; } catch { curOrigin = ""; }
      try { revOrigin = rev?.origin ? new URL(rev.origin).origin : ""; } catch { revOrigin = String(rev?.origin || ""); }
      if (tabs.activeId !== targetTabId || !targetOrigin || curOrigin !== targetOrigin || (revOrigin && revOrigin !== targetOrigin)) {
        toast("Autofill cancelled — active tab or site changed", { ms: 2200 });
        return;
      }
      await view.nav("autofill", { query: JSON.stringify({ username: rev.username || "", password: rev.password || "", expectedOrigin: targetOrigin }) });
      toast(`🔑 Filled login${rev.username ? ` for ${rev.username}` : ""}`, { ms: 1600 });
    } catch (err) {
      toast(`Autofill failed: ${String(err?.message || err)}`, { error: true });
    }
  }

  function loadGoogleProfile() {
    api("/api/browser-data/profile")
      .then((res) => {
        if (res?.profile) {
          googleProfile = res.profile;
          renderProfileBadge();
        }
      })
      .catch(() => {});
  }

  function buildProfileMenuItems() {
    const isPriv = Boolean(front()?.private);
    const items = [];
    if (isPriv) {
      items.push({ label: "Private tab (separate session)", icon: "🕶", disabled: true });
    } else if (googleProfile.signedIn) {
      const hdr = googleProfile.name || googleProfile.email || "Signed in to Google";
      items.push({ label: hdr, icon: "●", disabled: true });
      if (googleProfile.email && googleProfile.name) {
        items.push({ label: googleProfile.email, disabled: true });
      }
      items.push("-");
      items.push({ label: "Manage your Google Account", icon: "⚙", action: () => go("https://myaccount.google.com/") });
      items.push({ label: "Switch Google account", icon: "⇄", action: () => go("https://accounts.google.com/AccountChooser") });
      items.push({
        label: "Sign out of Google",
        icon: "↪",
        action: () => {
          googleProfile = { signedIn: false, name: "", email: "", avatarUrl: "", updatedAt: Date.now() };
          renderProfileBadge();
          api("/api/browser-data/profile", googleProfile).catch(() => {});
          go("https://accounts.google.com/Logout");
        },
      });
    } else {
      items.push({ label: "Not signed in to Google", icon: "○", disabled: true });
      items.push({ label: "Sign in to Google", icon: "→", action: () => go("https://accounts.google.com/") });
    }
    if (usesNative() && st.running && originLogins.length > 0) {
      items.push("-");
      for (const entry of originLogins.slice(0, 6)) {
        const tag = entry.conflict ? " (Duplicate)" : "";
        items.push({
          label: `Autofill: ${entry.username || entry.name}${tag}`,
          icon: "🔑",
          action: () => autofillLoginById(entry.id),
        });
      }
    }
    items.push("-");
    items.push({ label: "Passwords & Autofill…", icon: "🔑", action: () => openOptionsPage?.("browser_import") });
    items.push({ label: "Import from other browsers…", icon: "⬇", action: () => openOptionsPage?.("browser_import") });
    items.push({ label: "New Private Tab", icon: "🕶", hint: "Ctrl+Shift+N", action: () => runBrAction("private") });
    return items;
  }

  function renderProfilePopover() {
    const items = buildProfileMenuItems();
    const rows = items.map((it, idx) => {
      if (it === "-") return '<div class="br-mp-sep"></div>';
      const dis = it.disabled ? " disabled" : "";
      const ico = it.icon ? `<span class="br-mp-ico">${esc(it.icon)}</span>` : '<span class="br-mp-ico"></span>';
      const hint = it.hint ? `<span class="br-mp-hint">${esc(it.hint)}</span>` : "";
      return `<button type="button" class="br-mp-item" role="menuitem" data-br-pitem="${idx}"${dis}>${ico}<span class="br-mp-lbl">${esc(it.label)}</span>${hint}</button>`;
    }).join("");
    morePop.innerHTML = `<div class="br-mp-sec">${rows}</div>`;
    morePop._profileItems = items;
  }

  function openProfileMenu() {
    if (profileCtxJustClosed) { profileCtxJustClosed = false; return; }
    if (moreOpen && morePopMode === "profile") { closeMoreMenu(); return; }
    closeMoreMenu();
    data.closeAllOverlays({ keepFind: true });
    if (typeof openOverlayMenu === "function" && liveStageInfo()) {
      const pbtn = addrBarEl.querySelector('[data-br="profile"]');
      const br = pbtn?.getBoundingClientRect?.();
      const x = br ? Math.round(br.right - 252) : 120;
      const y = br ? Math.round(barLayout.addrEdge === "bottom" ? Math.max(8, br.top - 320) : br.bottom + 4) : 72;
      if (openOverlayMenu(buildProfileMenuItems(), x, y)) {
        profileCtxOpen = true;
        return;
      }
    }
    morePopMode = "profile";
    moreOpen = true;
    renderProfilePopover();
    morePop.hidden = false;
    addrBarEl.querySelector('[data-br="profile"]')?.setAttribute("aria-expanded", "true");
    positionMoreMenu(addrBarEl.querySelector('[data-br="profile"]'));
    if (view?.loaded) airspace?.soon();
  }

  function positionMoreMenu(anchorBtn = null) {
    const moreBtn = anchorBtn || addrBarEl.querySelector('[data-br="more"]');
    if (!moreBtn || morePop.hidden) return;
    const z = cssZoom(root) || 1;
    const rr = root.getBoundingClientRect();
    const br = moreBtn.getBoundingClientRect();
    const pw = rr.width / z; const ph = rr.height / z;
    const mw = Math.min(286, pw - 16);
    morePop.style.width = `${Math.round(mw)}px`;
    const mh = Math.min(morePop.scrollHeight || 420, ph - 16);
    const bl = (br.left - rr.left) / z;
    const bt = (br.top - rr.top) / z;
    const bw = br.width / z;
    const bh = br.height / z;
    let left = bl + bw - mw;
    let top = bt + bh + 6;
    if (barLayout.addrEdge === "bottom") top = bt - mh - 6;
    else if (barLayout.addrEdge === "left") { left = bl + bw + 6; top = bt; }
    else if (barLayout.addrEdge === "right") { left = bl - mw - 6; top = bt; }
    left = Math.max(8, Math.min(pw - mw - 8, left));
    top = Math.max(8, Math.min(ph - mh - 8, top));
    morePop.style.left = `${Math.round(left)}px`;
    morePop.style.top = `${Math.round(top)}px`;
    morePop.style.right = "auto";
    morePop.style.bottom = "auto";
  }

  function liveStageInfo() {
    if (!usesNative() || !active || fullscreen || !view?.loaded || !view?.shown || !st.running) return null;
    const b = stageBounds();
    if (!(b.width > 40 && b.height > 40)) return null;
    return {
      rect: { left: b.x, top: b.y, right: b.x + b.width, bottom: b.y + b.height, width: b.width, height: b.height },
      zoom: Number(front()?.zoom) || 1,
    };
  }

  function hideOverlayMenu() {
    const had = Boolean(overlayMenuCbs);
    overlayMenuCbs = null;
    moreCtxOpen = false;
    profileCtxOpen = false;
    if (had && usesNative() && view?.loaded) {
      view.nav("hide_menu").catch(() => {});
    }
  }

  function syncOverlayMenu({ levels, theme, onHover, onPick, onClose } = {}) {
    const info = liveStageInfo();
    if (!info || !Array.isArray(levels) || !levels.length) return false;
    const z = info.zoom > 0.2 && info.zoom <= 5 ? info.zoom : 1;
    const round2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
    const wireLevels = levels.map((l) => ({
      x: round2(l.left - info.rect.left),
      y: round2(l.top - info.rect.top),
      width: round2(l.width),
      height: round2(l.height),
      scrollTop: Math.round(Number(l.scrollTop) || 0),
      active: typeof l.active === "number" ? l.active : -1,
      subOpen: typeof l.subOpen === "number" ? l.subOpen : -1,
      items: Array.isArray(l.items) ? l.items : [],
    }));
    overlayMenuCbs = { onHover, onPick, onClose };
    view.nav("show_menu", {
      query: JSON.stringify({ levels: wireLevels, zoom: z, theme: theme || {} }),
    }).catch(() => {
      if (overlayMenuCbs?.onClose === onClose) {
        overlayMenuCbs = null;
        moreCtxOpen = false;
      }
      onClose?.();
    });
    return true;
  }

  function hoverOverlayMenu(level, activeIdx, subOpenIdx = -1) {
    if (!overlayMenuCbs || !usesNative() || !view?.loaded) return;
    view.nav("hover_menu", {
      query: `${Number(level) || 0}:${typeof activeIdx === "number" ? activeIdx : -1}:${typeof subOpenIdx === "number" ? subOpenIdx : -1}`,
    }).catch(() => {});
  }

  function buildMoreMenuItems() {
    const nat = usesNative();
    const tab = front();
    const url = st.url || tab.url || "";
    const hasWebUrl = /^https?:\/\//i.test(url);
    const starred = data.isBookmarked(url);
    const dlStats = data.downloadStats;
    const dlBadge = dlStats.confirmCount > 0 ? `⚠ ${dlStats.confirmCount}` : (dlStats.activeCount > 0 || downloadingIds.size > 0) ? `↓ ${Math.max(dlStats.activeCount, downloadingIds.size)}` : "";
    const topAh = Boolean(getTopBarAutoHide?.());
    const dis = !st.running;
    const curEdge = barLayout.tabsEdge === "bottom" && barLayout.addrEdge === "bottom" ? "bottom" : "top";
    const isOneRow = barLayout.tabsEdge === barLayout.addrEdge && !isVerticalEdge(barLayout.tabsEdge) && !barLayout.stacked;
    return [
      { label: "To Chat (Screenshot)", icon: "📷", disabled: dis, action: () => runBrAction("capture") },
      { label: starred ? "Edit bookmark" : "Bookmark this page", icon: starred ? "★" : "☆", hint: "Ctrl+D", disabled: !hasWebUrl, action: () => runBrAction("bookmark") },
      { label: "Bookmarks Bar", icon: "▤", checked: Boolean(data.settings.showBookmarksBar), action: () => runBrAction("toggle-bbar") },
      { label: "Home", icon: "⌂", action: () => runBrAction("home") },
      "-",
      { label: "History", icon: "🕒", hint: "Ctrl+H", action: () => runBrAction("history") },
      { label: "Downloads", icon: "⬇", hint: dlBadge || "Ctrl+J", action: () => runBrAction("downloads") },
      { label: "Find on page", icon: "⌕", hint: "Ctrl+F", action: () => runBrAction("find") },
      { label: "New Private Tab", icon: "🕶", hint: "Ctrl+Shift+N", action: () => runBrAction("private") },
      "-",
      ...(nat ? [
        { label: "Picture-in-Picture", icon: "⧉", disabled: dis, action: () => runBrAction("pip") },
        { label: "DevTools / Inspect", icon: "</>", hint: "F12", disabled: dis, action: () => runBrAction("devtools") },
      ] : []),
      { label: "Print", icon: "🖨", hint: "Ctrl+P", disabled: dis, action: () => runBrAction("print") },
      ...(nat ? [
        { label: "Save Page", icon: "⤓", hint: "Ctrl+S", disabled: dis, action: () => runBrAction("save-page") },
        { label: "View Source", icon: "{ }", hint: "Ctrl+U", disabled: dis, action: () => runBrAction("view-source") },
      ] : []),
      { label: "Open in Desktop Browser", icon: "↗", disabled: dis, action: () => runBrAction("external") },
      "-",
      {
        label: "Browser Bar Layout",
        icon: "⊟",
        submenu: [
          { label: "Dock Tabs strip", icon: "⊞", submenu: BAR_EDGES.map((e) => ({ label: BAR_EDGE_LABELS[e], checked: barLayout.tabsEdge === e, action: () => setBarLayout({ tabsEdge: e }) })) },
          { label: "Dock Address strip", icon: "⊟", submenu: BAR_EDGES.map((e) => ({ label: BAR_EDGE_LABELS[e], checked: barLayout.addrEdge === e, action: () => setBarLayout({ addrEdge: e }) })) },
          "-",
          { label: "1-Row 50/50", checked: isOneRow, action: () => setBarLayout({ tabsEdge: curEdge, addrEdge: curEdge, stacked: false, stackOrder: "tabs-first", splitPct: 50 }) },
          { label: "2-Row Stacked (Tabs above Address)", checked: Boolean(barLayout.stacked), action: () => setBarLayout({ tabsEdge: curEdge, addrEdge: curEdge, stacked: true, stackOrder: "tabs-first", splitPct: 50 }) },
          ...(barLayout.tabsDockedShut ? [{ label: "Show Tabs", icon: "▸", action: () => setBarLayout({ tabsDockedShut: false }) }] : []),
          ...(barLayout.addrDockedShut ? [{ label: "Show Address", icon: "◂", action: () => setBarLayout({ addrDockedShut: false }) }] : []),
          "-",
          { label: "Reset Browser Bar (50 / 50 Top)", icon: "↺", action: () => resetBarLayout() },
        ],
      },
      { label: "Auto-Hide Browser Bar", icon: "⇥", checked: Boolean(barLayout.autoHide), action: () => runBrAction("toggle-bar-autohide") },
      ...(toggleTopBarAutoHide ? [{ label: "Auto-Hide HMD Top Bar", icon: "⇥", checked: topAh, action: () => runBrAction("toggle-top-autohide") }] : []),
      { label: "Page bar docking grips", icon: "⊟", checked: data.settings.pageBarDocking !== false, action: () => runBrAction("toggle-page-dock") },
      { label: "Restore hidden page bars", icon: "↺", disabled: dis, action: () => runBrAction("restore-page-bars") },
      "-",
      { label: "Browser Settings & Clear Data", icon: "⚙", action: () => runBrAction("settings") },
    ];
  }

  function openMoreMenu() {
    if (moreCtxJustClosed) { moreCtxJustClosed = false; return; }
    if (moreOpen && morePopMode === "more") { closeMoreMenu(); return; }
    closeMoreMenu();
    data.closeAllOverlays({ keepFind: true });
    if (typeof openOverlayMenu === "function" && liveStageInfo()) {
      const moreBtn = addrBarEl.querySelector('[data-br="more"]');
      const br = moreBtn?.getBoundingClientRect?.();
      const x = br ? Math.round(br.right - 248) : 120;
      const y = br ? Math.round(barLayout.addrEdge === "bottom" ? Math.max(8, br.top - 480) : br.bottom + 4) : 72;
      if (openOverlayMenu(buildMoreMenuItems(), x, y)) {
        moreCtxOpen = true;
        return;
      }
    }
    morePopMode = "more";
    moreOpen = true;
    renderMoreMenu();
    morePop.hidden = false;
    addrBarEl.querySelector('[data-br="more"]')?.setAttribute("aria-expanded", "true");
    positionMoreMenu();
    if (view?.loaded) airspace?.soon();
  }

  function closeMoreMenu() {
    if (!moreOpen && morePop.hidden) return;
    moreOpen = false;
    morePop.hidden = true;
    addrBarEl.querySelector('[data-br="more"]')?.setAttribute("aria-expanded", "false");
    addrBarEl.querySelector('[data-br="profile"]')?.setAttribute("aria-expanded", "false");
    if (view?.loaded) airspace?.soon();
  }

  // ---- v1.3.0 Wave 6: Dockable 4-edge Browser Bar Layout & Auto-Hide
  function teardownBarAutoHide() {
    for (const [edge, entry] of barReveals) {
      entry.reveal.destroy();
      entry.strip.remove();
      edgeEls[edge].classList.remove("ah-cell", "ah-push", "ah-open");
      delete edgeEls[edge].dataset.ah;
      edgeInners[edge].classList.remove("ah-panel");
      edgeEls[edge].style.removeProperty("--br-topbar-stack");
    }
    barReveals.clear();
  }

  function hasDataOverlayOpen() {
    return Boolean(
      moreOpen || data.activeDrawer
      || !root.querySelector(".br-pop")?.hidden
      || !root.querySelector(".br-omnibox")?.hidden
      || !root.querySelector(".br-find")?.hidden
    );
  }

  function updateStackedOffset() {
    const topEdge = edgeEls.top;
    if (!barLayout.autoHide || !stackedTopBarOpen || !barReveals.has("top")) {
      topEdge.style.removeProperty("--br-topbar-stack");
      return;
    }
    const z = cssZoom(root) || 1;
    const er = topEdge.getBoundingClientRect();
    const topbar = document.querySelector(".topbar");
    const hostTop = topbar?.parentElement?.getBoundingClientRect?.().top ?? 0;
    const topH = topbar?.offsetHeight || stackedTopBarH || 38;
    const desiredBottom = hostTop + topH * z;
    const offsetPx = Math.max(0, Math.round((desiredBottom - er.top) / z));
    topEdge.style.setProperty("--br-topbar-stack", `${offsetPx}px`);
  }

  function applyBarLayout({ persistLayout = false } = {}) {
    if (persistLayout) barLayout = writeBarLayout(barLayout);
    teardownBarAutoHide();

    const assign = edgeAssignments(barLayout);
    const shared = barLayout.tabsEdge === barLayout.addrEdge;
    const stacked = shared && !isVerticalEdge(barLayout.tabsEdge) && Boolean(barLayout.stacked);
    const addrFirst = stacked && barLayout.stackOrder === "addr-first";
    const tabsShut = shared && Boolean(barLayout.tabsDockedShut);
    const addrShut = shared && Boolean(barLayout.addrDockedShut);
    shell.dataset.tabsEdge = barLayout.tabsEdge;
    shell.dataset.addrEdge = barLayout.addrEdge;
    shell.dataset.barAutohide = barLayout.autoHide ? "1" : "0";
    shell.dataset.sharedEdge = shared ? "1" : "0";
    shell.dataset.barStacked = stacked ? "1" : "0";
    shell.dataset.stackOrder = barLayout.stackOrder;
    shell.dataset.tabsShut = tabsShut ? "1" : "0";
    shell.dataset.addrShut = addrShut ? "1" : "0";

    tabsStripEl.dataset.orient = isVerticalEdge(barLayout.tabsEdge) ? "vertical" : "horizontal";
    addrBarEl.dataset.orient = isVerticalEdge(barLayout.addrEdge) ? "vertical" : "horizontal";
    midSplitEl.setAttribute("aria-orientation", isVerticalEdge(barLayout.tabsEdge) || stacked ? "horizontal" : "vertical");

    for (const edge of BAR_EDGES) {
      const strips = assign[edge];
      const has = strips.length > 0;
      const collapsed = has && !barLayout.autoHide && Boolean(barLayout.collapsed[edge]);
      const edgeEl = edgeEls[edge];
      const inner = edgeInners[edge];
      const splitEl = edgeSplitters[edge];
      const expEl = edgeExpands[edge];
      const vert = isVerticalEdge(edge);
      const edgeStacked = stacked && has && strips.length === 2;
      const bothOpen = has && strips.length === 2 && !tabsShut && !addrShut;

      edgeEl.hidden = !has;
      edgeEl.dataset.strips = strips.join(",");
      edgeEl.classList.toggle("is-shared", bothOpen);
      edgeEl.classList.toggle("is-stacked", edgeStacked && bothOpen);
      edgeEl.classList.toggle("is-stacked-shut", edgeStacked && !bothOpen);
      edgeEl.classList.toggle("is-collapsed", collapsed);
      splitEl.hidden = !has || barLayout.autoHide || collapsed;
      expEl.hidden = !collapsed;
      if (collapsed) edgeDockStacks[edge] = pushEdgeDock(edgeDockStacks[edge], "bar");
      else edgeDockStacks[edge] = removeEdgeDock(edgeDockStacks[edge], "bar");

      if (!has) {
        edgeEl.style.removeProperty("--br-edge-size");
        inner.style.removeProperty("--br-split");
        continue;
      }

      const sz = edgeSizeOf(barLayout, edge);
      edgeEl.style.setProperty("--br-edge-size", `${sz}px`);
      inner.style.setProperty("--br-split", `${barLayout.splitPct}%`);

      // Mount strips in canonical order (or addr-first when stacked with Address on top); docked-shut halves become chevron tabs
      const wantNodes = [];
      const order = edgeStacked && addrFirst ? ["addr", "tabs"] : ["tabs", "addr"];
      const vertSplit = vert || edgeStacked;
      order.forEach((kind, idx) => {
        if (!strips.includes(kind)) return;
        const isFirst = idx === 0;
        if (idx === 1 && bothOpen) wantNodes.push(midSplitEl);
        if (kind === "tabs") {
          tabsStripEl.hidden = tabsShut;
          if (tabsShut) {
            const s = vertSplit ? (isFirst ? "top" : "bottom") : (isFirst ? "left" : "right");
            tabsShutTabEl.dataset.side = s;
            tabsShutTabEl.innerHTML = chevronSvg(1, s);
            if (isFirst) wantNodes.push(tabsShutTabEl);
          }
          wantNodes.push(tabsStripEl);
          if (tabsShut && !isFirst) wantNodes.push(tabsShutTabEl);
        } else {
          addrBarEl.hidden = addrShut;
          if (addrShut && isFirst) {
            const s = vertSplit ? "top" : "left";
            addrShutTabEl.dataset.side = s;
            addrShutTabEl.innerHTML = chevronSvg(1, s);
            wantNodes.push(addrShutTabEl);
          }
          wantNodes.push(addrBarEl);
          if (addrShut && !isFirst) {
            const s = vertSplit ? "bottom" : "right";
            addrShutTabEl.dataset.side = s;
            addrShutTabEl.innerHTML = chevronSvg(1, s);
            wantNodes.push(addrShutTabEl);
          }
        }
      });
      const already = wantNodes.length === inner.children.length && wantNodes.every((n, i) => inner.children[i] === n);
      if (!already) {
        for (const n of wantNodes) inner.appendChild(n);
      }
      for (const ch of [...inner.children]) {
        if (!wantNodes.includes(ch)) ch.remove();
      }

      // Independent Auto-Hide per active Browser bar edge (in-flow push -> live 60fps video NEVER freezes)
      if (barLayout.autoHide) {
        edgeEl.classList.add("ah-cell", "ah-push");
        edgeEl.dataset.ah = edge;
        inner.classList.add("ah-panel");
        const ahStrip = makeStrip(document, edge, "Browser bar");
        ahStrip.classList.add("br-ah-strip");
        edgeEl.prepend(ahStrip);
        const reveal = createReveal({
          host: edgeEl,
          panel: inner,
          side: edge,
          isBrowserMode: () => true,
          edgeHoldMs: BROWSER_EDGE_HOLD_MS,
          isMenuOpen: () => Boolean(isMenuOpen?.()) || hasDataOverlayOpen(),
          isDropdownOpen: () => hasDataOverlayOpen() || stripDragging || strip.isDragging(),
          isDragging: () => stripDragging || strip.isDragging(),
          isHeld: () => edge === "top" && stackedTopBarOpen,
          onChange: (on) => {
            if (on) updateStackedOffset();
            positionOverlays();
            if (view?.loaded) { airspace?.soon(); view.sync(); }
          },
        });
        ahStrip.addEventListener("click", () => reveal.open());
        barReveals.set(edge, { reveal, strip: ahStrip });
      }
    }

    if ((!shared || tabsShut || addrShut) && midSplitEl.parentElement) midSplitEl.remove();
    if (!tabsShut && tabsShutTabEl.parentElement) tabsShutTabEl.remove();
    if (!addrShut && addrShutTabEl.parentElement) addrShutTabEl.remove();
    syncEdgeDockUi();
    updateStackedOffset();
    renderMoreMenu();
    positionOverlays();
    if (view?.loaded) { airspace?.soon(); view.sync(); }
    syncViewport();
    onBarLayoutChange?.(barLayout);
  }

  function setBarLayout(patch, { persistLayout = true } = {}) {
    const merged = {
      ...barLayout,
      ...patch,
      collapsed: patch?.collapsed ? { ...barLayout.collapsed, ...patch.collapsed } : { ...barLayout.collapsed },
    };
    if (patch?.tabsEdge) merged.tabsDockedShut = false;
    if (patch?.addrEdge) merged.addrDockedShut = false;
    const next = normalizeBarLayout(merged);
    // Uncollapse any edge a strip just docked onto so it's immediately visible
    if (patch?.tabsEdge) next.collapsed[next.tabsEdge] = false;
    if (patch?.addrEdge) next.collapsed[next.addrEdge] = false;
    barLayout = next;
    applyBarLayout({ persistLayout });
    return barLayout;
  }

  function resetBarLayout({ keepAutoHide = true } = {}) {
    barLayout = normalizeBarLayout({
      ...DEFAULT_BAR_LAYOUT,
      autoHide: keepAutoHide ? barLayout.autoHide : false,
    });
    applyBarLayout({ persistLayout: true });
    return barLayout;
  }

  // ---- Middle divider drag (50/50 split between Tabs and Address, or top/bottom row split when stacked; push to edge to dock half SHUT)
  midSplitEl.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || barLayout.tabsEdge !== barLayout.addrEdge) return;
    const sharedEdge = barLayout.tabsEdge;
    const isStacked = !isVerticalEdge(sharedEdge) && Boolean(barLayout.stacked);
    const vert = isVerticalEdge(sharedEdge) || isStacked;
    const inner = edgeInners[sharedEdge];
    const r = inner.getBoundingClientRect();
    const span = vert ? r.height : r.width;
    if (!(span > 20)) return;
    // Keep the live WebView2 page visible while dragging inside the bar (never blank out the page)
    document.body.dataset.brMidResizing = "1";
    const tip = document.getElementById("tooltip");
    if (tip) tip.hidden = true;
    let pendingShut = null;
    let moved = false;
    const x0 = e.clientX; const y0 = e.clientY;
    beginResize(e, midSplitEl, {
      axis: vert ? "y" : "x",
      onMove(ev) {
        if (!moved && Math.abs((vert ? ev.clientY - y0 : ev.clientX - x0)) < 3) return;
        moved = true;
        const cur = inner.getBoundingClientRect();
        const s = vert ? cur.height : cur.width;
        const pos = vert ? ev.clientY - cur.top : ev.clientX - cur.left;
        const act = midSplitDragAction(pos, s, sharedEdge, { stacked: isStacked, stackOrder: barLayout.stackOrder });
        if (act.mode === "shut") {
          pendingShut = act;
          inner.dataset.dockSnap = act.side;
          shell.dataset.dockSnapEdge = act.side;
          inner.style.setProperty("--br-split", isStacked ? "50%" : `${act.visualPct}%`);
        } else {
          pendingShut = null;
          delete inner.dataset.dockSnap;
          delete shell.dataset.dockSnapEdge;
          if (!isStacked) {
            barLayout = { ...barLayout, splitPct: act.pct };
            inner.style.setProperty("--br-split", `${act.pct}%`);
          } else {
            inner.style.setProperty("--br-split", "50%");
          }
        }
      },
      onEnd(_ev, { cancelled } = {}) {
        delete document.body.dataset.brMidResizing;
        delete inner.dataset.dockSnap;
        delete shell.dataset.dockSnapEdge;
        if (!moved) return;
        if (!cancelled && pendingShut) {
          const patch = pendingShut.strip === "tabs"
            ? { tabsDockedShut: true, addrDockedShut: false }
            : { addrDockedShut: true, tabsDockedShut: false };
          setBarLayout(patch);
        } else {
          barLayout = writeBarLayout(barLayout);
          inner.style.setProperty("--br-split", `${barLayout.splitPct}%`);
          positionOverlays();
          if (view?.loaded) { airspace?.soon(); view.sync(); }
        }
      },
    });
  });
  midSplitEl.addEventListener("dblclick", () => {
    if (barLayout.tabsEdge !== barLayout.addrEdge) return;
    const sharedEdge = barLayout.tabsEdge;
    const isStacked = !isVerticalEdge(sharedEdge) && Boolean(barLayout.stacked);
    let shutStrip;
    if (isStacked) {
      const firstIsTabs = barLayout.stackOrder !== "addr-first";
      shutStrip = sharedEdge === "top"
        ? (firstIsTabs ? "tabs" : "addr")
        : (firstIsTabs ? "addr" : "tabs");
    } else {
      shutStrip = barLayout.splitPct <= 50 ? "tabs" : "addr";
    }
    setBarLayout(shutStrip === "tabs"
      ? { tabsDockedShut: true, addrDockedShut: false }
      : { addrDockedShut: true, tabsDockedShut: false });
  });

  // Wire sleek docked-shut arrow tabs: click OR pull inward restores that strip immediately
  function wirePullOpen(el, sideOf, onOpen) {
    let pulled = false;
    el.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      pulled = false;
      const side = sideOf();
      const x0 = e.clientX; const y0 = e.clientY;
      const move = (ev) => {
        const d = side === "left" ? ev.clientX - x0
          : side === "right" ? x0 - ev.clientX
          : side === "top" ? ev.clientY - y0
          : y0 - ev.clientY;
        if (d >= 10) {
          pulled = true;
          done();
          onOpen();
        }
      };
      const done = () => {
        window.removeEventListener("pointermove", move, true);
        window.removeEventListener("pointerup", done, true);
        window.removeEventListener("pointercancel", done, true);
      };
      window.addEventListener("pointermove", move, true);
      window.addEventListener("pointerup", done, true);
      window.addEventListener("pointercancel", done, true);
    });
    el.addEventListener("click", () => {
      if (pulled) { pulled = false; return; }
      onOpen();
    });
  }
  wirePullOpen(tabsShutTabEl, () => tabsShutTabEl.dataset.side || "left", () => setBarLayout({ tabsDockedShut: false }));
  wirePullOpen(addrShutTabEl, () => addrShutTabEl.dataset.side || "right", () => setBarLayout({ addrDockedShut: false }));

  // ---- Edge-to-stage border splitter drag (resize height/width + collapse past minimum floor)
  for (const edge of BAR_EDGES) {
    const sp = edgeSplitters[edge];
    sp.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || barLayout.autoHide) return;
      const vert = isVerticalEdge(edge);
      document.body.dataset.brEdgeResizing = "1";
      const tip = document.getElementById("tooltip");
      if (tip) tip.hidden = true;
      let moved = false;
      const x0 = e.clientX; const y0 = e.clientY;
      beginResize(e, sp, {
        axis: vert ? "x" : "y",
        onMove(ev) {
          if (!moved && Math.abs(vert ? ev.clientX - x0 : ev.clientY - y0) < 3) return;
          moved = true;
          const sr = shell.getBoundingClientRect();
          const z = cssZoom(root) || 1;
          const rawTotal = edge === "top" ? (ev.clientY - sr.top) / z
            : edge === "bottom" ? (sr.bottom - ev.clientY) / z
            : edge === "left" ? (ev.clientX - sr.left) / z
            : (sr.right - ev.clientX) / z;
          const isStackedEdge = !vert && barLayout.stacked && barLayout.tabsEdge === edge && barLayout.addrEdge === edge && !barLayout.tabsDockedShut && !barLayout.addrDockedShut;
          const raw = isStackedEdge ? rawTotal / 2 : rawTotal;
          const res = resizeEdgeResult(edge, raw);
          barLayout = withEdgeSize(barLayout, edge, res.sizePx, res.collapsed);
          edgeEls[edge].style.setProperty("--br-edge-size", `${res.sizePx}px`);
          edgeEls[edge].classList.toggle("is-collapsed", res.collapsed);
          edgeExpands[edge].hidden = !res.collapsed;
          if (view?.loaded) view.sync();
        },
        onEnd() {
          delete document.body.dataset.brEdgeResizing;
          if (moved) applyBarLayout({ persistLayout: true });
        },
      });
    });
    sp.addEventListener("dblclick", () => {
      if (barLayout.autoHide) return;
      // Double-click any Browser bar divider -> dock that bar edge shut into its sleek chevron tab (matching main dividers)
      barLayout = withEdgeSize(barLayout, edge, edgeSizeOf(barLayout, edge), true);
      applyBarLayout({ persistLayout: true });
    });
    wirePullOpen(edgeExpands[edge], () => edge, () => {
      // Strict LIFO restore: last-docked bar on this edge (Browser bar or webpage bar) comes back first!
      const { item, stack } = popEdgeDock(edgeDockStacks[edge]);
      edgeDockStacks[edge] = stack;
      if (item === "page") {
        const cur = { ...activePageDocked(), [edge]: false };
        pageDockedByTab.set(tabs.activeId, cur);
        if (usesNative() && view?.loaded) view.nav("restore_page_bar", { query: edge }).catch(() => {});
        syncEdgeDockUi();
        return;
      }
      barLayout = withEdgeSize(barLayout, edge, edgeSizeOf(barLayout, edge), false);
      applyBarLayout({ persistLayout: true });
    });
  }

  // ---- Drag-to-dock: dragging ⋮⋮ grip OR empty space on Tabs/Address inside Browser docks that strip to Top / Left / Right / Bottom (or 2-row);
  //      dragging empty bar space clearly outside Browser onto another pane hands off to flex_dock to move the whole Browser pane!
  function wireStripDockDrag(stripEl, kind) {
    stripEl.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      const onGrip = Boolean(e.target.closest(`[data-br-strip-drag="${kind}"]`));
      if (!onGrip) {
        if (e.target.closest("button, input, form, [data-br-tab], [data-br-group], .br-mid-split, .br-edge-splitter, .br-shut-tab, .br-edge-expand")) return;
        if (e.ctrlKey || e.metaKey || e.shiftKey) return;
      }
      e.preventDefault();
      e.stopPropagation();
      const x0 = e.clientX; const y0 = e.clientY;
      const startEv = {
        button: e.button, pointerId: e.pointerId, clientX: x0, clientY: y0,
        ctrlKey: e.ctrlKey, metaKey: e.metaKey, shiftKey: e.shiftKey, altKey: e.altKey,
        preventDefault() {}, stopPropagation() {},
      };
      let ghost = null; let dropTarget = null; let handedOff = false;
      const otherEdge = kind === "tabs" ? barLayout.addrEdge : barLayout.tabsEdge;
      const cleanup = () => {
        window.removeEventListener("pointermove", move, true);
        window.removeEventListener("pointerup", end, true);
        window.removeEventListener("pointercancel", end, true);
        window.removeEventListener("keydown", onKey, true);
        window.removeEventListener("blur", end);
        stripDragging = false;
        if (ghost) { ghost.remove(); ghost = null; }
        document.body.classList.remove("dock-dragging");
      };
      const move = (ev) => {
        if (handedOff) return;
        if (!ghost && Math.hypot(ev.clientX - x0, ev.clientY - y0) < 6) return;
        const sr = shell.getBoundingClientRect();
        // If dragging empty strip space clearly outside the Browser pane onto another pane, hand off to whole-pane dock drag
        const outsideBrowser = !onGrip && onPaneDrag && (
          ev.clientX < sr.left - 36 || ev.clientX > sr.right + 36 ||
          ev.clientY < sr.top - 36 || ev.clientY > sr.bottom + 36
        );
        if (outsideBrowser) {
          handedOff = true;
          cleanup();
          onPaneDrag(startEv, stripEl);
          window.dispatchEvent(new PointerEvent("pointermove", {
            bubbles: true, cancelable: true, clientX: ev.clientX, clientY: ev.clientY,
            pointerId: ev.pointerId, buttons: ev.buttons || 1,
          }));
          return;
        }
        if (!ghost) {
          stripDragging = true;
          ghost = document.createElement("div");
          ghost.className = "br-dock-drop";
          document.body.appendChild(ghost);
          document.body.classList.add("dock-dragging");
          if (view?.loaded) airspace?.soon();
        }
        dropTarget = barDropTarget(ev.clientX, ev.clientY, sr, { kind, otherEdge, stacked: barLayout.stacked, zoom: cssZoom(root) });
        const box = dropTarget.preview;
        Object.assign(ghost.style, {
          left: `${Math.round(box.left)}px`, top: `${Math.round(box.top)}px`,
          width: `${Math.round(box.width)}px`, height: `${Math.round(box.height)}px`,
        });
        ghost.textContent = dropTarget.label;
      };
      const end = (ev) => {
        if (handedOff) return;
        const hadGhost = Boolean(ghost);
        cleanup();
        if (!hadGhost) return;
        if (ev?.type === "pointerup" && dropTarget) {
          const edgePatch = kind === "tabs" ? { tabsEdge: dropTarget.edge } : { addrEdge: dropTarget.edge };
          setBarLayout({ ...edgePatch, stacked: dropTarget.stacked, stackOrder: dropTarget.stackOrder, ...(dropTarget.stacked ? { splitPct: 50 } : {}) });
        } else if (view?.loaded) {
          airspace?.soon();
        }
      };
      const onKey = (ev) => { if (ev.key === "Escape") { ev.preventDefault(); ev.stopPropagation(); end(null); } };
      window.addEventListener("pointermove", move, true);
      window.addEventListener("pointerup", end, true);
      window.addEventListener("pointercancel", end, true);
      window.addEventListener("keydown", onKey, true);
      window.addEventListener("blur", end);
    });
  }
  wireStripDockDrag(tabsStripEl, "tabs");
  wireStripDockDrag(addrBarEl, "addr");
  for (const edge of BAR_EDGES) {
    edgeInners[edge].addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || !onPaneDrag || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (e.target !== edgeInners[edge]) return;
      e.stopPropagation();
      onPaneDrag(e, edgeInners[edge]);
    });
  }

  /** Load an address in the tab in front. False = the native page does not work here (the hidden browser takes over). */
  async function nativeLoad(url) {
    const id = tabs.activeId; const first = view.live.size === 0;
    try {
      // Automatic LRU eviction when active live WebView2 pages reach 24 (soft tab strip cap is 60).
      if (!view.live.has(id) && view.live.size >= T.MAX_LIVE_TABS) {
        const evictId = T.pickLruEvictTab(tabs, view.live, { downloadingIds, beeTabIds });
        if (evictId) await view.closeTab(evictId).catch(() => {});
      }
      await view.switchTab(id);
      const fresh = !view.live.has(id);
      const t = T.tabById(tabs, id);
      const savedZoom = !t?.private ? data.getSiteZoom(hostOf(url)) : null;
      const targetZoom = savedZoom ?? (t?.zoom || 1);
      // a page built from scratch (app start, discarded tab) resumes its saved video second / scroll offset
      if (fresh && t?.pageState && !t.private) pendingRestore.set(id, t.pageState);
      if (!(await view.open(url, id, { muted: Boolean(t?.muted), private: Boolean(t?.private) }))) { patchTab(id, { loading: false }); return true; }
      if (fresh) {
        if (t?.muted) view.nav("mute", { tabId: id, muted: true }).catch(() => {});
        if (targetZoom !== 1) { patchTab(id, { zoom: targetZoom }); view.nav("zoom", { tabId: id, zoom: targetZoom }).catch(() => {}); }
      }
      if (tabs.activeId === id) st = { ...st, running: true };
      render(); watchAir(); return true;
    } catch (e) {
      const msg = String(e?.message || e || "Browser error");
      patchTab(id, { loading: false });
      if (isAddressError(msg) || !first || view.live.size) { toast(msg, { error: true }); return true; }
      // v2.2.1 (BRW-02): Private tabs MUST fail closed — never silently fall back to shared persistent picture-mode storage.
      if (T.tabById(tabs, id)?.private) {
        toast("Private tabs require the built-in browser view and will not fall back to shared storage.", { error: true, ms: 3600 });
        return true;
      }
      console.warn("[browser] native page unavailable, using the hidden browser", msg);
      nativeOn = false; toast("The built-in page view did not start — showing a live picture instead", { ms: 2600 }); render();
      if (active) connect();
      return false;
    }
  }

  function applyOriginZoom(id, newHost) {
    const t = T.tabById(tabs, id);
    if (!t || t.private || !newHost || !data.settings.perSiteZoom) return;
    const desired = data.getSiteZoom(newHost) ?? 1;
    if (Math.abs((t.zoom || 1) - desired) > 0.005) {
      patchTab(id, { zoom: desired });
      if (usesNative() && view.live.has(id)) view.nav("zoom", id === tabs.activeId ? { zoom: desired } : { tabId: id, zoom: desired }).catch(() => {});
    }
  }

  function onNativeEvent(ev) {
    if (!ev || !view || !usesNative()) return;
    const id = ev.tabId && T.tabById(tabs, ev.tabId) ? ev.tabId : ev.tabId ? null : tabs.activeId;
    if (!id) return; // a tab that was closed meanwhile
    const t = T.tabById(tabs, id);
    if (ev.kind === "nav" || ev.kind === "load") {
      const p = {};
      let hostChanged = null;
      if (typeof ev.url === "string" && ev.url) {
        p.url = ev.url === "about:blank" ? "" : ev.url;
        const nh = hostOf(p.url);
        if (nh !== hostOf(t.url)) { p.favicon = ""; hostChanged = nh; }
      }
      if (typeof ev.loading === "boolean") {
        p.loading = ev.loading;
        if (ev.loading) { p.playingAudio = false; onTabGone?.(id); } // clear stale audio badge & auto-pause state on nav
      }
      if (typeof ev.canGoBack === "boolean") { p.canGoBack = ev.canGoBack; p.canGoForward = Boolean(ev.canGoForward); }
      patchTab(id, p);
      if (hostChanged) applyOriginZoom(id, hostChanged);
    } else if (ev.kind === "title") {
      patchTab(id, { title: String(ev.title || "") });
      const cur = T.tabById(tabs, id);
      if (cur?.url && !cur.private) recordVisit({ url: cur.url, title: cur.title, favicon: cur.favicon, isPrivate: false });
    } else if (ev.kind === "zoom") {
      const z = Number(ev.zoom) || 1;
      patchTab(id, { zoom: z });
      if (!t.private && t.url) data.saveSiteZoom(hostOf(t.url), z);
    } else if (ev.kind === "audio") {
      const playing = Boolean(ev.playing);
      patchTab(id, { playingAudio: playing });
      onTabAudio?.(id, playing, { muted: Boolean(t?.muted) });
    } else if (ev.kind === "muted") {
      const muted = Boolean(ev.muted);
      patchTab(id, { muted });
      onTabMuted?.(id, muted, { playing: Boolean(t?.playingAudio) });
    }
    else if (ev.kind === "sleeping") patchTab(id, { sleeping: Boolean(ev.sleeping) });
    else if (ev.kind === "dpi") view.sync();
    else if (ev.kind === "favicon") patchTab(id, { favicon: ev.url });
    else if (ev.kind === "new_tab") openTab(ev.url, { afterId: id, activate: id === tabs.activeId, focusPage: true, private: Boolean(t.private) }); // a background tab never takes over
    else if (ev.kind === "copy_text" && ev.text) {
      navigator.clipboard?.writeText(String(ev.text)).then(() => toast("Link copied", { ms: 1300 })).catch(() => {});
    } else if (ev.kind === "context_image" && ev.url) {
      api("/api/browser-data/image-fetch", { url: ev.url }).then(async (res) => {
        if (!res?.dataUrl) return;
        if (ev.action === "annotate") annotate?.(res.dataUrl);
        else if (attachShot) { await attachShot(res.dataUrl, "image.png"); toast("📷 Image attached to chat", { ms: 1800 }); }
        else { attach?.({ name: "image.png", dataUrl: res.dataUrl }); toast("📷 Image attached to chat", { ms: 1800 }); }
      }).catch((e) => toast(e.message || "Could not fetch image", { error: true }));
    } else if (ev.kind === "permission_request") {
      data.recordPermissionPrompt(ev.origin, ev.permission);
    } else if (ev.kind === "shortcut") {
      if (ev.combo && getBlockedCombos().has(ev.combo)) runCombo(ev.combo); // the user gave these keys to Hivemind
      else if (id === tabs.activeId) runShortcut(ev.action, { fromPage: true });
    } else if (ev.kind === "fullscreen") {
      if (id === tabs.activeId) { fullscreen = Boolean(ev.on); watchAir(); for (const w of [0, 120, 400]) setTimeout(() => view.sync(), w); }
    } else if (ev.kind === "menu_hover") {
      overlayMenuCbs?.onHover?.(Number(ev.level), Number(ev.index));
    } else if (ev.kind === "menu_pick") {
      overlayMenuCbs?.onPick?.(Number(ev.level), Number(ev.index));
    } else if (ev.kind === "menu_close") {
      const cb = overlayMenuCbs;
      overlayMenuCbs = null;
      moreCtxOpen = false;
      profileCtxOpen = false;
      cb?.onClose?.();
    } else if (ev.kind === "google_profile") {
      if (!t.private) {
        googleProfile = {
          signedIn: Boolean(ev.signedIn),
          name: String(ev.name || ""),
          email: String(ev.email || ""),
          avatarUrl: String(ev.avatarUrl || ""),
          updatedAt: Date.now(),
        };
        renderProfileBadge();
        api("/api/browser-data/profile", googleProfile).catch(() => {});
      }
    } else if (ev.kind === "pane_middle" && typeof ev.combo === "string") {
      onPaneMiddleClick?.(ev.combo);
    } else if (ev.kind === "alt_left") {
      onLeftAltSync?.(Boolean(ev.down));
    } else if (ev.kind === "lens") {
      onLensZoom?.();
      const pct = Math.round((Number(ev.scale) || 1) * 100);
      toast(pct === 100 ? "🔍 Lens zoom reset (100%)" : `🔍 Lens zoom ${pct}% (${LENS_RESET_BIND} to reset)`, { ms: 1200 });
    } else if (ev.kind === "page_dock" && ev.edges) {
      const nextPg = {
        top: Boolean(ev.edges.top),
        left: Boolean(ev.edges.left),
        right: Boolean(ev.edges.right),
      };
      pageDockedByTab.set(id, nextPg);
      if (id === tabs.activeId) {
        const ce = ev.changedEdge;
        if (ce === "top" || ce === "left" || ce === "right") {
          edgeDockStacks[ce] = ev.docked
            ? pushEdgeDock(edgeDockStacks[ce], "page")
            : removeEdgeDock(edgeDockStacks[ce], "page");
        }
        lastSuppressedKey = "";
        syncEdgeDockUi();
      }
    } else if (ev.kind === "page_state") {
      // write-through: the latest video second / scroll offset is in the saved tabs the moment it arrives (no render)
      const next = T.recordPageState(tabs, id, ev);
      if (next !== tabs) {
        tabs = next; persist();
        const ps = T.tabById(tabs, id)?.pageState;
        if (pendingRestore.has(id) && ps && ps.key !== pendingRestore.get(id).key) pendingRestore.delete(id); // the user moved on
      }
    } else if (ev.kind === "page_hello") {
      const plan = T.restorePlan(pendingRestore.get(id), ev.url);
      if (plan) {
        pendingRestore.delete(id);
        view.nav("restore_page_state", { tabId: id, query: JSON.stringify({ doc: ev.doc, ...plan }) }).catch(() => {});
      }
    } else if (ev.kind === "download_confirm") {
      dlTabById.set(ev.id, id);
      downloadingIds.add(id);
      data.recordDownloadEvent(ev, { isPrivate: Boolean(t.private) });
      updateMoreDot();
      toast(`⚠ Confirm download: ${ev.name || "file"}`, { ms: 3000 });
    } else if (ev.kind === "download") {
      const dlId = ev.id || ev.name || "dl";
      if (ev.state === "started" || ev.state === "progress" || ev.state === "resumed") { dlTabById.set(dlId, id); downloadingIds.add(id); }
      else if (ev.state === "done" || ev.state === "failed" || ev.state === "canceled") {
        const owner = dlTabById.get(dlId); dlTabById.delete(dlId);
        if (owner && ![...dlTabById.values()].includes(owner)) downloadingIds.delete(owner);
      }
      data.recordDownloadEvent(ev, { isPrivate: Boolean(t.private) });
      updateMoreDot();
      const n = ev.name || "file";
      if (ev.state === "started" || ev.state === "done" || ev.state === "failed") {
        toast(ev.state === "started" ? `⬇ Downloading ${n}` : ev.state === "done" ? `✓ Saved ${n} to your Downloads folder` : `Download stopped: ${n}`, { ms: 2600, error: ev.state === "failed" });
      }
    } else if (ev.kind === "done") {
      const a = attempts.get(id); let next = null; attempts.delete(id);
      if (!ev.ok && ev.unreachable && a) { // like the address bar in Chrome: try www.<domain>, then search for it
        const www = a.retryWithWww ? a.url.replace(/^https:\/\//i, "https://www.") : null;
        if (www) attempts.set(id, { ...a, retryWithWww: false });
        next = www || a.fallbackSearchUrl;
        if (next) view.nav("go", id === tabs.activeId ? { url: next } : { tabId: id, url: next }).catch(() => {});
      }
      patchTab(id, { loading: Boolean(next) });
      const cur = T.tabById(tabs, id);
      if (ev.ok && cur?.url && !cur.private) recordVisit({ url: cur.url, title: cur.title, favicon: cur.favicon, isPrivate: false });
    }
  }

  // ---- v1.3.0 tabs
  const strip = createTabStrip(tabsStripEl, { esc, withToken, getState: () => tabs, on: {
    activate: (id) => activateTab(id), close: (id) => setTabs(T.closeTab(tabs, id)), add: () => newTab(), mute: (id) => muteTab(id),
    toggleGroup: (id) => setTabs(T.updateGroup(tabs, id, { collapsed: !T.groupById(tabs, id)?.collapsed })), move: (id, index, targetGroupId) => setTabs(T.moveTab(tabs, id, index, { targetGroupId })),
  } });
  // v2.0.0 Beta.2-2: tab groups have ONE source of truth — browser_tabs.js state, drawn by createTabStrip above (pills,
  // collapse) with groupMenu()/tabMenu() for rename / color / ungroup. No second v2 pill bar is attached to this strip.
  /** `st` for the tab in front. */
  function frontState() {
    const t = front(); const on = isLive(t.id);
    return { ...st, running: on, url: t.url, title: t.title, loading: t.loading, canGoBack: on && t.canGoBack, canGoForward: on && t.canGoForward, error: !usesNative() && on ? page.error : null };
  }
  /** What a page reported about itself. */
  function patchTab(id, patch) {
    tabs = T.updateTab(tabs, id, patch);
    if (id === tabs.activeId) { const t = front(); const { url, title, loading, canGoBack, canGoForward } = t; st = { ...st, url, title, loading, canGoBack, canGoForward }; }
    render();
  }
  /** Take over a new model: close gone tabs BEFORE showFront() so replacing tab #24 never hits the live cap! */
  function setTabs(next, { focusPage = false, load = true, focusUrlAfter = false, fromPage = false } = {}) {
    if (next === tabs) return Promise.resolve();
    initialDefaultHome = false;
    const gone = tabs.tabs.filter((t) => !T.tabById(next, t.id)).map((t) => t.id); const moved = next.activeId !== tabs.activeId;
    tabs = T.setActiveTab(next, next.activeId, Date.now());
    for (const id of gone) {
      attempts.delete(id); downloadingIds.delete(id); beeTabIds.delete(id); pageDockedByTab.delete(id); pendingRestore.delete(id);
      if (pageTab === id) { pageTab = null; ownerless = page.url; }
    }
    // Queue closeTab BEFORE showFront so live slots are freed first.
    if (view) for (const id of gone) { onTabGone?.(id); view.closeTab(id).catch((e) => console.warn("[browser] close tab", e)); }
    let done = Promise.resolve();
    if (moved) done = showFront({ focusPage, load, focusUrlAfter, fromPage }); else render();
    return done;
  }
  async function showFront({ focusPage = false, load = true, focusUrlAfter = false, fromPage = false } = {}) {
    const t = front(); editingUrl = false; fullscreen = false; if (document.activeElement === urlInput) urlInput.blur();
    data.hideOmnibox();
    st = frontState(); render();
    if (focusUrlAfter) focusUrl(fromPage);
    if (usesNative()) {
      const on = await view.switchTab(t.id).catch(() => false);
      if (tabs.activeId !== t.id || !usesNative()) return;
      if (t.sleeping) patchTab(t.id, { sleeping: false });
      st = frontState(); render(); watchAir();
      lastSuppressedKey = "";
      syncEdgeDockUi();
      if (!on && load && t.url) { if (!(await loadFront(t.url))) return; }
      if (focusUrlAfter) focusUrl(fromPage);
      else if (focusPage && tabs.activeId === t.id && view.shown) view.nav("focus").catch(() => {});
    } else if (load && t.url && !isLive(t.id)) {
      await loadFront(t.url);
      if (focusUrlAfter) focusUrl(fromPage);
    }
  }
  /** Load an address that is complete already (saved tab, link, duplicate). */
  async function loadFront(url) {
    initialDefaultHome = false;
    patchTab(tabs.activeId, { loading: true });
    if (usesNative() && await nativeLoad(url)) return true;
    // v2.2.1 (BRW-02): fail closed for private tabs — never load private tabs in shared persistent picture mode.
    if (front()?.private) {
      patchTab(tabs.activeId, { loading: false });
      toast("Private tabs require the native built-in browser view (blocked shared storage fallback).", { error: true, ms: 3600 });
      return false;
    }
    return pictureLoad(url);
  }
  function activateTab(id, opts = { focusPage: true }) {
    initialDefaultHome = false;
    if (id !== tabs.activeId) return setTabs(T.setActiveTab(tabs, id, Date.now()), opts);
    if (!isLive(id) && front().url) return loadFront(front().url); // a click on a sleeping tab wakes it
    return Promise.resolve();
  }
  const full = () => { if (tabs.tabs.length < T.MAX_TABS) return false; toast(`${T.MAX_TABS} tabs are open — close one first`, { error: true }); return true; };
  function focusUrl(fromPage = false) {
    if (fromPage && usesNative()) view.nav("focus_host").catch(() => {}); // the keyboard still belongs to the page
    if (barLayout.autoHide) barReveals.get(barLayout.addrEdge)?.reveal.open();
    urlInput.focus(); urlInput.select();
  }
  function newTab({ afterId = null, groupId, fromPage = false, private: isPrivate = false } = {}) {
    if (full()) return;
    initialDefaultHome = false;
    const rawNew = !isPrivate ? (data.settings.newTabUrl ?? DEFAULT_HOMEPAGE) : "";
    const startUrl = typeof rawNew === "string" ? rawNew.trim() : "";
    setTabs(T.addTab(tabs, { url: startUrl, afterId, groupId, private: isPrivate, lastActiveAt: Date.now() }), { load: Boolean(startUrl), focusUrlAfter: !startUrl || fromPage, fromPage });
  }
  function newPrivateTab({ fromPage = false } = {}) {
    newTab({ fromPage, private: true });
    toast("🕶 Private tab opened (excluded from history & session restore)", { ms: 2000 });
  }
  function openTab(url, { afterId = null, activate = true, focusPage = false, private: isPrivate = false } = {}) {
    if (!/^https?:\/\//i.test(String(url || "")) || full()) return Promise.resolve();
    initialDefaultHome = false;
    return setTabs(T.addTab(tabs, { url, afterId, activate, private: isPrivate, lastActiveAt: Date.now() }), { focusPage });
  }
  function muteTab(id) {
    tabs = T.toggleMuteTab(tabs, id); render();
    const cur = T.tabById(tabs, id);
    const mutedNow = Boolean(cur?.muted);
    onTabMuted?.(id, mutedNow, { playing: Boolean(cur?.playingAudio) });
    if (usesNative() && view.live.has(id)) view.nav("mute", { tabId: id, muted: mutedNow }).catch((e) => toast(String(e?.message || e), { error: true }));
  }
  function sleepTab(id) {
    if (!usesNative() || id === tabs.activeId || !view.live.has(id)) return;
    patchTab(id, { sleeping: true });
    view.nav("sleep", { tabId: id }).catch(() => {});
  }
  function reloadTab(id) {
    if (!isLive(id)) return activateTab(id);
    if (usesNative()) return view.nav("reload", id === tabs.activeId ? {} : { tabId: id }).catch(() => {});
    return call("/api/browser/nav", { action: "reload" });
  }

  async function saveCurrentPage() {
    if (!usesNative() || !st.running) { toast("Open a page first to save it", { ms: 1600 }); return; }
    const t = front();
    try {
      const mhtml = await native.invoke("browser_native_save_page", { tabId: t.id });
      const res = await api("/api/browser-data/save-mhtml", { mhtml, name: tabTitle(t), url: t.url, private: Boolean(t.private) });
      toast(`✓ Saved ${res?.name || "page.mhtml"}`, { ms: 2400 });
    } catch (e) { toast(String(e?.message || e || "Save page failed"), { error: true }); }
  }

  async function viewCurrentSource() {
    if (!usesNative() || !st.running) { toast("Open a page first to view source", { ms: 1600 }); return; }
    const t = front();
    try {
      const html = await native.invoke("browser_native_view_source", { tabId: t.id });
      data.openSource(t.url, html);
    } catch (e) { toast(String(e?.message || e || "Could not read page source"), { error: true }); }
  }

  function runShortcut(action, { fromPage = false } = {}) {
    const toPage = { focusPage: true };
    const after = (p) => Promise.resolve(p).then(() => { if (fromPage && !st.running) focusUrl(true); });
    if (action === "new_tab") newTab({ fromPage });
    else if (action === "new_private_tab") newPrivateTab({ fromPage });
    else if (action === "focus_url") focusUrl(fromPage);
    else if (action === "close_tab") { if (front().pinned) toast("This tab is pinned — unpin it to close it", { ms: 1800 }); else after(setTabs(T.closeTab(tabs, tabs.activeId), toPage)); }
    else if (action === "reopen_tab") { if (tabs.closed.length && !full()) after(setTabs(T.reopenClosedTab(tabs), toPage)); }
    else if (action === "next_tab" || action === "prev_tab") after(activateTab(T.nextTabId(tabs, action === "next_tab" ? 1 : -1), toPage));
    else if (/^tab_[1-9]$/.test(action)) { const id = T.tabIdByIndex(tabs, Number(action.slice(4))); if (id && id !== tabs.activeId) after(activateTab(id, toPage)); }
    else if (action === "reload") reloadTab(tabs.activeId);
    else if (action === "history") { if (fromPage && usesNative()) view.nav("focus_host").catch(() => {}); closeMoreMenu(); data.openDrawer("history"); }
    else if (action === "bookmark") { if (fromPage && usesNative()) view.nav("focus_host").catch(() => {}); closeMoreMenu(); data.openBookmarkPopover(); }
    else if (action === "downloads") { if (fromPage && usesNative()) view.nav("focus_host").catch(() => {}); closeMoreMenu(); data.openDrawer("downloads"); }
    else if (action === "find") { if (fromPage && usesNative()) view.nav("focus_host").catch(() => {}); closeMoreMenu(); data.openFind(); }
    else if (action === "print") { if (usesNative() && st.running) view.nav("print").catch(() => {}); }
    else if (action === "save_page") saveCurrentPage();
    else if (action === "view_source") viewCurrentSource();
    else if (action === "devtools") { if (usesNative() && st.running) view.nav("devtools").catch(() => {}); }
    else if (!btn(action)?.disabled) btn(action)?.click(); // back, forward
  }

  // Automatic background tab sleep check every 60s (15 min idle threshold)
  const sleepTimer = setInterval(() => {
    if (!usesNative() || !view?.live.size) return;
    for (const id of T.pickIdleSleepTabs(tabs, view.live, { now: Date.now(), downloadingIds, beeTabIds })) sleepTab(id);
  }, 60_000);
  sleepTimer.unref?.();

  // keys pressed in this panel; Hivemind's own keybinds always win, and typing elsewhere is never touched
  let pointerInside = false;
  document.addEventListener("pointerdown", (e) => {
    pointerInside = root.contains(e.target);
    if (moreCtxOpen && e.target.closest('[data-br="more"]')) { moreCtxOpen = false; moreCtxJustClosed = true; }
    if (profileCtxOpen && e.target.closest('[data-br="profile"]')) { profileCtxOpen = false; profileCtxJustClosed = true; }
    if (moreOpen && !morePop.contains(e.target) && !e.target.closest('[data-br="more"]') && !e.target.closest('[data-br="profile"]')) closeMoreMenu();
  }, { capture: true, passive: true });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && active && moreOpen) { e.preventDefault(); e.stopPropagation(); closeMoreMenu(); return; }
    if (e.key === "Escape" && active && data.activeDrawer) { e.preventDefault(); e.stopPropagation(); data.closeAllOverlays({ keepFind: true }); return; }
    const here = root.contains(document.activeElement) || (pointerInside && (document.activeElement === document.body || !document.activeElement));
    if (!active || !here || e.defaultPrevented) return;
    const action = T.browserShortcutFromEvent(e, getBlockedCombos()); if (!action) return;
    if (action === "devtools" && !(usesNative() && view.loaded)) return;
    e.preventDefault(); e.stopPropagation(); if (!e.repeat) runShortcut(action);
  }, true);
  addEventListener("storage", (e) => { // another window of this app (a pop-out) changed the tabs while this panel sleeps
    if (e.key !== T.BROWSER_TABS_KEY || !e.newValue || active || page.running || view?.live.size) return;
    saved = e.newValue; tabs = T.normalizeTabsState(saved); st = frontState(); render();
  });

  const sep = "-"; const COLOR_NAME = (c) => c[0].toUpperCase() + c.slice(1);
  /** Right-click menu of a tab (shown by the app's context menu). */
  function tabMenu(id) {
    const t = T.tabById(tabs, id); if (!t) return null;
    const at = tabs.tabs.indexOf(t); const isFull = tabs.tabs.length >= T.MAX_TABS; const others = tabs.groups.filter((g) => g.id !== t.groupId);
    return [
      { label: "New tab to the right", icon: "+", disabled: isFull, action: () => newTab({ afterId: id }) },
      { label: "Reload", icon: "↻", disabled: !t.url, action: () => reloadTab(id) },
      { label: "Duplicate", icon: "⧉", disabled: isFull, action: () => setTabs(T.duplicateTab(tabs, id)) },
      { label: t.muted ? "Unmute tab" : "Mute tab", icon: t.muted ? "🔊" : "🔇", hidden: !usesNative(), action: () => muteTab(id) },
      { label: "Sleep tab", icon: "💤", hidden: !usesNative(), disabled: id === tabs.activeId || !view.live.has(id) || t.sleeping, action: () => sleepTab(id) }, sep,
      { label: t.pinned ? "Unpin tab" : "Pin tab", icon: "📌", action: () => setTabs(T.togglePinTab(tabs, id)) }, sep,
      { label: "Add to new group", icon: "◆", action: () => setTabs(T.createGroup(tabs, [id])) },
      { label: "Add to existing group", hidden: !others.length, submenu: others.map((g) => ({ label: groupName(g), icon: "●", color: T.groupColorHex(g.color), action: () => setTabs(T.addTabToGroup(tabs, id, g.id)) })) },
      { label: "Remove from group", hidden: !t.groupId, action: () => setTabs(T.removeTabFromGroup(tabs, id)) }, sep,
      { label: "Close tab", icon: "×", hint: id === tabs.activeId && !t.pinned ? "Ctrl+W" : "", action: () => setTabs(T.closeTab(tabs, id)) },
      { label: "Close other tabs", disabled: !tabs.tabs.some((x) => x.id !== id && !x.pinned), action: () => setTabs(T.closeOtherTabs(tabs, id)) },
      { label: "Close tabs to the right", disabled: !tabs.tabs.slice(at + 1).some((x) => !x.pinned), action: () => setTabs(T.closeTabsToRight(tabs, id)) },
      { label: "Reopen closed tab", hint: "Ctrl+Shift+T", disabled: !tabs.closed.length || isFull, action: () => setTabs(T.reopenClosedTab(tabs)) },
    ];
  }
  /** Right-click menu of a group pill. */
  function groupMenu(id) {
    const g = T.groupById(tabs, id); if (!g) return null;
    const isCustom = !T.GROUP_COLORS.includes(g.color);
    const curHex = T.groupColorHex(g.color);
    return [
      { label: "Rename group…", icon: "✎", action: async () => { const v = await promptText({ title: "Rename group", label: "Group name", value: g.title, max: 40 }); if (v !== null) setTabs(T.updateGroup(tabs, id, { title: v })); } }, sep,
      ...T.GROUP_COLORS.map((c) => ({ label: COLOR_NAME(c), icon: "●", color: T.GROUP_HEX[c], strong: c === g.color, hint: c === g.color ? "✓" : "", action: () => setTabs(T.updateGroup(tabs, id, { color: c })) })),
      {
        label: "Custom color…", icon: "●", color: isCustom ? curHex : "#f5b942", strong: isCustom, hint: isCustom ? `${curHex} ✓` : "",
        action: async () => {
          const prev = g.color;
          const picked = await promptColor({
            title: `Group color — ${groupName(g)}`,
            value: curHex,
            onPreview: (hex) => { if (T.normalizeGroupColor(hex)) setTabs(T.updateGroup(tabs, id, { color: hex })); },
          });
          if (picked && T.normalizeGroupColor(picked)) setTabs(T.updateGroup(tabs, id, { color: picked }));
          else setTabs(T.updateGroup(tabs, id, { color: prev }));
        },
      }, sep,
      { label: "New tab in group", icon: "+", disabled: tabs.tabs.length >= T.MAX_TABS, action: () => newTab({ groupId: id }) },
      { label: "Ungroup", action: () => setTabs(T.ungroup(tabs, id)) },
      { label: "Close group", icon: "×", danger: true, action: () => setTabs(T.closeGroup(tabs, id)) },
    ];
  }
  /** Right-click menu of the + new tab button. */
  function newTabMenu() {
    return [
      { label: "New tab", icon: "+", hint: "Ctrl+T", disabled: tabs.tabs.length >= T.MAX_TABS, action: () => newTab() },
      { label: "New private tab", icon: "🕶", hint: "Ctrl+Shift+N", disabled: tabs.tabs.length >= T.MAX_TABS, action: () => newPrivateTab() },
    ];
  }
  /** Right-click menu of the Browser bar / Tabs strip background (layout docking + Auto-Hide). */
  function barMenu() {
    const topAh = Boolean(getTopBarAutoHide?.());
    return [
      { label: "Dock Tabs strip", icon: "▭", submenu: BAR_EDGES.map((e) => ({ label: BAR_EDGE_LABELS[e], checked: barLayout.tabsEdge === e, action: () => setBarLayout({ tabsEdge: e }) })) },
      { label: "Dock Address strip", icon: "▭", submenu: BAR_EDGES.map((e) => ({ label: BAR_EDGE_LABELS[e], checked: barLayout.addrEdge === e, action: () => setBarLayout({ addrEdge: e }) })) },
      { label: "Stack Tabs above Address (2 rows)", icon: "☰", checked: barLayout.stacked, action: () => setBarLayout(barLayout.stacked ? { stacked: false } : { tabsEdge: barLayout.tabsEdge === "bottom" && barLayout.addrEdge === "bottom" ? "bottom" : "top", addrEdge: barLayout.tabsEdge === "bottom" && barLayout.addrEdge === "bottom" ? "bottom" : "top", stacked: true, stackOrder: "tabs-first", splitPct: 50 }) },
      { label: "Reset Browser Bar (50 / 50 Top)", icon: "↺", action: () => resetBarLayout() },
      sep,
      { label: "Auto-Hide Browser Bar", icon: "⇥", checked: barLayout.autoHide, action: () => setBarLayout({ autoHide: !barLayout.autoHide }) },
      ...(toggleTopBarAutoHide ? [{ label: "Auto-Hide HMD Top Bar", icon: "⇥", checked: topAh, action: () => toggleTopBarAutoHide() }] : []),
      ...(paneMenu ? (() => { const pm = paneMenu(); return Array.isArray(pm) && pm.length ? [sep, { label: "Browser pane", icon: "▭", submenu: pm }] : []; })() : []),
    ];
  }

  if (view) {
    Promise.resolve(native.listen?.(onNativeEvent)).catch((e) => console.warn("[browser] native events", e));
    view.close().catch(() => { /* a reload of this window starts without a left-over page on top of it */ });
    document.documentElement.addEventListener("mouseleave", () => { pointerGone = true; });
    document.addEventListener("pointermove", () => { pointerGone = false; }, { passive: true, capture: true });
  }

  // ---- render
  function render() {
    const nat = usesNative(); const tab = front();
    strip.render({ live: nat ? view.live : null, canMute: nat }); persist();
    if (view) { // these controls only exist in the desktop app
      for (const el of root.querySelectorAll(".br-native-only")) el.hidden = !nat;
      for (const k of ["zoom-out", "zoom-reset", "zoom-in"]) if (btn(k)) btn(k).disabled = !st.running;
      if (btn("zoom-reset")) btn("zoom-reset").textContent = `${Math.round(tab.zoom * 100)}%`;
      if (btn("mode")) btn("mode").textContent = nat ? "Show pages as a live picture instead" : "Use the full page view";
    }
    root.classList.toggle("is-private", Boolean(tab.private));
    sub.textContent = tab.private ? "Private tab — pages here are never saved to History, Downloads log, or session restore." : nat ? "A full browser in this panel: sign in, search, watch and download like anywhere else." : IDLE.sub;
    note.textContent = nat ? "Your sign-ins here stay in their own profile, apart from your everyday browser. AI models only see a page when you send it with To Chat or Annotate." : IDLE.note;
    btn("back").disabled = !st.running || !st.canGoBack;
    btn("forward").disabled = !st.running || !st.canGoForward;
    btn("reload").disabled = !st.running;
    btn("annotate").disabled = !st.running;
    btn("stop").disabled = !st.running && !(nat ? view.live.size : page.running);
    btn("reload").textContent = st.loading ? "✕" : "↻";
    btn("reload").dataset.tip = st.loading ? "Stop loading" : "Reload";
    if (!editingUrl && document.activeElement !== urlInput) urlInput.value = st.url || tab.url;
    rememberUrl();
    idle.hidden = st.running;
    syncHome();
    btn("resume").hidden = !tab.url; btn("resume").textContent = `Open ${tabTitle(tab)}`;
    canvas.hidden = !st.running || nat;
    root.dataset.native = nat ? "1" : "0";
    progress.hidden = !st.loading;
    errBox.hidden = !st.error;
    errBox.textContent = st.error || "";
    root.dataset.running = st.running ? "1" : "0";
    renderProfileBadge();
    refreshVaultForCurrentUrl(st.url || tab.url);
    if (morePopMode === "more") renderMoreMenu();
  }

  // ---- frames (latest wins; a frame arriving mid-decode replaces the queued one)
  let decoding = false; let queued = null;
  function drawFrame(f) {
    if (decoding) { queued = f; return; }
    decoding = true;
    const img = new Image();
    img.onload = () => {
      if (canvas.width !== img.naturalWidth || canvas.height !== img.naturalHeight) { canvas.width = img.naturalWidth; canvas.height = img.naturalHeight; }
      ctx.drawImage(img, 0, 0);
      next();
    };
    img.onerror = next;
    img.src = `data:image/jpeg;base64,${f.data}`;
    function next() { decoding = false; if (queued) { const q = queued; queued = null; drawFrame(q); } }
  }

  // ---- v1.3.0: the hidden browser has ONE page; pageTab is the tab it belongs to
  /** Its newest state. While an address is loading for another tab, its old address and title are not news. */
  function applyPage(s, { answer = false } = {}) {
    page = { ...page, ...s };
    if (!page.running) pageTab = null;
    else if (!pageTab && page.url !== ownerless) { // an AI model (or an earlier session) opened it
      const t = front();
      const untouchedDefault = initialDefaultHome && tabs.tabs.length === 1 && !t.title;
      if (t.url && !untouchedDefault && page.url && t.url !== page.url && /^https?:/i.test(page.url) && tabs.tabs.length < T.MAX_TABS) tabs = T.addTab(tabs, { url: page.url, title: page.title, afterId: t.id });
      initialDefaultHome = false;
      pageTab = tabs.activeId;
    }
    if (pageTab) {
      const { url, title, loading, canGoBack, canGoForward } = page; const settled = answer || !navBusy;
      tabs = T.updateTab(tabs, pageTab, { loading, canGoBack, canGoForward, ...(settled && url ? { url } : {}), ...(settled ? { title } : {}) });
    }
    st = { ...frontState(), viewport: page.viewport || st.viewport }; if (!page.running) st.error = page.error || null;
    render();
  }
  async function pictureLoad(url, body = {}) {
    if (front()?.private) {
      // v2.2.1 (BRW-02): fail closed inside pictureLoad() too so go() / address bar can never leak a private tab into shared persistent Chromium.
      toast("Private tabs require native browser mode — blocked fallback to shared session", { error: true, ms: 3400 });
      patchTab(tabs.activeId, { loading: false });
      return false;
    }
    const id = tabs.activeId; const mine = navBusy = ++navCount; pageTab = id; ownerless = null; if (active) connect();
    const s = await call("/api/browser/navigate", { url, ...body }, { apply: () => navBusy === mine && pageTab === id });
    if (navBusy === mine) navBusy = 0;
    if (!s) { patchTab(id, { loading: false }); return false; }
    syncViewport(); if (tabs.activeId === id) canvas.focus({ preventScroll: true });
    return true;
  }

  // ---- live stream (only while visible)
  function connect() {
    if (es || !active || !EventSourceImpl || usesNative()) return;
    es = new EventSourceImpl(withToken("/api/browser/stream"));
    es.addEventListener("state", (ev) => { try { applyPage(JSON.parse(ev.data)); } catch { /* ignore */ } });
    es.addEventListener("frame", (ev) => { try { drawFrame(JSON.parse(ev.data)); } catch { /* ignore */ } });
    es.onerror = () => { if (es?.readyState === 2) { es = null; clearTimeout(retryT); retryT = setTimeout(connect, 2000); } };
  }
  function disconnect() { clearTimeout(retryT); if (es) { try { es.close(); } catch { /* closed */ } es = null; } queued = null; }

  // ---- viewport follows the stage size (debounced)
  let vpT = 0; let lastVp = "";
  function syncViewport() {
    clearTimeout(vpT);
    vpT = setTimeout(() => {
      if (!active || usesNative()) return;
      const r = stage.getBoundingClientRect();
      const width = Math.round(r.width); const height = Math.round(r.height);
      if (width < 50 || height < 50) return;
      const key = `${width}x${height}`; if (key === lastVp) return;
      lastVp = key;
      api("/api/browser/viewport", { width, height }).then((s) => { if (s) applyPage(s); }).catch(() => { lastVp = ""; });
    }, VIEWPORT_DEBOUNCE_MS);
  }
  const ro = typeof ResizeObserver === "function" ? new ResizeObserver(() => { syncViewport(); positionOverlays(); }) : null;
  ro?.observe(stage);

  // ---- input forwarding (ordered queue; pointer moves coalesce)
  let chain = Promise.resolve(); let pendingMove = null; let moveT = 0; let lastMoveAt = 0;
  const sendInput = (ev) => { chain = chain.then(() => api("/api/browser/input", ev)).catch(() => { /* page gone / browser stopped */ }); };
  const point = (e) => canvasPoint(e.clientX, e.clientY, canvas.getBoundingClientRect(), st.viewport.width, st.viewport.height);
  function flushMove() { clearTimeout(moveT); moveT = 0; if (pendingMove) { const m = pendingMove; pendingMove = null; lastMoveAt = Date.now(); sendInput(m); } }
  let pressed = 0;
  canvas.addEventListener("pointerdown", (e) => {
    if (!st.running) return;
    if (e.button === 1 && (e.ctrlKey || e.metaKey)) return; // let flex_dock handle Ctrl+Middle-click (closes the Browser pane)
    e.preventDefault(); canvas.focus({ preventScroll: true });
    try { canvas.setPointerCapture(e.pointerId); } catch { /* */ }
    flushMove(); pressed = e.buttons || 1;
    sendInput({ kind: "mouse", type: "mousePressed", ...point(e), button: pointerButton(e.button), buttons: pressed, clickCount: Math.max(1, Math.min(3, e.detail || 1)), modifiers: modifiersOf(e) });
  });
  canvas.addEventListener("pointerup", (e) => {
    if (!st.running) return;
    e.preventDefault(); flushMove(); pressed = 0;
    sendInput({ kind: "mouse", type: "mouseReleased", ...point(e), button: pointerButton(e.button), buttons: 0, clickCount: Math.max(1, Math.min(3, e.detail || 1)), modifiers: modifiersOf(e) });
  });
  canvas.addEventListener("pointermove", (e) => {
    if (!st.running) return;
    pendingMove = { kind: "mouse", type: "mouseMoved", ...point(e), button: pressed ? "left" : "none", buttons: pressed, modifiers: modifiersOf(e) };
    const wait = MOVE_THROTTLE_MS - (Date.now() - lastMoveAt);
    if (wait <= 0) flushMove(); else if (!moveT) moveT = setTimeout(flushMove, wait);
  });
  canvas.addEventListener("contextmenu", (e) => e.preventDefault()); // right-click goes to the page, not the app menu
  canvas.addEventListener("wheel", (e) => {
    if (!st.running) return;
    e.preventDefault();
    sendInput({ kind: "wheel", ...point(e), ...wheelDelta(e, st.viewport.height), modifiers: modifiersOf(e) });
  }, { passive: false });
  canvas.addEventListener("keydown", (e) => {
    if (!st.running || e.isComposing) return;
    e.preventDefault(); e.stopPropagation(); // keys belong to the page while the canvas has focus
    sendInput(keyEventPayload(e, "keyDown"));
  });
  canvas.addEventListener("keyup", (e) => { if (!st.running) return; e.preventDefault(); e.stopPropagation(); sendInput(keyEventPayload(e, "keyUp")); });
  canvas.addEventListener("paste", (e) => {
    const text = e.clipboardData?.getData("text/plain") || "";
    if (!st.running || !text) return;
    e.preventDefault();
    for (const ch of [...text.slice(0, 2000)]) sendInput({ kind: "key", type: "char", text: ch === "\n" ? "\r" : ch });
  });

  // ---- native page off / on
  async function closeNative() {
    airspace.stop(); fullscreen = false; attempts.clear(); downloadingIds.clear(); dlTabById.clear();
    for (const t of tabs.tabs) tabs = T.updateTab(tabs, t.id, { loading: false, playingAudio: false, canGoBack: false, canGoForward: false, sleeping: false });
    view.live.clear(); st = frontState(); render(); // the tabs stay, asleep
    await view.close().catch(() => {});
    dropStill(); render();
  }
  async function switchMode(on) {
    if (view.live.size) await closeNative();
    nativeOn = on; try { if (on) localStorage.removeItem(NATIVE_KEY); else localStorage.setItem(NATIVE_KEY, "0"); } catch { /* storage blocked */ }
    if (on) pageTab = null; st = frontState(); render();
    view.setActive(active && on);
    if (on) disconnect(); else if (active) { connect(); syncViewport(); call("/api/browser/status", undefined, { quiet: true }); }
  }

  // ---- toolbar
  async function call(path, body, { quiet = false, apply = null } = {}) {
    try { const s = await api(path, body); if (s && typeof s === "object" && "running" in s && !usesNative() && (!apply || apply())) applyPage(s, { answer: true }); return s; }
    catch (e) { if (!quiet) toast(e.message || "Browser error", { error: true }); return null; }
  }
  async function go(raw, { ctrlEnter = false, focus = true } = {}) {
    const url = String(raw || "").trim(); if (!url) { urlInput.focus(); return; }
    initialDefaultHome = false;
    editingUrl = false; urlInput.blur(); data.hideOmnibox(); closeMoreMenu();
    if (usesNative()) {
      let target;
      try { target = resolveAddressInput(url, { ctrlEnter: Boolean(ctrlEnter), searchEngine: data.settings.searchEngine, customSearchUrl: data.settings.customSearchUrl }); }
      catch (e) { toast(e.message, { error: true }); return; }
      const id = tabs.activeId; attempts.set(id, target); st = { ...st, error: null };
      patchTab(id, { url: target.url, title: "", loading: true, ...(hostOf(target.url) === hostOf(front().url) ? {} : { favicon: "" }) });
      if (await nativeLoad(target.url)) { if (focus && tabs.activeId === id && view.shown) view.nav("focus").catch(() => {}); return; }
    }
    st = { ...st, error: null }; patchTab(tabs.activeId, { loading: true });
    await pictureLoad(url, { ctrlEnter: Boolean(ctrlEnter) });
  }
  async function shot(save) {
    if (!st.running) return null;
    if (usesNative()) {
      let host = "page"; try { host = new URL(st.url).hostname.replace(/^www\./, "") || host; } catch { /* blank page */ }
      try { return { dataUrl: await view.capture(), url: st.url, title: st.title, name: `${host}.png` }; } catch (e) { toast(String(e?.message || e || "Screenshot failed"), { error: true }); return null; }
    }
    try { return await api("/api/browser/screenshot", save ? { save: true } : {}); } catch (e) { toast(e.message || "Screenshot failed", { error: true }); return null; }
  }
  addrBarEl.querySelector(".br-form").addEventListener("submit", (e) => { e.preventDefault(); go(urlInput.value); });
  urlInput.addEventListener("focus", () => { editingUrl = true; urlInput.select(); });
  urlInput.addEventListener("blur", () => { editingUrl = false; setTimeout(() => data.hideOmnibox(), 120); });
  urlInput.addEventListener("input", () => { data.updateOmnibox(urlInput.value); });
  urlInput.addEventListener("keydown", (e) => {
    if (data.handleOmniboxKey(e)) return;
    if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); go(urlInput.value, { ctrlEnter: Boolean(e.ctrlKey) }); return; }
    if (e.key === "Escape") { urlInput.value = st.url || front().url; data.hideOmnibox(); urlInput.blur(); }
  });

  async function runBrAction(k) {
    if (k === "mode") { switchMode(!usesNative()); return; }
    if (k === "resume") { activateTab(tabs.activeId); return; }
    if (k === "home") { go(data.settings.homepage || DEFAULT_HOMEPAGE); return; }
    if (k === "bookmark") { data.openBookmarkPopover(); return; }
    if (k === "toggle-bbar") { await data.toggleBookmarksBar(); renderMoreMenu(); return; }
    if (k === "toggle-page-dock") { await data.togglePageBarDocking(); renderMoreMenu(); return; }
    if (k === "restore-page-bars") {
      if (usesNative() && st.running) view.nav("restore_page_bars").catch((err) => toast(String(err?.message || err), { error: true }));
      toast("Restored hidden page bars", { ms: 1500 });
      return;
    }
    if (k === "history") { data.openDrawer("history"); return; }
    if (k === "downloads") { data.openDrawer("downloads"); return; }
    if (k === "find") { data.openFind(); return; }
    if (k === "settings") { data.openDrawer("settings"); return; }
    if (k === "private") { newPrivateTab(); return; }
    if (k === "unshut-tabs") { setBarLayout({ tabsDockedShut: false }); return; }
    if (k === "unshut-addr") { setBarLayout({ addrDockedShut: false }); return; }
    if (k === "reset-bar") { resetBarLayout(); return; }
    if (k === "toggle-bar-autohide") { setBarLayout({ autoHide: !barLayout.autoHide }); return; }
    if (k === "toggle-top-autohide") { toggleTopBarAutoHide?.(); renderMoreMenu(); return; }
    if (k === "save-page") { saveCurrentPage(); return; }
    if (k === "view-source") { viewCurrentSource(); return; }

    if (usesNative()) {
      const run = (action, extra) => view.nav(action, extra).catch((err) => toast(String(err?.message || err), { error: true }));
      if (k === "back" || k === "forward" || k === "devtools" || k === "pip" || k === "print") { run(k); return; }
      if (k === "reload") { run(st.loading ? "stop" : "reload"); if (st.loading) patchTab(tabs.activeId, { loading: false }); return; }
      if (k.startsWith("zoom-")) {
        const zoom = k === "zoom-reset" ? 1 : nextZoom(front().zoom, k === "zoom-in" ? 1 : -1);
        patchTab(tabs.activeId, { zoom }); run("zoom", { zoom });
        if (!front().private && st.url) data.saveSiteZoom(hostOf(st.url), zoom);
        return;
      }
      if (k === "stop") { await closeNative(); toast("Built-in browser stopped", { ms: 1400 }); return; }
    }
    if (k === "back" || k === "forward") call("/api/browser/nav", { action: k });
    else if (k === "reload") call("/api/browser/nav", { action: st.loading ? "stop" : "reload" });
    else if (k === "print") toast("Open a page in the desktop app to print", { ms: 1800 });
    else if (k === "external") { if (st.url) openExternal?.(st.url); }
    else if (k === "stop") { await call("/api/browser/close", {}); ctx.clearRect(0, 0, canvas.width, canvas.height); toast("Built-in browser stopped", { ms: 1400 }); }
    else if (k === "capture") {
      const s = await shot(false); if (!s?.dataUrl) return;
      if (usesNative() && attachShot) await attachShot(s.dataUrl, s.name); else attach?.({ name: s.name || "browser.png", dataUrl: s.dataUrl });
      toast(`📷 Screenshot of ${s.title || s.url || "the page"} attached to chat`, { ms: 2000 });
    } else if (k === "annotate") {
      const s = await shot(true); if (!s) return;
      annotate?.(s.attachmentUrl || s.dataUrl);
    }
  }

  root.addEventListener("click", async (e) => {
    const chip = e.target.closest("[data-br-go]"); if (chip) { urlInput.value = chip.dataset.brGo; go(chip.dataset.brGo); return; }
    const te = e.target.closest("[data-br-tabs-edge]"); if (te) { setBarLayout({ tabsEdge: te.dataset.brTabsEdge }); return; }
    const ae = e.target.closest("[data-br-addr-edge]"); if (ae) { setBarLayout({ addrEdge: ae.dataset.brAddrEdge }); return; }
    const stk = e.target.closest("[data-br-stack]");
    if (stk) {
      const wantStack = stk.dataset.brStack === "1";
      const curEdge = barLayout.tabsEdge === "bottom" && barLayout.addrEdge === "bottom" ? "bottom" : "top";
      setBarLayout({ tabsEdge: curEdge, addrEdge: curEdge, stacked: wantStack, stackOrder: "tabs-first", splitPct: 50 });
      return;
    }
    const pitem = e.target.closest("[data-br-pitem]");
    if (pitem && morePop._profileItems) {
      const idx = Number(pitem.dataset.brPitem);
      const it = morePop._profileItems[idx];
      closeMoreMenu();
      it?.action?.();
      return;
    }
    const b = e.target.closest("[data-br]"); if (!b || b.disabled || b.type === "submit") return;
    const k = b.dataset.br;
    if (k === "more") { openMoreMenu(); return; }
    if (k === "profile") { openProfileMenu(); return; }
    if (k === "vault-fill") {
      if (originLogins.length === 1) { autofillLoginById(originLogins[0].id); return; }
      openProfileMenu();
      return;
    }
    const fromMore = morePop.contains(b);
    if (fromMore && k !== "toggle-bbar" && k !== "toggle-bar-autohide" && k !== "toggle-top-autohide" && k !== "toggle-page-dock" && k !== "reset-bar" && k !== "unshut-tabs" && k !== "unshut-addr") closeMoreMenu();
    await runBrAction(k);
  });

  function prepareOverlay(reason = "autohide-anim") {
    return usesNative() && active && view.loaded ? view.setObscured(reason, true) : Promise.resolve();
  }
  function releaseOverlay(reason = "autohide-anim") {
    return view ? view.setObscured(reason, false) : Promise.resolve();
  }

  /** A link from outside the browser: in the tab in front, but a pinned or sleeping page is never replaced. */
  function openFromOutside(url, opts) {
    const t = front();
    const untouchedDefault = initialDefaultHome && tabs.tabs.length === 1 && !t.title && !isLive(t.id);
    if (t.url && !untouchedDefault && (t.pinned || !isLive(t.id)) && tabs.tabs.length < T.MAX_TABS) {
      const same = t.url === url;
      if (!same) setTabs(T.addTab(tabs, { afterId: t.id, groupId: t.groupId }), { load: false });
    }
    initialDefaultHome = false;
    return go(url, opts);
  }

  st = frontState();
  applyBarLayout({ persistLayout: false });
  render();
  data.loadAll();
  renderProfileBadge();
  loadGoogleProfile();

  return {
    /** Panel shown / hidden: the live stream only runs while visible. */
    setActive(on) {
      active = Boolean(on);
      syncHome();
      if (active) {
        document.body.dataset.browserVisible = "1";
        lastVaultOrigin = "";
        refreshVaultForCurrentUrl(st.url || front()?.url);
      } else delete document.body.dataset.browserVisible;
      if (!active && fullscreen && usesNative()) { fullscreen = false; view.nav("exit_fullscreen").catch(() => {}); }
      if (!active) { closeMoreMenu(); data.closeAllOverlays(); }
      if (view) view.setActive(active && nativeOn);
      if (usesNative()) { watchAir(); if (active && waiting) openFromOutside(waiting, { focus: false }); waiting = active ? "" : waiting; return; }
      if (active) { connect(); syncViewport(); call("/api/browser/status", undefined, { quiet: true }); }
      else disconnect();
    },
    /** Open a URL (chat link "Open in Built-in Browser", agent browsing). */
    open(url) { urlInput.value = url; return openFromOutside(url); },
    /** An agent opened a page: refresh the toolbar (the stream delivers the frames). */
    noteOpened(info) {
      if (info?.url && usesNative()) { // AI models browse in their own hidden browser; show the page here unless one is open
        if (!view.live.size) { if (active) openFromOutside(info.url, { focus: false }); else waiting = info.url; }
        return;
      }
      if (info?.url) applyPage({ running: true, url: info.url, title: info.title || page.title });
    },
    /** v1.2.34 native page: keep it hidden while `reason` applies (several may; it returns when the last one is gone). */
    setObscured(reason, on) { return view ? view.setObscured(reason, Boolean(on)) : Promise.resolve(); },
    /** Freeze & hide the native page BEFORE an auto-hide sidebar/bar starts sliding out (zero behind-page pop). */
    prepareOverlay,
    releaseOverlay,
    isActive: () => active,
    isNative: () => usesNative(),
    /** Where the page goes, in window px. */
    getBounds: () => stageBounds(),
    /** The dock or the UI scale changed. */
    syncBounds() { positionOverlays(); if (view?.loaded) { airspace.soon(); view.sync(); } },
    /** The pointer left this document into the native page inside `host` (an auto-hidden column stays out for it). */
    holds: (host) => Boolean(view?.shown && pointerGone && host?.contains?.(root)),
    /** Stack coordination when BOTH HMD Top Bar and Browser Bar are auto-hidden on the top edge. */
    syncTopBarStack(open, height = 38) {
      stackedTopBarOpen = Boolean(open);
      stackedTopBarH = Number(height) || 38;
      updateStackedOffset();
      const topReveal = barReveals.get("top")?.reveal;
      if (active && barLayout.autoHide && topReveal) {
        if (stackedTopBarOpen) topReveal.open();
        else if (!edgeEls.top.matches(":hover") && !hasDataOverlayOpen()) topReveal.close();
      }
    },
    isTopBarStackedHovered: () => {
      if (!barLayout.autoHide || !barReveals.has("top")) return false;
      const topEdge = edgeEls.top;
      return Boolean(topEdge.matches(":hover") || hasDataOverlayOpen() || stripDragging || strip.isDragging());
    },
    get nativeState() { return view ? { loaded: view.loaded, shown: view.shown, reasons: [...view.obscureReasons], zoom: front().zoom, live: [...view.live], fullscreen } : null; },
    /** v1.3.0 Wave 6: Dockable Browser bar layout, overflow menu & Auto-Hide API. */
    get barLayout() { return normalizeBarLayout(barLayout); },
    setBarLayout,
    resetBarLayout,
    get barAutoHide() { return Boolean(barLayout.autoHide); },
    setBarAutoHide: (on) => setBarLayout({ autoHide: Boolean(on) }),
    get barAutoHideOpen() { return [...barReveals.values()].some((x) => x.reveal.isOpen); },
    revealBar: (edge) => {
      const target = edge ? barReveals.get(edge) : [...barReveals.values()][0];
      target?.reveal.open();
    },
    closeBarReveal: () => { for (const x of barReveals.values()) x.reveal.close(); },
    openMoreMenu,
    closeMoreMenu,
    get moreMenuOpen() { return moreOpen; },
    liveStageInfo,
    syncOverlayMenu,
    hoverOverlayMenu,
    showOverlayMenu: syncOverlayMenu,
    hideOverlayMenu,
    barMenu,
    /** v2.2.0 Single-Audio-Source Auto-Pause hooks for native Browser tabs. */
    pauseTabMedia: (id) => { if (usesNative() && view.live.has(id)) view.nav("media_pause", { tabId: id }).catch(() => {}); },
    resumeTabMedia: (id) => { if (usesNative() && view.live.has(id)) view.nav("media_resume", { tabId: id }).catch(() => {}); },
    isTabAudioEligible: (id) => { const t = T.tabById(tabs, id); return Boolean(t && !t.muted && !t.sleeping && usesNative() && view.live.has(id)); },
    /** v1.3.0 tabs + Wave 3 menus & helpers. */
    get tabs() { return tabs; }, tabMenu, groupMenu, newTabMenu, bookmarkMenu: (id) => data.bookmarkMenu(id), openTab, newPrivateTab, sleepTab, runShortcut, data,
    get state() { return { ...st }; },
    get streaming() { return Boolean(es); },
  };
}
