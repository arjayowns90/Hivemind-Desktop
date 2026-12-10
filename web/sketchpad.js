export function openSketchpad(attach) {
  const dialog = document.createElement("dialog");
  dialog.className = "sketchpad";
  dialog.setAttribute("aria-label", "Sketchpad");
  dialog.innerHTML = `<header><strong>Sketchpad</strong><button aria-label="Close">×</button></header>
    <div class="sketch-tools"><select aria-label="Drawing tool"><option>Pen</option><option>Eraser</option><option>Highlighter</option></select>
    <span class="swatches"></span><label>Width <input type="range" min="1" max="40" value="4"></label></div>
    <canvas width="900" height="540" aria-label="Drawing surface"></canvas>
    <footer><button data-undo>Undo</button><button data-clear>Clear</button><button class="btn primary" data-attach>Attach to Chat</button></footer>`;
  document.body.append(dialog);
  const canvas = dialog.querySelector("canvas");
  const ctx = canvas.getContext("2d");
  const tool = dialog.querySelector("select");
  const width = dialog.querySelector("input");
  let color, pointer = null;
  const history = [];
  function remember() {
    if (history.length === 20) history.shift();
    history.push(ctx.getImageData(0, 0, canvas.width, canvas.height));
  }
  for (const [name, hex] of Object.entries({ Ink: "#252937", Blue: "#3974e8", Red: "#df4854", Green: "#19a375", Amber: "#efae24", Purple: "#9964dc" })) {
    const b = document.createElement("button");
    b.style.background = hex; b.title = name; b.setAttribute("aria-label", name);
    b.onclick = () => {
      color = hex;
      for (const swatch of b.parentElement.children) swatch.setAttribute("aria-pressed", String(b === swatch));
    };
    dialog.querySelector(".swatches").append(b);
    if (!color) b.click();
  }
  function clear() {
    ctx.globalAlpha = 1; ctx.fillStyle = "white"; ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
  clear();
  function point(e) {
    const r = canvas.getBoundingClientRect();
    return [(e.clientX - r.left) * canvas.width / r.width, (e.clientY - r.top) * canvas.height / r.height];
  }
  function stroke() {
    ctx.putImageData(history.at(-1), 0, 0);
    ctx.stroke();
  }
  canvas.onpointerdown = e => {
    if (pointer !== null) return;
    remember(); pointer = e.pointerId; canvas.setPointerCapture(pointer);
    ctx.strokeStyle = tool.value === "Eraser" ? "white" : color;
    ctx.globalAlpha = tool.value === "Highlighter" ? .35 : 1;
    ctx.lineWidth = Number(width.value) * (tool.value === "Highlighter" ? 3 : 1);
    ctx.lineCap = ctx.lineJoin = "round";
    const [x,y] = point(e);
    ctx.beginPath(); ctx.moveTo(x,y); ctx.lineTo(x + .01,y); stroke();
  };
  canvas.onpointermove = e => { if (pointer === e.pointerId) { ctx.lineTo(...point(e)); stroke(); } };
  canvas.onlostpointercapture = () => { pointer = null; };
  dialog.querySelector("[data-undo]").onclick = () => { if (history.length) ctx.putImageData(history.pop(), 0, 0); };
  dialog.querySelector("[data-clear]").onclick = () => { remember(); clear(); };
  dialog.querySelector("[data-attach]").onclick = () => { attach({ name: "Sketch.png", dataUrl: canvas.toDataURL("image/png") }); dialog.close(); };
  dialog.querySelector("header button").onclick = () => dialog.close();
  dialog.onclose = () => dialog.remove();
  dialog.showModal();
}
