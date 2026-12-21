// v2.4 Release C — Wave C2 wiring: multi-account runs (envForAccount through runners.startRun with the access token
// stripped), multi-machine quota pooling, real opt-in LAN peer sync (invite -> join -> share / push -> revoke, allowlist
// 404 + bad token 401), Local Plugins v2 in <dataDir>/plugins-v2 with the sandboxed frame host, and Cursor CLI / Grok
// Build discovery + stdin-only runner wiring (SET-05). Every temp file lives under the OS temp dir and is deleted after.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createAccountStore, pickAccount, accountProviderFor, createMachineQuotaStore, validateMachineSnapshot, combineMachineQuotas, ACCOUNT_ENV_VARS } from "../server/account_pool.mjs";
import { selectRunAccount } from "../server/router.mjs";
import * as runners from "../server/runners.mjs";
import { createV2Router, remoteStateProvider, PLUGIN_FRAME_CSP } from "../server/v2_routes.mjs";
import { createPeerSyncState, createPeerSyncServer, PEER_SYNC_ROUTES, PEER_PUSH_MAX_BYTES, PEER_SYNC_INVITE_TTL_MS, cleanPeerUrl } from "../server/peer_collab.mjs";
import { createPluginRegistry, PLUGINS_V2_DIR } from "../server/plugins.mjs";
import { pluginsDir as extensionsPluginsDir } from "../server/extensions.mjs";
import { createPluginHost, allowedHostMethods, isAllowedPluginSrc } from "../web/plugin_sandbox.js";
import { EXTRA_CLI_IDS, EXTRA_CLI_CATALOG, discoverExtraCli, probeExtraCli, discoverExtraClis, buildExtraProviders, extraCliStatus, extraCliSignedIn, KNOWN_CLIS, PROVIDER_CATALOG } from "../server/discovery.mjs";
import { getExtraCliSpec } from "../server/extra_clis.mjs";
import { PROVIDER_META, providerMetaPayload } from "../server/providers_meta.mjs";
import { V2_OPTIONS_ROUTES, v2OptionsCardHtml, accountsHtml, machinesHtml, extraClisHtml, peerSyncHtml, pluginsHtml, pluginInstallBody, accountPolicyHtml } from "../web/v2_options_panel.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const src = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const tmpRoot = fs.mkdtempSync(path.join(process.env.HMD_PROOF_TMP || os.tmpdir(), "hmd-c2-"));
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ } });
let seq = 0;
const tmp = (name) => { const d = path.join(tmpRoot, `${name}-${++seq}`); fs.mkdirSync(d, { recursive: true }); return d; };

function fakeStore({ projects = [], activeProjectId = null } = {}) {
  return { state: { threads: [], workers: [], projects, activeProjectId, settings: {} }, getProject: (id) => projects.find((p) => p.id === id) || null, getMessages: () => [] };
}

function router(opts) {
  let last = null;
  const v2 = createV2Router({
    store: fakeStore(), ...opts,
    send: (_res, status, obj) => { last = { status, json: obj }; },
    readBody: async (req) => req.body ?? {},
  });
  const call = async (method, p, body) => {
    last = null;
    const handled = await v2.handle({ method, body }, {}, new URL(`http://127.0.0.1${p}`));
    assert.notEqual(handled, false, `${method} ${p} must be handled`);
    return last;
  };
  return { v2, call };
}

/** A fake CLI (Node script behind a .cmd shim on Windows, a #! script elsewhere) that echoes argv / stdin / env. */
function fakeCli(dir, name) {
  const script = path.join(dir, "fake_cli.mjs");
  fs.writeFileSync(script, [
    "let input = '';",
    "if (process.argv.includes('--version')) { console.log('" + name + " 9.8.7'); process.exit(0); }",
    "process.stdin.on('data', (c) => { input += c; });",
    "process.stdin.on('end', () => {",
    "  console.log('ARGS=' + JSON.stringify(process.argv.slice(2)));",
    "  console.log('STDIN=' + input.trim());",
    "  console.log('CFG=' + (process.env.GROK_CONFIG_DIR || 'none'));",
    "  console.log('TOKEN=' + (Object.keys(process.env).some((k) => k.toUpperCase() === 'HIVEMIND_ACCESS_TOKEN') ? 'leaked' : 'none'));",
    "});",
  ].join("\n"));
  if (process.platform === "win32") {
    const shim = path.join(dir, `${name}.cmd`);
    fs.writeFileSync(shim, `@ECHO off\r\nnode "%~dp0\\fake_cli.mjs" %*\r\n`);
    return shim;
  }
  const bin = path.join(dir, name);
  fs.writeFileSync(bin, `#!/usr/bin/env node\n${fs.readFileSync(script, "utf8")}`, { mode: 0o755 });
  return bin;
}

