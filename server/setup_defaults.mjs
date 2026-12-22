// v1.3.18 First-Time Launch / Quick Setup: a data-driven AI Model Rankings Chart + the "Smart Default" built from the
// CLIs and local servers that are REALLY detected on this PC. Pure (no I/O) except applySetupPlan(store, plan).
//
// Never a hardcoded personal preset: the Queen Bee, worker priority and Scout are picked from the chart, limited to the
// installed seats. Seats that are not installed are parked on SAVE, so Hivemind never routes to a missing tool.
// The chart is checked against PROVIDER_CATALOG (router.mjs only lets "review" seats stand in for the Queen) and
// capabilities.mjs (media seats), so a new seat that the router cannot use for a role can never be ranked for it.
import { PROVIDER_CATALOG, DEFAULT_ORDER, TIERS } from "./discovery.mjs";
import { CAPABILITIES, CAPABILITY_ORDER, SEAT_NAMES } from "./capabilities.mjs";
import { DEFAULT_QUEEN_MODEL, DEFAULT_SCOUT_MODEL, DEFAULT_COORDINATOR_MODEL, PROTOCOLS } from "./router.mjs";

/** Rank rows: [providerId, score 0-100, short reason]. Higher score = better for that role. */
const rows = (list) => Object.freeze(list.map(([id, score, why]) => Object.freeze({ id, score, tier: PROVIDER_CATALOG[id]?.tier || "local", why })));

/**
 * The AI Model Rankings Chart. queen: plans and reviews (read-only); worker: coding priority; scout: big reads and
 * audits. Queen and worker rows go flagship -> mid -> budget -> local; scout rows rank cheap long-context reads first
 * (a Scout exists to spare the Queen's flagship quota, so a free budget reader may beat a flagship one).
 */
export const MODEL_RANKINGS = Object.freeze({
  queen: rows([
    ["claude", 100, "Opus 5.6 High: #1 overall intelligence & software architecture"],
    ["fable", 96, "Fable 5.2 High: dedicated read-only Queen Bee & deep cross-checker"],
    ["codex", 92, "GPT-6.3 Astra: strong planner and reviewer"],
    ["gclaude", 88, "Opus 5.6 through Antigravity (tool-less last resort)"],
    ["gemini", 85, "Gemini Neon 4 through Antigravity (tool-less last resort)"],
  ]),
  worker: rows([
    ["claude", 95, "Opus 5.6: best all-round coder"],
    ["codex", 94, "GPT-6.3 Astra: fast, precise coder"],
    ["gclaude", 92, "Opus 5.6 on the Antigravity quota"],
    ["gemini", 86, "Gemini Neon 4: huge context"],
    ["copilot", 78, "GitHub Copilot CLI"],
    ["opencode", 72, "OpenCode (API key)"],
    ["aider", 70, "Aider (API key)"],
    ["qwen", 68, "Qwen Code: free budget coder"],
    ["ollama", 50, "Ollama: free, offline"],
    ["lmstudio", 48, "LM Studio: free, offline"],
  ]),
  scout: rows([
    ["claude", 92, "Sonnet 5.5: cheap, fast long reads"],
    ["gemini", 90, "Gemini Neon 4: very long context"],
    ["qwen", 82, "Qwen Code: free budget reads"],
    ["codex", 80, "Codex: solid reads on its own quota"],
    ["gclaude", 78, "Opus 5.6 on the Antigravity quota"],
    ["ollama", 60, "Ollama: free, offline"],
    ["lmstudio", 58, "LM Studio: free, offline"],
  ]),
});

/** Specialized media / tool roles: the capability registry order IS the ranking (first installed seat wins). */
export const MEDIA_ROLES = Object.freeze(["image_gen", "video_audio", "youtube", "pdf_vision", "web_research"]);

/** Queen-capable = the dedicated Queen seat or a seat the router accepts as a Queen fallback ("review"). */
export const isQueenCapable = (id) => {
  const c = PROVIDER_CATALOG[id]; const caps = c?.capabilities || [];
  return Boolean(c) && (caps.includes("queen") || caps.includes("review"));
};

