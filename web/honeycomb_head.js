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
// Rendering: one VAO per polyhedron type, one drawArraysInstanced per type = 3 draw calls for up to 80,000 cells.
// Everything draws inside the single host canvas (no extra OS surfaces, no compositor-layer CSS hints).
//
// Owns: the 3D head (mold check, cell fill, shaders, frame loop) and the backdrop that switches between off, 2D and 3D.
// Does NOT own: the head shape (baked mold), the voice level (voice_level.js), the choice of mode and colours (app.js, Settings).
// Data flow: mold file -> validateMoldData -> fillSolidInterior -> GPU buffers -> draw. State and audio level arrive per event.
// Partners: honeycomb_geometry.js (cell meshes), app.js (state, level, colours), v2_options_panel.js (options and preview).
// Rules: GPU-00 (one host canvas), GPU-09, AUD-06 (the level is measured, never invented), SET-01.
import { buildAllHoneycombMeshes, HONEYCOMB_PERIOD_FACTOR } from "./honeycomb_geometry.js";

// ==== Names, limits and asset addresses ====
export const HEAD_STATES = Object.freeze(["idle", "listening", "reading", "thinking", "working", "speaking", "waiting"]);
export const HEAD_QUALITY = Object.freeze({ low: 24000, medium: 95000, high: 360000 });
export const MOLD_FORMAT = "HMDHC1";
export const MAX_MOLD_CELLS = 360000;
// < 1 shrinks every polyhedron about its own centre, leaving a ~1 mm floating gap between neighbours.
export const DEFAULT_CELL_SCALE = 0.88;
// Phase 5C breathing gap wave: each piece's local scale flows between tight (~0.5 mm gap) and open (~2.5 mm gap).
export const BREATHING_SCALE_TIGHT = 0.94;
export const BREATHING_SCALE_OPEN = 0.72;
export const BREATHING_FLOAT = 0.0018; // outward float on the wave crest, mold metres
export const DEFAULT_GLOW_INTENSITY = 0.85;
export const MAX_GLOW_INTENSITY = 1.5;
// Phase 5B chat backdrop modes: off = nothing mounted, 2d = static pre-rendered image, 3d = live WebGL2.
export const AI_HEAD_MODES = Object.freeze(["off", "2d", "3d"]);
export const AI_HEAD_DEFAULT_PALETTE = "obsidianGold";
export const AI_HEAD_DEFAULT_MATERIAL = "brushedMetal";
export const AI_HEAD_CUSTOM_PALETTE = "custom"; // user-picked dot / glow colours on the default titanium body
// Live 3D shape material presets: [specStrength, specPower, transmit (0=solid, >0 lets internal glow through shapes), matteMix]
export const HEAD_MATERIALS = Object.freeze({
  brushedMetal: Object.freeze({ label: "Brushed Metal", params: Object.freeze([0.72, 56.0, 0.0, 0.0]) }),
  glossy:       Object.freeze({ label: "Glossy",        params: Object.freeze([1.28, 112.0, 0.04, 0.0]) }),
  matte:        Object.freeze({ label: "Matte",         params: Object.freeze([0.12, 14.0, 0.0, 0.68]) }),
  frostedGlass: Object.freeze({ label: "Frosted Glass (Diffused)", params: Object.freeze([0.62, 34.0, 0.56, 0.18]) }),
  clearGlass:   Object.freeze({ label: "Clear Glass",   params: Object.freeze([1.42, 144.0, 0.84, 0.0]) }),
});
export const AI_HEAD_MATERIALS = Object.freeze(Object.keys(HEAD_MATERIALS));
export const AI_HEAD_MOLD_URL = "assets/human_head_cells.json";
export const AI_HEAD_EXPRS_URL = "assets/human_head_exprs.bin";
export const AI_HEAD_IMAGE_URL = "assets/human_head_2d.png";
export const AI_HEAD_2D_EXPRESSIONS = Object.freeze(["neutral", "talk_1", "talk_2", "talk_3", "blink", "wink", "smile", "lipbite", "look_left", "look_right"]);
export const AI_HEAD_EXPR_CHANNELS = 6; // 0 talkOpen, 1 talkRound, 2 blink, 3 wink, 4 smile, 5 lipBite
const EXPR_TEX_WIDTH = 1024;

// ==== Colours — palettes, model colour and which 2D picture matches ====
export const hexToRgb = (hex) => { // "#rrggbb" -> [r, g, b] 0..1, or null
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || "").trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
};

const TITANIUM = [0.065, 0.07, 0.08];
const rgbOf = (hex) => {
  const n = parseInt(hex.slice(1), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
};
const palette = (p) => Object.freeze({
  ...p,
  primaryRgb: Object.freeze(rgbOf(p.primary)),
  secondaryRgb: Object.freeze(rgbOf(p.secondary)),
  dotRgb: Object.freeze(rgbOf(p.dot)),
  glowRgb: Object.freeze(rgbOf(p.glow)),
});

// base = body colour, accent = activity glow, rim = edge light (linear-ish RGB 0..1);
// primary = big shape (truncated cuboctahedron), secondary = medium shape (truncated octahedron),
// dot = centre-cube colour, glow = gap glow colour, image = matching pre-rendered 2D head.
export const HEAD_PALETTES = Object.freeze({
  obsidianGold: palette({ label: "Amber Gold", base: [0.06, 0.055, 0.07], accent: [1.0, 0.72, 0.18], rim: [0.95, 0.78, 0.4], primary: "#26252c", secondary: "#3b3532", dot: "#ffb82e", glow: "#ff8f1a", image: "assets/human_head_2d_gold.png" }),
  electricCyan: palette({ label: "Electric Cyan", base: TITANIUM, accent: [0.14, 0.88, 1.0], rim: [0.62, 0.9, 1.0], primary: "#242830", secondary: "#303b46", dot: "#24e0ff", glow: "#0f9eff", image: "assets/human_head_2d_cyan.png" }),
  queenRuby: palette({ label: "Queen Ruby", base: TITANIUM, accent: [1.0, 0.16, 0.34], rim: [1.0, 0.6, 0.66], primary: "#26242a", secondary: "#3c2b32", dot: "#ff2957", glow: "#f21438", image: "assets/human_head_2d_crimson.png" }),
  emeraldPulse: palette({ label: "Emerald Pulse", base: TITANIUM, accent: [0.12, 0.96, 0.52], rim: [0.6, 1.0, 0.78], primary: "#24292b", secondary: "#2d3d37", dot: "#1ff585", glow: "#0acc5c", image: "assets/human_head_2d_emerald.png" }),
  warmGold: palette({ label: "Warm Gold", base: [0.42, 0.27, 0.08], accent: [1.0, 0.82, 0.38], rim: [1.0, 0.9, 0.62], primary: "#6b4514", secondary: "#8c6526", dot: "#ffd161", glow: "#ffb347", image: "assets/human_head_2d_gold.png" }),
  frostWhite: palette({ label: "Frost White", base: [0.78, 0.82, 0.88], accent: [0.62, 0.84, 1.0], rim: [1.0, 1.0, 1.0], primary: "#c7d1e0", secondary: "#dce4f0", dot: "#e6f4ff", glow: "#9ed6ff", image: "assets/human_head_2d_cyan.png" }),
  modelSync: palette({ label: "Model Sync", base: [0.1, 0.1, 0.12], accent: [0.55, 0.65, 1.0], rim: [0.85, 0.88, 1.0], primary: "#282a34", secondary: "#3a3f54", dot: "#8ca6ff", glow: "#6b7fff", image: "assets/human_head_2d_cyan.png", followsPool: true }),
});
/**
 * v2.2.2 "Model Sync" palette: derives body / accent / rim / dot / glow from the active model's provider color, so the
 * head follows whichever model is talking. No (or an invalid) color falls back cleanly to the default Amber Gold.
 */
export function modelSyncPalette(hex) {
  const c = hexToRgb(hex);
  const dflt = HEAD_PALETTES[AI_HEAD_DEFAULT_PALETTE];
  if (!c) return dflt;
  const peak = Math.max(c[0], c[1], c[2], 1e-3);
  const accent = c.map((v) => Math.min(1, v / peak)); // full-brightness hue of the provider color
  const lerp = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);
  const toHex = (rgb) => `#${rgb.map((v) => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, "0")).join("")}`;
  const glow = lerp(c, accent, 0.5);
  return Object.freeze({
    label: "Model Sync", modelColor: toHex(c),
    base: Object.freeze(lerp(TITANIUM, c, 0.1)), accent: Object.freeze(accent), rim: Object.freeze(lerp(accent, [1, 1, 1], 0.55)),
    primaryRgb: Object.freeze(lerp([0.15, 0.15, 0.17], c, 0.12)), secondaryRgb: Object.freeze(lerp([0.21, 0.21, 0.24], c, 0.22)),
    dotRgb: Object.freeze(lerp(accent, [1, 1, 1], 0.15)), glowRgb: Object.freeze(glow),
    image: headImageFor(null, toHex(glow)), followsPool: true,
  });
}
/** The four signature presets that each have their own Cycles render. */
export const AI_HEAD_SIGNATURE_PRESETS = Object.freeze(["obsidianGold", "electricCyan", "queenRuby", "emeraldPulse"]);

/** Store / Options glow percentage (0..100, default 80) -> shader intensity (0..1.5, default 0.85). */
export function glowPercentToIntensity(pct) {
  const p = Number(pct);
  if (!Number.isFinite(p)) return DEFAULT_GLOW_INTENSITY;
  const c = Math.max(0, Math.min(100, p));
  return c <= 80 ? (c / 80) * DEFAULT_GLOW_INTENSITY : DEFAULT_GLOW_INTENSITY + ((c - 80) / 20) * (MAX_GLOW_INTENSITY - DEFAULT_GLOW_INTENSITY);
}

/** Matching 2D render for a preset; "custom" (or unknown) picks the signature render whose glow is nearest. */
export function headImageFor(paletteName, glowColor = null) {
  const pal = HEAD_PALETTES[paletteName];
  if (pal) return pal.image;
  const rgb = hexToRgb(glowColor);
  if (!rgb) return HEAD_PALETTES[AI_HEAD_DEFAULT_PALETTE].image;
  let best = AI_HEAD_DEFAULT_PALETTE;
  let bestD = Infinity;
  for (const k of AI_HEAD_SIGNATURE_PRESETS) {
    const g = HEAD_PALETTES[k].glowRgb;
    const dd = (g[0] - rgb[0]) ** 2 + (g[1] - rgb[1]) ** 2 + (g[2] - rgb[2]) ** 2;
    if (dd < bestD) {
      bestD = dd;
      best = k;
    }
  }
  return HEAD_PALETTES[best].image;
}

/** Animated 2D WebP frame URL for a preset + expression ("neutral", "talk_1", "wink", "smile", "lipbite", etc.). */
export function headExpressionUrl(paletteName, expr = "neutral", glowColor = null) {
  const img = headImageFor(paletteName, glowColor);
  const m = /human_head_2d_(gold|cyan|crimson|emerald)\.png$/.exec(img);
  const tone = m ? m[1] : "gold";
  const ex = AI_HEAD_2D_EXPRESSIONS.includes(expr) ? expr : "neutral";
  return `assets/head_2d/${tone}/${ex}.webp`;
}

// ==== Face movement data — how far each front cell moves per expression ====
/**
 * Parse HMDEX1 binary 3D expression delta buffer into a GPU-ready RGBA8 texture (width = 1024).
 * Never throws; returns { frontCount, maxDisp, texWidth, texHeight, data } or null.
 */
export function parseExpressionDeltas(buffer) {
  try {
    const bytes = buffer instanceof Uint8Array ? buffer : (buffer instanceof ArrayBuffer ? new Uint8Array(buffer) : (ArrayBuffer.isView(buffer) ? new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength) : null));
    if (!bytes || bytes.byteLength < 16) return null;
    if (bytes[0] !== 72 || bytes[1] !== 77 || bytes[2] !== 68 || bytes[3] !== 69 || bytes[4] !== 88 || bytes[5] !== 49)
      return null; // "HMDEX1"
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const frontCount = dv.getUint32(8, true);
    const maxDisp = dv.getFloat32(12, true);
    const needed = 16 + frontCount * AI_HEAD_EXPR_CHANNELS * 3;
    if (!frontCount || !Number.isFinite(maxDisp) || maxDisp <= 0 || bytes.byteLength < needed) return null;
    const slots = frontCount * AI_HEAD_EXPR_CHANNELS;
    const texWidth = EXPR_TEX_WIDTH;
    const texHeight = Math.max(1, Math.ceil(slots / texWidth));
    const data = new Uint8Array(texWidth * texHeight * 4);
    data.fill(128); // 128 = 0.0 displacement
    let src = 16;
    for (let s = 0; s < slots; s++) {
      // signed int8 [-127..127] -> uint8 [1..255] with 128 = 0
      const qx = bytes[src] > 127 ? bytes[src] - 256 : bytes[src];
      const qy = bytes[src + 1] > 127 ? bytes[src + 1] - 256 : bytes[src + 1];
      const qz = bytes[src + 2] > 127 ? bytes[src + 2] - 256 : bytes[src + 2];
      const dst = s * 4;
      data[dst] = Math.max(1, Math.min(255, qx + 128));
      data[dst + 1] = Math.max(1, Math.min(255, qy + 128));
      data[dst + 2] = Math.max(1, Math.min(255, qz + 128));
      data[dst + 3] = 255;
      src += 3;
    }
    return { frontCount, maxDisp, texWidth, texHeight, data };
  } catch {
    return null;
  }
}

const smoothBell = (u) => {
  const t = Math.max(0, Math.min(1, u));
  if (t < 0.22) {
    const a = t / 0.22;
    return a * a * (3 - 2 * a);
  }
  if (t > 0.72) {
    const a = (1 - t) / 0.28;
    return a * a * (3 - 2 * a);
  }
  return 1;
};

/**
 * Unified lip-sync + alive idle animation director shared by BOTH Lightweight 2D and Full 3D modes.
 * Drives live speech visemes (voice mode + incoming Queen/bee replies), natural eye blinks, and playful idle
 * expressions (wink, smile, lip-bite, looking left/right). Deterministic when given a custom `rand`.
 */
// ==== Mood — one state from voice, reading and work, then smooth motion ====
/**
 * v2.4 Wave C3: the AI Head state for the open thread (pure; app.js feeds it live inputs every tick).
 * Priority: speaking > listening > waiting (plan approval / question card / permission card / quota pause) >
 * reading (a bee or the Queen ran a tool call within `readingHoldMs`) > thinking (thread busy) > working (a bee runs) > idle.
 */
