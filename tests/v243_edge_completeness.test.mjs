// v2.4.3 Wave 2 (AUD-09): Edge Online speaks only COMPLETE clips.
//  - server/edge_tts.mjs: a premature close / error never resolves the partial chunks; success needs Path:turn.end of
//    THIS request with non-empty audio; Blob frames are handled in order; idle / total timers; AbortSignal closes.
//  - server/voice.mjs: ONE server-side retry budget (a fresh connection after a transient failure), aborts never retried.
//  - server/index.mjs: POST /api/voice/tts aborts only on res "close" while !res.writableFinished.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { edgeSynthesize, EDGE_IDLE_TIMEOUT_MS, EDGE_ATTEMPT_TIMEOUT_MS } from "../server/edge_tts.mjs";
import { createVoiceService, EDGE_MAX_ATTEMPTS, EDGE_TTS_DEADLINE_MS } from "../server/voice.mjs";
import { startServer } from "../server/index.mjs";
import { rmDirRetry } from "../scripts/boot_probe.mjs";

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

/** One Edge binary audio frame (2-byte header length, headers, audio). */
function audioFrame(audio, rid) {
  const head = Buffer.from(`X-RequestId:${rid}\r\nContent-Type:audio/mpeg\r\nPath:audio\r\n`);
  const b = Buffer.alloc(2 + head.length + audio.length);
  b.writeUInt16BE(head.length, 0); head.copy(b, 2); Buffer.from(audio).copy(b, 2 + head.length);
  return b;
}
const turnEnd = (rid) => `X-RequestId:${rid}\r\nContent-Type:application/json; charset=utf-8\r\nPath:turn.end\r\n\r\n{}`;

/**
 * Fake WHATWG WebSocket. `script(ws, rid)` runs once the SSML message was sent (rid = the request id the client used).
 * Returns { factory, sockets } - every socket records close() calls.
 */
function fakeEdge(script) {
  const sockets = [];
  const factory = () => {
    const ws = {
      closed: 0, sent: [],
      send(m) { ws.sent.push(m); if (ws.sent.length === 2) { const rid = /X-RequestId:(\w+)/.exec(m)[1]; setImmediate(() => script(ws, rid)); } },
      close() { ws.closed++; },
      emit(data) { ws.onmessage?.({ data }); },
      end() { ws.onclose?.({ code: 1006 }); },
    };
    sockets.push(ws);
    setImmediate(() => ws.onopen?.());
    return ws;
  };
  return { factory, sockets };
}

