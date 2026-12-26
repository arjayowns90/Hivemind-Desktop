// v1.2.1 Scheduled Tasks / Automations: computeNextRun, persistence + CRUD + Run Now + SSE, protocol obedience,
// once auto-disable, and the 14-panel dock / Scheduled panel static wiring.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { computeNextRun, createScheduler, templates } from "../server/scheduler.mjs";
import { startServer } from "../server/index.mjs";
import * as F from "../web/flex_tree.js";
import * as SP from "../web/scheduled_panel.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const local = (y, mo, d, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi, 0, 0).getTime();
const MIN = 60_000;

test("computeNextRun: once / interval / daily / weekly / cron", () => {
  const from = local(2026, 3, 4, 10, 30); // Wednesday 2026-03-04 10:30 local
  assert.equal(new Date(from).getDay(), 3);
  // once
  const future = new Date(from + 90 * MIN).toISOString();
  assert.equal(computeNextRun({ kind: "once", runAt: future }, from), from + 90 * MIN);
  assert.equal(computeNextRun({ kind: "once", runAt: new Date(from - MIN).toISOString() }, from), null);
  assert.equal(computeNextRun({ kind: "once", runAt: new Date(from).toISOString() }, from), null, "strictly after");
  assert.throws(() => computeNextRun({ kind: "once", runAt: "not a date" }, from), /valid run date/);
  // interval
  assert.equal(computeNextRun({ kind: "interval", everyMinutes: 5 }, from), from + 5 * MIN);
  assert.equal(computeNextRun({ kind: "interval", everyMinutes: 10080 }, from), from + 10080 * MIN);
  for (const bad of [4, 10081, 7.5, "30", null]) assert.throws(() => computeNextRun({ kind: "interval", everyMinutes: bad }, from), /Interval/);
  // daily
  assert.equal(computeNextRun({ kind: "daily", timeHHMM: "11:00" }, from), local(2026, 3, 4, 11, 0));
  assert.equal(computeNextRun({ kind: "daily", timeHHMM: "10:30" }, from), local(2026, 3, 5, 10, 30), "same minute -> tomorrow");
  assert.equal(computeNextRun({ kind: "daily", timeHHMM: "09:00" }, from), local(2026, 3, 5, 9, 0));
  assert.throws(() => computeNextRun({ kind: "daily", timeHHMM: "25:00" }, from), /HH:MM/);
  // weekly (Sun = 0)
  assert.equal(computeNextRun({ kind: "weekly", dayOfWeek: 5, timeHHMM: "09:00" }, from), local(2026, 3, 6, 9, 0));
  assert.equal(computeNextRun({ kind: "weekly", dayOfWeek: 3, timeHHMM: "12:00" }, from), local(2026, 3, 4, 12, 0), "later today");
  assert.equal(computeNextRun({ kind: "weekly", dayOfWeek: 3, timeHHMM: "08:00" }, from), local(2026, 3, 11, 8, 0), "earlier today -> next week");
  assert.equal(computeNextRun({ kind: "weekly", dayOfWeek: 1, timeHHMM: "09:00" }, from), local(2026, 3, 9, 9, 0));
  assert.throws(() => computeNextRun({ kind: "weekly", dayOfWeek: 7, timeHHMM: "09:00" }, from), /Weekday/);
  // cron
  assert.equal(computeNextRun({ kind: "cron", cron: "*/15 * * * *" }, from), local(2026, 3, 4, 10, 45));
  assert.equal(computeNextRun({ kind: "cron", cron: "0 9 * * 1-5" }, from), local(2026, 3, 5, 9, 0));
  assert.equal(computeNextRun({ kind: "cron", cron: "0 9 * * 6,0" }, from), local(2026, 3, 7, 9, 0));
  assert.equal(computeNextRun({ kind: "cron", cron: "30 2 1 * *" }, from), local(2026, 4, 1, 2, 30));
  assert.equal(computeNextRun({ kind: "cron", cron: "0 0 1 1 *" }, from), local(2027, 1, 1, 0, 0));
  assert.equal(computeNextRun({ kind: "cron", cron: "0 12 * * 7" }, from), local(2026, 3, 8, 12, 0), "7 = Sunday");
  assert.equal(computeNextRun({ kind: "cron", cron: "0 0 30 2 *" }, from), null, "impossible date -> no run within 366 days");
  for (const bad of ["* * * *", "60 * * * *", "* 24 * * *", "*/0 * * * *", "5-1 * * * *", "a b c d e", "* * 0 * *", ""]) {
    assert.throws(() => computeNextRun({ kind: "cron", cron: bad }, from), /cron|Cron/i, bad);
  }
  assert.throws(() => computeNextRun({ kind: "hourly" }, from), /Unknown schedule/);
});

