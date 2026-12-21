// v2.3 Release B — Wave B1: ONE unified signed-in Browser (BRW-03) + interactive, token-scoped, approval-gated agent
// browser actions (BRW-04).
//  - server/browser_engine.mjs is Chrome-free; every page an AI model or a bee opens goes over the SSE bridge
//    ("agent_browser_request" -> POST /api/browser/agent-result) to the native WebView2 Browser of the main window.
//  - Bees get a per-run 32-byte HIVEMIND_BROWSER_TOKEN accepted ONLY by /api/agent-browser/action + /snapshot, revoked
//    when the run ends; new origins and sensitive actions (password / download / purchase) wait for the user.
// A fake "native host" (an SSE client marked host=native-browser) stands in for the desktop window here.
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "../server/index.mjs";
import * as runners from "../server/runners.mjs";
import * as engine from "../server/browser_engine.mjs";
import {
  createAgentBrowser, normalizeAgentAction, sensitiveFromRequest, agentTabId, originOf, isScopedBrowserPath,
  AGENT_BROWSER_SCOPED_PATHS, AGENT_BROWSER_ACTIONS, AGENT_KEYS, CHAT_AGENT_TAB, chatTabId,
} from "../server/agent_browser.mjs";
import { parseCliArgs, runCli } from "../server/agent_browser_cli.mjs";
import * as T from "../web/browser_tabs.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8").replace(/\r\n/g, "\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-unibrowser-"));
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* best effort */ } });
async function waitFor(fn, { timeout = 8000, step = 20, what = "condition" } = {}) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) { const v = await fn(); if (v) return v; await sleep(step); }
  throw new Error(`timeout waiting for ${what}`);
}
const JPEG = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==";

async function boot(browserOptions = {}) {
  const dataDir = fs.mkdtempSync(path.join(tmpRoot, "srv-"));
  const app = await startServer({
    port: 0, dataDir, homeDir: dataDir, swarmStatePath: path.join(dataDir, "shared-swarm.json"), runners, requireAuth: true,
    discover: async () => ({ at: Date.now(), clis: {}, local: {}, providers: {} }),
    agyRunner: async () => ({ ok: false, error: "agy not installed", buckets: {}, providers: {} }),
    telemetryPaths: { claudeRl: path.join(dataDir, "a.json"), fableRl: path.join(dataDir, "b.json"), codexRl: path.join(dataDir, "c.json"), codexSessions: path.join(dataDir, "s") },
    metricsOptions: { gpuSampler: { start() {}, stop() {}, latest: () => null }, intervalMs: 50 },
    hardwareOptions: { probe: async () => ({ cpuModel: "Test CPU", cpuCores: 8, totalRamGb: 64, gpuModel: null, vramTotalGb: null }), freemem: () => 48 * 1024 ** 3, totalmem: () => 64 * 1024 ** 3, gpuLiveProbe: async () => null },
    browserOptions: { requestTimeoutMs: 3000, approvalTimeoutMs: 4000, ...browserOptions },
  });
  const tok = app.accessToken;
  const req = async (method, p, body, headers = {}) => {
    const res = await fetch(`${app.url}${p}`, { method, headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    let data = null; try { data = await res.json(); } catch { data = null; }
    return { status: res.status, data };
  };
  const api = (method, p, body) => req(method, p, body, { "x-hivemind-token": tok });
  const bee = (token) => (p, body) => req("POST", p, body, { "x-hivemind-browser-token": token });
  return { app, tok, req, api, bee };
}

/** A fake main desktop window: SSE stream marked host=native-browser that answers agent requests via `handler`. */
async function fakeHost(app, tok, handler, { native = true } = {}) {
  const ac = new AbortController();
  const res = await fetch(`${app.url}/api/events?${native ? "host=native-browser&" : ""}token=${encodeURIComponent(tok)}`, { signal: ac.signal });
  const events = []; const requests = [];
  const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = "";
  (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read(); if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
          const ev = /^event: (.+)$/m.exec(chunk)?.[1]; const data = /^data: (.+)$/m.exec(chunk)?.[1];
          if (!ev || !data) continue;
          const d = JSON.parse(data).data; events.push({ ev, d });
          if (ev === "agent_browser_request") {
            requests.push(d);
            Promise.resolve().then(() => handler(d)).then((body) => body !== null && fetch(`${app.url}/api/browser/agent-result`, { method: "POST", headers: { "content-type": "application/json", "x-hivemind-token": tok }, body: JSON.stringify({ requestId: d.requestId, ...body }) })).catch(() => {});
          }
        }
      }
    } catch { /* aborted */ }
  })();
  return { events, requests, close: () => ac.abort(), approvals: () => events.filter((e) => e.ev === "agent_browser_approval").map((e) => e.d) };
}
/** A host that behaves like the native Browser: navigate remembers the url, snapshot / actions report it back. */
const nativeLike = () => {
  let url = "";
  return (d) => {
    if (d.action === "navigate") url = d.url;
    if (d.action === "open_and_snapshot") return { ok: true, result: { ok: true, url: d.url, title: "Example Domain", text: "This domain is for use in examples.", links: [{ text: "More", href: "https://www.iana.org/domains/example" }], interactive: [{ ref: "1", tag: "a", name: "More" }], screenshot: JPEG, tabId: d.tabId } };
    return { ok: true, result: { ok: true, action: d.action, url, title: "Page", pageUrl: url, ...(d.action === "snapshot" ? { text: "hi", links: [], interactive: [], screenshot: JPEG } : {}) } };
  };
};

