// v1.2.26 deep audit R2-C: voice + prompt suggest + updater regressions. Self-contained part file (imported by
// tests/v1226_deep_audit_r2.test.mjs). Offline: fake stores, injected fetch and a 127.0.0.1 http server only.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compareVersions, parseRepo, normalizeUpdateSettings, safeReleaseUrl, createUpdateChecker, UPDATE_CACHE_MS, UPDATE_ERROR_RETRY_MS } from "../../server/updater.mjs";
import { createSuggestionStreamFilter, extractNextSuggestion } from "../../server/prompt_suggest.mjs";
import { createVoiceService } from "../../server/voice.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const GH = ["https://github", "com"].join(".");

function fakeVoiceStore() {
  let n = 0;
  const state = { settings: { voice: {} }, activeProjectId: null, threads: [], messages: {}, projects: [], workers: [] };
  return {
    state,
    getProtocol: () => "normal",
    addThread: ({ projectId, title }) => { const t = { id: `t${++n}`, projectId: projectId || null, title, updatedAt: Date.now() }; state.threads.push(t); state.messages[t.id] = []; return t; },
    getThread: (tid) => state.threads.find((t) => t.id === tid) || null,
    addMessage: (tid, m) => { const msg = { id: `m${++n}`, ...m }; state.messages[tid].push(msg); return msg; },
    getMessages: (tid) => state.messages[tid] || [],
  };
}

