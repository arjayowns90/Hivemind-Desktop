// v1.2.19: sidebar double-highlight fix, model-aware Auto context limit + Claude Code presets + calm "Synced" pill for
// untouched imported chats, and piggybacked Tab-to-accept next-prompt suggestions (zero extra AI calls).
//  - pure: server/context_meter.mjs (presets, legacy 200K, modelContextLimit, imported archive, clamped pct)
//  - pure: server/prompt_suggest.mjs (extract / validate / strip, streaming filter)
//  - store: settings.promptSuggestions, setThreadSuggestion (persisted, cleared by a new user message), legacy 200K load
//  - orchestrator: hint appended to Queen / Direct prompts, tag stripped from replies + streamed text, suggestion stored
//  - web: context widget pill / popover builders, static wiring
//  - real headless Chrome: sidebar highlight, Synced pill, preset list, ghost + Tab / Enter / Esc / typing, Settings toggle
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AUTO_COMPACT_PRESETS, AUTO_COMPACT_DEFAULT, LEGACY_AUTO_COMPACT, normalizeAutoCompact, resolveAutoCompact, modelContextLimit, modelContextLabel,
  computeThreadContext, isImportedArchive, historyStart, clampPct,
} from "../server/context_meter.mjs";
import { SUGGEST_PROMPT_HINT, extractNextSuggestion, stripPartialSuggestionTag, cleanSuggestion, createSuggestionStreamFilter, SUGGESTION_MAX_CHARS } from "../server/prompt_suggest.mjs";
import { StateStore } from "../server/state_store.mjs";
import { Orchestrator } from "../server/orchestrator.mjs";
import { buildRouterState } from "../server/router.mjs";
import { contextPill, contextPopoverHtml, syncedTip, archiveSourceName } from "../web/context_widget.js";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmps = [];
const tmp = (tag) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), `hmd-v1219-${tag}-`)); tmps.push(d); return d; };
after(async () => { for (const d of tmps) await rmDirRetry(d); });
const newStore = (dataDir = tmp("data")) => new StateStore({ dataDir, swarmStatePath: path.join(tmp("sw"), "swarm.json") });
async function waitFor(fn, { timeout = 8000, step = 10, what = "condition" } = {}) {
  const t0 = Date.now();
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > timeout) throw new Error(`timed out waiting for ${what}`); await sleep(step); }
}
const imp = (role, text) => ({ role, text, meta: { imported: true, source: "claude" } });

