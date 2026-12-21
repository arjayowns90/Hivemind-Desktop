// v2.4.3 Wave 1 — DAT-09 bounded backup hygiene.
//  1. A synthetic 53-file backup inventory: the deny-list runs FIRST, only the anchored grammars are prunable, the DB
//     and State pools are independent and each keeps < 14 days + the 3 newest VALIDATED copies (invalid copies skipped).
//  2. Sidecars (-wal / -shm) go with their backup as one unit; the writer-side cap honours the initial cleanup gate.
//  3. Preview -> Clean uses a server-owned expiring plan (never client paths) and turns weekly rotation on.
//  4. Legacy browser-profile/ is manual-only + confirmed; browser-profile-native/ is never touched.
// Temp data lives in os.tmpdir() and is removed after each test.
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  analyzeBackups, pruneBackups, enforceBackupRetention, classifyBackupName, isDeniedBackupName, createStorageHygiene,
  readHygieneState, writeHygieneState, hygieneLock, refreshLastGoodDb, validateDbBackup, HYGIENE_TRASH_DIR,
  BACKUP_KEEP_MIN_VALID, BACKUP_KEEP_YOUNGER_MS, LAST_GOOD_DB_NAME,
} from "../server/storage_hygiene.mjs";
import { openDatabase, writeFullState } from "../server/db_store.mjs";
import { startServer } from "../server/index.mjs";

const temps = [];
const tmp = (name) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), `hmd-v243-bk-${name}-`)); temps.push(d); return d; };
after(() => { for (const d of temps) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } } });
const DAY = 24 * 60 * 60 * 1000;
// Birthtimes are "now" on disk, so the clock runs 400 days ahead: every file's rank is then its (older) mtime.
const NOW = Date.now() + 400 * DAY;
const w = (p, data) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, data); };
const age = (p, days) => { const t = new Date(NOW - days * DAY); fs.utimesSync(p, t, t); };

let template = null;
/** One valid small SQLite backup (expected tables + quick_check ok), copied for every "valid" DB backup. */
function validDbBytes() {
  if (template) return template;
  const d = tmp("tpl");
  const fp = path.join(d, "tpl.db");
  const { db } = openDatabase(fp);
  writeFullState(db, { threads: [{ id: "t1", title: "x" }], messages: { t1: [] }, projects: [], workers: [], settings: {} });
  db.exec("PRAGMA journal_mode = DELETE;");
  db.close();
  template = fs.readFileSync(fp);
  return template;
}
const validState = () => JSON.stringify({ threads: [], settings: {}, projects: [] });

/** 53 grammar-shaped files + protected + report-only names. Returns the expected keep / prune sets. */
function seedInventory(d) {
  // live data (protected)
  w(path.join(d, "hivemind.db"), validDbBytes()); w(path.join(d, "hivemind.db-wal"), "wal"); w(path.join(d, "hivemind.db-shm"), "shm");
  w(path.join(d, "state.json"), validState());
  // protected copies (some even match a pool grammar: the deny-list must win)
  const protectedNames = [LAST_GOOD_DB_NAME, "state.json.pre-v2-backup.bak", "hivemind.db.corrupt.bak", "hivemind.db.repair.bak", "state.json.bak.corrupt", "state.json.123.corrupt.bak", "v2_migrated.marker", "nightly.hmdbackup", "hivemind.db.pre-v2-backup.bak"];
  for (const n of protectedNames) { w(path.join(d, n), validDbBytes()); age(path.join(d, n), 300); }
  // report-only (no anchored grammar)
  w(path.join(d, "state.json.import-v2.bak"), validState()); age(path.join(d, "state.json.import-v2.bak"), 200);
  w(path.join(d, "random.bak"), "x"); age(path.join(d, "random.bak"), 200);
  // DB pool: 30 copies. days 1..30 old; the 2 newest are INVALID (garbage), days 3..5 valid, 6..30 mixed
  const db = [];
  for (let i = 1; i <= 30; i++) {
    const name = i % 2 ? `hivemind.db.context-v2-${1000 + i}.bak` : `hivemind.db.bak-${1000 + i}`;
    const valid = i >= 3 && (i <= 5 || i % 3 === 0);
    w(path.join(d, name), valid ? validDbBytes() : Buffer.from(`not a database ${i}`));
    age(path.join(d, name), i * 2); // 2, 4, 6, ... 60 days
    db.push({ name, days: i * 2, valid });
  }
  // one unit with sidecars (old + invalid -> pruned together)
  w(path.join(d, "hivemind.db.bak-sidecar"), "garbage"); w(path.join(d, "hivemind.db.bak-sidecar-wal"), "w"); w(path.join(d, "hivemind.db.bak-sidecar-shm"), "s");
  for (const n of ["hivemind.db.bak-sidecar", "hivemind.db.bak-sidecar-wal", "hivemind.db.bak-sidecar-shm"]) age(path.join(d, n), 90);
  // State pool: 20 copies, days 1..20 (x3), newest INVALID JSON
  const st = [];
  for (let i = 1; i <= 20; i++) {
    const name = i % 2 ? `state.backup.${2000 + i}.json` : `state.json.bak${i === 2 ? "" : `-${2000 + i}`}`;
    const valid = i !== 1;
    w(path.join(d, name), valid ? validState() : "{ broken json");
    age(path.join(d, name), i * 3); // 3, 6, ... 60 days
    st.push({ name, days: i * 3, valid });
  }
  const expect = (list) => {
    const keep = new Set();
    let v = 0;
    for (const x of [...list].sort((a, b) => a.days - b.days)) {
      if (v < BACKUP_KEEP_MIN_VALID && x.valid) { v++; keep.add(x.name); continue; }
      if (x.days * DAY < BACKUP_KEEP_YOUNGER_MS) keep.add(x.name);
    }
    return { keep, prune: new Set(list.map((x) => x.name).filter((n) => !keep.has(n))) };
  };
  return { protectedNames, db: expect(db), state: expect(st), grammarCount: db.length + 1 + st.length + 2 /* corrupt / repair shaped */ };
}

