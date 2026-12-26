// Hivemind Desktop v1.2.1 UI polish: Commands inline above the composer (still a movable dock panel), Discord-style
// inline voice bar, slimline auto-growing / resizable chat box, slimline 24 px headers, one unified center-stage
// switcher, single-row LIVE USAGE header and the 4-section Bees panel. Pure Node (no browser).
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as F from "../web/flex_tree.js";
import { beesHtml, beeSections, beeSprite, effortChevrons, effortLevel, modelLabel, BEE_SECTIONS, SECTION_LABELS } from "../web/bees_panel.js";
import { voiceBarOpen, voiceClock, VOICE_BAR_STATES } from "../web/voice.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(root, ...p), "utf8");
const html = read("web", "index.html"); const css = read("web", "styles.css"); const app = read("web", "app.js");
const dock = read("web", "flex_dock.js"); const voice = read("web", "voice.js");
const between = (s, a, b) => s.slice(s.indexOf(a), s.indexOf(b, s.indexOf(a)));

describe("v1.2.1: Commands strip inline above the chat box, still a movable dock panel", () => {
  test("every built-in profile attaches Commands right above Chat", () => {
    for (const n of F.BUILTIN_PROFILE_NAMES) assert.ok(F.commandsAttached(F.builtinTree(n)), n);
    const stage = F.builtinTree(F.DEFAULT_PROFILE).children[1];
    assert.equal(F.attachesCommands(stage, 0), true);
    assert.equal(F.attachesCommands(stage, 1), false);
    assert.equal(F.attachesCommands({ type: "row", sizes: [50, 50], children: stage.children }, 0), false, "only a column (strip above)");
  });
  test("dragging Commands out detaches it; dropping it back on Chat (or re-opening it) re-attaches it", () => {
    const t0 = F.builtinTree(F.DEFAULT_PROFILE);
    const out = F.movePanel(t0, "commands", "bees", "top");
    assert.equal(F.commandsAttached(out), false, "now its own pane on the right rail");
    assert.deepEqual(F.findTabs(out, "commands").node.panels, ["commands"]);
    const back = F.movePanel(out, "commands", "chat", "center");
    assert.ok(F.commandsAttached(back), "drop on Chat -> back above the composer");
    assert.deepEqual(F.findTabs(back, "chat").node.panels, ["chat", "plan", "diffs", "terminal", "browser", "board", "arcade", "scheduled", "sketch", "media"], "never stacked as a Chat tab");
    const closed = F.removePanel(t0, "commands");
    assert.ok(F.commandsAttached(F.addPanel(closed, "commands")), "re-open from the Layout menu");
    assert.deepEqual(F.validateTree(back), back);
  });
  test("markup: inline slot above the composer, dragged from its empty space (no ⋮⋮ grip) + ↗ pop-out; dock engine moves the panel there", () => {
    const chat = between(html, 'data-panel="chat"', "<!-- DIFFS -->");
    for (const s of ['id="cmdDock"', 'id="cmdSlot"', 'data-drag-space="commands"', 'data-popout="commands"', 'data-redock="commands"']) assert.ok(chat.includes(s), s);
    assert.ok(!chat.includes("⋮⋮") && !chat.includes("cmd-grip"), "no visible grip");
    assert.ok(chat.indexOf('id="cmdDock"') < chat.indexOf('id="composer"'), "strip sits above the chat box");
    assert.ok(chat.indexOf('id="chatScroll"') < chat.indexOf('id="cmdDock"'), "between the message stream and the composer");
    assert.match(html, /<div class="dpanel" data-panel="commands"/, "still a real dock panel");
    assert.ok(dock.includes("attachesCommands(node, i)") && dock.includes("placeInline()") && dock.includes('[data-drag-panel]') && dock.includes('closest("[data-drag-space]")'));
    assert.match(app, /inlineSlot: \{ host: "chat", wrap: \$\("#cmdDock"\), slot: \$\("#cmdSlot"\) \}/);
    assert.match(css, /\.cmd-dock \{[^}]*height: 28px/, "one slim ~28 px strip");
  });
});

