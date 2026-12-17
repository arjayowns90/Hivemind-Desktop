// v1.2.8 Live CLI Folder Sync + NSIS "Import Chats from Other CLIs" page layout fix. Fully offline: every home / data /
// chat folder is a temp dir and every CLI log is a mocked file in the shape the real CLIs write (Claude Code
// projects/<slug>/<sid>.jsonl, Codex sessions/YYYY/MM/DD/rollout-*.jsonl, Antigravity brain/<id>/.system_generated/logs/
// transcript.jsonl). No personal names / paths anywhere.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { autoImportChats, importRootLists } from "../server/chat_import.mjs";
import { StateStore, mergeSyncedMessages, normalizeLiveSync } from "../server/state_store.mjs";
import { LiveSync, LIVE_SYNC_INDEX_FILE, LIVE_SYNC_POLL_MS, LIVE_SYNC_WATCH_POLL_MS, fileKey, LIVE_SYNC_START_DELAY_MS, fingerprintChanged, loadSyncIndex, validateSyncDir } from "../server/live_sync.mjs";
import { startServer } from "../server/index.mjs";
import * as runners from "../server/runners.mjs";
import { syncAgo, syncResultText, liveSyncPanelHtml } from "../web/live_sync_panel.js";
import { HANDOFF_DIR, HANDOFF_INDEX_FILE, HANDOFF_INDEX_MAX, HANDOFF_MAX_TURNS, HANDOFF_MAX_BYTES, safeHandoffId, handoffFileId, handoffPath, buildHandoffMarkdown, readHandoffIndex, handoffPrompt, writeHandoff, removeHandoff } from "../server/handoff.mjs";
import { threadMenu } from "../web/menu_items.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v128-sync-"));
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ } });
let n = 0;
const tmp = (name) => { const d = path.join(tmpRoot, `${name}-${++n}`); fs.mkdirSync(d, { recursive: true }); return d; };
const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
const newStore = (dir) => new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "shared-swarm.json") });
const GB = 1024 ** 3;

// ============================================================ fixtures
const CLAUDE_ID = "5a1e0c1e-1111-4a2b-9c3d-000000000001";
const CODEX_ID = "5a1e0c1e-2222-4a2b-9c3d-000000000002";
const AGY_ID = "5a1e0c1e-3333-4a2b-9c3d-000000000003";
const claudeRow = (role, text, ts) => ({ type: role, sessionId: CLAUDE_ID, timestamp: ts, message: { role, content: role === "user" ? text : [{ type: "text", text }] } });
const codexRow = (role, text, ts) => ({ type: "response_item", timestamp: ts, payload: { type: "message", role, content: [{ type: role === "user" ? "input_text" : "output_text", text }] } });
const agyRow = (i, role, text, ts) => (role === "user"
  ? { step_index: i, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: ts, content: text }
  : { step_index: i, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: ts, content: text });

function makeHome() {
  const home = tmp("home");
  const roots = importRootLists(home);
  const claudeFile = path.join(roots.claude[0], "sample-proj", `${CLAUDE_ID}.jsonl`);
  const codexFile = path.join(roots.codex[0], "2026", "12", "01", `rollout-2026-12-01T10-00-00-${CODEX_ID}.jsonl`);
  const agyFile = path.join(roots.antigravity[0], AGY_ID, ".system_generated", "logs", "transcript.jsonl");
  for (const f of [claudeFile, codexFile, agyFile]) fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(claudeFile, jsonl([claudeRow("user", "Plan the sample widget", "2026-12-01T10:00:00Z"), claudeRow("assistant", "Here is the plan.", "2026-12-01T10:00:05Z")]));
  fs.writeFileSync(codexFile, jsonl([{ type: "session_meta", timestamp: "2026-12-01T10:00:00Z", payload: { id: CODEX_ID } }, codexRow("user", "Refactor the parser", "2026-12-01T10:00:01Z"), codexRow("assistant", "Refactored.", "2026-12-01T10:00:02Z")]));
  fs.writeFileSync(agyFile, jsonl([agyRow(0, "user", "Make the grid responsive", "2026-12-01T10:00:00Z"), agyRow(1, "assistant", "The grid now wraps.", "2026-12-01T10:00:04Z")]));
  return { home, roots, claudeFile, codexFile, agyFile };
}
const append = (f, rows) => fs.appendFileSync(f, jsonl(rows));
/** A store with the three fixture chats imported (as the installer page / ↓ Import would), plus a LiveSync engine. */
async function setup({ busy = () => false } = {}) {
  const fx = makeHome();
  const data = tmp("data");
  const store = newStore(data);
  const r = await autoImportChats(store, {}, { roots: fx.roots });
  assert.equal(r.imported, 3);
  const thread = (src, id) => store.findThreadByImportedKey(`${src}:${id}`);
  const sync = new LiveSync({ store, homeDir: fx.home, dataDir: data, watch: false, pollMs: 0, startDelayMs: 1e9, isThreadBusy: (id) => busy(id) });
  return { ...fx, data, store, sync, thread, claude: () => thread("claude", CLAUDE_ID), codex: () => thread("codex", CODEX_ID), agy: () => thread("antigravity", AGY_ID) };
}
const texts = (store, t) => store.getMessages(t.id).map((m) => `${m.role}:${m.text}`);
/** Snapshot of every file in a CLI folder (names, sizes, mtimes) - proves the folder is never modified. */
function snapshotTree(dir) {
  const out = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else { const st = fs.statSync(p); out.push(`${path.relative(dir, p)}|${st.size}|${st.mtimeMs}`); } } };
  walk(dir);
  return out.sort();
}

// ============================================================ 1. NSIS page geometry + copy
const nsh = read("src-tauri", "nsis", "hooks.nsh");
const fnBody = (name) => { const m = new RegExp(`Function ${name}\\n([\\s\\S]*?)\\n\\s*FunctionEnd`).exec(nsh); assert.ok(m, `Function ${name}`); return m[1]; };
const macroBody = (sig) => { const i = nsh.indexOf(`!macro ${sig}\n`); assert.ok(i >= 0, sig); return nsh.slice(i, nsh.indexOf("!macroend", i)); };
const U = (v) => { if (v === "0") return 0; const m = /^(\d+)u$/.exec(v); assert.ok(m, `dialog units expected, got ${v}`); return Number(m[1]); };