const INSTALL_GUIDANCE = "No AI tools were found on this PC. Install at least one: Claude Code (claude), Codex CLI (codex), Google Antigravity (agy) for Gemini, GitHub Copilot CLI, or a free local model server (Ollama / LM Studio). Then click Re-scan.";

/**
 * Status of every catalog seat from a providers list (the /api/providers array, the discovery map, or bare ids).
 * detected = usable now; signin = installed but waits for a sign-in or API key; missing = not on this PC.
 */
export function providerStatuses(providers) {
  const list = Array.isArray(providers) ? providers : providers && typeof providers === "object" ? Object.values(providers) : [];
  const byId = new Map();
  for (const p of list) {
    if (typeof p === "string") { byId.set(p, { id: p, available: true, installed: true }); continue; }
    if (p && typeof p.id === "string") byId.set(p.id, p);
  }
  // Seats sharing one CLI binary (claude -> fable + claude, agy -> gclaude + gemini) are present together.
  const cliUp = new Set(); const cliInstalled = new Set();
  for (const [id, p] of byId) {
    const cli = PROVIDER_CATALOG[id]?.cli; if (!cli) continue;
    if (p.available === true) cliUp.add(cli);
    if (p.available === true || p.installed === true) cliInstalled.add(cli);
  }
  const out = {};
  for (const id of Object.keys(PROVIDER_CATALOG)) {
    const cat = PROVIDER_CATALOG[id]; const p = byId.get(id);
    const shared = cat.cli && !cat.requiresApiKey;
    const up = p?.available === true || (shared && !p && cliUp.has(cat.cli));
    const inst = up || p?.installed === true || (shared && !p && cliInstalled.has(cat.cli));
    out[id] = up ? "detected" : inst ? "signin" : "missing";
  }
  return out;
}

const rankIds = (role, ok) => MODEL_RANKINGS[role].filter((r) => ok(r.id)).map((r) => r.id);

/**
 * The Smart Default for this PC, computed from the rankings chart and the detected seats only.
 * Returns { statuses, detected, installed, missing, queen, queenReason, workers, scout, coordinator, media, order,
 * priorities, empty, guidance, summary }. queen === null and empty === true when nothing is installed.
 */
export function recommendSetupFromProviders(providers) {
  const statuses = providerStatuses(providers);
  const ids = Object.keys(statuses);
  const detected = ids.filter((id) => statuses[id] === "detected");
  const installed = ids.filter((id) => statuses[id] !== "missing");
  const missing = ids.filter((id) => statuses[id] === "missing");
  const isUp = (id) => statuses[id] === "detected";
  const isIn = (id) => statuses[id] !== "missing";

  // Queen: best usable seat first; an installed seat that only waits on a sign-in is the next choice.
  const queen = rankIds("queen", (id) => isUp(id) && isQueenCapable(id))[0] || rankIds("queen", (id) => isIn(id) && isQueenCapable(id))[0] || null;
  const workers = rankIds("worker", (id) => isIn(id) && !PROVIDER_CATALOG[id].queenOnly);
  const scoutId = rankIds("scout", isUp)[0] || rankIds("scout", isIn)[0] || null;
  const media = {};
  for (const cap of MEDIA_ROLES) {
    const seats = (CAPABILITIES[cap]?.seats || []).map(([id]) => id).filter((id) => Object.hasOwn(PROVIDER_CATALOG, id));
    media[cap] = seats.find(isUp) || seats.find(isIn) || null;
  }
  const base = buildRouting({ queen, workers, statuses });
  const empty = installed.length === 0;
  const rec = {
    statuses, detected, installed, missing, queen, workers, media, empty,
    queenReason: queenReason(queen, statuses),
    queenSlot: queenModelSlot(queen),
    scout: scoutSlot(scoutId),
    coordinator: coordinatorSlot(queen, statuses),
    order: base.order, priorities: base.priorities,
    guidance: empty ? INSTALL_GUIDANCE : (missing.length ? `${missing.length} tool${missing.length === 1 ? "" : "s"} not installed - parked on SAVE so Hivemind never routes to them.` : ""),
  };
  rec.summary = smartSummary(rec);
  return rec;
}

