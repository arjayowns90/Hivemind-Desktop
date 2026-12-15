// v1.2.34: Codex override stale 100 % fix, weekly reset roll-forward + pace, and the last-known usage bar cache.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  readCodexRateLimits, normalizeReading, rollWeeklyReset, buildTelemetry, fillFromCache,
  loadUsageCache, updateUsageCache, saveUsageCache, createTelemetry, USAGE_CACHE_FILE, weeklyPacePct,
} from "../server/telemetry.mjs";

const H = 3.6e6; const WEEK = 168 * H;
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "hm-v1234-"));
const now = Date.parse("2026-12-15T12:00:00Z");
const sec = (ms) => Math.floor(ms / 1000);
const writeOv = (dir, obj) => { const p = path.join(dir, "codex_rate_limits.json"); fs.writeFileSync(p, JSON.stringify(obj)); return p; };
const writeSession = (dir, ts, rl) => {
  const d = path.join(dir, "sessions", "2026", "12", "15"); fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, "rollout-a.jsonl"), JSON.stringify({ timestamp: new Date(ts).toISOString(), payload: { rate_limits: rl } }) + "\n");
  return path.join(dir, "sessions");
};

describe("v1.2.34 Codex override: stale 100 % without a reset timestamp", () => {
  test("an override 100 % with no resets_at older than a week is dropped (session reading shows instead)", () => {
    const d = tmpDir();
    const ov = writeOv(d, { at: sec(now - 8 * 24 * H), rate_limits: { secondary: { used_percentage: 100 } } });
    const sessions = writeSession(d, now - 9 * 24 * H, { secondary: { used_percent: 20, resets_at: sec(now + 2 * 24 * H) } });
    // the override is newer than the session, but has no reset and is > 1 week old -> stale
    const r = readCodexRateLimits({ sessionsDir: sessions, overridePath: ov, nowMs: now });
    assert.equal(r.weeklyPct, 20);
    assert.equal(r.weeklyResetsAt, sec(now + 2 * 24 * H) * 1000);
    // with no session at all the stale override yields no reading (never a frozen 100 %)
    assert.equal(readCodexRateLimits({ sessionsDir: path.join(d, "none"), overridePath: ov, nowMs: now }), null);
  });

  test("a fresh override without resets_at borrows the session's reset (pace computes)", () => {
    const d = tmpDir();
    const reset = now + 84 * H;
    const ov = writeOv(d, { at: sec(now - H), rate_limits: { secondary: { used_percentage: 100 } } });
    const sessions = writeSession(d, now - 2 * H, { secondary: { used_percent: 70, resets_at: sec(reset) } });
    const r = readCodexRateLimits({ sessionsDir: sessions, overridePath: ov, nowMs: now });
    assert.equal(r.weeklyPct, 100, "the newer override wins inside the same window");
    assert.equal(r.weeklyResetsAt, sec(reset) * 1000);
    assert.equal(r.weeklyResetInferred, undefined);
    const t = buildTelemetry({ providers: { codex: { tier: "flagship", available: true } }, readings: { codex: r }, nowMs: now });
    assert.equal(t.providers.codex.weeklyPacePct, weeklyPacePct(sec(reset) * 1000, now));
    assert.ok(t.providers.codex.weeklyPacePct > 49 && t.providers.codex.weeklyPacePct < 51);
  });

  test("a fresh override with no reset and no session infers at + 1 week (bar + pace marker, flagged inferred)", () => {
    const d = tmpDir();
    const at = now - 24 * H;
    const ov = writeOv(d, { at, rate_limits: { secondary: { used_percentage: 100 }, primary: { used_percentage: 30 } } });
    const r = readCodexRateLimits({ sessionsDir: path.join(d, "none"), overridePath: ov, nowMs: now });
    assert.equal(r.weeklyPct, 100);
    assert.equal(r.weeklyResetsAt, at + WEEK);
    assert.equal(r.weeklyResetInferred, true);
    assert.equal(r.fiveHPct, null, "5h override 24 h old without a reset is stale");
    const t = buildTelemetry({ providers: { codex: { tier: "flagship", available: true } }, readings: { codex: r }, nowMs: now });
    assert.equal(t.providers.codex.weeklyPacePct, +((24 / 168) * 100).toFixed(2));
  });

  test("override resets_at given in ms (not seconds) is not multiplied again; a passed one expires", () => {
    const d = tmpDir();
    const ov = writeOv(d, { at: now - 10 * 24 * H, rate_limits: { secondary: { used_percentage: 100, resets_at: now - 3 * 24 * H } } });
    assert.equal(readCodexRateLimits({ sessionsDir: path.join(d, "none"), overridePath: ov, nowMs: now }), null);
    const ov2 = writeOv(d, { at: now - H, rate_limits: { secondary: { used_percentage: 55, resets_at: now + 10 * H } } });
    const r = readCodexRateLimits({ sessionsDir: path.join(d, "none"), overridePath: ov2, nowMs: now });
    assert.equal(r.weeklyResetsAt, now + 10 * H);
  });
});

