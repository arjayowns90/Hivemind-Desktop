// v2.4.3 Wave 1 — SET-06 machine-local custom voice models folder.
//  1. Strict path validation: UNC, drive roots, relative, '..', inside the data folder and junction escapes are rejected.
//  2. machine_local.json is never exported nor overwritten by a restore.
//  3. A missing custom folder (unplugged drive) BLOCKS downloads - nothing is silently re-created on the default drive.
//  4. 409 while a download runs; a verified Move copies + validates + commits before removing ONLY owned catalog
//     subfolders (unrelated files stay); Switch only leaves the old folder alone; valid models are adopted; Reset.
// All folders live under os.tmpdir() and are removed afterwards.
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  MACHINE_LOCAL_FILE, MODELS_DIR_UNAVAILABLE_ERROR, INSTALLED_MARKER, validateModelsDirPath, validateInstalledModel,
  readMachineLocal, writeMachineLocal, modelsDirStatus,
} from "../server/voice_models.mjs";
import { createEncryptedBackup, decryptBackupFile, restoreEncryptedBackup, BACKUP_MACHINE_LOCAL } from "../server/backup_sync.mjs";
import { startServer } from "../server/index.mjs";
import { rmDirRetry } from "../scripts/boot_probe.mjs";

const temps = [];
const tmp = (name) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), `hmd-v243-md-${name}-`)); temps.push(d); return d; };
after(async () => { for (const d of temps) await rmDirRetry(d).catch(() => {}); });
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const PW = "correct horse battery 9";

/** A valid installed runtime + Piper layout (what validateInstalledModel requires). */
function fakeInstall(modelsDir, ids = ["runtime", "piper"]) {
  for (const id of ids) {
    const dir = path.join(modelsDir, id);
    if (id === "runtime") {
      fs.mkdirSync(path.join(dir, "node_modules", "sherpa-onnx-node"), { recursive: true });
      fs.writeFileSync(path.join(dir, "node_modules", "sherpa-onnx-node", "package.json"), "{}");
      fs.mkdirSync(path.join(dir, "node_modules", "sherpa-onnx-win-x64"), { recursive: true });
      fs.writeFileSync(path.join(dir, "node_modules", "sherpa-onnx-win-x64", "sherpa-onnx.node"), "native");
    } else {
      fs.mkdirSync(path.join(dir, "espeak-ng-data"), { recursive: true });
      fs.writeFileSync(path.join(dir, "espeak-ng-data", "phontab"), "x".repeat(64));
      fs.writeFileSync(path.join(dir, "en.onnx"), "model-bytes");
      fs.writeFileSync(path.join(dir, "tokens.txt"), "a 1");
    }
    fs.writeFileSync(path.join(dir, INSTALLED_MARKER), JSON.stringify({ id, installedAt: 1 }));
  }
}

function fakeSherpa() {
  const calls = [];
  return { calls, async tts() { return { samples: new Float32Array(4), sampleRate: 22050 }; }, async stt() { return { text: "" }; }, async streamPush() { return { partial: "" }; }, async streamDrop() { return {}; }, async stop() { calls.push(["stop"]); }, running: false };
}

async function boot({ dataDir = tmp("data"), fetchImpl } = {}) {
  const sherpa = fakeSherpa();
  const app = await startServer({
    port: 0, dataDir, swarmStatePath: path.join(dataDir, "shared-swarm.json"), homeDir: dataDir,
    discover: async () => ({ at: Date.now(), clis: {}, local: {}, providers: {} }),
    agyRunner: async () => ({ ok: false, error: "agy not installed", buckets: {}, providers: {} }),
    telemetryPaths: { claudeRl: path.join(dataDir, "n1.json"), fableRl: path.join(dataDir, "n2.json"), codexRl: path.join(dataDir, "n3.json"), codexSessions: path.join(dataDir, "ns") },
    metricsOptions: { gpuSampler: { start() {}, stop() {}, latest: () => null }, intervalMs: 50 },
    hardwareOptions: { probe: async () => ({ cpuModel: "T", cpuCores: 4, totalRamGb: 8, platform: "test", detectedAt: 1 }), freemem: () => 4e9, totalmem: () => 8e9, gpuLiveProbe: async () => ({ gpuPct: null, vramUsed: null }), gpuCacheMs: 0 },
    claudeUsageFetch: async () => { throw new Error("offline"); }, startScheduler: false, storageHygiene: false,
    requireAuth: true, accessToken: "v243-models-token",
    voiceModelOptions: {
      fetchImpl: fetchImpl || (async () => { throw new Error("no network in tests"); }),
      plan: (id) => [{ url: `https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/${id}.tar.gz`, bytes: 1000, layout: "top", top: "x", into: "." }],
      platform: "win32", arch: "x64", emitEveryMs: 0,
    },
    sherpaHost: sherpa,
  });
  const base = `http://127.0.0.1:${app.port}`;
  const H = { "x-hivemind-token": "v243-models-token", "content-type": "application/json" };
  const post = (p, b) => fetch(`${base}${p}`, { method: "POST", headers: H, body: JSON.stringify(b) });
  const get = (p) => fetch(`${base}${p}`, { headers: H });
  return { app, dataDir, sherpa, post, get, close: () => app.close() };
}