function queenReason(queen, statuses) {
  if (!queen) return "No Queen-capable tool detected";
  if (queen === "claude") return "Claude Code detected - Opus 5.6 High leads the hive";
  if (queen === "fable") return "Claude Code detected - Fable 5.2 leads the hive";
  const claudeNote = statuses.claude === "missing" ? "Claude Code not installed - skipped automatically" : "Claude Code needs a sign-in first";
  return `${SEAT_NAMES[queen] || queen} is the top-ranked installed Queen (${claudeNote})`;
}

/** v2.5.4: Deep Queen taskModels.queen slot matching the detected/chosen Queen seat. */
function queenModelSlot(queen) {
  if (!queen) return null;
  if (queen === "claude") return { ...DEFAULT_QUEEN_MODEL };
  if (queen === "fable") return { providerId: "claude", model: "claude-fable-5-2", effort: "high" };
  return { providerId: queen, model: "", effort: PROVIDER_CATALOG[queen]?.tier === "local" ? null : "high" };
}

function scoutSlot(id) {
  if (!id) return null;
  if (id === DEFAULT_SCOUT_MODEL.providerId) return { ...DEFAULT_SCOUT_MODEL };
  return { providerId: id, model: "", effort: PROVIDER_CATALOG[id].tier === "local" ? null : "medium" };
}

/** Fast Coordinator: keeps the stock Sonnet slot when Claude Code is installed, else runs on the Queen's own seat. */
function coordinatorSlot(queen, statuses) {
  if (statuses[DEFAULT_COORDINATOR_MODEL.providerId] !== "missing") return { ...DEFAULT_COORDINATOR_MODEL };
  if (!queen) return null;
  return { providerId: queen, model: "", effort: PROVIDER_CATALOG[queen].tier === "local" ? null : "medium" };
}

/**
 * Routing order + priorities for a Queen and a worker list. Installed seats follow `workers` (Queen first when she is
 * not Fable, so the router's Queen fallback picks her), then the remaining installed seats, then missing seats.
 * Missing seats -> SAVE. A non-Fable Queen parks Fable on SAVE (the router then falls back to the ordered Queen).
 */
export function buildRouting({ queen = null, workers = [], statuses = {}, existingPriorities = null } = {}) {
  const isIn = (id) => statuses[id] && statuses[id] !== "missing";
  const lead = queen && queen !== "fable" && queen !== "claude" ? [queen] : [];
  const seen = new Set();
  const push = (arr, id) => { if (Object.hasOwn(PROVIDER_CATALOG, id) && !seen.has(id)) { seen.add(id); arr.push(id); } };
  const order = [];
  for (const id of [...lead, ...workers]) if (isIn(id)) push(order, id);
  for (const id of DEFAULT_ORDER) if (isIn(id) && id !== "fable") push(order, id);
  for (const id of DEFAULT_ORDER) if (id !== "fable") push(order, id);
  push(order, "fable");
  for (const id of Object.keys(PROVIDER_CATALOG)) push(order, id);
  const priorities = {};
  const prev = existingPriorities && typeof existingPriorities === "object" ? existingPriorities : null;
  for (const id of Object.keys(PROVIDER_CATALOG)) {
    if (!isIn(id)) { priorities[id] = "save"; continue; }
    // v2.2.1: re-running onboarding never silently un-mutes a seat the user deliberately parked on SAVE.
    if (prev && prev[id] === "save" && id !== queen) { priorities[id] = "save"; continue; }
    const def = PROVIDER_CATALOG[id].defaultPrio || "normal";
    priorities[id] = def === "save" ? "normal" : def; // an installed seat is never left switched off
  }
  if (queen && queen !== "fable" && queen !== "claude") { priorities.fable = "save"; if (priorities[queen] === "save") priorities[queen] = "normal"; }
  if (queen === "fable") priorities.fable = "burn";
  return { order, priorities };
}

