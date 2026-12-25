// Live usage & quota reader. Zero browser automation.
//  - Google Claude (3p-weekly / 3p-5h) + Google Gemini (gemini-weekly / gemini-5h) via official `agy usage --json`.
//  - Claude CLI rate-limit file (written by Claude CLI status/stream hooks) and Codex CLI session rollouts / override file.
//  - Computes per-provider weekly pace line (100 % / 168 h = 0.5952 %/h), 5h utilization and reset timestamps.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execHidden } from "./subprocess.mjs";
import { createOauthUsageCache } from "./claude_oauth_usage.mjs";
import { classifyCodexWindows, createCodexOauthUsageCache } from "./codex_oauth_usage.mjs";

const RENAME_RETRY_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);
const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
const sleepSync = (ms) => Atomics.wait(sleepBuf, 0, 0, ms);

/** Windows-safe fs.renameSync with bounded retry on EBUSY / EPERM / EACCES. */
export function renameSyncWithRetry(src, dst, { retries = 10, delayMs = 25, renameImpl = fs.renameSync, sleepImpl = sleepSync } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      renameImpl(src, dst);
      return attempt;
    } catch (e) {
      if (!RENAME_RETRY_CODES.has(e?.code) || attempt > retries) throw e;
      sleepImpl(delayMs);
    }
  }
}

export const WEEK_HOURS = 168;
export const PACE_PER_HOUR = 100 / WEEK_HOURS; // 0.5952 %/h
const WEEK_MS = WEEK_HOURS * 3.6e6;
const FIVE_H_MS = 5 * 3.6e6;

const HOME = os.homedir();
export const DEFAULT_PATHS = {
  claudeRl: path.join(HOME, ".gemini", "config", "claude_rate_limits.json"),
  fableRl: path.join(HOME, ".gemini", "config", "fable_rate_limits.json"),
  codexRl: path.join(HOME, ".gemini", "config", "codex_rate_limits.json"),
  codexSessions: path.join(HOME, ".codex", "sessions"),
  browserUsage: path.join(HOME, ".gemini", "config", "hivemind_browser_usage.json"),
};

function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, "utf8").replace(/^\uFEFF/, "")); } catch { return null; }
}

export function validPct(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n <= 100 ? n : null;
}

const round1 = (n) => Math.round(n * 10) / 10;

// ---------------------------------------------------------------- agy usage --json

const AGY_BUCKET_MAP = {
  "3p-weekly": { provider: "gclaude", window: "weekly" },
  "3p-5h": { provider: "gclaude", window: "5h" },
  "gemini-weekly": { provider: "gemini", window: "weekly" },
  "gemini-5h": { provider: "gemini", window: "5h" },
};

/** Parse `agy usage --json` output (string or object) into per-bucket + per-provider readings. */
export function parseAgyUsage(input, nowMs = Date.now()) {
  let j = input;
  if (typeof input === "string") {
    const s = input.trim();
    const start = s.indexOf("{");
    if (start < 0) return { ok: false, error: "no JSON in agy output", buckets: {}, providers: {} };
    try { j = JSON.parse(s.slice(start)); } catch (e) { return { ok: false, error: `bad JSON: ${e.message}`, buckets: {}, providers: {} }; }
  }
  const groups = j?.command?.data?.groups;
  if (!Array.isArray(groups)) {
    return { ok: false, error: j?.status && j.status !== "SUCCESS" ? `agy status ${j.status}` : "no usage groups (agy not signed in?)", buckets: {}, providers: {} };
  }
  const buckets = {};
  const providers = {};
  for (const g of groups) {
    for (const b of g.buckets || []) {
      const frac = Number(b.remaining_fraction);
      if (!b.id || !Number.isFinite(frac)) continue;
      const remainingPct = round1(Math.max(0, Math.min(1, frac)) * 100);
      const usedPct = round1(100 - remainingPct);
      const resetsAt = Date.parse(b.reset_time) || null;
      buckets[b.id] = { id: b.id, group: g.name, window: b.window, usedPct, remainingPct, resetsAt, description: b.description || "" };
      const map = AGY_BUCKET_MAP[b.id];
      if (map) {
        const p = (providers[map.provider] ||= { source: "agy", at: nowMs });
        if (map.window === "weekly") Object.assign(p, { weeklyPct: usedPct, weeklyResetsAt: resetsAt, weeklyAt: nowMs, weeklySource: "agy", weeklyLiveAt: nowMs });
        else Object.assign(p, { fiveHPct: usedPct, fiveHResetsAt: resetsAt, fiveHAt: nowMs, fiveHSource: "agy", fiveHLiveAt: nowMs });
      }
    }
  }
  return { ok: Object.keys(buckets).length > 0, buckets, providers, at: nowMs };
}

/** Run the official `agy usage --json` (read-only). Never throws. The reading is dated with the start of the run. */
export function runAgyUsage(agyPath, { timeoutMs = 20_000, execImpl = execHidden, exists = fs.existsSync, now = () => Date.now() } = {}) {
  return new Promise((resolve) => {
    // Never spawn agy.exe when it is not installed (no path, or a discovered path that has since disappeared).
    if (!agyPath || (path.isAbsolute(agyPath) && !exists(agyPath))) return resolve({ ok: false, error: "agy not installed", buckets: {}, providers: {} });
    const startedAt = now();
    execImpl(agyPath, ["usage", "--json"], { timeout: timeoutMs, windowsHide: true, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      const parsed = parseAgyUsage(String(stdout || ""), startedAt);
      if (!parsed.ok && err) parsed.error = `${parsed.error}; ${String(err.message || err).split(/\r?\n/)[0].slice(0, 160)}`;
      resolve(parsed);
    });
  });
}

/**
 * v1.2.30: Hivemind's own browser-usage snapshot (~/.gemini/config/hivemind_browser_usage.json) for the Google seats:
 * { google_claude: { weekly_used, weekly_resets_at, weekly_at, five_h_used, five_h_resets_at, five_h_at },
 *   google_gemini: { ... } } -> { gclaude, gemini } readings (either may be absent). Used only to fill a window the
 * live `agy usage` probe did not report (agy missing / signed out / timed out). Never throws.
 */
