// v2.11.0: the one GPU lease (MED-02) and the ComfyUI bridge (MED-07), against a pretend ComfyUI. Nothing leaves this file.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { AMD_NOTICE, STARTER_IMAGE, createComfyBridge, describeDevice, fillWorkflow, normalizeComfyUrl, parseWorkflow, safeComfyFile } from "../server/comfy_bridge.mjs";
import { createGpuLease, leaseGuard, pictureCheck } from "../server/gpu_lease.mjs";
import { createMediaStudio } from "../server/media_studio.mjs";
import { StateStore } from "../server/state_store.mjs";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v2110-gpu-")); const closers = []; let seq = 0;
after(async () => { for (const c of closers) { try { await c(); } catch { /* closed */ } } fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
const until = async (fn, what) => { const t = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > 8000) throw new Error(`never happened: ${what}`); await new Promise((r) => setTimeout(r, 5)); } };
const code = async (p) => { try { await p; return "ok"; } catch (e) { return e.code || e.message; } };

function hive() { const o = { heavyWorkers: new Set(), waiting: 0, woken: 0, updateHold: null, heavyActive() { return this.heavyWorkers.size; }, wakeGuardWaiters() { this.woken++; } }; return o; }

describe("the lease", () => {
  test("one holder: a second request, a heavy bee, a proof picture or a local model each win over it", async () => {
    const o = hive(); let runs = []; const l = createGpuLease({ orchestrator: () => o, listRuns: () => runs }); const [a, b] = await Promise.all([l.acquire(), l.acquire()]);
    assert.deepEqual([a.ok, b.ok, b.code], [true, false, "gpu_busy"]); assert.equal(o.heavyWorkers.size, 1); assert.ok([...o.heavyWorkers][0].startsWith("media_")); a.release(); assert.deepEqual([o.heavyWorkers.size, o.woken, l.status()], [0, 1, null]);
    for (const id of ["wrk_1", "proof_1"]) { o.heavyWorkers.add(id); assert.equal((await l.acquire()).ok, false, id); o.heavyWorkers.clear(); } runs = [{ kind: "local" }]; assert.equal((await l.acquire()).ok, false); runs = [{ kind: "claude" }]; assert.equal((await l.acquire()).ok, true);
  });
  test("something that slips in during the hardware check makes the lease step back", async () => {
    const o = hive(); const l = createGpuLease({ orchestrator: () => o, checkHardware: async () => { o.heavyWorkers.add("wrk_late"); return { ok: true }; } }); const r = await l.acquire(); assert.deepEqual([r.ok, r.code, [...o.heavyWorkers], l.status()], [false, "gpu_busy", ["wrk_late"], null]);
    const o2 = hive(); const l2 = createGpuLease({ orchestrator: () => o2, checkHardware: async () => ({ ok: false, reason: "too little memory" }) }); assert.deepEqual([(await l2.acquire()).reason, o2.heavyWorkers.size], ["too little memory", 0]);
    const o3 = hive(); let p = "normal"; const l3 = createGpuLease({ orchestrator: () => o3, getProtocol: () => p, checkHardware: async () => { p = "end_now"; return { ok: true }; } }); assert.deepEqual([(await l3.acquire()).code, o3.heavyWorkers.size], ["held_back", 0]);
    const l4 = createGpuLease({ orchestrator: () => o3, checkHardware: async () => { throw new Error("x"); } }); p = "normal"; assert.equal((await l4.acquire()).ok, false); assert.equal(o3.heavyWorkers.size, 0);
  });
  test("pictures and GPU bees are refused from the reservation on, with the one-heavy-task switch never asked", async () => {
    const o = hive(); let open; const l = createGpuLease({ orchestrator: () => o, checkHardware: () => new Promise((r) => { open = r; }) }); const pic = pictureCheck(l, async () => ({ ok: true })); assert.equal((await pic({})).ok, true);
    const p = l.acquire(); await until(() => l.status()?.state === "reserved", "reserved"); assert.equal((await pic({})).ok, false); assert.deepEqual([leaseGuard(l, { isLocal: true })?.ok, leaseGuard(l, { isGpu: true })?.ok, leaseGuard(l, {})], [false, false, null]);
    open({ ok: true }); const r = await p; assert.equal((await pic({})).ok, false); r.release(); assert.equal((await pic({})).ok, true); assert.equal(leaseGuard(l, { isGpu: true }), null);
    o.heavyWorkers.add("proof_x"); assert.equal((await pic({})).ok, false, "a picture waits for a proof"); assert.equal(leaseGuard(l, { isGpu: true }), null, "a proof asks this guard while it holds its own id");
  });
  test("an old release never frees a newer lease", async () => { const o = hive(); const l = createGpuLease({ orchestrator: () => o }); const a = await l.acquire(); a.release(); const b = await l.acquire(); assert.equal(a.release(), false); assert.equal(l.status().id, b.id); });
});

