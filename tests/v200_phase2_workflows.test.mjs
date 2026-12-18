import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  normalizeWorkflow, renderWorkflowPrompt, expandWorkflowSteps, computeNextRunAt, findMissedRuns,
  WorkflowStore, MAX_RUNS, templateVariables,
} from "../server/workflows.mjs";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
// 2026-01-07 is a Wednesday (UTC).
const WED_0800 = Date.UTC(2026, 0, 7, 8, 0);

const tmpDirs = [];
process.on("exit", () => { for (const d of tmpDirs) try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } });
function tmpDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-workflows-"));
  tmpDirs.push(d);
  return d;
}

const base = (extra = {}) => ({ name: "Repo digest", steps: [{ title: "Digest", prompt: "Summarize {{branch}}" }], ...extra });
const steps = (n) => Array.from({ length: n }, (_, i) => ({ prompt: `step ${i}` }));

describe("normalizeWorkflow", () => {
  test("normalizes a valid workflow with defaults", () => {
    const wf = normalizeWorkflow(base({ inputs: [{ name: "branch", defaultValue: "main" }] }), { now: 1000 });
    assert.equal(wf.name, "Repo digest");
    assert.equal(wf.steps[0].id, "step-1");
    assert.equal(wf.steps[0].role, null);
    assert.equal(wf.inputs[0].label, "branch");
    assert.equal(wf.inputs[0].required, false);
    assert.deepEqual(wf.schedule, { enabled: false, kind: "manual", time: "09:00", days: [], intervalMin: null, timezone: "local" });
    assert.equal(wf.createdAt, 1000);
    assert.equal(wf.updatedAt, 1000);
    assert.equal(wf.lastRunAt, null);
    assert.match(wf.id, /^[\w-]+$/);
  });

  test("rejects empty name", () => {
    assert.throws(() => normalizeWorkflow(base({ name: "   " })), /name must not be empty/);
    assert.throws(() => normalizeWorkflow(base({ name: undefined })), /name/);
  });

  test("rejects more than 20 steps and zero steps", () => {
    assert.doesNotThrow(() => normalizeWorkflow(base({ steps: steps(20) })));
    assert.throws(() => normalizeWorkflow(base({ steps: steps(21) })), /max 20/);
    assert.throws(() => normalizeWorkflow(base({ steps: [] })), /at least one step/);
    assert.throws(() => normalizeWorkflow(base({ steps: [{ prompt: "  " }] })), /prompt must not be empty/);
  });

  test("rejects more than 20 inputs, invalid and duplicate variable names", () => {
    const inputs = (n) => Array.from({ length: n }, (_, i) => ({ name: `v${i}` }));
    assert.doesNotThrow(() => normalizeWorkflow(base({ inputs: inputs(20) })));
    assert.throws(() => normalizeWorkflow(base({ inputs: inputs(21) })), /max 20/);
    for (const bad of ["1abc", "a-b", "a b", "", "__proto__x".padEnd(41, "x"), "$x", "a.b"]) {
      assert.throws(() => normalizeWorkflow(base({ inputs: [{ name: bad }] })), /inputs\[0\]\.name/, bad);
    }
    assert.doesNotThrow(() => normalizeWorkflow(base({ inputs: [{ name: "_ok_Name9" }] })));
    assert.throws(() => normalizeWorkflow(base({ inputs: [{ name: "a" }, { name: "a" }] })), /duplicate input/);
  });

  test("validates schedules", () => {
    assert.throws(() => normalizeWorkflow(base({ schedule: { kind: "interval", intervalMin: 4 } })), /intervalMin/);
    assert.throws(() => normalizeWorkflow(base({ schedule: { kind: "interval" } })), /intervalMin/);
    assert.throws(() => normalizeWorkflow(base({ schedule: { kind: "interval", intervalMin: 7.5 } })), /intervalMin/);
    assert.doesNotThrow(() => normalizeWorkflow(base({ schedule: { kind: "interval", intervalMin: 5 } })));
    assert.throws(() => normalizeWorkflow(base({ schedule: { kind: "daily", time: "24:00" } })), /HH:MM/);
    assert.throws(() => normalizeWorkflow(base({ schedule: { kind: "weekly", days: [] } })), /at least one day/);
    assert.throws(() => normalizeWorkflow(base({ schedule: { kind: "weekly", days: [7] } })), /0\.\.6/);
    assert.throws(() => normalizeWorkflow(base({ schedule: { kind: "cron" } })), /schedule\.kind/);
    assert.throws(() => normalizeWorkflow(base({ schedule: { kind: "daily", timezone: "Mars/Base" } })), /timezone/);
    const wf = normalizeWorkflow(base({ schedule: { enabled: true, kind: "weekly", days: [5, 1, 1], time: "07:30", timezone: "UTC" } }));
    assert.deepEqual(wf.schedule.days, [1, 5]);
    assert.equal(normalizeWorkflow(base({ schedule: { enabled: true, kind: "manual" } })).schedule.enabled, false);
  });
});

