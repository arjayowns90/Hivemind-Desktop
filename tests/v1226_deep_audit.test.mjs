// v1.2.26 Round 1 deep trial-and-error audit: regression + stress tests for every bug fixed in this round.
//  A. Project folder security: extraFolders / project path / plannedPath can never point at credential, system, root or
//     Hivemind data folders, and plannedPath can never be an arbitrary existing file (was: write-anywhere via Plan save)
//  B. Plan panel data safety: optimistic-concurrency save / toggle (409), no cross-project save after a project switch
//  C. Orchestrator races: choice answer during a pending plan, permission retry while busy, END NOW holds queues,
//     Stop / new message / edit-resend clear quotaPaused, resilient quota auto-resume, Direct mode folder grants
//  D. Runners / keystore: phantom "claude-queued" runs, broader credential scrubbing, stored OpenAI key scrubbed
//  E. Built-in browser: CDP socket drop recovery (no orphaned Chrome), trailing-dot localhost interception
//  F. Settings: capabilityDefaultsPatch merge (stale Settings window can't erase "Remember my choice")
//  G. Small UI / shell fixes (choice card stale selection, extra-folder submit, tray notify flag, spark wake churn)
// Every test uses isolated temp { dataDir, swarmStatePath }; nothing touches %APPDATA% or ~/.gemini. Fully headless.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";

import { StateStore, sensitiveFolderReason, savePlannedText, togglePlannedLine } from "../server/state_store.mjs";
import { Orchestrator } from "../server/orchestrator.mjs";
import { startServer } from "../server/index.mjs";
import { scrubWorkerText } from "../server/keystore.mjs";
import * as realRunners from "../server/runners.mjs";
import { createBrowserEngine, blockedRequestPatterns } from "../server/browser_engine.mjs";
import { extractYoutubeUrls } from "../server/capabilities.mjs";
import { buildRouterState } from "../server/router.mjs";
import { createPlanPanel } from "../web/plan_panel.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cleanup = [];
after(() => { for (const d of cleanup) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } } });
const tmpDir = (prefix = "hmd-v1226-") => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); cleanup.push(d); return d; };
// project / extra folders outside AppData (cleanPermissionPath blocks AppData on Windows, like the parity suite)
const wsDir = (prefix = "hmd-v1226-ws-") => { const d = fs.mkdtempSync(path.join(ROOT, prefix)); cleanup.push(d); return d; };
const makeStore = (dir = tmpDir()) => new StateStore({ dataDir: path.join(dir, "data"), swarmStatePath: path.join(dir, "swarm_state.json") });
async function waitFor(fn, { timeout = 5000, step = 10, what = "condition" } = {}) {
  const t0 = Date.now();
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > timeout) throw new Error(`timed out waiting for ${what}`); await sleep(step); }
}

function makeFakeRunners(handler = () => ({ ok: true, code: 0, text: "REPLY_TO_USER:\nok\nDISPATCH_PLAN:\n[]", steps: [] })) {
  let seq = 0; const calls = [];
  return {
    calls,
    startRun(opts) { calls.push(opts); const runId = `run_${++seq}`; return { runId, pid: 1000 + seq, promise: Promise.resolve().then(() => handler(opts)) }; },
    stopRun: async () => ({ ok: true }),
    scrubSecrets: (s) => s,
  };
}
const routerStateFor = (store) => async () => ({
  protocol: store.getProtocol(), activeCount: 0, order: ["claude", "fable"], telemetry: { providers: {} },
  providers: {
    fable: { id: "fable", label: "Queen", runner: "claude", tier: "flagship", available: true, enabled: true, prio: "normal", capabilities: ["code", "review"], weeklyPct: 5, fiveHPct: 5, queenOnly: true },
    claude: { id: "claude", label: "Claude", runner: "claude", tier: "flagship", available: true, enabled: true, prio: "normal", capabilities: ["code", "fix", "build", "test", "review"], weeklyPct: 10, fiveHPct: 10 },
  },
});
const makeOrch = (store, runners = makeFakeRunners(), extra = {}) => new Orchestrator({ store, getRouterState: routerStateFor(store), runners, emit: () => {}, launchStaggerMs: 0, ...extra });