export function resolveHeadState({ voiceState = "", readAloudPhase = null, waiting = false, busy = false, beeWorking = false, lastToolAt = 0, now = Date.now(), readingHoldMs = 2500 } = {}) {
  if (voiceState === "speaking" || readAloudPhase === "speaking") return "speaking";
  if (voiceState === "listening") return "listening";
  if (waiting) return "waiting";
  const t = Number(lastToolAt) || 0;
  if (t > 0 && now - t >= 0 && now - t < readingHoldMs && (busy || beeWorking)) return "reading";
  if (busy) return "thinking";
  if (beeWorking) return "working";
  return "idle";
}
/** v2.4 Wave C3: tool-call pulse strength `msSince` the last tool event (quick flash, ~700 ms fade). */
export const TOOL_PULSE_MS = 700;
export function toolPulseLevel(msSince) {
  const ms = Number(msSince);
  if (!Number.isFinite(ms) || ms < 0 || ms >= TOOL_PULSE_MS) return 0;
  return ms < 60 ? ms / 60 : Math.pow(1 - (ms - 60) / (TOOL_PULSE_MS - 60), 2);
}

export function createHeadAnimator({ rand = Math.random } = {}) {
  const IDLE_POOL = ["smile", "wink", "lipbite", "look_left", "look_right"];
  const s = {
    lastNow: 0, lastAudioAt: -1e12,
    nextBlink: 0, blinkStart: -1, blinkDur: 165, doubleBlink: false,
    nextIdle: 0, idleType: null, idleStart: -1, idleDur: 0, lastIdle: null,
    talkOpen: 0, talkRound: 0, blink: 0, wink: 0, smile: 0, lipBite: 0, lookYaw: 0, lookPitch: 0,
  };
  const r = () => {
    const v = Number(rand());
    return Number.isFinite(v) ? Math.max(0, Math.min(0.9999, v)) : 0.5;
  };
  const lerp = (a, b, k) => a + (b - a) * k;
  const smooth = (rate, dt) => 1 - Math.exp(-rate * dt);

  return {
    step(nowMs, { state = "idle", audio = 0, speakingBurst = false } = {}) {
      const now = Number(nowMs) || 0;
      const dt = s.lastNow > 0 ? Math.max(0.008, Math.min(0.25, (now - s.lastNow) * 0.001)) : 0.0167;
      s.lastNow = now;
      const t = now * 0.001;
      const isSpeaking = state === "speaking" || speakingBurst;

      // 1. Natural blinking (every 2.4 - 4.6 s, with occasional double-blink)
      if (!s.nextBlink) s.nextBlink = now + 1600 + r() * 1800;
      if (s.blinkStart < 0 && now >= s.nextBlink) {
        s.blinkStart = now;
        s.blinkDur = 155 + r() * 40;
        s.doubleBlink = r() < 0.18;
      }
      let blinkTarget = 0;
      if (s.blinkStart >= 0) {
        const u = (now - s.blinkStart) / s.blinkDur;
        if (u >= 1) {
          s.blinkStart = -1;
          s.nextBlink = s.doubleBlink ? now + 110 : now + 2400 + r() * 2200;
          s.doubleBlink = false;
        } else {
          blinkTarget = Math.sin(u * Math.PI);
        }
      }

      // 2. Idle personality beats: smile, wink, lip-bite, look around (paused cleanly during speech/working)
      if (!s.nextIdle) s.nextIdle = now + 1800 + r() * 1600;
      if (isSpeaking || state === "working") {
        s.idleType = null;
        s.idleStart = -1;
        s.nextIdle = Math.max(s.nextIdle, now + 2400 + r() * 2200);
      } else if (!s.idleType && now >= s.nextIdle) {
        const choices = IDLE_POOL.filter((x) => x !== s.lastIdle);
        const pick = choices[Math.floor(r() * choices.length)] || "smile";
        s.idleType = pick;
        s.lastIdle = pick;
        s.idleStart = now;
        s.idleDur = pick === "wink" ? 1350 : pick === "lipbite" ? 1750 : pick === "smile" ? 2350 : 2100;
      }
      let idleW = 0;
      if (s.idleType && s.idleStart >= 0) {
        const u = (now - s.idleStart) / Math.max(1, s.idleDur);
        if (u >= 1) {
          s.idleType = null;
          s.idleStart = -1;
          s.nextIdle = now + 3200 + r() * 2800;
        } else {
          idleW = smoothBell(u);
        }
      }

      // 3. Soft, subtle, fluid lip-sync cadence (calm natural human speech — never wide/choppy jaw flapping)
      let openTarget = 0;
      let roundTarget = 0;
      let nodYaw = 0;
      let nodPitch = 0;
      const level = Number.isFinite(Number(audio)) ? Math.max(0, Math.min(1, Number(audio))) : 0;
      if (state === "speaking" && level > 0.02) s.lastAudioAt = now;
      // v2.4 Wave C3: real output audio drives the mouth (it closes in pauses); the synthetic cadence is only used for a
      // text-arrival burst or a voice whose level could not be measured at all during this speech stretch.
      const realAudio = state === "speaking" && now - s.lastAudioAt < 1500;
      if (isSpeaking) {
        const syll = 0.46 + 0.32 * Math.sin(t * 6.2) + 0.16 * Math.sin(t * 10.1 + 1.1) + 0.10 * Math.sin(t * 3.8 + 2.2);
        const roundWave = 0.5 + 0.45 * Math.sin(t * 4.1 + 0.7) * Math.cos(t * 2.3);
        if (realAudio) {
          openTarget = Math.max(0, Math.min(0.88, level * (0.72 + 0.28 * syll)));
          roundTarget = Math.max(0, Math.min(0.76, roundWave * (openTarget > 0.16 ? 0.85 : 0.1) * level));
        } else {
          // Smooth rolling syllables (~2.4-3.6 Hz) with soft breath pauses
          const amp = 0.62;
          const pauseGate = 0.5 + 0.5 * Math.tanh((Math.sin(t * 1.65 + 0.4) + 0.45) * 3.0);
          openTarget = Math.max(0, Math.min(0.88, syll * amp * pauseGate));
          roundTarget = Math.max(0, Math.min(0.76, roundWave * (openTarget > 0.16 ? 0.85 : 0.1) * amp * pauseGate));
        }
        // Keep head/camera rock-steady while speaking (no distracting bobbing or tilting)
        nodPitch = 0;
        nodYaw = 0;
      }

      const winkTarget = s.idleType === "wink" ? idleW : 0;
      const smileTarget = s.idleType === "smile" ? idleW : (isSpeaking ? 0.15 : 0);
      const lipBiteTarget = s.idleType === "lipbite" ? idleW : 0;
      const lookYawTarget = s.idleType === "look_left" ? -0.32 * idleW : s.idleType === "look_right" ? 0.32 * idleW : nodYaw;
      const lookPitchTarget = (s.idleType === "look_left" || s.idleType === "look_right") ? 0.045 * idleW : nodPitch;
      if (winkTarget > 0.2) blinkTarget = 0; // never fight a wink with a double-eye blink

      // Frame-rate-independent silky easing (identical smooth cadence at 60 FPS in 3D and ~7 Hz in 2D!)
      s.talkOpen = lerp(s.talkOpen, openTarget, smooth(isSpeaking ? 12.0 : 9.0, dt));
      s.talkRound = lerp(s.talkRound, roundTarget, smooth(isSpeaking ? 10.5 : 9.0, dt));
      s.blink = blinkTarget; // blinks are already curved and quick
      s.wink = lerp(s.wink, winkTarget, smooth(14.0, dt));
      s.smile = lerp(s.smile, smileTarget, smooth(9.0, dt));
      s.lipBite = lerp(s.lipBite, lipBiteTarget, smooth(10.5, dt));
      s.lookYaw = lerp(s.lookYaw, lookYawTarget, smooth(6.5, dt));
      s.lookPitch = lerp(s.lookPitch, lookPitchTarget, smooth(6.5, dt));

      // Select crisp 2D frame from the exact same calm speech cadence
      let frame = "neutral";
      if (isSpeaking) {
        if (s.talkRound > 0.28 && s.talkOpen > 0.22) frame = "talk_3";
        else if (s.talkOpen > 0.36) frame = "talk_2";
        else if (s.talkOpen > 0.14) frame = "talk_1";
        else if (s.blink > 0.55) frame = "blink";
      } else if (s.wink > 0.38) {
        frame = "wink";
      } else if (s.smile > 0.38) {
        frame = "smile";
      } else if (s.lipBite > 0.38) {
        frame = "lipbite";
      } else if (s.idleType === "look_left" && idleW > 0.38) {
        frame = "look_left";
      } else if (s.idleType === "look_right" && idleW > 0.38) {
        frame = "look_right";
      } else if (s.blink > 0.55) {
        frame = "blink";
      }

      return {
        talkOpen: s.talkOpen, talkRound: s.talkRound, blink: s.blink, wink: s.wink, smile: s.smile, lipBite: s.lipBite,
        lookYaw: s.lookYaw, lookPitch: s.lookPitch, frame, speaking: isSpeaking,
      };
    },
  };
}

const STATE_INDEX = Object.freeze(Object.fromEntries(HEAD_STATES.map((s, i) => [s, i])));
const FLOATS_PER_INSTANCE = 8;

// ==== Mold — check the baked file, then fill the inside with cells ====
const finite = (v) => typeof v === "number" && Number.isFinite(v);

/**
 * Validate + normalise a baked mold. Never throws.
 * Returns { ok, error?, dropped, mold: { edgeLen, period, cells } | null }.
 */
export function validateMoldData(data) {
  try {
    if (!data || typeof data !== "object")
      return { ok: false, error: "mold must be an object", dropped: 0, mold: null };
    if (data.format !== MOLD_FORMAT)
      return { ok: false, error: `format must be ${MOLD_FORMAT}`, dropped: 0, mold: null };
    const edgeLen = Number(data.edgeLen);
    if (!finite(edgeLen) || edgeLen <= 0) return { ok: false, error: "edgeLen must be > 0", dropped: 0, mold: null };
    if (!Array.isArray(data.cells)) return { ok: false, error: "cells must be an array", dropped: 0, mold: null };
    const cells = [];
    let dropped = 0;
    for (const c of data.cells) {
      if (cells.length >= MAX_MOLD_CELLS) {
        dropped++;
        continue;
      }
      if (!c || typeof c !== "object") {
        dropped++;
        continue;
      }
      const t = Number(c.t);
      const x = Number(c.x);
      const y = Number(c.y);
      const z = Number(c.z);
      if (!(t === 0 || t === 1 || t === 2) || !finite(x) || !finite(y) || !finite(z)) {
        dropped++;
        continue;
      }
      const r = c.r == null ? 0 : Number(c.r);
      if (!(r === 0 || r === 1 || r === 2 || r === 3)) {
        dropped++;
        continue;
      }
      let nx = Number(c.nx ?? 0);
      let ny = Number(c.ny ?? 0);
      let nz = Number(c.nz ?? 1);
      if (!finite(nx) || !finite(ny) || !finite(nz)) {
        dropped++;
        continue;
      }
      const nl = Math.hypot(nx, ny, nz);
      if (nl > 1e-9) {
        nx /= nl;
        ny /= nl;
        nz /= nl;
      } else {
        nx = 0;
        ny = 0;
        nz = 1;
      }
      const d = c.d == null ? 0 : Number(c.d);
      if (!finite(d)) {
        dropped++;
        continue;
      }
      cells.push({ t, x, y, z, r, nx, ny, nz, d: Math.max(0, d) });
    }
    const period = HONEYCOMB_PERIOD_FACTOR * edgeLen;
    return { ok: true, dropped, mold: { edgeLen, period, cells } };
  } catch (err) {
    return { ok: false, error: String(err && err.message || err), dropped: 0, mold: null };
  }
}

/**
 * Watertight 3D solid interior fill on the exact cantitruncated cubic honeycomb half-period lattice.
 * Takes a validated baked head mold whose outer shell cells (d <= 0.0045) enclose a 3D volume, and generates
 * the missing interior truncated cuboctahedra (t=0), truncated octahedra (t=1), and 45-degree cubes (t=2)
 * filling the entire interior volume solid (zero hollow cavity behind the outer shell).
 * Preserves indices 0..mold.cells.length-1 untouched so HMDEX1 expression deltas stay 1:1 aligned.
 */
