// Milestone 4 test suite: node --test tests/milestone4.test.mjs
// Queen Bee M3 blockers (END NOW during a slow guard check, staggered launches with fresh RAM reads), hardware
// add-ons, per-launch access token, voice polish (GA client_secrets + fallback, full_tilt confirmation, key
// scrubbing), the alpha-cutout splash hero, the splash page and the Tauri 2 desktop shell. Fully offline.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

import { StateStore } from "../server/state_store.mjs";
import { Orchestrator, DEFAULT_LAUNCH_STAGGER_MS } from "../server/orchestrator.mjs";
import { buildRouterState } from "../server/router.mjs";
import { HardwareService, isHeavyItem, HEAVY_TASK_TYPES } from "../server/hardware.mjs";
import { scrubWorkerText } from "../server/keystore.mjs";
import { VOICE_TOOLS, OPENAI_REALTIME_CLIENT_SECRETS_URL, OPENAI_REALTIME_SESSIONS_URL, OPENAI_REALTIME_CALLS_URL, createVoiceService, FULL_TILT_CONFIRM_TTL_MS } from "../server/voice.mjs";
import * as runners from "../server/runners.mjs";
import { startServer, resolveAccessToken } from "../server/index.mjs";
import { TerminalManager } from "../server/terminal.mjs";
import { createLocalErrorPolicy, FATAL_SPEECH_ERRORS, MAX_TRANSIENT_ERRORS } from "../web/voice_errors.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const GB = 1024 ** 3;
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-m4-"));
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* best effort */ } });
let tmpN = 0;
const tmp = (name) => { const d = path.join(tmpRoot, `${name}-${++tmpN}`); fs.mkdirSync(d, { recursive: true }); return d; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, { timeoutMs = 8000, stepMs = 10, what = "condition" } = {}) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await sleep(stepMs);
  }
}
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const FAKE_OPENAI = "sk-test-FAKEKEY-0123456789abcdefghijklmnop";
const FAKE_ANTHROPIC = "sk-ant-test-FAKEKEY-9876543210zyxwvutsrq";

const FAKE_PROVIDERS = {
  fable: { id: "fable", label: "Queen", tier: "flagship", runner: "claude", binPath: "fake", capabilities: ["queen", "plan", "review"], queenOnly: true, readOnly: true, quotaGroup: "claude", defaultPrio: "burn", available: true, model: "claude-fable-5-2" },
  claude: { id: "claude", label: "Claude", tier: "flagship", runner: "claude", binPath: "fake", capabilities: ["code", "fix", "build", "test", "read_heavy"], quotaGroup: "claude", defaultPrio: "burn", available: true, model: "claude-opus-5-5" },
  codex: { id: "codex", label: "Codex", tier: "flagship", runner: "codex", binPath: "fake", capabilities: ["code", "fix", "build", "test"], quotaGroup: "codex", defaultPrio: "burn", available: true },
  ollama: { id: "ollama", label: "Ollama", tier: "local", runner: "local", capabilities: ["read_heavy", "summarize", "code"], quotaGroup: "local", defaultPrio: "burn", available: true, baseUrl: "http://127.0.0.1:1", localKind: "ollama", model: "demo:7b" },
};
const TEST_SPECS = { cpuModel: "Test CPU 8-Core", cpuCores: 8, totalRamGb: 32, gpuModel: "Test GPU 16GB", vramTotalGb: 16, platform: "test", detectedAt: 1 };

function newStore(name) {
  const d = tmp(name);
  return new StateStore({ dataDir: d, swarmStatePath: path.join(d, "s.json") });
}
const routerFor = (store, order = ["codex", "claude"]) => async () => buildRouterState({ providers: FAKE_PROVIDERS, order, protocol: store.getProtocol(), safety: { ...store.getSafety(), apiKeyModeActive: false } });

