// v2.10.0 Part A (TEL-01 + PST-01): a plan upgrade shows its real usage with one Refresh. The live read decides window by
// window, a weekly-only Codex plan has no 5h window (instead of a fake one), and sign-in files are only ever read.
// Every clock, network answer and CLI is a fake; no real account, home folder or browser file is touched.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { classifyCodexWindows, createCodexOauthUsageCache, parseCodexOauthUsage } from "../server/codex_oauth_usage.mjs";
import { createOauthUsageCache, fetchClaudeOauthUsage } from "../server/claude_oauth_usage.mjs";
import {
  buildTelemetry, CLI_EVENT_LAG_MS, collectRawReadings, createTelemetry, fillFromBrowser, loadUsageCache, parseAgyUsage, pickWindowValue,
  readCodexRateLimits, saveUsageCache, updateUsageCache, USAGE_CACHE_FILE,
} from "../server/telemetry.mjs";
import { createQuotaBudget, createQuotaGate } from "../server/cycle_engine.mjs";
import { detectProviderPlans, formatCodexPlan, readActiveClaudePlan } from "../server/plan_detect.mjs";
import { startServer } from "../server/index.mjs";
import { SIGN_IN_HINT, signInHintText, signInToastText } from "../web/usage_chart.js";
import { createRefreshButton } from "../web/refresh_button.js";
import { rmDirRetry } from "../scripts/boot_probe.mjs";

const SEC = 1000; const MIN = 60 * SEC; const HOUR = 60 * MIN; const DAY = 24 * HOUR; const WEEK = 7 * DAY;
const T0 = Date.parse("2026-12-25T12:00:00Z");
const CODEX_TOKEN = "FAKE-CODEX-TOKEN-do-not-leak"; const CLAUDE_TOKEN = "FAKE-CLAUDE-TOKEN-do-not-leak"; const REFRESH_TOKEN = "FAKE-REFRESH-do-not-leak";
const sec = (ms) => Math.floor(ms / 1000);
const tmpDir = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v2100-")); t.after(() => rmDirRetry(d)); return d; };
const write = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value)); return file; };
const hash = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const writeCodexAuth = (dir) => write(path.join(dir, "codex-auth.json"), { tokens: { access_token: CODEX_TOKEN, refresh_token: REFRESH_TOKEN, account_id: "acct-1234" } });
const claudeCreds = (o = {}) => ({ claudeAiOauth: { accessToken: CLAUDE_TOKEN, refreshToken: REFRESH_TOKEN, expiresAt: Date.now() + 3650 * DAY, subscriptionType: "max", rateLimitTier: "default_claude_max_20x", ...o } });
const answer = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

/** The real shape after an upgrade to ChatGPT Pro Lite: the 7-day window sits in "primary", "secondary" is null. */
const proLite = (usedPct, resetsAt) => ({ plan_type: "prolite", rate_limit: { primary_window: { used_percent: usedPct, limit_window_seconds: 604800, reset_at: sec(resetsAt) }, secondary_window: null } });
const codexBody = (weeklyPct, weeklyReset, fiveHPct, fiveHReset, plan = "plus") => ({ plan_type: plan, rate_limit: {
  primary_window: { used_percent: fiveHPct, limit_window_seconds: 18000, reset_at: sec(fiveHReset) }, secondary_window: { used_percent: weeklyPct, limit_window_seconds: 604800, reset_at: sec(weeklyReset) } } });
const claudeBody = (weeklyPct, fablePct, fiveHPct, weeklyReset, fiveHReset) => { const w = (utilization, at) => ({ utilization, resets_at: new Date(at).toISOString() }); return { five_hour: w(fiveHPct, fiveHReset), seven_day: w(weeklyPct, weeklyReset), seven_day_fable: w(fablePct, weeklyReset) }; };
/** `agy usage --json` for both Antigravity seats: { gclaude: [weekly %, 5h %], gemini: [...] }. */
const agyBody = (seats, weeklyReset, fiveHReset) => ({ command: { data: { groups: Object.entries(seats).map(([seat, [weekly, five]]) => { const id = seat === "gclaude" ? "3p" : "gemini"; const b = (win, pct, at) => ({ id: `${id}-${win}`, window: win, remaining_fraction: 1 - pct / 100, reset_time: new Date(at).toISOString() }); return { name: seat, buckets: [b("weekly", weekly, weeklyReset), b("5h", five, fiveHReset)] }; }) } } });
const writeRollout = (dir, ts, rateLimits, name = "rollout-a.jsonl") => write(path.join(dir, "sessions", "2026", "12", "25", name), `${JSON.stringify({ timestamp: new Date(ts).toISOString(), payload: { rate_limits: rateLimits } })}\n`);

