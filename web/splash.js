// v1.2.7 dynamic transparent splash over the stepped-hex V6-floor hero plate:
//  - layered HDR golden-amber breathing glow + a live shimmering golden reflection on the glossy tile floor;
//  - internal electric flashes (v1.2.18: true electric blue on a normal source-over canvas): random 3-5 hole groups
//    firing bold royal-blue Tesla lightning hole -> neighboring hole, white-hot hole flares + sparks, all 9 \___/ seams crackling
//    blue across the whole inner hive, an inner-hive blue aura and crisp blue streaks on the floor; on every strike
//    all 9 seams + all 26 holes flood electric blue-white and the honey-gold glow ducks, all on a hard
//    multi-stroke strobe (instant snap-on, dip, restrike, optional 3rd snap, razor-fast drop) in rapid-fire flurries;
//  - animated glossy dripping honey: drops form at the spouts, swell, stretch thin strands, fall onto the floor
//    pools (ripple rings) and keep dripping beneath the central floor hole;
//  - fast pixel-art bees streaming between the window edges and the holes (subtle trails) + close camera flybys;
//  - a layered Web Audio hive soundscape: warm colony hum + close / mid / far multi-bee flybys with stereo panning,
//    true Doppler pitch shift, distance low-pass and gain envelopes, all tied to the bees on screen.
//  Inside the desktop shell it polls the native `splash_status` command (the shell starts the Node server, shows the
//  main window behind this topmost splash, lets it linger, then fades and closes it). In a normal browser it polls
//  same-origin GET /api/health and hands off to "/". ?preview=1 adds a dark backdrop, stays silent and never
//  navigates away (screenshot verification).
//
// Owns: everything the start-up window draws and plays, its one progress bar, and the hand-off to the main window.
// Does NOT own: starting the server or showing the main window (the shell in lib.rs), the bar arithmetic (splash_progress.js).
// Data flow: shell status or server health -> setStatus -> bar and step text -> fadeOut. The animation never waits for either.
// Partners: splash.html (elements), splash_progress.js (next value), src-tauri/src/lib.rs (status, reveal, closing the window).
// Rules: GPU-00, GPU-04, GPU-05 (only short-lived start windows like this one may be see-through), STU-01, STU-04.

// ==== Page elements and shared state ====
import { nextShown, stepLabel } from "./splash_progress.js";
const params = new URLSearchParams(location.search);
const PREVIEW = params.get("preview") === "1";
const ipc = window.__TAURI_INTERNALS__ || null;
const REDUCED = (() => { try { return matchMedia("(prefers-reduced-motion: reduce)").matches; } catch { return false; } })();
if (PREVIEW) document.body.classList.add("preview");

const stage = document.getElementById("stage");
const hiveImg = document.getElementById("hive");
const fxCanvas = document.getElementById("fx-canvas");
const fx = fxCanvas.getContext("2d");
const elecCanvas = document.getElementById("elec-canvas");
const el = elecCanvas.getContext("2d");
const canvas = document.getElementById("bee-canvas");
const ctx = canvas.getContext("2d");
const barFill = document.getElementById("barFill");
const statusEl = document.getElementById("status");
const stepEl = document.getElementById("stepNo");
const errEl = document.getElementById("errText");
const muteBtn = document.getElementById("mute");

// ==== Hive geometry — where the holes, seams and spouts sit on the picture ====
// ---------------------------------------------------------------- hive geometry (normalized to splash_hive.png)
// Every coordinate below was measured on the saved alpha-cut plate (998 x 919) and is normalized to 0..1, so the
// effects stay locked to the art at any hero size.
const IMG_W = 998, IMG_H = 919;
// Drilled hive holes on the stepped hexagonal faces: [x, y, face] (face: -1 left, 0 front, 1 right).
const HOLES = [
  [0.4439, 0.1436, 0], [0.5371, 0.1904, 0], [0.4329, 0.2350, 0], [0.4599, 0.2829, 0], [0.5741, 0.3275, 0], [0.4820, 0.3743, 0], [0.4289, 0.4168, 0], [0.5641, 0.4168, 0], [0.5341, 0.4592, 0],
  [0.4068, 0.1415, -1], [0.3627, 0.1687, -1], [0.3267, 0.2057, -1], [0.3888, 0.2339, -1], [0.3517, 0.2677, -1], [0.3016, 0.2927, -1], [0.3567, 0.3613, -1], [0.3166, 0.3808, -1],
  [0.5932, 0.1360, 1], [0.6543, 0.1600, 1], [0.6713, 0.2057, 1], [0.6162, 0.2285, 1], [0.6473, 0.2633, 1], [0.6964, 0.2905, 1], [0.6293, 0.3210, 1], [0.6433, 0.3558, 1], [0.6814, 0.3808, 1],
];
const TOWER_CENTER = [0.5010, 0.2850];
// Glowing seams between the stacked hex layers (front-face centers).
const SEAMS = [[0.4995, 0.1219], [0.4985, 0.1676], [0.5000, 0.2144], [0.4980, 0.2590], [0.4985, 0.3069], [0.4990, 0.3515], [0.5020, 0.3972], [0.5055, 0.4407], [0.5085, 0.4820]];
// v1.2.18: the real 3-sided hexagonal groove of every seam (one row per SEAMS entry, top -> bottom), measured on the
// plate pixels: [xLeft, yOuter, xFrontL, xFrontR, yFront, xRight]. Seen from above, every groove is a steep
// isometric bowl: outer-left corner (high) -> front-left hex vertex (low) -> flat front face -> front-right hex vertex
// -> outer-right corner (high again). Each side face was fitted along the bright groove (slope 0.32-0.48, i.e. the
// outer ends sit 26-40 px above the front groove) and its outer end stays >= 10 px inside the hive silhouette.
const SEAM_HEX = [
  [0.3702, 0.0925, 0.4379, 0.5611, 0.1219, 0.6343],
  [0.3491, 0.1347, 0.4289, 0.5681, 0.1676, 0.6523],
  [0.3317, 0.1773, 0.4238, 0.5762, 0.2144, 0.6683],
  [0.3146, 0.2193, 0.4108, 0.5852, 0.2590, 0.6840],
  [0.3017, 0.2631, 0.4078, 0.5892, 0.3069, 0.7044],
  [0.3000, 0.3076, 0.3918, 0.6062, 0.3515, 0.7024],
  [0.3076, 0.3579, 0.4028, 0.6012, 0.3972, 0.6853],
  [0.3216, 0.4087, 0.4108, 0.6002, 0.4407, 0.6720],
  [0.3347, 0.4535, 0.4168, 0.6002, 0.4820, 0.6550],
];
/** Normalized \___/ groove of seam i: outer-left (high) -> front-left -> front-right -> outer-right (high). */
const seamContour = (i) => {
  const [xL, yO, xFL, xFR, yF, xR] = SEAM_HEX[i];
  return [[xL, yO], [xFL, yF], [xFR, yF], [xR, yO]];
};
// Bottom honey-ooze spouts: [spoutX, spoutY, landX, landY, poolX, poolY, poolR] (drops slide down the strand).
const SPOUTS = [
  [0.3627, 0.4918, 0.3727, 0.7051, 0.3727, 0.7182, 0.0301],
  [0.5341, 0.4984, 0.5210, 0.7029, 0.5210, 0.7149, 0.0240],
  [0.6343, 0.5027, 0.6373, 0.7051, 0.6914, 0.7508, 0.0401],
  [0.6132, 0.5180, 0.6132, 0.6812, 0.6132, 0.6877, 0.0100],
  [0.5351, 0.5114, 0.5351, 0.6990, 0.5210, 0.7149, 0.0240],
];
// Golden floor pools: [x, y, r].
const POOLS = [[0.3727, 0.7182, 0.0301], [0.5210, 0.7149, 0.0240], [0.6914, 0.7508, 0.0401], [0.4158, 0.7856, 0.0261], [0.2625, 0.7399, 0.0220], [0.8417, 0.7356, 0.0200], [0.1503, 0.7356, 0.0100], [0.7866, 0.7291, 0.0060]];
// Drips that fall freely: beneath the central floor hole (bottom drips) + over the front tile edge: [x0, y0, x1, y1].
const FLOOR_DRIPS = [[0.5311, 0.9336, 0.5311, 1.0400], [0.5090, 0.9314, 0.5090, 1.0400], [0.4669, 0.7856, 0.4689, 0.8270]];
// Glossy white porcelain tile floor outline (row-scanned from the tile pixels, clockwise).
const FLOOR_POLY = [
  [0.4609, 0.6104], [0.4068, 0.6279], [0.2455, 0.6246], [0.1954, 0.6366], [0.1413, 0.6540], [0.1453, 0.6627], [0.2094, 0.6888], [0.0291, 0.7497],
  [0.1012, 0.7758], [0.0982, 0.7845], [0.0251, 0.8107], [0.2054, 0.8803], [0.2054, 0.8977], [0.4810, 0.9064], [0.5020, 0.9151], [0.5010, 0.9325],
  [0.7024, 0.9325], [0.7886, 0.8977], [0.7886, 0.8803], [0.7705, 0.8716], [0.9038, 0.8629], [0.9770, 0.8368], [0.9739, 0.8107], [0.9238, 0.7933],
  [0.9739, 0.7671], [0.9729, 0.7497], [0.9248, 0.7323], [0.9248, 0.7236], [0.9639, 0.7062], [0.9639, 0.6888], [0.8878, 0.6627], [0.7625, 0.6540],
  [0.7715, 0.6279], [0.7194, 0.6104],
];
// Glossy honey strands for the travelling specular glint: [x, yTop, yBottom].
const STRANDS = [[0.3677, 0.50, 0.70], [0.5280, 0.51, 0.70], [0.6358, 0.51, 0.70], [0.5311, 0.935, 0.99]];

let W = 0, H = 0, dpr = 1;
let hive = { x: 0, y: 0, w: 1, h: 1, s: 1 };
function layout() {
  dpr = Math.min(2, window.devicePixelRatio || 1);
  W = window.innerWidth; H = window.innerHeight;
  for (const c of [canvas, fxCanvas, elecCanvas]) { c.width = Math.round(W * dpr); c.height = Math.round(H * dpr); }
  const r = hiveImg.getBoundingClientRect();
  const w = r.width || (494 * IMG_W) / IMG_H, h = r.height || 494;
  hive = { x: r.left, y: r.top, w, h, s: w / IMG_W };
  sizeFloorLayer();
}
const toScreen = (x, y) => [hive.x + x * hive.w, hive.y + y * hive.h];
// v1.2.16: no #fx-canvas radial glow may come within EDGE_PAD px of the canvas edge, or the window border would slice it
// into a hard line. v1.2.17: the splash covers the whole monitor, so this never triggers on a normal screen (the hive
// sits far inside); it only shrinks a glow on a very short monitor.
const EDGE_PAD = 40;
const edgeSafe = (x, y, r) => Math.max(0, Math.min(r, x - EDGE_PAD, y - EDGE_PAD, W - EDGE_PAD - x, H - EDGE_PAD - y));
window.addEventListener("resize", layout);

