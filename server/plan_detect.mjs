// v1.2.29 Model Plan / Subscription Tier detection (shown in the Live Usage + Model Controls hover tooltips).
//  - Claude / Fable: ONLY `claudeAiOauth.subscriptionType` + `claudeAiOauth.rateLimitTier` from the Claude CLI
//    credentials file. Tokens are never copied, logged, cached, returned or serialized: the parsed object is dropped
//    at once and parse errors (which can quote file text) are swallowed without their message.
//    v2.10.0: every place Claude Code may keep its sign-in is a candidate; the file whose token is in use decides.
//  - Codex: the live `plan_type` of the last usage read, else ONLY `plan_type` from the newest `rate_limits` entry of the newest session rollouts (bounded tail read).
//  - Local servers, BYOK harnesses and the remaining seats get an honest default label; settings.planLabels wins.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { inspectClaudeOauthCreds } from "./claude_oauth_usage.mjs";
import { planWord as word } from "./codex_oauth_usage.mjs"; // a short safe word ("max", "team_plus") or "" - never a free-form internal string
import { PROVIDER_CATALOG } from "./discovery.mjs";

export const PLAN_LABEL_MAX = 40;
const TAIL_BYTES = 256 * 1024; // per session file: giant rollouts stay instant
const MAX_SESSION_FILES = 8; // newest files checked for a plan_type
const CLAUDE_SEATS = ["claude", "fable"];
const LOCAL_LABEL = "Local (Free)";

export const DEFAULT_PLAN_PATHS = Object.freeze({
  claudeCredsPath: path.join(os.homedir(), ".claude", ".credentials.json"),
  codexSessionsDir: path.join(os.homedir(), ".codex", "sessions"),
});

const titleCase = (w) => w.split(/[_ -]+/).filter(Boolean).map((s) => s[0].toUpperCase() + s.slice(1)).join(" ");

/** subscriptionType + rateLimitTier -> "Claude Max (20×)" / "Claude Pro" / "Claude Team" / null (unknown). */
export function formatClaudePlan(subscriptionType, rateLimitTier) {
  const sub = word(subscriptionType);
  const tier = word(rateLimitTier);
  const mult = (tier.match(/(?:^|_)(\d{1,3})x$/) || [])[1];
  let name = sub;
  if (!name && /(^|_)max(_|$)/.test(tier)) name = "max";
  if (!name) return null;
  const base = `Claude ${{ max: "Max", pro: "Pro", team: "Team", enterprise: "Enterprise", free: "Free" }[name] || titleCase(name)}`;
  return name === "max" && mult ? `${base} (${Number(mult)}×)` : base;
}

const CODEX_PLANS = { plus: "ChatGPT Plus", pro: "ChatGPT Pro", prolite: "ChatGPT Pro Lite", team: "ChatGPT Team", business: "ChatGPT Business", enterprise: "ChatGPT Enterprise", edu: "ChatGPT Edu", free: "ChatGPT Free" };
/** Codex `plan_type` -> "ChatGPT Plus" & co. (unknown words title-cased, anything odd -> null). */
export function formatCodexPlan(planType) {
  const w = word(planType);
  if (!w) return null;
  return CODEX_PLANS[w] || `ChatGPT ${titleCase(w)}`;
}

/** Read ONLY the two non-secret plan fields from the Claude CLI credentials file. Never throws, never keeps tokens. */
export function readClaudePlanFields(credsPath) {
  if (!credsPath) return null;
  let subscriptionType = null; let rateLimitTier = null;
  try {
    const st = fs.statSync(credsPath);
    if (!st.isFile() || st.size > 1024 * 1024) return null;
    let j = JSON.parse(fs.readFileSync(credsPath, "utf8").replace(/^﻿/, ""));
    const o = j && typeof j === "object" ? j.claudeAiOauth : null;
    if (o && typeof o === "object") {
      if (typeof o.subscriptionType === "string") subscriptionType = o.subscriptionType.slice(0, 64);
      if (typeof o.rateLimitTier === "string") rateLimitTier = o.rateLimitTier.slice(0, 64);
    }
    j = null; // drop the parsed object (tokens) at once
  } catch { return null; } // never surface the error: a JSON parse message can quote file text
  return subscriptionType || rateLimitTier ? { subscriptionType, rateLimitTier } : null;
}

