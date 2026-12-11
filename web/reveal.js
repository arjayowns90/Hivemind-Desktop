// v1.2.9 transparent piece-by-piece honeycomb jigsaw window assembly (web/reveal.html).
// The desktop shell (src-tauri/src/lib.rs) captured the EXACT 1:1 pixels of the real, live main window with WebView2
// CapturePreview while that window was DWM-cloaked, and opened this page in a temporary transparent, borderless window
// at the same screen bounds. Here the PNG is sliced into a pointy-top honeycomb: every hexagonal piece carries its own
// clipped slice of the real window, flies in over the user's desktop from a random direction / distance with a random
// start delay, flight time, rotation and scale, fades in, eases into its exact pixel slot and flashes a warm golden rim.
// Once every piece has landed the canvas shows the untouched 1:1 frame, `reveal_done` is invoked and the shell uncloaks
// the real main window underneath (same bounds, zero jump) and destroys this window.
// Never stuck: prefers-reduced-motion, ?noReveal=1, a missing / broken frame or any error -> `reveal_done` at once, plus
// a hard failsafe timer. Plain-browser test hooks: ?frame=<same-origin url> | window.__HMD_REVEAL_FRAME__ (Blob, data
// URL or bytes), ?seed=<n> (deterministic pieces), ?freeze=<0..1> (hold at that share of the timeline), ?preview=1.

export const JIGSAW = Object.freeze({
  radius: 58, // hex circumradius in CSS px (pointy-top)
  overlap: 0.8, // every landed piece is drawn this much larger -> no hairline seams between neighbours
  delayMs: [0, 520], // random start delay
  flightMs: [320, 600], // random flight duration
  distancePx: [140, 420], // random entry distance (random direction)
  rotateDeg: 26, // random start rotation in [-26°, +26°]
  scale: [0.65, 0.86], // random start scale
  fadeShare: 0.35, // share of the flight during which the piece fades in
  glintMs: 160, // golden rim glint after the snap
  glint: "#ffd45a",
  failsafeMs: 4000, // the page always reports done within this time
});

