// v2.8.4: local image generator (WRK-25, WRK-26), tool cooldowns (HST-12) and the full-window image click (SET-07).
// 100% offline: every "program" is a fake child process and every install folder is a temp folder with empty stand-ins. No test
// here, or anywhere in the suite, looks for a real install or starts sd-cli (the service refuses both under node --test).
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { startDemo } from "../scripts/demo_server.mjs";
import { capabilityOptions, resolveCapabilityChoice, resolveCapabilityRoute } from "../server/capabilities.mjs";
import { buildSdArgs, clampSize, cleanPrompt, createLocalImageService, decodeReferences, installCandidates, presetLabel, unsafeInstallPath, validateInstall } from "../server/local_image.mjs";
import { parseCliArgs, postJson, runCli as runImageCli } from "../server/local_image_cli.mjs";
import { localImageCliHint } from "../server/orchestrator.mjs";
import { pickForTask } from "../server/router.mjs";
import * as runners from "../server/runners.mjs";
import { StateStore, normalizeLocalImageSettings } from "../server/state_store.mjs";
import { createToolCooldowns, imageQuotaEvidence, isImageToolLimit, normalizeToolCooldowns, parseCooldownMs, replyHasFreshImage } from "../server/tool_cooldowns.mjs";
import { classifyLink } from "../web/render_utils.js";
import { classifyLinkTarget, linkClickAction } from "../web/link_click.js";
import { generatorLine } from "../web/project_wizard.js";
import { localImagePanelHtml, localImageStatusLine, mountLocalImagePanel } from "../web/local_image_panel.js";
import { createToolCooldowns as mountCooldownStrip, localImageView, nanoBananaView, timeLeft } from "../web/tool_cooldowns.js";

/** A made-up Windows path, built from parts so the repo's privacy scans find no literal drive or profile path. */
const win = (drive, ...parts) => `${drive}:\\${parts.join("\\")}`;
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v284-"));
const closers = [];
/** The tripwire behind "offline": a request to any other computer is refused, noted, and fails the file at its end. */
const outside = []; const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const u = new URL(String(input?.url || input));
  if (!["127.0.0.1", "localhost", "[::1]"].includes(u.hostname)) { outside.push(u.origin); return Promise.reject(new Error(`offline test: ${u.origin} was asked for`)); }
  return realFetch(input, init);
};
after(async () => {
  for (const c of closers) { try { await c(); } catch { /* already closed */ } }
  runners.configureLocalImage(null); runners.configureSafety({}); runners.resetClaudeGate();
  try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }); } catch { /* a slow antivirus may still hold a file */ }
  globalThis.fetch = realFetch; assert.deepEqual(outside, [], "no test may leave this computer");
});
let seq = 0;
const tmp = (tag) => { const d = path.join(root, `${tag}-${++seq}`); fs.mkdirSync(d, { recursive: true }); return d; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 15_000) { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error(`never happened: ${what}`); await sleep(5); } }

/** A stand-in install: tiny text files under the right names. `bom` = config.json as PowerShell writes it. */
function fakeInstall({ dir = tmp("install"), config = {}, bom = false } = {}) {
  for (const f of ["bin/sd-cli.exe", "models/flux.gguf", "models/qwen.gguf", "models/vae.safetensors"]) { const p = path.join(dir, f); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, "stand-in, not a program"); }
  const raw = { engine: "stable-diffusion.cpp", backend: "vulkan", cliPath: path.join(dir, "bin", "sd-cli.exe"), preset: "flux2-klein-9b", diffusionModel: path.join(dir, "models", "flux.gguf"), llm: path.join(dir, "models", "qwen.gguf"), vae: path.join(dir, "models", "vae.safetensors"), defaultSteps: 4, defaultCfgScale: 1.0, defaultWidth: 1024, defaultHeight: 1024, offloadToCpu: true, supportsReferenceImages: true, ...config };
  fs.writeFileSync(path.join(dir, "config.json"), (bom ? "\uFEFF" : "") + JSON.stringify(raw));
  return dir;
}

/** Fake sd-cli: records its calls. mode "paint" writes the PNG and exits after `ms`; "hang" waits to be killed. */
function fakeGpu({ mode = "paint", ms = 5, out = PNG, code = 0, noise = "", dieOnKill = true } = {}) {
  const g = { calls: [], live: 0, peak: 0, kills: 0, mode, ms, code, out, noise, dieOnKill, children: [] };
  g.spawnImpl = (file, args, opts) => {
    const child = new EventEmitter(); child.pid = 900_000 + g.calls.length; child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
    let gone = false;
    child.exit = (c) => { if (gone) return; gone = true; g.live--; child.emit("exit", c); };
    child.kill = () => { g.kills++; if (g.dieOnKill) setImmediate(() => child.exit(null)); return true; };
    g.calls.push({ file, args, opts, stage: opts.cwd, staged: fs.readdirSync(opts.cwd) }); g.children.push(child);
    g.live++; g.peak = Math.max(g.peak, g.live);
    if (g.mode === "paint") setTimeout(() => { if (gone) return; if (g.noise) child.stderr.emit("data", g.noise); if (g.out) fs.writeFileSync(args[args.indexOf("-o") + 1], g.out); child.exit(g.code); }, g.ms);
    return child;
  };
  g.killTree = async () => {};
  return g;
}
function service(opts = {}) {
  const dataDir = opts.dataDir || tmp("data"); const gpu = opts.gpu || fakeGpu(); const dir = opts.dir === undefined ? fakeInstall() : opts.dir;
  const s = createLocalImageService({ dataDir, getSavedDir: () => dir, spawnImpl: gpu.spawnImpl, killTree: gpu.killTree, guardRetryMs: 10, guardWaitMs: 60, ...opts });
  closers.push(() => s.close());
  return { s, gpu, dir, dataDir, stages: () => { try { return fs.readdirSync(path.join(dataDir, "attachments")).filter((f) => f.startsWith("limg_stage_")); } catch { return []; } } };
}

// ================================================================================================ 1. the install folder
describe("1. install folder: files only, nothing started", () => {
  test("a valid config (also with PowerShell's byte order mark and unknown fields) is accepted and cut down to known fields", () => {
    const dir = fakeInstall({ bom: true, config: { extraArgs: ["--evil"], env: { A: "b" }, serverPath: "C:\\x\\sd-server.exe" } });
    const v = validateInstall(dir); assert.equal(v.ok, true, v.error);
    assert.deepEqual(Object.keys(v.config).sort(), ["cliPath", "defaultCfgScale", "defaultHeight", "defaultSteps", "defaultWidth", "diffusionModel", "label", "llm", "offloadToCpu", "preset", "supportsReferenceImages", "vae"]);
    assert.equal(v.config.label, "FLUX.2 Klein 9B"); assert.equal(presetLabel(""), "stable-diffusion.cpp");
    assert.equal(validateInstall(fakeInstall({ config: { cliPath: "bin/sd-cli.exe" } })).ok, true, "paths relative to the folder work");
  });
  test("network, device, stream and parent-folder paths are refused from their text alone", () => {
    for (const p of ["\\\\server\\share\\x", "//server/share", "\\\\?\\C:\\x", "\\\\.\\pipe\\x", "C:\\a:stream", "C:\\a\\..\\b", "relative\\x", "", null, "C:\\a\nb"]) assert.ok(unsafeInstallPath(p, { platform: "win32" }), JSON.stringify(p));
    assert.equal(unsafeInstallPath(win("D", "Tools", "LocalImageGen"), { platform: "win32" }), null);
    for (const key of ["cliPath", "diffusionModel", "llm", "vae"]) assert.match(validateInstall(fakeInstall({ config: { [key]: "\\\\server\\share\\sd-cli.exe" } })).error, /network and device/, key);
  });
  test("batch files, the server binary and other programs are refused", () => {
    for (const name of ["sd-cli.bat", "sd-cli.cmd", "sd-server.exe", "cmd.exe", "sd-cli.exe.bat"]) {
      const dir = tmp("cli"); fs.mkdirSync(path.join(dir, "bin")); fs.writeFileSync(path.join(dir, "bin", name), "x");
      fakeInstall({ dir, config: { cliPath: path.join(dir, "bin", name) } });
      assert.match(validateInstall(dir).error, /cliPath must be one of/, name);
    }
  });
  test("files outside the folder, missing files, folders and links that lead out are refused", () => {
    const outside = path.join(tmp("outside"), "sd-cli.exe"); fs.writeFileSync(outside, "x");
    assert.match(validateInstall(fakeInstall({ config: { cliPath: outside } })).error, /outside the install folder/);
    const near = tmp("near"); const evil = `${near}-evil`; fs.mkdirSync(evil); fs.writeFileSync(path.join(evil, "sd-cli.exe"), "x");
    fakeInstall({ dir: near, config: { cliPath: path.join(evil, "sd-cli.exe") } }); assert.match(validateInstall(near).error, /outside/, "a folder name that only starts the same is not inside");
    assert.match(validateInstall(fakeInstall({ config: { llm: "models/none.gguf" } })).error, /does not exist/);
    assert.match(validateInstall(fakeInstall({ config: { vae: "models" } })).error, /not a normal file/);
    const dir = fakeInstall(); const target = tmp("linked"); fs.writeFileSync(path.join(target, "sd-cli.exe"), "x");
    fs.symlinkSync(target, path.join(dir, "linked"), "junction"); fakeInstall({ dir, config: { cliPath: path.join(dir, "linked", "sd-cli.exe") } });
    assert.match(validateInstall(dir).error, /outside the install folder/, "a junction is resolved first");
  });
  test("an install inside a project, worktree or attachments folder is refused", () => {
    const project = tmp("project"); const dir = path.join(project, "tools", "gen"); fs.mkdirSync(dir, { recursive: true }); fakeInstall({ dir });
    assert.match(validateInstall(dir, { blockedRoots: [project] }).error, /bees can write/);
    const { s, dataDir } = service({ getBlockedRoots: () => [project] }); assert.match(s.validate(dir).error, /bees can write/);
    for (const sub of ["worktrees", "attachments"]) { const d = path.join(dataDir, sub, "gen"); fs.mkdirSync(d, { recursive: true }); fakeInstall({ dir: d }); assert.match(s.validate(d).error, /bees can write/, sub); }
  });
  test("broken, foreign and unreadable configs say what is wrong", () => {
    const dir = fakeInstall(); fs.writeFileSync(path.join(dir, "config.json"), "{nope"); assert.match(validateInstall(dir).error, /not valid JSON/);
    assert.match(validateInstall(fakeInstall({ config: { engine: "comfyui" } })).error, /unknown engine/);
    assert.match(validateInstall(path.join(root, "never")).error, /does not exist/); assert.match(validateInstall(tmp("empty")).error, /config\.json/);
  });
  test("candidates: host folders only on project drives plus C:, and none at all without host detection", () => {
    const env = { HIVEMIND_LOCAL_IMAGE_DIR: win("E", "gen"), LOCALAPPDATA: win("C", "Users", "Demo", "AppData", "Local") }; const base = { savedDir: win("D", "mine"), dataDir: "C:\\data", env, projectPaths: [win("F", "code", "a"), win("f", "code", "b"), "\\\\nas\\x"], platform: "win32" };
    const list = installCandidates({ ...base, allowHostDetect: true }).map((c) => c.dir);
    assert.deepEqual(list, [win("D", "mine"), win("E", "gen"), path.join(env.LOCALAPPDATA, "HivemindDesktop", "LocalImageGen"), path.join("C:\\data", "LocalImageGen"), win("F", "ArtificialIntelligence", "LocalImageGen"), win("F", "LocalImageGen"), "C:\\ArtificialIntelligence\\LocalImageGen", "C:\\LocalImageGen"]);
    assert.deepEqual(installCandidates(base).map((c) => c.dir), [win("D", "mine"), path.join("C:\\data", "LocalImageGen")]);
  });
  test("under node --test a service never looks at host folders and never starts a real program, even when asked to", async () => {
    const found = fakeInstall(); assert.ok(process.env.NODE_TEST_CONTEXT);
    const s = createLocalImageService({ dataDir: tmp("data"), allowHostDetect: true, env: { HIVEMIND_LOCAL_IMAGE_DIR: found } });
    assert.equal(s.status().configured, false); assert.equal(s.detect().ok, false);
    const real = createLocalImageService({ dataDir: tmp("data"), getSavedDir: () => found }); assert.equal(real.status().ready, true);
    const r = await real.generate({ prompt: "a fox" }); assert.equal(r.ok, false); assert.match(r.error, /never starts under tests/);
  });
});

