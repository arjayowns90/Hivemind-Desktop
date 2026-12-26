// v1.2.14 real web access for 🌐 Web search / 🔬 Deep research.
//  - a read-only Claude run (the Queen, read-only bees, read-only Direct chats) gets the WebSearch + WebFetch tools
//    ONLY for a message sent with one of the two toggles on; every other read-only run keeps Read,Grep,Glob;
//  - the flag travels message options -> Queen run -> dispatched items -> worker runs (also through a Request Review
//    approval) and to a pinned Direct model;
//  - writable runs are unchanged (they already carry the CLI's full default tool set).
import { test, after, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { StateStore } from "../server/state_store.mjs";
import { buildClaudeArgs, CLAUDE_READONLY_TOOLS, CLAUDE_WEB_TOOLS } from "../server/runners.mjs";
import { Orchestrator } from "../server/orchestrator.mjs";
import { buildRouterState } from "../server/router.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v1214-"));
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ } });
let n = 0;
const tmp = (name) => { const d = path.join(tmpRoot, `${name}-${++n}`); fs.mkdirSync(d, { recursive: true }); return d; };

const PROVIDERS = () => ({
  fable: { id: "fable", label: "Queen Bee · Fable 5.2 High", cli: "claude", runner: "claude", model: "claude-fable-5-2", effort: "high", tier: "flagship", capabilities: ["queen", "plan", "review"], queenOnly: true, readOnly: true, defaultPrio: "burn", available: true, binPath: "claude" },
  claude: { id: "claude", label: "Claude CLI · Opus 5.5", cli: "claude", runner: "claude", model: "claude-opus-5-5", tier: "flagship", capabilities: ["code", "review", "read_heavy", "web_research", "summarize"], defaultPrio: "burn", available: true, binPath: "claude" },
});
const reply = (t, dispatch = []) => `REPLY_TO_USER:\n${t}\nDISPATCH_PLAN:\n\`\`\`json\n${JSON.stringify(dispatch)}\n\`\`\``;

/** Orchestrator with a real StateStore and a fake runner that records what each run was started with. */
function makeOrch({ respond } = {}) {
  const dir = tmp("orch");
  const store = new StateStore({ dataDir: path.join(dir, "state"), swarmStatePath: path.join(dir, "board.json") });
  const calls = [];
  const runners = {
    startRun(opts) {
      const call = { providerId: opts.provider.id, readOnly: opts.readOnly, web: opts.web, hasWebKey: "web" in opts, prompt: opts.prompt };
      calls.push(call);
      const i = calls.length;
      return { runId: `run_${i}`, pid: 1000 + i, promise: Promise.resolve().then(() => respond(call, i)) };
    },
    stopRun: async () => ({ ok: true }),
  };
  const providers = PROVIDERS();
  const orch = new Orchestrator({
    store, runners, emit: () => {}, launchStaggerMs: 0, guardRetryMs: 10,
    getRouterState: async () => buildRouterState({ providers, priorities: store.state.priorities, order: Object.keys(providers), protocol: store.getProtocol() }),
  });
  const thread = (dm = null) => { const t = store.addThread({ title: "t" }); if (dm) store.patchThread(t.id, { directModel: dm }); return t.id; };
  const send = async (tid, text, options = {}) => { store.addMessage(tid, { role: "user", text }); return orch.handleMessage(tid, text, options); };
  return { store, orch, calls, thread, send };
}
const ok = (text) => ({ ok: true, code: 0, text, steps: [] });

describe("v1.2.14 Claude launch args: web tools only on request", () => {
  const tools = (o) => { const a = buildClaudeArgs({ model: "m", mcpConfig: null, disallowMcp: [], ...o }); const i = a.indexOf("--tools"); return i < 0 ? null : a[i + 1]; };
  test("read-only run: Read,Grep,Glob by default, plus WebSearch,WebFetch with web: true", () => {
    assert.equal(CLAUDE_READONLY_TOOLS, "Read,Grep,Glob"); assert.equal(CLAUDE_WEB_TOOLS, "WebSearch,WebFetch");
    assert.equal(tools({ readOnly: true }), "Read,Grep,Glob");
    assert.equal(tools({ readOnly: true, web: false }), "Read,Grep,Glob");
    assert.equal(tools({ readOnly: true, web: "yes" }), "Read,Grep,Glob", "only a real boolean true switches it on");
    assert.equal(tools({ readOnly: true, web: true }), "Read,Grep,Glob,WebSearch,WebFetch");
  });
  test("a web-enabled read-only run is still read-only: no edit / shell tools, no MCP servers, no skip-permissions flag", () => {
    const a = buildClaudeArgs({ model: "m", readOnly: true, web: true, mcpConfig: "unused.json", disallowMcp: [] });
    assert.ok(a.includes("--strict-mcp-config"));
    assert.ok(!a.includes("--dangerously-skip-permissions"));
    assert.doesNotMatch(a[a.indexOf("--tools") + 1], /Bash|Edit|Write/);
  });
  test("writable runs are unchanged (no --tools: the CLI's full default set already has the web tools)", () => {
    assert.equal(tools({ readOnly: false, web: true }), null);
    assert.deepEqual(buildClaudeArgs({ model: "m", readOnly: false, web: true, mcpConfig: null, disallowMcp: [] }), buildClaudeArgs({ model: "m", readOnly: false, mcpConfig: null, disallowMcp: [] }));
  });
});