describe("v1.2.1: Discord-style inline voice", () => {
  test("no permanent voice footer bar; mic button inside the composer beside Attach and Send", () => {
    assert.ok(!html.includes("voice-strip") && !html.includes('id="voiceStrip"'), "the green Hold Space bar is gone");
    assert.ok(!css.includes(".voice-strip"));
    const tools = between(html, 'class="composer-tools"', 'id="voiceBar"'); // v1.2.32: pills sit in nested hover tracks
    const order = ["btnPermissions", "btnChatVoice", "btnSend"].map((id) => tools.indexOf(`id="${id}"`));
    assert.ok(order.every((i) => i > 0) && order[0] < order[1] && order[1] < order[2], "Permissions · Mic · Send");
  });
  test("voice bar lives in the same slot as the chat box with wave, status, timer, mute, gear and ×", () => {
    const box = between(html, 'id="composerBox"', 'id="fileInput"');
    for (const s of ['id="voiceBar"', 'class="vb-wave"', 'id="voiceState"', 'id="voiceTimer"', 'id="voiceMute"', 'id="voiceGear"', 'id="voiceClose"']) assert.ok(box.includes(s), s);
    assert.match(css, /\.composer\[data-voice="on"\] > textarea, \.composer\[data-voice="on"\] > \.composer-tools \{ display: none; \}/);
    assert.equal(voiceBarOpen({ state: "ready" }), false);
    for (const st of ["listening", "speaking", "connecting", "thinking"]) assert.equal(voiceBarOpen({ state: st }), true, st);
    assert.equal(voiceBarOpen({ state: "ready", handsFree: true }), true);
    assert.equal(voiceBarOpen({ state: "needsKey", held: true }), true);
    assert.deepEqual([...VOICE_BAR_STATES], ["listening", "thinking", "speaking", "connecting"]);
    assert.equal(voiceClock(0), "0:00"); assert.equal(voiceClock(65_400), "1:05"); assert.equal(voiceClock(-5), "0:00");
  });
  test("voice.js keeps Realtime + local fallback + mic teardown; hold Space works while the composer is empty", () => {
    for (const s of ["RTCPeerConnection", "oai-events", "webkitSpeechRecognition", "fallbackToLocal", "releaseMic()", "/api/voice/session"]) assert.ok(voice.includes(s), s);
    assert.match(voice, /stream\.getTracks\(\)\.forEach\(\(t\) => t\.stop\(\)\)/);
    assert.match(voice, /composerEmpty = \(\) => \{ const el = document\.activeElement; return el\?\.id === "composer" && !el\.value; \}/);
    assert.match(voice, /chatMicBtn\.onclick/); assert.match(voice, /closeBtn\.onclick = \(e\) => \{ e\.stopPropagation\(\); close\(\); \}/);
  });
});

