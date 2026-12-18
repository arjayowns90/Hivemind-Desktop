// v2.0 Phase 1 Pass 1B guards: encrypted `.hmdbackup` (scrypt + AES-256-GCM, header as AAD), online SQLite backup of a
// live WAL database, vault re-wrapping, restore safety, immutable snapshot folder sync, conflict detection, HTTP routes.
// Every test works in os.tmpdir() only; the real app data folder is never touched.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DB_FILENAME, openDatabase, writeFullState, readFullState, canonicalJson, quickCheck } from "../server/db_store.mjs";
import {
  createEncryptedBackup, inspectEncryptedBackup, restoreEncryptedBackup, decryptBackupFile, publishSyncSnapshot, listSyncSnapshots,
  detectSyncConflicts, applyStagedRestore, BACKUP_MAGIC, WRONG_PASSWORD_ERROR, LIVE_DB_IN_SYNC_ERROR, SYNC_FILE_RE, RESTORE_STAGE_DIR,
} from "../server/backup_sync.mjs";
import { createPasswordVault } from "../server/password_vault.mjs";
import { startServer } from "../server/index.mjs";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v200-p1b-"));
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* Windows may hold a handle briefly */ } });
let n = 0;
const tmp = (name) => { const d = path.join(tmpRoot, `${name}-${++n}`); fs.mkdirSync(d, { recursive: true }); return d; };
const PW = "correct horse battery";
const SECRET = "Vault-Secret-Marker-7f3a9c";
const UNC = ["\\\\server\\share\\x.hmdbackup", "//server/share/x.hmdbackup"];

function sampleState() {
  return {
    version: 1,
    settings: { style: "minimal", voice: { mode: "local" } },
    projects: [{ id: "p1", name: "Alpha" }],
    threads: [
      { id: "t1", title: "Unicode 🐝 thread", projectId: "p1", updatedAt: 1700000000500 },
      { id: "t2", title: "Second", projectId: null, updatedAt: 1700000000100 },
    ],
    messages: {
      t1: [{ id: "m1", role: "user", text: "hello backup", at: 1 }, { id: "m2", role: "assistant", text: "reply ✓", at: 2 }],
      t2: [{ id: "m3", role: "user", text: "second thread", at: 3 }],
    },
    workers: [],
  };
}
const mockVault = () => [{ id: "pw_test_1", name: "Example", url: "https://example.test/login", origin: "https://example.test", username: "tester", password: SECRET }];
const listFiles = (d) => fs.readdirSync(d).sort();

/** A live hivemind.db with WAL active (connection left open, writes not checkpointed). */
function liveDb(dir) {
  const { db } = openDatabase(path.join(dir, DB_FILENAME));
  writeFullState(db, sampleState());
  assert.equal(db.prepare("PRAGMA journal_mode").get().journal_mode, "wal");
  assert.ok(fs.existsSync(path.join(dir, `${DB_FILENAME}-wal`)), "WAL file is active");
  return db;
}