const SEATS = Object.fromEntries(["claude", "fable", "codex", "gclaude", "gemini"].map((id) => [id, { id, label: id, tier: "flagship", available: true }]));
/** A telemetry service on fakes. `net` holds the answers and may be changed between reads; tel() builds a fresh one (= app restart). */
function rig(t) {
  const dir = tmpDir(t); const no = path.join(dir, "no"); const clock = { now: T0 };
  const authPath = writeCodexAuth(dir); const credsPath = write(path.join(dir, "claude-creds.json"), claudeCreds({ expiresAt: T0 + 3650 * DAY }));
  const net = { codex: () => answer({}, 503), claude: () => answer({}, 503), agy: () => ({ ok: false, error: "none", buckets: {}, providers: {} }) };
  const paths = { claudeRl: path.join(dir, "claude_rl.json"), fableRl: no, codexRl: no, codexSessions: path.join(dir, "sessions"), ownClaudeRl: path.join(dir, "own_claude.json"), ownFableRl: path.join(dir, "own_fable.json"), usageCache: path.join(dir, USAGE_CACHE_FILE), browserUsage: no };
  const make = () => createTelemetry({
    getProviders: async () => SEATS, getAgyPath: async () => "agy", agyRunner: async () => net.agy(), paths, now: () => clock.now,
    codexOauthUsage: { authPath, fetchImpl: async () => net.codex() }, oauthUsage: { credsPath, fetchImpl: async () => net.claude() },
  });
  let tel = make();
  return {
    dir, clock, net, paths, authPath, credsPath, get tel() { return tel; },
    restart() { tel = make(); return tel; },
    /** One forced read after `dt` ms -> the provider rows. */
    async read(dt = 0) { clock.now += dt; return (await tel.get({ force: true })).providers; },
    cache: () => loadUsageCache(paths.usageCache).providers,
  };
}

// ------------------------------------------------------------------------------------------------ Codex windows

describe("Codex windows are named by their length (TEL-01)", () => {
  const w = (seconds, used = 1) => ({ used_percent: used, limit_window_seconds: seconds });
  test("weekly-only, reversed, minutes, positional and foreign windows", () => {
    const week = w(604800); const five = w(18000);
    assert.deepEqual(classifyCodexWindows({ primary_window: week, secondary_window: null }), { fiveH: null, weekly: week, fiveHAbsent: true, weeklyAbsent: false });
    assert.deepEqual(classifyCodexWindows({ primary_window: null, secondary_window: five }), { fiveH: five, weekly: null, fiveHAbsent: false, weeklyAbsent: true });
    assert.deepEqual(classifyCodexWindows({ primary_window: week, secondary_window: five }), { fiveH: five, weekly: week, fiveHAbsent: false, weeklyAbsent: false }, "reversed");
    const m = { primary: { used_percent: 1, window_minutes: 10080 }, secondary: null }; assert.equal(classifyCodexWindows(m).weekly, m.primary); assert.equal(classifyCodexWindows(m).fiveHAbsent, true);
    const plain = { primary: { used_percent: 1 }, secondary: { used_percent: 2 } };
    assert.deepEqual(classifyCodexWindows(plain), { fiveH: plain.primary, weekly: plain.secondary, fiveHAbsent: false, weeklyAbsent: false }, "no lengths at all: the position counts");
    assert.deepEqual(classifyCodexWindows({ primary: week, secondary: { used_percent: 2 } }), { fiveH: null, weekly: week, fiveHAbsent: false, weeklyAbsent: false }, "one length: the other slot is never guessed");
  });

  test("a missing key means unknown, never absent; 24-hour and 30-day windows fill no bar and prove nothing", () => {
    assert.equal(classifyCodexWindows({ primary_window: w(604800) }).fiveHAbsent, false);
    for (const seconds of [86400, 2592000]) assert.deepEqual(classifyCodexWindows({ primary_window: w(seconds, 96), secondary_window: null }), { fiveH: null, weekly: null, fiveHAbsent: false, weeklyAbsent: false }, `${seconds} s`);
    assert.equal(parseCodexOauthUsage({ rate_limit: { primary_window: w(2592000, 96), secondary_window: null } }, T0), null);
    const both = parseCodexOauthUsage({ rate_limit: { primary_window: w(2592000, 96), secondary_window: w(604800, 7) } }, T0);
    assert.deepEqual([both.weeklyPct, both.fiveHPct, both.fiveHAbsent], [7, null, false], "a 30-day window is not a 5h one");
    for (const junk of [null, undefined, "x", 5, [], {}]) assert.deepEqual(classifyCodexWindows(junk), { fiveH: null, weekly: null, fiveHAbsent: false, weeklyAbsent: false });
  });
});

