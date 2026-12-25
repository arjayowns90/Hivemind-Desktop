// v1.3.2 live Codex / ChatGPT Plus usage read (zero token burn): the same read-only usage endpoint the Codex app uses,
// authorised with the Codex CLI OAuth access token (~/.codex/auth.json). Credentials are discovered generically:
//  - $CODEX_HOME/auth.json, ~/.codex/auth.json (plain files only, bounded size).
//  - The token is read on demand, kept only in a local variable for the one request, and NEVER logged, returned,
//    cached, serialised, rewritten, or put into an error message.
//  - 5 s timeout (AbortController). Any failure returns { ok: false, error } with a short generic reason, and telemetry
//    falls back to the local ~/.codex/sessions/*.jsonl rollouts and codex_rate_limits.json.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
export const CODEX_USAGE_TIMEOUT_MS = 5_000;

const MAX_AUTH_BYTES = 64 * 1024;

/** Every place Codex CLI may keep its auth.json file, most specific first, de-duplicated. */
export function codexCredentialCandidates({ env = process.env, home = os.homedir(), platform = process.platform } = {}) {
  const out = [];
  const add = (...parts) => { if (parts.every((x) => typeof x === "string" && x)) out.push(path.join(...parts)); };
  if (env.CODEX_HOME) add(env.CODEX_HOME, "auth.json");
  add(home, ".codex", "auth.json");
  const seen = new Set();
  return out.filter((p) => { const k = platform === "win32" ? p.toLowerCase() : p; if (seen.has(k)) return false; seen.add(k); return true; });
}

/** Decode JWT `exp` claim (seconds -> ms) if token is a JWT, else null. Never logs or returns the token. */
function jwtExpiryMs(tok) {
  try {
    const parts = String(tok).split(".");
    if (parts.length !== 3) return null;
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const pad = b64.length % 4 ? "=".repeat(4 - (b64.length % 4)) : "";
    const payload = JSON.parse(Buffer.from(b64 + pad, "base64").toString("utf8"));
    const exp = Number(payload?.exp);
    return Number.isFinite(exp) && exp > 0 ? exp * 1000 : null;
  } catch { return null; }
}

/** { state: "ok", token, accountId } | { state: "expired" } | { state: "missing" } for one auth.json file. */
export function inspectCodexAuth(authPath, nowMs = Date.now(), { json = null } = {}) {
  let raw = json;
  if (raw == null) {
    if (!authPath || typeof authPath !== "string") return { state: "missing" };
    try {
      const st = fs.statSync(authPath);
      if (!st.isFile() || st.size > MAX_AUTH_BYTES) return { state: "missing" };
      raw = fs.readFileSync(authPath, "utf8");
    } catch { return { state: "missing" }; }
  }
  let j;
  try { j = JSON.parse(String(raw).replace(/^\uFEFF/, "")); } catch { return { state: "missing" }; }
  const tokObj = j?.tokens && typeof j.tokens === "object" ? j.tokens : j;
  const tok = typeof tokObj?.access_token === "string" ? tokObj.access_token.trim() : "";
  if (!tok || tok.length > 8192 || /[\s\0]/.test(tok)) return { state: "missing" };
  const expMs = jwtExpiryMs(tok);
  if (expMs != null && expMs <= nowMs) return { state: "expired" };
  const accountId = typeof tokObj?.account_id === "string" && /^[\w-]{4,128}$/.test(tokObj.account_id.trim()) ? tokObj.account_id.trim() : null;
  return { state: "ok", token: tok, accountId };
}

export function discoverCodexOauthToken({ authPaths = [], nowMs = Date.now() } = {}) {
  let expired = false;
  for (const p of authPaths) {
    const r = inspectCodexAuth(p, nowMs);
    if (r.state === "ok") return { token: r.token, accountId: r.accountId };
    if (r.state === "expired") expired = true;
  }
  return { token: null, accountId: null, reason: expired ? "credentials expired" : "no credentials" };
}

const pathsOf = (authPath, authPaths) => [...(Array.isArray(authPaths) ? authPaths : []), ...(Array.isArray(authPath) ? authPath : authPath ? [authPath] : [])].filter((x) => typeof x === "string" && x);

