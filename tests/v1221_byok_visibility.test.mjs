// v1.2.21 BYOK visibility: Aider / OpenCode are hidden until an API key is configured.
//  - pure: hasByokConfig (stored key / env var / CLI config file, presence-only), buildProviders + discoverAll flags;
//  - pure: splitModelGroups (needsApiKey vs notInstalled), capability options, pickForTask, slash availability;
//  - static wiring: server/index.mjs passes a keystore boolean and refreshes discovery on key changes; footer markup;
//  - real headless Chrome: no Aider / OpenCode cards and a "need API key" footer + tooltip until a key arrives,
//    then their slim pills appear under "Budget, BYOK & Local".
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { hasByokConfig, buildProviders, discoverAll, byokConfigPaths, BYOK_ENV_VARS, PROVIDER_CATALOG } from "../server/discovery.mjs";
import { splitModelGroups } from "../web/model_drag.js";
import { capabilityOptions, resolveCapabilityRoute } from "../server/capabilities.mjs";
import { pickForTask, buildRouterState, slashTargetAvailable } from "../server/router.mjs";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const HOME = path.join(os.tmpdir(), "hmd-byok-fake-home"); // never touched on disk: `exists` is injected
const NONE = () => false;
const only = (...files) => (f) => files.map((x) => path.normalize(x)).includes(path.normalize(f));
const BYOK_IDS = ["aider", "opencode"];
// v1.2.22: login CLIs now also need a sign-in; these env tokens sign in claude / codex / qwen / copilot without counting
// as a BYOK key (none of them is in BYOK_ENV_VARS), so every BYOK assertion below keeps its meaning.
const SIGNED = Object.freeze({ CLAUDE_CODE_OAUTH_TOKEN: "x", CODEX_API_KEY: "x", DASHSCOPE_API_KEY: "x", GH_TOKEN: "x" });