/** A pretend ComfyUI: real answers, no program. */
function fakeComfy({ device = { name: "cuda:0 AMD Radeon RX 7800 XT : native", type: "cuda", vram_total: 16 * 1024 ** 3 }, info = {} } = {}) {
  const c = { calls: [], running: [], pending: [], history: {}, down: false, auto: true, seq: 0, interrupted: [], freed: 0, graphs: [], uploads: 0 };
  const node = (m = "nodes") => ({ python_module: m, input: { required: {} } });
  c.info = { ...Object.fromEntries(parseWorkflow(STARTER_IMAGE.graph).classes.map((k) => [k, node()])), CheckpointLoaderSimple: { python_module: "nodes", input: { required: { ckpt_name: [["demo.safetensors"]] } } }, ...info };
  c.finish = (id, outputs = { 7: { images: [{ filename: "hivemind_1.png", subfolder: "", type: "output" }] } }) => { c.running = c.running.filter((x) => x !== id); c.history[id] = { status: { status_str: "success" }, outputs }; };
  c.fetch = async (url, o = {}) => {
    const u = new URL(url); c.calls.push(`${o.method || "GET"} ${u.pathname}`); assert.equal(u.hostname, "127.0.0.1"); if (c.hold && u.pathname.startsWith(c.hold)) { c.held = (c.held || 0) + 1; await new Promise((r, j) => { c.go = r; o.signal?.addEventListener("abort", () => j(o.signal.reason)); }); } if (c.down) throw new TypeError("fetch failed");
    const json = (v, status = 200) => new Response(JSON.stringify(v), { status }); const b = typeof o.body === "string" ? JSON.parse(o.body) : null; const rows = (l) => l.map((id, i) => [i, id, {}]);
    if (u.pathname === "/system_stats") return json({ system: { comfyui_version: "0.9" }, devices: [device] }); if (u.pathname === "/object_info") return json(c.info);
    if (u.pathname === "/queue") { if (b?.delete) c.pending = c.pending.filter((x) => !b.delete.includes(x)); return json({ queue_running: rows(c.running), queue_pending: rows(c.pending) }); }
    if (u.pathname === "/prompt") { const id = `prompt-${++c.seq}-abcdef`; c.graphs.push(b.prompt); c.running.push(id); if (c.auto) setTimeout(() => c.finish(id), 10); return json({ prompt_id: id }); }
    if (u.pathname.startsWith("/history/")) { const id = u.pathname.split("/")[2]; return json(c.history[id] ? { [id]: c.history[id] } : {}); }
    if (u.pathname === "/interrupt") { c.interrupted.push(b.prompt_id); c.running = c.running.filter((x) => x !== b.prompt_id); return json({}); }
    if (u.pathname === "/free") { c.freed++; return json({}); } if (u.pathname === "/upload/image") { c.uploads++; return json({ name: "up.png", subfolder: "" }); } if (u.pathname === "/view") return new Response(PNG); return json({}, 404);
  };
  return c;
}
function studio(c, { protocol = () => "normal", o = hive(), checkHardware = async () => ({ ok: true }) } = {}) {
  const dataDir = path.join(root, `d${++seq}`); fs.mkdirSync(dataDir, { recursive: true }); const proj = path.join(root, `p${seq}`); fs.mkdirSync(proj); const store = new StateStore({ dataDir, storage: "json", swarmStatePath: path.join(dataDir, "s.json") });
  const pid = store.addProject({ name: "Demo", path: proj }).id; const events = []; const blobs = new Map();
  const m = createMediaStudio({ store, dataDir, homeDir: proj, keystore: { getBlob: async (k) => blobs.get(k) ?? null, setBlob: async (k, v) => void blobs.set(k, v), clearBlob: async (k) => void blobs.delete(k), hasBlob: (k) => blobs.has(k) }, orchestrator: () => o, listRuns: () => [], checkHardware, getProtocol: protocol, emit: (t) => events.push(t), comfyFetch: c.fetch, comfyLimits: { pollMs: 5, lostPollMs: 10, cancelWaitMs: 60 } });
  closers.push(async () => { await m.close(); await store.close?.(); }); const b = m.lib.boards.create({ projectId: pid }); const shot = m.lib.shots.create({ projectId: pid, boardId: b.id, shot: { title: "A", action: "A fox in the snow" } });
  return { m, o, pid, shot, store, dataDir, run: (x) => m.startComfy({ projectId: pid, shotId: shot.id, checkpoint: "demo.safetensors", ...x }), row: (id) => m.lib.runs.get(id) };
}