export function fillSolidInterior(mold, { maxInterior = 280000 } = {}) {
  if (!mold || !Array.isArray(mold.cells) || mold.cells.length < 200 || !(mold.period > 0)) return [];
  const h = mold.period / 2;
  const shell = [];
  let mnX = 1e9;
  let mxX = -1e9;
  let mnY = 1e9;
  let mxY = -1e9;
  let mnZ = 1e9;
  let mxZ = -1e9;
  for (let i = 0; i < mold.cells.length; i++) {
    const c = mold.cells[i];
    if (c.d <= 0.0045) {
      const ix = Math.round(c.x / h);
      const iy = Math.round(c.y / h);
      const iz = Math.round(c.z / h);
      shell.push(ix, iy, iz);
      if (ix < mnX) mnX = ix;
      if (ix > mxX) mxX = ix;
      if (iy < mnY) mnY = iy;
      if (iy > mxY) mxY = iy;
      if (iz < mnZ) mnZ = iz;
      if (iz > mxZ) mxZ = iz;
    }
  }
  if (shell.length < 600) return [];
  const sx = mxX - mnX + 5;
  const sy = mxY - mnY + 5;
  const sz = mxZ - mnZ + 5;
  if (sx <= 4 || sy <= 4 || sz <= 4 || sx * sy * sz > 4000000) return [];
  const ox = mnX - 2;
  const oy = mnY - 2;
  const oz = mnZ - 2;
  const strideY = sz;
  const strideX = sy * sz;
  const idxOf = (x, y, z) => (x - ox) * strideX + (y - oy) * strideY + (z - oz);

  const grid = new Uint8Array(sx * sy * sz); // 0=inside candidate, 1=shell barrier, 2=outside
  const occ = new Uint8Array(sx * sy * sz);
  for (let i = 0; i < mold.cells.length; i++) {
    const c = mold.cells[i];
    const ix = Math.round(c.x / h);
    const iy = Math.round(c.y / h);
    const iz = Math.round(c.z / h);
    if (ix >= ox && ix < ox + sx && iy >= oy && iy < oy + sy && iz >= oz && iz < oz + sz) occ[idxOf(ix, iy, iz)] = 1;
  }
  // Dilate shell by 1 half-step to seal non-lattice (p===1) sublattice gaps so flood-fill is watertight
  for (let i = 0; i < shell.length; i += 3) {
    const ix = shell[i];
    const iy = shell[i + 1];
    const iz = shell[i + 2];
    const base = idxOf(ix, iy, iz);
    for (let dx = -1; dx <= 1; dx++) {
      const bx = base + dx * strideX;
      for (let dy = -1; dy <= 1; dy++) {
        const by = bx + dy * strideY;
        grid[by - 1] = 1;
        grid[by] = 1;
        grid[by + 1] = 1;
      }
    }
  }
  // Seal the open neck base (bottom 3 half-step slices) inside the neck bounding rectangle
  for (let y = mnY; y <= mnY + 2; y++) {
    let nMnX = 1e9;
    let nMxX = -1e9;
    let nMnZ = 1e9;
    let nMxZ = -1e9;
    for (let i = 0; i < shell.length; i += 3) {
      if (shell[i + 1] === y) {
        const ix = shell[i];
        const iz = shell[i + 2];
        if (ix < nMnX) nMnX = ix;
        if (ix > nMxX) nMxX = ix;
        if (iz < nMnZ) nMnZ = iz;
        if (iz > nMxZ) nMxZ = iz;
      }
    }
    if (nMnX < nMxX && nMnZ < nMxZ) {
      for (let x = nMnX; x <= nMxX; x++) for (let z = nMnZ; z <= nMxZ; z++) grid[idxOf(x, y, z)] = 1;
    }
  }
  // BFS flood-fill from outside corner (0,0,0)
  const q = new Int32Array(sx * sy * sz);
  let qh = 0;
  let qt = 0;
  grid[0] = 2;
  q[qt++] = 0;
  while (qh < qt) {
    const cur = q[qh++];
    const z = cur % sz;
    const rem = (cur - z) / sz;
    const y = rem % sy;
    const x = (rem - y) / sy;
    if (x > 0 && grid[cur - strideX] === 0) {
      grid[cur - strideX] = 2;
      q[qt++] = cur - strideX;
    }
    if (x + 1 < sx && grid[cur + strideX] === 0) {
      grid[cur + strideX] = 2;
      q[qt++] = cur + strideX;
    }
    if (y > 0 && grid[cur - strideY] === 0) {
      grid[cur - strideY] = 2;
      q[qt++] = cur - strideY;
    }
    if (y + 1 < sy && grid[cur + strideY] === 0) {
      grid[cur + strideY] = 2;
      q[qt++] = cur + strideY;
    }
    if (z > 0 && grid[cur - 1] === 0) {
      grid[cur - 1] = 2;
      q[qt++] = cur - 1;
    }
    if (z + 1 < sz && grid[cur + 1] === 0) {
      grid[cur + 1] = 2;
      q[qt++] = cur + 1;
    }
  }
  // Multi-source BFS inward from shell (grid===1) to compute exact solid depth-from-surface for every interior cell
  const depth = new Uint16Array(sx * sy * sz);
  qh = 0;
  qt = 0;
  for (let i = 0; i < grid.length; i++) {
    if (grid[i] === 1) {
      depth[i] = 1;
      q[qt++] = i;
    }
  }
  while (qh < qt) {
    const cur = q[qh++];
    const nd = depth[cur] + 1;
    const z = cur % sz;
    const rem = (cur - z) / sz;
    const y = rem % sy;
    const x = (rem - y) / sy;
    if (x > 0 && grid[cur - strideX] === 0 && depth[cur - strideX] === 0) {
      depth[cur - strideX] = nd;
      q[qt++] = cur - strideX;
    }
    if (x + 1 < sx && grid[cur + strideX] === 0 && depth[cur + strideX] === 0) {
      depth[cur + strideX] = nd;
      q[qt++] = cur + strideX;
    }
    if (y > 0 && grid[cur - strideY] === 0 && depth[cur - strideY] === 0) {
      depth[cur - strideY] = nd;
      q[qt++] = cur - strideY;
    }
    if (y + 1 < sy && grid[cur + strideY] === 0 && depth[cur + strideY] === 0) {
      depth[cur + strideY] = nd;
      q[qt++] = cur + strideY;
    }
    if (z > 0 && grid[cur - 1] === 0 && depth[cur - 1] === 0) {
      depth[cur - 1] = nd;
      q[qt++] = cur - 1;
    }
    if (z + 1 < sz && grid[cur + 1] === 0 && depth[cur + 1] === 0) {
      depth[cur + 1] = nd;
      q[qt++] = cur + 1;
    }
  }

  const cx = (mnX + mxX) * 0.5 * h;
  const cy = (mnY + mxY) * 0.5 * h;
  const cz = (mnZ + mxZ) * 0.5 * h;
  const out = [];
  for (let x = 1; x < sx - 1; x++) {
    const ix = x + ox;
    const oxBit = Math.abs(ix) & 1;
    const px = ix * h;
    for (let y = 1; y < sy - 1; y++) {
      const iy = y + oy;
      const oyBit = Math.abs(iy) & 1;
      const py = iy * h;
      const rowBase = x * strideX + y * strideY;
      for (let z = 1; z < sz - 1; z++) {
        const id = rowBase + z;
        if (occ[id]) continue;
        const g = grid[id];
        if (g === 2) continue;
        const iz = z + oz;
        const ozBit = Math.abs(iz) & 1;
        const parity = oxBit + oyBit + ozBit;
        if (parity === 1) continue; // not a cantitruncated cubic honeycomb site
        let dStep = depth[id];
        if (g === 1) {
          // Include inner-border cells strictly touching interior and NOT touching outside
          const hasIn = grid[id - strideX] === 0 || grid[id + strideX] === 0 || grid[id - strideY] === 0 || grid[id + strideY] === 0 || grid[id - 1] === 0 || grid[id + 1] === 0;
          const hasOut = grid[id - strideX] === 2 || grid[id + strideX] === 2 || grid[id - strideY] === 2 || grid[id + strideY] === 2 || grid[id - 1] === 2 || grid[id + 1] === 2;
          if (!hasIn || hasOut) continue;
          dStep = 1;
        }
        const pz = iz * h;
        // Keep a tiny dark oral pocket right behind parted lips so mouth-glow lip-sync stays clean
        if (pz > 0.056 && Math.abs(px) < 0.022 && py > -0.062 && py < -0.049) {
          const mx = px / 0.021;
          const my = (py + 0.0558) / 0.0062;
          if (mx * mx + my * my < 1) continue;
        }
        const t = parity === 0 ? 0 : (parity === 3 ? 1 : 2);
        const r = t === 2 ? (oxBit === 0 ? 1 : (oyBit === 0 ? 2 : 3)) : 0;
        let nx = px - cx;
        let ny = py - cy;
        let nz = pz - cz;
        const nl = Math.hypot(nx, ny, nz) || 1;
        nx /= nl;
        ny /= nl;
        nz /= nl;
        out.push({ t, x: px, y: py, z: pz, r, nx, ny, nz, d: -(dStep * h), interior: true });
      }
    }
  }
  if (out.length > maxInterior) {
    // Nearest-surface-first so even a capped quality budget packs the thickest possible solid wall with zero holes
    out.sort((a, b) => b.d - a.d);
    out.length = maxInterior;
  }
  return out;
}

// ==== Shaders — head cells first, then light rays, bloom and the final mix ====
const VS = `#version 300 es
precision highp float;
layout(location=0) in vec3 aPos;
layout(location=1) in vec3 aNormal;
layout(location=2) in vec4 aInst;   // xyz centre, w rotation axis code
layout(location=3) in vec4 aSurf;   // xyz surface normal, w depth
layout(location=4) in float aCellIdx; // original mold index into uExprTex
uniform mat4 uViewProj;
uniform mat3 uModel;
uniform vec3 uCenter;
uniform float uScale;      // world units per mold unit
uniform float uCellScale;  // edgeLen * cellScale (< edgeLen leaves a floating gap between cells)
uniform float uEdgeLen;    // mold edge length (breathing wave scales pieces relative to it)
uniform float uDrift;      // max idle drift (mold units), kept well inside the floating gap
uniform float uTime;
uniform int uState;
uniform float uAudio;
uniform float uDepthMax;
uniform vec2 uWake;           // x = radial wake energy from head turn/speech (0..1), y = signed head yaw
uniform vec4 uYawTrail;       // lagged head yaw [now, -140ms, -280ms, -450ms] for neighbor-to-neighbor elastic tug
uniform vec4 uPitchTrail;     // lagged head pitch [now, -140ms, -280ms, -450ms]
uniform float uBreathingWave; // 0 = static gap, 1 = flowing water-wave gap & ripple motion
uniform sampler2D uExprTex;   // RGBA8 1024-wide texture: 6 facial expression delta slots per front cell
uniform float uExprCount;     // front head cell count (> 0 when human_head_exprs.bin is loaded)
uniform float uExprScale;     // max displacement in mold metres
uniform vec4 uExprA;          // x=talkOpen, y=talkRound, z=blink, w=wink
uniform vec2 uExprB;          // x=smile, y=lipBite
out vec3 vNormal;
out vec3 vSurfNormal;
out float vGlow;
out float vDepth;
out float vWave;
out float vEyeGlow;
out float vMouthGlow;
out float vInterior;
vec3 rot45(vec3 p, float code) {
  const float c = 0.70710678118654752;
  if (code > 2.5) return vec3(c * p.x - c * p.y, c * p.x + c * p.y, p.z);
  if (code > 1.5) return vec3(c * p.x + c * p.z, p.y, -c * p.x + c * p.z);
  if (code > 0.5) return vec3(p.x, c * p.y - c * p.z, c * p.y + c * p.z);
  return p;
}
float hash13(vec3 p) { return fract(sin(dot(p * 1000.0, vec3(12.9898, 78.233, 37.719))) * 43758.5453); }
vec3 fetchExpr(int base, int ch) {
  int slot = base + ch;
  vec3 raw = texelFetch(uExprTex, ivec2(slot & 1023, slot >> 10), 0).xyz;
  return ((raw * 255.0 - 128.0) / 127.0) * uExprScale;
}
float sampleTrail(vec4 tr, float lag) {
  float s = clamp(lag, 0.0, 1.0) * 3.0;
  if (s < 1.0) return mix(tr.x, tr.y, s);
  if (s < 2.0) return mix(tr.y, tr.z, s - 1.0);
  return mix(tr.z, tr.w, s - 2.0);
}
void main() {
  vec3 centre = aInst.xyz - uCenter;
  bool isInterior = aSurf.w < -1e-6;
  if (!isInterior && aCellIdx >= 0.0 && aCellIdx < uExprCount) {
    int eBase = int(aCellIdx + 0.5) * 6;
    vec3 eDisp = vec3(0.0);
    if (uExprA.x > 0.001) eDisp += uExprA.x * fetchExpr(eBase, 0);
    if (uExprA.y > 0.001) eDisp += uExprA.y * fetchExpr(eBase, 1);
    // Keep blink & wink vertex motion super soft & subtle (no collapsing eye socket / folding brow)
    if (uExprA.z > 0.001) eDisp += (uExprA.z * 0.28) * fetchExpr(eBase, 2);
    if (uExprA.w > 0.001) eDisp += (uExprA.w * 0.34) * fetchExpr(eBase, 3);
    if (uExprB.x > 0.001) eDisp += uExprB.x * fetchExpr(eBase, 4);
    if (uExprB.y > 0.001) eDisp += uExprB.y * fetchExpr(eBase, 5);
    centre += eDisp;
  }
  // Organic wide 3D dispersion for outer blown-apart back pieces (aSurf.w > 0.0045): dispersed deeply in X, Y AND Z
  // so they float as a true 3D atmospheric cloud behind the head (never a flat perpendicular plane).
  float halo = isInterior ? 0.0 : smoothstep(0.0045, 0.0115, aSurf.w);
  float rSeed = 0.0;
  float aSeed = 0.0;
  if (halo > 0.001) {
    rSeed = hash13(aInst.xyz + vec3(7.13, 3.71, 1.93));
    aSeed = hash13(aInst.xyz + vec3(2.41, 9.17, 5.29)) * 6.2831853;
    float zSeed = hash13(aInst.xyz + vec3(5.37, 1.49, 8.83));
    float spread = halo * (0.18 + 1.10 * rSeed * rSeed);
    centre.xy += centre.xy * spread + vec2(cos(aSeed), sin(aSeed)) * (0.042 * halo * rSeed);
    centre.z -= halo * (0.022 + 0.135 * zSeed);
  }
  // Fluid multi-directional water-waves rolling continuously across the head + floating back cloud
  const float waveSpeed = 1.65;
  float wave = 0.5 + 0.5 * sin(centre.y * 18.0 + centre.x * 11.0 - uTime * waveSpeed + 0.6 * sin(centre.x * 22.0 - uTime * 0.25));
  float crossWave = 0.5 + 0.5 * sin(centre.x * 15.0 - centre.y * 13.0 + uTime * 1.15 + 0.7 * cos(centre.y * 19.0 - uTime * 0.85));
  float rDist = length(centre.xy);
  // Outward travelling wake ripple radiating from the moving front head into the stationary floating back cloud
  float wakeEnv = exp(-rDist * 2.2) * uWake.x;
  float wakeWave = sin(rDist * 30.0 - uTime * 4.6 - uWake.y * centre.x * 12.0) * wakeEnv;
  float fluidWave = clamp(wave * 0.62 + crossWave * 0.38 + wakeWave * 0.35 * (0.35 + 0.65 * halo), 0.0, 1.0);
  float breathing = step(0.5, uBreathingWave);
  float pieceScale = mix(uCellScale, uEdgeLen * mix(${BREATHING_SCALE_TIGHT.toFixed(2)}, ${BREATHING_SCALE_OPEN.toFixed(2)}, fluidWave), breathing);
  // Bright eye-white region: widen honeycomb cracks right over both eyes so intense glow pops out cleanly,
  // dimming naturally behind her closed eyelids during blink (both eyes) and wink (left eyelid).
  float eyeGlow = 0.0;
  if (!isInterior && aInst.z > 0.048) {
    vec2 dL = vec2((aInst.x + 0.0313) / 0.0155, (aInst.y - 0.0158) / 0.0068);
    vec2 dR = vec2((aInst.x - 0.0313) / 0.0155, (aInst.y - 0.0158) / 0.0068);
    float sL = smoothstep(1.30, 0.05, dot(dL, dL));
    float sR = smoothstep(1.30, 0.05, dot(dR, dR));
    float pL = smoothstep(0.0040, 0.0018, length(aInst.xy - vec2(-0.0313, 0.0158)));
    float pR = smoothstep(0.0040, 0.0018, length(aInst.xy - vec2( 0.0313, 0.0158)));
    float blinkL = clamp(uExprA.z, 0.0, 1.0);
    float blinkR = clamp(max(uExprA.z, uExprA.w), 0.0, 1.0);
    // Smooth top-down eyelid curtain across the glowing eye slit (eyelid glides softly shut without caving the eye frame)
    float lidCutL = smoothstep(0.0218 - blinkL * 0.0135, 0.0185 - blinkL * 0.0135, aInst.y);
    float lidCutR = smoothstep(0.0218 - blinkR * 0.0135, 0.0185 - blinkR * 0.0135, aInst.y);
    float openL = lidCutL * clamp(1.0 - blinkL * 0.85, 0.08, 1.0);
    float openR = lidCutR * clamp(1.0 - blinkR * 0.85, 0.08, 1.0);
    float scleraMask = max(sL * openL, sR * openR);
    pieceScale *= (1.0 - 0.13 * scleraMask);
    eyeGlow = max(sL * openL * (1.0 - 0.65 * pL), sR * openR * (1.0 - 0.65 * pR));
  }
  float mouthGlow = 0.0;
  float talkAmt = clamp(max(uExprA.x, uExprA.y), 0.0, 1.0);
  if (!isInterior && aInst.z > 0.055 && talkAmt > 0.02) {
    vec2 dM = vec2(aInst.x / 0.024, (aInst.y + 0.0558) / 0.0095);
    mouthGlow = smoothstep(1.15, 0.08, dot(dM, dM)) * talkAmt;
  }
  // Gently taper far-flung outer halo fragments in size & brightness so the scatter dissolves seamlessly into space
  float outerRad = smoothstep(0.14, 0.42, length(centre.xy)) * halo;
  pieceScale *= (1.0 - 0.35 * outerRad);
  vec3 local = rot45(aPos, aInst.w) * pieceScale;
  vec3 n = rot45(aNormal, aInst.w);
  // Subtle liquid facet tilt as wave crests roll through each piece, so light shimmers across the shapes like water
  float tiltA = (fluidWave - 0.5) * 0.24 * breathing * (isInterior ? 0.35 : (1.0 + 0.8 * halo));
  float tiltB = (crossWave - 0.5) * 0.20 * breathing * (isInterior ? 0.35 : (1.0 + 0.8 * halo));
  float ca = cos(tiltA); float sa = sin(tiltA);
  float cb = cos(tiltB); float sb = sin(tiltB);
  local = vec3(local.x * ca + local.z * sa, local.y, -local.x * sa + local.z * ca);
  local = vec3(local.x, local.y * cb - local.z * sb, local.y * sb + local.z * cb);
  n = vec3(n.x * ca + n.z * sa, n.y, -n.x * sa + n.z * ca);
  n = vec3(n.x, n.y * cb - n.z * sb, n.y * sb + n.z * cb);
  float depthN = isInterior ? 0.0 : clamp(max(aSurf.w / max(uDepthMax, 1e-6), outerRad * 1.15), 0.0, 1.0);
  float h = centre.y * 3.0;
  float push = 0.0; float glow = 0.0; float amp = 1.0;
  if (uState == 0) { glow = 0.08 + 0.08 * sin(uTime * 0.9 + h); }
  else if (uState == 1) { float rip = sin(length(centre.xy) * 18.0 - uTime * 2.4); glow = 0.18 + 0.14 * rip; push = 0.004 * rip; amp = 1.0 + 0.8 * max(rip, 0.0); }
  else if (uState == 2) { float band = smoothstep(0.12, 0.0, abs(fract(uTime * 0.22) * 2.0 - 1.0 - centre.y * 2.0)); glow = 0.1 + 0.6 * band; }
  else if (uState == 3) { float sh = sin(uTime * 1.4 + dot(aInst.xyz, vec3(41.0, 23.0, 17.0))); glow = 0.2 + 0.25 * max(sh, 0.0); amp = 1.0 + 0.5 * max(sh, 0.0); }
  else if (uState == 4) { float sweep = fract(uTime * 0.28 + centre.x * 1.5); glow = 0.15 + 0.45 * smoothstep(0.92, 1.0, sweep); push = 0.002 * sweep; amp = 1.0 + 0.6 * smoothstep(0.85, 1.0, sweep); }
  else if (uState == 5) { float w = sin(uTime * 1.4 - h * 1.2) * 0.5 + 0.5; glow = 0.14 + 0.30 * uAudio * w; push = 0.0014 * uAudio * w; amp = 1.0 + 0.25 * uAudio * w; }
  else if (uState == 6) { float br = 0.5 + 0.5 * sin(uTime * 1.15); glow = 0.07 + 0.17 * br * br; amp = 1.0 + 0.18 * br; }
  else { glow = 0.05 + 0.05 * sin(uTime * 0.5); }
  if (uState == 2) { glow += 0.32 * uAudio; push += 0.0018 * uAudio; } // v2.4 Wave C3: tool-call pulse while reading
  // Continuous fluid bobbing & water-wave rise-and-fall (visible rolling motion across head + floating back cloud)
  float ph = hash13(aInst.xyz) * 6.2831853;
  float floatAmp = mix(0.00075, 0.0056, halo) * amp * (isInterior ? 0.30 : 1.0);
  vec3 drift = vec3(
    sin(uTime * 1.05 + ph + centre.y * 12.0),
    sin(uTime * 0.86 + ph * 1.31 + centre.x * 10.0),
    sin(uTime * 0.94 + ph * 2.17)
  ) * floatAmp * breathing;
  glow *= (1.0 - 0.7 * depthN);
  // Real travelling wave displacement along surface normal + outward wake ripple into back cloud
  vec3 breathe = aSurf.xyz * (${BREATHING_FLOAT} * wave * breathing * (isInterior ? 0.35 : 1.0));
  float rippleDisp = (fluidWave - 0.45) * mix(0.0055, 0.0125, halo) * breathing * (isInterior ? 0.35 : 1.0);
  vec3 wakePush = vec3(
    (rDist > 1e-4 ? (centre.x / rDist) : 0.0) * wakeWave * 0.0055 * halo,
    (rDist > 1e-4 ? (centre.y / rDist) : 0.0) * wakeWave * 0.0055 * halo,
    wakeWave * (0.0030 + 0.0105 * halo)
  ) * breathing;
  vec3 rippleVec = aSurf.xyz * rippleDisp + wakePush;
  // Strictly decouple rigid head rotation to ONLY the front head (thin cloth-veil model):
  // The back scattered veil stays 100% flat & calm in place (ZERO yaw/pitch tilt); as the face turns, pieces
  // right next to her cheek and jaw softly drape & form subtle cloth creases that fade to 0 at the edges.
  float notHalo = isInterior ? 1.0 : step(aSurf.w, 0.0040);
  float frontHeadMask = notHalo * smoothstep(-0.020, 0.025, centre.z);
  float dEdge = max(0.0, length(vec2(centre.x / 0.092, centre.y / 0.125)) - 0.80);
  float lag = clamp(dEdge * 1.65, 0.0, 1.0);
  float lagYaw = sampleTrail(uYawTrail, lag);
  float lagPitch = sampleTrail(uPitchTrail, lag);
  float tugWeight = (1.0 - frontHeadMask) * exp(-dEdge * 5.0) * (1.0 - smoothstep(0.38, 0.76, dEdge));
  float sideCoord = clamp(centre.x / 0.09, -1.0, 1.0);
  float turnSide = sideCoord * (lagYaw >= 0.0 ? 1.0 : -1.0);
  // Subtle diagonal fabric crease where the turning face softly drapes the nearby veil (zero plane tilt in Z)
  float veilCrease = sin(centre.y * 34.0 - abs(centre.x) * 24.0 + lagYaw * 6.0) * abs(lagYaw) * tugWeight * (0.55 + 0.45 * max(turnSide, 0.0));
  vec3 elasticTug = vec3(
    lagYaw * 0.018,
    -lagPitch * 0.012 - abs(lagYaw) * 0.005,
    veilCrease * 0.014
  ) * tugWeight;
  vec3 world = (centre + drift + breathe + rippleVec + elasticTug + aSurf.xyz * (isInterior ? 0.0 : push) / max(uScale, 1e-6) + local) * uScale;
  vec3 pRot = uModel * world;
  vec3 p = mix(world, pRot, frontHeadMask);
  vNormal = normalize(mix(n, uModel * n, frontHeadMask));
  vSurfNormal = normalize(mix(aSurf.xyz, uModel * aSurf.xyz, frontHeadMask));
  vGlow = glow + (abs(wakeWave) * 0.40 + abs(veilCrease) * 0.55) * halo;
  vDepth = depthN;
  vWave = fluidWave * breathing;
  vEyeGlow = eyeGlow;
  vMouthGlow = mouthGlow;
  vInterior = isInterior ? clamp(-aSurf.w / 0.025, 0.08, 1.0) : 0.0;
  gl_Position = uViewProj * vec4(p, 1.0);
}`;

