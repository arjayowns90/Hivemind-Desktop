// v1.2 Live Usage panel ("charts"): Expanded view (full-width stacked rounded bars with Day 1-7 / 1h-5h grids and
// color-matched pace ticks) and Minimal view (one 14 px pill Weekly track + a slim 10 px 5-hour track with provider
// markers, dashed pace needles, a hover trail and a one-line live status). Every bar / marker / pace tick / chip shows
// an instant (0 ms) floating tooltip pill, clamped inside the panel, and highlights its provider everywhere.
// Pure helpers (formatting, tooltip text, clamping) are exported for Node tests.

import { esc } from "./shared_utils.js";
import { cssZoom } from "./hold_move.js";

export const USAGE_MODE_KEY = "hmd_usage_mode";
export const USAGE_MODES = Object.freeze(["expanded", "minimal"]);
export const DEFAULT_USAGE_MODE = "expanded";
const WEEK_MS = 7 * 24 * 3600 * 1000;
const FIVE_H_MS = 5 * 3600 * 1000;

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const pct = (v) => clamp(Number(v) || 0, 0, 100);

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
export const SIGN_IN_HINT = "Sign-in expired. Run the CLI once, then Refresh.";
const LIVE_READER = Object.freeze({ claude: "claude", fable: "claude", codex: "codex" });
const signInOver = (live, reader) => ["expired", "unauthorized"].includes(live?.[reader]?.code);
/** v2.10.0: quiet tooltip row of a seat whose live usage read needs a new sign-in ("" otherwise). `live` = telemetry.live. */
export const signInHintText = (id, live) => (signInOver(live, LIVE_READER[id]) ? SIGN_IN_HINT : "");
/** v2.10.0: the same hint as the one toast of a manual Refresh ("" when every sign-in is fine). */
export function signInToastText(live) {
  const names = [["claude", "Claude"], ["codex", "Codex"]].filter(([k]) => signInOver(live, k)).map(([, n]) => n);
  return names.length ? `${names.join(" + ")}: ${SIGN_IN_HINT}` : "";
}
/**
 * v2.10.3 (MNU-12): top offset (px) of a `tipH`-tall tooltip for a target at top..bottom, inside the visible part lo..hi of its
 * pane: above, else below, else cut at the roomier side. Only when not even one line fits there it may cover its target.
 */
