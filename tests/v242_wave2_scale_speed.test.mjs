// v2.4.2 Wave 2 — real-scale speed (3-AI real-profile stress audit M1 / M2 / M3):
//   M1 (DAT-06) incremental per-row SQLite writes: addMessage() / upsertWorker() on a 52-thread / 5,172-message
//      database write only the changed rows (never writeFullState()) and persist identically across a reopen
//   M3 (DAT-08) GET /api/state?compact=1 slims inactive threads + old bee output; refreshState()'s sequence guard
//      drops stale out-of-order responses
//   M2 (DAT-07) browser_data.json is compact + debounced, download progress never hits disk, flush() on shutdown
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StateStore, compactWorkerForDisk, compactMessageTail, compactWorkersForState, COMPACT_TAIL_MESSAGES, COMPACT_OUTPUT_HEAD, COMPACT_FULL_FINISHED_WORKERS } from "../server/state_store.mjs";
import { DB_FILENAME, openDatabase, readFullState, canonicalJson, writeRowsIncremental } from "../server/db_store.mjs";
import { createBrowserStore, BROWSER_SAVE_DEBOUNCE_MS } from "../server/browser_store.mjs";
import { createRefreshSequencer, compactStateUrl, threadMessagesComplete, completeThreadIds, mergeLoadedMessages } from "../web/state_refresh.js";
import { createVisitCoalescer, shouldPersistDownload } from "../web/browser_data.js";
import { startServer } from "../server/index.mjs";
import { AUTO_COMPACT_PRESETS } from "../server/context_meter.mjs";

const tmpRoot = fs.mkdtempSync(path.join(process.env.HMD_PROOF_TMP || os.tmpdir(), "hmd-v242-w2-"));
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* best effort */ } });
let seq = 0;
const tmp = (tag) => { const d = path.join(tmpRoot, `${tag}-${++seq}`); fs.mkdirSync(d, { recursive: true }); return d; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const THREADS = 52;
const MESSAGES = 5172; // the audited real-profile scale
const WORKERS = 500;

/** A fresh SQLite store seeded with 52 threads / 5,172 messages / 500 finished bees (one bulk write). */
function seededSqliteStore(dir) {
  const store = new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "swarm.json"), storage: "sqlite", handoffDelayMs: 60_000 });
  const now = Date.now() - 86_400_000;
  let n = 0;
  for (let t = 0; t < THREADS; t++) {
    const id = `thr_scale${String(t).padStart(3, "0")}`;
    store.state.threads.push({ id, projectId: null, title: `Scale thread ${t}`, createdAt: now, updatedAt: now + t, permissionMode: null, directModel: null });
    const per = Math.floor(MESSAGES / THREADS) + (t < MESSAGES % THREADS ? 1 : 0);
    store.state.messages[id] = Array.from({ length: per }, (_, i) => ({ id: `msg_s${t}_${i}`, threadId: id, role: i % 2 ? "queen" : "user", text: `message ${n++} of thread ${t} `.repeat(12), meta: i % 37 === 5 ? { permission: { id: `p${i}`, kind: "web_search", status: "allowed" } } : {}, at: now + i }));
  }
  for (let w = 0; w < WORKERS; w++) store.state.workers.push({ id: `w_scale_${w}`, threadId: `thr_scale${String(w % THREADS).padStart(3, "0")}`, status: "done", task: `task ${w}`, output: `result ${w}\n${"x".repeat(2000)}`, startedAt: now + w, endedAt: now + w + 10, updatedAt: now + w + 10 });
  store.save(); // the one bulk write (initial import)
  return store;
}

/** Exactly what writeFullState() would have stored for the store's current state. */
const diskShape = (store) => JSON.parse(JSON.stringify({ ...store.state, workers: store.state.workers.map(compactWorkerForDisk) }));