export function readBrowserUsage(filePath) {
  const j = filePath ? readJson(filePath) : null;
  if (!j || typeof j !== "object") return null;
  const ms = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? (n < 1e12 ? n * 1000 : n) : null; };
  const one = (o) => {
    if (!o || typeof o !== "object") return null;
    const weeklyPct = validPct(o.weekly_used); const fiveHPct = validPct(o.five_h_used);
    if (weeklyPct == null && fiveHPct == null) return null;
    return { source: "browser", weeklyPct, weeklyResetsAt: weeklyPct != null ? ms(o.weekly_resets_at) : null, weeklyAt: ms(o.weekly_at) || ms(o.updated_at) || 0,
      fiveHPct, fiveHResetsAt: fiveHPct != null ? ms(o.five_h_resets_at) : null, fiveHAt: ms(o.five_h_at) || ms(o.updated_at) || 0, at: ms(o.updated_at) || ms(j.updated_at) || 0 };
  };
  const out = {}; const gc = one(j.google_claude); const gm = one(j.google_gemini);
  if (gc) out.gclaude = gc; if (gm) out.gemini = gm;
  return Object.keys(out).length ? out : null;
}
/** Fill the windows an agy reading lacks from a browser reading (the live agy value always wins when present). A filled window is marked "browser" and never counts as live (TEL-01). */
export function fillFromBrowser(agyReading, browser) {
  if (!browser) return agyReading;
  const providers = { ...(agyReading?.providers || {}) };
  for (const [id, b] of Object.entries(browser)) {
    const a = providers[id] ? { ...providers[id] } : { source: "browser", at: b.at };
    if (a.weeklyPct == null && b.weeklyPct != null) Object.assign(a, { weeklyPct: b.weeklyPct, weeklyResetsAt: b.weeklyResetsAt, weeklyAt: b.weeklyAt, weeklySource: "browser", weeklyLiveAt: 0 });
    if (a.fiveHPct == null && b.fiveHPct != null) Object.assign(a, { fiveHPct: b.fiveHPct, fiveHResetsAt: b.fiveHResetsAt, fiveHAt: b.fiveHAt, fiveHSource: "browser", fiveHLiveAt: 0 });
    providers[id] = a;
  }
  return { ...(agyReading || { ok: false, buckets: {} }), providers };
}

/** Background polls reuse agy usage for 3 minutes; a manual Refresh (force: true) is always instant. */
export const AGY_USAGE_TTL_MS = 180_000;

/** TTL cache around runAgyUsage with single-flight + manual force refresh. */
export function createAgyUsageCache({ getAgyPath, ttlMs = AGY_USAGE_TTL_MS, runner = runAgyUsage } = {}) {
  let last = null; let lastAt = 0; let inflight = null;
  return {
    async get({ force = false } = {}) {
      if (!force && last && Date.now() - lastAt < ttlMs) return { ...last, cached: true };
      if (inflight) return inflight;
      inflight = (async () => {
        try {
          const r = await runner(await getAgyPath());
          last = r; lastAt = Date.now();
          return { ...r, cached: false };
        } finally { inflight = null; }
      })();
      return inflight;
    },
    peek: () => last,
  };
}

// ---------------------------------------------------------------- Claude / Codex CLI rate-limit files

/** Read a Claude CLI rate-limit JSON ({ at, model, rate_limits: { seven_day, five_hour } }). */
export function readClaudeRateLimits(filePath, expectBucket = "claude") {
  const j = readJson(filePath);
  const rl = j?.rate_limits;
  if (!rl?.seven_day && !rl?.five_hour) return null;
  const model = typeof j.model === "string" ? j.model : "";
  if (expectBucket === "fable" && model && !/fable/i.test(model)) return null;
  if (expectBucket === "claude" && model && /fable/i.test(model)) return null;
  const weeklyPct = validPct(rl.seven_day?.used_percentage);
  const fiveHPct = validPct(rl.five_hour?.used_percentage);
  if (weeklyPct == null && fiveHPct == null) return null;
  // Normalize BOTH 10-digit Unix seconds and 13-digit ms so Desktop + CLI files compare on the same scale.
  const at = toMs(j.at) || 0;
  return {
    source: "claude-cli",
    model,
    weeklyPct,
    weeklyResetsAt: toMs(rl.seven_day?.resets_at),
    weeklyAt: weeklyPct != null ? (toMs(rl.seven_day?.at) || at) : 0,
    fiveHPct,
    fiveHResetsAt: toMs(rl.five_hour?.resets_at),
    fiveHAt: fiveHPct != null ? (toMs(rl.five_hour?.at) || at) : 0,
    at,
  };
}

/** The two windows of a reading: [name, [percent key, reset key, time key]]. */
const USAGE_WINDOWS = [["weekly", ["weeklyPct", "weeklyResetsAt", "weeklyAt"]], ["fiveH", ["fiveHPct", "fiveHResetsAt", "fiveHAt"]]];

/** v1.2.34: unix seconds or ms -> ms (0 / missing / junk -> null). */
const toMs = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? (n < 1e12 ? n * 1000 : n) : null; };

/** Codex windows of one local `rate_limits` object as reading fields. `fallbackAt` dates a window without a time of its own. */
function codexLocalReading(rl, fallbackAt) {
  const c = classifyCodexWindows(rl);
  const out = {};
  for (const [win, [pK, rK, aK]] of USAGE_WINDOWS) {
    const w = c[win];
    const pct = validPct(w?.used_percentage ?? w?.used_percent);
    const at = pct != null ? (toMs(w.at) || fallbackAt) : 0;
    Object.assign(out, { [pK]: pct, [rK]: toMs(w?.resets_at), [aK]: at, [`${win}Source`]: "codex-cli", [`${win}AbsentAt`]: c[`${win}Absent`] ? fallbackAt : 0 });
  }
  return out;
}

function readCodexOverride(filePath) {
  const j = readJson(filePath);
  const rl = j?.rate_limits;
  if (!rl?.secondary && !rl?.primary) return null;
  const r = codexLocalReading(rl, toMs(j.at) || 0);
  return r.weeklyPct == null && r.fiveHPct == null ? null : r;
}

