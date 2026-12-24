// Deterministic cost-aware router + protocol guard.
// Routing follows the user's Model Controls drag order (WRK-13): the first capable, eligible, non-SAVE seat with
// headroom wins — the weekly pace line and cost tiers never reorder it.
// Priority modes:
//   BURN / NORMAL - both usable up to their caps, strictly in drag order (an over-pace NORMAL seat is never demoted).
//   SAVE   - never picked for autonomous work; a manual slash shortcut overrides it for one task.
// Claude 5h Queen reserve: standard Claude CLI workers stop at 5h >= 85 % so the Queen keeps headroom.

import { pickAccount, accountProviderFor } from "./account_pool.mjs"; // v2.4 Wave C2 multi-account selection
import { SPECIALTIES, effectiveSpecialty, isSpecialty, specialtySeats } from "./specialties.mjs"; // v2.8.0 department specialties

export const PRIOS = ["burn", "normal", "save"];
export const PROTOCOLS = ["full_tilt", "normal", "wind_down", "end_now"];
export const HARD_CAP = 98;
export const CLAUDE_WORKER_5H_CAP = 85;
/** Default cap on simultaneously active workers (settings.safety.maxParallelWorkers, 1..12). */
export const DEFAULT_MAX_PARALLEL_WORKERS = 6;

/** Resolve the worker cap from a safety object (falls back to the default on missing / invalid values). */
export function workerCap(safety) {
  const n = safety?.maxParallelWorkers;
  return Number.isInteger(n) && n >= 1 ? n : DEFAULT_MAX_PARALLEL_WORKERS;
}

export const CHEAP_TASKS = new Set(["read_heavy", "web_research", "summarize", "boilerplate"]);
export const CODE_TASKS = new Set(["code", "fix", "build", "test"]);
export const QUEEN_TASKS = new Set(["queen", "plan", "review"]);
/**
 * v2.8.0: the task type a BEE is routed as. "plan" / "review" / "queen" describe its work, but the Queen's own route (no
 * protocol gate, 98 % cap, Fable first) belongs to the Queen alone, so such a bee is routed like any other coding task.
 */
export const beeTaskType = (taskType) => (QUEEN_TASKS.has(taskType) ? "code" : taskType || "code");
/** v1.2.30: read-only "scout" work (bulky reads, history mining, repo-wide audits) routed to the Scout model slot. */
export const SCOUT_TASKS = new Set(["scout", "read", "audit"]);
/**
 * v1.3.12: capability-first specialized task types. Each routes ONLY to seats capable of that specialty, ranked by
 * drag order (SAVE never bypassed, and never silently downgraded to an unqualified coding seat).
 */
export const SPECIALIZED_TASKS = Object.freeze({
  image_gen: Object.freeze(["gemini"]),
  media_analysis: Object.freeze(["gemini", "codex"]),
  pdf_analysis: Object.freeze(["gemini", "claude", "gclaude"]),
  data_viz: Object.freeze(["codex", "gemini"]),
});
export const TASK_TYPES = [...CHEAP_TASKS, ...CODE_TASKS, ...QUEEN_TASKS, ...SCOUT_TASKS, ...Object.keys(SPECIALIZED_TASKS)];
/** v1.2.30 / v2.5.4: per-task routing slots (settings.taskModels) and their defaults. */
export const TASK_MODEL_SLOTS = Object.freeze(["queen", "scout", "coordinator"]);
export const TASK_MODEL_LABELS = Object.freeze({ queen: "Deep Queen Bee", scout: "Scout / Big Reads & Audits", coordinator: "Fast Coordinator" });
/** v2.5.4: default Deep Queen slot (Opus 5.6 High on native Claude CLI; user-customizable in Settings › Routing). */
export const DEFAULT_QUEEN_MODEL = Object.freeze({ providerId: "claude", model: "claude-opus-5-6", effort: "high" });
export const DEFAULT_SCOUT_MODEL = Object.freeze({ providerId: "claude", model: "claude-sonnet-5-5", effort: "medium" });
/** v1.2.32: the Fast Coordinator slot (routine Queen turns). */
export const DEFAULT_COORDINATOR_MODEL = Object.freeze({ providerId: "claude", model: "claude-sonnet-5-5", effort: "medium" });
export const DEFAULT_TASK_MODELS = Object.freeze({ queen: DEFAULT_QUEEN_MODEL, scout: DEFAULT_SCOUT_MODEL, coordinator: DEFAULT_COORDINATOR_MODEL });

/** v2.5.4 (WRK-19): headless Antigravity (`agy`) seats run without direct Queen tools (`AGY_QUEEN_NO_TOOLS_NOTE`). */
export const isToollessQueenRunner = (p) => p?.runner === "agy";
/** v2.8.0: this agy.exe has `--mode plan` (positively detected), so a read-only Lead can read the project's files itself. */
export const isPlanModeAgy = (p) => isToollessQueenRunner(p) && p.agyPlanMode === true;

/**
 * v2.8.0: put the user's routing switches on a router state. The ONE place settings names are read, so the orchestrator and
 * Studio always decide with the same switches. Both default to ON.
 */
export function withRoutingPrefs(state, settings) {
  return { ...state, specialtyRouting: settings?.specialtyRouting !== false, smartModelTiering: settings?.smartModelTiering !== false, modelPins: settings?.modelPins || null };
}

