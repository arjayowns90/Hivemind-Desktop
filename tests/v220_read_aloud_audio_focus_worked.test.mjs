import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { markdownToSpeech, createAudioFocus } from "../web/audio_focus.js";
import { createStreamParser } from "../server/runners.mjs";
import { activitySteps, queenActivityMeta } from "../server/orchestrator.mjs";
import { stepsHtml, stepsSummary } from "../web/render_utils.js";
import { DEFAULT_VOICE, migrateVoice, normalizeUiSettings } from "../server/state_store.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

test("v2.2.0 markdownToSpeech strips markdown syntax, code blocks, links and URLs into clean spoken prose", () => {
  const md = [
    "## Summary",
    "- **Fixed** `audio_focus.js` — see [Release notes](https://example.com/release).",
    "- Bare link https://example.com/foo removed cleanly.",
    "```js",
    "const secret = 123;",
    "```",
    "> Final _note_ ready.",
  ].join("\n");
  const spoken = markdownToSpeech(md);
  assert.match(spoken, /Summary/);
  assert.match(spoken, /Fixed audio_focus\.js/);
  assert.match(spoken, /Release notes/);
  assert.match(spoken, /Code block omitted\./);
  assert.match(spoken, /Final note ready\./);
  assert.doesNotMatch(spoken, /https?:\/\//);
  assert.doesNotMatch(spoken, /const secret/);
  assert.doesNotMatch(spoken, /[*#`]/);

  // Prose comparisons with < and > stay intact; unterminated trailing code fences are still omitted
  const edge = markdownToSpeech("Check a < b and c > d cleanly.\n```py\nunclosed_code()");
  assert.match(edge, /a < b and c > d cleanly\./);
  assert.doesNotMatch(edge, /unclosed_code/);
});

test("v2.2.0 audioFocus handles synchronous reentrancy (tab interrupts speech, voice->read_aloud) and unmute exclusivity", () => {
  let clock = 1000;
  const events = [];
  let af;
  af = createAudioFocus({
    enabled: true,
    now: () => clock,
    pauseTab: (id) => events.push(["pause", id]),
    resumeTab: (id) => events.push(["resume", id]),
    // Simulate synchronous onSpeechEnd inside stopSpeech (the exact real voice.js callback path!)
    stopSpeech: (kind) => { events.push(["stopSpeech", kind]); af.onSpeechEnd(kind); },
    isTabEligible: () => true,
  });

  // Tab A playing -> Read Aloud pauses A -> Tab B starts playing -> Read Aloud stops synchronously:
  // Tab A MUST NOT resume and steal focus from Tab B!
  af.onTabAudio("tA", true);
  af.onSpeechStart("read_aloud");
  af.onTabAudio("tB", true);
  assert.deepEqual(events, [["pause", "tA"], ["stopSpeech", "read_aloud"]]);
  assert.deepEqual(af.snapshot().playingTabs, ["tB"]);

  // Tab B pauses -> Tab A resumes; then voice starts -> switches straight to read_aloud (sync onSpeechEnd):
  // Tab A MUST NOT resume during the voice -> read_aloud handoff!
  events.length = 0;
  af.onTabAudio("tB", false);
  assert.deepEqual(events, [["resume", "tA"]]);
  af.onTabAudio("tA", true);
  events.length = 0;
  af.onSpeechStart("voice");
  af.onSpeechStart("read_aloud");
  assert.deepEqual(events, [["pause", "tA"], ["stopSpeech", "voice"]]);
  assert.equal(af.snapshot().activeSpeech, "read_aloud");

  // Unmuting an already-playing muted tab enforces exclusivity immediately
  events.length = 0;
  af.onSpeechEnd("read_aloud");
  af.onTabAudio("tA", true);
  events.length = 0;
  af.onTabMuted("tC", false, { playing: true });
  assert.deepEqual(events, [["pause", "tA"]]);
  assert.deepEqual(af.snapshot().playingTabs, ["tC"]);
});

test("v2.2.0 createAudioFocus enforces one audio source across tabs, Read Aloud, and Voice with LIFO auto-resume", () => {
  let clock = 1000;
  const events = [];
  const eligible = new Set(["t1", "t2", "t3"]);
  const af = createAudioFocus({
    enabled: true,
    now: () => clock,
    pauseTab: (id) => events.push(["pause", id]),
    resumeTab: (id) => events.push(["resume", id]),
    stopSpeech: (kind) => events.push(["stopSpeech", kind]),
    isTabEligible: (id) => eligible.has(id),
  });

  // Tab 1 starts playing -> no pause
  af.onTabAudio("t1", true);
  assert.deepEqual(events, []);

  // Tab 2 starts playing -> Tab 1 auto-pauses
  af.onTabAudio("t2", true);
  assert.deepEqual(events, [["pause", "t1"]]);

  // Tab 1 emits audio=false from our own pauseTab() within grace window -> must NOT bounce/resume anything
  clock += 300;
  af.onTabAudio("t1", false);
  assert.deepEqual(events, [["pause", "t1"]]);

  // Read Aloud starts -> Tab 2 auto-pauses
  clock += 500;
  af.onSpeechStart("read_aloud");
  assert.deepEqual(events, [["pause", "t1"], ["pause", "t2"]]);
  clock += 200;
  af.onTabAudio("t2", false); // self-pause bounce ignored
  assert.deepEqual(events, [["pause", "t1"], ["pause", "t2"]]);

  // Read Aloud finishes -> Tab 2 auto-resumes (LIFO)
  clock += 4000;
  af.onSpeechEnd("read_aloud");
  assert.deepEqual(events, [["pause", "t1"], ["pause", "t2"], ["resume", "t2"]]);
  af.onTabAudio("t2", true);

  // Tab 2 closes -> Tab 1 auto-resumes
  eligible.delete("t2");
  af.onTabGone("t2");
  assert.deepEqual(events.at(-1), ["resume", "t1"]);
  af.onTabAudio("t1", true);

  // Read Aloud starts, then Tab 3 starts playing -> Read Aloud stops immediately
  af.onSpeechStart("read_aloud");
  af.onTabAudio("t3", true);
  assert.deepEqual(events.at(-1), ["stopSpeech", "read_aloud"]);

  // Turning feature off allows simultaneous audio and clears stack
  af.setEnabled(false);
  const before = events.length;
  af.onTabAudio("t1", true);
  assert.equal(events.length, before);
});

test("v2.2.0 state_store defaults, migrates, and validates autoReadAloud and singleAudioAutoPause", () => {
  assert.equal(DEFAULT_VOICE.autoReadAloud, false);
  assert.equal(DEFAULT_VOICE.singleAudioAutoPause, true);
  assert.equal(migrateVoice({}).autoReadAloud, false);
  assert.equal(migrateVoice({}).singleAudioAutoPause, true);
  assert.equal(migrateVoice({ autoReadAloud: true, singleAudioAutoPause: false }).autoReadAloud, true);
  assert.equal(migrateVoice({ autoReadAloud: true, singleAudioAutoPause: false }).singleAudioAutoPause, false);

  const next = normalizeUiSettings({ voice: { autoReadAloud: true, singleAudioAutoPause: false } }, { voice: migrateVoice({}) });
  assert.equal(next.voice.autoReadAloud, true);
  assert.equal(next.voice.singleAudioAutoPause, false);
  assert.throws(() => normalizeUiSettings({ voice: { autoReadAloud: "yes" } }, { voice: migrateVoice({}) }));
  assert.throws(() => normalizeUiSettings({ voice: { singleAudioAutoPause: 1 } }, { voice: migrateVoice({}) }));
});

test("v2.2.0 stream parser captures real Claude thinking, Codex reasoning, and agy thoughts -> expandable Worked for drawer", () => {
  // 1. Claude Code thinking + tool_use
  const pClaude = createStreamParser("claude");
  pClaude.push(JSON.stringify({
    type: "assistant",
    message: {
      content: [
        { type: "thinking", thinking: "Inspecting voice settings before editing." },
        { type: "tool_use", name: "Read", input: { file_path: "web/voice.js" } },
        { type: "text", text: "Done." },
      ],
    },
  }));
  const rClaude = pClaude.finish();
  assert.ok(rClaude.steps.some((s) => s.type === "thinking" && /Inspecting voice settings/.test(s.text)));
  const metaClaude = queenActivityMeta({ durationMs: 21_400, steps: rClaude.steps });
  assert.equal(metaClaude.durationMs, 21400);
  assert.equal(metaClaude.steps.length, 2);
  assert.match(stepsSummary(metaClaude), /^Worked for 21s · Read 1 file$/);
  assert.match(stepsHtml(metaClaude), /^<details class="msg-steps">.*Inspecting voice settings/s);

  // 2. Codex reasoning-only turn -> still produces an expandable Worked for Xs · Thought drawer (zero faking!)
  const pCodex = createStreamParser("codex");
  pCodex.push(JSON.stringify({ type: "item.completed", item: { type: "reasoning", text: "Checking context meter math carefully." } }));
  pCodex.push(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Looks clean." } }));
  const rCodex = pCodex.finish();
  const metaCodex = queenActivityMeta({ durationMs: 14_000, steps: rCodex.steps });
  assert.equal(stepsSummary(metaCodex), "Worked for 14s · Thought");
  assert.match(stepsHtml(metaCodex), /^<details class="msg-steps">/);

  // 3. Antigravity thought step
  const pAgy = createStreamParser("agy");
  pAgy.push(JSON.stringify({ event: "step_update", step_update: { step_index: 0, step_type: "thinking", text_delta: "Planning audio focus wiring." } }));
  pAgy.push(JSON.stringify({ event: "step_update", step_update: { step_index: 1, step_type: "agent_response", text_delta: "Ready." } }));
  const rAgy = pAgy.finish();
  assert.ok(rAgy.steps.some((s) => s.type === "thinking" && /Planning audio focus/.test(s.text)));

  // 4. Extra real dispatch/review steps
  const withDispatch = activitySteps([], [{ kind: "agent", name: "Dispatched Fix bee", summary: "Fix audio focus", status: "done" }]);
  assert.equal(withDispatch.length, 1);
  assert.equal(withDispatch[0].kind, "agent");
});

test("v2.2.0 wiring: Read Aloud, single-audio auto-pause, and native media_pause/media_resume hooks exist", () => {
  const rust = read("src-tauri/src/native_browser.rs");
  assert.match(rust, /"media_pause"\s*=>/);
  assert.match(rust, /"media_resume"\s*=>/);
  assert.match(rust, /hmdAutoPaused/);

  const app = read("web/app.js");
  assert.match(app, /createAudioFocus\(/);
  assert.match(app, /data-readmsg=/);
  assert.match(app, /syncReadAloudButtons\(/);
  assert.match(app, /checkAutoReadAloud\(/);

  const voice = read("web/voice.js");
  assert.match(voice, /function readAloud\(/);
  assert.match(voice, /function stopReadAloud\(/);
  assert.match(voice, /onSpeechState/);

  const settings = read("web/settings_modal.js");
  assert.match(settings, /data-vautoread/);
  assert.match(settings, /data-vsingleaudio/);

  const menu = read("web/menu_items.js");
  assert.match(menu, /Read aloud/);
});
