// v1.3.0 Vector-stroke Sketchpad (dockable stage panel + modal fallback):
//  - Strokes live as lightweight vector records on a transparent layer composited over the Light/Dark board background,
//    so toggling Light <-> Dark NEVER wipes existing drawings and Eraser cleanly cuts alpha without leaving white boxes.
//  - Bounded undo stack (MAX_SKETCH_UNDO = 30 vector snapshots -> kilobytes instead of 97 MB of raw ImageData buffers).

export const MAX_SKETCH_UNDO = 30;
export const MAX_SKETCH_STROKES = 600;
const BG_LIGHT = "#ffffff";
const BG_DARK = "#141821";

/**
 * v1.3.11 SINGLE SOURCE OF TRUTH for pointer -> canvas-bitmap mapping (every Sketchpad tool uses it).
 * Pure geometry (Node-testable): accounts for
 *  - the canvas border + padding (getBoundingClientRect is the BORDER box; the bitmap paints in the CONTENT box),
 *  - object-fit (contain / cover / fill / none / scale-down) + object-position letterboxing inside that content box,
 *  - CSS zoom (.app-root --ui-scale) and scale transforms: rect (visual px) vs layoutW/H (offsetWidth/Height, layout px),
 *  - any backing size (bitmapW x bitmapH) — independent of devicePixelRatio, since the bitmap size is explicit.
 * Returns { x, y, inside } in bitmap pixels; `inside` = the point lands on the painted bitmap (not the letterbox).
 */
export function mapClientToCanvas(clientX, clientY, {
  rect, layoutW, layoutH, bitmapW, bitmapH,
  border = [0, 0, 0, 0], padding = [0, 0, 0, 0], fit = "fill", position = "50% 50%",
} = {}) {
  const rw = Math.max(0, Number(rect?.width) || 0); const rh = Math.max(0, Number(rect?.height) || 0);
  const lw = Number(layoutW) > 0 ? Number(layoutW) : rw; const lh = Number(layoutH) > 0 ? Number(layoutH) : rh;
  const zx = lw > 0 && rw > 0 ? rw / lw : 1; const zy = lh > 0 && rh > 0 ? rh / lh : 1;
  // client px -> layout px relative to the border-box origin
  const lx = (clientX - (Number(rect?.left) || 0)) / zx; const ly = (clientY - (Number(rect?.top) || 0)) / zy;
  const [bt, br, bb, bl] = border.map((n) => Number(n) || 0); const [pt, pr, pb, pl] = padding.map((n) => Number(n) || 0);
  const cw = Math.max(1, lw - bl - br - pl - pr); const ch = Math.max(1, lh - bt - bb - pt - pb);
  const W = Math.max(1, Number(bitmapW) || 1); const H = Math.max(1, Number(bitmapH) || 1);
  let dw = cw; let dh = ch; // "fill"
  const contain = Math.min(cw / W, ch / H);
  if (fit === "contain") { dw = W * contain; dh = H * contain; }
  else if (fit === "cover") { const k = Math.max(cw / W, ch / H); dw = W * k; dh = H * k; }
  else if (fit === "none") { dw = W; dh = H; }
  else if (fit === "scale-down") { const k = Math.min(1, contain); dw = W * k; dh = H * k; }
  const [posX, posY] = parseObjectPosition(position);
  const ox = posX.pct != null ? (cw - dw) * posX.pct : posX.px; const oy = posY.pct != null ? (ch - dh) * posY.pct : posY.px;
  const x = (lx - bl - pl - ox) * W / dw; const y = (ly - bt - pt - oy) * H / dh;
  return { x, y, inside: x >= 0 && y >= 0 && x <= W && y <= H };
}

function parseObjectPosition(value) {
  const kw = { left: 0, top: 0, center: 0.5, right: 1, bottom: 1 };
  const parts = String(value || "").trim().split(/\s+/).filter(Boolean);
  const one = (t) => {
    if (t == null) return { pct: 0.5 };
    if (t in kw) return { pct: kw[t] };
    if (/%$/.test(t)) return { pct: (parseFloat(t) || 0) / 100 };
    const n = parseFloat(t); return Number.isFinite(n) ? { px: n } : { pct: 0.5 };
  };
  let [a, b] = parts;
  if (a === "top" || a === "bottom") [a, b] = [b, a]; // "top left" -> x=left, y=top
  return [one(a), one(b)];
}

