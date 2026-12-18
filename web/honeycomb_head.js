// v2.0.0 Phase 5 (Pillar #16) - honeycomb head renderer: raw WebGL2, instanced, zero dependencies.
//
// The head SHAPE is never produced here. It comes only from a baked mold (format "HMDHC1") written by
// scripts/bake_honeycomb_mold.py from a real external mesh. Until a mold is loaded this module draws nothing.
//
// Mold JSON: { format: "HMDHC1", edgeLen, period, count, cells: [{ t, x, y, z, r, nx, ny, nz, d }] }
//   t  = cell type (0 truncated cuboctahedron, 1 truncated octahedron, 2 cube)
//   r  = rotation axis code for the 45 degree cube turn (0 none, 1 x, 2 y, 3 z)
//   n* = outward surface normal of the nearest mesh point, d = depth below the surface (>= 0)
// Coordinates are Y-up with +Z facing the viewer.
//
// Rendering: one VAO per polyhedron type, one drawArraysInstanced per type = 3 draw calls for up to 25,000 cells.
// Everything draws inside the single host canvas (no extra OS surfaces, no compositor-layer CSS hints).
import { buildAllHoneycombMeshes, HONEYCOMB_PERIOD_FACTOR } from "./honeycomb_geometry.js";

export const HEAD_STATES = Object.freeze(["idle", "listening", "reading", "thinking", "working", "speaking", "waiting"]);
export const HEAD_QUALITY = Object.freeze({ low: 4000, medium: 12000, high: 25000 });
export const MOLD_FORMAT = "HMDHC1";
export const MAX_MOLD_CELLS = 25000;

// base = body colour, accent = glow colour, rim = edge light (linear-ish RGB 0..1)
export const HEAD_PALETTES = Object.freeze({
  obsidianGold: Object.freeze({ base: [0.06, 0.055, 0.07], accent: [1.0, 0.72, 0.2], rim: [0.95, 0.78, 0.4] }),
  warmGold: Object.freeze({ base: [0.42, 0.27, 0.08], accent: [1.0, 0.82, 0.38], rim: [1.0, 0.9, 0.62] }),
  frostWhite: Object.freeze({ base: [0.78, 0.82, 0.88], accent: [0.62, 0.84, 1.0], rim: [1.0, 1.0, 1.0] }),
  modelSync: Object.freeze({ base: [0.1, 0.1, 0.12], accent: [0.55, 0.65, 1.0], rim: [0.85, 0.88, 1.0], followsPool: true }),
});

const STATE_INDEX = Object.freeze(Object.fromEntries(HEAD_STATES.map((s, i) => [s, i])));
const FLOATS_PER_INSTANCE = 8;

const finite = (v) => typeof v === "number" && Number.isFinite(v);

/**
 * Validate + normalise a baked mold. Never throws.
 * Returns { ok, error?, dropped, mold: { edgeLen, period, cells } | null }.
 */
export function validateMoldData(data) {
  try {
    if (!data || typeof data !== "object") return { ok: false, error: "mold must be an object", dropped: 0, mold: null };
    if (data.format !== MOLD_FORMAT) return { ok: false, error: `format must be ${MOLD_FORMAT}`, dropped: 0, mold: null };
    const edgeLen = Number(data.edgeLen);
    if (!finite(edgeLen) || edgeLen <= 0) return { ok: false, error: "edgeLen must be > 0", dropped: 0, mold: null };
    if (!Array.isArray(data.cells)) return { ok: false, error: "cells must be an array", dropped: 0, mold: null };
    const cells = []; let dropped = 0;
    for (const c of data.cells) {
      if (cells.length >= MAX_MOLD_CELLS) { dropped++; continue; }
      if (!c || typeof c !== "object") { dropped++; continue; }
      const t = Number(c.t); const x = Number(c.x); const y = Number(c.y); const z = Number(c.z);
      if (!(t === 0 || t === 1 || t === 2) || !finite(x) || !finite(y) || !finite(z)) { dropped++; continue; }
      const r = c.r == null ? 0 : Number(c.r);
      if (!(r === 0 || r === 1 || r === 2 || r === 3)) { dropped++; continue; }
      let nx = Number(c.nx ?? 0); let ny = Number(c.ny ?? 0); let nz = Number(c.nz ?? 1);
      if (!finite(nx) || !finite(ny) || !finite(nz)) { dropped++; continue; }
      const nl = Math.hypot(nx, ny, nz);
      if (nl > 1e-9) { nx /= nl; ny /= nl; nz /= nl; } else { nx = 0; ny = 0; nz = 1; }
      const d = c.d == null ? 0 : Number(c.d);
      if (!finite(d)) { dropped++; continue; }
      cells.push({ t, x, y, z, r, nx, ny, nz, d: Math.max(0, d) });
    }
    const period = HONEYCOMB_PERIOD_FACTOR * edgeLen;
    return { ok: true, dropped, mold: { edgeLen, period, cells } };
  } catch (err) {
    return { ok: false, error: String(err && err.message || err), dropped: 0, mold: null };
  }
}

