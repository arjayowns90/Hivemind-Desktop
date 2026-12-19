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
    void gone;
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

  return { file, add, remove, list, getActive, setActive, getPolicy, setPolicy, envForAccount };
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

function finitePct(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : null;
}

/**
 * Advisory multi-machine quota summary. Purely informational: it never selects or rotates accounts.
 * Stale machines are reported but excluded from the max/total figures.
 */
export function combineMachineQuotas(snapshots, { now = Date.now, staleMs = 5 * 60 * 1000 } = {}) {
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
