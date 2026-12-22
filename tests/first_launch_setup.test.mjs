// v1.3.18 First-Time Launch / Quick Setup: rankings-chart Smart Default, upgrade-safe first-run detection, plan
// persistence through the real StateStore, and the in-app overlay / Options re-launch markup. Pure + temp-dir only.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  MODEL_RANKINGS, isQueenCapable, recommendSetupFromProviders, providerStatuses, buildSetupPlan, applySetupPlan,
  migrateOnboarding, hasPriorUserData, normalizeOnboarding, onboardingPayload,
} from "../server/setup_defaults.mjs";
import { PROVIDER_CATALOG, TIERS } from "../server/discovery.mjs";
import { CAPABILITIES } from "../server/capabilities.mjs";
import { StateStore } from "../server/state_store.mjs";
import { pickForTask, buildRouterState } from "../server/router.mjs";
import { shouldAutoOpenSetup, moveItem, finishBody, setupShellHtml, SETUP_STEPS } from "../web/first_launch_setup.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-fls-"));
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ } });

/** Discovery-shaped providers: every catalog seat, the listed ones available. */
const machine = (ids, extra = {}) => Object.keys(PROVIDER_CATALOG).map((id) => ({ id, available: ids.includes(id), installed: ids.includes(id), ...(extra[id] || {}) }));
const FULL = ["fable", "claude", "gclaude", "gemini", "codex", "copilot", "qwen", "aider", "opencode", "ollama", "lmstudio"];
const routerQueen = (providers, rec) => pickForTask("queen", buildRouterState({ providers: Object.fromEntries(providers.map((p) => [p.id, { ...PROVIDER_CATALOG[p.id], ...p }])), priorities: rec.priorities, order: rec.order })).providerId;

describe("AI Model Rankings Chart", () => {
  test("every ranked seat exists, scores descend, and tiers never climb (flagship -> mid -> budget -> local)", () => {
    for (const [role, list] of Object.entries(MODEL_RANKINGS)) {
      for (let i = 0; i < list.length; i++) {
        assert.ok(Object.hasOwn(PROVIDER_CATALOG, list[i].id), `${role}: ${list[i].id} is a catalog seat`);
        if (i) {
          assert.ok(list[i - 1].score > list[i].score, `${role}: scores descend at ${list[i].id}`);
          if (role !== "scout") assert.ok(TIERS.indexOf(list[i - 1].tier) <= TIERS.indexOf(list[i].tier), `${role}: tier order at ${list[i].id}`);
        }
      }
    }
  });
  test("Queen rows are router-usable (queen/review) and worker rows are never queen-only; scout rows can read_heavy", () => {
    for (const r of MODEL_RANKINGS.queen) assert.ok(isQueenCapable(r.id), r.id);
    for (const r of MODEL_RANKINGS.worker) assert.ok(!PROVIDER_CATALOG[r.id].queenOnly, r.id);
    for (const r of MODEL_RANKINGS.scout) assert.ok(PROVIDER_CATALOG[r.id].capabilities.includes("read_heavy"), r.id);
    // every non-queen-only catalog seat is ranked as a worker (a new seat must be added to the chart)
    for (const id of Object.keys(PROVIDER_CATALOG)) if (!PROVIDER_CATALOG[id].queenOnly) assert.ok(MODEL_RANKINGS.worker.some((r) => r.id === id), `${id} ranked`);
  });
});

