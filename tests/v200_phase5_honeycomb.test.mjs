// v2.0.0 Phase 5 (Pillar #16) - exact cantitruncated cubic honeycomb math, mold validation, WebGL2 head fallbacks, baker guard.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync, mkdtempSync } from "node:fs";
import os from "node:os";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildCube, buildTruncatedOctahedron, buildTruncatedCuboctahedron, buildAllHoneycombMeshes,
  generateHoneycombLattice, honeycombPeriod, placeVertices, computeFaceContactGaps, unitCellOffsets, CUBE_ROT_RAD,
} from "../web/honeycomb_geometry.js";
import {
  HEAD_STATES, HEAD_QUALITY, HEAD_PALETTES, validateMoldData, createHoneycombHead, fillSolidInterior,
  AI_HEAD_MODES, DEFAULT_CELL_SCALE, AI_HEAD_MOLD_URL, AI_HEAD_EXPRS_URL, AI_HEAD_IMAGE_URL, AI_HEAD_2D_EXPRESSIONS,
  createAiHeadBackdrop, loadHeadMold, loadHeadExprs, clearHeadMoldCache, typeTints,
  MAX_MOLD_CELLS, HEAD_SHADER_SOURCES, AI_HEAD_SIGNATURE_PRESETS, headImageFor, headExpressionUrl,
  parseExpressionDeltas, createHeadAnimator, glowPercentToIntensity, hexToRgb, modelSyncPalette,
  BREATHING_SCALE_TIGHT, BREATHING_SCALE_OPEN, BREATHING_FLOAT, DEFAULT_GLOW_INTENSITY,
} from "../web/honeycomb_head.js";
import {
  AI_HEAD_MODES as STORE_MODES, AI_HEAD_PALETTES as STORE_PALETTES, AI_HEAD_PALETTE_CHOICES as STORE_CHOICES, normalizeUiSettings, normalizeAiHeadMode, normalizeAiHeadPalette,
  normalizeAiHeadColor, normalizeAiHeadGlowIntensity, normalizeAiHeadBreathingWave,
} from "../server/state_store.mjs";
import { PROVIDER_COLORS as CANON_PROVIDER_COLORS } from "../server/providers_meta.mjs";
import { findBrowser } from "../scripts/boot_probe.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

const SPECS = [
  { name: "cube", build: buildCube, V: 8, F: 6, E: 12, sides: { 4: 6 }, volume: 1 },
  { name: "truncated octahedron", build: buildTruncatedOctahedron, V: 24, F: 14, E: 36, sides: { 4: 6, 6: 8 }, volume: 8 * Math.SQRT2 },
  { name: "truncated cuboctahedron", build: buildTruncatedCuboctahedron, V: 48, F: 26, E: 72, sides: { 4: 12, 6: 8, 8: 6 }, volume: 22 + 14 * Math.SQRT2 },
];

/** Unique edges = vertex pairs at distance edgeLen (+-1e-6). */
function pairEdges(mesh) {
  const v = mesh.uniqueVertices; const out = [];
  for (let i = 0; i < v.length; i++) for (let j = i + 1; j < v.length; j++) if (Math.abs(dist(v[i], v[j]) - mesh.edgeLen) < 1e-6) out.push([i, j]);
  return out;
}

/** Signed volume from the triangle soup (divergence theorem). */
function meshVolume(mesh) {
  const p = mesh.positions; let vol = 0;
  for (let i = 0; i < p.length; i += 9) {
    const a = [p[i], p[i + 1], p[i + 2]]; const b = [p[i + 3], p[i + 4], p[i + 5]]; const c = [p[i + 6], p[i + 7], p[i + 8]];
    vol += dot(a, [b[1] * c[2] - b[2] * c[1], b[2] * c[0] - b[0] * c[2], b[0] * c[1] - b[1] * c[0]]) / 6;
  }
  return vol;
}

for (const edgeLen of [1, 0.008, 2.5]) {
  for (const spec of SPECS) {
    test(`${spec.name} (edge ${edgeLen}): exact counts, Euler V-E+F=2, every edge = edgeLen`, () => {
      const m = spec.build(edgeLen);
      assert.equal(m.uniqueVertexCount, spec.V);
      assert.equal(m.uniqueVertices.length, spec.V);
      assert.equal(m.faceCount, spec.F);
      assert.equal(m.edgeLen, edgeLen);
      const sides = {}; for (const f of m.faces) sides[f.sides] = (sides[f.sides] || 0) + 1;
      assert.deepEqual(sides, spec.sides);
      // edges from the face loops: every one must be exactly edgeLen
      const loopEdges = new Set();
      for (const f of m.faces) {
        for (let k = 0; k < f.indices.length; k++) {
          const a = f.indices[k]; const b = f.indices[(k + 1) % f.indices.length];
          const len = dist(m.uniqueVertices[a], m.uniqueVertices[b]);
          assert.ok(Math.abs(len - edgeLen) < 1e-5 * Math.max(1, edgeLen), `edge ${a}-${b} = ${len}`);
          loopEdges.add(a < b ? `${a}-${b}` : `${b}-${a}`);
        }
      }
      const pe = pairEdges(m);
      assert.equal(pe.length, spec.E);
      assert.equal(loopEdges.size, spec.E, "face loops use exactly the geometric edges (each shared by 2 faces)");
      assert.equal(spec.V - pe.length + spec.F, 2, "Euler characteristic");
      // regular faces: all vertices of a face equidistant from the face centre
      for (const f of m.faces) {
        const c = [0, 1, 2].map((ax) => f.indices.reduce((s, i) => s + m.uniqueVertices[i][ax], 0) / f.indices.length);
        const r = f.indices.map((i) => dist(m.uniqueVertices[i], c));
        assert.ok(Math.max(...r) - Math.min(...r) < 1e-9 * Math.max(1, edgeLen) + 1e-12, "regular polygon");
      }
    });

    test(`${spec.name} (edge ${edgeLen}): triangles face outward, flat normals, closed volume`, () => {
      const m = spec.build(edgeLen);
      assert.equal(m.positions.length, m.vertexCount * 3);
      assert.equal(m.normals.length, m.vertexCount * 3);
      assert.equal(m.vertexCount % 3, 0);
      for (let i = 0; i < m.positions.length; i += 9) {
        const a = [m.positions[i], m.positions[i + 1], m.positions[i + 2]];
        const b = [m.positions[i + 3], m.positions[i + 4], m.positions[i + 5]];
        const c = [m.positions[i + 6], m.positions[i + 7], m.positions[i + 8]];
        const centroid = [(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3, (a[2] + b[2] + c[2]) / 3];
        const n = [m.normals[i], m.normals[i + 1], m.normals[i + 2]];
        assert.ok(dot(n, centroid) > 0, "normal points outward");
        assert.ok(Math.abs(Math.hypot(...n) - 1) < 1e-6, "unit normal");
        // winding agrees with the stored normal
        const ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]]; const ac = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
        const g = [ab[1] * ac[2] - ab[2] * ac[1], ab[2] * ac[0] - ab[0] * ac[2], ab[0] * ac[1] - ab[1] * ac[0]];
        assert.ok(dot(g, n) > 0, "counter-clockwise winding");
        for (let k = 3; k < 9; k += 3) assert.deepEqual([m.normals[i + k], m.normals[i + k + 1], m.normals[i + k + 2]], n, "flat");
      }
      const vol = meshVolume(m);
      assert.ok(Math.abs(vol - spec.volume * edgeLen ** 3) < 1e-4 * spec.volume * edgeLen ** 3, `volume ${vol}`);
    });
  }
}

test("buildAllHoneycombMeshes returns all three with the shared edge length", () => {
  const all = buildAllHoneycombMeshes(0.5);
  assert.deepEqual(Object.keys(all).sort(), ["cube", "truncatedCuboctahedron", "truncatedOctahedron"]);
  for (const m of Object.values(all)) {
    assert.equal(m.edgeLen, 0.5);
    for (const k of ["positions", "normals", "vertexCount", "faceCount", "uniqueVertexCount", "edgeLen", "uniqueVertices"]) assert.ok(k in m, k);
    assert.ok(m.positions instanceof Float32Array && m.normals instanceof Float32Array);
  }
  assert.throws(() => buildCube(0)); assert.throws(() => buildCube(NaN));
});

test("honeycomb period is exactly (1 + 2*sqrt2) * edgeLen and cell volumes fill it", () => {
  for (const e of [1, 0.008, 3]) {
    assert.equal(honeycombPeriod(e), (1 + 2 * Math.SQRT2) * e);
    const P = honeycombPeriod(e);
    const fill = (22 + 14 * Math.SQRT2 + 8 * Math.SQRT2 + 3) * e ** 3;
    assert.ok(Math.abs(fill - P ** 3) < 1e-12 * Math.max(1, P ** 3), "1 TCO + 1 TO + 3 cubes = P^3 (zero gaps, zero overlap)");
  }
});

test("every neighbour relation touches with zero gap (support-function check)", () => {
  for (const e of [1, 0.008, 2.5]) {
    const gaps = computeFaceContactGaps(e);
    assert.equal(gaps.length, 6);
    for (const g of gaps) assert.ok(Math.abs(g.gap) < 1e-6 * Math.max(1, e), `${g.name}: ${g.gap}`);
  }
});

