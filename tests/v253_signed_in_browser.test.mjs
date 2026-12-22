import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);

import { detectBrowseIntent } from "../server/capabilities.mjs";
import { buildBrowserPromptBlock, pageAccessNote } from "../server/browser_engine.mjs";
import { createAgentBrowser, sensitiveFromRequest, UNTRUSTED_PAGE_NOTICE } from "../server/agent_browser.mjs";
import { Orchestrator, buildQueenContext, browserCliHint, BROWSER_REMINDER, BROWSER_HINT_SKIP_RUNNERS } from "../server/orchestrator.mjs";
import { StateStore } from "../server/state_store.mjs";
import { startServer } from "../server/index.mjs";
import * as runners from "../server/runners.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_PATH = path.join(ROOT, "server", "agent_browser_cli.mjs");

const waitFor = async (fn, { ms = 2500, what = "condition" } = {}) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`timed out waiting for ${what}`);
};

describe("v2.5.3 browse intent detection (strict same-line positives & zero false positives)", () => {
  const URL = "https://github.com/your-org/private-demo";

  test("matches intended positive phrasings (both URL-first and verb-first)", () => {
    const positives = [
      `${URL} inspect this and tell me what it is`,
      `${URL} can you inspect this`,
      `[x](${URL}) review`,
      `<${URL}> review`,
      `${URL} - check this out`,
      `review ${URL}`,
      `look at ${URL}`,
      `**${URL}** inspect`,
    ];
    for (const msg of positives) {
      assert.deepEqual(detectBrowseIntent(msg), { url: URL }, `expected match for: ${msg}`);
    }
  });

  test("ignores false positives, cross-line prose, and bare URLs", () => {
    const negatives = [
      `${URL} check failed`,
      `${URL}/api read timeout`,
      `${URL} load balancer`,
      `${URL} open issue #5`,
      `${URL} open source`,
      `${URL} read-only`,
      `${URL}\n\nReview the settings file`,
      `${URL} what does this do?`,
      URL,
    ];
    for (const msg of negatives) {
      assert.equal(detectBrowseIntent(msg), null, `expected null for: ${JSON.stringify(msg)}`);
    }
  });
});

