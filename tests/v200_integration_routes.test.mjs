// v2.0.0 Integration Pass 1 — /api/v2/* routes wired through server/index.mjs behind the existing auth wall.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { startServer } from "../server/index.mjs";
import { createV2Router } from "../server/v2_routes.mjs";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v2routes-"));
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ } });
let seq = 0;
const tmp = (name) => { const d = path.join(tmpRoot, `${name}-${++seq}`); fs.mkdirSync(d, { recursive: true }); return d; };

const quietOpts = (root, extra = {}) => ({
  port: 0,
  dataDir: path.join(root, "data"),
  swarmStatePath: path.join(root, "swarm.json"),
  homeDir: path.join(root, "home"),
  startScheduler: false,
  liveSyncOptions: false,
  workTimerOptions: false,
  updatePollMs: 0,
  requireAuth: true,
  discover: async () => ({ clis: {}, local: {}, providers: {} }),
  agyRunner: async () => ({ ok: false, providers: {}, buckets: {} }),
  telemetryPaths: Object.fromEntries(["claudeRl", "fableRl", "codexRl", "codexSessions", "ownClaudeRl", "ownFableRl"].map((k) => [k, path.join(root, "no-tel", k)])),
  hardwareOptions: { probe: async () => ({}), freemem: () => 32 * 1024 ** 3, gpuLiveProbe: async () => null },
  openLocal: async () => ({ ok: true }),
  ...extra,
});