// ---------------------------------------------------------------------------------------------------------------------
// 1. Multi-account: selectRunAccount -> envForAccount -> runners.startRun (BG-02 strip stays intact)
// ---------------------------------------------------------------------------------------------------------------------
test("multi-account: 0-1 accounts change nothing; 2+ use the primary, opt-in picks the most headroom (cooldown skips a limited one)", () => {
  const dir = tmp("acct");
  const pool = createAccountStore({ dataDir: dir });
  assert.equal(selectRunAccount("claude", pool), null, "no pooled accounts -> the CLI's own login");
  const a = pool.add({ provider: "claude", label: "Work", configDir: path.join(dir, "claude-a") });
  assert.equal(selectRunAccount("claude", pool), null, "a single account changes nothing");
  const b = pool.add({ provider: "claude", label: "Home", configDir: path.join(dir, "claude-b") });
  const primary = selectRunAccount("fable", pool); // fable runs on the claude CLI
  assert.equal(primary.account.id, a.id);
  assert.deepEqual(primary.env, { CLAUDE_CONFIG_DIR: a.configDir }, "ONLY the provider's config-dir variable");
  assert.equal(primary.reason, "primary account");
  assert.equal(selectRunAccount("codex", pool), null, "other CLIs untouched");
  assert.equal(selectRunAccount("local:llama", pool), null);

  pool.setPolicy("claude", { autoRotate: true, tosAcknowledged: true });
  pool.noteUsage(a.id, { limited: true });
  const rot = selectRunAccount("claude", pool);
  assert.equal(rot.account.id, b.id, "a rate-limited account sits out its cooldown");
  assert.equal(rot.reason, "most headroom (opt-in)");
  assert.equal(selectRunAccount("claude", pool, { stickyAccountId: a.id }).account.id, a.id, "a resumed session keeps its account");

  assert.equal(pickAccount([{ ...a, active: false }, { ...b, active: true }], { usage: { [a.id]: { weeklyPct: 10 }, [b.id]: { weeklyPct: 90 } } }).id, a.id, "most headroom wins");
  assert.equal(pickAccount([{ ...a, active: false }, { ...b, active: true }], { usage: {} }).id, b.id, "tie -> primary");
  assert.equal(pickAccount([a], { usage: { [a.id]: { limitedUntil: Date.now() + 60_000 } } }), null);
  assert.throws(() => pool.envForAccount("codex", a), /does not belong/);
  assert.equal(accountProviderFor("gclaude"), "agy");
  assert.equal(accountProviderFor("cursor"), "cursor");
  assert.ok(!JSON.stringify(JSON.parse(fs.readFileSync(pool.file, "utf8"))).includes("runs"), "usage stays in memory, never persisted");
});

test("runners.startRun merges ONLY the account config dir and still strips HIVEMIND_ACCESS_TOKEN (prompt over stdin)", async () => {
  const dir = tmp("run");
  const bin = fakeCli(dir, "grok");
  const cfg = path.join(dir, "grok-account");
  const prev = process.env.HIVEMIND_ACCESS_TOKEN;
  process.env.HIVEMIND_ACCESS_TOKEN = "test-token-should-never-leak";
  try {
    const provider = { id: "grok", runner: "extra", cli: "grok", binPath: bin, label: "Grok Build" };
    const h = runners.startRun({ provider, prompt: "hello from stdin", cwd: dir, readOnly: false, accountEnv: { GROK_CONFIG_DIR: cfg, HIVEMIND_ACCESS_TOKEN: "x", PATH: "evil" } });
    const r = await h.promise;
    assert.equal(r.ok, true, r.stderr || r.error || "run failed");
    assert.match(r.text, /STDIN=hello from stdin/);
    assert.ok(!/ARGS=.*hello from stdin/.test(r.text), "the prompt never rides on argv (WRK-01)");
    assert.match(r.text, /ARGS=\["--print"\]/);
    assert.ok(r.text.includes(`CFG=${cfg}`), "the pooled account's config dir reached the CLI");
    assert.match(r.text, /TOKEN=none/, "BG-02: the access token is stripped even when an account env is merged");
  } finally {
    if (prev === undefined) delete process.env.HIVEMIND_ACCESS_TOKEN; else process.env.HIVEMIND_ACCESS_TOKEN = prev;
  }
  assert.deepEqual(runners.sanitizeAccountEnv({ CLAUDE_CONFIG_DIR: "\\\\srv\\share", CODEX_HOME: "relative", PATH: "/x", HIVEMIND_ACCESS_TOKEN: "t" }), {});
  const s = src("server/runners.mjs");
  assert.match(s, /\.\.\.sanitizeAccountEnv\(accountEnv\), \.\.\.browser\.env \}/);
  assert.match(s, /const childEnv = withZeroFlashEnv\(stripAccessToken\(env\)\);/, "spawnTracked still strips the token");
  const orch = src("server/orchestrator.mjs");
  assert.match(orch, /runAccount = this\.pickRunAccount\(provider\.id, threadId, Boolean\(resume\)\);/);
  assert.match(orch, /\.\.\.\(runAccount \? \{ accountEnv: runAccount\.env \} : \{\}\)/);
  assert.match(src("server/index.mjs"), /accountPool: \(\) => accountStore/);
});

