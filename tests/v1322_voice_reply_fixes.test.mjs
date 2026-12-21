// Voice reply fixes: (a) audio clips are not blocked by the CSP, (b) a clip that fails to PLAY really falls back to
// the Windows voice instead of stopping silently, (c) GPT Voice without an OpenAI key keeps free Edge Online and says so.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createSentenceStreamer, nextTtsFallback, activeVoice, planTts } from "../web/voice_engines.js";
import { SHELL_CSP } from "../server/local_open.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const tick = () => new Promise((r) => setImmediate(r));
const directives = (csp) => Object.fromEntries(csp.split(";").map((d) => d.trim().split(/\s+/)).filter((d) => d[0]).map(([k, ...v]) => [k, v]));

describe("(a) CSP lets voice replies play their in-memory audio clips", () => {
  const sources = {
    "server SHELL_CSP header": SHELL_CSP,
    "web/index.html meta": read("web", "index.html").match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)[1],
    "src-tauri/tauri.conf.json": JSON.parse(read("src-tauri", "tauri.conf.json")).app.security.csp,
  };
  test("voice playback uses blob: URLs for every server engine (Edge Online / Kokoro / Piper)", () => {
    const voice = read("web", "voice.js");
    assert.match(voice, /return \{ kind: "url", url: URL\.createObjectURL\(await res\.blob\(\)\) \}/, "synthServer -> blob URL");
    // v2.4.3: synth also receives the per-sentence AbortSignal and the one-sentence fallback flag
    assert.match(voice, /synth: \(sentence, signal, o\) => \(engineFor\(o\) === "windows" \? \{ kind: "windows", text: sentence \} : synthServer\(sentence, engineFor\(o\), signal\)\)/, "every non-Windows engine goes through synthServer");
    assert.match(voice, /new Audio\(url\)/);
  });
  for (const [name, csp] of Object.entries(sources)) {
    test(`${name}: media-src allows 'self' + blob: and nothing broader`, () => {
      const d = directives(csp);
      assert.deepEqual(d["media-src"], ["'self'", "blob:"], "without media-src the <audio> blob: clip falls back to default-src 'self' and is blocked");
      assert.deepEqual(d["default-src"], ["'self'"], "default-src is not weakened");
      assert.deepEqual(d["script-src"], ["'self'"]);
      assert.deepEqual(d["object-src"], ["'none'"]);
    });
  }
  test("the HTML meta CSP stays identical to the server header", () => {
    assert.equal(sources["web/index.html meta"], SHELL_CSP);
  });
});