const FS = `#version 300 es
precision highp float;
in vec3 vNormal;
in vec3 vSurfNormal;
in float vGlow;
in float vDepth;
in float vWave;
in float vEyeGlow;
in float vMouthGlow;
in float vInterior;
uniform vec3 uTypeTint;   // per-draw-call body colour: palette base, mixed toward rim (bronze) / accent (gold)
uniform int uTypeIndex;   // 0 truncated cuboctahedron, 1 truncated octahedron, 2 centre cube (the glowing dots)
uniform vec3 uAccent;
uniform vec3 uRim;
uniform vec3 uPool;
uniform float uPoolMix;
uniform vec3 uLightDir;
uniform vec3 uDotColor;       // centre-cube colour (preset default or custom override)
uniform vec3 uGlowColor;      // gap glow colour (preset default or custom override)
uniform float uGlowIntensity; // 0 .. 1.5
uniform float uBreathingWave;
uniform vec4 uMaterial;       // x=specStrength, y=specPower, z=transmit (glass/diffused), w=matteMix
layout(location = 0) out vec4 outColor;
layout(location = 1) out vec4 outEmit;
void main() {
  vec3 n = normalize(vNormal);                 // crisp metallic facet of this piece
  vec3 sn = normalize(vSurfNormal);            // baked facial contour normal of the mold
  vec3 L = normalize(uLightDir);
  // Single dramatic top-right key light: crisp facets catch moving wave glints like ripples on water
  vec3 shadeN = normalize(mix(n, sn, 0.48));
  float lamRaw = max(dot(shadeN, L), 0.0);
  float lam = mix(lamRaw, 0.24 + 0.76 * lamRaw, uMaterial.w);
  float contour = smoothstep(-0.20, 0.62, dot(sn, L));
  float frontMask = smoothstep(-0.15, 0.85, sn.z);
  float carve = mix(0.06, 1.0, contour) * mix(0.35, 1.0, frontMask);
  vec3 h = normalize(L + vec3(0.0, 0.0, 1.0));
  float spec = pow(max(dot(n, h), 0.0), max(2.0, uMaterial.y)) * contour * uMaterial.x;
  vec3 accent = mix(uAccent, uPool, uPoolMix);
  float transmit = clamp(uMaterial.z, 0.0, 1.0);
  // Outer shapes honour each polyhedron's chosen colour & finish (glass/diffused lets internal light pass through!)
  vec3 metalBody = uTypeTint;
  float bodyWeight = mix(1.0, 0.42, transmit);
  vec3 col = metalBody * (0.08 + 1.15 * lam) * carve * bodyWeight + mix(vec3(0.92, 0.94, 0.98), uRim, 0.35) * spec;
  if (uTypeIndex == 2) {
    // Non-emissive colored centre cubes: lit by the same single top-right key light + shadow carve
    vec3 dotMetal = uDotColor * (0.08 + 1.05 * lam) * carve * bodyWeight + uDotColor * (spec * 0.90);
    col = mix(col, dotMetal, 0.88);
  }
  // Crack-only inner glow: surges visibly along rolling wave crests so liquid light glides across the gaps
  float bevel = pow(1.0 - max(n.z, 0.0), 2.1);
  float sharpBevel = bevel * bevel;
  float waveCrest = vWave * vWave;
  float waveOpen = mix(0.50, 1.25, waveCrest * step(0.5, uBreathingWave));
  float crack = sharpBevel * (0.55 + 2.40 * waveCrest * step(0.5, uBreathingWave)) + (0.14 * vGlow * sharpBevel);
  // Softly fade blown-apart outer back halo pieces smoothly toward dark so the scatter dissolves with zero hard edge
  float backFade = 1.0 - 0.82 * pow(vDepth, 1.35);
  vec3 crackLight = uGlowColor * (crack * uGlowIntensity) * (waveOpen * backFade) + accent * (0.06 * vGlow * sharpBevel);
  col += crackLight;
  // Luminous emission buffer (feeds volumetric god rays + optical bloom): ONLY internal light escaping gaps/eyes/mouth/core!
  vec3 emit = uGlowColor * (sharpBevel * (0.65 + 2.60 * waveCrest * step(0.5, uBreathingWave)) * uGlowIntensity * waveOpen * backFade * 0.90);
  // Glass / Diffused transmission: internal head light shines softly right through translucent shapes + Fresnel rim catch
  if (transmit > 0.001) {
    float fresnel = pow(1.0 - max(n.z, 0.0), 1.65);
    float innerPass = (0.20 + 0.52 * (1.0 - bevel) + 0.45 * fresnel) * transmit * max(0.30, uGlowIntensity);
    float contourShade = mix(0.26, 1.0, contour) * mix(0.45, 1.0, frontMask);
    vec3 glassTint = mix(uGlowColor, vec3(1.0), 0.16 * fresnel);
    vec3 glassGlow = glassTint * (innerPass * contourShade * waveOpen * backFade);
    col += glassGlow + vec3(0.88, 0.94, 1.0) * (fresnel * transmit * 0.18 * contour);
    emit += glassGlow * 0.72;
  }
  // Eye-white crack pop: luminous inner light pouring through the eye openings (drives strong eye god rays + bloom!)
  if (vEyeGlow > 0.001) {
    vec3 eyeTint = mix(uGlowColor, vec3(1.0), 0.24);
    float eyeCrack = (0.10 + 1.25 * bevel) * vEyeGlow * max(0.38, uGlowIntensity);
    col += eyeTint * eyeCrack;
    emit += eyeTint * (0.48 + 1.45 * bevel) * vEyeGlow * max(0.40, uGlowIntensity);
  }
  // Inner-head mouth glow matching the eyes: luminous glow shining from inside the head through her softly parted lips
  if (vMouthGlow > 0.001) {
    vec3 mouthTint = mix(uGlowColor, vec3(1.0), 0.22);
    float mouthCrack = (0.10 + 1.25 * bevel) * vMouthGlow * max(0.38, uGlowIntensity);
    col += mouthTint * mouthCrack;
    emit += mouthTint * (0.44 + 1.40 * bevel) * vMouthGlow * max(0.40, uGlowIntensity);
  }
  // Solid interior matrix cells: luminous molten core glimpsed through gaps between outer pieces — primary source of god rays!
  if (vInterior > 0.001) {
    float deepShade = mix(0.68, 0.28, vInterior);
    float coreLight = (0.42 + 0.68 * (1.0 - vInterior)) * (0.55 + 0.45 * max(dot(n, L), 0.0));
    vec3 innerCol = uGlowColor * (coreLight * uGlowIntensity * waveOpen * 0.85);
    col = col * deepShade + innerCol;
    emit += mix(uGlowColor, vec3(1.0), 0.18) * (coreLight * uGlowIntensity * waveOpen * 1.45);
  }
  col *= mix(0.60, 1.0, backFade);
  outColor = vec4(col, 1.0);
  outEmit = vec4(emit, 1.0);
}`;

// Full-screen triangle vertex shader for real-time volumetric god rays, optical bloom & premultiplied composite
const POST_VS = `#version 300 es
precision highp float;
out vec2 vUv;
void main() {
  vec2 pos = vec2((gl_VertexID == 1) ? 3.0 : -1.0, (gl_VertexID == 2) ? 3.0 : -1.0);
  vUv = pos * 0.5 + 0.5;
  gl_Position = vec4(pos, 0.0, 1.0);
}`;

// Volumetric crepuscular god-ray shader: marches 56 jittered samples radially from pixel toward the glowing head core,
// casting genuine light shafts streaming through the honeycomb cracks, eyes, mouth, and scattered perimeter!
const GODRAY_FS = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uEmitTex;
uniform sampler2D uSceneTex;
uniform vec2 uLightPos;
uniform vec3 uGlowColor;
uniform float uGlowIntensity;
uniform float uTime;
out vec4 outColor;

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

