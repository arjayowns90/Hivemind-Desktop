// v1.2.28 one-click "Update Models". Pulls new models from four sources into the model pickers and the seat defaults,
// with no release and no restart:
//   1. the built-ins (PROVIDER_CATALOG / CLI_MODELS, frozen, always the offline baseline),
//   2. local CLI caches (Codex CLI's models_cache.json, READ-ONLY) + local model servers (the forced re-discovery),
//   3. optional BYOK /models listings (only for a key saved in Hivemind's own key store),
//   4. a public, repo-hosted models.json (raw.githubusercontent.com only).
// The network is only touched on a click. Every fetched document is size-capped, validated fail-closed and rebuilt into
// fresh null-prototype maps (nothing from a parsed tree is spread or Object.assign'ed). Refresh never writes state.json
// and never writes outside <dataDir>/models_catalog_cache.json. Zero dependencies.
// v2.5.0 (MOD-01 / MOD-02): this module is the SOLE writer of models_catalog_cache.json. Entries keep the additive
// models.json metadata (family / revision / minCliVersion), merged field by field per (provider, model) with live CLI
// evidence (`agy models`, Codex models_cache.json) as the ceiling; every seat default goes through the ONE resolver
// (resolveSeatModel in server/cli_models.mjs: family-preserving, numeric revisions, never a downgrade). A refresh NEVER
// writes settings.modelPins. Online auto-refresh (default ON, its own unref'd timer) and the single-flight refresh
// coordinator with one widened follow-up live here too; "New models ready" notices are deduplicated in a ledger.
import fs from "node:fs";
import path from "node:path";
import { isValidModelId, MODEL_EFFORTS, PROVIDER_CATALOG, CLI_MODELS, buildModelCatalog } from "./discovery.mjs";
import { resolveSeatModel, cleanRevision, BUILTIN_MODEL_META, agyListsModel, agyFresh, compareSemver } from "./cli_models.mjs";
import { seatToCli } from "./cli_lock.mjs";
import { parseRepo, DEFAULT_REPO } from "./updater.mjs";
import { writeJsonAtomic } from "./state_store.mjs";
import { redactSecrets } from "./keystore.mjs";

export const MODELS_RAW_HOST = "raw.githubusercontent.com";
export const MODELS_REF = "main";
export const MODELS_FILE = "models.json";
export const MODELS_TIMEOUT_MS = 4000;
export const MODELS_CATALOG_MAX_BYTES = 262144;
export const CODEX_CACHE_MAX_BYTES = 8 * 1024 * 1024;
export const BYOK_MAX_BYTES = 1024 * 1024;
export const MODELS_CACHE_FILE = "models_catalog_cache.json";
export const MODELS_CACHE_MAX_BYTES = 1024 * 1024;
export const MAX_MODELS_PER_PROVIDER = 40;
export const BYOK_MAX_MODELS = 12;
/** v2.5.0 (#8): the official public repository (`DEFAULT_REPO` in server/updater.mjs) unless a custom repo is configured. */
export const DEFAULT_MODELS_REPO = DEFAULT_REPO;
/** v2.5.0: online model auto-refresh cadence (only while settings.autoRefreshModels / autoReconcileLocal are on). */
export const MODELS_AUTO_REFRESH_MS = 6 * 3600_000;
export const MODELS_AUTO_FIRST_DELAY_MS = 90_000;
export const ANNOUNCED_MAX = 200;
const FAMILY_RE = /^[a-z0-9][a-z0-9.-]{0,47}$/;
const SEMVER_RE = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;

/** The provider seats a catalog may describe (every CLI seat; local servers are discovered live). */
export const CATALOG_PROVIDERS = Object.freeze(["codex", "claude", "fable", "gclaude", "gemini", "copilot", "qwen", "aider", "opencode"]);
/** Seats whose default may be "" (= the CLI's own default model, no --model flag). */
const EMPTY_DEFAULT_OK = new Set(["copilot", "qwen", "aider", "opencode"]);
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const CATALOG_VERSION_RE = /^[\w.-]{1,32}$/;
const CODEX_SLUG_RE = /^[a-z0-9][a-z0-9.-]{1,63}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/g;
const LABEL_MAX = 60;

const isPlain = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const own = (o, k) => (o != null && typeof o === "object" && Object.hasOwn(o, k) ? o[k] : undefined);
const dict = () => Object.create(null);
const reject = (reason) => Object.assign(new Error(reason), { code: "rejected" });
const cleanText = (v) => (typeof v === "string" ? v.replace(CONTROL_RE, "").trim() : "");

/** Built-in picker model ids per provider id (CLI_MODELS, all groups). */
function builtinIds(providerId) {
  const out = new Set();
  for (const g of Object.values(CLI_MODELS)) for (const m of g.models) if (m.providerId === providerId) out.add(m.model);
  return out;
}
function builtinEntry(providerId, model) {
  for (const g of Object.values(CLI_MODELS)) for (const m of g.models) if (m.providerId === providerId && m.model === model) return m;
  return null;
}
/** Is this provider a CLI seat the overlay may touch? (catalog-backed, never a local server) */
const isCliSeat = (id) => Object.hasOwn(PROVIDER_CATALOG, id) && Boolean(PROVIDER_CATALOG[id].cli);

/** Canonical-order efforts list; throws (strict) or drops (lenient) anything outside MODEL_EFFORTS. */
function normEfforts(v, { strict }) {
  if (v == null) return [];
  if (!Array.isArray(v)) { if (strict) throw reject("efforts must be an array"); return []; }
  const seen = new Set();
  for (const e of v) {
    if (typeof e !== "string" || !MODEL_EFFORTS.includes(e)) { if (strict) throw reject("unknown effort"); continue; }
    if (seen.has(e)) { if (strict) throw reject("duplicate effort"); continue; }
    seen.add(e);
  }
  return MODEL_EFFORTS.filter((e) => seen.has(e));
}

/** One validated, frozen model entry { id, label, efforts, defaultEffort } (strict: throws on any violation). */
function normModelEntry(m) {
  if (!isPlain(m)) throw reject("model must be an object");
  const id = own(m, "id");
  if (typeof id !== "string" || !id || !isValidModelId(id)) throw reject("invalid model id");
  const rawLabel = own(m, "label");
  if (typeof rawLabel !== "string") throw reject("model label must be a string");
  const label = cleanText(rawLabel);
  if (label.length < 1 || label.length > LABEL_MAX) throw reject("model label must be 1-60 characters");
  const efforts = normEfforts(own(m, "efforts"), { strict: true });
  const de = own(m, "defaultEffort");
  let defaultEffort;
  if (de === undefined) defaultEffort = efforts.includes("medium") ? "medium" : (efforts[0] ?? null);
  else if (de === null) defaultEffort = null;
  else if (typeof de === "string" && efforts.includes(de)) defaultEffort = de;
  else throw reject("defaultEffort must be one of efforts");
  return Object.freeze({ id, label, efforts: Object.freeze(efforts), defaultEffort, ...modelMetaFields(m) });
}