const VS = `#version 300 es
precision highp float;
layout(location=0) in vec3 aPos;
layout(location=1) in vec3 aNormal;
layout(location=2) in vec4 aInst;   // xyz centre, w rotation axis code
layout(location=3) in vec4 aSurf;   // xyz surface normal, w depth
uniform mat4 uViewProj;
uniform mat3 uModel;
uniform vec3 uCenter;
uniform float uScale;      // world units per mold unit
uniform float uCellScale;  // < 1 leaves a hairline seam between cells
uniform float uTime;
uniform int uState;
uniform float uAudio;
uniform float uDepthMax;
uniform vec2 uPointer;
out vec3 vNormal;
out float vGlow;
out float vDepth;
vec3 rot45(vec3 p, float code) {
  const float c = 0.70710678118654752;
  if (code > 2.5) return vec3(c * p.x - c * p.y, c * p.x + c * p.y, p.z);
  if (code > 1.5) return vec3(c * p.x + c * p.z, p.y, -c * p.x + c * p.z);
  if (code > 0.5) return vec3(p.x, c * p.y - c * p.z, c * p.y + c * p.z);
  return p;
}
void main() {
  vec3 local = rot45(aPos, aInst.w) * uCellScale;
  vec3 n = rot45(aNormal, aInst.w);
  float depthN = clamp(aSurf.w / max(uDepthMax, 1e-6), 0.0, 1.0);
  vec3 centre = aInst.xyz - uCenter;
  float h = centre.y * 3.0;
  float push = 0.0; float glow = 0.0;
  if (uState == 0) { glow = 0.08 + 0.06 * sin(uTime * 0.9 + h); }
  else if (uState == 1) { float rip = sin(length(centre.xy - uPointer * 0.5) * 18.0 - uTime * 4.0); glow = 0.18 + 0.14 * rip; push = 0.004 * rip; }
  else if (uState == 2) { float band = smoothstep(0.12, 0.0, abs(fract(uTime * 0.35) * 2.0 - 1.0 - centre.y * 2.0)); glow = 0.1 + 0.6 * band; }
  else if (uState == 3) { float sh = sin(uTime * 2.3 + dot(aInst.xyz, vec3(41.0, 23.0, 17.0))); glow = 0.2 + 0.25 * max(sh, 0.0); }
  else if (uState == 4) { float sweep = fract(uTime * 0.5 + centre.x * 1.5); glow = 0.15 + 0.45 * smoothstep(0.92, 1.0, sweep); push = 0.003 * sweep; }
  else if (uState == 5) { float w = sin(uTime * 9.0 - h * 2.0) * 0.5 + 0.5; glow = 0.15 + 0.75 * uAudio * w; push = 0.012 * uAudio * w; }
  else { glow = 0.05 + 0.05 * sin(uTime * 0.6); }
  glow *= (1.0 - 0.7 * depthN);
  vec3 world = (centre + aSurf.xyz * push / max(uScale, 1e-6) + local) * uScale;
  vec3 p = uModel * world;
  vNormal = uModel * n;
  vGlow = glow;
  vDepth = depthN;
  gl_Position = uViewProj * vec4(p, 1.0);
}`;

