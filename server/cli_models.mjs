// v2.5.0 (MOD-01 / MOD-03): live CLI model discovery + the ONE family-preserving seat model resolver.
//   - `agy models` is spawned ONLY here (execHiddenAsync, bounded, child-only AGY_CLI_DISABLE_AUTO_UPDATE=true), never per
//     chat turn, and skipped while an update / install holds the agy CLI (server/cli_lock.mjs).
//   - Codex CLI's own models_cache.json is read (read-only) under the resolved CODEX_HOME.
//   - resolveSeatModel() is the sole resolver of a seat's default model: thread pick > user pin > highest eligible
//     NUMERIC revision tuple inside the seat's own family (never cross-family, never a downgrade) > last accepted >
//     safe built-in. It never writes anything (pins live in settings and are only changed by the user).
import os from "node:os";
import path from "node:path";
import { execHiddenAsync } from "./subprocess.mjs";
import { isValidModelId, MODEL_EFFORTS } from "./discovery.mjs";
import { agyModelId as runnerAgyModelId } from "./runners.mjs";
import { compareSemver } from "./cli_watcher.mjs";
import { seatToCli } from "./cli_lock.mjs";

export { compareSemver };

export const AGY_MODELS_TIMEOUT_MS = 8_000;
export const AGY_MODELS_MAX_BUFFER = 2 * 1024 * 1024;
/** `agy models` evidence older than this no longer counts as "fresh" for auto-promotion (a pin is never touched). */
export const AGY_EVIDENCE_FRESH_MS = 72 * 3600_000;
export const AGY_MODELS_MAX_ROWS = 200;
const EFFORT_SUFFIX_RE = /-(low|medium|high|xhigh)$/;
const LABEL_EFFORT_RE = /\s*[([]?\s*(?:low|medium|high|xhigh|extra[ -]high)\s*[)\]]?\s*$/i;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/g;
const LABEL_MAX = 60;
const MAX_REVISION_PARTS = 4;
const MAX_REVISION_PART = 999_999;

/**
 * Built-in metadata the offline baseline needs before any models.json was fetched (models.json may override it field by
 * field). `minCliVersion` gates auto-promotion on the claude CLI version reported by discovery.
 */
export const BUILTIN_MODEL_META = Object.freeze({
  claude: Object.freeze({ "claude-opus-5-6": Object.freeze({ minCliVersion: "2.1.340" }) }),
});

/** agy model id + effort -> the exact id agy.exe accepts (one canonical implementation in server/runners.mjs). */
export function agyModelId(id, effort) { return runnerAgyModelId(id, effort); }

const cleanLabel = (v, fallback) => {
  const s = typeof v === "string" ? v.replace(CONTROL_RE, " ").replace(/\s+/g, " ").trim() : "";
  return (s || fallback).slice(0, LABEL_MAX);
};

/** A revision tuple ([5, 6]) or null. Every part a non-negative integer, at most 4 parts. */
export function cleanRevision(v) {
  if (!Array.isArray(v) || !v.length || v.length > MAX_REVISION_PARTS) return null;
  for (const n of v) if (!Number.isInteger(n) || n < 0 || n > MAX_REVISION_PART) return null;
  return [...v];
}

/**
 * Derive { family, revision } from a model id: numeric tokens form the revision tuple, every other token the family.
 *   claude-opus-5-6 -> { family: "claude-opus", revision: [5, 6] }   gpt-6.3-astra -> { family: "gpt-astra", revision: [6, 3] }
 *   gemini-4-neon   -> { family: "gemini-neon", revision: [4] }       o4-mini -> { family: "o-mini", revision: [4] }
 * An effort suffix (-high) and 6+ digit date snapshots are ignored. No numeric part -> revision [] (never "newer").
 */