// ================================================================================================ 2. prompt + arguments
describe("2. prompt and arguments", () => {
  const config = validateInstall(fakeInstall()).config; const build = (o = {}) => buildSdArgs({ config, prompt: "a fox", output: "out.png", ...o });
  const val = (args, k) => args[args.indexOf(k) + 1];
  test("file orders inside a prompt never survive, also when removing one builds another", () => {
    for (const evil of ["<image:C:\\secret.png>", "<lora:evil>", "<lora:evil:1.0>", "<embedding:x>", "< LoRA : x >", "<lo<image:a>ra:evil:1>", "<<lora:a>lora:b>", "<lora:never closed", "<lyco:x:1>"]) {
      const s = cleanPrompt(`a fox ${evil} in snow`); assert.doesNotMatch(s, /<\s*[\w-]+\s*:/, `${evil} -> ${s}`); assert.match(s, /^a fox/);
    }
    assert.equal(cleanPrompt("a < b and c > d, ratio 3:2"), "a < b and c > d, ratio 3:2", "ordinary signs stay");
  });
  test("control characters, a leading dash and very long prompts", () => {
    assert.equal(cleanPrompt("a\x00b\x07c\r\nd"), "ab c d"); assert.equal(cleanPrompt("--output evil.png"), " --output evil.png"); assert.equal(cleanPrompt("  -p x"), " -p x"); assert.equal(cleanPrompt("<lora:x>--foo"), " --foo");
    assert.ok(cleanPrompt("x".repeat(9000)).length <= 4000); assert.throws(() => build({ prompt: " <lora:x> \x00" }), (e) => e.status === 400);
    const args = build({ prompt: "--foo" }); assert.equal(val(args, "-p"), " --foo"); assert.ok(!args.includes("--foo"));
  });
  test("the fixed argument list: models, euler, no metadata, CPU offload, references, output", () => {
    const args = build({ refs: ["r0.png", "r1.jpg"], seed: 7 });
    assert.deepEqual([val(args, "--diffusion-model"), val(args, "--llm"), val(args, "--vae"), val(args, "--sampling-method"), val(args, "-o"), val(args, "--seed")], [config.diffusionModel, config.llm, config.vae, "euler", "out.png", "7"]);
    assert.ok(args.includes("--disable-image-metadata")); assert.ok(args.includes("--offload-to-cpu")); assert.deepEqual(args.flatMap((a, i) => (a === "-r" ? [args[i + 1]] : [])), ["r0.png", "r1.jpg"]);
    assert.deepEqual([val(args, "--steps"), val(args, "--cfg-scale"), val(args, "-W"), val(args, "-H")], ["4", "1", "1024", "1024"], "defaults from config.json");
    assert.ok(!buildSdArgs({ config: { ...config, offloadToCpu: false }, prompt: "x", output: "o" }).includes("--offload-to-cpu"));
    assert.throws(() => build({ refs: ["1", "2", "3", "4", "5"] }), /at most 4/);
  });
  test("sizes, steps, guidance and seed are clamped", () => {
    for (const [w, h] of [[1, 1], [99999, 99999], [1536, 1536], [1537, 300], [1000, 700], [NaN, "x"], [1280, 768]]) { const s = clampSize(w, h); assert.ok(s.width % 16 === 0 && s.height % 16 === 0 && s.width >= 256 && s.height >= 256 && s.width <= 1536 && s.height <= 1536 && s.width * s.height <= 1_048_576, `${w} x ${h} -> ${JSON.stringify(s)}`); }
    assert.deepEqual(clampSize(1280, 768), { width: 1280, height: 768 });
    const hi = build({ steps: 500, cfgScale: 99, seed: "1; rm -rf" }); assert.deepEqual([val(hi, "--steps"), val(hi, "--cfg-scale"), val(hi, "--seed")], ["30", "12", "-1"]);
    const lo = build({ steps: -4, cfgScale: 0 }); assert.deepEqual([val(lo, "--steps"), val(lo, "--cfg-scale")], ["1", "0.5"]);
  });
  test("references: judged by their bytes, size and number", () => {
    const b64 = PNG.toString("base64"); assert.equal(decodeReferences([{ name: "../../evil.exe", base64: b64 }])[0].ext, ".png");
    assert.throws(() => decodeReferences([{ base64: Buffer.from("MZ program").toString("base64") }]), (e) => e.status === 415); assert.throws(() => decodeReferences([{ base64: "***" }]), (e) => e.status === 400);
    assert.throws(() => decodeReferences(Array(5).fill({ base64: b64 })), /at most 4/); assert.throws(() => decodeReferences([{ path: "C:\\secret.png" }]), /empty/, "a path is never read");
    const big = (mb) => ({ bytes: Buffer.concat([PNG, Buffer.alloc(mb * 1024 * 1024)]) });
    assert.throws(() => decodeReferences([big(15)]), (e) => e.status === 413); assert.throws(() => decodeReferences([big(11), big(11), big(11)]), /30 MB together/);
  });
});

// ================================================================================================ 3. one GPU
describe("3. one picture at a time", { timeout: 60_000 }, () => {
  test("a picture: private staging, server-made names, killable tree, nothing left behind", async () => {
    const { s, gpu, dataDir, dir, stages } = service();
    const r = await s.generate({ prompt: "a fox", width: 768, height: 512, references: [{ name: "x", base64: PNG.toString("base64") }] });
    assert.equal(r.ok, true, r.error); assert.deepEqual(Buffer.from(r.base64, "base64"), PNG); assert.deepEqual([r.mime, r.width, r.height], ["image/png", 768, 512]);
    const c = gpu.calls[0]; assert.equal(path.basename(c.file), "sd-cli.exe"); assert.ok(c.file.startsWith(fs.realpathSync.native(dir)));
    assert.match(path.relative(dataDir, c.stage), /^attachments[\\/]limg_stage_[0-9a-f]{16}$/); assert.deepEqual(c.staged, ["ref_0.png"]); assert.equal(c.opts.windowsHide, true); assert.equal(c.opts.env?.HIVEMIND_ACCESS_TOKEN, undefined);
    assert.deepEqual(stages(), []);
  });
  test("many requests: never two at once, in order, and the ninth waiting one is refused", async () => {
    const { s, gpu } = service({ gpu: fakeGpu({ ms: 15 }) });
    const jobs = Array.from({ length: 9 }, (_, i) => s.generate({ prompt: `p${i}` })); assert.deepEqual([s.running, s.queued, s.status().state], [1, 8, "busy"]);
    const full = await s.generate({ prompt: "one too many" }); assert.equal(full.code, "queue_full"); assert.ok(full.retryAfterSec > 0);
    assert.ok((await Promise.all(jobs)).every((r) => r.ok)); assert.equal(gpu.peak, 1);
    assert.deepEqual(gpu.calls.map((c) => c.args[c.args.indexOf("-p") + 1]), Array.from({ length: 9 }, (_, i) => `p${i}`)); await until(() => !s.running, "free"); assert.equal(s.status().state, "ready");
  });
  test("aborting a waiting picture takes it out of the queue; the running one goes on", async () => {
    const { s, gpu } = service({ gpu: fakeGpu({ ms: 60 }) }); const ctl = new AbortController();
    const a = s.generate({ prompt: "a" }); const b = s.generate({ prompt: "b" }, { signal: ctl.signal }); const c = s.generate({ prompt: "c" }); ctl.abort();
    assert.deepEqual([(await b).cancelled, s.queued], [true, 1]); assert.ok((await a).ok && (await c).ok); assert.equal(gpu.calls.length, 2);
    assert.equal((await s.generate({ prompt: "x" }, { signal: AbortSignal.abort() })).cancelled, true); assert.equal(gpu.calls.length, 2);
  });
  test("aborting the running picture kills it, and the next one starts only after the old process is confirmed gone", async () => {
    const gpu = fakeGpu({ mode: "hang", dieOnKill: false }); const { s, stages } = service({ gpu }); const ctl = new AbortController();
    const a = s.generate({ prompt: "a" }, { signal: ctl.signal }); const b = s.generate({ prompt: "b" }); await until(() => gpu.calls.length === 1, "started");
    ctl.abort(); assert.equal((await a).cancelled, true, "the caller hears it at once"); await until(() => gpu.kills >= 1, "killed");
    await sleep(60); assert.equal(gpu.calls.length, 1, "the process still holds the video memory"); assert.equal(s.running, 1);
    gpu.mode = "paint"; gpu.children[0].exit(null); assert.equal((await b).ok, true); assert.equal(gpu.peak, 1); assert.deepEqual(stages(), []);
  });
  test("the time limit kills a hanging picture", async () => {
    const { s, gpu, stages } = service({ gpu: fakeGpu({ mode: "hang" }), timeoutMs: 40 });
    const r = await s.generate({ prompt: "a" }); assert.equal(r.ok, false); assert.match(r.error, /took longer/); await until(() => !s.running, "free"); assert.ok(gpu.kills >= 1); assert.deepEqual(stages(), []);
  });
  test("a failed run, no file and a file that is no PNG are reported without paths", async () => {
    const run = async (o) => (await service({ gpu: fakeGpu(o) }).s.generate({ prompt: "a" })).error;
    assert.match(await run({ code: 1, noise: `|====> | 1/4\r|====> | 2/4\r[ERROR] failed to load ${win("C", "Users", "Demo", "models", "x.gguf")}\n` }), /failed to load \(file\)/);
    assert.match(await run({ out: null }), /saved no picture/); assert.match(await run({ out: Buffer.from("not a png") }), /not a PNG/); assert.match(await run({ out: Buffer.alloc(0) }), /no usable picture/);
    const loud = await service({ gpu: fakeGpu({ noise: "\r|===| 1/4".repeat(400_000) }) }).s.generate({ prompt: "a" }); assert.equal(loud.ok, true, "megabytes of progress output are no problem");
  });
  test("WIND DOWN and an update hold refuse new pictures; END NOW ends every one", async () => {
    let protocol = "normal"; let held = false; const { s, gpu } = service({ gpu: fakeGpu({ mode: "hang" }), getProtocol: () => protocol, isHeld: () => held });
    const a = s.generate({ prompt: "a" }); const b = s.generate({ prompt: "b" }); await until(() => gpu.calls.length === 1, "started");
    protocol = "wind_down"; assert.equal((await s.generate({ prompt: "x" })).code, "protocol"); assert.equal(s.running, 1, "accepted ones go on");
    protocol = "end_now"; assert.match((await s.generate({ prompt: "x" })).error, /END NOW/); assert.equal(await s.cancelAll("END NOW"), 2);
    assert.ok((await a).cancelled && (await b).cancelled); assert.deepEqual([s.running, s.queued, gpu.live, gpu.calls.length], [0, 0, 0, 1]);
    protocol = "normal"; held = true; assert.match((await s.generate({ prompt: "x" })).error, /update/); held = false; await s.close(); assert.match((await s.generate({ prompt: "x" })).error, /closing/);
  });
  test("busy hardware: tried again, then refused; the asking bee's own heavy slot does not count", async () => {
    const heavy = new Set(["bee-1"]); const asked = []; const check = async (o) => { asked.push(o); return o.heavyActive ? { ok: false, reason: "a heavy bee is running" } : { ok: true }; };
    const { s, gpu } = service({ checkHardware: check, otherHeavy: (w) => [...heavy].filter((id) => id !== w).length });
    assert.equal((await s.generate({ prompt: "a" }, { workerId: "bee-1" })).ok, true, "no deadlock with itself"); assert.deepEqual([asked[0].isGpu, asked[0].isHeavy], [true, true]);
    const no = await s.generate({ prompt: "a" }, { workerId: "bee-2" }); assert.deepEqual([no.ok, no.code, no.retryAfterSec > 0], [false, "hardware_busy", true]); assert.equal(gpu.calls.length, 1); assert.ok(asked.length > 2);
    const wait = s.generate({ prompt: "a" }, { workerId: "bee-2" }); setTimeout(() => heavy.clear(), 15); assert.equal((await wait).ok, true);
  });
  test("a waiting bee is pinged while it is queued, when it starts and when it is done", async () => {
    const pings = []; const { s } = service({ gpu: fakeGpu({ ms: 80 }), onProgress: (id) => pings.push(id), progressPingMs: 15 });
    const a = s.generate({ prompt: "a" }); const b = s.generate({ prompt: "b" }, { workerId: "bee-7" }); await a; const queued = pings.length; assert.ok(queued >= 3, `while queued: ${queued}`); await b; assert.ok(pings.length > queued + 1); assert.deepEqual([...new Set(pings)], ["bee-7"]);
    const n = pings.length; await sleep(50); assert.equal(pings.length, n, "it ends with the picture"); assert.deepEqual([s.madeBy("bee-7"), s.madeBy("bee-8")], [1, 0]);
  });
  test("switched off, not set up and a broken saved folder", async () => {
    const off = service({ getSettings: () => ({ enabled: false }) }).s; assert.deepEqual([off.status().ready, off.status().configured], [false, true]); assert.equal((await off.generate({ prompt: "a" })).code, "disabled");
    const none = service({ dir: null }).s; assert.deepEqual([none.status().state, none.status().missing], ["not_configured", true]);
    const own = path.join(tmp("own"), "LocalImageGen"); fs.mkdirSync(own); fakeInstall({ dir: own }); const broken = service({ dir: tmp("broken"), dataDir: path.dirname(own) }).s.status(); assert.equal(broken.configured, false, "a broken saved folder is reported, not skipped"); assert.ok(broken.error);
    assert.equal(service({ dir: null, dataDir: path.dirname(own) }).s.status().source, "data folder");
    const { s, gpu } = service({ getSettings: () => ({ steps: 9, width: 512, height: 512 }) }); await s.generate({ prompt: "a" }); const a = gpu.calls[0].args; assert.deepEqual([a[a.indexOf("--steps") + 1], a[a.indexOf("-W") + 1]], ["9", "512"]);
  });
});