void main() {
  vec2 delta = (vUv - uLightPos);
  float dist = length(delta);
  const int SAMPLES = 56;
  float density = 0.94;
  float decay = 0.956;
  float weight = 0.052;
  vec2 stepUv = delta * (density / float(SAMPLES));
  // Interleaved blue-noise-like jitter removes banding completely
  float jitter = hash12(gl_FragCoord.xy + fract(uTime * 0.17) * 19.0);
  vec2 uv = vUv - stepUv * jitter;
  float illumDecay = 1.0;
  vec3 rays = vec3(0.0);
  for (int i = 0; i < SAMPLES; i++) {
    uv -= stepUv;
    if (uv.x >= 0.0 && uv.x <= 1.0 && uv.y >= 0.0 && uv.y <= 1.0) {
      vec3 e = texture(uEmitTex, uv).rgb;
      float occ = texture(uSceneTex, uv).a;
      // Open bright gaps / core edges transmit full shafts; opaque silhouettes attenuate cleanly to carve real beams
      float beamBoost = mix(1.0, 0.78, occ);
      rays += e * (illumDecay * weight * beamBoost);
    }
    illumDecay *= decay;
  }
  // Soft radial falloff + delicate organic beam shimmer so rays fade gracefully into the chat backdrop (zero hard edge)
  float ang = atan(delta.y, delta.x);
  float dustShimmer = 0.88 + 0.12 * sin(ang * 9.0 + uTime * 0.45) * cos(ang * 5.0 - uTime * 0.30);
  float radialFade = smoothstep(0.72, 0.04, dist);
  float coreWarmth = exp(-dist * dist * 16.0) * 0.16 * uGlowIntensity;
  vec3 outRay = (rays * dustShimmer + uGlowColor * coreWarmth) * radialFade;
  outColor = vec4(outRay, 1.0);
}`;

// Separable 13-tap Gaussian optical bloom blur (horizontal & vertical passes at quarter resolution)
const BLUR_FS = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uTex;
uniform vec2 uDir;
out vec4 outColor;
void main() {
  const float w[7] = float[7](0.1964825, 0.175713, 0.121703, 0.065984, 0.028002, 0.0093, 0.0024);
  vec3 sum = texture(uTex, vUv).rgb * w[0];
  for (int i = 1; i < 7; i++) {
    vec2 off = uDir * (float(i) * 1.45);
    sum += texture(uTex, clamp(vUv + off, vec2(0.0), vec2(1.0))).rgb * w[i];
    sum += texture(uTex, clamp(vUv - off, vec2(0.0), vec2(1.0))).rgb * w[i];
  }
  outColor = vec4(sum, 1.0);
}`;

// Final premultiplied-alpha composite: crisp metallic/glass head + volumetric god rays + soft wide bloom
const COMPOSITE_FS = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uSceneTex;
uniform sampler2D uRayTex;
uniform sampler2D uBloomTex;
uniform float uGlowIntensity;
out vec4 outColor;

vec3 softRoll(vec3 x) {
  // Smooth filmic highlight compression preserves rich saturated gold/cyan glow instead of clipping to flat white
  return x / (vec3(1.0) + x * 0.42);
}

void main() {
  vec4 scene = texture(uSceneTex, vUv);
  vec3 rays = texture(uRayTex, vUv).rgb;
  vec3 bloom = texture(uBloomTex, vUv).rgb;
  float gScale = clamp(uGlowIntensity, 0.0, 1.5);
  vec3 glowAdd = rays * (0.95 * (0.35 + 0.65 * gScale)) + bloom * (0.90 * (0.30 + 0.70 * gScale));
  // Soft screen-edge vignette on atmospheric glow so rays NEVER hit a hard rectangular canvas border
  vec2 edgeD = min(vUv, 1.0 - vUv);
  float edgeMask = smoothstep(0.0, 0.09, min(edgeD.x, edgeD.y));
  glowAdd *= edgeMask;
  vec3 combined = softRoll(scene.rgb + glowAdd);
  // Premultiplied alpha: opaque head stays 1.0; atmospheric god rays & bloom blend cleanly over any chat background!
  float glowAlpha = clamp(max(glowAdd.r, max(glowAdd.g, glowAdd.b)) * 1.35, 0.0, 0.92);
  float a = clamp(max(scene.a, glowAlpha), 0.0, 1.0);
  outColor = vec4(combined * (scene.a > 0.01 ? 1.0 : 1.0), a);
}`;

/** GLSL ES 3.00 sources (exported so tests can compile them in a real headless browser). */
export const HEAD_SHADER_SOURCES = Object.freeze({
  vertex: VS,
  fragment: FS,
  postVertex: POST_VS,
  godRayFragment: GODRAY_FS,
  blurFragment: BLUR_FS,
  compositeFragment: COMPOSITE_FS,
});

// ==== Matrix and colour helpers for the renderer ====
/* ---------------------------------------------------------------- small matrix helpers (column-major) */
function perspective(fovy, aspect, near, far) {
  const f = 1 / Math.tan(fovy / 2);
  const nf = 1 / (near - far);
  return new Float32Array([f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) * nf, -1, 0, 0, 2 * far * near * nf, 0]);
}
function translateZ(m, tz) { // m * T(0,0,tz)
  const out = new Float32Array(m);
  for (let r = 0; r < 4; r++) out[12 + r] = m[8 + r] * tz + m[12 + r];
  return out;
}
function rotYX(yaw, pitch) { // mat3 = Rx(pitch) * Ry(yaw), column-major
  const cy = Math.cos(yaw);
  const sy = Math.sin(yaw);
  const cp = Math.cos(pitch);
  const sp = Math.sin(pitch);
  return new Float32Array([cy, sp * sy, -cp * sy, 0, cp, sp, sy, -sp * cy, cp * cy]);
}

const mix3 = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
/** Per-polyhedron-type metallic body tint: [0 big truncated cuboctahedron, 1 medium truncated octahedron, 2 cube]. */
export function typeTints(paletteName, { primaryColor = null, secondaryColor = null, resolved = null } = {}) {
  const pal = resolved || HEAD_PALETTES[paletteName] || HEAD_PALETTES[AI_HEAD_DEFAULT_PALETTE];
  return [
    hexToRgb(primaryColor) || pal.primaryRgb.slice(),
    hexToRgb(secondaryColor) || pal.secondaryRgb.slice(),
    mix3(pal.base, pal.accent, 0.24),
  ];
}
const clampCellScale = (v) => (finite(Number(v)) ? Math.max(0.5, Math.min(1, Number(v))) : DEFAULT_CELL_SCALE);
const clampGlow = (v, dflt = DEFAULT_GLOW_INTENSITY) => (v !== null && v !== "" && finite(Number(v)) ? Math.max(0, Math.min(MAX_GLOW_INTENSITY, Number(v))) : dflt);
const hexOrNull = (v) => (hexToRgb(v) ? `#${String(v).trim().replace(/^#/, "").toLowerCase()}` : null);

function noopController(reason) {
  const st = { running: false, reason, webgl2: false, cellCount: 0, drawCalls: 0, cellScale: DEFAULT_CELL_SCALE };
  const noop = () => {};
  return {
    loadMold: (data) => validateMoldData(data).ok, loadExpressions: () => false, speakFor: noop, pulseTool: noop, setState: noop, setPalette: noop, setConfig: noop, setQuality: noop, setOccluded: noop,
    setModelColor: () => false, resize: noop, start: noop, stop: noop, destroy: noop,
    isRunning: () => false, status: () => ({ ...st }),
  };
}

// ==== 3D renderer — GPU resources, one frame, and when it may run ====
/**
 * Create the honeycomb head renderer on `canvas`. Never throws; returns a controller whose
 * isRunning() stays false until WebGL2 is available AND a baked mold is loaded.
 */
