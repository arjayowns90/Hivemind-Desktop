// v1.2.27 GPT-6.3 Astra: the new Codex default (catalog seat, runner fallback, model pickers), GPT-6.2 Astra / Sol stay
// selectable, explicit per-thread pins survive the upgrade, and video / audio routing now also offers Codex.
// Every state.json here lives in an isolated temp folder. No personal data anywhere.
import { test, after, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { PROVIDER_CATALOG, CLI_MODELS, buildModelCatalog, findCatalogModel, canonicalDirectModel, isValidModelId } from "../server/discovery.mjs";
import { buildCodexArgs } from "../server/runners.mjs";
import { StateStore } from "../server/state_store.mjs";
import { buildRouterState } from "../server/router.mjs";
import { CAPABILITIES, resolveCapabilityRoute, buildCapabilityPromptPrefix } from "../server/capabilities.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v1227-"));
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ } });

const ALL_IDS = Object.keys(PROVIDER_CATALOG);
/** Catalog-shaped providers (every non-local seat installed unless listed in `off`). */
function providers({ off = [] } = {}) {
  const out = {};
  for (const id of ALL_IDS) {
    const cat = PROVIDER_CATALOG[id];
    out[id] = { id, ...cat, available: !off.includes(id) && !cat.local, ...(cat.local ? { model: "", models: [] } : { binPath: id }) };
  }
  return out;
}
const routerSeats = (opts) => buildRouterState({ providers: providers(opts), priorities: Object.fromEntries(ALL_IDS.map((id) => [id, "normal"])), enabled: {} }).providers;

