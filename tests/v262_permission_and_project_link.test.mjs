// v2.6.2 regressions, offline (fake runners, temp folders) and window-free (headless Chrome with synthetic demo data):
//  1. WRK-21: Allow on a permission card never sends a request a second time when its turn already runs.
//  2. CTX-04: the top-bar project pill links a standalone chat in place and never moves any other chat.
//  3. WRK-22: "Queen Bee is thinking" ends with her own run, also while bees still work.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Orchestrator } from "../server/orchestrator.mjs";
import { buildRouterState } from "../server/router.mjs";
import { ALIVE_EVENT_MS, startRun } from "../server/runners.mjs";
import * as runners from "../server/runners.mjs";
import { StateStore } from "../server/state_store.mjs";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BROWSER = findBrowser();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 8000) { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`); await sleep(10); } }
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v262-"));
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* a scanner may still hold a file */ } });
let seq = 0;
const tmp = (name) => { const d = path.join(tmpRoot, `${name}-${++seq}`); fs.mkdirSync(d, { recursive: true }); return d; };
// a folder_access card refuses AppData (os.tmpdir()), so its folder lives in <repo>/.tmp (gitignored)
const outside = () => { fs.mkdirSync(path.join(ROOT, ".tmp"), { recursive: true }); const d = fs.mkdtempSync(path.join(ROOT, ".tmp", "hmd-v262-")); after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

const block = (marker, v) => `${marker}:\n\`\`\`json\n${JSON.stringify(v)}\n\`\`\``;
const plan = (text, dispatch = [], permissions = null) => `REPLY_TO_USER:\n${text}\n\n${block("DISPATCH_PLAN", dispatch)}${permissions ? `\n\n${block("PERMISSION_REQUESTS", permissions)}` : ""}`;
const BEE = { name: "Fixer", task: "Fix the lexer", taskType: "fix", provider: "claude" };
const isReview = (prompt) => prompt.includes("## Worker results");
const isBee = (prompt) => !prompt.includes("Queen Bee context");
const ok = (text) => ({ ok: true, code: 0, text, steps: [] });
const gate = () => { let open; const wait = new Promise((r) => { open = r; }); return { wait, open }; };

const PROVIDERS = () => ({
  fable: { id: "fable", label: "Queen Bee", cli: "claude", runner: "claude", model: "claude-fable-5-2", effort: "high", tier: "flagship", capabilities: ["queen", "plan", "review"], queenOnly: true, readOnly: true, defaultPrio: "burn", available: true, binPath: "claude" },
  claude: { id: "claude", label: "Claude CLI", cli: "claude", runner: "claude", model: "claude-opus-5-6", tier: "flagship", capabilities: ["code", "fix", "review", "read_heavy", "web_research", "summarize"], defaultPrio: "burn", available: true, binPath: "claude" },
});
/** respond(kind, call) -> result (or a promise of one); kind = "queen" | "review" | "bee". */
function makeOrch(respond) {
  const dir = tmp("orch"); const store = new StateStore({ dataDir: path.join(dir, "state"), swarmStatePath: path.join(dir, "board.json") });
  const calls = []; const events = []; const providers = PROVIDERS();
  const orch = new Orchestrator({
    store, launchStaggerMs: 0, guardRetryMs: 10, emit: (type, data) => events.push({ type, ...data }),
    getRouterState: async () => buildRouterState({ providers, priorities: store.state.priorities, order: Object.keys(providers), protocol: store.getProtocol() }),
    runners: { startRun(o) { const call = { kind: isBee(o.prompt) ? "bee" : isReview(o.prompt) ? "review" : "queen", web: o.web === true, prompt: o.prompt }; calls.push(call); return { runId: `r${calls.length}`, pid: 1, promise: Promise.resolve(respond(call.kind, call, calls.length)) }; }, async stopRun() { return { ok: true }; } },
  });
  const tid = store.addThread({ title: "t" }).id;
  return {
    store, orch, calls, events, tid, count: (kind) => calls.filter((c) => c.kind === kind).length,
    card: () => store.getMessages(tid).find((m) => m.meta?.permission?.status === "pending"),
    queued: () => (orch.messageQueues.get(tid) || []).length, phases: () => events.filter((e) => e.type === "orchestrator" && e.threadId === tid).map((e) => e.phase),
    idle: () => until(() => !orch.isThreadBusy(tid), "the turn to end"),
    resent: () => store.getMessages(tid).some((m) => m.meta?.permissionRetry),
  };
}

describe("1. permission cards never send a running request twice (WRK-21)", { timeout: 60_000 }, () => {
  test("a turn with DISPATCH_PLAN + PERMISSION_REQUESTS: Allow while its bees run only grants (retried: false, empty queue)", async () => {
    const dir = outside(); const bee = gate();
    const o = makeOrch((kind) => (kind === "bee" ? bee.wait.then(() => ok("fixed")) : ok(kind === "review" ? plan("All done.") : plan("On it.", [BEE], [{ kind: "folder_access", label: "Read the logs", path: dir }]))));
    const turn = o.orch.handleMessage(o.tid, "fix the lexer");
    await until(() => o.count("bee") === 1 && o.card(), "a running bee and a card");
    const card = o.card(); assert.equal(card.meta.permission.kind, "folder_access"); assert.equal(o.orch.isThreadBusy(o.tid), true);
    const r = await o.orch.respondPermission(o.tid, card.id, "once");
    assert.deepEqual([r.status, r.scope, r.retried], ["allowed", "once", false]); assert.equal(o.queued(), 0, "nothing waits in the queue");
    assert.ok([...(o.orch.sessionFolders.get(o.tid) || [])].some((d) => path.resolve(d) === path.resolve(dir)), "the folder is open from now on");
    bee.open(); await turn; await o.idle(); await sleep(50);
    assert.deepEqual([o.count("queen"), o.count("bee"), o.count("review")], [1, 1, 1], "one plan, one bee, one review"); assert.equal(o.resent(), false);
  });

  test("the same after the batch finished: Allow still only grants", async () => {
    const o = makeOrch((kind) => ok(kind === "bee" ? "fixed" : kind === "review" ? plan("All done.") : plan("On it.", [BEE], [{ kind: "folder_access", label: "Logs", path: outside() }])));
    await o.orch.handleMessage(o.tid, "fix the lexer"); await o.idle();
    const r = await o.orch.respondPermission(o.tid, o.card().id, "always"); await sleep(50);
    assert.equal(r.retried, false); assert.equal(o.queued(), 0); assert.equal(o.calls.length, 3); assert.equal(o.store.getThread(o.tid).allowedFolders.length, 1);
  });

  test("a turn without DISPATCH_PLAN: Allow sends the blocked request again, and queues it while the chat is busy", async () => {
    const dir = outside(); let k = 0; const busy = gate();
    const o = makeOrch(() => (++k === 1 ? ok(plan("I need that folder.", [], [{ kind: "folder_access", label: "Logs", path: dir }])) : ok(plan("Read it."))));
    await o.orch.handleMessage(o.tid, "read the logs"); await o.idle();
    assert.equal((await o.orch.respondPermission(o.tid, o.card().id, "once")).retried, true);
    await until(() => o.calls.length === 2, "the retry"); await o.idle(); assert.equal(o.resent(), true); assert.match(o.calls[1].prompt, /read the logs/);
    k = 0; const p = makeOrch(() => (++k === 1 ? ok(plan("I need that folder.", [], [{ kind: "folder_access", label: "Logs", path: outside() }])) : k === 2 ? busy.wait.then(() => ok(plan("Second answer."))) : ok(plan("Read it."))));
    await p.orch.handleMessage(p.tid, "read the logs"); await p.idle();
    const card = p.card(); const second = p.orch.handleMessage(p.tid, "something else"); await until(() => p.calls.length === 2, "the second turn");
    assert.equal((await p.orch.respondPermission(p.tid, card.id, "once")).retried, "queued"); assert.equal(p.queued(), 1);
    busy.open(); await second; await until(() => p.calls.length === 3, "the queued retry"); await p.idle(); assert.equal(p.queued(), 0);
  });

  test("web search allowed once on a turn that dispatched: the next message gets the web, the one after does not", async () => {
    const o = makeOrch((kind, call) => ok(kind === "bee" ? "fixed" : kind === "review" ? plan("All done.") : call.prompt.includes("fix the lexer") && o.count("queen") === 1 ? plan("On it.", [BEE], [{ kind: "web_search", label: "Search the web" }]) : plan("Answer.")));
    await o.orch.handleMessage(o.tid, "fix the lexer"); await o.idle();
    assert.equal((await o.orch.respondPermission(o.tid, o.card().id, "once")).retried, false);
    const at = o.calls.length; await o.orch.handleMessage(o.tid, "next"); await o.orch.handleMessage(o.tid, "and then");
    assert.deepEqual(o.calls.slice(at).map((c) => c.web), [true, false]); assert.equal(o.store.getThread(o.tid).permissionGrants, undefined);
  });

  test("a review's card: a batch where a bee ran only grants, a batch where none started keeps the retry", async () => {
    const retry = { text: "fix both", options: {} }; const blocked = (n) => ({ item: { ...BEE, name: `Bee ${n}` }, workerId: null, ok: false, blocked: true, reason: "protocol wind_down: no new bees", text: "" });
    for (const [results, want] of [[[{ item: BEE, workerId: "w_1", ok: true, text: "fixed" }, blocked(2)], ""], [[blocked(1), blocked(2)], "fix both"]]) {
      const o = makeOrch(() => ok(plan("Reviewed."))); o.store.setProtocol("wind_down");
      await o.orch.finish(o.tid, null, results, "fix both", "ctx", false, null, retry);
      const card = o.card(); assert.equal(card?.meta.permission.kind, "switch_protocol"); assert.equal(card.meta.permission.retry?.text || "", want);
    }
  });

  test("a plan run that waited on a grant-only card goes on after Allow", async () => {
    const o = makeOrch((kind) => ok(kind === "bee" ? "fixed" : kind === "review" ? plan("Done.") : plan("On it.", [BEE], [{ kind: "folder_access", label: "Logs", path: outside() }])));
    await o.orch.handleMessage(o.tid, "fix the lexer"); await o.idle();
    const exits = []; o.store.planRunForThread = () => ({ status: "waiting" }); o.orch.planTurnExit = (t, x) => exits.push([t, x.result.ok]);
    await o.orch.respondPermission(o.tid, o.card().id, "once"); assert.deepEqual(exits, [[o.tid, true]]);
  });
});

describe("1b. Request Review: an approved plan is never sent a second time (WRK-21)", { timeout: 60_000 }, () => {
  const ASK = "fix the lexer";
  /** One Request Review turn that waits with a plan (`BEE`) and one permission card. */
  const paused = async ({ request = () => ({ kind: "folder_access", label: "Logs", path: outside() }), bee = null, text = ASK, options = {} } = {}) => {
    const o = makeOrch((kind, call) => (kind === "bee" ? (bee ? bee.wait.then(() => ok("fixed")) : ok("fixed")) : ok(kind === "review" ? plan("All done.") : o.count("queen") === 1 ? plan("Here is the plan.", [BEE], [request()]) : plan("Answer."))));
    o.store.setPermission(o.tid, "review"); await o.orch.handleMessage(o.tid, text, options); await o.idle();
    assert.ok(o.store.getThread(o.tid).pendingApproval, "the plan waits"); assert.equal(o.card().meta.permission.retry.text, text, "before the decision the card may still re-send");
    return o;
  };
  const once = (o) => { assert.deepEqual([o.count("queen"), o.count("bee"), o.count("review")], [1, 1, 1], "one plan, one bee, one review"); assert.equal(o.resent(), false); assert.equal(o.queued(), 0); };

  test("Approve, then Allow while the bee runs: only grants", async () => {
    const bee = gate(); const o = await paused({ bee }); const run = o.orch.decide(o.tid, "approve"); await until(() => o.count("bee") === 1, "the bee");
    assert.equal(o.card().meta.permission.retry.text, ""); assert.equal((await o.orch.respondPermission(o.tid, o.card().id, "once")).retried, false); assert.equal(o.queued(), 0);
    bee.open(); await run; await o.idle(); await sleep(50); once(o); assert.equal(o.orch.sessionFolders.get(o.tid).size, 1);
  });

  test("Allow, then Approve: the queued retry goes, the user's own queued message stays, and the queue is announced", async () => {
    const o = await paused(); assert.equal((await o.orch.respondPermission(o.tid, o.card().id, "once")).retried, "queued");
    o.orch.submitMessage(o.tid, { text: ASK }); o.orch.messageQueues.get(o.tid).push({ ...o.orch.newQueueItem({ text: "another request", meta: { permissionRetry: "perm_other" } }) }); assert.equal(o.queued(), 3);
    const bee = o.events.length; await o.orch.decide(o.tid, "approve"); const left = o.events.slice(bee).filter((e) => e.type === "queue").map((e) => e.items.map((i) => i.text)); assert.deepEqual(left[0], [ASK, "another request"], "only the plan's own retry was removed");
    await until(() => o.count("queen") === 3 && !o.queued(), "both other messages"); await o.idle(); assert.equal(o.count("bee"), 1);
  });

  test("Allow after the approved plan finished: only grants", async () => {
    const o = await paused(); await o.orch.decide(o.tid, "approve"); await o.idle();
    assert.equal((await o.orch.respondPermission(o.tid, o.card().id, "always")).retried, false); await sleep(50); once(o); assert.equal(o.store.getThread(o.tid).allowedFolders.length, 1);
  });

  test("Reject keeps the retry, on the card and in the queue", async () => {
    const o = await paused(); await o.orch.decide(o.tid, "reject"); assert.equal(o.card().meta.permission.retry.text, ASK);
    assert.equal((await o.orch.respondPermission(o.tid, o.card().id, "once")).retried, true); await until(() => o.count("queen") === 2, "the retry"); await o.idle();
    const q = await paused(); assert.equal((await q.orch.respondPermission(q.tid, q.card().id, "once")).retried, "queued"); await q.orch.decide(q.tid, "reject"); await until(() => q.count("queen") === 2, "the queued retry"); await q.idle(); assert.equal(q.count("bee"), 0);
  });

  test("a slash command is matched by the text the card would send, and a card of another request keeps its retry", async () => {
    const o = await paused({ text: "/claude fix the lexer" }); const [other] = o.orch.offerPermissions(o.tid, [{ kind: "folder_access", label: "Other", path: outside() }], { text: "read the logs", options: {} });
    await o.orch.decide(o.tid, "approve"); await o.idle(); const text = (id) => o.store.getMessages(o.tid).find((m) => m.id === id).meta.permission.retry.text;
    assert.equal(text(o.card().id), ""); assert.equal(text(other.id), "read the logs");
  });

  test("web search allowed once before Approve covers the next message; a plan that already had the web adds nothing", async () => {
    const o = await paused({ request: () => ({ kind: "web_search", label: "Search the web" }) }); assert.equal((await o.orch.respondPermission(o.tid, o.card().id, "once")).retried, "queued");
    await o.orch.decide(o.tid, "approve"); await o.idle(); once(o); let at = o.calls.length; await o.orch.handleMessage(o.tid, "next"); await o.orch.handleMessage(o.tid, "and then"); assert.deepEqual(o.calls.slice(at).map((c) => c.web), [true, false]);
    const w = await paused({ options: { webSearch: true } }); await w.orch.respondPermission(w.tid, w.card().id, "once"); await w.orch.decide(w.tid, "approve"); await w.idle(); at = w.calls.length; await w.orch.handleMessage(w.tid, "next"); assert.equal(w.calls[at].web, false);
  });

  test("Studio: an approved job makes its cards grant-only, a job that does not start or is rejected keeps the retry", async () => {
    const studio = async (starts, { allowFirst = false, decision = "approve" } = {}) => {
      const o = makeOrch(() => ok(plan("Answer."))); o.store.setPermission(o.tid, "review"); o.orch.studioSource = { start: () => (starts ? { ok: true, jobId: "job_1", departments: ["UI"] } : { ok: false, message: "busy" }) };
      const parsed = { ...o.orch.parseQueen(plan("On it.", [], [{ kind: "web_search", label: "Search the web" }])), dispatch: [] };
      o.orch.dispatchStudio(o.tid, null, { q: { providerId: "fable" }, parsed, entries: [{ dept: "UI", brief: "Do it" }], directiveText: "build it" });
      if (allowFirst) assert.equal((await o.orch.respondPermission(o.tid, o.card().id, "once")).retried, "queued");
      await o.orch.decide(o.tid, decision); return o;
    };
    const a = await studio(true); assert.equal((await a.orch.respondPermission(a.tid, a.card().id, "once")).retried, false); await sleep(50); assert.equal(a.calls.length, 0); assert.equal(a.orch.webOnce.has(a.tid), true);
    const b = await studio(true, { allowFirst: true }); await sleep(50); assert.deepEqual([b.calls.length, b.queued(), b.orch.webOnce.has(b.tid)], [0, 0, true]);
    for (const o of [await studio(false), await studio(true, { decision: "reject" })]) assert.equal(o.card().meta.permission.retry.text, "build it");
    const c = await studio(false, { allowFirst: true }); await until(() => c.calls.length === 1, "the retry of a job that never started"); assert.match(c.calls[0].prompt, /build it/); await c.idle();
  });
});

describe("3. the server says when the Queen's own run is over (WRK-22)", { timeout: 60_000 }, () => {
  test("queen_idle comes before the bees finish, then review, then done; never while a Queen run is live", async () => {
    const bee = gate(); const o = makeOrch((kind) => (kind === "bee" ? bee.wait.then(() => ok("fixed")) : ok(plan(kind === "review" ? "All done." : "On it.", kind === "review" ? [] : [BEE]))));
    const turn = o.orch.handleMessage(o.tid, "fix the lexer"); await until(() => o.count("bee") === 1, "the bee");
    assert.equal(o.phases().at(-1), "queen_idle", o.phases().join()); assert.equal(o.orch.isThreadBusy(o.tid), true, "the turn itself still runs");
    bee.open(); await turn; const p = o.phases(); assert.ok(p.indexOf("queen_idle") < p.indexOf("review") && p.indexOf("review") < p.indexOf("done"), p.join());
    const before = o.events.length; o.orch.trackQueen(o.tid, "w_live", true); o.orch.queenIdle(o.tid); assert.equal(o.events.slice(before).filter((e) => e.phase === "queen_idle").length, 0);
    o.orch.trackQueen(o.tid, "w_live", false); o.orch.queenIdle(o.tid); assert.equal(o.phases().at(-1), "queen_idle");
  });

  test("gclaude: tool progress without an event of its own keeps the bee alive, at most once per ALIVE_EVENT_MS", async () => {
    const dir = tmp("agy"); const script = path.join(dir, "fake_agy.mjs"); const total = ALIVE_EVENT_MS + 2000;
    fs.writeFileSync(script, `const say = (o) => process.stdout.write(JSON.stringify(o) + "\\n"); const step = (state) => say({ event: "step_update", step_update: { conversation_id: "c", step_index: 2, state, step_type: "tool", tool_name: "run_command", tool_info: { name: "run_command", parameters: { CommandLine: "npm test" } } } });
process.stdin.resume(); step("ACTIVE"); const t = setInterval(() => step("ACTIVE"), 100);
setTimeout(() => { clearInterval(t); say({ event: "result", result: { conversation_id: "c", status: "SUCCESS", response: "OK" } }); process.exit(0); }, ${total});\n`);
    const shim = path.join(dir, process.platform === "win32" ? "agy.cmd" : "agy");
    fs.writeFileSync(shim, process.platform === "win32" ? `@ECHO off\r\nnode "%~dp0\\fake_agy.mjs" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`); if (process.platform !== "win32") fs.chmodSync(shim, 0o755);
    const seen = []; const r = await startRun({ provider: { id: "gclaude", label: "Google Claude", runner: "agy", binPath: shim }, prompt: "x", cwd: dir, model: "claude-opus-5-6", readOnly: true, onEvent: (e) => seen.push(e.type) }).promise;
    assert.equal(r.text, "OK"); assert.equal(seen.filter((t) => t === "alive").length, 1, seen.join()); assert.equal(seen.filter((t) => t === "tool").length, 1, "the tool itself is still reported once");
    assert.ok(!r.steps.some((s) => s.type === "alive"), "never part of the bee's steps");
  });
});

describe("2 + 3 in the real page (headless Chrome)", { skip: BROWSER ? false : "no Chrome / Edge on this machine", timeout: 180_000 }, () => {
  let demo; let page; let ev; let bee; let review;
  const store = () => demo.app.store; const project = (name) => store().state.projects.find((p) => p.name === name);
  const seed = (title, extra = {}) => { const t = store().addThread({ title, ...extra }); store().addMessage(t.id, { role: "user", text: "Hello there" }); store().addMessage(t.id, { role: "queen", text: "Hi." }); return t.id; };
  const openMenu = async () => { await ev(`document.querySelector("#projMenu").hidden = true; document.querySelector("#projPill").click(); true`); await page.waitFor(`!document.querySelector("#projMenu").hidden`, 3000); };
  const menu = () => ev(`[...document.querySelector("#projMenu").children].map((e) => ({ label: e.textContent.replace(/^\\+ /, ""), note: e.classList.contains("menu-note"), on: e.classList.contains("on") }))`);
  const pick = (id) => ev(`document.querySelector('#projMenu [data-id="${id}"]').click(); true`);
  const openId = () => ev(`localStorage.getItem("hmd_thread")`);
  const shown = () => ev(`document.querySelector("#chatList").textContent`);
  const toastText = (re) => page.waitFor(`${re}.test(document.body.textContent)`, 5000);
  const folder = (name) => { const d = path.join(path.dirname(demo.dataDir), "projects", name); fs.mkdirSync(d, { recursive: true }); return d; };
  const submitProject = async (name, { link } = {}) => {
    await page.waitFor(`!!document.querySelector("#modalBack:not([hidden]) form [name=path]")`, 3000);
    const box = await ev(`(() => { const c = document.querySelector("#modalBack form [name=link]"); return c ? { checked: c.checked, text: c.closest("label").textContent.trim() } : null; })()`);
    await ev(`(() => { const f = document.querySelector("#modalBack form"); f.name.value = ${JSON.stringify(name)}; f.path.value = ${JSON.stringify(folder(name))}; ${link === undefined ? "" : `f.querySelector("[name=link]").checked = ${link};`} f.requestSubmit(); return true; })()`);
    await until(() => project(name), `project ${name}`); return box;
  };

  before(async () => {
    demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app", "billing-service"] }, serverOptions: { requireAuth: true, runners: { ...runners, startRun: ({ prompt }) => {
      const kind = isBee(prompt) ? "bee" : isReview(prompt) ? "review" : "queen";
      const promise = kind === "bee" ? bee.wait.then(() => ok("fixed")) : kind === "review" ? review.wait.then(() => ok(plan("Reviewed by the Queen."))) : Promise.resolve(ok(plan("Bees are on it.", [{ ...BEE, provider: undefined }])));
      return { runId: `t_${++seq}`, pid: null, promise };
    } } } });
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1500, height: 950 }); ev = page.evaluate;
  });
  after(async () => { await page?.close(); await demo?.close(); if (demo) await rmDirRetry(demo.dataDir); });

  test("standalone chat + existing project: linked in place, stays open, everything follows", async () => {
    const tid = seed("Loose chat"); await page.openThread(tid); const p = project("billing-service");
    await openMenu(); const items = await menu(); assert.deepEqual(items[0], { label: "Link this chat to a project", note: true, on: false }); assert.deepEqual(items.slice(1).map((x) => x.label), ["acme-web-app", "billing-service", "Add project…"]);
    const threads = store().state.threads.length; await pick(p.id); await toastText("/Linked chat to billing-service/");
    assert.equal(store().getThread(tid).projectId, p.id); assert.equal(store().state.activeProjectId, p.id); assert.equal(await openId(), tid); assert.match(await shown(), /Hello there/); assert.equal(store().state.threads.length, threads, "no new chat");
    await page.waitFor(`document.querySelector("#projPillName").textContent === "billing-service"`, 4000);
    assert.equal(await ev(`(() => { const li = document.querySelector('#threadList [data-id="${tid}"], #threadList [data-tid="${tid}"], #threadList [data-thread="${tid}"]'); return Boolean(li && li.getBoundingClientRect().height > 0); })()`), true, "its project is unfolded in the sidebar");
  });

  test("project chat: the pill switches to the other project and never moves the chat; the same for an imported chat", async () => {
    const a = project("acme-web-app"); const b = project("billing-service");
    const tid = seed("Acme chat", { projectId: a.id }); await page.openThread(tid); await openMenu();
    assert.equal((await menu()).some((x) => x.note), false, "no link note"); assert.equal((await menu()).find((x) => x.on)?.label, "acme-web-app");
    await pick(b.id); await until(() => store().state.activeProjectId === b.id, "the switch"); await sleep(200); assert.equal(store().getThread(tid).projectId, a.id); assert.notEqual(await openId(), tid);
    const imp = seed("Imported chat"); store().updateThread(imp, { importedFrom: { source: "claude", id: "demo" } }); await page.openThread(imp); await openMenu();
    assert.equal((await menu())[0].label, "Imported chat · not in a project"); await pick(a.id); await until(() => store().state.activeProjectId === a.id, "the switch"); await sleep(200); assert.ok(!store().getThread(imp).projectId);
  });

  test("standalone chat + Add project: ticked creates and links, unticked creates and opens the new project", async () => {
    const one = seed("Loose one"); await page.openThread(one); await openMenu(); await ev(`document.querySelector("#projMenu [data-add]").click(); true`);
    assert.deepEqual(await submitProject("delta-app"), { checked: true, text: "Link current chat to this project" }); await toastText("/Added delta-app & linked chat/");
    assert.equal(store().getThread(one).projectId, project("delta-app").id); assert.equal(store().state.activeProjectId, project("delta-app").id); assert.equal(await openId(), one);
    const two = seed("Loose two"); await page.openThread(two); await ev(`document.querySelector("#addProject").click(); true`);
    await submitProject("epsilon-app", { link: false }); await until(() => store().state.activeProjectId === project("epsilon-app").id, "the new project"); await sleep(250);
    assert.ok(!store().getThread(two).projectId, "the chat stays standalone"); assert.equal(await openId(), null, "a blank new chat is open");
    await ev(`document.querySelector("#addProject").click(); true`); await page.waitFor(`!!document.querySelector("#modalBack:not([hidden]) form")`, 3000);
    assert.equal(await ev(`!!document.querySelector("#modalBack form [name=link]")`), false, "no chat open: nothing to link"); await ev(`document.querySelector("#modalBack [data-x]").click(); true`);
    const inProject = seed("Acme two", { projectId: project("acme-web-app").id }); await page.openThread(inProject); await openMenu(); await ev(`document.querySelector("#projMenu [data-add]").click(); true`);
    await page.waitFor(`!!document.querySelector("#modalBack:not([hidden]) form")`, 3000); assert.equal(await ev(`!!document.querySelector("#modalBack form [name=link]")`), false, "a project chat is never offered"); await ev(`document.querySelector("#modalBack [data-x]").click(); true`);
  });

  test("Queen thinking: gone while the bee works, back for her review, gone at the end", async () => {
    bee = gate(); review = gate(); const tid = seed("Bee chat"); await page.openThread(tid); store().setProtocol("normal");
    const typing = () => ev(`document.querySelector("#chatList [data-typing] .typing-label")?.textContent || ""`);
    const turn = demo.app.orchestrator.handleMessage(tid, "fix the lexer");
    await until(async () => /Bees are on it/.test(await shown()) && store().state.workers.some((w) => w.threadId === tid && w.role !== "queen" && w.status === "working"), "the bee at work");
    await until(async () => (await typing()) === "", "the indicator to clear while the bee works"); await sleep(400); assert.equal(await typing(), "", "and it stays away");
    bee.open(); await until(async () => /reviewing worker results/.test(await typing()), "the review indicator");
    review.open(); await turn; await until(async () => (await typing()) === "" && /Reviewed by the Queen/.test(await shown()), "the end of the turn");
    demo.app.broadcast("orchestrator", { threadId: tid, phase: "queen" }); await until(async () => /thinking/.test(await typing()), "a new Queen run"); demo.app.broadcast("queen_busy", { threadId: tid, busy: false }); await until(async () => (await typing()) === "", "a turn that ended without done");
  });

  test("Regenerate starts a turn (it called a function that did not exist)", async () => {
    bee = gate(); review = gate(); bee.open(); review.open(); const tid = seed("Again"); await page.openThread(tid);
    await ev(`document.querySelector("#chatList [data-regenmsg]").click(); true`); await until(() => store().state.messages && demo.app.store.state.threads.some((t) => (store().getMessages(t.id) || []).some((m) => /Reviewed by the Queen/.test(m.text)) && t.title.startsWith("Again")), "the regenerated answer", 15_000);
  });

  test("the page raised no errors", () => assert.deepEqual(page.errors, []));

  test("#projMenu and the mirrored menu over a live Browser page are 1:1", async () => {
    const shell = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1440, height: 900 });
    try {
      await shell.S("Page.addScriptToEvaluateOnNewDocument", { source: `(() => { const n = window.__native = { pages: {}, active: null }; window.__TAURI_INTERNALS__ = { transformCallback: () => 1, invoke: async (c, a = {}) => {
        if (!c.startsWith("browser_native_")) return c === "win_get_start_with_windows" ? false : null; const k = c.slice(15);
        if (k === "open") { n.pages[a.tabId] = 1; n.active = a.tabId; return null; } if (k === "switch") { n.active = a.tabId; return a.tabId in n.pages; } if (["configure", "clear_data", "download_action"].includes(k)) return true; return null; } }; })()` });
      const tid = seed("Mirror me"); await shell.openThread(tid); await shell.evaluate(`document.querySelector('.tab[data-tab="browser"]').click(); true`); await sleep(300);
      await shell.evaluate(`window.__hmd.browserPanel.open("https://example.com/").then(() => true)`); await shell.waitFor(`!!window.__hmd.browserPanel.liveStageInfo?.()`, 5000);
      const both = await shell.evaluate(`(async () => {
        const m = document.querySelector("#projMenu"); const s = window.__hmd.browserPanel.liveStageInfo().rect; const read = (els, label, on, off) => [...els].map((e) => ({ label: label(e), on: on(e), off: off(e) }));
        window.__hmdTestOverlayMenu = false; document.querySelector("#projPill").click(); const dom = read(m.children, (e) => e.textContent.replace(/^\\+ /, ""), (e) => e.classList.contains("on"), (e) => e.classList.contains("menu-note")); const wasOpen = !m.hidden; m.hidden = true;
        m.style.cssText = "position:fixed;left:" + (s.left + 20) + "px;top:" + (s.top + 20) + "px"; window.__hmdTestOverlayMenu = true; document.querySelector("#projPill").click(); await new Promise((r) => setTimeout(r, 120));
        const ctx = document.querySelector(".ctx-menu"); const mirror = ctx && read(ctx.querySelectorAll(".ctx-item"), (e) => e.querySelector(".ctx-label").textContent, (e) => e.classList.contains("checked"), (e) => e.classList.contains("disabled")); return { wasOpen, dom, mirror, domHidden: m.hidden }; })()`);
      assert.equal(both.wasOpen, true); assert.equal(both.domHidden, true, "the mirrored menu took over"); assert.ok(both.dom.length >= 5); assert.deepEqual(both.mirror, both.dom); assert.equal(both.dom[0].label, "Link this chat to a project");
      await shell.evaluate(`[...document.querySelectorAll(".ctx-menu .ctx-item")].find((e) => e.textContent.includes("acme-web-app")).click(); true`);
      await until(() => store().getThread(tid).projectId === project("acme-web-app").id, "the link from the mirrored menu");
    } finally { await shell.close(); }
  });
});
