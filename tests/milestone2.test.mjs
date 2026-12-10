// Milestone 2 backend test suite: node --test tests/milestone2.test.mjs
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

import { MetricsService, createCpuReader, readRam, parseGpuLine, METRICS_HISTORY, createNullGpuSampler } from "../server/metrics.mjs";
import { TerminalManager, TERMINAL_KINDS, stripAnsi } from "../server/terminal.mjs";
import { StateStore, writeFileAtomic, loadJsonWithRecovery, normalizeUiSettings } from "../server/state_store.mjs";
import { Orchestrator } from "../server/orchestrator.mjs";
import { buildRouterState } from "../server/router.mjs";
import { parseClaudeRateLimitInfo, recordClaudeRateLimit, readClaudeRateLimits, createTelemetry, mergeClaudeReadings } from "../server/telemetry.mjs";
import * as runners from "../server/runners.mjs";
import { startServer, parsePlannedWaves } from "../server/index.mjs";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-m2-"));
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* best effort */ } });
let tmpN = 0;
const tmp = (name) => { const d = path.join(tmpRoot, `${name}-${++tmpN}`); fs.mkdirSync(d, { recursive: true }); return d; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, { timeoutMs = 8000, stepMs = 20, what = "condition" } = {}) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await sleep(stepMs);
  }
}

/** Fake GPU sampler that counts start/stop calls (never spawns anything). */
function fakeGpu(reading = { gpuPct: 61, vramPct: 17, vramUsedGb: 2.7, vramTotalGb: 16 }) {
  const g = { starts: 0, stops: 0, running: false };
  return Object.assign(g, { start() { g.starts++; g.running = true; }, stop() { g.stops++; g.running = false; }, latest: () => (g.running ? reading : null) });
}

/** Injected interval scheduler that records every timer that is created / cleared. */
function fakeIntervals() {
  const t = { created: 0, cleared: 0, live: new Set(), fns: [] };
  t.setIntervalImpl = (fn, ms) => { t.created++; const h = { fn, ms }; t.live.add(h); t.fns.push(fn); return h; };
  t.clearIntervalImpl = (h) => { if (t.live.delete(h)) t.cleared++; };
  t.tick = () => { for (const h of t.live) h.fn(); };
  return t;
}

function sseClient(url, events) {
  return new Promise((resolve, reject) => {
    const req = http.get(`${url}/api/events`, (res) => {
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
      resolve(req);
    });
    req.on("error", reject);
  });
}

