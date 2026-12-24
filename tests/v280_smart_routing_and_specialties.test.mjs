// v2.8.0: Fable 5.2 as a bee and as a Department Lead, Claude models matched to the difficulty, department specialties with
// quota-order fallback, headless agy with `--mode plan`. Offline: fake CLIs, real git repositories, a real SQLite database.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import { openDatabase } from "../server/db_store.mjs";
import { PROVIDER_CATALOG, AGY_PLAN_RETRY_MS, discoverAll, parseAgyPlanMode, probeAgyPlanMode } from "../server/discovery.mjs";
import { createWorktreeManager } from "../server/git_worktrees.mjs";
import { applyModelOverlay } from "../server/model_updater.mjs";
import { AGY_QUEEN_NO_TOOLS_NOTE, AGY_READONLY_NOTE, Orchestrator, beeReadOnly, buildQueenContext, parseQueenOutput } from "../server/orchestrator.mjs";
import { buildRouterState, difficultyOf, isExhausted, pickClaudeTier, pickForTask, pickLead, pickQueen, withRoutingPrefs } from "../server/router.mjs";
import { buildAgyArgs, buildRunInvocation } from "../server/runners.mjs";
import { SPECIALTIES, SPECIALTY_IDS, effectiveSpecialty, inferSpecialty, normalizeSpecialty, specialtySeats } from "../server/specialties.mjs";
import { StateStore } from "../server/state_store.mjs";
import { directiveBlock } from "../server/studio.mjs";
import { STUDIO_ADDONS, STUDIO_PRESETS, buildDepartmentsFromPreset } from "../server/studio_presets.mjs";
import { createStudioServices } from "../server/studio_services.mjs";
import { execHiddenAsync } from "../server/subprocess.mjs";
import { beesHtml } from "../web/bees_panel.js";
import { modelMatchingHtml } from "../web/settings_modal.js";
import { workerInspectorHtml } from "../web/studio_hive_view.js";
import { deptEditorHtml, specialtyOptionsHtml } from "../web/studio_setup.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v280-"));
const closers = [];
after(async () => {
  for (const c of closers) { try { await c(); } catch { /* already closed */ } }
  try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }); } catch { /* a slow antivirus may still hold a file */ }
});
let seq = 0;
const tmp = (tag) => { const d = path.join(root, `${tag}-${++seq}`); fs.mkdirSync(d, { recursive: true }); return d; };
const json = (marker, v) => `${marker}:\n\`\`\`json\n${JSON.stringify(v)}\n\`\`\``;

// The real catalog as the app routes it: Claude on Opus 5.6 (new enough CLI), agy with plan mode.
const ORDER = ["codex", "claude", "gclaude", "gemini", "fable"];
const providers = (over = {}) => {
  const out = {};
  for (const id of ORDER) out[id] = { id, ...structuredClone(PROVIDER_CATALOG[id]), available: true, binPath: `${id}.exe`, modelSource: "builtin", ...(over[id] || {}) };
  if (!over.claude?.model) { out.claude.model = "claude-opus-5-6"; out.claude.modelSource = "latest"; }
  for (const id of ["gclaude", "gemini"]) if (out[id].agyPlanMode === undefined) out[id].agyPlanMode = true;
  return out;
};
const FREE = { codex: "normal", claude: "normal", gclaude: "normal", gemini: "normal", fable: "normal" };
const state = ({ over = {}, prio = {}, usage = {}, order = ORDER, settings = {}, protocol = "full_tilt" } = {}) =>
  withRoutingPrefs(buildRouterState({ providers: providers(over), telemetry: usage, priorities: { ...FREE, ...prio }, order, protocol, safety: {} }), settings);
const QUEEN = { providerId: "claude", model: "claude-opus-5-6", effort: "high" };

function fakeRunners(script = () => "done") {
  const log = [];
  return {
    log,
    startRun(o) {
      log.push({ id: o.provider.id, model: o.model ?? "", effort: o.effort, readOnly: o.readOnly, prompt: o.prompt });
      const r = script(o, log.length);
      return { runId: `r${log.length}`, pid: null, promise: Promise.resolve(typeof r === "string" ? { ok: true, text: r, steps: [] } : { steps: [], text: "", ...r }) };
    },
    stopRun: async () => ({ ok: true, confirmed: true }), killAll: async () => [], listRuns: () => [],
  };
}
function makeOrch({ st = {}, settings = {}, script, storeOnly = false } = {}) {
  const dataDir = tmp("data");
  const store = new StateStore({ dataDir, swarmStatePath: path.join(dataDir, "swarm.json") });
  store.setProtocol("full_tilt"); store.updateSettings(settings);
  if (storeOnly) return { store, dataDir };
  const runners = fakeRunners(script);
  const suppressed = [];
  const orch = new Orchestrator({ store, runners, launchStaggerMs: 0, getRouterState: async () => state(st), modelUpdates: () => ({ suppress: (seat, id) => { suppressed.push([seat, id]); return true; } }) });
  const project = store.addProject({ name: "Demo", path: tmp("proj") });
  const thread = store.addThread({ title: "Chat", projectId: project.id }); // unique folder without git: no worktrees
  return { store, runners, orch, project, thread, suppressed, run: (items, o = {}) => orch.runWorkers({ threadId: thread.id, project, items: items.map((i) => ({ taskType: "code", ...i })), ...o }) };
}

