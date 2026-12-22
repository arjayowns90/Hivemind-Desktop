// v1.2.30 Queen Bee quota protection (Scout / Big Reads task-routing slot + "Auto-delegate bulky reads & scouting")
// and the Board & Graph "This Project | All Hives" multi-hive honeycomb graph.
//   - settings.autoDelegateReads defaults ON; settings.taskModels.scout defaults to Claude Code Sonnet 5.5 Medium,
//     takes a custom Settings override, never routes to a seat on SAVE (cheapest fast worker steps in instead).
//   - Queen Bee's context carries the SCOUT FIRST directive when ON and only a soft "scouts available" note when OFF.
//   - A dispatched scout bee (role "scout" / taskType scout / read / audit) runs read-only on the Scout model.
//   - Real headless Chrome 1440x900 against the synthetic demo server with 3 synthetic projects (throwaway temp
//     folders, never the real app data): All Hives renders 3 clusters with active / idle styling, clicking a cluster
//     switches project, and two full-window proofs are saved to $HMD_V1230_PROOF_DIR / $HMD_PROOF_DIR (or the temp
//     folder), never the repo.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StateStore, normalizeTaskModels } from "../server/state_store.mjs";
import { pickScout, isScoutItem, buildRouterState, DEFAULT_SCOUT_MODEL, TASK_TYPES, TASK_MODEL_SLOTS } from "../server/router.mjs";
import { Orchestrator, buildQueenContext, parseQueenOutput, scoutRule, SCOUT_DIRECTIVE_MARK } from "../server/orchestrator.mjs";
import { hiveModel, hiveGrid, threadAwaitsUser, HIVE_MAX_WORKERS, GRAPH_MODES } from "../web/board_graph.js";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const read = (...p) => fs.readFileSync(path.join(import.meta.dirname, "..", ...p), "utf8");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v1230s-"));
const proofDir = () => process.env.HMD_V1230_PROOF_DIR || process.env.HMD_PROOF_DIR || os.tmpdir();

const PROVIDERS = () => ({
  fable: { id: "fable", runner: "claude", tier: "flagship", capabilities: ["queen", "plan", "review"], queenOnly: true, readOnly: true, quotaGroup: "claude", available: true, model: "claude-fable-5-2" },
  claude: { id: "claude", runner: "claude", tier: "flagship", capabilities: ["code", "fix", "read_heavy"], quotaGroup: "claude", available: true },
  codex: { id: "codex", runner: "codex", tier: "flagship", capabilities: ["code", "fix"], quotaGroup: "codex", available: true },
  gclaude: { id: "gclaude", runner: "agy", tier: "flagship", capabilities: ["code", "fix", "read_heavy"], quotaGroup: "agy-3p", available: true },
  qwen: { id: "qwen", runner: "qwen", tier: "budget", capabilities: ["code", "read_heavy"], quotaGroup: "qwen", available: true },
  ollama: { id: "ollama", runner: "local", tier: "local", capabilities: ["code", "read_heavy"], quotaGroup: "local", available: true },
});
const routerState = ({ priorities = {}, protocol = "full_tilt", providers = PROVIDERS() } = {}) =>
  buildRouterState({ providers, priorities, order: ["claude", "codex", "gclaude", "qwen", "ollama", "fable"], protocol });

