// v2.0.0 Phase 5 (Pillar #16) - exact cantitruncated cubic honeycomb math, mold validation, WebGL2 head fallbacks, baker guard.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildCube, buildTruncatedOctahedron, buildTruncatedCuboctahedron, buildAllHoneycombMeshes,
  generateHoneycombLattice, honeycombPeriod, placeVertices, computeFaceContactGaps, unitCellOffsets, CUBE_ROT_RAD,
} from "../web/honeycomb_geometry.js";
import { HEAD_STATES, HEAD_QUALITY, HEAD_PALETTES, validateMoldData, createHoneycombHead } from "../web/honeycomb_head.js";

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
  assert.deepEqual({ ...HEAD_QUALITY }, { low: 4000, medium: 12000, high: 25000 });
  assert.deepEqual(Object.keys(HEAD_PALETTES).sort(), ["frostWhite", "modelSync", "obsidianGold", "warmGold"]);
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
  const huge = { format: "HMDHC1", edgeLen: 1, cells: Array.from({ length: 26000 }, (_, i) => ({ t: i % 3, x: i, y: 0, z: 0 })) };
  const v3 = validateMoldData(huge);
  assert.equal(v3.mold.cells.length, 25000); assert.equal(v3.dropped, 1000);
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
    for (const fn of ["setState", "setPalette", "setQuality", "setOccluded", "setPointer", "resize", "start", "stop", "destroy"]) assert.doesNotThrow(() => h[fn]("idle"));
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
    h.setState("speaking", { poolColor: "#33aaff", audioLevel: 0.7 }); h.setPalette("frostWhite"); h.setPointer(0.5, -0.5); h.resize(200, 100, 2);
    assert.equal(canvas.width, 400); assert.equal(canvas.height, 200);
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
const OWNED = ["web/honeycomb_geometry.js", "web/honeycomb_head.js", "scripts/bake_honeycomb_mold.py", "tests/v200_phase5_honeycomb.test.mjs"];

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
  const py = ["python", "python3"].find((cmd) => spawnSync(cmd, ["--version"], { encoding: "utf8" }).status === 0);
  if (!py) return; // python optional
  const ok = spawnSync(py, [script, "--validate-lattice"], { encoding: "utf8" });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /^OK\s*$/m);
  const missing = spawnSync(py, [script], { encoding: "utf8" });
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /--input/);
  const absent = spawnSync(py, [script, "--input", path.join(ROOT, "does-not-exist.glb")], { encoding: "utf8" });
  assert.equal(absent.status, 2);
  assert.match(absent.stderr, /not found/);
});
