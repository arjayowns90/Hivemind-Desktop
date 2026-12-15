// v1.3.0 Vector-stroke Sketchpad (dockable stage panel + modal fallback):
//  - Strokes live as lightweight vector records on a transparent layer composited over the Light/Dark board background,
//    so toggling Light <-> Dark NEVER wipes existing drawings and Eraser cleanly cuts alpha without leaving white boxes.
//  - Bounded undo stack (MAX_SKETCH_UNDO = 30 vector snapshots -> kilobytes instead of 97 MB of raw ImageData buffers).

export const MAX_SKETCH_UNDO = 30;
export const MAX_SKETCH_STROKES = 600;
const BG_LIGHT = "#ffffff";
const BG_DARK = "#141821";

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

function createVectorBoard(canvas, { darkBoard: initDark = false } = {}) {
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
    beginStroke, extendStroke, endStroke, clear, undo, redraw, setDarkBoard,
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
    <canvas width="900" height="540" aria-label="Drawing surface"></canvas>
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
  const point = (e) => {
    const r = canvas.getBoundingClientRect();
    return [(e.clientX - r.left) * canvas.width / Math.max(1, r.width), (e.clientY - r.top) * canvas.height / Math.max(1, r.height)];
  };
  canvas.onpointerdown = (e) => {
    if (pointer !== null) return;
    pointer = e.pointerId;
    try { canvas.setPointerCapture(pointer); } catch { /* synthetic */ }
    const [x, y] = point(e);
    board.beginStroke({ tool: tool.value, color, width: Number(width.value) || 4, x, y });
  };
  canvas.onpointermove = (e) => { if (pointer === e.pointerId) { const [x, y] = point(e); board.extendStroke(x, y); } };
  const finish = () => { if (pointer !== null) { pointer = null; board.endStroke(); } };
  canvas.onlostpointercapture = finish;
  canvas.onpointerup = finish;
  dialog.querySelector("[data-undo]").onclick = () => board.undo();
  dialog.querySelector("[data-clear]").onclick = () => board.clear();
  dialog.querySelector("[data-attach]").onclick = () => { attach({ name: "Sketch.png", dataUrl: canvas.toDataURL("image/png") }); dialog.close(); };
  dialog.querySelector("header button").onclick = () => dialog.close();
  dialog.onclose = () => { dialog.remove(); if (opener?.isConnected) try { opener.focus({ preventScroll: true }); } catch { /* ignore */ } };
  dialog.showModal();
}

/** v1.2.34 / v1.3.0: Dockable Sketchpad stage panel (#view-sketch) with lossless Light/Dark toggle & bounded vector undo. */
export function createSketchpadPanel(root, { attach = () => {}, toast = () => {} } = {}) {
  root.classList.add("sketch-panel");
  root.innerHTML = `
    <div class="sketch-bar" data-no-hold>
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
      <canvas width="1280" height="760" aria-label="Sketchpad drawing surface"></canvas>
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

  const point = (e) => {
    const r = canvas.getBoundingClientRect();
    return [(e.clientX - r.left) * canvas.width / Math.max(1, r.width), (e.clientY - r.top) * canvas.height / Math.max(1, r.height)];
  };

  canvas.addEventListener("pointerdown", (e) => {
    if (pointer !== null) return;
    pointer = e.pointerId;
    try { canvas.setPointerCapture(pointer); } catch { /* synthetic event */ }
    const [x, y] = point(e);
    board.beginStroke({ tool: tool.value, color, width: Number(width.value) || 4, x, y });
  });
  canvas.addEventListener("pointermove", (e) => {
    if (pointer === e.pointerId) { const [x, y] = point(e); board.extendStroke(x, y); }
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
  root.querySelector("[data-attach]").onclick = () => {
    attach({ name: "Sketch.png", dataUrl: canvas.toDataURL("image/png") });
    toast("Sketch attached to your next chat message", { ms: 2000 });
  };
  return {
    clear: () => board.clear(),
    undo: () => board.undo(),
    get darkBoard() { return board.darkBoard; },
    get strokeCount() { return board.strokeCount; },
    get undoCount() { return board.undoCount; },
  };
}