// ======================================================================================= 1. Fable as a bee
describe("1. the Queen stays put and may dispatch Fable bees", () => {
  test("the configured Queen is kept while Fable is free, and only SAVE / caps move her", () => {
    assert.deepEqual([pickQueen(state(), QUEEN).providerId, pickQueen(state(), QUEEN).model || state().providers.claude.model], ["claude", "claude-opus-5-6"]);
    assert.equal(pickQueen(state({ prio: { claude: "save" } }), QUEEN).providerId, "fable", "the fallback chain is unchanged");
  });

  test("provider: fable runs on Fable 5.2 and writes exactly when its task may", async () => {
    const h = makeOrch();
    const r = await h.run([{ task: "Write the opening scene", provider: "fable" }, { task: "Cross-check the plan", provider: "fable", readOnly: true }]);
    assert.ok(r.every((x) => x.ok), JSON.stringify(r.map((x) => x.reason || x.error)));
    assert.deepEqual(h.runners.log.map((x) => [x.id, x.readOnly]).sort(), [["fable", false], ["fable", true]]);
    assert.equal(h.store.state.workers.filter((w) => w.model === "claude-fable-5-2").length, 2);
    const args = buildRunInvocation({ provider: state().providers.fable, fullPrompt: "x", model: "claude-fable-5-2", readOnly: false }).args;
    assert.equal(args[args.indexOf("--model") + 1], "claude-fable-5-2"); assert.ok(args.includes("--dangerously-skip-permissions"));
  });

  test("a seat's own read-only default still holds for every other seat", () => {
    assert.equal(beeReadOnly({}, { readOnly: true }), true); assert.equal(beeReadOnly({}, { readOnly: true, queenOnly: true }), false);
    assert.equal(beeReadOnly({ readOnly: true }, { queenOnly: true }), true); assert.equal(beeReadOnly({}, { readOnly: true }, true), false, "a manual pick follows its own flag");
  });

  test("SAVE, caps and the shared Claude 5h reserve block a Fable bee, and the reason says so", async () => {
    const cases = [["on SAVE", { prio: { fable: "save" } }], ["at its cap", { usage: { fable: { weeklyPct: 98 } } }], ["at its cap", { usage: { fable: { fiveHPct: 85 } } }], ["at its cap", { usage: { claude: { fiveHPct: 86 } } }]];
    for (const [why, st] of cases) {
      const h = makeOrch({ st }); const pick = await h.orch.resolveWorker({ task: "Lore", taskType: "code", provider: "fable" });
      assert.equal(pick.providerId, "codex", why); assert.match(pick.reason, new RegExp(`fable skipped: ${why}`));
    }
    assert.equal(isExhausted({ quotaGroup: "claude", queenOnly: true, fiveHPct: 85 }, "head"), false, "the Queen herself keeps her reserve");
    const over = await makeOrch({ st: { over: { fable: { needsSignIn: true } } } }).orch.resolveWorker({ taskType: "code", provider: "fable" });
    assert.equal(over.providerId, "codex"); assert.match(over.reason, /fable skipped: unavailable/);
  });

  test("a bee gets Fable only when its task names it: never by a specialty, cheap or not", () => {
    for (const specialty of SPECIALTY_IDS) for (const type of ["code", "test", "read_heavy", "summarize", "web_research", "boilerplate"]) assert.notEqual(pickForTask(type, state(), { specialty }).providerId, "fable", `${specialty} ${type}`);
    assert.doesNotMatch(pickForTask("code", state({ prio: { fable: "save" } }), { specialty: "story_design" }).reason, /fable/, "a seat that was never in question is not reported as skipped");
    assert.equal(pickForTask("code", state(), { manual: "fable" }).providerId, "fable", "/f");
  });

  test("a bee's review / plan task never takes the Queen's own route", async () => {
    for (const taskType of ["review", "plan", "queen"]) {
      const busy = await makeOrch({ st: { usage: { claude: { fiveHPct: 86 } } } }).orch.resolveWorker({ task: "Cross-check", taskType, provider: "fable", readOnly: true });
      assert.equal(busy.providerId, "codex", taskType); assert.match(busy.reason, /fable skipped: at its cap/);
      assert.equal((await makeOrch().orch.resolveWorker({ task: "Cross-check", taskType, provider: "fable", readOnly: true })).providerId, "fable");
      assert.notEqual((await makeOrch().orch.resolveWorker({ task: "Cross-check", taskType })).providerId, "fable", "not named");
      const end = makeOrch(); end.store.setProtocol("end_now"); assert.equal((await end.orch.resolveWorker({ task: "x", taskType })).ok, false, "END NOW holds");
    }
    const deep = await makeOrch({ st: { prio: { codex: "save" } } }).orch.resolveWorker({ task: "Look at it", taskType: "review" }); assert.equal(deep.tier.tier, "deep", "the difficulty still knows it is a review");
    const paused = async (fiveHPct) => {
      const h = makeOrch({ st: { prio: { codex: "save", gclaude: "save", gemini: "save" }, usage: { claude: { fiveHPct } } } }); h.orch.submitMessage = () => {};
      h.orch.quotaPaused.set(h.thread.id, { text: "go", options: {}, at: 1, taskTypes: ["review"] }); return (await h.orch.resumeQuotaPaused()).resumed.length;
    };
    assert.deepEqual([await paused(90), await paused(10)], [0, 1], "a paused review waits for the bees' cap");
  });

  test("a read-only audit that names Fable gets Fable; every other scout stays on the Scout slot", async () => {
    const seat = async (item, st = {}) => (await makeOrch({ st }).orch.resolveWorker({ task: "x", readOnly: true, ...item }));
    assert.equal((await seat({ taskType: "audit", provider: "fable" })).providerId, "fable");
    const save = await seat({ taskType: "audit", provider: "fable" }, { prio: { fable: "save" } }); assert.deepEqual([save.providerId, save.scout], ["claude", true]); assert.match(save.reason, /fable skipped: on SAVE/);
    for (const item of [{ taskType: "audit", provider: "codex" }, { taskType: "audit" }, { taskType: "scout", role: "scout", provider: "fable" }, { taskType: "scout", provider: "fable" }]) assert.equal((await seat(item)).scout, true, JSON.stringify(item));
    const plan = (o) => parseQueenOutput(json("DISPATCH_PLAN", [{ task: "Check it", ...o }])).dispatch[0];
    const d = plan({ taskType: "audit", provider: "fable" }); assert.deepEqual([d.role, d.readOnly], [undefined, true]); assert.equal((await seat(d)).providerId, "fable", "the real parser output");
    assert.equal(plan({ taskType: "audit" }).role, "scout"); assert.equal(plan({ taskType: "scout", provider: "fable" }).role, "scout");
  });

  test("Fable is never reached by drag order alone, even when it is first", () => {
    const st = state({ order: ["fable", ...ORDER.slice(0, 4)] });
    for (const type of ["code", "summarize", "web_research", "media_analysis"]) assert.notEqual(pickForTask(type, st).providerId, "fable", type);
  });

  test("her prompt tells her when a Fable bee is worth it", () => {
    const text = buildQueenContext({ protocol: "normal", routerState: state(), telemetry: {}, thread: { id: "t", title: "x" } });
    assert.match(text, /"provider": "fable"/); assert.match(text, /story/); assert.match(text, /On SAVE, at its cap or resting it is skipped/);
  });
});