function readCodexSessions(sessionsDir) {
  const desc = (dir) => { try { return fs.readdirSync(dir).sort().reverse(); } catch { return []; } };
  for (const y of desc(sessionsDir)) {
    for (const m of desc(path.join(sessionsDir, y))) {
      for (const d of desc(path.join(sessionsDir, y, m))) {
        const dayDir = path.join(sessionsDir, y, m, d);
        const files = desc(dayDir).filter((f) => f.endsWith(".jsonl"))
          .map((f) => { try { return { f, t: fs.statSync(path.join(dayDir, f)).mtimeMs }; } catch { return null; } })
          .filter(Boolean).sort((a, b) => b.t - a.t);
        for (const { f, t } of files) {
          let lines;
          try { lines = fs.readFileSync(path.join(dayDir, f), "utf8").split("\n"); } catch { continue; }
          for (let i = lines.length - 1; i >= 0; i--) {
            if (!lines[i].includes("\"rate_limits\"")) continue;
            let ev; try { ev = JSON.parse(lines[i]); } catch { continue; }
            const rl = ev?.payload?.rate_limits;
            if (!rl?.secondary && !rl?.primary) continue;
            return codexLocalReading(rl, Date.parse(ev.timestamp) || t);
          }
        }
      }
    }
  }
  return null;
}

/** Codex: newest session rollout merged per window with the override file by pickWindowValue(). An expired override counts for nothing. */
export function readCodexRateLimits({ sessionsDir = DEFAULT_PATHS.codexSessions, overridePath = DEFAULT_PATHS.codexRl, nowMs = Date.now() } = {}) {
  const sess = readCodexSessions(sessionsDir);
  const ov = readCodexOverride(overridePath);
  if (!sess && !ov) return null;
  const out = { source: "codex-cli", at: 0 };
  for (const [win, [pK, rK, aK]] of USAGE_WINDOWS) {
    const winMs = win === "weekly" ? WEEK_MS : FIVE_H_MS;
    const s = windowOf(sess, win); let o = windowOf(ov, win);
    // v1.2.34: an override window must carry (or be able to borrow) a reset time. Without one it used to stay valid
    // forever, so a saved 100 % reading stuck on the bar with no pace marker. Now: borrow the session's reset when the
    // override was taken inside that same window, else infer at + window length; once that passes the reading is stale.
    let inferred = false;
    if (o?.pct != null && !o.resetsAt) {
      if (s?.resetsAt > nowMs && o.at > s.resetsAt - winMs) o = { ...o, resetsAt: s.resetsAt };
      else if (o.at) { o = { ...o, resetsAt: o.at + winMs }; inferred = true; }
    }
    if (o?.pct != null && !(o.resetsAt > nowMs)) o = null;
    const w = pickWindowValue(s, o, nowMs);
    putWindow(out, win, w || EMPTY_WINDOW);
    if (w?.fromB && w.pct != null && inferred) out[`${win}ResetInferred`] = true;
    out.at = Math.max(out.at, out[aK], out[`${win}AbsentAt`]);
  }
  return out.weeklyPct == null && out.fiveHPct == null ? null : out;
}

// ---------------------------------------------------------------- pace math

/** % of the weekly window elapsed, derived from the window's reset timestamp. */
export function weeklyPacePct(resetsAt, nowMs = Date.now()) {
  if (!resetsAt || resetsAt <= nowMs) return null;
  const rem = resetsAt - nowMs;
  if (rem > WEEK_MS) return null;
  return +(Math.max(0, Math.min(100, (1 - rem / WEEK_MS) * 100))).toFixed(2);
}

export function fiveHPacePct(resetsAt, nowMs = Date.now()) {
  if (!resetsAt || resetsAt <= nowMs) return null;
  const rem = resetsAt - nowMs;
  if (rem > FIVE_H_MS) return null;
  return +(Math.max(0, Math.min(100, (1 - rem / FIVE_H_MS) * 100))).toFixed(2);
}

/** v1.2.34: the next weekly reset after `nowMs` (a passed reset rolled forward by whole weeks), or null. */
export function rollWeeklyReset(resetsAt, nowMs = Date.now()) {
  if (!resetsAt || !Number.isFinite(resetsAt)) return null;
  if (resetsAt > nowMs) return resetsAt;
  return resetsAt + (Math.floor((nowMs - resetsAt) / WEEK_MS) + 1) * WEEK_MS;
}

/**
 * Expired windows: a passed 5h reset -> 0 %. v1.2.30: a passed WEEKLY reset -> 0 % too (flagged weeklyExpired, so the UI
 * shows a subtle "reset" tag until a post-reset reading arrives) instead of null, which dropped the whole bar.
 * v1.2.34: the passed weekly reset rolls forward to the next weekly boundary (was null), so the pace marker keeps drawing.
 */
export function normalizeReading(r, nowMs = Date.now()) {
  if (!r) return null;
  const out = { ...r };
  if (out.weeklyResetsAt && nowMs >= out.weeklyResetsAt) { out.weeklyPct = 0; out.weeklyResetsAt = rollWeeklyReset(out.weeklyResetsAt, nowMs); out.weeklyExpired = true; }
  if (out.fiveHResetsAt && nowMs >= out.fiveHResetsAt) { out.fiveHPct = 0; out.fiveHResetsAt = null; out.fiveHResetPassed = true; }
  if (!out.fiveHResetsAt && out.fiveHPct && out.fiveHAt && nowMs - out.fiveHAt > FIVE_H_MS) { out.fiveHPct = null; }
  return out;
}

/** Merge discovery-independent raw readings ({ agy, claude, fable, codex }) into one raw reading per provider id. */
export function collectRawReadings(readings = {}, nowMs = Date.now()) {
  const raw = {};
  if (readings.agy?.providers) Object.assign(raw, readings.agy.providers);
  // Claude Max shares one 5h window across Opus/Sonnet and Fable: both seats show the one reconciled 5h reading.
  const cl = readings.claude || null; const fb = readings.fable || null;
  const shared5h = pickWindowValue(windowOf(cl, "fiveH"), windowOf(fb, "fiveH"), nowMs);
  const share = (e) => { const r = { ...(e || { source: "claude-cli", weeklyPct: null }) }; if (shared5h) putWindow(r, "fiveH", shared5h); return r; };
  if (cl || shared5h) raw.claude = share(cl);
  if (fb || shared5h) raw.fable = share(fb);
  if (readings.codex) raw.codex = readings.codex;
  return raw;
}

// ---------------------------------------------------------------- one reconciler for every usage window (TEL-01)

