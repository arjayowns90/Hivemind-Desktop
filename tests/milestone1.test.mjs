// Milestone 1 automated test suite: node --test tests/milestone1.test.mjs
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";

import { execFileSync } from "node:child_process";
import { findNewestExe, discoverCli, discoverAll, probeLocalServers, whichOnPath, KNOWN_CLIS, isLocalUrl, pickLocalModel, modelParamsB } from "../server/discovery.mjs";
import { parseAgyUsage, runAgyUsage, readClaudeRateLimits, readCodexRateLimits, buildTelemetry, weeklyPacePct, PACE_PER_HOUR, createAgyUsageCache } from "../server/telemetry.mjs";
import { pickForTask, parseSlash, protocolAllowsStart, nextResetDelayMs, isExhausted, buildRouterState, maxParallel, SLASH_COMMANDS, SLASH_PROVIDERS, slashCommandTable, rankCandidates, workerCap, groupOf } from "../server/router.mjs";
import { createTelemetry } from "../server/telemetry.mjs";
import { applyPlannedOps, StateStore, normalizeSafety, DEFAULT_SAFETY, renameWithRetry, writeFileAtomic, normalizeLocalModel } from "../server/state_store.mjs";
import { parseQueenOutput, buildQueenContext, Orchestrator } from "../server/orchestrator.mjs";
import * as runners from "../server/runners.mjs";
import { startServer } from "../server/index.mjs";
import { DEFAULT_REPO } from "../server/updater.mjs";

// Deterministic hardware for test servers: plenty of free RAM, no GPU probes (anti-lockup guards never block here).
const TEST_HARDWARE = Object.freeze({ probe: async () => ({ cpuModel: "Test CPU", cpuCores: 8, totalRamGb: 64, gpuModel: null, vramTotalGb: null }), freemem: () => 48 * 1024 ** 3, totalmem: () => 64 * 1024 ** 3, gpuLiveProbe: async () => null });
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-test-"));
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* best effort */ } });
const tmp = (name) => { const d = path.join(tmpRoot, name); fs.mkdirSync(d, { recursive: true }); return d; };
const touch = (p, mtimeSec) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, ""); if (mtimeSec) fs.utimesSync(p, mtimeSec, mtimeSec); return p; };

// Real `agy usage --json` sample (numbers only; no account data).
const AGY_SAMPLE = {
  conversation_id: "", status: "SUCCESS",
  response: "Gemini Models\tWeekly Limit Remaining\t8%\t2026-12-12T22:01:44Z\n",
  duration_seconds: 0, num_turns: 0,
  usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 },
  command: { name: "usage", data: { description: "Within each group, models share a weekly limit and a 5-hour limit.", groups: [
    { name: "Gemini Models", description: "Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen", buckets: [
      { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.08074641227722168, reset_time: "2026-12-12T22:01:44Z" },
      { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.9652189016342163, reset_time: "2026-12-10T08:02:28Z" },
    ] },
    { name: "Claude and GPT models", description: "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5", buckets: [
      { id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.16501064598560333, reset_time: "2026-12-15T13:01:44Z" },
      { id: "3p-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.9664694666862488, reset_time: "2026-12-10T08:57:37Z" },
    ] },
  ] } },
};

// ============================================================ discovery
describe("discovery", () => {
  test("findNewestExe picks the newest claude.exe recursively", () => {
    const root = tmp("disc-newest");
    touch(path.join(root, "a", "1.0.0", "claude.exe"), 1_000_000);
    const newest = touch(path.join(root, "b", "2.0.0", "deep", "claude.exe"), 2_000_000);
    assert.equal(findNewestExe(root, "claude.exe", 5), newest);
    assert.equal(findNewestExe(path.join(root, "missing"), "claude.exe"), null);
  });

  test("mocked Windows layout: claude/codex/agy/qwen/copilot found in known locations", { skip: process.platform !== "win32" }, () => {
    const la = tmp("disc-la"); const ad = tmp("disc-ad"); const pathDir = tmp("disc-path"); const home = tmp("disc-home");
    const claude = touch(path.join(la, "Claude-Data", "inst", "claude-code", "9.9.9", "claude.exe"));
    const codex = touch(path.join(la, "OpenAI", "Codex", "bin", "abc123", "codex.exe"));
    const agy = touch(path.join(la, "agy", "bin", "agy.exe"));
    const qwen = touch(path.join(ad, "npm", "qwen.cmd"));
    const copilot = touch(path.join(pathDir, "copilot-shim", "copilot.exe"));
    const env = { LOCALAPPDATA: la, APPDATA: ad, PATH: path.join(pathDir, "copilot-shim"), PATHEXT: ".EXE;.CMD", ProgramFiles: tmp("disc-pf") };
    const o = { env, platform: "win32", home };
    assert.equal(discoverCli("claude", o).path, claude);
    assert.equal(discoverCli("codex", o).path, codex);
    assert.equal(discoverCli("agy", o).path, agy);
    assert.equal(discoverCli("qwen", o).path, qwen);
    const cp = discoverCli("copilot", o);
    assert.equal(cp.path, copilot); assert.equal(cp.source, "path"); assert.equal(cp.shim, true);
    assert.equal(discoverCli("aider", o).found, false);
  });

  test("user override wins; missing override reports clearly", () => {
    const f = touch(path.join(tmp("disc-ov"), "my-qwen"));
    assert.deepEqual(discoverCli("qwen", { overrides: { qwen: f }, env: { PATH: "" } }).source, "override");
    const miss = discoverCli("qwen", { overrides: { qwen: path.join(tmpRoot, "nope") }, env: { PATH: "" } });
    assert.equal(miss.found, false); assert.equal(miss.source, "override_missing");
  });

  test("whichOnPath respects PATH", () => {
    const d = tmp("disc-which");
    const name = process.platform === "win32" ? "fakecli.exe" : "fakecli";
    touch(path.join(d, name));
    assert.equal(whichOnPath("fakecli", { env: { PATH: d, PATHEXT: ".EXE" } }), path.join(d, name));
  });

  test("local servers: Ollama + OpenAI-compatible discovered, offline/hanging endpoints time out fast", async () => {
    const ollama = http.createServer((req, res) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(req.url === "/api/tags" ? { models: [{ name: "llama-demo:8b" }, { name: "qwen-demo:7b" }] } : {})); });
    const openai = http.createServer((req, res) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(req.url === "/v1/models" ? { data: [{ id: "local-demo-model" }] } : {})); });
    const hang = http.createServer(() => { /* never responds */ });
    await Promise.all([ollama, openai, hang].map((s) => new Promise((r) => s.listen(0, "127.0.0.1", r))));
    const closed = http.createServer(); await new Promise((r) => closed.listen(0, "127.0.0.1", r)); const closedPort = closed.address().port; await new Promise((r) => closed.close(r));
    try {
      const t0 = Date.now();
      const res = await probeLocalServers({
        includeDefaults: false, timeoutMs: 800,
        endpoints: [
          { id: "ollama", kind: "ollama", baseUrl: `http://127.0.0.1:${ollama.address().port}` },
          { id: "lmstudio", kind: "openai", baseUrl: `http://127.0.0.1:${openai.address().port}` },
          { id: "hang", kind: "openai", baseUrl: `http://127.0.0.1:${hang.address().port}` },
          { id: "offline", kind: "ollama", baseUrl: `http://127.0.0.1:${closedPort}` },
          { id: "remote", kind: "openai", baseUrl: "http://example.com:1234" },
        ],
      });
      assert.ok(Date.now() - t0 < 2500, "probe must not hang");
      assert.deepEqual(res.ollama.models, ["llama-demo:8b", "qwen-demo:7b"]);
      assert.equal(res.ollama.tier, "local"); assert.equal(res.ollama.costPerMTok, 0);
      assert.deepEqual(res.lmstudio.models, ["local-demo-model"]);
      assert.equal(res.hang.reachable, false); assert.equal(res.hang.error, "timeout");
      assert.equal(res.offline.reachable, false);
      assert.equal(res.remote.reachable, false, "non-local URLs are refused");
    } finally {
      hang.closeAllConnections?.();
      await Promise.all([ollama, openai, hang].map((s) => new Promise((r) => s.close(r))));
    }
  });

  test("isLocalUrl only accepts loopback/private hosts", () => {
    assert.equal(isLocalUrl("http://127.0.0.1:11434"), true);
    assert.equal(isLocalUrl("http://localhost:1234"), true);
    assert.equal(isLocalUrl("https://api.example.com"), false);
    assert.equal(isLocalUrl("file:///etc/passwd"), false);
  });

  test("real read-only probe of this machine returns every known CLI key without throwing", async () => {
    const d = await discoverAll({ verify: false, timeoutMs: 800 });
    for (const cli of KNOWN_CLIS) assert.ok(d.clis[cli], `missing ${cli}`);
    assert.ok(d.providers.fable && d.providers.ollama);
    for (const p of Object.values(d.providers)) assert.ok(["flagship", "mid", "budget", "local"].includes(p.tier));
  });
});

// ============================================================ telemetry
describe("telemetry", () => {
  test("parseAgyUsage maps 3p-* to gclaude and gemini-* to gemini", () => {
    const r = parseAgyUsage(JSON.stringify(AGY_SAMPLE));
    assert.equal(r.ok, true);
    assert.equal(r.buckets["3p-weekly"].usedPct, 83.5);
    assert.equal(r.buckets["3p-5h"].usedPct, 3.4);
    assert.equal(r.buckets["gemini-weekly"].usedPct, 91.9);
    assert.equal(r.buckets["gemini-5h"].remainingPct, 96.5);
    assert.equal(r.providers.gclaude.weeklyPct, 83.5);
    assert.equal(r.providers.gclaude.weeklyResetsAt, Date.parse("2026-12-15T13:01:44Z"));
    assert.equal(r.providers.gemini.fiveHResetsAt, Date.parse("2026-12-10T08:02:28Z"));
  });

  test("parseAgyUsage handles unauthenticated / garbage output", () => {
    assert.equal(parseAgyUsage(JSON.stringify({ status: "UNAUTHENTICATED", response: "Please sign in" })).ok, false);
    assert.equal(parseAgyUsage("Fetching...\nnot json").ok, false);
    assert.equal(parseAgyUsage("noise before " + JSON.stringify(AGY_SAMPLE)).ok, true);
  });

  test("runAgyUsage: missing agy is graceful; cache honours TTL and force", async () => {
    assert.equal((await runAgyUsage(null)).ok, false);
    let calls = 0;
    const cache = createAgyUsageCache({ getAgyPath: async () => "agy", ttlMs: 60_000, runner: async () => { calls++; return parseAgyUsage(AGY_SAMPLE); } });
    await cache.get(); await cache.get();
    assert.equal(calls, 1);
    const forced = await cache.get({ force: true });
    assert.equal(calls, 2); assert.equal(forced.cached, false);
  });

  test("Claude + Codex rate-limit files are read in the shared format", () => {
    const d = tmp("tele-files");
    const now = Date.now();
    const cl = path.join(d, "claude.json");
    fs.writeFileSync(cl, JSON.stringify({ at: now, model: "claude-opus-5-5", rate_limits: { seven_day: { used_percentage: 46, resets_at: Math.floor(now / 1000) + 3600 * 84 }, five_hour: { used_percentage: 68, resets_at: Math.floor(now / 1000) + 3600 } } }));
    const c = readClaudeRateLimits(cl, "claude");
    assert.equal(c.weeklyPct, 46); assert.equal(c.fiveHPct, 68);
    assert.equal(readClaudeRateLimits(cl, "fable"), null, "opus file is not a fable reading");
    const ov = path.join(d, "codex.json");
    fs.writeFileSync(ov, JSON.stringify({ at: now, rate_limits: { secondary: { used_percentage: 100, resets_at: Math.floor(now / 1000) + 7200, at: now } } }));
    const cx = readCodexRateLimits({ sessionsDir: path.join(d, "no-sessions"), overridePath: ov, nowMs: now });
    assert.equal(cx.weeklyPct, 100);
    const sess = path.join(d, "sessions", "2026", "12", "09"); fs.mkdirSync(sess, { recursive: true });
    fs.writeFileSync(path.join(sess, "rollout-x.jsonl"), JSON.stringify({ timestamp: new Date(now + 1000).toISOString(), payload: { rate_limits: { primary: { used_percent: 12, resets_at: Math.floor(now / 1000) + 3000 }, secondary: { used_percent: 40, resets_at: Math.floor(now / 1000) + 9000 } } } }) + "\n");
    const merged = readCodexRateLimits({ sessionsDir: path.join(d, "sessions"), overridePath: ov, nowMs: now });
    assert.equal(merged.weeklyPct, 40, "fresher session reading wins"); assert.equal(merged.fiveHPct, 12);
  });

  test("pace line math: 0.5952 %/h and half-week elapsed = 50 %", () => {
    assert.equal(+PACE_PER_HOUR.toFixed(4), 0.5952);
    const now = Date.now();
    assert.equal(weeklyPacePct(now + 84 * 3.6e6, now), 50);
    const t = buildTelemetry({
      providers: { gclaude: { label: "G", tier: "flagship", available: true }, gemini: { label: "Gem", tier: "flagship", available: true }, ollama: { label: "O", tier: "local", available: true } },
      readings: { agy: { ...parseAgyUsage(AGY_SAMPLE, now), providers: { gclaude: { source: "agy", weeklyPct: 60, weeklyResetsAt: now + 84 * 3.6e6, fiveHPct: 10, fiveHResetsAt: now + 2.5 * 3.6e6 } } } },
      nowMs: now,
    });
    assert.equal(t.providers.gclaude.weeklyPacePct, 50);
    assert.equal(t.providers.gclaude.weeklyDelta, 10);
    assert.equal(t.providers.gclaude.fiveHPacePct, 50);
    assert.equal(t.providers.ollama.costPerMTok, 0);
    assert.equal(t.pacePerHour, 0.5952);
  });

  test("expired 5h window resets to 0 %, expired weekly resets to 0 % (v1.2.30: flagged, never dropped)", () => {
    const now = Date.now();
    const t = buildTelemetry({ providers: { codex: { tier: "flagship", available: true } }, readings: { codex: { source: "codex-cli", weeklyPct: 99, weeklyResetsAt: now - 1000, fiveHPct: 90, fiveHResetsAt: now - 1000, at: now - 5000 } }, nowMs: now });
    assert.equal(t.providers.codex.weeklyPct, 0);
    assert.equal(t.providers.codex.weeklyResetPassed, true);
    assert.equal(t.providers.codex.fiveHPct, 0);
  });
});