// ==== Small maths helpers — random, clamp, ease and the shared breathing pulse ====
const rand = (a, b) => a + Math.random() * (b - a);
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const smooth = (a, b, v) => {
  const t = clamp((v - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
const PULSE_PERIOD = 3.8; // matches @keyframes hivePulse in splash.html
const pulseAt = (sec) => 0.5 - 0.5 * Math.cos((2 * Math.PI * sec) / PULSE_PERIOD);

// ==== Golden floor reflection — built once from the picture, then only re-lit ====
const floorLayer = document.createElement("canvas");
const fl = floorLayer.getContext("2d");
let floorMask = null;    // IMG_W x IMG_H, alpha = "glossy porcelain tile" (polygon-clipped)
let reflectBmp = null;   // the glowing tower, mirrored + blurred for the floor
let glints = [];         // tile-highlight glint points [x, y, phase, speed]
function pointInPoly(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function buildFloorMask() {
  const c = document.createElement("canvas");
  c.width = IMG_W;
  c.height = IMG_H;
  const g = c.getContext("2d", { willReadFrequently: true });
  g.beginPath();
  FLOOR_POLY.forEach(([x, y], i) => (i ? g.lineTo(x * IMG_W, y * IMG_H) : g.moveTo(x * IMG_W, y * IMG_H)));
  g.closePath();
  g.clip();
  g.drawImage(hiveImg, 0, 0, IMG_W, IMG_H);
  const pts = [];
  try {
    const img = g.getImageData(0, 0, IMG_W, IMG_H);
    const d = img.data;
    for (let i = 0; i < d.length; i += 4) {
      const mx = Math.max(d[i], d[i + 1], d[i + 2]), mn = Math.min(d[i], d[i + 1], d[i + 2]);
      const t = (d[i + 3] / 255) * smooth(118, 196, mx) * (1 - smooth(34, 74, mx - mn));
      d[i] = d[i + 1] = d[i + 2] = 255;
      d[i + 3] = Math.round(t * 255);
      if (t > 0.85 && (i & 4095) === 0) pts.push([((i / 4) % IMG_W) / IMG_W, Math.floor(i / 4 / IMG_W) / IMG_H]);
    }
    g.putImageData(img, 0, 0);
  } catch { /* opaque-origin image: the polygon-clipped plate alpha stays the mask */ }
  while (pts.length < 24) {
    const x = rand(0.05, 0.95), y = rand(0.62, 0.92);
    if (pointInPoly(x, y, FLOOR_POLY)) pts.push([x, y]);
  }
  glints = Array.from({ length: 22 }, () => {
    const p = pick(pts);
    return [p[0], p[1], rand(0, 1), rand(0.25, 0.6)];
  });
  return c;
}
function buildReflection() {
  const sx = 0.27 * IMG_W, sw = 0.46 * IMG_W, sh = 0.53 * IMG_H, k = 0.62;
  const c = document.createElement("canvas");
  c.width = Math.round(sw);
  c.height = Math.round(sh * k);
  const g = c.getContext("2d");
  g.filter = "blur(6px)";
  g.translate(0, c.height); g.scale(1, -k);
  g.drawImage(hiveImg, sx, 0, sw, sh, 0, 0, sw, sh);
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.filter = "none";
  g.globalCompositeOperation = "destination-in";
  const fade = g.createLinearGradient(0, 0, 0, c.height);
  fade.addColorStop(0, "rgba(0,0,0,1)"); fade.addColorStop(0.55, "rgba(0,0,0,.45)"); fade.addColorStop(1, "rgba(0,0,0,0)");
  g.fillStyle = fade;
  g.fillRect(0, 0, c.width, c.height);
  return c;
}
function sizeFloorLayer() {
  floorLayer.width = Math.max(1, Math.round(hive.w));
  floorLayer.height = Math.max(1, Math.round(hive.h));
}

function drawFloorReflection(sec, pulse, flash, liveBursts) {
  if (!floorMask) return;
  const w = floorLayer.width, h = floorLayer.height;
  fl.globalCompositeOperation = "source-over";
  fl.clearRect(0, 0, w, h);
  // 1. mirrored glowing tower in the glossy porcelain
  if (reflectBmp) {
    fl.globalAlpha = clamp((0.2 + 0.12 * pulse) * (1 - 0.6 * flash), 0, 0.75); // the gold mirror ducks with the hive
    fl.drawImage(reflectBmp, 0.27 * w, 0.705 * h, 0.46 * w, (reflectBmp.height / IMG_H) * h);
    fl.globalAlpha = 1;
  }
  // 2. warm golden light pool cast by the hive, breathing with its pulse (v1.2.18: it ducks on a burst exactly like
  //    the hive glow; the burst itself is mirrored in blue-white by step 4)
  const a = clamp((0.26 + 0.16 * pulse) * (1 - 0.75 * flash), 0, 0.92);
  fl.save();
  fl.translate(0.5 * w, 0.705 * h);
  fl.scale(1, 0.4);
  const pool = fl.createRadialGradient(0, 0, 0, 0, 0, 0.48 * w);
  pool.addColorStop(0, `rgba(255,224,102,${a.toFixed(3)})`);
  pool.addColorStop(0.35, `rgba(255,168,34,${(a * 0.7).toFixed(3)})`);
  pool.addColorStop(0.75, `rgba(255,115,0,${(a * 0.25).toFixed(3)})`);
  pool.addColorStop(1, "rgba(255,115,0,0)");
  fl.fillStyle = pool;
  fl.beginPath();
  fl.arc(0, 0, 0.48 * w, 0, Math.PI * 2);
  fl.fill();
  fl.restore();
  // 3. a soft specular sheen band sweeping along the isometric tile rows
  const per = 5.4, ph = (sec % per) / per, p = -0.25 + ph * 1.5;
  const band = fl.createLinearGradient(0.02 * w, 0.62 * h, 0.98 * w, 0.95 * h);
  const st = (o) => clamp(p + o, 0, 1);
  band.addColorStop(0, "rgba(255,240,190,0)");
  band.addColorStop(st(-0.09), "rgba(255,240,190,0)");
  band.addColorStop(st(0), `rgba(255,246,214,${(0.3 + 0.2 * pulse + 0.3 * flash).toFixed(3)})`);
  band.addColorStop(st(0.09), "rgba(255,240,190,0)");
  band.addColorStop(1, "rgba(255,240,190,0)");
  fl.fillStyle = band;
  fl.fillRect(0, 0.58 * h, w, 0.42 * h);
  // 4. electric bursts mirrored as royal-blue specular streaks on the glossy floor (v1.2.18): a soft vertical
  //    royal-blue / indigo wash + a crisp thin white-hot streak, only for the holes of each live group that have already ignited.
  //    Drawn with plain source-over alpha (this layer sits on the normal-blended #bee-canvas), so it stays blue.
  //    v1.2.18 whole-hive overpower: first a broad bright blue-white pool across the glossy porcelain under the tower.
  if (flash > 0.02) {
    fl.save();
    fl.translate(0.5 * w, 0.705 * h);
    fl.scale(1, 0.4);
    const bp = fl.createRadialGradient(0, 0, 0, 0, 0, 0.5 * w);
    bp.addColorStop(0, `rgba(147,197,253,${(0.78 * flash).toFixed(3)})`); bp.addColorStop(0.3, `rgba(59,130,246,${(0.6 * flash).toFixed(3)})`);
    bp.addColorStop(0.65, `rgba(37,99,235,${(0.28 * flash).toFixed(3)})`); bp.addColorStop(1, "rgba(79,70,229,0)");
    fl.fillStyle = bp;
    fl.beginPath();
    fl.arc(0, 0, 0.5 * w, 0, Math.PI * 2);
    fl.fill();
    fl.restore();
  }
  for (const b of liveBursts) {
    for (const [j, hIdx] of b.holes.entries()) {
      const L = b.lit[j];
      if (L < 0.02) continue;
      const [hx] = HOLES[hIdx];
      const x = hx * w, y = (0.73 + (0.48 - HOLES[hIdx][1]) * 0.25) * h;
      const g = fl.createRadialGradient(x, y, 0, x, y, 0.06 * w);
      g.addColorStop(0, `rgba(59,130,246,${(0.7 * L).toFixed(3)})`);
      g.addColorStop(0.45, `rgba(37,99,235,${(0.34 * L).toFixed(3)})`);
      g.addColorStop(1, "rgba(79,70,229,0)");
      fl.save();
      fl.translate(x, y);
      fl.scale(0.45, 1.4);
      fl.translate(-x, -y);
      fl.fillStyle = g;
      fl.beginPath();
      fl.arc(x, y, 0.06 * w, 0, Math.PI * 2);
      fl.fill();
      fl.restore();
      const len = 0.075 * h * (0.6 + 0.4 * L);
      const st = fl.createLinearGradient(x, y - len, x, y + len);
      st.addColorStop(0, "rgba(37,99,235,0)"); st.addColorStop(0.5, `rgba(255,255,255,${(0.9 * L).toFixed(3)})`); st.addColorStop(1, "rgba(37,99,235,0)");
      fl.strokeStyle = st; fl.lineWidth = 1.2; fl.beginPath(); fl.moveTo(x, y - len); fl.lineTo(x, y + len); fl.stroke();
    }
  }
  // 5. subtle moving tile-highlight glints (all flare brighter with a burst)
  for (const gl of glints) {
    const tw = Math.pow(Math.max(0, Math.sin(2 * Math.PI * (sec * gl[3] + gl[2]))), 6);
    const ga = clamp(tw * (0.75 + 0.25 * pulse) + flash * 0.6, 0, 1);
    if (ga < 0.04) continue;
    const x = gl[0] * w, y = gl[1] * h, r = 2.2 + 3.2 * ga;
    fl.strokeStyle = `rgba(255,248,216,${ga.toFixed(3)})`; fl.lineWidth = 0.9;
    fl.beginPath();
    fl.moveTo(x - r * 1.6, y);
    fl.lineTo(x + r * 1.6, y);
    fl.moveTo(x, y - r * 0.8);
    fl.lineTo(x, y + r * 0.8);
    fl.stroke();
    const dot = fl.createRadialGradient(x, y, 0, x, y, r);
    dot.addColorStop(0, `rgba(255,252,236,${ga.toFixed(3)})`);
    dot.addColorStop(1, "rgba(255,224,102,0)");
    fl.fillStyle = dot;
    fl.beginPath();
    fl.arc(x, y, r, 0, Math.PI * 2);
    fl.fill();
  }
  // clip everything to the irregular porcelain tile floor
  fl.globalCompositeOperation = "destination-in";
  fl.drawImage(floorMask, 0, 0, w, h);
  fl.globalCompositeOperation = "source-over";
  ctx.drawImage(floorLayer, hive.x, hive.y, hive.w, hive.h);
}

// ==== Electric flashes — lightning between holes, seams, sparks and blue light ====
// v1.2.18: the flashes are high-voltage TESLA ROYAL BLUE. Everything electric (arcs, hole flares, sparks, the 9
// seam crackles) is drawn on #elec-canvas with plain source-over alpha. The golden #fx-canvas is screen-blended, and
// screen(blue over hive gold 255,170,25) sums to near-white, so blue drawn there washed out. Over normal compositing
// the deep saturated royal blues keep their hue on top of the gold.
// Palette: a deep royal-blue / electric indigo-violet ionized corona (#1d4ed8 / #2563eb / #4f46e5), a vivid electric
// blue plasma mid (#3b82f6 / #60a5fa), and a blinding white-hot plasma core (#ffffff / #f4f9ff): 2.0-2.8 px on the
// main bolts, 1.2-1.6 px on branches, seam pockets and sparks, framed tightly by crisp electric blue.
// Each burst picks a random group of 3-5 holes: every new hole jumps from the chain tip or branches from an earlier
// sparking hole to a neighboring hole. They snap on one after another in fast 10-32 ms leader hops, joined by bold
// jagged royal-blue lightning arcs. While a burst is live, all 9 seams crackle with broken plasma pockets.
const BURST_MIN_HOLES = 3;
const BURST_MAX_HOLES = 5;
const MAX_LIVE_BURSTS = 2; // at most two groups crackle at once -> never more than 10 of the 26 holes lit
const ELECTRIC = {
  halo: "79,70,229",     // #4f46e5 electric indigo-violet outer corona edge
  deep: "29,78,216",     // #1d4ed8 deep saturated royal-blue corona
  royal: "37,99,235",    // #2563eb royal-blue corona / spark tails
  blue: "59,130,246",    // #3b82f6 vivid electric-blue plasma mid
  light: "96,165,250",   // #60a5fa bright electric-blue plasma highlight
  ice: "244,249,255",    // #f4f9ff white-hot plasma rim (core-width strokes only)
  core: "255,255,255",   // #ffffff blinding white-hot filament (1.2-2.8 px only)
};
const eRgba = (c, a) => `rgba(${ELECTRIC[c]},${clamp(a, 0, 1).toFixed(3)})`;
const bursts = [];
const sparks = [];
let nextBurst = 0.5;
let flurryLeft = 0; // snappy strikes still to come in the current rapid-fire flurry
let flashLevel = 0;
// v1.2.18 snap-crackle timing (seconds). Real lightning is a hard multi-stroke strobe, not a smooth bell: an instant
// full-power stroke, a hard dip, an instant restrike, an optional 3rd snap, then a razor-fast drop back to 0.
const HOP = [0.01, 0.032];          // leader hop between neighboring holes
const STROKE = [0.025, 0.045];      // 1st stroke at 1.0
const DIP = [0.018, 0.035];         // hard dip ...
const DIP_LEVEL = [0.05, 0.18];     // ... down to 5-18 %
const RESTRIKE = [0.025, 0.05];     // instant restrike ...
const RESTRIKE_LEVEL = [0.85, 1];   // ... at 85-100 %
const SNAP3 = [0.02, 0.035];        // optional 3rd quick snap ...
const SNAP3_LEVEL = [0.6, 0.9];     // ... at 60-90 %
const TAIL = [0.045, 0.08];         // razor-fast drop to 0
const REJITTER = [0.016, 0.022];    // regenerate every live bolt every 1-2 frames
const FLURRY_GAP = [0.1, 0.22];     // strike -> strike inside a flurry (2-3 strikes in ~0.3-0.7 s)
const BREATH = [0.5, 1.1];          // warm honey-gold breath after a flurry's last strike ends
const SPARK_LIFE = [0.11, 0.22];
const SPARK_GRAVITY = 260;          // px / s^2: sparks spit out and curve slightly downward
// cable-snap arcs: ~35 % of bursts that light a lower-tier hole also snap a branching arc down onto the braided cable
// bundle below the hive (normalized [0.50, 0.56] -> [0.50, 0.68])
const CABLE_SNAP_CHANCE = 0.35;
const LOWER_TIER_Y = 0.35;          // holes at or below this y sit on the lower tiers of the tower
const CABLE = [[0.5, 0.56], [0.5, 0.68]];
/**
 * One strike's strobe waveform: hard steps [{ end, from, to }] (piecewise, instant edges; only the tail ramps).
 * Every hole of the chain (ignited by maxAt) is reached before the restrike ends, so the whole channel restrikes.
 */
function strikeWave(maxAt) {
  const seg = [];
  let t = 0;
  const hold = (d, v) => {
    t += d;
    seg.push({ end: t, from: v, to: v });
  };
  hold(rand(...STROKE), 1);
  const dip = rand(...DIP_LEVEL);
  hold(rand(...DIP), dip);
  hold(Math.max(rand(...RESTRIKE), maxAt + 0.015 - t), rand(...RESTRIKE_LEVEL));
  if (Math.random() < 0.6) {
    hold(rand(...DIP), rand(...DIP_LEVEL));
    hold(rand(...SNAP3), rand(...SNAP3_LEVEL));
  }
  const last = seg[seg.length - 1].to;
  t += rand(...TAIL);
  seg.push({ end: t, from: last, to: 0 });
  return seg;
}
/** Envelope value of a strike waveform at time t (0 outside it). */
function strikeLevel(seg, t) {
  if (t < 0) return 0;
  let start = 0;
  for (const s of seg) {
    if (t < s.end) return s.from === s.to ? s.to : s.from + (s.to - s.from) * ((t - start) / (s.end - start));
    start = s.end;
  }
  return 0;
}
function jagged(x0, y0, x1, y1, segs, amp) {
  const pts = [[x0, y0]];
  const nx = -(y1 - y0), ny = x1 - x0, nl = Math.hypot(nx, ny) || 1;
  for (let i = 1; i < segs; i++) {
    const t = i / segs, o = rand(-amp, amp);
    pts.push([x0 + (x1 - x0) * t + (nx / nl) * o, y0 + (y1 - y0) * t + (ny / nl) * o]);
  }
  pts.push([x1, y1]);
  return pts;
}
const holeDist = (a, b) => Math.hypot(HOLES[a][0] - HOLES[b][0], (HOLES[a][1] - HOLES[b][1]) * 0.9);
/** A random group of 3-5 neighboring holes: each new hole jumps from the chain tip or branches from an earlier hole. */
function pickChain(seed) {
  const want = BURST_MIN_HOLES + Math.floor(Math.random() * (BURST_MAX_HOLES - BURST_MIN_HOLES + 1));
  const chain = [seed], links = [];
  while (chain.length < want) {
    const fromPos = chain.length > 1 && Math.random() < 0.4 ? Math.floor(Math.random() * (chain.length - 1)) : chain.length - 1;
    const from = chain[fromPos];
    const free = HOLES.map((_, i) => i).filter((i) => !chain.includes(i)).sort((a, b) => holeDist(from, a) - holeDist(from, b));
    if (!free.length) break;
    const near = free.filter((i) => holeDist(from, i) < 0.17);
    const to = near.length ? pick(near.slice(0, 3)) : free[0];
    links.push([fromPos, chain.length]);
    chain.push(to);
  }
  return { chain, links };
}
function fireBurst(seedIdx) {
  const seed = seedIdx ?? Math.floor(Math.random() * HOLES.length);
  const { chain, links } = pickChain(seed);
  // fast leader hops: hole 0 now, every next hole snaps on a random 10-32 ms after the hole it jumped from
  const at = [0];
  for (const [from, to] of links) at[to] = at[from] + rand(...HOP);
  const wave = strikeWave(Math.max(...at));
  const life = wave[wave.length - 1].end;
  bursts.push({ holes: chain, links, at, wave, lit: chain.map(() => 0), sparked: chain.map(() => false), t: 0, life, level: 0, arcs: [], arcT: 0, reached: 0,
    cable: pickCableSnap(chain), snap: null });
}
/** ~35 % of bursts that light a lower-tier hole snap an arc from the lowest one down onto the cable bundle (else null). */
function pickCableSnap(chain) {
  const lower = chain.map((h, j) => j).filter((j) => HOLES[chain[j]][1] >= LOWER_TIER_Y);
  if (!lower.length || Math.random() >= CABLE_SNAP_CHANCE) return null;
  const j = lower.reduce((a, k) => (HOLES[chain[k]][1] > HOLES[chain[a]][1] ? k : a));
  return { j, x: CABLE[0][0] + rand(-0.008, 0.008), y: rand(CABLE[0][1], CABLE[1][1]) };
}
function sparkHole(i) {
  const [hx, hy] = toScreen(HOLES[i][0], HOLES[i][1]);
  const cnt = Math.floor(rand(5, 10));
  for (let k = 0; k < cnt; k++) {
    const ang = HOLES[i][2] === 0 ? rand(Math.PI * 0.15, Math.PI * 0.85) + (Math.random() < 0.5 ? Math.PI : 0) : (HOLES[i][2] > 0 ? rand(-0.9, 0.9) : Math.PI + rand(-0.9, 0.9));
    const sp = rand(220, 480); // snappy: spits fast and dies crisp (110-220 ms)
    // crisp pinpoint white-hot core with a royal-blue tail
    sparks.push({ x: hx, y: hy, vx: Math.cos(ang) * sp, vy: Math.sin(ang) * sp - rand(0, 40), life: 1, decay: 1 / rand(...SPARK_LIFE), tint: pick(["core", "core", "ice"]), tail: "royal" });
  }
}
/** Bold jagged multi-segment bolt between two screen points: sharp kinks plus 2-4 jagged electric side-branches. */
function makeBolt(ax, ay, bx, by) {
  const len = Math.hypot(bx - ax, by - ay);
  const main = jagged(ax, ay, bx, by, Math.max(8, Math.round(len / 6)), 6 + 8 * hive.s);
  const branches = [];
  const nb = 2 + Math.floor(rand(0, 3));
  for (let k = 0; k < nb; k++) {
    const [px, py] = main[1 + Math.floor(Math.random() * (main.length - 2))];
    const ang = Math.atan2(by - ay, bx - ax) + (Math.random() < 0.5 ? -1 : 1) * rand(0.5, 1.3);
    const bl = len * rand(0.08, 0.26);
    branches.push(jagged(px, py, px + Math.cos(ang) * bl, py + Math.sin(ang) * bl, 4, 2.5 + 3 * hive.s));
  }
  return { main, branches };
}
function updateBursts(dt) {
  nextBurst -= dt;
  if (nextBurst <= 0) {
    if (bursts.length < MAX_LIVE_BURSTS) fireBurst();
    if (REDUCED) nextBurst = rand(1.6, 3.2);
    else {
      // rapid-fire flurries: 2-3 snappy strikes in ~0.3-0.7 s, then a brief honey-gold breath, never a metronome
      if (flurryLeft <= 0) flurryLeft = 1 + Math.floor(rand(1, 3)); // 1-2 more strikes after this one
      flurryLeft--;
      const last = bursts[bursts.length - 1];
      nextBurst = flurryLeft > 0 ? rand(...FLURRY_GAP) : (last ? last.life - last.t : 0) + rand(...BREATH);
    }
  }
  flashLevel = 0;
  for (let i = bursts.length - 1; i >= 0; i--) {
    const b = bursts[i];
    b.t += dt;
    if (b.t >= b.life) {
      bursts.splice(i, 1);
      continue;
    }
    b.level = strikeLevel(b.wave, b.t); // hard strobe steps, no smoothing: instant snap-on, dips and restrikes
    flashLevel = Math.max(flashLevel, b.level);
    // per-hole ignition (leader hops): a hole snaps on (no ramp) the instant the arc reaches it
    let reached = 0;
    b.holes.forEach((h, j) => {
      const on = b.t - b.at[j];
      b.lit[j] = on < 0 ? 0 : b.level;
      if (on >= 0) reached++;
      if (on >= 0 && !b.sparked[j]) {
        b.sparked[j] = true;
        sparkHole(h);
      }
    });
    // re-jitter the live arcs every 16-22 ms (1-2 frames), and instantly whenever a new hop lands
    b.arcT -= dt;
    if (b.arcT <= 0 || reached !== b.reached) {
      b.arcT = rand(...REJITTER);
      b.reached = reached;
      b.arcs = [];
      for (const [from, to] of b.links) {
        if (b.t < b.at[to]) continue; // this hop has not fired yet
        const [ax, ay] = toScreen(HOLES[b.holes[from]][0], HOLES[b.holes[from]][1]);
        const [bx, by] = toScreen(HOLES[b.holes[to]][0], HOLES[b.holes[to]][1]);
        b.arcs.push(makeBolt(ax, ay, bx, by));
      }
      // cable-snap arc: from the lower-tier hole straight down onto the braided cable bundle, once that hole is lit
      b.snap = null;
      if (b.cable && b.t >= b.at[b.cable.j]) {
        const [ax, ay] = toScreen(HOLES[b.holes[b.cable.j]][0], HOLES[b.holes[b.cable.j]][1]);
        const [bx, by] = toScreen(b.cable.x, b.cable.y);
        b.snap = makeBolt(ax, ay, bx, by);
      }
    }
  }
}
// v1.2.18 full-core seam surge: a lit hole drives ALL 9 seams. The seam directly above and directly below it (n = 0)
// surge at 100 %, and the energy cascades through every other seam of the tower by how many seams lie between
// (SEAM_CASCADE[n]: 80 % -> 40 %). The whole inner hive flashes blue, brightest beside the sparking holes.
// Returns one { e, x } per seam: e = energy (0 when idle, so the seams stay honey-gold), x = normalized x of the
// strongest hole. The live crackle flicker is added at draw time.
const SEAM_CASCADE = [1, 0.8, 0.68, 0.58, 0.5, 0.44, 0.4];
// ==== Drawing the electricity — seams, pockets, bolts and the flood of light ====
function seamFlashes(list) {
  const out = SEAMS.map(() => ({ e: 0, x: 0.5 }));
  for (const b of list) {
    b.holes.forEach((h, j) => {
      const L = b.lit[j];
      if (!(L > 0.02)) return;
      const [hx, hy] = HOLES[h];
      const below = SEAMS.findIndex(([, sy]) => sy > hy); // first seam under the hole (the hole sits between below-1 and below)
      SEAMS.forEach(([, sy], k) => {
        const n = sy > hy ? k - below : below - 1 - k; // seams strictly between the hole and seam k
        const e = L * SEAM_CASCADE[Math.min(n, SEAM_CASCADE.length - 1)];
        if (e > out[k].e) out[k] = { e, x: hx };
      });
    });
  }
  return out;
}
// v1.2.18 Tesla seam crackle: an energized seam is NEVER one smooth uniform glowing bar (no RGB LED-strip look). Every
// frame it breaks into 2-7 jagged, uneven plasma pockets at random spots along its \___/ groove, each 4-16 % of the
// contour long, clustered and brightest right beside the sparking hole (t), with a hard random flicker per pocket.
// Returns [{ s0, s1, k }]: arc-length range 0..1 along the contour and the pocket's energy k (<= e).
const POCKET_LEN = [0.04, 0.16];
function crackPockets(e, t) {
  const out = [];
  const n = 2 + Math.floor(rand(0, 3 + 3 * e));
  for (let p = 0; p < n; p++) {
    const c = Math.random() < 0.6 ? clamp(t + rand(-0.2, 0.2), 0, 1) : Math.random();
    const half = rand(...POCKET_LEN) / 2;
    const near = 1 - Math.min(1, Math.abs(c - t) / 0.5);
    const k = e * (0.45 + 0.55 * near) * (Math.random() < 0.85 ? rand(0.75, 1) : rand(0.3, 0.6));
    out.push({ s0: clamp(c - half, 0, 1), s1: clamp(c + half, 0, 1), k });
  }
  return out;
}
function strokePts(g, pts) {
  g.beginPath();
  pts.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)));
  g.stroke();
}
const edgeClampPt = ([x, y], m) => [clamp(x, EDGE_PAD + m, Math.max(EDGE_PAD + m, W - EDGE_PAD - m)), clamp(y, EDGE_PAD + m, Math.max(EDGE_PAD + m, H - EDGE_PAD - m))];
/** Polyline piece of pts between arc-length fractions s0..s1 (cum = cumulative lengths, cum.at(-1) = total). */
function subPath(pts, cum, s0, s1) {
  const L = cum[cum.length - 1] || 1, a = s0 * L, b = s1 * L;
  const lerpAt = (d) => {
    let k = 1;
    while (k < cum.length - 1 && cum[k] < d) k++;
    const f = (d - cum[k - 1]) / (cum[k] - cum[k - 1] || 1);
    return [pts[k - 1][0] + (pts[k][0] - pts[k - 1][0]) * f, pts[k - 1][1] + (pts[k][1] - pts[k - 1][1]) * f];
  };
  const out = [lerpAt(a)];
  for (let k = 1; k < pts.length - 1; k++) if (cum[k] > a && cum[k] < b) out.push(pts[k]);
  out.push(lerpAt(b));
  return out;
}
/** Re-kink a polyline into a jagged crackle (every ~6 px, +-amp px). */
function crackle(pts, amp) {
  const out = [];
  for (let k = 0; k < pts.length - 1; k++) {
    const len = Math.hypot(pts[k + 1][0] - pts[k][0], pts[k + 1][1] - pts[k][1]);
    const seg = jagged(pts[k][0], pts[k][1], pts[k + 1][0], pts[k + 1][1], Math.max(2, Math.round(len / 6)), amp);
    out.push(...(k ? seg.slice(1) : seg));
  }
  return out;
}
function drawSeamFlashes(flashes) {
  el.lineJoin = "round";
  el.lineCap = "round";
  flashes.forEach((f, i) => {
    if (f.e < 0.02) return;
    const [xL, , , , , xR] = SEAM_HEX[i];
    const t = clamp((f.x - xL) / (xR - xL), 0.05, 0.95);
    const halo = 10 * hive.s + 4;
    const at = (m) => seamContour(i).map(([x, y]) => edgeClampPt(toScreen(x, y), m));
    const pts = at(halo / 2); // widest corona clamped by half its width inside the canvas
    const cum = [0];
    for (let k = 1; k < pts.length; k++)
      cum.push(cum[k - 1] + Math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1]));
    // broken, uneven plasma pockets re-rolled every frame: they jump, stutter and flash white inside royal-blue halos
    for (const { s0, s1, k } of crackPockets(f.e, t)) {
      if (k < 0.02 || s1 - s0 < 0.005) continue;
      const seg = crackle(subPath(pts, cum, s0, s1), 0.9 + 1.2 * hive.s);
      el.strokeStyle = eRgba("halo", 0.3 * k); el.lineWidth = halo; strokePts(el, seg);              // indigo-violet corona (#4f46e5)
      el.strokeStyle = eRgba("deep", 0.5 * k);
      el.lineWidth = halo * 0.55;
      strokePts(el, seg);       // deep royal-blue body (#1d4ed8)
      el.strokeStyle = eRgba("blue", 0.9 * k);
      el.lineWidth = 2.6 * hive.s + 1.2;
      strokePts(el, seg); // vivid electric-blue plasma (#3b82f6)
      el.strokeStyle = eRgba("core", 0.98 * k); el.lineWidth = 1.6; strokePts(el, seg);              // blinding white-hot core (#ffffff)
      // crackling micro-arcs leaping out of the crack
      if (Math.random() < 0.6) {
        const [px, py] = seg[Math.floor(Math.random() * seg.length)];
        const arc = jagged(px, py, px + rand(-14, 14) * hive.s, py + rand(-10, 10) * hive.s, 3, 2 * hive.s + 0.6);
        el.strokeStyle = eRgba("light", 0.85 * k);
        el.lineWidth = 2.4;
        strokePts(el, arc);
        el.strokeStyle = eRgba("core", 0.95 * k); el.lineWidth = 1.2; strokePts(el, arc);
      }
    }
  });
  el.lineCap = "butt";
}
/**
 * Bold Tesla bolt: wide indigo-violet corona -> royal-blue -> crisp vivid electric blue -> a fat blinding white-hot
 * plasma core (2.4 px main, 1.4 px branches) so it reads as white-hot electricity with an electric-blue corona.
 */
