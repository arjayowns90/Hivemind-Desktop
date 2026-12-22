// v2.5.1 Track 1: shell-settings.json mirror, safe file streaming, confirmed-corruption auto-restore, archive
// cascade delete, stronger backup exports and offline voice Stop. Behavioral: real SQLite files, real HTTP server.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { StateStore, writeShellSettingsAtomic, SHELL_SETTINGS_FILE } from "../server/state_store.mjs";
import { DB_FILENAME, openDatabase, writeFullState, readFullState, canonicalJson } from "../server/db_store.mjs";
import { isConfirmedDbCorruption, restoreFromLastGood, DB_QUARANTINE_RE, V2_MARKER_NAME } from "../server/db_migrate.mjs";
import { LAST_GOOD_DB_NAME, createStorageHygiene, enforceBackupRetention, pruneBackups, refreshLastGoodDb, pendingRecovery, isDeniedBackupName } from "../server/storage_hygiene.mjs";
import { createEncryptedBackup, decryptBackupFile, inspectEncryptedBackup, publishSyncSnapshot, publishSyncForDataDir, restoreEncryptedBackup, EXPORT_PASSWORD_MIN, KDF_PARAMS } from "../server/backup_sync.mjs";
import { createVoiceService } from "../server/voice.mjs";
import { startServer, sendFileStream } from "../server/index.mjs";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const made = [];
const tmp = (n = "d") => { const d = fs.mkdtempSync(path.join(os.tmpdir(), `hmd-v251-${n}-`)); made.push(d); return d; };
after(() => { for (const d of made) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore */ } } });
const open = (d, storage = "sqlite") => new StateStore({ dataDir: d, swarmStatePath: path.join(d, "swarm.json"), storage });
const shell = (d) => JSON.parse(fs.readFileSync(path.join(d, SHELL_SETTINGS_FILE), "utf8"));
const names = (d) => fs.readdirSync(d);
const quarantined = (d) => names(d).filter((n) => DB_QUARANTINE_RE.test(n));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, what) => { for (let i = 0; i < 200; i++) { if (await fn()) return; await sleep(10); } assert.fail(`timed out: ${what}`); };

/** A data folder with one chat, a last-good copy of it, then one newer chat that only the live database has. */
async function seeded(n = "seed") {
  const d = tmp(n);
  const s = open(d);
  const old = s.addThread({ title: "In the backup" });
  s.addMessage(old.id, { role: "user", text: "old message" });
  assert.equal((await refreshLastGoodDb({ dataDir: d, db: s.db })).ok, true);
  s.addThread({ title: "Only in the live db" });
  s.close();
  const at = new Date("2026-12-01T10:00:00.000Z");
  fs.utimesSync(path.join(d, LAST_GOOD_DB_NAME), at, at);
  return { d, at, dbPath: path.join(d, DB_FILENAME) };
}
const smash = (p) => fs.writeFileSync(p, "this is not a database ".repeat(400));