// ---------------------------------------------------------------------------------------------------------------------
// 2. Multi-machine quota pooling
// ---------------------------------------------------------------------------------------------------------------------
test("multi-machine: export / import / pull / remove snapshots combine into /api/v2/accounts and /api/state", async () => {
  const dir = tmp("machines");
  const remoteStatus = { ok: true, running: true, quotas: { machineId: "m_peerlaptop1", label: "Laptop", updatedAt: Date.now(), providers: { claude: { weeklyPct: 80, fiveHourPct: 20, activeBees: 1 } } } };
  const fetchImpl = async (url, init) => {
    assert.equal(url, "http://192.168.1.50:7777/remote/status");
    assert.equal(init.headers.authorization, "Bearer device-token-abcdefghijkl");
    return new Response(JSON.stringify(remoteStatus), { status: 200 });
  };
  const { v2, call } = router({ dataDir: dir, fetchImpl, localQuotaSnapshot: () => ({ updatedAt: Date.now(), providers: { claude: { weeklyPct: 30, fiveHourPct: 60, activeBees: 2 } } }) });
  const exp = await call("GET", "/api/v2/accounts/machines/export");
  assert.equal(exp.status, 200);
  assert.match(exp.json.snapshot.machineId, /^m_/);
  assert.deepEqual(Object.keys(exp.json.snapshot).sort(), ["label", "machineId", "providers", "updatedAt"], "non-secret shape only");

  const imp = await call("POST", "/api/v2/accounts/machines/sync", { snapshot: { machineId: "m_desk0001", label: "Desk", updatedAt: Date.now(), providers: { claude: { weeklyPct: 50, fiveHourPct: 90, activeBees: 3, token: "SECRET" } }, vault: "SECRET" } });
  assert.equal(imp.status, 200);
  assert.ok(!JSON.stringify(JSON.parse(fs.readFileSync(path.join(dir, "machine_quotas.json"), "utf8"))).includes("SECRET"), "unknown fields are dropped");
  const own = await call("POST", "/api/v2/accounts/machines/sync", { snapshot: exp.json.snapshot });
  assert.equal(own.status, 400, "this machine's own snapshot is refused");
  assert.equal((await call("POST", "/api/v2/accounts/machines/sync", { snapshot: { machineId: "../x", providers: {} } })).status, 400);

  const pull = await call("POST", "/api/v2/accounts/machines/sync", { peerUrl: "http://192.168.1.50:7777", deviceToken: "device-token-abcdefghijkl" });
  assert.equal(pull.status, 200);
  assert.equal(pull.json.machine.source, "peer");

  const acc = await call("GET", "/api/v2/accounts");
  const claude = acc.json.machineQuotas.providers.claude;
  assert.equal(claude.maxWeeklyPct, 80);
  assert.equal(claude.maxFiveHourPct, 90);
  assert.equal(claude.totalActiveBees, 6);
  assert.equal(claude.machines.length, 3);
  assert.deepEqual(v2.machineQuotas().providers.claude.totalActiveBees, 6, "GET /api/state ships the same combined view");
  assert.match(src("server/index.mjs"), /machineQuotas: v2\.machineQuotas\(\),/);

  const rm = await call("DELETE", "/api/v2/accounts/machines/m_desk0001");
  assert.equal(rm.status, 200);
  assert.equal(rm.json.machineQuotas.providers.claude.machines.length, 2);
  assert.equal((await call("DELETE", "/api/v2/accounts/machines/m_desk0001")).status, 404);

  const prov = remoteStateProvider({ state: { workers: [] } }, { quotaSnapshot: () => ({ machineId: "m_x1234", label: "L", updatedAt: 1, providers: { claude: { weeklyPct: 5, token: "S" } } }) });
  assert.deepEqual(prov.status().quotas.providers, { claude: { weeklyPct: 5, fiveHourPct: null, activeBees: 0 } }, "paired machines read percentages only");
  assert.throws(() => validateMachineSnapshot({ machineId: "m_ok12", providers: [] }), /providers/);
  assert.equal(Object.keys(combineMachineQuotas([])).length, 0);
  const ms = createMachineQuotaStore({ dataDir: dir });
  assert.equal(ms.list().length, 1, "persisted across instances");
  await v2.close();
});