test("touching faces coincide vertex-for-vertex (TCO-TCO octagon, TCO-TO hexagon, TCO/TO-cube squares)", () => {
  const e = 1; const P = honeycombPeriod(e); const h = P / 2;
  const M = [buildTruncatedCuboctahedron(e), buildTruncatedOctahedron(e), buildCube(e)];
  const faceVerts = (cell, n) => {
    const vs = placeVertices(M[cell.type], cell);
    const best = Math.max(...vs.map((v) => dot(v, n)));
    return vs.filter((v) => Math.abs(dot(v, n) - best) < 1e-9);
  };
  const sameSet = (A, B) => A.length === B.length && A.every((a) => B.some((b) => dist(a, b) < 1e-9));
  const pairs = [
    [{ type: 0, x: 0, y: 0, z: 0 }, { type: 0, x: P, y: 0, z: 0 }, 8],
    [{ type: 0, x: 0, y: 0, z: 0 }, { type: 0, x: 0, y: 0, z: -P }, 8],
    [{ type: 0, x: 0, y: 0, z: 0 }, { type: 1, x: h, y: h, z: h }, 6],
    [{ type: 0, x: 0, y: 0, z: 0 }, { type: 1, x: -h, y: h, z: -h }, 6],
    [{ type: 0, x: 0, y: 0, z: 0 }, { type: 2, x: h, y: h, z: 0, rotAxis: "z", rotRad: CUBE_ROT_RAD }, 4],
    [{ type: 0, x: 0, y: 0, z: 0 }, { type: 2, x: h, y: 0, z: h, rotAxis: "y", rotRad: CUBE_ROT_RAD }, 4],
    [{ type: 0, x: 0, y: 0, z: 0 }, { type: 2, x: 0, y: h, z: h, rotAxis: "x", rotRad: CUBE_ROT_RAD }, 4],
    [{ type: 1, x: h, y: h, z: h }, { type: 2, x: h, y: h, z: 0, rotAxis: "z", rotRad: CUBE_ROT_RAD }, 4],
    [{ type: 1, x: h, y: h, z: h }, { type: 2, x: P, y: h, z: h, rotAxis: "x", rotRad: CUBE_ROT_RAD }, 4],
  ];
  for (const [a, b, sides] of pairs) {
    const d = [b.x - a.x, b.y - a.y, b.z - a.z]; const L = Math.hypot(...d); const n = d.map((v) => v / L);
    const fa = faceVerts(a, n); const fb = faceVerts(b, n.map((v) => -v));
    assert.equal(fa.length, sides, `face A of ${a.type}->${b.type} has ${sides} vertices`);
    assert.ok(sameSet(fa, fb), `faces coincide for ${a.type}->${b.type}`);
  }
});

test("unit cell has 1 TCO, 1 TO and 3 cubes rotated 45 degrees about x/y/z", () => {
  const offs = unitCellOffsets(1);
  assert.deepEqual(offs.map((o) => o.type), [0, 1, 2, 2, 2]);
  assert.deepEqual(offs.filter((o) => o.type === 2).map((o) => o.rotAxis).sort(), ["x", "y", "z"]);
  for (const o of offs.filter((c) => c.type === 2)) assert.equal(o.rotRad, Math.PI / 4);
});

test("generateHoneycombLattice: all 3 types, no NaN, positions on the exact period, inside bounds", () => {
  const e = 1; const P = honeycombPeriod(e);
  const bounds = { min: [-6, -6, -6], max: [6, 6, 6] };
  const cells = generateHoneycombLattice(bounds, e);
  assert.ok(cells.length > 0);
  const types = new Set(cells.map((c) => c.type));
  assert.deepEqual([...types].sort(), [0, 1, 2]);
  for (const c of cells) {
    for (const k of ["x", "y", "z", "rotRad"]) assert.ok(Number.isFinite(c[k]), k);
    assert.ok(["none", "x", "y", "z"].includes(c.rotAxis));
    for (const [ax, i] of [["x", 0], ["y", 1], ["z", 2]]) assert.ok(c[ax] >= bounds.min[i] - 1e-9 && c[ax] <= bounds.max[i] + 1e-9);
    const halfSteps = [c.x, c.y, c.z].map((v) => v / (P / 2));
    for (const s of halfSteps) assert.ok(Math.abs(s - Math.round(s)) < 1e-9, "on the half-period grid");
    const odd = halfSteps.map((s) => Math.abs(Math.round(s)) % 2).reduce((a, b) => a + b, 0);
    assert.equal(c.type, odd === 0 ? 0 : odd === 3 ? 1 : 2, "type matches lattice site");
    if (c.type === 2) assert.equal(c.rotAxis, ["x", "y", "z"][halfSteps.findIndex((s) => Math.abs(Math.round(s)) % 2 === 0)]);
  }
  // keys are unique
  assert.equal(new Set(cells.map((c) => `${c.x.toFixed(9)},${c.y.toFixed(9)},${c.z.toFixed(9)}`)).size, cells.length);
  // a period-aligned 10x10x10 block holds exactly 1000 TCO : 1000 TO : 3000 cubes
  const lo = -P / 4; const hi = 10 * P - P / 4;
  const big = generateHoneycombLattice({ min: [lo, lo, lo], max: [hi, hi, hi] }, e, { maxCells: 1e6 });
  assert.deepEqual([0, 1, 2].map((t) => big.filter((c) => c.type === t).length), [1000, 1000, 3000]);
});

test("generateHoneycombLattice respects maxCells (keeps the centre) and accepts minX-style bounds", () => {
  const cells = generateHoneycombLattice({ minX: -30, minY: -30, minZ: -30, maxX: 30, maxY: 30, maxZ: 30 }, 1, { maxCells: 500 });
  assert.equal(cells.length, 500);
  assert.ok(cells.some((c) => c.x === 0 && c.y === 0 && c.z === 0 && c.type === 0));
  assert.equal(generateHoneycombLattice({ min: [0, 0, 0], max: [1, 1, 1] }, 1, { maxCells: 0 }).length, 0);
  assert.ok(generateHoneycombLattice({ min: [-5, -5, -5], max: [5, 5, 5] }, 1).length <= 25000);
  assert.throws(() => generateHoneycombLattice(null, 1));
  assert.throws(() => generateHoneycombLattice({ min: [0, 0, NaN], max: [1, 1, 1] }, 1));
});

test("lattice filter against a trivial geometric box keeps only cells inside it", () => {
  const e = 0.1; const box = { min: [-0.5, -0.25, -0.4], max: [0.5, 0.25, 0.4] };
  const all = generateHoneycombLattice({ min: [-1, -1, -1], max: [1, 1, 1] }, e);
  const inside = all.filter((c) => c.x >= box.min[0] && c.x <= box.max[0] && c.y >= box.min[1] && c.y <= box.max[1] && c.z >= box.min[2] && c.z <= box.max[2]);
  const direct = generateHoneycombLattice(box, e);
  assert.equal(inside.length, direct.length);
  assert.ok(direct.length > 0 && direct.length < all.length);
});

// ---------------------------------------------------------------- head module
const goodMold = () => ({
  format: "HMDHC1", edgeLen: 0.01, period: honeycombPeriod(0.01), count: 3,
  cells: [
    { t: 0, x: 0, y: 0, z: 0, r: 0, nx: 0, ny: 0, nz: 1, d: 0.01 },
    { t: 1, x: 0.019, y: 0.019, z: 0.019, r: 0, nx: 0, ny: 1, nz: 0, d: 0.002 },
    { t: 2, x: 0.019, y: 0.019, z: 0, r: 3, nx: 1, ny: 0, nz: 0, d: 0.001 },
  ],
});

test("head constants", () => {
  assert.deepEqual([...HEAD_STATES], ["idle", "listening", "reading", "thinking", "working", "speaking", "waiting"]);
  assert.deepEqual({ ...HEAD_QUALITY }, { low: 24000, medium: 95000, high: 360000 });
  assert.equal(MAX_MOLD_CELLS, 360000);
  assert.deepEqual(Object.keys(HEAD_PALETTES).sort(), ["electricCyan", "emeraldPulse", "frostWhite", "modelSync", "obsidianGold", "queenRuby", "warmGold"]);
});

test("validateMoldData accepts HMDHC1 and rejects corrupt / missing data", () => {
  const v = validateMoldData(goodMold());
  assert.equal(v.ok, true); assert.equal(v.mold.cells.length, 3); assert.equal(v.dropped, 0);
  for (const bad of [null, undefined, 42, "x", {}, { format: "NOPE", edgeLen: 1, cells: [] }, { format: "HMDHC1", edgeLen: 0, cells: [] },
    { format: "HMDHC1", edgeLen: -1, cells: [] }, { format: "HMDHC1", edgeLen: NaN, cells: [] }, { format: "HMDHC1", edgeLen: 1 }, { format: "HMDHC1", edgeLen: 1, cells: "no" }]) {
    assert.equal(validateMoldData(bad).ok, false, JSON.stringify(bad));
  }
  const m = goodMold();
  m.cells.push({ t: 0, x: NaN, y: 0, z: 0 }, { t: 7, x: 0, y: 0, z: 0 }, null, { t: 1, x: 0, y: 0, z: 0, r: 9 }, { t: 2, x: 1, y: 1, z: 1, nx: Infinity });
  const v2 = validateMoldData(m);
  assert.equal(v2.ok, true); assert.equal(v2.mold.cells.length, 3); assert.equal(v2.dropped, 5);
  const huge = { format: "HMDHC1", edgeLen: 1, cells: Array.from({ length: MAX_MOLD_CELLS + 1000 }, (_, i) => ({ t: i % 3, x: i, y: 0, z: 0 })) };
  const v3 = validateMoldData(huge);
  assert.equal(v3.mold.cells.length, MAX_MOLD_CELLS); assert.equal(v3.dropped, 1000);
});

