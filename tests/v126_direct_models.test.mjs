// v1.2.6 Direct Per-Thread CLI + Model Selection: per-CLI model catalog (strictly validated ids), thread.directModel
// (PATCH /api/threads/:id, persisted, backward compatible), Direct model chat routing (zero Queen calls, SAVE
// overridden, role "direct" bee, permissions / END NOW / guards / FIFO queue / checkpoints / usage / --resume), the
// hand-back to Queen Bee, one-shot slash overrides, and the grouped CLI -> Models picker UI. No personal data anywhere.
import { test, after, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { startServer } from "../server/index.mjs";
import { StateStore, normalizeDirectModel, directSessionKey, DIRECT_SESSION_RUNNERS } from "../server/state_store.mjs";
import { CLI_MODELS, MODEL_ID_RE, isValidModelId, buildModelCatalog, findCatalogModel, canonicalDirectModel } from "../server/discovery.mjs";
import { startRun, buildClaudeArgs, buildAgyArgs, buildCodexArgs, buildCopilotArgs, EMPTY_MCP_CONFIG, NO_EFFORT } from "../server/runners.mjs";
import { Orchestrator } from "../server/orchestrator.mjs";
import { buildRouterState } from "../server/router.mjs";
import { beesHtml, beeSections, directTagHtml, modelLabel, beeDisplayName } from "../web/bees_panel.js";
import { pickerGroups, isPinnedModel, catalogEntry, directModelPick, steerableBees, modelPillLabel, QUEEN_OPTION, EFFORT_LABELS, EFFORT_BY_CMD } from "../web/composer_menu.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v126-"));
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ } });
let n = 0;
const tmp = (name) => { const d = path.join(tmpRoot, `${name}-${++n}`); fs.mkdirSync(d, { recursive: true }); return d; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, { timeout = 8000, step = 10, what = "condition" } = {}) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeout) throw new Error(`timed out waiting for ${what}`);
    await sleep(step);
  }
}
const reply = (t) => `REPLY_TO_USER:\n${t}\nDISPATCH_PLAN:\n[]`;

/** Fake discovery providers (catalog shape) — every runner kind, plus a local server with good and bad model names. */
const PROVIDERS = () => ({
  fable: { id: "fable", label: "Queen Bee · Fable 5.2 High", cli: "claude", runner: "claude", model: "claude-fable-5-2", effort: "high", tier: "flagship", capabilities: ["queen", "plan", "review"], queenOnly: true, readOnly: true, defaultPrio: "burn", available: true, binPath: "claude" },
  claude: { id: "claude", label: "Claude CLI · Opus 5.5", cli: "claude", runner: "claude", model: "claude-opus-5-5", tier: "flagship", capabilities: ["code", "review", "read_heavy", "summarize"], defaultPrio: "save", available: true, binPath: "claude" },
  codex: { id: "codex", label: "Codex CLI · Astra 6.2", cli: "codex", runner: "codex", model: "gpt-6.2-astra", tier: "flagship", capabilities: ["code", "review", "read_heavy", "summarize"], defaultPrio: "burn", available: true, binPath: "codex" },
  gclaude: { id: "gclaude", label: "Google Claude · Opus 5.5 (agy)", cli: "agy", runner: "agy", model: "claude-opus-5-5", tier: "flagship", capabilities: ["code", "review"], defaultPrio: "normal", available: true, binPath: "agy" },
  gemini: { id: "gemini", label: "Google Gemini · Neon 4 (agy)", cli: "agy", runner: "agy", model: "gemini-4-neon", tier: "flagship", capabilities: ["code", "review"], defaultPrio: "save", available: true, binPath: "agy" },
  copilot: { id: "copilot", label: "GitHub Copilot CLI", cli: "copilot", runner: "copilot", model: "", tier: "mid", capabilities: ["code"], defaultPrio: "normal", available: true, binPath: "copilot" },
  qwen: { id: "qwen", label: "Qwen Code CLI", cli: "qwen", runner: "qwen", model: "", tier: "budget", capabilities: ["code", "read_heavy"], defaultPrio: "burn", available: false, binPath: null },
  ollama: { id: "ollama", label: "Ollama (local)", local: "ollama", runner: "local", tier: "local", model: "llama-demo:7b", localKind: "ollama", baseUrl: "http://127.0.0.1:11434", capabilities: ["read_heavy", "code"], defaultPrio: "burn", available: true, models: ["llama-demo:7b", "qwen-demo:0.5b", "-evil", "bad name", "llama-demo:7b"] },
});

