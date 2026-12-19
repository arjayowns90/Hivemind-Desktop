// v2.0 Phase 1: worker_threads host for heavy SQLite work (FTS search, usage summaries, online backup, checkpoint),
// so synchronous node:sqlite calls never block the main HTTP / SSE event loop. Messages: { id, op, dbPath, payload }.
import { parentPort } from "node:worker_threads";
import { backup } from "node:sqlite";
import { openDatabase, searchMessagesDb, queryUsageSummary, checkpoint } from "./db_store.mjs";

const conns = new Map(); // dbPath -> { db, hasFts5 }
const conn = (dbPath) => {
  if (!dbPath) throw new Error("dbPath required");
  let c = conns.get(dbPath);
  if (!c) { c = openDatabase(dbPath); conns.set(dbPath, c); }
  return c;
};
const closeAll = () => { for (const c of conns.values()) { try { c.db.close(); } catch { /* ignore */ } } conns.clear(); };

const OPS = {
  ping: () => ({ pong: true, threadId: "db_worker" }),
  search: ({ dbPath, payload }) => {
    const { db, hasFts5 } = conn(dbPath);
    return { hasFts5, results: searchMessagesDb(db, hasFts5, payload?.query, { limit: payload?.limit, threadId: payload?.threadId || null }) };
  },
  backup: async ({ dbPath, payload }) => {
    if (!payload?.destPath) throw new Error("destPath required");
    const { db } = conn(dbPath);
    const pages = await backup(db, String(payload.destPath));
    return { destPath: String(payload.destPath), pages };
  },
  usageSummary: ({ dbPath, payload }) => queryUsageSummary(conn(dbPath).db, payload || {}),
  checkpoint: ({ dbPath, payload }) => checkpoint(conn(dbPath).db, payload?.mode || "PASSIVE"),
  close: () => { closeAll(); return { closed: true }; },
};

parentPort?.on("message", async (msg) => {
  const id = msg?.id;
  try {
    const fn = OPS[msg?.op];
    if (!fn) throw new Error(`unknown db worker op: ${msg?.op}`);
    parentPort.postMessage({ id, ok: true, result: await fn(msg) });
  } catch (e) {
    parentPort.postMessage({ id, ok: false, error: String(e?.message || e), code: e?.code || null });
  }
});
