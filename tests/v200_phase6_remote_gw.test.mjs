import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  REMOTE_ROUTE_ALLOWLIST,
  isRouteAllowed,
  isAllowedHost,
  isAllowedOrigin,
  isAllowedFetchSite,
  createPairingManager,
  createDeviceTokenStore,
  createCommandApprovalStore,
  createAuditLogger,
  handleRemotePair,
  handleRemoteApprovals,
  createRemoteGatewayServer,
  detectLanAddresses,
  REMOTE_GATEWAY_CSP,
} from "../server/remote_gateway.mjs";
import http from "node:http";

function fakeClock(start = 1_700_000_000_000) {
  let t = start;
  const now = () => t;
  now.advance = (ms) => { t += ms; };
  return now;
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "hmd-remote-gw-"));
}

test("allowlist is frozen and has exactly the 9 spec routes", () => {
  assert.ok(Object.isFrozen(REMOTE_ROUTE_ALLOWLIST));
  assert.equal(REMOTE_ROUTE_ALLOWLIST.length, 9);
  assert.throws(() => { REMOTE_ROUTE_ALLOWLIST.push({ method: "GET", pattern: "/api/state" }); });
});

test("isRouteAllowed allows the 9 allowlisted routes", () => {
  assert.ok(isRouteAllowed("POST", "/remote/pair"));
  assert.ok(isRouteAllowed("GET", "/remote/status"));
  assert.ok(isRouteAllowed("GET", "/remote/bees"));
  assert.ok(isRouteAllowed("GET", "/remote/diffs?since=5"));
  assert.ok(isRouteAllowed("GET", "/remote/approvals"));
  assert.ok(isRouteAllowed("POST", "/remote/approve/t-1"));
  assert.ok(isRouteAllowed("POST", "/remote/deny/t-1"));
  assert.ok(isRouteAllowed("POST", "/remote/answer/abc_123"));
  assert.ok(isRouteAllowed("POST", "/remote/stop/bee-7"));
  assert.ok(isRouteAllowed("get", "//remote//status/"));
  assert.deepEqual(REMOTE_ROUTE_ALLOWLIST.map((r) => `${r.method} ${r.pattern}`), [
    "POST /remote/pair", "GET /remote/status", "GET /remote/bees", "GET /remote/diffs", "GET /remote/approvals",
    "POST /remote/approve/:id", "POST /remote/deny/:id", "POST /remote/answer/:id", "POST /remote/stop/:id",
  ]);
});

test("isRouteAllowed denies everything else", () => {
  for (const p of [
    "/api/state", "/api/vault", "/api/terminal", "/api/backup/export", "/api/v2/previews/start",
    "/remote/../api/state", "/remote/%2e%2e/api/state", "/remote\\..\\api",
    "/remote/unknown", "/remote/approve/a/b", "/remote/approve/../x", "/remote/choices", "/remote/prompts",
    "/remote/approvals/t-1/decide", "/remote/approve/", "", "remote/status",
  ]) {
    assert.equal(isRouteAllowed("GET", p), false, p);
    assert.equal(isRouteAllowed("POST", p), false, p);
  }
  assert.equal(isRouteAllowed("POST", "/remote/status"), false);
  assert.equal(isRouteAllowed("GET", "/remote/approve/t-1"), false);
  assert.equal(isRouteAllowed("DELETE", "/remote/bees"), false);
  assert.equal(isRouteAllowed("GET", "/remote/pair"), false);
  assert.equal(isRouteAllowed("POST", "/remote/approvals"), false);
  for (const p of ["/remote/pair/pin", "/remote/pair/x", "/remote/approvals/t-1", "/remote/devices", "/remote/approvals/../pair"]) {
    assert.equal(isRouteAllowed("GET", p), false, p);
    assert.equal(isRouteAllowed("POST", p), false, p);
  }
  assert.equal(isRouteAllowed(undefined, "/remote/bees"), false);
});