/** v2.5.0: optional additive metadata (lenient: an unknown / invalid value is dropped, never fatal). */
function modelMetaFields(m) {
  const out = {};
  const fam = own(m, "family");
  if (typeof fam === "string" && FAMILY_RE.test(fam)) out.family = fam;
  const rev = cleanRevision(own(m, "revision"));
  if (rev) out.revision = Object.freeze(rev);
  const min = own(m, "minCliVersion");
  if (typeof min === "string" && SEMVER_RE.test(min)) out.minCliVersion = min;
  return out;
}
const metaCopy = (m) => ({ ...(m.family ? { family: m.family } : {}), ...(m.revision ? { revision: [...m.revision] } : {}), ...(m.minCliVersion ? { minCliVersion: m.minCliVersion } : {}) });

function normModelList(list, max) {
  if (list === undefined) return Object.freeze([]);
  if (!Array.isArray(list)) throw reject("models must be an array");
  if (list.length > max) throw reject(`more than ${max} models`);
  const out = []; const ids = new Set();
  for (const m of list) {
    const e = normModelEntry(m);
    if (ids.has(e.id)) throw reject("duplicate model id");
    ids.add(e.id); out.push(e);
  }
  return Object.freeze(out);
}

/** JSON.parse that refuses __proto__ / constructor / prototype keys at any depth. */
function strictParse(text) {
  try {
    return JSON.parse(text, function reviver(k, v) { if (FORBIDDEN_KEYS.has(k)) throw reject("forbidden key"); return v; });
  } catch (e) {
    if (e?.code === "rejected") throw e;
    throw Object.assign(new Error("catalog is not valid JSON"), { code: "json" });
  }
}

/** Validate an already-parsed catalog tree (also used to re-validate the on-disk cache). */
function normalizeCatalogTree(root) {
  if (!isPlain(root)) throw reject("root must be an object");
  const schema = own(root, "schema");
  if (typeof schema === "number" && schema > 1) throw Object.assign(new Error("catalog needs a newer Hivemind Desktop"), { code: "newer" });
  if (schema !== 1) throw reject("schema must be 1");
  const catalogVersion = own(root, "catalogVersion");
  if (typeof catalogVersion !== "string" || !CATALOG_VERSION_RE.test(catalogVersion)) throw reject("invalid catalogVersion");
  const upd = own(root, "updatedAt");
  const updatedAt = typeof upd === "string" && CATALOG_VERSION_RE.test(upd) ? upd : null;
  const provs = own(root, "providers");
  if (!isPlain(provs)) throw reject("providers must be an object");
  const providers = dict();
  for (const id of CATALOG_PROVIDERS) {
    if (!Object.hasOwn(provs, id)) continue;
    const p = provs[id];
    if (!isPlain(p)) throw reject(`${id}: must be an object`);
    const models = id === "fable" ? Object.freeze([]) : normModelList(own(p, "models"), MAX_MODELS_PER_PROVIDER);
    const d = own(p, "default");
    let def = null;
    if (d === "") { if (!EMPTY_DEFAULT_OK.has(id)) throw reject(`${id}: default must name a model`); def = ""; }
    else if (d != null) {
      if (typeof d !== "string" || !isValidModelId(d)) throw reject(`${id}: invalid default`);
      if (id !== "fable" && !models.some((m) => m.id === d)) throw reject(`${id}: default is not in models`);
      def = d;
    }
    const sl = own(p, "seatLabel");
    let seatLabel = null;
    if (sl != null) {
      if (typeof sl !== "string") throw reject(`${id}: seatLabel must be text`);
      seatLabel = cleanText(sl);
      if (!seatLabel || seatLabel.length > LABEL_MAX) throw reject(`${id}: seatLabel must be 1-60 characters`);
    }
    providers[id] = Object.freeze({ default: def, seatLabel, models });
  }
  return Object.freeze({ schema: 1, catalogVersion, updatedAt, providers: Object.freeze(providers) });
}

/**
 * Validate a remote models.json document, fail closed: any violation rejects the WHOLE document.
 * Returns the normalized catalog or throws an Error with a short fixed reason.
 */
export function validateRemoteCatalog(text) {
  if (typeof text !== "string") throw reject("catalog must be text");
  if (Buffer.byteLength(text, "utf8") > MODELS_CATALOG_MAX_BYTES) throw Object.assign(new Error("catalog too large"), { code: "size" });
  return normalizeCatalogTree(strictParse(text));
}

// ------------------------------------------------------------------ capped network reads

const tooLarge = (what) => Object.assign(new Error(`${what} too large`), { code: "size" });

/** Read a fetch Response body as text, aborting once more than `cap` bytes arrived. */
async function readCapped(res, cap, ac, what = "response") {
  const reader = res?.body?.getReader?.();
  if (!reader) {
    const t = await res.text();
    if (Buffer.byteLength(String(t), "utf8") > cap) throw tooLarge(what);
    return String(t);
  }
  const chunks = []; let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const buf = typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.from(value.buffer ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength) : value);
    n += buf.length;
    if (n > cap) {
      try { await reader.cancel(); } catch { /* already closed */ }
      try { ac?.abort(); } catch { /* ignore */ }
      throw tooLarge(what);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}
const headerLength = (res) => { const v = Number(res?.headers?.get?.("content-length")); return Number.isFinite(v) ? v : null; };

/** The exact raw.githubusercontent.com URL for a repository's models.json (null when the repo is not a clean slug). */
export function catalogUrl(repo) {
  const slug = parseRepo(repo);
  if (!slug) return null;
  const u = new URL(`/${slug}/${MODELS_REF}/${MODELS_FILE}`, "https://" + MODELS_RAW_HOST);
  if (u.protocol !== "https:" || u.hostname !== MODELS_RAW_HOST || u.port || u.username || u.password) return null;
  return u;
}

/**
 * Fetch + validate the repo-hosted models.json. Never throws.
 * -> { ok: true, catalog, fetchedAt, repo } | { ok: false, error, skipped? }
 */
export async function fetchRemoteCatalog({ repo, fetchImpl = null, timeoutMs = MODELS_TIMEOUT_MS, env = process.env, now = Date.now } = {}) {
  if (env?.NODE_TEST_CONTEXT && !fetchImpl) return { ok: false, skipped: true, error: "disabled under tests" };
  const slug = parseRepo(repo);
  if (!slug) return { ok: false, skipped: true, error: "no GitHub repository configured" };
  const url = catalogUrl(slug);
  if (!url) return { ok: false, skipped: true, error: "no GitHub repository configured" };
  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== "function") return { ok: false, error: "fetch unavailable" };
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await doFetch(url.toString(), { signal: ac.signal, redirect: "error", cache: "no-store", headers: { accept: "application/json", "user-agent": "HivemindDesktop-models" } });
    if (!res || !res.ok) throw new Error(`GitHub HTTP ${Number(res?.status) || 0}`);
    const len = headerLength(res);
    if (len != null && len > MODELS_CATALOG_MAX_BYTES) throw tooLarge("catalog");
    const text = await readCapped(res, MODELS_CATALOG_MAX_BYTES, ac, "catalog");
    let catalog;
    try { catalog = validateRemoteCatalog(text); } catch (e) {
      if (e?.code === "json" || e?.code === "size" || e?.code === "newer") throw e;
      throw new Error(`catalog rejected: ${String(e?.message || e).slice(0, 120)}`);
    }
    return { ok: true, catalog, fetchedAt: now(), repo: slug };
  } catch (e) {
    const timedOut = e?.code !== "size" && (e?.name === "AbortError" || ac.signal.aborted);
    const error = timedOut ? "timed out" : String(e?.message || e).slice(0, 160);
    return { ok: false, error };
  } finally { clearTimeout(timer); }
}