/** DOM wrapper: reads live geometry on EVERY event, so sidebar toggles / window resizes / tab switches never go stale. */
export function canvasPointFromEvent(canvas, e) {
  const view = canvas.ownerDocument?.defaultView;
  const cs = view?.getComputedStyle ? view.getComputedStyle(canvas) : {};
  const px = (k) => parseFloat(cs[k]) || 0;
  return mapClientToCanvas(e.clientX, e.clientY, {
    rect: canvas.getBoundingClientRect(), layoutW: canvas.offsetWidth, layoutH: canvas.offsetHeight,
    bitmapW: canvas.width, bitmapH: canvas.height,
    border: [px("borderTopWidth"), px("borderRightWidth"), px("borderBottomWidth"), px("borderLeftWidth")],
    padding: [px("paddingTop"), px("paddingRight"), px("paddingBottom"), px("paddingLeft")],
    fit: cs.objectFit || "fill", position: cs.objectPosition || "50% 50%",
  });
}

function renderStrokesToLayer(layerCtx, strokes, width, height) {
  layerCtx.save();
  layerCtx.setTransform(1, 0, 0, 1, 0, 0);
  layerCtx.globalCompositeOperation = "source-over";
  layerCtx.globalAlpha = 1;
  layerCtx.clearRect(0, 0, width, height);
  // Find the last clear barrier (strokes before it are cleared, yet undoable)
  let start = 0;
  for (let i = strokes.length - 1; i >= 0; i--) {
    if (strokes[i]?.type === "clear") { start = i + 1; break; }
  }
  for (let i = start; i < strokes.length; i++) {
    const s = strokes[i];
    if (s?.type === "image") { drawImageRecord(layerCtx, s); continue; }
    if (!s || !Array.isArray(s.points) || !s.points.length) continue;
    layerCtx.save();
    layerCtx.lineCap = "round";
    layerCtx.lineJoin = "round";
    if (s.tool === "Eraser") {
      layerCtx.globalCompositeOperation = "destination-out";
      layerCtx.globalAlpha = 1;
      layerCtx.strokeStyle = "rgba(0,0,0,1)";
      layerCtx.lineWidth = s.width;
    } else if (s.tool === "Highlighter") {
      layerCtx.globalCompositeOperation = "source-over";
      layerCtx.globalAlpha = 0.35;
      layerCtx.strokeStyle = s.color;
      layerCtx.lineWidth = s.width * 3;
    } else {
      layerCtx.globalCompositeOperation = "source-over";
      layerCtx.globalAlpha = 1;
      layerCtx.strokeStyle = s.color;
      layerCtx.lineWidth = s.width;
    }
    const pts = s.points;
    layerCtx.beginPath();
    layerCtx.moveTo(pts[0][0], pts[0][1]);
    if (pts.length === 1) {
      layerCtx.lineTo(pts[0][0] + 0.01, pts[0][1]);
    } else {
      for (let j = 1; j < pts.length; j++) layerCtx.lineTo(pts[j][0], pts[j][1]);
    }
    layerCtx.stroke();
    layerCtx.restore();
  }
  layerCtx.restore();
}

/** v1.3.31: a pasted image is one layer record, so Undo / Clear / Light-Dark / Eraser / Attach treat it like a stroke. */
function drawImageRecord(layerCtx, rec) {
  if (!rec.img || !(rec.w > 0) || !(rec.h > 0)) return;
  layerCtx.save();
  layerCtx.globalCompositeOperation = "source-over";
  layerCtx.globalAlpha = 1;
  // 1:1 paste stays pixel-crisp (integer offset, no resampling); only a downscaled paste is smoothed.
  layerCtx.imageSmoothingEnabled = !!rec.scaled;
  if (rec.scaled) layerCtx.imageSmoothingQuality = "high";
  layerCtx.drawImage(rec.img, rec.x, rec.y, rec.w, rec.h);
  layerCtx.restore();
}