/** Server with fake discovery / runners / hardware; auth OFF unless asked. */
async function bootServer({ requireAuth = false, accessToken, startRun, voiceFetch, dataDir = tmp("srv") } = {}) {
  return startServer({
    port: 0, dataDir, swarmStatePath: path.join(dataDir, "shared-swarm.json"), requireAuth: requireAuth === "env" ? undefined : requireAuth, accessToken,
    runners: { ...runners, ...(startRun ? { startRun } : {}) },
    discover: async () => ({ at: Date.now(), clis: {}, local: {}, providers: FAKE_PROVIDERS }),
    agyRunner: async () => ({ ok: false, error: "agy not installed", buckets: {}, providers: {} }),
    telemetryPaths: { claudeRl: path.join(dataDir, "n1.json"), fableRl: path.join(dataDir, "n2.json"), codexRl: path.join(dataDir, "n3.json"), codexSessions: path.join(dataDir, "ns") },
    metricsOptions: { gpuSampler: { start() {}, stop() {}, latest: () => null }, intervalMs: 50 },
    hardwareOptions: { probe: async () => TEST_SPECS, freemem: () => 24 * GB, totalmem: () => 32 * GB, gpuLiveProbe: async () => ({ gpuPct: null, vramUsed: null }), gpuCacheMs: 0 },
    guardOptions: { launchStaggerMs: 0 }, keystoreOptions: { protector: "aes" }, voiceFetch,
  });
}
const post = (base, p, body, headers = {}) => fetch(base + p, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

// ============================================================ M3 Blocker 1: END NOW during a slow guard check
describe("M3 Blocker 1: END NOW pressed during a slow guard check", () => {
  test("end_now while checkGuards is still running -> no worker launches, item blocked", async () => {
    const store = newStore("b1");
    let started = 0; let guardCalls = 0;
    const orch = new Orchestrator({
      store, getRouterState: routerFor(store), launchStaggerMs: 0, guardRetryMs: 10,
      runners: { startRun: ({ provider }) => { started++; return { runId: "r", pid: null, promise: Promise.resolve({ ok: true, text: "ok", steps: [], providerId: provider.id }) }; } },
      // a slow (e.g. PowerShell GPU) guard read that says "OK" - END NOW is pressed while it runs
      checkGuards: async () => { guardCalls++; await sleep(120); return { ok: true }; },
    });
    const run = orch.runWorkers({ threadId: null, items: [{ task: "build it", taskType: "code" }] });
    await waitFor(() => guardCalls === 1, { what: "guard check in flight" });
    store.latchProtocol("end_now");
    orch.cancelQueued("protocol end_now");
    const res = await run;
    assert.equal(started, 0, "no worker process was launched");
    assert.equal(res.length, 1); assert.equal(res[0].blocked, true);
    assert.match(res[0].reason, /end_now/); assert.match(res[0].reason, /during guard check/);
    assert.equal(orch.workerSlots().inUse, 0, "worker slot released"); assert.equal(orch.heavyActive(), 0);
  });

  test("full_tilt: END NOW during the guard check of item 1 stops every remaining item too", async () => {
    const store = newStore("b1b"); store.setProtocol("full_tilt");
    let started = 0; let guardCalls = 0;
    const orch = new Orchestrator({
      store, getRouterState: routerFor(store), launchStaggerMs: 0,
      runners: { startRun: ({ provider }) => { started++; return { runId: "r", pid: null, promise: Promise.resolve({ ok: true, text: "ok", steps: [], providerId: provider.id }) }; } },
      checkGuards: async () => { guardCalls++; await sleep(80); return { ok: true }; },
    });
    const run = orch.runWorkers({ threadId: null, items: Array.from({ length: 4 }, (_, i) => ({ task: `t${i}`, taskType: "code" })) });
    await waitFor(() => guardCalls === 1, { what: "first guard check" });
    store.latchProtocol("end_now");
    const res = await run;
    assert.equal(started, 0); assert.equal(res.length, 4); assert.ok(res.every((r) => r.blocked && /end_now/.test(r.reason)));
  });
});

// ============================================================ M3 Blocker 2: sequential launch stagger
describe("M3 Blocker 2: staggered worker launches with a fresh free-RAM read before each", () => {
  test("default stagger is 3000 ms in production and injectable", () => {
    assert.equal(DEFAULT_LAUNCH_STAGGER_MS, 3000);
    const store = newStore("st");
    assert.equal(new Orchestrator({ store, getRouterState: routerFor(store), runners: {} }).launchStaggerMs, 3000);
    assert.equal(new Orchestrator({ store, getRouterState: routerFor(store), runners: {}, launchStaggerMs: 25 }).launchStaggerMs, 25);
  });

  test("full_tilt, 6 items, free RAM drops 4 GB per start: items 1-3 start one by one, items 4-6 queue cleanly", async () => {
    const store = newStore("b2"); store.setProtocol("full_tilt");
    store.setSafety({ maxParallelWorkers: 6, minFreeRamGb: 6 });
    const mem = { freeGb: 17 };
    const hw = new HardwareService({ probe: async () => TEST_SPECS, freemem: () => mem.freeGb * GB, totalmem: () => 32 * GB, gpuLiveProbe: async () => ({ gpuPct: 5, vramUsed: GB }) });
    const STAGGER = 30;
    const starts = []; const finishers = [];
    const orch = new Orchestrator({
      store, getRouterState: routerFor(store), launchStaggerMs: STAGGER, guardRetryMs: 15, guardMaxWaitMs: 60_000,
      checkGuards: (o) => hw.check(store.getSafety(), o),
      runners: { startRun: ({ provider, prompt }) => {
        starts.push({ at: Date.now(), freeAtStart: mem.freeGb, task: /\n(t\d)$/.exec(prompt)?.[1] });
        mem.freeGb -= 4; // the new worker allocates its memory
        let done; const promise = new Promise((r) => { done = r; });
        const fin = () => { if (fin.called) return; fin.called = true; mem.freeGb += 4; done({ ok: true, text: "ok", steps: [], providerId: provider.id }); };
        finishers.push(fin);
        return { runId: `r${starts.length}`, pid: null, promise };
      } },
    });
    const run = orch.runWorkers({ threadId: null, items: Array.from({ length: 6 }, (_, i) => ({ task: `t${i + 1}`, taskType: "code" })) });
    await waitFor(() => starts.length === 3 && orch.workerSlots().queued === 3, { what: "3 running + 3 guard-queued" });
    await sleep(80);
    assert.equal(starts.length, 3, "items 4..6 did NOT start: RAM was re-read after each launch");
    assert.deepEqual(starts.map((s) => s.freeAtStart), [17, 13, 9], "each launch saw the RAM left by the previous one");
    for (let i = 1; i < starts.length; i++) assert.ok(starts[i].at - starts[i - 1].at >= STAGGER - 5, `launch ${i + 1} staggered >= ${STAGGER} ms after launch ${i}`);
    assert.equal(mem.freeGb, 5); assert.equal(orch.workerSlots().queued, 3);
    // one worker finishes -> RAM back to 9 GB -> exactly one queued item starts
    finishers[0]();
    await waitFor(() => starts.length === 4, { what: "4th start after RAM freed" });
    await sleep(80);
    assert.equal(starts.length, 4, "only one more item fits"); assert.equal(starts[3].freeAtStart, 9);
    // drain everything
    for (;;) { const f = finishers.find((x) => !x.called); if (!f) { if (starts.length === 6) break; await sleep(10); continue; } f(); await sleep(5); }
    const res = await run;
    assert.equal(res.length, 6); assert.ok(res.every((r) => r.ok), "all 6 items eventually ran");
    assert.equal(orch.workerSlots().inUse, 0); assert.equal(orch.workerSlots().queued, 0);
  });

  test("without memory pressure every full_tilt item still launches strictly one at a time", async () => {
    const store = newStore("b2b"); store.setProtocol("full_tilt");
    const inGuard = { now: 0, peak: 0 };
    const orch = new Orchestrator({
      store, getRouterState: routerFor(store), launchStaggerMs: 5,
      checkGuards: async () => { inGuard.now++; inGuard.peak = Math.max(inGuard.peak, inGuard.now); await sleep(15); inGuard.now--; return { ok: true }; },
      runners: { startRun: ({ provider }) => ({ runId: "r", pid: null, promise: sleep(40).then(() => ({ ok: true, text: "ok", steps: [], providerId: provider.id })) }) },
    });
    const res = await orch.runWorkers({ threadId: null, items: Array.from({ length: 5 }, (_, i) => ({ task: `t${i}`, taskType: "code" })) });
    assert.equal(res.filter((r) => r.ok).length, 5);
    assert.equal(inGuard.peak, 1, "guard checks (RAM reads) never overlap");
  });
});

// ============================================================ hardware add-ons
describe("Queen's cheap add-ons: test = heavy, RAM / heavy checked before any GPU probe", () => {
  test('"test" tasks count as heavy (with "build" and explicit heavy: true)', () => {
    assert.deepEqual([...HEAVY_TASK_TYPES], ["build", "test"]);
    assert.equal(isHeavyItem({ taskType: "test" }), true);
    assert.equal(isHeavyItem({ taskType: "build" }), true);
    assert.equal(isHeavyItem({ taskType: "code", heavy: true }), true);
    assert.equal(isHeavyItem({ taskType: "code" }), false);
    assert.equal(isHeavyItem({ taskType: "summarize" }), false);
  });

  test("a waiting heavy item / low RAM never spawns a GPU probe; only a passing check reads the GPU", async () => {
    let probes = 0; const mem = { freeGb: 20 };
    const hw = new HardwareService({ probe: async () => TEST_SPECS, freemem: () => mem.freeGb * GB, totalmem: () => 32 * GB, gpuLiveProbe: async () => { probes++; return { gpuPct: 10, vramUsed: GB }; }, gpuCacheMs: 0 });
    const safety = { minFreeRamGb: 6, maxGpuPct: 85, maxVramPct: 85, singleHeavyTask: true };
    const a = await hw.check(safety, { isHeavy: true, heavyActive: 1 });
    assert.equal(a.ok, false); assert.equal(a.guard, "singleHeavyTask"); assert.equal(probes, 0, "heavy slot busy -> no PowerShell GPU read");
    mem.freeGb = 3;
    const b = await hw.check(safety, { isLocal: true });
    assert.equal(b.ok, false); assert.equal(b.guard, "minFreeRamGb"); assert.equal(probes, 0, "RAM too low -> no GPU read");
    const c = await hw.check(safety, { isHeavy: true, heavyActive: 0 });
    assert.equal(c.guard, "minFreeRamGb"); assert.equal(probes, 0);
    mem.freeGb = 20;
    const cpuBuild = await hw.check(safety, { isHeavy: true, heavyActive: 0 });
    assert.equal(cpuBuild.ok, true); assert.equal(probes, 0, "v1.2.32: a CPU-heavy build / test never reads the GPU");
    const d = await hw.check(safety, { isHeavy: true, isGpu: true, heavyActive: 0 });
    assert.equal(d.ok, true); assert.equal(probes, 1, "GPU probed only once the cheap guards pass");
    await hw.check(safety, { isLocal: false, isHeavy: false });
    assert.equal(probes, 1, "cloud / light items never probe the GPU");
  });

  test("orchestrator: a 'test' item waits for a running 'build' item (singleHeavyTask)", async () => {
    const store = newStore("heavy-test"); store.setProtocol("full_tilt");
    let liveHeavy = 0; let peakHeavy = 0;
    const hw = new HardwareService({ probe: async () => TEST_SPECS, freemem: () => 20 * GB, totalmem: () => 32 * GB, gpuLiveProbe: async () => ({ gpuPct: 5, vramUsed: GB }) });
    const orch = new Orchestrator({
      store, getRouterState: routerFor(store), launchStaggerMs: 0, guardRetryMs: 10, checkGuards: (o) => hw.check(store.getSafety(), o),
      runners: { startRun: ({ provider }) => { liveHeavy++; peakHeavy = Math.max(peakHeavy, liveHeavy); return { runId: "r", pid: null, promise: sleep(40).then(() => { liveHeavy--; return { ok: true, text: "ok", steps: [], providerId: provider.id }; }) }; } },
    });
    const res = await orch.runWorkers({ threadId: null, items: [{ task: "npm run build", taskType: "build" }, { task: "npm test", taskType: "test" }] });
    assert.ok(res.every((r) => r.ok)); assert.equal(peakHeavy, 1, "build and test never ran at the same time");
  });
});

// ============================================================ per-launch access token
describe("per-launch access token (HIVEMIND_ACCESS_TOKEN)", () => {
  test("resolveAccessToken: env / explicit / generated / disabled", () => {
    assert.equal(resolveAccessToken({ env: {} }), null, "no token -> auth off (browser dev mode)");
    assert.equal(resolveAccessToken({ env: { HIVEMIND_ACCESS_TOKEN: "abc123" } }), "abc123");
    assert.equal(resolveAccessToken({ accessToken: "xyz", env: { HIVEMIND_ACCESS_TOKEN: "abc" } }), "xyz");
    assert.match(resolveAccessToken({ requireAuth: true, env: {} }), /^[0-9a-f]{64}$/, "requireAuth -> random 32-byte token");
    assert.notEqual(resolveAccessToken({ requireAuth: true, env: {} }), resolveAccessToken({ requireAuth: true, env: {} }));
    assert.equal(resolveAccessToken({ requireAuth: false, env: { HIVEMIND_ACCESS_TOKEN: "abc" } }), null, "tests can force auth off");
  });

  test("401 without the token on /api/state and /api/voice/session; X-Hivemind-Token / ?token= accepted; /api/health open", async () => {
    let upstream = 0;
    const app = await bootServer({ requireAuth: true, voiceFetch: async () => { upstream++; return new Response("{}", { status: 500 }); } });
    const T = app.accessToken;
    try {
      assert.match(T, /^[0-9a-f]{64}$/); assert.equal(app.requireAuth, true);
      const h = await fetch(`${app.url}/api/health`);
      assert.equal(h.status, 200); assert.equal((await h.json()).auth, true);
      const s0 = await fetch(`${app.url}/api/state`);
      assert.equal(s0.status, 401); assert.match((await s0.json()).error, /unauthorized/);
      const v0 = await post(app.url, "/api/voice/session", {});
      assert.equal(v0.status, 401); assert.equal(upstream, 0, "nothing reaches OpenAI without the token");
      assert.equal((await post(app.url, "/api/protocol", { protocol: "end_now" })).status, 401, "END NOW cannot be triggered by another local page");
      assert.equal(app.store.getProtocol(), "normal");
      assert.equal((await fetch(`${app.url}/api/state`, { headers: { "x-hivemind-token": "0".repeat(64) } })).status, 401, "wrong token");
      assert.equal((await fetch(`${app.url}/api/state`, { headers: { "x-hivemind-token": T.slice(0, 32) } })).status, 401, "truncated token");
      const s1 = await fetch(`${app.url}/api/state`, { headers: { "x-hivemind-token": T } });
      assert.equal(s1.status, 200); assert.ok(Array.isArray((await s1.json()).projects));
      const v1 = await post(app.url, "/api/voice/session", {}, { "x-hivemind-token": T });
      assert.equal(v1.status, 400, "authenticated: reaches the voice service (no key saved yet)");
      assert.equal((await fetch(`${app.url}/api/state?token=${T}`)).status, 200, "?token= for EventSource / <img>");
      // SSE with ?token=
      const code = await new Promise((resolve) => { const u = new URL(`${app.url}/api/events?token=${T}`); const req = http.get(u, (res) => { resolve(res.statusCode); req.destroy(); }); req.on("error", () => resolve(0)); });
      assert.equal(code, 200);
      const code401 = await new Promise((resolve) => { const req = http.get(new URL(`${app.url}/api/events`), (res) => { resolve(res.statusCode); res.resume(); }); req.on("error", () => resolve(0)); });
      assert.equal(code401, 401);
      // the static UI stays loadable (it carries no secrets); the token itself is never served
      const html = await (await fetch(`${app.url}/`)).text();
      assert.match(html, /Hivemind/); assert.ok(!html.includes(T));
    } finally { await app.close(); }
  });

  test("HIVEMIND_ACCESS_TOKEN env var turns auth on", async () => {
    const prev = process.env.HIVEMIND_ACCESS_TOKEN;
    process.env.HIVEMIND_ACCESS_TOKEN = "f".repeat(64);
    let app;
    try {
      app = await bootServer({ requireAuth: "env" }); // no explicit flag: the env var decides
      assert.equal(app.accessToken, "f".repeat(64));
      assert.equal((await fetch(`${app.url}/api/state`)).status, 401);
      assert.equal((await fetch(`${app.url}/api/state`, { headers: { "x-hivemind-token": "f".repeat(64) } })).status, 200);
    } finally {
      if (prev === undefined) delete process.env.HIVEMIND_ACCESS_TOKEN; else process.env.HIVEMIND_ACCESS_TOKEN = prev;
      await app?.close();
    }
  });

  test("frontend: token from window.__HIVEMIND_TOKEN__ or #token=, stripped via history.replaceState, sent as X-Hivemind-Token", () => {
    const api = read("web", "api.js");
    for (const s of ["__HIVEMIND_TOKEN__", 'h.get("token")', 'h.delete("token")', "history.replaceState", '"x-hivemind-token"', "sessionStorage", "export function withToken"]) assert.ok(api.includes(s), s);
    const app = read("web", "app.js");
    // v2.3: the main window marks itself as the native Browser host (?host=native-browser) so agent requests reach it
    assert.match(app, /new EventSource\(withToken\(browserPanel\.hostsNativeBrowser \? "\/api\/events\?host=native-browser" : "\/api\/events"\)\)/);
    // v1.2.3: native upload thumbnails render via render_utils.attachmentsHtml(imageSrc = withToken for /api/ URLs)
    assert.match(app, /imageSrc: \(u\) => \(String\(u\)\.startsWith\("\/api\/"\) \? withToken\(u\)/); assert.match(app, /withToken\(u\)/);
    assert.match(read("web", "render_utils.js"), /imageSrc \? imageSrc\(a\.url\) : a\.url/);
  });
});

// ============================================================ voice polish
describe("voice polish", () => {
  const okJson = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });

  test("GA POST /v1/realtime/client_secrets is used first (WebRTC via /v1/realtime/calls)", async () => {
    const seen = [];
    const app = await bootServer({ voiceFetch: async (url, init) => { seen.push({ url, init }); return okJson({ value: "ek_ga_ephemeral_456", expires_at: 1900000123, session: { type: "realtime", id: "sess_ga", model: "gpt-realtime", audio: { output: { voice: "alloy" } } } }); } });
    try {
      await post(app.url, "/api/voice/key", { provider: "openai", apiKey: FAKE_OPENAI });
      await post(app.url, "/api/voice/settings", { realtimeModel: "gpt-realtime" });
      const r = await post(app.url, "/api/voice/session", {});
      const t = await r.text();
      assert.equal(r.status, 200, t);
      assert.deepEqual(JSON.parse(t), { client_secret: { value: "ek_ga_ephemeral_456", expires_at: 1900000123 }, model: "gpt-realtime", sessionId: "sess_ga", voice: "alloy", api: "ga", connectUrl: OPENAI_REALTIME_CALLS_URL });
      assert.ok(!t.includes(FAKE_OPENAI));
      assert.equal(seen.length, 1); assert.equal(seen[0].url, OPENAI_REALTIME_CLIENT_SECRETS_URL);
      assert.equal(seen[0].init.headers.authorization, `Bearer ${FAKE_OPENAI}`);
      const body = JSON.parse(seen[0].init.body);
      assert.equal(body.session.type, "realtime"); assert.equal(body.session.model, "gpt-realtime");
      assert.deepEqual(body.session.tools.map((x) => x.name), ["send_to_queen", "get_hive_status", "set_protocol", "switch_project"]);
      assert.equal(body.session.audio.input.turn_detection, null, "push-to-talk");
    } finally { await app.close(); }
  });

  test("falls back to legacy /v1/realtime/sessions; both failing -> 502 with fallback: local (key redacted)", async () => {
    const seen = [];
    let mode = "legacy";
    const app = await bootServer({ voiceFetch: async (url) => {
      seen.push(url);
      if (url === OPENAI_REALTIME_CLIENT_SECRETS_URL) return okJson({ error: { message: `bad key ${FAKE_OPENAI}` } }, 500);
      if (mode === "legacy") return okJson({ id: "sess_b", model: "gpt-realtime-mini", voice: "alloy", client_secret: { value: "ek_beta_1", expires_at: 1 } });
      throw new Error(`network down for ${FAKE_OPENAI}`);
    } });
    try {
      await post(app.url, "/api/voice/key", { provider: "openai", apiKey: FAKE_OPENAI });
      const r = await (await post(app.url, "/api/voice/session", {})).json();
      assert.equal(r.api, "beta"); assert.equal(r.client_secret.value, "ek_beta_1"); assert.match(r.connectUrl, /\/v1\/realtime\?model=gpt-realtime-mini$/);
      assert.deepEqual(seen, [OPENAI_REALTIME_CLIENT_SECRETS_URL, OPENAI_REALTIME_SESSIONS_URL]);
      mode = "down";
      const f = await post(app.url, "/api/voice/session", {});
      const t = await f.text();
      assert.equal(f.status, 502); assert.equal(JSON.parse(t).fallback, "local"); assert.ok(!t.includes(FAKE_OPENAI)); assert.match(t, /unreachable/);
    } finally { await app.close(); }
  });

  test("web/voice.js: automatic Free Local Voice fallback on Realtime failure + full mic / AudioContext release", () => {
    const v = read("web", "voice.js");
    assert.match(v, /function fallbackToLocal\(/);
    assert.match(v, /fallbackToLocal\(e\.message \|\| "connect failed"\)/, "any connect failure (not just a missing key) falls back");
    assert.match(v, /connectionState[\s\S]{0,120}"failed"[\s\S]{0,80}fallbackToLocal/, "a failed WebRTC connection falls back too");
    assert.match(v, /stream\.getTracks\(\)\.forEach\(\(t\) => t\.stop\(\)\)/, "every MediaStream track is stopped");
    assert.match(v, /function autoMute\(\)[\s\S]{0,300}releaseMic\(\)/, "auto-mute releases the mic");
    assert.match(v, /sourceNode\?\.disconnect\(\)/, "audio nodes are disconnected (no leaks)");
    assert.match(v, /audioCtx\.suspend\(\)/); assert.match(v, /audioCtx\.close\(\)/);
    assert.match(v, /audioCtx && audioCtx\.state !== "closed" \? audioCtx : new/, "a single AudioContext is reused");
    assert.match(v, /sess\.connectUrl/); assert.match(v, /type: "realtime", audio: \{ input: \{ turn_detection/);
    assert.doesNotMatch(v, /openaiApiKey|sk-/, "the browser never handles the real key");
  });

  test("voice set_protocol: full_tilt needs explicit confirmation (confirmed: true)", async () => {
    const app = await bootServer();
    const tool = async (args) => (await post(app.url, "/api/voice/tool", { name: "set_protocol", arguments: args })).json();
    try {
      const schema = VOICE_TOOLS.find((t) => t.name === "set_protocol").parameters;
      assert.equal(schema.properties.confirmed.type, "boolean");
      const raw = await tool({ mode: "full_tilt", confirmed: true });
      assert.equal(raw.needsConfirmation, true, "confirmed: true without a pending server-side question is rejected");
      assert.equal(app.store.getProtocol(), "normal");
      const a = await tool({ mode: "full_tilt" });
      assert.equal(a.ok, false); assert.equal(a.needsConfirmation, true); assert.match(a.result, /Say yes to confirm/);
      assert.equal(app.store.getProtocol(), "normal", "not switched without confirmation");
      assert.equal((await tool({ mode: "full_tilt", confirmed: "yes" })).needsConfirmation, true, "only a real boolean true counts");
      const b = await tool({ mode: "full tilt", confirmed: true });
      assert.equal(b.ok, true); assert.equal(b.result, "Protocol set to Full Tilt."); assert.equal(app.store.getProtocol(), "full_tilt");
      assert.equal((await tool({ mode: "wind_down" })).protocol, "wind_down", "other protocols need no confirmation");
    } finally { await app.close(); }
  });

  test("a stored Anthropic key printed by a worker is scrubbed from events, saved output and logs", async () => {
    runners.configureSecrets({ anthropicApiKey: FAKE_ANTHROPIC });
    try {
      assert.equal(runners.scrubSecrets(`key=${FAKE_ANTHROPIC}!`), "key=[redacted]!");
      assert.equal(scrubWorkerText("ANTHROPIC_API_KEY=sk-ant-api03-abcdefghijklmnop rest"), "ANTHROPIC_API_KEY=[redacted] rest");
      assert.equal(scrubWorkerText("sk-learn and task-123 stay"), "sk-learn and task-123 stay", "ordinary text is untouched");
      const store = newStore("scrub");
      const events = [];
      const orch = new Orchestrator({
        store, getRouterState: routerFor(store), launchStaggerMs: 0, emit: (type, data) => events.push({ type, data }),
        runners: { scrubSecrets: runners.scrubSecrets, startRun: ({ provider, onEvent }) => {
          onEvent({ type: "text", text: `env dump: ANTHROPIC_API_KEY=${FAKE_ANTHROPIC}` });
          onEvent({ type: "stderr", text: `warning ${FAKE_ANTHROPIC}` });
          return { runId: "r", pid: null, promise: Promise.resolve({ ok: false, text: `found ${FAKE_ANTHROPIC} in .env`, stderr: `auth ${FAKE_ANTHROPIC}`, error: `boom ${FAKE_ANTHROPIC}`, steps: [{ type: "text", text: FAKE_ANTHROPIC }], providerId: provider.id }) };
        } },
      });
      const res = await orch.runWorkers({ threadId: null, items: [{ task: "audit env", taskType: "code" }] });
      const all = JSON.stringify({ events, res, workers: store.state.workers, disk: fs.readFileSync(store.statePath || path.join(store.dataDir, "state.json"), "utf8") });
      assert.ok(!all.includes(FAKE_ANTHROPIC), "key never reaches SSE events, results, the worker record or state.json");
      assert.ok(all.includes("[redacted]"));
    } finally { runners.configureSecrets({ anthropicApiKey: null }); }
  });
});

// ============================================================ splash hero PNG
/** Minimal PNG decoder (8-bit RGBA, non-interlaced) -> { width, height, colorType, px(x, y) }. */
function decodePng(buf) {
  assert.equal(buf.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", "PNG signature");
  let pos = 8; let ihdr = null; const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos); const type = buf.subarray(pos + 4, pos + 8).toString("latin1"); const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") ihdr = { width: data.readUInt32BE(0), height: data.readUInt32BE(4), bitDepth: data[8], colorType: data[9], interlace: data[12] };
    if (type === "IDAT") idat.push(data);
    if (type === "IEND") break;
    pos += 12 + len;
  }
  const { width, height, bitDepth, colorType, interlace } = ihdr;
  assert.equal(bitDepth, 8); assert.equal(interlace, 0);
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
  assert.ok(bpp, "RGB / RGBA png");
  const raw = zlib.inflateSync(Buffer.concat(idat)); const stride = width * bpp; const out = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)]; const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? out[y * stride + x - bpp] : 0; const b = y ? out[(y - 1) * stride + x] : 0; const c = x >= bpp && y ? out[(y - 1) * stride + x - bpp] : 0;
      let v = line[x];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const p = a + b - c; const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      out[y * stride + x] = v & 255;
    }
  }
  return { width, height, colorType, px: (x, y) => [...out.subarray(y * stride + x * bpp, y * stride + x * bpp + bpp)] };
}

