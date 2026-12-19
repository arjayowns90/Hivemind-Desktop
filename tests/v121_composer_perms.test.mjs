import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { startServer } from "../server/index.mjs";
import { StateStore } from "../server/state_store.mjs";
import { groupThreadsByOrigin } from "../web/composer_menu.js";

test("project files, conversation settings and approval lifecycle", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "composer-test-"));
  const workspace = path.join(root, "workspace");
  const options = { dataDir: path.join(root, "state"), swarmStatePath: path.join(root, "board.json") };
  const calls = [];
  const plan = 'REPLY_TO_USER:\nInspect and edit.\nDISPATCH_PLAN:\n[{"task":"Update report","provider":"codex"}]\nPLANNED_OPS:\n{"queenSignedOff":true,"ops":[{"op":"tick","match":"Update report"}]}';
  const providers = Object.fromEntries(["codex", "fable"].map(id => [id, { id, available: true, tier: "flagship", defaultPrio: "burn",
    queenOnly: id === "fable", capabilities: id === "fable" ? ["queen", "review"] : ["code"] }]));
  const app = await startServer({ ...options, port: 0, homeDir: root,
    // never read the host machine's real CLI usage (a capped real Codex seat would block the test worker)
    telemetryPaths: Object.fromEntries(["claudeRl", "fableRl", "codexRl", "codexSessions", "ownClaudeRl", "ownFableRl"].map((k) => [k, path.join(root, "no-telemetry", k)])),
    guardOptions: { launchStaggerMs: 0 },
    discover: async () => ({ clis: {}, local: {}, providers }),
    agyRunner: async () => ({ ok: false, providers: {}, buckets: {} }),
    hardwareOptions: { probe: async () => ({}), freemem: () => 32 * 1024 ** 3, gpuLiveProbe: async () => null },
    runners: { startRun(opts) {
      calls.push(opts);
      const text = opts.provider.id === "codex" ? "Updated" : opts.prompt.includes("## Worker results (review these)") ? "Signed off" : plan;
      return { runId: String(calls.length), promise: Promise.resolve({ ok: true, text, steps: [] }) };
    } }
  });
  t.after(async () => { await app.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const req = (url, body) => fetch(app.url + url, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const post = async (url, body) => { const res = await req(url, body); const data = await res.json(); assert.ok(res.ok, JSON.stringify(data)); return data; };
  for (const dir of ["src", ".git", "node_modules", "target", "dist"]) {
    fs.mkdirSync(path.join(workspace, dir), { recursive: true }); fs.writeFileSync(path.join(workspace, dir, "file.js"), "");
  }
  const plannedPath = path.join(workspace, "planned.md");
  fs.writeFileSync(plannedPath, "- [ ] Update report\n");
  const outside = path.join(root, "outside");
  fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, "private.txt"), "");
  fs.symlinkSync(outside, path.join(workspace, "linked"), process.platform === "win32" ? "junction" : "dir");
  const project = await post("/api/projects", { name: "Workspace", path: workspace, plannedPath });
  await t.test("lists only contained project files with a 400 file limit", async () => {
    const url = "/api/project/files";
    assert.deepEqual((await (await req(url)).json()).files, ["planned.md", "src/file.js"]);
    for (const suffix of ["?path=../outside", "?projectId=missing", "?projectId=..%2Foutside"]) assert.ok((await req(url + suffix)).status >= 400);
    for (let i = 0; i < 405; i++) fs.writeFileSync(path.join(workspace, "src", "sample" + i), "");
    assert.equal((await (await req(url)).json()).files.length, 400);
  });
  const thread = await post("/api/threads", { projectId: project.id });
  const url = "/api/threads/" + thread.id;
  await t.test("validates and persists all permission overrides and inheritance", async () => {
    assert.equal(app.store.getSafety().defaultPermissionMode, "turbo");
    await post("/api/safety", { defaultPermissionMode: "readonly" });
    assert.equal((await req("/api/safety", { defaultPermissionMode: "unknown" })).status, 400);
    for (const mode of ["readonly","review","turbo","inherit"]) {
      await post(url + "/permission", { mode });
      const saved = new StateStore(options);
      try {
        assert.equal(saved.getThread(thread.id).permissionMode, mode === "inherit" ? null : mode);
        assert.equal(saved.getSafety().defaultPermissionMode, "readonly");
      } finally { saved.close(); }
    }
    assert.equal((await req(url + "/permission", { mode: "other" })).status, 400);
  });
  await t.test("read-only ignores manual worker requests, dispatch and file edits", async () => {
    const result = await app.orchestrator.handleMessage(thread.id, "/a edit");
    assert.equal(result.dispatched, 0);
    assert.deepEqual(calls.map(c => [c.provider.id,c.readOnly]), [["fable",true]]);
    assert.match(app.store.getMessages(thread.id).filter((m) => m.role === "queen").at(-1).text, /Read-Only mode active/);
    // v1.2.15: the plan Read-Only blocked shows a one-click "Request Review" permission card
    assert.equal(app.store.getMessages(thread.id).at(-1).meta.permission?.kind, "shell_run");
    assert.match(fs.readFileSync(plannedPath, "utf8"), /\[ \]/);
  });
  await t.test("review persists exact tasks, rejects cleanly and only runs approved work once", async () => {
    await post(url + "/permission", { mode: "review" });
    for (const decision of ["reject","approve"]) {
      const before = calls.length;
      const { pendingApproval } = await app.orchestrator.handleMessage(thread.id, "/a update report");
      assert.equal(pendingApproval.items[0].task, "Update report");
      const savedApproval = new StateStore(options);
      try { assert.equal(savedApproval.getThread(thread.id).pendingApproval.id, pendingApproval.id); } finally { savedApproval.close(); }
      assert.equal(calls.length, before + 1);
      assert.match(fs.readFileSync(plannedPath, "utf8"), /\[ \]/);
      const result = await post(url + "/approval", { decision, id: pendingApproval.id });
      assert.equal(result.dispatched, decision === "approve" ? 1 : 0);
      assert.equal(app.store.getThread(thread.id).pendingApproval, null);
      if (decision === "approve") {
        assert.equal(result.reviewed, true);
        assert.deepEqual(calls.slice(before).map(c => c.provider.id), ["fable","codex","fable"]);
        assert.match(fs.readFileSync(plannedPath, "utf8"), /\[x\]/i);
      } else assert.equal(calls.length, before + 1);
      assert.equal((await req(url + "/approval", { decision })).status, 400);
    }
  });

  await t.test("research flags reach Queen and the read-only worker through the message API", async () => {
    await post(url + "/permission", { mode: "turbo" });
    const before = calls.length;
    fs.writeFileSync(plannedPath, "- [ ] Update report\n");
    await post(url + "/message", { text: "Compare findings", webSearch: true, deepResearch: true });
    const deadline = Date.now() + 5000;
    while (calls.length < before + 3 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    const [queen, worker, review] = calls.slice(before);
    assert.match(queen.prompt, /web-capable providers/);
    assert.match(queen.prompt, /multiple angles/);
    assert.equal(worker.readOnly, true); assert.match(worker.prompt, /web search/);
    assert.match(review.prompt, /Worker results/);
    assert.match(fs.readFileSync(plannedPath, "utf8"), /\[ \]/);
  });
});

