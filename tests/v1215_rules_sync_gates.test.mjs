// v1.2.15 rules, sync and gates regression suite: node --test tests/v1215_rules_sync_gates.test.mjs
//  1. Live Folder Sync + the importer skip Hivemind's own Queen / worker / Direct CLI sessions, never import raw
//     "# Hivemind Desktop — Queen Bee context" prompts or raw REPLY_TO_USER / DISPATCH_PLAN replies, and the one-time
//     backup-first importQueenCleanV4 migration strips copies that already leaked in.
//  2. A resumed Queen session gets a compact delta header (not the ~15 KB frame) and the worker review digest is capped.
//  3. Global User Rules: discovery, text injection into Queen Bee + bees, GET / PUT /api/rules/global, POST /api/rules/import.
//  4. Inline permission cards: PERMISSION_REQUESTS parsing, server-side gate detection, POST /api/permissions/respond.
//  5. Windows taskbar / Alt+Tab presence safeguard in src-tauri/src/lib.rs.
//  6. Release hygiene: version, CHANGELOG, privacy, zero horizontal scrollbars, LF line endings.
// Fully offline: fake runners, temp folders, no real CLI is ever started.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { StateStore, migrateQueenCleanV4, isLeakedQueenMessage, countQueenLeaks } from "../server/state_store.mjs";
import { isHivemindInternalPrompt, isHivemindProtocolReply, parseClaudeSession, parseCodexSession, classifyChat, importRootLists, autoImportChats, HMD_QUEEN_CONTEXT_HEAD } from "../server/chat_import.mjs";
import { LiveSync } from "../server/live_sync.mjs";
import { Orchestrator, buildQueenContext, parseQueenOutput, cleanPermissionRequests, cleanPermissionPath, HISTORY_WORKER_CHARS, REVIEW_TOTAL_CHARS, REVIEW_WORKER_CHARS, PERMISSION_KINDS, QUEEN_FORMAT } from "../server/orchestrator.mjs";
import { buildRouterState } from "../server/router.mjs";
import { discoverRules, loadRulesText, buildRulesImport, writeGlobalRules, readGlobalRules, RULES_TEXT_CAP } from "../server/extensions.mjs";
import { startServer } from "../server/index.mjs";
import { DEFAULT_REPO } from "../server/updater.mjs";
import { permissionCardHtml, applyMessageMeta } from "../web/render_utils.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v1215rsg-"));
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ } });
let n = 0;
// folders a folder_access card may open must not live under AppData (os.tmpdir()), so they go to <repo>/.tmp (gitignored)
// A path in a chat message ends at the first space, so a checkout in a folder with a space in its name uses the home folder instead
// (the system temp folder sits in AppData, which a folder_access card never opens).
const outsideRoot = () => { const base = /\s/.test(ROOT) ? os.homedir() : path.join(ROOT, ".tmp"); fs.mkdirSync(base, { recursive: true }); const d = fs.mkdtempSync(path.join(base, "hmd-v1215-outside-")); after(() => { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } }); return d; };
const tmp = (name) => { const d = path.join(tmpRoot, `${name}-${++n}`); fs.mkdirSync(d, { recursive: true }); return d; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, { timeout = 6000, step = 10, what = "condition" } = {}) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeout) throw new Error(`timed out waiting for ${what}`);
    await sleep(step);
  }
}
const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
const newStore = (dir) => new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "shared-swarm.json") });

// ---------------------------------------------------------------- fixtures: what Hivemind's own runs look like on disk
const BIG_CONTEXT = `${HMD_QUEEN_CONTEXT_HEAD}\nProtocol: normal\nActive project: sample (/work/sample)\n\n## Providers (priority order, live usage)\n${"#1 claude [flagship] BURN available · 7d 40.0%\n".repeat(300)}\n## New message from the user\nwhat does the parser do?`;
const RAW_REPLY = "REPLY_TO_USER:\nThe parser tokenises input.\n\nDISPATCH_PLAN:\n```json\n[]\n```\n\nPLANNED_OPS:\n```json\n{\"queenSignedOff\": false, \"ops\": []}\n```";
const WORKER_BRIEF = "Project: sample at /work/sample\nTask type: fix\n\nFix the off-by-one in the lexer.";
const SID = (k) => `5a1e0c1e-${String(k).padStart(4, "0")}-4a2b-9c3d-00000000${String(k).padStart(4, "0")}`;
const claudeRow = (sid, role, text, ts) => ({ type: role, sessionId: sid, timestamp: ts, cwd: "/work/sample", message: { role, content: role === "user" ? text : [{ type: "text", text }] } });
const codexRow = (role, text, ts) => ({ type: "response_item", timestamp: ts, payload: { type: "message", role, content: [{ type: role === "user" ? "input_text" : "output_text", text }] } });

