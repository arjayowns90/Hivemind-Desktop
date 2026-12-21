// v2.0.0 Phase 3C: isolated multi-account store (Pillar #13). Zero dependencies, Node built-ins only.
//
// Rules (council ToS + isolation):
//  - Every account owns its OWN config directory, surfaced to the CLI through the provider's config-dir env var.
//    We never rotate a single shared global CLI login.
//  - Selection is explicit/manual. autoRotate is locked off unless the user opts in per provider AND sets
//    tosAcknowledged: true. Nothing here ever silently rotates accounts to dodge rate limits.
//  - accounts.json stores metadata only: { id, provider, label, configDir, active, createdAt }.
//    API keys, tokens and passwords are never accepted, read or written.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { isUncPath } from "./local_open.mjs";

export const ACCOUNT_ENV_VARS = Object.freeze({
  claude: "CLAUDE_CONFIG_DIR",
  codex: "CODEX_HOME",
  opencode: "XDG_CONFIG_HOME",
  cursor: "CURSOR_CONFIG_DIR",
  grok: "GROK_CONFIG_DIR",
  agy: "ANTIGRAVITY_HOME",
});

export const ACCOUNT_PROVIDERS = Object.freeze(Object.keys(ACCOUNT_ENV_VARS));
export const ACCOUNT_LABEL_MAX = 40;
export const ACCOUNTS_FILE = "accounts.json";
const RECORD_KEYS = ["id", "provider", "label", "configDir", "active", "createdAt"];

function badRequest(msg) {
  const e = new Error(msg);
  e.status = 400;
  return e;
}

export function isValidProvider(p) {
  return typeof p === "string" && Object.prototype.hasOwnProperty.call(ACCOUNT_ENV_VARS, p);
}

function normalizeConfigDir(dir) {
  if (typeof dir !== "string" || !dir.trim()) throw badRequest("configDir is required");
  const raw = dir.trim();
  if (isUncPath(raw)) throw badRequest("configDir must be a local folder (UNC/network paths are not allowed)");
  if (raw.includes("\0")) throw badRequest("configDir contains an invalid character");
  if (!path.isAbsolute(raw)) throw badRequest("configDir must be an absolute path");
  return path.resolve(raw);
}

/** Comparison key: case-insensitive on Windows, trailing separators ignored. */
function dirKey(dir) {
  const n = path.resolve(dir).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? n.toLowerCase() : n;
}

function cleanLabel(label, provider) {
  const s = typeof label === "string" ? label.replace(/[\u0000-\u001f\u007f]/g, " ").trim().replace(/\s+/g, " ") : "";
  return (s || provider).slice(0, ACCOUNT_LABEL_MAX);
}

/** Only metadata survives; anything else (tokens, keys, passwords) is dropped. */
function sanitizeRecord(r) {
  if (!r || typeof r !== "object" || !isValidProvider(r.provider)) return null;
  if (typeof r.id !== "string" || !r.id) return null;
  if (typeof r.configDir !== "string" || !r.configDir || isUncPath(r.configDir)) return null;
  return {
    id: r.id,
    provider: r.provider,
    label: cleanLabel(r.label, r.provider),
    configDir: r.configDir,
    active: r.active === true,
    createdAt: Number.isFinite(r.createdAt) ? r.createdAt : 0,
  };
}

function sanitizePolicy(p) {
  const out = {};
  for (const prov of ACCOUNT_PROVIDERS) {
    const v = p && typeof p === "object" ? p[prov] : null;
    const ack = !!(v && v.tosAcknowledged === true);
    out[prov] = { autoRotate: !!(v && v.autoRotate === true && ack), tosAcknowledged: ack };
  }
  return out;
}

function atomicWriteJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
}