describe("ChatGPT Pro Lite (weekly only), from the answer to the quota gate", () => {
  test("parser -> cache file -> restart -> buildTelemetry -> quota gate: no fake 5h anywhere, and the gate opens", async (t) => {
    const r = rig(t); r.net.codex = () => answer(proLite(4, T0 + WEEK));
    // the old plan left a 5h value in the cache and on disk
    saveUsageCache(r.paths.usageCache, { providers: { codex: { source: "codex-oauth", weeklyPct: 96, weeklyResetsAt: T0 + 2 * DAY, weeklyAt: T0 - HOUR, fiveHPct: 88, fiveHResetsAt: T0 + 2 * HOUR, fiveHAt: T0 - HOUR, at: T0 - HOUR } }, meta: {} }, T0 - HOUR);
    writeRollout(r.dir, T0 - 2 * MIN, { primary: { used_percent: 90, window_minutes: 300, resets_at: sec(T0 + 2 * HOUR) }, secondary: { used_percent: 96, window_minutes: 10080, resets_at: sec(T0 + 2 * DAY) } });
    r.restart();
    const { codex } = await r.read();
    assert.deepEqual([codex.weeklyPct, codex.weeklyResetsAt, codex.weeklySource, codex.weeklyLiveAt, codex.weeklyAbsent], [4, T0 + WEEK, "codex-oauth", T0, false]);
    assert.deepEqual([codex.fiveHPct, codex.fiveHResetsAt, codex.fiveHAt, codex.fiveHAbsent, codex.fiveHAbsentAt, codex.fiveHSource], [null, null, null, true, T0, "codex-oauth"]);
    const saved = r.cache().codex; assert.deepEqual([saved.weeklyPct, saved.weeklyLiveAt, saved.fiveHPct, saved.fiveHAbsentAt], [4, T0, null, T0]);

    // restart while the endpoint is down: everything comes back from the cache file
    r.net.codex = () => answer({}, 503); r.restart();
    const seeded = r.tel.peek().providers.codex; assert.deepEqual([seeded.weeklyPct, seeded.fiveHPct, seeded.fiveHAbsent, seeded.fiveHAbsentAt], [4, null, true, T0]);
    const after = (await r.read(5 * MIN)).codex; assert.deepEqual([after.weeklyPct, after.fiveHPct, after.fiveHAbsent, after.fiveHAbsentAt], [4, null, true, T0], "the old rollout never brings the 5h window back");

    const gate = (row) => createQuotaGate({ getUsage: async () => row, pools: ["codex"], now: () => r.clock.now }).check();
    assert.equal((await gate(after)).allowed, true, "weekly-only runs on the weekly limit");
    assert.equal((await gate({ ...after, fiveHAbsent: false })).reason, "telemetry_unavailable", "a null 5h without the flag refuses");
    const old = (await r.read(11 * MIN)).codex; assert.equal(old.fiveHAbsentAt, T0, "a cached absence keeps its own age");
    assert.equal((await gate(old)).reason, "telemetry_unavailable", "16 minutes old refuses");
  });

  test("the 5h window comes back when the provider sends it again", async (t) => {
    const r = rig(t); r.net.codex = () => answer(proLite(4, T0 + WEEK)); await r.read();
    r.net.codex = () => answer(codexBody(5, T0 + WEEK, 1, T0 + 5 * HOUR));
    const { codex } = await r.read(MIN); assert.deepEqual([codex.fiveHPct, codex.fiveHAbsent, codex.fiveHAbsentAt], [1, false, null]);
  });

  test("a weekly-only rollout is read by length too, but its word never clears a live window that still runs", () => {
    const local = (o) => ({ pct: null, resetsAt: null, at: 0, source: "codex-cli", liveAt: 0, absentAt: 0, ...o });
    const live = { pct: 30, resetsAt: T0 + HOUR, at: T0 - HOUR, source: "codex-oauth", liveAt: T0 - HOUR, absentAt: 0 };
    assert.equal(pickWindowValue(live, local({ absentAt: T0 }), T0).pct, 30);
    assert.equal(pickWindowValue({ ...live, resetsAt: T0 - MIN }, local({ absentAt: T0 }), T0).pct, null);
  });
  test("readCodexRateLimits(): a weekly-only rollout fills the weekly bar only", (t) => {
    const dir = tmpDir(t); writeRollout(dir, T0 - MIN, { primary: { used_percent: 12, window_minutes: 10080, resets_at: sec(T0 + WEEK) }, secondary: null });
    const r = readCodexRateLimits({ sessionsDir: path.join(dir, "sessions"), overridePath: path.join(dir, "no"), nowMs: T0 });
    assert.deepEqual([r.weeklyPct, r.fiveHPct, r.weeklySource, r.weeklyLiveAt || 0, r.fiveHAbsentAt], [12, null, "codex-cli", 0, T0 - MIN]);
  });
});

