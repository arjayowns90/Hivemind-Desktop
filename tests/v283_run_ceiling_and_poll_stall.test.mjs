// v2.8.3 (WRK-24): a bee polled a hung Godot script for 32 minutes and every poll reset the silence watchdog. Covers the
// passive-poll streak, the hard run ceiling, awake time, races with result / exit / Stop, and the one corrective retry.
// Offline: fake CLIs, fake local model, temporary git repositories and data folders.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createWorktreeManager } from "../server/git_worktrees.mjs";
import { NO_POPUP_RULES } from "../server/headless_rules.mjs";
import { Orchestrator, classifyWorkerFailure, looksLikeResumeFailure } from "../server/orchestrator.mjs";
import { buildRouterState } from "../server/router.mjs";
import * as runners from "../server/runners.mjs";
import { createAwakeClock, createPollClassifier, formatRunDuration, hungRunFeedback, isPassivePoll, runCeilingMs } from "../server/run_watch.mjs";
import { DEFAULT_SAFETY, StateStore, normalizeSafety } from "../server/state_store.mjs";
import { createStudioServices } from "../server/studio_services.mjs";
import { climbWorkerResult } from "../server/studio.mjs";
import { execHiddenAsync } from "../server/subprocess.mjs";
import { applySavedSafety, settingsSearchIndex } from "../web/settings_modal.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v283-"));
const closers = [];
after(async () => {
  for (const c of closers) { try { await c(); } catch { /* already closed */ } }
  runners.configureSafety({}); runners.resetClaudeGate(); runners.resetLocalGate();
  try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }); } catch { /* a slow antivirus may still hold a file */ }
});
let seq = 0;
const tmp = (tag) => { const d = path.join(root, `${tag}-${++seq}`); fs.mkdirSync(d, { recursive: true }); return d; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 30_000) { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error(`never happened: ${what}`); await sleep(5); } }

const HUNG = "godot --headless --path game --script verify_vfx.gd";
/** Helpers inside a fake CLI: agy steps with a new step_index per call, Claude stream lines. */
const PRELUDE = `process.stdin.resume(); let n = 0;
const say = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const step = (s) => say({ event: "step_update", step_update: { conversation_id: "c", ...s } });
const tool = (name, parameters, output, step_index = ++n) => { for (const state of ["ACTIVE", "DONE"]) step({ step_index, state, step_type: "tool", tool_name: name, tool_info: { name, parameters, ...(output && state === "DONE" ? { output } : {}) } }); };
const text = (t) => step({ step_index: ++n, state: "DONE", step_type: "agent_response", text_delta: t });
const done = () => { say({ event: "result", result: { conversation_id: "c", status: "SUCCESS", response: "OK" } }); process.exit(0); };
`;
function runCli(runner, body, opts = {}) {
  const dir = tmp(runner); fs.writeFileSync(path.join(dir, "fake.mjs"), PRELUDE + body);
  const shim = path.join(dir, process.platform === "win32" ? "cli.cmd" : "cli");
  fs.writeFileSync(shim, process.platform === "win32" ? `@ECHO off\r\nnode "%~dp0\\fake.mjs" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${path.join(dir, "fake.mjs")}" "$@"\n`);
  if (process.platform !== "win32") fs.chmodSync(shim, 0o755);
  return runners.startRun({ provider: { id: runner === "agy" ? "gemini" : runner, label: runner, runner, binPath: shim }, prompt: "x", cwd: dir, readOnly: true, stallTimeoutMs: 20_000, ...opts }).promise;
}
const node = (code, opts = {}) => runners.spawnTracked(process.execPath, ["-e", code], { providerId: "test", ...opts });
const HANG = "setInterval(() => {}, 1000)";
const assertHung = (r, kind) => { assert.deepEqual([r.ok ?? false, r.stalled, r.timedOut, r.stallKind, r.stopped], [false, true, true, kind, false], r.error); };

