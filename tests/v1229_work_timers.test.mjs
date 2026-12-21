// v1.2.29 Start Work / Stop Work timers. Real wall clock, real server, real OS processes:
//  (a) a Start timer flips the protocol and really starts the next open planned.md wave through the orchestrator
//  (b) a Stop / END NOW timer really kills a running worker process tree (process.kill(pid, 0) -> ESRCH)
//  (c) a Stop / Wind Down timer leaves active work running and blocks new work
//  (d) timers survive a restart; a timer missed while the PC slept fires on boot; stop beats start
//  (e) daily repeat never double-fires; validation & security
//  (f) headless Chrome UI: the strip, the live countdown, zero overflow, live SSE update when a timer fires
// Every test uses throwaway temp folders (never the real app data). The UI proof screenshot goes to $HMD_PROOF_DIR
// (or the temp folder) and never into the repository.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startServer } from "../server/index.mjs";
import { StateStore } from "../server/state_store.mjs";
import * as realRunners from "../server/runners.mjs";
import { protocolAllowsStart } from "../server/router.mjs";
import {
  computeNextTargetAt, normalizeWorkTimers, migrateWorkTimers, applyWorkTimersPatch, clearWorkTimers, advanceAfterFire, createWorkTimerEngine,
  workTimersView, hhmmOf, DEFAULT_WORK_TIMERS,
} from "../server/work_timers.mjs";
import { fmtCountdown, timersSummary, nextDue } from "../web/work_timers_ui.js";
import { pinToBottom } from "../web/render_utils.js";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const local = (y, mo, d, h = 0, mi = 0, s = 0, ms = 0) => new Date(y, mo - 1, d, h, mi, s, ms).getTime();
const HOUR = 3600_000;
const TOKEN = "work-timer-test-token";
// v2.3 WRK-12: the whole-plan Start Work prompt (pass 1 of a wave; later passes say "continue")
const START_RE = /^Start Work \(whole plan\): run /;