export function createHoneycombHead(canvas, { quality = "medium", palette = "obsidianGold", material = AI_HEAD_DEFAULT_MATERIAL, maxFps = 60, hardwareAcceleration = true, reducedMotion = false, cellScale = DEFAULT_CELL_SCALE,
  primaryColor = null, secondaryColor = null, dotColor = null, glowColor = null, glowIntensity = DEFAULT_GLOW_INTENSITY, breathingWave = true, modelColor = null } = {}) {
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
    material: HEAD_MATERIALS[material] ? material : AI_HEAD_DEFAULT_MATERIAL,
    maxFps: Math.max(1, Math.min(240, Number(maxFps) || 60)),
    cellScale: clampCellScale(cellScale),
    primaryColor: hexOrNull(primaryColor), secondaryColor: hexOrNull(secondaryColor),
    dotColor: hexOrNull(dotColor), glowColor: hexOrNull(glowColor), glowIntensity: clampGlow(glowIntensity), breathingWave: breathingWave !== false,
    state: "idle", audio: 0, pool: null, poolMix: 0, speakUntil: 0, toolAt: -1e12,
    modelColor: hexOrNull(modelColor), syncPal: modelSyncPalette(modelColor), // v2.2.2 "Model Sync" (used when palette === "modelSync")
    mold: null, interior: [], expr: null, animator: createHeadAnimator(), center: [0, 0, 0], radius: 1, depthMax: 1,
    want: true, occluded: false, hidden: !!(doc && doc.hidden), lost: false, destroyed: false,
    rafId: 0, lastFrame: 0, t0: 0, fps: 0, frames: 0, fpsT: 0,
    yaw: 0, pitch: 0, wakeEnergy: 0, trail: [],
    w: canvas.width || 1, h: canvas.height || 1,
    counts: [0, 0, 0], drawCalls: 0, error: null,
  };
  let res = null; // GL resources

  function compile(type, src) {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) { const log = gl.getShaderInfoLog(sh); gl.deleteShader(sh); throw new Error(`shader: ${log}`); }
    return sh;
  }

  function linkProg(vsSrc, fsSrc) {
    const vs = compile(gl.VERTEX_SHADER, vsSrc);
    const fs = compile(gl.FRAGMENT_SHADER, fsSrc);
    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(`link: ${gl.getProgramInfoLog(prog)}`);
    return prog;
  }

  function makeColorTex(w, h) {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8 ?? gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindTexture(gl.TEXTURE_2D, null);
    return tex;
  }

  function freePostBuffers(post) {
    if (!post) return;
    try {
      for (const fb of [post.sceneFbo, post.rayFbo, post.bloomFboA, post.bloomFboB]) if (fb) gl.deleteFramebuffer?.(fb);
      for (const tx of [post.sceneTex, post.emitTex, post.rayTex, post.bloomTexA, post.bloomTexB])
        if (tx) gl.deleteTexture?.(tx);
      if (post.depthRb) gl.deleteRenderbuffer?.(post.depthRb);
    } catch { /* ignore */ }
    post.sceneFbo = post.rayFbo = post.bloomFboA = post.bloomFboB = null;
    post.sceneTex = post.emitTex = post.rayTex = post.bloomTexA = post.bloomTexB = null;
    post.depthRb = null;
    post.w = 0;
    post.h = 0;
  }

  function ensurePostBuffers(post, w, h) {
    if (!post || (post.w === w && post.h === h && post.sceneFbo)) return;
    freePostBuffers(post);
    const rw = Math.max(1, w >> 1);
    const rh = Math.max(1, h >> 1);
    const bw = Math.max(1, w >> 2);
    const bh = Math.max(1, h >> 2);
    const sceneTex = makeColorTex(w, h);
    const emitTex = makeColorTex(w, h);
    const depthRb = gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, depthRb);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24 ?? gl.DEPTH_COMPONENT16, w, h);
    gl.bindRenderbuffer(gl.RENDERBUFFER, null);
    const sceneFbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, sceneFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, sceneTex, 0);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, emitTex, 0);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depthRb);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);

    const rayTex = makeColorTex(rw, rh);
    const rayFbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, rayFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rayTex, 0);

    const bloomTexA = makeColorTex(bw, bh);
    const bloomFboA = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, bloomFboA);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, bloomTexA, 0);

    const bloomTexB = makeColorTex(bw, bh);
    const bloomFboB = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, bloomFboB);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, bloomTexB, 0);

    const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (!ok) {
      freePostBuffers({ sceneFbo, rayFbo, bloomFboA, bloomFboB, sceneTex, emitTex, rayTex, bloomTexA, bloomTexB, depthRb });
      post.broken = true;
      return;
    }
    Object.assign(post, { w, h, rw, rh, bw, bh, sceneFbo, rayFbo, bloomFboA, bloomFboB, sceneTex, emitTex, rayTex, bloomTexA, bloomTexB, depthRb });
  }

  function buildResources() {
    const prog = linkProg(VS, FS);
    const uni = {};
    for (const n of ["uViewProj", "uModel", "uCenter", "uScale", "uCellScale", "uEdgeLen", "uDrift", "uTime", "uState", "uAudio", "uDepthMax", "uWake", "uYawTrail", "uPitchTrail", "uBreathingWave",
      "uExprTex", "uExprCount", "uExprScale", "uExprA", "uExprB",
      "uTypeTint", "uTypeIndex", "uAccent", "uRim", "uPool", "uPoolMix", "uLightDir", "uDotColor", "uGlowColor", "uGlowIntensity", "uMaterial"]) uni[n] = gl.getUniformLocation(prog, n);
    const exprTex = typeof gl.createTexture === "function" ? gl.createTexture() : null;
    if (exprTex && typeof gl.bindTexture === "function" && typeof gl.texImage2D === "function") {
      gl.bindTexture(gl.TEXTURE_2D, exprTex);
      gl.texParameteri?.(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri?.(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri?.(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri?.(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8 ?? gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([128, 128, 128, 255]));
      gl.bindTexture(gl.TEXTURE_2D, null);
    }
    const types = meshList.map((mesh) => {
      const vao = gl.createVertexArray();
      gl.bindVertexArray(vao);
      const geo = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, geo);
      const inter = new Float32Array(mesh.vertexCount * 6);
      for (let i = 0; i < mesh.vertexCount; i++) {
        inter.set(mesh.positions.subarray(i * 3, i * 3 + 3), i * 6);
        inter.set(mesh.normals.subarray(i * 3, i * 3 + 3), i * 6 + 3);
      }
      gl.bufferData(gl.ARRAY_BUFFER, inter, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 24, 12);
      const inst = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, inst);
      gl.bufferData(gl.ARRAY_BUFFER, 0, gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(2);
      gl.vertexAttribPointer(2, 4, gl.FLOAT, false, FLOATS_PER_INSTANCE * 4, 0);
      gl.vertexAttribDivisor(2, 1);
      gl.enableVertexAttribArray(3);
      gl.vertexAttribPointer(3, 4, gl.FLOAT, false, FLOATS_PER_INSTANCE * 4, 16);
      gl.vertexAttribDivisor(3, 1);
      const idxBuf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, idxBuf);
      gl.bufferData(gl.ARRAY_BUFFER, 0, gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(4);
      gl.vertexAttribPointer(4, 1, gl.FLOAT, false, 4, 0);
      gl.vertexAttribDivisor(4, 1);
      gl.bindVertexArray(null);
      return { vao, geo, inst, idxBuf, vertexCount: mesh.vertexCount, instances: 0 };
    });
    // Optional multi-pass volumetric god-ray + optical bloom pipeline (gracefully skipped on minimal mock GL contexts)
    let post = null;
    if (typeof gl.createFramebuffer === "function" && typeof gl.createRenderbuffer === "function"
      && typeof gl.drawBuffers === "function" && typeof gl.activeTexture === "function"
      && typeof gl.texImage2D === "function" && typeof gl.drawArrays === "function") {
      try {
        const rayProg = linkProg(POST_VS, GODRAY_FS);
        const blurProg = linkProg(POST_VS, BLUR_FS);
        const compProg = linkProg(POST_VS, COMPOSITE_FS);
        const emptyVao = gl.createVertexArray();
        post = {
          broken: false, w: 0, h: 0, rw: 0, rh: 0, bw: 0, bh: 0, emptyVao,
          rayProg, blurProg, compProg,
          rayU: {
            uEmitTex: gl.getUniformLocation(rayProg, "uEmitTex"),
            uSceneTex: gl.getUniformLocation(rayProg, "uSceneTex"),
            uLightPos: gl.getUniformLocation(rayProg, "uLightPos"),
            uGlowColor: gl.getUniformLocation(rayProg, "uGlowColor"),
            uGlowIntensity: gl.getUniformLocation(rayProg, "uGlowIntensity"),
            uTime: gl.getUniformLocation(rayProg, "uTime"),
          },
          blurU: {
            uTex: gl.getUniformLocation(blurProg, "uTex"),
            uDir: gl.getUniformLocation(blurProg, "uDir"),
          },
          compU: {
            uSceneTex: gl.getUniformLocation(compProg, "uSceneTex"),
            uRayTex: gl.getUniformLocation(compProg, "uRayTex"),
            uBloomTex: gl.getUniformLocation(compProg, "uBloomTex"),
            uGlowIntensity: gl.getUniformLocation(compProg, "uGlowIntensity"),
          },
          sceneFbo: null, rayFbo: null, bloomFboA: null, bloomFboB: null,
          sceneTex: null, emitTex: null, rayTex: null, bloomTexA: null, bloomTexB: null, depthRb: null,
        };
      } catch { post = null; }
    }
    res = { prog, uni, types, exprTex, post };
  }

  function uploadExpressions() {
    if (!res?.exprTex || !s.expr || typeof gl.texImage2D !== "function") return;
    gl.bindTexture(gl.TEXTURE_2D, res.exprTex);
    gl.pixelStorei?.(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8 ?? gl.RGBA, s.expr.texWidth, s.expr.texHeight, 0, gl.RGBA, gl.UNSIGNED_BYTE, s.expr.data);
    gl.bindTexture(gl.TEXTURE_2D, null);
  }

  function freeResources() {
    if (!res || !gl) {
      res = null;
      return;
    }
    try {
      for (const t of res.types) {
        gl.deleteBuffer(t.geo);
        gl.deleteBuffer(t.inst);
        gl.deleteBuffer(t.idxBuf);
        gl.deleteVertexArray(t.vao);
      }
      if (res.exprTex) gl.deleteTexture?.(res.exprTex);
      if (res.post) {
        freePostBuffers(res.post);
        gl.deleteVertexArray?.(res.post.emptyVao);
        gl.deleteProgram?.(res.post.rayProg);
        gl.deleteProgram?.(res.post.blurProg);
        gl.deleteProgram?.(res.post.compProg);
      }
      gl.deleteProgram(res.prog);
    } catch { /* context may already be gone */ }
    res = null;
  }

  function uploadInstances() {
    if (!res || !s.mold) return;
    const budget = HEAD_QUALITY[s.quality];
    // Tag every baked cell with its original mold index so uExprTex lookup stays 1:1; solid interior cells get idx = -1.
    const indexed = s.mold.cells.map((c, idx) => ({ c, idx }));
    const baseKept = indexed.length > budget ? indexed.slice().sort((a, b) => a.c.d - b.c.d).slice(0, budget) : indexed;
    const rem = Math.max(0, budget - baseKept.length);
    const interiorKept = rem > 0 && s.interior.length
      ? s.interior.slice(0, rem).map((c) => ({ c, idx: -1 }))
      : [];
    const kept = interiorKept.length ? baseKept.concat(interiorKept) : baseKept;
    const perType = [[], [], []];
    for (const item of kept) perType[item.c.t].push(item);
    perType.forEach((list, ti) => {
      const arr = new Float32Array(list.length * FLOATS_PER_INSTANCE);
      const idxs = new Float32Array(list.length);
      list.forEach(({ c, idx }, i) => {
        arr.set([c.x, c.y, c.z, c.r, c.nx, c.ny, c.nz, c.d], i * FLOATS_PER_INSTANCE);
        idxs[i] = idx;
      });
      gl.bindBuffer(gl.ARRAY_BUFFER, res.types[ti].inst);
      gl.bufferData(gl.ARRAY_BUFFER, arr, gl.STATIC_DRAW);
      gl.bindBuffer(gl.ARRAY_BUFFER, res.types[ti].idxBuf);
      gl.bufferData(gl.ARRAY_BUFFER, idxs, gl.STATIC_DRAW);
      res.types[ti].instances = list.length;
      s.counts[ti] = list.length;
    });
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
  }

  // The one gate for the frame loop. Unwanted, hidden, covered or without a live context: no frame is asked for at all.
  const canRun = () => !s.destroyed && s.want && !!s.mold && !s.lost && !s.occluded && !s.hidden && !!res;

  // ==== 3D renderer: one frame — scene, light rays, bloom, final mix ====
  function frame(now) {
    s.rafId = 0;
    if (!canRun()) return;
    s.rafId = raf(frame);
    const minDt = 1000 / s.maxFps;
    if (s.lastFrame && now - s.lastFrame < minDt - 1) return;
    s.lastFrame = now;
    if (!s.t0) s.t0 = now;
    s.lastT = (now - s.t0) / 1000;
    s.frames++;
    if (now - s.fpsT >= 1000) {
      s.fps = Math.round((s.frames * 1000) / Math.max(1, now - s.fpsT));
      s.frames = 0;
      s.fpsT = now;
    }
    try {
      draw(s.lastT);
    } catch (err) {
      s.error = String(err && err.message || err);
      stopLoop();
    }
  }

  /** The palette actually drawn: "modelSync" derives it from the active model color, every other preset is fixed. */
  const activePal = () => (s.palette === "modelSync" ? s.syncPal : HEAD_PALETTES[s.palette]);
  function draw(t) {
    const pal = activePal();
    const nowMs = Date.now();
    const anim = s.animator.step(nowMs, { state: s.state, audio: s.audio, speakingBurst: nowMs < s.speakUntil });
    // Keep head straight face-on (never rotates to chase the mouse cursor); only gentle idle look glances when not speaking.
    const prevYaw = s.yaw;
    const prevPitch = s.pitch;
    const targetYaw = anim.speaking ? 0 : anim.lookYaw;
    const targetPitch = anim.speaking ? 0 : anim.lookPitch;
    s.yaw += (targetYaw - s.yaw) * 0.08;
    s.pitch += (targetPitch - s.pitch) * 0.08;
    // Head motion & speech feed a smooth outward wake ripple + time-delayed elastic tug trail into surrounding pieces
    const movePulse = Math.min(1, Math.hypot(s.yaw - prevYaw, s.pitch - prevPitch) * 75 + (anim.speaking ? Math.max(s.audio, anim.talkOpen) * 0.45 : 0));
    const toolPulse = toolPulseLevel(nowMs - s.toolAt); // v2.4 Wave C3: subtle ripple each time a tool call fires
    s.wakeEnergy = Math.max(movePulse, toolPulse * 0.55, s.wakeEnergy * 0.94);
    s.trail.push({ t: nowMs, yaw: s.yaw, pitch: s.pitch });
    while (s.trail.length > 90 && nowMs - s.trail[0].t > 1200) s.trail.shift();
    const trailAt = (lagMs) => {
      const targetT = nowMs - lagMs;
      for (let i = s.trail.length - 1; i >= 0; i--) if (s.trail[i].t <= targetT) return s.trail[i];
      return s.trail[0] || { yaw: s.yaw, pitch: s.pitch };
    };
    const tr1 = trailAt(140);
    const tr2 = trailAt(280);
    const tr3 = trailAt(450);
    const post = res.post && !res.post.broken ? res.post : null;
    if (post) ensurePostBuffers(post, s.w, s.h);
    const usePost = !!(post && post.sceneFbo && !post.broken);
    if (usePost) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, post.sceneFbo);
      gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
    }
    gl.viewport(0, 0, s.w, s.h);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.CULL_FACE);
    gl.cullFace(gl.BACK);
    gl.useProgram(res.prog);
    const u = res.uni;
    const scale = 1 / s.radius; // fit mold into a unit sphere of view space
    const aspect = s.w / Math.max(1, s.h);
    // Keep true 1:1 proportions at every window/pane size, pulling back gently on narrow tall panes so ears never clip
    const fit = aspect < 0.92 ? (0.92 / Math.max(0.32, aspect)) : 1;
    const fov = 0.55;
    const dist = (0.85 * fit) / Math.sin(fov / 2);
    const vp = translateZ(perspective(fov, aspect, 0.05, dist + 4), -dist);
    gl.uniformMatrix4fv(u.uViewProj, false, vp);
    gl.uniformMatrix3fv(u.uModel, false, rotYX(s.yaw, s.pitch));
    gl.uniform3fv(u.uCenter, s.center);
    gl.uniform1f(u.uScale, scale);
    gl.uniform1f(u.uCellScale, s.mold.edgeLen * s.cellScale);
    gl.uniform1f(u.uEdgeLen, s.mold.edgeLen);
    // worst case two pieces drifting together stays < the gap (the breathing wave's tightest gap when it is on)
    gl.uniform1f(u.uDrift, s.mold.edgeLen * (1 - (s.breathingWave ? Math.max(s.cellScale, BREATHING_SCALE_TIGHT) : s.cellScale)) * 0.2);
    gl.uniform1f(u.uBreathingWave, s.breathingWave ? 1 : 0);
    gl.uniform1f(u.uTime, t);
    gl.uniform1i(u.uState, anim.speaking ? (STATE_INDEX.speaking ?? 5) : (STATE_INDEX[s.state] ?? 0));
    gl.uniform1f(u.uAudio, anim.speaking ? Math.max(s.audio, anim.talkOpen) : Math.max(s.audio, toolPulse));
    gl.uniform1f(u.uDepthMax, s.depthMax);
    gl.uniform2f(u.uWake, Math.max(0.18, s.wakeEnergy), s.yaw);
    gl.uniform4f(u.uYawTrail, s.yaw, tr1.yaw, tr2.yaw, tr3.yaw);
    gl.uniform4f(u.uPitchTrail, s.pitch, tr1.pitch, tr2.pitch, tr3.pitch);
    if (res.exprTex && typeof gl.activeTexture === "function") {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, res.exprTex);
      gl.uniform1i(u.uExprTex, 0);
    }
    gl.uniform1f(u.uExprCount, s.expr ? s.expr.frontCount : 0);
    gl.uniform1f(u.uExprScale, s.expr ? s.expr.maxDisp : 0);
    gl.uniform4f(u.uExprA, anim.talkOpen, anim.talkRound, anim.blink, anim.wink);
    gl.uniform2f(u.uExprB, anim.smile, anim.lipBite);
    gl.uniform3fv(u.uAccent, pal.accent);
    gl.uniform3fv(u.uRim, pal.rim);
    gl.uniform3fv(u.uPool, s.pool || pal.accent);
    gl.uniform1f(u.uPoolMix, s.pool ? (pal.followsPool ? 1 : s.poolMix) : 0);
    gl.uniform3f(u.uLightDir, 0.72, 0.58, 0.38);
    gl.uniform3fv(u.uDotColor, hexToRgb(s.dotColor) || pal.dotRgb);
    gl.uniform3fv(u.uGlowColor, hexToRgb(s.glowColor) || pal.glowRgb);
    gl.uniform1f(u.uGlowIntensity, s.glowIntensity);
    const matP = (HEAD_MATERIALS[s.material] || HEAD_MATERIALS[AI_HEAD_DEFAULT_MATERIAL]).params;
    gl.uniform4f(u.uMaterial, matP[0], matP[1], matP[2], matP[3]);
    const tints = typeTints(s.palette, { primaryColor: s.primaryColor, secondaryColor: s.secondaryColor, resolved: pal });
    let calls = 0;
    for (let ti = 0; ti < res.types.length; ti++) {
      const ty = res.types[ti];
      if (!ty.instances) continue;
      gl.uniform3fv(u.uTypeTint, tints[ti]);
      gl.uniform1i(u.uTypeIndex, ti);
      gl.bindVertexArray(ty.vao);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, ty.vertexCount, ty.instances);
      calls++;
    }
    gl.bindVertexArray(null);
    if (usePost) {
      const glowRgb = hexToRgb(s.glowColor) || pal.glowRgb;
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.CULL_FACE);
      gl.bindVertexArray(post.emptyVao);

      // Pass 2: Volumetric crepuscular god rays radiating from the head's glowing core through cracks, eyes & mouth
      gl.bindFramebuffer(gl.FRAMEBUFFER, post.rayFbo);
      gl.viewport(0, 0, post.rw, post.rh);
      gl.useProgram(post.rayProg);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, post.emitTex);
      gl.uniform1i(post.rayU.uEmitTex, 0);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, post.sceneTex);
      gl.uniform1i(post.rayU.uSceneTex, 1);
      gl.uniform2f(post.rayU.uLightPos, 0.5 + s.yaw * 0.14, 0.50 - s.pitch * 0.12);
      gl.uniform3fv(post.rayU.uGlowColor, glowRgb);
      gl.uniform1f(post.rayU.uGlowIntensity, s.glowIntensity);
      gl.uniform1f(post.rayU.uTime, t);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      // Pass 3a: Horizontal optical bloom blur (quarter-res)
      gl.bindFramebuffer(gl.FRAMEBUFFER, post.bloomFboA);
      gl.viewport(0, 0, post.bw, post.bh);
      gl.useProgram(post.blurProg);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, post.emitTex);
      gl.uniform1i(post.blurU.uTex, 0);
      gl.uniform2f(post.blurU.uDir, 1 / post.bw, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      // Pass 3b: Vertical optical bloom blur (quarter-res)
      gl.bindFramebuffer(gl.FRAMEBUFFER, post.bloomFboB);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, post.bloomTexA);
      gl.uniform1i(post.blurU.uTex, 0);
      gl.uniform2f(post.blurU.uDir, 0, 1 / post.bh);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      // Pass 4: Premultiplied-alpha final composite (crisp head + volumetric god rays + wide optical bloom)
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, s.w, s.h);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.useProgram(post.compProg);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, post.sceneTex);
      gl.uniform1i(post.compU.uSceneTex, 0);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, post.rayTex);
      gl.uniform1i(post.compU.uRayTex, 1);
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, post.bloomTexB);
      gl.uniform1i(post.compU.uBloomTex, 2);
      gl.uniform1f(post.compU.uGlowIntensity, s.glowIntensity);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindVertexArray(null);
    }
    s.drawCalls = calls;
  }

  // ==== 3D renderer: loop, context loss and its public calls ====
  function startLoop() {
    if (!s.rafId && canRun()) {
      s.lastFrame = 0;
      s.rafId = raf(frame);
    }
  }
  function stopLoop() {
    if (s.rafId) {
      caf(s.rafId);
      s.rafId = 0;
    }
  }
  const refresh = () => { if (canRun()) startLoop(); else stopLoop(); };

  // After a loss every GPU object is already gone, so nothing is deleted here. onRestored builds all of it again.
  const onLost = (e) => {
    if (e && typeof e.preventDefault === "function") e.preventDefault();
    s.lost = true;
    stopLoop();
    res = null;
  };
  const onRestored = () => {
    s.lost = false;
    try {
      buildResources();
      uploadInstances();
      uploadExpressions();
      s.error = null;
    } catch (err) {
      s.error = String(err && err.message || err);
      res = null;
    }
    refresh();
  };
  const onVisibility = () => {
    s.hidden = !!(doc && doc.hidden);
    refresh();
  };

  try {
    buildResources();
  } catch (err) {
    s.error = String(err && err.message || err);
    return noopController("gl-init-failed");
  }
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
      s.interior = fillSolidInterior(v.mold);
      const mn = [Infinity, Infinity, Infinity];
      const mx = [-Infinity, -Infinity, -Infinity];
      let dm = 0;
      for (const c of v.mold.cells) {
        mn[0] = Math.min(mn[0], c.x);
        mn[1] = Math.min(mn[1], c.y);
        mn[2] = Math.min(mn[2], c.z);
        mx[0] = Math.max(mx[0], c.x);
        mx[1] = Math.max(mx[1], c.y);
        mx[2] = Math.max(mx[2], c.z);
        dm = Math.max(dm, c.d);
      }
      s.center = mn.map((m, i) => (m + mx[i]) / 2);
      s.radius = Math.max(1e-6, Math.hypot(mx[0] - mn[0], mx[1] - mn[1], mx[2] - mn[2]) / 2 + v.mold.period);
      s.depthMax = dm > 0 ? dm : v.mold.period;
      try { if (res) uploadInstances(); } catch (err) { s.error = String(err && err.message || err); }
      refresh();
      return true;
    },
    loadExpressions(parsedOrBuf) {
      if (s.destroyed) return false;
      const p = parsedOrBuf && parsedOrBuf.data instanceof Uint8Array ? parsedOrBuf : parseExpressionDeltas(parsedOrBuf);
      if (!p) return false;
      s.expr = p;
      try { if (res) uploadExpressions(); } catch (err) { s.error = String(err && err.message || err); }
      return true;
    },
    /** v2.4 Wave C3: a bee / Queen tool call just fired -> one subtle glow + wake ripple through the cells. */
    pulseTool() { if (!s.destroyed) s.toolAt = Date.now(); },
    speakFor(durationMs = 2800) {
      if (s.destroyed) return;
      const d = Math.max(400, Math.min(12000, Number(durationMs) || 2800));
      s.speakUntil = Math.max(s.speakUntil, Date.now() + d);
    },
    setState(state, { poolColor, audioLevel } = {}) {
      if (HEAD_STATES.includes(state)) s.state = state;
      if (poolColor !== undefined) {
        s.pool = Array.isArray(poolColor) && poolColor.length === 3 && poolColor.every(finite) ? poolColor.slice() : hexToRgb(poolColor);
        s.poolMix = s.pool ? 0.45 : 0;
      }
      if (audioLevel !== undefined)
        s.audio = finite(Number(audioLevel)) ? Math.max(0, Math.min(1, Number(audioLevel))) : 0;
    },
    setPalette(name) { if (HEAD_PALETTES[name]) s.palette = name; },
    /** v2.2.2 "Model Sync": feed the active model's provider color ("#rrggbb"; ""/null = default Amber Gold). Returns true when it changed. */
    setModelColor(hex) {
      const next = hexOrNull(hex);
      if (next === s.modelColor) return false;
      s.modelColor = next;
      s.syncPal = modelSyncPalette(next);
      return true;
    },
    /** Live look: { palette, primaryColor, secondaryColor, dotColor, glowColor ("#rrggbb" or ""/null = preset), glowIntensity 0..1.5, breathingWave, modelColor }. */
    setConfig(cfg = {}) {
      const c = cfg && typeof cfg === "object" ? cfg : {};
      if (HEAD_PALETTES[c.palette]) s.palette = c.palette;
      if (HEAD_MATERIALS[c.material]) s.material = c.material;
      if ("primaryColor" in c) s.primaryColor = hexOrNull(c.primaryColor);
      if ("secondaryColor" in c) s.secondaryColor = hexOrNull(c.secondaryColor);
      if ("dotColor" in c) s.dotColor = hexOrNull(c.dotColor);
      if ("glowColor" in c) s.glowColor = hexOrNull(c.glowColor);
      if ("glowIntensity" in c) s.glowIntensity = clampGlow(c.glowIntensity, s.glowIntensity);
      if ("breathingWave" in c) s.breathingWave = c.breathingWave !== false;
      if ("modelColor" in c) api.setModelColor(c.modelColor);
    },
    setQuality(q) {
      if (HEAD_QUALITY[q] && q !== s.quality) {
        s.quality = q;
        try { if (res) uploadInstances(); } catch (err) { s.error = String(err && err.message || err); }
      }
    },
    setOccluded(b) {
      s.occluded = !!b;
      refresh();
    },
    resize(w, h, dpr = 1) {
      const r = Math.max(0.5, Math.min(3, Number(dpr) || 1));
      const nextW = Math.max(1, Math.round((Number(w) || 1) * r));
      const nextH = Math.max(1, Math.round((Number(h) || 1) * r));
      const changed = canvas.width !== nextW || canvas.height !== nextH;
      s.w = nextW;
      s.h = nextH;
      if (!changed) return;
      canvas.width = nextW;
      canvas.height = nextH;
      // Setting canvas.width/height immediately clears the WebGL2 drawing buffer to blank right before
      // browser Paint when called from ResizeObserver! Redraw synchronously in the exact same turn
      // so the browser NEVER composites a cleared empty frame during sidebar or window resizes.
      if (canRun()) {
        const now = typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
        if (!s.t0) s.t0 = now;
        const t = Number.isFinite(s.lastT) ? Math.max(s.lastT, (now - s.t0) / 1000) : (now - s.t0) / 1000;
        s.lastT = t;
        s.lastFrame = now;
        try {
          draw(t);
        } catch (err) {
          s.error = String(err && err.message || err);
          stopLoop();
        }
      }
    },
    start() {
      s.want = true;
      refresh();
    },
    stop() {
      s.want = false;
      stopLoop();
    },
    destroy() {
      if (s.destroyed) return;
      s.destroyed = true;
      stopLoop();
      if (typeof canvas.removeEventListener === "function") {
        canvas.removeEventListener("webglcontextlost", onLost, false);
        canvas.removeEventListener("webglcontextrestored", onRestored, false);
      }
      if (doc && typeof doc.removeEventListener === "function")
        doc.removeEventListener("visibilitychange", onVisibility);
      if (!s.lost) freeResources();
      s.mold = null;
    },
    isRunning: () => canRun(),
    status: () => ({
      running: canRun(), reason: s.destroyed ? "destroyed" : !s.mold ? "no-mold" : s.lost ? "context-lost" : s.occluded ? "occluded" : s.hidden ? "hidden" : !s.want ? "stopped" : "ok",
      webgl2: true, contextLost: s.lost, occluded: s.occluded, hidden: s.hidden,
      quality: s.quality, palette: s.palette, material: s.material, state: s.state, fps: s.fps, cellScale: s.cellScale,
      primaryColor: s.primaryColor, secondaryColor: s.secondaryColor,
      dotColor: s.dotColor, glowColor: s.glowColor, glowIntensity: s.glowIntensity, breathingWave: s.breathingWave,
      modelColor: s.modelColor, colors: (({ base, accent, rim }) => ({ base: [...base], accent: [...accent], rim: [...rim] }))(activePal()),
      cellCount: (s.mold ? s.mold.cells.length : 0) + s.interior.length, interiorCount: s.interior.length, drawnCells: s.counts.slice(), drawCalls: s.drawCalls, error: s.error,
    }),
  };
  return api;
}