function drawBolt(arc, AL) {
  el.strokeStyle = eRgba("halo", 0.24 * AL); el.lineWidth = 12; strokePts(el, arc.main);
  el.strokeStyle = eRgba("royal", 0.55 * AL); el.lineWidth = 7; strokePts(el, arc.main);
  el.strokeStyle = eRgba("blue", 0.95 * AL); el.lineWidth = 4.6; strokePts(el, arc.main);
  el.strokeStyle = eRgba("core", AL); el.lineWidth = 2.4; strokePts(el, arc.main);
  for (const br of arc.branches) {
    el.strokeStyle = eRgba("royal", 0.6 * AL); el.lineWidth = 3.6; strokePts(el, br);
    el.strokeStyle = eRgba("blue", 0.9 * AL); el.lineWidth = 2.6; strokePts(el, br);
    el.strokeStyle = eRgba("core", 0.97 * AL); el.lineWidth = 1.4; strokePts(el, br);
  }
}
// v1.2.18 whole-hive overpower: for the split second of every strike ALL 9 \___/ seam grooves (outer-left \ through
// the front ___ to outer-right /) and ALL 26 drilled holes flood with source-over electric blue + blue-white light,
// 78-98 % opaque inside the cracks and holes, so the baked-in honey-gold is overpowered across the left, front and
// right faces. Hottest on the seams beside the sparking holes (relative seam energy), and the flood line is
// re-jittered every frame so it stays live plasma, never a flat neon strip (the crackle pockets ride on top).
// It scales with --flash, so it strobes with every stroke / dip / restrike and is gone the instant the strike ends.
const FLOOD_ALPHA = [0.78, 0.98];
function drawHiveFlood(flashes, flash) {
  if (flash < 0.02) return;
  const top = Math.max(1e-6, ...flashes.map((f) => f.e));
  const halo = 10 * hive.s + 4;
  el.lineJoin = "round";
  el.lineCap = "round";
  flashes.forEach((f, i) => {
    const a = flash * (FLOOD_ALPHA[0] + (FLOOD_ALPHA[1] - FLOOD_ALPHA[0]) * clamp(f.e / top, 0, 1));
    const groove = crackle(seamContour(i).map(([x, y]) => edgeClampPt(toScreen(x, y), halo / 2)), 0.5 + 0.6 * hive.s);
    el.strokeStyle = eRgba("blue", 0.5 * a);
    el.lineWidth = halo;
    strokePts(el, groove);              // electric-blue spill (#3b82f6)
    el.strokeStyle = eRgba("light", a);
    el.lineWidth = 5 * hive.s + 1.8;
    strokePts(el, groove);       // vivid blue-white flood (#60a5fa)
    el.strokeStyle = eRgba("ice", 0.55 * a); el.lineWidth = 1.2; strokePts(el, groove);              // white-hot shimmer (#f4f9ff)
  });
  const ha = flash * FLOOD_ALPHA[1];
  for (const [x, y, face] of HOLES) {
    const [hx, hy] = toScreen(x, y);
    const r = edgeSafe(hx, hy, (face === 0 ? 15 : 11) * hive.s + 3);
    const g = el.createRadialGradient(hx, hy, 0, hx, hy, r);
    g.addColorStop(0, eRgba("ice", ha));
    g.addColorStop(0.3, eRgba("light", 0.92 * ha));
    g.addColorStop(0.6, eRgba("blue", 0.78 * ha));
    g.addColorStop(1, eRgba("royal", 0));
    el.fillStyle = g;
    el.beginPath();
    el.arc(hx, hy, r, 0, Math.PI * 2);
    el.fill();
  }
  el.lineCap = "butt";
}
function drawLight(sec, pulse, dt) {
  fx.globalCompositeOperation = "lighter";
  // hive core glow (screen-blended over the tower by the #fx-canvas)
  const [cx, cy] = toScreen(TOWER_CENTER[0], TOWER_CENTER[1]);
  const cr = edgeSafe(cx, cy, 0.34 * hive.w);
  const core = fx.createRadialGradient(cx, cy, 0, cx, cy, cr);
  // v1.2.18 whole-hive overpower: every gold glow on this canvas ducks to 12 % at full --flash (same as the CSS --duck)
  // and snaps straight back when the strike ends; the burst flash itself is blue-white on #elec-canvas
  const duck = 1 - 0.88 * flashLevel;
  const ca = (0.1 + 0.12 * pulse) * duck;
  core.addColorStop(0, `rgba(255,224,102,${ca.toFixed(3)})`); core.addColorStop(0.5, `rgba(255,168,34,${(ca * 0.55).toFixed(3)})`); core.addColorStop(1, "rgba(255,115,0,0)");
  fx.fillStyle = core;
  fx.beginPath();
  fx.arc(cx, cy, cr, 0, Math.PI * 2);
  fx.fill();
  // seam bloom
  const sa = (0.1 + 0.16 * pulse) * duck;
  for (const [x, y] of SEAMS) {
    const [sx, sy] = toScreen(x, y);
    fx.save();
    fx.translate(sx, sy);
    fx.scale(1, 0.12);
    const g = fx.createRadialGradient(0, 0, 0, 0, 0, 0.14 * hive.w);
    g.addColorStop(0, `rgba(255,236,160,${sa.toFixed(3)})`); g.addColorStop(1, "rgba(255,168,34,0)");
    fx.fillStyle = g;
    fx.beginPath();
    fx.arc(0, 0, 0.14 * hive.w, 0, Math.PI * 2);
    fx.fill();
    fx.restore();
  }
  // steady ember glow in every hole
  for (const [x, y, face] of HOLES) {
    const [hx, hy] = toScreen(x, y);
    const r = edgeSafe(hx, hy, (face === 0 ? 16 : 11) * hive.s);
    const g = fx.createRadialGradient(hx, hy, 0, hx, hy, r);
    g.addColorStop(0, `rgba(255,224,102,${((0.16 + 0.14 * pulse) * duck).toFixed(3)})`); g.addColorStop(1, "rgba(255,168,34,0)");
    fx.fillStyle = g;
    fx.beginPath();
    fx.arc(hx, hy, r, 0, Math.PI * 2);
    fx.fill();
  }
  fx.globalCompositeOperation = "source-over";
  drawElectric(dt);
  stage.style.setProperty("--flash", flashLevel.toFixed(3));
  stage.style.setProperty("--pulse", pulse.toFixed(3));
}
// v1.2.18 electric layer: normal source-over alpha on #elec-canvas (never screen / lighter), so the blue stays blue.
function drawElectric(dt) {
  el.globalCompositeOperation = "source-over";
  // all 9 \___/ seam grooves + all 26 holes flood electric blue-white (overpowering the gold), then crackle with
  // broken white-hot plasma pockets along the real stepped hex outline, brightest beside the sparking holes.
  // Every point is clamped EDGE_PAD (+ half the stroke) inside the canvas.
  const flashes = seamFlashes(bursts);
  drawHiveFlood(flashes, flashLevel);
  drawSeamFlashes(flashes);
  // v1.2.18 Tesla bursts: bold hole-to-hole lightning, the cable-snap arc, and royal-blue flares + white-hot crackle
  // in ONLY the holes of each live burst group
  for (const b of bursts) {
    if (b.level < 0.02) continue;
    el.lineJoin = "round";
    el.lineCap = "round";
    const AL = b.level;
    for (const arc of b.arcs) drawBolt(arc, AL);
    if (b.snap) {
      // dramatic branching arc snapping down from the lower-tier hole onto the braided cable bundle + impact flash
      const SL = b.lit[b.cable.j];
      drawBolt(b.snap, SL);
      const [cx, cy] = b.snap.main[b.snap.main.length - 1];
      const r = edgeSafe(cx, cy, 22 * hive.s + 6);
      const g = el.createRadialGradient(cx, cy, 0, cx, cy, r);
      g.addColorStop(0, eRgba("core", 0.95 * SL));
      g.addColorStop(0.15, eRgba("light", 0.8 * SL));
      g.addColorStop(0.45, eRgba("royal", 0.35 * SL));
      g.addColorStop(1, eRgba("halo", 0));
      el.fillStyle = g;
      el.beginPath();
      el.arc(cx, cy, r, 0, Math.PI * 2);
      el.fill();
    }
    b.holes.forEach((i, j) => {
      const L = b.lit[j];
      if (L < 0.02) return;
      const [hx, hy] = toScreen(HOLES[i][0], HOLES[i][1]);
      // wide royal-blue / indigo-violet ionized bloom over the stepped faces + a white-hot flare in the hole itself
      const R = edgeSafe(hx, hy, (78 + 40 * L) * hive.s);
      const halo = el.createRadialGradient(hx, hy, 0, hx, hy, R);
      halo.addColorStop(0, eRgba("deep", 0.34 * L));
      halo.addColorStop(0.45, eRgba("halo", 0.14 * L));
      halo.addColorStop(1, eRgba("halo", 0));
      el.fillStyle = halo;
      el.beginPath();
      el.arc(hx, hy, R, 0, Math.PI * 2);
      el.fill();
      const r = edgeSafe(hx, hy, (36 + 26 * L) * hive.s);
      const g = el.createRadialGradient(hx, hy, 0, hx, hy, r);
      g.addColorStop(0, eRgba("core", L));
      g.addColorStop(0.12, eRgba("ice", 0.97 * L));
      g.addColorStop(0.22, eRgba("light", 0.92 * L));
      g.addColorStop(0.36, eRgba("blue", 0.78 * L));
      g.addColorStop(0.58, eRgba("royal", 0.36 * L));
      g.addColorStop(1, eRgba("halo", 0));
      el.fillStyle = g;
      el.beginPath();
      el.arc(hx, hy, r, 0, Math.PI * 2);
      el.fill();
      // high-energy crackle inside the hole (white-hot filaments)
      const cr2 = 6 * hive.s + 2;
      el.strokeStyle = eRgba("core", L); el.lineWidth = 1.6;
      for (let k = 0; k < 3; k++) {
        const a0 = rand(0, Math.PI * 2);
        strokePts(el, jagged(hx + Math.cos(a0) * cr2, hy + Math.sin(a0) * cr2, hx - Math.cos(a0) * cr2 * rand(0.2, 1), hy - Math.sin(a0) * cr2 * rand(0.2, 1), 3, 2));
      }
      // tiny electric-blue micro-spark streaks around the hole rim
      if (L > 0.35) {
        el.strokeStyle = eRgba("light", 0.95 * L);
        el.lineWidth = 1.1;
        for (let k = 0; k < 2; k++) {
          const a0 = rand(0, Math.PI * 2), r0 = cr2 * 0.8, r1 = cr2 + rand(4, 12) * hive.s * 2;
          strokePts(el, jagged(hx + Math.cos(a0) * r0, hy + Math.sin(a0) * r0, hx + Math.cos(a0) * r1, hy + Math.sin(a0) * r1, 3, 1.6));
        }
      }
    });
  }
  // flying pinpoint sparks: royal-blue tail + crisp pure-white core, curving slightly downward under gravity
  for (let i = sparks.length - 1; i >= 0; i--) {
    const s = sparks[i];
    s.life -= dt * s.decay;
    if (s.life <= 0) {
      sparks.splice(i, 1);
      continue;
    }
    s.vy += SPARK_GRAVITY * dt; s.vx *= 1 - 2.2 * dt; s.vy *= 1 - 1.2 * dt;
    const px = s.x, py = s.y;
    s.x += s.vx * dt;
    s.y += s.vy * dt;
    const tx = px - s.vx * 0.03, ty = py - s.vy * 0.03;
    el.strokeStyle = eRgba(s.tail, 0.8 * s.life); el.lineWidth = 2.6;
    el.beginPath(); el.moveTo(tx, ty); el.lineTo(s.x, s.y); el.stroke();
    el.strokeStyle = eRgba(s.tint, s.life); el.lineWidth = 1.5;
    el.beginPath(); el.moveTo((s.x + px) / 2, (s.y + py) / 2); el.lineTo(s.x, s.y); el.stroke();
    el.fillStyle = eRgba(s.tint, s.life); el.beginPath(); el.arc(s.x, s.y, 1.3, 0, Math.PI * 2); el.fill();
  }
  el.lineCap = "butt";
}

