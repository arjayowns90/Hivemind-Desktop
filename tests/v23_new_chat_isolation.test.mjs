// v2.3 CTX-02 Full New Chat isolation: a New Chat / standalone chat never inherits the workspace's active project -
// not for links, permissions, Direct model pins, notes.md, the notes hand-off thread or the CLI Terminal.
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "../server/index.mjs";
import * as runners from "../server/runners.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-newchat-"));
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* best effort */ } });
const mk = (name) => { const d = path.join(tmpRoot, name); fs.mkdirSync(d, { recursive: true }); return d; };
const NODE_IDLE = { file: process.execPath, args: ["-e", "setInterval(() => {}, 1000);"], label: "fake shell" };
const same = (a, b) => path.resolve(String(a)).toLowerCase() === path.resolve(String(b)).toLowerCase();

async function boot() {
  const dataDir = mk(`srv-${Math.random().toString(36).slice(2)}`);
  const homeDir = mk(`home-${Math.random().toString(36).slice(2)}`);
  const app = await startServer({
    port: 0, dataDir, homeDir, swarmStatePath: path.join(dataDir, "shared-swarm.json"), runners,
    discover: async () => ({ at: Date.now(), clis: {}, local: {}, providers: {} }),
    agyRunner: async () => ({ ok: false, error: "agy not installed", buckets: {}, providers: {} }),
    telemetryPaths: { claudeRl: path.join(dataDir, "a.json"), fableRl: path.join(dataDir, "b.json"), codexRl: path.join(dataDir, "c.json"), codexSessions: path.join(dataDir, "s") },
    metricsOptions: { gpuSampler: { start() {}, stop() {}, latest: () => null }, intervalMs: 50 },
    hardwareOptions: { probe: async () => ({ cpuModel: "Test CPU", cpuCores: 8, totalRamGb: 64, gpuModel: null, vramTotalGb: null }), freemem: () => 48 * 1024 ** 3, totalmem: () => 64 * 1024 ** 3, gpuLiveProbe: async () => null },
    terminalOptions: { resolveCommand: async () => NODE_IDLE },
  });
  const post = (p, body) => fetch(`${app.url}${p}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
  return { app, post, homeDir };
}

describe("v2.3 CTX-02 POST /api/terminal/start never inherits activeProjectId on a New Chat", () => {
  test("explicit empty projectId / noProject -> home folder; real projectId -> that project; omitted -> active project", async () => {
    const { app, post, homeDir } = await boot();
    try {
      const projDir = mk("proj-starfall");
      const proj = await (await post("/api/projects", { name: "starfall", path: projDir })).json();
      assert.ok(proj.id, "project created");
      assert.equal((await (await post("/api/projects/active", { projectId: proj.id })).json()).activeProjectId, proj.id);
      const start = async (query, body) => {
        const r = await post(`/api/terminal/start${query}`, { kind: "powershell", ...body });
        assert.equal(r.status, 200);
        const s = await r.json();
        await post("/api/terminal/stop", { id: s.id });
        return s;
      };
      // New Chat (client sends ?projectId= plus noProject: true)
      let s = await start("?projectId=", { noProject: true, projectId: "" });
      assert.ok(same(s.cwd, homeDir), `New Chat terminal starts in the home folder (got ${s.cwd})`);
      assert.ok(!same(s.cwd, projDir), "never the active project's folder");
      // an explicit empty projectId alone is enough
      s = await start("?projectId=", {});
      assert.ok(same(s.cwd, homeDir), "empty projectId = no project");
      // noProject alone (no query) is enough too
      s = await start("", { noProject: true });
      assert.ok(same(s.cwd, homeDir), "noProject: true = no project");
      // a chat in a project starts in that project
      s = await start(`?projectId=${encodeURIComponent(proj.id)}`, {});
      assert.ok(same(s.cwd, projDir), "project chat -> project folder");
      // an omitted projectId keeps the legacy fallback to the active project
      s = await start("", {});
      assert.ok(same(s.cwd, projDir), "omitted projectId -> active project (unchanged)");
    } finally { await app.close(); }
  });
});

describe("v2.3 CTX-02 client call sites use currentProjectId()", () => {
  const app = fs.readFileSync(path.join(ROOT, "web", "app.js"), "utf8");
  const body = (start, end) => { const i = app.indexOf(start); assert.ok(i >= 0, start); return app.slice(i, app.indexOf(end, i + start.length)); };
  test("links, permission, Direct model, notes, hand-off and terminal never read the workspace active project", () => {
    assert.match(app, /const linkProjectId = \(\) => currentProjectId\(\) \|\| undefined;/);
    assert.match(body("async setPermission(mode) {", "},"), /projectId: currentProjectId\(\) \|\| undefined/);
    assert.match(body("async setDirectModel(directModel) {", "await apiPatch("), /projectId: currentProjectId\(\) \|\| undefined/);
    const notes = body("async function loadNotes() {", "function renderHandoff(");
    assert.match(notes, /const pid = currentProjectId\(\);/); assert.doesNotMatch(notes, /activeProjectId/);
    assert.match(app, /title: "notes\.md hand-off" \}\)/); assert.match(app, /projectId: currentProjectId\(\) \|\| undefined, title: "notes\.md hand-off"/);
    const term = body("async function startTerminal(kind) {", "$(\"#termPills\")");
    assert.match(term, /const pid = currentProjectId\(\);/); assert.match(term, /noProject: true, projectId: ""/); assert.doesNotMatch(term, /activeProjectId/);
    assert.match(app, /if \(S\.notesProject !== \(currentProjectId\(\) \|\| null\)\) loadNotes\(\);/);
  });
  test("switching threads or clicking New Chat re-runs loadNotes() at once", () => {
    assert.match(body("function openThread(id) {", "\n}\n"), /loadNotes\(\);/);
    assert.match(body('$("#addThread").onclick = async () => {', "\n};\n"), /loadNotes\(\);/);
  });
});
