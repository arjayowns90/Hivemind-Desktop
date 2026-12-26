// v2.11.0: FFmpeg reel, frames, resize, draft voice (MED-07) and the browser handoff (MED-08). Every FFmpeg here is a stand-in.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { OUTPUT_MAX_BYTES, buildReelArgs, buildResizeArgs, createMediaFfmpeg, parseMediaInfo } from "../server/media_ffmpeg.mjs";
import { createMediaStudio, DRAFT_VOICES } from "../server/media_studio.mjs";
import { StateStore } from "../server/state_store.mjs";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom", "latin1"), Buffer.alloc(200, 7)]); const WAV = Buffer.concat([Buffer.from("RIFF\0\0\0\0WAVEfmt ", "latin1"), Buffer.alloc(80)]);
const INFO = "Input #0, mov\n  Duration: 00:00:04.50, start: 0.0\n  Stream #0:0: Video: h264, yuv420p, 1280x720 [SAR 1:1], 24 fps\n  Stream #0:1: Audio: aac, 48000 Hz\nAt least one output file must be specified\n";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v2110-ff-")); const closers = []; let seq = 0;
after(async () => { for (const c of closers) { try { await c(); } catch { /* closed */ } } fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
const until = async (fn, what) => { const t = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > 8000) throw new Error(`never happened: ${what}`); await new Promise((r) => setTimeout(r, 5)); } };
const code = async (p) => { try { await p; return "ok"; } catch (e) { return e.code || e.message; } };

/** mode: "ok" writes the file; "hang" waits for the kill; "silent" keeps repeating the same progress; "fail" ends with an error */
function fakeFf({ mode = "ok", x264 = true, out = MP4, info = INFO } = {}) {
  const f = { calls: [], kills: 0, mode };
  f.spawnImpl = (file, args, opts) => {
    const c = new EventEmitter(); c.pid = 990_000 + f.calls.length; c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); f.calls.push({ file, args, opts }); let over = false; let beat = null;
    const end = (n) => { if (over) return; over = true; clearInterval(beat); c.emit("exit", n); c.emit("close", n); }; c.kill = () => { f.kills++; setImmediate(() => end(null)); return true; };
    setImmediate(() => {
      if (args.includes("-encoders")) { c.stdout.emit("data", x264 ? " V....D libx264  H.264\n" : " V....D mpeg4\n"); return end(0); } if (args.includes("-version")) { c.stdout.emit("data", "ffmpeg version 9.9-test Copyright"); return end(0); }
      const target = args.at(-1); if (args.at(-2) === "-i" && f.holdInfo) return; if (args.at(-2) === "-i") { c.stderr.emit("data", info); return end(1); }
      if (f.mode === "hang") return; if (f.mode === "silent") { beat = setInterval(() => c.stdout.emit("data", "out_time_us=0\nprogress=continue\n"), 5); return; } if (f.mode === "fail") { c.stderr.emit("data", `Error opening ${target}: bad data\n`); return end(1); }
      c.stdout.emit("data", "out_time_us=2000000\n"); fs.writeFileSync(target, args.includes("image2") ? PNG : out); end(0);
    });
    return c;
  };
  return f;
}
const tool = (f, o = {}) => createMediaFfmpeg({ find: () => path.join(root, "ffmpeg.exe"), spawnImpl: f.spawnImpl, ...o });
const tmpOut = (ext = "mp4") => path.join(root, `out${++seq}.${ext}`); const clip = { path: "a.mp4", start: 1, duration: 2, hasAudio: true };
const reel = async (t, tmp, clips = [clip]) => t.reel({ clips, tracks: [], width: 1920, height: 1080, fps: 30, tmp });

