// v2.3 Wave A2 small half-wired fixes: GET /api/v2/claims + /api/v2/notes serve the orchestrator's LIVE claim registry and
// handoff note board, and the auto-update toast names the real Settings page.
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "../server/index.mjs";
import { createV2Router } from "../server/v2_routes.mjs";
import * as runners from "../server/runners.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-a2fix-"));
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* best effort */ } });

async function boot() {
  const dataDir = fs.mkdtempSync(path.join(tmpRoot, "srv-"));
  return startServer({
    port: 0, dataDir, homeDir: dataDir, swarmStatePath: path.join(dataDir, "shared-swarm.json"), runners,
    discover: async () => ({ at: Date.now(), clis: {}, local: {}, providers: {} }),
    agyRunner: async () => ({ ok: false, error: "agy not installed", buckets: {}, providers: {} }),
    telemetryPaths: { claudeRl: path.join(dataDir, "a.json"), fableRl: path.join(dataDir, "b.json"), codexRl: path.join(dataDir, "c.json"), codexSessions: path.join(dataDir, "s") },
    metricsOptions: { gpuSampler: { start() {}, stop() {}, latest: () => null }, intervalMs: 50 },
    hardwareOptions: { probe: async () => ({ cpuModel: "Test CPU", cpuCores: 8, totalRamGb: 64, gpuModel: null, vramTotalGb: null }), freemem: () => 48 * 1024 ** 3, totalmem: () => 64 * 1024 ** 3, gpuLiveProbe: async () => null },
  });
}

describe("v2.3 /api/v2/claims + /api/v2/notes are the orchestrator's live registry and board", () => {
  test("an active claim / note held by the orchestrator is returned over HTTP, and an HTTP note reaches the orchestrator", async () => {
    const app = await boot();
    try {
      const orch = app.orchestrator;
      assert.equal(orch.noteBoard, orch.handoffBoard, "noteBoard getter sits alongside claimRegistry");
      const c = orch.claimRegistry.claim({ paths: ["src/engine/physics.rs"], ownerId: "w_live1", ownerType: "worker", projectId: "p_live" });
      assert.equal(c.ok, true);
      const n = orch.noteBoard.post({ fromWorkerId: "w_live1", toWorkerId: "*", projectId: "p_live", paths: ["src/engine/physics.rs"], topic: "physics", body: "collision step now runs at 120 Hz" });
      assert.equal(n.ok, true);

      const claims = await (await fetch(`${app.url}/api/v2/claims`)).json();
      assert.ok(claims.claims.some((x) => x.ownerId === "w_live1" && /physics\.rs$/.test(x.path)), `live claim listed: ${JSON.stringify(claims)}`);
      const scoped = await (await fetch(`${app.url}/api/v2/claims?projectId=p_live`)).json();
      assert.equal(scoped.claims.length, 1);
      const notes = await (await fetch(`${app.url}/api/v2/notes?projectId=p_live`)).json();
      assert.ok(notes.notes.some((x) => /120 Hz/.test(x.body)), `live note listed: ${JSON.stringify(notes)}`);

      const r = await fetch(`${app.url}/api/v2/notes`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ projectId: "p_live", body: "please keep the 120 Hz step" }) });
      assert.equal(r.status, 201);
      assert.ok(orch.noteBoard.list({ projectId: "p_live" }).some((x) => /keep the 120 Hz/.test(x.body)), "an HTTP note lands on the orchestrator's board");

      orch.claimRegistry.release("w_live1");
      assert.equal((await (await fetch(`${app.url}/api/v2/claims`)).json()).claims.length, 0, "released claims disappear");
    } finally { await app.close(); }
  });
  test("isolated router (no orchestrator passed) still falls back to empty instances", async () => {
    const sent = [];
    const v2 = createV2Router({ dataDir: tmpRoot, send: (res, status, body) => { sent.push({ status, body }); return true; }, readBody: async () => ({}) });
    assert.equal(await v2.handle({ method: "GET" }, {}, new URL("http://127.0.0.1/api/v2/claims")), true);
    assert.deepEqual(sent.at(-1)?.body, { claims: [] });
    await v2.close();
  });
});

describe("v2.3 update toast names the real Settings page", () => {
  test("Profile & Updates (the old 'Profile, Data & Sync' page no longer exists)", () => {
    const src = fs.readFileSync(path.join(ROOT, "server", "updater.mjs"), "utf8");
    assert.match(src, /automatic updates are disabled \(Settings › Profile & Updates\)/);
    assert.doesNotMatch(src, /Profile, Data & Sync/);
    assert.match(fs.readFileSync(path.join(ROOT, "web", "settings_modal.js"), "utf8"), /label: "Profile & Updates"/);
  });
});
