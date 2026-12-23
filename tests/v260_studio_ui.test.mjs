// v2.6.0 Hive Studio frontend: pure rendering of the Bees departments, Hive View (macro + micro), Studio Setup, Council
// and the in-chat cards, plus the wiring contract (endpoints, SSE names, locked labels). Synthetic data only.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { beesHtml, beesStripHtml, sortDepts, deptStatus, BEE_SECTIONS } from "../web/bees_panel.js";
import { studioBarHtml, enablePromptHtml, macroHtml, microHtml, hiveGeometry, filterRooms, leadInspectorHtml, roomWorkers, STUDIO_SUBS } from "../web/studio_hive_view.js";
import { studioSetupHtml, overlapWarnings, cleanFolder, suggestedSlot, iconPickerHtml, SOFT_HINT_ABOVE } from "../web/studio_setup.js";
import { climbArmCardHtml, scorecardHtml, firstRenderCardHtml, restoreCardHtml, jobReviewCardHtml, pausedBuzzCardHtml, pausedClimbCardHtml, waxSealText, studioChatCards, climbDelta, climbProgress, jobPhase, createStudioCards } from "../web/hill_card.js";
import { councilViewHtml, councilRunHtml, councilQuoteHtml, councilProgress, isRunOutdated } from "../web/studio_council_view.js";
import { kanbanBoardHtml, deptBadgeColor } from "../web/kanban_board.js";
import { workersToKanbanCards } from "../web/v2_ui_bridge.js";
import { studioSearchItems, rankItems } from "../web/quick_search.js";
import { ACTION_BY_ID, DEFAULT_KEYBINDS } from "../web/keybinds.js";
import { STUDIO_PRESETS, STUDIO_ADDONS, STUDIO_ICON_PALETTE } from "../server/studio_presets.mjs";

const read = (...p) => fs.readFileSync(path.join(import.meta.dirname, "..", ...p), "utf8");
const count = (s, re) => (s.match(re) || []).length;
const NOW = 1_800_000_000_000;
const XSS = `<img src=x onerror="alert(1)">'`;
const WORKERS = [
  { id: "queen_1", role: "queen", status: "working", startedAt: NOW - 61000, task: "Review wave" },
  { id: "w_a", name: "auth-sync", providerId: "gclaude", effort: "high", status: "working", startedAt: NOW - 125000, lastActivityAt: NOW - 9000, task: "Sync <auth>" },
  { id: "w_b", name: "cache-warm", providerId: "codex", effort: "medium", status: "queued", queuedAt: NOW - 5000 },
  { id: "w_c", name: "cache-fix", providerId: "claude", effort: "medium", status: "done", startedAt: NOW - 90000, endedAt: NOW - 30000, summary: "Fixed" },
  { id: "w_d", name: "bad", providerId: "qwen", status: "failed", startedAt: NOW - 90000, endedAt: NOW - 40000, error: "boom" },
];
const dept = (i, o = {}) => ({ id: `d${i}`, name: `Dept ${i}`, icon: "🧩", scope: `Scope ${i}`, owns: [`src/d${i}`], sort: i, status: "idle", activeWorkerCount: 0, doneTaskCount: 0, totalTaskCount: 0, launchesUsed: 0, memoryCount: 0, memoryMode: "inherit", climbMode: "inherit", ...o });
const depts = (n) => Array.from({ length: n }, (_, i) => dept(i, i === 0 ? { status: "working", activeWorkerCount: 2 } : i === 1 ? { status: "reviewing" } : {}));