describe("1-3. passive-poll streak", { concurrency: true, timeout: 60_000 }, () => {
  before(() => { runners.configureSafety({ ...runners.DEFAULT_SAFETY, claudeCooldownSec: 0 }); runners.resetClaudeGate(); });
  const POLL = { pollStallMs: 500 };

  test("agy: polls with a new step_index each, other poll tools and text in between, are killed", async () => {
    const r = await runCli("agy", `tool("run_command", { CommandLine: ${JSON.stringify(HUNG)} }, "running as task-1");
      const looks = [() => tool("manage_task", { Action: "status", TaskId: "t/task-1" }, "Created At: " + new Date().toISOString() + " Status: RUNNING for " + n + "s"), () => tool("schedule", { DurationSeconds: "90" }), () => tool("command_status", { CommandId: "1" }, "Status: RUNNING"), () => tool("wait_5_seconds", {}), () => text("Still waiting...")];
      let i = 0; setInterval(() => looks[i++ % looks.length](), 40);`, POLL);
    assertHung(r, "poll"); assert.match(r.error, /^stalled: stuck polling a hung command for /); assert.equal(r.lastTool, `run_command: ${HUNG}`);
  });
  test("agy: the same step repeated as ACTIVE with nothing new is a poll too", async () => {
    assertHung(await runCli("agy", `setInterval(() => step({ step_index: 2, state: "ACTIVE", step_type: "tool", tool_name: "run_command", tool_info: { name: "run_command", parameters: { CommandLine: "x" } } }), 40);`, POLL), "poll");
  });
  test("agy: new command output, another tool or a finished command resets the streak", async () => {
    const r = await runCli("agy", `let i = 0; setInterval(() => { i++; tool("manage_task", { Action: "status", TaskId: "a" }, "Compiling " + Math.floor(i / 4) + "/300"); if (i > 70) done(); }, 40);`, { pollStallMs: 1800 });
    assert.deepEqual([r.ok, r.timedOut, r.stallKind, r.text], [true, false, null, "OK"], r.error);
    const r2 = await runCli("agy", `let i = 0; setInterval(() => { i++; tool("command_status", { CommandId: "1" }, "RUNNING"); if (i % 5 === 0) tool("view_file", { Path: "a.gd" }); if (i > 70) done(); }, 40);`, { pollStallMs: 1800 });
    assert.equal(r2.ok, true, r2.error);
  });
  test("Claude: writing for a long time (text, tool input and thinking deltas, pings) is never polling", async () => {
    const r = await runCli("claude", `const kinds = ["text_delta", "input_json_delta", "thinking_delta"]; let i = 0;
      setInterval(() => { say({ type: "stream_event", event: i % 4 === 3 ? { type: "ping" } : { type: "content_block_delta", delta: { type: kinds[i % 4], text: "x" } } }); if (++i > 40) { say({ type: "result", subtype: "success", result: "OK", session_id: "s" }); process.exit(0); } }, 40);`, POLL);
    assert.deepEqual([r.ok, r.stallKind, r.text], [true, null, "OK"], r.error);
  });
  test("markPoll / markProgress: three polls are not enough without the time, the time not without polls", async () => {
    const run = node(HANG, { pollStallMs: 250, watchTickMs: 20 });
    for (let i = 0; i < 5; i++) run.markPoll();
    await sleep(500); assert.ok(runners.isRunActive(run.runId), "silent after five quick polls: not this watchdog's case");
    run.markProgress(); run.markPoll(); run.markPoll(); run.markPoll(); await sleep(20); assert.ok(runners.isRunActive(run.runId), "progress started a new streak");
    await sleep(400); run.markPoll(); assertHung(await run.done, "poll");
  });
  test("a result in the same chunk as the last poll wins", async () => {
    const run = node(`setTimeout(() => process.stdout.write("poll\\npoll\\npoll\\n"), 50); setTimeout(() => process.stdout.write("poll\\nresult\\n"), 700); ${HANG}`, { pollStallMs: 300, resultGraceMs: 100, onLine: (l) => (l === "poll" ? run.markPoll() : run.markResult()) });
    const r = await run.done; assert.deepEqual([r.code, r.timedOut, r.stallKind], [0, false, null]);
  });
  test("a look that starts past the limit may still bring news in a later chunk (agy and Claude)", async () => {
    const agy = await runCli("agy", `const look = (out) => tool("manage_task", { Action: "status", TaskId: "a" }, out); look("RUNNING"); look("RUNNING"); look("RUNNING");
      const last = (state, output) => step({ step_index: 99, state, step_type: "tool", tool_name: "manage_task", tool_info: { name: "manage_task", parameters: { Action: "status", TaskId: "a" }, output } });
      setTimeout(() => last("ACTIVE"), 1800); setTimeout(() => { last("DONE", "Build finished: 42 files"); done(); }, 2200);`, { pollStallMs: 1200 });
    assert.deepEqual([agy.ok, agy.timedOut, agy.stallKind], [true, false, null], agy.error);
    const claude = await runCli("claude", `const use = (id) => say({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "BashOutput", input: { bash_id: "1" } }] } }); const back = (id, content) => say({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content }] } });
      for (const id of ["a", "b", "c"]) { use(id); back(id, "running"); }
      setTimeout(() => use("d"), 1800); setTimeout(() => { back("d", "42 passed"); say({ type: "result", subtype: "success", result: "OK", session_id: "s" }); process.exit(0); }, 2200);`, { pollStallMs: 1200 });
    assert.deepEqual([claude.ok, claude.timedOut, claude.stallKind], [true, false, null], claude.error);
  });
});

