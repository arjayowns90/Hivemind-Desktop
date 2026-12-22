// v2.4.2 Wave 4 — v2 modules hardening (3-AI real-profile stress audit R2-H1..H5, R2-M1..M16; docs/DESIGN_RULES.md
// V2M-01..V2M-07):
//  1. Peer Sync: a corrupt / oversized / failed pull returns ok:false and keeps the last good snapshot; concurrent
//     start()/stop() leaks no server; a re-paired peer prunes its superseded id.
//  2. Plugins v2: a failed swap or registry write restores the working plugin; oversized / .mjs / ESM entries are
//     refused at staging; the sandbox host never leaks a `message` listener across concurrent open()/close().
//  3. CLI auto-update: a timed-out --help keeps the good capability snapshot; the lock spans install + verify + save;
//     unchanged / unverified versions are not reported as upgrades.
//  4. Remote Companion: onApprove / onDeny failures surface; tickets are pruned; lastSeenAt writes are coalesced.
//  5. Account pool: null / "" usage stays unknown; older snapshots never win; removed accounts leave no usage.
//  6. Chat import: duplicate ids load the listed newest transcript; one-line JSONL imports; OpenCode sibling mtimes
//     invalidate the cache; pasted images share one RAM cap; a failed final save is surfaced.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  createPeerSyncState, createPeerSyncServer, syncWithPeer, PEER_TRANSFER_MAX_BYTES, PEER_PUSH_MAX_BYTES, PEER_MAX_ITEMS, PEER_ITEM_MAX_BODY,
} from "../server/peer_collab.mjs";
import { createPluginRegistry, pluginEntryStagingError, PLUGIN_ENTRY_MAX_BYTES } from "../server/plugins.mjs";
import { createPluginHost } from "../web/plugin_sandbox.js";
import { createCliWatcher } from "../server/cli_watcher.mjs";
import {
  createRemoteGatewayServer, createCommandApprovalStore, createDeviceTokenStore, handleRemoteApprovals, MAX_TERMINAL_TICKETS, DEVICE_LAST_SEEN_SAVE_MS,
} from "../server/remote_gateway.mjs";
import {
  finitePct, createAccountStore, createMachineQuotaStore, combineMachineQuotas, DEFAULT_USAGE_FRESHNESS_MS, MACHINE_STALE_MS,
} from "../server/account_pool.mjs";
import {
  scanImportableChats, loadChat, parseFlexibleTranscript, parseChatFile, parseClaudeSession, autoImportChats, compareCandidates,
  selectCanonicalCandidate, openCodeSiblingFingerprint, PENDING_IMAGE_RAM_MAX,
} from "../server/chat_import.mjs";

const TMP_ROOT = fs.mkdtempSync(path.join(process.env.HMD_PROOF_TMP || os.tmpdir(), "hmd-w4-"));
after(() => { try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch { /* best effort */ } });
let tmpN = 0;
const tmp = (name) => { const d = path.join(TMP_ROOT, `${name}-${++tmpN}`); fs.mkdirSync(d, { recursive: true }); return d; };
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); return file; };
const setMtime = (file, ms) => { const d = new Date(ms); fs.utimesSync(file, d, d); };

