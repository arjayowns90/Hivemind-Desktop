// v2.0.0 Phase 2 (Pass 2C): Per-project usage & cost ledger — pure aggregation + rendering helpers.
// Accepts BOTH raw `usage_events` rows (snake_case or camelCase, one row per call) AND pre-aggregated
// `queryUsageSummary` group rows ({ key, events, inputTokens, ... }) — or the whole summary object itself.
// Zero dependencies; every rendered value is escaped; no inline event handlers.

const DAY_MS = 86400_000;
export const LEDGER_RANGES = Object.freeze({ "7d": 7 * DAY_MS, "30d": 30 * DAY_MS, all: null });
export const LEDGER_GROUPS = Object.freeze(["project", "provider", "model", "task", "account"]);

const RANGE_PILLS = Object.freeze([["7d", "7d"], ["30d", "30d"], ["all", "All"]]);
const GROUP_PILLS = Object.freeze([["project", "Project"], ["model", "Model"], ["provider", "Provider"], ["task", "Task"]]);
// groupBy → [raw snake_case column, camelCase alias, fallback key, queryUsageSummary group name]
const GROUP_FIELDS = Object.freeze({
  project: ["project_id", "projectId", "unassigned", "byProject"],
  provider: ["provider", "provider", "unknown", "byProvider"],
  model: ["model", "model", "unknown", "byModel"],
  task: ["task_type", "taskType", "unknown", "byTaskType"],
  account: ["account_id", "accountId", "default", "byAccount"],
});
const FALLBACK_LABELS = Object.freeze({ unassigned: "Standalone", default: "Default", unknown: "Unknown" });

const defaultEsc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const SAFE_COLOR = /^(#[0-9a-fA-F]{3,8}|var\(--[a-z0-9-]+\))$/;
const NEUTRAL_COLOR = "var(--accent)";

/** Clamp to a finite non-negative number (NaN / negative / non-numeric → 0). */
const num = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : 0; };
const clamp = (lo, hi, v) => Math.min(hi, Math.max(lo, Number.isFinite(v) ? v : lo));
const pick = (row, a, b) => (row[a] !== undefined ? row[a] : row[b]);
const keyOf = (v, fallback) => { const s = v == null ? "" : String(v).trim(); return s || fallback; };

/** Only allow `#hex` (3–8 digits) or `var(--token)`; anything else is rejected (returns null). */
export function safeColor(c) { const s = String(c ?? "").trim(); return SAFE_COLOR.test(s) ? s : null; }

/** Absolute epoch cutoff for a LEDGER_RANGES key (null = all time / unknown range). */
export function rangeSinceMs(range, now = Date.now()) {
  const span = Object.hasOwn(LEDGER_RANGES, range) ? LEDGER_RANGES[range] : null;
  return span == null ? null : now - span;
}

const emptySums = () => ({ events: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, durationMs: 0 });

/** Normalize one row (raw event OR pre-aggregated group row) into numeric sums. */
function rowSums(row) {
  const isAgg = row.events !== undefined;
  return {
    events: isAgg ? Math.floor(num(row.events)) : 1,
    inputTokens: num(pick(row, "input_tokens", "inputTokens")),
    outputTokens: num(pick(row, "output_tokens", "outputTokens")),
    cacheReadTokens: num(pick(row, "cache_read_tokens", "cacheReadTokens")),
    cacheWriteTokens: num(pick(row, "cache_write_tokens", "cacheWriteTokens")),
    costUsd: num(pick(row, "cost_usd", "costUsd")),
    durationMs: num(pick(row, "duration_ms", "durationMs")),
  };
}
function addSums(into, s) { for (const k of Object.keys(into)) into[k] += s[k]; }
const roundCost = (v) => Math.round(v * 1e6) / 1e6;

/**
 * Aggregate usage rows into a ledger.
 * @param events raw usage_events rows, queryUsageSummary group rows, or a whole queryUsageSummary object
 * @returns {{ total, rows: Array<{ key, label, events, inputTokens, outputTokens, totalTokens, costUsd, sharePct, durationMs }> }}
 */