test("createHoneycombHead never throws and stays idle without hardware acceleration, with reduced motion, or without WebGL2", () => {
  const fakeCanvas = { width: 10, height: 10, getContext: () => null, addEventListener() {}, removeEventListener() {} };
  const throwing = { getContext: () => { throw new Error("boom"); } };
  for (const [canvas, opts] of [[fakeCanvas, { hardwareAcceleration: false }], [fakeCanvas, { reducedMotion: true }], [fakeCanvas, {}], [null, {}], [undefined, undefined], [throwing, {}]]) {
    const h = createHoneycombHead(canvas, opts);
    assert.equal(h.isRunning(), false);
    assert.equal(h.status().running, false);
    assert.equal(h.loadMold(goodMold()), true);
    assert.equal(h.isRunning(), false);
    for (const fn of ["setState", "setPalette", "setConfig", "setQuality", "setOccluded", "setModelColor", "resize", "start", "stop", "destroy"]) assert.doesNotThrow(() => h[fn]("idle"));
  }
  assert.equal(createHoneycombHead(fakeCanvas, { hardwareAcceleration: false }).status().reason, "hardware-acceleration-off");
  assert.equal(createHoneycombHead(fakeCanvas, { reducedMotion: true }).status().reason, "reduced-motion");
  assert.equal(createHoneycombHead(fakeCanvas).status().reason, "no-webgl2");
});

/** Minimal recording WebGL2 stub (no real GPU in Node). */
function fakeGl() {
  const calls = { drawArraysInstanced: [], bufferData: 0 };
  let id = 0;
  const gl = new Proxy({}, {
    get(_t, prop) {
      if (typeof prop !== "string") return undefined;
      if (/^[A-Z_0-9]+$/.test(prop)) return prop.length;
      if (prop === "getShaderParameter" || prop === "getProgramParameter") return () => true;
      if (prop === "drawArraysInstanced") return (...a) => calls.drawArraysInstanced.push(a);
      if (prop === "bufferData") return () => { calls.bufferData++; };
      if (prop.startsWith("create") || prop === "getUniformLocation") return () => ({ id: ++id });
      return () => undefined;
    },
  });
  return { gl, calls };
}

test("WebGL2 path: no mold = no-op, mold = exactly 3 instanced draw calls, occlusion/visibility/context loss pause", () => {
  const { gl, calls } = fakeGl();
  const listeners = {};
  const canvas = { width: 100, height: 100, getContext: (k) => (k === "webgl2" ? gl : null), addEventListener: (n, f) => { listeners[n] = f; }, removeEventListener: (n) => { delete listeners[n]; } };
  const queue = [];
  const prevRaf = globalThis.requestAnimationFrame; const prevCaf = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = (fn) => { queue.push(fn); return queue.length; };
  globalThis.cancelAnimationFrame = () => { queue.length = 0; };
  try {
    const h = createHoneycombHead(canvas, { quality: "low" });
    assert.equal(h.isRunning(), false, "nothing drawn before a mold loads");
    assert.equal(h.status().reason, "no-mold");
    assert.equal(queue.length, 0);
    assert.equal(h.loadMold({ format: "bad" }), false);
    assert.equal(h.loadMold(goodMold()), true);
    assert.equal(h.isRunning(), true);
    queue.shift()(1000);
    assert.equal(calls.drawArraysInstanced.length, 3, "one draw call per polyhedron type");
    assert.deepEqual(calls.drawArraysInstanced.map((c) => c[3]), [1, 1, 1]);
    assert.equal(h.status().drawCalls, 3);
    h.setState("speaking", { poolColor: "#33aaff", audioLevel: 0.7 }); h.setPalette("frostWhite");
    const beforeResizeDraws = calls.drawArraysInstanced.length;
    h.resize(200, 100, 2);
    assert.equal(canvas.width, 400); assert.equal(canvas.height, 200);
    assert.equal(calls.drawArraysInstanced.length, beforeResizeDraws + 3, "resize must synchronously redraw WebGL2 buffer in same turn so ResizeObserver never leaves a blank flickering frame");
    h.resize(200, 100, 2);
    assert.equal(calls.drawArraysInstanced.length, beforeResizeDraws + 3, "no-op resize with identical dimensions must not redraw");
    assert.equal(h.status().state, "speaking"); assert.equal(h.status().palette, "frostWhite");
    h.setOccluded(true); assert.equal(h.isRunning(), false); assert.equal(h.status().reason, "occluded");
    h.setOccluded(false); assert.equal(h.isRunning(), true);
    let prevented = false;
    listeners.webglcontextlost({ preventDefault: () => { prevented = true; } });
    assert.ok(prevented); assert.equal(h.isRunning(), false); assert.equal(h.status().contextLost, true);
    listeners.webglcontextrestored({});
    assert.equal(h.isRunning(), true, "rebuilds after restore");
    h.stop(); assert.equal(h.isRunning(), false);
    h.start(); assert.equal(h.isRunning(), true);
    h.destroy(); assert.equal(h.isRunning(), false);
    assert.equal(listeners.webglcontextlost, undefined);
  } finally {
    globalThis.requestAnimationFrame = prevRaf; globalThis.cancelAnimationFrame = prevCaf;
  }
});

// ---------------------------------------------------------------- source guards
const ANATOMY = [/\bellipsoid/i, /primitive_(uv|ico)_sphere_add/, /primitive_\w+_add/, /\bsculpt/i, /\bnoise\s*\(/i, /\bperlin/i, /\bsimplex/i, /generate_?head/i, /make_?head/i, /build_?head/i, /\bface_?mesh/i];
const OWNED = ["web/honeycomb_geometry.js", "web/honeycomb_head.js", "scripts/bake_honeycomb_mold.py", "tests/v200_phase5_honeycomb.test.mjs", "web/v2_options_panel.js"];

test("no scripted anatomy in the renderer, geometry or baker", () => {
  for (const f of ["web/honeycomb_geometry.js", "web/honeycomb_head.js", "scripts/bake_honeycomb_mold.py"]) {
    const src = readFileSync(path.join(ROOT, f), "utf8");
    for (const re of ANATOMY) assert.ok(!re.test(src), `${f} matches ${re}`);
  }
});

test("GPU/DWM-safe and private: no layer-churn CSS, no horizontal overflow scrolling, no local paths", () => {
  for (const f of OWNED) {
    const src = readFileSync(path.join(ROOT, f), "utf8");
    if (f !== "tests/v200_phase5_honeycomb.test.mjs") {
      assert.ok(!/backdrop-filter|will-change|overflow-x\s*:\s*(auto|scroll)/i.test(src), f);
    }
    assert.ok(!/\b[A-Za-z]:[\\/]{1,2}(?:Users|home)\b/i.test(src), `${f} has a local path`);
    assert.ok(!/\/(?:home|Users)\/[a-z]/i.test(src), `${f} has a home path`);
  }
});

test("baker requires a real external mesh and validates the lattice", () => {
  const script = path.join(ROOT, "scripts", "bake_honeycomb_mold.py");
  assert.ok(existsSync(script));
  const src = readFileSync(script, "utf8");
  assert.match(src, /--input/);
  assert.match(src, /\.glb/); assert.match(src, /\.obj/); assert.match(src, /\.fbx/);
  assert.match(src, /find_nearest|closest_point_on_mesh/);
  assert.match(src, /--validate-lattice/);
  assert.match(src, /HMDHC1/);
  assert.match(src, /1\.0 \+ 2\.0 \* SQRT2/);
  const py = ["python", "python3"].find((cmd) => spawnSync(cmd, ["--version"], { encoding: "utf8", windowsHide: true }).status === 0);
  if (!py) return; // python optional
  const ok = spawnSync(py, [script, "--validate-lattice"], { encoding: "utf8", windowsHide: true });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /^OK\s*$/m);
  const missing = spawnSync(py, [script], { encoding: "utf8", windowsHide: true });
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /--input/);
  const absent = spawnSync(py, [script, "--input", path.join(ROOT, "does-not-exist.glb")], { encoding: "utf8", windowsHide: true });
  assert.equal(absent.status, 2);
  assert.match(absent.stderr, /not found/);
});

// ---------------------------------------------------------------- Phase 5B: baked assets + chat backdrop
const MOLD_PATH = path.join(ROOT, "web", "assets", "human_head_cells.json");
const PNG_PATH = path.join(ROOT, "web", "assets", "human_head_2d.png");
let realMoldCache = null;
const realMold = () => (realMoldCache ||= JSON.parse(readFileSync(MOLD_PATH, "utf8")));

test("baked mold asset: HMDHC1 ultra-fine 0.5x, > 40,000 cells, all 3 polyhedron types, zero dropped", () => {
  assert.ok(existsSync(MOLD_PATH), "web/assets/human_head_cells.json exists");
  const data = realMold();
  assert.equal(data.format, "HMDHC1");
  assert.ok(data.edgeLen > 0 && data.edgeLen <= 0.0015, `ultra-fine edgeLen=${data.edgeLen}`);
  const v = validateMoldData(data);
  assert.equal(v.ok, true, v.error);
  assert.equal(v.dropped, 0, "no cell is rejected");
  assert.ok(v.mold.cells.length > 40000, `${v.mold.cells.length} cells`);
  assert.ok(v.mold.cells.length <= MAX_MOLD_CELLS && v.mold.cells.length <= HEAD_QUALITY.high, "high quality draws every cell");
  assert.equal(v.mold.cells.length, data.cells.length);
  if (Number.isFinite(data.count)) assert.equal(data.count, data.cells.length);
  const byType = [0, 1, 2].map((t) => v.mold.cells.filter((c) => c.t === t).length);
  assert.ok(byType.every((n) => n > 0), `types ${byType}`);
});