describe("v2.0 Pass 1B encrypted .hmdbackup", () => {
  test("backup of a live WAL database: header inspectable without password, secrets never in plaintext", async (t) => {
    const src = tmp("src");
    const db = liveDb(src);
    t.after(() => db.close());
    const outPath = path.join(tmp("out"), "full.hmdbackup");
    const r = await createEncryptedBackup({ dataDir: src, outPath, password: PW, vaultExport: async () => mockVault(), appVersion: "2.0.0-test" });
    assert.equal(r.ok, true);
    const buf = fs.readFileSync(outPath);
    assert.equal(buf.subarray(0, 6).toString("ascii"), BACKUP_MAGIC);
    assert.equal(r.bytes, buf.length);
    assert.equal(buf.indexOf(Buffer.from(SECRET)), -1, "vault secret never appears in the file");
    assert.equal(buf.indexOf(Buffer.from("hello backup")), -1, "chat text never appears in the file");
    assert.ok(!("salt" in r.header) && !("iv" in r.header));
    const ins = inspectEncryptedBackup(outPath);
    assert.equal(ins.valid, true);
    assert.equal(ins.sha256, r.sha256);
    assert.equal(ins.header.sourceType, "sqlite");
    assert.equal(ins.header.includesVault, true);
    assert.equal(ins.header.cipher, "aes-256-gcm");
    assert.deepEqual(ins.header.kdfParams, { N: 16384, r: 8, p: 1, keyLen: 32 });
    assert.match(ins.header.deviceId, /^dev_[0-9a-f]{12}$/);
    assert.ok(!listFiles(src).some((f) => /backup-.*\.tmp/.test(f)), "temp online-backup file is cleaned up");
    for (const u of UNC) assert.throws(() => inspectEncryptedBackup(u), /UNC/);
    await assert.rejects(createEncryptedBackup({ dataDir: src, outPath: UNC[0], password: PW }), /UNC/);
    await assert.rejects(createEncryptedBackup({ dataDir: src, outPath, password: "abc" }), /at least 4/);
    await assert.rejects(createEncryptedBackup({ dataDir: src, outPath, password: null }), /at least 4/);
  });

  test("wrong password / flipped header byte / flipped ciphertext byte fail without touching the target", async () => {
    const src = tmp("src"); fs.writeFileSync(path.join(src, "state.json"), JSON.stringify(sampleState()));
    const outPath = path.join(tmp("out"), "j.hmdbackup");
    await createEncryptedBackup({ dataDir: src, outPath, password: PW, includeVault: false });
    const target = tmp("target");
    fs.writeFileSync(path.join(target, "state.json"), '{"keep":"me"}');
    const before = listFiles(target);
    const check = async (file, pw, re) => {
      await assert.rejects(restoreEncryptedBackup({ filePath: file, password: pw, dataDir: target }), re);
      assert.deepEqual(listFiles(target), before);
      assert.equal(fs.readFileSync(path.join(target, "state.json"), "utf8"), '{"keep":"me"}');
    };
    await check(outPath, "wrong password", new RegExp(WRONG_PASSWORD_ERROR));

    const buf = fs.readFileSync(outPath);
    const hLen = buf.readUInt32BE(6);
    const header = buf.subarray(10, 10 + hLen).toString("utf8");
    const at = header.indexOf('"createdAt":') + '"createdAt":'.length;
    const hdrFlip = Buffer.from(buf);
    hdrFlip[10 + at] = hdrFlip[10 + at] === 0x31 ? 0x32 : 0x31; // still valid canonical JSON -> only AAD catches it
    const f1 = path.join(path.dirname(outPath), "hdr.hmdbackup"); fs.writeFileSync(f1, hdrFlip);
    assert.equal(inspectEncryptedBackup(f1).valid, true, "header still parses");
    await check(f1, PW, new RegExp(WRONG_PASSWORD_ERROR));

    const ctFlip = Buffer.from(buf); ctFlip[ctFlip.length - 1] ^= 1;
    const f2 = path.join(path.dirname(outPath), "ct.hmdbackup"); fs.writeFileSync(f2, ctFlip);
    await check(f2, PW, new RegExp(WRONG_PASSWORD_ERROR));

    const tagFlip = Buffer.from(buf); tagFlip[10 + hLen] ^= 1;
    const f3 = path.join(path.dirname(outPath), "tag.hmdbackup"); fs.writeFileSync(f3, tagFlip);
    await check(f3, PW, new RegExp(WRONG_PASSWORD_ERROR));

    const bad = Buffer.from(buf); bad[0] = 0x58;
    const f4 = path.join(path.dirname(outPath), "magic.hmdbackup"); fs.writeFileSync(f4, bad);
    assert.equal(inspectEncryptedBackup(f4).valid, false);
    await check(f4, PW, /Not a valid Hivemind backup/);
    for (const u of UNC) await assert.rejects(restoreEncryptedBackup({ filePath: u, password: PW, dataDir: target }), /UNC/);
  });

  test("restore into a brand-new data folder: quick_check ok, every thread / message matches, vault re-wrapped", async (t) => {
    const src = tmp("src");
    const db = liveDb(src);
    t.after(() => db.close());
    const original = canonicalJson(readFullState(db));
    const srcDevice = db.prepare("SELECT value FROM meta WHERE key = 'device_id'").get().value;
    const outPath = path.join(tmp("out"), "r.hmdbackup");
    await createEncryptedBackup({ dataDir: src, outPath, password: PW, vaultExport: async () => mockVault() });

    const dest = path.join(tmp("new"), "data");
    const received = [];
    const r = await restoreEncryptedBackup({ filePath: outPath, password: PW, dataDir: dest, vaultImport: async (v) => { received.push(...v); return { added: v.length }; } });
    assert.equal(r.ok, true);
    assert.equal(r.sourceType, "sqlite");
    assert.equal(r.targetStorage, "sqlite");
    assert.equal(r.restoredVaultCount, 1);
    assert.equal(received[0].password, SECRET, "vaultImport receives the decrypted entries to re-encrypt locally");
    const rdb = new DatabaseSync(path.join(dest, DB_FILENAME));
    try {
      assert.equal(quickCheck(rdb), true);
      assert.equal(canonicalJson(readFullState(rdb)), original, "threads / messages round-trip exactly");
      assert.notEqual(rdb.prepare("SELECT value FROM meta WHERE key = 'device_id'").get().value, srcDevice, "restored copy gets its own sync device id");
    } finally { rdb.close(); }
    for (const f of [...listFiles(dest), path.basename(outPath)]) {
      const p = fs.existsSync(path.join(dest, f)) ? path.join(dest, f) : outPath;
      assert.equal(fs.readFileSync(p).indexOf(Buffer.from(SECRET)), -1, `no plaintext secret in ${f}`);
    }
  });

  test("restore over an existing data folder keeps a *.pre-restore-<ts>.bak; sqlite bundle restores into a json folder", async () => {
    const src = tmp("src");
    const sdb = openDatabase(path.join(src, DB_FILENAME)).db; writeFullState(sdb, sampleState()); sdb.close();
    const outPath = path.join(tmp("out"), "x.hmdbackup");
    await createEncryptedBackup({ dataDir: src, outPath, password: PW, includeVault: false });

    const jsonDir = tmp("json"); fs.writeFileSync(path.join(jsonDir, "state.json"), '{"old":true}');
    const r1 = await restoreEncryptedBackup({ filePath: outPath, password: PW, dataDir: jsonDir, now: () => 111 });
    assert.equal(r1.targetStorage, "json");
    assert.deepEqual(r1.preRestoreBackups, ["state.json.pre-restore-111.bak"]);
    assert.equal(fs.readFileSync(path.join(jsonDir, "state.json.pre-restore-111.bak"), "utf8"), '{"old":true}');
    assert.equal(canonicalJson(JSON.parse(fs.readFileSync(path.join(jsonDir, "state.json"), "utf8"))), canonicalJson(sampleState()));
    assert.ok(!fs.existsSync(path.join(jsonDir, DB_FILENAME)));

    const sqlDir = tmp("sql");
    const old = openDatabase(path.join(sqlDir, DB_FILENAME)).db; writeFullState(old, { version: 1, settings: { old: true } });
    const oldDevice = old.prepare("SELECT value FROM meta WHERE key = 'device_id'").get().value; old.close();
    const r2 = await restoreEncryptedBackup({ filePath: outPath, password: PW, dataDir: sqlDir, now: () => 222 });
    assert.deepEqual(r2.preRestoreBackups, [`${DB_FILENAME}.pre-restore-222.bak`]);
    const bak = new DatabaseSync(path.join(sqlDir, `${DB_FILENAME}.pre-restore-222.bak`));
    try { assert.deepEqual(readFullState(bak).settings, { old: true }); } finally { bak.close(); }
    const now = new DatabaseSync(path.join(sqlDir, DB_FILENAME));
    try {
      assert.equal(canonicalJson(readFullState(now)), canonicalJson(sampleState()));
      assert.equal(now.prepare("SELECT value FROM meta WHERE key = 'device_id'").get().value, oldDevice, "this machine keeps its device id");
    } finally { now.close(); }
  });

  test("includeVault: false -> vault null and header.includesVault false", async () => {
    const src = tmp("src"); fs.writeFileSync(path.join(src, "state.json"), JSON.stringify(sampleState()));
    const outPath = path.join(tmp("out"), "nv.hmdbackup");
    let called = false;
    const r = await createEncryptedBackup({ dataDir: src, outPath, password: PW, includeVault: false, vaultExport: async () => { called = true; return mockVault(); } });
    assert.equal(called, false);
    assert.equal(r.header.includesVault, false);
    assert.equal(r.header.sourceType, "json");
    const { bundle } = await decryptBackupFile({ filePath: outPath, password: PW });
    assert.equal(bundle.vault, null);
    let imported = false;
    const rr = await restoreEncryptedBackup({ filePath: outPath, password: PW, dataDir: tmp("dst"), vaultImport: async () => { imported = true; } });
    assert.equal(imported, false);
    assert.equal(rr.restoredVaultCount, 0);
  });

  test("real password vault: exportForBackup -> importFromBackup restores on another data folder, no plaintext on disk", async () => {
    const a = tmp("va");
    const va = createPasswordVault({ dataDir: a });
    await va.upsert({ url: "https://example.test", username: "tester", password: SECRET });
    const outPath = path.join(tmp("out"), "v.hmdbackup");
    fs.writeFileSync(path.join(a, "state.json"), "{}");
    await createEncryptedBackup({ dataDir: a, outPath, password: PW }); // default exporter reads browser_vault.bin
    const b = tmp("vb");
    const vb = createPasswordVault({ dataDir: b });
    const r = await restoreEncryptedBackup({ filePath: outPath, password: PW, dataDir: b, vaultImport: (v) => vb.importFromBackup(v) });
    assert.equal(r.restoredVaultCount, 1);
    const meta = await vb.listMeta();
    assert.equal(meta.total, 1);
    assert.equal((await vb.reveal(meta.items[0].id)).password, SECRET);
    for (const f of listFiles(b)) assert.equal(fs.readFileSync(path.join(b, f)).indexOf(Buffer.from(SECRET)), -1, `no plaintext in ${f}`);
    const again = await vb.importFromBackup((await decryptBackupFile({ filePath: outPath, password: PW })).bundle.vault);
    assert.equal(again.added, 0, "re-import is deduplicated");
  });
});

