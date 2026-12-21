// v2.4.5 Wave A: Live Sync metadata comparison, backup snapshot digest cache, parallel check.mjs, linear
// renderChat() preceding-user lookup.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { mergeSyncedMessages, stableStringify } from "../server/state_store.mjs";
import { precedingUserIndexes } from "../web/chat_turns.js";
import { publishSyncSnapshot, listSyncSnapshots, inspectEncryptedBackup, decryptBackupFile, clearBackupDigestCache, backupDigestCacheStats, DIGEST_CACHE_MAX, DIGEST_CACHE_TTL_MS } from "../server/backup_sync.mjs";
import { capPickTarget } from "../web/capability_picker.js";
import { blockAfter, indexRepo, readSourceText, normalizeEol } from "./guards/_scan.mjs";
import { classifyTest, RUN_MODES, tierFiles } from "../scripts/test_tiers.mjs";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v245-a-"));
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* Windows may hold a handle briefly */ } });
let tmpN = 0;
const tmp = (name) => { const d = path.join(tmpRoot, `${name}-${++tmpN}`); fs.mkdirSync(d, { recursive: true }); return d; };

const imp = (id, role, text, at, meta = {}) => ({ id, role, text, at, meta: { imported: true, source: "claude", ...meta } });

test("Live Sync: same-length metadata update (durationMs 1200 -> 1500) is applied, not dropped", () => {
  const cur = [imp("m1", "user", "hi", 1000), imp("m2", "assistant", "hello", 2000, { durationMs: 1200 })];
  const fresh = [imp("x1", "user", "hi", 1000), imp("x2", "assistant", "hello", 2000, { durationMs: 1500 })];
  const r = mergeSyncedMessages(cur, fresh);
  assert.equal(r.changed, true);
  assert.equal(r.list[1].meta.durationMs, 1500);
  assert.equal(r.list[1].id, "m2"); // unchanged turn keeps its id
});

test("Live Sync: same-length text change on a stable id is detected", () => {
  const cur = [imp("m1", "user", "abc", 1000)];
  const fresh = [{ ...imp("m1", "user", "abd", 1000) }];
  assert.equal(mergeSyncedMessages(cur, fresh).changed, true);
});

test("Live Sync: key-order-only meta differences cause no false churn", () => {
  const cur = [imp("m1", "assistant", "ok", 1000, { durationMs: 5, steps: [{ a: 1, b: 2 }] })];
  const reordered = { ...cur[0], meta: { steps: [{ b: 2, a: 1 }], durationMs: 5, source: "claude", imported: true } };
  const r = mergeSyncedMessages(cur, [reordered]);
  assert.equal(r.changed, false);
});

test("Live Sync: identical transcript is unchanged; status/cost same-length edits are changes", () => {
  const cur = [imp("m1", "assistant", "ok", 1000, { status: "done", cost: 0.12 })];
  assert.equal(mergeSyncedMessages(cur, [imp("m1", "assistant", "ok", 1000, { status: "done", cost: 0.12 })]).changed, false);
  assert.equal(mergeSyncedMessages(cur, [imp("m1", "assistant", "ok", 1000, { status: "fail", cost: 0.12 })]).changed, true);
  assert.equal(mergeSyncedMessages(cur, [imp("m1", "assistant", "ok", 1000, { status: "done", cost: 0.13 })]).changed, true);
});

test("stableStringify sorts keys recursively and keeps array order", () => {
  assert.equal(stableStringify({ b: 2, a: { d: [3, { y: 1, x: 2 }], c: null } }), stableStringify({ a: { c: null, d: [3, { x: 2, y: 1 }] }, b: 2 }));
  assert.notEqual(stableStringify([1, 2]), stableStringify([2, 1]));
  assert.equal(stableStringify({ a: undefined, b: 1 }), JSON.stringify({ b: 1 }));
});

// ------------------------------------------------------------------------------------------ backup digest cache
/** Count fs.readFileSync calls on files inside `dir` while `fn` runs. */
function countReads(dir, fn) {
  const orig = fs.readFileSync;
  let reads = 0;
  fs.readFileSync = function (p, ...rest) { if (typeof p === "string" && path.resolve(p).startsWith(path.resolve(dir))) reads++; return orig.call(this, p, ...rest); };
  try { return { value: fn(), reads: () => reads }; } finally { fs.readFileSync = orig; }
}

