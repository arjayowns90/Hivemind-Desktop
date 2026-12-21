// v1.2.34 Voice + Dictation engine switchers and the one-click offline model downloader:
//  - sentence chunking + sentence-by-sentence streaming playback (first sentence plays before the rest is synthesized)
//  - voice / dictation settings persistence + legacy migration
//  - model manager (catalog, download with progress / size / sha512 checks, real .tar.bz2 + .tgz unpacking, remove)
//  - HTTP endpoints (/api/voice/models*, /api/voice/tts, /api/voice/stt) with offline fakes
//  - fallback planning (offline engine not downloaded -> Windows engine + inline notice) and the UI wiring
//  - Edge Online Sec-MS-GEC v2 token (vectors produced by the reference Python implementation)
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  takeSentences, splitSentences, createSentenceStreamer, planTts, planStt, nextTtsFallback, downsample, floatToPcm16Base64, rms, fmtBytes,
  TTS_ENGINE_IDS, STT_ENGINE_IDS,
} from "../web/voice_engines.js";
import { migrateVoice, normalizeUiSettings, StateStore, TTS_ENGINES, STT_ENGINES, DEFAULT_VOICE } from "../server/state_store.mjs";
import { MODEL_CATALOG, MODEL_HOSTS, OFFLINE_TTS, OFFLINE_STT, STREAMING_STT, SHERPA_VERSION, INSTALLED_MARKER, downloadPlan, resolveEngineFiles, engineConfig, createModelManager, defaultThreads } from "../server/voice_models.mjs";
import { bunzip2, extractArchiveSync, extractArchive, safeEntryPath } from "../server/untar.mjs";
import { pcmToWav, pcm16ToFloat, createSherpaHost } from "../server/sherpa_host.mjs";
import { secMsGecV2, edgeSsml, edgeAudioPayload, edgeSynthesize, EDGE_VOICES } from "../server/edge_tts.mjs";
import { TTS_MAX_CHARS } from "../server/voice.mjs";
import { startServer } from "../server/index.mjs";
import { rmDirRetry } from "../scripts/boot_probe.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const tmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `hmd-v1234-voice-${tag}-`));
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
function deferred() { let resolve; let reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }

// A real .tar.bz2 made with GNU tar + bzip2 -9: vits-piper-test/{model.onnx, tokens.txt, espeak-ng-data/phontab}
const FIXTURE_BZ2 = Buffer.from("QlpoOTFBWSZTWcocG9QAAUhfiM6QYAP/kCEAQAB3799QAADECDABGAGANNDRoxGQDQAaGGANNDRoxGQDQAaGCKgRkqfkFNPZRMajeqeiNPU8Kd/fzy+f9HccCFEvKQFysqBdn4fbhSSfKUSKaN54SyjWKVQCEIBaknjsib0hqe5r/U3J+42zCEPu47BX8exrrtTSCXQSIl6REkOYkrcc0hTx0SLVIXwEuvokktSlklrNJpAsE2NSNxcJNIHG1UnYSMcGsqzEmD23uZ8RT4OHmnHkR9OZd/BlJORZMeZona4eqbHHcvsP02kycMCg6p02c67+R0TGaZJknolkykvVOeCXlIpVLYJj1Tpode+Bt7KU7oh+VSCn/F3JFOFCQyhwb1A=", "base64");
const FIXTURE_PHONTAB = `${"z".repeat(3000)}hello hello hello hello hello hello`;