async function waitUntil(fn, ms = 5000, step = 20) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timeout after ${ms} ms`);
    await sleep(step);
  }
}
function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code !== "ESRCH"; }
}
function killQuiet(pid) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }

// ---------------------------------------------------------------------------------------------------- unit

describe("work timers: wall-clock math, normalization, validation", () => {
  test("computeNextTargetAt: later today, else tomorrow; strict; DST-safe calendar advance", () => {
    const now = local(2026, 12, 14, 8, 0);
    assert.equal(computeNextTargetAt("10:45", now), local(2026, 12, 14, 10, 45));
    assert.equal(computeNextTargetAt("06:00", now), local(2026, 12, 15, 6, 0));
    assert.equal(computeNextTargetAt("08:00", now), local(2026, 12, 15, 8, 0), "same instant -> tomorrow (never 0 ms)");
    assert.equal(computeNextTargetAt("00:00", local(2026, 12, 31, 23, 59)), local(2027, 1, 1, 0, 0), "year rollover");
    // whatever the host time zone, consecutive days always land on the same wall-clock HH:MM (no +24 h drift)
    let t = local(2026, 1, 1, 12, 0);
    for (let i = 0; i < 400; i++) {
      t = computeNextTargetAt("02:30", t);
      const d = new Date(t);
      if (d.getHours() !== 2) { assert.equal(d.getHours(), 3, "a skipped 02:30 (spring forward) fires right after the jump"); continue; }
      assert.equal(d.getMinutes(), 30);
    }
    for (const bad of ["25:99", "24:00", "9:45", "09:60", "", null, undefined, 958, "10:45:00"]) assert.throws(() => computeNextTargetAt(bad, now), /HH:MM/, String(bad));
  });

  test("normalizeWorkTimers: corruption-safe defaults", () => {
    assert.deepEqual(normalizeWorkTimers(null), { start: { ...DEFAULT_WORK_TIMERS.start }, stop: { ...DEFAULT_WORK_TIMERS.stop } });
    for (const junk of ["abc", [1, 2], 42, { start: "x", stop: [1] }]) {
      const n = normalizeWorkTimers(junk);
      assert.equal(n.start.enabled, false); assert.equal(n.stop.mode, "end_now"); assert.equal(n.stop.time, "17:00");
    }
    const n = normalizeWorkTimers({ start: { enabled: "yes", time: "99:99", repeat: "hourly", protocol: "wind_down", targetAt: "soon", projectId: "../x" },
      stop: { enabled: true, time: "17:30", repeat: "daily", mode: "kill", targetAt: 123456789, lastFiredAt: -5 } });
    assert.deepEqual(n.start, { ...DEFAULT_WORK_TIMERS.start });
    assert.equal(n.stop.enabled, true); assert.equal(n.stop.time, "17:30"); assert.equal(n.stop.repeat, "daily");
    assert.equal(n.stop.mode, "end_now"); assert.equal(n.stop.targetAt, 123456789); assert.equal(n.stop.lastFiredAt, null);
  });

  test("v2.2.2: neutral 17:00 Stop default + one-time migration off the old personal default", () => {
    assert.equal(DEFAULT_WORK_TIMERS.start.time, "09:00");
    assert.equal(DEFAULT_WORK_TIMERS.stop.time, "17:00");
    const legacy = ["09", "58"].join(":"); // the pre-v2.2.2 shipped default, built here so no source file carries it
    assert.equal(migrateWorkTimers({ stop: { enabled: false, time: legacy } }).stop.time, "17:00", "untouched legacy default migrates");
    assert.equal(migrateWorkTimers({ stop: { enabled: true, time: legacy, targetAt: 123456789 } }).stop.time, legacy, "an armed timer is kept");
    assert.equal(migrateWorkTimers({ stop: { enabled: false, time: legacy, lastFiredAt: 5000 } }).stop.time, legacy, "a fired timer is kept");
    assert.equal(migrateWorkTimers({ stop: { enabled: false, time: "18:30" } }).stop.time, "18:30", "a user-chosen time is kept");
    assert.deepEqual(migrateWorkTimers(null), normalizeWorkTimers(null));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-wt-mig-"));
    try {
      fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ settings: { workTimers: { stop: { enabled: false, time: legacy, repeat: "once", mode: "end_now" } } } }));
      const st = new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "none.json") });
      assert.equal(st.getWorkTimers().stop.time, "17:00", "StateStore load applies the migration");
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test("applyWorkTimersPatch: arm by time or exact targetAt, strict rejects, prototype keys", () => {
    const now = local(2026, 12, 14, 8, 0);
    let t = applyWorkTimersPatch(null, { stop: { time: "10:45" } }, now);
    assert.equal(t.stop.enabled, true, "setting a time arms the timer");
    assert.equal(t.stop.targetAt, local(2026, 12, 14, 10, 45));
    assert.equal(t.start.enabled, false);
    t = applyWorkTimersPatch(t, { start: { targetAt: now + 30 * 60000, protocol: "normal" } }, now);
    assert.equal(t.start.targetAt, now + 30 * 60000); assert.equal(t.start.time, "08:30"); assert.equal(t.start.protocol, "normal");
    t = applyWorkTimersPatch(t, { start: { targetAt: new Date(now + HOUR).toISOString() } }, now);
    assert.equal(t.start.targetAt, now + HOUR, "ISO targetAt");
    t = applyWorkTimersPatch(t, { stop: { mode: "wind_down" } }, now);
    assert.equal(t.stop.targetAt, local(2026, 12, 14, 10, 45), "changing only the mode keeps the target");
    t = applyWorkTimersPatch(t, { stop: { enabled: false } }, now);
    assert.equal(t.stop.targetAt, null);
    const rejects = [
      [{ stop: { time: "25:99" } }, /HH:MM/], [{ stop: { mode: "kill_all" } }, /mode/], [{ start: { protocol: "wind_down" } }, /protocol/],
      [{ start: { repeat: "hourly" } }, /repeat/], [{ stop: { enabled: "true" } }, /enabled/], [{ stop: { targetAt: now - 60000 } }, /past/],
      [{ stop: { targetAt: "not a date" } }, /targetAt/], [{ stop: { targetAt: now + 500 * 24 * HOUR } }, /too far/],
      [{ middle: {} }, /unknown key/], [{}, /start and\/or stop/], [[], /object/], [null, /object/], [{ stop: { shell: "rm" } }, /unknown stop key/],
      [{ start: { projectId: "../../etc" } }, /projectId/], [{ stop: "10:45" }, /object/],
      [JSON.parse('{"__proto__": {"polluted": 1}}'), /forbidden key '__proto__'/], [JSON.parse('{"stop": {"__proto__": {"polluted": 1}}}'), /forbidden/],
      [{ stop: { constructor: { prototype: { polluted: 1 } } } }, /forbidden key 'constructor'/],
    ];
    for (const [body, re] of rejects) assert.throws(() => applyWorkTimersPatch(t, body, now), re, JSON.stringify(body));
    assert.throws(() => applyWorkTimersPatch(t, { start: { projectId: "prj_nope" } }, now, { isKnownProject: () => false }), /unknown start.projectId/);
    assert.equal({}.polluted, undefined, "Object.prototype untouched");
    assert.deepEqual(clearWorkTimers(applyWorkTimersPatch(null, { stop: { time: "10:45" }, start: { time: "06:00" } }, now), "all").stop.enabled, false);
    assert.throws(() => clearWorkTimers(t, "both"), /kind/);
  });

  test("advanceAfterFire: once disarms; daily advances to tomorrow's HH:MM (no double fire in the same minute)", () => {
    const fired = local(2026, 12, 14, 10, 45, 0, 3);
    const once = advanceAfterFire({ ...DEFAULT_WORK_TIMERS.stop, time: "10:45", enabled: true, targetAt: local(2026, 12, 14, 10, 45) }, fired, "ok");
    assert.deepEqual([once.enabled, once.targetAt, once.lastFiredAt, once.lastResult], [false, null, fired, "ok"]);
    const daily = advanceAfterFire({ ...DEFAULT_WORK_TIMERS.stop, time: "10:45", repeat: "daily", enabled: true, targetAt: local(2026, 12, 14, 10, 45) }, fired, "ok");
    assert.equal(daily.enabled, true);
    assert.equal(daily.targetAt, local(2026, 12, 15, 10, 45));
  });

  test("engine (injected clock): stop wins a tie, daily fires once per day, a backwards clock jump is repaired", async () => {
    let now = local(2026, 12, 14, 5, 0);
    let timers = normalizeWorkTimers(null);
    const store = { getWorkTimers: () => normalizeWorkTimers(timers), setWorkTimers: (n) => { timers = normalizeWorkTimers(n); return timers; } };
    const log = [];
    const eng = createWorkTimerEngine({ store, clock: () => now, emit: (type, d) => log.push([type, d]),
      fireStart: async (t) => { log.push(["START", t.protocol]); return { ok: true, message: "started" }; },
      fireStop: async (t) => { log.push(["STOP", t.mode]); return { ok: true, message: "stopped" }; } });
    timers = applyWorkTimersPatch(timers, { start: { time: "06:00", repeat: "daily" }, stop: { time: "10:45", repeat: "daily" } }, now);
    // the PC slept from 05:00 to 11:00: both are past due in the same tick -> stop wins, start is skipped
    now = local(2026, 12, 14, 11, 0);
    await eng.tick();
    assert.deepEqual(log.filter((x) => x[0] === "START" || x[0] === "STOP"), [["STOP", "end_now"]]);
    assert.match(timers.start.lastResult, /stop wins/);
    assert.equal(timers.start.targetAt, local(2026, 12, 15, 6, 0)); assert.equal(timers.stop.targetAt, local(2026, 12, 15, 10, 45));
    const fired = log.find((x) => x[0] === "workTimers")[1].fired;
    assert.deepEqual(fired.map((f) => [f.kind, Boolean(f.skipped)]), [["stop", false], ["start", true]]);
    // next day: start fires once at 06:00, re-ticks inside the same minute never fire again
    log.length = 0;
    for (const s of [0, 1, 30, 59]) { now = local(2026, 12, 15, 6, 0, s); await eng.tick(); }
    assert.deepEqual(log.filter((x) => x[0] === "START"), [["START", "full_tilt"]]);
    assert.equal(timers.start.targetAt, local(2026, 12, 16, 6, 0));
    // concurrent ticks share one run (never a parallel double fire)
    now = local(2026, 12, 15, 10, 45);
    log.length = 0;
    await Promise.all([eng.tick(), eng.tick(), eng.tick()]);
    assert.equal(log.filter((x) => x[0] === "STOP").length, 1);
    // wall clock jumped back 3 days: the daily target is re-derived from "now" instead of stalling for days
    now = local(2026, 12, 12, 7, 0);
    await eng.tick();
    assert.equal(timers.start.targetAt, local(2026, 12, 13, 6, 0));
    assert.equal(timers.stop.targetAt, local(2026, 12, 12, 10, 45));
    // a failing action still disarms a once timer (it never re-fires every second)
    timers = applyWorkTimersPatch(clearWorkTimers(timers, "all"), { stop: { time: "07:01", repeat: "once" } }, now);
    const bad = createWorkTimerEngine({ store, clock: () => now, fireStart: async () => ({}), fireStop: async () => { throw new Error("disk locked"); } });
    now = local(2026, 12, 12, 7, 1);
    await bad.tick();
    assert.equal(timers.stop.enabled, false); assert.match(timers.stop.lastResult, /disk locked/);
    assert.deepEqual(workTimersView(timers, now).stopRemainingMs, null);
  });

  test("UI helpers: countdown text, summary pill, nearest timer", () => {
    assert.equal(fmtCountdown(0), "0s"); assert.equal(fmtCountdown(41_200), "42s"); assert.equal(fmtCountdown(54 * 60000 + 3000), "54m 03s");
    assert.equal(fmtCountdown((1 * 3600 + 54 * 60 + 3) * 1000), "1h 54m 03s"); assert.equal(fmtCountdown(-5000), "0s");
    const v = { start: { enabled: true, time: "06:00", repeat: "daily", targetAt: 5000 }, stop: { enabled: true, time: "10:45", repeat: "once", targetAt: 3000 } };
    assert.equal(timersSummary(v), "Start 06:00 ↻ · Stop 10:45");
    assert.equal(timersSummary({ start: { enabled: false }, stop: { enabled: false } }), "Timers");
    assert.deepEqual(nextDue(v, 1000), { kind: "stop", remainingMs: 2000 });
    assert.equal(nextDue({ start: { enabled: false }, stop: { enabled: false } }, 0), null);
  });
});

// ---------------------------------------------------------------------------------------------------- real server

const PROVIDERS = Object.fromEntries(["codex", "fable"].map((id) => [id, { id, available: true, tier: "flagship", defaultPrio: "burn",
  queenOnly: id === "fable", capabilities: id === "fable" ? ["queen", "review"] : ["code"] }]));
const DISPATCH = 'REPLY_TO_USER:\nStarting the wave.\n\nDISPATCH_PLAN:\n```json\n[{"task":"Ship the release notes","taskType":"fix","provider":"codex"}]\n```';
const NO_DISPATCH = "REPLY_TO_USER:\nReviewed — all good.\n\nDISPATCH_PLAN:\n```json\n[]\n```";

/** A real server on a temp dataDir: real runners (killAll / spawnTracked), a scripted fake Queen / worker model. */
async function boot(root, { queen = () => NO_DISPATCH, extra = {} } = {}) {
  const runs = [];
  let queenCalls = 0;
  const app = await startServer({
    port: 0, dataDir: path.join(root, "state"), swarmStatePath: path.join(root, "board.json"), homeDir: path.join(root, "home"), accessToken: TOKEN,
    startScheduler: false, liveSyncOptions: false,
    telemetryPaths: Object.fromEntries(["claudeRl", "fableRl", "codexRl", "codexSessions", "ownClaudeRl", "ownFableRl"].map((k) => [k, path.join(root, "no-telemetry", k)])),
    guardOptions: { launchStaggerMs: 0 },
    discover: async () => ({ clis: {}, local: {}, providers: PROVIDERS }),
    agyRunner: async () => ({ ok: false, providers: {}, buckets: {} }),
    hardwareOptions: { probe: async () => ({}), freemem: () => 32 * 1024 ** 3, gpuLiveProbe: async () => null },
    runners: { ...realRunners, startRun(opts) {
      const isQueen = opts.provider?.id === "fable";
      runs.push({ provider: opts.provider?.id, isQueen, at: Date.now() });
      const text = isQueen ? queen(queenCalls++) : "Release notes written.";
      return { runId: `fake_${runs.length}`, pid: null, promise: Promise.resolve({ ok: true, code: 0, text, steps: [], providerId: opts.provider?.id }) };
    } },
    ...extra,
  });
  const H = { "content-type": "application/json", "x-hivemind-token": TOKEN };
  const call = async (method, url, body, headers = H) => {
    const res = await fetch(app.url + url, { method, headers, body: body === undefined ? undefined : (typeof body === "string" ? body : JSON.stringify(body)) });
    let data = null; try { data = await res.json(); } catch { data = null; }
    return { status: res.status, data };
  };
  const events = [];
  const ac = new AbortController();
  const sse = await fetch(`${app.url}/api/events?token=${TOKEN}`, { signal: ac.signal });
  const reader = sse.body.getReader(); const dec = new TextDecoder(); let buf = "";
  (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read(); if (done) break;
        buf += dec.decode(value);
        let i;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, i); buf = buf.slice(i + 2);
          const type = /^event: (.+)$/m.exec(block)?.[1]; const data = /^data: (.+)$/m.exec(block)?.[1];
          if (type && data) { try { events.push({ type, data: JSON.parse(data).data, at: Date.now() }); } catch { /* partial */ } }
        }
      }
    } catch { /* aborted */ }
  })();
  const close = async () => { ac.abort(); await app.close(); };
  return { app, call, runs, events, close, store: app.store };
}

/** A real OS process tree: node (tracked as a worker run) + a node grandchild, both sleeping 30 s. */
async function spawnSleeper(label = "sleeper-bee") {
  const script = "const { spawn } = require('node:child_process'); const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore', windowsHide: true }); console.log(JSON.stringify({ parent: process.pid, child: c.pid })); setTimeout(() => {}, 30000);";
  let run;
  const info = await new Promise((resolve, reject) => {
    run = realRunners.spawnTracked(process.execPath, ["-e", script], { providerId: "codex", kind: "cli", label, onLine: (l) => { try { resolve(JSON.parse(l)); } catch { /* not the pid line */ } } });
    setTimeout(() => reject(new Error("sleeper did not start")), 8000).unref();
  });
  return { ...info, runId: run.runId, done: run.done };
}

function mkRoot(tag) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `hmd-wt-${tag}-`));
  fs.mkdirSync(path.join(root, "home"), { recursive: true });
  return root;
}
function addPlannedProject(store, root, name = "launch-app") {
  const dir = path.join(root, "projects", name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "planned.md"), "# Launch\n\n## Wave 1 — Setup\n- [x] Repo\n\n## Wave 2 — Ship\n- [ ] Release notes\n- [ ] Tag build\n");
  const proj = store.addProject({ name, path: dir });
  store.setActiveProject(proj.id);
  const th = store.addThread({ projectId: proj.id, title: "Launch work" });
  return { proj, th, dir };
}

describe("work timers on the REAL clock (real server, real processes)", () => {
  test("(a) Start timer: fires on time, flips to Full Tilt, auto-disarms, really starts the open planned.md wave", async () => {
    const root = mkRoot("start");
    const s = await boot(root, { queen: (n) => (n === 0 ? DISPATCH : NO_DISPATCH) });
    try {
      const { proj, th } = addPlannedProject(s.store, root);
      s.store.setProtocol("wind_down"); // paused before the timer: the start timer must resume work
      const target = Date.now() + 1200;
      const r = await s.call("POST", "/api/work-timers", { start: { targetAt: target, protocol: "full_tilt", repeat: "once", projectId: proj.id, threadId: th.id } });
      assert.equal(r.status, 200, JSON.stringify(r.data));
      assert.equal(r.data.start.enabled, true); assert.equal(r.data.start.targetAt, target);
      assert.ok(r.data.startRemainingMs > 800 && r.data.startRemainingMs <= 1200, `startRemainingMs ${r.data.startRemainingMs}`);
      assert.equal(r.data.stopRemainingMs, null);
      await waitUntil(() => s.events.some((e) => e.type === "workTimers" && e.data.start?.targetAt === target), 2000); // SSE broadcast on save
      await sleep(600);
      assert.equal(s.store.getProtocol(), "wind_down", "never fires early");
      assert.equal(s.store.getMessages(th.id).length, 0);
      const fired = await waitUntil(() => s.store.getWorkTimers().start.lastFiredAt, 4000);
      const lateMs = fired - target;
      assert.ok(lateMs >= 0 && lateMs < 1000, `fired ${lateMs} ms after the target`);
      assert.equal(s.store.getProtocol(), "full_tilt");
      const st = (await s.call("GET", "/api/work-timers")).data;
      assert.deepEqual([st.start.enabled, st.start.targetAt, st.startRemainingMs], [false, null, null], "once -> disarmed");
      assert.match(st.start.lastResult, /Start timer fired \(\d\d:\d\d\) — switched to Full Tilt · running every open planned\.md wave, starting with “Wave 2 — Ship”/);
      // the real orchestrator path ran: the Start button's message, Queen Bee's turn, and a bee dispatched under Full Tilt
      const userMsgs = s.store.getMessages(th.id).filter((m) => m.role === "user" && START_RE.test(m.text));
      assert.equal(userMsgs.length, 1);
      assert.match(userMsgs[0].text, /^Start Work \(whole plan\): run wave 2 of 2 in planned\.md: Wave 2 — Ship \(0\/2 done\)\./, "the shared whole-plan prompt (same as the Start button)");
      await waitUntil(() => s.runs.some((x) => x.provider === "codex"), 5000);
      await waitUntil(() => s.store.getMessages(th.id).some((m) => m.role === "queen"), 5000);
      assert.ok(s.runs.find((x) => x.isQueen).at >= target, "Queen Bee started only after the target");
      const ev = s.events.find((e) => e.type === "work_timer_fired");
      assert.equal(ev.data.kind, "start"); assert.equal(ev.data.wave, "Wave 2 — Ship");
      assert.ok(s.events.some((e) => e.type === "protocol" && e.data.protocol === "full_tilt"), "SSE protocol event");
      console.log(`# (a) start timer fired ${lateMs} ms after target; protocol=full_tilt; wave message sent; ${s.runs.length} model run(s)`);
      // a Start timer saved with only a thread follows that thread's project, even when another project is active now
      const other = addPlannedProject(s.store, root, "other-app");
      assert.equal(s.store.state.activeProjectId, other.proj.id);
      await waitUntil(() => !s.store.getPlanRun(proj.id)?.active && !s.app.orchestrator.isThreadBusy(th.id), 15000); // the first whole-plan run settles (auto passes)
      assert.equal((await s.call("POST", "/api/work-timers", { start: { targetAt: Date.now() + 300, protocol: "normal", threadId: th.id } })).status, 200);
      await waitUntil(() => s.store.getMessages(th.id).filter((m) => m.role === "user" && START_RE.test(m.text)).length === 2, 4000);
      assert.equal(s.store.getMessages(other.th.id).length, 0, "the other (active) project was not started");
      assert.equal(s.store.getProtocol(), "normal");
    } finally { await s.close(); await rmDirRetry(root); }
  });

  test("(b) Stop timer END NOW: kills a REAL running worker process tree, marks the bee stopped, blocks new work", async () => {
    const root = mkRoot("endnow");
    const s = await boot(root, { queen: () => DISPATCH });
    let sl = null;
    try {
      const { th } = addPlannedProject(s.store, root);
      s.store.setProtocol("full_tilt");
      sl = await spawnSleeper();
      s.store.upsertWorker({ id: "worker-sleeper", name: "Sleeper Bee", threadId: th.id, role: "worker", providerId: "codex", task: "Long build (sleeps 30 s)", status: "working", startedAt: Date.now(), runId: sl.runId });
      assert.ok(alive(sl.parent) && alive(sl.child), "worker process tree running");
      assert.ok(realRunners.listRuns().some((r) => r.runId === sl.runId && r.pid === sl.parent), "tracked as an active run");
      const target = Date.now() + 1200;
      const r = await s.call("POST", "/api/work-timers", { stop: { targetAt: target, mode: "end_now" } });
      assert.equal(r.status, 200, JSON.stringify(r.data));
      await sleep(700);
      assert.ok(alive(sl.parent) && alive(sl.child), "not killed early");
      assert.equal(s.store.getProtocol(), "full_tilt");
      await sleep(1800); // ~2.5 s after arming
      assert.equal(s.store.getProtocol(), "end_now");
      await waitUntil(() => !alive(sl.parent) && !alive(sl.child), 4000);
      for (const pid of [sl.parent, sl.child]) assert.throws(() => process.kill(pid, 0), (e) => e.code === "ESRCH", `pid ${pid} is dead (ESRCH)`);
      const exit = await sl.done;
      assert.equal(exit.stopped, true, "the run was stopped by the kill path");
      assert.equal(realRunners.listRuns().length, 0);
      assert.equal(s.store.getWorker("worker-sleeper").status, "stopped");
      const st = s.store.getWorkTimers().stop;
      assert.ok(st.lastFiredAt >= target && st.lastFiredAt - target < 1000, `fired ${st.lastFiredAt - target} ms after target`);
      assert.deepEqual([st.enabled, st.targetAt], [false, null]);
      assert.match(st.lastResult, /Stop timer fired \(\d\d:\d\d\) — all work stopped \(1 bee stopped · 1 process tree killed\)/);
      const ev = s.events.find((e) => e.type === "work_timer_fired");
      assert.equal(ev.data.kind, "stop"); assert.equal(ev.data.mode, "end_now"); assert.equal(ev.data.killed, 1);
      // no new work: router gate, a scheduled run, and a real chat turn whose Queen plans a bee
      assert.equal(protocolAllowsStart(s.store.getProtocol()).ok, false);
      const task = s.app.scheduler.create({ title: "Nightly", prompt: "run tests", schedule: { kind: "daily", timeHHMM: "23:00" } });
      assert.equal((await s.app.scheduler.run(task.id)).lastStatus, "skipped");
      const before = s.runs.filter((x) => !x.isQueen).length;
      assert.equal((await s.call("POST", `/api/threads/${th.id}/message`, { text: "Please build the release" })).status, 202);
      await waitUntil(() => s.store.getMessages(th.id).some((m) => m.role === "queen"), 5000);
      await sleep(400);
      assert.equal(s.runs.filter((x) => !x.isQueen).length, before, "no worker process started while END NOW is active");
      console.log(`# (b) END NOW timer fired ${st.lastFiredAt - target} ms after target; worker pids ${sl.parent}+${sl.child} -> ESRCH`);
    } finally {
      if (sl) { killQuiet(sl.child); killQuiet(sl.parent); }
      await s.close(); await rmDirRetry(root);
    }
  });

  test("(c) Stop timer Wind Down: active work keeps running, nothing new starts", async () => {
    const root = mkRoot("wind");
    const s = await boot(root, { queen: () => DISPATCH });
    let sl = null;
    try {
      const { th } = addPlannedProject(s.store, root);
      sl = await spawnSleeper("wind-down-bee");
      s.store.upsertWorker({ id: "worker-wind", threadId: th.id, role: "worker", providerId: "codex", task: "Long build", status: "working", startedAt: Date.now(), runId: sl.runId });
      const target = Date.now() + 1200;
      assert.equal((await s.call("POST", "/api/work-timers", { stop: { targetAt: target, mode: "wind_down" } })).status, 200);
      await waitUntil(() => s.store.getWorkTimers().stop.lastFiredAt, 4000);
      assert.equal(s.store.getProtocol(), "wind_down");
      await sleep(800);
      assert.ok(alive(sl.parent) && alive(sl.child), "active work NOT killed mid-flight");
      assert.equal(s.store.getWorker("worker-wind").status, "working");
      assert.ok(realRunners.listRuns().some((r) => r.runId === sl.runId));
      const gate = protocolAllowsStart("wind_down");
      assert.equal(gate.ok, false); assert.match(gate.reason, /starting none/);
      // a real chat turn whose Queen plans a bee: the bee is blocked by Wind Down, no worker process starts
      assert.equal((await s.call("POST", `/api/threads/${th.id}/message`, { text: "Build the release" })).status, 202);
      await waitUntil(() => s.runs.some((x) => x.isQueen), 5000);
      await waitUntil(() => s.store.state.workers.some((w) => w.threadId === th.id && w.id !== "worker-wind" && w.role === "worker"), 5000).catch(() => null);
      await sleep(600);
      assert.equal(s.runs.filter((x) => !x.isQueen).length, 0, "no new worker started under Wind Down");
      assert.match(s.events.find((e) => e.type === "work_timer_fired").data.message, /Wind Down/);
      console.log(`# (c) Wind Down timer fired; worker pid ${sl.parent} still alive; 0 new workers started`);
      // a Wind Down timer never loosens an END NOW that is already active
      s.store.setProtocol("end_now");
      assert.equal((await s.call("POST", "/api/work-timers", { stop: { targetAt: Date.now() + 300, mode: "wind_down" } })).status, 200);
      await waitUntil(() => s.events.filter((e) => e.type === "work_timer_fired").length === 2, 4000);
      assert.equal(s.store.getProtocol(), "end_now");
      assert.match(s.store.getWorkTimers().stop.lastResult, /End Now is already active/);
    } finally {
      try { await realRunners.killAll(); } catch { /* best effort */ }
      if (sl) { await waitUntil(() => !alive(sl.parent), 4000).catch(() => null); killQuiet(sl.child); killQuiet(sl.parent); }
      await s.close(); await rmDirRetry(root);
    }
  });

  test("(d) persistence: a timer survives a restart and fires on time; missed-while-asleep fires on boot; stop beats start", async () => {
    const root = mkRoot("restart");
    let s1 = await boot(root);
    let s2 = null; let s3 = null;
    try {
      const target = Date.now() + 1800;
      assert.equal((await s1.call("POST", "/api/work-timers", { stop: { targetAt: target, mode: "end_now" } })).status, 200);
      await s1.close(); s1 = null;
      const check1 = new StateStore({ dataDir: path.join(root, "state"), swarmStatePath: path.join(root, "board.json") });
      let onDisk;
      try { onDisk = check1.state.settings.workTimers.stop; } finally { check1.close(); }
      assert.deepEqual([onDisk.enabled, onDisk.targetAt, onDisk.lastFiredAt], [true, target, null], "saved, not fired by the closed server");
      s2 = await boot(root);
      const view = (await s2.call("GET", "/api/work-timers")).data;
      assert.equal(view.stop.targetAt, target, "server #2 loaded the saved timer");
      assert.equal(s2.store.getProtocol(), "normal");
      const fired = await waitUntil(() => s2.store.getWorkTimers().stop.lastFiredAt, 5000);
      assert.ok(fired >= target && fired - target < 1000, `server #2 fired ${fired - target} ms after the target`);
      assert.equal(s2.store.getProtocol(), "end_now");
      console.log(`# (d) restart: server #2 fired the saved stop timer ${fired - target} ms after target`);

      // PC woke up long after BOTH timers (start 06:00-style and stop 10:45-style): stop fires on boot, start is skipped
      const { th } = addPlannedProject(s2.store, root);
      s2.store.setProtocol("normal");
      await s2.close(); s2 = null;
      const editSt = new StateStore({ dataDir: path.join(root, "state"), swarmStatePath: path.join(root, "board.json") });
      try {
        const now = Date.now();
        editSt.state.settings.workTimers = {
          start: { enabled: true, time: hhmmOf(now - 4 * HOUR), repeat: "once", protocol: "full_tilt", targetAt: now - 4 * HOUR, projectId: null, threadId: th.id, lastFiredAt: null },
          stop: { enabled: true, time: hhmmOf(now - HOUR), repeat: "once", mode: "end_now", targetAt: now - HOUR, lastFiredAt: null },
        };
        editSt.save();
      } finally { editSt.close(); }
      const bootAt = Date.now();
      s3 = await boot(root);
      const firedOnBoot = await waitUntil(() => s3.store.getWorkTimers().stop.lastFiredAt, 3000);
      assert.ok(firedOnBoot - bootAt < 2000, `fired ${firedOnBoot - bootAt} ms after boot`);
      assert.equal(s3.store.getProtocol(), "end_now", "stop wins");
      const t3 = s3.store.getWorkTimers();
      assert.equal(t3.start.enabled, false); assert.match(t3.start.lastResult, /stop wins/);
      await sleep(500);
      assert.equal(s3.store.getMessages(th.id).filter((m) => START_RE.test(m.text || "")).length, 0, "no work resumed past the stop deadline");
      assert.equal(s3.runs.length, 0);
      console.log(`# (d) woke past both timers: stop fired ${firedOnBoot - bootAt} ms after boot, start skipped (stop wins)`);
    } finally {
      for (const s of [s1, s2, s3]) { try { await s?.close(); } catch { /* closed */ } }
      await rmDirRetry(root);
    }
  });

  test("(e) daily repeat on the real clock fires once and re-arms for tomorrow; API validation & security", async () => {
    const root = mkRoot("daily");
    const s = await boot(root);
    try {
      const target = Date.now() + 1200;
      let r = await s.call("POST", "/api/work-timers", { stop: { targetAt: target, mode: "wind_down", repeat: "daily" } });
      assert.equal(r.status, 200);
      assert.equal(r.data.stop.time, hhmmOf(target));
      await waitUntil(() => s.store.getWorkTimers().stop.lastFiredAt, 4000);
      await sleep(1500); // more heartbeats inside the same minute
      const fires = s.events.filter((e) => e.type === "work_timer_fired");
      assert.equal(fires.length, 1, "fired exactly once");
      const st = s.store.getWorkTimers().stop;
      assert.equal(st.enabled, true, "daily stays armed");
      assert.equal(st.targetAt, computeNextTargetAt(st.time, st.lastFiredAt));
      assert.ok(st.targetAt - st.lastFiredAt > 22 * HOUR && st.targetAt - st.lastFiredAt <= 25 * HOUR, "next run is tomorrow");

      const readTimers = () => { const st2 = new StateStore({ dataDir: path.join(root, "state"), swarmStatePath: path.join(root, "board.json") }); try { return JSON.stringify(st2.state.settings.workTimers); } finally { st2.close(); } };
      const before = readTimers();
      const bad = [
        { stop: { time: "25:99" } }, { stop: { mode: "kill" } }, { start: { protocol: "turbo" } }, { stop: { repeat: "weekly" } },
        { stop: { targetAt: Date.now() - 60_000 } }, { start: { projectId: "prj_missing" } }, { start: { threadId: "thr_missing" } },
        { stop: { exec: "calc.exe" } }, { other: true },
        '{"__proto__": {"polluted": true}}', '{"stop": {"__proto__": {"polluted": true}, "time": "10:45"}}', '{"start": {"constructor": {"prototype": {"polluted": true}}}}',
      ];
      for (const body of bad) {
        const res = await s.call("POST", "/api/work-timers", body);
        assert.equal(res.status, 400, `${typeof body === "string" ? body : JSON.stringify(body)} -> ${res.status} ${JSON.stringify(res.data)}`);
      }
      assert.equal({}.polluted, undefined, "Object.prototype untouched");
      assert.equal((await s.call("POST", "/api/work-timers", "{not json")).status, 400);
      assert.equal((await s.call("GET", "/api/work-timers", undefined, {})).status, 401, "missing token");
      assert.equal((await s.call("POST", "/api/work-timers", { stop: { time: "10:45" } }, { "content-type": "application/json", "x-hivemind-token": "wrong" })).status, 401, "wrong token");
      assert.equal((await s.call("POST", "/api/work-timers", JSON.stringify({ stop: { time: "10:45" } }), { "content-type": "text/plain", "x-hivemind-token": TOKEN })).status, 415, "JSON content-type required");
      assert.equal((await s.call("DELETE", "/api/work-timers", undefined, { "x-hivemind-token": TOKEN })).status, 404);
      assert.equal((await s.call("DELETE", "/api/work-timers/everything", undefined, { "x-hivemind-token": TOKEN })).status, 404);
      assert.equal(readTimers(), before, "rejected requests never touched persisted state");
      // DELETE cancels cleanly
      assert.equal((await s.call("POST", "/api/work-timers", { start: { time: "06:00" } })).status, 200);
      r = await s.call("DELETE", "/api/work-timers/stop", undefined, { "x-hivemind-token": TOKEN });
      assert.deepEqual([r.status, r.data.stop.enabled, r.data.start.enabled], [200, false, true]);
      r = await s.call("DELETE", "/api/work-timers/all", undefined, { "x-hivemind-token": TOKEN });
      assert.deepEqual([r.data.stop.enabled, r.data.start.enabled, r.data.startRemainingMs], [false, false, null]);
      assert.ok(s.app.workTimers.running);
    } finally { await s.close(); await rmDirRetry(root); }
    // clean stop(): the engine is not running after close (no dangling timer keeps Node alive)
    assert.equal(s.app.workTimers.running, false);
  });
});