describe("v1.2.21 unit: hasByokConfig", () => {
  for (const cli of BYOK_IDS) {
    test(`${cli}: empty env, no config files, no stored key -> false`, () => {
      assert.equal(hasByokConfig(cli, { env: {}, home: HOME, platform: "linux", exists: NONE }), false);
      assert.equal(hasByokConfig(cli, { env: {}, home: HOME, platform: "win32", exists: NONE, hasStoredKey: false }), false);
    });
    test(`${cli}: any standard LLM API key env var -> true; blank values do not count`, () => {
      for (const k of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "OPENROUTER_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "DEEPSEEK_API_KEY", "XAI_API_KEY", "GROQ_API_KEY", "MISTRAL_API_KEY", "AZURE_API_KEY"]) {
        assert.equal(hasByokConfig(cli, { env: { [k]: "x" }, home: HOME, exists: NONE }), true, k);
        assert.equal(hasByokConfig(cli, { env: { [k]: "" }, home: HOME, exists: NONE }), false, `${k} empty`);
        assert.equal(hasByokConfig(cli, { env: { [k]: "   " }, home: HOME, exists: NONE }), false, `${k} blank`);
      }
      assert.equal(BYOK_ENV_VARS.length, 10);
      assert.equal(hasByokConfig(cli, { env: { PATH: "/usr/bin", SOME_OTHER_TOKEN: "x" }, home: HOME, exists: NONE }), false, "unrelated vars ignored");
    });
    test(`${cli}: hasStoredKey: true -> true (strictly boolean)`, () => {
      assert.equal(hasByokConfig(cli, { env: {}, home: HOME, exists: NONE, hasStoredKey: true }), true);
      assert.equal(hasByokConfig(cli, { env: {}, home: HOME, exists: NONE, hasStoredKey: "yes" }), false, "truthy non-boolean is not a stored key");
    });
  }
  test("aider: ~/.aider.conf.yml or ~/.aider.env -> true", () => {
    assert.equal(hasByokConfig("aider", { env: {}, home: HOME, exists: only(path.join(HOME, ".aider.conf.yml")) }), true);
    assert.equal(hasByokConfig("aider", { env: {}, home: HOME, exists: only(path.join(HOME, ".aider.env")) }), true);
    assert.equal(hasByokConfig("aider", { env: {}, home: HOME, exists: only(path.join(HOME, ".local", "share", "opencode", "auth.json")) }), false, "another CLI's file does not count");
  });
  test("opencode: auth.json / opencode.json / config.json, plus APPDATA / LOCALAPPDATA on Windows -> true", () => {
    for (const f of [path.join(HOME, ".local", "share", "opencode", "auth.json"), path.join(HOME, ".config", "opencode", "opencode.json"), path.join(HOME, ".config", "opencode", "config.json")]) {
      assert.equal(hasByokConfig("opencode", { env: {}, home: HOME, platform: "linux", exists: only(f) }), true, f);
    }
    const env = { APPDATA: path.join(HOME, "AppData", "Roaming"), LOCALAPPDATA: path.join(HOME, "AppData", "Local") };
    assert.equal(hasByokConfig("opencode", { env, home: HOME, platform: "win32", exists: only(path.join(env.APPDATA, "opencode", "auth.json")) }), true);
    assert.equal(hasByokConfig("opencode", { env, home: HOME, platform: "win32", exists: only(path.join(env.LOCALAPPDATA, "opencode", "auth.json")) }), true);
    assert.equal(hasByokConfig("opencode", { env, home: HOME, platform: "linux", exists: only(path.join(env.APPDATA, "opencode", "auth.json")) }), false, "APPDATA only on Windows");
    assert.equal(hasByokConfig("opencode", { env: {}, home: HOME, exists: only(path.join(HOME, ".aider.conf.yml")) }), false);
  });
  test("privacy: presence-only - never reads a file, never returns a secret, a throwing probe is 'absent'", () => {
    const seen = [];
    const r = hasByokConfig("opencode", { env: { APPDATA: "A", LOCALAPPDATA: "L" }, home: HOME, platform: "win32", exists: (f) => { seen.push(f); return false; } });
    assert.equal(r, false); assert.equal(typeof r, "boolean");
    assert.deepEqual(seen, byokConfigPaths("opencode", { env: { APPDATA: "A", LOCALAPPDATA: "L" }, home: HOME, platform: "win32" }));
    assert.equal(typeof hasByokConfig("aider", { env: { OPENAI_API_KEY: "sk-secret-value" }, home: HOME, exists: NONE }), "boolean");
    assert.equal(hasByokConfig("aider", { env: {}, home: HOME, exists: () => { throw new Error("EACCES"); } }), false);
    const src = read("server", "discovery.mjs");
    const fn = src.slice(src.indexOf("export function hasByokConfig"), src.indexOf("export function buildProviders"));
    assert.doesNotMatch(fn, /readFile|readFileSync|JSON\.parse|console\.|createReadStream/, "never reads or logs");
  });
});

// ------------------------------------------------------------------ buildProviders / discoverAll
const CLIS = (ids) => Object.fromEntries(ids.map((c) => [c, { cli: c, found: true, path: `/fake/bin/${c}`, status: "ok" }]));
const FOUND = ["claude", "codex", "agy", "qwen", "copilot", "aider", "opencode"];