describe("#1 shell-settings.json", () => {
  test("written on boot and on every settings change, state.json untouched in SQLite mode", () => {
    const d = tmp("shell");
    const raw = JSON.stringify({ settings: { hardwareAcceleration: false, closeToTray: true }, threads: [] });
    fs.writeFileSync(path.join(d, "state.json"), raw);
    const s = open(d);
    try {
      const boot = shell(d);
      assert.deepEqual({ ...boot, updatedAt: 0 }, { schema: 1, hardwareAcceleration: false, closeToTray: true, v2Migrated: true, updatedAt: 0 });
      assert.ok(boot.updatedAt > 0);
      s.updateSettings({ hardwareAcceleration: true });
      assert.equal(shell(d).hardwareAcceleration, true);
      s.updateSettings({ closeToTray: false });
      assert.equal(shell(d).closeToTray, false);
      s.state.settings.closeToTray = true;
      s.saveRows({ kv: ["settings"] }); // the incremental path mirrors it too
      assert.equal(shell(d).closeToTray, true);
      fs.unlinkSync(path.join(d, SHELL_SETTINGS_FILE));
      s.save();
      assert.equal(shell(d).hardwareAcceleration, true, "a deleted file comes back on the next save");
      assert.equal(fs.readFileSync(path.join(d, "state.json"), "utf8"), raw);
    } finally { s.close(); }
    assert.ok(!names(d).some((n) => n.startsWith(`${SHELL_SETTINGS_FILE}.tmp`)));
  });

  test("rename retries EPERM / EBUSY, is bounded, and a failed mirror never fails the save", () => {
    const d = tmp("shell-retry");
    let calls = 0;
    const flaky = (a, b) => { if (++calls < 3) throw Object.assign(new Error("locked"), { code: calls === 1 ? "EPERM" : "EBUSY" }); fs.renameSync(a, b); };
    writeShellSettingsAtomic(d, { closeToTray: false }, { renameImpl: flaky, sleepImpl: () => {} });
    assert.equal(calls, 3);
    assert.deepEqual([shell(d).closeToTray, shell(d).hardwareAcceleration], [false, true]);
    calls = 0;
    assert.throws(() => writeShellSettingsAtomic(d, {}, { retries: 4, sleepImpl: () => {}, renameImpl: () => { calls++; throw Object.assign(new Error("x"), { code: "EBUSY" }); } }), { code: "EBUSY" });
    assert.equal(calls, 5);
    assert.deepEqual(names(d), [SHELL_SETTINGS_FILE], "no temp file left behind");

    const s = open(tmp("shell-dir"));
    try {
      const p = path.join(s.dataDir, SHELL_SETTINGS_FILE);
      fs.unlinkSync(p); fs.mkdirSync(p); fs.writeFileSync(path.join(p, "x"), ""); // cannot be replaced by a rename
      s.updateSettings({ closeToTray: false });
      assert.equal(s.state.settings.closeToTray, false);
      fs.rmSync(p, { recursive: true });
      s.save();
      assert.equal(shell(s.dataDir).closeToTray, false, "retried by the next save");
    } finally { s.close(); }
  });
});