/**
 * v1.3.31 pure placement: center the image; shrink it (aspect kept) only when it is larger than the canvas.
 * An image that fits keeps its exact 1:1 size at an integer offset so it stays crisp.
 */
export function fitImageToCanvas(imgW, imgH, canvasW, canvasH) {
  const iw = Math.max(1, Number(imgW) || 1); const ih = Math.max(1, Number(imgH) || 1);
  const cw = Math.max(1, Number(canvasW) || 1); const ch = Math.max(1, Number(canvasH) || 1);
  const scale = Math.min(1, cw / iw, ch / ih);
  const w = scale < 1 ? Math.max(1, Math.min(cw, Math.round(iw * scale))) : iw;
  const h = scale < 1 ? Math.max(1, Math.min(ch, Math.round(ih * scale))) : ih;
  return { x: Math.floor((cw - w) / 2), y: Math.floor((ch - h) / 2), w, h, scaled: scale < 1 };
}

const DATA_IMAGE_RE = /^data:image\/[a-z0-9.+-]+(?:;[a-z0-9=.+-]+)*;base64,[a-z0-9+/=\s]+$/i;
const HTML_DATA_IMG_RE = /<img\b[^>]*\bsrc\s*=\s*["'](data:image\/[^"']+)["']/i;

/**
 * v1.3.31: the first pasteable image on a clipboard -> { file } | { dataUrl } | null.
 * Accepts image/* items or files (screenshots, copied images) and image data URLs as plain text or inside copied HTML.
 * Remote http(s) image URLs are ignored on purpose: drawing them would taint the canvas and break Attach (toDataURL).
 */