// ====================================================================================== context_meter
describe("context_meter: Claude Code presets, model-aware Auto, imported archives, clamped %", () => {
  test("presets are exactly Auto / 1M / 500K / 400K / 300K (no 200K); default 400K", () => {
    assert.deepEqual([...AUTO_COMPACT_PRESETS], ["auto", 1_000_000, 500_000, 400_000, 300_000]);
    assert.ok(!AUTO_COMPACT_PRESETS.includes(200_000));
    assert.equal(AUTO_COMPACT_DEFAULT, 400_000);
    assert.ok(Object.isFrozen(AUTO_COMPACT_PRESETS));
  });

  test("a legacy 200K threshold migrates to 300K without throwing (normalize, resolve, compute, store load)", () => {
    assert.equal(LEGACY_AUTO_COMPACT[200_000], 300_000);
    assert.doesNotThrow(() => normalizeAutoCompact(200_000));
    assert.equal(normalizeAutoCompact(200_000), 300_000); assert.equal(normalizeAutoCompact("200000"), 300_000);
    assert.equal(resolveAutoCompact(200_000), 300_000);
    const ctx = computeThreadContext({ messages: [{ text: "hi" }], autoCompactAt: 200_000 });
    assert.equal(ctx.autoCompactAt, 300_000); assert.equal(ctx.limitTokens, 300_000);
    for (const bad of [123, "1M", null, -1, 400_001, 100_000]) assert.throws(() => normalizeAutoCompact(bad), /autoCompactAt/);
    // an older state.json that saved 200K loads cleanly as 300K
    const dir = tmp("legacy");
    const st = newStore(dir); st.addThread({ title: "x" });
    const file = path.join(dir, "state.json");
    const raw = JSON.parse(fs.readFileSync(file, "utf8")); raw.settings.context = { autoCompactAt: 200_000 };
    fs.writeFileSync(file, JSON.stringify(raw));
    let again; assert.doesNotThrow(() => { again = newStore(dir); });
    assert.deepEqual(again.getContextSettings(), { autoCompactAt: 300_000 });
  });

  test("modelContextLimit: Gemini 4 -> 1M, Claude / Fable / Antigravity Claude / Codex -> 400K, live local length wins", () => {
    assert.equal(modelContextLimit({ providerId: "gemini" }), 1_000_000);
    assert.equal(modelContextLimit({ model: "gemini-4-neon" }), 1_000_000);
    assert.equal(modelContextLimit({ providerId: "gemini", model: "gemini-4-carbon" }), 1_000_000);
    for (const providerId of ["claude", "fable", "gclaude", "codex"]) assert.equal(modelContextLimit({ providerId }), 400_000, providerId);
    for (const model of ["claude-opus-5-5", "gpt-6.2-astra", "gpt-5.4"]) assert.equal(modelContextLimit({ model }), 400_000, model);
    assert.equal(modelContextLimit({ providerId: "ollama", model: "llama-demo:7b", localContextLength: 32_768 }), 32_768);
    assert.equal(modelContextLimit({ providerId: "gemini", localContextLength: 131_072 }), 131_072, "a server-reported length wins");
    for (const v of [0, -5, "abc", null]) assert.equal(modelContextLimit({ providerId: "ollama", localContextLength: v }), 400_000, String(v));
    assert.equal(modelContextLimit(), 400_000); assert.equal(modelContextLimit({ providerId: "qwen" }), 400_000);
    assert.equal(modelContextLabel({ providerId: "fable" }), "400K");
    assert.equal(modelContextLabel({ providerId: "gemini", model: "gemini-4-neon" }), "1M · Gemini 4");
    assert.equal(modelContextLabel({ localContextLength: 32_000 }), "32K · local");
  });

  test("Auto resolves to the thread's model window; the snapshot carries autoResolvedTokens + modelContextLabel", () => {
    const msgs = [{ text: "hello" }, { text: "world" }];
    const g = computeThreadContext({ messages: msgs, autoCompactAt: "auto", modelHint: { providerId: "gemini", model: "gemini-4-neon" } });
    assert.equal(g.limitTokens, 1_000_000); assert.equal(g.autoResolvedTokens, 1_000_000); assert.equal(g.modelContextLabel, "1M · Gemini 4");
    assert.deepEqual(g.presets.map((p) => p.label), ["Auto (1M)", "1M", "500K", "400K", "300K"]);
    const q = computeThreadContext({ messages: msgs, modelHint: { providerId: "fable" } });
    assert.equal(q.limitTokens, 400_000); assert.equal(q.presets[0].label, "Auto (400K)");
    const fixed = computeThreadContext({ messages: msgs, autoCompactAt: 500_000, modelHint: { providerId: "gemini" } });
    assert.equal(fixed.limitTokens, 500_000, "an explicit preset ignores the model"); assert.equal(fixed.autoResolvedTokens, 1_000_000);
  });

  test("untouched imported archive -> importedArchive, pct null, usedTokens 0, not compactable", () => {
    const thread = { importedFrom: "claude", messages: Array.from({ length: 1000 }, (_, i) => imp(i % 2 ? "assistant" : "user", "x".repeat(2000))) };
    assert.equal(isImportedArchive(thread, thread.messages), true);
    const ctx = computeThreadContext({ thread, autoCompactAt: "auto" });
    assert.equal(ctx.importedArchive, true); assert.equal(ctx.importedFrom, "claude");
    assert.equal(ctx.pct, null); assert.equal(ctx.usedTokens, 0); assert.equal(ctx.compactable, false);
    assert.equal(ctx.messageCount, 1000); assert.equal(ctx.limitTokens, 400_000);
    assert.ok(ctx.presets.every((p) => p.wouldCompactNow === false));
    // a native reply (or a native thread) is NOT an archive
    assert.equal(isImportedArchive({ importedFrom: "claude" }, [...thread.messages, { role: "user", text: "continue" }]), false);
    assert.equal(isImportedArchive({}, thread.messages), false, "copied threads (importedFrom cleared) are live");
  });

  test("imported history + native turns without real usage -> only the budget-packed tail is counted (v1.3.31)", () => {
    const history = Array.from({ length: 1000 }, (_, i) => imp(i % 2 ? "assistant" : "user", "h".repeat(4000)));
    const msgs = [...history, { role: "user", text: "next step?" }, { role: "queen", text: "Here it is." }];
    const ctx = computeThreadContext({ thread: { importedFrom: "claude" }, messages: msgs });
    assert.equal(ctx.importedArchive, undefined);
    assert.ok(ctx.trimmedMessages > 0 && ctx.sentMessages + ctx.trimmedMessages === msgs.length, JSON.stringify([ctx.sentMessages, ctx.trimmedMessages]));
    assert.ok(ctx.breakdown.messages <= ctx.historyBudgetTokens, `packed into the budget: ${ctx.breakdown.messages}`);
    assert.ok(ctx.usedTokens < ctx.limitTokens && ctx.needsCompact, "honest % + due for auto-compact");
    assert.equal(ctx.messageCount, msgs.length); assert.equal(ctx.compactable, true);
    // after a compaction summary only the messages from the summary on count
    const compacted = [{ role: "system", text: "summary", meta: { compacted: true } }, { role: "user", text: "a" }, { role: "queen", text: "b" }];
    assert.equal(historyStart([...history, ...compacted]), history.length);
    assert.equal(computeThreadContext({ messages: [...history, ...compacted] }).sentMessages, 3);
  });

  test("live thread pct is clamped to <= 100 (never 101 %); usedTokens stays real for the compact trigger", () => {
    const huge = computeThreadContext({ messages: Array.from({ length: 6 }, () => ({ text: "z".repeat(400_000) })), autoCompactAt: 300_000 });
    // v1.3.31: the meter shows what is really sent (budget-packed), while the full thread still triggers auto-compact
    assert.ok(huge.usedTokens <= 300_000 && huge.threadTokens > 300_000, JSON.stringify([huge.usedTokens, huge.threadTokens]));
    assert.ok(huge.trimmedMessages > 0 && huge.needsCompact);
    assert.equal(huge.presets.find((p) => p.value === 300_000).wouldCompactNow, true);
    const realOver = computeThreadContext({ messages: [{ role: "user", text: "q" }, { role: "worker", text: "a", usage: { inputTokens: 420_000, outputTokens: 2_000 } }], modelHint: { providerId: "claude" } });
    assert.ok(realOver.usedTokens > 400_000); assert.equal(realOver.pct, 100);
    assert.equal(clampPct(404_000, 400_000), 100); assert.equal(clampPct(1, 400_000), 0); assert.equal(clampPct(42_500, 400_000), 10.6);
    assert.equal(contextPill({ pct: 101 }).text, "100%", "the client clamps too");
  });
});