// ---------------------------------------------------------------- animated dripping honey
// Drops form, stretch, fall and ripple. Keep the line above as it is: a test uses it as a landmark.
const HONEY_G = 520; // image px / s^2 (viscous honey sliding down its strand)
const ripples = [];
const splashes = [];
function makeDrip(def, free) {
  return { def, free, phase: "wait", t: 0, wait: rand(0, 0.9), form: rand(0.9, 1.9), rMax: free ? rand(7, 9) : rand(9, 12.5), y: 0, v: 0, thread: 1 };
}
const drips = [...SPOUTS.map((d) => makeDrip(d, false)), ...FLOOR_DRIPS.map((d) => makeDrip(d, true))];
function drawDrop(x, y, r, stretch, alpha) {
  if (r < 0.4) return;
  ctx.globalAlpha = alpha;
  ctx.beginPath();
  ctx.moveTo(x, y - r - stretch);
  ctx.bezierCurveTo(x + r * 0.3, y - r - stretch * 0.5, x + r, y - r * 0.7, x + r, y);
  ctx.arc(x, y, r, 0, Math.PI, false);
  ctx.bezierCurveTo(x - r, y - r * 0.7, x - r * 0.3, y - r - stretch * 0.5, x, y - r - stretch);
  const g = ctx.createRadialGradient(x - r * 0.3, y - r * 0.3, 0, x, y, r * 1.25);
  g.addColorStop(0, "#ffe58a");
  g.addColorStop(0.45, "#f6a91f");
  g.addColorStop(0.85, "#b8620a");
  g.addColorStop(1, "rgba(140,70,5,.92)");
  ctx.fillStyle = g;
  ctx.fill();
  // specular white highlight + warm rim light
  ctx.fillStyle = "rgba(255,255,255,.92)";
  ctx.beginPath(); ctx.ellipse(x - r * 0.36, y - r * 0.32, Math.max(0.5, r * 0.3), Math.max(0.4, r * 0.2), -0.5, 0, Math.PI * 2); ctx.fill();
  ctx.strokeStyle = "rgba(255,236,170,.55)";
  ctx.lineWidth = Math.max(0.5, r * 0.16);
  ctx.beginPath();
  ctx.arc(x, y, r * 0.78, 0.15 * Math.PI, 0.6 * Math.PI);
  ctx.stroke();
  ctx.globalAlpha = 1;
}
function updateDrips(dt) {
  for (const d of drips) {
    const [x0, y0, x1, y1] = d.def;
    const total = (y1 - y0) * IMG_H; // fall distance in image px
    d.t += dt;
    if (d.phase === "wait") {
      if (d.t >= d.wait) {
        d.phase = "form";
        d.t = 0;
      }
      continue;
    }
    if (d.phase === "form") { if (d.t >= d.form) { d.phase = "fall"; d.t = 0; d.y = 0; d.v = 0; d.thread = 1; } continue; }
    if (d.phase === "fall") {
      d.v += HONEY_G * dt;
      d.y += d.v * dt;
      d.thread = Math.max(0, d.thread - dt * (d.y > total * 0.4 ? 5 : 0.6));
      if (d.y >= total) {
        if (!d.free) {
          const [, , , , px, py, pr] = d.def;
          ripples.push({ x: px, y: py, r: pr, t: 0 }, { x: px, y: py, r: pr, t: -0.2 });
          for (let k = 0; k < 3; k++) splashes.push({ x: x1, y: y1, vx: rand(-40, 40), vy: rand(-70, -30), life: 1 });
        }
        d.phase = "wait";
        d.t = 0;
        d.wait = rand(0.1, 0.8);
        d.form = rand(0.9, 1.9);
      }
    }
  }
}
function drawHoney(sec, dt) {
  const s = hive.s;
  // glossy travelling glints along the honey strands
  for (let i = 0; i < STRANDS.length; i++) {
    const [x, y0, y1] = STRANDS[i];
    const period = 2.4 + i * 0.45;
    const ph = ((sec + i * 0.73) % period) / period;
    if (ph > 0.75) continue;
    const k = ph / 0.75;
    const [sx, sy] = toScreen(x, y0 + (y1 - y0) * k);
    const len = 12 * s + 4, a = Math.sin(k * Math.PI) * 0.6;
    const g = ctx.createLinearGradient(sx, sy - len, sx, sy + len);
    g.addColorStop(0, "rgba(255,240,200,0)");
    g.addColorStop(0.5, `rgba(255,248,222,${a.toFixed(3)})`);
    g.addColorStop(1, "rgba(255,240,200,0)");
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.ellipse(sx, sy, 1.4, len, 0, 0, Math.PI * 2);
    ctx.fill();
  }
  // gentle golden ripple rings on the floor pools
  for (let i = ripples.length - 1; i >= 0; i--) {
    const rp = ripples[i];
    rp.t += dt;
    if (rp.t > 1.1) {
      ripples.splice(i, 1);
      continue;
    }
    if (rp.t < 0) continue;
    const k = rp.t / 1.1, [px, py] = toScreen(rp.x, rp.y), rr = (0.25 + 1.15 * k) * rp.r * hive.w;
    ctx.strokeStyle = `rgba(255,226,140,${(0.7 * (1 - k)).toFixed(3)})`;
    ctx.lineWidth = 1.2 * (1 - k) + 0.4;
    ctx.beginPath(); ctx.ellipse(px, py, rr, rr * 0.36, 0, 0, Math.PI * 2); ctx.stroke();
  }
  for (let i = splashes.length - 1; i >= 0; i--) {
    const sp = splashes[i];
    sp.life -= dt * 2.6;
    if (sp.life <= 0) {
      splashes.splice(i, 1);
      continue;
    }
    sp.vy += 260 * dt;
    sp.x += (sp.vx * dt) / hive.w;
    sp.y += (sp.vy * dt) / hive.h;
    const [px, py] = toScreen(sp.x, sp.y);
    ctx.fillStyle = `rgba(255,196,70,${sp.life.toFixed(3)})`;
    ctx.beginPath();
    ctx.arc(px, py, 1.1, 0, Math.PI * 2);
    ctx.fill();
  }
  // forming / swelling / falling drops + their thin stretching golden strands
  for (const d of drips) {
    if (d.phase === "wait") continue;
    const [x0, y0, x1, y1] = d.def;
    const [sx, sy] = toScreen(x0, y0);
    const rMax = d.rMax * s;
    if (d.phase === "form") {
      const k = d.t / d.form, e = k * k * (3 - 2 * k);
      const r = rMax * (0.25 + 0.75 * e), stretch = rMax * 1.6 * e * e;
      drawDrop(sx, sy + r * 0.6 + stretch, r, stretch, 0.97);
      continue;
    }
    const total = (y1 - y0) * IMG_H, k = Math.min(1, d.y / total);
    const [dx, dy] = toScreen(x0 + (x1 - x0) * k, y0 + (d.y / IMG_H));
    const vel = clamp(d.v / 400, 0, 1);
    const r = rMax * (1 - 0.18 * vel), stretch = rMax * (0.9 + 1.6 * vel);
    if (d.thread > 0.02) {
      const g = ctx.createLinearGradient(sx, sy, dx, dy);
      g.addColorStop(0, `rgba(255,190,60,${(0.85 * d.thread).toFixed(3)})`);
      g.addColorStop(1, `rgba(235,150,30,${(0.6 * d.thread).toFixed(3)})`);
      ctx.strokeStyle = g;
      ctx.lineWidth = Math.max(0.5, rMax * 0.42 * d.thread);
      ctx.beginPath();
      ctx.moveTo(sx, sy);
      ctx.quadraticCurveTo(sx + (dx - sx) * 0.6, sy + (dy - sy) * 0.5, dx, dy - r - stretch * 0.6);
      ctx.stroke();
    }
    const fade = d.free ? clamp((1 - k) / 0.25, 0, 1) : 1;
    drawDrop(dx, dy, r, stretch, 0.97 * fade);
  }
}

