// v1.2.18 high-voltage Tesla splash lightning with snap-crackle multi-stroke timing: deep royal-blue / indigo-violet corona
// + blinding white-hot cores, random 3-5 hole bursts arcing to neighboring holes, cable-snap arcs, all 9 steep isometric
// \___/ seam grooves crackling in broken plasma pockets, everything electric on a normal source-over canvas (never screen,
// which sums blue + hive gold to white). On every strike the WHOLE inner hive (all 9 seams + all 26 holes) floods
// electric blue-white over a ducked honey-gold glow, with fatter white-hot cores (2.0-2.8 px main bolts).
// Plus the full-window image viewer: every chat image (links, uploads, imported previews) opens full-window.
//   node --test tests/v1218_blue_lightning.test.mjs
// Static checks, an offline PNG decode of the hero plate, headless vm simulations of the burst engine and the flood
// pass (recording canvas), and a real headless Chrome run of the image viewer (skipped when no Chrome / Edge).
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import zlib from "node:zlib";
import { fileURLToPath, pathToFileURL } from "node:url";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const HTML = read("web", "splash.html");
const JS = read("web", "splash.js");

const between = (s, a, b) => {
  const i = s.indexOf(a);
  assert.ok(i >= 0, `marker: ${a}`);
  const j = s.indexOf(b, i + a.length);
  assert.ok(j > i, `end marker: ${b}`);
  return s.slice(i, j);
};
const rgbaList = (s) => [...s.matchAll(/rgba\((\d+),\s*(\d+),\s*(\d+),/g)].map((m) => m.slice(1, 4).map(Number));
/** Electric blue: blue channel dominant and clearly above red (never a warm gold / amber, never neutral white). */
const isBlue = ([r, g, b]) => b >= 199 && b >= g && b - r >= 30;
/** Deep royal blue / indigo-violet: saturated, blue far above red AND green (never the old pale baby-cyan). */
const isRoyal = ([r, g, b]) => isBlue([r, g, b]) && b - g >= 80 && r <= 100;
/** White-hot core: near-neutral white (only allowed for the razor-thin cores). */
const isWhiteHot = ([r, g, b]) => r >= 235 && g >= 240 && b === 255;
const OLD_CYAN = /6ee7ff|00c8ff|7dd3fc|0,200,255|125,211,252|110,231,255|56,189,248|14,165,233|2,132,199|224,248,255/i;
const isWarm = ([r, g, b]) => r === 255 && b < 230;
const rule = (sel) => new RegExp(`\\${sel} \\{([^}]*)\\}`).exec(HTML)?.[1] ?? "";

const ENGINE = between(JS, "const BURST_MIN_HOLES", "function strokePts(");
const ELEC = between(JS, "function drawElectric(", "// ---------------------------------------------------------------- animated dripping honey");
const SEAM_DRAW = between(JS, "function subPath(", "function drawLight(");
const GOLD = between(JS, "function drawLight(", "function drawElectric(");
const FLOOR_STREAKS = between(JS, "// 4. electric bursts mirrored", "// 5. subtle moving tile-highlight glints");
const parseArr = (name) => JSON.parse(new RegExp(`const ${name} = (\\[[\\s\\S]*?\\]);`).exec(JS)[1].replace(/\/\/[^\n]*/g, "").replace(/,\s*\]/g, "]"));
const HOLES = parseArr("HOLES");
const SEAMS = parseArr("SEAMS");
const SEAM_HEX = JSON.parse(/const SEAM_HEX = (\[[\s\S]*?\n\]);/.exec(JS)[1].replace(/,\s*\]/g, "]"));

/** Runs the real burst engine from splash.js in a sandbox. */
function engine() {
  const sb = { Math, HOLES, SEAMS, REDUCED: false, hive: { x: 0, y: 0, w: 998, h: 919, s: 1 } };
  vm.createContext(sb);
  vm.runInContext(`
    const rand = (a, b) => a + Math.random() * (b - a);
    const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
    const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
    const toScreen = (x, y) => [hive.x + x * hive.w, hive.y + y * hive.h];
    ${ENGINE}
    globalThis.api = { seamFlashes, SEAM_CASCADE, crackPockets, POCKET_LEN, pickCableSnap, CABLE, CABLE_SNAP_CHANCE, LOWER_TIER_Y, SPARK_GRAVITY, MAX_LIVE_BURSTS, fireBurst, updateBursts, pickChain, bursts, sparks, ELECTRIC, eRgba, BURST_MIN_HOLES, BURST_MAX_HOLES,
      holeDist, strikeWave, strikeLevel, HOP, STROKE, DIP, DIP_LEVEL, RESTRIKE, RESTRIKE_LEVEL, SNAP3, SNAP3_LEVEL, TAIL, REJITTER,
      FLURRY_GAP, BREATH, SPARK_LIFE, sparkHole, get nextBurst() { return nextBurst; }, get flashLevel() { return flashLevel; } };`, sb);
  return sb.api;
}

/** Minimal offline PNG decoder (8-bit RGBA, non-interlaced) -> { w, h, px(x, y) -> [r, g, b, a] }. No dependencies. */
function decodePng(buf) {
  let o = 8, w = 0, h = 0; const idat = [];
  while (o < buf.length) {
    const len = buf.readUInt32BE(o), type = buf.toString("latin1", o + 4, o + 8), data = buf.subarray(o + 8, o + 8 + len);
    if (type === "IHDR") { w = data.readUInt32BE(0); h = data.readUInt32BE(4); assert.equal(data[8], 8); assert.equal(data[9], 6); assert.equal(data[12], 0); }
    if (type === "IDAT") idat.push(data);
    o += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat)), bpp = 4, stride = w * bpp, px = Buffer.alloc(h * stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], src = y * (stride + 1) + 1, dst = y * stride;
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? px[dst + i - bpp] : 0, b = y ? px[dst - stride + i] : 0, c = y && i >= bpp ? px[dst - stride + i - bpp] : 0;
      let pr = 0;
      if (f === 1) pr = a; else if (f === 2) pr = b; else if (f === 3) pr = (a + b) >> 1;
      else if (f === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      px[dst + i] = (raw[src + i] + pr) & 255;
    }
  }
  const at = (x, y) => { const i = (Math.round(y) * w + Math.round(x)) * 4; return [px[i], px[i + 1], px[i + 2], px[i + 3]]; };
  return { w, h, px: at, alpha: (x, y) => at(x, y)[3] };
}
const PNG = decodePng(fs.readFileSync(path.join(ROOT, "web", "assets", "splash_hive.png")));
/** Groove brightness at a plate pixel: the brightest luminance within +-1 px vertically. */
const groove = (x, y) => Math.max(...[-1, 0, 1].map((d) => { const [r, g, b, a] = PNG.px(x, y + d); return ((0.3 * r + 0.6 * g + 0.1 * b) * a) / 255; }));