// ================================================================ 1. importer + Live Folder Sync
describe("v1.2.15 importer: Hivemind-internal CLI sessions and turns are never imported", () => {
  test("prompt / protocol detectors", () => {
    assert.equal(isHivemindInternalPrompt(BIG_CONTEXT), true, "Queen context frame");
    assert.equal(isHivemindInternalPrompt("# Hivemind Desktop — Queen Bee context (resumed session · live delta)\nProtocol: normal"), true, "resumed delta header");
    assert.equal(isHivemindInternalPrompt(WORKER_BRIEF), true, "worker brief");
    assert.equal(isHivemindInternalPrompt("Task type: code\n\nDo it"), true, "worker brief without a project");
    assert.equal(isHivemindInternalPrompt("You are Opus 5.5, chatting directly with the user in Hivemind Desktop (Direct model chat: no Queen Bee orchestration)"), true, "Direct handoff");
    for (const real of ["hello", "Task type: code is what I want", "what is the Hivemind Desktop — Queen Bee context?", "Project: x\nplease help"]) assert.equal(isHivemindInternalPrompt(real), false, real);
    assert.equal(isHivemindProtocolReply(RAW_REPLY), true);
    assert.equal(isHivemindProtocolReply("**REPLY_TO_USER:** hi\n\n## DISPATCH_PLAN:\n[]"), true, "markdown-decorated markers");
    assert.equal(isHivemindProtocolReply("Use REPLY_TO_USER: and DISPATCH_PLAN: markers"), false, "inline mention is not a block");
    assert.equal(isHivemindProtocolReply("REPLY_TO_USER:\njust a reply"), false, "needs a second marker");
  });

  test("Claude log: internal turns (prompt + its reply + its tool steps) and stray raw replies are dropped", () => {
    const sid = SID(1);
    const lines = [
      claudeRow(sid, "user", "hello there", "2026-12-01T10:00:00Z"), claudeRow(sid, "assistant", "Hi! How can I help?", "2026-12-01T10:00:02Z"),
      claudeRow(sid, "user", BIG_CONTEXT, "2026-12-01T10:01:00Z"),
      { type: "assistant", sessionId: sid, timestamp: "2026-12-01T10:01:01Z", message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "/work/sample/a.js" } }] } },
      claudeRow(sid, "assistant", RAW_REPLY, "2026-12-01T10:01:05Z"),
      claudeRow(sid, "user", "thanks, next question", "2026-12-01T10:02:00Z"), claudeRow(sid, "assistant", "Sure.", "2026-12-01T10:02:01Z"),
      claudeRow(sid, "assistant", RAW_REPLY, "2026-12-01T10:02:05Z"),
    ];
    const r = parseClaudeSession(lines, sid);
    assert.deepEqual(r.messages.map((m) => `${m.role}:${m.text}`), ["user:hello there", "assistant:Hi! How can I help?", "user:thanks, next question", "assistant:Sure."]);
    assert.ok(!JSON.stringify(r.messages).includes("Read"), "the internal turn's tool steps are dropped too");
    assert.equal(r.hivemindInternal, 2); assert.equal(r.hivemindOnly, false);
    const only = parseClaudeSession([claudeRow(SID(2), "user", BIG_CONTEXT, "2026-12-01T10:00:00Z"), claudeRow(SID(2), "assistant", RAW_REPLY, "2026-12-01T10:00:09Z")], SID(2));
    assert.deepEqual(only.messages, []); assert.equal(only.hivemindOnly, true);
  });

  test("Codex log: worker brief turns dropped, real turns kept", () => {
    const r = parseCodexSession([{ type: "session_meta", payload: { id: SID(3) } }, codexRow("user", WORKER_BRIEF, "2026-12-01T10:00:00Z"), codexRow("assistant", "Fixed it.", "2026-12-01T10:00:03Z"), codexRow("user", "real question", "2026-12-01T10:01:00Z"), codexRow("assistant", "real answer", "2026-12-01T10:01:02Z")], `rollout-x-${SID(3)}`);
    assert.deepEqual(r.messages.map((m) => m.text), ["real question", "real answer"]);
  });

  test("head classification: Hivemind's own runs are kind 'hivemind' (hidden); a real chat later resumed by Queen stays a chat", async () => {
    const dir = tmp("cls");
    const own = path.join(dir, `${SID(4)}.jsonl`); fs.writeFileSync(own, jsonl([claudeRow(SID(4), "user", BIG_CONTEXT, "2026-12-01T10:00:00Z"), claudeRow(SID(4), "assistant", RAW_REPLY, "2026-12-01T10:00:09Z")]));
    const bee = path.join(dir, `${SID(5)}.jsonl`); fs.writeFileSync(bee, jsonl([claudeRow(SID(5), "user", WORKER_BRIEF, "2026-12-01T10:00:00Z")]));
    const real = path.join(dir, `${SID(6)}.jsonl`); fs.writeFileSync(real, jsonl([claudeRow(SID(6), "user", "plan the widget", "2026-12-01T10:00:00Z"), claudeRow(SID(6), "assistant", "ok", "2026-12-01T10:00:01Z"), claudeRow(SID(6), "user", BIG_CONTEXT, "2026-12-01T11:00:00Z")]));
    const huge = path.join(dir, `${SID(7)}.jsonl`); fs.writeFileSync(huge, jsonl([claudeRow(SID(7), "user", `${BIG_CONTEXT}${"x".repeat(400_000)}`, "2026-12-01T10:00:00Z")]));
    const cls = async (file, stem) => (await classifyChat({ source: "claude", file, stem })).kind;
    assert.equal(await cls(own, SID(4)), "hivemind");
    assert.equal(await cls(bee, SID(5)), "hivemind");
    assert.equal(await cls(real, SID(6)), "chat");
    assert.equal(await cls(huge, SID(7)), "hivemind", "a frame longer than the head read is still recognised");
    const cx = path.join(dir, `rollout-2026-12-01T10-00-00-${SID(8)}.jsonl`); fs.writeFileSync(cx, jsonl([{ type: "session_meta", payload: { id: SID(8), originator: "codex_cli_rs" } }, codexRow("user", BIG_CONTEXT, "2026-12-01T10:00:00Z")]));
    assert.equal((await classifyChat({ source: "codex", file: cx, stem: path.basename(cx, ".jsonl") })).kind, "hivemind");
  });

  test("Live Folder Sync: new internal logs and logs whose session id Hivemind tracks are skipped; real new chats still import", async () => {
    const home = tmp("home"); const data = tmp("data");
    const store = newStore(data);
    store.setLiveSyncConfig({ enabled: true, sources: { claude: true, codex: false, antigravity: false } });
    const proj = path.join(importRootLists(home).claude[0], "work-sample"); fs.mkdirSync(proj, { recursive: true });
    const sync = new LiveSync({ store, homeDir: home, dataDir: data, watch: false, pollMs: 0, startDelayMs: 1e9 });
    await sync.syncNow(); // seeds the folder (first look never imports)
    const native = store.addThread({ title: "Native Hivemind chat" });
    store.addMessage(native.id, { role: "user", text: "what does the parser do?" });
    store.setCliSession(native.id, "claude", SID(11)); // the Queen's own session for this native thread
    fs.writeFileSync(path.join(proj, `${SID(10)}.jsonl`), jsonl([claudeRow(SID(10), "user", BIG_CONTEXT, "2026-12-01T10:00:00Z"), claudeRow(SID(10), "assistant", RAW_REPLY, "2026-12-01T10:00:05Z")]));
    fs.writeFileSync(path.join(proj, `${SID(11)}.jsonl`), jsonl([claudeRow(SID(11), "user", "resumed text without the frame", "2026-12-01T10:00:00Z"), claudeRow(SID(11), "assistant", "answer", "2026-12-01T10:00:05Z")]));
    fs.writeFileSync(path.join(proj, `${SID(12)}.jsonl`), jsonl([claudeRow(SID(12), "user", "a real new chat", "2026-12-01T10:00:00Z"), claudeRow(SID(12), "assistant", "real reply", "2026-12-01T10:00:05Z")]));
    const before = store.state.threads.length;
    const r = await sync.syncNow();
    assert.equal(r.imported, 1, "only the real chat");
    assert.equal(store.state.threads.length, before + 1);
    assert.ok(store.findThreadByImportedKey(`claude:${SID(12)}`));
    for (const k of [10, 11]) assert.equal(store.findThreadByImportedKey(`claude:${SID(k)}`), null, `own session ${k} skipped`);
    const kinds = Object.values(sync.index.files).map((v) => v.kind).filter(Boolean);
    assert.equal(kinds.filter((k) => k === "hivemind").length, 2, "remembered as Hivemind runs (never re-parsed)");
    assert.equal(store.getMessages(native.id).length, 1, "the native thread is untouched");
    assert.ok(!store.state.threads.some((t) => t.importedFrom === "claude" && /parser do/.test(t.title)), "no mislabeled Claude Code copy of the native chat");
    await sync.stop();
  });

  test("an imported chat resumed by Queen Bee syncs only its real turns back", async () => {
    const home = tmp("home2"); const data = tmp("data2");
    const roots = importRootLists(home);
    const f = path.join(roots.claude[0], "work-sample", `${SID(20)}.jsonl`); fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, jsonl([claudeRow(SID(20), "user", "plan the widget", "2026-12-01T10:00:00Z"), claudeRow(SID(20), "assistant", "Here is the plan.", "2026-12-01T10:00:05Z")]));
    const store = newStore(data);
    assert.equal((await autoImportChats(store, {}, { roots })).imported, 1);
    store.setLiveSyncConfig({ enabled: true, sources: { claude: true, codex: false, antigravity: false } });
    const t = store.findThreadByImportedKey(`claude:${SID(20)}`);
    // Queen Bee continued it with --resume: the CLI appended her raw frame + raw reply, then the user typed in the CLI
    fs.appendFileSync(f, jsonl([claudeRow(SID(20), "user", BIG_CONTEXT, "2026-12-01T11:00:00Z"), claudeRow(SID(20), "assistant", RAW_REPLY, "2026-12-01T11:00:09Z"), claudeRow(SID(20), "user", "typed in the CLI later", "2026-12-01T12:00:00Z"), claudeRow(SID(20), "assistant", "cli answer", "2026-12-01T12:00:03Z")]));
    const sync = new LiveSync({ store, homeDir: home, dataDir: data, watch: false, pollMs: 0, startDelayMs: 1e9 });
    const r = await sync.syncThread(t.id);
    assert.equal(r.synced, true);
    const texts = store.getMessages(t.id).map((m) => m.text);
    assert.deepEqual(texts, ["plan the widget", "Here is the plan.", "typed in the CLI later", "cli answer"]);
    assert.ok(!texts.some((x) => /Queen Bee context|REPLY_TO_USER|DISPATCH_PLAN/.test(x)));
    await sync.stop();
  });
});