describe("what counts as a poll", () => {
  const agy = (step_index, name, parameters, state = "ACTIVE", output = undefined) => ({ event: "step_update", step_update: { step_index, state, step_type: "tool", tool_name: name, tool_info: { name, parameters, output } } });
  const SLEEPS = ['bash -lc "sleep 30"', 'powershell.exe -NoProfile -Command "Start-Sleep -Seconds 30"', '"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoProfile -Command "Start-Sleep 30"', 'cmd.exe /c "timeout /t 30"', "cmd /d /s /c timeout /t 30 /nobreak", "powershell -NoProfile -ExecutionPolicy Bypass -Command 'Start-Sleep 5'", '"sleep 30"'];
  const WORK = ['bash -lc "sleep 5 && npm test"', 'bash -lc "sleep 5" && npm test', 'cmd.exe /c "npm test"', '"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoProfile -Command "npm test"', '"C:\\Program Files\\nodejs\\node.exe" "sleep 30"'];
  test("tool names", () => {
    for (const [n, p] of [["command_status"], ["check_command_status"], ["CommandStatus"], ["wait"], ["wait_5_seconds"], ["sleep"], ["schedule"], ["BashOutput", { bash_id: "1" }], ["TaskOutput"], ["manage_task", { Action: '"status"' }], ["Bash", { command: "sleep 60" }], ["run_command", { CommandLine: "Start-Sleep -Seconds 30" }], ["command_execution", { command: "bash -lc 'sleep 30'" }], ...SLEEPS.map((command) => ["command_execution", { command }])]) assert.equal(isPassivePoll(n, p), true, `${n} ${p?.command || ""}`);
    for (const [n, p] of [["run_command", { CommandLine: "npm test" }], ["manage_task", { Action: "kill" }], ["manage_task", { Action: "send_input" }], ["Bash", { command: "sleep 5 && npm test" }], ...WORK.map((command) => ["command_execution", { command }]), ["Edit"], ["Task"], ["wait_for_agent"], ["TodoWrite"], ["view_file"]]) assert.equal(isPassivePoll(n, p), false, `${n} ${p?.command || ""}`);
  });
  test("agy: classified before repeated steps are dropped; a clock in the output is not news", () => {
    const c = createPollClassifier(); const at = (s) => `Created At: 2026-12-20T08:10:${s}Z Status: RUNNING (${s}s elapsed)`;
    assert.equal(c.classify(agy(1, "run_command", { CommandLine: "npm test" })), "progress"); assert.equal(c.classify(agy(1, "run_command", {})), "poll");
    assert.equal(c.classify(agy(1, "run_command", {}, "ACTIVE", "1 passed")), "progress"); assert.equal(c.classify(agy(1, "run_command", {}, "DONE")), "progress"); assert.equal(c.classify(agy(1, "run_command", {}, "DONE")), null);
    for (const [i, s] of [[2, "10"], [3, "55"]]) { const look = (...a) => c.classify(agy(i, "manage_task", { Action: "status", TaskId: "a" }, ...a)); assert.equal(look(), null, "just asked: no answer yet"); assert.equal(look("DONE", at(s)), "poll"); assert.equal(look("DONE", at(s)), null, "the same answer twice"); }
    assert.equal(c.classify(agy(9, "wait", {})), null); assert.equal(c.classify(agy(9, "wait", {})), "poll", "still waiting"); assert.equal(c.classify(agy(9, "wait", {}, "ERROR")), "poll", "a look that failed is a look");
    c.classify(agy(10, "run_command", { CommandLine: "sleep 30" })); assert.equal(c.classify(agy(10, "run_command", {}, "DONE")), "poll", "the end of a sleep, reported without its parameters");
    assert.equal(c.classify(agy(4, "manage_task", { Action: "status", TaskId: "a" }, "DONE", "Status: DONE")), "progress", "the command finished");
    assert.equal(c.classify({ event: "step_update", step_update: { step_index: 5, state: "ACTIVE", step_type: "agent_response", text_delta: "hm" } }), null);
    assert.equal(c.lastTool(), "run_command: npm test");
  });
  test("Claude and Codex", () => {
    const c = createPollClassifier(); const use = (id, name, input) => ({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } }); const back = (id, content) => ({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content }] } });
    assert.equal(c.classify(use("a", "Bash", { command: "npm test" })), "progress"); assert.equal(c.classify(back("a", "ok")), "progress");
    for (const id of ["b", "c"]) { assert.equal(c.classify(use(id, "BashOutput", { bash_id: "1" })), null); assert.equal(c.classify(back(id, "<status>running</status>")), "poll"); }
    c.classify(use("d", "BashOutput", { bash_id: "1" })); assert.equal(c.classify(back("d", "<status>running</status> 3 passed")), "progress");
    assert.equal(c.classify({ type: "assistant", message: { content: [{ type: "text", text: "waiting" }] } }), null);
    assert.equal(c.classify({ type: "item.completed", item: { type: "agent_message", text: "x" } }), null);
    assert.equal(c.classify({ type: "item.started", item: { id: "1", type: "command_execution", command: "npm test" } }), "progress"); assert.equal(c.classify({ type: "item.completed", item: { type: "file_change", changes: [{ path: "a.js" }] } }), "progress");
    assert.equal(c.classify({ type: "item.completed", item: { type: "command_execution", command: "sleep 30" } }), "poll");
  });
  test("Codex MCP calls: nested arguments, and what they return", () => {
    const c = createPollClassifier(); let n = 0;
    const call = (type, o = {}, args = { Action: "status", TaskId: "7" }, tool = "manage_task") => c.classify({ type: `item.${type}`, item: { id: `item_${n}`, type: "mcp_tool_call", server: "tasks", tool, arguments: args, ...o } });
    const look = (text) => { n++; assert.equal(call("started"), null); return call("completed", { result: { content: [{ type: "text", text }], structured_content: null } }); };
    assert.deepEqual(["RUNNING for 10s", "RUNNING for 40s", "RUNNING for 50s, 12 files", "RUNNING for 60s, 12 files", "RUNNING for 90s"].map(look), ["poll", "poll", "progress", "poll", "poll"], "only output never seen before is news");
    n++; assert.deepEqual([1, 2, 2].map((progress) => call("updated", { progress })), [null, "progress", null]); assert.equal(call("completed", { error: { message: "gone" }, result: null }), "progress"); n++; assert.equal(call("completed", { error: { message: "gone" } }), "poll");
    assert.equal(call("started", {}, { Action: "kill", TaskId: "7" }), "progress"); assert.equal(call("started", {}, { target: "all" }, "build"), "progress"); assert.equal(call("completed", {}, null, "wait"), "poll");
  });
  test("lastTool names the command or the file, never contents or secrets", () => {
    const last = (name, params) => { const c = createPollClassifier(); c.classify(agy(1, name, params)); return c.lastTool(); };
    assert.equal(last("write_to_file", { CodeContent: "password = hunter2", TargetFile: "a.gd" }), "write_to_file: a.gd"); assert.equal(last("send_message", { text: "private words" }), "send_message");
    for (const cmd of ["deploy --api-key hunter2 --fast", "API_KEY=hunter2 npm test", '$env:DB_PASSWORD = "hunter2"; npm test', 'curl -H "Authorization: Basic hunter2" x', "git clone https://me:hunter2@example.invalid/x", "cat > .env <<EOF\nTOKEN hunter2\nEOF"]) { const t = last("run_command", { CommandLine: cmd }); assert.doesNotMatch(t, /hunter2/); assert.ok(t.startsWith("run_command: "), t); }
    assert.equal(last("run_command", { CommandLine: "llm --max-tokens 4096 verify_token.gd" }), "run_command: llm --max-tokens 4096 verify_token.gd");
  });
});

