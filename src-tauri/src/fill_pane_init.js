(function(){
  // v2.3 Universal Fill-Pane Theater (any site: Twitch, Vimeo, Kick, Rumble, a direct MP4, ...).
  // window.__hmdToggleFillPane() finds the dominant playing (or largest visible) <video> — open shadow roots too — and
  // makes its player box fill 100vw x 100vh of the Browser pane with reversible inline CSS. Pure in-page CSS inside the
  // same WebView2 (GPU-01: no new window, surface or overlay). A second toggle or Esc restores every touched property.
  if (window !== window.top) return;
  if (window.__hmdToggleFillPane) return;
  const ATTR = 'data-hmd-fill-pane';
  const ANC = 'data-hmd-fill-anc';
  const ACTIVE = 'data-hmd-fill-active';
  const STYLE_ID = 'hmd-fill-pane-style';
  let active = false;
  let saved = []; // [el, prop, value, priority]

  const area = (el) => { try { const r = el.getBoundingClientRect(); return Math.max(0, r.width) * Math.max(0, r.height); } catch (e) { return 0; } };
  const parentOf = (el) => el.parentElement || (el.getRootNode && el.getRootNode() !== document && el.getRootNode().host) || null;
  function allVideos() {
    const out = [];
    const seen = new Set();
    const walk = (root) => {
      if (!root || seen.has(root) || !root.querySelectorAll) return;
      seen.add(root);
      for (const v of root.querySelectorAll('video')) out.push(v);
      for (const el of root.querySelectorAll('*')) if (el.shadowRoot) walk(el.shadowRoot);
    };
    walk(document);
    return out;
  }
  function pickVideo() {
    const vids = allVideos().filter((v) => area(v) > 2000);
    const playing = vids.filter((v) => !v.paused && !v.ended && v.readyState > 1);
    let best = null; let bestArea = 0;
    for (const v of (playing.length ? playing : vids)) { const a = area(v); if (a > bestArea) { bestArea = a; best = v; } }
    return best;
  }
  // The player box: the outermost ancestor that is still about the video's own size (keeps the site's controls).
  function playerBox(v) {
    const va = Math.max(1, area(v));
    let best = v; let cur = parentOf(v); let hops = 0;
    while (cur && cur.nodeType === 1 && cur !== document.body && cur !== document.documentElement && hops < 8) {
      const a = area(cur);
      if (a > va * 1.6) break;
      if (a >= va * 0.85) best = cur;
      cur = parentOf(cur); hops++;
    }
    return best;
  }
  function put(el, props) {
    for (const k in props) {
      saved.push([el, k, el.style.getPropertyValue(k), el.style.getPropertyPriority(k)]);
      el.style.setProperty(k, props[k], 'important');
    }
  }
  function restore() {
    for (let i = saved.length - 1; i >= 0; i--) {
      const [el, k, v, p] = saved[i];
      try { if (v) el.style.setProperty(k, v, p); else el.style.removeProperty(k); } catch (e) {}
    }
    saved = [];
    for (const el of document.querySelectorAll('[' + ATTR + '], [' + ANC + ']')) { el.removeAttribute(ATTR); el.removeAttribute(ANC); }
  }
  function off() {
    if (!active) return false;
    active = false;
    restore();
    document.documentElement.removeAttribute(ACTIVE);
    const s = document.getElementById(STYLE_ID); if (s) s.remove();
    try { window.dispatchEvent(new Event('resize')); } catch (e) {}
    return false;
  }
  function on() {
    const v = pickVideo();
    if (!v) return false;
    const box = playerBox(v);
    // Ancestors with transform / filter / contain would trap position: fixed inside them; neutralize them reversibly.
    for (let a = parentOf(box); a && a.nodeType === 1 && a !== document.documentElement; a = parentOf(a)) {
      a.setAttribute(ANC, '1');
      put(a, { transform: 'none', filter: 'none', 'backdrop-filter': 'none', perspective: 'none', contain: 'none', 'will-change': 'auto', 'z-index': 'auto' });
    }
    box.setAttribute(ATTR, '1');
    put(box, { position: 'fixed', top: '0', left: '0', right: 'auto', bottom: 'auto', width: '100vw', height: '100vh', 'max-width': 'none', 'max-height': 'none', 'min-width': '0', 'min-height': '0', margin: '0', padding: '0', 'z-index': '2147483646', background: '#000', transform: 'none' });
    if (box !== v) put(v, { width: '100%', height: '100%', 'max-width': 'none', 'max-height': 'none', 'object-fit': 'contain', transform: 'none' });
    else put(v, { 'object-fit': 'contain' });
    const s = document.createElement('style'); s.id = STYLE_ID;
    s.textContent = 'html[' + ACTIVE + '], html[' + ACTIVE + '] body { overflow: hidden !important; scrollbar-width: none !important; } html[' + ACTIVE + ']::-webkit-scrollbar, html[' + ACTIVE + '] body::-webkit-scrollbar { display: none !important; }';
    (document.head || document.documentElement).appendChild(s);
    document.documentElement.setAttribute(ACTIVE, '1');
    active = true;
    try { window.dispatchEvent(new Event('resize')); } catch (e) {}
    return true;
  }
  window.__hmdToggleFillPane = function (force) {
    const want = typeof force === 'boolean' ? force : !active;
    if (!want) return off();
    if (active) off();
    return on();
  };
  window.addEventListener('keydown', (e) => {
    if (active && e.key === 'Escape' && !e.ctrlKey && !e.altKey && !e.metaKey) { e.preventDefault(); e.stopPropagation(); off(); }
  }, true);
  window.addEventListener('pagehide', off);
  window.addEventListener('yt-navigate-start', off);
})();