// ------------------------------------------------------------------------------- v2.8.0 difficulty-aware Claude models
export const CLAUDE_TIER_MODELS = Object.freeze({ light: "claude-sonnet-5-5", standard: "claude-opus-5-5", deep: "claude-opus-5-6" });
const TIERED_SEATS = new Set(["claude", "gclaude"]);
const CLAUDE_ID_RE = /^claude-(opus|sonnet)-(\d+)-(\d+)$/;
/** Specialties whose Claude work is spatial, visual or measured: always the strongest model. */
const DEEP_SPECIALTIES = new Set(["ui_ux", "visual_art", "audio_video", "qa_perf"]);
/** Files from which on a task counts as a multi-file change. */
const DEEP_FILE_COUNT = 4;
// Words that only turn up in genuinely hard briefs. "root cause" and "regression test" are left out on purpose: Hivemind
// asks for both in every coding brief. A negated word ("do not refactor") does not count.
const DEEP_HINT_RE = /(?<!\b(?:not|no|never|without|don't|avoid)\s(?:\w+\s)?)\b(?:architect\w*|refactor\w*|redesign\w*|rewrit\w*|migrat\w*|race conditions?|deadlock\w*|concurrency|memory leaks?|intermittent\w*|flaky|multi-file|tricky|complex|deep audit|security audit|spatial|ui layout|visual design)\b/i;

/** "claude-opus-5-6" -> "Opus 5.6". */
export function claudeModelLabel(id) {
  const m = CLAUDE_ID_RE.exec(String(id || ""));
  return m ? `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}.${m[3]}` : String(id || "");
}

/**
 * How hard is this dispatch item? -> { tier: "light" | "standard" | "deep", why }. Pure, reads only the item:
 * a repeat after a failed try, then the effort asked for, then the kind of work, then the brief itself.
 */
export function difficultyOf(item = {}, { specialty = null } = {}) {
  const attempt = Math.max(Number(item.attempt) || 1, Number(item.studio?.attempt) || 1);
  const type = item.taskType || "code";
  const text = String(item.studio?.title || item.task || "").slice(0, 4000);
  const files = Math.max(item.owns?.length || 0, item.studio?.files?.length || 0);
  if (attempt >= 2) return { tier: "deep", why: `attempt ${attempt}, so the strongest model takes over` };
  if (["high", "xhigh", "max"].includes(item.effort)) return { tier: "deep", why: `${item.effort} effort` };
  if (item.effort === "low") return { tier: "light", why: "low effort" };
  if (isScoutItem(item) || CHEAP_TASKS.has(type)) return { tier: "light", why: `${type.replace(/_/g, " ")} work` };
  if (QUEEN_TASKS.has(type)) return { tier: "deep", why: `${type} work` };
  const hint = DEEP_HINT_RE.exec(text);
  if (hint) return { tier: "deep", why: `hard task ("${hint[0].toLowerCase()}")` };
  if (files >= DEEP_FILE_COUNT) return { tier: "deep", why: `touches ${files} files or folders` };
  if (DEEP_SPECIALTIES.has(specialty)) return { tier: "deep", why: `${SPECIALTIES[specialty].label} work` };
  if (specialty === "research") return { tier: "light", why: `${SPECIALTIES.research.label} work` };
  if (type === "docs" && !item.effort) return { tier: "light", why: "simple docs" };
  return { tier: "standard", why: "routine task" };
}

/**
 * The Claude model for one item on an already chosen seat, or null when the model is not ours to choose: the switch is off,
 * another vendor's seat, a model pin on the card, or an item that names its own model.
 * -> { tier, model, override, reason }. `override` is "" when the seat's own default already is that model.
 * Opus 5.6 is only asked for when the seat's resolver (MOD-01) accepted it: never past `blockedModels` (CLI too old,
 * version unknown, rejected at runtime), never when `agy models` does not list it, never on a seat nobody resolved.
 */
export function pickClaudeTier(state, p, item, { specialty = null } = {}) {
  if (state?.smartModelTiering === false || !p || !TIERED_SEATS.has(p.id) || typeof item?.model === "string") return null;
  const seatModel = CLAUDE_ID_RE.exec(p.model || "");
  if (!seatModel || p.modelSource === "pin" || state?.modelPins?.[p.id]) return null;
  const off = new Set([...(p.blockedModels || []), ...(p.unlistedModels || [])]);
  const can = (id) => id === p.model || (!off.has(id) && (id !== CLAUDE_TIER_MODELS.deep || (p.id === "claude" && Boolean(p.modelSource))));
  const { tier, why } = difficultyOf(item, { specialty });
  const { light, standard, deep } = CLAUDE_TIER_MODELS;
  const isOpus = seatModel[1] === "opus";
  const newer = isOpus && (Number(seatModel[2]) > 5 || (Number(seatModel[2]) === 5 && Number(seatModel[3]) >= 6)); // a later Opus stays the top
  const wants = tier === "deep" ? [newer ? p.model : deep, isOpus ? p.model : standard, standard] : tier === "standard" ? [standard] : [light, standard];
  const model = wants.find(can) || p.model;
  const short = model !== wants[0] ? `, ${claudeModelLabel(wants[0])} is not available on this CLI` : "";
  return { tier, model, override: model === p.model ? "" : model, reason: `${claudeModelLabel(model)}: ${why}${short}` };
}

/**
 * v2.5.4 (WRK-19): resolve a Queen model id against seat version-gating / suppression (`p.blockedModels`).
 * If the wanted model is blocked on the installed CLI (e.g. `claude-opus-5-6` on `claude.exe < 2.1.340`), or already
 * equals the seat's auto-resolved default `p.model`, return "" so the seat runs its resolved default non-explicitly
 * (keeping `noteUnsupportedModel` runtime recovery intact).
 */
function resolveQueenModelForSeat(p, wantedModel) {
  const m = typeof wantedModel === "string" ? wantedModel : "";
  if (!m) return "";
  if (Array.isArray(p?.blockedModels) && p.blockedModels.includes(m)) return "";
  if (p?.model && p.model === m) return "";
  return m;
}

/**
 * v2.5.4 (WRK-19): resolve a Queen Bee fallback when the primary Deep Queen seat is SAVE, capped or unavailable.
 * Prefers native tool-capable CLI seats (Claude Opus 5.6 High -> Fable 5.2 High -> Codex Astra High -> any other
 * non-agy review seat in drag order) before falling back to tool-less `agy` seats as a warned last resort.
 */
function pickNativeFirstQueenFallback(state, all, excludeIds = []) {
  const skip = new Set(excludeIds);
  const providers = state.providers || {};
  const nativeSpecs = [
    { id: "claude", model: "claude-opus-5-6", effort: "high" },
    { id: "fable", model: "claude-fable-5-2", effort: "high" },
    { id: "codex", model: "", effort: "high" },
  ];
  for (const spec of nativeSpecs) {
    if (skip.has(spec.id)) continue;
    const p = providers[spec.id];
    if (!p || isToollessQueenRunner(p)) continue;
    if (eligible(p) && p.prio !== "save" && !isExhausted(p, "head", state)) {
      const resolvedModel = resolveQueenModelForSeat(p, spec.model);
      const shownModel = resolvedModel || p.model || spec.model;
      return {
        ok: true,
        providerId: p.id,
        provider: p,
        ...(resolvedModel ? { model: resolvedModel } : {}),
        effort: spec.effort,
        fallback: true,
        reason: `queen fallback -> ${p.id}${shownModel ? ` ${shownModel}` : ""} (native CLI)`,
      };
    }
  }
  const otherNative = all.filter((p) => !skip.has(p.id) && !isToollessQueenRunner(p) && (p.capabilities || []).includes("review"));
  const nativeOther = pickFrom(state, otherNative, "head", "queen fallback (native)");
  if (nativeOther) return { ...nativeOther, fallback: true };
  const agySeats = all.filter((p) => !skip.has(p.id) && isToollessQueenRunner(p) && (p.capabilities || []).includes("review"));
  const agyPick = pickFrom(state, agySeats, "head", "queen fallback (agy last resort)");
  if (agyPick) {
    return {
      ...agyPick,
      fallback: true,
      warning: "Using headless Antigravity Queen fallback (no direct tools)",
    };
  }
  return null;
}

/**
 * v2.5.4 (WRK-19): pick the Deep Queen seat from a user-configured slot (`settings.taskModels.queen`).
 * Honors the chosen provider/model/effort (routing `claude` + `claude-fable-*` strictly through `providers.fable` so
 * Fable's SAVE lock & weekly cap are never bypassed), respects `blockedModels` CLI version gates, preserves explicit
 * `effort: null` ("Model default"), and falls back native-CLI-first (`claude` -> `fable` -> `codex` -> other native
 * -> warned `agy` last resort).
 */
export function pickQueen(state, slot = DEFAULT_QUEEN_MODEL, { exclude = [] } = {}) {
  const cfg = slot && typeof slot === "object" && typeof slot.providerId === "string" ? slot : DEFAULT_QUEEN_MODEL;
  const providers = state?.providers || {};
  const skip = new Set(exclude);
  const all = Object.values(providers).filter((p) => !skip.has(p.id));
  const rawModel = typeof cfg.model === "string" ? cfg.model : "";
  const effort = cfg.effort === null ? null : (typeof cfg.effort === "string" && cfg.effort ? cfg.effort : "high");

  // Selecting Fable 5.2 under Claude Code strictly targets the dedicated `fable` seat; if SAVE/capped/excluded, never
  // fall through onto `providers.claude` with a Fable model — jump straight to native fallback with `fable` excluded.
  if (cfg.providerId === "claude" && /fable/i.test(rawModel)) {
    const fable = providers.fable;
    if (!skip.has("fable") && eligible(fable) && fable.prio !== "save" && !isExhausted(fable, "head", state)) {
      return { ok: true, providerId: "fable", provider: fable, model: rawModel, effort, reason: `queen: fable ${rawModel}${effort ? ` (${effort})` : ""}` };
    }
    const fb = pickNativeFirstQueenFallback(state, all, [...exclude, "fable"]);
    return fb || { ok: false, providerId: null, reason: "no eligible queen/reviewer (all SAVE, capped or missing)", blocked: "exhausted" };
  }

  let p = providers[cfg.providerId];
  if (cfg.providerId === "local") p = rankCandidates(state, all.filter((x) => x.tier === "local" && eligible(x)), "head")[0]?.p;
  if (p && !skip.has(p.id) && eligible(p) && p.prio !== "save" && !isExhausted(p, "head", state)) {
    const model = resolveQueenModelForSeat(p, rawModel);
    const shownModel = model || p.model || rawModel;
    return {
      ok: true,
      providerId: p.id,
      provider: p,
      model,
      effort,
      ...(isToollessQueenRunner(p) ? { warning: "Headless Antigravity Queen runs without direct tools" } : {}),
      reason: `queen: ${p.id}${shownModel ? ` ${shownModel}` : ""}${effort ? ` (${effort})` : ""}`,
    };
  }

  const blocked = new Set(exclude);
  if (p?.id) blocked.add(p.id);
  const fb = pickNativeFirstQueenFallback(state, all, [...blocked]);
  return fb || { ok: false, providerId: null, reason: "no eligible queen/reviewer (all SAVE, capped or missing)", blocked: "exhausted" };
}

/** v2.6.0 Studio: a Department Lead stops being picked automatically once ANY of its quota pool's 5h windows reaches this. */
export const LEAD_POOL_5H_CAP = 85;

const poolOf = (p) => (p ? p.quotaGroup || p.id : null);
/** "codex" -> "Codex": short pool name for the reason lines. */
const poolLabel = (p) => ({ claude: "Claude", codex: "Codex", "agy-3p": "Antigravity (Claude)", "agy-gemini": "Antigravity (Gemini)", local: "local models" })[poolOf(p)] || String(p?.label || p?.id || "this seat");
/** "Codex CLI · Astra 6.3 · high"; a model other than the seat's own default is named explicitly. */
const seatLabel = (p, model, effort) => {
  const own = claudeModelLabel(p.model); const name = p.label || p.id;
  const swapped = CLAUDE_ID_RE.test(model || "") && own && name.includes(own) ? name.replace(own, claudeModelLabel(model)) : `${p.short || p.id} · ${model}`;
  return `${model && model !== p.model ? swapped : name}${effort ? ` · ${effort}` : ""}`;
};

/** Why a seat may not lead right now (null = it may). The 85 % cap is per POOL: every seat sharing the quota counts, for every vendor. */
function leadBlock(state, p, { capMatters = true } = {}) {
  if (!p) return "not configured";
  if (state.quotaOut?.has(p.id)) return "out of quota (its last run was turned away)";
  if (p.available === false) return "not installed";
  if (p.enabled === false) return "switched off";
  if (p.needsSignIn === true) return "not signed in";
  if (p.needsApiKey === true) return "waiting for an API key";
  if (p.prio === "save") return "on SAVE";
  if (p.tier !== "local") {
    const seats = [p, ...sameQuota(state, p, p.quotaGroup)];
    if (seats.some((x) => x.weeklyPct != null && x.weeklyPct >= HARD_CAP)) return `${poolLabel(p)} weekly limit reached`;
    const fiveH = Math.max(...seats.map((x) => (x.fiveHPct != null ? x.fiveHPct : -1)));
    if (fiveH >= HARD_CAP) return `${poolLabel(p)} 5h window is full`;
    if (capMatters && fiveH >= LEAD_POOL_5H_CAP) return `${poolLabel(p)} 5h window at ${Math.round(fiveH)}% (Lead limit ${LEAD_POOL_5H_CAP}%)`;
  }
  return null;
}

/**
 * v2.6.0 Studio: the ONE place that decides which seat leads a department.
 *   1. dept.leadSlot / dept.modelPin ({ providerId, model, effort }): the user's pin wins. SAVE, sign-in, "not installed"
 *      and the hard caps still apply; the softer 85 % Lead cap does not (an explicit choice), it is only shown.
 *   2. v2.8.0: the department's specialty (server/specialties.mjs): its preferred seats in order, unless
 *      state.specialtyRouting is false. A seat on SAVE, at a cap or resting is passed over, never forced.
 *   3. every installed seat that can review and is not Queen-only, minus SAVE and minus pools at the 85 % Lead cap;
 *      a different quota pool than the active Queen is PREFERRED (never required). Fable leads by a pin or a specialty only.
 *   4. the user's Model Controls drag order.
 * Antigravity seats lead like any other once their agy.exe has the read-only plan mode (isPlanModeAgy). Without it they have
 * no file tools, are never picked automatically and only offered as `suggested*` with a reason until the user pins one.
 * A pin that cannot run falls back to the automatic pick and says so.
 * Returns { ok, providerId, provider, model, effort, label, reason, suggestedProviderId, suggestedModel, suggestedEffort,
 * suggestedLabel, suggestedReason, skippedNote, poolWarning }. `suggested*` is a 1-click alternative (null = none).
 * Read-only and never gated by protocol; the caller's launch path applies END NOW / WIND DOWN.
 * v2.7.2: `exclude` = seats that just answered "quota exhausted". Not even a pin or a suggestion may use them.
 */
export function pickLead(state, { explain = true, dept = null, queenProviderId = null, exclude = [] } = {}) {
  const st = { ...state, providers: state?.providers || {}, quotaOut: new Set(exclude) };
  const providers = st.providers;
  const queenSeat = providers[queenProviderId || "fable"] || null;
  const queenPool = poolOf(queenSeat);
  const all = Object.values(providers);
  const canLead = (p) => (p.capabilities || []).includes("review");
  const native = all.filter((p) => canLead(p) && !isToollessQueenRunner(p));
  const leaders = [...native, ...all.filter((p) => canLead(p) && isPlanModeAgy(p))];
  const byOrder = (list) => [...list].sort((a, b) => rankIn(st.order, a.id) - rankIn(st.order, b.id));

  const usable = byOrder(leaders.filter((p) => !leadBlock(st, p)));
  const ordinary = usable.filter((p) => !p.queenOnly);
  const other = ordinary.filter((p) => poolOf(p) !== queenPool);
  const byQuota = other[0] || ordinary[0] || null;
  const specialty = st.specialtyRouting === false ? "auto" : effectiveSpecialty(dept);
  const preferred = specialtySeats(specialty, st.order);
  const match = preferred.map((id) => usable.find((p) => p.id === id)).find(Boolean) || null;
  const best = match || byQuota;
  const effortFor = (p) => (dept?.leadEffort || (p.effort === "low" || !p.effort ? "medium" : p.effort));
  // The Claude model of an automatic Lead: planning counts as hard work, a research department reads. Never for a pin, and
  // never without a department (a climb's critic keeps its seat's own model).
  const tierFor = (p) => (dept ? pickClaudeTier(st, p, { taskType: specialty === "research" ? "code" : "plan", effort: dept.leadEffort || undefined }, { specialty }) : null);
  const modelFor = (p) => tierFor(p)?.model || p.model || "";
  const whyBest = (p) => {
    if (match && p.id === match.id) return `best match for this department's specialty (${SPECIALTIES[specialty].label})`;
    if (!queenPool || poolOf(p) === queenPool) return `first usable seat in your model order${queenPool ? ` (shares the ${poolLabel(p)} quota with Queen Bee; no other pool is free)` : ""}`;
    return `uses the ${poolLabel(p)} quota, separate from Queen Bee's ${poolLabel(queenSeat)} quota`;
  };
  const skipped = byOrder(leaders.filter((p) => p.available !== false && p.enabled !== false && (!p.queenOnly || preferred.includes(p.id)))).map((p) => ({ p, why: leadBlock(st, p) })).filter((x) => x.why);
  const blank = { suggestedProviderId: null, suggestedModel: null, suggestedEffort: null, suggestedLabel: null, suggestedReason: null, skippedNote: null, poolWarning: null };
  // "Use" turns a suggestion into a pin, so it names the seat's own model, never one matched to today's difficulty.
  const suggest = (p, reason) => ({ suggestedProviderId: p.id, suggestedModel: p.model || "", suggestedEffort: effortFor(p), suggestedLabel: seatLabel(p, p.model, effortFor(p)), suggestedReason: reason });
  const poolWarning = (p) => (queenPool && poolOf(p) === queenPool ? `Shares the ${poolLabel(p)} quota with Queen Bee` : null);
  const finish = (r) => (explain ? r : { ok: r.ok, providerId: r.providerId, provider: r.provider, model: r.model, effort: r.effort, label: r.label, reason: r.reason, ...(r.blocked ? { blocked: r.blocked } : {}) });

  const rawPin = dept?.leadSlot || dept?.modelPin || null;
  const pin = rawPin && typeof rawPin === "object" && typeof rawPin.providerId === "string" && rawPin.providerId ? rawPin : null;
  let pinNote = null;
  if (pin) {
    let p = providers[pin.providerId];
    if (pin.providerId === "local") p = rankCandidates(st, all.filter((x) => x.tier === "local" && eligible(x)), "worker")[0]?.p;
    const wanted = typeof pin.model === "string" ? pin.model : "";
    const why = leadBlock(st, p, { capMatters: false }) || (Array.isArray(p?.blockedModels) && wanted && p.blockedModels.includes(wanted) ? `${wanted} is not available on the installed CLI` : null);
    if (!why) {
      const model = wanted || p.model || "";
      const effort = pin.effort === null ? null : (typeof pin.effort === "string" && pin.effort ? pin.effort : effortFor(p));
      const soft = leadBlock(st, p);
      const better = best && best.id !== p.id && (soft || poolWarning(p) || (isToollessQueenRunner(p) && !isPlanModeAgy(p))) ? best : null;
      return finish({
        ok: true, providerId: p.id, provider: p, model, effort, label: seatLabel(p, model, effort), pinned: true, modelPinned: Boolean(wanted),
        reason: "pinned by you for this department", ...blank, ...(better ? suggest(better, whyBest(better)) : {}),
        skippedNote: soft ? `Pinned seat is running low: ${soft}` : null,
        poolWarning: isToollessQueenRunner(p) && !isPlanModeAgy(p) ? "Headless Antigravity leads without direct file tools" : poolWarning(p),
      });
    }
    pinNote = `Your pinned Lead ${p ? p.label || p.id : pin.providerId} was skipped: ${why}`;
  }

  // The seat the user would have got (first in drag order) and why it was passed over; one line, never a silent swap.
  // Also named: a seat of another pool that would have been preferred over sharing the Queen's quota.
  // v2.8.0: with a specialty that is every better-suited seat that was not free.
  const better = match ? preferred.slice(0, preferred.indexOf(match.id)) : preferred;
  const passed = match ? skipped.filter((x) => better.includes(x.p.id)) : best ? skipped.filter((x) => better.includes(x.p.id) || rankIn(st.order, x.p.id) < rankIn(st.order, best.id) || (poolOf(best) === queenPool && poolOf(x.p) !== queenPool)) : skipped;
  const skippedNote = [pinNote, ...passed.filter((x) => x.p.id !== pin?.providerId).map((x) => `${x.p.label || x.p.id} skipped: ${x.why}`)].filter(Boolean).join(" · ") || null;
  if (best) {
    const effort = effortFor(best); const tier = tierFor(best);
    // Drag order's first choice when only the pool preference moved us off it: offered as a visible 1-click alternative.
    // A specialty match that shares the Queen's quota offers the seat with its own quota the same way.
    const first = !match && ordinary[0].id !== best.id ? ordinary[0] : null;
    const apart = match && poolWarning(match) ? other.find((p) => p.id !== match.id) : null;
    return finish({
      ok: true, providerId: best.id, provider: best, model: modelFor(best), effort, label: seatLabel(best, modelFor(best), effort), pinned: false, tier,
      reason: `${whyBest(best)}${tier ? ` · ${tier.reason}` : ""}`, ...blank, ...(first ? suggest(first, `first in your model order, but it shares the ${poolLabel(first)} quota with Queen Bee`) : apart ? suggest(apart, `uses the ${poolLabel(apart)} quota, separate from Queen Bee's ${poolLabel(queenSeat)} quota`) : {}),
      skippedNote, poolWarning: poolWarning(best),
    });
  }

  const agy = byOrder(all.filter((p) => canLead(p) && isToollessQueenRunner(p) && !isPlanModeAgy(p) && !leadBlock(st, p)))[0] || null;
  return finish({
    ok: false, providerId: null, provider: null, model: null, effort: null, label: null, pinned: false, blocked: "exhausted",
    reason: "no Lead seat is free right now", ...blank,
    ...(agy ? suggest(agy, "the only seat with quota left, but headless Antigravity has no direct file tools; pin it to use it anyway") : {}),
    skippedNote,
  });
}

/**
 * v1.2.32 / v1.3.0: pick the seat for a Fast Coordinator (read-only Queen) turn. Checks the configured slot's own
 * eligibility, SAVE lock and cap (including the 85 % Claude 5h worker reserve for non-Fable models like Sonnet) FIRST
 * — never short-circuiting onto `providers.fable` to bypass SAVE or the 15 % Queen reserve. If the slot is healthy and
 * lives on the Queen seat's own CLI, runs on that read-only Queen seat with the fast model; if the slot is on SAVE,
 * unavailable or at its cap, spills cleanly to the next eligible non-SAVE review-capable seat (with its own model)
 * instead of bypassing SAVE via `fable`. Never gated by protocol (read-only). { ok: false } -> Deep Queen.
 */
export function pickCoordinator(state, slot = DEFAULT_COORDINATOR_MODEL) {
  const cfg = slot && typeof slot === "object" && typeof slot.providerId === "string" ? slot : DEFAULT_COORDINATOR_MODEL;
  const providers = state?.providers || {};
  const model = typeof cfg.model === "string" ? cfg.model : "";
  const effort = typeof cfg.effort === "string" && cfg.effort ? cfg.effort : null;
  let p = providers[cfg.providerId];
  if (cfg.providerId === "local") p = rankCandidates(state, Object.values(providers).filter((x) => x.tier === "local" && eligible(x)), "worker")[0]?.p;
  if (!p) return { ok: false, reason: `fast coordinator: ${cfg.providerId} not configured` };

  // Non-Fable coordinator models (e.g. Sonnet) respect the 85% Claude 5h worker reserve so Deep Queen Fable keeps 15%.
  const role = p.queenOnly || /fable/i.test(model) ? "head" : "worker";
  const slotBlockedReason = !eligible(p)
    ? `fast coordinator: ${p.id} unavailable`
    : p.prio === "save"
      ? `fast coordinator: ${p.id} on SAVE`
      : isExhausted(p, role, state)
        ? `fast coordinator: ${p.id} at its cap`
        : null;

  if (!slotBlockedReason) {
    const queen = providers.fable;
    if (model && queen && queen.id !== p.id && queen.runner && queen.runner === p.runner && eligible(queen) && queen.prio !== "save" && !isExhausted(queen, role, state)) {
      return { ok: true, providerId: queen.id, provider: queen, model, effort, coordinator: true, reason: `fast coordinator -> ${model} on the Queen seat (${queen.runner})` };
    }
    return { ok: true, providerId: p.id, provider: p, model, effort, coordinator: true, reason: `fast coordinator -> ${p.id}${model ? ` ${model}` : ""}` };
  }

  // Configured slot is SAVE / unavailable / capped -> spill cleanly to the next eligible non-SAVE native-tool review seat
  // (never silently spilling onto tool-less headless `agy` while any native Queen-capable seat is alive; WRK-19).
  const nativeFallbacks = Object.values(providers).filter((x) => x && x.id !== p.id && !x.queenOnly && !isToollessQueenRunner(x) && (x.capabilities || []).includes("review"));
  const fb = pickFrom(state, nativeFallbacks, "worker", "fast coordinator spillover");
  if (fb) {
    return {
      ...fb,
      model: "",
      effort: fb.provider?.effort || "medium",
      coordinator: true,
      fallback: true,
      reason: `${slotBlockedReason} -> ${fb.reason}`,
    };
  }
  // Google-only / all-native-exhausted PCs: allow warned agy Medium spillover only when zero native Queen seats are alive
  // (so routine turns don't unnecessarily escalate to agy High).
  const hasNativeQueen = Object.values(providers).some((x) => x && !isToollessQueenRunner(x) && (x.queenOnly || (x.capabilities || []).includes("review")) && eligible(x) && x.prio !== "save" && !isExhausted(x, "head", state));
  if (!hasNativeQueen) {
    const agyFallbacks = Object.values(providers).filter((x) => x && x.id !== p.id && !x.queenOnly && isToollessQueenRunner(x) && (x.capabilities || []).includes("review"));
    const agyFb = pickFrom(state, agyFallbacks, "worker", "fast coordinator spillover (agy last resort)");
    if (agyFb) {
      return {
        ...agyFb,
        model: "",
        effort: agyFb.provider?.effort || "medium",
        coordinator: true,
        fallback: true,
        warning: "Using headless Antigravity Fast Coordinator fallback (no direct tools)",
        reason: `${slotBlockedReason} -> ${agyFb.reason}`,
      };
    }
  }
  return { ok: false, reason: slotBlockedReason };
}

/** Is this dispatch item a read-only scout job (role "scout" or taskType scout / read / audit)? */
export function isScoutItem(item) {
  return Boolean(item) && (item.role === "scout" || item.scout === true || SCOUT_TASKS.has(item.taskType));
}

/**
 * v1.2.30: pick the provider + model for a scout item. The configured slot (settings.taskModels.scout, default
 * Sonnet 5.5 Medium) wins when its seat is installed, enabled, not on SAVE and not exhausted; otherwise the first
 * eligible non-SAVE read_heavy-capable seat in the Model Controls drag order is used (via the read_heavy route). SAVE is never
 * bypassed and the protocol gate always applies. Returns a pickForTask-shaped result plus { model, effort, scout }.
 */
export function pickScout(state, slot = DEFAULT_SCOUT_MODEL, { loop = false, exclude = [] } = {}) {
  const cfg = slot && typeof slot === "object" && typeof slot.providerId === "string" ? slot : DEFAULT_SCOUT_MODEL;
  const providers = state.providers || {};
  if (state.protocol === "end_now") return { ok: false, providerId: null, reason: "protocol end_now: no new work", blocked: "protocol" };
  const gate = protocolAllowsStart(state.protocol, state.activeCount || 0, { maxWorkers: workerCap(state.safety) });
  if (!gate.ok) return { ok: false, providerId: null, reason: gate.reason, blocked: "protocol" };
  const effort = typeof cfg.effort === "string" && cfg.effort ? cfg.effort : null;
  let p = providers[cfg.providerId];
  if (cfg.providerId === "local") p = rankCandidates(state, Object.values(providers).filter((x) => x.tier === "local" && eligible(x)), "worker")[0]?.p;
  const skip = new Set(exclude);
  if (p && !skip.has(p.id) && eligible(p) && !p.queenOnly && p.prio !== "save" && !isExhausted(p, "worker", state)) {
    return { ok: true, providerId: p.id, provider: p, model: typeof cfg.model === "string" ? cfg.model : "", effort, scout: true, reason: `scout -> ${p.id}${cfg.model ? ` ${cfg.model}` : ""} (Scout slot)` };
  }
  const why = !p ? "not configured" : p.prio === "save" ? "on SAVE" : !eligible(p) ? "unavailable" : "at its cap";
  const fb = pickForTask("read_heavy", state, { loop, exclude: [...skip, cfg.providerId, "fable"] });
  if (!fb.ok) return { ...fb, reason: `scout: ${cfg.providerId} ${why}; ${fb.reason}` };
  return { ...fb, model: null, effort, scout: true, fallback: true, reason: `scout: ${cfg.providerId} ${why} -> next read_heavy seat in drag order (${fb.reason})` };
}

/** Manual slash shortcuts -> provider ids. Normal chat (no slash) goes straight to Queen Bee. */
export const SLASH_PROVIDERS = {
  "/g": "gclaude", // Google Claude via agy
  "/o": "claude", // Claude CLI Opus
  "/a": "codex", // Codex CLI Astra
  "/f": "fable", // Claude CLI Fable worker
  "/n": "gemini", // Gemini Neon via agy
  "/q": "qwen", "/qwen": "qwen", // Qwen Code CLI
  "/c": "copilot", "/copilot": "copilot", // GitHub Copilot CLI
  "/l": "local", "/local": "local", "/ollama": "local", // best local model server (Ollama / LM Studio / custom)
  "/d": "aider", "/aider": "aider", // Aider CLI
  "/oc": "opencode", "/opencode": "opencode", // OpenCode CLI
};
/** v1.2.32: explicit Deep Queen (Fable 5.2 High) for this message, bypassing the Fast Coordinator. */
export const SLASH_DEEP_QUEEN = Object.freeze(["/queen", "/deep"]);
export const SLASH_EFFORT = {
  "/low": "low", "/med": "medium", "/high": "high", "/extra": "xhigh",
};

const SLASH_LABELS = {
  fable: "Claude CLI Fable worker", gclaude: "Google Claude (agy)", claude: "Claude CLI Opus", codex: "Codex CLI Astra",
  gemini: "Gemini Neon (agy)", qwen: "Qwen Code CLI", local: "Local model (Ollama / LM Studio)", copilot: "GitHub Copilot CLI",
  aider: "Aider CLI", opencode: "OpenCode CLI",
};

/**
 * Full slash-command registry (frozen), consumed by the composer autocomplete.
 * Provider rows: { cmd, kind: "provider", provider, label, aliases }. Effort rows: { cmd, kind: "effort", effort, label }.
 */
export const SLASH_COMMANDS = Object.freeze([
  ...Object.entries(SLASH_PROVIDERS).map(([cmd, provider]) => Object.freeze({
    cmd, kind: "provider", provider,
    label: SLASH_LABELS[provider] || provider,
    aliases: Object.freeze(Object.keys(SLASH_PROVIDERS).filter((c) => c !== cmd && SLASH_PROVIDERS[c] === provider)),
  })),
  ...Object.entries(SLASH_EFFORT).map(([cmd, effort]) => Object.freeze({ cmd, kind: "effort", effort, label: `Effort: ${effort}` })),
]);

/** Is a slash target usable right now? "local" = any reachable, enabled local-tier model server. */
export function slashTargetAvailable(provider, providers = {}) {
  const ok = (p) => Boolean(p) && p.available !== false && p.enabled !== false && p.needsApiKey !== true && p.needsSignIn !== true;
  if (provider === "local") return Object.values(providers).some((p) => p && p.tier === "local" && ok(p));
  return ok(providers[provider]);
}

/**
 * Slash-command table for UI autocomplete. With a providers map (router/discovery shape), each provider row is
 * tagged with installed/available; without one, availability is null (unknown). Effort rows are always available.
 */
export function slashCommandTable(providers = null) {
  return SLASH_COMMANDS.map((r) => {
    if (r.kind !== "provider") return { ...r, available: true };
    if (!providers) return { ...r, aliases: [...r.aliases], available: null };
    const list = r.provider === "local" ? Object.values(providers).filter((p) => p && p.tier === "local") : [providers[r.provider]].filter(Boolean);
    const installed = list.some((p) => p.available !== false);
    return { ...r, aliases: [...r.aliases], installed, available: slashTargetAvailable(r.provider, providers) };
  });
}

/** Is "/tok" one of the built-in provider / effort shortcuts (or an alias)? */
export function isBuiltinSlash(tok) {
  const t = String(tok || "").toLowerCase();
  return Boolean(SLASH_PROVIDERS[t] || SLASH_EFFORT[t] || SLASH_DEEP_QUEEN.includes(t));
}

/**
 * Parse leading slash shortcuts: "/o /high fix the bug" -> { provider: "claude", effort: "high", text }.
 * v1.2: a following non-built-in "/<name>" token is reported as skillCandidate (+ skillText = the rest). `text` is NOT
 * changed for it: the orchestrator strips it only when an enabled skill with that name really exists.
 */
export function parseSlash(text) {
  let rest = String(text || "").trimStart();
  const out = { provider: null, slash: null, effort: null, queen: false, deep: false, readOnly: false, text: rest, skillCandidate: null, skillText: null };
  for (let i = 0; i < 3; i++) {
    const m = rest.match(/^(\/[a-z]+)(?=\s|$)/i);
    if (!m) break;
    const tok = m[1].toLowerCase();
    if (!out.provider && SLASH_PROVIDERS[tok]) {
      out.provider = SLASH_PROVIDERS[tok]; out.slash = tok;
    } else if (SLASH_EFFORT[tok]) {
      out.effort = SLASH_EFFORT[tok];
    } else if (SLASH_DEEP_QUEEN.includes(tok)) {
      out.deep = true; // v1.2.32: /queen or /deep -> Deep Queen for this message
    } else break;
    rest = rest.slice(m[1].length).trimStart();
  }
  out.text = rest;
  const sk = rest.match(/^\/([A-Za-z0-9][\w.-]{0,63})(?=\s|$)/);
  if (sk && !isBuiltinSlash(`/${sk[1]}`)) { out.skillCandidate = sk[1].toLowerCase(); out.skillText = rest.slice(sk[0].length).trimStart(); }
  return out;
}

/**
 * Can a NEW worker start under this protocol?
 * full_tilt is parallel but never unbounded: at most maxWorkers (settings.safety.maxParallelWorkers) at once.
 */
export function protocolAllowsStart(protocol, activeCount = 0, { manual = false, maxWorkers = DEFAULT_MAX_PARALLEL_WORKERS } = {}) {
  switch (protocol) {
    case "end_now": return { ok: false, reason: "protocol end_now: no new work" };
    case "wind_down": return manual ? { ok: true, reason: "manual task during wind_down" } : { ok: false, reason: "protocol wind_down: finishing active work, starting none" };
    case "normal": return activeCount < 1 ? { ok: true } : { ok: false, reason: "protocol normal: one active worker at a time" };
    case "full_tilt": return activeCount < maxWorkers ? { ok: true } : { ok: false, reason: `protocol full_tilt: ${maxWorkers} workers already active (maxParallelWorkers)` };
    default: return { ok: false, reason: `unknown protocol '${protocol}'` };
  }
}

/** Max simultaneously active workers for a protocol (full_tilt is capped by maxParallelWorkers). */
export function maxParallel(protocol, maxWorkers = DEFAULT_MAX_PARALLEL_WORKERS) {
  if (protocol === "full_tilt") return maxWorkers;
  if (protocol === "normal") return 1;
  return 0;
}

function sameQuota(state, p, group) {
  return Object.values(state.providers || {}).filter((x) => x.quotaGroup && x.quotaGroup === group && x.id !== p.id);
}

/** Exhausted for a given role? (98 % hard cap; Claude worker 5h reserve; shared Claude 5h window.) */
export function isExhausted(p, role, state = {}) {
  if (!p) return true;
  if (p.tier === "local") return false;
  if (p.weeklyPct != null && p.weeklyPct >= HARD_CAP) return true;
  const workerRole = role === "worker";
  if (p.fiveHPct != null) {
    // v2.8.0: a Fable bee is a worker like any other, so it stops at the same reserve (the Queen herself runs as "head")
    const cap = p.quotaGroup === "claude" && workerRole ? CLAUDE_WORKER_5H_CAP : HARD_CAP;
    if (p.fiveHPct >= cap) return true;
  }
  if (p.quotaGroup === "claude") {
    for (const o of sameQuota(state, p, "claude")) {
      if (o.fiveHPct != null && o.fiveHPct >= (workerRole ? CLAUDE_WORKER_5H_CAP : HARD_CAP)) return true;
    }
  }
  return false;
}

/**
 * 0 = BURN or NORMAL with headroom, 2 = SAVE, 3 = exhausted. The weekly pace line (weeklyDelta) never demotes a seat:
 * every usable BURN / NORMAL seat shares group 0 so the user's Model Controls drag order alone decides (WRK-13).
 */
export function groupOf(p, role, state) {
  if (isExhausted(p, role, state)) return 3;
  return (p.prio || "normal") === "save" ? 2 : 0;
}

function rankIn(order, id) {
  const i = (order || []).indexOf(id);
  return i >= 0 ? i : 999;
}

/** Consumer-login claude.exe seat (not bypassed by API-key mode)? */
export function isConsumerClaude(p, state = {}) {
  return p?.runner === "claude" && !state.safety?.apiKeyModeActive;
}

const SAFE_POOL_RUNNERS = new Set(["agy", "qwen", "local"]);

/** Safe pool for automated loops: agy seats (gclaude / gemini), Qwen Code, or any local model server. Informational only. */
export function isSafePool(p) {
  return Boolean(p) && (SAFE_POOL_RUNNERS.has(p.runner) || p.tier === "local");
}

/**
 * Ordered candidate list for a role: group first, then (optionally) safety bias, then the user's drag order.
 *  - Consumer claude.exe at its concurrency cap sorts after every free non-SAVE seat (it would only queue), so
 *    parallel workers spill to the next seat in drag order instead of stalling.
 *  - opts.loop + safety.preferSafePoolsForLoops (and no API-key mode): within the same group, ONLY consumer
 *    claude.exe is demoted behind the other eligible seats. Every other seat keeps the user's exact drag order
 *    (no seat - e.g. a small local / qwen model - is ever promoted ahead of codex / gclaude / copilot).
 */
export function rankCandidates(state, candidates, role, { loop = false, isLoop = false } = {}) {
  loop = loop || isLoop;
  const s = state.safety || {};
  const max = Number.isFinite(s.claudeMaxConcurrent) ? s.claudeMaxConcurrent : Infinity;
  const claudeFull = (state.claudeActive || 0) >= max;
  const preferSafe = loop && s.preferSafePoolsForLoops === true && !s.apiKeyModeActive; // v1.3.32: opt-in only; default strictly follows Model Controls order
  return candidates
    .map((p) => {
      let group = groupOf(p, role, state);
      if (group < 2 && claudeFull && isConsumerClaude(p, state) && role === "worker") group = 1.5;
      const bias = preferSafe && isConsumerClaude(p, state) ? 1 : 0;
      return { p, group, bias, rank: rankIn(state.order, p.id) };
    })
    .sort((a, b) => a.group - b.group || a.bias - b.bias || a.rank - b.rank);
}

// v1.2.21: a BYOK harness still waiting for an API key (needsApiKey) is never eligible, even as a manual target.
// v1.2.22: likewise a login CLI still waiting on sign-in (needsSignIn).
function eligible(p) {
  return p && p.available !== false && p.enabled !== false && p.needsApiKey !== true && p.needsSignIn !== true;
}

/** v2.8.0: why an automatic pick may not use this seat for a worker right now (null = it may). One short phrase. */
export function workerSeatBlock(p, state) {
  if (!p) return "not configured";
  if (!eligible(p)) return "unavailable";
  if (p.prio === "save") return "on SAVE";
  return isExhausted(p, "worker", state) ? "at its cap" : null;
}

/**
 * v2.8.0: the department's preferred seats, in the specialty's order, among the seats that can do this task. Same SAVE, cap
 * and concurrency rules as every other pick (pickFrom); null = none is free, the caller falls back to the user's order.
 */
function pickSpecialtySeat(state, capable, specialty, taskType, opts) {
  const seats = state.specialtyRouting === false || !isSpecialty(specialty) ? [] : specialtySeats(specialty, state.order);
  if (!seats.length) return null;
  const able = capable.filter((p) => seats.includes(p.id));
  const r = pickFrom({ ...state, order: seats }, able, "worker", specialty, opts);
  if (!r) return null;
  const passed = seats.slice(0, seats.indexOf(r.providerId)).filter((id) => able.some((p) => p.id === id)).map((id) => [id, workerSeatBlock(state.providers[id], state)]).filter(([, why]) => why && !["not configured", "unavailable"].includes(why));
  return { ...r, specialty, reason: `${SPECIALTIES[specialty].label} specialty -> ${r.providerId}${passed.length ? ` (${passed.map(([id, why]) => `${id} ${why}`).join(", ")})` : ""} for ${taskType}` };
}

function pickFrom(state, list, role, why, opts = {}) {
  const ranked = rankCandidates(state, list.filter(eligible), role, opts);
  for (const r of ranked) {
    if (r.group >= 2) continue; // SAVE or exhausted
    return { ok: true, providerId: r.p.id, provider: r.p, reason: `${why}: #${r.rank + 1} ${r.p.id} (${(r.p.prio || "normal").toUpperCase()}${r.group === 1.5 ? ", claude.exe at concurrency cap - will queue" : ""}${opts.loop && r.bias === 1 ? ", loop: consumer claude.exe ranked last" : ""})` };
  }
  return null;
}

/**
 * Pick a provider for a task.
 * state: { protocol, order: [ids], activeCount, providers: { id: { id, tier, capabilities, prio, available, enabled,
 *          weeklyPct, fiveHPct, weeklyDelta, quotaGroup, queenOnly } } }
 * opts.manual: provider id from a slash shortcut (overrides SAVE for this one task).
 * Every automatic pick (code, cheap read / research / summarize / boilerplate, specialized) takes the FIRST capable
 * eligible seat in the user's Model Controls drag order — no local / budget tier cascade, no pace-line demotion.
 * opts.loop / opts.isLoop: a genuine automated multi-step / rework loop; with safety.preferSafePoolsForLoops (and no
 *   API-key mode) consumer claude.exe is ranked after the other eligible seats of its pace group. Nothing else moves.
 * opts.specialty (v2.8.0): a Studio department's specialty. Its preferred capable seats are tried first, then the drag order.
 */
export function pickForTask(taskType, state, { manual = null, exclude = [], loop = false, isLoop = false, queenSlot = null, specialty = null } = {}) {
  loop = loop || isLoop;
  const providers = state.providers || {};
  const skip = new Set(exclude);
  const all = Object.values(providers).filter((p) => !skip.has(p.id));
  const isQueenTask = QUEEN_TASKS.has(taskType);

  // END NOW: no worker may start. The Queen may still answer read-only (she never edits and never dispatches).
  if (state.protocol === "end_now" && !isQueenTask) return { ok: false, providerId: null, reason: "protocol end_now: no new work", blocked: "protocol" };
  const maxWorkers = workerCap(state.safety);

  if (manual) {
    let p = providers[manual];
    if (manual === "local") p = rankCandidates(state, all.filter((x) => x.tier === "local" && eligible(x)), "worker")[0]?.p;
    if (!p) return { ok: false, providerId: null, reason: `manual target '${manual}' not configured`, blocked: "missing" };
    if (!eligible(p)) return { ok: false, providerId: null, reason: `manual target '${p.id}' not installed/reachable`, blocked: "unavailable" };
    if (!isQueenTask) {
      const gate = protocolAllowsStart(state.protocol, state.activeCount || 0, { manual: true, maxWorkers });
      if (!gate.ok) return { ok: false, providerId: null, reason: gate.reason, blocked: "protocol" };
    }
    const warn = isExhausted(p, isQueenTask ? "head" : "worker", state) ? "target is at/over its cap" : null;
    return { ok: true, providerId: p.id, provider: p, manual: true, warning: warn, reason: `manual override -> ${p.id}${(p.prio === "save") ? " (SAVE overridden for this task)" : ""}` };
  }

  if (isQueenTask) {
    // v2.5.4 (WRK-19): explicit Deep Queen slot (Settings › Routing) takes priority for `taskType === "queen"`.
    if (taskType === "queen" && queenSlot && typeof queenSlot === "object" && typeof queenSlot.providerId === "string") {
      return pickQueen(state, queenSlot, { exclude });
    }
    const fable = providers.fable;
    if (!skip.has("fable") && eligible(fable) && fable.prio !== "save" && !isExhausted(fable, "head", state)) {
      return { ok: true, providerId: "fable", provider: fable, reason: "queen: fable (read-only, high)" };
    }
    if (taskType === "queen") {
      const fb = pickNativeFirstQueenFallback(state, all, [...exclude, "fable"]);
      return fb || { ok: false, providerId: null, reason: "no eligible queen/reviewer (all SAVE, capped or missing)", blocked: "exhausted" };
    }
    const reviewers = all.filter((p) => p.id !== "fable" && (p.capabilities || []).includes("review"));
    const r = pickFrom(state, reviewers, "head", "queen fallback");
    return r || { ok: false, providerId: null, reason: "no eligible queen/reviewer (all SAVE, capped or missing)", blocked: "exhausted" };
  }

  const gate = protocolAllowsStart(state.protocol, state.activeCount || 0, { maxWorkers });
  if (!gate.ok) return { ok: false, providerId: null, reason: gate.reason, blocked: "protocol" };

  // A queenOnly seat (Fable) is never picked for a bee here, not even by a specialty: only a task that names it gets it
  // (Queen or Lead dispatch with `provider: "fable"`, `/f`).
  const workers = all.filter((p) => !p.queenOnly);
  const special = (capable) => pickSpecialtySeat(state, capable, specialty, taskType || "code", { loop });
  const o = { loop };
  if (Object.hasOwn(SPECIALIZED_TASKS, taskType)) {
    const allowedIds = SPECIALIZED_TASKS[taskType];
    const capable = workers.filter((p) => (p.capabilities || []).includes(taskType) || allowedIds.includes(p.id));
    const r = special(capable) || pickFrom(state, capable, "worker", `${taskType} -> capability match`, o);
    // v2.8.4 (WRK-25): with the generator on this PC ready, any seat that may write and has a shell (Aider has none) can make the picture
    // through its helper CLI, in the user's own model order. SAVE, caps and `exclude` apply as always.
    const resting = taskType === "image_gen" && state.nanoBananaCoolingDown === true;
    if (taskType === "image_gen" && state.localImageReady === true && (!r || resting)) {
      const writers = workers.filter((p) => p.tier !== "local" && p.runner !== "local" && p.readOnly !== true && p.id !== "aider" && (p.capabilities || []).includes("code"));
      const why = `image_gen -> local GPU image generator (${resting ? "Nano Banana is cooling down" : "no image seat is free"})`;
      // another seat first; when all of them are on SAVE or capped, the image seat itself uses the helper CLI
      const own = (resting && pickFrom(state, writers.filter((p) => !allowedIds.includes(p.id)), "worker", why, o)) || pickFrom(state, writers, "worker", why, o);
      if (own) return own;
    }
    return r || { ok: false, providerId: null, reason: `no eligible ${taskType} provider (capable seats are SAVE, capped or missing — refusing to fall back to a plain coding seat)`, blocked: "capability" };
  }
  if (CHEAP_TASKS.has(taskType)) {
    const capable = workers.filter((p) => (p.capabilities || []).includes(taskType));
    const r = special(capable) || pickFrom(state, capable, "worker", `${taskType} -> drag order`, o);
    return r || { ok: false, providerId: null, reason: `no eligible provider for ${taskType}`, blocked: "exhausted" };
  }

  const kind = CODE_TASKS.has(taskType) ? taskType : "code";
  const coders = workers.filter((p) => (p.capabilities || []).includes(kind) || (p.capabilities || []).includes("code"));
  const r = special(coders) || pickFrom(state, coders, "worker", `${kind} -> drag order`, o);
  return r || { ok: false, providerId: null, reason: `no eligible worker for ${kind} (all SAVE, capped or missing)`, blocked: "exhausted" };
}

/**
 * Milliseconds until the next quota reset worth waking for (+ buffer). null if none known.
 * Skips SAVE, disabled, unavailable/uninstalled, and local providers. By default only considers
 * providers currently exhausted for their role, using the reset time of the capped window(s).
 */
export function nextResetDelayMs(state, { nowMs = Date.now(), bufferMs = 120_000, onlyExhausted = true } = {}) {
  let best = null;
  for (const p of Object.values(state.providers || {})) {
    if (!eligible(p)) continue;
    if ((p.prio || "normal") === "save") continue;
    if (p.tier === "local") continue;
    const role = p.queenOnly ? "head" : "worker";
    if (onlyExhausted && !isExhausted(p, role, state)) continue;
    let times;
    if (onlyExhausted) {
      const weeklyCapped = p.weeklyPct != null && p.weeklyPct >= HARD_CAP;
      const fiveHCap = p.quotaGroup === "claude" && role === "worker" && !p.queenOnly ? CLAUDE_WORKER_5H_CAP : HARD_CAP;
      const fiveHCapped = (p.fiveHPct != null && p.fiveHPct >= fiveHCap)
        || (p.quotaGroup === "claude" && sameQuota(state, p, "claude").some((o) => o.fiveHPct != null && o.fiveHPct >= fiveHCap));
      if (weeklyCapped && !fiveHCapped) times = [p.weeklyResetsAt];
      else if (fiveHCapped && !weeklyCapped) times = [p.fiveHResetsAt];
      else if (weeklyCapped && fiveHCapped) {
        // Both windows capped: provider only unblocks once the later of the two resets (if both known).
        const valid = [p.fiveHResetsAt, p.weeklyResetsAt].filter((t) => t && t > nowMs);
        times = valid.length ? [Math.max(...valid)] : [];
      } else times = [p.fiveHResetsAt, p.weeklyResetsAt];
    } else {
      times = [p.fiveHResetsAt, p.weeklyResetsAt];
    }
    for (const t of times) {
      if (t && t > nowMs && (best == null || t < best)) best = t;
    }
  }
  return best == null ? null : best - nowMs + bufferMs;
}

/** Build router state from discovery providers + telemetry + user settings. */
export function buildRouterState({ providers = {}, telemetry = {}, priorities = {}, enabled = {}, order = [], protocol = "normal", activeCount = 0, safety = null, claudeActive = 0 } = {}) {
  const out = {};
  for (const [id, p] of Object.entries(providers)) {
    const t = telemetry[id] || {};
    out[id] = {
      ...p,
      prio: PRIOS.includes(priorities[id]) ? priorities[id] : (p.defaultPrio || "normal"),
      enabled: enabled[id] !== false,
      weeklyPct: t.weeklyPct ?? null,
      fiveHPct: t.fiveHPct ?? null,
      weeklyDelta: t.weeklyDelta ?? null,
      weeklyResetsAt: t.weeklyResetsAt ?? null,
      fiveHResetsAt: t.fiveHResetsAt ?? null,
    };
  }
  const fullOrder = [...order.filter((id) => out[id]), ...Object.keys(out).filter((id) => !order.includes(id))];
  return { protocol, activeCount, order: fullOrder, providers: out, safety: safety || null, claudeActive };
}

/**
 * v2.4 Wave C2: which pooled account (if any) a run on `providerId` uses. Seat routing above is untouched — this only
 * picks the sign-in folder for the already-chosen seat.
 *  - 0 or 1 pooled accounts for that CLI -> null (the CLI's own default login, exactly as before).
 *  - 2+ accounts: the provider's explicit opt-in policy (autoRotate + tosAcknowledged) -> pickAccount() (most headroom,
 *    rate-limited accounts in cooldown skipped); otherwise the user's primary (active) account only.
 *  - stickyAccountId (a resumed CLI session) keeps the account the session was created under while it still exists.
 * Returns { account, env, reason } where env is ONLY the provider's config-dir variable (merged by runners.startRun()
 * under stripAccessToken(), BG-02).
 */
export function selectRunAccount(providerId, pool, { stickyAccountId = null, now = Date.now() } = {}) {
  const key = accountProviderFor(providerId);
  if (!key || !pool || typeof pool.list !== "function") return null;
  let accounts;
  try { accounts = pool.list({ provider: key }); } catch { return null; }
  if (!Array.isArray(accounts) || accounts.length < 2) return null;
  let account = null; let reason = "";
  const sticky = stickyAccountId ? accounts.find((a) => a.id === stickyAccountId) : null;
  if (sticky) { account = sticky; reason = "resumed session keeps its account"; }
  else {
    let policy = { autoRotate: false };
    try { policy = pool.getPolicy?.(key) || policy; } catch { /* unknown -> manual */ }
    if (policy.autoRotate === true && policy.tosAcknowledged === true) {
      account = pickAccount(accounts, { usage: typeof pool.usage === "function" ? pool.usage() : {}, now });
      reason = "most headroom (opt-in)";
    } else {
      account = accounts.find((a) => a.active) || null;
      reason = "primary account";
    }
  }
  if (!account) return null;
  let env;
  try { env = pool.envForAccount(key, account); } catch { return null; }
  return { account, env, reason, provider: key };
}