describe("v1.2.15 importQueenCleanV4: backup-first cleanup of already-leaked internals", () => {
  const leakedState = () => ({
    version: 1, importSchema: 3, protocol: "normal", projects: [{ id: "p1", name: "sample", path: "/work/sample" }],
    settings: { displayName: "Tester" },
    threads: [
      { id: "thr_native", title: "Native", createdAt: 1, updatedAt: 2 },
      { id: "thr_dup", title: "what does the parser do?", importedFrom: "claude", importedKey: `claude:${SID(30)}`, createdAt: 1, updatedAt: 2 },
      { id: "thr_mixed", title: "Real import", importedFrom: "claude", importedKey: `claude:${SID(31)}`, createdAt: 1, updatedAt: 2 },
      { id: "thr_pinned", title: "Pinned dup", pinned: true, importedFrom: "claude", importedKey: `claude:${SID(32)}`, createdAt: 1, updatedAt: 2 },
    ],
    messages: {
      thr_native: [
        { id: "m1", threadId: "thr_native", role: "user", text: "what does the parser do?", meta: {}, at: 10 },
        { id: "m2", threadId: "thr_native", role: "queen", text: RAW_REPLY, meta: { raw: RAW_REPLY }, at: 11 }, // a real Queen reply (raw kept): never touched
        { id: "m3", threadId: "thr_native", role: "user", text: BIG_CONTEXT, meta: { imported: true }, at: 12 },
      ],
      thr_dup: [
        { id: "d1", threadId: "thr_dup", role: "user", text: BIG_CONTEXT, meta: { imported: true, source: "claude" }, at: 10 },
        { id: "d2", threadId: "thr_dup", role: "assistant", text: RAW_REPLY, meta: { imported: true, source: "claude" }, at: 11 },
      ],
      thr_mixed: [
        { id: "x1", threadId: "thr_mixed", role: "user", text: "plan the widget", meta: { imported: true, source: "claude" }, at: 10 },
        { id: "x2", threadId: "thr_mixed", role: "assistant", text: "Here is the plan.", meta: { imported: true, source: "claude" }, at: 11 },
        { id: "x3", threadId: "thr_mixed", role: "assistant", text: RAW_REPLY, meta: { imported: true, source: "claude" }, at: 12 },
        { id: "x4", threadId: "thr_mixed", role: "user", text: WORKER_BRIEF, meta: { imported: true, source: "claude" }, at: 13 },
        { id: "x5", threadId: "thr_mixed", role: "user", text: WORKER_BRIEF, meta: {}, at: 14 }, // typed by the user in Hivemind: kept
      ],
      thr_pinned: [{ id: "p1m", threadId: "thr_pinned", role: "user", text: BIG_CONTEXT, meta: { imported: true }, at: 10 }],
    },
  });

  test("pure migration: leaks removed, real messages / Queen replies / projects / settings kept, empty duplicate threads dropped", () => {
    const st = leakedState();
    assert.equal(countQueenLeaks(st), 6);
    assert.equal(isLeakedQueenMessage(st.messages.thr_native[1]), false, "native Queen reply");
    const r = migrateQueenCleanV4(st, { now: 5 });
    assert.deepEqual([r.removedMessages, r.removedThreads], [6, 1]);
    assert.deepEqual(st.threads.map((t) => t.id), ["thr_native", "thr_mixed", "thr_pinned"]);
    assert.equal(st.messages.thr_dup, undefined);
    assert.deepEqual(st.messages.thr_native.map((m) => m.id), ["m1", "m2"]);
    assert.deepEqual(st.messages.thr_mixed.map((m) => m.id), ["x1", "x2", "x5"]);
    assert.deepEqual(st.messages.thr_pinned, [], "a pinned thread is kept (only its leaked message goes)");
    assert.equal(st.projects.length, 1); assert.equal(st.settings.displayName, "Tester");
    assert.deepEqual(st.queenCleanV4, { at: 5, removedMessages: 6, removedThreads: 1 });
  });

  test("StateStore load: state.json.queen-clean-v4.bak written BEFORE the cleanup, once", () => {
    const dir = tmp("mig");
    const raw = JSON.stringify(leakedState());
    fs.writeFileSync(path.join(dir, "state.json"), raw);
    const s = newStore(dir);
    const bak = path.join(dir, "state.json.queen-clean-v4.bak");
    assert.equal(fs.readFileSync(bak, "utf8"), raw, "byte-exact backup of the pre-migration state");
    assert.equal(s.queenCleanV4.removedMessages, 6);
    assert.equal(s.getThread("thr_dup"), null);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
    assert.equal(saved.queenCleanV4.removedMessages, 6);
    assert.equal(countQueenLeaks(saved), 0);
    fs.writeFileSync(bak, "kept");
    const again = newStore(dir);
    assert.equal(again.queenCleanV4, null, "runs once");
    assert.equal(fs.readFileSync(bak, "utf8"), "kept", "the backup is never overwritten");
  });

  test("clean state: no backup, nothing removed", () => {
    const dir = tmp("mig-clean");
    fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ version: 1, importSchema: 3, threads: [{ id: "t1", title: "x" }], messages: { t1: [{ id: "a", role: "user", text: "hi", meta: {} }] } }));
    const s = newStore(dir);
    assert.equal(fs.existsSync(path.join(dir, "state.json.queen-clean-v4.bak")), false);
    assert.equal(s.queenCleanV4.removedMessages, 0); assert.equal(s.getMessages("t1").length, 1);
  });
});

// ================================================================ 2 + 3 + 4. orchestrator: slim context, rules, review digest, permissions
const PROVIDERS = () => ({
  fable: { id: "fable", label: "Queen Bee · Fable 5.2 High", cli: "claude", runner: "claude", model: "claude-fable-5-2", effort: "high", tier: "flagship", capabilities: ["queen", "plan", "review"], queenOnly: true, readOnly: true, defaultPrio: "burn", available: true, binPath: "claude" },
  claude: { id: "claude", label: "Claude CLI · Opus 5.5", cli: "claude", runner: "claude", model: "claude-opus-5-5", tier: "flagship", capabilities: ["code", "review", "read_heavy", "web_research", "summarize"], defaultPrio: "burn", available: true, binPath: "claude" },
  codex: { id: "codex", label: "Codex", cli: "codex", runner: "codex", model: "gpt-6", tier: "flagship", capabilities: ["code"], defaultPrio: "normal", available: true, binPath: "codex" },
  qwen: { id: "qwen", label: "Qwen Code", cli: "qwen", runner: "qwen", model: "", tier: "budget", capabilities: ["code", "read_heavy", "summarize"], defaultPrio: "burn", available: true, binPath: "qwen" },
});
const ok = (text, extra = {}) => ({ ok: true, code: 0, text, steps: [], ...extra });
const plan = (t, dispatch = [], tail = "") => `REPLY_TO_USER:\n${t}\nDISPATCH_PLAN:\n\`\`\`json\n${JSON.stringify(dispatch)}\n\`\`\`${tail}`;
const isReview = (c) => c.prompt.includes("## Worker results");
const ctxPart = (prompt) => prompt.split("\n## New message from the user")[0].split("\n## Original request")[0];
const RULES_TEXT = "### Hivemind Desktop Global Rules (rules.md)\n- PREFER SHORT BULLET POINTS in replies.\n- Plain, short sentences.";

function makeOrch({ respond, rules = { text: RULES_TEXT }, providers = PROVIDERS(), protocol = null } = {}) {
  const dir = tmp("orch");
  const store = new StateStore({ dataDir: path.join(dir, "state"), swarmStatePath: path.join(dir, "board.json") });
  if (protocol) store.setProtocol(protocol);
  const calls = []; let currentRules = rules;
  const orch = new Orchestrator({
    store, launchStaggerMs: 0, guardRetryMs: 10,
    getRouterState: async () => buildRouterState({ providers, priorities: store.state.priorities, order: Object.keys(providers), protocol: store.getProtocol() }),
    getRules: async () => currentRules,
    runners: { startRun(opts) { const call = { providerId: opts.provider.id, prompt: opts.prompt, resume: opts.resume ?? null, web: opts.web === true, addDirs: opts.addDirs || [], readOnly: opts.readOnly }; calls.push(call); return { runId: `r${calls.length}`, pid: 1, promise: Promise.resolve(respond(call, calls.length)) }; }, async stopRun() { return { ok: true }; } },
  });
  return { store, orch, calls, setRules: (r) => { currentRules = r; }, thread: () => store.addThread({ title: "t" }).id };
}

