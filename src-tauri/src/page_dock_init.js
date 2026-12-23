(function () {
  if (window !== window.top) return;
  if (window.__hmdPageDock) return;

  const STORAGE_KEY = "__hmd_page_dock_v1";
  const STYLE_ID = "hmd-page-dock-css";
  const EDGES = ["top", "left", "right"];
  const FORBIDDEN_TAGS = new Set([
    "HTML", "BODY", "MAIN", "ARTICLE", "VIDEO", "CANVAS",
    "IFRAME", "SCRIPT", "STYLE", "NOSCRIPT", "SVG", "DIALOG", "LINK", "META",
  ]);
  const TOP_SELECTOR = 'header, [role="banner"], nav, [id*="header" i], [id*="navbar" i], [id*="topbar" i], [class*="header" i], [class*="navbar" i], [class*="topbar" i]';
  const SIDE_SELECTOR = 'aside, nav, [role="navigation"], [role="complementary"], [id*="sidebar" i], [id*="sidenav" i], [id*="rail" i], [class*="sidebar" i], [class*="sidenav" i], [class*="left-rail" i], [class*="right-rail" i]';

  let enabled = window.__hmdPageDockEnabled !== false;
  let hostEl = null;
  let shadowRoot = null;
  let wrapEl = null;
  let observer = null;
  let observerMode = ""; // "youtube" = a few elements' own attributes, "page" = the document's structure
  let watched = new WeakSet();
  let scanTimer = 0;
  // v2.6.1 (BRW-12): a scan reads layout, so it must stay rare. A new page gets a few settle scans; after that only a change
  // that can move a bar asks for one, and scans that find nothing new wait longer and longer.
  const SETTLE_MS = [300, 1200, 3000, 6000];
  const SCAN_MIN_MS = 300;
  const SCAN_MAX_MS = 5000;
  const YT_TARGETS = "ytd-app, ytd-watch-flexy, ytd-watch-grid, tp-yt-app-drawer, ytd-mini-guide-renderer, #guide";
  const YT_ATTRS = ["opened", "persistent", "theater", "fullscreen", "hidden", "mini-guide-visible", "guide-persistent-and-visible"];
  const QUIET_SELECTOR = 'video, audio, [role="feed"], [role="log"], [id*="comment" i], [class*="comment" i], [id*="feed" i], [class*="feed" i]';
  const MAX_CHECKED = 200;
  let settleTimers = [];
  let scanGap = SCAN_MIN_MS;
  let lastScanAt = 0;
  let lastHref = location.href;
  let rafId = 0;
  let dragging = null; // { edge, fromPull, startPos, fullSize, curCut, moved }

  const ui = {
    top: { grip: null, pull: null },
    left: { grip: null, pull: null },
    right: { grip: null, pull: null },
  };

  const state = {
    top: { el: null, docked: false, fullSize: 0, savedStyle: null, hasSavedStyle: false, offsets: [] },
    left: { el: null, docked: false, fullSize: 0, savedStyle: null, hasSavedStyle: false, offsets: [] },
    right: { el: null, docked: false, fullSize: 0, savedStyle: null, hasSavedStyle: false, offsets: [] },
  };
  const suppressedPulls = { top: false, left: false, right: false };
  let lastPostedSig = "";

  function postDockState(changedEdge, docked) {
    const edges = {
      top: Boolean(state.top.docked),
      left: Boolean(state.left.docked),
      right: Boolean(state.right.docked),
    };
    const sig = `${edges.top ? 1 : 0}${edges.left ? 1 : 0}${edges.right ? 1 : 0}|${changedEdge || ""}|${docked === undefined ? "" : docked ? 1 : 0}`;
    if (!changedEdge && sig === lastPostedSig) return;
    lastPostedSig = sig;
    try {
      if (window.chrome && window.chrome.webview && typeof window.chrome.webview.postMessage === "function") {
        const payload = { edges };
        if (changedEdge) {
          payload.changedEdge = changedEdge;
          payload.docked = Boolean(docked);
        }
        window.chrome.webview.postMessage("hmd_page_dock:" + JSON.stringify(payload));
      }
    } catch { /* host channel unavailable in standalone tests */ }
  }

  function readPersisted() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return { top: false, left: false, right: false };
      const parsed = JSON.parse(raw);
      return {
        top: Boolean(parsed && parsed.top),
        left: Boolean(parsed && parsed.left),
        right: Boolean(parsed && parsed.right),
      };
    } catch {
      return { top: false, left: false, right: false };
    }
  }

  function writePersisted() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({
        top: Boolean(persisted.top),
        left: Boolean(persisted.left),
        right: Boolean(persisted.right),
      }));
    } catch { /* sandboxed or opaque origin */ }
  }

  let persisted = readPersisted();

  function isYouTube() {
    try {
      if (/(^|\.)youtube\.com$/i.test(location.hostname)) return true;
    } catch { /* ignore */ }
    return Boolean(document.querySelector("ytd-app, ytd-masthead, ytd-watch-flexy, ytd-watch-grid"));
  }

  function ensurePageStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const parent = document.head || document.documentElement;
    if (!parent) return;
    const s = document.createElement("style");
    s.id = STYLE_ID;
    s.textContent = [
      '[data-hmd-dock-hidden="top"]{visibility:hidden!important;pointer-events:none!important;height:0!important;min-height:0!important;max-height:0!important;padding-top:0!important;padding-bottom:0!important;border-top-width:0!important;border-bottom-width:0!important;margin-top:0!important;margin-bottom:0!important;overflow:hidden!important;transform:translateY(-100%)!important;}',
      '[data-hmd-dock-hidden="left"]{visibility:hidden!important;pointer-events:none!important;width:0!important;min-width:0!important;max-width:0!important;flex:0 0 0px!important;padding-left:0!important;padding-right:0!important;border-left-width:0!important;border-right-width:0!important;margin-left:0!important;margin-right:0!important;overflow:hidden!important;transform:translateX(-100%)!important;}',
      '[data-hmd-dock-hidden="right"]{visibility:hidden!important;pointer-events:none!important;width:0!important;min-width:0!important;max-width:0!important;flex:0 0 0px!important;padding-left:0!important;padding-right:0!important;border-left-width:0!important;border-right-width:0!important;margin-left:0!important;margin-right:0!important;overflow:hidden!important;transform:translateX(100%)!important;}',
      'html[data-hmd-yt-dock-top="1"],html[data-hmd-yt-dock-top="1"] ytd-app,html[data-hmd-yt-dock-top="1"] ytd-watch-flexy,html[data-hmd-yt-dock-top="1"] ytd-watch-grid{--ytd-masthead-height:0px!important;--ytd-toolbar-height:0px!important;}',
      'html[data-hmd-yt-dock-top="1"] #masthead-container,html[data-hmd-yt-dock-top="1"] ytd-masthead{transform:translateY(-100%)!important;height:0!important;min-height:0!important;max-height:0!important;overflow:hidden!important;pointer-events:none!important;}',
      'html[data-hmd-yt-dock-top="1"] ytd-page-manager,html[data-hmd-yt-dock-top="1"] #page-manager{margin-top:0px!important;}',
      'html[data-hmd-yt-dock-left="1"],html[data-hmd-yt-dock-left="1"] ytd-app{--ytd-mini-guide-width:0px!important;--app-drawer-width:0px!important;}',
      'html[data-hmd-yt-dock-left="1"] ytd-page-manager,html[data-hmd-yt-dock-left="1"] #page-manager{margin-left:0px!important;}',
      'html[data-hmd-yt-dock-right="1"] #secondary{display:none!important;width:0!important;min-width:0!important;max-width:0!important;overflow:hidden!important;}',
    ].join("\n");
    parent.appendChild(s);
  }

  function removePageStyle() {
    const s = document.getElementById(STYLE_ID);
    if (s) s.remove();
  }

  function mountShadowHost() {
    if (hostEl && hostEl.isConnected) return;
    if (!document.documentElement) return;
    ensurePageStyle();
    hostEl = document.createElement("div");
    hostEl.setAttribute("data-hmd-page-dock", "1");
    hostEl.style.cssText = "position:fixed!important;top:0!important;left:0!important;width:0!important;height:0!important;overflow:visible!important;pointer-events:none!important;z-index:2147483646!important;display:block!important;";
    shadowRoot = hostEl.attachShadow({ mode: "closed" });

    const css = document.createElement("style");
    css.textContent = `
      :host{position:fixed!important;top:0!important;left:0!important;width:0!important;height:0!important;overflow:visible!important;pointer-events:none!important;z-index:2147483646!important;}
      @media print{:host,.hmd-wrap{display:none!important;}}
      .hmd-wrap{position:fixed;top:0;left:0;width:0;height:0;overflow:visible;pointer-events:none;}
      .hmd-wrap[hidden]{display:none!important;}
      .hmd-grip{position:fixed;pointer-events:auto;user-select:none;-webkit-user-select:none;touch-action:none;box-sizing:border-box;z-index:2147483646;}
      .hmd-grip[hidden]{display:none!important;}
      .hmd-grip-top{height:8px;cursor:row-resize;}
      .hmd-grip-left,.hmd-grip-right{width:8px;cursor:col-resize;}
      .hmd-line{position:absolute;background:rgba(245,185,66,0.22);border-radius:1px;transition:background 120ms ease,box-shadow 120ms ease;}
      .hmd-grip-top .hmd-line{left:0;right:0;top:3px;height:2px;}
      .hmd-grip-left .hmd-line,.hmd-grip-right .hmd-line{top:0;bottom:0;left:3px;width:2px;}
      .hmd-grip:hover .hmd-line,.hmd-grip.dragging .hmd-line{background:#f5b942;box-shadow:0 0 8px rgba(245,185,66,0.75);}
      .hmd-pull{position:fixed;pointer-events:auto;user-select:none;-webkit-user-select:none;touch-action:none;box-sizing:border-box;margin:0;padding:0;display:flex;align-items:center;justify-content:center;background:rgba(24,25,32,0.86);color:rgba(255,255,255,0.92);border:1px solid rgba(245,185,66,0.44);backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);opacity:0.9;z-index:2147483646;transition:opacity 140ms ease,background 140ms ease,border-color 140ms ease,color 140ms ease,box-shadow 140ms ease,width 140ms ease,height 140ms ease;}
      .hmd-pull[hidden]{display:none!important;}
      .hmd-pull-top{top:0;left:50%;transform:translateX(-50%);width:56px;height:12px;border-top:none;border-radius:0 0 7px 7px;cursor:pointer;}
      .hmd-pull-left{left:0;top:50%;transform:translateY(-50%);width:12px;height:56px;border-left:none;border-radius:0 7px 7px 0;cursor:pointer;}
      .hmd-pull-right{right:0;top:50%;transform:translateY(-50%);width:12px;height:56px;border-right:none;border-radius:7px 0 0 7px;cursor:pointer;}
      .hmd-pill-bar{display:flex;align-items:center;justify-content:center;pointer-events:none;line-height:0;}
      .hmd-pill-bar svg{display:block;}
      .hmd-pull:hover,.hmd-pull.dragging{opacity:1;background:#f5b942;color:#111;border-color:#f5b942;box-shadow:0 2px 10px rgba(245,185,66,0.5);}
      .hmd-pull-top:hover,.hmd-pull-top.dragging{height:14px;}
      .hmd-pull-left:hover,.hmd-pull-left.dragging,.hmd-pull-right:hover,.hmd-pull-right.dragging{width:14px;}
    `;
    shadowRoot.appendChild(css);

    wrapEl = document.createElement("div");
    wrapEl.className = "hmd-wrap";
    shadowRoot.appendChild(wrapEl);

    const gripTips = {
      top: "Drag up or double-click to dock page top bar",
      left: "Drag left or double-click to dock left sidebar",
      right: "Drag right or double-click to dock right sidebar",
    };
    const pullTips = {
      top: "Click or drag to restore page top bar",
      left: "Click or drag to restore left sidebar",
      right: "Click or drag to restore right sidebar",
    };

    for (const edge of EDGES) {
      const grip = document.createElement("div");
      grip.className = `hmd-grip hmd-grip-${edge}`;
      grip.setAttribute("role", "separator");
      grip.setAttribute("aria-label", gripTips[edge]);
      grip.title = gripTips[edge];
      grip.hidden = true;
      const line = document.createElement("div");
      line.className = "hmd-line";
      grip.appendChild(line);
      grip.addEventListener("pointerdown", (e) => onGripPointerDown(edge, e));
      grip.addEventListener("dblclick", (e) => {
        e.preventDefault();
        e.stopPropagation();
        dockEdge(edge, true, true);
      });

      const pull = document.createElement("button");
      pull.type = "button";
      pull.className = `hmd-pull hmd-pull-${edge}`;
      pull.setAttribute("aria-label", pullTips[edge]);
      pull.title = pullTips[edge];
      pull.hidden = true;
      const pill = document.createElement("span");
      pill.className = "hmd-pill-bar";
      const chevSvg = edge === "top"
        ? '<svg viewBox="0 0 14 7" width="14" height="7" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><polyline points="2.2,1.6 7,5.4 11.8,1.6"/></svg>'
        : edge === "left"
          ? '<svg viewBox="0 0 7 14" width="7" height="14" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><polyline points="1.6,2.2 5.4,7 1.6,11.8"/></svg>'
          : '<svg viewBox="0 0 7 14" width="7" height="14" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><polyline points="5.4,2.2 1.6,7 5.4,11.8"/></svg>';
      pill.innerHTML = chevSvg;
      pull.appendChild(pill);
      pull.addEventListener("pointerdown", (e) => onPullPointerDown(edge, e));

      wrapEl.appendChild(grip);
      wrapEl.appendChild(pull);
      ui[edge].grip = grip;
      ui[edge].pull = pull;
    }

    document.documentElement.appendChild(hostEl);
  }

  function unmountShadowHost() {
    if (hostEl && hostEl.isConnected) hostEl.remove();
    hostEl = null;
    shadowRoot = null;
    wrapEl = null;
    for (const edge of EDGES) {
      ui[edge].grip = null;
      ui[edge].pull = null;
    }
  }

  // ---- Style snapshot & layout offset helpers
  function snapshotInline(edge) {
    const slot = state[edge];
    if (!slot.el || slot.hasSavedStyle) return;
    slot.savedStyle = slot.el.getAttribute("style");
    slot.hasSavedStyle = true;
  }

  function restoreInline(edge) {
    const slot = state[edge];
    if (!slot.el || !slot.hasSavedStyle) return;
    if (slot.savedStyle === null) slot.el.removeAttribute("style");
    else slot.el.setAttribute("style", slot.savedStyle);
    slot.savedStyle = null;
    slot.hasSavedStyle = false;
  }

  function restoreOffsets(edge) {
    const slot = state[edge];
    for (const item of slot.offsets) {
      try {
        if (!item.el || !item.el.isConnected) continue;
        if (item.prevVal) item.el.style.setProperty(item.prop, item.prevVal, item.prevPri);
        else item.el.style.removeProperty(item.prop);
      } catch { /* ignore */ }
    }
    slot.offsets = [];
  }

  function clearFixedOffsetsFor(edge, el, fullSize) {
    restoreOffsets(edge);
    if (!el || fullSize <= 0 || isYouTube()) return;
    let pos = "";
    try { pos = getComputedStyle(el).position; } catch { return; }
    if (pos !== "fixed") return;

    const props = edge === "top" ? ["padding-top", "margin-top"]
      : edge === "left" ? ["padding-left", "margin-left"]
      : ["padding-right", "margin-right"];
    const targets = [];
    if (document.body) targets.push(document.body);
    const mainEl = document.querySelector("main, [role='main'], #main, .main, #content, .content");
    if (mainEl && mainEl !== el && !el.contains(mainEl)) targets.push(mainEl);
    const parent = el.parentElement;
    if (parent && parent !== document.documentElement) {
      for (const ch of parent.children) {
        if (ch !== el && !ch.hasAttribute("data-hmd-page-dock") && !targets.includes(ch)) targets.push(ch);
      }
    }

    for (const target of targets) {
      let cs;
      try { cs = getComputedStyle(target); } catch { continue; }
      for (const prop of props) {
        const px = parseFloat(cs.getPropertyValue(prop)) || 0;
        if (px >= fullSize - 16 && px <= fullSize + 24 && px >= 24) {
          const prevVal = target.style.getPropertyValue(prop);
          const prevPri = target.style.getPropertyPriority(prop);
          target.style.setProperty(prop, "0px", "important");
          state[edge].offsets.push({ el: target, prop, prevVal, prevPri });
        }
      }
    }
  }

  function setYouTubeDockFlag(edge, on) {
    const attr = `data-hmd-yt-dock-${edge}`;
    if (on) document.documentElement.setAttribute(attr, "1");
    else document.documentElement.removeAttribute(attr);
  }

  function setYouTubeLiveVars(edge, remainingPx) {
    if (!isYouTube()) return;
    const root = document.documentElement;
    const app = document.querySelector("ytd-app");
    const pm = document.querySelector("ytd-page-manager, #page-manager");
    if (edge === "top") {
      if (remainingPx === null) {
        root.style.removeProperty("--ytd-masthead-height");
        if (app) app.style.removeProperty("--ytd-masthead-height");
        if (pm) pm.style.removeProperty("margin-top");
      } else {
        const v = `${Math.max(0, Math.round(remainingPx))}px`;
        root.style.setProperty("--ytd-masthead-height", v, "important");
        if (app) app.style.setProperty("--ytd-masthead-height", v, "important");
        if (pm) pm.style.setProperty("margin-top", v, "important");
      }
    } else if (edge === "left") {
      if (remainingPx === null) {
        root.style.removeProperty("--ytd-mini-guide-width");
        if (app) app.style.removeProperty("--ytd-mini-guide-width");
        if (pm) pm.style.removeProperty("margin-left");
      } else {
        const v = `${Math.max(0, Math.round(remainingPx))}px`;
        root.style.setProperty("--ytd-mini-guide-width", v, "important");
        if (app) app.style.setProperty("--ytd-mini-guide-width", v, "important");
        if (pm) pm.style.setProperty("margin-left", v, "important");
      }
    }
  }

  function dockEdge(edge, shut, persistChange) {
    const slot = state[edge];
    if (!slot.el || !slot.el.isConnected) {
      slot.docked = false;
      setYouTubeDockFlag(edge, false);
      setYouTubeLiveVars(edge, null);
      restoreOffsets(edge);
      if (persistChange) { persisted[edge] = false; writePersisted(); }
      positionAll();
      return;
    }

    ensurePageStyle();
    setYouTubeLiveVars(edge, null);

    if (shut) {
      if (!slot.docked) {
        const r = slot.el.getBoundingClientRect();
        const measured = edge === "top" ? r.height : r.width;
        if (measured >= 24) slot.fullSize = Math.round(measured);
      }
      restoreInline(edge);
      slot.docked = true;
      slot.el.setAttribute("data-hmd-dock-hidden", edge);
      if (isYouTube()) setYouTubeDockFlag(edge, true);
      else clearFixedOffsetsFor(edge, slot.el, slot.fullSize);
    } else {
      slot.docked = false;
      slot.el.removeAttribute("data-hmd-dock-hidden");
      setYouTubeDockFlag(edge, false);
      restoreInline(edge);
      restoreOffsets(edge);
    }

    if (persistChange) {
      persisted[edge] = Boolean(shut);
      writePersisted();
    }
    positionAll();
    postDockState(edge, Boolean(shut));
  }

  function applyDragPreview(edge, cutPx, fullSize) {
    const slot = state[edge];
    if (!slot.el || !slot.el.isConnected) return;
    const cut = Math.max(0, Math.min(fullSize, cutPx));
    slot.el.removeAttribute("data-hmd-dock-hidden");
    setYouTubeDockFlag(edge, false);
    restoreOffsets(edge);
    snapshotInline(edge);
    slot.el.style.setProperty("transition", "none", "important");
    slot.el.style.setProperty("visibility", "visible", "important");
    if (edge === "top") {
      slot.el.style.setProperty("transform", `translateY(${-Math.round(cut)}px)`, "important");
      setYouTubeLiveVars("top", fullSize - cut);
    } else if (edge === "left") {
      slot.el.style.setProperty("transform", `translateX(${-Math.round(cut)}px)`, "important");
      setYouTubeLiveVars("left", fullSize - cut);
    } else {
      slot.el.style.setProperty("transform", `translateX(${Math.round(cut)}px)`, "important");
    }

    // Move open grip live to track the sliding edge
    const grip = ui[edge].grip;
    const pull = ui[edge].pull;
    if (pull) pull.hidden = true;
    if (grip) {
      grip.hidden = false;
      grip.classList.add("dragging");
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      if (edge === "top") {
        const y = Math.max(0, Math.round(fullSize - cut) - 4);
        grip.style.left = "0px";
        grip.style.top = `${y}px`;
        grip.style.width = `${vw}px`;
        grip.style.height = "8px";
      } else if (edge === "left") {
        const x = Math.max(0, Math.round(fullSize - cut) - 4);
        grip.style.left = `${x}px`;
        grip.style.top = "0px";
        grip.style.width = "8px";
        grip.style.height = `${vh}px`;
      } else {
        const x = Math.min(vw - 8, Math.max(0, Math.round(vw - fullSize + cut) - 4));
        grip.style.left = `${x}px`;
        grip.style.top = "0px";
        grip.style.width = "8px";
        grip.style.height = `${vh}px`;
      }
    }
  }

  // ---- Pointer drag interactions (Grip & Pull-Tab)
  function onGripPointerDown(edge, e) {
    if (e.button !== 0 || !enabled) return;
    const slot = state[edge];
    if (!slot.el || !slot.el.isConnected || slot.docked) return;
    e.stopPropagation();

    const r = slot.el.getBoundingClientRect();
    const fullSize = Math.max(28, Math.round(edge === "top" ? r.height : r.width));
    slot.fullSize = fullSize;
    const startPos = edge === "top" ? e.clientY : e.clientX;
    dragging = { edge, fromPull: false, startPos, fullSize, curCut: 0, moved: false };

    const onMove = (ev) => {
      if (!dragging) return;
      const cur = edge === "top" ? ev.clientY : ev.clientX;
      const inwardToDock = edge === "right" ? (cur - dragging.startPos) : (dragging.startPos - cur);
      if (!dragging.moved && Math.abs(inwardToDock) < 4) return;
      ev.preventDefault();
      dragging.moved = true;
      dragging.curCut = Math.max(0, Math.min(dragging.fullSize, inwardToDock));
      applyDragPreview(edge, dragging.curCut, dragging.fullSize);
    };
    const onEnd = () => {
      window.removeEventListener("pointermove", onMove, true);
      window.removeEventListener("pointerup", onEnd, true);
      window.removeEventListener("pointercancel", onEnd, true);
      window.removeEventListener("blur", onEnd);
      const d = dragging;
      dragging = null;
      if (ui[edge].grip) ui[edge].grip.classList.remove("dragging");
      if (!d || !d.moved) return;
      const shouldDock = d.curCut >= d.fullSize / 2;
      dockEdge(edge, shouldDock, true);
    };

    window.addEventListener("pointermove", onMove, true);
    window.addEventListener("pointerup", onEnd, true);
    window.addEventListener("pointercancel", onEnd, true);
    window.addEventListener("blur", onEnd);
  }

  function onPullPointerDown(edge, e) {
    if (e.button !== 0 || !enabled) return;
    const slot = state[edge];
    if (!slot.el || !slot.el.isConnected || !slot.docked) return;
    e.stopPropagation();

    const fullSize = Math.max(36, slot.fullSize || (edge === "top" ? 56 : 240));
    const startPos = edge === "top" ? e.clientY : e.clientX;
    dragging = { edge, fromPull: true, startPos, fullSize, curCut: fullSize, moved: false };
    if (ui[edge].pull) ui[edge].pull.classList.add("dragging");

    const onMove = (ev) => {
      if (!dragging) return;
      const cur = edge === "top" ? ev.clientY : ev.clientX;
      const pullInward = edge === "right" ? (dragging.startPos - cur) : (cur - dragging.startPos);
      if (!dragging.moved && Math.abs(pullInward) < 4) return;
      ev.preventDefault();
      dragging.moved = true;
      dragging.curCut = Math.max(0, Math.min(dragging.fullSize, dragging.fullSize - pullInward));
      applyDragPreview(edge, dragging.curCut, dragging.fullSize);
    };
    const onEnd = () => {
      window.removeEventListener("pointermove", onMove, true);
      window.removeEventListener("pointerup", onEnd, true);
      window.removeEventListener("pointercancel", onEnd, true);
      window.removeEventListener("blur", onEnd);
      const d = dragging;
      dragging = null;
      if (ui[edge].grip) ui[edge].grip.classList.remove("dragging");
      if (ui[edge].pull) ui[edge].pull.classList.remove("dragging");
      if (!d) return;
      if (!d.moved) {
        // Simple click on pull-tab restores immediately
        dockEdge(edge, false, true);
        return;
      }
      // Pulled inward past 50% => stay open; otherwise snap back shut
      const stayOpen = d.curCut <= d.fullSize / 2;
      dockEdge(edge, !stayOpen, true);
    };

    window.addEventListener("pointermove", onMove, true);
    window.addEventListener("pointerup", onEnd, true);
    window.addEventListener("pointercancel", onEnd, true);
    window.addEventListener("blur", onEnd);
  }

  // ---- Smart detection of webpage bars (YouTube fast-path + universal generic)
  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    let cs;
    try { cs = getComputedStyle(el); } catch { return false; }
    if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity || "1") <= 0.05) return false;
    return true;
  }

  function isForbidden(el) {
    if (!el || el.nodeType !== 1) return true;
    if (FORBIDDEN_TAGS.has(el.tagName)) return true;
    if (el.hasAttribute("data-hmd-page-dock")) return true;
    const role = (el.getAttribute("role") || "").toLowerCase();
    if (role === "dialog" || role === "alertdialog" || el.getAttribute("aria-modal") === "true") return true;
    try {
      if (el.querySelector("video, main")) return true;
    } catch { return true; }
    return false;
  }

  function isSameOrDocked(edge, el) {
    return Boolean(el && el.isConnected && state[edge].el === el && state[edge].docked);
  }

  function pickOutermost(scoredList) {
    if (!scoredList.length) return null;
    scoredList.sort((a, b) => b.score - a.score);
    const topScore = scoredList[0].score;
    // Among top-scoring candidates, if an outer qualifying container wraps an inner one, prefer the outer container.
    let best = scoredList[0].el;
    for (const item of scoredList) {
      if (item.el !== best && item.el.contains(best) && item.score >= topScore - 30) {
        best = item.el;
      }
    }
    return best;
  }

  function detectYouTube() {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const out = { top: null, left: null, right: null };

    // Top: #masthead-container or ytd-masthead
    const mast = document.querySelector("#masthead-container") || document.querySelector("ytd-masthead");
    if (mast) {
      if (isSameOrDocked("top", mast)) {
        out.top = mast;
      } else if (isVisible(mast)) {
        const r = mast.getBoundingClientRect();
        if (r.height >= 28 && r.height <= 140 && r.width >= vw * 0.5) out.top = mast;
      }
    }

    // Left: persistent open guide drawer OR mini-guide (never a modal overlay drawer!)
    const persistentGuide = document.querySelector("tp-yt-app-drawer#guide[persistent][opened], #guide[persistent][opened]");
    const miniGuide = document.querySelector("ytd-mini-guide-renderer");
    const leftCand = persistentGuide || miniGuide;
    if (leftCand) {
      if (isSameOrDocked("left", leftCand)) {
        out.left = leftCand;
      } else if (isVisible(leftCand)) {
        const r = leftCand.getBoundingClientRect();
        if (r.width >= 40 && r.width <= 360 && r.height >= vh * 0.35 && r.left <= 24) out.left = leftCand;
      }
    }

    // Right: #secondary recommendations column on watch pages when NOT in theater/fullscreen
    const inTheaterOrFs = Boolean(document.querySelector(
      "ytd-watch-flexy[theater], ytd-watch-flexy[fullscreen], ytd-watch-grid[theater], ytd-watch-grid[fullscreen]"
    ));
    if (!inTheaterOrFs) {
      const sec = document.querySelector("#secondary") || document.querySelector("#secondary-inner");
      if (sec) {
        if (isSameOrDocked("right", sec)) {
          out.right = sec;
        } else if (isVisible(sec)) {
          const r = sec.getBoundingClientRect();
          if (r.width >= 180 && r.width < vw * 0.48 && r.right >= vw - 40 && r.height >= 160) out.right = sec;
        }
      }
    }

    return out;
  }

  function detectGeneric() {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const out = { top: null, left: null, right: null };
    if (vw < 200 || vh < 200) return out;

    // 1. Top bar
    if (state.top.docked && state.top.el && state.top.el.isConnected) {
      out.top = state.top.el;
    } else {
      const topSet = new Set();
      try {
        for (const el of document.querySelectorAll(TOP_SELECTOR)) topSet.add(el);
      } catch { /* ignore */ }
      if (document.body) {
        for (const ch of document.body.children) topSet.add(ch);
        for (const rootSel of ["#app", "#root", "#__next"]) {
          const rEl = document.querySelector(rootSel);
          if (rEl) for (const ch of rEl.children) topSet.add(ch);
        }
      }
      const topScored = [];
      for (const el of topSet) {
        if (isForbidden(el) || !isVisible(el)) continue;
        const r = el.getBoundingClientRect();
        if (r.top < -4 || r.top > 16 || r.bottom > 160) continue;
        if (r.width < vw * 0.65) continue;
        if (r.height < 28 || r.height > 145) continue;
        let cs;
        try { cs = getComputedStyle(el); } catch { continue; }
        let score = 0;
        if (cs.position === "fixed" || cs.position === "sticky") score += 40;
        if (el.tagName === "HEADER" || el.getAttribute("role") === "banner") score += 35;
        if (el.tagName === "NAV") score += 15;
        score += Math.max(0, 16 - Math.abs(r.top));
        topScored.push({ el, score });
      }
      out.top = pickOutermost(topScored);
    }

    // Collect sidebar candidates
    const sideSet = new Set();
    try {
      for (const el of document.querySelectorAll(SIDE_SELECTOR)) sideSet.add(el);
    } catch { /* ignore */ }
    if (document.body) {
      for (const ch of document.body.children) sideSet.add(ch);
      for (const rootSel of ["#app", "#root", "#__next"]) {
        const rEl = document.querySelector(rootSel);
        if (rEl) for (const ch of rEl.children) sideSet.add(ch);
      }
    }

    const overlapsTop = (el) => Boolean(out.top && (el === out.top || el.contains(out.top) || out.top.contains(el)));

    // 2. Left sidebar
    if (state.left.docked && state.left.el && state.left.el.isConnected) {
      out.left = state.left.el;
    } else {
      const leftScored = [];
      for (const el of sideSet) {
        if (overlapsTop(el) || isForbidden(el) || !isVisible(el)) continue;
        const r = el.getBoundingClientRect();
        if (r.left < -4 || r.left > 24) continue;
        if (r.width < 48 || r.width > 420 || r.width >= vw * 0.42) continue;
        if (r.height < vh * 0.45) continue;
        let cs;
        try { cs = getComputedStyle(el); } catch { continue; }
        if (cs.position === "fixed" && r.width >= vw * 0.9 && r.height >= vh * 0.8) continue;
        let score = 0;
        if (el.tagName === "ASIDE") score += 35;
        if (el.tagName === "NAV" || el.getAttribute("role") === "navigation" || el.getAttribute("role") === "complementary") score += 30;
        if (cs.position === "fixed" || cs.position === "sticky") score += 20;
        score += Math.max(0, 24 - Math.abs(r.left));
        leftScored.push({ el, score });
      }
      out.left = pickOutermost(leftScored);
    }

    // 3. Right sidebar
    const overlapsLeft = (el) => Boolean(out.left && (el === out.left || el.contains(out.left) || out.left.contains(el)));
    if (state.right.docked && state.right.el && state.right.el.isConnected) {
      out.right = state.right.el;
    } else {
      const rightScored = [];
      for (const el of sideSet) {
        if (overlapsTop(el) || overlapsLeft(el) || isForbidden(el) || !isVisible(el)) continue;
        const r = el.getBoundingClientRect();
        if (r.right < vw - 24 || r.right > vw + 4) continue;
        if (r.width < 140 || r.width > 460 || r.width >= vw * 0.42) continue;
        if (r.height < vh * 0.45) continue;
        let cs;
        try { cs = getComputedStyle(el); } catch { continue; }
        if (cs.position === "fixed" && r.width >= vw * 0.9 && r.height >= vh * 0.8) continue;
        let score = 0;
        if (el.tagName === "ASIDE") score += 35;
        if (el.getAttribute("role") === "complementary") score += 30;
        if (cs.position === "fixed" || cs.position === "sticky") score += 20;
        score += Math.max(0, 24 - Math.abs(vw - r.right));
        rightScored.push({ el, score });
      }
      out.right = pickOutermost(rightScored);
    }

    return out;
  }

  function releaseEdge(edge) {
    const slot = state[edge];
    if (slot.el && slot.el.isConnected) {
      slot.el.removeAttribute("data-hmd-dock-hidden");
      restoreInline(edge);
    }
    restoreOffsets(edge);
    setYouTubeDockFlag(edge, false);
    setYouTubeLiveVars(edge, null);
    slot.el = null;
    slot.docked = false;
    slot.fullSize = 0;
    slot.savedStyle = null;
    slot.hasSavedStyle = false;
  }

  function positionAll() {
    if (!wrapEl) return;
    const hideAll = !enabled || Boolean(document.fullscreenElement || document.webkitFullscreenElement);
    wrapEl.hidden = hideAll;
    if (hideAll) return;

    const vw = window.innerWidth;
    const vh = window.innerHeight;

    for (const edge of EDGES) {
      if (dragging && dragging.edge === edge && dragging.moved) continue;
      const slot = state[edge];
      const grip = ui[edge].grip;
      const pull = ui[edge].pull;
      if (!grip || !pull) continue;

      if (!slot.el || !slot.el.isConnected) {
        grip.hidden = true;
        pull.hidden = true;
        continue;
      }

      if (slot.docked) {
        grip.hidden = true;
        pull.hidden = Boolean(suppressedPulls[edge]);
        continue;
      }

      pull.hidden = true;
      const r = slot.el.getBoundingClientRect();
      if (r.width < 12 || r.height < 12 || r.bottom <= 0 || r.top >= vh || r.right <= 0 || r.left >= vw) {
        grip.hidden = true;
        continue;
      }

      grip.hidden = false;
      if (edge === "top") {
        const y = Math.max(0, Math.min(vh - 8, Math.round(r.bottom) - 4));
        const x = Math.max(0, Math.round(r.left));
        const w = Math.max(40, Math.min(vw - x, Math.round(r.width)));
        grip.style.left = `${x}px`;
        grip.style.top = `${y}px`;
        grip.style.width = `${w}px`;
        grip.style.height = "8px";
      } else if (edge === "left") {
        const x = Math.max(0, Math.min(vw - 8, Math.round(r.right) - 4));
        const y = Math.max(0, Math.round(r.top));
        const h = Math.max(40, Math.min(vh - y, Math.round(r.height)));
        grip.style.left = `${x}px`;
        grip.style.top = `${y}px`;
        grip.style.width = "8px";
        grip.style.height = `${h}px`;
      } else {
        const x = Math.max(0, Math.min(vw - 8, Math.round(r.left) - 4));
        const y = Math.max(0, Math.round(r.top));
        const h = Math.max(40, Math.min(vh - y, Math.round(r.height)));
        grip.style.left = `${x}px`;
        grip.style.top = `${y}px`;
        grip.style.width = "8px";
        grip.style.height = `${h}px`;
      }
    }
  }

  function scan() {
    if (!enabled || !document.documentElement) return;
    if (dragging) return;
    if (document.fullscreenElement || document.webkitFullscreenElement) return; // no bar shows; looked at again on the way out
    lastScanAt = performance.now();
    let changed = false;
    mountShadowHost();
    const detected = isYouTube() ? detectYouTube() : detectGeneric();

    for (const edge of EDGES) {
      const nextEl = detected[edge];
      const slot = state[edge];
      if (slot.el !== nextEl) changed = true;
      if (slot.el && slot.el !== nextEl) {
        releaseEdge(edge);
      }
      if (nextEl) {
        const isNew = slot.el !== nextEl;
        slot.el = nextEl;
        if (!slot.docked) {
          const r = nextEl.getBoundingClientRect();
          const sz = Math.round(edge === "top" ? r.height : r.width);
          if (sz >= 24) slot.fullSize = sz;
        }
        if (isNew && persisted[edge] && !slot.docked) {
          dockEdge(edge, true, false);
        }
      }
    }
    if (changed) scanGap = SCAN_MIN_MS;
    positionAll();
    postDockState(null, undefined);
    startObserver(); // elements that appeared since the last look are watched too
  }

  /** A new page (or a new view inside it): look now and then until it has settled, whatever else happens on it. */
  function settle() {
    for (const t of settleTimers) clearTimeout(t);
    scanGap = SCAN_MIN_MS;
    settleTimers = enabled ? SETTLE_MS.map((ms) => setTimeout(scan, ms)) : [];
  }

  function scheduleScan() {
    if (!enabled) return;
    clearTimeout(scanTimer);
    scanTimer = setTimeout(() => { scanTimer = 0; scan(); }, 300);
  }

  function scheduleReposition() {
    if (!enabled || rafId) return;
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      positionAll();
    });
  }

  const lostBar = () => EDGES.some((edge) => state[edge].el && !state[edge].el.isConnected);

  /** Can this mutation have added, removed or changed a bar? Players, comments and feeds cannot. */
  function movesBars(m) {
    const t = m.target;
    if (!t || t.nodeType !== 1 || t === hostEl) return false;
    if (t === document.documentElement || t === document.body) {
      if (m.type === "attributes") return true;
      return [...m.addedNodes, ...m.removedNodes].some((n) => n.nodeType === 1 && n !== hostEl && n.id !== STYLE_ID && !FORBIDDEN_TAGS.has(n.tagName));
    }
    if (m.type === "attributes") return EDGES.some((edge) => state[edge].el === t) || t.matches(TOP_SELECTOR) || t.matches(SIDE_SELECTOR);
    const quiet = t.closest(QUIET_SELECTOR);
    // the body itself, or the app's root element right under it, may carry such a name without being a feed
    return !quiet || quiet === document.documentElement || quiet === document.body || (quiet !== t && quiet.parentElement === document.body);
  }

  function onMutations(mutations) {
    if (!enabled || dragging) return;
    if (location.href !== lastHref) { lastHref = location.href; settle(); return; }
    if (lostBar()) { scanGap = SCAN_MIN_MS; if (!scanTimer) scheduleScan(); return; }
    if (scanTimer) return;
    if (observerMode === "youtube") { scheduleScan(); return; }
    // one look per element and kind of change; a flood bigger than MAX_CHECKED just counts as a change
    const seen = { childList: new Set(), attributes: new Set() }; let moved = false;
    for (const m of mutations) {
      const kind = seen[m.type];
      if (kind && m.target !== document.body && m.target !== document.documentElement) { if (kind.has(m.target)) continue; kind.add(m.target); }
      if (kind?.size > MAX_CHECKED || movesBars(m)) { moved = true; break; }
    }
    if (!moved) return;
    const wait = Math.max(SCAN_MIN_MS, scanGap - (performance.now() - lastScanAt));
    scanTimer = setTimeout(() => { scanTimer = 0; scanGap = Math.min(SCAN_MAX_MS, scanGap * 2); scan(); }, wait);
  }

  /** YouTube says itself when a page changed (yt-* events): only the few elements that own a bar are watched, never a
   *  subtree. Other sites: structure and bar attributes, never "style" (players and scrollers write it all the time). */
  function startObserver() {
    if (!document.documentElement) return;
    const mode = isYouTube() ? "youtube" : "page";
    if (!observer || mode !== observerMode) {
      observer?.disconnect();
      observer = new MutationObserver(onMutations); observerMode = mode; watched = new WeakSet();
      if (mode === "page") {
        observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "hidden", "open"] });
      }
    }
    if (mode !== "youtube") return;
    for (const el of document.querySelectorAll(YT_TARGETS)) {
      if (watched.has(el)) continue;
      watched.add(el);
      observer.observe(el, { attributes: true, attributeFilter: YT_ATTRS });
    }
  }

  function stopObserver() {
    if (observer) { observer.disconnect(); observer = null; }
    for (const t of settleTimers) clearTimeout(t);
    settleTimers = [];
    clearTimeout(scanTimer);
    scanTimer = 0;
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
  }

  function restoreAll() {
    persisted = { top: false, left: false, right: false };
    writePersisted();
    for (const edge of EDGES) {
      if (state[edge].el && state[edge].docked) dockEdge(edge, false, false);
      else {
        setYouTubeDockFlag(edge, false);
        setYouTubeLiveVars(edge, null);
        restoreOffsets(edge);
      }
    }
    positionAll();
    postDockState(null, undefined);
  }

  function restoreEdge(edge) {
    if (!EDGES.includes(edge)) return;
    persisted[edge] = false;
    writePersisted();
    if (state[edge].el && state[edge].docked) dockEdge(edge, false, true);
    else {
      state[edge].docked = false;
      setYouTubeDockFlag(edge, false);
      setYouTubeLiveVars(edge, null);
      restoreOffsets(edge);
      positionAll();
      postDockState(edge, false);
    }
  }

  function setSuppressedPulls(map) {
    if (!map || typeof map !== "object") return;
    for (const edge of EDGES) {
      if (edge in map) suppressedPulls[edge] = Boolean(map[edge]);
    }
    positionAll();
  }

  function setEnabled(on) {
    const next = Boolean(on);
    if (next === enabled) return;
    enabled = next;
    if (!enabled) {
      dragging = null;
      stopObserver();
      for (const edge of EDGES) releaseEdge(edge);
      unmountShadowHost();
      removePageStyle();
    } else {
      persisted = readPersisted();
      ensurePageStyle();
      mountShadowHost();
      startObserver();
      scan();
      settle();
    }
  }

  function boot() {
    if (!enabled) return;
    ensurePageStyle();
    mountShadowHost();
    startObserver();
    scan();
    settle();
  }

  window.addEventListener("resize", () => { if (enabled) { scheduleReposition(); scheduleScan(); } }, { passive: true });
  window.addEventListener("scroll", scheduleReposition, { capture: true, passive: true });
  window.addEventListener("popstate", scheduleScan);
  window.addEventListener("hashchange", scheduleScan);
  window.addEventListener("yt-navigate-finish", () => { if (enabled) { scan(); settle(); } });
  window.addEventListener("yt-page-data-updated", () => { if (enabled) settle(); });
  for (const type of ["fullscreenchange", "webkitfullscreenchange"]) document.addEventListener(type, () => { positionAll(); scheduleScan(); });

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
    window.addEventListener("load", () => { if (enabled) { scan(); settle(); } }, { once: true });
  } else {
    boot();
  }

  window.__hmdPageDock = {
    setEnabled,
    restoreAll,
    restoreEdge,
    setSuppressedPulls,
    rescan: scan,
    getState() {
      return {
        enabled,
        isYouTube: isYouTube(),
        bars: {
          top: { detected: Boolean(state.top.el && state.top.el.isConnected), docked: Boolean(state.top.docked), fullSize: state.top.fullSize },
          left: { detected: Boolean(state.left.el && state.left.el.isConnected), docked: Boolean(state.left.docked), fullSize: state.left.fullSize },
          right: { detected: Boolean(state.right.el && state.right.el.isConnected), docked: Boolean(state.right.docked), fullSize: state.right.fullSize },
        },
      };
    },
  };
})();