// ==== Bee sprites — two tiny pixel pictures per direction ====
// 11 x 7 px, facing right. k charcoal, y gold, h gold highlight, e eye, w wing, v wing edge.
const BEE_UP = [
  "....v..v...",
  "...wv.wv...",
  "...wwwww...",
  "..hhkhhkkk.",
  ".kyykyykkek",
  "..yykyykkk.",
  "...k...k...",
];
const BEE_DOWN = [
  "...........",
  "...........",
  "..vwwwwv...",
  "..hwwwwkkk.",
  ".kyykyykkek",
  "..yykyykkk.",
  "...k...k...",
];
const PAL = { k: "#2b2017", y: "#f2b33d", h: "#ffd877", e: "#fff6dc", w: "rgba(255,255,255,0.55)", v: "rgba(255,255,255,0.85)" };
function makeSprite(rows, flip) {
  const c = document.createElement("canvas");
  c.width = rows[0].length;
  c.height = rows.length;
  const g = c.getContext("2d");
  rows.forEach((row, y) => [...row].forEach((ch, x) => {
    if (!PAL[ch]) return;
    g.fillStyle = PAL[ch];
    g.fillRect(flip ? row.length - 1 - x : x, y, 1, 1);
  }));
  return c;
}
const SPRITES = { up: [makeSprite(BEE_UP, false), makeSprite(BEE_UP, true)], down: [makeSprite(BEE_DOWN, false), makeSprite(BEE_DOWN, true)] };

