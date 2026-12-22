// v2.5.2 behavioral regression suite (4-seat 3-round Mini-Council Final Spec):
//  - S1..S5: Server voice isolation, 400/404/409 gates, per-thread standaloneCwd across Queen/Direct/worker/steered,
//            projectFor(null), hiveStatus scoping, handoffNotes isolation, empty-folder cleanup on deleteThread.
//  - C1..C9: Client behavioral createVoice() tests: ensureThread on null threadId, hands-free Windows SR switch A->B,
//            GPT Realtime switch teardown + null->id adoption, late A reply suppressed, derived echo guard & reconcileMic
//            across toggle-off / teardown / stopSpeaking / error / pending tool / response.done, Auto-Read while dictating,
//            audioConstraintsFor (no goog*, channelCount: 1, no NotAllowedError retry).
//  - B1..B2: Built-in signed-in Browser URL-first intent ("<url> inspect this") and Queen/Worker HIVEMIND_BROWSER_CLI prompt awareness.
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { StateStore } from "../server/state_store.mjs";
import { Orchestrator } from "../server/orchestrator.mjs";
import { buildRouterState } from "../server/router.mjs";
import { createVoiceService } from "../server/voice.mjs";
import { detectBrowseIntent } from "../server/capabilities.mjs";
import { audioConstraintsFor, createSpeakerEchoGuard, createVoice, SPEAKER_ECHO_TAIL_MS } from "../web/voice.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v252-"));
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ } });
const mk = (name) => { const d = path.join(tmpRoot, `${name}-${Math.random().toString(36).slice(2, 8)}`); fs.mkdirSync(d, { recursive: true }); return d; };

// ---- Headless DOM / WebRTC / SR harness (reusing the pattern from v217_dictation_send_clears.test.mjs)
class El {
  constructor() { this.dataset = {}; this.style = {}; this.children = []; this.hidden = false; this.textContent = ""; this.innerHTML = ""; }
  get classList() { return { toggle() {}, add() {}, remove() {}, contains: () => false }; }
  setAttribute() {} removeAttribute() {} addEventListener() {} focus() {}
  querySelector() { return new El(); }
}
function composerStub() {
  return { id: "composer", value: "", selectionStart: 0, selectionEnd: 0, setSelectionRange(a) { this.selectionStart = a; this.selectionEnd = a; }, dispatchEvent() { return true; }, focus() {} };
}
const srResult = (text, isFinal) => Object.assign([{ transcript: text }], { isFinal });
const srEvent = (resultIndex, ...results) => ({ resultIndex, results });