describe("edgeSynthesize: only a complete turn is success", () => {
  test("premature close with partial chunks rejects { truncated: true } (never a half sentence)", async () => {
    const { factory, sockets } = fakeEdge((ws, rid) => { ws.emit(audioFrame("ID3half", rid)); ws.end(); });
    await assert.rejects(edgeSynthesize("A long sentence that gets cut.", { wsFactory: factory }), (e) => e.truncated === true && e.transient === true && /truncated|mid-sentence/.test(e.message));
    assert.ok(sockets[0].closed >= 1, "the socket is closed on settle");
    assert.equal(sockets[0].onmessage, null, "handlers are detached on settle");
  });
  test("exact Path:turn.end + non-empty audio resolves the full clip with timing metrics", async () => {
    const { factory } = fakeEdge((ws, rid) => { ws.emit(audioFrame("ID3a", rid)); ws.emit(audioFrame("bc", rid)); ws.emit(turnEnd(rid)); ws.end(); });
    const r = await edgeSynthesize("Hello there.", { wsFactory: factory });
    assert.equal(r.audio.toString(), "ID3abc");
    assert.equal(r.mime, "audio/mpeg");
    assert.deepEqual(Object.keys(r.metrics).sort(), ["attempts", "firstByteMs", "handshakeMs", "totalMs"]);
    assert.equal(r.metrics.attempts, 1);
    assert.ok(!JSON.stringify(r.metrics).includes("Hello"), "metrics never carry the spoken text");
  });
  test("a turn.end of ANOTHER request id is ignored; an empty turn is rejected", async () => {
    const other = fakeEdge((ws, rid) => { ws.emit(audioFrame("ID3x", rid)); ws.emit(turnEnd("deadbeef")); ws.end(); });
    await assert.rejects(edgeSynthesize("Hi.", { wsFactory: other.factory }), (e) => e.truncated === true);
    const empty = fakeEdge((ws, rid) => { ws.emit(turnEnd(rid)); });
    await assert.rejects(edgeSynthesize("Hi.", { wsFactory: empty.factory }), (e) => e.emptyTurn === true && /no audio/.test(e.message));
    const noHeader = fakeEdge((ws) => { ws.emit(audioFrame("ID3", "zz").subarray(0, 2)); ws.emit("Path:turn.end\r\n\r\n{}"); });
    await assert.rejects(edgeSynthesize("Hi.", { wsFactory: noHeader.factory }), /no audio/, "a header-less turn.end counts for the current turn");
  });
  test("Blob frames are decoded and consumed in arrival order (close right after turn.end still succeeds)", async () => {
    const { factory } = fakeEdge((ws, rid) => {
      ws.emit(new Blob([audioFrame("ID3-", rid)]));
      ws.emit(audioFrame("mid-", rid));
      ws.emit(new Blob([audioFrame("end", rid)]));
      ws.emit(turnEnd(rid));
      ws.end(); // arrives before the Blob decodes finish
    });
    const r = await edgeSynthesize("Blob frames.", { wsFactory: factory });
    assert.equal(r.audio.toString(), "ID3-mid-end");
  });
  test("an error before turn.end rejects (transient), never resolving the partial audio", async () => {
    const { factory } = fakeEdge((ws, rid) => { ws.emit(audioFrame("ID3", rid)); ws.onerror?.({}); });
    await assert.rejects(edgeSynthesize("x y z.", { wsFactory: factory }), (e) => e.transient === true && e.truncated === true && /connection failed/.test(e.message));
  });
  test("AbortSignal closes the socket at once and rejects as aborted (not truncated)", async () => {
    const { factory, sockets } = fakeEdge((ws, rid) => { ws.emit(audioFrame("ID3", rid)); });
    const ac = new AbortController();
    const p = edgeSynthesize("Cancel me.", { wsFactory: factory, signal: ac.signal });
    await tick(5);
    const t0 = Date.now();
    ac.abort();
    await assert.rejects(p, (e) => e.aborted === true && e.name === "AbortError" && !e.truncated);
    assert.ok(Date.now() - t0 < 100);
    assert.ok(sockets[0].closed >= 1);
    await assert.rejects(edgeSynthesize("Already.", { wsFactory: factory, signal: AbortSignal.abort() }), (e) => e.aborted === true);
  });
  test("bounded per-attempt idle timer and total timeout", async () => {
    assert.ok(EDGE_IDLE_TIMEOUT_MS > 0 && EDGE_IDLE_TIMEOUT_MS < EDGE_ATTEMPT_TIMEOUT_MS && EDGE_ATTEMPT_TIMEOUT_MS < EDGE_TTS_DEADLINE_MS);
    const silent = fakeEdge(() => {});
    await assert.rejects(edgeSynthesize("Stall.", { wsFactory: silent.factory, idleMs: 30, totalMs: 5000 }), (e) => e.timeout === true && e.transient === true && /stalled/.test(e.message));
    const drip = fakeEdge((ws, rid) => { const iv = setInterval(() => ws.emit(audioFrame("a", rid)), 10); setTimeout(() => clearInterval(iv), 300); });
    await assert.rejects(edgeSynthesize("Drip.", { wsFactory: drip.factory, idleMs: 1000, totalMs: 60 }), (e) => e.timeout === true && /timed out/.test(e.message));
  });
});

describe("voice.tts: ONE server-side Edge retry budget", () => {
  const store = { state: { settings: { voice: {} } } };
  const keystore = { getKey: async () => null, status: () => ({}) };
  const svc = (edgeSynth) => createVoiceService({ store, keystore, orchestrator: {}, endNow: async () => ({}), edgeSynth });
  const ok = { audio: Buffer.from("ID3ok"), mime: "audio/mpeg", metrics: { handshakeMs: 1, firstByteMs: 2, totalMs: 3, attempts: 1 } };

  test("a transient truncation on attempt 1 succeeds on a fresh attempt 2 (attempts reported)", async () => {
    assert.equal(EDGE_MAX_ATTEMPTS, 2);
    const calls = [];
    const v = svc(async (text, o) => { calls.push(o); if (calls.length === 1) throw Object.assign(new Error("closed mid-sentence"), { truncated: true, transient: true }); return ok; });
    const r = await v.tts({ text: "Retry me.", engine: "edge" });
    assert.equal(calls.length, 2);
    assert.equal(r.audio.toString(), "ID3ok");
    assert.equal(r.metrics.attempts, 2);
    assert.ok(calls.every((o) => o.totalMs > 0 && o.totalMs <= EDGE_ATTEMPT_TIMEOUT_MS));
  });
  test("two transient failures exhaust the budget: 502 + fallback windows + truncated (never a 3rd attempt)", async () => {
    let n = 0;
    const v = svc(async () => { n++; throw Object.assign(new Error("closed"), { truncated: true, transient: true }); });
    await assert.rejects(v.tts({ text: "Fail.", engine: "edge" }), (e) => e.status === 502 && e.fallback === "windows" && e.truncated === true);
    assert.equal(n, 2);
  });
  test("a hard (non-transient) failure is not retried", async () => {
    let n = 0;
    const v = svc(async () => { n++; throw new Error("Edge voice unavailable: this Node build has no WebSocket"); });
    await assert.rejects(v.tts({ text: "Hard.", engine: "edge" }), (e) => e.status === 502 && e.fallback === "windows");
    assert.equal(n, 1);
  });
  test("an abort is never retried and never falls back", async () => {
    let n = 0; const ac = new AbortController();
    const v = svc(async (_t, { signal }) => { n++; ac.abort(); throw Object.assign(new Error("cancelled"), { aborted: signal.aborted }); });
    await assert.rejects(v.tts({ text: "Stop.", engine: "edge" }, { signal: ac.signal }), (e) => e.status === 499 && e.aborted === true && !e.fallback);
    assert.equal(n, 1);
    await assert.rejects(v.tts({ text: "Stop.", engine: "edge" }, { signal: AbortSignal.abort() }), (e) => e.aborted === true);
    assert.equal(n, 1, "an already-aborted request never opens a socket");
  });
  test("OpenAI TTS keeps its needsKey error (v2.2.1 privacy: no silent forward)", async () => {
    const v = svc(async () => ok);
    await assert.rejects(v.tts({ text: "Key?", engine: "openai" }), (e) => e.needsKey === true && e.status === 400);
  });
});