// ------------------------------------------------------------------------------------------------ who wins

describe("the live read decides, window by window (TEL-01)", () => {
  test("live 0 % -> failed probe -> an old 96 % rollout: the bar stays at 0 %", async (t) => {
    const r = rig(t); r.net.codex = () => answer(codexBody(0, T0 + WEEK, 0, T0 + 5 * HOUR));
    assert.equal((await r.read()).codex.weeklyPct, 0);
    for (const reset of [T0 + 2 * DAY, T0 + WEEK, T0 + WEEK + DAY]) { // earlier, same and even a later reset: it was measured before the live read
      writeRollout(r.dir, T0 - MIN, { primary: { used_percent: 91, window_minutes: 300, resets_at: sec(T0 + 5 * HOUR) }, secondary: { used_percent: 96, window_minutes: 10080, resets_at: sec(reset) } });
      r.net.codex = () => answer({}, 503);
      const { codex } = await r.read(MIN); assert.deepEqual([codex.weeklyPct, codex.fiveHPct, codex.weeklyLiveAt], [0, 0, T0]);
    }
    r.restart(); assert.equal((await r.read(MIN)).codex.weeklyPct, 0, "after a restart too");
    // a rollout written AFTER the live read is news
    writeRollout(r.dir, r.clock.now - SEC, { primary: { used_percent: 3, window_minutes: 300, resets_at: sec(T0 + 5 * HOUR) }, secondary: { used_percent: 2, window_minutes: 10080, resets_at: sec(T0 + WEEK) } });
    const { codex } = await r.read(MIN); assert.deepEqual([codex.weeklyPct, codex.fiveHPct, codex.weeklySource, codex.weeklyLiveAt], [2, 3, "codex-cli", T0], "it wins, and the live floor stays");
  });

  test("96 % -> live 12 % -> a newer local 13 %", async (t) => {
    const r = rig(t); const file = (pct, at) => write(r.paths.claudeRl, { model: "claude-opus-5-6", at: sec(at), rate_limits: { seven_day: { used_percentage: pct, resets_at: sec(T0 + 3 * DAY) } } });
    file(96, T0 - 10 * MIN); assert.equal((await r.read()).claude.weeklyPct, 96);
    r.net.claude = () => answer(claudeBody(12, 5, 1, T0 + 3 * DAY, T0 + 4 * HOUR));
    assert.equal((await r.read(MIN)).claude.weeklyPct, 12, "same reset time, lower value: the live read wins");
    const live = r.clock.now; file(96, T0 - 10 * MIN); r.net.claude = () => answer({}, 503);
    assert.equal((await r.read(MIN)).claude.weeklyPct, 12, "the old file never comes back");
    file(13, r.clock.now); const { claude } = await r.read(MIN); assert.deepEqual([claude.weeklyPct, claude.weeklyLiveAt], [13, live]);
    file(96, T0 - 10 * MIN); const late = (await r.read(MIN)).claude; assert.deepEqual([late.weeklyPct, late.weeklyLiveAt], [13, live], "the floor outlives the live value: a file from before it stays out");
  });

  test("the shared and Desktop's own Claude file are merged with the live read one by one", async (t) => {
    const r = rig(t); const reset = T0 + 3 * DAY;
    write(r.paths.claudeRl, { model: "claude-opus-5-6", at: sec(T0 - HOUR), rate_limits: { seven_day: { used_percentage: 96, resets_at: sec(reset) } } });
    r.net.claude = () => answer(claudeBody(12, 5, 1, reset, T0 + 4 * HOUR)); await r.read();
    r.net.claude = () => answer(claudeBody(12, 5, 1, reset, T0 + 4 * HOUR)); r.clock.now += 5 * MIN;
    // a chat reports 13 % right after the read started
    const asked = r.clock.now; r.net.claude = () => { r.clock.now += SEC; r.tel.recordRateLimit("claude", { status: "allowed", rateLimitType: "seven_day", resetsAt: sec(reset), unifiedWindows: { seven_day: { utilization: 0.13 } } }, "claude-opus-5-6"); return answer(claudeBody(12, 5, 1, reset, T0 + 4 * HOUR)); };
    const { claude } = await r.read(); assert.deepEqual([claude.weeklyPct, claude.weeklyLiveAt], [13, asked], "the stale 96 % is out, the newer 13 % is in");
  });

  test("all five seats drop with one read after an upgrade, also when the new window ends earlier", async (t) => {
    const r = rig(t); const oldW = T0 + 6 * DAY; const old5 = T0 + 4 * HOUR;
    r.net.codex = () => answer(codexBody(96, oldW, 81, old5)); r.net.claude = () => answer(claudeBody(97, 95, 82, oldW, old5)); r.net.agy = () => parseAgyUsage(agyBody({ gclaude: [94, 83], gemini: [93, 84] }, oldW, old5), r.clock.now);
    const before = await r.read(); assert.deepEqual(Object.keys(SEATS).map((id) => [before[id].weeklyPct, before[id].fiveHPct]), [[97, 82], [95, 82], [96, 81], [94, 83], [93, 84]]);
    const newW = T0 + 2 * DAY; const new5 = T0 + HOUR; // both resets EARLIER than before
    r.net.codex = () => answer(codexBody(5, newW, 1, new5, "pro")); r.net.claude = () => answer(claudeBody(6, 4, 2, newW, new5)); r.net.agy = () => parseAgyUsage(agyBody({ gclaude: [7, 3], gemini: [8, 4] }, newW, new5), r.clock.now);
    const check = (rows) => { assert.deepEqual(Object.keys(SEATS).map((id) => [rows[id].weeklyPct, rows[id].fiveHPct]), [[6, 2], [4, 2], [5, 1], [7, 3], [8, 4]]); for (const id of Object.keys(SEATS)) assert.deepEqual([rows[id].weeklyResetsAt, rows[id].fiveHResetsAt], [newW, new5], id); };
    check(await r.read(MIN)); check(r.restart().peek().providers);
  });

  test("a 100 % event 5 s before a live 41 % holds, then gives way after 60 s; a manual Refresh does not skip that", async (t) => {
    const r = rig(t); const reset = T0 + 4 * HOUR; const wk = T0 + 3 * DAY;
    r.net.claude = () => answer(claudeBody(10, 5, 41, wk, reset));
    r.tel.recordRateLimit("claude", { status: "rejected", rateLimitType: "five_hour", resetsAt: sec(reset), unifiedWindows: { five_hour: { utilization: 1, resetsAt: sec(reset) } } }, "claude-opus-5-6");
    const held = (await r.read(5 * SEC)).claude; assert.deepEqual([held.fiveHPct, held.fiveHAt], [100, T0], "the event keeps its own time");
    assert.equal((await r.read(20 * SEC)).claude.fiveHPct, 100, "a forced read inside the minute");
    assert.equal(CLI_EVENT_LAG_MS, 60 * SEC);
    assert.equal((await r.read(40 * SEC)).claude.fiveHPct, 41, "65 s after the event the live read decides");
  });

  test("a browser value and an old cache entry never count as live", (t) => {
    const agy = fillFromBrowser({ ok: true, providers: { gemini: { source: "agy", at: T0, fiveHPct: 10, fiveHResetsAt: T0 + HOUR, fiveHAt: T0, fiveHSource: "agy", fiveHLiveAt: T0 } } }, { gemini: { weeklyPct: 55, weeklyResetsAt: T0 + DAY, weeklyAt: T0 } });
    const row = buildTelemetry({ providers: SEATS, readings: { agy }, nowMs: T0 }).providers.gemini;
    assert.deepEqual([row.weeklyPct, row.weeklySource, row.weeklyLiveAt, row.fiveHSource, row.fiveHLiveAt], [55, "browser", null, "agy", T0]);
    // an entry written by v2.9: `source` names the live reader, but nothing says when, so a newer local value may replace it
    const file = write(path.join(tmpDir(t), USAGE_CACHE_FILE), { version: 1, providers: { codex: { source: "codex-oauth", weeklyPct: 12, weeklyResetsAt: T0 + DAY, weeklyAt: T0 - HOUR, at: T0 - HOUR } } });
    const cache = loadUsageCache(file); assert.equal(cache.providers.codex.weeklyLiveAt, 0);
    updateUsageCache(cache, collectRawReadings({ codex: { source: "codex-cli", at: T0, weeklyPct: 14, weeklyResetsAt: T0 + DAY, weeklyAt: T0 } }, T0), SEATS, T0); assert.equal(cache.providers.codex.weeklyPct, 14);
  });
});