// ---------------------------------------------------------------------------------------------------- headless Chrome UI

describe("work timers UI (real headless Chrome)", { skip: findBrowser() ? false : "no Chrome / Edge found" }, () => {
  test("(f) the Timers strip: set Start + Stop, live ticking countdown, zero overflow, live SSE update when a timer fires", async () => {
    const demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app", "billing-service"] }, serverOptions: { requireAuth: true } });
    let page = null;
    try {
      page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1440, height: 900 });
      await page.waitFor(`document.readyState === "complete" && !!window.__hmd && !!document.getElementById("wtPill")`, 20000);
      await page.waitFor(`document.getElementById("wtSummary").textContent === "Timers"`, 5000);
      const vis = await page.evaluate(`(() => { const r = document.getElementById("wtPill").getBoundingClientRect(); return r.width >= 24 && r.height >= 24; })()`);
      assert.ok(vis, "⏱ icon visible in the Protocol & Wave card");
      assert.equal(await page.evaluate(`document.getElementById("wtCountdown").hidden`), true, "no countdown while nothing is armed");
      assert.equal(await page.evaluate(`document.getElementById("wtPanel").hidden`), true, "collapsed by default");
      await page.evaluate(`document.getElementById("wtPill").click(); true`);
      await page.waitFor(`!document.getElementById("wtPanel").hidden`, 3000);
      // Start timer: 2 h from now, daily, Full Tilt (UI path)
      const hm = (ms) => { const d = new Date(ms); return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; };
      const startHM = hm(Date.now() + 2 * HOUR + 60_000);
      await page.evaluate(`(() => { const set = (id, v) => { const el = document.getElementById(id); el.value = v; el.dispatchEvent(new Event("change", { bubbles: true })); }; set("wtStartTime", ${JSON.stringify(startHM)}); set("wtStartRepeat", "daily"); set("wtStartProto", "full_tilt"); document.getElementById("wtStartSet").click(); return true; })()`);
      await waitUntil(() => demo.app.store.getWorkTimers().start.enabled, 4000);
      const st = demo.app.store.getWorkTimers().start;
      assert.deepEqual([st.time, st.repeat, st.protocol, st.projectId], [startHM, "daily", "full_tilt", demo.projectId]);
      await page.waitFor(`document.getElementById("wtSummary").textContent.startsWith("Start ${startHM}")`, 4000);
      // Stop timer: 1 h from now, End Now (UI path)
      const stopHM = hm(Date.now() + HOUR + 60_000);
      await page.evaluate(`(() => { const el = document.getElementById("wtStopTime"); el.value = ${JSON.stringify(stopHM)}; document.getElementById("wtStopMode").value = "end_now"; document.getElementById("wtStopSet").click(); return true; })()`);
      await waitUntil(() => demo.app.store.getWorkTimers().stop.enabled, 4000);
      assert.equal(demo.app.store.getWorkTimers().stop.time, stopHM);
      await page.waitFor(`document.getElementById("wtSummary").textContent.includes("Stop ${stopHM}")`, 4000);
      await page.waitFor(`!document.getElementById("wtCountdown").hidden && /^stop in /.test(document.getElementById("wtCountdown").textContent)`, 4000);
      // the countdown really ticks every second
      const c1 = await page.evaluate(`document.getElementById("wtCountdown").textContent`);
      await sleep(1300);
      const c2 = await page.evaluate(`document.getElementById("wtCountdown").textContent`);
      assert.notEqual(c1, c2, `countdown ticks (${c1} -> ${c2})`);
      // zero horizontal overflow at 1440 and at a narrow window
      const overflow = `(() => { const out = []; const chk = (el, n) => { if (el && el.scrollWidth > el.clientWidth + 1) out.push(n + ":" + el.scrollWidth + ">" + el.clientWidth); };
        chk(document.documentElement, "doc"); chk(document.getElementById("workTimers"), "wt"); chk(document.getElementById("wtPanel"), "panel"); chk(document.getElementById("wtPill"), "pill");
        chk(document.querySelector(".card.proto"), "card"); document.querySelectorAll(".wt-row").forEach((r, i) => chk(r, "row" + i));
        const card = document.querySelector(".card.proto").getBoundingClientRect(); document.querySelectorAll("#workTimers *").forEach((el) => { const r = el.getBoundingClientRect(); if (r.width && (r.right > card.right + 1 || r.left < card.left - 1)) out.push("escapes:" + (el.id || el.className)); });
        return out; })()`;
      assert.deepEqual(await page.evaluate(overflow), [], "no overflow at 1440x900");
      // make the Protocol & Wave pane taller by dragging the splitter under it (as a user would), so the proof shows the open rows
      const sp = await page.evaluate(`(() => { const pane = document.getElementById("workTimers").closest(".dock-pane"); if (!pane) return null; const pr = pane.getBoundingClientRect();
        const s = [...document.querySelectorAll(".dock-splitter")].map((el) => ({ el, r: el.getBoundingClientRect() })).find(({ r }) => Math.abs(r.top - pr.bottom) < 12 && r.left < pr.right && r.right > pr.left && r.width > r.height);
        return s ? { x: Math.round(pr.left + pr.width / 2), y: Math.round(s.r.top + s.r.height / 2) } : null; })()`);
      if (sp) { await page.mouse("mouseMoved", sp.x, sp.y, { buttons: 0 }); await page.mouse("mousePressed", sp.x, sp.y); for (let i = 1; i <= 8; i++) await page.mouse("mouseMoved", sp.x, sp.y + i * 20); await page.mouse("mouseReleased", sp.x, sp.y + 160, { buttons: 0 }); await sleep(400); }
      // v1.2.29: pressing the splitter is a click outside the panel, which collapses it back to ⏱ — reopen it
      if (await page.evaluate(`document.getElementById("wtPanel").hidden`)) { await page.evaluate(`document.getElementById("wtPill").click(); true`); await page.waitFor(`!document.getElementById("wtPanel").hidden`, 2000); }
      await page.evaluate(`document.getElementById("wtPanel").scrollIntoView({ block: "nearest" }); true`);
      assert.deepEqual(await page.evaluate(overflow), [], "no overflow after resizing the pane");
      // arm a stop timer 4 s out (exact target, like the +30m / +1h presets) and watch it fire live over SSE
      const target = Date.now() + 4000;
      const r = await fetch(`${demo.url}/api/work-timers`, { method: "POST", headers: { "content-type": "application/json", "x-hivemind-token": demo.app.accessToken }, body: JSON.stringify({ stop: { targetAt: target, mode: "end_now" } }) });
      assert.equal(r.status, 200);
      await page.waitFor(`/^stop in [1-4]s$/.test(document.getElementById("wtCountdown").textContent)`, 3000);
      await page.waitFor(`document.getElementById("wtStopTime").value === ${JSON.stringify(hm(target))}`, 3000); // open rows follow an external change
      const proofDir = process.env.HMD_PROOF_DIR || os.tmpdir();
      await page.screenshot(path.join(proofDir, "v1229_work_timers_armed.png"));
      await page.waitFor(`!document.getElementById("toast").hidden && document.getElementById("toast").textContent.startsWith("Stop timer fired")`, 8000);
      assert.ok(Date.now() >= target);
      await page.waitFor(`document.querySelector('#protoSeg button[data-p="end_now"]').classList.contains("on")`, 4000);
      await page.waitFor(`!document.getElementById("wtSummary").textContent.includes("Stop") && /^start in /.test(document.getElementById("wtCountdown").textContent)`, 4000);
      assert.equal(await page.evaluate(`document.querySelector('.wt-row[data-kind="stop"] .wt-st').textContent`), "fired");
      assert.equal(demo.app.store.getProtocol(), "end_now");
      assert.ok(!demo.app.store.state.workers.some((w) => ["working", "queued", "starting"].includes(w.status)), "every active bee stopped");
      const proof = path.join(proofDir, "v1229_work_timers_proof.png");
      await page.screenshot(proof);
      assert.ok(fs.statSync(proof).size > 20_000);
      const dims = fs.readFileSync(proof);
      assert.deepEqual([dims.readUInt32BE(16), dims.readUInt32BE(20)], [1440, 900], "full-window 1440x900 PNG");
      console.log(`# (f) UI proof: ${proof}`);
      // narrow window: still zero overflow
      await page.viewport(900, 900);
      await sleep(500);
      assert.deepEqual(await page.evaluate(overflow), [], "no overflow at 900 px wide");
      assert.deepEqual(page.errors.filter((e) => !/favicon|ERR_ABORTED/i.test(String(e))), [], "no page errors");
    } finally {
      const removed = await page?.close();
      assert.notEqual(removed, false, "temp Chrome profile removed");
      try { await demo.close(); } catch { /* closed */ }
      await rmDirRetry(demo.dataDir);
    }
  });
});

