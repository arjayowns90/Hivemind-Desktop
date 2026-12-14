// v1.2.18 Wave 3: Side Panel sketch & comment annotations on chat images.
//  - pure helpers (Node-testable, no DOM): normalizePoint, formatAnnotationNotes, summarizeAnnotation,
//    renderStrokesToContext (any 2D context, any target resolution) and annotationFileName
//  - flattenAnnotatedImage: base image + strokes + numbered pins -> one PNG data URL (offscreen canvas)
//  - createImageAnnotator: the interactive overlay (<canvas class="sp-draw"> pixel-aligned to the <img> inside
//    .sp-img-wrap) with Pen / Arrow / Box / Comment tools, 4 ink colors, undo / clear and numbered comment pins.
// Every coordinate is stored normalized to [0..1] of the image, so drawings stay put across Fit / 100 % / zoom steps
// and Side Panel resizes, and the flattened PNG matches what the user sees at any resolution.

export const ANNO_TOOLS = Object.freeze(["pen", "arrow", "box", "comment"]);
export const ANNO_COLORS = Object.freeze(["#ef4444", "#f5b301", "#38bdf8", "#ffffff"]);
export const ANNO_COLOR_NAMES = Object.freeze({ "#ef4444": "Red", "#f5b301": "Amber", "#38bdf8": "Blue", "#ffffff": "White" });

const clamp01 = (v) => (Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0);

/** Pure: client coordinates -> { x, y } in [0..1] of `rect` (a DOMRect-like { left, top, width, height }). */
export function normalizePoint(clientX, clientY, rect) {
  const w = Number(rect?.width) || 0; const h = Number(rect?.height) || 0;
  return { x: w > 0 ? clamp01((clientX - (Number(rect.left) || 0)) / w) : 0, y: h > 0 ? clamp01((clientY - (Number(rect.top) || 0)) / h) : 0 };
}

/** Pure: the numbered comment block sent with the next chat message ("" when there are no written comments). */
export function formatAnnotationNotes(imageName, comments) {
  const rows = [];
  (Array.isArray(comments) ? comments : []).forEach((c, i) => {
    const text = String(c?.text ?? "").trim();
    if (text) rows.push(`${i + 1}. ${text.replace(/\r\n?/g, "\n").replace(/\n/g, "\n   ")}`);
  });
  if (!rows.length) return "";
  return `[Image annotations on ${String(imageName || "image").trim() || "image"}]\n${rows.join("\n")}`;
}

/** Pure: short chip label - "2 comments · sketch", "1 comment", "sketch" or "" (nothing drawn). */
export function summarizeAnnotation(strokes, comments) {
  const n = (Array.isArray(comments) ? comments : []).filter((c) => String(c?.text ?? "").trim()).length;
  const parts = [];
  if (n) parts.push(`${n} comment${n === 1 ? "" : "s"}`);
  if (Array.isArray(strokes) && strokes.length) parts.push("sketch");
  return parts.join(" · ");
}

/** Pure: true when there is anything to send (a stroke or a written comment). */
export const hasAnnotation = (strokes, comments) => Boolean(summarizeAnnotation(strokes, comments));