// ------------------------------------------------------------------------------------------------ quota gate (PST-01)

test("PST-01: 43 % -> 41 % inside one window adds 0 spend; a real or unknown reset still charges", () => {
  const spend = (from, to) => { let now = T0; const b = createQuotaBudget(null, { now: () => now }); const r = (pct, reset) => ({ fiveHPct: pct, weeklyPct: 1, fiveHAt: now, weeklyAt: now, at: now, fiveHResetsAt: reset, weeklyResetsAt: T0 + WEEK }); b.check(r(43, from)); now += MIN; return b.check(r(41, to)).cumulativeFiveHDelta; };
  const reset = T0 + 3 * HOUR; assert.equal(spend(reset, reset), 0); assert.equal(spend(reset, T0 + 5 * HOUR), 41); assert.equal(spend(null, null), 41);
});

// ------------------------------------------------------------------------------------------------ sign-in

describe("sign-in state: fixed codes, a quiet hint, and no writes", () => {
  test("an expired or refused sign-in gives a code only; credential files stay byte-identical", async (t) => {
    const r = rig(t); const claudeOver = () => write(r.credsPath, claudeCreds({ expiresAt: T0 - MIN }));
    claudeOver(); r.net.codex = () => answer({ error: `bad ${CODEX_TOKEN}` }, 401);
    const files = [r.credsPath, r.authPath]; const before = files.map((f) => [hash(f), fs.statSync(f).mtimeMs]); const listed = fs.readdirSync(r.dir).filter((f) => /cred|auth/.test(f));
    const snap = await r.tel.get({ force: true });
    assert.deepEqual(snap.live, { claude: { ok: false, code: "expired" }, codex: { ok: false, code: "unauthorized" } });
    assert.deepEqual(files.map((f) => [hash(f), fs.statSync(f).mtimeMs]), before); assert.deepEqual(fs.readdirSync(r.dir).filter((f) => /cred|auth/.test(f)), listed, "no copy or temp file beside them");
    const all = JSON.stringify([snap, r.tel.peek(), r.cache()]); for (const secret of [CODEX_TOKEN, CLAUDE_TOKEN, REFRESH_TOKEN, "HTTP 401", r.credsPath, path.basename(r.authPath)]) assert.ok(!all.includes(secret), `leaks ${secret}`);
  });

  test("codes: ok, rate_limited, error, missing", async (t) => {
    const r = rig(t); const code = async (dt = 11 * SEC) => { r.clock.now += dt; return (await r.tel.get({ force: true })).live.codex.code; };
    r.net.codex = () => answer(proLite(1, T0 + WEEK)); assert.equal(await code(), "ok");
    r.net.codex = () => answer({}, 500); assert.equal(await code(), "error"); r.net.codex = () => answer({}, 429); assert.equal(await code(), "rate_limited");
    fs.rmSync(r.authPath); assert.equal(await code(), "missing");
    const off = createTelemetry({ getProviders: async () => SEATS, getAgyPath: async () => null, agyRunner: async () => ({ ok: false, buckets: {}, providers: {} }), paths: r.paths, now: () => T0 });
    assert.deepEqual((await off.get()).live, { claude: { ok: false, code: "missing" }, codex: { ok: false, code: "missing" } });
  });

  test("a forced read right after a failed one goes out again, but never right after a success or a 429", async (t) => {
    const dir = tmpDir(t); const authPath = writeCodexAuth(dir); const credsPath = write(path.join(dir, "c.json"), claudeCreds({ expiresAt: T0 + DAY }));
    for (const [name, make, good] of [["codex", (o) => createCodexOauthUsageCache({ authPath, ...o }), proLite(1, T0 + WEEK)], ["claude", (o) => createOauthUsageCache({ credsPath, ...o }), claudeBody(1, 1, 1, T0 + WEEK, T0 + HOUR)]]) {
      for (const [status, again] of [[401, 2], [500, 2], [429, 1], [200, 1]]) {
        let calls = 0; let now = T0; const c = make({ now: () => now, fetchImpl: async () => { calls++; return answer(status === 200 ? good : {}, status); } });
        await c.get({ force: true }); now += SEC; await c.get({ force: true }); assert.equal(calls, again, `${name} ${status}: 1 s later`);
        now += SEC; await c.get(); assert.equal(calls, again, `${name} ${status}: a background poll waits`);
        now += 11 * SEC; await c.get({ force: true }); assert.equal(calls, again + 1, `${name} ${status}: after the gap`);
      }
    }
  });

  test("a live read is dated with the start of its request, and names the file it used", async (t) => {
    const dir = tmpDir(t); const dead = write(path.join(dir, "a.json"), claudeCreds({ expiresAt: T0 - DAY })); const good = write(path.join(dir, "b.json"), claudeCreds({ expiresAt: T0 + DAY })); let now = T0;
    const r = await fetchClaudeOauthUsage({ credsPaths: [dead, good], now: () => now, fetchImpl: async () => { now += 4 * SEC; return answer(claudeBody(1, 1, 1, T0 + WEEK, T0 + HOUR)); } });
    assert.deepEqual([r.ok, r.at, r.claude.weeklyAt, r.credsPathUsed], [true, T0, T0, good]);
  });

  test("the hint: one muted tooltip row, one toast on a click", async () => {
    const live = (claude, codex) => ({ claude: { ok: false, code: claude }, codex: { ok: false, code: codex } });
    assert.equal(SIGN_IN_HINT, "Sign-in expired. Run the CLI once, then Refresh.");
    assert.deepEqual(["claude", "fable", "codex", "gemini", "gclaude"].map((id) => signInHintText(id, live("expired", "ok"))), [SIGN_IN_HINT, SIGN_IN_HINT, "", "", ""]);
    assert.equal(signInHintText("codex", live("ok", "unauthorized")), SIGN_IN_HINT);
    for (const quiet of ["ok", "missing", "rate_limited", "error"]) assert.equal(signInToastText(live(quiet, quiet)), "", quiet);
    assert.equal(signInToastText(undefined), ""); assert.equal(signInToastText(live("expired", "unauthorized")), `Claude + Codex: ${SIGN_IN_HINT}`);
    const click = async (note) => { const toasts = []; const btn = { classList: { add() {}, remove() {} }, setAttribute() {}, removeAttribute() {} }; await createRefreshButton(btn, { run: async () => note, toast: (m) => toasts.push(m) }).click(); return toasts; };
    assert.deepEqual(await click(signInToastText(live("expired", "ok"))), [`Claude: ${SIGN_IN_HINT}`]); assert.deepEqual(await click(""), ["Live usage refreshed"]);
  });
});