// ---------------------------------------------------------------- v1.2.29 UX polish: compact ⏱ icon + chat breathing room

/** Resolves after two rendering frames, so content-visibility placeholders of visible messages have been laid out. */
const SETTLE_FRAMES = `new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))`;

describe("v1.2.29 UX polish (real headless Chrome 1440x900): compact ⏱ timer icon + Antigravity-style chat bottom room", { skip: findBrowser() ? false : "no Chrome / Edge found" }, () => {
  test("(g) ⏱ closed by default (zero extra height), opens the panel, closes on ⏱ / Escape / outside click; newest message scrolls to the middle", async () => {
    const demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app", "billing-service"] }, serverOptions: { requireAuth: true } });
    let page = null;
    try {
      // a longer conversation so the chat really overflows the view
      for (let i = 1; i <= 8; i++) {
        demo.app.store.addMessage(demo.threadId, { role: "user", text: `Follow-up ${i}: can you double-check the session refresh path once more and summarise what changed?` });
        demo.app.store.addMessage(demo.threadId, { role: "queen", text: `Round ${i} summary:\n- Verified SessionVerify.ts refresh ordering\n- Token cache invalidated on logout\n- Load test p95 stays under 120 ms\n\nNext: re-run the auth suite and close the wave.`, meta: { providerId: "fable" } });
      }
      page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1440, height: 900 });
      await page.waitFor(`document.readyState === "complete" && !!window.__hmd && !!document.getElementById("wtPill") && document.querySelectorAll("#chatList .msg").length > 16`, 20000);
      await sleep(600); // the load-time stick-to-bottom settles (content-visibility)
      await page.waitFor(`document.getElementById("wtSummary").textContent === "Timers"`, 5000);
      await page.evaluate(`(() => { document.querySelectorAll(".dock-undo").forEach((c) => { c.hidden = true; }); return true; })()`);
      const geo = `(() => { const q = (s) => document.querySelector(s); const r = (el) => el.getBoundingClientRect();
        const pill = r(q("#wtPill")), row = r(q(".proto-row")), card = r(q(".card.proto")), wave = r(q("#waveBox")), wt = q("#workTimers");
        return { pillW: pill.width, pillH: pill.height, onRow: pill.top >= row.top - 1 && pill.bottom <= row.bottom + 1, pillInCard: pill.right <= card.right + 1,
          wtH: r(wt).height, wtDisplay: getComputedStyle(wt).display, panelHidden: q("#wtPanel").hidden, expanded: q("#wtPill").getAttribute("aria-expanded"),
          waveGap: wave.top - row.bottom, cardH: card.height, tip: q("#wtPill").dataset.tip, dot: q("#wtDot").hidden }; })()`;
      const closed = await page.evaluate(geo);
      assert.equal(closed.panelHidden, true, "panel closed on load");
      assert.equal(closed.expanded, "false");
      assert.equal(closed.wtDisplay, "none", "closed strip is display:none");
      assert.equal(closed.wtH, 0, "zero extra height while closed");
      assert.ok(closed.onRow && closed.pillInCard, "⏱ sits on the Start / protocol row inside the card");
      assert.ok(closed.pillW <= 32 && closed.pillH >= 24 && closed.pillH <= 30, `compact icon (${closed.pillW}x${closed.pillH})`);
      assert.ok(closed.waveGap <= 12, `the wave box follows the protocol row directly (gap ${closed.waveGap}px)`);
      assert.equal(closed.tip, "Start & stop work timers");
      assert.equal(closed.dot, true, "no armed dot while nothing is armed");
      console.log(`# (g) closed: icon ${closed.pillW}x${closed.pillH}, strip height ${closed.wtH}px, row->wave gap ${closed.waveGap}px, card ${closed.cardH}px`);

      // v1.2.30: measure only after two real rendering frames. Under a loaded full-suite run (first seen once the 30 px
      // chat header landed), a late chat re-render left the fresh .msg nodes at their 120 px content-visibility
      // placeholder until the next frame. The scroll position, pinned against the real heights, then read 115 px "into
      // the room" (a 131 px gap) although the settled page is right (16 px).
      await page.evaluate(SETTLE_FRAMES);
      // ---- auto stick-to-bottom on load pins the content end at the rest point (v1.2.34: 40 % of a tall view above the composer), not into the room
      const pinned = await page.evaluate(`(() => { const sc = document.getElementById("chatScroll"); const msgs = document.querySelectorAll("#chatList .msg"); const m = msgs[msgs.length - 1].getBoundingClientRect();
        return { gap: sc.getBoundingClientRect().bottom - m.bottom, room: sc.scrollHeight - sc.clientHeight - sc.scrollTop, view: sc.clientHeight }; })()`);
      const restGap = pinned.view >= 560 ? Math.round(pinned.view * 0.4) : 16; // v1.2.34: rests 40 % of the view above the composer on tall views
      assert.ok(pinned.gap >= restGap - 4 && pinned.gap <= restGap + 74, `auto-pin: newest message rests ${restGap}px above the composer (${Math.round(pinned.gap)}px)`);
      assert.ok(pinned.room >= 150, `... with the breathing room still below to scroll into (${Math.round(pinned.room)}px)`);
      // ---- chat breathing room: scroll to scrollHeight -> the newest message lands in the upper/middle of the chat
      const scroll = `(() => { const sc = document.getElementById("chatScroll"); sc.scrollTop = sc.scrollHeight; sc.dispatchEvent(new Event("scroll")); return true; })()`;
      await page.evaluate(scroll); await sleep(300); await page.evaluate(SETTLE_FRAMES); await page.evaluate(scroll); await sleep(200); await page.evaluate(SETTLE_FRAMES);
      const room = await page.evaluate(`(() => { const sc = document.getElementById("chatScroll"); const msgs = document.querySelectorAll("#chatList .msg"); const last = msgs[msgs.length - 1];
        const s = sc.getBoundingClientRect(), m = last.getBoundingClientRect(), comp = (document.querySelector(".composer") || sc).getBoundingClientRect();
        return { clearance: s.bottom - m.bottom, aboveComposer: comp.top - m.bottom, view: s.height, msgBottomFrac: (m.bottom - s.top) / s.height, atMax: Math.abs(sc.scrollHeight - sc.clientHeight - sc.scrollTop) <= 1, pad: parseFloat(getComputedStyle(document.getElementById("chatList")).paddingBottom) }; })()`);
      assert.ok(room.atMax, "scrolled all the way down");
      assert.ok(room.clearance >= 200, `newest message >= 200 px above the chat bottom (${room.clearance}px)`);
      assert.ok(room.aboveComposer >= 200, `newest message >= 200 px above the composer (${room.aboveComposer}px)`);
      assert.ok(room.msgBottomFrac <= 0.7, `newest message in the upper/middle of the view (${room.msgBottomFrac.toFixed(2)})`);
      console.log(`# (g) chat: padding-bottom ${room.pad}px, newest msg ${Math.round(room.clearance)}px above chat bottom (${Math.round(room.aboveComposer)}px above composer), view ${Math.round(room.view)}px`);
      const proofDir = process.env.HMD_V1229_PROOF_DIR || process.env.HMD_PROOF_DIR || os.tmpdir();
      const shot1 = path.join(proofDir, "v1229_final_collapsed_scroll.png");
      await page.evaluate(`(() => { const t = document.getElementById("tooltip"); if (t) t.hidden = true; return true; })()`);
      await page.screenshot(shot1);

      // ---- open with ⏱
      await page.evaluate(`document.getElementById("wtPill").click(); true`);
      await page.waitFor(`!document.getElementById("wtPanel").hidden`, 3000);
      const open = await page.evaluate(geo);
      assert.equal(open.expanded, "true");
      assert.ok(open.wtH > 60, `panel open (${open.wtH}px)`);
      assert.equal(await page.evaluate(`["wtStartTime", "wtStopTime", "wtStartSet", "wtStopSet", "wtSummary"].every((id) => { const r = document.getElementById(id).getBoundingClientRect(); return r.width > 0 && r.height > 0; })`), true, "Start / Stop rows + summary header shown");
      assert.equal(await page.evaluate(`document.querySelectorAll("#wtPanel [data-wt-quick]").length`), 3, "quick stop +30m / +1h / +2h");
      // Escape closes
      await page.evaluate(`(() => { document.getElementById("wtStartTime").focus(); document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); return true; })()`);
      await page.waitFor(`document.getElementById("wtPanel").hidden && document.getElementById("workTimers").hidden`, 2000);
      assert.equal(await page.evaluate(`document.activeElement && document.activeElement.id`), "wtPill", "focus returns to ⏱");
      assert.equal((await page.evaluate(geo)).wtH, 0, "back to zero height");
      // ⏱ toggles closed again
      await page.evaluate(`document.getElementById("wtPill").click(); true`);
      await page.waitFor(`!document.getElementById("wtPanel").hidden`, 2000);
      await page.evaluate(`document.getElementById("wtPill").click(); true`);
      await page.waitFor(`document.getElementById("wtPanel").hidden`, 2000);
      // a real click inside keeps it open; a real click outside (on the chat) closes it
      await page.evaluate(`document.getElementById("wtPill").click(); true`);
      await page.waitFor(`!document.getElementById("wtPanel").hidden`, 2000);
      const at = async (expr) => { const p = await page.evaluate(`(() => { const r = (${expr}).getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`); await page.mouse("mouseMoved", p.x, p.y, { buttons: 0 }); await page.mouse("mousePressed", p.x, p.y); await page.mouse("mouseReleased", p.x, p.y, { buttons: 0 }); };
      assert.equal(await page.evaluate(`(() => { const r = document.getElementById("wtSummary").getBoundingClientRect(); return document.getElementById("workTimers").contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)); })()`), true, "summary header is hit-testable");
      await at(`document.getElementById("wtSummary")`); await sleep(150);
      assert.equal(await page.evaluate(`document.getElementById("wtPanel").hidden`), false, "a click inside the panel keeps it open");
      await at(`document.getElementById("chatScroll")`);
      await page.waitFor(`document.getElementById("wtPanel").hidden`, 2000);
      // arm a stop timer: the closed ⏱ shows a red dot (no extra row) and the tooltip carries the summary
      const r = await fetch(`${demo.url}/api/work-timers`, { method: "POST", headers: { "content-type": "application/json", "x-hivemind-token": demo.app.accessToken }, body: JSON.stringify({ stop: { targetAt: Date.now() + 2 * HOUR, mode: "wind_down" } }) });
      assert.equal(r.status, 200);
      await page.waitFor(`!document.getElementById("wtDot").hidden && document.getElementById("wtDot").dataset.kind === "stop"`, 4000);
      const armed = await page.evaluate(geo);
      assert.equal(armed.wtH, 0, "armed + closed: still zero extra height");
      assert.match(armed.tip, /^Start & stop work timers — Stop \d\d:\d\d$/);
      // give the Protocol & Wave pane room (drag the splitter under it, as a user would), then open ⏱ for the second proof
      const sp = await page.evaluate(`(() => { const pane = document.getElementById("workTimers").closest(".dock-pane"); if (!pane) return null; const pr = pane.getBoundingClientRect();
        const s = [...document.querySelectorAll(".dock-splitter")].map((el) => ({ el, r: el.getBoundingClientRect() })).find(({ r }) => Math.abs(r.top - pr.bottom) < 12 && r.left < pr.right && r.right > pr.left && r.width > r.height);
        return s ? { x: Math.round(pr.left + pr.width / 2), y: Math.round(s.r.top + s.r.height / 2) } : null; })()`);
      if (sp) { await page.mouse("mouseMoved", sp.x, sp.y, { buttons: 0 }); await page.mouse("mousePressed", sp.x, sp.y); for (let i = 1; i <= 8; i++) await page.mouse("mouseMoved", sp.x, sp.y + i * 15); await page.mouse("mouseReleased", sp.x, sp.y + 120, { buttons: 0 }); await page.mouse("mouseMoved", 520, 600, { buttons: 0 }); await sleep(400); }
      await page.evaluate(`document.getElementById("wtPill").click(); true`);
      await page.waitFor(`!document.getElementById("wtPanel").hidden && /^stop in /.test(document.getElementById("wtCountdown").textContent)`, 3000);
      await page.evaluate(`(() => { document.getElementById("wtPanel").scrollIntoView({ block: "nearest" }); const t = document.getElementById("tooltip"); if (t) t.hidden = true; return true; })()`);
      await sleep(200);
      assert.deepEqual(await page.evaluate(`(() => { const card = document.querySelector(".card.proto").getBoundingClientRect(); const out = []; document.querySelectorAll("#workTimers *, #wtPill").forEach((el) => { const r = el.getBoundingClientRect(); if (r.width && (r.right > card.right + 1 || r.left < card.left - 1)) out.push(el.id || el.className); }); return out; })()`), [], "nothing escapes the card");
      const shot2 = path.join(proofDir, "v1229_final_timer_open.png");
      await page.screenshot(shot2);
      for (const f of [shot1, shot2]) { const png = fs.readFileSync(f); assert.ok(png.length > 20_000); assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1440, 900], "full-window 1440x900 PNG"); }
      console.log(`# (g) proofs: ${shot1} | ${shot2}`);
      assert.deepEqual(page.errors.filter((e) => !/favicon|ERR_ABORTED/i.test(String(e))), [], "no page errors");
    } finally {
      const removed = await page?.close();
      assert.notEqual(removed, false, "temp Chrome profile removed");
      try { await demo.close(); } catch { /* closed */ }
      await rmDirRetry(demo.dataDir);
    }
  });
});