describe("v1.2.30 Scout task-routing slot + autoDelegateReads setting", () => {
  test("defaults: autoDelegateReads ON, scout = Claude Code Sonnet 5.5 Medium; persisted and reloaded", () => {
    const d = tmp();
    try {
      const s = new StateStore({ dataDir: d, swarmStatePath: path.join(d, "shared.json") });
      assert.equal(s.state.settings.autoDelegateReads, true);
      assert.deepEqual(s.state.settings.taskModels.scout, { providerId: "claude", model: "claude-sonnet-5-5", effort: "medium" });
      assert.deepEqual({ ...DEFAULT_SCOUT_MODEL }, { providerId: "claude", model: "claude-sonnet-5-5", effort: "medium" });
      assert.deepEqual(TASK_MODEL_SLOTS, ["queen", "scout", "coordinator"]); // v2.5.4: + Deep Queen slot
      for (const t of ["scout", "read", "audit"]) assert.ok(TASK_TYPES.includes(t), t);
      s.updateSettings({ autoDelegateReads: false, taskModels: { scout: { providerId: "codex", model: "o4-mini", effort: "low" } } });
      const again = new StateStore({ dataDir: d, swarmStatePath: path.join(d, "shared.json") });
      assert.equal(again.state.settings.autoDelegateReads, false);
      assert.deepEqual(again.state.settings.taskModels.scout, { providerId: "codex", model: "o4-mini", effort: "low" });
      again.updateSettings({ taskModels: { scout: null } });
      assert.deepEqual(again.state.settings.taskModels.scout, { ...DEFAULT_SCOUT_MODEL }, "null resets the slot");
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });

  test("strict validation on PATCH, lenient (reset) on load; an old state file gains the defaults", () => {
    const d = tmp();
    try {
      const s = new StateStore({ dataDir: d, swarmStatePath: path.join(d, "shared.json") });
      for (const bad of [{ autoDelegateReads: "yes" }, { taskModels: [] }, { taskModels: { nope: null } }, { taskModels: { scout: { providerId: "BAD ID", model: "x" } } },
        { taskModels: { scout: { providerId: "claude", model: "-rf" } } }, { taskModels: { scout: { providerId: "claude", model: "m", effort: "max" } } }]) {
        assert.throws(() => s.updateSettings(bad), /autoDelegateReads|taskModels/, JSON.stringify(bad));
      }
      assert.equal(s.state.settings.autoDelegateReads, true, "a rejected patch changes nothing");
      assert.deepEqual(normalizeTaskModels({ scout: { providerId: "BAD ID" } }).scout, { ...DEFAULT_SCOUT_MODEL });
      assert.deepEqual(normalizeTaskModels("garbage").scout, { ...DEFAULT_SCOUT_MODEL });
      assert.deepEqual(normalizeTaskModels({ scout: { providerId: "copilot", model: "" } }).scout, { providerId: "copilot", model: "", effort: null });
      const d2 = tmp();
      try {
        fs.writeFileSync(path.join(d2, "state.json"), JSON.stringify({ settings: { style: "minimal", taskModels: { scout: 42 } } }));
        const old = new StateStore({ dataDir: d2, swarmStatePath: path.join(d2, "shared.json") });
        assert.equal(old.state.settings.autoDelegateReads, true);
        assert.deepEqual(old.state.settings.taskModels.scout, { ...DEFAULT_SCOUT_MODEL });
      } finally { fs.rmSync(d2, { recursive: true, force: true }); }
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });

  test("pickScout: default -> claude Sonnet 5.5 Medium; custom override honoured; SAVE never bypassed; protocol gates apply", () => {
    const def = pickScout(routerState(), undefined);
    assert.deepEqual([def.ok, def.providerId, def.model, def.effort, def.scout], [true, "claude", "claude-sonnet-5-5", "medium", true]);
    const custom = pickScout(routerState(), { providerId: "gclaude", model: "claude-sonnet-5-5", effort: "low" });
    assert.deepEqual([custom.providerId, custom.model, custom.effort], ["gclaude", "claude-sonnet-5-5", "low"]);
    // the Scout seat on SAVE -> next eligible non-SAVE read_heavy seat in Model Controls drag order, never the SAVE seat, never Fable
    const saved = pickScout(routerState({ priorities: { claude: "save" } }), undefined);
    assert.equal(saved.ok, true); assert.equal(saved.providerId, "gclaude"); assert.equal(saved.fallback, true); assert.equal(saved.model, null);
    assert.match(saved.reason, /on SAVE/);
    assert.match(saved.reason, /drag order/);
    const saved2 = pickScout(routerState({ priorities: { claude: "save", gclaude: "save" } }), undefined);
    assert.equal(saved2.providerId, "qwen", "next read_heavy seat in drag order");
    const none = pickScout(routerState({ priorities: { claude: "save", ollama: "save", qwen: "save", gclaude: "save" } }), undefined);
    assert.equal(none.ok, false, "every reader on SAVE -> blocked, not bypassed");
    assert.equal(pickScout(routerState({ protocol: "end_now" })).ok, false);
    assert.equal(pickScout(routerState({ protocol: "wind_down" })).ok, false);
    assert.ok(isScoutItem({ role: "scout" }) && isScoutItem({ taskType: "audit" }) && isScoutItem({ taskType: "read" }) && !isScoutItem({ taskType: "code" }));
  });

  test("Queen Bee prompt: SCOUT FIRST directive when ON; softened (no directive) when OFF; resumed sessions get a reminder", () => {
    const base = { protocol: "normal", routerState: routerState(), telemetry: null, project: { name: "demo", path: "/tmp/demo" }, thread: { title: "t" } };
    const on = buildQueenContext({ ...base });
    assert.ok(on.includes(SCOUT_DIRECTIVE_MARK));
    assert.match(on, /NEVER spend your own \(Fable\) quota on large file scans, chat \/ history mining, repo-wide audits, heavy grepping or bulk copy \/ summarize jobs/);
    assert.match(on, /ALWAYS dispatch a cheap read-only scout bee first \(\{"role": "scout"/);
    assert.match(on, /Sonnet 5\.5 Medium/);
    const off = buildQueenContext({ ...base, autoDelegateReads: false });
    assert.ok(!off.includes(SCOUT_DIRECTIVE_MARK)); assert.doesNotMatch(off, /NEVER spend your own/);
    assert.match(off, /Scouts available: .*MAY dispatch a read-only scout bee/);
    assert.ok(buildQueenContext({ ...base, resuming: true }).includes(SCOUT_DIRECTIVE_MARK));
    assert.ok(!buildQueenContext({ ...base, resuming: true, autoDelegateReads: false }).includes(SCOUT_DIRECTIVE_MARK));
    assert.match(scoutRule(true, "Opus 5.5 High (claude)"), /Opus 5\.5 High \(claude\)/);
    // the plan format advertises the scout role and the parser maps it to a read-only scout item
    const q = parseQueenOutput('REPLY_TO_USER:\n- ok\n\nDISPATCH_PLAN:\n```json\n[{"task":"Scan every log","role":"scout"},{"task":"Audit deps","taskType":"audit"},{"task":"Fix it","taskType":"fix"}]\n```');
    assert.deepEqual(q.dispatch.map((d) => [d.taskType, d.role || null, d.readOnly]), [["scout", "scout", true], ["audit", "scout", true], ["fix", null, false]]);
  });

  test("orchestrator: a scout bee runs read-only on the Scout model; Settings override + SAVE lock respected end to end", async () => {
    const d = tmp(); const projDir = tmp();
    try {
      const store = new StateStore({ dataDir: d, swarmStatePath: path.join(d, "shared.json") });
      store.setProtocol("full_tilt");
      const prov = PROVIDERS();
      const getRouterState = async () => buildRouterState({ providers: prov, priorities: store.state.priorities, order: ["codex", "gclaude", "claude", "qwen", "ollama", "fable"], protocol: store.getProtocol(), safety: { ...store.getSafety(), apiKeyModeActive: false } });
      const calls = [];
      const startRun = ({ provider, readOnly, model, effort, prompt }) => { calls.push({ id: provider.id, readOnly, model: model ?? null, effort, prompt }); return { runId: `r${calls.length}`, pid: null, promise: Promise.resolve({ ok: true, text: "brief", steps: [], providerId: provider.id }) }; };
      const orch = new Orchestrator({ store, getRouterState, runners: { startRun }, launchStaggerMs: 0 });
      const proj = store.addProject({ name: "scout-demo", path: projDir });
      const th = store.addThread({ projectId: proj.id, title: "scout" });
      const run = (item) => orch.runWorkers({ threadId: th.id, project: proj, items: [{ task: "Scan the repo", effort: null, readOnly: false, ...item }], approved: true });

      await run({ taskType: "scout", role: "scout" });
      assert.deepEqual(calls.at(-1), { id: "claude", readOnly: true, model: "claude-sonnet-5-5", effort: "medium", prompt: calls.at(-1).prompt });
      assert.match(calls.at(-1).prompt, /Task type: scout/);
      assert.equal(store.state.workers.at(-1).scout, true); assert.equal(store.state.workers.at(-1).name, "Scout bee 1");
      await run({ taskType: "audit", provider: "codex" }); // a Queen suggestion never pulls a scout off the Scout slot
      assert.deepEqual([calls.at(-1).id, calls.at(-1).model], ["claude", "claude-sonnet-5-5"]);

      store.updateSettings({ taskModels: { scout: { providerId: "gclaude", model: "claude-sonnet-5-5", effort: "low" } } });
      await run({ taskType: "read" });
      assert.deepEqual([calls.at(-1).id, calls.at(-1).model, calls.at(-1).effort, calls.at(-1).readOnly], ["gclaude", "claude-sonnet-5-5", "low", true]);

      store.setPriority({ id: "gclaude", prio: "save" });
      await run({ taskType: "scout" });
      assert.equal(calls.at(-1).id, "claude", "SAVE-locked Scout seat -> next read_heavy seat in drag order");
      assert.equal(calls.at(-1).readOnly, true);
      assert.ok(!calls.some((c) => c.id === "fable"), "never Fable");

      await run({ taskType: "code" }); // ordinary bees keep the normal drag-order routing
      assert.equal(calls.at(-1).id, "codex"); assert.equal(calls.at(-1).model, null);
    } finally { fs.rmSync(d, { recursive: true, force: true }); fs.rmSync(projDir, { recursive: true, force: true }); }
  });

  test("Settings › Task Routing markup: the toggle and the Scout / Big Reads picker sit together in the routing section", () => {
    const src = read("web", "settings_modal.js");
    for (const s of ["Auto-delegate bulky reads &amp; scouting", "Scout / Big Reads model", "data-autodelegate", "data-scout-model", "data-scout-effort", "data-scout-reset", "${scoutRoutingHtml(s, getState().modelCatalog)}", "persist({ autoDelegateReads: e.target.checked })"]) assert.ok(src.includes(s), s);
    const routing = src.slice(src.indexOf('} else if (section === "routing") {'), src.indexOf('} else if (section === "voice") {'));
    assert.ok(routing.includes("scoutRoutingHtml") && routing.includes("data-autodelegate"), "inside the routing section");
  });
});

describe("v1.2.30 All Hives model", () => {
  const projects = [{ id: "p1", name: "acme-web-app" }, { id: "p2", name: "mobile-client" }, { id: "p3", name: "billing-service" }];
  const threads = [{ id: "t1", projectId: "p1" }, { id: "t2", projectId: "p2" }, { id: "t3", projectId: "p3", pendingApproval: { id: "x" } }];
  test("one hive per project with working / idle / awaiting state, capped worker hexes, wave badge", () => {
    const workers = [
      { id: "a", threadId: "t1", status: "working", providerId: "codex", startedAt: 5 }, { id: "b", threadId: "t1", status: "working", providerId: "claude", startedAt: 6 },
      { id: "q", threadId: "t1", role: "queen", status: "working" }, { id: "c", threadId: "t2", status: "working", providerId: "gclaude" },
      ...Array.from({ length: 20 }, (_, i) => ({ id: `d${i}`, threadId: "t2", status: "done", endedAt: i })), { id: "orphan", status: "working" },
    ];
    const h = hiveModel({ projects, threads, workers, activeProjectId: "p2", planned: { p1: { title: "Wave 4", done: 2, total: 5 } } });
    assert.deepEqual(h.map((x) => [x.name, x.working, x.active, x.awaiting]), [["acme-web-app", 2, false, false], ["mobile-client", 1, true, false], ["billing-service", 0, false, true]]);
    assert.equal(h[1].workers.length, HIVE_MAX_WORKERS); assert.equal(h[1].workers[0].id, "c", "working bees first"); assert.equal(h[1].total, 21);
    assert.deepEqual(h[0].wave, { title: "Wave 4", done: 2, total: 5 }); assert.equal(h[2].wave, null);
    assert.ok(!h[0].workers.some((w) => w.role === "queen"));
    assert.equal(threadAwaitsUser({}, [{ meta: { questions: { status: "pending" } } }]), true);
    assert.equal(threadAwaitsUser({}, [{ meta: { permission: { status: "approved" } } }]), false);
    assert.deepEqual(GRAPH_MODES, ["project", "all"]);
  });
  test("balanced grid for 1 .. 9 hives", () => {
    assert.deepEqual([hiveGrid(1, 1200, 400).cols, hiveGrid(1, 1200, 400).rows], [1, 1]);
    assert.deepEqual([hiveGrid(3, 1200, 400).cols, hiveGrid(3, 1200, 400).rows], [3, 1]);
    const g5 = hiveGrid(5, 1200, 500); assert.ok(g5.cols * g5.rows >= 5 && g5.rows <= 2, JSON.stringify(g5));
    const g9 = hiveGrid(9, 900, 900); assert.deepEqual([g9.cols, g9.rows], [3, 3]);
  });
});

/** Seed the synthetic 3-project scene: acme-web-app 2 working, mobile-client 1 working, billing-service idle. */
function seedHives(store, acmeId) {
  const ago = (s) => Date.now() - s * 1000;
  const [mobile, billing] = ["mobile-client", "billing-service"].map((n) => store.state.projects.find((p) => p.name === n));
  const acmeThread = store.state.threads.find((t) => t.projectId === acmeId && !t.importedFrom);
  const tm = store.addThread({ projectId: mobile.id, title: "Offline sync" });
  const tb = store.addThread({ projectId: billing.id, title: "Invoice exports" });
  store.upsertWorker({ id: "w-acme-scout", name: "Scout bee 1", threadId: acmeThread.id, role: "worker", providerId: "claude", model: "claude-sonnet-5-5", task: "Scan the auth module for stale token paths", status: "working", startedAt: ago(70), readOnly: true, scout: true });
  store.upsertWorker({ id: "w-mobile-sync", name: "Sync fix", threadId: tm.id, role: "worker", providerId: "codex", task: "Retry offline queue uploads", status: "working", startedAt: ago(45) });
  store.upsertWorker({ id: "w-mobile-done", name: "Icons pass", threadId: tm.id, role: "worker", providerId: "gclaude", task: "Refresh app icons", status: "done", startedAt: ago(4000), endedAt: ago(3600) });
  for (const [i, p] of ["qwen", "codex"].entries()) store.upsertWorker({ id: `w-bill-${i}`, name: ["Tax rules", "CSV export"][i], threadId: tb.id, role: "worker", providerId: p, task: "Billing chores", status: "done", startedAt: ago(9000 + i * 100), endedAt: ago(8000 + i * 100) });
  return { mobile, billing };
}

describe("v1.2.30 Board & Graph All Hives + Scout settings (real headless Chrome 1440x900)", { skip: findBrowser() ? false : "no Chrome / Edge found" }, () => {
  test("All Hives renders 3 clusters with active / idle styling, clicking a hive switches project; two proofs", async () => {
    const demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app", "mobile-client", "billing-service"] }, serverOptions: { requireAuth: true } });
    let page = null;
    try {
      const store = demo.app.store;
      // keep only bees tied to the three hives (the demo's unthreaded extras are not part of this scene)
      store.state.workers = store.state.workers.filter((w) => w.threadId || w.role === "queen");
      const { mobile, billing } = seedHives(store, demo.projectId);
      store.save();

      page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1440, height: 900 });
      await page.waitFor("document.readyState === 'complete' && !!window.__hmd && document.querySelectorAll('#dock .dock-pane').length > 0", 30000);
      await page.evaluate(`window.__hmd.dock.activate("board")`);
      await page.evaluate(`(() => { for (const id of window.__hmd.dock.visiblePanels()) if (!["board", "threads"].includes(id)) window.__hmd.dock.dockPanel(id); return true; })()`);
      await page.waitFor(`!!document.querySelector('#view-board [data-graph-mode="all"]') && document.querySelector('#view-board canvas').clientWidth > 0`, 15000);
      const seg = await page.evaluate(`[...document.querySelectorAll('#view-board .hive-seg button')].map((b) => [b.textContent, b.classList.contains('on')])`);
      assert.deepEqual(seg, [["This Project", true], ["All Hives", false]], "This Project is the default");
      await page.evaluate(`document.querySelector('#view-board [data-graph-mode="all"]').click(), true`);
      await page.waitFor(`window.__hmd.board.getMode() === "all" && window.__hmd.board.hiveClusters().length === 3`, 10000);
      await page.evaluate(`(() => { document.querySelectorAll(".dock-undo").forEach((c) => { c.hidden = true; }); const t = document.getElementById("tooltip"); if (t) t.hidden = true; return true; })()`);
      await page.hoverAt(1400, 860);
      await sleep(900); // per-project wave plans load + a few animation frames
      const hv = await page.evaluate(`window.__hmd.board.hiveClusters()`);
      assert.deepEqual(hv.map((c) => c.name), ["acme-web-app", "mobile-client", "billing-service"]);
      assert.deepEqual(hv.map((c) => [c.working, c.glowing]), [[2, true], [1, true], [0, false]], "active hives glow, the idle one rests");
      assert.deepEqual(hv.map((c) => c.active), [true, false, false]);
      assert.ok(hv[0].wave && /Wave 4/.test(hv[0].wave.title), "active wave badge on acme-web-app");
      // distinct, non-overlapping clusters, all inside the canvas
      const cv = await page.evaluate(`(() => { const r = document.querySelector('#view-board canvas').getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; })()`);
      for (const c of hv) assert.ok(c.sx - c.sr >= -2 && c.sx + c.sr <= cv.w + 2 && c.sy - c.sr >= 0 && c.sy + c.sr <= cv.h + 2, `${c.name} inside the canvas`);
      for (let i = 0; i < hv.length; i++) for (let j = i + 1; j < hv.length; j++) assert.ok(Math.hypot(hv[i].sx - hv[j].sx, hv[i].sy - hv[j].sy) > hv[i].sr + hv[j].sr - 1, "clusters do not overlap");
      const lit = await page.evaluate(`(() => { const c = document.querySelector('#view-board canvas'); const g = c.getContext('2d'); const d = devicePixelRatio || 1;
        return window.__hmd.board.hiveClusters().map((h) => { const p = g.getImageData(Math.round(h.sx * d), Math.round((h.sy - h.sr * 0.95) * d), 1, 1).data; return p[0] + p[1] + p[2]; }); })()`);
      assert.equal(lit.length, 3);

      const shot1 = await page.screenshot(path.join(proofDir(), "v1230_multihive_graph_proof.png"));
      const png1 = fs.readFileSync(shot1);
      assert.deepEqual([png1.readUInt32BE(16), png1.readUInt32BE(20)], [1440, 900], "full-window 1440x900 PNG");

      // click the billing-service hive (its Queen hex) -> switches project, keeps All Hives
      const b = hv[2];
      await page.click(Math.round(cv.x + b.sx), Math.round(cv.y + b.sy));
      await page.waitFor(`window.__hmd.board.hiveClusters().find((c) => c.name === "billing-service")?.active === true`, 8000);
      const deadline = Date.now() + 8000;
      while (store.state.activeProjectId !== billing.id && Date.now() < deadline) await sleep(80);
      assert.equal(store.state.activeProjectId, billing.id, "server-side active project switched");
      assert.equal(await page.evaluate(`window.__hmd.board.getMode()`), "all", "graph mode kept");
      await page.evaluate(`window.__hmd.board.selectHive(${JSON.stringify(mobile.id)})`);
      const d2 = Date.now() + 8000;
      while (store.state.activeProjectId !== mobile.id && Date.now() < d2) await sleep(80);
      assert.equal(store.state.activeProjectId, mobile.id);
      // This Project restores the single-project view
      await page.evaluate(`document.querySelector('#view-board [data-graph-mode="project"]').click(), true`);
      assert.equal(await page.evaluate(`window.__hmd.board.getMode()`), "project");

      // Settings › Smart Capability Routing: Auto-delegate toggle + Scout / Big Reads picker
      await page.evaluate(`document.querySelector('#btnSettings').click(), true`);
      await page.waitFor(`!!document.querySelector('[data-task-routing] [data-scout-model]')`, 8000);
      const st = await page.evaluate(`(() => { const s = document.querySelector('[data-task-routing]'); const m = s.querySelector('[data-scout-model]');
        return { on: s.querySelector('[data-autodelegate]').checked, label: s.querySelector('.toggle span').textContent, model: m.value, text: m.selectedOptions[0].textContent, effort: s.querySelector('[data-scout-effort]').value }; })()`);
      assert.equal(st.on, true); assert.match(st.label, /Auto-delegate bulky reads & scouting/);
      assert.deepEqual([st.model, st.text, st.effort], ["claude::claude-sonnet-5-5", "Sonnet 5.5", "medium"]);
      await page.evaluate(`document.querySelector('.modal [data-sec="routing"]').click(), true`);
      await sleep(900);
      await page.evaluate(`(() => { const b = document.querySelector('.set-body'); const el = document.querySelector('[data-routing-sec]');
        const sec = document.querySelector('[data-task-routing]'); const act = document.querySelector('.set-actions');
        b.scrollTop += sec.getBoundingClientRect().bottom - (b.getBoundingClientRect().bottom - (act ? act.offsetHeight : 0)) + 44;
        const t = document.getElementById("tooltip"); if (t) t.hidden = true; document.querySelectorAll(".dock-undo").forEach((c) => { c.hidden = true; }); return true; })()`);
      await sleep(400);
      const inView = await page.evaluate(`(() => { const r = document.querySelector('[data-task-routing]').getBoundingClientRect(); const u = document.querySelector('[data-content="rules"]').getBoundingClientRect(); const b = document.querySelector('.set-body').getBoundingClientRect(); const a = document.querySelector('.set-actions').offsetHeight; return r.top >= b.top && r.bottom <= b.bottom - a && (u.height === 0 || u.top >= b.bottom - a - 60); })()`);
      if (!inView) console.log("# frame", await page.evaluate(`JSON.stringify([document.querySelector("[data-task-routing]").getBoundingClientRect(), document.querySelector("[data-content=rules]").getBoundingClientRect(), document.querySelector(".set-actions").getBoundingClientRect()].map((r) => [Math.round(r.top), Math.round(r.bottom)]))`));
      assert.equal(inView, true, "Task Routing section fully on screen (and the User Rules section below the fold) for the proof");
      const shot2 = await page.screenshot(path.join(proofDir(), "v1230_scout_routing_settings_proof.png"));
      const png2 = fs.readFileSync(shot2);
      assert.deepEqual([png2.readUInt32BE(16), png2.readUInt32BE(20)], [1440, 900]);

      // the picker and toggle save immediately
      await page.evaluate(`(() => { const m = document.querySelector('[data-scout-model]'); m.value = "codex::o4-mini"; m.dispatchEvent(new Event('change')); return true; })()`);
      const d3 = Date.now() + 8000;
      while (store.state.settings.taskModels.scout.providerId !== "codex" && Date.now() < d3) await sleep(80);
      assert.deepEqual(store.state.settings.taskModels.scout, { providerId: "codex", model: "o4-mini", effort: "medium" });
      await page.waitFor(`!!document.querySelector('[data-autodelegate]')`, 5000);
      await page.evaluate(`(() => { const i = document.querySelector('[data-autodelegate]'); i.checked = false; i.dispatchEvent(new Event('change')); return true; })()`);
      const d4 = Date.now() + 8000;
      while (store.state.settings.autoDelegateReads !== false && Date.now() < d4) await sleep(80);
      assert.equal(store.state.settings.autoDelegateReads, false);
      console.log(`# proofs ${shot1} | ${shot2}`);
      assert.deepEqual(page.errors.filter((e) => !/favicon|ERR_ABORTED/i.test(String(e))), [], "no page errors");
    } finally {
      const removed = await page?.close();
      assert.notEqual(removed, false, "temp Chrome profile removed");
      try { await demo.close(); } catch { /* closed */ }
      await rmDirRetry(demo.dataDir);
    }
  });
});