// ------------------------------------------------------------------ Codex CLI models cache (read-only)

const GPT_LABEL_RE = /^(GPT-[\d.]+)-(?=[A-Z])/;
function codexLabel(displayName, slug) {
  let l = cleanText(displayName).replace(GPT_LABEL_RE, "$1 ");
  if (l.length > LABEL_MAX) l = l.slice(0, LABEL_MAX).trim();
  return l || slug;
}

/**
 * Read Codex CLI's models cache. Read-only, never throws, never writes. Only slug / label / efforts survive (never the
 * file's identity / etag / client_version / model_messages). -> { ok: true, models, flagship } | { ok: false, error }
 */
export function readCodexModelsCache(file) {
  if (!file || typeof file !== "string") return { ok: false, error: "not found" };
  let st;
  try { st = fs.statSync(file); } catch { return { ok: false, error: "not found" }; }
  if (!st.isFile()) return { ok: false, error: "not found" };
  if (st.size > CODEX_CACHE_MAX_BYTES) return { ok: false, error: "too large" };
  let j;
  try {
    const text = fs.readFileSync(file, "utf8");
    if (Buffer.byteLength(text, "utf8") > CODEX_CACHE_MAX_BYTES) return { ok: false, error: "too large" };
    j = JSON.parse(text);
  } catch { return { ok: false, error: "invalid" }; }
  const list = isPlain(j) ? own(j, "models") : undefined;
  if (!Array.isArray(list)) return { ok: false, error: "invalid" };
  const rows = [];
  for (const m of list) {
    if (!isPlain(m)) continue;
    const slug = own(m, "slug");
    if (typeof slug !== "string" || !isValidModelId(slug) || !CODEX_SLUG_RE.test(slug)) continue;
    if (own(m, "visibility") !== "list") continue;
    const levels = own(m, "supported_reasoning_levels");
    const raw = Array.isArray(levels) ? levels.map((l) => (l && typeof l === "object" ? own(l, "effort") : l)) : [];
    const efforts = MODEL_EFFORTS.filter((e) => raw.includes(e));
    const pr = Number(own(m, "priority"));
    rows.push({ slug, label: codexLabel(own(m, "display_name"), slug), efforts, priority: Number.isFinite(pr) ? pr : Number.MAX_SAFE_INTEGER, i: rows.length });
  }
  rows.sort((a, b) => a.priority - b.priority || a.i - b.i);
  const seen = new Set(); const models = [];
  for (const r of rows) {
    if (seen.has(r.slug)) continue;
    seen.add(r.slug);
    models.push(Object.freeze({ id: r.slug, label: r.label, efforts: Object.freeze(r.efforts), defaultEffort: r.efforts.includes("medium") ? "medium" : (r.efforts[0] ?? null) }));
    if (models.length >= MAX_MODELS_PER_PROVIDER) break;
  }
  return { ok: true, models: Object.freeze(models), flagship: models[0]?.id ?? null };
}

// ------------------------------------------------------------------ BYOK /models (optional)

export const BYOK_SOURCES = Object.freeze({
  anthropic: Object.freeze({ keyName: "anthropicApiKey", url: "https://api.anthropic.com/v1/models?limit=100", headers: (k) => ({ "x-api-key": k, "anthropic-version": "2023-06-01" }) }),
  openai: Object.freeze({ keyName: "openaiApiKey", url: "https://api.openai.com/v1/models", headers: (k) => ({ authorization: `Bearer ${k}` }) }),
});
const BYOK_KEEP_RE = /^claude-[a-z0-9.-]+$|^(?:gpt-\d|o\d)[a-z0-9.-]*$/;
const BYOK_DROP_RE = /(audio|realtime|tts|transcribe|whisper|image|dall-e|embedding|search|moderation|instruct)/;
const DATED_RE = /-\d{8}$/;

/** Pure: filter a provider's /models listing to chat model ids, newest first, dated snapshots folded, capped. */
export function filterByokIds(items) {
  const rows = [];
  for (const [i, it] of (Array.isArray(items) ? items : []).entries()) {
    if (!isPlain(it)) continue;
    const id = own(it, "id");
    if (typeof id !== "string" || !isValidModelId(id) || !BYOK_KEEP_RE.test(id) || BYOK_DROP_RE.test(id)) continue;
    const c = own(it, "created_at"); const cn = own(it, "created");
    const t = typeof c === "string" ? Date.parse(c) : Number(cn) * 1000;
    rows.push({ id, t: Number.isFinite(t) ? t : 0, i });
  }
  const ids = new Set(rows.map((r) => r.id));
  const kept = rows.filter((r) => !(DATED_RE.test(r.id) && ids.has(r.id.replace(DATED_RE, ""))));
  kept.sort((a, b) => b.t - a.t || a.i - b.i);
  return [...new Set(kept.map((r) => r.id))].slice(0, BYOK_MAX_MODELS);
}

/**
 * GET the BYOK providers' /models listings, ONLY for keys present in the key store. The key only ever goes into the
 * request header: errors are built from a status code or a fixed word and redacted, the body is never echoed.
 * -> { ok, skipped?, error?, anthropic?: { ok, found, error? }, openai?: { ok, found, error? }, lists: { anthropic, openai } }
 */
export async function fetchByokModels({ keys = {}, fetchImpl = null, timeoutMs = MODELS_TIMEOUT_MS, env = process.env } = {}) {
  const lists = { anthropic: null, openai: null };
  const present = Object.entries(BYOK_SOURCES).filter(([, s]) => typeof keys?.[s.keyName] === "string" && keys[s.keyName].length > 0);
  if (!present.length) return { ok: true, skipped: true, lists };
  if (env?.NODE_TEST_CONTEXT && !fetchImpl) return { ok: true, skipped: true, error: "disabled under tests", lists };
  const doFetch = fetchImpl || globalThis.fetch;
  const out = { ok: true, lists };
  await Promise.all(present.map(async ([name, src]) => {
    const key = keys[src.keyName];
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    timer.unref?.();
    try {
      const res = await doFetch(src.url, { signal: ac.signal, redirect: "error", cache: "no-store", headers: { accept: "application/json", "user-agent": "HivemindDesktop-models", ...src.headers(key) } });
      if (!res || !res.ok) throw new Error(`HTTP ${Number(res?.status) || 0}`);
      const len = headerLength(res);
      if (len != null && len > BYOK_MAX_BYTES) throw tooLarge("response");
      const text = await readCapped(res, BYOK_MAX_BYTES, ac, "response");
      let j;
      try { j = strictParse(text); } catch { throw new Error("invalid response"); }
      const data = isPlain(j) ? own(j, "data") : undefined;
      if (!Array.isArray(data)) throw new Error("invalid response");
      const ids = filterByokIds(data);
      lists[name] = ids;
      out[name] = { ok: true, found: ids.length };
    } catch (e) {
      let word = "network error";
      if (e?.code === "size") word = "response too large";
      else if (e?.name === "AbortError" || ac.signal.aborted) word = "timed out";
      else if (/^HTTP \d+$|^invalid response$/.test(String(e?.message))) word = e.message;
      out[name] = { ok: false, found: 0, error: redactSecrets(word, [key]) };
      out.ok = false;
    } finally { clearTimeout(timer); }
  }));
  return out;
}

