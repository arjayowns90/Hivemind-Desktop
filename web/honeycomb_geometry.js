// v2.0.0 Phase 5 (Pillar #16) - exact cantitruncated cubic honeycomb geometry. Pure math, zero dependencies.
//
// The honeycomb tiles 3D space with three convex uniform polyhedra that all share ONE edge length:
//   type 0 = truncated cuboctahedron (48 vertices, 26 faces: 12 squares + 8 hexagons + 6 octagons)
//   type 1 = truncated octahedron    (24 vertices, 14 faces: 6 squares + 8 hexagons)
//   type 2 = cube                    ( 8 vertices,  6 faces)
// Period of the primitive cubic cell: P = (1 + 2*sqrt(2)) * edgeLen.
//   - truncated cuboctahedra sit on the lattice points (i, j, k) * P and touch each other octagon-to-octagon,
//   - truncated octahedra sit on the body centres (+P/2, +P/2, +P/2) and touch them hexagon-to-hexagon,
//   - cubes sit on the face centres, rotated 45 degrees about the axis normal to that face:
//       (P/2, P/2, 0) about Z, (P/2, 0, P/2) about Y, (0, P/2, P/2) about X.
// Volume check per cell: (22 + 14*sqrt(2)) + 8*sqrt(2) + 3 * 1 = 25 + 22*sqrt(2) = (1 + 2*sqrt(2))^3  (edgeLen = 1).

export const CELL_TYPES = Object.freeze({ truncatedCuboctahedron: 0, truncatedOctahedron: 1, cube: 2 });
export const HONEYCOMB_PERIOD_FACTOR = 1 + 2 * Math.SQRT2;
export const CUBE_ROT_RAD = Math.PI / 4;
export const MAX_LATTICE_CELLS = 25000;

export const honeycombPeriod = (edgeLen = 1) => HONEYCOMB_PERIOD_FACTOR * edgeLen;

const EPS = 1e-9;
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

const PERMS3 = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];

/** Every distinct signed permutation of the triple (zeros are never doubled). */
function signedPermutations(triple) {
  const seen = new Set(); const out = [];
  for (const p of PERMS3) {
    for (let s = 0; s < 8; s++) {
      const v = p.map((idx, k) => triple[idx] * ((s >> k) & 1 ? -1 : 1));
      const key = v.map((x) => (x === 0 ? 0 : x).toFixed(12)).join(",");
      if (!seen.has(key)) { seen.add(key); out.push(v.map((x) => (x === 0 ? 0 : x))); }
    }
  }
  return out;
}

const AXIS_NORMALS = signedPermutations([1, 0, 0]);                     // 6
const DIAG_NORMALS = signedPermutations([1, 1, 1]).map(norm);           // 8
const EDGE_NORMALS = signedPermutations([1, 1, 0]).map(norm);           // 12

/**
 * Build a convex polyhedron mesh from its vertices and the list of face-plane normals.
 * Each face = the vertices that maximise dot(v, n); sorted counter-clockwise around n; fan-triangulated.
 */
function buildPolyhedron(vertices, faceNormals, edgeLen) {
  const faces = [];
  for (const n of faceNormals) {
    let best = -Infinity;
    for (const v of vertices) best = Math.max(best, dot(v, n));
    const idx = [];
    vertices.forEach((v, i) => { if (Math.abs(dot(v, n) - best) < 1e-7 * Math.max(1, Math.abs(best))) idx.push(i); });
    if (idx.length < 3) throw new Error("degenerate face");
    const c = [0, 0, 0];
    for (const i of idx) { c[0] += vertices[i][0]; c[1] += vertices[i][1]; c[2] += vertices[i][2]; }
    c[0] /= idx.length; c[1] /= idx.length; c[2] /= idx.length;
    const u = norm(sub(vertices[idx[0]], c));
    const w = cross(n, u);
    idx.sort((a, b) => {
      const da = sub(vertices[a], c); const db = sub(vertices[b], c);
      return Math.atan2(dot(da, w), dot(da, u)) - Math.atan2(dot(db, w), dot(db, u));
    });
    faces.push({ normal: n, indices: idx, centroid: c, planeDist: best });
  }
  let triCount = 0;
  for (const f of faces) triCount += f.indices.length - 2;
  const positions = new Float32Array(triCount * 9);
  const normals = new Float32Array(triCount * 9);
  let o = 0;
  for (const f of faces) {
    const [a, ...rest] = f.indices;
    for (let k = 0; k + 1 < rest.length; k++) {
      for (const vi of [a, rest[k], rest[k + 1]]) {
        const v = vertices[vi];
        positions[o] = v[0]; positions[o + 1] = v[1]; positions[o + 2] = v[2];
        normals[o] = f.normal[0]; normals[o + 1] = f.normal[1]; normals[o + 2] = f.normal[2];
        o += 3;
      }
    }
  }
  return {
    positions, normals,
    vertexCount: triCount * 3,
    triangleCount: triCount,
    faceCount: faces.length,
    uniqueVertexCount: vertices.length,
    edgeLen,
    uniqueVertices: vertices.map((v) => v.slice()),
    faces: faces.map((f) => ({ normal: f.normal.slice(), indices: f.indices.slice(), sides: f.indices.length, planeDist: f.planeDist })),
  };
}

