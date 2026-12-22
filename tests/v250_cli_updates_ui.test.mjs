// v2.5.0 Wave 3: Settings › CLI & Model Updates (web/cli_updates_panel.js) — installed CLIs with Native / npm channel,
// Update Now, busy / lock badges, per-CLI resolved models with evidence badges, the 1-click Upgrade on pinned seats,
// the 3 independent toggles, Settings registration and the app.js SSE wiring (hot-swap + one deduplicated toast).
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CLI_UPDATE_TOGGLES, channelLabel, toggleValues, seatsByCli, evidenceBadges, cliRowHtml, cliUpdatesHtml, newModelsToast } from "../web/cli_updates_panel.js";
import { SETTINGS_SECTIONS, OPTIONS_TREE, settingsSearchIndex } from "../web/settings_modal.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const NOW = 1_800_000_000_000;
const HOUR = 3600_000;

const status = () => ({
  clis: {
    claude: { label: "Claude CLI", version: "2.3.0", latestVersion: "2.4.0", updateAvailable: true, updatable: true, channel: "native", installed: true, busy: false, lock: null },
    codex: { label: "Codex CLI", version: "0.90.0", latestVersion: "0.90.0", updateAvailable: false, updatable: true, channel: "npm", installed: true, busy: false, lock: null },
    agy: { label: "Antigravity CLI (agy)", version: "1.4.0", updatable: true, channel: "native", installed: true, busy: true, lock: { op: "plugin-mutation", label: "install x" } },
    grok: { label: "Grok CLI", version: null, installed: false },
  },
  models: {
    catalogVersion: "2026.12.20", remote: { fetchedAt: NOW - 2 * HOUR },
    evidence: { agy: { checkedAt: NOW - HOUR, models: 12 }, codex: { checkedAt: NOW - 3 * 24 * HOUR, models: 4 } },
    seats: {
      claude: { cli: "claude", id: "claude-opus-5-6", label: "Opus 5.6", source: "latest", pinned: false, seatLabel: "Claude" },
      fable: { cli: "claude", id: "claude-opus-5-5", label: "Opus 5.5", source: "pin", pinned: true, upgradeAvailable: { id: "claude-opus-5-6", label: "Opus 5.6" }, seatLabel: "Fable" },
      gclaude: { cli: "agy", id: "claude-opus-5-5", label: "Opus 5.5", source: "builtin", pinned: false, seatLabel: "Google Claude" },
      codex: { cli: "codex", id: "gpt-6", label: "GPT-6", source: "pin", pinned: true, seatLabel: "Codex" },
    },
  },
  autoUpdateClis: false, autoReconcileLocal: true, autoRefreshModels: true,
});