/** Pure: BYOK id lists -> picker entries per provider seat. */
function byokEntries(lists) {
  const out = { claude: [], aider: [], opencode: [] };
  const entry = (id) => Object.freeze({ id, label: id.length > LABEL_MAX ? id.slice(0, LABEL_MAX) : id, efforts: Object.freeze([]), defaultEffort: null });
  for (const id of lists?.anthropic || []) {
    out.claude.push(entry(id)); out.aider.push(entry(id));
    if (isValidModelId(`anthropic/${id}`)) out.opencode.push(entry(`anthropic/${id}`));
  }
  for (const id of lists?.openai || []) {
    out.aider.push(entry(id));
    if (isValidModelId(`openai/${id}`)) out.opencode.push(entry(`openai/${id}`));
  }
  return out;
}

// ------------------------------------------------------------------ overlay

const seatBase = (id) => String(PROVIDER_CATALOG[id]?.label || id).split(" · ")[0];
function seatLabelFor(id, modelLabel) {
  const builtin = String(PROVIDER_CATALOG[id]?.label || id);
  if (!modelLabel) return builtin;
  return `${seatBase(id)} · ${modelLabel}${/ \(agy\)$/.test(builtin) && !/ \(agy\)$/.test(modelLabel) ? " (agy)" : ""}`;
}

/**
 * Pure: merge the three sections into { models: { providerId: [entry] }, defaults: { providerId: { model, label,
 * source } } }. Models are merged codex -> byok -> remote, deduped by (providerId, model) (first wins) and never repeat a
 * built-in; each is tagged with its source. Seat defaults follow rules 2-4 (a user pin, rule 1, is applied later in
 * applyModelOverlay). Null-prototype maps.
 * sections: { codex: { models, flagship } | null, byok: { models: { anthropic, openai } } | null, remote: { catalog } | null }
 */
export function buildOverlay({ codex = null, byok = null, remote = null, agy = null } = {}) {
  const models = dict(); const defaults = dict(); const meta = dict();
  const cat = remote?.catalog || null;
  const rp = cat?.providers || dict();
  // v2.5.0: field-level metadata per (provider, model) from the remote models.json (built-ins included)
  for (const pid of CATALOG_PROVIDERS) {
    for (const e of rp[pid]?.models || []) {
      const fields = metaCopy(e);
      if (!Object.keys(fields).length && !e.label) continue;
      (meta[pid] || (meta[pid] = dict()))[e.id] = Object.freeze({ label: e.label, ...fields });
    }
  }
  const add = (pid, e, source) => {
    if (!isCliSeat(pid) || pid === "fable" || !e || !isValidModelId(e.id)) return;
    if (builtinIds(pid).has(e.id)) return;
    const list = models[pid] || (models[pid] = []);
    if (list.some((x) => x.model === e.id)) return;
    if (list.length >= MAX_MODELS_PER_PROVIDER * 3) return;
    const m = meta[pid]?.[e.id] || e;
    list.push(Object.freeze({ model: e.id, label: e.label, efforts: Object.freeze([...(e.efforts || [])]), defaultEffort: e.defaultEffort ?? null, source, ...metaCopy(m) }));
  };
  for (const e of codex?.models || []) add("codex", e, "codex");
  const be = byokEntries(byok?.models);
  for (const pid of Object.keys(be)) for (const e of be[pid]) add(pid, e, "byok");
  for (const pid of CATALOG_PROVIDERS) for (const e of rp[pid]?.models || []) add(pid, e, "remote");
  // v2.5.0: models the installed agy CLI lists live (`agy models`) show up in the Google Claude / Gemini pickers
  for (const e of agy?.models || []) if (!/orchestrator/.test(e.id)) add(/^claude-/.test(e.id) ? "gclaude" : /^gemini-/.test(e.id) ? "gemini" : "", e, "agy");

  const codexIds = new Set((codex?.models || []).map((m) => m.id));
  const labelOf = (pid, model) => builtinEntry(pid, model)?.label || (models[pid] || []).find((x) => x.model === model)?.label || model;
  for (const pid of CATALOG_PROVIDERS) {
    const builtin = PROVIDER_CATALOG[pid].model;
    const r = rp[pid];
    if (r && typeof r.default === "string" && r.default !== builtin && !(pid === "codex" && codex && !codexIds.has(r.default))) {
      defaults[pid] = Object.freeze({ model: r.default, label: r.default === "" ? PROVIDER_CATALOG[pid].label : (r.seatLabel || seatLabelFor(pid, labelOf(pid === "fable" ? "claude" : pid, r.default))), source: "remote" });
      continue;
    }
    if (pid === "codex" && codex?.flagship && !builtinIds("codex").has(codex.flagship)) {
      defaults[pid] = Object.freeze({ model: codex.flagship, label: seatLabelFor(pid, labelOf(pid, codex.flagship)), source: "codex" });
    }
  }
  for (const pid of Object.keys(models)) models[pid] = Object.freeze(models[pid]);
  // v2.5.0: live CLI evidence for the resolver (authoritative ceiling: ids / labels / timestamps only)
  const evidence = Object.freeze({
    codex: codex ? Object.freeze({ ok: true, checkedAt: Number(codex.readAt) || 0, models: Object.freeze((codex.models || []).map((m) => Object.freeze({ id: m.id }))) }) : null,
    agy: agy ? Object.freeze({ ok: true, checkedAt: Number(agy.checkedAt) || 0, models: Object.freeze((agy.models || []).map((m) => Object.freeze({ id: m.id, efforts: Object.freeze([...(m.efforts || [])]) }))), rawIds: Object.freeze([...(agy.rawIds || [])]) }) : null,
  });
  return Object.freeze({ models, defaults, meta, evidence, catalogVersion: cat?.catalogVersion ?? null });
}

/**
 * v2.5.0: the resolver catalog { seat: [entry] } = built-ins (CLI_MODELS + BUILTIN_MODEL_META) merged field by field with
 * the remote metadata, plus the overlay extras. Pure.
 */
export function seatCatalog(overlay) {
  const out = dict();
  for (const pid of CATALOG_PROVIDERS) {
    const list = [];
    const seen = new Set();
    for (const g of Object.values(CLI_MODELS)) {
      for (const m of g.models) {
        if (m.providerId !== pid || !m.model || seen.has(m.model)) continue;
        seen.add(m.model);
        const remoteMeta = overlay?.meta?.[pid]?.[m.model] || null;
        list.push({ id: m.model, label: m.label, efforts: [...m.efforts], defaultEffort: m.defaultEffort, builtin: true, ...(BUILTIN_MODEL_META[pid]?.[m.model] || {}), ...(remoteMeta ? metaCopy(remoteMeta) : {}) });
      }
    }
    for (const x of overlay?.models?.[pid] || []) {
      if (seen.has(x.model)) continue;
      seen.add(x.model);
      list.push({ id: x.model, label: x.label, efforts: [...(x.efforts || [])], defaultEffort: x.defaultEffort ?? null, source: x.source, ...metaCopy(x) });
    }
    out[pid] = list;
  }
  return out;
}