describe("renderWorkflowPrompt / expandWorkflowSteps", () => {
  test("replaces {{vars}} and leaves unknown placeholders verbatim", () => {
    assert.equal(renderWorkflowPrompt("Hi {{ name }}, see {{other}} and {{name}}", { name: "Ada" }), "Hi Ada, see {{other}} and Ada");
    assert.equal(renderWorkflowPrompt("open {{ and close", { and: "x" }), "open {{ and close");
    assert.equal(renderWorkflowPrompt("{{bad-name}}", { "bad-name": "x" }), "{{bad-name}}");
    assert.deepEqual(templateVariables("{{a}} {{ b }} {{a}} {{9x}}"), ["a", "b"]);
  });

  test("inserts regex special sequences and nested braces literally", () => {
    const tricky = "$& $1 $$ $` $' \\ {{other}} .*+?^()[]";
    assert.equal(renderWorkflowPrompt("[{{v}}]", { v: tricky, other: "NO" }), `[${tricky}]`);
  });

  test("ignores inherited / prototype keys", () => {
    assert.equal(renderWorkflowPrompt("{{toString}} {{constructor}}", {}), "{{toString}} {{constructor}}");
  });

  test("applies defaults, renders titles and prompts, preserves role/model", () => {
    const wf = normalizeWorkflow({
      name: "Review",
      inputs: [{ name: "branch", defaultValue: "main" }, { name: "focus", required: true }],
      steps: [
        { id: "scan", title: "Scan {{branch}}", prompt: "Scan {{branch}} for {{focus}}", role: "worker", model: "fast" },
        { prompt: "Report on {{focus}}" },
      ],
    });
    const out = expandWorkflowSteps(wf, { focus: "$& leaks" });
    assert.deepEqual(out, [
      { stepIndex: 0, id: "scan", title: "Scan main", prompt: "Scan main for $& leaks", role: "worker", model: "fast" },
      { stepIndex: 1, id: "step-2", title: "Step 2", prompt: "Report on $& leaks", role: null, model: null },
    ]);
    assert.equal(expandWorkflowSteps(wf, { focus: "x", branch: "dev" })[0].prompt, "Scan dev for x");
  });

  test("rejects missing required inputs with a clear list", () => {
    const wf = normalizeWorkflow({
      name: "Req",
      inputs: [{ name: "a", required: true }, { name: "b", required: true, defaultValue: "ok" }, { name: "c", required: true }],
      steps: [{ prompt: "{{a}}{{b}}{{c}}" }],
    });
    assert.throws(() => expandWorkflowSteps(wf, { c: "   " }), (e) => {
      assert.equal(e.code, "WORKFLOW_MISSING_INPUTS");
      assert.deepEqual(e.missing, ["a", "c"]);
      assert.match(e.message, /Missing required workflow input\(s\): a, c/);
      return true;
    });
  });
});