test("pre-rendered 2D head asset is a real PNG", () => {
  assert.ok(existsSync(PNG_PATH), "web/assets/human_head_2d.png exists");
  const buf = readFileSync(PNG_PATH);
  assert.deepEqual([...buf.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.ok(buf.length > 10_000);
  assert.equal(AI_HEAD_IMAGE_URL, "assets/human_head_2d.png");
  assert.equal(AI_HEAD_MOLD_URL, "assets/human_head_cells.json");
});

test("the 4 preset 2D renders exist as real PNGs and every palette maps to one", () => {
  for (const tone of ["gold", "cyan", "crimson", "emerald"]) {
    const f = path.join(ROOT, "web", "assets", `human_head_2d_${tone}.png`);
    assert.ok(existsSync(f), `human_head_2d_${tone}.png exists`);
    const buf = readFileSync(f);
    assert.deepEqual([...buf.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], tone);
    assert.equal(buf.toString("ascii", 12, 16), "IHDR", tone);
    assert.equal(buf.readUInt32BE(16), 512, `${tone} width`); assert.equal(buf.readUInt32BE(20), 512, `${tone} height`);
  }
  assert.deepEqual([...AI_HEAD_SIGNATURE_PRESETS], ["obsidianGold", "electricCyan", "queenRuby", "emeraldPulse"]);
  const want = { obsidianGold: "gold", electricCyan: "cyan", queenRuby: "crimson", emeraldPulse: "emerald" };
  for (const [k, tone] of Object.entries(want)) assert.equal(HEAD_PALETTES[k].image, `assets/human_head_2d_${tone}.png`);
  for (const [k, pal] of Object.entries(HEAD_PALETTES)) {
    assert.ok(existsSync(path.join(ROOT, "web", pal.image)), `${k} -> ${pal.image}`);
    assert.equal(headImageFor(k), pal.image);
    assert.match(pal.dot, /^#[0-9a-f]{6}$/); assert.match(pal.glow, /^#[0-9a-f]{6}$/);
    assert.deepEqual([...pal.dotRgb], hexToRgb(pal.dot)); assert.deepEqual([...pal.glowRgb], hexToRgb(pal.glow));
    assert.equal(typeof pal.label, "string");
  }
  const spec = { obsidianGold: ["Amber Gold", "#ffb82e", "#ff8f1a"], electricCyan: ["Electric Cyan", "#24e0ff", "#0f9eff"], queenRuby: ["Queen Ruby", "#ff2957", "#f21438"], emeraldPulse: ["Emerald Pulse", "#1ff585", "#0acc5c"] };
  for (const [k, [label, dot, glow]] of Object.entries(spec)) assert.deepEqual([HEAD_PALETTES[k].label, HEAD_PALETTES[k].dot, HEAD_PALETTES[k].glow], [label, dot, glow]);
  // custom colours pick the nearest signature render; junk falls back to gold
  assert.equal(headImageFor("custom", "#00ff70"), "assets/human_head_2d_emerald.png");
  assert.equal(headImageFor("custom", "#1090ff"), "assets/human_head_2d_cyan.png");
  assert.equal(headImageFor("custom", "#ff0030"), "assets/human_head_2d_crimson.png");
  assert.equal(headImageFor("custom", "nope"), "assets/human_head_2d_gold.png");
});

test("glow percentage maps 0..100 -> 0..1.5 with 80 -> the 0.85 default", () => {
  assert.equal(DEFAULT_GLOW_INTENSITY, 0.85);
  assert.equal(glowPercentToIntensity(0), 0);
  assert.equal(glowPercentToIntensity(80), 0.85);
  assert.equal(glowPercentToIntensity(100), 1.5);
  assert.equal(glowPercentToIntensity(500), 1.5);
  assert.equal(glowPercentToIntensity(-5), 0);
  assert.equal(glowPercentToIntensity("junk"), 0.85);
  assert.ok(glowPercentToIntensity(40) > 0 && glowPercentToIntensity(40) < 0.85);
});

test("default cellScale is 0.88 (< 1 = a visible floating gap) and the shader drifts + tints per type", () => {
  assert.equal(DEFAULT_CELL_SCALE, 0.88);
  assert.ok(DEFAULT_CELL_SCALE < 1);
  const fakeCanvas = { width: 10, height: 10, getContext: () => null };
  assert.equal(createHoneycombHead(fakeCanvas).status().cellScale, 0.88);
  const { gl } = fakeGl();
  const canvas = { width: 10, height: 10, getContext: () => gl, addEventListener() {}, removeEventListener() {} };
  assert.equal(createHoneycombHead(canvas).status().cellScale, 0.88);
  assert.equal(createHoneycombHead(canvas, { cellScale: 0.9 }).status().cellScale, 0.9);
  assert.equal(createHoneycombHead(canvas, { cellScale: "junk" }).status().cellScale, 0.88);
  const src = readFileSync(path.join(ROOT, "web", "honeycomb_head.js"), "utf8");
  assert.match(src, /uniform float uDrift;/);
  assert.match(src, /hash13\(aInst\.xyz\)/, "per-piece phase hashed from the cell centre");
  assert.match(src, /uniform vec3 uTypeTint;/);
  assert.match(src, /gl\.uniform3fv\(u\.uTypeTint, tints\[ti\]\)/, "one tint per draw call");
  assert.match(src, /clearColor\(0, 0, 0, 0\)/, "transparent clear");
  assert.match(src, /alpha: true/);
  for (const name of Object.keys(HEAD_PALETTES)) {
    const [t0, t1, t2] = typeTints(name);
    const pal = HEAD_PALETTES[name];
    assert.deepEqual(t0, [...pal.primaryRgb], "type 0 = big shape primary colour");
    assert.deepEqual(t1, [...pal.secondaryRgb], "type 1 = medium shape secondary colour");
    const toward = (t, target) => t.every((v, i) => Math.abs(v - pal.base[i]) <= Math.abs(target[i] - pal.base[i]) + 1e-9);
    assert.ok(toward(t2, pal.accent), "type 2 mixes toward accent");
  }
  const [c0, c1] = typeTints("obsidianGold", { primaryColor: "#112233", secondaryColor: "#445566" });
  assert.deepEqual(c0, hexToRgb("#112233"), "custom big shape colour overrides type 0");
  assert.deepEqual(c1, hexToRgb("#445566"), "custom medium shape colour overrides type 1");
});

/** Tiny DOM stand-in: just what createAiHeadBackdrop touches. */
function fakeDom(opts = {}) { // opts.webgl is read per canvas, so a getter can make the GPU "appear" later
  const make = (tag) => {
    const el = {
      tagName: tag.toUpperCase(), className: "", attrs: {}, children: [], parent: null, listeners: {}, clientWidth: 400, clientHeight: 300,
      classSet: new Set(),
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return this.attrs[k] ?? null; },
      appendChild(c) { c.parent = this; this.children.push(c); return c; },
      prepend(c) { c.parent = this; this.children.unshift(c); },
      remove() { if (this.parent) { this.parent.children = this.parent.children.filter((x) => x !== this); this.parent = null; } },
      addEventListener(n, f) { (this.listeners[n] ||= new Set()).add(f); },
      removeEventListener(n, f) { this.listeners[n]?.delete(f); },
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 300 }),
      get classList() { const set = this.classSet; return { add: (c) => set.add(c), remove: (c) => set.delete(c), contains: (c) => set.has(c) }; },
    };
    if (tag === "canvas") { el.width = 0; el.height = 0; el.getContext = (k) => (k === "webgl2" ? (opts.webgl ?? null) : null); }
    return el;
  };
  const doc = { createElement: make, hidden: false, defaultView: { devicePixelRatio: 1 } };
  const container = make("section");
  container.ownerDocument = doc;
  return { container, doc };
}
const find = (el, cls) => {
  if (!el?.children) return null;
  for (const c of el.children) {
    if (c.className === cls) return c;
    const sub = find(c, cls);
    if (sub) return sub;
  }
  return null;
};
const flush = () => new Promise((r) => setTimeout(r, 0));

test("createAiHeadBackdrop: safe no-op without a container", () => {
  for (const bad of [null, undefined, {}]) {
    const b = createAiHeadBackdrop(bad, { mode: "3d" });
    for (const m of ["off", "2d", "3d", "bogus"]) assert.doesNotThrow(() => b.setMode(m));
    assert.equal(b.getMode(), "off");
    for (const fn of ["setPalette", "setState", "setAudio", "setModelColor", "dispose"]) assert.doesNotThrow(() => b[fn]("idle"));
  }
  assert.deepEqual([...AI_HEAD_MODES], ["off", "2d", "3d"]);
});