describe("Smart Default from detected CLIs (recommendSetupFromProviders)", () => {
  test("full stack: Opus 5.6 (claude) Queen, Claude/Codex lead the workers, Sonnet scout, nothing parked", () => {
    const rec = recommendSetupFromProviders(machine(FULL));
    assert.equal(rec.queen, "claude");
    assert.deepEqual(rec.queenSlot, { providerId: "claude", model: "claude-opus-5-6", effort: "high" });
    assert.deepEqual(rec.workers.slice(0, 3), ["claude", "codex", "gclaude"]);
    assert.equal(rec.scout.providerId, "claude");
    assert.equal(rec.media.image_gen, "gemini");
    assert.deepEqual(rec.missing, []);
    assert.equal(rec.priorities.fable, "burn");
    assert.equal(rec.priorities.gemini, "normal", "an installed seat is never left on SAVE");
    assert.ok(!Object.values(rec.priorities).includes("save"));
    assert.equal(rec.empty, false);
  });
  test("Codex only (GPT): Codex is Queen + Worker #1, never Fable; every other seat parked on SAVE", () => {
    const providers = machine(["codex"]);
    const rec = recommendSetupFromProviders(providers);
    assert.equal(rec.queen, "codex");
    assert.notEqual(rec.queen, "fable");
    assert.deepEqual(rec.workers, ["codex"]);
    assert.equal(rec.order[0], "codex");
    assert.equal(rec.scout.providerId, "codex");
    assert.equal(rec.coordinator.providerId, "codex", "Fast Coordinator never points at a missing Claude");
    for (const id of Object.keys(PROVIDER_CATALOG)) if (id !== "codex") assert.equal(rec.priorities[id], "save", id);
    assert.equal(routerQueen(providers, rec), "codex", "the real router picks Codex as Queen");
    assert.match(rec.queenReason, /Claude Code not installed/);
  });
  test("Claude only: the claude CLI powers Opus 5.6 Queen + Fable fallback, Claude worker, Sonnet scout", () => {
    const rec = recommendSetupFromProviders([{ id: "claude", available: true, installed: true }]);
    assert.equal(rec.statuses.fable, "detected", "fable shares the claude CLI");
    assert.equal(rec.queen, "claude");
    assert.deepEqual(rec.queenSlot, { providerId: "claude", model: "claude-opus-5-6", effort: "high" });
    assert.deepEqual(rec.workers, ["claude"]);
    assert.equal(rec.scout.model, "claude-sonnet-5-5");
    assert.equal(rec.priorities.codex, "save");
  });
  test("Gemini only (agy): Gemini-family Queen, agy seats work, Gemini taken off its default SAVE", () => {
    const providers = machine(["gemini", "gclaude"]);
    const rec = recommendSetupFromProviders(providers);
    assert.equal(rec.queen, "gclaude");
    assert.deepEqual(rec.workers, ["gclaude", "gemini"]);
    assert.equal(rec.priorities.gemini, "normal");
    assert.equal(rec.priorities.fable, "save");
    assert.equal(routerQueen(providers, rec), "gclaude");
    const onlyGemini = recommendSetupFromProviders(machine(["gemini"], { gclaude: { available: false, installed: false } }));
    assert.equal(onlyGemini.queen, "gemini");
    assert.equal(onlyGemini.media.image_gen, "gemini");
  });
  test("Copilot + Ollama: no Queen-capable seat -> queen null; Copilot then Ollama workers; Ollama scout", () => {
    const rec = recommendSetupFromProviders(machine(["copilot", "ollama"]));
    assert.equal(rec.queen, null);
    assert.deepEqual(rec.workers, ["copilot", "ollama"]);
    assert.equal(rec.scout.providerId, "ollama");
    assert.equal(rec.scout.effort, null);
    assert.deepEqual(rec.order.slice(0, 2), ["copilot", "ollama"]);
    assert.equal(rec.priorities.claude, "save");
    assert.equal(rec.empty, false);
  });
  test("zero CLIs: empty, install guidance, never picks a tool", () => {
    for (const input of [[], machine([]), null]) {
      const rec = recommendSetupFromProviders(input);
      assert.equal(rec.empty, true); assert.equal(rec.queen, null); assert.deepEqual(rec.workers, []); assert.equal(rec.scout, null);
      assert.match(rec.guidance, /Install at least one/);
      assert.match(rec.summary.join(" "), /No AI tools detected/);
    }
  });
  test("installed but signed out stays in the order (not SAVE); a signed-in Queen wins over a signed-out one", () => {
    const st = providerStatuses(machine(["codex"], { claude: { available: false, installed: true, needsSignIn: true }, fable: { available: false, installed: true, needsSignIn: true } }));
    assert.equal(st.claude, "signin");
    const rec = recommendSetupFromProviders(machine(["codex"], { claude: { available: false, installed: true }, fable: { available: false, installed: true } }));
    assert.equal(rec.queen, "codex");
    assert.notEqual(rec.priorities.claude, "save");
  });
});