describe("v1.2.34 weekly reset rolls forward", () => {
  test("rollWeeklyReset: future unchanged, past rolled by whole weeks to the next boundary", () => {
    assert.equal(rollWeeklyReset(now + H, now), now + H);
    assert.equal(rollWeeklyReset(now - H, now), now - H + WEEK);
    assert.equal(rollWeeklyReset(now - 2 * WEEK - H, now), now - H + WEEK);
    assert.equal(rollWeeklyReset(now, now), now + WEEK);
    assert.equal(rollWeeklyReset(null, now), null);
  });
  test("expired weekly -> 0 %, flagged, reset rolled forward and pace computes", () => {
    const r = normalizeReading({ source: "codex-cli", weeklyPct: 100, weeklyResetsAt: now - 24 * H, weeklyAt: now - 8 * 24 * H, at: now - 8 * 24 * H }, now);
    assert.equal(r.weeklyPct, 0); assert.equal(r.weeklyExpired, true);
    assert.equal(r.weeklyResetsAt, now + 6 * 24 * H);
    const t = buildTelemetry({ providers: { codex: { tier: "flagship", available: true } }, readings: { codex: { source: "codex-cli", weeklyPct: 100, weeklyResetsAt: now - 24 * H, at: now - 1 } }, nowMs: now });
    assert.equal(t.providers.codex.weeklyPct, 0);
    assert.equal(t.providers.codex.weeklyResetPassed, true);
    assert.equal(t.providers.codex.weeklyPacePct, +((24 / 168) * 100).toFixed(2));
    assert.equal(t.providers.codex.weeklyDelta, +(0 - (24 / 168) * 100).toFixed(2));
  });
});