/** Short lines for the "Use Smart Default" card. */
export function smartSummary(rec) {
  if (rec.empty) return ["No AI tools detected yet", "Install a CLI or local model server, then Re-scan"];
  const name = (id) => SEAT_NAMES[id] || id;
  const lines = [`Queen Bee: ${rec.queen ? name(rec.queen) : "none"}`];
  if (rec.workers.length) lines.push(`Workers: ${rec.workers.slice(0, 3).map(name).join(" › ")}${rec.workers.length > 3 ? ` +${rec.workers.length - 3}` : ""}`);
  if (rec.scout) lines.push(`Scout: ${name(rec.scout.providerId)}`);
  if (rec.media.image_gen) lines.push(`Images: ${name(rec.media.image_gen)}`);
  if (rec.missing.length) lines.push(`${rec.missing.length} missing tool${rec.missing.length === 1 ? "" : "s"} parked on SAVE`);
  return lines;
}

export const SETUP_MODES = Object.freeze(["smart", "custom", "skip"]);
export const SETUP_THEMES = Object.freeze(["dark", "light"]);

/**
 * Validate the wizard's request against the live recommendation and build the plan to save.
 * body: { mode, queen?, workers?, protocol?, theme? }. Throws a 400-style Error on bad input.
 * Returns { mode, routing: { order, priorities } | null, taskModels, protocol, palette, onboarding }.
 */
export function buildSetupPlan(rec, body = {}, { palette = "obsidian", existingPriorities = null, now = Date.now() } = {}) {
  const mode = SETUP_MODES.includes(body.mode) ? body.mode : null;
  if (!mode) throw Object.assign(new Error(`mode must be one of ${SETUP_MODES.join(", ")}`), { status: 400 });
  const onboarding = { completed: true, completedAt: now, mode };
  if (mode === "skip") return { mode, routing: null, taskModels: null, protocol: null, palette: null, onboarding };
  let protocol = null; let nextPalette = null;
  if (body.protocol != null) {
    if (!["normal", "full_tilt"].includes(body.protocol) || !PROTOCOLS.includes(body.protocol)) throw Object.assign(new Error("protocol must be normal or full_tilt"), { status: 400 });
    protocol = body.protocol;
  }
  if (body.theme != null) {
    if (!SETUP_THEMES.includes(body.theme)) throw Object.assign(new Error("theme must be dark or light"), { status: 400 });
    nextPalette = body.theme === "light" ? "light" : (palette === "light" ? "obsidian" : palette);
  }
  let permissionMode = null;
  if (body.permissionMode != null) {
    if (!["readonly", "review", "turbo"].includes(body.permissionMode)) throw Object.assign(new Error("permissionMode must be readonly, review or turbo"), { status: 400 });
    permissionMode = body.permissionMode;
  }
  // Nothing installed: save the preferences, never rewrite routing to point at tools that do not exist.
  if (rec.empty) return { mode, routing: null, taskModels: null, protocol, palette: nextPalette, permissionMode, onboarding };
  let queen = rec.queen; let workers = rec.workers;
  if (mode === "custom") {
    if (body.queen != null) {
      if (typeof body.queen !== "string" || !isQueenCapable(body.queen) || rec.statuses[body.queen] === "missing") throw Object.assign(new Error("queen must be an installed Queen-capable tool"), { status: 400 });
      queen = body.queen;
    }
    if (body.workers != null) {
      if (!Array.isArray(body.workers) || body.workers.length > 32 || !body.workers.every((x) => typeof x === "string")) throw Object.assign(new Error("workers must be a list of provider ids"), { status: 400 });
      const known = body.workers.filter((id) => Object.hasOwn(PROVIDER_CATALOG, id) && rec.statuses[id] !== "missing" && !PROVIDER_CATALOG[id].queenOnly);
      workers = [...new Set([...known, ...rec.workers])];
    }
  }
  const routing = buildRouting({ queen, workers, statuses: rec.statuses, existingPriorities });
  const taskModels = {};
  const qSlot = queenModelSlot(queen);
  if (qSlot) taskModels.queen = qSlot;
  if (rec.scout) taskModels.scout = rec.scout;
  const coord = coordinatorSlot(queen, rec.statuses);
  if (coord) taskModels.coordinator = coord;
  return { mode, queen, routing, taskModels: Object.keys(taskModels).length ? taskModels : null, protocol, palette: nextPalette, permissionMode, onboarding };
}