// ==== Bees in flight — window edge to hole and back, plus close camera flybys ====
const BEE_COUNT = 18;
// v1.2.17: the splash covers the whole monitor, so bees travel much farther on wide / ultrawide screens (2560 x 1440,
// 5120 x 1440). Their speed scales with the viewport diagonal (1.0 at the old 1240 x 860 window, capped at 3.2x) and
// every trip is clamped to a lively duration, so they never crawl across a huge screen.
const BASE_DIAG = Math.hypot(1240, 860);
const travelScale = () => clamp(Math.hypot(W, H) / BASE_DIAG, 1, 3.2);
const BEE_MIN_DUR = 0.9, BEE_MAX_DUR = 4.2, ZOOM_MAX_DUR = 2.6;

function edgePoint() {
  const side = pick(["left", "right", "top", "bottom"]);
  const m = 24;
  if (side === "left") return [-m, rand(H * 0.05, H * 0.95)];
  if (side === "right") return [W + m, rand(H * 0.05, H * 0.95)];
  if (side === "top") return [rand(W * 0.05, W * 0.95), -m];
  return [rand(W * 0.05, W * 0.95), H + m];
}
function bezier(p0, p1, p2, p3, t) {
  const u = 1 - t;
  return [
    u * u * u * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t * t * t * p3[0],
    u * u * u * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t * t * t * p3[1],
  ];
}

class Bee {
  constructor(i) {
    this.trail = [];
    this.flap = rand(0, 1);
    this.flapHz = rand(20, 28);
    this.wobble = rand(0, Math.PI * 2);
    this.state = "wait";
    this.timer = rand(0, 2.4) + i * 0.06; // staggered start: never a synchronized march
    this.pos = [-100, -100];
    this.alpha = 0;
    this.scale = 1;
    this.face = 0;
    this.z = 400;
  }
  plan(inbound) {
    const hole = pick(HOLES);
    const [hx, hy] = toScreen(hole[0], hole[1]);
    // approach / leave the hole from outside the tower face it sits on
    const out = hole[2] === 0
      ? [rand(-0.5, 0.5), rand(0.35, 1)]
      : [hole[2] * rand(0.7, 1), rand(-0.6, 0.6)];
    const n = Math.hypot(out[0], out[1]) || 1;
    const reach = rand(55, 140);
    const near = [hx + (out[0] / n) * reach, hy + (out[1] / n) * reach];
    const edge = edgePoint();
    const mid = [(edge[0] + near[0]) / 2 + rand(-160, 160), (edge[1] + near[1]) / 2 + rand(-120, 120)];
    this.path = inbound ? [edge, mid, near, [hx, hy]] : [[hx, hy], near, mid, edge];
    const len = Math.hypot(edge[0] - hx, edge[1] - hy) * 1.25;
    this.dur = clamp(len / (rand(180, 360) * travelScale()), BEE_MIN_DUR, BEE_MAX_DUR); // fast, varied speeds (px/s), scaled to the screen
    this.t = 0;
    this.inbound = inbound;
    this.depth = rand(0.85, 1.25);
  }
  update(dt) {
    if (this.state === "wait") {
      this.timer -= dt;
      if (this.timer <= 0) {
        this.plan(true);
        this.state = "fly";
        this.trail = [];
      }
      return;
    }
    if (this.state === "inside") {
      this.timer -= dt;
      if (this.timer <= 0) {
        this.plan(false);
        this.state = "fly";
        this.trail = [];
      }
      return;
    }
    this.t = Math.min(1, this.t + dt / this.dur);
    const e = this.t < 0.5 ? 2 * this.t * this.t : 1 - Math.pow(-2 * this.t + 2, 2) / 2; // ease in-out
    const p = bezier(...this.path, e);
    const prev = this.pos;
    this.wobble += dt * rand(6, 10);
    const amp = 2.4 * Math.sin(this.t * Math.PI);
    this.pos = [p[0] + Math.cos(this.wobble) * amp, p[1] + Math.sin(this.wobble * 1.3) * amp];
    const dx = this.pos[0] - prev[0];
    if (Math.abs(dx) > 0.05) this.face = dx < 0 ? 1 : 0;
    // closer to the hole = farther away / smaller, and the bee fades as it slips inside
    const atHole = this.inbound ? this.t : 1 - this.t;
    this.scale = this.depth * (1 - 0.3 * atHole * atHole);
    this.z = 160 + 520 * atHole; // virtual camera distance for the flyby audio
    this.alpha = atHole > 0.94 ? Math.max(0, (1 - atHole) / 0.06) : Math.min(1, (1 - atHole) * 8 + 0.4);
    this.trail.push([this.pos[0], this.pos[1]]);
    if (this.trail.length > 22) this.trail.shift();
    if (this.t >= 1) {
      if (this.inbound) {
        this.state = "inside";
        this.timer = rand(0.3, 1.8);
        this.alpha = 0;
      } else {
        this.state = "wait";
        this.timer = rand(0.1, 1.2);
      }
      this.trail = [];
    }
  }
}
// A bee darting right past the camera: big, very fast, nearly straight across the whole viewport.
class Zoomer {
  constructor() {
    this.state = "wait";
    this.timer = rand(0.8, 2.2);
    this.trail = [];
    this.flap = 0;
    this.flapHz = 30;
    this.depth = 2;
    this.alpha = 0;
    this.pos = [-100, -100];
    this.face = 0;
    this.scale = 2;
    this.z = 600;
  }
  update(dt) {
    if (this.state === "wait") {
      this.timer -= dt;
      if (this.timer > 0) return;
      const ltr = Math.random() < 0.5, y0 = rand(H * 0.1, H * 0.9), y1 = rand(H * 0.1, H * 0.9);
      const a = [ltr ? -40 : W + 40, y0], b = [ltr ? W + 40 : -40, y1];
      this.path = [a, [W * (ltr ? 0.35 : 0.65), rand(0, H)], [W * (ltr ? 0.65 : 0.35), rand(0, H)], b];
      this.dur = Math.min(ZOOM_MAX_DUR, (W + 80) / (rand(520, 780) * travelScale())); this.t = 0; this.state = "fly"; this.trail = [];
      this.scale = Math.random() < 0.5 ? 3 : 2;
      this.face = ltr ? 0 : 1;
      this.zMin = rand(40, 90);
    }
    this.t = Math.min(1, this.t + dt / this.dur);
    this.pos = bezier(...this.path, this.t);
    this.alpha = Math.min(1, Math.sin(this.t * Math.PI) * 3);
    this.z = this.zMin + 900 * Math.abs(this.t - 0.5); // closest approach at mid-flight
    this.trail.push([this.pos[0], this.pos[1]]);
    if (this.trail.length > 14) this.trail.shift();
    if (this.t >= 1) {
      this.state = "wait";
      this.timer = REDUCED ? 1e9 : rand(2.6, 6.2);
      this.trail = [];
    }
  }
}
const bees = Array.from({ length: BEE_COUNT }, (_, i) => new Bee(i));
const zoomers = [new Zoomer()];