describe("FFmpeg", () => {
  test("arguments: a list, CPU H.264, no network, a silent track where a clip has none, voices at their time", () => {
    const { args, totalSec } = buildReelArgs({ clips: [clip, { path: "x&calc.png", still: true, duration: 3, hasAudio: false }], tracks: [{ path: "v.wav", volume: 0.5, startSec: 2 }], width: 1081, height: 1920, fps: 24, out: "o.mp4" }); const s = args.join(" ");
    assert.equal(totalSec, 5); assert.ok(args.includes("libx264") && args.includes("x&calc.png") && args.at(-1) === "o.mp4"); for (const w of ["anullsrc", "adelay=2000|2000", "volume=0.5", "concat=n=2", "-progress pipe:1"]) assert.ok(s.includes(w), w);
    for (const g of ["nvenc", "amf", "qsv", "vaapi", "cuda", "http"]) assert.ok(!s.includes(g), g); assert.ok(args.filter((x) => x === "-protocol_whitelist").length >= 3); assert.match(s, /scale=1082:1920/);
    assert.match(buildResizeArgs({ file: "a.mp4", width: 640, height: 360, out: "b.mp4" }).join(" "), /lanczos/); assert.deepEqual(parseMediaInfo(INFO), { durationSec: 4.5, width: 1280, height: 720, fps: 24, hasVideo: true, hasAudio: true });
  });
  test("one job at a time, no shell, checked result", async () => {
    const f = fakeFf(); const t = tool(f); const o = tmpOut(); const a = reel(t, o); assert.equal(await code(reel(t, tmpOut())), "busy"); const r = await a; assert.deepEqual([r.bytes, r.info.durationSec, t.active()], [MP4.length, 4.5, 0]); assert.ok(f.calls.every((c) => c.opts.shell !== true && c.opts.windowsHide === true && Array.isArray(c.args)));
  });
  test("a stop, a stall and an error each end FFmpeg, remove the half file and free the slot", async () => {
    for (const [mode, want] of [["hang", "stopped"], ["silent", "stalled"], ["fail", "failed"]]) { const f = fakeFf({ mode }); const t = tool(f, { stallMs: 60 }); const o = tmpOut(); fs.writeFileSync(o, "half"); const p = code(reel(t, o)); if (mode === "hang") { await until(() => f.calls.some((c) => c.args.at(-1) === o), "started"); await t.stopAll(); } assert.equal(await p, want, mode); assert.deepEqual([fs.existsSync(o), t.active()], [false, 0], mode); if (mode !== "fail") assert.ok(f.kills >= 1, mode); }
  });
  test("an output has a largest size: FFmpeg is told, its progress is watched and the file is measured", async () => {
    assert.ok(buildReelArgs({ clips: [clip], tracks: [], width: 640, height: 360, fps: 24, out: "o.mp4" }).args.join(" ").includes(`-fs ${OUTPUT_MAX_BYTES}`)); assert.ok(buildResizeArgs({ file: "a.mp4", width: 640, height: 360, out: "b.mp4" }).includes("-fs")); const o = tmpOut(); assert.equal(await code(reel(tool(fakeFf(), { outputMax: 100 }), o)), "too_large"); assert.equal(fs.existsSync(o), false);
  });
  test("a missing, broken or too small FFmpeg says so; tests never search this PC", async () => {
    assert.equal((await tool(fakeFf({ x264: false })).probe()).code, "no_libx264"); assert.equal((await tool(fakeFf(), { find: () => null }).probe()).code, "ffmpeg_missing"); assert.equal((await createMediaFfmpeg().probe()).code, "ffmpeg_missing");
    assert.equal(await code(reel(tool(fakeFf()), tmpOut(), [])), "bad_reel"); assert.equal(await code(reel(tool(fakeFf({ info: "Invalid data" })), tmpOut())), "unreadable");
    const e = await reel(tool(fakeFf({ mode: "fail" })), path.join(root, "private folder", "x.mp4")).catch((x) => x.message); assert.ok(!e.includes("private folder"), "no folder names in messages");
  });
});