// ======================================================================================= 2. Fable as a Lead
describe("2. Fable leads departments", () => {
  const story = { name: "Story", specialty: "story_design" };
  test("a story department gets Fable, and SAVE, caps, the Lead limit and a resting pool take it away again", () => {
    const p = pickLead(state(), { dept: story, queenProviderId: "claude" });
    assert.deepEqual([p.providerId, p.model], ["fable", "claude-fable-5-2"]); assert.match(p.reason, /Story & Game Design/); assert.match(p.poolWarning, /Shares/);
    assert.equal(p.suggestedProviderId, "codex", "the seat with its own quota is one click away");
    const save = pickLead(state({ prio: { fable: "save" } }), { dept: story, queenProviderId: "claude" });
    assert.equal(save.providerId, "claude"); assert.match(save.skippedNote, /Fable.*SAVE/);
    assert.equal(pickLead(state({ usage: { fable: { weeklyPct: 98 } } }), { dept: story }).providerId, "codex", "a full Claude week rests both Claude seats");
    assert.equal(pickLead(state({ usage: { fable: { fiveHPct: 85 } } }), { dept: story }).providerId, "codex");
    assert.equal(pickLead(state(), { dept: story, exclude: ["fable", "claude"] }).providerId, "codex");
  });
  test("without a pin or a matching specialty Fable never leads, whatever the order", () => {
    const first = { order: ["fable", ...ORDER.slice(0, 4)] };
    for (const st of [state(first), state({ ...first, settings: { specialtyRouting: false } })]) for (const dept of [{ name: "Partners" }, { name: "X", specialty: "auto" }]) {
      const p = pickLead(st, { dept, queenProviderId: "claude" }); assert.equal(p.providerId, "codex"); assert.notEqual(p.suggestedProviderId, "fable"); assert.ok(!/Fable/.test(p.skippedNote || ""));
    }
    assert.equal(pickLead(state({ ...first, prio: { codex: "save", claude: "save", gclaude: "save", gemini: "save" } }), { dept: { name: "Partners" } }).ok, false);
  });
  test("a pinned Fable Lead runs above the 85 % reserve with a visible warning (HST-08), an automatic one does not", () => {
    const leadSlot = { providerId: "fable", model: "claude-fable-5-2", effort: "high" }; const at = (fiveHPct) => state({ usage: { claude: { fiveHPct } } });
    const p = pickLead(at(90), { dept: { ...story, leadSlot }, queenProviderId: "claude" }); assert.deepEqual([p.providerId, p.pinned], ["fable", true]); assert.match(p.skippedNote, /running low/);
    assert.equal(pickLead(at(90), { dept: story }).providerId, "codex"); assert.notEqual(pickLead(at(98), { dept: { ...story, leadSlot } }).providerId, "fable", "the hard cap holds");
  });
  test("a pin on Fable works, a pin elsewhere always beats the specialty", () => {
    assert.equal(pickLead(state(), { dept: { name: "Engineering", leadSlot: { providerId: "fable", model: "claude-fable-5-2", effort: "high" } } }).pinned, true);
    const p = pickLead(state(), { dept: { ...story, leadSlot: { providerId: "gemini", model: "gemini-4-neon", effort: "medium" } } });
    assert.deepEqual([p.providerId, p.pinned], ["gemini", true]);
    const blocked = pickLead(state({ prio: { gemini: "save" } }), { dept: { ...story, leadSlot: { providerId: "gemini", model: "", effort: null } } });
    assert.equal(blocked.providerId, "fable"); assert.match(blocked.skippedNote, /pinned Lead/);
  });
});