describe("CLI & Model Updates rendering", () => {
  test("three independent toggles with the documented defaults (auto-update OFF, reconcile ON, online refresh ON)", () => {
    assert.deepEqual(CLI_UPDATE_TOGGLES.map((t) => [t.key, t.label, t.dflt]), [
      ["autoUpdateClis", "Auto-update CLIs", false], ["autoReconcileLocal", "Auto-reconcile local CLI caches", true], ["autoRefreshModels", "Auto-refresh online model catalog", true],
    ]);
    assert.deepEqual(toggleValues({}), { autoUpdateClis: false, autoReconcileLocal: true, autoRefreshModels: true });
    assert.deepEqual(toggleValues({ autoUpdateClis: true, autoRefreshModels: false }), { autoUpdateClis: true, autoReconcileLocal: true, autoRefreshModels: false });
    const h = cliUpdatesHtml(status(), { now: NOW });
    assert.match(h, /data-cliu-toggle="autoUpdateClis" >/, "auto-update unchecked");
    assert.match(h, /data-cliu-toggle="autoReconcileLocal" checked/);
    assert.match(h, /data-cliu-toggle="autoRefreshModels" checked/);
  });

  test("installed CLIs: Native / npm channel, version, Update Now, busy badge; not-installed listed separately", () => {
    assert.deepEqual(["native", "npm", null].map(channelLabel), ["Native", "npm", "Unknown"]);
    const h = cliUpdatesHtml(status(), { now: NOW });
    assert.match(h, /data-cliu-check/);
    assert.match(h, /Check for Updates/);
    assert.match(h, /data-cliu-cli="claude"[\s\S]*?data-channel="native">Native<[\s\S]*?v2\.3\.0 → v2\.4\.0 available[\s\S]*?class="btn sm primary" data-cliu-update="claude" >Update Now/);
    assert.match(h, /data-cliu-cli="codex"[\s\S]*?data-channel="npm">npm</);
    assert.match(h, /data-cliu-cli="agy"[\s\S]*?data-cliu-busy>Busy · install x<[\s\S]*?data-cliu-update="agy" disabled>Update Now/);
    assert.doesNotMatch(h, /data-cliu-cli="grok"/);
    assert.match(h, /Not installed: Grok/);
    assert.ok(h.indexOf('data-cliu-cli="claude"') < h.indexOf('data-cliu-cli="codex"'));
  });

  test("expandable per-CLI models: resolved model, evidence badges and Upgrade only on a pinned seat with a newer model", () => {
    const st = status();
    const by = seatsByCli(st.models);
    assert.deepEqual(by.claude.map((s) => s.seatId), ["claude", "fable"]);
    assert.deepEqual(by.agy.map((s) => s.seatId), ["gclaude"]);
    assert.deepEqual(evidenceBadges(by.claude[0], st.models, NOW), ["Catalog", "Follow latest"]);
    assert.deepEqual(evidenceBadges(by.claude[1], st.models, NOW), ["Catalog", "Pinned", "Upgrade available"]);
    assert.deepEqual(evidenceBadges(by.agy[0], st.models, NOW), ["Live verified", "Catalog", "Follow latest"]);
    assert.deepEqual(evidenceBadges(by.codex[0], st.models, NOW), ["Stale", "Catalog", "Pinned"]);
    assert.deepEqual(evidenceBadges(by.claude[0], { remote: { fetchedAt: NOW - 3 * 24 * HOUR } }, NOW), ["Cached", "Follow latest"]);
    const row = cliRowHtml("claude", st.clis.claude, by.claude, st.models, { now: NOW });
    assert.match(row, /<details class="cliu-models" data-cliu-models="claude">/);
    assert.match(row, /<b>Opus 5\.6<\/b>/);
    assert.match(row, /data-cliu-upgrade="fable" data-model="claude-opus-5-6">Upgrade to Opus 5\.6</);
    assert.equal((row.match(/data-cliu-upgrade=/g) || []).length, 1, "a Follow-latest seat never shows Upgrade");
    assert.doesNotMatch(cliRowHtml("codex", st.clis.codex, by.codex, st.models, { now: NOW }), /data-cliu-upgrade/, "pinned without a newer model: no Upgrade");
    assert.match(cliRowHtml("agy", st.clis.agy, by.agy, st.models, { now: NOW }), /Opus 5\.5/, "Google Claude stays on Opus 5.5 until agy lists 5.6");
  });

  test("every CLI / model string is escaped", () => {
    const st = status();
    st.clis.claude.version = "<img src=x onerror=1>";
    st.models.seats.claude.label = "<script>x</script>";
    const h = cliUpdatesHtml(st, { now: NOW });
    assert.doesNotMatch(h, /<img|<script/);
  });

  test("the panel posts to the consolidated /api/v2/cli-updates/* routes", () => {
    const src = read("web", "cli_updates_panel.js");
    for (const r of ["/api/v2/cli-updates/status", "/api/v2/cli-updates/refresh", "/api/v2/cli-updates/update-cli", "/api/v2/cli-updates/upgrade-pin", "/api/v2/cli-updates/config"]) assert.ok(src.includes(`"${r}"`), r);
    assert.match(src, /const seat = b\.dataset\.cliuUpgrade; const modelId = b\.dataset\.model;/);
    assert.match(src, /api\("\/api\/v2\/cli-updates\/upgrade-pin", \{ seat, modelId \}\)/);
    assert.match(src, /const want = t\.checked;/);
    assert.match(src, /api\("\/api\/v2\/cli-updates\/config", \{ \[key\]: want \}\)/);
    assert.doesNotMatch(src, /backdrop-filter|will-change|window\.open\(/);
  });
});

describe("Settings registration + app.js wiring", () => {
  test("a searchable CLI & Model Updates section under AI Models & Routing, with quick links from CLI Paths / Models", () => {
    assert.ok(SETTINGS_SECTIONS.some(([id, label]) => id === "cli_updates" && label === "CLI & Model Updates"));
    assert.deepEqual([...SETTINGS_SECTIONS.at(-1)], ["appinfo", "About"], "About stays last");
    const ai = OPTIONS_TREE.find((c) => c.id === "cat_ai");
    const ids = ai.children.map((c) => c.id);
    assert.ok(ids.includes("cli_updates"));
    assert.equal(ids.indexOf("cli_updates"), ids.indexOf("clis") + 1);
    const hit = settingsSearchIndex().find((x) => x.id === "cli_updates");
    assert.equal(hit.sec, "cli_updates");
    for (const k of ["update now", "native", "npm", "opus", "upgrade", "pinned"]) assert.ok(hit.keywords.includes(k), k);
    const sm = read("web", "settings_modal.js");
    assert.match(sm, /\} else if \(section === "cli_updates"\) \{/);
    assert.match(sm, /else renderCliUpdates\(c, \{ api, toast, onPinUpgraded: syncUpgradedPin \}\);/);
    assert.match(sm, /const API_SECTIONS = new Set\(\[[^\]]*"cli_updates"/);
    assert.equal((sm.match(/data-goto-cli-updates>/g) || []).length, 2, "CLI Paths + Models quick links");
  });

  test("app.js hot-swaps pickers on the models SSE, toasts new models ONCE, and offers Retry as a click (never auto)", () => {
    const seen = new Set();
    const notices = [{ seat: "claude", kind: "ready", model: "claude-opus-5-6", label: "Opus 5.6" }, { seat: "fable", kind: "ready", model: "claude-opus-5-6", label: "Opus 5.6" }];
    assert.equal(newModelsToast(notices, seen), "New models ready: Opus 5.6");
    assert.equal(newModelsToast(notices, seen), "", "deduplicated");
    assert.equal(newModelsToast([{ seat: "fable", kind: "upgrade", model: "claude-opus-5-6", label: "Opus 5.6" }], seen), "Opus 5.6 available for pinned seats");
    assert.equal(newModelsToast(null, seen), "");
    const app = read("web", "app.js");
    assert.match(app, /on\("models", \(d\) => \{\s*refreshSoon\(\); providersSoon\(\);/);
    assert.match(app, /const text = POPOUT \? "" : newModelsToast\(d\?\.notices, announcedModelNotices\);/);
    assert.match(app, /const announcedModelNotices = new Set\(\);/);
    assert.match(app, /on\("cli_plugins", /);
    assert.match(app, /m\.role === "system" && m\.meta\?\.unsupportedModel/);
    assert.match(app, /data-retry-unsupported="\$\{mi\}"/);
    assert.match(app, /if \(retryUm\) \{ retryUm\.disabled = true; retryUnsupportedModel\(Number\(retryUm\.dataset\.retryUnsupported\)\); return; \}/);
  });
});

// ------------------------------------------------------------------ v2.5.0 Astra sweep regressions (#12 #20 #23 #28)
import { createCliuSequencer, EVIDENCE_BADGE } from "../web/cli_updates_panel.js";

describe("Astra sweep: honest badges, sequenced requests, pin sync", () => {
  test("#23 per-seat evidence drives the badge: an unavailable pin is never 'Live verified'", () => {
    const st = status();
    assert.deepEqual(EVIDENCE_BADGE, { live: "Live verified", cached: "Cached", catalog: "Catalog", unavailable: "Unavailable" });
    const pin = { cli: "agy", id: "claude-opus-5-6", source: "pin", pinned: true, pinUnavailable: true, evidence: "unavailable" };
    const b = evidenceBadges(pin, st.models, NOW);
    assert.ok(!b.includes("Live verified")); assert.ok(b.includes("Unavailable"));
    // legacy payload without per-seat evidence: a CLI-wide fresh listing still never marks an unavailable pin live
    assert.ok(!evidenceBadges({ ...pin, evidence: undefined }, st.models, NOW).includes("Live verified"));
    assert.equal(evidenceBadges({ cli: "agy", id: "x", evidence: "live" }, st.models, NOW)[0], "Live verified");
    assert.equal(evidenceBadges({ cli: "claude", id: "x", evidence: "cached" }, st.models, NOW)[0], "Cached");
  });

  test("#20 an older status / config reply never applies after a newer one", () => {
    const seq = createCliuSequencer();
    const a = seq.next(); const b = seq.next();
    assert.equal(seq.accept(b), true);
    assert.equal(seq.accept(a), false, "the slower, older reply is dropped");
    assert.equal(seq.latest, b);
    const src = read("web", "cli_updates_panel.js");
    assert.match(src, /if \(!seq\.accept\(n\)\) return; \/\/ an older, slower status reply/);
    assert.match(src, /if \(toggleSeq\[key\] === n && t\.isConnected\) t\.checked = !want;/);
  });

  test("#12 a successful upgrade-pin syncs Settings' draft AND saved baseline (Save never reverts it)", () => {
    const src = read("web", "cli_updates_panel.js");
    assert.match(src, /onPinUpgraded\?\.\(seat, modelId, r\?\.pins \|\| null\)/);
    const sm = read("web", "settings_modal.js");
    assert.match(sm, /function syncUpgradedPin\(seat, modelId\) \{[\s\S]{0,400}draft\.modelPins = \{ \.\.\.\(draft\.modelPins \|\| \{\}\), \[seat\]: modelId \};[\s\S]{0,300}base\.modelPins = \{ \.\.\.\(base\.modelPins \|\| \{\}\), \[seat\]: modelId \};\s*initialDraftJson = JSON\.stringify\(base\);/);
  });

  test("#28 the CLI Paths section stays compact for the Options layout test", () => {
    const sm = read("web", "settings_modal.js");
    assert.match(sm, /section === "clis"[\s\S]{0,1800}cards: \["accounts"\]/);
  });
});