describe("v1.2.34 last-known usage bar cache", () => {
  const providers = { fable: { label: "Fable", tier: "flagship", available: true }, claude: { label: "Opus", tier: "flagship", available: true }, codex: { label: "Codex", tier: "flagship", available: true }, gemini: { label: "Gemini", tier: "flagship", available: true }, gclaude: { label: "G-Opus", tier: "flagship", available: true }, ollama: { label: "Ollama", tier: "local", available: true } };

  test("fillFromCache fills only missing windows and flags them", () => {
    const cached = { source: "claude-oauth", weeklyPct: 40, weeklyResetsAt: now + 24 * H, weeklyAt: now - H, fiveHPct: 12, fiveHResetsAt: now + H, fiveHAt: now - H, at: now - H };
    const f = fillFromCache({ source: "claude-cli", weeklyPct: null, fiveHPct: 50, fiveHResetsAt: now + 2 * H, fiveHAt: now }, cached);
    assert.equal(f.weeklyPct, 40); assert.equal(f.weeklyCached, true);
    assert.equal(f.fiveHPct, 50); assert.equal(f.fiveHCached, undefined);
    assert.equal(fillFromCache(null, cached).weeklyPct, 40);
    assert.equal(fillFromCache(null, null), null);
  });

  test("update / save / load round trip covers every quota provider; local providers skipped; no change -> no write", () => {
    const d = tmpDir(); const file = path.join(d, USAGE_CACHE_FILE);
    const cache = loadUsageCache(file);
    assert.deepEqual(cache, { providers: {}, meta: {} });
    const raw = {
      fable: { source: "claude-oauth", weeklyPct: 61, weeklyResetsAt: now + 50 * H, weeklyAt: now, fiveHPct: 9, fiveHResetsAt: now + 2 * H, fiveHAt: now, at: now },
      claude: { source: "claude-oauth", weeklyPct: 33, weeklyResetsAt: now + 50 * H, weeklyAt: now, fiveHPct: 9, fiveHResetsAt: now + 2 * H, fiveHAt: now, at: now },
      codex: { source: "codex-cli", weeklyPct: 20, weeklyResetsAt: now + 30 * H, weeklyAt: now, fiveHPct: null, fiveHResetsAt: null, fiveHAt: 0, at: now },
      gemini: { source: "agy", weeklyPct: 5, weeklyResetsAt: now + 90 * H, fiveHPct: 1, fiveHResetsAt: now + H, at: now },
      gclaude: { source: "agy", weeklyPct: 70, weeklyResetsAt: now + 90 * H, fiveHPct: 15, fiveHResetsAt: now + H, at: now },
      ollama: { source: "local", weeklyPct: 1, at: now },
    };
    assert.equal(updateUsageCache(cache, raw, providers), true);
    assert.equal(updateUsageCache(cache, raw, providers), false, "identical readings -> unchanged");
    assert.equal(saveUsageCache(file, cache, now), true);
    const back = loadUsageCache(file);
    assert.deepEqual(Object.keys(back.providers).sort(), ["claude", "codex", "fable", "gclaude", "gemini"]);
    assert.equal(back.providers.fable.weeklyPct, 61);
    assert.equal(back.meta.gclaude.label, "G-Opus");
    // a later live read missing the weekly window keeps the last-known weekly value
    updateUsageCache(back, { fable: { source: "claude-cli", weeklyPct: null, fiveHPct: 22, fiveHResetsAt: now + 3 * H, fiveHAt: now + 1, at: now + 1 } }, providers);
    assert.equal(back.providers.fable.weeklyPct, 61); assert.equal(back.providers.fable.fiveHPct, 22);
  });

  test("a corrupt cache file loads as empty (never throws)", () => {
    const d = tmpDir(); const file = path.join(d, USAGE_CACHE_FILE);
    fs.writeFileSync(file, "{not json");
    assert.deepEqual(loadUsageCache(file), { providers: {}, meta: {} });
    fs.writeFileSync(file, JSON.stringify({ providers: { "../x": { weeklyPct: 5 }, fable: { weeklyPct: 900 } } }));
    assert.deepEqual(loadUsageCache(file).providers, {});
  });

  test("createTelemetry: live reading persisted; after restart the bars are served from cache before and when probes fail", async () => {
    const d = tmpDir(); const cacheFile = path.join(d, USAGE_CACHE_FILE);
    const fableRl = path.join(d, "fable_rate_limits.json");
    fs.writeFileSync(fableRl, JSON.stringify({ at: sec(now), model: "claude-fable-5-2", rate_limits: { seven_day: { used_percentage: 64, resets_at: sec(now + 40 * H) }, five_hour: { used_percentage: 18, resets_at: sec(now + 2 * H) } } }));
    const agyRunner = async () => ({ ok: true, buckets: {}, providers: { gemini: { source: "agy", at: now, weeklyPct: 12, weeklyResetsAt: now + 100 * H, fiveHPct: 3, fiveHResetsAt: now + H } } });
    const paths = { claudeRl: path.join(d, "no-claude"), fableRl, codexRl: path.join(d, "no-codex"), codexSessions: path.join(d, "no-sessions"), usageCache: cacheFile };
    const getProviders = async () => providers;
    const tel = createTelemetry({ getProviders, getAgyPath: async () => "agy", agyRunner, paths, now: () => now });
    assert.equal(tel.peek(), null, "no cache yet -> nothing to seed");
    assert.equal(tel.hasLive, false);
    const live = await tel.get({ force: true });
    assert.equal(live.providers.fable.weeklyPct, 64); assert.equal(live.providers.fable.cached, undefined);
    assert.equal(tel.hasLive, true);
    assert.ok(fs.existsSync(cacheFile), "cache written to the data dir");

    // restart: the Fable file is gone and agy fails -> cached bars, flagged internally, values unchanged
    fs.rmSync(fableRl);
    const later = now + H;
    const tel2 = createTelemetry({ getProviders, getAgyPath: async () => "agy", agyRunner: async () => ({ ok: false, error: "agy not installed", buckets: {}, providers: {} }), paths, now: () => later });
    const seed = tel2.peek();
    assert.equal(seed.cached, true);
    assert.equal(seed.providers.fable.weeklyPct, 64); assert.equal(seed.providers.fable.cached, true);
    assert.equal(seed.providers.gemini.weeklyPct, 12);
    assert.ok(seed.providers.fable.weeklyPacePct > 0, "pace marker computes from the cached reset");
    assert.equal(tel2.isStale(), true, "a cached seed never counts as fresh for routing");
    const snap = await tel2.get({ force: true });
    assert.equal(snap.providers.fable.weeklyPct, 64, "Fable bar never drops to blank");
    assert.equal(snap.providers.fable.fiveHPct, 18);
    assert.equal(snap.providers.fable.weeklyCached, true);
    assert.equal(snap.providers.gemini.weeklyPct, 12);
    assert.equal(snap.providers.ollama.weeklyPct, null, "local providers are never cached");

    // past the cached weekly reset: 0 % with a rolled-forward reset (cache still respects expiry)
    const muchLater = now + 41 * H;
    const tel3 = createTelemetry({ getProviders, getAgyPath: async () => "agy", agyRunner: async () => ({ ok: false, buckets: {}, providers: {} }), paths, now: () => muchLater });
    const s3 = tel3.peek();
    assert.equal(s3.providers.fable.weeklyPct, 0);
    assert.equal(s3.providers.fable.weeklyResetsAt, sec(now + 40 * H) * 1000 + WEEK);
  });

  test("index.mjs wires the cache into the data dir, sign-in check ignores cached windows, model card pace falls back", () => {
    const src = fs.readFileSync(new URL("../server/index.mjs", import.meta.url), "utf8");
    assert.match(src, /usageCache: path\.join\(dataDir, USAGE_CACHE_FILE\)/);
    assert.match(src, /u\.weeklyCached \? null/);
    assert.match(src, /!telemetry\.hasLive \? telemetry\.peek\(\)/);
    const app = fs.readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
    assert.match(app, /u\.weeklyPacePct \?\? elapsedPace\(u\.weeklyResetsAt/);
  });
});
