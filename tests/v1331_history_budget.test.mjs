// v1.3.31: fresh / stateless turns (Fast Coordinator, Deep Queen, provider or mode switches, Direct handoffs) pack the
// thread history into the configured Context budget instead of a silent 20-message / 4000-char cap, and the Context
// meter reports exactly what that packer sends. Pure + fast: no server, no browser.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  packHistory, historyBudgetTokens, messageCapTokens, computeThreadContext, queenHistoryLine, directHistoryLine,
  estimateTokens, MESSAGE_OVERHEAD_TOKENS, REPLY_RESERVE_TOKENS, FRAME_RESERVE_MIN_TOKENS,
} from "../server/context_meter.mjs";
import { Orchestrator, buildQueenContext } from "../server/orchestrator.mjs";
import { historyNoteHtml } from "../web/context_widget.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const thread = (n, chars, { tag = "msg" } = {}) => Array.from({ length: n }, (_, i) => ({
  id: `m${i}`, role: i % 2 ? "queen" : "user", text: `${tag}-${String(i).padStart(4, "0")} ${"x".repeat(chars)}`,
}));
const histOf = (prompt, header) => {
  const a = prompt.indexOf(header); if (a < 0) return [];
  const rest = prompt.slice(a + header.length);
  const end = rest.search(/\n## /);
  return (end < 0 ? rest : rest.slice(0, end)).split("\n").filter((l) => l.startsWith("["));
};

/** A real Orchestrator prototype over a tiny in-memory store (no runners, no disk). */
function fakeOrch({ messages, autoCompactAt = "auto", directModel = null }) {
  const o = Object.create(Orchestrator.prototype);
  const th = { id: "t1", title: "T", directModel };
  o.store = {
    state: { settings: { promptSuggestions: false } },
    getThread: () => th, getMessages: () => messages,
    getContextSettings: () => ({ autoCompactAt }),
  };
  o.getContextInputs = async () => ({});
  return o;
}

describe("v1.3.31 budget-aware history packing", () => {
  test("(a) 170-message thread well under budget: every message goes out, chronological, no 20 cutoff", () => {
    const msgs = thread(170, 2_000); // ~85K tokens, budget ~373K
    const budget = historyBudgetTokens(400_000);
    assert.equal(budget, 400_000 - FRAME_RESERVE_MIN_TOKENS - REPLY_RESERVE_TOKENS);
    const p = packHistory(msgs, { budgetTokens: budget });
    assert.equal(p.included, 170); assert.equal(p.trimmed, 0); assert.equal(p.clipped, 0);
    assert.deepEqual(p.lines, msgs.map(queenHistoryLine), "verbatim + chronological");

    // Queen / Fast Coordinator fresh prompt
    const q = buildQueenContext({ protocol: "normal", routerState: { order: [], providers: {} }, messages: msgs, historyLimitTokens: 400_000 });
    const qh = histOf(q, "## Recent thread history\n");
    assert.equal(qh.length, 170); assert.match(qh[0], /msg-0000/); assert.match(qh.at(-1), /msg-0169/);
    assert.doesNotMatch(q, /left out to fit/);

    // Direct handoff (provider / mode switch): no 20-message cap, no 4000-char clip of a normal 10K-char message
    const dmsgs = [...thread(169, 2_000), { role: "queen", text: `long-${"y".repeat(10_000)}-end` }, { role: "user", text: "new question" }];
    const o = fakeOrch({ messages: dmsgs, directModel: { providerId: "claude", model: "claude-sonnet-5-5" } });
    const d = o.directPrompt("t1", { text: "new question", label: "Sonnet" });
    const dh = histOf(d, "## Recent thread history (handoff)\n");
    assert.equal(dh.length, 170, "all prior messages (the new user message is the tail)");
    assert.match(dh.at(-1), /-end$/, "10K-char message not clipped");
    assert.match(d, /## New message from the user\nnew question$/);
    // a resumed native CLI session (Claude Code / Codex) still gets only the new message
    assert.doesNotMatch(o.directPrompt("t1", { resuming: true, text: "new question" }), /Recent thread history/);
    assert.doesNotMatch(buildQueenContext({ protocol: "normal", routerState: { order: [], providers: {} }, messages: msgs, resuming: true }), /Recent thread history/);
  });

  test("(b) thread over budget: oldest trimmed cleanly, newest kept, chronological, within budget", () => {
    const msgs = thread(170, 12_000); // ~510K tokens
    const budget = historyBudgetTokens(400_000);
    const p = packHistory(msgs, { budgetTokens: budget });
    assert.ok(p.trimmed > 0 && p.included > 20, JSON.stringify(p.included));
    assert.equal(p.included + p.trimmed, 170);
    assert.ok(p.tokens <= budget);
    const next = estimateTokens(queenHistoryLine(msgs[p.firstIndex - 1])) + MESSAGE_OVERHEAD_TOKENS;
    assert.ok(p.tokens + next > budget, "packs as many as fit (the next-oldest would not)");
    assert.deepEqual(p.lines, msgs.slice(p.firstIndex).map(queenHistoryLine), "a contiguous chronological tail");

    const q = buildQueenContext({ protocol: "normal", routerState: { order: [], providers: {} }, messages: msgs, historyLimitTokens: 400_000 });
    const qh = histOf(q, "## Recent thread history\n");
    assert.match(q, /older messages left out to fit the Context budget/);
    assert.match(qh.at(-1), /msg-0169/); assert.doesNotMatch(q, /msg-0000 /);
    assert.ok(estimateTokens(q) <= 400_000 - REPLY_RESERVE_TOKENS, "whole prompt fits the limit with reply headroom");

    // a compaction summary bounds the history; it is kept as the oldest entry
    const withSummary = [{ role: "system", text: "🗜 summary", meta: { compacted: true } }, ...thread(30, 100)];
    const s = packHistory([...thread(50, 100, { tag: "old" }), ...withSummary], { budgetTokens: budget });
    assert.equal(s.included, 31); assert.match(s.lines[0], /summary/);
  });

  test("(b) one huge paste is middle-clipped to the per-message cap; normal messages untouched", () => {
    const msgs = [...thread(40, 1_500), { role: "user", text: `HEAD${"p".repeat(3_000_000)}TAIL` }, ...thread(3, 500, { tag: "after" })];
    const budget = historyBudgetTokens(400_000);
    const p = packHistory(msgs, { budgetTokens: budget });
    assert.equal(p.included, msgs.length, "nothing dropped"); assert.equal(p.clipped, 1);
    const huge = p.lines[40];
    assert.equal(huge.length, messageCapTokens(budget) * 4);
    assert.match(huge, /^\[user\] HEAD/); assert.match(huge, /TAIL$/); assert.match(huge, /chars clipped to fit the Context budget/);
    assert.deepEqual(p.lines.slice(0, 40), msgs.slice(0, 40).map(queenHistoryLine));
    assert.ok(p.tokens <= budget);
  });

  test("(c) the Context meter reports exactly what the fresh prompt packs", async () => {
    for (const [n, chars, limit] of [[170, 2_000, 400_000], [170, 12_000, 400_000], [90, 12_000, 300_000]]) {
      const msgs = thread(n, chars);
      const o = fakeOrch({ messages: msgs, autoCompactAt: limit, directModel: { providerId: "claude", model: "claude-sonnet-5-5" } });
      const ctx = await o.threadContext("t1");
      // the next turn: the user's new message lands, then the Direct handoff prompt is built
      o.store.getMessages = () => [...msgs, { role: "user", text: "next" }];
      // v2.4.2 (H3): the real Direct turn runs with its provider's runHint, so the claude 180 KB byte cap applies; the
      // meter packs under that same cap (frame estimated), so it matches the real prompt within one message
      const sent = histOf(o.directPrompt("t1", { text: "next", runHint: { providerId: "claude", model: "claude-sonnet-5-5" } }), "## Recent thread history (handoff)\n");
      assert.ok(Math.abs(ctx.sentMessages - sent.length) <= 1, `${n}x${chars}@${limit}: meter ${ctx.sentMessages} vs real ${sent.length}`);
      assert.equal(ctx.sentMessages + ctx.trimmedMessages, n);
      assert.equal(ctx.maxPromptBytes, 180 * 1024);
      const expect = packHistory(msgs, { budgetTokens: historyBudgetTokens(limit), maxBytes: ctx.historyMaxBytes, render: directHistoryLine, costsOnly: true });
      assert.equal(ctx.breakdown.messages, expect.tokens, "messages bucket = packed tokens");
      assert.equal(ctx.needsCompact, ctx.trimmedMessages > 0, "any trim makes the thread due for auto-compact");
      assert.ok(ctx.usedTokens <= ctx.limitTokens, "never above the limit (and never a low % while dropping)");
      // token-budget trims read near-full; byte-cap-only trims (v2.4.2 H3) are flagged by byteTrimmed + needsCompact
      if (ctx.trimmedMessages && !ctx.byteTrimmed) assert.ok(ctx.pct >= 90, `trimmed thread reads near-full: ${ctx.pct}`);
      if (ctx.byteTrimmed) assert.equal(ctx.needsCompact, true, "byte-cap trims are never hidden behind a green meter");
    }
    // Queen / Fast Coordinator meter style matches the Queen prompt
    const msgs = thread(120, 12_000);
    const ctx = computeThreadContext({ messages: msgs, autoCompactAt: 400_000 });
    const qh = histOf(buildQueenContext({ protocol: "normal", routerState: { order: [], providers: {} }, messages: msgs, historyLimitTokens: 400_000 }), "## Recent thread history\n");
    assert.ok(Math.abs(ctx.sentMessages - qh.length) <= 1, `${ctx.sentMessages} vs ${qh.length} (frame text differs by a few K tokens)`);
  });

  test("history limit = configured Context limit, capped by the model that really runs", () => {
    const o = fakeOrch({ messages: [], autoCompactAt: 1_000_000 });
    assert.equal(o.historyLimit("t1"), 1_000_000);
    assert.equal(o.historyLimit("t1", { providerId: "claude", model: "claude-sonnet-5-5" }), 400_000);
    assert.equal(o.historyLimit("t1", { providerId: "lmstudio", localContextLength: 32_768 }), 32_768);
    assert.equal(fakeOrch({ messages: [], autoCompactAt: 300_000 }).historyLimit("t1", { providerId: "gemini" }), 300_000);
  });

  test("popover says how much is sent", () => {
    assert.match(historyNoteHtml({ sentMessages: 170, trimmedMessages: 0 }), /Sending all 170 messages/);
    assert.match(historyNoteHtml({ sentMessages: 120, trimmedMessages: 50 }), /newest 120 messages · 50 older left out/);
    assert.equal(historyNoteHtml({}), "");
  });

  test("guard: no fixed message-count history caps come back", () => {
    const orch = fs.readFileSync(path.join(ROOT, "server/orchestrator.mjs"), "utf8");
    const meter = fs.readFileSync(path.join(ROOT, "server/context_meter.mjs"), "utf8");
    const banned = [/\bhist = [\w.]+\.slice\(-\d+\)/, /maxHistory = \d+/, /String\(m\.text \|\| ""\)\.slice\(0, 4000\)/];
    for (const re of banned) assert.ok(!re.test(orch), `history cap is back: ${re}`);
    assert.ok(!/CONTEXT_TAIL_MESSAGES|sentContextTail/.test(meter), "fixed tail cap is back in the meter");
  });
});