describe("v2.0 Pass 1B immutable snapshot folder sync", () => {
  const jsonData = () => { const d = tmp("data"); fs.writeFileSync(path.join(d, "state.json"), JSON.stringify(sampleState())); return d; };

  test("refuses the live data folder, a parent of it, a folder holding a live DB, and UNC paths", async () => {
    const parent = tmp("parent");
    const data = path.join(parent, "data"); fs.mkdirSync(data); fs.writeFileSync(path.join(data, "state.json"), "{}");
    const err = new RegExp(LIVE_DB_IN_SYNC_ERROR);
    await assert.rejects(publishSyncSnapshot({ dataDir: data, syncDir: data, password: PW }), err);
    await assert.rejects(publishSyncSnapshot({ dataDir: data, syncDir: data + path.sep, password: PW }), err);
    await assert.rejects(publishSyncSnapshot({ dataDir: data, syncDir: parent, password: PW }), err);
    const other = tmp("otherlive"); fs.writeFileSync(path.join(other, DB_FILENAME), "");
    await assert.rejects(publishSyncSnapshot({ dataDir: data, syncDir: other, password: PW }), err);
    for (const u of UNC) await assert.rejects(publishSyncSnapshot({ dataDir: data, syncDir: u, password: PW }), /UNC/);
    assert.deepEqual(listFiles(data), ["state.json"], "nothing written");
  });

  test("immutable filenames, prunes only this device's oldest beyond retain, never another device's", async () => {
    const sync = tmp("sync");
    const dA = jsonData(); const dB = jsonData();
    let clock = 1_800_000_000_000;
    const now = () => clock++;
    for (let rev = 1; rev <= 3; rev++) await publishSyncSnapshot({ dataDir: dB, syncDir: sync, password: PW, deviceId: "dev_bbbbbbbbbbbb", revision: rev, retain: 10, now });
    const results = [];
    for (let rev = 1; rev <= 4; rev++) results.push(await publishSyncSnapshot({ dataDir: dA, syncDir: sync, password: PW, deviceId: "dev_aaaaaaaaaaaa", revision: rev, retain: 2, now }));
    for (const r of results) assert.match(r.filename, SYNC_FILE_RE);
    assert.match(results[0].filename, /^hmd-sync-dev_aaaaaaaaaaaa-r000001-\d+\.hmdbackup$/);
    assert.deepEqual(results[2].pruned, [results[0].filename]);
    assert.deepEqual(results[3].pruned, [results[1].filename]);
    const files = listFiles(sync);
    assert.equal(files.filter((f) => f.includes("dev_aaaaaaaaaaaa")).length, 2);
    assert.equal(files.filter((f) => f.includes("dev_bbbbbbbbbbbb")).length, 3, "other device's snapshots untouched");
    assert.ok(!files.some((f) => f.endsWith(".tmp")));

    // Same device / revision / millisecond: a second file, never an overwrite.
    const fixed = () => 1_900_000_000_000;
    const x1 = await publishSyncSnapshot({ dataDir: dA, syncDir: sync, password: PW, deviceId: "dev_cccccccccccc", revision: 9, now: fixed });
    const bytes1 = fs.readFileSync(x1.filePath);
    const x2 = await publishSyncSnapshot({ dataDir: dA, syncDir: sync, password: PW, deviceId: "dev_cccccccccccc", revision: 9, now: fixed });
    assert.notEqual(x1.filename, x2.filename);
    assert.deepEqual(fs.readFileSync(x1.filePath), bytes1);

    fs.writeFileSync(path.join(sync, "hmd-sync-dev_dddddddddddd-r000001-1.hmdbackup"), "garbage");
    fs.copyFileSync(x1.filePath, path.join(sync, "hmd-sync-dev_spoofed-r000099-5.hmdbackup"));
    const list = listSyncSnapshots(sync);
    assert.equal(list.length, 7, "garbage and renamed / spoofed files are ignored");
    for (let i = 1; i < list.length; i++) assert.ok(list[i - 1].createdAt >= list[i].createdAt, "newest first");
    assert.deepEqual(Object.keys(list[0]).sort(), ["bytes", "createdAt", "deviceId", "filePath", "filename", "includesVault", "revision", "sha256"]);
    assert.equal(list[0].includesVault, false);
    for (const u of UNC) assert.throws(() => listSyncSnapshots(u), /UNC/);
  });

  test("detectSyncConflicts: up_to_date, remote_ahead, conflict", () => {
    const snap = (deviceId, revision, createdAt) => ({ filename: `hmd-sync-${deviceId}-r${revision}-${createdAt}.hmdbackup`, deviceId, revision, createdAt });
    const snaps = [snap("dev_local", 7, 50), snap("dev_other", 3, 40), snap("dev_other", 5, 60), snap("dev_third", 2, 30)];
    const base = { localDeviceId: "dev_local" };
    assert.equal(detectSyncConflicts([], { ...base, localRevision: 9 }).status, "up_to_date");
    assert.equal(detectSyncConflicts(snaps, { ...base, localRevision: 7, lastSyncedLocalRevision: 7, lastAppliedByDevice: { dev_other: 5, dev_third: { revision: 2 } } }).status, "up_to_date");
    const ahead = detectSyncConflicts(snaps, { ...base, localRevision: 7, lastSyncedLocalRevision: 7, lastAppliedByDevice: { dev_other: 3, dev_third: 2 } });
    assert.equal(ahead.status, "remote_ahead");
    assert.equal(ahead.latestRemote.revision, 5);
    assert.deepEqual(ahead.divergingDevices.map((d) => d.deviceId), ["dev_other"]);
    const conflict = detectSyncConflicts(snaps, { ...base, localRevision: 8, lastSyncedLocalRevision: 7, lastAppliedByDevice: { dev_other: 3, dev_third: 2 } });
    assert.equal(conflict.status, "conflict");
    assert.equal(conflict.latestRemote.deviceId, "dev_other");
    assert.equal(conflict.local.diverged, true);
    assert.equal(conflict.local.revision, 8);
    const fresh = detectSyncConflicts(snaps, { ...base, localRevision: 0 });
    assert.equal(fresh.status, "remote_ahead", "a fresh install fast-forwards");
    assert.deepEqual(fresh.divergingDevices.map((d) => d.deviceId), ["dev_other", "dev_third"]);
  });
});