describe("4-8. run ceiling, races and sleep", { concurrency: true, timeout: 60_000 }, () => {
  test("a busy, chatty run ends at the ceiling, also without a silence limit; its children are gone first", async () => {
    const pidFile = path.join(tmp("tree"), "pid"); let t = 0;
    const run = node(`const c = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(HANG)}], { stdio: "ignore" }); require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); setInterval(() => console.log("tick"), 20);`, { stallTimeoutMs: 0, maxRunMs: 1200, watchTickMs: 20, now: () => t, onLine: () => { t += 100; run.markProgress(); } });
    const r = await run.done; assertHung(r, "deadline"); assert.equal(r.error, "timed out after 1.2s (a command or loop hung)");
    const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    assert.equal(alive(run.pid), false); assert.equal(alive(Number(fs.readFileSync(pidFile, "utf8"))), false); assert.equal(runners.isRunActive(run.runId), false);
  });
  test("startRun passes it on, with the last tool", async () => {
    const r = await runCli("agy", `setInterval(() => tool("run_command", { CommandLine: ${JSON.stringify(HUNG)} }, "frame " + n), 30);`, { stallTimeoutMs: 0, maxRunMs: 5000 });
    assertHung(r, "deadline"); assert.equal(r.lastTool, `run_command: ${HUNG}`);
  });
  test("no ceiling: silence works as before; everything off: nothing is killed", async () => {
    const s = await node(HANG, { stallTimeoutMs: 300 }).done; assert.deepEqual([s.error, s.stalled, s.timedOut, s.stallKind], ["stalled: no output for 0.3s", true, false, "silence"]);
    const off = node("setTimeout(() => {}, 700)", { stallTimeoutMs: 0, maxRunMs: 0 }); for (let i = 0; i < 5; i++) off.markPoll();
    const r = await off.done; assert.deepEqual([r.code, r.stalled, r.timedOut, r.stallKind], [0, undefined, false, null]);
  });
  test("an activity probe that is still running cannot end the run a second time", async () => {
    let probes = 0; let extended = 0; let answer; const probe = new Promise((r) => { answer = r; });
    const r = await node(HANG, { stallTimeoutMs: 200, maxRunMs: 500, checkActivity: () => { probes++; return probe; }, onStallExtend: () => { extended++; } }).done;
    assertHung(r, "deadline"); answer(true); await sleep(50); assert.deepEqual([probes, extended], [1, 0]);
  });
  test("a final result just before the ceiling counts, also when the CLI never exits", async () => {
    let t = 0; const run = node(`console.log("result"); ${HANG}`, { maxRunMs: 4000, watchTickMs: 20, now: () => t, resultGraceMs: 500, onLine: () => { t = 4500; run.markResult(); } });
    const r = await run.done; assert.deepEqual([r.code, r.stalled, r.timedOut, r.stallKind], [0, undefined, false, null]);
  });
  test("an exit just before the ceiling counts while its output is still draining", async () => {
    let t = 0; const run = node(`require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 3000)"], { detached: true, stdio: ["ignore", "inherit", "inherit"] }).unref(); console.log("done"); process.exit(0);`, { maxRunMs: 4000, watchTickMs: 20, now: () => t, exitDrainMs: 500 });
    run.child.once("exit", () => { t = 4500; }); const r = await run.done;
    assert.deepEqual([r.code, r.stalled, r.timedOut], [0, undefined, false]);
  });
  test("the user's Stop wins, before the ceiling and while it already kills", async () => {
    const a = node(HANG, { maxRunMs: 5000 }); await sleep(100); await runners.stopRun(a.runId, { confirm: true });
    const b = node(HANG, { maxRunMs: 300 }); const rec = runners.activeRuns.get(b.runId);
    while (!rec.stalled) await new Promise((r) => setImmediate(r));
    void runners.stopRun(b.runId, { confirm: true });
    for (const r of [await a.done, await b.done]) assert.deepEqual([r.stopped, r.stalled, r.timedOut, r.stallKind, r.error], [true, undefined, false, null, undefined]);
  });
  test("hours of laptop sleep are not run time", async () => {
    let t = 0; const run = node(HANG, { maxRunMs: 20_000, pollStallMs: 20_000, watchTickMs: 20, now: () => t }); let over = false; void run.done.then(() => { over = true; });
    for (let i = 0; i < 5; i++) { run.markPoll(); t += 3980; } run.markPoll(); // 19.9 of 20 seconds used
    for (let i = 0; i < 2; i++) { t += 8 * 3600_000; run.markPoll(); await sleep(150); assert.equal(over, false, "just below the limit, then the lid was closed for 8 hours"); }
    t += 200; assertHung(await run.done, "deadline");
    const c = createAwakeClock({ now: () => t, sleepGapMs: 20 }); t = 0; c.read(); const from = c.read();
    for (const [at, want] of [[10, 10], [30, 30], [9_000_000, 30], [9_000_010, 40], [5, 40], [15, 50]]) { t = at; assert.equal(c.read() - from, want); }
  });
});