// ====================================================================================== prompt_suggest
describe("prompt_suggest: hidden <!--hmd-next: ...--> tag", () => {
  test("the hint is one line asking for the hidden tag", () => {
    assert.equal(SUGGEST_PROMPT_HINT, "At the very end of your final reply, optionally add one single hidden line <!--hmd-next: short 3-10 word likely next prompt the user might send--> (omit it if there is no clear next step).");
    assert.doesNotMatch(SUGGEST_PROMPT_HINT, /\n/);
  });

  test("extractNextSuggestion strips the tag and returns the clean suggestion", () => {
    assert.deepEqual(extractNextSuggestion("All tests pass.\n\n<!--hmd-next: Run the integration tests-->"), { cleanText: "All tests pass.", suggestion: "Run the integration tests" });
    assert.deepEqual(extractNextSuggestion("Done.\n<!--  hmd-next:\n   Deploy   to\tstaging  \n-->\n\n"), { cleanText: "Done.", suggestion: "Deploy to staging" }, "whitespace / newlines tolerated + collapsed");
    assert.deepEqual(extractNextSuggestion("No tag here."), { cleanText: "No tag here.", suggestion: null });
    assert.deepEqual(extractNextSuggestion("A <!--hmd-next: first--> B\n<!--hmd-next: Second one-->"), { cleanText: "A  B", suggestion: "Second one" }, "every tag stripped, the last one wins");
    assert.deepEqual(extractNextSuggestion(null), { cleanText: "", suggestion: null });
    const code = "Use `<!-- comment -->` in HTML.\n<!--hmd-next: Add a test-->";
    assert.equal(extractNextSuggestion(code).cleanText, "Use `<!-- comment -->` in HTML.", "ordinary HTML comments are untouched");
  });

  test("rejects empty, too short, oversized (>120) and HTML-injected suggestions, while still stripping the tag", () => {
    for (const body of ["", "   ", "x", "y".repeat(SUGGESTION_MAX_CHARS + 1), "<script>alert(1)</script>", "Click <b>here</b>", "<img src=x onerror=alert(1)>", "javascript:alert(1)"]) {
      const r = extractNextSuggestion(`Reply text.\n<!--hmd-next: ${body}-->`);
      assert.equal(r.suggestion, null, JSON.stringify(body));
      assert.equal(r.cleanText, "Reply text.", "tag stripped from the visible reply");
      assert.doesNotMatch(r.cleanText, /hmd-next/);
    }
    assert.equal(cleanSuggestion("y".repeat(SUGGESTION_MAX_CHARS)), "y".repeat(SUGGESTION_MAX_CHARS), "exactly 120 is fine");
    assert.equal(cleanSuggestion("ok"), "ok"); assert.equal(cleanSuggestion(42), null);
  });

  test("stripPartialSuggestionTag hides an unfinished tag while tokens stream", () => {
    assert.equal(stripPartialSuggestionTag("Here you go.\n<!--hmd-next: Run"), "Here you go.\n");
    assert.equal(stripPartialSuggestionTag("Here you go.\n<!--hmd-next:"), "Here you go.\n");
    for (const partial of ["<", "<!", "<!-", "<!--", "<!--h", "<!--hmd", "<!--hmd-nex"]) assert.equal(stripPartialSuggestionTag(`Done. ${partial}`), "Done. ", partial);
    assert.equal(stripPartialSuggestionTag("Done.\n<!--hmd-next: Ship it-->"), "Done.\n", "a complete tag is removed too");
    assert.equal(stripPartialSuggestionTag("a < b and <div>"), "a < b and <div>", "ordinary angle brackets stay");
    assert.equal(stripPartialSuggestionTag("<!-- note -->"), "<!-- note -->");
  });

  test("stream filter: a tag split across chunks never leaks; normal text flows through unchanged", () => {
    const f = createSuggestionStreamFilter();
    const out = ["Hello ", "wor", "ld.\n<", "!--hm", "d-next: Run ", "the tests-", "->"].map((c) => f.push(c));
    assert.equal(out.join(""), "Hello world.\n");
    assert.ok(out.every((c) => !/<|hmd/.test(c)), JSON.stringify(out));
    const g = createSuggestionStreamFilter();
    assert.equal(["if a <", " b then", " ok"].map((c) => g.push(c)).join(""), "if a < b then ok", "a held-back '<' is released once it is not a tag");
  });
});