// =================================================================================== A. project folder security
describe("A. project folders: extraFolders / project path / plannedPath can't reach credential, system or data folders", () => {
  test("sensitiveFolderReason blocks roots, system folders, credential folders, the dataDir and (extra) the home folder", () => {
    const dataDir = path.join(os.tmpdir(), "hmd-fake-data");
    const root = path.parse(process.cwd()).root;
    assert.match(sensitiveFolderReason(root, { dataDir }), /root/);
    if (process.platform === "win32") {
      assert.match(sensitiveFolderReason("C:\\Windows", {}), /system/);
      assert.match(sensitiveFolderReason("C:\\Windows\\System32\\drivers", { env: { SystemRoot: "C:\\Windows" } }), /system/);
      assert.match(sensitiveFolderReason("C:\\Program Files", {}), /system/);
      assert.match(sensitiveFolderReason("C:\\ProgramData", {}), /system/);
      assert.match(sensitiveFolderReason(path.join(os.tmpdir(), "u", "AppData", "Roaming", "Microsoft", "Credentials"), { home: null }), /credential/);
      assert.equal(sensitiveFolderReason(path.join(os.tmpdir(), "code", "windows"), { home: null }), null, "a folder merely NAMED like a system folder deeper down is fine");
    } else {
      assert.match(sensitiveFolderReason("/etc", {}), /system/);
    }
    for (const seg of [".ssh", ".aws", ".gnupg", ".kube", ".gemini", ".azure", ".docker"]) {
      assert.match(sensitiveFolderReason(path.join(os.tmpdir(), "x", seg), { home: null }), /credential/, seg);
      assert.match(sensitiveFolderReason(path.join(os.tmpdir(), "x", seg, "sub"), { home: null }), /credential/, `${seg}/sub`);
    }
    assert.match(sensitiveFolderReason(dataDir, { dataDir, home: null }), /data folder/);
    assert.match(sensitiveFolderReason(path.join(dataDir, "attachments"), { dataDir, home: null }), /data folder/);
    assert.match(sensitiveFolderReason(path.dirname(dataDir), { dataDir, home: null, extra: true }), /data folder/, "an extra folder may not be a parent of the dataDir");
    assert.equal(sensitiveFolderReason(path.dirname(dataDir), { dataDir, home: null }), null, "a main project folder may contain it (e.g. the home folder)");
    const home = path.join(os.tmpdir(), "hmd-fake-home");
    assert.match(sensitiveFolderReason(home, { home, extra: true }), /home/);
    assert.equal(sensitiveFolderReason(home, { home, extra: false }), null, "a main project folder may still be the home folder (pre-existing behaviour)");
    assert.equal(sensitiveFolderReason(path.join(home, "code", "app"), { home, extra: true }), null);
  });

  test("store.updateProject / addProject refuse credential + data folders and any non-.md / out-of-project plannedPath", () => {
    const dir = tmpDir();
    const store = makeStore(dir);
    const main = wsDir(); const notes = wsDir();
    fs.writeFileSync(path.join(notes, "planned.md"), "## W\n- [ ] a\n");
    fs.writeFileSync(path.join(main, "notes.txt"), "x");
    const sshLike = path.join(main, "deep", ".ssh"); fs.mkdirSync(sshLike, { recursive: true });
    const proj = store.addProject({ name: "P", path: main });
    // extra folders
    assert.throws(() => store.updateProject(proj.id, { extraFolders: [store.dataDir] }), /not allowed \(Hivemind's own data folder\)/);
    assert.throws(() => store.updateProject(proj.id, { extraFolders: [sshLike] }), /credential folder/);
    assert.throws(() => store.updateProject(proj.id, { extraFolders: [path.parse(main).root] }), /root/);
    assert.equal(store.getProject(proj.id).extraFolders, undefined, "a rejected patch changes nothing");
    // plannedPath: arbitrary existing files are refused (state.json, a .txt, a .md outside the project)
    assert.throws(() => store.updateProject(proj.id, { plannedPath: store.statePath }), /Markdown|inside the project/);
    assert.throws(() => store.updateProject(proj.id, { plannedPath: path.join(main, "notes.txt") }), /Markdown/);
    assert.throws(() => store.updateProject(proj.id, { plannedPath: path.join(notes, "planned.md") }), /inside the project folder or one of its extra folders/);
    assert.throws(() => store.updateProject(proj.id, { plannedPath: main }), /existing \.md file/);
    assert.throws(() => store.updateProject(proj.id, { plannedPath: { evil: true } }), /existing \.md file/);
    // ... but a .md inside a (new) extra folder is accepted in the same patch
    const up = store.updateProject(proj.id, { extraFolders: [notes], plannedPath: path.join(notes, "planned.md") });
    assert.equal(up.plannedPath, path.join(path.resolve(notes), "planned.md"));
    // removing that extra folder forgets the plan file it held (it is no longer a granted folder)
    assert.equal(store.updateProject(proj.id, { extraFolders: [] }).plannedPath, null);
    // addProject validates too
    assert.throws(() => store.addProject({ name: "Data", path: store.dataDir }), /data folder/);
    assert.throws(() => store.addProject({ name: "Root", path: path.parse(main).root }), /root/);
    const other = wsDir();
    assert.throws(() => store.addProject({ name: "X", path: other, plannedPath: store.statePath }), /plannedPath/);
    assert.equal(store.state.projects.length, 1, "no half-added project");
  });

  test("HTTP: POST /api/projects + PATCH reject a hostile plannedPath / extraFolders; a legacy bad plannedPath is never read or overwritten", async () => {
    const dir = tmpDir();
    const secretDir = wsDir(); const secret = path.join(secretDir, "victim.md"); fs.writeFileSync(secret, "TOP SECRET\n- [ ] x\n");
    const main = wsDir();
    const srv = await startServer({ dataDir: path.join(dir, "data"), swarmStatePath: path.join(dir, "swarm.json"), port: 0, accessToken: "tok", liveSyncOptions: false, startScheduler: false, homeDir: dir, runners: makeFakeRunners() });
    try {
      const call = (p, body, method = "POST") => fetch(`${srv.url}${p}`, { method, headers: { "content-type": "application/json", "x-hivemind-token": "tok" }, ...(body ? { body: JSON.stringify(body) } : {}) });
      assert.equal((await call("/api/projects", { name: "Evil", path: main, plannedPath: path.join(srv.store.dataDir, "state.json") })).status, 400);
      const created = await call("/api/projects", { name: "Main", path: main });
      assert.equal(created.status, 201);
      const proj = await created.json();
      assert.equal((await call(`/api/projects/${proj.id}`, { extraFolders: [srv.store.dataDir] }, "PATCH")).status, 400);
      assert.equal((await call(`/api/projects/${proj.id}`, { plannedPath: secret }, "PATCH")).status, 400);
      // simulate a plannedPath persisted by an older build (outside every project folder)
      srv.store.getProject(proj.id).plannedPath = secret;
      srv.store.getProject(proj.id).extraFolders = [srv.store.dataDir];
      const g = await (await call(`/api/planned?projectId=${proj.id}`, null, "GET")).json();
      assert.doesNotMatch(String(g.raw), /TOP SECRET/, "a legacy out-of-project plannedPath is never read");
      const sv = await call("/api/planned/save", { projectId: proj.id, content: "## pwned\n- [ ] x\n" });
      assert.equal(sv.status, 200, "save goes to the project's own planned.md");
      assert.equal(fs.readFileSync(secret, "utf8"), "TOP SECRET\n- [ ] x\n", "the legacy target was NOT overwritten");
      assert.equal(fs.readFileSync(path.join(main, "planned.md"), "utf8"), "## pwned\n- [ ] x\n");
      assert.ok(!fs.existsSync(path.join(srv.store.dataDir, "planned.md")), "a legacy dataDir extra folder is ignored");
    } finally { await srv.close(); }
  });

  test("stress: 200 random hostile path shapes never get past normalizeExtraFolders", () => {
    const store = makeStore();
    const main = wsDir();
    const hostile = [store.dataDir, path.join(store.dataDir, "x"), path.dirname(store.dataDir), path.parse(main).root];
    for (const seg of [".ssh", ".aws", ".gemini", ".kube"]) { const d = path.join(main, `k${seg}`, seg); fs.mkdirSync(d, { recursive: true }); hostile.push(d, `${d}${path.sep}`, `  ${d}  `); }
    fs.mkdirSync(path.join(store.dataDir, "x"), { recursive: true });
    let rejected = 0;
    for (let i = 0; i < 200; i++) {
      const pick = hostile[i % hostile.length];
      try { store.normalizeExtraFolders([pick], main); } catch { rejected++; }
    }
    assert.equal(rejected, 200);
  });
});

// =================================================================================== B. plan panel data safety
describe("B. Plan panel: optimistic concurrency + no cross-project save", () => {
  test("savePlannedText refuses (409) when planned.md changed since the editor opened; CRLF-only differences are fine", () => {
    const d = tmpDir(); const f = path.join(d, "planned.md");
    fs.writeFileSync(f, "## W\r\n- [ ] a\r\n");
    assert.throws(() => savePlannedText(f, "mine", { expectedRaw: "## W\n- [ ] OLD\n" }), (e) => e.status === 409);
    assert.equal(fs.readFileSync(f, "utf8"), "## W\r\n- [ ] a\r\n", "untouched on conflict");
    assert.equal(savePlannedText(f, "mine\n", { expectedRaw: "## W\n- [ ] a\n" }).ok, true);
    assert.equal(fs.readFileSync(f, "utf8"), "mine\n");
    assert.equal(savePlannedText(f, "no check\n").ok, true, "callers without expectedRaw keep the old behaviour");
  });

  test("togglePlannedLine refuses (409) when a bee shifted the lines and the index now points at a different item", () => {
    const d = tmpDir(); const f = path.join(d, "planned.md");
    fs.writeFileSync(f, "## W\n- [ ] first\n- [ ] second\n");
    fs.writeFileSync(f, "## W\n- [ ] inserted by a bee\n- [ ] first\n- [ ] second\n"); // panel still shows line 1 = "first"
    assert.throws(() => togglePlannedLine(f, 1, true, { expectText: "first" }), (e) => e.status === 409);
    assert.doesNotMatch(fs.readFileSync(f, "utf8"), /\[x\]/);
    assert.equal(togglePlannedLine(f, 2, true, { expectText: "first" }).changed, true);
    assert.match(fs.readFileSync(f, "utf8"), /- \[x\] first/);
  });

  function fakeRoot() {
    const handlers = {}; let html = ""; let sets = 0;
    const ta = { id: "planRawTa", value: "" };
    const unesc = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
    return {
      get innerHTML() { return html; },
      set innerHTML(v) { html = v; sets++; const m = /<textarea[^>]*>([\s\S]*?)<\/textarea>/.exec(v); ta.value = m ? unesc(m[1]) : ""; },
      addEventListener(t, fn) { handlers[t] = fn; },
      querySelector(sel) { if (sel === "#planRawTa") return /planRawTa/.test(html) ? ta : null; return null; },
      fire: (type, target) => handlers[type]({ target, preventDefault() {} }),
      get sets() { return sets; }, ta,
    };
  }
  const target = (attr, dataset = {}) => ({ dataset, closest: (sel) => (sel.includes(attr) ? target(attr, dataset) : null) });
  const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  const planA = { exists: true, projectId: "A", projectName: "A", raw: "PROJECT A PLAN\n", waves: [{ title: "W", done: 0, total: 1, items: [{ line: 1, text: "a", done: false }] }], current: null };
  const planB = { exists: true, projectId: "B", projectName: "B", raw: "PROJECT B PLAN\n", waves: [{ title: "W", done: 0, total: 1, items: [{ line: 1, text: "b", done: false }] }], current: null };

  test("switching project while the Markdown editor is open never saves project A's text into project B", async () => {
    const root = fakeRoot(); const calls = [];
    let active = "A";
    const panel = createPlanPanel(root, { api: async (p, body) => { calls.push({ p, body }); return { ...planB, raw: body?.content ?? planB.raw }; }, getProjectId: () => active, esc });
    panel.render(planA);
    await root.fire("click", target("data-plan-mode", { planMode: "raw" }));
    assert.match(root.ta.value, /PROJECT A PLAN/);
    active = "B"; panel.render(planB); // sidebar project switch
    assert.doesNotMatch(root.innerHTML, /PROJECT A PLAN/, "editor closed / reset for the new project");
    await root.fire("click", target("data-plan-save")); // stale Save click / Ctrl+S
    const saves = calls.filter((c) => c.p === "/api/planned/save");
    assert.ok(!saves.some((c) => /PROJECT A PLAN/.test(c.body.content)), `A's plan must never be saved: ${JSON.stringify(saves)}`);
  });

  test("same-project live refresh keeps the textarea (no re-render); Save sends projectId + expectedRaw of the opened text", async () => {
    const root = fakeRoot(); const calls = [];
    const panel = createPlanPanel(root, { api: async (p, body) => { calls.push({ p, body }); return { ...planA, raw: body.content }; }, getProjectId: () => "A", esc });
    panel.render(planA);
    await root.fire("click", target("data-plan-mode", { planMode: "raw" }));
    const before = root.sets;
    panel.render({ ...planA, raw: "PROJECT A PLAN\n- [ ] bee added\n" }); // a bee finished -> loadPlanned()
    assert.equal(root.sets, before, "typing / caret / undo survive a live refresh");
    root.ta.value = "MY EDIT\n";
    await root.fire("click", target("data-plan-save"));
    const save = calls.find((c) => c.p === "/api/planned/save");
    assert.deepEqual(save.body, { projectId: "A", content: "MY EDIT\n", expectedRaw: "PROJECT A PLAN\n" });
  });

  test("checkbox toggle sends the item text for the server-side conflict check", async () => {
    const root = fakeRoot(); const calls = [];
    const panel = createPlanPanel(root, { api: async (p, body) => { calls.push({ p, body }); return planA; }, getProjectId: () => "A", esc });
    panel.render(planA);
    const cb = { checked: true, disabled: false, dataset: { planLine: "1" } };
    cb.closest = () => cb;
    await root.fire("change", cb);
    assert.deepEqual(calls[0], { p: "/api/planned/toggle", body: { projectId: "A", line: 1, done: true, text: "a" } });
  });
});

// =================================================================================== C. orchestrator races
describe("C. orchestrator: cards, queues, END NOW, quota pause, Direct folder grants", () => {
  test("a choice-card answer while a plan waits for approval is queued at the FRONT (was silently dropped)", () => {
    const store = makeStore(); const orch = makeOrch(store);
    const tid = store.addThread({ title: "t" }).id;
    orch.pause(tid, { items: [] });
    orch.messageQueues.set(tid, [orch.newQueueItem({ text: "older queued" })]);
    const card = orch.offerQuestions(tid, [{ question: "Which?", multiSelect: false, options: ["Alpha", "Beta"] }]);
    return orch.respondQuestions(tid, card.id, { answers: [{ selected: ["Beta"] }] }).then((r) => {
      assert.equal(r.status, "answered"); assert.equal(r.sent, "queued");
      assert.deepEqual(orch.listQueue(tid).map((q) => q.text), ["Beta", "older queued"]);
      assert.equal(orch.drainQueue(tid), null, "still held while the plan is pending");
    });
  });

  test("Allow on a permission card while the thread is busy queues the retry (was dropped)", async () => {
    const store = makeStore(); const orch = makeOrch(store);
    const tid = store.addThread({ title: "t" }).id;
    const msg = orch.offerPermissions(tid, [{ kind: "web_search", reason: "need web" }], { text: "find the latest release" });
    const permMsg = msg?.id ? msg : store.getMessages(tid).find((m) => m.meta?.permission);
    orch.markBusy(tid, 1);
    const r = await orch.respondPermission(tid, permMsg.id, "once");
    assert.equal(r.status, "allowed"); assert.equal(r.retried, "queued");
    const q = orch.messageQueues.get(tid);
    assert.equal(q.length, 1); assert.equal(q[0].text, "find the latest release"); assert.equal(q[0].options.webSearch, true);
    orch.markBusy(tid, -1);
  });

  test("END NOW (stopAllTurns) really HOLDS every thread's queue so stopped turns can't replay queued messages", () => {
    const store = makeStore(); const orch = makeOrch(store);
    const a = store.addThread({ title: "a" }).id; const b = store.addThread({ title: "b" }).id;
    orch.beginTurn(a);
    orch.messageQueues.set(a, [orch.newQueueItem({ text: "q1" }), orch.newQueueItem({ text: "q2" })]);
    orch.messageQueues.set(b, [orch.newQueueItem({ text: "idle-thread queue" })]);
    orch.stopAllTurns("test");
    assert.ok(orch.heldQueues.has(a) && orch.heldQueues.has(b));
    assert.equal(orch.drainQueue(a), null); assert.equal(orch.drainQueue(b), null);
    assert.equal(orch.listQueue(a).length, 2);
  });

  test("Stop, a newer message and Edit & Resend all clear a stale quotaPaused entry", async () => {
    const store = makeStore(); const orch = makeOrch(store);
    const tid = store.addThread({ title: "t" }).id;
    orch.quotaPaused.set(tid, { text: "old", options: {}, at: Date.now() });
    await orch.stopThread(tid);
    assert.equal(orch.quotaPaused.has(tid), false, "stopThread");
    orch.quotaPaused.set(tid, { text: "old", options: {}, at: Date.now() });
    orch.markBusy(tid, 1); // queue instead of starting a turn
    orch.submitMessage(tid, { text: "newer message" });
    assert.equal(orch.quotaPaused.has(tid), false, "a newer user message supersedes it");
    orch.markBusy(tid, -1);
    assert.match(read("server", "index.mjs"), /r = store\.editResend\(tid, body\.index, body\.text\);[\s\S]{0,700}?\n\s*orchestrator\.quotaPaused\.delete\(tid\); orchestrator\.quotaPaused\.delete\(mm\[1\]\)/, "edit-resend route clears it (v1.2.30: on the fork and the original)");
  });

  test("resumeQuotaPaused: one failing thread doesn't abort the rest, and a Stop-held queue is never released", async () => {
    const store = makeStore(); const runners = makeFakeRunners(); const orch = makeOrch(store, runners);
    const bad = store.addThread({ title: "bad" }).id; const held = store.addThread({ title: "held" }).id; const good = store.addThread({ title: "good" }).id;
    orch.quotaPaused.set(bad, { text: "bad", options: {} });
    orch.quotaPaused.set(held, { text: "held", options: {} });
    orch.quotaPaused.set(good, { text: "good resume", options: {} });
    orch.submitMessage = ((orig) => function (tid, opts) { if (tid === bad) throw Object.assign(new Error("queue full"), { status: 429 }); return orig.call(this, tid, opts); })(orch.submitMessage);
    orch.messageQueues.set(held, [orch.newQueueItem({ text: "parked" })]); orch.heldQueues.add(held);
    const r = await orch.resumeQuotaPaused();
    assert.deepEqual(r.resumed, [good]);
    assert.ok(orch.quotaPaused.has(bad), "failed entry is kept for the next reset");
    assert.ok(orch.quotaPaused.has(held) && orch.heldQueues.has(held), "held queue untouched");
    assert.ok(!store.getMessages(bad).some((m) => m.meta?.quotaAutoResume), "no misleading 'resuming' notice for the failed thread");
    await waitFor(() => !orch.isThreadBusy(good), { what: "good thread idle" });
    assert.match(read("server", "index.mjs"), /finally \{ scheduleResetWake\(\); \}/, "the reset wake-up chain survives a failure");
  });

  test("Direct mode passes project extra folders (writable) / granted folders (read-only) as addDirs", async () => {
    const dir = tmpDir(); const store = makeStore(dir);
    const main = wsDir(); const extra = wsDir();
    const proj = store.addProject({ name: "P", path: main, extraFolders: [extra] });
    const PROV = {
      fable: { id: "fable", label: "Queen", cli: "claude", runner: "claude", model: "claude-fable-5-2", tier: "flagship", capabilities: ["queen", "plan", "review"], queenOnly: true, readOnly: true, defaultPrio: "burn", available: true, binPath: "claude" },
      claude: { id: "claude", label: "Claude", cli: "claude", runner: "claude", model: "claude-opus-5-5", tier: "flagship", capabilities: ["code", "review"], defaultPrio: "normal", available: true, binPath: "claude" },
    };
    const calls = [];
    const runners = { startRun(opts) { calls.push(opts); return { runId: `r${calls.length}`, pid: 1, promise: Promise.resolve({ ok: true, code: 0, text: "hi", steps: [] }) }; }, stopRun: async () => ({ ok: true }) };
    const orch = new Orchestrator({ store, runners, emit: () => {}, launchStaggerMs: 0, getRouterState: async () => buildRouterState({ providers: PROV, priorities: store.state.priorities, order: Object.keys(PROV), protocol: store.getProtocol() }) });
    const tid = store.addThread({ projectId: proj.id, title: "d" }).id;
    store.patchThread(tid, { directModel: { providerId: "claude", model: "claude-opus-5-5" } });
    store.setPermission(tid, "turbo");
    store.addMessage(tid, { role: "user", text: "edit both folders" });
    await orch.handleMessage(tid, "edit both folders", {});
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].addDirs, [path.resolve(extra)], "writable Direct turn gets project.extraFolders");
    store.setPermission(tid, "readonly");
    store.addMessage(tid, { role: "user", text: "read only now" });
    await orch.handleMessage(tid, "read only now", {});
    assert.deepEqual(calls[1].addDirs, [path.resolve(extra)], "read-only Direct turn gets the granted folders");
  });

  test("stress: 50 interleaved permission / choice responses with busy flips never lose an answer", async () => {
    const store = makeStore(); const orch = makeOrch(store);
    const tid = store.addThread({ title: "stress" }).id;
    orch.markBusy(tid, 1); // keep everything queued while Queen Bee is active so we can count
    orch.trackQueen(tid, "stress_q", true);
    const expected = [];
    try {
      for (let i = 0; i < 25; i++) {
        const card = orch.offerQuestions(tid, [{ question: `Q${i}?`, multiSelect: false, options: [`opt${i}`, "other"] }]);
        await orch.respondQuestions(tid, card.id, { answers: [{ selected: [`opt${i}`] }] });
        expected.push(`opt${i}`);
        const pm = orch.offerPermissions(tid, [{ kind: "web_search", reason: "r" }], { text: `retry${i}` });
        const permMsg = pm?.id ? pm : store.getMessages(tid).filter((m) => m.meta?.permission?.status === "pending").pop();
        await orch.respondPermission(tid, permMsg.id, "once");
        expected.push(`retry${i}`);
      }
      const texts = orch.listQueue(tid).map((q) => q.text);
      assert.equal(texts.length, 50);
      assert.deepEqual([...texts].sort(), [...expected].sort());
    } finally {
      orch.trackQueen(tid, "stress_q", false);
      orch.markBusy(tid, -1);
      orch.messageQueues.delete(tid);
    }
  });
});