// ======================================================================================= 3. difficulty
describe("3. the Claude model follows the difficulty", () => {
  const tierOf = (item, o) => difficultyOf({ taskType: "code", ...item }, o).tier;
  test("light, standard and deep work", () => {
    for (const item of [{ taskType: "scout" }, { taskType: "web_research" }, { taskType: "summarize", effort: "medium" }, { taskType: "boilerplate" }, { taskType: "read_heavy" }, { effort: "low" }, { taskType: "docs" }]) assert.equal(tierOf(item), "light", JSON.stringify(item));
    for (const item of [{ effort: "medium" }, {}, { taskType: "test", effort: "medium" }, { taskType: "docs", effort: "medium" }, { taskType: "fix", task: "Fix the true root cause and add a regression test" }, { task: "Rename the label. Do not refactor anything." }]) assert.equal(tierOf(item), "standard", JSON.stringify(item));
    for (const item of [{ effort: "high" }, { effort: "xhigh" }, { task: "Refactor the save system" }, { task: "Find the race condition", effort: "medium" }, { owns: ["a", "b", "c", "d"] }, { attempt: 2, effort: "low" }, { studio: { attempt: 2 }, taskType: "boilerplate" }]) assert.equal(tierOf(item), "deep", JSON.stringify(item));
    assert.equal(tierOf({}, { specialty: "ui_ux" }), "deep"); assert.equal(tierOf({ effort: "low" }, { specialty: "ui_ux" }), "light");
    assert.equal(tierOf({}, { specialty: "research" }), "light"); assert.equal(tierOf({ effort: "high" }, { specialty: "research" }), "deep");
  });

  const on = (st, item, seat = "claude") => pickClaudeTier(st, st.providers[seat], { taskType: "code", ...item });
  test("each tier asks for its model; the seat's own default is never sent as an override", () => {
    assert.equal(on(state(), { effort: "low" }).model, "claude-sonnet-5-5"); assert.equal(on(state(), {}).model, "claude-opus-5-5");
    const deep = on(state(), { effort: "high" }); assert.deepEqual([deep.model, deep.override], ["claude-opus-5-6", ""]);
    assert.match(deep.reason, /Opus 5\.6: high effort/);
  });
  test("an automatic Claude Lead plans on Opus 5.6 (research: Sonnet 5.5); a pin, the switch and an old CLI keep the seat's model", () => {
    const seat = (o) => state({ over: { claude: { model: "claude-opus-5-5", label: "Claude CLI · Opus 5.5", modelSource: "latest", ...o } } });
    const ui = { name: "UI", specialty: "ui_ux" };
    const p = pickLead(seat(), { dept: ui }); assert.deepEqual([p.providerId, p.model, p.tier.override], ["claude", "claude-opus-5-6", "claude-opus-5-6"]);
    assert.match(p.label, /^Claude CLI · Opus 5\.6 · /); assert.match(p.reason, /UI & UX\) · Opus 5\.6: plan work/);
    const docs = pickLead(state({ prio: { gemini: "save", fable: "save" }, over: { claude: { model: "claude-opus-5-5", modelSource: "latest" } } }), { dept: { name: "Docs", specialty: "research" } });
    assert.deepEqual([docs.providerId, docs.model], ["claude", "claude-sonnet-5-5"]);
    assert.equal(pickLead(seat({ blockedModels: ["claude-opus-5-6"] }), { dept: ui }).model, "claude-opus-5-5");
    assert.equal(pickLead({ ...seat(), smartModelTiering: false }, { dept: ui }).model, "claude-opus-5-5");
    const pin = pickLead(seat(), { dept: { ...ui, leadSlot: { providerId: "claude", model: "claude-opus-5-5", effort: "high" } } });
    assert.deepEqual([pin.pinned, pin.model], [true, "claude-opus-5-5"]);
    assert.equal(pickLead(seat(), {}).tier ?? null, null, "a climb critic (no department) keeps the seat's model");
  });
  test("switched off, pinned, another vendor or a named model: hands off", () => {
    assert.equal(on(state({ settings: { smartModelTiering: false } }), { effort: "low" }), null);
    assert.equal(on(state({ settings: { modelPins: { claude: "claude-opus-5-6" } } }), { effort: "low" }), null);
    assert.equal(on(state({ over: { claude: { model: "claude-opus-5-5", modelSource: "pin" } } }), { effort: "high" }), null);
    assert.equal(on(state(), { effort: "low", model: "claude-opus-5-5" }), null);
    for (const id of ["codex", "gemini", "fable"]) assert.equal(on(state(), { effort: "low" }, id), null, id);
  });

  test("Opus 5.6 is never asked for on a CLI that may not have it (real model overlay)", () => {
    const seats = (v, suppressed = []) => { const p = applyModelOverlay({ claude: { id: "claude", ...PROVIDER_CATALOG.claude } }, null, { cliVersions: v ? { claude: v } : {}, suppressed }); return withRoutingPrefs({ providers: p }, {}); };
    const ask = (st) => on(st, { effort: "high" }).model;
    assert.equal(ask(seats("2.1.340")), "claude-opus-5-6");
    for (const v of ["2.1.339", null]) { const r = on(seats(v), { effort: "high" }); assert.equal(r.model, "claude-opus-5-5", String(v)); assert.match(r.reason, /Opus 5\.6 is not available on this CLI/); }
    for (const rejected of ["claude:claude-opus-5-6", "claude-opus-5-6"]) assert.equal(ask(seats("2.1.340", [rejected])), "claude-opus-5-5", "rejected at runtime");
    assert.equal(ask(seats("2.1.340", ["fable:claude-opus-5-6"])), "claude-opus-5-6", "another seat's rejection");
    assert.equal(ask({ providers: { claude: { id: "claude", model: "claude-opus-5-5" } } }), "claude-opus-5-5", "nobody checked this seat");
    assert.equal(on(state({ over: { claude: { model: "claude-opus-5-10", modelSource: "latest" } } }), { effort: "high" }).model, "claude-opus-5-10", "a newer Opus stays the top");
  });

  test("gclaude: Opus 5.6 only when it is its default, and nothing `agy models` does not list", () => {
    assert.equal(on(state(), { effort: "high" }, "gclaude").model, "claude-opus-5-5"); assert.equal(on(state(), { effort: "low" }, "gclaude").model, "claude-sonnet-5-5");
    assert.equal(on(state({ over: { gclaude: { model: "claude-opus-5-6", modelSource: "latest" } } }), { effort: "high" }, "gclaude").model, "claude-opus-5-6");
    const ev = (ids) => ({ evidence: { agy: { ok: true, checkedAt: Date.now(), rawIds: ids, models: [] } }, models: {}, defaults: {} });
    const seat = (ids) => withRoutingPrefs({ providers: applyModelOverlay({ gclaude: { id: "gclaude", ...PROVIDER_CATALOG.gclaude } }, ev(ids), {}) }, {});
    const only = seat(["claude-opus-5-5-low", "claude-opus-5-5-medium", "claude-opus-5-5-high"]);
    assert.ok(only.providers.gclaude.unlistedModels.includes("claude-sonnet-5-5")); assert.equal(on(only, { effort: "low" }, "gclaude").model, "claude-opus-5-5");
  });

  test("a real launch gets the model and a readable reason; a repeat escalates", async () => {
    const h = makeOrch({ st: { prio: { codex: "save" } } });
    await h.run([{ task: "Add a label", effort: "medium" }]); await h.run([{ task: "Add a label", effort: "medium" }], { rework: true });
    assert.deepEqual(h.runners.log.map((x) => [x.id, x.model]), [["claude", "claude-opus-5-5"], ["claude", ""]], "5.6 is the seat's own default");
    const [a, b] = h.store.state.workers.map((w) => [w.model, w.routingReason]);
    const both = [a, b].sort((x, y) => x[0].localeCompare(y[0]));
    assert.equal(both[0][0], "claude-opus-5-5"); assert.match(both[0][1], /Opus 5\.5: routine task/);
    assert.equal(both[1][0], "claude-opus-5-6"); assert.match(both[1][1], /Opus 5\.6: attempt 2/);
  });

  test("a manual pick keeps the seat's model; a switch to another seat never carries a Claude model along", async () => {
    const m = makeOrch(); await m.run([{ task: "x", provider: "claude", effort: "low" }], { manual: true });
    assert.deepEqual(m.runners.log.map((x) => [x.id, x.model]), [["claude", ""]]);
    const h = makeOrch({ st: { order: ["claude", "codex", "gclaude", "gemini", "fable"] }, script: (o) => (o.provider.id === "claude" ? { ok: false, error: "429 rate limit exceeded" } : "done") });
    const r = await h.run([{ task: "x", effort: "medium" }]);
    assert.equal(r[0].ok, true); assert.deepEqual(h.runners.log.map((x) => [x.id, x.model]), [["claude", "claude-opus-5-5"], ["codex", ""]]);
    const s = makeOrch({ st: { order: ["claude", "codex", "gclaude", "gemini", "fable"] }, script: (o) => (o.provider.id === "claude" ? { ok: false, error: "429 rate limit exceeded" } : "done") });
    await s.run([{ task: "scan", role: "scout", taskType: "scout", readOnly: true }]);
    assert.deepEqual(s.runners.log.map((x) => [x.id, x.model]), [["claude", "claude-sonnet-5-5"], ["codex", ""]], "the Scout slot's model stays with its own seat");
  });

  test("a matched model the CLI rejects is skipped for the session", async () => {
    const h = makeOrch({ st: { prio: { codex: "save" } }, script: () => ({ ok: false, error: "error: unknown model: claude-sonnet-5-5" }) });
    await h.run([{ task: "x", effort: "low" }]);
    assert.deepEqual(h.suppressed[0], ["claude", "claude-sonnet-5-5"]);
  });
  test("a bee that only writes about a missing model never suppresses one", async () => {
    for (const effort of ["low", "high"]) { // a matched model, and the seat's own default Opus 5.6
      const h = makeOrch({ st: { prio: { codex: "save" } }, script: () => ({ ok: false, error: "the check failed", text: "The API answers: model not found" }) });
      await h.run([{ task: "x", effort }]); assert.equal(h.runners.log.length > 0, true); assert.deepEqual(h.suppressed, [], effort);
    }
  });
  test("an automatic Lead's rejected default model is suppressed, a model the user pinned is not", async () => {
    const directive = { id: "d1", text: "Plan it", sha256: createHash("sha256").update("Plan it").digest("hex") };
    const lead = async (dept) => {
      const h = makeOrch({ script: () => ({ ok: false, error: "error: unknown model: claude-opus-5-6" }) }); const pick = pickLead(state(), { dept });
      assert.deepEqual([pick.providerId, pick.model], ["claude", "claude-opus-5-6"]);
      await h.orch.runLead({ threadId: h.thread.id, project: h.project, pick, cwd: h.project.path, directive, buildPrompt: () => directiveBlock(directive) }); assert.equal(h.runners.log.length, 1); return h.suppressed;
    };
    const ui = { name: "UI", specialty: "ui_ux" }; const own = [["claude", "claude-opus-5-6"]];
    assert.deepEqual(await lead(ui), own); assert.deepEqual(await lead({ ...ui, leadSlot: { providerId: "claude", model: "", effort: "high" } }), own, "only the seat was pinned");
    assert.deepEqual(await lead({ ...ui, leadSlot: { providerId: "claude", model: "claude-opus-5-6", effort: "high" } }), []);
  });
  test("a suggested Lead names the seat's own model, so Use never pins today's matched one", () => {
    const p = pickLead(state({ over: { claude: { model: "claude-opus-5-5", modelSource: "latest" } }, order: ["claude", "codex", "gclaude", "gemini", "fable"] }), { dept: { name: "Partners" }, queenProviderId: "claude" });
    assert.deepEqual([p.providerId, p.suggestedProviderId, p.suggestedModel], ["codex", "claude", "claude-opus-5-5"]); assert.match(p.suggestedLabel, /Opus 5\.5/);
  });
  test("with specialties off the difficulty ignores them for bees too", async () => {
    const tier = async (settings) => (await makeOrch({ st: { prio: { codex: "save" }, settings }, settings }).orch.resolveWorker({ task: "Add a label", taskType: "code", specialty: "ui_ux" })).tier.tier;
    assert.deepEqual([await tier({}), await tier({ specialtyRouting: false })], ["deep", "standard"]);
  });
});

