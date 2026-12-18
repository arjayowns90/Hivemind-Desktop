// v2.0.0 Integration Pass 4B: Options › General › Backup & Sync › v2.0 Tools cards — markup, API wiring,
// empty states, escaping, graceful errors, adblock toggle, settings mount, privacy.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { v2OptionsCardHtml, mountV2OptionsPanel, wireV2OptionsPanel, V2_OPTIONS_ROUTES } from "../web/v2_options_panel.js";
import { esc } from "../web/api.js";
import { OPTIONS_TREE, SETTINGS_SECTIONS, findOptionsLeaf } from "../web/settings_modal.js";

const read = (...p) => fs.readFileSync(path.join(import.meta.dirname, "..", ...p), "utf8");
const HOSTILE = "<img src=x onerror=alert(1)>";
const SAFE_HOSTILE = esc(HOSTILE);

/** Minimal DOM stand-in: one element per `[data-v2o-*]` attribute present in the rendered card markup. */
function fakeContainer() {
  const els = new Map();
  const c = {
    els,
    _html: "",
    get innerHTML() { return this._html; },
    set innerHTML(h) {
      this._html = h;
      els.clear();
      for (const m of h.matchAll(/\s(data-v2o-[a-z-]+)(?=[\s>=])/g)) {
        const a = m[1];
        if (els.has(`[${a}]`)) continue;
        els.set(`[${a}]`, { value: "", checked: false, disabled: new RegExp(`${a}[^>]*\\sdisabled`).test(h), innerHTML: "", onclick: null, onchange: null });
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
};
const out = (c, name) => c.els.get(`[data-v2o-${name}-out]`).innerHTML;
const quiet = { toast: () => {}, esc };

describe("v2.0.0 Int 4B v2.0 Tools Options cards", () => {
  test("v2OptionsCardHtml renders all 6 Style 2 cards with no inline handlers", () => {
    const h = v2OptionsCardHtml();
    for (const title of ["Ad &amp; Tracker Blocker", "Remote Companion", "Local Plugins", "Saved Workflows", "Account Pool &amp; Extra CLIs", "Peer Collaboration"]) {
      assert.ok(h.includes(`<h3>${title}</h3>`), `${title} card present`);
    }
    assert.equal(h.match(/class="set-sec"/g).length, 6);
    assert.equal(h.match(/class="opt-card opt-card-pad"/g).length, 6);
    for (const a of ["data-v2o-adblock-toggle", "data-v2o-adblock-out", "data-v2o-remote-out", "data-v2o-remote-lan", "data-v2o-remote-toggle", "data-v2o-remote-pin", "data-v2o-remote-url-out", "data-v2o-remote-pin-out", "data-v2o-remote-devices-out", "data-v2o-plugins-out", "data-v2o-workflows-refresh", "data-v2o-workflows-out", "data-v2o-accounts-out", "data-v2o-cli-out", "data-v2o-peers-out"]) {
      assert.ok(h.includes(a), `${a} present`);
    }
    assert.ok(!h.includes('href="/api/v2/remote/companion"'), "never links the token-walled local companion route");
    assert.doesNotMatch(h, /<a\b[^>]*\/api\/v2\/remote\/companion/, "no anchor to the companion route");
    assert.doesNotMatch(h, /coming in beta\.2|data-v2-companion-disabled/, "placeholder replaced by real controls");
    assert.match(h, /<label class="bi-chk"><input type="checkbox" data-v2o-remote-lan> Allow LAN access \(phone on same Wi-Fi\)<\/label>/, "LAN checkbox unchecked by default");
    assert.match(h, /<button type="button" class="btn-sm" data-v2o-remote-toggle disabled>Start Remote Listener<\/button>/);
    assert.match(h, /<button type="button" class="btn-sm" data-v2o-remote-pin disabled[^>]*>Generate 6-digit PIN<\/button>/);
    assert.match(h, /binds loopback \(127\.0\.0\.1\) only/);
    assert.match(h, /no raw shell/);
    assert.match(h, /loopback and localhost pages are always exempt/i);
    assert.match(h, /Remote access is OFF by default/);
    assert.match(h, /approve-only in v2\.0/);
    assert.match(h, /never get access to the password vault or raw app state/);
    assert.match(h, /advisory combined readout/);
    assert.match(h, /only shares the board, workers and claims — never chats, settings or the password vault/);
    assert.doesNotMatch(h, /\son[a-z]+=/i, "no inline handlers (CSP-safe)");
  });

  test("mount loads every endpoint and shows empty states", async () => {
    const c = fakeContainer();
    const api = fakeApi(EMPTY);
    const ctl = mountV2OptionsPanel(c, { api, ...quiet });
    await ctl.ready;
    assert.deepEqual(api.calls.map((x) => x.path).sort(), Object.keys(EMPTY).sort());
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

  test("settings_modal mounts v2.0 Tools inside Backup & Sync without adding a tab", () => {
    const sm = read("web", "settings_modal.js");
    assert.match(sm, /import \{ mountV2OptionsPanel \} from "\.\/v2_options_panel\.js";/);
    assert.match(sm, /mountBackupSyncPanel\(c, \{ api, toast, esc, pickFolder \}\);\r?\n\s*c\.insertAdjacentHTML\("beforeend", `<div data-v2o-host><\/div>`\);[^\n]*\n\s*mountV2OptionsPanel\(c\.querySelector\("\[data-v2o-host\]"\), \{ api, toast, esc \}\);/);
    assert.ok(!SETTINGS_SECTIONS.some(([id]) => /v2/i.test(id)), "no new settings section");
    assert.deepEqual(findOptionsLeaf("backup_sync").path.map((x) => x.label), ["General"]);
    assert.match(findOptionsLeaf("backup_sync").leaf.keywords, /adblock/);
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