/**
 * Pure: providers -> new providers with { extraModels, model, label, modelSource } on each CLI seat. Never mutates its
 * input (a test `discover` may return one shared object). Local servers (and unknown seats) are returned as-is.
 * Seat default: 1. settings.modelPins[id]  2-3. overlay.defaults[id]  4. the built-in / discovered model.
 */
export function applyModelOverlay(providers, overlay, { pins = null, cliVersions = null, suppressed = [], lastAccepted = null, now = Date.now() } = {}) {
  const out = {};
  const src = providers && typeof providers === "object" ? providers : {};
  const catalog = seatCatalog(overlay);
  for (const [id, p] of Object.entries(src)) {
    if (!p || typeof p !== "object" || !isCliSeat(id) || p.tier === "local") { out[id] = p; continue; }
    const extra = [...(overlay?.models?.[id] || [])];
    const pinRaw = pins && typeof pins === "object" && Object.hasOwn(pins, id) ? pins[id] : null;
    const pin = typeof pinRaw === "string" && pinRaw && isValidModelId(pinRaw) ? pinRaw : null;
    let model = p.model ?? ""; let label = p.label; let modelSource = "builtin";
    const labelOf = (m) => builtinEntry(id === "fable" ? "claude" : id, m)?.label || extra.find((x) => x.model === m)?.label || catalog[id === "fable" ? "claude" : id]?.find((x) => x.id === m)?.label || m;
    const d = overlay?.defaults?.[id] || null;
    // v2.5.0 (MOD-01): the ONE resolver decides (pin > family-preserving latest > last accepted > built-in)
    const r = resolveSeatModel({
      seat: id, modelPins: pin ? { [id]: pin } : null, catalog, cliEvidence: overlay?.evidence || {}, cliVersions: cliVersions || {},
      lastAccepted: lastAccepted || {}, builtins: { [id]: p.model ?? "" }, designated: d ? { [id]: d.model } : {}, suppressed, now,
    });
    if (pin) {
      if (id !== "fable" && !builtinIds(id).has(pin) && !extra.some((x) => x.model === pin)) {
        extra.push(Object.freeze({ model: pin, label: pin, efforts: Object.freeze([]), defaultEffort: null, source: "pin" }));
      }
      model = pin;
      label = pin === PROVIDER_CATALOG[id].model ? PROVIDER_CATALOG[id].label : seatLabelFor(id, labelOf(pin));
      modelSource = "pin";
    } else if (d && r.id === d.model) {
      model = d.model; label = d.label; modelSource = d.source;
    } else if (typeof r.id === "string" && r.id !== (p.model ?? "")) {
      model = r.id; label = seatLabelFor(id, labelOf(r.id)); modelSource = r.source === "latest" ? "latest" : r.source;
    }
    const cliKey = seatToCli(id);
    const cliVer = cliVersions && typeof cliVersions === "object" ? cliVersions[cliKey] || null : null;
    const suppressedList = Array.isArray(suppressed) ? suppressed : [];
    const suppressedSet = new Set([
      // v2.8.0: the app keeps "<seat>:<model>" or a bare "<model>" (every seat); before, only the object form was read here
      ...suppressedList.filter((s) => typeof s === "string").map((s) => (s.startsWith(`${id}:`) ? s.slice(id.length + 1) : s)),
      ...suppressedList
        .filter((s) => s && (s.seat === id || s.cli === cliKey) && (!s.until || s.until > now))
        .map((s) => s.model),
    ]);
    const blocked = [];
    for (const entry of catalog[id === "fable" ? "claude" : id] || []) {
      if (!entry?.id) continue;
      const versionTooOld = Boolean(entry.minCliVersion) && (!cliVer || compareSemver(cliVer, entry.minCliVersion) < 0);
      if (versionTooOld || suppressedSet.has(entry.id)) blocked.push(entry.id);
    }
    // v2.8.0: built-in models a fresh `agy models` listing does not have. The automatic model choice (router.pickClaudeTier)
    // never asks for them; explicit picks keep their own checks.
    const agyEv = overlay?.evidence?.agy;
    const unlisted = cliKey === "agy" && agyFresh(agyEv, now) ? [...builtinIds(id)].filter((m) => m && !agyListsModel(agyEv, m)) : [];
    const resolution = { source: modelSource, family: r.family, pinned: Boolean(pin), ...(r.pinUnavailable ? { pinUnavailable: true } : {}), ...(r.upgradeAvailable ? { upgradeAvailable: { ...r.upgradeAvailable } } : {}) };
    out[id] = { ...p, extraModels: Object.freeze(extra), model, label, modelSource, modelResolution: Object.freeze(resolution), ...(blocked.length ? { blockedModels: Object.freeze(blocked) } : {}), ...(unlisted.length ? { unlistedModels: Object.freeze(unlisted) } : {}) };
  }
  return out;
}

// ------------------------------------------------------------------ on-disk cache

const cachePath = (dataDir) => path.join(String(dataDir || ""), MODELS_CACHE_FILE);
const EMPTY_SECTIONS = Object.freeze({ remote: null, codex: null, byok: null, agy: null, ledger: null });

function validCodexSection(c) {
  if (!isPlain(c)) return null;
  const models = normModelList(own(c, "models"), MAX_MODELS_PER_PROVIDER);
  for (const m of models) if (!CODEX_SLUG_RE.test(m.id)) throw reject("invalid codex slug");
  const fl = own(c, "flagship");
  const flagship = typeof fl === "string" && models.some((m) => m.id === fl) ? fl : (models[0]?.id ?? null);
  const readAt = Number(own(c, "readAt")) || 0;
  return Object.freeze({ readAt, models, flagship });
}
function validIdList(v) {
  if (v == null) return null;
  if (!Array.isArray(v) || v.length > BYOK_MAX_MODELS) throw reject("invalid byok list");
  for (const id of v) if (typeof id !== "string" || !isValidModelId(id) || !BYOK_KEEP_RE.test(id)) throw reject("invalid byok id");
  return Object.freeze([...new Set(v)]);
}
function validByokSection(b) {
  if (!isPlain(b)) return null;
  const m = own(b, "models");
  if (!isPlain(m)) throw reject("invalid byok models");
  return Object.freeze({ fetchedAt: Number(own(b, "fetchedAt")) || 0, models: Object.freeze({ anthropic: validIdList(own(m, "anthropic")), openai: validIdList(own(m, "openai")) }) });
}
function validRemoteSection(r) {
  if (!isPlain(r)) return null;
  const repo = parseRepo(own(r, "repo"));
  if (!repo) throw reject("invalid repo");
  return Object.freeze({ repo, fetchedAt: Number(own(r, "fetchedAt")) || 0, catalog: normalizeCatalogTree(own(r, "catalog")) });
}