describe("#3 file streaming", () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), crypto.randomBytes(2000)]);
  const mediaBytes = crypto.randomBytes(5000);

  async function app(t) {
    const d = tmp("app"); const proj = tmp("proj"); const slides = tmp("slides");
    fs.mkdirSync(path.join(d, "attachments"));
    fs.writeFileSync(path.join(d, "attachments", "img_a1.png"), png);
    fs.writeFileSync(path.join(proj, "pic.png"), png);
    fs.writeFileSync(path.join(proj, "clip.mp4"), mediaBytes);
    fs.writeFileSync(path.join(proj, "empty.mp4"), "");
    fs.writeFileSync(path.join(slides, "s1.png"), png);
    const a = await startServer({ dataDir: d, swarmStatePath: path.join(d, "swarm.json"), homeDir: tmp("home"), port: 0, updatePollMs: 0, storageHygiene: false });
    t.after(() => a.close());
    a.store.setActiveProject(a.store.addProject({ name: "p", path: proj }).id);
    a.store.updateSettings({ bgSlideshow: { folder: slides } });
    const headers = a.accessToken ? { "x-hivemind-token": a.accessToken } : {};
    const get = (p, h = {}, method = "GET") => fetch(a.url + p, { method, headers: { ...headers, ...h } });
    return { a, d, proj, slides, get };
  }
  const q = encodeURIComponent;

  test("no bare .pipe(res) and no blanket uncaughtException handler; one shared stream site", () => {
    const src = fs.readFileSync(path.join(ROOT, "server", "index.mjs"), "utf8");
    assert.equal((src.match(/\.pipe\(/g) || []).length, 0);
    assert.equal((src.match(/createReadStream\(/g) || []).length, 1);
    assert.equal((src.match(/await sendFileStream\(req, res,/g) || []).length, 7, "attachment, background, slide, panel image, preview, media, static");
    assert.doesNotMatch(src, /uncaughtException/);
  });

  test("every file route serves its bytes, and a file that vanishes or is locked before open is JSON 404 / 500", async (t) => {
    const { d, proj, slides, get, a } = await app(t);
    fs.writeFileSync(path.join(d, "bg_image.png"), png);
    const { findBackground } = await import("../server/appearance.mjs");
    const { findPanelImage, savePanelImage, bgImageKey } = await import("../server/backgrounds.mjs");
    assert.ok(findBackground(d), "fixture background is found");
    savePanelImage(d, bgImageKey("zone", "main_chat"), { buf: png, ext: "png", mime: "image/png" });
    const panel = findPanelImage(d, bgImageKey("zone", "main_chat"));
    assert.ok(panel, "fixture panel image is found");
    const routes = [
      ["/api/attachments/img_a1.png", path.join(d, "attachments", "img_a1.png"), png],
      ["/api/appearance/background", findBackground(d).file, png],
      [`/api/bg/image?folder=${q(slides)}&name=s1.png`, path.join(slides, "s1.png"), png],
      ["/api/bg/panel-image?scope=zone&id=main_chat", panel.file, png],
      [`/api/file/preview?path=${q(path.join(proj, "pic.png"))}`, path.join(proj, "pic.png"), png],
      [`/api/file/media?path=${q(path.join(proj, "clip.mp4"))}`, path.join(proj, "clip.mp4"), mediaBytes],
      ["/app.js", path.join(ROOT, "web", "app.js"), fs.readFileSync(path.join(ROOT, "web", "app.js"))],
    ];
    for (const [url, , bytes] of routes) {
      const r = await get(url);
      assert.equal(r.status, 200, url);
      assert.equal(r.headers.get("x-content-type-options"), "nosniff", url);
      assert.ok(Buffer.from(await r.arrayBuffer()).equals(bytes), url);
    }
    const real = fs.promises.open;
    const same = (x, y) => path.basename(String(x)).toLowerCase() === path.basename(y).toLowerCase();
    try {
      for (const [code, status] of [["ENOENT", 404], ["EBUSY", 500], ["EPERM", 500]]) {
        for (const [url, file] of routes) {
          let hit = 0;
          fs.promises.open = (p, ...rest) => { if (same(p, file)) { hit++; return Promise.reject(Object.assign(new Error(`${code}: ${file}`), { code })); } return real.call(fs.promises, p, ...rest); };
          const r = await get(url);
          assert.equal(r.status, status, `${code} ${url}`);
          assert.match(r.headers.get("content-type"), /json/);
          const { error } = await r.json();
          assert.ok(error && !error.includes(path.dirname(file)), "no local path in the reply");
          assert.equal(hit, 1, url);
        }
      }
    } finally { fs.promises.open = real; }
    assert.equal((await get("/nope.js")).status, 404);
    assert.equal((await get("/api/attachments/img_missing.png")).status, 404);
    const head = await get("/app.js", {}, "HEAD");
    assert.equal(head.status, 200); assert.equal((await head.text()).length, 0);
    assert.ok(a.server.listening);
  });

  test("Range / 206 / 416 and empty files", async (t) => {
    const { proj, get } = await app(t);
    const url = `/api/file/media?path=${q(path.join(proj, "clip.mp4"))}`;
    for (const [range, from, to] of [["bytes=100-199", 100, 199], ["bytes=4900-", 4900, 4999], ["bytes=-10", 4990, 4999], ["bytes=0-999999", 0, 4999]]) {
      const r = await get(url, { range });
      assert.equal(r.status, 206, range);
      assert.equal(r.headers.get("content-range"), `bytes ${from}-${to}/5000`);
      assert.equal(r.headers.get("content-length"), String(to - from + 1));
      assert.ok(Buffer.from(await r.arrayBuffer()).equals(mediaBytes.subarray(from, to + 1)), range);
    }
    const bad = await get(url, { range: "bytes=9000-" });
    assert.equal(bad.status, 416); assert.equal(bad.headers.get("content-range"), "bytes */5000");
    const whole = await get(url);
    assert.equal(whole.headers.get("accept-ranges"), "bytes"); assert.equal(whole.headers.get("content-length"), "5000"); await whole.arrayBuffer();
    const empty = await get(`/api/file/media?path=${q(path.join(proj, "empty.mp4"))}`);
    assert.equal(empty.status, 200); assert.equal((await empty.arrayBuffer()).byteLength, 0);
  });

  test("a client abort or a mid-stream read error closes the file handle and never crashes the server", async (t) => {
    const big = path.join(tmp("big"), "big.bin");
    fs.writeFileSync(big, Buffer.alloc(32 * 1024 * 1024, 1));
    const real = fs.promises.open;
    const handles = []; let failRead = false;
    fs.promises.open = async (...args) => {
      const fh = await real.apply(fs.promises, args);
      if (args[0] !== big) return fh;
      handles.push(fh);
      if (failRead) { const mk = fh.createReadStream.bind(fh); fh.createReadStream = (o) => { const s = mk(o); s.once("data", () => s.destroy(Object.assign(new Error("EIO"), { code: "EIO" }))); return s; }; }
      return fh;
    };
    const results = [];
    const server = http.createServer((req, res) => { results.push(sendFileStream(req, res, big).then(() => "ok", (e) => e)); });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    t.after(() => { fs.promises.open = real; server.close(); });
    const { port } = server.address();
    const hit = (abort) => new Promise((resolve) => {
      const req = http.get({ host: "127.0.0.1", port, agent: false }, (res) => { res.on("data", () => { if (abort) req.destroy(); }); res.on("error", () => {}); res.on("close", () => resolve(res.complete)); });
      req.on("error", () => resolve(false));
    });
    for (let i = 0; i < 5; i++) await hit(true);
    failRead = true;
    assert.equal(await hit(false), false, "a truncated reply is visible to the client as a dropped connection");
    failRead = false;
    assert.equal(await hit(false), true, "the server still serves the next request");
    assert.deepEqual(await Promise.all(results), Array(7).fill("ok"), "never rejects");
    await until(() => handles.every((h) => h.fd === -1), "every file handle closed");
  });
});

describe("#4 corrupt database auto-restore", () => {
  test("only confirmed corruption qualifies", () => {
    const sqlite = (errcode) => Object.assign(new Error("x"), { code: "ERR_SQLITE_ERROR", errcode });
    for (const e of [sqlite(11), sqlite(26), sqlite(11 | (2 << 8)), { code: "SQLITE_CORRUPT" }, { code: "SQLITE_NOTADB" }]) assert.equal(isConfirmedDbCorruption(e), true, JSON.stringify(e));
    for (const e of [null, sqlite(5), sqlite(6), sqlite(10), sqlite(13), sqlite(14), sqlite(1), sqlite(267), { code: "ENOSPC" }, { code: "EBUSY" }, new Error("uses schema v9, newer than this build"), new SyntaxError("bad json")]) assert.equal(isConfirmedDbCorruption(e), false, String(e?.errcode || e?.code || e));
  });

  test("a database that is not a database is quarantined with its sidecars and the last-good copy opens", async () => {
    const { d, at, dbPath } = await seeded("notadb");
    smash(dbPath);
    fs.writeFileSync(`${dbPath}-wal`, "stale wal"); fs.writeFileSync(`${dbPath}-shm`, "stale shm");
    const cause = Object.assign(new Error("file is not a database"), { code: "ERR_SQLITE_ERROR", errcode: 26 });
    const before = fs.readFileSync(dbPath);
    const goodBytes = fs.readFileSync(path.join(d, LAST_GOOD_DB_NAME));
    const r = restoreFromLastGood(d, cause, { now: () => 1234 });
    assert.equal(r.quarantinedDb, "hivemind.db.corrupt.1234.bak");
    assert.ok(fs.readFileSync(path.join(d, r.quarantinedDb)).equals(before), "the damaged file is kept byte for byte");
    assert.equal(fs.readFileSync(path.join(d, `${r.quarantinedDb}-wal`), "utf8"), "stale wal");
    assert.equal(fs.readFileSync(path.join(d, `${r.quarantinedDb}-shm`), "utf8"), "stale shm");
    for (const s of ["", "-wal", "-shm"]) assert.ok(isDeniedBackupName(r.quarantinedDb + s), "hygiene never prunes the quarantine");
    assert.ok(!fs.existsSync(`${dbPath}-wal`));
    assert.ok(fs.readFileSync(path.join(d, LAST_GOOD_DB_NAME)).equals(goodBytes), "the backup itself is not consumed");
    assert.ok(!names(d).some((n) => n.includes(".restore-")));
    const s = open(d);
    try { assert.deepEqual(s.state.threads.map((x) => x.title), ["In the backup"]); assert.equal(s.recovery.restoredFromDate, at.toISOString()); } finally { s.close(); }
  });

  test("StateStore: restores on boot, locks GC and rotation until acknowledged, across restarts", async () => {
    const { d, at, dbPath } = await seeded("boot");
    smash(dbPath);
    let s = open(d);
    try {
      assert.deepEqual(s.state.threads.map((x) => x.title), ["In the backup"]);
      assert.equal(s.recovery.restoredFromLastGood, true);
      assert.equal(s.recovery.restoredFromDate, at.toISOString());
      assert.equal(s.bootProvenance.gcAllowed, false);
      assert.equal(quarantined(d).length, 1);
    } finally { s.close(); }

    const old = path.join(d, "hivemind.db.old.bak");
    fs.writeFileSync(old, "junk"); fs.utimesSync(old, 1, 1);
    const t0 = Date.now() + 60 * 86400_000; // far enough ahead that the junk copy is prunable whatever its birth time
    s = open(d);
    try {
      assert.equal(s.recovery.restoredFromLastGood, true, "still reported after a restart");
      assert.equal(s.bootProvenance.gcAllowed, false);
      const goodBefore = fs.readFileSync(path.join(d, LAST_GOOD_DB_NAME));
      assert.deepEqual(await refreshLastGoodDb({ dataDir: d, db: s.db }), { ok: false, skipped: "recovery-unacknowledged" });
      assert.deepEqual((await enforceBackupRetention(d, { force: true, now: () => t0 })).pruned, []);
      assert.ok(fs.existsSync(old));
      assert.ok(fs.readFileSync(path.join(d, LAST_GOOD_DB_NAME)).equals(goodBefore));
      const h = createStorageHygiene({ dataDir: d, store: s });
      assert.ok((await h.summary()).recovery);
      assert.equal(h.setConfig({ acknowledgeRecovery: true }).recovery, null);
      assert.equal(pendingRecovery(d), null);
      assert.deepEqual((await pruneBackups(d, { now: t0 })).pruned, ["hivemind.db.old.bak"]);
    } finally { s.close(); }
    s = open(d);
    try { assert.equal(s.recovery.restoredFromLastGood, undefined); assert.equal(s.bootProvenance.gcAllowed, true); } finally { s.close(); }
  });

  test("damaged pages inside a real database restore too", async () => {
    const { d, dbPath } = await seeded("pages");
    const b = fs.readFileSync(dbPath);
    b.fill(0xff, 4096, b.length);
    fs.writeFileSync(dbPath, b);
    const s = open(d);
    try { assert.equal(s.recovery.restoredFromLastGood, true); assert.equal(s.state.threads[0].title, "In the backup"); } finally { s.close(); }
  });

  test("SQLITE_BUSY never restores", async () => {
    const { d, dbPath } = await seeded("busy");
    const holder = new DatabaseSync(dbPath);
    holder.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; INSERT OR REPLACE INTO meta VALUES ('x', '1');");
    try {
      assert.throws(() => open(d), (e) => (Number(e.errcode) & 0xff) === 5);
      assert.equal(quarantined(d).length, 0);
    } finally { holder.exec("ROLLBACK"); holder.close(); }
    const s = open(d);
    try { assert.equal(s.state.threads.length, 2); assert.equal(s.recovery.restoredFromLastGood, undefined); } finally { s.close(); }
  });

  test("a newer schema or a disk-full error never restores", async () => {
    const { d, dbPath } = await seeded("schema");
    const full = Object.assign(new Error("database or disk is full"), { code: "ERR_SQLITE_ERROR", errcode: 13 });
    assert.throws(() => restoreFromLastGood(d, full), (e) => e === full);
    const db = new DatabaseSync(dbPath);
    db.exec("UPDATE meta SET value = '99' WHERE key = 'schema_version'"); db.close();
    assert.throws(() => open(d), /newer than this build/);
    assert.equal(quarantined(d).length, 0);
    assert.ok(fs.existsSync(dbPath));
  });

  test("missing, damaged, empty or newer-schema backup: blocking error, nothing moved, nothing created", async () => {
    const spoil = {
      missing: (p) => fs.unlinkSync(p),
      damaged: smash,
      empty: (p) => { fs.unlinkSync(p); openDatabase(p).db.close(); },
      newer: (p) => { const db = new DatabaseSync(p); db.exec("UPDATE meta SET value = '99' WHERE key = 'schema_version'"); db.close(); },
    };
    for (const [what, fn] of Object.entries(spoil)) {
      const { d, dbPath } = await seeded(what);
      fn(path.join(d, LAST_GOOD_DB_NAME));
      smash(dbPath);
      const before = fs.readFileSync(dbPath);
      for (let i = 0; i < 2; i++) assert.throws(() => open(d), { code: "EDBRECOVERYBLOCKED" }, what);
      assert.ok(fs.readFileSync(dbPath).equals(before), what);
      assert.equal(quarantined(d).length, 0, what);
      assert.ok(!names(d).some((n) => n.includes(".restore-")), what);
    }
  });

  test("an existing quarantine blocks a second restore and an empty start after an interrupted one", async () => {
    const { d, dbPath } = await seeded("again");
    smash(dbPath);
    open(d).close();
    smash(dbPath);
    assert.throws(() => open(d), { code: "EDBRECOVERYBLOCKED" });
    assert.equal(quarantined(d).length, 1);
    fs.unlinkSync(dbPath);
    fs.rmSync(path.join(d, V2_MARKER_NAME), { force: true });
    assert.throws(() => open(d), { code: "EDBRECOVERYBLOCKED" });
    assert.ok(!fs.existsSync(dbPath), "no fresh database");
  });

  test("a failed swap puts the damaged database back", async (t) => {
    const { d, dbPath } = await seeded("swap");
    smash(dbPath);
    const before = fs.readFileSync(dbPath);
    const real = fs.renameSync;
    t.after(() => { fs.renameSync = real; });
    fs.renameSync = (a, b) => { if (String(a).includes(".restore-")) throw Object.assign(new Error("full"), { code: "ENOSPC" }); return real(a, b); };
    assert.throws(() => open(d), { code: "EDBRECOVERYBLOCKED" });
    fs.renameSync = real;
    assert.ok(fs.readFileSync(dbPath).equals(before));
    assert.equal(quarantined(d).length, 0);
    const s = open(d);
    try { assert.equal(s.recovery.restoredFromLastGood, true, "the next start succeeds"); } finally { s.close(); }
  });

  test("SQLite cleanup backups snapshot hivemind.db, not the stale state.json", () => {
    const d = tmp("repair");
    fs.writeFileSync(path.join(d, "state.json"), JSON.stringify({ threads: [], settings: {} }));
    open(d).close();
    const { db } = openDatabase(path.join(d, DB_FILENAME));
    const st = readFullState(db);
    st.threads = [null, { id: "t1", title: "Keep", importedKey: "claude:x", importedFrom: "claude" }];
    st.messages = { t1: [{ id: "m1", role: "user", text: "live only" }] };
    st.importSchema = 1;
    writeFullState(db, st); db.close();
    const s = open(d);
    try {
      assert.ok(s.recovery.repaired >= 1);
      assert.equal(path.basename(s.repairBackupPath), "hivemind.db.repair.bak");
      assert.equal(path.basename(s.importBackupPath), "hivemind.db.import-v2.bak");
      for (const p of [s.repairBackupPath, s.importBackupPath]) {
        const b = openDatabase(p, { readOnly: true }).db;
        try { assert.equal(canonicalJson(readFullState(b)), canonicalJson(st), "the untouched pre-cleanup data"); } finally { b.close(); }
      }
      assert.ok(!names(d).some((n) => /^state\.json\..*(repair|import)/.test(n) || n.includes(".tmp-")));
    } finally { s.close(); }
  });
});

describe("#5 deleteThread clears compacted_archives", () => {
  const compact = (s) => {
    const t = s.addThread({ title: "x" });
    for (let i = 0; i < 4; i++) s.addMessage(t.id, { role: "user", text: `m${i} /api/attachments/img_a.png` });
    s.setMessages(t.id, [{ id: "c", role: "system", text: "summary", meta: { compacted: true } }]);
    return t.id;
  };
  const rows = (s, id) => s.db.prepare("SELECT COUNT(*) AS n FROM compacted_archives WHERE thread_id = ?").get(id).n;

  test("only the deleted chat's archives go, and attachments are released", async () => {
    const s = open(tmp("arch"));
    try {
      const a = compact(s); const b = compact(s);
      const h = createStorageHygiene({ dataDir: s.dataDir, store: s });
      assert.deepEqual([rows(s, a), rows(s, b)], [1, 1]);
      s.deleteThread(a);
      assert.deepEqual([rows(s, a), rows(s, b)], [0, 1]);
      assert.equal(s.getCompactedArchive(b)[0].messages.length, 4);
      assert.ok((await h.collectRefs()).has("img_a.png"));
      s.deleteThread(b);
      assert.ok(!(await h.collectRefs()).has("img_a.png"));
    } finally { s.close(); }
  });

  test("same transaction: a failure keeps the chat, its messages and its archives", () => {
    const d = tmp("arch-tx"); const s = open(d);
    let id;
    try {
      id = compact(s);
      s.db.exec("CREATE TEMP TRIGGER no_del BEFORE DELETE ON compacted_archives BEGIN SELECT RAISE(ABORT, 'nope'); END;");
      assert.throws(() => s.deleteThread(id), /nope/);
      assert.ok(s.getThread(id)); assert.equal(rows(s, id), 1);
      assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM threads WHERE id = ?").get(id).n, 1, "the thread row rolled back too");
      s.db.exec("DROP TRIGGER no_del");
      s.deleteThread(id);
      assert.equal(rows(s, id), 0);
    } finally { s.close(); }
    const again = open(d);
    try { assert.ok(!again.getThread(id)); } finally { again.close(); }
  });
});

describe("#6 backup export defaults", () => {
  const src = () => { const d = tmp("bk"); fs.writeFileSync(path.join(d, "state.json"), JSON.stringify({ threads: [{ id: "t" }], settings: {} })); return d; };
  const eleven = "elevenchars"; const twelve = "twelve-chars";

  test("11 characters are refused for every new encrypted file, 12 accepted", async () => {
    assert.deepEqual([eleven.length, twelve.length, EXPORT_PASSWORD_MIN], [11, 12, 12]);
    const d = src(); const sync = tmp("sync"); const out = path.join(tmp("out"), "a.hmdbackup");
    const weak = { status: 400, message: /at least 12/ };
    await assert.rejects(createEncryptedBackup({ dataDir: d, outPath: out, password: eleven, includeVault: false }), weak);
    await assert.rejects(publishSyncSnapshot({ dataDir: d, syncDir: sync, password: eleven }), weak);
    await assert.rejects(publishSyncForDataDir({ dataDir: d, syncDir: sync, password: eleven }), weak);
    assert.ok(!fs.existsSync(out)); assert.deepEqual(names(sync), []);
    assert.equal((await createEncryptedBackup({ dataDir: d, outPath: out, password: twelve, includeVault: false })).ok, true);
    assert.equal(KDF_PARAMS.N, 16384);
  });

  test("an archive made with a 4-character password still decrypts and restores", async () => {
    const pw = "abcd";
    const header = {
      format: 1, kdf: "scrypt", kdfParams: { N: 16384, r: 8, p: 1, keyLen: 32 }, salt: crypto.randomBytes(32).toString("base64"), cipher: "aes-256-gcm",
      iv: crypto.randomBytes(12).toString("base64"), deviceId: "dev_old", revision: 1, createdAt: 1, includesVault: false, sourceType: "json", appVersion: "2.5.0",
    };
    const hb = Buffer.from(canonicalJson(header)); const len = Buffer.alloc(4); len.writeUInt32BE(hb.length);
    const c = crypto.createCipheriv("aes-256-gcm", crypto.scryptSync(pw, Buffer.from(header.salt, "base64"), 32, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }), Buffer.from(header.iv, "base64"));
    c.setAAD(hb);
    const stateJson = JSON.stringify({ threads: [{ id: "legacy" }] });
    const body = Buffer.concat([c.update(zlib.gzipSync(JSON.stringify({ sourceType: "json", stateJson, vault: null }))), c.final()]);
    const file = path.join(tmp("old"), "old.hmdbackup");
    fs.writeFileSync(file, Buffer.concat([Buffer.from("HMDBK1"), len, hb, c.getAuthTag(), body]));
    assert.equal((await decryptBackupFile({ filePath: file, password: pw })).bundle.stateJson, stateJson);
    const dst = tmp("dst");
    assert.equal((await restoreEncryptedBackup({ filePath: file, password: pw, dataDir: dst })).ok, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dst, "state.json"), "utf8")).threads[0].id, "legacy");
  });

  test("POST /api/backup/export leaves saved logins out unless explicitly asked", async (t) => {
    const d = tmp("route");
    const a = await startServer({ dataDir: d, swarmStatePath: path.join(d, "swarm.json"), homeDir: tmp("home"), port: 0, updatePollMs: 0, storageHygiene: false });
    t.after(() => a.close());
    const headers = { "content-type": "application/json", ...(a.accessToken ? { "x-hivemind-token": a.accessToken } : {}) };
    const dir = tmp("x"); let n = 0;
    const run = async (extra) => {
      const outPath = path.join(dir, `${++n}.hmdbackup`);
      const r = await fetch(`${a.url}/api/backup/export`, { method: "POST", headers, body: JSON.stringify({ outPath, password: twelve, ...extra }) });
      return { status: r.status, body: await r.json(), vault: fs.existsSync(outPath) ? inspectEncryptedBackup(outPath).header.includesVault : null };
    };
    for (const [extra, want] of [[{}, false], [{ includeVault: false }, false], [{ includeVault: "yes" }, false], [{ includeVault: true }, true], [{ includeLogins: true }, true]]) {
      const r = await run(extra);
      assert.equal(r.status, 200); assert.equal(r.vault, want, JSON.stringify(extra));
    }
    const weak = await run({ password: eleven });
    assert.equal(weak.status, 400); assert.match(weak.body.error, /at least 12/);
  });
});

