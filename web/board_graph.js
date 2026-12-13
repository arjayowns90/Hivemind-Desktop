// Board & Graph tab: honeycomb canvas graph (Queen hub + worker hexes + animated pulses), live task stream table,
// and the Worker Inspector drawer with clickable Review Council scorecards and iteration history.
import { esc, providerColor, longName, fmtElapsed } from "./api.js";
import { beeDisplayName } from "./bees_panel.js"; // v1.2.15: readable bee names, never the raw id

const TWO_PI = Math.PI * 2;

function hex(ctx, cx, cy, r) {
  ctx.beginPath();
  for (let i = 0; i < 6; i++) { const a = Math.PI / 6 + (i * Math.PI) / 3; const x = cx + Math.cos(a) * r, y = cy + Math.sin(a) * r; i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); }
  ctx.closePath();
}

export function createBoard(root, { onStop } = {}) {
  root.innerHTML = `<div class="board">
    <div class="graph-wrap"><canvas aria-label="Honeycomb worker graph"></canvas>
      <div class="graph-legend"><span><i style="background:#ef4444"></i>Queen Bee</span><span><i style="background:#60a5fa"></i>working</span><span><i style="background:#34d399"></i>done</span><span><i style="background:#6b7280"></i>stopped / failed</span></div></div>
    <div class="stream"><table class="tasks"><thead><tr><th>WORKER</th><th>PROVIDER</th><th>STATUS</th><th>TASK</th><th>ELAPSED</th></tr></thead><tbody></tbody></table></div>
    <aside class="inspector" aria-label="Worker inspector"></aside>
  </div>`;
  const canvas = root.querySelector("canvas");
  const tbody = root.querySelector("tbody");
  const insp = root.querySelector(".inspector");
  let workers = []; let council = { seats: [], quick: [] }; let visible = false; let raf = 0; let nodes = []; let selected = null; let hover = null;
  const ro = new ResizeObserver(() => { if (visible) layout(); });
  ro.observe(canvas);

  const recent = () => workers.filter((w) => w.role !== "queen").slice(-14);

  function layout() {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    const list = recent();
    const r = Math.max(18, Math.min(34, Math.min(w, h) / 9));
    const cx = w / 2, cy = h / 2 + 8;
    // honeycomb rings around the Queen hub (axial coordinates, pointy-top hexes)
    const DIRS = [[1, 0], [1, -1], [0, -1], [-1, 0], [-1, 1], [0, 1]];
    const ring = [];
    for (let k = 1; ring.length < list.length && k < 5; k++) {
      let q = DIRS[4][0] * k, s = DIRS[4][1] * k;
      for (let d = 0; d < 6; d++) for (let j = 0; j < k; j++) { ring.push([q, s]); q += DIRS[d][0]; s += DIRS[d][1]; }
    }
    const size = r * 1.12;
    nodes = list.map((wk, i) => {
      const [q, s] = ring[i] || [0, 0];
      return { w: wk, x: cx + size * Math.sqrt(3) * (q + s / 2), y: cy + size * 1.5 * s, r };
    });
    nodes.queen = { x: cx, y: cy, r: r * 1.15 };
  }

  function draw(t) {
    raf = visible ? requestAnimationFrame(draw) : 0;
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    if (canvas.width !== Math.round(w * dpr)) { canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr); layout(); }
    if (!nodes.queen) layout();
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    // faint background honeycomb
    ctx.strokeStyle = "rgba(255,255,255,0.035)"; ctx.lineWidth = 1;
    const br = 26, bx = br * Math.sqrt(3), by = br * 1.5;
    for (let y = -br, row = 0; y < h + br; y += by, row++) for (let x = (row % 2) * bx / 2 - bx; x < w + bx; x += bx) { hex(ctx, x, y, br); ctx.stroke(); }
    const Q = nodes.queen;
    // edges + pulses
    for (const n of nodes) {
      const working = n.w.status === "working";
      ctx.strokeStyle = working ? "rgba(96,165,250,0.45)" : "rgba(255,255,255,0.08)";
      ctx.lineWidth = working ? 1.5 : 1;
      ctx.beginPath(); ctx.moveTo(Q.x, Q.y); ctx.lineTo(n.x, n.y); ctx.stroke();
      if (working) {
        for (let k = 0; k < 2; k++) {
          const p = ((t / 1400) + k / 2 + n.x * 0.001) % 1;
          const px = Q.x + (n.x - Q.x) * p, py = Q.y + (n.y - Q.y) * p;
          ctx.fillStyle = `rgba(245,185,66,${0.9 - p * 0.5})`;
          ctx.beginPath(); ctx.arc(px, py, 2.6, 0, TWO_PI); ctx.fill();
        }
      }
    }
    // queen hub
    const pulse = 1 + Math.sin(t / 500) * 0.04;
    hex(ctx, Q.x, Q.y, Q.r * pulse); ctx.fillStyle = "rgba(239,68,68,0.16)"; ctx.fill();
    ctx.strokeStyle = "#ef4444"; ctx.lineWidth = 2; ctx.stroke();
    ctx.fillStyle = "#fecaca"; ctx.font = "600 11px Segoe UI, system-ui"; ctx.textAlign = "center"; ctx.textBaseline = "middle";
    ctx.fillText("Queen Bee", Q.x, Q.y - 5); ctx.fillStyle = "#9ca3af"; ctx.font = "10px Segoe UI, system-ui"; ctx.fillText("Fable · High", Q.x, Q.y + 9);
    for (const n of nodes) {
      const col = n.w.status === "working" ? "#60a5fa" : n.w.status === "done" ? "#34d399" : "#6b7280";
      hex(ctx, n.x, n.y, n.r);
      ctx.fillStyle = n === hover || n.w.id === selected ? "rgba(255,255,255,0.09)" : "rgba(17,19,23,0.92)"; ctx.fill();
      ctx.strokeStyle = col; ctx.lineWidth = n.w.id === selected ? 2.4 : 1.4; ctx.stroke();
      ctx.fillStyle = providerColor(n.w.providerId); ctx.beginPath(); ctx.arc(n.x, n.y - n.r * 0.42, 3, 0, TWO_PI); ctx.fill();
      ctx.fillStyle = "#e5e7eb"; ctx.font = "600 10px Segoe UI, system-ui";
      const name = String(beeDisplayName(n.w)).replace(/^worker-/, ""); ctx.fillText(name.length > 12 ? name.slice(0, 11) + "…" : name, n.x, n.y + 2);
      ctx.fillStyle = "#9ca3af"; ctx.font = "9.5px Segoe UI, system-ui"; ctx.fillText(longName(n.w.providerId || "").split(" ").pop(), n.x, n.y + 14);
    }
    if (!nodes.length) { ctx.fillStyle = "#6b7280"; ctx.font = "12px Segoe UI, system-ui"; ctx.fillText("No workers yet — dispatch work from Chat", w / 2, Q.y + Q.r + 24); }
  }

  const hit = (e) => { const r = canvas.getBoundingClientRect(); const x = e.clientX - r.left, y = e.clientY - r.top; return nodes.find((n) => (n.x - x) ** 2 + (n.y - y) ** 2 < n.r * n.r) || null; };
  canvas.addEventListener("mousemove", (e) => { hover = hit(e); canvas.style.cursor = hover ? "pointer" : "default"; });
  canvas.addEventListener("click", (e) => { const n = hit(e); if (n) inspect(n.w.id); });

  function renderTable() {
    const rows = [...workers].filter((w) => w.role !== "queen").reverse().slice(0, 100);
    tbody.innerHTML = rows.length ? rows.map((w) => `<tr data-id="${esc(w.id)}">
      <td title="${esc(w.id)}"><span style="color:${providerColor(w.providerId)}">●</span> ${esc(beeDisplayName(w))}</td><td>${esc(longName(w.providerId || "—"))}</td>
      <td><span class="st-pill st-${esc(w.status)}">${esc(w.status)}</span></td><td title="${esc(w.task)}">${esc(w.task || "")}</td>
      <td>${w.startedAt ? fmtElapsed((w.endedAt || Date.now()) - w.startedAt) : "—"}</td></tr>`).join("")
      : `<tr><td colspan="5" class="muted" style="padding:16px 10px">The task stream is empty.</td></tr>`;
  }
  tbody.addEventListener("click", (e) => { const tr = e.target.closest("tr[data-id]"); if (tr) inspect(tr.dataset.id); });

  function inspect(id) {
    const w = workers.find((x) => x.id === id);
    if (!w) return;
    selected = id;
    const reviews = Array.isArray(w.reviews) ? w.reviews : [];
    const seats = reviews.length ? reviews : (council.seats || []).map((s) => ({ seat: s, score: null, verdict: "pending", notes: "No council review recorded for this worker yet." }));
    const iters = Array.isArray(w.iterations) && w.iterations.length ? w.iterations : [{ title: `Started on ${longName(w.providerId || "")}`, at: w.startedAt }, ...(w.endedAt ? [{ title: `Finished: ${w.status}`, at: w.endedAt }] : [])];
    insp.innerHTML = `<button class="close" aria-label="Close">×</button>
      <h3 title="${esc(w.id)}">${esc(beeDisplayName(w))}</h3>
      <div class="muted" style="font-size:12px">${esc(longName(w.providerId || ""))} · <span class="st-pill st-${esc(w.status)}">${esc(w.status)}</span>${w.readOnly === false ? " · edit mode" : w.readOnly ? " · read-only" : ""}</div>
      <div class="insp-sec"><h4>TASK</h4><div style="font-size:12.5px">${esc(w.task || "—")}</div></div>
      <div class="insp-sec"><h4>REVIEW COUNCIL SCORECARDS</h4><div class="scorecards">${seats.map((s) => {
        const sc = s.score == null ? "—" : `${s.score}/10`; const col = s.verdict === "approve" ? "#34d399" : s.verdict === "revise" ? "#fbbf24" : s.verdict === "reject" ? "#f87171" : "#9ca3af";
        return `<div class="scard"><div class="sc-top"><span>${esc(longName(s.seat))}</span><span style="color:${providerColor(s.seat)}">●</span></div><div class="sc-score">${esc(sc)}</div><div class="sc-verdict" style="color:${col}">${esc(s.verdict || "")}</div><div class="sc-notes">${esc(s.notes || "")}</div></div>`;
      }).join("")}</div></div>
      <div class="insp-sec"><h4>ITERATION HISTORY</h4><ul class="iters">${iters.map((it) => `<li><b style="color:var(--text)">${esc(it.title)}</b>${it.at ? ` <span class="muted">· ${new Date(it.at).toLocaleTimeString()}</span>` : ""}${it.detail ? `<div>${esc(it.detail)}</div>` : ""}</li>`).join("")}</ul></div>
      ${w.output || w.error ? `<div class="insp-sec"><h4>OUTPUT</h4><div class="insp-out">${esc(String(w.output || w.error).slice(-6000))}</div></div>` : ""}
      ${w.status === "working" ? `<div class="insp-sec">${w.stopping ? `<button class="btn danger sm" disabled>Stopping…</button>` : `<button class="btn danger sm" data-stop>■ Stop worker</button>`}</div>` : ""}`;
    insp.classList.add("open");
    insp.querySelector(".close").onclick = () => { insp.classList.remove("open"); selected = null; };
    insp.querySelectorAll(".scard").forEach((c) => c.addEventListener("click", () => c.classList.toggle("open")));
    insp.querySelector("[data-stop]")?.addEventListener("click", () => onStop?.(w.id));
  }

  return {
    setWorkers(list) { workers = Array.isArray(list) ? list : []; renderTable(); layout(); if (selected && insp.classList.contains("open")) inspect(selected); },
    setCouncil(c) { council = c || council; },
    show() { visible = true; layout(); renderTable(); if (!raf) raf = requestAnimationFrame(draw); },
    hide() { visible = false; cancelAnimationFrame(raf); raf = 0; },
    inspect,
  };
}
