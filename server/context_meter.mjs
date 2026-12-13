// v1.2.2 Context Window Meter & Auto-Compact. Zero dependencies, pure + deterministic (unit-tested in Node).
//
// Token counts are a fast char/4 ESTIMATE (no tokenizer): good enough for a usage meter and the auto-compact
// trigger, never used for billing. Fixed buckets (system tools, MCP tool schemas, the base system prompt) are
// conservative constants for what every CLI worker / the Queen carries on top of the thread itself.

/**
 * Auto-compact thresholds offered in the Context popover (Claude Code's own presets). "auto" resolves to the active
 * model's context window (modelContextLimit), falling back to AUTO_COMPACT_DEFAULT.
 */
export const AUTO_COMPACT_PRESETS = Object.freeze(["auto", 1_000_000, 500_000, 400_000, 300_000]);
export const AUTO_COMPACT_DEFAULT = 400_000;
/** v1.2.19: retired presets -> their replacement (a saved 200K threshold loads as 300K). */
export const LEGACY_AUTO_COMPACT = Object.freeze({ 200_000: 300_000 });
/** v1.2.19: how many recent messages Hivemind actually sends as history (Queen handoff / Direct handoff tail). */
export const CONTEXT_TAIL_MESSAGES = 20;

/** Built-in CLI tool definitions (Read / Edit / Bash / Grep ...) carried by every run. */
export const SYSTEM_TOOLS_TOKENS = 8_000;
/** Base Queen Bee system prompt (format contract + delegation rules + provider table). */
export const SYSTEM_PROMPT_TOKENS = 2_500;
/** Average tool-schema cost of one enabled MCP server. */
export const MCP_TOKENS_PER_SERVER = 1_500;
/** Per-message framing overhead (role markers, separators). */
export const MESSAGE_OVERHEAD_TOKENS = 4;

/** Deterministic fast token estimate: ceil(chars / 4). */
export function estimateTokens(text) { return Math.ceil(String(text || "").length / 4); }

/**
 * v1.2.19: the context window of the model a thread talks to. A live local server's reported context length wins;
 * Gemini 4 -> 1M; Claude / Fable / Antigravity Claude / Codex (GPT-5 / GPT-6) -> 400K; anything else -> 400K.
 */
export function modelContextLimit({ providerId = null, model = null, localContextLength = null } = {}) {
  const local = Number(localContextLength);
  if (Number.isFinite(local) && local > 0) return Math.round(local);
  const pid = String(providerId || "").toLowerCase();
  const m = String(model || "");
  if (pid === "gemini" || /^gemini-4/i.test(m)) return 1_000_000;
  if (["claude", "fable", "gclaude", "codex"].includes(pid) || /^claude|^gpt-6|^gpt-5/i.test(m)) return 400_000;
  return AUTO_COMPACT_DEFAULT;
}

/** v1.2.19: short label of the model's window for the Context popover: "400K", "1M · Gemini 4", "32K · local". */
export function modelContextLabel(hint = {}) {
  const n = modelContextLimit(hint || {});
  const local = Number(hint?.localContextLength) > 0;
  const gemini = !local && (String(hint?.providerId || "").toLowerCase() === "gemini" || /^gemini-4/i.test(String(hint?.model || "")));
  return `${fmtTokens(n)}${local ? " · local" : gemini ? " · Gemini 4" : ""}`;
}

/** "auto" / number -> concrete token limit ("auto" = the model's window). Unknown values fall back to the default. */
export function resolveAutoCompact(value, modelHint = null) {
  if (value === "auto" || value == null) return modelHint ? modelContextLimit(modelHint) : AUTO_COMPACT_DEFAULT;
  const n = Number(value);
  if (LEGACY_AUTO_COMPACT[n]) return LEGACY_AUTO_COMPACT[n];
  return AUTO_COMPACT_PRESETS.includes(n) ? n : AUTO_COMPACT_DEFAULT;
}

/** Validate an autoCompactAt setting. Returns the clean value (legacy 200K -> 300K) or throws. */
export function normalizeAutoCompact(value) {
  if (value === "auto") return "auto";
  const n = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof n === "number" && LEGACY_AUTO_COMPACT[n]) return LEGACY_AUTO_COMPACT[n];
  if (typeof n === "number" && AUTO_COMPACT_PRESETS.includes(n)) return n;
  throw new Error(`autoCompactAt must be one of ${AUTO_COMPACT_PRESETS.join(", ")}`);
}

/** Compact label: 1M, 500K, 42.5K, 900. */
export function fmtTokens(n) {
  const v = Math.max(0, Number(n) || 0);
  if (v >= 1_000_000) return `${+(v / 1_000_000).toFixed(v % 1_000_000 ? 1 : 0)}M`;
  if (v >= 1_000) return `${+(v / 1_000).toFixed(v >= 100_000 || v % 1_000 === 0 ? 0 : 1)}K`;
  return String(Math.round(v));
}

export const presetLabel = (value) => (value === "auto" ? "Auto" : fmtTokens(value));