/**
 * Plan fields of the sign-in that is really used. `credsPaths` is in token order (claudeCredentialCandidates()) and
 * `activePath` is the file the last live usage read took its token from. That file decides, else the first one with a
 * usable token: another account's file never lends its label. Only when no token is usable (all expired) does the first
 * file that names a plan count.
 */
export function readActiveClaudePlan(credsPaths, activePath = null) {
  const paths = (Array.isArray(credsPaths) ? credsPaths : [credsPaths]).filter((p) => typeof p === "string" && p);
  const usable = (p) => inspectClaudeOauthCreds(p).state === "ok";
  const active = paths.includes(activePath) && usable(activePath) ? activePath : paths.find(usable);
  if (active) return readClaudePlanFields(active);
  for (const p of paths) { const f = readClaudePlanFields(p); if (f) return f; }
  return null;
}

/** Newest `.jsonl` rollouts under <sessions>/YYYY/MM/DD (newest day folders first), at most `limit` files. */
function newestSessionFiles(dir, limit = MAX_SESSION_FILES) {
  const desc = (d) => { try { return fs.readdirSync(d).sort().reverse(); } catch { return []; } };
  const out = [];
  for (const y of desc(dir)) {
    for (const m of desc(path.join(dir, y))) {
      for (const d of desc(path.join(dir, y, m))) {
        const day = path.join(dir, y, m, d);
        const files = desc(day).filter((f) => f.endsWith(".jsonl"))
          .map((f) => { try { return { p: path.join(day, f), t: fs.statSync(path.join(day, f)).mtimeMs }; } catch { return null; } })
          .filter(Boolean).sort((a, b) => b.t - a.t);
        for (const f of files) { out.push(f.p); if (out.length >= limit) return out; }
      }
    }
  }
  // flat layout fallback (files directly in the sessions folder)
  if (!out.length) for (const f of desc(dir).filter((x) => x.endsWith(".jsonl")).slice(0, limit)) out.push(path.join(dir, f));
  return out;
}

/** Last `bytes` of a file as UTF-8 (the first, possibly partial, line is dropped when the file was cut). */
function tailText(file, bytes = TAIL_BYTES) {
  let fd = null;
  try {
    fd = fs.openSync(file, "r");
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, bytes);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    const s = buf.toString("utf8");
    return size > len ? s.slice(s.indexOf("\n") + 1) : s;
  } catch { return ""; } finally { if (fd != null) try { fs.closeSync(fd); } catch { /* closed */ } }
}

/** ONLY the newest `plan_type` from a rollout's `rate_limits` entries (null when none). Never throws. */
export function readCodexPlanType(sessionsDir, { tailBytes = TAIL_BYTES } = {}) {
  if (!sessionsDir) return null;
  for (const file of newestSessionFiles(sessionsDir)) {
    const lines = tailText(file, tailBytes).split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (!line.includes("\"plan_type\"")) continue;
      let ev; try { ev = JSON.parse(line); } catch { continue; }
      const pl = ev?.payload;
      const t = pl?.rate_limits?.plan_type ?? pl?.info?.rate_limits?.plan_type ?? ev?.rate_limits?.plan_type ?? pl?.plan_type;
      const w = word(t);
      if (w) return w;
    }
  }
  return null;
}

/**
 * settings.planLabels - { <catalog seat id>: "<custom label>" }. Keys must be catalog seats (never __proto__ & co.);
 * values are stripped of control / format characters, whitespace-collapsed, <= 40 chars; "" / null removes a label.
 * strict: anything invalid throws (PATCH /api/settings -> 400); lenient (loading a saved state): it is dropped.
 */
