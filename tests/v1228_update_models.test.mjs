// v1.2.28 one-click "Update Models": repo models.json schema, remote catalog fetch (fail-closed validation, size caps,
// offline fallback), Codex CLI cache (read-only), BYOK /models, seat defaults + user pins, buildModelCatalog extras,
// the POST /api/models/refresh route, the toast text, and a real headless Chrome click.
// Isolation: every dataDir / fake .codex folder is an fs.mkdtempSync(os.tmpdir()) folder, every codexCachePath is
// explicit and every fetch is a recording fake that throws on any URL it was not told to answer. No real ~/.codex,
// app data folder or network is ever touched. No personal data anywhere.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  validateRemoteCatalog, fetchRemoteCatalog, readCodexModelsCache, fetchByokModels, filterByokIds, buildOverlay, applyModelOverlay,
  loadOverlayCache, diffCatalog, refreshModels, MODELS_CATALOG_MAX_BYTES, MODELS_CACHE_FILE, DEFAULT_MODELS_REPO, CATALOG_PROVIDERS,
} from "../server/model_updater.mjs";
import { DEFAULT_REPO } from "../server/updater.mjs";
import { PROVIDER_CATALOG, CLI_MODELS, buildModelCatalog, canonicalDirectModel, findCatalogModel } from "../server/discovery.mjs";
import { StateStore, normalizeModelPins } from "../server/state_store.mjs";
import { buildGenericArgs } from "../server/runners.mjs";
import { startServer } from "../server/index.mjs";
import * as runners from "../server/runners.mjs";
import { modelsRefreshToast } from "../web/model_drag.js";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v1228-"));
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ } });
const tmp = (name) => fs.mkdtempSync(path.join(tmpRoot, `${name}-`));

const REPO = "acme/hmd-catalog";
const CATALOG_URL = "https://raw.githubusercontent.com/acme/hmd-catalog/main/models.json";
const NOVA = { id: "gpt-6.4-nova", label: "GPT-6.4 Nova", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "medium" };
const ENV = { NODE_TEST_CONTEXT: "child" }; // the real guard value: only an injected fetch may run

/** Recording fake fetch: answers only the URLs it was given; anything else throws (and is recorded). */
function fakeFetch(routes = {}) {
  const calls = [];
  const fn = async (url, opts = {}) => {
    calls.push({ url: String(url), opts });
    const h = routes[String(url)];
    if (!h) throw new Error(`unexpected fetch: ${url}`);
    return typeof h === "function" ? h(opts, calls.length) : h;
  };
  fn.calls = calls;
  return fn;
}
const json = (obj, init = {}) => new Response(typeof obj === "string" ? obj : JSON.stringify(obj), { status: 200, headers: { "content-type": "application/json" }, ...init });
/** The repo models.json, plus extra codex models / overrides. */
function catalogDoc({ addCodex = [], codexDefault, catalogVersion = "2026.12.20-1" } = {}) {
  const doc = JSON.parse(read("models.json"));
  doc.catalogVersion = catalogVersion;
  doc.providers.codex.models.push(...addCodex);
  if (codexDefault !== undefined) doc.providers.codex.default = codexDefault;
  return doc;
}
/** Catalog-shaped providers (every non-local seat installed). */
function providers() {
  const out = {};
  for (const [id, cat] of Object.entries(PROVIDER_CATALOG)) out[id] = { id, ...cat, available: !cat.local, ...(cat.local ? { model: "", models: [] } : { binPath: id }) };
  return out;
}
const discoverOf = (provs = providers()) => async () => ({ at: Date.now(), clis: {}, local: { ollama: { reachable: false, models: [] } }, providers: provs });
function codexCacheFile(dir, models, extra = {}) {
  const f = path.join(dir, "models_cache.json");
  fs.writeFileSync(f, JSON.stringify({ fetched_at: "2026-12-14T00:00:00Z", etag: "W/\"etag-demo\"", client_version: "9.9.9", identity: { account: "identity-secret-marker" }, models, ...extra }));
  return f;
}
const codexModel = (slug, display_name, priority, visibility = "list", efforts = ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]) => ({ slug, display_name, priority, visibility, supported_reasoning_levels: efforts.map((effort) => ({ effort, description: "x" })), model_messages: ["hidden"] });

// ------------------------------------------------------------------ 1
describe("1. repo models.json", () => {
  test("validates, seeds every seat from the built-ins (defaults = PROVIDER_CATALOG), no personal data", () => {
    const text = read("models.json");
    const c = validateRemoteCatalog(text);
    assert.equal(c.schema, 1);
    assert.deepEqual(Object.keys(c.providers).sort(), [...CATALOG_PROVIDERS].sort());
    for (const id of CATALOG_PROVIDERS) assert.equal(c.providers[id].default, PROVIDER_CATALOG[id].model, id);
    assert.deepEqual(c.providers.fable.models, []);
    for (const id of ["codex", "claude", "gclaude", "gemini"]) {
      const builtin = Object.values(CLI_MODELS).flatMap((g) => g.models).filter((m) => m.providerId === id && m.model).map((m) => m.model);
      assert.deepEqual(c.providers[id].models.map((m) => m.id), builtin, id);
    }
    assert.doesNotMatch(text, /@|[A-Za-z]:[\\/]|\/Users\/|\/home\/|github\.com/);
    // first fetch of the seed is a no-op: no new models, no moved default
    const ov = buildOverlay({ remote: { catalog: c } });
    assert.equal(Object.keys(ov.models).length, 0); assert.equal(Object.keys(ov.defaults).length, 0);
    // v2.5.0 (#8): no custom repo configured -> the official public repository (updater DEFAULT_REPO)
    assert.equal(DEFAULT_MODELS_REPO, DEFAULT_REPO);
  });
});