describe("first-run detection (upgrade-safe)", () => {
  test("fresh install -> wizard; existing settings / threads -> never ambushed; a stored flag always wins", () => {
    assert.deepEqual(migrateOnboarding(null), { completed: false });
    assert.deepEqual(migrateOnboarding({}), { completed: false });
    assert.deepEqual(migrateOnboarding({ settings: { palette: "amber" } }), { completed: true, mode: "upgrade" });
    assert.deepEqual(migrateOnboarding({ threads: [{ id: "t" }] }), { completed: true, mode: "upgrade" });
    assert.deepEqual(migrateOnboarding({ settings: { palette: "amber", onboarding: { completed: false } } }), { completed: false });
    assert.equal(hasPriorUserData({ projects: [{ id: "p" }] }), true);
    assert.throws(() => normalizeOnboarding({ completed: "yes" }, { strict: true }));
  });
  test("StateStore: new data folder opens setup; an upgraded state.json without the flag is treated as done", () => {
    const fresh = fs.mkdtempSync(path.join(tmpRoot, "fresh-"));
    const a = new StateStore({ dataDir: fresh, swarmStatePath: path.join(fresh, "shared.json") });
    assert.equal(a.state.settings.onboarding.completed, false);
    a.flush();
    const again = new StateStore({ dataDir: fresh, swarmStatePath: path.join(fresh, "shared.json") });
    assert.equal(again.state.settings.onboarding.completed, false, "closing mid-setup shows it again next launch");
    const old = fs.mkdtempSync(path.join(tmpRoot, "old-"));
    fs.writeFileSync(path.join(old, "state.json"), JSON.stringify({ version: 1, settings: { palette: "amber", tourCompleted: true }, threads: [{ id: "t1", title: "x" }] }));
    const b = new StateStore({ dataDir: old, swarmStatePath: path.join(old, "shared.json") });
    assert.equal(b.state.settings.onboarding.completed, true);
    assert.equal(b.state.settings.onboarding.mode, "upgrade");
  });
  test("shouldAutoOpenSetup only for an explicit completed:false (never popouts / demo / skip)", () => {
    const s = { onboarding: { completed: false } };
    assert.equal(shouldAutoOpenSetup({ settings: s }), true);
    assert.equal(shouldAutoOpenSetup({ settings: { onboarding: { completed: true } } }), false);
    assert.equal(shouldAutoOpenSetup({ settings: {} }), false);
    assert.equal(shouldAutoOpenSetup({ settings: s, popout: true }), false);
    assert.equal(shouldAutoOpenSetup({ settings: s, search: "?demo=1" }), false);
    assert.equal(shouldAutoOpenSetup({ settings: s, skip: true }), false);
  });
});

describe("applying Smart Default vs custom Quick Setup (real StateStore)", () => {
  const mk = () => { const d = fs.mkdtempSync(path.join(tmpRoot, "apply-")); return new StateStore({ dataDir: d, swarmStatePath: path.join(d, "shared.json") }); };
  test("Smart Default on a Codex-only PC persists routing, scout and completed flag", () => {
    const store = mk();
    const rec = recommendSetupFromProviders(machine(["codex"]));
    const out = applySetupPlan(store, buildSetupPlan(rec, { mode: "smart" }, { now: 1234 }));
    assert.equal(out.order[0], "codex");
    assert.equal(store.state.priorities.fable, "save");
    assert.equal(store.state.priorities.claude, "save");
    assert.equal(store.state.settings.taskModels.scout.providerId, "codex");
    assert.deepEqual(store.state.settings.onboarding, { completed: true, completedAt: 1234, mode: "smart" });
  });
  test("custom: Queen override + reordered workers + light theme + Full Tilt persist; missing tools rejected", () => {
    const store = mk();
    const rec = recommendSetupFromProviders(machine(["claude", "fable", "codex", "qwen"]));
    const body = finishBody({ queen: "codex", workers: ["qwen", "codex", "claude", "gemini"], theme: "light", protocol: "full_tilt" });
    const plan = buildSetupPlan(rec, body, { palette: "amber" });
    applySetupPlan(store, plan);
    assert.equal(store.state.order[0], "codex");
    assert.deepEqual(store.state.order.slice(1, 3), ["qwen", "claude"]);
    assert.equal(store.state.priorities.fable, "save", "non-Fable Queen parks Fable");
    assert.equal(store.state.priorities.gemini, "save", "missing Gemini dropped from the custom list and parked");
    assert.equal(store.state.settings.palette, "light");
    assert.equal(store.state.protocol, "full_tilt");
    assert.equal(store.state.settings.onboarding.mode, "custom");
    assert.throws(() => buildSetupPlan(rec, { mode: "custom", queen: "gemini" }), /installed Queen-capable/);
    assert.throws(() => buildSetupPlan(rec, { mode: "custom", queen: "qwen" }), /installed Queen-capable/);
    assert.throws(() => buildSetupPlan(rec, { mode: "nope" }), /mode must be/);
    assert.throws(() => buildSetupPlan(rec, { mode: "smart", protocol: "end_now" }), /protocol/);
    // dark keeps a dark custom palette, and turns light back to obsidian
    assert.equal(buildSetupPlan(rec, { mode: "smart", theme: "dark" }, { palette: "amber" }).palette, "amber");
    assert.equal(buildSetupPlan(rec, { mode: "smart", theme: "dark" }, { palette: "light" }).palette, "obsidian");
  });
  test("zero CLIs and Skip never rewrite routing", () => {
    const store = mk();
    const before = JSON.stringify([store.state.order, store.state.priorities]);
    applySetupPlan(store, buildSetupPlan(recommendSetupFromProviders([]), { mode: "smart" }));
    applySetupPlan(store, buildSetupPlan(recommendSetupFromProviders(machine(["codex"])), { mode: "skip" }));
    assert.equal(JSON.stringify([store.state.order, store.state.priorities]), before);
    assert.equal(store.state.settings.onboarding.completed, true);
    assert.equal(store.state.settings.onboarding.mode, "skip");
  });
  test("onboardingPayload carries rankings, names and the recommendation", () => {
    const p = onboardingPayload(machine(["codex"]), { palette: "light", onboarding: { completed: false } });
    assert.equal(p.recommendation.queen, "codex");
    assert.equal(p.theme, "light");
    assert.ok(p.queenCapable.includes("fable") && !p.queenCapable.includes("qwen"));
    assert.ok(Object.keys(CAPABILITIES).length && p.rankings.queen.length);
  });
});