// ============================================================ router
function routerFixture(over = {}) {
  const base = {
    fable: { id: "fable", tier: "flagship", capabilities: ["queen", "plan", "review"], queenOnly: true, quotaGroup: "claude", prio: "burn", available: true },
    gclaude: { id: "gclaude", tier: "flagship", capabilities: ["code", "fix", "build", "test", "review", "read_heavy", "summarize"], quotaGroup: "agy-3p", prio: "burn", available: true },
    claude: { id: "claude", tier: "flagship", capabilities: ["code", "fix", "build", "test", "review", "read_heavy", "summarize"], quotaGroup: "claude", prio: "burn", available: true },
    codex: { id: "codex", tier: "flagship", capabilities: ["code", "fix", "build", "test", "review"], quotaGroup: "codex", prio: "normal", available: true },
    copilot: { id: "copilot", tier: "mid", capabilities: ["code", "fix"], quotaGroup: "copilot", prio: "normal", available: true },
    qwen: { id: "qwen", tier: "budget", capabilities: ["read_heavy", "web_research", "summarize", "code", "boilerplate"], quotaGroup: "qwen", prio: "burn", available: true },
    ollama: { id: "ollama", tier: "local", capabilities: ["read_heavy", "summarize", "boilerplate", "code"], quotaGroup: "local", prio: "burn", available: true },
  };
  const providers = {};
  for (const [id, p] of Object.entries(base)) providers[id] = { ...p, ...(over[id] || {}) };
  return { protocol: over.protocol || "full_tilt", activeCount: over.activeCount || 0, order: over.order || ["gclaude", "claude", "codex", "copilot", "qwen", "ollama", "fable"], providers };
}

describe("router", () => {
  test("read_heavy / summarize / boilerplate / web_research follow Model Controls drag order (no local -> budget cascade)", () => {
    assert.equal(pickForTask("read_heavy", routerFixture()).providerId, "gclaude", "#1 capable seat in drag order wins");
    assert.equal(pickForTask("read_heavy", routerFixture({ gclaude: { available: false } })).providerId, "claude");
    assert.equal(pickForTask("read_heavy", routerFixture({ gclaude: { prio: "save" }, claude: { prio: "save" } })).providerId, "qwen", "SAVE seats skipped, next capable in order");
    assert.equal(pickForTask("summarize", routerFixture({ order: ["ollama", "qwen", "gclaude"] })).providerId, "ollama", "a local seat dragged to #1 is still #1");
    assert.equal(pickForTask("summarize", routerFixture({ order: ["ollama", "qwen", "gclaude"], ollama: { prio: "save" } })).providerId, "qwen", "SAVE local is skipped");
    assert.equal(pickForTask("boilerplate", routerFixture()).providerId, "qwen", "first boilerplate-capable seat in drag order");
    const r = pickForTask("read_heavy", routerFixture());
    assert.match(r.reason, /read_heavy -> drag order: #1 gclaude/);
    assert.doesNotMatch(r.reason, /local first|budget|pool fallback/);
  });

  test("web_research -> first capable seat in drag order", () => {
    assert.equal(pickForTask("web_research", routerFixture()).providerId, "qwen", "qwen is the only web_research-capable seat");
  });

  test("CHEAP_TASKS job picks #1 in drag order when it has headroom, even with local / budget seats free", () => {
    const st = routerFixture({ order: ["claude", "qwen", "ollama", "gclaude"], claude: { fiveHPct: 40, weeklyPct: 30 } });
    for (const t of ["read_heavy", "summarize"]) assert.equal(pickForTask(t, st).providerId, "claude", t);
    const capped = routerFixture({ order: ["claude", "qwen", "ollama", "gclaude"], claude: { fiveHPct: 85 } });
    assert.equal(pickForTask("read_heavy", capped).providerId, "qwen", "85 % Claude 5h reserve still spills to #2");
  });

  test("code -> #1 BURN / NORMAL in drag order; the weekly pace line never demotes a seat", () => {
    assert.equal(pickForTask("code", routerFixture()).providerId, "gclaude");
    const st = routerFixture({ order: ["codex", "claude", "gclaude"], codex: { weeklyDelta: -5 } });
    assert.equal(pickForTask("code", st).providerId, "codex", "under-pace NORMAL is group 0");
    const over = routerFixture({ order: ["codex", "claude", "gclaude"], codex: { weeklyDelta: 7 } });
    const o = pickForTask("code", over);
    assert.equal(o.providerId, "codex", "over-pace NORMAL #1 keeps its drag-order slot while it has headroom");
    assert.doesNotMatch(o.reason, /over pace/);
    assert.equal(groupOf(over.providers.codex, "worker", over), 0, "groupOf never demotes on weeklyDelta");
    assert.equal(groupOf({ ...over.providers.codex, weeklyDelta: 40 }, "worker", over), 0);
    assert.equal(groupOf({ ...over.providers.codex, prio: "save" }, "worker", over), 2);
    assert.equal(groupOf({ ...over.providers.codex, weeklyPct: 98 }, "worker", over), 3);
    const onlyOver = routerFixture({ order: ["codex"], codex: { weeklyDelta: 7 }, gclaude: { prio: "save" }, claude: { prio: "save" }, copilot: { prio: "save" }, qwen: { prio: "save" }, ollama: { prio: "save" } });
    assert.equal(pickForTask("code", onlyOver).providerId, "codex", "over-pace NORMAL used when nothing else is left");
    const burnIgnoresPace = routerFixture({ gclaude: { weeklyDelta: 30, weeklyPct: 90 } });
    assert.equal(pickForTask("code", burnIgnoresPace).providerId, "gclaude");
    assert.equal(pickForTask("code", routerFixture({ gclaude: { weeklyPct: 98 } })).providerId, "claude", "98 % hard cap");
  });

  test("strict SAVE lock: never auto-dispatched, manual slash overrides for one task", () => {
    const allSave = routerFixture(Object.fromEntries(["gclaude", "claude", "codex", "copilot", "qwen", "ollama"].map((id) => [id, { prio: "save" }])));
    const r = pickForTask("code", allSave);
    assert.equal(r.ok, false); assert.equal(r.providerId, null);
    const m = pickForTask("code", allSave, { manual: "codex" });
    assert.equal(m.ok, true); assert.equal(m.providerId, "codex"); assert.match(m.reason, /SAVE overridden/);
    assert.equal(pickForTask("code", allSave).ok, false, "override does not persist");
  });

  test("15 % Claude 5h Queen reserve", () => {
    const st = routerFixture({ order: ["claude", "codex"], claude: { fiveHPct: 85 }, fable: { fiveHPct: 85 } });
    assert.equal(pickForTask("code", st).providerId, "codex", "Claude workers stop at 5h >= 85 %");
    assert.equal(pickForTask("queen", st).providerId, "fable", "Queen still has headroom");
    const st84 = routerFixture({ order: ["claude", "codex"], claude: { fiveHPct: 84 } });
    assert.equal(pickForTask("code", st84).providerId, "claude");
    const capped = routerFixture({ claude: { fiveHPct: 98 }, fable: { fiveHPct: 98 }, order: ["codex", "gclaude", "claude"] });
    const q = pickForTask("review", capped);
    assert.equal(q.providerId, "codex", "Queen falls back to next eligible head reviewer in drag order at 98 %");
    const capped2 = routerFixture({ claude: { fiveHPct: 98 }, fable: { fiveHPct: 98 }, codex: { weeklyDelta: 5 }, order: ["codex", "claude", "gclaude"] });
    assert.equal(pickForTask("review", capped2).providerId, "codex", "over-pace NORMAL keeps its #1 drag-order slot");
    const capped3 = routerFixture({ claude: { fiveHPct: 98 }, fable: { fiveHPct: 98 }, codex: { weeklyPct: 98 }, order: ["codex", "claude", "gclaude"] });
    assert.equal(pickForTask("review", capped3).providerId, "gclaude", "capped codex + capped claude skipped");
    assert.ok(isExhausted(capped.providers.fable, "head", capped));
  });

  test("protocols: end_now / wind_down block, normal is sequential", () => {
    assert.equal(pickForTask("code", routerFixture({ protocol: "end_now" })).ok, false);
    assert.equal(pickForTask("queen", routerFixture({ protocol: "end_now" })).ok, true, "read-only Queen may still answer under end_now");
    assert.equal(pickForTask("code", routerFixture({ protocol: "wind_down" })).ok, false);
    assert.equal(pickForTask("code", routerFixture({ protocol: "wind_down" }), { manual: "claude" }).ok, true, "manual task allowed in wind_down");
    assert.equal(pickForTask("code", routerFixture({ protocol: "end_now" }), { manual: "claude" }).ok, false, "end_now blocks even manual");
    assert.equal(pickForTask("code", routerFixture({ protocol: "normal", activeCount: 1 })).ok, false);
    assert.equal(pickForTask("code", routerFixture({ protocol: "normal", activeCount: 0 })).ok, true);
    assert.equal(protocolAllowsStart("full_tilt", 2).ok, true);
    assert.equal(protocolAllowsStart("full_tilt", 5).ok, true, "5 < default maxParallelWorkers 6");
    assert.equal(protocolAllowsStart("full_tilt", 6).ok, false, "full_tilt is capped (default maxParallelWorkers 6)");
    assert.equal(maxParallel("normal"), 1); assert.equal(maxParallel("full_tilt"), 6); assert.equal(maxParallel("wind_down"), 0);
  });

  test("slash parser", () => {
    assert.deepEqual(
      (({ provider, effort, text }) => ({ provider, effort, text }))(parseSlash("/o /high fix the login bug")),
      { provider: "claude", effort: "high", text: "fix the login bug" },
    );
    assert.equal(parseSlash("/q scan logs").provider, "qwen");
    assert.equal(parseSlash("/qwen scan logs").provider, "qwen");
    assert.equal(parseSlash("/c check diffs").provider, "copilot");
    assert.equal(parseSlash("/local summarize").provider, "local");
    assert.equal(parseSlash("/a /extra build").effort, "xhigh");
    assert.equal(parseSlash("/g x").provider, "gclaude");
    assert.equal(parseSlash("/n x").provider, "gemini");
    assert.equal(parseSlash("/o /h x").effort, null, "/h removed in favor of /high");
    assert.equal(parseSlash("plain text /o").provider, null);
    assert.equal(pickForTask("summarize", routerFixture(), { manual: "local" }).providerId, "ollama");
  });

  test("slash commands: every single-letter / CLI / local alias maps cleanly; /h removed", () => {
    const expect = {
      "/g": "gclaude", "/o": "claude", "/f": "fable", "/a": "codex", "/n": "gemini",
      "/q": "qwen", "/qwen": "qwen",
      "/c": "copilot", "/copilot": "copilot",
      "/l": "local", "/local": "local", "/ollama": "local",
      "/d": "aider", "/aider": "aider",
      "/oc": "opencode", "/opencode": "opencode",
    };
    for (const [cmd, prov] of Object.entries(expect)) {
      const r = parseSlash(`${cmd} do the thing`);
      assert.equal(r.provider, prov, cmd); assert.equal(r.slash, cmd); assert.equal(r.text, "do the thing");
      assert.equal(parseSlash(`${cmd.toUpperCase()} /high x`).provider, prov, `${cmd} is case-insensitive`);
      assert.equal(parseSlash(`${cmd} /high x`).effort, "high");
    }
    for (const [cmd, eff] of Object.entries({ "/low": "low", "/med": "medium", "/high": "high", "/extra": "xhigh" })) {
      assert.equal(parseSlash(`/q ${cmd} x`).effort, eff, cmd);
    }
    assert.equal(parseSlash("/o /h x").effort, null, "/h removed");
    assert.equal(parseSlash("/gm x").provider, null, "standalone /gm dropped");
    assert.equal(parseSlash("/qwerty x").provider, null, "no prefix matching");
    assert.equal(parseSlash("/localhost x").provider, null);
    // registry
    assert.ok(Object.isFrozen(SLASH_COMMANDS));
    const cmds = SLASH_COMMANDS.map((r) => r.cmd);
    for (const c of [...Object.keys(expect), "/low", "/med", "/high", "/extra"]) assert.ok(cmds.includes(c), `registry has ${c}`);
    assert.ok(!cmds.includes("/h"), "registry omits /h");
    assert.equal(new Set(cmds).size, cmds.length, "no duplicate commands");
    for (const r of SLASH_COMMANDS.filter((x) => x.kind === "provider")) { assert.equal(SLASH_PROVIDERS[r.cmd], r.provider); assert.ok(r.label); }
    assert.deepEqual([...SLASH_COMMANDS.find((r) => r.cmd === "/q").aliases], ["/qwen"]);
    assert.deepEqual([...SLASH_COMMANDS.find((r) => r.cmd === "/c").aliases], ["/copilot"]);
    assert.deepEqual([...SLASH_COMMANDS.find((r) => r.cmd === "/l").aliases], ["/local", "/ollama"]);
    // manual routing for every provider id
    const fx = routerFixture();
    for (const id of ["gemini", "aider", "opencode"]) fx.providers[id] = { id, tier: "mid", capabilities: ["code"], quotaGroup: id, prio: "save", available: true };
    for (const [cmd, prov] of Object.entries(expect)) {
      const pick = pickForTask("code", fx, { manual: parseSlash(`${cmd} x`).provider });
      assert.equal(pick.ok, true, cmd);
      assert.equal(pick.providerId, prov === "local" ? "ollama" : prov, cmd);
    }
    const noAider = routerFixture();
    assert.equal(pickForTask("code", noAider, { manual: "aider" }).blocked, "missing", "uninstalled CLI reports clearly");
    assert.equal(pickForTask("code", routerFixture({ ollama: { available: false } }), { manual: "local" }).ok, false, "no local server -> clear failure");
  });

  test("slashCommandTable tags each provider command with installed / available", () => {
    const fx = routerFixture({ copilot: { available: false }, qwen: { enabled: false } });
    const t = slashCommandTable(fx.providers);
    const row = (c) => t.find((r) => r.cmd === c);
    assert.equal(row("/c").available, false); assert.equal(row("/c").installed, false);
    assert.equal(row("/q").available, false, "disabled = not available"); assert.equal(row("/q").installed, true);
    assert.equal(row("/l").available, true, "local -> any reachable local server");
    assert.equal(row("/ollama").available, true);
    assert.equal(row("/d").available, false); assert.equal(row("/d").installed, false, "not discovered");
    assert.equal(row("/o").available, true);
    assert.equal(row("/high").available, true);
    assert.equal(slashCommandTable().find((r) => r.cmd === "/o").available, null, "unknown without a providers map");
    assert.equal(slashCommandTable(routerFixture({ ollama: { available: false } }).providers).find((r) => r.cmd === "/local").available, false);
  });

  test("nextResetDelayMs returns earliest reset of exhausted providers + buffer", () => {
    const now = 1_000_000_000_000;
    const st = routerFixture({ codex: { weeklyPct: 100, weeklyResetsAt: now + 3_600_000 }, claude: { fiveHPct: 90, fiveHResetsAt: now + 600_000 } });
    assert.equal(nextResetDelayMs(st, { nowMs: now, bufferMs: 120_000 }), 600_000 + 120_000);
    assert.equal(nextResetDelayMs(routerFixture(), { nowMs: now }), null);
  });

  test("buildRouterState merges priorities, telemetry and order", () => {
    const rs = buildRouterState({ providers: { a: { id: "a", tier: "mid", defaultPrio: "normal" }, b: { id: "b", tier: "mid", defaultPrio: "save" } }, telemetry: { a: { weeklyPct: 10, weeklyDelta: -2 } }, priorities: { b: "burn" }, order: ["b"] });
    assert.deepEqual(rs.order, ["b", "a"]); assert.equal(rs.providers.b.prio, "burn"); assert.equal(rs.providers.a.weeklyDelta, -2);
  });
});

// ============================================================ planned.md
describe("planned.md deterministic updater", () => {
  const PLAN = "# Demo plan\r\n\r\n## Wave 1\r\n- [ ] Build login form\r\n- [ ] Add tests\r\n- [x] Scaffold repo\r\n\r\n## Wave 2\r\n- [ ] Ship docs\r\n";
  const mk = (name) => { const p = path.join(tmp("planned-" + name), "planned.md"); fs.writeFileSync(p, PLAN); return p; };

  test("refuses ticks unless queenSignedOff === true", () => {
    const p = mk("nosign");
    const r = applyPlannedOps(p, { queenSignedOff: false, ops: [{ op: "tick", match: "Build login" }] });
    assert.equal(r.applied.length, 0); assert.match(r.skipped[0].reason, /queenSignedOff/);
    assert.equal(fs.readFileSync(p, "utf8"), PLAN, "file untouched");
    assert.equal(applyPlannedOps(p, { queenSignedOff: "true", ops: [{ op: "tick", match: "Build login" }] }).applied.length, 0, "truthy string is not true");
  });

  test("ticks + appends with atomic write, backup, preserved lines and CRLF", () => {
    const p = mk("sign");
    const r = applyPlannedOps(p, { queenSignedOff: true, ops: [
      { op: "tick", match: "Build login" },
      { op: "tick", match: "nonexistent item" },
      { op: "append_item", heading: "Wave 2", text: "Publish changelog" },
      { op: "append_wave", title: "Wave 3 - Polish", items: ["Dark mode", "Keyboard shortcuts"] },
    ] });
    assert.equal(r.written, true); assert.equal(r.applied.length, 3); assert.equal(r.skipped.length, 1);
    const out = fs.readFileSync(p, "utf8");
    assert.ok(out.includes("- [x] Build login form\r\n"));
    assert.ok(out.includes("- [ ] Add tests\r\n- [x] Scaffold repo\r\n"), "untouched lines preserved");
    assert.ok(out.includes("- [ ] Ship docs\r\n- [ ] Publish changelog\r\n"));
    assert.ok(out.endsWith("## Wave 3 - Polish\r\n- [ ] Dark mode\r\n- [ ] Keyboard shortcuts\r\n"));
    assert.ok(!out.replace(/\r\n/g, "").includes("\n"), "no bare LF introduced");
    assert.equal(fs.readFileSync(p + ".bak", "utf8"), PLAN, "backup of original");
    assert.deepEqual(fs.readdirSync(path.dirname(p)).filter((f) => f.includes(".tmp-")), [], "no temp files left");
  });

  test("ambiguous matches are skipped, never guessed", () => {
    const p = mk("ambig");
    const r = applyPlannedOps(p, { queenSignedOff: true, ops: [{ op: "tick", match: "- [ ]" }, { op: "tick", match: "s" }] });
    assert.equal(r.applied.length, 0); assert.equal(r.written, false);
  });
});

// ============================================================ state store + orchestrator parsing
describe("state store + queen parsing", () => {
  test("sync toggle reads/writes the shared swarm state file atomically and preserves other keys", () => {
    const d = tmp("store-sync");
    const shared = path.join(d, "shared", "cli_swarm_state.json");
    fs.mkdirSync(path.dirname(shared), { recursive: true });
    fs.writeFileSync(shared, JSON.stringify({ title: "demo", protocol: "full_tilt", workers: [{ id: "w1", status: "done" }] }));
    const s = new StateStore({ dataDir: path.join(d, "data"), swarmStatePath: shared });
    assert.equal(s.getProtocol(), "normal", "standalone by default");
    s.setSyncAntigravity(true);
    assert.equal(s.getProtocol(), "full_tilt");
    s.setProtocol("wind_down");
    const after = JSON.parse(fs.readFileSync(shared, "utf8"));
    assert.equal(after.protocol, "wind_down"); assert.equal(after.title, "demo"); assert.equal(after.workers.length, 1);
    s.setSyncAntigravity(false);
    s.setProtocol("normal");
    assert.equal(JSON.parse(fs.readFileSync(shared, "utf8")).protocol, "wind_down", "standalone mode never writes the shared file");
    assert.ok(fs.existsSync(path.join(d, "data", "state.json")));
  });

  test("parseQueenOutput extracts reply, dispatch plan and planned ops", () => {
    const out = [
      "REPLY_TO_USER:", "Plan ready. Two workers.", "",
      "DISPATCH_PLAN:", "```json", '[{"task":"Scan logs for errors","taskType":"read_heavy"},{"task":"Fix the parser","taskType":"fix","provider":"codex","effort":"high"}]', "```", "",
      "PLANNED_OPS:", "```json", '{"queenSignedOff": true, "ops": [{"op":"tick","match":"Build login"}]}', "```",
    ].join("\n");
    const p = parseQueenOutput(out);
    assert.equal(p.reply, "Plan ready. Two workers.");
    assert.equal(p.dispatch.length, 2); assert.equal(p.dispatch[1].provider, "codex"); assert.equal(p.dispatch[1].effort, "high");
    assert.equal(p.plannedOps.queenSignedOff, true);
    const plain = parseQueenOutput("Just a normal answer.");
    assert.equal(plain.structured, false); assert.equal(plain.reply, "Just a normal answer."); assert.equal(plain.dispatch.length, 0);
  });

  test("buildQueenContext includes protocol, providers, usage and delegation rules", () => {
    const rs = buildRouterState({ providers: { qwen: { id: "qwen", tier: "budget", capabilities: ["read_heavy"], available: true, defaultPrio: "burn" } } });
    const ctx = buildQueenContext({ protocol: "normal", routerState: rs, telemetry: { providers: { qwen: { weeklyPct: 12 } } }, project: { name: "atlas-web", path: "/work/atlas-web" }, messages: [{ role: "user", text: "hello" }] });
    assert.match(ctx, /Protocol: normal/); assert.match(ctx, /#1 qwen \[budget\] BURN/); assert.match(ctx, /12\.0%/); assert.match(ctx, /local or budget models first/); assert.match(ctx, /\[user\] hello/);
  });

  test("stream parser keeps full untruncated text", () => {
    const big = "x".repeat(200_000);
    const p = runners.createStreamParser("claude");
    p.push(JSON.stringify({ type: "system", session_id: "s1", model: "m" }));
    p.push(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "a.txt" } }, { type: "text", text: "partial" }] } }));
    p.push(JSON.stringify({ type: "result", result: big, session_id: "s1" }));
    const r = p.finish();
    assert.equal(r.text.length, 200_000); assert.equal(r.sessionId, "s1"); assert.ok(r.steps.some((s) => s.type === "tool"));
    const cx = runners.createStreamParser("codex");
    cx.push(JSON.stringify({ type: "thread.started", thread_id: "t1" }));
    cx.push(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "done!" } }));
    assert.equal(cx.finish().text, "done!");
  });

  test("CLI arg builders honour read-only / resume / effort", () => {
    const ro = runners.buildClaudeArgs({ model: "claude-fable-5-2", effort: "high", readOnly: true, resume: "sess-1" });
    assert.ok(ro.join(" ").includes("--tools Read,Grep,Glob --permission-mode bypassPermissions"));
    assert.ok(ro.includes("--resume") && !ro.includes("--dangerously-skip-permissions"));
    const agy = runners.buildAgyArgs({ prompt: "hi", model: "claude-opus-5-5", effort: "high", readOnly: false, resume: "c1" });
    assert.ok(agy.includes("--dangerously-skip-permissions") && agy.includes("--conversation") && agy.includes("claude-opus-5-5-high"));
    assert.ok(!runners.buildAgyArgs({ prompt: "hi", readOnly: true }).includes("--dangerously-skip-permissions"));
    const cx = runners.buildCodexArgs({ model: "gpt-6.2-astra", effort: "low", readOnly: true });
    assert.deepEqual(cx.slice(0, 2), ["exec", "--json"]); assert.ok(cx.includes("read-only")); assert.equal(cx.at(-1), "-");
  });

  test("local runner streams from an OpenAI-compatible server", async () => {
    const srv = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n');
      res.write('data: {"choices":[{"delta":{"content":"lo"}}]}\n\n');
      res.end("data: [DONE]\n\n");
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    try {
      const h = runners.startRun({ provider: { id: "lmstudio", runner: "local", localKind: "openai", baseUrl: `http://127.0.0.1:${srv.address().port}`, model: "demo" }, prompt: "hi" });
      const r = await h.promise;
      assert.equal(r.ok, true); assert.equal(r.text, "Hello");
    } finally { await new Promise((r) => srv.close(r)); }
  });
});

