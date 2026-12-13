// v1.2.22 Built-In Interactive Browser panel (dockable "Browser" stage tab).
// A real Chrome / Edge page (hidden, isolated profile) rendered from a live CDP JPEG screencast onto one <canvas>, with
// mouse / wheel / keyboard forwarded to /api/browser/input. The /api/browser/stream SSE connection is open ONLY while
// the panel is visible (setActive), so a hidden panel costs 0 % CPU on both sides; Chrome itself only starts on the
// first navigate. Toolbar: Back · Forward · Reload · address bar · 📷 To Chat · ✏ Annotate · ↗ open in OS browser · ■ stop.
// Pure helpers (keyEventPayload, modifiersOf, pointerButton, wheelDelta, canvasPoint) are unit-tested in Node.

export const QUICK_LAUNCH = Object.freeze(["localhost:3000", "localhost:5173", "github.com"]);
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

/**
 * root: the #view-browser section. deps: { api, withToken, esc, toast, attach(file), annotate(target), openExternal(url),
 * EventSourceImpl? }.
 */
export function createBrowserPanel(root, { api, withToken, esc, toast, attach, annotate, openExternal, EventSourceImpl = globalThis.EventSource } = {}) {
  root.classList.add("br-panel");
  root.innerHTML = `
    <div class="br-bar" data-no-hold>
      <button type="button" class="br-btn" data-br="back" aria-label="Back" data-tip="Back" disabled>←</button>
      <button type="button" class="br-btn" data-br="forward" aria-label="Forward" data-tip="Forward" disabled>→</button>
      <button type="button" class="br-btn" data-br="reload" aria-label="Reload" data-tip="Reload" disabled>↻</button>
      <form class="br-form" autocomplete="off">
        <span class="br-lock" aria-hidden="true">${GLOBE}</span>
        <input class="br-url" name="url" type="text" spellcheck="false" placeholder="Enter URL (e.g. https://example.com or http://localhost:3000)…" aria-label="Address">
        <button type="submit" class="br-btn br-go" data-br="go" data-tip="Go">Go</button>
      </form>
      <button type="button" class="br-btn br-wide" data-br="capture" data-tip="Screenshot this page and attach it to your next chat message" disabled>📷<span class="lbl"> To Chat</span></button>
      <button type="button" class="br-btn br-wide" data-br="annotate" data-tip="Screenshot this page and open it in the Side Panel to sketch arrows &amp; pin comments" disabled>✏<span class="lbl"> Annotate</span></button>
      <button type="button" class="br-btn" data-br="external" aria-label="Open in your browser" data-tip="Open this page in your default browser" disabled>↗</button>
      <button type="button" class="br-btn br-stopbtn" data-br="stop" aria-label="Stop browser" data-tip="Stop the built-in browser (frees its memory)" disabled>■</button>
    </div>
    <div class="br-progress" hidden></div>
    <div class="br-stage" data-no-hold>
      <canvas class="br-canvas" tabindex="0" aria-label="Web page (click to interact, type to send keys)" hidden></canvas>
      <div class="br-idle">
        <div class="br-idle-icon">${GLOBE}</div>
        <div class="br-idle-title">Built-in Browser</div>
        <div class="br-idle-sub">Open any web page or local dev server — you and every AI model in the hive can see and use it.</div>
        <div class="br-chips">${QUICK_LAUNCH.map((u) => `<button type="button" class="br-chip" data-br-go="${esc(u)}">${esc(u)}</button>`).join("")}</div>
        <div class="br-note">Runs a hidden Chrome / Edge with its own isolated profile — your personal browser logins, cookies and bookmarks stay untouched.</div>
      </div>
      <div class="br-err" hidden></div>
    </div>`;
  const $ = (s) => root.querySelector(s);
  const canvas = $(".br-canvas"); const ctx = canvas.getContext("2d");
  const stage = $(".br-stage"); const urlInput = $(".br-url"); const idle = $(".br-idle"); const errBox = $(".br-err"); const progress = $(".br-progress");
  const btn = (k) => root.querySelector(`[data-br="${k}"]`);

  let st = { running: false, url: "", title: "", loading: false, canGoBack: false, canGoForward: false, viewport: { width: 1280, height: 800 }, error: null };
  let active = false; let es = null; let retryT = 0;
  let editingUrl = false;

  // ---- render
  function render() {
    btn("back").disabled = !st.running || !st.canGoBack;
    btn("forward").disabled = !st.running || !st.canGoForward;
    btn("reload").disabled = !st.running;
    for (const k of ["capture", "annotate", "external", "stop"]) btn(k).disabled = !st.running;
    btn("reload").textContent = st.loading ? "✕" : "↻";
    btn("reload").dataset.tip = st.loading ? "Stop loading" : "Reload";
    if (!editingUrl && document.activeElement !== urlInput) urlInput.value = st.url || "";
    idle.hidden = st.running;
    canvas.hidden = !st.running;
    progress.hidden = !st.loading;
    errBox.hidden = !st.error;
    errBox.textContent = st.error || "";
    root.dataset.running = st.running ? "1" : "0";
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

  // ---- live stream (only while visible)
  function connect() {
    if (es || !active || !EventSourceImpl) return;
    es = new EventSourceImpl(withToken("/api/browser/stream"));
    es.addEventListener("state", (ev) => { try { st = { ...st, ...JSON.parse(ev.data) }; render(); } catch { /* ignore */ } });
    es.addEventListener("frame", (ev) => { try { drawFrame(JSON.parse(ev.data)); } catch { /* ignore */ } });
    es.onerror = () => { if (es?.readyState === 2) { es = null; clearTimeout(retryT); retryT = setTimeout(connect, 2000); } };
  }
  function disconnect() { clearTimeout(retryT); if (es) { try { es.close(); } catch { /* closed */ } es = null; } queued = null; }

  // ---- viewport follows the stage size (debounced)
  let vpT = 0; let lastVp = "";
  function syncViewport() {
    clearTimeout(vpT);
    vpT = setTimeout(() => {
      if (!active) return;
      const r = stage.getBoundingClientRect();
      const width = Math.round(r.width); const height = Math.round(r.height);
      if (width < 50 || height < 50) return;
      const key = `${width}x${height}`; if (key === lastVp) return;
      lastVp = key;
      api("/api/browser/viewport", { width, height }).then((s) => { if (s) { st = { ...st, ...s }; render(); } }).catch(() => { lastVp = ""; });
    }, VIEWPORT_DEBOUNCE_MS);
  }
  const ro = typeof ResizeObserver === "function" ? new ResizeObserver(() => syncViewport()) : null;
  ro?.observe(stage);

  // ---- input forwarding (ordered queue; pointer moves coalesce)
  let chain = Promise.resolve(); let pendingMove = null; let moveT = 0; let lastMoveAt = 0;
  const sendInput = (ev) => { chain = chain.then(() => api("/api/browser/input", ev)).catch(() => { /* page gone / browser stopped */ }); };
  const point = (e) => canvasPoint(e.clientX, e.clientY, canvas.getBoundingClientRect(), st.viewport.width, st.viewport.height);
  function flushMove() { clearTimeout(moveT); moveT = 0; if (pendingMove) { const m = pendingMove; pendingMove = null; lastMoveAt = Date.now(); sendInput(m); } }
  let pressed = 0;
  canvas.addEventListener("pointerdown", (e) => {
    if (!st.running) return;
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

  // ---- toolbar
  async function call(path, body, { quiet = false } = {}) {
    try { const s = await api(path, body); if (s && typeof s === "object" && "running" in s) { st = { ...st, ...s }; render(); } return s; }
    catch (e) { if (!quiet) toast(e.message || "Browser error", { error: true }); return null; }
  }
  async function go(raw) {
    const url = String(raw || "").trim(); if (!url) { urlInput.focus(); return; }
    editingUrl = false; urlInput.blur();
    st = { ...st, loading: true, error: null }; render();
    if (active) connect();
    const s = await call("/api/browser/navigate", { url });
    if (!s) { st = { ...st, loading: false }; render(); }
    else { syncViewport(); canvas.focus({ preventScroll: true }); }
  }
  async function shot(save) {
    if (!st.running) return null;
    try { return await api("/api/browser/screenshot", save ? { save: true } : {}); } catch (e) { toast(e.message || "Screenshot failed", { error: true }); return null; }
  }
  $(".br-form").addEventListener("submit", (e) => { e.preventDefault(); go(urlInput.value); });
  urlInput.addEventListener("focus", () => { editingUrl = true; urlInput.select(); });
  urlInput.addEventListener("blur", () => { editingUrl = false; });
  urlInput.addEventListener("keydown", (e) => { if (e.key === "Escape") { urlInput.value = st.url || ""; urlInput.blur(); } });
  root.addEventListener("click", async (e) => {
    const chip = e.target.closest("[data-br-go]"); if (chip) { urlInput.value = chip.dataset.brGo; go(chip.dataset.brGo); return; }
    const b = e.target.closest("[data-br]"); if (!b || b.disabled || b.type === "submit") return;
    const k = b.dataset.br;
    if (k === "back" || k === "forward") call("/api/browser/nav", { action: k });
    else if (k === "reload") call("/api/browser/nav", { action: st.loading ? "stop" : "reload" });
    else if (k === "external") { if (st.url) openExternal?.(st.url); }
    else if (k === "stop") { await call("/api/browser/close", {}); ctx.clearRect(0, 0, canvas.width, canvas.height); toast("Built-in browser stopped", { ms: 1400 }); }
    else if (k === "capture") {
      const s = await shot(false); if (!s?.dataUrl) return;
      attach?.({ name: s.name || "browser.png", dataUrl: s.dataUrl });
      toast(`📷 Screenshot of ${s.title || s.url || "the page"} attached to chat`, { ms: 2000 });
    } else if (k === "annotate") {
      const s = await shot(true); if (!s) return;
      annotate?.(s.attachmentUrl || s.dataUrl);
    }
  });

  render();
  return {
    /** Panel shown / hidden: the live stream only runs while visible. */
    setActive(on) {
      active = Boolean(on);
      if (active) { connect(); syncViewport(); call("/api/browser/status", undefined, { quiet: true }); }
      else disconnect();
    },
    /** Open a URL (chat link "Open in Built-in Browser", agent browsing). */
    open(url) { urlInput.value = url; return go(url); },
    /** An agent opened a page: refresh the toolbar (the stream delivers the frames). */
    noteOpened(info) { if (info?.url) { st = { ...st, running: true, url: info.url, title: info.title || st.title }; render(); } },
    get state() { return { ...st }; },
    get streaming() { return Boolean(es); },
  };
}