test("createAiHeadBackdrop switches off -> 2d -> 3d (no WebGL2 -> graceful 2d) -> off without throwing", async () => {
  clearHeadMoldCache();
  const { container } = fakeDom({ webgl: null });
  const fallbacks = [];
  const b = createAiHeadBackdrop(container, { onFallback: (r) => fallbacks.push(r), fetchJson: async () => goodMold() });
  assert.equal(b.getMode(), "off");
  assert.equal(container.children.length, 0, "off mounts nothing");
  assert.equal(b.setMode("2d"), "2d");
  const layer = find(container, "hc-head-layer");
  assert.ok(layer, "layer mounted");
  assert.equal(container.children[0], layer, "layer is the first child (behind chat content)");
  assert.equal(layer.attrs["aria-hidden"], "true");
  assert.ok(container.classSet.has("hc-head-on"));
  const img = find(layer, "hc-head-2d");
  assert.equal(img.attrs.src, "assets/human_head_2d_gold.png", "default preset = Amber Gold render");
  assert.equal(img.attrs.alt, "");
  assert.equal(img.attrs["aria-hidden"], "true");
  assert.equal(layer.attrs["data-hc-state"], "idle");
  for (const [st, look] of [["thinking", "thinking"], ["working", "working"], ["speaking", "speaking"], ["listening", "thinking"], ["waiting", "idle"], ["idle", "idle"]]) {
    b.setState(st); assert.equal(layer.attrs["data-hc-state"], look, st);
  }
  b.setPalette("frostWhite"); assert.equal(layer.attrs["data-hc-palette"], "frostWhite");
  b.setPalette("nope"); assert.equal(layer.attrs["data-hc-palette"], "frostWhite");
  assert.equal(img.attrs.src, "assets/human_head_2d_cyan.png", "2D image follows the preset");
  assert.doesNotThrow(() => b.setMode("3d"));
  assert.equal(b.getMode(), "2d", "no WebGL2 -> 2d fallback");
  assert.deepEqual(fallbacks, ["no-webgl2"]);
  const l2 = find(container, "hc-head-layer");
  assert.ok(find(l2, "hc-head-2d"));
  assert.equal(find(l2, "hc-head-canvas"), null, "failed canvas removed");
  assert.equal(b.setMode("off"), "off");
  assert.equal(container.children.length, 0, "off removes the layer");
  assert.ok(!container.classSet.has("hc-head-on"));
  b.setMode("bogus"); assert.equal(b.getMode(), "off");
  b.setMode("2d"); b.dispose();
  assert.equal(container.children.length, 0);
  assert.equal(b.setMode("3d"), "off", "disposed stays off");
});

test("createAiHeadBackdrop 3d: hardware acceleration off / reduced motion fall back to 2d", () => {
  for (const opts of [{ hardwareAcceleration: false }, { reducedMotion: true }]) {
    const { gl } = fakeGl();
    const { container } = fakeDom({ webgl: gl });
    const b = createAiHeadBackdrop(container, { ...opts, mode: "3d" });
    assert.equal(b.getMode(), "2d");
    assert.equal(b.status().fallbackReason, opts.hardwareAcceleration === false ? "hardware-acceleration-off" : "reduced-motion");
    b.dispose();
  }
});

test("createAiHeadBackdrop 3d with WebGL2: fetches mold once, fills solid interior, draws 3 instanced calls, NEVER tracks pointer, disposes", async () => {
  clearHeadMoldCache();
  const { gl, calls } = fakeGl();
  const { container } = fakeDom({ webgl: gl });
  const queue = [];
  const prevRaf = globalThis.requestAnimationFrame; const prevCaf = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = (fn) => { queue.push(fn); return queue.length; };
  globalThis.cancelAnimationFrame = () => { queue.length = 0; };
  let fetches = 0;
  const fetchJson = async (url) => { fetches++; assert.equal(url, "assets/human_head_cells.json"); return realMold(); };
  try {
    const b = createAiHeadBackdrop(container, { fetchJson, palette: "warmGold" });
    assert.equal(b.setMode("3d"), "3d");
    const layer = find(container, "hc-head-layer");
    const canvas = find(layer, "hc-head-canvas");
    assert.ok(canvas, "canvas mounted");
    assert.ok(find(layer, "hc-head-2d"), "2D placeholder while the mold loads");
    await flush(); await flush();
    assert.equal(fetches, 1);
    assert.equal(find(layer, "hc-head-2d"), null, "placeholder removed once 3D is live");
    const r = b.status().renderer;
    assert.equal(r.running, true);
    assert.ok(r.interiorCount > 200000, `solid 3D volume filled (${r.interiorCount} interior cells)`);
    assert.equal(r.cellCount, realMold().cells.length + r.interiorCount);
    assert.equal(r.cellScale, 0.88);
    assert.equal(r.palette, "warmGold");
    assert.equal(canvas.width, 400); assert.equal(canvas.height, 300);
    // Regression guard: 3D head NEVER attaches pointermove/pointerleave listeners or turns to face cursor
    assert.equal(container.listeners.pointermove?.size || 0, 0, "no mouse-cursor rotation listener");
    assert.equal(container.listeners.pointerleave?.size || 0, 0, "no pointerleave listener");
    queue.shift()(1000);
    assert.equal(calls.drawArraysInstanced.length, 3);
    assert.equal(calls.drawArraysInstanced.reduce((n, c) => n + c[3], 0), r.cellCount, "every outer + solid interior piece drawn at high quality");
    b.setState("speaking"); b.setAudio(0.8); b.setPalette("modelSync");
    assert.equal(b.status().renderer.state, "speaking");
    assert.equal(b.status().renderer.palette, "modelSync");
    // re-entering 3d reuses the cached mold
    b.setMode("2d"); assert.equal(find(find(container, "hc-head-layer"), "hc-head-canvas"), null, "2d tears the canvas down");
    b.setMode("3d"); await flush(); await flush();
    assert.equal(fetches, 1, "mold fetched once per session");
    b.setMode("off");
    assert.equal(container.children.length, 0);
    b.dispose();
  } finally {
    globalThis.requestAnimationFrame = prevRaf; globalThis.cancelAnimationFrame = prevCaf;
  }
});

test("v2.1.0 solid interior fill: center of head is completely filled with cantitruncated honeycomb (zero hollow shell)", () => {
  const m = validateMoldData(realMold()).mold;
  const interior = fillSolidInterior(m);
  assert.ok(interior.length > 200000, `solid interior has ${interior.length} cells`);
  // Center column (|x| < 0.008, |y| < 0.008) must now have dense interior cells through z in [-0.025, +0.075] (previously 100% hollow!)
  const midCenter = interior.filter((c) => Math.abs(c.x) < 0.008 && Math.abs(c.y) < 0.008 && c.z > -0.025 && c.z < 0.075);
  assert.ok(midCenter.length > 80, `center head volume is solid (${midCenter.length} cells in center core column)`);
  // Every interior cell has negative depth flag so shader never applies outer halo scatter to it
  assert.ok(interior.every((c) => c.d < 0 && (c.t === 0 || c.t === 1 || c.t === 2)));
});

test("v2.1.0 2D animation sync guard: periodic setConfig polls never overwrite an active 2D expression frame", () => {
  const { container } = fakeDom({ webgl: null });
  const b = createAiHeadBackdrop(container, {});
  b.setConfig({ mode: "2d", palette: "obsidianGold", breathingWave: true });
  const layer = find(container, "hc-head-layer");
  const img = find(layer, "hc-head-2d");
  // Simulate tick2dAnim showing a live expression frame
  img.setAttribute("src", "assets/head_2d/gold/smile.webp");
  // Periodic refreshState() calls setConfig with the same palette — must NOT clobber smile.webp back to static PNG!
  b.setConfig({ mode: "2d", palette: "obsidianGold", breathingWave: true, glowIntensity: 0.85 });
  assert.equal(img.getAttribute("src"), "assets/head_2d/gold/smile.webp", "active 2D expression frame preserved across sync polls");
  b.dispose();
});

test("createAiHeadBackdrop 3d: a failed mold fetch falls back to 2d and is not cached", async () => {
  clearHeadMoldCache();
  const { gl } = fakeGl();
  const { container } = fakeDom({ webgl: gl });
  const b = createAiHeadBackdrop(container, { fetchJson: async () => { throw new Error("offline"); } });
  b.setMode("3d");
  await flush(); await flush();
  assert.equal(b.getMode(), "2d");
  assert.equal(b.status().fallbackReason, "mold-unavailable");
  assert.equal(await loadHeadMold("assets/human_head_cells.json", async () => ({ format: "nope" })), null);
  assert.ok(await loadHeadMold("assets/human_head_cells.json", async () => goodMold()), "retried after a failure");
  b.dispose();
  clearHeadMoldCache();
});

test("settings: aiHeadMode / aiHeadPalette are whitelisted and default to off / obsidianGold", () => {
  assert.deepEqual([...STORE_MODES], [...AI_HEAD_MODES]);
  assert.deepEqual([...STORE_PALETTES].sort(), Object.keys(HEAD_PALETTES).sort());
  assert.deepEqual([...STORE_CHOICES].sort(), [...Object.keys(HEAD_PALETTES), "custom"].sort());
  assert.deepEqual(normalizeUiSettings({ aiHeadPalette: "custom" }), { aiHeadPalette: "custom" });
  assert.equal(normalizeAiHeadPalette("queenRuby"), "queenRuby");
  assert.deepEqual(normalizeUiSettings({ aiHeadMode: "3d", aiHeadPalette: "frostWhite" }), { aiHeadMode: "3d", aiHeadPalette: "frostWhite" });
  assert.throws(() => normalizeUiSettings({ aiHeadMode: "4d" }), /aiHeadMode/);
  assert.throws(() => normalizeUiSettings({ aiHeadPalette: "neon" }), /aiHeadPalette/);
  assert.equal(normalizeAiHeadMode(undefined), "off");
  assert.equal(normalizeAiHeadMode("2d"), "2d");
  assert.equal(normalizeAiHeadPalette(42), "obsidianGold");
  const src = readFileSync(path.join(ROOT, "server", "state_store.mjs"), "utf8");
  assert.match(src, /aiHeadMode: "off", aiHeadPalette: "obsidianGold", aiHeadMaterial: "brushedMetal"/);
  assert.deepEqual(normalizeUiSettings({ aiHeadMaterial: "frostedGlass" }), { aiHeadMaterial: "frostedGlass" });
  assert.throws(() => normalizeUiSettings({ aiHeadMaterial: "chrome99" }), /aiHeadMaterial/);
});