const SAME_RESET_TOL_MS = 120_000;
/** A Claude stream event this much older than a live read may still be missing from it: the usage endpoint lags a little. */
export const CLI_EVENT_LAG_MS = 60_000;
/** The only readers whose word is live. A browser file, a rollout, a rate-limit file or an old cache entry never is. */
const AUTHORITATIVE_LIVE_SOURCES = new Set(["claude-oauth", "codex-oauth", "agy"]);
const EMPTY_WINDOW = Object.freeze({ pct: null, resetsAt: null, at: 0, source: "", liveAt: 0, absentAt: 0 });

/**
 * One window of a reading as { pct, resetsAt, at, source, liveAt, absentAt }, or null when the reading says nothing about it.
 *  liveAt   = start of the newest live read of this window. It survives as a floor when a newer local value wins.
 *  absentAt = when the provider said that the plan has no such window (0 = never said).
 */
function windowOf(r, win) {
  if (!r) return null;
  const pct = validPct(r[`${win}Pct`]); const absentAt = pct == null ? toMs(r[`${win}AbsentAt`]) || 0 : 0;
  if (pct == null && !absentAt) return null;
  const w = { pct, resetsAt: pct != null ? toMs(r[`${win}ResetsAt`]) : null, at: pct != null ? windowAt(r, `${win}At`) || 0 : 0,
    source: r[`${win}Source`] || r.source || "", liveAt: toMs(r[`${win}LiveAt`]) || 0, absentAt };
  // a "live" value whose window was over when it was read is no news and sets no floor
  if (w.resetsAt && w.resetsAt <= w.at && AUTHORITATIVE_LIVE_SOURCES.has(w.source)) w.liveAt = 0;
  return w;
}
/** Write one reconciled window back into a reading. */
function putWindow(out, win, w) {
  Object.assign(out, { [`${win}Pct`]: w.pct, [`${win}ResetsAt`]: w.resetsAt, [`${win}At`]: w.at, [`${win}Source`]: w.source || null, [`${win}LiveAt`]: w.liveAt, [`${win}AbsentAt`]: w.absentAt });
}

const isLiveWindow = (w) => w.liveAt > 0 && AUTHORITATIVE_LIVE_SOURCES.has(w.source);
const isUnexpiredReset = (r, nowMs) => Boolean(r && r > nowMs);

/** Which of two present values is true: "a" or "b". A full tie goes to "b". */
function winnerOf(a, b, nowMs) {
  const aActive = isUnexpiredReset(a.resetsAt, nowMs); const bActive = isUnexpiredReset(b.resetsAt, nowMs);
  // 1. a running window always beats one that is over
  if (bActive && a.resetsAt && !aActive) return "b";
  if (aActive && b.resetsAt && !bActive) return "a";
  const aLive = isLiveWindow(a); const bLive = isLiveWindow(b);
  // 2. two live reads: the newer one, up or down, even with an earlier reset (plan upgrade, provider reset)
  if (aLive && bLive) return b.at >= a.at ? "b" : "a";
  // 3. live against an older local value: live wins, unless that value is a higher Claude event the endpoint may not know yet
  if (aLive !== bLive) {
    const live = aLive ? a : b; const local = aLive ? b : a;
    if (local.at <= live.at) {
      const otherWindow = live.resetsAt && local.resetsAt && Math.abs(live.resetsAt - local.resetsAt) > SAME_RESET_TOL_MS;
      const keep = mayBeAhead(local, live.at) && local.pct > live.pct && !otherWindow;
      return keep === aLive ? "b" : "a";
    }
  }
  // 4. local values, or a local value newer than the live one: a later reset is a newer cycle; inside one window usage only
  //    goes up, so a lagging file can never claim that more is left than there is
  if (aActive && bActive) {
    if (Math.abs(a.resetsAt - b.resetsAt) > SAME_RESET_TOL_MS) return b.resetsAt > a.resetsAt ? "b" : "a";
    if (a.pct !== b.pct) return b.pct > a.pct ? "b" : "a";
    return b.at >= a.at ? "b" : "a";
  }
  // 5. a reset time is unknown: the fresher value, on a tie the higher one
  if (a.at !== b.at) return b.at > a.at ? "b" : "a";
  return b.pct >= a.pct ? "b" : "a";
}
const mayBeAhead = (w, liveAt) => w.source === "claude-cli" && liveAt - w.at < CLI_EVENT_LAG_MS;

/**
 * TEL-01: the ONE decision between two views `a` and `b` of the same usage window (files, live reads, cache, shared 5h).
 * The winner keeps its own time and source, so an old value never looks fresh to the quota gate (PST-01), while the newest
 * `liveAt` stays on it as a floor: a local or cached value measured at or before it can never come back. An `absentAt`
 * clears the value; only a newer reading brings the window back, and a local file never clears a live value that still runs.
 */
export function pickWindowValue(a, b, nowMs = Date.now()) {
  const sides = [a, b].filter(Boolean);
  if (!sides.length) return null;
  const liveAt = Math.max(...sides.map((w) => w.liveAt));
  let values = sides.filter((w) => w.pct != null);
  const absent = sides.filter((w) => w.absentAt).sort((x, y) => y.absentAt - x.absentAt)[0] || null;
  if (absent) {
    const said = AUTHORITATIVE_LIVE_SOURCES.has(absent.source);
    values = values.filter((w) => w.at > absent.absentAt || (!said && isLiveWindow(w) && !(w.resetsAt && w.resetsAt <= nowMs)));
    if (!values.length) return { ...EMPTY_WINDOW, source: absent.source, liveAt, absentAt: absent.absentAt, fromB: absent === b };
  }
  const aboveFloor = values.filter((w) => isLiveWindow(w) || w.at > liveAt || mayBeAhead(w, liveAt));
  if (aboveFloor.length) values = aboveFloor;
  const won = values.length === 1 ? values[0] : winnerOf(a, b, nowMs) === "b" ? b : a;
  // a local value without a reset time belongs to the window that is running now
  const other = won === b ? a : b;
  const resetsAt = won.resetsAt ?? (!isLiveWindow(won) && isUnexpiredReset(other?.resetsAt, nowMs) ? other.resetsAt : null);
  return { pct: won.pct, resetsAt, at: won.at, source: won.source, liveAt, absentAt: 0, fromB: won === b };
}

/**
 * v1.2.34 / v1.3.2: the current reading reconciled with the last-known (cached) one of the same provider. A window that
 * comes from the cache is flagged `<win>Cached`.
 */