function studio(f = fakeFf(), { voice = null, protocol = () => "normal" } = {}) {
  const dataDir = path.join(root, `d${++seq}`); fs.mkdirSync(dataDir); const proj = path.join(root, `p${seq}`); fs.mkdirSync(proj); const store = new StateStore({ dataDir, storage: "json", swarmStatePath: path.join(dataDir, "s.json") }); const pid = store.addProject({ name: "Demo", path: proj }).id; const opened = [];
  const o = { heavyWorkers: new Set(), heavyActive: () => 0 }; const m = createMediaStudio({ store, dataDir, homeDir: proj, keystore: { getBlob: async () => null }, orchestrator: () => o, listRuns: () => [], checkHardware: async () => ({ ok: true }), getProtocol: protocol, voice: () => voice, openFolder: async (d) => { opened.push(d); return { ok: true }; }, ffmpegOptions: { find: () => path.join(root, "ffmpeg.exe"), spawnImpl: f.spawnImpl } });
  closers.push(async () => { await m.close(); await store.close?.(); }); const board = m.lib.boards.create({ projectId: pid }); return { m, pid, store, dataDir, opened, board, shot: (x = {}) => m.lib.shots.create({ projectId: pid, boardId: board.id, shot: { title: "S", action: "A fox", ...x } }), file: async (buf, name) => { const p = path.join(root, `${++seq}-${name}`); fs.writeFileSync(p, buf); return m.lib.assets.importPickedFile({ projectId: pid, path: p }); } };
}
describe("reel, frames and voice in the studio", () => {
  test("a reel uses the chosen takes in order and becomes a render; a frame becomes a reference", async () => {
    const f = fakeFf(); const s = studio(f); assert.equal(await code(s.m.startReel({ projectId: s.pid, boardId: s.board.id })), "no_takes"); const a = await s.file(MP4, "a.mp4"); const img = await s.file(PNG, "b.png"); const one = s.shot({ trimStart: 1, trimEnd: 3 }); s.m.lib.shots.addTake(one.id, a.id); s.m.lib.shots.addTake(s.shot({ durationSec: 4 }).id, img.id); s.shot();
    const r = await s.m.startReel({ projectId: s.pid, boardId: s.board.id, aspect: "9:16" }); assert.equal(s.m.activeCount(), 1); await until(() => s.m.lib.runs.get(r.id).status === "done", "reel"); const out = s.m.lib.assets.get(s.m.lib.runs.get(r.id).assetIds[0]); assert.deepEqual([out.group, out.type, out.name], ["render", "video", "Reel 9x16.mp4"]);
    const args = f.calls.find((c) => c.args.includes("-filter_complex")).args.join(" "); assert.match(args, /-ss 1 -t 2 /); assert.match(args, /-loop 1 -t 4 /); const fr = await s.m.grabFrame({ projectId: s.pid, assetId: a.id, at: 1.5 }); assert.deepEqual([fr.group, fr.mime], ["ref", "image/png"]);
    assert.equal(await code(s.m.startResize({ projectId: s.pid, assetId: a.id, width: 5, height: 5 })), "bad_size"); const z = await s.m.startResize({ projectId: s.pid, assetId: a.id, width: 640, height: 360 }); await until(() => s.m.lib.runs.get(z.id).status === "done", "resize"); assert.ok(!/upscal/i.test(JSON.stringify(s.m.lib.runs.get(z.id)))); assert.deepEqual(fs.readdirSync(s.m.lib.stagingDir), []);
  });
  test("END NOW during the preparation of an export: nothing is made, and the slot is free again", async () => {
    const f = fakeFf(); const s = studio(f); const a = await s.file(MP4, "a.mp4"); s.m.lib.shots.addTake(s.shot().id, a.id); f.mode = "hang"; f.holdInfo = true; const p = code(s.m.startReel({ projectId: s.pid, boardId: s.board.id })); assert.equal(s.m.activeCount(), 1, "on the books at once"); assert.equal(await code(s.m.startReel({ projectId: s.pid, boardId: s.board.id })), "busy"); await s.m.stopAll("end_now"); assert.equal(await p, "stopped"); await until(() => s.m.activeCount() === 0, "free"); assert.deepEqual([f.calls.some((c) => c.args.includes("-filter_complex")), fs.readdirSync(s.m.lib.stagingDir)], [false, []]); f.mode = "ok"; f.holdInfo = false; assert.equal(await code(s.m.startReel({ projectId: s.pid, boardId: s.board.id })), "ok");
  });
  test("a result that cannot join the library leaves no file behind", async () => { const f = fakeFf({ out: Buffer.from("not a movie at all, just words") }); const s = studio(f); const a = await s.file(MP4, "a.mp4"); s.m.lib.shots.addTake(s.shot().id, a.id); const r = await s.m.startReel({ projectId: s.pid, boardId: s.board.id }); await until(() => s.m.lib.runs.get(r.id).status === "failed", "failed"); await until(() => s.m.activeCount() === 0, "free"); assert.deepEqual(fs.readdirSync(s.m.lib.stagingDir), []); });
  test("a relative or network path to FFmpeg is refused before it is saved", async () => { const s = studio(); for (const p of ["ffmpeg.exe", "tools\\ffmpeg.exe", "\\\\server\\share\\ffmpeg.exe", "//server/share/ffmpeg.exe"]) { assert.notEqual(await code(s.m.setFfmpegPath(p)), "ok", p); assert.equal((await s.m.connections()).ffmpeg.savedPath, "", p); } });
  test("END NOW stops an export and nothing new starts", async () => { let p = "normal"; const f = fakeFf(); const s = studio(f, { protocol: () => p }); const a = await s.file(MP4, "a.mp4"); s.m.lib.shots.addTake(s.shot().id, a.id); f.mode = "hang"; const r = await s.m.startReel({ projectId: s.pid, boardId: s.board.id }); p = "end_now"; await s.m.stopAll("end_now"); await until(() => s.m.lib.runs.get(r.id).status === "stopped", "stopped"); assert.equal(s.m.activeCount(), 0); assert.equal(await code(s.m.startReel({ projectId: s.pid, boardId: s.board.id })), "held_back"); });
  test("draft voice: only the voice the user picked, never the paid one, never a silent switch", async () => {
    const asked = []; let answer = null; const v = { tts: async (b) => { asked.push(b.engine); return { audio: WAV, mime: "audio/wav", engine: answer || b.engine }; }, modelStatus: () => ({ ready: { piper: true } }) }; const s = studio(fakeFf(), { voice: v }); const sh = s.shot({ dialogue: "Hello there" });
    assert.deepEqual(Object.keys(DRAFT_VOICES), ["kokoro", "piper", "edge"]); for (const bad of ["openai", "gpt", undefined, "toString"]) assert.equal(await code(s.m.draftVoice({ projectId: s.pid, shotId: sh.id, engine: bad })), "bad_voice"); assert.deepEqual(asked, []);
    const r = await s.m.draftVoice({ projectId: s.pid, shotId: sh.id, engine: "piper" }); assert.equal(r.shot.voiceId, r.asset.id); answer = "openai"; assert.equal(await code(s.m.draftVoice({ projectId: s.pid, shotId: sh.id, engine: "edge" })), "wrong_voice"); assert.deepEqual(asked, ["piper", "edge"]);
    const c = await s.m.connections(); assert.deepEqual(c.voices.map((x) => x.id), ["piper", "edge"], "a voice that is not downloaded is hidden"); assert.deepEqual(c.voices.map((x) => x.offline), [true, false]); assert.match(c.voices[1].label, /online/);
  });
});
describe("browser handoff", () => {
  test("only this shot's frames, a plain prompt and the public start page", async () => {
    const s = studio(); const a = await s.file(PNG, "start.png"); const b = await s.file(PNG, "other.png"); const sh = s.shot({ startFrameId: a.id }); const h = s.m.handoff({ projectId: s.pid, shotId: sh.id, site: "kling" }); assert.deepEqual([h.files, new URL(h.url).protocol], [["01_image.png"], "https:"]); assert.match(h.prompt, /A fox/); assert.ok(!JSON.stringify(h).includes(b.id) && !JSON.stringify(h).includes(root.split(path.sep).at(-1)));
    await s.m.openHandoff(h.handoffId); assert.deepEqual(fs.readdirSync(s.opened[0]), ["01_image.png"]); assert.equal(path.dirname(s.opened[0]), s.m.lib.stagingDir); assert.equal(await code(s.m.openHandoff("../../x")), "gone"); assert.equal(await code((async () => s.m.handoff({ projectId: s.pid, shotId: sh.id, site: "evil" }))()), "bad_site"); assert.equal(s.m.handoff({ projectId: s.pid, shotId: s.shot().id, site: "higgsfield" }).handoffId, null);
  });
  test("shot drafts come from the Queen's newest normal answer, and only on a click", () => {
    const s = studio(); const th = s.store.addThread ? s.store.addThread({ projectId: s.pid, title: "x" }) : s.store.createThread({ projectId: s.pid, title: "x" }); const say = (t) => s.store.addMessage(th.id, { role: "queen", text: `\`\`\`json\n[{"title":"${t}","action":"x"}]\n\`\`\`` }); const m1 = say("One"); const d = s.m.drafts({ projectId: s.pid, threadId: th.id }); assert.deepEqual([d.count, d.messageId, s.m.lib.shots.list(s.pid).length], [1, m1.id, 0]);
    const m2 = say("Two"); assert.throws(() => s.m.importDrafts({ projectId: s.pid, boardId: s.board.id, threadId: th.id, messageId: m1.id }), /answered again/); assert.deepEqual(s.m.importDrafts({ projectId: s.pid, boardId: s.board.id, threadId: th.id, messageId: m2.id }).map((x) => x.title), ["Two"]);
  });
});
