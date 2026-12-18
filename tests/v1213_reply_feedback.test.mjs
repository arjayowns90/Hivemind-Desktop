// v1.2.13 reply speed, live "thinking" feedback and context-meter regression suite.
//  - a new reply is drawn the moment its SSE "message" event arrives (no full state download first), and the thinking
//    indicator stays until that reply is on screen;
//  - GET /api/state never waits for a slow quota read (`agy usage --json`) or CLI discovery when a cached value exists;
//  - the thinking indicator is animated and carries an elapsed timer + a live activity line fed by Queen / Direct tool
//    events, updating only its own text nodes;
//  - the context meter uses the LAST model call's window of a turn, not the turn's usage summed over every tool round
//    trip (which showed ~95 % for a ~45K window).
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { formatElapsed, activityLabel, insertLiveMessage } from "../web/render_utils.js";
import { createStreamParser, usageContextTokens } from "../server/runners.mjs";
import * as runners from "../server/runners.mjs";
import { normalizeUsage } from "../server/state_store.mjs";
import { realUsage, computeThreadContext } from "../server/context_meter.mjs";
import { startServer } from "../server/index.mjs";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { seedScrubberChats, openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe("v1.2.13 unit: thinking indicator helpers", () => {
  test("formatElapsed: seconds, minutes, hours", () => {
    assert.equal(formatElapsed(0), "0s"); assert.equal(formatElapsed(7_900), "7s"); assert.equal(formatElapsed(65_000), "1m 05s");
    assert.equal(formatElapsed(3_725_000), "1h 02m"); assert.equal(formatElapsed(-5), "0s"); assert.equal(formatElapsed("x"), "0s");
  });
  test("activityLabel: one short plain line per tool event; file paths keep only their last two segments", () => {
    assert.equal(activityLabel({ type: "tool", name: "Read", detail: "/srv/acme-web-app/src/middleware/rate_limit.ts" }), "Reading …/middleware/rate_limit.ts");
    assert.equal(activityLabel({ type: "tool", name: "Read", detail: "acme\\src\\web\\app.js" }), "Reading …/web/app.js");
    assert.equal(activityLabel({ type: "tool", name: "Read", detail: "web/app.js" }), "Reading web/app.js");
    assert.equal(activityLabel({ type: "tool", name: "Grep", detail: "refreshSoon" }), "Searching refreshSoon");
    assert.equal(activityLabel({ type: "tool", name: "Bash", detail: "npm   test" }), "Running npm test");
    assert.equal(activityLabel({ type: "tool", name: "Edit", detail: "" }), "Editing a file");
    assert.equal(activityLabel({ type: "tool", name: "Task", detail: "x" }), "Running a sub-agent");
    assert.equal(activityLabel({ type: "text", text: "anything" }), "Writing the reply");
    assert.equal(activityLabel({ type: "usage" }), ""); assert.equal(activityLabel(null), "");
    assert.ok(activityLabel({ type: "tool", name: "Bash", detail: "x".repeat(500) }).length <= 70, "long details are cut");
  });
  test("insertLiveMessage: appends once per id, creates the thread list, ignores junk", () => {
    const messages = { t1: [{ id: "a", threadId: "t1", text: "one" }] };
    assert.equal(insertLiveMessage(messages, { id: "b", threadId: "t1", text: "two" }), true);
    assert.equal(insertLiveMessage(messages, { id: "b", threadId: "t1", text: "two again" }), false, "deduped by id");
    assert.deepEqual(messages.t1.map((m) => m.id), ["a", "b"]);
    assert.equal(insertLiveMessage(messages, { id: "c", threadId: "t2", text: "new thread" }), true);
    assert.equal(messages.t2.length, 1);
    for (const bad of [null, {}, { id: "x" }, { threadId: "t1" }, { id: 5, threadId: "t1" }]) assert.equal(insertLiveMessage(messages, bad), false);
    assert.equal(insertLiveMessage(null, { id: "z", threadId: "t1" }), false);
  });
});

describe("v1.2.13 context meter: a tool-using turn is measured by its last model call", () => {
  const asst = (cr, cw, out, extra = {}) => JSON.stringify({ type: "assistant", ...extra, message: { content: [{ type: "text", text: "x" }], usage: { input_tokens: 2, cache_read_input_tokens: cr, cache_creation_input_tokens: cw, output_tokens: out } } });
  const RESULT = JSON.stringify({ type: "result", result: "done", usage: { input_tokens: 10, cache_read_input_tokens: 356_308, cache_creation_input_tokens: 14_253, output_tokens: 11_515 }, total_cost_usd: 1.47 });

  test("stream parser: usage.contextTokens = the newest top-level call's window (sub-agent calls ignored)", () => {
    const p = createStreamParser("claude");
    p.push(asst(33_000, 7_000, 300)); p.push(asst(40_000, 1_500, 400));
    p.push(asst(900_000, 0, 10, { parent_tool_use_id: "toolu_1" })); // a sub-agent's own context never counts
    p.push(asst(41_500, 2_000, 1_200)); p.push(RESULT);
    const u = p.finish().usage;
    assert.equal(u.contextTokens, 2 + 41_500 + 2_000 + 1_200);
    assert.equal(u.cacheReadTokens, 356_308, "turn totals stay as reported (cost / usage pill)");
    assert.equal(usageContextTokens(u), 44_702);
    assert.equal(usageContextTokens({ inputTokens: 5, cacheReadTokens: 10, cacheWriteTokens: 20 }), 35, "no per-call data: the old sum");
  });
  test("a stream without per-call usage keeps the old shape (no contextTokens)", () => {
    const p = createStreamParser("claude");
    p.push(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "x" }] } })); p.push(RESULT);
    assert.equal("contextTokens" in p.finish().usage, false);
  });
  test("normalizeUsage keeps contextTokens; realUsage / computeThreadContext use it", () => {
    const u = normalizeUsage({ inputTokens: 10, outputTokens: 11_515, cacheReadTokens: 356_308, cacheWriteTokens: 14_253, costUsd: 1.47, contextTokens: 44_702 });
    assert.equal(u.contextTokens, 44_702);
    assert.equal("contextTokens" in normalizeUsage({ inputTokens: 10, outputTokens: 5 }), false);
    const msgs = [{ role: "user", text: "hi" }, { role: "queen", text: "reply", usage: u }];
    assert.equal(realUsage(msgs).windowTokens, 44_702);
    const { contextTokens: _drop, ...summed } = u;
    assert.equal(realUsage([{ role: "queen", text: "reply", usage: summed }]).windowTokens, 382_086, "older messages without it: unchanged");
    const ctx = computeThreadContext({ messages: msgs, autoCompactAt: 400_000 });
    assert.ok(ctx.pct < 15, `a 45K window reads ${ctx.pct} % of 400K, not ~95 %`);
  });
});

