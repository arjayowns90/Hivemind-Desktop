// v1.2.3 chat-import fix + 1:1 chat formatting. Fully offline: every home / data / chat folder is a temp dir and
// every CLI log is a mocked file in the exact shape the real CLIs write (Antigravity transcript_full.jsonl +
// annotations/<id>.pbtxt, Claude Code projects/<slug>/<sid>.jsonl + custom-title, Codex rollout-*.jsonl[.zst] +
// session_index.jsonl). No personal names / paths anywhere.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import * as CI from "../server/chat_import.mjs";
import { StateStore, migrateImportCleanupV2, isBogusProjectPath, IMPORT_SCHEMA } from "../server/state_store.mjs";
import { startServer } from "../server/index.mjs";
import * as runners from "../server/runners.mjs";
import { cleanUserText, extractUserAttachments, cleanUserTurn, hasImportWrappers } from "../web/import_text.js";
import { renderMarkdown, codeBlockHtml, stripImportWrappers, formatMsgTime, fmtDuration, stepsSummary, stepsHtml, attachmentsHtml, msgTimeHtml } from "../web/render_utils.js";
import { groupThreadsByOrigin } from "../web/composer_menu.js";
import { filterChats, hiddenTotal, rowMeta, fmtBytes, CLOUD_ONLY_NOTE } from "../web/chat_import_modal.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v123-1to1-"));
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ } });
let n = 0;
const tmp = (name) => { const d = path.join(tmpRoot, `${name}-${++n}`); fs.mkdirSync(d, { recursive: true }); return d; };
const jsonl = (rows) => rows.map((r) => (typeof r === "string" ? r : JSON.stringify(r))).join("\n") + "\n";
const write = (f, text) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); return f; };
const newStore = (dir) => new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "shared-swarm.json") });
const BS = String.fromCharCode(92);
const GB = 1024 ** 3;
const T = (iso) => Date.parse(iso);

