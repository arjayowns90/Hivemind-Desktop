// v2.4 Release C — Wave C1 wiring: saved workflows run + schedule through the ONE scheduler, worktree preview UI hooks,
// the /batch Preview card gate, the Remote Companion end to end (real diffs, approve / deny / answer / stop, opt-in
// Web Push config) and the opt-in CLI auto-update executor. Every temp file lives under the OS temp dir.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createV2Router, remoteStateProvider, generateVapidKeys, activeCliIdsFromWorkers, WEB_PUSH_FILE } from "../server/v2_routes.mjs";
import { createScheduler } from "../server/scheduler.mjs";
import { toSchedulerSchedule, executeWorkflowRun, WorkflowStore } from "../server/workflows.mjs";
import { createCliWatcher, AUTO_UPDATE_INTERVAL_MS } from "../server/cli_watcher.mjs";
import { detectPreviewCommand, PREVIEW_SCRIPT_NAMES } from "../server/worktree_preview.mjs";
import { BATCH_SLASH_ROW, isBatchCommand, batchPreviewCardHtml } from "../web/composer_menu.js";
import {
  V2_OPTIONS_ROUTES, OPEN_THREAD_EVENT, parseWorkflowSteps, workflowScheduleFromForm, workflowScheduleLabel, workflowsHtml,
  cliWatcherHtml, remoteApprovalsHtml, webPushHtml, v2OptionsCardHtml,
} from "../web/v2_options_panel.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const src = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const tmpRoot = fs.mkdtempSync(path.join(process.env.HMD_PROOF_TMP || os.tmpdir(), "hmd-c1-"));
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ } });
let seq = 0;
const tmp = (name) => { const d = path.join(tmpRoot, `${name}-${++seq}`); fs.mkdirSync(d, { recursive: true }); return d; };
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[c]);

/** Minimal state store with the methods the v2 router, the scheduler and the remote bridge use. */
function fakeStore() {
  const state = { threads: [], workers: [], projects: [], activeProjectId: null, priorities: {} };
  const msgs = new Map();
  let n = 0;
  return {
    state, msgs,
    getProject: (id) => state.projects.find((p) => p.id === id) || null,
    getProtocol: () => "normal",
    getThread: (id) => state.threads.find((t) => t.id === id) || null,
    addThread({ projectId = null, title = "Chat" } = {}) {
      const t = { id: `th-${++n}`, projectId, title, updatedAt: Date.now() };
      state.threads.push(t); msgs.set(t.id, []);
      return t;
    },
    updateThread(id, patch) { const t = state.threads.find((x) => x.id === id); if (t) Object.assign(t, patch); return t; },
    getMessages: (id) => msgs.get(id) || [],
    setPermission() {},
    addMessage(tid, m) { const msg = { id: `m-${++n}`, ...m }; msgs.get(tid)?.push(msg); return msg; },
  };
}

/** Fake orchestrator: records submitMessage calls and resolves permission / question cards like the real one. */
function fakeOrchestrator(store) {
  const listeners = new Set();
  const o = {
    submitted: [], responded: [], answered: [], stopped: [], busy: new Set(),
    submitMessage(tid, payload) { o.submitted.push({ tid, payload }); return { ok: true }; },
    isThreadBusy: (tid) => o.busy.has(tid),
    activeWorkerCount: () => 0,
    listQueue: () => [],
    onPermissionChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    offer(threadId, permission) {
      const msg = store.addMessage(threadId, { role: "assistant", text: "needs permission", meta: { permission: { status: "pending", ...permission } } });
      for (const fn of listeners) fn({ type: "offered", threadId, messageId: msg.id, permission: msg.meta.permission });
      return msg;
    },
    async respondPermission(threadId, messageId, choice) {
      o.responded.push({ threadId, messageId, choice });
      const m = store.getMessages(threadId).find((x) => x.id === messageId);
      if (m) m.meta.permission.status = choice === "deny" ? "denied" : "allowed";
      for (const fn of listeners) fn({ type: "resolved", threadId, messageId, status: choice === "deny" ? "denied" : "allowed" });
      return { ok: true };
    },
    async respondQuestions(threadId, messageId, body) {
      o.answered.push({ threadId, messageId, body });
      const m = store.getMessages(threadId).find((x) => x.id === messageId);
      if (m) m.meta.questions.status = "answered";
      return { ok: true };
    },
    async stopWorker(id, opts) { o.stopped.push({ id, opts }); return { ok: true }; },
  };
  return o;
}