describe("M1 / DAT-06: incremental per-row SQLite persistence at real scale (52 threads / 5,172 messages / 500 bees)", () => {
  test("addMessage() and 20 upsertWorker() ticks never run a whole-state save, stay fast, and reopen identically", () => {
    const dir = tmp("sqlite-scale");
    const store = seededSqliteStore(dir);
    const total = Object.values(store.state.messages).reduce((s, l) => s + l.length, 0);
    assert.equal(store.state.threads.length, THREADS);
    assert.equal(total, MESSAGES);

    // a whole-state save at this scale, for the record (the old path every message / every 150 ms tick took)
    let t0 = performance.now(); store.save(); const fullMs = performance.now() - t0;

    let fullSaves = 0;
    const realSave = store.save.bind(store);
    store.save = () => { fullSaves++; return realSave(); };

    const tid = "thr_scale007";
    const addTimes = [];
    for (let i = 0; i < 10; i++) {
      t0 = performance.now();
      store.addMessage(tid, { role: i % 2 ? "queen" : "user", text: `incremental reply ${i}`, meta: {} });
      addTimes.push(performance.now() - t0);
    }
    store.upsertWorker({ id: "w_live", threadId: tid, status: "working", task: "stream" }); // new bee: immediate row write
    const tickTimes = [];
    for (let i = 0; i < 20; i++) {
      t0 = performance.now();
      store.upsertWorker({ id: "w_live", output: `streamed ${i}`, pid: 4000 + i }, { defer: false }); // force a row write per tick
      tickTimes.push(performance.now() - t0);
    }
    store.upsertWorker({ id: "w_live", status: "done", output: "final answer" });
    store.updateMessageMeta(tid, store.getMessages(tid)[0].id, { pinnedProbe: true });
    store.setThreadSuggestion(tid, "Next: ship it");
    assert.equal(fullSaves, 0, "routine saves never fall back to writeFullState()");
    const worst = Math.max(...addTimes, ...tickTimes);
    const avg = (a) => a.reduce((s, x) => s + x, 0) / a.length;
    assert.ok(worst < 100, `every incremental write < 100 ms (worst ${worst.toFixed(1)} ms; full save ${fullMs.toFixed(1)} ms)`);
    assert.ok(avg(addTimes) < fullMs, `addMessage avg ${avg(addTimes).toFixed(2)} ms beats a full save (${fullMs.toFixed(1)} ms)`);
    assert.ok(avg(tickTimes) < fullMs, `worker tick avg ${avg(tickTimes).toFixed(2)} ms beats a full save (${fullMs.toFixed(1)} ms)`);

    // byte-for-byte parity: what the DB holds now == what a whole-state write would have stored
    store.flush();
    const expected = diskShape(store);
    const { db } = openDatabase(path.join(dir, DB_FILENAME), { readOnly: true });
    try {
      const onDisk = readFullState(db);
      for (const k of ["threads", "messages", "workers", "projects"]) assert.equal(canonicalJson(onDisk[k]), canonicalJson(expected[k]), `${k} identical on disk`);
      assert.deepEqual(Object.keys(onDisk), Object.keys(expected), "top-level key order kept");
    } finally { db.close(); }
    store.close();

    const reopened = new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "swarm.json"), storage: "sqlite", handoffDelayMs: 60_000 });
    try {
      const list = reopened.getMessages(tid);
      assert.equal(Object.values(reopened.state.messages).reduce((s, l) => s + l.length, 0), MESSAGES + 10);
      assert.equal(list.at(-1).text, "incremental reply 9");
      assert.equal(list[0].meta.pinnedProbe, true);
      assert.equal(reopened.getThread(tid).nextSuggestion, "Next: ship it");
      assert.equal(reopened.getThread(tid).updatedAt, list.at(-1).at);
      const w = reopened.getWorker("w_live");
      assert.equal(w.status, "done"); assert.equal(w.pid, 4019); assert.equal(w.output, "final answer");
      assert.equal(reopened.state.workers.at(-1).id, "w_live", "a new bee row is appended in array order");
    } finally { reopened.close(); }
  });

  test("debounced worker ticks coalesce into one row write; flush() persists them; a brand-new thread's first message is kept", async () => {
    const dir = tmp("sqlite-debounce");
    const store = new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "swarm.json"), storage: "sqlite", saveDebounceMs: 40, handoffDelayMs: 60_000 });
    store.save();
    const t = store.addThread({}); // "New chat" (structural: whole-state write)
    let fullSaves = 0; const realSave = store.save.bind(store); store.save = () => { fullSaves++; return realSave(); };
    store.addMessage(t.id, { role: "user", text: "first words" });
    store.upsertWorker({ id: "w_d", threadId: t.id, status: "working" });
    for (let i = 0; i < 20; i++) store.upsertWorker({ id: "w_d", pid: 100 + i });
    assert.equal(store.saveDirty, true, "ticks are pending");
    assert.equal(store.dirtyWorkers.size, 1, "20 ticks = one dirty row");
    await sleep(120);
    assert.equal(store.saveDirty, false, "the debounce timer wrote them");
    store.upsertWorker({ id: "w_d", pid: 999 });
    store.setContextSettings({ autoCompactAt: AUTO_COMPACT_PRESETS.at(-1) }); // one kv row (upsertKvKey), not a full save
    store.flush(); // DAT-02 shutdown path
    assert.equal(store.saveDirty, false);
    assert.equal(fullSaves, 0);
    store.close();
    const re = new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "swarm.json"), storage: "sqlite", handoffDelayMs: 60_000 });
    try {
      assert.equal(re.getMessages(t.id)[0].text, "first words");
      assert.equal(re.getThread(t.id).title, "first words", "auto-title saved with the thread row");
      assert.equal(re.getWorker("w_d").pid, 999);
      assert.equal(re.state.settings.context.autoCompactAt, AUTO_COMPACT_PRESETS.at(-1), "settings kv row persisted");
    } finally { re.close(); }
  });

  test("a failed row write stays pending and flush() retries it; a missing thread row falls back to one full save", () => {
    const dir = tmp("sqlite-retry");
    const store = new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "swarm.json"), storage: "sqlite", handoffDelayMs: 60_000 });
    const t = store.addThread({ title: "Retry" });
    const realDb = store.db;
    store.db = { prepare() { throw new Error("disk busy"); }, exec() { throw new Error("disk busy"); } };
    assert.throws(() => store.addMessage(t.id, { role: "user", text: "kept" }), /disk busy/);
    assert.equal(store.saveDirty, true);
    assert.equal(store.dirtyMessages.size, 1, "the row is still pending");
    store.db = realDb;
    store.flush();
    assert.equal(store.saveDirty, false);
    // layout drift (thread row gone): writeRowsIncremental refuses, the store falls back to ONE whole-state write
    realDb.exec(`DELETE FROM threads WHERE id = '${t.id}'`);
    assert.equal(writeRowsIncremental(realDb, { threads: [{ id: t.id }] }), false);
    store.addMessage(t.id, { role: "queen", text: "after drift" });
    store.close();
    const re = new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "swarm.json"), storage: "sqlite", handoffDelayMs: 60_000 });
    try { assert.deepEqual(re.getMessages(t.id).map((m) => m.text), ["kept", "after drift"]); assert.ok(re.getThread(t.id)); } finally { re.close(); }
  });

  test("JSON mode keeps its whole-file atomic save (unchanged)", () => {
    const dir = tmp("json-mode");
    const store = new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "swarm.json"), storage: "json", handoffDelayMs: 60_000 });
    const t = store.addThread({ title: "J" });
    let saves = 0; const realSave = store.save.bind(store); store.save = () => { saves++; return realSave(); };
    store.addMessage(t.id, { role: "user", text: "json" });
    assert.equal(saves, 1);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8")).messages[t.id][0].text, "json");
  });
});

