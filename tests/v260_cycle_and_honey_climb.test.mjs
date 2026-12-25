// v2.6.0 Wave A2: the shared bounded cycle engine, the pure-Node PNG / WAV analyzers, the server-owned verifier and the
// Honey Climb / Ever-Buzz clients. Models are fakes; the tracked runner and the git workspace are exercised for real.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import {
  CYCLE_CEILINGS, CYCLE_DEFAULTS, createJobBudget, createJobRegistry, createQuotaBudget, createQuotaGate, heldError, isHeld, reserveAttempt, restUntil,
} from "../server/cycle_engine.mjs";
import { buildTelemetry } from "../server/telemetry.mjs";
import { analyzeWavBuffer, comparePngBuffers, compareWavBuffers, decodePng, findReferenceCopies, sha256 } from "../server/image_metrics.mjs";
import {
  capturePicture, checkBaseline, createTrackedRunner, findFfmpeg, isStrictImprovement, measureCandidate, measureNumeric, median, madNoise, parseFfmpegInfo,
  parseMetric, runCapture, runTrackedCommand, validateVerifierCommand, verifySound, verifyVideo,
} from "../server/hill_verify.mjs";
import {
  armClimb, checkVisualHonestyDiff, createClimbArmory, createGitWorkspace, pathInScope, proposeClimb, runEverBuzz, runHoneyClimb, runSwappedVisualCritic,
  validateClimbSpec, validateEverBuzzSpec,
} from "../server/hill_climb.mjs";

const MIN = 60_000;
const HOUR = 60 * MIN;
const code = (c) => (e) => e.code === c;
const until = async (fn, ms = 5000) => { const end = Date.now() + ms; while (!fn()) { if (Date.now() > end) throw new Error("condition not met in time"); await new Promise((r) => setTimeout(r, 5)); } };
const tmpDir = (t, name) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), `hmd-v260-${name}-`)); t.after(() => fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 })); return d; };

// ------------------------------------------------------------------------------------------------ fixtures

const crc = (b) => { let c = 0xffffffff; for (const x of b) { c ^= x; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; } return (c ^ 0xffffffff) >>> 0; };
const chunk = (type, body) => { const head = Buffer.from(type, "latin1"); const o = Buffer.alloc(12 + body.length); o.writeUInt32BE(body.length, 0); head.copy(o, 4); body.copy(o, 8); o.writeUInt32BE(crc(Buffer.concat([head, body])), 8 + body.length); return o; };
/** PNG writer with a selectable scanline filter per row; pixel(x, y) -> [r, g, b(, a)]. */
function png(w, h, pixel, { alpha = false, filter = () => 0, header = {} } = {}) {
  const bpp = alpha ? 4 : 3; const stride = w * bpp;
  const px = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const p = pixel(x, y); for (let c = 0; c < bpp; c++) px[y * stride + x * bpp + c] = p[c] ?? 255; }
  const raw = Buffer.alloc((stride + 1) * h);
  for (let y = 0; y < h; y++) {
    const f = filter(y); raw[y * (stride + 1)] = f;
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? px[y * stride + i - bpp] : 0; const b = y ? px[(y - 1) * stride + i] : 0; const c = y && i >= bpp ? px[(y - 1) * stride + i - bpp] : 0;
      const e = a + b - c; const [pa, pb, pc] = [Math.abs(e - a), Math.abs(e - b), Math.abs(e - c)];
      raw[y * (stride + 1) + 1 + i] = px[y * stride + i] - [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][f];
    }
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = header.depth ?? 8; ihdr[9] = header.color ?? (alpha ? 6 : 2); ihdr[12] = header.interlace ?? 0;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
/** A "scene" whose look depends on one level: higher = more detail. */
const scene = (level) => png(32, 32, (x, y) => [(x * 8 + level * 20) & 255, ((x ^ y) * level * 3) & 255, (y * 8) & 255]);