const enabledOnly = (list) => (Array.isArray(list) ? list.filter((x) => x && x.enabled !== false) : []);

const tok = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v)) : 0);
/**
 * v1.2.5 real usage totals from messages carrying msg.usage (Claude Code / Codex JSON streams). windowTokens = the
 * newest measured turn's full window (input + cache reads + cache writes + its output) plus the estimate of every
 * message after it. null when no message has real usage.
 */
export function realUsage(messages) {
  const msgs = Array.isArray(messages) ? messages : [];
  let last = -1; let turns = 0; let inputTokens = 0; let outputTokens = 0; let cacheReadTokens = 0; let cacheWriteTokens = 0; let costUsd = 0; let costKnown = false;
  msgs.forEach((m, i) => {
    const u = m?.usage;
    if (!u || typeof u !== "object") return;
    const sum = tok(u.inputTokens) + tok(u.cacheReadTokens) + tok(u.cacheWriteTokens) + tok(u.outputTokens);
    if (!sum && !Number.isFinite(Number(u.costUsd))) return;
    turns++; inputTokens += tok(u.inputTokens); outputTokens += tok(u.outputTokens); cacheReadTokens += tok(u.cacheReadTokens); cacheWriteTokens += tok(u.cacheWriteTokens);
    if (Number.isFinite(Number(u.costUsd)) && u.costUsd != null) { costUsd += Number(u.costUsd); costKnown = true; }
    if (sum) last = i;
  });
  if (!turns) return null;
  const lu = last >= 0 ? msgs[last].usage : null;
  // v1.2.13: usage totals of a turn with tool use are summed over all its model calls (several times the real
  // window), so the last call's own window (usage.contextTokens) is used whenever the CLI stream carried it.
  const lastTurnTokens = lu ? (tok(lu.contextTokens) || tok(lu.inputTokens) + tok(lu.cacheReadTokens) + tok(lu.cacheWriteTokens) + tok(lu.outputTokens)) : 0;
  const after = last >= 0 ? msgs.slice(last + 1).reduce((s, m) => s + estimateTokens(m?.text) + MESSAGE_OVERHEAD_TOKENS, 0) : 0;
  return { turns, lastTurnTokens, windowTokens: lastTurnTokens + after, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, costUsd: costKnown ? Math.round(costUsd * 1e6) / 1e6 : null };
}

/** v1.2.19: an imported CLI chat nobody has answered in Hivemind yet (every message came from the import). */
export function isImportedArchive(thread, messages) {
  const msgs = Array.isArray(messages) ? messages : (Array.isArray(thread?.messages) ? thread.messages : []);
  return Boolean(thread?.importedFrom) && msgs.every((m) => Boolean(m?.meta?.imported));
}

/**
 * v1.2.19: the messages Hivemind would really send for a thread that mixes imported history with native turns and has
 * no real CLI usage yet: everything after the newest compaction summary, capped to the recent handoff tail.
 */
export function sentContextTail(messages, limit = CONTEXT_TAIL_MESSAGES) {
  const msgs = Array.isArray(messages) ? messages : [];
  let from = 0;
  for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i]?.meta?.compacted) { from = i; break; }
  return msgs.slice(Math.max(from, msgs.length - limit));
}

/** Displayed percentage: one decimal, never above 100 (usedTokens itself stays unclamped for the compact trigger). */
export const clampPct = (used, limit) => Math.min(100, Math.round((Math.max(0, used) / Math.max(1, limit)) * 1000) / 10);

/**
 * Live context-window snapshot for a thread.
 *  thread: { messages?: [{ text }], importedFrom? } (or pass `messages` directly)
 *  skills / rules / mcpServers: Extensions-manager entries (disabled ones are ignored)
 *  autoCompactAt: "auto" | preset number (a legacy 200K reads as 300K)
 *  modelHint: { providerId, model, localContextLength } of the model the thread talks to ("auto" = its window)
 */