function client(app) {
  return async (method, p, body, { auth = true } = {}) => {
    const headers = {};
    if (auth) headers["x-hivemind-token"] = app.accessToken;
    if (body !== undefined) headers["content-type"] = "application/json";
    const r = await fetch(`${app.url}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch { /* non-JSON */ }
    return { status: r.status, json, text };
  };
}

test("v2 router: no feature module is loaded until a route is called, and close() is safe on an idle router", async () => {
  const sent = [];
  const v2 = createV2Router({ dataDir: tmp("idle"), send: (_res, s, o) => sent.push([s, o]), readBody: async () => ({}) });
  assert.equal(await v2.handle({ method: "GET" }, {}, new URL("http://127.0.0.1/api/other")), false);
  assert.equal(await v2.handle({ method: "GET" }, {}, new URL("http://127.0.0.1/api/v2/nope")), false);
  await v2.close();
  assert.equal(sent.length, 0);
});

test("/api/v2/* is behind the token wall and every module round-trips through the real server", async () => {
  const root = tmp("srv");
  const app = await startServer(quietOpts(root));
  let closed = false;
  try {
    const api = client(app);

    // ---- auth wall (401 without the token; 403 for a cross-site Origin even with the token)
    for (const p of ["/api/v2/workflows", "/api/v2/plugins", "/api/v2/remote/status", "/api/v2/usage/ledger"]) {
      assert.equal((await api("GET", p, undefined, { auth: false })).status, 401, p);
    }
    const xs = await fetch(`${app.url}/api/v2/workflows`, { headers: { "x-hivemind-token": app.accessToken, origin: "https://evil.example" } });
    assert.equal(xs.status, 403);
    assert.equal((await api("GET", "/api/v2/does-not-exist")).status, 404);

    // ---- workflows: create + list + expand + delete
    const created = await api("POST", "/api/v2/workflows", { name: "Lint pass", inputs: [{ name: "target" }], steps: [{ prompt: "Lint {{target}}" }] });
    assert.equal(created.status, 201, created.text);
    const wfId = created.json.workflow.id;
    const listed = await api("GET", "/api/v2/workflows");
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.json.workflows.map((w) => w.id), [wfId]);
    const expanded = await api("POST", `/api/v2/workflows/${wfId}/expand`, { values: { target: "src" } });
    assert.equal(expanded.status, 200, expanded.text);
    assert.equal(expanded.json.steps[0].prompt, "Lint src");
    assert.equal((await api("POST", "/api/v2/workflows", { name: "bad", steps: [] })).status, 400);
    assert.equal((await api("DELETE", `/api/v2/workflows/${wfId}`)).status, 200);
    assert.deepEqual((await api("GET", "/api/v2/workflows")).json.workflows, []);
    assert.equal((await api("DELETE", `/api/v2/workflows/${wfId}`)).status, 404);

    // ---- usage ledger
    const ledger = await api("GET", "/api/v2/usage/ledger?since=0&provider=claude");
    assert.equal(ledger.status, 200, ledger.text);
    assert.ok(["json", "sqlite"].includes(ledger.json.storage));
    for (const k of ["byProject", "byProvider", "byModel", "byTask"]) assert.ok(Array.isArray(ledger.json[k]), k);
    assert.equal(ledger.json.total.events, 0);

    // ---- /batch preview never executes
    const bp = await api("POST", "/api/v2/batch/preview", { text: "/batch fix lint in {{target}} :: src/a.js, src/b.js, src/a.js" });
    assert.equal(bp.status, 200, bp.text);
    assert.equal(bp.json.executed, false);
    assert.equal(bp.json.total, 2);
    assert.equal(bp.json.items[0].task, "fix lint in src/a.js");
    assert.equal((await api("POST", "/api/v2/batch/preview", { text: "hello" })).status, 400);
    assert.equal((await api("POST", "/api/v2/batch/preview", { text: "/batch do {{target}} ::" })).status, 400);

    // ---- claims / notes / previews (empty + post)
    assert.deepEqual((await api("GET", "/api/v2/claims")).json.claims, []);
    assert.equal((await api("POST", "/api/v2/notes", { body: "heads up", projectId: "p1" })).status, 201);
    assert.equal((await api("GET", "/api/v2/notes")).json.notes.length, 1);
    assert.equal((await api("POST", "/api/v2/notes", { body: "" })).status, 400);
    assert.deepEqual((await api("GET", "/api/v2/previews")).json.previews, []);

    // ---- CLI watcher
    const cw = await api("GET", "/api/v2/cli-watcher/status");
    assert.equal(cw.status, 200);
    assert.equal(typeof cw.json.clis, "object");
    assert.equal(cw.json.autoUpdateEnabled, false);
    const firstCli = Object.keys(cw.json.clis)[0];
    const pin = await api("POST", `/api/v2/cli-watcher/${firstCli}/pin`, { version: "1.2.3" });
    assert.equal(pin.status, 200, pin.text);
    assert.equal(pin.json.pinnedVersion, "1.2.3");
    assert.equal((await api("POST", "/api/v2/cli-watcher/not-a-cli/pin", { version: "1.0.0" })).status, 400);

    // ---- accounts (metadata only), UNC rejected
    const cfg = tmp("cfg");
    const acc = await api("POST", "/api/v2/accounts", { provider: "claude", label: "Work", configDir: cfg });
    assert.equal(acc.status, 201, acc.text);
    assert.equal(acc.json.account.active, true);
    const acc2 = await api("POST", "/api/v2/accounts", { provider: "claude", label: "Alt", configDir: tmp("cfg") });
    const act = await api("POST", `/api/v2/accounts/${acc2.json.account.id}/activate`, {});
    assert.equal(act.status, 200, act.text);
    assert.equal(act.json.account.active, true);
    assert.equal((await api("GET", "/api/v2/accounts")).json.accounts.length, 2);
    const uncAcc = await api("POST", "/api/v2/accounts", { provider: "claude", configDir: "\\\\server\\share\\cfg" });
    assert.equal(uncAcc.status, 400);
    assert.ok(!/\bat\s.+:\d+:\d+/.test(uncAcc.text), "no stack trace leaked");
    assert.equal((await api("DELETE", `/api/v2/accounts/${acc.json.account.id}`)).status, 200);
    assert.equal((await api("DELETE", `/api/v2/accounts/${acc.json.account.id}`)).status, 404);

    // ---- plugins: install + approve + disable + uninstall; UNC rejected
    assert.deepEqual((await api("GET", "/api/v2/plugins")).json.plugins, []);
    const src = tmp("plugin-src");
    fs.writeFileSync(path.join(src, "plugin.json"), JSON.stringify({ id: "hello-panel", name: "Hello", version: "1.0.0", type: "panel", entry: "index.html", permissions: [] }));
    fs.writeFileSync(path.join(src, "index.html"), "<p>hi</p>");
    const inst = await api("POST", "/api/v2/plugins/install", { srcDir: src });
    assert.equal(inst.status, 201, inst.text);
    assert.equal(inst.json.plugin.enabled, false);
    assert.equal((await api("POST", "/api/v2/plugins/hello-panel/approve", { approvedPermissions: [] })).json.plugin.enabled, true);
    assert.equal((await api("POST", "/api/v2/plugins/hello-panel/disable", {})).json.plugin.enabled, false);
    assert.equal((await api("DELETE", "/api/v2/plugins/hello-panel")).status, 200);
    assert.equal((await api("POST", "/api/v2/plugins/install", { srcDir: "\\\\server\\share\\plug" })).status, 400);
    assert.equal((await api("POST", "/api/v2/plugins/install", { srcDir: "//server/share/plug" })).status, 400);

    // ---- adblock status + toggle (persisted) + allow
    const ab = await api("GET", "/api/v2/adblock/status");
    assert.equal(ab.status, 200);
    assert.equal(ab.json.enabled, true);
    assert.ok(ab.json.ruleCount > 0);
    assert.equal((await api("POST", "/api/v2/adblock/toggle", { enabled: false })).json.enabled, false);
    assert.equal((await api("GET", "/api/v2/adblock/status")).json.enabled, false);
    assert.equal((await api("POST", "/api/v2/adblock/toggle", {})).json.enabled, true);
    assert.equal((await api("POST", "/api/v2/adblock/allow", { host: "example.com" })).json.allowlistCount, 1);
    assert.equal((await api("POST", "/api/v2/adblock/allow", { host: "not a host" })).status, 400);

    // ---- remote gateway: disabled by default (lifecycle covered in its own test below)
    const rs = await api("GET", "/api/v2/remote/status");
    assert.equal(rs.status, 200);
    assert.equal(rs.json.enabled, false);
    assert.equal(rs.json.pairingActive, false);
    assert.equal(rs.json.url, null);
    const rp = await api("POST", "/api/v2/remote/pin", {});
    assert.equal(rp.status, 409, "no PIN while the listener is off");
    assert.equal("pin" in (rp.json || {}), false);
    assert.equal((await api("GET", "/api/v2/remote/status")).json.pairingActive, false);
    assert.deepEqual((await api("GET", "/api/v2/remote/devices")).json.devices, []);
    assert.deepEqual((await api("GET", "/api/v2/remote/approvals")).json.approvals, []);
    assert.equal((await api("DELETE", "/api/v2/remote/devices/nope")).status, 404);
    assert.equal((await api("POST", "/api/v2/remote/revoke", { deviceId: "nope" })).status, 404);

    // ---- remote companion shell: served read-only, behind the token wall, with nosniff (+ CSP on the HTML)
    for (const p of ["/api/v2/remote/companion", "/api/v2/remote/remote_companion.js", "/api/v2/remote/companion.js"]) {
      assert.equal((await api("GET", p, undefined, { auth: false })).status, 401, p);
    }
    const companionHtml = fs.readFileSync(new URL("../web/remote_companion.html", import.meta.url), "utf8");
    const companionJs = fs.readFileSync(new URL("../web/remote_companion.js", import.meta.url), "utf8");
    const metaCsp = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(companionHtml)[1];
    const scriptSrc = /<script[^>]*\ssrc="([^"]+)"/.exec(companionHtml)[1];
    const htmlRes = await fetch(`${app.url}/api/v2/remote/companion`, { headers: { "x-hivemind-token": app.accessToken } });
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(htmlRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(htmlRes.headers.get("content-security-policy"), metaCsp);
    assert.equal(await htmlRes.text(), companionHtml);
    // The page's relative <script src> must resolve to a route that serves the companion JS.
    const resolvedJs = new URL(scriptSrc, `${app.url}/api/v2/remote/companion`);
    assert.equal(resolvedJs.pathname, "/api/v2/remote/remote_companion.js");
    for (const p of [resolvedJs.pathname, "/api/v2/remote/companion.js"]) {
      const jsRes = await fetch(`${app.url}${p}`, { headers: { "x-hivemind-token": app.accessToken } });
      assert.equal(jsRes.status, 200, p);
      assert.equal(jsRes.headers.get("content-type"), "text/javascript; charset=utf-8", p);
      assert.equal(jsRes.headers.get("x-content-type-options"), "nosniff", p);
      assert.equal(await jsRes.text(), companionJs, p);
    }
    assert.equal((await api("POST", "/api/v2/remote/companion", {})).status, 404);
    assert.equal((await api("GET", "/api/v2/remote/remote_companion.html")).status, 404);
    assert.equal((await api("GET", "/api/v2/remote/status")).json.enabled, false);

    // ---- peers: project-scoped board leaks nothing private
    const projDir = tmp("proj");
    const proj = await api("POST", "/api/projects", { name: "Demo", path: projDir });
    assert.equal(proj.status, 201, proj.text);
    const inv = await api("POST", "/api/v2/peers/invite", { projectId: proj.json.id, label: "pair" });
    assert.equal(inv.status, 201, inv.text);
    assert.match(inv.json.code, /^hmi_/);
    assert.deepEqual((await api("GET", "/api/v2/peers")).json.peers, []);
    const board = await api("GET", `/api/v2/peers/board/${proj.json.id}`);
    assert.equal(board.status, 200, board.text);
    assert.deepEqual(Object.keys(board.json).sort(), ["claims", "project", "revision", "workers"]);
    for (const k of ["messages", "settings", "vault", "threads", "path"]) {
      assert.ok(!(k in board.json) && !(k in board.json.project), `board leaked ${k}`);
    }
    assert.ok(!board.text.includes(path.basename(projDir)), "board leaked the local project path");
    assert.equal((await api("GET", "/api/v2/peers/board/missing-project")).status, 404);
    assert.equal((await api("DELETE", "/api/v2/peers/nobody")).status, 404);

    // ---- a live preview is stopped by app.close()
    const wt = tmp("wt");
    fs.writeFileSync(path.join(wt, "srv.cjs"),
      "const h=require('http');const s=h.createServer((q,r)=>r.end('ok'));s.listen(+process.env.PORT,'127.0.0.1',()=>console.log('Listening on http://127.0.0.1:'+process.env.PORT));");
    assert.equal((await api("POST", "/api/v2/previews/start", { id: "p1", worktreePath: "\\\\server\\share\\wt", cmd: "node" })).status, 400);
    const started = await api("POST", "/api/v2/previews/start", { id: "p1", worktreePath: wt, cmd: process.execPath, args: ["srv.cjs"], readyTimeoutMs: 15000 });
    assert.equal(started.status, 200, started.text);
    assert.equal((await api("GET", "/api/v2/previews")).json.previews.length, 1);
    const previewUrl = started.json.url;
    assert.equal(await (await fetch(previewUrl)).text(), "ok");

    await app.close();
    closed = true;
    assert.equal(app.server.listening, false);
    await assert.rejects(fetch(previewUrl, { signal: AbortSignal.timeout(3000) }), "preview process is gone after app.close()");
  } finally {
    if (!closed) await app.close();
  }
});

test("Beta-1 Fix 1: POST /api/v2/previews/start rejects disallowed commands with 400 { error } and spawns nothing", async () => {
  const root = tmp("prev-allow");
  const wt = tmp("prev-wt");
  const app = await startServer(quietOpts(root));
  try {
    const api = client(app);
    const cases = [
      [{ cmd: "cmd", args: ["/c", "calc"] }, /not allowed/],
      [{ cmd: "cmd.exe", args: ["/c", "calc"] }, /not allowed/],
      [{ cmd: "powershell", args: ["-NoProfile", "-Command", "calc"] }, /not allowed/],
      [{ cmd: "bash", args: ["-c", "id"] }, /not allowed/],
      [{ cmd: "node", args: ["-e", "require('child_process').exec('calc')"] }, /inline code execution/],
      [{ cmd: process.execPath, args: ["--eval", "1"] }, /inline code execution/],
      [{ cmd: "python", args: ["-c", "print(1)"] }, /inline code execution/],
      [{ cmd: "npm", args: ["run", "dev&&calc"] }, /metacharacters/],
      [{ cmd: "npm;calc", args: [] }, /metacharacters/],
    ];
    for (const [i, [b, re]] of cases.entries()) {
      const r = await api("POST", "/api/v2/previews/start", { id: `bad-${i}`, worktreePath: wt, ...b });
      assert.equal(r.status, 400, `${b.cmd} ${r.text}`);
      assert.equal(typeof r.json?.error, "string", r.text);
      assert.match(r.json.error, re, r.text);
    }
    assert.deepEqual((await api("GET", "/api/v2/previews")).json.previews, []);
    // UNC rejection is still intact.
    assert.equal((await api("POST", "/api/v2/previews/start", { id: "unc", worktreePath: "\\\\server\\share\\wt", cmd: "npm" })).status, 400);
  } finally {
    await app.close();
  }
});

test("Beta-1 Fix 1: the Remote Companion allowlist never exposes previews", async () => {
  const { REMOTE_ROUTE_ALLOWLIST, isRouteAllowed } = await import("../server/remote_gateway.mjs");
  for (const r of REMOTE_ROUTE_ALLOWLIST) assert.doesNotMatch(r.pattern, /preview|shell|exec|spawn/i, r.pattern);
  for (const m of ["GET", "POST"]) {
    for (const p of ["/remote/previews", "/remote/previews/start", "/api/v2/previews/start", "/remote/previews/p1/stop", "/remote/../api/v2/previews/start"]) {
      assert.equal(isRouteAllowed(m, p), false, `${m} ${p}`);
    }
  }
});

test("Beta-1 Fix 1: plugins get no previews / shell / exec capability", async () => {
  const { PLUGIN_PERMISSIONS, BROKER_METHOD_PERMISSIONS, validateManifest, createPluginRegistry } = await import("../server/plugins.mjs");
  const banned = /preview|shell|exec|spawn|process|terminal/i;
  for (const p of PLUGIN_PERMISSIONS) assert.doesNotMatch(p, banned, p);
  for (const k of Object.keys(BROKER_METHOD_PERMISSIONS)) assert.doesNotMatch(k, banned, k);
  const base = { id: "demo-plugin", name: "Demo", version: "1.0.0", type: "tool", entry: "index.js" };
  assert.equal(validateManifest({ ...base, permissions: [] }).ok, true);
  for (const perm of ["previews", "previews.start", "shell", "exec", "spawn"]) {
    const v = validateManifest({ ...base, permissions: [perm] });
    assert.equal(v.ok, false, perm);
    assert.ok(v.errors.some((e) => e.includes("unknown permission")), perm);
  }
  const broker = createPluginRegistry({ dataDir: tmp("plugins") }).createBroker("demo-plugin", {
    "previews.start": () => "pwned", "shell.exec": () => "pwned", "exec": () => "pwned", "notify": () => "ok",
  });
  assert.deepEqual(broker.methods(), ["notify"]);
  await assert.rejects(broker.call("previews.start", {}), /unknown plugin|method not allowed/);
});

test("Beta.2-1: /api/v2/remote/* starts, pairs, revokes and stops the live listener; app.close() leaves no handles", async () => {
  const root = tmp("remote-live");
  // Closed server handles leave the active-resource list one tick after close() resolves, so settle before counting.
  const servers = () => process.getActiveResourcesInfo().filter((x) => x === "TCPServerWrap").length;
  const settle = () => new Promise((r) => setTimeout(r, 50));
  const app = await startServer(quietOpts(root));
  let closed = false;
  try {
    const api = client(app);
    for (const [m, p] of [["POST", "/api/v2/remote/start"], ["POST", "/api/v2/remote/stop"], ["POST", "/api/v2/remote/pin"], ["POST", "/api/v2/remote/revoke"]]) {
      assert.equal((await api(m, p, {}, { auth: false })).status, 401, `${m} ${p} is behind the token wall`);
    }
    const off = await api("GET", "/api/v2/remote/status");
    assert.equal(off.json.enabled, false);
    for (const k of ["enabled", "host", "port", "url", "lanUrls", "pairedCount", "pendingApprovals", "activePinExpiresAt"]) assert.ok(k in off.json, k);
    await settle();
    const baseline = servers(); // main backend (+ any unrelated listener) — the gateway adds nothing until start
    assert.ok(baseline >= 1);

    // ---- start (loopback by default), idempotent
    const started = await api("POST", "/api/v2/remote/start", {});
    assert.equal(started.status, 200, started.text);
    assert.equal(started.json.enabled, true);
    assert.equal(started.json.host, "127.0.0.1");
    assert.deepEqual(started.json.lanUrls, []);
    const gwUrl = started.json.url;
    assert.equal(gwUrl, `http://127.0.0.1:${started.json.port}/`);
    assert.notEqual(started.json.port, Number(new URL(app.url).port));
    const again = await api("POST", "/api/v2/remote/start", { lan: true });
    assert.equal(again.json.alreadyRunning, true);
    assert.equal(again.json.port, started.json.port);
    assert.equal(again.json.host, "127.0.0.1", "a running listener is never silently rebound");
    assert.equal((await api("POST", "/api/v2/remote/start", { port: 99999 })).status, 400);

    // ---- companion page is served by the companion port (no desktop token), /api/* is not
    const page = await fetch(gwUrl);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get("x-content-type-options"), "nosniff");
    assert.ok(page.headers.get("content-security-policy"));
    await page.text();
    for (const p of ["api/v2/remote/status", "api/v2/previews/start", "api/state"]) {
      const r = await fetch(new URL(p, gwUrl), { method: p.endsWith("start") ? "POST" : "GET", headers: { "x-hivemind-token": app.accessToken } });
      assert.equal(r.status, 404, p);
      assert.deepEqual(await r.json(), { error: "not found" }, p);
    }

    // ---- PIN: minted once, never echoed by /status
    const pinRes = await api("POST", "/api/v2/remote/pin", {});
    assert.equal(pinRes.status, 200, pinRes.text);
    assert.equal(pinRes.json.ok, true);
    assert.match(pinRes.json.pin, /^\d{6}$/);
    const st = await api("GET", "/api/v2/remote/status");
    assert.equal(st.json.activePinExpiresAt, pinRes.json.expiresAt);
    assert.equal(st.text.includes(pinRes.json.pin), false, "PIN never in /status");
    assert.equal(fs.readdirSync(path.join(root, "data")).some((f) => fs.readFileSync(path.join(root, "data", f)).includes(pinRes.json.pin) && f.startsWith("remote")), false, "PIN never on disk");

    // ---- real pairing against the listener
    const paired = await fetch(new URL("remote/pair", gwUrl), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pin: pinRes.json.pin }) });
    assert.equal(paired.status, 200);
    const { token, deviceId } = await paired.json();
    const bearer = { authorization: `Bearer ${token}` };
    const rstatus = await fetch(new URL("remote/status", gwUrl), { headers: bearer });
    assert.equal(rstatus.status, 200);
    assert.equal((await rstatus.json()).ok, true);
    const rbees = await fetch(new URL("remote/bees", gwUrl), { headers: bearer });
    assert.deepEqual(await rbees.json(), { ok: true, bees: [] });

    const after = await api("GET", "/api/v2/remote/status");
    assert.equal(after.json.pairedCount, 1);
    assert.equal(after.json.activePinExpiresAt, null, "PIN burned on use");
    const devs = await api("GET", "/api/v2/remote/devices");
    assert.equal(devs.json.devices.length, 1);
    assert.deepEqual(Object.keys(devs.json.devices[0]).sort(), ["createdAt", "id", "label", "permissions", "revoked"]);
    assert.equal(devs.json.devices[0].id, deviceId);
    assert.ok(!devs.text.includes(token) && !/tokenHash|"token"/.test(devs.text), "no credential in device list");

    // ---- revoke invalidates the token immediately
    assert.equal((await api("POST", "/api/v2/remote/revoke", { deviceId })).status, 200);
    assert.equal((await fetch(new URL("remote/status", gwUrl), { headers: bearer })).status, 401);
    assert.equal((await api("GET", "/api/v2/remote/devices")).json.devices[0].revoked, true);
    assert.equal((await api("GET", "/api/v2/remote/status")).json.pairedCount, 0);
    assert.equal(fs.readFileSync(path.join(root, "data", "remote_audit.jsonl"), "utf8").includes(token), false);

    // ---- stop: clean, PIN cancelled, port refuses
    await api("POST", "/api/v2/remote/pin", {});
    const stopped = await api("POST", "/api/v2/remote/stop", {});
    assert.equal(stopped.status, 200);
    assert.equal(stopped.json.enabled, false);
    assert.equal(stopped.json.activePinExpiresAt, null);
    await assert.rejects(fetch(gwUrl, { signal: AbortSignal.timeout(3000) }));
    await settle();
    assert.equal(servers(), baseline, "gateway listener handle released by stop");
    assert.equal((await api("POST", "/api/v2/remote/pin", {})).status, 409);
    assert.equal((await api("POST", "/api/v2/remote/stop", {})).status, 200, "stop is idempotent");

    // ---- app.close() also stops a running listener
    const restarted = await api("POST", "/api/v2/remote/start", {});
    assert.equal(restarted.json.enabled, true);
    const keep = await fetch(restarted.json.url); // leave a keep-alive socket open
    await keep.text();
    assert.equal(servers(), baseline + 1, "exactly one extra listener: the gateway");
    await app.close();
    closed = true;
    await assert.rejects(fetch(restarted.json.url, { signal: AbortSignal.timeout(3000) }));
    await settle();
    assert.equal(servers(), baseline - 1, "neither the gateway nor the main backend is still listening after app.close()");
  } finally {
    if (!closed) await app.close();
  }
});