// ======================================================================================= 4. specialties
describe("4. department specialties", () => {
  test("every specialty tries its seats in order", () => {
    const seatsOf = Object.fromEntries(SPECIALTY_IDS.map((id) => [id, specialtySeats(id, ORDER)]));
    assert.deepEqual(seatsOf, {
      engineering: ["claude", "codex", "gclaude", "gemini"], qa_perf: ["codex", "claude", "gemini"], audio_video: ["codex", "gemini", "claude"], visual_art: ["gemini", "claude", "codex"],
      ui_ux: ["claude", "codex", "gemini"], story_design: ["fable", "claude", "codex"], research: ["gemini", "claude", "codex"], auto: [],
    });
    assert.deepEqual(specialtySeats("audio_video", ["gemini", "codex"]), ["gemini", "codex", "claude"], "equally good seats follow the user's order");
    for (const id of SPECIALTY_IDS.filter((x) => x !== "auto")) {
      const want = seatsOf[id][0];
      assert.equal(pickLead(state(), { dept: { name: "X", specialty: id } }).providerId, want, `${id} Lead`);
      assert.equal(pickForTask("code", state(), { specialty: id }).providerId, want === "fable" ? "claude" : want, `${id} worker`); // Fable only leads
    }
    assert.equal(pickForTask("code", state(), { specialty: "auto" }).providerId, "codex"); assert.equal(pickLead(state(), { dept: { name: "Story", specialty: "auto" }, queenProviderId: "claude" }).providerId, "codex");
  });

  test("names of existing departments are understood", () => {
    const want = { Design: "story_design", Story: "story_design", "Character Art": "visual_art", "Environment Art": "visual_art", "Animation & VFX": "audio_video", Engineering: "engineering", "UI & UX": "ui_ux", Audio: "audio_video", QA: "qa_perf",
      "UI Design": "ui_ux", "Sound Design": "audio_video", "Game Design": "story_design", "Research & Docs": "research", "Combat & Abilities": "engineering", "Build, Tests & Release": "engineering", "Rendering & Shaders": "qa_perf",
      "Database Design": "engineering", "API Design": "engineering", "Systems Design": "engineering", "Software Design": "engineering", "Load Balancing": "engineering", "Design System": "ui_ux", "Web Design": "ui_ux", Docs: "research",
      "Level Design": "story_design", "Narrative Design": "story_design", "Combat Design": "story_design", "Game Design Systems": "story_design", "Game Balance": "story_design", "Design Team": "story_design", "Design & Balance": "story_design", Balancing: "story_design" };
    assert.deepEqual(Object.fromEntries(Object.keys(want).map((n) => [n, inferSpecialty(n)])), want);
    for (const n of ["Marketing", "", null, "Partners", "Squid", "Hardware Design", "Workload Balance"]) assert.equal(effectiveSpecialty({ name: n }), "auto", String(n));
    assert.equal(effectiveSpecialty({ name: "Story", specialty: "auto" }), "auto", "an explicit choice beats the name"); assert.equal(effectiveSpecialty(null), "auto");
    assert.throws(() => normalizeSpecialty("wizardry"), /Unknown department specialty/); assert.equal(normalizeSpecialty(""), null);
  });

  test("presets carry a sensible specialty that agrees with their name", () => {
    const all = [...STUDIO_ADDONS, ...Object.values(STUDIO_PRESETS).flatMap((p) => p.departments)];
    for (const d of all) assert.ok(SPECIALTIES[d.specialty] && d.specialty !== "auto", d.name);
    assert.equal(buildDepartmentsFromPreset("game_dev").find((d) => d.name === "UI & HUD").specialty, "ui_ux");
    for (const d of all.filter((x) => ["UI & HUD", "Audio Systems", "Animation Systems", "Rendering & Shaders", "Netcode & Online"].includes(x.name))) assert.equal(inferSpecialty(d.name), d.specialty, d.name);
  });

  test("a seat that is not free is passed over, then the quota order decides", () => {
    const art = { specialty: "visual_art" };
    assert.equal(pickForTask("code", state({ prio: { gemini: "save" } }), art).providerId, "claude"); assert.match(pickForTask("code", state({ prio: { gemini: "save" } }), art).reason, /Visual Art specialty -> claude \(gemini on SAVE\)/);
    assert.equal(pickForTask("code", state({ usage: { gemini: { weeklyPct: 99 } } }), art).providerId, "claude"); assert.equal(pickForTask("code", state({ over: { gemini: { available: false } } }), art).providerId, "claude");
    assert.equal(pickForTask("code", state(), { ...art, exclude: ["gemini"] }).providerId, "claude", "a resting seat");
    const none = { prio: { gemini: "save", claude: "save", codex: "save" } };
    const w = pickForTask("code", state(none), art); assert.equal(w.providerId, "gclaude"); assert.match(w.reason, /drag order/);
    const l = pickLead(state({ ...none, prio: { ...none.prio, fable: "save" } }), { dept: { name: "Character Art" } }); assert.equal(l.providerId, "gclaude"); assert.match(l.skippedNote, /Gemini.*SAVE/);
    const all = state({ prio: Object.fromEntries(ORDER.map((id) => [id, "save"])) });
    assert.equal(pickForTask("code", all, art).ok, false, "SAVE is never bypassed"); assert.equal(pickLead(all, { dept: { name: "Character Art" } }).ok, false);
  });

  test("specialized work stays with the seats that can do it", () => {
    assert.equal(pickForTask("image_gen", state(), { specialty: "engineering" }).providerId, "gemini");
    assert.equal(pickForTask("image_gen", state({ prio: { gemini: "save" } }), { specialty: "story_design" }).ok, false);
  });

  test("switched off: strictly the user's order for Leads and workers", () => {
    const st = state({ settings: { specialtyRouting: false } });
    for (const id of SPECIALTY_IDS) { assert.equal(pickForTask("code", st, { specialty: id }).providerId, "codex", id); assert.equal(pickLead(st, { dept: { name: "Story", specialty: id }, queenProviderId: "claude" }).providerId, "codex", id); }
  });
});