test("app.js mounts the head behind #view-chat and keeps it in sync; CSS keeps it input-transparent", () => {
  const app = readFileSync(path.join(ROOT, "web", "app.js"), "utf8");
  assert.match(app, /import \{ createAiHeadBackdrop(, glowPercentToIntensity)?(, resolveHeadState)? \} from "\.\/honeycomb_head\.js";/); // v2.4 Wave C3: + resolveHeadState
  assert.match(app, /try \{\s*S\.aiHead = createAiHeadBackdrop\(\$\("#view-chat"\)/);
  assert.match(app, /addEventListener\("hmd-ai-head-change"/);
  assert.match(app, /if \(S\.aiHead\) syncAiHead\(\);/);
  const css = readFileSync(path.join(ROOT, "web", "styles.css"), "utf8");
  const block = css.slice(css.indexOf("/* === v2.0.0 modules === */"));
  for (const sel of ["hc-head-layer", "hc-head-2d", "hc-head-canvas"]) {
    const m = block.match(new RegExp(`\\.${sel} \\{([^}]*)\\}`));
    assert.ok(m, sel);
    assert.match(m[1], /pointer-events: none/, `${sel} never intercepts input`);
  }
  assert.match(block, /\.hc-head-layer \{[^}]*z-index: 0/);
  const headCss = block.slice(block.indexOf(".hc-head-layer {"), block.indexOf("@keyframes hc-head-breathe"));
  assert.doesNotMatch(headCss, /backdrop-filter|will-change|transition|overflow-x/);
});

// ---------------------------------------------------------------- Phase 5C: breathing gap wave, glowing cracks, customization
test("settings: Phase 5C four shape/glow colours, glow intensity and breathing wave are validated, clamped and defaulted", () => {
  assert.deepEqual(
    normalizeUiSettings({ aiHeadPrimaryColor: "#112233", aiHeadSecondaryColor: "#445566", aiHeadDotColor: "#FFB82E", aiHeadGlowColor: "", aiHeadGlowIntensity: 55, aiHeadBreathingWave: false }),
    { aiHeadPrimaryColor: "#112233", aiHeadSecondaryColor: "#445566", aiHeadDotColor: "#ffb82e", aiHeadGlowColor: "", aiHeadGlowIntensity: 55, aiHeadBreathingWave: false },
  );
  for (const bad of ["red", "#fff", "#12345g", "#1234567", "javascript:alert(1)", "<b>", 42, null, true, {}]) {
    assert.throws(() => normalizeUiSettings({ aiHeadPrimaryColor: bad }), /aiHeadPrimaryColor/, String(bad));
    assert.throws(() => normalizeUiSettings({ aiHeadSecondaryColor: bad }), /aiHeadSecondaryColor/, String(bad));
    assert.throws(() => normalizeUiSettings({ aiHeadDotColor: bad }), /aiHeadDotColor/, String(bad));
    assert.throws(() => normalizeUiSettings({ aiHeadGlowColor: bad }), /aiHeadGlowColor/, String(bad));
  }
  assert.deepEqual(normalizeUiSettings({ aiHeadGlowIntensity: 250 }), { aiHeadGlowIntensity: 100 }, "clamped high");
  assert.deepEqual(normalizeUiSettings({ aiHeadGlowIntensity: -9 }), { aiHeadGlowIntensity: 0 }, "clamped low");
  assert.deepEqual(normalizeUiSettings({ aiHeadGlowIntensity: 33.6 }), { aiHeadGlowIntensity: 34 }, "rounded");
  for (const bad of ["80", NaN, Infinity, null, true, {}]) assert.throws(() => normalizeUiSettings({ aiHeadGlowIntensity: bad }), /aiHeadGlowIntensity/, String(bad));
  for (const bad of ["true", 1, null]) assert.throws(() => normalizeUiSettings({ aiHeadBreathingWave: bad }), /aiHeadBreathingWave/, String(bad));
  // load-time normalisers never throw
  assert.equal(normalizeAiHeadColor("#ABCDEF"), "#abcdef"); assert.equal(normalizeAiHeadColor("bogus"), ""); assert.equal(normalizeAiHeadColor(undefined), "");
  assert.equal(normalizeAiHeadGlowIntensity(undefined), 80); assert.equal(normalizeAiHeadGlowIntensity(1e9), 100); assert.equal(normalizeAiHeadGlowIntensity("x"), 80);
  assert.equal(normalizeAiHeadBreathingWave(undefined), true); assert.equal(normalizeAiHeadBreathingWave(false), false); assert.equal(normalizeAiHeadBreathingWave("no"), true);
  const src = readFileSync(path.join(ROOT, "server", "state_store.mjs"), "utf8");
  assert.match(src, /aiHeadPrimaryColor: "", aiHeadSecondaryColor: "", aiHeadDotColor: "", aiHeadGlowColor: "", aiHeadGlowIntensity: 80, aiHeadBreathingWave: true/);
});

/** Recording WebGL2 stub that also remembers the last value written to every named uniform. */
function uniformGl() {
  const calls = { drawArraysInstanced: [] }; const uniforms = {}; const typeAtDraw = [];
  const gl = new Proxy({}, {
    get(_t, prop) {
      if (typeof prop !== "string") return undefined;
      if (/^[A-Z_0-9]+$/.test(prop)) return prop.length;
      if (prop === "getShaderParameter" || prop === "getProgramParameter") return () => true;
      if (prop === "getUniformLocation") return (_p, name) => ({ name });
      if (prop === "drawArraysInstanced") return (...a) => { calls.drawArraysInstanced.push(a); typeAtDraw.push(uniforms.uTypeIndex); };
      if (/^uniform/.test(prop)) return (loc, ...v) => { if (loc?.name) uniforms[loc.name] = v.length === 1 || /Matrix/.test(prop) ? (/Matrix/.test(prop) ? v[1] : v[0]) : v; };
      if (prop.startsWith("create")) return () => ({});
      return () => undefined;
    },
  });
  return { gl, calls, uniforms, typeAtDraw };
}
const near3 = (a, b) => [...a].every((v, i) => Math.abs(v - b[i]) < 1e-6);

test("renderer: breathing wave + custom dot / glow colours + glow intensity reach the shader with zero throws", () => {
  const { gl, uniforms, typeAtDraw } = uniformGl();
  const canvas = { width: 10, height: 10, getContext: () => gl, addEventListener() {}, removeEventListener() {} };
  const queue = [];
  const prevRaf = globalThis.requestAnimationFrame; const prevCaf = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = (fn) => { queue.push(fn); return queue.length; };
  globalThis.cancelAnimationFrame = () => { queue.length = 0; };
  try {
    const h = createHoneycombHead(canvas, { quality: "low", palette: "electricCyan" });
    assert.equal(h.status().breathingWave, true, "wave on by default");
    assert.equal(h.status().glowIntensity, 0.85);
    assert.equal(h.loadMold(goodMold()), true);
    queue.shift()(1000);
    assert.equal(uniforms.uBreathingWave, 1);
    assert.equal(uniforms.uGlowIntensity, 0.85);
    assert.ok(near3(uniforms.uDotColor, HEAD_PALETTES.electricCyan.dotRgb), "preset dot colour");
    assert.ok(near3(uniforms.uGlowColor, HEAD_PALETTES.electricCyan.glowRgb), "preset glow colour");
    assert.equal(uniforms.uEdgeLen, goodMold().edgeLen);
    assert.ok(Math.abs(uniforms.uDrift - goodMold().edgeLen * (1 - BREATHING_SCALE_TIGHT) * 0.2) < 1e-12, "drift stays inside the tightest breathing gap");
    assert.deepEqual(typeAtDraw, [0, 1, 2], "uTypeIndex set per draw call (2 = centre-cube dots)");
    assert.doesNotThrow(() => h.setConfig({ palette: "queenRuby", primaryColor: "#441122", secondaryColor: "#223344", dotColor: "#112233", glowColor: "#AABBCC", glowIntensity: 9, breathingWave: false }));
    queue.shift()(1100);
    assert.equal(uniforms.uBreathingWave, 0);
    assert.equal(uniforms.uGlowIntensity, 1.5, "clamped to 1.5");
    assert.ok(near3(uniforms.uDotColor, hexToRgb("#112233")));
    assert.ok(near3(uniforms.uGlowColor, hexToRgb("#aabbcc")));
    assert.equal(h.status().palette, "queenRuby"); assert.equal(h.status().primaryColor, "#441122"); assert.equal(h.status().secondaryColor, "#223344"); assert.equal(h.status().glowColor, "#aabbcc");
    for (const junk of [null, undefined, 42, "x", { dotColor: "red", glowColor: 7, glowIntensity: "nope", palette: "nope" }]) assert.doesNotThrow(() => h.setConfig(junk));
    queue.shift()(1200);
    assert.ok(near3(uniforms.uDotColor, HEAD_PALETTES.queenRuby.dotRgb), "invalid hex -> preset colour");
    assert.equal(uniforms.uGlowIntensity, 1.5, "junk intensity keeps the last value");
    h.setConfig({ dotColor: "", glowIntensity: -1 });
    queue.shift()(1300);
    assert.equal(uniforms.uGlowIntensity, 0);
    h.destroy();
  } finally {
    globalThis.requestAnimationFrame = prevRaf; globalThis.cancelAnimationFrame = prevCaf;
  }
});

test("shader source: flowing 0.5-2.5 mm breathing wave, outward float, vWave / vSurfNormal, glowing cracks, dot glow", () => {
  const { vertex: vs, fragment: fs } = HEAD_SHADER_SOURCES;
  assert.equal(BREATHING_SCALE_TIGHT, 0.94); assert.equal(BREATHING_SCALE_OPEN, 0.72); assert.equal(BREATHING_FLOAT, 0.0018);
  assert.match(vs, /uniform float uBreathingWave;/);
  assert.match(vs, /float wave = 0\.5 \+ 0\.5 \* sin\(centre\.y \* 18\.0 \+ centre\.x \* 11\.0 - uTime \* waveSpeed \+ 0\.6 \* sin\(centre\.x \* 22\.0 - uTime \* 0\.25\)\);/);
  assert.match(vs, /mix\(0\.94, 0\.72, fluidWave\)/, "tight 0.94 -> open 0.72 local scale driven by fluid water-wave");
  assert.match(vs, /float frontHeadMask = notHalo \* smoothstep\(-0\.020, 0\.025, centre\.z\);/, "only front half of head rotates; scattered back pieces never rigidly tilt");
  assert.match(vs, /uniform vec4 uYawTrail;/, "time-delayed yaw trail drives neighbor-to-neighbor elastic tug");
  assert.match(vs, /vec3 elasticTug =/, "exponentially decaying elastic tug so outer end pieces barely move when head turns");
  assert.match(vs, /uniform vec2 uWake;/, "head motion feeds radial wake ripple into stationary back pieces");
  assert.match(vs, /aSurf\.xyz \* \(0\.0018 \* wave \* breathing \* \(isInterior \? 0\.35 : 1\.0\)\)/, "outward float along the surface normal on the crest");
  assert.match(vs, /out float vInterior;/, "solid interior depth varying");
  assert.match(fs, /if \(vInterior > 0\.001\)/, "solid interior volumetric core shading");
  assert.match(vs, /out float vWave;/); assert.match(vs, /out vec3 vSurfNormal;/);
  for (const u of ["uDotColor", "uGlowColor"]) assert.match(fs, new RegExp(`uniform vec3 ${u};`));
  assert.match(fs, /uniform float uGlowIntensity;/);
  assert.match(fs, /uniform int uTypeIndex;/);
  assert.match(fs, /in float vWave;/); assert.match(fs, /in vec3 vSurfNormal;/);
  assert.match(fs, /pow\(1\.0 - max\(n\.z, 0\.0\), 2\.1\)/, "grazing bevel glow");
  assert.match(fs, /uGlowColor \* \(crack \* uGlowIntensity\)/);
  assert.match(fs, /if \(uTypeIndex == 2\)/, "centre cubes glow as dots");
  assert.doesNotMatch(vs + fs, /\bnoise\s*\(|\bperlin|\bsimplex/i);
});

/** Compile + link the real shaders in headless Chrome / Edge (WebGL2 via SwiftShader); null when no browser / WebGL2. */
function compileInHeadlessBrowser(sources) {
  const browser = findBrowser();
  if (!browser) return null;
  const html = `<!doctype html><body><script>
const out = [];
try {
  const gl = document.createElement("canvas").getContext("webgl2");
  if (!gl) out.push("NO_WEBGL2");
  else {
    const src = ${JSON.stringify(sources)};
    const sh = (t, s) => { const x = gl.createShader(t); gl.shaderSource(x, s); gl.compileShader(x); if (!gl.getShaderParameter(x, gl.COMPILE_STATUS)) out.push("COMPILE " + gl.getShaderInfoLog(x)); return x; };
    const p = gl.createProgram(); gl.attachShader(p, sh(gl.VERTEX_SHADER, src.vertex)); gl.attachShader(p, sh(gl.FRAGMENT_SHADER, src.fragment)); gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) out.push("LINK " + gl.getProgramInfoLog(p));
    else {
      const names = []; for (let i = 0; i < gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); i++) names.push(gl.getActiveUniform(p, i).name);
      for (const fk of ["godRayFragment", "blurFragment", "compositeFragment"]) {
        if (src.postVertex && src[fk]) {
          const pp = gl.createProgram(); gl.attachShader(pp, sh(gl.VERTEX_SHADER, src.postVertex)); gl.attachShader(pp, sh(gl.FRAGMENT_SHADER, src[fk])); gl.linkProgram(pp);
          if (!gl.getProgramParameter(pp, gl.LINK_STATUS)) out.push("POST_LINK_" + fk + " " + gl.getProgramInfoLog(pp));
        }
      }
      if (!out.length) out.push("OK " + names.sort().join(","));
    }
  }
} catch (e) { out.push("ERR " + e.message); }
document.body.setAttribute("data-r", encodeURIComponent(out.join(" | ")));
<\/script></body>`;
  const profile = mkdtempSync(path.join(os.tmpdir(), "hmd-gl-"));
  const r = spawnSync(browser, ["--headless=new", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-extensions",
    "--enable-unsafe-swiftshader", "--use-angle=swiftshader", "--dump-dom", `data:text/html;base64,${Buffer.from(html).toString("base64")}`], { encoding: "utf8", timeout: 60000, windowsHide: true });
  const m = /data-r="([^"]*)"/.exec(r.stdout || "");
  if (!m) return null;
  const res = decodeURIComponent(m[1]);
  return res === "NO_WEBGL2" ? null : res;
}

test("real headless Chrome / Edge: the WebGL2 vertex + fragment shaders compile and link with zero GLSL errors", { skip: findBrowser() ? false : "no Chrome / Edge found", timeout: 120000 }, (t) => {
  const res = compileInHeadlessBrowser(HEAD_SHADER_SOURCES);
  if (res === null) { t.skip("headless browser has no WebGL2"); return; }
  assert.match(res, /^OK /, res);
  for (const u of ["uBreathingWave", "uGlowIntensity", "uDotColor", "uGlowColor", "uTypeIndex", "uEdgeLen", "uTime", "uExprTex", "uExprCount", "uExprScale", "uExprA", "uExprB"]) assert.ok(res.includes(u), `${u} is live in the linked program`);
  // negative control: the harness really reports GLSL errors
  const bad = compileInHeadlessBrowser({ vertex: HEAD_SHADER_SOURCES.vertex, fragment: HEAD_SHADER_SOURCES.fragment.replace("out vec4 outColor;", "out vec4 outColor; float broken = ;") });
  assert.match(bad, /COMPILE/);
});

test("createAiHeadBackdrop.setConfig: 2D preset image switching, custom colours, breathing wave, zero throws", () => {
  const { container } = fakeDom({ webgl: null });
  const b = createAiHeadBackdrop(container, {});
  assert.equal(b.setConfig({ mode: "2d", palette: "electricCyan" }), "2d");
  const layer = find(container, "hc-head-layer");
  const img = () => find(layer, "hc-head-2d");
  assert.equal(img().attrs.src, "assets/human_head_2d_cyan.png");
  for (const [p, tone] of [["queenRuby", "crimson"], ["emeraldPulse", "emerald"], ["obsidianGold", "gold"], ["warmGold", "gold"], ["frostWhite", "cyan"], ["modelSync", "cyan"]]) {
    b.setConfig({ palette: p });
    assert.equal(img().attrs.src, `assets/human_head_2d_${tone}.png`, p);
    assert.equal(layer.attrs["data-hc-palette"], p);
  }
  b.setConfig({ palette: "custom", dotColor: "#30ff90", glowColor: "#10e070", glowIntensity: 1.2, breathingWave: false });
  assert.equal(img().attrs.src, "assets/human_head_2d_emerald.png", "custom picks the nearest render");
  const st = b.status();
  assert.deepEqual([st.palette, st.dotColor, st.glowColor, st.glowIntensity, st.breathingWave, st.image], ["custom", "#30ff90", "#10e070", 1.2, false, "assets/human_head_2d_emerald.png"]);
  assert.equal(layer.attrs["data-hc-wave"], "off");
  b.setPalette("queenRuby"); assert.equal(img().attrs.src, "assets/human_head_2d_crimson.png", "setPalette still works");
  for (const junk of [null, undefined, 7, "x", { mode: "4d" }, { palette: "neon", dotColor: "nope", glowIntensity: NaN }]) assert.doesNotThrow(() => b.setConfig(junk));
  assert.equal(b.getMode(), "off", "an unknown mode switches off");
  b.dispose();
  assert.doesNotThrow(() => b.setConfig({ mode: "3d" }));
  assert.equal(b.getMode(), "off");
});

test("createAiHeadBackdrop: setMode('3d') again cleanly retries after a fallback; setConfig never re-runs an unchanged mode", async () => {
  clearHeadMoldCache();
  let gl = null;
  const { container } = fakeDom({ get webgl() { return gl; } });
  const fallbacks = [];
  const prevRaf = globalThis.requestAnimationFrame; const prevCaf = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = () => 1; globalThis.cancelAnimationFrame = () => {};
  try {
    const b = createAiHeadBackdrop(container, { onFallback: (r) => fallbacks.push(r), fetchJson: async () => goodMold(), palette: "emeraldPulse" });
    assert.equal(b.setMode("3d"), "2d", "no WebGL2 -> 2d");
    assert.deepEqual(fallbacks, ["no-webgl2"]);
    assert.equal(b.setConfig({ mode: "3d" }), "2d", "periodic sync with the same mode does not retry");
    assert.equal(fallbacks.length, 1);
    gl = fakeGl().gl; // GPU becomes available
    assert.equal(b.setMode("3d"), "3d", "explicit setMode retries");
    await flush(); await flush();
    assert.equal(b.status().renderer.running, true);
    assert.equal(b.status().fallbackReason, null);
    assert.equal(b.status().renderer.palette, "emeraldPulse");
    assert.equal(b.status().renderer.breathingWave, true);
    b.setConfig({ glowIntensity: 0.4, dotColor: "#ffffff" });
    assert.equal(b.status().renderer.glowIntensity, 0.4, "look updates the live renderer");
    assert.equal(b.status().renderer.dotColor, "#ffffff");
    assert.equal(b.setMode("3d"), "3d", "already live: no rebuild");
    b.dispose();
  } finally {
    globalThis.requestAnimationFrame = prevRaf; globalThis.cancelAnimationFrame = prevCaf;
    clearHeadMoldCache();
  }
});

test("app.js syncs all nine AI head settings to setConfig and window.hmdAiHeadSettings", () => {
  const app = readFileSync(path.join(ROOT, "web", "app.js"), "utf8");
  assert.match(app, /import \{ createAiHeadBackdrop, glowPercentToIntensity(, resolveHeadState)? \} from "\.\/honeycomb_head\.js";/); // v2.4 Wave C3
  for (const k of ["aiHeadMode", "aiHeadPalette", "aiHeadMaterial", "aiHeadPrimaryColor", "aiHeadSecondaryColor", "aiHeadDotColor", "aiHeadGlowColor", "aiHeadGlowIntensity", "aiHeadBreathingWave"]) assert.ok(app.includes(k), k);
  assert.match(app, /head\.setConfig\(\{\s*mode: set\.aiHeadMode, palette: set\.aiHeadPalette, material: set\.aiHeadMaterial,\s*primaryColor: set\.aiHeadPrimaryColor, secondaryColor: set\.aiHeadSecondaryColor,\s*dotColor: set\.aiHeadDotColor, glowColor: set\.aiHeadGlowColor,\s*glowIntensity: glowPercentToIntensity\(set\.aiHeadGlowIntensity\), breathingWave: set\.aiHeadBreathingWave,/);
  assert.match(app, /Object\.defineProperty\(window, "hmdAiHeadSettings", \{ configurable: true, get: \(\) => aiHeadSettings\(\) \}\)/);
  assert.match(app, /checkAiHeadIncomingReply\(head\)/, "incoming Queen/bee replies trigger lip-sync");
});

test("baked 3D expression deltas (HMDEX1) and all 40 raytraced 2D WebP expression frames exist and validate", () => {
  const exprPath = path.join(ROOT, "web", AI_HEAD_EXPRS_URL);
  assert.ok(existsSync(exprPath), "web/assets/human_head_exprs.bin exists");
  const raw = readFileSync(exprPath);
  const parsed = parseExpressionDeltas(raw);
  assert.ok(parsed && parsed.frontCount > 30000 && parsed.maxDisp > 0.01, "valid HMDEX1 binary");
  assert.ok(parsed.data.some((v, i) => (i % 4) !== 3 && v !== 128), "contains real non-zero facial deltas");
  assert.equal(parseExpressionDeltas(null), null);
  assert.equal(parseExpressionDeltas(new Uint8Array(4)), null);
  assert.equal(parseExpressionDeltas(new Uint8Array(64)), null, "bad magic rejected");
  for (const tone of ["gold", "cyan", "crimson", "emerald"]) {
    for (const ex of AI_HEAD_2D_EXPRESSIONS) {
      const fp = path.join(ROOT, "web", "assets", "head_2d", tone, `${ex}.webp`);
      assert.ok(existsSync(fp), `missing ${tone}/${ex}.webp`);
      const h = readFileSync(fp).subarray(0, 12).toString("ascii");
      assert.ok(h.startsWith("RIFF") && h.endsWith("WEBP"), `valid RIFF/WEBP header: ${tone}/${ex}.webp`);
    }
  }
  assert.equal(headExpressionUrl("obsidianGold", "wink"), "assets/head_2d/gold/wink.webp");
  assert.equal(headExpressionUrl("electricCyan", "lipbite"), "assets/head_2d/cyan/lipbite.webp");
  assert.equal(headExpressionUrl("queenRuby", "talk_2"), "assets/head_2d/crimson/talk_2.webp");
  assert.equal(headExpressionUrl("emeraldPulse", "smile"), "assets/head_2d/emerald/smile.webp");
});

test("createHeadAnimator: drives lip-sync visemes on speech and blink/wink/smile/lipbite/look idle animations", () => {
  // Deterministic LCG PRNG covering blinks and all 5 idle behaviors
  let seed = 1337;
  const rand = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
  const anim = createHeadAnimator({ rand });
  const seenTalk = new Set();
  for (let ms = 1000; ms < 5000; ms += 60) {
    const r = anim.step(ms, { state: "speaking", audio: 0.8 });
    seenTalk.add(r.frame);
  }
  assert.ok(seenTalk.has("talk_1") || seenTalk.has("talk_2"), `speech triggers talk frames: ${[...seenTalk]}`);
  assert.ok(seenTalk.has("talk_3") || seenTalk.has("talk_2"), `speech varies visemes: ${[...seenTalk]}`);

  const seenIdle = new Set();
  for (let ms = 6000; ms < 180000; ms += 120) {
    const r = anim.step(ms, { state: "idle", audio: 0, speakingBurst: false });
    seenIdle.add(r.frame);
  }
  for (const expected of ["neutral", "blink", "smile", "wink", "lipbite"]) {
    assert.ok(seenIdle.has(expected), `idle loop produces ${expected}; saw ${[...seenIdle]}`);
  }
  assert.ok(seenIdle.has("look_left") || seenIdle.has("look_right"), `idle loop looks around; saw ${[...seenIdle]}`);
});

// ---------------------------------------------------------------- v2.2.2: "Model Sync" really follows the active model
test("v2.2.2 Model Sync: setModelColor derives distinct primary/accent/rim RGB per provider, default Amber Gold without one", () => {
  const { claude, codex, gemini, fable } = CANON_PROVIDER_COLORS;
  const pals = [claude, codex, gemini, fable].map((hex) => modelSyncPalette(hex));
  const key = (p) => JSON.stringify([p.accent, p.rim, p.primaryRgb, p.base].map((v) => v.map((x) => x.toFixed(3))));
  assert.equal(new Set(pals.map(key)).size, 4, "every provider gets its own colors");
  for (const p of pals) for (const v of [...p.accent, ...p.rim, ...p.base, ...p.primaryRgb, ...p.glowRgb]) assert.ok(v >= 0 && v <= 1, "linear RGB 0..1");
  assert.ok(pals[1].accent[1] > pals[1].accent[0] && pals[1].accent[1] > pals[1].accent[2], "Astra green stays green");
  assert.ok(pals[0].accent[0] > pals[0].accent[2], "Opus amber stays warm");
  for (const none of [null, "", "nope", "#12"]) assert.equal(modelSyncPalette(none), HEAD_PALETTES.obsidianGold, `fallback for ${none}`);

  // live renderer: the drawn colors switch with setModelColor while palette === "modelSync"
  const { gl } = fakeGl();
  const canvas = { width: 50, height: 50, getContext: (k) => (k === "webgl2" ? gl : null), addEventListener() {}, removeEventListener() {} };
  const h = createHoneycombHead(canvas, { palette: "modelSync" });
  assert.deepEqual(h.status().colors.accent, [...HEAD_PALETTES.obsidianGold.accent], "no model yet -> default Amber Gold");
  assert.equal(h.setModelColor(claude), true);
  const a = h.status().colors;
  assert.equal(h.setModelColor(claude), false, "same color is a no-op");
  assert.equal(h.setModelColor(codex), true);
  const b = h.status().colors;
  assert.notDeepEqual(a.accent, b.accent); assert.notDeepEqual(a.rim, b.rim); assert.notDeepEqual(a.base, b.base);
  assert.deepEqual(b.accent, [...modelSyncPalette(codex).accent]);
  assert.equal(h.status().modelColor, codex);
  h.setPalette("queenRuby");
  assert.deepEqual(h.status().colors.accent, [...HEAD_PALETTES.queenRuby.accent], "other presets ignore the model color");
  h.setConfig({ palette: "modelSync", modelColor: "" });
  assert.deepEqual(h.status().colors.accent, [...HEAD_PALETTES.obsidianGold.accent], "cleared model color -> Amber Gold");
  h.destroy();
});

test("v2.2.2 Model Sync: the 2D backdrop picks the render nearest the active model color", () => {
  const { container } = fakeDom({ webgl: null });
  const b = createAiHeadBackdrop(container, {});
  b.setConfig({ mode: "2d", palette: "modelSync" });
  const img = () => find(find(container, "hc-head-layer"), "hc-head-2d");
  assert.equal(b.setModelColor(CANON_PROVIDER_COLORS.codex), true);
  assert.equal(img().attrs.src, "assets/human_head_2d_emerald.png");
  b.setModelColor(CANON_PROVIDER_COLORS.fable);
  assert.equal(img().attrs.src, "assets/human_head_2d_crimson.png");
  assert.equal(b.status().modelColor, CANON_PROVIDER_COLORS.fable);
  b.dispose();
});

test("v2.2.2 Model Sync is wired in app.js from the single provider table (bee > pinned model > Queen Bee)", () => {
  const app = readFileSync(path.join(ROOT, "web", "app.js"), "utf8");
  assert.match(app, /function aiHeadModelProvider\(\)/);
  assert.match(app, /head\.setModelColor\?\.\(/);
  assert.match(app, /const hex = providerColor\(aiHeadModelProvider\(\)\)/);
  assert.ok((app.match(/syncAiHeadModelColor\(head\)/g) || []).length >= 2, "synced on state refresh and on the activity tick");
  const head = readFileSync(path.join(ROOT, "web", "honeycomb_head.js"), "utf8");
  assert.doesNotMatch(head, /uPointer|setPointer/, "dead cursor-tracking uniforms are gone");
});
