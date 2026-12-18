// v1.2.2 wave 2: Context Window Meter & Auto-Compact, Draft-to-notes.md relay, Direct Bee Steering, and the four
// Queen Bee polish items (scheduled SAVE lock, pending-review dedup, missed-task stagger, locked @ subfolders).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { startServer } from "../server/index.mjs";
import { StateStore } from "../server/state_store.mjs";
import { AUTO_COMPACT_PRESETS, estimateTokens, computeThreadContext, compactMessages, normalizeAutoCompact, fmtTokens, SYSTEM_TOOLS_TOKENS, SYSTEM_PROMPT_TOKENS, MCP_TOKENS_PER_SERVER, MESSAGE_OVERHEAD_TOKENS, queenHistoryLine } from "../server/context_meter.mjs";
import { formatNoteEntry, countPending, HANDOFF_PROMPT } from "../server/notes_relay.mjs";
import { createScheduler } from "../server/scheduler.mjs";
import { projectFiles } from "../server/project_files.mjs";
import { contextPill, contextSegments, contextPopoverHtml, contextLevel, CONTEXT_SEGMENTS } from "../web/context_widget.js";
import { modelPillLabel, steerRequest, steerableBees, beeDisplayName, STEER_LABELS } from "../web/composer_menu.js";
import { beeMenu } from "../web/menu_items.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v122w2-"));
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ } });
let n = 0;
const tmp = (name) => { const d = path.join(tmpRoot, `${name}-${++n}`); fs.mkdirSync(d, { recursive: true }); return d; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, { timeout = 8000, step = 15, what = "condition" } = {}) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeout) throw new Error(`timed out waiting for ${what}`);
    await sleep(step);
  }
}
const TOKEN = "v122-wave2-test-token";