// ============================================================ account safety guards
describe("account safety guards", () => {
  after(() => { runners.configureSafety({}); runners.resetClaudeGate(); });

  test("defaults, validation and persistence under settings.safety", () => {
    assert.deepEqual({ ...DEFAULT_SAFETY }, { defaultPermissionMode: "turbo", claudeMaxConcurrent: 3, claudeCooldownSec: 5, claudeApiKeyMode: false, preferSafePoolsForLoops: false, maxParallelWorkers: 6, localMaxConcurrent: 1, minFreeRamGb: 6, maxCpuPct: 95, maxGpuPct: 85, maxVramPct: 85, singleHeavyTask: true, useGitWorktrees: true, workerStallSec: 360, queenStallSec: 240, workerMaxSec: 1800, queenMaxSec: 900 });
    assert.deepEqual({ ...runners.DEFAULT_SAFETY }, { ...DEFAULT_SAFETY }, "runner and store defaults agree");
    // v2.2.2: the dead telemetryEnabled key is gone (there is no telemetry); a stale stored value is simply dropped
    assert.equal("telemetryEnabled" in normalizeSafety({ telemetryEnabled: true }), false);
    assert.throws(() => normalizeSafety({ preferSafePoolsForLoops: 1 }), /true or false/);
    assert.throws(() => normalizeSafety(null), /object/);
    assert.equal("bogus" in normalizeSafety({ bogus: 1 }), false, "unknown keys dropped");
    assert.equal("telemetryEnabled" in runners.configureSafety({ telemetryEnabled: true }).safety, false, "runner keeps known safety keys only");
    assert.throws(() => normalizeSafety({ claudeMaxConcurrent: 0 }), /integer >= 1/);
    assert.throws(() => normalizeSafety({ claudeMaxConcurrent: 1.5 }), /integer >= 1/);
    assert.throws(() => normalizeSafety({ claudeMaxConcurrent: 11 }), /<= 10/);
    assert.equal(normalizeSafety({ claudeMaxConcurrent: 10 }).claudeMaxConcurrent, 10);
    assert.throws(() => normalizeSafety({ claudeCooldownSec: 121 }), /<= 120/);
    assert.throws(() => normalizeSafety({ claudeCooldownSec: -1 }), /integer >= 0/);
    assert.throws(() => normalizeSafety({ claudeApiKeyMode: "yes" }), /true or false/);
    const d = tmp("safety-store");
    const s = new StateStore({ dataDir: d, swarmStatePath: path.join(d, "shared.json") });
    assert.deepEqual(s.getSafety(), { ...DEFAULT_SAFETY });
    s.setSafety({ claudeMaxConcurrent: 2, claudeCooldownSec: 30 });
    assert.throws(() => s.setSafety({ claudeCooldownSec: "soon" }));
    const reloaded = new StateStore({ dataDir: d, swarmStatePath: path.join(d, "shared.json") });
    assert.equal(reloaded.state.settings.safety.claudeMaxConcurrent, 2);
    assert.equal(reloaded.state.settings.safety.claudeCooldownSec, 30);
    assert.equal(reloaded.state.settings.safety.preferSafePoolsForLoops, false);
  });

  test("concurrency cap: only one claude.exe child at a time; the second run queues", async () => {
    runners.resetClaudeGate();
    runners.configureSafety({ claudeMaxConcurrent: 1, claudeCooldownSec: 0 });
    const d = tmp("fake-claude");
    const js = path.join(d, "fake.js");
    fs.writeFileSync(js, "setTimeout(() => console.log(JSON.stringify({ type: 'result', result: 'ok' })), 300);");
    let bin;
    if (process.platform === "win32") { bin = path.join(d, "claude.cmd"); fs.writeFileSync(bin, `@"${process.execPath}" "${js}"\r\n`); }
    else { bin = path.join(d, "claude"); fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${js}"\n`); fs.chmodSync(bin, 0o755); }
    const provider = { id: "claude", runner: "claude", binPath: bin, model: "claude-opus-5-5" };
    const events = [];
    const h1 = runners.startRun({ provider, prompt: "one", onEvent: (e) => events.push(e.type) });
    const h2 = runners.startRun({ provider, prompt: "two", onEvent: (e) => events.push(e.type) });
    let maxSpawned = 0; let sawQueued = false; let doneBoth = false;
    const both = Promise.all([h1.promise, h2.promise]).then((r) => { doneBoth = true; return r; });
    while (!doneBoth) {
      const runs = runners.listRuns();
      maxSpawned = Math.max(maxSpawned, runs.filter((r) => r.kind === "claude").length);
      if (runs.some((r) => r.kind === "claude-queued")) sawQueued = true;
      await new Promise((r) => setTimeout(r, 15));
    }
    const [r1, r2] = await both;
    assert.equal(maxSpawned, 1, "never more than one claude child");
    assert.ok(sawQueued, "second run waited in the queue");
    assert.ok(events.includes("queued"));
    assert.equal(r1.text, "ok"); assert.equal(r2.text, "ok");
  });

  test("queued claude run can be stopped before it spawns", async () => {
    runners.resetClaudeGate();
    runners.configureSafety({ claudeMaxConcurrent: 1, claudeCooldownSec: 0 });
    const release = await runners.acquireClaudeSlot();
    const h = runners.startRun({ provider: { id: "claude", runner: "claude", binPath: process.execPath }, prompt: "x" });
    assert.ok(runners.listRuns().some((r) => r.runId === h.runId && r.kind === "claude-queued"));
    await runners.stopRun(h.runId);
    const r = await h.promise;
    assert.equal(r.stopped, true); assert.equal(r.ok, false);
    release();
  });

  test("cooldown spaces consecutive claude -p starts (real timer, 1 s)", async () => {
    runners.resetClaudeGate();
    runners.configureSafety({ claudeMaxConcurrent: 5, claudeCooldownSec: 1 });
    const t0 = Date.now();
    const a = await runners.acquireClaudeSlot();
    const b = await runners.acquireClaudeSlot();
    const waited = Date.now() - t0;
    assert.ok(waited >= 950, `second start waited ${waited} ms`);
    a(); b();
  });

  // Deterministic fake clock: time only moves when the test says so; timers fire on advance().
  const fakeClock = () => {
    let t = 1_000_000; const timers = [];
    return {
      now: () => t,
      setTimer: (fn, ms) => { const h = { at: t + ms, fn }; timers.push(h); return h; },
      clearTimer: (h) => { const i = timers.indexOf(h); if (i >= 0) timers.splice(i, 1); },
      advance(ms) { t += ms; for (const h of timers.filter((x) => x.at <= t)) { this.clearTimer(h); h.fn(); } },
      pending: () => timers.length,
    };
  };
  const flush = () => new Promise((r) => setImmediate(r));

  test("claudeMaxConcurrent blocks a 2nd concurrent consumer claude call until the 1st releases (fake clock)", async () => {
    const clk = fakeClock();
    runners.setClaudeClock(clk);
    try {
      runners.resetClaudeGate();
      runners.configureSafety({ claudeMaxConcurrent: 1, claudeCooldownSec: 0 });
      const first = await runners.acquireClaudeSlot();
      assert.equal(runners.claudeStatus().canStartNow, false);
      assert.equal(runners.claudeStatus().waitReason, "concurrency cap reached");
      let second = null;
      runners.acquireClaudeSlot().then((r) => { second = r; });
      await flush();
      assert.equal(second, null, "2nd call is queued, not fired in parallel");
      assert.deepEqual([runners.claudeStatus().active, runners.claudeStatus().queued], [1, 1]);
      clk.advance(60_000); await flush();
      assert.equal(second, null, "time alone does not lift the concurrency cap");
      first(); await flush();
      assert.equal(typeof second, "function", "2nd call starts once the 1st releases");
      assert.equal(runners.claudeStatus().active, 1);
      second();
      assert.equal(runners.claudeStatus().active, 0);
      // cap of 2 lets two run together, the third waits
      runners.configureSafety({ claudeMaxConcurrent: 2, claudeCooldownSec: 0 });
      const got = []; for (let i = 0; i < 3; i++) runners.acquireClaudeSlot().then((r) => got.push(r));
      await flush();
      assert.equal(got.length, 2); assert.equal(runners.claudeStatus().queued, 1);
      got[0](); await flush(); assert.equal(got.length, 3);
      got.slice(1).forEach((r) => r());
    } finally { runners.resetClaudeGate(); runners.setClaudeClock(); }
  });

  test("claudeCooldownSec enforced between consecutive starts, with wait info (fake clock)", async () => {
    const clk = fakeClock();
    runners.setClaudeClock(clk);
    try {
      runners.resetClaudeGate();
      runners.configureSafety({ claudeMaxConcurrent: 5, claudeCooldownSec: 15 });
      assert.equal(runners.claudeStatus().canStartNow, true);
      const a = await runners.acquireClaudeSlot();
      const st = runners.claudeStatus();
      assert.equal(st.cooldownRemainingMs, 15_000); assert.equal(st.waitReason, "cooldown"); assert.equal(st.canStartNow, false);
      let b = null; runners.acquireClaudeSlot().then((r) => { b = r; });
      await flush();
      assert.equal(b, null); assert.equal(clk.pending(), 1, "one wake-up timer scheduled");
      clk.advance(14_999); await flush();
      assert.equal(b, null, "still cooling down at 14.999 s");
      assert.equal(runners.claudeCooldownRemainingMs(), 1);
      clk.advance(1); await flush();
      assert.equal(typeof b, "function", "starts exactly at 15 s");
      a(); b();
      // cooldown 0 -> back-to-back starts allowed
      runners.resetClaudeGate();
      runners.configureSafety({ claudeMaxConcurrent: 5, claudeCooldownSec: 0 });
      const r = await Promise.all([runners.acquireClaudeSlot(), runners.acquireClaudeSlot()]);
      r.forEach((x) => x());
    } finally { runners.resetClaudeGate(); runners.setClaudeClock(); }
  });

  test("claudeApiKeyMode (with a key present) bypasses cooldown + cap under the fake clock", async () => {
    const clk = fakeClock();
    runners.setClaudeClock(clk);
    const saved = process.env.ANTHROPIC_API_KEY;
    try {
      process.env.ANTHROPIC_API_KEY = "placeholder-for-test";
      runners.resetClaudeGate();
      runners.configureSafety({ claudeMaxConcurrent: 1, claudeCooldownSec: 15, claudeApiKeyMode: true });
      const rel = [];
      for (let i = 0; i < 4; i++) rel.push(await runners.acquireClaudeSlot()); // no clock advance needed
      assert.equal(runners.claudeStatus().active, 4);
      assert.equal(runners.claudeStatus().cooldownSec, 0);
      assert.equal(runners.claudeStatus().maxConcurrent, null);
      assert.equal(clk.pending(), 0, "no cooldown timer");
      rel.forEach((r) => r());
      // switching API-key mode off re-arms the consumer-login guard
      runners.resetClaudeGate();
      runners.configureSafety({ claudeMaxConcurrent: 1, claudeCooldownSec: 15, claudeApiKeyMode: false });
      const a = await runners.acquireClaudeSlot(); a();
      let b = null; runners.acquireClaudeSlot().then((r) => { b = r; }); await flush();
      assert.equal(b, null, "cooldown applies again without API-key mode");
      clk.advance(15_000); await flush(); assert.equal(typeof b, "function"); b();
      assert.ok(!JSON.stringify(runners.claudeStatus()).includes("placeholder-for-test"));
    } finally {
      if (saved === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = saved;
      runners.resetClaudeGate(); runners.setClaudeClock();
    }
  });

  test("startRun emits a queued event with wait info when the gate is busy", async () => {
    runners.resetClaudeGate();
    runners.configureSafety({ claudeMaxConcurrent: 1, claudeCooldownSec: 0 });
    const hold = await runners.acquireClaudeSlot();
    const ev = [];
    const h = runners.startRun({ provider: { id: "claude", runner: "claude", binPath: process.execPath }, prompt: "x", onEvent: (e) => ev.push(e) });
    const q = ev.find((e) => e.type === "queued");
    assert.ok(q); assert.match(q.reason, /concurrency cap/); assert.equal(q.active, 1); assert.equal(q.maxConcurrent, 1);
    await runners.stopRun(h.runId); await h.promise; hold();
  });

  test("API-key mode bypasses cooldown and cap only when a key is present", async () => {
    runners.resetClaudeGate();
    const saved = process.env.ANTHROPIC_API_KEY;
    try {
      delete process.env.ANTHROPIC_API_KEY;
      runners.configureSafety({ claudeMaxConcurrent: 1, claudeCooldownSec: 15, claudeApiKeyMode: true });
      assert.equal(runners.apiKeyModeActive(), false, "opt-in alone is not enough");
      assert.equal(runners.claudeLimits().cooldownMs, 15_000);
      process.env.ANTHROPIC_API_KEY = "placeholder-for-test";
      assert.equal(runners.apiKeyModeActive(), true);
      const l = runners.claudeLimits();
      assert.equal(l.cooldownMs, 0); assert.equal(l.maxConcurrent, Infinity);
      const t0 = Date.now();
      const rel = await Promise.all([runners.acquireClaudeSlot(), runners.acquireClaudeSlot(), runners.acquireClaudeSlot()]);
      assert.ok(Date.now() - t0 < 200);
      rel.forEach((r) => r());
      assert.ok(!JSON.stringify(runners.claudeStatus()).includes("placeholder-for-test"), "key never exposed");
    } finally {
      if (saved === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = saved;
    }
  });

  test("router: claude.exe at its cap spills to the next seat; API-key mode lifts it", () => {
    const st = { ...routerFixture({ order: ["claude", "codex", "gclaude"] }), safety: { ...DEFAULT_SAFETY }, claudeActive: DEFAULT_SAFETY.claudeMaxConcurrent };
    st.providers.claude.runner = "claude";
    assert.equal(pickForTask("code", st).providerId, "codex", "claude.exe at its default cap (3) spills");
    assert.equal(pickForTask("code", { ...st, claudeActive: DEFAULT_SAFETY.claudeMaxConcurrent - 1 }).providerId, "claude", "under the cap it keeps its drag-order rank");
    assert.equal(pickForTask("code", { ...st, claudeActive: 1, safety: { ...DEFAULT_SAFETY, claudeMaxConcurrent: 1 } }).providerId, "codex", "a lowered cap spills too");
    assert.equal(pickForTask("code", { ...st, safety: { ...DEFAULT_SAFETY, apiKeyModeActive: true, claudeMaxConcurrent: Infinity } }).providerId, "claude");
    const onlyClaude = { ...st, providers: { claude: st.providers.claude } };
    assert.equal(pickForTask("code", onlyClaude).providerId, "claude", "still usable (queues) when nothing else is free");
  });

  test("router: preferSafePoolsForLoops puts agy / qwen / local ahead of consumer claude.exe in loops", () => {
    const st = { ...routerFixture({ order: ["claude", "gclaude", "codex"] }), safety: { ...DEFAULT_SAFETY, preferSafePoolsForLoops: true } };
    st.providers.claude.runner = "claude"; st.providers.gclaude.runner = "agy"; st.providers.codex.runner = "codex";
    assert.equal(pickForTask("code", st).providerId, "claude", "no loop: plain drag order");
    assert.equal(pickForTask("code", st, { loop: true }).providerId, "gclaude", "loop: safe pool first");
    assert.equal(pickForTask("code", { ...st, safety: { ...DEFAULT_SAFETY, preferSafePoolsForLoops: false } }, { loop: true }).providerId, "claude");
    const saveAgy = { ...st, providers: { claude: st.providers.claude, codex: st.providers.codex, gclaude: { ...st.providers.gclaude, prio: "save" } } };
    assert.equal(pickForTask("code", saveAgy, { loop: true }).providerId, "codex", "SAVE safe pool is not used; non-claude seat preferred");
    const overPace = { ...st, providers: { claude: st.providers.claude, gclaude: { ...st.providers.gclaude, prio: "normal", weeklyDelta: 9 }, codex: { ...st.providers.codex, available: false } } };
    assert.equal(pickForTask("code", overPace, { loop: true }).providerId, "gclaude", "over-pace is never a demotion (WRK-13), so the opt-in loop bias still ranks consumer claude.exe last");
  });

  test("router: isLoop alias demotes only consumer claude.exe; qwen/local never jump ahead of codex; API-key mode removes the bias", () => {
    const providers = {
      claude: { id: "claude", runner: "claude", tier: "flagship", capabilities: ["code", "summarize"], quotaGroup: "claude", prio: "burn", available: true },
      codex: { id: "codex", runner: "codex", tier: "flagship", capabilities: ["code"], quotaGroup: "codex", prio: "burn", available: true },
      qwen: { id: "qwen", runner: "qwen", tier: "budget", capabilities: ["code", "summarize"], quotaGroup: "qwen", prio: "burn", available: true },
      lm: { id: "lm", runner: "local", tier: "local", capabilities: ["code"], quotaGroup: "local", prio: "burn", available: true },
    };
    const st = { protocol: "full_tilt", activeCount: 0, order: ["claude", "codex", "qwen", "lm"], providers, safety: { ...DEFAULT_SAFETY, preferSafePoolsForLoops: true }, claudeActive: 0 };
    assert.equal(pickForTask("code", st).providerId, "claude");
    assert.equal(pickForTask("code", st, { isLoop: true }).providerId, "codex", "isLoop alias works; drag order kept, qwen not promoted");
    assert.equal(pickForTask("code", { ...st, providers: { ...providers, codex: { ...providers.codex, available: false } } }, { isLoop: true }).providerId, "qwen", "next seat in drag order");
    assert.equal(pickForTask("code", { ...st, providers: { ...providers, qwen: { ...providers.qwen, prio: "save" }, lm: { ...providers.lm, prio: "save" } } }, { isLoop: true }).providerId, "codex", "SAVE safe pools skipped; consumer claude last");
    const api = { ...st, safety: { ...DEFAULT_SAFETY, claudeApiKeyMode: true, apiKeyModeActive: true, claudeMaxConcurrent: Infinity } };
    assert.equal(pickForTask("code", api, { isLoop: true }).providerId, "claude", "API-key mode: plain drag order");
    const ranked = rankCandidates(st, Object.values(providers), "worker", { isLoop: true }).map((r) => r.p.id);
    assert.deepEqual(ranked, ["codex", "qwen", "lm", "claude"]);
    assert.equal(pickForTask("code", st, { isLoop: true, manual: "claude" }).providerId, "claude", "manual slash still wins in loops");
  });

  test("runtime: no code path opens the Claude account file (~/.claude + .json)", async () => {
    const accountFile = new RegExp("[\\\\/]\\.claude" + "\\.json$", "i");
    const seen = [];
    const spy = (obj, names) => names.map((n) => {
      const orig = obj[n];
      obj[n] = function (p, ...rest) { seen.push(String(p?.href || p)); return orig.call(this, p, ...rest); };
      return () => { obj[n] = orig; };
    });
    const restore = [
      ...spy(fs, ["readFileSync", "existsSync", "statSync", "openSync", "readdirSync", "createReadStream", "readFile", "accessSync"]),
      ...spy(fs.promises, ["readFile", "open", "stat", "access"]),
    ];
    try {
      const d = tmp("no-account-file");
      const store = new StateStore({ dataDir: d, swarmStatePath: path.join(d, "shared.json") });
      store.setSafety({ claudeCooldownSec: 5 });
      const disc = await discoverAll({ verify: false, skipLocal: true });
      const tel = createTelemetry({ getProviders: async () => disc.providers, getAgyPath: async () => null, agyRunner: async () => parseAgyUsage(AGY_SAMPLE) });
      await tel.get({ force: true });
      runners.configureSafety(store.getSafety()); runners.claudeStatus(); runners.apiKeyModeActive();
    } finally { restore.forEach((r) => r()); }
    assert.ok(seen.length > 0, "spy observed file access");
    assert.deepEqual(seen.filter((p) => accountFile.test(p)), []);
  });

  test("zero telemetry: no reads of the Claude account file and no non-local URLs in server code", () => {
    const accountFile = new RegExp("\\.claude" + "\\.json");
    // The ONLY external endpoint: the user-initiated, bring-your-own-key OpenAI Realtime voice session (Milestone 3).
    // v1.2.5: plus the opt-in (default OFF) GitHub Releases update check: one GET to the public API, release page opened in the browser.
    const ALLOWED_EXTERNAL = { "voice.mjs": ["https://api.openai.com/v1/realtime/sessions", "https://api.openai.com/v1/realtime/client_secrets", "https://api.openai.com/v1/realtime/calls", "https://api.openai.com/v1/realtime",
      // v2.2.1 Read Aloud: OpenAI TTS with the user's own key (explicit click only).
      "https://api.openai.com/v1/audio/speech"], "updater.mjs": ["https://api.github.com", "https://github.com"],
      // v1.2.5 Wave 3: Open PR without gh opens the GitHub compare page in the browser (explicit click only, nothing is sent).
      "git_ops.mjs": ["https://github.com"],
      // v1.2.18 Wave 4 Smart Capability Routing: the read-only YouTube title / caption lookup for a routed YouTube message
      // (YouTube hosts only), and the user's own OpenAI / Gemini API key for the optional API image-generation options.
      "capabilities.mjs": ["https://www.youtube.com", "https://api.openai.com/v1/images/generations", "https://generativelanguage.googleapis.com/v1beta/models/"],
      // v1.2.28 one-click "Update Models" (explicit click only): the user's own saved API key lists its /models; the
      // public models.json is read from raw.githubusercontent.com (host built from a constant, checked before fetch).
      "model_updater.mjs": ["https://api.anthropic.com/v1/models?limit=100", "https://api.openai.com/v1/models"],
      // v1.2.30 live Claude / Fable usage: the same read-only Claude Code OAuth usage endpoint the Claude Code app uses
      // (5 s timeout, no tokens spent; off under the test runner unless a test injects a mock fetch).
      "claude_oauth_usage.mjs": ["https://api.anthropic.com/api/oauth/usage"],
      // v1.3.8 live Codex / GPT Plus usage: the same read-only ChatGPT wham/usage OAuth endpoint the Codex app uses
      // (5 s timeout, no tokens spent; off under the test runner unless a test injects a mock fetch).
      "codex_oauth_usage.mjs": ["https://chatgpt.com/backend-api/wham/usage"],
      // v1.2.34 Voice Engine: Edge Online TTS talks to wss://speech.platform.bing.com (wss, not matched here); the only
      // http literal is the SSML xmlns namespace id (never fetched).
      "edge_tts.mjs": ["http://www.w3.org/2001/10/synthesis"],
      // v1.2.34 Chrome-style address bar: what the user types is searched in the built-in browser (never fetched by Node).
      "browser_engine.mjs": ["https://www.google.com/search?q="],
      // v1.2.34 one-click offline voice models (explicit click only): the sherpa-onnx runtime from the npm registry
      // (sha512-pinned) and the official model archives from k2-fsa/sherpa-onnx GitHub releases (size-pinned).
      "voice_models.mjs": ["https://registry.npmjs.org", "https://github.com/k2-fsa/sherpa-onnx/releases/download"],
      // v1.3.0 app shell CSP connect-src allowlist for optional user-initiated OpenAI Realtime voice (never fetched here).
      "local_open.mjs": ["https://api.openai.com;"],
      // v2.0.0 built-in ad-block WebView2 filter pattern template (never fetched by Node). v2.3 GPU-12: the module doc
      // comment names the two scoped pattern shapes with a literal `<host>` placeholder (exact strings, unfetchable).
      "adblock_rules.mjs": ["https://*.${domain}/*", "https://<host>/*", "https://*.<host>/*"],
      // v2.0.0 CLI watcher (read-only npm version check; auto-update is OFF by default).
      "cli_watcher.mjs": ["https://registry.npmjs.org/${encoded}/latest"],
      // v2.0.0 local plugin URL parser doc/error strings (never fetched by Node).
      "plugins.mjs": ["https://github.com", "https://github.com/<owner>/<repo>@<sha40>"],
      // v2.5.3 built-in browser CLI hint: the reserved documentation address (RFC 2606) in the usage example a bee reads.
      // Exact string only; Node never fetches it.
      // v2.11.0 Media Studio: Higgsfield's own tool server and its public sign-in details (after a click on "Sign in"), and the
      // two websites the handoff opens in the built-in browser (never fetched by Node). Exact strings only.
      "provider_higgsfield.mjs": ["https://mcp.higgsfield.ai/mcp", "https://mcp.higgsfield.ai/.well-known/oauth-protected-resource/mcp", "https://higgsfield.ai/"], "media_studio.mjs": ["https://app.klingai.com/"],
      "orchestrator.mjs": ["https://example.com/page"], "agent_browser_cli.mjs": ["https://example.com/page"] };
    for (const f of fs.readdirSync(path.join(ROOT, "server")).filter((x) => x.endsWith(".mjs"))) {
      const src = fs.readFileSync(path.join(ROOT, "server", f), "utf8");
      // v1.2 MCP manager (explicitly requested): extensions.mjs may READ the Claude Code user config solely to list its
      // mcpServers (values masked, never written). Every other server module must not reference it at all.
      if (f === "extensions.mjs") assert.equal((src.match(new RegExp(accountFile.source, "g")) || []).length, 1, "exactly one read-only reference");
      else assert.ok(!accountFile.test(src), `${f} references the Claude account file`);
      for (const u of src.match(/https?:\/\/[^\s"'`)]+/g) || []) {
        assert.ok(/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\]|\$\{)/.test(u) || (ALLOWED_EXTERNAL[f] || []).includes(u), `${f} has non-local URL ${u}`);
      }
    }
  });
});

// ============================================================ Queen Bee Milestone 1 review fixes
describe("Queen Bee review fixes", () => {
  after(() => { runners.configureSafety({}); runners.resetClaudeGate(); runners.resetLocalGate(); });

  const coders = (over = {}) => {
    const base = {
      fable: { id: "fable", runner: "claude", tier: "flagship", capabilities: ["queen", "plan", "review"], queenOnly: true, readOnly: true, quotaGroup: "claude", defaultPrio: "burn", available: true, model: "claude-fable-5-2" },
      claude: { id: "claude", runner: "claude", tier: "flagship", capabilities: ["code", "fix"], quotaGroup: "claude", defaultPrio: "burn", available: true },
      codex: { id: "codex", runner: "codex", tier: "flagship", capabilities: ["code", "fix"], quotaGroup: "codex", defaultPrio: "burn", available: true },
      gclaude: { id: "gclaude", runner: "agy", tier: "flagship", capabilities: ["code", "fix"], quotaGroup: "agy-3p", defaultPrio: "burn", available: true },
      copilot: { id: "copilot", runner: "copilot", tier: "mid", capabilities: ["code", "fix"], quotaGroup: "copilot", defaultPrio: "burn", available: true },
      qwen: { id: "qwen", runner: "qwen", tier: "budget", capabilities: ["code", "read_heavy"], quotaGroup: "qwen", defaultPrio: "burn", available: true },
      ollama: { id: "ollama", runner: "local", tier: "local", capabilities: ["code", "read_heavy"], quotaGroup: "local", defaultPrio: "burn", available: true },
    };
    for (const [k, v] of Object.entries(over)) base[k] = { ...base[k], ...v };
    return base;
  };
  let orchN = 0;
  const orchFixture = ({ protocol = "full_tilt", safety = {}, providers = coders(), order = ["codex", "gclaude", "copilot", "claude", "qwen", "ollama", "fable"], startRun }) => {
    const d = tmp(`orch-${++orchN}`);
    const store = new StateStore({ dataDir: d, swarmStatePath: path.join(d, "shared.json") });
    store.setSafety(safety);
    store.setProtocol(protocol);
    const getRouterState = async () => buildRouterState({ providers, order, protocol: store.getProtocol(), safety: { ...store.getSafety(), apiKeyModeActive: false } });
    const events = [];
    const orch = new Orchestrator({ store, getRouterState, runners: { startRun }, emit: (type, data) => events.push({ type, data }), launchStaggerMs: 0 });
    return { store, orch, events, dir: d };
  };
  const delayedRun = (track, ms = 25) => ({ provider }) => {
    track.live++; track.peak = Math.max(track.peak, track.live); track.ids.push(provider.id);
    return { runId: `r${track.ids.length}`, pid: null, promise: new Promise((r) => setTimeout(() => { track.live--; r({ ok: true, text: "ok", steps: [], providerId: provider.id }); }, ms)) };
  };

  // ---------------------------------------------------------- FIX 1
  test("FIX 1: under end_now the Queen still answers read-only, but no worker is dispatched and planned.md is untouched", async () => {
    const calls = [];
    const queenText = 'REPLY_TO_USER:\nAll workers are stopped; the parser bug is in lexer.mjs.\n\nDISPATCH_PLAN:\n```json\n[{"task":"Fix the parser","taskType":"fix","provider":"codex"}]\n```\n\nPLANNED_OPS:\n```json\n{"queenSignedOff": true, "ops": [{"op":"tick","match":"Fix parser"}]}\n```';
    const { store, orch } = orchFixture({ protocol: "end_now", startRun: ({ provider, prompt, readOnly }) => {
      calls.push({ id: provider.id, readOnly, prompt });
      return { runId: "q", pid: null, promise: Promise.resolve({ ok: true, text: queenText, steps: [], providerId: provider.id }) };
    } });
    const projDir = tmp("orch-endnow-proj");
    const plan = "# nova-api\n\n## Wave 1\n- [ ] Fix parser\n";
    fs.writeFileSync(path.join(projDir, "planned.md"), plan);
    const proj = store.addProject({ name: "nova-api", path: projDir });
    const th = store.addThread({ projectId: proj.id, title: "q" });
    const r = await orch.handleMessage(th.id, "Where is the parser bug?");
    assert.deepEqual(calls.map((c) => c.id), ["fable"], "only the Queen ran");
    assert.equal(calls[0].readOnly, true);
    assert.match(calls[0].prompt, /END NOW is active/);
    assert.deepEqual({ ok: r.ok, dispatched: r.dispatched, readOnly: r.readOnly, ignoredDispatch: r.ignoredDispatch }, { ok: true, dispatched: 0, readOnly: true, ignoredDispatch: 1 });
    // v1.2.15: the plan END NOW blocked becomes a one-click "switch back to Normal" permission card (never silent)
    assert.deepEqual(store.getMessages(th.id).map((m) => m.role), ["queen", "system"]);
    assert.match(store.getMessages(th.id)[0].text, /parser bug/);
    assert.deepEqual([store.getMessages(th.id)[1].meta.permission.kind, store.getMessages(th.id)[1].meta.permission.status], ["switch_protocol", "pending"]);
    assert.equal(fs.readFileSync(path.join(projDir, "planned.md"), "utf8"), plan, "planned.md untouched under end_now");
    // A manual worker shortcut is still blocked.
    calls.length = 0;
    await orch.handleMessage(th.id, "/a fix it");
    assert.deepEqual(calls, [], "no worker started under end_now");
    assert.match(store.getMessages(th.id).at(-1).text, /Blocked: protocol end_now/);
  });

  // ---------------------------------------------------------- FIX 2
  test("FIX 2: maxParallelWorkers validated (1..12, default 6) and caps full_tilt routing", () => {
    assert.equal(DEFAULT_SAFETY.maxParallelWorkers, 6);
    for (const bad of [0, 13, 2.5, "3", null]) assert.throws(() => normalizeSafety({ maxParallelWorkers: bad }), /maxParallelWorkers/);
    assert.equal(normalizeSafety({ maxParallelWorkers: 12 }).maxParallelWorkers, 12);
    assert.equal(workerCap({ maxParallelWorkers: 5 }), 5); assert.equal(workerCap(null), 6);
    assert.equal(protocolAllowsStart("full_tilt", 2, { maxWorkers: 3 }).ok, true);
    assert.equal(protocolAllowsStart("full_tilt", 3, { maxWorkers: 3 }).ok, false);
    assert.match(protocolAllowsStart("full_tilt", 6).reason, /maxParallelWorkers/);
    const st = { ...routerFixture({ activeCount: 6 }), safety: { ...DEFAULT_SAFETY } };
    assert.equal(pickForTask("code", st).blocked, "protocol", "7th concurrent worker refused at the default cap");
    assert.equal(pickForTask("code", { ...st, safety: { ...DEFAULT_SAFETY, maxParallelWorkers: 7 } }).ok, true);
    const st3 = { ...routerFixture({ activeCount: 3 }), safety: { ...DEFAULT_SAFETY, maxParallelWorkers: 3 } };
    assert.equal(pickForTask("code", st3).blocked, "protocol", "a lowered cap is enforced too");
  });

  test("FIX 2: full_tilt with 10 dispatch items never runs more than maxParallelWorkers CLIs at once", async () => {
    const items = Array.from({ length: 10 }, (_, i) => ({ task: `task ${i}`, taskType: "code" }));
    for (const cap of [3, 2]) {
      const track = { live: 0, peak: 0, ids: [] };
      const { orch } = orchFixture({ safety: { maxParallelWorkers: cap }, startRun: delayedRun(track) });
      const res = await orch.runWorkers({ threadId: null, items });
      assert.equal(track.ids.length, 10, "every item eventually ran");
      assert.equal(track.peak, cap, `peak concurrency == maxParallelWorkers (${cap})`);
      assert.equal(res.filter((r) => r.ok).length, 10);
      assert.deepEqual(orch.workerSlots(), { inUse: 0, queued: 0, max: cap, active: 0 });
    }
  });

  test("FIX 2: END NOW cancels full_tilt items still queued for a worker slot", async () => {
    const pending = [];
    const { store, orch } = orchFixture({ safety: { maxParallelWorkers: 1 }, startRun: ({ provider }) => {
      let done; const promise = new Promise((r) => { done = r; });
      pending.push(() => done({ ok: true, text: "ok", steps: [], providerId: provider.id }));
      return { runId: "r", pid: null, promise };
    } });
    const run = orch.runWorkers({ threadId: null, items: Array.from({ length: 4 }, (_, i) => ({ task: `t${i}`, taskType: "code" })) });
    while (!pending.length) await new Promise((r) => setImmediate(r));
    assert.equal(orch.workerSlots().queued, 3);
    store.latchProtocol("end_now");
    assert.equal(orch.cancelQueued("protocol end_now"), 3);
    pending[0]();
    const res = await run;
    assert.equal(pending.length, 1, "no queued item started after END NOW");
    assert.equal(res.filter((r) => r.blocked).length, 3);
    assert.ok(res.filter((r) => r.blocked).every((r) => /end_now/.test(r.reason)));
  });

  test("FIX 2: localMaxConcurrent (1..4, default 1) - only one local inference at a time; queued local runs can be stopped", async () => {
    assert.equal(DEFAULT_SAFETY.localMaxConcurrent, 1);
    for (const bad of [0, 5, 1.5, "1"]) assert.throws(() => normalizeSafety({ localMaxConcurrent: bad }), /localMaxConcurrent/);
    let live = 0; let peak = 0;
    const srv = http.createServer((req, res) => {
      live++; peak = Math.max(peak, live); req.resume();
      setTimeout(() => { res.writeHead(200, { "content-type": "application/x-ndjson" }); res.end(JSON.stringify({ message: { content: "ok" } }) + "\n"); live--; }, 80);
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const provider = { id: "ollama", runner: "local", localKind: "ollama", baseUrl: `http://127.0.0.1:${srv.address().port}`, model: "llama-demo:8b" };
    try {
      for (const cap of [1, 2]) {
        runners.resetLocalGate();
        runners.configureSafety({ localMaxConcurrent: cap });
        peak = 0;
        const ev = [];
        const hs = [0, 1, 2].map(() => runners.startRun({ provider, prompt: "hi", onEvent: (e) => ev.push(e.type) }));
        assert.deepEqual(runners.localStatus(), { active: cap, queued: 3 - cap, maxConcurrent: cap });
        assert.ok(ev.includes("queued"), "queued event emitted");
        const rs = await Promise.all(hs.map((h) => h.promise));
        assert.ok(rs.every((r) => r.ok && r.text === "ok"));
        assert.equal(peak, cap, `peak local inferences == localMaxConcurrent (${cap})`);
      }
      runners.resetLocalGate();
      runners.configureSafety({ localMaxConcurrent: 1 });
      const a = runners.startRun({ provider, prompt: "a" });
      const b = runners.startRun({ provider, prompt: "b" });
      assert.ok(runners.listRuns().some((r) => r.runId === b.runId && r.kind === "local-queued"));
      await runners.stopRun(b.runId);
      const rb = await b.promise;
      assert.equal(rb.stopped, true); assert.equal(rb.error, "cancelled while queued");
      assert.equal((await a.promise).ok, true);
      assert.deepEqual(runners.localStatus(), { active: 0, queued: 0, maxConcurrent: 1 });
    } finally { await new Promise((r) => srv.close(r)); runners.configureSafety({}); }
  });

  test("FIX 2: explicit settings.localModel, else auto-pick the smallest chat model (never blindly index 0)", async () => {
    assert.equal(modelParamsB("qwen-demo:7b"), 7); assert.equal(modelParamsB("tiny-270m"), 0.27); assert.equal(modelParamsB("plain"), null);
    const models = ["big-demo:70b", "nomic-embed-text:latest", "mid-demo:8b", "small-demo:1.5b"];
    assert.deepEqual(pickLocalModel(models), { model: "small-demo:1.5b", source: "auto" });
    assert.deepEqual(pickLocalModel(models, { preferred: "mid-demo:8b" }), { model: "mid-demo:8b", source: "configured" });
    assert.deepEqual(pickLocalModel(["llama-demo:latest"], { preferred: "llama-demo" }), { model: "llama-demo:latest", source: "configured" });
    assert.equal(pickLocalModel(models, { preferred: "gone-model" }).missing, "gone-model", "missing preference reported, auto fallback used");
    assert.equal(pickLocalModel(["b", "a"], { sizes: { a: 10, b: 99 } }).model, "a", "reported byte size wins");
    assert.deepEqual(pickLocalModel([]), { model: "", source: "none" });
    assert.equal(normalizeLocalModel("  mid-demo:8b "), "mid-demo:8b");
    assert.throws(() => normalizeLocalModel(3)); assert.throws(() => normalizeLocalModel("a\nb"));
    const fetchImpl = async (url) => ({ ok: true, json: async () => (String(url).endsWith("/api/tags")
      ? { models: [{ name: "big-demo:70b", size: 40e9 }, { name: "small-demo:3b", size: 2e9 }] } : { data: [] }) });
    const auto = await discoverAll({ fetchImpl, skipPath: true, env: { PATH: "" }, overrides: {} });
    assert.equal(auto.providers.ollama.model, "small-demo:3b", "auto-picks smallest, not index 0");
    const pinned = await discoverAll({ fetchImpl, skipPath: true, env: { PATH: "" }, localModel: "big-demo:70b" });
    assert.equal(pinned.providers.ollama.model, "big-demo:70b"); assert.equal(pinned.providers.ollama.modelSource, "configured");
    const d = tmp("store-localmodel");
    const s = new StateStore({ dataDir: d, swarmStatePath: path.join(d, "x.json") });
    assert.equal(s.state.settings.localModel, "");
    assert.throws(() => s.updateSettings({ localModel: {} }));
    s.updateSettings({ localModel: "small-demo:3b" });
    assert.equal(new StateStore({ dataDir: d, swarmStatePath: path.join(d, "x.json") }).state.settings.localModel, "small-demo:3b");
  });

  // ---------------------------------------------------------- FIX 3
  test("FIX 3: stale telemetry (> 2 min) is refreshed before routing; concurrent checks share one refresh", async () => {
    let t = 5_000_000; let provCalls = 0; let agyCalls = 0; let pct = 50;
    const d = tmp("tele-fresh");
    const tel = createTelemetry({
      getProviders: async () => { provCalls++; return { gclaude: { label: "G", tier: "flagship", available: true }, codex: { label: "C", tier: "flagship", available: true } }; },
      getAgyPath: async () => "agy",
      agyRunner: async () => { agyCalls++; await new Promise((r) => setTimeout(r, 10)); return { ok: true, buckets: {}, providers: { gclaude: { source: "agy", weeklyPct: pct } } }; },
      paths: { claudeRl: path.join(d, "a.json"), fableRl: path.join(d, "b.json"), codexRl: path.join(d, "c.json"), codexSessions: path.join(d, "s") },
      now: () => t,
    });
    assert.equal(tel.lastTelemetryAt, 0); assert.equal(tel.isStale(), true);
    const five = await Promise.all(Array.from({ length: 5 }, () => tel.ensureFresh()));
    assert.equal(tel.refreshCount, 1, "5 concurrent checks -> 1 refresh"); assert.equal(agyCalls, 1); assert.equal(provCalls, 1);
    assert.ok(five.every((x) => x === five[0]));
    assert.equal(tel.lastTelemetryAt, t);
    t += 119_000; pct = 99;
    assert.equal((await tel.ensureFresh()).providers.gclaude.weeklyPct, 50, "still fresh at 1:59 -> no refresh");
    assert.equal(tel.refreshCount, 1);
    t += 2_000; // 2:01 old
    const fresh = await tel.ensureFresh();
    assert.equal(tel.refreshCount, 2); assert.equal(fresh.providers.gclaude.weeklyPct, 99);
    const rs = buildRouterState({ providers: coders(), telemetry: fresh.providers, order: ["gclaude", "codex"], protocol: "normal" });
    assert.equal(pickForTask("code", rs).providerId, "codex", "98 % cap checked against refreshed numbers");
    t += 11;
    await tel.ensureFresh({ maxAgeMs: 10 });
    assert.equal(tel.refreshCount, 3, "max age is configurable");
  });

  test("FIX 3: server routing auto-refreshes stale telemetry (telemetryMaxAgeMs) before checking caps", async () => {
    let agyCalls = 0; let pct = 10;
    const dataDir = tmp("server-fresh");
    const providers = { gclaude: { ...coders().gclaude, label: "G", binPath: "fake" }, codex: { ...coders().codex, label: "C", binPath: "fake" } };
    const app2 = await startServer({
      port: 0, dataDir, swarmStatePath: path.join(dataDir, "shared.json"), telemetryMaxAgeMs: 40, hardwareOptions: TEST_HARDWARE,
      runners: { ...runners, startRun: () => { throw new Error("not used"); } },
      discover: async () => ({ at: Date.now(), clis: { agy: { cli: "agy", found: true, path: "fake-agy" } }, local: {}, providers }),
      agyRunner: async () => { agyCalls++; return { ok: true, buckets: {}, providers: { gclaude: { source: "agy", weeklyPct: pct } } }; },
      telemetryPaths: { claudeRl: path.join(dataDir, "n1.json"), fableRl: path.join(dataDir, "n2.json"), codexRl: path.join(dataDir, "n3.json"), codexSessions: path.join(dataDir, "ns") },
    });
    try {
      await app2.store.setPriority({ order: ["gclaude", "codex"] });
      const st1 = await app2.orchestrator.routerState();
      assert.equal(st1.providers.gclaude.weeklyPct, 10); assert.equal(pickForTask("code", st1).providerId, "gclaude");
      await app2.orchestrator.routerState();
      assert.equal(agyCalls, 1, "fresh telemetry is reused");
      pct = 99;
      await new Promise((r) => setTimeout(r, 60));
      const sts = await Promise.all([1, 2, 3, 4].map(() => app2.orchestrator.routerState()));
      assert.equal(agyCalls, 2, "stale -> exactly one coalesced refresh");
      assert.ok(sts.every((s) => s.providers.gclaude.weeklyPct === 99));
      assert.equal(pickForTask("code", sts[0]).providerId, "codex", "gclaude at 99 % is skipped on fresh data");
    } finally { await app2.close(); }
  });

  // ---------------------------------------------------------- FIX 4
  test("FIX 4: only genuine automated loops are loops; a plain 2-task batch / full_tilt wave keeps the drag order", async () => {
    assert.equal(Orchestrator.isLoopItem({ task: "a" }), false);
    assert.equal(Orchestrator.isLoopItem({ task: "a", loop: true }), true);
    assert.equal(Orchestrator.isLoopItem({ task: "a", isLoop: true }), true);
    assert.equal(Orchestrator.isLoopItem({ task: "a" }, { rework: true }), true);
    assert.equal(Orchestrator.isLoopItem({ task: "a", loop: true }, { manual: true }), false);
    for (const protocol of ["normal", "full_tilt"]) {
      const track = { live: 0, peak: 0, ids: [] };
      const { orch, store } = orchFixture({ protocol, order: ["claude", "codex", "qwen"], providers: coders({ gclaude: { available: false }, copilot: { available: false }, ollama: { available: false } }), startRun: delayedRun(track, 5) });
      store.setSafety({ preferSafePoolsForLoops: true });
      await orch.runWorkers({ threadId: null, items: [{ task: "a", taskType: "code" }] });
      assert.deepEqual(track.ids, ["claude"], `${protocol}: single task -> #1 in drag order`);
      track.ids.length = 0;
      await orch.runWorkers({ threadId: null, items: [{ task: "a", taskType: "code", loop: true }] });
      assert.deepEqual(track.ids, ["codex"], `${protocol}: flagged loop demotes consumer claude.exe to after codex`);
    }
    const track = { live: 0, peak: 0, ids: [] };
    const { orch } = orchFixture({ protocol: "normal", order: ["claude", "codex"], providers: coders({ gclaude: { available: false }, copilot: { available: false }, qwen: { available: false }, ollama: { available: false } }), startRun: delayedRun(track, 5) });
    await orch.runWorkers({ threadId: null, items: [{ task: "a", taskType: "code" }, { task: "b", taskType: "code" }] });
    assert.deepEqual(track.ids, ["claude", "claude"], "2-task batch is NOT treated as a loop");
  });

  test("FIX 4: loop bias demotes ONLY consumer claude.exe; codex / gclaude / copilot keep exact drag order, qwen / local never jump ahead", () => {
    const st = buildRouterState({ providers: coders(), order: ["claude", "codex", "copilot", "gclaude", "qwen", "ollama"], protocol: "full_tilt", safety: { ...DEFAULT_SAFETY, preferSafePoolsForLoops: true, apiKeyModeActive: false } });
    const ranked = (o = {}) => rankCandidates(st, Object.values(st.providers).filter((p) => !p.queenOnly), "worker", o).map((r) => r.p.id);
    assert.deepEqual(ranked(), ["claude", "codex", "copilot", "gclaude", "qwen", "ollama"]);
    assert.deepEqual(ranked({ loop: true }), ["codex", "copilot", "gclaude", "qwen", "ollama", "claude"], "only claude moved");
    assert.equal(pickForTask("code", st, { loop: true }).providerId, "codex", "Codex keeps its drag slot - no tiny local model ahead of it");
    assert.equal(pickForTask("code", { ...st, order: ["codex", "ollama", "qwen", "claude"] }, { loop: true }).providerId, "codex");
    const noPref = { ...st, safety: { ...st.safety, preferSafePoolsForLoops: false } };
    assert.equal(pickForTask("code", noPref, { loop: true }).providerId, "claude", "preference off -> plain drag order");
    const apiKey = { ...st, safety: { ...st.safety, claudeApiKeyMode: true, apiKeyModeActive: true } };
    assert.equal(pickForTask("code", apiKey, { loop: true }).providerId, "claude", "API-key mode -> no consumer-login bias");
    const onlyClaude = buildRouterState({ providers: { claude: coders().claude }, order: ["claude"], protocol: "full_tilt", safety: { ...DEFAULT_SAFETY } });
    assert.equal(pickForTask("code", onlyClaude, { loop: true }).providerId, "claude", "still usable when nothing else is eligible");
  });

  // ---------------------------------------------------------- FIX 5
  test("FIX 5: a worker always leaves the active set even when state saves AND the runner throw (NORMAL never jams)", async () => {
    let starts = 0;
    const { store, orch, events } = orchFixture({ protocol: "normal", startRun: () => {
      starts++;
      if (starts === 1) return { runId: "r1", pid: null, promise: Promise.reject(new Error("runner crashed mid-run")) };
      if (starts === 2) throw new Error("spawn failed");
      return { runId: "r3", pid: null, promise: Promise.resolve({ ok: true, text: "fine", steps: [] }) };
    } });
    store.save = () => { throw Object.assign(new Error("EPERM: operation not permitted, rename 'state.json'"), { code: "EPERM" }); };
    const res = await orch.runWorkers({ threadId: null, items: ["a", "b", "c"].map((task) => ({ task, taskType: "code" })) });
    assert.equal(starts, 3, "each sequential NORMAL item could still start after the previous one crashed");
    assert.match(res[0].error, /runner crashed/); assert.match(res[1].error, /spawn failed/); assert.equal(res[2].ok, true);
    assert.equal(orch.activeWorkers.size, 0, "active set empty");
    assert.equal(orch.workerSlots().inUse, 0, "worker slots released");
    assert.ok(events.some((e) => e.type === "error" && /state save failed/.test(e.data.error)), "save errors are reported");
    const st = await orch.routerState();
    assert.equal(st.activeCount, 0);
    assert.equal(pickForTask("code", st).ok, true, "NORMAL protocol can start the next worker");
  });

  test("FIX 5: atomic rename retries EPERM / EBUSY / EACCES (15 x 40 ms), never other errors", () => {
    const err = (code) => Object.assign(new Error(code), { code });
    let n = 0; const slept = [];
    assert.equal(renameWithRetry("a", "b", { renameImpl: () => { if (++n < 4) throw err(["EBUSY", "EPERM", "EACCES"][n - 1]); }, sleepImpl: (ms) => slept.push(ms) }), 4);
    assert.deepEqual(slept, [40, 40, 40]);
    n = 0;
    assert.throws(() => renameWithRetry("a", "b", { renameImpl: () => { n++; throw err("EPERM"); }, sleepImpl: () => {} }), /EPERM/);
    assert.equal(n, 16, "1 try + 15 retries");
    n = 0;
    assert.throws(() => renameWithRetry("a", "b", { renameImpl: () => { n++; throw err("ENOENT"); }, sleepImpl: () => {} }), /ENOENT/);
    assert.equal(n, 1, "non-transient errors are not retried");
    // Real file + real default sleep: a target briefly locked twice still gets written, no temp files left.
    const d = tmp("rename-retry"); const target = path.join(d, "state.json");
    let fails = 2; const t0 = Date.now();
    writeFileAtomic(target, '{"ok":true}', { renameImpl: (a, b) => { if (fails-- > 0) throw err("EBUSY"); fs.renameSync(a, b); } });
    assert.ok(Date.now() - t0 >= 70, "default 40 ms back-off used");
    assert.equal(fs.readFileSync(target, "utf8"), '{"ok":true}');
    assert.throws(() => writeFileAtomic(target, "x", { renameImpl: () => { throw err("EACCES"); }, sleepImpl: () => {} }), /EACCES/);
    assert.deepEqual(fs.readdirSync(d), ["state.json"], "temp files cleaned up after success and after final failure");
  });

  // ---------------------------------------------------------- hygiene
  test("HYGIENE: isLocalUrl rejects look-alike hostnames (10.example.com, 192.168.evil.com) and accepts only real local IPs", () => {
    for (const u of ["http://127.0.0.1:11434", "http://localhost:1234", "http://[::1]:8080", "http://10.0.0.5:11434", "http://192.168.1.20:1234", "http://172.16.0.1", "http://172.31.255.254"]) assert.equal(isLocalUrl(u), true, u);
    for (const u of ["http://10.example.com", "http://192.168.evil.com", "http://172.16.evil.com", "http://10.0.0.1.evil.com", "http://172.32.0.1", "http://172.15.0.1", "http://192.169.0.1", "http://256.0.0.1", "http://localhost.evil.com", "http://user:pw@127.0.0.1", "ftp://127.0.0.1", "not a url"]) assert.equal(isLocalUrl(u), false, u);
  });

  test("HYGIENE: ANTHROPIC_API_KEY is stripped from the claude.exe child env unless claudeApiKeyMode is on", async () => {
    runners.configureSafety({ claudeApiKeyMode: false });
    const env = runners.claudeChildEnv({ ANTHROPIC_API_KEY: "placeholder", anthropic_api_key: "placeholder2", PATH: "p" });
    assert.equal("ANTHROPIC_API_KEY" in env, false); assert.equal("anthropic_api_key" in env, false);
    assert.equal(env.PATH, "p"); assert.equal(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, "1");
    runners.configureSafety({ claudeApiKeyMode: true });
    assert.equal(runners.claudeChildEnv({ ANTHROPIC_API_KEY: "placeholder" }).ANTHROPIC_API_KEY, "placeholder");
    // End to end: a fake claude binary reports whether it can see the key.
    const d = tmp("fake-claude-env");
    const js = path.join(d, "fake.js");
    fs.writeFileSync(js, "console.log(JSON.stringify({ type: 'result', result: process.env.ANTHROPIC_API_KEY ? 'has-key' : 'no-key' }));");
    let bin;
    if (process.platform === "win32") { bin = path.join(d, "claude.cmd"); fs.writeFileSync(bin, `@"${process.execPath}" "${js}"\r\n`); }
    else { bin = path.join(d, "claude"); fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${js}"\n`); fs.chmodSync(bin, 0o755); }
    const saved = process.env.ANTHROPIC_API_KEY;
    try {
      process.env.ANTHROPIC_API_KEY = "placeholder-for-test";
      const provider = { id: "claude", runner: "claude", binPath: bin, model: "claude-opus-5-5" };
      for (const [mode, expected] of [[false, "no-key"], [true, "has-key"]]) {
        runners.resetClaudeGate();
        runners.configureSafety({ claudeApiKeyMode: mode, claudeCooldownSec: 0 });
        const r = await runners.startRun({ provider, prompt: "x" }).promise;
        assert.equal(r.text, expected, `claudeApiKeyMode=${mode}`);
      }
    } finally {
      if (saved === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = saved;
      runners.configureSafety({}); runners.resetClaudeGate();
    }
  });
});

// ============================================================ live HTTP server
describe("HTTP server on 127.0.0.1:0", () => {
  let app; let base; const calls = []; let sse; const events = []; let testRunners;
  const projDir = tmp("server-project");
  fs.writeFileSync(path.join(projDir, "planned.md"), "# atlas-web plan\n\n## Wave 1\n- [ ] Scan error logs\n- [ ] Fix parser\n");

  const fakeProviders = {
    fable: { id: "fable", label: "Queen", tier: "flagship", runner: "claude", binPath: "fake", capabilities: ["queen", "plan", "review"], queenOnly: true, quotaGroup: "claude", defaultPrio: "burn", available: true, model: "claude-fable-5-2" },
    claude: { id: "claude", label: "Claude", tier: "flagship", runner: "claude", binPath: "fake", capabilities: ["code", "fix", "read_heavy"], quotaGroup: "claude", defaultPrio: "burn", available: true, model: "claude-opus-5-5" },
    qwen: { id: "qwen", label: "Qwen", tier: "budget", runner: "qwen", binPath: "fake", capabilities: ["read_heavy", "web_research", "code"], quotaGroup: "qwen", defaultPrio: "burn", available: true },
    ollama: { id: "ollama", label: "Ollama", tier: "local", runner: "local", capabilities: ["read_heavy", "summarize"], quotaGroup: "local", defaultPrio: "burn", available: true, model: "llama-demo" },
  };
  let queenCalls = 0;
  const fakeStartRun = ({ provider, prompt, readOnly, onEvent }) => {
    calls.push({ id: provider.id, readOnly });
    let text;
    if (provider.id === "fable") {
      queenCalls++;
      text = queenCalls === 1
        ? 'REPLY_TO_USER:\nDispatching a log scan.\n\nDISPATCH_PLAN:\n```json\n[{"task":"Scan error logs","taskType":"read_heavy"}]\n```\n\nPLANNED_OPS:\n```json\n{"queenSignedOff": false, "ops": [{"op":"tick","match":"Scan error logs"}]}\n```'
        : 'REPLY_TO_USER:\nReviewed: scan is good.\n\nDISPATCH_PLAN:\n```json\n[]\n```\n\nPLANNED_OPS:\n```json\n{"queenSignedOff": true, "ops": [{"op":"tick","match":"Scan error logs"}]}\n```';
    } else {
      text = `worker ${provider.id} output for: ${prompt.split("\n").pop()}`;
    }
    onEvent?.({ type: "text", text });
    return { runId: "fake_" + calls.length, pid: null, promise: Promise.resolve({ ok: true, code: 0, stopped: false, text, steps: [], providerId: provider.id }) };
  };

  before(async () => {
    const dataDir = tmp("server-data");
    app = await startServer({
      port: 0,
      hardwareOptions: TEST_HARDWARE,
      dataDir,
      swarmStatePath: path.join(dataDir, "shared-swarm.json"),
      runners: (testRunners = { ...runners, startRun: fakeStartRun }),
      discover: async () => ({ at: Date.now(), clis: { agy: { cli: "agy", found: true, path: "fake-agy" } }, local: {}, providers: fakeProviders }),
      agyRunner: async () => parseAgyUsage(AGY_SAMPLE),
      telemetryPaths: { claudeRl: path.join(dataDir, "none1.json"), fableRl: path.join(dataDir, "none2.json"), codexRl: path.join(dataDir, "none3.json"), codexSessions: path.join(dataDir, "none-sessions") },
    });
    base = app.url;
    assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/);
    await new Promise((resolve, reject) => {
      sse = http.get(`${base}/api/events`, (res) => {
        res.setEncoding("utf8");
        let buf = "";
        res.on("data", (c) => {
          buf += c;
          let i;
          while ((i = buf.indexOf("\n\n")) >= 0) {
            const block = buf.slice(0, i); buf = buf.slice(i + 2);
            const ev = /^event: (.+)$/m.exec(block)?.[1]; const data = /^data: (.+)$/m.exec(block)?.[1];
            if (ev && data) events.push({ type: ev, data: JSON.parse(data).data });
          }
        });
        resolve();
      });
      sse.on("error", reject);
    });
  });

  after(async () => {
    sse?.destroy();
    await app?.close();
  });

  const post = (p, body) => fetch(base + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const waitFor = async (pred, ms = 5000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { const r = pred(); if (r) return r; await new Promise((r2) => setTimeout(r2, 25)); }
    throw new Error("timeout waiting for condition");
  };

  test("GET /api/health", async () => {
    const r = await fetch(base + "/api/health");
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.ok, true); assert.equal(j.name, "hivemind-desktop"); assert.equal(j.storage, "standalone");
  });

  test("GET /api/state + /api/providers (agy telemetry merged)", async () => {
    const s = await (await fetch(base + "/api/state")).json();
    assert.equal(s.protocol, "normal"); assert.ok(Array.isArray(s.projects)); assert.ok(Array.isArray(s.activeRuns));
    const p = await (await fetch(base + "/api/providers")).json();
    assert.ok(p.providers.length >= 4);
    assert.equal(p.telemetry.pacePerHour, 0.5952);
    assert.equal(p.telemetry.agy.ok, true);
    assert.ok(p.telemetry.agy.buckets["3p-weekly"]);
  });

  test("non-loopback Host header is rejected; non-JSON POST rejected", async () => {
    const status = await new Promise((resolve) => {
      const u = new URL(base);
      http.get({ host: u.hostname, port: u.port, path: "/api/health", headers: { host: "evil.example:80" } }, (res) => { res.resume(); resolve(res.statusCode); });
    });
    assert.equal(status, 403);
    const r = await fetch(base + "/api/protocol", { method: "POST", headers: { "content-type": "text/plain" }, body: "protocol=end_now" });
    assert.equal(r.status, 415);
  });

  test("POST /api/protocol emits SSE event; end_now kills a dummy child process tree", async () => {
    const r1 = await post("/api/protocol", { protocol: "full_tilt" });
    assert.equal((await r1.json()).protocol, "full_tilt");
    await waitFor(() => events.find((e) => e.type === "protocol" && e.data.protocol === "full_tilt"));

    const dummy = runners.spawnTracked(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { providerId: "dummy", label: "sleep" });
    assert.ok(dummy.pid > 0);
    assert.ok(runners.listRuns().some((x) => x.pid === dummy.pid));
    const r = await post("/api/protocol", { protocol: "end_now" });
    const j = await r.json();
    assert.equal(j.protocol, "end_now");
    assert.ok(j.killed.some((k) => k.pid === dummy.pid && k.ok), JSON.stringify(j.killed));
    const exit = await Promise.race([dummy.done, new Promise((_, rej) => setTimeout(() => rej(new Error("child still alive")), 5000))]);
    assert.ok(exit.stopped);
    assert.throws(() => process.kill(dummy.pid, 0), "process is gone");
    assert.equal(runners.listRuns().length, 0);
    const bad = await post("/api/protocol", { protocol: "warp_speed" });
    assert.equal(bad.status, 400);
  });

  test("POST /api/workers/:id/stop stops a running process", async () => {
    await post("/api/protocol", { protocol: "normal" });
    const dummy = runners.spawnTracked(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { providerId: "dummy" });
    const r = await post(`/api/workers/${dummy.runId}/stop`, {});
    assert.equal(r.status, 200);
    await dummy.done;
    assert.equal((await post("/api/workers/unknown_run/stop", {})).status, 404);
  });

  test("projects + threads + message: Queen plans, read_heavy follows drag order, Queen reviews and ticks planned.md", async () => {
    const pr = await post("/api/projects", { name: "atlas-web", path: projDir });
    assert.equal(pr.status, 201);
    const proj = await pr.json();
    assert.ok(proj.plannedPath.endsWith("planned.md"));
    const th = await (await post("/api/threads", { projectId: proj.id, title: "Logs" })).json();
    assert.ok(th.id);
    const m = await post(`/api/threads/${th.id}/message`, { text: "Please check the error logs" });
    assert.equal(m.status, 202);
    await waitFor(() => events.find((e) => e.type === "orchestrator" && e.data.threadId === th.id && e.data.phase === "done"));
    assert.deepEqual(calls.map((c) => c.id), ["fable", "claude", "fable"], "read_heavy -> first capable seat in Model Controls drag order");
    assert.equal(calls[0].readOnly, true, "Queen runs read-only");
    const msgs = await (await fetch(`${base}/api/threads/${th.id}/messages`)).json();
    assert.deepEqual(msgs.map((x) => x.role), ["user", "queen", "worker", "queen"]);
    assert.equal(msgs[1].text, "Dispatching a log scan.");
    const plan = fs.readFileSync(path.join(projDir, "planned.md"), "utf8");
    assert.ok(plan.includes("- [x] Scan error logs"), "ticked only after signed-off review");
    assert.ok(plan.includes("- [ ] Fix parser"));
    assert.ok(events.some((e) => e.type === "worker_event"));
    assert.ok(events.some((e) => e.type === "planned" && e.data.written));
  });

  test("manual /o shortcut goes straight to the named worker, then mandatory Queen review", async () => {
    calls.length = 0;
    const s = await (await fetch(base + "/api/state")).json();
    const th = s.threads[0];
    await post(`/api/threads/${th.id}/message`, { text: "/o /high fix the parser" });
    await waitFor(() => calls.length >= 2 && events.filter((e) => e.type === "orchestrator" && e.data.phase === "done").length >= 2);
    assert.deepEqual(calls.map((c) => c.id), ["claude", "fable"]);
  });

  test("GET /api/providers + /api/state include the slash-command table tagged with availability", async () => {
    for (const ep of ["/api/providers", "/api/state"]) {
      const j = await (await fetch(base + ep)).json();
      assert.ok(Array.isArray(j.slashCommands), ep);
      const row = (c) => j.slashCommands.find((r) => r.cmd === c);
      for (const c of ["/q", "/qwen", "/c", "/copilot", "/l", "/local", "/ollama", "/d", "/aider", "/oc", "/opencode", "/g", "/o", "/f", "/a", "/n", "/low", "/med", "/high", "/extra"]) assert.ok(row(c), `${ep} has ${c}`);
      assert.equal(row("/h"), undefined, `${ep}: /h removed`);
      assert.equal(row("/q").available, true, `${ep}: qwen installed`);
      assert.equal(row("/ollama").available, true, `${ep}: local server up`);
      assert.equal(row("/o").available, true);
      assert.equal(row("/c").available, false, `${ep}: copilot not installed`);
      assert.equal(row("/oc").provider, "opencode");
    }
  });

  test("POST /api/safety drops the removed telemetryEnabled key and reports claude gate wait info", async () => {
    assert.equal((await post("/api/safety", { telemetryEnabled: true })).status, 200);
    assert.equal((await post("/api/settings", { safety: { claudeApiKeyMode: "on" } })).status, 400);
    const g = await (await fetch(base + "/api/safety")).json();
    assert.equal("telemetryEnabled" in g.safety, false);
    assert.equal(typeof g.claude.cooldownRemainingMs, "number");
    assert.equal(typeof g.claude.canStartNow, "boolean");
  });

  test("safety endpoints: GET/POST /api/safety and settings.safety validation", async () => {
    const g = await (await fetch(base + "/api/safety")).json();
    assert.equal(g.safety.claudeMaxConcurrent, 3); assert.equal(g.safety.claudeCooldownSec, 5);
    assert.equal(g.claude.maxConcurrent, 3); assert.equal(g.claude.cooldownSec, 5);
    const r = await post("/api/safety", { claudeMaxConcurrent: 2, preferSafePoolsForLoops: false });
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.safety.claudeMaxConcurrent, 2); assert.equal(j.claude.maxConcurrent, 2, "runner gate reconfigured live");
    assert.equal((await post("/api/safety", { claudeMaxConcurrent: 0 })).status, 400);
    assert.equal((await post("/api/settings", { safety: { claudeCooldownSec: -5 } })).status, 400);
    const s = await (await post("/api/settings", { safety: { claudeCooldownSec: 20 } })).json();
    assert.equal(s.safety.claudeCooldownSec, 20); assert.equal(s.safety.claudeMaxConcurrent, 2);
    const st = await (await fetch(base + "/api/state")).json();
    assert.equal(st.settings.safety.claudeCooldownSec, 20);
    await post("/api/safety", { ...DEFAULT_SAFETY });
  });

  test("priority + sync toggle endpoints", async () => {
    const r = await (await post("/api/priority", { order: ["qwen", "claude"], id: "claude", prio: "save" })).json();
    assert.equal(r.order[0], "qwen"); assert.equal(r.priorities.claude, "save");
    assert.equal((await post("/api/priority", { id: "claude", prio: "turbo" })).status, 400);
    const sy = await (await post("/api/sync-antigravity", { enabled: false })).json();
    assert.equal(sy.syncAntigravity, false);
  });

  test("git status/diff endpoints work read-only on the active project", async () => {
    const st = await fetch(base + "/api/git/status");
    assert.ok([200, 500].includes(st.status), "200 in a repo, 500 with a clear error outside one");
    const j = await st.json();
    if (st.status === 500) assert.ok(j.error); else assert.ok(Array.isArray(j.changes));
  });

  test("FIX 1: END NOW kills worker trees FIRST, saves SECOND - a locked state file / busy sync file cannot block the kill", async () => {
    await post("/api/protocol", { protocol: "normal" });
    const order = [];
    const realKillAll = testRunners.killAll;
    const realSave = app.store.save;
    testRunners.killAll = async () => { order.push("kill"); return realKillAll(); };
    app.store.save = function () { order.push("save"); throw Object.assign(new Error("EBUSY: resource busy or locked, rename state.json"), { code: "EBUSY" }); };
    const dummy = runners.spawnTracked(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { providerId: "dummy", label: "sleep" });
    try {
      const r = await post("/api/protocol", { protocol: "end_now" });
      assert.equal(r.status, 200, "END NOW never fails because of a save error");
      const j = await r.json();
      assert.equal(j.protocol, "end_now");
      assert.match(j.saveError, /EBUSY/);
      assert.ok(j.killed.some((k) => k.pid === dummy.pid && k.ok), JSON.stringify(j.killed));
      assert.equal(order[0], "kill", `kill must happen before any save (order: ${order.join(",")})`);
      assert.ok(order.includes("save"), "save is still attempted afterwards");
      const exit = await Promise.race([dummy.done, new Promise((_, rej) => setTimeout(() => rej(new Error("child still alive")), 5000))]);
      assert.ok(exit.stopped);
      assert.equal((await (await fetch(base + "/api/health")).json()).protocol, "end_now", "end_now latched in memory despite the failed save");
      // Busy Antigravity sync file: state saves fine, shared write throws -> still killed first, still end_now.
      app.store.save = realSave;
      const realSwarm = app.store.writeSwarmState;
      app.store.state.settings.syncAntigravity = true;
      app.store.writeSwarmState = () => { order.push("sync"); throw Object.assign(new Error("EPERM: sync file busy"), { code: "EPERM" }); };
      order.length = 0;
      const dummy2 = runners.spawnTracked(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { providerId: "dummy2" });
      try {
        const j2 = await (await post("/api/protocol", { protocol: "end_now" })).json();
        assert.ok(j2.killed.some((k) => k.pid === dummy2.pid && k.ok));
        assert.match(j2.saveError, /sync file busy/);
        assert.deepEqual(order, ["kill", "sync"]);
        await dummy2.done;
      } finally { app.store.writeSwarmState = realSwarm; app.store.state.settings.syncAntigravity = false; }
    } finally {
      testRunners.killAll = realKillAll;
      app.store.save = realSave;
    }
    const back = await (await post("/api/protocol", { protocol: "normal" })).json();
    assert.equal(back.protocol, "normal", "a later successful save releases the in-memory latch");
  });

  test("FIX 1: END NOW cancels dispatches still queued for a worker slot", async () => {
    await post("/api/safety", { maxParallelWorkers: 1 });
    const release = await app.orchestrator.acquireWorkerSlot(); // occupy the only slot
    const waiting = app.orchestrator.acquireWorkerSlot();
    const waitingResult = waiting.then(() => "started", (e) => `cancelled: ${e.message}`);
    assert.equal(app.orchestrator.workerSlots().queued, 1);
    const j = await (await post("/api/protocol", { protocol: "end_now" })).json();
    assert.equal(j.cancelledQueued, 1);
    assert.equal(await waitingResult, "cancelled: protocol end_now");
    release();
    await post("/api/protocol", { protocol: "normal" });
    await post("/api/safety", { maxParallelWorkers: 6 });
  });

  test("HYGIENE: stopping an already-finished worker keeps its status (done / failed are never relabelled stopped)", async () => {
    for (const status of ["done", "failed"]) {
      const id = `w_finished_${status}`;
      app.store.upsertWorker({ id, status, runId: `run_gone_${status}`, endedAt: Date.now() });
      const r = await post(`/api/workers/${id}/stop`, {});
      assert.equal(r.status, 200);
      assert.deepEqual(await r.json(), { ok: true, alreadyFinished: true, status, workerId: id });
      assert.equal(app.store.getWorker(id).status, status, `${status} worker not relabelled`);
    }
  });

  test("FIX 2: /api/providers exposes local models + selection; settings.localModel validated", async () => {
    const p = await (await fetch(base + "/api/providers")).json();
    const ol = p.localModels.find((x) => x.providerId === "ollama");
    assert.ok(ol, "local providers listed");
    assert.equal(ol.selected, "llama-demo");
    assert.equal(p.localModel, "");
    assert.equal(typeof p.telemetry.lastTelemetryAt, "number");
    assert.equal((await post("/api/settings", { localModel: 7 })).status, 400);
    const s = await (await post("/api/settings", { localModel: "llama-demo" })).json();
    assert.equal(s.localModel, "llama-demo");
    assert.equal((await (await fetch(base + "/api/providers")).json()).localModel, "llama-demo");
    await post("/api/settings", { localModel: "" });
    const g = await (await fetch(base + "/api/safety")).json();
    assert.equal(g.safety.maxParallelWorkers, 6); assert.equal(g.safety.localMaxConcurrent, 1);
    assert.equal(g.local.maxConcurrent, 1); assert.equal(g.workerSlots.max, 6);
    assert.equal((await post("/api/safety", { maxParallelWorkers: 13 })).status, 400);
    assert.equal((await post("/api/safety", { localMaxConcurrent: 5 })).status, 400);
  });

  test("static placeholder page is served; path traversal refused", async () => {
    const r = await fetch(base + "/");
    assert.equal(r.status, 200); assert.match(await r.text(), /Hivemind Desktop/);
    const t = await fetch(base + "/..%2f..%2fpackage.json");
    assert.ok([403, 404].includes(t.status));
  });
});

// ============================================================ privacy
describe("privacy", () => {
  // No personal names are spelled in this file. Personal identifiers are read from the machine running the test
  // (OS username, home folder, repo location, git identity, optional HIVEMIND_PRIVACY_TERMS) and combined with
  // generic patterns (user-profile paths, non-system drive paths, GitHub owners, personal e-mail addresses).
  const GENERIC_ACCOUNTS = new Set(["user", "users", "admin", "administrator", "root", "runner", "runneradmin", "test", "tester", "dev", "developer", "node", "build", "builder", "owner", "default", "guest", "public", "home", "desktop", "vagrant", "ubuntu", "docker", "app", "hivemind", "your", "name"]);
  const esc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Character class [\\/] = backslash or forward slash.
  const STATIC_RULES = [
    { why: "Windows user-profile path", re: /[A-Za-z]:[\\/]+Users[\\/]+(?!%|<|\$|Public\b|Default\b)[A-Za-z0-9]/i },
    { why: "macOS user home path", re: /\/Users\/(?!<|\$|Shared\b)[A-Za-z0-9]/ },
    { why: "Linux home path", re: /\/home\/(?!user\b|<|\$)[a-z0-9]+\//i },
    { why: "absolute path on a private (non-system) drive", re: /\b[D-Z]:[\\/]+[A-Za-z0-9]/ },
    { why: "GitHub owner other than the your-org placeholder", re: /github\.com[/:](?!your-org\/|k2-fsa\/sherpa-onnx\/releases\/)[A-Za-z0-9-]+/i }, // v1.2.34: public sherpa-onnx model releases
    { why: "personal e-mail address", re: /[A-Za-z0-9._%+-]+@(?:gmail|googlemail|outlook|hotmail|live|yahoo|icloud|proton|protonmail|aol)\.[a-z]{2,}/i },
  ];
  const dynamicTerms = () => {
    const terms = new Set();
    const add = (v) => { const t = String(v || "").trim().toLowerCase(); if (t.length >= 3 && !GENERIC_ACCOUNTS.has(t) && !/\s/.test(t)) terms.add(t); };
    try { add(os.userInfo().username); } catch { /* no user info */ }
    add(path.basename(os.homedir()));
    const git = (k) => { try { return execFileSync("git", ["config", "--get", k], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000, windowsHide: true }).trim(); } catch { return ""; } };
    const name = git("user.name"); add(name); name.split(/[\s._-]+/).forEach(add);
    const email = git("user.email"); add(email.split("@")[0]);
    for (const t of String(process.env.HIVEMIND_PRIVACY_TERMS || "").split(",")) add(t);
    return [...terms];
  };
  const literalPaths = () => {
    const out = new Set();
    for (const p of [os.homedir(), ROOT]) {
      if (!p || p.length < 4) continue;
      out.add(p); out.add(p.replace(/\\/g, "/")); out.add(p.replace(/\\/g, "\\\\"));
    }
    return [...out];
  };

  test("no personal names, handles, private paths or private repo URLs in ANY tracked text file (incl. PLAN.md + README.md)", () => {
    const rules = [...STATIC_RULES];
    for (const t of dynamicTerms()) rules.push({ why: "this machine's user / git identity", re: t.length >= 5 ? new RegExp(esc(t), "i") : new RegExp(`\\b${esc(t)}\\b`, "i") });
    for (const p of literalPaths()) rules.push({ why: "this machine's home / repo path", re: new RegExp(esc(p), "i") });

    const files = [];
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        if (["node_modules", ".git", ".tmp", "coverage", "dist", "target"].includes(e.name)) continue;
        const f = path.join(d, e.name);
        if (e.isDirectory()) walk(f);
        else if (/\.(mjs|js|cjs|ts|json|html|css|md|txt|toml|ya?ml|rs)$/i.test(e.name) || /^(LICENSE|LICENCE|NOTICE|COPYING)$/i.test(e.name) || e.name.startsWith(".git") || e.name.startsWith(".env")) files.push(f);
      }
    };
    walk(ROOT);
    const rel = files.map((f) => path.relative(ROOT, f).replace(/\\/g, "/"));
    for (const must of ["PLAN.md", "README.md", ".gitignore", "package.json", "tests/milestone1.test.mjs", "server/index.mjs", "web/index.html",
      "LICENSE", "THIRD_PARTY_LICENSES.md", "docs/TUTORIAL.md", "docs/FAQ.md", "scripts/v12_docs_screenshots.mjs"]) assert.ok(rel.includes(must), `privacy scan covers ${must}`);
    assert.ok(rel.filter((r) => r.startsWith("docs/") && r.endsWith(".md")).length >= 2, "privacy scan covers every docs/**/*.md");
    const hits = [];
    for (const f of files) {
      const relPath = path.relative(ROOT, f).replace(/\\/g, "/");
      const lines = fs.readFileSync(f, "utf8").split(/\r?\n/);
      lines.forEach((l, i) => {
        // server/updater.mjs embeds the app's own public official GitHub Releases slug (DEFAULT_REPO).
        // v2.11.0 (MED-03): the public sign-in file names that same repo and its own GitHub Pages address.
        const own = l.replaceAll(DEFAULT_REPO, "your-org/Hivemind-Desktop");
        const line = relPath === "server/updater.mjs" ? own : relPath === "docs/oauth/higgsfield-client-metadata.json" ? own.replaceAll(`${DEFAULT_REPO.split("/")[0].toLowerCase()}.github.io`, "your-org.github.io") : l;
        for (const r of rules) if (r.re.test(line)) hits.push(`${relPath}:${i + 1}: ${r.why}`);
      });
    }
    assert.deepEqual(hits, []);
  });

  test("privacy rules catch what they should (self-check on synthetic samples)", () => {
    const sample = (s) => STATIC_RULES.some((r) => r.re.test(s));
    const bs = String.fromCharCode(92); // backslash
    assert.equal(sample(["C:", "Users", "someone", "x"].join(bs)), true, "Windows profile path");
    assert.equal(sample(["C:", "Users", "someone", "x"].join("/")), true, "Windows profile path, forward slashes");
    assert.equal(sample(["Q:", "private-repo"].join(bs)), true, "non-system drive path");
    assert.equal(sample(["https://github", "com/some-handle/repo"].join(".")), true, "real GitHub owner");
    assert.equal(sample(["someone", "gmail.com"].join("@")), true, "personal e-mail");
    assert.equal(sample(["https://github", "com/your-org/Hivemind-Desktop"].join(".")), false, "placeholder owner is fine");
    assert.equal(sample(`%APPDATA%${bs}HivemindDesktop`), false, "env-var paths are fine");
    assert.equal(sample(["C:", "Users", "<you>", "x"].join(bs)), false, "placeholder user is fine");
    assert.equal(sample(["C:", "Program Files", "x"].join(bs)), false, "system paths are fine");
    // Dynamic identity terms are actually gathered on this machine (none are spelled in this file).
    assert.ok(Array.isArray(dynamicTerms()));
  });

  test("showcase docs: MIT license everywhere, every relative link / image resolves, all 6 screenshots present", () => {
    assert.match(fs.readFileSync(path.join(ROOT, "LICENSE"), "utf8"), /^MIT License\s+Copyright \(c\) 2026 Hivemind Desktop Contributors/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).license, "MIT");
    assert.match(fs.readFileSync(path.join(ROOT, "src-tauri", "Cargo.toml"), "utf8"), /^license = "MIT"$/m);
    const shots = ["01-main-workspace", "02-minimal-usage-narrow", "03-horizontal-dock-custom", "04-extensions-bridges", "05-chat-import-modal", "06-visual-customizer"];
    for (const s of shots) {
      const f = path.join(ROOT, "docs", "screenshots", `${s}.png`);
      assert.ok(fs.existsSync(f) && fs.statSync(f).size > 10_000, `${s}.png exists and is not empty`);
      assert.deepEqual([...fs.readFileSync(f).subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10], `${s}.png is a PNG`);
    }
    const linked = new Set();
    for (const doc of ["README.md", "THIRD_PARTY_LICENSES.md", "docs/TUTORIAL.md", "docs/FAQ.md"]) {
      const text = fs.readFileSync(path.join(ROOT, doc), "utf8");
      const refs = [...text.matchAll(/\]\(([^)\s]+)\)/g), ...text.matchAll(/<img[^>]+src="([^"]+)"/g)].map((m) => m[1]);
      for (const ref of refs) {
        if (/^(https?:|mailto:|#)/.test(ref) || ref.startsWith("../../releases")) continue; // external / in-page / GitHub releases
        const target = path.resolve(ROOT, path.dirname(doc), decodeURIComponent(ref.split("#")[0]));
        assert.ok(fs.existsSync(target), `${doc}: link '${ref}' resolves`);
        linked.add(path.relative(ROOT, target).replace(/\\/g, "/"));
      }
    }
    for (const s of shots) assert.ok(linked.has(`docs/screenshots/${s}.png`), `${s}.png is shown in the docs`);
    for (const d of ["docs/TUTORIAL.md", "docs/FAQ.md", "LICENSE", "THIRD_PARTY_LICENSES.md"]) assert.ok(linked.has(d), `README links ${d}`);
  });
});