export function aggregateUsageEvents(events, { groupBy = "project", sinceMs = null, projectNames = {}, labelFor = null } = {}) {
  const mode = Object.hasOwn(GROUP_FIELDS, groupBy) ? groupBy : "project";
  const [col, alias, fallback, summaryName] = GROUP_FIELDS[mode];
  let list = events;
  if (list && !Array.isArray(list) && typeof list === "object") list = Array.isArray(list[summaryName]) ? list[summaryName] : [];
  if (!Array.isArray(list)) list = [];
  const since = sinceMs == null || sinceMs === "" ? null : Number(sinceMs);
  const names = projectNames && typeof projectNames === "object" ? projectNames : {};

  const total = emptySums();
  const groups = new Map();
  for (const row of list) {
    if (!row || typeof row !== "object") continue;
    if (since != null && Number.isFinite(since) && row.at !== undefined) {
      const at = Number(row.at);
      if (!Number.isFinite(at) || at < since) continue;
    }
    const isAgg = row.events !== undefined && row.key !== undefined;
    const key = keyOf(isAgg ? row.key : pick(row, col, alias), fallback);
    const s = rowSums(row);
    addSums(total, s);
    if (!groups.has(key)) groups.set(key, emptySums());
    addSums(groups.get(key), s);
  }

  const labelOf = (key) => {
    if (mode === "project" && Object.hasOwn(names, key) && names[key] != null && String(names[key]).trim()) return String(names[key]);
    if (typeof labelFor === "function") { const l = labelFor(key, mode); if (l != null && String(l).trim()) return String(l); }
    return key === fallback && Object.hasOwn(FALLBACK_LABELS, key) ? FALLBACK_LABELS[key] : key;
  };
  const totalTokensOf = (s) => s.inputTokens + s.outputTokens + s.cacheReadTokens + s.cacheWriteTokens;
  const grandCost = total.costUsd; const grandTokens = totalTokensOf(total); const grandEvents = total.events;

  const rows = [...groups].map(([key, s]) => {
    const totalTokens = totalTokensOf(s);
    // Share by cost when any cost exists, else by tokens, else by event count.
    const sharePct = grandCost > 0 ? (s.costUsd / grandCost) * 100 : grandTokens > 0 ? (totalTokens / grandTokens) * 100 : grandEvents > 0 ? (s.events / grandEvents) * 100 : 0;
    return { key, label: labelOf(key), events: s.events, inputTokens: s.inputTokens, outputTokens: s.outputTokens, totalTokens,
      costUsd: roundCost(s.costUsd), sharePct, durationMs: s.durationMs };
  });
  rows.sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens || b.events - a.events || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return { total: { ...total, costUsd: roundCost(total.costUsd) }, rows };
}

/** 0 → "0", 950 → "950", 12400 → "12.4K", 2500000 → "2.5M", 3.2e9 → "3.2B". */
export function fmtTokensCompact(n) {
  const v = Math.round(num(n));
  if (v < 1000) return String(v);
  const tiers = [[1e3, "K"], [1e6, "M"], [1e9, "B"]];
  for (let i = 0; i < tiers.length; i++) {
    const [base, suffix] = tiers[i];
    const scaled = Math.round((v / base) * 10) / 10;
    // Promote at tier boundaries (999,960 → "1M", not "1000K").
    if (scaled < 1000 || i === tiers.length - 1) return `${String(scaled).replace(/\.0$/, "")}${suffix}`;
  }
  return String(v);
}