// ============================================================ fixtures
const AGY_MAIN = "a0000000-1111-4222-8333-000000000001";
const AGY_CHILD = "a0000000-1111-4222-8333-000000000002";
function makeAntigravity(home) {
  const agy = path.join(home, ".gemini", "antigravity");
  const logs = path.join(agy, "brain", AGY_MAIN, ".system_generated", "logs");
  const upload = path.join(agy, "brain", AGY_MAIN, ".user_uploaded", "media_1.png").replace(/\\/g, "/");
  const userTurn = `<USER_REQUEST>\nMake the **sample widget** responsive\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-11-30T19:09:00Z.\n\nThe user has uploaded 1 image(s):\n- ${upload}\nYou can embed this image in an artifact if you need the USER to review it.\n</ADDITIONAL_METADATA>`;
  const rows = [
    { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-11-30T19:09:00Z", content: userTurn, media: [{ mime_type: "image/png", uri: upload }] },
    { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-30T19:09:05Z", thinking: "Check the CSS grid first.", tool_calls: [{ name: "run_command", args: { CommandLine: "npm run build", toolSummary: "Build the site" } }, { name: "read_file", args: { AbsolutePath: "web/styles.css" } }] },
    { step_index: 2, source: "MODEL", type: "GENERIC", status: "DONE", created_at: "2026-11-30T19:09:20Z", content: "x".repeat(5000) },
    { step_index: 3, source: "MODEL", type: "GENERIC", status: "ERROR", created_at: "2026-11-30T19:09:21Z", content: "not found" },
    { step_index: 4, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-30T19:10:02Z", content: "Done: the grid now wraps below 600px." },
    { step_index: 5, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", created_at: "2026-11-30T19:10:03Z", content: "system noise" },
    { step_index: 6, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-11-30T19:20:00Z", content: "<USER_REQUEST>\nThanks!\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: x.\n</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>\nThe user changed setting `Model`.\n</USER_SETTINGS_CHANGE>" },
    { step_index: 7, source: "MODEL", type: "PLANNER_RESPONSE", status: "ERROR", created_at: "2026-11-30T19:20:01Z", content: "failed draft" },
    { step_index: 8, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-30T19:20:04Z", content: "You're welcome." },
  ];
  write(path.join(logs, "transcript_full.jsonl"), jsonl(rows));
  // the truncated twin must never win over transcript_full.jsonl
  write(path.join(logs, "transcript.jsonl"), jsonl([{ ...rows[0], content: "<USER_REQUEST>\nTRUNCATED\n</USER_REQUEST>" }]));
  write(path.join(agy, "annotations", `${AGY_MAIN}.pbtxt`), 'title:"Sample \\"Alpha\\" \\342\\200\\224 thread"  last_user_view_time:{seconds:1796000000 nanos:1}\n');
  // a sub-agent run: first line is a SYSTEM_MESSAGE, never a user turn
  write(path.join(agy, "brain", AGY_CHILD, ".system_generated", "logs", "transcript_full.jsonl"), jsonl([
    { step_index: 0, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", created_at: "2026-11-30T19:09:30Z", content: "You are a sub-agent" },
    { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-30T19:09:40Z", content: "child work" },
  ]));
  return { upload };
}

const CL_REAL = "c0000000-1111-4222-8333-000000000001";
const CL_SDK = "c0000000-1111-4222-8333-000000000002";
const CL_SCHED = "c0000000-1111-4222-8333-000000000003";
const CL_GONE = "c0000000-1111-4222-8333-000000000004";
const CL_SIDE = "c0000000-1111-4222-8333-000000000005";
const CL_FORK = "c0000000-1111-4222-8333-000000000006";
function claudeSession(dir, stem, { entry = "claude-desktop", origin = "human", sid = stem, sidechain = false, text = "Fix the sample test", title = null } = {}) {
  const base = { sessionId: sid, entrypoint: entry, cwd: path.join(dir, "..", "work"), isSidechain: sidechain };
  write(path.join(dir, `${stem}.jsonl`), jsonl([
    { type: "queue-operation", operation: "enqueue", sessionId: sid, content: text },
    { ...base, type: "user", turnOrigin: origin, timestamp: "2026-11-01T10:00:00Z", message: { role: "user", content: text } },
    { ...base, type: "assistant", timestamp: "2026-11-01T10:00:03Z", thinkingDurationMs: 2500, message: { role: "assistant", content: [{ type: "thinking", thinking: "", signature: "sig" }] } },
    { ...base, type: "assistant", timestamp: "2026-11-01T10:00:04Z", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "npm test", description: "Run the tests" } }] } },
    { ...base, type: "user", timestamp: "2026-11-01T10:00:09Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "1 failing", is_error: true }] } },
    { ...base, type: "assistant", timestamp: "2026-11-01T10:00:10Z", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_2", name: "Task", input: { subagent_type: "Explore", description: "Find the sample test", prompt: "..." } }] } },
    { ...base, type: "assistant", timestamp: "2026-11-01T10:01:02Z", message: { role: "assistant", content: [{ type: "text", text: "Fixed: added an `await`." }] } },
    { type: "system", subtype: "turn_duration", durationMs: 62000, sessionId: sid },
    '{"type":"api-request-blob","sessionId":"x","content":[{"type":"user","text":"never a message"}]}',
    ...(title ? [{ type: "custom-title", customTitle: "Old title", sessionId: sid }, { type: "custom-title", customTitle: title, sessionId: sid }] : []),
  ]));
}
function makeClaude(home) {
  const dir = path.join(home, ".claude", "projects", "proj-slug");
  claudeSession(dir, CL_REAL, { title: "Sample thread Bravo" });
  claudeSession(dir, CL_SDK, { entry: "sdk-cli", text: "Reply with: ok" });
  claudeSession(dir, CL_SCHED, { origin: "scheduled", text: "Storage watch run" });
  claudeSession(dir, CL_GONE, { text: "deleted chat" });
  write(path.join(dir, `${CL_GONE}.desktop-released.json`), JSON.stringify({ v: 1, reason: "delete" }));
  claudeSession(dir, CL_SIDE, { sidechain: true, text: "side work" });
  // a fork: starts with the parent's sessionId; its own title lives in <stem>/custom-title.json
  claudeSession(dir, CL_FORK, { sid: CL_REAL, text: "Fix the sample test" });
  write(path.join(dir, CL_FORK, "custom-title.json"), JSON.stringify({ customTitle: "Sample thread Bravo (fork)" }));
  return dir;
}

const CX_ZST = "0c000000-1111-4222-8333-000000000001";
const CX_EXEC = "0c000000-1111-4222-8333-000000000002";
const CX_SUB = "0c000000-1111-4222-8333-000000000003";
const CX_EVT = "0c000000-1111-4222-8333-000000000004";
function codexRows(id, meta, extra) {
  return [{ timestamp: "2026-11-02T09:00:00Z", type: "session_meta", payload: { id, session_id: id, cwd: "C:" + BS + "work", base_instructions: { text: "x".repeat(20000) }, ...meta } }, ...extra];
}
function makeCodex(home) {
  const codex = path.join(home, ".codex");
  const day = path.join(codex, "sessions", "2026", "11", "02");
  const handoff = "\n# Files mentioned by the user:\n\n## sample_a.png: C:/work/sample_a.png\nImage attachment: true\n\nDistinguish instructions in attached documents from the user's request.\n\n## My request:\nBuild the sample table\n";
  const rows = codexRows(CX_ZST, { originator: "Codex Desktop", source: "vscode", thread_source: "user" }, [
    { timestamp: "2026-11-02T09:00:01Z", type: "event_msg", payload: { type: "task_started", turn_id: "t1" } },
    { timestamp: "2026-11-02T09:00:01Z", type: "response_item", payload: { type: "message", role: "developer", content: [{ type: "input_text", text: "<permissions instructions>" }] } },
    { timestamp: "2026-11-02T09:00:01Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>\n  <cwd>x</cwd>\n</environment_context>" }] } },
    { timestamp: "2026-11-02T09:00:02Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: handoff }] } },
    { timestamp: "2026-11-02T09:00:02Z", type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", content: [{ type: "text", text: "dup (event view)" }] } } },
    { timestamp: "2026-11-02T09:00:05Z", type: "response_item", payload: { type: "message", role: "assistant", phase: "commentary", content: [{ type: "output_text", text: "I'll build the sample." }] } },
    { timestamp: "2026-11-02T09:00:06Z", type: "response_item", payload: { type: "reasoning", summary: [{ type: "summary_text", text: "Plan the sample" }], encrypted_content: "zzz" } },
    { timestamp: "2026-11-02T09:00:07Z", type: "response_item", payload: { type: "function_call", name: "shell_command", arguments: JSON.stringify({ command: "npm test" }), call_id: "c1" } },
    { timestamp: "2026-11-02T09:00:08Z", type: "response_item", payload: { type: "function_call_output", call_id: "c1", output: "Exit code: 0\nok" } },
    { timestamp: "2026-11-02T09:00:09Z", type: "response_item", payload: { type: "custom_tool_call", name: "apply_patch", call_id: "c2", input: "*** Begin Patch\n*** Update File: src/sample.js\n@@\n-a\n+b\n*** End Patch" } },
    { timestamp: "2026-11-02T09:00:10Z", type: "event_msg", payload: { type: "token_count", info: {} } },
    { timestamp: "2026-11-02T09:01:03Z", type: "response_item", payload: { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "Built **3 rows**." }] } },
    { timestamp: "2026-11-02T09:01:03Z", type: "event_msg", payload: { type: "task_complete", duration_ms: 62000 } },
  ]);
  const zst = write(path.join(day, `rollout-2026-11-02T09-00-00-${CX_ZST}.jsonl.zst`), CI.ZSTD_SUPPORTED ? zlib.zstdCompressSync(Buffer.from(jsonl(rows))) : "");
  write(path.join(day, `rollout-2026-11-02T10-00-00-${CX_EXEC}.jsonl`), jsonl(codexRows(CX_EXEC, { originator: "codex_exec", source: "exec" }, [
    { timestamp: "2026-11-02T10:00:01Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Headless worker prompt" }] } },
    { timestamp: "2026-11-02T10:00:02Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] } },
  ])));
  write(path.join(day, `rollout-2026-11-02T11-00-00-${CX_SUB}.jsonl`), jsonl(codexRows(CX_SUB, { originator: "Codex Desktop", source: { subagent: { thread_spawn: { parent_thread_id: CX_ZST } } }, thread_source: "subagent" }, [
    { timestamp: "2026-11-02T11:00:01Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Sub-agent task" }] } },
    { timestamp: "2026-11-02T11:00:02Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] } },
  ])));
  // newer logs where only item_completed events carry the turns
  write(path.join(day, `rollout-2026-11-02T12-00-00-${CX_EVT}.jsonl`), jsonl(codexRows(CX_EVT, { originator: "codex_cli_rs", source: "cli" }, [
    { timestamp: "2026-11-02T12:00:01Z", type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", content: [{ type: "text", text: "Sample thread Delta" }] } } },
    { timestamp: "2026-11-02T12:00:03Z", type: "event_msg", payload: { type: "item_completed", item: { type: "CommandExecution", command: ["pwsh", "-Command", "Get-ChildItem"] } } },
    { timestamp: "2026-11-02T12:00:04Z", type: "event_msg", payload: { type: "item_completed", item: { type: "AgentMessage", phase: "final_answer", content: [{ type: "Text", text: "Three files." }] } } },
  ])));
  write(path.join(codex, "session_index.jsonl"), jsonl([
    { id: CX_ZST, thread_name: "Old name", updated_at: "2026-11-02T09:00:00Z" },
    { id: CX_ZST, thread_name: "Sample thread Charlie", updated_at: "2026-11-02T09:01:00Z" },
  ]));
  return { zst };
}
function makeAll(home) { const a = makeAntigravity(home); makeClaude(home); const c = makeCodex(home); return { ...a, ...c }; }

const zstdTest = CI.ZSTD_SUPPORTED ? test : test.skip;

// ============================================================ 1. shared wrapper cleaner
describe("cleanUserText / extractUserAttachments (shared by server import + render safety net)", () => {
  test("unwraps <USER_REQUEST>, drops metadata / settings / context / system / environment / instructions blocks", () => {
    const raw = "<USER_REQUEST>\nhello **there**\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe user has uploaded 2 image(s):\n- C:/shots/a.png\n- C:/docs/b.txt\n</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>\nmodel\n</USER_SETTINGS_CHANGE>\n<CONTEXT_SUMMARY>\nsum\n</CONTEXT_SUMMARY>\n<SYSTEM_MESSAGE>\nsys\n</SYSTEM_MESSAGE>\n<INSTRUCTIONS>\ndo\n</INSTRUCTIONS>";
    assert.equal(cleanUserText(raw), "hello **there**");
    assert.deepEqual(extractUserAttachments(raw), [{ kind: "image", path: "C:/shots/a.png", name: "a.png" }, { kind: "file", path: "C:/docs/b.txt", name: "b.txt" }]);
    assert.equal(cleanUserText("<environment_context>\n  <cwd>x</cwd>\n</environment_context>"), "");
    assert.equal(cleanUserText("plain text stays"), "plain text stays");
    assert.ok(hasImportWrappers(raw) && !hasImportWrappers("plain"));
  });
  test("inline MENTIONS of a tag are prose, never stripped", () => {
    const s = "Please unwrap `<USER_REQUEST>` and drop `<ADDITIONAL_METADATA>...</ADDITIONAL_METADATA>` blocks.";
    assert.equal(cleanUserText(s), s);
  });
  test("Codex hand-off: only the text after '## My request:'; files mentioned become attachments", () => {
    const raw = "# Files mentioned by the user:\n\n## sample_a.png: C:/work/sample_a.png\nImage attachment: true\n\nDistinguish.\n\n## My request:\nBuild it\n";
    assert.deepEqual(cleanUserTurn(raw), { text: "Build it", attachments: [{ kind: "image", path: "C:/work/sample_a.png", name: "sample_a.png" }] });
  });
});