describe("v1.2.29 unit: pinToBottom tail / hold (chat bottom breathing room)", () => {
  const scroller = (h0) => Object.assign(new EventTarget(), { scrollHeight: h0, clientHeight: 500, scrollTop: 0, isConnected: true });
  const fakeRaf = () => { let q = []; return { raf: (fn) => q.push(fn), frame: () => { const r = q; q = []; r.forEach((f) => f()); }, get size() { return q.length; } }; };
  test("tail: pins to the content end (scrollHeight - clientHeight - tail) and follows growth", () => {
    const f = fakeRaf(); const el = scroller(3000);
    pinToBottom(el, { raf: f.raf, tail: () => 360 });
    assert.equal(el.scrollTop, 3000 - 500 - 360);
    el.scrollHeight = 3400; f.frame(); assert.equal(el.scrollTop, 3400 - 500 - 360, "followed the growth");
    f.frame(); f.frame(); assert.equal(f.size, 0, "stable for two frames (v1.2.34) -> done");
    const g = fakeRaf(); const short = scroller(600); pinToBottom(short, { raf: g.raf, tail: 360 }); assert.equal(short.scrollTop, 0, "never negative");
  });
  test("hold: a reader already scrolled into the room is not pulled up; content growing past the view still follows", () => {
    const f = fakeRaf(); const el = scroller(3000); el.scrollTop = 2400; // 260 px below the content end (2140)
    pinToBottom(el, { raf: f.raf, tail: 360, hold: true });
    assert.equal(el.scrollTop, 2400, "stays in the breathing room");
    f.frame(); f.frame(); assert.equal(el.scrollTop, 2400); assert.equal(f.size, 0, "settled without pulling the reader up");
    const g = fakeRaf(); const e2 = scroller(3000); e2.scrollTop = 2400;
    e2.scrollHeight = 3600; pinToBottom(e2, { raf: g.raf, tail: 360, hold: true });
    assert.equal(e2.scrollTop, 3600 - 500 - 360, "a long new reply scrolls into view");
    const h = fakeRaf(); const e3 = scroller(3000); e3.scrollTop = 2400; pinToBottom(e3, { raf: h.raf, tail: 360 });
    assert.equal(e3.scrollTop, 2140, "forced (no hold): lands on the content end");
  });
  test("tail 0 keeps the v1.2.13 behaviour (scrollTop = scrollHeight)", () => {
    const f = fakeRaf(); const el = scroller(1000); pinToBottom(el, { raf: f.raf }); assert.equal(el.scrollTop, 1000);
  });
});
