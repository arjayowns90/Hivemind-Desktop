// v2.0.0 Integration Pass 4B: Options › General › Backup & Sync › v2.0 Tools cards — markup, API wiring,
// empty states, escaping, graceful errors, adblock toggle, settings mount, privacy.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { v2OptionsCardHtml, mountV2OptionsPanel, wireV2OptionsPanel, V2_OPTIONS_ROUTES, AI_HEAD_EVENT, AI_HEAD_MODE_OPTIONS, AI_HEAD_PALETTE_OPTIONS, normalizeAiHeadChoice, aiHeadPresetColors } from "../web/v2_options_panel.js";
import { AI_HEAD_MODES, HEAD_PALETTES } from "../web/honeycomb_head.js";
import { esc } from "../web/api.js";
import { OPTIONS_TREE, SETTINGS_SECTIONS, findOptionsLeaf } from "../web/settings_modal.js";

const read = (...p) => fs.readFileSync(path.join(import.meta.dirname, "..", ...p), "utf8");
const HOSTILE = "<img src=x onerror=alert(1)>";
const SAFE_HOSTILE = esc(HOSTILE);

/** Minimal DOM stand-in: one element per `[data-v2o-*]` / `[data-v2-head-*]` attribute present in the rendered card markup. */
function fakeContainer() {
  const els = new Map();
  const c = {
    els,
    _html: "",
    get innerHTML() { return this._html; },
    set innerHTML(h) {
      this._html = h;
      els.clear();
      for (const m of h.matchAll(/\s(data-v2o-[a-z0-9-]+|data-v2-head-[a-z0-9-]+)(?=[\s>=])/g)) {
        const a = m[1];
        if (els.has(`[${a}]`)) continue;
        els.set(`[${a}]`, { value: "", checked: false, hidden: false, disabled: new RegExp(`${a}[^>]*\\sdisabled`).test(h), innerHTML: "", onclick: null, onchange: null });
      }
    },
    querySelector: (sel) => els.get(sel) || null,
  };
  return c;
}

function fakeApi(responses) {
  const calls = [];
  const fn = async (p, body) => {
    calls.push({ path: p, body: body === undefined ? undefined : JSON.parse(JSON.stringify(body)) });
    const r = responses[p];
    if (r instanceof Error) throw r;
    if (r === undefined) throw new Error(`unexpected route ${p}`);
    return typeof r === "function" ? r(body) : r;
  };
  fn.calls = calls;
  return fn;
}

const EMPTY = {
  [V2_OPTIONS_ROUTES.adblockStatus]: { enabled: false, blockedCount: 0, ruleCount: 0, allowlistCount: 0 },
  [V2_OPTIONS_ROUTES.remoteStatus]: { enabled: false, host: null, port: null, url: null, lanUrls: [], pairedCount: 0, pendingApprovals: 0, activePinExpiresAt: null },
  [V2_OPTIONS_ROUTES.remoteDevices]: { devices: [] },
  [V2_OPTIONS_ROUTES.plugins]: { localOnly: true, plugins: [] },
  [V2_OPTIONS_ROUTES.workflows]: { workflows: [] },
  [V2_OPTIONS_ROUTES.accounts]: { accounts: [] },
  [V2_OPTIONS_ROUTES.cliWatcher]: { autoUpdateEnabled: false, clis: {} },
  [V2_OPTIONS_ROUTES.peers]: { peers: [] },
  [V2_OPTIONS_ROUTES.extraClis]: { clis: [] }, // v2.4 Wave C2: Cursor CLI / Grok Build status (Accounts card)
};
const out = (c, name) => c.els.get(`[data-v2o-${name}-out]`).innerHTML;
const quiet = { toast: () => {}, esc };