// ======================================================================================= 5. agy plan mode
describe("5. headless agy reads files in plan mode", () => {
  const HELP = "  --mode                          Set the agent execution mode for this session (accept-edits, auto, plan)\n  --model                         Model for the current CLI session\n";
  test("read-only runs get --mode plan only on a build that surely has it, writable runs never", () => {
    const at = (a) => { const i = a.indexOf("--mode"); return i < 0 ? null : a[i + 1]; };
    assert.equal(at(buildAgyArgs({ readOnly: true, planMode: true })), "plan"); assert.equal(at(buildAgyArgs({ readOnly: true })), null, "unknown = an older build might exit on it"); assert.equal(at(buildAgyArgs({ readOnly: false, planMode: true })), null); assert.equal(at(buildAgyArgs({ readOnly: true, planMode: false })), null);
    assert.ok(buildAgyArgs({ readOnly: true, planMode: false }).includes("--settings")); assert.ok(!buildAgyArgs({ readOnly: true, planMode: true }).includes("--dangerously-skip-permissions"));
    const args = (agyPlanMode) => buildRunInvocation({ provider: { id: "gemini", runner: "agy", agyPlanMode }, fullPrompt: "x", model: "gemini-4-neon", readOnly: true }).args;
    assert.deepEqual([at(args(true)), at(args(undefined)), at(args(null)), at(args(false))], ["plan", null, null, null]);
  });
  test("the installed agy is asked once, hidden, and a failed probe is never a yes", async () => {
    assert.equal(parseAgyPlanMode(HELP), true); assert.equal(parseAgyPlanMode("  --model   Model for a careful plan\n"), false); assert.equal(parseAgyPlanMode("boom"), null);
    const bin = path.join(tmp("bin"), "agy.exe"); fs.writeFileSync(bin, "x"); let n = 0;
    const exec = async (_f, args, o) => { n++; assert.deepEqual(args, ["--help"]); assert.equal(o.windowsHide, true); return { ok: true, stdout: HELP, stderr: "" }; };
    assert.equal(await probeAgyPlanMode(bin, { execImpl: exec }), true); assert.equal(await probeAgyPlanMode(bin, { execImpl: exec }), true); assert.equal(n, 1);
    const bad = path.join(tmp("bin"), "agy.exe"); fs.writeFileSync(bad, "x"); assert.equal(await probeAgyPlanMode(bad, { execImpl: async () => { throw new Error("no"); } }), null);
    const seats = async (stdout) => (await discoverAll({ overrides: { agy: bin }, env: {}, home: tmp("home"), skipPath: true, skipLocal: true, agyExec: async () => ({ ok: true, stdout, stderr: "" }) })).providers;
    fs.utimesSync(bin, 1, 1); const old = await seats("  --model  Model\n"); assert.deepEqual([old.gemini.agyPlanMode, old.gclaude.agyPlanMode], [false, false]);
    fs.utimesSync(bin, 2, 2); const now = await seats(HELP); assert.deepEqual([now.gemini.agyPlanMode, now.gclaude.agyPlanMode, now.claude.agyPlanMode], [true, true, undefined]);
  });
  test("only a value listed for --mode itself counts", () => {
    const M = "  --model   Model for the session\n";
    for (const yes of ["  --mode   Mode (accept-edits, auto,\n           plan)\n", "  --mode <auto|plan>   Mode\n", "  -m, --mode   One of: auto or \"plan\"\n"]) assert.equal(parseAgyPlanMode(yes + M), true, yes);
    for (const no of ["  --mode   Mode (accept-edits, auto)\n  --output   Format (text, plan)\n", "  --mode   Mode for a careful plan of work (auto)\n", "  --mode   Mode (auto, plan-only)\n", "  --mode   Mode (auto)\n\nCommands (run, plan)\n", "  --mode-file   File (auto, plan)\n"]) assert.equal(parseAgyPlanMode(no + M), false, no);
  });
  test("a failed probe rests before it is asked again, an updated agy.exe is asked at once", async () => {
    const bin = path.join(tmp("bin"), "agy.exe"); fs.writeFileSync(bin, "x"); let n = 0; let t = 1000; let works = false;
    const ask = () => probeAgyPlanMode(bin, { now: () => t, execImpl: async () => { n++; if (!works) throw new Error("timeout"); return { ok: true, stdout: HELP, stderr: "" }; } });
    assert.deepEqual([await ask(), await ask(), n], [null, null, 1]); works = true;
    t += AGY_PLAN_RETRY_MS - 1; assert.deepEqual([await ask(), n], [null, 1]); t += 1; assert.deepEqual([await ask(), n], [true, 2]);
    works = false; fs.utimesSync(bin, 5, 5); assert.deepEqual([await ask(), n], [null, 3]); works = true; fs.utimesSync(bin, 6, 6); assert.deepEqual([await ask(), n], [true, 4]);
  });
  test("gemini and gclaude lead on Auto with plan mode, and stay a mere suggestion without it", () => {
    for (const name of ["Character Art", "Environment Art", "Research"]) { const p = pickLead(state(), { dept: { name } }); assert.equal(p.providerId, "gemini", name); assert.equal(p.poolWarning, null); }
    const rest = { prio: { codex: "save", claude: "save", fable: "save" } };
    assert.equal(pickLead(state(rest), { dept: { name: "Engineering" } }).providerId, "gclaude");
    for (const agyPlanMode of [false, null]) {
      const over = { gemini: { agyPlanMode }, gclaude: { agyPlanMode } }; const p = pickLead(state({ ...rest, over }), { dept: { name: "Character Art" } });
      assert.equal(p.ok, false); assert.equal(p.suggestedProviderId, "gclaude"); assert.equal(pickLead(state({ over }), { dept: { name: "Character Art" } }).providerId, "claude");
    }
    assert.equal(pickLead(state({ prio: { gemini: "save" } }), { dept: { name: "Character Art" } }).providerId, "claude", "SAVE counts for agy too");
  });
  test("a Lead may read files, the Queen on agy still may not", async () => {
    const h = makeOrch(); const p = state().providers.gemini; const base = { provider: p, cwd: h.project.path, threadId: h.thread.id, readOnly: true, effort: "medium", prompt: "PROMPT" };
    await h.orch.runProvider({ ...base, role: "lead", workerId: "a" }); await h.orch.runProvider({ ...base, role: "queen", workerId: "b" });
    const [lead, queen] = h.runners.log.map((x) => x.prompt);
    assert.ok(lead.startsWith(AGY_READONLY_NOTE)); assert.ok(!lead.includes(AGY_QUEEN_NO_TOOLS_NOTE)); assert.ok(queen.includes(AGY_QUEEN_NO_TOOLS_NOTE));
    for (const tool of ["read_file", "view_file", "grep_search", "find_by_name", "list_dir"]) assert.ok(AGY_READONLY_NOTE.includes(tool), tool);
    assert.match(AGY_READONLY_NOTE, /NEVER call `run_command`/); assert.match(AGY_READONLY_NOTE, /never create, edit or delete a file/);
  });
});