describe("v1.2.21 unit: buildProviders / discoverAll", () => {
  test("catalog: only aider and opencode require an API key", () => {
    assert.deepEqual(Object.entries(PROVIDER_CATALOG).filter(([, c]) => c.requiresApiKey === true).map(([id]) => id), BYOK_IDS);
  });
  test("installed aider + opencode with NO key -> available:false, needsApiKey:true, configured:false (still installed)", () => {
    const p = buildProviders({ clis: CLIS(FOUND), env: {}, home: HOME, platform: "linux", exists: NONE });
    for (const id of BYOK_IDS) {
      assert.equal(p[id].available, false, id); assert.equal(p[id].needsApiKey, true, id); assert.equal(p[id].configured, false, id);
      assert.equal(p[id].installed, true, id); assert.equal(p[id].binPath, `/fake/bin/${id}`, id); assert.equal(p[id].discovery, "needs_api_key");
    }
  });
  test("installed aider + opencode WITH a key (env, stored, or config file) -> available:true, needsApiKey:false, configured:true", () => {
    for (const opts of [{ env: { OPENROUTER_API_KEY: "x" } }, { env: {}, hasStoredKey: true }, { env: {}, exists: (f) => f.endsWith(".aider.conf.yml") || f.endsWith("auth.json") }]) {
      const p = buildProviders({ clis: CLIS(FOUND), home: HOME, platform: "linux", exists: NONE, ...opts });
      for (const id of BYOK_IDS) { assert.equal(p[id].available, true, id); assert.equal(p[id].needsApiKey, false, id); assert.equal(p[id].configured, true, id); }
    }
  });
  test("a key via one CLI's config file only unlocks that CLI", () => {
    const p = buildProviders({ clis: CLIS(FOUND), env: {}, home: HOME, platform: "linux", exists: only(path.join(HOME, ".aider.env")) });
    assert.equal(p.aider.available, true); assert.equal(p.opencode.available, false); assert.equal(p.opencode.needsApiKey, true);
  });
  test("not-installed BYOK CLIs are simply not installed (needsApiKey false), never 'needs key'", () => {
    const p = buildProviders({ clis: CLIS(["claude"]), env: {}, home: HOME, exists: NONE });
    for (const id of BYOK_IDS) { assert.equal(p[id].available, false); assert.equal(p[id].needsApiKey, false); assert.equal(p[id].installed, false); }
  });
  test("non-BYOK providers are unchanged: configured:true, needsApiKey:false regardless of keys", () => {
    const local = { ollama: { reachable: true, kind: "ollama", models: ["m:7b"] }, "my-box": { reachable: true, kind: "openai", baseUrl: "http://127.0.0.1:9", models: [] } };
    const p = buildProviders({ clis: CLIS(FOUND), local, env: { ...SIGNED }, home: HOME, exists: NONE });
    for (const id of ["claude", "fable", "gclaude", "gemini", "codex", "copilot", "qwen", "ollama", "lmstudio", "local:my-box"]) {
      assert.equal(p[id].configured, true, id); assert.equal(p[id].needsApiKey, false, id);
    }
    for (const id of ["claude", "fable", "gclaude", "gemini", "codex", "copilot", "qwen", "ollama", "local:my-box"]) assert.equal(p[id].available, true, id);
    assert.equal(p.lmstudio.available, false);
  });
  test("discoverAll threads hasStoredKey + env + exists through to the provider flags", async () => {
    const opts = { skipPath: true, skipLocal: true, env: {}, home: HOME, platform: "linux", exists: NONE, overrides: {} };
    // no real CLIs are discovered with skipPath on a fake home, so the BYOK flags stay "not installed" -> needsApiKey false
    const d = await discoverAll(opts);
    for (const id of BYOK_IDS) assert.equal(d.providers[id].needsApiKey, false);
    assert.equal(d.providers.aider.requiresApiKey, true);
    assert.match(read("server", "discovery.mjs"), /const providers = buildProviders\(\{ clis, local, localModel, env, platform, home, hasStoredKey: hasStoredKey === true, exists(, telemetry, authFailedClis)? \}\);/);
  });
});

// ------------------------------------------------------------------ UI grouping
const P = (id, tier, extra = {}) => ({ id, tier, available: true, ...extra });
const NEED = { available: false, needsApiKey: true, configured: false, installed: true };
const LIST = [P("claude", "flagship"), P("qwen", "budget"), P("aider", "mid", NEED), P("opencode", "mid", NEED), P("ollama", "local", { available: false }), P("lmstudio", "local", { available: false }), P("copilot", "mid")];