describe("Bees panel", () => {
  test("Studio off / null is byte-identical to v2.5.4", () => {
    const sha = (s) => createHash("sha256").update(s).digest("hex");
    // recorded from the untouched v2.5.4 module with these exact fixtures
    const V254 = [[WORKERS, {}, "9e91295335b149037de0e989d40545d8eb9c697b0f2ffa870180a2cc2b48413b"], [[], {}, "184d5fee6391190d499cdd3f625e40bfd373561522198d78966bbe012d0ea4b3"], [WORKERS, { finishedOpen: false }, "28bee99be95f9fa85a34c436cbfd875fa6c1cae3bc2a89429465f07723631d95"]];
    for (const [w, o, want] of V254) {
      const opts = { now: NOW, ...o }; const base = beesHtml(w, opts);
      assert.equal(sha(base), want);
      for (const studio of [null, undefined, { enabled: false, departments: depts(9) }]) assert.equal(beesHtml(w, { ...opts, studio }), base);
    }
    assert.deepEqual([...BEE_SECTIONS], ["queen", "queued", "buzzing", "finished"]);
    assert.equal(beesStripHtml({}), beesStripHtml({ studioActive: null }));
  });

  test("departments sit between Queen and Queued, expand with aria-expanded and never use a <select>", () => {
    const studio = { enabled: true, departments: [...depts(3), dept(7, { status: "blocked", name: XSS, currentTask: XSS })], openDepts: new Set(["d0"]), idleOpen: false };
    const html = beesHtml([...WORKERS, { id: "w_e", name: "rain", providerId: "codex", status: "working", deptId: "d0" }], { now: NOW, studio });
    const order = [...html.matchAll(/<section class="bz-sec[^"]*" data-sec="(\w+)"/g)].map((m) => m[1]);
    assert.deepEqual(order, ["queen", "departments", "queued", "buzzing", "finished"]);
    assert.doesNotMatch(html, /<select/); assert.doesNotMatch(html, /<img/);
    assert.match(html, /⬢ Studio · 3 active/);
    assert.match(html, /<button type="button"[^>]*data-dept-toggle="d0" aria-expanded="true"/); assert.match(html, /data-dept-toggle="d1" aria-expanded="false"/);
    assert.match(html, /data-dept-bee="w_e"/); assert.match(html, /data-dept-open="d0"/); assert.match(html, /data-dept-peek="d0"/);
    assert.match(html, /data-st="studio"[^]*<b>3<\/b> Active/);
  });

  test("with Studio on every section shares one scroller, so a short pane shows Departments instead of folding to the strip", () => {
    const html = beesHtml(WORKERS, { now: NOW, studio: { enabled: true, departments: depts(3) } }); const css = read("web", "styles.css");
    assert.match(html, /^<div class="bz-scroll" data-bz-scroll>/); assert.ok(html.lastIndexOf("</section></div>") < html.indexOf("data-bz-strip"), "the strip stays outside the scroller"); assert.doesNotMatch(beesHtml(WORKERS, { now: NOW }), /bz-scroll/);
    assert.match(css, /\.bz-scroll > \.bz-sec\[data-sec\]\[data-sec\] \{ flex: none; min-height: 0; overflow: visible; \}/); assert.match(css, /\[data-orient="horizontal"\] \.bz-scroll \{ display: grid; grid-auto-rows: max-content;/);
  });

  test("order: blocked, active, queued, pinned, idle; archived is left out", () => {
    const list = [dept(0), dept(1, { pinned: true }), dept(2, { totalTaskCount: 2 }), dept(3, { status: "working" }), dept(4, { status: "blocked" }), dept(5, { archivedAt: 1 })];
    assert.deepEqual(sortDepts(list).map((d) => d.id), ["d4", "d3", "d2", "d1", "d0"]);
  });

  test("idle departments collapse; the search box appears above 8 and finds idle ones", () => {
    const html = (n, o = {}) => beesHtml([], { now: NOW, studio: { enabled: true, departments: depts(n), ...o } });
    assert.match(html(10), /data-dept-idle aria-expanded="false"[^]*Idle departments \(8\)/); assert.doesNotMatch(html(10), /data-dept="d9"/);
    assert.match(html(10, { idleOpen: true }), /data-dept="d9"/);
    assert.doesNotMatch(html(8), /data-dept-filter/); assert.match(html(9), /<input type="search"[^>]*data-dept-filter/);
    const q = html(10, { query: "dept 9" }); assert.match(q, /data-dept="d9"/); assert.doesNotMatch(q, /data-dept="d0"/);
    assert.match(html(0), /No departments yet/);
  });

  test("run lines are status only: job-scoped stops, nothing that arms", () => {
    const activeJob = { id: "j", climb: { runId: "c", status: "running", attempt: 3, maxAttempts: 5 }, everBuzz: { runId: "e", status: "resting", cycle: 3, maxCycles: 12, resting: true } };
    const html = beesHtml([], { now: NOW, studio: { enabled: true, departments: depts(2), activeJob } });
    assert.match(html, /🐝 Ever-Buzz \(∞\)<\/b> · Cycle 3\/12 · Resting \(0 tokens\)/); assert.match(html, /🍯 Honey Climb<\/b> · Attempt 3\/5/);
    assert.match(html, />Stop after this cycle</); assert.match(html, />Stop job now</);
    assert.doesNotMatch(html, /data-climb-arm|role="switch"|type="checkbox"/);
    const proposed = beesHtml([], { now: NOW, studio: { enabled: true, departments: [], activeJob: { id: "j", climb: { runId: "c", awaitingArm: true, status: "proposed" } } } });
    assert.doesNotMatch(proposed, /data-job-stop/);
  });
});

describe("Hive View: macro", () => {
  for (const n of [0, 1, 3, 8, 30, 50]) test(`${n} departments: one flat grid of equal rooms`, () => {
    const html = macroHtml({ departments: depts(n), queen: { label: "Opus 5.6 High", working: true }, job: null });
    const g = hiveGeometry(n);
    assert.equal(count(html, /data-room="/g), n); assert.equal(count(html, /data-hive-grid/g), 1);
    assert.match(html, /👑 Queen's Chamber/); assert.match(html, /Opus 5\.6 High · Reviewing/); assert.match(html, /🍯 Wax Seal<\/b><span>Ready</);
    if (n) { // every tile gets its size from the one grid track; no tile carries its own size or a rank
      assert.match(html, new RegExp(`grid-template-columns:repeat\\(${g.cols}, ${g.rw}px\\);grid-auto-rows:${g.rh}px`));
      const rooms = html.match(/<button type="button" class="hs-room[^>]*>/g); assert.equal(rooms.length, n); for (const r of rooms) assert.doesNotMatch(r, /style=|span|boss|lead/);
    } else assert.match(html, /No departments yet/);
    assert.doesNotMatch(html, /<line[\s>]|<polyline|<canvas|connector|data-parent/);
    assert.ok(g.gridW <= (g.full - g.wall) * 2, "rooms stay inside the hive walls"); assert.ok(g.gridTop + g.gridH <= g.sealTop && g.sealTop + 54 < g.shellBottom);
    assert.match(html, new RegExp(`${n} Departments? \\(${Math.min(n, 2)} active · ${Math.max(0, n - 2)} idle\\)`));
  });

  test("columns: 1-3 up to 9 rooms, 4-5 above", () => {
    for (let n = 1; n <= 9; n++) assert.ok(hiveGeometry(n).cols <= 3); for (const n of [10, 16, 17, 30, 50]) assert.ok([4, 5].includes(hiveGeometry(n).cols));
  });

  test("status pills, glow only on active rooms, live Wax Seal and escaping", () => {
    const list = [dept(0, { status: "working", activeWorkerCount: 2 }), dept(1, { status: "climb" }), dept(2, { status: "reviewing" }), dept(3, { name: XSS, icon: XSS, scope: XSS })];
    const job = { id: "j", status: "running", launchesUsed: 4, launchesMax: 24, waxSeal: { status: "passed", summary: "Guards 105/105" }, climb: { runId: "c", attempt: 3, maxAttempts: 5 } };
    const html = macroHtml({ departments: list, job });
    assert.match(html, /Working · 2 bees/); assert.match(html, /🍯 Climb 3\/5/); assert.match(html, /Reviewing/); assert.match(html, /Guards 105\/105 ✓/); assert.match(html, /4\/24 launches used/);
    assert.equal(count(html, /class="hs-room hs-\w+ on"/g), 3); assert.doesNotMatch(html, /<img/);
    assert.equal(deptStatus(dept(1, { activeWorkerCount: 1, status: "working" })).label, "Working · 1 bee");
  });

  test("All / Active / Idle filters and search", () => {
    const list = depts(30);
    assert.equal(filterRooms(list, { filter: "active" }).length, 2); assert.equal(filterRooms(list, { filter: "idle" }).length, 28); assert.equal(filterRooms(list, { query: "dept 29" }).length, 1);
    const bar = studioBarHtml({ sub: "hive", enabled: true, departments: list }); assert.match(bar, /All \(30\)/); assert.match(bar, /Active \(2\)/); assert.match(bar, /Idle \(28\)/); assert.match(bar, /Filter rooms…/); assert.match(bar, /\+ Add Dept/); assert.match(bar, /⚙ Studio Setup/);
    assert.doesNotMatch(studioBarHtml({ sub: "hive", enabled: true, departments: depts(8) }), /data-studio-filter/);
    assert.deepEqual(STUDIO_SUBS.map((x) => x[1]), ["Hive View", "Kanban", "Graph", "Council"]);
    assert.match(macroHtml({ departments: list, query: "zzz" }), /No room matches/);
  });

  test("Studio off shows the prompt with Enable Hive Studio", () => {
    assert.match(enablePromptHtml({ projectName: "demo" }), /data-studio-enable[^>]*>Enable Hive Studio</); assert.doesNotMatch(enablePromptHtml({}), /data-studio-enable/); assert.doesNotMatch(enablePromptHtml({ projectName: XSS }), /<img/);
  });
});

describe("Hive View: micro", () => {
  const d = dept(0, { name: "Weather", status: "climb", launchesUsed: 4, climbMode: "on", leadSuggestion: { providerId: "codex", label: "Astra Medium" } });
  const workers = [{ id: "w1", deptId: "d0", name: "rain-shader", providerId: "gclaude", effort: "high", status: "working", task: "Make rain faster", files: ["Source/Rain.cpp"], attempt: 2, worktree: { branch: "hmd/w1" } }, { id: "w2", deptId: "d0", name: "storm", providerId: "codex", status: "queued" }, { id: "w9", deptId: "other", name: "elsewhere", status: "working" }];
  const job = { id: "j", launchesMax: 24, climb: { runId: "c", kind: "constrained_perf_visual", status: "running", attempt: 3, maxAttempts: 5, baseline: 21.4, best: 17.9, unit: "ms", direction: "lower" } };
  const detail = { memory: [{ id: "m1", kind: "rule", text: "Never block the game thread", pinned: true }, { id: "m0", text: "old", supersededBy: "m1" }], pollenQueue: [{ id: "t1", status: "done", brief: "Fix flicker" }, { id: "t2", status: "working", brief: "Speed up rain" }, { id: "t3", status: "queued", brief: "Thunder" }], leadMessages: [{ role: "assistant", text: "On it" }] };

  test("room: crowned Lead bee, provider-coloured workers, halo, Pollen Queue", () => {
    const html = microHtml({ dept: d, job, detail, workers, color: (p) => (p === "gclaude" ? "#aa00ff" : "#00aa00") });
    assert.match(html, /← Back to Hive/); assert.match(html, /Lead: Astra Medium/); assert.match(html, /Spend: 4\/24/); assert.match(html, /Memory: 1 rule</); assert.match(html, /🍯 Climb ON/); assert.match(html, /⚙ Dept Settings/);
    assert.match(html, /data-lead-bee/); assert.match(html, /fill="#ffd54a"/, "the Lead wears the crown"); assert.match(html, /fill="#aa00ff"/);
    assert.match(html, /class="hs-bee sel" data-worker-sel="w1"/); assert.match(html, /class="hs-bee rest" data-worker-sel="w2"/); assert.doesNotMatch(html, /elsewhere/);
    assert.match(html, /🌼 Pollen Queue/); assert.deepEqual([...html.matchAll(/data-task-status="(\w+)"><i aria-hidden="true">(.)<\/i>/g)].map((m) => m[2]), ["✓", "●", "○"]);
  });

  test("the scene has the drawing's own shape, so bees stand on its floor; extra bees become chips", () => {
    const many = Array.from({ length: 9 }, (_, i) => ({ id: "x" + i, deptId: "d0", name: "bee-" + i, status: "working" })); const html = microHtml({ dept: d, workers: many });
    const [, w, h] = /class="hs-roomsvg" viewBox="0 0 (\d+) (\d+)"/.exec(html); assert.ok(read("web", "styles.css").includes(`.hs-scene { position: relative; width: min(100cqw, calc(100cqh * ${w} / ${h})); aspect-ratio: ${w} / ${h};`));
    assert.equal(count(html, /class="hs-bee[^"]*" data-worker-sel/g), 5); assert.equal(count(html, /class="hs-chip" data-worker-sel/g), 4);
    const floor = /<polygon points="([^"]+)" fill="#23252a"/.exec(html)[1].split(" ").map((p) => p.split(",").map(Number)); const inside = (x, y) => floor.reduce((c, [x1, y1], i) => { const [x2, y2] = floor[(i + 1) % floor.length]; return (y1 > y) !== (y2 > y) && x < ((x2 - x1) * (y - y1)) / (y2 - y1) + x1 ? !c : c; }, false);
    for (const m of html.matchAll(/data-worker-sel="x\d" aria-pressed="\w+" style="left:(\d+)%;top:(\d+)%/g)) assert.ok(inside((m[1] / 100) * w, (m[2] / 100) * h), `${m[1]}%, ${m[2]}% is on the floor`);
  });

  test("Selected Worker inspector shows measured gates only", () => {
    const html = microHtml({ dept: d, job, detail, workers, live: "median 17.9ms" });
    assert.match(html, /Performance Gate[^]*21\.4 → 17\.9 ms[^]*-16\.4%/); assert.match(html, /Visual Ref Gate[^]*Not checked yet/); assert.match(html, /Source\/Rain\.cpp/); assert.match(html, /attempt 2/); assert.match(html, /median 17\.9ms/); assert.match(html, /data-wt-diff="w1"/); assert.match(html, /data-stop="w1"[^>]*>Stop ■/);
    assert.doesNotMatch(html, /\d+% match/i);
  });

  test("Dept Lead & Memory inspector: pin, add, clear, folders, read-only messages", () => {
    const html = microHtml({ dept: d, detail, workers, tab: "lead" });
    assert.match(html, /Dept Lead &amp; Memory \(1\)/); assert.match(html, /Never block the game thread/); assert.doesNotMatch(html, />old</); for (const a of ["data-mem-pin", "data-mem-form", "data-mem-clear", "data-mem-edit"]) assert.ok(html.includes(a), a);
    assert.match(html, /src\/d0/); assert.match(html, /On it/); assert.match(leadInspectorHtml({ dept: d, error: "This room could not be loaded: HTTP 404" }), /HTTP 404[^]*data-detail-retry/);
  });

  test("escaping everywhere, live worker data wins, a deleted department is handled", () => {
    const evil = { ...dept(0, { name: XSS, icon: XSS, currentTask: XSS, owns: [XSS] }) }; const bad = [{ id: XSS, deptId: "d0", name: XSS, providerId: XSS, status: "working", task: XSS, error: XSS, files: [XSS] }];
    for (const tab of ["worker", "lead"]) assert.doesNotMatch(microHtml({ dept: evil, workers: bad, tab, live: XSS, memText: XSS, detail: { memory: [{ id: XSS, text: XSS, kind: XSS }], pollenQueue: [{ brief: XSS, status: XSS }], leadMessages: [{ role: XSS, text: XSS }] } }), /<img/);
    assert.equal(roomWorkers("d0", [{ id: "w1", deptId: "d0", status: "done" }], [{ id: "w1", status: "working" }])[0].status, "done");
    assert.match(microHtml({ dept: null }), /This department is gone/);
  });
});

describe("Studio Setup", () => {
  const model = (o = {}) => ({ projectName: "demo", studio: { enabled: true, workspace: "in_place_checkpointed", memoryEnabled: true }, departments: depts(3), presets: STUDIO_PRESETS, addons: STUDIO_ADDONS, icons: STUDIO_ICON_PALETTE, presetKeys: new Set(["combat", "ai"]), selected: "d0", ui: {}, ...o });
  test("presets, workspace, exactly the three opt-in switches", () => {
    const html = studioSetupHtml(model());
    assert.deepEqual([...html.matchAll(/data-preset="\w+"[^>]*>([^<]+)</g)].map((m) => m[1]), ["Game Dev", "Web App", "Desktop App", "Blank"]);
    assert.deepEqual([...html.matchAll(/class="hs-switch">.*?data-cfg="(\w+)"( checked)?/g)].map((m) => [m[1], Boolean(m[2])]), [["memoryEnabled", true], ["honeyClimbEnabled", false], ["everBuzzEnabled", false]]);
    assert.match(html, /<option value="in_place_checkpointed" selected>/); assert.match(html, /16 AI launches per department, 24 to 240 per job · 85% Lead cap · 1 writer per project/);
  });
  test("editor: title, icon, folders, Lead, suggestion Use, overrides, structure actions", () => {
    const list = [dept(0, { leadSlot: { providerId: "claude", model: "m1", effort: "medium" }, leadSuggestion: { providerId: "claude", suggestedProviderId: "codex", suggestedModel: "gpt", suggestedEffort: "medium", suggestedLabel: "Astra Medium", suggestedReason: "separate quota" } }), dept(1)];
    const html = studioSetupHtml(model({ departments: list, catalog: [{ label: "Claude Code", models: [{ providerId: "claude", model: "m1", label: "Model One" }] }] }));
    for (const a of ['data-dept-field="name"', 'data-dept-field="scope"', "data-icon-toggle", "data-own-text", "data-own-remove", "data-dept-lead", "data-lead-use", 'data-dept-field="memoryMode"', 'data-dept-field="climbMode"', 'data-panel="split"', 'data-panel="merge"', 'data-panel="delete"', "data-archive", "data-duplicate", 'data-move="1"']) assert.ok(html.includes(a), a);
    assert.match(html, /Suggested: <b>Astra Medium<\/b>/); assert.match(html, /value="claude::m1" selected>Model One/);
    assert.deepEqual(suggestedSlot(list[0].leadSuggestion), { providerId: "codex", model: "gpt", effort: "medium" }); assert.equal(suggestedSlot({ providerId: "codex", label: "Auto pick", suggestedModel: null, suggestedLabel: null }), null);
  });
  test("icon picker is searchable and takes a pasted emoji", () => {
    assert.match(iconPickerHtml({ icons: STUDIO_ICON_PALETTE, query: "weather" }), /data-icon="🌦️"/); assert.equal(count(iconPickerHtml({ query: "weather" }), /data-icon="/g), 1); assert.match(iconPickerHtml({ query: "🦖" }), /Use 🦖/); assert.match(iconPickerHtml({ query: "zzzz" }), /No icon found/);
  });
  test("preset preview: pick departments, existing ones cannot be added twice, repo suggestions", () => {
    const html = studioSetupHtml(model({ departments: [dept(0, { name: "Combat & Abilities" })], presetId: "game_dev", previewOpen: true, scan: { data: { coveragePct: 82, suggestions: [{ path: "Source/AI", name: "AI", files: 12 }], warnings: ["Two folders look generated"] } } }));
    assert.match(html, /data-preset-key="combat" disabled/); assert.match(html, />Add 1 department</); assert.match(html, /82% of your source files covered/); assert.match(html, /data-suggest-add="0"/); assert.match(html, /Two folders look generated/);
  });
  test("overlap warnings: same folder and shared folders are errors, nesting is only a note", () => {
    const list = [dept(0, { owns: ["Source\\Weather\\**"] }), dept(1, { owns: ["source/weather"] }), dept(2, { owns: ["Source/Weather/Rain", "Config/Game"] })]; const w = overlapWarnings(list, ["Config"]);
    assert.equal(w.filter((x) => x.level === "error").length, 2); assert.equal(w.filter((x) => x.level === "info").length, 2);
    assert.equal(cleanFolder("./Source/Weather/**"), "Source/Weather"); for (const bad of ["", ".", "../x", "C:\\x", "/etc", "a/../b", "a/*/b"]) assert.equal(cleanFolder(bad), "", bad);
    assert.equal(overlapWarnings([dept(0, { owns: ["a"] }), dept(1, { owns: ["a"], archivedAt: 5 })]).length, 0);
  });
  test("soft hint only above 20 departments, dismissible, never a limit; 50 rows render", () => {
    assert.equal(SOFT_HINT_ABOVE, 20); assert.doesNotMatch(studioSetupHtml(model({ departments: depts(20) })), /data-soft-hint/);
    const html = studioSetupHtml(model({ departments: depts(50) })); assert.match(html, /data-soft-hint[^]*data-hint-dismiss/); assert.equal(count(html, /data-dept-row="/g), 50); assert.match(html, /data-dept-query/); assert.doesNotMatch(html, /data-dept-add[^>]*disabled/);
    assert.doesNotMatch(studioSetupHtml(model({ departments: depts(50), hintDismissed: true })), /data-soft-hint/);
  });
  test("delete asks where the memory goes; all text is escaped", () => {
    const list = [dept(0, { memoryCount: 3, name: XSS, scope: XSS, owns: [XSS], icon: XSS }), dept(1, { name: XSS })];
    assert.match(studioSetupHtml(model({ departments: list, ui: { panel: "delete" } })), /3 saved memories[^]*data-delete-go disabled/); assert.doesNotMatch(studioSetupHtml(model({ departments: list, ui: { panel: "delete", discard: true } })), /data-delete-go disabled/);
    for (const panel of [null, "split", "merge", "delete"]) assert.doesNotMatch(studioSetupHtml(model({ projectName: XSS, departments: list, query: "", ui: { panel, iconOpen: true, iconQuery: XSS, message: XSS, ownError: XSS, split: { name: XSS, memory: [{ id: XSS, text: XSS }] } } })), /<img/);
  });
});

describe("chat cards", () => {
  const spec = { title: "Suspension tick", goal: "Faster suspension", kind: "numeric", owns: ["Source/Vehicles/Suspension.cpp"], guards: [{ cmd: "node", args: ["guards.mjs"] }], verifier: { cmd: "bench.cmd", args: ["--suite=vehicles"], unit: "ms", target: 1.5, direction: "lower" }, limits: { attempts: 5, plateau: 2 } };
  const proposed = { runId: "c1", awaitingArm: true, status: "proposed", proposal: { spec, revisionHash: "rev1" } };
  test("Honey Climb arm card needs consent and a revision", () => {
    const html = climbArmCardHtml({ climb: proposed, dept: { name: "Vehicles" } });
    assert.match(html, /🍯 Honey Climb Proposed — Vehicles/); assert.match(html, /Requires Your Arm/); assert.match(html, /≤ 1\.5 ms/); assert.match(html, /bench\.cmd --suite=vehicles/); assert.match(html, /Source\/Vehicles\/Suspension\.cpp/); assert.match(html, /5 attempts max · stop after 2 without a gain/);
    assert.match(html, /data-climb-arm="c1" disabled/); assert.doesNotMatch(climbArmCardHtml({ climb: proposed, consent: true }), /data-climb-arm="c1" disabled/);
    assert.match(climbArmCardHtml({ climb: { ...proposed, proposal: { spec } }, consent: true }), /data-climb-arm="c1" disabled/); assert.match(climbArmCardHtml({ climb: { ...proposed, proposal: { spec: { ...spec, owns: [] }, revisionHash: "r" } }, consent: true }), /data-climb-arm="c1" disabled/);
  });
  test("arming sends exactly the reviewed spec, hash and named files, and only after the consent tick", async () => {
    const calls = []; const job = { id: "j", status: "running", climb: proposed };
    const cards = createStudioCards({ api: async (p, b) => { calls.push([p, b]); return {}; }, toast() {}, confirmBox: async () => true, getContext: () => ({ enabled: true, job, projectId: "p", departments: [] }), rerender() {} });
    const click = { target: { closest: (s) => (s === "[data-climb-arm]" ? {} : null) } };
    cards.onClick(click); assert.equal(calls.length, 0, "no consent, no request");
    cards.onChange({ target: { closest: (s) => (s === "[data-climb-consent]" ? { checked: true } : null) } }); cards.onClick(click); await new Promise((r) => setImmediate(r));
    assert.deepEqual(calls, [["/api/v2/honey-climb/arm", { runId: "c1", spec, revisionHash: "rev1", handsOffConsent: true, namedFiles: spec.owns }]]);
    job.climb = { ...proposed, proposal: { spec, revisionHash: "rev2" } }; cards.onClick(click); assert.equal(calls.length, 1, "a changed proposal needs a new consent");
  });
  test("scorecard + Ever-Buzz resting: 0 tokens and job-scoped stops", () => {
    const climb = { runId: "c", status: "running", goal: "Tick", baseline: 2.42, best: 1.68, unit: "ms", direction: "lower", target: 1.5, attempt: 4, maxAttempts: 5, plateau: 0, maxPlateau: 2, guardsOk: true, history: [{ attempt: 1, kept: true, median: 2.05 }, { attempt: 2, kept: false, median: 2.18 }] };
    const everBuzz = { runId: "e", status: "resting", resting: true, restReason: "build running", cycle: 3, maxCycles: 12, startedAt: NOW, deadlineAt: NOW + 4 * 3600000, fiveHPct: 41, fiveHCeiling: 70 };
    const html = scorecardHtml({ climb, everBuzz });
    assert.match(html, /🍯 Honey Climb \+ 🐝 Ever-Buzz \(∞\)/); assert.match(html, /2\.42 → 1\.68 ms/); assert.match(html, /-30\.6%/); assert.match(html, /#1 2\.05 ms kept/); assert.match(html, /#2 2\.18 ms reverted/); assert.match(html, /Resting \(0 tokens\)<\/b> <span>build running/); assert.match(html, /Cycle 3\/12 · 5h quota 41% of 70% ceiling/);
    assert.match(html, /data-run-kind="ever_buzz" data-run-id="e">Stop after this cycle</); assert.match(html, />Stop job now</); assert.doesNotMatch(html, /Wind Down|End Now/);
    assert.equal(climbDelta({ baseline: 2, best: null }), null); assert.equal(climbProgress({ baseline: 2, best: 1 }), null); assert.match(scorecardHtml({ climb: { runId: "c", status: "running" } }), /not measured yet/); assert.equal(scorecardHtml({ climb: { runId: "c", status: "done" } }), "");
  });
  test("a parked Ever-Buzz offers Resume (with and without a Studio job), and one click posts to its own endpoint", async () => {
    const run = { runId: "e1", status: "parked", reason: "quota", goal: "Finish the plan", cycle: 3, maxCycles: 12, deadlineAt: NOW + 1000 };
    const html = pausedBuzzCardHtml({ run, now: NOW }); assert.match(html, /quota limit/); assert.match(html, /data-buzz-resume="e1">Resume Ever-Buzz</); assert.match(html, /data-job-stop="now" data-run-kind="ever_buzz" data-run-id="e1"/); assert.match(html, /Cycle 3\/12/);
    assert.doesNotMatch(pausedBuzzCardHtml({ run, now: NOW + 2000 }), /data-buzz-resume/, "nothing to resume after the time limit"); assert.doesNotMatch(pausedBuzzCardHtml({ run: { ...run, runId: XSS, goal: XSS }, dept: { name: XSS }, error: XSS, now: NOW }), /<img/);
    const later = { ...run, deadlineAt: Date.now() + 3600000 }; const shown = (o) => studioChatCards({ enabled: true, threadId: "t", ...o }).join("");
    for (const status of ["parked", "paused_on_restart"]) assert.match(shown({ job: { id: null, everBuzz: { ...later, status } } }), /data-buzz-resume="e1"/);
    assert.match(shown({ job: { id: "j", status: "ready", everBuzz: later } }), /data-buzz-resume="e1"/); for (const status of ["running", "resting", "done", "stopped"]) assert.doesNotMatch(shown({ job: { id: null, everBuzz: { ...later, status } } }), /data-buzz-resume/);
    const calls = []; const cards = createStudioCards({ api: async (p, b) => { calls.push([p, b]); throw new Error("The 5-hour quota is full"); }, toast() {}, confirmBox: async () => true, getContext: () => ({ enabled: true, job: { id: null, everBuzz: later }, departments: [] }), rerender() {} });
    cards.onClick({ target: { closest: (s) => (s === "[data-buzz-resume]" ? { dataset: { buzzResume: "e1" } } : null) } }); await new Promise((r) => setImmediate(r));
    assert.deepEqual(calls, [["/api/v2/ever-buzz/e1/resume", {}]]); assert.match(cards.cards("t").join(""), /The 5-hour quota is full/, "a refusal is shown on the card");
  });
  test("first render waits for the user; without a picture nobody can say it looks right", () => {
    const on = (html, a) => new RegExp(`data-climb-decision="${a}"[^>]*>`).exec(html)[0].includes(" disabled") === false;
    const seen = firstRenderCardHtml({ climb: { runId: "c" }, imageUrl: "/api/v2/honey-climb/c/capture?v=1" }); assert.match(seen, /<img class="hs-render" src="\/api\/v2\/honey-climb\/c\/capture\?v=1"/); for (const a of ["continue", "approve", "stop"]) assert.ok(on(seen, a), a);
    const blind = firstRenderCardHtml({ climb: { runId: "c" } }); assert.equal(on(blind, "continue"), false); assert.ok(on(blind, "approve") && on(blind, "stop")); assert.match(blind, /could not be shown/);
  });
  /** One click on the element matched by `sel`; confirm is what the user answers. */
  const clicker = (job, { confirm = true, fail = null } = {}) => {
    const calls = []; const asked = []; const cards = createStudioCards({ api: async (p, b) => { calls.push([p, b]); if (fail) throw new Error(fail); return {}; }, toast() {}, confirmBox: async (o) => { asked.push(o); return confirm; }, getContext: () => ({ enabled: true, job, projectId: "p", threadId: "t", departments: [] }), rerender() {} });
    return { calls, asked, cards, click: async (sel, dataset) => { cards.onClick({ target: { closest: (s) => (s === sel ? { dataset } : null) } }); for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r)); } };
  };
  test("Stop on a Honey Climb goes to the climb, also when a Studio job is open", async () => {
    for (const job of [{ id: "job1", status: "ready" }, { id: null }]) {
      const c = clicker(job); await c.click("[data-job-stop]", { jobStop: "now", runKind: "honey_climb", runId: "c1" }); await c.click("[data-job-stop]", { jobStop: "after_cycle", runKind: "honey_climb", runId: "c1" });
      assert.deepEqual(c.calls, [["/api/v2/honey-climb/c1/decision", { action: "stop" }], ["/api/v2/honey-climb/c1/decision", { action: "stop", mode: "after_cycle" }]]);
    }
    const s = clicker({ id: "job1" }); await s.click("[data-job-stop]", { jobStop: "now", runKind: "studio", runId: "job1" }); assert.deepEqual(s.calls, [["/api/v2/studio/jobs/job1/stop", { mode: "now" }]]);
  });
  test("a paused climb has a card with Resume and Stop, with and without a Studio job, and says why Resume was refused", async () => {
    const climb = { runId: "c1", status: "parked", reason: "wind_down", goal: "Tick", best: 1.68, unit: "ms", attempt: 2, maxAttempts: 5, launchesUsed: 3, launchesMax: 24, branch: "hmd/climb_c1", setAside: { commit: "abcdef1234567890" } };
    const html = pausedClimbCardHtml({ climb }); assert.match(html, /🍯 Honey Climb paused/); assert.match(html, /Wind Down was switched on/); assert.match(html, /best checkpoint \(1\.68 ms\)/); assert.match(html, /set aside/); assert.match(html, /abcdef1234</); assert.match(html, /3\/24 AI launches/);
    assert.match(html, /data-climb-decision="continue" data-run-id="c1"/); assert.match(html, /data-job-stop="now" data-run-kind="honey_climb" data-run-id="c1"/); assert.doesNotMatch(pausedClimbCardHtml({ climb: { runId: XSS, goal: XSS, reason: `${XSS} x`, branch: XSS, setAside: { commit: XSS } }, dept: { name: XSS }, error: XSS }), /<img/);
    const show = (job) => studioChatCards({ enabled: true, job, threadId: "t" }).join("");
    for (const status of ["parked", "paused_on_restart"]) for (const job of [{ id: null }, { id: "j", status: "ready" }, { id: "j", status: "parked" }]) assert.match(show({ ...job, climb: { ...climb, status } }), /Resume Honey Climb/);
    for (const status of ["running", "waiting", "done", "stopped"]) assert.doesNotMatch(show({ id: null, climb: { ...climb, status } }), /Resume Honey Climb/);
    const c = clicker({ id: null, climb }, { fail: "Another autonomous job is already running" }); await c.click("[data-climb-decision]", { climbDecision: "continue", runId: "c1" });
    assert.deepEqual(c.calls, [["/api/v2/honey-climb/c1/decision", { action: "continue" }]]); assert.match(c.cards.cards("t").join(""), /Honey Climb paused[^]*already running/);
    assert.match(climbArmCardHtml({ climb: { ...proposed, reason: "Its settings changed while it was paused." } }), /settings changed[^]*arm it again/);
  });
  test("Wax Seal unverified: amber, never green, and Merge needs its own confirmation", async () => {
    const seal = { status: "unverified", summary: "No project check ran", skipped: ["test: node_modules is not installed here"] }; const job = { id: "j", status: "ready", workspace: "isolated_worktrees", waxSeal: seal };
    assert.equal(waxSealText(seal), "Unverified: no check ran"); const html = jobReviewCardHtml({ job });
    assert.match(html, /hs-chip warn">🍯 Wax Seal: Unverified/); assert.doesNotMatch(html, /hs-chip ok|✓/); assert.match(html, /nothing proves[^]*Not run: test: node_modules/);
    const no = clicker(job, { confirm: false }); await no.click("[data-job-accept]", { jobId: "j", jobAccept: "merge" }); assert.equal(no.calls.length, 0); assert.match(no.asked[0].text, /unverified/); assert.equal(no.asked[0].danger, true);
    const yes = clicker(job); await yes.click("[data-job-accept]", { jobId: "j", jobAccept: "merge" }); assert.deepEqual(yes.calls, [["/api/v2/studio/jobs/j/accept", { action: "merge", confirmUnverified: true }]]);
    const failed = clicker({ ...job, waxSeal: { status: "failed" } }); await failed.click("[data-job-accept]", { jobId: "j", jobAccept: "merge" }); assert.deepEqual(failed.calls[0][1], { action: "merge" }, "only unverified can be confirmed");
    assert.match(read("web", "styles.css"), /\.hs-seal-unverified \{ border-color: #c98a1b/);
  });
  test("review card warns about files changed outside the department's folders", () => {
    const html = jobReviewCardHtml({ job: { id: "j", waxSeal: { status: "passed" }, outsideChanges: ["docs/a.md", XSS], outsideCount: 9 } });
    assert.match(html, /9 files outside/); assert.match(html, /docs\/a\.md/); assert.match(html, /Nothing was put back/); assert.match(html, /\+7 more/); assert.doesNotMatch(html, /<img/); assert.doesNotMatch(jobReviewCardHtml({ job: { id: "j" } }), /outside the working/);
  });
  test("a Checkpointed bee offers Review changed files, and its picker opens without any Studio job", async () => {
    const bees = (w) => beesHtml([{ id: "w", name: "fix", providerId: "codex", startedAt: 1, endedAt: 2, status: "done", ...w }], {});
    assert.match(bees({ snapshotId: "snap_1" }), /data-snap-review="snap_1"[^>]*>Review changed files</); assert.doesNotMatch(bees({}), /data-snap-review/); assert.doesNotMatch(bees({ snapshotId: "snap_1", status: "working" }), /data-snap-review/);
    for (const job of [null, { id: "j", status: "ready", snapshotId: "snap_job", workspace: "in_place_checkpointed" }]) {
      const c = clicker(job); await c.cards.openRestore("snap_1"); assert.deepEqual(c.calls[0], ["/api/v2/studio/snapshots/snap_1/diff", undefined]);
      assert.match(c.cards.cards("t").join(""), /data-restore-run="snap_1"/); assert.doesNotMatch(c.cards.cards("other").join(""), /snap_1/, "only in the chat where it was opened");
    }
    assert.match(read("web", "app.js"), /\[data-snap-review\]/);
  });
  test("a switch that waits for the running step is a success, not an error", () => {
    const app = read("web", "app.js"); const f = app.slice(app.indexOf("async function setStudioEnabled"), app.indexOf("const toggleStudio"));
    assert.ok(f.indexOf("r?.pending === true") > 0 && f.indexOf("r?.pending === true") < f.indexOf("did not confirm")); assert.match(f, /pending === true\) \{ toast\([^;]*\); return true; \}/); assert.match(read("web", "studio_setup.js"), /\?\.pending === true; if \(!pending\) base/);
  });
  test("file picker: nothing preselected, no undo promise, restore stays off at 0 files or while the job runs", () => {
    const diff = { changedInOwns: [{ relPath: "a.cpp", status: "modified", beforeSize: 2048, afterSize: 4096, afterHash: "h1" }, { relPath: "b.cpp", status: "deleted", beforeSize: 10, afterHash: null }], outsideChanges: [{ relPath: "x.txt", status: "added" }], expectedChurnCount: 7 };
    const html = restoreCardHtml({ snapshotId: "s", open: true, diff });
    assert.match(html, /Changed during this run \(by the bee or by you\)/); assert.doesNotMatch(html, /safe undo/i); assert.doesNotMatch(html, / checked/); assert.match(html, /data-restore-run="s" disabled/); assert.match(html, /2 KB → 4 KB/);
    assert.match(restoreCardHtml({ snapshotId: "s", open: true, diff, selected: new Set(["a.cpp"]) }), /data-restore-run="s">Restore 1 selected file</); assert.match(restoreCardHtml({ snapshotId: "s", open: true, diff, live: true, selected: new Set(["a.cpp"]) }), /data-restore-run="s" disabled/);
    assert.match(restoreCardHtml({ snapshotId: "s", open: true, diff, result: { status: "partial", restored: 1, skipped: [{ relPath: "b.cpp", reason: "changed again" }] } }), /1 restored, 1 skipped[^]*changed again/);
  });
  test("restore posts only the ticked files with the hashes the user reviewed", async () => {
    const calls = []; const diff = { changedInOwns: [{ relPath: "a", status: "modified", afterHash: "h1" }, { relPath: "b", status: "deleted", afterHash: null }, { relPath: "c", status: "modified", afterHash: "h3" }] };
    const cards = createStudioCards({ api: async (p, b) => { calls.push([p, b]); return p.endsWith("/diff") ? diff : { ok: true, status: "complete", restored: 2, skipped: [] }; }, toast() {}, confirmBox: async () => true, getContext: () => ({ job: {} }), rerender() {} });
    await cards.openRestore("s"); assert.equal(cards.ui.restore.selected.size, 0); cards.onClick({ target: { closest: (s) => (s === "[data-restore-run]" ? {} : null) } }); await new Promise((r) => setImmediate(r)); assert.equal(calls.length, 1, "0 files = 0 writes");
    for (const f of ["a", "b"]) cards.onChange({ target: { closest: (s) => (s === "[data-restore-file]" ? { checked: true, dataset: { restoreFile: f } } : null) } });
    cards.onClick({ target: { closest: (s) => (s === "[data-restore-run]" ? {} : null) } }); await new Promise((r) => setImmediate(r));
    assert.deepEqual(calls[1], ["/api/v2/studio/snapshots/s/restore", { selectedPaths: ["a", "b"], expectedHashes: { a: "h1", b: null } }]);
  });
  test("finished job: Merge / Keep beside Run Council Audit, with a cost quote first", () => {
    const html = jobReviewCardHtml({ job: { id: "j", workspace: "isolated_worktrees", waxSeal: { status: "idle" } } }); assert.match(html, /Run Council Audit[^]*data-job-accept="keep"[^]*data-job-accept="merge"/); assert.match(html, /not certified yet/);
    assert.doesNotMatch(jobReviewCardHtml({ job: { id: "j", workspace: "in_place_checkpointed" } }), /data-job-accept="merge"/); assert.match(jobReviewCardHtml({ job: { id: "j" }, quote: { estimate: { seats: ["A", "B", "C"], rounds: 3, minHighCalls: 9 } } }), /at least 9 High calls/);
  });
  test("which cards show when", () => {
    const show = (job, o = {}) => studioChatCards({ enabled: true, job, threadId: "t", ...o }).join("");
    assert.equal(studioChatCards({ enabled: false, job: { id: "j", climb: proposed } }).length, 0); assert.equal(show({ id: "j", status: "running", threadId: "other", climb: proposed }), "");
    assert.match(show({ id: "j", status: "running", climb: proposed }), /Requires Your Arm/); assert.match(show({ id: "j", status: "paused_on_restart" }), /data-job-resume="j"/); assert.match(show({ id: "j", status: "done" }), /Studio job finished/); assert.equal(show({ id: "j", status: "accepted" }), "");
    assert.deepEqual(["running", "parked", "done", "merged", "failed"].map((status) => jobPhase({ id: 1, status })), ["live", "paused", "review", "closed", "failed"]);
  });
  test("escaping", () => {
    const evil = { ...spec, title: XSS, goal: XSS, owns: [XSS], guards: [{ cmd: XSS }], verifier: { cmd: XSS, target: 1, unit: XSS }, reference: { path: XSS } };
    for (const h of [climbArmCardHtml({ climb: { runId: XSS, proposal: { spec: evil, revisionHash: "r" } }, dept: { name: XSS }, error: XSS }), scorecardHtml({ climb: { runId: XSS, status: "running", goal: XSS, unit: XSS, baseline: 1, best: 2 }, everBuzz: { runId: XSS, status: "running", stopCondition: XSS, restReason: XSS, resting: true } }), restoreCardHtml({ snapshotId: XSS, open: true, diff: { changedInOwns: [{ relPath: XSS, status: XSS }], outsideChanges: [{ relPath: XSS, status: XSS }] }, error: XSS })]) assert.doesNotMatch(h, /<img/);
  });
});

describe("Council", () => {
  const run = { id: "r", topic: "Save format", status: "done", targetHash: "h1", result: { seats: [{ id: "a", label: "Seat A", weight: 65 }, { id: "b", label: "Seat B", weight: 62 }, { id: "c", label: "Seat C", weight: 59 }], rounds: [{ round: "1", outputs: [] }, { round: "2", outputs: [] }, { round: "3A", outputs: [{ seat: "a", text: XSS }] }], tally: { winner: "ship", headcount: "2-1", weighted: { for: 127, total: 186, pct: 68.3 }, approved: true, holdouts: [{ seat: "c", choice: "wait", reason: "no migration test" }] }, plan: { sections: { decision: { text: "Ship it", status: "majority", holdouts: ["c"] } } } } };
  test("raw headcount, weighted score, dissent and rounds", () => {
    const html = councilRunHtml(run, { currentHash: "h1" });
    assert.match(html, /data-headcount>2-1</); assert.match(html, /data-weighted>127 \/ 186</); assert.match(html, /68% by seat weight/); assert.match(html, /Dissent \(1\)[^]*Seat C<\/b> voted wait: no migration test/); assert.equal(count(html, /class="done" data-round/g), 3); assert.doesNotMatch(html, /data-council-outdated|<img/);
  });
  test("outdated badge, live round, quote before launch", () => {
    assert.match(councilRunHtml(run, { currentHash: "h2" }), /data-council-outdated/); assert.equal(isRunOutdated(run, null), false);
    assert.deepEqual(councilProgress({ status: "running", result: { rounds: [{ round: "1" }] } }).map((r) => r.state), ["done", "active", "todo"]);
    const html = councilViewHtml({ topic: "x" }); assert.match(html, /Get cost quote/); assert.doesNotMatch(html, /data-council-start/); assert.match(councilQuoteHtml({ estimate: { seats: [{ label: "A" }], rounds: 3, minHighCalls: 3 } }), /at least 3 High calls[^]*data-council-start/); assert.doesNotMatch(councilQuoteHtml({ estimate: { seats: [] } }), /data-council-start/);
  });
});

describe("wiring", () => {
  test("Kanban: department badge follows Studio tasks; other cards are unchanged", () => {
    const w = [{ id: "a", task: "T", status: "working", deptId: "d0" }, { id: "b", task: "U", status: "done" }]; const cards = workersToKanbanCards(w, { departments: [dept(0, { name: XSS })] }); const html = kanbanBoardHtml(cards);
    assert.equal(count(html, /data-kb-dept=/g), 1); assert.match(html, /data-kb-dept="d0"/); assert.doesNotMatch(html, /<img/); assert.ok(html.includes(deptBadgeColor("d0"))); assert.equal("deptId" in cards[1], false);
    assert.doesNotMatch(kanbanBoardHtml([{ id: "x", deptId: "d", deptName: "n", deptColor: "red;background:url(x)" }]), /url\(/);
  });
  test("Ctrl+K entries and the studio.toggle keybind", () => {
    let hit = ""; const items = studioSearchItems({ toggle: () => { hit += "t"; }, setup: () => { hit += "s"; } }); for (const label of ["Toggle Hive Studio", "Open Studio Setup"]) rankItems(items, label)[0].run(); assert.equal(hit, "ts");
    assert.equal(ACTION_BY_ID["studio.toggle"].group, "hive"); assert.ok(!DEFAULT_KEYBINDS.some((k) => k.action === "studio.toggle")); assert.match(read("web", "app.js"), /case "studio\.toggle":/);
  });
  test("top bar says Studio on the unchanged board tab; the switch row sits between timers and wave", () => {
    const html = read("web", "index.html"); assert.match(html, /data-tab="board"[^\n]*<span class="lbl">Studio<\/span>/); assert.doesNotMatch(html, /Board &amp; Graph/);
    assert.ok(html.indexOf('id="workTimers"') < html.indexOf('id="studioRow"') && html.indexOf('id="studioRow"') < html.indexOf('id="waveBox"'));
  });
  test("SSE names, project scoping and department peeks in app.js", () => {
    const app = read("web", "app.js"); for (const e of ["studio_update", "pollen_update", "honey_climb_update", "ever_buzz_update", "council_update"]) assert.ok(app.includes(`on("${e}"`), e);
    const ctx = app.slice(app.indexOf("function studioCtx()"), app.indexOf("function studioDeptIds()")); assert.match(ctx, /currentProject\(\)/); assert.doesNotMatch(ctx, /activeProjectId/); assert.match(app, /filter\(\(id\) => id && !isDeptPeek\(id\)\)/);
  });
  test("locked names only, and every endpoint is in the contract", () => {
    const src = ["studio_hive_view.js", "studio_setup.js", "studio_council_view.js", "hill_card.js", "bees_panel.js"].map((f) => read("web", f)).join("\n");
    for (const bad of [/Hill Climb/, /Persistent Mode/, /Refinery/, /\bBeads\b/, /safe undo/i, /% match/i]) assert.doesNotMatch(src, bad);
    const known = /^\/api\/v2\/(?:studio\/(?:presets|summary|config|suggest-from-repo|apply-preset|departments|jobs|snapshots)|honey-climb\/|ever-buzz\/|council\/(?:estimate|run|runs))/; const used = [...new Set([...src.matchAll(/["`](\/api\/[^"`$?]*)/g)].map((m) => m[1]))]; assert.ok(used.length >= 12); for (const u of used) assert.match(u, known, u);
  });
  test("Studio CSS: no hover blur or layer churn, vertical scrolling only", () => {
    const css = read("web", "styles.css"); const part = css.slice(css.indexOf("v2.6.0 Hive Studio"), css.indexOf("/* === v2.0.0 modules === */")); assert.ok(part.length > 5000);
    assert.doesNotMatch(part.replace(/\/\*[^]*?\*\//g, "").slice(part.indexOf("*/")), /backdrop-filter|will-change|overflow(?:-x)?:\s*(?:auto|scroll)/);
  });
});