// ================================================================================================ 4. bee tokens
describe("4. bee tokens and the helper CLI", { timeout: 90_000 }, () => {
  test("a token is checked, limited, ends with its bee, and takes the picture it waits for with it", async () => {
    let t = 1_000_000; const gpu = fakeGpu({ mode: "hang" }); const { s } = service({ gpu, now: () => t });
    const a = s.mintToken({ workerId: "bee-1" }); assert.ok(Buffer.from(a.token, "base64url").length === 32); const rec = s.authenticate(a.token); assert.equal(rec.workerId, "bee-1");
    for (const bad of ["", "x", `${a.token}x`, a.token.slice(0, -1), null]) assert.equal(s.authenticate(bad), null);
    const run = s.generateForToken(rec, { prompt: "a" }); await until(() => gpu.calls.length === 1, "started"); assert.equal((await s.generateForToken(rec, { prompt: "b" })).code, "in_flight");
    const b = s.mintToken({ workerId: "bee-2" }); const waiting = s.generateForToken(s.authenticate(b.token), { prompt: "b" }); b.revoke(); assert.equal((await waiting).cancelled, true, "waiting picture");
    a.revoke(); assert.equal((await run).cancelled, true, "running picture"); assert.equal(s.authenticate(a.token), null); await until(() => gpu.live === 0, "killed");
    gpu.mode = "paint"; const c = s.mintToken({ workerId: "bee-3", maxImages: 1 }); const cr = s.authenticate(c.token); assert.equal((await s.generateForToken(cr, { prompt: "a" })).ok, true); assert.equal((await s.generateForToken(cr, { prompt: "a" })).code, "budget");
    t += 13 * 3600_000; assert.equal(s.authenticate(c.token), null, "expired");
  });

  /** A fake agy CLI that answers with the image variables it got; `body` runs instead when given. */
  function beeCli(body = null) {
    const dir = tmp("bee"); fs.writeFileSync(path.join(dir, "fake.mjs"), `process.stdin.resume(); const say = (o) => process.stdout.write(JSON.stringify(o) + "\\n"); const done = (response) => { say({ event: "result", result: { conversation_id: "c", status: "SUCCESS", response } }); process.exit(0); };
${body || 'done(JSON.stringify(Object.fromEntries(Object.entries(process.env).filter(([k]) => /^HIVEMIND_(?:IMAGE|ACCESS|OTHER)/.test(k)))));'}`);
    const shim = path.join(dir, process.platform === "win32" ? "cli.cmd" : "cli"); fs.writeFileSync(shim, process.platform === "win32" ? `@ECHO off\r\nnode "%~dp0\\fake.mjs" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${path.join(dir, "fake.mjs")}" "$@"\n`); if (process.platform !== "win32") fs.chmodSync(shim, 0o755);
    return (opts) => runners.startRun({ provider: { id: "gemini", label: "agy", runner: "agy", binPath: shim }, prompt: "x", cwd: dir, stallTimeoutMs: 20_000, ...opts });
  }
  test("only a writable bee run gets the variables; the token is scrubbed and revoked when the run ends or cannot start", async () => {
    const minted = []; const revoked = []; const SECRET = "tok_0123456789abcdefghijklmnopqrstuvwxyz";
    runners.configureLocalImage({ mint: ({ workerId }) => { minted.push(workerId); return { env: { HIVEMIND_IMAGE_TOKEN: SECRET, HIVEMIND_IMAGE_URL: "http://127.0.0.1:1/api/tools/local-image", HIVEMIND_OTHER: "no", HIVEMIND_ACCESS_TOKEN: "no" }, revoke: () => revoked.push(workerId) }; } });
    try {
      const run = beeCli();
      const w = await run({ readOnly: false, imageWorkerId: "bee-1" }).promise; assert.equal(w.ok, true, w.error); const env = JSON.parse(w.text); assert.deepEqual(Object.keys(env).sort(), ["HIVEMIND_IMAGE_TOKEN", "HIVEMIND_IMAGE_URL"]);
      assert.deepEqual([minted, revoked], [["bee-1"], ["bee-1"]]);
      assert.equal(JSON.parse((await run({ readOnly: true, imageWorkerId: "bee-2" }).promise).text).HIVEMIND_IMAGE_TOKEN, undefined, "read-only"); assert.equal(JSON.parse((await run({ readOnly: false }).promise).text).HIVEMIND_IMAGE_TOKEN, undefined, "not a bee"); assert.deepEqual(minted, ["bee-1"]);
      assert.doesNotMatch(runners.scrubSecrets(`token=${SECRET} end`), /tok_0123/, "also after the run ended"); assert.ok(runners.secretValues().includes(SECRET));
      assert.throws(() => runners.startRun({ provider: { id: "gemini", label: "agy", runner: "agy", binPath: "x.cmd" }, prompt: "x", cwd: path.join(root, "no\0where"), readOnly: false, imageWorkerId: "bee-3" })); assert.deepEqual(revoked, ["bee-1", "bee-3"]);
    } finally { runners.configureLocalImage(null); }
  });
  test("a bee that waits for a picture is not killed by the silence watchdog (WRK-24); without a ping it is", async () => {
    const run = beeCli("setTimeout(() => done('painted'), 1800);"); const opts = { readOnly: false, stallTimeoutMs: 700 };
    const ping = setInterval(() => runners.noteRunProgress("bee-w"), 100);
    try {
      const [kept, lost] = await Promise.all([run({ ...opts, imageWorkerId: "bee-w" }).promise, run({ ...opts, imageWorkerId: "bee-x" }).promise]);
      assert.deepEqual([kept.ok, kept.text], [true, "painted"], kept.error); assert.deepEqual([lost.stalled, lost.stallKind], [true, "silence"]);
    } finally { clearInterval(ping); }
    assert.equal(runners.noteRunProgress("bee-w"), 0); assert.equal(runners.noteRunProgress(null), 0);
  });
  test("CLI arguments", () => {
    assert.deepEqual(parseCliArgs(["--prompt", "a", "--output", "o.png", "--ref", "1.png", "--ref", "2.png", "--width", "512", "--cfg", "1.5", "--seed", "3"]), { prompt: "a", promptFile: null, output: "o.png", refs: ["1.png", "2.png"], width: 512, cfgScale: 1.5, seed: 3 });
    for (const bad of [[], ["--prompt", "a"], ["--output", "a.exe"], ["--output", "o.png", "--width", "x"], ["--output", "o.png", "--bogus", "1"], ["--output"], ["--output", "o.png", ...Array(5).fill(["--ref", "a"]).flat()]]) assert.throws(() => parseCliArgs(bad), JSON.stringify(bad));
  });
  test("the CLI as its own process: reads references itself, sends bytes and no paths, writes the picture; refuses other hosts", async () => {
    let seen; const srv = http.createServer((q, a) => { let b = ""; q.on("data", (c) => { b += c; }); q.on("end", () => { seen = { url: q.url, token: q.headers["x-hivemind-local-image-token"], body: JSON.parse(b) }; const ok = seen.body.prompt !== "busy"; a.writeHead(ok ? 200 : 429); a.end(JSON.stringify(ok ? { ok: true, mime: "image/png", base64: PNG.toString("base64"), width: 1, height: 1 } : { ok: false, error: "queue is full", retryAfterSec: 60 })); }); });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r)); closers.push(() => srv.close()); const cwd = tmp("cli"); fs.writeFileSync(path.join(cwd, "in.png"), PNG); fs.writeFileSync(path.join(cwd, "p.txt"), "\uFEFFa fox from a file");
    const env = { ...process.env, HIVEMIND_IMAGE_URL: `http://127.0.0.1:${srv.address().port}/api/tools/local-image`, HIVEMIND_IMAGE_TOKEN: "t".repeat(43) };
    const cli = (args, e = env) => new Promise((r) => execFile(process.execPath, [path.join(REPO, "server", "local_image_cli.mjs"), ...args], { cwd, env: e, windowsHide: true }, (err, out, er) => r({ code: err ? err.code : 0, out, err: er })));
    const ok = await cli(["--prompt-file", "p.txt", "--ref", "in.png", "--output", "deep/new/fox.png", "--steps", "6"]); assert.equal(ok.code, 0, ok.err);
    const j = JSON.parse(ok.out); assert.deepEqual([j.ok, j.bytes, j.output], [true, PNG.length, path.join(cwd, "deep", "new", "fox.png")]); assert.deepEqual(fs.readFileSync(j.output), PNG);
    assert.equal(seen.token, env.HIVEMIND_IMAGE_TOKEN); assert.equal(seen.body.prompt, "a fox from a file"); assert.equal(seen.body.steps, 6); assert.deepEqual(seen.body.references, [{ name: "in.png", base64: PNG.toString("base64") }]); assert.ok(!JSON.stringify(seen.body).includes("hmd-v284"), "no local path leaves the bee");
    const no = await cli(["--prompt", "busy", "--output", "x.png"]); assert.equal(no.code, 1); assert.match(no.err, /queue is full \(try again in 60 s\)/); assert.doesNotMatch(no.err + no.out, /tttttttt/);
    for (const url of ["http://evil.example/api/tools/local-image", "https://127.0.0.1:1/api/tools/local-image", "http://127.0.0.1:1/api/state", "http://127.0.0.1.evil.example:1/api/tools/local-image", ""]) await assert.rejects(runImageCli(parseCliArgs(["--prompt", "a", "--output", "x.png"]), { env: { ...env, HIVEMIND_IMAGE_URL: url }, post: () => assert.fail("never sent") }), /HIVEMIND_IMAGE_URL/, url);
  });
  test("the hint names the CLI for both shells and says when Nano Banana is resting", () => {
    const h = localImageCliHint({ coolingDown: true }); assert.match(h, /PowerShell: & \$env:HIVEMIND_IMAGE_NODE/); assert.match(h, /"\$HIVEMIND_IMAGE_NODE" "\$HIVEMIND_IMAGE_CLI"/); assert.match(h, /COOLING DOWN/); assert.match(h, /Never run sd-cli\.exe/); assert.doesNotMatch(localImageCliHint(), /COOLING DOWN/);
  });
});