export function normalizePlanLabels(v, { strict = false } = {}) {
  const fail = (msg) => { if (strict) throw new Error(msg); };
  if (v == null) return {};
  if (typeof v !== "object" || Array.isArray(v) || ![Object.prototype, null].includes(Object.getPrototypeOf(v))) { fail("planLabels must be an object of { seat: label }"); return {}; }
  const out = {};
  for (const k of Object.keys(v)) {
    if (!Object.hasOwn(PROVIDER_CATALOG, k)) { fail(`planLabels: unknown seat '${String(k).replace(/[^\w-]/g, "").slice(0, 32)}'`); continue; }
    const x = v[k];
    if (x === "" || x === null) continue;
    if (typeof x !== "string") { fail(`planLabels.${k}: must be a string`); continue; }
    const clean = x.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, "").replace(/\s+/g, " ").trim();
    if (!clean) continue;
    if (clean.length > PLAN_LABEL_MAX) { fail(`planLabels.${k}: at most ${PLAN_LABEL_MAX} characters`); continue; }
    out[k] = clean;
  }
  return out;
}

/** Honest default label for a seat (no detection). */
export function defaultPlanLabel(id, provider = null) {
  const cat = Object.hasOwn(PROVIDER_CATALOG, id) ? PROVIDER_CATALOG[id] : null;
  if (provider?.tier === "local" || cat?.tier === "local" || cat?.local) return LOCAL_LABEL;
  if (CLAUDE_SEATS.includes(id)) return "Claude Account";
  if (id === "codex") return "ChatGPT Account";
  if (id === "gclaude" || id === "gemini") return "Antigravity Subscription";
  if (id === "copilot") return "GitHub Copilot";
  if (id === "qwen") return "Free / OAuth";
  if (cat?.requiresApiKey) return "API Key";
  return null;
}

/**
 * detectProviderPlans({ claudeCredsPath, codexSessionsDir, providers, keys, overrides, live })
 *  claudeCredsPath: one file or the candidates in token order. live: telemetry.livePlans() = { codexPlanType, claudeCredsPath }.
 *  Codex: override -> live plan type -> newest rollout -> default.
 *  providers: ids array or { id: provider } map (tier "local" -> Local (Free)); keys: { id: true } when a BYOK seat has a
 *  key configured; overrides: settings.planLabels. Returns { <id>: { label, source: "override" | "detected" | "default" } }.
 */
export function detectProviderPlans({ claudeCredsPath = DEFAULT_PLAN_PATHS.claudeCredsPath, codexSessionsDir = DEFAULT_PLAN_PATHS.codexSessionsDir, providers = Object.keys(PROVIDER_CATALOG), keys = {}, overrides = {}, live = null } = {}) {
  const list = Array.isArray(providers) ? providers.map((id) => [id, null]) : Object.entries(providers || {});
  const ov = normalizePlanLabels(overrides);
  let claude; let codex; // read lazily, once
  const claudeLabel = () => { if (claude === undefined) { const f = readActiveClaudePlan(claudeCredsPath, live?.claudeCredsPath); claude = f ? formatClaudePlan(f.subscriptionType, f.rateLimitTier) : null; } return claude; };
  const codexLabel = () => { if (codex === undefined) codex = formatCodexPlan(live?.codexPlanType) || formatCodexPlan(readCodexPlanType(codexSessionsDir)); return codex; };
  const out = {};
  for (const [id, p] of list) {
    if (typeof id !== "string" || !id || id === "__proto__") continue;
    const cat = Object.hasOwn(PROVIDER_CATALOG, id) ? PROVIDER_CATALOG[id] : null;
    if (Object.hasOwn(ov, id)) { out[id] = { label: ov[id], source: "override" }; continue; }
    let label = null; let source = "default";
    if (CLAUDE_SEATS.includes(id)) { label = claudeLabel(); if (label) source = "detected"; }
    else if (id === "codex") { label = codexLabel(); if (label) source = "detected"; }
    else if (p?.tier !== "local" && !cat?.local && (cat?.requiresApiKey || p?.requiresApiKey)) {
      const hasKey = keys?.[id] === true || (p ? p.configured === true && p.needsApiKey !== true : false);
      label = hasKey ? "API Key (Pay-as-you-go)" : "API Key";
      source = hasKey ? "detected" : "default";
    }
    if (!label) label = defaultPlanLabel(id, p);
    if (label) out[id] = { label, source };
  }
  return out;
}
