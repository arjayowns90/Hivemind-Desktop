// v2.5.0 model catalog + CLI updates (MOD-01..03, BG-05, DAT-03): the one seat resolver (numeric same-family revisions,
// pins never mutated, evidence-gated promotion), bounded `agy models` parsing / folding, the single-flight refresh
// coordinator, the hot updater's agy evidence + once-only notices, the disposable catalog cache, and the channel-following
// native CLI self-update. Every exec / fetch is an injected fake; every dataDir is an os.tmpdir() folder. No server, no
// network, no real CLI is ever started.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  parseFamily, compareRevision, resolveSeatModel, parseAgyModelsOutput, foldAgyRows, listCliModels, agyModelId,
  AGY_MODELS_TIMEOUT_MS, AGY_MODELS_MAX_BUFFER, AGY_EVIDENCE_FRESH_MS,
} from "../server/cli_models.mjs";
import {
  refreshModels, createRefreshCoordinator, announceModels, noticeText, startModelAutoRefresh, cliVersionsOf, loadOverlayCache, MODELS_CACHE_FILE,
} from "../server/model_updater.mjs";
import { BACKUP_DISPOSABLE, MODELS_CATALOG_CACHE_FILE } from "../server/backup_sync.mjs";
import { createCliWatcher, detectInstallChannel, NATIVE_UPDATE_ARGS } from "../server/cli_watcher.mjs";
import { createCliLock } from "../server/cli_lock.mjs";
import { PROVIDER_CATALOG } from "../server/discovery.mjs";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v250-cat-"));
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ } });
const tmp = (name) => fs.mkdtempSync(path.join(tmpRoot, `${name}-`));
const NOW = 1_800_000_000_000;
const OPUS = (minor, extra = {}) => ({ id: `claude-opus-5-${minor}`, label: `Opus 5.${minor}`, ...extra });

test("parseFamily / compareRevision: numeric tuples, never lexical", () => {
  assert.deepEqual(parseFamily("claude-opus-5-6"), { family: "claude-opus", revision: [5, 6] });
  assert.deepEqual(parseFamily("gpt-6.3-astra"), { family: "gpt-astra", revision: [6, 3] });
  assert.deepEqual(parseFamily("gemini-4-neon-high"), { family: "gemini-neon", revision: [4] });
  assert.equal(compareRevision([5, 10], [5, 9]), 1);
  assert.equal(compareRevision([5], [5, 0]), 0);
  assert.equal(compareRevision([5, 5], [5, 6]), -1);
});

test("resolver: Follow latest picks the highest eligible same-family revision ([5,10] > [5,9]), never cross-family", () => {
  const catalog = { claude: [OPUS(5), OPUS(9, { minCliVersion: "2.1.0" }), OPUS(10, { minCliVersion: "2.1.0" }), { id: "claude-sonnet-9-9", label: "Sonnet 9.9", minCliVersion: "2.1.0" }] };
  const r = resolveSeatModel({ seat: "claude", catalog, builtins: { claude: "claude-opus-5-5" }, cliVersions: { claude: "2.1.400" }, now: NOW });
  assert.equal(r.id, "claude-opus-5-10"); assert.equal(r.source, "latest"); assert.equal(r.family, "claude-opus");
  // the CLI is too old for both newer Opus entries -> stays on the built-in
  const old = resolveSeatModel({ seat: "claude", catalog, builtins: { claude: "claude-opus-5-5" }, cliVersions: { claude: "2.0.1" }, now: NOW });
  assert.deepEqual([old.id, old.source], ["claude-opus-5-5", "builtin"]);
  // unknown CLI version + a minCliVersion entry -> not eligible (never guessed)
  assert.equal(resolveSeatModel({ seat: "claude", catalog, builtins: { claude: "claude-opus-5-5" }, now: NOW }).id, "claude-opus-5-5");
  // a model without minCliVersion is never auto-promoted on claude.exe
  const noMin = resolveSeatModel({ seat: "claude", catalog: { claude: [OPUS(5), OPUS(7)] }, builtins: { claude: "claude-opus-5-5" }, cliVersions: { claude: "9.0.0" }, now: NOW });
  assert.equal(noMin.id, "claude-opus-5-5");
  // suppressed (rejected at runtime this session) -> skipped
  const sup = resolveSeatModel({ seat: "claude", catalog, builtins: { claude: "claude-opus-5-5" }, cliVersions: { claude: "2.1.400" }, suppressed: ["claude-opus-5-10"], now: NOW });
  assert.equal(sup.id, "claude-opus-5-9");
});