// ======================================================================================= 6. storage, UI, Studio end to end
describe("6. settings, storage and screens", () => {
  test("both switches default to on, are saved, and refuse anything but true / false", () => {
    const { store, dataDir } = makeOrch({ storeOnly: true }); const s = () => store.state.settings;
    assert.deepEqual([s().smartModelTiering, s().specialtyRouting], [true, true]);
    store.updateSettings({ smartModelTiering: false, specialtyRouting: false });
    for (const k of ["smartModelTiering", "specialtyRouting"]) assert.throws(() => store.updateSettings({ [k]: "yes" }), new RegExp(k));
    store.flush?.(); store.save?.();
    const again = new StateStore({ dataDir, swarmStatePath: path.join(dataDir, "swarm.json") }).state.settings; assert.deepEqual([again.smartModelTiering, again.specialtyRouting], [false, false]);
    const html = modelMatchingHtml(again); assert.match(html, /Specialty first, fall back to quota order/); assert.ok(!/ checked/.test(html)); assert.equal((modelMatchingHtml({}).match(/ checked/g) || []).length, 2);
  });

  test("a v2.7.2 database gets the new column once and keeps every row", () => {
    const file = path.join(tmp("db"), "old.db"); openDatabase(file).db.close();
    const old = new DatabaseSync(file); old.exec("ALTER TABLE studio_departments DROP COLUMN specialty; INSERT INTO studio_departments (id, project_id, name, updated_at) VALUES ('d1', 'p', 'Story', 1)"); old.close();
    for (let i = 0; i < 2; i++) { const { db } = openDatabase(file); assert.deepEqual({ ...db.prepare("SELECT name, specialty FROM studio_departments").get() }, { name: "Story", specialty: null }); db.close(); }
  });

  const choices = Object.values(SPECIALTIES).map(({ id, label, hint }) => ({ id, label, hint }));
  test("Studio Setup shows the specialty, and the name's suggestion while none is set", () => {
    assert.match(specialtyOptionsHtml(choices, { effectiveSpecialty: "ui_ux" }), /<option value="" selected>From the name: UI &amp; UX<\/option>/);
    const html = deptEditorHtml({ id: "d", name: "Art", specialty: "visual_art", effectiveSpecialty: "visual_art" }, { specialties: choices });
    assert.match(html, /data-dept-field="specialty"/); assert.match(html, /<option value="visual_art" selected>Visual Art/); assert.equal((html.match(/<option value="(?:engineering|qa_perf|audio_video|visual_art|ui_ux|story_design|research|auto)"/g) || []).length, 8);
    assert.ok(!specialtyOptionsHtml(choices, { specialty: '"><script>' }).includes("<script>"));
  });
  test("after a new specialty the old Lead preview is not shown until it is saved", () => {
    const d = { id: "d", name: "Art", specialty: "visual_art", leadSuggestion: { label: "OLDLEAD", reason: "OLDREASON", suggestedProviderId: "codex", suggestedLabel: "OLDALT" } };
    const now = deptEditorHtml(d, { specialties: choices }); assert.match(now, /OLDREASON/); assert.doesNotMatch(now, /data-lead-stale/);
    const stale = deptEditorHtml({ ...d, leadStale: true }, { specialties: choices }); assert.match(stale, /data-lead-stale/); assert.doesNotMatch(stale, /OLDLEAD|OLDREASON|OLDALT/);
    assert.match(fs.readFileSync(path.join(REPO, "web", "studio_setup.js"), "utf8"), /leadStale: "specialty" in drafts\.get\(d\.id\)/);
  });
  test("the reason for a model is on the bee's card and in the inspector, escaped", () => {
    const w = { id: "w1", name: "Bee", role: "worker", providerId: "claude", status: "working", startedAt: Date.now(), task: "x", routingReason: 'Opus 5.5: routine <b>"task"' };
    for (const html of [workerInspectorHtml(w), beesHtml([w])]) { assert.match(html, /Opus 5\.5: routine &lt;b&gt;/); assert.ok(!html.includes("<b>\"task")); }
  });

  test("README has a v2.8 showcase and the gate really checks it", () => {
    const run = (...a) => spawnSync(process.execPath, [path.join(REPO, "scripts", "readme_gallery.mjs"), ...a], { encoding: "utf8", windowsHide: true });
    const ok = run("--check", "--tag", "v2.8.0"); assert.equal(ok.status, 0, ok.stdout + ok.stderr); assert.match(ok.stdout, /v2\.8/);
    assert.equal(run("--check", "--tag", "v9.9.0").status, 1); assert.equal(run("--check").status, 2);
  });
});