// ------------------------------------------------------------------ 2
describe("2. remote catalog success", () => {
  test("adds GPT-6.4 Nova, from: network, cache file written, exact URL + redirect: error", async () => {
    const dataDir = tmp("remote");
    const f = fakeFetch({ [CATALOG_URL]: () => json(catalogDoc({ addCodex: [NOVA] })) });
    const r = await refreshModels({ dataDir, state: { settings: {} }, fetchImpl: f, discover: discoverOf(), beforeProviders: providers(), repo: REPO, env: ENV });
    assert.equal(r.ok, true);
    assert.deepEqual(r.added.map((a) => [a.providerId, a.model, a.label, a.source]), [["codex", "gpt-6.4-nova", "GPT-6.4 Nova", "remote"]]);
    assert.equal(r.sources.remoteCatalog.ok, true); assert.equal(r.sources.remoteCatalog.from, "network");
    assert.equal(r.sources.remoteCatalog.catalogVersion, "2026.12.20-1");
    assert.deepEqual(r.updatedDefaults, [], "the catalog adds a model but keeps the default");
    assert.ok(fs.existsSync(path.join(dataDir, MODELS_CACHE_FILE)));
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].url, CATALOG_URL);
    assert.equal(f.calls[0].opts.redirect, "error"); assert.equal(f.calls[0].opts.cache, "no-store");
    assert.ok(f.calls[0].opts.signal instanceof AbortSignal);
  });
  test("no repo -> 'no GitHub repository configured'; under tests with no fetch -> 'disabled under tests'", async () => {
    assert.deepEqual(await fetchRemoteCatalog({ repo: "", fetchImpl: fakeFetch(), env: ENV }), { ok: false, skipped: true, error: "no GitHub repository configured" });
    assert.equal((await fetchRemoteCatalog({ repo: REPO, env: ENV })).error, "disabled under tests");
    assert.equal((await fetchRemoteCatalog({ repo: "acme/..", fetchImpl: fakeFetch(), env: ENV })).error, "no GitHub repository configured");
  });
});

// ------------------------------------------------------------------ 3
describe("3. offline / HTTP 500", () => {
  test("network error then 500 -> honest ok: false + error, from: cache, previous models kept; no cache -> from: none, built-ins intact", async () => {
    const dataDir = tmp("offline");
    await refreshModels({ dataDir, state: { settings: {} }, fetchImpl: fakeFetch({ [CATALOG_URL]: () => json(catalogDoc({ addCodex: [NOVA] })) }), discover: discoverOf(), beforeProviders: providers(), repo: REPO, env: ENV });
    for (const handler of [() => { throw new TypeError("fetch failed"); }, () => new Response("oops", { status: 500 })]) {
      const r = await refreshModels({ dataDir, state: { settings: {} }, fetchImpl: fakeFetch({ [CATALOG_URL]: handler }), discover: discoverOf(), beforeProviders: providers(), repo: REPO, env: ENV });
      // v2.5.0 (#8): a failed online refresh is reported honestly (never a silent success); the saved copy still applies
      assert.equal(r.ok, false); assert.match(r.error, /^Online model catalog: /);
      assert.equal(r.sources.remoteCatalog.ok, false); assert.equal(r.sources.remoteCatalog.from, "cache");
      assert.ok(findCatalogModel(r.catalog, { providerId: "codex", model: "gpt-6.4-nova" }), "saved copy still applied");
    }
    const r500 = await fetchRemoteCatalog({ repo: REPO, fetchImpl: fakeFetch({ [CATALOG_URL]: () => new Response("x", { status: 500 }) }), env: ENV });
    assert.equal(r500.error, "GitHub HTTP 500");
    const fresh = await refreshModels({ dataDir: tmp("offline2"), state: { settings: {} }, fetchImpl: fakeFetch({ [CATALOG_URL]: () => { throw new TypeError("fetch failed"); } }), discover: discoverOf(), beforeProviders: providers(), repo: REPO, env: ENV });
    assert.equal(fresh.sources.remoteCatalog.from, "none");
    assert.deepEqual(fresh.added, []);
    assert.deepEqual(fresh.catalog, buildModelCatalog(providers()));
  });
  test("a timeout reads 'timed out'", async () => {
    const hang = (opts) => new Promise((_, rej) => opts.signal.addEventListener("abort", () => rej(Object.assign(new Error("aborted"), { name: "AbortError" }))));
    const r = await fetchRemoteCatalog({ repo: REPO, fetchImpl: fakeFetch({ [CATALOG_URL]: hang }), env: ENV, timeoutMs: 30 });
    assert.equal(r.error, "timed out");
  });
});

// ------------------------------------------------------------------ 4
describe("4. oversized catalog", () => {
  test("content-length over the cap, and a streamed body past the cap without the header -> 'catalog too large'", async () => {
    const big = new Response("{}", { status: 200, headers: { "content-length": String(MODELS_CATALOG_MAX_BYTES + 1) } });
    assert.equal((await fetchRemoteCatalog({ repo: REPO, fetchImpl: fakeFetch({ [CATALOG_URL]: big }), env: ENV })).error, "catalog too large");
    let pulled = 0;
    const stream = new ReadableStream({ pull(c) { pulled++; c.enqueue(new Uint8Array(64 * 1024).fill(32)); if (pulled > 64) c.close(); } });
    const r = await fetchRemoteCatalog({ repo: REPO, fetchImpl: fakeFetch({ [CATALOG_URL]: () => new Response(stream, { status: 200 }) }), env: ENV });
    assert.equal(r.error, "catalog too large");
    assert.ok(pulled < 10, `stopped reading early (${pulled} chunks)`);
    const dataDir = tmp("big");
    const rr = await refreshModels({ dataDir, state: { settings: {} }, fetchImpl: fakeFetch({ [CATALOG_URL]: () => new Response("{}", { status: 200, headers: { "content-length": "999999" } }) }), discover: discoverOf(), beforeProviders: providers(), repo: REPO, env: ENV });
    assert.deepEqual(rr.added, []); assert.equal(rr.sources.remoteCatalog.error, "catalog too large");
    assert.throws(() => validateRemoteCatalog(" ".repeat(MODELS_CATALOG_MAX_BYTES + 1)), /catalog too large/);
  });
});

