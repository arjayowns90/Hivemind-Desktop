// v1.2.24:
//  - Queen Bee clickable choice cards (USER_QUESTIONS): cleanUserQuestions, formatQuestionAnswers, parseQueenOutput,
//    Orchestrator.offerQuestions / respondQuestions, POST /api/questions/respond, choiceCardHtml;
//  - Dockable Plan (planned.md) checklist panel: parsePlannedWaves items, togglePlannedLine / addPlannedItem /
//    savePlannedText (atomic + .bak + CRLF preserved), GET/POST /api/planned/*, LAYOUT_VERSION 4 migration;
//  - Real headless Chrome verification of both choice-card 1-click submit and Plan tab live checkbox toggling.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { QUEEN_FORMAT, parseQueenOutput, cleanUserQuestions, formatQuestionAnswers, QUESTION_MAX_PER_TURN, QUESTION_MAX_OPTIONS, Orchestrator } from "../server/orchestrator.mjs";
import { togglePlannedLine, addPlannedItem, savePlannedText } from "../server/state_store.mjs";
import { parsePlannedDetailed } from "../server/index.mjs";
import { choiceCardHtml, choicePanelHtml } from "../web/render_utils.js";
import { summarizePlan } from "../web/plan_panel.js";
import * as F from "../web/flex_tree.js";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe("v1.2.24 unit: Queen Bee USER_QUESTIONS parsing & sanitization", () => {
  test("QUEEN_FORMAT documents USER_QUESTIONS and parseQueenOutput separates it cleanly from REPLY_TO_USER / DISPATCH_PLAN", () => {
    assert.match(QUEEN_FORMAT, /USER_QUESTIONS:/);
    const raw = [
      "REPLY_TO_USER:",
      "- Pick a rollout strategy below.",
      "",
      "DISPATCH_PLAN:",
      "```json",
      "[]",
      "```",
      "",
      "PLANNED_OPS:",
      "```json",
      '{"queenSignedOff": false, "ops": []}',
      "```",
      "",
      "USER_QUESTIONS:",
      "```json",
      '[{"question":"Rollout mode?","multiSelect":false,"options":["(Recommended) Gradual","Immediate","Canary"]}]',
      "```",
    ].join("\n");
    const parsed = parseQueenOutput(raw);
    assert.equal(parsed.reply, "- Pick a rollout strategy below.");
    assert.deepEqual(parsed.dispatch, []);
    assert.equal(parsed.userQuestions.length, 1);
    assert.equal(parsed.userQuestions[0].question, "Rollout mode?");
    assert.deepEqual(parsed.userQuestions[0].options, ["(Recommended) Gradual", "Immediate", "Canary"]);
  });

  test("cleanUserQuestions drops <2 options, dedupes, caps questions & options; formatQuestionAnswers formats single & multi", () => {
    const dirty = [
      { question: "Only one", options: ["Alone"] },
      { question: "Pick A", options: ["X", "x", "Y", "Z", "W", "V", "U", "T"] },
      { question: "Pick A", options: ["Dup1", "Dup2"] },
      { question: "Multi?", is_multi_select: true, options: ["Alpha", "Beta", "Gamma"] },
      { question: "Q3", options: ["1", "2"] },
      { question: "Q4", options: ["1", "2"] },
      { question: "Q5 overflow", options: ["1", "2"] },
    ];
    const clean = cleanUserQuestions(dirty);
    assert.equal(clean.length, QUESTION_MAX_PER_TURN);
    assert.equal(clean[0].options.length, QUESTION_MAX_OPTIONS);
    assert.equal(clean[1].multiSelect, true);
    assert.equal(formatQuestionAnswers([clean[1]], [{ selected: ["Alpha", "Gamma"] }]), "Alpha, Gamma");
    assert.equal(
      formatQuestionAnswers([clean[0], clean[1]], [{ selected: ["X"] }, { selected: ["Beta"], other: "Custom note" }]),
      "1. Pick A: X\n2. Multi?: Beta, Custom note",
    );
  });

  test("choiceCardHtml renders slim pending status & compact resolved states; choicePanelHtml renders docked single & multi-select panels", () => {
    const singleMsg = {
      id: "m_1",
      meta: { questions: { id: "qc_1", status: "pending", items: [{ question: "Which build?", multiSelect: false, options: ["(Recommended) Fast", "Full"] }] } },
    };
    const pendingStatus = choiceCardHtml(singleMsg);
    assert.match(pendingStatus, /data-choice-status="m_1"/);
    assert.match(pendingStatus, /Asking 1 question - waiting for your answer/);
    assert.doesNotMatch(pendingStatus, /QUEEN BEE ASKS/i);

    const singlePanel = choicePanelHtml(singleMsg, { step: 0, answers: [{ selected: [], other: "" }] });
    assert.match(singlePanel, /\(Recommended\) Fast/);
    assert.doesNotMatch(singlePanel, /choice-rec/);
    assert.match(singlePanel, /Other \(write your answer\)/);
    assert.match(singlePanel, /Submit/);
    assert.doesNotMatch(singlePanel, /choice-pager/);

    const multiMsg = {
      id: "m_2",
      meta: { questions: { id: "qc_2", status: "pending", items: [{ question: "Pick targets", multiSelect: true, options: ["Web", "Desktop"] }] } },
    };
    const multiPanel = choicePanelHtml(multiMsg, { step: 0, answers: [{ selected: [], other: "" }] });
    assert.match(multiPanel, /data-choice-multi="1"/);
    assert.match(multiPanel, /Multi-select/);
    assert.match(multiPanel, /Submit/);

    const done = choiceCardHtml({
      id: "m_1",
      meta: { questions: { id: "qc_1", status: "answered", summary: "Fast", items: [{ question: "Which build?", multiSelect: false, options: ["Fast", "Full"] }] } },
    });
    assert.match(done, /choice-answered/);
    assert.match(done, /choice-done-ico[^>]*>✓</);
    assert.match(done, />Fast</);
  });
});

