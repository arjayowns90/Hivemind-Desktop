// v1.2 Live Usage panel ("charts"): Expanded view (full-width stacked rounded bars with Day 1-7 / 1h-5h grids and
// color-matched pace ticks) and Minimal view (one 14 px pill Weekly track + a slim 10 px 5-hour track with provider
// markers, dashed pace needles, a hover trail and a one-line live status). Every bar / marker / pace tick / chip shows
// an instant (0 ms) floating tooltip pill, clamped inside the panel, and highlights its provider everywhere.
// Pure helpers (formatting, tooltip text, clamping) are exported for Node tests.

export const USAGE_MODE_KEY = "hmd_usage_mode";
export const USAGE_MODES = Object.freeze(["expanded", "minimal"]);
export const DEFAULT_USAGE_MODE = "expanded";
const WEEK_MS = 7 * 24 * 3600 * 1000;
const FIVE_H_MS = 5 * 3600 * 1000;

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const pct = (v) => clamp(Number(v) || 0, 0, 100);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/** "2d 4h" / "3h 12m" / "12m" / "<1m" / "now". */
export function fmtCountdown(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return "now";
  const m = Math.floor(n / 60000);
  if (m < 1) return "<1m";
  const d = Math.floor(m / 1440); const h = Math.floor((m % 1440) / 60); const r = m % 60;
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${r}m`;
  return `${r}m`;
}
/** Signed delta of usage vs pace in whole points: "+5", "−3", "±0". */
export function fmtDelta(used, pace) {
  const d = Math.round(Number(used) - Number(pace));
  return d > 0 ? `+${d}` : d < 0 ? `−${Math.abs(d)}` : "±0";
}
/** "<Provider> · 7d 42% (+5 vs 37% pace) · resets in 2d 4h" (pace / reset parts are left out when unknown). */
export function usageTipText(name, win, used, pace, resetsAt, now = Date.now()) {
  const parts = [`${name} · ${win} ${Math.round(Number(used) || 0)}%${pace != null ? ` (${fmtDelta(used, pace)} vs ${Math.round(pace)}% pace)` : ""}`];
  if (resetsAt) parts.push(`resets in ${fmtCountdown(resetsAt - now)}`);
  return parts.join(" · ");
}
/** v1.2.29: "Plan: Claude Max (20×)" row for a provider's hover tooltip ("" when no plan is known). */
export function planTipText(p) {
  const label = p?.plan?.label ?? p?.usage?.plan?.label;
  return typeof label === "string" && label.trim() ? `Plan: ${label.trim().slice(0, 60)}` : "";
}
/** Left offset (px) of a `tipW`-wide tooltip centered on `anchorX`, clamped inside a `boxW`-wide container. */
export function clampTipLeft(anchorX, tipW, boxW, pad = 4) {
  return Math.round(clamp(anchorX - tipW / 2, pad, Math.max(pad, boxW - tipW - pad)));
}
/** Fallback pace (elapsed % of the window) when the server sent a reset time but no pace. */
export function elapsedPace(resetsAt, windowMs, now = Date.now()) {
  if (!resetsAt || resetsAt <= now) return null;
  return clamp(100 - ((resetsAt - now) / windowMs) * 100, 0, 100);
}

const WINDOWS = {
  "7d": { pct: "weeklyPct", pace: "weeklyPacePct", reset: "weeklyResetsAt", ms: WEEK_MS, segments: 7, axis: [1, 2, 3, 4, 5, 6, 7].map((d) => `Day ${d}`), shortAxis: [1, 2, 3, 4, 5, 6, 7].map(String) },
  "5h": { pct: "fiveHPct", pace: "fiveHPacePct", reset: "fiveHResetsAt", ms: FIVE_H_MS, segments: 5, axis: ["1h", "2h", "3h", "4h", "5h"] },
};
const AXIS_MIN_GAP_PX = 4;
/** True when the weekly chart plot is too narrow for all 7 "Day 1".."Day 7" labels without touching or overlapping. */
export function weeklyShortAxisNeeded(plotWidthPx, fontSizePx = 10.5, measuredMaxLabelPx = null) {
  const w = Number(plotWidthPx);
  if (!Number.isFinite(w) || w <= 0) return false;
  const maxLbl = Number(measuredMaxLabelPx);
  if (Number.isFinite(maxLbl) && maxLbl > 0) return w < 7 * (maxLbl + AXIS_MIN_GAP_PX);
  const fs = Number.isFinite(Number(fontSizePx)) && Number(fontSizePx) > 0 ? Number(fontSizePx) : 10.5;
  return w < Math.ceil(7 * (fs * 2.55 + AXIS_MIN_GAP_PX));
}
const usageOf = (p) => p?.usage || {};
/**
 * v1.2.30: the providers drawn in BOTH charts (any weekly or 5-hour reading), so the Weekly and 5-Hour rows always line
 * up (G-Opus, Opus, Fable, Astra, Neon ...). A window a provider has no reading for draws as an empty 0 % track.
 */
export function usageRows(providers) {
  return (Array.isArray(providers) ? providers : []).filter((p) => usageOf(p).weeklyPct != null || usageOf(p).fiveHPct != null);
}
/** v1.2.30: a weekly window that already reset (no post-reset reading yet). The bar is drawn as a plain 0 % bar (no
 * badge or pill over the track); only the hover tooltip mentions the reset. */
export const weeklyResetPassed = (p) => Boolean(usageOf(p).weeklyResetPassed);
const paceOf = (p, win) => { const u = usageOf(p); const w = WINDOWS[win]; return u[w.pace] != null ? pct(u[w.pace]) : elapsedPace(u[w.reset], w.ms); };

/**
 * createUsage(root, { getProviders, color, shortName, longName, storage })
 * Returns { render(), setMode(mode), get mode }.
 */
export function createUsage(root, { getProviders, color, shortName, longName, storage = globalThis.localStorage } = {}) {
  const q = (sel) => root.querySelector(sel);
  const tip = q("#uTip"); const toggle = q("#uToggle");
  // v1.2.1: the chips + toggle row (#uHead) may be moved into the pane's slimline header; keep direct references.
  const chipsEl = q("#uChips"); const head = q("#uHead") || chipsEl?.parentElement || null;
  let mode = (() => { try { const m = storage?.getItem(USAGE_MODE_KEY); return USAGE_MODES.includes(m) ? m : DEFAULT_USAGE_MODE; } catch { return DEFAULT_USAGE_MODE; } })();
  let focus = null; let hovering = null;

  const providers = () => (getProviders?.() || []);
  const rowsFor = () => usageRows(providers()); // v1.2.30: same rows in both windows (aligned bars)
  const byId = (id) => providers().find((p) => p.id === id) || null;
  const tipFor = (p, win) => { const w = WINDOWS[win]; const u = usageOf(p); return usageTipText(longName(p.id), win, u[w.pct], paceOf(p, win), u[w.reset]) + (win === "7d" && weeklyResetPassed(p) ? " · weekly limit just reset" : ""); };

  function applyMode() {
    root.dataset.mode = mode;
    const min = mode === "minimal";
    toggle.querySelector(".u-tg-ico").textContent = min ? "▾" : "▴";
    toggle.querySelector(".lbl").textContent = min ? "Expand" : "Minimal";
    toggle.dataset.tip = min ? "Expand — full stacked Weekly & 5-hour bars" : "Minimal — single Weekly & 5-hour tracks";
    toggle.setAttribute("aria-pressed", String(min));
  }
  function setMode(m) {
    mode = USAGE_MODES.includes(m) ? m : DEFAULT_USAGE_MODE;
    try { storage?.setItem(USAGE_MODE_KEY, mode); } catch { /* storage blocked */ }
    applyMode(); hideTip();
  }
  toggle.addEventListener("click", () => setMode(mode === "minimal" ? "expanded" : "minimal"));

  // ---------------------------------------------------------------- markup
  const chipsHtml = () => {
    const rows = providers().filter((p) => usageOf(p).weeklyPct != null || usageOf(p).fiveHPct != null);
    return rows.map((p) => { const u = usageOf(p); const win = u.weeklyPct != null ? "7d" : "5h"; return `<span class="u-chip" data-u data-pid="${esc(p.id)}" data-win="${win}" style="--pc:${esc(color(p.id))}"><i></i>${esc(shortName(p.id))}<b>${Math.round(u[WINDOWS[win].pct])}%</b></span>`; }).join("");
  };
  function barsHtml(win) {
    const w = WINDOWS[win]; const rows = rowsFor(win);
    if (!rows.length) return `<div class="hb-empty">No live readings yet — press Refresh, or run a worker to capture limits.</div>`;
    const grid = Array.from({ length: w.segments - 1 }, (_, i) => `<i style="left:${((i + 1) / w.segments) * 100}%"></i>`).join("");
    return `<div class="hb-plot"><div class="hb-grid">${grid}</div>${rows.map((p) => {
      const v = pct(usageOf(p)[w.pct]); const pace = paceOf(p, win); const c = esc(color(p.id));
      return `<div class="hb-row" data-u data-pid="${esc(p.id)}" data-win="${win}" style="--pc:${c}"><span class="hb-track"></span><span class="hb-fill" style="width:${v}%"></span>${pace != null ? `<span class="hb-pace" data-u data-pid="${esc(p.id)}" data-win="${win}" style="left:${pace}%"></span>` : ""}</div>`;
    }).join("")}<div class="hb-axis">${w.axis.map((a, i) => `<span style="left:${((i + 0.5) / w.segments) * 100}%">${a}</span>`).join("")}</div></div>`;
  }
  function trackHtml(win) {
    const w = WINDOWS[win]; const rows = rowsFor(win);
    const grid = Array.from({ length: w.segments - 1 }, (_, i) => `<i class="u-grid" style="left:${((i + 1) / w.segments) * 100}%"></i>`).join("");
    const paces = rows.map((p) => { const pace = paceOf(p, win); return pace == null ? "" : `<span class="u-pace" data-u data-pid="${esc(p.id)}" data-win="${win}" style="left:${pace}%;--pc:${esc(color(p.id))}"></span>`; }).join("");
    const marks = rows.filter((p) => usageOf(p)[w.pct] != null).map((p) => `<span class="u-marker" data-u data-pid="${esc(p.id)}" data-win="${win}" style="left:${pct(usageOf(p)[w.pct])}%;--pc:${esc(color(p.id))}"></span>`).join("");
    return `<span class="u-zone"></span>${grid}<span class="u-trail"></span>${paces}${marks}${rows.length ? "" : `<span class="u-none">no live readings</span>`}`;
  }

  // ---------------------------------------------------------------- focus (hover) + status line
  function setFocus(pid) {
    const p = byId(pid) || rowsFor("7d")[0] || rowsFor("5h")[0] || null;
    focus = p?.id || null;
    root.classList.toggle("hl-on", Boolean(hovering));
    for (const el of [...root.querySelectorAll("[data-pid]"), ...(head && !root.contains(head) ? head.querySelectorAll("[data-pid]") : [])]) el.classList.toggle("hl", Boolean(hovering) && el.dataset.pid === hovering);
    for (const win of ["7d", "5h"]) {
      const track = q(win === "7d" ? "#uTrackWk" : "#uTrackFh"); if (!track) continue;
      const w = WINDOWS[win]; const v = p ? usageOf(p)[w.pct] : null; const pace = p ? paceOf(p, win) : null;
      const trail = track.querySelector(".u-trail"); const zone = track.querySelector(".u-zone");
      if (trail) { trail.style.width = v == null ? "0" : `${pct(v)}%`; trail.style.setProperty("--pc", p ? color(p.id) : "transparent"); trail.classList.toggle("on", v != null); }
      if (zone) zone.style.width = pace == null ? "0" : `${pace}%`;
    }
    const st = q("#uStatus"); if (!st) return;
    if (!p) { st.innerHTML = `<span class="muted">No live readings yet — press Refresh.</span>`; return; }
    const u = usageOf(p); const pw = paceOf(p, "7d");
    const parts = [`<b>${esc(shortName(p.id))}</b>`];
    if (u.weeklyPct != null) parts.push(`7d ${Math.round(u.weeklyPct)}%${pw != null ? ` <span class="${u.weeklyPct > pw ? "over" : "under"}">(${fmtDelta(u.weeklyPct, pw)} vs ${Math.round(pw)}% pace)</span>` : ""}`);
    if (u.fiveHPct != null) parts.push(`5h ${Math.round(u.fiveHPct)}%`);
    const reset = u.weeklyResetsAt || u.fiveHResetsAt;
    if (reset) parts.push(`resets in ${fmtCountdown(reset - Date.now())}`);
    st.innerHTML = `<i class="u-dot" style="background:${esc(color(p.id))}"></i><span class="u-st-text">${parts.join(" · ")}</span>${p.prio ? `<span class="prio ${esc(p.prio)}">${esc(String(p.prio).toUpperCase())}</span>` : ""}`;
  }

  // ---------------------------------------------------------------- instant tooltip
  function hideTip() { tip.hidden = true; if (hovering) { hovering = null; setFocus(focus); } }
  function placeTip(target, clientX) {
    const rb = root.getBoundingClientRect(); const tb = target.getBoundingClientRect();
    const small = tb.width <= 40;
    const ax = (small || clientX == null ? tb.left + tb.width / 2 : clientX) - rb.left;
    tip.style.left = `${clampTipLeft(ax, tip.offsetWidth, rb.width)}px`;
    let top = tb.top - rb.top - tip.offsetHeight - 6;
    if (top < 0) top = Math.max(0, tb.bottom - rb.top + 6); // header chips sit above the panel body
    tip.style.top = `${Math.round(top)}px`;
  }
  function showTip(target, clientX) {
    const p = byId(target.dataset.pid); if (!p) return;
    tip.textContent = tipFor(p, target.dataset.win || "7d");
    const plan = planTipText(p); // v1.2.29: Plan row under the usage line (Weekly + 5-hour, Minimal + Expanded)
    if (plan) { const row = document.createElement("span"); row.className = "u-tip-plan"; row.textContent = plan; tip.appendChild(row); }
    tip.style.setProperty("--pc", color(p.id));
    tip.hidden = false;
    placeTip(target, clientX);
    if (hovering !== p.id) { hovering = p.id; setFocus(p.id); }
  }
  root.addEventListener("pointerover", (e) => {
    const t = e.target.closest?.("[data-u]");
    if (!t || !root.contains(t)) { hideTip(); return; }
    showTip(t, e.clientX);
  });
  root.addEventListener("pointermove", (e) => { if (tip.hidden) return; const t = e.target.closest?.("[data-u]"); if (t && t.getBoundingClientRect().width > 40) placeTip(t, e.clientX); });
  root.addEventListener("pointerleave", hideTip);
  if (head) { // chips in the header: same instant tooltip (shown just below the header, inside the panel)
    head.addEventListener("pointerover", (e) => { if (root.contains(head)) return; const t = e.target.closest?.("[data-u]"); if (t) showTip(t, e.clientX); else hideTip(); });
    head.addEventListener("pointerleave", () => { if (!root.contains(head)) hideTip(); });
  }
  root.addEventListener("pointerdown", () => { tip.hidden = true; });

  // ---------------------------------------------------------------- responsive weekly axis
  let measureCtx = null;
  function measureMaxLabelPx(axis, labels) {
    try {
      if (!measureCtx && typeof document !== "undefined") measureCtx = document.createElement("canvas").getContext("2d");
      if (!measureCtx) return null;
      const cs = getComputedStyle(axis);
      const font = cs.font && cs.font.trim()
        ? cs.font
        : `${cs.fontStyle || "normal"} ${cs.fontWeight || "400"} ${cs.fontSize || "10.5px"} ${cs.fontFamily || "sans-serif"}`;
      measureCtx.font = font;
      const ls = parseFloat(cs.letterSpacing) || 0;
      let max = 0;
      for (const text of labels) {
        const tw = measureCtx.measureText(text).width + Math.max(0, text.length - 1) * ls;
        if (tw > max) max = tw;
      }
      return max > 0 ? max : null;
    } catch { return null; }
  }
  function syncWeeklyAxis() {
    const plot = q("#wkChart")?.querySelector(".hb-plot");
    const axis = plot?.querySelector(".hb-axis");
    if (!plot || !axis) return;
    const w = plot.clientWidth;
    if (!w) return;
    const fs = parseFloat(getComputedStyle(axis).fontSize) || 10.5;
    const maxLbl = measureMaxLabelPx(axis, WINDOWS["7d"].axis);
    const short = weeklyShortAxisNeeded(w, fs, maxLbl);
    const want = short ? "short" : "full";
    if (plot.dataset.axis === want) return;
    plot.dataset.axis = want;
    const labels = short ? WINDOWS["7d"].shortAxis : WINDOWS["7d"].axis;
    const spans = axis.querySelectorAll("span");
    for (let i = 0; i < spans.length && i < labels.length; i++) spans[i].textContent = labels[i];
  }
  if (typeof ResizeObserver === "function" && q("#wkChart")) {
    new ResizeObserver(() => syncWeeklyAxis()).observe(q("#wkChart"));
  }
  root.closest?.(".dpanel")?.addEventListener("hmd-density", () => syncWeeklyAxis());

  // ---------------------------------------------------------------- render
  function render() {
    if (chipsEl) chipsEl.innerHTML = chipsHtml();
    q("#wkChart").innerHTML = barsHtml("7d");
    q("#fhChart").innerHTML = barsHtml("5h");
    q("#wkLegend").innerHTML = `<span class="u-key"><i class="u-key-pace"></i>pace</span>`;
    q("#fhLegend").innerHTML = `<span class="u-key"><i class="u-key-pace"></i>pace</span>`;
    q("#uTrackWk").innerHTML = trackHtml("7d");
    q("#uTrackFh").innerHTML = trackHtml("5h");
    syncWeeklyAxis();
    tip.hidden = true; hovering = null;
    setFocus(focus);
  }

  applyMode();
  return { render, setMode, get mode() { return mode; } };
}