// ====================================================================================== store
describe("store: settings.promptSuggestions + thread.nextSuggestion", () => {
  test("promptSuggestions defaults true, saves via updateSettings, rejects non-booleans", () => {
    const st = newStore();
    assert.equal(st.state.settings.promptSuggestions, true);
    assert.equal(st.updateSettings({ promptSuggestions: false }).promptSuggestions, false);
    assert.throws(() => st.updateSettings({ promptSuggestions: "no" }), /promptSuggestions must be true or false/);
    assert.equal(newStore(st.dataDir).state.settings.promptSuggestions, false, "persisted");
  });

  test("setThreadSuggestion validates, persists to state.json, and a new user message clears it", () => {
    const st = newStore(); const t = st.addThread({ title: "s" });
    assert.equal(st.setThreadSuggestion(t.id, "  Run   the tests "), "Run the tests");
    assert.equal(JSON.parse(fs.readFileSync(path.join(st.dataDir, "state.json"), "utf8")).threads.find((x) => x.id === t.id).nextSuggestion, "Run the tests");
    assert.equal(newStore(st.dataDir).getThread(t.id).nextSuggestion, "Run the tests", "reloaded");
    assert.equal(st.setThreadSuggestion(t.id, "<b>x</b>"), null, "invalid -> null");
    st.setThreadSuggestion(t.id, "Deploy it");
    st.addMessage(t.id, { role: "queen", text: "reply" });
    assert.equal(st.getThread(t.id).nextSuggestion, "Deploy it", "assistant messages keep it");
    st.addMessage(t.id, { role: "user", text: "something else" });
    assert.equal(st.getThread(t.id).nextSuggestion, null, "cleared by a new user message");
    assert.throws(() => st.setThreadSuggestion("thr_nope", "x y"), (e) => e.status === 404);
  });
});

// ====================================================================================== orchestrator
const PROVIDERS = () => ({
  fable: { id: "fable", label: "Queen Bee · Fable", cli: "claude", runner: "claude", model: "claude-fable-5-2", effort: "high", tier: "flagship", capabilities: ["queen", "plan", "review"], queenOnly: true, readOnly: true, defaultPrio: "burn", available: true, binPath: "claude" },
  claude: { id: "claude", label: "Claude CLI", cli: "claude", runner: "claude", model: "claude-opus-5-5", tier: "flagship", capabilities: ["code", "review"], defaultPrio: "burn", available: true, binPath: "claude" },
  gemini: { id: "gemini", label: "Gemini (agy)", cli: "agy", runner: "agy", model: "gemini-4-neon", tier: "flagship", capabilities: ["code"], defaultPrio: "burn", available: true, binPath: "agy" },
});
function makeOrch({ respond, chunks = null }) {
  const dir = tmp("orch");
  const store = new StateStore({ dataDir: path.join(dir, "state"), swarmStatePath: path.join(dir, "board.json") });
  const calls = []; const events = [];
  const runners = {
    startRun(opts) {
      calls.push({ providerId: opts.provider.id, prompt: opts.prompt, resume: opts.resume || null });
      const i = calls.length;
      return { runId: `run_${i}`, pid: 1000 + i, promise: (async () => { for (const c of chunks || []) { opts.onEvent?.({ type: "text", text: c }); await sleep(1); } return respond(i); })() };
    },
    stopRun: async () => ({ ok: true }),
  };
  const providers = PROVIDERS();
  const orch = new Orchestrator({ store, runners, emit: (type, data) => events.push({ type, ...data }), launchStaggerMs: 0, guardRetryMs: 10,
    getRouterState: async () => buildRouterState({ providers, priorities: store.state.priorities, order: Object.keys(providers), protocol: store.getProtocol() }) });
  const send = async (tid, text) => { store.addMessage(tid, { role: "user", text }); return orch.handleMessage(tid, text, {}); };
  return { store, orch, calls, events, send };
}
const queenReply = (t, tag = "") => ({ ok: true, code: 0, text: `REPLY_TO_USER:\n${t}\nDISPATCH_PLAN:\n[]${tag}`, steps: [] });