describe("v1.2.8 installer: 'Import Chats from Other CLIs' page fits with zero vertical clipping", () => {
  const DIALOG_H = 140; const LIMIT = 136;
  const page = fnBody("ChatImportPageCreate");
  const labels = [...page.matchAll(/\$\{NSD_CreateLabel\} (\S+) (\S+) (\S+) (\S+) "([^"]*)"/g)].map((m) => ({ y: U(m[2]), h: U(m[4]), text: m[5] }));
  const rows = [...page.matchAll(/!insertmacro HMD_IMPORT_ROW (?:\S+ ){5}"[^"]+" (\S+) (\S+) "([^"]+)"/g)].map((m) => ({ y: U(m[1]), ty: U(m[2]), label: m[3] }));
  const row = macroBody("HMD_IMPORT_ROW CB ST BT TX DET DIR Y TY LABEL ONBROWSE");
  const hOf = (re) => { const m = re.exec(row); assert.ok(m, String(re)); return U(m[1]); };
  const H = { cb: hOf(/\$\{NSD_CreateCheckbox\} 0 \$\{Y\} \S+ (\S+)/), st: hOf(/\$\{NSD_CreateLabel\} \S+ \$\{Y\} \S+ (\S+)/), bt: hOf(/\$\{NSD_CreateBrowseButton\} \S+ \$\{Y\} \S+ (\S+)/), tx: hOf(/\$\{NSD_CreateText\} 0 \$\{TY\} 100% (\S+)/) };

  test("every control's Y + H fits inside the dialog (<= 136u of the 140u interior), bottom note included", () => {
    assert.equal(labels.length, 2); assert.equal(rows.length, 3);
    const bottoms = [...labels.map((l) => l.y + l.h), ...rows.flatMap((r) => [r.y + H.cb, r.y + H.st, r.y + H.bt, r.ty + H.tx])];
    const maxY = Math.max(...bottoms);
    assert.ok(maxY <= LIMIT, `lowest control ends at ${maxY}u (limit ${LIMIT}u)`);
    assert.ok(DIALOG_H - maxY >= 4, "a clear margin above the footer line");
  });

  test("rows are tighter (28u stride, ~14u reclaimed) and nothing overlaps: note -> rows -> bottom note", () => {
    const [top, bottom] = labels;
    assert.equal(top.y, 0); assert.ok(top.h >= 20, "top note keeps 2 lines");
    assert.ok(top.y + top.h <= rows[0].y, "top note ends before the first row");
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      assert.ok(r.y + Math.max(H.cb, H.st, H.bt) <= r.ty, `${r.label}: checkbox / status / Browse... end before its path box`);
      if (i) assert.equal(r.y - rows[i - 1].y, 28, "28u row stride");
      if (i < rows.length - 1) assert.ok(r.ty + H.tx <= rows[i + 1].y, `${r.label}: path box ends before the next row`);
    }
    assert.ok(rows[2].ty + H.tx + 4 <= bottom.y, "a gap between the last path box and the bottom note");
    assert.ok(bottom.h >= 20, "the bottom note has room for 2 full lines (125% / 150% DPI wrap)");
    const old = 118; const now = rows[2].ty + H.tx;
    assert.ok(old - now >= 12 && old - now <= 16, `rows reclaim 12-16u (got ${old - now}u)`);
    assert.ok(H.cb >= 12 && H.st >= 12 && H.bt >= 13 && H.tx >= 12, "controls keep their legible heights");
  });

  test("Live Folder Sync copy on the page (top + bottom notes); old one-time import copy gone", () => {
    assert.equal(labels[0].text, "Ticked folders stay live-synced (read-only: your CLI files are never modified). Use Browse... to pick any folder not found.");
    assert.equal(labels[1].text, "New chats and replies sync automatically. Manage folders anytime in Settings.");
    assert.doesNotMatch(nsh, /Already-imported chats are never duplicated|imported once on first launch \(read-only/);
    assert.doesNotMatch(nsh, /[^\x00-\x7f]/, "hooks.nsh stays pure ASCII");
  });

  test("NSIS safety rules kept: zero RMDir /r, zero wildcard deletes, data folder never removed, pages shown on interactive upgrades", () => {
    assert.doesNotMatch(nsh, /RMDir\s+\/r/i);
    assert.doesNotMatch(nsh, /\bDelete\b[^\n]*\*/);
    assert.doesNotMatch(nsh, /(?:RMDir|Delete)[^\n]*HivemindDesktop/i);
    assert.doesNotMatch(nsh, /\b(ExecWait|ExecShell|nsExec|Exec)\b/);
    for (const fn of ["CliSelectPageCreate", "ChatImportPageCreate"]) {
      const b = fnBody(fn);
      assert.match(b, /IfSilent 0 \+2\s+Abort\s+\$\{If\} \$PassiveMode = 1\s+\$\{OrIf\} \$UpdateMode = 1\s+Abort/, `${fn}: only silent / passive / updater skip`);
      assert.doesNotMatch(b, /HmdInPlaceUpgrade = 1\s+Abort/, `${fn}: interactive upgrades still show the page`);
    }
    assert.match(fnBody("HmdWritePreset"), /StrCpy \$R6 "true"/, "upgrade flag keeps the user's routing priorities");
  });
});

// ============================================================ 2. engine: fingerprints, merge rules, guards
describe("v1.2.8 Live Folder Sync engine (server/live_sync.mjs)", () => {
  test("defaults: ON, 15 s idle poll, ~1.5 s startup delay; fingerprint compares mtimeMs + size only", () => {
    assert.equal(LIVE_SYNC_POLL_MS, 15_000); assert.equal(LIVE_SYNC_START_DELAY_MS, 1500);
    assert.equal(fingerprintChanged(null, { mtimeMs: 1, size: 1 }), true);
    assert.equal(fingerprintChanged({ mtimeMs: 1, size: 2 }, { mtimeMs: 1, size: 2 }), false);
    assert.equal(fingerprintChanged({ mtimeMs: 1, size: 2 }, { mtimeMs: 1, size: 3 }), true);
    assert.equal(fingerprintChanged({ mtimeMs: 1, size: 2 }, { mtimeMs: 5, size: 2 }), true);
  });

  test("incremental: unchanged files are skipped (never re-parsed); appended Claude / Codex / Antigravity turns are picked up", async () => {
    const s = await setup();
    const first = await s.sync.syncNow();
    assert.equal(first.checked, 3); assert.equal(first.updated, 0, "freshly imported chats are already up to date");
    const idx = JSON.parse(fs.readFileSync(path.join(s.data, LIVE_SYNC_INDEX_FILE), "utf8"));
    assert.equal(Object.keys(idx.files).length, 3);
    for (const v of Object.values(idx.files)) { assert.ok(Number.isFinite(v.mtimeMs) && Number.isFinite(v.size) && typeof v.threadId === "string"); }
    const second = await s.sync.syncNow();
    assert.equal(second.unchanged, 3); assert.equal(second.updated, 0); assert.equal(second.imported, 0);

    // Same size + same mtime = fingerprint unchanged -> the file is NOT read again (content swap goes unnoticed).
    fs.utimesSync(s.claudeFile, 1_800_000_000, 1_800_000_000);
    await s.sync.syncNow();
    const body = fs.readFileSync(s.claudeFile, "utf8");
    fs.writeFileSync(s.claudeFile, body.replace("Here is the plan.", "Here is the PLAN."));
    fs.utimesSync(s.claudeFile, 1_800_000_000, 1_800_000_000);
    const skip = await s.sync.syncNow();
    assert.equal(skip.updated, 0); assert.equal(skip.unchanged, 3);
    assert.ok(texts(s.store, s.claude()).includes("assistant:Here is the plan."), "unchanged fingerprint -> never re-parsed");

    append(s.claudeFile, [claudeRow("user", "Now add tests", "2026-12-01T11:00:00Z"), claudeRow("assistant", "Tests added.", "2026-12-01T11:00:09Z")]);
    append(s.codexFile, [codexRow("user", "Also update docs", "2026-12-01T11:00:00Z"), codexRow("assistant", "Docs updated.", "2026-12-01T11:00:03Z")]);
    append(s.agyFile, [agyRow(2, "user", "Add dark mode", "2026-12-01T11:00:00Z"), agyRow(3, "assistant", "Dark mode added.", "2026-12-01T11:00:06Z")]);
    const third = await s.sync.syncNow();
    assert.equal(third.updated, 3); assert.equal(third.unchanged, 0);
    assert.deepEqual(texts(s.store, s.claude()).slice(-2), ["user:Now add tests", "assistant:Tests added."]);
    assert.deepEqual(texts(s.store, s.codex()).slice(-2), ["user:Also update docs", "assistant:Docs updated."]);
    assert.deepEqual(texts(s.store, s.agy()).slice(-2), ["user:Add dark mode", "assistant:Dark mode added."]);
    assert.ok(s.claude().updatedAt >= Date.parse("2026-12-01T11:00:09Z"), "thread jumps to the top of its group");
  });

  test("unchanged imported turns keep their message ids (smart chat diff: no flashing)", async () => {
    const s = await setup();
    await s.sync.syncNow();
    const before = s.store.getMessages(s.claude().id).map((m) => m.id);
    append(s.claudeFile, [claudeRow("user", "One more", "2026-12-01T12:00:00Z")]);
    await s.sync.syncNow();
    const after = s.store.getMessages(s.claude().id).map((m) => m.id);
    assert.deepEqual(after.slice(0, before.length), before);
    assert.equal(after.length, before.length + 1);
  });

  test("new chats appear automatically; the first look at a folder never floods in old, never-imported chats", async () => {
    const s = await setup();
    const OLD = "5a1e0c1e-4444-4a2b-9c3d-000000000004"; const NEW = "5a1e0c1e-5555-4a2b-9c3d-000000000005";
    const oldFile = path.join(path.dirname(s.claudeFile), `${OLD}.jsonl`);
    fs.writeFileSync(oldFile, jsonl([{ ...claudeRow("user", "Old chat", "2026-10-01T10:00:00Z"), sessionId: OLD }]));
    const first = await s.sync.syncNow();
    assert.equal(first.imported, 0, "baseline pass: the old chat stays one click away in Import");
    assert.equal(s.store.findThreadByImportedKey(`claude:${OLD}`), null);
    fs.writeFileSync(path.join(path.dirname(s.claudeFile), `${NEW}.jsonl`), jsonl([{ ...claudeRow("user", "Brand new chat", "2026-12-02T10:00:00Z"), sessionId: NEW }, { ...claudeRow("assistant", "Hello!", "2026-12-02T10:00:02Z"), sessionId: NEW }]));
    const second = await s.sync.syncNow();
    assert.equal(second.imported, 1);
    const t = s.store.findThreadByImportedKey(`claude:${NEW}`);
    assert.ok(t); assert.deepEqual(texts(s.store, t), ["user:Brand new chat", "assistant:Hello!"]);
    // the old chat continued in the CLI later -> now it is live, so it is brought in
    append(oldFile, [{ ...claudeRow("assistant", "Resumed.", "2026-12-03T10:00:00Z"), sessionId: OLD }]);
    assert.equal((await s.sync.syncNow()).imported, 1);
    assert.ok(s.store.findThreadByImportedKey(`claude:${OLD}`));
  });

  test("preserves pinned, user renames (titleCustomized) and project; the CLI title is followed only while not renamed", async () => {
    const s = await setup();
    await s.sync.syncNow();
    const p = s.store.addProject({ name: "Sample", path: tmp("proj") });
    s.store.patchThread(s.claude().id, { pinned: true, title: "My own name", projectId: p.id });
    assert.equal(s.claude().titleCustomized, true, "a UI / API rename marks titleCustomized");
    append(s.claudeFile, [{ type: "custom-title", customTitle: "CLI renamed it", sessionId: CLAUDE_ID }, claudeRow("user", "Keep going", "2026-12-01T12:00:00Z")]);
    await s.sync.syncNow();
    const t = s.claude();
    assert.equal(t.title, "My own name"); assert.equal(t.pinned, true); assert.equal(t.projectId, p.id);
    assert.ok(texts(s.store, t).includes("user:Keep going"));
    // an un-renamed thread follows the CLI's new title
    append(s.claudeFile, []);
    const cx = s.codex(); const before = cx.title;
    const idxFile = path.join(path.dirname(s.roots.codex[0]), "session_index.jsonl");
    fs.writeFileSync(idxFile, jsonl([{ id: CODEX_ID, thread_name: "Parser refactor" }]));
    append(s.codexFile, [codexRow("user", "Rename please", "2026-12-01T12:00:00Z")]);
    await s.sync.syncNow();
    assert.notEqual(before, "Parser refactor"); assert.equal(s.codex().title, "Parser refactor");
    assert.ok(!fs.readdirSync(path.dirname(idxFile)).some((f) => f.includes(".tmp")), "nothing written next to the CLI's files");
  });

  test("Antigravity (one-way): local Hivemind replies are never deleted; new Antigravity turns are added around them", async () => {
    const s = await setup();
    await s.sync.syncNow();
    const t = s.agy();
    s.store.addMessage(t.id, { role: "user", text: "Hivemind follow-up" });
    s.store.addMessage(t.id, { role: "queen", text: "Queen answer" });
    append(s.agyFile, [agyRow(2, "user", "Later turn in Antigravity", "2099-01-01T10:00:00Z"), agyRow(3, "assistant", "Antigravity reply", "2099-01-01T10:00:03Z")]);
    const r = await s.sync.syncNow();
    assert.equal(r.updated, 1);
    const list = texts(s.store, t);
    for (const x of ["user:Make the grid responsive", "user:Hivemind follow-up", "queen:Queen answer", "user:Later turn in Antigravity", "assistant:Antigravity reply"]) assert.ok(list.includes(x), x);
    assert.ok(list.indexOf("queen:Queen answer") < list.indexOf("user:Later turn in Antigravity"), "ordered by time");
    const local = s.store.getMessages(t.id).filter((m) => m.meta?.imported !== true);
    assert.equal(local.length, 2, "both local messages kept with their own ids / meta");
  });

  test("Claude Code / Codex (two-way --resume): a continued turn that reaches the CLI log is not shown twice; an unflushed tail stays", async () => {
    const s = await setup();
    await s.sync.syncNow();
    const t = s.claude();
    const u = s.store.addMessage(t.id, { role: "user", text: "Please add a changelog entry" });
    const q = s.store.addMessage(t.id, { role: "queen", text: "Changelog entry added for the sample widget." });
    const tail = s.store.addMessage(t.id, { role: "user", text: "And bump the version" }); // not flushed by the CLI yet
    append(s.claudeFile, [claudeRow("user", "Please add a changelog entry", new Date(u.at).toISOString()), claudeRow("assistant", "Changelog entry added for the sample widget.", new Date(q.at).toISOString())]);
    await s.sync.syncNow();
    const list = texts(s.store, t);
    assert.equal(list.filter((x) => x.endsWith("Please add a changelog entry")).length, 1);
    assert.equal(list.filter((x) => x.endsWith("Changelog entry added for the sample widget.")).length, 1);
    assert.ok(list.includes("user:And bump the version"), "unsynced Hivemind tail preserved");
    const ids = s.store.getMessages(t.id).map((m) => m.id);
    for (const m of [u, q, tail]) assert.ok(ids.includes(m.id), "local messages (and checkpoint links to them) keep their ids");
  });

  test("active-turn guard: a thread mid-stream is skipped, then synced once the turn finishes", async () => {
    let busyId = null;
    const s = await setup({ busy: (id) => id === busyId });
    await s.sync.syncNow();
    busyId = s.codex().id;
    append(s.codexFile, [codexRow("assistant", "Streaming…", "2026-12-01T13:00:00Z")]);
    const r1 = await s.sync.syncNow();
    assert.equal(r1.deferred, 1); assert.equal(r1.updated, 0);
    assert.ok(!texts(s.store, s.codex()).some((x) => x.includes("Streaming…")));
    assert.equal((await s.sync.syncThread(s.codex().id)).deferred, true, "on-demand respects the guard too");
    // also guarded by a running worker record on the thread
    busyId = null;
    s.store.upsertWorker({ id: "w_sample", threadId: s.codex().id, status: "working" });
    assert.equal((await s.sync.syncNow()).deferred, 1);
    s.store.upsertWorker({ id: "w_sample", status: "done" });
    const r2 = await s.sync.syncNow();
    assert.equal(r2.updated, 1);
    assert.ok(texts(s.store, s.codex()).some((x) => x.startsWith("assistant:") && x.includes("Streaming…")), "consecutive assistant entries merge into one reply");
  });

  test("deleted external file never deletes the cached thread; a chat deleted in Hivemind is never resurrected", async () => {
    const s = await setup();
    await s.sync.syncNow();
    const t = s.codex(); const before = texts(s.store, t);
    fs.rmSync(s.codexFile);
    const r = await s.sync.syncNow();
    assert.equal(r.removed, 1);
    assert.ok(s.store.getThread(t.id)); assert.deepEqual(texts(s.store, t), before);
    assert.equal((await s.sync.syncThread(t.id)).reason, "missing");
    // user deletes the Antigravity chat in Hivemind; the CLI keeps writing to it
    const a = s.agy();
    s.store.deleteThread(a.id);
    append(s.agyFile, [agyRow(2, "user", "Still going", "2026-12-01T14:00:00Z")]);
    const r2 = await s.sync.syncNow();
    assert.equal(r2.imported, 0);
    assert.equal(s.store.findThreadByImportedKey(`antigravity:${AGY_ID}`), null);
  });

  test("on-demand (thread opened): one stat(), parsed only when the log grew", async () => {
    const s = await setup();
    await s.sync.syncNow();
    const id = s.claude().id;
    assert.deepEqual(await s.sync.syncThread(id), { synced: true, updated: false });
    append(s.claudeFile, [claudeRow("assistant", "Fresh on open", "2026-12-01T15:00:00Z")]);
    assert.deepEqual(await s.sync.syncThread(id), { synced: true, updated: true });
    assert.ok(texts(s.store, s.claude()).some((x) => x.startsWith("assistant:") && x.includes("Fresh on open")));
    assert.deepEqual(await s.sync.syncThread(id), { synced: true, updated: false });
    const native = s.store.addThread({ title: "Native" });
    assert.equal((await s.sync.syncThread(native.id)).reason, "not imported");
  });

  test("disabled (globally or per CLI): no pass, no on-demand sync; config validated strictly", async () => {
    const s = await setup();
    const cfg = s.store.getLiveSyncConfig();
    assert.deepEqual({ enabled: cfg.enabled, sources: cfg.sources, explicit: cfg.explicit }, { enabled: true, sources: { claude: true, codex: true, antigravity: true }, explicit: false }, "ON by default for CLIs with imported chats");
    s.store.setLiveSyncConfig({ sources: { codex: false } });
    append(s.codexFile, [codexRow("user", "ignored while off", "2026-12-01T16:00:00Z")]);
    await s.sync.syncNow();
    assert.ok(!texts(s.store, s.codex()).includes("user:ignored while off"));
    assert.equal((await s.sync.syncThread(s.codex().id)).reason, "disabled");
    s.store.setLiveSyncConfig({ enabled: false });
    assert.equal((await s.sync.syncNow()).disabled, true);
    assert.throws(() => normalizeLiveSync({ enabled: "yes" }), /true or false/);
    assert.throws(() => normalizeLiveSync({ sources: { gemini: true } }), /keys must be/);
    assert.throws(() => normalizeLiveSync({ bogus: 1 }), /keys must be/);
    assert.equal(newStore(s.data).getLiveSyncConfig().enabled, false, "persisted");
    const fresh = newStore(tmp("empty"));
    assert.deepEqual(fresh.getLiveSyncConfig().sources, { claude: false, codex: false, antigravity: false }, "nothing watched before any import");
  });

  test("100% read-only on the CLI folders: no file created, changed, renamed or deleted by any pass", async () => {
    const s = await setup();
    const snap = () => [s.roots.claude[0], s.roots.codex[0], s.roots.antigravity[0]].map(snapshotTree);
    const before = snap();
    await s.sync.syncNow(); await s.sync.syncNow(); await s.sync.syncThread(s.claude().id);
    assert.deepEqual(snap(), before);
    const src = read("server", "live_sync.mjs");
    assert.doesNotMatch(src, /child_process|(?<![.\w])(?:spawn|exec|execFile|execSync|spawnSync)\(/);
    assert.doesNotMatch(src, /\b(?:writeFile|writeFileSync|appendFile|unlink|unlinkSync|rename|renameSync|rmSync|rm|truncate|copyFile)\(/, "the only write is writeJsonAtomic(index)");
    assert.equal((src.match(/writeJsonAtomic\(/g) || []).length, 1);
    assert.match(src, /writeJsonAtomic\(this\.indexPath, this\.index\)/);
  });

  test("mergeSyncedMessages: never shrinks; loadSyncIndex is lenient; validateSyncDir rejects traversal / relative / missing", () => {
    const m = (role, text, at, imported = true) => ({ id: `${role}${at}`, role, text, at, meta: imported ? { imported: true } : {} });
    const cur = [m("user", "a", 1), m("assistant", "b", 2), m("user", "c", 3)];
    assert.equal(mergeSyncedMessages(cur, [m("user", "a", 1)]).refused, "shorter");
    assert.equal(mergeSyncedMessages(cur, cur.map((x) => ({ ...x, id: "new" }))).changed, false, "same turns keep ids -> unchanged");
    const bad = path.join(tmp("idx"), "x.json"); fs.writeFileSync(bad, "{nope");
    assert.deepEqual(loadSyncIndex(bad), { version: 1, files: {}, seeded: [], seededRoots: [] });
    const dir = tmp("dir");
    assert.equal(validateSyncDir(dir), path.normalize(dir)); assert.equal(validateSyncDir(""), "");
    for (const v of ["relative/dir", `${dir}${path.sep}..${path.sep}x`, path.join(dir, "missing"), 42, "C:\\a\u0001b"]) assert.throws(() => validateSyncDir(v), (e) => e.status === 400, String(v));
  });
});

// ============================================================ 3. real API endpoints with token auth
describe("v1.2.8 Queen fixes: frozen history, repeat-safe dedupe, per-folder seeding, polish", () => {
  const OLD_TS = "2026-12-01T10:30:00Z"; // before any freeze cutoff (now)
  test("Compact (setMessages) freezes sync: dropped turns are never re-added; only later CLI turns arrive", async () => {
    const s = await setup();
    await s.sync.syncNow();
    const t = s.claude();
    s.store.addMessage(t.id, { role: "user", text: "Local follow-up question" });
    const all = s.store.getMessages(t.id);
    const summary = { id: "msg_summary", role: "system", text: "Summary of earlier turns", meta: { compacted: true }, at: Date.now() };
    s.store.setMessages(t.id, [summary, ...all.slice(-1)]); // Compact: both imported turns dropped
    assert.equal(s.claude().syncFrozen, true); assert.ok(Number.isFinite(s.claude().syncCutoffAt));
    // the CLI log changes (old-dated entry): a re-parse must NOT resurrect "Plan the sample widget" / "Here is the plan."
    append(s.claudeFile, [claudeRow("user", "Old-dated CLI turn", OLD_TS)]);
    await s.sync.syncNow();
    let list = texts(s.store, t);
    assert.deepEqual(list, ["system:Summary of earlier turns", "user:Local follow-up question"]);
    // genuinely later CLI activity still syncs in after the compacted history
    append(s.claudeFile, [claudeRow("user", "After compact in CLI", "2099-01-01T10:00:00Z"), claudeRow("assistant", "Post-compact reply", "2099-01-01T10:00:05Z")]);
    const r = await s.sync.syncNow();
    assert.equal(r.updated, 1);
    list = texts(s.store, t);
    assert.deepEqual(list, ["system:Summary of earlier turns", "user:Local follow-up question", "user:After compact in CLI", "assistant:Post-compact reply"]);
    for (const x of ["user:Plan the sample widget", "assistant:Here is the plan.", "user:Old-dated CLI turn"]) assert.ok(!list.includes(x), `never re-added: ${x}`);
    // the frozen flags persist across a restart
    const again = newStore(s.data);
    assert.equal(again.getThread(t.id).syncFrozen, true);
    // and a frozen thread is never rewritten by an Import re-scan
    assert.equal(s.store.isUntouchedImport(s.claude()), false);
  });

  test("Edit & Resend freezes sync: later turns removed by the edit never come back", async () => {
    const s = await setup();
    await s.sync.syncNow();
    const t = s.codex();
    s.store.addMessage(t.id, { role: "user", text: "Second local ask" });
    s.store.addMessage(t.id, { role: "queen", text: "Second local answer" });
    s.store.editResend(t.id, 0, "Refactor the parser, but faster");
    assert.equal(s.codex().syncFrozen, true);
    append(s.codexFile, [codexRow("user", "Old-dated codex turn", OLD_TS)]);
    await s.sync.syncNow();
    assert.deepEqual(texts(s.store, t), ["user:Refactor the parser, but faster"]);
    assert.equal((await s.sync.syncThread(t.id)).updated, false, "on-demand sync respects the freeze too");
    append(s.codexFile, [codexRow("assistant", "Later codex reply", "2099-01-01T10:00:00Z")]);
    await s.sync.syncNow();
    const list = texts(s.store, t);
    assert.deepEqual(list, ["user:Refactor the parser, but faster", "assistant:Later codex reply"]);
    assert.ok(!list.includes("assistant:Refactored.") && !list.includes("queen:Second local answer"));
  });

  test("repeated 'continue' / 'yes' / 'ok': historic imported turns are never dropped and the new turn never shows twice", async () => {
    const s = await setup();
    append(s.claudeFile, [claudeRow("user", "continue", "2026-12-01T10:01:00Z"), claudeRow("assistant", "Continued once.", "2026-12-01T10:01:05Z"), claudeRow("user", "yes", "2026-12-01T10:02:00Z"), claudeRow("assistant", "ok", "2026-12-01T10:02:05Z")]);
    await s.sync.syncNow();
    const t = s.claude();
    const historic = s.store.getMessages(t.id).filter((m) => ["continue", "yes", "ok"].includes(m.text)).map((m) => m.id);
    assert.equal(historic.length, 3);
    // local turns with the same short texts, not yet flushed by the CLI -> historic ones must stay
    const u = s.store.addMessage(t.id, { role: "user", text: "continue" });
    const q = s.store.addMessage(t.id, { role: "queen", text: "ok" });
    append(s.claudeFile, [claudeRow("user", "Unrelated CLI note", "2026-12-01T10:03:00Z")]);
    await s.sync.syncNow();
    let list = texts(s.store, t);
    assert.equal(list.filter((x) => x === "user:continue").length, 2, "historic + local 'continue' both kept");
    let ids = s.store.getMessages(t.id).map((m) => m.id);
    for (const id of [...historic, u.id, q.id]) assert.ok(ids.includes(id));
    // the CLI now flushes the new turn: shown once (local copy wins), historic untouched
    const u2 = s.store.addMessage(t.id, { role: "user", text: "yes" });
    append(s.claudeFile, [claudeRow("user", "continue", new Date(u.at).toISOString()), claudeRow("assistant", "ok", new Date(q.at).toISOString()), claudeRow("user", "yes", new Date(u2.at).toISOString())]);
    await s.sync.syncNow();
    list = texts(s.store, t);
    assert.equal(list.filter((x) => x === "user:continue").length, 2);
    assert.equal(list.filter((x) => x === "user:yes").length, 2);
    assert.equal(list.filter((x) => /^(assistant|queen):ok$/.test(x)).length, 2);
    ids = s.store.getMessages(t.id).map((m) => m.id);
    for (const id of [...historic, u.id, q.id, u2.id]) assert.ok(ids.includes(id), "historic imported + local ids all kept");
    // pure merge: a local "continue" never matches the already-synced imported prefix
    const imp = (id, role, text, at) => ({ id, role, text, at, meta: { imported: true } });
    const cur = [imp("h1", "user", "continue", 1000), imp("h2", "assistant", "done", 2000), { id: "l1", role: "user", text: "continue", at: 5000, meta: {} }];
    const fresh = [imp("x1", "user", "continue", 1000), imp("x2", "assistant", "done", 2000)];
    const r = mergeSyncedMessages(cur, fresh, { twoWay: true });
    assert.deepEqual(r.list.map((m) => m.id), ["h1", "h2", "l1"]);
    const r2 = mergeSyncedMessages(cur, [...fresh, imp("x3", "user", "continue", 5000)], { twoWay: true });
    assert.deepEqual(r2.list.map((m) => m.id), ["h1", "h2", "l1"], "new copy deduped against the local turn only");
    const far = mergeSyncedMessages(cur, [...fresh, imp("x4", "user", "continue", 5000 + 7 * 3600_000)], { twoWay: true });
    assert.deepEqual(far.list.map((m) => m.id), ["h1", "h2", "l1", "x4"], "outside the time window: a different turn");
  });

  test("a custom folder added AFTER seeding is baselined per root: old chats stay out, new chats sync live", async () => {
    const s = await setup();
    await s.sync.syncNow();
    let idx = JSON.parse(fs.readFileSync(path.join(s.data, LIVE_SYNC_INDEX_FILE), "utf8"));
    assert.ok(idx.seededRoots.includes(fileKey(s.roots.claude[0])), "seeded per root folder");
    const custom = tmp("custom-claude");
    const OLD = "5a1e0c1e-6666-4a2b-9c3d-000000000006"; const NEW = "5a1e0c1e-7777-4a2b-9c3d-000000000007";
    fs.mkdirSync(path.join(custom, "other-proj"), { recursive: true });
    fs.writeFileSync(path.join(custom, "other-proj", `${OLD}.jsonl`), jsonl([{ ...claudeRow("user", "Old custom chat", "2026-10-01T10:00:00Z"), sessionId: OLD }, { ...claudeRow("assistant", "Old reply", "2026-10-01T10:00:02Z"), sessionId: OLD }]));
    s.store.setChatImportDirs({ claude: custom });
    const first = await s.sync.syncNow({ reason: "config" });
    assert.equal(first.imported, 0, "no bulk import of the new folder's old chats");
    assert.equal(s.store.findThreadByImportedKey(`claude:${OLD}`), null);
    idx = JSON.parse(fs.readFileSync(path.join(s.data, LIVE_SYNC_INDEX_FILE), "utf8"));
    assert.ok(idx.seededRoots.includes(fileKey(custom)));
    fs.writeFileSync(path.join(custom, "other-proj", `${NEW}.jsonl`), jsonl([{ ...claudeRow("user", "Brand new custom chat", "2026-12-05T10:00:00Z"), sessionId: NEW }, { ...claudeRow("assistant", "Hi there", "2026-12-05T10:00:02Z"), sessionId: NEW }]));
    const second = await s.sync.syncNow();
    assert.equal(second.imported, 1);
    assert.deepEqual(texts(s.store, s.store.findThreadByImportedKey(`claude:${NEW}`)), ["user:Brand new custom chat", "assistant:Hi there"]);
    assert.equal(s.store.findThreadByImportedKey(`claude:${OLD}`), null, "the old chat is still only one click away in Import");
  });

  test("legacy per-source `seeded` index: migrated to seededRoots (no re-baseline of known folders)", async () => {
    const s = await setup();
    fs.writeFileSync(path.join(s.data, LIVE_SYNC_INDEX_FILE), JSON.stringify({ version: 1, files: {}, seeded: ["claude", "codex", "antigravity"] }));
    assert.deepEqual(loadSyncIndex(path.join(s.data, LIVE_SYNC_INDEX_FILE)).seeded, ["claude", "codex", "antigravity"]);
    const sync = new LiveSync({ store: s.store, homeDir: s.home, dataDir: s.data, watch: false, pollMs: 0, startDelayMs: 1e9 });
    const NEW = "5a1e0c1e-8888-4a2b-9c3d-000000000008";
    fs.writeFileSync(path.join(path.dirname(s.claudeFile), `${NEW}.jsonl`), jsonl([{ ...claudeRow("user", "Fresh after upgrade", "2026-12-06T10:00:00Z"), sessionId: NEW }]));
    const r = await sync.syncNow();
    assert.equal(r.imported, 1, "an already-seeded source keeps importing new chats live");
    const idx = JSON.parse(fs.readFileSync(path.join(s.data, LIVE_SYNC_INDEX_FILE), "utf8"));
    assert.deepEqual(idx.seeded, []);
    for (const src of ["claude", "codex", "antigravity"]) assert.ok(idx.seededRoots.includes(fileKey(s.roots[src][0])));
  });

  test("a log that fails to parse is fingerprinted (error: true) and not re-parsed until it changes", async () => {
    const s = await setup();
    await s.sync.syncNow();
    const orig = s.store.liveSyncThread.bind(s.store);
    let calls = 0;
    s.store.liveSyncThread = () => { calls++; throw new Error("broken log"); };
    append(s.codexFile, [codexRow("assistant", "Half-written", "2026-12-01T15:00:00Z")]);
    const r1 = await s.sync.syncNow();
    assert.equal(r1.errors, 1); assert.equal(calls, 1);
    const idx = JSON.parse(fs.readFileSync(path.join(s.data, LIVE_SYNC_INDEX_FILE), "utf8"));
    const rec = Object.values(idx.files).find((v) => v.source === "codex");
    assert.equal(rec.error, true); assert.equal(rec.threadId, s.codex().id); assert.ok(Number.isFinite(rec.mtimeMs) && Number.isFinite(rec.size));
    const r2 = await s.sync.syncNow();
    assert.equal(r2.errors, 0); assert.equal(calls, 1, "unchanged broken log is skipped");
    s.store.liveSyncThread = orig;
    append(s.codexFile, [codexRow("user", "Fixed now", "2026-12-01T15:01:00Z")]);
    const r3 = await s.sync.syncNow();
    assert.equal(r3.updated, 1);
    assert.ok(!Object.values(JSON.parse(fs.readFileSync(path.join(s.data, LIVE_SYNC_INDEX_FILE), "utf8")).files).some((v) => v.error));
  });

  test("deleteThread removes handoff/<id>.md + its latest.json entry; reserved Windows names get an h_ prefix", async () => {
    const s = await setup();
    const a = s.agy(); const c = s.claude();
    const ha = writeHandoff(s.store, a.id); const hc = writeHandoff(s.store, c.id);
    assert.ok(fs.existsSync(ha.path) && fs.existsSync(hc.path));
    s.store.deleteThread(a.id);
    assert.equal(fs.existsSync(ha.path), false);
    const idx = readHandoffIndex(s.data);
    assert.ok(!idx.some((r) => r.threadId === a.id)); assert.ok(idx.some((r) => r.threadId === c.id));
    assert.ok(fs.existsSync(hc.path), "other threads' handoffs untouched");
    assert.deepEqual(removeHandoff(s.data, { id: "missing" }), { removedFiles: 0, removedRecords: 0 });
    assert.doesNotThrow(() => removeHandoff(path.join(s.data, "nope"), { id: "x" }));
    for (const v of ["CON", "prn", "Aux", "nul", "com1", "LPT9"]) assert.equal(safeHandoffId(v), `h_${v}`);
    for (const v of ["console", "com0", "lpt10", "nullable"]) assert.equal(safeHandoffId(v), v);
  });

  test("syncThread after close() is skipped; watchers attached -> lighter 60 s fallback poll", async () => {
    const s = await setup();
    const w = new LiveSync({ store: s.store, homeDir: s.home, dataDir: s.data, watch: true, pollMs: 15_000, startDelayMs: 1e9 });
    w.stopped = false; w.arm();
    if (w.watchers.length) assert.equal(w.effectivePollMs, LIVE_SYNC_WATCH_POLL_MS); else assert.equal(w.effectivePollMs, 15_000);
    assert.equal(LIVE_SYNC_WATCH_POLL_MS, 60_000);
    await w.stop();
    const nw = new LiveSync({ store: s.store, homeDir: s.home, dataDir: s.data, watch: false, pollMs: 15_000, startDelayMs: 1e9 });
    nw.stopped = false; nw.arm();
    assert.equal(nw.effectivePollMs, 15_000, "no watchers -> normal 15 s poll");
    await nw.stop();
    assert.deepEqual(await nw.syncThread(s.claude().id), { ok: false, skipped: "closed" });
    assert.match(nsh, /"Found - ready to sync"/); assert.doesNotMatch(nsh, /"Found - ready to import"/);
  });
});

describe("v1.2.8 API: /api/sync/status, /api/sync/now, /api/sync/config, /api/sync/thread/:id, GET /api/threads/:id", () => {
  const TOKEN = "f".repeat(64);
  const boot = (data, homeDir) => startServer({
    port: 0, dataDir: data, swarmStatePath: path.join(data, "shared-swarm.json"), requireAuth: true, accessToken: TOKEN, homeDir, runners,
    discover: async () => ({ at: Date.now(), clis: {}, local: {}, providers: {} }),
    agyRunner: async () => ({ ok: false, error: "agy not installed", buckets: {}, providers: {} }),
    telemetryPaths: { claudeRl: path.join(data, "n1.json"), fableRl: path.join(data, "n2.json"), codexRl: path.join(data, "n3.json"), codexSessions: path.join(data, "ns") },
    metricsOptions: { gpuSampler: { start() {}, stop() {}, latest: () => null }, intervalMs: 50 },
    hardwareOptions: { probe: async () => ({ cpuModel: "Test CPU", cpuCores: 8, totalRamGb: 32, gpuModel: "Test GPU", vramTotalGb: 16, platform: "test", detectedAt: 1 }), freemem: () => 24 * GB, totalmem: () => 32 * GB, gpuLiveProbe: async () => ({ gpuPct: null, vramUsed: null }), gpuCacheMs: 0 },
    guardOptions: { launchStaggerMs: 0 }, keystoreOptions: { protector: "aes" }, startScheduler: false,
    liveSyncOptions: { startDelayMs: 60_000, pollMs: 0, watch: false },
  });
  const call = async (app, method, p, body, token = TOKEN) => {
    const res = await fetch(`${app.url}${p}`, { method, headers: { ...(token ? { "x-hivemind-token": token } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
    let data = null; try { data = await res.json(); } catch { data = null; }
    return { status: res.status, data };
  };

  test("token required; status / now / config / per-thread sync work end to end", async () => {
    const fx = makeHome(); const data = tmp("srv");
    const pre = newStore(data);
    await autoImportChats(pre, {}, { roots: fx.roots });
    const tid = pre.findThreadByImportedKey(`claude:${CLAUDE_ID}`).id;
    const app = await boot(data, fx.home);
    try {
      assert.equal((await call(app, "GET", "/api/sync/status", undefined, null)).status, 401);
      assert.equal((await call(app, "POST", "/api/sync/now", {}, "0".repeat(64))).status, 401);
      const st = await call(app, "GET", "/api/sync/status");
      assert.equal(st.status, 200);
      assert.equal(st.data.enabled, true); assert.equal(st.data.readOnly, true);
      assert.deepEqual(Object.keys(st.data.sources), ["claude", "codex", "antigravity"]);
      assert.equal(st.data.sources.claude.enabled, true); assert.equal(st.data.sources.claude.folders[0].exists, true);

      const now = await call(app, "POST", "/api/sync/now", {});
      assert.equal(now.status, 200); assert.equal(now.data.result.checked, 3); assert.ok(now.data.status.lastSyncAt);

      append(fx.claudeFile, [claudeRow("assistant", "API sync works", "2026-12-01T17:00:00Z")]);
      const one = await call(app, "POST", `/api/sync/thread/${tid}`, {});
      assert.deepEqual(one.data, { synced: true, updated: true });
      assert.equal((await call(app, "POST", "/api/sync/thread/thr_missing", {})).status, 404);
      append(fx.claudeFile, [claudeRow("user", "Opened again", "2026-12-01T17:01:00Z")]);
      const open = await call(app, "GET", `/api/threads/${tid}`);
      assert.equal(open.status, 200); assert.equal(open.data.thread.id, tid); assert.equal(open.data.sync.updated, true);
      assert.ok(open.data.messages.some((m) => m.text === "Opened again"));

      // config: strict validation, nothing saved on a bad request
      for (const bad of [{ bogus: 1 }, { enabled: "no" }, { sources: { gemini: true } }, { dirs: { claude: "relative" } }, { dirs: { claude: `${fx.home}${path.sep}..${path.sep}x` } }, { dirs: { claude: path.join(fx.home, "missing") } }, { dirs: { other: fx.home } }, { enabled: false, dirs: { claude: "relative" } }]) {
        const r = await call(app, "PATCH", "/api/sync/config", bad);
        assert.equal(r.status, 400, JSON.stringify(bad));
      }
      assert.equal(app.store.getLiveSyncConfig().enabled, true, "a rejected patch changes nothing");
      const custom = tmp("custom-claude");
      const ok = await call(app, "PATCH", "/api/sync/config", { sources: { codex: false }, dirs: { claude: custom } });
      assert.equal(ok.status, 200);
      assert.equal(ok.data.sources.codex.enabled, false); assert.equal(ok.data.sources.claude.customDir, path.normalize(custom));
      assert.equal(app.store.getChatImportDirs().claude, path.normalize(custom));
      const off = await call(app, "PATCH", "/api/sync/config", { enabled: false });
      assert.equal(off.data.enabled, false);
      assert.equal((await call(app, "POST", "/api/sync/now", {})).data.result.disabled, true);
      assert.equal((await call(app, "GET", `/api/threads/${tid}`)).data.sync.reason, "disabled");
    } finally { await app.close(); }
    assert.ok(fs.existsSync(path.join(data, LIVE_SYNC_INDEX_FILE)), "fingerprint index lives in Hivemind's own data folder");
  });

  test("background: the startup pass runs shortly after launch and syncs on its own; close() stops it cleanly", async () => {
    const fx = makeHome(); const data = tmp("srv");
    const pre = newStore(data);
    await autoImportChats(pre, {}, { roots: fx.roots });
    const tid = pre.findThreadByImportedKey(`antigravity:${AGY_ID}`).id;
    append(fx.agyFile, [agyRow(2, "user", "Written while Hivemind was closed", "2026-12-01T18:00:00Z")]);
    const app = await startServer({
      port: 0, dataDir: data, swarmStatePath: path.join(data, "shared-swarm.json"), requireAuth: false, homeDir: fx.home, runners,
      discover: async () => ({ at: Date.now(), clis: {}, local: {}, providers: {} }), agyRunner: async () => ({ ok: false, buckets: {}, providers: {} }),
      telemetryPaths: { claudeRl: path.join(data, "n1.json"), fableRl: path.join(data, "n2.json"), codexRl: path.join(data, "n3.json"), codexSessions: path.join(data, "ns") },
      metricsOptions: { gpuSampler: { start() {}, stop() {}, latest: () => null }, intervalMs: 50 },
      hardwareOptions: { probe: async () => ({ cpuModel: "Test CPU", cpuCores: 8, totalRamGb: 32, gpuModel: "Test GPU", vramTotalGb: 16, platform: "test", detectedAt: 1 }), freemem: () => 24 * GB, totalmem: () => 32 * GB, gpuLiveProbe: async () => ({ gpuPct: null, vramUsed: null }), gpuCacheMs: 0 },
      guardOptions: { launchStaggerMs: 0 }, keystoreOptions: { protector: "aes" }, startScheduler: false,
      liveSyncOptions: { startDelayMs: 30, pollMs: 60, watch: false },
    });
    try {
      const health = await fetch(`${app.url}/api/health`); assert.equal(health.status, 200, "startup is never blocked by the sync");
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && !app.store.getMessages(tid).some((m) => m.text === "Written while Hivemind was closed")) await new Promise((r) => setTimeout(r, 25));
      assert.ok(app.store.getMessages(tid).some((m) => m.text === "Written while Hivemind was closed"), "startup pass");
      append(fx.agyFile, [agyRow(3, "assistant", "Picked up by the idle poll", "2026-12-01T18:00:05Z")]);
      const d2 = Date.now() + 5000;
      while (Date.now() < d2 && !app.store.getMessages(tid).some((m) => m.text === "Picked up by the idle poll")) await new Promise((r) => setTimeout(r, 25));
      assert.ok(app.store.getMessages(tid).some((m) => m.text === "Picked up by the idle poll"), "idle poll");
    } finally { await app.close(); }
    assert.equal(app.liveSync.stopped, true); assert.equal(app.liveSync.timers.poll, null);
  });
});

// ============================================================ 4. UI, docs, version, privacy
describe("v1.2.8 Antigravity Catch-Up Handoff (server/handoff.mjs)", () => {
  const handoffFiles = (data) => { try { return fs.readdirSync(path.join(data, HANDOFF_DIR)).sort(); } catch { return []; } };

  test("a local Hivemind turn on an Antigravity import auto-writes handoff/<convId>.md with ONLY the new turns", async () => {
    const s = await setup();
    const agy = s.agy();
    assert.deepEqual(handoffFiles(s.data), [], "importing alone writes no handoff");
    s.store.updateThread(agy.id, { checkpoints: [{ checkpointId: "cp_1", files: [{ status: "A", path: "src/new_panel.js" }, { status: "M", path: "src/grid.css" }] }] });
    s.store.addMessage(agy.id, { role: "user", text: "Now add a dark theme toggle", meta: { attachments: [{ name: "mockup.png", url: "/api/attachments/img_abc123.png" }] } });
    s.store.addMessage(agy.id, {
      role: "worker", text: "Added the toggle.",
      meta: { modelLabel: "Sample Model", checkpoint: { id: "cp_1", filesChanged: 2 }, fileChanges: [{ path: "src/grid.css", action: "edited", added: 12, removed: 3 }], steps: [{ kind: "edit", name: "Edit", summary: "src/grid.css" }, { kind: "command", name: "Bash", summary: "npm test" }] },
    });
    assert.ok(s.store.handoffPending.has(agy.id), "refresh is deferred (never blocks message saving)");
    const out = s.store.flushHandoffs();
    assert.equal(out.length, 1); assert.equal(out[0].ok, true);
    assert.deepEqual(handoffFiles(s.data), [`${AGY_ID}.md`, HANDOFF_INDEX_FILE], "only the .md + latest.json, no temp files left");
    const file = path.join(s.data, HANDOFF_DIR, `${AGY_ID}.md`);
    assert.equal(out[0].path, file);
    const md = fs.readFileSync(file, "utf8");
    assert.match(md, /^# Hivemind Desktop Catch-Up: /);
    for (const must of [`\`${agy.id}\``, `Antigravity (original conversation \`${AGY_ID}\`)`, "**New Hivemind turns:** 2", "Now add a dark theme toggle", "Added the toggle.",
      "### 1. User · ", "### 2. Sample Model · ", "mockup.png", path.join(s.data, "attachments", "img_abc123.png"),
      "`src/grid.css` edited (+12 / -3)", "`src/new_panel.js` created", "- Bash: npm test", "**Updated:** "]) assert.ok(md.includes(must), must);
    const turnsPart = md.slice(md.indexOf("## Turns"));
    assert.ok(!turnsPart.includes("Make the grid responsive") && !md.includes("The grid now wraps."), "the imported Antigravity history is never duplicated");
    assert.equal((md.match(/src\/grid\.css` /g) || []).length, 1, "fileChanges + checkpoint files are deduped by path");
    // a later Hivemind turn refreshes the same file
    s.store.addMessage(agy.id, { role: "queen", text: "Queen summary of the toggle work" });
    s.store.flushHandoffs();
    const md2 = fs.readFileSync(file, "utf8");
    assert.ok(md2.includes("**New Hivemind turns:** 3") && md2.includes("### 3. Queen Bee · ") && md2.includes("Queen summary"));
  });

  test("auto-refresh fires on its own timer; only Antigravity imports auto-write; write failures never break saving", async () => {
    const s = await setup();
    const store2 = new StateStore({ dataDir: s.data, swarmStatePath: path.join(s.data, "shared-swarm.json"), handoffDelayMs: 5 });
    store2.addMessage(s.agy().id, { role: "user", text: "Timer driven refresh" });
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(fs.readFileSync(path.join(s.data, HANDOFF_DIR, `${AGY_ID}.md`), "utf8").includes("Timer driven refresh"));
    // Claude Code / Codex imports and native threads: on demand only
    const s2 = await setup();
    s2.store.addMessage(s2.claude().id, { role: "user", text: "continue in hivemind" });
    const native = s2.store.addThread({ title: "Native chat" });
    s2.store.addMessage(native.id, { role: "user", text: "hello" });
    assert.equal(s2.store.handoffPending.size, 0); assert.deepEqual(s2.store.flushHandoffs(), []);
    // a blocked handoff folder (a FILE named "handoff") -> message still saved, flush reports the error
    const s3 = await setup();
    fs.writeFileSync(path.join(s3.data, HANDOFF_DIR), "not a folder");
    const msg = s3.store.addMessage(s3.agy().id, { role: "user", text: "still saved" });
    assert.ok(msg.id && s3.store.getMessages(s3.agy().id).some((m) => m.id === msg.id));
    const r = s3.store.flushHandoffs();
    assert.equal(r[0].ok, false); assert.ok(r[0].error);
  });

  test("latest.json: newest first, deduped per thread, capped at 30 records with the documented fields", async () => {
    const s = await setup();
    s.store.addMessage(s.agy().id, { role: "user", text: "first" });
    s.store.flushHandoffs();
    let idx = JSON.parse(fs.readFileSync(path.join(s.data, HANDOFF_DIR, HANDOFF_INDEX_FILE), "utf8"));
    assert.equal(idx.length, 1);
    assert.deepEqual(Object.keys(idx[0]).sort(), ["externalId", "newTurnsCount", "path", "sourceCli", "threadId", "title", "updatedAt"]);
    assert.equal(idx[0].threadId, s.agy().id); assert.equal(idx[0].sourceCli, "antigravity"); assert.equal(idx[0].externalId, AGY_ID);
    assert.equal(idx[0].newTurnsCount, 1); assert.equal(idx[0].path, path.join(s.data, HANDOFF_DIR, `${AGY_ID}.md`));
    assert.ok(!Number.isNaN(Date.parse(idx[0].updatedAt)));
    const native = s.store.addThread({ title: "Native chat" });
    s.store.writeHandoff(native.id);
    s.store.writeHandoff(s.agy().id);
    idx = readHandoffIndex(s.data);
    assert.deepEqual(idx.map((r) => r.threadId), [s.agy().id, native.id], "re-written thread moves to the top, never listed twice");
    assert.equal(idx[1].sourceCli, null); assert.equal(idx[1].externalId, null);
    for (let i = 0; i < HANDOFF_INDEX_MAX + 5; i++) s.store.writeHandoff(s.store.addThread({ title: `Chat ${i}` }).id);
    assert.equal(readHandoffIndex(s.data).length, HANDOFF_INDEX_MAX);
  });

  test("strict file names: [a-zA-Z0-9_-]{1,80}, zero path traversal", () => {
    assert.equal(safeHandoffId("5a1e0c1e-3333-4a2b-9c3d-000000000003"), "5a1e0c1e-3333-4a2b-9c3d-000000000003");
    assert.equal(safeHandoffId("../../etc/passwd"), "etc_passwd");
    assert.equal(safeHandoffId("..\\..\\Windows\\win.ini"), "Windows_win_ini");
    for (const bad of ["..", "../", "/", "\\", "", null, undefined, "...", ":*?<>|", "\u0000"]) assert.equal(safeHandoffId(bad), "", String(bad));
    assert.equal(safeHandoffId("a".repeat(200)).length, 80);
    const data = tmp("ho-names"); const dir = path.resolve(data, HANDOFF_DIR);
    const cases = [
      [{ id: "thr_1", importedKey: "antigravity:../../outside" }, "outside.md"],
      [{ id: "thr_2", importedKey: "antigravity:.." }, "thr_2.md"],
      [{ id: "thr_3", importedKey: "claude:abc" }, "thr_3.md"],
      [{ id: "../evil", importedKey: "antigravity:" }, "evil.md"],
      [{ id: "..", importedKey: "" }, "thread.md"],
    ];
    for (const [t, name] of cases) {
      const f = handoffPath(data, t);
      assert.equal(path.dirname(f), dir, JSON.stringify(t)); assert.equal(path.basename(f), name);
      assert.match(handoffFileId(t), /^[a-zA-Z0-9_-]{1,80}$/);
    }
  });

  test("native threads list their recent turns; caps: 120 turns, ~120 KB", () => {
    const t = { id: "thr_native", title: "Big chat" };
    const msgs = Array.from({ length: 150 }, (_, i) => ({ id: `m${i}`, role: i % 2 ? "queen" : "user", text: `turn ${i}`, at: 1_000_000 + i }));
    const r = buildHandoffMarkdown(t, msgs, { now: 2_000_000 });
    assert.equal(r.newTurnsCount, HANDOFF_MAX_TURNS);
    assert.ok(r.markdown.includes("turn 149") && !r.markdown.includes("turn 29\n"), "newest turns kept");
    assert.ok(r.markdown.includes("Hivemind Desktop (native thread)"));
    const huge = Array.from({ length: 40 }, (_, i) => ({ id: `h${i}`, role: "user", text: `${i} ${"x".repeat(20_000)}`, at: i + 1 }));
    const big = buildHandoffMarkdown(t, huge);
    assert.ok(Buffer.byteLength(big.markdown) <= HANDOFF_MAX_BYTES + 2048, `size ${Buffer.byteLength(big.markdown)}`);
    assert.match(big.markdown, /earlier turn\(s\) omitted/); assert.match(big.markdown, /message truncated/);
    assert.match(buildHandoffMarkdown({ id: "x", title: "T", importedKey: "antigravity:abc" }, [{ role: "user", text: "old", meta: { imported: true } }]).markdown, /No new turns inside Hivemind Desktop yet/);
  });

  test("GET /api/threads/:id/handoff: token required, 404 unknown, writes the file and returns the 1-line prompt", async () => {
    const TOKEN = "e".repeat(64);
    const fx = makeHome(); const data = tmp("ho-srv");
    const pre = newStore(data);
    await autoImportChats(pre, {}, { roots: fx.roots });
    const agyId = pre.findThreadByImportedKey(`antigravity:${AGY_ID}`).id;
    pre.addMessage(agyId, { role: "user", text: "local follow-up" }); pre.flushHandoffs();
    const app = await startServer({
      port: 0, dataDir: data, swarmStatePath: path.join(data, "shared-swarm.json"), requireAuth: true, accessToken: TOKEN, homeDir: fx.home, runners,
      discover: async () => ({ at: Date.now(), clis: {}, local: {}, providers: {} }),
      agyRunner: async () => ({ ok: false, error: "agy not installed", buckets: {}, providers: {} }),
      telemetryPaths: { claudeRl: path.join(data, "n1.json"), fableRl: path.join(data, "n2.json"), codexRl: path.join(data, "n3.json"), codexSessions: path.join(data, "ns") },
      metricsOptions: { gpuSampler: { start() {}, stop() {}, latest: () => null }, intervalMs: 50 },
      hardwareOptions: { probe: async () => ({ cpuModel: "Test CPU", cpuCores: 8, totalRamGb: 32, gpuModel: "Test GPU", vramTotalGb: 16, platform: "test", detectedAt: 1 }), freemem: () => 24 * GB, totalmem: () => 32 * GB, gpuLiveProbe: async () => ({ gpuPct: null, vramUsed: null }), gpuCacheMs: 0 },
      guardOptions: { launchStaggerMs: 0 }, keystoreOptions: { protector: "aes" }, startScheduler: false, liveSyncOptions: false,
    });
    const get = async (p, token = TOKEN) => { const res = await fetch(`${app.url}${p}`, { headers: token ? { "x-hivemind-token": token } : {} }); let d = null; try { d = await res.json(); } catch { d = null; } return { status: res.status, data: d }; };
    try {
      assert.equal((await get(`/api/threads/${agyId}/handoff`, null)).status, 401);
      assert.equal((await get(`/api/threads/${agyId}/handoff`, "0".repeat(64))).status, 401);
      assert.equal((await get("/api/threads/thr_missing/handoff")).status, 404);
      const r = await get(`/api/threads/${agyId}/handoff`);
      assert.equal(r.status, 200);
      assert.deepEqual(Object.keys(r.data).sort(), ["newTurnsCount", "ok", "path", "prompt", "updatedAt"]);
      assert.equal(r.data.ok, true); assert.equal(r.data.newTurnsCount, 1);
      assert.equal(r.data.path, path.join(data, HANDOFF_DIR, `${AGY_ID}.md`));
      assert.equal(r.data.prompt, `Catch up on what we worked on in Hivemind Desktop by reading: ${r.data.path}`);
      assert.equal(r.data.prompt, handoffPrompt(r.data.path)); assert.ok(!/[\r\n]/.test(r.data.prompt), "one line");
      assert.ok(fs.readFileSync(r.data.path, "utf8").includes("local follow-up"));
      // on demand for any thread (a native one too)
      const native = app.store.addThread({ title: "Native" });
      const n2 = await get(`/api/threads/${native.id}/handoff`);
      assert.equal(n2.status, 200); assert.equal(path.basename(n2.data.path), `${native.id}.md`);
      assert.equal(readHandoffIndex(data)[0].threadId, native.id);
    } finally { await app.close(); }
  });

  test("UI: thread right-click menu has 'Copy Catch-Up for Antigravity' -> GET handoff + clipboard + toast", () => {
    const calls = [];
    const items = threadMenu({ id: "t1", title: "T" }, { copyHandoff: (t) => calls.push(t.id) });
    const item = items.find((i) => i && i.label === "Copy Catch-Up for Antigravity");
    assert.ok(item, "menu item present");
    const labels = items.map((i) => (typeof i === "string" ? i : i.label));
    assert.equal(labels.indexOf("Copy Catch-Up for Antigravity"), labels.indexOf("Export as Markdown") + 1, "sits next to Export as Markdown");
    item.action(); assert.deepEqual(calls, ["t1"]);
    const app = read("web", "app.js");
    assert.match(app, /copyHandoff: \(t\) => copyHandoffPrompt\(t\)/);
    assert.match(app, /api\(`\/api\/threads\/\$\{encodeURIComponent\(t\.id\)\}\/handoff`\)/);
    assert.match(app, /copyText\(r\.prompt, `Antigravity catch-up link \(\$\{n\} new turn/);
    const log = read("CHANGELOG.md"); const v = log.slice(log.indexOf("## v1.2.8"), log.indexOf("## v1.2.7"));
    assert.ok(v.includes("Antigravity Catch-Up Handoff") && v.includes("latest.json"));
    assert.ok(read("docs", "TUTORIAL.md").includes("Copy\nCatch-Up for Antigravity") || read("docs", "TUTORIAL.md").includes("Copy Catch-Up for Antigravity"));
    assert.doesNotMatch(read("server", "handoff.mjs"), /\.gemini|antigravity[\\/]brain/, "never targets Antigravity's own folders");
  });
});

describe("v1.2.8 UI + docs + hard constraints", () => {
  test("panel helpers: relative times, result summary, per-CLI rows + Sync now (pure HTML)", () => {
    assert.equal(syncAgo(null), "never"); assert.equal(syncAgo(1000, 3000), "just now"); assert.equal(syncAgo(0 + 1, 1 + 42_000), "42 s ago"); assert.equal(syncAgo(1, 1 + 5 * 60_000), "5 min ago");
    assert.equal(syncResultText({ imported: 2, updated: 3 }), "2 new · 3 updated"); assert.equal(syncResultText({}), "Up to date"); assert.equal(syncResultText({ disabled: true }), "Paused");
    const html = liveSyncPanelHtml({ enabled: true, lastSyncAt: 1, lastResult: { updated: 1 }, sources: { claude: { enabled: true, defaultDir: "~/.claude/projects", customDir: "", threads: 4, folders: [{ exists: true }], lastSyncAt: 1 } } }, { now: 2, canBrowse: true });
    for (const must of ["Live Folder Sync", 'data-ls-enabled', 'data-ls-toggle="claude"', 'data-ls-toggle="codex"', 'data-ls-toggle="antigravity"', 'data-ls-browse="claude"', 'data-ls-edit="claude"', "data-ls-now", "Folder found", "Folder not found", "4 chats", "Sync now", "Last synced"]) assert.ok(html.includes(must), must);
    assert.ok(!liveSyncPanelHtml({ enabled: true, sources: {} }, { canBrowse: false }).includes("data-ls-browse"), "Browse… only inside the desktop app");
  });

  test("wired: Settings + ↓ Import modal mount the panel; SSE `sync` refreshes; opening an imported thread syncs it", () => {
    const sm = read("web", "settings_modal.js"); const im = read("web", "chat_import_modal.js"); const app = read("web", "app.js"); const srv = read("server", "index.mjs");
    assert.match(sm, /data-livesync><h3>Live Folder Sync<\/h3>/); assert.match(sm, /mountLiveSyncPanel\(c\.querySelector\("\[data-ls-host\]"\)/);
    assert.match(im, /mountLiveSyncPanel\(lsHost/);
    assert.match(app, /on\("sync", \(d\) => \{ refreshSoon\(\);/);
    assert.match(app, /api\(`\/api\/sync\/thread\/\$\{encodeURIComponent\(id\)\}`, \{\}\)/);
    assert.match(app, /function openThread\(id\) \{[\s\S]*?syncOpenedThread\(id\);/);
    for (const r of ['p === "/api/sync/status"', 'p === "/api/sync/now"', 'p === "/api/sync/config"', "\\/api\\/sync\\/thread\\/"]) assert.ok(srv.includes(r), r);
    assert.match(read("server", "state_store.mjs"), /patch\.titleCustomized = true/);
  });

  test("zero `overflow-x: auto|scroll` anywhere in the stylesheet; long folder paths ellipsize", () => {
    const css = read("web", "styles.css");
    assert.doesNotMatch(css, /overflow-x\s*:\s*(?:auto|scroll)/);
    assert.doesNotMatch(css, /overflow\s*:\s*(?:auto|scroll)\s+(?:auto|scroll)/);
    assert.match(css, /\.ls-path \{[^}]*text-overflow: ellipsis/);
  });

  test("version synced everywhere; CHANGELOG v1.2.8; zero npm dependencies; suite wired into npm test", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
    assert.match(JSON.parse(read("src-tauri", "tauri.conf.json")).version, /^\d+\.\d+\.\d+$/);
    assert.match(read("src-tauri", "Cargo.toml"), /^version = "\d+\.\d+\.\d+"$/m);
    assert.match(read("src-tauri", "Cargo.lock"), /name = "hivemind-desktop"\r?\nversion = "\d+\.\d+\.\d+"/);
    assert.match(read("README.md"), /CHANGELOG\.md/);
    const log = read("CHANGELOG.md");
    assert.match(log, /^## v1\.2\.8$/m);
    const v = log.slice(log.indexOf("## v1.2.8"), log.indexOf("## v1.2.7"));
    for (const must of ["Live Folder Sync", "Read-only", "live_sync_index.json", "Sync now", "Import Chats"]) assert.ok(v.includes(must), must);
    for (const k of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) assert.equal(pkg[k], undefined, k);
    assert.match(pkg.scripts.test, /tests\/v128_live_sync_installer\.test\.mjs/);
  });

  test("privacy: zero personal names, paths, handles or secrets in the v1.2.8 files", () => {
    const terms = new Set();
    const add = (v) => { const t = String(v || "").trim().toLowerCase(); if (t.length >= 3 && !/\s/.test(t) && !["user", "admin", "runner", "root", "owner", "test", "build"].includes(t)) terms.add(t); };
    try { add(os.userInfo().username); } catch { /* none */ }
    add(path.basename(os.homedir()));
    const files = ["server/live_sync.mjs", "server/chat_import.mjs", "server/state_store.mjs", "server/index.mjs", "server/handoff.mjs", "web/live_sync_panel.js", "web/menu_items.js", "docs/TUTORIAL.md", "web/app.js", "web/settings_modal.js", "web/chat_import_modal.js", "web/styles.css", "src-tauri/nsis/hooks.nsh", "CHANGELOG.md", "README.md", "docs/FAQ.md", "tests/v128_live_sync_installer.test.mjs"];
    for (const f of files) {
      const src = read(...f.split("/")).toLowerCase();
      for (const t of terms) assert.ok(!new RegExp(`\\b${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(src), `${f} contains a personal term`);
      assert.doesNotMatch(src, /[a-z]:\\users\\|\/home\/[a-z]|sk-ant-[a-z0-9]|ghp_[a-z0-9]{20}/, f);
      assert.ok(!src.includes(["2", "cord"].join("")), f);
    }
  });
});