describe("v1.2.18 all 9 seams trace the real steep isometric \\___/ hexagonal grooves of splash_hive.png", () => {
  test("9 seams, top -> bottom, each a 4-vertex \\___/: outer ends clearly HIGHER (smaller y) than the flat front face", () => {
    assert.equal(SEAM_HEX.length, 9); assert.equal(SEAMS.length, 9);
    assert.deepEqual([PNG.w, PNG.h], [998, 919]);
    SEAM_HEX.forEach(([xL, yO, xFL, xFR, yF, xR], i) => {
      assert.ok(xL < xFL && xFL < xFR && xFR < xR, `seam ${i} vertex order`);
      const drop = yF - yO;
      assert.ok(drop >= 0.028 && drop <= 0.05, `seam ${i}: genuine isometric drop ${(drop * 919).toFixed(1)} px`);
      // slopes in plate pixels (normalized y and x have different scales)
      const sL = (drop * 919) / ((xFL - xL) * 998), sR = (drop * 919) / ((xR - xFR) * 998);
      assert.ok(sL >= 0.3 && sL <= 0.55, `seam ${i} left face slope ${sL.toFixed(2)}`);
      assert.ok(sR >= 0.3 && sR <= 0.55, `seam ${i} right face slope ${sR.toFixed(2)}`);
      assert.ok(Math.abs(sL - sR) < 0.2, `seam ${i} near-symmetric faces`);
      assert.ok(xFR - xFL > 0.12 && xFR - xFL < 0.25, `seam ${i} front face width`);
      assert.equal(SEAMS[i][1], yF, `seam ${i} center sits on the front groove`);
      assert.ok(Math.abs(SEAMS[i][0] - (xFL + xFR) / 2) < 0.001, `seam ${i} center is mid front face`);
      if (i) assert.ok(yF > SEAM_HEX[i - 1][4] && yO > SEAM_HEX[i - 1][1], "ordered top -> bottom");
    });
    assert.match(JS, /return \[\[xL, yO\], \[xFL, yF\], \[xFR, yF\], \[xR, yO\]\];/, "seamContour draws the \\___/ in order");
    assert.doesNotMatch(JS, /SEAM_RISE|SEAM_TIERS/, "the near-flat v1.2.18-draft contour is gone");
  });

  test("every vertex sits on solid hive pixels, and every \\___/ segment runs along the bright glowing groove", () => {
    SEAM_HEX.forEach(([xL, yO, xFL, xFR, yF, xR], i) => {
      const P = [[xL, yO], [xFL, yF], [xFR, yF], [xR, yO]].map(([x, y]) => [x * 998, y * 919]);
      for (const [x, y] of P) assert.ok(PNG.alpha(x, y) > 200, `seam ${i} vertex ${x.toFixed(0)},${y.toFixed(0)} on the hive`);
      // sample the middle 70 % of each segment (the hex corners themselves are shaded): the groove glows there
      for (let k = 0; k < 3; k++) {
        const [[x0, y0], [x1, y1]] = [P[k], P[k + 1]];
        const vals = [];
        for (let t = 0.15; t <= 0.85; t += 0.05) vals.push(groove(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t));
        vals.sort((a, b) => a - b);
        const med = vals[vals.length >> 1];
        assert.ok(med >= 140, `seam ${i} segment ${k}: median groove luminance ${med.toFixed(0)}`);
      }
      // the front groove is the brightest row around the hive's center column
      const row = (y) => { let s = 0; for (let x = 470; x <= 530; x++) s += groove(x, y); return s; };
      const yPx = yF * 919;
      assert.ok(row(yPx) >= row(yPx - 8) && row(yPx) >= row(yPx + 8), `seam ${i} front groove is a bright line`);
      // a steep face: a FLAT line at yFront out to the outer x would leave the groove (proves it isn't ~0.05 slope)
      for (const [xo, xf] of [[xL, xFL], [xR, xFR]]) {
        const steep = [], flat = [];
        for (let t = 0.15; t <= 0.85; t += 0.05) { const x = (xo + (xf - xo) * t) * 998; steep.push(groove(x, (yO + (yF - yO) * t) * 919)); flat.push(groove(x, yPx)); }
        const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;
        assert.ok(mean(steep) > mean(flat) + 25, `seam ${i}: steep face ${mean(steep).toFixed(0)} vs flat ${mean(flat).toFixed(0)}`);
      }
    });
  });

  test("every hole sits on the right face of its tier, and the seam strokes stay edge-safe", () => {
    HOLES.forEach(([hx, hy, face], h) => {
      const k = Math.max(0, SEAMS.findIndex(([, sy]) => sy > hy) - 1);
      const [, , xFL, xFR] = SEAM_HEX[k];
      if (face === 0) assert.ok(hx > xFL - 0.01 && hx < xFR + 0.01, `front hole ${h}`);
      if (face === -1) assert.ok(hx < xFL + 0.01, `left hole ${h}`);
      if (face === 1) assert.ok(hx > xFR - 0.01, `right hole ${h}`);
    });
    assert.match(JS, /const edgeClampPt = \(\[x, y\], m\) => \[clamp\(x, EDGE_PAD \+ m,/);
    assert.match(SEAM_DRAW, /seamContour\(i\)\.map\(\(\[x, y\]\) => edgeClampPt\(toScreen\(x, y\), m\)\)/);
    assert.match(SEAM_DRAW, /const pts = at\(halo \/ 2\);/, "every pocket is cut from the contour clamped by half the widest corona");
  });
});

describe("v1.2.18 electric blue renders with normal source-over blending (screen washed it to white)", () => {
  test("the color math: screen(blue, hive gold) = white; source-over keeps it unmistakably blue", () => {
    const screen = (a, b) => a.map((v, i) => 255 - ((255 - v) * (255 - b[i])) / 255);
    const over = (src, a, dst) => src.map((v, i) => v * a + dst[i] * (1 - a));
    const gold = [255, 170, 25];
    assert.ok(screen([110, 230, 255], gold).every((v) => v >= 245), "screen -> (255, 247, 255): white");
    const e = engine();
    const mid = e.ELECTRIC.blue.split(",").map(Number);
    const [r, g, b] = over(mid, 0.85, gold);
    assert.ok(b > r + 60 && b > 200, `source-over stays blue: ${[r, g, b].map(Math.round)}`);
  });

  test("#elec-canvas: normal blending, stacked between the screen-blended gold #fx-canvas and the bee canvas", () => {
    assert.match(HTML, /<canvas id="fx-canvas"><\/canvas>\s*<canvas id="elec-canvas"><\/canvas>\s*<canvas id="bee-canvas"><\/canvas>/);
    assert.match(rule("#elec-canvas"), /position: fixed; inset: 0; width: 100%; height: 100%; pointer-events: none; mix-blend-mode: normal;/);
    assert.match(HTML, /#fx-canvas \{ mix-blend-mode: screen; \}/, "the warm gold light stays screen-blended");
    assert.match(JS, /const el = elecCanvas\.getContext\("2d"\);/);
    assert.match(JS, /for \(const c of \[canvas, fxCanvas, elecCanvas\]\)/, "sized with the other canvases");
    assert.match(JS, /for \(const c of \[fx, el, ctx\]\) \{ c\.setTransform\(dpr, 0, 0, dpr, 0, 0\); c\.clearRect\(0, 0, W, H\);/, "cleared every frame");
  });

  test("arcs, hole flares, sparks and seam surges draw ONLY on #elec-canvas with source-over, never lighter / screen", () => {
    assert.match(ELEC, /^function drawElectric\(dt\) \{\n  el\.globalCompositeOperation = "source-over";/);
    for (const src of [ELEC, SEAM_DRAW]) {
      assert.doesNotMatch(src, /\bfx\./, "never on the screen-blended #fx-canvas");
      assert.doesNotMatch(src, /lighter|screen"|"screen/, "no additive / screen compositing");
    }
    assert.match(ELEC, /const flashes = seamFlashes\(bursts\);\n  drawHiveFlood\(flashes, flashLevel\);\n  drawSeamFlashes\(flashes\);/);
    assert.match(GOLD, /fx\.globalCompositeOperation = "source-over";\n  drawElectric\(dt\);/);
    assert.doesNotMatch(GOLD, /eRgba|ELECTRIC|bursts/, "the gold #fx-canvas pass draws no electric effect");
    assert.doesNotMatch(GOLD, /\+ [\d.]+ \* flashLevel/, "the gold glows never get a burst lift");
    assert.match(GOLD, /const duck = 1 - 0\.88 \* flashLevel;/, "they duck on a burst instead");
  });

  test("Tesla palette: deep royal-blue / indigo-violet corona, vivid electric-blue mid, blinding white core (#ffffff / #f4f9ff)", () => {
    const e = engine();
    assert.deepEqual({ ...e.ELECTRIC }, { halo: "79,70,229", deep: "29,78,216", royal: "37,99,235", blue: "59,130,246", light: "96,165,250", ice: "244,249,255", core: "255,255,255" });
    for (const c of ["halo", "deep", "royal"]) assert.ok(isRoyal(e.ELECTRIC[c].split(",").map(Number)), `${c} is deep royal / indigo`);
    for (const c of ["blue", "light"]) assert.ok(isBlue(e.ELECTRIC[c].split(",").map(Number)), `${c} is vivid electric blue`);
    for (const c of ["ice", "core"]) assert.ok(isWhiteHot(e.ELECTRIC[c].split(",").map(Number)), `${c} is white-hot`);
    assert.equal(e.eRgba("blue", 0.5), "rgba(59,130,246,0.500)");
    assert.equal(e.eRgba("deep", 2), "rgba(29,78,216,1.000)", "alpha clamped");
    assert.doesNotMatch(JS + HTML, OLD_CYAN, "the pale aqua / baby-cyan palette is gone from every electric effect");
    assert.doesNotMatch(ELEC + SEAM_DRAW, /rgba\(/, "no literal colors: every electric color comes from the palette");
    const used = [...(ELEC + SEAM_DRAW).matchAll(/eRgba\((?:"(\w+)"|s\.(tint|tail))/g)].map((m) => m[1] ?? m[2]);
    for (const c of ["halo", "deep", "royal", "blue", "light", "ice", "core", "tint", "tail"]) assert.ok(used.includes(c), `uses ${c}`);
    // every white-hot stroke is a crisp 1.2-2.8 px core (v1.2.18 hotter: 2.0-2.8 px only on the main bolts)
    const cores = [...(ELEC + SEAM_DRAW).matchAll(/eRgba\("(?:core|ice)", [^)]*\); el\.lineWidth = ([\d.]+)/g)].map((m) => Number(m[1]));
    assert.ok(cores.length >= 6, `${cores.length} white-hot strokes`);
    for (const w of cores) assert.ok(w >= 1.2 && w <= 2.8, `core stroke ${w} px`);
  });

  test("white-hot bolts: 12 px indigo corona -> 7 px royal -> 4.6 px crisp blue -> 2.4 px white-hot core, 1.4 px branch cores", () => {
    const bolt = between(JS, "function drawBolt(", "// v1.2.18 whole-hive overpower");
    assert.match(bolt, /eRgba\("halo", [\d.]+ \* AL\); el\.lineWidth = 12;[\s\S]*eRgba\("royal", [\d.]+ \* AL\); el\.lineWidth = 7;[\s\S]*eRgba\("blue", [\d.]+ \* AL\); el\.lineWidth = 4\.6;[\s\S]*eRgba\("core", AL\); el\.lineWidth = 2\.4;/);
    const main = Number(/eRgba\("core", AL\); el\.lineWidth = ([\d.]+);/.exec(bolt)[1]);
    assert.ok(main >= 2.0 && main <= 2.8, `main bolt core ${main} px (2.0-2.8)`);
    const br = Number(/for \(const br of arc\.branches\) \{[\s\S]*"royal"[\s\S]*"blue"[\s\S]*"core", [\d.]+ \* AL\); el\.lineWidth = ([\d.]+);/.exec(bolt)[1]);
    assert.ok(br >= 1.2 && br <= 1.6, `branch core ${br} px (1.2-1.6)`);
    // the blue corona frames the white core tightly: it is only ~2 px wider than the core
    assert.ok(4.6 - main <= 2.4, "tight electric-blue frame around the white-hot core");
    assert.match(ELEC, /for \(const arc of b\.arcs\) drawBolt\(arc, AL\);/);
    assert.match(JS, /const nb = 2 \+ Math\.floor\(rand\(0, 3\)\);/, "2-4 side-branches");
  });

  test("pinpoint sparks: pure-white cores with royal-blue tails, curving slightly downward under gravity", () => {
    const e = engine();
    const tints = JSON.parse(/tint: pick\((\[[^\]]*\])\)/.exec(ENGINE)[1]);
    for (const t of tints) assert.ok(isWhiteHot(e.ELECTRIC[t].split(",").map(Number)), `spark core ${t} is white-hot`);
    assert.ok(tints.includes("core"));
    for (let k = 0; k < 20; k++) e.sparkHole(k % HOLES.length);
    for (const s of e.sparks) assert.equal(s.tail, "royal", "royal-blue (#2563eb) tail");
    assert.equal(e.SPARK_GRAVITY, 260);
    assert.match(ELEC, /s\.vy \+= SPARK_GRAVITY \* dt;/, "downward gravity curve");
    assert.match(ELEC, /eRgba\(s\.tail, [^)]*\); el\.lineWidth = 2\.6;[\s\S]*eRgba\(s\.tint, s\.life\); el\.lineWidth = 1\.5;[\s\S]*el\.arc\(s\.x, s\.y, 1\.3,/, "tail, then bright white core, then pinpoint head");
  });

  test(".flashbloom: normal alpha blending, deep royal-blue / indigo core wash, closest-side, alpha 0 by 82 %", () => {
    const fb = rule(".flashbloom");
    assert.doesNotMatch(fb, /mix-blend-mode/, "no screen blending");
    const bloom = /background: radial-gradient\(([^;]*)\);/.exec(fb)[1];
    assert.match(bloom, /^closest-side, /);
    assert.match(bloom, /rgba\(96,165,250,/); assert.match(bloom, /rgba\(37,99,235,/); assert.match(bloom, /rgba\(79,70,229,/);
    const stops = [...bloom.matchAll(/rgba\(([^)]*)\)(?: ([\d.]+)%)?/g)].map((m) => ({ c: m[1].split(",").slice(0, 3).map(Number), a: Number(m[1].split(",")[3]), at: m[2] === undefined ? null : Number(m[2]) }));
    assert.ok(stops.every((s) => isBlue(s.c)), "all blue");
    assert.equal(stops.at(-1).a, 0); assert.equal(stops.at(-1).at, 82);
    assert.ok(stops.every((s, i) => i === 0 || s.a <= stops[i - 1].a), "alpha only fades outward");
    assert.match(fb, /opacity: calc\(var\(--flash\) \* [\d.]+\);/);
  });
});

describe("v1.2.18 bursts light 3-5 holes with arcs to neighboring holes", () => {
  test("pickChain: 3-5 distinct holes, each arcing from an earlier sparking hole to a neighbor (chains + branches)", () => {
    const e = engine();
    assert.equal(e.BURST_MIN_HOLES, 3); assert.equal(e.BURST_MAX_HOLES, 5);
    const sizes = new Set(); let branched = 0, jumps = 0, near = 0;
    for (let k = 0; k < 4000; k++) {
      const seed = k % HOLES.length;
      const { chain, links } = e.pickChain(seed);
      assert.equal(chain[0], seed);
      assert.ok(chain.length >= 3 && chain.length <= 5, `chain size ${chain.length}`);
      assert.equal(new Set(chain).size, chain.length, "distinct holes");
      assert.equal(links.length, chain.length - 1, "one arc per jump");
      links.forEach(([from, to], i) => {
        assert.equal(to, i + 1); assert.ok(from < to, "jumps from an earlier hole");
        if (from !== to - 1) branched++;
        jumps++; if (e.holeDist(chain[from], chain[to]) < 0.17) near++;
      });
      sizes.add(chain.length);
    }
    assert.deepEqual([...sizes].sort(), [3, 4, 5], "every group size 3, 4 and 5 occurs");
    assert.ok(branched > 0, "groups also branch from earlier holes");
    assert.ok(near / jumps > 0.95, `arcs jump to neighboring holes (${((100 * near) / jumps).toFixed(1)} %)`);
  });

  test("fast leader hops: holes and arcs snap on one after another; only group holes flare and spark", () => {
    const e = engine();
    e.fireBurst(5);
    const b = e.bursts[0];
    assert.equal(b.at[0], 0);
    b.links.forEach(([from, to]) => { const d = b.at[to] - b.at[from]; assert.ok(d >= 0.01 && d <= 0.032, `hop ${d}`); });
    e.updateBursts(0.001);
    assert.equal(b.lit.filter((v) => v > 0).length, 1, "only the seed hole is lit at first");
    assert.equal(b.arcs.length, 0, "no arc before the first jump");
    let maxLit = 0, maxArcs = 0;
    for (let t = 0; t < b.life - 0.01 && e.bursts.includes(b); t += 0.01) {
      e.updateBursts(0.01);
      maxLit = Math.max(maxLit, b.lit.filter((v) => v > 0).length);
      maxArcs = Math.max(maxArcs, b.arcs.length);
      for (const a of b.arcs) { assert.ok(a.main.length >= 9, "multi-segment jagged bolt"); assert.ok(a.branches.length >= 2 && a.branches.length <= 4, "2-4 side-branches"); }
    }
    assert.equal(maxLit, b.holes.length); assert.equal(maxArcs, b.links.length);
    assert.ok(b.sparked.every(Boolean), "every group hole kicked out sparks");
  });

  test("cable-snap arcs: ~35 % of bursts with a lower-tier hole snap a branching bolt down onto the cable bundle", () => {
    const e = engine();
    assert.equal(e.CABLE_SNAP_CHANCE, 0.35); assert.equal(e.LOWER_TIER_Y, 0.35);
    assert.deepEqual([...e.CABLE].map((p) => [...p]), [[0.5, 0.56], [0.5, 0.68]]);
    let lowerBursts = 0, snaps = 0;
    for (let k = 0; k < 6000; k++) {
      const { chain } = e.pickChain(k % HOLES.length);
      const c = e.pickCableSnap(chain);
      const hasLower = chain.some((h) => HOLES[h][1] >= 0.35);
      if (!hasLower) { assert.equal(c, null, "only lower-tier holes snap to the cable"); continue; }
      lowerBursts++;
      if (!c) continue;
      snaps++;
      assert.ok(HOLES[chain[c.j]][1] >= 0.35, "starts at a lower-tier hole");
      assert.ok(chain.every((h) => HOLES[h][1] <= HOLES[chain[c.j]][1]), "from the lowest sparking hole");
      assert.ok(Math.abs(c.x - 0.5) <= 0.008 && c.y >= 0.56 && c.y <= 0.68, `lands on the cable bundle ${c.x},${c.y}`);
    }
    const rate = snaps / lowerBursts;
    assert.ok(rate >= 0.3 && rate <= 0.4, `${(100 * rate).toFixed(1)} % of lower-tier bursts snap to the cable`);
    // live: the snap bolt appears once its hole ignites, re-jitters with the arcs, and draws bold + impact flash
    let seen = 0;
    for (let k = 0; k < 300 && !seen; k++) {
      e.bursts.length = 0; e.fireBurst(8); const b = e.bursts[0];
      if (!b.cable) continue;
      while (e.bursts.includes(b)) {
        e.updateBursts(1 / 60); e.bursts.splice(1);
        if (b.t >= b.at[b.cable.j] && e.bursts.includes(b)) { assert.ok(b.snap, "snap bolt live"); assert.ok(b.snap.branches.length >= 2); seen++; }
      }
    }
    assert.ok(seen > 0, "a cable snap was simulated");
    assert.match(ELEC, /if \(b\.snap\) \{[\s\S]*drawBolt\(b\.snap, SL\);[\s\S]*edgeSafe\(cx, cy,/, "bold snap bolt + edge-safe impact flash");
  });

  test("over a long run: up to 2 live groups, never more than 10 of the 26 holes lit, wandering across the hive", () => {
    const e = engine();
    assert.equal(HOLES.length, 26); assert.equal(e.MAX_LIVE_BURSTS, 2);
    let maxLit = 0, maxLive = 0; const seen = new Set();
    for (let f = 0; f < 60 * 120; f++) {
      e.updateBursts(1 / 60);
      maxLive = Math.max(maxLive, e.bursts.length);
      const lit = new Set();
      for (const b of e.bursts) b.holes.forEach((h, j) => { if (b.lit[j] > 0) { lit.add(h); seen.add(h); } });
      maxLit = Math.max(maxLit, lit.size);
    }
    assert.ok(maxLive <= 2, `at most 2 live groups (max ${maxLive})`);
    assert.ok(maxLit >= 3 && maxLit <= 10, `3-10 holes lit at once (max ${maxLit})`);
    assert.ok(seen.size >= 22, `bursts wander randomly across the hive (${seen.size} holes used)`);
  });
});

describe("v1.2.18 every burst energizes ALL 9 seams: the whole inner hive core flashes blue", () => {
  const between2 = (hy) => { const below = SEAMS.findIndex(([, sy]) => sy > hy); return [below - 1, below]; };

  test("idle: zero seam energy (the seams stay honey-gold) and the gold seam bloom is untouched", () => {
    const e = engine();
    const f = e.seamFlashes([]);
    assert.equal(f.length, 9); assert.ok(f.every((s) => s.e === 0));
    assert.match(JS, /g\.addColorStop\(0, `rgba\(255,236,160,\$\{sa\.toFixed\(3\)\}\)`\); g\.addColorStop\(1, "rgba\(255,168,34,0\)"\);/, "gold seam bloom");
    assert.ok(e.seamFlashes([{ holes: [4], lit: [0] }]).every((s) => s.e === 0), "an unlit hole lights nothing");
  });

  test("one sparking hole: 100 % on the seams right beside it, cascading 80 % -> 40 % through ALL the others", () => {
    const e = engine();
    assert.deepEqual([...e.SEAM_CASCADE], [1, 0.8, 0.68, 0.58, 0.5, 0.44, 0.4]);
    HOLES.forEach(([hx, hy], h) => {
      const f = e.seamFlashes([{ holes: [h], lit: [1] }]);
      const [up, down] = between2(hy);
      assert.ok(up >= 0 && down <= 8, `hole ${h} sits between two seams`);
      assert.ok(f.every((s) => s.e >= 0.4 && s.e <= 1), `hole ${h}: all 9 seams energized 40-100 %`);
      assert.equal(f[up].e, 1); assert.equal(f[down].e, 1);
      f.forEach((s, k) => {
        if (k === up || k === down) return;
        assert.ok(s.e >= 0.4 && s.e <= 0.8, `hole ${h} seam ${k}: ${s.e}`);
        const n = k < up ? up - k : k - down;
        assert.equal(s.e, e.SEAM_CASCADE[Math.min(n, 6)]);
        if (k < up) assert.ok(s.e <= f[k + 1].e, "fades upward"); else assert.ok(s.e <= f[k - 1].e, "fades downward");
        assert.equal(s.x, hx, "brightest right over the sparking hole");
      });
    });
    const half = e.seamFlashes([{ holes: [4], lit: [0.5] }]);
    assert.equal(Math.max(...half.map((s) => s.e)), 0.5, "scales with how brightly the hole is lit");
  });

  test("live simulation: whenever a hole is lit, all 9 seams carry energy; between bursts they rest at 0", () => {
    const e = engine();
    let frames = 0, live = 0, rest = 0;
    for (let fr = 0; fr < 60 * 120; fr++) {
      e.updateBursts(1 / 60);
      const f = e.seamFlashes(e.bursts);
      const anyLit = e.bursts.some((b) => b.lit.some((v) => v > 0.02));
      frames++;
      if (anyLit) {
        live++;
        const top = Math.max(...f.map((s) => s.e));
        assert.ok(f.every((s) => s.e >= 0.4 * top - 1e-9), "all 9 seams, at least 40 % of the strongest");
      } else { rest++; assert.ok(f.every((s) => s.e === 0)); }
    }
    assert.ok(live > 0 && rest > 0 && live < frames, "seams surge with the bursts and rest between them");
  });

  test("seam crackle: broken, uneven pockets (never one smooth LED strip), clustered + brightest beside the sparking hole", () => {
    const e = engine();
    assert.deepEqual([...e.POCKET_LEN], [0.04, 0.16]);
    let shapes = new Set(), full = 0, nearK = 0, nearN = 0, farK = 0, farN = 0, runs = 0;
    for (let k = 0; k < 4000; k++) {
      const en = k % 2 ? 1 : 0.45, t = (k % 9) / 8 * 0.9 + 0.05;
      const P = e.crackPockets(en, t);
      assert.ok(P.length >= 2 && P.length <= 7, `${P.length} pockets`);
      for (const p of P) {
        assert.ok(p.s0 >= 0 && p.s1 <= 1 && p.s1 >= p.s0, "inside the contour");
        assert.ok(p.s1 - p.s0 <= 0.16 + 1e-9, `pocket ${(p.s1 - p.s0).toFixed(3)} long`);
        assert.ok(p.k > 0 && p.k <= en + 1e-9, "never brighter than the seam energy");
        const c = (p.s0 + p.s1) / 2;
        if (en === 1) { if (Math.abs(c - t) < 0.1) { nearK += p.k; nearN++; } else if (Math.abs(c - t) > 0.4) { farK += p.k; farN++; } }
      }
      // union coverage: the seam is broken into separate pockets with dark gaps
      const cov = new Array(200).fill(false);
      for (const p of P) for (let i = Math.floor(p.s0 * 200); i < Math.ceil(p.s1 * 200); i++) cov[i] = true;
      if (cov.every(Boolean)) full++;
      let r = 0; cov.forEach((v, i) => { if (v && !cov[i - 1]) r++; }); runs += r;
      shapes.add(P.map((p) => p.s0.toFixed(2)).join());
    }
    assert.equal(full, 0, "never one continuous end-to-end bar");
    assert.ok(runs / 4000 >= 2, `broken into ${(runs / 4000).toFixed(1)} separate pockets on average`);
    assert.ok(shapes.size > 3900, "pockets jump to new random spots every frame");
    assert.ok(nearK / nearN > (farK / farN) * 1.3, `brightest beside the hole (${(nearK / nearN).toFixed(2)} vs ${(farK / farN).toFixed(2)})`);
  });

  test("seam pocket layers: indigo corona -> deep royal body -> vivid blue plasma -> 1.6 px white-hot core + leaping micro-arcs", () => {
    assert.doesNotMatch(SEAM_DRAW, /seamStroke|createLinearGradient/, "the smooth end-to-end gradient bar is gone");
    assert.match(SEAM_DRAW, /for \(const \{ s0, s1, k \} of crackPockets\(f\.e, t\)\) \{/);
    assert.match(SEAM_DRAW, /const seg = crackle\(subPath\(pts, cum, s0, s1\), /, "each pocket re-kinked into a jagged crackle");
    const layers = [...between(SEAM_DRAW, "for (const { s0, s1, k }", "// crackling micro-arcs").matchAll(/eRgba\("(\w+)"/g)].map((m) => m[1]);
    assert.deepEqual(layers, ["halo", "deep", "blue", "core"]);
    assert.match(SEAM_DRAW, /eRgba\("core", [\d.]+ \* k\); el\.lineWidth = 1\.6;/);
    assert.match(SEAM_DRAW, /crackling micro-arcs leaping out of the crack[\s\S]*jagged\(px, py,/);
  });

  test("inner-hive aura behind the plate + royal-blue floor streaks pulse with the bursts; idle glow, honey, pool stay gold", () => {
    assert.match(HTML, /class="glow"><\/div>\s*<div class="elecaura"><\/div>\s*<img id="hive"/, "aura sits BEHIND the hive plate");
    const aura = rule(".elecaura");
    assert.match(aura, /opacity: calc\(var\(--flash\) \* [\d.]+\);/);
    const grad = /radial-gradient\(([^;]*)\);/.exec(aura)[1];
    assert.match(grad, /^closest-side, /);
    const stops = [...grad.matchAll(/rgba\(([^)]*)\)(?: ([\d.]+)%)?/g)].map((m) => ({ c: m[1].split(",").slice(0, 3).map(Number), a: Number(m[1].split(",")[3]), at: m[2] === undefined ? null : Number(m[2]) }));
    assert.ok(stops.every((s) => isBlue(s.c)));
    assert.ok(stops.slice(1).every((s) => isRoyal(s.c)), "deep royal-blue / indigo aura");
    assert.equal(stops.at(-1).a, 0); assert.ok(stops.at(-1).at <= 82, "zero hard edges");
    // box inside the (edge-safe tested) .glow box, so it stays well inside the window margin
    assert.match(aura, /left: 10%; top: -6%; width: 80%; height: 74%;/);
    assert.match(rule(".glow"), /left: 10%; top: -6%; width: 80%; height: 74%;/);
    const streak = rgbaList(FLOOR_STREAKS);
    assert.ok(streak.length >= 6 && streak.every((c) => isBlue(c) || isWhiteHot(c)), JSON.stringify(streak));
    assert.ok(streak.filter(isRoyal).length >= 4, "royal-blue / indigo wash");
    assert.match(FLOOR_STREAKS, /st\.addColorStop\(0\.5, `rgba\(255,255,255,/, "white-hot streak core");
    assert.match(FLOOR_STREAKS, /fl\.lineWidth = 1\.2;/, "crisp streak line");
    for (const sel of [".halo", ".glow", ".seams"]) {
      const g = new RegExp(`\\${sel} \\{[^}]*background: radial-gradient\\(([^;]*)\\);`).exec(HTML)[1];
      assert.ok(rgbaList(g).every(isWarm), `${sel} stays gold`);
    }
    const pool = between(JS, "const pool = fl.createRadialGradient", "fl.fillStyle = pool");
    for (const c of ["rgba(255,224,102,", "rgba(255,168,34,", "rgba(255,115,0,"]) assert.ok(pool.includes(c), c);
    assert.match(JS, /core\.addColorStop\(0, `rgba\(255,224,102,/, "hive core glow stays gold");
  });
});

describe("v1.2.18 snap-crackle timing: a hard multi-stroke strobe, never a slow fading blue lamp", () => {
  test("the timing constants: 10-32 ms hops, 25-45 ms stroke, 18-35 ms dip to 5-18 %, restrike 85-100 %, 45-80 ms tail", () => {
    const e = engine();
    const plain = (a) => [...a];
    assert.deepEqual(plain(e.HOP), [0.01, 0.032]);
    assert.deepEqual(plain(e.STROKE), [0.025, 0.045]);
    assert.deepEqual(plain(e.DIP), [0.018, 0.035]); assert.deepEqual(plain(e.DIP_LEVEL), [0.05, 0.18]);
    assert.deepEqual(plain(e.RESTRIKE), [0.025, 0.05]); assert.deepEqual(plain(e.RESTRIKE_LEVEL), [0.85, 1]);
    assert.deepEqual(plain(e.SNAP3), [0.02, 0.035]); assert.deepEqual(plain(e.SNAP3_LEVEL), [0.6, 0.9]);
    assert.deepEqual(plain(e.TAIL), [0.045, 0.08]);
    assert.deepEqual(plain(e.REJITTER), [0.016, 0.022]);
    assert.deepEqual(plain(e.SPARK_LIFE), [0.11, 0.22]);
    assert.ok(e.HOP[1] <= 0.035, "hole-to-hole hop <= 35 ms");
    assert.doesNotMatch(ENGINE, /Math\.exp\(|rand\(0\.035, 0\.12\)|b\.arcT = 0\.04|on \/ 0\.03/, "the slow bell envelope, slow stagger, 40 ms re-jitter and lit ramp are gone");
  });

  test("strike waveform: instant 1.0 stroke -> hard dip -> instant restrike -> optional 3rd snap -> razor tail, all sub-300 ms", () => {
    const e = engine();
    let third = 0;
    for (let k = 0; k < 5000; k++) {
      const maxAt = k % 2 ? 0 : 4 * Math.random() * 0.032;
      const w = e.strikeWave(maxAt);
      const dur = (i) => w[i].end - (i ? w[i - 1].end : 0);
      assert.ok(w.length === 4 || w.length === 6, `segments ${w.length}`);
      assert.equal(w[0].from, 1); assert.equal(w[0].to, 1, "1st stroke at full power");
      assert.ok(dur(0) >= 0.025 && dur(0) <= 0.045, `stroke ${dur(0)}`);
      assert.ok(w[1].to >= 0.05 && w[1].to <= 0.18 && dur(1) >= 0.018 && dur(1) <= 0.035, "hard dip");
      assert.ok(w[2].to >= 0.85 && w[2].to <= 1 && dur(2) >= 0.025, "instant restrike");
      assert.ok(w[2].end >= maxAt + 0.015 - 1e-9, "every hole is reached before the restrike ends");
      if (maxAt + 0.015 <= w[1].end + 0.025) assert.ok(dur(2) <= 0.05, `restrike ${dur(2)}`);
      if (w.length === 6) {
        third++;
        assert.ok(w[3].to >= 0.05 && w[3].to <= 0.18 && dur(3) >= 0.018 && dur(3) <= 0.035, "2nd dip");
        assert.ok(w[4].to >= 0.6 && w[4].to <= 0.9 && dur(4) >= 0.02 && dur(4) <= 0.035, "3rd quick snap");
      }
      for (let i = 0; i < w.length - 1; i++) assert.equal(w[i].from, w[i].to, "flat strobe steps: instant edges");
      const tail = w.at(-1);
      assert.equal(tail.to, 0); assert.equal(tail.from, w.at(-2).to);
      assert.ok(dur(w.length - 1) >= 0.045 && dur(w.length - 1) <= 0.08, `tail ${dur(w.length - 1)}`);
      assert.ok(tail.end >= 0.113 && tail.end < 0.3, `whole strike ${(tail.end * 1000).toFixed(0)} ms (sub-300 ms)`);
    }
    assert.ok(third > 2500 && third < 3500, `~60 % get a 3rd snap (${third})`);
    const w = [{ end: 0.03, from: 1, to: 1 }, { end: 0.05, from: 0.1, to: 0.1 }, { end: 0.1, from: 0.9, to: 0.9 }, { end: 0.16, from: 0.9, to: 0 }];
    assert.equal(e.strikeLevel(w, 0), 1); assert.equal(e.strikeLevel(w, 0.04), 0.1); assert.equal(e.strikeLevel(w, 0.07), 0.9);
    assert.ok(Math.abs(e.strikeLevel(w, 0.13) - 0.45) < 1e-9); assert.equal(e.strikeLevel(w, 0.2), 0); assert.equal(e.strikeLevel(w, -0.01), 0);
  });

  test("instant attack: the very first frame of a burst is full brightness, seed hole and --flash included (0-15 ms)", () => {
    for (const dt of [0.001, 0.008, 1 / 60]) {
      const e = engine();
      e.fireBurst(5);
      e.updateBursts(dt);
      const b = e.bursts[0];
      assert.equal(b.level, 1, `level after ${dt * 1000} ms`);
      assert.equal(b.lit[0], 1, "seed hole snaps on with no ramp");
      assert.equal(e.flashLevel, 1, "--flash jumps straight to 1");
    }
  });

  test("simulated at 1 ms: every burst stutters (stroke -> dip -> restrike), each edge a 1-step jump, then drops to 0 fast", () => {
    const e = engine();
    for (let k = 0; k < 400; k++) {
      e.bursts.length = 0;
      e.fireBurst(k % HOLES.length);
      const b = e.bursts[0];
      const lv = [];
      while (e.bursts.includes(b)) { e.updateBursts(0.001); if (e.bursts.includes(b)) lv.push(b.level); e.bursts.splice(1); }
      assert.ok(lv.length < 300, `burst lasted ${lv.length} ms`);
      let rises = 0, falls = 0;
      for (let i = 1; i < lv.length; i++) { if (lv[i] - lv[i - 1] > 0.5) rises++; if (lv[i - 1] - lv[i] > 0.5) falls++; }
      assert.ok(rises >= 1 && falls >= 1, "hard dip + instant restrike (>= 0.5 jumps within 1 ms)");
      const holeOn = b.at.map((a) => Math.ceil(a * 1000));
      assert.ok(Math.max(...holeOn) < lv.length, "every hole ignites while the strike is live");
    }
  });

  test("bolt vertices re-jitter every 16-22 ms (1-2 frames) and instantly when a new hop lands", () => {
    const e = engine();
    e.fireBurst(5);
    const b = e.bursts[0];
    let prev = null, changes = 0, frames = 0, sinceChange = 0, maxStale = 0;
    while (e.bursts.includes(b)) {
      e.updateBursts(1 / 60);
      e.bursts.splice(1);
      if (!e.bursts.includes(b)) break;
      frames++;
      if (b.arcs !== prev) { changes++; sinceChange = 0; prev = b.arcs; } else maxStale = Math.max(maxStale, ++sinceChange);
      assert.ok(b.arcT <= 0.022, "next re-jitter <= 22 ms away");
    }
    assert.ok(maxStale <= 1, `a bolt shape never survives more than 2 frames (${maxStale + 1})`);
    assert.ok(changes >= frames / 2, `${changes} re-jitters in ${frames} frames`);
  });

  test("rapid-fire flurries: 2-3 snappy strikes ~0.1-0.22 s apart, then a 0.5-1.1 s honey-gold breath; never a metronome", () => {
    const e = engine();
    const fires = []; let t = 0; const known = new Set();
    for (let f = 0; f < 60 * 600; f++) {
      e.updateBursts(1 / 60); t += 1 / 60;
      for (const b of e.bursts) if (!known.has(b)) { known.add(b); fires.push({ t, life: b.life }); }
    }
    const gaps = fires.slice(1).map((f, i) => f.t - fires[i].t);
    const short = gaps.filter((g) => g < 0.3), long = gaps.filter((g) => g >= 0.3);
    assert.ok(short.length > 300 && long.length > 200, `${short.length} in-flurry gaps, ${long.length} breaths`);
    for (const g of short) assert.ok(g >= 0.1 - 1 / 60 && g <= 0.22 + 2 / 60, `flurry gap ${g}`);
    // a breath = the strike's remaining life + 0.5-1.1 s of dark, honey-gold rest
    for (const g of long) assert.ok(g >= 0.5 + 0.1 && g <= 1.1 + 0.3 + 2 / 60, `breath ${g}`);
    // flurry sizes: mostly 2-3 strikes
    const sizes = []; let n = 1;
    for (const g of gaps) { if (g < 0.3) n++; else { sizes.push(n); n = 1; } }
    const multi = sizes.filter((s) => s >= 2 && s <= 3).length;
    assert.ok(multi / sizes.length > 0.85, `${((100 * multi) / sizes.length).toFixed(0)} % of flurries hold 2-3 strikes`);
    assert.ok(Math.max(...sizes) <= 3);
    for (const s of sizes.filter((x) => x >= 2)) assert.ok(s <= 3);
    const mean = gaps.reduce((a, g) => a + g, 0) / gaps.length;
    const sd = Math.sqrt(gaps.reduce((a, g) => a + (g - mean) ** 2, 0) / gaps.length);
    assert.ok(sd / mean > 0.5, `irregular rhythm (cv ${(sd / mean).toFixed(2)})`);
    for (const f of fires) assert.ok(f.life < 0.3, "every strike is sub-300 ms");
  });

  test("snappy sparks: fast 220-480 px/s launch and a crisp 110-220 ms life", () => {
    const e = engine();
    for (let k = 0; k < 200; k++) e.sparkHole(k % HOLES.length);
    assert.ok(e.sparks.length >= 1000);
    for (const s of e.sparks) {
      const life = 1 / s.decay;
      assert.ok(life >= 0.11 - 1e-9 && life <= 0.22 + 1e-9, `spark life ${life}`);
      assert.ok(Math.hypot(s.vx, s.vy) >= 180, "fast launch");
    }
  });

  test(".flashbloom and .elecaura snap with --flash: transition none, no animation, so they strobe at full frame rate", () => {
    for (const sel of [".flashbloom", ".elecaura"]) {
      const r = rule(sel);
      assert.match(r, /opacity: calc\(var\(--flash\) \* [\d.]+\); transition: none; \}?$/, `${sel} transition: none`);
      assert.doesNotMatch(r.replace("transition: none;", ""), /transition|animation/, `${sel} has no smoothing`);
    }
    assert.match(GOLD, /stage\.style\.setProperty\("--flash", flashLevel\.toFixed\(3\)\);/, "--flash is written raw every frame");
  });
});

// ------------------------------------------------------------------ whole-hive overpower: flood + gold duck
const FLOOD_SRC = between(JS, "function strokePts(", "function drawLight(");
const HIVE_BOX = { x: 352, y: 135, w: 536, h: 494, s: 536 / 998 };
/** The real burst engine + drawHiveFlood running against a recording 2D context. */
function floodRig() {
  const calls = [];
  const el = {
    strokeStyle: "", fillStyle: "", lineWidth: 1, lineJoin: "", lineCap: "", path: [], arcAt: null,
    beginPath() { this.path = []; }, moveTo(x, y) { this.path.push([x, y]); }, lineTo(x, y) { this.path.push([x, y]); },
    arc(x, y, r) { this.arcAt = [x, y, r]; },
    stroke() { calls.push({ op: "stroke", style: this.strokeStyle, w: this.lineWidth, pts: this.path.slice() }); },
    fill() { calls.push({ op: "fill", style: this.fillStyle, at: this.arcAt }); },
    createRadialGradient(x0, y0, r0, x1, y1, r1) { return { stops: [], at: [x1, y1, r1], addColorStop(o, c) { this.stops.push([o, c]); } }; },
  };
  const sb = { Math, HOLES, SEAMS, SEAM_HEX, REDUCED: false, hive: HIVE_BOX, el, W: 1240, H: 860 };
  vm.createContext(sb);
  vm.runInContext(`
    const rand = (a, b) => a + Math.random() * (b - a);
    const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
    const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
    const toScreen = (x, y) => [hive.x + x * hive.w, hive.y + y * hive.h];
    const EDGE_PAD = 40;
    const edgeSafe = (x, y, r) => Math.max(0, Math.min(r, x - EDGE_PAD, y - EDGE_PAD, W - EDGE_PAD - x, H - EDGE_PAD - y));
    const seamContour = (i) => { const [xL, yO, xFL, xFR, yF, xR] = SEAM_HEX[i]; return [[xL, yO], [xFL, yF], [xFR, yF], [xR, yO]]; };
    ${ENGINE}
    ${FLOOD_SRC}
    globalThis.api = { drawHiveFlood, seamFlashes, FLOOD_ALPHA, updateBursts, bursts, get flashLevel() { return flashLevel; } };`, sb);
  return Object.assign(sb.api, { calls, reset: () => calls.splice(0) }); // keep the live flashLevel getter
}
const alphaOf = (style) => Number(/rgba\([^)]*,([\d.]+)\)$/.exec(style)[1]);
const colorOf = (style) => /rgba\((\d+,\d+,\d+),/.exec(style)[1];
const scr = ([x, y]) => [HIVE_BOX.x + x * HIVE_BOX.w, HIVE_BOX.y + y * HIVE_BOX.h];

describe("v1.2.18 whole-hive overpower: every flash floods ALL 9 \\___/ seams + ALL 26 holes electric blue-white", () => {
  test("idle (--flash 0): the flood draws nothing, so the hive rests in rich honey-gold", () => {
    const r = floodRig();
    r.drawHiveFlood(r.seamFlashes([]), 0);
    assert.equal(r.calls.length, 0);
  });

  test("one sparking hole at full flash: all 9 seams flooded end to end (outer-left \\ -> front ___ -> outer-right /) at 78-98 %", () => {
    const r = floodRig();
    assert.deepEqual([...r.FLOOD_ALPHA], [0.78, 0.98]);
    for (const h of [0, 4, 13, 22]) {
      r.reset();
      r.drawHiveFlood(r.seamFlashes([{ holes: [h], lit: [1] }]), 1);
      const strokes = r.calls.filter((c) => c.op === "stroke");
      assert.equal(strokes.length, 9 * 3, "3 layers per seam");
      const flood = strokes.filter((c) => colorOf(c.style) === "96,165,250"); // vivid blue-white flood body
      assert.equal(flood.length, 9);
      flood.forEach((c, i) => {
        const [xL, yO, , , yF, xR] = SEAM_HEX[i];
        const a = alphaOf(c.style);
        assert.ok(a >= 0.78 - 1e-9 && a <= 0.98 + 1e-9, `seam ${i}: ${a} inside the 0.78-0.98 overpower band`);
        const [x0, y0] = c.pts[0], [x1, y1] = c.pts.at(-1);
        assert.ok(Math.abs(x0 - scr([xL, yO])[0]) < 3 && Math.abs(y0 - scr([xL, yO])[1]) < 3, `seam ${i} starts at the outer-left corner`);
        assert.ok(Math.abs(x1 - scr([xR, yO])[0]) < 3 && Math.abs(y1 - scr([xR, yO])[1]) < 3, `seam ${i} ends at the outer-right corner`);
        const lowest = Math.max(...c.pts.map((p) => p[1]));
        assert.ok(Math.abs(lowest - scr([0, yF])[1]) < 3, `seam ${i} dips through the flat front face`);
        assert.ok(c.w >= 3 && c.w <= 6, `seam ${i}: ${c.w.toFixed(2)} px flood`);
      });
      const alphas = flood.map((c) => alphaOf(c.style));
      assert.equal(Math.max(...alphas), 0.98, "hottest on the seams beside the sparking hole");
      // white-hot shimmer + electric-blue spill on every seam too
      assert.equal(strokes.filter((c) => colorOf(c.style) === "244,249,255").length, 9);
      assert.equal(strokes.filter((c) => colorOf(c.style) === "59,130,246").length, 9);
      // every one of the 26 holes floods: an ice-white core at 98 % -> blue-white -> electric blue -> 0
      const fills = r.calls.filter((c) => c.op === "fill");
      assert.equal(fills.length, 26);
      fills.forEach((f, k) => {
        const [hx, hy] = scr(HOLES[k]);
        assert.ok(Math.abs(f.style.at[0] - hx) < 1e-6 && Math.abs(f.style.at[1] - hy) < 1e-6, `hole ${k} centered`);
        assert.equal(f.style.stops[0][1], "rgba(244,249,255,0.980)");
        assert.ok(f.style.stops.slice(1, -1).every(([, c]) => isBlue(colorOf(c).split(",").map(Number)) && alphaOf(c) >= 0.75), `hole ${k} electric blue`);
        assert.equal(alphaOf(f.style.stops.at(-1)[1]), 0, "soft edge");
      });
    }
  });

  test("the flood strobes with --flash (dip -> dimmer, restrike -> brighter) and every color is electric blue / white-hot", () => {
    const r = floodRig();
    const fl = r.seamFlashes([{ holes: [5], lit: [1] }]);
    r.drawHiveFlood(fl, 1); const full = r.calls.slice(); r.reset();
    r.drawHiveFlood(fl, 0.1); const dip = r.calls.slice();
    full.forEach((c, i) => {
      const s = c.op === "stroke" ? c.style : c.style.stops[0][1];
      const d = dip[i].op === "stroke" ? dip[i].style : dip[i].style.stops[0][1];
      assert.ok(Math.abs(alphaOf(d) - alphaOf(s) * 0.1) < 0.002, "alpha scales with --flash");
    });
    for (const c of full.filter((x) => x.op === "stroke")) {
      const rgb = colorOf(c.style).split(",").map(Number);
      assert.ok(isBlue(rgb) || isWhiteHot(rgb), `${rgb} is electric blue / white-hot (never gold)`);
    }
  });

  test("live plasma, never a flat neon strip: the flooded groove is re-jittered every frame (small kinks, on the groove)", () => {
    const r = floodRig();
    const fl = r.seamFlashes([{ holes: [3], lit: [1] }]);
    r.drawHiveFlood(fl, 1); const a = r.calls[1].pts; r.reset();
    r.drawHiveFlood(fl, 1); const b = r.calls[1].pts;
    assert.ok(a.length > 20, `${a.length} kinked points (not a 4-vertex straight strip)`);
    assert.notDeepEqual(a, b, "a new crackle every frame");
    const cont = seamContourScr(0);
    const off = Math.max(...a.map((p) => distToPolyline(p, cont)));
    assert.ok(off > 0.2 && off < 2.5, `kinks ${off.toFixed(2)} px off the groove`);
    // the broken white-hot crackle pockets still ride on top of the flood
    assert.match(ELEC, /const flashes = seamFlashes\(bursts\);\n  drawHiveFlood\(flashes, flashLevel\);\n  drawSeamFlashes\(flashes\);/);
  });

  test("live simulation: whenever a strike is live the whole hive floods; the instant it ends, nothing (snaps back to gold)", () => {
    const r = floodRig();
    let on = 0, off = 0;
    for (let fr = 0; fr < 60 * 60; fr++) {
      r.updateBursts(1 / 60); r.reset();
      r.drawHiveFlood(r.seamFlashes(r.bursts), r.flashLevel);
      if (r.flashLevel >= 0.02) { on++; assert.equal(r.calls.filter((c) => c.op === "fill").length, 26); assert.equal(r.calls.filter((c) => c.op === "stroke").length, 27); }
      else { off++; assert.equal(r.calls.length, 0); }
      for (const b of r.bursts) assert.ok(b.life >= 0.113 - 1e-9 && b.life <= 0.3, `snappy ${Math.round(b.life * 1000)} ms strike`);
    }
    assert.ok(on > 0 && off > on, `flood frames ${on}, honey-gold frames ${off}`);
  });

  test("the warm .halo / .glow / .seams duck with --flash (opacity filter, transition: none) and snap straight back", () => {
    assert.match(rule("#stage"), /--flash: 0; --duck: calc\(1 - var\(--flash\) \* \.88\);/);
    for (const sel of [".halo", ".glow"]) assert.match(rule(sel), /filter: blur\([\d.]+px\) opacity\(var\(--duck\)\); transition: none;/, sel);
    assert.match(rule(".seams"), /mix-blend-mode: screen;[\s\S]*filter: opacity\(var\(--duck\)\); transition: none;/);
    const media = between(HTML, "@media (max-height: 800px)", "@keyframes hivePulse");
    assert.match(media, /\.halo \{[^}]*filter: blur\(16px\) opacity\(var\(--duck\)\);/); assert.match(media, /\.glow \{[^}]*filter: blur\(12px\) opacity\(var\(--duck\)\);/);
    const duck = (f) => 1 - f * 0.88;
    assert.equal(duck(0), 1, "idle: full honey-gold"); assert.ok(Math.abs(duck(1) - 0.12) < 1e-9, "peak: gold ducked to 12 %");
    // the gold #fx-canvas glows (core, seam bloom, hole embers) duck the same way
    assert.match(GOLD, /const ca = \(0\.1 \+ 0\.12 \* pulse\) \* duck;/);
    assert.match(GOLD, /const sa = \(0\.1 \+ 0\.16 \* pulse\) \* duck;/);
    assert.match(GOLD, /\(\(0\.16 \+ 0\.14 \* pulse\) \* duck\)\.toFixed\(3\)/);
  });

  test(".elecaura + .flashbloom surge vivid electric blue-white around the whole tower (closest-side, no hard edges)", () => {
    for (const [sel, min] of [[".elecaura", 0.95], [".flashbloom", 0.85]]) {
      const r = rule(sel);
      const stops = [...(/radial-gradient\(([^;]*)\);/.exec(r)[1]).matchAll(/rgba\(([^)]*)\)/g)].map((m) => m[1].split(",").map(Number));
      const [r0, g0, b0, a0] = stops[0];
      assert.ok(r0 >= 200 && g0 >= 220 && isBlue([r0, g0, b0]), `${sel}: blue-white core ${stops[0]}`);
      assert.ok(a0 >= 0.5, `${sel}: strong core alpha ${a0}`);
      assert.equal(stops.at(-1)[3], 0);
      assert.ok(Number(/opacity: calc\(var\(--flash\) \* ([\d.]+)\);/.exec(r)[1]) >= min, `${sel} surges`);
    }
  });

  test("glossy porcelain floor: the gold pool + mirror duck and a bright blue-white pool reflects every strike", () => {
    assert.match(JS, /const a = clamp\(\(0\.26 \+ 0\.16 \* pulse\) \* \(1 - 0\.75 \* flash\), 0, 0\.92\);/);
    assert.match(JS, /fl\.globalAlpha = clamp\(\(0\.2 \+ 0\.12 \* pulse\) \* \(1 - 0\.6 \* flash\), 0, 0\.75\);/);
    const pool = between(FLOOR_STREAKS, "if (flash > 0.02) {", "for (const b of liveBursts)");
    const c = rgbaList(pool);
    assert.ok(c.length === 4 && c.every(isBlue), JSON.stringify(c));
    assert.ok(c[0][0] >= 140 && c[0][1] >= 190, "bright blue-white center");
    assert.match(pool, /rgba\(147,197,253,\$\{\(0\.78 \* flash\)/);
  });
});
function seamContourScr(i) { const [xL, yO, xFL, xFR, yF, xR] = SEAM_HEX[i]; return [[xL, yO], [xFL, yF], [xFR, yF], [xR, yO]].map(scr); }
function distToPolyline([px, py], pts) {
  let best = Infinity;
  for (let k = 0; k < pts.length - 1; k++) {
    const [ax, ay] = pts[k], [bx, by] = pts[k + 1], dx = bx - ax, dy = by - ay;
    const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy || 1)));
    best = Math.min(best, Math.hypot(px - ax - t * dx, py - ay - t * dy));
  }
  return best;
}

// ------------------------------------------------------------------ full-window image viewer
describe("v1.2.18 full-window image viewer: every chat image opens full-window (never the Side Preview)", () => {
  const APP = read("web", "app.js"); const IDX = read("web", "index.html"); const CSS = read("web", "styles.css");
  test("markup: one #lightbox dialog with a semi-translucent × close button and the image", () => {
    assert.match(IDX, /<div class="lightbox" id="lightbox" role="dialog" aria-modal="true" aria-label="[^"]+" tabindex="-1" hidden>(?:<button type="button" class="lightbox-annotate" id="lightboxAnnotate" data-lb-annotate [^>]*>[\s\S]*?<\/button>)?<button type="button" class="lightbox-close" id="lightboxClose" aria-label="Close image viewer" data-tip="Close \(Esc\)">×<\/button><img id="lightboxImg" alt=""><\/div>/);
  });

  test("styles: fixed inset 0, rgba(8, 10, 14, 0.88) + blur backdrop, 96vw x 94vh contain, minimal × (brighter on hover)", () => {
    const r = (sel) => new RegExp(`(?:^|\\n)${sel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\{([^}]*)\\}`).exec(CSS)?.[1] ?? "";
    assert.match(r(".lightbox"), /position: fixed; inset: 0; background: rgba\(8, 10, 14, 0\.88\); backdrop-filter: blur\(\d+px\);/);
    assert.match(r(".lightbox img"), /max-width: 96vw; max-height: 94vh;[^}]*object-fit: contain;/);
    assert.match(r(".lightbox-close"), /position: absolute; top: \d+px; right: \d+px;[^}]*background: rgba\(20, 22, 26, 0\.55\);/);
    assert.doesNotMatch(r(".lightbox-close"), /box-shadow: 0 \d+px \d+px|height: [4-9]\dpx/, "no bulky chrome");
    const hover = /rgba\((\d+), (\d+), (\d+), ([\d.]+)\)/.exec(r(".lightbox-close:hover")).slice(1).map(Number);
    assert.ok(hover[0] > 20 && hover[3] > 0.55, "brighter on hover");
  });

  test("routing: image links follow Settings › Chat Links (v2.8.4 default 'Full-window viewer' -> openLightbox with the link as the focus return)", () => {
    const ol = APP.slice(APP.indexOf("function openLink(kind, target, from = null) {"), APP.indexOf("async function copyText("));
    assert.match(ol, /const type = classifyLinkTarget\(kind, target\);\n  const action = linkClickAction\(S\.st\?\.settings, type\);/);
    assert.match(ol, /if \(action === "lightbox"\) \{ openLightbox\(target, from\); return; \}/);
    assert.match(ol, /if \(type === "image"\) \{ setTab\("chat"\); sidePreview\.showImage\(target\); return; \}/);
    assert.equal((APP.match(/openLink\(link\.dataset\.linkKind, link\.dataset\.href, link\)/g) || []).length, 4, "main chat, split panes, side-pane transcript, keyboard");
    assert.doesNotMatch(APP, /openLink\(link\.dataset\.linkKind, link\.dataset\.href\)/);
    assert.equal((APP.match(/sidePreview\.showImage\(/g) || []).length, 3, "the Open in Side Panel menu action + v1.3.0 Project File Explorer image preview + v2.3 Chat Links side_panel click");
    assert.match(APP, /if \(isImageFilePath\(relPath\)\) \{\n\s+setTab\("chat"\);\n\s+sidePreview\.showImage\(relPath\);/);
    assert.match(APP, /openSidePanel: \(t\) => sidePreview\.showImage\(t\)/);
    const menu = read("web", "menu_items.js");
    for (const s of ['label: "Open in File Explorer"', 'label: "Open in Default app"', 'label: "Copy path"', 'label: "Open in Side Panel"']) assert.ok(between(menu, "export function imageMenu(", "export function webLinkMenu(").includes(s), s);
  });

  test("closing: × or backdrop click, Escape (global + dialog); a click on the image itself keeps it open", () => {
    assert.match(APP, /\$\("#lightbox"\)\.onclick = \(e\) => \{ if \(e\.target !== \$\("#lightboxImg"\)\) closeLightbox\(\); \};/);
    assert.match(APP, /if \(\["Escape", "Enter", " "\]\.includes\(e\.key\)\) \{ e\.preventDefault\(\); e\.stopPropagation\(\); closeLightbox\(\); \}/);
    assert.match(APP, /if \(e\.key === "Escape"\) \{ if \(!\$\("#lightbox"\)\.hidden\) closeLightbox\(\);/);
    assert.match(APP, /function fitLightbox\(\) \{[\s\S]*window\.innerWidth \* 0\.96[\s\S]*window\.innerHeight \* 0\.94/, "scaled to fill 96 % x 94 % of the window");
  });

  test(".png / .jpg / .jpeg / .gif / .webp / .bmp / .svg links are images; .md / .js / .json / .txt / .diff stay files", async () => {
    const { classifyLink } = await import("../web/render_utils.js");
    for (const f of ["a.png", "b.JPG", "c.jpeg", "d.gif", "e.webp", "f.bmp", "g.svg"]) assert.equal(classifyLink(`file:///C:/shots/${f}`)?.kind, "image", f);
    for (const f of ["notes.md", "app.js", "data.json", "log.txt", "change.diff"]) assert.equal(classifyLink(`C:/src/${f}`)?.kind, "file", f);
    const lo = await import("../server/local_open.mjs");
    assert.equal(lo.imageTypeFor("C:/x/a.bmp"), "image/bmp"); assert.equal(lo.imageTypeFor("C:/x/a.svg"), "image/svg+xml");
    assert.ok(lo.sniffImage(Buffer.from("BM6\0\0\0"), ".bmp") && !lo.sniffImage(Buffer.from("MZ\x90\0"), ".bmp"));
    assert.ok(lo.sniffImage(Buffer.from('<?xml version="1'), ".svg") && lo.sniffImage(Buffer.from("  <svg xmlns="), ".svg") && !lo.sniffImage(Buffer.from("MZ\x90\0 not svg"), ".svg"));
    assert.match(read("server", "index.mjs"), /type === "image\/svg\+xml" \? \{ "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox" \}/, "SVG previews never run script");
  });
});

/** A real w x h RGBA PNG (solid color), no dependencies. */
function makePng(w, h, [r, g, b]) {
  const crcT = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const x of buf) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type, "latin1"), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  const raw = Buffer.alloc(h * (w * 4 + 1));
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set([r, g, b, 255], y * (w * 4 + 1) + 1 + x * 4);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
/** A real 24-bit w x h BMP (solid color). */
function makeBmp(w, h, [r, g, b]) {
  const row = Math.ceil((w * 3) / 4) * 4, size = 54 + row * h, buf = Buffer.alloc(size);
  buf.write("BM", 0, "latin1"); buf.writeUInt32LE(size, 2); buf.writeUInt32LE(54, 10); buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(w, 18); buf.writeInt32LE(h, 22); buf.writeUInt16LE(1, 26); buf.writeUInt16LE(24, 28); buf.writeUInt32LE(row * h, 34);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) buf.set([b, g, r], 54 + y * row + x * 3);
  return buf;
}

describe("v1.2.18 real headless Chrome: clicking ANY chat image opens the full-window viewer (v2.8.4: the default again)", { skip: findBrowser() ? false : "no Chrome / Edge found" }, () => {
  let demo; let page; const W = 1300, H = 800;
  before(async () => {
    demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app", "billing-service"] }, serverOptions: { requireAuth: true } });
    const shots = path.join(demo.projectDir, "shots"); fs.mkdirSync(shots, { recursive: true });
    fs.writeFileSync(path.join(shots, "wide.png"), makePng(160, 90, [40, 120, 230]));
    fs.writeFileSync(path.join(shots, "tall.bmp"), makeBmp(30, 60, [230, 160, 40]));
    fs.writeFileSync(path.join(shots, "mack poses.png"), makePng(48, 24, [200, 80, 60]));
    const st = demo.app.store;
    assert.equal(st.state.settings.linkClick.image, "lightbox", "v2.8.4: a fresh install starts on the full-window viewer"); // nothing here picks it
    const tid = st.importThread({ projectId: demo.projectId, title: "Image viewer demo", importedFrom: "codex", importedKey: "demo:v1218:viewer", messages: [
      { role: "user", text: "show me the screenshots", at: Date.UTC(2026, 11, 13, 10) },
      { role: "assistant", text: "Here: [wide.png](shots/wide.png) and [tall.bmp](shots/tall.bmp); notes in `shots/notes.md`." + ` [Mack's poses](${pathToFileURL(path.join(shots, "mack poses.png")).href}) [Lost poses](${pathToFileURL(path.join(shots, "lost.png")).href})`, at: Date.UTC(2026, 11, 13, 10, 1) },
    ] }).thread.id;
    fs.mkdirSync(path.join(demo.dataDir, "attachments"), { recursive: true }); fs.writeFileSync(path.join(demo.dataDir, "attachments", "up_0123456789.png"), makePng(40, 20, [90, 90, 200])); // v2.8.4: a missing picture no longer keeps the viewer open
    st.addMessage(tid, { role: "user", text: "uploaded", meta: { attachments: [{ name: "up.png", url: "/api/attachments/up_0123456789.png" }] } });
    st.addMessage(tid, { role: "user", text: "imported", meta: { attachments: [{ name: "imported.png", path: path.join(shots, "wide.png"), kind: "image" }] } });
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width: W, height: H });
    await page.openThread(tid);
  });
  after(async () => { const removed = await page?.close(); assert.notEqual(removed, false, "temp Chrome profile removed"); try { await demo?.close(); } catch { /* closed */ } await rmDirRetry(demo?.dataDir); });
  const LB = `document.getElementById("lightbox")`;
  const state = () => page.evaluate(`(() => { const lb = ${LB}, i = document.getElementById("lightboxImg"), x = document.getElementById("lightboxClose"); const ir = i.getBoundingClientRect(), xr = x.getBoundingClientRect(), r = lb.getBoundingClientRect();
    return { open: !lb.hidden, src: i.getAttribute("src") || "", nw: i.naturalWidth, iw: ir.width, ih: ir.height, ix: ir.left + ir.width / 2, iy: ir.top + ir.height / 2, lb: [r.width, r.height], x: [xr.left, xr.top, xr.width, xr.height], xbg: getComputedStyle(x).backgroundColor, bg: getComputedStyle(lb).backgroundColor, side: !document.getElementById("sidePreview").hidden, focus: document.activeElement === lb }; })()`);
  const center = (sel) => page.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); el.scrollIntoView({ block: "center" }); const r = el.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
  const clickSel = async (sel) => { await page.waitFor(`!!document.querySelector(${JSON.stringify(sel)})`, 4000); const c = await center(sel); await page.click(c.x, c.y); };

  test("a regular click on a local .png link in chat fills the whole window (not Side Preview); × closes it", async () => {
    await clickSel('#chatList a.lnk-image[data-href="shots/wide.png"]');
    await page.waitFor(`!${LB}.hidden && document.getElementById("lightboxImg").naturalWidth > 0`, 6000);
    const s = await state();
    assert.match(s.src, /\/api\/file\/preview\?path=shots%2Fwide\.png/);
    assert.equal(s.side, false, "the Side Preview stays closed");
    assert.deepEqual(s.lb, [W, H], "covers the entire window");
    assert.equal(s.bg, "rgba(8, 10, 14, 0.88)");
    assert.ok(Math.abs(s.iw - Math.floor(W * 0.96)) <= 1, `scaled up to 96vw: ${s.iw}`); // 160 x 90 -> 1248 x 702
    assert.ok(s.ih <= H * 0.94 + 1);
    assert.ok(s.x[0] + s.x[2] >= W - 40 && s.x[1] <= 30 && s.x[2] <= 40, `small × in the top-right: ${s.x}`);
    assert.equal(s.xbg, "rgba(20, 22, 26, 0.55)");
    await page.click(Math.round(s.ix), Math.round(s.iy));
    assert.equal((await state()).open, true, "a click on the image keeps it open");
    await page.click(Math.round(s.x[0] + s.x[2] / 2), Math.round(s.x[1] + s.x[3] / 2));
    await page.waitFor(`${LB}.hidden && document.activeElement === document.querySelector('#chatList a.lnk-image[data-href="shots/wide.png"]')`, 3000);
  });

  test("a .bmp link opens full-window too (scaled to 94vh) and a click on the dimmed backdrop closes it", async () => {
    await clickSel('#chatList a.lnk-image[data-href="shots/tall.bmp"]');
    await page.waitFor(`!${LB}.hidden && document.getElementById("lightboxImg").naturalWidth === 30`, 6000);
    const s = await state();
    assert.ok(Math.abs(s.ih - Math.floor(H * 0.94)) <= 1, `scaled up to 94vh: ${s.ih}`);
    assert.equal(s.side, false);
    await page.click(20, Math.round(H / 2));
    await page.waitFor(`${LB}.hidden`, 3000);
  });

  test("uploaded thumbnails and imported image previews open the viewer; Escape closes it", async () => {
    await clickSel("#chatList img.att-img");
    await page.waitFor(`!${LB}.hidden`, 3000);
    let s = await state();
    assert.match(s.src, /\/api\/attachments\/up_0123456789\.png/); assert.equal(s.side, false); assert.equal(s.focus, true);
    await page.evaluate(`${LB}.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); true`);
    await page.waitFor(`${LB}.hidden`, 3000);
    await clickSel("#chatList .att-tile-link[data-href], #chatList .att-chip.lnk-image[data-href]");
    await page.waitFor(`!${LB}.hidden && document.getElementById("lightboxImg").naturalWidth > 0`, 6000);
    s = await state();
    assert.match(s.src, /\/api\/file\/preview\?path=.*wide\.png/); assert.equal(s.side, false);
    await page.evaluate(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); true`);
    await page.evaluate(`${LB}.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); true`);
    await page.waitFor(`${LB}.hidden`, 3000);
  });

  // the first line box of the link: one that wraps has its middle between two lines
  const byText = (t) => `[...document.querySelectorAll("#chatList a.lnk-image")].find((a) => a.textContent.trim() === ${JSON.stringify(t)})`;
  const clickText = async (t) => { await page.waitFor(`!!${byText(t)}`, 4000); const c = await page.evaluate(`(() => { const el = ${byText(t)}; el.scrollIntoView({ block: "center" }); const r = el.getClientRects()[0]; return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`); await page.click(c.x, c.y); };
  test("v2.8.4: [Mack's poses](file:///...) opens #lightbox by default, not the Side Panel", async () => {
    await clickText("Mack's poses");
    await page.waitFor(`!${LB}.hidden && document.getElementById("lightboxImg").naturalWidth === 48`, 6000);
    assert.equal((await state()).side, false, "the Side Panel stays closed");
    await page.evaluate(`${LB}.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); true`);
    await page.waitFor(`${LB}.hidden`, 3000);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(await page.evaluate(`document.getElementById("toast").classList.contains("err") && !document.getElementById("toast").hidden`), false, "closing a good picture shows no error");
  });
  test("v2.8.4: a missing picture closes the viewer and says so instead of leaving an empty window", async () => {
    await clickText("Lost poses");
    await page.waitFor(`${LB}.hidden && !document.getElementById("toast").hidden && /Could not open lost\\.png/.test(document.getElementById("toast").textContent)`, 6000);
    assert.equal(await page.evaluate(`document.getElementById("lightboxImg").hasAttribute("src")`), false);
  });

  test("right-click on a chat image link still opens its menu (Open in File Explorer / Default app / Copy path)", async () => {
    const c = await center('#chatList a.lnk-image[data-href="shots/wide.png"]');
    await page.evaluate("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))"); // v1.2.29: centring really scrolls now (bottom breathing room); let its scroll event (which dismisses menus) land first
    await page.evaluate(`document.querySelector('#chatList a.lnk-image[data-href="shots/wide.png"]').dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: ${c.x}, clientY: ${c.y}, button: 2 })); true`);
    await page.waitFor(`!!document.querySelector(".ctx-menu")`, 3000);
    const labels = await page.evaluate(`[...document.querySelectorAll(".ctx-menu .ctx-label")].map((e) => e.textContent)`);
    for (const l of ["Open in File Explorer", "Open in Default app", "Copy path", "Open in Side Panel"]) assert.ok(labels.includes(l), l);
    assert.equal((await state()).open, false, "a right-click never opens the viewer");
    await page.evaluate(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); true`);
  });

  test("v2.3 Chat Links › Images = Side Panel: a click opens the image in the Side Panel, not the viewer", async () => {
    demo.app.store.updateSettings({ linkClick: { image: "side_panel" } });
    demo.app.store.emit("state", { settings: true }); // SSE "state" -> the client re-reads /api/state (settings included)
    await new Promise((r) => setTimeout(r, 900));
    await clickSel('#chatList a.lnk-image[data-href="shots/wide.png"]');
    await page.waitFor(`!document.getElementById("sidePreview").hidden && !!document.querySelector("#sidePreview .sp-img")`, 6000);
    assert.equal((await state()).open, false, "the full-window viewer stays closed");
  });

  test("no page errors", () => { assert.deepEqual(page.errors, []); });
});

describe("v1.2.18 streamlined installer (src-tauri/nsis/installer.nsi)", () => {
  const NSI = read("src-tauri", "nsis", "installer.nsi");
  const NSH = read("src-tauri", "nsis", "hooks.nsh");
  const strip = (s) => s.replace(/\r\n/g, "\n").split("\n").filter((l) => !l.trim().startsWith(";")).join("\n");
  const C = strip(NSI);
  const H = strip(NSH);
  const WRAP = /Function HmdPageReinstall\n([\s\S]*?)\nFunctionEnd/.exec(C)?.[1] ?? "";
  const INSTALL = /Section Install\n([\s\S]*?)\nSectionEnd/.exec(C)?.[1] ?? "";

  test("the 'Already Installed' maintenance page is skipped for ANY existing install (older, same or newer version)", () => {
    assert.ok(WRAP, "HmdPageReinstall wrapper exists");
    assert.match(C, /^Page custom HmdPageReinstall PageLeaveReinstall$/m, "Tauri's page is only reachable through the wrapper");
    assert.doesNotMatch(C, /^Page custom PageReinstall /m);
    // an existing NSIS install (uninstall key present) -> mark in-place + Abort, with no version gate in front of it
    assert.match(WRAP, /\$\{If\} "\$ExistingUninstallKeyValue\$ExistingUninstallString" != ""[\s\S]*?StrCpy \$HmdInPlaceUpgrade 1\s+Abort/);
    assert.doesNotMatch(WRAP, /\$\{If\} \$VersionCompareResult = (?:1|0)\b/, "no older/same split: every detected version skips the page");
    assert.doesNotMatch(WRAP, /\$ExistingVersion != ""/, "even an unknown version skips the page");
    // the only fall-through to Tauri's page: a WiX (MSI) install, or a downgrade when downgrades are disabled at compile time
    assert.match(WRAP, /Call FindWixInstall\s+\$\{If\} \$WixSearchResult == ""/);
    assert.match(WRAP, /!if "\$\{ALLOWDOWNGRADES\}" == "false"[\s\S]*?\$VersionCompareResult = -1[\s\S]*?Goto hmd_tauri_page/);
    assert.ok(WRAP.indexOf("Abort") < WRAP.lastIndexOf("Call PageReinstall"), "Abort happens before Tauri's page is ever built");
    // Abort in a custom page's show function skips the leave function too, so Tauri's uninstall branch never runs
    assert.doesNotMatch(WRAP, /ExecWait|Exec\b|PageLeaveReinstall|uninstall\.exe|UninstallCommand/i);
  });

  test("in-place update still sets $HmdInPlaceUpgrade = 1, writes upgrade:true and never touches %APPDATA%\\HivemindDesktop", () => {
    assert.match(WRAP, /^\s*StrCpy \$HmdInPlaceUpgrade 0/, "reset first");
    assert.match(C, /!define HMD_INPLACE_UPGRADE/);
    const preset = /Function HmdWritePreset([\s\S]*?)FunctionEnd/.exec(H)?.[1] ?? "";
    assert.match(preset, /StrCpy \$R6 "false"[\s\S]*\$\{If\} \$HmdInPlaceUpgrade = 1\s+StrCpy \$R6 "true"/, "upgrade:true keeps the user's routing priorities");
    for (const fn of ["CliSelectPageCreate", "ChatImportPageCreate"]) {
      const b = new RegExp(`Function ${fn}([\\s\\S]*?)FunctionEnd`).exec(H)?.[1] ?? "";
      assert.ok(b, fn);
      assert.doesNotMatch(b, /HmdInPlaceUpgrade = 1\s+Abort/, `${fn}: still shown on interactive upgrades / reinstalls`);
    }
    for (const src of [C, H]) {
      // file / folder deletes only (the uninstaller's DeleteRegValue of the autostart Run entry is a registry value)
      assert.doesNotMatch(src, /\b(?:RMDir|Delete)\s[^\n]*HivemindDesktop/i, "the data folder is never deleted");
      assert.doesNotMatch(src, /\b(?:RMDir|Delete)\s[^\n]*\$APPDATA[^\n]*\\(?:HivemindDesktop|\*)/i);
    }
    assert.match(INSTALL, /SetOutPath \$INSTDIR[\s\S]*CheckIfAppIsRunning[\s\S]*File "\$\{MAINBINARYSRCPATH\}"/, "running app closed, files overwritten in place");
  });

  test("InstFiles auto-advances: MUI_FINISHPAGE_NOAUTOCLOSE is not defined and Section Install ends with SetAutoClose true", () => {
    assert.doesNotMatch(C, /!define MUI_FINISHPAGE_NOAUTOCLOSE/);
    assert.doesNotMatch(H, /!define MUI_FINISHPAGE_NOAUTOCLOSE/, "hooks never re-define it");
    assert.match(C, /!ifdef MUI_FINISHPAGE_NOAUTOCLOSE\s+!undef MUI_FINISHPAGE_NOAUTOCLOSE\s+!endif/);
    assert.match(INSTALL, /SetAutoClose true\s*$/, "unconditional, interactive installs included");
    assert.doesNotMatch(INSTALL, /\$\{If\} \$PassiveMode = 1\s+SetAutoClose true/, "no longer passive-only");
    assert.doesNotMatch(C + H, /SetAutoClose false/);
    // order: InstFiles -> (CLI selector + Chat Import via PREFINISHPAGE) -> Finish with the Launch checkbox
    const iFiles = C.indexOf("!insertmacro MUI_PAGE_INSTFILES");
    const iUndef = C.indexOf("!undef MUI_FINISHPAGE_NOAUTOCLOSE");
    const iHook = C.indexOf("!insertmacro NSIS_HOOK_PREFINISHPAGE");
    const iFinish = C.indexOf("!insertmacro MUI_PAGE_FINISH");
    assert.ok(iFiles > 0 && iFiles < iUndef && iUndef < iHook && iHook < iFinish);
    assert.match(C, /!define MUI_FINISHPAGE_RUN\n!define MUI_FINISHPAGE_RUN_FUNCTION RunMainBinary/, "Finish page keeps the Launch checkbox");
  });

  test("HARD SAFETY: zero RMDir /r and zero wildcard deletes in installer.nsi and hooks.nsh", () => {
    for (const src of [C, H]) {
      assert.doesNotMatch(src, /\bRMDir\s+(?:\/REBOOTOK\s+)?\/r\b/i);
      assert.doesNotMatch(src, /\b(?:Delete|RMDir)\b[^\n]*[*?]/, "no wildcard deletes");
    }
  });
});

describe("v1.2.18 release hygiene", () => {
  test("version synced everywhere + CHANGELOG entry + suite wired into npm test + zero npm dependencies", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
    assert.match(pkg.scripts.test, /tests\/v1218_blue_lightning\.test\.mjs/);
    assert.match(JSON.parse(read("src-tauri", "tauri.conf.json")).version, /^\d+\.\d+\.\d+$/);
    assert.match(read("src-tauri", "Cargo.toml"), /^version = "\d+\.\d+\.\d+"$/m);
    assert.match(read("src-tauri", "Cargo.lock"), /name = "hivemind-desktop"\r?\nversion = "\d+\.\d+\.\d+"/);
    assert.match(read("README.md"), /CHANGELOG\.md/);
    const cl = read("CHANGELOG.md");
    assert.ok(cl.indexOf("## v1.2.18") > 0 && cl.indexOf("## v1.2.18") < cl.indexOf("## v1.2.17"));
    const entry = cl.slice(cl.indexOf("## v1.2.18"), cl.indexOf("## v1.2.17"));
    for (const s of ["electric blue", "royal-blue", "white-hot", "pockets", "cable", "3 to 5", "all 9", "honey-gold", "normal blending", "\\___/", "restrike", "flurr",
      "all 26", "overpower", "2.4 px", "full-window image viewer", "Esc", "Side Preview", ".bmp", ".svg"]) assert.ok(entry.includes(s), s);
    assert.deepEqual(Object.keys(pkg.dependencies || {}), []); assert.deepEqual(Object.keys(pkg.devDependencies || {}), []);
  });

  test("LF line endings and zero horizontal scrollbars in every file v1.2.18 touched", () => {
    const touched = ["web/splash.html", "web/splash.js", "src-tauri/tauri.conf.json", "src-tauri/Cargo.toml", "src-tauri/Cargo.lock",
      "package.json", "README.md", "CHANGELOG.md", "tests/v1218_blue_lightning.test.mjs", "tests/v127_rich_display_styles.test.mjs",
      "web/app.js", "web/index.html", "web/styles.css", "web/render_utils.js", "server/local_open.mjs", "server/index.mjs", "tests/v122_menus_links.test.mjs"];
    for (const f of touched) assert.ok(!read(f).includes("\r\n"), `${f} uses LF`);
    for (const f of ["web/splash.html", "web/splash.js"]) assert.doesNotMatch(read(f), /overflow-x\s*:\s*(?:auto|scroll)\b/, f);
  });

  test("privacy: zero personal names, handles or user paths in the touched files", () => {
    // built from parts so this file never contains the strings it looks for
    const bad = [new RegExp(`\\b${"R"}${"ob"}\\b`), new RegExp(`${"ar"}${"jay"}`, "i"), new RegExp(`${"2"}${"cord"}`, "i"), new RegExp(`[\\\\/]Users[\\\\/]${"r"}${"ob"}\\b`, "i")];
    for (const f of ["web/splash.html", "web/splash.js", "web/app.js", "web/index.html", "web/styles.css", "CHANGELOG.md", "README.md", "tests/v1218_blue_lightning.test.mjs"]) {
      const t = read(f);
      for (const re of bad) assert.doesNotMatch(t, re, `${f} ~ ${re}`);
    }
  });
});
