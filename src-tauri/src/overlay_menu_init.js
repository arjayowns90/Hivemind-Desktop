(function(){
  if (window !== window.top) return;
  if (window.__hmdOverlayMenu) return;

  // Capture pristine DOM & WebView2 primitives before any webpage script runs. v2.5.1: every call that touches a node of
  // the closed shadow tree (or an event inside it) goes through these, so a page that patches a DOM prototype never
  // gets hold of a menu node. `uncurry` binds Function.prototype.call once, so patching .call / .apply does not help.
  const uncurry = Function.prototype.bind.bind(Function.prototype.call);
  const accessor = (proto, name) => Object.getOwnPropertyDescriptor(proto, name);
  const webview = window.chrome && window.chrome.webview;
  const rawPost = webview && typeof webview.postMessage === 'function' ? webview.postMessage.bind(webview) : null;
  const attachShadow = uncurry(Element.prototype.attachShadow);
  const createElement = uncurry(Document.prototype.createElement);
  const appendChild = uncurry(Node.prototype.appendChild);
  const addListener = uncurry(EventTarget.prototype.addEventListener);
  const removeEl = uncurry(Element.prototype.remove);
  const setAttr = uncurry(Element.prototype.setAttribute);
  const setText = uncurry(accessor(Node.prototype, 'textContent').set);
  const setScrollTop = uncurry(accessor(Element.prototype, 'scrollTop').set);
  const styleOf = uncurry(accessor(HTMLElement.prototype, 'style').get);
  const setProp = uncurry(CSSStyleDeclaration.prototype.setProperty);
  const removeProp = uncurry(CSSStyleDeclaration.prototype.removeProperty);
  const classesOf = uncurry(accessor(Element.prototype, 'classList').get);
  const toggleClass = uncurry(DOMTokenList.prototype.toggle);
  const preventDefault = uncurry(Event.prototype.preventDefault);
  const stopPropagation = uncurry(Event.prototype.stopPropagation);
  const composedPath = uncurry(Event.prototype.composedPath);
  const swallow = (ev) => { preventDefault(ev); stopPropagation(ev); };
  const addWinListener = window.addEventListener.bind(window);
  const remWinListener = window.removeEventListener.bind(window);

  let activeNonce = '';
  let hostEl = null;
  let layerEl = null;
  let sbStyleEl = null;
  let rendered = []; // [{ el, btns }] (btns[i] = the button of item i; separators have none)
  let listenersOn = false;

  const post = (m) => { try { if (rawPost) rawPost(m); } catch {} };

  // Matches web/styles.css .ctx-menu metrics & typography 1:1 so split-seam alignment is pixel-exact.
  const CSS = `
    :host { all: initial; }
    .hmd-ctx-layer {
      position: fixed; inset: 0; z-index: 2147483647; pointer-events: none;
      font-family: var(--hm-font, "Segoe UI Variable Text", "Segoe UI", system-ui, -apple-system, sans-serif);
    }
    .hmd-ctx-menu {
      position: fixed; pointer-events: auto; box-sizing: border-box;
      overflow-y: auto; overflow-x: hidden; padding: 4px;
      background: var(--hm-bg, #26282c); border: 1px solid var(--hm-border, #3c4043);
      border-radius: 9px; box-shadow: 0 14px 38px rgba(0,0,0,.5), 0 0 0 1px rgba(0,0,0,.18);
      color: var(--hm-text, #bdc1c6); font-size: 12.5px; line-height: 1.45;
      user-select: none; -webkit-user-select: none;
    }
    .hmd-ctx-item {
      display: flex; align-items: center; gap: 8px; width: 100%; height: 28px;
      padding: 0 9px 0 7px; border: 0; border-radius: 6px; background: transparent;
      color: var(--hm-text, #d4dae4); font: inherit; text-align: left;
      cursor: default; outline: 0; white-space: nowrap; box-sizing: border-box;
    }
    .hmd-ctx-item:hover, .hmd-ctx-item.focus, .hmd-ctx-item.sub-open {
      background: var(--hm-hover, #282d38); color: var(--hm-text-hover, #f4f6fa);
    }
    .hmd-ctx-item.disabled { opacity: .42; }
    .hmd-ctx-item.disabled:hover, .hmd-ctx-item.disabled.focus {
      background: transparent; color: var(--hm-text, #d4dae4);
    }
    .hmd-ctx-item.danger { color: #f87171; }
    .hmd-ctx-item.danger:hover, .hmd-ctx-item.danger.focus {
      background: rgba(239,68,68,.12); color: #fca5a5;
    }
    .hmd-ctx-item.strong { font-weight: 600; color: var(--hm-text-hover, #f4f6fa); }
    .hmd-ctx-ico {
      flex: none; width: 16px; display: inline-flex; align-items: center; justify-content: center;
      font-size: 12px; color: var(--hm-muted, #8a93a2);
    }
    .hmd-ctx-item.checked .hmd-ctx-ico, .hmd-ctx-item.strong .hmd-ctx-ico { color: var(--hm-accent, #f5b942); }
    .hmd-ctx-item.danger .hmd-ctx-ico { color: inherit; }
    .hmd-ctx-dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; }
    .hmd-ctx-lbl { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
    .hmd-ctx-hint {
      flex: none; margin-left: 14px; font-size: 11px; color: var(--hm-muted, #9aa0a6);
      font-family: var(--hm-mono, ui-monospace, "Cascadia Mono", Consolas, monospace);
    }
    .hmd-ctx-sub { flex: none; margin-left: 10px; color: var(--hm-muted, #8a93a2); font-size: 14px; line-height: 1; }
    .hmd-ctx-sep { height: 1px; margin: 4px 6px; background: var(--hm-sep, #2a2f3a); }
  `;

  function ensureLayer(theme, pageZoom) {
    if (!hostEl || !hostEl.isConnected) {
      hostEl = createElement(document, 'div');
      setAttr(hostEl, 'data-hmd-overlay-menu', '1');
      setAttr(hostEl, 'style', 'position:fixed!important;inset:0!important;z-index:2147483647!important;pointer-events:none!important;margin:0!important;padding:0!important;border:0!important;background:none!important;');
      const shadow = attachShadow(hostEl, { mode: 'closed' });
      const style = createElement(document, 'style');
      setText(style, CSS);
      layerEl = createElement(document, 'div');
      setAttr(layerEl, 'class', 'hmd-ctx-layer');
      appendChild(shadow, style);
      appendChild(shadow, layerEl);
      appendChild(document.documentElement || document.body, hostEl);
    }
    const layer = layerEl;
    const layerStyle = styleOf(layer);
    const z = Number(pageZoom) > 0.2 && Number(pageZoom) <= 5 ? Number(pageZoom) : 1;
    if (z === 1) removeProp(layerStyle, 'zoom'); else setProp(layerStyle, 'zoom', String(1 / z));
    const t = theme || {};
    const setVar = (k, v) => { if (typeof v === 'string' && v.trim()) setProp(layerStyle, k, v.trim()); else removeProp(layerStyle, k); };
    setVar('--hm-bg', t.bg);
    setVar('--hm-hover', t.hoverBg);
    setVar('--hm-border', t.border);
    setVar('--hm-sep', t.sep);
    setVar('--hm-text', t.text);
    setVar('--hm-text-hover', t.textHover);
    setVar('--hm-muted', t.muted);
    setVar('--hm-accent', t.accent);
    setVar('--hm-font', t.font);
    setVar('--hm-mono', t.mono);
    return layer;
  }

  function inOurMenus(ev) {
    const path = composedPath(ev); // seen from the window a closed shadow tree is retargeted to its host
    for (let i = 0; i < path.length; i++) if (path[i] === hostEl) return true;
    return false;
  }

  function onOutsidePointer(ev) {
    if (!activeNonce) return;
    if (!inOurMenus(ev)) hide(true);
  }

  function onOutsideWheel(ev) {
    if (!activeNonce) return;
    if (!inOurMenus(ev)) hide(true);
  }

  function onKeyDown(ev) {
    if (!activeNonce) return;
    if (ev.key === 'Escape') {
      swallow(ev);
      hide(true);
    }
  }

  function onWinResize() { if (activeNonce) hide(true); }

  function bindListeners() {
    if (listenersOn) return;
    listenersOn = true;
    addWinListener('pointerdown', onOutsidePointer, true);
    addWinListener('wheel', onOutsideWheel, true);
    addWinListener('keydown', onKeyDown, true);
    addWinListener('resize', onWinResize);
  }

  function unbindListeners() {
    if (!listenersOn) return;
    listenersOn = false;
    remWinListener('pointerdown', onOutsidePointer, true);
    remWinListener('wheel', onOutsideWheel, true);
    remWinListener('keydown', onKeyDown, true);
    remWinListener('resize', onWinResize);
  }

  function clearMenus() {
    const old = rendered;
    rendered = [];
    for (let i = 0; i < old.length; i++) { try { removeEl(old[i].el); } catch {} }
  }

  function clearScrollbarBridge() {
    if (sbStyleEl) {
      try { removeEl(sbStyleEl); } catch {}
      sbStyleEl = null;
    }
  }

  // Classic Windows Chromium scrollbars sit outside documentElement.clientWidth/Height, clipping fixed overlays on the
  // rightmost/bottommost ~15px strip of the Browser pane. When a mirrored menu crosses that edge, temporarily hide the
  // root scrollbar while adding matching box-sizing padding so page content & scroll position stay 100% locked (0px shift).
  function updateScrollbarBridge(levels, pageZoom) {
    if (sbStyleEl && sbStyleEl.isConnected) return;
    const docEl = document.documentElement;
    if (!docEl) return;
    const z = Number(pageZoom) > 0.2 && Number(pageZoom) <= 5 ? Number(pageZoom) : 1;
    const sbW = Math.max(0, Math.round((window.innerWidth - docEl.clientWidth) * 100) / 100);
    const sbH = Math.max(0, Math.round((window.innerHeight - docEl.clientHeight) * 100) / 100);
    if (sbW <= 0 && sbH <= 0) return;
    const cs = window.getComputedStyle(docEl);
    const isRtl = cs.direction === 'rtl';
    const cwHost = docEl.clientWidth * z;
    const chHost = docEl.clientHeight * z;
    const hitsRight = sbW > 0 && !isRtl && levels.some((l) => (Number(l.x) || 0) + (Number(l.width) || 0) > cwHost - 1);
    const hitsLeft = sbW > 0 && isRtl && levels.some((l) => (Number(l.x) || 0) < sbW * z + 1);
    const hitsBottom = sbH > 0 && levels.some((l) => (Number(l.y) || 0) + (Number(l.height) || 0) > chHost - 1);
    if (!hitsRight && !hitsLeft && !hitsBottom) return;
    const rules = ['scrollbar-width: none !important;', 'box-sizing: border-box !important;'];
    if (hitsRight) {
      const pr = (parseFloat(cs.paddingRight) || 0) + sbW;
      rules.push('padding-right: ' + pr + 'px !important;');
    } else if (hitsLeft) {
      const pl = (parseFloat(cs.paddingLeft) || 0) + sbW;
      rules.push('padding-left: ' + pl + 'px !important;');
    }
    if (hitsBottom) {
      const pb = (parseFloat(cs.paddingBottom) || 0) + sbH;
      rules.push('padding-bottom: ' + pb + 'px !important;');
    }
    sbStyleEl = createElement(document, 'style');
    setAttr(sbStyleEl, 'data-hmd-sb-bridge', '1');
    setText(sbStyleEl,
      'html { ' + rules.join(' ') + ' }\n' +
      'html::-webkit-scrollbar, body::-webkit-scrollbar { display: none !important; width: 0 !important; height: 0 !important; }');
    appendChild(document.head || docEl, sbStyleEl);
  }

  function hide(notifyHost) {
    const nonce = activeNonce;
    activeNonce = '';
    clearMenus();
    clearScrollbarBridge();
    unbindListeners();
    if (hostEl && hostEl.isConnected) { try { removeEl(hostEl); } catch {} }
    hostEl = null; layerEl = null;
    if (notifyHost && nonce) post('hmd_menu_close:' + nonce);
  }

  function applyFocus(levelIdx, activeIdx, subOpenIdx) {
    const rec = rendered[levelIdx];
    if (!rec) return;
    for (let i = 0; i < rec.btns.length; i++) {
      if (!rec.btns[i]) continue;
      const cls = classesOf(rec.btns[i]);
      toggleClass(cls, 'focus', i === activeIdx);
      if (typeof subOpenIdx === 'number') toggleClass(cls, 'sub-open', i === subOpenIdx);
    }
  }

  function span(cls, text) {
    const el = createElement(document, 'span');
    setAttr(el, 'class', cls);
    setText(el, text);
    return el;
  }

  function renderLevel(lvl, levelIdx) {
    const menu = createElement(document, 'div');
    setAttr(menu, 'class', 'hmd-ctx-menu');
    setAttr(menu, 'role', 'menu');
    setAttr(menu, 'data-level', String(levelIdx));
    // Place at the EXACT screen-aligned offset from #browserStage (negative x/y allowed — never shifted!)
    const px = (v) => (Math.round((Number(v) || 0) * 100) / 100) + 'px';
    const menuStyle = styleOf(menu);
    setProp(menuStyle, 'left', px(lvl.x));
    setProp(menuStyle, 'top', px(lvl.y));
    if (Number(lvl.width) > 0) setProp(menuStyle, 'width', px(lvl.width));
    if (Number(lvl.height) > 0) setProp(menuStyle, 'height', px(lvl.height));
    addListener(menu, 'contextmenu', swallow);

    const items = Array.isArray(lvl.items) ? lvl.items : [];
    const btns = [];
    for (let i = 0; i < items.length; i++) {
      btns[i] = items[i].separator ? null : renderItem(items[i], i, lvl, levelIdx);
      if (btns[i]) { appendChild(menu, btns[i]); continue; }
      const sep = createElement(document, 'div');
      setAttr(sep, 'class', 'hmd-ctx-sep');
      setAttr(sep, 'role', 'separator');
      appendChild(menu, sep);
    }
    return { el: menu, btns };
  }

  function renderItem(it, i, lvl, levelIdx) {
    const btn = createElement(document, 'button');
    setAttr(btn, 'type', 'button');
    setAttr(btn, 'data-i', String(i));
    setAttr(btn, 'class', 'hmd-ctx-item'
      + (it.danger ? ' danger' : '')
      + (it.disabled ? ' disabled' : '')
      + (it.hasSub ? ' has-sub' : '')
      + (it.checked ? ' checked' : '')
      + (it.strong ? ' strong' : '')
      + (lvl.active === i ? ' focus' : '')
      + (lvl.subOpen === i ? ' sub-open' : ''));

    const ico = span('hmd-ctx-ico', it.checked ? '✓' : (it.icon || ''));
    if (it.color && /^#[0-9a-f]{6}$/i.test(it.color) && !it.checked) setProp(styleOf(ico), 'color', it.color);
    appendChild(btn, ico);
    appendChild(btn, span('hmd-ctx-lbl', it.label || ''));
    if (it.hint) appendChild(btn, span('hmd-ctx-hint', it.hint));
    if (it.hasSub) appendChild(btn, span('hmd-ctx-sub', '›'));

    addListener(btn, 'pointerenter', (e) => {
      if (e.isTrusted !== true || !activeNonce) return;
      applyFocus(levelIdx, i);
      post('hmd_menu_hover:' + activeNonce + ':' + levelIdx + ':' + i);
    });
    addListener(btn, 'pointerdown', (e) => { stopPropagation(e); });
    addListener(btn, 'click', (e) => {
      swallow(e);
      if (e.isTrusted !== true) return; // only a real user click picks an item, never el.click() / dispatchEvent()
      if (it.disabled || !activeNonce) return;
      const nonceNow = activeNonce;
      if (!it.hasSub) hide(false);
      post('hmd_menu_pick:' + nonceNow + ':' + levelIdx + ':' + i);
    });
    return btn;
  }

  function sync(payload, nonce) {
    if (!payload || !Array.isArray(payload.levels) || !payload.levels.length || typeof nonce !== 'string' || !nonce) {
      hide(false);
      return;
    }
    activeNonce = nonce;
    updateScrollbarBridge(payload.levels, payload.zoom);
    const layer = ensureLayer(payload.theme, payload.zoom);
    clearMenus();

    for (let l = 0; l < payload.levels.length; l++) {
      const rec = renderLevel(payload.levels[l], l);
      appendChild(layer, rec.el);
      if (Number(payload.levels[l].scrollTop) > 0) setScrollTop(rec.el, Number(payload.levels[l].scrollTop));
      rendered[l] = rec;
    }

    bindListeners();
  }

  Object.defineProperty(window, '__hmdOverlayMenu', {
    value: Object.freeze({
      sync,
      focus(levelIdx, activeIdx, subOpenIdx) {
        if (!activeNonce) return;
        applyFocus(Number(levelIdx), Number(activeIdx), typeof subOpenIdx === 'number' ? subOpenIdx : undefined);
      },
      hide() { hide(false); },
    }),
    configurable: false,
    writable: false,
  });
})();
