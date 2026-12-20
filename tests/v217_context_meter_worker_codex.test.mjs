import test from "node:test";
import assert from "node:assert/strict";
import { computeThreadContext, realUsage, compactMessages } from "../server/context_meter.mjs";
import { createStreamParser, usageFromEvent } from "../server/runners.mjs";
import { normalizeUsage } from "../server/state_store.mjs";
import { sumUsage } from "../server/orchestrator.mjs";

test("v2.1.7 realUsage ignores worker messages so throwaway workers never spike chat context or trigger false auto-compact", () => {
  // Exact reproduction of the 14:00:34 incident: Queen at 85K (21%), then a Codex review worker reports 963K cumulative.
  const msgs = [
    { role: "user", at: 1000, text: "Check the plan." },
    {
      role: "queen",
      at: 2000,
      text: "Here is the review summary.",
      usage: { contextTokens: 85_074, inputTokens: 4, cacheReadTokens: 79_591, cacheWriteTokens: 4_738, outputTokens: 741, costUsd: 1.38 },
    },
    {
      role: "worker",
      at: 3000,
      text: "Completed multi-step review of 20 files.",
      usage: { inputTokens: 110_755, cacheReadTokens: 841_914, cacheWriteTokens: 0, outputTokens: 10_609, costUsd: 0 },
    },
  ];

  const r = realUsage(msgs);
  assert.equal(r.lastTurnTokens, 85_074);
  assert.ok(r.windowTokens >= 85_074 && r.windowTokens < 90_000, `expected ~85K window, got ${r.windowTokens}`);
  assert.equal(r.turns, 2); // total spend/turn tally still accounts for both

  const ctx = computeThreadContext({ messages: msgs, autoCompactAt: 400_000 });
  assert.equal(ctx.needsCompact, false);
  assert.ok(ctx.usedTokens < 100_000, `expected < 100K usedTokens, got ${ctx.usedTokens}`);
  assert.ok(ctx.pct < 30, `expected ~21%, got ${ctx.pct}%`);
});

test("v2.1.7 realUsage ignores worker-only threads (falls back to accurate packed estimate)", () => {
  const msgs = [
    { role: "user", at: 1000, text: "Run the audit." },
    { role: "queen", at: 2000, text: "Starting audit now." }, // e.g. Gemini Queen with no usage payload
    {
      role: "worker",
      at: 3000,
      text: "Audit done.",
      usage: { contextTokens: 221_576, inputTokens: 162, cacheReadTokens: 11_368_011, cacheWriteTokens: 206_303, outputTokens: 110_630, costUsd: 6.13 },
    },
  ];

  const r = realUsage(msgs);
  assert.equal(r.lastTurnTokens, 0);
  assert.equal(r.windowTokens, null);

  const ctx = computeThreadContext({ messages: msgs, autoCompactAt: 400_000 });
  assert.equal(ctx.needsCompact, false);
  assert.ok(ctx.usedTokens < 30_000, `expected small packed estimate, got ${ctx.usedTokens}`);
});

test("v2.1.7 realUsage ignores pre-compaction stale usage inside kept recent messages", () => {
  const msgs = [
    { role: "user", at: 1000, text: "Turn 1" },
    { role: "queen", at: 2000, text: "Reply 1" },
    { role: "user", at: 3000, text: "Turn 2" },
    { role: "queen", at: 4000, text: "Reply 2" },
    { role: "user", at: 5000, text: "Turn 3" },
    {
      role: "queen",
      at: 6000,
      text: "Heavy turn that hit limit",
      usage: { contextTokens: 410_000, inputTokens: 100, cacheReadTokens: 400_000, cacheWriteTokens: 0, outputTokens: 9_900 },
    },
    { role: "user", at: 7000, text: "Next message" },
  ];
  const compacted = compactMessages(msgs, { keepRecent: 4, now: 8000 });
  assert.equal(compacted[0].meta.compacted, true);

  const ctxAfter = computeThreadContext({ messages: compacted, autoCompactAt: 400_000 });
  assert.equal(ctxAfter.needsCompact, false, "compacted thread must NOT stay stuck at 410K from pre-compaction usage");
  assert.ok(ctxAfter.usedTokens < 30_000, `expected small post-compaction window, got ${ctxAfter.usedTokens}`);
});