describe("v1.2.14 orchestrator: the toggle reaches the Queen, her bees and Direct chats", () => {
  test("no toggle: no run is started with web access", async () => {
    const o = makeOrch({ respond: async () => ok(reply("plain answer")) });
    await o.send(o.thread(), "what does this function do?");
    assert.equal(o.calls.length, 1); assert.equal(o.calls[0].providerId, "fable");
    assert.equal(o.calls[0].hasWebKey, false, "the run options are exactly as before");
  });
  test("🌐 Web search: the Queen run gets web access and is told she has the tools", async () => {
    const o = makeOrch({ respond: async () => ok(reply("answer from the web")) });
    await o.send(o.thread(), "what changed in the latest release?", { webSearch: true });
    assert.equal(o.calls[0].providerId, "fable"); assert.equal(o.calls[0].readOnly, true); assert.equal(o.calls[0].web, true);
    assert.match(o.calls[0].prompt, /Web access is ON for this message\. If you have the WebSearch and WebFetch tools, use them yourself/);
  });
  test("🌐 Web search: bees the Queen dispatches for that message get it too; her review run does not", async () => {
    const o = makeOrch({ respond: async (call, i) => ok(i === 1 ? reply("sending a researcher", [{ task: "look it up", taskType: "web_research", provider: "claude", readOnly: true }]) : i === 2 ? "found it" : reply("reviewed")) });
    await o.send(o.thread(), "research this", { webSearch: true });
    const worker = o.calls.find((c) => c.providerId === "claude");
    assert.ok(worker, "a worker ran"); assert.equal(worker.readOnly, true); assert.equal(worker.web, true);
    assert.match(worker.prompt, /Use web search where available/);
    const review = o.calls[o.calls.length - 1];
    assert.equal(review.providerId, "fable"); assert.equal(review.hasWebKey, false, "the review turn stays without web tools");
  });
  test("🔬 Deep research alone also switches web access on (read-only research needs sources)", async () => {
    const o = makeOrch({ respond: async () => ok(reply("synthesis")) });
    await o.send(o.thread(), "compare the options", { deepResearch: true });
    assert.equal(o.calls[0].web, true); assert.equal(o.calls[0].readOnly, true);
  });
  test("Request Review: the flag survives the approval step", async () => {
    const o = makeOrch({ respond: async (call, i) => ok(i === 1 ? reply("plan", [{ task: "look it up", taskType: "web_research", provider: "claude", readOnly: true }]) : i === 2 ? "found it" : reply("reviewed")) });
    const tid = o.thread(); o.store.setPermission(tid, "review");
    await o.send(tid, "research this", { webSearch: true });
    const plan = o.store.getThread(tid).pendingApproval;
    assert.ok(plan, "paused for approval"); assert.equal(plan.items[0].web, true);
    await o.orch.decide(tid, "approve", plan.id);
    assert.equal(o.calls.find((c) => c.providerId === "claude")?.web, true);
  });
  test("a pinned Direct model: web access with the toggle, none without", async () => {
    const o = makeOrch({ respond: async () => ok("direct answer") });
    const tid = o.thread({ providerId: "claude", model: "claude-opus-5-5", label: "Opus 5.5", effort: "medium" });
    await o.send(tid, "hello");
    assert.equal(o.calls[0].providerId, "claude"); assert.notEqual(o.calls[0].web, true);
    await o.send(tid, "look this up", { webSearch: true });
    assert.equal(o.calls[1].web, true);
  });
});

describe("v1.2.14 static wiring", () => {
  test("startRun hands web to the Claude arg builder only; the message route still forwards both toggles", () => {
    const r = read("server", "runners.mjs");
    assert.match(r, /case "claude": args = buildClaudeArgs\(\{ model, effort, readOnly, resume, addDirs, web: web === true, cwd, configDir \}\);/); // v1.2.33: inside buildRunInvocation
    assert.equal((r.match(/web: web === true/g) || []).length, 1, "no other runner is touched");
    assert.match(read("server", "index.mjs"), /options: \{ webSearch: body\.webSearch === true, deepResearch: body\.deepResearch === true,/);
  });
});

describe("v1.2.14 release hygiene", () => {
  test("version synced everywhere + CHANGELOG entry + suite wired into npm test", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
    assert.match(pkg.scripts.test, /tests\/v1214_web_access\.test\.mjs/);
    assert.match(JSON.parse(read("src-tauri", "tauri.conf.json")).version, /^\d+\.\d+\.\d+$/);
    assert.match(read("src-tauri", "Cargo.toml"), /^version = "\d+\.\d+\.\d+"$/m);
    assert.match(read("CHANGELOG.md"), /^## v1\.2\.14/m);
    assert.equal(Object.keys(pkg.dependencies || {}).length, 0, "still zero npm dependencies");
  });
});