test("listSyncSnapshots(): unchanged snapshots are never re-read / re-hashed; size or mtime change invalidates", async () => {
  clearBackupDigestCache();
  const PW = "correct horse battery";
  const data = tmp("data"); fs.writeFileSync(path.join(data, "state.json"), JSON.stringify({ version: 1, settings: {}, projects: [], threads: [], messages: {}, workers: [] }));
  const sync = tmp("sync");
  for (let r = 1; r <= 3; r++) await publishSyncSnapshot({ dataDir: data, syncDir: sync, password: PW, deviceId: "dev_aaaaaaaaaaaa", revision: r, now: () => 1_800_000_000_000 + r });
  const cold = countReads(sync, () => listSyncSnapshots(sync));
  assert.equal(cold.value.length, 3);
  assert.equal(cold.reads(), 3, "cold listing reads each snapshot once");
  for (const s of cold.value) assert.equal(s.sha256, crypto.createHash("sha256").update(fs.readFileSync(s.filePath)).digest("hex"));

  const warm = countReads(sync, () => listSyncSnapshots(sync));
  assert.equal(warm.reads(), 0, "warm listing re-reads nothing");
  assert.deepEqual(warm.value, cold.value, "identical API shape and values from the cache");
  warm.value[0].sha256 = "mutated"; // callers can never poison the cache
  assert.equal(listSyncSnapshots(sync)[0].sha256, cold.value[0].sha256);

  // size change (appended byte) -> re-read + new digest
  const target = cold.value[1].filePath;
  fs.appendFileSync(target, Buffer.from([0x00]));
  const grown = countReads(sync, () => listSyncSnapshots(sync));
  assert.equal(grown.reads(), 1, "only the changed snapshot is re-read");
  const g = grown.value.find((x) => x.filePath === target);
  assert.equal(g.bytes, cold.value[1].bytes + 1);
  assert.notEqual(g.sha256, cold.value[1].sha256);

  // mtime-only change (same size) -> re-read
  const other = cold.value[2].filePath;
  const st = fs.statSync(other);
  fs.utimesSync(other, st.atime, new Date(st.mtimeMs + 5000));
  const touched = countReads(sync, () => listSyncSnapshots(sync));
  assert.equal(touched.reads(), 1, "an mtime change invalidates the cached digest");

  // explicit inspect and decrypt always read + hash the full file, even when the listing cache is warm
  const explicit = countReads(sync, () => inspectEncryptedBackup(other));
  assert.equal(explicit.reads(), 1);
  assert.equal(explicit.value.sha256, crypto.createHash("sha256").update(fs.readFileSync(other)).digest("hex"));
  const dec = await decryptBackupFile({ filePath: other, password: PW });
  assert.equal(dec.sha256, explicit.value.sha256);

  // a deleted snapshot disappears from the listing at once
  fs.unlinkSync(target);
  assert.equal(listSyncSnapshots(sync).length, 2);
});

// ------------------------------------------------------------------------------------- renderChat() linear lookup
/** Reference copy of web/app.js findPrecedingUserIndex() (app.js needs a DOM, so the contract is pinned here). */
const refPreceding = (list, replyIndex) => { for (let i = Math.min(list.length - 1, replyIndex - 1); i >= 0; i--) if (list[i]?.role === "user") return i; return -1; };

test("precedingUserIndexes() matches findPrecedingUserIndex() for every index (random + edge threads)", () => {
  const roles = ["user", "assistant", "queen", "worker", "system"];
  let seed = 7; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const cases = [[], [{ role: "assistant" }], [{ role: "user" }], [null, { role: "user" }, undefined, { role: "queen" }]];
  for (let c = 0; c < 200; c++) cases.push(Array.from({ length: Math.floor(rnd() * 40) }, () => ({ role: roles[Math.floor(rnd() * roles.length)] })));
  for (const list of cases) {
    const got = precedingUserIndexes(list);
    assert.equal(got.length, list.length);
    list.forEach((_, i) => assert.equal(got[i], refPreceding(list, i), `index ${i}`));
  }
  assert.deepEqual(precedingUserIndexes(null), []);
});

test("precedingUserIndexes() is linear on a 20k assistant-heavy thread", () => {
  const msgs = [{ role: "user" }, ...Array.from({ length: 20000 }, () => ({ role: "assistant" }))];
  const t0 = performance.now();
  const got = precedingUserIndexes(msgs);
  assert.ok(performance.now() - t0 < 200);
  assert.equal(got[20000], 0);
  assert.equal(got[0], -1);
});