describe("v2.4.3 DAT-09 backup retention", () => {
  test("grammar: the deny-list runs before the 3 anchored grammars; everything else is report-only", () => {
    assert.equal(classifyBackupName("hivemind.db.context-v2-1.bak"), "db");
    assert.equal(classifyBackupName("hivemind.db.bak-7"), "db");
    assert.equal(classifyBackupName("state.backup.1.json"), "state");
    assert.equal(classifyBackupName("state.json.bak"), "state");
    assert.equal(classifyBackupName("state.json.bak-9"), "state");
    for (const n of ["hivemind.db", "hivemind.db-wal", "hivemind.db-shm", LAST_GOOD_DB_NAME, "state.json", "v2_migrated.marker", "hivemind.db.corrupt.bak", "hivemind.db.repair.bak", "state.json.pre-v2-backup.bak", "state.json.bak.corrupt", "x.hmdbackup", "restore-staged"]) {
      assert.equal(isDeniedBackupName(n), true, n);
      assert.equal(classifyBackupName(n), null, n);
    }
    for (const n of ["state.json.import-v2.bak", "sub/hivemind.db.x.bak", "hivemind.db.x.bak.txt", "xhivemind.db.bak-1", "browser-profile"]) assert.equal(classifyBackupName(n), null, n);
  });

  test("synthetic 53-backup inventory: two independent validated pools, deny-list protected, invalid copies skipped", async () => {
    const d = tmp("inv");
    const exp = seedInventory(d);
    assert.ok(exp.grammarCount >= 53, `inventory has ${exp.grammarCount} grammar-shaped files`);
    const a = await analyzeBackups(d, { now: NOW });
    assert.deepEqual(new Set(a.pools.db.keep.map((u) => u.name)), exp.db.keep);
    assert.deepEqual(new Set(a.pools.state.keep.map((u) => u.name)), exp.state.keep);
    assert.equal(a.pools.db.validKept, 3); assert.equal(a.pools.state.validKept, 3);
    // the 2 newest DB copies are invalid: they are kept only because they are < 14 days old, never counted as "valid"
    for (const u of a.pools.db.units.filter((x) => x.name.endsWith("1001.bak") || x.name.endsWith("1002"))) assert.equal(u.valid, false);
    const prunable = new Set([...a.pools.db.prune, ...a.pools.state.prune].map((u) => u.name));
    for (const n of [...exp.protectedNames, "hivemind.db", "hivemind.db-wal", "state.json"]) assert.equal(prunable.has(n), false, `${n} is protected`);
    assert.ok(a.unmatched.some((u) => u.name === "state.json.import-v2.bak"), "unmatched names are report-only");
    assert.ok(prunable.has("hivemind.db.bak-sidecar"));
    assert.deepEqual(a.pools.db.units.find((u) => u.name === "hivemind.db.bak-sidecar").sidecars.sort(), ["hivemind.db.bak-sidecar-shm", "hivemind.db.bak-sidecar-wal"]);

    const r = await pruneBackups(d, { now: NOW });
    assert.equal(r.errors.length, 0);
    const left = new Set(fs.readdirSync(d));
    for (const n of exp.db.prune) assert.equal(left.has(n), false, `${n} pruned`);
    for (const n of exp.state.prune) assert.equal(left.has(n), false, `${n} pruned`);
    for (const n of [...exp.db.keep, ...exp.state.keep, ...exp.protectedNames, "hivemind.db", "hivemind.db-wal", "hivemind.db-shm", "state.json", "state.json.import-v2.bak", "random.bak"]) assert.ok(left.has(n), `${n} kept`);
    for (const n of ["hivemind.db.bak-sidecar-wal", "hivemind.db.bak-sidecar-shm"]) assert.equal(left.has(n), false, "sidecars go with their backup");
    assert.ok(r.freedBytes > 0);
  });

  test("writer-side cap honours the initial manual cleanup gate, then rotates", async () => {
    const d = tmp("cap");
    const exp = seedInventory(d);
    const gated = await enforceBackupRetention(d, { now: () => NOW });
    assert.equal(gated.skipped, "initial-cleanup-gate");
    for (const n of exp.db.prune) assert.ok(fs.existsSync(path.join(d, n)), "nothing historical is pruned before the first manual Clean");
    writeHygieneState(d, { autoCleanBackups: true });
    const r = await enforceBackupRetention(d, { now: () => NOW });
    assert.equal(r.ok, true);
    for (const n of exp.db.prune) assert.equal(fs.existsSync(path.join(d, n)), false);
    // the shared lock: a running export / restore wins, the cap just skips
    let release; const held = hygieneLock.run("backup-export", () => new Promise((res) => { release = res; }));
    await new Promise((res) => setImmediate(res));
    assert.equal((await enforceBackupRetention(d, { now: () => NOW })).skipped, "busy");
    release(); await held;
  });

  test("Preview -> Clean: server-owned expiring plan, turns weekly rotation on, 409 while an export holds the lock", async () => {
    const d = tmp("plan");
    const exp = seedInventory(d);
    let t = NOW;
    const h = createStorageHygiene({ dataDir: d, now: () => t });
    const sum = await h.summary();
    assert.match(sum.planId, /^plan_[0-9a-f]{24}$/);
    assert.equal(sum.categories.backups.prunableCount, exp.db.prune.size + exp.state.prune.size + 1, "+1: the old invalid sidecar unit");
    assert.ok(sum.reclaimableBytes >= sum.categories.backups.prunableBytes);
    assert.ok(sum.protectedBytes > 0);
    await assert.rejects(h.clean({ planId: "plan_bogus", categories: ["backups"] }), (e) => e.status === 409 && e.expired);
    let release; const held = hygieneLock.run("backup-export", () => new Promise((res) => { release = res; }));
    await new Promise((res) => setImmediate(res));
    await assert.rejects(h.clean({ planId: sum.planId, categories: ["backups"] }), (e) => e.status === 409);
    release(); await held;
    t = NOW + 11 * 60 * 1000;
    await assert.rejects(h.clean({ planId: sum.planId, categories: ["backups"] }), (e) => e.status === 409 && e.expired, "plans expire after 10 minutes");
    t = NOW;
    const fresh = await h.summary();
    assert.equal(readHygieneState(d).autoCleanBackups, false);
    const r = await h.clean({ planId: fresh.planId, categories: ["backups"], action: "clean" });
    assert.equal(r.ok, true); assert.ok(r.freedBytes > 0);
    const cfg = readHygieneState(d);
    assert.equal(cfg.autoCleanBackups, true, "the first confirmed manual clean turns weekly rotation on");
    assert.ok(cfg.firstManualCleanAt > 0);
    assert.ok(cfg.freedBytesTotal >= r.freedBytes);
    // a user's explicit OFF is kept on later manual cleans
    h.setConfig({ autoCleanBackups: false });
    await h.clean({ planId: (await h.summary()).planId, categories: ["backups"] });
    assert.equal(readHygieneState(d).autoCleanBackups, false);
  });

  test("legacy browser-profile/ is manual-only + confirmed (quarantined); browser-profile-native/ is untouchable", async () => {
    const d = tmp("legacy");
    w(path.join(d, "browser-profile", "Default", "Cookies"), "old");
    w(path.join(d, "browser-profile-native", "EBWebView", "Default", "Cookies"), "signed in");
    w(path.join(d, "browser-profile-old", "x"), "unrelated");
    const h = createStorageHygiene({ dataDir: d });
    const sum = await h.summary();
    assert.equal(sum.categories.legacyBrowserProfile.exists, true);
    assert.equal(sum.categories.legacyBrowserProfile.manualOnly, true);
    assert.ok(sum.categories.browserProfileNative.bytes > 0);
    await assert.rejects(h.clean({ planId: sum.planId, categories: ["legacy_browser_profile"] }), (e) => e.status === 400 && /confirmation/.test(e.message));
    const r = await h.clean({ planId: sum.planId, categories: ["legacy_browser_profile"], confirm: true });
    assert.equal(r.ok, true); assert.ok(r.quarantinedBytes > 0);
    assert.equal(fs.existsSync(path.join(d, "browser-profile")), false);
    assert.ok(fs.existsSync(path.join(d, "browser-profile-native", "EBWebView", "Default", "Cookies")), "browser-profile-native/ untouched");
    assert.ok(fs.existsSync(path.join(d, "browser-profile-old", "x")), "exact name equality only");
    const runs = fs.readdirSync(path.join(d, HYGIENE_TRASH_DIR, "browser-profile"));
    assert.equal(runs.length, 1);
    assert.ok(fs.existsSync(path.join(d, HYGIENE_TRASH_DIR, "browser-profile", runs[0], "browser-profile", "Default", "Cookies")), "moved into the quarantine first");
    // restore_quarantine puts it back
    const back = await h.clean({ planId: (await h.summary()).planId, action: "restore_quarantine" });
    assert.equal(back.restored, 1);
    assert.ok(fs.existsSync(path.join(d, "browser-profile", "Default", "Cookies")));
  });

  test("weekly last-good refresh: online snapshot, quick_check, atomic rename", async () => {
    const d = tmp("lastgood");
    const { db } = openDatabase(path.join(d, "hivemind.db"));
    writeFullState(db, { threads: [{ id: "t1", title: "Keep" }], messages: { t1: [] }, projects: [], workers: [], settings: {} });
    const r = await refreshLastGoodDb({ dataDir: d, db });
    db.close();
    assert.equal(r.ok, true);
    assert.equal(validateDbBackup(path.join(d, LAST_GOOD_DB_NAME)), true);
    assert.deepEqual(fs.readdirSync(d).filter((n) => n.endsWith(".tmp")), [], "no temp copy left behind");
  });

  test("HTTP: /api/storage/summary + /api/storage/clean never accept client paths", async (t) => {
    const d = tmp("http");
    const app = await startServer({ dataDir: d, swarmStatePath: path.join(d, "swarm.json"), homeDir: tmp("home"), port: 0, requireAuth: true, updatePollMs: 0, startScheduler: false, storageHygiene: false });
    t.after(() => app.close());
    // backups are ranked by max(birthtime, mtime) (a fresh file is young on the real clock), so use an owned stale temp file
    const stale = path.join(d, "state.json.tmp-123-abcdef12");
    w(stale, "partial write"); const old = new Date(Date.now() - 3 * DAY); fs.utimesSync(stale, old, old);
    const H = { "x-hivemind-token": app.accessToken, "content-type": "application/json" };
    const sum = await (await fetch(`${app.url}/api/storage/summary`, { headers: H })).json();
    assert.ok(sum.planId);
    for (const k of ["reclaimableBytes", "quarantinedBytes", "protectedBytes", "freedBytes"]) assert.equal(typeof sum[k], "number", k);
    assert.ok(sum.categories.liveDb.bytes > 0, "live DB measured and protected");
    const res = await fetch(`${app.url}/api/storage/clean`, { method: "POST", headers: H, body: JSON.stringify({ planId: sum.planId, categories: ["temp"], paths: ["hivemind.db", "state.json"], files: ["hivemind.db"] }) });
    const r = await res.json();
    assert.equal(res.status, 200, JSON.stringify(r));
    assert.ok(fs.existsSync(path.join(d, "hivemind.db")), "client-supplied paths are ignored");
    assert.equal(fs.existsSync(stale), false, "only the server plan was cleaned");
    assert.ok(fs.existsSync(path.join(d, "state.json")) || fs.existsSync(path.join(d, "hivemind.db")));
    const bad = await fetch(`${app.url}/api/storage/clean`, { method: "POST", headers: H, body: JSON.stringify({ planId: "nope", categories: ["backups"] }) });
    assert.equal(bad.status, 409);
  });
});