describe("(b) a clip that cannot PLAY falls back to the Windows voice and keeps speaking", () => {
  // Mirrors web/voice.js speak(): onError switches to nextTtsFallback() and returns "retry", or "stop" when none is left.
  function harness({ windowsFails = false } = {}) {
    let engine = "edge"; const spoken = []; const errors = []; const disposed = []; let done = 0;
    const st = createSentenceStreamer({
      prefetch: 1,
      synth: async (s) => (engine === "windows" ? { kind: "windows", text: s } : { kind: "url", url: `blob:${engine}:${s}` }),
      play: async (clip) => {
        if (clip.kind === "url") throw new Error("audio playback failed"); // CSP-blocked / undecodable clip
        if (windowsFails) throw new Error("synthesis-failed");
        spoken.push(clip.text);
      },
      dispose: (clip) => { if (clip?.kind === "url") disposed.push(clip.url); },
      onError: (e) => {
        errors.push(`${engine}:${e.message}`);
        const next = nextTtsFallback(engine, { hasSpeechSynthesis: true });
        if (!next) return "stop";
        engine = next; return "retry";
      },
      onDone: () => done++,
    });
    return { st, spoken, errors, disposed, get done() { return done; } };
  }

  test("every sentence is spoken by the Windows voice, once each, with ONE fallback notice", async () => {
    const h = harness();
    h.st.speakAll("Alpha sentence one. Beta sentence two. Gamma sentence three.");
    for (let i = 0; i < 12; i++) await tick();
    assert.deepEqual(h.spoken, ["Alpha sentence one.", "Beta sentence two.", "Gamma sentence three."], "no sentence dropped or spoken twice");
    assert.deepEqual(h.errors, ["edge:audio playback failed"], "the prefetched Edge clip is re-synthesized, not played and failed again");
    assert.equal(h.st.cancelled, false, "the reply is not cancelled after the fallback");
    assert.equal(h.done, 1);
    assert.ok(h.disposed.includes("blob:edge:Alpha sentence one.") && h.disposed.includes("blob:edge:Beta sentence two."), "stale blob URLs are released");
  });

  test("if the Windows voice also fails the error is surfaced and the stream stops (no silent loop)", async () => {
    const h = harness({ windowsFails: true });
    h.st.speakAll("Alpha sentence one. Beta sentence two.");
    for (let i = 0; i < 12; i++) await tick();
    assert.deepEqual(h.spoken, []);
    assert.deepEqual(h.errors, ["edge:audio playback failed", "windows:synthesis-failed"]);
    assert.equal(h.st.cancelled, true); assert.equal(h.done, 1);
  });

  test("voice.js wires the Windows fallback into the same retry path (and toasts when nothing is left)", () => {
    const voice = read("web", "voice.js");
    assert.match(voice, /const next = nextTtsFallback\(engine, \{ hasSpeechSynthesis: hasWin \}\);\s*if \(!next\) \{ toast\(`Voice: \$\{e\.message\}`, \{ error: true \}\); return "stop"; \}/);
    assert.match(voice, /engine = next;\s*return "retry";/);
    assert.match(voice, /play: \(clip\) => \(clip\.kind === "windows" \? speakWindows\(clip\.text\) : playUrl\(clip\.url\)\)/);
  });
});

describe("(c) active voice: GPT Voice without an OpenAI key keeps free Edge Online and says so", () => {
  test("no key -> Edge Online (free) with the reason", () => {
    assert.deepEqual(planTts("gpt"), { engine: "edge", notice: null }, "free Edge Online stays the default fallback");
    assert.deepEqual(activeVoice("gpt", { hasOpenAiKey: false }), { engine: "edge", label: "Edge Online (free)", reason: "no OpenAI key saved", fallback: true, text: "Edge Online (free) - no OpenAI key saved" });
  });
  test("key saved -> GPT Voice; key saved but GPT Voice down -> Edge Online with that reason", () => {
    assert.equal(activeVoice("gpt", { hasOpenAiKey: true }).text, "GPT Voice");
    assert.equal(activeVoice("gpt", { hasOpenAiKey: true, realtimeDown: true }).text, "Edge Online (free) - GPT Voice is unavailable right now");
  });
  test("other engines: chosen voice when ready, Windows voice with a reason when not downloaded", () => {
    assert.equal(activeVoice("edge").text, "Edge Online");
    assert.equal(activeVoice("kokoro", { ready: { kokoro: true } }).text, "Kokoro");
    assert.equal(activeVoice("piper", { ready: {} }).text, "Windows Built-in - Piper is not downloaded");
    assert.equal(activeVoice("windows").fallback, false);
  });
  test("the voice bar and Settings › Voice both show the active voice from activeVoice()", () => {
    const voice = read("web", "voice.js"); const settings = read("web", "settings_modal.js");
    assert.match(voice, /const modeLabel = \(\) => \(effectiveMode\(\) === "realtime" \? "GPT Voice" : `\$\{voiceNow\(\)\.text\}/);
    assert.match(voice, /setStatus\("needsKey", `\$\{voiceNow\(\)\.text\}\. Add an OpenAI key/);
    assert.match(voice, /needsKey: "No OpenAI Key -> Free Edge Online"/);
    assert.match(settings, /activeVoice\("gpt", \{ hasOpenAiKey: false, ready: vready \}\)/);
    assert.match(settings, /vHasKey = Boolean\(st\.hasOpenAiKey\); hints\(\);/);
  });
});
