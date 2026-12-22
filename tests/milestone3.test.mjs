// Milestone 3 test suite: node --test tests/milestone3.test.mjs
// Blockers (orphan-proof GPU helper, single-pass diff highlighter), polish items, hardware awareness + anti-lockup
// guards, encrypted key store, voice session + tool bridge. Fully offline (OpenAI is a mocked fetch).
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn, execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { fileURLToPath, pathToFileURL } from "node:url";

import { buildWindowsGpuScript, windowsGpuHelperArgs } from "../server/metrics.mjs";
import { TerminalManager } from "../server/terminal.mjs";
import { StateStore, DEFAULT_SAFETY, normalizeSafety, normalizeUiSettings, migrateVoice } from "../server/state_store.mjs";
import { Orchestrator, buildQueenContext, parseQueenOutput } from "../server/orchestrator.mjs";
import { buildRouterState, DEFAULT_MAX_PARALLEL_WORKERS } from "../server/router.mjs";
import { probeHardware, checkHardwareGuards, HardwareService, cleanModelName, isHeavyItem, HARDWARE_GUARD_DEFAULTS } from "../server/hardware.mjs";
import { createKeyStore, redactSecrets } from "../server/keystore.mjs";
import { VOICE_TOOLS, VOICE_TOOL_NAMES, plainSpeech, normalizeProtocol, OPENAI_REALTIME_SESSIONS_URL } from "../server/voice.mjs";
import * as runners from "../server/runners.mjs";
import { startServer } from "../server/index.mjs";
import { tint, diffLineHtml, inlineImageUrls } from "../web/render_utils.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const isWin = process.platform === "win32";
const GB = 1024 ** 3;
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-m3-"));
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
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const FAKE_KEY = "sk-test-FAKEKEY-0123456789abcdefghijklmnop";
const FAKE_ANTHROPIC = "sk-ant-test-FAKEKEY-9876543210zyxwvutsrq";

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
  raw: (p) => fetch(base + p),
  post: (p, body) => fetch(base + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
});

const FAKE_PROVIDERS = {
  fable: { id: "fable", label: "Queen", tier: "flagship", runner: "claude", binPath: "fake", capabilities: ["queen", "plan", "review"], queenOnly: true, readOnly: true, quotaGroup: "claude", defaultPrio: "burn", available: true, model: "claude-fable-5-2" },
  claude: { id: "claude", label: "Claude", tier: "flagship", runner: "claude", binPath: "fake", capabilities: ["code", "fix", "build", "read_heavy"], quotaGroup: "claude", defaultPrio: "burn", available: true, model: "claude-opus-5-5" },
  codex: { id: "codex", label: "Codex", tier: "flagship", runner: "codex", binPath: "fake", capabilities: ["code", "fix", "build"], quotaGroup: "codex", defaultPrio: "burn", available: true },
  ollama: { id: "ollama", label: "Ollama", tier: "local", runner: "local", capabilities: ["read_heavy", "summarize", "code"], quotaGroup: "local", defaultPrio: "burn", available: true, baseUrl: "http://127.0.0.1:1", localKind: "ollama", model: "demo:7b" },
};
const TEST_SPECS = { cpuModel: "Test CPU 8-Core", cpuCores: 8, totalRamGb: 32, gpuModel: "Test GPU 16GB", vramTotalGb: 16, platform: "test", detectedAt: 1 };
const QUEEN_OK = "REPLY_TO_USER:\n- Auth wave is **two items** from done.\n- I will verify `SessionVerify.ts` next.\n```js\nconst x = 1;\n```\n\nDISPATCH_PLAN:\n```json\n[]\n```";

/** Server with fake discovery / runners / hardware; everything injectable. */
async function bootServer({ dataDir = tmp("srv"), startRun, extraRunners = {}, discover, hw = {}, guardOptions = {}, voiceFetch, terminalOptions = {}, protector = "aes" } = {}) {
  const live = { free: hw.freeGb ?? 24, gpu: hw.gpuPct ?? null, vramUsed: hw.vramUsedGb ?? null };
  const app = await startServer({
    port: 0, dataDir, swarmStatePath: path.join(dataDir, "shared-swarm.json"),
    runners: { ...runners, ...(startRun ? { startRun } : {}), ...extraRunners },
    discover: discover || (async () => ({ at: Date.now(), clis: {}, local: {}, providers: FAKE_PROVIDERS })),
    agyRunner: async () => ({ ok: false, error: "agy not installed", buckets: {}, providers: {} }),
    telemetryPaths: { claudeRl: path.join(dataDir, "n1.json"), fableRl: path.join(dataDir, "n2.json"), codexRl: path.join(dataDir, "n3.json"), codexSessions: path.join(dataDir, "ns") },
    metricsOptions: { gpuSampler: { start() {}, stop() {}, latest: () => null }, intervalMs: 50 },
    hardwareOptions: { probe: async () => TEST_SPECS, freemem: () => live.free * GB, totalmem: () => 32 * GB, gpuLiveProbe: async () => ({ gpuPct: live.gpu, vramUsed: live.vramUsed == null ? null : live.vramUsed * GB }), gpuCacheMs: 0 },
    guardOptions, keystoreOptions: { protector }, voiceFetch, terminalOptions,
  });
  return Object.assign(app, { live });
}
const queenRun = (onPrompt = () => {}) => ({ provider, prompt }) => {
  onPrompt(provider, prompt);
  const text = provider.id === "fable" ? QUEEN_OK : "worker done";
  return { runId: `r_${Math.random().toString(36).slice(2)}`, pid: null, promise: Promise.resolve({ ok: true, text, steps: [], providerId: provider.id }) };
};

