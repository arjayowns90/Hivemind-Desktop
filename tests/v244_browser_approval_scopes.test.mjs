// v2.4.4 (BRW-04) Browser approval scopes: Allow once / Allow this site / Allow always for new sites and downloads,
// revocable in Settings › Safety, while password typing and checkout / payment ALWAYS ask (allow_once / deny only).
//  1. origin: allow_once asks again next time; allow_site persists (and survives a restart); allow_always skips every site.
//  2. download: allow_once asks again; allow_site skips that origin's downloads; allow_always skips every download.
//  3. password / purchase: ask EVERY time even with allowAllOrigins + allowAllDownloads on; allow_site / allow_always
//     on them is refused (400) and never persisted.
//  4. Reset / revoke clears persisted AND in-memory approvals at once.
//  5. The approval card renders the exact buttons for each kind; Settings › Safety renders the permissions block.
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "../server/index.mjs";
import * as runners from "../server/runners.mjs";
import { createAgentBrowser, sensitiveFromRequest } from "../server/agent_browser.mjs";
import {
  normalizeBrowserApprovals, normalizeApprovalDecision, policyAllows, policyAfterDecision, applyPermissionsPatch,
  BROWSER_APPROVAL_ORIGIN_CAP, ONCE_ONLY_APPROVAL_KINDS, PERSISTABLE_APPROVAL_KINDS,
} from "../server/browser_approvals.mjs";
import { browserPermissionsHtml } from "../web/settings_modal.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v244-approvals-"));
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* best effort */ } });

async function waitFor(fn, { timeout = 4000, step = 5, what = "condition" } = {}) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) { const v = await fn(); if (v) return v; await sleep(step); }
  throw new Error(`timeout waiting for ${what}`);
}

/** An agent browser with a scripted native host and an in-memory persisted policy (shared across "restarts"). */
function harness({ store = { policy: normalizeBrowserApprovals(null) }, answer = () => ({ ok: true, pageUrl: "https://example.com/" }) } = {}) {
  const requests = [];
  let ab = null;
  ab = createAgentBrowser({
    hostConnected: () => true,
    getApprovalPolicy: () => store.policy,
    saveApprovalPolicy: (next) => { store.policy = normalizeBrowserApprovals(next); },
    send: (type, data) => {
      if (type !== "agent_browser_request") return;
      requests.push(data);
      Promise.resolve(answer(data)).then((result) => { if (result !== undefined) ab.deliver({ requestId: data.requestId, ok: true, result }); });
    },
  });
  const tok = ab.mintToken({ scope: "thread:t1", threadId: "t1", label: "Bee", tabKey: "bee:w1" });
  const rec = ab.authenticate(tok.token);
  /** Run one action. Returns { prompted: card | null, result } after answering any card with `decision`. */
  async function act(body, decision = null) {
    const before = new Set(ab.listApprovals().map((c) => c.approvalId));
    const p = ab.runAction(rec, body);
    let settled = false; let out; let err;
    p.then((r) => { settled = true; out = r; }, (e) => { settled = true; err = e; });
    const cards = [];
    for (;;) {
      const card = await waitFor(() => settled || ab.listApprovals().find((c) => !before.has(c.approvalId)), { what: "card or result" });
      if (card === true) break;
      cards.push(card); before.add(card.approvalId);
      if (!decision) throw new Error(`unexpected ${card.kind} prompt`);
      ab.decide(card.approvalId, typeof decision === "function" ? decision(card) : decision);
    }
    if (err) throw err;
    return { cards, result: out };
  }
  return { ab, rec, store, requests, act };
}

const ALL_ON = (o = "https://example.com") => ({ allowAllOrigins: true, allowAllDownloads: true, allowedOrigins: [o], allowedDownloadOrigins: [o] });

