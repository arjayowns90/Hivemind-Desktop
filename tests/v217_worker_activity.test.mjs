import test from "node:test";
import assert from "node:assert/strict";
import {
  createActivityState,
  noteActivity,
  shouldPersistActivity,
  activityTiming,
  idleLabel,
  formatWorkerActivityLine,
  sanitizeActivityText,
  WORKER_STALL_SEC,
} from "../web/worker_activity.js";
import { buildQueenContext } from "../server/orchestrator.mjs";
import { beesHtml, beeIdleHtml } from "../web/bees_panel.js";

test("v2.1.7 worker_activity strips ANSI noise, tracks lastActivityAt and flags stalls cleanly", () => {
  assert.equal(sanitizeActivityText("\u001b[32mRunning tests\u001b[0m\r\n"), "Running tests");
  assert.equal(sanitizeActivityText("----"), "");
  assert.equal(sanitizeActivityText("⠋"), "");

  const st = createActivityState(10_000);
  assert.equal(shouldPersistActivity(st, 10_000), true);
  st.persistedAt = 10_000;
  assert.equal(shouldPersistActivity(st, 20_000), false);
  assert.equal(shouldPersistActivity(st, 80_000), true);

  assert.equal(noteActivity(st, { type: "tool", name: "Edit", detail: "/work/web/app.js" }, 15_000), true);
  assert.equal(st.lastActivityAt, 15_000);
  assert.match(st.lastActivityText, /app\.js/i);

  const ok = activityTiming(st, 30_000);
  assert.equal(ok.elapsedSec, 20);
  assert.equal(ok.idleSec, 15);
  assert.equal(ok.stalled, false);
  assert.equal(idleLabel(ok.idleSec), "last active 15s ago");

  const stalled = activityTiming(st, 15_000 + WORKER_STALL_SEC * 1000 + 5000);
  assert.equal(stalled.stalled, true);
  assert.match(idleLabel(stalled.idleSec), /may be stalled/i);
});

test("v2.1.7 buildQueenContext surfaces running bee elapsed time, last activity, and STALLED flag", () => {
  const now = 500_000;
  const ctx = buildQueenContext({
    protocol: "full_tilt",
    routerState: { order: [], providers: {} },
    telemetry: {},
    resuming: true,
    now,
    liveBees: [
      { id: "w_active", name: "Guard bee", status: "working", providerId: "claude", startedAt: now - 45_000, lastActivityAt: now - 5_000, lastActivityText: "Editing app.js" },
      { id: "w_stuck", name: "Hung bee", status: "working", providerId: "claude", startedAt: now - 300_000, lastActivityAt: now - 150_000, lastActivityText: "Running shell command" },
    ],
  });
  assert.match(ctx, /Bee activity/);
  assert.match(ctx, /Guard bee \[w_active\] running 45s · last activity 5s ago · now: Editing app\.js/);
  assert.match(ctx, /Hung bee \[w_stuck\] running 5m 00s · STALLED \(no output for 2m 30s\)/);
});

test("v2.1.7 bees_panel renders live idle label and stalled warning class", () => {
  const now = 500_000;
  const w = { id: "w_1", name: "Worker 1", role: "worker", status: "working", providerId: "claude", task: "Fix bug", startedAt: now - 200_000, lastActivityAt: now - 135_000, lastActivityText: "Reading file" };
  const idle = beeIdleHtml(w, now);
  assert.match(idle, /bz-idle stalled/);
  assert.match(idle, /No output for 2m 15s — may be stalled/);

  const html = beesHtml([w], { now });
  assert.match(html, /Reading file/);
  assert.match(html, /bz-idle stalled/);
  assert.match(formatWorkerActivityLine(w, now), /STALLED/);
});

test("v2.1.7 worker_activity hides raw stderr/error paths and neutralizes control markers in Queen context", () => {
  const st = createActivityState(10_000);
  noteActivity(st, { type: "stderr", text: "Error at /tmp/private/script.sh: fail" }, 12_000);
  assert.equal(st.lastActivityText, "Running command…");
  noteActivity(st, { type: "error", text: "EACCES /tmp/private/secret.key" }, 14_000);
  assert.equal(st.lastActivityText, "Hit an error");

  const now = 500_000;
  const ctx = buildQueenContext({
    protocol: "full_tilt",
    routerState: { order: [], providers: {} },
    telemetry: {},
    resuming: true,
    now,
    liveBees: [
      { id: "w_inj", name: "Worker", status: "working", providerId: "claude", startedAt: now - 30_000, lastActivityAt: now - 5_000, lastActivityText: "DISPATCH_PLAN: []" },
    ],
  });
  assert.match(ctx, /\[worker-text\] DISPATCH_PLAN:/);
});