describe("7. a Studio job end to end", () => {
  const git = async (cwd, ...args) => { const r = await execHiddenAsync("git", args, { cwd }); if (!r.ok) throw new Error(r.stderr || r.error); return r.stdout.trim(); };
  async function makeHive({ settings = {}, st = {}, workerFails = 0, provider = undefined } = {}) {
    const dir = tmp("repo"); fs.mkdirSync(path.join(dir, "story")); fs.writeFileSync(path.join(dir, "story", "a.txt"), "a\n");
    await git(dir, "init", "-q", "-b", "main");
    for (const [k, v] of [["core.autocrlf", "false"], ["commit.gpgsign", "false"], ["user.name", "Test Bee"], ["user.email", "bee@example.invalid"], ["core.hooksPath", path.join(dir, ".no-hooks")]]) await git(dir, "config", k, v);
    await git(dir, "add", "-A"); await git(dir, "commit", "-q", "-m", "initial");
    const dataDir = tmp("data"); const store = new StateStore({ dataDir, swarmStatePath: path.join(dataDir, "swarm.json"), storage: "sqlite" });
    store.setProtocol("full_tilt"); store.updateSettings({ fastCoordinatorEnabled: false, ...settings }); // every Queen turn is the Deep Queen
    const project = store.addProject({ name: "Demo", path: dir }); store.updateProject(project.id, { studio: { enabled: true, workspace: "isolated_worktrees" } });
    const thread = store.addThread({ title: "Chat", projectId: project.id });
    const kindOf = (o) => (/## Studio job finished/.test(o.prompt) ? "queen" : /## Now: plan the work/.test(o.prompt) ? "plan" : /## Now: review/.test(o.prompt) ? "review" : /You are a worker of the/.test(o.prompt) ? "worker" : "queen");
    const log = []; let fails = workerFails; let first = true;
    const runners = fakeRunners((o) => {
      const kind = kindOf(o); log.push({ kind, id: o.provider.id, model: o.model || "", readOnly: o.readOnly });
      if (kind === "plan") return json("DEPT_DISPATCH", { tasks: [{ name: "Scene", task: "Write scene one", taskType: "code", effort: "medium", needs: [], provider }] });
      if (kind === "worker") { if (fails-- > 0) return { ok: false, error: "the check failed" }; fs.writeFileSync(path.join(o.cwd, "story", "scene.txt"), "scene\n"); return "done"; }
      if (kind === "review") return json("DEPT_REPORT", { status: "done", summary: "ok" });
      if (!first) return "REPLY_TO_USER:\nDone."; first = false;
      return `REPLY_TO_USER:\nOn it.\n\n${json("DEPT_DISPATCH", { departments: [{ dept: "Story", brief: "Write it" }] })}`;
    });
    let orch = null; const getRouterState = async () => state(st); const worktrees = createWorktreeManager({ dataDir });
    const hive = createStudioServices({ store, dataDir, orchestrator: () => orch, runners, worktrees, emit: () => {}, getRouterState, getTelemetry: async () => ({ providers: {} }) });
    orch = new Orchestrator({ store, getRouterState, runners, emit: () => {}, worktrees, studio: hive.studio, jobRegistry: { ...hive.registry, stopAll: hive.stopAll, activeCount: hive.activeCount }, launchStaggerMs: 0 });
    closers.push(async () => { hive.close(); await hive.stopAll("shutdown"); store.close?.(); });
    const dept = hive.studio.createDept({ projectId: project.id, name: "Story", owns: ["story"], icon: "📜" });
    return { hive, store, project, dept, log, async go() { await orch.handleMessage(thread.id, "go"); for (let i = 0; i < 500 && !hive.studio.jobs(project.id)[0]; i++) await new Promise((r) => setTimeout(r, 10)); const j = hive.studio.jobs(project.id)[0]; await hive.studio.whenDone(j.id); return hive.studio.job(j.id); } };
  }

  test("the Lead of an unlabelled Story department runs on Fable, its routine worker on Claude", async () => {
    const h = await makeHive(); const j = await h.go(); assert.equal(j.status, "ready", j.reason || "");
    assert.deepEqual(h.log.map((x) => [x.kind, x.id, x.readOnly]), [["queen", "claude", true], ["plan", "fable", true], ["worker", "claude", false], ["review", "fable", true], ["queen", "claude", true]]);
  });
  test("a task that names Fable runs on it and may write", async () => {
    const h = await makeHive({ provider: "fable" }); const j = await h.go(); assert.equal(j.status, "ready", j.reason || "");
    assert.deepEqual(h.log.filter((x) => x.kind === "worker").map((x) => [x.id, x.readOnly]), [["fable", false]]);
  });
  test("Fable on SAVE: Claude takes over, Opus 5.5 first and Opus 5.6 for the second try", async () => {
    const h = await makeHive({ st: { prio: { fable: "save" } }, workerFails: 1 }); const j = await h.go(); assert.equal(j.status, "ready", j.reason || "");
    assert.deepEqual(h.log.filter((x) => x.kind === "worker").map((x) => [x.id, x.model]), [["claude", "claude-opus-5-5"], ["claude", ""]]);
    const w = h.store.state.workers.filter((x) => x.role === "worker").map((x) => x.model).sort(); assert.deepEqual(w, ["claude-opus-5-5", "claude-opus-5-6"]);
  });
  test("with both switches off the job follows the quota order", async () => {
    const h = await makeHive({ settings: { specialtyRouting: false, smartModelTiering: false } }); await h.go();
    assert.deepEqual([...new Set(h.log.filter((x) => x.kind !== "queen").map((x) => x.id))], ["codex"]);
  });
  test("the specialty is saved, shown, inherited by a split, and a wrong one is refused", async () => {
    const h = await makeHive(); const { studio } = h.hive; const mine = () => studio.departments(h.project.id).find((d) => d.id === h.dept.id);
    assert.deepEqual([mine().specialty, mine().effectiveSpecialty], [null, "story_design"]);
    studio.updateDept(h.dept.id, { specialty: "research" }); assert.equal(mine().specialty, "research"); assert.equal(studio.summary(h.project.id).departments[0].effectiveSpecialty, "research");
    assert.throws(() => studio.updateDept(h.dept.id, { specialty: "nope" }), (e) => e.status === 400);
    assert.throws(() => studio.createDept({ projectId: h.project.id, name: "Bad", specialty: "nope" }), (e) => e.status === 400 && /Unknown department specialty/.test(e.message));
    studio.updateDept(h.dept.id, { owns: ["story", "story2"] });
    assert.equal(studio.split(h.dept.id, { newName: "Lore", moveOwns: ["story2"] }).child.specialty, "research");
    studio.updateDept(h.dept.id, { specialty: null }); assert.equal(mine().effectiveSpecialty, "story_design");
    assert.equal(studio.presets().specialties.length, 8);
  });
});