test("isAllowedHost / isAllowedOrigin reject foreign, missing and wildcard values", () => {
  const hosts = ["100.64.0.10:7420", "*"];
  assert.ok(isAllowedHost("100.64.0.10:7420", hosts));
  assert.ok(isAllowedHost("100.64.0.10:7420".toUpperCase(), hosts));
  assert.equal(isAllowedHost("evil.example:7420", hosts), false);
  assert.equal(isAllowedHost("100.64.0.10:9999", hosts), false);
  assert.equal(isAllowedHost(undefined, hosts), false);
  assert.equal(isAllowedHost("", hosts), false);
  assert.equal(isAllowedHost("*", hosts), false);
  assert.equal(isAllowedHost("anything", ["*"]), false);

  const origins = ["http://100.64.0.10:7420"];
  assert.ok(isAllowedOrigin("http://100.64.0.10:7420", origins));
  assert.equal(isAllowedOrigin("https://100.64.0.10:7420", origins), false);
  assert.equal(isAllowedOrigin("http://evil.example", origins), false);
  assert.equal(isAllowedOrigin("null", origins), false);
  assert.equal(isAllowedOrigin(undefined, origins), false);
  assert.equal(isAllowedOrigin("*", ["*"]), false);
  assert.equal(isAllowedOrigin("http://100.64.0.10:7420/x", origins), false);
  assert.equal(isAllowedOrigin("http://u:p@100.64.0.10:7420", origins), false);

  assert.ok(isAllowedFetchSite(undefined));
  assert.ok(isAllowedFetchSite("same-origin"));
  assert.equal(isAllowedFetchSite("cross-site"), false);
  assert.equal(isAllowedFetchSite("same-site"), false);
});

test("pairing PIN: valid once, burned on use", () => {
  const now = fakeClock();
  const pm = createPairingManager({ now });
  const { pin, expiresAt } = pm.issuePin();
  assert.match(pin, /^\d{6}$/);
  assert.equal(expiresAt, now() + 5 * 60 * 1000);
  assert.deepEqual(pm.verifyPin(pin, { clientIp: "10.0.0.2" }), { ok: true });
  const again = pm.verifyPin(pin, { clientIp: "10.0.0.2" });
  assert.equal(again.ok, false);
  assert.equal(again.reason, "no_active_pin");
});

test("pairing PIN: wrong attempts lock out on the 6th", () => {
  const now = fakeClock();
  const pm = createPairingManager({ now });
  const { pin } = pm.issuePin();
  const wrong = pin === "000000" ? "000001" : "000000";
  for (let i = 0; i < 5; i++) {
    const r = pm.verifyPin(wrong, { clientIp: "10.0.0.9" });
    assert.deepEqual(r, { ok: false, reason: "bad_pin" });
  }
  const sixth = pm.verifyPin(pin, { clientIp: "10.0.0.9" });
  assert.equal(sixth.ok, false);
  assert.equal(sixth.reason, "locked_out");
  assert.ok(sixth.retryAfterMs > 0 && sixth.retryAfterMs <= 10 * 60 * 1000);
  // Another IP is unaffected and the PIN still works there.
  assert.deepEqual(pm.verifyPin(pin, { clientIp: "10.0.0.3" }), { ok: true });
  // Lockout expires after the window.
  now.advance(10 * 60 * 1000 + 1);
  assert.equal(pm.verifyPin("123456", { clientIp: "10.0.0.9" }).reason, "no_active_pin");
});

test("pairing PIN: expired PIN rejected", () => {
  const now = fakeClock();
  const pm = createPairingManager({ now });
  const { pin } = pm.issuePin();
  now.advance(5 * 60 * 1000);
  assert.deepEqual(pm.verifyPin(pin), { ok: false, reason: "expired" });
  assert.equal(pm.verifyPin(pin).reason, "no_active_pin");
});

test("pairing PIN: global failure ceiling burns the PIN against IP rotation", () => {
  const now = fakeClock();
  const pm = createPairingManager({ now });
  const { pin } = pm.issuePin();
  const wrong = pin === "000000" ? "000001" : "000000";
  for (let i = 0; i < 20; i++) pm.verifyPin(wrong, { clientIp: `10.1.0.${i}` });
  assert.equal(pm.verifyPin(pin, { clientIp: "10.2.0.1" }).reason, "no_active_pin");
});