describe("the kill itself", { timeout: 60_000 }, () => {
  const mock = (o = {}) => Object.assign(new EventEmitter(), { pid: 4242, kills: 0, kill() { this.kills++; this.onKill?.(); return true; }, ...o });
  test("a failed kill is not an exit: tried twice, then reported as unconfirmed, never forever", async () => {
    let trees = 0; const child = mock({ onKill() { this.emit("error", new Error("kill EPERM")); } }); child.on("error", () => {});
    assert.equal(await runners.treeKiller(child, { killTree: async () => { trees++; throw new Error("access denied"); }, waitMs: 30 })(), false); assert.deepEqual([trees, child.kills], [2, 2]);
  });
  test("a kill that never answers is bounded too", async () => {
    assert.equal(await runners.treeKiller(mock(), { killTree: () => new Promise(() => {}), waitMs: 30, killMs: 30 })(), false);
  });
  test("a real exit ends the wait at once and leaves no timer; a program that never started needs none", async () => {
    const timers = () => process.getActiveResourcesInfo().filter((x) => x === "Timeout").length; const before = timers(); const t0 = Date.now();
    const child = mock({ onKill() { this.emit("exit", null, "SIGKILL"); } }); assert.equal(await runners.treeKiller(child, { killTree: async () => {}, waitMs: 60_000, killMs: 60_000 })(), true); assert.equal(child.kills, 1);
    const none = mock({ pid: undefined }); const kill = runners.treeKiller(none, { killTree: async () => {}, waitMs: 60_000 }); none.on("error", () => {}); none.emit("error", new Error("spawn ENOENT")); assert.equal(await kill(), true);
    assert.ok(Date.now() - t0 < 30_000); assert.ok(timers() <= before, "the losing timer is cleared");
  });
  test("an error event of a living process does not end its run; a missing program still does", async () => {
    const run = node(HANG); let over = false; void run.done.then(() => { over = true; }); run.child.emit("error", new Error("kill EPERM")); await sleep(50);
    assert.deepEqual([over, runners.isRunActive(run.runId)], [false, true]); await runners.stopRun(run.runId, { confirm: true }); assert.equal((await run.done).stopped, true);
    const h = node(HANG, { maxRunMs: 200 }); assert.equal((await h.done).killConfirmed, true);
  });
});

describe("9. local models", { timeout: 60_000 }, () => {
  const provider = { id: "ollama", label: "Ollama", runner: "local", localKind: "ollama", baseUrl: "http://127.0.0.1:1", model: "m" };
  const line = (t) => new TextEncoder().encode(`${JSON.stringify({ message: { content: t } })}\n`);
  const reply = (gen) => async () => ({ ok: true, status: 200, body: gen() });
  test("ceiling without a silence limit: endless stream, silent stream and a server that never answers", async () => {
    runners.resetLocalGate(); let signal = null;
    const endless = reply(async function* () { for (;;) { yield line("x"); await sleep(10); } }); const silent = reply(async function* () { yield line("x"); await new Promise(() => {}); });
    for (const fetchImpl of [endless, silent, (_u, init) => { signal = init.signal; return new Promise(() => {}); }]) {
      const r = await runners.startRun({ provider, prompt: "x", stallTimeoutMs: 0, maxRunMs: 250, fetchImpl }).promise;
      assertHung(r, "deadline"); assert.match(r.error, /^timed out after 0\.3s/); assert.equal(runners.localStatus().active, 0, "the slot is free again");
    }
    assert.equal(signal.aborted, true, "only the request is aborted");
  });
  test("waiting for the slot is not run time; a Stop is a Stop; silence keeps its kind", async () => {
    const slow = runners.startRun({ provider, prompt: "x", fetchImpl: reply(async function* () { await sleep(1500); yield line("a"); }) });
    const next = runners.startRun({ provider, prompt: "x", maxRunMs: 1200, fetchImpl: reply(async function* () { yield line("b"); }) });
    assert.equal((await slow.promise).text, "a"); const r = await next.promise; assert.deepEqual([r.ok, r.text, r.timedOut], [true, "b", false], r.error);
    const hung = { provider, prompt: "x", fetchImpl: () => new Promise(() => {}) };
    const s = runners.startRun({ ...hung, maxRunMs: 5000 }); await sleep(30); await runners.stopRun(s.runId); const st = await s.promise; assert.deepEqual([st.stopped, st.timedOut, st.stalled], [true, false, undefined]);
    const q = await runners.startRun({ ...hung, stallTimeoutMs: 80, firstTokenGraceMs: 80 }).promise; assert.deepEqual([q.stalled, q.timedOut, q.stallKind], [true, false, "silence"]);
    const stuck = reply(async function* () { yield line("x"); await new Promise(() => {}); });
    for (const fetchImpl of [hung.fetchImpl, stuck]) { const o = runners.startRun({ provider, prompt: "x", fetchImpl }); await sleep(30); await runners.stopRun(o.runId); assert.equal((await o.promise).stopped, true, "every limit off: Stop still works"); assert.equal(runners.localStatus().active, 0); }
  });
});

// ------------------------------------------------------------------------------------------------ routing
const DEADLINE = (o = {}) => ({ ok: false, code: null, stopped: false, stalled: true, timedOut: true, stallKind: "deadline", text: "", steps: [], error: "timed out after 30m (a command or loop hung)", lastTool: `run_command: ${HUNG}`, ...o });
const FAILED = (error) => ({ ok: false, code: 1, stopped: false, timedOut: false, stallKind: null, text: "", steps: [], error });
const SILENCE = { ok: false, code: null, stopped: false, stalled: true, timedOut: false, stallKind: "silence", text: "", steps: [], error: "stalled: no output for 360s" };
const seat = (id, o = {}) => ({ id, label: id, cli: id, runner: id, model: `${id}-m`, effort: "medium", tier: "flagship", quotaGroup: id, capabilities: ["queen", "plan", "code", "fix", "test", "review", "read_heavy", "summarize"], defaultPrio: "normal", available: true, ...o });
const routerState = () => buildRouterState({ providers: { claude: seat("claude"), codex: seat("codex") }, telemetry: {}, priorities: {}, enabled: {}, order: ["claude", "codex"], protocol: "full_tilt", safety: {}, claudeActive: 0 });