/** Save a plan through the store's own validated setters. Returns the store's fresh settings / order / priorities. */
export function applySetupPlan(store, plan) {
  if (plan.routing) store.applyRouting(plan.routing);
  const patch = { onboarding: plan.onboarding };
  if (plan.palette) patch.palette = plan.palette;
  if (plan.taskModels) patch.taskModels = plan.taskModels;
  const settings = store.updateSettings(patch);
  if (plan.permissionMode && typeof store.setSafety === "function") store.setSafety({ defaultPermissionMode: plan.permissionMode });
  if (plan.protocol) store.setProtocol(plan.protocol, "First-Time Setup");
  return { ok: true, mode: plan.mode, queen: plan.queen || null, settings, order: store.state.order, priorities: store.state.priorities, protocol: store.state.protocol };
}

// ------------------------------------------------ first-run detection (upgrade-safe)

/** settings.onboarding shape: { completed, completedAt, mode }. */
export function normalizeOnboarding(v, { strict = false } = {}) {
  if (v == null || typeof v !== "object" || Array.isArray(v)) {
    if (strict) throw new Error("onboarding must be { completed, completedAt?, mode? }");
    return null;
  }
  if (strict && typeof v.completed !== "boolean") throw new Error("onboarding.completed must be true or false");
  const out = { completed: v.completed === true };
  if (Number.isFinite(v.completedAt) && v.completedAt > 0) out.completedAt = v.completedAt;
  if ([...SETUP_MODES, "upgrade"].includes(v.mode)) out.mode = v.mode;
  return out;
}

/**
 * Does a loaded state.json belong to someone who already used Hivemind? Any thread, project or saved setting counts.
 * null / {} (no file, or an empty one) = a fresh install.
 */
export function hasPriorUserData(saved) {
  if (!saved || typeof saved !== "object") return false;
  const nonEmpty = (k) => Array.isArray(saved[k]) && saved[k].length > 0;
  if (nonEmpty("threads") || nonEmpty("projects")) return true;
  const s = saved.settings;
  return Boolean(s && typeof s === "object" && !Array.isArray(s) && Object.keys(s).length > 0);
}

/**
 * The onboarding flag for a freshly loaded state. A stored flag always wins. Without one: a fresh install gets
 * { completed: false } (the wizard opens); an upgrade with prior data is treated as done (never ambushed).
 */
export function migrateOnboarding(saved) {
  const stored = normalizeOnboarding(saved?.settings?.onboarding);
  if (stored) return stored;
  return hasPriorUserData(saved) ? { completed: true, mode: "upgrade" } : { completed: false };
}

/** What GET /api/onboarding returns. */
export function onboardingPayload(providers, settings = {}) {
  const rec = recommendSetupFromProviders(providers);
  const tiers = Object.fromEntries(Object.keys(PROVIDER_CATALOG).map((id) => [id, PROVIDER_CATALOG[id].tier]));
  return {
    onboarding: normalizeOnboarding(settings.onboarding) || { completed: false },
    recommendation: rec,
    rankings: MODEL_RANKINGS,
    names: { ...SEAT_NAMES },
    tiers, tierOrder: [...TIERS],
    queenCapable: Object.keys(PROVIDER_CATALOG).filter(isQueenCapable),
    capabilityOrder: [...CAPABILITY_ORDER],
    theme: settings.palette === "light" ? "light" : "dark",
  };
}