export function createAccountStore({ dataDir, now = Date.now } = {}) {
  if (typeof dataDir !== "string" || !dataDir) throw new Error("dataDir is required");
  const file = path.join(dataDir, ACCOUNTS_FILE);
  let accounts = [];
  let policy = sanitizePolicy(null);

  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (parsed && Array.isArray(parsed.accounts)) accounts = parsed.accounts.map(sanitizeRecord).filter(Boolean);
    policy = sanitizePolicy(parsed && parsed.policy);
  } catch {}

  const persist = () => atomicWriteJson(file, {
    version: 1,
    accounts: accounts.map((a) => Object.fromEntries(RECORD_KEYS.map((k) => [k, a[k]]))),
    policy,
  });
  const clone = (a) => (a ? { ...a } : null);

  function add({ provider, label, configDir } = {}) {
    if (!isValidProvider(provider)) throw badRequest(`unknown provider: ${String(provider)}`);
    const dir = normalizeConfigDir(configDir);
    const key = dirKey(dir);
    if (accounts.some((a) => a.provider === provider && dirKey(a.configDir) === key)) {
      throw badRequest("another account for this provider already uses that configDir");
    }
    const rec = {
      id: crypto.randomUUID(),
      provider,
      label: cleanLabel(label, provider),
      configDir: dir,
      active: !accounts.some((a) => a.provider === provider),
      createdAt: now(),
    };
    accounts.push(rec);
    persist();
    return clone(rec);
  }

  function remove(id) {
    const idx = accounts.findIndex((a) => a.id === id);
    if (idx < 0) return false;
    const [gone] = accounts.splice(idx, 1);
    // Never auto-promote another account: the user picks the next active one explicitly.
    usage.delete(gone.id); // v2.4.2 R2-M9: a removed account leaves no stale usage / cooldown entry behind
    persist();
    return true;
  }

  function list({ provider } = {}) {
    return accounts.filter((a) => !provider || a.provider === provider).map(clone);
  }

  function getActive(provider) {
    return clone(accounts.find((a) => a.provider === provider && a.active) || null);
  }

  function setActive(provider, id) {
    if (!isValidProvider(provider)) throw badRequest(`unknown provider: ${String(provider)}`);
    const target = accounts.find((a) => a.id === id && a.provider === provider);
    if (!target) throw badRequest("account not found for this provider");
    for (const a of accounts) if (a.provider === provider) a.active = a.id === id;
    persist();
    return clone(target);
  }

  function getPolicy(provider) {
    if (!isValidProvider(provider)) throw badRequest(`unknown provider: ${String(provider)}`);
    return { ...policy[provider] };
  }

  /** Explicit per-provider opt-in. autoRotate stays false unless tosAcknowledged === true. */
  function setPolicy(provider, { autoRotate = false, tosAcknowledged = false } = {}) {
    if (!isValidProvider(provider)) throw badRequest(`unknown provider: ${String(provider)}`);
    if (autoRotate === true && tosAcknowledged !== true) {
      throw badRequest("autoRotate requires tosAcknowledged: true for this provider");
    }
    policy[provider] = { autoRotate: autoRotate === true, tosAcknowledged: tosAcknowledged === true };
    persist();
    return { ...policy[provider] };
  }

  // v2.4 Wave C2: in-memory per-account usage (never persisted, never a token): run counts, the last reported
  // usage percentages and a cooldown after a provider rate-limit reply. Feeds pickAccount() headroom only.
  const usage = new Map();
  function noteUsage(id, { limited = false, weeklyPct, fiveHourPct, at = now() } = {}) {
    if (!accounts.some((a) => a.id === id)) return null;
    const u = usage.get(id) || { runs: 0, weeklyPct: null, fiveHourPct: null, limitedUntil: 0, lastRunAt: 0 };
    u.runs += 1; u.lastRunAt = at;
    if (limited === true) u.limitedUntil = at + ACCOUNT_LIMIT_COOLDOWN_MS;
    const w = finitePct(weeklyPct); const f = finitePct(fiveHourPct);
    if (w != null) u.weeklyPct = w;
    if (f != null) u.fiveHourPct = f;
    usage.set(id, u);
    return { ...u };
  }
  const usageMap = () => Object.fromEntries([...usage].map(([id, u]) => [id, { ...u }]));

  /** Store-bound variant: envForAccount(providerId, account[, baseEnv]) or the legacy envForAccount(account, baseEnv). */
  function envForAccountBound(a, b, c) {
    if (typeof a === "string") {
      if (!b || b.provider !== a) throw badRequest("account does not belong to this provider");
      return envForAccount(b, c || {});
    }
    return envForAccount(a, b || {});
  }

  return { file, add, remove, list, getActive, setActive, getPolicy, setPolicy, envForAccount: envForAccountBound, noteUsage, usage: usageMap };
}

/** v2.4 Wave C2: provider seat id (claude / fable / gclaude / local:x …) -> the account-pool provider it signs in with. */
export const SEAT_ACCOUNT_PROVIDER = Object.freeze({
  claude: "claude", fable: "claude", codex: "codex", gclaude: "agy", gemini: "agy", agy: "agy",
  opencode: "opencode", cursor: "cursor", grok: "grok",
});
export function accountProviderFor(providerId) {
  const base = String(providerId ?? "").split(":")[0].toLowerCase();
  return Object.prototype.hasOwnProperty.call(SEAT_ACCOUNT_PROVIDER, base) ? SEAT_ACCOUNT_PROVIDER[base] : null;
}
/** A rate-limited account sits out this long before pickAccount() considers it again. */
export const ACCOUNT_LIMIT_COOLDOWN_MS = 30 * 60 * 1000;