// ---------------------------------------------------------------------------------------------------------------------
// 1. Peer Sync (R2-H1, R2-H2, R2-M4, R2-M5)
// ---------------------------------------------------------------------------------------------------------------------
describe("Peer Sync reliability", () => {
  const TOKEN = `hmps_${"a".repeat(43)}`;
  /** fetch stub: GET /peer/shared answers `pull()`, POST /peer/push answers { received }. */
  const fetchStub = (pull) => async (url, opts) => {
    if (opts.method === "POST") return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify({ ok: true, received: JSON.parse(opts.body).items.length }) };
    const r = await pull();
    return { ok: r.status ? r.status < 400 : true, status: r.status || 200, headers: { get: () => null }, text: async () => r.text };
  };

  test("the transfer ceiling fits a full valid collection, and push / pull share it", () => {
    assert.ok(PEER_TRANSFER_MAX_BYTES >= 1024 * 1024);
    assert.equal(PEER_PUSH_MAX_BYTES, PEER_TRANSFER_MAX_BYTES);
    // worst case: every body byte JSON-escaped to two
    const items = Array.from({ length: PEER_MAX_ITEMS }, (_, i) => ({ id: `n${i}`, kind: "note", title: "t".repeat(200), body: "\"".repeat(PEER_ITEM_MAX_BODY), updatedAt: 1 }));
    assert.ok(Buffer.byteLength(JSON.stringify({ label: "x".repeat(120), items })) <= PEER_TRANSFER_MAX_BYTES);
  });

  test("a corrupt, oversized, item-less or failed pull returns ok:false and keeps the last good snapshot", async () => {
    const state = createPeerSyncState({ dataDir: tmp("peer") });
    const remoteId = state.addRemote({ url: "http://127.0.0.1:59999", token: TOKEN, label: "B" });
    const good = { text: JSON.stringify({ ok: true, label: "B", items: [{ id: "n1", kind: "note", title: "Keep me", body: "last good" }] }) };
    const ok = await syncWithPeer(state, remoteId, { fetchImpl: fetchStub(async () => good) });
    assert.equal(ok.ok, true);
    assert.equal(ok.received, 1);
    const snapshot = () => state.view().received.find((r) => r.from === remoteId);
    assert.equal(snapshot().items[0].body, "last good");

    const bad = [
      { why: "truncated JSON", r: { text: good.text.slice(0, 40) } },
      { why: "oversized reply", r: { text: JSON.stringify({ items: [], pad: "x".repeat(PEER_TRANSFER_MAX_BYTES) }) } },
      { why: "no items array", r: { text: JSON.stringify({ ok: true, label: "B" }) } },
      { why: "HTTP 500", r: { status: 500, text: "oops" } },
      { why: "not JSON at all", r: { text: "<html>" } },
    ];
    for (const { why, r } of bad) {
      const res = await syncWithPeer(state, remoteId, { fetchImpl: fetchStub(async () => r) });
      assert.equal(res.ok, false, why);
      assert.ok(res.error, why);
      assert.equal(snapshot().items.length, 1, `${why}: last good snapshot kept`);
      assert.equal(snapshot().items[0].body, "last good", why);
    }
    assert.ok(state.view().remotes[0].lastError, "the failure is recorded on the remote");
    const thrown = await syncWithPeer(state, remoteId, { fetchImpl: async () => { throw new Error("ECONNREFUSED"); } });
    assert.equal(thrown.ok, false);
    assert.equal(snapshot().items[0].body, "last good");
  });

  test("the listener 400s a push without items instead of wiping the snapshot", async () => {
    const state = createPeerSyncState({ dataDir: tmp("peer-srv") });
    const srv = createPeerSyncServer({ state });
    const st = await srv.start({});
    try {
      const inv = state.createInvite();
      const join = await fetch(`${st.url}/peer/join`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: inv.code }) });
      const { token, peerId } = await join.json();
      const auth = { authorization: `Bearer ${token}`, "content-type": "application/json" };
      assert.equal((await fetch(`${st.url}/peer/push`, { method: "POST", headers: auth, body: JSON.stringify({ items: [{ id: "a1", kind: "note", body: "kept" }] }) })).status, 200);
      assert.equal((await fetch(`${st.url}/peer/push`, { method: "POST", headers: auth, body: JSON.stringify({ label: "x" }) })).status, 400);
      assert.equal(state.view().received.find((r) => r.from === peerId).items[0].body, "kept");
    } finally { await srv.stop(); }
  });

  test("concurrent start() / stop() never leaks a listening server", async () => {
    const state = createPeerSyncState({ dataDir: tmp("peer-life") });
    const srv = createPeerSyncServer({ state });
    const a = srv.start({}); const b = srv.start({});
    const stopping = srv.stop();
    const [sa, sb] = await Promise.all([a, b, stopping]);
    assert.equal(sa.port, sb.port, "two concurrent starts share one bind");
    assert.equal(srv.isListening(), false, "stop() during start() closed the just-bound server");
    await assert.rejects(new Promise((resolve, reject) => {
      const s = net.connect(sa.port, "127.0.0.1"); s.once("connect", () => { s.destroy(); resolve(); }); s.once("error", reject);
    }), "nothing listens on the port any more");
    for (let i = 0; i < 5; i++) { const p = srv.start({}); await srv.stop(); await p; }
    assert.equal(srv.isListening(), false);
  });

  test("re-pairing prunes the superseded peer / remote id's received collection", () => {
    const state = createPeerSyncState({ dataDir: tmp("peer-rejoin") });
    // outgoing side: the same origin re-paired
    const r1 = state.addRemote({ url: "http://127.0.0.1:5001", token: TOKEN, label: "B", hostId: "p_hostB" });
    state.receive(r1, "B", [{ id: "x1", kind: "note", body: "old" }]);
    const r2 = state.addRemote({ url: "http://127.0.0.1:5001", token: TOKEN, label: "B", hostId: "p_hostB" });
    assert.notEqual(r1, r2);
    assert.deepEqual(state.view().received.map((r) => r.from), [], "old remote's snapshot pruned");
    // same host id at a new address
    state.receive(r2, "B", [{ id: "x2", kind: "note", body: "mid" }]);
    const r3 = state.addRemote({ url: "http://127.0.0.1:5002", token: TOKEN, label: "B", hostId: "p_hostB" });
    state.receive(r3, "B", [{ id: "x3", kind: "note", body: "new" }]);
    const r4 = state.addRemote({ url: "http://127.0.0.1:5003", token: TOKEN, label: "B", hostId: "p_hostB" });
    assert.deepEqual(state.view().remotes.map((r) => r.remoteId), [r4]);
    assert.equal(state.view().received.length, 0);

    // incoming side: the same client re-joins with a new invite
    const j1 = state.redeemInvite(state.createInvite().code, { label: "A", clientId: "p_clientA" });
    state.receive(j1.peerId, "A", [{ id: "y1", kind: "note", body: "old" }]);
    const j2 = state.redeemInvite(state.createInvite().code, { label: "A", clientId: "p_clientA" });
    const v = state.view();
    assert.deepEqual(v.peers.map((p) => p.peerId), [j2.peerId], "the superseded peer id is gone");
    assert.equal(v.received.some((r) => r.from === j1.peerId), false);
    assert.equal(state.verifyToken(j1.token), null, "the old token no longer works");
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// 2. Plugins v2 (R2-H3, R2-M10, R2-M11)
// ---------------------------------------------------------------------------------------------------------------------
describe("Plugins v2 transactional upgrades + sandbox", () => {
  const manifest = (version, extra = {}) => ({ id: "hello-panel", name: "Hello", version, type: "panel", entry: "index.html", permissions: [], ...extra });
  const entryText = (reg) => fs.readFileSync(path.join(reg.pluginsRoot, "hello-panel", "index.html"), "utf8");
  const leftovers = (reg) => fs.readdirSync(reg.pluginsRoot).filter((n) => n !== "hello-panel");

  test("a failing swap restores the working plugin intact", () => {
    const hooks = {};
    const reg = createPluginRegistry({ dataDir: tmp("plug-swap"), hooks });
    reg.installFromManifest(manifest("1.0.0"), { "index.html": "<p>v1</p>" });
    hooks.beforeSwap = () => { throw new Error("disk hiccup"); };
    assert.throws(() => reg.installFromManifest(manifest("2.0.0"), { "index.html": "<p>v2</p>" }), /disk hiccup/);
    assert.equal(entryText(reg), "<p>v1</p>");
    assert.equal(reg.get("hello-panel").manifest.version, "1.0.0");
    assert.deepEqual(leftovers(reg), [], "no backup / staging folder left behind");
    delete hooks.beforeSwap;
    reg.installFromManifest(manifest("2.0.0"), { "index.html": "<p>v2</p>" });
    assert.equal(entryText(reg), "<p>v2</p>");
    assert.deepEqual(leftovers(reg), [], "the backup is removed after a committed upgrade");
  });

  test("a failing registry write restores the working plugin and its record", () => {
    const dataDir = tmp("plug-reg");
    const reg = createPluginRegistry({ dataDir });
    reg.installFromManifest(manifest("1.0.0"), { "index.html": "<p>v1</p>" });
    const regFile = path.join(dataDir, "plugins.json");
    fs.rmSync(regFile); fs.mkdirSync(regFile); // the registry can no longer be written
    assert.throws(() => reg.installFromManifest(manifest("2.0.0"), { "index.html": "<p>v2</p>" }));
    assert.equal(entryText(reg), "<p>v1</p>");
    assert.equal(reg.get("hello-panel").manifest.version, "1.0.0");
    assert.equal(leftovers(reg).filter((n) => /\.bak-/.test(n)).length, 0);
  });

  test("a backup orphaned by a crash mid-swap is restored on the next start", () => {
    const dataDir = tmp("plug-crash");
    const reg = createPluginRegistry({ dataDir });
    reg.installFromManifest(manifest("1.0.0"), { "index.html": "<p>v1</p>" });
    fs.renameSync(path.join(reg.pluginsRoot, "hello-panel"), path.join(reg.pluginsRoot, "hello-panel.bak-123-1-1"));
    const again = createPluginRegistry({ dataDir });
    assert.equal(entryText(again), "<p>v1</p>");
  });

  test("oversized, .mjs and ES-module entries are refused at staging", () => {
    const reg = createPluginRegistry({ dataDir: tmp("plug-stage") });
    assert.throws(() => reg.installFromManifest(manifest("1.0.0"), { "index.html": `<p>${"x".repeat(PLUGIN_ENTRY_MAX_BYTES)}</p>` }), /larger than 512 KiB/);
    assert.throws(() => reg.installFromManifest(manifest("1.0.0", { entry: "main.mjs" }), { "main.mjs": "console.log(1)" }), /ES module/);
    assert.throws(() => reg.installFromManifest(manifest("1.0.0", { entry: "main.js" }), { "main.js": "import x from './x.js';\nx();" }), /ES module import/);
    assert.equal(reg.list().length, 0, "nothing was recorded");
    assert.equal(pluginEntryStagingError("main.js", { size: 10, text: "window.x = 1;" }), null);
    assert.equal(pluginEntryStagingError("index.htm", { size: 10 }), null);
    const ok = reg.installFromManifest(manifest("1.0.0", { entry: "main.js" }), { "main.js": "parent.postMessage({ type: 'x' }, '*');" });
    assert.equal(ok.manifest.entry, "main.js");
  });

  test("concurrent open() / close() leak zero `message` listeners", async () => {
    let listeners = 0;
    const target = { addEventListener: (t) => { if (t === "message") listeners++; }, removeEventListener: (t) => { if (t === "message") listeners--; } };
    const pending = [];
    const api = () => new Promise((resolve) => pending.push(() => resolve({ url: "/api/plugins/frame?id=hello-panel&t=abc" })));
    const mount = () => { const iframe = { contentWindow: {}, style: {}, addEventListener() {}, remove() {} }; return { set innerHTML(_v) {}, querySelector: () => iframe }; };
    const host = createPluginHost({ api, target });
    const plugin = { id: "hello-panel", enabled: true, approvedPermissions: ["notifications"], manifest: { name: "Hello" } };

    const a = host.open(plugin, mount()); const b = host.open(plugin, mount());
    pending.shift()(); pending.shift()();
    const [ra, rb] = await Promise.all([a, b]);
    assert.equal(ra.cancelled, true, "the stale open bailed out");
    assert.equal(rb.cancelled, undefined);
    assert.equal(listeners, 1, "exactly one live bridge");

    const c = host.open(plugin, mount());
    host.close("hello-panel");
    pending.shift()();
    assert.equal((await c).cancelled, true);
    assert.equal(listeners, 0, "close() during open() leaves no listener");

    const d = host.open(plugin, mount());
    host.closeAll();
    pending.shift()();
    await d;
    assert.equal(listeners, 0);
    assert.deepEqual(host.active(), []);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// 3. CLI auto-update (R2-H4, R2-M6)
// ---------------------------------------------------------------------------------------------------------------------
describe("CLI auto-update honesty", () => {
  const HELP = "Usage: claude [options]\n  -p, --print  print\n  --model <m>  model\n  --output-format <f>  fmt\n  --disallowedTools <l>  tools\n";

  test("a timed-out --help keeps the last good capability snapshot and fakes no breaking change", async () => {
    let version = "2.0.0"; let helpMode = "ok";
    const execImpl = async (file, args) => {
      if (args[0] === "--version") return { ok: true, stdout: version };
      if (helpMode === "timeout") return { ok: false, stdout: "", stderr: "", error: "Command failed: spawnSync ETIMEDOUT", timedOut: true };
      return { ok: true, stdout: HELP };
    };
    const w = createCliWatcher({ dataDir: tmp("cli-probe"), execImpl });
    const first = await w.probeCli("claude");
    assert.ok(first.capabilities.flags.includes("--print"));
    const good = JSON.stringify(w.status().claude.capabilities);

    version = "2.1.0"; helpMode = "timeout";
    const r = await w.probeCli("claude");
    assert.equal(r.diff, null, "no diff from an empty / timed-out --help");
    assert.equal(r.probeTimedOut, true);
    const st = w.status().claude;
    assert.equal(JSON.stringify(st.capabilities), good, "capabilities preserved");
    assert.notEqual(st.pendingDiff?.hasBreakingChange, true, "no false breaking-change warning");
    assert.equal(st.version, "2.1.0");
    assert.match(st.probeError, /timed out/);

    helpMode = "ok"; // the next probe retries --help even though the version is unchanged
    const healed = await w.probeCli("claude");
    assert.ok(healed.diff);
    assert.equal(w.status().claude.probeError, null);
  });

  test("the update lock covers install + verification + save, and only a verified new version is an upgrade", async () => {
    let version = "1.0.0"; let bump = true; let failVersionAfterInstall = false; let installed = false;
    let w = null; const lockSeen = [];
    const execImpl = async (file, args) => {
      if (file === "npm") { installed = true; if (bump) version = version === "1.0.0" ? "1.1.0" : version; return { ok: true, stdout: "" }; }
      if (args[0] === "--version") {
        if (installed) lockSeen.push(w.status().claude.updating);
        return failVersionAfterInstall && installed ? { ok: false, stdout: "", stderr: "not found" } : { ok: true, stdout: version };
      }
      return { ok: true, stdout: HELP };
    };
    w = createCliWatcher({ dataDir: tmp("cli-lock"), execImpl, resolveExePath: (id) => `/opt/npm/bin/${id}` });
    await w.probeCli("claude");

    const up = await w.updateCli("claude", { forceManual: true });
    assert.equal(up.ok, true);
    assert.equal(up.status, "updated");
    assert.equal(up.installExitOk, true);
    assert.equal(up.versionVerified, true);
    assert.ok(lockSeen.length && lockSeen.every(Boolean), "the per-CLI lock is held during post-install verification");
    assert.equal(w.status().claude.updating, false, "released afterwards");

    bump = false; lockSeen.length = 0;
    const same = await w.updateCli("claude", { forceManual: true });
    assert.equal(same.ok, false);
    assert.equal(same.status, "unchanged");
    assert.equal(same.installExitOk, true);
    assert.equal(same.versionVerified, false);

    failVersionAfterInstall = true;
    const unverified = await w.updateCli("claude", { forceManual: true });
    assert.equal(unverified.ok, false);
    assert.equal(unverified.status, "unverified");
    assert.equal(w.status().claude.updating, false);
  });

  test("autoUpdateTick() does not count an installer run that left the version unchanged", async () => {
    const execImpl = async (file, args) => {
      if (file === "npm") return { ok: true, stdout: "" };
      if (args[0] === "--version") return { ok: true, stdout: "3.0.0" };
      return { ok: true, stdout: HELP };
    };
    const fetchImpl = async () => ({ ok: true, text: async () => JSON.stringify({ version: "3.5.0" }) });
    const w = createCliWatcher({ dataDir: tmp("cli-tick"), execImpl, fetchImpl, autoUpdateEnabled: true, resolveExePath: (id) => `/opt/npm/bin/${id}` });
    const r = await w.autoUpdateTick({ activeWorkerClis: () => new Set() });
    assert.equal(r.ran, true);
    assert.deepEqual(r.updated, []);
    assert.equal(r.ok, false);
    assert.ok(r.failed.some((f) => f.status === "unchanged"));
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// 4. Remote Companion (R2-M1, R2-M2, R2-M3)
// ---------------------------------------------------------------------------------------------------------------------
describe("Remote Companion approvals", () => {
  const post = (port, p, token, body) => new Promise((resolve, reject) => {
    const data = JSON.stringify(body || {});
    const r = http.request({ host: "127.0.0.1", port, path: p, method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "content-length": Buffer.byteLength(data) } }, (res) => {
      let t = ""; res.on("data", (c) => { t += c; }); res.on("end", () => resolve({ status: res.statusCode, json: t ? JSON.parse(t) : null }));
    });
    r.on("error", reject); r.write(data); r.end();
  });

  test("an onApprove / onDeny that throws or refuses is surfaced and the ticket is marked failed", async () => {
    const dataDir = tmp("remote-fail");
    const devices = createDeviceTokenStore({ dataDir });
    const approvals = createCommandApprovalStore();
    const gw = createRemoteGatewayServer({
      deviceStore: devices, approvalStore: approvals,
      onApprove: () => { throw new Error("card already gone"); },
      onDeny: () => ({ ok: false, reason: "not_linked" }),
    });
    const { port } = await gw.start();
    try {
      const { token } = devices.issue({ label: "Phone" });
      const t1 = approvals.create({ command: "git", args: ["push"], cwd: "chat" });
      const ap = await post(port, `/remote/approve/${t1.id}`, token, { binding: t1.binding });
      assert.equal(ap.status, 502);
      assert.equal(ap.json.ok, false);
      assert.equal(ap.json.reason, "apply_failed");
      assert.equal(approvals.get(t1.id).status, "failed");
      assert.equal((await post(port, `/remote/approve/${t1.id}`, token, { binding: t1.binding })).status, 409, "a failed ticket is never re-decided");

      const t2 = approvals.create({ command: "rm", args: ["x"], cwd: "chat" });
      const dn = await post(port, `/remote/deny/${t2.id}`, token, { binding: t2.binding });
      assert.equal(dn.status, 502);
      assert.equal(approvals.get(t2.id).status, "failed");
    } finally { await gw.stop(); }
  });

  test("tickets are pruned: stale pending expire and settled tickets stay bounded", () => {
    let t = 1_000_000;
    const store = createCommandApprovalStore({ now: () => t });
    for (let i = 0; i < 150; i++) {
      const k = store.create({ command: "c", args: [String(i)], cwd: "chat" });
      store.decide(k.id, { decision: "deny", deviceId: "d1", binding: k.binding });
      t += 1;
    }
    assert.ok(store.size() <= MAX_TERMINAL_TICKETS, `kept ${store.size()}`);
    const stale = store.create({ command: "c", args: ["stale"], cwd: "chat", ttlMs: 1000 });
    t += 5000;
    assert.deepEqual(store.listPending(), []);
    const s = store.get(stale.id);
    assert.ok(!s || s.status === "expired", "a stale pending ticket expires (or is pruned)");
    assert.ok(store.size() <= MAX_TERMINAL_TICKETS);
  });

  test("polls coalesce lastSeenAt writes and reuse the already-verified device", () => {
    let t = 10_000_000;
    const dataDir = tmp("remote-seen");
    const devices = createDeviceTokenStore({ dataDir, now: () => t });
    const { token } = devices.issue({ label: "Phone" });
    const onDisk = () => JSON.parse(fs.readFileSync(path.join(dataDir, "remote_devices.json"), "utf8")).devices[0].lastSeenAt;
    devices.verify(token);
    const first = onDisk();
    assert.equal(first, t, "first sighting is saved");
    for (let i = 0; i < 20; i++) { t += 1000; devices.verify(token); }
    assert.equal(onDisk(), first, "20 polls inside the window wrote nothing");
    t += DEVICE_LAST_SEEN_SAVE_MS;
    devices.verify(token);
    assert.equal(onDisk(), t, "saved once lastSeenAt advanced >= DEVICE_LAST_SEEN_SAVE_MS");
    t += 500; devices.verify(token);
    assert.equal(devices.flush(), true);
    assert.equal(onDisk(), t, "flush() persists the coalesced bump");

    const device = devices.verify(token);
    const noVerify = { verify: () => { throw new Error("must not re-verify"); } };
    const r = handleRemoteApprovals({ devices: noVerify, approvals: createCommandApprovalStore(), device });
    assert.equal(r.status, 200);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// 5. Account pool (R2-M7, R2-M8, R2-M9)
// ---------------------------------------------------------------------------------------------------------------------
describe("Account pool usage", () => {
  test("null / undefined / blank / boolean usage stays unknown; numbers clamp", () => {
    for (const v of [null, undefined, "", "   ", true, false, "abc", {}, []]) assert.equal(finitePct(v), null, JSON.stringify(v));
    assert.equal(finitePct(0), 0);
    assert.equal(finitePct("42"), 42);
    assert.equal(finitePct(150), 100);
    assert.equal(finitePct(-3), 0);
    const agg = combineMachineQuotas([{ machineId: "m_aaaa", updatedAt: Date.now(), providers: { claude: { weeklyPct: null, fiveHourPct: "" } } }]);
    assert.equal(agg.claude.maxWeeklyPct, null, "unknown usage never shows as 0 %");
    assert.equal(agg.claude.maxFiveHourPct, null);
  });

  test("one freshness window, and an older snapshot never overwrites a newer one", () => {
    assert.equal(MACHINE_STALE_MS, DEFAULT_USAGE_FRESHNESS_MS);
    const t = 50_000_000;
    const fresh = combineMachineQuotas([{ machineId: "m_aaaa", updatedAt: t - (DEFAULT_USAGE_FRESHNESS_MS - 1000), providers: { claude: { weeklyPct: 10 } } }], { now: () => t });
    assert.equal(fresh.claude.freshCount, 1, "the default staleness equals the shared window");
    const ms = createMachineQuotaStore({ dataDir: tmp("acct-snap"), now: () => t });
    ms.upsert({ machineId: "m_other1", updatedAt: t - 1000, providers: { claude: { weeklyPct: 70 } } });
    const older = ms.upsert({ machineId: "m_other1", updatedAt: t - 60_000, providers: { claude: { weeklyPct: 5 } } });
    assert.equal(older.ignoredOlder, true);
    assert.equal(ms.list()[0].providers.claude.weeklyPct, 70, "newer snapshot kept");
    ms.upsert({ machineId: "m_other1", updatedAt: t - 10, providers: { claude: { weeklyPct: 80 } } });
    assert.equal(ms.list()[0].providers.claude.weeklyPct, 80, "a newer snapshot still replaces");
  });

  test("removing an account clears its in-memory usage", () => {
    const store = createAccountStore({ dataDir: tmp("acct-rm") });
    const cfg = tmp("acct-cfg");
    const a = store.add({ provider: "claude", label: "Work", configDir: cfg });
    store.noteUsage(a.id, { weeklyPct: 30, limited: true });
    assert.ok(store.usage()[a.id]);
    assert.equal(store.remove(a.id), true);
    assert.equal(store.usage()[a.id], undefined);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// 6. Chat import (R2-H5, R2-M12..R2-M16)
// ---------------------------------------------------------------------------------------------------------------------
describe("Chat import determinism + bounds", () => {
  const claudeLines = (sid, text, at) => [
    JSON.stringify({ type: "user", sessionId: sid, cwd: "/w", timestamp: new Date(at).toISOString(), message: { role: "user", content: text } }),
    JSON.stringify({ type: "assistant", sessionId: sid, timestamp: new Date(at + 1000).toISOString(), message: { role: "assistant", content: [{ type: "text", text: `re: ${text}` }] } }),
  ].join("\n") + "\n";

  test("a duplicate id across folders loads exactly the newest-mtime transcript the listing showed", async () => {
    const sid = "0f0e0d0c-1111-2222-3333-444455556666";
    const r1 = tmp("ci-dup-a"); const r2 = tmp("ci-dup-b");
    const older = write(path.join(r1, "proj", `${sid}.jsonl`), claudeLines(sid, "older copy", Date.UTC(2026, 0, 1)));
    const newer = write(path.join(r2, "proj", `${sid}.jsonl`), claudeLines(sid, "newer copy", Date.UTC(2026, 0, 2)));
    setMtime(older, Date.UTC(2026, 0, 1)); setMtime(newer, Date.UTC(2026, 0, 5));
    const roots = { claude: [r1, r2] }; // enumeration order would pick r1 (the older one) first
    const scan = await scanImportableChats({ roots, sources: ["claude"] });
    const listed = scan.chats.filter((c) => c.id === sid);
    assert.equal(listed.length, 1);
    const chat = await loadChat({ source: "claude", id: sid, roots });
    assert.match(chat.messages.find((m) => m.role === "user").text, /newer copy/);
    assert.equal(chat.updatedAt, listed[0].updatedAt, "the loaded chat is the listed one");
    const explicit = await loadChat({ source: "claude", id: sid, roots, file: older });
    assert.match(explicit.messages.find((m) => m.role === "user").text, /older copy/, "an explicit candidate file wins");
    // tie on mtime -> deterministic path tie-break, identical for any input order
    const a = { file: "B:/x/z.jsonl", mtime: 5 }; const b = { file: "A:/x/z.jsonl", mtime: 5 };
    assert.equal(selectCanonicalCandidate([a, b]), b);
    assert.equal(selectCanonicalCandidate([b, a]), b);
    assert.ok(compareCandidates({ file: "z", mtime: 9 }, { file: "a", mtime: 1 }) < 0, "newest first");
  });

  test("a single-record JSONL transcript imports its one record", async () => {
    const one = parseFlexibleTranscript("{\"role\":\"user\",\"content\":\"just one line\"}\n", "solo");
    assert.equal(one.messages.length, 1);
    assert.equal(one.messages[0].text, "just one line");
    const doc = parseFlexibleTranscript(JSON.stringify({ title: "Doc", messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "yo" }] }), "doc");
    assert.equal(doc.messages.length, 2);
    assert.equal(doc.customTitle, "Doc");
    const root = tmp("ci-one");
    const f = write(path.join(root, "chats", "session-one.jsonl"), "{\"role\":\"user\",\"content\":\"from a file\"}");
    const parsed = await parseChatFile({ source: "qwen", root, file: f, stem: "session-one" });
    assert.equal(parsed.messages.length, 1);
    assert.equal(parsed.messages[0].text, "from a file");
    const docFile = write(path.join(root, "chats", "session-doc.json"), JSON.stringify({ messages: [{ role: "user", content: "a" }, { role: "assistant", content: "b" }] }, null, 2));
    assert.equal((await parseChatFile({ source: "qwen", root, file: docFile, stem: "session-doc" })).messages.length, 2);
    const multi = write(path.join(root, "chats", "session-multi.jsonl"), "{\"role\":\"user\",\"content\":\"q1\"}\n{\"role\":\"assistant\",\"content\":\"a1\"}\n");
    assert.equal((await parseChatFile({ source: "qwen", root, file: multi, stem: "session-multi" })).messages.length, 2);
  });

  test("an updated OpenCode part file invalidates the cached listing", async () => {
    const root = tmp("ci-oc");
    const storage = path.join(root, "storage");
    const sid = "ses_abc123";
    const sess = write(path.join(storage, "session", "proj1", `${sid}.json`), JSON.stringify({ id: sid, title: "OC chat", directory: "/w", time: { created: 1 } }));
    write(path.join(storage, "message", sid, "msg_1.json"), JSON.stringify({ id: "msg_1", role: "user", time: { created: 1000 } }));
    write(path.join(storage, "part", sid, "msg_1", "prt_1.json"), JSON.stringify({ type: "text", text: "first question" }));
    const roots = { opencode: [root] };
    const count = async () => (await scanImportableChats({ roots, sources: ["opencode"] })).chats.find((c) => c.source === "opencode")?.messageCount;
    assert.equal(await count(), 1);
    const before = openCodeSiblingFingerprint(sess);
    write(path.join(storage, "message", sid, "msg_2.json"), JSON.stringify({ id: "msg_2", role: "assistant", time: { created: 2000 } }));
    const part = write(path.join(storage, "part", sid, "msg_2", "prt_2.json"), JSON.stringify({ type: "text", text: "the answer" }));
    setMtime(part, Date.now() + 5000);
    assert.notEqual(openCodeSiblingFingerprint(sess), before);
    assert.equal(await count(), 2, "the session file itself did not change, but the cache was invalidated");
    const fp = openCodeSiblingFingerprint(sess);
    setMtime(part, Date.now() + 60_000); // only a part's mtime moves
    assert.notEqual(openCodeSiblingFingerprint(sess), fp);
  });

  test("pasted images held in RAM share one aggregate cap", () => {
    const b64 = "A".repeat(4 * 1024 * 1024); // 4 MiB of base64 per image
    const lines = [];
    for (let i = 0; i < 12; i++) lines.push({ type: "user", timestamp: new Date(1000 + i).toISOString(), message: { role: "user", content: [{ type: "image", source: { type: "base64", data: b64 } }, { type: "text", text: `pic ${i}` }] } });
    const r = parseClaudeSession(lines, "img-session", { attachmentsDir: tmp("ci-img") });
    assert.ok(r.imagesOverBudget >= Math.ceil((12 * b64.length - PENDING_IMAGE_RAM_MAX) / b64.length), `over budget: ${r.imagesOverBudget}`);
    assert.ok(PENDING_IMAGE_RAM_MAX <= 32 * 1024 * 1024);
    assert.equal(r.messages.filter((m) => m.role === "user").length, 12, "every turn is still imported (placeholders past the cap)");
  });

  test("autoImportChats() surfaces a failed final save instead of reporting imported: N", async () => {
    const root = tmp("ci-auto");
    const sid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    write(path.join(root, "proj", `${sid}.jsonl`), claudeLines(sid, "import me", Date.UTC(2026, 1, 1)));
    const threads = [];
    const store = {
      dataDir: null, state: { projects: [] },
      findThreadByImportedKey: () => null,
      importThread: (t) => { threads.push(t); return { thread: { id: "t1" }, created: true }; },
      save: () => { throw new Error("disk full"); },
    };
    const r = await autoImportChats(store, { claude: root });
    assert.equal(threads.length, 1);
    assert.equal(r.ok, false);
    assert.equal(r.imported, 0, "never reported as imported");
    assert.equal(r.unsaved, 1);
    assert.match(r.saveError, /disk full/);
    const okStore = { ...store, save: () => {} };
    const r2 = await autoImportChats(okStore, { claude: root });
    assert.equal(r2.ok, true);
    assert.equal(r2.imported, 1);
  });
});