// ====================================================================================== pure helpers
describe("v2.3 agent browser: pure policy helpers", () => {
  test("only two scoped routes; the action / key allowlists are exact", () => {
    assert.deepEqual([...AGENT_BROWSER_SCOPED_PATHS], ["/api/agent-browser/action", "/api/agent-browser/snapshot"]);
    assert.equal(isScopedBrowserPath("/api/agent-browser/action"), true);
    for (const p of ["/api/agent-browser/approve", "/api/state", "/api/agent-browser/action/", "/api/browser/agent-result"]) assert.equal(isScopedBrowserPath(p), false, p);
    assert.deepEqual([...AGENT_BROWSER_ACTIONS].sort(), ["click", "navigate", "press_key", "scroll", "snapshot", "type", "wait"]);
    assert.deepEqual([...AGENT_KEYS], ["Enter", "Escape", "Tab", "Backspace", "ArrowDown", "ArrowUp", "Space"]);
  });
  test("normalizeAgentAction validates every argument and never opens Hivemind's own port", () => {
    assert.deepEqual(normalizeAgentAction({ action: "navigate", url: "example.com" }), { action: "navigate", args: { url: "https://example.com/" } });
    assert.deepEqual(normalizeAgentAction({ action: "click", ref: 7 }), { action: "click", args: { selector: "7" } });
    assert.deepEqual(normalizeAgentAction({ action: "scroll", dy: 99999 }), { action: "scroll", args: { dx: 0, dy: 10000 } });
    assert.deepEqual(normalizeAgentAction({ action: "wait", ms: 60000, selector: "#x" }), { action: "wait", args: { ms: 5000, selector: "#x" } });
    for (const bad of [null, [], {}, { action: "eval" }, { action: "download" }, { action: "navigate", url: "file:///C:/x" }, { action: "navigate", url: "javascript:alert(1)" },
      { action: "click" }, { action: "click", selector: "a\nb" }, { action: "click", selector: "x".repeat(600) }, { action: "type", selector: "#q" }, { action: "type", selector: "#q", text: "x".repeat(4001) },
      { action: "press_key", key: "F12" }, { action: "press_key", key: "Control" }]) {
      assert.throws(() => normalizeAgentAction(bad), (e) => e.status === 400, JSON.stringify(bad)?.slice(0, 80));
    }
    assert.throws(() => normalizeAgentAction({ action: "navigate", url: "http://127.0.0.1:4789/api/state" }, { blockedPort: 4789 }), /blocked/);
  });
  test("sensitive pre-check: password typing, downloads and purchases", () => {
    assert.equal(sensitiveFromRequest("type", { selector: "#password" }), "password");
    assert.equal(sensitiveFromRequest("type", { selector: "input[name=cvv]" }), "password");
    assert.equal(sensitiveFromRequest("navigate", { url: "https://example.com/setup.exe" }), "download");
    assert.equal(sensitiveFromRequest("click", { selector: "#buy-now" }), "purchase");
    assert.equal(sensitiveFromRequest("click", { selector: "button.checkout" }), "purchase");
    assert.equal(sensitiveFromRequest("type", { selector: "#search" }), null);
    assert.equal(sensitiveFromRequest("navigate", { url: "https://example.com/docs" }), null);
  });
  test("agent tabs are valid native tab ids, never a user tab, never private", () => {
    assert.equal(agentTabId(null), CHAT_AGENT_TAB);
    const id = agentTabId("thread:abc"); assert.match(id, /^agent-[0-9a-f]{10}$/); assert.equal(agentTabId("thread:abc"), id);
    assert.ok(T.isAgentTabId(id) && T.isAgentTabId(CHAT_AGENT_TAB) && !T.isAgentTabId("t3") && !T.isAgentTabId("agent-"));
    let s = T.createTabsState();
    const front = s.activeId;
    s = T.addTab(s, { agentId: id, url: "https://example.com/", activate: false });
    assert.equal(s.activeId, front, "a background agent tab never takes the front");
    assert.equal(T.tabById(s, id).private, false);
    assert.equal(T.addTab(s, { agentId: id }), s, "unique");
    assert.equal(T.addTab(s, { agentId: "agent-x", private: true }), s, "never private");
    assert.equal(T.addTab(s, { agentId: "evil id" }), s, "strict id");
    assert.equal(originOf("https://a.example.com:8443/x?y"), "https://a.example.com:8443");
    assert.equal(originOf("file:///x"), null);
  });
  test("scoped tokens: 32 random bytes, hashed at rest, revocable; the bridge fails fast with no host", async () => {
    const ab = createAgentBrowser({ hostConnected: () => false });
    const t = ab.mintToken({ scope: "thread:t1", threadId: "t1", label: "Codex" });
    assert.match(t.token, /^[0-9a-f]{64}$/);
    assert.equal(ab.authenticate(t.token).threadId, "t1");
    assert.equal(ab.authenticate(`${t.token.slice(0, -1)}0`) === null || t.token.endsWith("0"), true);
    assert.equal(ab.authenticate(""), null);
    t.revoke(); assert.equal(ab.authenticate(t.token), null); assert.equal(ab.tokenCount, 0);
    await assert.rejects(ab.request({ action: "snapshot" }), (e) => e.status === 409 && /main window/.test(e.message));
    ab.close();
  });
});