/* ---------------------------------------------------------------- Phase 5B: chat backdrop controller */
const moldCache = new Map(); // url -> Promise<mold JSON | null>, fetched once per session
const exprCache = new Map(); // url -> Promise<parsed expr deltas | null>, fetched once per session

// ==== Mold and expression files — fetched once per session, a failure is not kept ====
const defaultFetchJson = (url) => (typeof fetch === "function"
  ? fetch(url).then((r) => (r && r.ok ? r.json() : null))
  : Promise.resolve(null));
const defaultFetchBin = (url) => (typeof fetch === "function"
  ? fetch(url).then((r) => (r && r.ok ? r.arrayBuffer() : null))
  : Promise.resolve(null));

/** Fetch + cache a baked mold once. Resolves null (never rejects) on any failure; failures are not cached. */
export function loadHeadMold(url = AI_HEAD_MOLD_URL, fetchJson = defaultFetchJson) {
  if (moldCache.has(url)) return moldCache.get(url);
  const p = Promise.resolve()
    .then(() => fetchJson(url))
    .then((data) => (validateMoldData(data).ok ? data : null), () => null)
    .then((data) => {
      if (!data) moldCache.delete(url);
      return data;
    });
  moldCache.set(url, p);
  return p;
}
/** Fetch + cache the HMDEX1 3D expression deltas once. Resolves null on failure (never rejects). */
export function loadHeadExprs(url = AI_HEAD_EXPRS_URL, fetchBin = defaultFetchBin) {
  if (exprCache.has(url)) return exprCache.get(url);
  const p = Promise.resolve()
    .then(() => fetchBin(url))
    .then((buf) => parseExpressionDeltas(buf), () => null)
    .then((parsed) => {
      if (!parsed) exprCache.delete(url);
      return parsed;
    });
  exprCache.set(url, p);
  return p;
}
export function clearHeadMoldCache() {
  moldCache.clear();
  exprCache.clear();
}

// 2D mode only has four gentle CSS looks; the richer 3D states fold onto them.
const STATE_2D = Object.freeze({ idle: "idle", waiting: "idle", listening: "thinking", reading: "thinking", thinking: "thinking", working: "working", speaking: "speaking" });

// ==== Backdrop — off, 2D picture or 3D head behind the chat ====
/**
 * Mount the AI head behind the chat (`containerEl` = #view-chat). Never throws; safe no-op without a container.
 * Mode "off" mounts nothing (zero GPU / CPU), "2d" shows one pre-rendered image (matching the preset), "3d" runs the
 * WebGL2 renderer and falls back to "2d" when WebGL2, hardware acceleration, reduced motion or the mold fetch is
 * unavailable. Calling setMode("3d") again after a fallback retries from scratch.
 */
