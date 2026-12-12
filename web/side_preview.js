// v1.2.2 Side Preview Panel (#sidePreview): a closable, resizable drawer docked on the right of the Chat pane.
//  - image mode: any local image / chat attachment, Fit ⇄ 100 % ⇄ zoom (buttons, Ctrl+wheel, double-click), file name +
//    natural dimensions, and quick "Open in Explorer" / "Open in Default app" / "Close" buttons.
//  - thread mode ("Split into side pane"): a read-only transcript of another thread next to the current chat.
// The chat column shrinks while it is open (#view-chat.sp-open + --sp-w), so nothing is covered.

import { beginResize } from "./hold_move.js";
import { frameCoalescer } from "./hold_move.js"; // v1.2.13: one --sp-w write per animation frame
import { pinToBottom } from "./render_utils.js"; // v1.2.13: transcript bottom settles with content-visibility

const SP_MIN = 260; const SP_MAX_FRAC = 0.7; const ZOOMS = [0.1, 0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4, 6, 8];

export function createSidePreview(root, { host, esc, imageUrl, nameOf, onExplorer, onDefault, onOpenThread, onImageMenu, storage = globalThis.localStorage } = {}) {
  const $ = (s) => root.querySelector(s);
  const title = $("#spTitle"); const meta = $("#spMeta"); const tools = $("#spTools"); const body = $("#spBody"); const grip = $("#spGrip");
  let mode = null; let target = null; let threadId = null; let zoom = "fit"; let unpin = null;

  const savedW = Number(storage?.getItem?.("hmd_sp_w")) || 0;
  const maxWidth = () => Math.max(SP_MIN, Math.round((host.getBoundingClientRect().width || 900) * SP_MAX_FRAC));
  const setWidth = (w, max = maxWidth()) => {
    const px = Math.round(Math.max(SP_MIN, Math.min(max, w)));
    host.style.setProperty("--sp-w", `${px}px`);
    return px;
  };
  setWidth(savedW || 420);

  function show() { root.hidden = false; host.classList.add("sp-open"); }
  function close() {
    root.hidden = true; host.classList.remove("sp-open");
    mode = null; target = null; threadId = null; body.innerHTML = ""; tools.innerHTML = "";
  }

  function applyZoom() {
    const img = body.querySelector("img"); if (!img) return;
    const stage = body.querySelector(".sp-stage");
    stage.classList.toggle("fit", zoom === "fit");
    if (zoom === "fit") { img.style.width = ""; img.style.height = ""; }
    else if (img.naturalWidth) { img.style.width = `${Math.round(img.naturalWidth * zoom)}px`; img.style.height = "auto"; }
    const z = tools.querySelector("[data-sp-z]"); if (z) z.textContent = zoom === "fit" ? "Fit" : `${Math.round(zoom * 100)}%`;
  }
  function stepZoom(dir) {
    const img = body.querySelector("img"); if (!img?.naturalWidth) return;
    let cur = zoom;
    if (cur === "fit") cur = Math.min(1, img.clientWidth / img.naturalWidth || 1);
    const next = dir > 0 ? ZOOMS.find((z) => z > cur + 1e-3) : [...ZOOMS].reverse().find((z) => z < cur - 1e-3);
    zoom = next ?? cur; applyZoom();
  }

  /** Show an image link target (local path, file:/// path or /api/attachments/...). */
  function showImage(t) {
    mode = "image"; target = t; threadId = null; zoom = "fit";
    const name = nameOf(t);
    title.textContent = name; title.dataset.tip = t; meta.textContent = "loading…";
    tools.innerHTML = `<button type="button" data-sp="zout" aria-label="Zoom out" data-tip="Zoom out (Ctrl + wheel)">−</button>`
      + `<button type="button" data-sp="fit" data-sp-z data-tip="Toggle Fit / 100 % (double-click the image)">Fit</button>`
      + `<button type="button" data-sp="zin" aria-label="Zoom in" data-tip="Zoom in (Ctrl + wheel)">+</button>`
      + `<span class="sp-sep"></span><button type="button" data-sp="explorer" data-tip="Open in File Explorer">📂<span class="lbl"> Explorer</span></button>`
      + `<button type="button" data-sp="default" data-tip="Open in the default app">↗<span class="lbl"> Default app</span></button>`;
    body.innerHTML = `<div class="sp-stage fit"><img class="sp-img" alt="${esc(name)}" draggable="false"></div>`;
    const img = body.querySelector("img");
    img.onload = () => { meta.textContent = `${img.naturalWidth} × ${img.naturalHeight}`; applyZoom(); };
    img.onerror = () => { meta.textContent = ""; body.innerHTML = `<div class="sp-err">Could not load this image.<br><span class="muted">${esc(t)}</span></div>`; };
    img.src = imageUrl(t);
    show();
  }

  /** Show a read-only transcript of another thread ({ id, title, html }). */
  function showThread({ id, title: name, html }) {
    const same = mode === "thread" && threadId === id && !root.hidden;
    const atBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 40; const prevTop = body.scrollTop;
    mode = "thread"; threadId = id; target = null;
    title.textContent = name || "Thread"; title.dataset.tip = name || ""; meta.textContent = "side pane · read-only";
    tools.innerHTML = `<button type="button" data-sp="openthread" data-tip="Open this thread in the main chat">→<span class="lbl"> Open</span></button>`;
    body.innerHTML = `<div class="sp-thread chat">${html || '<div class="empty">No messages yet.</div>'}</div>`;
    unpin?.(); unpin = null;
    if (same && !atBottom) body.scrollTop = prevTop; else unpin = pinToBottom(body); // live refresh keeps the reading position
    show();
  }

  root.addEventListener("click", (e) => {
    const b = e.target.closest("[data-sp]"); if (!b) return;
    const k = b.dataset.sp;
    if (k === "close") close();
    else if (k === "fit") { zoom = zoom === "fit" ? 1 : "fit"; applyZoom(); }
    else if (k === "zin") stepZoom(1);
    else if (k === "zout") stepZoom(-1);
    else if (k === "explorer" && target) onExplorer?.(target);
    else if (k === "default" && target) onDefault?.(target);
    else if (k === "openthread" && threadId) onOpenThread?.(threadId);
  });
  body.addEventListener("dblclick", (e) => { if (mode === "image" && e.target.closest(".sp-img")) { zoom = zoom === "fit" ? 1 : "fit"; applyZoom(); } });
  body.addEventListener("wheel", (e) => { if (mode === "image" && e.ctrlKey) { e.preventDefault(); stepZoom(e.deltaY < 0 ? 1 : -1); } }, { passive: false });
  body.addEventListener("contextmenu", (e) => { if (mode === "image" && e.target.closest(".sp-img") && onImageMenu) { e.preventDefault(); e.stopPropagation(); onImageMenu(target, e); } });

  // drag the left edge to resize (width remembered)
  // v1.2.10: the press never reaches the dock's pane-drag / hold listeners, and the shared idempotent endResize()
  // restores the cursor on release, pointercancel, lost capture, window blur or Escape
  // v1.2.13: the start width and the max width (the chat pane does not change size while its drawer is dragged) are
  // read ONCE on press; pointermoves only store the latest x, and one --sp-w write lands per animation frame (no
  // forced reflow per raw event). The pending write is flushed on every way the drag can end.
  grip.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    const x0 = e.clientX; const w0 = root.getBoundingClientRect().width; const max = maxWidth();
    let w = Math.round(w0); let x = x0;
    const frame = frameCoalescer(() => { w = setWidth(w0 + (x0 - x), max); });
    beginResize(e, grip, {
      axis: "x",
      onMove: (ev) => { x = ev.clientX; frame.schedule(); },
      onEnd: () => {
        frame.flush();
        try { storage?.setItem?.("hmd_sp_w", String(w)); } catch { /* storage blocked */ }
        if (mode === "image") applyZoom();
      },
    });
  });
  grip.addEventListener("mousedown", (e) => e.stopPropagation()); // legacy mousedown listeners never see a divider press
  grip.addEventListener("dblclick", () => { setWidth(420); try { storage?.removeItem?.("hmd_sp_w"); } catch { /* storage blocked */ } });

  return {
    showImage, showThread, close,
    get isOpen() { return !root.hidden; },
    get mode() { return mode; },
    get threadId() { return threadId; },
    get target() { return target; },
  };
}
