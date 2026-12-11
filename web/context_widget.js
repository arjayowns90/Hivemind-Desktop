// v1.2.2 Context Window Meter: a compact "18%" pill inside the chat composer controls and an Antigravity-dark
// Context popover (used / limit, color-coded multi-segment bar, Auto-compact at dropdown with "Would compact now"
// hints, per-bucket breakdown legend and a 1-click Compact now). Pure helpers (no DOM) are unit-tested in Node.

export const CONTEXT_SEGMENTS = Object.freeze([
  ["messages", "Messages", "#3b82f6"],
  ["systemTools", "System tools", "#f97316"],
  ["mcpTools", "MCP tools", "#10b981"],
  ["systemPrompt", "System prompt", "#f59e0b"],
  ["skills", "Skills", "#9ca3af"],
]);
export const WARN_PCT = 75;
export const DANGER_PCT = 90;

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/** 1M, 500K, 42.5K, 900 (mirror of server/context_meter.mjs fmtTokens). */
export function fmtTokens(n) {
  const v = Math.max(0, Number(n) || 0);
  if (v >= 1_000_000) return `${+(v / 1_000_000).toFixed(v % 1_000_000 ? 1 : 0)}M`;
  if (v >= 1_000) return `${+(v / 1_000).toFixed(v >= 100_000 || v % 1_000 === 0 ? 0 : 1)}K`;
  return String(Math.round(v));
}

/** "ok" | "warn" (>= 75 %) | "danger" (>= 90 %). */
export function contextLevel(pct) { const p = Number(pct) || 0; return p >= DANGER_PCT ? "danger" : p >= WARN_PCT ? "warn" : "ok"; }

/** Pill state: { text: "18%", level, ring (0..1) }. */
export function contextPill(ctx) {
  const pct = Math.max(0, Number(ctx?.pct) || 0);
  return { text: `${Math.round(pct)}%`, level: contextLevel(pct), ring: Math.min(1, pct / 100) };
}

/** Bar segments in CONTEXT_SEGMENTS order: [{ key, label, color, tokens, width (% of the limit, total capped at 100) }]. */
export function contextSegments(ctx) {
  const limit = Math.max(1, Number(ctx?.limitTokens) || 1);
  let left = 100;
  return CONTEXT_SEGMENTS.map(([key, label, color]) => {
    const tokens = Math.max(0, Number(ctx?.breakdown?.[key]) || 0);
    const width = Math.min(left, Math.round((tokens / limit) * 10000) / 100);
    left = Math.max(0, left - width);
    return { key, label, color, tokens, width };
  });
}

/** Popover markup (the Auto-compact select carries data-ctx-select; Compact now carries data-ctx-act="compact"). */
export function contextPopoverHtml(ctx, { busy = false } = {}) {
  if (!ctx) return `<div class="ctx-h">Context</div><div class="ctx-empty">Start a chat to measure its context window.</div>`;
  const level = contextLevel(ctx.pct);
  const pct = Number(ctx.pct) || 0;
  const segs = contextSegments(ctx);
  const presets = Array.isArray(ctx.presets) ? ctx.presets : [];
  const cur = presets.find((p) => String(p.value) === String(ctx.autoCompactAt)) || presets[0] || null;
  return `<div class="ctx-h">Context</div>
    <div class="ctx-top"><span class="ctx-used ${level}">${esc(pct >= 10 ? Math.round(pct) : pct.toFixed(1))}% used</span><span class="ctx-num">${esc(fmtTokens(ctx.usedTokens))} / ${esc(fmtTokens(ctx.limitTokens))}</span></div>
    <div class="ctx-bar" role="img" aria-label="${esc(`${Math.round(pct)}% of the context window used`)}">${segs.filter((s) => s.width > 0).map((s) => `<i style="width:${s.width}%;background:${s.color}" title="${esc(`${s.label}: ${fmtTokens(s.tokens)}`)}"></i>`).join("")}</div>
    <label class="ctx-row"><span>Auto-compact at</span><select data-ctx-select aria-label="Auto-compact at">${presets.map((p) => `<option value="${esc(p.value)}"${String(p.value) === String(ctx.autoCompactAt) ? " selected" : ""}>${esc(p.label)}${p.wouldCompactNow ? " · Would compact now" : ""}</option>`).join("")}</select></label>
    ${cur?.wouldCompactNow ? `<div class="ctx-hint">Would compact now</div>` : ""}
    ${realUsageHtml(ctx)}
    <ul class="ctx-legend">${segs.map((s) => `<li><i style="background:${s.color}"></i><span>${esc(s.label)}</span><b>${esc(fmtTokens(s.tokens))}</b></li>`).join("")}</ul>
    <button type="button" class="ctx-compact" data-ctx-act="compact"${busy || !ctx.compactable ? " disabled" : ""} data-tip="Condense older turns into one summary (the latest 4 messages stay verbatim)">${busy ? "Compacting…" : "Compact now"}</button>`;
}