export function createAiHeadBackdrop(containerEl, opts = {}) {
  const o = opts || {};
  const doc = containerEl?.ownerDocument || (typeof document !== "undefined" ? document : null);
  const view = doc?.defaultView || (typeof window !== "undefined" ? window : null);
  const usable = !!(containerEl && doc && typeof doc.createElement === "function");
  const reducedMotion = () => {
    if (typeof o.reducedMotion === "boolean") return o.reducedMotion;
    try { return !!view?.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches; } catch { return false; }
  };
  const validPalette = (p) => !!HEAD_PALETTES[p] || p === AI_HEAD_CUSTOM_PALETTE;
  const s = {
    mode: "off", requested: "off", palette: validPalette(o.palette) ? o.palette : AI_HEAD_DEFAULT_PALETTE,
    material: HEAD_MATERIALS[o.material] ? o.material : AI_HEAD_DEFAULT_MATERIAL,
    primaryColor: hexOrNull(o.primaryColor), secondaryColor: hexOrNull(o.secondaryColor),
    dotColor: hexOrNull(o.dotColor), glowColor: hexOrNull(o.glowColor), glowIntensity: clampGlow(o.glowIntensity), breathingWave: o.breathingWave !== false,
    state: HEAD_STATES.includes(o.state) ? o.state : "idle", audio: 0, speakUntil: 0, modelColor: hexOrNull(o.modelColor),
    animator2d: createHeadAnimator(), anim2dTimer: 0, fade2dRaf: 0, expr2dFrame: "neutral", preloaded2d: new Map(), last2dTone: null,
    layer: null, wrap2d: null, img: null, imgBack: null, canvas: null, head: null, ro: null, io: null, gen: 0, disposed: false, fallbackReason: null,
  };
  const safe = (fn) => { try { return fn(); } catch { return undefined; } };
  const rendererPalette = () => (HEAD_PALETTES[s.palette] ? s.palette : AI_HEAD_DEFAULT_PALETTE);
  // "Model Sync" with a known model color picks the 2D render nearest that color (explicit dot / glow colors still win).
  const toneOf = () => (s.palette === "modelSync" && s.modelColor && !s.glowColor && !s.dotColor ? [null, modelSyncPalette(s.modelColor).modelColor] : [s.palette, s.glowColor || s.dotColor]);
  const imageSrc = () => o.imageUrl || headImageFor(...toneOf());
  const expr2dSrc = (frame) => (o.imageUrl ? o.imageUrl : headExpressionUrl(toneOf()[0], frame, toneOf()[1]));
  const look = () => ({ palette: rendererPalette(), material: s.material, primaryColor: s.primaryColor, secondaryColor: s.secondaryColor, dotColor: s.dotColor, glowColor: s.glowColor, glowIntensity: s.glowIntensity, breathingWave: s.breathingWave, modelColor: s.modelColor });
  function preload2dFrames() {
    if (o.imageUrl || reducedMotion()) return;
    const ImgCtor = view?.Image || (typeof Image === "function" ? Image : null);
    if (!ImgCtor) return;
    for (const ex of AI_HEAD_2D_EXPRESSIONS) {
      const url = expr2dSrc(ex);
      if (s.preloaded2d.has(url)) continue;
      const entry = { ready: false, img: null };
      s.preloaded2d.set(url, entry);
      safe(() => {
        const im = new ImgCtor();
        im.onload = () => { entry.ready = true; };
        im.onerror = () => { entry.ready = false; };
        im.src = url;
        entry.img = im;
      });
    }
  }
  function cancel2dFade() {
    if (s.fade2dRaf) {
      const caf = view?.cancelAnimationFrame || (typeof cancelAnimationFrame === "function" ? cancelAnimationFrame : null);
      if (caf) safe(() => caf(s.fade2dRaf));
      s.fade2dRaf = 0;
    }
    if (s.imgBack?.style) s.imgBack.style.opacity = "0";
    if (s.img?.style) s.img.style.opacity = "";
  }
  function stop2dAnim() {
    if (s.anim2dTimer) {
      clearInterval(s.anim2dTimer);
      s.anim2dTimer = 0;
    }
    cancel2dFade();
    s.expr2dFrame = "neutral";
  }
  function crossfade2d(prevSrc, nextSrc) {
    cancel2dFade();
    s.img.setAttribute("src", nextSrc);
    const raf = view?.requestAnimationFrame || (typeof requestAnimationFrame === "function" ? requestAnimationFrame : null);
    if (!s.imgBack || !prevSrc || !raf || reducedMotion()) return;
    // Both images sit at full opacity (1.0) inside .hc-head-layer[data-hc-mode="2d"] (which holds the single 0.62 group opacity).
    // Fading s.img 0 -> 1 over opaque s.imgBack keeps composite alpha rock-steady at 1.0 * 0.62 (ZERO brightness flash/flicker!).
    s.imgBack.setAttribute("src", prevSrc);
    const tStart = Date.now();
    const dur = 120;
    if (s.imgBack.style) s.imgBack.style.opacity = "1";
    if (s.img.style) s.img.style.opacity = "0";
    const stepFade = () => {
      if (s.disposed || s.mode !== "2d" || !s.img || !s.imgBack) {
        s.fade2dRaf = 0;
        return;
      }
      const u = Math.min(1, (Date.now() - tStart) / dur);
      const ease = u * u * (3 - 2 * u);
      if (u >= 1) {
        s.fade2dRaf = 0;
        if (s.imgBack.style) s.imgBack.style.opacity = "0";
        if (s.img.style) s.img.style.opacity = "";
        return;
      }
      if (s.img.style) s.img.style.opacity = ease.toFixed(3);
      s.fade2dRaf = raf(stepFade);
    };
    s.fade2dRaf = raf(stepFade);
  }
  function tick2dAnim() {
    if (s.disposed || s.mode !== "2d" || !s.img || doc?.hidden) return;
    const now = Date.now();
    const res = s.animator2d.step(now, { state: s.state, audio: s.audio, speakingBurst: now < s.speakUntil });
    s.expr2dFrame = res.frame;
    if (s.layer) {
      s.layer.setAttribute("data-hc-expr", res.frame);
      if (res.speaking) s.layer.setAttribute("data-hc-speaking", "1");
      else s.layer.removeAttribute?.("data-hc-speaking");
    }
    const target = res.frame === "neutral" ? (s.preloaded2d.get(expr2dSrc("neutral"))?.ready ? expr2dSrc("neutral") : imageSrc()) : expr2dSrc(res.frame);
    const entry = s.preloaded2d.get(target);
    const nextSrc = (target === imageSrc() || entry?.ready) ? target : imageSrc();
    const prevSrc = s.img.getAttribute("src");
    if (prevSrc !== nextSrc) crossfade2d(prevSrc, nextSrc);
  }
  function start2dAnim() {
    if (s.anim2dTimer || reducedMotion() || s.mode !== "2d") return;
    preload2dFrames();
    tick2dAnim();
    s.anim2dTimer = setInterval(tick2dAnim, 120);
    s.anim2dTimer.unref?.();
  }

  function ensureLayer() {
    if (s.layer) return s.layer;
    const layer = doc.createElement("div");
    layer.className = "hc-head-layer";
    layer.setAttribute("aria-hidden", "true");
    if (typeof containerEl.prepend === "function")
      containerEl.prepend(layer); // first child: chat content paints above it
    else containerEl.appendChild(layer);
    safe(() => containerEl.classList?.add("hc-head-on"));
    s.layer = layer;
    syncAttrs();
    return layer;
  }
  function removeLayer() {
    if (!s.layer) return;
    safe(() => s.layer.remove());
    safe(() => containerEl.classList?.remove("hc-head-on"));
    s.layer = null;
    s.wrap2d = null;
    s.img = null;
    s.imgBack = null;
    s.canvas = null;
    s.last2dTone = null;
  }
  function syncAttrs() {
    if (!s.layer) return;
    s.layer.setAttribute("data-hc-mode", s.mode);
    s.layer.setAttribute("data-hc-state", STATE_2D[s.state] || "idle");
    s.layer.setAttribute("data-hc-activity", s.state); // v2.4 Wave C3: raw state (waiting / reading cues in 2D CSS)
    s.layer.setAttribute("data-hc-palette", s.palette);
    s.layer.setAttribute("data-hc-wave", s.breathingWave ? "on" : "off");
    const mult = 0.65 + (Math.max(0, Math.min(MAX_GLOW_INTENSITY, s.glowIntensity)) / DEFAULT_GLOW_INTENSITY) * 0.35;
    if (s.layer.style?.setProperty) s.layer.style.setProperty("--hc-2d-glow", mult.toFixed(3));
  }
  function syncImage() {
    if (!s.img) return;
    const toneSrc = imageSrc();
    if (s.mode === "2d") preload2dFrames();
    // Only reset 2D img src when the chosen palette/tone actually changed (never clobber active 2D animation frames on periodic state polls!)
    if (s.mode === "2d" && s.last2dTone === toneSrc) return;
    s.last2dTone = toneSrc;
    const desired = s.mode === "2d" && s.preloaded2d.get(expr2dSrc(s.expr2dFrame))?.ready ? expr2dSrc(s.expr2dFrame) : toneSrc;
    if (s.img.getAttribute("src") !== desired) s.img.setAttribute("src", desired);
    if (s.imgBack && s.imgBack.getAttribute("src") !== desired) s.imgBack.setAttribute("src", desired);
  }
  function showImage() {
    ensureLayer();
    if (s.img) return;
    const wrap = doc.createElement("div");
    wrap.className = "hc-head-2d-wrap";
    wrap.setAttribute("aria-hidden", "true");
    const mkImg = (cls) => {
      const el = doc.createElement("img");
      el.className = cls;
      el.setAttribute("src", imageSrc());
      el.setAttribute("alt", "");
      el.setAttribute("aria-hidden", "true");
      el.setAttribute("draggable", "false");
      el.setAttribute("decoding", "async");
      return el;
    };
    const back = mkImg("hc-head-2d-back");
    if (back.style) back.style.opacity = "0";
    const img = mkImg("hc-head-2d");
    wrap.appendChild(back);
    wrap.appendChild(img);
    s.layer.appendChild(wrap);
    s.wrap2d = wrap;
    s.imgBack = back;
    s.img = img;
    s.last2dTone = imageSrc();
  }
  function hideImage() {
    cancel2dFade();
    if (s.wrap2d) {
      safe(() => s.wrap2d.remove());
      s.wrap2d = null;
    }
    if (s.imgBack) {
      safe(() => s.imgBack.remove());
      s.imgBack = null;
    }
    if (s.img) {
      safe(() => s.img.remove());
      s.img = null;
    }
    s.last2dTone = null;
  }

  // ==== Backdrop: 3D — size and visibility observers, and the way back to 2D (the head never follows the mouse) ====
  function resize() {
    if (!s.head || !s.canvas) return;
    const w = s.canvas.clientWidth || 0;
    const h = s.canvas.clientHeight || 0;
    if (w > 0 && h > 0) s.head.resize(w, h, Math.min(2, Number(view?.devicePixelRatio) || 1));
  }
  function teardown3d() {
    s.gen++;
    if (s.ro) {
      safe(() => s.ro.disconnect());
      s.ro = null;
    }
    if (s.io) {
      safe(() => s.io.disconnect());
      s.io = null;
    }
    if (s.head) {
      safe(() => s.head.destroy());
      s.head = null;
    }
    if (s.canvas) {
      safe(() => s.canvas.remove());
      s.canvas = null;
    }
  }
  function fallback(reason) {
    teardown3d();
    s.fallbackReason = reason;
    s.mode = "2d";
    showImage();
    syncAttrs();
    start2dAnim();
    safe(() => o.onFallback?.(reason));
  }
  function enter3d() {
    ensureLayer();
    showImage(); // placeholder until the mold arrives, so the backdrop never blinks empty
    // Loading takes a while. An answer that belongs to an older start is dropped by comparing this number.
    const gen = ++s.gen;
    const canvas = doc.createElement("canvas");
    canvas.className = "hc-head-canvas";
    canvas.setAttribute("aria-hidden", "true");
    s.layer.appendChild(canvas);
    s.canvas = canvas;
    const head = createHoneycombHead(canvas, {
      quality: HEAD_QUALITY[o.quality] ? o.quality : "high", maxFps: o.maxFps || 60,
      hardwareAcceleration: o.hardwareAcceleration !== false, reducedMotion: reducedMotion(), cellScale: o.cellScale ?? DEFAULT_CELL_SCALE,
      ...look(),
    });
    s.head = head;
    if (!head.status().webgl2) {
      fallback(head.status().reason || "no-webgl2");
      return;
    }
    head.setState(s.state, { audioLevel: s.audio });
    resize();
    const RO = view?.ResizeObserver || (typeof ResizeObserver === "function" ? ResizeObserver : null);
    if (RO) safe(() => {
      s.ro = new RO(() => resize());
      s.ro.observe(canvas);
    });
    const IO = view?.IntersectionObserver || (typeof IntersectionObserver === "function" ? IntersectionObserver : null);
    if (IO) safe(() => {
      s.io = new IO((entries) => {
        const en = entries[entries.length - 1];
        s.head?.setOccluded(!(en && en.isIntersecting));
      });
      s.io.observe(s.layer);
    });
    loadHeadMold(o.moldUrl || AI_HEAD_MOLD_URL, o.fetchJson || defaultFetchJson).then((data) => {
      if (gen !== s.gen || s.disposed || s.head !== head) return;
      if (!data || !head.loadMold(data)) {
        fallback("mold-unavailable");
        return;
      }
      hideImage();
      // Load real rigged facial expression deltas (lip-sync, blink, wink, smile, lip-bite) asynchronously
      loadHeadExprs(o.exprUrl || AI_HEAD_EXPRS_URL, o.fetchBin || defaultFetchBin).then((exprs) => {
        if (gen !== s.gen || s.disposed || s.head !== head || !exprs) return;
        head.loadExpressions(exprs);
      });
    }, () => { if (gen === s.gen && !s.disposed) fallback("mold-unavailable"); });
  }

  function setMode(mode) {
    if (!usable || s.disposed) return "off";
    const m = AI_HEAD_MODES.includes(mode) ? mode : "off";
    // same mode already showing -> nothing to do; a "3d" request that fell back to "2d" is retried cleanly
    if (m === s.requested && m === s.mode) return s.mode;
    s.requested = m;
    s.fallbackReason = null;
    try {
      teardown3d();
      stop2dAnim();
      if (m === "off") {
        s.mode = "off";
        removeLayer();
        return s.mode;
      }
      s.mode = m;
      if (m === "2d") {
        showImage();
        syncAttrs();
        start2dAnim();
        return s.mode;
      }
      syncAttrs();
      enter3d();
    } catch (err) {
      try {
        fallback(String(err && err.message || err));
      } catch {
        s.mode = "off";
        removeLayer();
      }
    }
    return s.mode;
  }

  function applyLook() {
    safe(() => s.head?.setConfig(look()));
    syncImage();
    syncAttrs();
  }

  const api = {
    setMode,
    setPalette(name) {
      if (!validPalette(name) || s.disposed) return;
      s.palette = name;
      applyLook();
    },
    /**
     * One call for everything Options can change: { mode, palette, dotColor, glowColor, glowIntensity (0..1.5), breathingWave }.
     * Look fields update live; the mode only switches when it differs from the requested one (so periodic syncs never
     * re-run a failed 3D start; changing the mode away and back does).
     */
    setConfig(cfg = {}) {
      if (s.disposed) return s.mode;
      const c = cfg && typeof cfg === "object" ? cfg : {};
      if (validPalette(c.palette)) s.palette = c.palette;
      if (HEAD_MATERIALS[c.material]) s.material = c.material;
      if ("primaryColor" in c) s.primaryColor = hexOrNull(c.primaryColor);
      if ("secondaryColor" in c) s.secondaryColor = hexOrNull(c.secondaryColor);
      if ("dotColor" in c) s.dotColor = hexOrNull(c.dotColor);
      if ("glowColor" in c) s.glowColor = hexOrNull(c.glowColor);
      if ("glowIntensity" in c) s.glowIntensity = clampGlow(c.glowIntensity, s.glowIntensity);
      if ("breathingWave" in c) s.breathingWave = c.breathingWave !== false;
      applyLook();
      if ("mode" in c) {
        const m = AI_HEAD_MODES.includes(c.mode) ? c.mode : "off";
        if (m !== s.requested) setMode(m);
      }
      return s.mode;
    },
    setState(state) {
      if (!HEAD_STATES.includes(state) || s.disposed || state === s.state) return;
      s.state = state;
      s.head?.setState(state);
      syncAttrs();
    },
    /** v2.4 Wave C3: a bee / Queen tool call fired: subtle cell ripple in 3D, a short brightness lift in 2D. */
    pulseTool() {
      if (s.disposed) return;
      s.head?.pulseTool?.();
      if (!s.layer) return;
      s.layer.setAttribute("data-hc-pulse", "1");
      clearTimeout(s.pulseTimer);
      s.pulseTimer = setTimeout(() => { s.layer?.removeAttribute?.("data-hc-pulse"); }, TOOL_PULSE_MS);
    },
    setAudio(level) {
      const v = Number(level);
      s.audio = finite(v) ? Math.max(0, Math.min(1, v)) : 0;
      s.head?.setState(s.state, { audioLevel: s.audio });
    },
    /** v2.2.2 "Model Sync": the active model/provider color ("#rrggbb"; ""/null = default Amber Gold). */
    setModelColor(hex) {
      const next = hexOrNull(hex);
      if (s.disposed || next === s.modelColor) return false;
      s.modelColor = next;
      applyLook();
      return true;
    },
    speakFor(durationMs = 2800) {
      if (s.disposed) return;
      const d = Math.max(400, Math.min(12000, Number(durationMs) || 2800));
      s.speakUntil = Math.max(s.speakUntil, Date.now() + d);
      s.head?.speakFor(d);
    },
    getMode: () => s.mode,
    status: () => ({
      mode: s.mode, requested: s.requested, palette: s.palette, material: s.material, state: s.state, expr2d: s.expr2dFrame, fallbackReason: s.fallbackReason,
      primaryColor: s.primaryColor, secondaryColor: s.secondaryColor, modelColor: s.modelColor,
      dotColor: s.dotColor, glowColor: s.glowColor, glowIntensity: s.glowIntensity, breathingWave: s.breathingWave, image: s.img ? s.img.getAttribute("src") : null,
      mounted: !!s.layer, renderer: s.head ? s.head.status() : null,
    }),
    dispose() {
      if (s.disposed) return;
      clearTimeout(s.pulseTimer);
      teardown3d();
      stop2dAnim();
      removeLayer();
      s.disposed = true;
      s.mode = "off";
    },
  };
  if (usable && o.mode) setMode(o.mode);
  return api;
}