test("v2.1.7 Codex stream parser extracts last_token_usage and flags multi-step turn.completed cumulative totals", () => {
  // 1. Legacy token_count with both total_token_usage (cumulative) and last_token_usage (actual window)
  const evTc = {
    msg: {
      type: "token_count",
      info: {
        total_token_usage: { input_tokens: 950_000, cached_input_tokens: 840_000, output_tokens: 12_000 },
        last_token_usage: { input_tokens: 48_000, cached_input_tokens: 44_000, output_tokens: 1_200 },
      },
    },
  };
  const parsedTc = usageFromEvent(evTc);
  assert.equal(parsedTc.contextTokens, 49_200);

  // 2. Newer codex exec --json multi-step turn (tool calls + turn.completed cumulative sum -> cumulative: true)
  const pMulti = createStreamParser("codex");
  pMulti.push(JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: "npm test" } }));
  pMulti.push(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "All green." } }));
  pMulti.push(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 952_669, cached_input_tokens: 841_914, output_tokens: 10_609 } }));
  const resMulti = pMulti.finish();
  assert.equal(resMulti.usage.cumulative, true);
  assert.equal(resMulti.usage.contextTokens, undefined);

  // When saved on an assistant (Direct Codex) message, cumulative usage must NOT falsely blow past 400K
  const ctxDirect = computeThreadContext({
    messages: [
      { role: "user", at: 1000, text: "Check tests" },
      { role: "assistant", at: 2000, text: "All green.", usage: resMulti.usage },
    ],
    autoCompactAt: 400_000,
    historyStyle: "direct",
  });
  assert.equal(ctxDirect.needsCompact, false);
  assert.ok(ctxDirect.usedTokens < 30_000, `expected packed estimate, got ${ctxDirect.usedTokens}`);

  // 3. Single-step codex turn (0 tool calls) -> exact single-step contextTokens IS recorded
  const pSingle = createStreamParser("codex");
  pSingle.push(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Quick answer." } }));
  pSingle.push(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 42_000, cached_input_tokens: 38_000, output_tokens: 500 } }));
  const resSingle = pSingle.finish();
  assert.equal(resSingle.usage.contextTokens, 42_500);
  assert.equal(resSingle.usage.cumulative, undefined);

  // 4. Total-only token_count (no last_token_usage) must be marked cumulative
  const evTotalOnly = {
    msg: {
      type: "token_count",
      info: { total_token_usage: { input_tokens: 720_000, cached_input_tokens: 680_000, output_tokens: 8_000 } },
    },
  };
  const parsedTotalOnly = usageFromEvent(evTotalOnly);
  assert.equal(parsedTotalOnly.cumulative, true);
  assert.equal(parsedTotalOnly.contextTokens, undefined);
});

test("v2.1.7 normalizeUsage & sumUsage preserve cumulative flag, and Direct worker replies retain real context window", () => {
  const cum = normalizeUsage({ inputTokens: 110_000, cacheReadTokens: 840_000, outputTokens: 10_000, cumulative: true });
  assert.equal(cum.cumulative, true);
  assert.equal(cum.contextTokens, undefined);

  const summed = sumUsage(cum, { inputTokens: 20_000, cacheReadTokens: 100_000, outputTokens: 1_000, cumulative: true });
  assert.equal(summed.cumulative, true);
  assert.equal(summed.contextTokens, undefined);

  // When a real single-call contextTokens exists, cumulative is dropped cleanly
  const withWindow = normalizeUsage({ inputTokens: 110_000, cacheReadTokens: 840_000, outputTokens: 10_000, contextTokens: 64_000, cumulative: true });
  assert.equal(withWindow.contextTokens, 64_000);
  assert.equal(withWindow.cumulative, undefined);

  // Direct-model chat replies use role: "worker" + meta: { direct: true } and MUST stay measured
  const directMsgs = [
    { role: "user", at: 1000, text: "Explain this." },
    {
      role: "worker",
      at: 2000,
      meta: { direct: true, providerId: "claude" },
      text: "Here is the answer.",
      usage: { contextTokens: 112_000, inputTokens: 500, cacheReadTokens: 110_000, cacheWriteTokens: 0, outputTokens: 1_500 },
    },
  ];
  const rDirect = realUsage(directMsgs);
  assert.equal(rDirect.lastTurnTokens, 112_000);
  assert.equal(rDirect.windowTokens, 112_000);

  // Pre-compaction messages missing `at` are still excluded by index < start
  const noAt = [
    { role: "queen", text: "Old huge reply", usage: { contextTokens: 390_000, inputTokens: 390_000 } },
    { role: "system", text: "Compacted", meta: { compacted: true, compactedCount: 1 } },
    { role: "user", text: "Fresh question" },
  ];
  const rNoAt = realUsage(noAt);
  assert.equal(rNoAt.windowTokens, null);
});