describe("splash hero: true alpha-transparent cutout", () => {
  const png = decodePng(fs.readFileSync(path.join(ROOT, "web", "assets", "splash_hive.png")));
  test("valid PNG with an alpha channel", () => {
    assert.equal(png.colorType, 6, "RGBA"); assert.ok(png.width > 600 && png.height > 600, `${png.width}x${png.height}`);
  });
  test("outer background fully transparent (corners + border midpoints)", () => {
    const { width: w, height: h } = png;
    for (const [x, y] of [[0, 0], [w - 1, 0], [0, h - 1], [w - 1, h - 1], [w >> 1, 0], [0, h >> 1], [w - 1, h >> 1], [5, 5], [w - 6, h - 6]]) assert.equal(png.px(x, y)[3], 0, `alpha at ${x},${y}`);
  });
  // v1.2.7 stepped-hex V6-floor plate (998 x 919, cut from a #00FFFF chroma matte)
  test("see-through pockets between the honey strands and the floor-hole gap are transparent (no matte box)", () => {
    assert.equal(png.px(410, 520)[3], 0); assert.equal(png.px(585, 540)[3], 0); assert.equal(png.px(480, 757)[3], 0, "floor hole");
  });
  test("hive and the dark braided cables stay 100% opaque", () => {
    const tower = png.px(500, 262);
    assert.equal(tower[3], 255); assert.ok(tower[0] > 200, "glowing tower");
    for (const [x, y, what] of [[488, 552, "cable"], [480, 560, "cable"], [470, 600, "cable"], [462, 650, "cable"]]) {
      const p = png.px(x, y);
      assert.equal(p[3], 255, `${what} at ${x},${y} opaque`);
      assert.ok(Math.max(p[0], p[1], p[2]) < 60, `${what} at ${x},${y} is genuinely dark (not a global black-removal victim)`);
    }
  });
  test("app icons generated from the hero", () => {
    for (const f of ["icon.ico", "32x32.png", "128x128.png"]) assert.ok(fs.statSync(path.join(ROOT, "src-tauri", "icons", f)).size > 200, f);
    const ico = fs.readFileSync(path.join(ROOT, "src-tauri", "icons", "icon.ico"));
    assert.equal(ico.readUInt16LE(2), 1, "ICO type"); assert.ok(ico.readUInt16LE(4) >= 4, "multi-size ICO");
    const i32 = decodePng(fs.readFileSync(path.join(ROOT, "src-tauri", "icons", "32x32.png")));
    assert.equal(i32.width, 32); assert.equal(i32.colorType, 6); assert.equal(i32.px(0, 0)[3], 0);
  });
});