const checkEdge = (edgeLen) => {
  const e = Number(edgeLen);
  if (!Number.isFinite(e) || e <= 0) throw new RangeError("edgeLen must be a positive finite number");
  return e;
};

/** Axis-aligned cube with edge length `edgeLen`. */
export function buildCube(edgeLen = 1) {
  const e = checkEdge(edgeLen); const h = e / 2;
  return buildPolyhedron(signedPermutations([1, 1, 1]).map((v) => v.map((x) => x * h)), AXIS_NORMALS, e);
}

/** Truncated octahedron: permutations of (0, +-1, +-2) scaled by edgeLen / sqrt(2). Squares face the axes. */
export function buildTruncatedOctahedron(edgeLen = 1) {
  const e = checkEdge(edgeLen); const k = e / Math.SQRT2;
  return buildPolyhedron(signedPermutations([0, 1, 2]).map((v) => v.map((x) => x * k)), [...AXIS_NORMALS, ...DIAG_NORMALS], e);
}

/** Truncated cuboctahedron: signed permutations of (1, 1+sqrt2, 1+2sqrt2) scaled by edgeLen / 2. Octagons face the axes. */
export function buildTruncatedCuboctahedron(edgeLen = 1) {
  const e = checkEdge(edgeLen); const k = e / 2;
  return buildPolyhedron(signedPermutations([1, 1 + Math.SQRT2, 1 + 2 * Math.SQRT2]).map((v) => v.map((x) => x * k)), [...AXIS_NORMALS, ...DIAG_NORMALS, ...EDGE_NORMALS], e);
}

export function buildAllHoneycombMeshes(edgeLen = 1) {
  return { cube: buildCube(edgeLen), truncatedOctahedron: buildTruncatedOctahedron(edgeLen), truncatedCuboctahedron: buildTruncatedCuboctahedron(edgeLen) };
}

/** Rotate point `p` about a principal axis ("x" | "y" | "z" | "none") by `rad`. */
export function rotateAboutAxis(p, axis, rad) {
  if (!axis || axis === "none" || !rad) return [p[0], p[1], p[2]];
  const c = Math.cos(rad); const s = Math.sin(rad);
  if (axis === "x") return [p[0], c * p[1] - s * p[2], s * p[1] + c * p[2]];
  if (axis === "y") return [c * p[0] + s * p[2], p[1], -s * p[0] + c * p[2]];
  return [c * p[0] - s * p[1], s * p[0] + c * p[1], p[2]];
}

/** The five cells of one primitive cell anchored at lattice point (i, j, k). */
export function unitCellOffsets(edgeLen = 1) {
  const P = honeycombPeriod(checkEdge(edgeLen)); const h = P / 2;
  return [
    { type: 0, dx: 0, dy: 0, dz: 0, rotAxis: "none", rotRad: 0 },
    { type: 1, dx: h, dy: h, dz: h, rotAxis: "none", rotRad: 0 },
    { type: 2, dx: h, dy: h, dz: 0, rotAxis: "z", rotRad: CUBE_ROT_RAD },
    { type: 2, dx: h, dy: 0, dz: h, rotAxis: "y", rotRad: CUBE_ROT_RAD },
    { type: 2, dx: 0, dy: h, dz: h, rotAxis: "x", rotRad: CUBE_ROT_RAD },
  ];
}

function normalizeBounds(bounds) {
  if (!bounds || typeof bounds !== "object") throw new TypeError("bounds required");
  let min; let max;
  if (Array.isArray(bounds.min) && Array.isArray(bounds.max)) { min = bounds.min; max = bounds.max; }
  else { min = [bounds.minX, bounds.minY, bounds.minZ]; max = [bounds.maxX, bounds.maxY, bounds.maxZ]; }
  min = min.map(Number); max = max.map(Number);
  if (![...min, ...max].every(Number.isFinite)) throw new RangeError("bounds must be finite");
  return { min: min.map((v, i) => Math.min(v, max[i])), max: max.map((v, i) => Math.max(v, min[i])) };
}