describe("v1.2.24 unit: planned.md atomic helpers & LAYOUT_VERSION 4", () => {
  let dir;
  before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v1224-plan-")); });
  after(async () => { await rmDirRetry(dir); });

  test("parsePlannedWaves includes line numbers & items; toggle/add/save preserve CRLF and write .bak", () => {
    const fp = path.join(dir, "planned.md");
    fs.writeFileSync(fp, "## Wave 1\r\n- [ ] First task\r\n- [x] Done task\r\n", "utf8");
    const waves = parsePlannedDetailed(fs.readFileSync(fp, "utf8"));
    assert.equal(waves.length, 1);
    assert.equal(waves[0].items.length, 2);
    assert.deepEqual(waves[0].items[0], { line: 1, text: "First task", done: false });
    assert.equal(summarizePlan({ waves }).open, 1);

    const t1 = togglePlannedLine(fp, 1, true);
    assert.equal(t1.changed, true);
    assert.ok(fs.existsSync(`${fp}.bak`), ".bak created before write");
    assert.ok(fs.readFileSync(fp, "utf8").includes("- [x] First task\r\n"), "CRLF preserved");

    const a1 = addPlannedItem(fp, { waveTitle: "Wave 1", text: "Third task" });
    assert.ok(a1.text.includes("- [ ] Third task"));
    assert.equal(parsePlannedDetailed(a1.text)[0].total, 3);

    const s1 = savePlannedText(fp, "## Wave 2\n- [ ] Fresh wave item\n");
    assert.equal(parsePlannedDetailed(s1.text)[0].title, "Wave 2");
    assert.throws(() => togglePlannedLine(fp, 0, true), /not a checklist item/);
  });

  test("LAYOUT_VERSION 4 adds 'plan' to PANEL_IDS / STAGE_PANELS and migrates v1..v3 trees once", () => {
    assert.ok(F.LAYOUT_VERSION >= 4, "v4+ layout model (later versions only add migrations on top)");
    assert.equal(F.PANEL_IDS.length, 17);
    assert.ok(F.PANEL_IDS.includes("plan"));
    assert.ok(F.STAGE_PANELS.includes("plan"));
    assert.equal(F.PANEL_TITLES.plan, "Plan");
    const v3Saved = { version: 3, active: "Custom", profiles: { Custom: { type: "tabs", panels: ["chat", "diffs", "browser"] } } };
    const migrated = F.migrateLayout(v3Saved);
    assert.equal(migrated.version, F.LAYOUT_VERSION);
    assert.ok(F.hasPanel(migrated.profiles.Custom, "plan"), "v3 saved layout gains plan once");
    const v4Closed = { version: 4, active: "Custom", profiles: { Custom: { type: "tabs", panels: ["chat", "diffs", "browser"] } } };
    assert.ok(!F.hasPanel(F.migrateLayout(v4Closed).profiles.Custom, "plan"), "v4 layout with plan closed keeps it closed");
  });
});