describe("10a. regular bees", () => {
  async function bees(answers, item = {}) {
    const dir = tmp("orch"); const store = new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "board.json") }); store.setProtocol("full_tilt"); const calls = [];
    const orch = new Orchestrator({ store, launchStaggerMs: 0, emit: () => {}, getRouterState: async () => routerState(), runners: { startRun: (o) => { calls.push(o); return { runId: `r${calls.length}`, pid: 1, promise: Promise.resolve(answers[calls.length - 1] || { ok: true, code: 0, text: "done", steps: [] }) }; }, stopRun: async () => ({ ok: true }) } });
    const [res] = await orch.runWorkers({ threadId: store.addThread({ title: "t" }).id, items: [{ name: "VFX", task: "Verify the effects", taskType: "code", ...item }] });
    return { res, calls, orch, on: calls.map((c) => c.provider.id) };
  }
  test("a hung run is retried once on the same model, with feedback about the hang", async () => {
    for (const first of [DEADLINE(), DEADLINE({ stallKind: "poll", error: "stalled: stuck polling a hung command for 12m" })]) {
      const { res, calls, on } = await bees([first]);
      assert.deepEqual(on, ["claude", "claude"]); assert.equal(res.ok, true); assert.equal(res.retriedSameProvider, true);
      const p = calls[1].prompt; assert.ok(p.includes(HUNG)); assert.match(p, /command or loop hung/); assert.match(p, /infinite loop/); assert.match(p, /inspect the changes/); assert.doesNotMatch(p, /after silence|progress line every/);
    }
  });
  test("hung, whatever its one retry then says: no other model, no quota rest", async () => {
    for (const second of [DEADLINE({ stderr: "429 rate limit" }), SILENCE, FAILED("429 rate limit exceeded"), FAILED("spawn EPERM")]) { const { res, on, orch } = await bees([DEADLINE(), second]); assert.deepEqual(on, ["claude", "claude"]); assert.equal(res.ok, false); assert.deepEqual(orch.quotaExcluded(), []); }
    const { res, orch } = await bees([DEADLINE(), DEADLINE()]); assert.match(orch.resultText({ ...res, text: "half" }), /half[^]*timed out after 30m/);
    assert.match(orch.reviewPrompt({ context: "", userText: "x", results: [res] }), /failed · timed out/);
  });
  test("silence still gets its own note and may move on after two stalls", async () => {
    const { on, calls } = await bees([SILENCE, SILENCE]); assert.deepEqual(on, ["claude", "claude", "codex"]); assert.match(calls[1].prompt, /previous attempt timed out after silence/i);
  });
  test("classification: a hang is judged before quota, spawn and resume errors", () => {
    for (const o of [{}, { stderr: "RESOURCE_EXHAUSTED 429" }, { rateLimits: [{ status: "rejected" }] }, { error: "ETIMEDOUT" }]) assert.equal(classifyWorkerFailure(DEADLINE(o)), "timeout");
    assert.equal(classifyWorkerFailure(SILENCE), "stall"); assert.equal(classifyWorkerFailure(DEADLINE({ stopped: true })), null); assert.equal(looksLikeResumeFailure(DEADLINE({ stalled: undefined })), false);
    for (const [error, kind] of [["429 rate limit exceeded", "quota"], ["spawn EPERM", "spawn_error"]]) assert.equal(classifyWorkerFailure(FAILED(error)), kind);
  });
  test("a hung run never asks the user to sign in again", async () => {
    const { orch } = await bees([]); const seen = []; orch.onAuthError = (e) => seen.push(e.cli); const res = { stderr: "Error: not logged in. Run `claude` to sign in." };
    assert.equal(orch.noteAuthFailure(seat("claude"), DEADLINE(res)), false); assert.deepEqual(seen, []); assert.equal(orch.noteAuthFailure(seat("claude"), { ...FAILED("exit 1"), ...res }), true); assert.deepEqual(seen, ["claude"]);
  });
  test("every role gets its ceiling; Direct chat has none", async () => {
    const S = { ...DEFAULT_SAFETY };
    for (const r of ["queen", "lead", "council"]) assert.equal(runCeilingMs(r, S, { heavy: true }), 900_000, r);
    for (const r of ["worker", "climb", "buzz"]) { assert.equal(runCeilingMs(r, S), 1_800_000, r); assert.equal(runCeilingMs(r, S, { heavy: true }), 3_600_000, r); }
    assert.equal(runCeilingMs("worker", { workerMaxSec: 14_400 }, { heavy: true }), 14_400_000); assert.equal(runCeilingMs("worker", { workerMaxSec: 0 }, { heavy: true }), 0); assert.equal(runCeilingMs("direct", S), 0);
    const { orch, calls } = await bees([]); assert.equal(calls[0].maxRunMs, 1_800_000);
    for (const role of ["queen", "direct"]) { await orch.runProvider({ provider: seat("claude"), prompt: "x", cwd: root, role, workerId: role, threadId: null }); assert.equal(calls.at(-1).maxRunMs, role === "direct" ? 0 : 900_000); assert.equal(calls.at(-1).pollStallMs, role === "direct" ? 0 : undefined, "a Direct chat has no polling limit either"); }
  });
});