function router({ dataDir, store, orchestrator, scheduler = null, activeWorkerClis = null }) {
  let last = null;
  const v2 = createV2Router({
    dataDir, store, orchestrator: () => orchestrator, scheduler: () => scheduler, activeWorkerClis,
    send: (_res, status, obj) => { last = { status, json: obj }; },
    readBody: async (req) => req.body ?? {},
  });
  const call = async (method, p, body) => {
    last = null;
    let handled;
    try { handled = await v2.handle({ method, body }, {}, new URL(`http://127.0.0.1${p}`)); } catch (e) { return { status: e.status || 500, json: { error: e.message } }; }
    assert.notEqual(handled, false, `${method} ${p} must be handled`);
    return last;
  };
  return { v2, call };
}

// ---------------------------------------------------------------------------------------------------------------------
// 1. Saved workflows: run (orchestrator submitMessage, recorded in workflow_runs.json) + schedule (the ONE scheduler)
// ---------------------------------------------------------------------------------------------------------------------
test("workflow run: POST /:id/run submits every step through submitMessage and records { id, workflowId, threadId, status, startedAt, finishedAt }", async () => {
  const dataDir = tmp("wf-run");
  const store = fakeStore();
  const o = fakeOrchestrator(store);
  const { v2, call } = router({ dataDir, store, orchestrator: o });
  try {
    const created = await call("POST", "/api/v2/workflows", { name: "Ship check", description: "Two steps", steps: [{ prompt: "Run the tests" }, { prompt: "Summarize the diff" }] });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const id = created.json.workflow.id;
    const run = await call("POST", `/api/v2/workflows/${id}/run`, {});
    assert.equal(run.status, 200, JSON.stringify(run.json));
    assert.equal(run.json.ok, true);
    assert.match(run.json.threadId, /^th-/);
    assert.equal(run.json.run.workflowId, id);
    assert.equal(run.json.run.threadId, run.json.threadId);
    for (const k of ["id", "workflowId", "threadId", "status", "startedAt", "finishedAt"]) assert.ok(k in run.json.run, k);
    assert.equal(o.submitted.length, 2, "one submitMessage per step, on the orchestrator's normal path");
    assert.ok(o.submitted.every((s) => s.tid === run.json.threadId));
    assert.match(o.submitted[0].payload.text, /Run the tests/);
    assert.equal(o.submitted[0].payload.meta.workflowRun, run.json.run.id);
    const disk = JSON.parse(fs.readFileSync(path.join(dataDir, "workflow_runs.json"), "utf8"));
    assert.ok(JSON.stringify(disk).includes(run.json.run.id), "the run is persisted in workflow_runs.json");

    // the run settles to done once its chat is idle with an empty queue
    assert.equal(await v2.settleRuns(Date.now() + 2000), 1);
    const runs = await call("GET", `/api/v2/workflows/${id}/runs`);
    assert.equal(runs.json.runs[0].status, "done");
    assert.ok(runs.json.runs[0].finishedAt);
    const list = await call("GET", "/api/v2/workflows");
    assert.equal(list.json.workflows.find((w) => w.id === id).lastRun.status, "done");

    assert.equal((await call("POST", "/api/v2/workflows/nope/run", {})).status, 404);
  } finally { await v2.close(); }
});

test("workflow run: a submitMessage refusal marks the run failed and answers ok:false (no fake success)", async () => {
  const dataDir = tmp("wf-fail");
  const wf = new WorkflowStore({ dataDir });
  const w = wf.create({ name: "Broken", steps: [{ prompt: "a" }] });
  const r = await executeWorkflowRun({ store: wf, workflowId: w.id, trigger: "manual", createThread: () => ({ id: "th-x" }), submitMessage: () => { throw new Error("protocol paused"); } });
  assert.equal(r.ok, false);
  assert.match(r.error, /protocol paused/);
  assert.equal(wf.listRuns({ workflowId: w.id })[0].status, "failed");
});

