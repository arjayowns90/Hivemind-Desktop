// v2.5.0 (PLG-03): read-only Claude runs (fresh and resumed) disable every hook through `--settings`, never `--bare`
// (which breaks Claude Max OAuth), and keep the strict empty MCP config; writable runs are unchanged.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildClaudeArgs, CLAUDE_READONLY_SETTINGS } from "../server/runners.mjs";

const valueOf = (args, flag) => { const i = args.indexOf(flag); return i < 0 ? undefined : args[i + 1]; };

test("CLAUDE_READONLY_SETTINGS is exactly { disableAllHooks: true } and frozen", () => {
  assert.deepEqual(CLAUDE_READONLY_SETTINGS, { disableAllHooks: true });
  assert.ok(Object.isFrozen(CLAUDE_READONLY_SETTINGS));
});

test("a fresh read-only Claude run disables all hooks, keeps --strict-mcp-config and never uses --bare", () => {
  const a = buildClaudeArgs({ model: "claude-opus-5-5", effort: "high", readOnly: true, mcpConfig: null, disallowMcp: [], emptyMcpConfig: null });
  assert.deepEqual(JSON.parse(valueOf(a, "--settings")), { disableAllHooks: true });
  assert.ok(a.includes("--strict-mcp-config"));
  assert.ok(!a.includes("--bare"));
  assert.ok(!a.includes("--resume"));
  assert.equal(a.filter((x) => x === "--settings").length, 1);
});

test("a resumed read-only Claude run (warm Queen session) also disables all hooks and still ends with --resume <id>", () => {
  const a = buildClaudeArgs({ model: "claude-opus-5-5", effort: "high", readOnly: true, resume: "sess-1234", mcpConfig: null, disallowMcp: [], emptyMcpConfig: null });
  assert.deepEqual(JSON.parse(valueOf(a, "--settings")), { disableAllHooks: true });
  assert.ok(a.includes("--strict-mcp-config"));
  assert.ok(!a.includes("--bare"));
  assert.deepEqual(a.slice(-2), ["--resume", "sess-1234"]);
});

test("read-only web runs keep the hook kill switch; writable runs never get --settings or --bare", () => {
  const web = buildClaudeArgs({ model: "m", readOnly: true, web: true, mcpConfig: null, disallowMcp: [], emptyMcpConfig: null });
  assert.equal(valueOf(web, "--settings"), JSON.stringify({ disableAllHooks: true }));
  const rw = buildClaudeArgs({ model: "m", readOnly: false, mcpConfig: null, disallowMcp: [] });
  assert.ok(!rw.includes("--settings"));
  assert.ok(!rw.includes("--bare"));
  assert.ok(rw.includes("--dangerously-skip-permissions"));
});
