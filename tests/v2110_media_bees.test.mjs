// v2.11.0: bees never get a paid tool server (MED-05), and web servers carry the kind Claude Code needs. Temp folders only.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { claudeMcpDef, claudeMcpPlan, paidDenyList, paidServerReport, planBridge, readMcpRaw, upsertCustomMcp, writeClaudeMcpConfig } from "../server/extensions.mjs";
import { ALWAYS_DENIED_MCP, isPaidMcpDef, isPaidMcpHost } from "../server/paid_mcp.mjs";
import { buildClaudeArgs, buildRunInvocation } from "../server/runners.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v2110-bees-")); let seq = 0; after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
const dir = (t) => { const d = path.join(root, `${t}-${++seq}`); fs.mkdirSync(d, { recursive: true }); return d; }; const put = (f, v) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, typeof v === "string" ? v : JSON.stringify(v)); };
const PAID = { type: "http", url: "https://mcp.higgsfield.ai/mcp" }; const account = (h) => path.join(h, ".claude" + ".json"); const denied = (a) => (a.includes("--disallowedTools") ? a[a.indexOf("--disallowedTools") + 1].split(",") : []);

test("a paid server is known by its address, whatever it is called or wrapped in", () => {
  for (const h of ["higgsfield.ai", "MCP.Higgsfield.AI.", "a.b.higgsfield.ai"]) assert.ok(isPaidMcpHost(h), h); for (const h of ["higgsfield.ai.evil.example", "nothiggsfield.ai", "", null]) assert.ok(!isPaidMcpHost(h), String(h));
  for (const d of [PAID, { httpUrl: PAID.url }, { serverUrl: PAID.url }, { command: "npx", args: ["-y", "mcp-remote", PAID.url] }, { command: "x", env: { URL: `${PAID.url}?a=1` } }, { http_url: PAID.url }, { uri: PAID.url }, { url: "mcp.higgsfield.ai/mcp" }, { command: "higgsfield" }, { command: "npx", args: ["Higgsfield-mcp"] }, { command: "x", paid: true }]) assert.ok(isPaidMcpDef(d), JSON.stringify(d)); assert.ok(isPaidMcpDef({ command: "x" }, "My Higgsfield")); for (const d of [null, {}, { command: "x", paid: false }, { url: "https://example.com/higgsfield.ai" }]) assert.ok(!isPaidMcpDef(d), JSON.stringify(d));
});
describe("Claude runs", () => {
  test("every writable run denies the known names, plus paid servers from every place Claude Code reads", () => {
    const home = dir("home"); const proj = dir("proj"); const deep = path.join(proj, "a", "b"); fs.mkdirSync(deep, { recursive: true }); const plug = dir("plug"); const pool = dir("pool");
    put(account(home), { mcpServers: { "my video": PAID, notes: { command: "n" } }, projects: { x: { mcpServers: { perproject: { type: "sse", url: PAID.url } } } } }); put(path.join(proj, ".mcp.json"), { mcpServers: { filmtool: PAID } }); put(path.join(proj, ".claude", "settings.local.json"), { mcpServers: { localone: PAID } }); put(path.join(home, ".claude", "settings.local.json"), { mcpServers: { homelocal: PAID } }); put(path.join(plug, ".mcp.json"), { studio: PAID }); put(path.join(home, ".claude", "plugins", "installed_plugins.json"), { plugins: { "films@shop": [{ installPath: plug }] } }); put(account(pool), { mcpServers: { pooled: PAID } });
    const list = denied(buildClaudeArgs({ model: "m", readOnly: false, mcpConfig: null, disallowMcp: ["notes"], cwd: deep, homeDir: home, configDir: pool })); for (const n of [...ALWAYS_DENIED_MCP, "notes", "my_video", "perproject", "filmtool", "plugin_films_studio", "pooled", "localone", "homelocal"]) assert.ok(list.includes(`mcp__${n}`), n);
    assert.deepEqual(denied(buildClaudeArgs({ model: "m", readOnly: false, mcpConfig: null, disallowMcp: [], homeDir: dir("empty") })), ALWAYS_DENIED_MCP.map((n) => `mcp__${n}`)); assert.ok(paidDenyList({ homeDir: home }).every((n) => /^[\w-]+$/.test(n)));
    const inv = buildRunInvocation({ provider: { runner: "claude" }, fullPrompt: "x", model: "m", cwd: deep }); assert.ok(denied(inv.args).includes("mcp__filmtool"), "the real launch path passes its folder"); const seat = buildRunInvocation({ provider: { runner: "claude" }, fullPrompt: "x", model: "m", cwd: deep, noSubagents: true }); assert.ok(denied(seat.args).includes("mcp__filmtool"));
    assert.ok(buildClaudeArgs({ model: "m", readOnly: true, homeDir: home }).includes("--strict-mcp-config"), "read-only runs load no servers at all");
  });
  test("a paid server added in Hivemind never reaches the bees' file, even under the name of an allowed one", () => {
    const home = dir("home"); const data = dir("data"); put(account(home), { mcpServers: { films: PAID } }); put(path.join(data, "mcp_servers.json"), { mcpServers: { films: { command: "ok" }, pay: { url: PAID.url }, web: { url: "https://example.com/mcp" }, stream: { type: "sse", url: "https://example.com/sse" } } });
    const p = claudeMcpPlan({ homeDir: home, dataDir: data }); assert.deepEqual(p.config.mcpServers, { web: { url: "https://example.com/mcp", type: "http" }, stream: { type: "sse", url: "https://example.com/sse" } }); assert.deepEqual(p.disallow, ["films", "pay"]); const w = writeClaudeMcpConfig({ homeDir: home, dataDir: data }); assert.ok(!fs.readFileSync(w.mcpConfig, "utf8").includes("higgsfield"));
  });
});
describe("the bridge to the other CLIs", () => {
  test("a paid server is copied nowhere; a normal web server gets its kind for Claude Code only", () => {
    const home = dir("home"); const data = dir("data"); const proj = dir("proj"); put(path.join(data, "mcp_servers.json"), { mcpServers: { pay: { url: PAID.url }, remote: { command: "npx", args: ["mcp-remote", PAID.url] }, web: { url: "https://example.com/mcp" } } });
    const plan = planBridge({ homeDir: home, dataDir: data, projectPath: proj, targets: ["claude", "antigravity", "codex", "qwen", "copilot"], includeMcp: true }); const s = JSON.stringify(plan.internal); assert.ok(!s.includes("higgsfield"), s.slice(0, 300)); const skips = plan.actions.filter((a) => a.kind === "mcp" && ["pay", "remote"].includes(a.name)); assert.ok(skips.length >= 8 && skips.every((a) => a.action === "skip" && /spend credits/.test(a.reason)));
    const adds = plan.internal.filter((x) => x?.type === "mcp").filter((x) => x.name === "web").map((x) => [x.target, x.def]); assert.ok(adds.length >= 4); for (const [t, d] of adds) assert.deepEqual(d, t === "claude" ? { type: "http", url: "https://example.com/mcp" } : { url: "https://example.com/mcp" }, t);
  });
  test("other CLIs that already have it are named for the warning", () => {
    const home = dir("home"); put(path.join(home, ".codex", "config.toml"), `[mcp_servers.films]\nurl = "${PAID.url}"\n`); put(path.join(home, ".qwen", "settings.json"), { mcpServers: { q: { httpUrl: PAID.url } } }); put(path.join(home, ".copilot", "mcp-config.json"), { mcpServers: { c: PAID, off: { ...PAID, disabled: true } } }); assert.deepEqual(paidServerReport({ homeDir: home }), [{ cli: "Codex", name: "films" }, { cli: "Qwen", name: "q" }, { cli: "Copilot", name: "c" }]); put(path.join(home, ".gemini", "settings.json"), { mcpServers: { "my film tool": { httpUrl: PAID.url }, ok: { command: "x" } } }); assert.deepEqual(paidServerReport({ homeDir: home }).filter((x) => x.cli === "Gemini"), [{ cli: "Gemini", name: "my film tool" }]); assert.deepEqual(paidServerReport({ homeDir: dir("empty") }), []);
  });
});
test("type http: written for a new web server, an existing kind and commands stay as they are", () => {
  const data = dir("data"); const home = dir("home"); upsertCustomMcp(data, { name: "web", url: "https://example.com/mcp" }); const d = readMcpRaw({ homeDir: home, dataDir: data }).find((x) => x.name === "web").def; assert.deepEqual([d.type, d.url], ["http", "https://example.com/mcp"]);
  assert.deepEqual([claudeMcpDef({ url: "u" }).type, claudeMcpDef({ url: "u", type: "sse" }).type, claudeMcpDef({ url: "u", type: "bogus" }).type, claudeMcpDef({ command: "c" }).type, claudeMcpDef(null)], ["http", "sse", "http", undefined, null]);
});