// faint golden dust motes shed by the trails
const motes = [];

function drawTrail(b) {
  const tr = b.trail;
  if (tr.length < 3) return;
  // keep only the last ~35-60 px of path
  let len = 0;
  let start = tr.length - 1;
  const maxLen = 38 + 20 * b.depth;
  for (let i = tr.length - 1; i > 0; i--) {
    len += Math.hypot(tr[i][0] - tr[i - 1][0], tr[i][1] - tr[i - 1][1]);
    start = i - 1;
    if (len > maxLen) break;
  }
  const n = tr.length - 1 - start;
  for (let i = start + 1; i < tr.length; i++) {
    const k = (i - start) / n; // 0 tail -> 1 head
    ctx.strokeStyle = `rgba(255, 206, 112, ${(0.28 * k * k * b.alpha).toFixed(3)})`;
    ctx.lineWidth = 0.35 + 1.05 * k;
    ctx.beginPath();
    ctx.moveTo(tr[i - 1][0], tr[i - 1][1]);
    ctx.lineTo(tr[i][0], tr[i][1]);
    ctx.stroke();
  }
  if (Math.random() < 0.05 && b.alpha > 0.5) {
    const p = tr[Math.max(0, start)];
    motes.push({ x: p[0], y: p[1], vx: rand(-6, 6), vy: rand(2, 10), life: 1 });
  }
}
function drawMotes(dt) {
  for (let i = motes.length - 1; i >= 0; i--) {
    const m = motes[i];
    m.life -= dt * 1.4;
    m.x += m.vx * dt;
    m.y += m.vy * dt;
    if (m.life <= 0) {
      motes.splice(i, 1);
      continue;
    }
    ctx.fillStyle = `rgba(255, 220, 140, ${(0.45 * m.life).toFixed(3)})`;
    ctx.fillRect(Math.round(m.x), Math.round(m.y), 1, 1);
  }
}
function drawBee(b) {
  if (b.state !== "fly" || b.alpha <= 0.01) return;
  const frame = (b.flap % 1) < 0.5 ? "up" : "down";
  const spr = SPRITES[frame][b.face];
  const s = Math.max(1, Math.round(b.scale)); // integer pixel scale keeps the sprite crisp
  const w = spr.width * s, h = spr.height * s;
  ctx.globalAlpha = b.alpha;
  ctx.drawImage(spr, Math.round(b.pos[0] - w / 2), Math.round(b.pos[1] - h / 2), w, h);
  ctx.globalAlpha = 1;
}

// ==== Frame loop — one draw order for every layer ====
let last = performance.now();
let running = true;
function frame(now) {
  if (!running) return;
  requestAnimationFrame(frame);
  const dt = Math.min(0.05, (now - last) / 1000);
  last = now;
  const sec = now / 1000, pulse = pulseAt(sec);
  updateBursts(dt);
  updateDrips(dt);
  for (const c of [fx, el, ctx]) { c.setTransform(dpr, 0, 0, dpr, 0, 0); c.clearRect(0, 0, W, H); c.lineCap = "round"; }
  drawLight(sec, pulse, dt);
  ctx.imageSmoothingEnabled = true;
  drawFloorReflection(sec, pulse, flashLevel, bursts);
  drawHoney(sec, dt);
  ctx.imageSmoothingEnabled = false;
  const fliers = [...bees, ...zoomers];
  for (const b of fliers) {
    b.update(dt);
    b.flap += dt * b.flapHz;
    drawTrail(b);
  }
  drawMotes(dt);
  for (const b of fliers) drawBee(b);
  updateAudio(dt);
}

// ==== Sound — a warm hum and flybys that follow the bees on screen ====
// ---------------------------------------------------------------- layered multi-bee hive soundscape (Web Audio)
// Warm distant colony hum (detuned, filtered, breathing voices) + close / mid / far flyby voices bound to the bees on
// screen: StereoPannerNode L/R panning, true Doppler pitch shift from the radial velocity towards the listener,
// distance-attenuated low-pass + gain envelope. A DynamicsCompressor keeps it soft and never clipping;
// the master fader sits after it so compressor make-up gain cannot raise the final level.
const HIVE_GAIN = 0.008;      // v1.2.12: ~73% below v1.2.11 (0.03) -> a whisper-quiet background hive hum
const CLIP_GAIN = 0.006;      // v1.2.12: ~67% below 0.018; optional user clip (web/assets/bee_buzz.ogg|mp3|wav, see docs/FAQ.md)
const SOUND_SPEED = 1150;     // px/s in the scene's scale: bee darts give a clearly audible but natural Doppler
const LAYERS = [
  { layer: "close", maxGain: 0.35, ref: 140 },
  { layer: "mid", maxGain: 0.3, ref: 220 },
  { layer: "far", maxGain: 0.18, ref: 320 },
];
let audio = null;
let muted = (() => { try { return localStorage.getItem("hmd_splash_muted") === "1"; } catch { return false; } })();

function noiseBuffer(ac, secs) {
  const len = Math.floor(ac.sampleRate * secs), buf = ac.createBuffer(1, len, ac.sampleRate), ch = buf.getChannelData(0);
  let l = 0;
  for (let i = 0; i < len; i++) {
    l = l * 0.82 + (Math.random() * 2 - 1) * 0.18;
    ch[i] = l * 2.2;
  }
  return buf;
}
function wingWave(ac) {
  // honeybee wing-buzz harmonics: strong fundamental + 2nd/3rd, a soft comb of upper partials
  const N = 18, real = new Float32Array(N), imag = new Float32Array(N);
  for (let n = 1; n < N; n++)
    imag[n] = n === 1 ? 1 : n === 2 ? 0.72 : n === 3 ? 0.48 : (0.75 / Math.pow(n, 1.2)) * (n % 2 ? 1 : 0.7);
  return ac.createPeriodicWave(real, imag);
}
function buildHiveSoundscape(ac) {
  // gain staging (v1.2.12): voices -> mix -> soften -> comp -> master -> destination. master sits strictly AFTER the
  // compressor so the compressor's automatic make-up gain can never lift the final output above HIVE_GAIN.
  const mix = ac.createGain(); mix.gain.value = 1;
  const master = ac.createGain();
  master.gain.value = 0;
  const comp = ac.createDynamicsCompressor();
  comp.threshold.value = -20;
  comp.knee.value = 14;
  comp.ratio.value = 4;
  comp.attack.value = 0.008;
  comp.release.value = 0.3;
  // gentle high-shelf on the bus takes the harsh edge off the wing harmonics, keeping the hum warm
  const soften = ac.createBiquadFilter(); soften.type = "highshelf"; soften.frequency.value = 2400; soften.gain.value = -4;
  mix.connect(soften).connect(comp);
  comp.connect(master).connect(ac.destination);
  const wave = wingWave(ac), nbuf = noiseBuffer(ac, 2.5);
  const starts = [];
  const lfo = (hz, depth, target) => {
    const o = ac.createOscillator();
    o.frequency.value = hz;
    const g = ac.createGain();
    g.gain.value = depth;
    o.connect(g).connect(target);
    starts.push(o);
    return o;
  };

  // --- warm distant colony hum: 6 slightly detuned wing voices breathing organically
  const colony = ac.createGain();
  colony.gain.value = 0.5;
  const colonyLp = ac.createBiquadFilter();
  colonyLp.type = "lowpass";
  colonyLp.frequency.value = 700;
  colonyLp.Q.value = 0.5;
  const colonyForm = ac.createBiquadFilter();
  colonyForm.type = "peaking";
  colonyForm.frequency.value = 470;
  colonyForm.Q.value = 1.1;
  colonyForm.gain.value = 5;
  colony.connect(colonyForm).connect(colonyLp).connect(mix);
  for (let i = 0; i < 6; i++) {
    const o = ac.createOscillator(); o.setPeriodicWave(wave); o.frequency.value = 200 + i * 9.5 + rand(-3, 3);
    lfo(rand(0.06, 0.21), rand(3, 8), o.frequency);           // slow organic pitch drift
    const g = ac.createGain();
    g.gain.value = 0.045;
    lfo(rand(0.1, 0.28), 0.022, g.gain);                        // breathing swell
    const p = ac.createStereoPanner(); p.pan.value = -0.6 + (1.2 * i) / 5;
    o.connect(g).connect(p).connect(colony);
    starts.push(o);
  }
  const rustle = ac.createBufferSource();
  rustle.buffer = nbuf;
  rustle.loop = true;
  const rbp = ac.createBiquadFilter();
  rbp.type = "bandpass";
  rbp.frequency.value = 380;
  rbp.Q.value = 0.7;
  const rg = ac.createGain();
  rg.gain.value = 0.05;
  lfo(0.17, 0.02, rg.gain);
  rustle.connect(rbp).connect(rg).connect(colony);
  starts.push(rustle);

  // --- flyby voices (close / mid / far): wing harmonics + air noise -> distance low-pass -> gain -> stereo pan
  const voices = LAYERS.map((L) => {
    const osc = ac.createOscillator();
    osc.setPeriodicWave(wave);
    osc.frequency.value = 232;
    const am = ac.createGain();
    am.gain.value = 0.75;
    lfo(rand(9, 14), 0.18, am.gain); // wing-stroke flutter
    const air = ac.createBufferSource();
    air.buffer = nbuf;
    air.loop = true;
    const airBp = ac.createBiquadFilter();
    airBp.type = "bandpass";
    airBp.frequency.value = 480;
    airBp.Q.value = 3;
    const airG = ac.createGain();
    airG.gain.value = 0.35;
    const lp = ac.createBiquadFilter();
    lp.type = "lowpass";
    lp.frequency.value = 900;
    lp.Q.value = 0.7;
    const env = ac.createGain();
    env.gain.value = 0;
    const pan = ac.createStereoPanner();
    pan.pan.value = 0;
    osc.connect(am).connect(lp);
    air.connect(airBp).connect(airG).connect(lp);
    lp.connect(env).connect(pan).connect(mix);
    starts.push(osc, air);
    return { ...L, osc, airBp, lp, env, pan, bee: null, prevD: null, base: rand(222, 248), hold: 0 };
  });
  return { ac, master, targetGain: HIVE_GAIN, nodes: starts, voices };
}
function pickTarget(v, taken) {
  const flying = (arr) => arr.filter((b) => b.state === "fly" && b.alpha > 0.3 && !taken.has(b));
  if (v.layer === "close") return flying(zoomers)[0] || flying(bees).sort((a, b) => a.z - b.z)[0] || null;
  const cand = flying(bees).sort((a, b) => a.z - b.z);
  return v.layer === "mid" ? cand[0] || null : cand[Math.floor(cand.length / 2)] || null;
}
function updateAudio(dt) {
  if (!audio || !audio.voices || dt <= 0) return;
  const { ac, voices } = audio;
  const now = ac.currentTime, taken = new Set();
  const lx = W / 2, ly = H * 0.55;
  for (const v of voices) {
    v.hold -= dt;
    if (!v.bee || v.bee.state !== "fly" || (v.hold <= 0 && v.layer !== "close")) {
      const nb = pickTarget(v, taken);
      if (nb !== v.bee) {
        v.bee = nb;
        v.prevD = null;
        v.hold = rand(0.8, 1.6);
      }
    }
    if (!v.bee) {
      v.env.gain.setTargetAtTime(0, now, 0.12);
      continue;
    }
    taken.add(v.bee);
    const b = v.bee, dx = b.pos[0] - lx, dy = b.pos[1] - ly;
    const d = Math.hypot(dx, dy * 0.8, b.z);
    const vr = v.prevD == null ? 0 : clamp((d - v.prevD) / dt, -SOUND_SPEED * 0.6, SOUND_SPEED * 0.6);
    v.prevD = d;
    const doppler = SOUND_SPEED / (SOUND_SPEED + vr); // approaching (vr < 0) -> higher pitch, receding -> lower
    const near = v.ref / (v.ref + d);
    const f = v.base * doppler;
    v.osc.frequency.setTargetAtTime(f, now, 0.025);
    v.airBp.frequency.setTargetAtTime(f * 2.1, now, 0.03);
    v.lp.frequency.setTargetAtTime(500 + 3200 * near * near, now, 0.05);
    v.env.gain.setTargetAtTime(v.maxGain * Math.min(1, near * 1.6) * b.alpha, now, 0.06);
    v.pan.pan.setTargetAtTime(clamp(dx / (W * 0.5), -1, 1) * 0.92, now, 0.04);
  }
}