describe("v2.4.3 SET-06 machine-local models folder", () => {
  test("strict path validation: UNC / drive root / relative / '..' / data folder / junction escape rejected", () => {
    const dataDir = tmp("val-data");
    const ok = path.join(tmp("val-ok"), "Models");
    const v = (p) => validateModelsDirPath(p, { dataDir, installDir: null, winDir: null });
    assert.equal(v(ok), path.resolve(ok), "a normal local folder (not yet created) is accepted");
    assert.throws(() => v("\\\\server\\share\\models"), /UNC/);
    assert.throws(() => v("//server/share/models"), /UNC/);
    assert.throws(() => v(path.parse(os.tmpdir()).root), /drive root/);
    assert.throws(() => v("models"), /full folder path/);
    assert.throws(() => v(`${ok}${path.sep}..${path.sep}x`), /'\.\.'/);
    assert.throws(() => v(path.join(dataDir, "models")), /outside the Hivemind data folder/);
    assert.throws(() => v(""), /Pick a folder/);
    assert.throws(() => validateModelsDirPath(path.join(os.tmpdir(), "x"), { dataDir, winDir: os.tmpdir() }), /Windows folder/);
    const real = tmp("val-real");
    const link = path.join(tmp("val-link"), "jn");
    fs.symlinkSync(real, link, "junction");
    assert.throws(() => v(path.join(link, "Models")), /junction or symbolic link/);
  });

  test("models folder status: default / ok / missing / unavailable error text", () => {
    const def = path.join(tmp("st"), "models");
    assert.equal(modelsDirStatus({ customDir: null, defaultDir: def }).state, "default");
    const custom = tmp("st-custom");
    assert.equal(modelsDirStatus({ customDir: custom, defaultDir: def }).state, "ok");
    assert.equal(modelsDirStatus({ customDir: path.join(custom, "unplugged"), defaultDir: def }).state, "missing");
    assert.equal(MODELS_DIR_UNAVAILABLE_ERROR, "Models folder unavailable — reconnect drive or reset to default");
  });

  test("machine_local.json is never exported and never overwritten by a restore", async () => {
    assert.ok(BACKUP_MACHINE_LOCAL.includes(MACHINE_LOCAL_FILE));
    const src = tmp("bk-src");
    fs.writeFileSync(path.join(src, "state.json"), JSON.stringify({ threads: [], projects: [] }));
    writeMachineLocal(src, { modelsDir: path.join(tmp("bk-models"), "M") });
    const out = path.join(tmp("bk-out"), "x.hmdbackup");
    const r = await createEncryptedBackup({ dataDir: src, outPath: out, password: PW, includeVault: false });
    assert.equal(r.ok, true);
    assert.ok(r.machineLocalNotExported.includes(MACHINE_LOCAL_FILE));
    const { bundle } = await decryptBackupFile({ filePath: out, password: PW });
    assert.ok(!(MACHINE_LOCAL_FILE in (bundle.extras?.stores || {})));
    assert.equal(JSON.stringify(bundle).includes("bk-models"), false, "the folder path never leaves the machine");
    const dst = tmp("bk-dst");
    const mine = writeMachineLocal(dst, { modelsDir: path.join(tmp("bk-dst-models"), "Mine") });
    const rr = await restoreEncryptedBackup({ filePath: out, password: PW, dataDir: dst, backupExisting: false });
    assert.equal(rr.ok, true);
    assert.deepEqual(readMachineLocal(dst), mine, "this PC's models folder setting survives the restore");
  });

  test("a missing custom folder blocks downloads and is never re-created (no silent fallback to the default drive)", async () => {
    const dataDir = tmp("miss");
    const gone = path.join(tmp("miss-drive"), "Unplugged", "Models");
    writeMachineLocal(dataDir, { modelsDir: gone });
    const s = await boot({ dataDir });
    try {
      const st = await (await s.get("/api/voice/models")).json();
      assert.equal(st.modelsDir.state, "missing"); assert.equal(st.modelsDir.dir, gone);
      const d = await s.post("/api/voice/models/download", { id: "piper" });
      assert.equal(d.status, 409);
      assert.equal((await d.json()).error, MODELS_DIR_UNAVAILABLE_ERROR);
      await tick(30);
      assert.equal(fs.existsSync(gone), false, "the unplugged folder is not re-created");
      assert.equal(fs.existsSync(path.join(dataDir, "models")), false, "no silent fallback into the data folder");
      // Reset to default recovers
      const rs = await (await s.post("/api/voice/models/dir", { reset: true })).json();
      assert.equal(rs.ok, true); assert.equal(rs.modelsDir.state, "default");
      assert.equal(readMachineLocal(dataDir).modelsDir, undefined);
    } finally { await s.close(); }
  });

  test("409 while a download runs; verified Move, Switch only, adoption and Reset touch only owned model folders", async () => {
    let release;
    const hanging = (url, { signal } = {}) => new Promise((_, reject) => {
      release = () => reject(new Error("aborted"));
      signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
    });
    const s = await boot({ fetchImpl: hanging });
    try {
      const def = path.join(s.dataDir, "models");
      fakeInstall(def);
      fs.writeFileSync(path.join(def, "my-notes.txt"), "unrelated user file");
      assert.equal(validateInstalledModel(def, "piper").ok, true);
      assert.equal(validateInstalledModel(def, "runtime").ok, true);
      const target = path.join(tmp("move"), "VoiceModels");

      // busy: a running download refuses the switch with 409 (nothing written)
      await s.post("/api/voice/models/download", { id: "kokoro" });
      for (let i = 0; i < 50 && !release; i++) await tick(10);
      const busy = await s.post("/api/voice/models/dir", { path: target });
      assert.equal(busy.status, 409);
      assert.match((await busy.json()).error, /Wait for the running voice model download/);
      assert.equal(fs.existsSync(path.join(s.dataDir, MACHINE_LOCAL_FILE)), false);
      await s.post("/api/voice/models/remove", { id: "kokoro" }); // cancels the queued / hanging download
      for (let i = 0; i < 50; i++) { const st = await (await s.get("/api/voice/models")).json(); if (!st.models.some((m) => ["queued", "downloading", "extracting"].includes(m.state))) break; await tick(10); }

      // verified Move
      const mv = await s.post("/api/voice/models/dir", { path: target });
      const mj = await mv.json();
      assert.equal(mv.status, 200, JSON.stringify(mj));
      assert.deepEqual(mj.moved.sort(), ["piper", "runtime"]);
      assert.deepEqual(mj.removedFromOld.sort(), ["piper", "runtime"]);
      assert.equal(mj.modelsDir.state, "ok"); assert.equal(mj.modelsDir.dir, path.resolve(target));
      assert.ok(s.sherpa.calls.some((c) => c[0] === "stop"), "the Sherpa worker stopped first (DLL locks)");
      assert.equal(validateInstalledModel(target, "piper").ok, true);
      assert.equal(fs.existsSync(path.join(def, "piper")), false);
      assert.equal(fs.readFileSync(path.join(def, "my-notes.txt"), "utf8"), "unrelated user file", "unrelated files untouched");
      assert.equal(readMachineLocal(s.dataDir).modelsDir, path.resolve(target));
      assert.equal((await (await s.get("/api/voice/models")).json()).ready.piper, true);
      assert.equal(fs.readdirSync(target).some((n) => n.endsWith(".hmd-migrating")), false);

      // Switch only + adoption: the new folder already has a valid Piper; the old folder is left alone
      const third = tmp("adopt");
      fakeInstall(third, ["piper"]);
      fs.writeFileSync(path.join(third, "readme.txt"), "keep");
      const sw = await (await s.post("/api/voice/models/dir", { path: third, migrate: false })).json();
      assert.equal(sw.ok, true, JSON.stringify(sw));
      assert.deepEqual(sw.moved, []); assert.ok(sw.adopted.includes("piper"));
      assert.equal(validateInstalledModel(target, "runtime").ok, true, "Switch only never removes the old copies");
      assert.equal(fs.readFileSync(path.join(third, "readme.txt"), "utf8"), "keep");

      // Reset to default (switch only): machine_local.json drops the custom folder, both folders stay intact
      const rs = await (await s.post("/api/voice/models/dir", { reset: true, migrate: false })).json();
      assert.equal(rs.ok, true); assert.equal(rs.modelsDir.state, "default");
      assert.equal(readMachineLocal(s.dataDir).modelsDir, undefined);
      assert.ok(fs.existsSync(path.join(third, "piper")) && fs.existsSync(path.join(target, "runtime")));

      // invalid input never reaches the filesystem
      assert.equal((await s.post("/api/voice/models/dir", { path: "\\\\nas\\share\\models" })).status, 400);
      assert.equal((await s.post("/api/voice/models/dir", { path: path.join(s.dataDir, "elsewhere") })).status, 400);
    } finally { await s.close(); }
  });
});
