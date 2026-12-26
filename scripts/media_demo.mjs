// Demo content for the Media Studio (v2.11.0), used by the gallery script and the headless UI test. Everything is made up:
// flat pictures drawn on a canvas in the page, two short clips recorded from it, a fake ComfyUI and a fake FFmpeg. No
// network, no real generator, no real person or place.
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { parseWorkflow, STARTER_IMAGE } from "../server/comfy_bridge.mjs";

/** startDemo({ serverOptions: { mediaOptions } }): the connections page can say "ready" on any PC. */
export function mediaDemoOptions(fakeTool = process.execPath) {
  const node = { python_module: "nodes", input: { required: {} } };
  const info = { ...Object.fromEntries(parseWorkflow(STARTER_IMAGE.graph).classes.map((k) => [k, node])), CheckpointLoaderSimple: { python_module: "nodes", input: { required: { ckpt_name: [["demo-painting-model.safetensors", "demo-photo-model.safetensors"]] } } } };
  const json = (v, status = 200) => new Response(JSON.stringify(v), { status });
  return {
    comfyFetch: async (url) => {
      const p = new URL(url).pathname;
      if (p === "/system_stats") return json({ system: { comfyui_version: "0.9.2" }, devices: [{ name: "Demo GPU", type: "cuda", vram_total: 16 * 1024 ** 3 }] });
      return p === "/object_info" ? json(info) : p === "/queue" ? json({ queue_running: [], queue_pending: [] }) : json({}, 404);
    },
    ffmpegOptions: {
      find: () => fakeTool,
      spawnImpl: (_file, args) => {
        const c = new EventEmitter(); c.pid = undefined; c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); c.kill = () => true;
        setImmediate(() => { if (args.includes("-encoders")) c.stdout.emit("data", " V....D libx264  H.264\n"); else if (args.includes("-version")) c.stdout.emit("data", "ffmpeg version 8.0-demo Copyright"); const n = args.includes("-encoders") || args.includes("-version") ? 0 : 1; c.emit("exit", n); c.emit("close", n); });
        return c;
      },
    },
  };
}