const FS = `#version 300 es
precision highp float;
in vec3 vNormal;
in float vGlow;
in float vDepth;
uniform vec3 uBase;
uniform vec3 uAccent;
uniform vec3 uRim;
uniform vec3 uPool;
uniform float uPoolMix;
uniform vec3 uLightDir;
out vec4 outColor;
void main() {
  vec3 n = normalize(vNormal);
  float lam = max(dot(n, normalize(uLightDir)), 0.0);
  float rim = pow(1.0 - max(n.z, 0.0), 3.0);
  vec3 accent = mix(uAccent, uPool, uPoolMix);
  vec3 col = uBase * (0.25 + 0.75 * lam) + uRim * rim * 0.35 + accent * vGlow;
  col *= 1.0 - 0.35 * vDepth;
  outColor = vec4(col, 1.0);
}`;

/* ---------------------------------------------------------------- small matrix helpers (column-major) */
function perspective(fovy, aspect, near, far) {
  const f = 1 / Math.tan(fovy / 2); const nf = 1 / (near - far);
  return new Float32Array([f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) * nf, -1, 0, 0, 2 * far * near * nf, 0]);
}
function translateZ(m, tz) { // m * T(0,0,tz)
  const out = new Float32Array(m);
  for (let r = 0; r < 4; r++) out[12 + r] = m[8 + r] * tz + m[12 + r];
  return out;
}
function rotYX(yaw, pitch) { // mat3 = Rx(pitch) * Ry(yaw), column-major
  const cy = Math.cos(yaw); const sy = Math.sin(yaw); const cp = Math.cos(pitch); const sp = Math.sin(pitch);
  return new Float32Array([cy, sp * sy, -cp * sy, 0, cp, sp, sy, -sp * cy, cp * cy]);
}

const hexToRgb = (hex) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || "").trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
};

function noopController(reason) {
  const st = { running: false, reason, webgl2: false, cellCount: 0, drawCalls: 0 };
  const noop = () => {};
  return {
    loadMold: (data) => validateMoldData(data).ok, setState: noop, setPalette: noop, setQuality: noop, setOccluded: noop,
    setPointer: noop, resize: noop, start: noop, stop: noop, destroy: noop,
    isRunning: () => false, status: () => ({ ...st }),
  };
}

/**
 * Create the honeycomb head renderer on `canvas`. Never throws; returns a controller whose
 * isRunning() stays false until WebGL2 is available AND a baked mold is loaded.
 */