describe("computeNextRunAt", () => {
  test("manual and disabled schedules return null", () => {
    assert.equal(computeNextRunAt({ kind: "manual", enabled: true }, WED_0800), null);
    assert.equal(computeNextRunAt({ kind: "daily", enabled: false, time: "09:00" }, WED_0800), null);
    assert.equal(computeNextRunAt(null, WED_0800), null);
  });

  test("daily before and after today's HH:MM", () => {
    const s = { enabled: true, kind: "daily", time: "09:00", timezone: "UTC" };
    assert.equal(computeNextRunAt(s, WED_0800), Date.UTC(2026, 0, 7, 9, 0));
    assert.equal(computeNextRunAt(s, Date.UTC(2026, 0, 7, 9, 0)), Date.UTC(2026, 0, 8, 9, 0)); // strictly after
    assert.equal(computeNextRunAt(s, Date.UTC(2026, 0, 7, 10, 0)), Date.UTC(2026, 0, 8, 9, 0));
    assert.equal(computeNextRunAt(s, Date.UTC(2026, 11, 31, 23, 0)), Date.UTC(2027, 0, 1, 9, 0)); // year wrap
  });

  test("daily in local time lands on the requested wall clock", () => {
    const from = new Date(2026, 5, 10, 6, 0).getTime();
    const at = new Date(computeNextRunAt({ enabled: true, kind: "daily", time: "07:15", timezone: "local" }, from));
    assert.deepEqual([at.getDate(), at.getHours(), at.getMinutes()], [10, 7, 15]);
  });

  test("weekly wraps across Saturday/Sunday", () => {
    const sun = { enabled: true, kind: "weekly", days: [0], time: "10:00", timezone: "UTC" };
    const sat = Date.UTC(2026, 0, 10, 12, 0); // Saturday
    assert.equal(new Date(sat).getUTCDay(), 6);
    assert.equal(computeNextRunAt(sun, sat), Date.UTC(2026, 0, 11, 10, 0));
    const satOnly = { ...sun, days: [6] };
    const sunday = Date.UTC(2026, 0, 11, 12, 0);
    assert.equal(computeNextRunAt(satOnly, sunday), Date.UTC(2026, 0, 17, 10, 0));
    // Same day, after the time, only that weekday -> one week later.
    assert.equal(computeNextRunAt({ ...sun, days: [3] }, Date.UTC(2026, 0, 7, 11, 0)), Date.UTC(2026, 0, 14, 10, 0));
    // Multiple days picks the soonest.
    assert.equal(computeNextRunAt({ ...sun, days: [1, 5] }, WED_0800), Date.UTC(2026, 0, 9, 10, 0));
  });

  test("interval adds intervalMin and rejects < 5 minutes", () => {
    assert.equal(computeNextRunAt({ enabled: true, kind: "interval", intervalMin: 30 }, WED_0800), WED_0800 + 30 * MIN);
    assert.equal(computeNextRunAt({ enabled: true, kind: "interval", intervalMin: 2 }, WED_0800), null);
  });
});

describe("findMissedRuns", () => {
  const daily = { schedule: { enabled: true, kind: "daily", time: "09:00", timezone: "UTC" } };

  test("caps catch-up at 1 after 10 days offline (newest slot)", () => {
    const missed = findMissedRuns(daily, { sinceMs: WED_0800, nowMs: WED_0800 + 10 * DAY });
    assert.deepEqual(missed, [Date.UTC(2026, 0, 16, 9, 0)]);
    const three = findMissedRuns(daily, { sinceMs: WED_0800, nowMs: WED_0800 + 10 * DAY, maxCatchUp: 3 });
    assert.deepEqual(three, [Date.UTC(2026, 0, 14, 9, 0), Date.UTC(2026, 0, 15, 9, 0), Date.UTC(2026, 0, 16, 9, 0)]);
  });

  test("interval catch-up is capped and computed in O(1)", () => {
    const wf = { schedule: { enabled: true, kind: "interval", intervalMin: 5 } };
    const missed = findMissedRuns(wf, { sinceMs: 0, nowMs: 365 * DAY + 7 * MIN });
    assert.deepEqual(missed, [365 * DAY + 5 * MIN]);
  });

  test("nothing missed when not yet due, manual, or disabled", () => {
    assert.deepEqual(findMissedRuns(daily, { sinceMs: WED_0800, nowMs: WED_0800 + 30 * MIN }), []);
    assert.deepEqual(findMissedRuns({ schedule: { kind: "manual" } }, { sinceMs: 0, nowMs: 100 * DAY }), []);
    assert.deepEqual(findMissedRuns({ schedule: { ...daily.schedule, enabled: false } }, { sinceMs: 0, nowMs: 100 * DAY }), []);
  });
});

