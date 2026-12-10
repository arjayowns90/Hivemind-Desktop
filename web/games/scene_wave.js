// Topographic Wave — ambient Canvas2D scene.
// A flowing height field sampled on a coarse grid and contoured with marching squares.
// The pointer warps the field (contours bend around it) and clicks send out ripples.
// Controls: C = next palette, click / Space = ripple, pointer move = bulge.

import { TWO_PI, clamp, lerp, roundRect } from "./arcade_common.js";

export const meta = {
  id: "wave",
  title: "Topographic Wave",
  hint: "Move the pointer to bend the contours, click for ripples, C to change palette",
};

const PALETTES = [
  { name: "AMBER / TEAL", lo: [45, 212, 191], hi: [245, 185, 66], bg: [6, 9, 13] },
  { name: "HONEY", lo: [146, 84, 22], hi: [253, 224, 140], bg: [10, 8, 5] },
  { name: "GLACIER", lo: [56, 189, 248], hi: [196, 181, 253], bg: [5, 8, 16] },
  { name: "PHOSPHOR", lo: [22, 120, 60], hi: [134, 239, 172], bg: [3, 10, 6] },
  { name: "EMBER", lo: [190, 24, 93], hi: [251, 146, 60], bg: [12, 5, 8] },
];

const MAX_NODES = 12500;      // grid node budget per frame (keeps 1100x800 well under a few ms)
const MIN_CELL = 6;
const LEVEL_MIN = -1.5, LEVEL_STEP = 0.15, LEVELS = 21;
const MAJOR_EVERY = 4;
const MAX_RIPPLES = 8;

// Marching-squares edge pairs per case. Edges: 0 top, 1 right, 2 bottom, 3 left.
const CASES = [
  [], [3, 2], [2, 1], [3, 1], [0, 1], [0, 1, 3, 2], [0, 2], [0, 3],
  [0, 3], [0, 2], [0, 3, 2, 1], [0, 1], [3, 1], [2, 1], [3, 2], [],
];