// ====================================================================================== real server + fake host
describe("v2.3 scoped browser tokens on the real server", () => {
  test("the bee token is rejected (401) on /api/state, /api/settings, /api/shutdown — accepted only on /api/agent-browser/*", async () => {
    const { app, tok, req, api, bee } = await boot();
    const host = await fakeHost(app, tok, nativeLike());
    try {
      const minted = runners.mintRunBrowserEnv({ scope: "thread:tA", label: "Test bee" });
      assert.deepEqual(Object.keys(minted.env).sort(), ["HIVEMIND_BROWSER_CLI", "HIVEMIND_BROWSER_NODE", "HIVEMIND_BROWSER_TOKEN", "HIVEMIND_BROWSER_URL"]);
      assert.equal(minted.env.HIVEMIND_ACCESS_TOKEN, undefined, "BG-02: never the access token");
      assert.notEqual(minted.env.HIVEMIND_BROWSER_TOKEN, tok);
      assert.equal(minted.env.HIVEMIND_BROWSER_URL, `http://127.0.0.1:${app.port}/api/agent-browser`);
      const btok = minted.env.HIVEMIND_BROWSER_TOKEN; const h = { "x-hivemind-browser-token": btok };
      assert.equal((await req("GET", "/api/state", undefined, h)).status, 401);
      assert.equal((await req("GET", "/api/state", undefined, { ...h, "x-hivemind-token": tok })).status, 401, "a browser token never rides along on other routes");
      assert.equal((await req("POST", "/api/settings", { theme: "dark" }, h)).status, 401);
      assert.equal((await req("POST", "/api/shutdown", {}, h)).status, 401);
      assert.equal((await req("POST", "/api/agent-browser/approve", { approvalId: "x" }, h)).status, 401, "a bee can never approve itself");
      assert.equal((await req("POST", "/api/browser/agent-result", { requestId: "x" }, h)).status, 401, "a bee can never forge a host answer");
      assert.equal((await req("GET", `/api/state?token=${btok}`)).status, 401);
      // the two scoped routes accept ONLY a live browser token (not the full access token, not garbage)
      assert.equal((await api("POST", "/api/agent-browser/action", { action: "wait", ms: 1 })).status, 401);
      assert.equal((await bee("f".repeat(64))("/api/agent-browser/action", { action: "wait", ms: 1 })).status, 401);
      const ok = await bee(btok)("/api/agent-browser/action", { action: "wait", ms: 1 });
      assert.equal(ok.status, 200, JSON.stringify(ok.data)); assert.equal(ok.data.ok, true);
      assert.equal(host.requests.at(-1).private, false); assert.match(host.requests.at(-1).tabId, /^agent-[0-9a-f]{10}$/);
      minted.revoke();
      assert.equal((await bee(btok)("/api/agent-browser/action", { action: "wait", ms: 1 })).status, 401, "revoked");
    } finally { host.close(); await app.close(); }
  });

  test("revoked when the bee run ends: a real CLI run can use its token while it runs, never sees the access token", async () => {
    const { app, tok } = await boot();
    const host = await fakeHost(app, tok, nativeLike());
    try {
      const prompt = `(async()=>{const r=await fetch(process.env.HIVEMIND_BROWSER_URL+"/action",{method:"POST",headers:{"content-type":"application/json","x-hivemind-browser-token":process.env.HIVEMIND_BROWSER_TOKEN},body:JSON.stringify({action:"wait",ms:1})});console.log("BEE",r.status,process.env.HIVEMIND_ACCESS_TOKEN?"LEAK":"clean",String(process.env.HIVEMIND_BROWSER_TOKEN).length,require("fs").existsSync(process.env.HIVEMIND_BROWSER_CLI))})()`;
      assert.equal(app.agentBrowser.tokenCount, 0);
      const run = runners.startRun({ provider: { id: "qwen", runner: "qwen", binPath: process.execPath, label: "Fake bee" }, prompt, readOnly: true, browserScope: "thread:bee1" });
      await waitFor(() => app.agentBrowser.tokenCount === 1, { what: "token minted for the run" });
      const r = await run.promise;
      assert.match(r.text, /BEE 200 clean 64 true/, r.text + r.stderr);
      assert.equal(app.agentBrowser.tokenCount, 0, "revoked as soon as the run ended");
    } finally { host.close(); await app.close(); }
  });
});