test("device tokens: only hashes on disk, verify, revoke, reload", () => {
  const dir = tmpDir();
  const now = fakeClock();
  const store = createDeviceTokenStore({ dataDir: dir, now });
  const { deviceId, token, record } = store.issue({ label: "Phone" });
  assert.equal(Buffer.from(token, "base64url").length, 32);
  assert.equal(record.tokenHash, undefined);
  assert.deepEqual(record.scopes, ["read", "approve"]);

  const raw = fs.readFileSync(path.join(dir, "remote_devices.json"), "utf8");
  assert.equal(raw.includes(token), false);
  assert.equal(raw.includes(Buffer.from(token, "base64url").toString("hex")), false);
  assert.match(raw, /"tokenHash": "[0-9a-f]{64}"/);

  now.advance(1000);
  const v = store.verify(token);
  assert.equal(v.deviceId, deviceId);
  assert.equal(v.lastSeenAt, now());
  assert.equal(store.verify(token + "x"), null);
  assert.equal(store.verify(""), null);
  assert.equal(store.verify(undefined), null);

  const second = store.issue({ label: "Tablet", scopes: ["read", "admin"] });
  assert.deepEqual(second.record.scopes, ["read"]);

  const reloaded = createDeviceTokenStore({ dataDir: dir, now });
  assert.equal(reloaded.verify(token).deviceId, deviceId);
  assert.equal(reloaded.list().length, 2);

  assert.equal(reloaded.revoke(deviceId), true);
  assert.equal(reloaded.verify(token), null);
  assert.equal(reloaded.verify(second.token).deviceId, second.deviceId);
  assert.equal(createDeviceTokenStore({ dataDir: dir, now }).verify(token), null);

  assert.equal(reloaded.revokeAll(), 1);
  assert.equal(reloaded.verify(second.token), null);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("device tokens: corrupt file fails closed", () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, "remote_devices.json"), "{not json");
  const store = createDeviceTokenStore({ dataDir: dir });
  assert.deepEqual(store.list(), []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("command approvals: binding, single-use decide, exact consume, expiry", () => {
  const now = fakeClock();
  const store = createCommandApprovalStore({ now });
  const spec = { command: "npm", args: ["test"], cwd: "/work/repo" };
  const t = store.create({ ...spec, reason: "run tests" });
  assert.equal(t.status, "pending");
  assert.equal(t.singleUse, true);
  assert.match(t.binding, /^[0-9a-f]{64}$/);
  assert.equal(store.listPending().length, 1);

  const other = store.create({ command: "rm", args: ["-rf", "."], cwd: "/work/repo" });
  // Approving ticket A with ticket B's binding fails.
  assert.deepEqual(store.decide(t.id, { decision: "approve", deviceId: "d1", binding: other.binding }),
    { ok: false, reason: "binding_mismatch" });
  assert.deepEqual(store.decide(t.id, { decision: "approve", deviceId: "d1", binding: "x" }),
    { ok: false, reason: "binding_mismatch" });

  const ok = store.decide(t.id, { decision: "approve", deviceId: "d1", binding: t.binding });
  assert.equal(ok.ok, true);
  assert.equal(ok.ticket.status, "approved");
  assert.deepEqual(store.decide(t.id, { decision: "approve", deviceId: "d1", binding: t.binding }),
    { ok: false, reason: "already_decided" });

  assert.equal(store.consume(t.id, { ...spec, args: ["test", "--", "--evil"] }).reason, "binding_mismatch");
  assert.equal(store.consume(t.id, { ...spec, cwd: "/elsewhere" }).reason, "binding_mismatch");
  assert.equal(store.consume(t.id, { ...spec, command: "npx" }).reason, "binding_mismatch");
  assert.equal(store.consume(other.id, { command: "rm", args: ["-rf", "."], cwd: "/work/repo" }).reason, "not_approved");
  assert.equal(store.consume(t.id, spec).ok, true);
  assert.equal(store.consume(t.id, spec).reason, "already_consumed");

  const denied = store.create(spec);
  assert.equal(store.decide(denied.id, { decision: "deny", deviceId: "d1", binding: denied.binding }).ticket.status, "denied");
  assert.equal(store.consume(denied.id, spec).reason, "not_approved");

  const late = store.create({ ...spec, ttlMs: 1000 });
  now.advance(1000);
  assert.deepEqual(store.decide(late.id, { decision: "approve", deviceId: "d1", binding: late.binding }),
    { ok: false, reason: "expired" });

  const lateConsume = store.create({ ...spec, ttlMs: 1000 });
  assert.equal(store.decide(lateConsume.id, { decision: "approve", deviceId: "d1", binding: lateConsume.binding }).ok, true);
  now.advance(1000);
  assert.equal(store.consume(lateConsume.id, spec).reason, "expired");

  assert.equal(store.decide("nope", { decision: "approve", deviceId: "d1", binding: t.binding }).reason, "not_found");
  assert.ok(Object.isFrozen(t) && Object.isFrozen(t.args));
});

test("audit logger writes JSONL and strips secrets", () => {
  const dir = tmpDir();
  const logPath = path.join(dir, "remote_audit.jsonl");
  const now = fakeClock();
  const log = createAuditLogger(logPath, { now });
  log.log("pairing_attempt", { clientIp: "10.0.0.2", pin: "123456", ok: false });
  log.log("request", {
    method: "GET", path: "/remote/status", token: "abc", Authorization: "Bearer abc",
    nested: { password: "p", secret: "s", keep: 1 }, at: "forged",
  });
  const lines = fs.readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].event, "pairing_attempt");
  assert.equal(lines[0].at, new Date(now()).toISOString());
  assert.equal(lines[0].clientIp, "10.0.0.2");
  assert.equal("pin" in lines[0], false);
  assert.equal(lines[1].at, new Date(now()).toISOString());
  assert.deepEqual(lines[1].nested, { keep: 1 });
  const raw = fs.readFileSync(logPath, "utf8");
  for (const s of ["123456", "abc", "Bearer", "password", "secret", "authorization", "token"]) {
    assert.equal(raw.toLowerCase().includes(s.toLowerCase()), false, s);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

function pairFixture() {
  const dir = tmpDir();
  const now = fakeClock();
  const pairing = createPairingManager({ now });
  const devices = createDeviceTokenStore({ dataDir: dir, now });
  const approvals = createCommandApprovalStore({ now });
  const logPath = path.join(dir, "remote_audit.jsonl");
  const audit = createAuditLogger(logPath, { now });
  return { dir, now, pairing, devices, approvals, audit, logPath, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test("POST /remote/pair: valid PIN returns { ok, token, deviceId }, single-use, token never logged", () => {
  const f = pairFixture();
  const { pin } = f.pairing.issuePin();
  const r = handleRemotePair({ ...f, body: { pin }, clientIp: "10.0.0.2", headers: { "sec-fetch-site": "same-origin" } });
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.body).sort(), ["deviceId", "ok", "token"]);
  assert.equal(r.body.ok, true);
  assert.equal(Buffer.from(r.body.token, "base64url").length, 32);
  assert.equal(f.devices.verify(r.body.token).deviceId, r.body.deviceId);
  // Burned on use.
  const again = handleRemotePair({ ...f, body: { pin }, clientIp: "10.0.0.2" });
  assert.deepEqual(again, { status: 401, body: { ok: false, reason: "no_active_pin" } });
  const log = fs.readFileSync(f.logPath, "utf8");
  assert.equal(log.includes(r.body.token), false);
  assert.equal(log.includes(pin), false);
  assert.equal(fs.readFileSync(f.devices.file, "utf8").includes(r.body.token), false);
  f.cleanup();
});

test("POST /remote/pair: invalid PIN is 401 with no token; cross-site fetch is 403", () => {
  const f = pairFixture();
  const { pin } = f.pairing.issuePin();
  const wrong = pin === "000000" ? "000001" : "000000";
  for (const body of [{ pin: wrong }, { pin: "12" }, { pin: 123456 }, {}, null, "pin"]) {
    const r = handleRemotePair({ ...f, body, clientIp: `10.3.0.${Math.random()}` });
    assert.equal(r.status, 401);
    assert.equal(r.body.ok, false);
    assert.equal(r.body.reason, "bad_pin");
    assert.equal("token" in r.body, false);
  }
  const xs = handleRemotePair({ ...f, body: { pin }, clientIp: "10.0.0.4", headers: { "sec-fetch-site": "cross-site" } });
  assert.deepEqual(xs, { status: 403, body: { ok: false, reason: "forbidden" } });
  // The cross-site attempt did not burn the PIN.
  assert.equal(handleRemotePair({ ...f, body: { pin }, clientIp: "10.0.0.4" }).status, 200);
  assert.equal(f.devices.list().length, 1);
  f.cleanup();
});

test("POST /remote/pair: 5 bad PINs lock the IP out with 429; global ceiling burns the PIN", () => {
  const f = pairFixture();
  const { pin } = f.pairing.issuePin();
  const wrong = pin === "000000" ? "000001" : "000000";
  for (let i = 0; i < 5; i++) assert.equal(handleRemotePair({ ...f, body: { pin: wrong }, clientIp: "10.0.0.9" }).status, 401);
  const locked = handleRemotePair({ ...f, body: { pin }, clientIp: "10.0.0.9" });
  assert.equal(locked.status, 429);
  assert.equal(locked.body.ok, false);
  assert.equal(locked.body.reason, "locked_out");
  assert.ok(locked.body.retryAfterMs > 0);
  assert.equal("token" in locked.body, false);
  assert.equal(f.devices.list().length, 0);

  // IP rotation: 20 global failures burn the active PIN.
  const g = pairFixture();
  const { pin: pin2 } = g.pairing.issuePin();
  const wrong2 = pin2 === "000000" ? "000001" : "000000";
  for (let i = 0; i < 20; i++) handleRemotePair({ ...g, body: { pin: wrong2 }, clientIp: `10.1.0.${i}` });
  assert.deepEqual(handleRemotePair({ ...g, body: { pin: pin2 }, clientIp: "10.2.0.1" }), { status: 401, body: { ok: false, reason: "no_active_pin" } });
  assert.equal(g.devices.list().length, 0);
  f.cleanup();
  g.cleanup();
});

test("GET /remote/approvals: requires a valid Bearer token, lists pending tickets, excludes secrets", () => {
  const f = pairFixture();
  const { pin } = f.pairing.issuePin();
  const { token, deviceId } = handleRemotePair({ ...f, body: { pin }, clientIp: "10.0.0.2" }).body;

  for (const headers of [{}, { authorization: "" }, { authorization: token }, { authorization: `Basic ${token}` },
    { authorization: `Bearer ${token}x` }, { authorization: "Bearer short" }]) {
    assert.deepEqual(handleRemoteApprovals({ ...f, headers }), { status: 401, body: { ok: false, reason: "unauthorized" } });
  }
  const auth = { authorization: `Bearer ${token}` };
  assert.deepEqual(handleRemoteApprovals({ ...f, headers: auth }), { status: 200, body: { ok: true, approvals: [] } });

  const t = f.approvals.create({ command: "npm", args: ["test"], cwd: "/work/repo", reason: "run tests" });
  const decided = f.approvals.create({ command: "ls", args: [], cwd: "/work/repo" });
  f.approvals.decide(decided.id, { decision: "deny", deviceId, binding: decided.binding });
  f.approvals.create({ command: "old", args: [], cwd: "/work/repo", ttlMs: 10 });
  f.now.advance(10);

  const r = handleRemoteApprovals({ ...f, headers: { Authorization: `Bearer ${token}` } });
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.deepEqual(r.body.approvals, [{ id: t.id, command: "npm", args: ["test"], cwd: "/work/repo", binding: t.binding, expiresAt: t.expiresAt }]);
  const text = JSON.stringify(r.body);
  assert.equal(text.includes(token), false);
  for (const k of ["token", "tokenHash", "pin", "deviceId", "decidedBy", "scopes"]) assert.equal(text.includes(`"${k}"`), false, k);

  // Revoked or read-only devices cannot list approvals.
  const readOnly = f.devices.issue({ label: "Viewer", scopes: ["read"] });
  assert.deepEqual(handleRemoteApprovals({ ...f, headers: { authorization: `Bearer ${readOnly.token}` } }),
    { status: 403, body: { ok: false, reason: "insufficient_scope" } });
  f.devices.revoke(deviceId);
  assert.equal(handleRemoteApprovals({ ...f, headers: auth }).status, 401);
  f.cleanup();
});

// ---------------------------------------------------------------------------
// Beta.2-1: live standalone listener (real HTTP over loopback)
// ---------------------------------------------------------------------------

const WEB = (f) => fs.readFileSync(new URL(`../web/${f}`, import.meta.url), "utf8");

/** Raw request via node:http so the test controls Host / Origin / Sec-Fetch-Site exactly (fetch adds its own). */
function req(port, method, p, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
    const r = http.request({
      host: "127.0.0.1", port, method, path: p, agent: false,
      headers: { host: `127.0.0.1:${port}`, connection: "close", ...(data ? { "content-type": "application/json", "content-length": data.length } : {}), ...headers },
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null; try { json = JSON.parse(text); } catch { /* non-JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    r.on("error", reject);
    if (data) r.write(data);
    r.end();
  });
}

test("detectLanAddresses returns non-internal IPv4 literals only", () => {
  const fake = {
    "Wi-Fi": [{ family: "IPv4", address: "192.168.1.20", internal: false }, { family: "IPv6", address: "fe80::1", internal: false }],
    lo: [{ family: "IPv4", address: "127.0.0.1", internal: true }],
    eth9: [{ family: 4, address: "10.0.0.5", internal: false }, { family: "IPv4", address: "169.254.3.3", internal: false }],
  };
  assert.deepEqual(detectLanAddresses(fake), ["192.168.1.20", "10.0.0.5"]);
  for (const a of detectLanAddresses()) assert.match(a, /^\d{1,3}(\.\d{1,3}){3}$/);
  assert.deepEqual(detectLanAddresses({}), []);
});

test("listener: off until start(), companion shell + 9 routes only, exact-binding approve, clean stop", async () => {
  const f = pairFixture();
  let approved = null;
  const gw = createRemoteGatewayServer({
    pinManager: f.pairing, deviceStore: f.devices, approvalStore: f.approvals, auditLog: f.audit,
    stateProvider: { status: () => ({ running: true, summary: "1 bee working", token: "LEAK" }), bees: async () => [{ id: "b1", name: "Bee 1", state: "working", task: "lint" }] },
    onApprove: (t, { deviceId }) => { approved = { id: t.id, deviceId }; },
  });
  try {
    // ---- never starts automatically
    assert.equal(gw.isListening(), false);
    assert.equal(gw.server, null);
    assert.deepEqual(gw.status(), { enabled: false, host: null, port: null, url: null, lanUrls: [] });

    const st = await gw.start();
    assert.equal(st.enabled, true);
    assert.equal(st.host, "127.0.0.1", "loopback by default");
    assert.equal(st.lan, false);
    assert.deepEqual(st.lanUrls, []);
    assert.equal(st.url, `http://127.0.0.1:${st.port}/`);
    assert.deepEqual(await gw.start(), st, "start() is idempotent");
    const port = st.port;

    // ---- companion HTML / JS with strict headers
    const html = WEB("remote_companion.html");
    const metaCsp = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)[1];
    assert.equal(REMOTE_GATEWAY_CSP, metaCsp);
    for (const p of ["/", "/remote/companion"]) {
      const r = await req(port, "GET", p);
      assert.equal(r.status, 200, p);
      assert.equal(r.headers["content-type"], "text/html; charset=utf-8");
      assert.equal(r.headers["content-security-policy"], metaCsp);
      assert.equal(r.headers["x-content-type-options"], "nosniff");
      assert.equal(r.headers["cache-control"], "no-store");
      assert.equal(r.headers["referrer-policy"], "no-referrer");
      assert.equal(Number(r.headers["content-length"]), Buffer.byteLength(html));
      assert.equal(r.text, html);
    }
    for (const p of ["/remote_companion.js", "/remote/remote_companion.js"]) {
      const r = await req(port, "GET", p);
      assert.equal(r.status, 200, p);
      assert.equal(r.headers["content-type"], "text/javascript; charset=utf-8");
      assert.equal(r.headers["x-content-type-options"], "nosniff");
      assert.equal(r.headers["cache-control"], "no-store");
      assert.equal(r.text, WEB("remote_companion.js"));
    }

    // ---- everything else is 404 and never reaches the main backend
    for (const [m, p] of [["POST", "/api/v2/previews/start"], ["GET", "/api/state"], ["GET", "/api/v2/remote/status"], ["GET", "/../api/state"],
      ["GET", "/remote/%2e%2e/api/state"], ["GET", "/remote/devices"], ["GET", "/remote_companion.html"], ["POST", "/"], ["GET", "/remote/approve/x"], ["PUT", "/remote/pair"]]) {
      const r = await req(port, m, p, m === "POST" ? { body: { cmd: "calc" } } : {});
      assert.equal(r.status, 404, `${m} ${p}`);
      assert.deepEqual(r.json, { error: "not found" }, `${m} ${p}`);
      assert.equal(Number(r.headers["content-length"]), Buffer.byteLength(r.text));
    }

    // ---- DNS rebinding: foreign Host header rejected
    assert.equal((await req(port, "GET", "/", { headers: { host: `evil.example:${port}` } })).status, 403);

    // ---- authenticated routes need a Bearer token
    for (const [m, p] of [["GET", "/remote/status"], ["GET", "/remote/bees"], ["GET", "/remote/diffs"], ["GET", "/remote/approvals"], ["POST", "/remote/approve/t1"], ["POST", "/remote/stop/b1"]]) {
      const r = await req(port, m, p, m === "POST" ? { body: {} } : {});
      assert.equal(r.status, 401, `${m} ${p}`);
    }

    // ---- wrong PIN -> 401 x5, then 429 locked out (no token ever)
    const { pin } = f.pairing.issuePin();
    const wrong = pin === "000000" ? "000001" : "000000";
    for (let i = 0; i < 5; i++) {
      const r = await req(port, "POST", "/remote/pair", { body: { pin: wrong } });
      assert.equal(r.status, 401);
      assert.equal(r.json.reason, "bad_pin");
    }
    const locked = await req(port, "POST", "/remote/pair", { body: { pin } });
    assert.equal(locked.status, 429);
    assert.equal(locked.json.reason, "locked_out");
    assert.equal("token" in locked.json, false);

    // ---- cross-site pair attempt is 403 (fresh PIN; loopback is locked so use the store-level lockout reset via a new PIN on a new IP is impossible here)
    f.now.advance(10 * 60 * 1000 + 1);
    const { pin: pin2 } = f.pairing.issuePin();
    const xs = await req(port, "POST", "/remote/pair", { body: { pin: pin2 }, headers: { "sec-fetch-site": "cross-site", origin: "https://evil.example" } });
    assert.equal(xs.status, 403);
    const noOrigin = await req(port, "POST", "/remote/pair", { body: { pin: pin2 }, headers: { "sec-fetch-site": "same-origin" } });
    assert.equal(noOrigin.status, 403, "browser POST without Origin is rejected");

    // ---- body cap 16 KB
    const big = await req(port, "POST", "/remote/pair", { body: JSON.stringify({ pin: pin2, pad: "x".repeat(17 * 1024) }) });
    assert.equal(big.status, 413);

    // ---- valid PIN -> Bearer token (same-origin browser shape)
    const paired = await req(port, "POST", "/remote/pair", { body: { pin: pin2, label: "Phone <b>" }, headers: { "sec-fetch-site": "same-origin", origin: `http://127.0.0.1:${port}` } });
    assert.equal(paired.status, 200, paired.text);
    const { token, deviceId } = paired.json;
    assert.equal(Buffer.from(token, "base64url").length, 32);
    assert.equal(f.devices.list()[0].label, "Phone b");
    assert.equal((await req(port, "POST", "/remote/pair", { body: { pin: pin2 } })).status, 401, "PIN is single-use");
    const auth = { authorization: `Bearer ${token}` };

    const status = await req(port, "GET", "/remote/status", { headers: auth });
    assert.equal(status.status, 200);
    assert.deepEqual(status.json, { ok: true, running: true, summary: "1 bee working" }, "secret keys stripped from provider output");
    assert.deepEqual((await req(port, "GET", "/remote/bees", { headers: auth })).json, { ok: true, bees: [{ id: "b1", name: "Bee 1", state: "working", task: "lint" }] });
    assert.deepEqual((await req(port, "GET", "/remote/diffs", { headers: auth })).json, { ok: true, diffs: [] });
    assert.equal((await req(port, "GET", "/remote/status", { headers: { ...auth, "sec-fetch-site": "cross-site" } })).status, 403);

    // ---- approvals + exact binding
    const spec = { command: "npm", args: ["test"], cwd: "/work/repo" };
    const t = f.approvals.create(spec);
    const other = f.approvals.create({ command: "rm", args: ["-rf", "."], cwd: "/work/repo" });
    const list = await req(port, "GET", "/remote/approvals", { headers: auth });
    assert.equal(list.status, 200);
    assert.deepEqual(list.json.approvals.map((a) => a.id).sort(), [t.id, other.id].sort());
    assert.equal(list.text.includes(token), false);

    assert.equal((await req(port, "POST", `/remote/approve/${t.id}`, { headers: auth, body: {} })).json.reason, "binding_required");
    const mism = await req(port, "POST", `/remote/approve/${t.id}`, { headers: auth, body: { binding: other.binding } });
    assert.equal(mism.status, 409);
    assert.equal(mism.json.reason, "binding_mismatch");
    assert.equal(approved, null);
    const ok = await req(port, "POST", `/remote/approve/${t.id}`, { headers: auth, body: { binding: t.binding } });
    assert.equal(ok.status, 200, ok.text);
    assert.deepEqual(ok.json, { ok: true, id: t.id, status: "approved" });
    assert.deepEqual(approved, { id: t.id, deviceId });
    const reuse = await req(port, "POST", `/remote/approve/${t.id}`, { headers: auth, body: { binding: t.binding } });
    assert.equal(reuse.status, 409);
    assert.equal(reuse.json.reason, "already_decided");
    assert.equal(f.approvals.consume(t.id, spec).ok, true);

    const deny = await req(port, "POST", `/remote/deny/${other.id}`, { headers: auth, body: {} });
    assert.deepEqual(deny.json, { ok: true, id: other.id, status: "denied" });
    assert.equal((await req(port, "POST", "/remote/answer/c1", { headers: auth, body: { answer: "yes" } })).status, 501, "no handler wired");
    assert.equal((await req(port, "POST", "/remote/stop/b1", { headers: auth, body: {} })).status, 501);

    // ---- revoke -> immediate 401
    f.devices.revoke(deviceId);
    assert.equal((await req(port, "GET", "/remote/status", { headers: auth })).status, 401);

    // ---- audit has no secrets
    const log = fs.readFileSync(f.logPath, "utf8");
    for (const secret of [token, pin, pin2]) assert.equal(log.includes(secret), false);
    assert.match(log, /"event":"command_decision"/);
    assert.match(log, /"event":"denied"/);

    // ---- stop: closes cleanly, cancels the PIN, refuses connections
    const keepAlive = new http.Agent({ keepAlive: true });
    await new Promise((resolve) => http.get({ host: "127.0.0.1", port, path: "/", agent: keepAlive, headers: { host: `127.0.0.1:${port}` } }, (r) => { r.resume(); r.on("end", resolve); }));
    f.pairing.issuePin();
    await gw.stop();
    keepAlive.destroy();
    assert.equal(gw.isListening(), false);
    assert.equal(f.pairing.hasActivePin(), false, "stop() invalidates the PIN");
    assert.equal(gw.status().enabled, false);
    await assert.rejects(req(port, "GET", "/"));
    await gw.stop(); // idempotent
  } finally {
    await gw.stop();
    f.cleanup();
  }
});

test("listener: lan:true reports LAN URLs and accepts LAN Hosts; bad host/port rejected", async () => {
  // A real 0.0.0.0 bind can raise an OS firewall prompt, so this test binds loopback with lan:true and checks
  // the wildcard choice at source level instead.
  const src = fs.readFileSync(new URL("../server/remote_gateway.mjs", import.meta.url), "utf8");
  assert.match(src, /: lan === true \? "0\.0\.0\.0" : host;/);
  assert.match(src, /host = "127\.0\.0\.1",/);
  const f = pairFixture();
  const gw = createRemoteGatewayServer({ pinManager: f.pairing, deviceStore: f.devices, lanAddresses: () => ["192.0.2.10"] });
  try {
    await assert.rejects(gw.start({ host: "example.com" }), /IP address/);
    await assert.rejects(gw.start({ port: 70000 }), /port/);
    assert.equal(gw.isListening(), false);
    const st = await gw.start({ host: "127.0.0.1", lan: true });
    assert.equal(st.host, "127.0.0.1");
    assert.equal(st.lan, true);
    assert.equal(st.url, `http://127.0.0.1:${st.port}/`);
    assert.deepEqual(st.lanUrls, [`http://192.0.2.10:${st.port}/`]);
    assert.equal((await req(st.port, "GET", "/", { headers: { host: `192.0.2.10:${st.port}` } })).status, 200, "LAN Host accepted");
    assert.equal((await req(st.port, "GET", "/", { headers: { host: `192.0.2.99:${st.port}` } })).status, 403);
  } finally {
    await gw.stop();
    f.cleanup();
  }
});
