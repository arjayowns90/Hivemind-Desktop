// v2.4.3 Wave 1 — DAT-10 safe attachment GC.
//  1. A malformed RAW compacted_archives row aborts the sweep (fail closed) - never masked as [].
//  2. A content-addressed imp_<hash> referenced only from an archive survives; a reused one is touched (utimes).
//  3. Boot provenance gate: an empty / repaired boot disables attachment GC.
//  4. > 50% orphan tripwire stops an automatic sweep; manual preview still works.
//  5. 30-day quarantine (never unlink), GET self-heal + auto-GC latch-off, purge re-checks references, backup
//     reconciliation restores referenced quarantined files before an export (and never exports hygiene data).
// Temp data lives in os.tmpdir() and is removed after each test.
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StateStore } from "../server/state_store.mjs";
import { appendCompactedArchive } from "../server/db_store.mjs";
import {
  createStorageHygiene, collectAttachmentRefs, readHygieneState, HYGIENE_TRASH_DIR, HYGIENE_STATE_FILE,
  listQuarantinedAttachments, ORPHAN_TRIPWIRE_MIN_FILES,
} from "../server/storage_hygiene.mjs";
import { saveImportedImage } from "../server/chat_import.mjs";
import { decryptBackupFile } from "../server/backup_sync.mjs";
import { startServer } from "../server/index.mjs";

const temps = [];
const tmp = (name) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), `hmd-v243-gc-${name}-`)); temps.push(d); return d; };
after(() => { for (const d of temps) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } } });
const DAY = 24 * 60 * 60 * 1000;
const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const PNG = Buffer.from(PNG_B64, "base64");
const att = (d, name, days = 10) => { const p = path.join(d, "attachments", name); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, PNG); const t = new Date(Date.now() - days * DAY); fs.utimesSync(p, t, t); return p; };
const link = (name) => ({ attachments: [{ name, url: `/api/attachments/${name}` }] });

/** A healthy SQLite profile (closed + reopened so the boot provenance is "ok"). */
function healthyStore(d, refs = []) {
  const s1 = new StateStore({ dataDir: d, storage: "sqlite" });
  const t = s1.addThread({ title: "Pictures" });
  for (const r of refs) s1.addMessage(t.id, { role: "user", text: "see image", meta: link(r) });
  s1.flush(); s1.close();
  const s2 = new StateStore({ dataDir: d, storage: "sqlite" });
  return { store: s2, threadId: t.id };
}