/** v2.5.0: `agy models` evidence (ids, labels, efforts and a timestamp only — never a path or a credential). */
function validAgySection(a) {
  if (!isPlain(a)) return null;
  const models = normModelList(own(a, "models"), MAX_MODELS_PER_PROVIDER * 3);
  const raw = own(a, "rawIds");
  if (!Array.isArray(raw) || raw.length > MAX_MODELS_PER_PROVIDER * 12) throw reject("invalid agy ids");
  for (const id of raw) if (typeof id !== "string" || !isValidModelId(id)) throw reject("invalid agy id");
  return Object.freeze({ checkedAt: Number(own(a, "checkedAt")) || 0, models, rawIds: Object.freeze([...new Set(raw)]) });
}
/** v2.5.0: the notice ledger ("New models ready" once per model / seat) + the last accepted default per seat. */
function validLedger(l) {
  if (!isPlain(l)) return null;
  const ann = own(l, "announced");
  const announced = Array.isArray(ann) ? ann.filter((k) => typeof k === "string" && /^[a-z][a-z0-9_-]{0,31}:[a-z]{1,10}:[A-Za-z0-9._:@/-]{1,120}$/.test(k)).slice(-ANNOUNCED_MAX) : [];
  const acc = own(l, "accepted");
  const accepted = dict();
  if (isPlain(acc)) for (const id of CATALOG_PROVIDERS) { const v = own(acc, id); if (typeof v === "string" && isValidModelId(v)) accepted[id] = v; }
  return Object.freeze({ announced: Object.freeze(announced), accepted: Object.freeze(accepted) });
}

/** Load <dataDir>/models_catalog_cache.json; every section re-validated (a bad one becomes null). Never throws. */
export function loadOverlayCache(dataDir) {
  if (!dataDir) return { ...EMPTY_SECTIONS };
  let j;
  try {
    const f = cachePath(dataDir);
    const st = fs.statSync(f);
    if (!st.isFile() || st.size > MODELS_CACHE_MAX_BYTES) return { ...EMPTY_SECTIONS };
    j = strictParse(fs.readFileSync(f, "utf8"));
  } catch { return { ...EMPTY_SECTIONS }; }
  if (!isPlain(j) || own(j, "schema") !== 1) return { ...EMPTY_SECTIONS };
  const section = (fn, v) => { try { return fn(v); } catch { return null; } };
  return { remote: section(validRemoteSection, own(j, "remote")), codex: section(validCodexSection, own(j, "codex")), byok: section(validByokSection, own(j, "byok")), agy: section(validAgySection, own(j, "agy")), ledger: section(validLedger, own(j, "ledger")) };
}

/** Save the cache (model ids, labels and a repo slug only) atomically. */
export function saveOverlayCache(dataDir, cache) {
  const plainCatalog = (c) => (c ? { schema: 1, catalogVersion: c.catalogVersion, updatedAt: c.updatedAt, providers: Object.fromEntries(CATALOG_PROVIDERS.filter((id) => c.providers[id]).map((id) => [id, { default: c.providers[id].default, seatLabel: c.providers[id].seatLabel, models: c.providers[id].models.map((m) => ({ id: m.id, label: m.label, efforts: [...m.efforts], defaultEffort: m.defaultEffort, ...metaCopy(m) })) }])) } : null);
  const out = {
    schema: 1, savedAt: Number(cache?.savedAt) || Date.now(),
    remote: cache?.remote ? { repo: cache.remote.repo, fetchedAt: cache.remote.fetchedAt, catalog: plainCatalog(cache.remote.catalog) } : null,
    codex: cache?.codex ? { readAt: cache.codex.readAt, models: cache.codex.models.map((m) => ({ id: m.id, label: m.label, efforts: [...m.efforts], defaultEffort: m.defaultEffort })), flagship: cache.codex.flagship } : null,
    byok: cache?.byok ? { fetchedAt: cache.byok.fetchedAt, models: { anthropic: cache.byok.models.anthropic ? [...cache.byok.models.anthropic] : null, openai: cache.byok.models.openai ? [...cache.byok.models.openai] : null } } : null,
    // v2.5.0 (DAT-04): ids / labels / efforts / timestamps only — never an exePath, env or credential
    agy: cache?.agy ? { checkedAt: Number(cache.agy.checkedAt) || 0, models: cache.agy.models.map((m) => ({ id: m.id, label: m.label, efforts: [...m.efforts], defaultEffort: m.defaultEffort })), rawIds: [...cache.agy.rawIds] } : null,
    ledger: cache?.ledger ? { announced: [...(cache.ledger.announced || [])].slice(-ANNOUNCED_MAX), accepted: { ...(cache.ledger.accepted || {}) } } : null,
  };
  fs.mkdirSync(String(dataDir), { recursive: true });
  writeJsonAtomic(cachePath(dataDir), out);
  return out;
}

/** Pure: catalog entries whose key is in `after` and not in `before`. */
export function diffCatalog(before, after) {
  const seen = new Set();
  for (const g of Array.isArray(before) ? before : []) for (const m of g.models || []) seen.add(m.key);
  const out = [];
  for (const g of Array.isArray(after) ? after : []) {
    for (const m of g.models || []) {
      if (seen.has(m.key)) continue;
      out.push({ providerId: m.providerId, model: m.model, label: m.label, cli: g.cli, source: m.source || (g.icon === "local" ? "local" : "builtin"), available: m.available !== false });
    }
  }
  return out;
}

// ------------------------------------------------------------------ the unified entry point

/**
 * Refresh every model source once (the "Update Models" click).
 * -> { ok, added, updatedDefaults, sources, catalog, fetchedAt, overlay, discovery, providers }
 * (`overlay` / `discovery` / `providers` are internal: the HTTP route strips them.)
 */