export function placeTipY({ top, bottom, tipH, lo = 0, hi, gap = 6, line = 22 }) {
  const edge = Math.min(top - gap, hi); const above = edge - lo; const below = hi - Math.max(lo, bottom + gap);
  if (tipH <= above) return { top: Math.round(edge - tipH), maxH: 0 };
  if (tipH <= below) return { top: Math.round(Math.max(lo, bottom + gap)), maxH: 0 };
  const room = Math.floor(Math.max(above, below));
  if (room >= line) return { top: Math.round(above >= below ? edge - room : Math.max(lo, bottom + gap)), maxH: room };
  const maxH = Math.max(1, Math.floor(hi - lo)); const h = Math.min(tipH, maxH);
  return { top: Math.round(clamp(bottom + gap, lo, Math.max(lo, hi - h))), maxH: h < tipH ? maxH : 0 };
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
// ------------------------------------------------------------------ v1.2.34 zoom & pan (pure maths, unit-tested)
// A view is { start, end } in % of the whole window (0 = its first minute, 100 = its reset). 1x = the full 0..100.
export const USAGE_ZOOM_MAX = Object.freeze({ "7d": 14, "5h": 10 });
export const FULL_VIEW = Object.freeze({ start: 0, end: 100 });
export const viewZoom = (v) => 100 / Math.max(1e-6, v.end - v.start);
export const isZoomed = (v) => viewZoom(v) > 1.001;
/** Screen position (% of the plot) of a timeline value (% of the window). */
export const viewPos = (v, value) => ((value - v.start) / (v.end - v.start)) * 100;
/** The timeline value under `frac` (0..1) stays under it while the zoom changes by `factor` (clamped to 1..max). */
export function zoomView(v, factor, frac, max) {
  const z = clamp(viewZoom(v) * (Number(factor) > 0 ? Number(factor) : 1), 1, max);
  if (z <= 1.001) return { ...FULL_VIEW };
  const f = clamp(Number(frac) || 0, 0, 1); const span = 100 / z;
  const start = clamp(v.start + f * (v.end - v.start) - f * span, 0, 100 - span);
  return { start, end: start + span };
}
/** Drag the timeline: `frac` = pointer travel / plot width (right = earlier). Only the 0 and 100 ends stop it. */
export function panView(v, frac) {
  const span = v.end - v.start;
  const start = clamp(v.start - (Number(frac) || 0) * span, 0, 100 - span);
  return { start, end: start + span };
}
const TICK_STEPS = { "7d": [1440, 720, 360, 180, 120, 60], "5h": [60, 30, 15, 10, 5] }; // minutes
const TICK_TOTAL = { "7d": 7 * 1440, "5h": 300 };
export function tickLabel(win, min) {
  if (win === "5h") { const h = Math.floor(min / 60); const m = Math.round(min % 60); return m ? `${h ? `${h}h ` : ""}${m}m` : `${h}h`; }
  const d = Math.min(7, Math.floor(min / 1440) + 1); const h = Math.round((min - (d - 1) * 1440) / 60);
  return `Day ${d} ${h}h`;
}
/**
 * Axis of a zoomed view: the finest step whose labels fit `plotPx` without touching (label width `labelPx`).
 * Returns { labels: [{ pos, text }], lines: [pos] } in % of the plot; labels cut by an edge are left out.
 */
export function usageTicks(win, v, plotPx, labelPx) {
  const total = TICK_TOTAL[win]; const px = Math.max(1, Number(plotPx) || 1); const lbl = Math.max(1, Number(labelPx) || 1);
  const pxPerMin = (px * viewZoom(v)) / total; const need = lbl + 8;
  const fits = TICK_STEPS[win].filter((st) => st * pxPerMin >= need);
  const step = fits.length ? fits[fits.length - 1] : TICK_STEPS[win][0];
  const posOf = (min) => viewPos(v, (min / total) * 100);
  const inside = (pos, w) => (pos / 100) * px - w / 2 >= -0.5 && (pos / 100) * px + w / 2 <= px + 0.5;
  const out = { step, labels: [], lines: [] };
  const daily = win === "7d" && step === 1440; // whole days: the label sits in the middle of its day, like at 1x
  let last = -Infinity;
  for (let m = 0; m <= total; m += step) {
    const line = posOf(m); if (m > 0 && m < total && line > 0 && line < 100) out.lines.push(line);
    if (daily && m === total) continue;
    const pos = daily ? posOf(m + step / 2) : line; const x = (pos / 100) * px;
    if (!inside(pos, lbl) || x - last < lbl + 4) continue;
    out.labels.push({ pos, text: daily ? `Day ${m / 1440 + 1}` : tickLabel(win, m) }); last = x;
  }
  return out;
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
export function paceOf(p, win, now = Date.now()) {
  const u = usageOf(p); const w = WINDOWS[win];
  if (!w) return null;
  if (u[w.pace] != null) return pct(u[w.pace]);
  const el = elapsedPace(u[w.reset], w.ms, now);
  if (el != null) return el;
  // Unstarted 0% window (e.g. Google Claude before its first prompt in the cycle): park pace line at 0% until active.
  return u[w.pct] != null && Number(u[w.pct]) === 0 && !u[w.reset] ? 0 : null;
}

/**
 * createUsage(root, { getProviders, getLive, color, shortName, longName, storage })
 * Returns { render(), setMode(mode), get mode }.
 */
/**
 * v2.4 Wave C3: Minimal view track markup projected through the same zoomed window (`view` = views[win]) as the Expanded
 * bars: grid lines, pace needles and provider markers sit at viewPos(view, value) and anything outside the visible
 * start..end range is left out; a compact 1x reset chip appears while zoomed. `color(id)` gives each provider's color.
 */
export function minimalTrackHtml(win, rows, view = FULL_VIEW, { color = () => "", paceOf: paceFn = paceOf } = {}) {
  const w = WINDOWS[win]; const v = view && Number.isFinite(view.start) && Number.isFinite(view.end) ? view : FULL_VIEW;
  const list = Array.isArray(rows) ? rows : [];
  const zoomed = isZoomed(v);
  const n = (x) => `${Math.round(x * 1000) / 1000}%`;
  const inView = (x) => x >= -0.001 && x <= 100.001;
  const grid = Array.from({ length: w.segments - 1 }, (_, i) => viewPos(v, ((i + 1) / w.segments) * 100))
    .filter((x) => x > 0 && x < 100).map((x) => `<i class="u-grid" style="left:${n(x)}"></i>`).join("");
  const paces = list.map((p) => {
    const pace = paceFn(p, win); if (pace == null) return "";
    const at = viewPos(v, pace); if (!inView(at)) return "";
    return `<span class="u-pace" data-u data-pid="${esc(p.id)}" data-win="${win}" style="left:${n(at)};--pc:${esc(color(p.id))}"></span>`;
  }).join("");
  const marks = list.filter((p) => usageOf(p)[w.pct] != null).map((p) => {
    const at = viewPos(v, pct(usageOf(p)[w.pct])); if (!inView(at)) return "";
    return `<span class="u-marker" data-u data-pid="${esc(p.id)}" data-win="${win}" style="left:${n(at)};--pc:${esc(color(p.id))}"></span>`;
  }).join("");
  const reset = zoomed ? `<button type="button" class="u-zoom-1x u-track-1x" data-zoom-reset="${win}" aria-label="Reset zoom" data-tip="Back to the whole ${win === "7d" ? "week" : "5 hours"} (or double-click the track)">1×</button>` : "";
  return `<span class="u-zone"></span>${grid}<span class="u-trail"></span>${paces}${marks}${list.length ? "" : `<span class="u-none">no live readings</span>`}${reset}`;
}
/** v2.4 Wave C3: `{ left, width }` (% of the track) of a 0..value span seen through `view` (clipped to the track). */
export function trackSpan(view, value) {
  const v = view || FULL_VIEW;
  if (value == null || !Number.isFinite(Number(value))) return { left: 0, width: 0 };
  const a = clamp(viewPos(v, 0), 0, 100); const b = clamp(viewPos(v, pct(value)), 0, 100);
  return { left: a, width: Math.max(0, b - a) };
}

export function createUsage(root, { getProviders, getLive = () => null, color, shortName, longName, storage = globalThis.localStorage } = {}) {
  const q = (sel) => root.querySelector(sel);
  const tip = q("#uTip"); const toggle = q("#uToggle");
  // v1.2.1: the chips + toggle row (#uHead) may be moved into the pane's slimline header; keep direct references.
  const chipsEl = q("#uChips"); const head = q("#uHead") || chipsEl?.parentElement || null;
  let mode = (() => { try { const m = storage?.getItem(USAGE_MODE_KEY); return USAGE_MODES.includes(m) ? m : DEFAULT_USAGE_MODE; } catch { return DEFAULT_USAGE_MODE; } })();
  let focus = null; let hovering = null;
  const views = { "7d": { ...FULL_VIEW }, "5h": { ...FULL_VIEW } }; // v1.2.34 zoom state (outlives every re-render)
  const CHART = { "7d": "#wkChart", "5h": "#fhChart" }; const LEGEND = { "7d": "#wkLegend", "5h": "#fhLegend" };

  const providers = () => (getProviders?.() || []);
  const rowsFor = () => usageRows(providers()); // v1.2.30: same rows in both windows (aligned bars)
  const byId = (id) => providers().find((p) => p.id === id) || null;
  const tipFor = (p, win) => { const w = WINDOWS[win]; const u = usageOf(p); return usageTipText(longName(p.id), win, u[w.pct], paceOf(p, win), u[w.reset]) + (win === "7d" && weeklyResetPassed(p) ? " · weekly limit just reset" : ""); };

  function applyMode() {
    const was = root.dataset.mode;
    root.dataset.mode = mode;
    if (was && was !== mode) { for (const win of Object.keys(TRACK)) drawTrack(win); setFocus(focus); } // re-project on switch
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
    if (isZoomed(views[win])) return zoomedHtml(win, rows);
    const grid = Array.from({ length: w.segments - 1 }, (_, i) => `<i style="left:${((i + 1) / w.segments) * 100}%"></i>`).join("");
    return `<div class="hb-plot"><div class="hb-grid">${grid}</div>${rows.map((p) => {
      const v = pct(usageOf(p)[w.pct]); const pace = paceOf(p, win); const c = esc(color(p.id));
      return `<div class="hb-row" data-u data-pid="${esc(p.id)}" data-win="${win}" style="--pc:${c}"><span class="hb-track"></span><span class="hb-fill" style="width:${v}%"></span>${pace != null ? `<span class="hb-pace" data-u data-pid="${esc(p.id)}" data-win="${win}" style="left:${pace}%"></span>` : ""}</div>`;
    }).join("")}<div class="hb-axis">${w.axis.map((a, i) => `<span style="left:${((i + 0.5) / w.segments) * 100}%">${a}</span>`).join("")}</div></div>`;
  }
  /** v1.2.34: the same rows drawn for the visible part of the timeline only (each row clips its bar to the plot). */
  function zoomedHtml(win, rows) {
    const w = WINDOWS[win]; const v = views[win]; const n = (x) => `${Math.round(x * 1000) / 1000}%`;
    const box = q(CHART[win]); const plotPx = box.querySelector(".hb-plot")?.clientWidth || box.clientWidth || 300;
    const axisEl = box.querySelector(".hb-axis");
    const labelPx = (axisEl && measureMaxLabelPx(axisEl, win === "7d" ? ["Day 8 12h", "Day 4 23h"] : ["4h 45m"])) || (win === "7d" ? 58 : 42);
    const t = usageTicks(win, v, plotPx, labelPx);
    const zero = viewPos(v, 0); const reset = viewPos(v, 100);
    return `<div class="hb-plot zoomed" data-no-hold data-no-drag><div class="hb-grid">${t.lines.map((x) => `<i style="left:${n(x)}"></i>`).join("")}</div>${rows.map((p) => {
      const used = pct(usageOf(p)[w.pct]); const pace = paceOf(p, win); const at = pace == null ? null : viewPos(v, pace);
      return `<div class="hb-row" data-u data-pid="${esc(p.id)}" data-win="${win}" style="--pc:${esc(color(p.id))}"><span class="hb-track"></span><span class="hb-fill" style="left:${n(zero)};width:${n(viewPos(v, used) - zero)}"></span>${at != null && at >= 0 && at <= 100 ? `<span class="hb-pace" data-u data-pid="${esc(p.id)}" data-win="${win}" style="left:${n(at)}"></span>` : ""}</div>`;
    }).join("")}${reset <= 100.01 ? `<i class="hb-end" style="left:${n(Math.min(100, reset))}" aria-hidden="true"></i>` : ""}<div class="hb-axis">${t.labels.map((l) => `<span style="left:${n(l.pos)}">${l.text}</span>`).join("")}</div></div>`;
  }
  const legendHtml = (win) => `<span class="u-key"><i class="u-key-pace"></i>pace</span>${isZoomed(views[win]) ? `<button type="button" class="u-zoom-1x" data-zoom-reset="${win}" aria-label="Reset zoom" data-tip="Back to the whole ${win === "7d" ? "week" : "5 hours"} (or double-click the chart)">1×</button>` : ""}`;
  function drawChart(win) {
    q(CHART[win]).innerHTML = barsHtml(win);
    q(LEGEND[win]).innerHTML = legendHtml(win);
    if (win === "7d") syncWeeklyAxis();
    if (mode === "minimal") { drawTrack(win); setFocus(hovering || focus); } // v2.4 Wave C3: Minimal tracks zoom too
  }
  const TRACK = { "7d": "#uTrackWk", "5h": "#uTrackFh" };
  /** v2.4 Wave C3: Minimal tracks follow the same zoomed window as the Expanded bars (views[win]). */
  const trackHtml = (win) => minimalTrackHtml(win, rowsFor(win), views[win], { color });
  function drawTrack(win) {
    const el = q(TRACK[win]); if (!el) return;
    el.innerHTML = trackHtml(win);
    el.classList.toggle("zoomed", isZoomed(views[win]));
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
      const tv = trackSpan(views[win], v); const zv = trackSpan(views[win], pace); // projected through the zoomed window
      if (trail) { trail.style.left = `${tv.left}%`; trail.style.width = v == null ? "0" : `${tv.width}%`; trail.style.setProperty("--pc", p ? color(p.id) : "transparent"); trail.classList.toggle("on", v != null && tv.width > 0); }
      if (zone) { zone.style.left = `${zv.left}%`; zone.style.width = pace == null ? "0" : `${zv.width}%`; }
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
    const z = cssZoom(root) || 1; // rects are in screen px, the tooltip's own size and place in CSS px
    const small = tb.width <= 40;
    const ax = (small || clientX == null ? tb.left + tb.width / 2 : clientX) - rb.left;
    tip.style.left = `${clampTipLeft(ax / z, tip.offsetWidth, rb.width / z)}px`;
    // v2.10.3 (MNU-12): the pane cuts off what leaves it, so in a short one the text is cut and the box stays inside
    const pane = root.closest(".dock-body")?.getBoundingClientRect();
    const y = (v) => (v - rb.top) / z;
    tip.style.maxHeight = "";
    const spot = placeTipY({ top: y(tb.top), bottom: y(tb.bottom), tipH: tip.offsetHeight, lo: Math.max(0, y(0), y(pane?.top ?? 0)), hi: y(Math.min(window.innerHeight, pane?.bottom ?? window.innerHeight)) });
    if (spot.maxH) tip.style.maxHeight = `${spot.maxH}px`;
    tip.style.top = `${spot.top}px`;
  }
  function showTip(target, clientX) {
    const p = byId(target.dataset.pid); if (!p) return;
    tip.textContent = tipFor(p, target.dataset.win || "7d");
    // v1.2.29: Plan row under the usage line (Weekly + 5-hour, Minimal + Expanded); v2.10.0: sign-in hint below it
    for (const text of [planTipText(p), signInHintText(p.id, getLive())]) {
      if (!text) continue;
      const row = document.createElement("span"); row.className = "u-tip-plan"; row.textContent = text; tip.appendChild(row);
    }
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
    if (!plot || !axis || plot.classList.contains("zoomed")) return;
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
    const lastW = {};
    const ro = new ResizeObserver(() => { for (const win of Object.keys(CHART)) { const w = q(CHART[win]).clientWidth; if (w && w !== lastW[win] && isZoomed(views[win])) drawChart(win); lastW[win] = w; } });
    for (const win of Object.keys(CHART)) ro.observe(q(CHART[win]));
  }
  root.closest?.(".dpanel")?.addEventListener("hmd-density", () => syncWeeklyAxis());

  // ---------------------------------------------------------------- v1.2.34 wheel zoom + drag pan (Expanded charts)
  const targets = { "7d": null, "5h": null }; let zoomRaf = 0;
  const reducedMotion = () => { try { return matchMedia("(prefers-reduced-motion: reduce)").matches; } catch { return true; } };
  function setView(win, v) { views[win] = isZoomed(v) ? v : { ...FULL_VIEW }; drawChart(win); }
  /** Ease the drawn view to its target (~120 ms); wheel notches that arrive meanwhile just move the target. */
  function stepZoom() {
    zoomRaf = 0; let more = false;
    for (const win of Object.keys(targets)) {
      const t = targets[win]; if (!t) continue;
      const v = views[win]; const k = 0.35;
      const next = { start: v.start + (t.start - v.start) * k, end: v.end + (t.end - v.end) * k };
      if (reducedMotion() || Math.abs(next.start - t.start) + Math.abs(next.end - t.end) < 0.05) { targets[win] = null; setView(win, t); }
      else { views[win] = next; drawChart(win); more = true; }
    }
    if (more) zoomRaf = requestAnimationFrame(stepZoom);
  }
  function zoomTo(win, v) { targets[win] = v; if (!zoomRaf) zoomRaf = requestAnimationFrame(stepZoom); }
  const resetZoom = (win) => { for (const k of win ? [win] : Object.keys(CHART)) zoomTo(k, { ...FULL_VIEW }); };
  for (const win of Object.keys(CHART)) {
    const box = q(CHART[win]); if (!box?.addEventListener) continue;
    const plotRect = () => box.querySelector(".hb-plot")?.getBoundingClientRect();
    box.addEventListener("wheel", (e) => {
      if (e.ctrlKey || !e.target.closest?.(".hb-plot")) return; // Ctrl+wheel stays the panel zoom
      e.preventDefault();
      const r = plotRect(); if (!r?.width || !e.deltaY) return;
      const px = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaMode === 2 ? e.deltaY * 300 : e.deltaY;
      tip.hidden = true;
      zoomTo(win, zoomView(targets[win] || views[win], Math.exp(-clamp(px, -300, 300) * 0.0025), (e.clientX - r.left) / r.width, USAGE_ZOOM_MAX[win]));
    }, { passive: false });
    let drag = null;
    box.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || !isZoomed(views[win]) || !e.target.closest?.(".hb-plot")) return;
      e.preventDefault(); e.stopPropagation(); tip.hidden = true; // never starts a panel hold-move
      targets[win] = null; drag = { id: e.pointerId, x: e.clientX, view: views[win], w: plotRect()?.width || 1 };
      try { box.setPointerCapture(e.pointerId); } catch { /* pointer already gone */ }
      box.classList.add("panning");
    });
    box.addEventListener("pointermove", (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      e.stopPropagation(); // no tooltip while panning
      setView(win, panView(drag.view, (e.clientX - drag.x) / drag.w));
    });
    const end = (e) => { if (!drag || e.pointerId !== drag.id) return; drag = null; box.classList.remove("panning"); };
    box.addEventListener("pointerup", end); box.addEventListener("pointercancel", end); box.addEventListener("lostpointercapture", end);
    box.addEventListener("dblclick", (e) => { if (isZoomed(views[win]) || targets[win]) { e.preventDefault(); e.stopPropagation(); resetZoom(win); } });
  }
  // v2.4 Wave C3: the Minimal tracks get the same wheel zoom / drag pan / double-click reset (same helpers, same views)
  for (const win of Object.keys(TRACK)) {
    const track = q(TRACK[win]); if (!track?.addEventListener) continue;
    track.setAttribute("data-no-hold", ""); track.setAttribute("data-no-drag", "");
    track.addEventListener("wheel", (e) => {
      if (e.ctrlKey) return; // Ctrl+wheel stays the panel zoom
      e.preventDefault();
      const r = track.getBoundingClientRect(); if (!r?.width || !e.deltaY) return;
      const px = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaMode === 2 ? e.deltaY * 300 : e.deltaY;
      tip.hidden = true;
      zoomTo(win, zoomView(targets[win] || views[win], Math.exp(-clamp(px, -300, 300) * 0.0025), (e.clientX - r.left) / r.width, USAGE_ZOOM_MAX[win]));
    }, { passive: false });
    let drag = null;
    track.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || !isZoomed(views[win]) || e.target.closest?.("[data-zoom-reset]")) return;
      e.preventDefault(); e.stopPropagation(); tip.hidden = true;
      targets[win] = null; drag = { id: e.pointerId, x: e.clientX, view: views[win], w: track.getBoundingClientRect()?.width || 1 };
      try { track.setPointerCapture(e.pointerId); } catch { /* pointer already gone */ }
      track.classList.add("panning");
    });
    track.addEventListener("pointermove", (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      e.stopPropagation();
      setView(win, panView(drag.view, (e.clientX - drag.x) / drag.w));
    });
    const end = (e) => { if (!drag || e.pointerId !== drag.id) return; drag = null; track.classList.remove("panning"); };
    track.addEventListener("pointerup", end); track.addEventListener("pointercancel", end); track.addEventListener("lostpointercapture", end);
    track.addEventListener("dblclick", (e) => { if (isZoomed(views[win]) || targets[win]) { e.preventDefault(); e.stopPropagation(); resetZoom(win); } });
  }
  root.addEventListener("click", (e) => { const b = e.target.closest?.("[data-zoom-reset]"); if (b) resetZoom(b.dataset.zoomReset); });

  // ---------------------------------------------------------------- render
  function render() {
    if (chipsEl) chipsEl.innerHTML = chipsHtml();
    q("#wkChart").innerHTML = barsHtml("7d");
    q("#fhChart").innerHTML = barsHtml("5h");
    for (const win of Object.keys(LEGEND)) q(LEGEND[win]).innerHTML = legendHtml(win);
    drawTrack("7d"); drawTrack("5h");
    syncWeeklyAxis();
    tip.hidden = true; hovering = null;
    setFocus(focus);
  }

  applyMode();
  return { render, setMode, resetZoom, view: (win) => ({ ...views[win] }), get mode() { return mode; } };
}
