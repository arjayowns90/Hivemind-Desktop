// v1.2.5 Wave 2: project click fix, true CLI session continuity (--resume / exec resume + fallback), per-thread
// message queue while Queen Bee is busy, chat power-user pack (paste / drop images, Edit & Resend, full-text Ctrl+K
// search, real token / cost per turn) and the three bonus fixes (GitHub Releases update check, Review Council
// scorecards, Claude bee MCP config). No personal names / paths anywhere.
import { test, after, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { startServer } from "../server/index.mjs";
import { StateStore, searchMessages, normalizeUsage, normalizeReview, SESSION_ID_RE, CLI_SESSION_RUNNERS } from "../server/state_store.mjs";
import { buildClaudeArgs, buildCodexArgs, createStreamParser, usageFromEvent, usageContextTokens, configureMcp, mcpLaunchOptions, emptyMcpConfigPath, EMPTY_MCP_CONFIG } from "../server/runners.mjs";
import { parseQueenOutput, buildQueenContext, looksLikeResumeFailure, MESSAGE_QUEUE_MAX, REVIEW_SCORES_FORMAT } from "../server/orchestrator.mjs";
import { claudeMcpPlan, writeClaudeMcpConfig, CLAUDE_BEES_MCP_FILE } from "../server/extensions.mjs";
import { computeThreadContext, realUsage, queenHistoryLine, estimateTokens, MESSAGE_OVERHEAD_TOKENS } from "../server/context_meter.mjs";
import { createUpdateChecker, compareVersions, parseRepo, normalizeUpdateSettings, safeReleaseUrl, UPDATE_CACHE_MS } from "../server/updater.mjs";
import { usagePillHtml, fmtTokensShort, fmtCostUsd, queueChipsHtml, snippetHtml, filesFromTransfer } from "../web/render_utils.js";
import { messageResultItems, KIND_LABEL, MESSAGE_SEARCH_MIN } from "../web/quick_search.js";
import { messageMenu, projectMenu } from "../web/menu_items.js";
import { realUsageHtml, contextPopoverHtml } from "../web/context_widget.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v125w2-"));
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ } });
let n = 0;
const tmp = (name) => { const d = path.join(tmpRoot, `${name}-${++n}`); fs.mkdirSync(d, { recursive: true }); return d; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, { timeout = 8000, step = 10, what = "condition" } = {}) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeout) throw new Error(`timed out waiting for ${what}`);
    await sleep(step);
  }
}
const TOKEN = "v125-wave2-test-token";
const labels = (items) => items.filter((i) => i !== "-" && !i.hidden).map((i) => i.label);