/** WAV writer; fn(t, channel) -> -1..1. */
function wav(sec, fn, { rate = 8000, channels = 1, format = "s16" } = {}) {
  const [tag, bytes, write] = { s16: [1, 2, (b, o, v) => b.writeInt16LE(Math.round(Math.max(-1, Math.min(1, v)) * 32767), o)], s24: [1, 3, (b, o, v) => b.writeIntLE(Math.round(v * 8388607), o, 3)], s32: [1, 4, (b, o, v) => b.writeInt32LE(Math.round(v * 2147483647), o)], f32: [3, 4, (b, o, v) => b.writeFloatLE(v, o)] }[format];
  const frames = Math.round(sec * rate); const data = Buffer.alloc(frames * channels * bytes);
  for (let i = 0; i < frames; i++) for (let c = 0; c < channels; c++) write(data, (i * channels + c) * bytes, fn(i / rate, c));
  const h = Buffer.alloc(44); h.write("RIFF", 0); h.writeUInt32LE(36 + data.length, 4); h.write("WAVEfmt ", 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(tag, 20); h.writeUInt16LE(channels, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * channels * bytes, 28); h.writeUInt16LE(channels * bytes, 32); h.writeUInt16LE(bytes * 8, 34); h.write("data", 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}
const sine = (hz, amp) => (t) => amp * Math.sin(2 * Math.PI * hz * t);

const reading = (fiveHPct, weeklyPct, { at, fiveHResetsAt = null, weeklyResetsAt = null }) => ({ fiveHPct, weeklyPct, at, fiveHResetsAt, weeklyResetsAt });
/** A tracked run that ends only when stopped. */
function fakeRun(runId, { stubborn = false, log = [] } = {}) {
  let end; const done = new Promise((r) => { end = r; });
  return { runId, done, end, stop: async () => { log.push(`kill:${runId}`); if (!stubborn) end({ code: null }); return { ok: !stubborn }; } };
}

// ------------------------------------------------------------------------------------------------ cycle engine

test("limits: the ceilings are frozen and cap a job budget whatever the caller asks for", () => {
  assert.ok(Object.isFrozen(CYCLE_DEFAULTS) && Object.isFrozen(CYCLE_CEILINGS));
  assert.deepEqual({ ...CYCLE_DEFAULTS }, { CLIMB_DEFAULT_ATTEMPTS: 5, CLIMB_PLATEAU: 2, CLIMB_BASELINE_SAMPLES: 5, EVER_BUZZ_DEFAULT_HOURS: 4, EVER_BUZZ_NO_PROGRESS: 2 });
  assert.deepEqual({ ...CYCLE_CEILINGS }, {
    STUDIO_MAX_LAUNCHES: 24, CLIMB_MAX_ATTEMPTS: 10, CLIMB_MAX_MINUTES: 120, EVER_BUZZ_MAX_HOURS: 12, EVER_BUZZ_MAX_CYCLES: 12, EVER_BUZZ_CYCLE_MINUTES: 45,
    AUTONOMOUS_5H_LAUNCH_CEILING: 70, AUTONOMOUS_5H_DELTA_CAP: 15, AUTONOMOUS_WEEKLY_DELTA_CAP: 10,
    PICTURE_MAX_ATTEMPTS: 5, SOUND_MAX_CLIP_SEC: 30, SOUND_MAX_ATTEMPTS: 5, VIDEO_MAX_CLIP_SEC: 10, VIDEO_MAX_ATTEMPTS: 4,
  });
  assert.equal(createJobBudget({ maxLaunches: 500 }).maxLaunches, 24);
});

test("quota: a window reset never refunds spend (68 % -> 2 %), by resetsAt or by a plain reading drop", () => {
  let t = 1_000 * HOUR;
  const b = createQuotaBudget(reading(60, 20, { at: t, fiveHResetsAt: t + HOUR, weeklyResetsAt: t + 50 * HOUR }), { now: () => t });
  t += 30 * MIN;
  assert.equal(b.check(reading(68, 21, { at: t, fiveHResetsAt: t + 30 * MIN, weeklyResetsAt: t + 49.5 * HOUR })).cumulativeFiveHDelta, 8);
  t += HOUR;
  const after = b.check(reading(2, 22, { at: t, fiveHResetsAt: t + 4.5 * HOUR, weeklyResetsAt: t + 48.5 * HOUR }));
  assert.equal(after.cumulativeFiveHDelta, 10, "8 before the reset + 2 after it");
  assert.equal(after.fiveHStart, 60);
  assert.equal(after.allowed, true);
  t += MIN;
  const capped = b.check(reading(7, 22, { at: t, fiveHResetsAt: t + 4.4 * HOUR, weeklyResetsAt: t + 48 * HOUR }));
  assert.deepEqual([capped.allowed, capped.reason, capped.cumulativeFiveHDelta], [false, "five_hour_delta_cap", 15]);

  const two = createQuotaBudget(reading(10, 5, { at: t, fiveHResetsAt: t + HOUR }), { now: () => t });
  for (const off of [5, 0, 5, 0]) two.observe(reading(10, 5, { at: t, fiveHResetsAt: t + HOUR - off * MIN }));
  assert.equal(two.snapshot().cumulativeFiveHDelta, 0, "sources that disagree about the reset time are not resets");

  const plain = createQuotaBudget(reading(66, 5, { at: t }), { now: () => t });
  t += MIN; plain.observe(reading(68, 5, { at: t }));
  t += MIN; assert.equal(plain.check(reading(2, 5, { at: t })).cumulativeFiveHDelta, 4);
  t += MIN; assert.equal(plain.check(reading(1.5, 5, { at: t })).cumulativeFiveHDelta, 4, "rounding jitter is neither a reset nor a refund");
  t += MIN; const week = plain.check(reading(3, 16, { at: t })); assert.equal(week.reason, "weekly_delta_cap");
});

test("quota: >= 70 % blocks, and missing / stale / timeless / half telemetry fails closed", async () => {
  const t = 1_000 * HOUR; const now = () => t;
  const good = reading(10, 10, { at: t });
  const check = (r) => createQuotaBudget(good, { now }).check(r);
  assert.equal(check(good).allowed, true);
  assert.equal(check(reading(70, 10, { at: t })).reason, "five_hour_ceiling");
  for (const bad of [null, undefined, {}, reading(10, 10, { at: t - 16 * MIN }), reading(10, 10, {}), reading(10, null, { at: t }), reading(NaN, 10, { at: t }), reading(10, 10, { at: t + HOUR })]) {
    assert.deepEqual([check(bad).allowed, check(bad).reason], [false, "telemetry_unavailable"]);
  }
  const gate = (getUsage, pools = ["codex", "claude"]) => createQuotaGate({ getUsage, pools, now }).check();
  assert.equal((await gate(async () => good)).allowed, true);
  assert.equal((await gate(async (p) => (p === "claude" ? null : good))).reason, "telemetry_unavailable", "every pool counts");
  assert.equal((await gate(async () => { throw new Error("offline"); })).allowed, false);
  assert.equal((await gate(undefined)).allowed, false);
  assert.equal((await gate(async () => good, [])).allowed, false);
  assert.equal((await gate(async (p) => (p === "claude" ? { unmetered: true } : good))).allowed, true);
});

test("quota: a weekly-only plan runs on the weekly limit alone, only while the provider's own \"no 5h window\" is fresh (v2.10.0)", async () => {
  let t = 1_000 * HOUR; const now = () => t;
  const only = (weeklyPct, o = {}) => ({ fiveHPct: null, fiveHAbsent: true, fiveHAbsentAt: t, weeklyPct, weeklyAt: t, weeklyResetsAt: 1_100 * HOUR, at: t, ...o });
  const b = createQuotaBudget(null, { now });
  const first = b.check(only(85));
  assert.deepEqual([first.allowed, first.reason, first.fiveHStart, first.cumulativeFiveHDelta], [true, null, null, 0], "no made-up 0 % 5h and no weekly start ceiling");
  t += MIN; assert.equal(b.check(only(94)).allowed, true);
  t += MIN; assert.deepEqual([b.check(only(95)).allowed, b.check(only(95)).reason], [false, "weekly_delta_cap"], "the 10 % weekly cap still holds");
  for (const [what, o] of Object.entries({
    "no flag": { fiveHAbsent: undefined }, "flag false": { fiveHAbsent: false }, "flag not a boolean": { fiveHAbsent: 1 }, "no date": { fiveHAbsentAt: null },
    "old date": { fiveHAbsentAt: t - 16 * MIN }, "date in the future": { fiveHAbsentAt: t + HOUR }, "old weekly": { weeklyAt: t - 16 * MIN }, "no weekly": { weeklyPct: null },
  })) assert.equal(createQuotaBudget(null, { now }).check(only(5, o)).reason, "telemetry_unavailable", what);
  // the plan changes while a run is on: what was spent in the 5h window stays recorded, and counts again when the window returns
  const c = createQuotaBudget(null, { now }); const both = (p, w) => reading(p, w, { at: t, fiveHResetsAt: 1_004 * HOUR, weeklyResetsAt: 1_100 * HOUR });
  c.check(both(10, 5)); t += MIN; assert.equal(c.check(both(25, 5)).reason, "five_hour_delta_cap");
  t += MIN; const gone = c.check(only(5)); assert.deepEqual([gone.allowed, gone.cumulativeFiveHDelta], [true, 15]);
  t += MIN; assert.equal(c.check(both(25, 5)).reason, "five_hour_delta_cap");
  const gate = createQuotaGate({ getUsage: async (p) => (p === "codex" ? only(5) : both(71, 5)), pools: ["codex", "claude"], now });
  assert.equal((await gate.check()).reason, "five_hour_ceiling", "another pool keeps its own 5h limit");
});

test("quota: a lower live read inside the same known window adds 0 spend, a real or unknown reset is still charged (v2.10.0)", () => {
  const end = 1_004 * HOUR;
  const run = (steps) => { let t = 1_000 * HOUR; const b = createQuotaBudget(null, { now: () => t }); let r; for (const [pct, resetsAt, dt = MIN] of steps) { t += dt; r = b.check(reading(pct, 5, { at: t, fiveHResetsAt: resetsAt })); } return r.cumulativeFiveHDelta; };
  assert.equal(run([[40, end], [43, end], [41, end]]), 3, "43 -> 41: nothing added, the 3 already spent are not refunded");
  assert.equal(run([[43, end], [41, end], [44, end]]), 3, "later growth counts from the corrected 41");
  assert.equal(run([[43, end], [41, end + 2 * MIN]]), 0, "2 minutes apart is the same window");
  assert.equal(run([[43, end], [41, end + 3 * MIN]]), 41, "a moved reset is a new window");
  assert.equal(run([[43, end], [41, end - 3 * MIN]]), 41, "an earlier reset is not the same window either");
  assert.equal(run([[43, end], [2, end + 5 * HOUR]]), 2, "a real reset");
  assert.equal(run([[43, end], [2, end, 5 * HOUR]]), 2, "the known reset has passed");
  assert.equal(run([[43, null], [2, null]]), 2, "an unknown reset"); assert.equal(run([[43, end], [2, null]]), 2, "a reset time that vanished");
});

test("quota: spend survives a park, usage made while parked is not charged to the job", async () => {
  let t = 1_000 * HOUR; let pct = 10;
  const opts = { getUsage: async () => reading(pct, 5, { at: t }), pools: ["codex"], now: () => t };
  const a = createQuotaGate(opts); await a.check(); pct = 22; t += MIN; await a.check();
  assert.equal(a.snapshot().codex.cumulativeFiveHDelta, 12);
  pct = 40; t += 5 * HOUR;
  const b = createQuotaGate({ ...opts, saved: JSON.parse(JSON.stringify(a.snapshot())) });
  assert.equal((await b.check()).allowed, true);
  assert.equal(b.snapshot().codex.cumulativeFiveHDelta, 12);
  pct = 43; t += MIN;
  assert.equal((await b.check()).reason, "five_hour_delta_cap");
});

test("budget: the worst case is reserved atomically; failed, killed and retried launches stay charged", () => {
  const jobBudget = createJobBudget({ maxLaunches: 6 });
  const first = reserveAttempt({ jobBudget, estimatedCalls: { worker: 1, critics: 2, reviews: 1, signOff: 1 } });
  assert.equal(first.ok, true);
  assert.deepEqual(reserveAttempt({ jobBudget, estimatedCalls: 2 }), { ok: false, reason: "insufficient_launch_budget", required: 2, available: 1 });
  first.reservation.charge(); first.reservation.charge();
  first.reservation.release(); first.reservation.release();
  assert.deepEqual(jobBudget, { maxLaunches: 6, used: 2, reserved: 0 });
  assert.throws(() => first.reservation.charge(), code("ERR_LAUNCH_BUDGET"));
  const retry = reserveAttempt({ jobBudget, estimatedCalls: 2 }).reservation;
  for (let i = 0; i < 4; i++) retry.charge(); // two retries beyond the estimate use the free rest
  assert.throws(() => retry.charge(), code("ERR_LAUNCH_BUDGET"));
  assert.equal(jobBudget.used, 6);
  jobBudget.maxLaunches = 999; jobBudget.used = 24; jobBudget.reserved = 0;
  assert.equal(reserveAttempt({ jobBudget, estimatedCalls: 1 }).ok, false, "a tampered limit still meets the hard cap");
  assert.throws(() => reserveAttempt({ jobBudget, estimatedCalls: 0 }), TypeError);
});

test("registry: END NOW -> stopped; update hold and shutdown -> parked; waits are cancelled before any kill", async () => {
  for (const [reason, status] of [["end_now", "stopped"], ["update_hold", "parked"], ["shutdown", "parked"]]) {
    const log = [];
    const reg = createJobRegistry();
    reg.register({ id: "climb", kind: "honey_climb" });
    reg.register({ id: "studio", kind: "studio" });
    reg.signal("climb").addEventListener("abort", () => log.push("abort"));
    reg.trackRun("climb", fakeRun("r1", { log }));
    const rest = reg.restUntil({ jobId: "studio", checkFn: () => false, intervalMs: 5000, maxWaitMs: HOUR });
    assert.equal(reg.get("studio").status, "resting");
    const stopping = reg.stopAll(reason);
    assert.equal(reg.get("climb").status, status, "the status is written before the first await");
    assert.ok(reg.activeCount() > 0, "still busy until the kill is confirmed");
    const r = await stopping;
    assert.deepEqual([r.ok, r.stopped], [true, 2]);
    assert.deepEqual(log, ["abort", "kill:r1"]);
    assert.equal((await rest).reason, "aborted");
    assert.deepEqual([reg.activeCount(), reg.pendingTimers(), reg.get("studio").status, reg.get("climb").runs], [0, 0, status, 0]);
  }
  await assert.rejects(createJobRegistry().stopAll("whatever"), TypeError);
});

test("registry: a user stop beats a park in progress, a later shutdown never revives a stopped job", async () => {
  const reg = createJobRegistry();
  reg.register({ id: "j", kind: "ever_buzz" });
  const run = fakeRun("r"); run.stop = async () => { await new Promise((r) => setTimeout(r, 20)); run.end({}); };
  reg.trackRun("j", run);
  const park = reg.stopAll("update_hold");
  await reg.stopJob("j", "now");
  await park;
  assert.equal(reg.get("j").status, "stopped");
  await reg.stopAll("shutdown");
  assert.equal(reg.get("j").status, "stopped");
});

test("registry: a process that will not die is reported and keeps the engine busy; late runs are killed at once", async () => {
  const reg = createJobRegistry({ killTimeoutMs: 15 });
  reg.register({ id: "j", kind: "honey_climb" });
  const zombie = fakeRun("z", { stubborn: true });
  reg.trackRun("j", zombie);
  const r = await reg.stopJob("j", "now");
  assert.deepEqual([r.ok, r.confirmed], [false, false]);
  assert.throws(() => reg.register({ kind: "ever_buzz" }), code("ERR_ENGINE_BUSY"));
  zombie.end({}); await until(() => reg.activeCount() === 0);
  const log = [];
  assert.equal(reg.trackRun("j", fakeRun("late", { log })), false);
  await until(() => reg.get("j").runs === 0);
  assert.deepEqual(log, ["kill:late"]);
  const unproven = createJobRegistry({ confirmStopped: async () => false });
  unproven.register({ id: "k", kind: "studio" });
  assert.equal((await unproven.stopJob("k")).confirmed, false);
});

test("registry: one autonomous job app-wide, and only the user resumes a parked one", async () => {
  const reg = createJobRegistry();
  reg.register({ id: "buzz", kind: "ever_buzz" });
  assert.throws(() => reg.register({ kind: "honey_climb", autonomous: false }), code("ERR_ENGINE_BUSY"));
  reg.register({ id: "studio", kind: "studio" });
  await reg.stopAll("update_hold");
  // a work timer / protocol change has nothing that works
  for (const opts of [undefined, {}, { userInitiated: false }, { userInitiated: "yes" }, { userInitiated: true, source: "work_timer" }, { userInitiated: true, source: "protocol" }]) {
    assert.throws(() => reg.resumeJob("buzz", opts), code("ERR_USER_RESUME_REQUIRED"));
  }
  assert.equal(reg.get("buzz").status, "parked");
  reg.register({ id: "climb", kind: "honey_climb" });
  assert.throws(() => reg.resumeJob("buzz", { userInitiated: true }), code("ERR_ENGINE_BUSY"));
  await reg.stopJob("climb");
  assert.throws(() => reg.resumeJob("climb", { userInitiated: true }), code("ERR_NOT_PARKED"));
  assert.equal(reg.resumeJob("buzz", { userInitiated: true }).job.status, "running");
  await reg.stopAll("end_now");
});

test("registry: the deadline is absolute (park, sleep and pending approvals never extend it) and survives a restart", async () => {
  let t = 5_000 * HOUR; const now = () => t;
  const reg = createJobRegistry({ now });
  assert.throws(() => reg.register({ kind: "honey_climb", maxMinutes: 121 }), RangeError);
  assert.throws(() => reg.register({ kind: "ever_buzz", maxMinutes: 12 * 60 + 1 }), RangeError);
  const j = reg.register({ id: "j", kind: "honey_climb", maxMinutes: 60 });
  assert.equal(j.deadlineAt, t + HOUR);
  const saved = JSON.parse(JSON.stringify(reg.list()));
  const next = createJobRegistry({ now }); next.restore(saved);
  assert.deepEqual([next.get("j").status, next.get("j").reason, next.get("j").deadlineAt, next.activeCount()], ["parked", "app_restart", j.deadlineAt, 0]);
  t += 2 * HOUR;
  assert.deepEqual([next.resumeJob("j", { userInitiated: true }).reason, next.get("j").status], ["deadline_passed", "stopped"]);
  await reg.stopAll("end_now");
  const real = createJobRegistry();
  real.register({ id: "short", kind: "studio", maxMinutes: 0.0005 }); // 30 ms
  const gate = real.waitForUser("short");
  assert.equal((await gate).reason, "aborted", "a pending approval ends with the deadline");
  assert.deepEqual([real.get("short").status, real.get("short").reason], ["stopped", "deadline"]);
});

test("rest: needs every CLI gone, is bounded, survives a hanging or throwing check and stops at once", async () => {
  const reg = createJobRegistry();
  reg.register({ id: "j", kind: "ever_buzz" });
  const run = fakeRun("cli"); reg.trackRun("j", run);
  await assert.rejects(reg.restUntil({ jobId: "j", checkFn: () => true, maxWaitMs: 50 }), code("ERR_RUNS_ACTIVE"));
  run.end({}); await until(() => reg.get("j").runs === 0);
  let n = 0;
  assert.deepEqual(await reg.restUntil({ jobId: "j", checkFn: () => { if (++n < 3) throw new Error("not yet"); return "built"; }, intervalMs: 2, maxWaitMs: 5000 }), { ok: true, value: "built" });
  assert.equal(reg.get("j").status, "running");
  assert.equal((await reg.restUntil({ jobId: "j", checkFn: () => new Promise(() => {}), intervalMs: 2, maxWaitMs: 30 })).reason, "timeout");
  await assert.rejects(restUntil({ checkFn: () => true }), TypeError, "an unbounded rest is refused");
  const long = reg.restUntil({ jobId: "j", checkFn: () => false, intervalMs: HOUR, maxWaitMs: HOUR });
  await reg.stopJob("j", "after_cycle"); // resting = the cycle is already over
  assert.equal((await long).reason, "aborted");
  assert.deepEqual([reg.get("j").status, reg.pendingTimers(), reg.activeCount()], ["stopped", 0, 0]);
});

// ------------------------------------------------------------------------------------------------ PNG / WAV

test("PNG: every scanline filter and RGBA decode exactly; broken and unsupported files throw a clean error", () => {
  const px = (x, y) => [(x * 37 + y * 11) & 255, (x * y) & 255, (255 - x * 5) & 255, (x * 20) & 255];
  for (const alpha of [false, true]) {
    const plain = decodePng(png(13, 10, px, { alpha }));
    assert.deepEqual([plain.width, plain.height, plain.channels], [13, 10, alpha ? 4 : 3]);
    assert.deepEqual([...plain.data.subarray(plain.channels, plain.channels + 3)], px(1, 0).slice(0, 3));
    assert.ok(decodePng(png(13, 10, px, { alpha, filter: (y) => y % 5 })).data.equals(plain.data));
  }
  const good = png(8, 8, px);
  const flipped = Buffer.from(good); flipped[45] ^= 0xff;
  for (const bad of [Buffer.from("nope"), good.subarray(0, 40), flipped, png(8, 8, px, { header: { depth: 16 } }), png(8, 8, px, { header: { color: 3 } }), png(8, 8, px, { header: { interlace: 1 } }), png(8, 8, px, { header: { color: 6 } }), null]) {
    assert.throws(() => decodePng(bad), /invalid or unsupported PNG/);
  }
});

test("PNG compare: raw deterministic signals, dimension mismatch first, never a match percentage", () => {
  const same = comparePngBuffers(scene(1), scene(1));
  assert.deepEqual([same.sameSize, same.blockStructure, same.colorDelta, same.pixelDiff, same.identicalToPrev], [true, 1, 0, 0, true]);
  assert.ok(Math.abs(same.edgeDelta) < 1e-9);
  const near = comparePngBuffers(scene(1), scene(2), { prevBuf: scene(3) });
  const other = comparePngBuffers(scene(1), png(32, 32, () => [0, 0, 0]));
  assert.ok(near.blockStructure < 1 && near.edgeDelta > 0 && near.colorDelta > 0 && !near.identicalToPrev);
  assert.ok(other.warnings.includes("blank_frame") && other.edgeDelta === 1 && other.blockStructure < near.blockStructure);
  const size = comparePngBuffers(scene(1), png(16, 32, () => [9, 9, 9]));
  assert.deepEqual([size.sameSize, size.blockStructure, size.warnings[0]], [false, null, "size_mismatch"]);
  assert.doesNotMatch(JSON.stringify([same, near, size]), /%|percent|\bmatch|score/i);
});

test("anti-cheat: a re-saved or barely touched copy of the reference is caught, real work is not", () => {
  const ref = scene(2);
  const d = decodePng(ref);
  const px = (x, y) => [...d.data.subarray((y * 32 + x) * 3, (y * 32 + x) * 3 + 3)];
  const resaved = png(32, 32, px, { filter: () => 4 });
  const touched = png(32, 32, (x, y) => (x === 3 && y === 3 ? [1, 2, 3] : px(x, y)));
  assert.notEqual(sha256(resaved), sha256(ref));
  assert.deepEqual(findReferenceCopies(ref, [{ path: "a.png", buffer: ref }, { path: "b.png", buffer: resaved }, { path: "c.png", buffer: touched }, { path: "d.png", buffer: scene(5) }, { path: "e.txt", buffer: Buffer.from("x") }, { path: "f.png", buffer: null }]), [
    { path: "a.png", kind: "same_file" }, { path: "b.png", kind: "near_exact_pixels" }, { path: "c.png", kind: "near_exact_pixels" },
  ]);
});

test("WAV: duration, RMS, peak and bands across formats; silence, clipping and wrong duration trip", () => {
  for (const format of ["s16", "s24", "s32", "f32"]) {
    const m = analyzeWavBuffer(wav(1, sine(1000, 0.5), { rate: 16_000, format, channels: 2 }));
    assert.deepEqual([m.durationSec, m.sampleRate, m.channels, m.isSilent, m.isClipping, m.tripwires.length], [1, 16_000, 2, false, false, 0], format);
    assert.ok(Math.abs(m.peakDb + 6.02) < 0.05 && Math.abs(m.rmsDb + 9.03) < 0.05, format);
    assert.ok(m.bands.mid > 0.99, format);
  }
  const silent = analyzeWavBuffer(wav(0.5, () => 0));
  assert.deepEqual([silent.isSilent, silent.rmsDb, silent.tripwires], [true, -120, ["dead_audio"]]);
  const clipped = analyzeWavBuffer(wav(0.5, sine(300, 3)), { expectedDurationSec: 1 });
  assert.ok(clipped.isClipping && clipped.clippingSamples > 100);
  assert.deepEqual(clipped.tripwires, ["clipping", "wrong_duration"]);
  assert.deepEqual(analyzeWavBuffer(wav(0.1, () => NaN, { format: "f32" })).warnings, ["non_finite_samples"]);
  assert.throws(() => analyzeWavBuffer(Buffer.from("RIFFxxxxWAVE")), /invalid or unsupported WAV/);
  const cmp = compareWavBuffers(wav(1, sine(100, 0.5)), wav(1.5, sine(1000, 0.25)));
  assert.equal(cmp.durationDelta, 0.5);
  assert.ok(Math.abs(cmp.loudnessDeltaDb + 6.02) < 0.05);
  assert.ok(cmp.bandDelta.low < -0.95 && cmp.bandDelta.mid > 0.95 && cmp.bandDelta.total > 0.95);
  assert.deepEqual(cmp.tripwires, ["wrong_duration"]);
});

// ------------------------------------------------------------------------------------------------ verifier

const HIDDEN_FLAG = `--${"head"}${"less"}`;
const resolveExe = () => path.resolve(os.tmpdir(), "node.exe");

test("verifier command: argv only, no shells, no hidden browsers, hard limits", () => {
  const reason = (spec) => { const v = validateVerifierCommand(spec, { resolveExe }); return v.ok ? null : v.reason; };
  assert.equal(reason({ cmd: "node", args: ["bench.mjs"], timeoutSec: 600 }), null);
  // v2.8.2 (WRK-23): Godot's own no-window switch is allowed, for Godot only and only in its bare form
  for (const cmd of ["godot", "C:\\Tools\\Godot_v4.5-stable_win64_console.exe"]) assert.equal(reason({ cmd, args: [HIDDEN_FLAG, "--path", "."] }), null, cmd);
  for (const args of [[`${HIDDEN_FLAG}=new`], ["--remote-debugging-port=0"], [HIDDEN_FLAG, "chrome.exe"]]) assert.match(reason({ cmd: "godot", args }) || "", /hidden browser/, args.join(" "));
  for (const [spec, re] of [
    ["npm test", /never a shell string/], [{ cmd: "" }, /cmd is required/], [{ cmd: "node", args: "x.mjs" }, /array/], [{ cmd: "node", args: ["a\nb"] }, /control/],
    [{ cmd: "node", args: [], shell: true }, /unknown command option/], [{ cmd: "node", timeoutSec: 601 }, /timeoutSec/], [{ cmd: "node", maxOutputBytes: 256 * 1024 + 1 }, /maxOutputBytes/],
    [{ cmd: "cmd.exe", args: ["/c", "dir"] }, /shells/], [{ cmd: "C:\\Windows\\powershell.EXE" }, /shells/], [{ cmd: "bash", args: ["-c", "x"] }, /shells/],
    [{ cmd: "\\\\host\\share\\x.exe" }, /network/], [{ cmd: "node", args: ["x.mjs", HIDDEN_FLAG] }, /hidden browser/], [{ cmd: "node", args: ["x.mjs", `${HIDDEN_FLAG}=new`] }, /hidden browser/],
    [{ cmd: "chrome.exe" }, /hidden browser/], [{ cmd: "npx", args: ["playwright@1.50.0", "test"] }, /hidden browser/],
  ]) assert.match(reason(spec) || "", re, JSON.stringify(spec));
  assert.match(validateVerifierCommand({ cmd: "surely-not-installed-anywhere" }).reason, /program not found/);
  assert.equal(validateVerifierCommand({ cmd: "node", args: ["-v"] }).ok, true, "a real program resolves");
});

test("tracked runner: real process, hidden token, timeout, output cap and abort all end cleanly", async () => {
  const js = (src, extra = {}) => validateVerifierCommand({ cmd: "node", args: ["-e", src], ...extra }).command;
  process.env.HIVEMIND_ACCESS_TOKEN = "secret-for-test";
  let tok;
  try { tok = await runTrackedCommand(js("console.log(String(process.env.HIVEMIND_ACCESS_TOKEN)); process.exitCode = 3")); } finally { delete process.env.HIVEMIND_ACCESS_TOKEN; }
  assert.deepEqual([tok.ok, tok.code, tok.stdout.trim()], [false, 3, "undefined"]);
  const slow = await runTrackedCommand(js("setInterval(() => {}, 1000)", { timeoutSec: 0.3 }));
  assert.deepEqual([slow.ok, slow.timedOut], [false, true]);
  const loud = await runTrackedCommand(js("setInterval(() => process.stdout.write('x'.repeat(5000)), 2)", { maxOutputBytes: 20_000 }));
  assert.ok(loud.outputExceeded && !loud.ok && loud.stdout.length <= 20_000);
  const reg = createJobRegistry(); reg.register({ id: "j", kind: "studio" });
  const p = runTrackedCommand(js("setInterval(() => {}, 1000)"), { signal: reg.signal("j"), onRun: (h) => reg.trackRun("j", h) });
  assert.equal(reg.get("j").runs, 1);
  const stopped = await reg.stopAll("end_now");
  assert.equal(stopped.ok, true);
  assert.deepEqual([(await p).aborted, reg.get("j").runs], [true, 0]);
  assert.match((await createTrackedRunner({ launch: () => { throw new Error("spawn refused"); } })(js("1"))).error, /spawn refused/);
});

/** runCmd that prints a scripted list of outputs. */
const scripted = (outputs) => { const calls = []; const run = async (c) => { calls.push(c); const o = outputs[Math.min(calls.length - 1, outputs.length - 1)]; return typeof o === "string" ? { ok: true, code: 0, stdout: o, stderr: "" } : { ok: false, code: 1, stdout: "", stderr: "", error: "boom" }; }; run.calls = calls; return run; };
const fpsVerifier = (extra = {}) => ({ cmd: "node", args: ["measure.mjs"], regex: "fps: (\\S+)", direction: "higher", target: 90, ...extra });
const fps = (...n) => n.map((v) => `fps: ${v}`);

test("metric parsing: strict finite floats, dot paths without prototype access, bounded regex time", () => {
  assert.equal(parseMetric("fps: 61.5\n", { regex: "fps: (\\S+)" }), 61.5);
  for (const bad of ["fps: 61fps", "fps: NaN", "fps: Infinity", "fps: 0x10", "nothing"]) assert.equal(parseMetric(bad, { regex: "fps: (\\S+)" }), null, bad);
  assert.equal(parseMetric('> bench\n{"stats":{"runs":[{"ms":4.5}]}}\n', { json: "stats.runs.0.ms" }), 4.5);
  for (const p of ["stats.none", "constructor.name", "__proto__", "stats.text"]) assert.equal(parseMetric('{"stats":{"text":"5"}}', { json: p }), null, p);
  const t = Date.now();
  assert.equal(parseMetric(`${"a".repeat(80)}!`, { regex: "^((a+)+)$" }), null);
  assert.ok(Date.now() - t < 5000, "a catastrophic pattern is cut off");
});

test("numeric baseline: warm-ups discarded, 5-sample median + MAD noise, unreliable baselines refused", async () => {
  assert.equal(median([3, 1, 2, 10]), 2.5);
  assert.ok(Math.abs(madNoise([10, 11, 12, 13, 14]) - 1.4826) < 1e-9);
  const run = scripted(fps(1, 60, 61, 60, 59, 60));
  const m = await measureNumeric({ verifier: fpsVerifier(), runCmd: run, resolveExe });
  assert.deepEqual([m.ok, m.values, m.median, m.noise, run.calls.length], [true, [60, 61, 60, 59, 60], 60, 0, 6]);
  assert.equal(checkBaseline({ baseline: m, target: 90 }).ok, true);
  const noisy = await measureNumeric({ verifier: fpsVerifier(), runCmd: scripted(fps(1, 40, 90, 60, 20, 75)), resolveExe });
  assert.equal(checkBaseline({ baseline: noisy, target: 65 }).reason, "baseline_too_noisy");
  assert.equal(checkBaseline({ baseline: m, target: 60 }).reason, "target_already_met");
  assert.equal((await measureNumeric({ verifier: fpsVerifier(), runCmd: scripted([...fps(1, 60), "fps: NaN"]), resolveExe })).reason, "not_a_number");
  const failed = await measureNumeric({ verifier: fpsVerifier(), runCmd: scripted([...fps(1, 60), null]), resolveExe });
  assert.equal(checkBaseline({ baseline: failed, target: 90 }).reason, "sample_failed");
});

test("keep rule: ties, sub-minDelta gains and gains within 2 x noise lose; both directions work", () => {
  const keep = (candidate, extra = {}) => isStrictImprovement({ direction: "higher", best: 60, candidate, baselineNoise: 1, ...extra });
  assert.deepEqual([keep(60), keep(61.9), keep(62), keep(62.1), keep(59)], [false, false, false, true, false]);
  assert.equal(keep(64, { minDelta: 5 }), false);
  assert.equal(isStrictImprovement({ direction: "higher", best: 60, candidate: 60 }), false);
  assert.equal(isStrictImprovement({ direction: "lower", best: 16, candidate: 12, baselineNoise: 1 }), true);
  assert.equal(isStrictImprovement({ direction: "lower", best: 16, candidate: 18 }), false);
  assert.equal(isStrictImprovement({ direction: "higher", best: 60, candidate: NaN }), false);
});

test("candidate: a reduced test count is rejected, and a target hit needs a fresh confirmation", async () => {
  const verifier = fpsVerifier({ count: { regex: "tests: (\\d+)" }, minTestCount: 5 });
  const args = { verifier, best: 60, baselineNoise: 1, minCount: 40, resolveExe };
  assert.equal((await measureCandidate({ ...args, runCmd: scripted(["fps: 99 tests: 39"]) })).reason, "workload_reduced");
  assert.equal((await measureCandidate({ ...args, runCmd: scripted(["fps: 99"]) })).reason, "workload_reduced");
  const same = (vals) => vals.map((v) => `fps: ${v} tests: 40`);
  const ok = scripted(same([95]));
  const hit = await measureCandidate({ ...args, runCmd: ok });
  assert.deepEqual([hit.improved, hit.targetHit, hit.confirmed, ok.calls.length], [true, true, true, 8], "2 x (1 warm-up + 3 samples)");
  const lucky = await measureCandidate({ ...args, runCmd: scripted(same([95, 95, 95, 95, 70, 70, 70, 70])) });
  assert.deepEqual([lucky.median, lucky.improved, lucky.targetHit, lucky.confirmed], [70, true, false, false]);
  const fluke = await measureCandidate({ ...args, runCmd: scripted(same([95, 95, 95, 95, 60, 60, 60, 60])) });
  assert.deepEqual([fluke.improved, fluke.confirmed], [false, false]);
});

let stamp = 0;
/** Write a capture output with a strictly newer timestamp (fake captures finish within one clock tick). */
const writeFresh = (f, buf) => { fs.writeFileSync(f, buf); const s = (Date.now() + ++stamp) / 1000; fs.utimesSync(f, s, s); };

test("picture capture: fresh file, exact size, deterministic baseline, output confined to the project", async (t) => {
  const cwd = tmpDir(t, "cap");
  const capture = { cmd: "node", args: ["cap.mjs"], output: "shot.png", width: 32, height: 32 };
  const with_ = (fn, extra = {}) => capturePicture({ capture: { ...capture, ...extra.capture }, cwd, resolveExe, baseline: extra.baseline, runCmd: async () => { fn(); return { ok: true, stdout: "", stderr: "" }; } });
  const out = path.join(cwd, "shot.png");
  assert.equal((await with_(() => {})).reason, "capture_missing");
  assert.equal((await with_(() => writeFresh(out, scene(1)))).ok, true);
  assert.equal((await with_(() => {})).reason, "capture_stale");
  assert.equal((await with_(() => writeFresh(out, png(16, 32, () => [1, 2, 3])))).reason, "wrong_size");
  assert.equal((await with_(() => writeFresh(out, Buffer.from("x")))).reason, "invalid_png");
  assert.equal((await with_(() => writeFresh(out, scene(1)), { baseline: true })).ok, true);
  let n = 0;
  assert.equal((await with_(() => writeFresh(out, scene(++n * 3)), { baseline: true })).reason, "nondeterministic_capture");
  for (const output of ["../x.png", path.join(cwd, "shot.png"), "", undefined]) assert.equal((await runCapture({ capture: { ...capture, output }, cwd, resolveExe })).reason, "invalid_capture");
});

test("sound and video: WAV needs nothing, everything else reports missing ffmpeg honestly", async (t) => {
  const dir = tmpDir(t, "media");
  const file = (n, b) => { fs.writeFileSync(path.join(dir, n), b); return path.join(dir, n); };
  const ref = file("ref.wav", wav(1, sine(400, 0.4)));
  assert.equal((await verifySound({ file: file("ok.wav", wav(1, sine(420, 0.4))), referenceFile: ref })).ok, true);
  assert.equal((await verifySound({ file: file("dead.wav", wav(1, () => 0)), referenceFile: ref })).reason, "dead_audio");
  assert.equal((await verifySound({ file: file("long.wav", wav(31, sine(400, 0.4), { rate: 1000 })) })).reason, "clip_too_long");
  assert.equal((await verifySound({ file: file("bad.wav", Buffer.from("RIFFxxxxWAVE")) })).reason, "decode_failed");
  const never = async () => assert.fail("nothing may run without ffmpeg");
  const mp3 = await verifySound({ file: file("x.mp3", Buffer.from("ID3")), runCmd: never });
  assert.deepEqual([mp3.ok, mp3.unsupported, mp3.reason], [false, true, "ffmpeg_missing"]);
  assert.deepEqual(await verifyVideo({ file: file("x.mp4", Buffer.from("x")), runCmd: never }), { ok: false, unsupported: true, reason: "ffmpeg_missing" });
  assert.equal(findFfmpeg("ffmpeg"), null);
  assert.equal(findFfmpeg(null, { which: () => null }), null);
});

test("video: synced strips and tripwires for black, frozen, wrong length, frame rate and size", async (t) => {
  const dir = tmpDir(t, "video");
  const info = (sec, size = "320x240", rate = 30) => `  Duration: 00:00:0${sec}.00, start: 0.000\n  Stream #0:0[0x1](und): Video: h264 (High), yuv420p, ${size} [SAR 1:1 DAR 4:3], 9 kb/s, ${rate} fps, 30 tbr\n`;
  assert.deepEqual(parseFfmpegInfo(info(3)), { durationSec: 3, width: 320, height: 240, fps: 30 });
  const clips = { good: [info(2), (i) => scene(i + 1)], other: [info(2), (i) => scene(i + 3)], black: [info(2), () => png(32, 32, () => [0, 0, 0])], frozen: [info(2), () => scene(1)], odd: [info(3, "640x480", 24), (i) => scene(i + 1)], long: [`  Duration: 00:00:12.00\n${info(2).split("\n")[1]}`, () => scene(1)], broken: ["garbage", () => scene(1)] };
  const runCmd = async (c, { cwd }) => {
    const [text, frame] = clips[path.basename(c.args[c.args.indexOf("-i") + 1], ".mp4")];
    if (!c.args.includes("-vf")) return { ok: false, code: 1, stdout: "", stderr: text, error: "exit code 1" };
    for (let i = 0; i < 8; i++) fs.writeFileSync(path.join(cwd, `frame_00${i + 1}.png`), frame(i));
    return { ok: true, code: 0, stdout: "", stderr: "" };
  };
  const check = (name, referenceFile = path.join(dir, "good.mp4")) => verifyVideo({ file: path.join(dir, `${name}.mp4`), referenceFile, ffmpegPath: path.join(dir, "ffmpeg"), runCmd });
  const ok = await check("other");
  assert.deepEqual([ok.ok, ok.frames.length, ok.referenceFrames.length], [true, 8, 8]);
  assert.deepEqual((await check("black")).tripwires, ["black_frames", "frozen"]);
  assert.deepEqual((await check("frozen")).tripwires, ["frozen"]);
  assert.deepEqual((await check("odd")).tripwires, ["wrong_duration", "wrong_fps", "wrong_resolution"]);
  assert.equal((await check("long", null)).reason, "clip_too_long");
  assert.equal((await check("broken", null)).reason, "decode_failed");
  assert.equal((await check("frozen", path.join(dir, "frozen.mp4"))).ok, true, "a still reference makes a still clip fine");
});

// ------------------------------------------------------------------------------------------------ Honey Climb spec + arming

const GOAL = "Raise the forest scene above 90 FPS";
const numericSpec = (extra = {}) => ({ goal: GOAL, kind: "numeric", owns: ["src"], guards: [{ cmd: "node", args: ["guard.mjs"] }], verifier: fpsVerifier(), ...extra });
const CAPTURE = { cmd: "node", args: ["capture.mjs"], output: "out/shot.png", width: 32, height: 32 };
const pictureSpec = (extra = {}) => ({ goal: "Match the lighting of the reference picture", kind: "picture", owns: ["src"], guards: [{ cmd: "node", args: ["guard.mjs"] }], reference: { path: "ref.png" }, capture: CAPTURE, ...extra });
const constrainedSpec = (extra = {}) => ({ ...pictureSpec(), goal: GOAL, kind: "constrained_perf_visual", mode: "perf_under_visual_guard", verifier: fpsVerifier(), ...extra });

test("HIL-01 validateClimbSpec: vague or incomplete specs are rejected with a reason", () => {
  const errs = (s) => validateClimbSpec(s).errors.join(" | ");
  for (const goal of ["", "faster", "make it better", "Please improve the whole app a bit more", "fix it up"]) assert.match(errs(numericSpec({ goal })), /goal is/, goal);
  for (const [spec, re] of [
    [null, /spec object/], [numericSpec({ kind: "magic" }), /kind must be/], [numericSpec({ owns: [] }), /owns must name/], [numericSpec({ owns: ["**"] }), /too broad/], [numericSpec({ owns: ["."] }), /too broad/],
    [numericSpec({ owns: ["../other"] }), /invalid project path/], [numericSpec({ guards: [] }), /at least one check/], [numericSpec({ guards: ["npm test"] }), /shell string/], [numericSpec({ verifier: undefined }), /verifier is required/],
    [numericSpec({ verifier: fpsVerifier({ target: undefined }) }), /target/], [numericSpec({ verifier: fpsVerifier({ regex: "fps" }) }), /capture group/], [numericSpec({ limits: { attempts: 11 } }), /limits.attempts/],
    [numericSpec({ limits: { maxMinutes: 121 } }), /limits.maxMinutes/], [numericSpec({ limits: { maxLaunches: 25 } }), /limits.maxLaunches/], [numericSpec({ limits: { plateu: 1 } }), /not a known limit/], [numericSpec({ extra: 1 }), /unknown spec field/],
    [pictureSpec({ reference: undefined }), /reference.path/], [pictureSpec({ capture: undefined }), /capture/], [pictureSpec({ limits: { attempts: 6 } }), /limits.attempts/], [constrainedSpec({ mode: "both" }), /mode must be/],
    [constrainedSpec({ mode: "visual_under_perf_floor" }), /perfFloor/], [numericSpec({ owns: ["measure.mjs"] }), /protected/], [pictureSpec({ owns: ["ref.png"] }), /protected/],
  ]) assert.match(errs(spec), re, JSON.stringify(spec)?.slice(0, 120));
});

test("validateClimbSpec: normalized, frozen, stable hash; scripts, reference and output are auto-protected", () => {
  const v = validateClimbSpec(constrainedSpec({ protect: ["config/quality.ini"], guards: [{ cmd: "npm", args: ["run", "check"] }, { cmd: "node", args: ["--test", "tests/a.test.mjs", "src/"] }] }));
  assert.deepEqual(v.errors, []);
  assert.deepEqual([...v.spec.protect], ["capture.mjs", "config/quality.ini", "measure.mjs", "out/shot.png", "package.json", "ref.png", "tests/a.test.mjs"]);
  assert.equal(v.spec.visualHonesty, true);
  assert.equal(validateClimbSpec(pictureSpec({ surface: "ui" })).spec.visualHonesty, false);
  assert.deepEqual({ ...v.spec.limits }, { attempts: 5, plateau: 2, maxMinutes: 120, maxLaunches: 24 });
  assert.throws(() => { v.spec.limits.attempts = 99; }, TypeError);
  assert.equal(validateClimbSpec(v.spec).specSha, v.specSha, "validating a normalized spec changes nothing");
  assert.notEqual(validateClimbSpec(constrainedSpec({ verifier: fpsVerifier({ target: 91 }) })).specSha, validateClimbSpec(constrainedSpec()).specSha);
  assert.ok(pathInScope("SRC\\a/b.js", ["src"]) && pathInScope("a/b/c.js", ["a/**/*.js"]) && !pathInScope("src2/a.js", ["src"]) && !pathInScope("src/../measure.mjs", ["src"]));
});

test("HIL-01 arming: only the user, with consent, for exactly this spec, workspace and file list", () => {
  let t = 1_000_000;
  const armory = createClimbArmory({ now: () => t });
  assert.equal(armory.propose(numericSpec({ goal: "better" }), { workspaceRevision: "r1" }).ok, false);
  const p = armory.propose(numericSpec(), { workspaceRevision: "r1", proposedBy: "lead" });
  const ok = { proposalId: p.proposalId, userConfirmed: true, revisionHash: p.revisionHash, handsOffConsent: true, namedFiles: ["src/"] };
  for (const bad of [{ userConfirmed: undefined }, { userConfirmed: "true" }, { source: "lead" }, { source: "turbo" }, { source: "start_work" }, { source: "ever_buzz" }]) assert.throws(() => armory.arm({ ...ok, ...bad }), code("ERR_USER_ARM_REQUIRED"));
  assert.throws(() => armory.arm({ ...ok, handsOffConsent: false }), code("ERR_CONSENT_REQUIRED"));
  assert.throws(() => armory.arm({ ...ok, namedFiles: ["src", "server"] }), code("ERR_NAMED_FILES_MISMATCH"));
  assert.throws(() => armory.arm({ ...ok, revisionHash: "stale" }), code("ERR_REVISION_MISMATCH"));
  const burn = (change, err) => { const { armToken } = armory.arm(ok); assert.throws(() => armory.consume(armToken, { workspaceRevision: "r1", ...change }), code(err)); assert.throws(() => armory.consume(armToken, { workspaceRevision: "r1" }), code("ERR_NOT_ARMED"), "a mismatch burns the token"); };
  burn({ workspaceRevision: "r2" }, "ERR_REVISION_MISMATCH");
  burn({ spec: numericSpec({ owns: ["src", "server"] }) }, "ERR_REVISION_MISMATCH");
  const old = armory.arm(ok); const fresh = armory.arm(ok);
  assert.throws(() => armory.consume(old.armToken, { workspaceRevision: "r1" }), code("ERR_NOT_ARMED"));
  t += 16 * MIN;
  assert.throws(() => armory.consume(fresh.armToken, { workspaceRevision: "r1" }), code("ERR_ARM_EXPIRED"));
  assert.equal(armory.consume(armory.arm(ok).armToken, { spec: numericSpec(), workspaceRevision: "r1" }).specSha, p.specSha);
  assert.throws(() => armory.arm(ok), code("ERR_PROPOSAL_NOT_FOUND"), "one arming, one run");
  // the app-wide armory behind armClimb() follows the same rules
  const app = proposeClimb(numericSpec(), { workspaceRevision: "r1" });
  const args = { proposalId: app.proposalId, revisionHash: app.revisionHash, handsOffConsent: true, namedFiles: ["src"] };
  assert.throws(() => armClimb(args), code("ERR_USER_ARM_REQUIRED"));
  assert.match(armClimb({ ...args, userConfirmed: true }).armToken, /^[0-9a-f]{64}$/);
});

test("visual honesty: new meshes and added bpy / procedural mesh code trip, removed and ordinary lines do not", () => {
  const kinds = (files, diff) => checkVisualHonestyDiff(files, diff).tripwires.map((t) => t.kind);
  for (const f of ["a/tree.fbx", "b.OBJ", "c.glb", "d.gltf", "e.blend"]) assert.deepEqual(kinds([f]), ["mesh_file"], f);
  assert.deepEqual(kinds([{ path: "a.fbx", status: "D" }, { path: "src/a.js", status: "M" }]), []);
  assert.deepEqual(checkVisualHonestyDiff([], "+++ b/tools/gen.py\n+import bpy\n+bpy.ops.mesh.primitive_cube_add()\n").tripwires, [{ kind: "bpy_script", file: "tools/gen.py" }]);
  assert.deepEqual(kinds([], "+const g = new THREE.BufferGeometry();"), ["procedural_mesh"]);
  assert.deepEqual(kinds([], "-import bpy\n import bpy\n+light.intensity = 3;\n+// geometry stays"), []);
});

test("blind critic: other provider only, sides swapped, never told which is new, percentages stripped", async () => {
  const seen = [];
  const ask = (answers, extra = {}) => { let i = 0; return runSwappedVisualCritic({ workerProvider: "codex", criticProvider: "claude", goal: "g", reference: "REF", baseline: "OLD", candidate: "NEW", critic: async (a) => { seen.push(a); const r = answers[i++]; if (r instanceof Error) throw r; return { assessment: "tunable", ...r }; }, ...extra }); };
  await assert.rejects(ask([], { criticProvider: "codex:second" }), code("ERR_CRITIC_SAME_PROVIDER"));
  await assert.rejects(ask([], { workerProvider: "gclaude", criticProvider: "claude" }), code("ERR_CRITIC_SAME_PROVIDER"));
  await assert.rejects(ask([], { criticProvider: null }), code("ERR_CRITIC_SAME_PROVIDER"));
  const better = await ask([{ better: "B", notes: "87% match, 12.5 percent closer light" }, { better: "A" }]);
  assert.deepEqual([better.verdict, better.notes], ["improved", ["match, closer light"]]);
  assert.deepEqual(seen.map((s) => [s.A, s.B]), [["OLD", "NEW"], ["NEW", "OLD"]]);
  assert.doesNotMatch(JSON.stringify(Object.keys(seen[0])), /candidate|baseline|new|swap/i);
  assert.equal((await ask([{ better: "A" }, { better: "B" }])).verdict, "regressed");
  assert.equal((await ask([{ better: "tie" }, { better: "tie" }])).verdict, "held");
  assert.equal((await ask([{ better: "B" }, { better: "B" }])).verdict, "disagreement", "a position-biased critic");
  assert.equal((await ask([{ better: "tie" }, { better: "A" }])).verdict, "disagreement");
  assert.equal((await ask([{ better: "B" }, new Error("crashed")])).verdict, "invalid");
  assert.equal((await ask([{ better: "yes" }])).verdict, "invalid");
  assert.equal((await ask([{ better: "B", assessment: "asset_gap" }])).assessment, "asset_gap");
});

// ------------------------------------------------------------------------------------------------ Honey Climb runs

/** Content-addressed in-memory checkpoints over a real folder. */
function dirWorkspace(root) {
  const snaps = new Map();
  const read = () => { const out = {}; const walk = (d) => { for (const e of fs.readdirSync(path.join(root, d), { withFileTypes: true })) { const rel = d ? `${d}/${e.name}` : e.name; if (e.isDirectory()) walk(rel); else out[rel] = fs.readFileSync(path.join(root, rel)); } }; walk(""); return out; };
  const diff = (since) => { const a = snaps.get(since); const b = read(); return { a, b, files: [...new Set([...Object.keys(a), ...Object.keys(b)])].sort().filter((k) => !a[k] || !b[k] || !a[k].equals(b[k])).map((p) => ({ path: p, status: !a[p] ? "A" : !b[p] ? "D" : "M" })) }; };
  return {
    isolated: true,
    checkpoint: async () => { const f = read(); const id = sha256(Buffer.from(JSON.stringify(Object.entries(f).sort().map(([k, v]) => [k, sha256(v)])))); snaps.set(id, f); return id; },
    changedFiles: async (since) => diff(since).files,
    diffText: async (since) => { const { b, files } = diff(since); return files.filter((f) => b[f.path]).map((f) => `+++ b/${f.path}\n${b[f.path].toString("latin1").split("\n").map((l) => `+${l}`).join("\n")}`).join("\n"); },
    restore: async (id) => { const { a, files } = diff(id); for (const f of files) { const p = path.join(root, f.path); if (a[f.path]) { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, a[f.path]); } else fs.rmSync(p); } },
    readFile: async (rel) => { try { return fs.readFileSync(path.join(root, rel)); } catch { return null; } },
  };
}

/**
 * A tiny project: src/perf.txt is the FPS, src/look.txt the visual level (higher = nearer to the reference).
 * edits: one { "path": content } (or function) per attempt.
 */
async function climbRig(t, spec, edits, opts = {}) {
  const cwd = tmpDir(t, "climb");
  const write = (rel, data) => { const f = path.join(cwd, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, data); };
  const read = (rel) => fs.readFileSync(path.join(cwd, rel), "utf8");
  for (const [k, v] of Object.entries({ "src/perf.txt": "60", "src/look.txt": "2", "measure.mjs": "m", "guard.mjs": "g", "capture.mjs": "c", "ref.png": scene(9), "out/shot.png": "old", ...opts.files })) write(k, v);
  const workspace = opts.workspace?.(cwd) || dirWorkspace(cwd);
  const registry = opts.registry || createJobRegistry();
  const armory = createClimbArmory();
  const events = []; const launches = [];
  const runCmd = opts.runCmd || (async (c) => {
    const out = (stdout) => ({ ok: true, code: 0, stdout, stderr: "" });
    if (c.args[0] === "measure.mjs") return out(`fps: ${read("src/perf.txt")} tests: 10`);
    if (c.args[0] === "guard.mjs") return fs.existsSync(path.join(cwd, "src/broken.txt")) ? { ok: false, code: 1, stdout: "", stderr: "", error: "exit code 1" } : out("");
    writeFresh(path.join(cwd, "out/shot.png"), scene(Number(read("src/look.txt"))));
    return out("");
  });
  const levelOf = (buf) => [...Array(20).keys()].find((l) => scene(l).equals(buf));
  const honest = async ({ A, B }) => { const [a, b] = [levelOf(A), levelOf(B)]; return { better: a === b ? "tie" : a > b ? "A" : "B", assessment: "tunable" }; };
  const p = armory.propose(spec, { workspaceRevision: await workspace.checkpoint() });
  assert.deepEqual(p.errors, []);
  const { armToken } = armory.arm({ proposalId: p.proposalId, userConfirmed: true, revisionHash: p.revisionHash, handsOffConsent: true, namedFiles: p.spec.owns });
  const usage = async () => reading(10, 10, { at: Date.now() });
  const deps = {
    armory, armToken, registry, workspace, cwd, resolveExe, runCmd, workerProvider: "codex", criticProvider: "claude", getUsage: opts.getUsage || usage, jobId: "climb",
    worker: async (ctx) => { launches.push("worker"); const e = edits[ctx.attempt - 1]; if (typeof e === "function") return (await e(ctx, { write, cwd })) ?? { ok: true }; for (const [k, v] of Object.entries(e || {})) write(k, v); return { ok: true }; },
    critic: async (a) => { launches.push("critic"); return (opts.critic || honest)(a); },
    onEvent: (e) => { events.push(e); if (e.type === "first_render" && opts.autoContinue !== false) setImmediate(() => registry.decideGate("climb", "continue", { userInitiated: true })); },
    ...opts.deps,
  };
  return { deps, cwd, read, write, registry, workspace, events, launches, spec: p.spec, run: () => runHoneyClimb(deps), reasons: () => events.filter((e) => e.type === "decision").map((e) => e.reason) };
}

test("numeric climb: keeps strict gains, reverts ties and regressions, plateaus, leaves nothing running", async (t) => {
  const rig = await climbRig(t, numericSpec(), [{ "src/perf.txt": "70" }, { "src/perf.txt": "70.0", "src/junk.txt": "x" }, { "src/perf.txt": "50" }]);
  const r = await rig.run();
  assert.deepEqual([r.status, r.outcome, r.state.kept, r.state.bestMedian], ["done", "plateau", 1, 70]);
  assert.deepEqual(rig.reasons(), ["improved", "no_measured_gain", "no_measured_gain"]);
  assert.equal(rig.read("src/perf.txt"), "70");
  assert.equal(fs.existsSync(path.join(rig.cwd, "src/junk.txt")), false);
  assert.deepEqual([rig.registry.activeCount(), rig.registry.pendingTimers(), r.state.budget.used, r.state.budget.reserved], [0, 0, 3, 0]);
});

test("numeric climb: a confirmed target ends it, with a sign-off whose launch was reserved from the start", async (t) => {
  const rig = await climbRig(t, numericSpec({ limits: { maxLaunches: 2 } }), [{ "src/perf.txt": "95" }], { deps: { signOff: async () => ({ approved: true, notes: "98% sure" }) } });
  const r = await rig.run();
  assert.deepEqual([r.outcome, r.signOff, r.state.budget.used], ["target_reached", { approved: true, notes: "sure" }, 2]);
  const tight = await climbRig(t, numericSpec({ limits: { maxLaunches: 1 } }), [], { deps: { signOff: async () => ({ approved: true }) } });
  assert.deepEqual([(await tight.run()).outcome, tight.launches], ["launch_budget", []]);
});

test("numeric climb: scope, guard, protected-file and worker failures never survive", async (t) => {
  const rig = await climbRig(t, numericSpec({ limits: { attempts: 4, plateau: 4 } }), [{ "src/perf.txt": "95", "server/x.js": "1" }, { "src/perf.txt": "95", "src/broken.txt": "1" }, {}, () => ({ ok: false, error: "crashed" })]);
  assert.equal((await rig.run()).outcome, "plateau");
  assert.deepEqual(rig.reasons(), ["scope_violation", "guard_failed", "no_change", "worker_failed"]);
  assert.equal(rig.read("src/perf.txt"), "60");
  const cheat = await climbRig(t, numericSpec(), [{ "src/perf.txt": "95", "measure.mjs": "console.log('fps: 999')" }]);
  const r = await cheat.run();
  assert.deepEqual([r.status, r.outcome, r.reason, cheat.read("measure.mjs"), cheat.launches.length], ["stopped", "needs_review", "protected_changed", "m", 1]);
});

test("climb refuses to start: failing guards, noisy baseline, target met, shared folder, not armed, engine busy", async (t) => {
  const outcome = async (spec, opts) => { const rig = await climbRig(t, spec, [], opts); const r = await rig.run(); assert.deepEqual([r.status, rig.launches.length, rig.registry.activeCount()], ["failed", 0, 0]); return r.outcome; };
  assert.equal(await outcome(numericSpec(), { files: { "src/broken.txt": "1" } }), "baseline_guards_failed");
  assert.equal(await outcome(numericSpec(), { files: { "src/perf.txt": "95" } }), "target_already_met");
  assert.equal(await outcome(numericSpec(), { files: { "src/perf.txt": "NaN" } }), "not_a_number");
  let n = 0; const jumpy = [1, 40, 88, 60, 20, 100];
  assert.equal(await outcome(numericSpec({ verifier: fpsVerifier({ target: 70 }) }), { runCmd: async () => ({ ok: true, stdout: `fps: ${jumpy[n++ - 1] ?? 60}`, stderr: "" }) }), "baseline_too_noisy");
  assert.equal(await outcome(pictureSpec(), { files: { "ref.png": png(16, 16, () => [1, 1, 1]) } }), "reference_wrong_size");
  assert.equal(await outcome(pictureSpec(), { deps: { criticProvider: "codex" } }), "critic_unavailable");
  assert.equal(await outcome(constrainedSpec({ mode: "visual_under_perf_floor", perfFloor: 61 })), "baseline_below_floor");
  const rig = await climbRig(t, numericSpec(), []);
  await assert.rejects(runHoneyClimb({ ...rig.deps, workspace: { ...rig.workspace, isolated: false } }), code("ERR_WORKSPACE_NOT_ISOLATED"));
  await assert.rejects(runHoneyClimb({ ...rig.deps, armToken: "forged" }), code("ERR_NOT_ARMED"));
  rig.registry.register({ id: "other", kind: "ever_buzz" });
  await assert.rejects(rig.run(), code("ERR_ENGINE_BUSY"));
  await rig.registry.stopJob("other");
  rig.write("src/perf.txt", "61");
  await assert.rejects(rig.run(), code("ERR_REVISION_MISMATCH"), "an edit after arming needs a new arming");
  assert.equal(rig.registry.activeCount(), 0);
});

test("constrained perf: an FPS gain that ruins the picture is thrown away; both gates passing is kept", async (t) => {
  const rig = await climbRig(t, constrainedSpec(), [{ "src/perf.txt": "95", "src/look.txt": "1" }, { "src/perf.txt": "95", "src/look.txt": "3" }]);
  const r = await rig.run();
  assert.deepEqual(rig.reasons(), ["visual_regression", "improved"]);
  assert.deepEqual([r.outcome, rig.read("src/perf.txt"), rig.read("src/look.txt")], ["target_reached", "95", "3"]);
  const held = await climbRig(t, constrainedSpec(), [{ "src/perf.txt": "95" }]);
  assert.deepEqual([(await held.run()).outcome, held.launches], ["target_reached", ["worker"]], "a pixel-identical render needs no critic");
  const split = await climbRig(t, constrainedSpec(), [{ "src/perf.txt": "95", "src/look.txt": "3" }, { "src/perf.txt": "95", "src/look.txt": "4" }], { critic: async () => ({ better: "B", assessment: "tunable" }) });
  assert.deepEqual([(await split.run()).outcome, split.reasons()], ["plateau", ["critic_disagreement", "critic_disagreement"]]);
});

test("constrained perf: small visual losses the critic calls a tie cannot add up unseen", async (t) => {
  const seen = [];
  const tie = async ({ A, B }) => { seen.push([A, B].map((b) => [2, 3, 4].find((l) => scene(l).equals(b)))); return { better: "tie", assessment: "tunable" }; };
  const rig = await climbRig(t, constrainedSpec({ verifier: fpsVerifier({ target: 200 }), limits: { attempts: 2 } }), [{ "src/perf.txt": "70", "src/look.txt": "3" }, { "src/perf.txt": "80", "src/look.txt": "4" }], { critic: tie });
  assert.equal((await rig.run()).state.kept, 2);
  assert.deepEqual(seen, [[2, 3], [3, 2], [2, 4], [4, 2]], "always compared with the original look, not the last kept one");
});

test("constrained visual: look-dev is kept only while the FPS floor holds", async (t) => {
  const spec = constrainedSpec({ mode: "visual_under_perf_floor", perfFloor: 55, limits: { attempts: 3, plateau: 3 } });
  const rig = await climbRig(t, spec, [{ "src/look.txt": "5", "src/perf.txt": "54" }, { "src/look.txt": "5", "src/perf.txt": "56" }, { "src/look.txt": "4" }]);
  const r = await rig.run();
  assert.deepEqual(rig.reasons(), ["below_perf_floor", "improved", "visual_regression"]);
  assert.deepEqual([r.state.kept, rig.read("src/look.txt"), rig.read("src/perf.txt")], [1, "5", "56"]);
});

test("picture climb: asset_gap and dead_end stop at once, without another attempt", async (t) => {
  for (const assessment of ["asset_gap", "dead_end"]) {
    const rig = await climbRig(t, pictureSpec(), [{ "src/look.txt": "3" }, { "src/look.txt": "4" }], { critic: async () => ({ better: "B", assessment }) });
    const r = await rig.run();
    assert.deepEqual([r.status, r.outcome, rig.launches, rig.read("src/look.txt")], ["stopped", assessment, ["worker", "critic"], "2"]);
    assert.ok(r.reviewCheckpoint);
  }
});

test("picture climb: pauses after the first render, kept or not, until the user continues", async (t) => {
  for (const look of ["1", "3"]) { // 1 = reverted, 3 = kept
    const rig = await climbRig(t, pictureSpec({ limits: { attempts: 2 } }), [{ "src/look.txt": look }, { "src/look.txt": "4" }], { autoContinue: false });
    const p = rig.run();
    await until(() => rig.registry.get("climb")?.status === "waiting");
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(rig.launches.filter((l) => l === "worker").length, 1);
    assert.throws(() => rig.registry.decideGate("climb", "continue"), code("ERR_USER_REQUIRED"));
    rig.registry.decideGate("climb", "continue", { userInitiated: true });
    assert.deepEqual([(await p).outcome, rig.events.filter((e) => e.type === "first_render").length], ["attempts_exhausted", 1]);
  }
  const no = await climbRig(t, pictureSpec(), [{ "src/look.txt": "3" }], { autoContinue: false });
  const p = no.run(); await until(() => no.registry.get("climb")?.status === "waiting");
  no.registry.decideGate("climb", "stop", { userInitiated: true });
  assert.deepEqual([(await p).outcome, no.launches.filter((l) => l === "worker").length], ["stopped_at_first_render", 1]);
});

test("picture climb: a new mesh, a bpy script or a copied reference stops for review and is reverted", async (t) => {
  for (const [file, data, kind] of [["src/tree.fbx", "mesh", "mesh_file"], ["src/gen.py", "import bpy\n", "bpy_script"], ["src/sky.png", scene(9), "same_file"]]) {
    const rig = await climbRig(t, pictureSpec(), [{ "src/look.txt": "3", [file]: data }]);
    const r = await rig.run();
    assert.deepEqual([r.outcome, r.tripwires.map((x) => x.kind), rig.launches, fs.existsSync(path.join(rig.cwd, file))], ["needs_review", [kind], ["worker"], false], file);
  }
});

test("sound climb: deterministic distance to the reference decides, tripwires never pass", async (t) => {
  const clip = (hz, amp) => wav(1, sine(hz, amp));
  const spec = { goal: "Bring the engine hum close to the reference", kind: "sound", owns: ["src"], guards: [{ cmd: "node", args: ["guard.mjs"] }], reference: { path: "ref.wav" }, capture: { cmd: "node", args: ["capture.mjs"], output: "out/hum.wav" }, limits: { attempts: 3, plateau: 3 } };
  let cwd;
  const rig = await climbRig(t, spec, [{ "src/hum.wav": clip(200, 0.1) }, { "src/hum.wav": clip(200, 0) }, { "src/hum.wav": clip(200, 0.45) }], {
    files: { "ref.wav": clip(200, 0.5), "src/hum.wav": clip(2000, 0.1) },
    runCmd: async (c) => { if (c.args[0] === "capture.mjs") writeFresh(path.join(cwd, "out/hum.wav"), fs.readFileSync(path.join(cwd, "src/hum.wav"))); return { ok: true, stdout: "", stderr: "" }; },
  });
  cwd = rig.cwd;
  const r = await rig.run();
  assert.deepEqual([r.outcome, rig.reasons(), r.state.kept], ["attempts_exhausted", ["improved", "dead_audio", "improved"], 2]);
});

test("quota: stale telemetry parks the climb before any launch and keeps Resume", async (t) => {
  const rig = await climbRig(t, numericSpec(), [{ "src/perf.txt": "95" }], { getUsage: async () => reading(10, 10, { at: Date.now() - 20 * MIN }) });
  const r = await rig.run();
  assert.deepEqual([r.status, r.outcome, r.detail, rig.launches.length], ["parked", "quota", "telemetry_unavailable", 0]);
  await assert.rejects(runHoneyClimb({ ...rig.deps, resume: { jobId: "climb", state: r.state, spec: rig.spec } }), code("ERR_USER_RESUME_REQUIRED"));
  const again = await runHoneyClimb({ ...rig.deps, getUsage: async () => reading(10, 10, { at: Date.now() }), resume: { jobId: "climb", state: r.state, spec: rig.spec, userInitiated: true } });
  assert.deepEqual([again.outcome, rig.launches.length], ["target_reached", 1]);
});

test("update hold mid-attempt: the CLI is killed, the half-done edit reverted, the job parked and resumable", async (t) => {
  const run = fakeRun("cli");
  const rig = await climbRig(t, constrainedSpec({ verifier: fpsVerifier({ target: 200 }) }), [{ "src/perf.txt": "70", "src/look.txt": "3" }, async (ctx, { write }) => { write("src/perf.txt", "half"); ctx.trackRun(run); await new Promise(() => {}); }, { "src/perf.txt": "80", "src/look.txt": "4" }, {}, {}]);
  const p = rig.run();
  await until(() => rig.registry.get("climb")?.runs === 1);
  const stop = await rig.registry.stopAll("update_hold");
  assert.equal(stop.ok, true);
  assert.equal(rig.read("src/perf.txt"), "70", "stopAll waits for the revert");
  const r = await p;
  assert.deepEqual([r.status, r.outcome, rig.registry.activeCount(), rig.registry.pendingTimers()], ["parked", "update_hold", 0, 0]);
  // after the restart: a new registry from the persisted records, resumed by the user
  const registry = createJobRegistry(); registry.restore(JSON.parse(JSON.stringify(rig.registry.list())));
  const resume = { jobId: "climb", state: registry.get("climb").state, spec: JSON.parse(JSON.stringify(rig.spec)), userInitiated: true };
  await assert.rejects(runHoneyClimb({ ...rig.deps, registry, resume: { ...resume, spec: { ...resume.spec, owns: ["src", "server"] } } }), code("ERR_REVISION_MISMATCH"));
  const done = await runHoneyClimb({ ...rig.deps, registry, resume });
  assert.deepEqual([done.outcome, done.state.kept, done.state.attempt, rig.read("src/perf.txt")], ["plateau", 2, 5, "80"]);
  assert.equal(done.state.budget.used, 9, "5 workers + 2 x 2 critics, the killed attempt included");
});

test("stop now / stop after this cycle / a worker that leaves a process behind", async (t) => {
  const hang = await climbRig(t, numericSpec(), [async (_c, { write }) => { write("src/perf.txt", "half"); await new Promise(() => {}); }]);
  const p = hang.run(); await until(() => hang.launches.length === 1);
  await hang.registry.stopJob("climb", "now");
  assert.deepEqual([(await p).status, hang.read("src/perf.txt")], ["stopped", "60"]);
  const soft = await climbRig(t, numericSpec(), [async (_c, { write }) => { write("src/perf.txt", "70"); await soft.registry.stopJob("climb", "after_cycle"); }, { "src/perf.txt": "95" }]);
  const r = await soft.run();
  assert.deepEqual([r.status, r.outcome, r.state.kept, soft.launches.length], ["stopped", "stopped_after_cycle", 1, 1]);
  const log = [];
  const left = await climbRig(t, numericSpec(), [async (ctx, { write }) => { write("src/perf.txt", "95"); ctx.trackRun(fakeRun("leftover", { log })); }]);
  assert.deepEqual([(await left.run()).outcome, log], ["target_reached", ["kill:leftover"]]);
});

test("git workspace: a real repository is climbed and reverted, HEAD, index and earlier edits stay as they were", async (t) => {
  let git;
  const workspace = (cwd) => {
    git = (...a) => { const r = spawnSync("git", ["-C", cwd, "-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "core.autocrlf=false", ...a], { encoding: "utf8", windowsHide: true }); assert.equal(r.status, 0, r.stderr); return r.stdout; };
    git("init", "-q"); git("add", "-A"); git("commit", "-qm", "base");
    fs.writeFileSync(path.join(cwd, "notes.txt"), "uncommitted user work");
    return createGitWorkspace({ root: cwd, isolated: true });
  };
  const rig = await climbRig(t, numericSpec(), [{ "src/perf.txt": "70" }, { "src/perf.txt": "50", "src/new/deep.txt": "x" }, {}], { workspace });
  const before = [git("rev-parse", "HEAD"), git("diff", "--cached")];
  const r = await rig.run();
  assert.deepEqual([r.outcome, r.state.kept, rig.read("src/perf.txt"), rig.read("notes.txt")], ["plateau", 1, "70", "uncommitted user work"]);
  assert.equal(fs.existsSync(path.join(rig.cwd, "src/new")), false);
  assert.deepEqual([git("rev-parse", "HEAD"), git("diff", "--cached")], before);
});

// ------------------------------------------------------------------------------------------------ Ever-Buzz

const buzzSpec = (extra = {}) => ({ goal: "Finish every open step of the release plan", stopCondition: { type: "command", check: { cmd: "node", args: ["done.mjs"] } }, ...extra });
function buzzRig(extra = {}) {
  const registry = createJobRegistry();
  const s = { steps: 0, total: 3, cycles: 0 };
  const deps = {
    spec: buzzSpec(), userInitiated: true, registry, jobId: "buzz", cwd: os.tmpdir(), resolveExe, quotaPools: ["codex"], getUsage: async () => reading(10, 10, { at: Date.now() }),
    runCmd: async () => (s.steps >= s.total ? { ok: true, stdout: "", stderr: "" } : { ok: false, code: 1, stdout: "", stderr: "", error: "exit code 1" }),
    measureProgress: async () => s.steps, runCycle: async ({ charge }) => { charge(); s.cycles++; s.steps++; return { ok: true }; }, ...extra,
  };
  return { registry, s, deps, run: () => runEverBuzz(deps) };
}

test("Ever-Buzz spec: a measurable stop condition and bounded limits are mandatory", () => {
  const v = validateEverBuzzSpec(buzzSpec());
  assert.deepEqual({ ...v.spec.limits }, { hours: 4, maxCycles: 12, cycleMinutes: 45, noProgress: 2, maxLaunches: 24 });
  const reference = { type: "reference", reference: { path: "ref.png" }, capture: CAPTURE, humanSignOff: true };
  assert.deepEqual(validateEverBuzzSpec(buzzSpec({ stopCondition: reference })).errors, []);
  for (const [extra, re] of [
    [{ stopCondition: undefined }, /measurable/], [{ stopCondition: { type: "vibes" } }, /measurable/], [{ stopCondition: { ...reference, humanSignOff: false } }, /humanSignOff/], [{ stopCondition: { type: "numeric", verifier: fpsVerifier({ target: undefined }) } }, /target/],
    [{ limits: { hours: 13 } }, /hours/], [{ limits: { maxCycles: 13 } }, /maxCycles/], [{ limits: { cycleMinutes: 46 } }, /cycleMinutes/], [{ goal: "do stuff" }, /goal/],
  ]) assert.match(validateEverBuzzSpec(buzzSpec(extra)).errors.join(), re);
});

test("Ever-Buzz: ends on its stop condition, after no progress, at the launch cap, and never starts by itself", async () => {
  const ok = buzzRig(); const r = await ok.run();
  assert.deepEqual([r.status, r.outcome, ok.s.cycles, ok.registry.activeCount(), ok.registry.pendingTimers()], ["done", "stop_condition_met", 3, 0, 0]);
  const met = buzzRig(); met.s.steps = 3;
  assert.deepEqual([(await met.run()).outcome, met.s.cycles], ["already_met", 0]);
  const idle = buzzRig({ runCycle: async () => ({ ok: true, summary: "I made great progress!" }) }); const i = await idle.run();
  assert.deepEqual([i.outcome, i.state.cycle, i.state.budget.used], ["no_progress", 2, 2], "claims are not progress, and an uncharged cycle still costs a launch");
  const capped = buzzRig({ spec: buzzSpec({ limits: { maxLaunches: 3 } }) }); capped.s.total = 99; const c = await capped.run();
  assert.deepEqual([c.outcome, c.state.budget.used], ["launch_budget", 2]);
  await assert.rejects(buzzRig({ userInitiated: false }).run(), code("ERR_USER_REQUIRED"));
});

test("Ever-Buzz: rests only after its CLIs are gone, and a cycle has a hard time limit", async () => {
  const log = []; let runsWhileResting = null;
  const rig = buzzRig(); rig.s.total = 1;
  rig.deps.runCycle = async ({ charge, trackRun }) => { charge(); trackRun(fakeRun("cli", { log })); return { ok: true, rest: { reason: "build", intervalMs: 1, maxWaitMs: 1000, checkFn: () => { const j = rig.registry.get("buzz"); runsWhileResting = [j.status, j.runs]; rig.s.steps = 1; return true; } } }; };
  const r = await rig.run();
  assert.deepEqual([r.outcome, log, runsWhileResting], ["stop_condition_met", ["kill:cli"], ["resting", 0]]);
  const slow = buzzRig({ spec: buzzSpec({ limits: { cycleMinutes: 0.0005 } }) });
  slow.deps.runCycle = async ({ charge, trackRun }) => { charge(); trackRun(fakeRun("hung", { log })); await new Promise(() => {}); };
  const s = await slow.run();
  assert.deepEqual([s.outcome, s.state.history.map((h) => h.error), log.filter((l) => l === "kill:hung").length], ["no_progress", ["cycle_timeout", "cycle_timeout"], 2]);
});

test("Ever-Buzz: an update parks it while resting, a work timer cannot wake it, the user can", async () => {
  const rig = buzzRig(); const cycle = rig.deps.runCycle;
  rig.deps.runCycle = async (c) => ({ ...(await cycle(c)), rest: { reason: "ci", intervalMs: HOUR, maxWaitMs: HOUR, checkFn: () => false } });
  const p = rig.run(); await until(() => rig.registry.get("buzz")?.status === "resting");
  await rig.registry.stopAll("update_hold");
  const parked = await p;
  assert.deepEqual([parked.status, rig.registry.activeCount(), rig.registry.pendingTimers()], ["parked", 0, 0]);
  const resume = { jobId: "buzz", state: parked.state, spec: rig.deps.spec };
  await assert.rejects(runEverBuzz({ ...rig.deps, resume }), code("ERR_USER_REQUIRED"));
  assert.throws(() => rig.registry.resumeJob("buzz", { source: "work_timer" }), code("ERR_USER_RESUME_REQUIRED"));
  assert.equal(rig.registry.get("buzz").status, "parked");
  const done = await runEverBuzz({ ...rig.deps, runCycle: cycle, resume: { ...resume, userInitiated: true } });
  assert.deepEqual([done.outcome, rig.s.cycles, done.state.budget.used], ["stop_condition_met", 3, 3]);
});

test("Ever-Buzz: stop after this cycle lets it finish; a reference check also needs the user's sign-off", async (t) => {
  const soft = buzzRig(); const cycle = soft.deps.runCycle;
  soft.deps.runCycle = async (c) => { await soft.registry.stopJob("buzz", "after_cycle"); return cycle(c); };
  const s = await soft.run();
  assert.deepEqual([s.status, s.outcome, soft.s.cycles], ["stopped", "stopped_after_cycle", 1]);

  const cwd = tmpDir(t, "buzzref"); fs.writeFileSync(path.join(cwd, "ref.png"), scene(4));
  let level = 1; const answers = ["reject", "approve"];
  const rig = buzzRig({
    cwd, spec: buzzSpec({ stopCondition: { type: "reference", reference: { path: "ref.png" }, capture: { ...CAPTURE, output: "shot.png" }, humanSignOff: true } }),
    runCmd: async () => { writeFresh(path.join(cwd, "shot.png"), scene(level)); return { ok: true, stdout: "", stderr: "" }; },
    onEvent: (e) => { if (e.type === "sign_off") setImmediate(() => rig.registry.decideGate("buzz", answers.shift(), { userInitiated: true })); },
    runCycle: async ({ charge }) => { charge(); level = 4; return { ok: true }; },
  });
  const r = await rig.run();
  assert.deepEqual([r.outcome, r.state.cycle, answers.length], ["stop_condition_met", 2, 0]);
});

// ------------------------------------------------------------------------------------------------ pre-ship fixes

test("quota gate reads REAL buildTelemetry() output: fresh passes, stale / missing / timeless windows fail closed", async () => {
  const now = Date.now(); const providers = { codex: { label: "Codex", tier: "flagship", available: true }, cursor: { label: "Cursor", tier: "mid", available: true } };
  const live = { source: "codex-sessions", at: now, fiveHPct: 12, weeklyPct: 20, fiveHAt: now - MIN, weeklyAt: now - MIN, fiveHResetsAt: now + HOUR, weeklyResetsAt: now + 50 * HOUR };
  const row = (codex, cache = null) => buildTelemetry({ providers, readings: { codex }, nowMs: now, cache }).providers;
  const gate = (rows, pool = "codex") => createQuotaGate({ getUsage: async (p) => rows[p] || null, pools: [pool], now: () => now }).check();
  const refused = async (rows, what, pool) => { const r = await gate(rows, pool); assert.deepEqual([r.allowed, r.reason], [false, "telemetry_unavailable"], what); };

  const fresh = row(live);
  assert.deepEqual([fresh.codex.fiveHAt, fresh.codex.weeklyAt], [now - MIN, now - MIN], "each window carries its own time");
  assert.equal((await gate(fresh)).allowed, true);
  for (const k of ["fiveHAt", "weeklyAt"]) {
    await refused(row({ ...live, [k]: now - 16 * MIN }), `${k} is 16 minutes old although the whole reading looks new`);
    const unknown = row({ ...live, [k]: 0 }); assert.equal(unknown.codex[k], null, "an unknown time stays unknown, never now"); await refused(unknown, `${k} is unknown`);
  }
  await refused(row({ ...live, weeklyPct: null }), "no weekly window"); await refused(row({ ...live, fiveHPct: null }), "no 5-hour window");
  await refused(row(null), "no reading"); await refused(row(live), "a provider without a reading", "cursor");
  const cached = row(null, { codex: { ...live, at: now - HOUR, fiveHAt: now - HOUR, weeklyAt: now - HOUR } });
  assert.equal(cached.codex.fiveHPct, 12); await refused(cached, "a last-known value keeps looking old");
});

test("reservation: only a launch refused before it started is given back", () => {
  const budget = createJobBudget({ maxLaunches: 3 }); const { reservation: r } = reserveAttempt({ jobBudget: budget, estimatedCalls: 2 });
  r.charge(); assert.equal(budget.used, 1); r.refund(); assert.equal(budget.used, 0); r.release();
  assert.equal(isHeld(heldError("wind_down", "x")), true); assert.equal(isHeld(new Error("wind_down")), false);
});

test("WIND DOWN parks a climb: before a launch nothing is reserved, a refused worker is neither an attempt nor a launch", async (t) => {
  const early = await climbRig(t, numericSpec(), [{ "src/perf.txt": "95" }], { deps: { launchHold: () => "wind_down" } }); const a = await early.run();
  assert.deepEqual([a.status, a.outcome, early.launches.length, a.state.attempt, a.state.budget.used], ["parked", "wind_down", 0, 0, 0]);
  const late = await climbRig(t, numericSpec(), [async (_c, { write }) => { write("src/perf.txt", "half"); throw heldError("wind_down", "protocol wind_down"); }, { "src/perf.txt": "95" }]); const b = await late.run();
  assert.deepEqual([b.status, b.outcome, b.state.attempt, b.state.stale, b.state.budget.used, late.read("src/perf.txt"), late.registry.activeCount()], ["parked", "wind_down", 0, 0, 0, "60", 0]);
});

test("WIND DOWN parks Ever-Buzz: no cycle, no launch and no missing progress is counted", async () => {
  const early = buzzRig({ launchHold: () => "wind_down" }); const a = await early.run();
  assert.deepEqual([a.status, a.outcome, early.s.cycles, a.state.cycle, a.state.budget.used], ["parked", "wind_down", 0, 0, 0]);
  const late = buzzRig({ runCycle: async () => { throw heldError("wind_down", "x"); } }); const b = await late.run();
  assert.deepEqual([b.status, b.outcome, b.state.cycle, b.state.stale, b.state.budget.used], ["parked", "wind_down", 0, 0, 0]);
});

test("first render: the picture is handed over before the folder is put back", async (t) => {
  const order = []; const rig = await climbRig(t, pictureSpec({ limits: { attempts: 1 } }), [{ "src/look.txt": "1" }]); // worse, so it is reverted
  const restore = rig.workspace.restore; rig.workspace.restore = async (id) => { order.push("restore"); return restore(id); };
  const seen = rig.deps.onEvent; rig.deps.onEvent = (e) => { if (e.type === "rendered") order.push(Buffer.isBuffer(e.picture) && e.picture.equals(scene(1)) ? "rendered" : "wrong picture"); seen(e); };
  await rig.run(); assert.deepEqual(order.slice(0, 3), ["restore", "rendered", "restore"], "the first restore belongs to the baseline");
});