function pctOf(w) {
  if (!w || typeof w !== "object") return null;
  const v = w.used_percent ?? w.used_percentage ?? w.usedPercent;
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(Math.min(100, n) * 10) / 10;
}

function resetMsOf(w, nowMs) {
  if (!w || typeof w !== "object") return null;
  const r = w.reset_at ?? w.resets_at ?? w.resetsAt;
  if (r !== null && r !== undefined && r !== "") {
    if (typeof r === "number" || /^\d+(\.\d+)?$/.test(String(r))) {
      const n = Number(r);
      if (Number.isFinite(n) && n > 0) return n < 1e12 ? n * 1000 : n;
    } else {
      const t = Date.parse(String(r));
      if (Number.isFinite(t)) return t;
    }
  }
  const after = Number(w.reset_after_seconds);
  if (Number.isFinite(after) && after > 0) return nowMs + after * 1000;
  return null;
}

/** A short safe word ("pro", "prolite", "team_plus") or "": the only form in which a plan name leaves a provider answer. */
export const planWord = (v) => (typeof v === "string" && /^[a-z0-9][a-z0-9_ -]{0,31}$/i.test(v.trim()) ? v.trim().toLowerCase() : "");

const HOUR_SEC = 3600; const DAY_SEC = 24 * HOUR_SEC;
const SLOT_KEYS = Object.freeze({ primary: ["primary_window", "primaryWindow", "primary"], secondary: ["secondary_window", "secondaryWindow", "secondary"] });

/** One slot of a rate limit: { win, isNull }. isNull = the key is there and says null; a key that is missing says nothing. */
function slotOf(rl, keys) {
  for (const k of keys) if (rl[k] && typeof rl[k] === "object") return { win: rl[k], isNull: false };
  return { win: null, isNull: keys.some((k) => Object.hasOwn(rl, k) && rl[k] === null) };
}
/** Window length in seconds, or null when the slot does not say. */
function windowSeconds(w) {
  const pos = (v) => { const n = Number(v); return v != null && v !== "" && Number.isFinite(n) && n > 0 ? n : null; };
  const min = pos(w?.window_minutes ?? w?.windowMinutes);
  return pos(w?.limit_window_seconds ?? w?.limitWindowSeconds) ?? (min != null ? min * 60 : null);
}
/** 4-6 h -> "fiveH", 6-8 days -> "weekly", any other length (a day, 30 days, ...) -> null: no bar shows it. */
function windowKind(sec) {
  if (sec >= 4 * HOUR_SEC && sec <= 6 * HOUR_SEC) return "fiveH";
  return sec >= 6 * DAY_SEC && sec <= 8 * DAY_SEC ? "weekly" : null;
}

/**
 * TEL-01: the ONE reader of a Codex rate limit (live answer, session rollouts, override file). A window is named by its
 * LENGTH, because a weekly-only plan (ChatGPT Pro Lite) sends the 7-day window as "primary". Position (primary = 5h,
 * secondary = weekly) counts only when neither slot carries a length.
 * -> { fiveH, weekly: window object | null, fiveHAbsent, weeklyAbsent }. Absent = the plan has no such window: its slot is
 * an explicit null while the other slot has a known length. A missing key means "unknown", never "absent".
 */
export function classifyCodexWindows(rl) {
  const out = { fiveH: null, weekly: null, fiveHAbsent: false, weeklyAbsent: false };
  if (!rl || typeof rl !== "object" || Array.isArray(rl)) return out;
  const slots = [slotOf(rl, SLOT_KEYS.primary), slotOf(rl, SLOT_KEYS.secondary)];
  const seconds = slots.map((s) => windowSeconds(s.win));
  if (seconds.every((s) => s == null)) return { ...out, fiveH: slots[0].win, weekly: slots[1].win };
  slots.forEach((slot, i) => {
    const kind = seconds[i] == null ? null : windowKind(seconds[i]);
    if (!kind || out[kind]) return;
    out[kind] = slot.win;
    if (slots[1 - i].isNull) out[kind === "weekly" ? "fiveHAbsent" : "weeklyAbsent"] = true;
  });
  return out;
}

