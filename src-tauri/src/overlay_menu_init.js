(function(){
  if (window !== window.top) return;
  if (window.__hmdOverlayMenu) return;

  // Capture pristine DOM & WebView2 primitives before any webpage script runs.
  const webview = window.chrome && window.chrome.webview;
  const rawPost = webview && typeof webview.postMessage === 'function' ? webview.postMessage.bind(webview) : null;
  const attachShadow = Element.prototype.attachShadow;
  const createElement = Document.prototype.createElement;
  const addWinListener = window.addEventListener.bind(window);
  const remWinListener = window.removeEventListener.bind(window);

  let activeNonce = '';
  let hostEl = null;
  let shadow = null;
  let sbStyleEl = null;
  let rendered = []; // [{ el, items }]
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
      hostEl = createElement.call(document, 'div');
      hostEl.setAttribute('data-hmd-overlay-menu', '1');
      hostEl.style.cssText = 'position:fixed!important;inset:0!important;z-index:2147483647!important;pointer-events:none!important;margin:0!important;padding:0!important;border:0!important;background:none!important;';
      shadow = attachShadow.call(hostEl, { mode: 'closed' });
      const style = createElement.call(document, 'style');
      style.textContent = CSS;
      const layer = createElement.call(document, 'div');
      layer.className = 'hmd-ctx-layer';
      shadow.appendChild(style);
      shadow.appendChild(layer);
      (document.documentElement || document.body).appendChild(hostEl);
    }
    const layer = shadow.querySelector('.hmd-ctx-layer');
    const z = Number(pageZoom) > 0.2 && Number(pageZoom) <= 5 ? Number(pageZoom) : 1;
    layer.style.zoom = z === 1 ? '' : String(1 / z);
    const t = theme || {};
    const setVar = (k, v) => { if (typeof v === 'string' && v.trim()) layer.style.setProperty(k, v.trim()); else layer.style.removeProperty(k); };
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
    const path = typeof ev.composedPath === 'function' ? ev.composedPath() : [];
    return path.some((n) => n === hostEl || (n && n.classList && n.classList.contains('hmd-ctx-menu')));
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
      ev.preventDefault(); ev.stopPropagation();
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
    while (rendered.length) {
      const r = rendered.pop();
      try { r.el.remove(); } catch {}
    }
  }

  function clearScrollbarBridge() {
    if (sbStyleEl) {
      try { sbStyleEl.remove(); } catch {}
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
    sbStyleEl = createElement.call(document, 'style');
    sbStyleEl.setAttribute('data-hmd-sb-bridge', '1');
    sbStyleEl.textContent =
      'html { ' + rules.join(' ') + ' }\n' +
      'html::-webkit-scrollbar, body::-webkit-scrollbar { display: none !important; width: 0 !important; height: 0 !important; }';
    (document.head || docEl).appendChild(sbStyleEl);
  }

  function hide(notifyHost) {
    const nonce = activeNonce;
    activeNonce = '';
    clearMenus();
    clearScrollbarBridge();
    unbindListeners();
    if (hostEl && hostEl.isConnected) { try { hostEl.remove(); } catch {} }
    hostEl = null; shadow = null;
    if (notifyHost && nonce) post('hmd_menu_close:' + nonce);
  }

  function applyFocus(levelIdx, activeIdx, subOpenIdx) {
    const rec = rendered[levelIdx];
    if (!rec) return;
    rec.el.querySelectorAll('.hmd-ctx-item').forEach((b) => {
      const i = Number(b.dataset.i);
      b.classList.toggle('focus', i === activeIdx);
      if (typeof subOpenIdx === 'number') b.classList.toggle('sub-open', i === subOpenIdx);
    });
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

    payload.levels.forEach((lvl, levelIdx) => {
      const menu = createElement.call(document, 'div');
      menu.className = 'hmd-ctx-menu';
      menu.setAttribute('role', 'menu');
      menu.dataset.level = String(levelIdx);
      // Place at the EXACT screen-aligned offset from #browserStage (negative x/y allowed — never shifted!)
      const px = (v) => (Math.round((Number(v) || 0) * 100) / 100) + 'px';
      menu.style.left = px(lvl.x);
      menu.style.top = px(lvl.y);
      if (Number(lvl.width) > 0) menu.style.width = px(lvl.width);
      if (Number(lvl.height) > 0) menu.style.height = px(lvl.height);
      menu.addEventListener('contextmenu', (e) => { e.preventDefault(); e.stopPropagation(); });

      const items = Array.isArray(lvl.items) ? lvl.items : [];
      items.forEach((it, i) => {
        if (it.separator) {
          const sep = createElement.call(document, 'div');
          sep.className = 'hmd-ctx-sep';
          sep.setAttribute('role', 'separator');
          menu.appendChild(sep);
          return;
        }
        const btn = createElement.call(document, 'button');
        btn.type = 'button';
        btn.dataset.i = String(i);
        btn.className = [
          'hmd-ctx-item',
          it.danger ? 'danger' : '',
          it.disabled ? 'disabled' : '',
          it.hasSub ? 'has-sub' : '',
          it.checked ? 'checked' : '',
          it.strong ? 'strong' : '',
          lvl.active === i ? 'focus' : '',
          lvl.subOpen === i ? 'sub-open' : '',
        ].filter(Boolean).join(' ');

        const ico = createElement.call(document, 'span');
        ico.className = 'hmd-ctx-ico';
        ico.textContent = it.checked ? '✓' : (it.icon || '');
        if (it.color && /^#[0-9a-f]{6}$/i.test(it.color) && !it.checked) {
          ico.style.color = it.color;
        }
        const lbl = createElement.call(document, 'span');
        lbl.className = 'hmd-ctx-lbl';
        lbl.textContent = it.label || '';
        btn.appendChild(ico);
        btn.appendChild(lbl);

        if (it.hint) {
          const h = createElement.call(document, 'span');
          h.className = 'hmd-ctx-hint';
          h.textContent = it.hint;
          btn.appendChild(h);
        }
        if (it.hasSub) {
          const s = createElement.call(document, 'span');
          s.className = 'hmd-ctx-sub';
          s.textContent = '›';
          btn.appendChild(s);
        }

        btn.addEventListener('pointerenter', () => {
          if (!activeNonce) return;
          applyFocus(levelIdx, i);
          post('hmd_menu_hover:' + activeNonce + ':' + levelIdx + ':' + i);
        });
        btn.addEventListener('pointerdown', (e) => { e.stopPropagation(); });
        btn.addEventListener('click', (e) => {
          e.preventDefault(); e.stopPropagation();
          if (it.disabled || !activeNonce) return;
          const nonceNow = activeNonce;
          if (!it.hasSub) hide(false);
          post('hmd_menu_pick:' + nonceNow + ':' + levelIdx + ':' + i);
        });
        menu.appendChild(btn);
      });

      layer.appendChild(menu);
      if (Number(lvl.scrollTop) > 0) menu.scrollTop = Number(lvl.scrollTop);
      rendered.push({ el: menu, items });
    });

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