export async function refreshModels({ dataDir, state = null, keys = {}, fetchImpl = null, codexCachePath = null, discover = null, beforeProviders = {}, repo = DEFAULT_MODELS_REPO, env = process.env, now = Date.now, timeoutMs = MODELS_TIMEOUT_MS, network = true, byok = network, listAgyModels = null, cliVersions = null, suppressed = [] } = {}) {
  const before = buildModelCatalog(beforeProviders);
  const prev = loadOverlayCache(dataDir);
  const slug = parseRepo(repo);
  // v2.5.0: `network: false` (a local-only reconcile, e.g. right after a CLI update) keeps the saved remote / BYOK copies
  const prevByokLists = { anthropic: prev.byok?.models?.anthropic ?? null, openai: prev.byok?.models?.openai ?? null };
  const [cx, rm, bk, dc, ag] = await Promise.allSettled([
    Promise.resolve().then(() => (codexCachePath ? readCodexModelsCache(codexCachePath) : { ok: false, error: env?.NODE_TEST_CONTEXT ? "disabled under tests" : "not found" })),
    network ? fetchRemoteCatalog({ repo: slug, fetchImpl, timeoutMs, env, now }) : Promise.resolve({ ok: false, skipped: true, error: "local reconcile only" }),
    network && byok ? fetchByokModels({ keys, fetchImpl, timeoutMs, env }) : Promise.resolve({ ok: true, skipped: true, keep: true, lists: prevByokLists }),
    Promise.resolve().then(() => (typeof discover === "function" ? discover() : null)),
    Promise.resolve().then(() => (typeof listAgyModels === "function" ? listAgyModels() : null)),
  ]);
  if (dc.status !== "fulfilled" || !dc.value || typeof dc.value.providers !== "object") throw new Error("model discovery failed");
  const raw = dc.value;
  const t = now();

  // Codex CLI cache: a fresh read replaces the saved copy; a failed read falls back to it.
  const cxv = cx.status === "fulfilled" ? cx.value : { ok: false, error: "invalid" };
  const codexSec = cxv.ok ? { readAt: t, models: cxv.models, flagship: cxv.flagship } : prev.codex;

  // Remote catalog: the saved copy is used only for the SAME repository.
  const rmv = rm.status === "fulfilled" ? rm.value : { ok: false, error: "failed" };
  let remoteSec = null; let remoteFrom = "none";
  if (rmv.ok) { remoteSec = { repo: rmv.repo, fetchedAt: rmv.fetchedAt, catalog: rmv.catalog }; remoteFrom = "network"; }
  else if (slug && prev.remote && prev.remote.repo === slug) { remoteSec = prev.remote; remoteFrom = "cache"; }

  // BYOK: per key; a removed key drops its models, a failed fetch keeps the saved list.
  const bkv = bk.status === "fulfilled" ? bk.value : { ok: false, lists: { anthropic: null, openai: null } };
  const byokModels = { anthropic: null, openai: null };
  for (const [name, s] of Object.entries(BYOK_SOURCES)) {
    const has = typeof keys?.[s.keyName] === "string" && keys[s.keyName].length > 0;
    if (!has) continue;
    byokModels[name] = bkv.lists?.[name] ?? (bkv.skipped ? null : prev.byok?.models?.[name] ?? null);
  }
  // v2.5.0 (#9): a pass that did not contact the BYOK providers (background / local-only) keeps the saved listings as-is
  const byokSec = bkv.keep ? (prev.byok || null) : byokModels.anthropic || byokModels.openai ? { fetchedAt: t, models: byokModels } : null;

  // v2.5.0: `agy models` evidence — a fresh positive listing replaces the saved one; a failed / skipped probe keeps it
  const agv = ag.status === "fulfilled" ? ag.value : null;
  const agySec = agv?.ok && Array.isArray(agv.models) && agv.models.length
    ? { checkedAt: Number(agv.checkedAt) || t, models: agv.models.slice(0, MAX_MODELS_PER_PROVIDER * 3).map((m) => normModelEntry({ id: m.id, label: m.label, efforts: m.efforts || [] })), rawIds: [...new Set((agv.rawIds || agv.models.map((m) => m.id)).filter(isValidModelId))].slice(0, MAX_MODELS_PER_PROVIDER * 12) }
    : prev.agy;

  const cache = { savedAt: t, remote: remoteSec, codex: codexSec, byok: byokSec, agy: agySec, ledger: prev.ledger };
  const overlay = buildOverlay(cache);
  // MOD-02: the pins are only READ here (settings.modelPins is never written by a refresh)
  const providers = applyModelOverlay(raw.providers, overlay, { pins: state?.settings?.modelPins, cliVersions: cliVersions || cliVersionsOf(raw), suppressed, lastAccepted: prev.ledger?.accepted || null, now: t });
  const { ledger, notices } = announceModels(prev.ledger, providers);
  cache.ledger = ledger;
  let cacheWrite = { ok: true };
  try { saveOverlayCache(dataDir, cache); } catch { cacheWrite = { ok: false, notice: "Session only" }; /* read-only data folder: the overlay still applies for this session */ }
  const catalog = buildModelCatalog(providers);
  const updatedDefaults = [];
  for (const [id, p] of Object.entries(providers)) {
    if (!isCliSeat(id) || !p) continue;
    const from = beforeProviders?.[id]?.model ?? PROVIDER_CATALOG[id].model;
    if ((p.model ?? "") !== (from ?? "") && p.modelSource !== "pin") updatedDefaults.push({ providerId: id, from: from ?? "", to: p.model ?? "", label: p.label, source: p.modelSource });
  }
  const sources = {
    codexCache: { ok: cxv.ok === true, found: cxv.ok ? cxv.models.length : 0, ...(cxv.ok ? {} : { error: cxv.error }) },
    localServers: { ok: true, servers: Object.entries(raw.local || {}).map(([id, l]) => ({ id, reachable: Boolean(l?.reachable), models: Array.isArray(l?.models) ? l.models.length : 0 })) },
    remoteCatalog: { ok: rmv.ok === true, from: remoteFrom, catalogVersion: remoteSec?.catalog?.catalogVersion ?? null, fetchedAt: remoteSec?.fetchedAt ?? null, ...(rmv.ok ? {} : { error: rmv.error }) },
    byok: { ok: bkv.ok !== false, ...(bkv.skipped ? { skipped: true } : {}), ...(bkv.anthropic ? { anthropic: bkv.anthropic } : {}), ...(bkv.openai ? { openai: bkv.openai } : {}) },
  };
  sources.agyModels = agv ? { ok: agv.ok === true, ...(agv.ok ? { found: agv.models.length } : { error: String(agv.error || "failed").slice(0, 160), ...(agv.skipped ? { skipped: true } : {}) }) } : { ok: Boolean(agySec), from: agySec ? "cache" : "none" };
  // v2.5.0 (#8): a requested online refresh that failed (or was skipped for lack of a repository) is reported honestly —
  // never a silent success. The local evidence and any saved catalog copy still apply for this pass.
  const remoteFailed = network && !rmv.ok && !(rmv.skipped && rmv.error === "disabled under tests");
  return { ok: !remoteFailed, ...(remoteFailed ? { error: `Online model catalog: ${String(rmv.error || "failed").slice(0, 160)}` } : {}), added: diffCatalog(before, catalog), updatedDefaults, sources, catalog, fetchedAt: t, overlay, discovery: raw, providers, notices, cacheWrite, ledger };
}

/** v2.5.0: installed CLI versions from a discovery result ({ clis: { claude: { version } } }), normalized semvers only. */
export function cliVersionsOf(discovery) {
  const out = {};
  for (const [cli, c] of Object.entries(discovery?.clis || {})) {
    const m = /(\d{1,6})\.(\d{1,6})\.(\d{1,6})/.exec(String(c?.version ?? ""));
    if (m) out[cli] = `${Number(m[1])}.${Number(m[2])}.${Number(m[3])}`;
  }
  return out;
}

/**
 * v2.5.0: pure — the deduplicated notice ledger. A seat newly promoted to a model ("New models ready: Opus 5.6") or a pinned
 * seat with a newer same-family model ("Opus 5.6 available") is announced ONCE (`<seat>:<kind>:<model>` keys), and the
 * accepted default per seat is remembered for the resolver's last-accepted step. -> { ledger, notices }
 */
export function announceModels(prevLedger, providers) {
  const announced = [...(prevLedger?.announced || [])];
  const seen = new Set(announced);
  const accepted = { ...(prevLedger?.accepted || {}) };
  const notices = [];
  for (const id of CATALOG_PROVIDERS) {
    const p = providers?.[id];
    if (!p || typeof p !== "object") continue;
    const res = p.modelResolution || {};
    if (!res.pinned && typeof p.model === "string" && p.model && isValidModelId(p.model)) accepted[id] = p.model;
    const push = (kind, model, label) => {
      const key = `${id}:${kind}:${model}`;
      if (seen.has(key)) return;
      seen.add(key); announced.push(key);
      notices.push({ seat: id, kind, model, label });
    };
    if (p.modelSource === "latest" && p.model) push("ready", p.model, String(p.label || p.model).split(" · ").pop());
    if (res.upgradeAvailable?.id) push("upgrade", res.upgradeAvailable.id, res.upgradeAvailable.label);
  }
  return { ledger: { announced: announced.slice(-ANNOUNCED_MAX), accepted }, notices };
}