describe("orchestrator: piggybacked suggestion (zero extra calls)", () => {
  test("Queen prompt carries the hint; the tag is stripped from the saved reply + streamed text; the suggestion is stored", async () => {
    const chunks = ["REPLY_TO_USER:\nAll set.\nDISPATCH_PLAN:\n[]\n<!--hm", "d-next: Run the e2e tests-->"];
    const o = makeOrch({ respond: () => queenReply("All set.", "\n<!--hmd-next: Run the e2e tests-->"), chunks });
    const t = o.store.addThread({ title: "q" });
    await o.send(t.id, "Fix the bug");
    assert.equal(o.calls.length, 1, "exactly one model call");
    assert.ok(o.calls[0].prompt.includes(SUGGEST_PROMPT_HINT));
    const reply = o.store.getMessages(t.id).find((m) => m.role === "queen");
    assert.equal(reply.text, "All set."); assert.doesNotMatch(JSON.stringify(reply), /hmd-next/);
    assert.equal(o.store.getThread(t.id).nextSuggestion, "Run the e2e tests");
    const streamed = o.events.filter((e) => e.type === "worker_event" && e.event?.type === "text").map((e) => e.event.text).join("");
    assert.match(streamed, /All set\./); assert.doesNotMatch(streamed, /<!--|hmd-next/);
    assert.doesNotMatch(JSON.stringify(o.store.state.workers || []), /hmd-next/, "the worker record output is clean too");
    // the next user message clears it right away (before the next reply can set a new one)
    o.store.addMessage(t.id, { role: "user", text: "And then?" });
    assert.equal(o.store.getThread(t.id).nextSuggestion, null);
  });

  test("Direct model: hint once per fresh session, tag stripped, suggestion stored", async () => {
    const o = makeOrch({ respond: () => ({ ok: true, code: 0, text: "Direct answer.\n\n<!--hmd-next: Show me the diff-->", steps: [] }) });
    const t = o.store.addThread({ title: "d" }); o.store.patchThread(t.id, { directModel: { providerId: "claude", model: "claude-opus-5-5", label: "Opus 5.5", effort: null } });
    await o.send(t.id, "hello there");
    assert.ok(o.calls[0].prompt.includes(SUGGEST_PROMPT_HINT)); assert.ok(o.calls[0].prompt.trim().endsWith("hello there"), "the user's message stays last");
    const last = o.store.getMessages(t.id).at(-1);
    assert.equal(last.text, "Direct answer."); assert.equal(o.store.getThread(t.id).nextSuggestion, "Show me the diff");
  });

  test("setting off: no hint in any prompt, the tag is still stripped, nothing stored", async () => {
    const o = makeOrch({ respond: () => queenReply("Ok.", "\n<!--hmd-next: Do more-->") });
    o.store.updateSettings({ promptSuggestions: false });
    const t = o.store.addThread({ title: "off" });
    await o.send(t.id, "hi");
    assert.ok(!o.calls[0].prompt.includes("hmd-next"));
    assert.equal(o.store.getMessages(t.id).find((m) => m.role === "queen").text, "Ok.");
    assert.equal(o.store.getThread(t.id).nextSuggestion ?? null, null);
  });

  test("threadContext: pinned Gemini 4 -> Auto (1M), Queen default -> Auto (400K), untouched import -> archive", async () => {
    const o = makeOrch({ respond: () => queenReply("x") });
    const q = o.store.addThread({ title: "queen" }); o.store.addMessage(q.id, { role: "user", text: "hi" });
    const g = o.store.addThread({ title: "gem" }); o.store.patchThread(g.id, { directModel: { providerId: "gemini", model: "gemini-4-neon", label: "Gemini 4 Neon", effort: null } });
    o.store.addMessage(g.id, { role: "user", text: "hi" });
    const cq = await o.orch.threadContext(q.id); const cg = await o.orch.threadContext(g.id);
    assert.equal(cq.limitTokens, 400_000); assert.equal(cq.presets[0].label, "Auto (400K)");
    assert.equal(cg.limitTokens, 1_000_000); assert.equal(cg.presets[0].label, "Auto (1M)"); assert.equal(cg.modelContextLabel, "1M · Gemini 4");
    const im = o.store.importThread({ title: "Imported", importedFrom: "codex", importedKey: "t:codex:1", messages: [{ role: "user", text: "a", at: 1 }, { role: "assistant", text: "b", at: 2 }] }).thread;
    const ci = await o.orch.threadContext(im.id);
    assert.equal(ci.importedArchive, true); assert.equal(ci.pct, null); assert.equal(ci.compactable, false);
    assert.equal(o.store.getThread(im.id).nextSuggestion ?? null, null, "no canned suggestion for an untouched import");
  });
});