/** 0 → "$0.00", 0.004 → "<$0.01", 1.236 → "$1.24", 12345.6 → "$12,345.60". */
export function fmtUsdCompact(n) {
  const v = num(n);
  if (v === 0) return "$0.00";
  if (v < 0.005) return "<$0.01";
  return `$${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function fmtDuration(ms) {
  const s = Math.round(num(ms) / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60); const rm = m % 60;
  return rm ? `${h}h ${rm}m` : `${h}h`;
}

/** Render the ledger panel: filter pills, total strip, and proportional bar rows (no tables, no horizontal overflow). */
export function usageLedgerHtml(summary, { range = "7d", groupBy = "project", esc = defaultEsc, colorFor = null, emptyText = "No usage recorded for this range yet." } = {}) {
  const e = typeof esc === "function" ? esc : defaultEsc;
  const activeRange = Object.hasOwn(LEDGER_RANGES, range) ? range : "7d";
  const activeGroup = Object.hasOwn(GROUP_FIELDS, groupBy) ? groupBy : "project";
  const rows = Array.isArray(summary?.rows) ? summary.rows : [];
  const total = summary?.total || emptySums();

  const pill = (attr, value, label, active) =>
    `<button type="button" class="ul-pill${active ? " active" : ""}" ${attr}="${e(value)}" aria-pressed="${active ? "true" : "false"}">${e(label)}</button>`;
  const filters = `<div class="ul-filters" role="toolbar" aria-label="Usage ledger filters">`
    + `<div class="ul-pill-group" role="group" aria-label="Range">${RANGE_PILLS.map(([v, l]) => pill("data-ul-range", v, l, v === activeRange)).join("")}</div>`
    + `<div class="ul-pill-group" role="group" aria-label="Group by">${GROUP_PILLS.map(([v, l]) => pill("data-ul-group", v, l, v === activeGroup)).join("")}</div>`
    + `</div>`;

  if (!rows.length || !num(total.events)) {
    return `<section class="usage-ledger" data-ul-range-active="${e(activeRange)}" data-ul-group-active="${e(activeGroup)}">${filters}`
      + `<p class="ul-empty">${e(emptyText)}</p></section>`;
  }

  const totalTokens = num(total.inputTokens) + num(total.outputTokens) + num(total.cacheReadTokens) + num(total.cacheWriteTokens);
  const stat = (label, value) => `<div class="ul-stat"><span class="ul-stat-label">${e(label)}</span><span class="ul-stat-value">${e(value)}</span></div>`;
  const strip = `<div class="ul-total" style="display:flex;flex-wrap:wrap;gap:12px">`
    + stat("Cost", fmtUsdCompact(total.costUsd))
    + stat("Tokens", fmtTokensCompact(totalTokens))
    + stat("In / Out", `${fmtTokensCompact(total.inputTokens)} / ${fmtTokensCompact(total.outputTokens)}`)
    + stat("Calls", String(Math.floor(num(total.events))))
    + stat("Time", fmtDuration(total.durationMs))
    + `</div>`;

  const body = rows.map((row) => {
    const color = (typeof colorFor === "function" ? safeColor(colorFor(row.key, activeGroup)) : null) || NEUTRAL_COLOR;
    const width = clamp(0, 100, Number(row.sharePct));
    const pct = width > 0 && width < 1 ? "<1%" : `${Math.round(width)}%`;
    const title = `${row.label}: ${fmtUsdCompact(row.costUsd)} · ${fmtTokensCompact(row.totalTokens)} tokens · ${num(row.events)} calls`;
    return `<li class="ul-row" data-ul-key="${e(row.key)}" title="${e(title)}">`
      + `<div class="ul-row-head" style="display:flex;justify-content:space-between;gap:8px;min-width:0">`
      + `<span class="ul-label" style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${e(row.label)}</span>`
      + `<span class="ul-figures" style="flex:none">${e(fmtUsdCompact(row.costUsd))} · ${e(fmtTokensCompact(row.totalTokens))} · ${e(pct)}</span>`
      + `</div>`
      + `<div class="ul-bar-track" style="display:flex;width:100%;height:6px;border-radius:3px;overflow:hidden;background:var(--border)">`
      + `<span class="ul-bar" style="width: ${width.toFixed(2)}%;background:${e(color)}"></span>`
      + `</div></li>`;
  }).join("");

  return `<section class="usage-ledger" data-ul-range-active="${e(activeRange)}" data-ul-group-active="${e(activeGroup)}">${filters}${strip}`
    + `<ul class="ul-rows" style="list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px">${body}</ul></section>`;
}

/** Delegated click wiring for the ledger pills; returns an unwire() function. */
export function wireUsageLedger(container, { onFilterChange } = {}) {
  if (!container || typeof container.addEventListener !== "function") return () => {};
  const handler = (ev) => {
    const btn = ev?.target?.closest?.("[data-ul-range],[data-ul-group]");
    if (!btn || (typeof container.contains === "function" && !container.contains(btn))) return;
    const range = btn.getAttribute("data-ul-range");
    const group = btn.getAttribute("data-ul-group");
    const change = {};
    if (range != null && Object.hasOwn(LEDGER_RANGES, range)) change.range = range;
    if (group != null && Object.hasOwn(GROUP_FIELDS, group)) change.groupBy = group;
    if (!Object.keys(change).length) return;
    ev.preventDefault?.();
    if (typeof onFilterChange === "function") onFilterChange(change);
  };
  container.addEventListener("click", handler);
  return () => container.removeEventListener("click", handler);
}