/** Deterministic PRNG (mulberry32) so a ?seed=… run is reproducible; Math.random otherwise. */
export function rng(seed) {
  if (seed == null || !Number.isFinite(Number(seed))) return Math.random;
  let a = Number(seed) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Honeycomb pieces covering a W x H (CSS px) viewport, each with its own random flight. */
export function buildPieces(W, H, rand = Math.random, cfg = JIGSAW) {
  const R = cfg.radius, hw = Math.sqrt(3) * R, rowH = 1.5 * R;
  const between = ([lo, hi]) => lo + rand() * (hi - lo);
  const pieces = [];
  for (let row = 0; row * rowH - R < H; row++) {
    for (let col = -1; col * hw - hw / 2 < W; col++) {
      const x = col * hw + (row & 1 ? hw / 2 : 0), y = row * rowH;
      if (x + hw / 2 < 0 || x - hw / 2 > W || y + R < 0 || y - R > H) continue; // fully outside the window
      const angle = rand() * Math.PI * 2, distance = between(cfg.distancePx);
      pieces.push({
        x, y,
        delay: between(cfg.delayMs),
        flight: between(cfg.flightMs),
        dx: Math.cos(angle) * distance, dy: Math.sin(angle) * distance, distance,
        rot: ((rand() * 2 - 1) * cfg.rotateDeg * Math.PI) / 180,
        scale0: between(cfg.scale),
      });
    }
  }
  return pieces;
}

const easeOutCubic = (p) => 1 - Math.pow(1 - p, 3);

/** Where piece `pc` is at time t (ms): offset, rotation, scale, alpha, landed flag and golden glint strength. */
export function pieceState(pc, t, cfg = JIGSAW) {
  const p = Math.min(1, Math.max(0, (t - pc.delay) / pc.flight));
  const e = easeOutCubic(p), k = 1 - e;
  const since = t - pc.delay - pc.flight;
  return {
    p, started: t > pc.delay, landed: p >= 1,
    // `+ 0`: a landed piece sits at exactly 0 (never -0)
    ox: pc.dx * k + 0, oy: pc.dy * k + 0, rot: pc.rot * k + 0, scale: pc.scale0 + (1 - pc.scale0) * e,
    alpha: Math.min(1, p / cfg.fadeShare),
    glint: since >= 0 && since < cfg.glintMs ? 1 - since / cfg.glintMs : 0,
  };
}

/** Timeline length: the last piece lands, then its glint fades. */
export const timelineMs = (pieces, cfg = JIGSAW) => pieces.reduce((m, pc) => Math.max(m, pc.delay + pc.flight), 0) + cfg.glintMs;

// ------------------------------------------------------------------ page runtime (browser only)
const ipc = typeof window !== "undefined" && window.__TAURI_INTERNALS__?.invoke ? window.__TAURI_INTERNALS__ : null;

function revealSkipped(q) {
  try { return q.get("noReveal") === "1" || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true; } catch { return false; }
}

function toBytes(v) {
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  if (Array.isArray(v)) return Uint8Array.from(v);
  if (typeof v === "string") { const b = atob(v.replace(/^data:[^,]*,/, "")); const u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u; }
  return null;
}

/** The captured 1:1 frame as a Blob: the shell's one-shot `reveal_frame_data` (memory is cleared on the Rust side). */
async function loadFrameBlob(q) {
  if (ipc) { const bytes = toBytes(await ipc.invoke("reveal_frame_data")); return bytes?.length ? new Blob([bytes], { type: "image/png" }) : null; }
  const hook = await window.__HMD_REVEAL_FRAME__; // tests / proofs: a Blob, bytes, a data URL or a Promise of one
  if (hook instanceof Blob) return hook;
  if (hook) { const bytes = toBytes(hook); return bytes?.length ? new Blob([bytes], { type: "image/png" }) : null; }
  const url = q.get("frame");
  if (url && new URL(url, location.href).origin === location.origin) { const r = await fetch(url); return r.ok ? await r.blob() : null; }
  return null;
}

async function decodeFrame(blob) {
  if (typeof createImageBitmap === "function") return createImageBitmap(blob, { colorSpaceConversion: "none" });
  const url = URL.createObjectURL(blob);
  try { const img = new Image(); img.src = url; await img.decode(); return img; } finally { URL.revokeObjectURL(url); }
}

/** Tiny non-blank check of the captured frame (reported to the shell's trace). */
function frameStats(img) {
  try {
    const c = document.createElement("canvas"); c.width = 48; c.height = 30;
    const g = c.getContext("2d"); g.drawImage(img, 0, 0, 48, 30);
    const d = g.getImageData(0, 0, 48, 30).data; const seen = new Set(); let opaque = 0;
    for (let i = 0; i < d.length; i += 4) { seen.add((d[i] << 16) | (d[i + 1] << 8) | d[i + 2]); if (d[i + 3] > 200) opaque++; }
    return { distinct: seen.size, opaqueShare: Math.round((opaque / (d.length / 4)) * 100) / 100 };
  } catch { return { distinct: -1, opaqueShare: -1 }; }
}

function startReveal() {
  const q = new URLSearchParams(location.search);
  if (q.get("preview") === "1") document.documentElement.classList.add("preview");
  const canvas = document.getElementById("jigsaw");
  const state = { phase: "loading", pieces: 0, landed: 0, ok: null, reason: "", width: 0, height: 0, stats: null };
  let finished = false;
  let resolveDone = null;
  const done = new Promise((r) => { resolveDone = r; });
  const finish = (ok, reason) => {
    if (finished) return; finished = true;
    Object.assign(state, { phase: "done", ok, reason });
    const info = { ok, reason, width: state.width, height: state.height, pieces: state.pieces, ...(state.stats || {}) };
    if (ipc) ipc.invoke("reveal_done", { info }).catch(() => {});
    resolveDone(info);
  };
  window.__hmdReveal = { state, done, finish };
  if (ipc || !q.has("freeze")) setTimeout(() => finish(false, "failsafe"), JIGSAW.failsafeMs); // never stuck, whatever happens below
  if (revealSkipped(q)) { finish(false, "reduced-motion"); return; }

  (async () => {
    const blob = await loadFrameBlob(q);
    if (!blob || !canvas) { finish(false, "no-frame"); return; }
    const img = await decodeFrame(blob);
    const IW = img.width, IH = img.height;
    if (!IW || !IH) { finish(false, "empty-frame"); return; }
    canvas.width = IW; canvas.height = IH; // 1:1 with the captured device pixels
    const g = canvas.getContext("2d");
    if (!g) { finish(false, "no-2d-context"); return; }
    const W = window.innerWidth || IW, H = window.innerHeight || IH;
    const sx = IW / W, sy = IH / H; // CSS px -> captured device px
    const pieces = buildPieces(W, H, rng(q.get("seed")));
    const total = timelineMs(pieces);
    const freeze = q.has("freeze") ? Math.min(1, Math.max(0, Number(q.get("freeze")) || 0)) : null;
    window.__hmdReveal.pieces = pieces; window.__hmdReveal.total = total; window.__hmdReveal.scale = [sx, sy];
    Object.assign(state, { phase: "assembling", pieces: pieces.length, width: IW, height: IH, stats: frameStats(img), totalMs: Math.round(total) });

    const R = JIGSAW.radius;
    const hexPath = (ctx, r) => {
      ctx.beginPath();
      for (let k = 0; k < 6; k++) { const a = Math.PI / 6 + (k * Math.PI) / 3; const px = r * Math.cos(a) * sx, py = r * Math.sin(a) * sy; if (k) ctx.lineTo(px, py); else ctx.moveTo(px, py); }
      ctx.closePath();
    };
    // The slice of the real frame under one piece (its bounding box, clipped to the hexagon).
    const drawPiece = (ctx, pc, st) => {
      const cx = pc.x * sx, cy = pc.y * sy;
      ctx.save();
      ctx.globalAlpha = st.alpha;
      ctx.translate(cx + st.ox * sx, cy + st.oy * sy);
      ctx.rotate(st.rot); ctx.scale(st.scale, st.scale);
      hexPath(ctx, R + JIGSAW.overlap); ctx.clip();
      // a landed piece is drawn untransformed at integer device pixels: its slice is the exact 1:1 source, no resampling
      if (st.landed) ctx.setTransform(1, 0, 0, 1, 0, 0); // the clip stays; both canvases use the identity base transform
      const bw = Math.ceil((Math.sqrt(3) * R + 4) * sx), bh = Math.ceil((2 * R + 4) * sy);
      const bx = Math.floor(cx - bw / 2), by = Math.floor(cy - bh / 2);
      const ix = Math.max(0, bx), iy = Math.max(0, by), iw = Math.min(IW, bx + bw) - ix, ih = Math.min(IH, by + bh) - iy;
      if (iw > 0 && ih > 0) { if (st.landed) ctx.drawImage(img, ix, iy, iw, ih, ix, iy, iw, ih); else ctx.drawImage(img, ix, iy, iw, ih, ix - cx, iy - cy, iw, ih); }
      ctx.restore();
    };
    const drawGlint = (ctx, pc, glint) => {
      ctx.save();
      ctx.translate(pc.x * sx, pc.y * sy);
      hexPath(ctx, R - 0.6);
      ctx.lineJoin = "round";
      ctx.globalAlpha = 0.32 * glint; ctx.strokeStyle = JIGSAW.glint; ctx.lineWidth = 4.5 * sx; ctx.stroke();
      ctx.globalAlpha = 0.9 * glint; ctx.lineWidth = 1.4 * sx; ctx.stroke();
      ctx.restore();
    };

    // Landed pieces whose glint is over are baked once into `base` (static), so a frame only redraws what moves.
    const base = document.createElement("canvas"); base.width = IW; base.height = IH;
    const bg = base.getContext("2d");
    const baked = new Uint8Array(pieces.length);
    let t0 = 0;
    const frame = (now) => {
      if (finished) return;
      try {
        if (!t0) t0 = now;
        const t = freeze != null ? freeze * total : now - t0;
        g.setTransform(1, 0, 0, 1, 0, 0);
        g.clearRect(0, 0, IW, IH);
        g.drawImage(base, 0, 0);
        let landed = 0;
        const flying = [], glints = [];
        pieces.forEach((pc, i) => {
          if (baked[i]) { landed++; return; }
          const st = pieceState(pc, t);
          if (!st.started) return;
          if (st.landed) {
            landed++;
            if (st.glint > 0) { drawPiece(g, pc, st); glints.push([pc, st.glint]); } else { drawPiece(bg, pc, st); drawPiece(g, pc, st); baked[i] = 1; }
          } else flying.push([pc, st]);
        });
        // flying pieces above the landed ones, the furthest-away (least progressed) at the bottom
        flying.sort((a, b) => a[1].p - b[1].p);
        for (const [pc, st] of flying) drawPiece(g, pc, st);
        for (const [pc, k] of glints) drawGlint(g, pc, k);
        state.landed = landed;
        if (freeze != null) { state.phase = "frozen"; state.frozenAt = t; return; }
        if (t < total) { requestAnimationFrame(frame); return; }
        // assembled: show the untouched 1:1 frame, let it present, then hand over to the real window
        g.clearRect(0, 0, IW, IH); g.drawImage(img, 0, 0);
        state.phase = "assembled";
        requestAnimationFrame(() => requestAnimationFrame(() => finish(true, "assembled")));
      } catch { finish(false, "draw-error"); }
    };
    requestAnimationFrame(frame);
  })().catch(() => finish(false, "load-error"));
}

if (typeof document !== "undefined" && document.getElementById("jigsaw")) startReveal();