test("composer entry points, sketch controls and grouped thread rendering", () => {
  const read = name => fs.readFileSync(new URL("../web/" + name, import.meta.url), "utf8");
  const menu = read("composer_menu.js"), app = read("app.js"), html = read("index.html");
  for (const entry of ["Add files or photos","Add folder context","Mention project file","Slash commands & Skills","Plugins & MCP","Web search","Deep research","Sketch","Google Drive","Create image","Set up","Model & effort","This Conversation","From settings"]) assert.ok(menu.includes(entry), entry);
  for (const id of ["btnComposerAdd","btnPermissions","btnModel"]) assert.ok(menu.includes(id) && html.includes(id));
  for (const entry of ["Pen","Eraser","Highlighter","Undo","Clear","Attach to Chat","image/png"]) assert.ok(read("sketchpad.js").includes(entry));
  const native = { id: "native" }, imported = { importedFrom: "codex" }, future = { importedFrom: "future" };
  const groups = groupThreadsByOrigin([imported,native,future,imported]);
  assert.deepEqual(groups.native, [native]); assert.deepEqual([...groups.groups], [["codex",[imported,imported]], ["future",[future]]]);
  assert.match(app, /hmd_fold_/); assert.match(app, /buildSidebarModel\(\{ projects: st\.projects, threads: st\.threads \}\)/); // v1.2.18 merged sidebar model
});