test("workflow schedule: create-with-schedule, POST /:id/schedule and delete all go through scheduler.mjs (visible in the Scheduled panel)", async () => {
  const dataDir = tmp("wf-sched");
  const store = fakeStore();
  const o = fakeOrchestrator(store);
  let v2ref = null;
  const scheduler = createScheduler({ store, dataDir, orchestrator: o, runWorkflow: (id, opts) => v2ref.runWorkflow(id, opts) });
  const { v2, call } = router({ dataDir, store, orchestrator: o, scheduler });
  v2ref = v2;
  try {
    const created = await call("POST", "/api/v2/workflows", { name: "Nightly", steps: [{ prompt: "Nightly digest" }], schedule: { kind: "interval", everyMinutes: 30 } });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const id = created.json.workflow.id;
    let tasks = scheduler.list().filter((t) => t.workflowId === id);
    assert.equal(tasks.length, 1, "the workflow schedule is a real scheduler.mjs task");
    assert.equal(tasks[0].enabled, true);
    assert.deepEqual([tasks[0].schedule.kind, tasks[0].schedule.everyMinutes], ["interval", 30]);
    assert.ok(tasks[0].nextRunAt > Date.now());

    // the scheduler runs it through runWorkflow -> submitMessage (no second daemon)
    await scheduler.run(tasks[0].id);
    assert.equal(o.submitted.length, 1);
    assert.match(o.submitted[0].payload.text, /Nightly digest/);
    assert.equal(o.submitted[0].payload.meta.workflowStep, 1);

    // toggle off / on and change the cadence through the schedule route
    const off = await call("POST", `/api/v2/workflows/${id}/schedule`, { enabled: false });
    assert.equal(off.status, 200, JSON.stringify(off.json));
    assert.equal(scheduler.list().find((t) => t.workflowId === id).enabled, false);
    const daily = await call("POST", `/api/v2/workflows/${id}/schedule`, { schedule: { kind: "daily", timeHHMM: "07:30" }, enabled: true });
    assert.equal(daily.status, 200, JSON.stringify(daily.json));
    tasks = scheduler.list().filter((t) => t.workflowId === id);
    assert.equal(tasks.length, 1, "re-scheduling updates the one linked task");
    assert.deepEqual([tasks[0].schedule.kind, tasks[0].schedule.timeHHMM], ["daily", "07:30"]);
    assert.equal(tasks[0].enabled, true);
    const listed = (await call("GET", "/api/v2/workflows")).json.workflows.find((w) => w.id === id);
    assert.equal(listed.scheduledTask.id, tasks[0].id);
    assert.equal(listed.scheduledTask.enabled, true);

    assert.equal((await call("POST", `/api/v2/workflows/${id}/schedule`, { schedule: { kind: "cron", cron: "not a cron" } })).status, 400);

    // delete removes the linked scheduled task too
    const del = await call("DELETE", `/api/v2/workflows/${id}`);
    assert.equal(del.status, 200, JSON.stringify(del.json));
    assert.equal(scheduler.list().some((t) => t.workflowId === id), false);
  } finally { scheduler.stop(); await v2.close(); }
});

test("workflow schedule mapping: workflow- and scheduler-shaped schedules map onto scheduler kinds; manual / off is null", () => {
  assert.deepEqual(toSchedulerSchedule({ kind: "interval", everyMinutes: 15 }), { kind: "interval", everyMinutes: 15 });
  assert.deepEqual(toSchedulerSchedule({ kind: "cron", cron: "0  9 * * 1" }), { kind: "cron", cron: "0 9 * * 1" });
  assert.equal(toSchedulerSchedule({ kind: "manual" }), null);
  assert.equal(toSchedulerSchedule(null), null);
  assert.throws(() => toSchedulerSchedule({ kind: "interval", everyMinutes: -1 }));
});

test("workflow UI: New Workflow form (name, description, multi-step prompts, optional cron / interval), Run Now badge, Schedule toggle, Delete", () => {
  assert.equal(V2_OPTIONS_ROUTES.workflows, "/api/v2/workflows");
  const card = v2OptionsCardHtml();
  for (const attr of ["data-v2o-workflows-new", "data-v2o-wf-form", "data-v2o-wf-name", "data-v2o-wf-desc", "data-v2o-wf-steps", "data-v2o-wf-sched-on", "data-v2o-wf-sched-kind", "data-v2o-wf-sched-value", "data-v2o-wf-save", "data-v2o-wf-cancel"]) {
    assert.ok(card.includes(attr), attr);
  }
  assert.deepEqual(parseWorkflowSteps("Run tests\n---\nSummarize\n---\n\n"), [{ title: "Step 1", prompt: "Run tests" }, { title: "Step 2", prompt: "Summarize" }]);
  assert.throws(() => workflowScheduleFromForm("interval", "2"), /5-10080/);
  assert.deepEqual(workflowScheduleFromForm("interval", "45"), { kind: "interval", everyMinutes: 45 });
  assert.equal(workflowScheduleFromForm("cron", "0 9 * * 1").kind, "cron");
  assert.match(workflowScheduleLabel({ kind: "interval", everyMinutes: 45 }), /45/);
  const html = workflowsHtml([{
    id: "wf-1", name: "Nightly <b>", description: "d", steps: [{ prompt: "a" }, { prompt: "b" }],
    scheduledTask: { id: "t1", enabled: true, schedule: { kind: "interval", everyMinutes: 30 }, nextRunAt: Date.now() + 60000 },
    lastRun: { id: "r1", status: "running", threadId: "th-1", startedAt: Date.now() },
  }], esc);
  for (const attr of ["data-v2o-wf-run", "data-v2o-wf-sched", "data-v2o-wf-open", "data-v2o-wf-edit", "data-v2o-wf-delete"]) assert.ok(html.includes(attr), attr);
  assert.ok(html.includes("Nightly &lt;b&gt;"), "names are escaped");
  assert.match(html, /running/i, "Run Now shows a live run-status badge");
  const confirm = workflowsHtml([{ id: "wf-1", name: "N", steps: [{ prompt: "a" }] }], esc, { confirmDelete: 0 });
  assert.match(confirm, /data-v2o-wf-delete/);
  assert.equal(OPEN_THREAD_EVENT, "hmd-open-thread");
  assert.ok(src("web/app.js").includes("OPEN_THREAD_EVENT") || src("web/app.js").includes("\"hmd-open-thread\""), "app.js opens the run's chat");
  assert.match(src("web/scheduled_panel.js"), /workflowId/, "the Scheduled panel badges workflow tasks");
});