describe("v1.2.1: slimline auto-growing + resizable chat box", () => {
  test("one-row textarea, auto-grow to 240 px, #composerResize divider (ns-resize) with manual height + reset", () => {
    assert.match(html, /<textarea id="composer" rows="1"/);
    assert.ok(html.indexOf('id="composerResize"') < html.indexOf('id="composerBox"'), "divider right above the chat box");
    assert.match(css, /\.composer-resize \{[^}]*cursor: ns-resize/);
    assert.match(css, /\.composer \{[^}]*min-height: 42px/);
    assert.match(css, /\.composer textarea \{[^}]*height: 40px/);
    assert.match(app, /const COMPOSER_MIN_PX = 40; (?:const COMPOSER_MULTI_MIN_PX = \d+; )?const COMPOSER_MAX_PX = 240;/);
    assert.match(app, /function autosizeComposer\(\)/);
    assert.match(app, /hmd_composer_h/, "manual height persisted");
    assert.match(app, /grip\.addEventListener\("dblclick"/, "double-click resets to auto");
    assert.match(app, /composer\.value = (?:""|composerAfterSend\(sentDraft\)); [^\n]*autosizeComposer\(\)/, "shrinks back after send");
  });
});

describe("v1.2.1: slimline headers + one unified center-stage switcher", () => {
  test("dock heads, git strip and top bar are slimline", () => {
    const headH = Number(/--head-h: (\d+)px/.exec(css)[1]);
    assert.ok(headH <= 26 && headH >= 22, `--head-h ${headH}px`);
    assert.match(css, /\.dock-head \{[^}]*height: var\(--head-h\); min-height: var\(--head-h\)/);
    assert.match(css, /\.dock-tab \{[^}]*font-size: 10px; font-weight: 700;[^}]*text-transform: uppercase/);
    assert.match(css, /\.gitind \{[^}]*height: 24px/);
    assert.match(css, /\.topbar \{ flex: none; height: 38px;/);
    for (const m of css.matchAll(/--head-h: (\d+)px/g)) assert.ok(Number(m[1]) <= 26, `density variant ${m[1]}px`);
  });
  test("a stack of stage panels hides its inner tab bar; split out on its own it shows a header again", () => {
    assert.equal(F.isMergedStage(F.tabsNode(["chat", "diffs", "terminal", "board", "arcade"])), true);
    assert.equal(F.isMergedStage(F.tabsNode(["diffs"])), false, "a single split-out stage panel keeps its header");
    assert.equal(F.isMergedStage(F.tabsNode(["chat", "projects"])), false, "mixed stacks keep their header");
    const t = F.builtinTree(F.DEFAULT_PROFILE);
    assert.ok(F.isMergedStage(F.findTabs(t, "chat").node));
    const split = F.movePanel(t, "diffs", "chat", "right");
    assert.equal(F.isMergedStage(F.findTabs(split, "diffs").node), false);
    assert.ok(F.isMergedStage(F.findTabs(split, "chat").node));
    assert.match(css, /\.dock-pane\[data-stage="merged"\] > \.dock-head \{ display: none; \}/);
    assert.ok(dock.includes('pane.dataset.stage = "merged"'));
    const tabs = between(html, 'id="tabs"', "</nav>");
    for (const p of F.STAGE_PANELS) assert.ok(tabs.includes(`data-tab="${p}"`), p);
    assert.match(app, /\$\("#tabs"\)\.addEventListener\("pointerdown"[^\n]*dock\.beginDrag\(b\.dataset\.tab, e, b\)/, "drag a top tab out to dock it");
    assert.match(app, /data-split="\$\{p\}"/, "Layout menu: split out");
    assert.match(app, /data-pop="\$\{p\}"/, "Layout menu: pop out");
  });
});

describe("v1.2.1: single-row LIVE USAGE header", () => {
  test("no duplicate LIVE USAGE label; chips + toggle ride the pane's slimline header", () => {
    assert.equal(F.PANEL_TITLES.charts, "Live Usage");
    const usage = between(html, 'data-panel="charts"', 'data-panel="models"');
    assert.ok(!/LIVE USAGE</.test(usage) && !usage.includes("u-title"), "no second LIVE USAGE row inside the panel");
    const head = between(usage, 'id="uHead"', 'class="u-exp"');
    assert.ok(head.includes('id="uChips"') && head.includes('id="uToggle"'));
    assert.match(app, /headExtras: \{ charts: \$\("#uHead"\), models: \$\("#toolCooldowns"\) \}/);
    assert.ok(dock.includes("acts.prepend(extra.el)"), "placed beside the ↗ pop-out button");
    assert.match(css, /\.dock-pane\[data-narrow\] \.dock-acts \.u-chip \{ font-size: 0;/, "narrow: compact % chips");
    assert.match(css, /\.dock-pane\[data-narrow\] \.u-toggle \.lbl \{ display: none; \}/, "narrow: icon-only toggle");
  });
});

describe("v1.2.1: Bees panel (Queen Bee -> Queued -> Buzzing Now -> Finished)", () => {
  const now = 1_800_000_000_000;
  const W = [
    { id: "queen-review-w4", name: "queen-review-w4", role: "queen", providerId: "fable", effort: "high", status: "working", startedAt: now - 38_000, task: "Review Wave 4 diffs" },
    { id: "worker-cache-warm", role: "worker", providerId: "codex", status: "queued", waitReason: "Waiting for a free worker slot" },
    { id: "worker-auth-sync", role: "worker", providerId: "gclaude", effort: "high", status: "working", startedAt: now - 102_000, task: "Patch SessionVerify" },
    { id: "worker-cache-fix", role: "worker", providerId: "claude", effort: "medium", status: "working", startedAt: now - 54_000, task: "Invalidate cache" },
    { id: "worker-rate-limit", role: "worker", providerId: "codex", status: "done", startedAt: now - 5_400_000, endedAt: now - 4_700_000 },
    { id: "worker-test-suite", role: "worker", providerId: "gemini", status: "failed", startedAt: now - 2_400_000, endedAt: now - 2_160_000, error: "2 tests failed" },
    { id: "worker-docs-pass", role: "worker", providerId: "ollama", status: "stopped", startedAt: now - 3_000_000, endedAt: now - 2_900_000 },
  ];
  test("renamed to Bees", () => {
    assert.equal(F.PANEL_TITLES.bees, "Bees");
    assert.match(app, /dock\.setTitle\("bees", "Bees"\)/);
    assert.ok(!/Active Bees/.test(app) && !/Active Bees/.test(read("web", "flex_tree.js")));
  });
  test("exact 4-section order + counts", () => {
    assert.deepEqual([...BEE_SECTIONS], ["queen", "queued", "buzzing", "finished"]);
    const out = beesHtml(W, { now, color: (p) => `C(${p})`, shortName: (p) => p.toUpperCase() });
    const at = BEE_SECTIONS.map((k) => out.indexOf(`data-sec="${k}"`));
    assert.ok(at.every((i) => i >= 0) && at[0] < at[1] && at[1] < at[2] && at[2] < at[3], `order ${at}`);
    for (const k of ["queen", "queued", "buzzing"]) assert.ok(out.includes(SECTION_LABELS[k].replace("&", "&amp;")), k);
    assert.ok(out.includes("👑 QUEEN BEE (REVIEW &amp; ESCALATION)") && out.includes("⏳ QUEUED") && out.includes("🐝 BUZZING NOW") && out.includes("FINISHED"));
    assert.match(out, /QUEUED <span class="bz-n">\(1\)<\/span>/);
    assert.match(out, /BUZZING NOW <span class="bz-n">\(2\)<\/span>/);
    assert.match(out, /FINISHED <span class="bz-n">\(3\)<\/span>/);
    const s = beeSections(W);
    assert.equal(s.queen.id, "queen-review-w4"); assert.deepEqual(s.buzzing.map((w) => w.id), ["worker-auth-sync", "worker-cache-fix"]);
    assert.deepEqual(s.finished.map((w) => w.id), ["worker-test-suite", "worker-docs-pass", "worker-rate-limit"], "newest first");
  });
  test("Queen card: crowned sprite, Fable 5.2 High pill, live timer; queued cancel ×; buzzing stop ■; finished badges", () => {
    const out = beesHtml(W, { now, color: (p) => `C(${p})`, shortName: (p) => p });
    const queen = between(out, 'data-sec="queen"', 'data-sec="queued"');
    assert.ok(queen.includes("bz-queen") && queen.includes("Fable 5.2 High") && queen.includes(`data-elapsed="${now - 38_000}"`) && queen.includes('fill="#ffd54a"'));
    assert.ok(queen.includes('data-effort="3"'), "^^^ effort chevrons");
    assert.ok(out.includes('data-cancel="worker-cache-warm"') && out.includes("Waiting for a free worker slot"));
    assert.ok(out.includes('data-stop="worker-auth-sync"') && out.includes('data-stop="worker-cache-fix"'));
    assert.match(out, /bz-badge ok[^>]*>✓/); assert.match(out, /bz-badge bad[^>]*>✕/); assert.match(out, /bz-badge off[^>]*>•/);
    assert.ok(out.includes('class="bz-card fin failed"'), "failed card gets the red border class");
    assert.ok(out.includes('data-tip="Open Worker bee in the Inspector · worker-rate-limit"'), "v1.2.15: readable name, id kept for debugging");
    assert.match(css, /\.bz-grid \{ display: grid; grid-template-columns: repeat\(auto-fill, minmax\((?:min\(100%, )?\d+px\)?, 1fr\)\);/);
  });
  test("empty states + collapsible Finished", () => {
    const empty = beesHtml([], { now });
    assert.ok(empty.includes("No bees queued.") && empty.includes("No worker bees buzzing right now.") && empty.includes("Standby"));
    const closed = beesHtml(W, { now, finishedOpen: false });
    assert.ok(closed.includes('aria-expanded="false"') && !closed.includes('class="bz-grid"') && closed.includes("▸"));
    assert.ok(beesHtml(W, { now }).includes("▾"), "expanded by default");
  });
  test("pixel-art sprite + effort helpers", () => {
    const svg = beeSprite("#a855f7");
    assert.match(svg, /shape-rendering="crispEdges"/); assert.ok(svg.includes('fill="#a855f7"') && !svg.includes("#ffd54a"));
    assert.ok(beeSprite("#f43f5e", { crown: true }).includes("#ffd54a"));
    assert.deepEqual(["low", "medium", "high", "xhigh", null].map(effortLevel), [1, 2, 3, 4, 0]);
    assert.equal(effortChevrons(null), "");
    assert.equal((effortChevrons("high").match(/<path/g) || []).length, 3);
    assert.equal(modelLabel({ providerId: "codex", effort: "high" }, () => "Astra"), "Astra High");
  });
  test("demo seed covers all four sections with purely synthetic names", () => {
    const demo = read("scripts", "demo_server.mjs");
    for (const n of ["worker-auth-sync", "worker-cache-fix", "worker-rate-limit", "queen-review-w4", "worker-docs-pass", "worker-test-suite"]) assert.ok(demo.includes(`"${n}"`), n);
    assert.match(demo, /status: "queued"/); assert.match(demo, /role: "queen"[^\n]*status: "working"/);
    assert.equal((demo.match(/status: "(done|failed|stopped)"/g) || []).length, 6, "6 finished bees");
  });
});