describe("10b. Hive Studio", { concurrency: true, timeout: 120_000 }, () => {
  const json = (marker, v) => `${marker}:\n\`\`\`json\n${JSON.stringify(v)}\n\`\`\``;
  const git = async (cwd, ...args) => { const r = await execHiddenAsync("git", args, { cwd }); assert.ok(r.ok, r.stderr || r.error); return r.stdout.trim(); };
  /** One department, one task. worker(n, o) and lead(kind) answer; anything undefined is a normal answer. */
  async function studio({ worker = () => {}, lead = () => {} }) {
    const dir = tmp("repo"); const dataDir = tmp("data"); fs.mkdirSync(path.join(dir, "game")); fs.writeFileSync(path.join(dir, "game", "main.gd"), "extends Node\n"); await git(dir, "init", "-q", "-b", "main");
    for (const [k, v] of [["core.autocrlf", "false"], ["commit.gpgsign", "false"], ["user.name", "Test Bee"], ["user.email", "bee@example.invalid"], ["core.hooksPath", path.join(dir, ".no-hooks")]]) await git(dir, "config", k, v);
    await git(dir, "add", "-A"); await git(dir, "commit", "-q", "-m", "initial");
    const calls = []; let orch = null; let n = 0;
    const answer = async (o) => {
      const kind = /## Studio job finished/.test(o.prompt) ? "queen_review" : /## Now: plan the work/.test(o.prompt) ? "plan" : /## Now: review/.test(o.prompt) ? "lead_review" : /You are a worker of the/.test(o.prompt) ? "worker" : "queen";
      calls.push({ kind, on: o.provider.id, prompt: o.prompt, cwd: o.cwd });
      const own = kind === "worker" ? await worker(calls.filter((c) => c.kind === kind).length, o) : await lead(kind); if (own) return own;
      if (kind === "queen") return `REPLY_TO_USER:\nOn it.\n\n${json("DEPT_DISPATCH", { departments: [{ dept: "Game", brief: "Verify" }] })}`;
      if (kind === "plan") return json("DEPT_DISPATCH", { tasks: [{ name: "VFX", task: "Verify the effects", taskType: "code", needs: [] }] });
      if (kind === "worker") { fs.writeFileSync(path.join(o.cwd, "game", "ok.gd"), "ok\n"); return "done"; }
      return kind === "lead_review" ? json("DEPT_REPORT", { status: "done", summary: "finished" }) : "REPLY_TO_USER:\nDone.";
    };
    const fake = { startRun: (o) => ({ runId: `run_${++n}`, pid: 0, promise: sleep(5).then(() => answer(o)).then((t) => (typeof t === "string" ? { ok: true, code: 0, text: t, steps: [] } : t)) }), stopRun: async () => ({ ok: true, confirmed: true }), killAll: async () => [], listRuns: () => [] };
    const store = new StateStore({ dataDir, swarmStatePath: path.join(dataDir, "swarm.json"), storage: "sqlite" }); store.setProtocol("full_tilt");
    const project = store.addProject({ name: "Demo", path: dir }); store.updateProject(project.id, { studio: { enabled: true, workspace: "isolated_worktrees" } }); const thread = store.addThread({ title: "Chat", projectId: project.id });
    const worktrees = createWorktreeManager({ dataDir }); const getRouterState = async () => routerState();
    const hive = createStudioServices({ store, dataDir, orchestrator: () => orch, runners: fake, worktrees, emit: () => {}, getRouterState, getTelemetry: async () => ({ providers: {} }) });
    orch = new Orchestrator({ store, getRouterState, runners: fake, emit: () => {}, worktrees, studio: hive.studio, jobRegistry: { ...hive.registry, stopAll: hive.stopAll, activeCount: hive.activeCount }, launchStaggerMs: 0 });
    closers.push(async () => { hive.close(); await hive.stopAll("shutdown"); store.close?.(); });
    hive.studio.createDept({ projectId: project.id, name: "Game", owns: ["game"], icon: "🎮" });
    await orch.handleMessage(thread.id, "verify the effects"); const job = await until(() => hive.studio.jobs(project.id)[0], "a Studio job"); await hive.studio.whenDone(job.id);
    return { said: store.getMessages(hive.studio.departments(project.id)[0].threadId), dir, calls, of: (kind) => calls.filter((c) => c.kind === kind), job: hive.studio.job(job.id), all: store.studioStore.listTasks(job.id), tasks: store.studioStore.listTasks(job.id).filter((t) => t.tier === 3) };
  }
  test("a hung worker is retried once on its seat and told where its earlier work is", async () => {
    const h = await studio({ worker: (n, o) => { if (n > 1) return; fs.writeFileSync(path.join(o.cwd, "game", "half.gd"), "25 minutes of work\n"); return DEADLINE(); } });
    const [a, b, ...more] = h.of("worker"); assert.equal(more.length, 0); assert.equal(a.on, b.on); assert.equal(h.job.status, "ready", h.job.reason || "");
    assert.ok(b.prompt.includes(HUNG)); assert.match(b.prompt, /infinite loop/);
    const sha = /earlier version is kept as commit ([0-9a-f]{40})/.exec(b.prompt)?.[1]; assert.ok(sha, "commit hint"); assert.equal(await git(h.dir, "show", `${sha}:game/half.gd`), "25 minutes of work");
  });
  test("hung twice fails after two attempts, not three", async () => {
    const h = await studio({ worker: () => DEADLINE({ stallKind: "poll" }) });
    assert.deepEqual(h.of("worker").map((c) => c.on), [h.of("worker")[0].on, h.of("worker")[0].on]); assert.equal(h.tasks[0].status, "failed"); assert.doesNotMatch(h.of("worker")[1].prompt, /kept as commit/, "nothing was changed, so there is nothing to look at");
  });
  test("a Lead that stalled or timed out has no plan and no report, whatever she had already written", async () => {
    const plan = json("DEPT_DISPATCH", { tasks: [{ name: "X", task: "half a plan", taskType: "code", needs: [] }] });
    for (const bad of [DEADLINE({ text: plan }), { ...SILENCE, text: plan }]) { const h = await studio({ lead: (kind) => (kind === "plan" ? bad : undefined) }); assert.equal(h.of("worker").length, 0); assert.equal(h.of("plan").length, 1); const lead = h.said.filter((m) => m.meta?.lead); assert.deepEqual([lead.length, lead.some((m) => m.text.includes("half a plan")), lead[0].text.includes(bad.error)], [1, false, true], "the history keeps the reason, not the half answer"); }
    const h = await studio({ lead: (kind) => (kind === "lead_review" ? DEADLINE({ text: json("DEPT_REPORT", { status: "done", summary: "all fine" }) }) : undefined) });
    assert.ok(!h.of("queen_review").some((c) => c.prompt.includes("all fine"))); const lead2 = h.all.find((t) => t.tier !== 3); assert.deepEqual([lead2.status, /timed out after 30m/.test(lead2.summary)], ["failed", true]); assert.match(h.of("queen_review")[0].prompt, /timed out after 30m/);
  });
});