// ================================================================================== 1. catalog + validation
describe("1. per-CLI model catalog & strict model-id validation", () => {
  test("CLI_MODELS lists the exact v1.2.6 models per CLI (friendly names, exact CLI ids, effort support)", () => {
    const ids = (cli) => CLI_MODELS[cli].models.map((m) => [m.label, m.providerId, m.model]);
    assert.deepEqual(ids("claude"), [["Fable 5.2", "claude", "claude-fable-5-2"], ["Opus 5.6", "claude", "claude-opus-5-6"], ["Opus 5.5", "claude", "claude-opus-5-5"], ["Sonnet 5.5", "claude", "claude-sonnet-5-5"], ["Haiku 4.5", "claude", "claude-haiku-4-5"]]);
    assert.deepEqual(ids("codex"), [["GPT-6.3 Astra", "codex", "gpt-6.3-astra"], ["GPT-6.2 Astra", "codex", "gpt-6.2-astra"], ["GPT-6.2 Sol", "codex", "gpt-6.2-sol"], ["GPT-5.4", "codex", "gpt-5.4"], ["o4-mini", "codex", "o4-mini"]]);
    assert.deepEqual(ids("agy"), [["Claude Opus 5.6", "gclaude", "claude-opus-5-6"], ["Claude Opus 5.5", "gclaude", "claude-opus-5-5"], ["Claude Sonnet 5.5", "gclaude", "claude-sonnet-5-5"], ["Gemini 4 Neon", "gemini", "gemini-4-neon"], ["Gemini 4 Carbon", "gemini", "gemini-4-carbon"], ["Gemini 4 Hydrogen", "gemini", "gemini-4-hydrogen"]]);
    assert.equal(CLI_MODELS.copilot.models[0].model, "", "Copilot default = no --model flag");
    assert.ok(CLI_MODELS.copilot.models.some((m) => m.model === "claude-sonnet-5.5"), "Copilot uses its own dotted ids");
    assert.deepEqual(CLI_MODELS.qwen.models.map((m) => m.model), ["", "qwen3-coder-plus", "qwen3-coder-flash"]);
    assert.deepEqual(CLI_MODELS.aider.models.map((m) => m.model), [""]);
    assert.deepEqual(CLI_MODELS.opencode.models.map((m) => m.model), [""]);
    // effort support: Haiku has none; agy Claude / Carbon stop at High (no XHigh model id exists); Neon / Hydrogen go to XHigh
    const eff = (cli, model) => CLI_MODELS[cli].models.find((m) => m.model === model).efforts;
    assert.deepEqual(eff("claude", "claude-haiku-4-5"), []);
    assert.deepEqual(eff("claude", "claude-sonnet-5-5"), ["low", "medium", "high", "xhigh"]);
    assert.deepEqual(eff("agy", "gemini-4-carbon"), ["low", "medium", "high"]);
    assert.deepEqual(eff("agy", "claude-sonnet-5-5"), ["low", "medium", "high"]);
    assert.deepEqual(eff("agy", "gemini-4-hydrogen"), ["low", "medium", "high", "xhigh"]);
    for (const g of Object.values(CLI_MODELS)) for (const m of g.models) assert.ok(m.model === "" || isValidModelId(m.model), m.model);
  });

  test("isValidModelId: allow-list + no leading '-' (flag injection refused)", () => {
    for (const ok of ["claude-sonnet-5-5", "gpt-6.2-astra", "llama-demo:7b", "hf.co/org/model:Q4_K_M", "org/model@rev", "o4-mini"]) assert.ok(isValidModelId(ok), ok);
    for (const bad of ["-evil", "--dangerously-skip-permissions", "-m", "", "a b", "x;rm", "x&y", "x|y", "x$y", "x`y", "x\ny", "é", "a".repeat(121), null, 42, undefined]) assert.equal(isValidModelId(bad), false, String(bad));
    assert.equal(MODEL_ID_RE.source, "^[A-Za-z0-9._:@/-]{1,120}$");
  });

  test("buildModelCatalog: installed CLIs grouped, every live local model listed, bad local names dropped", () => {
    const cat = buildModelCatalog(PROVIDERS());
    const g = Object.fromEntries(cat.map((x) => [x.cli, x]));
    assert.deepEqual(Object.keys(g), ["claude", "codex", "agy", "copilot", "qwen", "ollama"], "aider / opencode not in discovery -> no group");
    assert.equal(g.claude.icon, "claude"); assert.equal(g.agy.icon, "antigravity"); assert.equal(g.ollama.icon, "local");
    assert.equal(g.qwen.available, false, "uninstalled CLI is listed but unavailable");
    assert.deepEqual(g.ollama.models.map((m) => m.model), ["llama-demo:7b", "qwen-demo:0.5b"], "duplicates + '-evil' + 'bad name' dropped");
    assert.equal(g.ollama.models[0].key, "ollama::llama-demo:7b");
    for (const grp of cat) for (const m of grp.models) {
      assert.deepEqual(Object.keys(m).sort(), ["available", "defaultEffort", "efforts", "key", "label", "model", "providerId"]);
      assert.ok(Array.isArray(m.efforts));
    }
    assert.equal(findCatalogModel(cat, { providerId: "gemini", model: "gemini-4-carbon" }).label, "Gemini 4 Carbon");
    assert.equal(findCatalogModel(cat, { providerId: "claude", model: "gpt-5.4" }), null, "a model only matches its own CLI");
    // disabled provider -> unavailable
    const p = PROVIDERS(); p.codex.enabled = false;
    assert.equal(buildModelCatalog(p).find((x) => x.cli === "codex").available, false);
  });

  test("canonicalDirectModel: catalog label, effort clamped / validated, injection + unknown ids refused", () => {
    const cat = buildModelCatalog(PROVIDERS());
    assert.deepEqual(canonicalDirectModel({ providerId: "claude", model: "claude-sonnet-5-5", effort: "medium", label: "<b>x</b>" }, cat), { providerId: "claude", model: "claude-sonnet-5-5", label: "Sonnet 5.5", effort: "medium" });
    assert.deepEqual(canonicalDirectModel({ providerId: "claude", model: "claude-fable-5-2" }, cat), { providerId: "claude", model: "claude-fable-5-2", label: "Fable 5.2", effort: "high" }, "default effort");
    assert.equal(canonicalDirectModel({ providerId: "claude", model: "claude-haiku-4-5", effort: "high" }, cat).effort, null, "no effort control -> null");
    assert.equal(canonicalDirectModel({ providerId: "copilot", model: "" }, cat).label, "Copilot (default)");
    assert.equal(canonicalDirectModel({ providerId: "ollama", model: "qwen-demo:0.5b" }, cat).label, "qwen-demo:0.5b");
    assert.equal(canonicalDirectModel(null, cat), null);
    const bad = (dm, re) => assert.throws(() => canonicalDirectModel(dm, cat), (e) => e.status === 400 && re.test(e.message), JSON.stringify(dm));
    bad({ providerId: "claude", model: "-evil" }, /invalid model id/);
    bad({ providerId: "claude", model: "--dangerously-skip-permissions" }, /invalid model id/);
    bad({ providerId: "ollama", model: "-evil" }, /invalid model id/);
    bad({ providerId: "claude", model: "gpt-5.4" }, /unknown model/);
    bad({ providerId: "nope", model: "x" }, /unknown model/);
    bad({ providerId: "gemini", model: "gemini-4-carbon", effort: "xhigh" }, /effort must be one of low, medium, high/);
    bad({ providerId: "claude", model: "claude-opus-5-5", effort: "max" }, /effort/);
    bad("claude", /directModel must be/); bad([1], /directModel must be/);
  });

  test("normalizeDirectModel (state.json shape guard)", () => {
    assert.equal(normalizeDirectModel(null), null); assert.equal(normalizeDirectModel(undefined), null);
    assert.deepEqual(normalizeDirectModel({ providerId: "local:lab", model: "m:1", label: "M\n1", effort: null }), { providerId: "local:lab", model: "m:1", label: "M 1", effort: null });
    for (const v of [{ providerId: "claude", model: "-evil" }, { providerId: "-x", model: "a" }, { providerId: "claude", model: "a", effort: "turbo" }, "x", [], { providerId: "claude", model: "a b" }]) assert.throws(() => normalizeDirectModel(v), JSON.stringify(v));
    assert.equal(directSessionKey("claude"), "direct:claude"); assert.equal(directSessionKey("copilot"), null);
    assert.deepEqual([...DIRECT_SESSION_RUNNERS], ["claude", "codex", "agy"]);
  });

  test("runners accept an explicit validated model override and pass it with each CLI's own flag", () => {
    assert.throws(() => startRun({ provider: { id: "claude", runner: "claude", binPath: "claude" }, prompt: "x", model: "-evil" }), /invalid model id/);
    assert.throws(() => startRun({ provider: { id: "codex", runner: "codex", binPath: "codex" }, prompt: "x", model: "--yolo" }), /invalid model id/);
    assert.throws(() => startRun({ provider: { id: "ollama", runner: "local", baseUrl: "http://127.0.0.1:1" }, prompt: "x", model: "-evil" }), /invalid model id/);
    const c = buildClaudeArgs({ model: "claude-sonnet-5-5", effort: "medium", readOnly: false, mcpConfig: null, disallowMcp: [] });
    assert.deepEqual(c.slice(c.indexOf("--model"), c.indexOf("--model") + 4), ["--model", "claude-sonnet-5-5", "--effort", "medium"]);
    const h = buildClaudeArgs({ model: "claude-haiku-4-5", effort: NO_EFFORT, readOnly: false, mcpConfig: null, disallowMcp: [] });
    assert.ok(!h.includes("--effort"), "Haiku: no --effort flag at all");
    const a = buildAgyArgs({ prompt: "p", model: "claude-sonnet-5-5", effort: "xhigh" });
    assert.equal(a[a.indexOf("--model") + 1], "claude-sonnet-5-5-high", "agy effort suffix, Claude capped at High");
    const hy = buildAgyArgs({ prompt: "p", model: "gemini-4-hydrogen", effort: "xhigh" });
    assert.equal(hy[hy.indexOf("--model") + 1], "gemini-4-hydrogen-xhigh");
    const x = buildCodexArgs({ model: "o4-mini", effort: "low" });
    assert.equal(x[x.indexOf("-m") + 1], "o4-mini");
    assert.deepEqual(buildCopilotArgs({ prompt: "p", model: "claude-sonnet-5.5", readOnly: true }), ["-p", "p", "--model", "claude-sonnet-5.5", "--deny-tool=shell", "--deny-tool=write"]); // v1.2.33: read-only denies shell + write
    assert.ok(!buildCopilotArgs({ prompt: "p", model: "" }).includes("--model"), "Copilot default -> no --model");
  });
});