describe("#15 offline voice Stop", () => {
  function rig() {
    const calls = [];
    const sherpa = { tts: (_s, text) => new Promise((resolve, reject) => calls.push({ text, done: () => resolve({ samples: new Float32Array([0, 0.5]), sampleRate: 16000 }), fail: reject })) };
    const voice = createVoiceService({
      store: { state: { settings: { voice: {} } } }, keystore: { getKey: async () => null, status: () => ({}) }, orchestrator: {}, endNow: async () => ({}),
      models: { engineSetup: (id) => ({ id, config: {} }), readyMap: () => ({}) }, sherpa,
    });
    return { calls, voice, say: (text, signal) => voice.tts({ text, engine: "piper" }, { signal }) };
  }
  const cancelled = { status: 499, aborted: true };
  const tick = () => sleep(5);

  test("Stop rejects at once, drops the late clip, and stays busy until the worker really finishes", async () => {
    const { calls, voice, say } = rig();
    const ac = new AbortController();
    const p = say("one", ac.signal);
    await tick();
    assert.equal(calls.length, 1);
    ac.abort();
    await assert.rejects(p, cancelled); // the worker has NOT answered yet
    assert.equal(voice.sherpaBusy(), true);
    calls[0].done();
    await tick();
    assert.equal(voice.sherpaBusy(), false);
    await assert.rejects(p, cancelled, "the stale clip never surfaces");
  });

  test("sentences waiting behind a stopped one never reach the worker; the next request still speaks", async () => {
    const { calls, voice, say } = rig();
    const ac = new AbortController();
    const all = ["one", "two", "three"].map((x) => say(x, ac.signal));
    await tick();
    assert.deepEqual(calls.map((c) => c.text), ["one"]);
    ac.abort();
    for (const p of all) await assert.rejects(p, cancelled);
    const next = say("new", new AbortController().signal);
    calls[0].fail(new Error("late worker error")); // must not become an unhandled rejection or break the queue
    await tick();
    assert.deepEqual(calls.map((c) => c.text), ["one", "new"]);
    calls[1].done();
    const r = await next;
    assert.equal(r.mime, "audio/wav"); assert.equal(r.audio.subarray(0, 4).toString(), "RIFF");
    assert.equal(voice.sherpaBusy(), false);
    await assert.rejects(say("x", AbortSignal.abort()), cancelled);
    assert.equal(calls.length, 2);
  });
});