describe("11-12. settings and prompt text", () => {
  test("a Honey Climb bee gets the whole advice after a hang", () => {
    const r = DEADLINE({ lastTool: `run_command: ${"x".repeat(280)}` }); const full = hungRunFeedback(r); assert.ok(full.length > 500);
    assert.deepEqual(climbWorkerResult(r).error, full); assert.equal(climbWorkerResult(FAILED("y".repeat(900))).error.length, 500); assert.deepEqual(climbWorkerResult({ ok: true, text: "fine" }), { ok: true, summary: "fine" });
  });
  test("Options shows what was really saved, and never undoes what was typed meanwhile", () => {
    const sent = { workerMaxSec: 10, queenMaxSec: 99_999, workerStallSec: 360 }; const draft = { ...sent, workerStallSec: 400 }; const inputs = Object.keys(sent).map((k) => ({ dataset: { safety: k }, value: String(draft[k]) }));
    applySavedSafety(draft, sent, normalizeSafety(sent), inputs);
    assert.deepEqual(draft, { workerMaxSec: 300, queenMaxSec: 7200, workerStallSec: 400 }); assert.deepEqual(inputs.map((i) => i.value), ["300", "7200", "400"]);
    applySavedSafety(draft, sent, undefined, inputs); assert.equal(draft.workerMaxSec, 300);
    const page = settingsSearchIndex().find((x) => x.id === "safety::workers" || x.leaf === "safety::workers"); assert.match(JSON.stringify(page), /time limit ceiling/);
  });
  test("the changelog heading has the form of every other release", () => { assert.match(fs.readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8"), /^## v2\.8\.3$/m); });
  test("both DEFAULT_SAFETY copies agree; ceilings are clamped, 0 is off, junk is refused", () => {
    assert.deepEqual({ ...runners.DEFAULT_SAFETY }, { ...DEFAULT_SAFETY }); assert.deepEqual([DEFAULT_SAFETY.workerMaxSec, DEFAULT_SAFETY.queenMaxSec], [1800, 900]);
    const w = (v) => normalizeSafety({ workerMaxSec: v }).workerMaxSec; const q = (v) => normalizeSafety({ queenMaxSec: v }).queenMaxSec;
    assert.deepEqual([0, 1, 300, 3600, 14_400, 99_999].map(w), [0, 300, 300, 3600, 14_400, 14_400]); assert.deepEqual([0, 5, 600, 99_999].map(q), [0, 180, 600, 7200]);
    for (const bad of [-1, "1800", null, NaN, Infinity]) { assert.throws(() => w(bad), /workerMaxSec/); assert.throws(() => q(bad), /queenMaxSec/); }
    assert.equal(runners.configureSafety({ workerMaxSec: 600 }).safety.workerMaxSec, 600); assert.equal(runners.configureSafety({}).safety.workerMaxSec, 1800);
    const dir = tmp("safety"); const open = () => new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "s.json") }); open().setSafety({ workerMaxSec: 0, queenMaxSec: 600 }); assert.deepEqual([open().getSafety().workerMaxSec, open().getSafety().queenMaxSec], [0, 600]);
  });
  test("every bee is told to bound its scripts, within the size limits of the rule", () => {
    assert.match(NO_POPUP_RULES, /cap every loop with a max-iteration or elapsed-time counter that exits non-zero/); assert.match(NO_POPUP_RULES, /`--quit-after <frames>`/); assert.doesNotMatch(NO_POPUP_RULES, /\btimeout\b/i);
    assert.ok(NO_POPUP_RULES.split("\n").length <= 5 && Buffer.byteLength(NO_POPUP_RULES) <= 1300);
  });
  test("feedback and durations read well", () => {
    assert.deepEqual([1500, 60_000, 750_000, 3_900_000].map(formatRunDuration), ["1.5s", "1m", "12m 30s", "1h 5m"]);
    assert.ok(hungRunFeedback({ error: "x" }).includes("Never run the same command again unchanged.")); assert.ok(hungRunFeedback(DEADLINE(), "KEPT").includes("KEPT"));
  });
});
