// v1.2.15: Claude CLI 2.1.x moved rate-limit usage into rate_limit_info.unifiedWindows.<window>.utilization.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseClaudeRateLimitInfo, parseClaudeRateLimitWindows, recordClaudeRateLimit, readClaudeRateLimits, createTelemetry } from "../server/telemetry.mjs";

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "hm-v1215-"));
const byWindow = (arr) => Object.fromEntries(arr.map((w) => [w.window, w]));

describe("v1.2.15 Claude unifiedWindows usage", () => {
  test("new shape, weekly only (the recorded 2.1.x sample)", () => {
    const info = { status: "allowed", rateLimitType: "seven_day", resetsAt: 1797242400, unifiedWindows: { seven_day: { utilization: 0.09 } } };
    assert.deepEqual(parseClaudeRateLimitInfo(info), { window: "weekly", pct: 9, resetsAt: 1797242400000, status: "allowed" });
    const all = parseClaudeRateLimitWindows(info);
    assert.equal(all.length, 1);
    assert.equal(all[0].window, "weekly");
  });

  test("new shape, weekly + five_hour: every window returned with its own reset", () => {
    const info = { status: "allowed", rateLimitType: "seven_day", resetsAt: 1797242400, unifiedWindows: { seven_day: { utilization: 0.09 }, five_hour: { utilization: 0.31, resetsAt: 1797000000 } } };
    const w = byWindow(parseClaudeRateLimitWindows(info));
    assert.equal(w.weekly.pct, 9);
    assert.equal(w.weekly.resetsAt, 1797242400000, "top-level resetsAt belongs to the named window");
    assert.equal(w.fiveH.pct, 31);
    assert.equal(w.fiveH.resetsAt, 1797000000000);
    assert.equal(parseClaudeRateLimitInfo(info).window, "weekly", "contract: the named window");
    // five_hour without its own reset does not borrow the weekly reset
    const w2 = byWindow(parseClaudeRateLimitWindows({ rateLimitType: "seven_day", resetsAt: 1797242400, unifiedWindows: { seven_day: { utilization: 0.1 }, five_hour: { utilization: 0.2 } } }));
    assert.equal(w2.fiveH.resetsAt, null);
  });

  test("snake_case keys, 0..100 values, ms resets, percentage variants", () => {
    const info = { status: "allowed", rate_limit_type: "five_hour", unified_windows: { five_hour: { utilization: 42.5, resets_at: 1797000000000 }, seven_day: { used_percentage: 61 } } };
    const w = byWindow(parseClaudeRateLimitWindows(info));
    assert.equal(w.fiveH.pct, 42.5);
    assert.equal(w.fiveH.resetsAt, 1797000000000);
    assert.equal(w.weekly.pct, 61);
    assert.equal(byWindow(parseClaudeRateLimitWindows({ unifiedWindows: { "7d": { usedPercent: 12 }, "5h": { percent_used: 3, reset_at: 1797000000 } } })).fiveH.resetsAt, 1797000000000);
    assert.equal(parseClaudeRateLimitInfo({ unifiedWindows: { five_hour: { utilization: 0.5 } } }).window, "fiveH", "no named window -> first carried window");
  });

  test("several weekly variants -> the highest is recorded", () => {
    const w = byWindow(parseClaudeRateLimitWindows({ rateLimitType: "seven_day", unifiedWindows: { seven_day: { utilization: 0.2 }, seven_day_opus: { utilization: 0.75, resetsAt: 1797300000 }, seven_day_sonnet: { utilization: 0.05 } } }));
    assert.equal(w.weekly.pct, 75);
    assert.equal(w.weekly.resetsAt, 1797300000000);
  });

  test("status rejected / exceeded means 100 for the named window only", () => {
    const w = byWindow(parseClaudeRateLimitWindows({ status: "rejected", rateLimitType: "five_hour", unifiedWindows: { five_hour: { utilization: 0.97 }, seven_day: { utilization: 0.4 } } }));
    assert.equal(w.fiveH.pct, 100);
    assert.equal(w.weekly.pct, 40);
    assert.equal(byWindow(parseClaudeRateLimitWindows({ status: "allowed", unifiedWindows: { seven_day: { status: "exceeded" } } })).weekly.pct, 100, "per-window status counts too");
  });

  test("old shapes keep working", () => {
    assert.deepEqual(parseClaudeRateLimitInfo({ status: "allowed", rateLimitType: "five_hour", utilization: 0.42, resetsAt: 1900000000 }), { window: "fiveH", pct: 42, resetsAt: 1900000000000, status: "allowed" });
    assert.deepEqual(parseClaudeRateLimitInfo({ rate_limit_type: "seven_day", used_percentage: 61.5, resets_at: 1900000000 }), { window: "weekly", pct: 61.5, resetsAt: 1900000000000, status: null });
    assert.equal(parseClaudeRateLimitInfo({ status: "rejected", rateLimitType: "five_hour" }).pct, 100);
    assert.equal(parseClaudeRateLimitInfo({ rateLimitType: "mystery", utilization: 0.1 }), null);
    assert.equal(parseClaudeRateLimitInfo(null), null);
    assert.deepEqual(parseClaudeRateLimitWindows(null), []);
    assert.deepEqual(parseClaudeRateLimitWindows({ status: "allowed", unifiedWindows: { overage: { utilization: 0.5 } } }), []);
  });

  test("a known percentage is never overwritten with null", () => {
    const d = tmpDir();
    try {
      const f = path.join(d, "claude_rate_limits.json");
      const now = 1797000000000;
      recordClaudeRateLimit(f, { rateLimitType: "seven_day", unifiedWindows: { seven_day: { utilization: 0.3 }, five_hour: { utilization: 0.1 } } }, { model: "claude-opus-5-5", nowMs: now });
      // an event that only carries resets (no usage) must not blank the percentages
      recordClaudeRateLimit(f, { status: "allowed", rateLimitType: "seven_day", resetsAt: 1797242400, unifiedWindows: { seven_day: {}, five_hour: { resetsAt: 1797010000 } } }, { nowMs: now + 1000 });
      const j = JSON.parse(fs.readFileSync(f, "utf8"));
      assert.equal(j.rate_limits.seven_day.used_percentage, 30);
      assert.equal(j.rate_limits.seven_day.resets_at, 1797242400);
      assert.equal(j.rate_limits.five_hour.used_percentage, 10);
      assert.equal(j.rate_limits.five_hour.resets_at, 1797010000);
      assert.equal(j.model, "claude-opus-5-5");
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });

  test("round trip: record -> file -> reader -> telemetry seat readings (claude + fable)", async () => {
    const d = tmpDir();
    try {
      const now = Date.now();
      const sec = Math.round(now / 1000);
      const own = path.join(d, "own-claude.json");
      const ownFable = path.join(d, "own-fable.json");
      const missing = path.join(d, "nope.json");
      const tel = createTelemetry({
        getProviders: async () => ({ claude: { id: "claude", tier: "flagship", available: true }, fable: { id: "fable", tier: "flagship", available: true } }),
        getAgyPath: () => null,
        agyRunner: async () => ({ ok: false, error: "none" }),
        paths: { claudeRl: missing, fableRl: missing, codexRl: missing, codexSessions: path.join(d, "sessions"), ownClaudeRl: own, ownFableRl: ownFable },
        now: () => now,
      });
      assert.ok(tel.recordRateLimit("claude", { status: "allowed", rateLimitType: "seven_day", resetsAt: sec + 86400, unifiedWindows: { seven_day: { utilization: 0.09 }, five_hour: { utilization: 0.27, resetsAt: sec + 3600 } } }, "claude-opus-5-5"));
      assert.ok(tel.recordRateLimit("fable", { status: "allowed", rateLimitType: "seven_day", resetsAt: sec + 86400, unifiedWindows: { seven_day: { utilization: 0.44 } } }));

      const c = readClaudeRateLimits(own, "claude");
      assert.equal(c.weeklyPct, 9);
      assert.equal(c.fiveHPct, 27);
      assert.equal(c.weeklyResetsAt, (sec + 86400) * 1000);
      assert.equal(c.fiveHResetsAt, (sec + 3600) * 1000);
      assert.equal(readClaudeRateLimits(ownFable, "fable").weeklyPct, 44);

      const snap = await tel.get({ force: true });
      assert.equal(snap.providers.claude.weeklyPct, 9, "claude seat shows the weekly figure");
      assert.equal(snap.providers.claude.fiveHPct, 27, "claude seat shows the 5-hour figure");
      assert.equal(snap.providers.fable.weeklyPct, 44, "fable seat shows its own weekly figure");
      assert.equal(snap.providers.fable.fiveHPct, 27, "the Claude 5-hour window is shared with the fable seat");
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });
});