test("resolver: pins are kept verbatim, flagged pinUnavailable / upgradeAvailable, and the pins object is never mutated", () => {
  const catalog = { claude: [OPUS(5), OPUS(6, { minCliVersion: "2.1.340" })] };
  const modelPins = Object.freeze({ claude: "claude-opus-5-5" });
  const r = resolveSeatModel({ seat: "claude", modelPins, catalog, builtins: { claude: "claude-opus-5-5" }, cliVersions: { claude: "2.1.340" }, now: NOW });
  assert.equal(r.id, "claude-opus-5-5"); assert.equal(r.source, "pin"); assert.equal(r.pinned, true);
  assert.deepEqual(r.upgradeAvailable, { id: "claude-opus-5-6", label: "Opus 5.6" });
  assert.deepEqual(modelPins, { claude: "claude-opus-5-5" });
  const gone = resolveSeatModel({ seat: "claude", modelPins: { claude: "claude-opus-5-6" }, catalog, builtins: { claude: "claude-opus-5-5" }, cliVersions: { claude: "2.1.100" }, now: NOW });
  assert.equal(gone.id, "claude-opus-5-6"); assert.equal(gone.pinUnavailable, true);
  // a chat's own Direct pick wins for that chat only
  assert.equal(resolveSeatModel({ seat: "claude", threadModel: "claude-sonnet-5-5", modelPins, catalog, now: NOW }).source, "thread");
});

test("resolver: gclaude (agy) promotes only with FRESH `agy models` evidence of the id or its effort variant", () => {
  const catalog = { gclaude: [OPUS(5), OPUS(6)] };
  const base = { seat: "gclaude", catalog, builtins: { gclaude: "claude-opus-5-5" }, now: NOW };
  assert.equal(resolveSeatModel(base).id, "claude-opus-5-5", "no evidence -> built-in");
  const variant = agyModelId("claude-opus-5-6", "medium");
  const fresh = { agy: { ok: true, checkedAt: NOW - 1000, rawIds: [variant], models: [] } };
  const r = resolveSeatModel({ ...base, cliEvidence: fresh });
  assert.deepEqual([r.id, r.source], ["claude-opus-5-6", "latest"]);
  const stale = { agy: { ok: true, checkedAt: NOW - AGY_EVIDENCE_FRESH_MS - 1, rawIds: [variant], models: [] } };
  assert.equal(resolveSeatModel({ ...base, cliEvidence: stale }).id, "claude-opus-5-5", "stale evidence never promotes");
  // nothing eligible at all -> unavailable (never a cross-family guess)
  const none = resolveSeatModel({ seat: "gclaude", catalog: { gclaude: [OPUS(6)] }, now: NOW });
  assert.equal(none.id, null); assert.equal(none.unavailable, true);
});

test("agy models: BOM / banner lines skipped, effort variants folded, orchestrator ids kept verbatim", () => {
  const out = "\uFEFFAvailable models:\nclaude-opus-5-6-low\tClaude Opus 5.6 (Low)\r\nclaude-opus-5-6-medium\tClaude Opus 5.6 (Medium)\nclaude-opus-5-6-high\tClaude Opus 5.6 (High)\ngemini-pro-orchestrator\tGemini Pro Orchestrator\nbad id!\tx\n";
  const rows = parseAgyModelsOutput(out);
  assert.deepEqual(rows.map((r) => r.id), ["claude-opus-5-6-low", "claude-opus-5-6-medium", "claude-opus-5-6-high", "gemini-pro-orchestrator"]);
  const folded = foldAgyRows(rows);
  assert.deepEqual(folded.map((m) => [m.id, m.efforts.join(","), m.defaultEffort]), [
    ["claude-opus-5-6", "low,medium,high", "medium"], ["gemini-pro-orchestrator", "", null],
  ]);
});