// =================================================================================== D. runners / keystore
describe("D. runners + secret scrubbing", () => {
  test("a synchronous spawn failure never leaves a phantom 'claude-queued' run tracked", async () => {
    const before = realRunners.listRuns().length;
    const h = realRunners.startRun({ provider: { id: "claude", label: "Claude", runner: "claude", binPath: path.join(tmpDir(), "missing", "claude.cmd") }, prompt: "x", resume: "abc&def", readOnly: true, cwd: process.cwd() });
    await assert.rejects(h.promise);
    assert.equal(realRunners.isRunActive(h.runId), false);
    assert.equal(realRunners.listRuns().length, before);
  });

  test("scrubWorkerText covers common credential shapes without mangling ordinary text", () => {
    const cases = {
      "SK-ANT-api03-abcdefghijklmnop": "[redacted]",
      "token=xsk-ant-abcdefghijk end": "token=x[redacted] end",
      "OPENAI=sk-proj-abcdefghijklmnopqrstuvwxyz12": "OPENAI=[redacted]",
      "old sk-abcdefghijklmnopqrstuvwxyz0123456789AB key": "old [redacted] key",
      "gh ghp_abcdefghijklmnopqrstuvwxyz0123456789 x": "gh [redacted] x",
      "pat github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz": "pat [redacted]",
      "g=AIzaSyA1234567890abcdefghijklmnopqrstuv": "g=[redacted]",
      "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig": "Authorization: Bearer [redacted]",
      "GET https://api.example/v1?key=AIzaSomething123&q=1": "GET https://api.example/v1?key=[redacted]&q=1",
      "sk-learn and task-123 stay": "sk-learn and task-123 stay",
      "the key=value pair and Bearer short stay": "the key=value pair and Bearer short stay",
    };
    for (const [input, want] of Object.entries(cases)) assert.equal(scrubWorkerText(input), want, input);
  });

  test("the stored OpenAI key + inherited env API keys are scrubbed by runners.scrubSecrets", () => {
    const openai = "oa-test-key-0123456789-abcdefghij";
    const prev = process.env.GEMINI_API_KEY;
    try {
      realRunners.configureSecrets({ anthropicApiKey: null, openaiApiKey: openai });
      process.env.GEMINI_API_KEY = "gem-test-0123456789abcdef";
      assert.equal(realRunners.scrubSecrets(`a ${openai} b gem-test-0123456789abcdef c`), "a [redacted] b [redacted] c");
    } finally {
      realRunners.configureSecrets({ anthropicApiKey: null });
      if (prev === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = prev;
    }
    assert.match(read("server", "index.mjs"), /getKey\("openaiApiKey"\)[\s\S]{0,120}configureSecrets\?\.\(\{ anthropicApiKey, openaiApiKey \}\)/);
  });
});

// =================================================================================== E. built-in browser
describe("E. built-in browser: CDP socket drop + interception patterns", () => {
  test("trailing-dot localhost hosts are intercepted too", () => {
    const pats = blockedRequestPatterns(4789).map((p) => p.urlPattern);
    assert.ok(pats.includes("http://localhost.:4789/*") && pats.includes("http://*.localhost.:4789/*"));
  });

  test("a dropped DevTools socket with Chrome still alive resets state and kills the orphan (no 2nd Chrome on the profile)", async () => {
    const children = []; const sockets = [];
    const spawnImpl = () => {
      const child = new EventEmitter();
      // ODD fake pids: real Windows pids are multiples of 4, so killProc's taskkill can never hit a real process
      child.pid = 999_999 - 2 * children.length; child.exitCode = null; child.signalCode = null;
      child.stderr = new EventEmitter();
      child.kill = () => { child.exitCode = 0; child.emit("exit", 0); return true; };
      children.push(child);
      setImmediate(() => child.stderr.emit("data", "DevTools listening on ws://127.0.0.1:1/devtools/browser/x\n"));
      return child;
    };
    class FakeWS {
      constructor() { this.readyState = 0; sockets.push(this); setImmediate(() => { this.readyState = 1; this.onopen?.(); }); }
      send(raw) {
        const m = JSON.parse(raw);
        const result = m.method === "Target.getTargets" ? { targetInfos: [{ type: "page", targetId: "t1" }] }
          : m.method === "Target.attachToTarget" ? { sessionId: "s1" }
            : m.method === "Page.getFrameTree" ? { frameTree: { frame: { id: "f1" } } }
              : m.method === "Page.navigate" ? { frameId: "f1" } : {};
        setImmediate(() => this.onmessage?.({ data: JSON.stringify({ id: m.id, result }) }));
        if (m.method === "Page.navigate") setImmediate(() => this.onmessage?.({ data: JSON.stringify({ method: "Page.loadEventFired", sessionId: "s1", params: {} }) }));
      }
      close() { this.readyState = 3; setImmediate(() => this.onclose?.()); }
    }
    const eng = createBrowserEngine({ dataDir: tmpDir(), browserPath: "fake-chrome", findBrowser: () => "fake-chrome", spawnImpl, wsImpl: FakeWS, loadTimeoutMs: 500, launchTimeoutMs: 2000 });
    await eng.navigate("https://example.com/");
    assert.equal(eng.status().running, true);
    const first = children[0];
    // simulate the CDP socket dropping while the process stays alive (taskkill on an odd fake pid fails harmlessly)
    const origExitCode = first.exitCode;
    sockets[0].readyState = 3; sockets[0].onclose();
    first.exitCode = 0; first.emit("exit", 0); // the orphan kill completes
    assert.equal(eng.status().running, false, "no longer reports running with a dead socket");
    assert.match(String(eng.status().error || ""), /lost the connection/);
    assert.equal(eng.process, null, "the orphaned process handle is released");
    assert.equal(origExitCode, null);
    await eng.navigate("https://example.com/again");
    assert.equal(children.length, 2, "a fresh browser is launched");
    assert.equal(eng.status().running, true);
    children[1].exitCode = 0; // fake process: nothing to kill on close
    await eng.close().catch(() => {});
  });

  test("http:// YouTube links are upgraded to https (parseYoutubeUrl only accepts https)", () => {
    assert.deepEqual(extractYoutubeUrls("watch http://youtube.com/watch?v=abcdefghijk now"), ["https://youtube.com/watch?v=abcdefghijk"]);
  });
});

// =================================================================================== F. settings
describe("F. capability defaults: merge patch keeps a freshly remembered choice", () => {
  test("capabilityDefaultsPatch merges onto the live server value; null resets one; bad keys are rejected", () => {
    const store = makeStore();
    store.updateSettings({ capabilityDefaults: { youtube: "gemini" } });
    // "Remember my choice" lands server-side while a stale Settings window still shows only youtube
    store.updateSettings({ capabilityDefaults: { ...store.state.settings.capabilityDefaults, pdf_vision: "claude" } });
    store.updateSettings({ capabilityDefaultsPatch: { youtube: null } }); // Reset on the stale row
    assert.deepEqual(store.state.settings.capabilityDefaults, { pdf_vision: "claude" });
    assert.throws(() => store.updateSettings({ capabilityDefaultsPatch: { nope: "x" } }), /unknown capability/);
    assert.throws(() => store.updateSettings({ capabilityDefaultsPatch: [] }), /capabilityDefaultsPatch/);
    assert.deepEqual(store.state.settings.capabilityDefaults, { pdf_vision: "claude" });
    assert.match(read("web", "settings_modal.js"), /persist\(\{ capabilityDefaultsPatch: \{ \[b\.dataset\.capReset\]: null \} \}\)/);
  });
});

// =================================================================================== G. small UI + shell fixes
describe("G. UI + desktop shell sources", () => {
  test("app.js: failed choice panel submit unlocks controls and toasts; a rejected extra folder keeps the dialog open", () => {
    const app = read("web", "app.js");
    const submitFn = /function submitChoiceCard[\s\S]*?\n\}/.exec(app)?.[0] || "";
    assert.match(submitFn, /draft\.submitting = true;\s*renderChoiceDock\(true\);/);
    assert.match(submitFn, /\.catch\(\(err\) => \{\s*draft\.submitting = false;\s*toast\(err\.message, \{ error: true \}\);\s*renderChoiceDock\(true\);/);
    assert.match(app, /if \(extraIn\.value\.trim\(\) && pushExtra\(extraIn\.value\) === false\) return;/);
    assert.match(app, /r\.retried === "queued"/);
  });

  test("lib.rs: tray heads-up flag only consumed on a shown toast; reset per busy session; spark thread woken only on change", () => {
    const lib = read("src-tauri", "src", "lib.rs");
    const fn = /fn notify_minimized_with_active_bees[\s\S]*?\n\}/.exec(lib)[0];
    assert.doesNotMatch(fn, /tray_hide_notified\.swap\(true/);
    assert.match(fn, /if show_toast\([\s\S]*?tray_hide_notified\.store\(true/);
    assert.doesNotMatch(fn, /request_user_attention/, "never flashes the hidden window");
    const busy = /fn win_set_tray_busy[\s\S]*?\n\}/.exec(lib)[0];
    assert.match(busy, /let was_busy = shell\.tray_busy\.swap\(busy/);
    assert.match(busy, /if was_busy && !busy \{[\s\S]*?tray_hide_notified\.store\(false/);
    assert.match(busy, /if was_busy != busy \{[\s\S]*?notify_all\(\)/);
  });

  test("no personal paths or usernames leaked into the files touched by this audit", () => {
    const files = ["server/state_store.mjs", "server/index.mjs", "server/orchestrator.mjs", "server/runners.mjs", "server/keystore.mjs", "server/browser_engine.mjs", "server/capabilities.mjs", "web/plan_panel.js", "web/settings_modal.js", "web/app.js", "src-tauri/src/lib.rs", "tests/v1226_deep_audit.test.mjs"];
    const user = os.userInfo().username;
    for (const f of files) {
      const src = read(f);
      assert.doesNotMatch(src, /[A-Za-z]:\\Users\\(?!someone\\|Public\\)[A-Za-z0-9._-]+\\/, f);
      if (user && user.length >= 3 && !["user", "runner", "root", "admin"].includes(user.toLowerCase())) assert.ok(!src.includes(`\\${user}\\`) && !src.includes(`/${user}/`), `${f} mentions the local username`);
    }
  });
});