describe("v2.0.0 Int 4B v2.0 Tools Options cards", () => {
  test("v2OptionsCardHtml renders all 7 Style 2 cards with plain-English copy and no inline handlers", () => {
    const h = v2OptionsCardHtml();
    for (const title of ["AI Head", "Ad &amp; Tracker Blocker", "Remote Companion", "Local Plugins", "Saved Workflows", "Account Pool &amp; Extra CLIs", "Peer Collaboration"]) {
      assert.ok(h.includes(`<h3>${title}</h3>`), `${title} card present`);
    }
    assert.equal(h.match(/class="set-sec"/g).length, 7);
    assert.equal(h.match(/class="opt-card opt-card-pad"/g).length, 7);
    for (const a of ["data-v2o-adblock-toggle", "data-v2o-adblock-out", "data-v2o-remote-out", "data-v2o-remote-lan", "data-v2o-remote-toggle", "data-v2o-remote-pin", "data-v2o-remote-url-out", "data-v2o-remote-pin-out", "data-v2o-remote-devices-out", "data-v2o-plugins-out", "data-v2o-workflows-refresh", "data-v2o-workflows-out", "data-v2o-accounts-out", "data-v2o-cli-out", "data-v2o-peers-out"]) {
      assert.ok(h.includes(a), `${a} present`);
    }
    // Single-card selection works cleanly
    const headOnly = v2OptionsCardHtml(["ai_head"]);
    assert.equal(headOnly.match(/class="set-sec"/g).length, 1);
    assert.ok(headOnly.includes("<h3>AI Head</h3>") && !headOnly.includes("Ad &amp; Tracker Blocker"));
    assert.ok(!h.includes('href="/api/v2/remote/companion"'), "never links the token-walled local companion route");
    assert.doesNotMatch(h, /<a\b[^>]*\/api\/v2\/remote\/companion/, "no anchor to the companion route");
    assert.doesNotMatch(h, /coming in beta\.2|data-v2-companion-disabled/, "placeholder replaced by real controls");
    assert.match(h, /<label class="bi-chk"><input type="checkbox" data-v2o-remote-lan> Allow Wi-Fi access \(phone on same network\)<\/label>/, "Wi-Fi checkbox unchecked by default");
    assert.match(h, /<button type="button" class="btn-sm" data-v2o-remote-toggle disabled>Start Remote Listener<\/button>/);
    assert.match(h, /<button type="button" class="btn-sm" data-v2o-remote-pin disabled[^>]*>Generate 6-digit PIN<\/button>/);
    assert.match(h, /only this computer can connect/i);
    assert.match(h, /Local pages on this computer are always exempt/i);
    assert.match(h, /Remote access is off by default/i);
    // v2.4 Wave C1: honest copy per docs/V2_REMOTE_SECURITY_SPEC.md (a paired phone CAN approve / deny / stop)
    assert.match(h, /Approve pending bee requests, check live status\/diffs, and stop bees from a paired phone on your LAN/);
    assert.doesNotMatch(h, /requires your approval here/i);
    assert.match(h, /never get access to your saved passwords or raw app data/i);
    assert.match(h, /sign-in tokens are never read or shown here/i);
    assert.match(h, /never your chats, settings, or saved passwords/i);
    assert.doesNotMatch(h, /\son[a-z]+=/i, "no inline handlers (CSP-safe)");
  });

  test("mount loads every endpoint and shows empty states", async () => {
    const c = fakeContainer();
    const api = fakeApi(EMPTY);
    const ctl = mountV2OptionsPanel(c, { api, ...quiet, eventTarget: null });
    await ctl.ready;
    assert.deepEqual(api.calls.map((x) => x.path).sort(), Object.keys(EMPTY).sort(), "the AI head card adds no load request");
    assert.ok(api.calls.every((x) => x.body === undefined), "loads are GETs");
    assert.match(out(c, "adblock"), /Off<\/span> 0 active rules/);
    assert.equal(c.els.get("[data-v2o-adblock-toggle]").disabled, false, "toggle enabled after status loads");
    assert.match(out(c, "remote"), /Off<\/span> 0 paired devices · 0 pending approvals$/);
    assert.equal(out(c, "remote-url"), "", "no companion URL while off");
    assert.equal(out(c, "remote-pin"), "");
    assert.match(out(c, "remote-devices"), /No paired devices\./);
    assert.equal(c.els.get("[data-v2o-remote-toggle]").textContent, "Start Remote Listener");
    assert.equal(c.els.get("[data-v2o-remote-toggle]").disabled, false);
    assert.equal(c.els.get("[data-v2o-remote-pin]").disabled, true, "PIN needs a running listener");
    assert.equal(c.els.get("[data-v2o-remote-lan]").checked, false);
    assert.match(out(c, "plugins"), /No local plugins installed\./);
    assert.match(out(c, "workflows"), /No saved workflows yet\./);
    assert.match(out(c, "accounts"), /No pooled accounts or machines configured\./);
    assert.match(out(c, "cli"), /CLI auto-update <span class="bi-tag muted">Off<\/span>/);
    assert.match(out(c, "peers"), /No peers connected/);
  });

  test("populated lists render metadata only and escape every dynamic string", async () => {
    const c = fakeContainer();
    const api = fakeApi({
      ...EMPTY,
      [V2_OPTIONS_ROUTES.adblockStatus]: { enabled: true, blockedCount: 7, ruleCount: 1234, allowlistCount: 1 },
      [V2_OPTIONS_ROUTES.plugins]: { localOnly: true, plugins: [
        { id: "p1", installDir: "SECRET_INSTALL_DIR", enabled: false, requiresReapproval: true, manifest: { name: HOSTILE, version: "1.0.0", type: "panel", permissions: ["read_project", HOSTILE] } },
        { id: "p2", enabled: true, manifest: { name: "Linter", permissions: [] } },
      ] },
      [V2_OPTIONS_ROUTES.workflows]: { workflows: [{ id: "w1", name: HOSTILE, description: HOSTILE, steps: [{}, {}] }] },
      [V2_OPTIONS_ROUTES.accounts]: { accounts: [{ id: "a1", provider: "claude", label: HOSTILE, configDir: "SECRET_CONFIG_DIR", active: true }] },
      [V2_OPTIONS_ROUTES.cliWatcher]: { autoUpdateEnabled: false, clis: { codex: { label: HOSTILE, version: "1.0.0", latestVersion: "1.1.0", updateAvailable: true, pinnedVersion: null } } },
      [V2_OPTIONS_ROUTES.peers]: { peers: [{ peerId: "x", peerLabel: HOSTILE, projectId: HOSTILE, tokenHash: "SECRET_TOKEN_HASH", revoked: false }] },
    });
    const ctl = mountV2OptionsPanel(c, { api, ...quiet });
    await ctl.ready;
    assert.match(out(c, "adblock"), /On<\/span> 1234 active rules · 7 blocked · 1 allowed site$/);
    assert.equal(c.els.get("[data-v2o-adblock-toggle]").checked, true);
    const all = ["adblock", "remote", "plugins", "workflows", "accounts", "cli", "peers"].map((n) => out(c, n)).join("\n");
    assert.ok(!all.includes(HOSTILE), "raw hostile markup never rendered");
    assert.ok(out(c, "plugins").includes(SAFE_HOSTILE) && out(c, "workflows").includes(SAFE_HOSTILE) && out(c, "accounts").includes(SAFE_HOSTILE) && out(c, "cli").includes(SAFE_HOSTILE) && out(c, "peers").includes(SAFE_HOSTILE));
    for (const secret of ["SECRET_INSTALL_DIR", "SECRET_CONFIG_DIR", "SECRET_TOKEN_HASH"]) assert.ok(!all.includes(secret), `${secret} never rendered`);
    assert.match(out(c, "plugins"), /needs approval/);
    assert.match(out(c, "plugins"), /data-v2o-plugin-approve="0"/);
    assert.match(out(c, "plugins"), /data-v2o-plugin-disable="1"/);
    assert.match(out(c, "workflows"), /2 steps/);
    assert.match(out(c, "accounts"), /active/);
    assert.match(out(c, "cli"), /update 1\.1\.0 available/);
  });

  test("a rejected endpoint degrades only its own card", async () => {
    const c = fakeContainer();
    const api = fakeApi({ ...EMPTY, [V2_OPTIONS_ROUTES.plugins]: new Error(HOSTILE), [V2_OPTIONS_ROUTES.peers]: new Error("HTTP 500") });
    await mountV2OptionsPanel(c, { api, ...quiet }).ready;
    assert.match(out(c, "plugins"), /Could not load plugins: /);
    assert.ok(out(c, "plugins").includes(SAFE_HOSTILE) && !out(c, "plugins").includes(HOSTILE), "error text escaped");
    assert.match(out(c, "peers"), /Could not load peers: HTTP 500/);
    assert.match(out(c, "workflows"), /No saved workflows yet\./, "other cards still render");
    assert.match(out(c, "adblock"), /active rules/);
  });

  test("adblock toggle POSTs { enabled } and reverts on failure", async () => {
    const c = fakeContainer();
    let fail = false;
    const api = fakeApi({ ...EMPTY, [V2_OPTIONS_ROUTES.adblockToggle]: (b) => { if (fail) throw new Error("nope"); return { enabled: b.enabled, blockedCount: 0, ruleCount: 50, allowlistCount: 0 }; } });
    const toasts = [];
    await mountV2OptionsPanel(c, { api, toast: (t, o) => toasts.push([t, o]), esc }).ready;
    const tg = c.els.get("[data-v2o-adblock-toggle]");
    tg.checked = true;
    await tg.onchange();
    assert.deepEqual(api.calls.at(-1), { path: "/api/v2/adblock/toggle", body: { enabled: true } });
    assert.match(out(c, "adblock"), /On<\/span> 50 active rules/);
    fail = true;
    tg.checked = false;
    await tg.onchange();
    assert.equal(tg.checked, true, "reverted after failure");
    assert.ok(toasts.some(([, o]) => o?.error));
  });

  test("plugin Approve/Disable buttons call the scoped routes and Refresh reloads workflows", async () => {
    const c = fakeContainer();
    const api = fakeApi({
      ...EMPTY,
      [V2_OPTIONS_ROUTES.plugins]: { plugins: [{ id: "a b", enabled: false, manifest: { name: "A", permissions: ["read_project"] } }, { id: "p2", enabled: true, manifest: { name: "B" } }] },
      "/api/v2/plugins/a%20b/approve": { plugin: {} },
      "/api/v2/plugins/p2/disable": { plugin: {} },
    });
    await mountV2OptionsPanel(c, { api, ...quiet }).ready;
    const host = c.els.get("[data-v2o-plugins-out]");
    const btn = (attr, idx) => ({ target: { closest: (s) => (s === `[${attr}]` ? { getAttribute: () => String(idx) } : null) } });
    await host.onclick(btn("data-v2o-plugin-approve", 0));
    assert.ok(api.calls.some((x) => x.path === "/api/v2/plugins/a%20b/approve" && JSON.stringify(x.body) === JSON.stringify({ approvedPermissions: ["read_project"] })));
    await host.onclick(btn("data-v2o-plugin-disable", 1));
    assert.ok(api.calls.some((x) => x.path === "/api/v2/plugins/p2/disable"));
    const before = api.calls.filter((x) => x.path === V2_OPTIONS_ROUTES.workflows).length;
    await c.els.get("[data-v2o-workflows-refresh]").onclick();
    assert.equal(api.calls.filter((x) => x.path === V2_OPTIONS_ROUTES.workflows).length, before + 1);
    assert.equal(wireV2OptionsPanel(null), null);
    assert.equal(mountV2OptionsPanel(null), null);
  });

  test("v2.1.0 settings_modal mounts each of the 7 cards cleanly in its proper Options category (never dumped into Backup & Sync)", () => {
    const sm = read("web", "settings_modal.js");
    assert.match(sm, /import \{ mountV2OptionsPanel \} from "\.\/v2_options_panel\.js";/);
    // Each card lives in its proper category:
    assert.deepEqual(findOptionsLeaf("ai_head").path.map((x) => x.label), ["Appearance"]);
    assert.deepEqual(findOptionsLeaf("browser_import").path.map((x) => x.label), ["General"]);
    assert.deepEqual(findOptionsLeaf("backup_sync").path.map((x) => x.label), ["General"]);
    assert.deepEqual(findOptionsLeaf("remote_companion").path.map((x) => x.label), ["General"]);
    assert.deepEqual(findOptionsLeaf("clis").path.map((x) => x.label), ["AI Models & Routing"]);
    assert.deepEqual(findOptionsLeaf("workflows").path.map((x) => x.label), ["AI Models & Routing"]);
    assert.deepEqual(findOptionsLeaf("extensions").path.map((x) => x.label), ["AI Models & Routing"]);
    // Backup & Sync ONLY mounts peers (not ai_head, adblock, remote, plugins, workflows, or accounts)
    assert.match(sm, /section === "backup_sync"[\s\S]{0,400}cards: \["peers"\]/);
    assert.match(sm, /section === "ai_head"[\s\S]{0,400}cards: \["ai_head"\]/);
    assert.match(sm, /section === "browser_import"[\s\S]{0,400}cards: \["adblock"\]/);
    assert.match(sm, /section === "remote_companion"[\s\S]{0,400}cards: \["remote"\]/);
    assert.match(sm, /section === "workflows"[\s\S]{0,400}cards: \["workflows"\]/);
    assert.match(sm, /section === "extensions"[\s\S]{0,600}cards: \["plugins"\]/);
    assert.match(sm, /section === "clis"[\s\S]{0,1800}cards: \["accounts"\]/);
    assert.ok(!SETTINGS_SECTIONS.some(([id]) => /v2/i.test(id)), "no v2-named junk section");
    assert.match(findOptionsLeaf("browser_import").leaf.keywords, /adblock/);
    assert.doesNotMatch(findOptionsLeaf("backup_sync").leaf.keywords, /3d head|adblock|remote companion/);
    assert.ok(OPTIONS_TREE.length > 0);
  });

  test("privacy & GPU hygiene scan of the panel source", () => {
    const src = read("web", "v2_options_panel.js");
    assert.doesNotMatch(src, /localStorage|sessionStorage/);
    assert.doesNotMatch(src, /console\.(log|info|debug|warn|error)/);
    assert.doesNotMatch(src, /backdrop-filter|will-change|transition:\s*all|overflow-x:\s*(auto|scroll)/i);
    assert.doesNotMatch(src, /\son[a-z]+="/i, "no inline on*= handlers");
    assert.doesNotMatch(src, /[A-Za-z]:\\\\|\/Users\/|\/home\//, "no local paths or drive letters");
    assert.doesNotMatch(src, /\bconfigDir\b|\btokenHash\b|\binstallDir\b|\bpeerToken\b/, "never touches secret-bearing fields");
  });
});

const HEAD_DEFAULTS = Object.freeze({ aiHeadMode: "off", aiHeadPalette: "obsidianGold", aiHeadMaterial: "brushedMetal", aiHeadPrimaryColor: "", aiHeadSecondaryColor: "", aiHeadDotColor: "", aiHeadGlowColor: "", aiHeadGlowIntensity: 80, aiHeadBreathingWave: true });
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("v2.0.0 Phase 5B Interactive 3D AI Head card", () => {
  test("AI Head card uses Style 2, plain-English labels, dynamic row wrappers, and all mode/preset/material options", () => {
    const h = v2OptionsCardHtml(["ai_head"]);
    assert.ok(h.includes("<h3>AI Head</h3>"));
    for (const a of ["data-v2o-aihead-mode", "data-v2o-aihead-palette", "data-v2-head-material", "data-v2o-aihead-out", "data-v2-head-on-row", "data-v2-head-3d-row", "data-v2-head-colors-row", "data-v2-head-motion-row"]) assert.ok(h.includes(a), a);
    for (const [v, label] of [["brushedMetal", "Brushed Metal"], ["glossy", "Glossy"], ["matte", "Matte"], ["frostedGlass", "Frosted Glass (Diffused)"], ["clearGlass", "Clear Glass"]]) assert.ok(h.includes(`<option value="${v}">${label}</option>`), label);
    for (const [v, label] of [["off", "Off"], ["2d", "Lightweight 2D (3D-rendered)"], ["3d", "Full 3D"]]) assert.ok(h.includes(`<option value="${v}">${label}</option>`), label);
    const presets = [["obsidianGold", "Amber Gold"], ["electricCyan", "Electric Cyan"], ["queenRuby", "Queen Ruby"], ["emeraldPulse", "Emerald Pulse"], ["warmGold", "Warm Gold"], ["frostWhite", "Frost White"], ["modelSync", "Model Sync"], ["custom", "Custom"]];
    for (const [v, label] of presets) assert.ok(h.includes(`<option value="${v}">${label}</option>`), label);
    assert.deepEqual(AI_HEAD_PALETTE_OPTIONS.map(([v, l]) => [v, l]), presets, "preset order");
    assert.match(h, /<input type="color" data-v2-head-primary /); assert.match(h, /<input type="color" data-v2-head-secondary /);
    assert.match(h, /<input type="color" data-v2-head-dot /); assert.match(h, /<input type="color" data-v2-head-glow /);
    assert.match(h, /<input type="range" min="0" max="100" step="1" data-v2-head-glow-amt /);
    assert.match(h, /<input type="checkbox" data-v2-head-wave checked> Breathing wave animation/);
    assert.match(h, /Solid 3D honeycomb head behind your chat/);
    assert.doesNotMatch(h, /Cantitruncated|WebGL2|cursor/i, "no jargon or removed cursor claims");
    assert.deepEqual(AI_HEAD_MODE_OPTIONS.map(([v]) => v), [...AI_HEAD_MODES]);
    assert.deepEqual(AI_HEAD_PALETTE_OPTIONS.map(([v]) => v).sort(), [...Object.keys(HEAD_PALETTES), "custom"].sort());
  });

  test("normalizeAiHeadChoice whitelists values", () => {
    assert.deepEqual(normalizeAiHeadChoice(null), { ...HEAD_DEFAULTS });
    assert.deepEqual(normalizeAiHeadChoice({ aiHeadMode: "3d", aiHeadPalette: "warmGold", aiHeadMaterial: "clearGlass", extra: 1 }), { ...HEAD_DEFAULTS, aiHeadMode: "3d", aiHeadPalette: "warmGold", aiHeadMaterial: "clearGlass" });
    assert.deepEqual(normalizeAiHeadChoice({ aiHeadMode: "<x>", aiHeadPalette: "neon", aiHeadMaterial: "invalid" }), { ...HEAD_DEFAULTS });
    assert.deepEqual(
      normalizeAiHeadChoice({ aiHeadPalette: "custom", aiHeadDotColor: "#ABCDEF", aiHeadGlowColor: "red", aiHeadGlowIntensity: 400, aiHeadBreathingWave: false }),
      { ...HEAD_DEFAULTS, aiHeadPalette: "custom", aiHeadDotColor: "#abcdef", aiHeadGlowColor: "", aiHeadGlowIntensity: 100, aiHeadBreathingWave: false },
    );
    assert.equal(normalizeAiHeadChoice({ aiHeadGlowIntensity: -3 }).aiHeadGlowIntensity, 0);
    assert.equal(normalizeAiHeadChoice({ aiHeadGlowIntensity: "junk" }).aiHeadGlowIntensity, 80);
    assert.equal(normalizeAiHeadChoice({ aiHeadBreathingWave: "no" }).aiHeadBreathingWave, true);
  });

  test("selects show live values; a change POSTs /api/settings, fires the callback + window event instantly", async () => {
    const c = fakeContainer();
    const events = [];
    const target = { hmdAiHeadSettings: { aiHeadMode: "2d", aiHeadPalette: "frostWhite", aiHeadGlowIntensity: 80, aiHeadBreathingWave: true }, dispatchEvent: (e) => { events.push(e); return true; } };
    const changes = [];
    const api = fakeApi({ ...EMPTY, [V2_OPTIONS_ROUTES.settings]: (b) => ({ theme: "x", ...b }) });
    const ctl = mountV2OptionsPanel(c, { api, ...quiet, eventTarget: target, onAiHeadChange: (v) => changes.push(v) });
    await ctl.ready;
    const mode = c.els.get("[data-v2o-aihead-mode]"); const pal = c.els.get("[data-v2o-aihead-palette]");
    assert.equal(mode.value, "2d"); assert.equal(pal.value, "frostWhite"); assert.equal(pal.disabled, false);
    mode.value = "3d"; mode.onchange();
    await new Promise((r) => setTimeout(r, 0));
    const saves = api.calls.filter((x) => x.path === "/api/settings");
    assert.deepEqual(saves.map((x) => x.body), [{ ...HEAD_DEFAULTS, aiHeadMode: "3d", aiHeadPalette: "frostWhite" }]);
    assert.deepEqual(changes, [{ ...HEAD_DEFAULTS, aiHeadMode: "3d", aiHeadPalette: "frostWhite" }]);
    assert.equal(events.length, 1);
    assert.equal(events[0].type, AI_HEAD_EVENT);
    assert.equal(AI_HEAD_EVENT, "hmd-ai-head-change");
    assert.deepEqual(events[0].detail, { ...HEAD_DEFAULTS, aiHeadMode: "3d", aiHeadPalette: "frostWhite" });
    pal.value = "modelSync"; pal.onchange();
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(ctl.aiHead(), { ...HEAD_DEFAULTS, aiHeadMode: "3d", aiHeadPalette: "modelSync" });
    mode.value = "off"; mode.onchange();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(pal.disabled, true, "palette greyed out while off");
    for (const a of ["primary", "secondary", "dot", "glow", "glow-amt", "wave"]) assert.equal(c.els.get(`[data-v2-head-${a}]`).disabled, true, `${a} greyed out while off`);
    assert.equal(events.length, 3);
  });

  test("a failed save reverts the selects, shows an escaped error and fires nothing", async () => {
    const c = fakeContainer();
    const toasts = []; const events = []; const changes = [];
    const api = fakeApi({ ...EMPTY, [V2_OPTIONS_ROUTES.settings]: new Error(HOSTILE) });
    const ctl = mountV2OptionsPanel(c, { api, esc, toast: (...a) => toasts.push(a), aiHead: () => ({ aiHeadMode: "off", aiHeadPalette: "obsidianGold" }), eventTarget: { dispatchEvent: (e) => events.push(e) }, onAiHeadChange: (v) => changes.push(v) });
    await ctl.ready;
    const mode = c.els.get("[data-v2o-aihead-mode]");
    assert.equal(mode.value, "off");
    mode.value = "3d"; mode.onchange();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(mode.value, "off", "reverted");
    assert.ok(out(c, "aihead").includes(SAFE_HOSTILE));
    assert.ok(!out(c, "aihead").includes(HOSTILE));
    assert.ok(toasts.some(([t, o]) => o?.error && /AI head not saved/.test(t)));
    assert.deepEqual(events, []); assert.deepEqual(changes, []);
  });

  test("Phase 5C: preset change resets the pickers, a picker tweak switches to Custom, glow + wave save instantly", async () => {
    const c = fakeContainer();
    const events = [];
    const target = { hmdAiHeadSettings: { aiHeadMode: "3d", aiHeadPalette: "obsidianGold" }, dispatchEvent: (e) => { events.push(e); return true; } };
    const api = fakeApi({ ...EMPTY, [V2_OPTIONS_ROUTES.settings]: (b) => ({ theme: "x", ...b }) });
    const ctl = mountV2OptionsPanel(c, { api, ...quiet, eventTarget: target });
    await ctl.ready;
    const el = (a) => c.els.get(`[data-v2-head-${a}]`);
    const pal = c.els.get("[data-v2o-aihead-palette]");
    assert.equal(el("primary").value, "#26252c", "Amber Gold big shape colour shown");
    assert.equal(el("secondary").value, "#3b3532", "Amber Gold medium shape colour shown");
    assert.equal(el("dot").value, "#ffb82e", "Amber Gold dot colour shown");
    assert.equal(el("glow").value, "#ff8f1a", "Amber Gold glow colour shown");
    assert.equal(el("glow-amt").value, "80"); assert.equal(el("wave").checked, true);
    assert.equal(el("primary").disabled, false); assert.equal(el("dot").disabled, false);
    // preset -> pickers follow the preset; "" is stored so the preset colours stay authoritative
    pal.value = "queenRuby"; pal.onchange(); await tick();
    assert.equal(el("primary").value, "#26242a"); assert.equal(el("secondary").value, "#3c2b32");
    assert.equal(el("dot").value, "#ff2957"); assert.equal(el("glow").value, "#f21438");
    assert.deepEqual(aiHeadPresetColors("queenRuby"), { primary: "#26242a", secondary: "#3c2b32", dot: "#ff2957", glow: "#f21438" });
    assert.deepEqual(ctl.aiHead(), { ...HEAD_DEFAULTS, aiHeadMode: "3d", aiHeadPalette: "queenRuby" });
    // tweak a colour -> Custom with all four current colours
    el("primary").value = "#113355"; el("primary").onchange(); await tick();
    el("glow").value = "#00FF88"; el("glow").onchange(); await tick();
    assert.equal(pal.value, "custom");
    assert.deepEqual(ctl.aiHead(), { ...HEAD_DEFAULTS, aiHeadMode: "3d", aiHeadPalette: "custom", aiHeadPrimaryColor: "#113355", aiHeadSecondaryColor: "#3c2b32", aiHeadDotColor: "#ff2957", aiHeadGlowColor: "#00ff88" });
    // intensity + breathing wave keep the custom colours
    el("glow-amt").value = "35"; el("glow-amt").onchange(); await tick();
    el("wave").checked = false; el("wave").onchange(); await tick();
    const last = { ...HEAD_DEFAULTS, aiHeadMode: "3d", aiHeadPalette: "custom", aiHeadPrimaryColor: "#113355", aiHeadSecondaryColor: "#3c2b32", aiHeadDotColor: "#ff2957", aiHeadGlowColor: "#00ff88", aiHeadGlowIntensity: 35, aiHeadBreathingWave: false };
    assert.deepEqual(ctl.aiHead(), last);
    const saves = api.calls.filter((x) => x.path === "/api/settings");
    assert.equal(saves.length, 5, "every change saves immediately");
    assert.deepEqual(saves.at(-1).body, last);
    assert.equal(events.length, 5); assert.deepEqual(events.at(-1).detail, last);
    // back to a preset clears all four overrides
    pal.value = "emeraldPulse"; pal.onchange(); await tick();
    assert.equal(el("primary").value, "#24292b"); assert.equal(el("secondary").value, "#2d3d37");
    assert.equal(el("dot").value, "#1ff585"); assert.equal(el("glow").value, "#0acc5c");
    assert.deepEqual(ctl.aiHead(), { ...last, aiHeadPalette: "emeraldPulse", aiHeadPrimaryColor: "", aiHeadSecondaryColor: "", aiHeadDotColor: "", aiHeadGlowColor: "" });
    // out-of-range slider values are clamped before saving
    el("glow-amt").value = "250"; el("glow-amt").onchange(); await tick();
    assert.equal(api.calls.filter((x) => x.path === "/api/settings").at(-1).body.aiHeadGlowIntensity, 100);
  });

  test("Options search finds AI Head directly under Appearance (not Backup & Sync) and hides unused rows per mode", async () => {
    const found = findOptionsLeaf("ai_head");
    assert.deepEqual(found.path.map((x) => x.label), ["Appearance"]);
    assert.match(found.leaf.keywords, /ai head 3d 2d honeycomb/);
    // Dynamic visibility: Off hides preset/material/colors/motion; 2D hides 3D-only material/shape colors; 3D shows all
    const c = fakeContainer();
    const api = fakeApi({ ...EMPTY, [V2_OPTIONS_ROUTES.settings]: (b) => ({ ...b }) });
    const ctl = mountV2OptionsPanel(c, { api, ...quiet, cards: ["ai_head"], aiHead: { ...HEAD_DEFAULTS, aiHeadMode: "off" } });
    await ctl.ready;
    assert.equal(c.els.get("[data-v2-head-on-row]").hidden, true);
    assert.equal(c.els.get("[data-v2-head-3d-row]").hidden, true);
    assert.equal(c.els.get("[data-v2-head-colors-row]").hidden, true);
    assert.equal(c.els.get("[data-v2-head-motion-row]").hidden, true);
    const mode = c.els.get("[data-v2o-aihead-mode]");
    mode.value = "2d"; mode.onchange(); await tick();
    assert.equal(c.els.get("[data-v2-head-on-row]").hidden, false);
    assert.equal(c.els.get("[data-v2-head-motion-row]").hidden, false);
    assert.equal(c.els.get("[data-v2-head-3d-row]").hidden, true, "3D-only shape material hidden in 2D");
    assert.equal(c.els.get("[data-v2-head-colors-row]").hidden, true, "3D-only shape color pickers hidden in 2D");
    mode.value = "3d"; mode.onchange(); await tick();
    assert.equal(c.els.get("[data-v2-head-3d-row]").hidden, false);
    assert.equal(c.els.get("[data-v2-head-colors-row]").hidden, false);
  });
});

describe("v2.0.0 Beta.2-1 Remote Companion controls", () => {
  function remoteFixture({ hostile = false } = {}) {
    let running = false;
    let lan = false;
    let pinExp = null;
    let devices = [
      { id: "dev-1", label: hostile ? HOSTILE : "Phone", createdAt: 1_700_000_000_000, permissions: ["read", "approve"], revoked: false, token: "SECRET_TOKEN_VALUE", tokenHash: "SECRET_TOKEN_HASH" },
      { id: "dev-2", label: "Old tablet", createdAt: 1_700_000_000_000, permissions: ["read"], revoked: true },
    ];
    const url = hostile ? `javascript:alert(1)//` : "http://127.0.0.1:47001/";
    const status = () => ({
      enabled: running, host: running ? (lan ? "0.0.0.0" : "127.0.0.1") : null, port: running ? 47001 : null, lan,
      url: running ? url : null, lanUrls: running && lan ? ["http://192.168.1.20:47001/", hostile ? `http://x"><img src=x onerror=alert(1)>/` : "http://10.0.0.5:47001/"] : [],
      pairedCount: devices.filter((d) => !d.revoked).length, pendingApprovals: 2, activePinExpiresAt: pinExp,
    });
    const api = fakeApi({
      ...EMPTY,
      [V2_OPTIONS_ROUTES.remoteStatus]: () => status(),
      [V2_OPTIONS_ROUTES.remoteDevices]: () => ({ devices }),
      [V2_OPTIONS_ROUTES.remoteStart]: (b) => { running = true; lan = b?.lan === true; return { ok: true, ...status() }; },
      [V2_OPTIONS_ROUTES.remoteStop]: () => { running = false; pinExp = null; return { ok: true, ...status() }; },
      [V2_OPTIONS_ROUTES.remotePin]: () => { if (!running) throw new Error("start the remote listener first"); pinExp = Date.now() + 300_000; return { ok: true, pin: "042137", expiresAt: pinExp }; },
      [V2_OPTIONS_ROUTES.remoteRevoke]: (b) => { devices = devices.map((d) => (d.id === b.deviceId ? { ...d, revoked: true } : d)); return { ok: true }; },
    });
    return { api, burnPin: () => { pinExp = null; } };
  }

  test("Start (loopback) -> URL + PIN -> Stop clears the PIN; LAN checkbox sends { lan: true }", async () => {
    const c = fakeContainer();
    const { api } = remoteFixture();
    const toasts = [];
    const ctl = mountV2OptionsPanel(c, { api, toast: (t, o) => toasts.push([t, o]), esc });
    await ctl.ready;
    const toggle = c.els.get("[data-v2o-remote-toggle]");
    const pinBtn = c.els.get("[data-v2o-remote-pin]");
    const lanChk = c.els.get("[data-v2o-remote-lan]");

    await toggle.onclick();
    assert.deepEqual(api.calls.find((x) => x.path === V2_OPTIONS_ROUTES.remoteStart).body, { lan: false }, "loopback unless LAN is ticked");
    assert.equal(toggle.textContent, "Stop Remote Listener");
    assert.equal(pinBtn.disabled, false);
    assert.equal(lanChk.disabled, true, "bind mode is fixed while running");
    assert.match(out(c, "remote"), /On<\/span> Listening on http:\/\/127\.0\.0\.1:47001\/ · 1 paired device · 2 pending approvals/);
    assert.equal(out(c, "remote-url"), 'Open the companion: <a href="http://127.0.0.1:47001/" target="_blank" rel="noopener noreferrer">http://127.0.0.1:47001/</a>');
    assert.doesNotMatch(out(c, "remote-url"), /\/api\//, "links the companion port, never /api/v2/remote/companion");

    await pinBtn.onclick();
    assert.match(out(c, "remote-pin"), /^<div class="bi-summary" role="status">Pairing PIN <strong>042137<\/strong> · expires [^<]+ · works once<\/div>$/);
    assert.match(out(c, "remote"), /pairing PIN active until/);
    assert.equal(ctl.remote().pin.pin, "042137");

    await toggle.onclick();
    assert.ok(api.calls.some((x) => x.path === V2_OPTIONS_ROUTES.remoteStop));
    assert.equal(out(c, "remote-pin"), "", "PIN cleared when stopped");
    assert.equal(out(c, "remote-url"), "");
    assert.equal(toggle.textContent, "Start Remote Listener");
    assert.equal(pinBtn.disabled, true);
    assert.equal(lanChk.disabled, false);

    lanChk.checked = true;
    await toggle.onclick();
    assert.deepEqual(api.calls.filter((x) => x.path === V2_OPTIONS_ROUTES.remoteStart).at(-1).body, { lan: true });
    assert.match(out(c, "remote-url"), /http:\/\/192\.168\.1\.20:47001\//);
    assert.match(out(c, "remote-url"), /http:\/\/10\.0\.0\.5:47001\//);
    assert.ok(toasts.some(([t]) => t === "Remote listener started"));
  });

  test("a used / expired PIN disappears on the next refresh", async () => {
    const c = fakeContainer();
    const { api, burnPin } = remoteFixture();
    const ctl = mountV2OptionsPanel(c, { api, ...quiet });
    await ctl.ready;
    await c.els.get("[data-v2o-remote-toggle]").onclick();
    await c.els.get("[data-v2o-remote-pin]").onclick();
    assert.match(out(c, "remote-pin"), /042137/);
    burnPin();
    await ctl.refresh();
    assert.equal(out(c, "remote-pin"), "");
  });

  test("Revoke posts { deviceId } and revoked devices lose the button; failures toast", async () => {
    const c = fakeContainer();
    const { api } = remoteFixture();
    const toasts = [];
    await mountV2OptionsPanel(c, { api, toast: (t, o) => toasts.push([t, o]), esc }).ready;
    const devOut = () => out(c, "remote-devices");
    assert.match(devOut(), /data-v2o-remote-revoke="0">Revoke<\/button>/);
    assert.doesNotMatch(devOut(), /data-v2o-remote-revoke="1"/, "already revoked device has no Revoke button");
    assert.match(devOut(), /revoked<\/span>/);
    const host = c.els.get("[data-v2o-remote-devices-out]");
    const click = (idx) => ({ target: { closest: (sel) => (sel === "[data-v2o-remote-revoke]" ? { getAttribute: () => String(idx) } : null) } });
    await host.onclick(click(0));
    assert.deepEqual(api.calls.find((x) => x.path === V2_OPTIONS_ROUTES.remoteRevoke).body, { deviceId: "dev-1" });
    assert.doesNotMatch(devOut(), /data-v2o-remote-revoke="0"/);
    assert.match(out(c, "remote"), /0 paired devices/);
    const before = api.calls.length;
    await host.onclick(click(1));
    await host.onclick({ target: { closest: () => null } });
    assert.equal(api.calls.length, before, "no call for a revoked device or a stray click");

    // Generate PIN failure (listener off) toasts an error instead of rendering a PIN.
    await c.els.get("[data-v2o-remote-pin]").onclick();
    assert.equal(out(c, "remote-pin"), "");
    assert.ok(toasts.some(([t, o]) => o?.error && /Could not generate a PIN/.test(t)));
  });

  test("XSS + secret redaction: hostile labels / URLs are escaped or dropped, credentials never rendered", async () => {
    const c = fakeContainer();
    const { api } = remoteFixture({ hostile: true });
    const ctl = mountV2OptionsPanel(c, { api, ...quiet });
    await ctl.ready;
    c.els.get("[data-v2o-remote-lan]").checked = true;
    await c.els.get("[data-v2o-remote-toggle]").onclick();
    await c.els.get("[data-v2o-remote-pin]").onclick();
    const all = ["remote", "remote-url", "remote-pin", "remote-devices"].map((n) => out(c, n)).join("\n");
    assert.ok(!all.includes(HOSTILE), "raw hostile label never rendered");
    assert.ok(out(c, "remote-devices").includes(SAFE_HOSTILE), "label escaped");
    assert.doesNotMatch(all, /javascript:/i, "non-http companion URL dropped");
    assert.doesNotMatch(all, /<img/i);
    assert.match(out(c, "remote-url"), /^Open the companion: <a href="http:\/\/192\.168\.1\.20:47001\/"[^>]*>http:\/\/192\.168\.1\.20:47001\/<\/a>$/, "only the well-formed LAN URL is linked");
    for (const secret of ["SECRET_TOKEN_VALUE", "SECRET_TOKEN_HASH"]) assert.ok(!all.includes(secret), `${secret} never rendered`);
    assert.doesNotMatch(JSON.stringify(ctl.remote()), /SECRET_TOKEN/, "credential fields are not even kept in panel memory");
  });
});