export function fillFromCache(live, cached, nowMs = Date.now()) {
  if (!cached) return live || null;
  const out = live ? { ...live } : { source: cached.source || "cache" };
  for (const [win] of USAGE_WINDOWS) {
    const w = pickWindowValue(windowOf(cached, win), windowOf(live, win), nowMs);
    if (!w) continue;
    putWindow(out, win, w);
    if (!w.fromB && w.pct != null) out[`${win}Cached`] = true;
  }
  out.at = Math.max(toMs(live?.at) || 0, toMs(cached.at) || 0); // the reading as a whole never gets older (V2M-06)
  return out;
}

/**
 * When THIS window was really measured, or null when nobody knows. A reading that carries its own time for a window
 * (`fiveHAt` / `weeklyAt`, 0 = unknown) is taken at its word; only a source that stamps the whole reading once (agy)
 * falls back to its `at`. The time of this merge is never used: a last-known value must keep looking old (PST-01).
 */
const windowAt = (r, key) => (r ? toMs(key in r ? r[key] : r.at) || null : null);

/**
 * Merge discovery + raw readings into unified per-provider telemetry.
 * readings: { agy, claude, fable, codex, live } (any may be null; live = OAuth status codes for the UI). cache: { [providerId]: last-known raw reading } (v1.2.34).
 */
export function buildTelemetry({ providers = {}, readings = {}, nowMs = Date.now(), cache = null } = {}) {
  const raw = collectRawReadings(readings, nowMs);

  const out = {};
  for (const [id, p] of Object.entries(providers)) {
    const r = normalizeReading(cache ? fillFromCache(raw[id], cache[id], nowMs) : raw[id], nowMs);
    const isLocal = p.tier === "local";
    const weeklyPct = r?.weeklyPct ?? null;
    const wPace = weeklyPacePct(r?.weeklyResetsAt, nowMs);
    const fPace = fiveHPacePct(r?.fiveHResetsAt, nowMs);
    out[id] = {
      id,
      label: p.label,
      tier: p.tier,
      available: Boolean(p.available),
      costPerMTok: isLocal ? 0 : null,
      source: isLocal ? "local" : (r?.source || "none"),
      weeklyPct,
      weeklyResetsAt: r?.weeklyResetsAt ?? null,
      weeklyPacePct: wPace,
      weeklyDelta: weeklyPct != null && wPace != null ? +(weeklyPct - wPace).toFixed(2) : null,
      fiveHPct: r?.fiveHPct ?? null,
      fiveHResetsAt: r?.fiveHResetsAt ?? null,
      fiveHPacePct: fPace,
      fiveHResetPassed: Boolean(r?.fiveHResetPassed),
      weeklyResetPassed: Boolean(r?.weeklyExpired), // v1.2.30: weekly window reset, no post-reset reading yet (0 %)
      weeklyAt: weeklyPct != null ? windowAt(r, "weeklyAt") : null, // v2.6.0: per-window age for the autonomous quota gate
      fiveHAt: r?.fiveHPct != null ? windowAt(r, "fiveHAt") : null,
      // v2.10.0 (TEL-01): who measured each window, when it was last read live, and "this plan has no such window"
      weeklySource: weeklyPct != null || r?.weeklyAbsentAt ? r?.weeklySource || r?.source || null : null, weeklyLiveAt: r?.weeklyLiveAt || null,
      weeklyAbsent: weeklyPct == null && Boolean(r?.weeklyAbsentAt), weeklyAbsentAt: (weeklyPct == null && r?.weeklyAbsentAt) || null,
      fiveHSource: r?.fiveHPct != null || r?.fiveHAbsentAt ? r?.fiveHSource || r?.source || null : null, fiveHLiveAt: r?.fiveHLiveAt || null,
      fiveHAbsent: Boolean(r) && r.fiveHPct == null && Boolean(r.fiveHAbsentAt), fiveHAbsentAt: (r?.fiveHPct == null && r?.fiveHAbsentAt) || null,
      updatedAt: r?.at || r?.weeklyAt || r?.fiveHAt || null,
      ...(r?.weeklyCached || r?.fiveHCached ? { cached: true, weeklyCached: Boolean(r.weeklyCached), fiveHCached: Boolean(r.fiveHCached) } : {}), // v1.2.34 last-known value
    };
  }
  return { at: nowMs, pacePerHour: +PACE_PER_HOUR.toFixed(4), providers: out, agy: readings.agy ? { ok: readings.agy.ok, error: readings.agy.error || null, buckets: readings.agy.buckets || {}, cached: Boolean(readings.agy.cached) } : null, live: readings.live || null };
}

// ---------------------------------------------------------------- Desktop's own Claude CLI rate-limit events

const RL_PCT_KEYS = ["used_percentage", "usedPercentage", "usedPercent", "used_percent", "percent_used", "percentUsed"];

/** Map a Claude window name to "fiveH" / "weekly" (null when unknown). */
function claudeWindowOf(name) {
  const kind = String(name ?? "").toLowerCase();
  if (/five|5h|5_hour|hour/.test(kind)) return "fiveH";
  if (/seven|7d|week/.test(kind)) return "weekly";
  return null;
}

/** Percent (0..100, 1 decimal) from one window object: utilization 0..1 or 0..100, else used_percentage variants. */
function claudePctOf(o) {
  if (!o || typeof o !== "object") return null;
  let pct = null;
  const util = o.utilization ?? o.utilisation;
  if (util != null && util !== "" && Number.isFinite(Number(util))) { const u = Number(util); pct = u <= 1 ? u * 100 : u; }
  for (const k of RL_PCT_KEYS) {
    if (pct == null && o[k] != null && o[k] !== "" && Number.isFinite(Number(o[k]))) pct = Number(o[k]);
  }
  return validPct(pct == null ? null : round1(pct));
}

/** Reset time in ms from resetsAt / resets_at / reset_at / resetAt (unix seconds or ms). */
function claudeResetOf(o) {
  if (!o || typeof o !== "object") return null;
  const r = Number(o.resetsAt ?? o.resets_at ?? o.reset_at ?? o.resetAt);
  return Number.isFinite(r) && r > 0 ? (r < 1e12 ? r * 1000 : r) : null;
}

const isRejected = (status) => /rejected|exceeded/i.test(String(status || ""));