describe("v1.2.13 server: GET /api/state never waits for a quota read", () => {
  let app; let dataDir; let agyCalls = 0; let discCalls = 0;
  before(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v1213-state-"));
    app = await startServer({
      port: 0, dataDir, swarmStatePath: path.join(dataDir, "shared-swarm.json"), homeDir: path.join(dataDir, "home"), runners,
      discover: async () => { discCalls++; return { at: Date.now(), clis: { agy: { cli: "agy", found: true, path: "fake-agy" } }, local: {}, providers: { claude: { id: "claude", label: "Claude", tier: "flagship", runner: "claude", binPath: "fake", capabilities: ["code"], quotaGroup: "claude", defaultPrio: "burn", available: true, model: "claude-opus-5-5" } } }; },
      agyRunner: async () => { agyCalls++; await sleep(3000); return { ok: true, buckets: {}, providers: {} }; }, // a slow `agy usage --json` (v1.2.15: 3 s, so a loaded CI box can never blur "waited" vs "answered at once")
      telemetryPaths: { claudeRl: path.join(dataDir, "n1.json"), fableRl: path.join(dataDir, "n2.json"), codexRl: path.join(dataDir, "n3.json"), codexSessions: path.join(dataDir, "none") },
      telemetryMaxAgeMs: 1, // telemetry is always stale: the old code re-read the quota on every state request
      startScheduler: false, liveSyncOptions: false, requireAuth: false,
      hardwareOptions: { probe: async () => ({ cpuModel: "Test CPU", cpuCores: 8, totalRamGb: 64, gpuModel: null, vramTotalGb: null }), freemem: () => 48 * 1024 ** 3, totalmem: () => 64 * 1024 ** 3, gpuLiveProbe: async () => null },
    });
  });
  after(async () => { try { await app?.close(); } catch { /* closed */ } await rmDirRetry(dataDir); });

  test("the first request fills the caches; later ones answer at once while the stale quota refreshes in the background", async () => {
    const first = await fetch(`${app.url}/api/state`); assert.equal(first.status, 200); await first.json();
    assert.ok(agyCalls >= 1, "the first load reads the quota once");
    await sleep(20); // telemetry is stale again (max age 1 ms)
    const before = agyCalls; const t0 = performance.now();
    const res = await fetch(`${app.url}/api/state`); const body = await res.json(); const ms = performance.now() - t0;
    assert.equal(res.status, 200);
    assert.ok(ms < 1500, `answered in ${Math.round(ms)} ms (a quota read takes 3000 ms here)`);
    assert.ok(Array.isArray(body.slashCommands) && Array.isArray(body.modelCatalog), "slash table + model catalog still served");
    await sleep(100);
    assert.equal(agyCalls, before + 1, "the stale quota is refreshed in the background (one coalesced read)");
    assert.equal(discCalls, 1, "discovery stays cached");
  });
});