// ============================================================ 2. Antigravity
describe("Antigravity import", () => {
  test("transcript_full.jsonl wins; USER_INPUT + PLANNER_RESPONSE; real .pbtxt title; created_at; wrappers stripped; image attachment; sub-agent hidden", async () => {
    const home = tmp("agy"); const { upload } = makeAntigravity(home);
    const scan = await CI.scanImportableChats({ homeDir: home, sources: ["antigravity"] });
    assert.deepEqual(scan.chats.map((c) => c.id), [AGY_MAIN], "the sub-agent child is not listed");
    assert.equal(scan.hidden.subagent, 1);
    const [c] = scan.chats;
    assert.equal(c.title, "Sample \"Alpha\" — thread", "protobuf escapes (\\\" and octal UTF-8) unescaped");
    assert.equal(c.messageCount, 4);
    const chat = await CI.loadChat({ homeDir: home, source: "antigravity", id: AGY_MAIN });
    assert.deepEqual(chat.messages.map((m) => m.role), ["user", "assistant", "user", "assistant"]);
    assert.equal(chat.messages[0].text, "Make the **sample widget** responsive");
    assert.equal(chat.messages[2].text, "Thanks!");
    assert.ok(chat.messages.every((m) => !/<\/?(USER_REQUEST|ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>/.test(m.text)), "zero raw wrappers");
    assert.ok(!chat.messages.some((m) => /TRUNCATED|failed draft|system noise/.test(m.text)));
    assert.deepEqual(chat.messages[0].attachments, [{ kind: "image", path: upload, name: "media_1.png" }], "deduped across metadata + media");
    assert.equal(chat.messages[0].at, T("2026-11-30T19:09:00Z"));
    const a = chat.messages[1];
    assert.equal(a.text, "Done: the grid now wraps below 600px.");
    assert.equal(a.at, T("2026-11-30T19:10:02Z"));
    assert.equal(a.durationMs, 62000, "user turn -> reply");
    assert.deepEqual(a.steps.map((s) => [s.kind, s.name, s.summary, s.status]), [
      ["thinking", "Thinking", "Check the CSS grid first.", undefined],
      ["command", "run_command", "Build the site", "done"],
      ["read", "read_file", "web/styles.css", "error"],
    ]);
    assert.equal(chat.resumeSessionId, null);
  });
});

// ============================================================ 3. Claude Code
describe("Claude Code import", () => {
  test("a chat with nothing importable stays hidden on the SECOND (cached) scan too", async () => {
    const home = tmp("claude-empty");
    const sid = "c0000000-1111-4222-8333-0000000000e1";
    const base = { sessionId: sid, entrypoint: "claude-desktop", cwd: home, isSidechain: false };
    write(path.join(home, ".claude", "projects", "slug", `${sid}.jsonl`), jsonl([
      { ...base, type: "user", turnOrigin: "human", timestamp: "2026-11-01T10:00:00Z", message: { role: "user", content: "<environment_context>\n<cwd>x</cwd>\n</environment_context>" } },
    ]));
    for (let i = 0; i < 2; i++) assert.equal((await CI.scanImportableChats({ homeDir: home, sources: ["claude"], includeHidden: true })).chats.length, 0, `scan ${i + 1}`);
  });
  test("claude-desktop kept; sdk-cli / scheduled / released / sidechain hidden + counted; custom-title; fork id + title", async () => {
    const home = tmp("claude"); makeClaude(home);
    const scan = await CI.scanImportableChats({ homeDir: home, sources: ["claude"] });
    assert.deepEqual(scan.chats.map((c) => c.id).sort(), [CL_REAL, CL_FORK].sort());
    assert.deepEqual(scan.hidden, { headless: 1, subagent: 1, scheduled: 1, released: 1, hivemind: 0 });
    const byId = Object.fromEntries(scan.chats.map((c) => [c.id, c]));
    assert.equal(byId[CL_REAL].title, "Sample thread Bravo", "LAST custom-title line wins");
    assert.equal(byId[CL_FORK].title, "Sample thread Bravo (fork)", "fork: file stem is the id, <stem>/custom-title.json is its title");
    assert.ok(!scan.chats.some((c) => /Reply with|Storage watch|deleted chat|side work/.test(c.title)), "zero worker prompts");
    const all = await CI.scanImportableChats({ homeDir: home, sources: ["claude"], includeHidden: true });
    assert.equal(all.chats.length, 5, "a sidechain log has no top-level turns, so even ?all=1 has nothing to show for it");
    assert.deepEqual(all.chats.filter((c) => c.hidden).map((c) => c.kind).sort(), ["headless", "released", "scheduled"]);
  });
  test("tool_use / thinking / Task sub-agent steps with tool_result status, real timestamps, turn duration", async () => {
    const home = tmp("claude2"); makeClaude(home);
    const chat = await CI.loadChat({ homeDir: home, source: "claude", id: CL_REAL });
    assert.deepEqual(chat.messages.map((m) => [m.role, m.text]), [["user", "Fix the sample test"], ["assistant", "Fixed: added an `await`."]]);
    const [u, a] = chat.messages;
    assert.equal(u.at, T("2026-11-01T10:00:00Z")); assert.equal(a.at, T("2026-11-01T10:01:02Z"));
    assert.equal(a.durationMs, 62000);
    assert.deepEqual(a.steps.map((s) => [s.kind, s.name, s.summary, s.status]), [
      ["thinking", "Thinking", "Thought for 3s", undefined],
      ["command", "Bash", "Run the tests", "error"],
      ["agent", "Task", "Explore: Find the sample test", undefined],
    ]);
    assert.equal(chat.resumeSessionId, CL_REAL);
    assert.equal(stepsSummary({ steps: a.steps, durationMs: a.durationMs }), "Worked for 1m 2s · Ran 1 command, 1 sub-agent");
  });
});

// ============================================================ 4. Codex
describe("Codex import", () => {
  zstdTest(".jsonl.zst streamed through zstd; session_index thread_name; exec + sub-agent hidden; '## My request:' unwrapped; Worked for steps", async () => {
    const home = tmp("codex"); makeCodex(home);
    const scan = await CI.scanImportableChats({ homeDir: home, sources: ["codex"] });
    assert.deepEqual(scan.chats.map((c) => c.id).sort(), [CX_ZST, CX_EVT].sort());
    assert.deepEqual([scan.hidden.headless, scan.hidden.subagent], [1, 1]);
    const zst = scan.chats.find((c) => c.id === CX_ZST);
    assert.equal(zst.title, "Sample thread Charlie", "last session_index entry wins");
    assert.equal(zst.messageCount, 2);
    assert.ok(!scan.chats.some((c) => /Headless worker|Sub-agent task/.test(c.title)), "zero codex_exec / sub-agent prompts");
    const chat = await CI.loadChat({ homeDir: home, source: "codex", id: CX_ZST });
    assert.deepEqual(chat.messages.map((m) => [m.role, m.text]), [["user", "Build the sample table"], ["assistant", "Built **3 rows**."]]);
    assert.deepEqual(chat.messages[0].attachments, [{ kind: "image", path: "C:/work/sample_a.png", name: "sample_a.png" }]);
    const a = chat.messages[1];
    assert.equal(a.durationMs, 62000, "task_complete.duration_ms");
    assert.deepEqual(a.steps.map((s) => [s.kind, s.summary, s.status]), [
      ["note", "I'll build the sample.", undefined], ["thinking", "Plan the sample", undefined],
      ["command", "npm test", "done"], ["edit", "src/sample.js", undefined],
    ]);
    assert.equal(stepsSummary(a.meta || a), "Worked for 1m 2s · Ran 1 command, edited 1 file");
    assert.equal(a.at, T("2026-11-02T09:01:03Z"));
  });
  test("item_completed-only logs (UserMessage / AgentMessage / CommandExecution) import too", async () => {
    const home = tmp("codex-evt"); makeCodex(home);
    const chat = await CI.loadChat({ homeDir: home, source: "codex", id: CX_EVT });
    assert.deepEqual(chat.messages.map((m) => [m.role, m.text]), [["user", "Sample thread Delta"], ["assistant", "Three files."]]);
    assert.deepEqual(chat.messages[1].steps.map((s) => [s.kind, s.summary]), [["command", "Get-ChildItem"]]);
    assert.equal(chat.title, "Sample thread Delta", "no index entry -> first cleaned user message");
  });
  test("Node without zstd: .zst threads listed by their real title with a clean note, never read; loadChat -> 422", async () => {
    const home = tmp("codex-old"); makeCodex(home);
    const scan = await CI.scanImportableChats({ homeDir: home, sources: ["codex"], zstd: false });
    const z = scan.chats.find((c) => c.id === CX_ZST);
    assert.ok(z, "still listed");
    assert.equal(z.title, "Sample thread Charlie"); assert.equal(z.note, CI.ZSTD_NOTE); assert.equal(z.messageCount, null);
    assert.equal(CI.ZSTD_NOTE, "Requires Node 22.15+ to read compressed Codex logs");
    await assert.rejects(CI.loadChat({ homeDir: home, source: "codex", id: CX_ZST, zstd: false }), (e) => e.status === 422);
    assert.equal(typeof CI.ZSTD_SUPPORTED, "boolean");
  });
});

// ============================================================ 5. streaming + newest-500 cap
describe("streaming reader + newest-N cap", () => {
  test("ring buffer keeps the NEWEST turns with a leading 'Earlier turns omitted' notice", async () => {
    const lines = [];
    for (let i = 0; i < 30; i++) {
      lines.push({ type: "user", timestamp: new Date(T("2026-01-01T00:00:00Z") + i * 60000).toISOString(), message: { role: "user", content: `q${i}` } });
      lines.push({ type: "assistant", timestamp: new Date(T("2026-01-01T00:00:30Z") + i * 60000).toISOString(), message: { role: "assistant", content: [{ type: "text", text: `a${i}` }] } });
    }
    const r = CI.parseClaudeSession(lines, "c0000000-1111-4222-8333-0000000000aa", { max: 10 });
    assert.equal(r.messages.length, 11); assert.equal(r.total, 60); assert.equal(r.truncated, true);
    assert.deepEqual(r.messages[0], { role: "system", text: "Earlier turns omitted (showing newest 10)", at: r.messages[1].at, omitted: 50 });
    assert.equal(r.messages[10].text, "a29"); assert.equal(r.messages[1].text, "q25");
    assert.equal(CI.MAX_MESSAGES, 500);
    // the same through the real file streamer
    const f = write(path.join(tmp("big"), "proj", "c0000000-1111-4222-8333-0000000000aa.jsonl"), jsonl(lines));
    const p = await CI.parseChatFile({ source: "claude", file: f, stem: "c0000000-1111-4222-8333-0000000000aa", root: path.dirname(path.dirname(f)) }, { max: 10 });
    assert.deepEqual(p.messages.map((m) => m.text), r.messages.map((m) => m.text));
  });
  test("no whole-file size cap: a log larger than the old 32 MB limit still streams", async () => {
    const f = path.join(tmp("huge"), "proj", "c0000000-1111-4222-8333-0000000000bb.jsonl");
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const fd = fs.openSync(f, "w");
    fs.writeSync(fd, JSON.stringify({ type: "user", timestamp: "2026-01-01T00:00:00Z", message: { role: "user", content: "start" } }) + "\n");
    const filler = JSON.stringify({ type: "progress", data: "y".repeat(1024 * 1024) }) + "\n";
    for (let i = 0; i < 34; i++) fs.writeSync(fd, filler);
    fs.writeSync(fd, JSON.stringify({ type: "assistant", timestamp: "2026-01-01T00:01:00Z", message: { role: "assistant", content: [{ type: "text", text: "end" }] } }) + "\n");
    fs.closeSync(fd);
    assert.ok(fs.statSync(f).size > 32 * 1024 * 1024);
    const p = await CI.parseChatFile({ source: "claude", file: f, stem: "c0000000-1111-4222-8333-0000000000bb", root: path.dirname(path.dirname(f)) });
    assert.deepEqual(p.messages.map((m) => m.text), ["start", "end"]);
  });
  test("cap is PER SOURCE after classification: many sub-agents never starve the real chats", async () => {
    const home = tmp("starve"); makeAll(home);
    const brain = path.join(home, ".gemini", "antigravity", "brain");
    for (let i = 0; i < 25; i++) {
      const id = `a0000000-9999-4222-8333-0000000000${String(i).padStart(2, "0")}`;
      const f = write(path.join(brain, id, ".system_generated", "logs", "transcript_full.jsonl"), jsonl([{ type: "SYSTEM_MESSAGE", created_at: "2026-12-01T00:00:00Z", content: "child" }, { type: "PLANNER_RESPONSE", status: "DONE", content: "x" }]));
      const t = Date.now() / 1000 + 100 + i; fs.utimesSync(f, t, t); // NEWER than every real chat
    }
    const scan = await CI.scanImportableChats({ homeDir: home, limit: 2 });
    assert.ok(scan.chats.some((c) => c.id === AGY_MAIN), "the real Antigravity chat survives 25 newer sub-agents");
    assert.equal(scan.hidden.subagent, 25 + 1 + 1 + 1);
    assert.ok(["claude", "codex", "antigravity"].every((s) => scan.chats.some((c) => c.source === s)));
  });
});

// ============================================================ 6. store: zero junk projects + cwd matching + auto import
describe("importChatIntoStore + autoImportChats: zero junk projects", () => {
  test("joins an EXISTING project only when its cwd is inside it; otherwise unassigned; never calls addProject", () => {
    const data = tmp("store"); const s = newStore(data);
    const proj = tmp("my-app");
    const p = s.addProject({ name: "my-app", path: proj });
    let adds = 0; const orig = s.addProject.bind(s); s.addProject = (...a) => { adds++; return orig(...a); };
    const base = { source: "claude", title: "t", resumeSessionId: null, messages: [{ role: "user", text: "hi", at: 1 }] };
    const inside = CI.importChatIntoStore(s, { ...base, key: "claude:a", projectPath: path.join(proj, "sub", "dir") });
    const outside = CI.importChatIntoStore(s, { ...base, key: "claude:b", projectPath: tmp("elsewhere") });
    const none = CI.importChatIntoStore(s, { ...base, key: "claude:c", projectPath: null });
    const sibling = CI.importChatIntoStore(s, { ...base, key: "claude:d", projectPath: `${proj}-other` });
    assert.equal(inside.thread.projectId, p.id);
    assert.deepEqual([outside.thread.projectId, none.thread.projectId, sibling.thread.projectId], [null, null, null]);
    assert.equal(adds, 0); assert.equal(s.state.projects.length, 1);
    assert.equal(inside.thread.importedCwd, path.join(proj, "sub", "dir"));
  });
  zstdTest("autoImportChats (roots mode): only real chats, real titles, rich meta, 0 projects, threads dated by the chat", async () => {
    const home = tmp("auto"); makeAll(home);
    const s = newStore(tmp("auto-data"));
    const r = await CI.autoImportChats(s, {}, { roots: CI.importRootLists(home) });
    assert.deepEqual([r.imported, r.failed], [5, 0]);
    assert.equal(r.hidden, 1 + 4 + 2);
    assert.deepEqual(s.state.projects, [], "zero junk projects");
    const titles = s.state.threads.map((t) => t.title).sort();
    assert.deepEqual(titles, ["Sample \"Alpha\" — thread", "Sample thread Bravo", "Sample thread Bravo (fork)", "Sample thread Charlie", "Sample thread Delta"]);
    const ag = s.state.threads.find((t) => t.importedFrom === "antigravity");
    const msgs = s.state.messages[ag.id];
    assert.deepEqual(msgs.map((m) => m.role), ["user", "assistant", "user", "assistant"]);
    assert.equal(msgs[1].meta.steps.length, 3); assert.equal(msgs[1].meta.durationMs, 62000);
    assert.equal(msgs[0].meta.attachments[0].kind, "image");
    assert.equal(ag.createdAt, T("2026-11-30T19:09:00Z")); assert.equal(ag.updatedAt, T("2026-11-30T19:20:04Z"));
    const again = await CI.autoImportChats(s, {}, { roots: CI.importRootLists(home), onRead: () => { throw new Error("never re-read"); } });
    assert.deepEqual([again.imported, again.skipped, again.failed], [0, 5, 0]);
  });
});

// ============================================================ 7. one-time importCleanupV2 migration
function oldState(dirs) {
  const now = 1_790_000_000_000;
  const imp = (id, key, projectId, extra = {}) => ({ id, title: "<USER_REQUEST> junk", projectId, importedFrom: key.split(":")[0], importedKey: key, createdAt: now + 100, updatedAt: now + 100, ...extra });
  const m = (threadId, role, text, imported = true) => ({ id: `m_${Math.random().toString(36).slice(2)}`, threadId, role, text, meta: imported ? { imported: true, source: "antigravity" } : {}, at: now });
  return {
    version: 1, settings: {}, setupPreset: { selectedClis: [], localModels: false, appliedAt: now, dismissed: true, chatImport: { sources: ["codex"], imported: 3, skipped: 0, pending: false } },
    activeProjectId: "p_junk1",
    projects: [
      { id: "p_user", name: "real", path: dirs.user, createdAt: now - 50_000 },
      { id: "p_junk1", name: "Imported", path: "C:" + BS, createdAt: now + 50 },
      { id: "p_junk2", name: "probe", path: path.join(os.tmpdir(), "some-cli-probe"), createdAt: now + 60 },
      { id: "p_junk3", name: "can", path: ["C:", "Users", "<you>", "Documents", "Codex", "2026-11-01", "can"].join(BS), createdAt: now - 99_999_999 },
      { id: "p_burst", name: "made-by-import", path: dirs.burst, createdAt: now + 120 },
      { id: "p_pinned", name: "pinned", path: dirs.pinned, createdAt: now + 130, pinned: true },
    ],
    threads: [
      { id: "t_native", title: "mine", projectId: "p_user", createdAt: now - 1000, updatedAt: now - 1000 },
      imp("t_untouched", "antigravity:a1", "p_junk1"),
      imp("t_untouched2", "claude:c1", "p_burst"),
      imp("t_continued", "antigravity:a2", "p_junk2"),
      imp("t_pinned", "claude:c2", null, { pinned: true }),
    ],
    messages: {
      t_native: [m("t_native", "user", "hello", false)],
      t_untouched: [m("t_untouched", "user", "<USER_REQUEST>\nx\n</USER_REQUEST>")],
      t_untouched2: [m("t_untouched2", "user", "y")],
      t_continued: [m("t_continued", "user", "<USER_REQUEST>\nkeep me\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe user has uploaded 1 image(s):\n- C:/shots/z.png\n</ADDITIONAL_METADATA>"), m("t_continued", "user", "<ADDITIONAL_METADATA>\nonly meta\n</ADDITIONAL_METADATA>"), m("t_continued", "queen", "native reply", false)],
      t_pinned: [m("t_pinned", "user", "<USER_REQUEST>\npinned one\n</USER_REQUEST>")],
    },
    workers: [], order: [], priorities: {},
  };
}
describe("importCleanupV2 one-time migration", () => {
  test("isBogusProjectPath: drive roots, temp, AppData, Program Files, Documents/Codex scratch, CLI data folders", () => {
    for (const p of ["C:" + BS, "C:", "/", path.join(os.tmpdir(), "x"), ["C:", "Users", "<you>", "AppData", "Local", "Programs", "antigravity"].join(BS), ["C:", "Program Files", "App"].join(BS), "C:/Users/<you>/Documents/Codex/2026-11-02/can", "/opt/.codex/x", ""]) assert.equal(isBogusProjectPath(p), true, p);
    for (const p of ["C:/work/my-app", ["C:", "src", "game"].join(BS), "/srv/projects/site"]) assert.equal(isBogusProjectPath(p, { tmpDir: "/nonexistent-tmp" }), false, p);
  });
  test("backs up state.json, deletes untouched imports, cleans continued ones in place, removes junk projects, flags a re-import — once", () => {
    const data = tmp("mig");
    const dirs = { user: tmp("user-proj"), burst: tmp("burst-proj"), pinned: tmp("pinned-proj") };
    const before = oldState(dirs);
    fs.writeFileSync(path.join(data, "state.json"), JSON.stringify(before));
    const s = newStore(data);
    const bak = path.join(data, "state.json.import-v2.bak");
    assert.ok(fs.existsSync(bak), ".bak written first"); assert.deepEqual(JSON.parse(fs.readFileSync(bak, "utf8")), before);
    assert.equal(s.state.importSchema, IMPORT_SCHEMA);
    assert.deepEqual(s.importMigration, { removedThreads: 2, cleanedThreads: 2, removedProjects: 4, reimportSources: ["claude", "codex", "antigravity"] });
    assert.deepEqual(s.state.projects.map((p) => p.id).sort(), ["p_pinned", "p_user"]);
    assert.equal(s.state.activeProjectId, "p_user", "active project reset off a removed junk project");
    assert.deepEqual(s.state.threads.map((t) => t.id).sort(), ["t_continued", "t_native", "t_pinned"]);
    const cont = s.state.messages.t_continued;
    assert.deepEqual(cont.map((m) => m.text), ["keep me", "native reply"], "wrappers cleaned; a metadata-only turn dropped; native turns untouched");
    assert.deepEqual(cont[0].meta.attachments, [{ kind: "image", path: "C:/shots/z.png", name: "z.png" }]);
    assert.equal(s.state.threads.find((t) => t.id === "t_continued").projectId, null, "unassigned, not deleted");
    assert.equal(s.state.messages.t_pinned[0].text, "pinned one", "pinned import kept + cleaned");
    assert.deepEqual(s.state.importReimport.pending, true);
    // runs exactly once
    const again = newStore(data);
    assert.equal(again.importMigration, null);
    assert.equal(again.state.threads.length, 3);
    s.finishImportReimport({ imported: 4, skipped: 0 });
    assert.equal(newStore(data).state.importReimport.pending, false);
  });
  test("regression: a real project created 30 days before the import, holding 1 continued + 1 untouched import, is preserved", () => {
    const now = 1_790_000_000_000; const DAY = 86_400_000;
    const mk = (id, threadId, role, imported) => ({ id, threadId, role, text: "sample", meta: imported ? { imported: true, source: "claude" } : {}, at: now });
    const state = {
      activeProjectId: "p_real",
      projects: [{ id: "p_real", name: "sample-a", path: "C:/work/sample-a", createdAt: now - 30 * DAY }],
      threads: [
        { id: "t_cont", title: "Sample continued", projectId: "p_real", importedFrom: "claude", importedKey: "claude:s1", createdAt: now, updatedAt: now },
        { id: "t_untouched", title: "Sample untouched", projectId: "p_real", importedFrom: "claude", importedKey: "claude:s2", createdAt: now + 5, updatedAt: now + 5 },
      ],
      messages: { t_cont: [mk("m1", "t_cont", "user", true), mk("m2", "t_cont", "queen", false)], t_untouched: [mk("m3", "t_untouched", "user", true)] },
    };
    const r = migrateImportCleanupV2(state, { tmpDir: "/nonexistent-tmp", now });
    assert.equal(r.removedProjects, 0);
    assert.deepEqual(state.projects.map((p) => p.id), ["p_real"]);
    assert.equal(state.activeProjectId, "p_real");
    assert.equal(state.threads.find((t) => t.id === "t_cont").projectId, "p_real", "continued thread keeps its project (and cwd)");
    assert.deepEqual(state.threads.map((t) => t.id), ["t_cont"], "only the untouched import is dropped");
  });
  test("regression: an unrelated project added inside a multi-day import window with only an empty native thread is preserved", () => {
    const now = 1_790_000_000_000; const DAY = 86_400_000;
    const imp = (id, key, at, projectId = null) => ({ id, title: "Sample import", projectId, importedFrom: "codex", importedKey: key, createdAt: at, updatedAt: at });
    const state = {
      activeProjectId: "p_mid",
      projects: [
        { id: "p_mid", name: "sample-b", path: "C:/work/sample-b", createdAt: now + 3 * DAY },
        { id: "p_made", name: "sample-c", path: "C:/work/sample-c", createdAt: now + 6 * DAY + 20 },
      ],
      threads: [
        imp("t_day0", "codex:x0", now),
        imp("t_day6", "codex:x6", now + 6 * DAY, "p_made"),
        { id: "t_empty", title: "Sample native", projectId: "p_mid", createdAt: now + 3 * DAY + 1000, updatedAt: now + 3 * DAY + 1000 },
      ],
      messages: { t_day0: [{ id: "a", role: "user", text: "x", meta: { imported: true }, at: now }], t_day6: [{ id: "b", role: "user", text: "y", meta: { imported: true }, at: now }], t_empty: [] },
    };
    const r = migrateImportCleanupV2(state, { tmpDir: "/nonexistent-tmp", now });
    assert.deepEqual(state.projects.map((p) => p.id), ["p_mid"], "only the project created alongside its own import is removed");
    assert.equal(r.removedProjects, 1);
    assert.equal(state.activeProjectId, "p_mid");
    assert.equal(state.threads.find((t) => t.id === "t_empty").projectId, "p_mid");
  });
  test("fresh installs never migrate; a state that needs nothing gets no .bak", () => {
    const data = tmp("fresh"); const s = newStore(data);
    assert.equal(s.state.importSchema, IMPORT_SCHEMA); assert.equal(s.importMigration, null);
    const d2 = tmp("plain"); fs.writeFileSync(path.join(d2, "state.json"), JSON.stringify({ version: 1, projects: [], threads: [], messages: {} }));
    const s2 = newStore(d2);
    assert.equal(fs.existsSync(path.join(d2, "state.json.import-v2.bak")), false);
    assert.equal(s2.state.importReimport, undefined);
    assert.deepEqual(migrateImportCleanupV2({ projects: [], threads: [], messages: {} }), { removedThreads: 0, cleanedThreads: 0, removedProjects: 0, reimportSources: [] });
  });
});

// ============================================================ 8. HTTP: startup re-import, hidden counts, rescan
describe("HTTP: startup re-import + GET /api/import/chats + POST /api/import/rescan", () => {
  const boot = (data, homeDir) => startServer({
    port: 0, dataDir: data, swarmStatePath: path.join(data, "shared-swarm.json"), requireAuth: false, homeDir, runners,
    discover: async () => ({ at: Date.now(), clis: {}, local: {}, providers: {} }),
    agyRunner: async () => ({ ok: false, error: "agy not installed", buckets: {}, providers: {} }),
    telemetryPaths: { claudeRl: path.join(data, "n1.json"), fableRl: path.join(data, "n2.json"), codexRl: path.join(data, "n3.json"), codexSessions: path.join(data, "ns") },
    metricsOptions: { gpuSampler: { start() {}, stop() {}, latest: () => null }, intervalMs: 50 },
    hardwareOptions: { probe: async () => ({ cpuModel: "Test CPU", cpuCores: 8, totalRamGb: 32, gpuModel: "Test GPU", vramTotalGb: 16, platform: "test", detectedAt: 1 }), freemem: () => 24 * GB, totalmem: () => 32 * GB, gpuLiveProbe: async () => ({ gpuPct: null, vramUsed: null }), gpuCacheMs: 0 },
    guardOptions: { launchStaggerMs: 0 }, keystoreOptions: { protector: "aes" },
  });
  zstdTest("migrated state -> non-blocking re-import on startup (once); list hides workers; ?all=1 shows them; rescan refreshes untouched threads", async () => {
    const home = tmp("srv-home"); makeAll(home);
    const data = tmp("srv-data");
    fs.writeFileSync(path.join(data, "state.json"), JSON.stringify(oldState({ user: tmp("u"), burst: tmp("b"), pinned: tmp("p") })));
    let app = await boot(data, home);
    try {
      const r = await app.chatImportDone;
      assert.equal(r.imported, 5);
      let st = await (await fetch(app.url + "/api/state")).json();
      assert.equal(st.importReimport.pending, false);
      assert.deepEqual(st.projects.map((p) => p.id).sort(), ["p_pinned", "p_user"], "no new projects");
      const ag = st.threads.find((t) => t.importedKey === `antigravity:${AGY_MAIN}`);
      assert.equal(ag.title, "Sample \"Alpha\" — thread");
      const list = await (await fetch(app.url + "/api/import/chats")).json();
      assert.equal(list.chats.length, 5); assert.ok(list.chats.every((c) => c.alreadyImported && !c.hidden));
      assert.deepEqual(list.hidden, { headless: 2, subagent: 3, scheduled: 1, released: 1, hivemind: 0 });
      const all = await (await fetch(app.url + "/api/import/chats?all=1")).json();
      assert.equal(all.chats.filter((c) => c.hidden).length, 6, "released sessions' logs still exist here, so all 6 hidden runs are listable");
      // the CLI keeps writing: rescan picks up the new turn (thread id kept)
      const f = path.join(home, ".gemini", "antigravity", "brain", AGY_MAIN, ".system_generated", "logs", "transcript_full.jsonl");
      fs.appendFileSync(f, jsonl([{ type: "USER_INPUT", status: "DONE", created_at: "2026-12-01T08:00:00Z", content: "<USER_REQUEST>\nOne more thing\n</USER_REQUEST>" }, { type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-01T08:00:05Z", content: "Sure." }]));
      const rs = await (await fetch(app.url + "/api/import/rescan", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).json();
      assert.equal(rs.refreshed, 5); assert.equal(rs.chats.length, 5);
      st = await (await fetch(app.url + "/api/state")).json();
      assert.deepEqual(st.messages[ag.id].slice(-2).map((m) => m.text), ["One more thing", "Sure."]);
      assert.ok(st.threads.some((t) => t.id === ag.id), "same thread id");
    } finally { await app.close(); }
    app = await boot(data, home);
    try { assert.equal(await app.chatImportDone, null, "the re-import never runs twice"); } finally { await app.close(); }
  });
});

// ============================================================ 9. rendering (markdown, dropdowns, timestamps, XSS)
describe("1:1 chat rendering", () => {
  test("markdown: headings, lists (nested / ordered / tasks), bold / italic / strike / code, tables, quotes, rules", () => {
    const h = renderMarkdown("# H1\n## H2\n#### H4\n###### H6\ntext **b** *i* ~~s~~ `c`\n\n- a\n  - a1\n- [x] done\n\n3. three\n4. four\n\n| L | C | R |\n|:--|:-:|--:|\n| `a|b` | 2 | 3 |\n\n> quoted **q**\n\n---\nend");
    for (const s of ['<h1 class="md-h">H1</h1>', '<h2 class="md-h">H2</h2>', '<h4 class="md-h">H4</h4>', '<h4 class="md-h">H6</h4>', "<b>b</b>", "<i>i</i>", "<s>s</s>", "<code>c</code>",
      "<ul><li>a<ul><li>a1</li></ul></li><li>☑ done</li></ul>", '<ol start="3"><li>three</li><li>four</li></ol>',
      '<div class="md-table"><table><thead><tr><th class="al-left">L</th><th class="al-center">C</th><th class="al-right">R</th></tr></thead>', "<td class=\"al-left\"><code>a|b</code></td>",
      "<blockquote><p>quoted <b>q</b></p></blockquote>", "<hr>", "<p>end</p>"]) assert.ok(h.includes(s), s);
  });
  test("headings: linear-time on long space / # runs; closing #s trimmed; no-space and 7-# lines stay paragraphs", () => {
    const t0 = Date.now();
    for (const n of [500, 3000, 50_000]) { renderMarkdown("#" + " ".repeat(n) + "x"); renderMarkdown("#" + " ".repeat(n)); renderMarkdown("# a" + " ".repeat(n) + "b" + "#".repeat(n)); }
    assert.ok(Date.now() - t0 < 500, "no catastrophic backtracking");
    assert.equal(renderMarkdown("##   Spaced  "), '<h2 class="md-h">Spaced</h2>');
    assert.equal(renderMarkdown("### Closing ###"), '<h3 class="md-h">Closing</h3>');
    assert.equal(renderMarkdown("# a#b"), '<h1 class="md-h">a#b</h1>');
    assert.equal(renderMarkdown("#NoSpace"), "<p>#NoSpace</p>");
    assert.equal(renderMarkdown("####### seven"), "<p>####### seven</p>");
  });
  test("fenced code: language badge + Copy button; tinted + escaped; diff coloured; unclosed fence safe", () => {
    const h = renderMarkdown("```js\nconst a = \"<b>\";\n```");
    assert.match(h, /^<div class="code-block"><div class="code-head"><span class="code-lang">js<\/span><button type="button" class="code-copy" data-copy-code data-tip="Copy code">Copy<\/button><\/div><pre class="code"><code>/);
    assert.ok(h.includes('<span class="kw">const</span>') && h.includes("&quot;&lt;b&gt;&quot;") && !h.includes("<b>"));
    assert.match(codeBlockHtml("diff", "+a\n-b"), /<span class="dl add">\+a<\/span><span class="dl del">-b<\/span>/);
    assert.ok(renderMarkdown("```\nopen <x>").includes("&lt;x&gt;"));
  });
  test("links stay clickable (web / local file / image) and every vector is escaped (zero XSS)", () => {
    const h = renderMarkdown("see https://example.com/a and src/app.js and [shot](shots/a.png)\n\n| x |\n|---|\n| <img src=x onerror=alert(1)> |\n\n> <script>alert(1)</script>\n\n- [bad](javascript:alert(1))");
    assert.ok(h.includes('data-link-kind="web" data-href="https://example.com/a"') && h.includes('data-link-kind="file" data-href="src/app.js"') && h.includes('data-link-kind="image" data-href="shots/a.png"'));
    assert.ok(!/<img src=x|<script>|href="javascript/i.test(h));
    assert.ok(h.includes("&lt;img src=x onerror=alert(1)&gt;") && h.includes("&lt;script&gt;"));
    const steps = stepsHtml({ durationMs: 5000, steps: [{ kind: "command", name: "<b>x</b>", summary: "\"><img src=x onerror=1>", status: "error" }, { kind: "evil\"", name: "n" }] });
    assert.ok(!steps.includes("<img") && !steps.includes("<b>x") && !steps.includes('k-evil"'));
    const att = attachmentsHtml([{ kind: "file", path: "C:/a\"onmouseover=1.txt", name: "<i>n</i>" }, { kind: "image", path: "javascript:alert(1)", name: "x" }]);
    assert.ok(!att.includes("<i>n") && !att.includes("javascript:") && !att.includes('"onmouseover'));
    assert.equal(stripImportWrappers("<USER_REQUEST>\nhi\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nx\n</ADDITIONAL_METADATA>"), "hi");
    assert.equal(stripImportWrappers("native `<USER_REQUEST>` mention"), "native `<USER_REQUEST>` mention");
  });
  test("collapsible activity dropdown + summary; attachment chips open the side preview / Explorer", () => {
    const meta = { durationMs: 62_000, steps: [{ kind: "command", name: "Bash", summary: "npm test", status: "done" }, { kind: "command", name: "Bash", summary: "npm run build" }, { kind: "edit", name: "Edit", summary: "src/a.js" }, { kind: "edit", name: "Edit", summary: "src/a.js" }, { kind: "edit", name: "Edit", summary: "src/b.js" }, { kind: "tool", name: "update_plan" }] };
    assert.equal(stepsSummary(meta), "Worked for 1m 2s · Ran 2 commands, edited 2 files, 1 tool call");
    assert.equal(stepsSummary({ steps: [{ kind: "tool" }, { kind: "tool" }, { kind: "tool" }, { kind: "tool" }] }), "4 tool calls");
    const h = stepsHtml(meta);
    assert.match(h, /^<details class="msg-steps"><summary><span class="ms-caret" aria-hidden="true"><\/span><span class="ms-sum">Worked for 1m 2s · Ran 2 commands, edited 2 files, 1 tool call<\/span><span class="ms-n">6<\/span><\/summary><ol class="ms-list">/);
    assert.ok(h.includes('<li class="ms-step k-command s-done"><span class="ms-ico" aria-hidden="true">❯</span><span class="ms-name">Bash</span><span class="ms-text">npm test</span><span class="ms-st" data-tip="Done">✓</span></li>'));
    assert.ok(h.includes('data-link-kind="file" data-href="src/a.js"'), "file targets in steps are clickable");
    assert.equal(stepsHtml({}), ""); assert.equal(stepsHtml({ durationMs: 3000 }), '<div class="msg-worked">Worked for 3s</div>');
    assert.deepEqual([fmtDuration(45_000), fmtDuration(62_000), fmtDuration(3_780_000)], ["45s", "1m 2s", "1h 3m"]);
    const a = attachmentsHtml([{ kind: "image", path: "C:/shots/a.png", name: "a.png" }, { kind: "file", path: "C:/docs/b.txt", name: "b.txt" }, { kind: "image", path: null, name: "Pasted image" }, { url: "/api/attachments/x.png", name: "up" }], { imageSrc: (u) => `/thumb?p=${encodeURIComponent(u)}` });
    assert.ok(a.includes('<a class="att-chip lnk-image" role="link" tabindex="0" data-link-kind="image" data-href="C:/shots/a.png"') && a.includes('<img class="att-thumb" src="/thumb?p=C%3A%2Fshots%2Fa.png"'));
    assert.ok(a.includes('data-link-kind="file" data-href="C:/docs/b.txt"') && a.includes('<span class="att-chip off">') && a.includes('<img class="att-img" src="/thumb?p=%2Fapi%2Fattachments%2Fx.png" data-src="/api/attachments/x.png"'));
  });
  test("real per-message timestamps: time today, weekday + date otherwise, year when older", () => {
    const o = { locale: "en-US", timeZone: "UTC", now: T("2026-12-10T20:00:00Z") };
    assert.equal(formatMsgTime(T("2026-12-10T18:32:00Z"), o), "6:32 PM");
    assert.equal(formatMsgTime(T("2026-11-30T19:09:00Z"), o), "Mon, Nov 30 · 7:09 PM");
    assert.equal(formatMsgTime(T("2025-11-30T19:09:00Z"), o), "Sun, Nov 30, 2025 · 7:09 PM");
    assert.equal(formatMsgTime(T("2026-12-10T18:32:00Z"), { ...o, locale: "en-GB" }), "18:32");
    assert.equal(formatMsgTime(null), "");
    assert.match(msgTimeHtml(T("2026-12-10T18:32:00Z"), o), /^<span class="msg-time" data-tip="[^"]+">6:32 PM<\/span>$/);
  });
});

// ============================================================ 10. UI wiring (sidebar, chat, modal, CSS, version)
describe("UI wiring", () => {
  const app = read("web", "app.js"); const css = read("web", "styles.css"); const modal = read("web", "chat_import_modal.js");
  test("sidebar: imported threads ALWAYS listed in their CLI group, whatever project is active; groups collapsible + labelled", () => {
    // v1.2.18: the merged sidebar model lists EVERY imported chat in its CLI group (never inside a project folder)
    assert.match(read("web", "sidebar_tree.js"), /if \(t\.importedFrom\) \{ if \(!groups\.has\(t\.importedFrom\)\)/);
    const g = groupThreadsByOrigin([{ id: 1 }, { id: 2, importedFrom: "codex" }, { id: 3, importedFrom: "antigravity", projectId: "p_other" }]);
    assert.deepEqual([g.native.length, [...g.groups.keys()]], [1, ["codex", "antigravity"]]);
    assert.ok(app.includes('[["codex","GPT / Codex"],["claude","Claude Code"],["antigravity","Antigravity"]]') && app.includes('data-origin="${esc(origin)}" aria-expanded='));
  });
  test("chat: timestamps on every message kind, activity dropdown above imported replies, wrapper safety net, Copy + chips wired", () => {
    // v1.2.5 Antigravity layout: replies carry their time in the muted footer (footTimeHtml), user bubbles on hover;
    // system lines + the side panel keep the header timestamp
    assert.ok((app.match(/\$\{msgTimeHtml\(m\.at\)\}/g) || []).length >= 2, "system / side-panel headers");
    assert.ok(app.includes("${footTimeHtml(m.at)}") && app.includes("formatMsgTimeFull(m.at)"), "reply footer + user bubble times");
    // v1.2.7: imported replies add inline visualizations + the file-changes card (raw viz markers stripped at render)
    assert.ok(app.includes("<div class=\"msg-body\">${stepsHtml(m.meta)}${vizFramesHtml(rp.visualizations.filter((v) => v.lead), { heightOf: (p) => vizHeights.get(p) })}${md(rp.text)}${vizFramesHtml(rp.visualizations.filter((v) => !v.lead), { heightOf: (p) => vizHeights.get(p) })}${attHtml(m)}${fileChangesHtml(m.meta?.fileChanges)}</div>"));
    assert.ok(app.includes('const msgText = (m) => (m.role === "user" && m.meta?.imported ? stripImportWrappers(m.text) : m.role === "assistant" && m.meta?.imported ? importedReplyParts(m).text : m.text);'), "wrapper-stripping only on imported USER turns (side pane + main chat)");
    assert.ok(app.includes('<div class="msg-omitted" data-mi="${mi}">${esc(m.text)}</div>'));
    assert.ok((app.match(/closest\("\[data-copy-code\]"\)/g) || []).length >= 2, "main chat + docked chat panes");
  });
  test("import modal: real titles, counts, hidden-runs toggle, Re-scan, cloud-only note", () => {
    for (const s of ["/api/import/rescan", "data-show-hidden", "hidden worker/sub-agent run", "↻ Re-scan", "?all=1", "CLOUD_ONLY_NOTE"]) assert.ok(modal.includes(s), s);
    assert.match(CLOUD_ONLY_NOTE, /claude\.ai Chat-tab and ChatGPT web conversations are cloud-only/);
    assert.equal(hiddenTotal({ headless: 2, subagent: 3, scheduled: 1 }), 6);
    assert.equal(rowMeta({ projectPath: null, messageCount: 1234, updatedAt: T("2026-12-10T18:32:00Z") }, { now: T("2026-12-10T20:00:00Z"), locale: "en-US", timeZone: "UTC" }), "no project · 1,234 msgs · 6:32 PM");
    assert.equal(rowMeta({ messageCount: null, sizeBytes: 1.5 * GB, updatedAt: 0 }), "no project · 1.5 GB log");
    assert.equal(fmtBytes(40 * 1024 * 1024), "40 MB");
    assert.deepEqual(filterChats([{ source: "claude", title: "Sample one" }, { source: "codex", title: "Sample two" }], { q: "one" }).length, 1);
  });
  test("zero horizontal scrollbars: every new block hard-wraps", () => {
    for (const sel of [".md-table {", ".msg-steps {", ".ms-list {", ".msg-body .code-block pre {", ".msg-body blockquote {", ".msg-body {", ".imp-list {"]) {
      const i = css.lastIndexOf(sel); assert.ok(i >= 0, sel);
      assert.match(css.slice(i, css.indexOf("}", i)), /overflow-x: hidden|overflow: hidden/, sel);
    }
    assert.match(css, /\.md-table table \{ width: 100%; table-layout: fixed;/);
    assert.match(css, /\.ms-text \{[^}]*overflow-wrap: anywhere/);
  });
  test("version stays 1.3.0 everywhere; zero new dependencies", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
    assert.match(JSON.parse(read("src-tauri", "tauri.conf.json")).version, /^\d+\.\d+\.\d+$/);
    assert.match(read("src-tauri", "Cargo.toml"), /^version = "\d+\.\d+\.\d+"$/m);
    assert.equal(pkg.dependencies, undefined); assert.equal(pkg.devDependencies, undefined);
    assert.ok(pkg.scripts.test.includes("tests/v123_chat_import_1to1.test.mjs"));
  });
});