test("accounts UI: Add Account (optional folder) / Set Primary / Remove + policy opt-in, all on /api/v2/accounts", async () => {
  const dir = tmp("acct-ui");
  const { v2, call } = router({ dataDir: dir });
  const add = await call("POST", "/api/v2/accounts", { provider: "codex", label: "Work" });
  assert.equal(add.status, 201);
  assert.ok(add.json.account.configDir.startsWith(path.join(dir, "accounts")), "no custom folder -> an isolated one under <dataDir>/accounts");
  assert.ok(fs.existsSync(add.json.account.configDir));
  const custom = path.join(dir, "my-codex");
  const add2 = await call("POST", "/api/v2/accounts", { provider: "codex", label: "Home", folder: custom });
  assert.equal(add2.json.account.configDir, custom);
  assert.equal((await call("POST", "/api/v2/accounts", { provider: "codex", folder: "\\\\server\\share" })).status, 400);
  assert.equal((await call("POST", `/api/v2/accounts/${add2.json.account.id}/activate`, {})).json.account.active, true);
  assert.equal((await call("POST", "/api/v2/accounts/policy", { provider: "codex", autoRotate: true })).status, 400, "autoRotate needs the ToS acknowledgement");
  assert.equal((await call("POST", "/api/v2/accounts/policy", { provider: "codex", autoRotate: true, tosAcknowledged: true })).json.policy.autoRotate, true);
  const list = await call("GET", "/api/v2/accounts");
  assert.equal(list.json.accounts.length, 2);
  assert.equal(list.json.policy.codex.autoRotate, true);
  assert.equal(typeof list.json.accounts[0].headroom, "number");
  assert.equal((await call("DELETE", `/api/v2/accounts/${add.json.account.id}`)).status, 200);

  const card = v2OptionsCardHtml(["accounts"]);
  for (const a of ["data-v2o-acct-add", "data-v2o-acct-provider", "data-v2o-acct-dir", "data-v2o-machine-export", "data-v2o-machine-import", "data-v2o-machine-pull", "data-v2o-extra-out"]) assert.ok(card.includes(a), a);
  const rows = accountsHtml([{ id: "1", provider: "codex", label: "A", active: true, headroom: 40 }, { id: "2", provider: "codex", label: "B", active: false }]);
  assert.match(rows, /data-v2o-acct-primary="1"/);
  assert.match(rows, /data-v2o-acct-remove="0"/);
  assert.match(rows, /40% headroom/);
  assert.match(accountPolicyHtml([{ provider: "codex" }, { provider: "codex" }], { codex: { autoRotate: false } }), /data-v2o-acct-rotate="codex"/);
  assert.match(machinesHtml({ machines: [{ machineId: "m1", label: "Desk", stale: false }], providers: {} }), /data-v2o-machine-remove="0"/);
  await v2.close();
});