/**
 * v1.2.15: normalise one `rate_limit_event.rate_limit_info` into EVERY window it carries:
 * [{ window: "weekly" | "fiveH", pct, resetsAt (ms), status }] (weekly first; empty array when nothing usable).
 *  - Claude CLI 2.1.x: { status, rateLimitType, resetsAt, unifiedWindows: { seven_day: { utilization }, five_hour: {...} } }
 *    (also unified_windows, or an array of { rateLimitType/type/window, ... }); per-window utilization / used_percentage
 *    variants and resetsAt / resets_at / reset_at. Several weekly variants (seven_day, seven_day_opus, ...) -> highest.
 *  - Older shapes: top-level utilization / used_percentage for the window named by rateLimitType / rate_limit_type / type / window.
 *  - status "rejected" / "exceeded" -> 100 % for the named window (and for any window whose own status says so).
 */
export function parseClaudeRateLimitWindows(info) {
  if (!info || typeof info !== "object") return [];
  const named = claudeWindowOf(info.rateLimitType ?? info.rate_limit_type ?? info.type ?? info.window);
  const found = { weekly: null, fiveH: null };
  const add = (window, pct, resetsAt, status) => {
    if (!window || (pct == null && resetsAt == null)) return;
    const cur = found[window];
    if (!cur) { found[window] = { window, pct, resetsAt, status: status || null }; return; }
    // several readings for one window (weekly variants, or top-level + unified): keep the highest percentage
    if (pct != null && (cur.pct == null || pct > cur.pct)) { cur.pct = pct; if (resetsAt != null) cur.resetsAt = resetsAt; }
    if (cur.resetsAt == null && resetsAt != null) cur.resetsAt = resetsAt;
    if (!cur.status && status) cur.status = status;
  };
  // new shape: per-window objects
  const uw = info.unifiedWindows ?? info.unified_windows;
  const entries = Array.isArray(uw)
    ? uw.map((w) => [w?.rateLimitType ?? w?.rate_limit_type ?? w?.type ?? w?.window ?? w?.name, w])
    : (uw && typeof uw === "object" ? Object.entries(uw) : []);
  for (const [name, w] of entries) {
    if (!w || typeof w !== "object") continue;
    const window = claudeWindowOf(name);
    if (!window) continue;
    let pct = claudePctOf(w);
    if (isRejected(w.status)) pct = 100;
    // the top-level resetsAt belongs to the named window; use it only as that window's fallback
    const resetsAt = claudeResetOf(w) ?? (window === named ? claudeResetOf(info) : null);
    add(window, pct, resetsAt, w.status || (window === named ? info.status : null));
  }
  // old shape: top-level reading of the named window
  if (named) {
    let pct = claudePctOf(info);
    if (isRejected(info.status)) pct = 100;
    add(named, pct, claudeResetOf(info), info.status);
    if (isRejected(info.status) && found[named]) found[named].pct = 100;
  }
  return [found.weekly, found.fiveH].filter(Boolean);
}

/**
 * Normalise one `rate_limit_event.rate_limit_info` object from `claude -p --output-format stream-json` into
 * { window: "weekly" | "fiveH", pct, resetsAt (ms), status } or null: the window named by rateLimitType (or, when no
 * window is named, the first one carried in unifiedWindows). See parseClaudeRateLimitWindows() for every window.
 *  - window: rateLimitType / rate_limit_type / type / window ("five_hour", "5h", "seven_day", "seven_day_opus", "weekly")
 *  - percent: utilization (0..1 or 0..100) / used_percentage / usedPercent / percent_used; status "rejected" -> 100
 *  - reset: resetsAt / resets_at / reset_at (unix seconds or ms)
 */
export function parseClaudeRateLimitInfo(info) {
  const all = parseClaudeRateLimitWindows(info);
  if (!all.length) return null;
  const named = claudeWindowOf(info.rateLimitType ?? info.rate_limit_type ?? info.type ?? info.window);
  const r = (named && all.find((w) => w.window === named)) || all[0];
  return { window: r.window, pct: r.pct, resetsAt: r.resetsAt, status: r.status || null };
}

/**
 * Merge one rate-limit event into Desktop's own rate-limit file (same shape as the shared Claude CLI files, so
 * readClaudeRateLimits() reads it). v1.2.15: records EVERY window the event carries; windows it does not carry stay
 * untouched and a known percentage is never replaced by null. Returns the written object or null.
 */
export function recordClaudeRateLimit(filePath, info, { model = "", nowMs = Date.now(), renameOpts = {} } = {}) {
  const windows = parseClaudeRateLimitWindows(info);
  if (!windows.length || !filePath) return null;
  const cur = readJson(filePath) || {};
  const rl = { ...(cur.rate_limits || {}) };
  for (const parsed of windows) {
    const key = parsed.window === "weekly" ? "seven_day" : "five_hour";
    const prev = rl[key] || {};
    rl[key] = {
      used_percentage: parsed.pct ?? prev.used_percentage ?? null,
      resets_at: parsed.resetsAt ? Math.round(parsed.resetsAt / 1000) : (prev.resets_at ?? null),
      at: parsed.pct != null ? Math.round(nowMs / 1000) : (prev.at ?? Math.round(nowMs / 1000)),
      ...(parsed.status ? { status: parsed.status } : {}),
    };
  }
  const out = { at: Math.round(nowMs / 1000), model: model || cur.model || "", source: "hivemind-desktop", rate_limits: rl };
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(out, null, 2));
    renameSyncWithRetry(tmp, filePath, renameOpts);
  } catch {
    try { fs.unlinkSync(tmp); } catch { /* best effort */ }
    return null;
  }
  return out;
}

/** Merge two readings of one provider, window by window, through pickWindowValue(). The reading's own `at` is the newest of both. */
export function mergeClaudeReadings(a, b, nowMs = Date.now()) {
  if (!a) return b || null;
  if (!b) return a;
  const out = { ...a };
  for (const [win] of USAGE_WINDOWS) {
    const w = pickWindowValue(windowOf(a, win), windowOf(b, win), nowMs);
    if (!w) continue;
    putWindow(out, win, w);
    if (AUTHORITATIVE_LIVE_SOURCES.has(w.source)) out.source = w.source;
  }
  out.at = Math.max(toMs(a.at) || 0, toMs(b.at) || 0);
  return out;
}

/** Max age of telemetry before routing refreshes it (2 minutes). */
export const TELEMETRY_MAX_AGE_MS = 120_000;