describe("UI markup, Options re-launch button and GPU-safe surface", () => {
  test("Split-Screen Welcome shell: rail, 3 steps, Smart Default card, footer", () => {
    const html = setupShellHtml();
    assert.match(html, /class="fls-root" role="dialog" aria-modal="true"/);
    assert.equal(SETUP_STEPS.map((s) => s.label).join("|"), "AI Tools|Queen & Workers|Preferences");
    for (const s of SETUP_STEPS) assert.ok(html.includes(`data-fls-step="${s.id}"`));
    assert.match(html, /Use Smart Default/);
    assert.match(html, /data-fls-summary/);
    assert.match(html, /data-fls-skip/);
    assert.deepEqual(moveItem(["a", "b", "c"], 2, 0), ["c", "a", "b"]);
    assert.deepEqual(finishBody({ queen: "codex", workers: ["codex"], theme: "x", protocol: "y" }), { mode: "custom", queen: "codex", workers: ["codex"], theme: "dark", protocol: "normal" });
  });
  test("UI source: Re-scan, Queen picker, drag + up/down order, theme/protocol, Browser Import, Finish", () => {
    const src = read("web", "first_launch_setup.js");
    for (const k of ["data-fls-rescan", "data-fls-queen", 'draggable="true"', "data-fls-up", "data-fls-down", 'seg("theme"', 'seg("protocol"', "data-fls-${key}", "data-fls-browser-import", "Finish & Launch Hivemind", "/api/onboarding/apply", "`/api/onboarding${refresh ? \"?refresh=1\" : \"\"}`"]) assert.ok(src.includes(k), k);
  });
  test("Options › General has Run First-Time Setup wired to the app", () => {
    const s = read("web", "settings_modal.js"); const a = read("web", "app.js");
    assert.match(s, /data-wsetup>✦ Run First-Time Setup</);
    assert.match(s, /querySelector\("\[data-wsetup\]"\)\.onclick = \(\) => \{ closeNow\(\); setup\?\.run\(\); \}/);
    assert.match(a, /setup: \{ run: \(\) => runFirstSetup\(\) \}/);
    assert.match(a, /shouldAutoOpenSetup\(/);
    const srv = read("server", "index.mjs");
    assert.match(srv, /p === "\/api\/onboarding"/);
    assert.match(srv, /p === "\/api\/onboarding\/apply"/);
  });
  test("overlay is an in-app DOM surface: airspace modal, no backdrop-filter / will-change / transparency", () => {
    assert.match(read("web", "airspace.js"), /const MODAL = "[^"]*\.fls-root/);
    const css = read("web", "styles.css");
    const rules = css.slice(css.indexOf("/* v1.3.18 First-Time Launch")).replace(/\/\*[\s\S]*?\*\//g, "");
    assert.ok(rules.length > 100);
    assert.doesNotMatch(rules, /backdrop-filter|will-change/);
    assert.match(rules, /\.fls-root \{[^}]*background: var\(--bg\)/);
    const src = read("web", "first_launch_setup.js");
    assert.doesNotMatch(src, /window\.open\(|WebviewWindow|__TAURI__/);
  });
});

// Regression guard: after v1.3.18 the First-Time Setup overlay covered all 10 docs/screenshots/*.png captures, because the
// demo server's throwaway data folder loads as a fresh install. Every demo / screenshot run must start with setup done.
describe("demo server never opens First-Time Setup", () => {
  test("startDemo() seeds onboarding.completed === true so no screenshot is covered by the wizard", async () => {
    const { startDemo } = await import("../scripts/demo_server.mjs");
    const demo = await startDemo({ port: 0, metricsOptions: { gpuSampler: { start() {}, stop() {}, latest: () => null }, intervalMs: 50 } });
    try {
      const s = demo.app.store.state.settings;
      assert.equal(s.onboarding?.completed, true);
      assert.equal(s.tourCompleted, true);
      assert.equal(shouldAutoOpenSetup({ settings: s }), false);
    } finally { await demo.close(); }
  });
});