// ------------------------------------------------------------------------------------------------ plan labels

test("plan labels: live Codex plan first, and the Claude file in use names the Claude plan", (t) => {
  const dir = tmpDir(t); assert.equal(formatCodexPlan("prolite"), "ChatGPT Pro Lite");
  const oldFile = write(path.join(dir, "old.json"), claudeCreds({ subscriptionType: "pro", rateLimitTier: "default_claude_pro", expiresAt: Date.now() - DAY })); const used = write(path.join(dir, "used.json"), claudeCreds()); const other = write(path.join(dir, "other.json"), claudeCreds({ rateLimitTier: "default_claude_max_5x" }));
  assert.equal(readActiveClaudePlan([oldFile, used, other]).rateLimitTier, "default_claude_max_20x", "an expired file never names the plan while another is usable");
  assert.equal(readActiveClaudePlan([oldFile, used, other], other).rateLimitTier, "default_claude_max_5x", "the file of the last live read decides");
  assert.equal(readActiveClaudePlan([used], other).rateLimitTier, "default_claude_max_20x", "only known places count");
  writeRollout(dir, Date.now(), { plan_type: "plus", primary: { used_percent: 1 }, secondary: { used_percent: 1 } });
  const label = (live, overrides = {}) => { const p = detectProviderPlans({ claudeCredsPath: [oldFile, used], codexSessionsDir: path.join(dir, "sessions"), providers: ["codex"], overrides, live }).codex; return typeof p === "string" ? p : p.label; };
  assert.equal(label(null), "ChatGPT Plus"); assert.equal(label({ codexPlanType: "prolite" }), "ChatGPT Pro Lite"); assert.equal(label({ codexPlanType: "prolite" }, { codex: "My plan" }), "My plan");
});