export function createHoneycombHead(canvas, { quality = "medium", palette = "obsidianGold", maxFps = 60, hardwareAcceleration = true, reducedMotion = false } = {}) {
  if (hardwareAcceleration === false) return noopController("hardware-acceleration-off");
  if (reducedMotion === true) return noopController("reduced-motion");
  if (!canvas || typeof canvas.getContext !== "function") return noopController("no-canvas");
  let gl = null;
  try { gl = canvas.getContext("webgl2", { antialias: true, alpha: true, premultipliedAlpha: true, powerPreference: "default", preserveDrawingBuffer: false }); } catch { gl = null; }
  if (!gl) return noopController("no-webgl2");

  const doc = typeof document !== "undefined" ? document : null;
  const raf = typeof requestAnimationFrame === "function" ? requestAnimationFrame : (fn) => setTimeout(() => fn(Date.now()), 16);
  const caf = typeof cancelAnimationFrame === "function" ? cancelAnimationFrame : clearTimeout;
  const meshes = buildAllHoneycombMeshes(1); // unit edge; instances scale by mold edgeLen
  const meshList = [meshes.truncatedCuboctahedron, meshes.truncatedOctahedron, meshes.cube];

  const s = {
    quality: HEAD_QUALITY[quality] ? quality : "medium",
    palette: HEAD_PALETTES[palette] ? palette : "obsidianGold",
    maxFps: Math.max(1, Math.min(240, Number(maxFps) || 60)),
    state: "idle", audio: 0, pool: null, poolMix: 0,
    mold: null, center: [0, 0, 0], radius: 1, depthMax: 1,
    want: true, occluded: false, hidden: !!(doc && doc.hidden), lost: false, destroyed: false,
    rafId: 0, lastFrame: 0, t0: 0, fps: 0, frames: 0, fpsT: 0,
    pointer: [0, 0], yaw: 0, pitch: 0,
    w: canvas.width || 1, h: canvas.height || 1,
    counts: [0, 0, 0], drawCalls: 0, error: null,
  };
  let res = null; // GL resources

  function compile(type, src) {
    const sh = gl.createShader(type); gl.shaderSource(sh, src); gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) { const log = gl.getShaderInfoLog(sh); gl.deleteShader(sh); throw new Error(`shader: ${log}`); }
    return sh;
  }

  function buildResources() {
    const vs = compile(gl.VERTEX_SHADER, VS); const fs = compile(gl.FRAGMENT_SHADER, FS);
    const prog = gl.createProgram(); gl.attachShader(prog, vs); gl.attachShader(prog, fs); gl.linkProgram(prog);
    gl.deleteShader(vs); gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(`link: ${gl.getProgramInfoLog(prog)}`);
    const uni = {};
    for (const n of ["uViewProj", "uModel", "uCenter", "uScale", "uCellScale", "uTime", "uState", "uAudio", "uDepthMax", "uPointer", "uBase", "uAccent", "uRim", "uPool", "uPoolMix", "uLightDir"]) uni[n] = gl.getUniformLocation(prog, n);
    const types = meshList.map((mesh) => {
      const vao = gl.createVertexArray(); gl.bindVertexArray(vao);
      const geo = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, geo);
      const inter = new Float32Array(mesh.vertexCount * 6);
      for (let i = 0; i < mesh.vertexCount; i++) {
        inter.set(mesh.positions.subarray(i * 3, i * 3 + 3), i * 6);
        inter.set(mesh.normals.subarray(i * 3, i * 3 + 3), i * 6 + 3);
      }
      gl.bufferData(gl.ARRAY_BUFFER, inter, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0);
      gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 24, 12);
      const inst = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, inst);
      gl.bufferData(gl.ARRAY_BUFFER, 0, gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 4, gl.FLOAT, false, FLOATS_PER_INSTANCE * 4, 0); gl.vertexAttribDivisor(2, 1);
      gl.enableVertexAttribArray(3); gl.vertexAttribPointer(3, 4, gl.FLOAT, false, FLOATS_PER_INSTANCE * 4, 16); gl.vertexAttribDivisor(3, 1);
      gl.bindVertexArray(null);
      return { vao, geo, inst, vertexCount: mesh.vertexCount, instances: 0 };
    });
    res = { prog, uni, types };
  }

  function freeResources() {
    if (!res || !gl) { res = null; return; }
    try {
      for (const t of res.types) { gl.deleteBuffer(t.geo); gl.deleteBuffer(t.inst); gl.deleteVertexArray(t.vao); }
      gl.deleteProgram(res.prog);
    } catch { /* context may already be gone */ }
    res = null;
  }

  function uploadInstances() {
    if (!res || !s.mold) return;
    const budget = HEAD_QUALITY[s.quality];
    // keep the cells closest to the surface (the visible shell) when over budget
    const cells = s.mold.cells.length > budget ? s.mold.cells.slice().sort((a, b) => a.d - b.d).slice(0, budget) : s.mold.cells;
    const perType = [[], [], []];
    for (const c of cells) perType[c.t].push(c);
    perType.forEach((list, ti) => {
      const arr = new Float32Array(list.length * FLOATS_PER_INSTANCE);
      list.forEach((c, i) => { arr.set([c.x, c.y, c.z, c.r, c.nx, c.ny, c.nz, c.d], i * FLOATS_PER_INSTANCE); });
      gl.bindBuffer(gl.ARRAY_BUFFER, res.types[ti].inst);
      gl.bufferData(gl.ARRAY_BUFFER, arr, gl.STATIC_DRAW);
      res.types[ti].instances = list.length;
      s.counts[ti] = list.length;
    });
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
  }

  const canRun = () => !s.destroyed && s.want && !!s.mold && !s.lost && !s.occluded && !s.hidden && !!res;

  function frame(now) {
    s.rafId = 0;
    if (!canRun()) return;
    s.rafId = raf(frame);
    const minDt = 1000 / s.maxFps;
    if (s.lastFrame && now - s.lastFrame < minDt - 1) return;
    s.lastFrame = now;
    if (!s.t0) s.t0 = now;
    s.frames++;
    if (now - s.fpsT >= 1000) { s.fps = Math.round((s.frames * 1000) / Math.max(1, now - s.fpsT)); s.frames = 0; s.fpsT = now; }
    try { draw((now - s.t0) / 1000); } catch (err) { s.error = String(err && err.message || err); stopLoop(); }
  }

  function draw(t) {
    const pal = HEAD_PALETTES[s.palette];
    s.yaw += (s.pointer[0] * 0.45 - s.yaw) * 0.08;
    s.pitch += (-s.pointer[1] * 0.25 - s.pitch) * 0.08;
    const idleSway = s.state === "idle" || s.state === "waiting" ? Math.sin(t * 0.4) * 0.06 : 0;
    gl.viewport(0, 0, s.w, s.h);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST); gl.enable(gl.CULL_FACE); gl.cullFace(gl.BACK);
    gl.useProgram(res.prog);
    const u = res.uni;
    const scale = 1 / s.radius; // fit mold into a unit sphere of view space
    const fov = 0.6; const dist = 1.15 / Math.sin(fov / 2);
    const vp = translateZ(perspective(fov, s.w / Math.max(1, s.h), 0.05, dist + 4), -dist);
    gl.uniformMatrix4fv(u.uViewProj, false, vp);
    gl.uniformMatrix3fv(u.uModel, false, rotYX(s.yaw + idleSway, s.pitch));
    gl.uniform3fv(u.uCenter, s.center);
    gl.uniform1f(u.uScale, scale);
    gl.uniform1f(u.uCellScale, s.mold.edgeLen * 0.94);
    gl.uniform1f(u.uTime, t);
    gl.uniform1i(u.uState, STATE_INDEX[s.state] ?? 0);
    gl.uniform1f(u.uAudio, s.audio);
    gl.uniform1f(u.uDepthMax, s.depthMax);
    gl.uniform2f(u.uPointer, s.pointer[0], s.pointer[1]);
    gl.uniform3fv(u.uBase, pal.base); gl.uniform3fv(u.uAccent, pal.accent); gl.uniform3fv(u.uRim, pal.rim);
    gl.uniform3fv(u.uPool, s.pool || pal.accent);
    gl.uniform1f(u.uPoolMix, s.pool ? (pal.followsPool ? 1 : s.poolMix) : 0);
    gl.uniform3f(u.uLightDir, 0.35, 0.6, 0.75);
    let calls = 0;
    for (const ty of res.types) {
      if (!ty.instances) continue;
      gl.bindVertexArray(ty.vao);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, ty.vertexCount, ty.instances);
      calls++;
    }
    gl.bindVertexArray(null);
    s.drawCalls = calls;
  }

  function startLoop() { if (!s.rafId && canRun()) { s.lastFrame = 0; s.rafId = raf(frame); } }
  function stopLoop() { if (s.rafId) { caf(s.rafId); s.rafId = 0; } }
  const refresh = () => { if (canRun()) startLoop(); else stopLoop(); };

  const onLost = (e) => { if (e && typeof e.preventDefault === "function") e.preventDefault(); s.lost = true; stopLoop(); res = null; };
  const onRestored = () => {
    s.lost = false;
    try { buildResources(); uploadInstances(); s.error = null; } catch (err) { s.error = String(err && err.message || err); res = null; }
    refresh();
  };
  const onVisibility = () => { s.hidden = !!(doc && doc.hidden); refresh(); };

  try { buildResources(); } catch (err) { s.error = String(err && err.message || err); return noopController("gl-init-failed"); }
  if (typeof canvas.addEventListener === "function") {
    canvas.addEventListener("webglcontextlost", onLost, false);
    canvas.addEventListener("webglcontextrestored", onRestored, false);
  }
  if (doc && typeof doc.addEventListener === "function") doc.addEventListener("visibilitychange", onVisibility);

  const api = {
    loadMold(data) {
      if (s.destroyed) return false;
      const v = validateMoldData(data);
      if (!v.ok || v.mold.cells.length === 0) return false;
      s.mold = v.mold;
      const mn = [Infinity, Infinity, Infinity]; const mx = [-Infinity, -Infinity, -Infinity]; let dm = 0;
      for (const c of v.mold.cells) {
        mn[0] = Math.min(mn[0], c.x); mn[1] = Math.min(mn[1], c.y); mn[2] = Math.min(mn[2], c.z);
        mx[0] = Math.max(mx[0], c.x); mx[1] = Math.max(mx[1], c.y); mx[2] = Math.max(mx[2], c.z);
        dm = Math.max(dm, c.d);
      }
      s.center = mn.map((m, i) => (m + mx[i]) / 2);
      s.radius = Math.max(1e-6, Math.hypot(mx[0] - mn[0], mx[1] - mn[1], mx[2] - mn[2]) / 2 + v.mold.period);
      s.depthMax = dm > 0 ? dm : v.mold.period;
      try { if (res) uploadInstances(); } catch (err) { s.error = String(err && err.message || err); }
      refresh();
      return true;
    },
    setState(state, { poolColor, audioLevel } = {}) {
      if (HEAD_STATES.includes(state)) s.state = state;
      if (poolColor !== undefined) { s.pool = Array.isArray(poolColor) && poolColor.length === 3 && poolColor.every(finite) ? poolColor.slice() : hexToRgb(poolColor); s.poolMix = s.pool ? 0.45 : 0; }
      if (audioLevel !== undefined) s.audio = finite(Number(audioLevel)) ? Math.max(0, Math.min(1, Number(audioLevel))) : 0;
    },
    setPalette(name) { if (HEAD_PALETTES[name]) s.palette = name; },
    setQuality(q) { if (HEAD_QUALITY[q] && q !== s.quality) { s.quality = q; try { if (res) uploadInstances(); } catch (err) { s.error = String(err && err.message || err); } } },
    setOccluded(b) { s.occluded = !!b; refresh(); },
    setPointer(nx, ny) { s.pointer = [Math.max(-1, Math.min(1, Number(nx) || 0)), Math.max(-1, Math.min(1, Number(ny) || 0))]; },
    resize(w, h, dpr = 1) {
      const r = Math.max(0.5, Math.min(3, Number(dpr) || 1));
      s.w = Math.max(1, Math.round((Number(w) || 1) * r)); s.h = Math.max(1, Math.round((Number(h) || 1) * r));
      if (canvas.width !== s.w) canvas.width = s.w;
      if (canvas.height !== s.h) canvas.height = s.h;
    },
    start() { s.want = true; refresh(); },
    stop() { s.want = false; stopLoop(); },
    destroy() {
      if (s.destroyed) return;
      s.destroyed = true; stopLoop();
      if (typeof canvas.removeEventListener === "function") {
        canvas.removeEventListener("webglcontextlost", onLost, false);
        canvas.removeEventListener("webglcontextrestored", onRestored, false);
      }
      if (doc && typeof doc.removeEventListener === "function") doc.removeEventListener("visibilitychange", onVisibility);
      if (!s.lost) freeResources();
      s.mold = null;
    },
    isRunning: () => canRun(),
    status: () => ({
      running: canRun(), reason: s.destroyed ? "destroyed" : !s.mold ? "no-mold" : s.lost ? "context-lost" : s.occluded ? "occluded" : s.hidden ? "hidden" : !s.want ? "stopped" : "ok",
      webgl2: true, contextLost: s.lost, occluded: s.occluded, hidden: s.hidden,
      quality: s.quality, palette: s.palette, state: s.state, fps: s.fps,
      cellCount: s.mold ? s.mold.cells.length : 0, drawnCells: s.counts.slice(), drawCalls: s.drawCalls, error: s.error,
    }),
  };
  return api;
}