describe("v1.2.21 unit: splitModelGroups", () => {
  test("unconfigured aider / opencode are excluded from both sections and counted in needsApiKey", () => {
    const g = splitModelGroups(LIST);
    assert.deepEqual(g.quota.map((p) => p.id), ["claude"]);
    assert.deepEqual(g.unmetered.map((p) => p.id), ["qwen", "copilot"]);
    assert.deepEqual(g.needsApiKey.map((p) => p.id), ["aider", "opencode"]);
    assert.deepEqual(g.notInstalled.map((p) => p.id), ["ollama", "lmstudio"]);
    assert.equal(g.hidden, 4); assert.equal(g.hidden, g.needsApiKey.length + g.notInstalled.length);
  });
  test("needsApiKey wins even if something reports usage / available", () => {
    const g = splitModelGroups([P("aider", "mid", { needsApiKey: true, usage: { weeklyPct: 10 } }), P("opencode", "mid", { needsApiKey: true })]);
    assert.equal(g.quota.length + g.unmetered.length, 0); assert.equal(g.needsApiKey.length, 2);
  });
  test("once configured they appear in Budget, BYOK & Local", () => {
    const g = splitModelGroups(LIST.map((p) => (BYOK_IDS.includes(p.id) ? { ...p, available: true, needsApiKey: false, configured: true } : p)));
    assert.deepEqual(g.unmetered.map((p) => p.id), ["qwen", "aider", "opencode", "copilot"]);
    assert.deepEqual(g.needsApiKey, []); assert.equal(g.hidden, 2);
  });
});

// ------------------------------------------------------------------ routing
// Only the BYOK CLIs (+ optionally claude) are installed, so an unconfigured aider / opencode would be the only pick.
const routerState = (byokReady, extra = []) => buildRouterState({
  providers: buildProviders({ clis: CLIS(["aider", "opencode", ...extra]), env: byokReady ? { ...SIGNED, OPENAI_API_KEY: "x" } : { ...SIGNED }, home: HOME, exists: NONE }),
});

describe("v1.2.21 unit: capability pickers + pickForTask never offer an unconfigured BYOK harness", () => {
  test("Code Review / chart pickers: no aider / opencode without a key; offered once configured", () => {
    const off = routerState(false, ["claude"]).providers;
    for (const cap of ["code_review", "data_viz"]) assert.ok(!capabilityOptions(cap, { providers: off }).some((o) => BYOK_IDS.includes(o.id)), cap);
    const r = resolveCapabilityRoute({ text: "review my code please", providers: off });
    assert.ok(r.action === "auto" ? r.providerId === "claude" : !(r.options || []).some((o) => BYOK_IDS.includes(o.id)));
    // defence in depth: needsApiKey alone (even with available left true) is never offered
    assert.deepEqual(capabilityOptions("code_review", { providers: { aider: { id: "aider", available: true, needsApiKey: true } } }), []);
    const on = routerState(true, ["claude"]).providers;
    const ids = capabilityOptions("code_review", { providers: on }).map((o) => o.id);
    for (const id of BYOK_IDS) assert.ok(ids.includes(id), id);
  });
  test("saved capability default pointing at an unconfigured harness is not auto-routed", () => {
    const r = resolveCapabilityRoute({ text: "review my code please", providers: routerState(false, ["claude"]).providers, settings: { capabilityDefaults: { code_review: "aider" } } });
    assert.notEqual(r.providerId, "aider"); assert.doesNotMatch(r.reason || "", /saved default/);
  });
  test("pickForTask: no dispatch to unconfigured aider / opencode (auto or manual); dispatches once configured", () => {
    const off = routerState(false);
    for (const t of ["code", "fix", "boilerplate", "summarize"]) {
      const r = pickForTask(t, off); assert.equal(r.ok, false, t); assert.ok(!BYOK_IDS.includes(r.providerId), t);
    }
    for (const id of BYOK_IDS) { const m = pickForTask("code", off, { manual: id }); assert.equal(m.ok, false); assert.equal(m.blocked, "unavailable"); }
    assert.equal(pickForTask("code", { providers: { aider: { id: "aider", available: true, needsApiKey: true, capabilities: ["code"] } } }).ok, false, "needsApiKey alone blocks");
    const on = routerState(true);
    const r = pickForTask("code", on); assert.equal(r.ok, true); assert.ok(BYOK_IDS.includes(r.providerId));
    assert.equal(pickForTask("code", on, { manual: "opencode" }).ok, true);
  });
  test("slash targets report unconfigured harnesses as unavailable", () => {
    assert.equal(slashTargetAvailable("aider", routerState(false).providers), false);
    assert.equal(slashTargetAvailable("aider", routerState(true).providers), true);
  });
});

