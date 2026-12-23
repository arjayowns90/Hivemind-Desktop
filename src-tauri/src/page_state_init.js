// v1.3.12 page memory: remembers the video second and the scroll offset of this tab's page so reopening the app (or a
// discarded tab) brings the user back to the exact spot. Top-level document only. Zero DOM nodes, zero styles, zero
// OS surfaces: it only reads media/scroll state and posts small JSON messages that Rust validates (`hmd_page_state:` /
// `hmd_page_hello:`). Restoring is condition-based (media + layout events, bounded deadline) and yields to the user.
(function () {
  if (window !== window.top || window.__hmdPageState) return;
  const post = (m) => { try { window.chrome && window.chrome.webview && window.chrome.webview.postMessage(m); } catch {} };
  const PLAY_EVERY_MS = 2500; // a playing video reports at most this often
  const SCROLL_IDLE_MS = 400; // scroll reports once the page settles
  const RESTORE_WAIT_MS = 20000; // the longest a restore waits for its media / layout to exist
  const GUARD_MS = 12000; // after our seek, a late site seek (stale ?t=, server resume point) is undone for this long
  const USER_SEEK_MS = 1500; // a seek this soon after real input is the user's own
  const MAX_REAPPLY = 3;
  const CHECK_EVERY_MS = 250; // v2.6.1 (BRW-12): DOM changes and page growth share this budget while a restore waits
  const MIN_T = 2;
  const doc = Math.random().toString(36).slice(2, 12) + Date.now().toString(36);
  const now = () => Date.now();
  let userAt = 0; // last trusted pointer / key / wheel / touch input
  let navs = 0; // in-page (SPA) navigations seen since this document started
  let mediaHold = false; // a media restore is pending: never report the not-yet-restored second
  let scrollHold = false; // a scroll restore is pending: never report the not-yet-restored offset

  const isYt = () => /(^|\.)youtube(-nocookie)?\.com$/i.test(location.hostname);
  const urlYtId = () => {
    try {
      if (!isYt()) return '';
      if (location.pathname === '/watch') return new URLSearchParams(location.search).get('v') || '';
      const m = /^\/(?:shorts|live|embed|v)\/([^/?#]+)/.exec(location.pathname);
      return m ? m[1] : '';
    } catch { return ''; }
  };
  const ytPlayer = () => { try { return isYt() ? document.getElementById('movie_player') : null; } catch { return null; } };
  const ytAd = () => { const p = ytPlayer(); return Boolean(p && p.classList && p.classList.contains('ad-showing')); };
  const ytId = () => {
    try { const d = ytPlayer()?.getVideoData?.(); return d && typeof d.video_id === 'string' ? d.video_id : ''; } catch { return ''; }
  };
  // which media the page is showing: YouTube's player knows its video id; elsewhere the address the media loaded under
  const identity = () => { try { return location.origin + location.pathname + '|' + (urlYtId() || location.search); } catch { return ''; } };
  let mediaIdentity = '';
  const mediaMatchesPage = () => {
    if (ytAd()) return false;
    const pid = ytId();
    if (pid) return pid === urlYtId();
    return !mediaIdentity || mediaIdentity === identity();
  };

  /** The media the user cares about: playing first, then already started, then the biggest video. */
  function primaryMedia() {
    const list = [...document.querySelectorAll('video, audio')].filter((m) => m.readyState >= 1 && m.duration > 0 && Number.isFinite(m.duration));
    if (list.length < 2) return list[0] || null;
    let best = null; let bestScore = -1;
    for (const m of list) {
      let area = 1;
      if (m.tagName === 'VIDEO') { const r = m.getBoundingClientRect(); area = Math.max(1, r.width * r.height); }
      const score = (!m.paused && !m.ended ? 4e9 : 0) + (m.currentTime > 0 ? 2e9 : 0) + Math.min(area, 1e9);
      if (score > bestScore) { best = m; bestScore = score; }
    }
    return best;
  }

  function snapshot() {
    const m = primaryMedia();
    let t = null; let d = null; let ended = false;
    if (m && !mediaHold && mediaMatchesPage()) { t = m.currentTime; d = m.duration; ended = Boolean(m.ended); }
    const sx = scrollHold ? null : Math.max(0, Math.round(window.scrollX || 0));
    const sy = scrollHold ? null : Math.max(0, Math.round(window.scrollY || 0));
    return { doc, url: location.href, t, d, ended, sx, sy, mid: ytId() };
  }

  let last = ''; let reported = false;
  function report() {
    const s = snapshot();
    // nothing worth keeping yet (a redirect hop, a page never scrolled): stay silent so a pending restore survives
    if (!reported && !((s.t || 0) >= MIN_T || s.sx > 0 || s.sy > 0)) return;
    const j = JSON.stringify(s);
    if (j === last) return;
    last = j; reported = true;
    post('hmd_page_state:' + j);
  }

  // ---- capture
  let lastPlayPost = 0;
  const onMedia = (e) => {
    const m = e.target;
    if (!m || (m.tagName !== 'VIDEO' && m.tagName !== 'AUDIO')) return;
    if (e.type === 'loadedmetadata') { mediaIdentity = identity(); return; }
    if (e.type === 'timeupdate' && now() - lastPlayPost < PLAY_EVERY_MS) return;
    lastPlayPost = now();
    report();
  };
  for (const type of ['timeupdate', 'pause', 'seeked', 'ended', 'loadedmetadata']) document.addEventListener(type, onMedia, true);
  let scrollTimer = 0;
  window.addEventListener('scroll', () => { clearTimeout(scrollTimer); scrollTimer = setTimeout(report, SCROLL_IDLE_MS); }, { passive: true });
  const flush = () => { clearTimeout(scrollTimer); report(); };
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush(); });
  window.addEventListener('pagehide', flush);
  window.addEventListener('popstate', () => { navs++; });
  window.addEventListener('yt-navigate-start', () => { navs++; });
  window.addEventListener('yt-navigate-finish', () => { if (ytId() && ytId() === urlYtId()) mediaIdentity = identity(); });
  const onUser = (e) => { if (e.isTrusted) userAt = now(); };
  for (const type of ['pointerdown', 'keydown', 'wheel', 'touchstart']) window.addEventListener(type, onUser, { capture: true, passive: true });

  // ---- restore (called by Rust once, only for the document whose hello matched the saved page)
  function restore(plan) {
    if (!plan || plan.doc !== doc || navs > 0) return false;
    const started = now();
    const want = Number(plan.t) >= MIN_T ? Number(plan.t) : 0;
    const sx = Math.max(0, Math.round(Number(plan.sx) || 0)); const sy = Math.max(0, Math.round(Number(plan.sy) || 0));
    let mediaDone = !want; let scrollDone = !(sx > 0 || sy > 0);
    if (mediaDone && scrollDone) return false;
    mediaHold = !mediaDone; scrollHold = !scrollDone;
    let seekAt = 0; let expectSeek = 0; let lastGood = want; let reapplied = 0; let el = null;
    const timers = []; let mo = null; let ro = null; let listeners = [];
    const stopAll = () => {
      for (const t of timers) clearTimeout(t);
      try { mo && mo.disconnect(); } catch {}
      try { ro && ro.disconnect(); } catch {}
      for (const [type, fn, opt] of listeners) (type.startsWith('yt-') || type === 'load' ? window : document).removeEventListener(type, fn, opt);
    };
    const endMedia = () => { if (mediaDone) return; mediaDone = true; mediaHold = false; maybeEnd(); };
    const endScroll = () => { if (scrollDone) return; scrollDone = true; scrollHold = false; maybeEnd(); };
    function maybeEnd() { if (mediaDone && scrollDone) { stopAll(); report(); } }
    const seekTo = (m, to) => { expectSeek++; m.currentTime = to; };

    function tryMedia() {
      if (mediaDone || seekAt) return;
      if (navs > 0) return endMedia();
      const m = primaryMedia();
      if (!m || !mediaMatchesPage() || !(m.duration > want + 1)) return;
      el = m; seekAt = now(); lastGood = want;
      if (Math.abs(m.currentTime - want) > 1) seekTo(m, want);
      timers.push(setTimeout(endMedia, GUARD_MS));
    }
    function trySync(final) {
      if (scrollDone) return;
      if (navs > 0 || userAt > started) return endScroll(); // the user scrolled / clicked / typed: theirs now
      const se = document.scrollingElement || document.documentElement;
      if (!se) return;
      const maxX = Math.max(0, se.scrollWidth - window.innerWidth); const maxY = Math.max(0, se.scrollHeight - window.innerHeight);
      if (!final && (maxX < sx || maxY < sy)) return; // the page is not tall enough yet
      window.scrollTo(Math.min(sx, maxX), Math.min(sy, maxY));
      endScroll();
    }
    const check = () => { tryMedia(); trySync(false); };
    let checkedAt = 0; let checkTimer = 0;
    const checkSoon = () => { // every mutation and resize of a loading page ends up here: look at once, then at most every CHECK_EVERY_MS
      if (checkTimer) return;
      const wait = CHECK_EVERY_MS - (now() - checkedAt);
      if (wait <= 0) { checkedAt = now(); check(); return; }
      checkTimer = setTimeout(() => { checkTimer = 0; checkedAt = now(); check(); }, wait); timers.push(checkTimer);
    };

    const onSeeking = (e) => {
      if (mediaDone || e.target !== el) return;
      if (expectSeek > 0) { expectSeek--; return; }
      if (now() - userAt < USER_SEEK_MS) return endMedia(); // the user moved the playhead: theirs now
      if (reapplied >= MAX_REAPPLY) return endMedia();
      reapplied++; seekTo(el, lastGood); // a late site seek (stale ?t=, server resume point) never beats the fresher saved second
    };
    const onTime = (e) => {
      if (mediaDone || e.target !== el || expectSeek > 0) return;
      if (Math.abs(el.currentTime - lastGood) < 5) lastGood = el.currentTime; // natural playback moves our own mark
    };
    const onUserSeekEarly = (e) => { // before our seek: a user seek means they already chose a spot
      if (!mediaDone && !seekAt && now() - userAt < USER_SEEK_MS && e.target && (e.target.tagName === 'VIDEO' || e.target.tagName === 'AUDIO')) endMedia();
    };
    listeners = [
      ['loadedmetadata', check, true], ['durationchange', check, true], ['canplay', check, true], ['playing', check, true],
      ['seeking', onSeeking, true], ['seeking', onUserSeekEarly, true], ['timeupdate', onTime, true],
      ['DOMContentLoaded', check, false], ['load', check, false], ['yt-navigate-finish', check, false],
    ];
    for (const [type, fn, opt] of listeners) (type.startsWith('yt-') || type === 'load' ? window : document).addEventListener(type, fn, opt);
    try { mo = new MutationObserver(checkSoon); mo.observe(document.documentElement || document, { childList: true, subtree: true }); } catch {}
    try { if (typeof ResizeObserver === 'function' && document.documentElement) { ro = new ResizeObserver(checkSoon); ro.observe(document.documentElement); } } catch {}
    timers.push(setTimeout(() => { trySync(true); if (!seekAt) endMedia(); }, RESTORE_WAIT_MS));
    check();
    return true;
  }

  Object.defineProperty(window, '__hmdPageState', { value: Object.freeze({ flush, restore, doc }), configurable: false, writable: false });
  post('hmd_page_hello:' + JSON.stringify({ doc, url: location.href }));

  // ---- v1.3.16 live Google profile badge sync (top-level Google / YouTube / Gmail pages only; public DOM only)
  const isGoogleSurface = () => /(^|\.)(google|youtube|gmail)\.com$/i.test(location.hostname);
  if (isGoogleSurface()) {
    let lastGp = '';
    const isGoogleAvatar = (src) => /^https:\/\/([a-z0-9-]+\.)*(googleusercontent\.com|ggpht\.com)\//i.test(String(src || ''));
    const parseAria = (aria) => {
      const s = String(aria || '').replace(/\s+/g, ' ').trim();
      const emailM = /([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/.exec(s);
      const email = emailM ? emailM[1] : '';
      let name = s.replace(/^Google Account:\s*/i, '').replace(/\([^)]*@[^)]*\)/g, '').replace(email, '').trim();
      if (/^account$/i.test(name)) name = '';
      return { name: name.slice(0, 120), email: email.slice(0, 160) };
    };
    const scanGoogleProfile = () => {
      try {
        if (/^accounts\.google\.com$/i.test(location.hostname) && /^\/Logout\b/i.test(location.pathname)) {
          const payload = JSON.stringify({ signedIn: false, name: '', email: '', avatarUrl: '' });
          if (payload !== lastGp) { lastGp = payload; post('hmd_google_profile:' + payload); }
          return;
        }
        let avatarUrl = '';
        let name = '';
        let email = '';
        const acctEl = document.querySelector('a[aria-label*="Google Account:"], button[aria-label*="Google Account:"]');
        if (acctEl) {
          const parsed = parseAria(acctEl.getAttribute('aria-label'));
          name = parsed.name; email = parsed.email;
          const img = acctEl.querySelector('img[src]');
          if (img && isGoogleAvatar(img.src)) avatarUrl = img.src;
        }
        if (!avatarUrl) {
          const ytImg = document.querySelector('#avatar-btn img[src], ytd-topbar-menu-button-renderer #img[src], a.gb_B img[src], img.gbii[src]');
          if (ytImg && isGoogleAvatar(ytImg.src)) {
            avatarUrl = ytImg.src;
            const parentAria = ytImg.closest('[aria-label]')?.getAttribute('aria-label') || ytImg.getAttribute('alt') || '';
            if (!name && !email && parentAria) {
              const p = parseAria(parentAria);
              if (p.email || (p.name && !/avatar|profile|account/i.test(p.name))) { name = p.name; email = p.email; }
            }
          }
        }
        if (avatarUrl || email) {
          const payload = JSON.stringify({ signedIn: true, name, email, avatarUrl });
          if (payload !== lastGp) { lastGp = payload; post('hmd_google_profile:' + payload); }
          return;
        }
        const signInBtn = document.querySelector('a[href*="accounts.google.com/ServiceLogin"], ytd-button-renderer a[href*="ServiceLogin"], a.gb_Ta[href*="ServiceLogin"]');
        if (signInBtn && signInBtn.offsetParent !== null) {
          const payload = JSON.stringify({ signedIn: false, name: '', email: '', avatarUrl: '' });
          if (payload !== lastGp) { lastGp = payload; post('hmd_google_profile:' + payload); }
        }
      } catch {}
    };
    let gpTimer = 0;
    let gpMo = null;
    const stopGp = () => { try { gpMo && gpMo.disconnect(); } catch {} gpMo = null; };
    const scheduleGp = (ms) => { clearTimeout(gpTimer); gpTimer = setTimeout(() => { gpTimer = 0; scanGoogleProfile(); if (lastGp.includes('"signedIn":true')) stopGp(); }, ms); };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => scheduleGp(300), { once: true });
    else scheduleGp(300);
    window.addEventListener('load', () => scheduleGp(500), { once: true });
    window.addEventListener('yt-navigate-finish', () => scheduleGp(400));
    try {
      gpMo = new MutationObserver(() => { if (!gpTimer) scheduleGp(1000); }); // one look per second at most, none once the profile is known
      const rootNode = document.documentElement || document;
      gpMo.observe(rootNode, { childList: true, subtree: true });
      setTimeout(stopGp, 25000);
    } catch {}
  }
})();