// ====================================================================================== web builders + wiring
describe("web: Synced pill, popover, static wiring", () => {
  test("contextPill / popover for an archive: calm Synced, tooltip, explanation + threshold select, no %", () => {
    const ctx = computeThreadContext({ thread: { importedFrom: "antigravity" }, messages: [imp("user", "a")] });
    assert.deepEqual(contextPill(ctx), { text: "Synced", level: "synced", ring: 0, archive: true });
    assert.equal(syncedTip(ctx), "Synced archive from Antigravity — context starts fresh if you reply or copy into a project");
    assert.equal(archiveSourceName("codex"), "GPT / Codex"); assert.equal(archiveSourceName("claude"), "Claude Code");
    const html = contextPopoverHtml(ctx);
    assert.match(html, /Synced archive/); assert.match(html, /data-ctx-archive/); assert.match(html, /data-ctx-select/);
    assert.doesNotMatch(html, /% used|Compact now|101/);
    const live = contextPopoverHtml(computeThreadContext({ messages: [{ text: "x" }], modelHint: { providerId: "fable" } }));
    for (const l of [">Auto (400K)<", ">1M<", ">500K<", ">400K<", ">300K<"]) assert.ok(live.includes(l), l);
    assert.ok(!live.includes(">200K<"));
  });

  test("static wiring: ghost markup, CSS, Tab / Esc handling, Settings toggle, sidebar rule, test registered, no private strings", () => {
    const html = read("web", "index.html"); const app = read("web", "app.js"); const css = read("web", "styles.css"); const set = read("web", "settings_modal.js");
    assert.match(html, /<div class="composer-ghost" id="composerGhost" aria-hidden="true" hidden><span class="cg-text"><\/span><kbd class="cg-kbd">Tab<\/kbd><\/div>/);
    assert.match(css, /\.composer textarea\.has-ghost::placeholder \{ color: transparent; \}/);
    assert.match(css, /\.composer-ghost \{[^}]*pointer-events: none/);
    assert.ok(app.includes('const projOn = (p) => (activeThr ? !activeThr.importedFrom && activeThr.projectId === p.id : p.id === st.activeProjectId);'));
    assert.ok(app.includes('e.key === "Tab" && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey'));
    assert.match(set, /Tab-to-accept next prompt suggestions \(zero extra AI calls\)/); assert.match(set, /persist\(\{ promptSuggestions: e\.target\.checked \}\)/);
    assert.match(read("package.json"), /tests\/v1219_context_ghost_sidebar\.test\.mjs/);
    for (const f of ["server/prompt_suggest.mjs", "tests/v1219_context_ghost_sidebar.test.mjs"]) assert.doesNotMatch(read(f), /[A-Z]:\\\\Users\\\\|\/home\/[a-z]|\/Users\/[a-z]|@gmail\.com/, f);
  });

  test("version synced everywhere + CHANGELOG entry", () => {
    assert.match(JSON.parse(read("package.json")).version, /^\d+\.\d+\.\d+$/);
    assert.match(JSON.parse(read("src-tauri", "tauri.conf.json")).version, /^\d+\.\d+\.\d+$/);
    assert.match(read("src-tauri", "Cargo.toml"), /^version = "\d+\.\d+\.\d+"$/m);
    assert.match(read("src-tauri", "Cargo.lock"), /name = "hivemind-desktop"\r?\nversion = "\d+\.\d+\.\d+"/);
    assert.match(read("README.md"), /CHANGELOG\.md/);
    const cl = read("CHANGELOG.md");
    assert.ok(cl.indexOf("## v1.2.19") > 0 && cl.indexOf("## v1.2.19") < cl.indexOf("## v1.2.18"));
    const entry = cl.slice(cl.indexOf("## v1.2.19"), cl.indexOf("## v1.2.18"));
    for (const s of ["highlighted", "Auto (400K)", "Auto (1M)", "300K", "Synced", "Tab", "zero extra AI calls", "120 characters"]) assert.ok(entry.includes(s), s);
  });
});