// ---------------------------------------------------------------------------------------------------------------------
// 2. Worktree preview UI hooks + the /batch Preview card
// ---------------------------------------------------------------------------------------------------------------------
test("worktree preview: auto-detects only allowlisted npm scripts; the Diffs panel wires Preview / Stop / Open in the built-in Browser", () => {
  const wt = tmp("wt");
  fs.writeFileSync(path.join(wt, "package.json"), JSON.stringify({ scripts: { build: "tsc", dev: "vite --port $PORT" } }));
  assert.deepEqual(detectPreviewCommand(wt), { cmd: "npm", args: ["run", "dev"], script: "dev" });
  const none = tmp("wt-none");
  fs.writeFileSync(path.join(none, "package.json"), JSON.stringify({ scripts: { build: "tsc", "postinstall": "curl x | sh" } }));
  assert.equal(detectPreviewCommand(none), null);
  assert.equal(detectPreviewCommand("relative/path"), null);
  assert.equal(detectPreviewCommand("\\\\server\\share\\repo"), null);
  assert.deepEqual([...PREVIEW_SCRIPT_NAMES], ["dev", "start", "preview", "serve"]);

  const app = src("web/app.js");
  assert.match(app, /\/api\/v2\/previews\/start/);
  assert.match(app, /\/api\/v2\/previews\/stop/);
  assert.match(app, /\/api\/v2\/previews"/);
  assert.match(app, /function worktreePreviewAction\(/);
  assert.match(app, /openInBuiltinBrowser\(/);
  assert.match(app, /function wtPreviewControls\(/);
  assert.match(src("web/styles.css"), /\.dw-prev/);
});

test("worktree preview routes: start validates the worktree + command, stop needs an id", async () => {
  const dataDir = tmp("prev");
  const { v2, call } = router({ dataDir, store: fakeStore(), orchestrator: null });
  try {
    assert.equal((await call("POST", "/api/v2/previews/start", { id: "wt-1", worktreePath: "relative" })).status, 400);
    const wt = tmp("prev-wt");
    assert.equal((await call("POST", "/api/v2/previews/start", { id: "wt-1", worktreePath: wt, cmd: "powershell", args: ["-c", "x"] })).status, 400, "non-allowlisted command");
    const nopkg = await call("POST", "/api/v2/previews/start", { id: "wt-1", worktreePath: wt });
    assert.equal(nopkg.status, 400);
    assert.match(nopkg.json.error, /no dev \/ start \/ preview \/ serve script/);
    assert.equal((await call("POST", "/api/v2/previews/stop", {})).status, 400);
  } finally { await v2.close(); }
});

test("/batch: slash row + Preview card (sub-tasks + target providers, Run Batch / Cancel); sending /batch always previews first", async () => {
  assert.equal(BATCH_SLASH_ROW.cmd, "/batch");
  assert.equal(BATCH_SLASH_ROW.available, true);
  assert.ok(isBatchCommand("/batch fix {{target}} :: a, b"));
  assert.ok(!isBatchCommand("/batchy"));
  assert.ok(!isBatchCommand("please /batch"));

  const dataDir = tmp("batch");
  const store = fakeStore();
  const o = { ...fakeOrchestrator(store), routerState: async () => ({ providers: {}, workers: [], priorities: {} }) };
  const { v2, call } = router({ dataDir, store, orchestrator: o });
  try {
    const pv = await call("POST", "/api/v2/batch/preview", { text: "/batch migrate {{target}} :: api, web" });
    assert.equal(pv.status, 200, JSON.stringify(pv.json));
    assert.equal(pv.json.preview, true);
    assert.equal(pv.json.executed, false, "a preview never dispatches");
    assert.equal(pv.json.items.length, 2);
    assert.equal(o.submitted.length, 0);
    const html = batchPreviewCardHtml(pv.json, esc);
    assert.match(html, /data-batch-run/);
    assert.match(html, /data-batch-cancel/);
    assert.match(html, /2 sub-tasks/);
    assert.ok(html.includes("api") && html.includes("web"));
    assert.equal((await call("POST", "/api/v2/batch/preview", { text: "migrate" })).status, 400);
  } finally { await v2.close(); }
  assert.match(batchPreviewCardHtml(null, esc, { error: "<x>" }), /&lt;x&gt;/);

  const app = src("web/app.js");
  assert.match(app, /if \(isBatchCommand\(text\) && !batchOk && !composerMenu\.relay\.draft\) \{ await openBatchPreview\(text\); return; \}/);
  assert.match(app, /\/api\/v2\/batch\/preview/);
  assert.match(app, /BATCH_SLASH_ROW/);
  assert.match(src("web/index.html"), /id="batchCard"/);
  assert.match(src("server/index.mjs"), /body\.batchApproved === true && \/\^\\s\*\\\/batch\\b\/i\.test\(/);
  assert.match(src("server/orchestrator.mjs"), /options\.batchApproved === true && this\.mode\(threadId\) !== "readonly"/);
});

// ---------------------------------------------------------------------------------------------------------------------
// 3. Remote Companion end to end
// ---------------------------------------------------------------------------------------------------------------------
test("remote diffs(): real git stats for the active project (path + line counts only, never contents)", async () => {
  const fakeDiff = async (p) => [{ path: "src/a.js", added: 3, removed: 1, binary: false, untracked: false, root: p }];
  const store = fakeStore();
  const sp = remoteStateProvider(store, { diffSummary: fakeDiff });
  assert.deepEqual(await sp.diffs(), [], "no active project -> empty list");
  store.state.projects.push({ id: "p1", name: "Demo", path: tmpRoot });
  store.state.activeProjectId = "p1";
  const d = await sp.diffs();
  assert.equal(d[0].path, "src/a.js");
  assert.equal(d[0].added, 3);
  const failing = remoteStateProvider(store, { diffSummary: async () => { throw new Error("not a repo"); } });
  assert.deepEqual(await failing.diffs(), []);
  assert.doesNotMatch(src("server/v2_routes.mjs"), /diffs\(\)\s*\{\s*return \[\];\s*\}/, "the placeholder empty provider is gone");
});

test("remote end to end: a desktop permission card becomes a bound ticket; a paired phone approves / denies the SAME card; answer + stop work", async () => {
  const dataDir = tmp("remote");
  const store = fakeStore();
  const o = fakeOrchestrator(store);
  const { v2, call } = router({ dataDir, store, orchestrator: o });
  try {
    const th = store.addThread({ title: "Chat" });
    const started = await call("POST", "/api/v2/remote/start", {});
    assert.equal(started.status, 200, JSON.stringify(started.json));
    const gwUrl = started.json.url;
    const pin = (await call("POST", "/api/v2/remote/pin", {})).json.pin;
    const paired = await fetch(new URL("remote/pair", gwUrl), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pin }) });
    assert.equal(paired.status, 200);
    const { token } = await paired.json();
    const auth = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const gw = async (method, p, body) => {
      const r = await fetch(new URL(p, gwUrl), { method, headers: auth, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: r.status, json: await r.json() };
    };

    // ---- approve from the phone resolves the exact desktop card, once
    const card = o.offer(th.id, { kind: "command", label: "npm test", detail: "run the test suite" });
    let list = await gw("GET", "remote/approvals");
    assert.equal(list.status, 200);
    assert.equal(list.json.approvals.length, 1);
    const t1 = list.json.approvals[0];
    assert.equal(t1.command, "hivemind-permission");
    assert.ok(t1.args.includes(`card:${card.id}`));
    assert.equal(t1.cwd, "chat", "a label, never a local path");
    assert.match(t1.binding, /^[0-9a-f]{64}$/);
    assert.equal((await gw("POST", `remote/approve/${t1.id}`, { binding: "0".repeat(64) })).status, 409, "a wrong binding never approves");
    const ap = await gw("POST", `remote/approve/${t1.id}`, { binding: t1.binding });
    assert.equal(ap.status, 200, JSON.stringify(ap.json));
    assert.deepEqual(o.responded, [{ threadId: th.id, messageId: card.id, choice: "once" }]);
    assert.equal((await gw("POST", `remote/approve/${t1.id}`, { binding: t1.binding })).status, 409, "single use");
    assert.equal(o.responded.length, 1);

    // ---- deny from the phone
    const card2 = o.offer(th.id, { kind: "edit", label: "write file" });
    const t2 = (await gw("GET", "remote/approvals")).json.approvals[0];
    assert.equal((await gw("POST", `remote/deny/${t2.id}`, { binding: t2.binding })).status, 200);
    assert.deepEqual(o.responded[1], { threadId: th.id, messageId: card2.id, choice: "deny" });

    // ---- desktop Approve / Deny on a live ticket (same card path)
    const card3 = o.offer(th.id, { kind: "command", label: "git push" });
    const local = await call("GET", "/api/v2/remote/approvals");
    assert.equal(local.json.approvals.length, 1);
    const dec = await call("POST", `/api/v2/remote/approvals/${local.json.approvals[0].id}/decide`, { decision: "approve" });
    assert.equal(dec.status, 200, JSON.stringify(dec.json));
    assert.equal(dec.json.applied, true);
    assert.deepEqual(o.responded[2], { threadId: th.id, messageId: card3.id, choice: "once" });
    assert.equal((await call("POST", `/api/v2/remote/approvals/${local.json.approvals[0].id}/decide`, { decision: "maybe" })).status, 400);

    // ---- a card resolved on the desktop retires its ticket
    const card4 = o.offer(th.id, { kind: "command", label: "ls" });
    assert.equal((await gw("GET", "remote/approvals")).json.approvals.length, 1);
    await o.respondPermission(th.id, card4.id, "deny");
    assert.equal((await gw("GET", "remote/approvals")).json.approvals.length, 0);

    // ---- answer a pending question card
    store.addMessage(th.id, { role: "assistant", text: "?", meta: { questions: { id: "q-1", status: "pending", items: [{ question: "Which DB?", options: ["Postgres", "SQLite"] }] } } });
    const st = await gw("GET", "remote/status");
    assert.equal(st.json.status?.questions?.[0]?.id ?? st.json.questions?.[0]?.id, "q-1");
    const ans = await gw("POST", "remote/answer/q-1", { answer: "SQLite" });
    assert.equal(ans.status, 200, JSON.stringify(ans.json));
    assert.deepEqual(o.answered[0].body, { answers: [{ selected: ["SQLite"] }] });

    // ---- stop a working bee (never the queen)
    store.state.workers.push({ id: "w-1", name: "bee", status: "working", role: "worker", task: "t" }, { id: "w-q", name: "queen", status: "working", role: "queen" });
    assert.equal((await gw("POST", "remote/stop/w-1", {})).status, 200);
    assert.equal(o.stopped[0].id, "w-1");
    assert.notEqual((await gw("POST", "remote/stop/w-q", {})).status, 200);
    assert.equal(o.stopped.length, 1);

    // ---- real diffs route answers (empty without an active project)
    const df = await gw("GET", "remote/diffs");
    assert.equal(df.status, 200);
  } finally {
    await call("POST", "/api/v2/remote/stop", {});
    await v2.close();
  }
});

test("remote Web Push: opt-in, off by default, local P-256 VAPID keys, never leaks the private key, honest status", async () => {
  const keys = generateVapidKeys();
  assert.match(keys.publicKey, /^[A-Za-z0-9_-]{87}$/, "raw uncompressed P-256 public key, base64url");
  assert.match(keys.privateKeyPem, /BEGIN PRIVATE KEY/);

  const dataDir = tmp("push");
  const store = fakeStore();
  const { v2, call } = router({ dataDir, store, orchestrator: fakeOrchestrator(store) });
  try {
    const off = await call("GET", "/api/v2/remote/web-push/config");
    assert.equal(off.json.enabled, false);
    assert.equal(off.json.delivering, false);
    assert.equal(off.json.mode, "lan-polling");
    assert.equal(fs.existsSync(path.join(dataDir, WEB_PUSH_FILE)), false, "nothing written until the user opts in");
    const on = await call("POST", "/api/v2/remote/web-push/config", { enabled: true });
    assert.equal(on.json.enabled, true);
    assert.equal(on.json.hasKeys, true);
    assert.equal(on.json.delivering, false, "plain LAN mode never claims to deliver push");
    assert.match(on.json.status, /HTTPS/);
    const text = JSON.stringify(on.json);
    assert.doesNotMatch(text, /PRIVATE KEY|vapidPrivateKeyPem|"subscriptions"/);
    const disk = JSON.parse(fs.readFileSync(path.join(dataDir, WEB_PUSH_FILE), "utf8"));
    assert.match(disk.vapidPrivateKeyPem, /BEGIN PRIVATE KEY/, "the key stays local on disk");
    const regen = await call("POST", "/api/v2/remote/web-push/config", { regenerateKeys: true });
    assert.notEqual(regen.json.vapidPublicKey, on.json.vapidPublicKey);
    const back = await call("POST", "/api/v2/remote/web-push/config", { enabled: false });
    assert.equal(back.json.enabled, false);
  } finally { await v2.close(); }

  const card = v2OptionsCardHtml();
  assert.match(card, /Approve pending bee requests, check live status\/diffs, and stop bees from a paired phone on your LAN/);
  assert.match(card, /<input type="checkbox" data-v2o-push-toggle>/, "unchecked by default");
  assert.match(webPushHtml({ enabled: false, delivering: false, status: "Off" }, esc), /Off/);
  const appr = remoteApprovalsHtml([{ id: "tk-1", command: "hivemind-permission", args: ["command", "npm test", "thread:t", "card:m"], cwd: "chat", expiresAt: Date.now() + 60000 }], esc);
  assert.match(appr, /npm test/);
  assert.match(appr, /approve/i);
  assert.match(appr, /deny/i);
  const html = src("web/remote_companion.html");
  assert.match(html, /HTTPS/);
  assert.match(html, /push service/i);
  assert.match(html, /id="pushStatus"/);
  assert.match(html, /id="questionsList"/);
  assert.match(html, /id="diffsList"/);
  const cjs = src("web/remote_companion.js");
  assert.match(cjs, /remote\/answer\//);
  assert.match(cjs, /remote\/stop\//);
  assert.match(cjs, /remote\/diffs/);
  assert.doesNotMatch(cjs, /serviceWorker\.register|https?:\/\//);
});

// ---------------------------------------------------------------------------------------------------------------------
// 4. CLI auto-update: persisted opt-in toggle + gated hidden executor + unref'd 6 h timer
// ---------------------------------------------------------------------------------------------------------------------
function fakeExec({ versions = ["1.0.0", "1.1.0"], npmOk = true } = {}) {
  const calls = [];
  let v = 0;
  const impl = async (file, args, opts) => {
    calls.push({ file, args: [...args], opts });
    if (file === "npm") { if (npmOk) v = Math.min(v + 1, versions.length - 1); return npmOk ? { ok: true, stdout: "" } : { ok: false, stderr: "EACCES permission denied" }; }
    if (args[0] === "--version") return { ok: true, stdout: versions[v] };
    return { ok: true, stdout: "  --print\n  --model\n  --output-format\n" };
  };
  return { impl, calls };
}

test("CLI auto-update: real persisted boolean (default false), Update Now via npm install -g <pkg>@latest, previousVersion + re-probe", async () => {
  const dataDir = tmp("cli");
  const ex = fakeExec();
  const npmExe = (id) => (id === "agy" ? null : `/opt/npm/bin/${id}`);
  const w = createCliWatcher({ dataDir, execImpl: ex.impl, resolveExePath: npmExe });
  assert.equal(w.autoUpdateEnabled, false);
  await w.probeCli("claude");
  assert.equal(w.status().claude.version, "1.0.0");

  // off: the background gate refuses, the timer tick does nothing at all
  assert.equal(w.canAutoUpdate("claude").allowed, false);
  const idle = await w.autoUpdateTick({ activeWorkerClis: () => new Set() });
  assert.equal(idle.ran, false);
  assert.equal(ex.calls.filter((c) => c.file === "npm").length, 0);
  assert.equal((await w.updateCli("claude", { activeWorkerClis: new Set() })).ok, false, "auto path refuses while off");

  // Update Now (forceManual) runs exactly the allowlisted argv through the injected (hidden) executor
  const r = await w.updateCli("claude", { forceManual: true, activeWorkerClis: new Set() });
  assert.equal(r.ok, true, JSON.stringify(r));
  const npm = ex.calls.find((c) => c.file === "npm");
  assert.deepEqual(npm.args, ["install", "-g", "@anthropic-ai/claude-code@latest"]);
  assert.ok(npm.opts.timeout > 0);
  assert.equal(r.previousVersion, "1.0.0");
  assert.equal(r.version, "1.1.0");
  assert.equal(r.changed, true);
  assert.equal(w.status().claude.version, "1.1.0", "re-probed after the update");

  // still blocked when pinned or a bee is busy, even for Update Now
  w.pinVersion("claude", "1.1.0");
  assert.match((await w.updateCli("claude", { forceManual: true })).reason, /pinned/);
  w.unpinVersion("claude");
  assert.match((await w.updateCli("claude", { forceManual: true, activeWorkerClis: new Set(["claude"]) })).reason, /bee is actively using/);
  assert.equal((await w.updateCli("agy", { forceManual: true })).ok, false, "CLIs without an npm package are never updated");

  // the toggle persists in cli_watcher_state.json
  w.setAutoUpdate(true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, "cli_watcher_state.json"), "utf8")).autoUpdateEnabled, true);
  assert.equal(createCliWatcher({ dataDir, execImpl: ex.impl }).autoUpdateEnabled, true);
  w.setAutoUpdate(false);
  assert.equal(createCliWatcher({ dataDir, execImpl: ex.impl }).autoUpdateEnabled, false);

  // a failed npm install is reported honestly
  const bad = fakeExec({ npmOk: false });
  const w2 = createCliWatcher({ dataDir: tmp("cli-bad"), execImpl: bad.impl, resolveExePath: npmExe });
  await w2.probeCli("codex");
  const f = await w2.updateCli("codex", { forceManual: true });
  assert.equal(f.ok, false);
  assert.match(f.reason, /EACCES/);
});

test("CLI auto-update timer: 6 h, unref'd, acts only when enabled, cleared on stop", async () => {
  assert.equal(AUTO_UPDATE_INTERVAL_MS, 6 * 3600_000);
  const w = createCliWatcher({ dataDir: tmp("cli-timer"), execImpl: fakeExec().impl });
  w.startAutoUpdateTimer({ activeWorkerClis: () => new Set() });
  assert.equal(w.autoTimerRunning, true);
  w.stopAutoUpdateTimer();
  assert.equal(w.autoTimerRunning, false);
  const cw = src("server/cli_watcher.mjs");
  assert.match(cw, /const defaultExec = \(file, args, opts\) => execHiddenAsync\(file, args, opts\);/);
  assert.match(cw, /autoTimer\.unref\?\.\(\);/);
  assert.match(src("server/v2_routes.mjs"), /stopAutoUpdateTimer\(\)/);
});

test("CLI auto-update routes + UI: status / config toggle, Check Now, Update Now (409 when refused), Pin / Unpin", async () => {
  const dataDir = tmp("cli-routes");
  const store = fakeStore();
  store.state.workers.push({ id: "w1", provider: "claude", status: "working" });
  const { v2, call } = router({ dataDir, store, orchestrator: null });
  try {
    const st = await call("GET", "/api/v2/cli-watcher/status");
    assert.equal(st.status, 200);
    assert.equal(st.json.autoUpdateEnabled, false);
    assert.ok("autoCheckScheduled" in st.json);
    const on = await call("POST", "/api/v2/cli-watcher/config", { autoUpdateEnabled: true });
    assert.equal(on.json.autoUpdateEnabled, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, "cli_watcher_state.json"), "utf8")).autoUpdateEnabled, true);
    assert.equal((await call("POST", "/api/v2/cli-watcher/config", { autoUpdateEnabled: "yes" })).status, 400);
    const pin = await call("POST", "/api/v2/cli-watcher/claude/pin", { version: "1.2.3" });
    assert.equal(pin.json.pinnedVersion, "1.2.3");
    const refused = await call("POST", "/api/v2/cli-watcher/claude/update", {});
    assert.equal(refused.status, 409, "pinned CLIs are never updated");
    assert.equal((await call("POST", "/api/v2/cli-watcher/claude/pin", { unpin: true })).json.pinnedVersion, null);
    const busy = await call("POST", "/api/v2/cli-watcher/claude/update", {});
    assert.equal(busy.status, 409, "a bee is using claude right now");
    assert.match(busy.json.error, /bee is actively using/);
    await call("POST", "/api/v2/cli-watcher/config", { autoUpdateEnabled: false });
  } finally { await v2.close(); }
  assert.ok(activeCliIdsFromWorkers([{ provider: "claude", status: "working" }]).has("claude"));

  const html = cliWatcherHtml({ autoUpdateEnabled: true, clis: { claude: { label: "Claude CLI", version: "1.0.0", latestVersion: "1.1.0", updatable: true, pinnedVersion: null }, codex: { label: "Codex CLI", version: "2.0.0", pinnedVersion: "2.0.0", updatable: true } } }, esc);
  assert.match(html, /^<div[^>]*>CLI auto-update <span/);
  for (const attr of ["data-v2o-cli-auto", "data-v2o-cli-check", "data-v2o-cli-update", "data-v2o-cli-pin", "data-v2o-cli-unpin"]) assert.ok(html.includes(attr), attr);
  assert.match(html, /data-v2o-cli-auto[^>]*checked/);
  assert.ok(V2_OPTIONS_ROUTES.cliConfig, "the options panel knows the config route");
});