// ============================================================ Blocker 1: orphan-proof GPU helper
describe("Blocker 1: zero orphaned processes", () => {
  test("GPU helper script carries the parent PID and checks Get-Process every cycle (incl. during its sleep)", () => {
    const s = buildWindowsGpuScript(4321);
    assert.match(s, /^\$ParentPid = 4321\n/);
    assert.match(s, /Get-Process -Id \$ParentPid -ErrorAction SilentlyContinue/);
    assert.ok((s.match(/Test-ParentAlive/g) || []).length >= 4, "checked at start, each loop and inside the sleep");
    assert.doesNotMatch(s, /Start-Sleep -Milliseconds 2000/, "no long blind sleep");
    const args = windowsGpuHelperArgs(4321);
    assert.equal(args[args.length - 2], "-EncodedCommand");
    assert.match(Buffer.from(args[args.length - 1], "base64").toString("utf16le"), /\$ParentPid = 4321/);
    assert.match(buildWindowsGpuScript(), new RegExp(`\\$ParentPid = ${process.pid}\\n`), "defaults to this server's PID");
  });

  test("Windows: the real GPU helper exits by itself within a few seconds after its parent Node process is killed", { skip: !isWin, timeout: 60_000 }, async () => {
    const metricsUrl = pathToFileURL(path.join(ROOT, "server", "metrics.mjs")).href;
    const code = `import(${JSON.stringify(metricsUrl)}).then((m) => { const s = m.createWindowsGpuSampler(); s.start(); console.log("HELPER " + s.pid); setInterval(() => {}, 1000); });`;
    const parent = spawn(process.execPath, ["-e", code], { stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
    let helperPid = null;
    try {
      let out = "";
      parent.stdout.setEncoding("utf8");
      parent.stdout.on("data", (c) => { out += c; });
      helperPid = Number(await waitFor(() => /HELPER (\d+)/.exec(out)?.[1], { timeoutMs: 15000, what: "helper pid" }));
      assert.ok(helperPid > 0 && pidAlive(helperPid), "helper is running");
      await sleep(1500); // let PowerShell get into its loop
      assert.ok(pidAlive(helperPid), "helper still running while the parent lives");
      // Hard-kill ONLY the parent (TerminateProcess, no tree kill, no signal handlers) - the classic orphan scenario.
      process.kill(parent.pid);
      const t0 = Date.now();
      await waitFor(() => !pidAlive(helperPid), { timeoutMs: 8000, stepMs: 100, what: "orphaned GPU helper to exit" });
      const ms = Date.now() - t0;
      assert.ok(ms < 8000, `helper exited ${ms} ms after its parent died`);
    } finally {
      try { parent.kill(); } catch { /* gone */ }
      if (helperPid && pidAlive(helperPid)) { try { execFileSync("taskkill", ["/PID", String(helperPid), "/T", "/F"], { stdio: "ignore", windowsHide: true }); } catch { /* gone */ } }
    }
  });

  test("server cleans up on SIGINT / SIGTERM / SIGHUP / SIGBREAK and on exit; close() is idempotent", async () => {
    const src = fs.readFileSync(path.join(ROOT, "server", "index.mjs"), "utf8");
    assert.match(src, /\["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"\]/);
    assert.match(src, /process\.on\("exit"/);
    const app = await bootServer();
    await app.close(); await app.close(); // second call is a no-op
  });

  test("ui_screenshots.mjs: hard timeout + full browser tree kill on every exit path + leftover audit", () => {
    const src = fs.readFileSync(path.join(ROOT, "scripts", "ui_screenshots.mjs"), "utf8");
    assert.match(src, /HARD_TIMEOUT_MS = 90_000/);
    assert.match(src, /"taskkill", \["\/PID", String\(browser\.pid\), "\/T", "\/F"\]/);
    for (const sig of ["SIGINT", "SIGTERM"]) assert.ok(src.includes(`"${sig}"`), sig);
    assert.match(src, /process\.on\("exit"/);
    assert.match(src, /leftoverProcesses/);
    assert.doesNotMatch(src, /sleep\(50000\)/, "no 50 s waits");
  });
});

// ============================================================ Blocker 2: single-pass diff highlighter
describe("Blocker 2: single-pass diff highlighter", () => {
  const OPEN = /<span class="(?:str|com|num|kw)">/g;
  const unescape = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
  /** Valid markup = only our own spans, balanced, and the visible text equals the raw input. */
  const assertClean = (raw, html) => {
    const opens = (html.match(OPEN) || []).length; const closes = (html.match(/<\/span>/g) || []).length;
    assert.equal(opens, closes, `balanced spans in ${html}`);
    const text = html.replace(OPEN, "").replace(/<\/span>/g, "");
    assert.doesNotMatch(text, /[<>]/, `no raw markup left in visible text: ${text}`);
    assert.equal(unescape(text), raw, "visible text is exactly the original line");
    assert.doesNotMatch(unescape(text).replace(raw, ""), /class=/);
  };

  test("a line with a quoted string, a // comment, a number and an HTML <tag> renders valid HTML with zero stray class= text", () => {
    const raw = `const label = "<b class='x'>hi</b>"; let n = 42 + 3.5; // see <tag> "quoted" 7`;
    const html = tint(raw);
    assertClean(raw, html);
    assert.ok(html.includes(`<span class="str">&quot;&lt;b class=&#39;x&#39;&gt;hi&lt;/b&gt;&quot;</span>`), "whole string is one token, escaped once");
    assert.ok(html.includes(`<span class="num">42</span>`) && html.includes(`<span class="num">3.5</span>`));
    assert.ok(html.includes(`<span class="com">// see &lt;tag&gt; &quot;quoted&quot; 7</span>`), "comment swallows quotes / numbers inside it");
    assert.ok(html.includes(`<span class="kw">const</span>`) && html.includes(`<span class="kw">let</span>`));
    assert.equal((html.match(/class="num"/g) || []).length, 2, "numbers inside strings / comments are not re-tinted");
    // the M2 regression: numbers / keywords used to be matched INSIDE already generated markup
    for (const l of [`x = "a" + 1; // n 2`, `<div class="badge" data-count="3">`, `print('it''s', 10) # 20 "q"`, `a = 'unterminated "x" 5`, `/* c 1 */ return 0x1F;`, `<!-- live count 3 --> <span>`]) assertClean(l, tint(l));
  });

  test("diffLineHtml: + / - / context lines tinted; meta / hunk lines escaped; never stray markup", () => {
    const add = diffLineHtml(`+  if (isExpired(token, 30000)) return { reason: "expired <session>" }; // refresh first`);
    assert.match(add, /^<span class="dl add">\+/);
    assertClean(`  if (isExpired(token, 30000)) return { reason: "expired <session>" }; // refresh first`, add.replace(/^<span class="dl add">\+/, "").replace(/<\/span>$/, ""));
    assert.equal(diffLineHtml(`+++ b/web/<x>.html`), `<span class="dl meta">+++ b/web/&lt;x&gt;.html</span>`);
    assert.equal(diffLineHtml(`@@ -1,3 +1,4 @@ <tag>`), `<span class="dl hunk">@@ -1,3 +1,4 @@ &lt;tag&gt;</span>`);
    assert.equal(diffLineHtml(""), `<span class="dl"> </span>`);
  });

  test("chat inline images: only this app's own origin (relative /api/... or exactly window.location.origin)", () => {
    const origin = "http://127.0.0.1:4789";
    const text = "see /api/attachments/img_a1.png and http://127.0.0.1:4789/api/attachments/img_b2.jpg plus http://127.0.0.1:9999/api/attachments/evil.png http://localhost:4789/api/x.png https://example.com/a.png http://127.0.0.1:4789/other/c.png";
    assert.deepEqual(inlineImageUrls(text, origin), ["/api/attachments/img_a1.png", "/api/attachments/img_b2.jpg"]);
    assert.deepEqual(inlineImageUrls("http://127.0.0.1:1234/api/attachments/x.png", origin), [], "other local ports are never loaded");
    assert.deepEqual(inlineImageUrls("x /api/attachments/../../etc.png", origin), []);
    const src = fs.readFileSync(path.join(ROOT, "web", "app.js"), "utf8");
    assert.match(src, /inlineImageUrls\(String\(text \|\| ""\), window\.location\.origin\)/); // v1.2.3: md() -> renderMarkdown + same-origin thumbs
    assert.doesNotMatch(src, /127\\\.0\\\.0\\\.1\[\^/, "old any-port pattern removed");
  });
});

// ============================================================ Queen Bee's M2 polish items
describe("M2 polish", () => {
  const NODE_IDLE = { file: process.execPath, args: ["-e", "process.stdout.write('ready>\\n'); setInterval(() => {}, 1000);"], label: "fake shell" };

  test("END NOW stops the running CLI Terminal session too (HTTP)", async () => {
    const app = await bootServer({ terminalOptions: { resolveCommand: async () => NODE_IDLE } });
    const { get, post } = json(app.url);
    try {
      const s = await (await post("/api/terminal/start", { kind: "powershell" })).json();
      assert.equal(s.running, true); assert.ok(pidAlive(s.pid));
      const r = await (await post("/api/protocol", { protocol: "end_now" })).json();
      assert.equal(r.protocol, "end_now"); assert.equal(r.terminalStopped, true);
      assert.equal((await get("/api/terminal/status")).session.running, false);
      await waitFor(() => !pidAlive(s.pid), { what: "terminal process gone" });
      const again = await (await post("/api/protocol", { protocol: "end_now" })).json();
      assert.equal(again.terminalStopped, false, "nothing left to stop");
    } finally { await app.close(); }
  });

  test("theme / style toggles do NOT re-scan installed CLIs; CLI path changes do", async () => {
    let scans = 0;
    const app = await bootServer({ discover: async () => { scans++; return { at: Date.now(), clis: {}, local: {}, providers: FAKE_PROVIDERS }; } });
    const { get, post } = json(app.url);
    const events = []; const sse = await sseClient(app.url, events);
    try {
      await get("/api/providers");
      const base = scans;
      for (const patch of [{ palette: "sakura" }, { style: "command" }, { palette: "obsidian", style: "minimal" }, { displayName: "Alex" }, { safety: { maxParallelWorkers: 4 } }, { voice: { autoMuteSec: 30 } }]) {
        assert.equal((await post("/api/settings", patch)).status, 200);
        await get("/api/providers");
      }
      assert.equal(scans, base, "no CLI re-scan for UI-only settings");
      assert.ok(!events.some((e) => e.type === "discovery"));
      await post("/api/settings", { cliOverrides: { qwen: path.join(tmpRoot, "qwen-custom") } });
      await get("/api/providers");
      assert.equal(scans, base + 1, "CLI path change re-scans once");
      await waitFor(() => events.some((e) => e.type === "discovery"), { what: "discovery SSE" });
      await post("/api/settings", { cliOverrides: { qwen: path.join(tmpRoot, "qwen-custom") } }); // unchanged value
      await get("/api/providers");
      assert.equal(scans, base + 1, "identical CLI paths do not re-scan");
    } finally { sse.destroy(); await app.close(); }
  });

  test("metrics enabled / disabled state is broadcast over SSE for every open window", async () => {
    const app = await bootServer();
    const a = []; const b = [];
    const sa = await sseClient(app.url, a); const sb = await sseClient(app.url, b);
    const { post } = json(app.url);
    try {
      await post("/api/metrics/toggle", { enabled: true });
      await post("/api/metrics/toggle", { enabled: false });
      for (const evs of [a, b]) {
        await waitFor(() => evs.some((e) => e.type === "metrics" && e.data.enabled === false), { what: "metrics OFF broadcast" });
        assert.ok(evs.some((e) => e.type === "metrics" && e.data.enabled === true));
      }
      const appSrc = fs.readFileSync(path.join(ROOT, "web", "app.js"), "utf8");
      assert.match(appSrc, /typeof d\.enabled === "boolean" && d\.enabled !== Boolean\(S\.st\?\.metricsEnabled\)/, "UI applies remote ON / OFF");
    } finally { sa.destroy(); sb.destroy(); await app.close(); }
  });

  test("terminal: two overlapping starts never leave an orphan (prior session stopped before the handle is replaced)", async () => {
    const ev = [];
    const tm = new TerminalManager({ emit: (t, d) => ev.push(d), resolveCommand: async () => NODE_IDLE });
    const [a, b] = await Promise.all([tm.start({ kind: "powershell" }), tm.start({ kind: "qwen" })]);
    assert.notEqual(a.id, b.id);
    assert.equal(tm.session.id, b.id);
    assert.ok(!pidAlive(a.pid) || (await waitFor(() => !pidAlive(a.pid), { what: "first session gone" })), "first session process is gone");
    const exitA = ev.findIndex((e) => e.id === a.id && e.stream === "exit"); const startB = ev.findIndex((e) => e.id === b.id && e.stream === "start");
    assert.ok(exitA >= 0 && exitA < startB, "exit of A is emitted before B starts");
    await tm.stopAll();
    assert.ok(!pidAlive(b.pid) || (await waitFor(() => !pidAlive(b.pid), { what: "second session gone" })));
  });

  test("terminal: runaway output is coalesced (few SSE events) and capped per flush (elided, tail kept)", async () => {
    const child = Object.assign(new EventEmitter(), { pid: null, stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: Object.assign(new EventEmitter(), { write() {}, end() {} }), kill() { this.emit("close", 0); } });
    child.stdout.setEncoding = () => {}; child.stderr.setEncoding = () => {};
    const ev = [];
    const tm = new TerminalManager({ emit: (t, d) => ev.push(d), resolveCommand: async () => NODE_IDLE, spawnImpl: () => child, flushMs: 30, maxFlushChars: 4000 });
    await tm.start({ kind: "powershell" });
    let expected = "";
    for (let i = 0; i < 2000; i++) { const line = `line ${i}\n`; expected += line; child.stdout.emit("data", line); }
    child.stderr.emit("data", "warn\n");
    await sleep(80);
    const out = ev.filter((e) => e.stream === "stdout");
    assert.ok(out.length <= 2, `2000 chunks -> ${out.length} SSE event(s)`);
    assert.match(out[0].data, /characters of fast output skipped/);
    assert.ok(out[0].data.endsWith("line 1999\n"), "the newest output (tail) is kept");
    assert.ok(out[0].data.length < 4200);
    assert.equal(tm.status().backlog, expected + "warn\n", "the backlog keeps everything (bounded)");
    child.stdout.emit("data", "last\n"); child.emit("close", 0);
    const iLast = ev.findIndex((e) => e.stream === "stdout" && e.data === "last\n"); const iExit = ev.findIndex((e) => e.stream === "exit");
    assert.ok(iLast >= 0 && iLast < iExit, "buffered output is flushed before the exit event");
  });

  test("trademarked game names renamed; logo text is 'Hivemind'", () => {
    const files = ["web/arcade.js", "web/index.html", ...fs.readdirSync(path.join(ROOT, "web", "games")).map((f) => `web/games/${f}`), "PLAN.md", "README.md"];
    for (const f of files) {
      const src = fs.readFileSync(path.join(ROOT, f), "utf8");
      assert.doesNotMatch(src, /Space Cadet|Galaga|Fruit Ninja/, `${f} still names a trademarked game`);
    }
    const arcade = fs.readFileSync(path.join(ROOT, "web", "arcade.js"), "utf8");
    for (const t of ["Hive Pinball", "Swarm Invaders", "Honey Slice", "Flappy Bee", "Neon Brick Breaker", "Seasonal Diorama", "Topographic Wave"]) assert.ok(arcade.includes(`"${t}"`), t);
    assert.ok(fs.existsSync(path.join(ROOT, "web", "games", "game_honey_slice.js")) && !fs.existsSync(path.join(ROOT, "web", "games", "game_fruit_ninja.js")));
    const html = fs.readFileSync(path.join(ROOT, "web", "index.html"), "utf8");
    assert.match(html, /<span class="brand"(?: data-tauri-drag-region)?>Hivemind<\/span>/);
    for (const f of ["web/index.html", "web/app.js", "web/styles.css", "scripts/demo_server.mjs"]) assert.doesNotMatch(fs.readFileSync(path.join(ROOT, f), "utf8"), /HiveMind/, f);
  });
});

// ============================================================ hardware awareness + anti-lockup guards
describe("hardware spec awareness + anti-lockup guards", () => {
  test("data-backed defaults 6 / 3 / 5 s + guard defaults, all validated", () => {
    assert.equal(DEFAULT_SAFETY.maxParallelWorkers, 6); assert.equal(DEFAULT_MAX_PARALLEL_WORKERS, 6);
    assert.equal(DEFAULT_SAFETY.claudeMaxConcurrent, 3); assert.equal(DEFAULT_SAFETY.claudeCooldownSec, 5);
    assert.equal(DEFAULT_SAFETY.localMaxConcurrent, 1);
    assert.deepEqual({ minFreeRamGb: DEFAULT_SAFETY.minFreeRamGb, maxCpuPct: DEFAULT_SAFETY.maxCpuPct, maxGpuPct: DEFAULT_SAFETY.maxGpuPct, maxVramPct: DEFAULT_SAFETY.maxVramPct, singleHeavyTask: DEFAULT_SAFETY.singleHeavyTask }, { ...HARDWARE_GUARD_DEFAULTS });
    assert.deepEqual({ ...runners.DEFAULT_SAFETY }, { ...DEFAULT_SAFETY });
    const bad = { maxParallelWorkers: [0, 13, 1.5], claudeMaxConcurrent: [0, 11], claudeCooldownSec: [-1, 121], localMaxConcurrent: [0, 5], minFreeRamGb: [1, 33, 6.5, "6"], maxGpuPct: [49, 101], maxVramPct: [49, 101] };
    for (const [k, vals] of Object.entries(bad)) for (const v of vals) assert.throws(() => normalizeSafety({ [k]: v }), new RegExp(k), `${k}=${v}`);
    const good = normalizeSafety({ maxParallelWorkers: 12, claudeMaxConcurrent: 10, claudeCooldownSec: 120, minFreeRamGb: 32, maxGpuPct: 50, maxVramPct: 100, singleHeavyTask: false });
    assert.equal(good.maxParallelWorkers, 12); assert.equal(good.minFreeRamGb, 32); assert.equal(good.singleHeavyTask, false);
    assert.throws(() => normalizeSafety({ singleHeavyTask: "yes" }), /true or false/);
    const d = tmp("defaults");
    assert.deepEqual(new StateStore({ dataDir: d, swarmStatePath: path.join(d, "s.json") }).getSafety(), { ...DEFAULT_SAFETY });
  });

  test("spec detection: generic hardware facts only (cached, no user names / paths)", async () => {
    const hw = await probeHardware({ cpus: () => Array.from({ length: 12 }, () => ({ model: "Example(R) Core(TM) CPU 3.2GHz" })), totalmem: () => 31.9 * GB, platform: "win32", gpuProbe: async () => ({ gpuModel: "Example GPU 4070", vramTotal: 12 * GB }) });
    assert.deepEqual({ ...hw, detectedAt: 0 }, { cpuModel: "Example Core CPU 3.2GHz", cpuCores: 12, totalRamGb: 31.9, gpuModel: "Example GPU 4070", vramTotalGb: 12, platform: "win32", detectedAt: 0 });
    const none = await probeHardware({ platform: "linux", gpuProbe: async () => null });
    assert.equal(none.gpuModel, null); assert.equal(none.vramTotalGb, null); assert.ok(none.cpuCores >= 1);
    assert.equal(cleanModelName("drivers\\display\\gpu"), null, "paths are never reported");
    const real = await new HardwareService({ probe: () => probeHardware({ gpuProbe: async () => null }) }).ready;
    const blob = JSON.stringify(real);
    for (const secret of [os.userInfo().username, os.homedir()]) if (secret && secret.length > 2) assert.ok(!blob.includes(secret), "no user name / home path in specs");
  });

  test("checkHardwareGuards: minFreeRamGb, maxGpuPct, maxVramPct, singleHeavyTask", () => {
    const s = { ...DEFAULT_SAFETY };
    assert.deepEqual(checkHardwareGuards(s, { freeRamGb: 12, gpuPct: 20, vramPct: 30 }, {}), { ok: true });
    const ram = checkHardwareGuards(s, { freeRamGb: 5.4 }, {});
    assert.equal(ram.ok, false); assert.equal(ram.guard, "minFreeRamGb"); assert.match(ram.reason, /5\.4 GB RAM free/);
    assert.equal(checkHardwareGuards({ ...s, minFreeRamGb: 4 }, { freeRamGb: 5.4 }, {}).ok, true, "threshold is configurable");
    assert.equal(checkHardwareGuards(s, { freeRamGb: 12, gpuPct: 97 }, {}).ok, true, "GPU load never blocks cloud / light tasks");
    assert.equal(checkHardwareGuards(s, { freeRamGb: 12, gpuPct: 97 }, { isLocal: true }).guard, "maxGpuPct");
    // v1.2.32: GPU / VRAM limits hold back only local models and real GPU jobs, never plain heavy (CPU) build / test work
    assert.equal(checkHardwareGuards(s, { freeRamGb: 12, gpuPct: 97 }, { isHeavy: true }).ok, true, "a CPU-heavy build is never held by GPU load");
    assert.equal(checkHardwareGuards(s, { freeRamGb: 12, gpuPct: 97 }, { isHeavy: true, isGpu: true }).guard, "maxGpuPct");
    assert.equal(checkHardwareGuards(s, { freeRamGb: 12, gpuPct: 10, vramPct: 91 }, { isLocal: true }).guard, "maxVramPct");
    assert.equal(checkHardwareGuards({ ...s, maxVramPct: 95 }, { freeRamGb: 12, vramPct: 91 }, { isLocal: true }).ok, true);
    assert.equal(checkHardwareGuards(s, { freeRamGb: 12, gpuPct: null, vramPct: null }, { isLocal: true }).ok, true, "unknown readings never block");
    assert.equal(checkHardwareGuards(s, { freeRamGb: 12 }, { isHeavy: true, heavyActive: 1 }).guard, "singleHeavyTask");
    assert.equal(checkHardwareGuards({ ...s, singleHeavyTask: false }, { freeRamGb: 12 }, { isHeavy: true, heavyActive: 1 }).ok, true);
    assert.equal(isHeavyItem({ taskType: "build" }), true); assert.equal(isHeavyItem({ taskType: "code", heavy: true }), true); assert.equal(isHeavyItem({ taskType: "code" }), false);
    assert.equal(parseQueenOutput('DISPATCH_PLAN:\n```json\n[{"task":"compile engine","taskType":"code","heavy":true}]\n```').dispatch[0].heavy, true);
  });

  test("HardwareService: free RAM always live; GPU sampled once on demand only for local / heavy work", async () => {
    let probes = 0; let free = 20;
    const hw = new HardwareService({ probe: async () => TEST_SPECS, freemem: () => free * GB, totalmem: () => 32 * GB, gpuLiveProbe: async () => { probes++; return { gpuPct: 91, vramUsed: 14 * GB }; }, gpuCacheMs: 60_000 });
    await hw.ready;
    assert.equal((await hw.check(DEFAULT_SAFETY, {})).ok, true);
    assert.equal(probes, 0, "no GPU probe for a light cloud task");
    const r = await hw.check(DEFAULT_SAFETY, { isLocal: true });
    assert.equal(r.guard, "maxGpuPct"); assert.equal(r.live.vramPct, 87.5); assert.equal(probes, 1);
    await hw.check(DEFAULT_SAFETY, { isLocal: true });
    assert.equal(probes, 1, "cached");
    free = 3;
    assert.equal((await hw.check(DEFAULT_SAFETY, {})).guard, "minFreeRamGb");
    const withMetrics = new HardwareService({ probe: async () => TEST_SPECS, getMetricsLatest: () => ({ ts: Date.now(), cpuPct: 40, gpuPct: 12, vramPct: 20 }), gpuLiveProbe: async () => { throw new Error("must not probe"); } });
    assert.equal((await withMetrics.live({ needGpu: true })).gpuSource, "metrics", "metrics sampler readings are reused when ON");
  });

  test("orchestrator: workers queue while free RAM < minFreeRamGb, then start automatically; END NOW cancels held items", async () => {
    const d = tmp("guard-ram");
    const store = new StateStore({ dataDir: d, swarmStatePath: path.join(d, "s.json") });
    const live = { free: 3 };
    const hw = new HardwareService({ probe: async () => TEST_SPECS, freemem: () => live.free * GB, totalmem: () => 32 * GB, gpuLiveProbe: async () => null });
    const events = []; let started = 0;
    const orch = new Orchestrator({
      store, emit: (t, x) => events.push({ t, x }), guardRetryMs: 20, guardMaxWaitMs: 60_000, launchStaggerMs: 0,
      getRouterState: async () => buildRouterState({ providers: FAKE_PROVIDERS, order: ["codex", "claude"], protocol: store.getProtocol(), safety: { ...store.getSafety(), apiKeyModeActive: false } }),
      runners: { startRun: ({ provider }) => { started++; return { runId: "r", pid: null, promise: Promise.resolve({ ok: true, text: "ok", steps: [], providerId: provider.id }) }; } },
      checkGuards: (o) => hw.check(store.getSafety(), o),
    });
    const run = orch.runWorkers({ threadId: null, items: [{ task: "a", taskType: "code" }] });
    await waitFor(() => events.some((e) => e.x?.phase === "guard_wait" && e.x.guard === "minFreeRamGb"), { what: "guard_wait" });
    assert.equal(started, 0, "nothing launched below the RAM floor");
    assert.equal(orch.workerSlots().queued, 1, "held item counts as queued"); assert.equal(orch.workerSlots().inUse, 0, "its worker slot was released");
    live.free = 10;
    const res = await run;
    assert.equal(started, 1); assert.equal(res[0].ok, true);
    // END NOW while held back
    live.free = 2;
    const run2 = orch.runWorkers({ threadId: null, items: [{ task: "b", taskType: "code" }] });
    await waitFor(() => orch.workerSlots().queued === 1, { what: "held again" });
    store.latchProtocol("end_now");
    assert.equal(orch.cancelQueued("protocol end_now"), 1);
    const r2 = await run2;
    assert.equal(r2[0].blocked, true); assert.match(r2[0].reason, /end_now/); assert.equal(started, 1);
  });

  test("orchestrator: singleHeavyTask allows exactly one heavy task at a time (light work keeps running in parallel)", async () => {
    const d = tmp("guard-heavy");
    const store = new StateStore({ dataDir: d, swarmStatePath: path.join(d, "s.json") });
    store.setProtocol("full_tilt");
    const hw = new HardwareService({ probe: async () => TEST_SPECS, freemem: () => 20 * GB, totalmem: () => 32 * GB, gpuLiveProbe: async () => ({ gpuPct: 10, vramUsed: 1 * GB }) });
    let liveHeavy = 0; let peakHeavy = 0; let live = 0; let peak = 0;
    const orch = new Orchestrator({
      store, guardRetryMs: 15, launchStaggerMs: 0,
      getRouterState: async () => buildRouterState({ providers: FAKE_PROVIDERS, order: ["codex", "claude"], protocol: store.getProtocol(), safety: { ...store.getSafety(), apiKeyModeActive: false } }),
      runners: { startRun: ({ provider, prompt }) => {
        const heavy = /heavy/.test(prompt);
        live++; peak = Math.max(peak, live); if (heavy) { liveHeavy++; peakHeavy = Math.max(peakHeavy, liveHeavy); }
        const promise = sleep(60).then(() => { live--; if (heavy) liveHeavy--; return { ok: true, text: "ok", steps: [], providerId: provider.id }; });
        return { runId: "r", pid: null, promise };
      } },
      checkGuards: (o) => hw.check(store.getSafety(), o),
    });
    const items = [
      { task: "heavy build 1", taskType: "build" }, { task: "heavy engine 2", taskType: "code", heavy: true }, { task: "heavy build 3", taskType: "build" },
      { task: "light 1", taskType: "code" }, { task: "light 2", taskType: "code" },
    ];
    const res = await orch.runWorkers({ threadId: null, items });
    assert.equal(res.filter((r) => r.ok).length, 5, "every item eventually ran");
    assert.equal(peakHeavy, 1, "never more than one heavy task at once");
    assert.ok(peak >= 2, "light tasks still ran in parallel with the heavy one");
    assert.equal(orch.heavyActive(), 0);
    store.setSafety({ singleHeavyTask: false });
    peakHeavy = 0;
    await orch.runWorkers({ threadId: null, items: items.slice(0, 3) });
    assert.equal(peakHeavy, 3, "guard OFF -> heavy items run in parallel");
  });

  test("orchestrator: local model held back while GPU / VRAM > threshold; blocked after guardMaxWaitMs", async () => {
    const d = tmp("guard-gpu");
    const store = new StateStore({ dataDir: d, swarmStatePath: path.join(d, "s.json") });
    const g = { gpu: 96, vram: 2 };
    const hw = new HardwareService({ probe: async () => TEST_SPECS, freemem: () => 20 * GB, totalmem: () => 32 * GB, gpuLiveProbe: async () => ({ gpuPct: g.gpu, vramUsed: g.vram * GB }), gpuCacheMs: 0 });
    let started = 0;
    const orch = new Orchestrator({
      store, guardRetryMs: 15, guardMaxWaitMs: 150, launchStaggerMs: 0,
      getRouterState: async () => buildRouterState({ providers: FAKE_PROVIDERS, order: ["ollama", "codex"], protocol: store.getProtocol(), safety: { ...store.getSafety(), apiKeyModeActive: false } }),
      runners: { startRun: ({ provider }) => { started++; return { runId: "r", pid: null, promise: Promise.resolve({ ok: true, text: "ok", steps: [], providerId: provider.id }) }; } },
      checkGuards: (o) => hw.check(store.getSafety(), o),
    });
    const r1 = await orch.runWorkers({ threadId: null, items: [{ task: "summarize logs", taskType: "summarize" }] });
    assert.equal(r1[0].blocked, true); assert.match(r1[0].reason, /GPU at 96% .*maxGpuPct 85/); assert.match(r1[0].reason, /gave up/); assert.equal(started, 0);
    g.gpu = 30; g.vram = 15; // 15 / 16 GB = 93.8 %
    const r2 = await orch.runWorkers({ threadId: null, items: [{ task: "summarize logs", taskType: "summarize" }] });
    assert.match(r2[0].reason, /VRAM at 93\.8%/);
    const r3 = await orch.runWorkers({ threadId: null, items: [{ task: "write code", taskType: "code", provider: "codex" }] });
    assert.equal(r3[0].ok, true, "cloud seats are not held back by GPU load"); assert.equal(started, 1);
    g.vram = 4;
    const r4 = await orch.runWorkers({ threadId: null, items: [{ task: "summarize logs", taskType: "summarize" }] });
    assert.equal(r4[0].ok, true); assert.equal(r4[0].providerId, "ollama");
  });

  test("Queen context gets hardware specs + live CPU / RAM / GPU / VRAM before every dispatch; GET /api/hardware", async () => {
    const ctx = buildQueenContext({ protocol: "normal", routerState: { providers: {}, order: [] }, hardware: { specs: TEST_SPECS, live: { cpuPct: 37, freeRamGb: 12.5, ramPct: 61, gpuPct: 44, vramPct: 25 }, guards: { minFreeRamGb: 6, maxGpuPct: 85, maxVramPct: 85, singleHeavyTask: true }, heavyActive: 0 } });
    assert.match(ctx, /## Hardware/); assert.match(ctx, /CPU: Test CPU 8-Core · 8 logical cores · live 37%/);
    assert.match(ctx, /RAM: 32 GB total · 12\.5 GB free · live 61% used/); assert.match(ctx, /GPU: Test GPU 16GB · VRAM 16 GB · live GPU 44% · VRAM 25%/);
    assert.match(ctx, /minFreeRamGb 6 · maxGpuPct 85 · maxVramPct 85 · singleHeavyTask ON/);
    const prompts = [];
    const app = await bootServer({ startRun: queenRun((p, prompt) => { if (p.id === "fable") prompts.push(prompt); }), hw: { freeGb: 11.5 } });
    const { get, post } = json(app.url);
    try {
      const h = await get("/api/hardware");
      assert.deepEqual(h.specs, TEST_SPECS); assert.equal(h.live.freeRamGb, 11.5); assert.deepEqual(h.guards, { minFreeRamGb: 6, maxGpuPct: 85, maxVramPct: 85, singleHeavyTask: true, maxCpuPct: 95 }); assert.equal(h.heavyActive, 0);
      const th = await (await post("/api/threads", { title: "hw" })).json();
      await post(`/api/threads/${th.id}/message`, { text: "plan the next wave" });
      await waitFor(() => prompts.length >= 1, { what: "queen prompt" });
      assert.match(prompts[0], /## Hardware/); assert.match(prompts[0], /Test CPU 8-Core/); assert.match(prompts[0], /11\.5 GB free/);
    } finally { await app.close(); }
  });

  test("server: a worker below the RAM floor is held back then blocked (guardMaxWaitMs), never launched", async () => {
    let workerStarts = 0;
    const app = await bootServer({ hw: { freeGb: 2.5 }, guardOptions: { guardRetryMs: 20, guardMaxWaitMs: 120 }, startRun: ({ provider }) => { if (provider.id !== "fable") workerStarts++; return queenRun()({ provider, prompt: "" }); } });
    const { get, post } = json(app.url);
    try {
      const th = await (await post("/api/threads", { title: "ram" })).json();
      await post(`/api/threads/${th.id}/message`, { text: "/a fix the login bug" });
      await waitFor(async () => (await get(`/api/threads/${th.id}/messages`)).some((m) => m.role === "worker"), { what: "blocked worker message" });
      const w = (await get(`/api/threads/${th.id}/messages`)).find((m) => m.role === "worker");
      assert.equal(w.meta.blocked, true); assert.match(w.text, /2\.5 GB RAM free \(< minFreeRamGb 6 GB\)/);
      assert.equal(workerStarts, 0);
    } finally { await app.close(); }
  });
});

// ============================================================ secure key store
describe("encrypted key store", () => {
  test("AES-256-GCM round-trip: save / read / clear; ciphertext only; validation never echoes the key", async () => {
    const d = tmp("ks-aes");
    const ks = createKeyStore({ dataDir: d, protector: "aes" });
    assert.deepEqual(ks.status(), { hasOpenAiKey: false, hasAnthropicKey: false });
    assert.equal(await ks.getKey("openaiApiKey"), null);
    await ks.setKey("openaiApiKey", FAKE_KEY);
    const onDisk = fs.readFileSync(path.join(d, "secrets.bin"), "utf8");
    assert.ok(!onDisk.includes(FAKE_KEY) && !onDisk.includes(Buffer.from(FAKE_KEY).toString("base64")), "no plaintext / base64 plaintext at rest");
    assert.equal(JSON.parse(onDisk).entries.openaiApiKey.alg, "aes-256-gcm");
    assert.equal(await createKeyStore({ dataDir: d, protector: "aes" }).getKey("openaiApiKey"), FAKE_KEY, "fresh instance decrypts");
    assert.deepEqual(ks.status(), { hasOpenAiKey: true, hasAnthropicKey: false });
    const tampered = JSON.parse(onDisk); tampered.entries.openaiApiKey.data = Buffer.from("x".repeat(40)).toString("base64");
    fs.writeFileSync(path.join(d, "secrets.bin"), JSON.stringify(tampered));
    await assert.rejects(createKeyStore({ dataDir: d, protector: "aes" }).getKey("openaiApiKey"), /could not decrypt/);
    await ks.clearKey("openaiApiKey");
    assert.equal(fs.existsSync(path.join(d, "secrets.bin")), false);
    assert.equal(await ks.getKey("openaiApiKey"), null);
    for (const bad of ["short", "has space in the middle of the key 123", 42]) {
      await assert.rejects(async () => ks.setKey("openaiApiKey", bad), (e) => !String(e.message).includes(String(bad)) || typeof bad !== "string");
    }
    assert.throws(() => ks.setKey("githubToken", FAKE_KEY), /unknown key name/);
    assert.equal(redactSecrets(`Incorrect API key provided: ${FAKE_KEY}`, [FAKE_KEY]), "Incorrect API key provided: [redacted]");
    assert.equal(redactSecrets("Incorrect API key provided: sk-abc12*****wxyz"), "Incorrect API key provided: [redacted]");
  });

  test("Windows DPAPI (CurrentUser) round-trip with the real ProtectedData API", { skip: !isWin, timeout: 60_000 }, async () => {
    const d = tmp("ks-dpapi");
    const ks = createKeyStore({ dataDir: d });
    assert.equal(ks.protector, "dpapi");
    await ks.setKey("anthropicApiKey", FAKE_ANTHROPIC);
    const onDisk = fs.readFileSync(path.join(d, "secrets.bin"), "utf8");
    assert.equal(JSON.parse(onDisk).entries.anthropicApiKey.alg, "dpapi-currentuser");
    assert.ok(!onDisk.includes(FAKE_ANTHROPIC) && !onDisk.includes(Buffer.from(FAKE_ANTHROPIC).toString("base64")));
    assert.equal(fs.existsSync(path.join(d, "secrets.key")), false, "no master key file with DPAPI");
    assert.equal(await createKeyStore({ dataDir: d }).getKey("anthropicApiKey"), FAKE_ANTHROPIC);
    await ks.clearKey("anthropicApiKey");
    assert.deepEqual(ks.status(), { hasOpenAiKey: false, hasAnthropicKey: false });
  });

  test("HTTP: keys are saved encrypted, never in state.json, never returned by any endpoint", async () => {
    const app = await bootServer();
    const { raw, post } = json(app.url);
    try {
      const r = await post("/api/voice/key", { provider: "openai", apiKey: FAKE_KEY });
      const body = await r.text();
      assert.equal(r.status, 200); assert.deepEqual(JSON.parse(body), { ok: true, hasOpenAiKey: true, hasAnthropicKey: false });
      assert.ok(!body.includes(FAKE_KEY));
      await post("/api/voice/key", { provider: "anthropic", apiKey: FAKE_ANTHROPIC });
      for (const p of ["/api/state", "/api/voice/status", "/api/safety", "/api/hardware", "/api/providers", "/api/health"]) {
        const t = await (await raw(p)).text();
        assert.ok(!t.includes(FAKE_KEY) && !t.includes(FAKE_ANTHROPIC), `${p} leaks a key`);
      }
      const st = await (await post("/api/settings", { palette: "amber" })).text();
      assert.ok(!st.includes(FAKE_KEY));
      assert.equal((await post("/api/settings", { voice: { openaiApiKey: FAKE_KEY } })).status, 400, "keys can never be put into settings");
      const bad = await post("/api/voice/key", { provider: "openai", apiKey: "sk short" });
      assert.equal(bad.status, 400); assert.ok(!(await bad.text()).includes("sk short"));
      assert.equal((await post("/api/voice/key", { provider: "github", apiKey: FAKE_KEY })).status, 400);
      for (const fname of ["state.json", "hivemind.db", "hivemind.db-wal"]) {
        const fp = path.join(app.store.dataDir, fname);
        if (fs.existsSync(fp)) {
          const raw = fs.readFileSync(fp, "latin1");
          assert.ok(!raw.includes(FAKE_KEY) && !raw.includes(FAKE_ANTHROPIC), `never written to ${fname}`);
        }
      }
      const secrets = fs.readFileSync(path.join(app.store.dataDir, "secrets.bin"), "utf8");
      assert.ok(!secrets.includes(FAKE_KEY) && !secrets.includes(FAKE_ANTHROPIC));
      const status = await (await raw("/api/voice/status")).json();
      assert.equal(status.hasOpenAiKey, true); assert.equal(status.hasAnthropicKey, true);
      assert.deepEqual(await (await post("/api/voice/key", { provider: "openai", clear: true })).json(), { ok: true, hasOpenAiKey: false, hasAnthropicKey: true });
    } finally { await app.close(); runners.configureSecrets({}); runners.configureSafety({}); }
  });

  test("stored Anthropic key reaches claude.exe ONLY in API-key mode; stripped otherwise", async () => {
    const app = await bootServer();
    const { post } = json(app.url);
    const saved = process.env.ANTHROPIC_API_KEY;
    try {
      delete process.env.ANTHROPIC_API_KEY;
      await post("/api/voice/key", { provider: "anthropic", apiKey: FAKE_ANTHROPIC });
      await post("/api/safety", { claudeApiKeyMode: false });
      assert.equal("ANTHROPIC_API_KEY" in runners.claudeChildEnv({ ANTHROPIC_API_KEY: "env-key-should-go", PATH: "p" }), false, "mode OFF: stripped");
      assert.equal(runners.apiKeyModeActive(), false);
      await post("/api/safety", { claudeApiKeyMode: true });
      assert.equal(runners.claudeChildEnv({ PATH: "p" }).ANTHROPIC_API_KEY, FAKE_ANTHROPIC, "mode ON: stored key injected");
      assert.equal(runners.claudeChildEnv({ anthropic_api_key: "other", PATH: "p" }).anthropic_api_key, undefined, "only one canonical key");
      assert.equal(runners.apiKeyModeActive(), true, "stored key alone activates API-key mode");
      assert.equal((await (await fetch(app.url + "/api/safety")).json()).claude.maxConcurrent, null, "API-key mode lifts the consumer cap");
      await post("/api/voice/key", { provider: "anthropic", clear: true });
      assert.equal("ANTHROPIC_API_KEY" in runners.claudeChildEnv({ PATH: "p" }), false);
      assert.equal(runners.apiKeyModeActive(), false);
    } finally {
      if (saved === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = saved;
      await app.close(); runners.configureSecrets({}); runners.configureSafety({});
    }
  });
});

// ============================================================ voice agent
describe("voice agent", () => {
  test("voice settings: realtime | local, models, autoMuteSec 5..300, push-to-talk key; M2 settings migrate", async () => {
    assert.deepEqual(migrateVoice({ mode: "openai", pushToTalk: false, autoMuteSec: 0 }), { mode: "realtime", realtimeModel: "gpt-realtime-mini", pushToTalk: false, pushToTalkKey: "Space", autoMuteSec: 5, ttsEngine: "gpt", readAloudEngine: "match", sttEngine: "windows", edgeVoice: "en-US-EmmaMultilingualNeural", inputDeviceId: "", autoReadAloud: false, singleAudioAutoPause: true }); // v1.2.34 + v1.3.0 + v2.2.0 + v2.2.1 voice fields
    assert.deepEqual(normalizeUiSettings({ voice: {} }).voice, { mode: "realtime", realtimeModel: "gpt-realtime-mini", pushToTalk: true, pushToTalkKey: "Space", autoMuteSec: 20, ttsEngine: "gpt", readAloudEngine: "match", sttEngine: "windows", edgeVoice: "en-US-EmmaMultilingualNeural", inputDeviceId: "", autoReadAloud: false, singleAudioAutoPause: true });
    const d = tmp("voice-migrate");
    fs.writeFileSync(path.join(d, "state.json"), JSON.stringify({ settings: { voice: { mode: "openai", pushToTalk: true, autoMuteSec: 600 } } }));
    assert.deepEqual(new StateStore({ dataDir: d, swarmStatePath: path.join(d, "s.json") }).state.settings.voice, { mode: "realtime", realtimeModel: "gpt-realtime-mini", pushToTalk: true, pushToTalkKey: "Space", autoMuteSec: 300, ttsEngine: "gpt", readAloudEngine: "match", sttEngine: "windows", edgeVoice: "en-US-EmmaMultilingualNeural", inputDeviceId: "", autoReadAloud: false, singleAudioAutoPause: true });
    const app = await bootServer();
    const { get, post } = json(app.url);
    try {
      const s0 = await get("/api/voice/status");
      // v1.2.34 / v1.3.0 / v2.2.0 / v2.2.1 engine + mic + read-aloud + audio-focus fields are checked in their dedicated suites
      const { ttsEngine, readAloudEngine, sttEngine, edgeVoice, inputDeviceId, autoReadAloud, singleAudioAutoPause, ttsEngines, readAloudEngines, sttEngines, edgeVoices, streamingStt, modelsReady, ...legacy } = s0;
      assert.equal(ttsEngine, "gpt"); assert.equal(sttEngine, "windows"); assert.equal(inputDeviceId, ""); assert.ok(edgeVoice && ttsEngines && sttEngines && edgeVoices && streamingStt && modelsReady);
      assert.deepEqual({ ...legacy, keyProtector: undefined }, { mode: "realtime", realtimeModel: "gpt-realtime-mini", autoMuteSec: 20, pushToTalkKey: "Space", pushToTalk: true, hasOpenAiKey: false, hasAnthropicKey: false, toolNames: ["send_to_queen", "get_hive_status", "set_protocol", "switch_project"], realtimeModels: ["gpt-realtime-mini", "gpt-realtime"], keyProtector: undefined });
      const s1 = await (await post("/api/voice/settings", { mode: "local", realtimeModel: "gpt-realtime", autoMuteSec: 45, pushToTalkKey: "F8" })).json();
      assert.equal(s1.mode, "local"); assert.equal(s1.realtimeModel, "gpt-realtime"); assert.equal(s1.autoMuteSec, 45); assert.equal(s1.pushToTalkKey, "F8");
      assert.equal((await get("/api/state")).settings.voice.pushToTalkKey, "F8", "persisted in settings.voice");
      for (const bad of [{ mode: "openai" }, { realtimeModel: "gpt-4o" }, { autoMuteSec: 4 }, { autoMuteSec: 301 }, { pushToTalkKey: "rm -rf" }, { apiKey: FAKE_KEY }]) {
        assert.equal((await post("/api/voice/settings", bad)).status, 400, JSON.stringify(bad));
      }
      assert.equal((await get("/api/voice/status")).autoMuteSec, 45, "failed patches change nothing");
    } finally { await app.close(); }
  });

  test("POST /api/voice/session: missing key -> 400 needsKey (local fallback)", async () => {
    let calls = 0;
    const app = await bootServer({ voiceFetch: async () => { calls++; throw new Error("must not be called"); } });
    try {
      const r = await json(app.url).post("/api/voice/session", {});
      assert.equal(r.status, 400);
      const j = await r.json();
      assert.equal(j.needsKey, true); assert.equal(j.fallback, "local"); assert.match(j.error, /No OpenAI API key/);
      assert.equal(calls, 0);
    } finally { await app.close(); }
  });

  test("POST /api/voice/session: mocked OpenAI Realtime -> ephemeral client_secret only; key sent only to OpenAI", async () => {
    const seen = [];
    const voiceFetch = async (url, init) => {
      seen.push({ url, init });
      // M4: the GA /v1/realtime/client_secrets endpoint is tried first; this mock only supports the legacy endpoint.
      if (url.endsWith("/client_secrets")) return new Response(JSON.stringify({ error: { message: "not found" } }), { status: 404, headers: { "content-type": "application/json" } });
      return new Response(JSON.stringify({ id: "sess_demo", object: "realtime.session", model: JSON.parse(init.body).model, voice: "alloy", client_secret: { value: "ek_demo_ephemeral_123", expires_at: 1900000000 } }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const app = await bootServer({ voiceFetch });
    const { post } = json(app.url);
    try {
      await post("/api/voice/key", { provider: "openai", apiKey: FAKE_KEY });
      await post("/api/voice/settings", { realtimeModel: "gpt-realtime" });
      const r = await post("/api/voice/session", {});
      const text = await r.text();
      assert.equal(r.status, 200, text);
      assert.deepEqual(JSON.parse(text), { client_secret: { value: "ek_demo_ephemeral_123", expires_at: 1900000000 }, model: "gpt-realtime", sessionId: "sess_demo", voice: "alloy", api: "beta", connectUrl: "https://api.openai.com/v1/realtime?model=gpt-realtime" });
      assert.ok(!text.includes(FAKE_KEY), "the real key never reaches the browser");
      assert.equal(seen.length, 2, "GA client_secrets first, then the legacy sessions fallback");
      assert.equal(seen[0].url, "https://api.openai.com/v1/realtime/client_secrets");
      assert.equal(seen[1].url, OPENAI_REALTIME_SESSIONS_URL); assert.equal(seen[1].url, "https://api.openai.com/v1/realtime/sessions");
      assert.equal(seen[1].init.method, "POST"); assert.equal(seen[1].init.headers.authorization, `Bearer ${FAKE_KEY}`);
      const body = JSON.parse(seen[1].init.body);
      assert.equal(body.model, "gpt-realtime"); assert.match(body.instructions, /Hivemind Voice Assistant/);
      assert.deepEqual(body.tools.map((t) => t.name), ["send_to_queen", "get_hive_status", "set_protocol", "switch_project"]);
      assert.ok(body.tools.every((t) => t.type === "function" && t.parameters?.type === "object"));
      assert.deepEqual(body.tools.find((t) => t.name === "set_protocol").parameters.properties.mode.enum, ["full_tilt", "normal", "wind_down", "end_now"]);
      assert.equal(body.turn_detection, null, "push-to-talk: client commits turns");
      assert.deepEqual(VOICE_TOOLS.map((t) => t.name), [...VOICE_TOOL_NAMES]);
    } finally { await app.close(); }
  });

  test("POST /api/voice/session: upstream errors are reported with the key redacted", async () => {
    const voiceFetch = async () => new Response(JSON.stringify({ error: { message: `Incorrect API key provided: ${FAKE_KEY}. You can find your API key at the dashboard.` } }), { status: 401, headers: { "content-type": "application/json" } });
    const app = await bootServer({ voiceFetch });
    const { post } = json(app.url);
    try {
      await post("/api/voice/key", { provider: "openai", apiKey: FAKE_KEY });
      const r = await post("/api/voice/session", {});
      const t = await r.text();
      assert.equal(r.status, 502); assert.match(t, /HTTP 401/); assert.match(t, /\[redacted\]/); assert.ok(!t.includes(FAKE_KEY));
    } finally { await app.close(); }
  });

  test("POST /api/voice/tool: send_to_queen, get_hive_status, set_protocol, switch_project (+ whitelist)", async () => {
    const queenPrompts = [];
    const app = await bootServer({ startRun: queenRun((p, prompt) => { if (p.id === "fable") queenPrompts.push(prompt); }), terminalOptions: { resolveCommand: async () => ({ file: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], label: "fake" }) } });
    const { get, post } = json(app.url);
    const tool = async (name, args, extra = {}) => { const r = await post("/api/voice/tool", { name, arguments: args, ...extra }); return { status: r.status, body: await r.json() }; };
    try {
      const pa = tmp("proj-atlas"); const pn = tmp("proj-nova");
      const atlas = await (await post("/api/projects", { name: "atlas-web", path: pa })).json();
      const nova = await (await post("/api/projects", { name: "nova-api", path: pn })).json();
      await post("/api/projects", { name: "nova-admin", path: tmp("proj-nova-admin") });
      // send_to_queen: realtime sends arguments as a JSON string; reply comes back as plain speech (explicit threadId)
      const atlasThread = await (await post("/api/threads", { projectId: atlas.id, title: "Atlas Voice" })).json();
      const q = await tool("send_to_queen", JSON.stringify({ instruction: "How close is the auth wave?" }), { threadId: atlasThread.id });
      assert.equal(q.status, 200); assert.equal(q.body.ok, true);
      assert.equal(q.body.result, "Auth wave is two items from done.\nI will verify SessionVerify.ts next.\n(code omitted).");
      const voiceThread = (await get("/api/state")).threads.find((t) => t.id === q.body.threadId);
      assert.equal(voiceThread.id, atlasThread.id); assert.equal(voiceThread.projectId, atlas.id);
      assert.match(queenPrompts[0], /How close is the auth wave\?/);
      await waitFor(() => !app.orchestrator.isThreadBusy(atlasThread.id), { what: "atlas thread idle" });
      const q2 = await tool("send_to_queen", { instruction: "and the cache refactor?" }, { wait: false, threadId: atlasThread.id });
      assert.equal(q2.body.threadId, q.body.threadId, "voice posts into the open chat thread"); assert.match(q2.body.result, /Sent to Queen Bee/);
      // get_hive_status
      const s = await tool("get_hive_status", "{}", { threadId: atlasThread.id });
      assert.match(s.body.result, /Protocol is Normal\. Project: atlas-web\./); assert.match(s.body.result, /gigabytes RAM free/);
      // set_protocol
      // M4: full_tilt needs explicit confirmation first
      const ask = await tool("set_protocol", { mode: "full tilt" });
      assert.equal(ask.body.needsConfirmation, true); assert.equal(app.store.getProtocol(), "normal");
      assert.equal((await tool("set_protocol", { mode: "full tilt", confirmed: true })).body.result, "Protocol set to Full Tilt.");
      assert.equal(app.store.getProtocol(), "full_tilt");
      assert.equal((await tool("set_protocol", { mode: "pause" })).body.protocol, "wind_down");
      const term = await (await post("/api/terminal/start", { kind: "powershell" })).json();
      const e = await tool("set_protocol", { mode: "end_now" });
      assert.equal(e.body.protocol, "end_now"); assert.match(e.body.result, /End Now is active\. 0 worker processes stopped and the terminal session was closed\./);
      assert.equal(app.store.getProtocol(), "end_now"); await waitFor(() => !pidAlive(term.pid), { what: "terminal killed by voice END NOW" });
      assert.equal((await tool("set_protocol", { mode: "warp speed" })).status, 400);
      await tool("set_protocol", { mode: "normal" });
      // switch_project
      const sw = await tool("switch_project", { name: "Nova API" });
      assert.equal(sw.body.result, "Switched to nova-api."); assert.equal((await get("/api/state")).activeProjectId, nova.id);
      const amb = await tool("switch_project", { name: "nova" });
      assert.equal(amb.body.ok, false); assert.match(amb.body.result, /2 projects match nova: nova-api, nova-admin/);
      assert.match((await tool("switch_project", { name: "zeta" })).body.result, /could not find a project called zeta/);
      // whitelist + argument validation
      assert.equal((await tool("delete_everything", {})).status, 400);
      assert.equal((await tool("send_to_queen", {})).status, 400);
      assert.equal((await tool("send_to_queen", "not json")).status, 400);
    } finally { await app.close(); }
  });

  test("plain-speech + protocol helpers", () => {
    assert.equal(plainSpeech("## Status\n- **Done**: [login](http://x) fixed\n1. Next: `cache`"), "Status.\nDone: login fixed.\nNext: cache.");
    assert.equal(normalizeProtocol("Wind-Down"), "wind_down"); assert.equal(normalizeProtocol("END NOW"), "end_now"); assert.equal(normalizeProtocol("resume"), "normal"); assert.equal(normalizeProtocol("explode"), null);
    const web = fs.readFileSync(path.join(ROOT, "web", "voice.js"), "utf8");
    for (const s of ["Ready", "Listening...", "Thinking...", "Speaking", "Auto-Muted", "No OpenAI Key -> Free Edge Online"]) assert.ok(web.includes(`"${s}"`), s);
    for (const s of ["RTCPeerConnection", "oai-events", "response.function_call_arguments.done", "function_call_output", "/api/voice/session", "/api/voice/tool", "webkitSpeechRecognition", "speechSynthesis"]) assert.ok(web.includes(s), s);
    assert.doesNotMatch(web, /openaiApiKey|sk-/, "the browser never handles the real key");
  });
});
