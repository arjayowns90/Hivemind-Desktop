// v1.3.10: the Fast Coordinator dispatches straightforward coding / UI work without pre-reading code files itself.
// Asserts on the context the real shared builder (buildQueenContext) produces, fresh and resumed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildQueenContext, chooseQueenTier, NO_PREREAD_MARK, NO_PREREAD_RULE, NO_PREREAD_EXCEPTIONS, SCOUT_DIRECTIVE_MARK, BATCHING_RULE_MARK } from "../server/orchestrator.mjs";

const base = { protocol: "normal", routerState: { order: [], providers: {} }, telemetry: { providers: {} }, project: null, thread: { title: "t" }, messages: [] };

test("a routine turn is answered by the Fast Coordinator tier (the rule targets it)", () => {
  assert.equal(chooseQueenTier({ text: "fix the button color in styles.css" }).tier, "fast");
});

test("fresh context: NO PRE-READ rule sits in the Delegation rules next to SCOUT FIRST and BATCH SMALL TWEAKS", () => {
  const ctx = buildQueenContext(base);
  const del = ctx.slice(ctx.indexOf("## Delegation rules"));
  assert.ok(ctx.includes("## Delegation rules"));
  const line = del.split("\n").find((l) => l.startsWith(`- ${NO_PREREAD_MARK}`));
  assert.ok(line, "rule line present");
  assert.equal(line, `- ${NO_PREREAD_RULE}`);
  assert.match(line, /Fast Coordinator/);
  assert.match(line, /do NOT read code files yourself first/);
  assert.match(line, /dispatch the coding bee immediately/);
  assert.match(line, /only read once/);
  assert.match(line, /\(a\) answering a code question from the user/);
  assert.match(line, /\(b\) diagnosing an unknown root cause/);
  assert.match(line, /\(c\) reading attached screenshots/);
  assert.deepEqual([...NO_PREREAD_EXCEPTIONS], ["answering a code question from the user", "diagnosing an unknown root cause", "reading attached screenshots"]);
  // neighbours are kept and the rule defers to them instead of contradicting them
  for (const mark of [SCOUT_DIRECTIVE_MARK, BATCHING_RULE_MARK, "Speed & focus", "Question Gate"]) assert.ok(del.includes(mark), mark);
  assert.match(line, /Question Gate: answer it first/);
  assert.match(line, /scout delegation rule/);
});

test("fresh context with auto-delegate reads OFF still carries the rule", () => {
  assert.ok(buildQueenContext({ ...base, autoDelegateReads: false }).includes(`- ${NO_PREREAD_RULE}`));
});

test("resumed delta stays compact (<= 1200 bytes): the rule rides in the fresh frame that starts every session", () => {
  const ctx = buildQueenContext({ ...base, resuming: true, activeWorkers: 0 });
  assert.ok(Buffer.byteLength(ctx) <= 1200, `resumed ${Buffer.byteLength(ctx)} bytes`);
  assert.ok(!ctx.includes(NO_PREREAD_RULE), "NO_PREREAD_RULE must not be repeated in the resumed delta");
  assert.ok(buildQueenContext({ ...base, resuming: false }).includes(NO_PREREAD_RULE));
});
