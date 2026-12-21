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

/** v1.2.19: CLI origin -> the name shown on a synced (untouched imported) chat. */
export const ARCHIVE_SOURCES = Object.freeze({ claude: "Claude Code", codex: "GPT / Codex", antigravity: "Antigravity" });
export const archiveSourceName = (origin) => ARCHIVE_SOURCES[origin] || (origin ? String(origin).charAt(0).toUpperCase() + String(origin).slice(1) : "a CLI");
/** v1.2.19: tooltip of the calm "Synced" pill. */
export const syncedTip = (ctx) => `Synced archive from ${archiveSourceName(ctx?.importedFrom)} — context starts fresh if you reply or copy into a project`;

/** Pill state: { text: "18%", level, ring (0..1) } - always 0..100 %; an untouched imported archive reads "Synced". */
export function contextPill(ctx) {
  if (ctx?.importedArchive) return { text: "Synced", level: "synced", ring: 0, archive: true };
  const pct = Math.min(100, Math.max(0, Number(ctx?.pct) || 0));
  // v2.4.2 (H3): older history dropped by the CLI's byte cap is never shown behind a green meter
  const byteCap = Number(ctx?.byteTrimmed) > 0;
  const level = contextLevel(pct);
  return { text: `${Math.round(pct)}%`, level: byteCap && level === "ok" ? "warn" : level, ring: Math.min(1, pct / 100), ...(byteCap ? { byteCap: true } : {}) };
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
/** v1.2.19: the Auto-compact select (Auto (400K) / 1M / 500K / 400K / 300K). */
export function presetSelectHtml(ctx) {
  const presets = Array.isArray(ctx?.presets) ? ctx.presets : [];
  return `<label class="ctx-row"><span>Auto-compact at</span><select data-ctx-select aria-label="Auto-compact at">${presets.map((p) => `<option value="${esc(p.value)}"${String(p.value) === String(ctx.autoCompactAt) ? " selected" : ""}>${esc(p.label)}${p.wouldCompactNow ? " · Would compact now" : ""}</option>`).join("")}</select></label>`;
}

export function contextPopoverHtml(ctx, { busy = false } = {}) {
  if (!ctx) return `<div class="ctx-h">Context</div><div class="ctx-empty">Start a chat to measure its context window.</div>`;
  if (ctx.importedArchive) {
    return `<div class="ctx-h">Context</div>
    <div class="ctx-top"><span class="ctx-used synced">Synced archive</span><span class="ctx-num">${esc(archiveSourceName(ctx.importedFrom))}</span></div>
    <p class="ctx-archive" data-ctx-archive>This chat was synced from ${esc(archiveSourceName(ctx.importedFrom))} and has not been continued in Hivemind yet, so none of it is in a context window. Context starts fresh if you reply or copy it into a project.</p>
    ${presetSelectHtml(ctx)}`;
  }
  const pct = Math.min(100, Math.max(0, Number(ctx.pct) || 0));
  const level = contextLevel(pct);
  const segs = contextSegments(ctx);
  const presets = Array.isArray(ctx.presets) ? ctx.presets : [];
  const cur = presets.find((p) => String(p.value) === String(ctx.autoCompactAt)) || presets[0] || null;
  return `<div class="ctx-h">Context</div>
    <div class="ctx-top"><span class="ctx-used ${level}">${esc(pct >= 10 ? Math.round(pct) : pct.toFixed(1))}% used</span><span class="ctx-num">${esc(fmtTokens(ctx.usedTokens))} / ${esc(fmtTokens(ctx.limitTokens))}</span></div>
    <div class="ctx-bar" role="img" aria-label="${esc(`${Math.round(pct)}% of the context window used`)}">${segs.filter((s) => s.width > 0).map((s) => `<i style="width:${s.width}%;background:${s.color}" title="${esc(`${s.label}: ${fmtTokens(s.tokens)}`)}"></i>`).join("")}</div>
    ${presetSelectHtml(ctx)}
    ${cur?.wouldCompactNow ? `<div class="ctx-hint">Would compact now</div>` : ""}
    ${historyNoteHtml(ctx)}
    ${realUsageHtml(ctx)}
    <ul class="ctx-legend">${segs.map((s) => `<li><i style="background:${s.color}"></i><span>${esc(s.label)}</span><b>${esc(fmtTokens(s.tokens))}</b></li>`).join("")}</ul>
    <button type="button" class="ctx-compact" data-ctx-act="compact"${busy || !ctx.compactable ? " disabled" : ""} data-tip="Condense older turns into one summary (the latest 4 messages stay verbatim)">${busy ? "Compacting…" : "Compact now"}</button>`;
}

/** v2.4.2 (H3): "N older messages exceed this CLI's single-turn byte cap — compact to fold them cleanly". */
export function byteCapNote(ctx) {
  const n = Number(ctx?.byteTrimmed) || 0;
  if (n <= 0) return "";
  return `${n} older message${n === 1 ? "" : "s"} exceed${n === 1 ? "s" : ""} this CLI's single-turn byte cap${ctx.byteCapLabel ? ` (${ctx.byteCapLabel})` : ""} — compact to fold them cleanly`;
}

/** v1.3.31: how much of the thread a fresh turn really sends (server packHistory); flags budget trims / clipped pastes. */
export function historyNoteHtml(ctx) {
  const sent = Number(ctx?.sentMessages);
  if (!Number.isFinite(sent)) return "";
  const trimmed = Number(ctx.trimmedMessages) || 0; const clipped = Number(ctx.clippedMessages) || 0;
  const text = trimmed
    ? `Sending the newest ${sent} messages · ${trimmed} older left out to fit the budget`
    : `Sending all ${sent} message${sent === 1 ? "" : "s"}${clipped ? ` · ${clipped} huge paste${clipped === 1 ? "" : "s"} clipped` : ""}`;
  const cap = byteCapNote(ctx);
  return `<div class="ctx-hint" data-ctx-history>${esc(text)}</div>${cap ? `<div class="ctx-hint" data-ctx-bytecap role="status">⚠ ${esc(cap)}</div>` : ""}`;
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
    pill.classList.toggle("synced", Boolean(st.archive));
    // v1.2.19: an untouched imported archive gets a calm muted "Synced" pill (no ring, no percentage)
    pill.innerHTML = st.archive ? `<b class="ctx-pill-pct ctx-pill-synced">Synced</b>` : `${ringSvg(ctx ? st.ring : 0)}<b class="ctx-pill-pct">${ctx ? st.text : "0%"}</b>`;
    pill.dataset.tip = st.archive ? syncedTip(ctx) : st.byteCap ? byteCapNote(ctx) : "Context window usage & auto-compact";
    pill.setAttribute("aria-label", st.archive ? `${syncedTip(ctx)} — auto-compact settings` : `Context window usage ${ctx ? st.text : "0%"} — auto-compact settings`);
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