test("renderChat() uses the single forward pass (no per-message backwards scan); signature reconciliation intact", () => {
  const src = fs.readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
  const start = src.indexOf("function renderChat(force = false) {");
  const end = src.indexOf("\nfunction ", start + 10);
  const body = src.slice(start, end);
  assert.ok(start > 0 && end > start);
  assert.match(src, /import \{ precedingUserIndexes \} from "\.\/chat_turns\.js";/);
  assert.match(body, /const prevUser = precedingUserIndexes\(msgs\);/);
  assert.doesNotMatch(body, /findPrecedingUserIndex\(/);
  assert.equal((body.match(/const canRegen = prevUser\[mi\] >= 0;/g) || []).length, 3);
  assert.match(body, /const sigs = html\.map\(chatPartSig\);/);
  assert.match(body, /if \(sigs\[i\] === prev\[i\]\) continue;/);
  assert.match(src, /export function findPrecedingUserIndex\(msgs, replyIndex\)/, "the pure helper stays for menus / regenerate");
});

// ------------------------------------------------------------------ deferred draft switch after a mid-send switch
test("a thread switch during a send is finished afterwards: the sent text never lands in (or overwrites) another thread's draft", () => {
  const app = fs.readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
  const fn = (name) => new RegExp(`function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}|function ${name}\\(\\) \\{[^\\n]*\\}`).exec(app)[0];
  const src = [fn("switchDraft"), fn("composerOwner"), fn("settleDraftSwitch"), fn("composerAfterSend")].join("\n");
  const composer = { value: "", dispatchEvent() {} };
  const S = { threadId: "A", sending: false, attachments: [], drafts: new Map(), draftOwner: null };
  const saved = new Map();
  const f = new Function("S", "composer", "renderAttachments", "autosizeComposer", "Event", "composerMemory", "loadComposerHeight",
    `${src}\nreturn { switchDraft, composerOwner, settleDraftSwitch, composerAfterSend };`)(S, composer, () => {}, () => {}, class { constructor(t) { this.type = t; } }, { save: (k, v) => saved.set(k, v) }, () => {});
  const open = (id) => { f.switchDraft(id); S.threadId = id; };
  composer.value = "parked in A"; open("B");
  composer.value = "sent from B"; const sentDraft = composer.value; S.sending = true; const sendThreadId = "B";
  open("A"); // mid-send: deferred
  assert.equal(composer.value, "sent from B"); assert.equal(S.draftOwner, "B"); assert.equal(f.composerOwner(), "B");
  // afterSent: the box still belongs to B, so the sent text leaves it (keepComposer is false)
  const keepComposer = f.composerOwner() !== sendThreadId;
  assert.equal(keepComposer, false);
  composer.value = f.composerAfterSend(sentDraft);
  S.sending = false; f.settleDraftSwitch();
  assert.equal(composer.value, "parked in A", "A gets its own draft back once the send ends");
  assert.equal(S.draftOwner, null);
  assert.equal(S.drafts.has("B"), false, "the sent text is not parked as B's draft");
  open("B"); assert.equal(composer.value, ""); open("A"); assert.equal(composer.value, "parked in A");

  // text typed into the box during the send stays with the thread it was typed for (B), not the open thread
  open("B"); assert.equal(composer.value, ""); composer.value = "second"; S.sending = true; open("A");
  composer.value = "second and more"; composer.value = f.composerAfterSend("second");
  S.sending = false; f.settleDraftSwitch();
  assert.equal(composer.value, "parked in A");
  assert.equal(S.drafts.get("B").text, "and more");
  // switching back to the sender before the send ends needs no deferred move
  open("B"); assert.equal(composer.value, "and more"); S.sending = true; open("A"); open("B"); S.sending = false; f.settleDraftSwitch();
  assert.equal(composer.value, "and more"); assert.equal(S.draftOwner, null);
});

// =============================================================== v2.4.5 Astra 6.3 High sweep of Wave A (12 catches)
const APP_SRC = fs.readFileSync(new URL("../web/app.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");
/** Source of `function <name>(...) { ... }` in web/app.js (async kept), brace-matched with the guard scanner. */
function appFn(name) {
  const m = new RegExp(`(?:async )?function ${name}\\(`).exec(APP_SRC);
  assert.ok(m, `web/app.js: function ${name}() exists`);
  const sig = APP_SRC.indexOf(") {", m.index);
  return APP_SRC.slice(m.index, sig + 2) + blockAfter(APP_SRC, sig + 2);
}
/** Evaluate the named app.js functions against `env` (free identifiers resolve through `with (env)`). */
function loadApp(names, env) {
  const src = names.map(appFn).join("\n");
  // eslint-disable-next-line no-new-func
  return new Function("env", `with (env) {\n${src}\nreturn { ${names.join(", ")} };\n}`)(env);
}
const DRAFT_FNS = ["switchDraft", "composerOwner", "settleDraftSwitch", "enterThreadDraft", "composerAfterSend", "draftAfterSend"];
/** A minimal chat-box world: S, composer, parked drafts and a composerMemory spy. */
function draftWorld(extra = {}) {
  const composer = { value: "", dispatchEvent() {}, focus() {} };
  const S = { threadId: "A", sending: false, attachments: [], drafts: new Map(), draftOwner: null, capPick: null, st: { threads: [{ id: "A" }, { id: "B" }, { id: "X" }, { id: "F" }] } };
  const saved = new Map();
  const row = { hidden: true, innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
  const env = {
    S, composer, Event: class { constructor(t) { this.type = t; } },
    composerMemory: { save: (k, v) => saved.set(k, v), forget: (k) => saved.set(k, null) },
    renderAttachments() {}, autosizeComposer() {}, loadComposerHeight() {},
    $: () => row, requestAnimationFrame() {}, capabilityPickerHtml: () => "<card>", capPickTarget, toast() {},
    ...extra,
  };
  return { S, composer, saved, env };
}

test("Astra P1 #1: a send from an empty New chat (origThreadId null) is cancelled when the chat changes mid-upload or mid-create", async () => {
  const mk = () => {
    const calls = { posts: [], deleted: [], toasts: [] };
    const w = draftWorld({
      voice: { dictating: false }, spellCtl: { flushBeforeSend() {} },
      currentThread: () => null, composerMenu: { relay: { steer: null, draft: false }, flags: {} },
      isBatchCommand: () => false, closeBatchPreview() {}, outgoingAttachments: () => [], outgoingLocalFiles: () => [],
      localStorage: { setItem() {} }, openCapPicker() {}, afterSent: async () => {},
      toast: (t) => calls.toasts.push(t),
      apiDelete: async (u) => { calls.deleted.push(u); },
    });
    w.S.threadId = null; w.composer.value = "hello";
    return { ...w, calls };
  };
  // (a) switched to an existing chat while attachments were uploading
  {
    const w = mk();
    w.env.waitPendingAttachments = async () => { w.S.threadId = "B"; return true; };
    w.env.api = async (u, b) => { w.calls.posts.push(u); return { id: "N" }; };
    const { sendInner } = loadApp(["sendInner", ...DRAFT_FNS], w.env);
    await sendInner();
    assert.deepEqual(w.calls.posts, [], "nothing is created or posted into chat B");
    assert.match(w.calls.toasts.join("\n"), /Send cancelled/);
  }
  // (b) switched while the new thread was being created -> the empty new thread is removed, nothing is posted
  {
    const w = mk();
    w.env.waitPendingAttachments = async () => true;
    w.env.api = async (u) => { w.calls.posts.push(u); if (u === "/api/threads") { w.S.threadId = "B"; return { id: "N" }; } return {}; };
    const { sendInner } = loadApp(["sendInner", ...DRAFT_FNS], w.env);
    await sendInner();
    assert.deepEqual(w.calls.posts, ["/api/threads"]);
    assert.equal(w.S.threadId, "B", "the chat the user switched to stays open");
    assert.deepEqual(w.calls.deleted, ["/api/threads/N"]);
  }
  // (c) no switch: the new chat is created and the message posted to IT
  {
    const w = mk();
    w.env.waitPendingAttachments = async () => true;
    w.env.api = async (u) => { w.calls.posts.push(u); return u === "/api/threads" ? { id: "N" } : { ok: true }; };
    const { sendInner } = loadApp(["sendInner", ...DRAFT_FNS], w.env);
    await sendInner();
    assert.deepEqual(w.calls.posts, ["/api/threads", "/api/threads/N/message"]);
  }
  const body = appFn("sendInner");
  assert.doesNotMatch(body, /origThreadId\s*&&\s*S\.threadId !== origThreadId/);
});

test("Astra P1 #2: New Chat / project + / import mid-send move the box through switchDraft(); the sent text never becomes the new chat's draft", () => {
  const w = draftWorld();
  const f = loadApp(DRAFT_FNS, w.env);
  const open = (id) => { f.enterThreadDraft(id); w.S.threadId = id; };
  w.composer.value = "sent from A"; const sentDraft = w.composer.value; w.S.sending = true;
  open("N"); // New Chat while A's send is in flight
  assert.equal(f.composerOwner(), "A", "the box still belongs to the sending thread");
  const keepComposer = f.composerOwner() !== "A";
  assert.equal(keepComposer, false, "afterSent clears the sent text from the box");
  w.composer.value = f.composerAfterSend(sentDraft);
  w.S.sending = false; f.settleDraftSwitch();
  assert.equal(w.composer.value, "");
  assert.equal(w.S.drafts.has("N"), false, "A's sent text is never saved as the new chat's draft");
  assert.equal(w.S.drafts.has("A"), false);
  // without a send: text typed in A stays parked under A, the new chat opens empty
  w.composer.value = "unsent A"; w.S.threadId = "A"; open("M");
  assert.equal(w.composer.value, ""); assert.equal(w.S.drafts.get("A").text, "unsent A");
  for (const sig of ["async function newChatInProject(", "async function openImportedThread(", "$(\"#addThread\").onclick = async () => {"]) {
    const i = APP_SRC.indexOf(sig); assert.ok(i > 0, sig);
    const body = blockAfter(APP_SRC, APP_SRC.indexOf("{", i + sig.length - 1));
    const sw = body.search(/enterThreadDraft\((?:t|th)\.id\);/); const set = body.search(/S\.threadId = (?:t|th)\.id;/);
    assert.ok(sw >= 0 && set > sw, `${sig} routes through enterThreadDraft() before S.threadId changes`);
  }
});

test("Astra P1 #3: a delayed capability picker restores / clears ONLY its own thread (never the open chat's box)", async () => {
  const setup = (bDraft = "") => {
    const posts = []; const after = [];
    const w = draftWorld({
      api: async (u, b) => { posts.push([u, b]); return { ok: true }; },
      afterSent: async (sent, att, o) => { after.push(o); },
    });
    const f = loadApp([...DRAFT_FNS, "openCapPicker", "closeCapPicker", "restoreCapPickDraft", "clearCapPickParked", "resolveCapPicker"], w.env);
    const open = (id) => { f.switchDraft(id); w.S.threadId = id; };
    if (bDraft) { open("B"); w.composer.value = bDraft; open("A"); }
    w.composer.value = "question for A"; w.S.sending = true;
    open("B"); // switched away mid-send (deferred)
    f.openCapPicker({ threadId: "A", payload: { text: "question for A" }, choice: {}, composerText: "question for A", attachments: [] });
    w.S.sending = false; f.settleDraftSwitch();
    assert.equal(w.composer.value, bDraft, "B gets its own box back");
    assert.equal(w.S.drafts.get("A").text, "question for A", "A's unsent message is parked under A");
    return { ...w, f, posts, after };
  };
  // Cancel: B's empty box stays empty; the message stays parked under A
  {
    const w = setup("");
    w.f.closeCapPicker({ restore: true });
    assert.equal(w.composer.value, "", "A's text is never inserted into B's empty box");
    assert.equal(w.S.drafts.get("A").text, "question for A");
  }
  // Cancel after A's parked draft was lost: it is put back under A, still not into B
  {
    const w = setup("");
    w.S.drafts.delete("A");
    w.f.closeCapPicker({ restore: true });
    assert.equal(w.composer.value, ""); assert.equal(w.S.drafts.get("A").text, "question for A");
  }
  // Accept: sent to A; A's parked copy is cleared (no accidental re-send); B's box untouched
  {
    const w = setup("b draft");
    await w.f.resolveCapPicker({ bypass: true });
    assert.equal(w.posts[0][0], "/api/threads/A/message");
    assert.equal(w.after[0].keepComposer, true, "B's box is kept");
    assert.equal(w.composer.value, "b draft");
    assert.equal(w.S.drafts.has("A"), false, "A's parked payload is gone after it was sent");
    assert.equal(w.saved.get("A"), null);
  }
  // Accept after typing more under A: only the sent prefix leaves A's parked draft
  {
    const w = setup("");
    w.S.drafts.get("A").text = "question for A and a follow-up";
    await w.f.resolveCapPicker({ bypass: true });
    assert.equal(w.S.drafts.get("A").text, "and a follow-up");
  }
  // Same thread (no switch): the old behaviour - Cancel refills the empty box
  {
    const w = draftWorld();
    const f = loadApp([...DRAFT_FNS, "openCapPicker", "closeCapPicker", "restoreCapPickDraft", "clearCapPickParked"], w.env);
    f.openCapPicker({ threadId: "A", payload: {}, choice: {}, composerText: "again", attachments: [] });
    w.composer.value = ""; f.closeCapPicker({ restore: true });
    assert.equal(w.composer.value, "again");
  }
});

test("Astra P2 #4: an unrelated split-pane fork never steals the main composer from an in-flight send", () => {
  const run = (owner) => {
    const w = draftWorld({ setTab() {}, toast() {} });
    const f = loadApp([...DRAFT_FNS, "openForkedThread"], w.env);
    w.env.openThread = (id) => { f.switchDraft(id); w.S.threadId = id; };
    w.S.threadId = "X"; w.composer.value = "typed for X"; w.S.sending = true;
    const r = f.openForkedThread({ forkedFromImported: true, threadId: "F" }, owner === undefined ? undefined : { ownerThreadId: owner });
    return { ...w, r };
  };
  const pane = run(undefined); // split-pane imported-chat reply (no owner)
  assert.equal(pane.r, true);
  assert.equal(pane.S.draftOwner, "X", "the box still belongs to X, not the pane's fork");
  const other = run("I"); // a main send from another thread does not own this box
  assert.equal(other.S.draftOwner, "X");
  const own = run("X"); // the owning main-composer send forked: the box moves with its fork
  assert.equal(own.S.draftOwner, "F");
  assert.match(APP_SRC, /openForkedThread\(sent, \{ ownerThreadId: threadId \}\)/);
  assert.match(appFn("afterSent"), /openForkedThread\(sent, \{ ownerThreadId: threadId \}\)/);
});

// ------------------------------------------------------------------ backup digest cache (Astra P2 #5, #6, P3 #12)
async function oneSnapshot(name) {
  const PW = "correct horse battery";
  const data = tmp(`${name}-data`); fs.writeFileSync(path.join(data, "state.json"), JSON.stringify({ version: 1, settings: {}, projects: [], threads: [], messages: {}, workers: [] }));
  const sync = tmp(`${name}-sync`);
  const r = await publishSyncSnapshot({ dataDir: data, syncDir: sync, password: PW, deviceId: "dev_bbbbbbbbbbbb", revision: 1, now: () => 1_800_000_000_000 });
  return { sync, filePath: r.filePath, filename: r.filename, PW };
}

test("Astra P2 #5: BigInt ns fingerprint, invalid results never cached, bounded TTL revalidation, replaced file detected", async () => {
  clearBackupDigestCache();
  const { sync, filePath } = await oneSnapshot("ttl");
  const t0 = 2_000_000_000_000;
  assert.equal(countReads(sync, () => inspectEncryptedBackup(filePath, { useCache: true, now: t0 })).reads(), 1);
  assert.equal(countReads(sync, () => inspectEncryptedBackup(filePath, { useCache: true, now: t0 + DIGEST_CACHE_TTL_MS - 1 })).reads(), 0, "fresh hit");
  assert.equal(countReads(sync, () => inspectEncryptedBackup(filePath, { useCache: true, now: t0 + DIGEST_CACHE_TTL_MS })).reads(), 1, "expired -> revalidated");
  assert.equal(countReads(sync, () => inspectEncryptedBackup(filePath, { useCache: true, now: t0 + 1 })).reads(), 1, "a clock that went backwards revalidates");
  assert.ok(DIGEST_CACHE_TTL_MS > 0 && DIGEST_CACHE_TTL_MS <= 60_000);

  // an invalid snapshot is re-checked every time (never cached)
  const bad = path.join(sync, "hmd-sync-dev_bbbbbbbbbbbb-r9.hmdbackup"); fs.writeFileSync(bad, "not a backup at all");
  for (let i = 0; i < 2; i++) {
    const c = countReads(sync, () => inspectEncryptedBackup(bad, { useCache: true, now: t0 }));
    assert.equal(c.value.valid, false); assert.equal(c.reads(), 1);
  }
  // later made valid with the same name: the listing sees the valid content at once (no stale "invalid" entry)
  fs.copyFileSync(filePath, bad);
  assert.equal(inspectEncryptedBackup(bad, { useCache: true, now: t0 }).valid, true);

  // a different file renamed over the snapshot (same size, same mtime) is a cache miss (ino / ctime changed)
  const st = fs.statSync(filePath);
  const twin = path.join(sync, "twin.tmp");
  const buf = fs.readFileSync(filePath); buf[buf.length - 1] ^= 0xff; fs.writeFileSync(twin, buf);
  fs.utimesSync(twin, st.atime, st.mtime);
  inspectEncryptedBackup(filePath, { useCache: true, now: t0 });
  fs.renameSync(twin, filePath);
  const swapped = countReads(sync, () => inspectEncryptedBackup(filePath, { useCache: true, now: t0 }));
  assert.equal(swapped.reads(), 1);
  assert.equal(swapped.value.sha256, crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex"));

  const src = fs.readFileSync(new URL("../server/backup_sync.mjs", import.meta.url), "utf8");
  assert.match(src, /fs\.statSync\(fp, \{ bigint: true \}\)/);
  assert.match(src, /\$\{st\.dev\}:\$\{st\.ino\}:\$\{st\.size\}:\$\{st\.mtimeNs\}:\$\{st\.ctimeNs\}/);
});

test("Astra P2 #6: listSyncSnapshots() rejects symlinks / reparse points and realpath escapes before reading or caching", async () => {
  clearBackupDigestCache();
  const { sync, filePath } = await oneSnapshot("link");
  const outside = tmp("outside");
  const outsideFile = path.join(outside, "foreign.hmdbackup"); fs.copyFileSync(filePath, outsideFile);
  const linkName = path.join(sync, "hmd-sync-dev_bbbbbbbbbbbb-r7-1800000000007.hmdbackup");
  assert.equal(listSyncSnapshots(sync).length, 1);

  // real symlink when this machine allows creating one (Windows needs Developer Mode / admin)
  let linked = false;
  try { fs.symlinkSync(outsideFile, linkName, "file"); linked = true; } catch { /* EPERM: covered by the simulation below */ }
  if (linked) {
    const c = countReads(outside, () => listSyncSnapshots(sync));
    assert.equal(c.value.length, 1, "the symlinked snapshot is ignored"); assert.equal(c.reads(), 0, "its target is never read");
    fs.unlinkSync(linkName);
  }
  // simulated reparse point (lstat reports a link) and a simulated canonical-path escape
  fs.copyFileSync(filePath, linkName);
  const origLstat = fs.lstatSync; const origReal = fs.realpathSync.native;
  try {
    fs.lstatSync = function (p, ...rest) { const s = origLstat.call(this, p, ...rest); if (path.resolve(String(p)) === path.resolve(linkName)) s.isSymbolicLink = () => true; return s; };
    assert.equal(listSyncSnapshots(sync).length, 1, "a reparse point is skipped");
    fs.lstatSync = origLstat;
    fs.realpathSync.native = function (p, ...rest) { return path.resolve(String(p)) === path.resolve(linkName) ? origReal.call(this, outsideFile) : origReal.call(this, p, ...rest); };
    const c = countReads(sync, () => listSyncSnapshots(sync));
    assert.equal(c.value.length, 1, "a file resolving outside the sync folder is skipped");
    assert.ok(!c.value.some((x) => x.filePath === linkName));
  } finally { fs.lstatSync = origLstat; fs.realpathSync.native = origReal; }
  assert.equal(listSyncSnapshots(sync).length, 2, "a genuine regular file inside the folder is listed");
});

test("Astra P3 #12: listing more files than the cache holds never thrashes (hits are kept, LRU refreshed, bounded)", async () => {
  clearBackupDigestCache();
  const { filePath } = await oneSnapshot("many");
  const dir = tmp("many-copies");
  const n = DIGEST_CACHE_MAX + 1;
  const files = Array.from({ length: n }, (_, i) => { const p = path.join(dir, `c${i}.hmdbackup`); fs.copyFileSync(filePath, p); return p; });
  const t0 = 2_100_000_000_000;
  const pass = (now) => countReads(dir, () => { for (const p of files) inspectEncryptedBackup(p, { useCache: true, now }); }).reads();
  assert.equal(pass(t0), n, "cold pass reads everything");
  assert.equal(backupDigestCacheStats().size, DIGEST_CACHE_MAX, "bounded");
  assert.equal(pass(t0 + 1), 1, "a repeated listing re-reads only the one file that did not fit (old LRU re-read all of them)");
  assert.equal(pass(t0 + 2), 1);
  assert.equal(backupDigestCacheStats().size, DIGEST_CACHE_MAX);
  assert.equal(pass(t0 + DIGEST_CACHE_TTL_MS + 5), n, "after the TTL every entry is revalidated");
  assert.equal(backupDigestCacheStats().size, DIGEST_CACHE_MAX);
});

// --------------------------------------------------------------------------------------------- P2 #7 CRLF checkouts
test("Astra P2 #7: guard sources are read LF-normalized, so a CRLF checkout passes the same guard regexes and anchors", () => {
  const root = tmp("crlf");
  const rels = ["web/app.js", "server/backup_sync.mjs", "tests/guards/data_safety.guard.mjs"];
  for (const rel of rels) {
    const lf = fs.readFileSync(new URL(`../${rel}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
    fs.mkdirSync(path.join(root, path.dirname(rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), lf.replace(/\n/g, "\r\n"));
  }
  const idx = indexRepo(root);
  for (const rel of rels) {
    const text = idx.get(rel);
    assert.ok(!text.includes("\r"), `${rel} has no CR after indexing`);
    assert.equal(text, normalizeEol(fs.readFileSync(new URL(`../${rel}`, import.meta.url), "utf8")));
  }
  assert.match(idx.get("web/app.js"), /function switchDraft\(toTid\) \{\n/);
  assert.equal(readSourceText(path.join(root, rels[0])), idx.get(rels[0]));
  const m6 = fs.readFileSync(new URL("./milestone6_v12.test.mjs", import.meta.url), "utf8");
  assert.match(m6, /const read = \(\.\.\.p\) => fs\.readFileSync\(path\.join\(ROOT, \.\.\.p\), "utf8"\)\.replace\(\/\\r\\n\/g, "\\n"\)/);
});

// ---------------------------------------------------------------------------- P2 #8 / #9 test tiers, P3 #10 restore
test("Astra P2 #8/#9: listener suites run in integration; test:all runs every tier shell-free; scripts.test stays the registry", () => {
  const tiers = tierFiles();
  for (const f of ["tests/v24_wave_c2_wiring.test.mjs", "tests/v242_wave4_v2_hardening.test.mjs", "tests/v200_phase6_remote_gw.test.mjs"]) {
    assert.ok(tiers.integration.includes(f), `${f} is integration`);
    assert.ok(!tiers.fast.includes(f));
  }
  assert.equal(classifyTest("const srv = createPeerSyncServer({ state });"), "integration");
  assert.equal(classifyTest("const gw = createRemoteGatewayServer({});"), "integration");
  assert.equal(classifyTest("server.listen(0)"), "integration");
  assert.equal(classifyTest("assert.equal(1, 1)"), "fast");
  assert.deepEqual([...RUN_MODES], ["fast", "integration", "browser", "all"]);
  const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.scripts["test:all"], "node scripts/test_tiers.mjs all");
  assert.match(pkg.scripts.test, /^node --test tests\/version_sync\.test\.mjs /, "npm test stays the one registry");
  assert.ok(pkg.scripts.test.includes("tests/v245_wave_a_fixes.test.mjs"));
  const tsrc = fs.readFileSync(new URL("../scripts/test_tiers.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(tsrc, /shell\s*:\s*true/);
  assert.match(tsrc, /spawnSync\(process\.execPath, \["--test", `--test-concurrency=\$\{tierConcurrency\(t\)\}`, \.\.\.tiers\[t\]\]/);
});

test("Astra P3 #10: the renderExtensions() assertion is live again and matches settings_modal.js", () => {
  const m6 = fs.readFileSync(new URL("./milestone6_v12.test.mjs", import.meta.url), "utf8");
  assert.ok(m6.split("\n").some((l) => /^\s*assert\.match\(sm, \/renderExtensions\\\(c\\\.querySelector/.test(l)), "on its own line, not in a comment");
  const sm = fs.readFileSync(new URL("../web/settings_modal.js", import.meta.url), "utf8");
  assert.match(sm, /renderExtensions\(c\.querySelector\("\[data-ext-main\]"\), \{ api, apiDelete, toast/);
});

// ---------------------------------------------------------------------------------------- P3 #11 stableStringify
test("Astra P3 #11: stableStringify() keeps own __proto__ keys as data and survives cycles", () => {
  const withProto = JSON.parse('{"b":1,"__proto__":{"polluted":true},"a":2}');
  const out = stableStringify(withProto);
  assert.equal(out, '{"__proto__":{"polluted":true},"a":2,"b":1}');
  assert.equal(({}).polluted, undefined, "no prototype was mutated");
  assert.notEqual(stableStringify(withProto), stableStringify({ a: 2, b: 1 }), "a __proto__ change is a real difference");
  const cyc = { b: 1 }; cyc.self = cyc; cyc.list = [cyc, { deep: cyc }];
  assert.equal(stableStringify(cyc), '{"b":1,"list":["[Circular]",{"deep":"[Circular]"}],"self":"[Circular]"}');
  const shared = { k: 1 };
  assert.equal(stableStringify({ y: shared, x: shared }), '{"x":{"k":1},"y":{"k":1}}', "shared non-cyclic refs are not cycles");
  assert.equal(stableStringify({ d: new Date(0), f() {}, u: undefined, arr: [undefined, () => 1] }), JSON.stringify({ arr: [null, null], d: new Date(0) }));
  assert.equal(stableStringify(null), "null"); assert.equal(stableStringify("x"), '"x"');
  const metaCycle = { durationMs: 5 }; metaCycle.again = metaCycle;
  const r = mergeSyncedMessages([imp("m1", "assistant", "ok", 1, { x: 1 })], [{ ...imp("m1", "assistant", "ok", 1), meta: metaCycle }]);
  assert.equal(r.changed, true, "mergeSyncedMessages never overflows on a cyclic meta");
});