/** Headroom 0..100 = 100 minus the highest known usage percentage (unknown usage counts as full headroom). */
export function accountHeadroom(u) {
  const pcts = [u?.weeklyPct, u?.fiveHourPct].map(finitePct).filter((v) => v != null);
  return 100 - (pcts.length ? Math.max(...pcts) : 0);
}

/**
 * v2.4 Wave C2: the eligible account with the most headroom (rate-limited accounts in cooldown are skipped).
 * Ties: the primary (active) account first, then the fewest runs, then the oldest. null when none is eligible.
 */
export function pickAccount(accounts, { usage = {}, now = Date.now() } = {}) {
  const list = (Array.isArray(accounts) ? accounts : []).filter((a) => a && typeof a.id === "string" && isValidProvider(a.provider));
  const t = typeof now === "function" ? now() : now;
  const eligible = list.filter((a) => !(Number(usage?.[a.id]?.limitedUntil) > t));
  if (!eligible.length) return null;
  const score = (a) => [accountHeadroom(usage?.[a.id]), a.active ? 1 : 0, -(Number(usage?.[a.id]?.runs) || 0), -(Number(a.createdAt) || 0)];
  eligible.sort((x, y) => {
    const a = score(x); const b = score(y);
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return b[i] - a[i];
    return 0;
  });
  return { ...eligible[0] };
}

/** Shallow clone of baseEnv with the provider's isolated config-dir var set. Never mutates inputs or process.env. */
export function envForAccount(account, baseEnv = {}) {
  const env = { ...(baseEnv || {}) };
  if (!account || !isValidProvider(account.provider)) throw badRequest("invalid account");
  if (typeof account.configDir !== "string" || !account.configDir || isUncPath(account.configDir)) {
    throw badRequest("invalid account configDir");
  }
  env[ACCOUNT_ENV_VARS[account.provider]] = account.configDir;
  return env;
}

/**
 * v2.4.2 R2-M7: a usage percentage, or null when it is unknown. `null`, `undefined`, blank strings and booleans are
 * "unknown" — never coerced by Number() into a fake 0 % — and anything finite is clamped to [0, 100].
 */
export function finitePct(v) {
  if (v === null || v === undefined || typeof v === "boolean" || (typeof v === "string" && v.trim() === "")) return null;
  if (typeof v !== "number" && typeof v !== "string") return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : null;
}

/** v2.4.2 R2-M8: the ONE freshness window for usage / machine quota snapshots (every helper and route uses it). */
export const DEFAULT_USAGE_FRESHNESS_MS = 30 * 60 * 1000;

/**
 * Advisory multi-machine quota summary. Purely informational: it never selects or rotates accounts.
 * Stale machines are reported but excluded from the max/total figures.
 */
export function combineMachineQuotas(snapshots, { now = Date.now, staleMs = DEFAULT_USAGE_FRESHNESS_MS } = {}) {
  const t = now();
  const out = {};
  for (const snap of Array.isArray(snapshots) ? snapshots : []) {
    if (!snap || typeof snap !== "object" || !snap.providers || typeof snap.providers !== "object") continue;
    const updatedAt = Number(snap.updatedAt);
    const stale = !Number.isFinite(updatedAt) || t - updatedAt > staleMs;
    for (const [prov, q] of Object.entries(snap.providers)) {
      if (!q || typeof q !== "object") continue;
      const agg = (out[prov] ||= {
        maxWeeklyPct: null, maxFiveHourPct: null, totalActiveBees: 0,
        machines: [], advisory: true, freshCount: 0, staleCount: 0,
      });
      const weeklyPct = finitePct(q.weeklyPct);
      const fiveHourPct = finitePct(q.fiveHourPct);
      const bees = Number.isFinite(Number(q.activeBees)) ? Math.max(0, Math.floor(Number(q.activeBees))) : 0;
      agg.machines.push({
        machineId: String(snap.machineId ?? ""),
        label: typeof snap.label === "string" ? snap.label.slice(0, ACCOUNT_LABEL_MAX) : "",
        updatedAt: Number.isFinite(updatedAt) ? updatedAt : null,
        weeklyPct, fiveHourPct, activeBees: bees, stale,
      });
      if (stale) { agg.staleCount++; continue; }
      agg.freshCount++;
      if (weeklyPct != null) agg.maxWeeklyPct = Math.max(agg.maxWeeklyPct ?? 0, weeklyPct);
      if (fiveHourPct != null) agg.maxFiveHourPct = Math.max(agg.maxFiveHourPct ?? 0, fiveHourPct);
      agg.totalActiveBees += bees;
    }
  }
  return out;
}