/** Test server with fake discovery / telemetry / hardware and a scriptable runner. */
async function makeServer({ startRun, stopRun = async () => ({ ok: false }), providers, extra = {} }) {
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
    ...extra,
  });
  const req = (url, body, { token = TOKEN, method } = {}) => fetch(app.url + url, {
    method: method || (body === undefined ? "GET" : "POST"),
    headers: { ...(token ? { "x-hivemind-token": token } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const post = async (url, body) => { const r = await req(url, body); const d = await r.json(); assert.ok(r.ok, `${url} -> ${r.status} ${JSON.stringify(d)}`); return d; };
  const get = async (url) => { const r = await req(url); const d = await r.json(); assert.ok(r.ok, `${url} -> ${r.status} ${JSON.stringify(d)}`); return d; };
  return { app, root, req, post, get, close: () => app.close() };
}
const prov = (id, extra = {}) => ({ id, available: true, tier: "flagship", defaultPrio: "normal", capabilities: ["code", "read_heavy", "summarize"], ...extra });
const queenProv = (runner = "claude") => prov("fable", { queenOnly: true, capabilities: ["queen", "review"], runner, model: "claude-fable-5-2" });
const reply = (t) => `REPLY_TO_USER:\n${t}\nDISPATCH_PLAN:\n[]`;
const msgs = (s, id) => s.app.store.getMessages(id);

/** Pull a top-level function's source out of app.js (from its declaration to the first line that is exactly "}"). */
function fnSource(src, decl) {
  const i = src.indexOf(decl); assert.ok(i >= 0, decl);
  const end = src.indexOf("\n}\n", i); assert.ok(end > i, `${decl} end`);
  return src.slice(i, end + 2);
}

// ================================================================================== 1. project click
describe("1. project click: select + switch chat, never dock / close / hide a pane", () => {
  const app = read("web", "app.js");

  test("left-click on ANY project (active included) only calls selectProject; the pane toggle is gone", () => {
    // v1.2.18: project rows live in the merged #threadList; an inactive project is selected (selectProject), the active one folds
    assert.ok(app.includes('const pg = e.target.closest("li.proj-group[data-proj-id]");'));
    assert.ok(app.includes("if (pid === S.st?.activeProjectId) { toggleProjFold(pid); renderSidebar(); }"));
    assert.ok(app.includes("else { toggleProjFold(pid, true); selectProject(pid); }"));
    assert.ok(!app.includes("toggleProjectPanes"), "no project pane toggle left in app.js");
    assert.ok(!app.includes("PROJECT_PANES"), "no auto-dock pane group");
    assert.ok(!/toggleGroup\(/.test(app), "app.js never calls dock.toggleGroup");
    const p = { id: "p1", name: "A", path: "x" };
    for (const active of [true, false]) assert.ok(!labels(projectMenu(p, { isActiveProject: () => active })).includes("Toggle project panes"));
  });

  test("clicking the ACTIVE project switches the chat back to its newest thread and touches no pane", async () => {
    const src = fnSource(app, "function latestThreadOf(") + fnSource(app, "async function selectProject(");
    assert.doesNotMatch(src, /dock\.|toggleGroup|collapse|closePane|\.hidden\s*=\s*true/, "selectProject never docks / closes / hides");
    const calls = { api: [], open: [], dock: [] };
    const dock = new Proxy({}, { get: (_, k) => (...a) => calls.dock.push([k, ...a]) });
    const S = { threadId: "imported-1", newChatReady: false, editing: { index: 1 }, st: { activeProjectId: "p1", threads: [
      { id: "t-old", projectId: "p1", updatedAt: 5 }, { id: "t-new", projectId: "p1", updatedAt: 9 }, { id: "t-arch", projectId: "p1", updatedAt: 99, archived: true },
      { id: "imported-1", projectId: null, importedFrom: "claude", updatedAt: 50 }, { id: "t-p2", projectId: "p2", updatedAt: 70 }] } };
    const noop = () => {};
    const make = new Function("S", "api", "openThread", "renderSidebar", "renderChat", "renderQueue", "contextWidget", "loadGit", "loadPlanned", "toast", "dock", "switchDraft", "localStorage", "loadNotes",
      `${src}\nreturn { selectProject, latestThreadOf };`);
    const fns = make(S, async (...a) => { calls.api.push(a); return {}; }, (id) => { calls.open.push(id); S.threadId = id; }, noop, noop, noop, { refreshSoon: noop }, noop, noop, (m) => { throw new Error(m); }, dock, noop, { setItem: noop, removeItem: noop, getItem: () => null }, noop); // v1.2.34: the new-chat state is remembered
    assert.equal(fns.latestThreadOf("p1").id, "t-new", "newest non-archived thread of the project");
    await fns.selectProject("p1"); // already active
    assert.deepEqual(calls.api, [], "no project switch request for the active project");
    assert.deepEqual(calls.open, ["t-new"], "chat switched back from the imported thread to the project's thread");
    assert.equal(S.editing, null);
    await fns.selectProject("p3"); // a project without threads
    assert.deepEqual(calls.api, [["/api/projects/active", { projectId: "p3" }]]);
    assert.equal(S.threadId, null); assert.equal(S.newChatReady, true, "ready for a new chat in that project");
    assert.deepEqual(calls.dock, [], "no dock call of any kind");
  });

  test("renderSidebar keeps an empty-project chat empty instead of borrowing another thread", () => {
    // v1.2.27: same condition + same fallback pick; the fallback now goes through switchDraft and reloads its queue.
    assert.ok(app.includes("if (S.threadId ? !(st.threads || []).some((t) => t.id === S.threadId) : !S.newChatReady) {\n    const nextId = (latestThreadOf(st.activeProjectId) || [...live].sort(byPinThenRecent)[0])?.id || null;\n    switchDraft(nextId); S.threadId = nextId; if (nextId) loadQueue(nextId);"));
    assert.match(app, /S\.threadId = t\.id; S\.newChatReady = false;/, "creating the first chat leaves the empty state");
  });
});

// ================================================================================== 2. CLI session continuity
describe("2. true CLI session continuity", () => {
  test("store: cliSessions per runner, imported Claude / Codex resume ids, unsafe ids rejected", () => {
    const st = new StateStore({ dataDir: tmp("store"), swarmStatePath: path.join(tmp("sw"), "b.json") });
    const t = st.addThread({ title: "x" });
    assert.deepEqual([...CLI_SESSION_RUNNERS], ["claude", "codex", "agy"]); // v2.4.1: agy Fast Coordinator sessions resume too
    assert.equal(st.cliSessionFor(t.id, "claude"), null);
    st.setCliSession(t.id, "claude", "11111111-aaaa-4bbb-8ccc-000000000001");
    assert.equal(st.cliSessionFor(t.id, "claude"), "11111111-aaaa-4bbb-8ccc-000000000001");
    assert.equal(st.cliSessionFor(t.id, "codex"), null);
    st.setCliSession(t.id, "claude", "--dangerous flag"); // never a command-line flag
    assert.equal(st.getThread(t.id).cliSessions.claude, undefined);
    assert.equal(SESSION_ID_RE.test("-x"), false); assert.equal(SESSION_ID_RE.test("abc def"), false);
    assert.equal(st.setCliSession(t.id, "qwen", "abcd"), null, "only claude / codex / agy (v2.4.1)");
    assert.equal(st.setCliSession(t.id, "agy", "agy-conv-0001")?.agy, "agy-conv-0001", "v2.4.1: agy Fast Coordinator sessions resume");
    const imp = st.importThread({ title: "imp", importedFrom: "codex", importedKey: "codex:k1", resumeSessionId: "22222222-bbbb-4ccc-8ddd-000000000002", messages: [{ role: "user", text: "hi" }] }).thread;
    assert.equal(st.cliSessionFor(imp.id, "codex"), "22222222-bbbb-4ccc-8ddd-000000000002", "imported Codex chat resumes its own session");
    assert.equal(st.cliSessionFor(imp.id, "claude"), null, "never a Codex id for Claude");
    st.setCliSession(imp.id, "codex", "33333333-cccc-4ddd-8eee-000000000003");
    assert.equal(st.cliSessionFor(imp.id, "codex"), "33333333-cccc-4ddd-8eee-000000000003", "a newer stored id wins");
  });

  test("arg builders: claude --resume <id>, codex exec resume <id> keeps the sandbox", () => {
    assert.deepEqual(buildClaudeArgs({ model: "m", readOnly: true, resume: "sess-1", mcpConfig: null, disallowMcp: [] }).slice(-2), ["--resume", "sess-1"]);
    const cx = buildCodexArgs({ model: "gpt", readOnly: true, resume: "th-1" });
    assert.deepEqual(cx.slice(0, 3), ["exec", "resume", "th-1"]);
    assert.ok(cx.includes('sandbox_mode="read-only"'), "a resumed read-only Queen stays read-only");
    assert.equal(cx.at(-1), "-", "prompt still on stdin");
    assert.ok(buildCodexArgs({ model: "gpt", readOnly: false, resume: "th-1" }).includes('sandbox_mode="workspace-write"'));
  });

  test("resume failure detection + Queen context without pasted history when resuming", () => {
    assert.equal(looksLikeResumeFailure({ ok: false, text: "", stderr: "" }), true);
    assert.equal(looksLikeResumeFailure({ ok: false, text: "partial", stderr: "No conversation found with session ID: x" }), true);
    assert.equal(looksLikeResumeFailure({ ok: false, text: "real answer", stderr: "rate limited" }), false);
    assert.equal(looksLikeResumeFailure({ ok: false, stopped: true, text: "" }), false, "a stopped run is not a resume failure");
    assert.equal(looksLikeResumeFailure({ ok: true, text: "" }), false);
    const base = { protocol: "normal", routerState: { order: [], providers: {} }, messages: [{ role: "user", text: "earlier question" }] };
    assert.match(buildQueenContext(base), /## Recent thread history\n\[user\] earlier question/);
    const r = buildQueenContext({ ...base, resuming: true });
    assert.doesNotMatch(r, /Recent thread history/); assert.match(r, /## Session\n.*native CLI session/);
    assert.doesNotMatch(buildQueenContext({ ...base, maxHistory: 0 }), /Recent thread history/, "maxHistory 0 means none (not all)");
  });

  test("HTTP: turn 1 fresh + session stored, turn 2 resumes it without history, a dead session falls back once", async (t) => {
    const calls = []; let mode = "ok";
    const s = await makeServer({
      providers: { fable: queenProv("claude") },
      startRun(opts) {
        calls.push(opts);
        const k = calls.length;
        if (opts.resume && mode === "dead") return { runId: `r${k}`, promise: Promise.resolve({ ok: false, code: 1, text: "", steps: [], stderr: `No conversation found with session ID: ${opts.resume}` }) };
        return { runId: `r${k}`, promise: Promise.resolve({ ok: true, text: reply(`answer ${k}`), steps: [], sessionId: k === 1 ? "sess-one" : (mode === "dead" ? "sess-fresh" : opts.resume || `sess-${k}`) }) };
      },
    });
    t.after(() => s.close());
    const th = await s.post("/api/threads", { title: "cont" });
    await s.post(`/api/threads/${th.id}/message`, { text: "first question" });
    await waitFor(() => msgs(s, th.id).some((m) => m.text === "answer 1"), { what: "turn 1" });
    assert.equal(calls[0].resume, undefined, "turn 1 starts a fresh session");
    assert.match(calls[0].prompt, /## Recent thread history/);
    assert.deepEqual(s.app.store.getThread(th.id).cliSessions, { claude: "sess-one" });
    assert.deepEqual(msgs(s, th.id).at(-1).meta.cliSession, { runner: "claude", resumed: false, sessionId: "sess-one" });
    await waitFor(() => !s.app.orchestrator.isThreadBusy(th.id), { what: "idle" });

    await s.post(`/api/threads/${th.id}/message`, { text: "second question" });
    await waitFor(() => msgs(s, th.id).some((m) => m.text === "answer 2"), { what: "turn 2" });
    assert.equal(calls[1].resume, "sess-one", "turn 2 passes --resume <session id>");
    assert.doesNotMatch(calls[1].prompt, /Recent thread history/, "no 20-message paste when resuming");
    assert.match(calls[1].prompt, /second question/);
    await waitFor(() => !s.app.orchestrator.isThreadBusy(th.id), { what: "idle" });

    mode = "dead";
    await s.post(`/api/threads/${th.id}/message`, { text: "third question" });
    await waitFor(() => msgs(s, th.id).some((m) => m.text === "answer 4"), { what: "fallback turn" });
    assert.equal(calls[2].resume, "sess-one"); assert.equal(calls[3].resume, undefined, "retried once as a fresh session");
    assert.match(calls[3].prompt, /## Recent thread history/, "the fresh retry gets the compact handoff");
    assert.equal(s.app.store.getThread(th.id).cliSessions.claude, "sess-fresh", "stored id replaced cleanly");
    assert.equal(msgs(s, th.id).at(-1).meta.cliSession.fallback, true);
    assert.equal(calls.length, 4, "exactly one retry");
  });

  // v1.2.30: replying to an imported chat forks it into a new native Hivemind thread (the import stays a read-only live
  // mirror, so its CLI session is never resumed or written to). The fork keeps the recorded folder (importedCwd).
  test("HTTP: a reply to an imported Claude chat runs on a native fork in its recorded folder (importedCwd); the import is untouched", async (t) => {
    const calls = [];
    const s = await makeServer({
      providers: { fable: queenProv("claude") },
      startRun(opts) { calls.push(opts); return { runId: `r${calls.length}`, promise: Promise.resolve({ ok: true, text: reply("continued"), steps: [], sessionId: opts.resume }) }; },
    });
    t.after(() => s.close());
    const proj = s.app.store.addProject({ name: "Other", path: tmp("other-proj") });
    s.app.store.setActiveProject(proj.id);
    const cwd = tmp("recorded-cwd");
    const { thread } = s.app.store.importThread({ title: "imported", importedFrom: "claude", importedKey: "claude:abc", resumeSessionId: "44444444-dddd-4eee-8fff-000000000004", importedCwd: cwd, messages: [{ role: "user", text: "old" }, { role: "assistant", text: "old answer" }] });
    const before = JSON.stringify(msgs(s, thread.id));
    const r = await s.post(`/api/threads/${thread.id}/message`, { text: "keep going" });
    assert.equal(r.forkedFromImported, thread.id); assert.ok(r.threadId && r.threadId !== thread.id);
    await waitFor(() => msgs(s, r.threadId).some((m) => m.text === "continued"), { what: "continued" });
    assert.equal(calls[0].resume, undefined, "the imported CLI session is never resumed (no writes into the mirrored session)");
    assert.equal(calls[0].cwd, cwd, "importedCwd wins over the active project for an unassigned imported chat's fork");
    assert.equal(JSON.stringify(msgs(s, thread.id)), before, "the imported thread got nothing");
    assert.equal(s.app.store.getThread(r.threadId).importedFrom, undefined); assert.equal(s.app.store.getThread(r.threadId).projectId, null);
    const gone = s.app.store.importThread({ title: "gone", importedFrom: "claude", importedKey: "claude:gone", importedCwd: path.join(tmpRoot, "does-not-exist"), messages: [{ role: "user", text: "x" }] }).thread;
    assert.equal(s.app.orchestrator.projectFor(gone), null, "a vanished importedCwd with no project stays isolated (never inherits another active project)");
  });
});

// ================================================================================== 3. message queue
describe("3. queue messages while Queen Bee is busy", () => {
  test("HTTP: second message queues (FIFO), auto-dispatches after the turn; cancel; Send now steers", async (t) => {
    const calls = []; const pending = new Map(); const stops = [];
    const s = await makeServer({
      providers: { fable: queenProv("claude") },
      startRun(opts) {
        calls.push(opts);
        const runId = `r${calls.length}`;
        let resolve; const promise = new Promise((r) => { resolve = r; });
        pending.set(runId, resolve);
        return { runId, promise };
      },
      async stopRun(runId) { stops.push(runId); pending.get(runId)?.({ ok: false, stopped: true, text: "", steps: [] }); return { ok: true }; },
    });
    t.after(() => s.close());
    const th = await s.post("/api/threads", { title: "busy" });
    const first = await s.post(`/api/threads/${th.id}/message`, { text: "one" });
    assert.equal(first.queued, undefined); assert.ok(first.messageId);
    await waitFor(() => calls.length === 1, { what: "queen 1 running" });
    assert.equal(s.app.orchestrator.isThreadBusy(th.id), true);

    const q2 = await s.post(`/api/threads/${th.id}/message`, { text: "two" });
    const q3 = await s.post(`/api/threads/${th.id}/message`, { text: "three" });
    assert.deepEqual([q2.queued, q2.position, q3.position], [true, 1, 2]);
    assert.equal(calls.length, 1, "no second parallel Queen run on the same thread");
    assert.deepEqual(msgs(s, th.id).filter((m) => m.role === "user").map((m) => m.text), ["one"], "queued messages are not in the thread yet");
    const q = await s.get(`/api/threads/${th.id}/queue`);
    assert.equal(q.busy, true); assert.deepEqual(q.items.map((x) => [x.text, x.position]), [["two", 1], ["three", 2]]);
    assert.equal((await s.req(`/api/threads/${th.id}/queue`, undefined, { token: null })).status, 401, "token-protected");

    // cancel "three"
    const c = await s.post(`/api/threads/${th.id}/queue/${q3.queueId}/cancel`, {});
    assert.deepEqual(c.items.map((x) => x.text), ["two"]);
    assert.equal((await s.req(`/api/threads/${th.id}/queue/${q3.queueId}/cancel`, {})).status, 404);

    // turn 1 finishes -> "two" is dispatched automatically
    pending.get("r1")({ ok: true, text: reply("done one"), steps: [] });
    await waitFor(() => calls.length === 2, { what: "queued message dispatched" });
    assert.match(calls[1].prompt, /two/);
    assert.deepEqual(msgs(s, th.id).filter((m) => m.role === "user").map((m) => [m.text, Boolean(m.meta?.queued)]), [["one", false], ["two", true]]);
    assert.deepEqual((await s.get(`/api/threads/${th.id}/queue`)).items, []);

    // Send now / steer: stops the running Queen process and dispatches the queued message next
    const q4 = await s.post(`/api/threads/${th.id}/message`, { text: "urgent change of plan" });
    assert.equal(q4.queued, true);
    const sn = await s.post(`/api/threads/${th.id}/queue/${q4.queueId}/send-now`, {});
    assert.equal(sn.stopped, 1); assert.deepEqual(stops, ["r2"]);
    await waitFor(() => calls.length === 3, { what: "steered message dispatched" });
    assert.match(calls[2].prompt, /urgent change of plan/);
    assert.ok(msgs(s, th.id).some((m) => m.role === "system" && /Queen Bee stopped/.test(m.text)));
    pending.get("r3")({ ok: true, text: reply("ok"), steps: [] });
    await waitFor(() => !s.app.orchestrator.isThreadBusy(th.id), { what: "idle" });
    assert.ok(MESSAGE_QUEUE_MAX >= 10);
  });

  test("UI: queue chips (Send now + Cancel ×) right above the composer, SSE driven", () => {
    const html = queueChipsHtml([{ id: "q_1", text: "Fix <b>it</b>", position: 1, attachments: 2 }]);
    assert.match(html, /class="qchip" data-qid="q_1"/); assert.match(html, /data-qsend="q_1"/); assert.match(html, /data-qcancel="q_1"/);
    assert.match(html, /Fix &lt;b&gt;it&lt;\/b&gt;/); assert.match(html, /\+2/);
    assert.equal(queueChipsHtml([]), "");
    const idx = read("web", "index.html");
    assert.ok(idx.indexOf('id="queueRow"') > idx.indexOf('id="attachRow"') && idx.indexOf('id="queueRow"') < idx.indexOf('id="composerBox"'));
    const app = read("web", "app.js");
    for (const s of ['on("queue",', 'on("queen_busy",', "/queue/${encodeURIComponent(qid)}/send-now", "/queue/${encodeURIComponent(qid)}/cancel", "sent?.queued"]) assert.ok(app.includes(s), s);
    assert.match(read("web", "styles.css"), /\.qchip \{[^}]*overflow: hidden/);
  });
});

// ================================================================================== 4. chat power-user pack
describe("4. chat power-user pack", () => {
  test("paste & drag-and-drop images share the + picker attachment pipeline", () => {
    const img = { name: "image.png", type: "image/png" }; const txt = { name: "notes.txt", type: "text/plain" };
    const dt = { items: [{ kind: "string" }, { kind: "file", getAsFile: () => txt }, { kind: "file", getAsFile: () => img }] };
    assert.deepEqual(filesFromTransfer(dt).map((f) => f.name), ["image.png", "notes.txt"], "images first, strings ignored");
    assert.deepEqual(filesFromTransfer({ files: [txt] }).map((f) => f.name), ["notes.txt"]);
    assert.equal(filesFromTransfer({ files: Array(9).fill(0).map((_, i) => ({ name: `f${i}`, type: "" })) }).length, 6);
    assert.deepEqual(filesFromTransfer(null), []);
    const app = read("web", "app.js");
    assert.match(app, /composer\.addEventListener\("paste", \(e\) => \{\n\s+const imgs = filesFromTransfer\(e\.clipboardData\)/);
    assert.match(app, /zone\.addEventListener\("drop", \(e\) => \{/); assert.match(app, /zone\.classList\.add\("drop-on"\)/);
    assert.match(app, /\$\("#fileInput"\)\.onchange = async \(e\) => \{\n\s+await attachFiles\(e\.target\.files\);/);
    assert.match(read("web", "styles.css"), /#view-chat\.drop-on \{[^}]*dashed/);
  });

  test("Edit & Resend: menu item for user messages only; store truncates + clears stale CLI sessions", () => {
    const ctx = { isBusy: () => false, editResend: (i) => (ctx.hit = i) };
    assert.ok(!labels(messageMenu({ text: "a", index: 1, role: "queen" }, ctx)).includes("Edit & Resend"));
    const items = messageMenu({ text: "a", index: 3, role: "user" }, ctx);
    const ed = items.find((i) => i.label === "Edit & Resend"); ed.action(); assert.equal(ctx.hit, 3);
    assert.equal(messageMenu({ text: "a", index: 3, role: "user" }, { isBusy: () => true }).find((i) => i.label === "Edit & Resend").disabled, true);
    assert.deepEqual(labels(messageMenu({ text: "hi", index: 2 }, ctx)), ["Copy message", "Quote into composer", "Fork thread from here"], "older callers unchanged");

    const st = new StateStore({ dataDir: tmp("edit"), swarmStatePath: path.join(tmp("sw"), "b.json") });
    const t = st.addThread({ title: "e" });
    st.addMessage(t.id, { role: "user", text: "first" }); st.addMessage(t.id, { role: "queen", text: "a1" });
    st.addMessage(t.id, { role: "user", text: "second", meta: { attachments: [{ name: "x.png", url: "/api/attachments/x.png" }] } }); st.addMessage(t.id, { role: "queen", text: "a2" });
    st.setCliSession(t.id, "claude", "sess-zz");
    assert.throws(() => st.editResend(t.id, 1, "x"), /only a user message/);
    assert.throws(() => st.editResend(t.id, 9, "x"), /index must be/);
    assert.throws(() => st.editResend(t.id, 2, "  "), /text required/);
    const r = st.editResend(t.id, 2, "second, better");
    assert.equal(r.removed, 1);
    assert.deepEqual(st.getMessages(t.id).map((m) => m.text), ["first", "a1", "second, better"]);
    assert.equal(st.getMessages(t.id)[2].meta.edited, true); assert.equal(st.getMessages(t.id)[2].meta.attachments.length, 1, "attachments kept");
    assert.deepEqual(st.getThread(t.id).cliSessions, {}, "stale CLI sessions cleared");
  });

  test("HTTP: POST /api/threads/:id/edit-resend reruns Queen with the edit (fresh session); 409 while busy", async (t) => {
    const calls = []; let hold = null;
    const s = await makeServer({
      providers: { fable: queenProv("claude") },
      startRun(opts) {
        calls.push(opts);
        if (hold) { const h = hold; hold = null; return { runId: `r${calls.length}`, promise: h }; }
        return { runId: `r${calls.length}`, promise: Promise.resolve({ ok: true, text: reply(`re ${calls.length}`), steps: [], sessionId: "sess-new" }) };
      },
    });
    t.after(() => s.close());
    const th = await s.post("/api/threads", { title: "edit" });
    const st = s.app.store;
    st.addMessage(th.id, { role: "user", text: "draft question" }); st.addMessage(th.id, { role: "queen", text: "old answer" });
    st.setCliSession(th.id, "claude", "sess-old");
    assert.equal((await s.req(`/api/threads/${th.id}/edit-resend`, { index: 1, text: "x" })).status, 400);
    assert.equal((await s.req(`/api/threads/${th.id}/edit-resend`, { index: 0, text: "x" }, { token: null })).status, 401);
    const r = await s.post(`/api/threads/${th.id}/edit-resend`, { index: 0, text: "final question" });
    assert.deepEqual([r.accepted, r.removed], [true, 1]);
    await waitFor(() => msgs(s, th.id).some((m) => m.text === "re 1"), { what: "rerun" });
    assert.equal(calls[0].resume, undefined, "cleared sessions -> clean fresh run");
    assert.match(calls[0].prompt, /final question/); assert.doesNotMatch(calls[0].prompt, /old answer/);
    assert.deepEqual(msgs(s, th.id).map((m) => m.text), ["final question", "re 1"]);
    await waitFor(() => !s.app.orchestrator.isThreadBusy(th.id), { what: "idle" });
    let release; hold = new Promise((res) => { release = res; });
    await s.post(`/api/threads/${th.id}/message`, { text: "another" });
    await waitFor(() => s.app.orchestrator.isThreadBusy(th.id) && calls.length === 2, { what: "busy" });
    assert.equal((await s.req(`/api/threads/${th.id}/edit-resend`, { index: 0, text: "y" })).status, 409);
    release({ ok: true, text: reply("x"), steps: [] });
    const app = read("web", "app.js");
    for (const s2 of ["data-edit-msg=", "data-edit-form=", "Save &amp; Resend", "/edit-resend`", "editResend: (index) => startEdit(index)", "role: m.role,"]) assert.ok(app.includes(s2), s2);
    assert.match(app, /messageMenu\(\{[^}]*role: m\.role[^}]*\}, menuCtx\)/);
  });

  test("full-text search: in-memory scan, snippets with match offsets, token-protected GET /api/search, Ctrl+K items", async (t) => {
    const state = { threads: [{ id: "a", title: "Parser work", updatedAt: 1 }, { id: "b", title: "Docs", updatedAt: 2 }], messages: {
      a: [{ id: "m1", role: "user", text: "Please fix the CSV parser bug in the tokenizer" }, { id: "m2", role: "queen", text: "Fixed the tokenizer." }],
      b: [{ id: "m3", role: "user", text: "Write docs about the TOKENIZER and the csv format" }] } };
    const res = searchMessages(state, "tokenizer csv");
    assert.deepEqual(res.map((r) => [r.threadId, r.messageId]), [["b", "m3"], ["a", "m1"]], "newest thread first; every word must match");
    const hit = res[0];
    assert.equal(hit.snippet.slice(hit.matchStart, hit.matchStart + hit.matchLength).toLowerCase(), "tokenizer");
    assert.equal(hit.threadTitle, "Docs"); assert.equal(hit.messageIndex, 0);
    assert.deepEqual(searchMessages(state, "x"), [], "one character is too short");
    const long = searchMessages({ threads: [{ id: "c", title: "L" }], messages: { c: [{ id: "m", role: "user", text: `${"a ".repeat(200)}needle${" b".repeat(200)}` }] } }, "needle")[0];
    assert.ok(long.snippet.startsWith("…") && long.snippet.endsWith("…") && long.snippet.length < 200);

    assert.equal(snippetHtml("a <b> c", 2, 3), "a <mark>&lt;b&gt;</mark> c");
    const items = messageResultItems(res, (r) => (items.opened = r.messageId));
    assert.equal(items[0].kind, "message"); assert.equal(KIND_LABEL.message, "Message"); assert.match(items[0].subHtml, /<mark>TOKENIZER<\/mark>/);
    items[0].run(); assert.equal(items.opened, "m3"); assert.equal(MESSAGE_SEARCH_MIN, 2);

    const s = await makeServer({ providers: { fable: queenProv() }, startRun: () => ({ runId: "r", promise: Promise.resolve({ ok: true, text: reply("k") }) }) });
    t.after(() => s.close());
    const th = await s.post("/api/threads", { title: "Searchable" });
    s.app.store.addMessage(th.id, { role: "user", text: "The quick brown fox jumps" });
    assert.equal((await s.req("/api/search?q=brown", undefined, { token: null })).status, 401);
    const r = await s.get("/api/search?q=BROWN%20fox");
    assert.equal(r.results.length, 1); assert.equal(r.results[0].threadTitle, "Searchable");
    const app = read("web", "app.js");
    assert.ok(app.includes("messageResultItems((await api(`/api/search?q=${encodeURIComponent(q)}&limit=30`)).results, (r) => jumpToMessage(r))"));
    assert.match(app, /async function jumpToMessage\(r\) \{\n\s+await goToThread\(r\.threadId\);/);
    assert.match(app, /scrollIntoView\(\{ block: "center" \}\)/);
  });

  test("real token / cost usage: parsed from Claude Code + Codex streams, saved on msg.usage, shown as a pill + in the meter", async (t) => {
    const claudeRes = { type: "result", result: "hi", total_cost_usd: 0.012, usage: { input_tokens: 400, cache_read_input_tokens: 800, cache_creation_input_tokens: 200, output_tokens: 620 } };
    assert.deepEqual(usageFromEvent(claudeRes), { inputTokens: 400, outputTokens: 620, cacheReadTokens: 800, cacheWriteTokens: 200, costUsd: 0.012 });
    assert.deepEqual(usageFromEvent({ type: "turn.completed", usage: { input_tokens: 1500, cached_input_tokens: 1000, output_tokens: 90 } }), { inputTokens: 500, outputTokens: 90, cacheReadTokens: 1000, cacheWriteTokens: 0, costUsd: null });
    assert.equal(usageFromEvent({ type: "assistant" }), null);
    assert.equal(usageContextTokens(usageFromEvent(claudeRes)), 1400);
    const p = createStreamParser("claude");
    p.push(JSON.stringify({ type: "system", session_id: "s-1" })); p.push(JSON.stringify(claudeRes));
    const fin = p.finish();
    assert.equal(fin.sessionId, "s-1"); assert.equal(fin.usage.outputTokens, 620); assert.ok(!fin.steps.some((x) => x.type === "usage"), "usage is not a visible step");
    const cx = createStreamParser("codex");
    cx.push(JSON.stringify({ type: "thread.started", thread_id: "th-9" })); cx.push(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }));
    assert.deepEqual([cx.finish().sessionId, cx.finish().usage.inputTokens], ["th-9", 10]);

    assert.equal(usagePillHtml({ inputTokens: 400, cacheReadTokens: 800, cacheWriteTokens: 200, outputTokens: 620, costUsd: 0.012 }).replace(/<[^>]+>/g, ""), "1.4k in · 620 out · $0.012");
    assert.equal(usagePillHtml(null), ""); assert.equal(usagePillHtml({}), "");
    assert.deepEqual([fmtTokensShort(950), fmtTokensShort(1000), fmtTokensShort(12_345), fmtTokensShort(1_250_000)], ["950", "1k", "12k", "1.3M"]);
    assert.deepEqual([fmtCostUsd(0.0004), fmtCostUsd(1.5), fmtCostUsd(null)], ["<$0.001", "$1.50", null]);
    assert.equal(normalizeUsage({ inputTokens: -5, outputTokens: "x" }), null);

    const list = [{ role: "user", text: "q" }, { role: "assistant", text: "a", usage: { inputTokens: 100_000, cacheReadTokens: 50_000, outputTokens: 2000, costUsd: 0.5 } }, { role: "user", text: "x".repeat(400) }];
    const ru = realUsage(list);
    // the window = the last real turn + every later message as the Queen really sends it (queenHistoryLine() adds the
    // "[user] " role prefix since v2.1.7): ceil((7 + 400) / 4) + overhead = 102 + 4 = 106
    const tail = estimateTokens(queenHistoryLine(list[2])) + MESSAGE_OVERHEAD_TOKENS;
    assert.equal(queenHistoryLine(list[2]), `[user] ${"x".repeat(400)}`);
    assert.equal(tail, 106);
    assert.deepEqual([ru.turns, ru.lastTurnTokens, ru.windowTokens, ru.costUsd], [1, 152_000, 152_000 + tail, 0.5]);
    const ctx = computeThreadContext({ messages: list });
    assert.equal(ctx.source, "real"); assert.equal(ctx.usedTokens, 152_000 + tail, "the meter is fed the real window");
    assert.ok(ctx.estimatedTokens < ctx.usedTokens);
    assert.equal(computeThreadContext({ messages: [{ text: "q" }] }).source, undefined, "no usage -> estimate only (unchanged shape)");
    assert.match(realUsageHtml(ctx), /Real usage · last turn 152K/); assert.match(contextPopoverHtml(ctx), /ctx-real/);

    const s = await makeServer({
      providers: { fable: queenProv() },
      startRun: () => ({ runId: "r1", promise: Promise.resolve({ ok: true, text: reply("costed"), steps: [], usage: { inputTokens: 1000, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.004 } }) }),
    });
    t.after(() => s.close());
    const th = await s.post("/api/threads", { title: "usage" });
    await s.post(`/api/threads/${th.id}/message`, { text: "go" });
    const m = await waitFor(() => msgs(s, th.id).find((x) => x.text === "costed"), { what: "reply" });
    assert.deepEqual(m.usage, { inputTokens: 1000, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.004 });
    const c = await s.get(`/api/threads/${th.id}/context`);
    assert.equal(c.source, "real");
    const app = read("web", "app.js");
    assert.ok(app.includes("${badge}${usagePillHtml(m.usage)}${footTimeHtml(m.at)}"));
    assert.ok(app.includes("workerCard(w, m.text, { usage: m.usage, meta: m.meta })")); // later releases also pass meta
    assert.match(app, /function workerCard\(w, text, \{ live = false, usage = null, meta = null \} = \{\}\)/); assert.match(app, /usagePillHtml\(usage\)/);
    assert.match(app, /function workerCard\(w, text, \{ live = false, usage = null, meta = null \} = \{\}\)/); assert.match(app, /usagePillHtml\(usage\)/);
  });
});

// ================================================================================== 5. bonus fixes
describe("5. bonus fixes", () => {
  test("updater: versions, repo parsing, settings validation, safe release URLs", () => {
    assert.equal(compareVersions("1.2.10", "1.2.9"), 1); assert.equal(compareVersions("v1.2.5", "1.2.5"), 0);
    assert.equal(compareVersions("1.3.0-beta", "1.3.0"), -1); assert.equal(compareVersions("1.2.4", "1.2.5"), -1);
    assert.equal(parseRepo("your-org/Hivemind-Desktop"), "your-org/Hivemind-Desktop");
    assert.equal(parseRepo(["https://github", "com/your-org/Hivemind-Desktop.git"].join(".")), "your-org/Hivemind-Desktop");
    assert.equal(parseRepo("not a repo"), null); assert.equal(parseRepo("a/b/c"), null);
    assert.deepEqual(normalizeUpdateSettings({ check: true, repo: "your-org/hmd" }), { check: true, repo: "your-org/hmd" });
    assert.throws(() => normalizeUpdateSettings({ check: "yes" }), /true or false/);
    assert.throws(() => normalizeUpdateSettings({ repo: "../../etc" }), /owner\/repo/);
    const gh = ["https://github", "com"].join(".");
    assert.equal(safeReleaseUrl(`${gh}/your-org/hmd/releases/tag/v1.3.0`, "your-org/hmd"), `${gh}/your-org/hmd/releases/tag/v1.3.0`);
    assert.equal(safeReleaseUrl("https://evil.example/your-org/hmd/releases", "your-org/hmd"), null);
    assert.equal(safeReleaseUrl(`${gh}/someone-else/x/releases`, "your-org/hmd"), null);
  });

  test("updater: ON by default, opt-out disables checks, disabled under tests without an injected fetch, 6 h cache, never auto-downloads", async () => {
    let fetches = 0; let now = 1_000_000;
    const gh = ["https://github", "com"].join(".");
    const fetchImpl = async (url, opts) => {
      fetches++;
      assert.match(String(url), /\/repos\/your-org\/hmd\/releases\/latest$/); assert.ok(opts.signal, "short timeout via AbortController");
      return { ok: true, status: 200, json: async () => ({ tag_name: "v1.3.0", html_url: `${gh}/your-org/hmd/releases/tag/v1.3.0`, draft: false, prerelease: false }) };
    };
    let settings = { check: false, repo: "your-org/hmd" };
    const u = createUpdateChecker({ currentVersion: "1.2.5", getSettings: () => settings, fetchImpl, now: () => now, env: {} });
    assert.equal((await u.check()).enabled, false); assert.equal(fetches, 0, "when disabled: no request at all");
    settings = { check: true, repo: "your-org/hmd" };
    const s1 = await u.check();
    assert.deepEqual([s1.enabled, s1.updateAvailable, s1.latest, s1.url], [true, true, "1.3.0", `${gh}/your-org/hmd/releases/tag/v1.3.0`]);
    await u.check(); assert.equal(fetches, 1, "cached");
    now += UPDATE_CACHE_MS + 1; await u.check(); assert.equal(fetches, 2, "refreshed after 6 h");
    const testEnv = createUpdateChecker({ currentVersion: "1.2.5", getSettings: () => settings, env: { NODE_TEST_CONTEXT: "child" } });
    const st = await testEnv.check();
    assert.equal(st.enabled, false); assert.match(st.reason, /tests/);
    const off = createUpdateChecker({ currentVersion: "1.2.5", getSettings: () => settings, fetchImpl, env: { HIVEMIND_NO_UPDATE_CHECK: "1" } });
    assert.equal((await off.check()).enabled, false);
    const failing = createUpdateChecker({ currentVersion: "1.2.5", getSettings: () => settings, fetchImpl: async () => { throw new Error("offline"); }, env: {} });
    const f = await failing.check(); assert.equal(f.updateAvailable, false); assert.match(f.error, /offline/);
    const src = read("server", "updater.mjs");
    assert.doesNotMatch(src, /child_process|(?<!\.)\b(?:spawn|exec|execFile)\(|writeFile|createWriteStream/, "the checker never downloads or runs anything");
    assert.match(src, /DEFAULT_UPDATE_SETTINGS\s*=\s*Object\.freeze\(\{\s*check:\s*true/, "automatic updates are ON by default");
    assert.doesNotMatch(src, /DEFAULT_REPO\s*=\s*"your-org\//, "DEFAULT_REPO must point to the real official release repository, not a placeholder");
  });

  test("HTTP: /api/updates/check + settings + open (release page through the desktop launcher only)", async (t) => {
    const opened = [];
    const gh = ["https://github", "com"].join(".");
    const s = await makeServer({
      providers: { fable: queenProv() }, startRun: () => ({ runId: "r", promise: Promise.resolve({ ok: true, text: reply("x") }) }),
      extra: {
        allowCustomRepo: true,
        updateFetch: async () => ({ ok: true, status: 200, json: async () => ({ tag_name: "v9.9.9", html_url: `${gh}/your-org/hmd/releases/tag/v9.9.9` }) }),
        openLocal: async (cmd) => { opened.push(cmd); return { ok: true }; },
      },
    });
    t.after(() => s.close());
    assert.equal((await s.req("/api/updates/check", undefined, { token: null })).status, 401);
    assert.equal((await s.req("/api/updates/open", {})).status, 409, "nothing to open before a check");
    assert.equal(s.app.store.getUpdateSettings().check, true, "automatic updates ON by default");
    assert.equal((await s.post("/api/updates/settings", { check: false })).status.enabled, false, "can disable automatic updates");
    assert.equal((await s.get("/api/updates/check")).enabled, false, "disabled stays off");
    assert.equal((await s.req("/api/updates/settings", { repo: "bad repo!" })).status, 400);
    const r = await s.post("/api/updates/settings", { check: true, repo: "your-org/hmd" });
    assert.deepEqual([r.settings.check, r.status.updateAvailable, r.status.latest], [true, true, "9.9.9"]);
    assert.deepEqual(s.app.store.getUpdateSettings(), { check: true, repo: "your-org/hmd" });
    await s.post("/api/updates/open", {});
    assert.equal(opened.length, 1); assert.ok(JSON.stringify(opened[0].args).includes("/your-org/hmd/releases/tag/v9.9.9"));
    assert.match(read("web", "update_ui.js"), /`Update to v\$\{s\.latest\}`/); // v1.2.34: the pill is the one-click update button
    assert.match(read("web", "index.html"), /id="updatePill" hidden/);
    const sm = read("web", "settings_modal.js");
    assert.match(sm, /Disable automatic updates/);
    assert.doesNotMatch(sm, /data-upd-repo|GitHub repository/, "users must never have to type a GitHub repo address in Settings");
  });

  test("v1.3.5 updater: 5-minute ETag/304 conditional checks and live SSE update_status push", async (t) => {
    assert.equal(UPDATE_CACHE_MS, 5 * 60 * 1000);
    let now = 1_000_000;
    const seenHeaders = [];
    let stage = 0;
    const gh = ["https://github", "com"].join(".");
    const u = createUpdateChecker({
      currentVersion: "1.3.4",
      getSettings: () => ({ check: true, repo: "your-org/hmd" }),
      now: () => now,
      env: {},
      fetchImpl: async (_url, opts) => {
        seenHeaders.push(opts.headers);
        if (stage === 0) {
          stage = 1;
          return { ok: true, status: 200, headers: new Headers({ etag: '"e1"' }), json: async () => ({ tag_name: "v1.3.4", html_url: `${gh}/your-org/hmd/releases/tag/v1.3.4` }) };
        }
        if (stage === 1) {
          stage = 2;
          return { ok: false, status: 304, headers: new Headers({ etag: '"e1"' }), json: async () => { throw new Error("no body"); } };
        }
        return { ok: true, status: 200, headers: new Headers({ etag: '"e2"' }), json: async () => ({ tag_name: "v1.3.5", html_url: `${gh}/your-org/hmd/releases/tag/v1.3.5` }) };
      },
    });
    const r0 = await u.check();
    assert.equal(r0.updateAvailable, false);
    now += UPDATE_CACHE_MS + 1;
    const r1 = await u.check();
    assert.equal(seenHeaders[1]["if-none-match"], '"e1"', "sends ETag on refresh");
    assert.equal(r1.latest, "1.3.4", "304 Not Modified preserves cached result");
    assert.equal(r1.error, null, "304 is not an error");
    now += UPDATE_CACHE_MS + 1;
    const r2 = await u.check();
    assert.equal(r2.updateAvailable, true);
    assert.equal(r2.latest, "1.3.5");

    // Live SSE push when server background poll detects a new release
    let releaseVersion = "v1.3.4";
    const s = await makeServer({
      providers: { fable: queenProv() }, startRun: () => ({ runId: "r", promise: Promise.resolve({ ok: true, text: reply("x") }) }),
      extra: {
        allowCustomRepo: true,
        updatePollMs: 40,
        updateFetch: async () => ({ ok: true, status: 200, json: async () => ({ tag_name: releaseVersion, html_url: `${gh}/your-org/hmd/releases/tag/${releaseVersion}` }) }),
      },
    });
    t.after(() => s.close());
    const ac = new AbortController();
    t.after(() => ac.abort());
    const sse = await fetch(`${s.app.url}/api/events`, { headers: { "x-hivemind-token": s.app.accessToken }, signal: ac.signal });
    const reader = sse.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    let pushed = null;
    releaseVersion = "v9.9.9";
    const deadline = Date.now() + 2500;
    while (!pushed && Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const m = /event: update_status\ndata: ([^\n]+)\n/.exec(buf);
      if (m) {
        const raw = JSON.parse(m[1]);
        const j = raw?.data ?? raw;
        if (j.updateAvailable && j.latest === "9.9.9") pushed = j;
        else buf = buf.slice(m.index + m[0].length);
      }
    }
    ac.abort();
    assert.ok(pushed && pushed.updateAvailable && pushed.latest === "9.9.9", "server pushed update_status over SSE automatically");
    assert.match(read("web", "app.js"), /on\("update_status"/);
  });

  test("Review Council scorecards: Queen REVIEW_SCORES land on worker records (derived verdict when unscored)", async (t) => {
    assert.deepEqual(parseQueenOutput('REPLY_TO_USER:\nok\nDISPATCH_PLAN:\n[]\nREVIEW_SCORES:\n```json\n[{"workerId":"w1","score":8,"verdict":"Approve","notes":"solid"}]\n```').reviews, [{ workerId: "w1", score: 8, verdict: "approve", notes: "solid" }]);
    assert.equal(parseQueenOutput("REPLY_TO_USER:\nok\nREVIEW_SCORES:\n[]").reply, "ok", "the reply stops at REVIEW_SCORES");
    assert.deepEqual(normalizeReview({ score: 3 }), { ...normalizeReview({ score: 3 }), verdict: "reject", score: 3 });
    assert.equal(normalizeReview({}), null); assert.equal(normalizeReview({ score: 42, verdict: "approve" }).score, 10);
    assert.match(REVIEW_SCORES_FORMAT, /REVIEW_SCORES:/);
    const calls = [];
    const s = await makeServer({
      providers: { codex: prov("codex"), fable: queenProv() },
      startRun(opts) {
        calls.push(opts);
        if (opts.provider.id === "codex") return { runId: `r${calls.length}`, promise: Promise.resolve({ ok: true, text: `did ${opts.prompt.includes("Task A") ? "A" : "B"}`, steps: [] }) };
        if (!opts.prompt.includes("## Worker results")) return { runId: `r${calls.length}`, promise: Promise.resolve({ ok: true, text: 'REPLY_TO_USER:\nGo.\nDISPATCH_PLAN:\n[{"task":"Task A","provider":"codex"},{"task":"Task B","provider":"codex"}]', steps: [] }) };
        const wa = /### [^\n]+ · codex · ok\nWorker id: (w_\S+)\n(?:Routing: [^\n]*\n)?Task: Task A/.exec(opts.prompt)[1]; // v1.2.15: the heading is the bee name, the id has its own line
        return { runId: `r${calls.length}`, promise: Promise.resolve({ ok: true, text: `REPLY_TO_USER:\nReviewed.\nDISPATCH_PLAN:\n[]\nREVIEW_SCORES:\n\`\`\`json\n[{"workerId":"${wa}","score":9,"verdict":"approve","notes":"clean diff"}]\n\`\`\``, steps: [] }) };
      },
    });
    t.after(() => s.close());
    const th = await s.post("/api/threads", { title: "council" });
    await s.post(`/api/threads/${th.id}/message`, { text: "do A and B" });
    await waitFor(() => msgs(s, th.id).some((m) => m.text === "Reviewed."), { what: "review" });
    const ws = s.app.store.state.workers.filter((w) => w.role === "worker");
    const A = ws.find((w) => w.task === "Task A"); const B = ws.find((w) => w.task === "Task B");
    assert.deepEqual([A.reviews[0].score, A.reviews[0].verdict, A.reviews[0].notes, A.reviews[0].seat, A.reviews[0].reviewer], [9, "approve", "clean diff", "fable", "Queen Bee"]);
    assert.ok(Number.isFinite(A.reviews[0].at));
    assert.deepEqual([B.reviews[0].score, B.reviews[0].verdict], [null, "approve"], "unscored worker: derived verdict, never 'pending' forever");
    assert.match(calls.find((c) => c.prompt.includes("## Worker results")).prompt, /REVIEW_SCORES:/);
  });

  test("Claude bee MCP (writable): never --strict-mcp-config; enabled HMD servers via --mcp-config, disabled Claude servers blocked", () => {
    const plain = buildClaudeArgs({ model: "m", readOnly: false, mcpConfig: null, disallowMcp: [] });
    assert.ok(!plain.includes("--strict-mcp-config"), "the user's own MCP servers are never stripped");
    assert.ok(!plain.includes("--mcp-config"));
    const home = tmp("mcp-home"); const data = tmp("mcp-data");
    fs.writeFileSync(path.join(home, ".claude" + ".json"), JSON.stringify({ mcpServers: { github: { command: "gh-mcp" }, notes: { command: "notes-mcp" } } }));
    fs.writeFileSync(path.join(data, "mcp_servers.json"), JSON.stringify({ mcpServers: { local_db: { command: "db-mcp", args: ["--ro"] }, off_one: { command: "x", disabled: true } } }));
    const ext = { disabledSkills: [], disabledRules: [], disabledMcp: ["claude-code:notes"], enabledPlugins: [] };
    const plan = claudeMcpPlan({ homeDir: home, dataDir: data, extensions: ext });
    assert.deepEqual(plan.config, { mcpServers: { local_db: { command: "db-mcp", args: ["--ro"] } } });
    assert.deepEqual(plan.disallow, ["notes"]);
    const w = writeClaudeMcpConfig({ homeDir: home, dataDir: data, extensions: ext });
    assert.equal(w.mcpConfig, path.join(data, CLAUDE_BEES_MCP_FILE));
    assert.deepEqual(JSON.parse(fs.readFileSync(w.mcpConfig, "utf8")), plan.config);
    const a = buildClaudeArgs({ model: "m", readOnly: false, mcpConfig: w.mcpConfig, disallowMcp: w.disallow });
    assert.deepEqual(a.slice(a.indexOf("--mcp-config"), a.indexOf("--mcp-config") + 2), ["--mcp-config", w.mcpConfig]);
    assert.ok(a[a.indexOf("--disallowedTools") + 1].split(",").includes("mcp__notes")); // v2.11.0: paid servers are always on this list too
    assert.ok(!a.includes("--strict-mcp-config"));
    assert.ok(!buildClaudeArgs({ model: "m", mcpConfig: path.join(data, "missing.json"), disallowMcp: [] }).includes("--mcp-config"), "only an existing file is passed");
    // nothing enabled in HMD -> the generated file is removed, no flag
    const none = writeClaudeMcpConfig({ homeDir: home, dataDir: data, extensions: { ...ext, disabledMcp: ["hmd:local_db"] } });
    assert.equal(none.mcpConfig, null); assert.ok(!fs.existsSync(path.join(data, CLAUDE_BEES_MCP_FILE)));
    // module-level launch options used by startRun
    const prev = mcpLaunchOptions();
    configureMcp({ mcpConfig: w.mcpConfig, disallow: ["ok_name", "bad name;rm"] });
    assert.deepEqual(mcpLaunchOptions().disallow, ["ok_name"], "unsafe names dropped");
    configureMcp(prev);
    assert.match(read("server", "index.mjs"), /runners\.configureMcp\(writeClaudeMcpConfig\(\{ homeDir, dataDir, extensions: store\.getExtensions\(\) \}\)\)/);
  });

  test("read-only Claude runs (Queen, Read-Only, END NOW) load NO MCP servers under bypassPermissions; writable runs keep them", () => {
    const data = tmp("mcp-ro"); const hmdCfg = path.join(data, "bees.json");
    fs.writeFileSync(hmdCfg, JSON.stringify({ mcpServers: { local_db: { command: "db-mcp" } } }));
    const ro = buildClaudeArgs({ model: "m", readOnly: true, mcpConfig: hmdCfg, disallowMcp: ["notes"], emptyMcpConfig: () => emptyMcpConfigPath(data) });
    assert.ok(ro.includes("--strict-mcp-config"), "strict: ignore ~/.claude.json and project .mcp.json servers");
    const cfg = ro[ro.indexOf("--mcp-config") + 1];
    assert.equal(ro.filter((x) => x === "--mcp-config").length, 1, "exactly one config: the empty one");
    assert.notEqual(cfg, hmdCfg, "HMD-managed servers are not loaded either");
    assert.deepEqual(JSON.parse(fs.readFileSync(cfg, "utf8")), { mcpServers: {} });
    assert.deepEqual(EMPTY_MCP_CONFIG, { mcpServers: {} });
    assert.ok(ro.indexOf("--strict-mcp-config") < ro.indexOf("--permission-mode"));
    assert.deepEqual(ro.slice(ro.indexOf("--tools"), ro.indexOf("--tools") + 4), ["--tools", "Read,Grep,Glob", "--permission-mode", "bypassPermissions"]);
    assert.ok(!ro.includes("--dangerously-skip-permissions"));
    // default (module) empty-config path also produces a real, valid empty file
    const def = buildClaudeArgs({ model: "m", readOnly: true, mcpConfig: null, disallowMcp: [] });
    assert.deepEqual(JSON.parse(fs.readFileSync(def[def.indexOf("--mcp-config") + 1], "utf8")), { mcpServers: {} });
    // unwritable / missing empty file -> inline empty JSON, never the bare strict flag
    const inl = buildClaudeArgs({ model: "m", readOnly: true, emptyMcpConfig: path.join(data, "nope", "x.json") });
    assert.equal(inl[inl.indexOf("--strict-mcp-config") + 1], "--mcp-config");
    assert.equal(inl[inl.indexOf("--mcp-config") + 1], '{"mcpServers":{}}');
    // writable runs: user's servers kept (no strict), HMD enabled servers added, disabled ones blocked
    const rw = buildClaudeArgs({ model: "m", readOnly: false, mcpConfig: hmdCfg, disallowMcp: ["notes"] });
    assert.ok(!rw.includes("--strict-mcp-config"));
    assert.equal(rw[rw.indexOf("--mcp-config") + 1], hmdCfg);
    assert.ok(rw[rw.indexOf("--disallowedTools") + 1].split(",").includes("mcp__notes"));
    assert.ok(rw.includes("--dangerously-skip-permissions"));
  });
});

// ================================================================================== 6. hard constraints
describe("6. hard constraints", () => {
  test("version synced everywhere, zero dependencies, suite wired into npm test", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
    assert.match(JSON.parse(read("src-tauri", "tauri.conf.json")).version, /^\d+\.\d+\.\d+$/);
    assert.match(read("src-tauri", "Cargo.toml"), /^version = "\d+\.\d+\.\d+"$/m);
    assert.equal(pkg.dependencies, undefined); assert.equal(pkg.devDependencies, undefined);
    assert.ok(pkg.scripts.test.includes("tests/v125_t3_wave2.test.mjs"));
  });

  test("zero horizontal scrollbars; every new spawn path stays zero-flash", () => {
    const css = read("web", "styles.css");
    assert.doesNotMatch(css, /\boverflow-x\s*:\s*(?:auto|scroll)\b/);
    assert.match(css, /\.queue-row \{[^}]*overflow-x: hidden/);
    for (const f of ["updater.mjs", "orchestrator.mjs", "state_store.mjs"]) assert.doesNotMatch(read("server", f), /child_process|(?<!\.)\b(?:execFile|execSync|spawnSync|spawn|exec)\(/, `${f}: spawns nothing`);
    const runners = read("server", "runners.mjs");
    assert.doesNotMatch(runners, /\bexecFile\(/); assert.ok(runners.includes("execHidden"));
  });
});