describe("v2.3 approval gates (per-origin once per chat, sensitive actions always)", () => {
  test("a new origin waits for the user once; read-only snapshot / scroll on it never prompt again; a denied origin is 403", async () => {
    const { app, tok, api, bee } = await boot();
    const host = await fakeHost(app, tok, nativeLike());
    try {
      const { env, revoke } = runners.mintRunBrowserEnv({ scope: "thread:tB", label: "Claude bee" });
      const b = bee(env.HIVEMIND_BROWSER_TOKEN);
      assert.equal((await b("/api/agent-browser/snapshot", {})).status, 409, "navigate first");
      const nav = b("/api/agent-browser/action", { action: "navigate", url: "https://example.com/" });
      const card = await waitFor(() => host.approvals()[0], { what: "origin approval card" });
      assert.equal(card.kind, "origin"); assert.equal(card.origin, "https://example.com"); assert.equal(card.threadId, "tB"); assert.match(card.detail, /Claude bee/);
      assert.equal(host.requests.length, 0, "nothing reaches the Browser before the user says yes");
      assert.deepEqual((await api("GET", "/api/agent-browser/approvals")).data.approvals.map((a) => a.approvalId), [card.approvalId]);
      assert.equal((await api("POST", "/api/agent-browser/approve", { approvalId: card.approvalId })).status, 200);
      const navRes = await nav;
      assert.equal(navRes.status, 200, JSON.stringify(navRes.data)); assert.equal(navRes.data.url, "https://example.com/");
      assert.ok(host.events.some((e) => e.ev === "agent_browser_approval_resolved" && e.d.status === "allowed"));
      const snap = await b("/api/agent-browser/snapshot", {});
      assert.equal(snap.status, 200); assert.equal(snap.data.screenshot, undefined, "screenshots become files, never huge JSON for bees");
      assert.ok(snap.data.screenshotPath && fs.existsSync(snap.data.screenshotPath), "saved screenshot");
      assert.equal((await b("/api/agent-browser/action", { action: "scroll", dy: 400 })).status, 200);
      assert.equal(host.approvals().length, 1, "no second prompt on an approved origin");
      // another origin: denied -> 403, the Browser never saw it
      const before = host.requests.length;
      const other = b("/api/agent-browser/action", { action: "navigate", url: "https://other.example.org/" });
      const card2 = await waitFor(() => host.approvals()[1], { what: "second origin card" });
      assert.equal(card2.origin, "https://other.example.org");
      await api("POST", "/api/agent-browser/deny", { approvalId: card2.approvalId });
      const denied = await other;
      assert.equal(denied.status, 403); assert.match(denied.data.error, /did not allow/);
      assert.equal(host.requests.length, before);
      assert.equal((await api("POST", "/api/agent-browser/approve", { approvalId: card2.approvalId })).status, 404, "a settled card cannot be flipped");
      revoke();
    } finally { host.close(); await app.close(); }
  });

  test("password typing, purchase clicks (native needsApproval) and downloads ALWAYS ask, even on an approved origin", async () => {
    const { app, tok, api, bee } = await boot();
    const base = nativeLike();
    const host = await fakeHost(app, tok, (d) => (d.action === "click" && d.selector === "#submit-1" && !d.approvedSensitive ? { ok: true, result: { ok: false, needsApproval: "purchase", detail: "button \"Place order\"" } } : base(d)));
    const approveNext = async (n, kind, allow = true) => {
      const c = await waitFor(() => host.approvals()[n], { what: `${kind} card` });
      assert.equal(c.kind, kind);
      await api("POST", allow ? "/api/agent-browser/approve" : "/api/agent-browser/deny", { approvalId: c.approvalId });
      return c;
    };
    try {
      const { env, revoke } = runners.mintRunBrowserEnv({ scope: "thread:tC", label: "Codex bee" });
      const b = bee(env.HIVEMIND_BROWSER_TOKEN);
      const nav = b("/api/agent-browser/action", { action: "navigate", url: "https://shop.example.com/" });
      await approveNext(0, "origin"); assert.equal((await nav).status, 200);
      // password field: server pre-check -> card -> the host gets approvedSensitive
      const typing = b("/api/agent-browser/action", { action: "type", selector: "#password", text: "hunter2" });
      await approveNext(1, "password");
      assert.equal((await typing).status, 200);
      assert.equal(host.requests.at(-1).approvedSensitive, true); assert.equal(host.requests.at(-1).text, "hunter2");
      // purchase detected by the native preflight: the first call did nothing, the retry carries the approval
      const n0 = host.requests.length;
      const pay = b("/api/agent-browser/action", { action: "click", selector: "#submit-1" });
      await approveNext(2, "purchase");
      assert.equal((await pay).status, 200);
      assert.deepEqual(host.requests.slice(n0).map((r) => [r.action, r.approvedSensitive]), [["click", false], ["click", true]]);
      // a second password typing asks AGAIN (sensitive approvals are never remembered)
      const again = b("/api/agent-browser/action", { action: "type", selector: "#password", text: "x" });
      await approveNext(3, "password", false);
      assert.equal((await again).status, 403);
      // a download on the approved origin
      const dl = b("/api/agent-browser/action", { action: "navigate", url: "https://shop.example.com/setup.exe" });
      await approveNext(4, "download", false);
      assert.equal((await dl).status, 403);
      revoke();
    } finally { host.close(); await app.close(); }
  });

  test("no answer = no action: an approval that times out is a 403, a silent host is a 504", async () => {
    const { app, tok, bee } = await boot({ approvalTimeoutMs: 150, requestTimeoutMs: 300 });
    const host = await fakeHost(app, tok, () => null); // never answers
    try {
      const { env, revoke } = runners.mintRunBrowserEnv({ scope: "thread:tD", label: "Bee" });
      const b = bee(env.HIVEMIND_BROWSER_TOKEN);
      assert.equal((await b("/api/agent-browser/action", { action: "navigate", url: "https://example.com/" })).status, 403, "expired approval");
      app.agentBrowser.approveOrigin("thread:tD", "https://example.com");
      assert.equal((await b("/api/agent-browser/action", { action: "navigate", url: "https://example.com/" })).status, 504);
      revoke();
    } finally { host.close(); await app.close(); }
  });

  test("only the native host window receives agent requests; with none connected the answer is an honest 409", async () => {
    const { app, tok, bee } = await boot();
    const popout = await fakeHost(app, tok, nativeLike(), { native: false }); // a pop-out / plain tab
    try {
      const { env, revoke } = runners.mintRunBrowserEnv({ scope: "thread:tE", label: "Bee" });
      app.agentBrowser.approveOrigin("thread:tE", "https://example.com");
      const r = await bee(env.HIVEMIND_BROWSER_TOKEN)("/api/agent-browser/action", { action: "navigate", url: "https://example.com/" });
      assert.equal(r.status, 409); assert.match(r.data.error, /main window/);
      assert.equal(popout.requests.length, 0, "a window without the native Browser never gets a request");
      revoke();
    } finally { popout.close(); await app.close(); }
  });
});