describe("v2.5.3 origin binding, liveness, sensitive kinds, and snapshot cues", () => {
  test("origin mismatch on click fails closed (409, no replay); next snapshot prompts for B and withholds C", async () => {
    const cards = [];
    const requests = [];
    let hostReply = () => ({ ok: true });
    const ab = createAgentBrowser({
      hostConnected: () => true,
      send: (type, data) => {
        if (type === "agent_browser_request") {
          requests.push(data);
          queueMicrotask(() => ab.deliver({ requestId: data.requestId, ...hostReply(data) }));
        }
      },
      broadcast: (type, data) => { if (type === "agent_browser_approval") cards.push(data); },
    });
    const minted = ab.mintToken({ scope: "thread:t1", threadId: "t1", label: "Bee" });
    const rec = ab.authenticate(minted.token);
    ab.approveOrigin("thread:t1", "https://a.example.com");

    hostReply = (d) => ({ ok: true, result: { ok: true, url: d.url, title: "A" } });
    await ab.runAction(rec, { action: "navigate", url: "https://a.example.com/page" });

    // Host reports the live tab moved to B on click: expect 409 and ONLY 1 host request (no replay)
    const beforeClick = requests.length;
    hostReply = () => ({ ok: true, result: { ok: false, needsOrigin: "https://b.example.com", action: "click" } });
    await assert.rejects(
      () => ab.runAction(rec, { action: "click", selector: "#go" }),
      (e) => e.status === 409 && /moved to https:\/\/b\.example\.com/.test(e.message)
    );
    assert.equal(requests.length - beforeClick, 1, "mutating click never replays after origin mismatch");
    assert.equal(requests.at(-1).expectedOrigin, "https://a.example.com");

    // Next snapshot raises an origin card naming B; Deny -> 403 and no content
    hostReply = () => ({ ok: true, result: { ok: true, url: "https://b.example.com/home", text: "SECRET_B" } });
    const deniedSnap = ab.runAction(rec, { action: "snapshot" });
    const cardB = await waitFor(() => cards.find((c) => c.origin === "https://b.example.com"), { what: "B origin card" });
    assert.equal(cardB.kind, "origin");
    ab.decide(cardB.approvalId, "deny");
    await assert.rejects(() => deniedSnap, (e) => e.status === 403);

    // Approve B, then host returns a snapshot whose live url moved to unapproved C -> card for C, Deny -> 403
    ab.approveOrigin("thread:t1", "https://b.example.com");
    hostReply = () => ({ ok: true, result: { ok: true, url: "https://c.example.com/secret", text: "SECRET_C" } });
    const movedC = ab.runAction(rec, { action: "snapshot" });
    const cardC = await waitFor(() => cards.find((c) => c.origin === "https://c.example.com"), { what: "C origin card" });
    assert.equal(cardC.origin, "https://c.example.com");
    ab.decide(cardC.approvalId, "deny");
    await assert.rejects(() => movedC, (e) => e.status === 403);
    ab.close();
  });

  test("liveness: revokeToken, AbortSignal, and close() cancel waiting cards without dispatching to host", async () => {
    const resolved = [];
    let hostCalls = 0;
    const ab = createAgentBrowser({
      hostConnected: () => true,
      send: (type) => { if (type === "agent_browser_request") hostCalls++; },
      broadcast: (type, data) => { if (type === "agent_browser_approval_resolved") resolved.push(data); },
    });

    // 1) revokeToken during waiting card
    const m1 = ab.mintToken({ scope: "thread:rev", threadId: "rev", label: "Bee 1" });
    const r1 = ab.authenticate(m1.token);
    const p1 = ab.runAction(r1, { action: "navigate", url: "https://example.com/" });
    await waitFor(() => ab.listApprovals().length === 1, { what: "card 1" });
    m1.revoke();
    await assert.rejects(() => p1, (e) => e.status === 403 || e.status === 401);
    assert.equal(resolved.at(-1)?.status, "expired");
    assert.equal(hostCalls, 0);

    // 2) AbortSignal during waiting card
    const m2 = ab.mintToken({ scope: "thread:sig", threadId: "sig", label: "Bee 2" });
    const r2 = ab.authenticate(m2.token);
    const ac = new AbortController();
    const p2 = ab.runAction(r2, { action: "navigate", url: "https://example.com/" }, { signal: ac.signal });
    await waitFor(() => ab.listApprovals().length === 1, { what: "card 2" });
    ac.abort();
    await assert.rejects(() => p2, (e) => e.status === 403 || e.status === 401);
    assert.equal(resolved.at(-1)?.status, "expired");
    assert.equal(hostCalls, 0);

    // 3) close() with pending card does not throw and leaves tokenCount === 0
    const m3 = ab.mintToken({ scope: "thread:cls", threadId: "cls", label: "Bee 3" });
    const r3 = ab.authenticate(m3.token);
    const p3 = ab.runAction(r3, { action: "navigate", url: "https://example.com/" });
    await waitFor(() => ab.listApprovals().length === 1, { what: "card 3" });
    assert.doesNotThrow(() => ab.close());
    assert.equal(ab.tokenCount, 0);
    await assert.rejects(() => p3);
    assert.equal(hostCalls, 0);
  });

  test("sensitive kinds: OTP field detection and password once-only even under allowAllOrigins", async () => {
    assert.equal(sensitiveFromRequest("type", { selector: "#app_otp" }), "password");
    assert.equal(sensitiveFromRequest("type", { selector: "#options" }), null);

    let policy = { allowAllOrigins: true, allowAllDownloads: true, allowedOrigins: [], allowedDownloadOrigins: [] };
    const cards = [];
    const ab = createAgentBrowser({
      hostConnected: () => true,
      getApprovalPolicy: () => policy,
      saveApprovalPolicy: (next) => { policy = next; },
      send: (type, data) => {
        if (type === "agent_browser_request") {
          const result = data.action === "click" && !data.approvedSensitive
            ? { ok: false, needsApproval: "password", detail: 'sign-in / consent page: button "Authorize"' }
            : { ok: true, url: data.url || "https://example.com/oauth", text: "ok" };
          queueMicrotask(() => ab.deliver({ requestId: data.requestId, ok: true, result }));
        }
      },
      broadcast: (type, data) => { if (type === "agent_browser_approval") cards.push(data); },
    });
    const m = ab.mintToken({ scope: "thread:auth", threadId: "auth", label: "Bee" });
    const rec = ab.authenticate(m.token);
    await ab.runAction(rec, { action: "navigate", url: "https://example.com/oauth" });

    const clickP = ab.runAction(rec, { action: "click", selector: "#authorize" });
    const c = await waitFor(() => cards.find((x) => x.kind === "password"), { what: "password card under allowAllOrigins" });
    assert.throws(() => ab.decide(c.approvalId, "allow_site"), (e) => e.status === 400);
    ab.decide(c.approvalId, "allow_once");
    const out = await clickP;
    assert.equal(out.ok, true);
    ab.close();
  });

  test("snapshot prompt block and CLI snapshot notice + accessNote", async () => {
    const truncBlock = buildBrowserPromptBlock({ url: "https://example.com/doc", title: "Doc", text: "short", textLength: 20000 });
    assert.match(truncBlock, /Visible text \(truncated\):/);
    assert.doesNotMatch(truncBlock, /Console errors: none/);

    const block404 = buildBrowserPromptBlock({ url: "https://github.com/your-org/private-demo", title: "Page not found", text: "404", status: 404 });
    assert.match(block404, /may be private/);
    assert.match(block404, /do NOT conclude it does not exist/);

    const block200 = buildBrowserPromptBlock({ url: "https://example.com/", title: "OK", text: "hello", status: 200 });
    assert.doesNotMatch(block200, /may be private/);
    assert.equal(pageAccessNote({ status: 200, signIn: false }), "");
    assert.match(pageAccessNote({ status: 0, signIn: true }), /shows a sign-in form/);

    const ab = createAgentBrowser({
      hostConnected: () => true,
      send: (type, data) => {
        if (type === "agent_browser_request") {
          const result = data.action === "snapshot"
            ? { ok: true, url: "https://example.com/p", text: "hi", textLength: 2, status: 404, signIn: false }
            : { ok: true, url: data.url };
          queueMicrotask(() => ab.deliver({ requestId: data.requestId, ok: true, result }));
        }
      },
    });
    const m = ab.mintToken({ scope: "thread:snap", threadId: "snap", label: "Bee" });
    const rec = ab.authenticate(m.token);
    ab.approveOrigin("thread:snap", "https://example.com");
    await ab.runAction(rec, { action: "navigate", url: "https://example.com/p" });
    const snap = await ab.runAction(rec, { action: "snapshot", screenshot: false });
    assert.equal(snap.notice, UNTRUSTED_PAGE_NOTICE);
    assert.match(snap.accessNote, /may be private/);
    ab.close();
  });

  test("writable startRun mints and revokes its browser token", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v253-tok-"));
    const app = await startServer({
      port: 0, dataDir: dir, homeDir: dir, swarmStatePath: path.join(dir, "shared-swarm.json"), runners, requireAuth: true,
      discover: async () => ({ at: Date.now(), clis: {}, local: {}, providers: {} }),
      agyRunner: async () => ({ ok: false, error: "agy not installed", buckets: {}, providers: {} }),
      telemetryPaths: { claudeRl: path.join(dir, "a.json"), fableRl: path.join(dir, "b.json"), codexRl: path.join(dir, "c.json"), codexSessions: path.join(dir, "s") },
      metricsOptions: { gpuSampler: { start() {}, stop() {}, latest: () => null }, intervalMs: 50 },
      hardwareOptions: { probe: async () => ({ cpuModel: "Test CPU", cpuCores: 8, totalRamGb: 64, gpuModel: null, vramTotalGb: null }), freemem: () => 48 * 1024 ** 3, totalmem: () => 64 * 1024 ** 3, gpuLiveProbe: async () => null },
    });
    try {
      assert.equal(app.agentBrowser.tokenCount, 0);
      const run = runners.startRun({
        provider: { id: "qwen", runner: "qwen", binPath: process.execPath, label: "Writable fake bee" },
        prompt: "setTimeout(() => {}, 120)",
        readOnly: false,
        browserScope: "thread:w1",
      });
      assert.equal(app.agentBrowser.tokenCount, 1, "writable run mints a browser token immediately");
      await run.promise;
      assert.equal(app.agentBrowser.tokenCount, 0, "writable run revokes its browser token on exit");
    } finally {
      await app.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("v2.5.3 prompts, resumed Queen reminder, and PowerShell/Bash CLI execution", () => {
  test("browserCliHint is wired into launchWorker, fresh runSteered, fresh writable directPrompt, and omitted for readOnly / local", () => {
    const hint = browserCliHint();
    assert.doesNotMatch(hint, /[<>|]/, "hint must contain no shell redirect/pipe chars (<, |, >)");
    assert.ok(BROWSER_HINT_SKIP_RUNNERS.has("local"));

    const resumed = buildQueenContext({ protocol: "normal", resuming: true, routerState: { order: [], providers: {} } });
    assert.ok(resumed.includes(BROWSER_REMINDER), "resumed Queen context carries BROWSER_REMINDER");

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v253-orch-"));
    try {
      const store = new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "s.json") });
      const tid = store.addThread({ title: "Test" }).id;
      const seen = [];
      const orch = new Orchestrator({
        store,
        getRouterState: () => ({ order: [], providers: {} }),
        runners: { startRun: () => ({ promise: Promise.resolve({ ok: true, text: "done" }), stop: () => {} }) },
      });
      orch.runProvider = (opts) => { seen.push(opts); return { promise: Promise.resolve({ ok: true, text: "done" }), stop: () => {} }; };

      // launchWorker: writable codex gets hint; readOnly gets none; local runner gets none
      orch.launchWorker({ taskType: "code", task: "do x", readOnly: false }, { provider: { id: "codex", runner: "codex" } }, { workerId: "w1", threadId: tid, project: null, manual: false, heavy: false });
      assert.ok(seen.at(-1).prompt.includes("PowerShell: & $env:HIVEMIND_BROWSER_NODE"), "launchWorker writable includes hint");
      orch.launchWorker({ taskType: "scout", task: "read x", readOnly: true }, { provider: { id: "claude", runner: "claude" } }, { workerId: "w2", threadId: tid, project: null, manual: false, heavy: false });
      assert.ok(!seen.at(-1).prompt.includes("HIVEMIND_BROWSER_CLI"), "launchWorker readOnly omits hint");
      orch.launchWorker({ taskType: "code", task: "do local", readOnly: false }, { provider: { id: "ollama", runner: "local" } }, { workerId: "w3", threadId: tid, project: null, manual: false, heavy: false });
      assert.ok(!seen.at(-1).prompt.includes("HIVEMIND_BROWSER_CLI"), "launchWorker local omits hint");

      // fresh runSteered: writable gets hint, readOnly & local omit it
      orch.runSteered({ taskType: "code", task: "do y", readOnly: false }, { provider: { id: "claude", runner: "claude" } }, { workerId: "w4", threadId: tid, project: null, manual: false, heavy: false, previous: { text: "prev" }, step: { kind: "followup", text: "next" } });
      assert.ok(seen.at(-1).prompt.includes("PowerShell: & $env:HIVEMIND_BROWSER_NODE"), "fresh runSteered writable includes hint");
      orch.runSteered({ taskType: "code", task: "do y", readOnly: true }, { provider: { id: "claude", runner: "claude" } }, { workerId: "w5", threadId: tid, project: null, manual: false, heavy: false, previous: { text: "prev" }, step: { kind: "followup", text: "next" } });
      assert.ok(!seen.at(-1).prompt.includes("HIVEMIND_BROWSER_CLI"), "fresh runSteered readOnly omits hint");
      orch.runSteered({ taskType: "code", task: "do y", readOnly: false }, { provider: { id: "ollama", runner: "local" } }, { workerId: "w6", threadId: tid, project: null, manual: false, heavy: false, previous: { text: "prev" }, step: { kind: "followup", text: "next" } });
      assert.ok(!seen.at(-1).prompt.includes("HIVEMIND_BROWSER_CLI"), "fresh runSteered local omits hint");

      // directPrompt: fresh writable gets hint; readOnly, resuming, and local omit it
      const dpWritable = orch.directPrompt(tid, { resuming: false, readOnly: false, text: "hi", runHint: { runner: "claude" } });
      assert.ok(dpWritable.includes("PowerShell: & $env:HIVEMIND_BROWSER_NODE"), "fresh writable directPrompt includes hint");
      const dpRo = orch.directPrompt(tid, { resuming: false, readOnly: true, text: "hi", runHint: { runner: "claude" } });
      assert.ok(!dpRo.includes("HIVEMIND_BROWSER_CLI"), "readOnly directPrompt omits hint");
      const dpLocal = orch.directPrompt(tid, { resuming: false, readOnly: false, text: "hi", runHint: { runner: "local" } });
      assert.ok(!dpLocal.includes("HIVEMIND_BROWSER_CLI"), "local directPrompt omits hint");
      const dpResume = orch.directPrompt(tid, { resuming: true, readOnly: false, text: "hi", runHint: { runner: "claude" } });
      assert.ok(!dpResume.includes("HIVEMIND_BROWSER_CLI"), "resumed directPrompt omits hint");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("both PowerShell and Bash command lines from browserCliHint() run cleanly against a stub server", async () => {
    const received = [];
    const srv = http.createServer((req, res) => {
      let raw = "";
      req.setEncoding("utf8");
      req.on("data", (c) => { raw += c; });
      req.on("end", () => {
        received.push({ url: req.url, body: JSON.parse(raw) });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const { port } = srv.address();
    try {
      const env = {
        ...process.env,
        HIVEMIND_BROWSER_NODE: process.execPath,
        HIVEMIND_BROWSER_CLI: CLI_PATH,
        HIVEMIND_BROWSER_URL: `http://127.0.0.1:${port}/api/agent-browser`,
        HIVEMIND_BROWSER_TOKEN: "t".repeat(64),
      };
      const lines = browserCliHint().split("\n");
      const psCmd = lines.find((l) => l.includes("PowerShell:")).split("PowerShell:")[1].trim();
      const bashCmd = lines.find((l) => l.includes("Bash:")).split("Bash:")[1].trim();

      if (process.platform === "win32") {
        await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", psCmd], { env, encoding: "utf8", timeout: 15_000 });
        assert.deepEqual(received.at(-1)?.body, { action: "navigate", url: "https://example.com/page" });
      }
      const gitBash = [
        "C:\\Program Files\\Git\\bin\\bash.exe",
        "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
        "/bin/bash",
      ].find((p) => fs.existsSync(p));
      if (gitBash) {
        await execFileAsync(gitBash, ["-c", bashCmd], { env, encoding: "utf8", timeout: 15_000 });
        assert.deepEqual(received.at(-1)?.body, { action: "navigate", url: "https://example.com/page" });
      }
    } finally {
      await new Promise((r) => srv.close(r));
    }
  });
});