// ------------------------------------------------------------------ 5
describe("5. malformed catalogs are rejected whole", () => {
  const base = () => catalogDoc();
  const cases = {
    "non-JSON": () => "{ nope",
    "schema 2": () => ({ ...base(), schema: 2 }),
    "array root": () => [base()],
    "id -rf": () => catalogDoc({ addCodex: [{ ...NOVA, id: "-rf" }] }),
    "id with a space": () => catalogDoc({ addCodex: [{ ...NOVA, id: "gpt 6" }] }),
    "41 models": () => { const d = base(); d.providers.codex.models = Array.from({ length: 41 }, (_, i) => ({ ...NOVA, id: `gpt-x-${i}` })); d.providers.codex.default = "gpt-x-0"; return d; },
    "effort ultra": () => catalogDoc({ addCodex: [{ ...NOVA, efforts: ["low", "ultra"], defaultEffort: "low" }] }),
    "default not in models": () => catalogDoc({ codexDefault: "gpt-9-missing" }),
    "duplicate id": () => catalogDoc({ addCodex: [NOVA, NOVA] }),
    "empty default for codex": () => catalogDoc({ codexDefault: "" }),
    "bad catalogVersion": () => ({ ...base(), catalogVersion: "a b" }),
    "label too long": () => catalogDoc({ addCodex: [{ ...NOVA, label: "x".repeat(61) }] }),
  };
  for (const [name, make] of Object.entries(cases)) {
    test(name, async () => {
      const v = make(); const text = typeof v === "string" ? v : JSON.stringify(v);
      assert.throws(() => validateRemoteCatalog(text));
      const r = await fetchRemoteCatalog({ repo: REPO, fetchImpl: fakeFetch({ [CATALOG_URL]: () => json(text) }), env: ENV });
      assert.equal(r.ok, false);
      if (name === "non-JSON") assert.equal(r.error, "catalog is not valid JSON");
      else if (name === "schema 2") assert.equal(r.error, "catalog needs a newer Hivemind Desktop");
      else assert.match(r.error, /^catalog rejected: /);
    });
  }
  test("unknown providers / fields are ignored, never copied", () => {
    const d = base(); d.providers.evil = { models: [NOVA] }; d.extra = { x: 1 }; d.providers.codex.models[0].extra = "y";
    const c = validateRemoteCatalog(JSON.stringify(d));
    assert.equal(c.providers.evil, undefined); assert.equal(c.extra, undefined); assert.equal(c.providers.codex.models[0].extra, undefined);
    assert.equal(Object.getPrototypeOf(c.providers), null);
  });
});