/** Parse ChatGPT / Codex `wham/usage` response into the standard telemetry reading shape, or null. `nowMs` = when the request started. */
export function parseCodexOauthUsage(json, nowMs = Date.now()) {
  if (!json || typeof json !== "object" || Array.isArray(json)) return null;
  const c = classifyCodexWindows(json.rate_limit || json.rateLimit);
  const fiveHPct = pctOf(c.fiveH);
  const weeklyPct = pctOf(c.weekly);
  if (weeklyPct == null && fiveHPct == null) return null;
  const live = (pct, absent) => (pct != null || absent ? nowMs : 0);
  return {
    source: "codex-oauth",
    weeklyPct,
    weeklyResetsAt: weeklyPct != null ? resetMsOf(c.weekly, nowMs) : null,
    weeklyAt: weeklyPct != null ? nowMs : 0,
    weeklySource: "codex-oauth", weeklyLiveAt: live(weeklyPct, c.weeklyAbsent), weeklyAbsent: c.weeklyAbsent, weeklyAbsentAt: c.weeklyAbsent ? nowMs : 0,
    fiveHPct,
    fiveHResetsAt: fiveHPct != null ? resetMsOf(c.fiveH, nowMs) : null,
    fiveHAt: fiveHPct != null ? nowMs : 0,
    fiveHSource: "codex-oauth", fiveHLiveAt: live(fiveHPct, c.fiveHAbsent), fiveHAbsent: c.fiveHAbsent, fiveHAbsentAt: c.fiveHAbsent ? nowMs : 0,
    planType: planWord(json.plan_type ?? json.planType) || null,
    at: nowMs,
  };
}

/** One live read-only Codex usage fetch. Resolves { ok: true, codex, at } or { ok: false, error }. Never rejects. `at` = the start of the request: whatever a CLI reported after that is newer. */
export async function fetchCodexOauthUsage({ authPath, authPaths, fetchImpl = globalThis.fetch, timeoutMs = CODEX_USAGE_TIMEOUT_MS, now = () => Date.now() } = {}) {
  if (typeof fetchImpl !== "function") return { ok: false, error: "fetch unavailable" };
  const found = discoverCodexOauthToken({ authPaths: pathsOf(authPath, authPaths), nowMs: now() });
  if (!found.token) return { ok: false, error: found.reason || "no credentials" };
  const startedAt = now();
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs); timer.unref?.();
  try {
    const res = await fetchImpl(CODEX_USAGE_URL, {
      method: "GET",
      headers: {
        authorization: `Bearer ${found.token}`,
        accept: "application/json",
        "user-agent": "hivemind-desktop",
        ...(found.accountId ? { "ChatGPT-Account-Id": found.accountId } : {}),
      },
      signal: ctl.signal,
    });
    if (!res || !res.ok) return { ok: false, error: `HTTP ${Number(res?.status) || 0}` };
    let body;
    try { body = await res.json(); } catch { return { ok: false, error: "unexpected response" }; }
    const codex = parseCodexOauthUsage(body, startedAt);
    return codex ? { ok: true, codex, at: startedAt } : { ok: false, error: "unexpected response" };
  } catch (e) {
    return { ok: false, error: e?.name === "AbortError" || ctl.signal.aborted ? "timeout" : "offline" };
  } finally { clearTimeout(timer); }
}

/** TTL cache + single flight around fetchCodexOauthUsage. A forced read waits out the 10 s gap only after a success or HTTP 429, so a Refresh right after signing in again works at once. */
export function createCodexOauthUsageCache({ authPath, authPaths, fetchImpl, timeoutMs, ttlMs = 60_000, minGapMs = 10_000, now = () => Date.now() } = {}) {
  let last = null; let lastAt = 0; let inflight = null;
  const any = pathsOf(authPath, authPaths).length > 0;
  return {
    async get({ force = false } = {}) {
      if (!any) return null;
      const age = now() - lastAt;
      const gapHolds = age < minGapMs && (last?.ok || last?.error === "HTTP 429");
      if (last && (force ? gapHolds : age < Math.max(minGapMs, ttlMs))) return last;
      if (!inflight) {
        inflight = fetchCodexOauthUsage({ authPath, authPaths, fetchImpl, timeoutMs, now })
          .then((r) => { last = r; lastAt = now(); return r; })
          .finally(() => { inflight = null; });
      }
      return inflight;
    },
    peek: () => last,
  };
}