// ------------------------------------------------------------------------------------------------ the real server

test("server: one Refresh click = one agy run + one CLI rescan; plans follow live reads without a click; nothing secret leaves", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() }); // only Date: sockets and timeouts stay real
  const root = tmpDir(t); const home = path.join(root, "home"); const start = Date.now();
  const credsPath = write(path.join(home, ".claude", ".credentials.json"), claudeCreds()); const authPath = writeCodexAuth(home); const before = [hash(credsPath), hash(authPath)];
  const n = { agy: 0, scan: 0, codex: 0 }; let codex = codexBody(96, start + 2 * DAY, 80, start + 2 * HOUR, "plus"); let codexStatus = 200;
  const app = await startServer({
    port: 0, dataDir: path.join(root, "state"), swarmStatePath: path.join(root, "board.json"), homeDir: home, accessToken: "test-access-token-2100", startScheduler: false, liveSyncOptions: false,
    telemetryPaths: Object.fromEntries(["claudeRl", "fableRl", "codexRl", "codexSessions", "ownClaudeRl", "ownFableRl"].map((k) => [k, path.join(root, "none", k)])),
    planPaths: { claudeCredsPath: credsPath, codexAuthPath: authPath, codexSessionsDir: path.join(root, "none") },
    discover: async () => { n.scan++; return { clis: { agy: { path: "agy" } }, local: {}, providers: structuredClone(SEATS) }; },
    agyRunner: async () => { n.agy++; return parseAgyUsage(agyBody({ gclaude: [7, 3], gemini: [8, 4] }, start + DAY, start + HOUR), Date.now()); },
    codexUsageFetch: async () => { n.codex++; return answer(codex, codexStatus); }, claudeUsageFetch: async () => answer(claudeBody(6, 4, 2, start + DAY, start + HOUR)),
    hardwareOptions: { probe: async () => ({}), freemem: () => 32 * 1024 ** 3, gpuLiveProbe: async () => null },
  });
  const headers = { "content-type": "application/json", "x-hivemind-token": "test-access-token-2100" }; const texts = [];
  const call = async (method, url) => { const res = await fetch(app.url + url, { method, headers, body: method === "POST" ? "{}" : undefined }); const text = await res.text(); texts.push(text); assert.equal(res.status, 200, `${url}: ${text.slice(0, 200)}`); return JSON.parse(text); };
  const codexRow = (d) => d.providers.find((p) => p.id === "codex");
  const events = new AbortController(); let stream = "";
  try {
    assert.equal(codexRow(await call("GET", "/api/providers")).plan.label, "ChatGPT Plus");
    // a background read, no click: 61 s later the plan has changed
    codex = proLite(5, start + WEEK); t.mock.timers.setTime(start + 61 * SEC);
    const quiet = codexRow(await call("GET", "/api/providers")); assert.equal(quiet.plan.label, "ChatGPT Pro Lite"); assert.deepEqual([quiet.usage.weeklyPct, quiet.usage.fiveHPct, quiet.usage.fiveHAbsent], [5, null, true]);

    const es = await fetch(`${app.url}/api/events?token=test-access-token-2100`, { headers, signal: events.signal }); assert.equal(es.status, 200);
    const reading = (async () => { const dec = new TextDecoder(); try { for await (const c of es.body) stream += dec.decode(c, { stream: true }); } catch { /* aborted below */ } })();
    // the two calls behind one click (web/app.js)
    t.mock.timers.setTime(start + 90 * SEC); const was = { ...n }; codex = proLite(6, start + WEEK);
    const t1 = await call("POST", "/api/telemetry/refresh"); const p1 = await call("GET", "/api/providers?refresh=discovery");
    assert.deepEqual([n.agy - was.agy, n.scan - was.scan, n.codex - was.codex], [1, 1, 1]);
    assert.deepEqual(t1.live, { claude: { ok: true, code: "ok" }, codex: { ok: true, code: "ok" } }); assert.deepEqual(p1.telemetry.live, t1.live); assert.equal(codexRow(p1).usage.weeklyPct, 6);
    const end = performance.now() + 3000; while (!/telemetry_refresh/.test(stream) && performance.now() < end) await new Promise((r) => setTimeout(r, 10));
    assert.match(stream, /telemetry_refresh/, "other windows are told to read the plans again");
    // signed out: the last value stays, and only the code is told
    codexStatus = 401; t.mock.timers.setTime(start + 120 * SEC); const t2 = await call("POST", "/api/telemetry/refresh"); assert.deepEqual(t2.live.codex, { ok: false, code: "unauthorized" }); assert.equal(t2.providers.codex.weeklyPct, 6);
    events.abort(); await reading;
  } finally { events.abort(); await app.close(); }
  assert.deepEqual([hash(credsPath), hash(authPath)], before, "sign-in files are byte-identical");
  for (const secret of [CODEX_TOKEN, CLAUDE_TOKEN, REFRESH_TOKEN, "credsPathUsed", "claudeCredsPath", ".credentials.json"]) assert.ok(![...texts, stream].some((x) => x.includes(secret)), `leaks ${secret}`);
  const app2 = fs.readFileSync(new URL("../web/app.js", import.meta.url), "utf8"); assert.match(app2, /api\("\/api\/telemetry\/refresh"[^\n]*refreshProviders\("discovery"\)/, "the click makes exactly these two calls");
});