/** Pure: "annotated_<basename>.png" with a filesystem-safe base name (data: / blob: URLs -> "annotated_image.png"). */
export function annotationFileName(target) {
  const t = String(target ?? "");
  const raw = /^(?:data|blob):/i.test(t) ? "image" : (t.split(/[?#]/)[0].replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "image");
  let base = raw.replace(/\.[a-z0-9]{1,5}$/i, "");
  try { base = decodeURIComponent(base); } catch { /* keep as-is */ }
  base = base.replace(/[^\w.-]+/g, "_").replace(/^[._]+|[._]+$/g, "").slice(0, 60) || "image";
  return `annotated_${base}.png`;
}

/** Pure: a deep, validated copy of { strokes, comments } (unknown tools, bad points and empty comments dropped). */
export function cloneAnnotationState(state) {
  const pt = (p) => ({ x: clamp01(Number(p?.x)), y: clamp01(Number(p?.y)) });
  const strokes = (Array.isArray(state?.strokes) ? state.strokes : [])
    .filter((s) => ["pen", "arrow", "box"].includes(s?.tool) && Array.isArray(s.points) && s.points.length)
    .map((s) => ({ tool: s.tool, color: ANNO_COLORS.includes(s.color) ? s.color : ANNO_COLORS[0], points: s.points.map(pt), seq: Number(s.seq) || 0 }));
  const comments = (Array.isArray(state?.comments) ? state.comments : [])
    .filter((c) => String(c?.text ?? "").trim())
    .map((c) => ({ id: String(c.id || ""), ...pt(c), text: String(c.text).trim(), color: ANNO_COLORS.includes(c.color) ? c.color : ANNO_COLORS[0], seq: Number(c.seq) || 0 }));
  comments.forEach((c, i) => { if (!c.id) c.id = `c${i + 1}`; });
  return { strokes, comments };
}

/** Line width for a w x h target: proportional to the image so the flattened PNG matches the on-screen sketch. */
export const strokeWidthFor = (w, h) => Math.max(2.5, Math.round(Math.min(w, h) * 0.01 * 10) / 10);
/** Comment pin radius for a w x h target. */
export const pinRadiusFor = (w, h) => Math.max(9, Math.round(Math.min(w, h) * 0.022));
/** Text color that reads on a pin of `color` (dark ink on white / amber). */
export const pinTextColor = (color) => (["#ffffff", "#f5b301"].includes(color) ? "#111318" : "#ffffff");

function roundRectPath(ctx, x, y, w, h, r) {
  const rr = Math.max(0, Math.min(r, Math.abs(w) / 2, Math.abs(h) / 2));
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.lineTo(x + w - rr, y); ctx.quadraticCurveTo(x + w, y, x + w, y + rr);
  ctx.lineTo(x + w, y + h - rr); ctx.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
  ctx.lineTo(x + rr, y + h); ctx.quadraticCurveTo(x, y + h, x, y + h - rr);
  ctx.lineTo(x, y + rr); ctx.quadraticCurveTo(x, y, x + rr, y);
  ctx.closePath();
}

function drawPen(ctx, pts, lw) {
  if (pts.length === 1) { // a click = a dot
    ctx.beginPath(); ctx.arc(pts[0].x, pts[0].y, lw / 2, 0, Math.PI * 2); ctx.fill(); return;
  }
  ctx.beginPath(); ctx.moveTo(pts[0].x, pts[0].y);
  if (pts.length === 2) ctx.lineTo(pts[1].x, pts[1].y);
  else { // smooth: quadratic curves through the midpoints of consecutive samples
    for (let i = 1; i < pts.length - 1; i++) {
      const mx = (pts[i].x + pts[i + 1].x) / 2; const my = (pts[i].y + pts[i + 1].y) / 2;
      ctx.quadraticCurveTo(pts[i].x, pts[i].y, mx, my);
    }
    const last = pts[pts.length - 1]; ctx.lineTo(last.x, last.y);
  }
  ctx.stroke();
}

function drawArrow(ctx, a, b, lw) {
  const dx = b.x - a.x; const dy = b.y - a.y; const len = Math.hypot(dx, dy);
  if (len < 0.5) return;
  const ang = Math.atan2(dy, dx);
  const head = Math.min(len * 0.6, Math.max(10, lw * 4.2)); const spread = Math.PI / 7;
  const bx = b.x - Math.cos(ang) * head * 0.82; const by = b.y - Math.sin(ang) * head * 0.82; // shaft ends inside the head
  ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(bx, by); ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(b.x, b.y);
  ctx.lineTo(b.x - Math.cos(ang - spread) * head, b.y - Math.sin(ang - spread) * head);
  ctx.lineTo(b.x - Math.cos(ang + spread) * head, b.y - Math.sin(ang + spread) * head);
  ctx.closePath(); ctx.fill();
}

function drawBox(ctx, a, b, lw) {
  const x = Math.min(a.x, b.x); const y = Math.min(a.y, b.y); const w = Math.abs(b.x - a.x); const h = Math.abs(b.y - a.y);
  if (w < 0.5 && h < 0.5) return;
  roundRectPath(ctx, x, y, w, h, Math.max(3, lw * 2));
  const ga = Number.isFinite(ctx.globalAlpha) ? ctx.globalAlpha : 1; ctx.globalAlpha = ga * 0.14; ctx.fill(); ctx.globalAlpha = ga; // soft highlight fill
  ctx.stroke();
}

/** Draw a numbered pin centered at (x, y) px. */
export function drawPin(ctx, x, y, n, color, r) {
  ctx.save();
  ctx.shadowColor = "rgba(0,0,0,0.45)"; ctx.shadowBlur = r * 0.5; ctx.shadowOffsetY = r * 0.12;
  ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fillStyle = color; ctx.fill();
  ctx.shadowColor = "transparent"; ctx.shadowBlur = 0; ctx.shadowOffsetY = 0;
  ctx.lineWidth = Math.max(1.5, r * 0.16); ctx.strokeStyle = color === "#ffffff" ? "#111318" : "#ffffff"; ctx.stroke();
  ctx.fillStyle = pinTextColor(color);
  ctx.font = `700 ${Math.round(r * 1.15)}px system-ui, -apple-system, "Segoe UI", sans-serif`;
  ctx.textAlign = "center"; ctx.textBaseline = "middle";
  ctx.fillText(String(n), x, y + r * 0.04);
  ctx.restore();
}

/**
 * Pure (any CanvasRenderingContext2D-like object): draw every stroke (pen / arrow / box) and numbered comment pin
 * (1, 2, ...) onto a w x h target. Points are normalized, so the same state renders crisply at any resolution.
 */
export function renderStrokesToContext(ctx, w, h, strokes, comments, { pins = true } = {}) {
  if (!ctx || !(w > 0) || !(h > 0)) return;
  const lw = strokeWidthFor(w, h);
  const px = (p) => ({ x: clamp01(p?.x) * w, y: clamp01(p?.y) * h });
  for (const s of Array.isArray(strokes) ? strokes : []) {
    const pts = (Array.isArray(s?.points) ? s.points : []).map(px);
    if (!pts.length) continue;
    ctx.save();
    ctx.strokeStyle = s.color || ANNO_COLORS[0]; ctx.fillStyle = s.color || ANNO_COLORS[0];
    ctx.lineWidth = lw; ctx.lineCap = "round"; ctx.lineJoin = "round";
    if (s.color !== "#ffffff") { ctx.shadowColor = "rgba(0,0,0,0.35)"; ctx.shadowBlur = lw * 0.9; } // reads on light images too
    if (s.tool === "pen") drawPen(ctx, pts, lw);
    else if (s.tool === "arrow" && pts.length > 1) drawArrow(ctx, pts[0], pts[pts.length - 1], lw);
    else if (s.tool === "box" && pts.length > 1) drawBox(ctx, pts[0], pts[pts.length - 1], lw);
    ctx.restore();
  }
  if (!pins) return;
  const r = pinRadiusFor(w, h);
  (Array.isArray(comments) ? comments : []).forEach((c, i) => { const p = px(c); drawPin(ctx, p.x, p.y, i + 1, c?.color || ANNO_COLORS[0], r); });
}

/**
 * Base image + strokes + numbered pins -> { dataUrl, width, height } (PNG; JPEG when the PNG would exceed ~4 MB).
 * The longest side is capped at maxDim. A tainted (cross-origin) image falls back to the sketch on a dark backdrop
 * instead of throwing; { tainted: true } marks that case.
 */
export function flattenAnnotatedImage(img, strokes, comments, { maxDim = 2048, doc = globalThis.document } = {}) {
  const nw = img?.naturalWidth || img?.width || 0; const nh = img?.naturalHeight || img?.height || 0;
  if (!nw || !nh || !doc) return { dataUrl: "", width: 0, height: 0, error: "image not loaded" };
  const k = Math.min(1, maxDim / Math.max(nw, nh));
  const width = Math.max(1, Math.round(nw * k)); const height = Math.max(1, Math.round(nh * k));
  const paint = (withBase) => {
    const c = doc.createElement("canvas"); c.width = width; c.height = height;
    const ctx = c.getContext("2d");
    if (withBase) ctx.drawImage(img, 0, 0, width, height);
    else { ctx.fillStyle = "#1b1e24"; ctx.fillRect(0, 0, width, height); }
    renderStrokesToContext(ctx, width, height, strokes, comments);
    let url = c.toDataURL("image/png");
    if (url.length > 4_000_000) url = c.toDataURL("image/jpeg", 0.88); // stay under the 3 MB model-safe target
    if (url.length > 4_000_000) url = c.toDataURL("image/jpeg", 0.72);
    return url;
  };
  try { return { dataUrl: paint(true), width, height }; }
  catch {
    try { return { dataUrl: paint(false), width, height, tainted: true }; }
    catch (e) { return { dataUrl: "", width, height, error: String(e?.message || e) }; }
  }
}

// ------------------------------------------------------------------------------------------- interactive controller
const MIN_DRAG = 0.004; // normalized: shorter arrow / box drags are discarded as accidental clicks

/**
 * Interactive annotation overlay on `img` inside `wrap` (.sp-img-wrap, position: relative; display: inline-block).
 * onChange(state, { reason }) runs after every committed stroke, saved / deleted comment, undo and clear.
 * Returns { setTool, setColor, undo, clear, getState, setState, syncSize, openComment, closePopover, destroy, ... }.
 */
export function createImageAnnotator({ wrap, img, onChange, initialState, esc = (s) => String(s) } = {}) {
  const doc = wrap.ownerDocument; const win = doc.defaultView;
  let { strokes, comments } = cloneAnnotationState(initialState);
  let seq = Math.max(0, ...strokes.map((s) => s.seq), ...comments.map((c) => c.seq));
  let tool = "pen"; let color = ANNO_COLORS[0];
  let drawing = null; let raf = 0; let pop = null; let destroyed = false;

  const canvas = doc.createElement("canvas");
  canvas.className = "sp-draw"; canvas.setAttribute("aria-label", "Annotation canvas"); canvas.dataset.noHold = "";
  const pinsEl = doc.createElement("div"); pinsEl.className = "sp-pins";
  wrap.append(canvas, pinsEl);
  const ctx = canvas.getContext("2d");

  const emit = (reason) => { if (!destroyed) onChange?.(getState(), { reason }); };
  const getState = () => cloneAnnotationState({ strokes, comments });

  function syncSize() {
    if (destroyed) return;
    const w = img.clientWidth; const h = img.clientHeight;
    const dpr = win?.devicePixelRatio || 1;
    canvas.style.width = `${w}px`; canvas.style.height = `${h}px`;
    const bw = Math.max(1, Math.round(w * dpr)); const bh = Math.max(1, Math.round(h * dpr));
    if (canvas.width !== bw || canvas.height !== bh) { canvas.width = bw; canvas.height = bh; }
    redraw(); placePopover();
  }
  function redraw() {
    raf = 0; if (destroyed) return;
    const dpr = win?.devicePixelRatio || 1;
    ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const list = drawing ? [...strokes, drawing] : strokes;
    renderStrokesToContext(ctx, canvas.width / dpr, canvas.height / dpr, list, [], { pins: false }); // pins are DOM
    renderPins();
  }
  const scheduleRedraw = () => { if (!raf) raf = (win?.requestAnimationFrame || ((f) => setTimeout(f, 16)))(redraw); };

  function renderPins() {
    const draft = pop && pop.isNew ? [{ ...pop.draft, n: comments.length + 1 }] : [];
    pinsEl.innerHTML = [...comments.map((c, i) => ({ ...c, n: i + 1 })), ...draft].map((c) =>
      `<button type="button" class="sp-pin${pop && (pop.id === c.id) ? " on" : ""}" data-pin="${esc(c.id)}" style="left:${(c.x * 100).toFixed(3)}%;top:${(c.y * 100).toFixed(3)}%;--pin:${esc(c.color)};--pin-ink:${pinTextColor(c.color)}" aria-label="Comment ${c.n}" data-tip="${esc(c.text ? `#${c.n}: ${c.text.slice(0, 80)}` : `#${c.n}`)}">${c.n}</button>`).join("");
  }

  // ---- inline comment popover (textarea + Save + Delete / Cancel), positioned next to its pin
  function openComment(id, draft = null) {
    closePopover(false);
    const existing = comments.find((c) => c.id === id);
    if (!existing && !draft) return;
    pop = { id: existing ? existing.id : draft.id, isNew: !existing, draft: existing ? null : draft };
    const host = wrap.closest(".side-preview") || wrap.parentElement;
    const el = doc.createElement("div");
    el.className = "sp-comment-pop"; el.setAttribute("role", "dialog");
    const n = existing ? comments.indexOf(existing) + 1 : comments.length + 1;
    el.setAttribute("aria-label", `Comment ${n}`);
    el.innerHTML = `<div class="scp-head"><span class="scp-n" style="--pin:${esc((existing || draft).color)};--pin-ink:${pinTextColor((existing || draft).color)}">${n}</span><span>Comment</span></div>`
      + `<textarea rows="3" placeholder="What should change here?" aria-label="Comment text"></textarea>`
      + `<div class="scp-actions"><span class="scp-hint">Enter saves · Shift+Enter new line</span>`
      + `<button type="button" data-scp="${existing ? "delete" : "cancel"}" class="scp-sec">${existing ? "Delete" : "Cancel"}</button>`
      + `<button type="button" data-scp="save" class="scp-save">Save</button></div>`;
    host.appendChild(el); pop.el = el;
    const ta = el.querySelector("textarea"); ta.value = existing?.text || "";
    el.addEventListener("pointerdown", (e) => e.stopPropagation());
    el.addEventListener("mousedown", (e) => e.stopPropagation());
    el.addEventListener("click", (e) => {
      const b = e.target.closest("[data-scp]"); if (!b) return;
      e.stopPropagation();
      if (b.dataset.scp === "save") saveComment(ta.value);
      else if (b.dataset.scp === "delete") deleteComment(pop.id);
      else closePopover();
    });
    ta.addEventListener("keydown", (e) => {
      e.stopPropagation(); // typing never reaches the app's shortcuts (Ctrl+Z here is text undo)
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); saveComment(ta.value); }
      else if (e.key === "Escape") { e.preventDefault(); closePopover(); }
    });
    renderPins(); placePopover();
    ta.focus({ preventScroll: true });
  }
  function placePopover() {
    if (!pop?.el) return;
    const host = pop.el.offsetParent || pop.el.parentElement; if (!host) return;
    const pin = pinsEl.querySelector(`[data-pin="${CSS.escape(pop.id)}"]`);
    const pr = (pin || img).getBoundingClientRect(); const hr = host.getBoundingClientRect();
    const pw = pop.el.offsetWidth || 240; const ph = pop.el.offsetHeight || 120;
    let left = pr.right - hr.left + 8; let top = pr.top - hr.top - 6;
    if (left + pw > hr.width - 6) left = pr.left - hr.left - pw - 8; // flip to the pin's left side
    left = Math.max(6, Math.min(hr.width - pw - 6, left));
    top = Math.max(6, Math.min(hr.height - ph - 6, top));
    pop.el.style.left = `${Math.round(left)}px`; pop.el.style.top = `${Math.round(top)}px`;
  }
  function closePopover(render = true) {
    if (!pop) return;
    pop.el?.remove(); pop = null;
    if (render) renderPins();
  }
  function saveComment(text) {
    if (!pop) return;
    const t = String(text || "").trim();
    if (!t) { if (pop.isNew) closePopover(); else deleteComment(pop.id); return; }
    if (pop.isNew) comments.push({ ...pop.draft, text: t, seq: ++seq });
    else { const c = comments.find((x) => x.id === pop.id); if (c) c.text = t; }
    closePopover(); emit("comment");
  }
  function deleteComment(id) {
    const i = comments.findIndex((c) => c.id === id);
    if (pop?.id === id) closePopover(false);
    if (i >= 0) comments.splice(i, 1);
    renderPins(); emit("delete");
  }

  // ---- pointer input
  const pointAt = (e) => normalizePoint(e.clientX, e.clientY, canvas.getBoundingClientRect());
  function onDown(e) {
    if (e.button !== 0 || destroyed) return;
    e.stopPropagation(); e.preventDefault(); // never a pane drag / hold-move / text selection
    wrap.closest(".side-preview")?.focus?.({ preventScroll: true });
    const p = pointAt(e);
    if (tool === "comment") {
      if (pop) { closePopover(); return; } // a click outside an open popover just dismisses it
      openComment(null, { id: `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, x: p.x, y: p.y, color, text: "" });
      return;
    }
    closePopover();
    drawing = { tool, color, points: tool === "pen" ? [p] : [p, p] };
    try { canvas.setPointerCapture(e.pointerId); } catch { /* synthetic event */ }
    scheduleRedraw();
  }
  function onMove(e) {
    if (!drawing) return;
    const p = pointAt(e);
    if (drawing.tool === "pen") {
      const last = drawing.points[drawing.points.length - 1];
      if (Math.hypot((p.x - last.x) * canvas.clientWidth, (p.y - last.y) * canvas.clientHeight) < 1.5) return;
      drawing.points.push(p);
    } else drawing.points[1] = p;
    scheduleRedraw();
  }
  function onUp(e) {
    if (!drawing) return;
    if (e?.type === "pointerup") onMove(e);
    const s = drawing; drawing = null;
    try { canvas.releasePointerCapture?.(e?.pointerId); } catch { /* not captured */ }
    const [a, b] = [s.points[0], s.points[s.points.length - 1]];
    const tiny = s.tool !== "pen" && Math.hypot(b.x - a.x, b.y - a.y) < MIN_DRAG;
    if (!tiny) { s.seq = ++seq; strokes.push(s); }
    redraw();
    if (!tiny) emit("stroke");
  }
  function onPinClick(e) {
    const b = e.target.closest("[data-pin]"); if (!b) return;
    e.stopPropagation(); e.preventDefault();
    if (pop?.id === b.dataset.pin) return;
    if (pop?.isNew) closePopover(false);
    openComment(b.dataset.pin);
  }
  const stop = (e) => e.stopPropagation();
  canvas.addEventListener("pointerdown", onDown);
  canvas.addEventListener("pointermove", onMove);
  canvas.addEventListener("pointerup", onUp);
  canvas.addEventListener("pointercancel", onUp);
  canvas.addEventListener("lostpointercapture", onUp);
  canvas.addEventListener("mousedown", stop);
  canvas.addEventListener("dblclick", stop); // drawing never toggles the zoom
  pinsEl.addEventListener("pointerdown", stop);
  pinsEl.addEventListener("mousedown", stop);
  pinsEl.addEventListener("click", onPinClick);

  const ro = typeof win?.ResizeObserver === "function" ? new win.ResizeObserver(() => syncSize()) : null;
  ro?.observe(img);
  if (img.complete && img.naturalWidth) syncSize(); else img.addEventListener("load", syncSize, { once: true });

  function setTool(t) {
    if (!ANNO_TOOLS.includes(t)) return;
    tool = t; canvas.dataset.tool = t;
    if (t !== "comment" && pop?.isNew) closePopover();
  }
  setTool("pen");

  return {
    setTool,
    setColor(c) { if (ANNO_COLORS.includes(c)) color = c; },
    get tool() { return tool; },
    get color() { return color; },
    get isEditingComment() { return Boolean(pop); },
    get canvas() { return canvas; },
    getState,
    hasContent: () => hasAnnotation(strokes, comments),
    /** Replace the state without emitting onChange (e.g. the composer chip was removed or the message was sent). */
    setState(s) { closePopover(false); ({ strokes, comments } = cloneAnnotationState(s)); seq = Math.max(0, ...strokes.map((x) => x.seq), ...comments.map((x) => x.seq)); redraw(); },
    undo() {
      closePopover(false);
      const ls = strokes.length ? strokes[strokes.length - 1] : null;
      const lc = comments.reduce((m, c) => (!m || c.seq > m.seq ? c : m), null);
      if (!ls && !lc) { renderPins(); return false; }
      if (lc && (!ls || lc.seq > ls.seq)) comments.splice(comments.indexOf(lc), 1); else strokes.pop();
      redraw(); emit("undo"); return true;
    },
    clear() {
      closePopover(false);
      const had = strokes.length || comments.length;
      strokes = []; comments = []; redraw();
      if (had) emit("clear");
      return Boolean(had);
    },
    openComment: (id) => openComment(id),
    deleteComment,
    closePopover: () => closePopover(),
    syncSize, redraw,
    destroy() {
      destroyed = true; ro?.disconnect(); closePopover(false);
      if (raf) (win?.cancelAnimationFrame || clearTimeout)(raf);
      canvas.remove(); pinsEl.remove();
    },
  };
}
