// v1.3.34 permanent guard tests: CLI single-turn stdin prompt byte cap (prevents agy.exe
// truncating 224 KB off the end of fresh 700+ message prompts and dropping the user's message),
// plus unmerged worktree visibility in fresh buildQueenContext() turns.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { packHistory, cliPromptMaxBytes, CLI_PROMPT_MAX_BYTES } from "../server/context_meter.mjs";
import { buildQueenContext } from "../server/orchestrator.mjs";

describe("v1.3.34 CLI prompt byte cap & fresh-turn unmerged worktrees", () => {
  test("1. cliPromptMaxBytes maps agy/gemini/gclaude to the v2.4.1 stream-json cap (no 48 KB cliff)", () => {
    assert.equal(cliPromptMaxBytes({ runner: "agy" }), 256 * 1024);
    assert.equal(cliPromptMaxBytes({ providerId: "gemini" }), 256 * 1024);
    assert.equal(cliPromptMaxBytes({ providerId: "gclaude" }), 256 * 1024);
    assert.ok(CLI_PROMPT_MAX_BYTES.agy >= CLI_PROMPT_MAX_BYTES.claude, "agy (stream-json stdin) is never the smallest cap any more");
    assert.equal(cliPromptMaxBytes(null), Infinity);
  });

  test("2. packHistory enforces maxBytes on multibyte UTF-8 and preserves the newest tail", () => {
    const msgs = Array.from({ length: 700 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "queen",
      text: `msg-${i} ` + "🚀".repeat(80),
    }));
    const packed = packHistory(msgs, { budgetTokens: 200_000, maxBytes: 8000 });
    assert.ok(packed.trimmed > 600, `expected oldest messages trimmed, got ${packed.trimmed}`);
    assert.ok(Buffer.byteLength(packed.lines.join("\n"), "utf8") <= 8000);
    assert.match(packed.lines[packed.lines.length - 1], /msg-699/, "newest message must be preserved");
  });

  test("3. buildQueenContext keeps a 700-message agy prompt under the agy cap with tail message intact", () => {
    const messages = Array.from({ length: 700 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "queen",
      text: `turn ${i}: ` + "hello world ".repeat(40),
    }));
    const tail = "## New message from the user\nFix the table formatting please.";
    const ctx = buildQueenContext({
      protocol: "normal",
      routerState: { protocol: "normal", order: ["claude", "gemini"], providers: {} },
      messages,
      historyLimitTokens: 200_000,
      maxPromptBytes: cliPromptMaxBytes({ providerId: "gemini" }),
      tailBytes: Buffer.byteLength(tail, "utf8"),
      liveBees: [{ id: "w_1", name: "Test", status: "working", providerId: "claude" }],
      unmergedWorktrees: [{ branch: "hmd/w_abc", name: "Sketch pad paste" }],
    });
    const full = `${ctx}\n\n${tail}`;
    assert.ok(Buffer.byteLength(full, "utf8") <= CLI_PROMPT_MAX_BYTES.agy, `full prompt ${Buffer.byteLength(full, "utf8")} > ${CLI_PROMPT_MAX_BYTES.agy}`);
    assert.ok(full.includes("Fix the table formatting please."), "user's trailing message must survive");
    assert.ok(ctx.includes("turn 699:"), "newest history message survives");
    assert.match(ctx, /Unmerged worktrees.*hmd\/w_abc \(Sketch pad paste\)/);
  });
});