describe("ComfyUI", () => {
  test("this PC only, and nothing is contacted before a click", async () => {
    for (const bad of ["http://192.168.1.4:8188", "http://example.com", "https://127.0.0.1:8188", "http://user@127.0.0.1", "http://127.0.0.1:8188/x", "http://127.0.0.1.example.com", "file:///c", "http://a.localhost:8188", "http://0.0.0.0:8188", "0.0.0.0:8188"]) assert.throws(() => normalizeComfyUrl(bad), undefined, bad);
    assert.deepEqual(["127.0.0.1:8188", "http://localhost:9000/"].map(normalizeComfyUrl), ["http://127.0.0.1:8188", "http://localhost:9000"]); const c = fakeComfy(); const s = studio(c); s.m.overview(s.pid); await s.m.connections(); assert.deepEqual(c.calls, []);
  });
  test("the real card is named; an AMD card is never called cuda", async () => {
    const d = describeDevice({ devices: [{ name: "cuda:0 AMD Radeon RX 7800 XT : native", type: "cuda", vram_total: 17163091968 }] }); assert.deepEqual([d.vendor, d.vramGb, d.notice], ["AMD", 16, AMD_NOTICE]); assert.ok(!/cuda/i.test(JSON.stringify(d)));
    assert.deepEqual([describeDevice({ devices: [{ name: "cuda:0 NVIDIA GeForce RTX 4070 : cudaMallocAsync" }] }).vendor, describeDevice({}).vendor], ["NVIDIA", "unknown"]);
  });
  test("workflows: the API format with a prompt slot, values only, missing and custom nodes named", async () => {
    assert.throws(() => parseWorkflow(JSON.stringify({ nodes: [], links: [] })), /Export \(API\)/); assert.throws(() => parseWorkflow('{"1":{"class_type":"X","inputs":{}}}'), /\{\{prompt\}\}/); assert.throws(() => parseWorkflow("nope")); assert.throws(() => parseWorkflow({ "1": { class_type: "X" } }));
    const f = fillWorkflow({ 1: { class_type: "A", inputs: { text: "say {{prompt}}", seed: "{{seed}}", link: ["2", 0] } } }, { prompt: '"}, "9": {{seed}} ["1",0]', seed: 5 }); assert.deepEqual(f[1].inputs, { text: 'say "}, "9": {{seed}} ["1",0]', seed: 5, link: ["2", 0] });
  });
  test("a run: lease first, one submit, result joins the shot, lease given back", async () => {
    const c = fakeComfy(); const s = studio(c); c.auto = false; const r = await s.run({ seed: 7 }); assert.equal(r.status, "running"); await until(() => c.graphs.length, "submit"); assert.deepEqual([s.o.heavyWorkers.size, s.m.activeCount(), s.m.lease.status().state], [1, 1, "held"]);
    assert.equal(await code(s.run()), "busy"); const g = c.graphs[0]; assert.deepEqual([g[1].inputs.ckpt_name, g[5].inputs.seed], ["demo.safetensors", 7]); assert.match(g[2].inputs.text, /A fox in the snow/); assert.ok(Number.isInteger(g[4].inputs.width) && g[4].inputs.width % 64 === 0);
    c.finish("prompt-1-abcdef"); await until(() => s.row(r.id).status === "done", "done"); await until(() => !s.m.lease.status(), "released"); const shot = s.m.lib.shots.get(s.shot.id); assert.equal(shot.takeIds.length, 1); assert.equal(shot.selectedTakeId, s.row(r.id).assetIds[0]); assert.deepEqual([s.o.heavyWorkers.size, s.m.activeCount(), c.graphs.length], [0, 0, 1]);
  });
  test("somebody else's job is never touched and never doubled up", async () => {
    const c = fakeComfy(); const s = studio(c); c.running = ["someone-elses-job"]; const r = await s.run(); await until(() => s.row(r.id).status === "failed", "failed"); assert.match(s.row(r.id).message, /already working/); assert.deepEqual([c.graphs.length, c.interrupted, c.running, s.o.heavyWorkers.size], [0, [], ["someone-elses-job"], 0]);
    const b = createComfyBridge({ getUrl: () => null, fetchImpl: c.fetch }); assert.equal(await b.cancel("our-old-prompt-id"), false); assert.deepEqual(c.interrupted, []); assert.equal(await code(b.freeMemory()), "comfy_busy"); assert.equal(c.freed, 0); c.running = []; await b.freeMemory(); assert.equal(c.freed, 1);
  });
  test("END NOW during a job interrupts exactly that job, frees the GPU and starts nothing new", async () => {
    let p = "normal"; const c = fakeComfy(); c.auto = false; const s = studio(c, { protocol: () => p }); const r = await s.run(); await until(() => c.graphs.length, "submit"); p = "end_now"; await s.m.stopAll("end_now"); assert.deepEqual([c.interrupted, s.row(r.id).status, s.o.heavyWorkers.size, s.m.activeCount()], [["prompt-1-abcdef"], "stopped", 0, 0]); assert.equal(await code(s.run()), "held_back");
  });
  test("END NOW reaches every step before the start: the node check, the picture upload and the last look", async () => {
    for (const hold of ["/object_info", "/upload/image", "/queue"]) {
      const c = fakeComfy({ info: { LoadImage: { python_module: "nodes" } } }); c.auto = false; const s = studio(c); const pic = await s.m.lib.assets.importBytes({ projectId: s.pid, dataUrl: `data:image/png;base64,${PNG.toString("base64")}` }); s.m.lib.shots.update(s.shot.id, { startFrameId: pic.id }); const w = s.m.importWorkflow({ projectId: s.pid, name: "w", text: JSON.stringify({ 1: { class_type: "LoadImage", inputs: { image: "{{start_frame}}", t: "{{prompt}}" } } }) });
      c.hold = hold; const p = code(s.run({ workflowId: w.id })); await until(() => c.held, hold); assert.equal(s.m.activeCount(), 1, hold); assert.equal(await code(s.run({ workflowId: w.id })), "busy"); c.hold = null; const t = Date.now(); await s.m.stopAll("end_now"); assert.ok(Date.now() - t < 3000, hold); await p; await until(() => s.m.activeCount() === 0, `idle after ${hold}`); assert.deepEqual([c.graphs.length, s.o.heavyWorkers.size, s.m.lease.status()], [0, 0, null], hold);
    }
  });
  test("closing the app never waits for a ComfyUI that does not answer", async () => { const c = fakeComfy(); c.auto = false; const s = studio(c); await s.run(); await until(() => c.graphs.length, "submit"); c.down = true; const t = Date.now(); await s.m.close(); assert.ok(Date.now() - t < 4000, `${Date.now() - t} ms`); });
  test("a file name from ComfyUI cannot leave its folder, and a file without a length is cut off at the cap", async () => {
    for (const f of [{ filename: "../x.png" }, { filename: "a/b.png" }, { filename: "C:\\x.png" }, { filename: "x.png", subfolder: "../.." }, { filename: "x.png", subfolder: "/etc" }, { filename: "" }, {}]) assert.throws(() => safeComfyFile(f), undefined, JSON.stringify(f)); assert.deepEqual(safeComfyFile({ filename: "a_1.png", subfolder: "day/one", type: "output" }), { filename: "a_1.png", subfolder: "day/one", type: "output" }); assert.equal(safeComfyFile({ filename: "x.png", type: "input&x=1" }).type, "output");
    let sent = 0; const endless = () => new Response(new ReadableStream({ pull(q) { sent++; q.enqueue(new Uint8Array(1024)); } })); const b = createComfyBridge({ getUrl: () => null, fetchImpl: async () => endless(), outputMax: 10 * 1024 }); const out = await b.output({ filename: "a.png", subfolder: "", type: "output" }); await assert.rejects((async () => { for await (const _ of out) void _; })(), (e) => e.code === "too_large"); assert.ok(sent < 50, `${sent}`);
  });
  test("lost contact keeps the GPU reserved until the job is over, or until the user releases it", async () => {
    const c = fakeComfy(); c.auto = false; const s = studio(c); const r = await s.run(); await until(() => c.graphs.length, "submit"); await until(() => c.calls.some((x) => x.startsWith("GET /history")), "poll"); assert.throws(() => s.m.releaseGpu(), /still answers/); c.down = true; await until(() => s.row(r.id).status === "lost", "lost"); assert.equal(s.o.heavyWorkers.size, 1);
    c.down = false; c.finish("prompt-1-abcdef"); await until(() => s.row(r.id).status === "done", "done after all"); await until(() => s.o.heavyWorkers.size === 0, "released");
    const r2 = await s.run(); await until(() => c.graphs.length === 2, "submit 2"); c.down = true; await until(() => s.row(r2.id).status === "lost", "lost 2"); assert.equal(s.m.releaseGpu(), true); assert.equal(s.o.heavyWorkers.size, 0); await until(() => s.row(r2.id).status === "stopped", "closed"); await until(() => s.m.activeCount() === 0, "idle");
  });
  test("custom nodes and video need their own yes; missing nodes and unknown models stop before the GPU", async () => {
    const c = fakeComfy({ info: { MyNode: { python_module: "custom_nodes.thing" }, SaveVideo: { python_module: "nodes" } } }); const s = studio(c); const wf = (k) => s.m.importWorkflow({ projectId: s.pid, name: k, text: JSON.stringify({ 1: { class_type: k, inputs: { t: "{{prompt}}" } } }) });
    const a = wf("MyNode"); assert.ok(!("workflow" in a)); assert.equal(await code(s.run({ workflowId: a.id })), "custom_nodes"); assert.equal(await code(s.run({ workflowId: wf("SaveVideo").id })), "experimental_video"); assert.equal(await code(s.run({ workflowId: wf("NotThere").id })), "missing_nodes"); assert.equal(await code(s.run({ checkpoint: "other" })), "bad_model"); assert.deepEqual([c.graphs.length, s.o.heavyWorkers.size], [0, 0]);
    const r = await s.run({ workflowId: a.id, acceptCustom: true }); await until(() => s.row(r.id).status === "done", "done");
  });
  test("a job cut off by a restart is named interrupted and is not started again", () => { const c = fakeComfy(); const s = studio(c); const r = s.m.lib.runs.create({ projectId: s.pid, provider: "comfy", status: "running" }); const p = s.m.lib.runs.create({ projectId: s.pid, provider: "higgsfield", status: "submitting", price: { kind: "unknown" } }); const list = Object.fromEntries(s.m.overview(s.pid).runs.map((x) => [x.id, x.status])); assert.deepEqual([list[r.id], list[p.id], c.calls], ["interrupted", "unknown", []]); });
});