// ------------------------------------------------------------------ static wiring
describe("v1.2.21 static wiring", () => {
  const idx = read("server", "index.mjs"); const app = read("web", "app.js");
  const rm = app.slice(app.indexOf("function renderModels()"), app.indexOf("// v1.2.18: Pointer Events reorder"));
  test("server passes a keystore boolean (never the key) and refreshes discovery when a key changes", () => {
    assert.match(idx, /const storedKeyPresent = \(\) => \{ try \{ const st = keystore\.status\(\); return st\.hasOpenAiKey === true \|\| st\.hasAnthropicKey === true; \} catch \{ return false; \} \};/);
    assert.match(idx, /discoverAll\(\{[^)]*hasStoredKey: storedKeyPresent\(\)(, telemetry: tel, authFailedClis: failed(, hmdPort: boundPort)?)? \}\)/);
    assert.doesNotMatch(idx.slice(idx.indexOf("const storedKeyPresent"), idx.indexOf("const getDiscovery")), /getKey/);
    assert.match(idx, /disc = null; broadcast\("discovery", \{ reason: "keys" \}\);/);
  });
  test("renderModels: footer text variants + tooltip with names; isShownProvider hides needsApiKey", () => {
    assert.match(rm, /const \{ quota, unmetered, hidden,( needsSignIn,)? needsApiKey, notInstalled \} = splitModelGroups\(all\);/);
    assert.match(rm, /needsApiKey\.length === 1 \? "needs" : "need"/);
    assert.match(rm, /`\+\$\{notInstalled\.length\} not installed · \$\{keyTxt\}`/);
    assert.match(rm, /`Needs API key: \$\{names\(needsApiKey\)\}`/); assert.match(rm, /`Not installed: \$\{names\(notInstalled\)\}`/);
    assert.match(rm, /<div class="models-hidden muted" data-tip="\$\{esc\(tip\)\}">\$\{esc\(txt\)\}<\/div>/);
    assert.match(app, /const isShownProvider = \(p\) => \(p\.available \|\| usageOf\(p\)\.weeklyPct != null\) && !p\.needsApiKey( && !p\.needsSignIn)?;/);
  });
  test("version synced everywhere + CHANGELOG entry + suite wired into npm test + zero npm dependencies", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
    assert.match(JSON.parse(read("src-tauri", "tauri.conf.json")).version, /^\d+\.\d+\.\d+$/);
    assert.match(read("src-tauri", "Cargo.toml"), /^version = "\d+\.\d+\.\d+"$/m);
    assert.match(read("src-tauri", "Cargo.lock"), /name = "hivemind-desktop"\r?\nversion = "\d+\.\d+\.\d+"/);
    assert.match(read("README.md"), /CHANGELOG\.md/);
    assert.match(pkg.scripts.test, /tests\/v1221_byok_visibility\.test\.mjs/);
    const cl = read("CHANGELOG.md");
    assert.ok(cl.indexOf("## v1.2.21") > 0 && cl.indexOf("## v1.2.21") < cl.indexOf("## v1.2.20"));
    const entry = cl.slice(cl.indexOf("## v1.2.21"), cl.indexOf("## v1.2.20"));
    for (const s of ["Aider", "OpenCode", "API key", "Budget, BYOK & Local", "need API key"]) assert.ok(entry.includes(s), s);
    assert.deepEqual(Object.keys(pkg.dependencies || {}), []); assert.deepEqual(Object.keys(pkg.devDependencies || {}), []);
  });
  test("no personal paths in the new files", () => {
    assert.doesNotMatch(read("tests", "v1221_byok_visibility.test.mjs"), /[A-Z]:\\\\Users\\\\|\/Users\/|\/home\//);
  });
});