// ---------------------------------------------------------------------------------------------------------------------
// 3. Peer Collaboration: real opt-in LAN sync over HTTP
// ---------------------------------------------------------------------------------------------------------------------
test("peer sync: off by default -> start -> invite -> join -> share plan / note -> Sync Now -> 404 / 401 / 413 -> revoke -> stop", async () => {
  const dirA = tmp("peerA"); const dirB = tmp("peerB");
  const A = router({ dataDir: dirA, readPlanned: (pid) => (pid === "p1" ? { projectId: "p1", projectName: "Demo", text: "# Plan\n- [ ] wave 1" } : null), store: fakeStore({ projects: [{ id: "p1", name: "Demo" }], activeProjectId: "p1" }) });
  const B = router({ dataDir: dirB });
  try {

  const st0 = await A.call("GET", "/api/v2/peers");
  assert.equal(st0.json.sync.listener.listening, false, "no listener until the user starts one");
  assert.equal((await A.call("POST", "/api/v2/peers/sync/invite", {})).status, 409, "no invite without a running listener");

  const started = await A.call("POST", "/api/v2/peers/sync/start", {});
  assert.equal(started.json.listener.listening, true);
  assert.equal(started.json.listener.host, "127.0.0.1", "loopback unless LAN is ticked");
  const base = started.json.listener.url;
  const inv = await A.call("POST", "/api/v2/peers/sync/invite", {});
  assert.match(inv.json.code, /^hms_/);
  assert.ok(inv.json.expiresAt - Date.now() <= PEER_SYNC_INVITE_TTL_MS);

  const joined = await B.call("POST", "/api/v2/peers/sync/join", { url: base, code: inv.json.code });
  assert.equal(joined.status, 200, JSON.stringify(joined.json));
  const remoteId = joined.json.remoteId;
  assert.ok(!JSON.stringify(joined.json).includes("hmps_"), "the peer token never leaves the server");
  assert.equal((await B.call("POST", "/api/v2/peers/sync/join", { url: base, code: inv.json.code })).status, 401, "one-time invite");

  assert.equal((await A.call("POST", "/api/v2/peers/sync/share", { kind: "plan" })).json.item.kind, "plan");
  await B.call("POST", "/api/v2/peers/sync/share", { kind: "note", title: "Heads up", body: "I am on the parser" });
  const synced = await B.call("POST", "/api/v2/peers/sync/now", { remoteId });
  assert.equal(synced.status, 200, JSON.stringify(synced.json));
  assert.equal(synced.json.receivedCount, 1);
  assert.equal(synced.json.pushedCount, 1);
  assert.match(JSON.stringify((await B.call("GET", "/api/v2/peers")).json.sync.received), /wave 1/, "B got A's shared plan");
  const aView = (await A.call("GET", "/api/v2/peers")).json.sync;
  assert.equal(aView.received[0].items[0].body, "I am on the parser", "A got B's pushed note");
  assert.equal(aView.peers.length, 1);
  assert.ok(!JSON.stringify(aView).includes("tokenHash") && !JSON.stringify(aView).includes("hmps_"), "views never carry a token or its hash");

  // strict allowlist + token auth on the listener itself
  const token = JSON.parse(fs.readFileSync(path.join(dirB, "peer_sync.json"), "utf8")).remotes[0].token;
  assert.equal((await fetch(`${base}/peer/vault`)).status, 404);
  assert.equal((await fetch(`${base}/api/state`)).status, 404);
  assert.equal((await fetch(`${base}/peer/shared?all=1`, { headers: { authorization: `Bearer ${token}` } })).status, 404);
  assert.equal((await fetch(`${base}/peer/shared`, { method: "POST", headers: { authorization: `Bearer ${token}` } })).status, 404);
  assert.equal((await fetch(`${base}/peer/shared`)).status, 401);
  assert.equal((await fetch(`${base}/peer/shared`, { headers: { authorization: "Bearer hmps_wrongwrongwrongwrong" } })).status, 401);
  assert.equal((await fetch(`${base}/peer/shared`, { headers: { authorization: `Bearer ${token}` } })).status, 200);
  const big = await fetch(`${base}/peer/push`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ items: [{ id: "x", kind: "note", body: "y".repeat(PEER_PUSH_MAX_BYTES) }] }) });
  assert.equal(big.status, 413);
  const stored = JSON.parse(fs.readFileSync(path.join(dirA, "peer_sync.json"), "utf8"));
  assert.match(stored.peers[0].tokenHash, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(stored).includes(token), "the listener stores only the SHA-256 hash");

  const revoked = await A.call("POST", "/api/v2/peers/sync/revoke", { peerId: aView.peers[0].peerId });
  assert.equal(revoked.status, 200);
  assert.equal((await fetch(`${base}/peer/shared`, { headers: { authorization: `Bearer ${token}` } })).status, 401, "revoked token denied");
  assert.equal((await B.call("POST", "/api/v2/peers/sync/now", { remoteId })).status, 401);

  assert.equal((await A.call("POST", "/api/v2/peers/sync/stop", {})).json.listener.listening, false);
  await assert.rejects(fetch(`${base}/peer/shared`, { signal: AbortSignal.timeout(2000) }), "stopped listener refuses connections");
  assert.equal((await B.call("POST", "/api/v2/peers/sync/revoke", { remoteId })).status, 200);
  } finally { await A.v2.close(); await B.v2.close(); }

  assert.equal(PEER_SYNC_ROUTES.length, 3);
  assert.equal(cleanPeerUrl("http://u:p@1.2.3.4:5"), null);
  assert.equal(cleanPeerUrl("http://1.2.3.4:5/x"), null);
  const html = peerSyncHtml({ listener: { listening: true }, peers: [], remotes: [{ remoteId: "r", url: "http://h:1", label: "<b>" }], shared: [], received: [] }, undefined, { invite: { code: "hms_abc", expiresAt: Date.now() + 1000 } });
  assert.match(html, /data-v2o-peer-sync-now="0"/);
  assert.match(html, /data-v2o-peer-remote-revoke="0"/);
  assert.ok(!html.includes("<b>"));
  const card = v2OptionsCardHtml(["peers"]);
  for (const a of ["data-v2o-peer-toggle", "data-v2o-peer-invite", "data-v2o-peer-join", "data-v2o-peer-share-plan", "data-v2o-peer-share-note"]) assert.ok(card.includes(a), a);
  assert.match(card, /<input type="checkbox" data-v2o-peer-lan> Allow other devices/);
});