describe("v1.2.15 slim resumed Queen context + capped review digest", { timeout: 60_000 }, () => {
  const rs = buildRouterState({ providers: PROVIDERS(), order: Object.keys(PROVIDERS()), protocol: "normal" });
  const tele = { providers: { claude: { weeklyPct: 41.2, fiveHPct: 12 }, codex: { weeklyPct: 3 } } };

  test("buildQueenContext: resumed = compact delta (~400-1200 bytes), fresh = full frame with the user rules text", () => {
    const base = { protocol: "normal", routerState: rs, telemetry: tele, project: { name: "sample", path: "/work/sample" }, thread: { title: "t" }, rules: { text: RULES_TEXT }, extensions: ["Enabled skills (1):", "- /alpha [claude-code]"], threadIndex: ["", "## Available workspace threads", "- x"], messages: [{ role: "user", text: "earlier" }] };
    const fresh = buildQueenContext(base);
    for (const s of ["## Delegation rules", "## User rules", "PREFER SHORT BULLET POINTS", "## Skills & rules", "## Recent thread history", "## Available workspace threads"]) assert.ok(fresh.includes(s), s);
    const delta = buildQueenContext({ ...base, resuming: true, rulesChanged: false, skillsChanged: false, activeWorkers: 2 });
    assert.ok(Buffer.byteLength(delta) <= 1200 && Buffer.byteLength(delta) >= 250, `delta is ${Buffer.byteLength(delta)} bytes`);
    assert.match(delta, /^# Hivemind Desktop — Queen Bee context/, "keeps the frame head (Live Sync recognises it)");
    assert.match(delta, /Protocol: normal · active workers: 2/); assert.match(delta, /Live usage: .*claude BURN 7d 41\.2% 5h 12\.0%/);
    for (const s of ["## Delegation rules", "## User rules", "PREFER SHORT BULLET POINTS", "## Skills", "## Recent thread history", "## Providers", "workspace threads"]) assert.ok(!delta.includes(s), `no ${s}`);
    assert.match(delta, /## Session\n.*native CLI session/);
    const changed = buildQueenContext({ ...base, resuming: true, rulesChanged: true, skillsChanged: false });
    assert.match(changed, /## User rules \(updated/); assert.ok(changed.includes("PREFER SHORT BULLET POINTS"));
  });

  test("turn 2 resumes with the delta only; rules are re-sent only after they change; bees get the rules block", async () => {
    let k = 0;
    const o = makeOrch({ respond: (c) => (c.providerId === "fable" ? ok(isReview(c) ? plan("reviewed") : plan(`answer ${++k}`, k === 3 ? [{ task: "Tidy imports", taskType: "fix", provider: "claude" }] : []), { sessionId: SID(40) }) : ok("bee done")) });
    const tid = o.thread();
    await o.orch.handleMessage(tid, "first question");
    const first = o.calls[0];
    assert.equal(first.resume, null); assert.ok(ctxPart(first.prompt).includes("PREFER SHORT BULLET POINTS"), "fresh session: rules text");
    assert.ok(ctxPart(first.prompt).includes("## Delegation rules") && Buffer.byteLength(ctxPart(first.prompt)) > 2000, "fresh session: full frame");
    await o.orch.handleMessage(tid, "second question");
    const second = o.calls[1];
    assert.equal(second.resume, SID(40));
    const ctx2 = ctxPart(second.prompt);
    assert.ok(Buffer.byteLength(ctx2) <= 1200, `resumed context ${Buffer.byteLength(ctx2)} bytes`);
    assert.ok(!ctx2.includes("PREFER SHORT BULLET POINTS") && !ctx2.includes("## Delegation rules"));
    o.setRules({ text: `${RULES_TEXT}\n- New rule: no walls of text.` });
    await o.orch.handleMessage(tid, "third question");
    const third = o.calls.filter((c) => c.providerId === "fable" && !isReview(c))[2];
    assert.ok(third.prompt.includes("New rule: no walls of text"), "changed rules are re-sent once");
    const bee = o.calls.find((c) => c.providerId === "claude");
    assert.match(bee.prompt, /## User rules \(follow them/); assert.ok(bee.prompt.includes("PREFER SHORT BULLET POINTS"));
    await o.orch.handleMessage(tid, "fourth question");
    const fourth = o.calls.filter((c) => c.providerId === "fable" && !isReview(c))[3];
    assert.ok(!ctxPart(fourth.prompt).includes("New rule"), "unchanged again: not re-sent");
  });

  test("review: 5 bees x 99 KB output -> capped digest (<= 12 KB of results), resumed delta, exactly one sign-off", async () => {
    const bees = [1, 2, 3, 4, 5].map((i) => ({ name: `Bee ${i}`, task: `Task ${i}`, taskType: "fix", provider: "claude" }));
    const o = makeOrch({ respond: (c) => {
      if (c.providerId !== "fable") return ok(`START-${c.prompt.match(/Task \d/)[0]}\n${"log line\n".repeat(11_000)}SUMMARY: all green`);
      return ok(isReview(c) ? plan("Done: 5 fixes verified.", [{ task: "more", taskType: "fix" }]) : plan("dispatching", bees), { sessionId: SID(41) });
    } });
    const tid = o.thread();
    await o.orch.handleMessage(tid, "fix all five");
    const reviews = o.calls.filter(isReview);
    assert.equal(reviews.length, 1, "one sign-off per batch");
    const rv = reviews[0];
    assert.equal(rv.resume, SID(41), "the review resumes the Queen's session");
    const results = rv.prompt.slice(rv.prompt.indexOf("## Worker results"), rv.prompt.indexOf("This is your ONE sign-off turn"));
    assert.ok(results.length <= REVIEW_TOTAL_CHARS + 1500, `results bundle ${results.length} chars`);
    assert.ok(REVIEW_WORKER_CHARS <= 3000);
    for (let i = 1; i <= 5; i++) { assert.ok(results.includes(`START-Task ${i}`), `head of bee ${i}`); }
    assert.equal((results.match(/SUMMARY: all green/g) || []).length, 5, "the tail (summary) of every bee is kept");
    assert.match(results, /chars omitted - full output on worker record w_/);
    assert.ok(Buffer.byteLength(ctxPart(rv.prompt)) <= 1200, "resumed delta header, not the full frame");
    assert.ok(!rv.prompt.includes("## Delegation rules"));
    assert.match(rv.prompt, /Any DISPATCH_PLAN here is NOT started automatically/);
    assert.equal(o.calls.filter((c) => c.providerId !== "fable").length, 5, "the review's follow-up plan never auto-runs");
    const last = o.store.getMessages(tid).filter((m) => m.role === "queen").at(-1);
    assert.equal(last.meta.review, true); assert.equal(last.meta.suggestedOnly, true);
    const w = o.store.state.workers.find((x) => x.task === "Task 1");
    assert.ok(w.output.length > 90_000, "the full output stays on the worker record");
    const res = [{ item: { task: "x" }, workerId: "w_x", ok: true, text: "y" }];
    res.reviewStarted = true;
    assert.equal((await o.orch.finish(tid, null, res, "x", "ctx")).reason, "already_reviewed", "a batch is never reviewed twice");
  });
});

describe("v1.2.15 inline permission requests", { timeout: 60_000 }, () => {
  test("PERMISSION_REQUESTS parsing: known kinds only, sanitised, deduped, capped; never part of the reply", () => {
    assert.deepEqual(PERMISSION_KINDS, ["web_search", "folder_access", "switch_protocol", "shell_run"]);
    assert.match(QUEEN_FORMAT, /PERMISSION_REQUESTS:/); assert.match(QUEEN_FORMAT, /short, direct and scannable/); assert.match(QUEEN_FORMAT, /plain-English bullets/);
    const p = parseQueenOutput(`${plan("I need the web.")}\n\nPERMISSION_REQUESTS:\n\`\`\`json\n[{"kind":"web_search","label":"Search the web","detail":"Latest release notes"},{"kind":"web_search"},{"kind":"rm_rf","label":"x"},{"kind":"folder_access","path":"relative/dir"},{"kind":"folder_access","path":"C:\\\\data\\\\..\\\\secret"},{"kind":"folder_access","label":"Logs","path":"C:\\\\logs"},{"kind":"shell_run"},{"kind":"switch_protocol"}]\n\`\`\``);
    assert.equal(p.reply, "I need the web.");
    assert.deepEqual(p.permissionRequests.map((r) => r.kind), ["web_search", "folder_access", "shell_run"], "invalid dropped, deduped, max 3");
    assert.equal(p.permissionRequests[1].path, path.normalize("C:\\logs"));
    assert.deepEqual(cleanPermissionRequests(null), []);
    assert.deepEqual(parseQueenOutput(plan("x")).permissionRequests, []);
  });

  test("web search needed while off -> card; Allow once retries the request with web on; a second answer is refused", async () => {
    const o = makeOrch({ respond: (c) => ok(plan(c.web ? "Found it online." : "I can't browse the web right now."), { sessionId: SID(50) }) });
    const tid = o.thread();
    o.store.addMessage(tid, { role: "user", text: "search the web for the latest release" });
    await o.orch.handleMessage(tid, "search the web for the latest release");
    const card = o.store.getMessages(tid).find((m) => m.meta?.permission);
    assert.deepEqual([card.role, card.meta.permission.kind, card.meta.permission.status], ["system", "web_search", "pending"]);
    assert.equal(o.calls[0].web, false);
    const r = await o.orch.respondPermission(tid, card.id, "once");
    assert.deepEqual([r.status, r.scope, r.retried], ["allowed", "once", true]);
    await waitFor(() => o.store.getMessages(tid).some((m) => m.text === "Found it online."), { what: "retried answer" });
    assert.equal(o.calls.at(-1).web, true, "the retry runs with web access");
    assert.equal(o.store.getThread(tid).permissionGrants, undefined, "once = this request only");
    await assert.rejects(o.orch.respondPermission(tid, card.id, "always"), /already allowed/);
    await assert.rejects(o.orch.respondPermission(tid, card.id, "bogus"), /once, always or deny/);
    await waitFor(() => !o.orch.isThreadBusy(tid));
  });

  test("Always allow keeps web on for the thread; Deny changes nothing", async () => {
    const o = makeOrch({ respond: (c) => ok(plan(c.web ? "web ok" : "Web search is off for this message.")) });
    const tid = o.thread();
    await o.orch.handleMessage(tid, "look it up online please");
    const card = o.store.getMessages(tid).find((m) => m.meta?.permission);
    await o.orch.respondPermission(tid, card.id, "always");
    assert.equal(o.store.getThread(tid).permissionGrants.webSearch, true);
    await waitFor(() => !o.orch.isThreadBusy(tid) && o.store.getMessages(tid).some((m) => m.text === "web ok"));
    await o.orch.handleMessage(tid, "another question");
    assert.equal(o.calls.at(-1).web, true, "later messages in this chat get web access");
    const o2 = makeOrch({ respond: () => ok(plan("Web search is off for this message.")) });
    const t2 = o2.thread();
    await o2.orch.handleMessage(t2, "search the web for it");
    const c2 = o2.store.getMessages(t2).find((m) => m.meta?.permission);
    const before = o2.calls.length;
    assert.equal((await o2.orch.respondPermission(t2, c2.id, "deny")).status, "denied");
    assert.equal(o2.calls.length, before, "deny never retries");
    assert.equal(o2.store.getMessages(t2).find((m) => m.id === c2.id).meta.permission.status, "denied");
  });

  test("END NOW blocked a plan -> switch_protocol card; allowing switches to Normal and retries (bees start)", async () => {
    const o = makeOrch({ protocol: "end_now", respond: (c) => (c.providerId === "fable" ? ok(isReview(c) ? plan("reviewed") : plan("fixing", [{ task: "Fix it", taskType: "fix", provider: "claude" }])) : ok("fixed")) });
    const tid = o.thread();
    await o.orch.handleMessage(tid, "fix the bug");
    const card = o.store.getMessages(tid).find((m) => m.meta?.permission);
    assert.equal(card.meta.permission.kind, "switch_protocol");
    assert.equal(o.calls.filter((c) => c.providerId === "claude").length, 0);
    await o.orch.respondPermission(tid, card.id, "always");
    assert.equal(o.store.getProtocol(), "normal");
    await waitFor(() => o.calls.some((c) => c.providerId === "claude"), { what: "bee started after the switch" });
    await waitFor(() => !o.orch.isThreadBusy(tid));
  });

  test("a folder outside the project -> folder_access card; Allow once adds it read-only to the Queen's next run", async () => {
    const outside = outsideRoot();
    const o = makeOrch({ respond: () => ok(plan("ok")) });
    const tid = o.thread();
    await o.orch.handleMessage(tid, `please read the logs in ${outside}`);
    const card = o.store.getMessages(tid).find((m) => m.meta?.permission);
    assert.equal(card.meta.permission.kind, "folder_access"); assert.equal(card.meta.permission.path, path.normalize(outside));
    await o.orch.respondPermission(tid, card.id, "once");
    await waitFor(() => o.calls.length === 2, { what: "retry" });
    assert.deepEqual(o.calls[1].addDirs, [path.normalize(outside)]);
    assert.equal(o.calls[1].readOnly, true, "granted folders only ever reach read-only runs");
    await waitFor(() => !o.orch.isThreadBusy(tid));
    await o.orch.handleMessage(tid, `again: ${outside}`);
    assert.equal(o.store.getMessages(tid).filter((m) => m.meta?.permission).length, 1, "an allowed folder is not asked for again");
    const missing = makeOrch({ respond: () => ok(plan("ok")) });
    const t2 = missing.thread();
    await missing.orch.handleMessage(t2, `read ${path.join(outside, "does-not-exist-dir", "x")}`);
    assert.equal(missing.store.getMessages(t2).filter((m) => m.meta?.permission).length, 0, "only existing folders");
  });

  test("Read-Only chat with a plan -> shell_run card; allowing switches to Request Review (plans still need approval)", async () => {
    const o = makeOrch({ respond: () => ok(plan("I'd edit two files", [{ task: "Edit", taskType: "fix", provider: "claude" }])) });
    const tid = o.thread();
    o.store.setPermission(tid, "readonly");
    await o.orch.handleMessage(tid, "change the header");
    const card = o.store.getMessages(tid).find((m) => m.meta?.permission);
    assert.equal(card.meta.permission.kind, "shell_run");
    await o.orch.respondPermission(tid, card.id, "always");
    assert.equal(o.store.getThread(tid).permissionMode, "review");
    await waitFor(() => o.store.getThread(tid).pendingApproval, { what: "plan waits for approval" });
    assert.equal(o.calls.filter((c) => c.providerId === "claude").length, 0, "no bee ran without approval");
  });

  test("card UI: pending buttons, escaped text, resolved state, live meta update", () => {
    const m = { id: "msg_1", role: "system", text: "Permission needed", meta: { permission: { id: "perm_1", kind: "folder_access", label: "Read <logs>", detail: "outside & far", path: "C:\\logs", status: "pending" } } };
    const h = permissionCardHtml(m, 4);
    assert.match(h, /class="perm-card"/); assert.match(h, /data-mi="4"/);
    for (const d of ["once", "always", "deny"]) assert.match(h, new RegExp(`data-perm-msg="msg_1" data-perm-decision="${d}"`));
    assert.match(h, /Read &lt;logs&gt;/); assert.match(h, /outside &amp; far/); assert.doesNotMatch(h, /<logs>/);
    assert.doesNotMatch(permissionCardHtml({ ...m, meta: { permission: { ...m.meta.permission, kind: "switch_protocol" } } }, 0), /data-perm-decision="once"/, "protocol: one Enable button");
    const done = permissionCardHtml({ ...m, meta: { permission: { ...m.meta.permission, status: "allowed", scope: "always" } } });
    assert.match(done, /Allowed for good/); assert.doesNotMatch(done, /<button/);
    assert.equal(permissionCardHtml({ id: "x", role: "system", meta: {} }), "");
    const msgs = { t1: [{ id: "msg_1", threadId: "t1", meta: { permission: { status: "pending" } } }] };
    assert.equal(applyMessageMeta(msgs, { id: "msg_1", threadId: "t1", meta: { permission: { status: "denied" } } }), true);
    assert.equal(msgs.t1[0].meta.permission.status, "denied");
    assert.equal(applyMessageMeta(msgs, { id: "nope", threadId: "t1", meta: {} }), false);
    const app = read("web", "app.js");
    assert.match(app, /e\.target\.closest\("\[data-perm-decision\]"\)/);
    assert.match(app, /api\("\/api\/permissions\/respond", \{ threadId: S\.threadId, messageId: permBtn\.dataset\.permMsg, decision: permBtn\.dataset\.permDecision \}\)/);
    assert.match(app, /on\("message_meta", /);
    assert.match(app, /m\.role === "system" && m\.meta\?\.permission\) \{\n\s+html\.push\(permissionCardHtml\(m, mi\)\)/);
    assert.match(read("web", "styles.css"), /\.perm-card \{[^}]*border-radius: 10px/);
  });
});

// ================================================================ 3. Global User Rules (discovery, text, API)
function rulesHome() {
  const home = tmp("rhome"); const data = tmp("rdata"); const project = tmp("rproj");
  const w = (p, t) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, t); };
  w(path.join(home, ".gemini", "GEMINI.md"), "# Antigravity\n\nAlways use British spelling.\n\nShared paragraph about honesty.");
  w(path.join(home, ".claude", "CLAUDE.md"), "Explain risks before refactoring.\r\n\r\nShared paragraph about honesty.");
  w(path.join(home, ".codex", "AGENTS.md"), "Codex: keep diffs small.");
  w(path.join(project, "AGENTS.md"), "Project: run the tests before you finish.");
  w(path.join(project, "CLAUDE.md"), "Project: no new dependencies.");
  return { home, data, project };
}

describe("v1.2.15 Global User Rules", { timeout: 60_000 }, () => {
  test("discoverRules: rules.md first, then Antigravity, Claude Code, Codex, project files", () => {
    const { home, data, project } = rulesHome();
    writeGlobalRules(data, "# My Hivemind rules\n\nShort replies only.");
    const rules = discoverRules({ homeDir: home, dataDir: data, projectPath: project });
    assert.deepEqual(rules.map((r) => r.id), ["hmd:rules.md", "user:GEMINI.md", "user:CLAUDE.md", "user:AGENTS.md", "project:AGENTS.md", "project:CLAUDE.md"]);
    assert.deepEqual(rules.map((r) => r.label).slice(0, 4), ["Hivemind Desktop Global Rules", "Antigravity Global Rules", "Claude Code Global Rules", "Codex Global Rules"]);
    const off = discoverRules({ homeDir: home, dataDir: data, projectPath: project, extensions: { disabledRules: ["user:AGENTS.md"] } });
    assert.equal(off.find((r) => r.id === "user:AGENTS.md").enabled, false);
    const t = loadRulesText(off);
    assert.ok(t.text.indexOf("Short replies only") < t.text.indexOf("British spelling"), "priority order");
    assert.equal((t.text.match(/Shared paragraph about honesty/g) || []).length, 1, "deduplicated");
    assert.doesNotMatch(t.text, /keep diffs small/, "disabled file left out");
    assert.match(t.text, /Project: no new dependencies/); assert.match(t.hash, /^[0-9a-f]{16}$/);
    assert.equal(loadRulesText(off).hash, t.hash, "stable hash");
    assert.doesNotMatch(t.text, /\r/);
  });

  test("loadRulesText caps the total (v2.4.2: ~32 KB) and marks truncation explicitly", () => {
    const d = tmp("cap");
    fs.writeFileSync(path.join(d, "rules.md"), Array.from({ length: 900 }, (_, i) => `Rule number ${i} says something unique.`).join("\n\n"));
    const t = loadRulesText(discoverRules({ homeDir: tmp("emptyhome"), dataDir: d }));
    assert.ok(t.text.length <= RULES_TEXT_CAP, `${t.text.length}`); assert.equal(t.truncated, true); assert.match(t.text, /…\[rules truncated: [\d,]+ chars omitted from rules\.md\]$/);
    assert.deepEqual(loadRulesText([]), { text: "", hash: null, files: [], truncated: false, omitted: [] });
  });

  test("buildRulesImport merges GEMINI.md + CLAUDE.md + AGENTS.md once (read-only); importing again adds nothing", () => {
    const { home } = rulesHome();
    const snap = () => ["GEMINI.md", "CLAUDE.md", "AGENTS.md"].map((f, i) => fs.readFileSync(path.join(home, [".gemini", ".claude", ".codex"][i], f), "utf8"));
    const before = snap();
    const r = buildRulesImport({ homeDir: home, current: "" });
    assert.match(r.text, /## Imported from Antigravity Global Rules/); assert.match(r.text, /Explain risks before refactoring\./); assert.match(r.text, /Codex: keep diffs small/);
    assert.equal((r.text.match(/Shared paragraph about honesty/g) || []).length, 1);
    assert.equal(buildRulesImport({ homeDir: home, current: r.text }).added, 0);
    assert.deepEqual(snap(), before, "source files are never modified");
    assert.match(buildRulesImport({ homeDir: home, current: "", sources: ["claude-code"] }).text, /^## Imported from Claude Code Global Rules/);
  });

  test("API: GET / PUT /api/rules/global + POST /api/rules/import (token-protected, atomic write); the Queen gets the text", async () => {
    const { home, data } = rulesHome();
    const TOKEN = "v1215-rules-token";
    const calls = [];
    const app = await startServer({
      port: 0, dataDir: data, swarmStatePath: path.join(data, "board.json"), homeDir: home, accessToken: TOKEN, startScheduler: false, liveSyncOptions: false,
      telemetryPaths: Object.fromEntries(["claudeRl", "fableRl", "codexRl", "codexSessions", "ownClaudeRl", "ownFableRl"].map((k) => [k, path.join(data, "no-telemetry", k)])),
      guardOptions: { launchStaggerMs: 0 }, discover: async () => ({ clis: {}, local: {}, providers: PROVIDERS() }), agyRunner: async () => ({ ok: false, providers: {}, buckets: {} }),
      hardwareOptions: { probe: async () => ({}), freemem: () => 32 * 1024 ** 3, gpuLiveProbe: async () => null },
      runners: { startRun: (o) => { calls.push(o); return { runId: `r${calls.length}`, pid: 1, promise: Promise.resolve(ok(plan("ok"))) }; }, stopRun: async () => ({ ok: true }), killAll: async () => [] },
    });
    try {
      const req = async (method, url, body, token = TOKEN) => { const r = await fetch(app.url + url, { method, headers: { ...(token ? { "x-hivemind-token": token } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }); return { status: r.status, body: await r.json() }; };
      assert.equal((await req("GET", "/api/rules/global", undefined, null)).status, 401);
      assert.equal((await req("PUT", "/api/rules/global", { text: "x" }, "wrong")).status, 401);
      assert.equal((await req("POST", "/api/rules/import", {}, null)).status, 401);
      assert.equal((await req("POST", "/api/permissions/respond", { threadId: "a", messageId: "b", decision: "once" }, null)).status, 401);
      let g = await req("GET", "/api/rules/global");
      assert.equal(g.status, 200); assert.equal(g.body.text, ""); assert.equal(g.body.path, path.join(data, "rules.md"));
      assert.deepEqual(g.body.sources.map((s) => [s.source, s.exists]), [["antigravity", true], ["claude-code", true], ["codex", true]]);
      const put = await req("PUT", "/api/rules/global", { text: "# Mine\r\n\r\nBe brief." });
      assert.equal(put.status, 200); assert.equal(fs.readFileSync(path.join(data, "rules.md"), "utf8"), "# Mine\n\nBe brief.\n", "LF, trailing newline");
      assert.ok(!fs.readdirSync(data).some((f) => f.startsWith("rules.md.tmp-")), "atomic write leaves no temp file");
      assert.equal((await req("PUT", "/api/rules/global", { text: 42 })).status, 400);
      assert.equal((await req("PUT", "/api/rules/global", { text: "x".repeat(70 * 1024) })).status, 413);
      assert.equal((await req("POST", "/api/rules/import", { sources: ["evil"] })).status, 400);
      const dry = await req("POST", "/api/rules/import", { dryRun: true });
      assert.equal(dry.body.dryRun, true); assert.equal(readGlobalRules(data), "# Mine\n\nBe brief.\n", "dry run writes nothing");
      const imp = await req("POST", "/api/rules/import", {});
      assert.equal(imp.status, 200); assert.ok(imp.body.added >= 4);
      assert.match(readGlobalRules(data), /^# Mine\n\nBe brief\.\n\n## Imported from Antigravity Global Rules/);
      assert.equal((await req("POST", "/api/rules/import", {})).body.added, 0, "idempotent");
      g = await req("GET", "/api/rules/global");
      assert.equal(g.body.active.files[0].label, "Hivemind Desktop Global Rules");
      const th = (await req("POST", "/api/threads", { title: "rules" })).body;
      await req("POST", `/api/threads/${th.id}/message`, { text: "hello" });
      await waitFor(() => calls.length >= 1, { what: "Queen run" });
      assert.match(calls[0].prompt, /## User rules \(follow strictly/); assert.match(calls[0].prompt, /Be brief\./); assert.match(calls[0].prompt, /Explain risks before refactoring\./);
      await waitFor(() => !app.orchestrator.isThreadBusy(th.id));
      const bad = await req("POST", "/api/permissions/respond", { threadId: th.id, messageId: "msg_none", decision: "once" });
      assert.equal(bad.status, 404);
      assert.equal((await req("POST", "/api/permissions/respond", { threadId: th.id })).status, 400);
    } finally { await app.close(); }
  });

  test("UI: Settings › User Rules (textarea, Save, one-click import)", () => {
    const sm = read("web", "settings_modal.js");
    assert.match(sm, /\["rules", "User Rules"\]/);
    assert.match(sm, /data-rules-ta/); assert.match(sm, /Import from Antigravity \/ Claude \/ Codex/);
    assert.match(sm, /apiPut\("\/api\/rules\/global", \{ text: ta\.value \}\)/);
    assert.match(sm, /api\("\/api\/rules\/import", \{ sources: \["antigravity", "claude-code", "codex"\] \}\)/);
    assert.match(read("web", "api.js"), /export async function apiPut\(path, body\)/);
  });
});

// ================================================================ 5. Windows taskbar / Alt+Tab
describe("v1.2.15 taskbar + Alt+Tab safeguard (src-tauri/src/lib.rs)", () => {
  const LIB = read("src-tauri", "src", "lib.rs").replace(/\r\n/g, "\n");
  const fnBody = (name) => { const s = LIB.indexOf(`fn ${name}(`); assert.ok(s >= 0, name); return LIB.slice(s, LIB.indexOf("\n}\n", s) + 2); };
  test("WS_EX_APPWINDOW set, WS_EX_TOOLWINDOW cleared, frame refreshed; set_skip_taskbar(false)", () => {
    const style = fnBody("ensure_app_window_style");
    assert.match(style, /GetWindowLongPtrW\(hwnd, GWL_EXSTYLE\)/);
    assert.match(style, /\(ex \| WS_EX_APPWINDOW\.0 as isize\) & !\(WS_EX_TOOLWINDOW\.0 as isize\)/);
    assert.match(style, /SetWindowLongPtrW\(hwnd, GWL_EXSTYLE, want\)/);
    assert.match(style, /SetWindowPos\(hwnd, None, 0, 0, 0, 0, SWP_NOMOVE \| SWP_NOSIZE \| SWP_NOZORDER \| SWP_FRAMECHANGED/);
    const ens = fnBody("ensure_taskbar_presence");
    assert.match(ens, /main\.set_skip_taskbar\(false\)/); assert.match(ens, /ensure_app_window_style\(hwnd\)/);
  });
  test("applied after the uncloak, on tray restore and on a single-instance restore", () => {
    const fin = fnBody("finish_reveal");
    assert.ok(fin.indexOf("ensure_taskbar_presence(&main)") > fin.indexOf("set_cloak(&main, false)"), "right after the uncloak");
    const show = fnBody("show_main");
    assert.ok(show.indexOf("ensure_taskbar_presence(&main)") > show.indexOf("main.show()"));
    assert.match(fnBody("surface_running_instance"), /ensure_app_window_style\(hwnd\);/);
    assert.match(read("src-tauri", "Cargo.toml"), /"Win32_UI_WindowsAndMessaging"/);
  });
});

// ================================================================ 6. release hygiene
const textFiles = () => {
  let list = [];
  try { list = execFileSync("git", ["ls-files", "-co", "--exclude-standard"], { cwd: ROOT, encoding: "utf8", windowsHide: true }).split("\n").filter(Boolean); } catch { list = []; }
  return list.filter((f) => !/^(?:dist|src-tauri\/target)\//.test(f) && /\.(?:mjs|js|json|md|css|html|rs|toml|nsh|txt|py|yml|yaml)$/i.test(f) && fs.existsSync(path.join(ROOT, f)));
};

describe("v1.2.15 release hygiene", () => {
  test("version synced everywhere + CHANGELOG entry + suite wired into npm test + zero npm dependencies", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
    assert.match(pkg.scripts.test, /tests\/v1215_rules_sync_gates\.test\.mjs/);
    assert.match(JSON.parse(read("src-tauri", "tauri.conf.json")).version, /^\d+\.\d+\.\d+$/);
    assert.match(read("src-tauri", "Cargo.toml"), /^version = "\d+\.\d+\.\d+"$/m);
    assert.match(read("src-tauri", "Cargo.lock"), /name = "hivemind-desktop"\r?\nversion = "\d+\.\d+\.\d+"/);
    const cl = read("CHANGELOG.md");
    assert.match(cl, /^## v1\.2\.15/m); assert.ok(cl.indexOf("## v1.2.15") < cl.indexOf("## v1.2.14"));
    for (const s of ["Live Folder Sync", "queen-clean-v4.bak", "User Rules", "Permission cards", "taskbar"]) assert.ok(cl.slice(0, cl.indexOf("## v1.2.14")).includes(s), s);
    assert.match(read("README.md"), /CHANGELOG\.md/);
    assert.deepEqual(Object.keys(pkg.dependencies || {}), []); assert.deepEqual(Object.keys(pkg.devDependencies || {}), []);
  });

  test("privacy: zero personal names, handles or user paths in any repo file", () => {
    const files = textFiles();
    assert.ok(files.length > 100, `${files.length} files scanned`);
    // built from parts so this file never contains the strings it looks for
    const bad = [new RegExp(`\\b${"R"}${"ob"}\\b`), new RegExp(`${"2"}${"cord"}`, "i"), new RegExp(`${"ar"}${"jay"}`, "i"), new RegExp(`[\\\\/]Users[\\\\/]${"r"}${"ob"}\\b`, "i"), new RegExp(`AppData[\\\\/]Roaming[\\\\/]Hivemind[^\\n]{0,4}[\\\\/]rules\\.md`, "i")];
    // AGENTS.md is the owner's own file. Only its two known, already public phrases are let through: any other mention still fails.
    const owner = `${"R"}${"ob"}`;
    const ownerPhrases = [`once ${owner} locks in a UI choice`, `tell ${owner} in one line`];
    const hits = [];
    for (const f of files) {
      const raw = fs.readFileSync(path.join(ROOT, f), "utf8");
      const t = f === "server/updater.mjs" ? raw.replaceAll(DEFAULT_REPO, "your-org/Hivemind-Desktop")
        // v2.11.0 (MED-03): the public sign-in file must name this repo's own GitHub Pages address, nothing else is let through
        : f === "docs/oauth/higgsfield-client-metadata.json" ? raw.replaceAll(DEFAULT_REPO, "your-org/Hivemind-Desktop").replaceAll(`${DEFAULT_REPO.split("/")[0].toLowerCase()}.github.io`, "your-org.github.io")
        : f === "AGENTS.md" ? ownerPhrases.reduce((s, p) => s.replace(p, ""), raw) : raw;
      for (const re of bad) if (re.test(t)) hits.push(`${f} ~ ${re}`);
    }
    assert.deepEqual(hits, []);
  });

  test("zero horizontal scrollbars (overflow-x: auto | scroll) in any stylesheet or inline style", () => {
    for (const f of textFiles().filter((x) => /^web\/.*\.(?:css|js|html)$/.test(x))) assert.doesNotMatch(read(f), /overflow-x\s*:\s*(?:auto|scroll)\b/, f);
  });

  test("LF line endings in every file v1.2.15 touched", () => {
    for (const f of ["server/chat_import.mjs", "server/live_sync.mjs", "server/state_store.mjs", "server/orchestrator.mjs", "server/extensions.mjs", "server/index.mjs", "server/scheduler.mjs", "server/telemetry.mjs", "server/runners.mjs",
      "web/app.js", "web/render_utils.js", "web/settings_modal.js", "web/api.js", "web/styles.css", "src-tauri/src/lib.rs", "CHANGELOG.md", "README.md", "docs/TUTORIAL.md", "package.json", "tests/v1215_rules_sync_gates.test.mjs"]) {
      assert.ok(!read(f).includes("\r\n"), `${f} uses LF`);
    }
  });
});

// ================================================================ Queen Bee review fixes (v1.2.15 hardening)
describe("v1.2.15 hardening: folder_access paths", () => {
  const home = os.homedir();
  const dataDir = path.join(ROOT, ".tmp", "hmd-data-dir-fixture");
  test("roots, UNC / device / drive-relative / ADS paths, system + credential folders, home and dataDir are rejected", () => {
    const bad = [
      "C:\\", "C:/", "/", "S:\\", "\\\\host\\share", "//host/share", "\\\\?\\C:\\work", "\\\\.\\PhysicalDrive0", "C:work", "C:\\work\\file.txt:secret",
      "C:\\work\\..\\Windows", "C:\\work\0bad", "C:\\Windows", "c:\\windows\\system32", "C:\\Windows\\System32", "C:\\Windows.\\Temp", "C:\\Program Files\\App",
      "C:\\Program Files (x86)", "C:\\ProgramData\\x", "C:\\PROGRA~1\\App", "C:\\work\\nul", "~/.ssh", "~",
      path.join(home, ".ssh"), path.join(home, ".aws", "x"), path.join(home, ".gnupg"), path.join(home, ".kube"), path.join(home, "AppData", "Roaming"),
      home, path.dirname(home), dataDir, path.join(dataDir, "attachments"), "relative/dir", 42, null,
    ];
    for (const p of bad) assert.equal(cleanPermissionPath(p, { dataDir }), null, `rejected: ${String(p)}`);
    assert.equal(cleanPermissionPath(path.dirname(dataDir), { dataDir }), null, "a parent of dataDir");
    assert.equal(cleanPermissionPath("C:\\logs"), path.normalize("C:\\logs"));
    assert.equal(cleanPermissionPath("C:\\code\\Windows-app"), path.normalize("C:\\code\\Windows-app"), "only whole folder names match");
    assert.equal(cleanPermissionPath(path.join(home, "projects", "demo")), path.join(home, "projects", "demo"), "a folder inside home is fine");
    // the same validator runs on the Queen's PERMISSION_REQUESTS and on respond
    assert.deepEqual(cleanPermissionRequests([{ kind: "folder_access", path: "C:\\" }, { kind: "folder_access", path: "\\\\host\\share" }, { kind: "folder_access", path: path.join(dataDir, "x") }], { dataDir }), []);
  });

  test("respondPermission re-validates the stored path (a card saved before the fix can never open C:\\Windows\\System32)", async () => {
    const o = makeOrch({ respond: () => ok(plan("ok")) });
    const tid = o.thread();
    for (const bad of ["C:\\Windows\\System32", o.store.dataDir, path.join(home, ".ssh")]) {
      const msg = o.store.addMessage(tid, { role: "system", text: "Permission needed", meta: { permission: { id: "perm_x", kind: "folder_access", label: "x", path: bad, status: "pending" } } });
      await assert.rejects(o.orch.respondPermission(tid, msg.id, "always"), /cannot be shared/);
    }
    assert.deepEqual(o.store.getThread(tid).allowedFolders || [], []);
    o.store.updateThread(tid, { allowedFolders: ["C:\\Windows", o.store.dataDir] });
    assert.deepEqual(o.orch.grantedFolders(tid), [], "stale unsafe grants are never passed to a run");
  });

  test("v1.3.8: attached images under <dataDir>/attachments automatically grant ONLY the attachments subfolder via addDirs (fixes agy/Neon ReadFile permission denied)", async () => {
    const o = makeOrch({ respond: () => ok(plan("saw screenshot")) });
    const tid = o.thread();
    const attDir = path.join(o.store.dataDir, "attachments");
    fs.mkdirSync(attDir, { recursive: true });
    const imgPath = path.join(attDir, "img_test_1.png");
    fs.writeFileSync(imgPath, Buffer.from([137, 80, 78, 71]));
    // Turn 1: prompt has no attachment -> attachments dir is NOT added
    await o.orch.handleMessage(tid, "plain text question");
    assert.deepEqual(o.calls[0].addDirs, [], "no attachments -> addDirs stays empty");
    // Turn 2: prompt references an image in <dataDir>/attachments -> ONLY attachments subfolder is passed (never <dataDir> itself)
    await o.orch.handleMessage(tid, `look at this\n\nAttached image file(s):\n- ${imgPath}`);
    assert.deepEqual(o.calls[1].addDirs, [attDir], "attachments subfolder granted for ReadFile");
    assert.ok(!o.calls[1].addDirs.includes(o.store.dataDir), "parent dataDir is NEVER granted");
  });
});

describe("v1.2.15 hardening: fresh Queen review sessions stay small", { timeout: 60_000 }, () => {
  test("a 90,000-char bee output -> fresh-session review prompt well under 25 KB; history never pastes raw bee output", async () => {
    const big = `BEE-HEAD\n${"x".repeat(90_000)}\nBEE-TAIL`;
    // no sessionId from the Queen -> every Queen run (incl. the review) is a FRESH session with the pasted history
    const o = makeOrch({ respond: (c) => (c.providerId === "fable" ? ok(isReview(c) ? plan("reviewed") : plan("go", [{ task: "Big task", taskType: "fix", provider: "claude" }])) : ok(big)) });
    const tid = o.thread();
    await o.orch.handleMessage(tid, "do the big task");
    const rv = o.calls.find(isReview);
    assert.equal(rv.resume, null, "fresh review session");
    assert.ok(Buffer.byteLength(rv.prompt) < 25_000, `review prompt is ${Buffer.byteLength(rv.prompt)} bytes`);
    assert.ok(rv.prompt.includes("BEE-HEAD") && rv.prompt.includes("BEE-TAIL"), "digest keeps head + tail");
    const hist = rv.prompt.slice(rv.prompt.indexOf("## Recent thread history"), rv.prompt.indexOf("## Original request"));
    assert.ok(!hist.includes("[worker]"), "this batch's own worker message is not in the history");
    // a later fresh turn: the earlier bee output in the history is clipped to HISTORY_WORKER_CHARS
    await o.orch.handleMessage(tid, "next question");
    const next = o.calls.filter((c) => c.providerId === "fable" && !isReview(c)).at(-1);
    const line = next.prompt.split("\n").find((l) => l.startsWith("[worker]"));
    assert.ok(line && line.length < HISTORY_WORKER_CHARS + 80, `worker history line is ${line?.length} chars`);
    assert.ok(Buffer.byteLength(next.prompt) < 25_000, `fresh turn prompt is ${Buffer.byteLength(next.prompt)} bytes`);
  });

  test("the whole worker-results bundle (headings + Task lines + digests) is <= REVIEW_TOTAL_CHARS", () => {
    const o = makeOrch({ respond: () => ok("x") });
    const results = Array.from({ length: 9 }, (_, i) => ({ workerId: `w_${i}`, name: `Bee ${i}`, providerId: "claude", ok: true, item: { task: `T${i} `.repeat(400), taskType: "fix" }, text: "y".repeat(99_000) }));
    const prompt = o.orch.reviewPrompt({ context: "ctx", userText: "u", results });
    const bundle = prompt.slice(prompt.indexOf("## Worker results"), prompt.indexOf("This is your ONE sign-off turn"));
    assert.ok(bundle.length <= REVIEW_TOTAL_CHARS + 2, `bundle ${bundle.length} chars`);
    for (let i = 0; i < 9; i++) assert.ok(bundle.includes(`Worker id: w_${i}`), `bee ${i} listed`);
  });

  test("rules hash is saved per CLI session only after the Queen run succeeded", async () => {
    let fail = true;
    const o = makeOrch({ respond: (c) => (c.providerId !== "fable" ? ok("bee") : (fail ? { ok: false, code: 1, text: "", steps: [], error: "boom" } : ok(plan("fine"), { sessionId: SID(60) }))) });
    const tid = o.thread();
    await o.orch.handleMessage(tid, "first");
    assert.equal(o.store.getThread(tid).queenCtxHash, undefined, "a failed run never marks the rules as sent");
    fail = false;
    await o.orch.handleMessage(tid, "second");
    const h = o.store.getThread(tid).queenCtxHash;
    assert.equal(h.session, SID(60)); assert.ok(h.rules);
    await o.orch.handleMessage(tid, "third");
    const third = o.calls.filter((c) => c.providerId === "fable").at(-1);
    assert.equal(third.resume, SID(60)); assert.ok(!ctxPart(third.prompt).includes("PREFER SHORT BULLET POINTS"), "same session: rules not re-sent");
  });
});

describe("v1.2.15 hardening: precise, turn-aware importQueenCleanV4", () => {
  const PARTIAL = "REPLY_TO_USER:\nLooking into the parser now…";
  const QUOTED = "Hivemind's Queen answers in sections. For example:\n\nREPLY_TO_USER:\nhello\n\nDISPATCH_PLAN:\n[]\n\nThat is the format.";
  const st = () => ({
    version: 1, importSchema: 3,
    threads: [{ id: "t_native", title: "n", createdAt: 1, updatedAt: 1 }, { id: "t_imp", title: "i", importedFrom: "claude", importedKey: `claude:${SID(70)}`, createdAt: 1, updatedAt: 1 }],
    messages: {
      t_native: [
        { id: "n1", role: "user", text: `${HMD_QUEEN_CONTEXT_HEAD}\nI pasted this frame myself to ask about it`, meta: {} },
        { id: "n2", role: "assistant", text: RAW_REPLY, meta: {} },
      ],
      t_imp: [
        { id: "i1", role: "user", text: "how does Hivemind format replies?", meta: { imported: true } },
        { id: "i2", role: "assistant", text: QUOTED, meta: { imported: true } },
        { id: "i3", role: "user", text: BIG_CONTEXT, meta: { imported: true } },
        { id: "i4", role: "assistant", text: PARTIAL, meta: { imported: true } },
        { id: "i5", role: "assistant", text: "(stopped)", meta: { imported: true } },
        { id: "i6", role: "user", text: "thanks, next question", meta: { imported: true } },
        { id: "i7", role: "assistant", text: "REPLY_TO_USER: is only a word here", meta: { imported: true } },
      ],
    },
  });
  test("native (non-imported) user messages are never removed", () => {
    const s = st(); migrateQueenCleanV4(s, { now: 1 });
    assert.deepEqual(s.messages.t_native.map((m) => m.id), ["n1", "n2"]);
  });
  test("chats that quote REPLY_TO_USER: / DISPATCH_PLAN: mid-message are kept", () => {
    assert.equal(isHivemindProtocolReply(QUOTED), false);
    assert.equal(isHivemindProtocolReply(RAW_REPLY), true);
    assert.equal(isHivemindProtocolReply(`\uFEFF  ${RAW_REPLY}`), true);
    const s = st(); migrateQueenCleanV4(s, { now: 1 });
    assert.ok(s.messages.t_imp.some((m) => m.id === "i2"));
  });
  test("a leaked internal prompt takes its partial / stopped replies with it, up to the next real user message", () => {
    const s = st();
    assert.equal(countQueenLeaks(s), 3);
    const r = migrateQueenCleanV4(s, { now: 1 });
    assert.equal(r.removedMessages, 3);
    assert.deepEqual(s.messages.t_imp.map((m) => m.id), ["i1", "i2", "i6", "i7"]);
  });
});

describe("v1.2.15 hardening: rule paragraphs dedupe only across files", () => {
  test("--- dividers, code fences and in-file repeats survive; a paragraph repeated in a later file is dropped", () => {
    const d = tmp("rules-dedupe");
    const a = path.join(d, "a.md"); const b = path.join(d, "b.md");
    fs.writeFileSync(a, "# A\n\nRule one.\n\n---\n\nRule two.\n\n---\n\n```\n\ncode\n\n```\n\nRule one.");
    fs.writeFileSync(b, "# B\n\n---\n\nRule one.\n\nRule three.");
    const r = loadRulesText([{ id: "a", label: "A", path: a, bytes: 10 }, { id: "b", label: "B", path: b, bytes: 10 }]);
    const [ta, tb] = r.text.split("### B");
    assert.equal((ta.match(/^---$/gm) || []).length, 2, "both dividers of file A kept");
    assert.equal((ta.match(/^```$/gm) || []).length, 2, "both fences kept");
    assert.equal((ta.match(/Rule one\./g) || []).length, 2, "an in-file repeat is kept");
    assert.ok(!tb.includes("Rule one."), "cross-file duplicate dropped"); assert.ok(tb.includes("Rule three.") && /^---$/m.test(tb));
  });
});