/**
 * Telemetry service: caches agy usage, reads local CLI files on every call (cheap).
 *  - lastTelemetryAt: when the last snapshot was built (0 = never).
 *  - ensureFresh({ maxAgeMs }): returns the last snapshot if younger than maxAgeMs, otherwise refreshes first
 *    (forced agy read). Concurrent callers share ONE in-flight refresh. Used before every routing decision so the
 *    85 % / 98 % caps are never checked against stale numbers.
 */
// ---------------------------------------------------------------- v1.2.34 last-known usage bar cache

export const USAGE_CACHE_FILE = "usage_bars_cache.json";
const CACHE_KEYS = ["source", "weeklyPct", "weeklyResetsAt", "weeklyAt", "weeklySource", "weeklyLiveAt", "weeklyAbsentAt", "fiveHPct", "fiveHResetsAt", "fiveHAt", "fiveHSource", "fiveHLiveAt", "fiveHAbsentAt", "at"];
const ID_RE = /^[\w.-]{1,64}$/;

/** Load the last-known readings cache: { providers: { id: reading }, meta: { id: { label, tier, available } } }. Never throws. */
export function loadUsageCache(filePath) {
  const j = filePath ? readJson(filePath) : null;
  const out = { providers: {}, meta: {} };
  if (!j || typeof j !== "object" || !j.providers || typeof j.providers !== "object") return out;
  for (const [id, r] of Object.entries(j.providers)) {
    if (!ID_RE.test(id) || !r || typeof r !== "object") continue;
    const weeklyPct = validPct(r.weeklyPct); const fiveHPct = validPct(r.fiveHPct);
    if (weeklyPct == null && fiveHPct == null) continue;
    const num = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);
    const name = (v) => (typeof v === "string" && v ? v.slice(0, 40) : null);
    // an entry written before v2.10.0 has no window source and no live time, so it never counts as live
    out.providers[id] = { source: name(r.source) || "cache",
      weeklyPct, weeklyResetsAt: weeklyPct != null ? num(r.weeklyResetsAt) : null, weeklyAt: num(r.weeklyAt) || 0, weeklySource: name(r.weeklySource), weeklyLiveAt: num(r.weeklyLiveAt) || 0, weeklyAbsentAt: num(r.weeklyAbsentAt) || 0,
      fiveHPct, fiveHResetsAt: fiveHPct != null ? num(r.fiveHResetsAt) : null, fiveHAt: num(r.fiveHAt) || 0, fiveHSource: name(r.fiveHSource), fiveHLiveAt: num(r.fiveHLiveAt) || 0, fiveHAbsentAt: num(r.fiveHAbsentAt) || 0,
      at: num(r.at) || 0 };
    const m = j.meta?.[id];
    if (m && typeof m === "object") out.meta[id] = { label: typeof m.label === "string" ? m.label.slice(0, 80) : id, tier: typeof m.tier === "string" ? m.tier.slice(0, 20) : "flagship", available: m.available !== false };
  }
  return out;
}

/**
 * Per-window merge of fresh raw readings into the cache through pickWindowValue(): only a newer live read lowers used %
 * inside a running window, and an absent window is cleared. Returns true when anything changed.
 */
export function updateUsageCache(cache, raw = {}, providers = {}, nowMs = Date.now()) {
  let changed = false;
  for (const [id, r] of Object.entries(raw)) {
    if (!ID_RE.test(id) || !r || providers[id]?.tier === "local") continue;
    const prev = cache.providers[id] || null;
    const next = { ...(prev || {}) };
    for (const [win] of USAGE_WINDOWS) {
      const picked = pickWindowValue(windowOf(prev, win), windowOf(r, win), nowMs);
      if (picked) putWindow(next, win, picked);
    }
    if (next.weeklyPct == null && next.fiveHPct == null) continue;
    next.source = r.source || next.source || "cache"; next.at = Math.max(toMs(r.at) || 0, toMs(prev?.at) || 0);
    const clean = Object.fromEntries(CACHE_KEYS.map((k) => [k, next[k] ?? null]));
    if (JSON.stringify(clean) !== JSON.stringify(prev)) { cache.providers[id] = clean; changed = true; }
    const p = providers[id];
    if (p) {
      const m = { label: p.label || id, tier: p.tier || "flagship", available: Boolean(p.available) };
      if (JSON.stringify(m) !== JSON.stringify(cache.meta[id])) { cache.meta[id] = m; changed = true; }
    }
  }
  return changed;
}

/** Atomic write of the cache file (tmp + rename). Returns true on success; never throws. */
export function saveUsageCache(filePath, cache, nowMs = Date.now()) {
  if (!filePath) return false;
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, savedAt: nowMs, providers: cache.providers, meta: cache.meta }, null, 2));
    renameSyncWithRetry(tmp, filePath);
    return true;
  } catch {
    try { fs.unlinkSync(tmp); } catch { /* best effort */ }
    return false;
  }
}

/** v1.2.30: hard per-probe bound for a telemetry refresh (agy usage, ...); a stalled probe never hangs Refresh. */
export const PROBE_TIMEOUT_MS = 12_000;
/** Resolve `promise`, or `fallback()` once `ms` passed (the timer never keeps the process alive). */
export function withTimeout(promise, ms, fallback) {
  let timer;
  const t = new Promise((resolve) => { timer = setTimeout(() => resolve(fallback()), ms); timer.unref?.(); });
  return Promise.race([Promise.resolve(promise).catch(() => fallback()), t]).finally(() => clearTimeout(timer));
}

/** Fixed, secret-free status of one live OAuth read: ok | expired | unauthorized | rate_limited | error | missing. */
function liveStatus(source, result) {
  const code = !source ? "missing" : result?.ok ? "ok"
    : { "no credentials": "missing", "credentials expired": "expired", "HTTP 401": "unauthorized", "HTTP 429": "rate_limited" }[result?.error] || "error";
  return { ok: code === "ok", code };
}

/**
 * One Claude seat. The live read is merged into each file on its own BEFORE the two are combined: a file older than the
 * live read drops out there, so an old 96 % + live 12 % + a newer local 13 % ends as 13 %.
 */
function claudeSeat(bucket, sharedFile, ownFile, live, nowMs) {
  const own = ownFile ? readClaudeRateLimits(ownFile, bucket) : null;
  const shared = mergeClaudeReadings(readClaudeRateLimits(sharedFile, bucket), live, nowMs);
  return mergeClaudeReadings(shared, own && mergeClaudeReadings(own, live, nowMs), nowMs);
}