test("peer sync state + server unit: rate-limited join, LAN bind only when asked", async () => {
  const st = createPeerSyncState({ dataDir: tmp("peer-unit") });
  for (let i = 0; i < 10; i++) assert.equal(st.allowJoinAttempt("1.2.3.4"), true);
  assert.equal(st.allowJoinAttempt("1.2.3.4"), false, "11th attempt in a minute is refused");
  const srv = createPeerSyncServer({ state: st });
  const s = await srv.start({ lan: true });
  assert.equal(s.host, "0.0.0.0");
  assert.equal(s.lan, true);
  await srv.stop();
  assert.equal(srv.isListening(), false);
});

// ---------------------------------------------------------------------------------------------------------------------
// 4. Local Plugins v2: plugins-v2 folder, JSON install, reload, uninstall, sandboxed frame host
// ---------------------------------------------------------------------------------------------------------------------
test("plugins v2: install JSON into <dataDir>/plugins-v2 (never extensions.mjs's plugins/), approve, frame, reload, disable, uninstall", async () => {
  const dir = tmp("plugins");
  const reg = createPluginRegistry({ dataDir: dir });
  assert.equal(reg.pluginsRoot, path.join(dir, PLUGINS_V2_DIR));
  assert.notEqual(reg.pluginsRoot, extensionsPluginsDir(dir), "zero collision with server/extensions.mjs");

  const { v2, call } = router({ dataDir: dir, pluginFrameToken: (id) => `tok-${id}` });
  const manifest = { id: "hello-panel", name: "Hello", version: "1.0.0", type: "panel", entry: "index.html", permissions: ["notifications"] };
  for (const bad of [{ "../evil.html": "x" }, { "C:/x.html": "x" }, { "\\\\srv\\x": "x" }]) {
    assert.equal((await call("POST", "/api/v2/plugins/install", { manifest, files: { "index.html": "<p>x</p>", ...bad } })).status, 400);
  }
  assert.equal((await call("POST", "/api/v2/plugins/install", { manifest: { ...manifest, id: "Bad Id" }, files: { "index.html": "x" } })).status, 400);
  assert.equal((await call("POST", "/api/v2/plugins/install", { manifest, files: {} })).status, 400, "entry must be included");
  const ins = await call("POST", "/api/v2/plugins/install", { manifest, files: { "index.html": "<p>hello</p>" } });
  assert.equal(ins.status, 201);
  assert.equal(ins.json.plugin.enabled, false, "installs start disabled");
  assert.ok(fs.existsSync(path.join(dir, "plugins-v2", "hello-panel", "index.html")));
  assert.ok(!fs.existsSync(path.join(dir, "plugins")), "never writes extensions.mjs's folder");

  assert.equal((await call("POST", "/api/v2/plugins/hello-panel/frame-url", {})).status, 409, "disabled plugins get no frame");
  assert.equal(await v2.pluginFrame("hello-panel"), null);
  await call("POST", "/api/v2/plugins/hello-panel/approve", { approvedPermissions: ["notifications"] });
  const fu = await call("POST", "/api/v2/plugins/hello-panel/frame-url", {});
  assert.equal(fu.json.url, "/api/plugins/frame?id=hello-panel&token=tok-hello-panel");
  assert.ok(isAllowedPluginSrc(fu.json.url));
  assert.equal(await v2.pluginFrame("hello-panel"), "<p>hello</p>");
  assert.match(PLUGIN_FRAME_CSP, /default-src 'none'/);
  assert.match(PLUGIN_FRAME_CSP, /sandbox allow-scripts$/);

  // Reload: a new permission disables it until re-approved
  fs.writeFileSync(path.join(dir, "plugins-v2", "hello-panel", "plugin.json"), JSON.stringify({ ...manifest, permissions: ["notifications", "ui_panel"] }));
  const rl = await call("POST", "/api/v2/plugins/hello-panel/reload", {});
  assert.equal(rl.json.plugin.enabled, false);
  assert.equal(rl.json.plugin.requiresReapproval, true);
  assert.equal((await call("POST", "/api/v2/plugins/hello-panel/disable", {})).json.plugin.enabled, false);
  assert.equal((await call("DELETE", "/api/v2/plugins/hello-panel")).status, 200);
  assert.ok(!fs.existsSync(path.join(dir, "plugins-v2", "hello-panel")));

  // index.mjs serves the frame only with its per-plugin token and the sandbox CSP
  const idx = src("server/index.mjs");
  assert.match(idx, /const pluginScoped = token && m === "GET" && p === "\/api\/plugins\/frame" && tokenMatches\(/);
  assert.match(idx, /"content-security-policy": PLUGIN_FRAME_CSP/);
  await v2.close();
});

test("plugin_sandbox host is imported by the Options panel and mounts a sandboxed frame with a permission-scoped bridge", async () => {
  assert.match(src("web/v2_options_panel.js"), /import \{ createPluginHost \} from "\.\/plugin_sandbox\.js";/);
  assert.match(src("web/v2_options_panel.js"), /pluginHost \|\|= createPluginHost\(\{ api, toast, esc \}\);/);
  assert.deepEqual(allowedHostMethods(["notifications"]), ["notify"]);
  assert.deepEqual(allowedHostMethods([]), []);
  const listeners = new Map();
  const target = { addEventListener: (t, fn) => listeners.set(t, fn), removeEventListener: (t) => listeners.delete(t) };
  const posted = [];
  const frameWin = { postMessage: (m) => posted.push(m) };
  const iframe = { contentWindow: frameWin, style: {}, addEventListener: (t, fn) => { if (t === "load") fn(); }, remove() {} };
  const mount = { innerHTML: "", querySelector: () => iframe };
  const toasts = [];
  const host = createPluginHost({ api: async (p) => { assert.equal(p, "/api/v2/plugins/demo/frame-url"); return { url: "/api/plugins/frame?id=demo&token=abc" }; }, toast: (t) => toasts.push(t), target });
  await assert.rejects(host.open({ id: "demo", enabled: false }, mount), /enable/);
  const r = await host.open({ id: "demo", enabled: true, approvedPermissions: ["notifications"], manifest: { name: "Demo" } }, mount);
  assert.deepEqual(r.methods, ["notify"]);
  assert.match(mount.innerHTML, /sandbox="allow-scripts"/);
  assert.ok(!mount.innerHTML.includes("allow-same-origin"));
  const init = posted.find((m) => m.type === "hmd-plugin-init");
  assert.ok(init && init.nonce.length >= 32);
  const onMsg = listeners.get("message");
  onMsg({ source: frameWin, data: { type: "hmd-plugin-req", id: 1, pluginId: "demo", nonce: init.nonce, method: "notify", args: { text: "hi" } } });
  onMsg({ source: frameWin, data: { type: "hmd-plugin-req", id: 2, pluginId: "demo", nonce: init.nonce, method: "ui.resize", args: { height: 300 } } });
  onMsg({ source: frameWin, data: { type: "hmd-plugin-req", id: 3, pluginId: "demo", nonce: "wrong-nonce-wrong-nonce", method: "notify", args: { text: "spoof" } } });
  await new Promise((res) => setTimeout(res, 10));
  assert.deepEqual(toasts, ["Demo: hi"]);
  assert.equal(posted.find((m) => m.id === 2)?.ok, false, "ui.resize without ui_panel approval is refused");
  assert.equal(posted.some((m) => m.id === 3), false, "a bad nonce gets no reply at all");
  assert.deepEqual(host.active(), ["demo"]);
  host.closeAll();
  assert.equal(listeners.has("message"), false, "closing destroys the bridge");

  assert.deepEqual(pluginInstallBody([{ name: "plugin.json", text: '{"id":"x"}' }, { name: "index.html", text: "<p>" }]), { manifest: { id: "x" }, files: { "index.html": "<p>" } });
  assert.deepEqual(pluginInstallBody([{ name: "bundle.json", text: '{"manifest":{"id":"y"},"files":{"a.js":"1"}}' }]), { manifest: { id: "y" }, files: { "a.js": "1" } });
  assert.throws(() => pluginInstallBody([{ name: "a.js", text: "1" }]), /plugin\.json/);
  const rows = pluginsHtml([{ id: "a", enabled: true, manifest: { name: "A" } }, { id: "b", enabled: false, manifest: { name: "B" } }]);
  for (const a of ['data-v2o-plugin-disable="0"', 'data-v2o-plugin-open="0"', 'data-v2o-plugin-reload="0"', 'data-v2o-plugin-uninstall="0"', 'data-v2o-plugin-approve="1"']) assert.ok(rows.includes(a), a);
  const card = v2OptionsCardHtml(["plugins"]);
  for (const a of ["data-v2o-plugin-file", "data-v2o-plugin-install-dir", "data-v2o-plugin-frame"]) assert.ok(card.includes(a), a);
  assert.equal(V2_OPTIONS_ROUTES.pluginsInstall, "/api/v2/plugins/install");
});

// ---------------------------------------------------------------------------------------------------------------------
// 5. Cursor CLI + Grok Build: real discovery + stdin runner wiring + SET-05
// ---------------------------------------------------------------------------------------------------------------------
test("extra CLIs: honest Not installed, real PATH discovery + hidden --version probe, sign-in readiness, routable only when installed", async () => {
  const empty = tmp("nobin");
  const none = await discoverExtraClis({ env: { PATH: empty, APPDATA: empty, LOCALAPPDATA: empty }, home: empty });
  for (const id of EXTRA_CLI_IDS) {
    assert.equal(none[id].found, false);
    assert.equal(none[id].status, "not_installed");
  }
  assert.deepEqual(buildExtraProviders(none), {}, "not installed -> never a routable seat");
  const status = extraCliStatus(none);
  assert.deepEqual(status.map((s) => s.status), ["not_installed", "not_installed"]);
  assert.ok(status.every((s) => s.installHint.length > 20 && s.available === false));
  assert.match(extraClisHtml(status), /Not installed/);

  const binDir = tmp("bin");
  const grokBin = fakeCli(binDir, "grok");
  const env = { PATH: binDir, PATHEXT: ".COM;.EXE;.BAT;.CMD", APPDATA: empty, LOCALAPPDATA: empty };
  const found = discoverExtraCli("grok", { env, home: empty });
  assert.equal(found.found, true);
  assert.equal(path.resolve(found.path).toLowerCase(), path.resolve(grokBin).toLowerCase());
  const probed = await probeExtraCli(found);
  assert.equal(probed.available, true);
  assert.equal(probed.version, "9.8.7", "real hidden --version probe");
  const calls = [];
  await probeExtraCli({ cli: "cursor", found: true, path: path.join(binDir, "cursor.cmd") }, { execImpl: async (f, a, o) => { calls.push({ f, a, o }); return { ok: true, stdout: "2025.1.2" }; } });
  assert.deepEqual(calls[0].a, ["agent", "--version"], "the Cursor IDE launcher needs the agent subcommand");
  assert.equal(calls[0].o.windowsHide, true);
  assert.deepEqual((await probeExtraCli({ cli: "grok", found: false })).status, "not_installed");

  assert.equal(extraCliSignedIn("grok", { env: {}, home: empty }), false);
  assert.equal(extraCliSignedIn("grok", { env: { XAI_API_KEY: "k" }, home: empty }), true);
  const p1 = buildExtraProviders({ grok: probed }, { env: {}, home: empty });
  assert.equal(p1.grok.installed, true);
  assert.equal(p1.grok.available, false, "installed but no API key -> not routable");
  assert.equal(p1.grok.needsSignIn, true);
  const p2 = buildExtraProviders({ grok: probed }, { env: { GROK_API_KEY: "k" }, home: empty });
  assert.equal(p2.grok.available, true);
  assert.equal(p2.grok.runner, "extra");
  assert.equal(p2.grok.defaultPrio, "save", "never auto-routed until the user lifts it in Model Controls");
  assert.equal(p2.grok.label, PROVIDER_META.grok.name);

  // stdin-only invocations
  const inv = runners.buildRunInvocation({ provider: { runner: "extra", cli: "cursor", binPath: "/x/cursor-agent" }, fullPrompt: "do it", readOnly: true, model: "gpt-5" });
  assert.equal(inv.stdinText, "do it");
  assert.ok(!inv.args.includes("do it"));
  assert.deepEqual(inv.args, ["--print", "--output-format", "stream-json", "--mode", "ask", "--model", "gpt-5"]);
  assert.equal(inv.parserKind, "claude");
  assert.deepEqual(runners.buildRunInvocation({ provider: { runner: "extra", cli: "cursor", binPath: "C:/p/cursor.cmd" }, fullPrompt: "x" }).args.slice(0, 2), ["agent", "--print"]);
  assert.throws(() => runners.buildRunInvocation({ provider: { runner: "extra", cli: "opencode" }, fullPrompt: "x" }), /unknown extra CLI/);
  assert.throws(() => getExtraCliSpec("grok").buildRunArgs("x", { model: "bad model; rm" }), /invalid model/);
});

test("SET-05: Cursor CLI + Grok Build live only in providers_meta.mjs; catalog / installer seats unchanged", () => {
  assert.deepEqual({ short: PROVIDER_META.cursor.short, name: PROVIDER_META.cursor.name }, { short: "Cursor", name: "Cursor CLI" });
  assert.deepEqual({ short: PROVIDER_META.grok.short, name: PROVIDER_META.grok.name }, { short: "Grok", name: "Grok Build" });
  assert.ok(providerMetaPayload().providers.cursor && providerMetaPayload().providers.grok, "GET /api/state ships them");
  const disc = src("server/discovery.mjs");
  assert.doesNotMatch(disc, /"Cursor CLI"|"Grok Build"|"#a3e635"|"#e2e8f0"/, "no second label / color copy");
  assert.ok(!KNOWN_CLIS.includes("cursor") && !KNOWN_CLIS.includes("grok"), "installer preset ids unchanged");
  assert.ok(!PROVIDER_CATALOG.cursor && !PROVIDER_CATALOG.grok);
  assert.equal(EXTRA_CLI_CATALOG.cursor.runner, "extra");
  assert.match(disc, /const extraClis = await discoverExtraClis\(/);
  assert.equal(ACCOUNT_ENV_VARS.cursor, "CURSOR_CONFIG_DIR");
});
