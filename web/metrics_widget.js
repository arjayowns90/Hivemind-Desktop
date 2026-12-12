// Sidebar System Metrics widget: CPU | GPU | VRAM | RAM pills, big live %, used/total line, 60 s area sparkline.
// Rendering only happens while the widget is visible; the server stops sampling entirely when metrics are OFF.
import { esc } from "./api.js";

const KEYS = [
  { id: "cpu", label: "CPU", pct: "cpuPct" },
  { id: "gpu", label: "GPU", pct: "gpuPct" },
  { id: "vram", label: "VRAM", pct: "vramPct", used: "vramUsedGb", total: "vramTotalGb" },
  { id: "ram", label: "RAM", pct: "ramPct", used: "ramUsedGb", total: "ramTotalGb" },
];
const WINDOW_MS = 60_000;

export function createMetricsWidget(root) {
  let history = []; let sel = localStorage.getItem("hmd_metric_sel") || "ram"; let visible = false;
  root.innerHTML = `
    <div class="m-pills" role="tablist">${KEYS.map((k) => `<button class="m-pill" data-k="${k.id}" role="tab">${k.label}<b data-v="${k.id}">—</b></button>`).join("")}</div>
    <div class="m-main"><span class="m-big" data-big>—</span><span class="m-cap" data-cap></span></div>
    <div class="m-sub" data-sub></div>
    <canvas class="m-canvas" aria-label="60 second history"></canvas>
    <div class="m-foot"><span>60 Seconds</span><span data-last></span></div>
    <div class="m-strip" aria-label="CPU, GPU, VRAM and RAM side by side">${KEYS.map((k) => `<div class="m-cell" data-cell="${k.id}"><span class="m-cl">${k.label}</span><b data-sv="${k.id}">—</b><canvas class="m-spark" data-spark="${k.id}" aria-hidden="true"></canvas></div>`).join("")}</div>`;
  const canvas = root.querySelector("canvas");
  root.querySelectorAll(".m-pill").forEach((b) => b.addEventListener("click", () => { sel = b.dataset.k; localStorage.setItem("hmd_metric_sel", sel); render(); }));
  const sparks = [...root.querySelectorAll("[data-spark]")];
  const ro = new ResizeObserver(() => draw());
  ro.observe(canvas); sparks.forEach((c) => ro.observe(c)); // v1.2: the horizontal edge-dock strip (CSS shows it)

  const latest = () => history[history.length - 1] || null;
  const key = () => KEYS.find((k) => k.id === sel) || KEYS[3];

  function render() {
    const s = latest();
    root.querySelectorAll(".m-pill").forEach((b) => b.classList.toggle("on", b.dataset.k === sel));
    for (const k of KEYS) {
      const v = s?.[k.pct];
      root.querySelector(`[data-v="${k.id}"]`).textContent = v == null ? "—" : `${Math.round(v)}%`;
      root.querySelector(`[data-sv="${k.id}"]`).textContent = v == null ? "—" : `${Math.round(v)}%`;
    }
    const k = key(); const v = s?.[k.pct];
    root.querySelector("[data-big]").textContent = v == null ? (s ? "n/a" : "…") : `${Math.round(v)}%`;
    const total = k.total ? s?.[k.total] : null; const used = k.used ? s?.[k.used] : null;
    root.querySelector("[data-cap]").textContent = total != null ? `${total.toFixed(1)} GB` : (k.id === "cpu" ? `${navigator.hardwareConcurrency || "?"} threads` : "");
    root.querySelector("[data-sub]").textContent = used != null && total != null ? `${used.toFixed(1)}/${total.toFixed(1)} GB` : (k.id === "gpu" && v == null && s ? "GPU counters unavailable" : (k.id === "cpu" ? "all cores" : (k.id === "gpu" ? "3D / compute engine" : "")));
    root.querySelector("[data-last]").textContent = "0";
    draw();
  }

  function draw() {
    if (!visible) return;
    drawSeries(canvas, key());
    for (const c of sparks) drawSeries(c, KEYS.find((k) => k.id === c.dataset.spark));
  }

  function drawSeries(canvas, k) {
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) { canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr); }
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.strokeStyle = "rgba(255,255,255,0.06)"; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(0, h - 0.5); ctx.lineTo(w, h - 0.5); ctx.stroke();
    const now = latest()?.ts || Date.now();
    const pts = history.filter((s) => s[k.pct] != null && now - s.ts <= WINDOW_MS).map((s) => ({ x: w - ((now - s.ts) / WINDOW_MS) * w, y: h - 2 - (Math.max(0, Math.min(100, s[k.pct])) / 100) * (h - 6) }));
    if (!pts.length) return;
    if (pts.length === 1) pts.unshift({ x: Math.max(0, pts[0].x - 4), y: pts[0].y });
    const g = ctx.createLinearGradient(0, 0, 0, h);
    g.addColorStop(0, "rgba(37,132,226,0.85)"); g.addColorStop(1, "rgba(17,64,120,0.25)");
    ctx.beginPath(); ctx.moveTo(pts[0].x, h);
    for (const p of pts) ctx.lineTo(p.x, p.y);
    ctx.lineTo(pts[pts.length - 1].x, h); ctx.closePath();
    ctx.fillStyle = g; ctx.fill();
    ctx.beginPath(); pts.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
    ctx.strokeStyle = "#3b9cff"; ctx.lineWidth = 1.5; ctx.stroke();
  }

  return {
    setVisible(on) { visible = on; root.hidden = !on; if (on) render(); },
    setHistory(h) { history = Array.isArray(h) ? h.slice(-60) : []; render(); },
    push(sample, { draw = true } = {}) { if (!sample) return; history.push(sample); if (history.length > 60) history.shift(); if (visible && draw) render(); },
    /** v1.2.13: redraw now (after samples were recorded with { draw: false } during a divider drag). */
    redraw() { if (visible) render(); },
    get latest() { return latest(); },
    label: () => esc(key().label),
  };
}