export function create(api) {
  let W = Math.max(0, api?.width || 0), H = Math.max(0, api?.height || 0);
  let time = 0;
  let palIdx = 0, palBlend = 1, prevPal = 0;
  let cell = MIN_CELL, cols = 0, rows = 0;
  let field = new Float32Array(0);
  const segs = [];             // per-level flat [x1,y1,x2,y2,...]
  const segN = new Int32Array(LEVELS);
  for (let i = 0; i < LEVELS; i++) segs.push([]);

  // Pointer state (smoothed).
  let ptrX = 0, ptrY = 0, ptrSX = 0, ptrSY = 0, ptrAmp = 0, ptrIdle = 99;
  let lastRippleX = -1e9, lastRippleY = -1e9;
  const ripples = [];

  const scene = {
    score: 0,
    resize,
    update,
    draw,
    onKey,
    onPointer,
    destroy() { ripples.length = 0; },
  };

  function resize(w, h) {
    W = Math.max(0, Number(w) || 0); H = Math.max(0, Number(h) || 0);
    if (W <= 0 || H <= 0) { cols = rows = 0; return; }
    cell = Math.max(MIN_CELL, Math.ceil(Math.sqrt((W * H) / MAX_NODES)));
    cols = Math.ceil(W / cell) + 1;
    rows = Math.ceil(H / cell) + 1;
    const need = (cols + 1) * (rows + 1);
    if (field.length < need) field = new Float32Array(need);
    if (ptrIdle > 50) { ptrX = ptrSX = W * 0.5; ptrY = ptrSY = H * 0.5; }
  }

  function addRipple(x, y, amp) {
    if (ripples.length >= MAX_RIPPLES) ripples.shift();
    ripples.push({ x, y, age: 0, amp });
  }

  function onKey(code, down) {
    if (code === "KeyC") {
      if (down) { prevPal = palIdx; palIdx = (palIdx + 1) % PALETTES.length; palBlend = 0; }
      return true;
    }
    if (code === "Space") { if (down) addRipple(ptrSX || W / 2, ptrSY || H / 2, 0.9); return true; }
    return false;
  }

  function onPointer(type, x, y) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    ptrX = x; ptrY = y; ptrIdle = 0;
    if (type === "down") { addRipple(x, y, 1.0); lastRippleX = x; lastRippleY = y; }
    else if (type === "move") {
      const d2 = (x - lastRippleX) ** 2 + (y - lastRippleY) ** 2;
      if (d2 > 140 * 140) { addRipple(x, y, 0.28); lastRippleX = x; lastRippleY = y; }
    }
  }

  function update(dt) {
    dt = clamp(Number(dt) || 0, 0, 0.05);
    time += dt;
    ptrIdle += dt;
    palBlend = Math.min(1, palBlend + dt * 1.5);
    const k = Math.min(1, dt * 6);
    ptrSX += (ptrX - ptrSX) * k; ptrSY += (ptrY - ptrSY) * k;
    const target = ptrIdle < 4 ? 1 : 0;
    ptrAmp += (target - ptrAmp) * Math.min(1, dt * 2);
    for (let i = ripples.length - 1; i >= 0; i--) {
      ripples[i].age += dt;
      if (ripples[i].age > 4.5) ripples.splice(i, 1);
    }
  }

  // ---- Field ----
  function computeField() {
    const ref = 1 / 230;                       // feature scale in px (size independent)
    const t = time;
    const sigma = Math.max(70, Math.min(W, H) * 0.13);
    const inv2s2 = 1 / (2 * sigma * sigma);
    const warpK = 0.9 * ptrAmp;
    const bulge = 0.55 * ptrAmp;
    const rc = Math.max(W, H) * 0.32;          // ripple ring speed px/s
    const rw = Math.max(26, Math.min(W, H) * 0.05);
    const rk = TWO_PI / Math.max(40, rw * 1.6);
    const nR = ripples.length;
    const stride = cols + 1;
    for (let j = 0; j <= rows; j++) {
      const y = j * cell;
      for (let i = 0; i <= cols; i++) {
        const x = i * cell;
        // Pointer warp: push sample positions away so contours flow around the pointer.
        let sx = x, sy = y, extra = 0;
        if (ptrAmp > 0.01) {
          const dx = x - ptrSX, dy = y - ptrSY, g = Math.exp(-(dx * dx + dy * dy) * inv2s2);
          sx -= dx * g * warpK; sy -= dy * g * warpK;
          extra += bulge * g;
        }
        for (let r = 0; r < nR; r++) {
          const rp = ripples[r];
          const dx = x - rp.x, dy = y - rp.y, d = Math.sqrt(dx * dx + dy * dy);
          const off = d - rp.age * rc;
          if (off > rw * 3 || off < -rw * 3) continue;
          extra += rp.amp * Math.exp(-rp.age * 0.9) * Math.exp(-(off * off) / (2 * rw * rw)) * Math.cos(off * rk);
        }
        const nx = sx * ref, ny = sy * ref;
        const v =
          0.55 * Math.sin(nx * 1.1 + t * 0.32 + Math.sin(ny * 0.7 + t * 0.21) * 1.4) +
          0.38 * Math.sin(ny * 1.55 - t * 0.27 + Math.cos(nx * 0.85 - t * 0.17) * 1.2) +
          0.22 * Math.sin((nx + ny) * 2.3 + t * 0.48) +
          0.12 * Math.sin(nx * 3.7 - ny * 2.9 - t * 0.6);
        field[j * stride + i] = v + extra;
      }
    }
  }

  function pushSeg(l, x1, y1, x2, y2) {
    const arr = segs[l], n = segN[l];
    arr[n] = x1; arr[n + 1] = y1; arr[n + 2] = x2; arr[n + 3] = y2;
    segN[l] = n + 4;
  }

  function contour() {
    segN.fill(0);
    const stride = cols + 1;
    const ex = [0, 0, 0, 0], ey = [0, 0, 0, 0];
    for (let j = 0; j < rows; j++) {
      const y0 = j * cell, y1 = y0 + cell;
      for (let i = 0; i < cols; i++) {
        const a = field[j * stride + i], b = field[j * stride + i + 1];
        const d = field[(j + 1) * stride + i], c = field[(j + 1) * stride + i + 1];
        let mn = a, mx = a;
        if (b < mn) mn = b; else if (b > mx) mx = b;
        if (c < mn) mn = c; else if (c > mx) mx = c;
        if (d < mn) mn = d; else if (d > mx) mx = d;
        let lo = Math.ceil((mn - LEVEL_MIN) / LEVEL_STEP), hi = Math.floor((mx - LEVEL_MIN) / LEVEL_STEP);
        if (hi < 0 || lo >= LEVELS || hi < lo) continue;
        if (lo < 0) lo = 0;
        if (hi >= LEVELS) hi = LEVELS - 1;
        const x0 = i * cell, x1 = x0 + cell;
        for (let l = lo; l <= hi; l++) {
          const L = LEVEL_MIN + l * LEVEL_STEP;
          const idx = (a > L ? 8 : 0) | (b > L ? 4 : 0) | (c > L ? 2 : 0) | (d > L ? 1 : 0);
          const cs = CASES[idx];
          if (!cs.length) continue;
          // Edge intersection points (only computed lazily via small arrays).
          for (let e = 0; e < cs.length; e++) {
            const ed = cs[e];
            if (ed === 0) { ex[e] = x0 + ((L - a) / ((b - a) || 1e-6)) * cell; ey[e] = y0; }
            else if (ed === 1) { ex[e] = x1; ey[e] = y0 + ((L - b) / ((c - b) || 1e-6)) * cell; }
            else if (ed === 2) { ex[e] = x0 + ((L - d) / ((c - d) || 1e-6)) * cell; ey[e] = y1; }
            else { ex[e] = x0; ey[e] = y0 + ((L - a) / ((d - a) || 1e-6)) * cell; }
          }
          pushSeg(l, ex[0], ey[0], ex[1], ey[1]);
          if (cs.length === 4) pushSeg(l, ex[2], ey[2], ex[3], ey[3]);
        }
      }
    }
  }

  // ---- Rendering ----
  function palColor(which) {
    const A = PALETTES[prevPal][which], B = PALETTES[palIdx][which];
    return [lerp(A[0], B[0], palBlend), lerp(A[1], B[1], palBlend), lerp(A[2], B[2], palBlend)];
  }

  function draw(ctx, w, h) {
    if (!ctx) return;
    if ((w && w !== W) || (h && h !== H) || (W > 0 && cols === 0)) resize(w || W, h || H);
    if (W <= 0 || H <= 0 || cols <= 0) return;

    const bgc = palColor("bg"), lo = palColor("lo"), hi = palColor("hi");
    ctx.fillStyle = `rgb(${bgc[0] | 0},${bgc[1] | 0},${bgc[2] | 0})`;
    ctx.fillRect(0, 0, W, H);
    // Soft centre lift.
    const m = Math.min(W, H);
    const rg = ctx.createRadialGradient(W * 0.5, H * 0.45, 0, W * 0.5, H * 0.45, Math.max(W, H) * 0.7);
    rg.addColorStop(0, `rgba(${hi[0] | 0},${hi[1] | 0},${hi[2] | 0},0.06)`);
    rg.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = rg; ctx.fillRect(0, 0, W, H);

    // Survey grid.
    const gs = Math.max(60, Math.round(m / 8));
    ctx.strokeStyle = "rgba(255,255,255,0.035)"; ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = gs; x < W; x += gs) { ctx.moveTo(x + 0.5, 0); ctx.lineTo(x + 0.5, H); }
    for (let y = gs; y < H; y += gs) { ctx.moveTo(0, y + 0.5); ctx.lineTo(W, y + 0.5); }
    ctx.stroke();

    computeField();
    contour();

    ctx.lineCap = "round"; ctx.lineJoin = "round";
    for (let l = 0; l < LEVELS; l++) {
      const n = segN[l];
      if (!n) continue;
      const t = l / (LEVELS - 1);
      const r = lerp(lo[0], hi[0], t) | 0, g = lerp(lo[1], hi[1], t) | 0, b = lerp(lo[2], hi[2], t) | 0;
      const arr = segs[l];
      ctx.beginPath();
      for (let k = 0; k < n; k += 4) { ctx.moveTo(arr[k], arr[k + 1]); ctx.lineTo(arr[k + 2], arr[k + 3]); }
      const major = l % MAJOR_EVERY === 0;
      if (major) {
        ctx.strokeStyle = `rgba(${r},${g},${b},0.13)`; ctx.lineWidth = 5; ctx.stroke();
        ctx.strokeStyle = `rgba(${r},${g},${b},0.95)`; ctx.lineWidth = 1.6; ctx.stroke();
      } else {
        ctx.strokeStyle = `rgba(${r},${g},${b},${0.3 + 0.35 * t})`; ctx.lineWidth = 1; ctx.stroke();
      }
    }

    // Ripple rings (faint guide).
    const rc = Math.max(W, H) * 0.32;
    for (const rp of ripples) {
      const rad = rp.age * rc;
      const a = Math.max(0, 0.22 * rp.amp * (1 - rp.age / 4.5));
      if (a <= 0.005 || rad < 1) continue;
      ctx.strokeStyle = `rgba(${hi[0] | 0},${hi[1] | 0},${hi[2] | 0},${a})`; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.arc(rp.x, rp.y, rad, 0, TWO_PI); ctx.stroke();
    }

    // Pointer reticle + elevation readout.
    if (ptrAmp > 0.05) {
      const a = ptrAmp;
      ctx.strokeStyle = `rgba(245,185,66,${0.6 * a})`; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.arc(ptrSX, ptrSY, 10, 0, TWO_PI);
      ctx.moveTo(ptrSX - 18, ptrSY); ctx.lineTo(ptrSX - 13, ptrSY);
      ctx.moveTo(ptrSX + 13, ptrSY); ctx.lineTo(ptrSX + 18, ptrSY);
      ctx.moveTo(ptrSX, ptrSY - 18); ctx.lineTo(ptrSX, ptrSY - 13);
      ctx.moveTo(ptrSX, ptrSY + 13); ctx.lineTo(ptrSX, ptrSY + 18);
      ctx.stroke();
      const gi = clamp(Math.round(ptrSX / cell), 0, cols), gj = clamp(Math.round(ptrSY / cell), 0, rows);
      const elev = field[gj * (cols + 1) + gi] || 0;
      ctx.globalAlpha = a;
      ctx.fillStyle = "#f5b942"; ctx.font = "600 11px ui-monospace, Consolas, monospace";
      ctx.textAlign = "left"; ctx.textBaseline = "middle";
      ctx.fillText(`${elev >= 0 ? "+" : ""}${(elev * 1000).toFixed(0)} m`, ptrSX + 22, ptrSY - 12);
      ctx.globalAlpha = 1;
    }

    // Vignette.
    const vg = ctx.createRadialGradient(W / 2, H / 2, m * 0.4, W / 2, H / 2, Math.max(W, H) * 0.78);
    vg.addColorStop(0, "rgba(0,0,0,0)"); vg.addColorStop(1, "rgba(0,0,0,0.55)");
    ctx.fillStyle = vg; ctx.fillRect(0, 0, W, H);

    // Label.
    const text = `TOPOGRAPHIC  -  ${PALETTES[palIdx].name}`;
    ctx.font = "700 12px ui-monospace, Consolas, monospace";
    const tw = ctx.measureText(text).width || 120;
    ctx.fillStyle = "rgba(10,12,16,0.62)";
    roundRect(ctx, 14, 12, tw + 28, 28, 8); ctx.fill();
    ctx.strokeStyle = "rgba(245,185,66,0.45)"; ctx.lineWidth = 1; ctx.stroke();
    ctx.fillStyle = "#f5b942"; ctx.textAlign = "left"; ctx.textBaseline = "middle";
    ctx.fillText(text, 28, 26);
    ctx.fillStyle = "rgba(255,255,255,0.45)"; ctx.font = "500 11px system-ui, 'Segoe UI', sans-serif";
    ctx.fillText("C: palette  |  click: ripple", 16, 52);
  }

  resize(W, H);
  return scene;
}