describe("POST /api/voice/tts: aborts follow the client (res close + !writableFinished)", () => {
  async function boot(edgeSynth) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v243-edge-"));
    const app = await startServer({
      port: 0, dataDir, swarmStatePath: path.join(dataDir, "shared-swarm.json"), homeDir: dataDir,
      discover: async () => ({ at: Date.now(), clis: {}, local: {}, providers: {} }),
      agyRunner: async () => ({ ok: false, error: "agy not installed", buckets: {}, providers: {} }),
      telemetryPaths: { claudeRl: path.join(dataDir, "n1.json"), fableRl: path.join(dataDir, "n2.json"), codexRl: path.join(dataDir, "n3.json"), codexSessions: path.join(dataDir, "ns") },
      metricsOptions: { gpuSampler: { start() {}, stop() {}, latest: () => null }, intervalMs: 50 },
      hardwareOptions: { probe: async () => ({ cpuModel: "T", cpuCores: 4, totalRamGb: 8, platform: "test", detectedAt: 1 }), freemem: () => 4e9, totalmem: () => 8e9, gpuLiveProbe: async () => ({ gpuPct: null, vramUsed: null }), gpuCacheMs: 0 },
      claudeUsageFetch: async () => { throw new Error("offline"); }, startScheduler: false, storageHygiene: false,
      requireAuth: true, accessToken: "v243-edge-token",
      voiceModelOptions: { fetchImpl: async () => { throw new Error("no network in tests"); }, platform: "win32", arch: "x64", emitEveryMs: 0 },
      edgeSynth,
    });
    const base = `http://127.0.0.1:${app.port}`;
    const post = (b, init = {}) => fetch(`${base}/api/voice/tts`, { method: "POST", headers: { "x-hivemind-token": "v243-edge-token", "content-type": "application/json" }, body: JSON.stringify(b), ...init });
    return { post, close: async () => { await app.close(); await rmDirRetry(dataDir); } };
  }

  test("a normal reply never aborts the synthesis; the timing header carries no text", async () => {
    let seen = null;
    const s = await boot(async (_t, { signal }) => { seen = signal; return { audio: Buffer.from("ID3full"), mime: "audio/mpeg", metrics: { handshakeMs: 4, firstByteMs: 9, totalMs: 20, attempts: 1 } }; });
    try {
      const r = await s.post({ text: "Complete please.", engine: "edge" });
      assert.equal(r.status, 200);
      assert.equal(Buffer.from(await r.arrayBuffer()).toString(), "ID3full");
      assert.equal(r.headers.get("x-voice-timing"), "handshake=4;first=9;total=20;attempts=1");
      await tick(30);
      assert.ok(seen && seen.aborted === false, "req close on normal completion must NOT abort");
    } finally { await s.close(); }
  });
  test("the client aborting the fetch aborts the server-side Edge synthesis (no retry)", async () => {
    let seen = null; let calls = 0; let abortedAt = 0;
    const s = await boot((_t, { signal }) => { calls++; seen = signal; return new Promise((_res, rej) => signal.addEventListener("abort", () => { abortedAt = Date.now(); rej(Object.assign(new Error("cancelled"), { aborted: true })); }, { once: true })); });
    try {
      const ac = new AbortController();
      const p = s.post({ text: "Abort me.", engine: "edge" }, { signal: ac.signal });
      for (let i = 0; i < 50 && !seen; i++) await tick(10);
      assert.ok(seen, "the synthesis started");
      ac.abort();
      await assert.rejects(p);
      for (let i = 0; i < 50 && !seen.aborted; i++) await tick(10);
      assert.equal(seen.aborted, true, "the Edge WebSocket signal follows the client");
      assert.ok(abortedAt > 0);
      await tick(30);
      assert.equal(calls, 1, "an abort is never retried");
    } finally { await s.close(); }
  });
});