/** Minimal ustar writer (tests build .tgz runtimes / archives in memory). */
function makeTar(entries) {
  const blocks = [];
  for (const [name, body] of entries) {
    const data = body == null ? null : Buffer.from(body);
    const h = Buffer.alloc(512);
    h.write(name, 0, "utf8");
    h.write("0000644\0", 100); h.write("0000000\0", 108); h.write("0000000\0", 116);
    h.write(`${(data ? data.length : 0).toString(8).padStart(11, "0")}\0`, 124);
    h.write("00000000000\0", 136); h.write("        ", 148); h.write(data ? "0" : "5", 156); h.write("ustar\0", 257); h.write("00", 263);
    let sum = 0; for (const b of h) sum += b; h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    blocks.push(h);
    if (data) { blocks.push(data); const pad = (512 - (data.length % 512)) % 512; if (pad) blocks.push(Buffer.alloc(pad)); }
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}
const fakeResponse = (bytes, { status = 200, length = true } = {}) => new Response(bytes, { status, headers: length ? { "content-length": String(bytes.length) } : {} });

// ============================================================ sentences + streaming playback
describe("v1.2.34 sentence chunking", () => {
  test("takeSentences returns finished sentences and keeps the unfinished tail", () => {
    const r = takeSentences("Hello there. How are you? I am fin");
    assert.deepEqual(r.sentences, ["Hello there.", "How are you?"]);
    assert.equal(r.rest, "I am fin");
    assert.deepEqual(takeSentences("Line one\nLine two\n").sentences, ["Line one", "Line two"]);
    assert.deepEqual(takeSentences("Wow!! Really?! \"Yes.\" Next").sentences, ["Wow!!", "Really?!", "\"Yes.\""]);
  });
  test("abbreviations and decimals do not end a sentence", () => {
    assert.deepEqual(splitSentences("Ask Dr. Smith about e.g. version 3.5 today. Done now."), ["Ask Dr. Smith about e.g. version 3.5 today.", "Done now."]);
  });
  test("very long sentences are wrapped at a comma / space; tiny fragments merge into the next sentence", () => {
    const long = `${"word ".repeat(80)}end.`;
    const parts = splitSentences(long);
    assert.ok(parts.length >= 2 && parts.every((p) => p.length <= 280), parts.map((p) => p.length).join(","));
    assert.equal(parts.join(" ").replace(/\s+/g, " "), long.trim());
    assert.deepEqual(splitSentences("OK. The build passed and the tests are green."), ["OK. The build passed and the tests are green."]);
    assert.deepEqual(splitSentences(""), []);
    assert.deepEqual(splitSentences("No terminal punctuation"), ["No terminal punctuation"]);
  });
});

describe("v1.2.34 sentence-by-sentence streaming playback", () => {
  test("sentence 1 starts playing as soon as IT is synthesized - before later sentences finish", async () => {
    const synthCalls = []; const gates = []; const played = []; const log = [];
    const st = createSentenceStreamer({
      prefetch: 1,
      synth: (s) => { synthCalls.push(s); const d = deferred(); gates.push(d); return d.promise; },
      play: async (clip) => { played.push(clip); log.push(`play:${clip}`); },
      onFirstAudio: () => log.push("first"),
    });
    st.speakAll("First sentence here. Second sentence here. Third sentence here.");
    await tick();
    assert.deepEqual(synthCalls, ["First sentence here.", "Second sentence here."], "only sentence 1 + one prefetched sentence are synthesized up front");
    gates[0].resolve("clip1");
    await tick(); await tick();
    assert.deepEqual(played, ["clip1"], "sentence 1 plays while sentence 2 is still being synthesized");
    assert.equal(log[0], "first");
    assert.equal(synthCalls.length, 3, "sentence 3 is prefetched while sentence 2 is pending");
    gates[1].resolve("clip2"); gates[2].resolve("clip3");
    await tick(); await tick(); await tick();
    assert.deepEqual(played, ["clip1", "clip2", "clip3"], "order is kept");
  });
  test("push() streams text that arrives in pieces; end() flushes the tail; onDone fires once", async () => {
    const played = []; let done = 0;
    const st = createSentenceStreamer({ synth: async (s) => s, play: async (c) => { played.push(c); }, onDone: () => done++ });
    st.push("Hel"); st.push("lo world. Sec"); await tick();
    assert.deepEqual(played, ["Hello world."], "the finished sentence is spoken before the reply is complete");
    st.push("ond part"); st.end(); await tick(); await tick();
    assert.deepEqual(played, ["Hello world.", "Second part"]);
    assert.equal(done, 1);
  });
  test("cancel() stops at once, disposes synthesized clips and plays nothing more", async () => {
    const disposed = []; const played = []; const gate = deferred();
    const st = createSentenceStreamer({ synth: async (s) => `clip:${s}`, play: async (c) => { played.push(c); await gate.promise; }, dispose: (c) => disposed.push(c) });
    st.speakAll("One is here. Two is here. Three is here.");
    await tick(); await tick();
    assert.equal(played.length, 1);
    st.cancel(); gate.resolve(); await tick(); await tick();
    assert.equal(played.length, 1, "nothing plays after cancel");
    assert.ok(disposed.length >= 1, "clips are released (blob URLs revoked)");
    assert.equal(st.cancelled, true);
  });
  test("a synthesis error can switch engine and retry the SAME sentence (no words are dropped)", async () => {
    let engine = "kokoro"; const played = [];
    const st = createSentenceStreamer({
      synth: async (s) => { if (engine === "kokoro") throw new Error("not downloaded"); return `${engine}:${s}`; },
      play: async (c) => { played.push(c); },
      onError: () => { engine = "windows"; return "retry"; },
    });
    st.speakAll("Alpha sentence one. Beta sentence two.");
    for (let i = 0; i < 8; i++) await tick();
    assert.deepEqual(played, ["windows:Alpha sentence one.", "windows:Beta sentence two."]);
  });
  test("an unrecoverable error stops the stream (\"stop\")", async () => {
    let done = 0;
    const st = createSentenceStreamer({ synth: async () => { throw new Error("offline"); }, play: async () => {}, onError: () => "stop", onDone: () => done++ });
    st.speakAll("One sentence. Two sentence.");
    for (let i = 0; i < 5; i++) await tick();
    assert.equal(st.cancelled, true); assert.equal(done, 1);
  });
});

// ============================================================ fallback planning
describe("v1.2.34 engine fallback planning", () => {
  test("Voice Engine: offline engine without a download falls back to the Windows voice with an inline notice", () => {
    assert.deepEqual(planTts("kokoro", { ready: { kokoro: true } }), { engine: "kokoro", notice: null });
    const p = planTts("kokoro", { ready: {} });
    assert.equal(p.engine, "windows"); assert.match(p.notice, /Kokoro is not downloaded yet.*Windows voice.*Settings › Voice/);
    assert.equal(planTts("piper", { ready: { piper: false } }).engine, "windows", "offline choice never falls back to an online service");
    assert.deepEqual(planTts("edge"), { engine: "edge", notice: null });
    assert.deepEqual(planTts("gpt"), { engine: "edge", notice: null }, "GPT Voice's local fallback speaks with Edge Online");
    assert.deepEqual(planTts("windows"), { engine: "windows", notice: null });
    assert.equal(planTts("bogus").engine, "edge");
    const none = planTts("kokoro", { ready: {}, hasSpeechSynthesis: false });
    assert.equal(none.engine, null); assert.match(none.notice, /No Windows voice/);
    assert.equal(nextTtsFallback("edge"), "windows"); assert.equal(nextTtsFallback("windows"), null); assert.equal(nextTtsFallback("kokoro", { hasSpeechSynthesis: false }), null);
  });
  test("Dictation Engine: offline engine without a download falls back to Windows dictation with an inline notice", () => {
    assert.deepEqual(planStt("parakeet", { ready: { parakeet: true } }), { engine: "parakeet", notice: null, streaming: false });
    assert.deepEqual(planStt("zipformer", { ready: { zipformer: true } }), { engine: "zipformer", notice: null, streaming: true });
    assert.deepEqual(planStt("moonshine", { ready: { moonshine: true } }), { engine: "moonshine", notice: null, streaming: true });
    const w = planStt("whisper", { ready: {} });
    assert.equal(w.engine, "windows"); assert.match(w.notice, /Whisper is not downloaded yet - using Windows dictation/);
    const none = planStt("whisper", { ready: {}, hasSpeechRecognition: false });
    assert.equal(none.engine, null); assert.match(none.notice, /not available here either/);
    assert.equal(planStt("windows").engine, "windows"); assert.equal(planStt("windows").notice, null);
  });
  test("engine id lists match between browser and server", () => {
    assert.deepEqual([...TTS_ENGINE_IDS].sort(), [...TTS_ENGINES].sort());
    assert.deepEqual([...STT_ENGINE_IDS].sort(), [...STT_ENGINES].sort());
    assert.deepEqual(OFFLINE_TTS, ["kokoro", "piper"]);
    assert.deepEqual(OFFLINE_STT, ["parakeet", "whisper", "zipformer", "moonshine"]);
    assert.deepEqual(STREAMING_STT, ["zipformer", "moonshine"]);
  });
});

// ============================================================ PCM helpers
describe("v1.2.34 dictation audio helpers", () => {
  test("48 kHz mic audio is downsampled to 16 kHz and round-trips through base64 16-bit PCM to the server", () => {
    const src = new Float32Array(4800).map((_, i) => Math.sin(i / 10) * 0.5);
    const d = downsample(src, 48000, 16000);
    assert.equal(d.length, 1600);
    const back = pcm16ToFloat(Buffer.from(floatToPcm16Base64(d), "base64"));
    assert.equal(back.length, 1600);
    for (let i = 0; i < back.length; i += 97) assert.ok(Math.abs(back[i] - d[i]) < 1e-3, `sample ${i}`);
    assert.deepEqual([...pcm16ToFloat(Buffer.from(floatToPcm16Base64(new Float32Array([1, -1, 0])), "base64"))].map((x) => Math.round(x * 1000) / 1000), [1, -1, 0]);
    assert.equal(rms(new Float32Array([0.5, -0.5])), 0.5);
  });
  test("pcmToWav writes a valid 16-bit mono WAV header", () => {
    const w = pcmToWav(new Float32Array([0, 1, -1]), 24000);
    assert.equal(w.subarray(0, 4).toString(), "RIFF"); assert.equal(w.subarray(8, 12).toString(), "WAVE");
    assert.equal(w.readUInt32LE(24), 24000); assert.equal(w.readUInt16LE(34), 16); assert.equal(w.readUInt32LE(40), 6);
    assert.equal(w.readInt16LE(46), 32767); assert.equal(w.readInt16LE(48), -32768);
    assert.equal(fmtBytes(103_248_205), "98 MB"); assert.equal(fmtBytes(1.5 * 1024 ** 3), "1.5 GB");
  });
});

// ============================================================ settings persistence
describe("v1.2.34 voice / dictation settings persistence", () => {
  test("defaults + legacy migration: realtime -> GPT Voice, local -> Windows voice (no surprise online calls)", () => {
    assert.equal(DEFAULT_VOICE.ttsEngine, "gpt"); assert.equal(DEFAULT_VOICE.sttEngine, "windows");
    assert.equal(migrateVoice({ mode: "local" }).ttsEngine, "windows");
    assert.equal(migrateVoice({ mode: "realtime" }).ttsEngine, "gpt");
    assert.deepEqual(migrateVoice({ ttsEngine: "kokoro", sttEngine: "parakeet", edgeVoice: "en-GB-SoniaNeural" }), { ...DEFAULT_VOICE, mode: "local", ttsEngine: "kokoro", sttEngine: "parakeet", edgeVoice: "en-GB-SoniaNeural" });
    assert.equal(migrateVoice({ ttsEngine: "nope", sttEngine: "nope", edgeVoice: "<script>" }).ttsEngine, "gpt");
    assert.equal(migrateVoice({ sttEngine: "nope" }).sttEngine, "windows");
    assert.equal(migrateVoice({ edgeVoice: "<script>" }).edgeVoice, DEFAULT_VOICE.edgeVoice);
  });
  test("normalizeUiSettings validates engines and keeps mode in sync with GPT Voice", () => {
    const cur = { voice: migrateVoice({}) };
    assert.equal(normalizeUiSettings({ voice: { ttsEngine: "edge" } }, cur).voice.mode, "local");
    assert.equal(normalizeUiSettings({ voice: { ttsEngine: "gpt" } }, { voice: migrateVoice({ ttsEngine: "piper" }) }).voice.mode, "realtime");
    assert.equal(normalizeUiSettings({ voice: { mode: "local" } }, cur).voice.ttsEngine, "windows", "an old client that only sends mode still works");
    assert.equal(normalizeUiSettings({ voice: { mode: "realtime" } }, { voice: migrateVoice({ ttsEngine: "kokoro" }) }).voice.ttsEngine, "gpt");
    assert.equal(normalizeUiSettings({ voice: { mode: "realtime", ttsEngine: "edge" } }, cur).voice.mode, "local", "an explicit ttsEngine wins");
    for (const bad of [{ ttsEngine: "siri" }, { sttEngine: "dragon" }, { edgeVoice: "x" }, { edgeVoice: 5 }]) assert.throws(() => normalizeUiSettings({ voice: bad }, cur), /voice\./, JSON.stringify(bad));
  });
  test("POST /api/voice/settings + /api/settings persist the engines to state.json and survive a restart", async () => {
    const dataDir = tmp("persist");
    const boot = () => startServer({
      port: 0, dataDir, swarmStatePath: path.join(dataDir, "shared-swarm.json"), homeDir: dataDir,
      discover: async () => ({ at: Date.now(), clis: {}, local: {}, providers: {} }),
      agyRunner: async () => ({ ok: false, error: "agy not installed", buckets: {}, providers: {} }),
      telemetryPaths: { claudeRl: path.join(dataDir, "n1.json"), fableRl: path.join(dataDir, "n2.json"), codexRl: path.join(dataDir, "n3.json"), codexSessions: path.join(dataDir, "ns") },
      metricsOptions: { gpuSampler: { start() {}, stop() {}, latest: () => null }, intervalMs: 50 },
      hardwareOptions: { probe: async () => ({ cpuModel: "T", cpuCores: 4, totalRamGb: 8, platform: "test", detectedAt: 1 }), freemem: () => 4e9, totalmem: () => 8e9, gpuLiveProbe: async () => ({ gpuPct: null, vramUsed: null }), gpuCacheMs: 0 },
      claudeUsageFetch: async () => { throw new Error("offline"); }, startScheduler: false, requireAuth: false,
      voiceModelOptions: { fetchImpl: async () => { throw new Error("no network in tests"); } },
    });
    let app = await boot();
    try {
      const base = `http://127.0.0.1:${app.port}`;
      const post = (p, b) => fetch(`${base}${p}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });
      let s = await (await post("/api/voice/settings", { ttsEngine: "piper", sttEngine: "zipformer", edgeVoice: "en-GB-RyanNeural" })).json();
      assert.equal(s.ttsEngine, "piper"); assert.equal(s.sttEngine, "zipformer"); assert.equal(s.edgeVoice, "en-GB-RyanNeural"); assert.equal(s.mode, "local");
      assert.deepEqual(s.modelsReady, { kokoro: false, piper: false, parakeet: false, whisper: false, zipformer: false, moonshine: false });
      assert.ok(s.edgeVoices.includes("en-US-EmmaMultilingualNeural")); assert.deepEqual(s.streamingStt, ["zipformer", "moonshine"]);
      assert.equal((await post("/api/voice/settings", { ttsEngine: "siri" })).status, 400);
      assert.equal((await post("/api/settings", { voice: { ttsEngine: "kokoro", sttEngine: "whisper" } })).status, 200, "the Settings Save path");
      await app.close();
      const diskStore = new StateStore({ dataDir, swarmStatePath: path.join(dataDir, "swarm.json") });
      let disk;
      try { disk = diskStore.state.settings.voice; } finally { diskStore.close(); }
      assert.equal(disk.ttsEngine, "kokoro"); assert.equal(disk.sttEngine, "whisper"); assert.equal(disk.edgeVoice, "en-GB-RyanNeural");
      app = await boot();
      s = await (await fetch(`http://127.0.0.1:${app.port}/api/voice/status`)).json();
      assert.equal(s.ttsEngine, "kokoro"); assert.equal(s.sttEngine, "whisper"); assert.equal(s.mode, "local");
      assert.equal(new StateStore({ dataDir: tmp("legacy"), swarmStatePath: path.join(tmp("legacy2"), "s.json") }).state.settings.voice.ttsEngine, "gpt");
    } finally { await app.close(); await rmDirRetry(dataDir); }
  });
});

// ============================================================ archives
describe("v1.2.34 pure-JS unpacker (Windows tar.exe has no bzip2)", () => {
  test("a real bzip2 -9 tar unpacks byte-exact (block + stream CRCs verified)", () => {
    const chunks = []; let pos = 0;
    bunzip2((buf) => { const n = Math.min(buf.length, FIXTURE_BZ2.length - pos); FIXTURE_BZ2.copy(buf, 0, pos, pos + n); pos += n; return n; }, (c) => chunks.push(c));
    const tarBytes = Buffer.concat(chunks);
    assert.equal(tarBytes.length % 512, 0);
    const dest = tmp("bz2"); const file = path.join(dest, "fx.tar.bz2"); fs.writeFileSync(file, FIXTURE_BZ2);
    const out = path.join(dest, "out");
    const st = extractArchiveSync(file, out);
    assert.equal(st.files, 3);
    assert.equal(fs.readFileSync(path.join(out, "vits-piper-test", "model.onnx"), "utf8"), "fake-onnx");
    assert.equal(fs.readFileSync(path.join(out, "vits-piper-test", "tokens.txt"), "utf8"), "a 1\nb 2\n");
    assert.equal(fs.readFileSync(path.join(out, "vits-piper-test", "espeak-ng-data", "phontab"), "utf8"), FIXTURE_PHONTAB, "long runs (RLE) decode exactly");
    fs.rmSync(dest, { recursive: true, force: true });
  });
  test("a corrupted bzip2 byte is caught by the CRC; non-bzip2 input is refused", () => {
    const bad = Buffer.from(FIXTURE_BZ2); bad[bad.length - 40] ^= 0x55;
    let pos = 0;
    assert.throws(() => bunzip2((buf) => { const n = Math.min(buf.length, bad.length - pos); bad.copy(buf, 0, pos, pos + n); pos += n; return n; }, () => {}), /bzip2|CRC/);
    assert.throws(() => bunzip2(() => 0, () => {}), /not a bzip2 file/);
  });
  test("gzip tar (npm .tgz) unpacks in a worker thread; path traversal entries are refused", async () => {
    const dest = tmp("tgz");
    const tgz = path.join(dest, "x.tgz"); fs.writeFileSync(tgz, zlib.gzipSync(makeTar([["package/", null], ["package/index.js", "module.exports = 1;"]])));
    const st = await extractArchive(tgz, path.join(dest, "out"));
    assert.equal(st.files, 1);
    assert.equal(fs.readFileSync(path.join(dest, "out", "package", "index.js"), "utf8"), "module.exports = 1;");
    const evil = path.join(dest, "evil.tar"); fs.writeFileSync(evil, makeTar([["../escape.txt", "x"]]));
    await assert.rejects(extractArchive(evil, path.join(dest, "out2")), /unsafe path/);
    assert.equal(fs.existsSync(path.join(dest, "escape.txt")), false);
    assert.throws(() => safeEntryPath(dest, "C:/Windows/x"), /unsafe/); assert.throws(() => safeEntryPath(dest, "/etc/passwd"), /unsafe/);
    assert.equal(safeEntryPath(dest, "./"), null);
    fs.rmSync(dest, { recursive: true, force: true });
  });
});

// ============================================================ model manager
// Fake engine archives with the real file layouts (top folder "eng-x").
const ENGINE_FILES = {
  piper: ["en.onnx", "tokens.txt", "espeak-ng-data/phontab"], kokoro: ["model.int8.onnx", "voices.bin", "tokens.txt", "espeak-ng-data/phontab"],
  parakeet: ["encoder.int8.onnx", "decoder.int8.onnx", "joiner.int8.onnx", "tokens.txt"], whisper: ["base.en-encoder.int8.onnx", "base.en-decoder.int8.onnx", "base.en-tokens.txt"],
  zipformer: ["encoder-epoch-99-avg-1.int8.onnx", "decoder-epoch-99-avg-1.onnx", "joiner-epoch-99-avg-1.int8.onnx", "tokens.txt"],
  moonshine: ["preprocess.onnx", "encode.int8.onnx", "uncached_decode.int8.onnx", "cached_decode.int8.onnx", "tokens.txt"],
};
const ENGINE_TGZ = Object.fromEntries(Object.entries(ENGINE_FILES).map(([id, files]) => [id, zlib.gzipSync(makeTar([["eng-x/", null], ...files.map((n) => [`eng-x/${n}`, `${id}:${n}`])]))]));
const PIPER_TAR_GZ = ENGINE_TGZ.piper;
const RUNTIME_TGZ = zlib.gzipSync(makeTar([["package/", null], ["package/sherpa-onnx.js", "module.exports = {};"]]));
const sri = (buf) => `sha512-${crypto.createHash("sha512").update(buf).digest("base64")}`;
const testPlan = (overrides = {}) => (id) => {
  if (id === "runtime") return [{ url: "https://registry.npmjs.org/fake/-/rt.tgz", bytes: RUNTIME_TGZ.length, integrity: overrides.integrity || sri(RUNTIME_TGZ), layout: "npm", into: "node_modules/sherpa-onnx-node" }];
  return [{ url: overrides.url || `https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/${id}.tar.gz`, bytes: overrides.bytes ?? ENGINE_TGZ[id].length, layout: "top", top: "eng-x", into: "." }];
};
const fakeFetch = (log = []) => async (url) => { log.push(url); return fakeResponse(url.endsWith("rt.tgz") ? RUNTIME_TGZ : ENGINE_TGZ[path.basename(new URL(url).pathname, ".tar.gz")] || PIPER_TAR_GZ); };
const waitIdle = async (mm) => { for (let i = 0; i < 4; i++) { await mm.idle(); await tick(5); } };

describe("v1.2.34 one-click model manager", () => {
  test("catalog: every engine has a pinned official URL + size; the runtime is sha512-pinned sherpa-onnx 1.x", () => {
    assert.match(SHERPA_VERSION, /^1\.\d+\.\d+$/, "2.x dropped the espeak phonemizer Kokoro / Piper need");
    const rt = downloadPlan("runtime", { platform: "win32", arch: "x64" });
    assert.equal(rt.length, 2);
    for (const s of rt) { assert.match(s.integrity, /^sha512-/); assert.ok(s.bytes > 0); assert.equal(new URL(s.url).hostname, "registry.npmjs.org"); }
    for (const m of MODEL_CATALOG.filter((x) => x.kind !== "runtime")) {
      const [s] = downloadPlan(m.id);
      assert.ok(MODEL_HOSTS.includes(new URL(s.url).hostname), m.id); assert.match(s.url, /^https:\/\/github\.com\/k2-fsa\/sherpa-onnx\/releases\/download\//);
      assert.ok(s.bytes > 1e6, m.id); assert.ok(s.top, m.id);
    }
    assert.throws(() => downloadPlan("runtime", { platform: "linux", arch: "arm64" }), /Windows x64 only/);
    assert.throws(() => downloadPlan("../../evil"), /unknown voice model/);
    assert.ok(defaultThreads(16) <= 4 && defaultThreads(1) === 1);
  });
  test("resolveEngineFiles + engineConfig pick the right files (real archive layouts)", () => {
    assert.deepEqual(resolveEngineFiles("kokoro", ["LICENSE", "model.int8.onnx", "voices.bin", "tokens.txt", "espeak-ng-data"]).files, { model: "model.int8.onnx", voices: "voices.bin", tokens: "tokens.txt", dataDir: "espeak-ng-data" });
    assert.equal(resolveEngineFiles("piper", ["en_US-lessac-medium.onnx", "en_US-lessac-medium.onnx.json", "tokens.txt", "espeak-ng-data"]).files.model, "en_US-lessac-medium.onnx");
    assert.deepEqual(resolveEngineFiles("whisper", ["base.en-decoder.int8.onnx", "base.en-decoder.onnx", "base.en-encoder.int8.onnx", "base.en-encoder.onnx", "base.en-tokens.txt"]).files, { encoder: "base.en-encoder.int8.onnx", decoder: "base.en-decoder.int8.onnx", tokens: "base.en-tokens.txt" });
    const z = resolveEngineFiles("zipformer", ["decoder-epoch-99-avg-1.int8.onnx", "decoder-epoch-99-avg-1.onnx", "encoder-epoch-99-avg-1.int8.onnx", "encoder-epoch-99-avg-1.onnx", "joiner-epoch-99-avg-1.int8.onnx", "joiner-epoch-99-avg-1.onnx", "tokens.txt"]).files;
    assert.deepEqual(z, { encoder: "encoder-epoch-99-avg-1.int8.onnx", decoder: "decoder-epoch-99-avg-1.onnx", joiner: "joiner-epoch-99-avg-1.int8.onnx", tokens: "tokens.txt" });
    assert.equal(resolveEngineFiles("moonshine", ["cached_decode.int8.onnx", "encode.int8.onnx", "preprocess.onnx", "tokens.txt", "uncached_decode.int8.onnx"]).ok, true);
    const pk = resolveEngineFiles("parakeet", ["decoder.int8.onnx", "encoder.int8.onnx", "joiner.int8.onnx", "tokens.txt"]);
    assert.equal(pk.ok, true); assert.equal(engineConfig("parakeet", "D", pk.files).config.modelConfig.modelType, "nemo_transducer");
    assert.equal(engineConfig("zipformer", "D", z).kind, "online"); assert.equal(engineConfig("kokoro", "D", { model: "m", voices: "v", tokens: "t", dataDir: "e" }).kind, "tts");
    assert.deepEqual(resolveEngineFiles("parakeet", ["tokens.txt"]).missing, ["encoder", "decoder", "joiner"]);
  });
  test("download: runtime is queued first, progress events stream, files land in <modelsDir>/<id>, remove deletes them", async () => {
    const modelsDir = path.join(tmp("mm"), "models"); const urls = []; const events = [];
    const mm = createModelManager({ modelsDir, fetchImpl: fakeFetch(urls), plan: testPlan(), emit: (s) => events.push(s), emitEveryMs: 0, platform: "win32", arch: "x64" });
    assert.equal(mm.status().find((x) => x.id === "piper").state, "not_installed");
    assert.throws(() => mm.engineSetup("piper"), (e) => e.status === 409 && e.needsDownload === "piper");
    const st = mm.download("piper");
    assert.equal(st.find((x) => x.id === "runtime").state, "queued"); assert.equal(st.find((x) => x.id === "piper").state, "queued");
    await waitIdle(mm);
    assert.deepEqual(urls.map((u) => path.basename(u)), ["rt.tgz", "piper.tar.gz"], "runtime first, then the engine");
    const states = new Set(events.flat().filter((x) => x.id === "piper").map((x) => x.state));
    for (const s of ["queued", "downloading", "extracting", "installed"]) assert.ok(states.has(s), `progress event ${s}`);
    const piper = mm.status().find((x) => x.id === "piper");
    assert.equal(piper.installed, true); assert.equal(piper.progress, 1); assert.ok(piper.diskBytes > 0);
    assert.ok(fs.existsSync(path.join(modelsDir, "piper", "en.onnx"))); assert.ok(fs.existsSync(path.join(modelsDir, "piper", INSTALLED_MARKER)));
    assert.ok(fs.existsSync(path.join(modelsDir, "runtime", "node_modules", "sherpa-onnx-node", "sherpa-onnx.js")));
    assert.deepEqual(fs.readdirSync(modelsDir).sort(), ["piper", "runtime"], "no .part / .staging leftovers");
    assert.equal(mm.readyMap().piper, true); assert.equal(mm.readyMap().kokoro, false);
    const setup = mm.engineSetup("piper");
    assert.equal(setup.kind, "tts"); assert.equal(setup.config.model.vits.model, path.join(modelsDir, "piper", "en.onnx"));
    let stopped = 0;
    const mm2 = createModelManager({ modelsDir, plan: testPlan(), beforeRemove: async () => { stopped++; }, platform: "win32", arch: "x64" });
    await mm2.remove("piper");
    assert.equal(stopped, 1, "the offline worker is stopped first (Windows file locks)");
    assert.equal(fs.existsSync(path.join(modelsDir, "piper")), false); assert.equal(mm2.readyMap().piper, false);
    await assert.rejects(mm2.remove("../x"), /unknown voice model/);
    await rmDirRetry(path.dirname(modelsDir));
  });
  test("bad downloads fail cleanly: sha512 mismatch, size mismatch, foreign host, HTTP error - nothing half-installed", async () => {
    const modelsDir = path.join(tmp("mmbad"), "models");
    const a = createModelManager({ modelsDir, fetchImpl: fakeFetch(), plan: testPlan({ integrity: sri(Buffer.from("other")) }), platform: "win32", arch: "x64" });
    a.download("runtime"); await waitIdle(a);
    const rt = a.status().find((x) => x.id === "runtime");
    assert.equal(rt.state, "error"); assert.match(rt.error, /integrity/); assert.equal(fs.existsSync(path.join(modelsDir, "runtime")), false);
    const b = createModelManager({ modelsDir, fetchImpl: fakeFetch(), plan: testPlan({ bytes: 999 }), platform: "win32", arch: "x64" });
    fs.mkdirSync(path.join(modelsDir, "runtime"), { recursive: true }); fs.writeFileSync(path.join(modelsDir, "runtime", INSTALLED_MARKER), "{}");
    b.download("piper"); await waitIdle(b);
    assert.match(b.status().find((x) => x.id === "piper").error, /size/);
    const c = createModelManager({ modelsDir, fetchImpl: fakeFetch(), plan: testPlan({ url: "https://evil.example/piper.tar.gz" }), platform: "win32", arch: "x64" });
    c.download("piper"); await waitIdle(c);
    assert.match(c.status().find((x) => x.id === "piper").error, /refusing to download from evil\.example/);
    const d = createModelManager({ modelsDir, fetchImpl: async () => fakeResponse(Buffer.alloc(0), { status: 404 }), plan: testPlan(), platform: "win32", arch: "x64" });
    d.download("piper"); await waitIdle(d);
    assert.match(d.status().find((x) => x.id === "piper").error, /HTTP 404/);
    assert.deepEqual(fs.readdirSync(modelsDir).sort(), ["runtime"], "no partial engine folders");
    const e = createModelManager({ modelsDir, platform: "linux", arch: "arm64" });
    assert.throws(() => e.download("piper"), /Windows x64 only/);
    assert.equal(e.status()[0].supported, false);
    await rmDirRetry(path.dirname(modelsDir));
  });
  test("models are stored under the app data folder, never inside the app / repo", () => {
    const src = read("server/index.mjs");
    assert.match(src, /voiceModelOptions\.modelsDir \|\| path\.join\(dataDir, "models"\)/);
    assert.doesNotMatch(src, /path\.join\(ROOT, "models"\)/);
    assert.ok(!fs.existsSync(path.join(ROOT, "models")), "no models folder in the repo");
  });
});

// ============================================================ HTTP endpoints
function fakeSherpa() {
  const sessions = new Map(); const calls = [];
  return {
    calls,
    async tts(setup, text) { calls.push(["tts", setup.id, text]); return { samples: new Float32Array([0, 0.25, -0.25, 0]), sampleRate: 22050 }; },
    async stt(setup, samples, sr) { calls.push(["stt", setup.id, samples.length, sr]); return { text: `heard ${samples.length} samples` }; },
    async streamPush(setup, session, samples, sr, { final, rolling }) {
      calls.push(["push", setup.id, session, samples.length, final, rolling]);
      const n = (sessions.get(session) || 0) + samples.length; sessions.set(session, n);
      if (final) { sessions.delete(session); return { text: `final ${n}`, partial: `final ${n}` }; }
      return { partial: `partial ${n}` };
    },
    async streamDrop(session) { sessions.delete(session); return {}; },
    async stop() { calls.push(["stop"]); }, running: false,
  };
}
async function bootVoiceServer({ edgeSynth } = {}) {
  const dataDir = tmp("api");
  const sherpa = fakeSherpa();
  const app = await startServer({
    port: 0, dataDir, swarmStatePath: path.join(dataDir, "shared-swarm.json"), homeDir: dataDir,
    discover: async () => ({ at: Date.now(), clis: {}, local: {}, providers: {} }),
    agyRunner: async () => ({ ok: false, error: "agy not installed", buckets: {}, providers: {} }),
    telemetryPaths: { claudeRl: path.join(dataDir, "n1.json"), fableRl: path.join(dataDir, "n2.json"), codexRl: path.join(dataDir, "n3.json"), codexSessions: path.join(dataDir, "ns") },
    metricsOptions: { gpuSampler: { start() {}, stop() {}, latest: () => null }, intervalMs: 50 },
    hardwareOptions: { probe: async () => ({ cpuModel: "T", cpuCores: 4, totalRamGb: 8, platform: "test", detectedAt: 1 }), freemem: () => 4e9, totalmem: () => 8e9, gpuLiveProbe: async () => ({ gpuPct: null, vramUsed: null }), gpuCacheMs: 0 },
    claudeUsageFetch: async () => { throw new Error("offline"); }, startScheduler: false,
    requireAuth: true, accessToken: "v1234-voice-token",
    voiceModelOptions: { fetchImpl: fakeFetch(), plan: testPlan(), platform: "win32", arch: "x64", emitEveryMs: 0 },
    sherpaHost: sherpa,
    edgeSynth: edgeSynth || (async (text, { voice }) => ({ audio: Buffer.from(`ID3-mp3:${voice}:${text}`), mime: "audio/mpeg" })),
  });
  const base = `http://127.0.0.1:${app.port}`;
  const H = { "x-hivemind-token": "v1234-voice-token", "content-type": "application/json" };
  const post = (p, b) => fetch(`${base}${p}`, { method: "POST", headers: H, body: JSON.stringify(b) });
  const get = (p) => fetch(`${base}${p}`, { headers: H });
  return { app, dataDir, sherpa, post, get, base, close: async () => { await app.close(); await rmDirRetry(dataDir); } };
}

describe("v1.2.34 voice model + engine endpoints", () => {
  test("GET /api/voice/models lists every engine with state / size / progress; endpoints need the access token", async () => {
    const s = await bootVoiceServer();
    try {
      assert.equal((await fetch(`${s.base}/api/voice/models`)).status, 401);
      const r = await (await s.get("/api/voice/models")).json();
      assert.deepEqual(r.models.map((m) => m.id), ["runtime", "kokoro", "piper", "parakeet", "whisper", "zipformer", "moonshine"]);
      for (const m of r.models) { assert.equal(m.state, "not_installed"); assert.equal(m.installed, false); assert.ok(m.bytes > 0); assert.equal(m.progress, 0); assert.ok("receivedBytes" in m && "totalBytes" in m); }
      assert.equal(r.ready.kokoro, false);
      assert.equal((await s.post("/api/voice/models/download", { id: "bogus" })).status, 400);
    } finally { await s.close(); }
  });
  test("one-click download -> installed (+ runtime) -> status ready -> remove; models live in <dataDir>/models", async () => {
    const s = await bootVoiceServer();
    try {
      const d = await (await s.post("/api/voice/models/download", { id: "piper" })).json();
      assert.ok(["queued", "downloading", "extracting"].includes(d.models.find((m) => m.id === "piper").state));
      let ready = false;
      for (let i = 0; i < 100 && !ready; i++) { await tick(20); ready = (await (await s.get("/api/voice/models")).json()).ready.piper; }
      assert.equal(ready, true);
      assert.ok(fs.existsSync(path.join(s.dataDir, "models", "piper", "tokens.txt")));
      assert.equal((await (await s.get("/api/voice/status")).json()).modelsReady.piper, true);
      const rm = await (await s.post("/api/voice/models/remove", { id: "piper" })).json();
      assert.equal(rm.models.find((m) => m.id === "piper").state, "not_installed");
      assert.deepEqual(s.sherpa.calls.at(-1), ["stop"], "worker stopped before deleting");
      assert.equal(fs.existsSync(path.join(s.dataDir, "models", "piper")), false);
    } finally { await s.close(); }
  });
  test("POST /api/voice/tts: Edge Online returns MP3 now; offline engines 409 with needsDownload + fallback until downloaded", async () => {
    const s = await bootVoiceServer();
    try {
      const r = await s.post("/api/voice/tts", { text: "Hello there.", engine: "edge" });
      assert.equal(r.status, 200); assert.equal(r.headers.get("content-type"), "audio/mpeg"); assert.equal(r.headers.get("x-voice-engine"), "edge");
      assert.equal(Buffer.from(await r.arrayBuffer()).toString(), "ID3-mp3:en-US-EmmaMultilingualNeural:Hello there.");
      const k = await s.post("/api/voice/tts", { text: "Hi.", engine: "kokoro" });
      assert.equal(k.status, 409); const kj = await k.json();
      assert.equal(kj.needsDownload, "kokoro"); assert.equal(kj.fallback, "windows"); assert.match(kj.error, /Kokoro is not downloaded yet/);
      assert.equal((await s.post("/api/voice/tts", { text: "" })).status, 400);
      assert.equal((await s.post("/api/voice/tts", { text: "x".repeat(TTS_MAX_CHARS + 1), engine: "edge" })).status, 400);
      assert.equal((await s.post("/api/voice/tts", { text: "Hi.", engine: "windows" })).status, 400, "the Windows voice is played by the browser");
      // download Piper, then it speaks WAV through the (fake) offline worker
      await s.post("/api/voice/models/download", { id: "piper" });
      for (let i = 0; i < 100 && !(await (await s.get("/api/voice/models")).json()).ready.piper; i++) await tick(20);
      const p = await s.post("/api/voice/tts", { text: "Offline hello.", engine: "piper" });
      assert.equal(p.status, 200); assert.equal(p.headers.get("content-type"), "audio/wav");
      const wav = Buffer.from(await p.arrayBuffer()); assert.equal(wav.subarray(0, 4).toString(), "RIFF"); assert.equal(wav.readUInt32LE(24), 22050);
      assert.deepEqual(s.sherpa.calls.find((c) => c[0] === "tts"), ["tts", "piper", "Offline hello."]);
      // the saved engine is used when the client does not name one (GPT Voice -> Edge)
      await s.post("/api/voice/settings", { ttsEngine: "gpt" });
      assert.equal((await s.post("/api/voice/tts", { text: "Default." })).headers.get("x-voice-engine"), "edge");
    } finally { await s.close(); }
  });
  test("Edge failure returns 502 with fallback: windows (client then speaks with the Windows voice)", async () => {
    const s = await bootVoiceServer({ edgeSynth: async () => { throw new Error("Edge voice connection failed"); } });
    try {
      const r = await s.post("/api/voice/tts", { text: "Hello.", engine: "edge" });
      assert.equal(r.status, 502); const j = await r.json(); assert.equal(j.fallback, "windows"); assert.match(j.error, /Edge voice/);
    } finally { await s.close(); }
  });
  test("POST /api/voice/stt: 409 until downloaded; push-to-talk one-shot; streaming sessions return live partials then final text", async () => {
    const s = await bootVoiceServer();
    try {
      const pcm = floatToPcm16Base64(new Float32Array(1600));
      const n = await s.post("/api/voice/stt", { engine: "parakeet", pcm, final: true });
      assert.equal(n.status, 409); const nj = await n.json(); assert.equal(nj.needsDownload, "parakeet"); assert.equal(nj.fallback, "windows");
      assert.equal((await s.post("/api/voice/stt", { engine: "windows", pcm, final: true })).status, 400);
      for (const id of ["parakeet", "zipformer"]) {
        await s.post("/api/voice/models/download", { id });
        for (let i = 0; i < 100 && !(await (await s.get("/api/voice/models")).json()).ready[id]; i++) await tick(20);
      }
      const one = await (await s.post("/api/voice/stt", { engine: "parakeet", pcm, final: true })).json();
      assert.equal(one.text, "heard 1600 samples");
      const p1 = await (await s.post("/api/voice/stt", { engine: "zipformer", session: "sess-abcdef12", pcm, final: false })).json();
      assert.equal(p1.partial, "partial 1600");
      const p2 = await (await s.post("/api/voice/stt", { engine: "zipformer", session: "sess-abcdef12", pcm, final: false })).json();
      assert.equal(p2.partial, "partial 3200", "live partial words grow while you speak");
      const fin = await (await s.post("/api/voice/stt", { engine: "zipformer", session: "sess-abcdef12", pcm: "", final: true })).json();
      assert.equal(fin.text, "final 3200");
      assert.ok(s.sherpa.calls.some((c) => c[0] === "push" && c[5] === true), "streaming engines use rolling partials");
      assert.equal((await s.post("/api/voice/stt", { engine: "parakeet", session: "sess-abcdef12", pcm, final: false })).status, 200, "a new session id is fine");
      const big = await s.post("/api/voice/stt", { engine: "parakeet", pcm: "A".repeat(5_200_000), final: true });
      assert.equal(big.status, 413);
    } finally { await s.close(); }
  });
});

// ============================================================ hidden worker host
describe("v1.2.34 offline voice worker host", () => {
  test("forks ONE hidden worker (windowsHide, advanced IPC), reuses it, and stops it on demand", async () => {
    const forks = [];
    const fakeChild = () => {
      const handlers = {}; const c = {
        sent: [], on(ev, fn) { (handlers[ev] ||= []).push(fn); return c; }, once(ev, fn) { return c.on(ev, fn); },
        send(m) { c.sent.push(m); setImmediate(() => (handlers.message || []).forEach((f) => f({ id: m.id, ok: true, text: `ok:${m.op}` }))); },
        disconnect() { setImmediate(() => (handlers.exit || []).forEach((f) => f(0))); }, kill() {}, stderr: { on() {} },
      };
      return c;
    };
    const host = createSherpaHost({ runtimeDir: () => "RT", forkImpl: (file, args, opts) => { forks.push({ file, opts }); return fakeChild(); } });
    const setup = { id: "moonshine", kind: "offline", config: {} };
    assert.equal((await host.stt(setup, new Float32Array(4), 16000)).text, "ok:stt");
    await host.tts({ id: "piper", config: {} }, "hi");
    assert.equal(forks.length, 1, "one worker, reused");
    assert.equal(forks[0].opts.windowsHide, true); assert.equal(forks[0].opts.serialization, "advanced");
    assert.equal(forks[0].opts.env.HMD_SHERPA_RUNTIME, "RT"); assert.equal(forks[0].opts.env.HIVEMIND_ACCESS_TOKEN, undefined);
    assert.match(forks[0].file, /sherpa_worker\.cjs$/);
    assert.equal(host.running, true); await host.stop(); assert.equal(host.running, false);
  });
  test("the worker never loads sherpa-onnx from the app folder - only from the downloaded runtime", () => {
    const w = read("server/sherpa_worker.cjs");
    assert.match(w, /process\.env\.HMD_SHERPA_RUNTIME/); assert.match(w, /node_modules", "sherpa-onnx-node", "sherpa-onnx\.js"/);
    assert.doesNotMatch(read("package.json"), /sherpa-onnx/, "no npm dependency - the installer stays small");
  });
});

// ============================================================ Edge Online
describe("v1.2.34 Edge Online voice", () => {
  test("Sec-MS-GEC v2 matches the reference Python implementation (rany2/edge-tts drm.py)", () => {
    assert.equal(secMsGecV2(1_700_000_000), "2CD23A2CA0B2595A-F3C846C370E05F9CC83ACC5F995C5F5D87A4D0F14CE8936A0F902E64099E38A2");
    assert.equal(secMsGecV2(1_765_800_000.5), "B9B5447115B4FD1A-6BB36279F5B3D1B53F84F786AF05C81A86909ABE30E695496BBE88FFAE2E3E83");
    assert.equal(secMsGecV2(0), "52BC7A17B50DFEC9-28C4394775C8751CD2F6859C030C06DB1489ACAB3B3A7651831FC26895177ED6");
    const base = 1_700_000_100 - ((1_700_000_100 + 11644473600) % 300); // start of a 5-minute window
    assert.equal(secMsGecV2(base), secMsGecV2(base + 299), "same 5-minute window");
    assert.notEqual(secMsGecV2(base), secMsGecV2(base + 300), "next window -> new token");
  });
  test("SSML escapes the text and only accepts real neural voice ids", () => {
    const x = edgeSsml(`Tom & "Jerry" <b>`, { voice: "en-GB-SoniaNeural", rate: 10 });
    assert.match(x, /Tom &amp; &quot;Jerry&quot; &lt;b&gt;/); assert.match(x, /voice name='en-GB-SoniaNeural'/); assert.match(x, /xml:lang='en-GB'/); assert.match(x, /rate='\+10%'/);
    assert.match(edgeSsml("hi", { voice: "'/><evil" }), /EmmaMultilingualNeural/);
    assert.ok(EDGE_VOICES.length >= 5);
  });
  test("edgeSynthesize collects the audio frames until turn.end (fake socket)", async () => {
    let sent = []; let url = ""; let headers = null;
    const frame = (audio, rid) => { const head = Buffer.from(`X-RequestId:${rid}\r\nPath:audio\r\n`); const b = Buffer.alloc(2 + head.length + audio.length); b.writeUInt16BE(head.length, 0); head.copy(b, 2); audio.copy(b, 2 + head.length); return b; };
    const wsFactory = (u, o) => {
      url = u; headers = o.headers;
      const ws = { send: (m) => { sent.push(m); if (sent.length === 2) { const rid = /X-RequestId:(\w+)/.exec(m)[1]; setImmediate(() => { ws.onmessage({ data: frame(Buffer.from("ID3a"), rid) }); ws.onmessage({ data: frame(Buffer.from("bc"), rid) }); ws.onmessage({ data: `X-RequestId:${rid}\r\nPath:turn.end\r\n\r\n{}` }); }); } }, close() {} };
      setImmediate(() => ws.onopen());
      return ws;
    };
    const r = await edgeSynthesize("Hello & bye.", { wsFactory, now: () => 1_700_000_000_000 });
    assert.equal(r.audio.toString(), "ID3abc"); assert.equal(r.mime, "audio/mpeg");
    assert.match(url, /Sec-MS-GEC=2CD23A2CA0B2595A-F3C846/); assert.match(url, /Sec-MS-GEC-Version=2-/);
    assert.match(headers.Origin, /^chrome-extension:/); assert.match(headers.Cookie, /^muid=[0-9A-F]{32};$/);
    assert.match(sent[0], /Path:speech\.config/); assert.match(sent[1], /Path:ssml[\s\S]*Hello &amp; bye\./);
    assert.equal(edgeAudioPayload(Buffer.from([0, 1])), null);
    await assert.rejects(edgeSynthesize("x", { wsFactory: () => { const ws = { send() {}, close() {} }; setImmediate(() => ws.onerror()); return ws; } }), /Edge voice connection failed/);
    await assert.rejects(edgeSynthesize("   "), /nothing to speak/);
  });
});

// ============================================================ UI wiring
describe("v1.2.34 UI wiring: chat-box mic + Settings", () => {
  const voice = read("web/voice.js"); const settings = read("web/settings_modal.js"); const app = read("web/app.js");
  test("the chat-box mic drives the Dictation Engine (offline engines + Windows fallback with an inline notice)", () => {
    assert.match(voice, /chatMicBtn\.onclick = [\s\S]{0,120}toggle\(\)/);
    assert.match(voice, /function startLocal\(\) \{\s*const plan = sttPlan\(\);\s*if \(plan\.notice\) inlineNotice\(plan\.notice\);\s*if \(plan\.engine && plan\.engine !== "windows"\) \{ startDictation\(plan\); return; \}/);
    assert.match(voice, /api\("\/api\/voice\/stt", body\)/);
    assert.match(voice, /floatToPcm16Base64/); assert.match(voice, /downsample\(ev\.inputBuffer\.getChannelData\(0\), audioCtx\.sampleRate, 16000\)/);
    assert.match(voice, /e\.data\?\.needsDownload[\s\S]{0,200}inlineNotice/);
  });
  test("spoken replies stream sentence by sentence with the chosen Voice Engine, falling back to the Windows voice", () => {
    assert.match(voice, /createSentenceStreamer\(\{/); assert.match(voice, /st\.speakAll\(text\)/);
    assert.match(voice, /fetch\("\/api\/voice\/tts"/); assert.match(voice, /return "retry";/);
    assert.match(voice, /function close\(\)[\s\S]{0,400}stopSpeaking\(\)/, "× stops every engine");
  });
  test("Settings › Voice has both switchers, the Edge voice picker and one-click Download / Remove rows with badges", () => {
    for (const s of ["data-vtts", "data-vstt", "data-vedge", "data-vmodels", "data-vmdl", "data-vmrm", "Offline Voice Models", "Not downloaded", "Installed", "Downloading", "/api/voice/models/"]) assert.ok(settings.includes(s), s);
    assert.match(settings, /ttsEngine: draft\.voice\.ttsEngine, sttEngine: draft\.voice\.sttEngine, edgeVoice: draft\.voice\.edgeVoice/, "Save persists the engines");
    assert.match(settings, /window\.addEventListener\("hmd:voiceModels", onModels\)/, "live progress without polling");
    assert.match(app, /on\("voiceModels", \(d\) => \{[\s\S]{0,200}hmd:voiceModels/);
    assert.match(read("web/styles.css"), /\.vm-row \{/);
  });
});