/** v1.2.5: real CLI token usage line (only when the thread's replies carried usage from Claude Code / Codex). */
export function realUsageHtml(ctx) {
  const r = ctx?.real; if (!r || !r.turns) return "";
  const c = Number(r.costUsd);
  const cost = r.costUsd != null && Number.isFinite(c) ? ` · $${c < 1 ? c.toFixed(3) : c.toFixed(2)} total` : "";
  return `<div class="ctx-real" data-tip="${esc(`Measured from the CLI's own usage reports (${r.turns} turn${r.turns === 1 ? "" : "s"}); estimate ${fmtTokens(ctx.estimatedTokens || 0)}`)}">Real usage · last turn ${esc(fmtTokens(r.lastTurnTokens))} · ${esc(fmtTokens(r.inputTokens + r.cacheReadTokens + r.cacheWriteTokens))} in / ${esc(fmtTokens(r.outputTokens))} out${esc(cost)}</div>`;
}

/** Tiny ring meter for the pill (stroke-dasharray over a 2πr ≈ 37.7 circumference). */
export function ringSvg(ring) {
  const c = 37.7; const on = Math.max(0, Math.min(1, Number(ring) || 0)) * c;
  return `<svg class="ctx-ring" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6" class="ctx-ring-bg"/><circle cx="8" cy="8" r="6" class="ctx-ring-fg" stroke-dasharray="${on.toFixed(2)} ${c}" transform="rotate(-90 8 8)"/></svg>`;
}

/**
 * DOM wiring: pill = #btnContext, popover = #contextPop. deps: { api, getThreadId(), toast(text, opts) }.
 * Returns { refresh(), refreshSoon(), close(), get snapshot() }.
 */
export function createContextWidget({ pill, pop, api, getThreadId, toast = () => {} }) {
  let ctx = null; let open = false; let busy = false; let seq = 0; let timer = 0;
  const paint = () => {
    const st = contextPill(ctx);
    pill.dataset.level = ctx ? st.level : "ok";
    pill.innerHTML = `${ringSvg(ctx ? st.ring : 0)}<b class="ctx-pill-pct">${ctx ? st.text : "0%"}</b>`;
    pill.setAttribute("aria-label", `Context window usage ${ctx ? st.text : "0%"} — auto-compact settings`);
    if (open) pop.innerHTML = contextPopoverHtml(ctx, { busy });
  };
  async function refresh() {
    const id = getThreadId();
    const mine = ++seq;
    if (!id) { ctx = null; paint(); return; }
    try { const r = await api(`/api/threads/${encodeURIComponent(id)}/context`); if (mine === seq) ctx = r; } catch { if (mine === seq) ctx = null; }
    if (mine === seq) paint();
  }
  const refreshSoon = () => { clearTimeout(timer); timer = setTimeout(refresh, 250); };
  const close = () => { open = false; pop.hidden = true; pill.setAttribute("aria-expanded", "false"); };
  const show = () => { open = true; pop.hidden = false; pill.setAttribute("aria-expanded", "true"); paint(); refresh(); };
  pill.addEventListener("click", () => (open ? close() : show()));
  pop.addEventListener("change", async (e) => {
    const sel = e.target.closest("[data-ctx-select]"); if (!sel) return;
    const v = sel.value === "auto" ? "auto" : Number(sel.value);
    try { await api("/api/context/settings", { autoCompactAt: v }); toast(`Auto-compact at ${sel.selectedOptions[0]?.textContent.split(" · ")[0] || v}`, { ms: 1600 }); } catch (err) { toast(err.message, { error: true }); }
    refresh();
  });
  pop.addEventListener("click", async (e) => {
    if (!e.target.closest("[data-ctx-act=compact]") || busy) return;
    const id = getThreadId(); if (!id) return;
    busy = true; paint();
    try {
      const r = await api(`/api/threads/${encodeURIComponent(id)}/compact`, {});
      ctx = r;
      toast(r.compacted ? `Compacted ${r.compactedCount} earlier messages` : "Nothing to compact yet", { ms: 2000 });
    } catch (err) { toast(err.message, { error: true }); } finally { busy = false; paint(); }
  });
  document.addEventListener("pointerdown", (e) => { if (open && !pop.contains(e.target) && !pill.contains(e.target)) close(); });
  document.addEventListener("keydown", (e) => { if (open && e.key === "Escape") { close(); pill.focus(); } });
  paint();
  return { refresh, refreshSoon, close, get snapshot() { return ctx; } };
}