// ------------------------------------------------------------------ real headless Chrome
const BROWSER = findBrowser();
const U = "#models .models-compact .mcard";

describe("v1.2.21 real headless Chrome: BYOK cards hidden until a key exists", { skip: BROWSER ? false : "no Chrome / Edge on this machine" }, () => {
  let demo; let page; let keyed = false;
  const discover = async () => {
    const clis = CLIS(["claude", "codex", "agy", "qwen", "aider", "opencode"]);
    const local = { ollama: { reachable: true, kind: "ollama", models: ["qwen-demo:7b"] } };
    return { at: Date.now(), clis, local, providers: buildProviders({ clis, local, env: { ...SIGNED }, home: HOME, platform: "linux", exists: NONE, hasStoredKey: keyed }) };
  };
  before(async () => {
    demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app"] }, serverOptions: { requireAuth: true, discover } });
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1600, height: 1000 });
    await page.evaluate(`window.__hmd.dock.openPanel("models"); true`);
    await page.waitFor(`document.querySelectorAll("${U}").length >= 2 && document.querySelector("#models .models-hidden")`, 8000);
  });
  after(async () => { const removed = await page?.close(); assert.notEqual(removed, false, "temp Chrome profile removed"); try { await demo?.close(); } catch { /* closed */ } await rmDirRetry(demo?.dataDir); });

  test("unconfigured aider / opencode: zero bubbles, clean 'need API key' footer + tooltip", async () => {
    const r = await page.evaluate(`(() => { const h = document.querySelector("#models .models-hidden"); return {
      byok: document.querySelectorAll('#models .mcard[data-id="aider"], #models .mcard[data-id="opencode"]').length,
      text: h?.textContent, tip: h?.dataset.tip, compact: [...document.querySelectorAll("${U}")].map((c) => c.dataset.id), muted: h?.classList.contains("muted") }; })()`);
    assert.equal(r.byok, 0, "no Aider / OpenCode cards");
    assert.equal(r.text, "+2 not installed · 2 need API key");
    assert.equal(r.tip, "Needs API key: Aider, OpenCode · Not installed: Copilot, LM Studio");
    assert.equal(r.muted, true);
    assert.ok(r.compact.includes("qwen") && r.compact.includes("ollama"));
  });

  test("once a key is configured their slim pills appear under Budget, BYOK & Local", async () => {
    keyed = true;
    await demo.app.getDiscovery({ force: true });
    demo.app.broadcast("discovery", { reason: "keys" });
    await page.waitFor(`document.querySelectorAll('#models .models-compact .mcard[data-id="aider"], #models .models-compact .mcard[data-id="opencode"]').length === 2`, 8000);
    await sleep(150);
    const r = await page.evaluate(`(() => { const grid = document.querySelector("#models .models-compact"); const h = document.querySelector("#models .models-hidden");
      return { head: grid.previousElementSibling?.textContent, text: h?.textContent, tip: h?.dataset.tip,
        cards: ["aider", "opencode"].map((id) => { const c = grid.querySelector('.mcard[data-id="' + id + '"]'); const r = c.getBoundingClientRect(); return { id, h: r.height, bars: c.querySelectorAll(".mc-bar").length, pill: c.querySelector(".mc-head > .prio[data-prio]")?.dataset.prio, cls: c.className }; }) }; })()`);
    assert.equal(r.head, "Budget, BYOK & Local");
    for (const c of r.cards) { assert.ok(c.h <= 42, `${c.id} ${c.h} px`); assert.equal(c.bars, 0); assert.equal(c.pill, c.id); assert.match(c.cls, /\bmcard-compact\b/); }
    assert.equal(r.text, "+2 not installed"); assert.equal(r.tip, "Not installed: Copilot, LM Studio");
  });
});