// ================================================================================================ 5. cooldowns
describe("5. Nano Banana cooldown", () => {
  const T0 = Date.UTC(2026, 11, 24, 12); const M = 60_000; const H = 60 * M;
  /** A store, a clock and hand-driven timers. */
  function tracker({ kv = undefined, at = T0, local = null } = {}) {
    const x = { t: at, saved: 0, events: [], timers: new Set(), store: { state: { toolCooldowns: kv }, saveRows: (r) => { assert.deepEqual(r, { kv: ["toolCooldowns"] }); x.saved++; } } };
    x.c = createToolCooldowns({ store: x.store, emit: (type, d) => { assert.equal(type, "tool_cooldowns"); x.events.push(d); }, getLocalImage: () => local, now: () => x.t, setTimer: (fn, ms) => { const h = { fn, due: x.t + ms, unref() { h.unrefd = true; } }; x.timers.add(h); return h; }, clearTimer: (h) => x.timers.delete(h) });
    x.go = (ms) => { x.t += ms; for (const h of [...x.timers]) if (h.due <= x.t) { x.timers.delete(h); h.fn(); } };
    x.nano = () => x.c.snapshot().nano_banana; return x;
  }
  const fail = (error, extra = {}) => ({ ok: false, error, text: "", steps: [], ...extra });

  test("durations", () => {
    const cases = [["Nano Banana quota exceeded, resets in 4h 41m", 4 * H + 41 * M], ["429 capacity cap 4h21m", 4 * H + 21 * M], ["cooldown ~4h 21m left", 4 * H + 21 * M], ["please retry in 120s", 120_000], ["retry in 2 minutes", 2 * M], ["Retry-After: 90", 90_000], [`Retry-After: ${new Date(T0 + 10 * M).toUTCString()}`, 10 * M], [`quota resets at ${new Date(T0 + 3 * H).toISOString()}`, 3 * H], ['"retryDelay": "37s"', 37_000], ["quota resets in 1 day 2 hours", 26 * H]];
    for (const [s, ms] of cases) assert.equal(parseCooldownMs(s, T0), ms, s);
    for (const s of ["429 too many requests", "", null, `reset at ${new Date(T0 - H).toISOString()}`, "error 429 in 3 files"]) assert.equal(parseCooldownMs(s, T0), null, String(s));
  });
  test("evidence: only a failed image run on the Gemini seat; times are clamped, and an unknown one is an estimate", () => {
    const x = tracker(); const note = (res, o = {}) => x.c.noteImageRun({ providerId: "gemini", res, ...o });
    for (const id of ["gemini_image", "openai_image", "claude", "codex", "gclaude", null]) assert.equal(note(fail("429 RESOURCE_EXHAUSTED"), { providerId: id }), null, String(id));
    assert.equal(note(fail("429"), { imageProduced: true }), "image", "a picture was made"); assert.equal(x.nano().imagesObserved, 1);
    for (const res of [fail("ENOENT: agy"), fail("", { stopped: true, stderr: "429" }), { ok: true, text: "Here is `429 RESOURCE_EXHAUSTED` handling:\n```js\nif (status === 429) throw new Error('quota exceeded');\n```" }, { ok: true, text: "I drew a rate limit icon for your dashboard." }, null]) assert.equal(note(res), null, JSON.stringify(res));
    assert.equal(x.c.isCooling(), false);
    assert.equal(note(fail("429 RESOURCE_EXHAUSTED: resets in 4h 41m")), "cooldown"); let n = x.nano(); assert.deepEqual([n.status, n.resetsAt, n.estimated], ["cooling_down", T0 + 4 * H + 41 * M, false]);
    for (const [err, ms, est] of [["quota exceeded, retry in 5s", M, false], ["quota exceeded, resets in 9 days", 24 * H, false], ["rate limit", 5 * H, true]]) { const y = tracker(); y.c.noteImageRun({ providerId: "gemini", res: fail(err) }); n = y.nano(); assert.deepEqual([n.resetsAt - T0, n.estimated], [ms, est], err); }
    for (const res of [fail("failed", { stderr: "HTTP 429" }), { ok: true, text: "I could not paint it: the image quota was exceeded." }, { ok: false, steps: [{ type: "error", text: "capacity cap" }] }, { ok: true, steps: [{ type: "tool", name: "generate_image", isError: true, detail: "RESOURCE_EXHAUSTED" }] }]) assert.ok(imageQuotaEvidence(res), JSON.stringify(res));
    assert.equal(imageQuotaEvidence({ ok: true, steps: [{ type: "tool", name: "run_command", isError: true, detail: "429" }] }), null, "another tool's error");
  });
  test("the same error again never moves the time; a real time replaces an estimate", () => {
    const x = tracker(); const note = (e, runId) => x.c.noteImageRun({ providerId: "gemini", res: fail(e), runId });
    note("429", "r1"); assert.equal(x.nano().estimated, true); x.go(H); assert.equal(note("429", "r1"), null); assert.equal(note("429", "r2"), null); assert.equal(x.nano().resetsAt, T0 + 5 * H);
    assert.equal(note("429 resets in 2h", "r3"), "cooldown"); assert.deepEqual([x.nano().resetsAt, x.nano().estimated], [T0 + 3 * H, false]); x.go(H); assert.equal(note("429 resets in 2h", "r4"), null, "a stale log line"); assert.equal(x.nano().resetsAt, T0 + 3 * H);
  });
  test("it ends by itself (one unref'd timer), sets the count back and tells the page", () => {
    const x = tracker(); x.c.noteImageRun({ providerId: "gemini", res: {}, imageProduced: true }); x.c.noteImageRun({ providerId: "gemini", res: fail("429 resets in 1h") }); assert.equal(x.nano().imagesObserved, 1);
    assert.equal(x.timers.size, 1); assert.ok([...x.timers][0].unrefd); const n = x.events.length; x.go(H + 1); assert.deepEqual([x.nano().status, x.nano().imagesObserved, x.nano().resetsAt], ["ready", 0, null]); assert.equal(x.events.length, n + 1); assert.equal(x.timers.size, 0);
    x.c.reset({ action: "mark" }); assert.equal(x.timers.size, 1); x.c.close(); assert.equal(x.timers.size, 0);
  });
  test("Clear and Mark by hand", () => {
    const x = tracker(); assert.equal(x.c.reset({ action: "mark", minutes: 30 }).nano_banana.resetsAt, T0 + 30 * M); assert.equal(x.c.reset({ action: "mark" }).nano_banana.estimated, true); assert.equal(x.c.reset({}).nano_banana.status, "ready"); assert.equal(x.timers.size, 0);
    for (const bad of [{ action: "x" }, { tool: "local_image" }, { action: "mark", minutes: 0 }, { action: "mark", minutes: "9" }, { action: "mark", minutes: 9999 }]) assert.throws(() => x.c.reset(bad), (e) => e.status === 400, JSON.stringify(bad));
  });
  test("saved: a running cooldown survives a restart, an old one does not, busy is never saved, damage starts empty", () => {
    const x = tracker({ local: { state: "busy", enabled: true, queueLength: 2, modelLabel: "FLUX.2 Klein 9B" } }); x.c.noteImageRun({ providerId: "gemini", res: fail(`429 at ${win("C", "Users", "Demo", "x")} resets in 2h`) }); x.c.noteLocalImageSuccess(); assert.equal(x.c.snapshot().local_image.status, "busy");
    const disk = JSON.parse(JSON.stringify(x.store.state.toolCooldowns)); assert.doesNotMatch(JSON.stringify(disk), /busy|queueLength|Users/); assert.ok(x.saved >= 2);
    const again = tracker({ kv: disk, at: T0 + H }); assert.equal(again.nano().status, "cooling_down"); assert.deepEqual([again.c.snapshot().local_image.status, again.c.snapshot().local_image.imagesGenerated], ["not_configured", 1]);
    assert.equal(tracker({ kv: disk, at: T0 + 3 * H }).nano().status, "ready"); for (const kv of [null, 7, [], { nano_banana: "x", local_image: 3 }, { nano_banana: { resetsAt: "soon", imagesObserved: -4 } }]) assert.deepEqual(normalizeToolCooldowns(kv), normalizeToolCooldowns({}), JSON.stringify(kv));
  });
  test("a picture counts as made only when the reply names a file that is there and new", () => {
    const cwd = tmp("fresh"); const f = path.join(cwd, "new.png"); fs.writeFileSync(f, PNG); const old = path.join(cwd, "old.png"); fs.writeFileSync(old, PNG); fs.utimesSync(old, 1000, 1000); const since = Date.now() - 500;
    assert.equal(replyHasFreshImage("Saved new.png", { cwd, sinceMs: since }), true); assert.equal(replyHasFreshImage(`Saved ${f}.`, { sinceMs: since }), true); assert.equal(replyHasFreshImage("See old.png and none.png", { cwd, sinceMs: since }), false); assert.equal(replyHasFreshImage("//server/share/x.png", { cwd, sinceMs: 0 }), false);
  });
  test("what the page shows", () => {
    assert.deepEqual([timeLeft(4 * H + 20.2 * M), timeLeft(5 * M), timeLeft(30_000), timeLeft(0), timeLeft(2 * H)], ["4h 21m", "5m", "under 1m", "", "2h 00m"]);
    const cool = { status: "cooling_down", resetsAt: T0 + 4 * H + 21 * M }; assert.deepEqual([nanoBananaView(cool, { now: T0 }).value, nanoBananaView({ ...cool, estimated: true }, { now: T0 }).value, nanoBananaView(cool, { now: T0 }).clear], ["Cooling · 4h 21m", "Cooling · ~4h 21m", true]);
    assert.deepEqual([nanoBananaView(cool, { now: T0 + 5 * H }).value, nanoBananaView({ status: "ready", imagesObserved: 3 }).value, nanoBananaView({ status: "ready" }, { geminiSeat: false }).value], ["Ready", "Ready · 3", "Not set up"]);
    assert.deepEqual(["ready", "busy", "not_configured"].map((status) => localImageView({ status, queueLength: 2 }).value), ["Ready · ∞", "Busy (2 queued)", "Not set up"]); assert.equal(localImageView({ status: "not_configured", enabled: false }).value, "Off"); assert.match(localImageView({ status: "ready", modelLabel: "FLUX.2 Klein 9B", imagesGenerated: 2 }).tip, /FLUX\.2 Klein 9B.*2 pictures/);
    const js = fs.readFileSync(path.join(REPO, "web", "tool_cooldowns.js"), "utf8"); assert.doesNotMatch(js, /innerHTML|insertAdjacentHTML|canvas"/, "text only");
    const html = localImagePanelHtml({ settings: { localImage: { enabled: false, steps: 7, width: 640, height: 640 } }, canBrowse: true }, (s) => String(s).replace(/</g, "&lt;")); assert.match(html, /640 × 640/); assert.match(html, /value="7"/); assert.doesNotMatch(html, /data-li-enabled checked/);
    assert.match(localImageStatusLine({ error: "config.json is not valid JSON" }).text, /not valid JSON/); assert.equal(localImageStatusLine({ enabled: true, ready: true, state: "ready", modelLabel: "X", source: "saved" }).text, "Ready · X");
    assert.match(generatorLine({ nanoBananaCoolingDown: true, nanoBananaResetsAt: T0 + H, hasLocalImage: true, localImageBusy: true, hasGeminiSeat: true, preferredImageBackend: "local_image", order: ["local_image"] }, T0), /cooling down \(1h 00m left\)\. The local GPU is painting another picture.*Pictures come from Local GPU/);
  });
});

// ================================================================================================ 6. routing
describe("6. routing", () => {
  const seat = (id, o = {}) => ({ id, label: id, available: true, enabled: true, prio: "normal", tier: "flagship", runner: "agy", capabilities: ["code"], ...o });
  const providers = { gemini: seat("gemini"), claude: seat("claude", { runner: "claude" }) }; const ask = (o) => resolveCapabilityRoute({ text: "generate an image of a fox", providers, ...o });
  test("cooling down -> the generator on this PC, with the reason; otherwise nothing changes", () => {
    assert.equal(ask({}).optionId, "gemini"); assert.equal(ask({ localImage: true }).action, "pick", "two real choices: the user picks once");
    const r = ask({ localImage: true, nanoBananaCoolingDown: true, keys: { openai: true } }); assert.deepEqual([r.action, r.kind, r.optionId], ["auto", "local_image", "local_image"]); assert.match(r.reason, /cooling down/);
    assert.equal(ask({ nanoBananaCoolingDown: true }).optionId, "gemini", "nothing else can: Gemini is still tried");
    const paid = ask({ nanoBananaCoolingDown: true, keys: { openai: true } }); assert.equal(paid.action, "pick", "never silently on a paid key"); assert.ok(paid.options.some((o) => o.id === "gemini"));
    assert.ok(!capabilityOptions("image_gen", { providers }).some((o) => o.id === "local_image")); assert.ok(!capabilityOptions("code_review", { providers, localImage: true }).some((o) => o.id === "local_image"));
  });
  test("an explicit choice wins, also over a cooldown; an unavailable one is refused", () => {
    const pick = (optionId, o = {}) => resolveCapabilityChoice({ capability: "image_gen", optionId }, { providers, nanoBananaCoolingDown: true, ...o }); assert.equal(pick("gemini", { localImage: true }).optionId, "gemini"); assert.equal(pick("local_image", { localImage: true }).kind, "local_image"); assert.throws(() => pick("local_image"), (e) => e.status === 400);
    assert.equal(ask({ localImage: true, settings: { capabilityDefaults: { image_gen: "local_image" } } }).optionId, "local_image");
  });
  test("image_gen bees: any writable seat in the user's order while the generator is ready", () => {
    const p = { gemini: seat("gemini", { capabilities: ["code"], quotaGroup: "agy-gemini" }), codex: seat("codex", { runner: "codex", quotaGroup: "codex" }), claude: seat("claude", { runner: "claude", quotaGroup: "claude" }), local1: seat("local1", { runner: "local", tier: "local", prio: "burn" }) };
    const go = (o = {}, list = p) => pickForTask("image_gen", { providers: list, order: ["local1", "codex", "gemini", "claude"], priorities: {}, usage: {}, protocol: "normal", ...o }); const id = (r) => r?.provider?.id || null;
    assert.equal(id(go()), "gemini"); assert.equal(id(go({ localImageReady: true })), "gemini", "the image seat first"); const r = go({ localImageReady: true, nanoBananaCoolingDown: true }); assert.equal(id(r), "codex", "first writable cloud seat in order"); assert.match(r.reason, /local GPU/);
    const { gemini, ...rest } = p; assert.ok(gemini); assert.equal(id(go({ localImageReady: true }, rest)), "codex"); assert.equal(id(go({}, rest)), null, "without the generator: no provider, as before"); assert.equal(id(go({ localImageReady: true, protocol: "end_now" })), null);
  });
});

// ================================================================================================ 7. the whole server
describe("7. server", { timeout: 120_000 }, () => {
  let demo; let gpu; let dir; const token = () => demo.app.accessToken; const calls = []; let seatHook = null;
  const call = async (p, body, { headers = { "x-hivemind-token": token() }, signal } = {}) => { const r = await fetch(`${demo.url}${p}`, { method: body === undefined ? "GET" : "POST", signal, headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }); return { status: r.status, body: await r.json().catch(() => null) }; };
  const att = () => fs.readdirSync(path.join(demo.dataDir, "attachments")); const reset = (action = "clear") => call("/api/tool-cooldowns/reset", { tool: "nano_banana", action });
  before(async () => {
    gpu = fakeGpu(); dir = fakeInstall({ bom: true });
    const startRun = (o) => { calls.push(o); const r = seatHook ? seatHook(o) : { ok: true, text: "ok" }; return { runId: `r${calls.length}`, pid: null, promise: Promise.resolve({ code: 0, steps: [], text: "", ...r }) }; };
    demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app"] }, serverOptions: { requireAuth: true, capabilityEnv: { OPENAI_API_KEY: "sk-test-not-real" }, imageFetch: async () => { throw new Error("a paid API was called"); }, runners: { ...runners, startRun }, localImageOptions: { spawnImpl: gpu.spawnImpl, killTree: gpu.killTree, checkHardware: null } } });
    demo.app.store.setPriority({ id: "gemini", prio: "normal" }); demo.app.orchestrator.launchStaggerMs = 0; fs.mkdirSync(path.join(demo.dataDir, "attachments"), { recursive: true });
  });
  after(async () => { await demo?.close(); });

  test("Settings: the folder is checked, saved in machine_local.json only, and can be cleared", async () => {
    assert.equal((await call("/api/local-image/status")).body.state, "not_configured"); assert.equal((await call("/api/local-image/status", undefined, { headers: {} })).status, 401); assert.equal((await call("/api/local-image/detect", {})).body.ok, false);
    for (const p of ["\\\\server\\share", tmp("nothing"), demo.projectDir, 7]) assert.equal((await call("/api/local-image/dir", { path: p })).status, 400, String(p));
    const r = await call("/api/local-image/dir", { path: dir }); assert.equal(r.status, 200, r.body?.error); assert.deepEqual([r.body.ready, r.body.modelLabel, r.body.source], [true, "FLUX.2 Klein 9B", "saved"]);
    const saved = JSON.parse(fs.readFileSync(path.join(demo.dataDir, "machine_local.json"), "utf8")); assert.equal(saved.localImageGenDir, fs.realpathSync.native(dir)); assert.ok(!JSON.stringify((await call("/api/state")).body.settings).includes(path.basename(dir)));
    assert.equal((await call("/api/local-image/dir", { path: null })).body.ready, false); await call("/api/local-image/dir", { path: dir }); assert.equal(gpu.calls.length, 0, "nothing was started for any of this");
    assert.equal((await call("/api/settings", { localImage: { steps: 99 } })).status, 400); assert.equal((await call("/api/settings", { localImage: { enabled: false } })).body.localImage.enabled, false); assert.equal((await call("/api/local-image/status")).body.ready, false); await call("/api/settings", { localImage: { enabled: true, steps: 8 } });
    assert.equal((await call("/api/local-image/status")).body.ready, true);
  });
  test("the bee token: its route works, every other route is 401, and the access token does not open it", async () => {
    const t = demo.app.localImage.mintToken({ workerId: "bee-1" }); const mine = { "x-hivemind-local-image-token": t.token }; const P = "/api/tools/local-image";
    const ok = await call(P, { prompt: "a fox", requestId: "r-1", output: "C:\\evil.png" }, { headers: mine }); assert.equal(ok.status, 200, ok.body?.error); assert.deepEqual([ok.body.ok, ok.body.mime, ok.body.requestId], [true, "image/png", "r-1"]); assert.deepEqual(Buffer.from(ok.body.base64, "base64"), PNG); assert.ok(ok.body.durationMs > 0);
    for (const [p, b] of [["/api/state"], ["/api/local-image/status"], [P], ["/api/protocol", { protocol: "normal" }], ["/api/tool-cooldowns/reset", {}], [`${P}/x`, {}], ["/api/browser/agent", {}]]) for (const extra of [{}, { "x-hivemind-token": token() }]) assert.equal((await call(p, b, { headers: { ...mine, ...extra } })).status, 401, `${p} ${Object.keys(extra)}`);
    for (const h of [{}, { "x-hivemind-token": token() }, { "x-hivemind-local-image-token": token() }, { "x-hivemind-local-image-token": "x".repeat(43) }]) assert.equal((await call(P, { prompt: "a" }, { headers: h })).status, 401, JSON.stringify(Object.keys(h)));
    assert.equal((await call(P, { prompt: "" }, { headers: mine })).status, 400); assert.equal((await call(P, { prompt: "a", references: [{ base64: "TVo=" }] }, { headers: mine })).status, 415);
    const cwd = tmp("round"); fs.writeFileSync(path.join(cwd, "ref.png"), PNG); const out = await runImageCli(parseCliArgs(["--prompt", "a fox", "--ref", "ref.png", "--output", "art/fox.png"]), { cwd, env: { HIVEMIND_IMAGE_URL: `${demo.url.replace("localhost", "127.0.0.1")}${P}`, HIVEMIND_IMAGE_TOKEN: t.token } }); assert.equal(out.ok, true); assert.deepEqual(fs.readFileSync(path.join(cwd, "art", "fox.png")), PNG); assert.deepEqual(gpu.calls.at(-1).staged, ["ref_0.png"]);
    t.revoke(); assert.equal((await call(P, { prompt: "a" }, { headers: mine })).status, 401, "after the bee ended"); assert.ok((await call("/api/tool-cooldowns")).body.local_image.imagesGenerated >= 2);
  });
  test("a bee whose command was stopped takes its picture with it", async () => {
    gpu.mode = "hang"; const n = gpu.calls.length; const t = demo.app.localImage.mintToken({ workerId: "bee-2" }); const ctl = new AbortController();
    const p = call("/api/tools/local-image", { prompt: "a" }, { headers: { "x-hivemind-local-image-token": t.token }, signal: ctl.signal }).catch(() => "gone"); await until(() => gpu.calls.length > n, "started"); ctl.abort(); assert.equal(await p, "gone"); await until(() => !demo.app.localImage.running && !gpu.live, "killed"); gpu.mode = "paint"; t.revoke();
  });
  const threadOf = () => demo.app.store.addThread({ title: "Pictures", projectId: demo.projectId }).id; const last = (tid) => demo.app.store.getMessages(tid).at(-1);
  test("chat: a cooling Nano Banana sends a picture request to this PC; the picture is an attachment", async () => {
    await reset("mark"); const tid = threadOf(); const n = calls.length; const r = await call(`/api/threads/${tid}/message`, { text: "generate an image of a red fox" }); assert.ok(r.status < 300, JSON.stringify(r.body)); assert.ok(!r.body.needsChoice);
    const m = await until(() => (last(tid)?.role === "worker" ? last(tid) : null), "the picture"); assert.match(m.meta.attachments[0].url, /^\/api\/attachments\/gen_[\w-]+\.png$/); assert.ok(att().includes(m.meta.attachments[0].name)); assert.match(m.text, /Local GPU/); assert.equal(calls.length, n, "no seat ran"); await reset();
  });
  test("chat Stop kills the render at once; END NOW does too", async () => {
    for (const how of ["stop", "end_now"]) {
      gpu.mode = "hang"; const tid = threadOf(); const n = gpu.calls.length; const saved = att().length; await call(`/api/threads/${tid}/message`, { text: "generate an image of a fox", capabilityChoice: { capability: "image_gen", optionId: "local_image" } }); await until(() => gpu.calls.length > n, "started");
      assert.equal(demo.app.orchestrator.heavyActive() >= 1, true, "heavy bees see it"); const r = how === "stop" ? await call(`/api/threads/${tid}/stop`, {}) : await call("/api/protocol", { protocol: "end_now" }); assert.equal(r.status, 200);
      await until(() => !gpu.live && !demo.app.localImage.running, `${how} killed it`); assert.equal(att().length, saved, "nothing is saved"); gpu.mode = "paint"; await call("/api/protocol", { protocol: "normal" });
    }
  });
  const concept = (backend, signal) => call("/api/v2/wizard/concept", { typeId: "game_dev", slotId: "gameplay", answers: { title: "Sky Forge" }, ...(backend ? { backend } : {}) }, { signal });
  test("Guided Creator: cooling -> this PC; a failed Gemini picture starts the cooldown and moves on; its text quota stays", async () => {
    const meta = async () => (await call("/api/v2/wizard/meta")).body.image; let m = await meta(); assert.deepEqual(m.order, ["gemini", "local_image", "openai_image"]); assert.equal(m.localImageLabel, "FLUX.2 Klein 9B");
    seatHook = () => ({ ok: false, error: "RESOURCE_EXHAUSTED (429): image quota, resets in 4h 21m" }); const n = calls.length; const r = await concept(); assert.equal(r.status, 200, r.body?.error); assert.equal(r.body.backend, "local_image"); assert.match(r.body.notice, /Gemini/); assert.equal(calls.length, n + 1);
    const c = (await call("/api/tool-cooldowns")).body.nano_banana; assert.equal(c.status, "cooling_down"); assert.equal(c.estimated, false); assert.deepEqual(demo.app.orchestrator.quotaExcluded(), [], "Gemini's text quota does not rest");
    m = await meta(); assert.deepEqual([m.nanoBananaCoolingDown, m.preferredImageBackend, m.order.includes("gemini")], [true, "local_image", false]); assert.equal((await concept()).body.backend, "local_image"); assert.equal(calls.length, n + 1, "Gemini is not asked again"); assert.equal((await concept("gemini")).status, 409); assert.equal(calls.length, n + 2, "but it is when the user says so"); seatHook = null; await reset();
  });
  test("Guided Creator: closing the dialog during a local picture never moves on to the paid API", async () => {
    await reset("mark"); gpu.mode = "hang"; const n = gpu.calls.length; const ctl = new AbortController(); const p = concept(null, ctl.signal).catch(() => "gone"); await until(() => gpu.calls.length > n, "started"); ctl.abort(); assert.equal(await p, "gone"); await until(() => !gpu.live, "killed"); await sleep(50); assert.ok(!att().some((f) => f.startsWith("limg_stage_"))); gpu.mode = "paint"; await reset();
  });
  test("ordinary Gemini work that talks about 429 starts no cooldown; a routed image turn that fails does", async () => {
    seatHook = () => ({ ok: false, error: "429 RESOURCE_EXHAUSTED resets in 3h" }); const run = (o) => demo.app.orchestrator.runProvider({ provider: { id: "gemini", label: "Gemini", runner: "agy", binPath: "demo", quotaGroup: "agy-gemini" }, prompt: "x", cwd: demo.projectDir, role: "worker", workerId: `w-${++seq}`, threadId: demo.threadId, task: "t", readOnly: false, ...o });
    await run({}); assert.equal(demo.app.toolCooldowns.isCooling(), false); assert.ok(calls.at(-1).imageWorkerId); await run({ imageRun: true }); assert.equal(demo.app.toolCooldowns.isCooling(), true); seatHook = null; await reset();
  });
  test("/api/events starts with the current state; shutdown ends pictures", async () => {
    await reset("mark"); const ctl = new AbortController(); const r = await fetch(`${demo.url}/api/events?token=${token()}`, { signal: ctl.signal }); const rd = r.body.getReader(); let s = ""; while (!/event: tool_cooldowns\n/.test(s)) s += Buffer.from((await rd.read()).value).toString("utf8"); assert.match(s, /cooling_down/); ctl.abort(); await reset();
    gpu.mode = "hang"; const n = gpu.calls.length; const job = demo.app.localImage.generate({ prompt: "x" }); await until(() => gpu.calls.length > n, "started"); await demo.app.localImage.close(); assert.equal((await job).cancelled, true); assert.equal(gpu.live, 0);
  });
});

// ================================================================================================ 8. picture clicks
describe("8. a click on a picture opens it full-window (SET-07)", () => {
  const boot = (dataDir, storage) => new StateStore({ dataDir, swarmStatePath: path.join(dataDir, "shared.json"), ...(storage ? { storage } : {}) }); const end = (s) => { s.flush?.(); s.close?.(); };
  /** What an older version saved: the settings as given, without the marker. */
  function old(image, storage) { const d = tmp("set"); const s = boot(d, storage); s.state.settings.linkClick = image === undefined ? undefined : { web: "browser", image }; delete s.state.settings.linkClickLightboxV284; s.save(); end(s); return d; }
  test("[Mack's poses](file:///...) opens the viewer by default", () => {
    const link = classifyLink("file:///C:/proj/art/Mack's%20poses.png"); assert.equal(link.kind, "image"); assert.equal(linkClickAction({}, classifyLinkTarget(link.kind, link.target)), "lightbox");
  });
  for (const storage of ["json", "sqlite"]) test(`upgrade, fresh install and the user's own later choice (${storage})`, () => {
    let d = old("side_panel", storage); let s = boot(d, storage); assert.equal(s.state.settings.linkClick.image, "lightbox", "the old default moves"); assert.equal(s.recovery.repaired, 0); assert.notEqual(s.bootProvenance?.reason, "records were auto-repaired at startup"); end(s);
    s = boot(d, storage); assert.equal(s.state.settings.linkClickLightboxV284, true, "written at once"); s.updateSettings({ linkClick: { image: "side_panel" } }); end(s);
    for (let i = 0; i < 2; i++) { s = boot(d, storage); assert.equal(s.state.settings.linkClick.image, "side_panel", "the user's own choice stays"); end(s); }
    for (const keep of ["default", "explorer", "lightbox"]) { d = old(keep, storage); s = boot(d, storage); assert.equal(s.state.settings.linkClick.image, keep); assert.equal(s.state.settings.linkClickLightboxV284, true); end(s); }
    d = old(undefined, storage); s = boot(d, storage); assert.equal(s.state.settings.linkClick.image, "lightbox", "never saved"); end(s);
    d = tmp("fresh"); s = boot(d, storage); assert.deepEqual([s.state.settings.linkClick.image, s.state.settings.linkClickLightboxV284], ["lightbox", true]); s.updateSettings({ linkClick: { image: "side_panel" } }); end(s); s = boot(d, storage); assert.equal(s.state.settings.linkClick.image, "side_panel", "fresh install, then Side Panel by choice"); end(s);
  });
  test("settings.localImage: strict patches, damaged values fall back", () => {
    assert.deepEqual(normalizeLocalImageSettings(null, { enabled: "x", steps: 900, width: 512, junk: 1 }), { enabled: true, steps: null, width: 512, height: null }); for (const bad of [{ steps: 0 }, { steps: 1.5 }, { width: 99999 }, { enabled: 1 }, { cliPath: "x" }, []]) assert.throws(() => normalizeLocalImageSettings(bad, undefined, { strict: true }), JSON.stringify(bad));
    assert.deepEqual(normalizeLocalImageSettings({ steps: null }, { steps: 9, enabled: false }, { strict: true }), { enabled: false, steps: null, width: null, height: null });
  });
});

// ================================================================================================ 9. pre-ship council audit
describe("9. council audit: consent, races, bounds and fail-closed guards", { timeout: 120_000 }, () => {
  const T0 = Date.UTC(2026, 11, 24, 12); const H = 3600_000;
  const cooldowns = ({ kv, at = T0 } = {}) => { const x = { t: at, events: 0, timers: new Set(), store: { state: { toolCooldowns: kv }, saveRows() {} } }; x.c = createToolCooldowns({ store: x.store, emit: () => { x.events++; }, now: () => x.t, setTimer: (fn, ms) => { const h = { fn, due: x.t + ms, unref() {} }; x.timers.add(h); return h; }, clearTimer: (h) => x.timers.delete(h) }); x.go = (ms) => { x.t += ms; for (const h of [...x.timers]) if (h.due <= x.t) { x.timers.delete(h); h.fn(); } }; x.nano = () => x.c.snapshot().nano_banana; x.note = (res, o = {}) => x.c.noteImageRun({ providerId: "gemini", res, ...o }); return x; };

  test("1. a folder only found on a drive is offered, never used, until it is saved", { timeout: 30_000 }, async () => {
    const dir = fakeInstall(); let saved = null; let looks = 0;
    const { s, gpu } = service({ dir: null, getSavedDir: () => saved, findCandidates: ({ savedDir }) => { looks++; return savedDir ? [{ dir: savedDir, source: "saved" }] : [{ dir, source: "found on this PC" }]; } });
    const st = s.status(); assert.deepEqual([st.ready, st.configured, st.state, st.missing], [false, false, "not_configured", false]); assert.equal(st.found.modelLabel, "FLUX.2 Klein 9B"); assert.equal(st.found.dir, fs.realpathSync.native(dir)); assert.match(st.error, /^Found at .+ — press Save in Settings to use it$/);
    const r = await s.generate({ prompt: "a fox" }); assert.deepEqual([r.ok, r.code, gpu.calls.length], [false, "not_configured", 0]); assert.match(localImageStatusLine(st).text, /press Save/); assert.doesNotMatch(localImageStatusLine(st).text, /Cannot be used/);
    const n = looks; for (let i = 0; i < 50; i++) s.status(); assert.equal(looks, n, "polls never look at the disk"); s.status({ fresh: true }); assert.equal(looks, n + 1); s.refresh(); assert.equal(looks, n + 2); s.detect(); s.status(); assert.ok(looks > n + 2, "Detect searches again");
    saved = dir; assert.equal(s.refresh().ready, true); assert.equal((await s.generate({ prompt: "a fox" })).ok, true);
    for (const source of ["environment", "app folder", "data folder"]) assert.equal(service({ dir: null, findCandidates: () => [{ dir, source }] }).s.status().ready, true, source);
    const both = service({ dir: null, findCandidates: () => [{ dir: tmp("gone"), source: "environment" }, { dir, source: "found on this PC" }] }).s.status(); assert.equal(both.ready, false);
  });

  test("2. a token that is revoked or expired after it was checked starts nothing", { timeout: 30_000 }, async () => {
    let t = 1_000_000; const { s, gpu } = service({ now: () => t }); const a = s.mintToken({ workerId: "b1" }); const rec = s.authenticate(a.token); a.revoke();
    await assert.rejects(s.generateForToken(rec, { prompt: "a" }), (e) => e.status === 401); const old = s.mintToken({ workerId: "b2" }); const r2 = s.authenticate(old.token); t += 13 * H; await assert.rejects(s.generateForToken(r2, { prompt: "a" }), (e) => e.status === 401); await assert.rejects(s.generateForToken(null, { prompt: "a" }), (e) => e.status === 401); assert.deepEqual([gpu.calls.length, rec.inFlight, r2.inFlight], [0, 0, 0]);
  });

  test("3. prompts are bounded before they are cleaned", { timeout: 30_000 }, () => {
    assert.throws(() => cleanPrompt("x".repeat(16_001)), (e) => e.status === 413); assert.ok(cleanPrompt("x".repeat(16_000)).length <= 4000);
    for (const bad of [undefined, null, 7, {}, ["a"]]) assert.throws(() => cleanPrompt(bad), (e) => e.status === 400, String(bad));
    const order = /<\s*[\w-]+\s*:/;
    for (const evil of ["<image:".repeat(2280), `${"<a:".repeat(4000)}${">".repeat(4000)}`, `${"<".repeat(8000)}lora:x`, `${"<lo".repeat(5000)}ra:x>`, "<".repeat(16_000), `<${" ".repeat(15_000)}lora`, "<<lora:never closed", "<<<image:x", "< <\tlora:x"]) { const t0 = performance.now(); const out = cleanPrompt(evil); assert.ok(performance.now() - t0 < 250, `${evil.slice(0, 12)}: ${performance.now() - t0} ms`); assert.doesNotMatch(out, order, evil.slice(0, 20)); assert.ok(out.length <= 4001); }
    const t1 = performance.now(); assert.throws(() => cleanPrompt("<image:x".repeat(4_000_000))); assert.ok(performance.now() - t1 < 100, "32 MB is refused at once");
  });

  test("4. WIND DOWN and Settings Off also stop pictures that already wait; the one being painted finishes", { timeout: 30_000 }, async () => {
    for (const how of ["wind_down", "off", "held"]) {
      const st = { protocol: "normal", enabled: true, held: false }; const { s, gpu } = service({ gpu: fakeGpu({ mode: "hang" }), getProtocol: () => st.protocol, getSettings: () => ({ enabled: st.enabled }), isHeld: () => st.held });
      const a = s.generate({ prompt: "a" }); const b = s.generate({ prompt: "b" }); const c = s.generate({ prompt: "c" }); await until(() => gpu.calls.length === 1, "started");
      if (how === "off") st.enabled = false; else if (how === "held") st.held = true; else st.protocol = "wind_down";
      const call = gpu.calls[0]; fs.writeFileSync(call.args[call.args.indexOf("-o") + 1], PNG); gpu.children[0].exit(0); assert.equal((await a).ok, true, "the running one finishes");
      for (const r of [await b, await c]) assert.deepEqual([r.ok, r.code], [false, how === "off" ? "disabled" : "protocol"], how); assert.deepEqual([gpu.calls.length, s.running, s.queued], [1, 0, 0], how);
    }
  });
  test("4. a switch while the hardware is busy is seen before the program starts", { timeout: 30_000 }, async () => {
    for (const how of ["wind_down", "off"]) {
      const st = { protocol: "normal", enabled: true }; let checks = 0; const { s, gpu, stages } = service({ guardWaitMs: 5000, getProtocol: () => st.protocol, getSettings: () => ({ enabled: st.enabled }), checkHardware: async () => { checks++; if (checks === 3) { if (how === "off") st.enabled = false; else st.protocol = "wind_down"; return { ok: true }; } return { ok: false, reason: "busy" }; } });
      const r = await s.generate({ prompt: "a" }); assert.deepEqual([r.ok, r.code, gpu.calls.length], [false, how === "off" ? "disabled" : "protocol", 0]); assert.deepEqual(stages(), []);
    }
  });

  test("5. a hardware guard that throws or answers nonsense never lets a picture start", { timeout: 30_000 }, async () => {
    for (const checkHardware of [async () => { throw new Error("no reading"); }, () => { throw new Error("sync"); }, async () => null, async () => undefined, async () => ({}), async () => ({ ok: "yes" }), async () => true]) {
      let n = 0; const { s, gpu } = service({ checkHardware: (o) => { n++; return checkHardware(o); } }); const r = await s.generate({ prompt: "a" }); assert.deepEqual([r.ok, r.code, r.retryAfterSec > 0, gpu.calls.length], [false, "hardware_unavailable", true, 0]); assert.ok(n > 1, "tried again first");
    }
    const { s, gpu } = service({ checkHardware: async () => ({ ok: true }), otherHeavy: () => { throw new Error("x"); } }); assert.equal((await s.generate({ prompt: "a" })).code, "hardware_unavailable"); assert.equal(gpu.calls.length, 0);
    let k = 0; const back = service({ checkHardware: async () => { if (++k < 3) throw new Error("not yet"); return { ok: true }; } }); assert.equal((await back.s.generate({ prompt: "a" })).ok, true, "a guard that recovers is believed");
  });

  test("6. a live token stays scrubbed however many others come and go; an inherited one never reaches a child", { timeout: 30_000 }, async () => {
    let n = 0; runners.configureLocalImage({ mint: () => ({ env: { HIVEMIND_IMAGE_TOKEN: `live_${String(n++).padStart(4, "0")}_abcdefghijklmnopqrstuvwxyz` }, revoke() {} }) });
    const old = process.env.HIVEMIND_IMAGE_TOKEN; const oldUrl = process.env.hivemind_image_url;
    try {
      const first = runners.mintRunImageEnv({ workerId: "long" }); const mine = first.env.HIVEMIND_IMAGE_TOKEN; let lastTok = null;
      for (let i = 0; i < 260; i++) { const x = runners.mintRunImageEnv({ workerId: `w${i}` }); lastTok = x.env.HIVEMIND_IMAGE_TOKEN; x.revoke(); }
      assert.doesNotMatch(runners.scrubSecrets(`a ${mine} b`), /live_0000/); assert.ok(runners.secretValues().includes(mine)); assert.ok(runners.secretValues().includes(lastTok), "ended lately"); first.revoke(); assert.doesNotMatch(runners.scrubSecrets(mine), /live_0000/, "its late output too"); assert.ok(runners.secretValues().filter((v) => v.startsWith("live_")).length <= 200, "ended ones are bounded");
      runners.configureLocalImage(null); process.env.HIVEMIND_IMAGE_TOKEN = "inherited_from_an_outer_bee"; process.env.hivemind_image_url = "http://127.0.0.1:1/x"; const dir = tmp("inherit");
      fs.writeFileSync(path.join(dir, "fake.mjs"), `process.stdin.resume(); process.stdout.write(JSON.stringify({ event: "result", result: { conversation_id: "c", status: "SUCCESS", response: JSON.stringify(Object.keys(process.env).filter((k) => /^HIVEMIND_IMAGE_/i.test(k))) } }) + "\\n"); process.exit(0);`);
      const shim = path.join(dir, process.platform === "win32" ? "cli.cmd" : "cli"); fs.writeFileSync(shim, process.platform === "win32" ? `@ECHO off\r\nnode "%~dp0\\fake.mjs" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${path.join(dir, "fake.mjs")}" "$@"\n`); if (process.platform !== "win32") fs.chmodSync(shim, 0o755);
      for (const readOnly of [true, false]) { const r = await runners.startRun({ provider: { id: "gemini", label: "agy", runner: "agy", binPath: shim }, prompt: "x", cwd: dir, stallTimeoutMs: 20_000, readOnly, imageWorkerId: "b" }).promise; assert.equal(r.ok, true, r.error); assert.deepEqual(JSON.parse(r.text), [], `readOnly ${readOnly}`); }
    } finally { runners.configureLocalImage(null); if (old === undefined) delete process.env.HIVEMIND_IMAGE_TOKEN; else process.env.HIVEMIND_IMAGE_TOKEN = old; if (oldUrl === undefined) delete process.env.hivemind_image_url; }
  });

  test("7. a finished run's prose needs a real limit AND a failure; numbers, questions, denials and conditions are nothing", { timeout: 30_000 }, () => {
    const ok = (text) => ({ ok: true, text, steps: [] });
    for (const t of ["Should the road sign say 429 or 430?", "I haven't hit the limit.", "I haven't hit the limit yet, so I can't tell.", "I painted house number 429 but could not add the tree.", "I hit the limit of three colours you set and could not add a fourth.", "If the quota is exceeded the request will fail.", "No quota exceeded errors, nothing failed.", "Here is the poster that says HTTP 429: quota exceeded. Tell me if it failed to load.", "I drew a rate limit icon.", "Did the run fail because the quota was exceeded?"]) assert.equal(imageQuotaEvidence(ok(t)), null, t);
    for (const t of ["I could not paint it: the image quota was exceeded.", "The image tool failed with HTTP 429.", "I was unable to generate the image. The service answered RESOURCE_EXHAUSTED.", "Image generation failed because of the capacity cap. It resets in 4h 21m.", "Sorry, I couldn't make the picture because I hit the image generation limit; try again in 3 hours.", "Generation failed: rate limit exceeded."]) assert.ok(imageQuotaEvidence(ok(t)), t);
    assert.equal(imageQuotaEvidence({ ok: true, text: "", steps: [{ type: "tool", name: "generate_image", isError: true, detail: "bad prompt: a road sign that says 429" }] }), null, "a number in a failed tool call");
  });
  test("7. Gemini's own text quota is not mistaken for the picture tool's", { timeout: 30_000 }, () => {
    assert.equal(isImageToolLimit({ ok: false, error: "429 RESOURCE_EXHAUSTED: resets in 3h", steps: [] }), false); assert.equal(isImageToolLimit({ ok: false, error: "RESOURCE_EXHAUSTED: image quota", steps: [] }), true); assert.equal(isImageToolLimit({ ok: false, error: "exit 1", steps: [{ name: "generate_image", isError: true, text: "quota exceeded" }] }), true); assert.equal(isImageToolLimit({ ok: true, text: "I could not paint it: the quota was exceeded." }), true, "the text model still answered"); assert.equal(isImageToolLimit({ ok: false, error: "ENOENT" }), false);
  });
  test("7. a picture in a folder with spaces, as text, in quotes or as a file link", { timeout: 30_000 }, () => {
    const cwd = tmp("GitHub Projects x"); const f = path.join(cwd, "429.png"); fs.writeFileSync(f, PNG); const own = path.join(cwd, "Mack's red fox (1).png"); fs.writeFileSync(own, PNG); const sinceMs = Date.now() - 500; const url = new URL(`file:///${f.replace(/\\/g, "/").replace(/^\//, "")}`).href; assert.match(url, /%20/);
    for (const t of [`Saved to ${f}.`, `Saved to ${f.replace(/\\/g, "/")}`, `Saved "${f}"`, `Saved \`${f}\``, `[fox](${url})`, `[fox](<file:///${f.replace(/\\/g, "/").replace(/^\//, "")}>)`, `See ${url}, done`, `**${own}**`]) assert.equal(replyHasFreshImage(t, { sinceMs }), true, t);
    assert.equal(replyHasFreshImage("I saved Mack's red fox (1).png for you", { cwd, sinceMs }), true); for (const t of [`Saved to ${path.join(cwd, "430.png")}`, "file://server/share/429.png", "file:////server/share/a b.png", "file:///%5C%5Cserver%5Cshare%5Cx.png", "https://example.com/a.png", "file:///%E0%A4%A.png"]) assert.equal(replyHasFreshImage(t, { cwd: tmp("none"), sinceMs: 0 }), false, t);
    const t0 = performance.now(); replyHasFreshImage("a b c d.png ".repeat(50_000), { cwd, sinceMs: Date.now() + H }); assert.ok(performance.now() - t0 < 1500);
  });
  test("7. a success ends the cooldown, counts once per run, and an older run's success ends nothing", { timeout: 30_000 }, () => {
    const x = cooldowns(); x.note({ ok: false, error: "image quota exceeded, resets in 4h" }, { runId: "r0" }); assert.equal(x.c.isCooling(), true);
    assert.equal(x.note({ ok: true }, { imageProduced: true, runId: "older", startedAt: T0 - 60_000 }), "image"); assert.equal(x.c.isCooling(), true, "it started before the limit was hit");
    x.go(60_000); assert.equal(x.note({ ok: true }, { imageProduced: true, runId: "r1", startedAt: x.t }), "image"); let n = x.nano(); assert.deepEqual([n.status, n.resetsAt, n.estimated, n.lastError], ["ready", null, false, ""]); const saved = x.store.state.toolCooldowns.nano_banana; assert.deepEqual([saved.resetsAt, saved.estimated, saved.lastError], [0, false, ""]);
    const count = x.nano().imagesObserved; assert.equal(x.note({ ok: true }, { imageProduced: true, runId: "r1" }), null, "the same run again"); assert.equal(x.nano().imagesObserved, count); x.note({ ok: true }, { imageProduced: true, runId: "r2" }); assert.equal(x.nano().imagesObserved, count + 1); assert.equal(x.note({ ok: false, error: "image quota exceeded" }, { runId: "r3" }), "cooldown", "armed again");
  });
  test("7. saved values are clamped and an old observation window is dropped", { timeout: 30_000 }, () => {
    const far = cooldowns({ kv: { nano_banana: { resetsAt: T0 + 90 * 24 * H, updatedAt: T0 } } }); assert.equal(far.nano().resetsAt, T0 + 24 * H); assert.equal(far.store.state.toolCooldowns.nano_banana.resetsAt, T0 + 24 * H);
    assert.equal(cooldowns({ kv: { nano_banana: { windowStartedAt: T0 - 6 * H, imagesObserved: 9 } } }).nano().imagesObserved, 0); assert.equal(cooldowns({ kv: { nano_banana: { windowStartedAt: T0 + 6 * H, imagesObserved: 9 } } }).nano().imagesObserved, 0, "from the future"); assert.equal(cooldowns({ kv: { nano_banana: { windowStartedAt: T0 - H, imagesObserved: 9 } } }).nano().imagesObserved, 9);
    const x = cooldowns(); x.note({ ok: true }, { imageProduced: true, runId: "a" }); assert.equal(x.nano().imagesObserved, 1); const e = x.events; x.go(5 * H + 1); assert.equal(x.nano().imagesObserved, 0); assert.equal(x.events, e + 1, "the page is told"); assert.equal(x.timers.size, 0);
  });

  test("8. chat: a saved default that is gone never turns into a paid key by itself", { timeout: 30_000 }, () => {
    const seat = (id, o = {}) => ({ id, label: id, available: true, enabled: true, prio: "normal", tier: "flagship", runner: "agy", capabilities: ["code"], ...o }); const ask = (o) => resolveCapabilityRoute({ text: "generate an image of a fox", providers: {}, keys: { openai: true }, ...o }); const settings = (id) => ({ capabilityDefaults: { image_gen: id } });
    for (const id of ["local_image", "gemini", "gemini_image"]) { const r = ask({ settings: settings(id) }); assert.equal(r.action, "pick", id); assert.deepEqual(r.options.map((o) => o.id), ["openai_image"]); assert.match(r.prompt, /not available right now/); assert.equal(r.saveOverridePrompt, false); }
    assert.match(ask({ settings: settings("local_image") }).prompt, /Local GPU/); assert.equal(ask({ settings: settings("openai_image") }).optionId, "openai_image", "the user's own paid default"); assert.equal(ask({}).optionId, "openai_image", "the only generator there is"); assert.equal(ask({ settings: settings("local_image"), providers: { gemini: seat("gemini") }, keys: {} }).optionId, "gemini", "a sign-in costs nothing extra");
  });

  test("9. a picture for this PC names the seat it goes to and why, also when only Gemini is free", { timeout: 30_000 }, () => {
    const seat = (id, o = {}) => ({ id, label: id, available: true, enabled: true, prio: "normal", tier: "flagship", runner: "agy", capabilities: ["code"], ...o }); const go = (codex) => pickForTask("image_gen", { providers: { gemini: seat("gemini", { quotaGroup: "g" }), codex: seat("codex", { runner: "codex", quotaGroup: "c", ...codex }) }, order: ["codex", "gemini"], priorities: {}, usage: {}, protocol: "normal", localImageReady: true, nanoBananaCoolingDown: true });
    assert.equal(go({}).providerId, "codex"); for (const no of [{ prio: "save" }, { weeklyPct: 100, fiveHPct: 100 }]) { const r = go(no); assert.equal(r.providerId, "gemini"); assert.match(r.reason, /local GPU image generator \(Nano Banana is cooling down/); }
  });
  test("9. Direct chat with a local model gets no tool commands it cannot run", { timeout: 30_000 }, async () => {
    const src = fs.readFileSync(path.join(REPO, "server", "orchestrator.mjs"), "utf8"); assert.match(src, /runHint: \{ providerId: provider\.id, runner: provider\.runner, /);
  });

  test("9. CLI: ports, reference totals, answer size and atomic writes", { timeout: 30_000 }, async () => {
    const cwd = tmp("cli9"); const env = (port) => ({ HIVEMIND_IMAGE_URL: `http://127.0.0.1:${port}/api/tools/local-image`, HIVEMIND_IMAGE_TOKEN: "t".repeat(43) }); const opts = (...a) => parseCliArgs(["--prompt", "a", "--output", "out.png", ...a]);
    for (const port of ["0", "65536", "99999999"]) await assert.rejects(runImageCli(opts(), { cwd, env: env(port), post: () => assert.fail("never sent") }), /HIVEMIND_IMAGE_URL/, port);
    for (const n of ["a", "b", "c"]) { const fd = fs.openSync(path.join(cwd, `${n}.png`), "w"); fs.ftruncateSync(fd, 11 * 1024 * 1024); fs.closeSync(fd); } await assert.rejects(runImageCli(opts("--ref", "a.png", "--ref", "b.png", "--ref", "c.png"), { cwd, env: env(1), post: () => assert.fail("never sent") }), /30 MB/);
    const good = async () => ({ status: 200, json: { ok: true, base64: PNG.toString("base64"), width: 1, height: 1 } }); fs.writeFileSync(path.join(cwd, "out.png"), "old"); await runImageCli(opts(), { cwd, env: env(1), post: good }); assert.deepEqual(fs.readFileSync(path.join(cwd, "out.png")), PNG);
    fs.mkdirSync(path.join(cwd, "dir.png")); fs.writeFileSync(path.join(cwd, "dir.png", "x"), "x"); await assert.rejects(runImageCli(parseCliArgs(["--prompt", "a", "--output", "dir.png"]), { cwd, env: env(1), post: good })); assert.deepEqual(fs.readdirSync(cwd).sort(), ["a.png", "b.png", "c.png", "dir.png", "out.png"], "no temp file is left");
    const srv = http.createServer((q, a) => { q.resume(); a.writeHead(200); const t = setInterval(() => a.write(Buffer.alloc(64 * 1024, 120)), 1); a.on("close", () => clearInterval(t)); }); await new Promise((r) => srv.listen(0, "127.0.0.1", r)); closers.push(() => { srv.closeAllConnections(); srv.close(); }); await assert.rejects(postJson(`http://127.0.0.1:${srv.address().port}/x`, {}, {}, { maxBytes: 300_000 }), /too large/);
    await assert.rejects(postJson("http://127.0.0.1:99999/x", {}, {}, { timeoutMs: 60_000 })); // throws at once, and leaves no 45-minute timer behind
  });
  test("9. CLI: an open but silent stdin does not hang it", { timeout: 30_000 }, async () => {
    const env = { ...process.env, HIVEMIND_IMAGE_URL: "http://127.0.0.1:1/api/tools/local-image", HIVEMIND_IMAGE_TOKEN: "t".repeat(43) }; const t0 = Date.now();
    const code = await new Promise((resolve, reject) => { const c = spawn(process.execPath, [path.join(REPO, "server", "local_image_cli.mjs"), "--output", "x.png"], { cwd: tmp("stdin"), env, windowsHide: true, stdio: ["pipe", "ignore", "pipe"] }); let err = ""; c.stderr.on("data", (d) => { err += d; }); const t = setTimeout(() => { c.kill(); reject(new Error("it hung")); }, 20_000); c.on("exit", (x) => { clearTimeout(t); resolve([x, err]); }); });
    assert.equal(code[0], 1); assert.match(code[1], /a prompt is required/); assert.ok(Date.now() - t0 < 15_000);
  });

  test("9. Settings panel: one save at a time, and a failed status refresh does not undo a saved switch", { timeout: 30_000 }, async () => {
    const els = {}; const c = { isConnected: true, innerHTML: "", querySelector: (s) => (els[s] ||= { value: "", checked: true, dataset: {} }), querySelectorAll: () => [] }; const log = []; const toasts = []; let open = 0; let peak = 0; let failStatus = false; let failSave = false; let server = { enabled: true, steps: 4, width: null, height: null };
    const api = async (p, body) => { if (p === "/api/settings") { open++; peak = Math.max(peak, open); await sleep(10); open--; if (failSave || body.localImage.steps === 66) throw new Error("disk full"); server = { ...server, ...body.localImage }; log.push(body.localImage); return { localImage: { ...server } }; } if (p === "/api/local-image/status") { if (failStatus) throw new Error("status down"); return { enabled: server.enabled, ready: true, state: "ready" }; } return { nano_banana: { status: "ready" } }; };
    mountLocalImagePanel(c, { api, toast: (m) => toasts.push(m), esc: String, settings: { localImage: { ...server } } }); await sleep(5); const sw = els["[data-li-enabled]"]; const steps = els["[data-li-steps]"]; const size = els["[data-li-size]"];
    failStatus = true; sw.checked = false; sw.onchange({ target: sw }); await until(() => log.length === 1, "saved"); await sleep(20); assert.equal(sw.checked, false, "it was saved, so it stays"); failStatus = false;
    steps.value = "9"; steps.onchange({ target: steps }); size.value = "512x512"; size.onchange({ target: size }); await until(() => log.length === 3, "both saved"); assert.equal(peak, 1); await sleep(10);
    failSave = true; steps.value = "77"; steps.onchange({ target: steps }); size.value = ""; size.onchange({ target: size }); await sleep(60); assert.equal(steps.value, 9, "back to the last saved number, not the one from when the page opened"); assert.equal(size.value, "512x512"); assert.ok(toasts.includes("disk full"));
    failSave = false; steps.value = "66"; steps.onchange({ target: steps }); steps.value = "12"; steps.onchange({ target: steps }); await sleep(60); assert.deepEqual([Number(steps.value), server.steps], [12, 12], "a refused older change does not undo the newer one");
  });
  test("9. every pill has a spoken name with its state", { timeout: 30_000 }, () => {
    class El { constructor(tag) { this.tag = tag; this.kids = []; this.dataset = {}; this.attrs = {}; this.className = ""; this.textContent = ""; } get ownerDocument() { return { createElement: (t) => new El(t) }; } append(...k) { this.kids.push(...k); } replaceChildren(...k) { this.kids = k; } setAttribute(k, v) { this.attrs[k] = v; } getAttribute(k) { return this.attrs[k] ?? null; } addEventListener() {} querySelector(s) { for (const k of this.kids) { if (`.${k.className}` === s) return k; const d = k.querySelector?.(s); if (d) return d; } return null; } }
    let now = T0; const el = new El("div"); const t = mountCooldownStrip({ el, api: async () => null, now: () => now }); const [nano, local] = el.kids;
    t.update({ at: 1, nano_banana: { status: "cooling_down", resetsAt: T0 + 2 * H }, local_image: { status: "busy", queueLength: 2 } }); assert.equal(nano.attrs["aria-label"], "Nano Banana: Cooling · 2h 00m"); assert.equal(nano.attrs.role, "group"); assert.equal(local.attrs["aria-label"], "Local GPU: Busy (2 queued)");
    now += H; t.render(); assert.equal(nano.attrs["aria-label"], "Nano Banana: Cooling · 1h 00m"); t.update({ at: 2, nano_banana: { status: "ready" }, local_image: { status: "ready" } }); assert.equal(local.attrs["aria-label"], "Local GPU: Ready · ∞"); t.destroy();
  });
});

describe("10. council audit on the whole server", { timeout: 120_000 }, () => {
  let demo; let gpu; let dir; const paid = []; let seatHook = null; let killHook = null; const hw = { impl: null }; const token = () => demo.app.accessToken; const P = "/api/tools/local-image";
  const call = async (p, body, { headers = { "x-hivemind-token": token() } } = {}) => { const r = await fetch(`${demo.url}${p}`, { method: body === undefined ? "GET" : "POST", headers: { ...headers, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }); return { status: r.status, body: await r.json().catch(() => null) }; };
  const concept = (backend) => call("/api/v2/wizard/concept", { typeId: "game_dev", slotId: "gameplay", answers: { title: "Sky Forge" }, ...(backend ? { backend } : {}) });
  before(async () => {
    gpu = fakeGpu(); dir = fakeInstall(); const startRun = () => ({ runId: `q${++seq}`, pid: null, promise: Promise.resolve({ code: 0, steps: [], text: "", ok: true, ...(seatHook ? seatHook() : {}) }) });
    demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app"] }, serverOptions: { requireAuth: true, capabilityEnv: { OPENAI_API_KEY: "sk-test-not-real" }, imageFetch: async (u) => { paid.push(String(u)); return new Response(JSON.stringify({ data: [{ b64_json: PNG.toString("base64") }] }), { status: 200 }); }, runners: { ...runners, startRun, killAll: () => (killHook ? killHook() : runners.killAll()) }, localImageOptions: { spawnImpl: gpu.spawnImpl, killTree: gpu.killTree, guardWaitMs: 30, guardRetryMs: 5, checkHardware: async (o) => (hw.impl ? hw.impl(o) : { ok: true }) } } });
    demo.app.store.setPriority({ id: "gemini", prio: "normal" }); demo.app.orchestrator.launchStaggerMs = 0; fs.mkdirSync(path.join(demo.dataDir, "attachments"), { recursive: true }); assert.equal((await call("/api/local-image/dir", { path: dir })).status, 200);
  });
  after(async () => { await demo?.close(); });

  /** POST whose body stops half way; finish() sends the rest. */
  const slowPost = (tok) => { const body = JSON.stringify({ prompt: "a red fox" }); const u = new URL(demo.url); let req; const answer = new Promise((resolve) => { req = http.request({ host: "127.0.0.1", port: u.port, path: P, method: "POST", headers: { "x-hivemind-local-image-token": tok, "content-type": "application/json", "content-length": body.length } }, (r) => { r.resume(); resolve(r.statusCode); }); req.on("error", () => resolve("gone")); }); req.write(body.slice(0, 5)); return { answer, finish: () => req.end(body.slice(5)), drop: () => req.destroy() }; };
  /** Wait until the server has checked the token of the next request. */
  const checked = async (fn) => { const li = demo.app.localImage; const real = li.authenticate; let n = 0; li.authenticate = (x) => { n++; return real(x); }; try { const r = fn(); await until(() => n > 0, "the first check"); return r; } finally { li.authenticate = real; } };
  test("a token revoked while its request body still arrives: 401 and nothing starts", { timeout: 30_000 }, async () => {
    const n = gpu.calls.length; const t = demo.app.localImage.mintToken({ workerId: "bee-r" }); const s = await checked(() => slowPost(t.token)); t.revoke(); s.finish(); assert.equal(await s.answer, 401);
    const t2 = demo.app.localImage.mintToken({ workerId: "bee-s", ttlMs: 150 }); const s2 = await checked(() => slowPost(t2.token)); await sleep(200); s2.finish(); assert.equal(await s2.answer, 401, "expired meanwhile");
    const t3 = demo.app.localImage.mintToken({ workerId: "bee-t" }); const s3 = await checked(() => slowPost(t3.token)); s3.drop(); assert.equal(await s3.answer, "gone"); await sleep(50); assert.deepEqual([gpu.calls.length, demo.app.localImage.running, demo.app.localImage.queued], [n, 0, 0]);
    const t4 = demo.app.localImage.mintToken({ workerId: "bee-u" }); const s4 = await checked(() => slowPost(t4.token)); s4.finish(); assert.equal(await s4.answer, 200, "a slow body alone is fine"); t3.revoke(); t4.revoke();
  });
  test("a prompt that is too long or no text is refused", { timeout: 30_000 }, async () => {
    const t = demo.app.localImage.mintToken({ workerId: "bee-p" }); const headers = { "x-hivemind-local-image-token": t.token }; const n = gpu.calls.length; assert.equal((await call(P, { prompt: "<image:".repeat(400_000) }, { headers })).status, 413); assert.equal((await call(P, { prompt: { a: 1 } }, { headers })).status, 400); assert.equal(gpu.calls.length, n); t.revoke();
  });
  test("END NOW admits nothing until it is over, even when the protocol is switched meanwhile", { timeout: 30_000 }, async () => {
    let free; killHook = () => new Promise((r) => { free = () => r([]); }); const n = gpu.calls.length; const p = demo.app.endNow("test");
    try { demo.app.store.setProtocol("normal"); const r = await demo.app.localImage.generate({ prompt: "a" }); assert.deepEqual([r.ok, r.code, gpu.calls.length], [false, "protocol", n]); assert.match(r.error, /END NOW/); } finally { free(); await p; killHook = null; }
    assert.equal(demo.app.store.getProtocol(), "end_now"); demo.app.store.setProtocol("normal"); assert.equal((await demo.app.localImage.generate({ prompt: "a" })).ok, true, "and afterwards it works again");
  });
  test("the header pill follows the Settings switch at once", { timeout: 30_000 }, async () => {
    const ctl = new AbortController(); const r = await fetch(`${demo.url}/api/events?token=${token()}`, { signal: ctl.signal }); const rd = r.body.getReader(); let s = ""; const read = async (re) => { while (!re.test(s)) s += Buffer.from((await rd.read()).value).toString("utf8"); }; await read(/event: tool_cooldowns\n/); s = "";
    await call("/api/settings", { localImage: { enabled: false } }); await read(/event: tool_cooldowns\ndata: [^\n]*"enabled":false/); s = ""; await call("/api/settings", { localImage: { enabled: true } }); await read(/event: tool_cooldowns\ndata: [^\n]*"enabled":true/); ctl.abort();
  });
  test("Guided Creator: nothing free works -> it stops and asks; the paid API is called only by name", { timeout: 30_000 }, async () => {
    await call("/api/tool-cooldowns/reset", { tool: "nano_banana", action: "mark" }); paid.length = 0;
    hw.impl = async () => ({ ok: false, reason: "a game is running" }); let r = await concept(); assert.deepEqual([r.status, r.body.code, paid.length], [409, "paid_confirm", 0]); assert.match(r.body.error, /Local GPU.*a game is running/); assert.match(r.body.error, /billed/i);
    hw.impl = async () => { throw new Error("no reading"); }; r = await concept(); assert.deepEqual([r.status, paid.length], [409, 0]); hw.impl = null;
    await call("/api/tool-cooldowns/reset", { tool: "nano_banana", action: "clear" }); await call("/api/settings", { localImage: { enabled: false } }); seatHook = () => ({ ok: false, error: "seat down" }); r = await concept(); assert.deepEqual([r.status, r.body.code, paid.length], [409, "paid_confirm", 0], "a failed sign-in does not pay either"); assert.match(r.body.error, /seat down/);
    await call("/api/tool-cooldowns/reset", { tool: "nano_banana", action: "mark" }); r = await concept(); assert.deepEqual([r.status, r.body.code, paid.length], [409, "paid_confirm", 0], "cooling, and only a key left");
    r = await concept("openai_image"); assert.deepEqual([r.status, r.body.backend, paid.length], [200, "openai_image", 1], "the user's own choice"); seatHook = null; await call("/api/tool-cooldowns/reset", { tool: "nano_banana", action: "clear" }); await call("/api/settings", { localImage: { enabled: true } });
  });
  test("chat: a saved Local GPU default that is switched off asks first; no paid call", { timeout: 30_000 }, async () => {
    demo.app.store.setPriority({ id: "gemini", prio: "save" }); await call("/api/settings", { localImage: { enabled: false }, capabilityDefaults: { image_gen: "local_image" } }); paid.length = 0; const tid = demo.app.store.addThread({ title: "Pictures", projectId: demo.projectId }).id; const r = await call(`/api/threads/${tid}/message`, { text: "generate an image of a red fox" }); assert.equal(r.body.needsChoice, true, JSON.stringify(r.body)); await sleep(50); assert.equal(paid.length, 0);
    demo.app.store.setPriority({ id: "gemini", prio: "normal" }); await call("/api/settings", { localImage: { enabled: true }, capabilityDefaults: {} });
  });
  test("an image run that fails on Gemini's text quota rests the text quota; one that names the image tool does not", { timeout: 30_000 }, async () => {
    const orch = demo.app.orchestrator; const run = () => orch.runProvider({ provider: { id: "gemini", label: "Gemini", runner: "agy", binPath: "demo", quotaGroup: "agy-gemini" }, prompt: "x", cwd: demo.projectDir, role: "worker", workerId: `w-${++seq}`, threadId: demo.threadId, task: "t", readOnly: false, imageRun: true, noteQuota: true }); const noted = []; const real = orch.noteQuotaExhausted; orch.noteQuotaExhausted = (id) => noted.push(id);
    try { seatHook = () => ({ ok: false, error: "RESOURCE_EXHAUSTED: image quota, resets in 3h" }); await run(); assert.deepEqual([noted, demo.app.toolCooldowns.isCooling()], [[], true]); seatHook = () => ({ ok: false, error: "429 RESOURCE_EXHAUSTED resets in 3h" }); await run(); assert.deepEqual(noted, ["gemini"]); } finally { orch.noteQuotaExhausted = real; seatHook = null; await call("/api/tool-cooldowns/reset", { tool: "nano_banana", action: "clear" }); }
  });
});