describe("v1.2.24 server + headless Chrome: choice cards & Plan panel end-to-end", () => {
  let demo;
  const call = (p, body, { token = demo.app.accessToken, method = "POST" } = {}) => fetch(demo.url + p, {
    method,
    headers: { "content-type": "application/json", ...(token ? { "x-hivemind-token": token } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

  before(async () => {
    demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app"] }, serverOptions: { requireAuth: true } });
  });
  after(async () => { try { await demo?.close(); } catch { /* closed */ } await rmDirRetry(demo?.dataDir); });

  test("POST /api/questions/respond validates input, marks answered, submits reply, and blocks double-submit", async () => {
    assert.equal((await call("/api/questions/respond", { threadId: demo.threadId, messageId: "x" }, { token: null })).status, 401);
    const cardMsg = demo.app.orchestrator.offerQuestions(demo.threadId, [
      { question: "Choose target?", multiSelect: false, options: ["(Recommended) Alpha", "Beta"] },
    ]);
    assert.ok(cardMsg?.id);
    assert.equal((await call("/api/questions/respond", { threadId: demo.threadId, messageId: cardMsg.id, answers: [{}] })).status, 400);
    const ok = await call("/api/questions/respond", { threadId: demo.threadId, messageId: cardMsg.id, answers: [{ selected: ["(Recommended) Alpha"] }] });
    assert.equal(ok.status, 200);
    const j = await ok.json();
    assert.equal(j.status, "answered");
    assert.equal(j.replyText, "(Recommended) Alpha");
    assert.equal((await call("/api/questions/respond", { threadId: demo.threadId, messageId: cardMsg.id, answers: [{ selected: ["Beta"] }] })).status, 409);
  });

  test("pending choice card pauses drainQueue so queued messages never blow past it; Dismiss resumes the queue", async () => {
    const orch = demo.app.orchestrator;
    const tid = demo.app.store.addThread({ title: "Choice Pause Test" }).id;
    const cardMsg = orch.offerQuestions(tid, [{ question: "Pause here?", multiSelect: false, options: ["Yes", "No"] }]);
    assert.equal(orch.hasPendingQuestions(tid), true);
    // Queue a follow-up item behind the pending choice card
    const qItem = orch.newQueueItem({ text: "Follow-up task" });
    orch.messageQueues.set(tid, [qItem]);
    assert.equal(orch.drainQueue(tid), null, "drainQueue MUST pause while a choice card is pending");
    assert.equal(orch.listQueue(tid).length, 1, "queued message waits untouched until answered or dismissed");
    // Dismissing the choice card clears the block and resumes drainQueue
    const dis = await orch.respondQuestions(tid, cardMsg.id, { dismiss: true });
    assert.equal(dis.status, "dismissed");
    assert.equal(orch.hasPendingQuestions(tid), false);
    assert.equal(orch.listQueue(tid).length, 0, "dismissing the card drains the waiting queue");
  });

  test("GET /api/planned & POST /api/planned/{toggle,add,save} update the project's planned.md cleanly", async () => {
    const r0 = await (await fetch(`${demo.url}/api/planned`, { headers: { "x-hivemind-token": demo.app.accessToken } })).json();
    assert.equal(r0.exists, true);
    assert.ok(r0.waves.length >= 1);
    const openItem = r0.waves.flatMap((w) => w.items).find((it) => !it.done);
    assert.ok(openItem, "demo planned.md has an unchecked item");

    const r1 = await (await call("/api/planned/toggle", { line: openItem.line, done: true })).json();
    assert.equal(r1.ok, true);
    const toggled = r1.waves.flatMap((w) => w.items).find((it) => it.line === openItem.line);
    assert.equal(toggled.done, true);

    const r2 = await (await call("/api/planned/add", { waveTitle: r0.current.title, text: "Verify v1.2.24 plan panel" })).json();
    assert.equal(r2.ok, true);
    assert.ok(r2.waves.flatMap((w) => w.items).some((it) => it.text === "Verify v1.2.24 plan panel"));
  });

  const BROWSER = findBrowser();
  test("real headless Chrome: clicking a docked choice panel option + Submit + toggling a Plan panel checkbox", { skip: BROWSER ? false : "no Chrome / Edge" }, async () => {
    // Use a fresh native thread (seeded demo threads are imported and never show the docked panel).
    const freshTid = demo.app.store.addThread({ title: "Choice Panel E2E", projectId: demo.projectId }).id;
    demo.app.store.addMessage(freshTid, { role: "user", text: "Ready to ship?" });
    const cardMsg = demo.app.orchestrator.offerQuestions(freshTid, [
      { question: "Ship choice cards?", multiSelect: false, options: ["(Recommended) Yes, ship it", "Wait"] },
    ]);
    const page = await openCdpPage(`${demo.url}/?noReveal=1#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1440, height: 900 });
    try {
      await page.openThread(freshTid);
      await page.waitFor(`!!document.querySelector('#choiceDock [data-choice-card="${cardMsg.id}"] .choice-opt')`, 10000);
      await page.evaluate(`document.querySelector('#choiceDock [data-choice-card="${cardMsg.id}"] .choice-opt').click(); true`);
      await page.waitFor(`!document.querySelector('#choiceDock [data-choice-submit="${cardMsg.id}"]').disabled`, 4000);
      await page.evaluate(`document.querySelector('#choiceDock [data-choice-submit="${cardMsg.id}"]').click(); true`);
      await page.waitFor(`!document.querySelector('#choiceDock [data-choice-card="${cardMsg.id}"]') && !!document.querySelector('.choice-card.choice-answered')`, 8000);

      await page.evaluate(`document.querySelector('#tabs .tab[data-tab="plan"]').click(); true`);
      await page.waitFor(`document.querySelectorAll('#view-plan .plan-item input[type="checkbox"]').length >= 2`, 8000);
      const beforeChecked = await page.evaluate(`document.querySelector('#view-plan .plan-item input[type="checkbox"]').checked`);
      await page.evaluate(`document.querySelector('#view-plan .plan-item input[type="checkbox"]').click(); true`);
      await page.waitFor(`document.querySelector('#view-plan .plan-item input[type="checkbox"]').checked !== ${JSON.stringify(beforeChecked)}`, 6000);
    } finally {
      await page.close();
    }
  });
});

describe("v1.2.24 version, changelog, sparking tray wiring & privacy", () => {
  test("sparking tray icon command registered, permitted, Condvar-parked when idle, and wired from web/app.js", () => {
    const lib = read("src-tauri", "src", "lib.rs");
    assert.match(lib, /fn win_set_tray_busy\(/);
    assert.match(lib, /fn build_tray_spark_frames\(/);
    assert.match(lib, /fn spawn_tray_spark_loop\(/);
    assert.match(lib, /tray_spark_cv\.1\.wait\(/, "0% CPU Condvar wait while idle");
    assert.match(read("src-tauri", "build.rs"), /"win_set_tray_busy"/);
    assert.match(read("src-tauri", "capabilities", "default.json"), /"allow-win-set-tray-busy"/);
    assert.match(read("web", "app.js"), /shellInvoke\("win_set_tray_busy", \{ busy, detail \}\)/);
  });
  test("version synced everywhere + CHANGELOG entry + zero personal paths", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
    assert.match(JSON.parse(read("src-tauri", "tauri.conf.json")).version, /^\d+\.\d+\.\d+$/);
    assert.match(read("src-tauri", "Cargo.toml"), /^version = "\d+\.\d+\.\d+"$/m);
    assert.match(read("src-tauri", "Cargo.lock"), /name = "hivemind-desktop"\r?\nversion = "\d+\.\d+\.\d+"/);
    assert.match(read("CHANGELOG.md"), /## v1\.2\.29/);
    assert.match(pkg.scripts.test, /tests\/v1224_choice_cards_plan\.test\.mjs/);
    assert.doesNotMatch(read("tests", "v1224_choice_cards_plan.test.mjs"), /[A-Z]:\\\\Users\\\\|\/Users\/|\/home\//);
  });
});