export function sketchImageFromClipboard(dt) {
  if (!dt) return null;
  for (const it of [...(dt.items || [])]) {
    if (it?.kind === "file" && /^image\//i.test(it.type || "")) { const f = it.getAsFile?.(); if (f) return { file: f }; }
  }
  for (const f of [...(dt.files || [])]) if (/^image\//i.test(f?.type || "")) return { file: f };
  const get = (t) => { try { return String(dt.getData?.(t) || ""); } catch { return ""; } };
  const text = get("text/plain").trim();
  if (DATA_IMAGE_RE.test(text)) return { dataUrl: text.replace(/\s+/g, "") };
  const m = HTML_DATA_IMG_RE.exec(get("text/html"));
  if (m && DATA_IMAGE_RE.test(m[1])) return { dataUrl: m[1].replace(/\s+/g, "") };
  return null;
}

/** v1.3.31: true when the element takes typed text (text inputs keep their native paste). */
export function isTextEntry(el) {
  if (!el || el.nodeType !== 1) return false;
  if (el.isContentEditable) return true;
  const tag = String(el.tagName || "").toUpperCase();
  if (tag === "TEXTAREA") return !el.readOnly && !el.disabled;
  if (tag !== "INPUT") return false;
  const type = String(el.type || "text").toLowerCase();
  return ["text", "search", "url", "email", "tel", "password", "number"].includes(type) && !el.readOnly && !el.disabled;
}

/** v1.3.31: decode a clipboard image source into something drawImage() accepts (same-origin, so export never taints). */
export async function decodeClipboardImage(src, view = globalThis) {
  if (src?.file && typeof view.createImageBitmap === "function") {
    try { return await view.createImageBitmap(src.file); } catch { /* e.g. SVG blobs: fall back to <img> */ }
  }
  const url = src?.file ? view.URL.createObjectURL(src.file) : src?.dataUrl;
  if (!url) throw new Error("no image");
  try {
    const img = new view.Image();
    img.src = url;
    await img.decode();
    return img;
  } finally { if (src?.file) view.URL.revokeObjectURL(url); }
}

/**
 * v1.3.31 SINGLE paste path for both Sketchpad surfaces (dockable panel + modal). Scoped to `root`:
 *  - only events whose target is inside the Sketchpad are handled (it is a root listener, never document-wide),
 *  - a text input inside the Sketchpad keeps its native text paste,
 *  - no image on the clipboard -> the event is left alone.
 * Returns the placement promise when it took the paste, else null.
 */
export function handleSketchPaste(e, { root, board, decode = decodeClipboardImage, onError = () => {} } = {}) {
  if (!e || e.defaultPrevented || !root || !board) return null;
  const target = e.target;
  if (target && typeof root.contains === "function" && !root.contains(target)) return null;
  if (isTextEntry(target)) return null;
  const src = sketchImageFromClipboard(e.clipboardData);
  if (!src) return null;
  e.preventDefault();
  e.stopPropagation(); // the Sketchpad owns this paste: no outer handler may also attach it to chat
  return Promise.resolve().then(() => decode(src)).then((img) => {
    if (root.isConnected === false) return false; // closed while decoding
    return board.addImage(img);
  }).catch((err) => { onError(err); return false; });
}

export function createVectorBoard(canvas, { darkBoard: initDark = false } = {}) {
  const ctx = canvas.getContext("2d");
  const layer = canvas.ownerDocument.createElement("canvas");
  layer.width = canvas.width;
  layer.height = canvas.height;
  const layerCtx = layer.getContext("2d");
  let darkBoard = Boolean(initDark);
  let strokes = [];
  let active = null;
  const undoStack = []; // bounded snapshots of stroke lengths (O(1) memory per entry)

  const bgHex = () => (darkBoard ? BG_DARK : BG_LIGHT);

  function pushUndo() {
    if (undoStack.length >= MAX_SKETCH_UNDO) undoStack.shift();
    undoStack.push(strokes.slice());
  }

  function redraw() {
    if (layer.width !== canvas.width || layer.height !== canvas.height) {
      layer.width = canvas.width;
      layer.height = canvas.height;
    }
    const all = active ? [...strokes, active] : strokes;
    renderStrokesToLayer(layerCtx, all, layer.width, layer.height);
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = "source-over";
    ctx.globalAlpha = 1;
    ctx.fillStyle = bgHex();
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(layer, 0, 0);
    ctx.restore();
  }

  function beginStroke({ tool, color, width, x, y }) {
    pushUndo();
    active = { tool, color, width, points: [[x, y]] };
    redraw();
  }

  function extendStroke(x, y) {
    if (!active) return;
    const pts = active.points;
    const prev = pts[pts.length - 1];
    if (prev && Math.hypot(x - prev[0], y - prev[1]) < 0.75) return;
    pts.push([x, y]);
    redraw();
  }

  function endStroke() {
    if (!active) return;
    strokes.push(active);
    if (strokes.length > MAX_SKETCH_STROKES) strokes = strokes.slice(-MAX_SKETCH_STROKES);
    active = null;
    redraw();
  }

  /** v1.3.31: place a decoded image (ImageBitmap / <img>) as ONE undoable record, centered and fit to the canvas. */
  function addImage(img) {
    const iw = img?.naturalWidth || img?.width || 0; const ih = img?.naturalHeight || img?.height || 0;
    if (!(iw > 0) || !(ih > 0)) return false;
    pushUndo();
    strokes.push({ type: "image", img, ...fitImageToCanvas(iw, ih, canvas.width, canvas.height) });
    if (strokes.length > MAX_SKETCH_STROKES) strokes = strokes.slice(-MAX_SKETCH_STROKES);
    redraw();
    return true;
  }

  function clear() {
    if (!strokes.length || strokes[strokes.length - 1]?.type === "clear") {
      redraw();
      return;
    }
    pushUndo();
    strokes.push({ type: "clear" });
    if (strokes.length > MAX_SKETCH_STROKES) strokes = strokes.slice(-MAX_SKETCH_STROKES);
    redraw();
  }

  function undo() {
    active = null;
    if (!undoStack.length) return false;
    strokes = undoStack.pop();
    redraw();
    return true;
  }

  function setDarkBoard(on) {
    darkBoard = Boolean(on);
    redraw();
  }

  function visibleStrokeCount() {
    let start = 0;
    for (let i = strokes.length - 1; i >= 0; i--) {
      if (strokes[i]?.type === "clear") { start = i + 1; break; }
    }
    return strokes.length - start + (active ? 1 : 0);
  }

  redraw();
  return {
    beginStroke, extendStroke, endStroke, addImage, clear, undo, redraw, setDarkBoard,
    get darkBoard() { return darkBoard; },
    get undoCount() { return undoStack.length; },
    get strokeCount() { return visibleStrokeCount(); },
    get strokes() { return strokes; },
  };
}

export function openSketchpad(attach) {
  const opener = document.activeElement;
  const dialog = document.createElement("dialog");
  dialog.className = "sketchpad";
  dialog.setAttribute("role", "dialog");
  dialog.setAttribute("aria-modal", "true");
  dialog.setAttribute("aria-label", "Sketchpad");
  dialog.innerHTML = `<header><strong>Sketchpad</strong><button aria-label="Close">×</button></header>
    <div class="sketch-tools"><select aria-label="Drawing tool"><option>Pen</option><option>Eraser</option><option>Highlighter</option></select>
    <span class="swatches"></span><label>Width <input type="range" min="1" max="40" value="4"></label></div>
    <canvas width="900" height="540" tabindex="0" aria-label="Drawing surface (Ctrl+V pastes an image)"></canvas>
    <footer><button data-undo>Undo</button><button data-clear>Clear</button><button class="btn primary" data-attach>Attach to Chat</button></footer>`;
  document.body.append(dialog);
  const canvas = dialog.querySelector("canvas");
  const board = createVectorBoard(canvas, { darkBoard: false });
  const tool = dialog.querySelector("select");
  const width = dialog.querySelector("input");
  let color = "#252937"; let pointer = null;
  for (const [name, hex] of Object.entries({ Ink: "#252937", Blue: "#3974e8", Red: "#df4854", Green: "#19a375", Amber: "#efae24", Purple: "#9964dc" })) {
    const b = document.createElement("button");
    b.type = "button";
    b.style.background = hex; b.title = name; b.setAttribute("aria-label", name);
    b.onclick = () => {
      color = hex;
      for (const swatch of b.parentElement.children) swatch.setAttribute("aria-pressed", String(b === swatch));
    };
    dialog.querySelector(".swatches").append(b);
    if (name === "Ink") b.click();
  }
  canvas.onpointerdown = (e) => {
    if (pointer !== null) return;
    const { x, y, inside } = canvasPointFromEvent(canvas, e);
    if (!inside) return; // letterbox margin: not on the drawing surface
    pointer = e.pointerId;
    try { canvas.focus({ preventScroll: true }); } catch { /* ignore */ } // v1.3.31: Ctrl+V now targets the Sketchpad
    try { canvas.setPointerCapture(pointer); } catch { /* synthetic */ }
    board.beginStroke({ tool: tool.value, color, width: Number(width.value) || 4, x, y });
  };
  canvas.onpointermove = (e) => { if (pointer === e.pointerId) { const { x, y } = canvasPointFromEvent(canvas, e); board.extendStroke(x, y); } };
  const finish = () => { if (pointer !== null) { pointer = null; board.endStroke(); } };
  canvas.onlostpointercapture = finish;
  canvas.onpointerup = finish;
  dialog.querySelector("[data-undo]").onclick = () => board.undo();
  dialog.querySelector("[data-clear]").onclick = () => board.clear();
  dialog.querySelector("[data-attach]").onclick = () => { attach({ name: "Sketch.png", dataUrl: canvas.toDataURL("image/png") }); dialog.close(); };
  dialog.addEventListener("paste", (e) => { handleSketchPaste(e, { root: dialog, board }); });
  dialog.querySelector("header button").onclick = () => dialog.close();
  dialog.onclose = () => { dialog.remove(); if (opener?.isConnected) try { opener.focus({ preventScroll: true }); } catch { /* ignore */ } };
  dialog.showModal();
}

/** v1.2.34 / v1.3.0: Dockable Sketchpad stage panel (#view-sketch) with lossless Light/Dark toggle & bounded vector undo. */
export function createSketchpadPanel(root, { attach = () => {}, toast = () => {} } = {}) {
  root.classList.add("sketch-panel");
  root.innerHTML = `
    <div class="sketch-bar">
      <div class="sketch-tools">
        <select class="sketch-tool" aria-label="Drawing tool"><option>Pen</option><option>Eraser</option><option>Highlighter</option></select>
        <span class="swatches"></span>
        <label class="sketch-w">Width <input type="range" min="1" max="40" value="4"></label>
      </div>
      <div class="sketch-acts">
        <button type="button" class="btn sm" data-board data-tip="Toggle light / dark canvas (keeps your drawing)">Light board</button>
        <button type="button" class="btn sm" data-undo>Undo</button>
        <button type="button" class="btn sm" data-clear>Clear</button>
        <button type="button" class="btn sm primary" data-attach>Attach to Chat</button>
      </div>
    </div>
    <div class="sketch-stage" data-no-hold>
      <canvas width="1280" height="760" tabindex="0" aria-label="Sketchpad drawing surface (Ctrl+V pastes an image)"></canvas>
    </div>`;
  const canvas = root.querySelector("canvas");
  const board = createVectorBoard(canvas, { darkBoard: false });
  const tool = root.querySelector("select");
  const width = root.querySelector('input[type="range"]');
  const boardBtn = root.querySelector("[data-board]");
  let color = "#252937"; let pointer = null;

  for (const [name, hex] of Object.entries({ Ink: "#252937", White: "#f3f5f8", Blue: "#3974e8", Red: "#df4854", Green: "#19a375", Amber: "#efae24", Purple: "#9964dc" })) {
    const b = document.createElement("button");
    b.type = "button"; b.style.background = hex; b.title = name; b.setAttribute("aria-label", name);
    b.onclick = () => {
      color = hex;
      for (const s of b.parentElement.children) s.setAttribute("aria-pressed", String(b === s));
    };
    root.querySelector(".swatches").append(b);
    if (name === "Ink") b.click();
  }

  // v1.3.11: the canvas is object-fit: contain inside the stage, so it letterboxes; map via the shared helper.
  canvas.addEventListener("pointerdown", (e) => {
    if (pointer !== null) return;
    const { x, y, inside } = canvasPointFromEvent(canvas, e);
    if (!inside) return; // letterbox margin: not on the drawing surface
    pointer = e.pointerId;
    // v1.3.31 root cause of "paste goes to chat": the canvas could not take focus, so Ctrl+V kept landing in the
    // last focused chat box (whose own paste handler attached the image there). Drawing now focuses the surface.
    try { canvas.focus({ preventScroll: true }); } catch { /* ignore */ }
    try { canvas.setPointerCapture(pointer); } catch { /* synthetic event */ }
    board.beginStroke({ tool: tool.value, color, width: Number(width.value) || 4, x, y });
  });
  canvas.addEventListener("pointermove", (e) => {
    if (pointer === e.pointerId) { const { x, y } = canvasPointFromEvent(canvas, e); board.extendStroke(x, y); }
  });
  const finish = () => { if (pointer !== null) { pointer = null; board.endStroke(); } };
  canvas.addEventListener("lostpointercapture", finish);
  canvas.addEventListener("pointerup", finish);
  canvas.addEventListener("pointercancel", finish);

  // v1.3.0: switching Light <-> Dark ONLY changes the background composite — all vector strokes are preserved 100%.
  boardBtn.onclick = () => {
    board.setDarkBoard(!board.darkBoard);
    boardBtn.textContent = board.darkBoard ? "Dark board" : "Light board";
  };
  root.querySelector("[data-undo]").onclick = () => board.undo();
  root.querySelector("[data-clear]").onclick = () => board.clear();
  // v1.3.31: Ctrl+V anywhere inside the Sketchpad places a clipboard image on the canvas (undoable, kept on Attach).
  root.addEventListener("paste", (e) => {
    handleSketchPaste(e, { root, board, onError: () => toast("Could not read that clipboard image", { error: true }) });
  });
  root.querySelector("[data-attach]").onclick = () => {
    attach({ name: "Sketch.png", dataUrl: canvas.toDataURL("image/png") });
    toast("Sketch attached to your next chat message", { ms: 2000 });
  };
  return {
    clear: () => board.clear(),
    undo: () => board.undo(),
    /** v1.3.31: put keyboard focus on the drawing surface (so Ctrl+V pastes here) unless focus is already inside. */
    focus: () => { if (!root.contains(document.activeElement)) try { canvas.focus({ preventScroll: true }); } catch { /* ignore */ } },
    get darkBoard() { return board.darkBoard; },
    get strokeCount() { return board.strokeCount; },
    get undoCount() { return board.undoCount; },
  };
}