describe("R2-C. voice + prompt suggest + updater: semver pre-release/build compare, dot-repo + credentialed release URLs, error-cache retry, O(n) suggestion stream filter, voice tool fails fast on a rejected turn, SDP connect timeout", () => {
  const servers = [];
  after(() => { for (const s of servers) s.close(); });

  test("compareVersions: numeric pre-release ids, hyphenated pre-releases and +build metadata follow SemVer", () => {
    assert.equal(compareVersions("1.3.0-beta.10", "1.3.0-beta.9"), 1, "beta.10 is newer than beta.9");
    assert.equal(compareVersions("1.3.0-rc-2", "1.3.0-rc-1"), 1, "everything after the first '-' is the pre-release");
    assert.equal(compareVersions("1.3.0+build.5", "1.3.0"), 0, "build metadata is ignored");
    assert.equal(compareVersions("v1.3.0-rc.1", "1.3.0-rc"), 1, "a longer identifier list sorts after its prefix");
    assert.equal(compareVersions("1.3.0-1", "1.3.0-alpha"), -1, "numeric ids sort before alphanumeric ids");
    // unchanged behaviour
    assert.equal(compareVersions("1.2.10", "1.2.9"), 1); assert.equal(compareVersions("v1.2.5", "1.2.5"), 0);
    assert.equal(compareVersions("1.3.0-beta", "1.3.0"), -1); assert.equal(compareVersions("garbage", "1.2.25"), -1);
  });

  test("parseRepo / settings reject dot-only repository names that escape /repos/<owner>/<repo>", () => {
    for (const v of ["owner/..", "owner/.", `${GH}/owner/..`]) assert.equal(parseRepo(v), null, v);
    assert.throws(() => normalizeUpdateSettings({ repo: "owner/.." }), /owner\/repo/);
    assert.equal(parseRepo("owner/.github"), "owner/.github", "dotted names are still fine");
  });

  test("safeReleaseUrl refuses credentials and non-default ports on github.com", () => {
    assert.equal(safeReleaseUrl(`https://user:pass@${GH.slice(8)}/o/r/releases/tag/v1`, "o/r"), null);
    assert.equal(safeReleaseUrl(`${GH}:8443/o/r/releases/tag/v1`, "o/r"), null);
    assert.equal(safeReleaseUrl(`${GH}/o/r/releases/tag/v1`, "o/r"), `${GH}/o/r/releases/tag/v1`);
  });

  test("update check: a failed check (HTML 503 page) is retried after minutes, not cached for 6 h", async () => {
    let hits = 0;
    const srv = http.createServer((req, res) => {
      hits++;
      if (hits === 1) { res.writeHead(503, { "content-type": "text/html" }); res.end("<html>busy</html>"); return; }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ tag_name: "v9.0.0", html_url: `${GH}/o/r/releases/tag/v9.0.0`, draft: false, prerelease: false }));
    });
    servers.push(srv);
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const local = `http://127.0.0.1:${srv.address().port}`;
    const fetchImpl = (url, opts) => { const u = new URL(url); return fetch(`${local}${u.pathname}`, opts); };
    let now = 5_000_000;
    const u = createUpdateChecker({ currentVersion: "1.2.26", getSettings: () => ({ check: true, repo: "o/r" }), fetchImpl, now: () => now, env: {}, cacheMs: 6 * 60 * 60 * 1000 }); // explicit long cache: errors still retry after UPDATE_ERROR_RETRY_MS
    const a = await u.check();
    assert.match(a.error, /503/); assert.equal(a.updateAvailable, false);
    now += 10 * 60 * 1000; // 10 minutes later
    const b = await u.check();
    assert.equal(hits, 2, "the error result was retried");
    assert.equal(b.error, null); assert.equal(b.updateAvailable, true); assert.equal(b.latest, "9.0.0");
    now += 10 * 60 * 1000; await u.check(); assert.equal(hits, 2, "a successful result keeps the full cache");
    assert.ok(UPDATE_ERROR_RETRY_MS <= 10 * 60 * 1000 && UPDATE_ERROR_RETRY_MS <= UPDATE_CACHE_MS, "errors never cache longer than successes");
  });

  test("suggestion stream filter is linear (a long reply in tiny chunks no longer blocks the event loop) and still never leaks a tag", () => {
    const f = createSuggestionStreamFilter();
    const t0 = performance.now(); let out = "";
    for (let i = 0; i < 40_000; i++) out += f.push(i % 50 === 0 ? "a <b " : "word ");
    const ms = performance.now() - t0;
    assert.equal(out.length, 200_000);
    assert.ok(ms < 1500, `40k chunks took ${Math.round(ms)} ms`);
    // the rewrite keeps the contract: byte-by-byte, no tag ever leaks and the stream matches the final clean text
    const reply = "Done: a < b.\n<!-- note -->\nMore <!--hmd-next: hidden one--> text.\n<!-- hmd-next : Run the tests -->";
    const g = createSuggestionStreamFilter(); out = "";
    for (const ch of reply) { const v = g.push(ch); assert.doesNotMatch(v, /hmd/i); out += v; }
    assert.equal(g.raw, reply);
    assert.equal(out.replace(/\s+$/, ""), extractNextSuggestion(reply).cleanText);
    assert.equal(extractNextSuggestion(reply).suggestion, "Run the tests");
  });

  test("voice send_to_queen answers at once when the Queen turn is rejected (no 90 s 'still thinking' spin)", { timeout: 5000 }, async () => {
    const store = fakeVoiceStore();
    const th = store.addThread({ title: "Voice test" });
    const orchestrator = { handleMessage: async () => { throw new Error("Resolve the pending plan first"); } };
    const v = createVoiceService({ store, keystore: { status: () => ({}) }, orchestrator, endNow: async () => ({}), pollMs: 10 });
    const t0 = Date.now();
    const r = await v.runTool({ name: "send_to_queen", arguments: { instruction: "status please" }, threadId: th.id });
    assert.ok(Date.now() - t0 < 2000);
    assert.equal(r.ok, false); assert.notEqual(r.pending, true);
    assert.match(r.result, /could not answer: Resolve the pending plan first/);
    const sync = createVoiceService({ store, keystore: { status: () => ({}) }, orchestrator: { handleMessage: () => { throw new Error("boom"); } }, endNow: async () => ({}), pollMs: 10 });
    const s = await sync.runTool({ name: "send_to_queen", arguments: { instruction: "again" }, threadId: th.id });
    assert.equal(s.ok, false); assert.match(s.result, /boom/);
  });

  test("voice get_hive_status survives a throwing hardware probe", async () => {
    const store = fakeVoiceStore();
    const v = createVoiceService({ store, keystore: {}, orchestrator: {}, endNow: async () => ({}), getHardware: () => { throw new Error("wmi down"); } });
    const r = await v.runTool({ name: "get_hive_status" });
    assert.equal(r.ok, true); assert.match(r.result, /Protocol is Normal/);
  });

  test("web/voice.js: the WebRTC SDP exchange has a timeout so the bar cannot hang on 'Connecting...'", () => {
    const src = fs.readFileSync(path.join(ROOT, "web", "voice.js"), "utf8");
    const call = /await fetch\(connectUrl, \{([\s\S]*?)\n\s*\}\);/.exec(src);
    assert.ok(call, "SDP fetch found");
    assert.match(call[1], /signal:\s*AbortSignal\.timeout\(\d+/);
  });
});