describe("v2.0 Pass 1B HTTP routes", () => {
  test("auth, UNC / password / live-folder 400s, export + inspect + staged restore + sync round-trip", async (t) => {
    const d = tmp("app");
    const app = await startServer({ dataDir: d, swarmStatePath: path.join(d, "swarm.json"), homeDir: tmp("home"), port: 0, requireAuth: true, updatePollMs: 0 });
    t.after(() => app.close());
    const headers = { "x-hivemind-token": app.accessToken, "content-type": "application/json" };
    const post = (p, body, h = headers) => fetch(`${app.url}${p}`, { method: "POST", headers: h, body: JSON.stringify(body) });
    const out = path.join(tmp("exports"), "app.hmdbackup");
    const sync = tmp("syncfolder");

    for (const p of ["/api/backup/export", "/api/backup/inspect", "/api/backup/restore", "/api/sync/publish", "/api/sync/status"]) {
      const r = await post(p, {}, { "content-type": "application/json" });
      assert.equal(r.status, 401, `${p} needs the token`);
    }
    for (const u of UNC) {
      assert.equal((await post("/api/backup/export", { outPath: u, password: PW })).status, 400);
      assert.equal((await post("/api/backup/inspect", { filePath: u })).status, 400);
      assert.equal((await post("/api/backup/restore", { filePath: u, password: PW })).status, 400);
      assert.equal((await post("/api/sync/publish", { syncDir: u, password: PW })).status, 400);
      assert.equal((await post("/api/sync/status", { syncDir: u })).status, 400);
    }
    assert.equal((await post("/api/backup/export", { outPath: out })).status, 400, "missing password");
    assert.equal((await post("/api/sync/publish", { syncDir: sync })).status, 400, "missing password");
    const live = await post("/api/sync/publish", { syncDir: d, password: PW });
    assert.equal(live.status, 400);
    assert.match((await live.json()).error, new RegExp(LIVE_DB_IN_SYNC_ERROR));
    assert.equal((await post("/api/sync/status", { syncDir: d })).status, 400);

    const ex = await post("/api/backup/export", { outPath: out, password: PW });
    assert.equal(ex.status, 200);
    const exj = await ex.json();
    assert.equal(exj.ok, true);
    const ins = await (await post("/api/backup/inspect", { filePath: out })).json();
    assert.equal(ins.valid, true);
    assert.equal(ins.sha256, exj.sha256);
    assert.equal((await post("/api/backup/restore", { filePath: out, password: "nope-wrong" })).status, 400);
    assert.ok(!fs.existsSync(path.join(d, RESTORE_STAGE_DIR)), "wrong password stages nothing");
    const rs = await (await post("/api/backup/restore", { filePath: out, password: PW })).json();
    assert.equal(rs.staged, true);
    assert.equal(rs.restartRequired, true);
    assert.ok(fs.existsSync(path.join(d, RESTORE_STAGE_DIR, "payload.json.gz")));

    const pub = await (await post("/api/sync/publish", { syncDir: sync, password: PW })).json();
    assert.equal(pub.ok, true);
    assert.match(pub.filename, SYNC_FILE_RE);
    const st = await (await post("/api/sync/status", { syncDir: sync })).json();
    assert.equal(st.status, "up_to_date");
    assert.equal(st.snapshots.length, 1);
    assert.equal(st.snapshots[0].deviceId, st.deviceId);
    assert.ok(!("filePath" in st.snapshots[0]));
  });

  test("applyStagedRestore applies a staged restore on the next start and clears the stage", async () => {
    const src = tmp("src"); fs.writeFileSync(path.join(src, "state.json"), JSON.stringify(sampleState()));
    const out = path.join(tmp("out"), "s.hmdbackup");
    await createEncryptedBackup({ dataDir: src, outPath: out, password: PW, includeVault: false });
    const d = tmp("app"); fs.writeFileSync(path.join(d, "state.json"), '{"old":1}');
    const { stageEncryptedRestore } = await import("../server/backup_sync.mjs");
    await stageEncryptedRestore({ filePath: out, password: PW, dataDir: d });
    assert.equal(fs.readFileSync(path.join(d, "state.json"), "utf8"), '{"old":1}', "staging never touches live data");
    const r = await applyStagedRestore(d, { now: () => 333 });
    assert.equal(r.ok, true);
    assert.equal(fs.readFileSync(path.join(d, "state.json.pre-restore-333.bak"), "utf8"), '{"old":1}');
    assert.equal(canonicalJson(JSON.parse(fs.readFileSync(path.join(d, "state.json"), "utf8"))), canonicalJson(sampleState()));
    assert.ok(!fs.existsSync(path.join(d, RESTORE_STAGE_DIR)));
    assert.equal(await applyStagedRestore(d), null, "nothing staged -> no-op");
  });
});