describe("v2.4.4 origin approval scopes", () => {
  test("allow_once allows this one call, remembers nothing and asks again next time", async () => {
    const h = harness();
    const a = await h.act({ action: "navigate", url: "https://example.com/a" }, "allow_once");
    assert.deepEqual(a.cards.map((c) => c.kind), ["origin"]);
    assert.equal(h.ab.isOriginApproved("thread:t1", "https://example.com"), false, "allow_once never joins the chat scope");
    assert.deepEqual(h.store.policy.allowedOrigins, []);
    const b = await h.act({ action: "navigate", url: "https://example.com/b" }, "allow_once");
    assert.equal(b.cards.length, 1, "prompted again");
  });

  test("allow_site persists the origin (chat scope + settings) and skips the prompt after a restart; other origins still ask", async () => {
    const store = { policy: normalizeBrowserApprovals(null) };
    const h = harness({ store });
    await h.act({ action: "navigate", url: "https://example.com/a" }, "allow_site");
    assert.deepEqual(store.policy.allowedOrigins, ["https://example.com"]);
    assert.equal(h.ab.isOriginApproved("thread:t1", "https://example.com"), true);
    const h2 = harness({ store }); // "restart": fresh in-memory state, same persisted policy
    assert.equal(h2.ab.isOriginApproved("thread:t1", "https://example.com"), false);
    assert.equal((await h2.act({ action: "navigate", url: "https://example.com/again" })).cards.length, 0, "no prompt after restart");
    const other = await h2.act({ action: "navigate", url: "https://other.example.org/" }, "deny").catch((e) => e);
    assert.equal(other.status, 403, "a different origin still asks (and deny = 403)");
  });

  test("allow_always sets allowAllOrigins and skips the prompt for any new origin", async () => {
    const h = harness();
    await h.act({ action: "navigate", url: "https://one.example/" }, "allow_always");
    assert.equal(h.store.policy.allowAllOrigins, true);
    assert.equal(h.store.policy.allowAllDownloads, false, "origin allow_always never turns on downloads");
    for (const u of ["https://two.example/", "https://three.example/x"]) assert.equal((await h.act({ action: "navigate", url: u })).cards.length, 0, u);
  });

  test("bare allow stays compatible: origin = allow_site, sensitive kinds = allow_once", () => {
    assert.equal(normalizeApprovalDecision("origin", "allow"), "allow_site");
    for (const k of ["download", "password", "purchase"]) assert.equal(normalizeApprovalDecision(k, "allow"), "allow_once", k);
    assert.throws(() => normalizeApprovalDecision("origin", "yes"), (e) => e.status === 400);
  });
});