/**
 * Generate every honeycomb cell whose centre lies inside the axis-aligned `bounds`
 * ({ min: [x,y,z], max: [x,y,z] } or { minX, minY, minZ, maxX, maxY, maxZ }).
 * If more than `maxCells` qualify, the cells nearest the bounds centre are kept (symmetric truncation).
 * Returns [{ type, x, y, z, rotAxis, rotRad }].
 */
export function generateHoneycombLattice(bounds, edgeLen = 1, { maxCells = MAX_LATTICE_CELLS } = {}) {
  const e = checkEdge(edgeLen);
  const { min, max } = normalizeBounds(bounds);
  const cap = Math.max(0, Math.min(Math.floor(Number(maxCells) || 0), 5_000_000));
  if (cap === 0) return [];
  const P = honeycombPeriod(e);
  const lo = min.map((v) => Math.floor(v / P) - 1);
  const hi = max.map((v) => Math.ceil(v / P) + 1);
  const span = hi.map((v, i) => v - lo[i] + 1);
  if (span[0] * span[1] * span[2] * 5 > 20_000_000) throw new RangeError("bounds too large for edgeLen");
  const centre = min.map((v, i) => (v + max[i]) / 2);
  const offs = unitCellOffsets(e);
  const out = [];
  for (let i = lo[0]; i <= hi[0]; i++) {
    for (let j = lo[1]; j <= hi[1]; j++) {
      for (let k = lo[2]; k <= hi[2]; k++) {
        for (const o of offs) {
          const x = i * P + o.dx; const y = j * P + o.dy; const z = k * P + o.dz;
          if (x < min[0] - EPS || x > max[0] + EPS || y < min[1] - EPS || y > max[1] + EPS || z < min[2] - EPS || z > max[2] + EPS) continue;
          out.push({ type: o.type, x, y, z, rotAxis: o.rotAxis, rotRad: o.rotRad });
        }
      }
    }
  }
  if (out.length > cap) {
    const d2 = (c) => (c.x - centre[0]) ** 2 + (c.y - centre[1]) ** 2 + (c.z - centre[2]) ** 2;
    out.sort((a, b) => d2(a) - d2(b) || a.type - b.type);
    out.length = cap;
  }
  return out;
}

/** World-space vertices of a mesh placed at a lattice cell. */
export function placeVertices(mesh, cell) {
  return mesh.uniqueVertices.map((v) => {
    const r = rotateAboutAxis(v, cell.rotAxis, cell.rotRad);
    return [r[0] + cell.x, r[1] + cell.y, r[2] + cell.z];
  });
}

/**
 * Exact face-contact gaps for every distinct neighbour relation in the honeycomb, computed from the actual meshes:
 * gap = |cB - cA| - supportA(n) - supportB(-n)  with n = unit(cB - cA).  All six relations are 0 for an exact tiling.
 */
export function computeFaceContactGaps(edgeLen = 1) {
  const e = checkEdge(edgeLen); const P = honeycombPeriod(e); const h = P / 2;
  const meshes = [buildTruncatedCuboctahedron(e), buildTruncatedOctahedron(e), buildCube(e)];
  const support = (cell, n) => {
    let best = -Infinity;
    for (const v of placeVertices(meshes[cell.type], { ...cell, x: 0, y: 0, z: 0 })) best = Math.max(best, dot(v, n));
    return best;
  };
  const cubeZ = { type: 2, x: h, y: h, z: 0, rotAxis: "z", rotRad: CUBE_ROT_RAD };
  const pairs = [
    { name: "tco-tco (octagon)", a: { type: 0, x: 0, y: 0, z: 0 }, b: { type: 0, x: P, y: 0, z: 0 } },
    { name: "tco-to (hexagon)", a: { type: 0, x: 0, y: 0, z: 0 }, b: { type: 1, x: h, y: h, z: h } },
    { name: "tco-cube (square)", a: { type: 0, x: 0, y: 0, z: 0 }, b: cubeZ },
    { name: "to-cube (square)", a: { type: 1, x: h, y: h, z: h }, b: cubeZ },
    { name: "tco-cube-y (square)", a: { type: 0, x: 0, y: 0, z: 0 }, b: { type: 2, x: h, y: 0, z: h, rotAxis: "y", rotRad: CUBE_ROT_RAD } },
    { name: "tco-cube-x (square)", a: { type: 0, x: 0, y: 0, z: 0 }, b: { type: 2, x: 0, y: h, z: h, rotAxis: "x", rotRad: CUBE_ROT_RAD } },
  ];
  return pairs.map(({ name, a, b }) => {
    const d = [b.x - a.x, b.y - a.y, b.z - a.z]; const dist = Math.hypot(...d); const n = norm(d);
    return { name, gap: dist - support(a, n) - support(b, [-n[0], -n[1], -n[2]]) };
  });
}
