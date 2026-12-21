// v2.4 Release C — Wave C3 polish: AI Head real audio lip-sync + reachable waiting / reading states, Minimal-view usage
// zoom & pan, honest Add-files picker errors, Voice / Safety / Profile Settings sub-pages, read-only chat import for
// Qwen Code / GitHub Copilot CLI / Aider / OpenCode, and the updated Welcome Tour. Every temp file lives under the OS
// temp dir and is deleted after.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { rmsLevel, smoothLevel, boundaryEnvelope, boundaryPeak, createOutputLevelMeter, BOUNDARY_HOLD_MS } from "../web/voice_level.js";
import { resolveHeadState, toolPulseLevel, TOOL_PULSE_MS, createHeadAnimator, HEAD_STATES } from "../web/honeycomb_head.js";
import { headCueForEvent, HEAD_READING_HOLD_MS } from "../web/worker_activity.js";
import { minimalTrackHtml, trackSpan, zoomView, FULL_VIEW, viewPos } from "../web/usage_chart.js";
import { OPTIONS_TREE, resolveOptionsLeaf, findOptionsLeaf, settingsSearchIndex, SETTINGS_SECTIONS } from "../web/settings_modal.js";
import { IMPORT_FILTERS, sourceCounts, emptyListText } from "../web/chat_import_modal.js";
import { TOUR_STEPS, WELCOME } from "../web/quick_tour.js";
import * as CI from "../server/chat_import.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const tmpDirs = [];
const mkTmp = (tag) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), `hmd-c3-${tag}-`)); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } } });
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };

// ================================================================ 1. AI Head
describe("AI Head: real live audio level (AUD-05: taps only, never a second source)", () => {
  test("rmsLevel: silence is 0, speech-like swings map into a strong 0..1 level", () => {
    assert.equal(rmsLevel(new Uint8Array(512).fill(128)), 0);
    const loud = Uint8Array.from({ length: 512 }, (_, i) => 128 + Math.round(70 * Math.sin(i / 3)));
    const soft = Uint8Array.from({ length: 512 }, (_, i) => 128 + Math.round(8 * Math.sin(i / 3)));
    assert.ok(rmsLevel(loud) > 0.8 && rmsLevel(loud) <= 1, `loud ${rmsLevel(loud)}`);
    assert.ok(rmsLevel(soft) > 0 && rmsLevel(soft) < rmsLevel(loud), `soft ${rmsLevel(soft)}`);
  });
  test("smoothLevel: fast attack, smooth release that decays to exactly 0 when silent", () => {
    let v = 0; v = smoothLevel(v, 0.9, 1 / 60); assert.ok(v > 0.3, `attack ${v}`);
    for (let i = 0; i < 240; i++) v = smoothLevel(v, 0, 1 / 60);
    assert.equal(v, 0);
  });
  test("Windows speechSynthesis word boundaries drive a short envelope (never a flat constant)", () => {
    const peak = boundaryPeak(6);
    assert.equal(boundaryEnvelope(0, peak), 0);
    assert.ok(boundaryEnvelope(45, peak) > boundaryEnvelope(250, peak), "decays after the attack");
    assert.ok(boundaryEnvelope(250, peak) > boundaryEnvelope(600, peak));
    assert.equal(boundaryEnvelope(BOUNDARY_HOLD_MS, peak), 0);
    const samples = new Set([20, 60, 120, 240, 480].map((ms) => boundaryEnvelope(ms, peak).toFixed(3)));
    assert.equal(samples.size, 5, "a real envelope, not a constant");
  });

  /** Fake Web Audio graph that records every connection (and any attempt to create a new sound source). */
  function fakeAudio({ level = 70 } = {}) {
    const log = { connects: [], created: [], state: "running" };
    const node = (kind) => ({ kind, connect(to) { log.connects.push([kind, to.kind]); return to; }, disconnect() { log.connects.push([kind, "x"]); } });
    let amp = level;
    const ctx = {
      get state() { return log.state; }, destination: { kind: "destination" },
      resume: async () => { log.state = "running"; }, suspend: async () => { log.state = "suspended"; },
      createAnalyser() { const a = node("analyser"); a.fftSize = 512; a.getByteTimeDomainData = (buf) => { for (let i = 0; i < buf.length; i++) buf[i] = 128 + Math.round(amp * Math.sin(i / 3)); }; log.created.push("analyser"); return a; },
      createMediaElementSource() { log.created.push("elementSource"); return node("elementSource"); },
      createMediaStreamSource() { log.created.push("streamSource"); return node("streamSource"); },
      createOscillator() { log.created.push("oscillator"); return node("oscillator"); },
      createBufferSource() { log.created.push("bufferSource"); return node("bufferSource"); },
    };
    return { ctx, log, setAmp: (a) => { amp = a; } };
  }

  test("an <audio> sentence is routed element -> AnalyserNode -> destination; the live level rises then decays to 0", async () => {
    const fa = fakeAudio();
    let t = 0;
    const meter = createOutputLevelMeter({ makeContext: () => fa.ctx, now: () => t });
    assert.equal(await meter.prepare(), true);
    const untap = meter.tapElement({ tag: "audio" });
    assert.equal(typeof untap, "function");
    assert.deepEqual(fa.log.connects.slice(0, 2), [["elementSource", "analyser"], ["analyser", "destination"]]);
    let lvl = 0; for (let i = 0; i < 20; i++) { t += 16; lvl = meter.read(); }
    assert.ok(lvl > 0.5, `level while playing ${lvl}`);
    untap();
    for (let i = 0; i < 200; i++) { t += 16; lvl = meter.read(); }
    assert.equal(lvl, 0, "decays to 0 once the sentence ended");
    assert.ok(!fa.log.created.includes("oscillator") && !fa.log.created.includes("bufferSource"), "never creates a second audio source");
  });
  test("GPT Voice: the remote MediaStream is measured by an analyser that is NOT connected to the speakers", () => {
    const fa = fakeAudio();
    const meter = createOutputLevelMeter({ makeContext: () => fa.ctx, now: () => 0 });
    meter.tapStream({ id: "remote" });
    assert.deepEqual(fa.log.connects, [["streamSource", "analyser"]]);
    assert.ok(!fa.log.connects.some(([, to]) => to === "destination"), "no double playback");
    meter.reset(); // Stop keeps a live GPT Voice tap (only sentence <audio> taps and word envelopes are dropped)
    assert.equal(meter.tapCount, 1);
  });
  test("a suspended context never routes an element (the sentence plays untapped instead of risking silence)", () => {
    const fa = fakeAudio(); fa.log.state = "suspended"; fa.ctx.resume = async () => {};
    const meter = createOutputLevelMeter({ makeContext: () => fa.ctx, now: () => 0 });
    assert.equal(meter.tapElement({}), null);
    assert.ok(!fa.log.created.includes("elementSource"));
  });
  test("speechSynthesis word pulses drive read() up and back down to 0", () => {
    let t = 1000; const meter = createOutputLevelMeter({ makeContext: () => fakeAudio().ctx, now: () => t });
    meter.pulseWord(5);
    let peak = 0; for (let i = 0; i < 12; i++) { t += 16; peak = Math.max(peak, meter.read()); }
    assert.ok(peak > 0.3, `word pulse ${peak}`);
    let v = 1; for (let i = 0; i < 200; i++) { t += 16; v = meter.read(); }
    assert.equal(v, 0);
  });
  test("voice.js taps every engine (remote stream, <audio> sentences, Windows onboundary) and exposes getOutputLevel", () => {
    const v = read("web", "voice.js");
    assert.match(v, /import \{ createOutputLevelMeter \} from "\.\/voice_level\.js";/);
    assert.match(v, /remoteTapOff = outLevel\.tapStream\(e\.streams\[0\]\)/);
    assert.match(v, /const untap = outLevel\.tapElement\(a\);/);
    assert.match(v, /u\.onboundary = \(e\) => \{[^}]*outLevel\.pulseWord\(/);
    assert.match(v, /getOutputLevel: \(\) => outLevel\.read\(\)/);
    const lvl = read("web", "voice_level.js");
    assert.doesNotMatch(lvl, /createOscillator\(|createBufferSource\(|new Audio\(/, "AUD-05: never a second audio source");
  });
  test("app.js feeds the head the real level per frame - the hardcoded 0.78 loop is gone", () => {
    const app = read("web", "app.js");
    assert.doesNotMatch(app, /setAudio\([^)]*0\.78/);
    assert.match(app, /const level = voice\.getOutputLevel\(\);\s*head\.setAudio\(level\);/);
    assert.match(app, /if \(st === "speaking"\) runAiHeadAudioLoop\(head\);/);
  });
  test("animator: a real audio level opens the mouth and silence closes it (no synthetic flapping in pauses)", () => {
    const anim = createHeadAnimator({ rand: () => 0.5 });
    let open = 0;
    for (let ms = 1000; ms < 2000; ms += 16) open = Math.max(open, anim.step(ms, { state: "speaking", audio: 0.85 }).talkOpen);
    assert.ok(open > 0.4, `loud speech opens the mouth ${open}`);
    let last = 1;
    for (let ms = 2000; ms < 2600; ms += 16) last = anim.step(ms, { state: "speaking", audio: 0 }).talkOpen;
    assert.ok(last < 0.05, `a pause closes it ${last}`);
    const quiet = createHeadAnimator({ rand: () => 0.5 }); let qOpen = 0;
    for (let ms = 1000; ms < 2000; ms += 16) qOpen = Math.max(qOpen, quiet.step(ms, { state: "speaking", audio: 0.2 }).talkOpen);
    assert.ok(qOpen < open, "quieter audio, smaller mouth");
  });
});

describe("AI Head: waiting / reading states are reachable", () => {
  const base = { voiceState: "ready", now: 10_000 };
  test("waiting: plan approval / question / permission card / quota pause beats thinking and working", () => {
    assert.equal(resolveHeadState({ ...base, waiting: true, busy: true, beeWorking: true }), "waiting");
    assert.equal(resolveHeadState({ ...base, waiting: true, voiceState: "speaking" }), "speaking", "speech still wins");
    assert.equal(resolveHeadState({ ...base, waiting: true, voiceState: "listening" }), "listening");
  });
  test("reading: a tool call within the hold window while the thread is busy or a bee works", () => {
    assert.equal(resolveHeadState({ ...base, busy: true, lastToolAt: 9_000 }), "reading");
    assert.equal(resolveHeadState({ ...base, beeWorking: true, lastToolAt: 9_000 }), "reading");
    assert.equal(resolveHeadState({ ...base, busy: true, lastToolAt: 10_000 - HEAD_READING_HOLD_MS - 1 }), "thinking", "fades back to thinking");
    assert.equal(resolveHeadState({ ...base, lastToolAt: 9_000 }), "idle", "an idle thread never reads");
    assert.equal(resolveHeadState({ ...base, beeWorking: true }), "working");
    assert.ok(HEAD_STATES.includes("waiting") && HEAD_STATES.includes("reading"));
  });
  test("live worker tool events map to reading + a subtle tool pulse", () => {
    assert.equal(headCueForEvent({ type: "tool", name: "Read", detail: "a.js" }), "reading");
    assert.equal(headCueForEvent({ type: "tool", name: "Bash" }), "reading");
    assert.equal(headCueForEvent({ type: "text", text: "hi" }), null);
    assert.equal(headCueForEvent(null), null);
    assert.equal(toolPulseLevel(-1), 0); assert.ok(toolPulseLevel(60) > 0.9); assert.ok(toolPulseLevel(300) < toolPulseLevel(100)); assert.equal(toolPulseLevel(TOOL_PULSE_MS), 0);
  });
  test("app.js wires the waiting sources + tool pulse, and the shader has distinct waiting / reading-pulse branches", () => {
    const app = read("web", "app.js");
    for (const must of ["th?.pendingApproval", "S.st.quotaPaused", "pendingChoiceCard(msgs)", 'meta?.permission?.status === "pending"', "S.aiHead?.pulseTool?.()", 'headCueForEvent(ev) === "reading"']) assert.ok(app.includes(must), must);
    const head = read("web", "honeycomb_head.js");
    assert.match(head, /else if \(uState == 6\) \{/);
    assert.match(head, /if \(uState == 2\) \{ glow \+= 0\.32 \* uAudio;/);
    assert.match(head, /pulseTool\(\) \{/);
  });
});

// ================================================================ 2. Usage Minimal zoom & pan
describe("Usage: Minimal view tracks follow the zoomed window", () => {
  const rows = [{ id: "a", usage: { weeklyPct: 20, weeklyResetsAt: Date.now() + 3 * 864e5 } }, { id: "b", usage: { weeklyPct: 80 } }];
  const pace = (p) => (p.id === "a" ? 50 : 90); // b's pace (90%) falls outside a 10..60 zoom
  const lefts = (html, cls) => [...html.matchAll(new RegExp(`class="${cls}"[^>]*style="left:([\\d.]+)%`, "g"))].map((m) => Number(m[1]));
  test("full view: markers at their raw percentages, no reset chip", () => {
    const html = minimalTrackHtml("7d", rows, FULL_VIEW, { paceOf: pace });
    assert.deepEqual(lefts(html, "u-marker"), [20, 80]);
    assert.doesNotMatch(html, /data-zoom-reset/);
    assert.equal((html.match(/class="u-grid"/g) || []).length, 6);
    assert.deepEqual(lefts(html, "u-pace"), [50, 90]);
  });
  test("zoomed view: positions are projected through views[win], out-of-view markers drop, a compact 1x chip appears", () => {
    const v = { start: 10, end: 60 };
    const html = minimalTrackHtml("7d", rows, v, { paceOf: pace });
    assert.deepEqual(lefts(html, "u-marker"), [viewPos(v, 20)], "80% is outside 10..60");
    assert.deepEqual(lefts(html, "u-pace"), [viewPos(v, 50)]);
    assert.match(html, /class="u-zoom-1x u-track-1x" data-zoom-reset="7d"/);
    const z = zoomView(FULL_VIEW, 4, 0.5, 14);
    assert.notDeepEqual(minimalTrackHtml("5h", [{ id: "c", usage: { fiveHPct: 50 } }], z), minimalTrackHtml("5h", [{ id: "c", usage: { fiveHPct: 50 } }], FULL_VIEW));
  });
  test("trackSpan clips the hover trail / pace zone to the visible window", () => {
    assert.deepEqual(trackSpan(FULL_VIEW, 40), { left: 0, width: 40 });
    const s = trackSpan({ start: 20, end: 70 }, 45); assert.equal(s.left, 0); assert.ok(Math.abs(s.width - 50) < 1e-9);
    assert.deepEqual(trackSpan({ start: 20, end: 70 }, 10), { left: 0, width: 0 });
    assert.deepEqual(trackSpan(FULL_VIEW, null), { left: 0, width: 0 });
  });
  test("the Minimal tracks bind wheel zoom, drag pan and double-click reset with the same helpers", () => {
    const src = read("web", "usage_chart.js");
    const block = src.slice(src.indexOf("for (const win of Object.keys(TRACK))"), src.indexOf('root.addEventListener("click"'));
    for (const must of ['addEventListener("wheel"', "zoomTo(win, zoomView(", 'addEventListener("pointerdown"', "panView(drag.view", 'addEventListener("dblclick"', "resetZoom(win)"]) assert.ok(block.includes(must), must);
    assert.match(src, /const trackHtml = \(win\) => minimalTrackHtml\(win, rowsFor\(win\), views\[win\], \{ color \}\);/);
  });
});

// ================================================================ 3. Add files picker
test("Add files: a native picker failure shows the real error (no silent #fileInput fallback); browser text is honest", () => {
  const app = read("web", "app.js");
  assert.match(app, /async function pickLocalFilesInto\(list, onRender, focus\)/);
  assert.match(app, /toast\(`Could not open the file picker\$\{msg \? `: \$\{msg\}` : ""\}`, \{ error: true/);
  assert.doesNotMatch(app, /catch \{ \$\("#fileInput"\)\.click\(\); \}/);
  assert.doesNotMatch(app, /catch \{ \/\* fallback to HTML input \*\/ \}/);
  assert.ok(app.includes("Video and audio files need the Hivemind Desktop app so they can be linked directly from disk."));
});

// ================================================================ 4. Settings sub-pages
describe("Settings: Voice, Safety and Profile split into nested sub-pages", () => {
  const branch = (cat, sub) => OPTIONS_TREE.find((c) => c.id === cat).children.find((x) => x.id === sub);
  test("tree shape + first-page landing for every existing caller", () => {
    assert.deepEqual(branch("cat_voice", "sub_voice").children.map((x) => x.id), ["voice::engines", "voice::dictation", "voice::playback"]);
    assert.deepEqual(branch("cat_safety", "sub_safety").children.map((x) => x.id), ["safety::approvals", "safety::workers"]);
    assert.deepEqual(branch("cat_general", "sub_profile").children.map((x) => x.id), ["about::updates", "about::data"]);
    assert.equal(resolveOptionsLeaf("voice"), "voice::engines");
    assert.equal(resolveOptionsLeaf("safety"), "safety::approvals");
    assert.equal(resolveOptionsLeaf("about"), "about::updates");
    assert.deepEqual(findOptionsLeaf("voice::playback").path.map((x) => x.label), ["Voice & Shortcuts", "Voice & Dictation"]);
  });
  test("Quick Search indexes every new sub-page and every leaf still opens a real section", () => {
    const idx = settingsSearchIndex();
    for (const id of ["voice::engines", "voice::dictation", "voice::playback", "safety::approvals", "safety::workers", "about::updates", "about::data"]) assert.ok(idx.some((x) => x.id === id), id);
    for (const x of idx) assert.ok(SETTINGS_SECTIONS.some(([id]) => id === x.sec), x.id);
  });
  test("every Voice / Safety / Profile block is tagged with an existing sub-page and the leaf filter covers them", () => {
    const src = read("web", "settings_modal.js");
    const leaves = new Set(settingsSearchIndex().map((x) => x.id));
    const tags = [...src.matchAll(/data-subpage="(\w+)"/g)].map((m) => m[1]);
    assert.ok(tags.length >= 11, `tagged blocks: ${tags.length}`);
    for (const sub of ["engines", "dictation", "playback"]) assert.ok(tags.includes(sub) && leaves.has(`voice::${sub}`), sub);
    for (const sub of ["approvals", "workers"]) assert.ok(tags.includes(sub) && leaves.has(`safety::${sub}`), sub);
    for (const sub of ["updates", "data"]) assert.ok(tags.includes(sub) && leaves.has(`about::${sub}`), sub);
    assert.match(src, /for \(const secId of \["appearance", "window", "layout", "voice", "safety", "about"\]\)/);
    assert.match(src, /if \(blk\.dataset\.dynHide === "1"\) \{ blk\.hidden = true; continue; \}/, "engine-driven hiding never fights the sub-page filter");
    for (const must of ["data-vautoread", "data-vsingleaudio", "data-vstt", "data-vmic", "data-key=", "useGitWorktrees", "data-permission-default", "workerStallSec", "data-upd-now", "data-name"]) assert.ok(src.includes(must), `no setting lost: ${must}`);
  });
});

// ================================================================ 5. Chat import: Qwen / Copilot / Aider / OpenCode
describe("Chat import: Qwen Code, GitHub Copilot CLI, Aider and OpenCode (read-only)", () => {
  test("sources + labels + modal filter chips for all 7 CLIs with an honest empty state", () => {
    assert.deepEqual([...CI.ALL_IMPORT_SOURCES], ["claude", "codex", "antigravity", "qwen", "copilot", "aider", "opencode"]);
    assert.deepEqual([...CI.IMPORT_SOURCES], ["claude", "codex", "antigravity"], "Live Folder Sync sources unchanged");
    for (const s of CI.ALL_IMPORT_SOURCES) assert.ok(CI.SOURCE_LABEL[s], s);
    assert.deepEqual(IMPORT_FILTERS.map(([id]) => id), ["all", ...CI.ALL_IMPORT_SOURCES]);
    assert.deepEqual(sourceCounts([{ source: "aider" }, { source: "qwen" }]), { all: 2, claude: 0, codex: 0, antigravity: 0, qwen: 1, copilot: 0, aider: 1, opencode: 0 });
    assert.equal(emptyListText("opencode", false), "No local OpenCode sessions found on this PC.");
    assert.equal(emptyListText("qwen", true), "No chats match.");
    assert.match(emptyListText("all", false), /^No local sessions found/);
  });

  test("Qwen Code parser: { messages } JSON, Gemini { role, parts } arrays and JSONL turns", () => {
    const a = CI.parseFlexibleTranscript(JSON.stringify({ sessionId: "s1", messages: [{ type: "user", content: "Fix the login bug", timestamp: "2025-03-01T10:00:00Z" }, { type: "qwen", content: "Done - the token check was inverted.", timestamp: "2025-03-01T10:00:09Z" }] }), "s1");
    assert.deepEqual(a.messages.map((m) => [m.role, m.text]), [["user", "Fix the login bug"], ["assistant", "Done - the token check was inverted."]]);
    assert.equal(a.firstUser, "Fix the login bug");
    const b = CI.parseFlexibleTranscript(JSON.stringify([{ role: "user", parts: [{ text: "hello" }] }, { role: "model", parts: [{ text: "thinking", thought: true }, { functionCall: { name: "read_file", args: { path: "a.js" } } }, { text: "hi there" }] }]), "s2");
    assert.deepEqual(b.messages.map((m) => m.text), ["hello", "hi there"]);
    assert.ok(b.messages[1].steps.some((s) => s.name === "read_file"), "tool call kept as a step");
    const c = CI.parseFlexibleTranscript([JSON.stringify({ type: "user", message: { role: "user", parts: [{ text: "one" }] }, cwd: "/work/x" }), "not json", JSON.stringify({ type: "assistant", message: { role: "model", parts: [{ text: "two" }] } })].join("\n"), "s3");
    assert.deepEqual(c.messages.map((m) => m.text), ["one", "two"]);
    assert.equal(c.projectPath, "/work/x");
    assert.deepEqual(CI.parseFlexibleTranscript("{ broken", "x").messages, []);
  });

  test("Copilot CLI parser: session-state JSONL events and history-session-state { chatMessages }", () => {
    const ev = [
      { type: "session.start", data: { sessionId: "x" } },
      { type: "user.message", data: { content: "List the TODOs" }, timestamp: "2025-04-02T09:00:00Z" },
      { type: "tool.execution_start", data: { toolName: "grep", arguments: { pattern: "TODO" } } },
      { type: "assistant.message", data: { content: "Found 3 TODOs.", toolRequests: [{ name: "view", arguments: { path: "a.md" } }] }, timestamp: "2025-04-02T09:00:05Z" },
    ].map((x) => JSON.stringify(x)).join("\n");
    const a = CI.parseFlexibleTranscript(ev, "c1");
    assert.deepEqual(a.messages.map((m) => [m.role, m.text]), [["user", "List the TODOs"], ["assistant", "Found 3 TODOs."]]);
    assert.deepEqual(a.messages[1].steps.map((s) => s.name), ["grep", "view"]);
    const b = CI.parseFlexibleTranscript(JSON.stringify({ sessionId: "c2", chatMessages: [{ role: "user", content: "hey" }, { role: "assistant", content: "hello!" }] }), "c2");
    assert.deepEqual(b.messages.map((m) => m.text), ["hey", "hello!"]);
  });

  test("Aider parser: #### prompts, markdown replies, > tool output as steps, multiple sessions", () => {
    const md = [
      "# aider chat started at 2025-05-01 10:00:00", "", "> Add .gitignore to git? y", "",
      "#### Make the button blue", "#### and bigger", "", "Sure, here is the change:", "", "```css", ".btn { color: blue; }", "```", "",
      "> Applied edit to style.css", "> Commit abc123 feat: blue button", "",
      "# aider chat started at 2025-05-02 11:00:00", "", "#### Now add a test", "", "Added `button.test.js`.",
    ].join("\n");
    const r = CI.parseAiderHistory(md, "aider-x", { projectPath: "/work/p" });
    assert.deepEqual(r.messages.map((m) => m.role), ["user", "assistant", "user", "assistant"]);
    assert.equal(r.messages[0].text, "Make the button blue\nand bigger");
    assert.match(r.messages[1].text, /Sure, here is the change:[\s\S]*\.btn \{ color: blue; \}/);
    assert.ok(r.messages[1].steps?.some((s) => /Applied edit to style\.css/.test(s.summary)), "tool output kept as a step");
    assert.equal(r.messages[2].at, Date.parse("2025-05-02T11:00:00"));
    assert.equal(r.projectPath, "/work/p");
  });

  test("OpenCode parser: session + message files + text / tool / reasoning parts in time order", () => {
    const session = { id: "ses_1", title: "Refactor router", directory: "/work/r" };
    const msgs = [
      { info: { id: "msg_2", role: "assistant", time: { created: 2000 } }, parts: [{ type: "reasoning", text: "plan it" }, { type: "tool", tool: "read", state: { input: { filePath: "router.mjs" } } }, { type: "text", text: "Split into two modules." }] },
      { info: { id: "msg_1", role: "user", time: { created: 1000 } }, parts: [{ type: "text", text: "Refactor the router" }, { type: "text", text: "hidden", synthetic: true }] },
    ];
    const r = CI.parseOpenCodeMessages(session, msgs, "ses_1");
    assert.deepEqual(r.messages.map((m) => [m.role, m.text]), [["user", "Refactor the router"], ["assistant", "Split into two modules."]]);
    assert.deepEqual(r.messages[1].steps.map((s) => s.kind), ["thinking", "read"]);
    assert.equal(r.customTitle, "Refactor router"); assert.equal(r.projectPath, "/work/r");
  });

  test("real folders: discovery, credential files never listed, scan + loadChat for all 4 sources, nothing written", async () => {
    const home = mkTmp("home"); const proj = mkTmp("proj");
    // Qwen Code
    write(path.join(home, ".qwen", "tmp", "a1b2c3", "chats", "session-2025-03-01T10-00-q1.json"), JSON.stringify({ messages: [{ type: "user", content: "Qwen question" }, { type: "qwen", content: "Qwen answer" }] }));
    write(path.join(home, ".qwen", "oauth_creds.json"), JSON.stringify({ access_token: "SECRET-QWEN", messages: [{ role: "user", content: "x" }] }));
    write(path.join(home, ".qwen", "settings.json"), JSON.stringify({ messages: [{ role: "user", content: "x" }] }));
    // Copilot CLI
    write(path.join(home, ".copilot", "session-state", "0f8fad5b-d9cb-469f-a165-70867728950e.jsonl"), [{ type: "user.message", data: { content: "Copilot question" } }, { type: "assistant.message", data: { content: "Copilot answer" } }].map((x) => JSON.stringify(x)).join("\n"));
    write(path.join(home, ".copilot", "config.json"), JSON.stringify({ token: "SECRET-COPILOT" }));
    write(path.join(home, ".config", "github-copilot", "hosts.json"), JSON.stringify({ oauth_token: "SECRET" }));
    // Aider (project folder + home)
    write(path.join(proj, ".aider.chat.history.md"), "# aider chat started at 2025-05-01 10:00:00\n\n#### Aider question\n\nAider answer\n");
    // OpenCode
    const st = path.join(home, ".local", "share", "opencode", "storage");
    write(path.join(st, "session", "info", "prj1", "ses_7a1b2c3d4e5f.json"), JSON.stringify({ id: "ses_7a1b2c3d4e5f", title: "OpenCode chat", directory: proj, time: { created: 1 } }));
    write(path.join(st, "message", "ses_7a1b2c3d4e5f", "msg_1.json"), JSON.stringify({ id: "msg_1", role: "user", time: { created: 1000 } }));
    write(path.join(st, "part", "ses_7a1b2c3d4e5f", "msg_1", "prt_1.json"), JSON.stringify({ type: "text", text: "OpenCode question" }));
    write(path.join(st, "message", "ses_7a1b2c3d4e5f", "msg_2.json"), JSON.stringify({ id: "msg_2", role: "assistant", time: { created: 2000 }, parts: [{ type: "text", text: "OpenCode answer" }] }));
    write(path.join(st, "session", "info", "prj1", "ses_child0000001.json"), JSON.stringify({ id: "ses_child0000001", parentID: "ses_7a1b2c3d4e5f", title: "sub" }));

    const snapshot = () => { const out = []; const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else { const s = fs.statSync(p); out.push(`${p}|${s.size}|${s.mtimeMs}`); } } }; walk(home); walk(proj); return out.sort().join("\n"); };
    const before = snapshot();

    const files = CI.ALL_IMPORT_SOURCES.flatMap((s) => (CI.importRootLists(home, {}, { projectDirs: [proj] })[s] || []).flatMap((r) => CI.findChatFiles(s, r)));
    assert.ok(!files.some((f) => /oauth_creds|settings\.json|config\.json|hosts\.json/.test(f.file)), "credential / settings files never listed");

    const scan = await CI.scanImportableChats({ homeDir: home, projectDirs: [proj], sources: CI.EXTRA_IMPORT_SOURCES, includeHidden: true });
    const bySrc = (s) => scan.chats.filter((c) => c.source === s && !c.hidden);
    assert.equal(bySrc("qwen").length, 1); assert.equal(bySrc("qwen")[0].title, "Qwen question");
    assert.equal(bySrc("copilot").length, 1); assert.equal(bySrc("copilot")[0].sourceLabel, "GitHub Copilot CLI");
    assert.equal(bySrc("aider").length, 1); assert.equal(bySrc("aider")[0].projectPath, proj);
    assert.equal(bySrc("opencode").length, 1); assert.equal(bySrc("opencode")[0].title, "OpenCode chat");
    assert.ok(scan.hidden.subagent >= 1, "the OpenCode child session is a hidden sub-agent");
    assert.ok(!JSON.stringify(scan).includes("SECRET"), "no secret ever read");
    for (const c of [...bySrc("qwen"), ...bySrc("copilot"), ...bySrc("aider"), ...bySrc("opencode")]) {
      assert.equal(c.resumeSessionId, null);
      const chat = await CI.loadChat({ homeDir: home, projectDirs: [proj], source: c.source, id: c.id });
      assert.deepEqual(chat.messages.map((m) => m.role), ["user", "assistant"], c.source);
      assert.match(chat.messages[1].text, /answer$/);
    }
    await assert.rejects(CI.loadChat({ homeDir: home, source: "nope", id: "x" }), /source must be one of/);
    assert.equal(snapshot(), before, "read-only: nothing created, changed or touched");
  });
});

// ================================================================ 6. Welcome Tour
test("Welcome Tour walks through what ships now (12 honest steps, real targets, 3 intro bullets)", () => {
  assert.equal(WELCOME.bullets.length, 3);
  assert.equal(TOUR_STEPS.length, 12);
  const html = read("web", "index.html");
  for (const s of TOUR_STEPS) for (const t of s.targets) {
    const id = /^#([\w-]+)$/.exec(t); const panel = /^\[data-panel="(\w+)"\]$/.exec(t);
    assert.ok(id ? html.includes(`id="${id[1]}"`) : panel ? html.includes(`data-panel="${panel[1]}"`) : false, `${s.id}: ${t}`);
  }
  const all = TOUR_STEPS.map((s) => s.body).join(" ");
  for (const must of ["Start Work", "Work Timers", "Auto-hide", "slideshow", "Read Aloud", "AI Head", "Live Usage", "Left Alt", "Ad &amp; Tracker Blocker", "Fill-Pane Video", "Qwen Code", "Aider", "OpenCode"]) assert.ok(all.includes(must), must);
});