function startHum() {
  if (PREVIEW) return; // never play audio during headless preview / screenshot runs
  // A user-supplied clip (web/assets/bee_buzz.ogg / .mp3 / .wav) replaces the synthesized soundscape; a clip that is
  // missing or fails to load / decode / play drops straight into the layered hive soundscape (once).
  try {
    const el = new Audio();
    el.loop = true;
    el.volume = 0;
    let fellBack = false;
    const clipFailed = () => {
      if (fellBack || !audio || audio.el !== el) return;
      fellBack = true;
      clearInterval(audio.timer);
      audio = null;
      el.onerror = null;
      try {
        el.pause();
        el.removeAttribute("src");
        el.load();
      } catch { /* ignore */ }
      startHiveSoundscape();
    };
    const tryClip = (urls, idx = 0) => {
      if (idx >= urls.length) {
        startHiveSoundscape();
        return;
      }
      fetch(urls[idx], { method: "HEAD" }).then((r) => {
        // only a real audio/* response counts (the asset protocol may answer a missing file with an HTML page)
        const type = (r.headers.get("content-type") || "").toLowerCase();
        if (!r.ok || !type.startsWith("audio/")) { tryClip(urls, idx + 1); return; }
        el.onerror = clipFailed;
        el.src = urls[idx];
        audio = { el, targetGain: CLIP_GAIN, timer: null };
        if (muted) return;
        el.play().then(() => {
          let v = 0;
          clearInterval(audio.timer);
          audio.timer = setInterval(() => {
            v = Math.min(CLIP_GAIN, v + CLIP_GAIN / 18);
            el.volume = v;
            if (v >= CLIP_GAIN) clearInterval(audio.timer);
          }, 60);
        }).catch(clipFailed);
      }).catch(() => tryClip(urls, idx + 1));
    };
    tryClip(["assets/bee_buzz.ogg", "assets/bee_buzz.mp3", "assets/bee_buzz.wav"]);
  } catch { startHiveSoundscape(); }
}
function startHiveSoundscape() {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    const ac = new AC();
    const built = buildHiveSoundscape(ac);
    built.nodes.forEach((n) => { try { n.start(); } catch { /* already started */ } });
    audio = built;
    const fadeIn = () => {
      if (!audio || !audio.ac || muted) return;
      const t = ac.currentTime;
      audio.master.gain.cancelScheduledValues(t);
      audio.master.gain.setValueAtTime(audio.master.gain.value, t);
      audio.master.gain.linearRampToValueAtTime(audio.targetGain, t + 1.6); // smooth fade-in
    };
    if (ac.state === "running") fadeIn();
    else {
      ac.resume().then(() => { if (ac.state === "running") fadeIn(); }).catch(() => {});
      const unlock = () => {
        ac.resume().then(fadeIn).catch(() => {});
        window.removeEventListener("pointerdown", unlock);
        window.removeEventListener("keydown", unlock);
      };
      window.addEventListener("pointerdown", unlock);
      window.addEventListener("keydown", unlock);
    }
  } catch { audio = null; }
}
function syncMuteBtn(m) {
  muteBtn.classList.toggle("off", m);
  muteBtn.title = m ? "Unmute hive" : "Mute hive";
  muteBtn.setAttribute("aria-label", m ? "Unmute hive sound" : "Mute hive sound");
  muteBtn.setAttribute("aria-pressed", String(m));
}
function setMuted(m) {
  muted = Boolean(m);
  try { localStorage.setItem("hmd_splash_muted", muted ? "1" : "0"); } catch { /* ignore */ }
  syncMuteBtn(muted);
  if (!audio) return;
  if (audio.el) {
    if (audio.timer) {
      clearInterval(audio.timer);
      audio.timer = null;
    }
    audio.el.muted = muted;
    audio.el.volume = muted ? 0 : audio.targetGain;
    if (muted) { try { audio.el.pause(); } catch { /* ignore */ } }
    else audio.el.play().catch(() => {});
    return;
  }
  if (!muted && audio.ac.state === "suspended") audio.ac.resume().catch(() => {});
  const t = audio.ac.currentTime;
  audio.master.gain.cancelScheduledValues(t);
  audio.master.gain.setValueAtTime(audio.master.gain.value, t);
  audio.master.gain.linearRampToValueAtTime(muted ? 0 : audio.targetGain, t + (muted ? 0.06 : 0.25));
}
function stopHum(ms = 450) {
  if (!audio) return;
  const cur = audio;
  audio = null;
  if (cur.el) {
    clearInterval(cur.timer);
    const el = cur.el, v0 = el.volume, steps = 8;
    let i = 0;
    const fade = setInterval(() => {
      i++;
      el.volume = Math.max(0, v0 * (1 - i / steps));
      if (i >= steps) {
        clearInterval(fade);
        try {
          el.onerror = null;
          el.pause();
          el.src = "";
        } catch { /* ignore */ }
      }
    }, ms / steps);
    return;
  }
  const { ac, master, nodes } = cur;
  try {
    const t = ac.currentTime; // clean fade-out on splash close
    master.gain.cancelScheduledValues(t);
    master.gain.setValueAtTime(master.gain.value, t);
    master.gain.linearRampToValueAtTime(0, t + ms / 1000);
  } catch { /* ignore */ }
  setTimeout(() => {
    try { nodes.forEach((n) => n.stop()); } catch { /* ignore */ }
    ac.close().catch(() => {});
  }, ms + 60);
}
muteBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  setMuted(!muted);
});
syncMuteBtn(muted);

// ==== Status and hand-off — one honest bar, then one fade ====
// v1.3.30 honest bar (see splash_progress.js): one bar for the whole boot, it only ever moves forward.
let shown = 0;
function setStatus(text, progress, step, steps) {
  if (text) statusEl.textContent = text;
  if (step !== undefined && stepEl) stepEl.textContent = stepLabel(step, steps);
  const next = nextShown(shown, progress);
  if (next !== shown || progress === 0) {
    shown = next;
    barFill.style.width = `${(shown * 100).toFixed(1)}%`;
  }
}
let fading = false;
function fadeOut() {
  if (fading) return;
  fading = true;
  setStatus("Ready", 1);
  stopHum(450);
  stage.classList.add("out");
  setTimeout(() => { running = false; }, 600);
}
function showError(msg) {
  document.body.classList.add("failed");
  errEl.textContent = msg;
}
document.getElementById("quit").addEventListener("click", () => {
  if (ipc?.invoke) ipc.invoke("app_quit").catch(() => window.close()); else window.close();
});

// Two sources, one bar: the desktop shell reports its start steps, a plain browser only asks whether the server answers.
async function pollShell() {
  for (;;) {
    let s = null;
    try { s = await ipc.invoke("splash_status"); } catch { s = null; }
    if (s) {
      setStatus(s.text, s.progress, s.step, s.steps);
      if (s.error) {
        showError(s.error);
        stopHum();
        return;
      }
      if (s.fade) { fadeOut(); return; }
    }
    await new Promise((r) => setTimeout(r, 160));
  }
}
async function pollHealth() {
  const t0 = performance.now();
  let fake = 0.1;
  for (;;) {
    let ok = false;
    try { const r = await fetch("/api/health", { cache: "no-store" }); ok = r.ok && (await r.json())?.ok === true; } catch { ok = false; }
    if (ok) {
      setStatus("Queen Bee & CLI bridge online", 0.92);
      if (PREVIEW) return; // screenshot mode: stay on the splash
      const rest = Math.max(0, 1800 - (performance.now() - t0));
      setTimeout(() => { fadeOut(); setTimeout(() => { location.replace("/"); }, 520); }, rest);
      return;
    }
    fake = Math.min(0.8, fake + 0.04);
    setStatus("Starting Queen Bee & CLI bridge...", fake);
    await new Promise((r) => setTimeout(r, 300));
  }
}

// ==== Boot — wait for the hive picture, then draw, hum and poll ====
function boot() {
  layout();
  try {
    if (hiveImg.naturalWidth) {
      floorMask = buildFloorMask();
      reflectBmp = buildReflection();
    }
  } catch {
    floorMask = null;
    reflectBmp = null;
  }
  stage.classList.add("in");
  setStatus("Starting Queen Bee & CLI bridge...", 0.02, 1, 5);
  requestAnimationFrame((t) => {
    last = t;
    frame(t);
  });
  startHum();
  if (ipc?.invoke) pollShell(); else pollHealth();
}
if (hiveImg.complete && hiveImg.naturalWidth) boot(); else hiveImg.addEventListener("load", boot, { once: true });
hiveImg.addEventListener("error", () => { if (!W) boot(); }, { once: true });
window.hivemindSplash = { fadeOut, setStatus, showError, burst: (i) => fireBurst(i) };