test("scheduler unit: persistence, history cap, protocol skip, once auto-disable", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-sched-unit-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = local(2026, 3, 4, 10, 0);
  let protocol = "normal";
  const threads = []; const messages = []; const sent = []; const events = [];
  const store = {
    state: { threads },
    getProtocol: () => protocol,
    getProject: (id) => (id === "p1" ? { id } : null),
    addThread: ({ projectId, title }) => { const th = { id: `thr_${threads.length + 1}`, projectId: projectId || null, title }; threads.push(th); return th; },
    updateThread: (id, patch) => Object.assign(threads.find((x) => x.id === id), patch),
    setPermission: (id, mode) => Object.assign(threads.find((x) => x.id === id), { permissionMode: mode === "inherit" ? null : mode }),
    addMessage: (threadId, m) => messages.push({ threadId, ...m }),
  };
  const orchestrator = { handleMessage: async (id, text, opts) => { sent.push({ id, text, opts }); return { ok: true }; } };
  const mk = () => createScheduler({ store, dataDir: dir, orchestrator, emit: (type, d) => events.push([type, d]), clock: () => now });
  const s = mk();
  assert.throws(() => s.create({ title: " ", prompt: "x", schedule: { kind: "interval", everyMinutes: 5 } }), /title/);
  assert.throws(() => s.create({ title: "x", prompt: "x", schedule: { kind: "interval", everyMinutes: 5 }, target: "/zz" }), /target/);
  assert.throws(() => s.create({ title: "x", prompt: "x", schedule: { kind: "interval", everyMinutes: 5 }, permissionMode: "yolo" }), /permission/);
  assert.throws(() => s.create({ title: "x", prompt: "x", schedule: { kind: "interval", everyMinutes: 5 }, projectId: "nope" }), /project/);
  assert.throws(() => s.create({ title: "x", prompt: "x", schedule: { kind: "once", runAt: new Date(now - MIN).toISOString() } }), /upcoming/);
  assert.throws(() => s.create({ title: "x", prompt: "x", schedule: { kind: "cron", cron: "bad" } }), /cron/i);
  assert.equal(s.list().length, 0);

  const rec = s.create({ title: "Sweep", prompt: "run tests", schedule: { kind: "interval", everyMinutes: 30 }, target: "/a", projectId: "p1", permissionMode: "readonly" });
  const once = s.create({ title: "One", prompt: "once only", schedule: { kind: "once", runAt: new Date(now + 10 * MIN).toISOString() } });
  assert.equal(rec.nextRunAt, now + 30 * MIN);
  assert.equal(once.nextRunAt, now + 10 * MIN);
  // atomic JSON persistence, reloaded by a fresh scheduler
  const file = path.join(dir, "scheduled_tasks.json");
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).length, 2);
  assert.equal(mk().list().length, 2);

  // nothing due yet
  await s.tick(); assert.equal(sent.length, 0);

  // wind_down / end_now: skipped, recurring advanced, never dispatched
  for (const p of ["wind_down", "end_now"]) {
    protocol = p; now += 31 * MIN;
    await s.tick();
    const r = s.list().find((x) => x.id === rec.id);
    assert.equal(sent.length, 0, p);
    assert.equal(r.lastStatus, "skipped"); assert.equal(r.history.at(-1).reason, "protocol paused");
    assert.ok(r.nextRunAt > now && r.enabled, "recurring task advanced");
    assert.equal(r.runCount, 0);
  }
  assert.equal(s.list().find((x) => x.id === once.id).enabled, false, "a once task skipped by the protocol is used up");

  // normal protocol: dispatch through the orchestrator on a tagged thread with the permission + target applied
  protocol = "normal"; now += 31 * MIN;
  await s.tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, "/a run tests");
  const th = threads.find((x) => x.id === sent[0].id);
  assert.equal(th.scheduledTaskId, rec.id); assert.equal(th.permissionMode, "readonly"); assert.equal(th.projectId, "p1");
  assert.deepEqual(messages.at(-1), { threadId: th.id, role: "user", text: "/a run tests" });
  let r = s.list().find((x) => x.id === rec.id);
  assert.equal(r.lastStatus, "done"); assert.equal(r.lastThreadId, th.id); assert.equal(r.runCount, 1);
  // the same thread is reused on the next run
  await s.run(rec.id);
  assert.equal(sent[1].id, th.id);

  // once: runs once then auto-disables
  const once2 = s.create({ title: "One more", prompt: "go", schedule: { kind: "once", runAt: new Date(now + 5 * MIN).toISOString() } });
  now += 6 * MIN;
  await s.tick();
  const o = s.list().find((x) => x.id === once2.id);
  assert.equal(o.enabled, false); assert.equal(o.nextRunAt, null); assert.equal(o.runCount, 1);
  const before = sent.length; now += 60 * MIN; await s.tick();
  assert.equal(sent.filter((x) => x.text === "go").length, 1, "never runs twice");
  assert.ok(sent.length >= before);

  // failures are recorded, not thrown
  orchestrator.handleMessage = async () => { throw new Error("Resolve the pending plan first"); };
  r = await s.run(rec.id);
  assert.equal(r.lastStatus, "failed"); assert.match(r.lastError, /pending plan/);

  // overlapping runs of one task are refused; edits wait until it finishes
  let release; orchestrator.handleMessage = () => new Promise((res) => { release = res; });
  const p1 = s.run(rec.id);
  await assert.rejects(s.run(rec.id), /running/);
  assert.throws(() => s.update(rec.id, { title: "x" }), /running/);
  assert.equal(s.list().find((x) => x.id === rec.id).running, true);
  await new Promise((res) => setImmediate(res));
  release({ ok: true }); await p1;

  // history is capped at 20
  orchestrator.handleMessage = async () => ({ ok: true });
  for (let i = 0; i < 25; i++) await s.run(rec.id);
  assert.equal(s.list().find((x) => x.id === rec.id).history.length, 20);
  assert.ok(events.some(([type]) => type === "scheduled_update"));

  // a corrupt file never crashes start-up
  fs.writeFileSync(file, "{not json");
  assert.deepEqual(mk().list(), []);
});