export function parseFamily(modelId) {
  if (typeof modelId !== "string" || !modelId || !isValidModelId(modelId)) return null;
  const id = modelId.toLowerCase().replace(/^[a-z0-9_-]+\//, "").replace(EFFORT_SUFFIX_RE, "");
  const words = []; const revision = [];
  for (const tok of id.split(/[-_]/)) {
    if (!tok) continue;
    if (/^\d{6,}$/.test(tok)) continue; // dated snapshot (-20260901)
    let m;
    if ((m = /^(\d{1,6}(?:\.\d{1,6}){0,3})$/.exec(tok))) { if (revision.length < MAX_REVISION_PARTS) revision.push(...m[1].split(".").map(Number).slice(0, MAX_REVISION_PARTS - revision.length)); continue; }
    if ((m = /^([a-z]+)(\d{1,6}(?:\.\d{1,6}){0,3})$/.exec(tok))) { words.push(m[1]); if (revision.length < MAX_REVISION_PARTS) revision.push(...m[2].split(".").map(Number).slice(0, MAX_REVISION_PARTS - revision.length)); continue; }
    words.push(tok);
  }
  if (!words.length) return null;
  return { family: words.join("-"), revision };
}

/** Numeric tuple comparison: [5, 6] > [5, 5], [5, 10] > [5, 9], [5] == [5, 0]. Never lexical. -> -1 | 0 | 1 */
export function compareRevision(a, b) {
  const x = Array.isArray(a) ? a : []; const y = Array.isArray(b) ? b : [];
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) {
    const p = Number.isFinite(Number(x[i])) ? Number(x[i]) : 0;
    const q = Number.isFinite(Number(y[i])) ? Number(y[i]) : 0;
    if (p !== q) return p < q ? -1 : 1;
  }
  return 0;
}

/** { family, revision } of a catalog entry: explicit models.json metadata first, else parsed from the id. */
export function entryFamily(entry) {
  const parsed = parseFamily(entry?.id);
  const family = typeof entry?.family === "string" && /^[a-z0-9][a-z0-9.-]{0,47}$/.test(entry.family) ? entry.family : parsed?.family || null;
  const revision = cleanRevision(entry?.revision) || parsed?.revision || [];
  return { family, revision };
}

// ------------------------------------------------------------------ agy models

/**
 * Pure: `agy models` stdout -> rows [{ id, label }]. Strips a UTF-8 BOM, accepts `<id>\t<Label>` rows only (header /
 * banner lines without a tab or with an invalid id are skipped), capped at AGY_MODELS_MAX_ROWS.
 */
export function parseAgyModelsOutput(text) {
  const rows = [];
  const s = String(text ?? "").replace(/^\uFEFF/, "");
  for (const raw of s.split(/\r?\n/)) {
    const line = raw.replace(/^\uFEFF/, "");
    const tab = line.indexOf("\t");
    if (tab <= 0) continue;
    const id = line.slice(0, tab).trim();
    if (!isValidModelId(id) || !/^[a-z0-9]/i.test(id)) continue;
    rows.push({ id, label: cleanLabel(line.slice(tab + 1), id) });
    if (rows.length >= AGY_MODELS_MAX_ROWS) break;
  }
  return rows;
}

/**
 * Pure: fold `-low` / `-medium` / `-high` / `-xhigh` variants into one base model with its efforts (canonical order).
 * Special ids such as `gemini-pro-orchestrator` (no effort variants) are kept exactly as listed, never given a bogus
 * effort suffix. -> [{ id, label, efforts, defaultEffort }] in first-seen order.
 */
export function foldAgyRows(rows) {
  const out = new Map();
  for (const r of Array.isArray(rows) ? rows : []) {
    const id = typeof r?.id === "string" ? r.id : "";
    if (!isValidModelId(id)) continue;
    const m = /orchestrator/.test(id) ? null : EFFORT_SUFFIX_RE.exec(id);
    const base = m ? id.slice(0, -m[0].length) : id;
    const label = cleanLabel(String(r.label || "").replace(LABEL_EFFORT_RE, ""), base);
    let e = out.get(base);
    if (!e) { e = { id: base, label, efforts: new Set() }; out.set(base, e); }
    if (m) e.efforts.add(m[1]);
  }
  return [...out.values()].map((e) => {
    const efforts = MODEL_EFFORTS.filter((x) => e.efforts.has(x));
    return { id: e.id, label: e.label, efforts, defaultEffort: efforts.includes("medium") ? "medium" : (efforts[0] ?? null) };
  });
}