describe("v2.4.4 download approval scopes", () => {
  const dl = { action: "navigate", url: "https://example.com/setup.zip" };
  test("allow_once asks again on the next download", async () => {
    const h = harness({ store: { policy: { ...normalizeBrowserApprovals(null), allowedOrigins: ["https://example.com"] } } });
    assert.deepEqual((await h.act(dl, "allow_once")).cards.map((c) => c.kind), ["download"]);
    assert.deepEqual(h.store.policy.allowedDownloadOrigins, []);
    assert.deepEqual((await h.act(dl, "allow_once")).cards.map((c) => c.kind), ["download"], "asked again");
  });

  test("allow_site skips the prompt for downloads on that origin only", async () => {
    const h = harness({ store: { policy: { ...normalizeBrowserApprovals(null), allowAllOrigins: true } } });
    await h.act(dl, "allow_site");
    assert.deepEqual(h.store.policy.allowedDownloadOrigins, ["https://example.com"]);
    assert.equal(h.store.policy.allowAllDownloads, false);
    assert.equal((await h.act({ action: "navigate", url: "https://example.com/other.msi" })).cards.length, 0);
    assert.deepEqual((await h.act({ action: "navigate", url: "https://other.example/x.zip" }, "allow_once")).cards.map((c) => c.kind), ["download"]);
  });

  test("allow_always skips the download prompt on any origin; the native download verdict is covered too", async () => {
    const h = harness({
      store: { policy: { ...normalizeBrowserApprovals(null), allowAllOrigins: true } },
      answer: (req) => (req.action === "click" && !req.approvedSensitive ? { ok: false, needsApproval: "download", detail: "a[download]" } : { ok: true, pageUrl: "https://example.com/" }),
    });
    await h.act(dl, "allow_always");
    assert.equal(h.store.policy.allowAllDownloads, true);
    assert.equal((await h.act({ action: "navigate", url: "https://far.example/tool.7z" })).cards.length, 0);
    const click = await h.act({ action: "click", selector: "#get-file" });
    assert.equal(click.cards.length, 0, "a remembered download scope answers the native download verdict without a card");
    const clicks = h.requests.filter((r) => r.action === "click");
    assert.deepEqual(clicks.map((r) => r.approvedSensitive), [false, true], "the first native call is never pre-approved");
  });

  test("purchase wording outranks a download link in the server pre-check", () => {
    assert.equal(sensitiveFromRequest("click", { selector: "a.buy-now.exe" }), "purchase");
    assert.equal(sensitiveFromRequest("click", { selector: "#setup.zip" }), "download");
    assert.match(read("src-tauri/src/native_browser.rs"), /if\(kind!=='password'&&\/\\b\(buy\|check\[\\s-\]\*out\|purchase\|pay\|payment/, "native preflight: purchase (incl. Check-out / Payment) overrides download");
  });
});

describe("v2.4.4 password & purchase always ask (never remembered, never bypassed)", () => {
  const cases = [
    ["password", { action: "type", selector: "#password", text: "x" }],
    ["purchase", { action: "click", selector: "#checkout" }],
  ];
  for (const [kind, body] of cases) {
    test(`${kind}: prompts every time even with allowAllOrigins + allowAllDownloads on`, async () => {
      const h = harness({ store: { policy: ALL_ON() } });
      await h.act({ action: "navigate", url: "https://example.com/" });
      for (let i = 0; i < 3; i++) assert.deepEqual((await h.act(body, "allow_once")).cards.map((c) => c.kind), [kind], `attempt ${i + 1}`);
    });

    test(`${kind}: allow_site / allow_always are refused (400), never persisted, and the card keeps waiting`, async () => {
      const store = { policy: normalizeBrowserApprovals(null) };
      const h = harness({ store });
      await h.act({ action: "navigate", url: "https://example.com/" }, "allow_site");
      const snapshot = JSON.stringify(store.policy);
      const p = h.ab.runAction(h.rec, body);
      const card = await waitFor(() => h.ab.listApprovals().find((c) => c.kind === kind), { what: `${kind} card` });
      for (const d of ["allow_always", "allow_site"]) assert.throws(() => h.ab.decide(card.approvalId, d), (e) => e.status === 400, d);
      assert.equal(JSON.stringify(store.policy), snapshot, "nothing persisted");
      assert.ok(h.ab.listApprovals().some((c) => c.approvalId === card.approvalId), "still waiting for a valid answer");
      assert.equal(h.ab.decide(card.approvalId, "allow_once").status, "allowed");
      await p;
      assert.deepEqual((await h.act(body, "allow_once")).cards.map((c) => c.kind), [kind], "asks again next time");
    });
  }

  test("native password / purchase verdicts ask every time with every allow-all switch on", async () => {
    for (const kind of ["password", "purchase"]) {
      const h = harness({ store: { policy: ALL_ON() }, answer: (req) => (req.action === "click" && !req.approvedSensitive ? { ok: false, needsApproval: kind } : { ok: true, pageUrl: "https://example.com/" }) });
      await h.act({ action: "navigate", url: "https://example.com/" });
      assert.deepEqual((await h.act({ action: "click", selector: "#btn" }, "allow_once")).cards.map((c) => c.kind), [kind]);
      assert.deepEqual((await h.act({ action: "click", selector: "#btn" }, "allow_once")).cards.map((c) => c.kind), [kind]);
    }
  });

  test("pure policy: password / purchase never read or write the stored policy", () => {
    assert.deepEqual([...ONCE_ONLY_APPROVAL_KINDS], ["password", "purchase"]);
    assert.deepEqual([...PERSISTABLE_APPROVAL_KINDS], ["origin", "download"]);
    for (const k of ONCE_ONLY_APPROVAL_KINDS) {
      assert.equal(policyAllows(ALL_ON(), k, "https://example.com"), false, k);
      assert.equal(policyAfterDecision(ALL_ON(), k, "https://example.com", "allow_always"), null, k);
      assert.throws(() => normalizeApprovalDecision(k, "allow_always"), (e) => e.status === 400);
      assert.throws(() => normalizeApprovalDecision(k, "allow_site"), (e) => e.status === 400);
    }
    const many = Array.from({ length: 250 }, (_, i) => `https://s${i}.example/path?q=1`);
    const n = normalizeBrowserApprovals({ allowedOrigins: [...many, "https://s0.example", "notaurl", "file:///x"], allowAllOrigins: "yes" });
    assert.equal(n.allowedOrigins.length, BROWSER_APPROVAL_ORIGIN_CAP);
    assert.equal(new Set(n.allowedOrigins).size, n.allowedOrigins.length, "deduplicated");
    assert.equal(n.allowedOrigins.at(-1), "https://s0.example", "re-added origin is newest");
    assert.equal(n.allowAllOrigins, false, "only a real true enables allow-all");
    assert.throws(() => applyPermissionsPatch(n, {}), (e) => e.status === 400);
    assert.throws(() => applyPermissionsPatch(n, { allowAllOrigins: "true" }), (e) => e.status === 400);
  });
});

async function boot(dataDir) {
  const app = await startServer({
    port: 0, dataDir, homeDir: dataDir, swarmStatePath: path.join(dataDir, "shared-swarm.json"), runners, requireAuth: true,
    discover: async () => ({ at: Date.now(), clis: {}, local: {}, providers: {} }),
    agyRunner: async () => ({ ok: false, error: "agy not installed", buckets: {}, providers: {} }),
    telemetryPaths: { claudeRl: path.join(dataDir, "a.json"), fableRl: path.join(dataDir, "b.json"), codexRl: path.join(dataDir, "c.json"), codexSessions: path.join(dataDir, "s") },
    metricsOptions: { gpuSampler: { start() {}, stop() {}, latest: () => null }, intervalMs: 50 },
    hardwareOptions: { probe: async () => ({ cpuModel: "Test CPU", cpuCores: 8, totalRamGb: 64, gpuModel: null, vramTotalGb: null }), freemem: () => 48 * 1024 ** 3, totalmem: () => 64 * 1024 ** 3, gpuLiveProbe: async () => null },
    browserOptions: { requestTimeoutMs: 2000, approvalTimeoutMs: 4000 },
  });
  const api = async (method, p, body) => {
    const res = await fetch(`${app.url}${p}`, { method, headers: { "x-hivemind-token": app.accessToken, ...(body !== undefined ? { "content-type": "application/json" } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    let data = null; try { data = await res.json(); } catch { data = null; }
    return { status: res.status, data };
  };
  const rec = app.agentBrowser.authenticate(app.agentBrowser.mintToken({ scope: "thread:h1", threadId: "h1", label: "Bee" }).token);
  /** No Browser host is connected: a prompt shows up as a waiting card; no prompt fails fast with 409 (host missing). */
  const tryNav = async (url) => {
    const p = app.agentBrowser.runAction(rec, { action: "navigate", url }).then(() => ({ ok: true }), (e) => ({ status: e.status }));
    const out = await Promise.race([p, waitFor(() => app.agentBrowser.listApprovals()[0], { what: "card" }).then((card) => ({ card }))]);
    return { ...out, done: p };
  };
  return { app, api, rec, tryNav };
}

describe("v2.4.4 HTTP routes: /api/agent-browser/approval + /permissions, persisted across restart, reset clears memory", () => {
  test("allow_site persists across a server restart; revoke and reset clear persisted and in-memory approvals at once", async () => {
    const dataDir = fs.mkdtempSync(path.join(tmpRoot, "srv-"));
    let { app, api, tryNav } = await boot(dataDir);
    try {
      let n = await tryNav("https://example.com/");
      assert.equal(n.card.kind, "origin");
      assert.equal((await api("POST", "/api/agent-browser/approval", { approvalId: n.card.approvalId, decision: "nope" })).status, 400);
      const ok = await api("POST", "/api/agent-browser/approval", { approvalId: n.card.approvalId, decision: "allow_site" });
      assert.equal(ok.status, 200); assert.equal(ok.data.decision, "allow_site");
      assert.equal((await n.done).status, 409, "allowed, then honestly fails without a Browser host");
      assert.deepEqual((await api("GET", "/api/agent-browser/permissions")).data.allowedOrigins, ["https://example.com"]);
      assert.deepEqual((await api("GET", "/api/state")).data.settings.browserApprovals.allowedOrigins, ["https://example.com"]);
      assert.equal((await api("POST", "/api/agent-browser/approval", { approvalId: n.card.approvalId, decision: "allow_once" })).status, 404, "a settled card cannot be flipped");
    } finally { await app.close(); }

    ({ app, api, tryNav } = await boot(dataDir)); // restart on the same data
    try {
      assert.deepEqual((await api("GET", "/api/agent-browser/permissions")).data.allowedOrigins, ["https://example.com"]);
      let n = await tryNav("https://example.com/next");
      assert.equal(n.card, undefined, "no prompt for a remembered site after restart"); assert.equal(n.status, 409);
      // password via HTTP: allow_always / allow_site are 400 and nothing is remembered
      app.agentBrowser.approveOrigin("thread:h1", "https://pay.example");
      const pw = app.agentBrowser.requestApproval({ scope: "thread:h1", threadId: "h1", origin: "https://pay.example", kind: "password", action: "type" });
      const card = await waitFor(() => app.agentBrowser.listApprovals().find((c) => c.kind === "password"), { what: "password card" });
      for (const d of ["allow_always", "allow_site"]) assert.equal((await api("POST", "/api/agent-browser/approval", { approvalId: card.approvalId, decision: d })).status, 400, d);
      assert.equal((await api("POST", "/api/agent-browser/approval", { approvalId: card.approvalId, decision: "allow_once" })).status, 200);
      assert.equal(await pw, true);
      const after1 = (await api("GET", "/api/agent-browser/permissions")).data;
      assert.equal(after1.allowAllOrigins, false); assert.equal(after1.allowAllDownloads, false);
      // revoke one origin: asks again at once
      assert.deepEqual((await api("POST", "/api/agent-browser/permissions", { revokeOrigin: "https://example.com/any/path" })).data.allowedOrigins, []);
      n = await tryNav("https://example.com/");
      assert.ok(n.card, "revoked site asks again");
      await api("POST", "/api/agent-browser/approval", { approvalId: n.card.approvalId, decision: "allow_site" }); await n.done;
      assert.equal(app.agentBrowser.isOriginApproved("thread:h1", "https://example.com"), true);
      // toggles + reset
      assert.equal((await api("POST", "/api/agent-browser/permissions", { allowAllDownloads: true })).data.allowAllDownloads, true);
      assert.equal((await api("POST", "/api/agent-browser/permissions", { allowAllOrigins: "on" })).status, 400);
      const reset = await api("POST", "/api/agent-browser/permissions", { reset: true });
      assert.equal(reset.status, 200);
      assert.deepEqual({ ...reset.data, forgotten: undefined }, { ...normalizeBrowserApprovals(null), forgotten: undefined });
      assert.ok(reset.data.forgotten >= 1, "in-memory chat approvals forgotten");
      assert.equal(app.agentBrowser.isOriginApproved("thread:h1", "https://example.com"), false);
      assert.equal(app.agentBrowser.isOriginApproved("thread:h1", "https://pay.example"), false);
      n = await tryNav("https://example.com/");
      assert.ok(n.card, "after reset the site asks again");
      await api("POST", "/api/agent-browser/approval", { approvalId: n.card.approvalId, decision: "deny" });
      assert.equal((await n.done).status, 403);
      // legacy routes still work
      n = await tryNav("https://legacy.example/");
      assert.equal((await api("POST", "/api/agent-browser/approve", { approvalId: n.card.approvalId })).data.decision, "allow_site");
      await n.done;
    } finally { await app.close(); }
  });
});

describe("v2.4.4 approval card + Settings › Safety UI", () => {
  const src = read("web/app.js");
  const grab = (re) => { const m = re.exec(src); assert.ok(m, String(re)); return m[0]; };
  const code = [grab(/const AB_KIND = \{[^\n]*\};/), grab(/const AB_BUTTONS = \{[\s\S]*?\n\};/), grab(/function browserApprovalCardHtml\(c\) \{[\s\S]*?\n\}/)].join("\n");
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
  const cardHtml = new Function("esc", `${code}\nreturn browserApprovalCardHtml;`)(esc);
  const buttons = (html) => [...html.matchAll(/<button type="button" class="btn sm (primary|ghost)" data-ab-id="([^"]*)" data-ab-decision="([^"]+)">([^<]+)<\/button>/g)].map((m) => [m[3], m[4], m[1] === "primary"]);
  const EXPECT = {
    origin: [["allow_once", "Allow once", false], ["allow_site", "Allow this site", true], ["allow_always", "Allow always (all sites)", false], ["deny", "Deny", false]],
    download: [["allow_once", "Allow once", true], ["allow_site", "Allow downloads on this site", false], ["allow_always", "Allow downloads always", false], ["deny", "Deny", false]],
    password: [["allow_once", "Allow once", true], ["deny", "Deny", false]],
    purchase: [["allow_once", "Allow once", true], ["deny", "Deny", false]],
  };
  for (const [kind, want] of Object.entries(EXPECT)) {
    test(`${kind} card renders exactly: ${want.map((w) => w[1]).join(" / ")}`, () => {
      const html = cardHtml({ approvalId: "aba_1", kind, origin: "https://example.com", detail: "<x>" });
      assert.deepEqual(buttons(html), want);
      assert.ok(html.includes('data-ab-id="aba_1"') && html.includes("&lt;x&gt;"), "escaped detail + id");
      assert.ok(html.startsWith('<div class="msg perm-row ab-row">'), "inline chat card (GPU-00: no new surface)");
    });
  }
  test("an unknown kind falls back to the strictest card (once / deny)", () => {
    assert.deepEqual(buttons(cardHtml({ approvalId: "a", kind: "weird" })).map((b) => b[0]), ["allow_once", "deny"]);
  });
  test("the click handler posts { approvalId, decision } to /api/agent-browser/approval", () => {
    assert.match(src, /api\("\/api\/agent-browser\/approval", \{ approvalId, decision \}\)/);
  });
  test("Settings › Safety: toggles, the always-ask note, per-item × and reset", () => {
    const html = browserPermissionsHtml({ allowAllOrigins: true, allowAllDownloads: false, allowedOrigins: ["https://a.example"], allowedDownloadOrigins: ["https://d.example"] });
    assert.match(html, /<h3>Agent Browser Permissions<\/h3>/);
    assert.match(html, /Allow agents on all sites without asking<small>[^<]*<\/small><\/span><input type="checkbox" class="sw" data-abp-toggle="allowAllOrigins" checked>/);
    assert.match(html, /Allow agent file downloads without asking<small>[^<]*<\/small><\/span><input type="checkbox" class="sw" data-abp-toggle="allowAllDownloads" >/);
    assert.match(html, /Password typing and checkout\/payment actions always ask every time\./);
    assert.match(html, /data-abp-revoke="origin" data-abp-origin="https:\/\/a\.example"[^>]*>×<\/button>/);
    assert.match(html, /data-abp-revoke="download" data-abp-origin="https:\/\/d\.example"[^>]*>×<\/button>/);
    assert.match(html, /<button type="button" class="btn sm ghost" data-abp-reset>Reset all browser approvals<\/button>/);
    const empty = browserPermissionsHtml({});
    assert.match(empty, /data-abp-empty="origin"/); assert.match(empty, /data-abp-empty="download"/);
    const sm = read("web/settings_modal.js");
    assert.match(sm, /wireBrowserPermissions\(c\.querySelector\("\[data-abp-slot\]"\)\)/);
    assert.match(sm, /api\("\/api\/agent-browser\/permissions", patch\)/);
  });
  test("chat-bar shield menu exposes both Folder & Terminal and Browser toggles", () => {
    const cm = read("web/composer_menu.js");
    assert.match(cm, /Folder & Terminal · This Conversation/);
    assert.match(cm, /Browser \(Sites & Downloads\)/);
    assert.match(cm, /Allow all sites[\s\S]*allowAllOrigins/);
    assert.match(cm, /Allow all downloads[\s\S]*allowAllDownloads/);
    assert.match(cm, /api\("\/api\/agent-browser\/permissions", patch\)/);
    assert.match(cm, /Passwords and checkout \/ payment actions always ask every time\./);
  });
});