describe("1. GPT-6.3 Astra is the Codex default", () => {
  test("Codex seat: gpt-6.3-astra, label 'Codex CLI · Astra 6.3'", () => {
    assert.equal(PROVIDER_CATALOG.codex.model, "gpt-6.3-astra");
    assert.equal(PROVIDER_CATALOG.codex.label, "Codex CLI · Astra 6.3");
    assert.ok(isValidModelId("gpt-6.3-astra"));
  });

  test("runner fallback: a Codex run with no model passes -m gpt-6.3-astra (an explicit model still wins)", () => {
    for (const model of [undefined, ""]) {
      const a = buildCodexArgs({ model, effort: "medium", readOnly: true });
      assert.equal(a[a.indexOf("-m") + 1], "gpt-6.3-astra");
    }
    const pinned = buildCodexArgs({ model: "gpt-6.2-astra", effort: "high", readOnly: false });
    assert.equal(pinned[pinned.indexOf("-m") + 1], "gpt-6.2-astra");
    const resumed = buildCodexArgs({ model: "", effort: "low", readOnly: true, resume: "sess-1" });
    assert.equal(resumed[resumed.indexOf("-m") + 1], "gpt-6.3-astra");
  });

  test("no stale 6.2 default left in the server, demo server or Codex label", () => {
    for (const f of [["server", "runners.mjs"], ["server", "discovery.mjs"], ["scripts", "demo_server.mjs"]]) {
      assert.doesNotMatch(read(...f), /\|\|\s*"gpt-6\.2-astra"|Astra 6\.2"|model: "gpt-6\.2-astra"/, f.join("/"));
    }
  });
});

describe("2. model pickers keep GPT-6.2 Astra / Sol", () => {
  test("Codex picker: GPT-6.3 Astra first, then GPT-6.2 Astra, GPT-6.2 Sol, GPT-5.4, o4-mini", () => {
    assert.deepEqual(CLI_MODELS.codex.models.map((m) => [m.model, m.label]), [
      ["gpt-6.3-astra", "GPT-6.3 Astra"], ["gpt-6.2-astra", "GPT-6.2 Astra"], ["gpt-6.2-sol", "GPT-6.2 Sol"], ["gpt-5.4", "GPT-5.4"], ["o4-mini", "o4-mini"],
    ]);
    const astra = CLI_MODELS.codex.models[0];
    assert.deepEqual([...astra.efforts], ["low", "medium", "high", "xhigh"]);
    assert.equal(astra.defaultEffort, "medium");
  });

  test("Copilot picker offers GPT-6.3 Astra next to GPT-6.2 Sol / Astra", () => {
    const ids = CLI_MODELS.copilot.models.map((m) => m.model);
    for (const id of ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-astra"]) assert.ok(ids.includes(id), id);
    assert.equal(CLI_MODELS.copilot.models.find((m) => m.model === "gpt-6.3-astra").label, "GPT-6.3 Astra");
  });

  test("live catalog: both Astra generations and Sol can be pinned on a thread", () => {
    const cat = buildModelCatalog(providers());
    for (const [model, label] of [["gpt-6.3-astra", "GPT-6.3 Astra"], ["gpt-6.2-astra", "GPT-6.2 Astra"], ["gpt-6.2-sol", "GPT-6.2 Sol"]]) {
      assert.equal(findCatalogModel(cat, { providerId: "codex", model }).label, label);
      assert.deepEqual(canonicalDirectModel({ providerId: "codex", model, effort: "high" }, cat), { providerId: "codex", model, label, effort: "high" });
    }
    assert.equal(findCatalogModel(cat, { providerId: "copilot", model: "gpt-6.3-astra" }).label, "GPT-6.3 Astra");
  });
});

describe("3. upgrade path (isolated temp state)", () => {
  test("implicit default upgrades; an explicit GPT-6.2 Astra thread pin is kept as-is", () => {
    const dataDir = fs.mkdtempSync(path.join(tmpRoot, "state-"));
    const now = Date.now();
    fs.writeFileSync(path.join(dataDir, "state.json"), JSON.stringify({ importSchema: 99, threads: [
      { id: "thr_hive", title: "hive", createdAt: now, updatedAt: now },
      { id: "thr_codex_default", title: "codex default", createdAt: now, updatedAt: now, directModel: { providerId: "codex", model: "", label: "Codex", effort: null } },
      { id: "thr_pin62", title: "pinned 6.2", createdAt: now, updatedAt: now, directModel: { providerId: "codex", model: "gpt-6.2-astra", label: "GPT-6.2 Astra", effort: "high" } },
    ], messages: { thr_hive: [], thr_codex_default: [], thr_pin62: [] } }));
    const store = new StateStore({ dataDir, swarmStatePath: path.join(dataDir, "board.json") });
    // the Codex default model is never persisted in settings (it comes from the provider catalog at discovery time)
    assert.equal(JSON.stringify(store.state.settings).includes("gpt-6.2-astra"), false);
    assert.equal(store.getThread("thr_hive").directModel, null);
    // "" = the CLI's own default -> the runner resolves it to GPT-6.3 Astra
    const dflt = store.getThread("thr_codex_default").directModel;
    assert.equal(dflt.model, "");
    const a = buildCodexArgs({ model: dflt.model, effort: "medium", readOnly: true });
    assert.equal(a[a.indexOf("-m") + 1], "gpt-6.3-astra");
    // explicit override untouched, and still valid against the live catalog
    assert.deepEqual(store.getThread("thr_pin62").directModel, { providerId: "codex", model: "gpt-6.2-astra", label: "GPT-6.2 Astra", effort: "high" });
    const reloaded = new StateStore({ dataDir, swarmStatePath: path.join(dataDir, "board.json") });
    assert.equal(reloaded.getThread("thr_pin62").directModel.model, "gpt-6.2-astra");
    assert.ok(canonicalDirectModel(reloaded.getThread("thr_pin62").directModel, buildModelCatalog(providers())));
  });
});

describe("4. native audio / video routing", () => {
  test("video_audio seats: Gemini first, then Codex (GPT-6.3 Astra)", () => {
    assert.deepEqual(CAPABILITIES.video_audio.seats.map(([id]) => id), ["gemini", "codex"]);
    assert.match(CAPABILITIES.video_audio.seats[1][1], /audio[\s\S]*video[\s\S]*6\.3 Astra/);
  });

  test("both installed -> inline pick card; only Codex -> auto to Codex; neither -> none", () => {
    const both = resolveCapabilityRoute({ text: "transcribe ./talk.mp4", providers: routerSeats() });
    assert.equal(both.action, "pick");
    assert.deepEqual(both.options.map((o) => o.providerId), ["gemini", "codex"]);
    const codexOnly = resolveCapabilityRoute({ text: "what is said in meeting.m4a?", providers: routerSeats({ off: ["gemini", "gclaude"] }) });
    assert.equal(codexOnly.action, "auto"); assert.equal(codexOnly.providerId, "codex"); assert.deepEqual(codexOnly.mediaPaths, ["meeting.m4a"]);
    const none = resolveCapabilityRoute({ text: "describe demo.webm", providers: routerSeats({ off: ["gemini", "codex"] }) });
    assert.equal(none.action, "none");
  });

  test("prompt prefix: Codex is not told to use a read_file tool; Gemini still is", () => {
    const cx = buildCapabilityPromptPrefix("video_audio", { optionId: "codex", mediaPaths: ["./a.mp4"] });
    assert.doesNotMatch(cx, /read_file/); assert.match(cx, /native audio \/ video understanding[\s\S]*\.\/a\.mp4/);
    assert.match(buildCapabilityPromptPrefix("video_audio", { optionId: "gemini", mediaPaths: ["./a.mp4"] }), /read_file[\s\S]*\.\/a\.mp4/);
  });
});

describe("5. hard constraints", () => {
  test("version synced everywhere + CHANGELOG entry + suite wired into npm test + zero npm dependencies", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
    assert.match(JSON.parse(read("src-tauri", "tauri.conf.json")).version, /^\d+\.\d+\.\d+$/);
    assert.match(read("src-tauri", "Cargo.toml"), /^version = "\d+\.\d+\.\d+"$/m);
    assert.match(read("src-tauri", "Cargo.lock"), /name = "hivemind-desktop"\r?\nversion = "\d+\.\d+\.\d+"/);
    assert.match(read("README.md"), /CHANGELOG\.md/);
    assert.match(read("CHANGELOG.md"), /## v1\.2\.27[\s\S]*GPT-6\.3 Astra[\s\S]*## v1\.2\.26/);
    assert.match(pkg.scripts.test, /tests\/v1227_astra_63\.test\.mjs/);
    assert.deepEqual(Object.keys(pkg.dependencies || {}), []); assert.deepEqual(Object.keys(pkg.devDependencies || {}), []);
  });

  test("privacy: zero personal paths in this suite", () => {
    assert.doesNotMatch(read("tests", "v1227_astra_63.test.mjs"), /[A-Z]:\\\\Users\\\\|\/Users\/|\/home\//);
  });
});