test("listCliModels('agy'): hidden bounded exec with auto-update disabled; skipped while an update holds agy", async () => {
  const calls = [];
  const execImpl = async (exe, args, opts) => { calls.push({ exe, args, opts }); return { ok: true, stdout: "claude-opus-5-6-medium\tOpus 5.6\n" }; };
  const r = await listCliModels("agy", { exePath: "agy", execImpl, env: { PATH: "x" }, now: () => NOW, timeoutMs: 999_999 });
  assert.equal(r.ok, true); assert.deepEqual(r.rawIds, ["claude-opus-5-6-medium"]); assert.equal(r.checkedAt, NOW);
  assert.deepEqual(calls[0].args, ["models"]);
  assert.equal(calls[0].opts.timeout, AGY_MODELS_TIMEOUT_MS, "caller timeouts are capped");
  assert.equal(calls[0].opts.maxBuffer, AGY_MODELS_MAX_BUFFER);
  assert.equal(calls[0].opts.env.AGY_CLI_DISABLE_AUTO_UPDATE, "true");
  assert.equal(calls[0].opts.shell, undefined);
  const lock = createCliLock();
  const h = lock.tryAcquire("agy", { op: "binary-update" });
  const skipped = await listCliModels("agy", { exePath: "agy", execImpl, cliLock: lock });
  assert.equal(skipped.skipped, true); assert.equal(calls.length, 1, "no exec while agy is being updated");
  h.release();
  assert.equal((await listCliModels("agy", { exePath: "agy", execImpl: async () => ({ ok: false, error: "boom" }) })).ok, false);
});

test("createRefreshCoordinator: covered requests share; a wider one queues exactly one widened follow-up", async () => {
  const runs = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  const c = createRefreshCoordinator(async (scope) => { runs.push(scope); if (runs.length === 1) await gate; return runs.length; });
  const a = c.request({ local: true });
  const b = c.request({ local: true });
  const w1 = c.request({ network: true });
  const w2 = c.request({ manual: true });
  assert.equal(w1, w2, "later wider requests join the single queued follow-up");
  await Promise.resolve();
  release();
  assert.equal(await a, 1); assert.equal(await b, 1);
  assert.equal(await w1, 2);
  assert.deepEqual(runs, [{ manual: false, network: false, local: true }, { manual: true, network: true, local: false }]);
  assert.equal(c.running, null);
});

test("startModelAutoRefresh: unref'd timer, reads toggles each tick, dormant when both off", async () => {
  const reqs = [];
  let toggles = { autoRefreshModels: true, autoReconcileLocal: false };
  const t = startModelAutoRefresh({ request: (s) => { reqs.push(s); }, getToggles: () => toggles, firstDelayMs: 1, intervalMs: 1000 });
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(reqs, [{ network: true, local: false }]);
  t.stop();
  toggles = { autoRefreshModels: false, autoReconcileLocal: false };
  const t2 = startModelAutoRefresh({ request: (s) => { reqs.push(s); }, getToggles: () => toggles, firstDelayMs: 1, intervalMs: 1000 });
  await new Promise((r) => setTimeout(r, 30));
  t2.stop();
  assert.equal(reqs.length, 1, "both toggles off -> no refresh at all");
});

function seatProviders() {
  const out = {};
  for (const [id, cat] of Object.entries(PROVIDER_CATALOG)) out[id] = { id, ...cat, available: !cat.local, ...(cat.local ? { model: "", models: [] } : { binPath: id }) };
  return out;
}
const discoverOf = () => async () => ({ at: NOW, clis: { claude: { version: "2.1.340 (Claude Code)" } }, local: {}, providers: seatProviders() });