describe("v2.3 browseForAgent routes through the SSE bridge to the signed-in Browser", () => {
  test("'open <url>' hands the model the native snapshot + a saved screenshot; no host = an honest error, zero hidden Chrome", async () => {
    const { app, tok, api } = await boot();
    const tid = app.store.addThread({ title: "Browse chat" }).id;
    const seen = [];
    app.orchestrator.handleMessage = async (threadId, prompt) => { if (threadId === tid) seen.push(prompt); return { ok: true }; };
    let host = null;
    try {
      // no host connected: the model is told, the chat goes on
      assert.equal((await api("POST", `/api/threads/${tid}/message`, { text: "open https://example.com/ in the browser" })).status, 202);
      await waitFor(() => seen.length === 1, { what: "first prompt" });
      assert.match(seen[0], /failed: the Hivemind Browser is not available: open Hivemind Desktop's main window/);
      // with the native host
      host = await fakeHost(app, tok, nativeLike());
      assert.equal((await api("POST", `/api/threads/${tid}/message`, { text: "open https://example.com/ in the browser and summarize it", now: true })).status, 202);
      await waitFor(() => seen.length === 2, { what: "second prompt" });
      const req = host.requests.at(-1);
      assert.deepEqual([req.action, req.url, req.tabId, req.background, req.private, req.threadId], ["open_and_snapshot", "https://example.com/", chatTabId(tid), true, false, tid]);
      assert.match(seen[1], /Title: Example Domain/); assert.match(seen[1], /This domain is for use in examples\./); assert.match(seen[1], /- \[1\] a More/);
      const shot = /Screenshot of the visible viewport[^:]*: (.+\.jpg)/.exec(seen[1])?.[1];
      assert.ok(shot && fs.existsSync(shot), "the screenshot the model reads exists");
      assert.deepEqual([...fs.readFileSync(shot).subarray(0, 2)], [0xff, 0xd8]);
      await waitFor(() => host.events.some((e) => e.ev === "browser_opened" && e.d.url === "https://example.com/" && e.d.tabId === chatTabId(tid)), { what: "browser_opened toast (only when the native Browser opened it)" });
      assert.equal(host.events.filter((e) => e.ev === "browser_opened").length, 1, "no toast for the failed attempt");
      const user = app.store.getMessages(tid).filter((m) => m.role === "user").at(-1);
      assert.equal(user.meta.browser.url, "https://example.com/");
    } finally { host?.close(); await app.close(); }
  });
});

describe("v2.3 zero-dep CLI bridge for every bee", () => {
  test("argv / stdin parsing", () => {
    assert.deepEqual(parseCliArgs(["navigate", "https://example.com"]), { action: "navigate", url: "https://example.com" });
    assert.deepEqual(parseCliArgs(["snapshot", "--no-screenshot"]), { action: "snapshot", screenshot: false });
    assert.deepEqual(parseCliArgs(["click", "12"]), { action: "click", selector: "12" });
    assert.deepEqual(parseCliArgs(["type", "#q", "hello", "world"]), { action: "type", selector: "#q", text: "hello world" });
    assert.deepEqual(parseCliArgs(["type", "#q", "-"], "from stdin\n"), { action: "type", selector: "#q", text: "from stdin" });
    assert.deepEqual(parseCliArgs(["press_key", "Enter"]), { action: "press_key", key: "Enter" });
    assert.deepEqual(parseCliArgs(["scroll", "300"]), { action: "scroll", dy: 300, dx: 0 });
    assert.deepEqual(parseCliArgs(["wait", "500", "#ready"]), { action: "wait", ms: 500, selector: "#ready" });
    assert.deepEqual(parseCliArgs(["--json", "-"], '{"action":"wait","ms":1}'), { action: "wait", ms: 1 });
    for (const bad of [[], ["--help"], ["explode"], ["navigate"], ["click"], ["--json", "[1]"]]) assert.throws(() => parseCliArgs(bad), bad.join(" "));
  });
  test("runCli talks only to a loopback HIVEMIND_BROWSER_URL with the scoped token, end to end", async () => {
    await assert.rejects(runCli({ action: "wait" }, { env: {} }), /HIVEMIND_BROWSER_URL/);
    await assert.rejects(runCli({ action: "wait" }, { env: { HIVEMIND_BROWSER_URL: "https://evil.example/api/agent-browser", HIVEMIND_BROWSER_TOKEN: "x" } }), /HIVEMIND_BROWSER_URL/);
    const { app, tok } = await boot();
    const host = await fakeHost(app, tok, nativeLike());
    try {
      const { env, revoke } = runners.mintRunBrowserEnv({ scope: "thread:tF", label: "Bee" });
      assert.deepEqual(await runCli({ action: "wait", ms: 1 }, { env }), { ok: true, action: "wait", url: "", title: "Page", pageUrl: "", tabId: host.requests[0]?.tabId || (await waitFor(() => host.requests[0])).tabId });
      revoke();
      await assert.rejects(runCli({ action: "wait", ms: 1 }, { env }), /unauthorized/);
    } finally { host.close(); await app.close(); }
  });
});

describe("v2.3 wiring: one engine, BG-02 intact, native commands, suite registration", () => {
  test("the server has no hidden Chrome; runners hand bees only HIVEMIND_BROWSER_* and still strip the access token", () => {
    for (const gone of ["createBrowserEngine", "findSystemBrowser", "killTreeAsync", "inputToCdp"]) assert.equal(engine[gone], undefined, gone);
    const server = read("server", "index.mjs");
    assert.doesNotMatch(server, /browserEngine|--headless|Page\.startScreencast/);
    const run = read("server", "runners.mjs");
    assert.match(run, /const childEnv = withZeroFlashEnv\(stripAccessToken\(env\)\);/, "BG-02 unchanged");
    assert.match(run, /\/\^HIVEMIND_BROWSER_\[A-Z_\]\+\$\/\.test\(k\)/);
    assert.match(read("server", "orchestrator.mjs"), /browserScope: `thread:\$\{threadId\}`/);
  });
  test("native commands are host-only, registered, permitted, and unit-tested in Rust", () => {
    const rs = read("src-tauri", "src", "native_browser.rs"); const lib = read("src-tauri", "src", "lib.rs");
    const cap = read("src-tauri", "capabilities", "default.json"); const build = read("src-tauri", "build.rs");
    for (const cmd of ["browser_native_snapshot", "browser_native_agent_action"]) {
      const a = rs.indexOf(`pub async fn ${cmd}(`); assert.ok(a > 0, cmd);
      assert.match(rs.slice(a, a + 1200), /only_host\(&webview\)\?/, `${cmd} is host-only`);
      assert.ok(lib.includes(`native_browser::${cmd}`), `${cmd} registered`);
      assert.ok(cap.includes(`allow-${cmd.replace(/_/g, "-")}`), `${cmd} permitted`);
      assert.ok(build.includes(`"${cmd}"`), `${cmd} built`);
    }
    for (const t of ["agent_actions_are_strictly_allowlisted", "agent_keys_are_strictly_allowlisted", "agent_selectors_are_escaped_and_validated", "agent_tab_ids_need_the_agent_prefix", "private_tabs_are_never_available_to_agents"]) {
      assert.ok(rs.includes(`fn ${t}()`), `rust test ${t}`);
    }
  });
  test("this suite is wired into npm test", () => {
    assert.match(read("package.json"), /tests\/v23_unified_browser\.test\.mjs/);
  });
});