/** The resolved Codex models cache path (`$CODEX_HOME/models_cache.json`, default `~/.codex/models_cache.json`). */
export function codexModelsCachePath({ env = process.env, homeDir = os.homedir() } = {}) {
  const home = typeof env?.CODEX_HOME === "string" && env.CODEX_HOME.trim() ? env.CODEX_HOME.trim() : path.join(homeDir, ".codex");
  return path.join(home, "models_cache.json");
}

/**
 * Live model evidence for one CLI. Never throws.
 *   agy   -> runs `agy models` (hidden, 8 s, 2 MiB) unless an update / install holds agy.
 *   codex -> reads models_cache.json (read-only).
 * -> { ok, cli, source, checkedAt, models: [{ id, label, efforts, defaultEffort }], rawIds?, skipped?, error? }
 */
export async function listCliModels(cli, { exePath = null, execImpl = execHiddenAsync, cliLock = null, codexCachePath = null, env = process.env, homeDir = os.homedir(), now = Date.now, timeoutMs = AGY_MODELS_TIMEOUT_MS } = {}) {
  if (cli === "agy") {
    if (cliLock?.holder?.("agy")) return { ok: false, cli, source: "agy models", skipped: true, error: "agy is being updated", models: [] };
    if (typeof exePath !== "string" || !exePath || exePath.length > 1024) return { ok: false, cli, source: "agy models", error: "not installed", models: [] };
    let r;
    try {
      r = await execImpl(exePath, ["models"], {
        timeout: Math.min(Math.max(1000, Number(timeoutMs) || AGY_MODELS_TIMEOUT_MS), AGY_MODELS_TIMEOUT_MS),
        maxBuffer: AGY_MODELS_MAX_BUFFER,
        env: { ...env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
      });
    } catch (e) { r = { ok: false, error: String(e?.message || e) }; }
    const rows = parseAgyModelsOutput(r?.stdout);
    if (!r?.ok || !rows.length) return { ok: false, cli, source: "agy models", checkedAt: now(), error: r?.ok ? "agy models listed nothing" : String(r?.error || r?.stderr || "agy models failed").replace(CONTROL_RE, " ").slice(0, 160), models: [] };
    return { ok: true, cli, source: "agy models", checkedAt: now(), models: foldAgyRows(rows), rawIds: rows.map((x) => x.id) };
  }
  if (cli === "codex") {
    const file = codexCachePath || codexModelsCachePath({ env, homeDir });
    const { readCodexModelsCache } = await import("./model_updater.mjs");
    const c = readCodexModelsCache(file);
    if (!c.ok) return { ok: false, cli, source: "codex cache", error: c.error, models: [] };
    return { ok: true, cli, source: "codex cache", checkedAt: now(), models: c.models.map((m) => ({ id: m.id, label: m.label, efforts: [...m.efforts], defaultEffort: m.defaultEffort })) };
  }
  return { ok: false, cli, source: "none", error: "no live model listing for this CLI", models: [] };
}

// ------------------------------------------------------------------ resolver

const baseId = (b) => (typeof b === "string" ? b : (b && typeof b.model === "string" ? b.model : null));

function evidenceIds(ev) {
  const ids = new Set();
  if (!ev || ev.ok === false) return ids;
  for (const id of Array.isArray(ev.rawIds) ? ev.rawIds : []) if (typeof id === "string") ids.add(id);
  for (const m of Array.isArray(ev.models) ? ev.models : []) if (typeof m?.id === "string") ids.add(m.id);
  return ids;
}
/**
 * v2.5.0: the raw `agy models` ids an agy dispatch can name. `rawIds` (the exact listed rows) win; an older evidence
 * record without them expands each folded model by its listed efforts (`<id>-<effort>`), or its exact id when it has none.
 */
function agyRawIdSet(ev) {
  const ids = new Set();
  if (!ev || ev.ok === false) return ids;
  const raw = Array.isArray(ev.rawIds) ? ev.rawIds.filter((x) => typeof x === "string") : [];
  if (raw.length) { for (const id of raw) ids.add(id); return ids; }
  for (const m of Array.isArray(ev.models) ? ev.models : []) {
    if (typeof m?.id !== "string") continue;
    const efforts = Array.isArray(m.efforts) ? m.efforts.filter((e) => typeof e === "string") : [];
    if (efforts.length && !/orchestrator/.test(m.id)) for (const e of efforts) ids.add(`${m.id}-${e}`);
    else ids.add(m.id);
  }
  return ids;
}
/** v2.5.0: does this `agy models` evidence list the FINAL id an agy dispatch at `effort` would send? (exact raw id) */
export function agyListsModel(ev, id, effort = null) {
  if (typeof id !== "string" || !id) return false;
  return agyRawIdSet(ev).has(agyModelId(id, effort || "medium"));
}
export const agyFresh = (ev, t) => Boolean(ev && ev.ok !== false && Number(ev.checkedAt) > 0 && t - Number(ev.checkedAt) <= AGY_EVIDENCE_FRESH_MS);

/**
 * The one seat model resolver.
 * @param seat          provider seat id (claude, fable, gclaude, gemini, codex, …)
 * @param threadModel   a chat's own Direct pick (applies to that chat only; never touches modelPins)
 * @param modelPins     settings.modelPins (present = pinned, absent = Follow latest)
 * @param catalog       { [seat]: [{ id, label, family?, revision?, minCliVersion?, efforts?, defaultEffort? }] }
 * @param cliEvidence   { agy: { ok, checkedAt, models, rawIds }, codex: { ok, models } } (live listings)
 * @param cliVersions   { claude: "2.1.340", … } (installed CLI versions)
 * @param lastAccepted  { [seat]: modelId } last default this seat actually used
 * @param builtins      { [seat]: modelId } the safe built-in defaults (PROVIDER_CATALOG)
 * @param designated    { [seat]: modelId } a catalog / CLI designated default (remote `default`, Codex flagship) = the
 *                      baseline the family is taken from; absent -> the built-in
 * @param suppressed    session-only model ids a CLI rejected at runtime (never auto-retried); a bare `<modelId>` applies
 *                      to every seat, a `<seat>:<modelId>` entry (modelUpdates.suppress(seat, id)) only to that seat
 * @param effort        the effort an agy dispatch will request (default "medium", the plan-item default); the FINAL
 *                      `agyModelId(id, effort)` must be a raw `agy models` id (a `-low`-only listing never promotes a
 *                      `-medium` / `-high` dispatch)
 * -> { seat, id, label, source, family, revision, pinned, pinUnavailable?, upgradeAvailable?, unavailable? }
 */
export function resolveSeatModel({ seat, threadModel = null, modelPins = null, catalog = {}, cliEvidence = {}, cliVersions = {}, lastAccepted = {}, builtins = {}, designated = {}, suppressed = [], effort = null, now = Date.now() } = {}) {
  const supSet = new Set(Array.isArray(suppressed) ? suppressed : suppressed instanceof Set ? [...suppressed] : []);
  const sup = { has: (id) => supSet.has(id) || supSet.has(`${seat}:${id}`) };
  const cli = seatToCli(seat);
  const own = (o, k) => (o && typeof o === "object" && Object.hasOwn(o, k) ? o[k] : undefined);
  const pool = [...(Array.isArray(own(catalog, seat)) ? own(catalog, seat) : [])];
  if (seat === "fable") for (const e of Array.isArray(own(catalog, "claude")) ? own(catalog, "claude") : []) pool.push(e);
  const byId = new Map();
  for (const e of pool) if (e && typeof e.id === "string" && isValidModelId(e.id) && !byId.has(e.id)) byId.set(e.id, e);
  const fallback = baseId(own(builtins, seat));
  const desig = baseId(own(designated, seat));
  const baseline = typeof desig === "string" && (desig === "" || isValidModelId(desig)) ? desig : fallback;
  const agyEv = own(cliEvidence, "agy"); const codexEv = own(cliEvidence, "codex");
  const agyIds = agyFresh(agyEv, now) ? agyRawIdSet(agyEv) : null;
  const codexIds = codexEv && codexEv.ok !== false ? evidenceIds(codexEv) : null;
  const labelOf = (id) => byId.get(id)?.label || id;
  const meta = (id) => entryFamily(byId.get(id) || { id });
  const minOf = (id) => byId.get(id)?.minCliVersion || BUILTIN_MODEL_META[seat === "fable" ? "claude" : seat]?.[id]?.minCliVersion || null;
  const minOk = (id) => { const min = minOf(id); if (!min) return true; const v = own(cliVersions, cli); return Boolean(v) && compareSemver(v, min) >= 0; };
  // MOD-01 (v2.5.0 #14): only the EXACT final id agy.exe will be asked for counts — never a folded base id
  const agyHas = (id) => Boolean(agyIds) && agyIds.has(agyModelId(id, effort || "medium"));
  /** Is this model provably usable on the seat's CLI right now? (the baseline needs no extra evidence) */
  const eligible = (id) => {
    if (typeof id !== "string" || !isValidModelId(id) || sup.has(id) || !minOk(id)) return false;
    if (id === fallback) return true;
    // a remote / catalog designated baseline never bypasses the live `agy models` listing
    if (cli === "agy") return agyHas(id);
    if (id === baseline) return true;
    if (seat === "codex") return Boolean(codexIds?.has(id));
    if (cli === "claude") return Boolean(minOf(id)); // claude.exe: only a model that names (and meets) its minimum CLI
    return false;
  };
  /** Live evidence that positively shows the pinned model is NOT usable. */
  const provablyMissing = (id) => {
    if (sup.has(id)) return true;
    if (minOf(id) && own(cliVersions, cli) && !minOk(id)) return true;
    if (cli === "agy" && agyIds && agyIds.size && !agyHas(id)) return true;
    if (seat === "codex" && codexIds && codexIds.size && !codexIds.has(id)) return true;
    return false;
  };
  const bestInFamily = (family, floor) => {
    let best = null;
    for (const id of byId.keys()) {
      const m = meta(id);
      if (!family || m.family !== family || compareRevision(m.revision, floor) < 0 || !eligible(id)) continue;
      if (!best || compareRevision(m.revision, best.revision) > 0) best = { id, revision: m.revision };
    }
    return best;
  };
  const result = (id, source, extra = {}) => {
    const m = id ? meta(id) : { family: null, revision: [] };
    return { seat, id, label: id ? labelOf(id) : "", source, family: m.family, revision: m.revision, pinned: source === "pin", ...extra };
  };

  // 1. the chat's own Direct pick (that chat only)
  if (typeof threadModel === "string" && threadModel && isValidModelId(threadModel) && !sup.has(threadModel)) return result(threadModel, "thread");

  // 2. the user's pin (present = pinned) — kept as-is; flagged when live evidence shows it unusable
  const pin = own(modelPins, seat);
  if (typeof pin === "string" && pin && isValidModelId(pin)) {
    const pm = meta(pin);
    const up = bestInFamily(pm.family, pm.revision);
    const extra = {};
    if (provablyMissing(pin)) extra.pinUnavailable = true;
    if (up && up.id !== pin && compareRevision(up.revision, pm.revision) > 0) extra.upgradeAvailable = { id: up.id, label: labelOf(up.id) };
    return result(pin, "pin", extra);
  }

  // 3. Follow latest: highest eligible numeric revision inside the baseline's own family, never below the baseline
  if (baseline === "") return result("", "builtin");
  if (typeof baseline === "string" && baseline) {
    const bm = meta(baseline);
    const best = bestInFamily(bm.family, bm.revision);
    if (best) return result(best.id, best.id === baseline ? (baseline === fallback ? "builtin" : "designated") : "latest");
  }

  // 4. the last default this seat accepted (same family as the built-in, still eligible)
  const last = own(lastAccepted, seat);
  const famOk = (id) => { const f = meta(fallback || baseline || "").family; return !f || meta(id).family === f; };
  if (typeof last === "string" && last && famOk(last) && eligible(last)) return result(last, "last-accepted");

  // 5. a safe eligible built-in, else nothing
  if (typeof fallback === "string" && fallback && eligible(fallback)) return result(fallback, "builtin");
  for (const id of byId.keys()) if (byId.get(id)?.builtin === true && famOk(id) && eligible(id)) return result(id, "builtin");
  return { seat, id: null, label: "", source: "none", family: null, revision: [], pinned: false, unavailable: true };
}