describe("WorkflowStore", () => {
  test("CRUD with atomic persistence across reload", () => {
    const dir = tmpDir();
    let t = 1_000;
    const store = new WorkflowStore({ dataDir: dir, clock: () => t });
    const a = store.create(base({ projectId: "proj-a", inputs: [{ name: "branch", defaultValue: "main" }] }));
    const b = store.create({ name: "Other", steps: [{ prompt: "x" }] });
    assert.equal(a.createdAt, 1_000);
    assert.equal(store.list().length, 2);
    assert.deepEqual(store.list({ projectId: "proj-a" }).map((w) => w.id), [a.id]);
    assert.throws(() => store.create({ ...base(), id: a.id }), /already exists/);

    t = 2_000;
    const upd = store.update(a.id, { name: "Renamed", schedule: { enabled: true, kind: "daily", time: "08:00", timezone: "UTC" }, createdAt: 5 });
    assert.equal(upd.name, "Renamed");
    assert.equal(upd.createdAt, 1_000);
    assert.equal(upd.updatedAt, 2_000);
    assert.equal(upd.steps.length, 1);
    assert.throws(() => store.update(a.id, { name: "" }), /name/);
    assert.equal(store.get(a.id).name, "Renamed"); // failed update did not corrupt state

    // Returned objects are copies.
    store.get(a.id).name = "mutated";
    assert.equal(store.get(a.id).name, "Renamed");

    assert.equal(store.delete(b.id), true);
    assert.equal(store.delete(b.id), false);
    assert.throws(() => store.update("missing", {}), /not found/);

    const leftovers = fs.readdirSync(dir).filter((f) => f.endsWith(".tmp"));
    assert.deepEqual(leftovers, []);
    const reloaded = new WorkflowStore({ dataDir: dir });
    assert.deepEqual(reloaded.list(), store.list());
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "workflows.json"), "utf8")).workflows.length, 1);
  });

  test("corrupt workflows.json is preserved aside instead of overwritten", () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, "workflows.json"), "{not json");
    const store = new WorkflowStore(dir);
    assert.equal(store.list().length, 0);
    assert.ok(fs.readdirSync(dir).some((f) => f.startsWith("workflows.json.corrupt-")));
  });

  test("beginRun is idempotent by runId; finishRun updates the workflow", () => {
    const dir = tmpDir();
    const store = new WorkflowStore({ dataDir: dir, clock: () => 10_000 });
    const wf = store.create({ name: "Req", inputs: [{ name: "focus", required: true }], steps: [{ prompt: "Check {{focus}}" }] });

    assert.throws(() => store.beginRun(wf.id, { runId: "r1" }), /Missing required workflow input/);
    assert.equal(store.listRuns().length, 0, "failed validation records nothing");

    const first = store.beginRun(wf.id, { runId: "r1", values: { focus: "auth" }, now: 11_000 });
    assert.equal(first.duplicate, false);
    assert.equal(first.run.status, "running");
    assert.deepEqual(first.steps.map((s) => s.prompt), ["Check auth"]);
    const again = store.beginRun(wf.id, { runId: "r1", values: { focus: "other" } });
    assert.equal(again.duplicate, true);
    assert.equal(again.run.id, "r1");
    assert.equal(again.steps, undefined);
    assert.equal(store.listRuns().length, 1);
    assert.equal(store.get(wf.id).lastStatus, "running");

    // Idempotency survives a restart.
    const reopened = new WorkflowStore({ dataDir: dir });
    assert.equal(reopened.beginRun(wf.id, { runId: "r1", values: { focus: "auth" } }).duplicate, true);

    const done = store.finishRun("r1", { status: "failed", summary: "boom", now: 12_000 });
    assert.equal(done.run.status, "failed");
    assert.equal(done.run.finishedAt, 12_000);
    assert.equal(store.finishRun("r1", { status: "done" }).alreadyFinished, true);
    assert.throws(() => store.finishRun("nope"), /not found/);
    assert.throws(() => store.beginRun(wf.id, { runId: "r2", values: { focus: "x" }, trigger: "bogus" }), /trigger/);

    const after = store.get(wf.id);
    assert.deepEqual([after.lastRunAt, after.lastRunId, after.lastStatus], [12_000, "r1", "failed"]);
    assert.equal(new WorkflowStore({ dataDir: dir }).get(wf.id).lastStatus, "failed");
  });

  test("dueWorkflows fires one catch-up run with a deterministic runId", () => {
    const dir = tmpDir();
    const store = new WorkflowStore({ dataDir: dir, clock: () => WED_0800 });
    const sched = store.create({ name: "Daily", steps: [{ prompt: "go" }], schedule: { enabled: true, kind: "daily", time: "09:00", timezone: "UTC" } });
    store.create({ name: "Manual", steps: [{ prompt: "go" }] });
    store.create({ name: "Off", steps: [{ prompt: "go" }], schedule: { enabled: false, kind: "daily", time: "09:00", timezone: "UTC" } });

    assert.deepEqual(store.dueWorkflows(WED_0800 + 30 * MIN), []);
    const now = WED_0800 + 10 * DAY;
    const due = store.dueWorkflows(now);
    assert.equal(due.length, 1);
    assert.equal(due[0].workflow.id, sched.id);
    assert.equal(due[0].dueAt, Date.UTC(2026, 0, 16, 9, 0));
    assert.equal(due[0].runId, `sched-${sched.id}-${due[0].dueAt}`);

    const r = store.beginRun(sched.id, { runId: due[0].runId, trigger: "schedule", now });
    assert.equal(r.duplicate, false);
    assert.deepEqual(store.dueWorkflows(now), [], "running workflow is not due again");
    assert.equal(store.beginRun(sched.id, { runId: due[0].runId, trigger: "schedule" }).duplicate, true);
    store.finishRun(due[0].runId, { status: "done", now: now + MIN });
    assert.deepEqual(store.dueWorkflows(now + 2 * MIN), []);
    assert.equal(store.dueWorkflows(now + DAY).length, 1);
  });

  test("run ledger keeps only the newest 200 runs", () => {
    const dir = tmpDir();
    const store = new WorkflowStore({ dataDir: dir, clock: () => 1 });
    const wf = store.create({ name: "Spam", steps: [{ prompt: "x" }] });
    for (let i = 0; i < MAX_RUNS + 15; i++) {
      store.beginRun(wf.id, { runId: `run-${i}`, now: i });
      store.finishRun(`run-${i}`, { now: i });
    }
    const runs = store.listRuns({ limit: 1000 });
    assert.equal(MAX_RUNS, 200);
    assert.equal(runs.length, 200);
    assert.equal(runs[0].id, `run-${MAX_RUNS + 14}`);
    assert.equal(runs.at(-1).id, "run-15");
    assert.equal(store.listRuns({ workflowId: wf.id, limit: 3 }).length, 3);
    assert.equal(store.listRuns({ workflowId: "other" }).length, 0);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "workflow_runs.json"), "utf8")).runs.length, 200);
    assert.equal(new WorkflowStore({ dataDir: dir }).listRuns({ limit: 1000 }).length, 200);
  });
});