test("scheduled HTTP API: token, CRUD, Run Now, SSE, protocol obedience", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-sched-api-"));
  let now = Date.now();
  const calls = [];
  const providers = Object.fromEntries(["codex", "fable"].map((id) => [id, { id, available: true, tier: "flagship", defaultPrio: "burn",
    queenOnly: id === "fable", capabilities: id === "fable" ? ["queen", "review"] : ["code"] }]));
  const app = await startServer({
    port: 0, dataDir: path.join(root, "state"), swarmStatePath: path.join(root, "board.json"), homeDir: root, accessToken: "sched-test-token",
    schedulerClock: () => now, startScheduler: false,
    telemetryPaths: Object.fromEntries(["claudeRl", "fableRl", "codexRl", "codexSessions", "ownClaudeRl", "ownFableRl"].map((k) => [k, path.join(root, "no-telemetry", k)])),
    guardOptions: { launchStaggerMs: 0 },
    discover: async () => ({ clis: {}, local: {}, providers }),
    agyRunner: async () => ({ ok: false, providers: {}, buckets: {} }),
    hardwareOptions: { probe: async () => ({}), freemem: () => 32 * 1024 ** 3, gpuLiveProbe: async () => null },
    runners: { startRun(opts) { calls.push(opts); return { runId: String(calls.length), promise: Promise.resolve({ ok: true, text: "REPLY_TO_USER:\nAll good.\nDISPATCH_PLAN:\n[]", steps: [] }) }; } },
  });
  let ac = null;
  t.after(async () => { try { ac?.abort(); } catch {} await app.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const H = { "content-type": "application/json", "x-hivemind-token": "sched-test-token" };
  const call = async (method, url, body) => {
    const res = await fetch(app.url + url, { method, headers: H, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, data: await res.json() };
  };
  // token protected
  assert.equal((await fetch(app.url + "/api/scheduled")).status, 401);

  // SSE listener
  ac = new AbortController();
  const sse = await fetch(`${app.url}/api/events?token=sched-test-token`, { signal: ac.signal });
  let buf = ""; const reader = sse.body.getReader(); const dec = new TextDecoder();
  (async () => { try { for (;;) { const { value, done } = await reader.read(); if (done) break; buf += dec.decode(value); } } catch { /* aborted */ } })();
  const waitFor = async (fn, ms = 5000) => { const s0 = Date.now(); while (!fn()) { if (Date.now() - s0 > ms) throw new Error("timeout"); await new Promise((r) => setTimeout(r, 20)); } };
  const sseCount = () => (buf.match(/event: scheduled_update/g) || []).length;

  let r = await call("GET", "/api/scheduled");
  assert.equal(r.status, 200); assert.deepEqual(r.data.tasks, []);
  assert.equal(r.data.templates.length, 6);
  assert.deepEqual(r.data.templates.map((x) => x.title), ["Daily Repo Digest", "Dependency & Security Check", "Nightly Test Sweep", "PR & Branch Cleanup", "Docs & README Drift", "Quota Reset Resume"]);
  for (const tpl of templates) assert.ok(computeNextRun(tpl.schedule, now) > now, tpl.title);

  // validation
  assert.equal((await call("POST", "/api/scheduled", { title: "x", prompt: "y", schedule: { kind: "cron", cron: "99 * * * *" } })).status, 400);
  assert.equal((await call("POST", "/api/scheduled", { title: "", prompt: "y", schedule: { kind: "daily", timeHHMM: "09:00" } })).status, 400);
  assert.equal((await call("POST", "/api/scheduled", { title: "x", prompt: "y", schedule: { kind: "daily", timeHHMM: "09:00" }, target: "/x" })).status, 400);
  assert.equal((await call("POST", "/api/scheduled", { title: "x", prompt: "y", schedule: { kind: "daily", timeHHMM: "09:00" }, permissionMode: "root" })).status, 400);

  // create
  const n0 = sseCount();
  r = await call("POST", "/api/scheduled", { title: "Digest", prompt: "Summarize the repo", schedule: { kind: "daily", timeHHMM: "09:00" }, target: "/a", permissionMode: "readonly" });
  assert.equal(r.status, 201);
  const task = r.data;
  assert.ok(task.id && task.enabled && task.nextRunAt > now);
  await waitFor(() => sseCount() > n0);
  assert.ok(fs.existsSync(path.join(root, "state", "scheduled_tasks.json")));

  // update (pause, rename, reschedule)
  r = await call("POST", `/api/scheduled/${task.id}`, { enabled: false, title: "Morning Digest" });
  assert.equal(r.status, 200); assert.equal(r.data.enabled, false); assert.equal(r.data.nextRunAt, null); assert.equal(r.data.title, "Morning Digest");
  r = await call("POST", `/api/scheduled/${task.id}`, { enabled: true, schedule: { kind: "interval", everyMinutes: 15 } });
  assert.equal(r.data.nextRunAt, now + 15 * MIN);
  assert.equal((await call("POST", "/api/scheduled/missing", { enabled: true })).status, 404);

  // Run Now -> Queen Bee via orchestrator.handleMessage on a tagged thread
  const n1 = sseCount();
  r = await call("POST", `/api/scheduled/${task.id}/run`, {});
  assert.equal(r.status, 202);
  await waitFor(() => app.scheduler.list().find((x) => x.id === task.id).runCount === 1);
  let cur = app.scheduler.list().find((x) => x.id === task.id);
  assert.equal(cur.lastStatus, "done");
  const th = app.store.getThread(cur.lastThreadId);
  assert.equal(th.scheduledTaskId, task.id); assert.equal(th.permissionMode, "readonly");
  assert.ok(app.store.getMessages(th.id).some((m) => m.role === "user" && m.text === "/a Summarize the repo"));
  assert.ok(calls.length >= 1, "the Queen Bee runner was invoked");
  await waitFor(() => sseCount() >= n1 + 2);
  assert.equal((await call("POST", "/api/scheduled/missing/run", {})).status, 404);

  // Run Now obeys END NOW / WIND DOWN
  for (const p of ["wind_down", "end_now"]) {
    app.store.setProtocol(p);
    const before = calls.length;
    r = await call("POST", `/api/scheduled/${task.id}/run`, {});
    assert.equal(r.status, 202);
    await waitFor(() => app.scheduler.list().find((x) => x.id === task.id).history.length === (p === "wind_down" ? 2 : 3));
    cur = app.scheduler.list().find((x) => x.id === task.id);
    assert.equal(cur.lastStatus, "skipped", p); assert.equal(calls.length, before, `${p}: nothing dispatched`);
  }
  // the tick loop obeys it too
  now += 16 * MIN;
  await app.scheduler.tick();
  cur = app.scheduler.list().find((x) => x.id === task.id);
  assert.equal(cur.lastStatus, "skipped"); assert.ok(cur.nextRunAt > now); assert.equal(cur.runCount, 1);
  app.store.setProtocol("normal");

  // persisted across a restart
  const raw = JSON.parse(fs.readFileSync(path.join(root, "state", "scheduled_tasks.json"), "utf8"));
  assert.equal(raw[0].title, "Morning Digest"); assert.equal(raw[0].history.length, 4);

  // delete
  r = await call("DELETE", `/api/scheduled/${task.id}`);
  assert.equal(r.status, 200);
  assert.deepEqual((await call("GET", "/api/scheduled")).data.tasks, []);
  assert.equal((await call("DELETE", `/api/scheduled/${task.id}`)).status, 404);
});

test("dock: Scheduled is a fixed panel (14 since v1.2.22 added Browser) and a center-stage tab", () => {
  assert.equal(F.PANEL_IDS.length, 17);
  assert.ok(F.PANEL_IDS.includes("scheduled"));
  assert.equal(F.PANEL_TITLES.scheduled, "Scheduled");
  assert.deepEqual(F.STAGE_PANELS, ["chat", "plan", "diffs", "terminal", "browser", "board", "arcade", "scheduled", "sketch", "media"]);
  for (const name of F.BUILTIN_PROFILE_NAMES) {
    const tree = F.builtinTree(name);
    assert.ok(F.hasPanel(tree, "scheduled"), name);
    assert.ok(F.findTabs(tree, "scheduled").node.panels.includes("chat"), `${name}: Scheduled shares the Chat stack`);
  }
  const def = F.builtinTree(F.DEFAULT_PROFILE);
  assert.equal(F.isMergedStage(F.findTabs(def, "scheduled").node), true, "stacked with the other stage panels");
  // a saved layout from before v1.2.1 (13 panels) still validates
  const old = F.tabsNode(["chat", "diffs", "terminal", "board", "arcade"]);
  assert.doesNotThrow(() => F.validateTree(old));
});

test("Scheduled panel: static wiring + pure helpers", () => {
  const html = fs.readFileSync(path.join(ROOT, "web/index.html"), "utf8");
  const app = fs.readFileSync(path.join(ROOT, "web/app.js"), "utf8");
  const panel = fs.readFileSync(path.join(ROOT, "web/scheduled_panel.js"), "utf8");
  const css = fs.readFileSync(path.join(ROOT, "web/styles.css"), "utf8");
  const tabs = html.slice(html.indexOf('id="tabs"'), html.indexOf("</nav>", html.indexOf('id="tabs"')));
  assert.match(tabs, /data-tab="scheduled" data-tip="Scheduled — recurring &amp; one-shot automated tasks"><svg><use href="#i-calcheck"\/><\/svg><span class="lbl">Scheduled<\/span>/);
  assert.match(html, /<symbol id="i-calcheck"/);
  assert.match(html, /data-panel="scheduled" id="view-scheduled"/);
  assert.match(app, /import \{ createScheduledPanel \} from "\.\/scheduled_panel\.js"/);
  assert.match(app, /createScheduledPanel\(\$\("#view-scheduled"\)/);
  assert.match(app, /on\("scheduled_update"/);
  assert.match(app, /id === "scheduled"\) scheduled\.refresh\(\)/);
  for (const s of ["+ New task", "Schedule a task", "Hivemind can run recurring or one-shot checks automatically while open.", "Run Now", "Open Thread", "Recent runs", "/api/scheduled"]) assert.ok(panel.includes(s), s);
  assert.match(css, /\.dock-pane\[data-narrow\] \.sched \{ flex-direction: column/);
  assert.match(css, /\.dock-pane\[data-narrow\] \.sched-templates \{ grid-template-columns: minmax\(0, 1fr\)/);

  assert.equal(SP.STARTER_TEMPLATES.length, 6);
  assert.deepEqual(SP.STARTER_TEMPLATES.map((x) => [x.title, x.prompt]), templates.map((x) => [x.title, x.prompt]), "client fallback mirrors the server");
  assert.deepEqual(SP.SCHEDULE_KINDS.map((k) => SP.KIND_LABELS[k]), ["Once", "Interval", "Daily", "Weekly", "Cron"]);
  assert.deepEqual(SP.PERMISSIONS.map((p) => p[1]), ["Inherit", "Read-Only", "Request Review", "Turbo"]);
  assert.deepEqual(SP.TARGETS.map((x) => x[0]), ["", "/g", "/o", "/a", "/f", "/n", "/q", "/c", "/l"]);
  assert.equal(SP.cadenceLabel({ kind: "daily", timeHHMM: "09:00" }), "Daily at 09:00");
  assert.equal(SP.cadenceLabel({ kind: "weekly", dayOfWeek: 3, timeHHMM: "08:30" }), "Wednesdays at 08:30");
  assert.equal(SP.cadenceLabel({ kind: "interval", everyMinutes: 240 }), "Every 4 h");
  assert.equal(SP.cadenceLabel({ kind: "interval", everyMinutes: 45 }), "Every 45 min");
  assert.equal(SP.cadenceLabel({ kind: "cron", cron: "0 9 * * 1-5" }), "Cron 0 9 * * 1-5");
  const d = SP.draftFromTemplate(SP.STARTER_TEMPLATES[1], "p1");
  assert.equal(d.kind, "weekly"); assert.equal(d.projectId, "p1"); assert.equal(d.permissionMode, "inherit");
  assert.deepEqual(SP.scheduleFromForm(d), { kind: "weekly", dayOfWeek: 1, timeHHMM: "09:00" });
  assert.deepEqual(SP.scheduleFromForm({ ...d, kind: "interval", everyMinutes: "30" }), { kind: "interval", everyMinutes: 30 });
  assert.deepEqual(SP.scheduleFromForm({ ...d, kind: "cron", cron: " 0 9 * * * " }), { kind: "cron", cron: "0 9 * * *" });
  const at = SP.scheduleFromForm({ ...d, kind: "once", runAt: "2027-01-02T03:04" });
  assert.equal(Date.parse(at.runAt), local(2027, 1, 2, 3, 4));
});