describe("v2.4.3 DAT-10 attachment GC", () => {
  test("a malformed RAW compacted_archives row aborts the sweep (fail closed)", async () => {
    const d = tmp("corrupt");
    const { store } = healthyStore(d, ["img_kept1.png"]);
    try {
      att(d, "img_kept1.png"); att(d, "img_orphan1.png");
      store.db.prepare("INSERT INTO compacted_archives (thread_id, compacted_at, summary, message_count, payload) VALUES (?, ?, ?, ?, ?)").run("t-x", Date.now(), "", 1, "{not json");
      await assert.rejects(collectAttachmentRefs({ dataDir: d, store }), /malformed.*fail closed/);
      const h = createStorageHygiene({ dataDir: d, store });
      const sum = await h.summary();
      assert.match(String(sum.categories.attachments.gcBlocked), /malformed/);
      assert.equal(sum.categories.attachments.reclaimableCount, 0);
      const r = await h.clean({ planId: sum.planId, categories: ["attachments"] });
      assert.ok(fs.existsSync(path.join(d, "attachments", "img_orphan1.png")), "nothing moved when the scan fails");
      assert.equal(r.quarantinedBytes, 0);
    } finally { store.close(); }
  });

  test("shared imp_<hash> referenced only from a compaction archive survives; a reused import is touched", async () => {
    const d = tmp("imp");
    const { store, threadId } = healthyStore(d, []);
    try {
      const first = saveImportedImage(path.join(d, "attachments"), PNG_B64);
      const name = first.url.split("/").pop();
      assert.match(name, /^imp_[0-9a-f]{16}\.png$/);
      const fp = path.join(d, "attachments", name);
      const old = new Date(Date.now() - 30 * DAY); fs.utimesSync(fp, old, old);
      const again = saveImportedImage(path.join(d, "attachments"), PNG_B64);
      assert.equal(again.url, first.url, "content-addressed: one file");
      assert.ok(Date.now() - fs.statSync(fp).mtimeMs < DAY, "reuse touched the file (utimes)");
      fs.utimesSync(fp, old, old);
      appendCompactedArchive(store.db, { threadId, compactedAt: Date.now(), summary: "s", messages: [{ id: "m1", role: "user", text: "pic", meta: link(name) }] });
      att(d, "img_unused.png");
      const refs = await collectAttachmentRefs({ dataDir: d, store });
      assert.ok(refs.has(name), "found in the RAW archive payload");
      const h = createStorageHygiene({ dataDir: d, store });
      const sum = await h.summary();
      const r = await h.clean({ planId: sum.planId, categories: ["attachments"] });
      assert.equal(r.ok, true, JSON.stringify(r.errors));
      assert.ok(fs.existsSync(fp), "the shared imp_ file survives");
      assert.equal(fs.existsSync(path.join(d, "attachments", "img_unused.png")), false);
    } finally { store.close(); }
  });

  test("boot provenance: an empty first boot disables attachment GC; a healthy reopen allows it", async () => {
    const d = tmp("boot");
    const fresh = new StateStore({ dataDir: d, storage: "sqlite" });
    try {
      assert.equal(fresh.bootProvenance.gcAllowed, false);
      att(d, "img_orphan2.png");
      const h = createStorageHygiene({ dataDir: d, store: fresh });
      assert.match(String(h.gcBlockedReason()), /empty database/);
      const sum = await h.summary();
      assert.equal(sum.categories.attachments.reclaimableCount, 0);
      fresh.addThread({ title: "now there is data" }); fresh.flush();
    } finally { fresh.close(); }
    const again = new StateStore({ dataDir: d, storage: "sqlite" });
    try {
      assert.equal(again.bootProvenance.gcAllowed, true);
      assert.equal(createStorageHygiene({ dataDir: d, store: again }).gcBlockedReason(), null);
    } finally { again.close(); }
  });

  test("> 50% orphan tripwire stops an automatic sweep (manual preview required)", async () => {
    const d = tmp("trip");
    const refs = Array.from({ length: 5 }, (_, i) => `img_ref${i}.png`);
    const { store } = healthyStore(d, refs);
    try {
      for (const r of refs) att(d, r);
      for (let i = 0; i < ORPHAN_TRIPWIRE_MIN_FILES; i++) att(d, `img_orph${i}.png`);
      const h = createStorageHygiene({ dataDir: d, store });
      h.setConfig({ autoCleanAttachments: true });
      const rep = await h.runAutomatic();
      assert.equal(rep.ran, true);
      assert.equal(rep.attachments.tripwire, true);
      assert.equal(fs.readdirSync(path.join(d, "attachments")).length, 25, "nothing moved");
      assert.equal(readHygieneState(d).notice.kind, "tripwire");
      // a manual Preview -> Clean is still allowed (the user reviewed the list)
      const sum = await h.summary();
      assert.equal(sum.categories.attachments.reclaimableCount, ORPHAN_TRIPWIRE_MIN_FILES);
    } finally { store.close(); }
  });

  test("30-day quarantine, GET self-heal + auto-GC latch-off, purge re-checks references, backup reconciliation", async (t) => {
    const d = tmp("http");
    healthyStore(d, ["img_live.png"]).store.close();
    const app = await startServer({ dataDir: d, swarmStatePath: path.join(d, "swarm.json"), homeDir: tmp("home"), port: 0, requireAuth: true, updatePollMs: 0, startScheduler: false, storageHygiene: false });
    t.after(() => app.close());
    const H = { "x-hivemind-token": app.accessToken, "content-type": "application/json" };
    const get = (p) => fetch(`${app.url}${p}`, { headers: H });
    const post = (p, b) => fetch(`${app.url}${p}`, { method: "POST", headers: H, body: JSON.stringify(b) });
    for (const n of ["img_live.png", "img_heal.png", "img_back.png", "img_gone.png", "img_young.png"]) att(d, n, n === "img_young.png" ? 1 : 10);
    assert.equal(app.store.bootProvenance.gcAllowed, true);
    await post("/api/storage/config", { autoCleanAttachments: true });

    const sum = await (await get("/api/storage/summary")).json();
    assert.equal(sum.categories.attachments.reclaimableCount, 3, "unreferenced, owned and >= 7 days old only");
    const r = await (await post("/api/storage/clean", { planId: sum.planId, categories: ["attachments"] })).json();
    assert.equal(r.ok, true, JSON.stringify(r)); assert.ok(r.quarantinedBytes > 0); assert.equal(r.freedBytes, 0, "nothing unlinked");
    for (const n of ["img_heal.png", "img_back.png", "img_gone.png"]) assert.equal(fs.existsSync(path.join(d, "attachments", n)), false);
    for (const n of ["img_live.png", "img_young.png"]) assert.ok(fs.existsSync(path.join(d, "attachments", n)));
    assert.equal((await listQuarantinedAttachments(d)).length, 3);

    // GET self-heal: restored, served, and automatic attachment GC latches off with a notice
    const healed = await get("/api/attachments/img_heal.png");
    assert.equal(healed.status, 200);
    assert.deepEqual(Buffer.from(await healed.arrayBuffer()), PNG);
    assert.ok(fs.existsSync(path.join(d, "attachments", "img_heal.png")));
    const cfg = readHygieneState(d);
    assert.equal(cfg.autoCleanAttachments, false); assert.equal(cfg.notice.kind, "self-heal");
    assert.equal((await get("/api/attachments/img_never.png")).status, 404);

    // backup reconciliation: a quarantined file that is referenced again goes back BEFORE the export
    app.store.addMessage(app.store.state.threads[0].id, { role: "user", text: "again", meta: link("img_back.png") });
    const outPath = path.join(tmp("bk"), "x.hmdbackup");
    const ex = await (await post("/api/backup/export", { outPath, password: "correct horse battery 9" })).json();
    assert.equal(ex.ok, true, JSON.stringify(ex));
    assert.equal(ex.reconciledAttachments, 1);
    assert.ok(fs.existsSync(path.join(d, "attachments", "img_back.png")));
    const { bundle } = await decryptBackupFile({ filePath: outPath, password: "correct horse battery 9" });
    const names = bundle.extras.attachments.map((a) => a.name);
    assert.ok(names.includes("img_back.png")); assert.ok(!names.includes("img_gone.png"), "unreferenced quarantine stays out");
    assert.ok(!(HYGIENE_STATE_FILE in bundle.extras.stores), "hygiene ledger is never exported");
    assert.ok(ex.machineLocalNotExported.includes("machine_local.json"));

    // Empty quarantine now: needs confirmation, re-checks references per file right before the unlink
    const sum2 = await (await get("/api/storage/summary")).json();
    assert.equal((await post("/api/storage/clean", { planId: sum2.planId, action: "purge_quarantine" })).status, 400, "explicit confirmation required");
    fs.mkdirSync(path.join(d, HYGIENE_TRASH_DIR, "attachments", "r1700000000000-abc"), { recursive: true });
    fs.writeFileSync(path.join(d, HYGIENE_TRASH_DIR, "attachments", "r1700000000000-abc", "img_live2.png"), PNG);
    app.store.addMessage(app.store.state.threads[0].id, { role: "user", text: "uses live2", meta: link("img_live2.png") });
    const purge = await (await post("/api/storage/clean", { planId: sum2.planId, action: "purge_quarantine", confirm: true })).json();
    assert.equal(purge.ok, true, JSON.stringify(purge));
    assert.equal(purge.restored, 1, "a still-referenced file is put back instead of deleted");
    assert.ok(fs.existsSync(path.join(d, "attachments", "img_live2.png")));
    assert.ok(purge.freedBytes > 0, "img_gone.png was deleted");
    assert.deepEqual(await listQuarantinedAttachments(d), []);
  });
});