describe("M3 / DAT-08: slim GET /api/state?compact=1 + stale-response sequence guard", () => {
  test("compactMessageTail keeps the newest messages + every permission / choice card among the newest 40", () => {
    const list = Array.from({ length: 100 }, (_, i) => ({ id: `m${i}`, meta: i === 70 ? { permission: { status: "pending" } } : i === 50 ? { questions: { status: "pending" } } : {} }));
    const tail = compactMessageTail(list);
    assert.deepEqual(tail.map((m) => m.id), ["m70", "m97", "m98", "m99"], "card at 70 is within the newest 40; card at 50 is not");
    assert.equal(compactMessageTail(list.slice(0, 2)).length, 2);
    assert.equal(COMPACT_TAIL_MESSAGES, 3);
  });

  test("old finished bees ship only their first output line (the inspector loads the rest on demand)", () => {
    const big = `FIRST LINE\n${"a".repeat(60_000)}`;
    const ws = [{ id: "live", status: "working", output: big }, ...Array.from({ length: COMPACT_FULL_FINISHED_WORKERS + 5 }, (_, i) => ({ id: `d${i}`, status: "done", endedAt: 1000 + i, output: big }))];
    const out = compactWorkersForState(ws);
    assert.equal(out[0].output, big, "live bees stay whole");
    const old = out.find((w) => w.id === "d0");
    assert.equal(old.outputOmitted, true); assert.equal(old.outputChars, big.length);
    assert.equal(old.output.split("\n")[0], "FIRST LINE", "the Bees list summary line is unchanged");
    assert.ok(old.output.length <= COMPACT_OUTPUT_HEAD);
    assert.equal(out.find((w) => w.id === `d${COMPACT_FULL_FINISHED_WORKERS + 4}`).output, big, "the newest finished bees stay whole");
  });

  test("the server ships full lists only for the open threads, keeps bare /api/state unchanged, and serves bees on demand", async () => {
    const dir = tmp("server");
    const T = "c".repeat(64);
    const app = await startServer({
      port: 0, dataDir: path.join(dir, "state"), swarmStatePath: path.join(dir, "board.json"), homeDir: dir, accessToken: T,
      startScheduler: false, liveSyncOptions: false, workTimerOptions: false,
      telemetryPaths: Object.fromEntries(["claudeRl", "fableRl", "codexRl", "codexSessions", "ownClaudeRl", "ownFableRl", "usageCache"].map((k) => [k, path.join(dir, "tel", k)])),
      discover: async () => ({ clis: {}, local: {}, providers: {} }),
      agyRunner: async () => ({ ok: false, providers: {}, buckets: {} }),
      hardwareOptions: { probe: async () => ({}), freemem: () => 32 * 1024 ** 3, gpuLiveProbe: async () => null },
      runners: { startRun: () => ({ runId: "r", promise: Promise.resolve({ ok: true, text: "", steps: [] }) }), stopRun: async () => ({ ok: true }), killAll: async () => [] },
    });
    try {
      const s = app.store;
      const ids = [];
      for (let t = 0; t < 12; t++) {
        const th = s.addThread({ title: `T${t}` }); ids.push(th.id);
        s.state.messages[th.id] = Array.from({ length: 80 }, (_, i) => ({ id: `m${t}_${i}`, threadId: th.id, role: "user", text: `body ${i} `.repeat(40), meta: {}, at: i }));
      }
      s.state.workers.push(...Array.from({ length: 60 }, (_, i) => ({ id: `w_old${i}`, status: "done", endedAt: i, output: "o".repeat(30_000) })));
      s.save();
      const get = async (u) => { const r = await fetch(`${app.url}${u}`, { headers: { "x-hivemind-token": T } }); assert.equal(r.status, 200, u); return { text: await r.text() }; };
      const bare = await get("/api/state");
      const full = JSON.parse(bare.text);
      assert.equal(full.compact, undefined, "bare /api/state is the unchanged full payload");
      assert.equal(full.messages[ids[3]].length, 80);
      const slim = await get(`/api/state?compact=1&threadId=${ids[0]},${ids[5]}`);
      const st = JSON.parse(slim.text);
      assert.equal(st.compact, true);
      assert.deepEqual(st.fullThreadIds.sort(), [ids[0], ids[5]].sort());
      assert.equal(st.messages[ids[0]].length, 80); assert.equal(st.messages[ids[5]].length, 80);
      assert.equal(st.messages[ids[3]].length, COMPACT_TAIL_MESSAGES, "inactive thread ships a tail");
      assert.equal(st.threads.find((t) => t.id === ids[3]).messageCount, 80);
      assert.equal(st.threads.length, full.threads.length, "every thread is still listed (sidebar / search / unread)");
      assert.ok(slim.text.length < bare.text.length / 2, `compact ${slim.text.length} B vs full ${bare.text.length} B`);
      for (const k of ["settings", "projects", "providerMeta", "queenBusy", "slashCommands"]) assert.ok(k in st, `${k} still shipped`);
      const msgs = JSON.parse((await get(`/api/threads/${ids[3]}/messages`)).text);
      assert.equal(msgs.length, 80, "inactive thread loads on demand");
      const one = JSON.parse((await get("/api/workers/w_old0")).text);
      assert.equal(one.worker.output.length, 30_000, "full bee output on demand");
      assert.equal(st.workers.find((w) => w.id === "w_old0").outputOmitted, true);
    } finally { await app.close(); }
  });

  test("the sequence guard rejects stale out-of-order responses", async () => {
    const seqr = createRefreshSequencer();
    const applied = [];
    const fake = (delay, label) => new Promise((r) => setTimeout(() => r(label), delay));
    const refresh = async (delay, label) => { const n = seqr.next(); const st = await fake(delay, label); if (seqr.accept(n)) applied.push(st); };
    await Promise.all([refresh(60, "older-slow"), refresh(5, "newer-fast")]);
    assert.deepEqual(applied, ["newer-fast"], "the older, slower snapshot never overwrites the newer one");
    await refresh(1, "latest");
    assert.deepEqual(applied, ["newer-fast", "latest"]);
    assert.equal(seqr.accept(1), false); assert.equal(seqr.accept(Number.NaN), false);
  });

  test("client helpers: compact URL, completeness and on-demand merge", () => {
    assert.equal(compactStateUrl(["thr_a", "thr_a", null, "bad id!", "thr_b"]), "/api/state?compact=1&threadId=thr_a,thr_b");
    assert.equal(compactStateUrl([]), "/api/state?compact=1");
    const st = { compact: true, fullThreadIds: ["c"], threads: [{ id: "a", messageCount: 10 }, { id: "b", messageCount: 2 }, { id: "c", messageCount: 50 }], messages: { a: [1, 2, 3], b: [1, 2], c: [] } };
    const done = completeThreadIds(st);
    assert.deepEqual([...done].sort(), ["b", "c"], "requested threads + short threads whose tail is everything");
    assert.equal(threadMessagesComplete(st, done, "a"), false, "a tail is not the whole list");
    st.messages.a.push(4, 5, 6, 7, 8, 9, 10); // live SSE inserts into the tail
    assert.equal(threadMessagesComplete(st, done, "a"), false, "live inserts never make a tail look complete");
    assert.equal(threadMessagesComplete(st, done, "b"), true);
    assert.equal(threadMessagesComplete(st, done, "zzz"), true, "an unknown / brand-new thread has nothing more to load");
    assert.equal(threadMessagesComplete({ ...st, compact: false }, null, "a"), true, "a full snapshot holds everything");
    const merged = mergeLoadedMessages([{ id: "1", at: 1 }, { id: "2", at: 2 }], [{ id: "2", at: 2 }, { id: "3", at: 3 }]);
    assert.deepEqual(merged.map((m) => m.id), ["1", "2", "3"], "a live SSE message that raced the fetch is kept");
  });
});

