// v2.4.3 Wave 2: Read Aloud / voice playback latency, clipping and stall fixes.
//  - web/voice_engines.js: first-sentence clause split (35..100 chars), prefetch 1 (two-wide) + per-sentence abort,
//    one-sentence fallback vs a 2-consecutive-failure switch, honest first-audio, Windows speechSynthesis robustness
//    (<= 160-char chunks, generation-aware interrupted / canceled, retry-once-if-never-started, non-replaying watchdog).
//  - web/voice_level.js (AUD-06): suspend-in-flight awaited by prepare(), negative no-gesture cache, transactional
//    tapElement() that never leaves an <audio> element silent.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  splitSentences, splitFirstClause, createSentenceStreamer, createTtsFailurePolicy, isPermanentTtsError, TTS_SWITCH_AFTER_FAILURES,
  windowsSpeechChunks, createWindowsSpeaker, WINDOWS_CHUNK_MAX, estimateSpeechMs, nextTtsFallback, FIRST_SENTENCE_MAX,
} from "../web/voice_engines.js";
import { createOutputLevelMeter, IDLE_SUSPEND_MS } from "../web/voice_level.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const flush = async (n = 6) => { for (let i = 0; i < n; i++) await tick(); };
const deferred = () => { let resolve; let reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const norm = (s) => s.replace(/\s+/g, " ").trim();

describe("first-sentence clause split (speech starts sooner)", () => {
  const LONG = "The build finished on the second machine after a long wait, and every test in the integration suite passed without a single retry today. Next part.";
  test("an over-100-char first sentence splits at a clause boundary 35..100 chars in, keeping 100% of the text", () => {
    const out = splitSentences(LONG);
    assert.equal(out[0], "The build finished on the second machine after a long wait,");
    assert.ok(out[0].length >= 35 && out[0].length <= FIRST_SENTENCE_MAX);
    assert.equal(out[1], "and every test in the integration suite passed without a single retry today.");
    assert.equal(norm(out.join(" ")), norm(LONG), "no word lost or duplicated");
  });
  test("other separators work (; : — -) and the LAST boundary inside the window wins", () => {
    const a = splitFirstClause("We checked the logs carefully; then we restarted the service — which fixed the issue for every single user on the team.");
    assert.deepEqual(a, ["We checked the logs carefully; then we restarted the service —", "which fixed the issue for every single user on the team."]);
  });
  test("no split: short first sentence, no boundary in 35..100, abbreviations and numbers", () => {
    assert.deepEqual(splitSentences("Short first. Then more."), ["Short first.", "Then more."]);
    const noComma = `${"word ".repeat(25).trim()} end.`;
    assert.equal(splitSentences(noComma)[0], noComma, "no clause boundary -> not split mid-sentence");
    assert.equal(splitFirstClause("Hi, this has its only comma far too early in a sentence that runs well past one hundred characters long."), null, "boundary before char 35 is ignored");
    assert.deepEqual(splitFirstClause("Use a short alias for the command line tool here, e.g., the one we installed earlier this week for the whole team."), ["Use a short alias for the command line tool here,", "e.g., the one we installed earlier this week for the whole team."], "the comma BEFORE an abbreviation is a fine boundary");
    const abbrev = splitFirstClause("Many of the long running jobs were moved to other hosts e.g., the nightly backup and the weekly cleanup ones today.");
    assert.ok(!abbrev || !abbrev[0].endsWith("e.g.,"), "never split right after an abbreviation");
    assert.deepEqual(splitSentences(LONG, { firstMax: 0 })[0], LONG.split(" Next")[0], "firstMax: 0 disables the split");
  });
});

describe("streamer: prefetch 1 (two-wide), abort on cancel, honest first audio", () => {
  test("two syntheses run up front and cancel() aborts every in-flight request", async () => {
    const calls = [];
    const st = createSentenceStreamer({ prefetch: 1, synth: (s, signal) => { calls.push({ s, signal }); return new Promise(() => {}); }, play: async () => {} });
    st.speakAll("Alpha one is here. Beta two is here. Gamma three is here.");
    await flush();
    assert.equal(calls.length, 2, "prefetch 1 = sentence 1 + one ahead");
    assert.ok(calls.every((c) => c.signal && c.signal.aborted === false));
    st.cancel();
    assert.ok(calls.every((c) => c.signal.aborted), "Stop aborts the stale HTTP requests at once");
  });
  test("awaitPlaying: onFirstAudio waits for the real playing event (markPlaying)", async () => {
    const log = []; let started = null;
    const st = createSentenceStreamer({
      awaitPlaying: true, synth: async (s) => s,
      play: (c) => { log.push(`play:${c}`); return new Promise((r) => { started = () => { st.markPlaying(); r(); }; }); },
      onFirstAudio: () => log.push("first"),
    });
    st.speakAll("Only one sentence here.");
    await flush();
    assert.deepEqual(log, ["play:Only one sentence here."], "not fired before playback really starts");
    started(); await flush();
    assert.deepEqual(log, ["play:Only one sentence here.", "first"]);
    st.markPlaying(); assert.equal(log.filter((x) => x === "first").length, 1, "fires once");
  });
});

describe("fallback policy: one sentence falls back alone; 2 consecutive failures switch", () => {
  // Mirrors web/voice.js speak(): onError -> createTtsFailurePolicy(); "fallback" speaks only that sentence with the
  // fallback engine, "switch" moves the rest of the reply (and returns "retry").
  function harness(failing) {
    let engine = "edge"; let fbEngine = null; const spoken = []; const errors = [];
    const fails = createTtsFailurePolicy();
    const engineFor = (o) => (o?.fallback && fbEngine ? fbEngine : engine);
    const st = createSentenceStreamer({
      prefetch: 1,
      synth: async (s, _signal, o) => { const e = engineFor(o); if (e === "edge" && failing.has(s)) throw new Error("Edge voice connection closed mid-sentence"); return `${e}:${s}`; },
      play: async (c) => { spoken.push(c); },
      onSentence: (_s, info) => { if (!info?.fallback) fails.ok(); },
      onError: (e) => {
        errors.push(e.message);
        const next = nextTtsFallback(engine, { hasSpeechSynthesis: true });
        if (!next) return "stop";
        if (fails.fail({ permanent: isPermanentTtsError(e) }) === "fallback") { fbEngine = next; return "fallback"; }
        engine = next; return "retry";
      },
    });
    return { st, spoken, errors, get engine() { return engine; } };
  }
  test("a single freak drop speaks ONLY that sentence with Windows; the rest stays on Edge", async () => {
    const h = harness(new Set(["Two fails once."]));
    h.st.speakAll("One is fine here. Two fails once. Three is fine here. Four is fine here.");
    await flush(20);
    assert.deepEqual(h.spoken, ["edge:One is fine here.", "windows:Two fails once.", "edge:Three is fine here.", "edge:Four is fine here."]);
    assert.equal(h.engine, "edge");
    assert.equal(h.errors.length, 1, "the same failing Edge sentence is NOT retried client-side");
  });
  test(`${TTS_SWITCH_AFTER_FAILURES} consecutive failures switch the remainder of the reply`, async () => {
    const h = harness(new Set(["Two fails here.", "Three fails here.", "Four fails here."]));
    h.st.speakAll("One is fine here. Two fails here. Three fails here. Four fails here. Five is fine here.");
    await flush(30);
    assert.deepEqual(h.spoken, ["edge:One is fine here.", "windows:Two fails here.", "windows:Three fails here.", "windows:Four fails here.", "windows:Five is fine here."]);
    assert.equal(h.engine, "windows");
    assert.equal(h.errors.length, 2);
  });
  test("a permanent error (not downloaded / no key) switches at once", () => {
    const p = createTtsFailurePolicy();
    assert.equal(p.fail({ permanent: isPermanentTtsError({ data: { needsDownload: "kokoro" } }) }), "switch");
    const q = createTtsFailurePolicy();
    assert.equal(q.fail(), "fallback"); q.ok(); assert.equal(q.fail(), "fallback", "a success in between resets the streak"); assert.equal(q.fail(), "switch");
    assert.equal(isPermanentTtsError({ data: { needsKey: true } }), true);
    assert.equal(isPermanentTtsError({ status: 502 }), false);
  });
  test("voice.js wires the policy, the abort signal and the honest first-audio metric", () => {
    const v = read("web/voice.js");
    assert.match(v, /fetch\("\/api\/voice\/tts", \{ method: "POST", signal,/);
    assert.equal((v.match(/if \(fails\.fail\(\{ permanent: isPermanentTtsError\(e\) \}\) === "fallback"\) \{ fbEngine = next; return "fallback"; \}/g) || []).length, 2, "speak() and readAloud()");
    assert.equal((v.match(/prefetch: 1, awaitPlaying: true,/g) || []).length, 2);
    assert.match(v, /a\.addEventListener\?\.\("playing", markPlaying, \{ once: true \}\);/);
    assert.match(v, /onStart: \(u\) => \{ if \(curUtter === u\) \{ outLevel\.pulseWord\(4\); markPlaying\(\); \} \}/);
    assert.equal((v.match(/if \(engine !== "windows"\) outLevel\.prepare\(\);/g) || []).length, 2, "prepare() starts concurrently with sentence 1 synthesis");
  });
});

// ------------------------------------------------------------------ voice_level.js (AUD-06)
function fakeCtx({ resumeWorks = true } = {}) {
  const log = { created: [], connects: [], suspends: 0, resumes: 0 };
  const node = (name, extra = {}) => ({ name, connect(to) { if (extra.failConnect?.(to)) throw new Error("connect failed"); log.connects.push([name, to.name || "?"]); }, disconnect() {}, fftSize: 512, getByteTimeDomainData() {} });
  let suspendGate = null;
  const ctx = {
    state: "running", destination: { name: "destination" }, onstatechange: null,
    failAnalyser: false, failDirect: false,
    // Chromium keeps resume() pending while there was no user gesture
    resume() { log.resumes++; if (!resumeWorks) return new Promise(() => {}); ctx.state = "running"; ctx.onstatechange?.(); return Promise.resolve(); },
    suspend() { log.suspends++; suspendGate = deferred(); return suspendGate.promise.then(() => { ctx.state = "suspended"; }); },
    createAnalyser() { log.created.push("analyser"); return node("analyser", { failConnect: () => ctx.failAnalyser }); },
    createMediaElementSource() { log.created.push("elementSource"); return node("elementSource", { failConnect: (to) => (to.name === "analyser" ? ctx.failAnalyser : ctx.failDirect) }); },
    createMediaStreamSource() { return node("streamSource"); },
  };
  return { ctx, log, finishSuspend: () => suspendGate?.resolve() };
}
const gestureTarget = () => { const t = new EventTarget(); return t; };

describe("voice_level: suspend-in-flight, no-gesture cache, transactional tap", () => {
  test("prepare() awaits an in-flight idle suspend() before resuming (never routes into a suspending context)", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const fa = fakeCtx();
    const meter = createOutputLevelMeter({ makeContext: () => fa.ctx, now: () => 0, gestureTarget: gestureTarget() });
    const untap = meter.tapElement({});
    untap(); // sentence ended -> idle suspend scheduled
    t.mock.timers.tick(IDLE_SUSPEND_MS + 1);
    assert.equal(fa.log.suspends, 1, "suspend() is in flight");
    assert.equal(meter.tapElement({}), null, "never route a new element while the suspend is in flight");
    let ready = null;
    meter.prepare().then((v) => { ready = v; });
    await Promise.resolve(); await Promise.resolve();
    assert.equal(ready, null, "prepare() waits for the suspend to finish");
    assert.equal(fa.log.resumes, 0, "no resume races the suspend");
    fa.finishSuspend();
    for (let i = 0; i < 10 && ready === null; i++) await Promise.resolve();
    assert.equal(ready, true);
    assert.equal(fa.ctx.state, "running", "resumed AFTER the suspend settled");
    assert.ok(fa.log.resumes >= 1);
  });
  test("a no-gesture prepare() verdict is cached: later sentences never wait again until a gesture", async () => {
    const fa = fakeCtx({ resumeWorks: false }); fa.ctx.state = "suspended";
    const target = gestureTarget();
    const meter = createOutputLevelMeter({ makeContext: () => fa.ctx, now: () => 0, gestureTarget: target });
    let t0 = Date.now();
    assert.equal(await meter.prepare(60), false);
    assert.ok(Date.now() - t0 >= 50, "the first attempt waits the bounded time");
    assert.equal(meter.noGesture, true);
    t0 = Date.now();
    for (let i = 0; i < 5; i++) assert.equal(await meter.prepare(60), false);
    assert.ok(Date.now() - t0 < 40, `cached verdict: no per-sentence stall (${Date.now() - t0} ms for 5 sentences)`);
    target.dispatchEvent(new Event("pointerdown"));
    assert.equal(meter.noGesture, false, "a user gesture clears the verdict");
    fa.ctx.resume = () => { fa.ctx.state = "running"; fa.ctx.onstatechange?.(); return Promise.resolve(); };
    assert.equal(await meter.prepare(60), true);
    // a context that starts running on its own clears it too
    const fb = fakeCtx({ resumeWorks: false }); fb.ctx.state = "suspended";
    const m2 = createOutputLevelMeter({ makeContext: () => fb.ctx, now: () => 0, gestureTarget: gestureTarget() });
    assert.equal(await m2.prepare(20), false); assert.equal(m2.noGesture, true);
    fb.ctx.state = "running"; fb.ctx.onstatechange();
    assert.equal(m2.noGesture, false);
  });
  test("concurrent prepare() calls share one attempt (the reply-start prepare overlaps synthesis)", async () => {
    const fa = fakeCtx({ resumeWorks: false }); fa.ctx.state = "suspended";
    const meter = createOutputLevelMeter({ makeContext: () => fa.ctx, now: () => 0, gestureTarget: gestureTarget() });
    const a = meter.prepare(40); const b = meter.prepare(40);
    assert.equal(a, b);
    assert.equal(await a, false);
  });
  test("transactional tapElement: analyser built BEFORE the capture; a failed route wires the source straight to the speakers", () => {
    const fa = fakeCtx();
    const meter = createOutputLevelMeter({ makeContext: () => fa.ctx, now: () => 0, gestureTarget: gestureTarget() });
    fa.ctx.failAnalyser = true;
    const off = meter.tapElement({});
    assert.deepEqual(fa.log.created, ["analyser", "elementSource"], "analyser first, capture second");
    assert.equal(typeof off, "function"); assert.equal(off.direct, true);
    assert.deepEqual(fa.log.connects.at(-1), ["elementSource", "destination"], "the captured element stays audible");
    assert.equal(meter.tapCount, 0);
    fa.ctx.failDirect = true;
    const broken = meter.tapElement({});
    assert.equal(broken.broken, true, "captured but silent -> the caller recreates an untapped <audio>");
    fa.ctx.createAnalyser = () => { throw new Error("no analyser"); };
    const created = fa.log.created.length;
    assert.equal(meter.tapElement({}), null, "an analyser failure happens before any capture");
    assert.equal(fa.log.created.length, created, "nothing was captured");
  });
  test("voice.js fails open to a fresh untapped <audio> for a broken / non-running routed context", () => {
    const v = read("web/voice.js");
    assert.match(v, /const live = untap && !untap\.broken && outLevel\.isRunning\(\) \? untap : null;/);
    assert.match(v, /if \(untap && !live\) \{[^\n]*a = new Audio\(url\); curAudio = a; \}/);
  });
});

// ------------------------------------------------------------------ Windows speechSynthesis (AUD-10)
class FakeUtterance { constructor(text) { this.text = text; this.rate = 1; } }
function fakeSynth(behave) {
  const s = { speaking: false, spoken: [], cancels: 0, pauses: 0,
    speak(u) { s.spoken.push(u); behave(u, s); },
    cancel() { s.cancels++; s.speaking = false; },
    pause() { s.pauses++; }, resume() { s.pauses++; } };
  return s;
}
const normal = (u, s) => setTimeout(() => { s.speaking = true; u.onstart?.(); setTimeout(() => { s.speaking = false; u.onend?.(); }, 1); }, 1);

describe("Windows Built-in voice robustness", () => {
  test(`chunks are <= ${WINDOWS_CHUNK_MAX} chars, cut at clause / word boundaries, keeping every word`, () => {
    const text = `${"The quick brown fox jumps over the lazy dog, ".repeat(9)}done.`;
    const chunks = windowsSpeechChunks(text);
    assert.ok(chunks.length >= 3);
    assert.ok(chunks.every((c) => c.length <= WINDOWS_CHUNK_MAX), chunks.map((c) => c.length).join(","));
    assert.equal(norm(chunks.join(" ")), norm(text));
    assert.ok(chunks.slice(0, -1).every((c) => /[,\w]$/.test(c) && !/\s$/.test(c)));
    assert.ok(estimateSpeechMs("x".repeat(160)) > estimateSpeechMs("short"));
  });
  test("a long sentence is spoken as several utterances in order", async () => {
    const s = fakeSynth(normal);
    const sp = createWindowsSpeaker({ getSynth: () => s, getUtterance: () => FakeUtterance });
    const text = `${"Alpha beta gamma delta epsilon zeta eta theta, ".repeat(8)}end.`;
    await sp.speak(text, 1);
    assert.ok(s.spoken.length >= 3);
    assert.equal(norm(s.spoken.map((u) => u.text).join(" ")), norm(text));
    assert.equal(s.pauses, 0, "no pause()/resume() keep-alive hacks");
  });
  test("speak() settles after a cancel() before calling speechSynthesis.speak()", async () => {
    const s = fakeSynth(normal); s.speaking = true;
    const sp = createWindowsSpeaker({ getSynth: () => s, getUtterance: () => FakeUtterance });
    sp.cancel(); s.speaking = true; // Chromium may still report speaking right after cancel()
    setTimeout(() => { s.speaking = false; }, 25);
    const p = sp.speak("Sentence one is here.", 1);
    await Promise.resolve();
    assert.equal(s.spoken.length, 0, "never speak() in the same tick as cancel()");
    await p;
    assert.equal(s.spoken.length, 1);
  });
  test("unexpected 'interrupted' before onstart (same generation) is retried ONCE; a second drop rejects", async () => {
    let n = 0;
    const s = fakeSynth((u, syn) => { n++; if (n === 1) setTimeout(() => u.onerror?.({ error: "interrupted" }), 1); else normal(u, syn); });
    const sp = createWindowsSpeaker({ getSynth: () => s, getUtterance: () => FakeUtterance, isCurrent: () => true });
    await sp.speak("Sentence one is dropped once.", 1);
    assert.equal(s.spoken.length, 2, "dropped before it started -> retried once");
    const s2 = fakeSynth((u) => setTimeout(() => u.onerror?.({ error: "interrupted" }), 1));
    const sp2 = createWindowsSpeaker({ getSynth: () => s2, getUtterance: () => FakeUtterance, isCurrent: () => true });
    await assert.rejects(sp2.speak("Always dropped.", 1), /interrupted/);
    assert.equal(s2.spoken.length, 2, "never more than one retry");
  });
  test("'interrupted' after onstart advances without replaying; after an intentional stop it is success", async () => {
    const s = fakeSynth((u) => setTimeout(() => { u.onstart?.(); setTimeout(() => u.onerror?.({ error: "interrupted" }), 1); }, 1));
    const sp = createWindowsSpeaker({ getSynth: () => s, getUtterance: () => FakeUtterance, isCurrent: () => true });
    await sp.speak("Started then cut.", 1);
    assert.equal(s.spoken.length, 1, "words already spoken are never repeated");
    let gen = 1;
    const s3 = fakeSynth((u) => setTimeout(() => { gen = 2; u.onerror?.({ error: "canceled" }); }, 1));
    const sp3 = createWindowsSpeaker({ getSynth: () => s3, getUtterance: () => FakeUtterance, isCurrent: (g) => g === gen });
    await sp3.speak(`${"Stop me now please, ".repeat(12)}end.`, 1);
    assert.equal(s3.spoken.length, 1, "a Stop / switch ends the reply: no retry, no further chunks");
  });
  test("a real speech error still rejects (surfaced to the streamer)", async () => {
    const s = fakeSynth((u) => setTimeout(() => u.onerror?.({ error: "synthesis-failed" }), 1));
    const sp = createWindowsSpeaker({ getSynth: () => s, getUtterance: () => FakeUtterance });
    await assert.rejects(sp.speak("Broken voice.", 1), /synthesis-failed/);
  });
  test("watchdog: no onstart -> cancel + one retry, then advance; started but no onend -> cancel + advance (no replay)", async () => {
    const silent = fakeSynth(() => {});
    const sp = createWindowsSpeaker({ getSynth: () => silent, getUtterance: () => FakeUtterance, startTimeoutMs: 15, settleMs: 5 });
    const t0 = Date.now();
    await sp.speak("Never starts.", 1);
    assert.equal(silent.spoken.length, 2, "retried once (it never started), then advanced");
    assert.ok(silent.cancels >= 2, "each stuck utterance is cancelled");
    assert.ok(Date.now() - t0 < 1000);
    const stuck = fakeSynth((u) => setTimeout(() => u.onstart?.(), 1));
    const sp2 = createWindowsSpeaker({ getSynth: () => stuck, getUtterance: () => FakeUtterance, estimate: () => 10, endSlackMs: 10, settleMs: 5 });
    await sp2.speak("Starts but never ends.", 1);
    assert.equal(stuck.spoken.length, 1, "started speech is never replayed");
    assert.ok(stuck.cancels >= 1);
    assert.equal(stuck.pauses + silent.pauses, 0);
  });
  test("voice.js speaks the Windows voice only through the generation-aware speaker", () => {
    const v = read("web/voice.js");
    assert.match(v, /const winSpeaker = createWindowsSpeaker\(\{/);
    assert.match(v, /isCurrent: \(gen\) => gen === speakGen,/);
    assert.match(v, /return winSpeaker\.speak\(text, speakGen\);/);
    assert.doesNotMatch(v, /e\.error === "interrupted" \|\| e\.error === "canceled" \? resolve\(\)/);
    assert.doesNotMatch(v, /speechSynthesis\??\.(?:pause|resume)\(/);
  });
});