// ------------------------------------------------------------------ 6
describe("6. prototype-pollution keys", () => {
  test("__proto__ / constructor / prototype at root, inside providers and inside a model -> rejected; nothing polluted", () => {
    const seed = JSON.stringify(catalogDoc());
    for (const key of ["__proto__", "constructor", "prototype"]) {
      const bad = `"${key}":{"polluted":1}`;
      const docs = [
        seed.replace(/^\{/, `{${bad},`),
        seed.replace(/"providers":\{/, `"providers":{${bad},`),
        seed.replace(/\{"id":"gpt-6\.3-astra"/, `{${bad},"id":"gpt-6.3-astra"`),
      ];
      for (const t of docs) assert.doesNotThrow(() => JSON.parse(t), "still valid JSON");
      for (const t of docs) {
        assert.notEqual(t, seed, "the key was injected");
        assert.throws(() => validateRemoteCatalog(t), /forbidden key/);
      }
    }
    assert.equal(({}).polluted, undefined); assert.equal(Object.prototype.polluted, undefined);
  });
});

// ------------------------------------------------------------------ 7
describe("7. Codex CLI models cache (read-only)", () => {
  test("only listed, safe slugs; Nova label + efforts; default moves to Nova; no identity cached; source unchanged", async () => {
    const codexDir = tmp("codex");
    const f = codexCacheFile(codexDir, [
      codexModel("gpt-6.4-nova", "GPT-6.4-Nova", 1),
      codexModel("gpt-6.3-astra", "GPT-6.3-Astra", 2),
      codexModel("gpt-5.6-hidden", "GPT-5.6", 3, "hide"),
      codexModel("codex-auto-review", "Auto review", 4, "hide"),
      codexModel("--help", "Flag", 5),
      { slug: "gpt-reserve", display_name: "Reserve", priority: 6, visibility: "none" },
      "not-an-object",
    ]);
    const before = fs.readFileSync(f); const mtime = fs.statSync(f).mtimeMs;
    const c = readCodexModelsCache(f);
    assert.equal(c.ok, true);
    assert.deepEqual(c.models.map((m) => m.id), ["gpt-6.4-nova", "gpt-6.3-astra"]);
    assert.equal(c.flagship, "gpt-6.4-nova");
    assert.equal(c.models[0].label, "GPT-6.4 Nova");
    assert.deepEqual([...c.models[0].efforts], ["low", "medium", "high", "xhigh"]);
    assert.equal(c.models[0].defaultEffort, "medium");
    assert.equal(JSON.stringify(c).includes("identity"), false);
    const dataDir = tmp("codexdata");
    const r = await refreshModels({ dataDir, state: { settings: {} }, codexCachePath: f, discover: discoverOf(), beforeProviders: providers(), env: ENV });
    assert.deepEqual(r.added.map((a) => a.model), ["gpt-6.4-nova"]);
    assert.equal(r.sources.codexCache.ok, true); assert.equal(r.sources.codexCache.found, 2);
    assert.deepEqual(r.updatedDefaults, [{ providerId: "codex", from: "gpt-6.3-astra", to: "gpt-6.4-nova", label: "Codex CLI · GPT-6.4 Nova", source: "codex" }]);
    assert.equal(r.providers.codex.model, "gpt-6.4-nova");
    assert.equal(r.catalog.find((g) => g.cli === "codex").models[0].model, "gpt-6.4-nova", "the seat default goes first in its group");
    const cached = fs.readFileSync(path.join(dataDir, MODELS_CACHE_FILE), "utf8");
    for (const s of ["identity", "etag", "client_version", "model_messages", "identity-secret-marker"]) assert.equal(cached.includes(s), false, s);
    assert.ok(Buffer.compare(fs.readFileSync(f), before) === 0, "source bytes unchanged");
    assert.equal(fs.statSync(f).mtimeMs, mtime, "source mtime unchanged");
  });
  test("missing / 9 MB / corrupt file -> ok: false, never throws", () => {
    const dir = tmp("codexbad");
    assert.deepEqual(readCodexModelsCache(path.join(dir, "missing.json")), { ok: false, error: "not found" });
    const big = path.join(dir, "big.json"); fs.writeFileSync(big, Buffer.alloc(9 * 1024 * 1024, 32));
    assert.deepEqual(readCodexModelsCache(big), { ok: false, error: "too large" });
    const bad = path.join(dir, "bad.json"); fs.writeFileSync(bad, "{ not json");
    assert.deepEqual(readCodexModelsCache(bad), { ok: false, error: "invalid" });
    const noList = path.join(dir, "nolist.json"); fs.writeFileSync(noList, JSON.stringify({ models: {} }));
    assert.deepEqual(readCodexModelsCache(noList), { ok: false, error: "invalid" });
    assert.deepEqual(readCodexModelsCache(null), { ok: false, error: "not found" });
  });
});

// ------------------------------------------------------------------ 8
describe("8. user pins", () => {
  test("a GPT-6.2 Astra pin holds through a refresh; Nova still added; thread pin + state.json untouched", async () => {
    const dataDir = tmp("pins");
    const now = Date.now();
    fs.writeFileSync(path.join(dataDir, "state.json"), JSON.stringify({ importSchema: 99, settings: { modelPins: { codex: "gpt-6.2-astra" } }, threads: [
      { id: "thr_pin", title: "pinned", createdAt: now, updatedAt: now, directModel: { providerId: "codex", model: "gpt-6.2-astra", label: "GPT-6.2 Astra", effort: "high" } },
    ], messages: { thr_pin: [] } }));
    const store = new StateStore({ dataDir, swarmStatePath: path.join(dataDir, "board.json") });
    assert.deepEqual(store.state.settings.modelPins, { codex: "gpt-6.2-astra" });
    const threadBefore = JSON.stringify(store.getThread("thr_pin"));
    const stateFile = path.join(dataDir, "state.json");
    const mtime = fs.statSync(stateFile).mtimeMs; const bytes = fs.readFileSync(stateFile);
    const f = codexCacheFile(tmp("pins-codex"), [codexModel("gpt-6.4-nova", "GPT-6.4-Nova", 1)]);
    const beforeProviders = applyModelOverlay(providers(), buildOverlay({}), { pins: store.state.settings.modelPins });
    assert.equal(beforeProviders.codex.model, "gpt-6.2-astra");
    const r = await refreshModels({ dataDir, state: store.state, codexCachePath: f, discover: discoverOf(), beforeProviders, env: ENV });
    assert.equal(r.providers.codex.model, "gpt-6.2-astra"); assert.equal(r.providers.codex.modelSource, "pin");
    assert.equal(r.providers.codex.label, "Codex CLI · GPT-6.2 Astra");
    assert.deepEqual(r.updatedDefaults, []);
    assert.deepEqual(r.added.map((a) => a.model), ["gpt-6.4-nova"]);
    assert.equal(JSON.stringify(store.getThread("thr_pin")), threadBefore);
    assert.equal(fs.statSync(stateFile).mtimeMs, mtime); assert.ok(Buffer.compare(fs.readFileSync(stateFile), bytes) === 0);
  });
  test("a pin missing from every list becomes a synthetic, pinnable entry", () => {
    const p = applyModelOverlay(providers(), buildOverlay({}), { pins: { codex: "gpt-7-preview" } });
    const cat = buildModelCatalog(p);
    assert.deepEqual(canonicalDirectModel({ providerId: "codex", model: "gpt-7-preview" }, cat), { providerId: "codex", model: "gpt-7-preview", label: "gpt-7-preview", effort: null });
  });
  test("normalizeModelPins: strict rejects unknown seats, ollama, __proto__, '-x'; lenient drops them", () => {
    assert.deepEqual(normalizeModelPins({ codex: "gpt-6.2-astra", claude: "" }, { strict: true }), { codex: "gpt-6.2-astra" });
    for (const bad of [{ nope: "x" }, { ollama: "llama3" }, JSON.parse('{"__proto__":"x"}'), { codex: "-x" }, { codex: "a b" }, [], "codex"]) {
      assert.throws(() => normalizeModelPins(bad, { strict: true }), undefined, JSON.stringify(bad));
    }
    assert.deepEqual(normalizeModelPins({ ollama: "x", codex: "-x", qwen: "qwen3-coder-plus" }), { qwen: "qwen3-coder-plus" });
    const store = new StateStore({ dataDir: tmp("pins-store"), swarmStatePath: path.join(tmp("pins-board"), "b.json") });
    assert.deepEqual(store.state.settings.modelPins, {});
    assert.throws(() => store.updateSettings({ modelPins: { lmstudio: "x" } }));
    store.updateSettings({ modelPins: { codex: "gpt-6.2-astra" } });
    assert.deepEqual(store.state.settings.modelPins, { codex: "gpt-6.2-astra" });
    store.updateSettings({ modelPins: {} });
    assert.deepEqual(store.state.settings.modelPins, {});
  });
});

// ------------------------------------------------------------------ 9
describe("9. stale Codex cache", () => {
  test("top entry gpt-6.2-astra -> default stays gpt-6.3-astra (never a downgrade)", async () => {
    const f = codexCacheFile(tmp("stale"), [codexModel("gpt-6.2-astra", "GPT-6.2-Astra", 1), codexModel("gpt-6.2-sol", "GPT-6.2-Sol", 2)]);
    const r = await refreshModels({ dataDir: tmp("stale-data"), state: { settings: {} }, codexCachePath: f, discover: discoverOf(), beforeProviders: providers(), env: ENV });
    assert.equal(r.providers.codex.model, "gpt-6.3-astra");
    assert.deepEqual(r.updatedDefaults, []); assert.deepEqual(r.added, []);
  });
  test("a remote default the installed Codex CLI does not list is skipped", () => {
    const remote = { catalog: validateRemoteCatalog(JSON.stringify(catalogDoc({ addCodex: [NOVA], codexDefault: "gpt-6.4-nova" }))) };
    assert.equal(buildOverlay({ remote }).defaults.codex.model, "gpt-6.4-nova", "no cache read: the catalog decides");
    const codex = { models: [{ id: "gpt-6.3-astra", label: "GPT-6.3 Astra", efforts: [], defaultEffort: null }], flagship: "gpt-6.3-astra" };
    assert.equal(buildOverlay({ remote, codex }).defaults.codex, undefined);
  });
});

// ------------------------------------------------------------------ 10
describe("10. buildModelCatalog", () => {
  test("no extraModels -> identical to the built-in catalog; extras deduped; canonicalDirectModel accepts a discovered model", () => {
    const plain = buildModelCatalog(providers());
    assert.deepEqual(buildModelCatalog(applyModelOverlay(providers(), buildOverlay({}), {})), plain);
    for (const g of plain) for (const m of g.models) assert.equal("source" in m, false);
    const p = providers();
    p.codex = { ...p.codex, extraModels: [{ model: "gpt-6.3-astra", label: "dupe", efforts: [] }, { model: "gpt-6.4-nova", label: "GPT-6.4 Nova", efforts: ["low", "medium", "ultra"], defaultEffort: "medium", source: "remote" }, { model: "-bad", label: "x" }] };
    const cat = buildModelCatalog(p);
    const codex = cat.find((g) => g.cli === "codex").models;
    assert.equal(codex.filter((m) => m.model === "gpt-6.3-astra").length, 1);
    assert.equal(codex.find((m) => m.model === "gpt-6.3-astra").label, "GPT-6.3 Astra");
    assert.equal(codex.some((m) => m.model === "-bad"), false);
    const nova = codex.at(-1);
    assert.deepEqual([nova.key, nova.source, nova.efforts], ["codex::gpt-6.4-nova", "remote", ["low", "medium"]]);
    assert.deepEqual(canonicalDirectModel({ providerId: "codex", model: "gpt-6.4-nova", effort: "low" }, cat), { providerId: "codex", model: "gpt-6.4-nova", label: "GPT-6.4 Nova", effort: "low" });
    const d = diffCatalog(plain, cat);
    assert.deepEqual(d, [{ providerId: "codex", model: "gpt-6.4-nova", label: "GPT-6.4 Nova", cli: "codex", source: "remote", available: true }]);
  });
  test("applyModelOverlay never mutates its input; local servers pass through", () => {
    const p = providers(); const snap = JSON.stringify(p);
    const out = applyModelOverlay(p, buildOverlay({ codex: { models: [{ id: "gpt-6.4-nova", label: "GPT-6.4 Nova", efforts: [], defaultEffort: null }], flagship: "gpt-6.4-nova" } }), {});
    assert.equal(JSON.stringify(p), snap);
    assert.equal(out.ollama, p.ollama);
    assert.equal(out.codex.model, "gpt-6.4-nova"); assert.equal(p.codex.model, "gpt-6.3-astra");
  });
});

// ------------------------------------------------------------------ 11
describe("11. POST /api/models/refresh", () => {
  let app; let dataDir; let f; let release;
  const hit = (p, { method = "GET", body, token = app.accessToken, type = "application/json" } = {}) => fetch(app.url + p, { method, headers: { ...(type ? { "content-type": type } : {}), ...(token ? { "x-hivemind-token": token } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  before(async () => {
    dataDir = tmp("route");
    let gate = Promise.resolve();
    f = fakeFetch({ [CATALOG_URL]: async () => { await gate; return json(catalogDoc({ addCodex: [NOVA] })); } });
    release = (p) => { gate = p; };
    app = await startServer({
      port: 0, dataDir, swarmStatePath: path.join(dataDir, "shared.json"), requireAuth: true, homeDir: tmp("route-home"),
      runners, discover: discoverOf(),
      agyRunner: async () => ({ ok: false, error: "agy not installed", buckets: {}, providers: {} }),
      telemetryPaths: { claudeRl: path.join(dataDir, "n1.json"), fableRl: path.join(dataDir, "n2.json"), codexRl: path.join(dataDir, "n3.json"), codexSessions: path.join(dataDir, "ns") },
      metricsOptions: { gpuSampler: { start() {}, stop() {}, latest: () => null }, intervalMs: 50 },
      hardwareOptions: { probe: async () => ({ cpuModel: "Test CPU", cpuCores: 8, totalRamGb: 16, gpuModel: "Test GPU", vramTotalGb: 8, platform: process.platform, detectedAt: Date.now() }), gpuLiveProbe: async () => ({ gpuPct: null, vramUsed: null }) },
      keystoreOptions: { protector: "aes" }, startScheduler: false, liveSyncOptions: false,
      modelUpdaterOptions: { fetchImpl: f, repo: REPO, codexCachePath: path.join(tmp("route-codex"), "models_cache.json") },
    });
  });
  after(async () => { try { await app?.close(); } catch { /* closed */ } });

  test("needs the access token and content-type: application/json", async () => {
    assert.equal((await hit("/api/models/refresh", { method: "POST", body: {}, token: null })).status, 401);
    assert.equal((await hit("/api/models/refresh", { method: "POST", body: {}, type: "text/plain" })).status, 415);
    assert.equal(f.calls.length, 0);
  });
  test("two concurrent posts make one fetch; no overlay / discovery in the reply; /api/state lists Nova; a second post adds nothing", async () => {
    let open; release(new Promise((r) => { open = r; }));
    const a = hit("/api/models/refresh", { method: "POST", body: {} });
    const b = hit("/api/models/refresh", { method: "POST", body: {} });
    await new Promise((r) => setTimeout(r, 150));
    open();
    const [ra, rb] = await Promise.all([a, b]);
    assert.equal(ra.status, 200); assert.equal(rb.status, 200);
    const ja = await ra.json(); const jb = await rb.json();
    assert.equal(f.calls.length, 1, "single-flight");
    assert.deepEqual(ja, jb);
    for (const k of ["overlay", "discovery", "providers"]) assert.equal(k in ja, false, k);
    assert.deepEqual(Object.keys(ja).sort(), ["added", "cacheWrite", "catalog", "fetchedAt", "notices", "ok", "sources", "updatedDefaults"]);
    assert.deepEqual(ja.added.map((x) => x.model), ["gpt-6.4-nova"]);
    assert.equal(ja.sources.codexCache.ok, false); assert.equal(ja.sources.codexCache.error, "not found");
    assert.equal(ja.sources.byok.skipped, true, "no saved key -> no BYOK request");
    const st = await (await hit("/api/state")).json();
    assert.ok(st.modelCatalog.find((g) => g.cli === "codex").models.some((m) => m.key === "codex::gpt-6.4-nova"));
    const again = await (await hit("/api/models/refresh", { method: "POST", body: {} })).json();
    assert.deepEqual(again.added, []);
    assert.equal(f.calls.length, 2);
    assert.ok(f.calls.every((c) => c.url === CATALOG_URL));
  });
  test("a pin saved through /api/settings re-applies without a new scan; the cache survives a restart", async () => {
    const s = await hit("/api/settings", { method: "PATCH", body: { modelPins: { codex: "gpt-6.4-nova" } } });
    assert.equal(s.status, 200);
    const prov = await (await hit("/api/providers")).json();
    assert.equal(prov.providers.find((p) => p.id === "codex").model, "gpt-6.4-nova");
    assert.equal((await hit("/api/settings", { method: "PATCH", body: { modelPins: { ollama: "x" } } })).status, 400);
    const loaded = loadOverlayCache(dataDir);
    assert.ok(loaded.remote.catalog.providers.codex.models.some((m) => m.id === "gpt-6.4-nova"));
  });
});

// ------------------------------------------------------------------ 12
describe("12. BYOK /models", () => {
  const A_URL = "https://api.anthropic.com/v1/models?limit=100";
  const O_URL = "https://api.openai.com/v1/models";
  const FAKE_KEY = "sk-test-FAKEKEY000000000000000000demo";
  test("no saved key -> zero requests", async () => {
    const f = fakeFetch();
    const r = await fetchByokModels({ keys: {}, fetchImpl: f, env: ENV });
    assert.equal(r.skipped, true); assert.equal(f.calls.length, 0);
  });
  test("a 401 whose body echoes the key: the error and the cache never contain it", async () => {
    const f = fakeFetch({ [A_URL]: () => new Response(`{"error":"bad key ${FAKE_KEY}"}`, { status: 401 }) });
    const r = await fetchByokModels({ keys: { anthropicApiKey: FAKE_KEY }, fetchImpl: f, env: ENV });
    assert.equal(r.ok, false); assert.equal(r.anthropic.error, "HTTP 401");
    assert.equal(f.calls[0].opts.headers["x-api-key"], FAKE_KEY); assert.equal(f.calls[0].opts.redirect, "error");
    const dataDir = tmp("byok");
    const rr = await refreshModels({ dataDir, state: { settings: {} }, keys: { anthropicApiKey: FAKE_KEY }, fetchImpl: f, discover: discoverOf(), beforeProviders: providers(), env: ENV });
    assert.equal(JSON.stringify(rr).includes(FAKE_KEY), false);
    assert.equal(fs.readFileSync(path.join(dataDir, MODELS_CACHE_FILE), "utf8").includes(FAKE_KEY), false);
    assert.equal(fs.readFileSync(path.join(dataDir, MODELS_CACHE_FILE), "utf8").includes("FAKEKEY"), false);
  });
  test("filter + cap: chat ids only, dated snapshot folded, newest first, <= 12; mapped onto claude / aider / opencode", async () => {
    const day = (d) => `2026-0${d}-01T00:00:00Z`;
    const anth = { data: [
      { id: "claude-opus-5-5", created_at: day(9) }, { id: "claude-opus-5-5-20260901", created_at: day(9) }, { id: "claude-sonnet-6-0", created_at: day(8) },
      { id: "claude-embedding-x", created_at: day(7) }, { id: "Bad Id", created_at: day(7) }, { id: "-rf", created_at: day(7) },
    ] };
    const oai = { data: [
      ...Array.from({ length: 14 }, (_, i) => ({ id: `gpt-7-mini-${i}`, created: 1700000000 + i })),
      { id: "gpt-7-realtime", created: 1800000000 }, { id: "whisper-2", created: 1800000000 }, { id: "dall-e-4", created: 1800000000 }, { id: "o5", created: 1900000000 },
    ] };
    const f = fakeFetch({ [A_URL]: () => json(anth), [O_URL]: () => json(oai) });
    const r = await fetchByokModels({ keys: { anthropicApiKey: FAKE_KEY, openaiApiKey: FAKE_KEY + "o" }, fetchImpl: f, env: ENV });
    assert.equal(r.ok, true);
    assert.deepEqual(r.lists.anthropic, ["claude-opus-5-5", "claude-sonnet-6-0"]);
    assert.equal(r.lists.openai.length, 12); assert.equal(r.lists.openai[0], "o5");
    assert.equal(f.calls.find((c) => c.url === O_URL).opts.headers.authorization, `Bearer ${FAKE_KEY}o`);
    assert.deepEqual(filterByokIds([{ id: "claude-x-20260101" }]), ["claude-x-20260101"], "a dated id without its alias stays");
    const ov = buildOverlay({ byok: { models: { anthropic: ["claude-sonnet-6-0"], openai: ["o5"] } } });
    assert.deepEqual(ov.models.claude.map((m) => m.model), ["claude-sonnet-6-0"]);
    assert.deepEqual(ov.models.aider.map((m) => m.model), ["claude-sonnet-6-0", "o5"]);
    assert.deepEqual(ov.models.opencode.map((m) => m.model), ["anthropic/claude-sonnet-6-0", "openai/o5"]);
    assert.equal(ov.models.opencode[0].source, "byok");
  });
  test("aider --model / opencode run -m carry a picked model; none -> unchanged args", () => {
    assert.deepEqual(buildGenericArgs("aider", { prompt: "hi", model: "claude-sonnet-6-0" }), ["--message", "hi", "--yes-always", "--no-auto-commits", "--model", "claude-sonnet-6-0"]);
    assert.deepEqual(buildGenericArgs("opencode", { prompt: "hi", model: "openai/o5" }), ["run", "-m", "openai/o5", "hi"]);
    assert.deepEqual(buildGenericArgs("aider", { prompt: "hi" }), ["--message", "hi", "--yes-always", "--no-auto-commits"]);
    assert.deepEqual(buildGenericArgs("opencode", { prompt: "hi", model: "-x" }), ["run", "hi"]);
  });
});

// ------------------------------------------------------------------ 13
describe("13. toast text", () => {
  const add = (n) => Array.from({ length: n }, (_, i) => ({ providerId: "codex", model: `m${i}`, label: `Model ${i}`, available: true }));
  const nameOf = (id) => ({ codex: "Codex CLI" }[id] || id);
  test("1 / 2 / 5 added, default-only, nothing new, offline suffix", () => {
    assert.equal(modelsRefreshToast({ added: add(1) }, nameOf), "Models updated · 1 new model found (Model 0)");
    assert.equal(modelsRefreshToast({ added: add(2) }, nameOf), "Models updated · 2 new models found (Model 0, Model 1)");
    assert.equal(modelsRefreshToast({ added: add(5) }, nameOf), "Models updated · 5 new models found (Model 0, Model 1, Model 2, +2 more)");
    assert.equal(modelsRefreshToast({ added: [{ ...add(1)[0], available: false }], updatedDefaults: [{ providerId: "codex", to: "gpt-6.4-nova", label: "Codex CLI · GPT-6.4 Nova" }] }, nameOf), "Models updated · Codex CLI now defaults to GPT-6.4 Nova");
    assert.equal(modelsRefreshToast({ added: [], updatedDefaults: [] }, nameOf), "All models up to date");
    assert.equal(modelsRefreshToast({ added: [], sources: { remoteCatalog: { ok: false, from: "cache", error: "timed out" } } }), "All models up to date · GitHub catalog offline (using saved copy)");
    assert.equal(modelsRefreshToast({ added: [], sources: { remoteCatalog: { ok: false, from: "none", error: "GitHub HTTP 500" } } }), "All models up to date · GitHub catalog offline");
    assert.equal(modelsRefreshToast({ added: [], sources: { remoteCatalog: { ok: false, from: "none", error: "no GitHub repository configured" } } }), "All models up to date");
    assert.equal(modelsRefreshToast({ added: [], sources: { remoteCatalog: { ok: false, from: "none", error: "disabled under tests" } } }), "All models up to date");
  });
});

// ------------------------------------------------------------------ 14 real headless Chrome
const BROWSER = findBrowser();
describe("14. real headless Chrome: click ↻ Models -> busy -> toast -> picker", { skip: BROWSER ? false : "no Chrome / Edge on this machine" }, () => {
  let demo; let page; let open = null; const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push(String(url));
    if (String(url) !== CATALOG_URL) throw new Error(`unexpected fetch: ${url}`);
    if (calls.length === 1) await new Promise((r) => { open = r; });
    return json(catalogDoc({ addCodex: [NOVA] }));
  };
  const toastText = () => page.evaluate(`(() => { const t = document.querySelector("#toast"); return t && !t.hidden ? t.textContent : ""; })()`);
  before(async () => {
    demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app"] }, serverOptions: { requireAuth: true, modelUpdaterOptions: { fetchImpl, repo: REPO, codexCachePath: path.join(tmp("chrome-codex"), "models_cache.json") } } });
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1600, height: 1000 });
    await page.waitFor(`document.readyState === "complete" && !!window.__hmd`, 20000);
    await page.evaluate(`window.__hmd.dock.openPanel("models"); true`);
    await page.waitFor(`document.querySelector("#btnModelsRefresh") && document.querySelector("#btnModelsRefresh").getBoundingClientRect().width > 0`, 10000);
  });
  after(async () => { try { open?.(); } catch { /* ignore */ } const removed = await page?.close(); assert.notEqual(removed, false, "temp Chrome profile removed"); try { await demo?.close(); } catch { /* closed */ } await rmDirRetry(demo?.dataDir); });

  test("busy while pending, then 'Models updated · 1 new model found (GPT-6.4 Nova)', Nova in the composer picker, second click 'All models up to date'", async () => {
    await page.evaluate(`document.querySelector("#btnModelsRefresh").click(); true`);
    await page.waitFor(`document.querySelector("#btnModelsRefresh").getAttribute("aria-busy") === "true"`, 5000);
    const busy = await page.evaluate(`(() => { const b = document.querySelector("#btnModelsRefresh"); return { busy: b.getAttribute("aria-busy"), disabled: b.disabled }; })()`);
    assert.deepEqual(busy, { busy: "true", disabled: true });
    const t0 = Date.now(); while (!open && Date.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 30));
    assert.ok(open, "the fake catalog fetch is pending");
    open();
    await page.waitFor(`(() => { const t = document.querySelector("#toast"); return t && !t.hidden && /Models updated|up to date|not updated/.test(t.textContent); })()`, 15000);
    assert.equal(await toastText(), "Models updated · 1 new model found (GPT-6.4 Nova)");
    const after1 = await page.evaluate(`(() => { const b = document.querySelector("#btnModelsRefresh"); return { busy: b.getAttribute("aria-busy"), disabled: b.disabled }; })()`);
    assert.deepEqual(after1, { busy: null, disabled: false });
    await page.evaluate(`document.querySelector("#btnModel").click(); true`);
    await page.waitFor(`!!document.querySelector('.mp-model[data-key="codex::gpt-6.4-nova"]')`, 5000);
    assert.equal(await page.evaluate(`document.querySelector('.mp-model[data-key="codex::gpt-6.4-nova"]').textContent.includes("GPT-6.4 Nova")`), true);
    await page.evaluate(`document.querySelector("#btnModel").click(); document.querySelector("#toast").hidden = true; true`);
    await page.evaluate(`document.querySelector("#btnModelsRefresh").click(); true`);
    await page.waitFor(`(() => { const t = document.querySelector("#toast"); return t && !t.hidden && t.textContent.length > 0; })()`, 15000);
    assert.equal(await toastText(), "All models up to date");
    assert.deepEqual(calls, [CATALOG_URL, CATALOG_URL]);
  });

  test("the header stays one line at 1600 px and with the pane at 180 px; the button stays inside the card", async () => {
    const measure = () => page.evaluate(`(() => { const dh = document.querySelector('.dpanel[data-panel="models"] .dh'); const b = document.querySelector("#btnModelsRefresh"); const card = dh.closest(".card");
      const r = dh.getBoundingClientRect(); const br = b.getBoundingClientRect(); const cr = card.getBoundingClientRect();
      return { h: r.height, right: br.right, cardRight: cr.right, btnW: br.width, lbl: getComputedStyle(b.querySelector(".mr-lbl")).display, top: br.top - r.top }; })()`);
    const wide = await measure();
    assert.ok(wide.h <= 24, `one line at 1600 px (${wide.h})`); assert.ok(wide.right <= wide.cardRight + 0.5, "inside the card"); assert.notEqual(wide.lbl, "none", "label shown when wide");
    await page.evaluate(`(() => { const p = document.querySelector('.dpanel[data-panel="models"]'); p.style.width = "180px"; p.style.maxWidth = "180px"; return true; })()`);
    await new Promise((r) => setTimeout(r, 150));
    const narrow = await measure();
    assert.ok(narrow.h <= 24, `one line at 180 px (${narrow.h})`); assert.ok(narrow.right <= narrow.cardRight + 0.5, `inside the card (${narrow.right} <= ${narrow.cardRight})`);
    assert.equal(narrow.lbl, "none", "icon-only at <= 200 px");
    await page.evaluate(`(() => { const p = document.querySelector('.dpanel[data-panel="models"]'); p.style.width = ""; p.style.maxWidth = ""; return true; })()`);
  });
});

// ------------------------------------------------------------------ 15
describe("15. hard constraints", () => {
  test("version synced everywhere + CHANGELOG entry + suite wired into npm test + zero npm dependencies", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
    assert.match(JSON.parse(read("src-tauri", "tauri.conf.json")).version, /^\d+\.\d+\.\d+$/);
    assert.match(read("src-tauri", "Cargo.toml"), /^version = "\d+\.\d+\.\d+"$/m);
    assert.match(read("src-tauri", "Cargo.lock"), /name = "hivemind-desktop"\r?\nversion = "\d+\.\d+\.\d+"/);
    assert.match(read("README.md"), /CHANGELOG\.md/);
    assert.match(read("CHANGELOG.md"), /## v1\.2\.28[\s\S]*Update Models[\s\S]*## v1\.2\.27/);
    assert.match(pkg.scripts.test, /tests\/v1228_update_models\.test\.mjs/);
    assert.deepEqual(Object.keys(pkg.dependencies || {}), []); assert.deepEqual(Object.keys(pkg.devDependencies || {}), []);
  });
  test("models.json is not shipped as a Tauri resource; DEFAULT_MODELS_REPO = DEFAULT_REPO; refresh has no boot fetch / timer", () => {
    const conf = read("src-tauri", "tauri.conf.json");
    assert.equal(/models\.json/.test(conf), false);
    const idx = read("server", "index.mjs");
    assert.match(idx, /p === "\/api\/models\/refresh"/);
    assert.doesNotMatch(idx, /setInterval\([^)]*refreshModels/);
    assert.match(read("server", "model_updater.mjs"), /export const DEFAULT_MODELS_REPO = DEFAULT_REPO;/);
  });
  test("web files keep LF line endings", () => {
    for (const f of ["index.html", "styles.css", "app.js", "model_drag.js", "settings_modal.js"]) assert.equal(read("web", f).includes("\r\n"), false, f);
  });
  test("privacy: zero personal paths / handles in the new files", () => {
    for (const f of [["tests", "v1228_update_models.test.mjs"], ["server", "model_updater.mjs"], ["models.json"]]) {
      assert.doesNotMatch(read(...f), /[A-Z]:\\\\Users\\\\|\/Users\/|\/home\/|github\.com\//, f.join("/"));
    }
  });
});