describe("M2 / DAT-07: compact, debounced browser_data.json; downloads persist only on start / state change", () => {
  test("history visits coalesce into one compact debounced write", async () => {
    const dir = tmp("browser-debounce");
    const store = createBrowserStore({ dataDir: dir, debounceMs: 40 });
    store.recordHistory({ url: "https://example.com/page", title: "" });
    store.recordHistory({ url: "https://example.com/page", title: "Example page" }); // the same load's "loaded" event
    assert.equal(store.diskWrites, 0, "nothing written synchronously");
    assert.equal(store.pendingWrite, true);
    await sleep(120);
    assert.equal(store.diskWrites, 1, "one coalesced write");
    const raw = fs.readFileSync(store.dataPath, "utf8");
    assert.ok(!raw.includes("\n"), "compact JSON (no pretty-print)");
    assert.equal(JSON.parse(raw).history[0].title, "Example page");
    assert.ok(BROWSER_SAVE_DEBOUNCE_MS >= 400 && BROWSER_SAVE_DEBOUNCE_MS <= 600);
  });

  test("download progress never touches disk until a state change; explicit actions save at once", () => {
    const dir = tmp("browser-dl");
    const store = createBrowserStore({ dataDir: dir, debounceMs: 60_000 });
    store.recordDownload({ id: "dl1", name: "big.iso", url: "https://example.com/big.iso", state: "started", totalBytes: 1e9 });
    assert.equal(store.diskWrites, 1, "start is persisted");
    for (let i = 1; i <= 50; i++) store.recordDownload({ id: "dl1", name: "big.iso", state: "progress", receivedBytes: i * 1e7, totalBytes: 1e9 });
    assert.equal(store.diskWrites, 1, "50 progress ticks = 0 disk writes");
    assert.equal(store.getDownloads().items[0].receivedBytes, 5e8, "live progress kept in memory for the UI");
    store.recordDownload({ id: "dl1", name: "big.iso", state: "paused", receivedBytes: 5e8 });
    store.recordDownload({ id: "dl1", name: "big.iso", state: "done", receivedBytes: 1e9, totalBytes: 1e9 });
    assert.equal(store.diskWrites, 3, "paused + done are persisted");
    assert.equal(JSON.parse(fs.readFileSync(store.dataPath, "utf8")).downloads[0].state, "done");
    store.addBookmark({ url: "https://example.com/", title: "Ex" });
    assert.equal(store.diskWrites, 4, "an explicit user action saves at once");
  });

  test("flush() persists pending updates synchronously on shutdown", () => {
    const dir = tmp("browser-flush");
    const store = createBrowserStore({ dataDir: dir, debounceMs: 60_000 });
    store.recordHistory({ url: "https://example.com/late", title: "Late visit" });
    store.recordDownload({ id: "dl2", name: "a.zip", state: "started" });
    store.recordDownload({ id: "dl2", name: "a.zip", state: "progress", receivedBytes: 42 });
    store.flush();
    assert.equal(store.pendingWrite, false);
    const re = createBrowserStore({ dataDir: dir });
    assert.equal(re.getHistory().items[0].title, "Late visit");
    assert.equal(re.getDownloads().items[0].receivedBytes, 42, "the latest in-memory bytes ride along with the flush");
  });

  test("client: only start / state-change download events are posted; a page load's visits coalesce", async () => {
    assert.equal(shouldPersistDownload("progress"), false);
    for (const s of ["started", "paused", "resumed", "done", "failed", "canceled"]) assert.equal(shouldPersistDownload(s), true, s);
    const c = createVisitCoalescer({ delayMs: 20 });
    const [a, b] = await Promise.all([c.push({ url: "https://x.test/", title: "", favicon: "https://x.test/f.ico" }), c.push({ url: "https://x.test/", title: "X" })]);
    assert.equal(a, null, "the earlier visit folds into the later one");
    assert.deepEqual(b, { url: "https://x.test/", title: "X", favicon: "https://x.test/f.ico" });
    assert.equal(c.size, 0);
  });
});