describe("v1.2.13 static: reply path + indicator wiring", () => {
  const app = read("web", "app.js"); const idx = read("server", "index.mjs"); const css = read("web", "styles.css");
  test("GET /api/state uses the cached router state", () => {
    assert.match(idx, /slashProviders = \(await routerStateNow\(\)\)\.providers;/);
    assert.match(idx, /if \(!disc \|\| !t\) return getRouterState\(\);/);
  });
  test("SSE message -> immediate insert + render; Queen events never re-render the chat", () => {
    // v1.2.32: a live message for another (docked) thread re-renders the chat panes instead of the main chat
    // v1.3.29: the insert branch also marks an off-screen chat unread (multi-line block); render + refresh order unchanged
    assert.match(app, /on\("message", \(m\) => \{\s*if \(insertLiveMessage\(S\.st\?\.messages, m\)\) \{\s*whenIdle\("live", \(\) => \{ if \(m\.threadId === S\.threadId\) renderChat\(\); else renderChatPanes\(\); \}\);\s*(?:\/\/[^\n]*\n\s*)?if \(!POPOUT && shouldMarkUnread\(m, [^\n]*\) setThreadUnread\(m\.threadId, true\);\s*\}\s*refreshSoon\(\);\s*\}\);/);
    assert.doesNotMatch(app, /\["approval", "message",/);
    assert.match(app, /if \(d\.role !== "queen" && d\.threadId === S\.threadId\)/);
    assert.match(read("server", "orchestrator.mjs"), /this\.emit\("worker_event", \{ workerId, threadId, providerId: provider\.id, (?:model: [^,]+, )?role, event:/);
  });
  test("indicator: timer + activity are separate text nodes; markdown results are remembered", () => {
    assert.match(app, /<div class="typing" data-typing role="status">/);
    assert.match(app, /setInterval\(tickTyping, 1000\);/);
    assert.match(app, /const hit = mdCache\.get\(key\); if \(hit !== undefined\) return hit;/);
    assert.match(css, /@keyframes typing-pulse/);
  });
});

describe("v1.2.13 real headless Chrome: live thinking indicator + instant reply", { skip: findBrowser() ? false : "no Chrome / Edge found" }, () => {
  let demo; let page; let ids;
  before(async () => {
    demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app", "billing-service"] }, serverOptions: { requireAuth: true } });
    ids = seedScrubberChats(demo.app.store, demo.projectId);
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1300, height: 800 });
    await page.openThread(ids.many); await sleep(500);
  });
  after(async () => { const removed = await page?.close(); assert.notEqual(removed, false, "temp Chrome profile removed"); try { await demo?.close(); } catch { /* closed */ } await rmDirRetry(demo?.dataDir); });
  const typing = () => page.evaluate(`(() => { const t = document.querySelector("#chatList [data-typing]"); if (!t) return null; return { label: t.querySelector(".typing-label").textContent, time: t.querySelector("[data-typing-time]").textContent, act: t.querySelector("[data-typing-act]").textContent, dots: t.querySelectorAll(".typing-dots i").length, anim: getComputedStyle(t.querySelector(".typing-dots i")).animationName }; })()`);

  test("thinking shows animated dots, a running timer and the Queen's live activity", async () => {
    demo.app.broadcast("orchestrator", { threadId: ids.many, phase: "queen" });
    await page.waitFor(`!!document.querySelector("#chatList [data-typing]")`, 4000);
    await page.evaluate(`window.__typingEl = document.querySelector("#chatList [data-typing]"); window.__lastMsg = document.querySelector("#chatList").lastElementChild.previousElementSibling; true`);
    let t = await typing();
    assert.equal(t.label, "Queen Bee is thinking"); assert.equal(t.dots, 3); assert.equal(t.anim, "typing-pulse"); assert.match(t.time, /^\d+s$/);
    demo.app.broadcast("worker_event", { workerId: "w_q", threadId: ids.many, providerId: "fable", role: "queen", event: { type: "tool", name: "Read", detail: "/srv/acme-web-app/src/middleware/rate_limit.ts" } });
    await page.waitFor(`document.querySelector("#chatList [data-typing-act]").textContent.includes("rate_limit.ts")`, 4000);
    // v1.2.15 de-flake: wait for the 1 s ticker (a loaded machine can delay a setInterval tick past a fixed sleep)
    await page.waitFor(`/^[1-9]\\d*s$/.test(document.querySelector("#chatList [data-typing-time]").textContent)`, 6000);
    t = await typing();
    assert.equal(t.act, "Reading …/middleware/rate_limit.ts"); assert.match(t.time, /^[1-9]\d*s$/, "the timer counts up");
    assert.equal(await page.evaluate(`document.querySelector("#chatList [data-typing]") === window.__typingEl && document.querySelector("#chatList").lastElementChild.previousElementSibling === window.__lastMsg`), true, "timer / activity updates never re-render the chat");
  });

  test("a worker bee's events do not overwrite the Queen's activity line", async () => {
    demo.app.broadcast("worker_event", { workerId: "w_bee", threadId: ids.many, providerId: "claude", role: "worker", event: { type: "tool", name: "Bash", detail: "npm test" } });
    await sleep(400);
    assert.equal((await typing()).act, "Reading …/middleware/rate_limit.ts");
  });

  test("the reply is on screen right after its event, with the indicator still up; `done` then removes the indicator", async () => {
    const marker = `LIVE_REPLY_${Date.now()}`;
    await page.evaluate(`window.__stateHits = 0; window.__t0 = performance.now(); window.__po = new PerformanceObserver((l) => { for (const e of l.getEntries()) if (e.name.includes("/api/state") && e.startTime >= window.__t0) window.__stateHits++; }); window.__po.observe({ type: "resource", buffered: false }); window.__shownAtHits = null; window.__mo = new MutationObserver(() => { if (window.__shownAtHits == null && document.getElementById("chatList").textContent.includes("${marker}")) window.__shownAtHits = window.__stateHits; }); window.__mo.observe(document.getElementById("chatList"), { childList: true, subtree: true }); true`);
    demo.app.store.addMessage(ids.many, { role: "queen", text: `Here is the ${marker}.`, meta: { providerId: "fable" } });
    await page.waitFor(`document.getElementById("chatList").textContent.includes("${marker}")`, 3000);
    assert.equal(await page.evaluate("window.__shownAtHits"), 0, "drawn before any /api/state download finished");
    assert.ok(await typing(), "the indicator is still up while the turn is not done");
    demo.app.broadcast("orchestrator", { threadId: ids.many, phase: "done", ok: true });
    await page.waitFor(`!document.querySelector("#chatList [data-typing]")`, 3000);
    await sleep(600); // the background state refresh lands: still exactly one copy of the reply
    assert.equal(await page.evaluate(`document.getElementById("chatList").textContent.split("${marker}").length - 1`), 1);
    await page.evaluate("window.__mo.disconnect(); window.__po.disconnect(); true");
  });

  test("a new turn restarts the timer; a Direct model run shows its own label", async () => {
    demo.app.broadcast("orchestrator", { threadId: ids.many, phase: "direct", direct: true });
    await page.waitFor(`!!document.querySelector("#chatList [data-typing]")`, 4000);
    const t = await typing();
    assert.match(t.label, / is replying$/); assert.match(t.time, /^[0-2]s$/); assert.equal(t.act, "", "no stale activity from the last turn");
    demo.app.broadcast("orchestrator", { threadId: ids.many, phase: "done", ok: true });
    await page.waitFor(`!document.querySelector("#chatList [data-typing]")`, 3000);
  });

  test("no page errors", () => { assert.deepEqual(page.errors, []); });
});