test("refreshModels (local reconcile): agy evidence cached, pins never written, Opus 5.6 announced once", async () => {
  const dataDir = tmp("refresh");
  const settings = { modelPins: { claude: "claude-opus-5-5" } };
  const pinsBefore = JSON.stringify(settings.modelPins);
  const listAgyModels = async () => ({ ok: true, checkedAt: NOW, models: foldAgyRows(parseAgyModelsOutput("claude-opus-5-6-medium\tOpus 5.6\n")), rawIds: ["claude-opus-5-6-medium"] });
  const opts = { dataDir, state: { settings }, discover: discoverOf(), beforeProviders: seatProviders(), network: false, listAgyModels, env: { NODE_TEST_CONTEXT: "child" }, now: () => NOW };
  const r = await refreshModels(opts);
  assert.equal(r.ok, true); assert.deepEqual(r.cacheWrite, { ok: true });
  assert.equal(JSON.stringify(settings.modelPins), pinsBefore, "refresh never writes modelPins");
  assert.equal(r.providers.claude.model, "claude-opus-5-5"); assert.equal(r.providers.claude.modelResolution.pinned, true);
  assert.equal(r.providers.claude.modelResolution.upgradeAvailable?.id, "claude-opus-5-6");
  assert.equal(r.providers.gclaude.model, "claude-opus-5-6"); assert.equal(r.providers.gclaude.modelSource, "latest");
  assert.equal(r.sources.agyModels.ok, true);
  const kinds = r.notices.map((n) => `${n.seat}:${n.kind}:${n.model}`);
  assert.ok(kinds.includes("gclaude:ready:claude-opus-5-6"), kinds.join());
  assert.ok(kinds.includes("claude:upgrade:claude-opus-5-6"), kinds.join());
  assert.match(noticeText(r.notices), /New models ready: .*Opus 5\.6/);
  const cache = loadOverlayCache(dataDir);
  assert.ok(cache.agy && cache.agy.rawIds.includes("claude-opus-5-6-medium"));
  assert.doesNotMatch(fs.readFileSync(path.join(dataDir, MODELS_CACHE_FILE), "utf8"), /exePath|[A-Za-z]:\\\\|\/Users\/|\/home\//);
  // second pass: same state -> nothing announced again; a failed agy probe keeps the cached evidence
  const r2 = await refreshModels({ ...opts, listAgyModels: async () => ({ ok: false, error: "timeout", models: [] }) });
  assert.deepEqual(r2.notices, []);
  assert.equal(r2.providers.gclaude.model, "claude-opus-5-6");
  assert.equal(cliVersionsOf({ clis: { claude: { version: "v2.1.340" } } }).claude, "2.1.340");
  assert.equal(announceModels(r2.ledger, r2.providers).notices.length, 0);
});

test("refreshModels: a read-only data folder degrades to a Session only notice (overlay still applies)", async () => {
  const dataDir = tmp("ro");
  fs.mkdirSync(path.join(dataDir, MODELS_CACHE_FILE)); // a directory where the cache file goes -> the write fails
  const r = await refreshModels({ dataDir, state: { settings: {} }, discover: discoverOf(), beforeProviders: seatProviders(), network: false, env: { NODE_TEST_CONTEXT: "child" }, now: () => NOW });
  assert.equal(r.ok, true);
  assert.deepEqual(r.cacheWrite, { ok: false, notice: "Session only" });
});

test("DAT-03: the model catalog cache is disposable (never backed up / restored)", () => {
  assert.equal(MODELS_CATALOG_CACHE_FILE, MODELS_CACHE_FILE);
  assert.ok(BACKUP_DISPOSABLE.includes("models_catalog_cache.json"));
  assert.ok(Object.isFrozen(BACKUP_DISPOSABLE));
});

test("detectInstallChannel: npm shims vs vendor native folders vs unknown", () => {
  assert.equal(detectInstallChannel("C:\\Tools\\npm\\claude.cmd", "claude"), "npm");
  assert.equal(detectInstallChannel("/opt/x/lib/node_modules/@openai/codex/bin/codex", "codex"), "npm");
  assert.equal(detectInstallChannel(["C:", "Users", "demo", "AppData", "Local", "agy", "agy.exe"].join("\\"), "agy"), "native");
  assert.equal(detectInstallChannel("/srv/demo/.local/bin/claude", "claude"), "native");
  assert.equal(detectInstallChannel("claude", "claude"), "unknown");
  assert.equal(detectInstallChannel("/usr/bin/codex", "codex"), "unknown");
  assert.deepEqual({ ...NATIVE_UPDATE_ARGS }, { claude: ["update"], agy: ["update"], codex: ["update"] });
});

test("native CLI update: runs `<exe> update` under the shared lock (no npm, no shell), re-probes, reports honestly", async () => {
  const dataDir = tmp("native");
  const exe = path.resolve("/vendor/AppData/Local/agy/agy.exe");
  let version = "1.0.0";
  const calls = [];
  const execImpl = async (file, args, opts) => {
    calls.push({ file, args: [...args], opts: { ...opts } });
    if (args[0] === "update") { version = "1.1.0"; return { ok: true, stdout: "updated" }; }
    if (args.includes("--version") || args.includes("-v") || args.includes("version")) return { ok: true, stdout: `agy ${version}` };
    return { ok: true, stdout: "Usage: agy [options]\n  --model <m>\n" };
  };
  const lock = createCliLock();
  const updated = [];
  let heldDuring = null;
  const w = createCliWatcher({ dataDir, execImpl, cliLock: lock, resolveExePath: (id) => (id === "agy" ? exe : null), onUpdated: (id, info) => { heldDuring = lock.holder(id)?.op || null; updated.push([id, info.status]); } });
  try {
    await w.probeCli("agy", exe);
    const r = await w.updateCli("agy", { forceManual: true });
    assert.equal(r.method, "native"); assert.equal(r.channel, "native");
    assert.equal(r.status, "updated"); assert.equal(r.ok, true); assert.equal(r.version, "1.1.0");
    const upd = calls.filter((c) => c.args[0] === "update");
    assert.equal(upd.length, 1);
    assert.equal(upd[0].file, exe);
    assert.deepEqual(upd[0].args, ["update"]);
    assert.equal(upd[0].opts.shell, undefined);
    assert.equal(calls.some((c) => c.file === "npm"), false, "a native install is never touched by npm");
    assert.deepEqual(updated, [["agy", "updated"]]);
    assert.equal(heldDuring, "binary-update", "the post-install verification runs inside the lock");
    assert.equal(lock.holder("agy"), null, "released afterwards");
    // nothing changed -> "unchanged", not a fake success
    const r2 = await w.updateCli("agy", { forceManual: true });
    assert.equal(r2.status, "unchanged"); assert.equal(r2.ok, false);
    // held by another mutation -> refused before anything runs
    const n = calls.length;
    const h = lock.tryAcquire("agy", { op: "plugin-install" });
    const busy = await w.updateCli("agy", { forceManual: true });
    assert.equal(busy.ok, false); assert.match(busy.reason, /already running/);
    assert.equal(calls.length, n);
    h.release();
  } finally { w.close?.(); }
});

test("CLI auto-update stays dormant (no exec at all) unless the user opted in", async () => {
  const calls = [];
  const w = createCliWatcher({ dataDir: tmp("dormant"), execImpl: async (...a) => { calls.push(a); return { ok: true, stdout: "" }; } });
  try {
    const r = await w.autoUpdateTick();
    assert.deepEqual(r, { ran: false, updated: [] });
    assert.equal(calls.length, 0);
  } finally { w.close?.(); }
});

// ------------------------------------------------------------------ v2.5.0 Astra sweep regressions (#8 #9 #13 #14 #15 #16 #17 #23)
import { DEFAULT_MODELS_REPO, isFamilyUpgrade, seatModelEvidence, buildOverlay } from "../server/model_updater.mjs";
import { DEFAULT_REPO } from "../server/updater.mjs";
import { resolveNpmCommand } from "../server/cli_watcher.mjs";
import { cliBinaryPath } from "../server/discovery.mjs";

test("#8 the catalog repo defaults to the official DEFAULT_REPO and a failed online refresh is reported, never a silent success", async () => {
  assert.equal(DEFAULT_MODELS_REPO, DEFAULT_REPO);
  const providers = { claude: { ...PROVIDER_CATALOG.claude, id: "claude", available: true } };
  const r = await refreshModels({ dataDir: tmp("honest"), state: { settings: {} }, repo: DEFAULT_MODELS_REPO, env: {}, fetchImpl: async () => { throw new TypeError("fetch failed"); }, discover: () => ({ providers, clis: {} }), beforeProviders: providers });
  assert.equal(r.ok, false);
  assert.match(r.error, /Online model catalog/);
  const local = await refreshModels({ dataDir: tmp("honest-local"), state: { settings: {} }, repo: DEFAULT_MODELS_REPO, env: {}, network: false, fetchImpl: async () => { throw new Error("must not fetch"); }, discover: () => ({ providers, clis: {} }), beforeProviders: providers });
  assert.equal(local.ok, true, "a local-only reconcile never claims an online failure");
});

test("#9 a background (non-manual) pass never contacts BYOK providers and keeps the saved BYOK listing", async () => {
  const providers = { claude: { ...PROVIDER_CATALOG.claude, id: "claude", available: true } };
  const urls = [];
  const fetchImpl = async (u) => { urls.push(String(u)); throw new TypeError("offline"); };
  await refreshModels({ dataDir: tmp("byok"), state: { settings: {} }, keys: { anthropicApiKey: "sk-test" }, repo: DEFAULT_MODELS_REPO, env: {}, byok: false, fetchImpl, discover: () => ({ providers, clis: {} }), beforeProviders: providers });
  assert.equal(urls.some((u) => /anthropic\.com|openai\.com/.test(u)), false, "no authenticated provider request");
  const idx = fs.readFileSync(new URL("../server/index.mjs", import.meta.url), "utf8");
  assert.match(idx, /const byok = network && scope\.manual === true;/);
  assert.match(idx, /codexCachePath: local \? codexModelsCachePath\(\) : null/);
  assert.match(idx, /listAgyModels: local && /);
});

test("#14 agy: only the EXACT final agyModelId(base, effort) counts — a -low-only listing never promotes a -medium dispatch", () => {
  const catalog = { gclaude: [{ id: "claude-opus-5-5", label: "Opus 5.5" }, { id: "claude-opus-5-6", label: "Opus 5.6" }] };
  const lowOnly = { agy: { ok: true, checkedAt: NOW, rawIds: ["claude-opus-5-5-medium", "claude-opus-5-6-low"], models: [{ id: "claude-opus-5-6", efforts: ["low"] }] } };
  const r = resolveSeatModel({ seat: "gclaude", catalog, builtins: { gclaude: "claude-opus-5-5" }, cliEvidence: lowOnly, now: NOW });
  assert.equal(r.id, "claude-opus-5-5", "a -low-only listing never promotes the medium dispatch");
  assert.equal(resolveSeatModel({ seat: "gclaude", catalog, builtins: { gclaude: "claude-opus-5-5" }, cliEvidence: lowOnly, effort: "low", now: NOW }).id, "claude-opus-5-6");
  const withMedium = { agy: { ok: true, checkedAt: NOW, rawIds: ["claude-opus-5-6-medium"], models: [] } };
  assert.equal(resolveSeatModel({ seat: "gclaude", catalog, builtins: { gclaude: "claude-opus-5-5" }, cliEvidence: withMedium, now: NOW }).id, "claude-opus-5-6");
  // a remote designated baseline never bypasses the live `agy models` listing
  const d = resolveSeatModel({ seat: "gclaude", catalog, builtins: { gclaude: "claude-opus-5-5" }, designated: { gclaude: "claude-opus-5-6" }, cliEvidence: lowOnly, now: NOW });
  assert.notEqual(d.id, "claude-opus-5-6");
});

test("#13 pin upgrades use the REAL evidence: gclaude 5.6 rejected while agy lists only 5.5; claude needs the real CLI version", () => {
  const overlay = (rawIds) => buildOverlay({ agy: { checkedAt: Date.now(), models: [{ id: "claude-opus-5-5", label: "Opus 5.5", efforts: ["medium"] }, { id: "claude-opus-5-6", label: "Opus 5.6", efforts: ["medium"] }], rawIds } });
  assert.equal(isFamilyUpgrade(overlay(["claude-opus-5-5-medium"]), "gclaude", "claude-opus-5-5", "claude-opus-5-6"), false);
  assert.equal(isFamilyUpgrade(overlay(["claude-opus-5-5-medium", "claude-opus-5-6-medium"]), "gclaude", "claude-opus-5-5", "claude-opus-5-6"), true);
  assert.equal(isFamilyUpgrade(buildOverlay({}), "claude", "claude-opus-5-5", "claude-opus-5-6", { cliVersions: {} }), false, "unknown claude version: never a fabricated 999.0.0");
  assert.equal(isFamilyUpgrade(buildOverlay({}), "claude", "claude-opus-5-5", "claude-opus-5-6", { cliVersions: { claude: "2.1.340" } }), true);
  const src = fs.readFileSync(new URL("../server/model_updater.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(src, /999\.0\.0/);
  const idx = fs.readFileSync(new URL("../server/index.mjs", import.meta.url), "utf8");
  assert.match(idx, /const d = await getDiscovery\(\);\s*\/\/[^\n]*\n[^\n]*\n\s*const pins = \{ \.\.\.\(store\.state\.settings\.modelPins \|\| \{\}\) \};/, "pins re-read AFTER awaiting discovery");
});

test("#23 per-seat evidence: an unavailable pin is never 'live'", () => {
  const ov = buildOverlay({ agy: { checkedAt: NOW, models: [{ id: "claude-opus-5-5", efforts: ["medium"] }], rawIds: ["claude-opus-5-5-medium"] }, codex: { readAt: NOW, models: [{ id: "gpt-6", label: "GPT-6", efforts: [] }], flagship: "gpt-6" } });
  assert.equal(seatModelEvidence({ seat: "gclaude", model: "claude-opus-5-5", overlay: ov, now: NOW }), "live");
  assert.equal(seatModelEvidence({ seat: "gclaude", model: "claude-opus-5-6", overlay: ov, now: NOW }), "unavailable");
  assert.equal(seatModelEvidence({ seat: "gclaude", model: "claude-opus-5-5", overlay: ov, now: NOW + AGY_EVIDENCE_FRESH_MS + 1 }), "cached");
  assert.equal(seatModelEvidence({ seat: "gclaude", model: "claude-opus-5-5", resolution: { pinUnavailable: true }, overlay: ov, now: NOW }), "unavailable");
  assert.equal(seatModelEvidence({ seat: "codex", model: "gpt-6", overlay: ov, now: NOW }), "live");
  assert.equal(seatModelEvidence({ seat: "claude", model: "claude-opus-5-6", overlay: ov, cliVersions: { claude: "2.0.0" } }), "unavailable");
  assert.equal(seatModelEvidence({ seat: "claude", model: "claude-opus-5-5", overlay: ov, cliVersions: {} }), "catalog");
});

test("#15 updateCli: requires a pre-update version, compares semver, rejects downgrades and failed probes", async () => {
  const exe = path.resolve("/vendor/AppData/Local/agy/agy.exe");
  const mk = (seq, { failProbe = false } = {}) => {
    let i = 0; let version = seq[0];
    const execImpl = async (file, args) => {
      if (args[0] === "update") { version = seq[Math.min(++i, seq.length - 1)]; return { ok: true, stdout: "" }; }
      if (args.includes("--version") || args.includes("-v") || args.includes("version")) return failProbe ? { ok: false, stderr: `error 9.9.9`, stdout: "" } : version ? { ok: true, stdout: `agy ${version}` } : { ok: true, stdout: "" };
      return { ok: true, stdout: "Usage: agy [options]\n  --model <m>\n" };
    };
    return createCliWatcher({ dataDir: tmp("semver"), execImpl, resolveExePath: () => exe });
  };
  const down = mk(["1.10.0", "1.9.0"]);
  const r = await down.updateCli("agy", { forceManual: true });
  assert.equal(r.status, "downgraded"); assert.equal(r.ok, false);
  assert.equal(r.previousVersion, "1.10.0", "pre-update version probed although previousVersion was null");
  const up = mk(["1.9.0", "1.10.0"]);
  const r2 = await up.updateCli("agy", { forceManual: true });
  assert.equal(r2.status, "updated", "semantic, never lexical (1.10.0 > 1.9.0)");
  const bad = mk(["1.0.0"], { failProbe: true });
  const r3 = await bad.updateCli("agy", { forceManual: true });
  assert.equal(r3.ok, false); assert.equal(r3.installExitOk, false); assert.match(r3.reason, /current version could not be read/);
});

test("#16 npm updates run the ABSOLUTE npm.cmd shim on Windows (never a bare `npm`)", () => {
  const dir = "C:\\Program Files\\nodejs";
  const found = resolveNpmCommand({ platform: "win32", env: { PATH: "" }, nodePath: `${dir}\\node.exe`, exists: (p) => p === `${dir}\\npm.cmd` });
  assert.equal(found, `${dir}\\npm.cmd`);
  assert.equal(resolveNpmCommand({ platform: "win32", env: { PATH: "\\\\srv\\share" }, nodePath: "", exists: () => true }), null, "never a UNC share");
  assert.equal(resolveNpmCommand({ platform: "linux", env: { PATH: "/usr/bin" }, nodePath: "/usr/bin/node", exists: (p) => p === "/usr/bin/npm" }), "/usr/bin/npm");
});

test("#17 CLI update discovery looks up Cursor / Grok in extraClis too", () => {
  const d = { clis: { claude: { path: "/bin/claude" } }, extraClis: { cursor: { found: true, path: "/bin/cursor-agent" }, grok: { found: false, path: null } } };
  assert.equal(cliBinaryPath(d, "claude"), "/bin/claude");
  assert.equal(cliBinaryPath(d, "cursor"), "/bin/cursor-agent");
  assert.equal(cliBinaryPath(d, "grok"), null);
  assert.match(fs.readFileSync(new URL("../server/v2_routes.mjs", import.meta.url), "utf8"), /\.cliBinaryPath\(d, id\)/);
});