export function createTelemetry({ getProviders, getAgyPath, paths = {}, ttlMs = AGY_USAGE_TTL_MS, agyRunner, now = () => Date.now(), probeTimeoutMs = PROBE_TIMEOUT_MS, oauthUsage = null, codexOauthUsage = null } = {}) {
  const P = { ...DEFAULT_PATHS, ...paths };
  // the user's real browser-usage file is never read under the test runner unless a test points at its own copy
  if (process.env.NODE_TEST_CONTEXT && !paths.browserUsage) P.browserUsage = null;
  const agy = createAgyUsageCache({ getAgyPath, ttlMs, runner: agyRunner });
  // v1.2.30 live Claude / Fable usage (Claude Code OAuth usage endpoint); null = off (tests, injected homes)
  const oauth = oauthUsage && (oauthUsage.credsPath || oauthUsage.credsPaths?.length || oauthUsage.keychain) ? createOauthUsageCache({ ...oauthUsage, now }) : null;
  // v1.3.2 live Codex / GPT Plus usage (ChatGPT wham/usage OAuth endpoint); null = off (tests, injected homes)
  const codexOauth = codexOauthUsage && (codexOauthUsage.authPath || codexOauthUsage.authPaths?.length) ? createCodexOauthUsageCache({ ...codexOauthUsage, now }) : null;
  let last = null; let lastAt = 0; let refreshing = null; let refreshCount = 0;
  let livePlans = { codexPlanType: null, claudeCredsPath: null }; // from the last good live reads; server-only, never in a snapshot
  // v1.2.34: last-known readings (all providers) persisted to <dataDir>/usage_bars_cache.json; null path = off
  const cachePath = P.usageCache || null;
  const cache = loadUsageCache(cachePath);
  const seed = () => (Object.keys(cache.providers).length
    ? { ...buildTelemetry({ providers: Object.fromEntries(Object.keys(cache.providers).map((id) => [id, cache.meta[id] || { label: id, tier: "flagship", available: true }])), readings: {}, nowMs: now(), cache: cache.providers }), agy: null, cached: true }
    : null);
  const get = async ({ force = false } = {}) => {
    const [providers, agyReading, live, codexLive] = await Promise.all([
      getProviders(),
      withTimeout(agy.get({ force }), probeTimeoutMs, () => ({ ...(agy.peek() || { buckets: {}, providers: {} }), ok: Boolean(agy.peek()?.ok), error: "agy usage timed out", cached: true })),
      oauth ? withTimeout(oauth.get({ force }), probeTimeoutMs, () => null) : null,
      codexOauth ? withTimeout(codexOauth.get({ force }), probeTimeoutMs, () => null) : null,
    ]);
    const nowMs = now();
    const okLive = live?.ok ? live : null; // an error / changed shape / offline falls back to the rate-limit files
    const okCodexLive = codexLive?.ok && codexLive.codex ? codexLive.codex : null;
    if (okLive) livePlans = { ...livePlans, claudeCredsPath: okLive.credsPathUsed || null };
    if (okCodexLive) livePlans = { ...livePlans, codexPlanType: okCodexLive.planType || null };
    const readings = {
      agy: P.browserUsage ? fillFromBrowser(agyReading, readBrowserUsage(P.browserUsage)) : agyReading,
      claude: claudeSeat("claude", P.claudeRl, P.ownClaudeRl, okLive?.claude || null, nowMs),
      fable: claudeSeat("fable", P.fableRl, P.ownFableRl, okLive?.fable || null, nowMs),
      codex: okCodexLive || readCodexRateLimits({ sessionsDir: P.codexSessions, overridePath: P.codexRl, nowMs }),
      live: { claude: liveStatus(oauth, live), codex: liveStatus(codexOauth, codexLive) },
    };
    last = buildTelemetry({ providers, readings, nowMs, cache: cachePath ? cache.providers : null });
    lastAt = nowMs;
    if (cachePath && updateUsageCache(cache, collectRawReadings(readings, nowMs), providers, nowMs)) saveUsageCache(cachePath, cache, nowMs);
    return last;
  };
  const isStale = (maxAgeMs = TELEMETRY_MAX_AGE_MS) => !last || now() - lastAt > maxAgeMs;
  /**
   * Record a rate-limit event seen in Desktop's own claude.exe stream (standalone mode stays accurate without
   * Antigravity). Routes by the ACTUAL executed model: only Fable models write to ownFableRl; non-Fable models
   * (e.g. Fast Coordinator Sonnet running on the Queen seat) write to ownClaudeRl so they never corrupt Fable's
   * weekly bucket. The cached snapshot is marked stale so the next routing decision re-reads it.
   */
  const recordRateLimit = (providerId, info, model = "") => {
    const explicitModel = typeof model === "string" ? model.trim() : "";
    const effectiveModel = explicitModel || (providerId === "fable" ? "claude-fable-5-2" : "");
    const isFableModel = effectiveModel ? /fable/i.test(effectiveModel) : providerId === "fable";
    const file = isFableModel ? P.ownFableRl : P.ownClaudeRl;
    const r = recordClaudeRateLimit(file, info, { model: effectiveModel, nowMs: now() });
    if (r) lastAt = 0;
    return r;
  };
  return {
    get,
    recordRateLimit,
    /** The last snapshot; before the first live read, the cached last-known snapshot (v1.2.34; `cached: true`). */
    peek: () => last || seed(),
    /** What the last good live reads said about the plans: { codexPlanType, claudeCredsPath }. Server-only (holds a local path). */
    livePlans: () => ({ ...livePlans }),
    /** True once a live read finished (the cached startup snapshot does not count). */
    get hasLive() { return Boolean(last); },
    get lastTelemetryAt() { return lastAt; },
    get refreshCount() { return refreshCount; },
    isStale,
    async ensureFresh({ maxAgeMs = TELEMETRY_MAX_AGE_MS } = {}) {
      if (!isStale(maxAgeMs)) return last;
      if (!refreshing) {
        refreshCount++;
        refreshing = get({ force: true }).finally(() => { refreshing = null; });
      }
      try { return await refreshing; } catch (e) { if (last) return last; throw e; }
    },
  };
}