// ============================================================ splash page
describe("splash page", () => {
  const html = read("web", "splash.html"); const js = read("web", "splash.js");
  test("transparent frameless page with the cutout hero, glow pulse, bee canvas and loader", () => {
    assert.match(html, /html, body \{[^}]*background: transparent;[^}]*overflow: hidden;/);
    assert.match(html, /body\.preview \{/); assert.match(js, /params\.get\("preview"\) === "1"/);
    assert.match(html, /src="assets\/splash_hive\.png"/); assert.match(html, /@keyframes hivePulse/);
    assert.match(html, /<canvas id="bee-canvas">/); assert.match(html, /Starting Queen Bee &amp; CLI bridge\.\.\./);
    assert.match(html, /class="mute"/);
  });
  test("16-20 tiny pixel bees streaming on / off all four edges into mapped holes, with faint short trails", () => {
    const n = Number(/const BEE_COUNT = (\d+)/.exec(js)[1]); assert.ok(n >= 16 && n <= 20, `${n} bees`);
    for (const side of ["left", "right", "top", "bottom"]) assert.ok(js.includes(`"${side}"`), side);
    assert.ok((js.match(/\[0\.\d{4}, 0\.\d{4}, -?[01]\]/g) || []).length >= 12, "hole coordinates mapped on the tower (normalized)");
    const sprite = /const BEE_UP = \[([\s\S]*?)\];/.exec(js)[1].match(/"([^"]+)"/g).map((s) => s.length - 2);
    assert.ok(sprite.every((w) => w >= 8 && w <= 12), "sprite ~8-12 px wide");
    assert.match(js, /const maxLen = 38 \+ 20 \* b\.depth/, "trail length ~35-60 px");
    assert.match(js, /imageSmoothingEnabled = false/); assert.match(js, /requestAnimationFrame/);
  });
  test("quiet layered hive soundscape with fade in / out, silent in preview, clip-capable, mutable", () => {
    assert.match(js, /if \(PREVIEW\) return;/); assert.match(js, /const HIVE_GAIN = 0\.008;/); assert.match(js, /const CLIP_GAIN = 0\.006;/); assert.match(js, /createDynamicsCompressor\(\)/);
    assert.match(js, /comp\.connect\(master\)\.connect\(ac\.destination\)/, "master strictly after the compressor");
    assert.match(js, /assets\/bee_buzz\.ogg/); assert.match(js, /linearRampToValueAtTime\(audio\.targetGain/);
    assert.match(js, /function stopHum/); assert.match(js, /ac\.resume\(\)/); assert.match(js, /hmd_splash_muted/);
  });
  test("polls the shell (splash_status) or GET /api/health, then hands off", () => {
    assert.match(js, /ipc\.invoke\("splash_status"\)/); assert.match(js, /fetch\("\/api\/health"/); assert.match(js, /location\.replace\("\/"\)/);
  });
});

// ============================================================ UI polish
describe("UI polish", () => {
  test("Diffs tab badge is an inline pill after the label (never overlapping the 's')", () => {
    const css = read("web", "styles.css");
    assert.match(css, /\.tab \.badge \{ position: static;[^}]*margin-left: 6px;/);
  });
  test("frameless top bar: Tauri IPC window controls + drag regions (v1.1: only on non-interactive spacers / brand)", () => {
    const app = read("web", "app.js"); const html = read("web", "index.html");
    assert.match(app, /window\.__TAURI_INTERNALS__/);
    for (const c of ["win_minimize", "win_toggle_maximize", "win_close"]) assert.ok(app.includes(`"${c}"`), c);
    assert.match(html, /<header class="topbar">/); assert.doesNotMatch(html, /class="(?:topbar|tb-left|tb-right|tabs)"[^>]*data-tauri-drag-region/);
    assert.match(html, /class="tb-drag" data-tauri-drag-region/);
    assert.match(html, /data-win="min"[\s\S]*data-win="max"[\s\S]*data-win="close"/);
  });
});

// ============================================================ Tauri 2 desktop shell
describe("Tauri 2 frameless Windows shell", () => {
  const conf = JSON.parse(read("src-tauri", "tauri.conf.json"));
  const lib = read("src-tauri", "src", "lib.rs");
  const cargo = read("src-tauri", "Cargo.toml");
  test("tauri.conf.json: app identity + transparent splash + frameless hidden main window", () => {
    assert.equal(conf.productName, "Hivemind Desktop"); assert.equal(conf.identifier, "dev.hivemind.desktop");
    const splash = conf.app.windows.find((w) => w.label === "splash"); const main = conf.app.windows.find((w) => w.label === "main");
    assert.deepEqual({ w: splash.width, h: splash.height, c: splash.center, d: splash.decorations, t: splash.transparent, top: splash.alwaysOnTop, r: splash.resizable, s: splash.shadow, v: splash.visible, url: splash.url },
      { w: 1240, h: 860, c: true, d: false, t: true, top: true, r: false, s: false, v: true, url: "splash.html" });
    assert.deepEqual({ title: main.title, w: main.width, h: main.height, mw: main.minWidth, mh: main.minHeight, c: main.center, d: main.decorations, v: main.visible },
      { title: "Hivemind Desktop", w: 1440, h: 900, mw: 1080, mh: 680, c: true, d: false, v: false });
  });
  test("Cargo.toml: tauri 2, tauri-build 2, serde, serde_json, getrandom", () => {
    for (const re of [/^tauri = \{ version = "2"/m, /^tauri-build = \{ version = "2"/m, /^serde = /m, /^serde_json = /m, /^getrandom = /m]) assert.match(cargo, re);
  });
  test("lib.rs: 64-hex token, hidden node spawn, health poll, mic grant, window controls, no orphans", () => {
    assert.match(lib, /let mut buf = \[0u8; 32\];[\s\S]*getrandom::fill/); assert.match(lib, /format!\("\{b:02x\}"\)/);
    assert.match(lib, /CREATE_NO_WINDOW: u32 = 0x0800_0000/); assert.match(lib, /creation_flags\(CREATE_NO_WINDOW\)/);
    for (const env of ["\"PORT\"", "\"HIVEMIND_ACCESS_TOKEN\"", "\"HIVEMIND_PARENT_PID\""]) assert.ok(lib.includes(`.env(${env}`), env);
    assert.match(lib, /PREFERRED_PORT: u16 = 4789/); assert.match(lib, /GET \/api\/health HTTP\/1\.1/);
    assert.match(lib, /http:\/\/127\.0\.0\.1:\{port\}\/#token=\{token\}/);
    assert.doesNotMatch(lib, /MIN_SPLASH/, "v2.2.2: the zero-duration splash hold constant is gone (no artificial hold)");
    assert.match(lib, /add_PermissionRequested/); assert.match(lib, /COREWEBVIEW2_PERMISSION_KIND_MICROPHONE(?: && | \|\| kind == COREWEBVIEW2_PERMISSION_KIND_NOTIFICATIONS;\s*if wanted && )is_local_origin/);
    for (const c of ["win_minimize", "win_toggle_maximize", "win_close", "splash_status", "app_quit"]) assert.match(lib, new RegExp(`fn ${c}\\(`), c);
    assert.match(lib, /RunEvent::Exit = event[\s\S]*kill_backend/); assert.match(lib, /"taskkill"\)[\s\S]*"\/T", "\/F"/);
    assert.match(lib, /Node\.js 22\+ was not found/);
  });
  test("server exits by itself when the desktop shell (HIVEMIND_PARENT_PID) disappears", () => {
    assert.match(read("server", "index.mjs"), /HIVEMIND_PARENT_PID[\s\S]{0,200}process\.kill\(parentPid, 0\)/);
  });
  test("release executable src-tauri/target/release/hivemind-desktop.exe exists and is non-empty", { skip: process.platform !== "win32" && "Windows build only" }, () => {
    const exe = path.join(ROOT, "src-tauri", "target", "release", "hivemind-desktop.exe");
    const st = fs.statSync(exe);
    assert.ok(st.isFile() && st.size > 1024 * 1024, `${(st.size / 1024 / 1024).toFixed(2)} MB`);
    assert.equal(fs.readFileSync(exe).subarray(0, 2).toString("latin1"), "MZ", "PE executable");
  });
});

// ============================================================ Queen's M4 blockers + polish
describe("M4 Blocker 1: hands-free Free Local Voice never loops on errors", () => {
  test("fatal SpeechRecognition errors stop immediately", () => {
    assert.deepEqual([...FATAL_SPEECH_ERRORS], ["not-allowed", "service-not-allowed", "audio-capture", "language-not-supported"]);
    for (const code of FATAL_SPEECH_ERRORS) {
      const p = createLocalErrorPolicy();
      const v = p.onError(code);
      assert.equal(v.action, "stop", code); assert.equal(v.fatal, true, code);
    }
  });
  test("transient errors stop at 3 in a row; a successful result resets the streak; 'aborted' is ignored", () => {
    assert.equal(MAX_TRANSIENT_ERRORS, 3);
    const p = createLocalErrorPolicy();
    assert.equal(p.onError("network").action, "continue");
    assert.equal(p.onError("aborted").action, "ignore", "self-inflicted abort never counts");
    assert.equal(p.onError("no-speech").action, "continue");
    const third = p.onError("network");
    assert.equal(third.action, "stop"); assert.equal(third.fatal, false); assert.equal(third.count, 3);
    // simulate a hands-free restart loop: it must stop after exactly 3 errors, not run forever
    const q = createLocalErrorPolicy(); let restarts = 0;
    for (let i = 0; i < 100; i++) { if (q.onError("network").action === "stop") break; restarts++; }
    assert.equal(restarts, 2, "stops on the 3rd consecutive transient error");
    const r = createLocalErrorPolicy();
    r.onError("network"); r.onError("network"); r.onResult();
    assert.equal(r.onError("network").action, "continue", "a speech result resets the counter");
    assert.equal(r.onError("network").action, "continue");
    assert.equal(r.onError("network").action, "stop");
  });
  test("web/voice.js wires the policy: stop -> handsFree off + recognition aborted; results reset", () => {
    const v = read("web", "voice.js");
    assert.match(v, /import \{ createLocalErrorPolicy \} from "\.\/voice_errors\.js"/);
    assert.match(v, /localErrors\.onError\(e\.error\)[\s\S]{0,300}verdict\.action === "stop"[\s\S]{0,200}handsFree = false; stopLocal\(true\)/);
    assert.match(v, /rec\.onresult = [\s\S]{0,80}localErrors\.onResult\(\)/);
  });
});

describe("splash buzz clip detection", () => {
  test("clip accepted only for ok + audio/* content-type; onerror / play() failure fall back to the hive soundscape", () => {
    const js = read("web", "splash.js");
    assert.match(js, /\(r\.headers\.get\("content-type"\) \|\| ""\)\.toLowerCase\(\)/);
    assert.match(js, /!r\.ok \|\| !type\.startsWith\("audio\/"\)/);
    assert.match(js, /el\.onerror = clipFailed/);
    assert.match(js, /\.catch\(clipFailed\)/);
    assert.match(js, /const clipFailed = \(\) => \{[\s\S]{0,400}startHiveSoundscape\(\)/);
  });
});

describe("HIVEMIND_ACCESS_TOKEN never reaches child processes", () => {
  const PRINT = "process.stdout.write('TOKEN=' + (process.env.HIVEMIND_ACCESS_TOKEN || 'none') + '\\n')";
  test("server startup keeps the token in memory and deletes it from process.env", async () => {
    const prev = process.env.HIVEMIND_ACCESS_TOKEN;
    process.env.HIVEMIND_ACCESS_TOKEN = "e".repeat(64);
    const app = await bootServer({ requireAuth: "env" });
    try {
      assert.equal(app.accessToken, "e".repeat(64));
      assert.equal(process.env.HIVEMIND_ACCESS_TOKEN, undefined, "stripped from the server's own env");
      assert.equal((await fetch(`${app.url}/api/state`)).status, 401, "auth still enforced from memory");
    } finally {
      await app.close();
      if (prev === undefined) delete process.env.HIVEMIND_ACCESS_TOKEN; else process.env.HIVEMIND_ACCESS_TOKEN = prev;
    }
  });
  test("a spawned worker cannot see the token, even when passed an env that contains it", async () => {
    const lines = [];
    const r = runners.spawnTracked(process.execPath, ["-e", PRINT], { env: { ...process.env, HIVEMIND_ACCESS_TOKEN: "leak-me", hivemind_access_token: "leak-me-too" }, onLine: (l) => lines.push(l) });
    const res = await r.done;
    assert.equal(res.code, 0);
    assert.deepEqual(lines.filter(Boolean), ["TOKEN=none"]);
    assert.deepEqual(Object.keys(runners.stripAccessToken({ A: "1", HIVEMIND_ACCESS_TOKEN: "x", Hivemind_Access_Token: "y" })), ["A"]);
  });
  test("the CLI terminal session cannot see the token", async () => {
    const prev = process.env.HIVEMIND_ACCESS_TOKEN;
    process.env.HIVEMIND_ACCESS_TOKEN = "leak-from-process-env";
    const term = new TerminalManager({ flushMs: 5, resolveCommand: async () => ({ file: process.execPath, args: ["-e", PRINT], label: "probe", env: { HIVEMIND_ACCESS_TOKEN: "leak-from-cmd-env" } }) });
    try {
      await term.start({ kind: "powershell" });
      await waitFor(() => /TOKEN=\w+/.test(term.status().backlog), { what: "terminal output" });
      assert.match(term.status().backlog, /TOKEN=none/);
      assert.doesNotMatch(term.status().backlog, /leak/);
    } finally {
      await term.stopAll();
      if (prev === undefined) delete process.env.HIVEMIND_ACCESS_TOKEN; else process.env.HIVEMIND_ACCESS_TOKEN = prev;
    }
  });
});

describe("single instance (no double launch)", () => {
  test("lib.rs: named Local mutex checked before anything starts; second launch exits cleanly", () => {
    const lib = read("src-tauri", "src", "lib.rs");
    assert.match(lib, /r"Local\\HivemindDesktopSingleInstance"/);
    assert.match(lib, /CreateMutexW\(None, false, PCWSTR\(name\.as_ptr\(\)\)\)/);
    assert.match(lib, /GetLastError\(\) \} == ERROR_ALREADY_EXISTS/);
    assert.match(lib, /pub fn run\(\) \{\s*(?:set_app_user_model_id\(\);\s*)?if another_instance_running\(\) \{\s*return;/); // only the process-wide AUMID (no window, no thread) may precede the check
    assert.match(read("src-tauri", "Cargo.toml"), /"Win32_System_Threading"/);
  });
});

describe("voice full_tilt: server-side pending confirmation", () => {
  function svc() {
    let protocol = "normal"; let t = 1_000_000;
    const store = { getProtocol: () => protocol, setProtocol: (p) => { protocol = p; }, getSafety: () => ({ maxParallelWorkers: 6 }), state: { settings: {} } };
    const v = createVoiceService({ store, keystore: {}, orchestrator: {}, endNow: async () => ({}), now: () => t });
    return { tool: (args) => v.runTool({ name: "set_protocol", arguments: args }), proto: () => protocol, advance: (ms) => { t += ms; } };
  }
  test("an unprompted { mode: full_tilt, confirmed: true } on the first turn is rejected", async () => {
    const s = svc();
    const a = await s.tool({ mode: "full_tilt", confirmed: true });
    assert.equal(a.ok, false); assert.equal(a.needsConfirmation, true); assert.equal(s.proto(), "normal");
    const b = await s.tool({ mode: "full_tilt", confirmed: true });
    assert.equal(b.ok, true); assert.equal(s.proto(), "full_tilt", "the follow-up confirmation while pending switches");
  });
  test("ask -> confirm within 60 s switches; an expired confirmation must be asked again", async () => {
    assert.equal(FULL_TILT_CONFIRM_TTL_MS, 60_000);
    const s = svc();
    assert.equal((await s.tool({ mode: "full_tilt" })).needsConfirmation, true);
    s.advance(60_001);
    const late = await s.tool({ mode: "full_tilt", confirmed: true });
    assert.equal(late.needsConfirmation, true, "expired"); assert.equal(s.proto(), "normal");
    s.advance(59_000);
    assert.equal((await s.tool({ mode: "full_tilt", confirmed: true })).ok, true); assert.equal(s.proto(), "full_tilt");
  });
  test("a different protocol in between cancels the pending confirmation", async () => {
    const s = svc();
    await s.tool({ mode: "full_tilt" });
    await s.tool({ mode: "wind_down" });
    assert.equal((await s.tool({ mode: "full_tilt", confirmed: true })).needsConfirmation, true);
    assert.equal(s.proto(), "wind_down");
  });
});

// ============================================================ privacy
describe("privacy", () => {
  test("no absolute user-profile paths or private session folders in source / tests / docs", () => {
    const files = [];
    const walk = (rel) => {
      for (const e of fs.readdirSync(path.join(ROOT, rel), { withFileTypes: true })) {
        const r = path.join(rel, e.name);
        if (e.isDirectory()) { if (!["node_modules", "target", ".git", ".tmp", "gen", "icons", "assets"].includes(e.name)) walk(r); }
        else if (/\.(mjs|js|html|css|md|json|toml|rs|py)$/.test(e.name)) files.push(r);
      }
    };
    walk(".");
    assert.ok(files.length > 30);
    for (const f of files) {
      const s = fs.readFileSync(path.join(ROOT, f), "utf8");
      assert.doesNotMatch(s, /[A-Za-z]:[\\/]+Users[\\/]+(?!\.\.\.|<|%|\$)[\w.-]+/i, `${f} contains an absolute user-profile path`);
      assert.doesNotMatch(s, /antigravity[\\/]+brain[\\/]+[0-9a-f-]{8,}/i, `${f} references a private session folder`);
    }
  });
});