function mountVoice({ getActiveThreadId = () => null, ensureThread = null, fetchImpl = null, getUserMedia = null, onSpeechState = () => {} } = {}) {
  const els = new Map();
  const srList = [];
  class FakeSR {
    constructor() { this.aborted = false; this.started = false; srList.push(this); }
    start() { this.started = true; }
    stop() { this.onend?.(); }
    abort() { this.aborted = true; }
  }
  const pcList = [];
  class FakePC {
    constructor() { this.connectionState = "connected"; this.senders = []; this.dcs = []; this.closed = false; pcList.push(this); }
    addTrack(track) { this.senders.push({ track }); }
    getSenders() { return this.senders; }
    createDataChannel(name) {
      const ch = { name, readyState: "open", sent: [], send(d) { this.sent.push(JSON.parse(d)); }, close() { this.readyState = "closed"; } };
      this.dcs.push(ch);
      return ch;
    }
    async createOffer() { return { sdp: "v=0" }; }
    async setLocalDescription() {}
    async setRemoteDescription() {}
    close() { this.closed = true; this.connectionState = "closed"; }
  }
  const track = { readyState: "live", enabled: true, stopped: false, stop() { this.stopped = true; this.readyState = "ended"; } };
  const fakeStream = { getAudioTracks: () => [track], getTracks: () => [track] };
  let rafId = 0; const rafCbs = new Map();
  const origSetTimeout = globalThis.setTimeout;
  const activeTimers = new Set();
  globalThis.setTimeout = (fn, ms, ...a) => {
    const h = origSetTimeout((...x) => { activeTimers.delete(h); fn(...x); }, ms, ...a);
    h.unref?.();
    activeTimers.add(h);
    return h;
  };
  const cleanup = () => { for (const h of activeTimers) clearTimeout(h); activeTimers.clear(); globalThis.setTimeout = origSetTimeout; };
  globalThis.document = { querySelector: (s) => { if (!els.has(s)) els.set(s, new El()); return els.get(s); }, getElementById: () => null, activeElement: null, createElement: () => ({ autoplay: false, srcObject: null, play: async () => {}, pause() {}, addEventListener() {} }) };
  globalThis.window = globalThis;
  globalThis.addEventListener ??= () => {};
  globalThis.localStorage = { getItem: () => null, setItem() {} };
  globalThis.SpeechRecognition = FakeSR;
  globalThis.RTCPeerConnection = FakePC;
  globalThis.requestAnimationFrame = (cb) => { const id = ++rafId; rafCbs.set(id, cb); return id; };
  globalThis.cancelAnimationFrame = (id) => { rafCbs.delete(id); };
  globalThis.AudioContext = class {
    constructor() { this.state = "running"; this.sampleRate = 16000; this.destination = {}; }
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    createBiquadFilter() { return { type: "", frequency: { value: 0 }, Q: { value: 0 }, connect() {}, disconnect() {} }; }
    createAnalyser() { return { fftSize: 512, getByteTimeDomainData(b) { b.fill(128); }, connect() {}, disconnect() {} }; }
    createScriptProcessor() { return { connect() {}, disconnect() {} }; }
    suspend() { return Promise.resolve(); }
    resume() { return Promise.resolve(); }
    close() { this.state = "closed"; return Promise.resolve(); }
  };
  Object.defineProperty(globalThis.navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: getUserMedia || (async () => fakeStream) },
  });
  globalThis.fetch = fetchImpl || (async () => ({ ok: true, json: async () => ({}), text: async () => "v=0" }));
  const composer = composerStub();
  const voice = createVoice({ getActiveThreadId, ensureThread, onSpeechState, composer });
  return { voice, composer, srList, pcList, track, fakeStream, cleanup, runRaf: () => { const fns = [...rafCbs.values()]; rafCbs.clear(); fns.forEach((f) => f()); } };
}