// ---------------------------------------------------------------- v2.4 Wave C2: multi-machine quota snapshots
// Another Hivemind instance exports a NON-SECRET snapshot (machine id + label + per-provider usage percentages and active
// bee counts). Nothing else is accepted: no tokens, paths, account folders, chats or settings.
export const MACHINE_QUOTAS_FILE = "machine_quotas.json";
export const MACHINE_SNAPSHOT_MAX_PROVIDERS = 32;
export const MACHINE_SNAPSHOT_MAX_MACHINES = 16;
export const MACHINE_STALE_MS = DEFAULT_USAGE_FRESHNESS_MS;
const MACHINE_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;
const SNAP_PROVIDER_RE = /^[a-z][a-z0-9_-]{0,31}$/;

/** Validate + clean one snapshot; throws a 400 Error on anything that is not the exact non-secret shape. */
export function validateMachineSnapshot(raw, { now = Date.now } = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw badRequest("snapshot must be an object");
  if (typeof raw.machineId !== "string" || !MACHINE_ID_RE.test(raw.machineId)) throw badRequest("snapshot.machineId is invalid");
  if (!raw.providers || typeof raw.providers !== "object" || Array.isArray(raw.providers)) throw badRequest("snapshot.providers must be an object");
  const entries = Object.entries(raw.providers);
  if (entries.length > MACHINE_SNAPSHOT_MAX_PROVIDERS) throw badRequest("snapshot has too many providers");
  const providers = {};
  for (const [id, q] of entries) {
    if (!SNAP_PROVIDER_RE.test(id) || !q || typeof q !== "object" || Array.isArray(q)) throw badRequest(`snapshot provider ${String(id).slice(0, 32)} is invalid`);
    const bees = Number(q.activeBees);
    providers[id] = {
      weeklyPct: finitePct(q.weeklyPct), fiveHourPct: finitePct(q.fiveHourPct),
      activeBees: Number.isFinite(bees) ? Math.max(0, Math.min(1000, Math.floor(bees))) : 0,
    };
  }
  const t = now();
  const at = Number(raw.updatedAt);
  return {
    machineId: raw.machineId,
    label: cleanLabel(raw.label, "Machine"),
    updatedAt: Number.isFinite(at) && at > 0 ? Math.min(at, t) : t,
    providers,
  };
}

/** Remote snapshots (imported or pulled) + this machine's own stable random id. */
export function createMachineQuotaStore({ dataDir, now = Date.now } = {}) {
  if (typeof dataDir !== "string" || !dataDir) throw new Error("dataDir is required");
  const file = path.join(dataDir, MACHINE_QUOTAS_FILE);
  let localId = null; let machines = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (typeof parsed?.localMachineId === "string" && MACHINE_ID_RE.test(parsed.localMachineId)) localId = parsed.localMachineId;
    for (const m of Array.isArray(parsed?.machines) ? parsed.machines : []) {
      try { machines.push({ ...validateMachineSnapshot(m, { now }), source: m.source === "peer" ? "peer" : "import", ...(typeof m.peerUrl === "string" ? { peerUrl: m.peerUrl.slice(0, 300) } : {}) }); } catch { /* drop a corrupt entry */ }
    }
  } catch { /* first run */ }
  const persist = () => atomicWriteJson(file, { version: 1, localMachineId: localId, machines });
  if (!localId) { localId = `m_${crypto.randomBytes(9).toString("base64url")}`; try { persist(); } catch { /* read-only data dir: id stays in memory */ } }

  function upsert(raw, { source = "import", peerUrl = null } = {}) {
    const snap = validateMachineSnapshot(raw, { now });
    if (snap.machineId === localId) throw badRequest("that snapshot came from this machine");
    const rec = { ...snap, source: source === "peer" ? "peer" : "import", ...(peerUrl ? { peerUrl: String(peerUrl).slice(0, 300) } : {}) };
    // v2.4.2 R2-M8: monotonic — an older snapshot of a machine never overwrites a newer one already pooled.
    const existing = machines.find((m) => m.machineId === snap.machineId);
    if (existing && !(snap.updatedAt >= existing.updatedAt)) return { ...existing, providers: { ...existing.providers }, ignoredOlder: true };
    const rest = machines.filter((m) => m.machineId !== snap.machineId);
    if (rest.length >= MACHINE_SNAPSHOT_MAX_MACHINES) throw badRequest(`at most ${MACHINE_SNAPSHOT_MAX_MACHINES} other machines can be pooled`);
    machines = [...rest, rec];
    persist();
    return { ...rec };
  }
  function remove(machineId) {
    const before = machines.length;
    machines = machines.filter((m) => m.machineId !== machineId);
    if (machines.length === before) return false;
    persist();
    return true;
  }
  const list = () => machines.map((m) => ({ ...m, providers: { ...m.providers } }));
  return { file, localMachineId: () => localId, upsert, remove, list };
}