/** Runs in the page. Six flat pictures of a made-up film ("The Last Keeper") and two short clips of them, all as base64. */
const DRAW = `(async () => {
  const W = 1280, H = 720; const canvas = () => { const c = document.createElement("canvas"); c.width = W; c.height = H; return c; };
  const grad = (x, ...s) => { const g = x.createLinearGradient(0, 0, 0, H); s.forEach(([p, c]) => g.addColorStop(p, c)); x.fillStyle = g; x.fillRect(0, 0, W, H); };
  const poly = (x, f, pts) => { x.fillStyle = f; x.beginPath(); pts.forEach(([a, b], i) => (i ? x.lineTo(a, b) : x.moveTo(a, b))); x.fill(); };
  const disc = (x, f, a, b, r) => { x.fillStyle = f; x.beginPath(); x.arc(a, b, r, 0, 7); x.fill(); };
  const sea = (x, top, c, t = 0) => { for (let k = 0; k < 5; k++) { x.fillStyle = c[k]; x.beginPath(); x.moveTo(0, H); for (let a = 0; a <= W; a += 8) x.lineTo(a, top + k * 48 + Math.sin(a / (70 + k * 26) + k * 1.7 + t) * (7 + k * 4)); x.lineTo(W, H); x.fill(); } };
  const tower = (x, a, b, s, body, band, lamp) => { poly(x, body, [[a - 26 * s, b], [a - 17 * s, b - 190 * s], [a + 17 * s, b - 190 * s], [a + 26 * s, b]]); poly(x, band, [[a - 23.7 * s, b - 48 * s], [a - 21.4 * s, b - 96 * s], [a + 21.4 * s, b - 96 * s], [a + 23.7 * s, b - 48 * s]]); x.fillStyle = band; x.fillRect(a - 24 * s, b - 198 * s, 48 * s, 9 * s); x.fillStyle = lamp; x.fillRect(a - 13 * s, b - 224 * s, 26 * s, 26 * s); poly(x, band, [[a - 19 * s, b - 224 * s], [a, b - 246 * s], [a + 19 * s, b - 224 * s]]); };
  const beam = (x, a, b, ang, len, w, c) => { const g = x.createRadialGradient(a, b, 4, a, b, len); g.addColorStop(0, c); g.addColorStop(1, "rgba(255,226,150,0)"); poly(x, g, [[a, b], [a + Math.cos(ang - w) * len, b + Math.sin(ang - w) * len], [a + Math.cos(ang + w) * len, b + Math.sin(ang + w) * len]]); };
  const rock = (x, a, b, w, h, c) => poly(x, c, [[a - w, b], [a - w * .7, b - h * .6], [a - w * .2, b - h], [a + w * .35, b - h * .85], [a + w * .8, b - h * .4], [a + w, b]]);
  const boat = (x, a, b, s) => { poly(x, "#1a1420", [[a - 60 * s, b - 20 * s], [a + 66 * s, b - 24 * s], [a + 44 * s, b + 8 * s], [a - 44 * s, b + 8 * s]]); poly(x, "#e8dcc4", [[a - 4 * s, b - 28 * s], [a - 4 * s, b - 128 * s], [a + 52 * s, b - 34 * s]]); poly(x, "#c9b795", [[a - 12 * s, b - 28 * s], [a - 12 * s, b - 108 * s], [a - 46 * s, b - 32 * s]]); };
  const keeper = (x, a, b, s, coat) => { poly(x, coat, [[a - 34 * s, b], [a - 20 * s, b - 104 * s], [a + 20 * s, b - 104 * s], [a + 34 * s, b]]); disc(x, "#dba77f", a, b - 122 * s, 17 * s); poly(x, "#e9e3d8", [[a - 15 * s, b - 118 * s], [a + 15 * s, b - 118 * s], [a, b - 92 * s]]); x.fillStyle = "#23303f"; x.fillRect(a - 19 * s, b - 141 * s, 38 * s, 12 * s); x.fillStyle = "#f5b942"; x.fillRect(a + 26 * s, b - 66 * s, 13 * s, 19 * s); };
  const night = ["#16324a", "#122a40", "#0e2236", "#0a1a2b", "#071321"], dusk = ["#8a4a55", "#63394f", "#432b45", "#2b1f37", "#191528"];
  const dots = (x) => { for (let i = 0; i < 90; i++) { x.fillStyle = "rgba(255,255,255," + (.2 + (i % 5) * .12) + ")"; x.fillRect((i * 487) % W, (i * 263) % 330, 2, 2); } };
  const scenes = {
    dusk: (x, t = 0) => { grad(x, [0, "#2a2145"], [.45, "#c4573f"], [.62, "#f7b45a"], [1, "#191528"]); disc(x, "#ffe0a0", 320, 372, 52); sea(x, 430, dusk, t); rock(x, 940, 610, 260, 150, "#120f1d"); tower(x, 930, 486, 1.45, "#efe5d3", "#b8402f", "#ffe9a8"); boat(x, 380 + t * 16, 566, .8); },
    storm: (x, t = 0) => { grad(x, [0, "#0a1422"], [.6, "#1d3a52"], [1, "#071321"]); dots(x); beam(x, 296, 238, .12 + Math.sin(t) * .3, 1100, .1, "rgba(255,226,150,.75)"); sea(x, 420, night, t * 1.6); rock(x, 290, 640, 250, 170, "#050d17"); tower(x, 296, 506, 1.2, "#c6d3dd", "#8d3a34", "#fff1bd"); boat(x, 860, 560 + Math.sin(t * 2) * 8, 1); },
    lamp: (x) => { grad(x, [0, "#1a120d"], [1, "#3a2412"]); const g = x.createRadialGradient(640, 350, 20, 640, 350, 520); g.addColorStop(0, "#fff3c9"); g.addColorStop(.25, "#f5b942"); g.addColorStop(1, "rgba(60,30,10,0)"); x.fillStyle = g; x.fillRect(0, 0, W, H); for (let k = 0; k < 7; k++) { x.strokeStyle = "rgba(80,44,14,.75)"; x.lineWidth = 7; x.beginPath(); x.ellipse(640, 350, 70 + k * 42, 110 + k * 34, 0, 0, 7); x.stroke(); } x.fillStyle = "#1a100a"; x.fillRect(0, 640, W, 80); },
    stairs: (x) => { grad(x, [0, "#101a26"], [1, "#263a49"]); for (let k = 0; k < 11; k++) { x.fillStyle = "rgb(" + (40 + k * 9) + "," + (56 + k * 9) + "," + (70 + k * 8) + ")"; x.fillRect(120 + k * 96, 620 - k * 50, 200, 22); } disc(x, "rgba(245,185,66,.25)", 640, 300, 210); keeper(x, 640, 366, 1.35, "#2f4a66"); },
    keeper: (x) => { x.fillStyle = "#dfd6c4"; x.fillRect(0, 0, W, H); x.fillStyle = "#cabfa8"; x.fillRect(0, 610, W, 110); keeper(x, 330, 612, 3, "#2f4a66"); keeper(x, 650, 612, 3, "#38566f"); keeper(x, 960, 612, 3, "#2f4a66"); },
    dawn: (x) => { grad(x, [0, "#7fa6bd"], [.5, "#f2c9a0"], [.62, "#fbe3bd"], [1, "#3d6278"]); sea(x, 430, ["#86a9b8", "#6b93a6", "#527c92", "#3d667d", "#2b5068"]); rock(x, 230, 600, 230, 120, "#2b3a45"); tower(x, 240, 494, 1.1, "#f7f0e2", "#c04a37", "#fff"); boat(x, 760, 540, 1.3); },
  };
  const out = {}; for (const [k, draw] of Object.entries(scenes)) { const c = canvas(); draw(c.getContext("2d")); out[k] = c.toDataURL("image/png"); }
  const film = async (draw) => { const c = canvas(); const x = c.getContext("2d"); draw(x, 0); const rec = new MediaRecorder(c.captureStream(24), { mimeType: "video/webm;codecs=vp8", videoBitsPerSecond: 2_000_000 }); const parts = []; rec.ondataavailable = (e) => parts.push(e.data); const done = new Promise((r) => { rec.onstop = r; }); rec.start(); const t0 = performance.now(); await new Promise((r) => { const step = () => { const t = (performance.now() - t0) / 1000; draw(x, t); if (t < 1.2) setTimeout(step, 40); else r(); }; step(); }); rec.stop(); await done; return new Promise((r) => { const f = new FileReader(); f.onload = () => r(f.result); f.readAsDataURL(new Blob(parts, { type: "video/webm" })); }); };
  for (const [k, draw] of [["duskClip", scenes.dusk], ["stormClip", scenes.storm]]) for (let i = 0; i < 4 && !(out[k]?.length > 9000); i++) out[k] = await film(draw); // the page's first recording can come out empty
  return out;
})()`;
export const drawMediaArt = (evaluate) => evaluate(DRAW);