export function computeThreadContext({ thread = null, messages = null, skills = [], rules = [], mcpServers = [], autoCompactAt = "auto", systemPrompt = null, modelHint = null } = {}) {
  const all = Array.isArray(messages) ? messages : (Array.isArray(thread?.messages) ? thread.messages : []);
  const setting = autoCompactAt === "auto" ? "auto" : (() => { try { return normalizeAutoCompact(autoCompactAt); } catch { return "auto"; } })();
  const autoResolvedTokens = resolveAutoCompact("auto", modelHint || {});
  const limitTokens = setting === "auto" ? autoResolvedTokens : resolveAutoCompact(setting);
  const meta = { autoResolvedTokens, modelContextLabel: modelContextLabel(modelHint || {}) };
  const presetsFor = (used) => AUTO_COMPACT_PRESETS.map((value) => {
    const lim = value === "auto" ? autoResolvedTokens : value;
    return { value, label: value === "auto" ? `Auto (${fmtTokens(autoResolvedTokens)})` : presetLabel(value), tokens: lim, wouldCompactNow: used != null && used >= lim };
  });
  // v1.2.19: an untouched imported archive is not a live Hivemind session - nothing of it is in any context window yet
  if (isImportedArchive(thread, all)) {
    return {
      importedArchive: true, importedFrom: thread.importedFrom,
      usedTokens: 0, limitTokens, pct: null, autoCompactAt: setting, ...meta,
      breakdown: { messages: 0, systemTools: 0, mcpTools: 0, systemPrompt: 0, skills: 0 },
      messageCount: all.length, compactable: false,
      presets: presetsFor(null),
    };
  }
  // v1.2.5: real CLI token usage (msg.usage) wins over the estimate when it reports a fuller window.
  const real = realUsage(all);
  // v1.2.19: imported history + native turns -> estimate only the bounded tail Hivemind actually sends (never re-count
  // hundreds of ancient pre-compaction imported messages once real CLI usage arrives)
  const mixed = all.some((m) => m?.meta?.imported);
  const msgs = mixed ? sentContextTail(all) : all;
  const messageTokens = msgs.reduce((sum, m) => sum + estimateTokens(m?.text) + MESSAGE_OVERHEAD_TOKENS, 0);
  const skillTokens = enabledOnly(skills).reduce((sum, s) => sum + estimateTokens(`/${s.slug || s.name || ""} ${s.description || ""}`) + 8, 0);
  const ruleTokens = enabledOnly(rules).reduce((sum, r) => sum + (Number.isFinite(r.bytes) ? Math.ceil(r.bytes / 4) : estimateTokens(r.text)), 0);
  const breakdown = {
    messages: messageTokens,
    systemTools: SYSTEM_TOOLS_TOKENS,
    mcpTools: enabledOnly(mcpServers).length * MCP_TOKENS_PER_SERVER,
    systemPrompt: (systemPrompt == null ? SYSTEM_PROMPT_TOKENS : estimateTokens(systemPrompt)) + ruleTokens,
    skills: skillTokens,
  };
  const estimated = Object.values(breakdown).reduce((a, b) => a + b, 0);
  const usedTokens = real ? Math.max(estimated, real.windowTokens) : estimated;
  return {
    usedTokens, limitTokens,
    pct: clampPct(usedTokens, limitTokens),
    autoCompactAt: setting, ...meta,
    breakdown,
    messageCount: all.length,
    compactable: all.length > 4,
    ...(mixed ? { tailMessages: msgs.length } : {}),
    ...(real ? { source: "real", estimatedTokens: estimated, real } : {}),
    presets: presetsFor(usedTokens),
  };
}

const oneLine = (s, max = 160) => {
  const t = String(s || "").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};
export const COMPACT_MAX_BULLETS = 40;
const BULLET_RE = /^- \[[a-z]+\] /;

/**
 * Condense every message except the latest `keepRecent` into ONE system summary entry
 * ({ role: "system", meta: { compacted: true, compactedCount, compactedAt } }). Pure: returns a new array, or the
 * same array when there is nothing to compact. An earlier summary is folded in (counts add up, bullets carried over),
 * and the bullet list is capped so the summary itself stays small.
 */
export function compactMessages(messages, { keepRecent = 4, now = Date.now() } = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const keep = Math.max(0, Math.floor(Number(keepRecent) || 0));
  if (list.length <= keep) return list;
  const older = list.slice(0, list.length - keep);
  const recent = list.slice(list.length - keep);
  if (older.length === 1 && older[0]?.meta?.compacted) return list; // already compact
  let count = 0; const bullets = []; const roles = {};
  for (const m of older) {
    if (m?.meta?.compacted) {
      count += Number(m.meta.compactedCount) || 0;
      for (const line of String(m.text || "").split("\n")) if (BULLET_RE.test(line)) bullets.push(line);
      continue;
    }
    count++;
    const role = String(m?.role || "note").replace(/[^a-z]/gi, "").toLowerCase() || "note";
    roles[role] = (roles[role] || 0) + 1;
    bullets.push(`- [${role}] ${oneLine(m?.text) || "(empty)"}`);
  }
  const shown = bullets.slice(-COMPACT_MAX_BULLETS);
  const omitted = bullets.length - shown.length;
  const tally = Object.entries(roles).map(([r, n]) => `${n} ${r}`).join(", ");
  const text = [
    `🗜 Compacted ${count} earlier message${count === 1 ? "" : "s"}${tally ? ` (${tally} this pass)` : ""}. The latest ${recent.length} stay verbatim below.`,
    "",
    ...(omitted > 0 ? [`- [summary] …${omitted} older point${omitted === 1 ? "" : "s"} omitted`] : []),
    ...shown,
  ].join("\n");
  const first = list[0] || {};
  const summary = {
    id: `msg_compact_${Number(now).toString(36)}`,
    threadId: first.threadId ?? null,
    role: "system",
    text,
    meta: { compacted: true, compactedCount: count, compactedAt: now },
    at: older[older.length - 1]?.at ?? now,
  };
  return [summary, ...recent];
}