/** Test server with fake discovery / telemetry / hardware and a scriptable runner. */
async function makeServer({ startRun, stopRun, providers }) {
  const root = tmp("srv");
  const app = await startServer({
    port: 0, dataDir: path.join(root, "state"), swarmStatePath: path.join(root, "board.json"), homeDir: root,
    accessToken: TOKEN, startScheduler: false,
    telemetryPaths: Object.fromEntries(["claudeRl", "fableRl", "codexRl", "codexSessions", "ownClaudeRl", "ownFableRl"].map((k) => [k, path.join(root, "no-telemetry", k)])),
    guardOptions: { launchStaggerMs: 0 },
    discover: async () => ({ clis: {}, local: {}, providers }),
    agyRunner: async () => ({ ok: false, providers: {}, buckets: {} }),
    hardwareOptions: { probe: async () => ({}), freemem: () => 32 * 1024 ** 3, gpuLiveProbe: async () => null },
    runners: { startRun, stopRun, killAll: async () => [] },
  });
  const req = (url, body, { token = TOKEN } = {}) => fetch(app.url + url, {
    method: body === undefined ? "GET" : "POST",
    headers: { ...(token ? { "x-hivemind-token": token } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const post = async (url, body) => { const r = await req(url, body); const d = await r.json(); assert.ok(r.ok, `${url} -> ${r.status} ${JSON.stringify(d)}`); return d; };
  const get = async (url) => { const r = await req(url); const d = await r.json(); assert.ok(r.ok, `${url} -> ${r.status} ${JSON.stringify(d)}`); return d; };
  // live SSE capture
  const sse = { text: "" };
  const ctl = new AbortController();
  const es = await fetch(`${app.url}/api/events?token=${TOKEN}`, { signal: ctl.signal });
  const reader = es.body.getReader(); const dec = new TextDecoder();
  (async () => { try { for (;;) { const { value, done } = await reader.read(); if (done) break; sse.text += dec.decode(value, { stream: true }); } } catch { /* aborted */ } })();
  const close = async () => { ctl.abort(); await app.close(); };
  return { app, root, req, post, get, sse, close };
}
const prov = (id, extra = {}) => ({ id, available: true, tier: "flagship", defaultPrio: "normal", capabilities: ["code", "read_heavy", "summarize"], ...extra });
const queenProv = () => prov("fable", { queenOnly: true, capabilities: ["queen", "review"] });

// ======================================================================================== 1. context meter
test("context_meter: estimateTokens, breakdown, presets & wouldCompactNow", () => {
  assert.equal(estimateTokens("abcd"), 1); assert.equal(estimateTokens("abcde"), 2); assert.equal(estimateTokens(null), 0); assert.equal(estimateTokens(""), 0);
  assert.deepEqual([...AUTO_COMPACT_PRESETS], ["auto", 1_000_000, 500_000, 400_000, 300_000], "v1.2.19: Claude Code's presets, no 200K");
  const ctx = computeThreadContext({
    thread: { messages: [{ text: "x".repeat(400) }, { text: "y".repeat(40) }] },
    skills: [{ slug: "deploy", description: "Ship it", enabled: true }, { slug: "off", description: "disabled", enabled: false }],
    rules: [{ bytes: 400, enabled: true }, { bytes: 4000, enabled: false }],
    mcpServers: [{ enabled: true }, { enabled: true }, { enabled: false }],
    autoCompactAt: "auto",
  });
  // v1.3.31: the messages bucket counts the history lines really sent ("[role] text"), not bare text
  assert.equal(ctx.breakdown.messages, estimateTokens(queenHistoryLine({ text: "x".repeat(400) })) + estimateTokens(queenHistoryLine({ text: "y".repeat(40) })) + 2 * MESSAGE_OVERHEAD_TOKENS);
  assert.equal(ctx.breakdown.systemTools, SYSTEM_TOOLS_TOKENS);
  assert.equal(ctx.breakdown.mcpTools, 2 * MCP_TOKENS_PER_SERVER);
  assert.equal(ctx.breakdown.systemPrompt, SYSTEM_PROMPT_TOKENS + 100);
  assert.equal(ctx.breakdown.skills, estimateTokens("/deploy Ship it") + 8);
  assert.equal(ctx.usedTokens, Object.values(ctx.breakdown).reduce((a, b) => a + b, 0));
  assert.equal(ctx.limitTokens, 400_000, "auto = 400K");
  assert.equal(ctx.autoCompactAt, "auto");
  assert.equal(ctx.pct, Math.round((ctx.usedTokens / 400_000) * 1000) / 10);
  assert.deepEqual(ctx.presets.map((p) => p.label), ["Auto (400K)", "1M", "500K", "400K", "300K"]);
  assert.ok(ctx.presets.every((p) => p.wouldCompactNow === false), "a small thread never compacts");

  // a ~325K-token thread: only presets that would trim it show "Would compact now"
  const big = computeThreadContext({ messages: Array.from({ length: 5 }, () => ({ text: "z".repeat(260_000) })), autoCompactAt: 300_000 });
  // v1.3.31: the meter shows what the budget-packed prompt really sends (4 of 5 fit), never more than the limit
  assert.ok(big.threadTokens > 300_000 && big.threadTokens < 400_000, String(big.threadTokens));
  assert.equal(big.limitTokens, 300_000); assert.ok(big.usedTokens <= 300_000 && big.pct >= 90, String(big.pct));
  assert.equal(big.sentMessages, 4); assert.equal(big.trimmedMessages, 1);
  assert.deepEqual(Object.fromEntries(big.presets.map((p) => [p.label, p.wouldCompactNow])), { "Auto (400K)": false, "1M": false, "500K": false, "400K": false, "300K": true });
  assert.equal(normalizeAutoCompact("auto"), "auto"); assert.equal(normalizeAutoCompact(200_000), 300_000, "v1.2.19: legacy 200K -> 300K"); assert.equal(normalizeAutoCompact("500000"), 500_000);
  for (const bad of [123, "1M", null, -1, 400_001]) assert.throws(() => normalizeAutoCompact(bad), /autoCompactAt/);
  assert.equal(fmtTokens(42_500), "42.5K"); assert.equal(fmtTokens(400_000), "400K"); assert.equal(fmtTokens(1_000_000), "1M"); assert.equal(fmtTokens(900), "900");
});

test("context_meter: compactMessages keeps the latest turns verbatim and folds earlier summaries", () => {
  const msgs = Array.from({ length: 10 }, (_, i) => ({ id: `m${i}`, threadId: "t1", role: i % 2 ? "queen" : "user", text: `message ${i} ${"lorem ipsum ".repeat(200)}`, at: 1000 + i }));
  const four = msgs.slice(0, 4); assert.equal(compactMessages(four), four, "exactly keepRecent messages: unchanged");
  const short = msgs.slice(0, 3); assert.equal(compactMessages(short), short, "nothing to compact: same array");
  const out = compactMessages(msgs, { now: 5000 });
  assert.equal(out.length, 5);
  assert.equal(out[0].role, "system");
  assert.deepEqual(out[0].meta, { compacted: true, compactedCount: 6, compactedAt: 5000 });
  assert.equal(out[0].threadId, "t1");
  assert.match(out[0].text, /Compacted 6 earlier messages/);
  for (let i = 0; i < 6; i++) assert.match(out[0].text, new RegExp(`- \\[(user|queen)\\] message ${i} `));
  assert.deepEqual(out.slice(1), msgs.slice(6), "latest 4 verbatim");
  const before = computeThreadContext({ messages: msgs }); const afterCtx = computeThreadContext({ messages: out });
  assert.ok(afterCtx.breakdown.messages < before.breakdown.messages / 2, "token usage drops immediately");
  // a second pass folds the earlier summary in
  const more = [...out, { id: "m10", role: "user", text: "ten" }, { id: "m11", role: "queen", text: "eleven" }];
  const again = compactMessages(more, { keepRecent: 4, now: 6000 });
  assert.equal(again.length, 5); assert.equal(again[0].meta.compactedCount, 8);
  assert.match(again[0].text, /message 0 /, "earlier bullets carried over");
  assert.deepEqual(again.slice(1).map((m) => m.id), ["m8", "m9", "m10", "m11"]);
  assert.equal(compactMessages(again), again, "already compact: unchanged");
});

test("context widget (web): pill levels, color-coded segments and the popover layout", () => {
  assert.equal(contextLevel(74.9), "ok"); assert.equal(contextLevel(75), "warn"); assert.equal(contextLevel(89.9), "warn"); assert.equal(contextLevel(90), "danger");
  assert.deepEqual(contextPill({ pct: 18.4 }), { text: "18%", level: "ok", ring: 0.184 });
  assert.deepEqual(CONTEXT_SEGMENTS.map(([, l, c]) => [l, c]), [["Messages", "#3b82f6"], ["System tools", "#f97316"], ["MCP tools", "#10b981"], ["System prompt", "#f59e0b"], ["Skills", "#9ca3af"]]);
  const ctx = computeThreadContext({ messages: [{ text: "q".repeat(120_000) }], mcpServers: [{ enabled: true }], skills: [{ slug: "a", enabled: true }] });
  const segs = contextSegments(ctx);
  assert.equal(segs.length, 5); assert.ok(segs.reduce((a, s) => a + s.width, 0) <= 100);
  assert.equal(segs[0].tokens, ctx.breakdown.messages);
  const html = contextPopoverHtml({ ...ctx, usedTokens: 42_500, compactable: true });
  for (const s of ['<div class="ctx-h">Context</div>', "% used", "42.5K / 400K", "Auto-compact at", ">Auto (400K)<", ">1M<", ">500K<", ">400K<", ">300K<", "Messages", "System tools", "MCP tools", "System prompt", "Skills", "Compact now", "#3b82f6", "#f97316", "#10b981", "#f59e0b", "#9ca3af"]) assert.ok(html.includes(s), s);
  assert.ok(!html.includes(">200K<"), "v1.2.19: no 200K option");
  const hot = computeThreadContext({ messages: Array.from({ length: 5 }, () => ({ text: "z".repeat(260_000) })), autoCompactAt: 300_000 });
  const hotHtml = contextPopoverHtml(hot);
  assert.match(hotHtml, /300K · Would compact now/); assert.match(hotHtml, />90% used</, "v1.3.31: what is really sent (never above 100 %)"); assert.match(hotHtml, /data-ctx-history>Sending the newest 4 messages · 1 older left out/); assert.match(hotHtml, /class="ctx-hint">Would compact now/);
  assert.match(hotHtml, /class="ctx-used danger"/);
  assert.match(contextPopoverHtml(null), /Start a chat/);
});

test("HTTP: GET context, POST compact (SSE state), POST context/settings — token protected + auto-compact before Queen", async (t) => {
  const calls = [];
  const s = await makeServer({
    providers: { codex: prov("codex"), fable: queenProv() },
    startRun(opts) { calls.push(opts); return { runId: `r${calls.length}`, promise: Promise.resolve({ ok: true, text: "REPLY_TO_USER:\nNoted.\nDISPATCH_PLAN:\n[]", steps: [] }) }; },
  });
  t.after(() => s.close());
  const thread = await s.post("/api/threads", { title: "ctx" });
  for (let i = 0; i < 8; i++) s.app.store.addMessage(thread.id, { role: i % 2 ? "queen" : "user", text: `turn ${i} ${"words ".repeat(300)}` });

  // token protection
  for (const [url, body] of [[`/api/threads/${thread.id}/context`, undefined], [`/api/threads/${thread.id}/compact`, {}], ["/api/context/settings", { autoCompactAt: "auto" }]]) {
    assert.equal((await s.req(url, body, { token: null })).status, 401, url);
  }
  assert.equal((await s.req("/api/threads/thr_missing/context")).status, 404);

  const c1 = await s.get(`/api/threads/${thread.id}/context`);
  assert.equal(c1.threadId, thread.id); assert.equal(c1.messageCount, 8); assert.equal(c1.limitTokens, 400_000); assert.equal(c1.autoCompactAt, "auto");
  assert.ok(c1.breakdown.messages > 3000);

  // settings: validated + persisted
  assert.equal((await s.req("/api/context/settings", { autoCompactAt: 123 })).status, 400);
  assert.equal((await s.req("/api/context/settings", { autoCompactAt: "auto", extra: 1 })).status, 200, "unknown body keys are ignored");
  // v1.2.19: a legacy 200K request is migrated to 300K (never refused, never stored as 200K)
  assert.deepEqual((await s.post("/api/context/settings", { autoCompactAt: 200_000 })).context, { autoCompactAt: 300_000 });
  assert.deepEqual(new StateStore({ dataDir: s.app.store.dataDir, swarmStatePath: path.join(s.root, "board.json") }).getContextSettings(), { autoCompactAt: 300_000 });
  assert.equal((await s.get(`/api/threads/${thread.id}/context`)).limitTokens, 300_000);

  // compact now
  const c2 = await s.post(`/api/threads/${thread.id}/compact`, {});
  assert.equal(c2.compacted, true); assert.equal(c2.compactedCount, 4); assert.equal(c2.messageCount, 5);
  assert.ok(c2.usedTokens < c1.usedTokens);
  const msgs = s.app.store.getMessages(thread.id);
  assert.equal(msgs[0].meta.compacted, true); assert.match(msgs[4].text, /^turn 7 /);
  await waitFor(() => /event: state\n/.test(s.sse.text), { what: "SSE state" });
  const c3 = await s.post(`/api/threads/${thread.id}/compact`, {});
  assert.equal(c3.compacted, false, "second press: nothing left to compact");

  // auto-compact trigger: push the thread over the 300K limit, then message the Queen
  // v1.3.31: [worker] lines are clipped in a fresh Queen prompt, so the big replies that overflow the budget are Queen turns
  for (let i = 0; i < 5; i++) s.app.store.addMessage(thread.id, { role: "queen", text: `long ${i} ${"q".repeat(250_000)}` });
  for (let i = 0; i < 5; i++) s.app.store.addMessage(thread.id, { role: "worker", text: `big ${i} ${"b".repeat(250_000)}` });
  const over = await s.get(`/api/threads/${thread.id}/context`);
  assert.ok(over.threadTokens >= 300_000 && over.trimmedMessages > 0 && over.needsCompact, "the packed prompt would trim -> due for compaction");
  calls.length = 0;
  await s.post(`/api/threads/${thread.id}/message`, { text: "What next?" });
  await waitFor(() => calls.some((c) => c.provider.id === "fable"), { what: "Queen run" });
  await waitFor(() => /"phase":"auto_compact"/.test(s.sse.text), { what: "auto_compact notice" });
  assert.match(s.sse.text, /event: notice\n.*Context auto-compacted/);
  const after2 = s.app.store.getMessages(thread.id);
  assert.equal(after2[0].meta.compacted, true);
  assert.ok(after2[0].meta.compactedCount >= 8);
  const afterCtx = await s.get(`/api/threads/${thread.id}/context`);
  assert.ok(afterCtx.usedTokens < 300_000 && !afterCtx.needsCompact && afterCtx.trimmedMessages === 0, "compacted below the limit");
  assert.equal(calls.find((c) => c.provider.id === "fable").prompt.split("q".repeat(1000)).length - 1, 0, "folded Queen turns are summarised, not pasted");
  const queenPrompt = calls.find((c) => c.provider.id === "fable").prompt;
  // v1.2.15: the 3 newest big bee turns survive compaction, but a fresh session's history clips each [worker] line
  assert.equal(queenPrompt.split("b".repeat(1000)).length - 1, 0, "raw bee output never reaches the Queen verbatim");
  assert.equal((queenPrompt.match(/^\[worker\] big \d b+ …\[clipped/gm) || []).length, 3, "only the 3 newest big turns remain (clipped)");
  assert.ok(queenPrompt.includes("What next?"));
});

// ======================================================================================== 2. relay + steering
test("Draft to notes.md: worker answers, HMD appends atomically, Queen never runs; hand-off ticks entries", async (t) => {
  const calls = [];
  const s = await makeServer({
    providers: { qwen: prov("qwen", { tier: "budget" }), fable: queenProv() },
    startRun(opts) {
      calls.push(opts);
      const text = opts.provider.id === "qwen" ? "- Retry with backoff\n- Open question: max attempts?" : "REPLY_TO_USER:\nReviewed notes.\nDISPATCH_PLAN:\n[]";
      return { runId: `r${calls.length}`, promise: Promise.resolve({ ok: true, text, steps: [] }) };
    },
  });
  t.after(() => s.close());
  const proj = tmp("notes-proj");
  const project = await s.post("/api/projects", { name: "Demo", path: proj });
  const thread = await s.post("/api/threads", { projectId: project.id, title: "notes" });
  const url = `/api/threads/${thread.id}/message`;

  assert.equal((await s.req(url, { text: "plain queen note", draftToNotes: true })).status, 400, "Queen model cannot draft");
  assert.equal((await s.req(url, { text: "/q x", draftToNotes: true, handoffNotes: true })).status, 400);
  assert.equal((await s.get(`/api/notes?projectId=${project.id}`)).exists, false);
  assert.equal((await s.req(url, { text: HANDOFF_PROMPT, handoffNotes: true })).status, 404, "no notes.md yet");

  assert.equal((await s.req(url, { text: "/q remember to add retry logic", draftToNotes: true })).status, 202);
  await waitFor(() => s.app.store.getMessages(thread.id).some((m) => m.meta?.draftToNotes && m.role === "system"), { what: "draft done" });
  const notes = fs.readFileSync(path.join(proj, "notes.md"), "utf8");
  assert.match(notes, /^# Notes\n/);
  assert.match(notes, /\n- \[ \] \*\*\d{4}-\d{2}-\d{2} \d{2}:\d{2}\*\* · qwen — remember to add retry logic\n/);
  assert.match(notes, /\n {2}- Retry with backoff\n {2}- Open question: max attempts\?\n/);
  assert.deepEqual(fs.readdirSync(proj).sort(), ["notes.md"], "atomic write leaves no temp files");
  assert.equal(calls.length, 1); assert.equal(calls[0].provider.id, "qwen"); assert.equal(calls[0].readOnly, true);
  assert.match(calls[0].prompt, /Draft-to-notes\.md relay/);
  assert.ok(!calls.some((c) => c.provider.id === "fable"), "zero Queen Bee tokens");
  assert.ok(!/"phase":"queen"/.test(s.sse.text));
  await waitFor(() => /event: notes\n/.test(s.sse.text), { what: "SSE notes" });
  const msgs = s.app.store.getMessages(thread.id);
  assert.equal(msgs[0].meta.draftToNotes, true);
  assert.ok(msgs.some((m) => m.role === "worker" && m.meta?.draftToNotes));

  await s.post(url, { text: "/q second idea", draftToNotes: true });
  await waitFor(() => countPending(fs.readFileSync(path.join(proj, "notes.md"), "utf8")) === 2, { what: "second entry" });
  assert.equal((await s.get(`/api/notes?projectId=${project.id}`)).pending, 2);

  // hand-off: Queen gets notes.md attached, pending entries are ticked
  await s.post(url, { text: HANDOFF_PROMPT, handoffNotes: true });
  await waitFor(() => calls.some((c) => c.provider.id === "fable"), { what: "Queen hand-off" });
  const qp = calls.find((c) => c.provider.id === "fable").prompt;
  assert.match(qp, /Review notes\.md and propose the next wave for planned\.md/);
  assert.match(qp, /## notes\.md \(attached: /); assert.match(qp, /remember to add retry logic/); assert.match(qp, /second idea/);
  const st = await s.get(`/api/notes?projectId=${project.id}`);
  assert.equal(st.pending, 0); assert.equal(st.exists, true);
  assert.equal((fs.readFileSync(path.join(proj, "notes.md"), "utf8").match(/^- \[x\] /gm) || []).length, 2);
  assert.equal(s.app.store.getMessages(thread.id).find((m) => m.text === HANDOFF_PROMPT).meta.notesHandoff.name, "notes.md");
});

test("notes relay helpers: deterministic entry format", () => {
  const at = new Date(2026, 2, 4, 9, 5).getTime();
  assert.equal(formatNoteEntry({ note: "Fix login\nsecond line", answer: "Answer A\n\nB", providerId: "local", now: at }),
    "- [ ] **2026-03-04 09:05** · local — Fix login\n  second line\n\n  Answer A\n\n  B\n");
  assert.equal(countPending("- [ ] **2026-03-04 09:05** · x — a\n- [x] **2026-03-04 09:05** · x — b\n- [ ] not an entry"), 1);
});

test("Direct Bee Steering: append on a queued bee, follow-up & interrupt on a buzzing bee", async (t) => {
  const calls = []; const runs = new Map();
  const plan = 'REPLY_TO_USER:\nTwo tasks.\nDISPATCH_PLAN:\n[{"task":"Task A build parser","provider":"codex"},{"task":"Task B write docs","provider":"codex"}]';
  const s = await makeServer({
    providers: { codex: prov("codex"), fable: queenProv() },
    startRun(opts) {
      const runId = `r${calls.length + 1}`;
      calls.push({ ...opts, runId });
      if (opts.provider.id === "fable") return { runId, promise: Promise.resolve({ ok: true, text: opts.prompt.includes("## Worker results") ? "REPLY_TO_USER:\nSigned off.\nDISPATCH_PLAN:\n[]" : plan, steps: [] }) };
      let resolve; const promise = new Promise((r) => { resolve = r; });
      runs.set(runId, resolve);
      return { runId, promise };
    },
    async stopRun(runId) { const r = runs.get(runId); if (!r) return { ok: false }; r({ ok: false, stopped: true, text: "partial", sessionId: "sess-A", steps: [] }); return { ok: true }; },
  });
  t.after(() => s.close());
  await s.post("/api/protocol", { protocol: "full_tilt" });
  await s.post("/api/safety", { maxParallelWorkers: 1 });
  const thread = await s.post("/api/threads", { title: "steer" });
  await s.post(`/api/threads/${thread.id}/message`, { text: "Do both" });

  const codexCalls = () => calls.filter((c) => c.provider.id === "codex");
  await waitFor(() => codexCalls().length === 1, { what: "bee A buzzing" });
  const workers = () => s.app.store.state.workers;
  const A = await waitFor(() => workers().find((w) => w.task === "Task A build parser" && w.status === "working"), { what: "A working" });
  const B = await waitFor(() => workers().find((w) => w.task === "Task B write docs" && w.status === "queued"), { what: "B queued" });
  assert.ok(codexCalls()[0].prompt.includes("Task A build parser"));

  const steer = (id, body) => s.req(`/api/workers/${id}/steer`, body);
  assert.equal((await s.req(`/api/workers/${B.id}/steer`, { mode: "append", text: "x" }, { token: null })).status, 401);
  assert.equal((await steer(B.id, { mode: "bogus", text: "x" })).status, 400);
  assert.equal((await steer(B.id, { mode: "append", text: "  " })).status, 400);
  assert.equal((await steer("w_missing", { mode: "append", text: "x" })).status, 404);
  assert.equal((await steer(A.id, { mode: "append", text: "x" })).status, 409, "append is for queued bees");
  assert.equal((await steer(B.id, { mode: "followup", text: "x" })).status, 409, "followup is for buzzing bees");

  // append to the queued bee's brief
  const ap = await (await steer(B.id, { mode: "append", text: "Also add a usage example" })).json();
  assert.deepEqual([ap.ok, ap.mode, ap.notes], [true, "append", 1]);
  assert.deepEqual(s.app.store.getWorker(B.id).steering, ["Also add a usage example"]);

  // follow-up on the buzzing bee: runs after its current step, resuming its session
  const fu = await (await steer(A.id, { mode: "followup", text: "Then update the changelog" })).json();
  assert.deepEqual([fu.ok, fu.mode, fu.queuedFollowups], [true, "followup", 1]);
  runs.get(codexCalls()[0].runId)({ ok: true, text: "A step 1 done", sessionId: "sess-A", steps: [] });
  await waitFor(() => codexCalls().length === 2, { what: "follow-up run" });
  const fuCall = codexCalls()[1];
  assert.equal(fuCall.resume, "sess-A"); assert.match(fuCall.prompt, /Follow-up from the user/); assert.match(fuCall.prompt, /Then update the changelog/);
  assert.equal(s.app.store.getWorker(A.id).status, "working", "same bee keeps buzzing");
  assert.equal(s.app.store.getWorker(B.id).status, "queued", "B still waits for the single slot");

  // interrupt: stops the current process and relaunches with the note
  const it = await (await steer(A.id, { mode: "interrupt", text: "Stop — switch to plan B" })).json();
  assert.deepEqual([it.ok, it.mode, it.stopped], [true, "interrupt", true]);
  await waitFor(() => codexCalls().length === 3, { what: "interrupt relaunch" });
  const irCall = codexCalls()[2];
  assert.equal(irCall.resume, "sess-A"); assert.match(irCall.prompt, /interrupted you/); assert.match(irCall.prompt, /switch to plan B/);
  await waitFor(() => /"phase":"steer_run","workerId":"[^"]+","mode":"interrupt"/.test(s.sse.text), { what: "SSE steer_run interrupt" });
  assert.equal(s.app.store.getWorker(A.id).endedAt, null, "a relaunched bee is live again");
  runs.get(irCall.runId)({ ok: true, text: "A finished with plan B", steps: [] });

  // B launches with the appended steering in its brief
  await waitFor(() => codexCalls().length === 4, { what: "B launch" });
  const bCall = codexCalls()[3];
  // v1.3.9: the worker speed rules sit between the task and the steering notes
  assert.match(bCall.prompt, /Task B write docs\n(?:\n## SPEED & FOCUS RULES[^\n]*\n(?:- [^\n]*\n)+)?\n## Extra instructions from the user \(steering\)\nAlso add a usage example/);
  runs.get(bCall.runId)({ ok: true, text: "B done", steps: [] });
  await waitFor(() => calls.filter((c) => c.provider.id === "fable").length === 2, { what: "Queen review" });
  await waitFor(() => s.app.store.getWorker(B.id).status === "done" && s.app.store.getWorker(A.id).status === "done", { what: "both done" });
  assert.match(s.app.store.getWorker(A.id).output, /plan B/);
  assert.equal((await steer(A.id, { mode: "followup", text: "late" })).status, 409, "finished bees cannot be steered");
});

test("cancelling a queued bee (Bees ×) means it never starts", async (t) => {
  const calls = []; const runs = new Map();
  const plan = 'REPLY_TO_USER:\nTwo.\nDISPATCH_PLAN:\n[{"task":"First","provider":"codex"},{"task":"Second","provider":"codex"}]';
  const s = await makeServer({
    providers: { codex: prov("codex"), fable: queenProv() },
    startRun(opts) {
      const runId = `r${calls.length + 1}`; calls.push({ ...opts, runId });
      if (opts.provider.id === "fable") return { runId, promise: Promise.resolve({ ok: true, text: opts.prompt.includes("## Worker results") ? "REPLY_TO_USER:\nok" : plan, steps: [] }) };
      let resolve; const promise = new Promise((r) => { resolve = r; }); runs.set(runId, resolve); return { runId, promise };
    },
    async stopRun() { return { ok: false }; },
  });
  t.after(() => s.close());
  await s.post("/api/protocol", { protocol: "full_tilt" });
  await s.post("/api/safety", { maxParallelWorkers: 1 });
  const thread = await s.post("/api/threads", { title: "cancel" });
  await s.post(`/api/threads/${thread.id}/message`, { text: "go" });
  const second = await waitFor(() => s.app.store.state.workers.find((w) => w.task === "Second" && w.status === "queued"), { what: "queued" });
  const r = await s.post(`/api/workers/${second.id}/stop`, {});
  assert.equal(r.cancelled, true);
  runs.get(calls.find((c) => c.provider.id === "codex").runId)({ ok: true, text: "first done", steps: [] });
  await waitFor(() => calls.filter((c) => c.provider.id === "fable").length === 2, { what: "review" });
  assert.equal(calls.filter((c) => c.provider.id === "codex").length, 1, "the cancelled bee never launched");
  assert.equal(s.app.store.getWorker(second.id).status, "blocked");
});

test("composer steer / draft helpers + Bees 'Steer / Follow-up' menu item", () => {
  const workers = [
    { id: "w_aaaa1111", role: "worker", providerId: "codex", status: "working", startedAt: 2 },
    { id: "w_bbbb2222", role: "worker", providerId: "qwen", status: "queued", queuedAt: 1 },
    { id: "w_cccc3333", role: "worker", providerId: "codex", status: "done" },
    { id: "queen_1", role: "queen", status: "working" },
  ];
  const short = (p) => ({ codex: "Astra", qwen: "Qwen" })[p] || p;
  assert.deepEqual(steerableBees(workers).map((b) => [b.w.id, b.kind]), [["w_bbbb2222", "queued"], ["w_aaaa1111", "buzzing"]]);
  assert.equal(beeDisplayName(workers[0], short), "Worker bee"); assert.equal(beeDisplayName({ id: "x", name: "Docs bee" }), "Docs bee"); // v1.2.15: readable bee name, never an id fragment
  assert.deepEqual(modelPillLabel({ steer: { kind: "queued", name: "Qwen 2222" } }), ["⏳", "Qwen 2222"]);
  assert.deepEqual(modelPillLabel({ steer: { kind: "buzzing", name: "Astra 1111" } }), ["🐝", "Astra 1111"]);
  assert.deepEqual(modelPillLabel({}), ["👑", "Queen"]);
  assert.deepEqual(modelPillLabel({ model: "Qwen", effortLabel: "Med", draft: true }), ["◈", "Qwen · Med · 📝"]);
  assert.deepEqual(steerRequest({ workerId: "w_b", kind: "queued", mode: "followup" }, "hi"), { path: "/api/workers/w_b/steer", body: { mode: "append", text: "hi" } });
  assert.deepEqual(steerRequest({ workerId: "w_a", kind: "buzzing", mode: "followup" }, "hi").body, { mode: "followup", text: "hi" });
  assert.deepEqual(steerRequest({ workerId: "w_a", kind: "buzzing", mode: "interrupt" }, "hi").body, { mode: "interrupt", text: "hi" });
  assert.deepEqual(STEER_LABELS, { append: "Append to brief", followup: "Queue follow-up", interrupt: "Interrupt & steer" });
  const got = [];
  const ctx = { steerBee: (w) => got.push(w.id) };
  const item = beeMenu(workers[0], ctx).find((x) => x.label === "Steer / Follow-up");
  assert.equal(item.hidden, false); item.action(); assert.deepEqual(got, ["w_aaaa1111"]);
  assert.equal(beeMenu(workers[2], ctx).find((x) => x.label === "Steer / Follow-up").hidden, true, "finished bees are not steerable");
});

// ======================================================================================== 3. Queen polish
function schedFixture({ prio = {}, staggerMs = 0, sleepImpl = null } = {}) {
  const dir = tmp("sched");
  let now = new Date(2026, 2, 4, 10, 0).getTime();
  const threads = []; const messages = []; const sent = [];
  const store = {
    state: { threads, priorities: {} },
    getProtocol: () => "normal",
    getProject: () => null,
    addThread: ({ projectId, title }) => { const th = { id: `thr_${threads.length + 1}`, projectId: projectId || null, title }; threads.push(th); return th; },
    updateThread: (id, patch) => Object.assign(threads.find((x) => x.id === id), patch),
    setPermission: (id, mode) => Object.assign(threads.find((x) => x.id === id), { permissionMode: mode === "inherit" ? null : mode }),
    addMessage: (threadId, m) => messages.push({ threadId, ...m }),
  };
  const orchestrator = { handleMessage: async (id, text) => { sent.push({ id, text, at: Date.now() }); return { ok: true }; } };
  const s = createScheduler({ store, dataDir: dir, orchestrator, clock: () => now, staggerMs, getProviderPrio: async (id) => prio[id] || "normal", ...(sleepImpl ? { sleep: sleepImpl } : {}) });
  return { s, threads, messages, sent, advance: (ms) => { now += ms; } };
}
const every5 = { kind: "interval", everyMinutes: 5 };

test("scheduler: targeted runs respect SAVE unless 'Allow SAVE override' is ticked", async () => {
  const f = schedFixture({ prio: { gemini: "save" } });
  assert.throws(() => f.s.create({ title: "x", prompt: "p", schedule: every5, overrideSave: "yes" }), /overrideSave/);
  const locked = f.s.create({ title: "Neon digest", prompt: "digest", schedule: every5, target: "/n" });
  assert.equal(locked.overrideSave, false, "unchecked by default");
  const r1 = await f.s.run(locked.id);
  assert.equal(r1.lastStatus, "skipped"); assert.equal(r1.history.at(-1).reason, "provider on SAVE");
  assert.equal(f.sent.length, 0); assert.equal(f.messages.length, 0); assert.equal(r1.runCount, 0);
  const over = f.s.create({ title: "Neon forced", prompt: "digest", schedule: every5, target: "/n", overrideSave: true });
  assert.equal((await f.s.run(over.id)).lastStatus, "done"); assert.deepEqual(f.sent.map((x) => x.text), ["/n digest"]);
  const queen = f.s.create({ title: "Queen task", prompt: "plan", schedule: every5 });
  assert.equal((await f.s.run(queen.id)).lastStatus, "done", "no target: SAVE never applies");
  const normal = f.s.create({ title: "Astra", prompt: "code", schedule: every5, target: "/a" });
  assert.equal((await f.s.run(normal.id)).lastStatus, "done");
  assert.equal(f.s.update(locked.id, { overrideSave: true }).overrideSave, true);
  assert.equal((await f.s.run(locked.id)).lastStatus, "done");
});

test("scheduler: a thread with an unresolved pendingApproval is skipped without a duplicate message", async () => {
  const f = schedFixture();
  const task = f.s.create({ title: "Review run", prompt: "plan the wave", schedule: every5, permissionMode: "review" });
  assert.equal((await f.s.run(task.id)).lastStatus, "done");
  assert.equal(f.messages.length, 1);
  f.threads[0].pendingApproval = { id: "ap1", items: [] };
  const r = await f.s.run(task.id);
  assert.equal(r.lastStatus, "skipped"); assert.equal(r.history.at(-1).reason, "pending approval unresolved");
  assert.equal(r.history.at(-1).threadId, f.threads[0].id);
  assert.equal(f.messages.length, 1, "no duplicate user message"); assert.equal(f.sent.length, 1);
  f.threads[0].pendingApproval = null;
  assert.equal((await f.s.run(task.id)).lastStatus, "done"); assert.equal(f.messages.length, 2);
});

test("scheduler: missed tasks fire staggered (oldest first), never all in the same tick", async () => {
  const slept = [];
  const f = schedFixture({ staggerMs: 10_000, sleepImpl: async (ms) => { slept.push(ms); } });
  const a = f.s.create({ title: "A", prompt: "a", schedule: every5 });
  f.advance(60_000);
  const b = f.s.create({ title: "B", prompt: "b", schedule: every5 });
  f.advance(60_000);
  const c = f.s.create({ title: "C", prompt: "c", schedule: every5 });
  f.advance(60 * 60_000); // "HMD was closed" for an hour
  await f.s.tick();
  assert.deepEqual(slept, [10_000, 10_000], "production gap 10 s, each start chained after the previous one");
  assert.deepEqual(f.sent.map((x) => x.text), ["a", "b", "c"]);
  assert.ok([a, b, c].every((t) => f.s.list().find((x) => x.id === t.id).lastStatus === "done"));

  // real timers with an injected fast gap + overlapping ticks never double-fire
  const g = schedFixture({ staggerMs: 40 });
  for (const k of ["x", "y", "z"]) g.s.create({ title: k, prompt: k, schedule: every5 });
  g.advance(10 * 60_000);
  await Promise.all([g.s.tick(), g.s.tick()]);
  assert.equal(g.sent.length, 3, "second tick skips tasks waiting for their stagger turn");
  const gaps = g.sent.slice(1).map((x, i) => x.at - g.sent[i].at);
  assert.ok(gaps.every((d) => d >= 30), `staggered: ${gaps.join(", ")} ms`);
});

test("project_files: a locked (EACCES / EPERM) subfolder is skipped, the @ list still loads", async () => {
  const root = tmp("pf");
  for (const d of ["src", "locked", "deny", "docs"]) { fs.mkdirSync(path.join(root, d)); fs.writeFileSync(path.join(root, d, "a.txt"), ""); }
  fs.writeFileSync(path.join(root, "README.md"), "");
  const realRoot = await fsp.realpath(root);
  const failing = (codes) => ({
    realpath: (p) => fsp.realpath(p),
    readdir: async (p, o) => { const code = codes[path.basename(p)]; if (code) throw Object.assign(new Error(`${code}: denied`), { code }); return fsp.readdir(p, o); },
  });
  const files = await projectFiles({ path: root }, { fs: failing({ locked: "EACCES", deny: "EPERM" }) });
  assert.deepEqual([...files], ["README.md", "docs/a.txt", "src/a.txt"]);
  assert.deepEqual([...files.skipped].sort(), ["deny", "locked"]);
  await assert.rejects(projectFiles({ path: root }, { fs: failing({ [path.basename(realRoot)]: "EACCES" }) }), /EACCES/, "the project root itself still fails loudly");
  await assert.rejects(projectFiles({ path: root }, { fs: failing({ src: "EIO" }) }), /EIO/, "unexpected errors are not swallowed");
  assert.deepEqual([...(await projectFiles({ path: root }))], ["README.md", "deny/a.txt", "docs/a.txt", "locked/a.txt", "src/a.txt"]);
});

// ======================================================================================== static wiring
test("UI wiring: Context pill + popover, Draft / Steer composer items, SAVE override checkbox", () => {
  const html = read("web", "index.html"); const app = read("web", "app.js"); const menu = read("web", "composer_menu.js"); const css = read("web", "styles.css");
  assert.match(html, /<button type="button" class="composer-pill ctx-pill" id="btnContext"[^>]*data-tip="Context window usage &amp; auto-compact"/);
  assert.match(html, /id="contextPop" class="context-pop" role="dialog" aria-label="Context"/);
  assert.match(html, /id="handoffBar"/);
  for (const s of ["createContextWidget(", "steerBee:", "composerMenu.selectSteer(w.id)", "draftToNotes: true", "handoffNotes: true", "👑 Hand off notes.md to Queen", "Review notes.md and propose the next wave for planned.md", 'on("notes"', 'on("state"', 'on("context"']) assert.ok(app.includes(s), s);
  for (const s of ["🐝 Steer a Bee", "📝 Draft to notes.md", "Queue follow-up", "Interrupt & steer", "selectSteer"]) assert.ok(menu.includes(s), s);
  for (const s of [".ctx-pill[data-level=\"warn\"]", ".ctx-pill[data-level=\"danger\"]", ".context-pop", ".handoff-pill", ".steer-chip"]) assert.ok(css.includes(s), s);
  assert.match(read("web", "scheduled_panel.js"), /name="overrideSave"[^>]*> Allow SAVE override/);
  assert.match(read("web", "menu_items.js"), /label: "Steer \/ Follow-up"/);
  for (const ep of ["/context$/", "/compact$/", '"/api/context/settings"', "/steer$/", '"/api/notes"']) assert.ok(read("server", "index.mjs").includes(ep), ep);
});

test("this suite is part of npm test; zero npm dependencies", () => {
  const pkg = JSON.parse(read("package.json"));
  assert.match(pkg.scripts.test, /tests\/v122_context_relay\.test\.mjs/);
  assert.equal(pkg.dependencies, undefined); assert.equal(pkg.devDependencies, undefined);
  for (const f of ["server/context_meter.mjs", "server/notes_relay.mjs", "web/context_widget.js"]) {
    const src = read(...f.split("/"));
    for (const m of src.matchAll(/^import .* from "([^"]+)";$/gm)) assert.ok(/^(node:|\.\.?\/)/.test(m[1]), `${f}: ${m[1]}`);
  }
});