/** Fills one project through the real routes. `call(method, path, body)` answers parsed JSON or throws. */
export async function seedMediaDemo({ call, projectId, art, tmpDir }) {
  const P = "/api/v2/media/"; const post = (p, b = {}) => call("POST", P + p, { projectId, ...b });
  const pic = async (key, name, group = "ref", origin = "demo picture") => (await post("assets/picture", { dataUrl: art[key], name, group, origin })).asset;
  const film = async (key, name) => { const file = path.join(tmpDir, name); fs.writeFileSync(file, Buffer.from(art[key].split(",")[1], "base64")); return (await post("assets/import", { path: file, group: "render" })).asset; };
  const [dusk, storm, lamp, stairs, keeper, dawn] = [await pic("dusk", "Harbor at dusk.png"), await pic("storm", "Storm beam.png"), await pic("lamp", "The lamp.png"), await pic("stairs", "Stairs.png"), await pic("keeper", "Keeper turnaround.png"), await pic("dawn", "Dawn.png")];
  const duskClip = await film("duskClip", "harbor-at-dusk.webm"); const stormClip = await film("stormClip", "storm-beam.webm");
  const cast = (await post("bible", { kind: "character", entry: { name: "Elias, the keeper", look: "Man in his seventies, short white beard, calm grey eyes, weathered hands", outfit: "Long navy wool coat, dark knit cap, small brass lantern on the belt", avoid: "Modern clothes, glasses", refIds: [keeper.id] } })).entry;
  const mara = (await post("bible", { kind: "character", entry: { name: "Mara", look: "Sailor around thirty, dark braided hair, freckles", outfit: "Mustard oilskin jacket, rolled sleeves", refIds: [] } })).entry;
  const pal = (await post("bible", { kind: "palette", entry: { name: "Dusk and lamplight", use: "Every outside shot before the storm", colors: [["#f7b45a", "Lamp"], ["#c4573f", "Horizon"], ["#63394f", "Haze"], ["#191528", "Sea"]].map(([hex, name]) => ({ hex, name })) } })).entry;
  await post("bible", { kind: "palette", entry: { name: "Storm night", use: "Shots 3 and 4", colors: ["#fff1bd", "#1d3a52", "#0e2236", "#8d3a34"].map((hex) => ({ hex, name: "" })) } });
  await call("PATCH", `${P}bible/${cast.id}`, { entry: { locked: true }, rev: cast.rev }); await call("PATCH", `${P}bible/${pal.id}`, { entry: { locked: true }, rev: pal.rev });
  const board = (await post("boards", { title: "The Last Keeper" })).board; const shots = [];
  const sketch = { frameId: dusk.id, strokes: [{ tool: "arrow", color: "#ef4444", seq: 1, points: [{ x: .3, y: .74 }, { x: .56, y: .7 }] }, { tool: "box", color: "#f5b301", seq: 2, points: [{ x: .67, y: .16 }, { x: .79, y: .4 }] }], comments: [{ id: "c1", x: .73, y: .12, text: "The lamp turns on here", color: "#38bdf8", seq: 3 }] };
  for (const s of [
    { title: "Harbor at dusk", action: "A small sailing boat drifts toward the lighthouse while the last sun touches the water.", setting: "Rocky island harbor", shotSize: "extreme wide shot", angle: "eye level", movement: "slow push in", lens: "24mm wide", lighting: "golden hour", mood: "calm", speed: "natural speed", style: "Painted storybook look, soft grain", durationSec: 6, paletteId: pal.id, startFrameId: dusk.id, takeIds: [duskClip.id], selectedTakeId: duskClip.id, status: "done", sketch },
    { title: "Up the stairs", action: "Elias climbs the spiral stairs with his lantern.", dialogue: "One more night, old friend.", shotSize: "medium shot", movement: "tracking shot", lighting: "candlelight", mood: "melancholic", durationSec: 4, characterIds: [cast.id], startFrameId: stairs.id, status: "ready" },
    { title: "The lamp wakes", action: "The great lens starts to glow and turn.", shotSize: "close-up", movement: "locked-off camera", lens: "macro", mood: "mysterious", durationSec: 3, startFrameId: lamp.id, status: "ready" },
    { title: "Beam in the storm", action: "The beam sweeps over high waves and finds the boat.", shotSize: "wide shot", angle: "high angle", movement: "pan right", lighting: "blue hour", mood: "tense", durationSec: 5, startFrameId: storm.id, takeIds: [stormClip.id, storm.id], selectedTakeId: stormClip.id, status: "done" },
    { title: "Mara sees the light", action: "Mara wipes rain from her face and turns the rudder.", dialogue: "There. Hold on, everyone.", shotSize: "medium close-up", movement: "handheld", mood: "epic", durationSec: 3, characterIds: [mara.id] },
    { title: "Morning", action: "The boat lies safe in still water. The lamp goes out.", shotSize: "extreme wide shot", movement: "crane up", lighting: "soft daylight", mood: "calm", speed: "slow motion", durationSec: 6, startFrameId: dawn.id, status: "ready" },
  ]) shots.push((await post("shots", { boardId: board.id, shot: s })).shot);
  await post("ffmpeg/check"); await post("comfy/check");
  return { board, shots, cast, palette: pal };
}