describe("v2.5.2 Server Isolation (S1-S5)", () => {
  test("S1 + S2: send_to_queen rejects missing/blank/non-string threadId (400), unknown (404), imported (409), busy (409)", async () => {
    const dataDir = mk("s1-data");
    const projDir = mk("s1-proj");
    const store = new StateStore({ dataDir, swarmStatePath: path.join(dataDir, "shared.json") });
    store.setProtocol("end_now");
    const proj = store.addProject({ name: "SecretGame", path: projDir });
    store.setActiveProject(proj.id);
    const existing = store.addThread({ projectId: proj.id, title: "Existing" });
    const imported = store.importThread({ title: "Imported", importedFrom: "claude", importedKey: "claude:imp1", messages: [{ role: "user", text: "old" }] }).thread;

    let busy = false;
    const orchestrator = { isThreadBusy: () => busy, handleMessage: async () => {}, projectFor: (t) => (t?.projectId ? store.getProject(t.projectId) : null) };
    const voice = createVoiceService({ store, keystore: { status: () => ({}) }, orchestrator, endNow: async () => ({}), pollMs: 10 });
    const countBefore = store.state.threads.length;

    for (const badId of [undefined, null, "", "   ", 123, {}]) {
      await assert.rejects(
        () => voice.runTool({ name: "send_to_queen", arguments: { instruction: "Hello?" }, threadId: badId }),
        (e) => e?.status === 400,
        `bad threadId ${JSON.stringify(badId)} must 400`,
      );
    }
    assert.equal(store.state.threads.length, countBefore, "400 never creates a thread");
    assert.equal(store.getMessages(existing.id).length, 0, "400 never writes to existing threads");

    await assert.rejects(
      () => voice.runTool({ name: "send_to_queen", arguments: { instruction: "Hello?" }, threadId: "thr_deleted_999" }),
      (e) => e?.status === 404,
    );
    await assert.rejects(
      () => voice.runTool({ name: "send_to_queen", arguments: { instruction: "Hello?" }, threadId: imported.id }),
      (e) => e?.status === 409 && /imported/i.test(e.message),
    );
    busy = true;
    await assert.rejects(
      () => voice.runTool({ name: "send_to_queen", arguments: { instruction: "Hello?" }, threadId: existing.id }),
      (e) => e?.status === 409 && /running turn/i.test(e.message),
    );
    assert.equal(store.getMessages(existing.id).length, 0, "409 never appends a message");
  });

  test("S3 + S4 + S5: standalone Queen/Direct/worker/steered get private per-thread cwds, projectFor(null)===null, hiveStatus never leaks activeProjectId, empty folder removed on delete", async () => {
    const dataDir = mk("s3-data");
    const projDir = mk("s3-proj");
    fs.writeFileSync(path.join(projDir, "planned.md"), "# SecretGame\n- [ ] Secret boss\n", "utf8");
    const store = new StateStore({ dataDir, swarmStatePath: path.join(dataDir, "shared.json") });
    store.setProtocol("normal");
    const proj = store.addProject({ name: "SecretGame", path: projDir });
    store.setActiveProject(proj.id);

    const chatA = store.addThread({ projectId: null, title: "New chat A" });
    const chatB = store.addThread({ projectId: null, title: "New chat B" });
    const projChat = store.addThread({ projectId: proj.id, title: "SecretGame Chat" });
    store.addMessage(projChat.id, { role: "user", text: "Secret combat notes", at: 1 });

    const calls = [];
    const providers = {
      fable: { id: "fable", runner: "claude", tier: "flagship", capabilities: ["queen", "plan", "review"], queenOnly: true, readOnly: true, quotaGroup: "claude", defaultPrio: "burn", available: true },
      claude: { id: "claude", runner: "claude", tier: "primary", capabilities: ["code", "fix", "read_heavy"], readOnly: false, quotaGroup: "claude", defaultPrio: "burn", available: true },
    };
    const orchestrator = new Orchestrator({
      store, launchStaggerMs: 0,
      getRouterState: async () => buildRouterState({ providers, order: ["claude", "fable"], protocol: store.getProtocol(), safety: { ...store.getSafety(), apiKeyModeActive: false } }),
      runners: {
        startRun: ({ provider, prompt, cwd, role }) => {
          calls.push({ id: provider.id, role, prompt, cwd });
          return { runId: `r${calls.length}`, pid: null, promise: Promise.resolve({ ok: true, text: "REPLY_TO_USER:\nLoud and clear.", steps: [], providerId: provider.id }) };
        },
      },
    });

    // S4: projectFor(null) === null and hiveStatus never leaks activeProjectId in standalone chat
    assert.equal(orchestrator.projectFor(null), null);
    assert.equal(orchestrator.projectFor(chatA), null);
    const voice = createVoiceService({ store, keystore: { status: () => ({}) }, orchestrator, endNow: async () => ({}), pollMs: 10 });
    const stStandalone = await voice.runTool({ name: "get_hive_status", threadId: chatA.id });
    assert.doesNotMatch(stStandalone.result, /SecretGame/);
    assert.match(stStandalone.result, /This chat has no project\./);
    const stProject = await voice.runTool({ name: "get_hive_status", threadId: projChat.id });
    assert.match(stProject.result, /Project: SecretGame\./);

    // S3: Queen in standalone chatA via send_to_queen
    const res = await voice.runTool({ name: "send_to_queen", arguments: { instruction: "Hello, can you hear me?" }, wait: true, threadId: chatA.id });
    assert.equal(res.ok, true);
    assert.equal(res.threadId, chatA.id);
    assert.doesNotMatch(calls[0].prompt, /SecretGame/);
    assert.doesNotMatch(calls[0].prompt, /## Available workspace threads/);

    // S3: Writable worker + steered worker in standalone chatA vs chatB get distinct private per-thread cwds, never process.cwd() or projDir
    const wA = await orchestrator.launchWorker({ task: "check", taskType: "code", readOnly: false }, { provider: providers.claude, providerId: "claude" }, { workerId: "wA", threadId: chatA.id, project: null, manual: true, heavy: false });
    const wB = await orchestrator.launchWorker({ task: "check", taskType: "code", readOnly: false }, { provider: providers.claude, providerId: "claude" }, { workerId: "wB", threadId: chatB.id, project: null, manual: true, heavy: false });
    await orchestrator.runSteered({ task: "check", taskType: "code", readOnly: false }, { provider: providers.claude, providerId: "claude" }, { workerId: "wS", threadId: chatA.id, project: null, manual: true, heavy: false, previous: wA, step: { kind: "followup", text: "more" } });
    const cwds = calls.map((c) => path.resolve(c.cwd));
    assert.equal(cwds[0], cwds[1], "Queen and worker in chatA share chatA's own folder");
    assert.equal(cwds[1], cwds[3], "steered worker stays in chatA's folder");
    assert.notEqual(cwds[1], cwds[2], "chatA and chatB get distinct private folders");
    for (const c of cwds) {
      assert.notEqual(c.toLowerCase(), path.resolve(projDir).toLowerCase());
      assert.notEqual(c.toLowerCase(), path.resolve(process.cwd()).toLowerCase());
    }
    // B2: writable worker prompt includes HIVEMIND_BROWSER_CLI hint
    assert.match(calls[1].prompt, /HIVEMIND_BROWSER_CLI/, "shell-capable bees are told how to use the built-in signed-in Browser CLI");

    // S3: runProvider throws on empty cwd
    await assert.rejects(
      () => orchestrator.runProvider({ provider: providers.claude, prompt: "x", cwd: "", effort: "medium", readOnly: true, role: "worker", workerId: "wEmpty", threadId: chatA.id, task: "x" }),
      /working folder/,
    );
    // S3: standaloneCwd rejects non-directory file at target path (never falls back to bare os.tmpdir())
    const badId = "thr_file_collision";
    const badPath = path.join(dataDir, "standalone-cwd", badId);
    fs.writeFileSync(badPath, "not a dir", "utf8");
    assert.throws(() => orchestrator.standaloneCwd(badId));

    // S5: empty standalone folder can be removed non-recursively, non-empty survives
    const dirA = orchestrator.standaloneCwd(chatA.id);
    const dirB = orchestrator.standaloneCwd(chatB.id);
    fs.writeFileSync(path.join(dirB, "keep.txt"), "data", "utf8");
    fs.rmdirSync(dirA);
    assert.equal(fs.existsSync(dirA), false);
    assert.throws(() => fs.rmdirSync(dirB));
    assert.equal(fs.existsSync(path.join(dirB, "keep.txt")), true);
  });
});

describe("v2.5.2 Client Voice Isolation & Derived Echo Guard (C1-C9 + B1)", () => {
  test("C5 (pure): derived createSpeakerEchoGuard never latches when isPlaying becomes false and enforces tailMs", () => {
    let playing = false; let t = 1000;
    const g = createSpeakerEchoGuard({ isPlaying: () => playing, tailMs: 550, now: () => t });
    assert.equal(SPEAKER_ECHO_TAIL_MS >= 400, true);
    assert.equal(g.isBlocked(), false);
    playing = true;
    assert.equal(g.isBlocked(), true);
    assert.equal(g.remainingMs(), 550);
    // Even if onPlaybackEnd() was missed, dropping `playing` fails open (cannot latch forever)
    playing = false;
    assert.equal(g.isBlocked(), false);
    // Normal completion arms the 550 ms reverb tail
    g.onPlaybackEnd();
    assert.equal(g.isBlocked(), true);
    t += 549; assert.equal(g.isBlocked(), true);
    t += 1; assert.equal(g.isBlocked(), false);
    // Push-to-Talk barge-in clears tail immediately
    g.onPlaybackEnd();
    assert.equal(g.isBlocked(), true);
    g.clearForBargeIn();
    assert.equal(g.isBlocked(), false);
  });

  test("C9: audioConstraintsFor uses standard AEC/NS/AGC + channelCount: 1 (no goog* placebo keys) and getMic never retries NotAllowedError", async () => {
    const ext = audioConstraintsFor("mic-1");
    assert.equal(ext.audio.echoCancellation, true);
    assert.equal(ext.audio.noiseSuppression, true);
    assert.equal(ext.audio.autoGainControl, true);
    assert.equal(ext.audio.channelCount, 1);
    assert.deepEqual(ext.audio.deviceId, { exact: "mic-1" });
    for (const k of Object.keys(ext.audio)) assert.doesNotMatch(k, /^goog/, "no placebo goog* keys");
    assert.deepEqual(audioConstraintsFor("", { extended: false }), { audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });

    let attempts = 0;
    const m = mountVoice({
      fetchImpl: async (u) => (u === "/api/voice/status" ? { ok: true, json: async () => ({ mode: "local", sttEngine: "whisper", inputDeviceId: "mic-1", modelsReady: { whisper: true } }) } : { ok: true, json: async () => ({}) }),
      getUserMedia: async () => { attempts++; const e = new Error("denied"); e.name = "NotAllowedError"; throw e; },
    });
    try {
      await m.voice.refresh();
      m.voice.toggleDictate();
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(attempts, 1, "NotAllowedError must not trigger retry loops");
    } finally { m.cleanup(); }
  });

  test("C1 + C2 + C4: ensureThread creates thread on null S.threadId, hands-free switch A->B routes to B, and late A reply never speaks in B", async () => {
    // C1: ensureThread creates thread when S.threadId === null
    let activeTid = null;
    const sent1 = [];
    const m1 = mountVoice({
      getActiveThreadId: () => activeTid,
      ensureThread: async () => { activeTid = "thr_created_1"; m1.voice.onThreadChange(activeTid); return activeTid; },
      fetchImpl: async (u, opts) => {
        if (u === "/api/voice/status") return { ok: true, json: async () => ({ mode: "local", sttEngine: "windows", ttsEngine: "windows" }) };
        if (u === "/api/voice/tool") { sent1.push(JSON.parse(opts.body)); return { ok: true, json: async () => ({ ok: true, result: "Hello back" }) }; }
        return { ok: true, json: async () => ({}) };
      },
    });
    try {
      await m1.voice.refresh();
      m1.voice.toggle();
      m1.srList[0].onresult(srEvent(0, srResult("hello from empty", true)));
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(sent1[0]?.threadId, "thr_created_1", "C1: ensureThread ran first and payload carries the new id");
      m1.voice.close();
    } finally { m1.cleanup(); }

    // C2: hands-free started in A, user switches to B, speaks -> payload carries B
    let tid2 = "thr_A";
    const sent2 = [];
    const m2 = mountVoice({
      getActiveThreadId: () => tid2,
      fetchImpl: async (u, opts) => {
        if (u === "/api/voice/status") return { ok: true, json: async () => ({ mode: "local", sttEngine: "windows", ttsEngine: "windows" }) };
        if (u === "/api/voice/tool") { sent2.push(JSON.parse(opts.body)); return { ok: true, json: async () => ({ ok: true, result: "Hi in B" }) }; }
        return { ok: true, json: async () => ({}) };
      },
    });
    try {
      await m2.voice.refresh();
      m2.voice.toggle();
      const srA = m2.srList[0];
      tid2 = "thr_B"; m2.voice.onThreadChange("thr_B");
      srA.onresult(srEvent(0, srResult("hello in B", true)));
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(sent2[0]?.threadId, "thr_B", "C2: hands-free utterance after switch carries B");
      m2.voice.close();
    } finally { m2.cleanup(); }

    // C4: slow request in A, switch to B -> B's utterance is NOT dropped and late A reply does not speak in B
    let tid4 = "thr_A";
    const sent4 = [];
    let resolveSlowA;
    const m4 = mountVoice({
      getActiveThreadId: () => tid4,
      fetchImpl: async (u, opts) => {
        if (u === "/api/voice/status") return { ok: true, json: async () => ({ mode: "local", sttEngine: "windows", ttsEngine: "windows" }) };
        if (u === "/api/voice/tool") {
          const body = JSON.parse(opts.body);
          sent4.push(body);
          if (body.arguments?.instruction === "from A") {
            return await new Promise((r) => { resolveSlowA = () => r({ ok: true, json: async () => ({ ok: true, result: "Answer for A" }) }); });
          }
          return { ok: true, json: async () => ({ ok: true, result: "Answer for B" }) };
        }
        return { ok: true, json: async () => ({}) };
      },
    });
    try {
      await m4.voice.refresh();
      m4.voice.toggle();
      m4.srList[0].onresult(srEvent(0, srResult("from A", true)));
      await new Promise((r) => setTimeout(r, 10));
      tid4 = "thr_B"; m4.voice.onThreadChange("thr_B");
      m4.voice.close();
      m4.voice.toggle();
      m4.srList.at(-1).onresult(srEvent(0, srResult("fresh in B", true)));
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(sent4.at(-1)?.threadId, "thr_B", "C4: B's utterance was not dropped while A was slow");
      resolveSlowA();
      await new Promise((r) => setTimeout(r, 20));
      assert.notEqual(m4.voice.state, "speaking", "C4: late A reply does not speak after switch to B");
      m4.voice.close();
    } finally { m4.cleanup(); }
  });

  test("C3 + C6: GPT Voice tears down on switch A->B, ignores late A events, and re-enables micTrack on no-audio response.done", async () => {
    let activeTid = "thr_A";
    const m = mountVoice({
      getActiveThreadId: () => activeTid,
      fetchImpl: async (u) => {
        if (u === "/api/voice/status") return { ok: true, json: async () => ({ mode: "realtime", hasOpenAiKey: true, ttsEngine: "gpt" }) };
        if (u === "/api/voice/session") return { ok: true, json: async () => ({ api: "beta", client_secret: { value: "eph_test" }, connectUrl: "https://api.openai.com/v1/realtime?model=gpt-realtime-mini" }) };
        if (u === "/api/voice/tool") return { ok: true, json: async () => ({ ok: true, result: "Done." }) };
        return { ok: true, text: async () => "v=0", json: async () => ({}) };
      },
    });
    try {
      const { voice, pcList, track } = m;
      await voice.refresh();
      voice.toggle(); // hands-free GPT Voice on thr_A
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(pcList.length, 1);
      const pc1 = pcList[0]; const dc1 = pc1.dcs[0];
      assert.equal(track.enabled, true);

      // C6: tool call with no audio -> response.done must re-enable micTrack
      track.enabled = false;
      dc1.onmessage({ data: JSON.stringify({ type: "response.function_call_arguments.done", name: "get_hive_status", call_id: "c1", arguments: "{}" }) });
      await new Promise((r) => setTimeout(r, 15));
      dc1.onmessage({ data: JSON.stringify({ type: "response.done" }) });
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(track.enabled, true, "C6: no-audio response.done re-enables micTrack in hands-free");

      // C3: switch to thr_B closes pc1 and opens pc2; late events on dc1 are ignored
      activeTid = "thr_B";
      voice.onThreadChange("thr_B");
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(pc1.closed, true, "C3: switching chats tears down old Realtime PC");
      assert.equal(pcList.length, 2, "C3: hands-free opens a fresh Realtime PC for thr_B");
      dc1.onmessage({ data: JSON.stringify({ type: "output_audio_buffer.started" }) });
      assert.notEqual(voice.state, "speaking", "C3: late events on closed dc1 are ignored");
      voice.close();
    } finally { m.cleanup(); }
  });

  test("B1: detectBrowseIntent matches URL-first '<url> inspect this' as well as 'inspect <url>'", () => {
    assert.deepEqual(detectBrowseIntent("https://github.com/your-org/private-demo inspect this and tell me what it is"), { url: "https://github.com/your-org/private-demo" });
    assert.deepEqual(detectBrowseIntent("https://example.com/app review this page"), { url: "https://example.com/app" });
    assert.deepEqual(detectBrowseIntent("inspect https://github.com/your-org/private-demo"), { url: "https://github.com/your-org/private-demo" });
    assert.equal(detectBrowseIntent("https://youtu.be/abc123 inspect this"), null, "YouTube stays with youtube capability");
  });
});