/** v2.5.0: one human line for a batch of notices ("New models ready: Opus 5.6"). */
export function noticeText(notices) {
  const ready = [...new Set((notices || []).filter((n) => n.kind === "ready").map((n) => n.label))];
  const up = [...new Set((notices || []).filter((n) => n.kind === "upgrade").map((n) => n.label))];
  const parts = [];
  if (ready.length) parts.push(`New models ready: ${ready.join(", ")}`);
  if (up.length) parts.push(`${up.join(", ")} available for pinned seats`);
  return parts.join(" · ");
}

// ------------------------------------------------------------------ v2.5.0 single-flight refresh + auto-refresh timer

const SCOPE_KEYS = Object.freeze(["manual", "network", "local"]);
const normScope = (s) => Object.fromEntries(SCOPE_KEYS.map((k) => [k, s?.[k] === true]));
const covers = (a, b) => SCOPE_KEYS.every((k) => a[k] || !b[k]);
const widen = (a, b) => Object.fromEntries(SCOPE_KEYS.map((k) => [k, a[k] || b[k]]));

/**
 * Single-flight model refresh with escalation: a request covered by the running refresh shares it; a WIDER one (manual,
 * or network while a local-only pass runs) queues at most ONE follow-up, widened by every later request.
 * `runOnce(scope)` performs one refresh. -> { request(scope) -> Promise, get running(), get queued() }
 */
export function createRefreshCoordinator(runOnce) {
  let inflight = null; let inflightScope = null;
  let queued = null; let queuedPromise = null;
  const start = (scope) => {
    inflightScope = scope;
    const p = Promise.resolve().then(() => runOnce({ ...scope }));
    inflight = p;
    p.then(() => {}, () => {}).finally(() => { if (inflight === p) { inflight = null; inflightScope = null; } });
    return p;
  };
  function request(scope = {}) {
    const s = normScope(scope);
    if (!inflight) return start(s);
    if (covers(inflightScope, s)) return inflight;
    if (queuedPromise) { queued = widen(queued, s); return queuedPromise; }
    queued = s;
    queuedPromise = inflight.then(() => {}, () => {}).then(() => { const next = queued; queued = null; queuedPromise = null; return start(next); });
    return queuedPromise;
  }
  return Object.freeze({ request, get running() { return inflight ? { ...inflightScope } : null; }, get queued() { return queued ? { ...queued } : null; } });
}

/**
 * Online model auto-refresh: ONE unref'd timer, independent of the CLI auto-update timer. Each tick reads the toggles
 * (`autoRefreshModels` -> network, `autoReconcileLocal` -> local probes) and does nothing when both are off.
 */
export function startModelAutoRefresh({ request, getToggles, intervalMs = MODELS_AUTO_REFRESH_MS, firstDelayMs = MODELS_AUTO_FIRST_DELAY_MS } = {}) {
  let timer = null; let stopped = false;
  const every = Number.isFinite(intervalMs) && intervalMs >= 1000 ? intervalMs : MODELS_AUTO_REFRESH_MS;
  const tick = () => {
    if (stopped) return;
    let t = {};
    try { t = getToggles?.() || {}; } catch { t = {}; }
    const network = t.autoRefreshModels !== false; const local = t.autoReconcileLocal !== false;
    if (network || local) Promise.resolve().then(() => request({ network, local })).catch(() => {});
    if (!stopped) { timer = setTimeout(tick, every); timer.unref?.(); }
  };
  timer = setTimeout(tick, Math.max(0, Number(firstDelayMs) || 0));
  timer.unref?.();
  return Object.freeze({ stop() { stopped = true; if (timer) clearTimeout(timer); timer = null; }, get running() { return !stopped; } });
}

/**
 * v2.5.0 (#13): is `toModel` a strictly newer, same-family model the seat's installed CLI can REALLY run right now?
 * Uses the live resolver evidence only: the overlay's `agy models` / Codex models_cache.json listings and the installed
 * CLI versions from discovery (`cliVersionsOf()`). No fabricated version or evidence: an unknown claude version fails a
 * `minCliVersion` gate, an `agy models` listing without `toModel`'s final id rejects it.
 */
export function isFamilyUpgrade(overlay, seat, fromModel, toModel, { cliVersions = {}, suppressed = [], now = Date.now() } = {}) {
  if (typeof toModel !== "string" || !isValidModelId(toModel) || toModel === fromModel) return false;
  const list = seatCatalog(overlay)[seat === "fable" ? "claude" : seat] || [];
  const a = list.find((x) => x.id === fromModel) || { id: fromModel };
  const b = list.find((x) => x.id === toModel);
  if (!b) return false;
  const r = resolveSeatModel({ seat, catalog: { [seat]: [a, b] }, modelPins: { [seat]: fromModel }, builtins: { [seat]: fromModel }, cliVersions: cliVersions || {}, cliEvidence: overlay?.evidence || {}, suppressed, now });
  return r.upgradeAvailable?.id === toModel;
}

/**
 * v2.5.0 (#23): the honest verification evidence for ONE seat's resolved model, for Settings › CLI & Model Updates:
 *   "live"        - a fresh live listing (`agy models` final id, Codex models_cache.json) or the installed claude version
 *                   (meets the model's `minCliVersion`) proves it runs;
 *   "cached"      - only an older (stale) live listing shows it;
 *   "catalog"     - no live evidence either way (built-in / models.json only);
 *   "unavailable" - no model, a pin flagged `pinUnavailable`, or fresh live evidence shows it is NOT runnable.
 */
export function seatModelEvidence({ seat, model, resolution = null, overlay = null, cliVersions = {}, effort = null, now = Date.now() } = {}) {
  if (typeof model !== "string" || !model || resolution?.unavailable || resolution?.pinUnavailable) return "unavailable";
  const cli = seatToCli(seat);
  const ev = overlay?.evidence || {};
  if (cli === "agy") {
    const a = ev.agy;
    if (!a) return "catalog";
    const listed = agyListsModel(a, model, effort);
    if (agyFresh(a, now)) return listed ? "live" : "unavailable";
    return listed ? "cached" : "catalog";
  }
  if (seat === "codex") {
    const ids = new Set((ev.codex?.models || []).map((m) => m?.id));
    if (!ids.size) return "catalog";
    return ids.has(model) ? "live" : "unavailable";
  }
  if (cli === "claude") {
    const v = cliVersions?.claude;
    if (!v) return "catalog";
    const entry = (seatCatalog(overlay).claude || []).find((x) => x.id === model);
    const min = entry?.minCliVersion || BUILTIN_MODEL_META.claude?.[model]?.minCliVersion || null;
    return !min || compareSemver(v, min) >= 0 ? "live" : "unavailable";
  }
  return "catalog";
}