// ================================================================================== 2. server: PATCH + persistence
const TOKEN = "v126-direct-models-test-token";
/** Test server with fake discovery / telemetry / hardware and a scriptable runner. */
async function makeServer({ startRun: sr, killAll = async () => [], providers = PROVIDERS(), dataDir = null } = {}) {
  const root = tmp("srv");
  const app = await startServer({
    port: 0, dataDir: dataDir || path.join(root, "state"), swarmStatePath: path.join(root, "board.json"), homeDir: root,
    accessToken: TOKEN, startScheduler: false,
    telemetryPaths: Object.fromEntries(["claudeRl", "fableRl", "codexRl", "codexSessions", "ownClaudeRl", "ownFableRl"].map((k) => [k, path.join(root, "no-telemetry", k)])),
    guardOptions: { launchStaggerMs: 0 },
    discover: async () => ({ clis: {}, local: {}, providers }),
    agyRunner: async () => ({ ok: false, providers: {}, buckets: {} }),
    hardwareOptions: { probe: async () => ({}), freemem: () => 32 * 1024 ** 3, gpuLiveProbe: async () => null },
    runners: { startRun: sr || (() => ({ runId: "r", pid: 1, promise: Promise.resolve({ ok: true, text: "x", steps: [] }) })), stopRun: async () => ({ ok: true }), killAll },
  });
  const req = (url, body, { method, contentType = "application/json" } = {}) => fetch(app.url + url, {
    method: method || (body === undefined ? "GET" : "POST"),
    headers: { "x-hivemind-token": TOKEN, ...(body === undefined || !contentType ? {} : { "content-type": contentType }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const json = async (r) => ({ status: r.status, body: await r.json() });
  const post = async (url, body) => { const r = await json(await req(url, body)); assert.ok(r.status < 300, `${url} -> ${r.status} ${JSON.stringify(r.body)}`); return r.body; };
  const patch = async (url, body, opts = {}) => json(await req(url, body, { method: "PATCH", ...opts }));
  const get = async (url) => (await json(await req(url))).body;
  return { app, root, req, post, patch, get, close: () => app.close() };
}

describe("2. PATCH /api/threads/:id sets / clears thread.directModel (validated, persisted, backward compatible)", () => {
  test("new thread = Queen Bee; /api/state exposes modelCatalog; PATCH set / invalid / clear; persists across reload", async () => {
    const dataDir = path.join(tmp("persist"), "state");
    const s = await makeServer({ dataDir });
    let tid;
    try {
      const t = await s.post("/api/threads", { title: "New chat" });
      tid = t.id;
      assert.equal(t.directModel, null, "+ New -> 👑 Queen Bee");
      const st = await s.get("/api/state");
      assert.ok(Array.isArray(st.modelCatalog) && st.modelCatalog.some((g) => g.cli === "claude" && g.models.some((m) => m.model === "claude-sonnet-5-5")));
      assert.ok(st.modelCatalog.find((g) => g.cli === "ollama").models.length === 2, "live local models");
      const prov = await s.get("/api/providers");
      assert.ok(Array.isArray(prov.modelCatalog) && prov.modelCatalog.length === st.modelCatalog.length);

      const ok = await s.patch(`/api/threads/${tid}`, { directModel: { providerId: "claude", model: "claude-sonnet-5-5", effort: "medium" } });
      assert.equal(ok.status, 200);
      assert.deepEqual(ok.body.directModel, { providerId: "claude", model: "claude-sonnet-5-5", label: "Sonnet 5.5", effort: "medium" });
      for (const [body, re] of [
        [{ directModel: { providerId: "claude", model: "-evil" } }, /invalid model id/],
        [{ directModel: { providerId: "codex", model: "--config=x" } }, /invalid model id/],
        [{ directModel: { providerId: "claude", model: "gpt-5.4" } }, /unknown model/],
        [{ directModel: { providerId: "gemini", model: "gemini-4-carbon", effort: "xhigh" } }, /effort/],
        [{ directModel: "claude" }, /directModel must be/],
      ]) {
        const r = await s.patch(`/api/threads/${tid}`, body);
        assert.equal(r.status, 400, JSON.stringify(body)); assert.match(r.body.error, re);
      }
      assert.equal((await s.patch(`/api/threads/${tid}`, { directModel: null }, { contentType: null })).status, 415, "PATCH needs a JSON body (CSRF guard)");
      assert.equal((await s.patch("/api/threads/thr_missing", { directModel: null })).status, 404);
      assert.equal(s.app.store.getThread(tid).directModel.model, "claude-sonnet-5-5", "invalid PATCHes changed nothing");
      // the legacy POST /update route validates the same way
      const legacy = await s.req(`/api/threads/${tid}/update`, { directModel: { providerId: "claude", model: "-evil" } });
      assert.equal(legacy.status, 400);
    } finally { await s.close(); }
    // reload: persisted in state.json
    const store = new StateStore({ dataDir, swarmStatePath: path.join(tmpRoot, "no-board.json") });
    assert.deepEqual(store.getThread(tid).directModel, { providerId: "claude", model: "claude-sonnet-5-5", label: "Sonnet 5.5", effort: "medium" });
    const s2 = await makeServer({ dataDir });
    try {
      const cleared = await s2.patch(`/api/threads/${tid}`, { directModel: null });
      assert.equal(cleared.status, 200); assert.equal(cleared.body.directModel, null, "back to 👑 Queen Bee");
    } finally { await s2.close(); }
    assert.equal(new StateStore({ dataDir, swarmStatePath: path.join(tmpRoot, "no-board.json") }).getThread(tid).directModel, null);
  });

  test("old threads (no field) load as Queen Bee; a damaged value falls back to Queen Bee; fork keeps the pin; imports start on Queen", () => {
    const dataDir = tmp("legacy");
    const now = Date.now();
    fs.writeFileSync(path.join(dataDir, "state.json"), JSON.stringify({ importSchema: 99, threads: [
      { id: "thr_old", title: "old", createdAt: now, updatedAt: now },
      { id: "thr_bad", title: "bad", createdAt: now, updatedAt: now, directModel: { providerId: "claude", model: "-evil" } },
      { id: "thr_pin", title: "pin", createdAt: now, updatedAt: now, directModel: { providerId: "codex", model: "gpt-5.4", label: "GPT-5.4", effort: "high" } },
    ], messages: { thr_old: [], thr_bad: [], thr_pin: [{ id: "m1", role: "user", text: "hi", at: now }] } }));
    const store = new StateStore({ dataDir, swarmStatePath: path.join(dataDir, "board.json") });
    assert.equal(store.getThread("thr_old").directModel, null);
    assert.equal(store.getThread("thr_bad").directModel, null);
    assert.equal(store.getThread("thr_pin").directModel.model, "gpt-5.4");
    assert.equal(store.forkThread("thr_pin").directModel.model, "gpt-5.4");
    const imp = store.importThread({ title: "Imported", importedFrom: "claude", importedKey: "claude:abc", resumeSessionId: "sess-1234", messages: [] });
    assert.equal((imp.thread || imp).directModel ?? null, null);
    // patchThread validates the shape too (directModel alone is a valid patch)
    assert.throws(() => store.patchThread("thr_old", { directModel: { providerId: "claude", model: "-x" } }), /model is invalid/);
    assert.equal(store.patchThread("thr_old", { directModel: { providerId: "claude", model: "claude-opus-5-5", effort: "low" } }).directModel.label, "claude-opus-5-5");
    // direct session keys are their own slots next to the Queen's
    store.setCliSession("thr_old", "claude", "queen-sess-1");
    store.setCliSession("thr_old", "direct:claude", "direct-sess-1");
    assert.equal(store.setCliSession("thr_old", "direct:copilot", "x-sess-1"), null, "unknown key refused");
    assert.deepEqual(store.getThread("thr_old").cliSessions, { claude: "queen-sess-1", "direct:claude": "direct-sess-1" });
    assert.equal(store.cliSessionFor("thr_old", "direct:claude"), "direct-sess-1");
    assert.equal(store.cliSessionFor("thr_old", "direct:codex"), null);
  });
});

// ================================================================================== 3. orchestrator: direct routing
/**
 * Orchestrator with a real StateStore and a scriptable fake runner. respond(call, i) -> runner result (or a promise).
 * Every call records { providerId, model, effort, readOnly, resume, prompt, cwd }.
 */
function makeOrch({ respond, providers = PROVIDERS(), checkGuards = null, checkpoints = null } = {}) {
  const dir = tmp("orch");
  const store = new StateStore({ dataDir: path.join(dir, "state"), swarmStatePath: path.join(dir, "board.json") });
  const calls = []; const events = [];
  const runners = {
    startRun(opts) {
      const call = { providerId: opts.provider.id, model: opts.model, effort: opts.effort, readOnly: opts.readOnly, resume: opts.resume || null, prompt: opts.prompt, cwd: opts.cwd };
      calls.push(call);
      const i = calls.length;
      return { runId: `run_${i}`, pid: 1000 + i, promise: Promise.resolve().then(() => respond(call, i)) };
    },
    stopRun: async () => ({ ok: true }),
  };
  const orch = new Orchestrator({
    store, runners, emit: (type, data) => events.push({ type, ...data }), launchStaggerMs: 0, guardRetryMs: 10, checkGuards, checkpoints,
    getRouterState: async () => buildRouterState({ providers, priorities: store.state.priorities, order: Object.keys(providers), protocol: store.getProtocol() }),
  });
  const thread = (dm = null) => { const t = store.addThread({ title: "t" }); if (dm) store.patchThread(t.id, { directModel: dm }); return t.id; };
  const send = async (tid, text, options = {}) => { store.addMessage(tid, { role: "user", text }); return orch.handleMessage(tid, text, options); };
  return { store, orch, calls, events, thread, send, dir };
}
const SONNET = { providerId: "claude", model: "claude-sonnet-5-5", label: "Sonnet 5.5", effort: "medium" };
const ASTRA = { providerId: "codex", model: "gpt-6.2-astra", label: "GPT-6.2 Astra", effort: "high" };
const okRun = (text, extra = {}) => ({ ok: true, code: 0, text, steps: [{ type: "tool", name: "Read", detail: "a.js" }], ...extra });

describe("3. Direct model chat: exact CLI + model + effort, zero Queen calls, full Hive safety", () => {
  test("pinned Sonnet 5.5 answers directly: exact provider / model / effort, ZERO Queen calls, SAVE overridden, usage + duration", async () => {
    const o = makeOrch({ respond: async () => { await sleep(5); return okRun("direct answer", { usage: { inputTokens: 120, outputTokens: 30, cacheReadTokens: 5, cacheWriteTokens: 0, costUsd: 0.0042 }, sessionId: "sess-claude-1" }); } });
    assert.equal(buildRouterState({ providers: PROVIDERS() }).providers.claude.prio, "save", "seat is SAVE");
    const tid = o.thread(SONNET);
    const r = await o.send(tid, "hello there");
    assert.equal(r.ok, true); assert.equal(r.direct, true);
    assert.equal(o.calls.length, 1, "exactly one run");
    assert.deepEqual([o.calls[0].providerId, o.calls[0].model, o.calls[0].effort], ["claude", "claude-sonnet-5-5", "medium"]);
    assert.ok(!o.calls.some((c) => c.providerId === "fable"), "zero Queen Bee calls");
    assert.match(o.calls[0].prompt, /Direct model chat/); assert.ok(o.calls[0].prompt.trim().endsWith("hello there"));
    assert.doesNotMatch(o.calls[0].prompt, /REPLY_TO_USER|DISPATCH_PLAN/, "no Queen format");
    const msgs = o.store.getMessages(tid); const last = msgs[msgs.length - 1];
    assert.equal(last.role, "worker"); assert.equal(last.text, "direct answer");
    assert.equal(last.meta.direct, true); assert.equal(last.meta.modelLabel, "Sonnet 5.5"); assert.equal(last.meta.effort, "medium");
    assert.equal(last.meta.directSession, "direct:claude");
    assert.ok(last.meta.durationMs >= 1, "Worked for ..."); assert.equal(last.meta.steps[0].kind, "read");
    assert.deepEqual(last.usage, { inputTokens: 120, outputTokens: 30, cacheReadTokens: 5, cacheWriteTokens: 0, costUsd: 0.0042 });
    // the bee record: role "direct", finished
    const w = o.store.getWorker(last.meta.workerId);
    assert.equal(w.role, "direct"); assert.equal(w.status, "done"); assert.equal(w.task, "Direct chat · Sonnet 5.5"); assert.equal(w.modelLabel, "Sonnet 5.5"); assert.equal(w.model, "claude-sonnet-5-5");
    assert.equal(o.store.getThread(tid).directModel.model, "claude-sonnet-5-5", "pin stays after send");
  });

  test("while replying it is a visible role 'direct' bee in Buzzing Now (Direct badge, model pill, Stop); not steerable", async () => {
    let release; const gate = new Promise((r) => { release = r; });
    const o = makeOrch({ respond: async () => { await gate; return okRun("done"); } });
    const tid = o.thread(SONNET);
    const p = o.send(tid, "long task");
    const w = await waitFor(() => (o.store.state.workers || []).find((x) => x.role === "direct" && x.status === "working"), { what: "direct bee working" });
    assert.equal(w.threadId, tid); assert.equal(w.providerId, "claude"); assert.equal(w.runId, "run_1");
    const { buzzing } = beeSections(o.store.state.workers);
    assert.deepEqual(buzzing.map((x) => x.id), [w.id]);
    const html = beesHtml(o.store.state.workers, { shortName: (id) => id });
    const buzz = html.slice(html.indexOf('data-sec="buzzing"'), html.indexOf('data-sec="finished"'));
    assert.match(buzz, /class="bz-direct"[^>]*>.*Direct<\/span>/); assert.match(buzz, /Sonnet 5\.5 Med/); assert.match(buzz, /data-stop="direct_/);
    assert.match(buzz, /Direct chat · Sonnet 5\.5/);
    assert.match(buzz, /<svg class="cli-svg" data-cli="claude"/, "CLI badge");
    assert.deepEqual(steerableBees(o.store.state.workers), [], "Direct chats are not steer targets");
    await assert.rejects(o.orch.steer(w.id, { mode: "followup", text: "x" }), (e) => e.status === 409);
    // sending while busy queues (per-thread FIFO) instead of a parallel duplicate run
    const q = o.orch.submitMessage(tid, { text: "second" });
    assert.equal(q.queued, true); assert.equal(q.position, 1);
    assert.equal(o.calls.length, 1, "no parallel duplicate run");
    release(); await p;
    await waitFor(() => o.calls.length === 2 && !o.orch.isThreadBusy(tid), { what: "queued message dispatched" });
    assert.equal(o.calls[1].providerId, "claude"); assert.ok(o.calls[1].prompt.endsWith("second"));
    await waitFor(() => o.store.getMessages(tid).filter((m) => m.meta?.direct).length === 2, { what: "second reply" });
  });

  test("permissions: Read-Only / Review run read-only (Claude read-only => strict EMPTY MCP config); Turbo writes", async () => {
    const o = makeOrch({ respond: () => okRun("ok") });
    const tid = o.thread(SONNET);
    o.store.setPermission(tid, "readonly");
    await o.send(tid, "look only");
    assert.equal(o.calls[0].readOnly, true);
    assert.match(o.store.getMessages(tid).at(-1).text, /Read-Only mode active/);
    o.store.setPermission(tid, "review");
    await o.send(tid, "review mode");
    assert.equal(o.calls[1].readOnly, true);
    o.store.setPermission(tid, "turbo");
    await o.send(tid, "go");
    assert.equal(o.calls[2].readOnly, false);
    // what the real Claude runner builds for a read-only direct run: no MCP servers at all
    const args = buildClaudeArgs({ model: "claude-sonnet-5-5", effort: "medium", readOnly: true, mcpConfig: "unused.json", disallowMcp: [] });
    assert.ok(args.includes("--strict-mcp-config"));
    const cfg = args[args.indexOf("--mcp-config") + 1];
    assert.deepEqual(cfg.startsWith("{") ? JSON.parse(cfg) : JSON.parse(fs.readFileSync(cfg, "utf8")), EMPTY_MCP_CONFIG);
    assert.ok(!args.includes("--dangerously-skip-permissions"));
    // Deep research is always read-only
    await o.send(tid, "research", { deepResearch: true });
    assert.equal(o.calls[3].readOnly, true);
  });

  test("END NOW: no direct run starts; a run stopped mid-reply is recorded as stopped", async () => {
    const o = makeOrch({ respond: () => ({ ok: false, code: null, stopped: true, text: "", steps: [] }) });
    const tid = o.thread(SONNET);
    o.store.setProtocol("end_now");
    const r = await o.send(tid, "anything");
    assert.equal(r.ok, false); assert.equal(r.reason, "end_now");
    assert.equal(o.calls.length, 0, "nothing started, Queen not called either");
    assert.match(o.store.getMessages(tid).at(-1).text, /END NOW is active/);
    o.store.setProtocol("normal");
    const r2 = await o.send(tid, "again");
    assert.equal(r2.stopped, true);
    const last = o.store.getMessages(tid).at(-1);
    assert.equal(last.meta.stopped, true); assert.match(last.text, /Sonnet 5\.5 stopped/);
    assert.equal(o.store.getWorker(last.meta.workerId).status, "stopped");
  });

  test("hardware guards: a blocked direct chat waits (Queued) and starts once the guard clears", async () => {
    let n = 0;
    const o = makeOrch({ respond: () => okRun("after guard"), checkGuards: async ({ provider }) => (++n < 3 ? { ok: false, guard: "minFreeRamGb", reason: "anti-lockup: free RAM below minimum" } : { ok: true, provider }) });
    const tid = o.thread(SONNET);
    await o.send(tid, "hi");
    assert.equal(n, 3); assert.equal(o.calls.length, 1);
    assert.ok(o.events.some((e) => e.phase === "guard_wait" && e.direct === true));
  });

  test("END NOW while queued for a guard cancels the direct chat (never starts)", async () => {
    const o = makeOrch({ respond: () => okRun("never"), checkGuards: async () => ({ ok: false, guard: "maxGpuPct", reason: "GPU busy" }) });
    const tid = o.thread(SONNET);
    const p = o.send(tid, "hi");
    await waitFor(() => o.events.some((e) => e.phase === "guard_wait"), { what: "guard wait" });
    o.store.setProtocol("end_now"); o.orch.cancelQueued("protocol end_now");
    const r = await p;
    assert.equal(r.ok, false); assert.equal(o.calls.length, 0);
    assert.equal(o.store.getWorker((o.store.state.workers || []).find((w) => w.role === "direct").id).status, "blocked");
  });

  test("per-turn checkpoints / Undo: Turbo direct runs snapshot the project; read-only runs never do", async () => {
    const proj = tmp("proj");
    const cpCalls = [];
    const checkpoints = { begin: async (p) => { cpCalls.push(["begin", p]); return { p }; }, end: async (b, meta) => { cpCalls.push(["end", meta.turnIndex]); return { checkpointId: "cp_direct1", filesChanged: 2, at: Date.now() }; } };
    const o = makeOrch({ respond: () => okRun("edited two files"), checkpoints });
    const project = o.store.addProject({ name: "demo", path: proj });
    const t = o.store.addThread({ projectId: project.id, title: "t" });
    o.store.patchThread(t.id, { directModel: ASTRA });
    await o.send(t.id, "edit please");
    assert.equal(o.calls[0].cwd, path.resolve(proj)); assert.equal(o.calls[0].readOnly, false);
    assert.deepEqual(cpCalls, [["begin", path.resolve(proj)], ["end", 0]]);
    const last = o.store.getMessages(t.id).at(-1);
    assert.deepEqual(last.meta.checkpoint, { id: "cp_direct1", filesChanged: 2 });
    const cp = o.store.getThread(t.id).checkpoints.find((c) => c.checkpointId === "cp_direct1");
    assert.equal(cp.msgId, last.id, "Undo pill linked to the direct reply");
    o.store.setPermission(t.id, "readonly");
    await o.send(t.id, "read only");
    assert.equal(cpCalls.length, 2, "no checkpoint for a read-only run");
  });

  test("--resume continuity per CLI: own direct session resumed, never cross-CLI, never the Queen's", async () => {
    const o = makeOrch({ respond: (c) => okRun(`${c.providerId} reply`, { sessionId: c.providerId === "codex" ? "thread-codex-1" : c.providerId === "fable" ? "queen-sess-1" : "sess-claude-1" }) });
    const tid = o.thread(SONNET);
    o.store.setCliSession(tid, "claude", "queen-sess-0"); // an older Queen session on the same runner
    await o.send(tid, "one");
    assert.equal(o.calls[0].resume, null, "first direct turn: fresh (the Queen's claude session is never borrowed)");
    assert.equal(o.store.getThread(tid).cliSessions["direct:claude"], "sess-claude-1");
    assert.equal(o.store.getThread(tid).cliSessions.claude, "queen-sess-0", "Queen slot untouched");
    await o.send(tid, "two");
    assert.equal(o.calls[1].resume, "sess-claude-1", "same CLI -> --resume");
    assert.equal(o.calls[1].prompt.trim(), "two", "resumed: only the new message");
    // switching model on the same CLI keeps the session (Opus <-> Sonnet both live in Claude Code)
    o.store.patchThread(tid, { directModel: { ...SONNET, model: "claude-opus-5-5", label: "Opus 5.5" } });
    await o.send(tid, "three");
    assert.equal(o.calls[2].resume, "sess-claude-1"); assert.equal(o.calls[2].model, "claude-opus-5-5");
    // switch CLI: Codex never gets the Claude session id; it starts fresh with the pasted history
    o.store.patchThread(tid, { directModel: ASTRA });
    await o.send(tid, "four");
    assert.equal(o.calls[3].providerId, "codex"); assert.equal(o.calls[3].resume, null);
    assert.match(o.calls[3].prompt, /Recent thread history \(handoff\)[\s\S]*claude reply/);
    assert.equal(o.store.getThread(tid).cliSessions["direct:codex"], "thread-codex-1");
    // back to Claude: the last reply came from Codex, so Claude does not resume a session that missed those turns
    o.store.patchThread(tid, { directModel: SONNET });
    await o.send(tid, "five");
    assert.equal(o.calls[4].resume, null); assert.match(o.calls[4].prompt, /codex reply/);
  });

  test("a stale direct session falls back once to a fresh session with the handoff", async () => {
    const o = makeOrch({ respond: (c) => (c.resume ? { ok: false, code: 1, text: "", steps: [], stderr: "No conversation found with session ID" } : okRun("fresh", { sessionId: "sess-new-1" })) });
    const tid = o.thread(SONNET);
    o.store.setCliSession(tid, "direct:claude", "sess-gone-1");
    o.store.addMessage(tid, { role: "worker", text: "earlier", meta: { direct: true, directSession: "direct:claude" } });
    await o.send(tid, "hi");
    assert.deepEqual(o.calls.map((c) => c.resume), ["sess-gone-1", null]);
    assert.equal(o.store.getThread(tid).cliSessions["direct:claude"], "sess-new-1");
    assert.equal(o.store.getMessages(tid).at(-1).meta.cliSession.fallback, true);
  });

  test("imported Claude Code chat + pinned Claude model resumes the imported session", async () => {
    const o = makeOrch({ respond: () => okRun("continued", { sessionId: "imp-sess-1" }) });
    const imp = o.store.importThread({ title: "Imported", importedFrom: "claude", importedKey: "claude:k1", resumeSessionId: "imp-sess-1", messages: [{ role: "user", text: "old q" }, { role: "assistant", text: "old a" }] });
    const tid = (imp.thread || imp).id;
    o.store.patchThread(tid, { directModel: SONNET });
    await o.send(tid, "continue");
    assert.equal(o.calls[0].resume, "imp-sess-1");
  });

  test("switching back to 👑 Queen Bee: Queen runs fresh with the recent history (sees the direct replies), then resumes again", async () => {
    const o = makeOrch({ respond: (c) => (c.providerId === "fable" ? okRun(reply("Queen here"), { sessionId: "queen-sess-2" }) : okRun("SECRET-DIRECT-FACT 42", { sessionId: "sess-claude-1" })) });
    // v1.3.0 Wave 2 enforces the SAVE lock on Fast Coordinator's default claude slot (spilling routine turns to codex);
    // this test verifies Deep Queen (fable) session handoff & resume directly.
    o.store.updateSettings({ fastCoordinatorEnabled: false });
    const tid = o.thread(null);
    o.store.setCliSession(tid, "claude", "queen-sess-1"); // the Queen already had a native session on this thread
    o.store.addMessage(tid, { role: "queen", text: "earlier queen reply", meta: { providerId: "fable" } });
    o.store.patchThread(tid, { directModel: SONNET });
    await o.send(tid, "direct question");
    o.store.patchThread(tid, { directModel: null });
    const r = await o.send(tid, "what did the model say?");
    assert.equal(r.ok, true);
    const q = o.calls[1];
    assert.equal(q.providerId, "fable", "Queen Bee is back");
    assert.equal(q.resume, null, "stale Queen session not resumed");
    assert.match(q.prompt, /## Recent thread history[\s\S]*SECRET-DIRECT-FACT 42/, "Queen sees the direct turn");
    assert.equal(o.store.getThread(tid).cliSessions.claude, "queen-sess-2");
    assert.equal(o.store.getMessages(tid).at(-1).role, "queen");
    await o.send(tid, "and now?");
    assert.equal(o.calls[2].resume, "queen-sess-2", "no direct turns since -> Queen resumes her session");
  });

  test("one-shot slash override (/a) answers that message only and never clobbers thread.directModel", async () => {
    const o = makeOrch({ respond: (c) => (c.providerId === "fable" ? okRun(reply("reviewed")) : okRun(`${c.providerId} did it`)) });
    const tid = o.thread(SONNET);
    await o.send(tid, "/a fix the bug");
    const ids = o.calls.map((c) => c.providerId);
    assert.equal(ids[0], "codex", "one-shot worker"); assert.equal(o.calls[0].model, undefined, "no pinned model leaks into the one-shot");
    assert.ok(!ids.slice(0, 1).includes("claude"));
    assert.deepEqual(o.store.getThread(tid).directModel, { ...SONNET }, "pin untouched");
    const before = o.calls.length;
    await o.send(tid, "plain again");
    assert.equal(o.calls.length, before + 1);
    assert.deepEqual([o.calls.at(-1).providerId, o.calls.at(-1).model], ["claude", "claude-sonnet-5-5"], "next plain message goes direct again");
    // a one-shot effort prefix (no provider) changes the effort of this one direct message only
    await o.send(tid, "/high think hard");
    assert.equal(o.calls.at(-1).effort, "high"); assert.ok(o.calls.at(-1).prompt.endsWith("think hard"));
    assert.equal(o.store.getThread(tid).directModel.effort, "medium");
  });

  test("models without effort control pass 'none' (no --effort); local models pass the exact live model", async () => {
    const o = makeOrch({ respond: () => okRun("ok") });
    const tid = o.thread({ providerId: "claude", model: "claude-haiku-4-5", label: "Haiku 4.5", effort: null });
    await o.send(tid, "quick");
    assert.equal(o.calls[0].effort, NO_EFFORT); assert.equal(o.calls[0].model, "claude-haiku-4-5");
    const t2 = o.thread({ providerId: "ollama", model: "qwen-demo:0.5b", label: "qwen-demo:0.5b", effort: null });
    await o.send(t2, "local");
    assert.deepEqual([o.calls[1].providerId, o.calls[1].model], ["ollama", "qwen-demo:0.5b"]);
  });

  test("an uninstalled / vanished pinned model is refused with a clear message (no fallback to another CLI)", async () => {
    const o = makeOrch({ respond: () => okRun("never") });
    const t1 = o.thread({ providerId: "qwen", model: "qwen3-coder-plus", label: "Qwen3 Coder Plus", effort: null });
    const r1 = await o.send(t1, "hi");
    assert.equal(r1.ok, false); assert.match(o.store.getMessages(t1).at(-1).text, /not installed/);
    const t2 = o.thread({ providerId: "ollama", model: "gone-model:1b", label: "gone", effort: null });
    const r2 = await o.send(t2, "hi");
    assert.equal(r2.ok, false); assert.match(o.store.getMessages(t2).at(-1).text, /not available/);
    assert.equal(o.calls.length, 0);
  });

  test("Draft to notes.md uses the pinned model (exact model, read-only, zero Queen calls)", async () => {
    const proj = tmp("notes");
    const o = makeOrch({ respond: () => okRun("- structured note") });
    const project = o.store.addProject({ name: "notes", path: proj });
    const t = o.store.addThread({ projectId: project.id, title: "t" });
    o.store.patchThread(t.id, { directModel: ASTRA });
    const r = await o.orch.handleMessage(t.id, "remember to ship", { draftToNotes: true });
    assert.equal(r.ok, true);
    assert.deepEqual([o.calls[0].providerId, o.calls[0].model, o.calls[0].effort, o.calls[0].readOnly], ["codex", "gpt-6.2-astra", "high", true]);
    assert.ok(!o.calls.some((c) => c.providerId === "fable"));
    assert.match(fs.readFileSync(path.join(proj, "notes.md"), "utf8"), /structured note/);
  });
});

// ================================================================================== 3b. Queen sign-off fixes
const AIDER = { providerId: "aider", model: "", label: "Aider (default)", effort: null };
const withGeneric = () => ({ ...PROVIDERS(), aider: { id: "aider", label: "Aider", cli: "aider", runner: "generic", model: "", tier: "mid", capabilities: ["code"], defaultPrio: "normal", available: true, binPath: "aider" } });
const queenOrWorker = (call) => (call.providerId === "fable" ? { ok: true, code: 0, text: reply("queen here"), steps: [] } : okRun("worker ok"));

describe("3b. v1.2.6 sign-off: read-only generic CLIs, scheduled runs, no-effort drafts, hand-off, catalog ids", () => {
  test("Aider / OpenCode (generic runner) are refused in Read-Only / Request Review: blocked bee, clear reply, never launched", async () => {
    const o = makeOrch({ respond: () => okRun("edited files"), providers: withGeneric() });
    for (const mode of ["readonly", "review"]) {
      const tid = o.thread(AIDER);
      o.store.setPermission(tid, mode);
      const r = await o.send(tid, "change things");
      assert.equal(r.ok, false); assert.equal(r.reason, "readonly_unsupported");
      const last = o.store.getMessages(tid).at(-1);
      assert.equal(last.role, "system");
      assert.match(last.text, /does not support Read-Only \/ Request Review/); assert.match(last.text, /Turbo/);
      const bee = (o.store.state.workers || []).filter((w) => w.threadId === tid && w.role === "direct").at(-1);
      assert.equal(bee.status, "blocked");
    }
    // Deep research forces read-only even in Turbo -> also refused
    const t2 = o.thread(AIDER); o.store.setPermission(t2, "turbo");
    assert.equal((await o.send(t2, "research", { deepResearch: true })).reason, "readonly_unsupported");
    assert.equal(o.calls.length, 0, "the generic CLI never started");
    // Turbo is fine
    const r = await o.send(t2, "go");
    assert.equal(r.ok, true); assert.equal(o.calls[0].providerId, "aider"); assert.equal(o.calls[0].readOnly, false);
  });

  test("scheduled runs on a pinned thread always take the Hive path (Queen + SAVE lock), never the direct model", async () => {
    const o = makeOrch({ respond: queenOrWorker });
    o.store.updateSettings({ fastCoordinatorEnabled: false });
    const tid = o.thread(SONNET); // claude seat is SAVE
    o.store.setPermission(tid, "turbo");
    const r = await o.send(tid, "nightly task", { scheduled: true });
    assert.notEqual(r?.direct, true, "not a direct run");
    assert.ok(o.calls.some((c) => c.providerId === "fable"), "Queen Bee handled it");
    assert.ok(!o.calls.some((c) => c.providerId === "claude"), "the SAVE-locked pinned seat was never launched");
    assert.ok(!(o.store.state.workers || []).some((w) => w.role === "direct"), "no direct bee");
    assert.equal(o.store.getThread(tid).directModel.model, "claude-sonnet-5-5", "pin untouched");
  });

  test("notes.md hand-off (forceQueen) reaches Queen Bee even on a pinned thread", async () => {
    const o = makeOrch({ respond: queenOrWorker });
    const tid = o.thread(SONNET);
    const r = await o.send(tid, "here are my notes", { forceQueen: true });
    assert.notEqual(r?.direct, true);
    assert.equal(o.calls[0].providerId, "fable");
    assert.match(read("server", "index.mjs"), /handoff \? \{ forceQueen: true \}/);
  });

  test("Draft to notes.md with a pinned no-effort model passes no effort flag; effort models keep a supported effort", async () => {
    const proj = tmp("notes-eff");
    const o = makeOrch({ respond: () => okRun("- note") });
    const project = o.store.addProject({ name: "n", path: proj });
    const t = o.store.addThread({ projectId: project.id, title: "t" });
    o.store.patchThread(t.id, { directModel: { providerId: "claude", model: "claude-haiku-4-5", label: "Haiku 4.5", effort: null } });
    assert.equal((await o.orch.handleMessage(t.id, "haiku note", { draftToNotes: true })).ok, true);
    assert.equal(o.calls[0].effort, NO_EFFORT); assert.equal(o.calls[0].model, "claude-haiku-4-5");
    o.store.patchThread(t.id, { directModel: SONNET });
    await o.orch.handleMessage(t.id, "sonnet note", { draftToNotes: true });
    assert.equal(o.calls[1].effort, "medium");
    // a generic (no read-only) CLI never drafts
    const o2 = makeOrch({ respond: () => okRun("x"), providers: withGeneric() });
    const p2 = o2.store.addProject({ name: "n2", path: tmp("notes-gen") });
    const t2 = o2.store.addThread({ projectId: p2.id, title: "t" });
    o2.store.patchThread(t2.id, { directModel: AIDER });
    const r2 = await o2.orch.handleMessage(t2.id, "note", { draftToNotes: true });
    assert.equal(r2.ok, false); assert.equal(o2.calls.length, 0);
  });

  test("buildModelCatalog drops custom local endpoints whose id could never be pinned", () => {
    const provs = { ...PROVIDERS(), "my server": { id: "my server", label: "Bad", runner: "local", tier: "local", available: true, models: ["m1"] }, "lan-box": { id: "lan-box", label: "LAN", runner: "local", tier: "local", available: true, models: ["m1"] } };
    const clis = buildModelCatalog(provs).map((g) => g.cli);
    assert.ok(!clis.includes("my server")); assert.ok(clis.includes("lan-box"));
    for (const g of buildModelCatalog(provs)) for (const m of g.models) assert.doesNotThrow(() => normalizeDirectModel({ providerId: m.providerId, model: m.model }));
  });

  test("Voice waits for direct replies too; live direct card shows the friendly model label", () => {
    assert.match(read("server", "voice.mjs"), /m\.role === "direct" \|\| \(m\.role === "worker" && m\.meta\?\.direct === true\)/);
    assert.match(read("web", "app.js"), /const name = w\?\.modelLabel \|\| \(w\?\.role === "direct" \? \(w\?\.name \|\| w\?\.model \|\| "Direct model"\) : beeDisplayName\(w\)\)/); // v1.2.15
  });
});

// ================================================================================== 4. server end-to-end
describe("4. server end-to-end: message route, End Now kill, queue", () => {
  test("POST /message on a pinned thread -> direct run (SAVE seat), queue while busy, End Now kills it", async () => {
    const pending = [];
    const calls = [];
    const s = await makeServer({
      startRun: (opts) => {
        calls.push({ providerId: opts.provider.id, model: opts.model, effort: opts.effort });
        let resolve; const promise = new Promise((r) => { resolve = r; });
        pending.push(resolve);
        return { runId: `run_${calls.length}`, pid: 1, promise };
      },
      killAll: async () => { for (const r of pending.splice(0)) r({ ok: false, stopped: true, text: "", steps: [] }); return []; },
    });
    try {
      const t = await s.post("/api/threads", { title: "direct" });
      assert.equal((await s.patch(`/api/threads/${t.id}`, { directModel: { providerId: "claude", model: "claude-sonnet-5-5", effort: "high" } })).status, 200);
      const sent = await s.post(`/api/threads/${t.id}/message`, { text: "hello" });
      assert.equal(sent.accepted, true);
      await waitFor(() => calls.length === 1, { what: "direct run" });
      assert.deepEqual(calls[0], { providerId: "claude", model: "claude-sonnet-5-5", effort: "high" });
      const st = await s.get("/api/state");
      const bee = st.workers.find((w) => w.role === "direct" && w.status === "working");
      assert.ok(bee, "role direct bee visible in /api/state"); assert.equal(bee.modelLabel, "Sonnet 5.5");
      const q = await s.post(`/api/threads/${t.id}/message`, { text: "second" });
      assert.equal(q.queued, true, "busy thread queues the next message");
      const end = await s.post("/api/protocol", { protocol: "end_now" });
      assert.ok(end);
      await waitFor(() => s.app.store.getMessages(t.id).some((m) => m.meta?.direct && m.meta.stopped), { what: "stopped direct reply" });
      // v1.2.26 audit: END NOW HOLDS the thread's queue (the stopped turn no longer replays it): no new run starts and
      // the queued message stays parked as a chip until the user clicks Send now / sends a new message.
      await waitFor(() => s.app.orchestrator.isQueueHeld(t.id), { what: "queue held by END NOW" });
      await new Promise((r) => setTimeout(r, 150));
      assert.deepEqual(s.app.orchestrator.listQueue(t.id).map((q) => q.text), ["second"], "queued message kept, not replayed");
      assert.equal(calls.length, 1, "nothing new started under END NOW");
      assert.ok(!calls.some((c) => c.providerId === "fable"), "zero Queen Bee calls");
    } finally { await s.close(); }
  });
});

// ================================================================================== 5. UI
describe("5. grouped CLI -> Models picker, Bees panel tag, CSS", () => {
  test("picker helpers: installed groups only, ✓ pinned match, effort kept when supported", () => {
    const cat = buildModelCatalog(PROVIDERS());
    const groups = pickerGroups(cat);
    assert.deepEqual(groups.map((g) => g.cli), ["claude", "codex", "agy", "copilot", "ollama"], "uninstalled Qwen hidden");
    const claudeModel = (id) => groups[0].models.find((m) => m.model === id); // by id: new models move the positions
    assert.ok(isPinnedModel(SONNET, claudeModel("claude-sonnet-5-5")));
    assert.ok(!isPinnedModel(null, claudeModel("claude-sonnet-5-5"))); assert.ok(!isPinnedModel(SONNET, claudeModel("claude-opus-5-5")));
    assert.ok(isPinnedModel({ providerId: "copilot", model: "" }, { providerId: "copilot", model: "" }));
    assert.equal(catalogEntry(cat, SONNET).label, "Sonnet 5.5");
    const carbon = cat.find((g) => g.cli === "agy").models.find((m) => m.model === "gemini-4-carbon");
    assert.deepEqual(directModelPick(carbon, { effort: "xhigh" }), { providerId: "gemini", model: "gemini-4-carbon", effort: "medium" }, "XHigh unsupported -> default");
    assert.deepEqual(directModelPick(carbon, { effort: "high" }), { providerId: "gemini", model: "gemini-4-carbon", effort: "high" }, "kept");
    const haiku = cat[0].models.find((m) => m.model === "claude-haiku-4-5");
    assert.deepEqual(directModelPick(haiku, SONNET), { providerId: "claude", model: "claude-haiku-4-5", effort: null });
    assert.equal(QUEEN_OPTION, "👑 Queen Bee (Hive Mode)");
    assert.deepEqual(EFFORT_LABELS, { low: "Low", medium: "Med", high: "High", xhigh: "Extra" });
    assert.deepEqual(Object.values(EFFORT_BY_CMD), ["low", "medium", "high", "xhigh"]);
    assert.deepEqual(modelPillLabel({ model: "Sonnet 5.5", effortLabel: "Med" }), ["◈", "Sonnet 5.5 · Med"]);
    assert.deepEqual(modelPillLabel({}), ["👑", "Queen"]);
  });

  test("composer menu source: Queen option on top, CLI badges per group, PATCH via setDirectModel, pinned pill + one-shot slash kept", () => {
    const src = read("web", "composer_menu.js");
    assert.match(src, /import \{ cliBadgeHtml \} from "\.\/cli_icons\.js"/);
    const mp = src.slice(src.indexOf("function modelPanel()"), src.indexOf("function permissions()"));
    assert.ok(mp.indexOf("QUEEN_OPTION") < mp.indexOf("pickerGroups(catalog)"), "Queen first");
    assert.match(mp, /setDirectModel\(null\)/); assert.match(mp, /cliBadgeHtml\(g\.icon/);
    assert.match(mp, /isPinnedModel\(dm, m\) && !lead\.prov/); assert.match(mp, /DRAFT_LABEL/); assert.match(src, /🐝 Steer a Bee/);
    assert.match(src, /thread\(\)\?\.directModel/);
    const cli = read("web", "cli_icons.js");
    assert.match(cli, /return cliIconSvg\(key, \{ size, title, id \}\)/, "badges are the built-in cliIconSvg (or the user's custom icon)");
    const app = read("web", "app.js");
    assert.match(app, /async setDirectModel\(directModel\)[\s\S]{0,400}apiPatch\(`\/api\/threads\/\$\{encodeURIComponent\(S\.threadId\)\}`, \{ directModel \}\)/);
    assert.match(read("web", "api.js"), /export async function apiPatch\(path, body\)[\s\S]{0,200}method: "PATCH"/);
    assert.match(app, /m\.role === "worker" && m\.meta\?\.direct === true/);
  });

  test("Bees panel: Direct tag + exact model pill only for role 'direct'", () => {
    const direct = { id: "direct_a", role: "direct", providerId: "codex", modelLabel: "GPT-6.2 Astra", effort: "high", status: "working", startedAt: 1, task: "Direct chat · GPT-6.2 Astra" };
    const hive = { id: "w_b", role: "worker", providerId: "codex", effort: "high", status: "working", startedAt: 2, task: "wave item" };
    assert.match(directTagHtml(direct), /^<span class="bz-direct"[^>]*><svg class="cli-svg" data-cli="codex"[\s\S]*Direct<\/span>$/);
    assert.equal(directTagHtml(hive), "");
    assert.equal(modelLabel(direct, (id) => id), "GPT-6.2 Astra High");
    assert.equal(modelLabel(hive, (id) => id), "codex High");
    assert.equal(beeDisplayName(direct), "Direct chat");
    const html = beesHtml([direct, hive], { shortName: (id) => id });
    assert.equal((html.match(/class="bz-direct"/g) || []).length, 1, "only the direct bee is tagged");
    const fin = beesHtml([{ ...direct, status: "done", endedAt: 5 }], { shortName: (id) => id });
    assert.match(fin.slice(fin.indexOf('data-sec="finished"')), /bz-direct/);
  });

  test("zero horizontal scrollbars, scrollable model dropdown", () => {
    const css = read("web", "styles.css");
    assert.doesNotMatch(css, /\boverflow-x\s*:\s*(?:auto|scroll)\b/);
    assert.match(css, /\.composer-menu\.model-pop \{[^}]*overflow-y: auto;[^}]*overflow-x: hidden;/);
    assert.match(css, /\.composer-menu \.mp-grp \{[^}]*overflow-x: hidden;/);
    assert.match(css, /\.bz-direct \{/);
  });
});

// ================================================================================== 6. hard constraints
describe("6. hard constraints", () => {
  test("version synced everywhere; CHANGELOG v1.2.6; zero npm dependencies; suite wired into npm test", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
    assert.match(JSON.parse(read("src-tauri", "tauri.conf.json")).version, /^\d+\.\d+\.\d+$/);
    assert.match(read("src-tauri", "Cargo.toml"), /^version = "\d+\.\d+\.\d+"$/m);
    assert.match(read("src-tauri", "Cargo.lock"), /name = "hivemind-desktop"\r?\nversion = "\d+\.\d+\.\d+"/);
    assert.match(read("README.md"), /CHANGELOG\.md/);
    assert.match(read("CHANGELOG.md"), /^## v1\.2\.6$/m);
    for (const k of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) assert.equal(pkg[k], undefined, k);
    assert.match(pkg.scripts.test, /tests\/v126_direct_models\.test\.mjs/);
  });

  test("no new child-process spawns outside the hidden helpers", () => {
    for (const f of ["server/discovery.mjs", "server/orchestrator.mjs", "server/state_store.mjs"]) {
      const src = read(...f.split("/"));
      assert.doesNotMatch(src, /from "node:child_process"|require\("child_process"\)/, f);
    }
    const run = read("server", "runners.mjs").replace(/^\s*\/\/.*$/gm, ""); // a comment may name spawn()
    assert.equal((run.match(/\bspawn\(/g) || []).length, 1, "runners still spawn only inside spawnTracked (windowsHide via wrapWithExecHelper)");
  });

  test("privacy: zero personal names, paths, handles or secrets in the v1.2.6 files", () => {
    const terms = new Set();
    const add = (v) => { const t = String(v || "").trim().toLowerCase(); if (t.length >= 3 && !/\s/.test(t) && !["user", "admin", "runner", "root", "owner", "test", "build"].includes(t)) terms.add(t); };
    try { add(os.userInfo().username); } catch { /* none */ }
    add(path.basename(os.homedir()));
    const files = ["server/discovery.mjs", "server/runners.mjs", "server/orchestrator.mjs", "server/state_store.mjs", "server/index.mjs", "web/composer_menu.js", "web/bees_panel.js", "web/app.js", "web/api.js", "web/styles.css", "CHANGELOG.md", "tests/v126_direct_models.test.mjs"];
    for (const f of files) {
      const src = read(...f.split("/")).toLowerCase();
      for (const t of terms) assert.ok(!new RegExp(`\\b${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(src), `${f} contains a personal term`);
      assert.doesNotMatch(src, /[a-z]:\\users\\|\/home\/[a-z]|sk-ant-[a-z0-9]|ghp_[a-z0-9]{20}/, f);
    }
  });
});
