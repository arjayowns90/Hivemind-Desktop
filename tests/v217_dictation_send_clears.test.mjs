// v2.1.7 Bug: "I dictate, then send. It sends, but the dictation is still written in the chat box and I have to delete it
// each time." Root cause: sending never ended the chat-box dictation session, so the recognizer's next result / onend
// (or an offline engine's final transcript) wrote prefix + the whole dictation back into the emptied chat box.
// Invariant: a dictation session writes into the chat box only until it is closed; a send closes it first.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createVoice } from "../web/voice.js";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

// ---- tiny headless DOM stubs (no browser, no window)
class El {
  constructor() { this.dataset = {}; this.style = {}; this.children = []; this.hidden = false; this.textContent = ""; this.innerHTML = ""; }
  get classList() { return { toggle() {}, add() {}, remove() {}, contains: () => false }; }
  setAttribute() {} removeAttribute() {} addEventListener() {} focus() {}
  querySelector() { return new El(); }
}
function composerStub() {
  return { id: "composer", value: "", selectionStart: 0, selectionEnd: 0, setSelectionRange(a) { this.selectionStart = a; this.selectionEnd = a; }, dispatchEvent() { return true; }, focus() {} };
}
let lastSr = null;
class FakeSR { constructor() { lastSr = this; } start() {} stop() {} abort() {} }
const result = (text, isFinal) => Object.assign([{ transcript: text }], { isFinal });
/** A continuous SpeechRecognition event: `results` is the whole session list, `resultIndex` the first changed entry. */
const srEvent = (resultIndex, ...results) => ({ resultIndex, results });

function setup({ fetchImpl } = {}) {
  const els = new Map();
  globalThis.document = { querySelector: (s) => { if (!els.has(s)) els.set(s, new El()); return els.get(s); }, getElementById: () => null, activeElement: null };
  globalThis.window = globalThis;
  globalThis.addEventListener ??= () => {};
  globalThis.localStorage = { getItem: () => null, setItem() {} };
  globalThis.SpeechRecognition = FakeSR;
  globalThis.requestAnimationFrame ??= () => 0; globalThis.cancelAnimationFrame ??= () => {};
  globalThis.fetch = fetchImpl || (async () => ({ ok: true, json: async () => ({}) }));
  const composer = composerStub();
  const voice = createVoice({ composer });
  return { voice, composer };
}
/** What app.js sendInner + afterSent do with the chat box (composerAfterSend for an unchanged draft -> ""). */
async function sendLikeApp(voice, composer) {
  if (voice.dictating) await voice.stopDictate();
  const sent = composer.value;
  await Promise.resolve(); // the POST is in flight
  composer.value = composer.value === sent ? "" : composer.value;
  return sent;
}

describe("v2.1.7 sending while / right after dictating leaves the chat box empty", () => {
  test("Windows dictation: send while dictating sends the words, and late result + onend never refill the box", async () => {
    const { voice, composer } = setup();
    voice.toggleDictate();
    assert.equal(voice.dictating, true);
    lastSr.onresult(srEvent(0, result("hello world", true)));
    lastSr.onresult(srEvent(1, result("hello world", true), result(" and more", false)));
    assert.equal(composer.value, "hello world and more");
    const sent = await sendLikeApp(voice, composer);
    assert.equal(sent, "hello world and more");
    assert.equal(composer.value, "");
    assert.equal(voice.dictating, false, "the send ended the dictation session");
    // the recognizer still flushes its last final result and onend after stop()
    lastSr.onresult(srEvent(1, result("hello world", true), result(" and more", true)));
    lastSr.onend();
    assert.equal(composer.value, "", "late recognizer events after the send must not repopulate the chat box");
  });

  test("Windows dictation: stopped by hand, then sent: late events stay dropped", async () => {
    const { voice, composer } = setup();
    voice.toggleDictate();
    lastSr.onresult(srEvent(0, result("note to self", true)));
    voice.toggleDictate(); // click Dictate again = stop & insert
    assert.equal(composer.value, "note to self");
    await sendLikeApp(voice, composer);
    lastSr.onresult(srEvent(0, result("note to self", true)));
    lastSr.onend();
    assert.equal(composer.value, "");
  });

  test("offline engine: Enter during 'Transcribing…' waits for the final transcript, sends it, and the box stays empty", async () => {
    let release; const sttReply = new Promise((r) => { release = r; });
    const fetchImpl = async (path) => {
      if (path === "/api/voice/status") return { ok: true, json: async () => ({ mode: "local", sttEngine: "whisper", modelsReady: { whisper: true } }) };
      if (path === "/api/voice/stt") { await sttReply; return { ok: true, json: async () => ({ text: "offline words" }) }; }
      return { ok: true, json: async () => ({}) };
    };
    const { voice, composer } = setup({ fetchImpl });
    const node = () => ({ connect() {}, disconnect() {} });
    globalThis.AudioContext = class { constructor() { this.state = "running"; this.sampleRate = 16000; this.destination = {}; } createMediaStreamSource() { return node(); } createScriptProcessor() { return node(); } suspend() { return Promise.resolve(); } resume() { return Promise.resolve(); } };
    const track = { readyState: "live", stop() {} };
    Object.defineProperty(globalThis.navigator, "mediaDevices", { configurable: true, value: { getUserMedia: async () => ({ getAudioTracks: () => [track], getTracks: () => [track] }) } });
    await voice.refresh();
    voice.toggleDictate(); // starts the offline engine
    await new Promise((r) => setTimeout(r, 0)); // the mic opened
    assert.equal(voice.dictating, true);
    voice.toggleDictate(); // stop -> final upload in flight ("Transcribing…")
    const sending = sendLikeApp(voice, composer); // user presses Enter right away
    release();
    const sent = await sending;
    assert.equal(sent, "offline words", "the final transcript lands before the send reads the box");
    assert.equal(composer.value, "");
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(composer.value, "", "nothing writes the transcript back after the send");
    assert.equal(voice.dictating, false);
  });

  test("wiring: app.js ends dictation before sendInner reads the chat box and aborts if thread switched; closed sessions never write", () => {
    const app = read("web/app.js");
    const body = app.slice(app.indexOf("async function sendInner("), app.indexOf("const sentDraft = composer.value;"));
    assert.match(body, /const origThreadId = S\.threadId;[\s\S]*if \(voice\.dictating\)[\s\S]*await voice\.stopDictate\(\);[\s\S]*if \(S\.threadId !== origThreadId\) return;/);
    const voiceSrc = read("web/voice.js");
    assert.match(voiceSrc, /function applyDictatedText\(d, spoken, \{ final = false \} = \{\}\) \{\s*if \(d\.closed\) return;/);
    assert.match(voiceSrc, /stopDictate: stopComposeDictate/);
  });
});