const json = (base) => ({
  get: async (p) => (await fetch(base + p)).json(),
  post: (p, body) => fetch(base + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
});

const FAKE_PROVIDERS = {
  fable: { id: "fable", label: "Queen", tier: "flagship", runner: "claude", binPath: "fake", capabilities: ["queen", "plan", "review"], queenOnly: true, readOnly: true, quotaGroup: "claude", defaultPrio: "burn", available: true, model: "claude-fable-5-2" },
  claude: { id: "claude", label: "Claude", tier: "flagship", runner: "claude", binPath: "fake", capabilities: ["code", "fix", "read_heavy"], quotaGroup: "claude", defaultPrio: "burn", available: true, model: "claude-opus-5-5" },
  codex: { id: "codex", label: "Codex", tier: "flagship", runner: "codex", binPath: "fake", capabilities: ["code", "fix"], quotaGroup: "codex", defaultPrio: "burn", available: true },
};

async function bootServer({ dataDir = tmp("srv"), startRun, extraRunners = {}, syncPollMs = 3000, metricsOptions } = {}) {
  return startServer({
    port: 0, dataDir, swarmStatePath: path.join(dataDir, "shared-swarm.json"),
    runners: { ...runners, ...(startRun ? { startRun } : {}), ...extraRunners },
    discover: async () => ({ at: Date.now(), clis: {}, local: {}, providers: FAKE_PROVIDERS }),
    agyRunner: async () => ({ ok: false, error: "agy not installed", buckets: {}, providers: {} }),
    telemetryPaths: { claudeRl: path.join(dataDir, "shared-claude.json"), fableRl: path.join(dataDir, "shared-fable.json"), codexRl: path.join(dataDir, "none.json"), codexSessions: path.join(dataDir, "none-sessions") },
    metricsOptions: metricsOptions || { gpuSampler: fakeGpu(), intervalMs: 50 },
    // deterministic hardware: plenty of free RAM, no GPU probes (anti-lockup guards never block here)
    hardwareOptions: { probe: async () => ({ cpuModel: "Test CPU", cpuCores: 8, totalRamGb: 64, gpuModel: null, vramTotalGb: null }), freemem: () => 48 * 1024 ** 3, totalmem: () => 64 * 1024 ** 3, gpuLiveProbe: async () => null },
    syncPollMs,
  });
}

// ============================================================ metrics.mjs
describe("metrics.mjs (toggleable system metrics)", () => {
  test("ZERO polling while OFF: no timer, no GPU helper, no samples", async () => {
    const t = fakeIntervals(); const gpu = fakeGpu(); let samples = 0;
    const m = new MetricsService({ gpuSampler: gpu, setIntervalImpl: t.setIntervalImpl, clearIntervalImpl: t.clearIntervalImpl, onSample: () => samples++ });
    assert.equal(m.enabled, false);
    assert.equal(m.timerActive, false);
    assert.equal(t.created, 0, "no interval created while off");
    assert.equal(gpu.starts, 0, "GPU helper never started while off");
    m.setEnabled(false); // no-op
    assert.equal(t.created, 0);
    await sleep(30);
    assert.equal(samples, 0);
    assert.deepEqual(m.snapshot().history, []);
  });

  test("ON: one 2 s timer + GPU helper; valid CPU/RAM/GPU samples; OFF clears both immediately", () => {
    const t = fakeIntervals(); const gpu = fakeGpu(); const got = [];
    let ticks = 0;
    const cpuReader = createCpuReader(() => { ticks++; return [{ times: { user: 100 * ticks, nice: 0, sys: 50 * ticks, idle: 350 * ticks, irq: 0 } }]; });
    const m = new MetricsService({ gpuSampler: gpu, cpuReader, setIntervalImpl: t.setIntervalImpl, clearIntervalImpl: t.clearIntervalImpl, onSample: (s) => got.push(s) });
    m.setEnabled(true);
    assert.equal(t.created, 1); assert.equal([...t.live][0].ms, 2000, "samples every 2 s");
    assert.equal(gpu.starts, 1); assert.equal(m.timerActive, true);
    t.tick(); t.tick();
    assert.equal(got.length, 2);
    const s = got[1];
    assert.equal(s.cpuPct, 30, "CPU % from tick deltas (150 busy / 500 total)");
    assert.equal(s.gpuPct, 61); assert.equal(s.vramPct, 17); assert.equal(s.vramTotalGb, 16);
    assert.ok(s.ramPct > 0 && s.ramPct <= 100 && s.ramTotalGb > 0 && s.ramUsedGb > 0 && s.ramUsedGb <= s.ramTotalGb);
    assert.ok(Number.isFinite(s.ts));
    m.setEnabled(false);
    assert.equal(t.cleared, 1, "timer cleared on OFF");
    assert.equal(t.live.size, 0); assert.equal(gpu.stops, 1); assert.equal(m.timerActive, false);
  });

  test("60-sample rolling ring buffer", () => {
    const t = fakeIntervals();
    const m = new MetricsService({ gpuSampler: fakeGpu(), setIntervalImpl: t.setIntervalImpl, clearIntervalImpl: t.clearIntervalImpl, now: (() => { let n = 0; return () => ++n; })() });
    m.setEnabled(true);
    for (let i = 0; i < 75; i++) t.tick();
    const snap = m.snapshot();
    assert.equal(METRICS_HISTORY, 60);
    assert.equal(snap.history.length, 60);
    assert.equal(snap.history[0].ts, 16, "oldest 15 samples dropped");
    assert.equal(snap.latest.ts, 75);
    for (const k of ["cpuPct", "gpuPct", "vramPct", "vramUsedGb", "vramTotalGb", "ramPct", "ramUsedGb", "ramTotalGb", "ts"]) assert.ok(k in snap.latest, k);
    m.close();
    assert.equal(m.timerActive, false);
  });

  test("real CPU reader + RAM reader return sane values; GPU line parser is tolerant", () => {
    const cpu = createCpuReader();
    assert.equal(cpu(), null, "first call primes");
    let x = 0; for (let i = 0; i < 2e6; i++) x += i; // burn a little CPU
    const v = cpu();
    assert.ok(v === null || (v >= 0 && v <= 100), `cpu ${v}`);
    assert.ok(x > 0);
    const r = readRam();
    assert.ok(r.ramPct > 0 && r.ramPct <= 100 && r.ramTotalGb > 0);
    assert.deepEqual(parseGpuLine('{"gpuPct":13,"vramUsed":2752749568,"vramTotal":17163091968}'), { gpuPct: 13, vramUsedGb: 2.6, vramTotalGb: 16, vramPct: 16 });
    assert.deepEqual(parseGpuLine('{"gpuPct":null,"vramUsed":null,"vramTotal":0}'), { gpuPct: null, vramUsedGb: null, vramTotalGb: null, vramPct: null });
    assert.equal(parseGpuLine("garbage"), null);
    const n = createNullGpuSampler(); n.start(); assert.equal(n.latest(), null); n.stop();
  });

  test("HTTP: GET /api/metrics + POST /api/metrics/toggle; SSE `metrics`; server close stops the timer", async () => {
    const gpu = fakeGpu();
    const app = await bootServer({ metricsOptions: { gpuSampler: gpu, intervalMs: 40 } });
    const events = []; const sse = await sseClient(app.url, events);
    const { get, post } = json(app.url);
    try {
      const off = await get("/api/metrics");
      assert.equal(off.enabled, false); assert.deepEqual(off.history, []); assert.equal(app.metrics.timerActive, false); assert.equal(gpu.starts, 0);
      assert.equal((await post("/api/metrics/toggle", { enabled: "yes" })).status, 400);
      const on = await (await post("/api/metrics/toggle", { enabled: true })).json();
      assert.equal(on.enabled, true); assert.equal(app.metrics.timerActive, true); assert.equal(gpu.starts, 1);
      await waitFor(() => events.filter((e) => e.type === "metrics" && e.data.sample).length >= 2, { what: "metrics SSE samples" });
      const snap = await get("/api/metrics");
      assert.ok(snap.history.length >= 2); assert.equal(snap.latest.gpuPct, 61);
      assert.equal((await get("/api/state")).settings.metricsEnabled, true, "preference persisted");
      await post("/api/metrics/toggle", { enabled: false });
      assert.equal(app.metrics.timerActive, false); assert.equal(gpu.stops, 1);
      const n = events.filter((e) => e.type === "metrics" && e.data.sample).length;
      await sleep(150);
      assert.equal(events.filter((e) => e.type === "metrics" && e.data.sample).length, n, "no samples after OFF");
      await post("/api/metrics/toggle", { enabled: true });
    } finally {
      sse.destroy();
      await app.close();
    }
    assert.equal(app.metrics.timerActive, false, "server shutdown stops sampling");
    assert.equal(gpu.running, false);
  });
});

// ============================================================ terminal.mjs
describe("terminal.mjs (interactive raw CLI bridge)", () => {
  // A tiny line-echo "CLI" run by this Node binary: prints a prompt, echoes each stdin line, exits on "exit".
  const ECHO = "process.stdout.write('ready>\\n');let b='';process.stdin.setEncoding('utf8');process.stdin.on('data',c=>{b+=c;let i;while((i=b.indexOf('\\n'))>=0){const l=b.slice(0,i).trim();b=b.slice(i+1);if(l==='exit')process.exit(3);if(l==='err')process.stderr.write('oops\\n');else process.stdout.write('echo:'+l+'\\n');}});setInterval(()=>{},1000);";
  const resolveEcho = async (kind) => (kind === "powershell" || kind === "qwen" ? { file: process.execPath, args: ["-e", ECHO], label: `fake ${kind}` } : null);

  test("start -> input -> streamed stdout/stderr -> stop kills cleanly", async () => {
    const ev = [];
    const tm = new TerminalManager({ emit: (type, data) => ev.push({ type, data }), resolveCommand: resolveEcho });
    const info = await tm.start({ kind: "powershell" });
    assert.equal(info.running, true); assert.ok(info.pid > 0); assert.equal(info.kind, "powershell");
    const out = () => ev.filter((e) => e.data.stream === "stdout").map((e) => e.data.data).join("");
    await waitFor(() => out().includes("ready>"), { what: "prompt" });
    tm.input({ data: "hello hive\n" });
    await waitFor(() => out().includes("echo:hello hive"), { what: "echo" });
    tm.input({ id: info.id, data: "err\n" });
    await waitFor(() => ev.some((e) => e.data.stream === "stderr" && /oops/.test(e.data.data)), { what: "stderr" });
    assert.match(tm.status().backlog, /echo:hello hive/);
    const r = await tm.stop({ id: info.id });
    assert.equal(r.ok, true); assert.equal(r.running, false);
    assert.equal(tm.status().session.running, false);
    assert.ok(ev.some((e) => e.data.stream === "exit"), "exit event streamed");
    assert.throws(() => tm.input({ data: "x\n" }), /no running terminal/);
  });

  test("session exit is reported; unknown kinds / missing CLIs are refused; starting again replaces the session", async () => {
    const ev = [];
    const tm = new TerminalManager({ emit: (type, data) => ev.push({ type, data }), resolveCommand: resolveEcho });
    await assert.rejects(tm.start({ kind: "rm -rf" }), /unknown terminal kind/);
    await assert.rejects(tm.start({ kind: "codex" }), /not installed/);
    const a = await tm.start({ kind: "qwen" });
    const b = await tm.start({ kind: "powershell" });
    assert.notEqual(a.id, b.id);
    assert.ok(ev.some((e) => e.data.id === a.id && e.data.stream === "exit"), "previous session stopped first");
    await waitFor(() => tm.status().backlog.includes("ready>"), { what: "prompt" });
    tm.input({ data: "exit\n" });
    await waitFor(() => ev.some((e) => e.data.id === b.id && e.data.stream === "exit"), { what: "exit" });
    assert.equal(tm.status().session.exitCode, 3);
    assert.deepEqual(Object.keys(TERMINAL_KINDS).sort(), ["agy", "claude", "codex", "powershell", "qwen"]);
    assert.equal(stripAnsi("\x1b[32mok\x1b[0m"), "ok");
  });

  test("HTTP: real PowerShell session over /api/terminal/* with SSE `terminal` events", { skip: process.platform !== "win32" }, async () => {
    const app = await bootServer();
    const events = []; const sse = await sseClient(app.url, events);
    const { get, post } = json(app.url);
    try {
      assert.equal((await post("/api/terminal/start", { kind: "bogus" })).status, 400);
      const s = await (await post("/api/terminal/start", { kind: "powershell" })).json();
      assert.equal(s.running, true);
      assert.equal((await post("/api/terminal/input", { id: s.id, data: "Write-Output ('hmd' + '-terminal-ok')\n" })).status, 200);
      await waitFor(() => events.some((e) => e.type === "terminal" && e.data.stream === "stdout" && /hmd-terminal-ok/.test(e.data.data)), { timeoutMs: 20000, what: "PowerShell output" });
      const st = await get("/api/terminal/status");
      assert.equal(st.session.running, true); assert.match(st.backlog, /hmd-terminal-ok/);
      const stop = await (await post("/api/terminal/stop", { id: s.id })).json();
      assert.equal(stop.ok, true); assert.equal(stop.running, false);
      assert.equal((await post("/api/terminal/input", { id: s.id, data: "x\n" })).status, 409);
    } finally {
      sse.destroy();
      await app.close();
    }
  });
});

// ============================================================ crash-safe state
describe("crash-safe state store", () => {
  test("corrupt state.json is backed up to a timestamped .corrupt.bak (never silently wiped)", () => {
    const d = tmp("corrupt");
    const p = path.join(d, "state.json");
    fs.writeFileSync(p, '{"version":1,"projects":[{"id":"proj_x"');
    const s = new StateStore({ dataDir: d, swarmStatePath: path.join(d, "shared.json") });
    assert.equal(s.recovery.status, "corrupt");
    assert.ok(s.recovery.backupPath && s.recovery.backupPath.endsWith(".corrupt.bak"));
    assert.match(path.basename(s.recovery.backupPath), /^state\.json\.\d{4}-\d\d-\d\dT[\d-]+Z\.corrupt\.bak$/);
    assert.equal(fs.readFileSync(s.recovery.backupPath, "utf8"), '{"version":1,"projects":[{"id":"proj_x"', "backup is byte-identical");
    assert.deepEqual(s.state.projects, []);
    assert.doesNotThrow(() => JSON.parse(fs.readFileSync(p, "utf8")), "fresh valid state written");
    // missing file is NOT treated as corrupt
    const d2 = tmp("missing");
    const s2 = new StateStore({ dataDir: d2, swarmStatePath: path.join(d2, "shared.json") });
    assert.equal(s2.recovery.status, "missing"); assert.equal(s2.recovery.backupPath, null);
    assert.equal(fs.readdirSync(d2).filter((f) => f.endsWith(".bak")).length, 0);
    // non-object JSON is corrupt too
    const d3 = tmp("array"); fs.writeFileSync(path.join(d3, "state.json"), "[1,2]");
    assert.equal(loadJsonWithRecovery(path.join(d3, "state.json")).status, "corrupt");
  });

  test("stale `working` workers from a previous session are marked stopped ('Interrupted by shutdown')", () => {
    const d = tmp("stale");
    const a = new StateStore({ dataDir: d, swarmStatePath: path.join(d, "shared.json") });
    a.upsertWorker({ id: "w1", status: "working", startedAt: 1 });
    a.upsertWorker({ id: "w2", status: "done", startedAt: 1 });
    a.upsertWorker({ id: "w3", status: "working", startedAt: 1 });
    const b = new StateStore({ dataDir: d, swarmStatePath: path.join(d, "shared.json") });
    assert.equal(b.recovery.staleWorkersReset, 2);
    assert.equal(b.getWorker("w1").status, "stopped"); assert.equal(b.getWorker("w1").error, "Interrupted by shutdown"); assert.ok(b.getWorker("w1").endedAt);
    assert.equal(b.getWorker("w2").status, "done", "finished workers untouched");
    const c = new StateStore({ dataDir: d, swarmStatePath: path.join(d, "shared.json") });
    assert.equal(c.getWorker("w3").status, "stopped", "reset was persisted");
    assert.equal(c.recovery.staleWorkersReset, 0);
  });

  test("atomic write fsyncs the temp file BEFORE renaming it over the target", () => {
    const order = [];
    const realFsync = fs.fsyncSync; const realRename = fs.renameSync;
    fs.fsyncSync = (fd) => { order.push("fsync"); return realFsync(fd); };
    fs.renameSync = (a, b) => { order.push("rename"); return realRename(a, b); };
    try {
      const p = path.join(tmp("fsync"), "x.json");
      writeFileAtomic(p, '{"ok":true}');
      assert.deepEqual(JSON.parse(fs.readFileSync(p, "utf8")), { ok: true });
    } finally { fs.fsyncSync = realFsync; fs.renameSync = realRename; }
    assert.deepEqual(order, ["fsync", "rename"]);
  });

  test("UI settings are validated (style / palette / voice / council); API keys are never stored", () => {
    const d = tmp("ui");
    const s = new StateStore({ dataDir: d, swarmStatePath: path.join(d, "shared.json") });
    assert.equal(s.state.settings.style, "minimal"); assert.equal(s.state.settings.palette, "obsidian"); assert.equal(s.state.settings.metricsEnabled, false);
    s.updateSettings({ style: "command", palette: "sakura", voice: { mode: "local", autoMuteSec: 30 }, council: { seats: ["fable", "codex"], quick: ["codex"] } });
    assert.equal(s.state.settings.style, "command"); assert.equal(s.state.settings.voice.mode, "local"); assert.equal(s.state.settings.voice.pushToTalk, true);
    assert.throws(() => s.updateSettings({ style: "neon" }), /style must be/);
    assert.throws(() => s.updateSettings({ palette: "rainbow" }), /palette must be/);
    assert.throws(() => s.updateSettings({ voice: { apiKey: "sk-demo" } }), /never stored/);
    assert.throws(() => s.updateSettings({ voice: { mode: "openai" } }), /voice.mode/, "Milestone 3 modes are realtime | local");
    assert.throws(() => s.updateSettings({ council: { seats: "fable" } }), /provider ids/);
    assert.throws(() => normalizeUiSettings({ displayName: "<b>x</b>" }), /displayName/);
    assert.equal(s.state.settings.style, "command", "failed patches change nothing");
  });
});

// ============================================================ /f editable Fable vs read-only Queen
describe("/f Fable edit worker vs read-only Queen", () => {
  const providers = {
    fable: FAKE_PROVIDERS.fable,
    codex: { ...FAKE_PROVIDERS.codex },
  };
  const fixture = (startRun) => {
    const d = tmp("orch");
    const store = new StateStore({ dataDir: d, swarmStatePath: path.join(d, "shared.json") });
    store.setProtocol("normal");
    const getRouterState = async () => buildRouterState({ providers, order: ["codex", "fable"], protocol: store.getProtocol(), safety: { ...store.getSafety(), apiKeyModeActive: false } });
    const orch = new Orchestrator({ store, getRouterState, runners: { startRun }, launchStaggerMs: 0 });
    const th = store.addThread({ title: "t" });
    return { store, orch, th };
  };
  const reply = (provider) => ({ runId: "r", pid: null, promise: Promise.resolve({ ok: true, text: provider.id === "fable" ? "REPLY_TO_USER:\nok\n\nDISPATCH_PLAN:\n```json\n[]\n```" : "done", steps: [], providerId: provider.id }) });

  test("`/f` spawns Fable as an EDITABLE worker (readOnly false); the Queen review afterwards stays read-only", async () => {
    const calls = [];
    const { store, orch, th } = fixture(({ provider, readOnly, effort }) => { calls.push({ id: provider.id, readOnly, effort }); return reply(provider); });
    const r = await orch.handleMessage(th.id, "/f refactor the session cache");
    assert.equal(r.ok, true);
    assert.deepEqual(calls[0], { id: "fable", readOnly: false, effort: "high" }, "fable worker is editable");
    assert.deepEqual(calls[1], { id: "fable", readOnly: true, effort: "high" }, "Queen review is read-only");
    const w = store.state.workers.find((x) => x.role === "worker");
    assert.equal(w.providerId, "fable"); assert.equal(w.readOnly, false);
  });

  test("normal unslashed chat routes to the Queen Bee (Fable, read-only, High)", async () => {
    const calls = [];
    const { orch, th } = fixture(({ provider, readOnly, effort }) => { calls.push({ id: provider.id, readOnly, effort }); return reply(provider); });
    await orch.handleMessage(th.id, "What is the status of the auth wave?");
    assert.deepEqual(calls, [{ id: "fable", readOnly: true, effort: "high" }]);
  });

  test("runners honour an explicit readOnly:false for the Fable seat (edit permissions in the real claude args)", async () => {
    assert.equal(runners.resolveReadOnly(false, { readOnly: true }), false);
    assert.equal(runners.resolveReadOnly(undefined, { readOnly: true }), true);
    assert.equal(runners.resolveReadOnly(true, {}), true);
    runners.configureSafety({ claudeCooldownSec: 0 }); runners.resetClaudeGate();
    try {
      const fable = { ...FAKE_PROVIDERS.fable, binPath: process.execPath };
      const edit = await runners.startRun({ provider: fable, prompt: "x", readOnly: false }).promise;
      assert.ok(edit.args.includes("--dangerously-skip-permissions"));
      assert.ok(!edit.args.includes("--tools"));
      const ro = await runners.startRun({ provider: fable, prompt: "x" }).promise;
      assert.ok(ro.args.includes("--tools") && !ro.args.includes("--dangerously-skip-permissions"), "catalog default stays read-only");
    } finally { runners.configureSafety({}); runners.resetClaudeGate(); }
  });
});

// ============================================================ Desktop's own Claude rate-limit events
describe("Claude CLI rate-limit events -> Desktop telemetry", () => {
  test("parseClaudeRateLimitInfo understands the stream-json variants", () => {
    assert.deepEqual(parseClaudeRateLimitInfo({ status: "allowed", rateLimitType: "five_hour", utilization: 0.42, resetsAt: 1900000000 }), { window: "fiveH", pct: 42, resetsAt: 1900000000000, status: "allowed" });
    assert.deepEqual(parseClaudeRateLimitInfo({ rate_limit_type: "seven_day", used_percentage: 61.5, resets_at: 1900000000 }), { window: "weekly", pct: 61.5, resetsAt: 1900000000000, status: null });
    assert.equal(parseClaudeRateLimitInfo({ status: "rejected", rateLimitType: "five_hour" }).pct, 100);
    assert.equal(parseClaudeRateLimitInfo({ rateLimitType: "mystery", utilization: 0.1 }), null);
    assert.equal(parseClaudeRateLimitInfo(null), null);
  });

  test("events are merged per window into Desktop's own file and win over older shared readings", async () => {
    const d = tmp("rl");
    const own = path.join(d, "own-claude.json");
    const now = Date.now();
    recordClaudeRateLimit(own, { rateLimitType: "five_hour", utilization: 0.3, resetsAt: Math.round(now / 1000) + 3600 }, { model: "claude-opus-5-5", nowMs: now });
    recordClaudeRateLimit(own, { rateLimitType: "seven_day", utilization: 0.55, resetsAt: Math.round(now / 1000) + 86400 }, { model: "claude-opus-5-5", nowMs: now });
    const r = readClaudeRateLimits(own, "claude");
    assert.equal(r.fiveHPct, 30); assert.equal(r.weeklyPct, 55);
    const shared = path.join(d, "shared-claude.json");
    fs.writeFileSync(shared, JSON.stringify({ at: Math.round(now / 1000) - 600, model: "claude-opus-5-5", rate_limits: { five_hour: { used_percentage: 10, resets_at: Math.round(now / 1000) + 3600 } } }));
    assert.equal(mergeClaudeReadings(readClaudeRateLimits(shared, "claude"), r).fiveHPct, 30, "fresher own reading wins");
    const t = createTelemetry({
      getProviders: async () => ({ claude: { id: "claude", tier: "flagship", available: true } }), getAgyPath: async () => null,
      agyRunner: async () => ({ ok: false, buckets: {}, providers: {} }),
      paths: { claudeRl: shared, fableRl: path.join(d, "nf.json"), codexRl: path.join(d, "nc.json"), codexSessions: path.join(d, "ns"), ownClaudeRl: own, ownFableRl: path.join(d, "own-fable.json") },
    });
    const snap = await t.get({ force: true });
    assert.equal(snap.providers.claude.fiveHPct, 30); assert.equal(snap.providers.claude.weeklyPct, 55);
    assert.ok(t.recordRateLimit("fable", { rateLimitType: "seven_day", utilization: 0.2, resetsAt: Math.round(now / 1000) + 86400 }));
    assert.equal(readClaudeRateLimits(path.join(d, "own-fable.json"), "fable").weeklyPct, 20);
    assert.equal(t.isStale(), true, "recording marks the snapshot stale");
  });

  test("HTTP: a rate_limit event from Desktop's own claude.exe run updates /api/providers (standalone)", async () => {
    const reset = Math.round(Date.now() / 1000) + 7200;
    const startRun = ({ provider, onEvent }) => {
      if (provider.id === "claude") onEvent?.({ type: "rate_limit", info: { status: "allowed", rateLimitType: "five_hour", utilization: 0.37, resetsAt: reset } });
      const text = provider.id === "fable" ? "REPLY_TO_USER:\nok\n\nDISPATCH_PLAN:\n```json\n[]\n```" : "done";
      return { runId: "r", pid: null, promise: Promise.resolve({ ok: true, text, steps: [], providerId: provider.id }) };
    };
    const app = await bootServer({ startRun });
    const { get, post } = json(app.url);
    try {
      const before = await get("/api/providers");
      assert.equal(before.providers.find((p) => p.id === "claude").usage.fiveHPct, null);
      const th = await (await post("/api/threads", { title: "rl" })).json();
      await post(`/api/threads/${th.id}/message`, { text: "/o check the limiter" });
      await waitFor(async () => (await get("/api/providers")).providers.find((p) => p.id === "claude").usage.fiveHPct === 37, { what: "own rate-limit reading" });
      const prov = await get("/api/providers");
      assert.equal(prov.providers.find((p) => p.id === "fable").usage.fiveHPct, 37, "shared Claude 5h window applies to the Queen too");
      assert.ok(fs.existsSync(path.join(app.store.dataDir, "claude_rate_limits.json")), "stored in Desktop's own data folder");
    } finally { await app.close(); }
  });
});

// ============================================================ Antigravity Sync END NOW propagation
describe("Antigravity Sync END NOW watcher", () => {
  test("Antigravity flipping the shared protocol to end_now kills Desktop's active workers", async () => {
    const dataDir = tmp("sync");
    const swarm = path.join(dataDir, "shared-swarm.json");
    fs.writeFileSync(swarm, JSON.stringify({ protocol: "normal", workers: [] }));
    let live = [{ runId: "run_a", pid: 111, providerId: "codex" }, { runId: "run_b", pid: 222, providerId: "claude" }];
    let killCalls = 0;
    const extraRunners = { listRuns: () => live, killAll: async () => { killCalls++; const k = live.map((r) => ({ runId: r.runId, ok: true })); live = []; return k; } };
    const app = await bootServer({ dataDir, extraRunners, syncPollMs: 40 });
    const events = []; const sse = await sseClient(app.url, events);
    const { post } = json(app.url);
    try {
      await sleep(150);
      assert.equal(killCalls, 0, "sync OFF: the shared file is not watched");
      await post("/api/sync-antigravity", { enabled: true });
      await sleep(150);
      assert.equal(killCalls, 0, "shared protocol normal: nothing killed");
      fs.writeFileSync(swarm, JSON.stringify({ protocol: "end_now", workers: [] }));
      await waitFor(() => killCalls === 1, { what: "END NOW propagation" });
      await waitFor(() => events.some((e) => e.type === "sync_end_now"), { what: "sync_end_now event" });
      const ev = events.find((e) => e.type === "sync_end_now").data;
      assert.deepEqual(ev.killed.map((k) => k.runId), ["run_a", "run_b"]);
      assert.equal(app.store.getProtocol(), "end_now", "Desktop follows the shared protocol");
      assert.ok(events.some((e) => e.type === "protocol" && e.data.protocol === "end_now" && e.data.source === "antigravity"));
      await sleep(150);
      assert.equal(killCalls, 1, "nothing left to kill: no repeated kills");
      // a worker started later while end_now persists is also stopped
      live = [{ runId: "run_c", pid: 333, providerId: "codex" }];
      await waitFor(() => killCalls === 2, { what: "second kill" });
      await post("/api/sync-antigravity", { enabled: false });
      live = [{ runId: "run_d", pid: 444, providerId: "codex" }];
      await sleep(150);
      assert.equal(killCalls, 2, "sync OFF again: watcher stopped");
    } finally { sse.destroy(); await app.close(); }
  });
});

// ============================================================ misc Milestone 2 endpoints
describe("Milestone 2 endpoints", () => {
  test("planned.md waves, active project switch, image attachments", async () => {
    assert.deepEqual(parsePlannedWaves("# P\n\n## Wave 3\n- [x] a\n- [x] b\n\n## Wave 4 — Auth & Sync\n- [x] c\n- [ ] d\n- [ ] e\n"), [{ title: "Wave 3", done: 2, total: 2 }, { title: "Wave 4 — Auth & Sync", done: 1, total: 3 }]);
    const queen = "REPLY_TO_USER:\nok\n\nDISPATCH_PLAN:\n```json\n[]\n```";
    let lastPrompt = "";
    const app = await bootServer({ startRun: ({ provider, prompt }) => { lastPrompt = prompt; return { runId: "r", pid: null, promise: Promise.resolve({ ok: true, text: queen, steps: [], providerId: provider.id }) }; } });
    const { get, post } = json(app.url);
    try {
      const p1 = tmp("proj-a"); const p2 = tmp("proj-b");
      fs.writeFileSync(path.join(p1, "planned.md"), "## Wave 4 — Auth & Sync\n- [x] one\n- [ ] two\n");
      const a = await (await post("/api/projects", { name: "atlas-web", path: p1 })).json();
      const b = await (await post("/api/projects", { name: "nova-api", path: p2 })).json();
      const pl = await get(`/api/planned?projectId=${a.id}`);
      assert.deepEqual(pl.current, { title: "Wave 4 — Auth & Sync", done: 1, total: 2 });
      assert.deepEqual((await get(`/api/planned?projectId=${b.id}`)).waves, []);
      assert.equal((await (await post("/api/projects/active", { projectId: b.id })).json()).activeProjectId, b.id);
      assert.equal((await post("/api/projects/active", { projectId: "nope" })).status, 400);
      const th = await (await post("/api/threads", { projectId: a.id, title: "img" })).json();
      const png = "data:image/png;base64," + Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64");
      assert.equal((await post(`/api/threads/${th.id}/message`, { text: "x", attachments: [{ name: "a.svg", dataUrl: "data:image/svg+xml;base64,AAAA" }] })).status, 400);
      assert.equal((await post(`/api/threads/${th.id}/message`, { text: "see screenshot", attachments: [{ name: "shot.png", dataUrl: png }] })).status, 202);
      const msgs = await get(`/api/threads/${th.id}/messages`);
      const att = msgs.find((m) => m.role === "user" && m.meta?.attachments)?.meta.attachments[0];
      assert.equal(att.name, "shot.png");
      const img = await fetch(app.url + att.url);
      assert.equal(img.status, 200); assert.equal(img.headers.get("content-type"), "image/png");
      await waitFor(() => /Attached image file/.test(lastPrompt), { what: "queen prompt with attachment path" });
      assert.equal((await fetch(app.url + "/api/attachments/..%2Fstate.json")).status, 404, "no traversal");
      const s = await get("/api/state");
      assert.ok(s.recovery && "status" in s.recovery);
      assert.equal(s.metricsEnabled, false);
    } finally { await app.close(); }
  });
});