// ====================================================================================== real headless Chrome
const BROWSER = findBrowser();
describe("v1.2.19 real headless Chrome: sidebar highlight, Synced pill, presets, ghost suggestion", { skip: BROWSER ? false : "no Chrome / Edge on this machine" }, () => {
  let demo; let page; let ids;
  const centerOf = (sel) => page.evaluate(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  const clickSel = async (sel) => { await page.evaluate(`document.querySelector(${JSON.stringify(sel)}).scrollIntoView({ block: "center" }); true`); await sleep(60); const c = await centerOf(sel); await page.click(c.x, c.y); };
  const key = async (k, code, vk) => { await page.S("Input.dispatchKeyEvent", { type: "keyDown", key: k, code, windowsVirtualKeyCode: vk }); await page.S("Input.dispatchKeyEvent", { type: "keyUp", key: k, code, windowsVirtualKeyCode: vk }); };
  const onRows = () => page.evaluate(`[...document.querySelectorAll("#threadList li.on")].map((li) => li.classList.contains("proj-group") ? "P:" + li.dataset.projId : "T:" + li.dataset.id)`);
  const ghost = () => page.evaluate(`(() => { const g = document.querySelector("#composerGhost"); const c = document.querySelector("#composer"); const gr = g.getBoundingClientRect(); const cr = c.getBoundingClientRect(); return { hidden: g.hidden, text: g.querySelector(".cg-text").textContent, kbd: g.querySelector(".cg-kbd").textContent, hasGhost: c.classList.contains("has-ghost"), ph: getComputedStyle(c, "::placeholder").color, value: c.value, dx: Math.abs(gr.left - cr.left), dy: Math.abs(gr.top - cr.top), padG: getComputedStyle(g).paddingLeft, padC: getComputedStyle(c).paddingLeft, fontG: getComputedStyle(g).fontSize, fontC: getComputedStyle(c).fontSize }; })()`);

  before(async () => {
    demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app"] }, serverOptions: { requireAuth: true } });
    const store = demo.app.store;
    const own = store.state.threads.find((t) => t.projectId === demo.projectId && !t.importedFrom);
    const ghostT = store.addThread({ projectId: demo.projectId, title: "Ghost chat" });
    store.addMessage(ghostT.id, { role: "user", text: "Fix the flaky test" });
    store.addMessage(ghostT.id, { role: "queen", text: "Fixed it." });
    store.setThreadSuggestion(ghostT.id, "Run the full test suite");
    ids = { proj: demo.projectId, own: own.id, ghost: ghostT.id, claude: store.state.threads.find((t) => t.importedFrom === "claude").id, codex: store.state.threads.find((t) => t.importedFrom === "codex").id };
    assert.equal(store.getThread(ids.claude).projectId, demo.projectId, "the demo import sits in the active project (the bug's setup)");
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1600, height: 1000 });
    await page.waitFor(`document.querySelectorAll("#threadList li.proj-group").length === 1`);
  });
  after(async () => { const removed = await page?.close(); assert.notEqual(removed, false, "temp Chrome profile removed"); try { await demo?.close(); } catch { /* closed */ } await rmDirRetry(demo?.dataDir); });

  test("clicking an imported chat highlights ONLY that chat (no gold project) and shows the calm Synced pill", async () => {
    await clickSel(`#threadList li[data-id="${ids.claude}"] .li-t`);
    await page.waitFor(`document.querySelector('#threadList li[data-id="${ids.claude}"]')?.classList.contains("on")`);
    assert.deepEqual(await onRows(), [`T:${ids.claude}`]);
    assert.equal(await page.evaluate(`document.querySelector("#projPillName").textContent`), "acme-web-app", "the top-bar pill still names the workspace");
    await page.waitFor(`document.querySelector("#btnContext").dataset.level === "synced"`);
    const pill = await page.evaluate(`(() => { const b = document.querySelector("#btnContext"); return { text: b.textContent.trim(), tip: b.dataset.tip, ring: !!b.querySelector(".ctx-ring"), color: getComputedStyle(b.querySelector(".ctx-pill-pct")).color }; })()`);
    assert.equal(pill.text, "Synced"); assert.equal(pill.ring, false); assert.doesNotMatch(pill.text, /%/);
    assert.equal(pill.tip, "Synced archive from Claude Code — context starts fresh if you reply or copy into a project");
    assert.notEqual(pill.color, "rgb(239, 68, 68)", "never red");
    await clickSel("#btnContext");
    await page.waitFor(`!document.querySelector("#contextPop").hidden && !!document.querySelector("#contextPop [data-ctx-archive]")`);
    const pop = await page.evaluate(`(() => { const p = document.querySelector("#contextPop"); return { text: p.textContent, opts: [...p.querySelectorAll("[data-ctx-select] option")].map((o) => o.textContent) }; })()`);
    assert.match(pop.text, /Synced archive/); assert.doesNotMatch(pop.text, /101|% used/);
    assert.deepEqual(pop.opts, ["Auto (400K)", "1M", "500K", "400K", "300K"], "threshold selector still reachable");
    await key("Escape", "Escape", 27);
    await page.waitFor(`document.querySelector("#contextPop").hidden`);
    // the codex import too
    await clickSel(`#threadList li[data-id="${ids.codex}"] .li-t`);
    await page.waitFor(`document.querySelector('#threadList li[data-id="${ids.codex}"]')?.classList.contains("on")`);
    assert.deepEqual(await onRows(), [`T:${ids.codex}`]);
  });

  test("clicking a project's own chat highlights BOTH that chat and its project folder", async () => {
    await clickSel(`#threadList li[data-id="${ids.own}"] .li-t`);
    await page.waitFor(`document.querySelector('#threadList li[data-id="${ids.own}"]')?.classList.contains("on")`);
    assert.deepEqual((await onRows()).sort(), [`P:${ids.proj}`, `T:${ids.own}`].sort());
  });

  test("the live Context popover lists Auto (400K), 1M, 500K, 400K, 300K and zero 200K", async () => {
    await page.waitFor(`document.querySelector("#btnContext").dataset.level !== "synced" && /%/.test(document.querySelector("#btnContext").textContent)`);
    const pct = await page.evaluate(`parseFloat(document.querySelector("#btnContext").textContent)`);
    assert.ok(pct >= 0 && pct <= 100, String(pct));
    await clickSel("#btnContext");
    await page.waitFor(`!document.querySelector("#contextPop").hidden && !!document.querySelector("#contextPop [data-ctx-select] option")`);
    const opts = await page.evaluate(`[...document.querySelectorAll("#contextPop [data-ctx-select] option")].map((o) => o.textContent.split(" · ")[0])`);
    assert.deepEqual(opts, ["Auto (400K)", "1M", "500K", "400K", "300K"]);
    assert.ok(!opts.includes("200K"));
    await key("Escape", "Escape", 27);
    await page.waitFor(`document.querySelector("#contextPop").hidden`);
  });

  test("ghost suggestion: shown with a Tab badge (no placeholder overlap); Tab fills it; Enter sends it", async () => {
    await clickSel(`#threadList li[data-id="${ids.ghost}"] .li-t`);
    await page.waitFor(`!document.querySelector("#composerGhost").hidden`);
    const g = await ghost();
    assert.equal(g.text, "Run the full test suite"); assert.equal(g.kbd, "Tab"); assert.equal(g.value, "");
    assert.equal(g.hasGhost, true); assert.equal(g.ph, "rgba(0, 0, 0, 0)", "placeholder hidden while the ghost shows");
    assert.ok(g.dx < 1 && g.dy < 1, `pixel-aligned (${g.dx}, ${g.dy})`); assert.equal(g.padG, g.padC); assert.equal(g.fontG, g.fontC);
    assert.equal(await page.evaluate(`getComputedStyle(document.querySelector("#composerGhost")).pointerEvents`), "none");
    await page.evaluate(`document.querySelector("#composer").focus(), true`);
    await key("Tab", "Tab", 9);
    await page.waitFor(`document.querySelector("#composerGhost").hidden`);
    const after = await ghost();
    assert.equal(after.value, "Run the full test suite"); assert.equal(after.hasGhost, false);
    assert.equal(await page.evaluate(`document.activeElement === document.querySelector("#composer") && document.querySelector("#composer").selectionStart === "Run the full test suite".length`), true, "focus kept, caret at the end");
    await key("Enter", "Enter", 13);
    await waitFor(() => demo.app.store.getMessages(ids.ghost).some((m) => m.role === "user" && m.text === "Run the full test suite"), { what: "suggestion sent", timeout: 10000 });
    await page.waitFor(`document.querySelector("#composer").value === ""`);
    await waitFor(() => demo.app.store.getThread(ids.ghost).nextSuggestion == null, { what: "server cleared the suggestion" });
    await sleep(300);
    assert.equal(await page.evaluate(`document.querySelector("#composerGhost").hidden`), true, "the spent suggestion does not come back");
    assert.deepEqual(page.errors, []);
  });

  test("typing / pasting hides the ghost, clearing brings it back; Esc dismisses it; the Settings toggle disables it", async () => {
    // let the demo Queen reply land first, then give the thread a fresh suggestion (SSE "thread" -> state refresh)
    await waitFor(() => demo.app.store.getMessages(ids.ghost).filter((m) => m.role === "queen").length >= 2, { what: "demo Queen reply", timeout: 10000 });
    await sleep(300);
    demo.app.store.setThreadSuggestion(ids.ghost, "Open a pull request");
    await page.waitFor(`!document.querySelector("#composerGhost").hidden && document.querySelector("#composerGhost .cg-text").textContent === "Open a pull request"`);
    await page.evaluate(`document.querySelector("#composer").focus(), true`);
    await page.S("Input.insertText", { text: "x" });
    await page.waitFor(`document.querySelector("#composerGhost").hidden`);
    assert.equal(await page.evaluate(`document.querySelector("#composer").classList.contains("has-ghost")`), false);
    await key("Backspace", "Backspace", 8);
    await page.waitFor(`!document.querySelector("#composerGhost").hidden`);
    await page.evaluate(`(() => { const c = document.querySelector("#composer"); const dt = new DataTransfer(); dt.setData("text/plain", "pasted"); c.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true })); if (!c.value) { c.value = "pasted"; c.dispatchEvent(new Event("input")); } return true; })()`);
    await page.waitFor(`document.querySelector("#composerGhost").hidden`);
    await page.evaluate(`(() => { const c = document.querySelector("#composer"); c.value = ""; c.dispatchEvent(new Event("input")); c.focus(); return true; })()`);
    await page.waitFor(`!document.querySelector("#composerGhost").hidden`);
    // Tab with Shift never accepts
    await page.S("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, modifiers: 8 });
    await page.S("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, modifiers: 8 });
    assert.equal(await page.evaluate(`document.querySelector("#composer").value`), "");
    await page.evaluate(`document.querySelector("#composer").focus(), true`);
    await key("Escape", "Escape", 27);
    await page.waitFor(`document.querySelector("#composerGhost").hidden`);
    assert.equal(await page.evaluate(`document.querySelector("#composer").value`), "", "Esc only dismisses");
    assert.equal(await page.evaluate(`document.querySelector("#composer").classList.contains("has-ghost")`), false);
    // a NEW suggestion shows again; then the Settings toggle turns the feature off
    demo.app.store.setThreadSuggestion(ids.ghost, "Write release notes");
    await page.waitFor(`!document.querySelector("#composerGhost").hidden && document.querySelector("#composerGhost .cg-text").textContent === "Write release notes"`);
    await page.evaluate(`document.querySelector('#btnSettings').click(), true`);
    await page.waitFor(`!!document.querySelector('[data-routing-sec] [data-promptsuggestions]')`);
    assert.equal(await page.evaluate(`document.querySelector('[data-promptsuggestions]').checked`), true);
    assert.match(await page.evaluate(`document.querySelector('[data-promptsuggestions]').closest('label').textContent`), /Tab-to-accept next prompt suggestions \(zero extra AI calls\)/);
    await page.evaluate(`(() => { const i = document.querySelector('[data-promptsuggestions]'); i.checked = false; i.dispatchEvent(new Event('change')); return true; })()`);
    await waitFor(() => demo.app.store.state.settings.promptSuggestions === false, { what: "toggle saved" });
    await page.evaluate(`document.querySelector('.set-close').click(), true`);
    await page.waitFor(`document.querySelector("#composerGhost").hidden && !document.querySelector("#composer").classList.contains("has-ghost")`);
    await page.evaluate(`document.querySelector("#composer").focus(), true`);
    await key("Tab", "Tab", 9);
    assert.equal(await page.evaluate(`document.querySelector("#composer").value`), "", "Tab does nothing when the feature is off");
    assert.deepEqual(page.errors, []);
  });
});
