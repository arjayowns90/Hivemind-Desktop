// Seasonal weather + animated critters for Hivemind Desktop (ported from the Hivemind usage-budget overlay).
// Canvas overlay with pointer-events: none: it never blocks a UI click. Seasons (cycled by the top-bar swapper or
// picked in Settings): Off -> Winter -> Spring -> Summer -> Autumn -> Off.
//   - Winter (❄): flake-driven flat doorway snowpack (1/5 in 15m, cap 1/3), cursor scatter, vortex wakes & spindrift,
//                 winter critters and a little pixel snow plow that clears the bank now and then
//   - Spring (🌸): tumbling blossom petals & dandelion fluff, cursor vortex swirls, soft shallow petal drift
//   - Summer (☀): breathing warm diagonal sun rays + glowing golden pollen motes / firefly glints in mouse wakes
//   - Autumn (🍂): tumbling amber / crimson / gold leaves piling into a level leaf bank you can kick & scatter
//   - Off: no animation frame, no timer and no listener at all (0% CPU)
import { createCritters } from "./critters.js";
import { createSnowPlow } from "./snow_plow.js";

const COL_W = 4;
const FILL_SECONDS = 900;     // ~15 minutes to 1/5 height (~25 min to 1/3 cap)
const WIND_PERIOD_S = 900;    // 15-minute gentle wind reversal cycle (~1-2 mph)
const WIND_MAX_PXS = 16;
const FILL_REF_RATIO = 1 / 5;
const MAX_RATIO = 1 / 3;
const MAX_SPRAY = 320;
const MAX_WAKES = 32;
const STATE_KEY = "hmd_season_pack_v1";
const STATE_SAMPLES = 96;
const ROOF_DECAY_S = 0.010;   // gentle continuous settling/thinning so roof piles stay alive, never frozen
const ROOF_MAX_CAP = 17;      // hard ceiling (px) for chat-box roof piles (16-18 px range: clearly visible, no commands bar above)

/** Swapper order. */
export const SEASONS = Object.freeze(["off", "winter", "spring", "summer", "autumn"]);
export const SEASON_ICON = Object.freeze({ off: "❄", winter: "❄", spring: "🌸", summer: "☀", autumn: "🍂" });
export const SEASON_LABEL = Object.freeze({ off: "Off", winter: "Winter", spring: "Spring", summer: "Summer", autumn: "Autumn" });
export const SEASON_TIP = Object.freeze({
  off: "Seasons: Off — click for Winter (snow, plow & winter critters)",
  winter: "Winter — snowfall, doorway snowpack, snow plow & winter critters · click for Spring",
  spring: "Spring — blossom petals, dandelion fluff & spring critters · click for Summer",
  summer: "Summer — warm sunbeams, pollen motes, fireflies & summer critters · click for Autumn",
  autumn: "Autumn — falling leaves, a kickable leaf bank & autumn critters · click to turn Off",
});
export const isSeason = (m) => SEASONS.includes(m);
/** Next state of the top-bar swapper (unknown values restart at Off). */
export const nextSeason = (m) => SEASONS[(SEASONS.indexOf(m) + 1) % SEASONS.length];

const AUTUMN_COLORS = [
  [217, 119, 6],   // amber
  [234, 88, 12],   // burnt orange
  [185, 28, 28],   // russet crimson
  [202, 138, 4],   // warm gold
  [154, 52, 18],   // chestnut
];
const SPRING_COLORS = [
  [255, 209, 224], // cherry pink
  [255, 228, 238], // pale blossom
  [255, 245, 248], // white petal
  [248, 187, 208], // rose petal
];


/**
 * createSeasons(canvas, { initial, onChange }) -> { mode, running, set(mode), cycle(), destroy() }
 * The animation loop, resize / mouse / visibility listeners only exist while a season is on.
 */
export function createSeasons(canvas, { initial = "off", onChange } = {}) {
  const ctx = canvas?.getContext?.("2d") || null;
  canvas?.setAttribute?.("aria-hidden", "true");
  let mode = isSeason(initial) ? initial : "off";
  let raf = 0;
  let running = false;
  const activeSeason = () => mode;

  // Reduced-motion support: disables animation and roof piles when prefers-reduced-motion: reduce is active.
  let reducedMql = null;
  let reducedMotion = false;
  function readReducedMotion() {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
    if (!reducedMql) reducedMql = window.matchMedia("(prefers-reduced-motion: reduce)");
    return Boolean(reducedMql?.matches);
  }
  const onReducedChange = () => {
    const next = readReducedMotion();
    if (next === reducedMotion) return;
    reducedMotion = next;
    if (mode === "off") return;
    if (reducedMotion) {
      stop({ keepMql: true });
      updateCanvas();
    } else {
      start();
      updateCanvas();
    }
  };
  function bindReducedMql() {
    reducedMotion = readReducedMotion();
    reducedMql?.addEventListener?.("change", onReducedChange);
  }
  function unbindReducedMql() {
    reducedMql?.removeEventListener?.("change", onReducedChange);
  }

  let W = 0, H = 0, dpr = 1;
  let cols = 0;
  let heightField = new Float32Array(0);
  let nextField = new Float32Array(0);
  let leafSeeds = new Float32Array(0); // stable color/texture seed per column for autumn/spring piles
  const particles = [];
  const spray = [];
  const wakes = [];

  // Chat-box roof piles: one per visible chat pane (#view-chat and any docked .chatpane).
  // Reuses the same 1D height-field column model (COL_W) as the bottom bank, measured ONLY on resize / layout change.
  const roofs = new Map(); // paneKey -> { key, el, kind, left, top, width, right, rL, rR, cols, field, nextField, seeds, profile }
  let roofDirty = true;
  let roofMeasureCount = 0;
  let roofRo = null;
  let roofMo = null;
  let observedEls = new Set();
  let roofPhase = 0;

  function roofCapFor(season) {
    if (season === "winter") return 17;
    if (season === "autumn") return 16;
    if (season === "spring") return 15;
    return 0; // summer & off do not pile
  }

  function roofCornerGeometry(r, x) {
    const u = Math.max(0, Math.min(r.width, x - r.left));
    const rL = r.rL;
    const rR = r.rR;
    let drop = 0;
    let taper = 1;
    if (rL > 0.5 && u < rL) {
      const dx = rL - u;
      drop = rL - Math.sqrt(Math.max(0, rL * rL - dx * dx));
      const t = Math.max(0, Math.min(1, (u - rL * 0.2) / Math.max(1, rL * 0.8)));
      taper = t * t * (3 - 2 * t);
    } else if (rR > 0.5 && u > r.width - rR) {
      const rem = r.width - u;
      const dx = rR - rem;
      drop = rR - Math.sqrt(Math.max(0, rR * rR - dx * dx));
      const t = Math.max(0, Math.min(1, (rem - rR * 0.2) / Math.max(1, rR * 0.8)));
      taper = t * t * (3 - 2 * t);
    } else {
      const edge = Math.min(u, r.width - u);
      if (edge < 8) {
        const t = Math.max(0, edge / 8);
        taper = t * t * (3 - 2 * t);
      }
    }
    return { baseY: r.top + drop, taper };
  }

  function makeRoofProfile(nCols, seedOffset = 0) {
    const prof = new Float32Array(nCols);
    const p1 = 0.6 + seedOffset * 1.9;
    const p2 = 2.3 + seedOffset * 3.1;
    const p3 = 4.1 + seedOffset * 0.8;
    for (let i = 0; i < nCols; i++) {
      const u = nCols > 1 ? i / (nCols - 1) : 0.5;
      // Distinct soft drifts and lower saddles in [0.22, 1.0] so the outline reads as drifted snow, not a flat bar
      const wave =
        0.5 +
        0.30 * Math.sin(u * Math.PI * 3.2 + p1) +
        0.18 * Math.sin(u * Math.PI * 6.7 + p2) +
        0.12 * Math.cos(u * Math.PI * 11.4 + p3);
      const shaped = Math.pow(Math.max(0, Math.min(1, wave)), 1.25);
      prof[i] = Math.max(0.20, Math.min(1.0, 0.18 + shaped * 0.82));
    }
    return prof;
  }

  function readTopRadii(el, width, height) {
    if (!el || typeof window.getComputedStyle !== "function") return [0, 0];
    try {
      const cs = window.getComputedStyle(el);
      const maxR = Math.max(0, Math.min(width * 0.25, height * 0.5));
      const rL = Math.max(0, Math.min(maxR, parseFloat(cs.borderTopLeftRadius) || 0));
      const rR = Math.max(0, Math.min(maxR, parseFloat(cs.borderTopRightRadius) || 0));
      return [rL, rR];
    } catch {
      return [0, 0];
    }
  }

  function discoverRoofTargets() {
    if (typeof document === "undefined" || typeof document.getElementById !== "function") return [];
    const found = [];
    const consider = (key, paneEl, dockEl, boxEl) => {
      if (!paneEl || paneEl.hidden) return;
      if (typeof paneEl.closest === "function" && paneEl.closest("#panelStore")) return;
      let target = null;
      let kind = "composer";
      if (dockEl && !dockEl.hidden) {
        const panel = dockEl.querySelector?.(".choice-panel");
        if (panel && !panel.hidden) {
          const pr = panel.getBoundingClientRect();
          if (pr.width >= 40 && pr.height >= 16 && pr.bottom > 0 && pr.top < H && pr.right > 0 && pr.left < W) {
            target = panel;
            kind = "choiceDock";
          }
        }
      }
      if (!target && boxEl && !boxEl.hidden) {
        const br = boxEl.getBoundingClientRect();
        if (br.width >= 40 && br.height >= 16 && br.bottom > 0 && br.top < H && br.right > 0 && br.left < W) {
          target = boxEl;
          kind = "composer";
        }
      }
      if (target) {
        const rect = target.getBoundingClientRect();
        const [rL, rR] = readTopRadii(target, rect.width, rect.height);
        found.push({ key, paneEl, dockEl, boxEl, el: target, kind, left: rect.left, top: rect.top, width: rect.width, right: rect.right, rL, rR });
      }
    };
    const mainPane = document.getElementById("view-chat");
    if (mainPane) consider("main", mainPane, document.getElementById("choiceDock"), document.getElementById("composerBox"));
    if (typeof document.querySelectorAll === "function") {
      const panes = document.querySelectorAll(".chatpane");
      for (let i = 0; i < panes.length; i++) {
        const p = panes[i];
        const key = `pane:${p.dataset?.chatThread || i}`;
        consider(key, p, p.querySelector?.(".cp-choice-dock"), p.querySelector?.(".cp-form"));
      }
    }
    return found;
  }

  function syncRoofObservers(targets) {
    if (!running || reducedMotion) return;
    if (typeof ResizeObserver === "function") {
      if (!roofRo) {
        roofRo = new ResizeObserver(() => { roofDirty = true; });
      }
      const nextObserved = new Set();
      const dockRoot = typeof document.getElementById === "function" ? document.getElementById("dock") : null;
      const compWrap = typeof document.getElementById === "function" ? document.getElementById("composerWrap") : null;
      if (dockRoot) nextObserved.add(dockRoot);
      if (compWrap) nextObserved.add(compWrap);
      for (const t of targets) {
        if (t.paneEl) nextObserved.add(t.paneEl);
        if (t.el) nextObserved.add(t.el);
        if (t.dockEl) nextObserved.add(t.dockEl);
        if (t.boxEl) nextObserved.add(t.boxEl);
      }
      for (const el of observedEls) {
        if (!nextObserved.has(el)) { try { roofRo.unobserve(el); } catch {} }
      }
      for (const el of nextObserved) {
        if (!observedEls.has(el)) { try { roofRo.observe(el); } catch {} }
      }
      observedEls = nextObserved;
    }
    if (!roofMo && typeof MutationObserver === "function" && typeof document.getElementById === "function") {
      roofMo = new MutationObserver(() => { roofDirty = true; });
      const dockRoot = document.getElementById("dock");
      if (dockRoot) roofMo.observe(dockRoot, { childList: true });
      const mainPane = document.getElementById("view-chat");
      if (mainPane) roofMo.observe(mainPane, { attributes: true, attributeFilter: ["hidden", "class"] });
      const choiceDock = document.getElementById("choiceDock");
      if (choiceDock) roofMo.observe(choiceDock, { attributes: true, attributeFilter: ["hidden"], childList: true });
      for (const t of targets) {
        if (t.dockEl && t.dockEl !== choiceDock) {
          roofMo.observe(t.dockEl, { attributes: true, attributeFilter: ["hidden"], childList: true });
        }
      }
    }
  }

  function disconnectRoofObservers() {
    if (roofRo) { roofRo.disconnect(); roofRo = null; }
    if (roofMo) { roofMo.disconnect(); roofMo = null; }
    observedEls.clear();
  }

  function measureRoofs() {
    roofDirty = false;
    roofMeasureCount++;
    const targets = discoverRoofTargets();
    const seenKeys = new Set();
    const s = activeSeason();
    const rCap = roofCapFor(s);
    for (let ti = 0; ti < targets.length; ti++) {
      const t = targets[ti];
      seenKeys.add(t.key);
      const nCols = Math.max(2, Math.ceil(t.width / COL_W) + 1);
      const prev = roofs.get(t.key);
      if (prev) {
        const widthChanged = prev.cols !== nCols;
        if (widthChanged) {
          const newField = new Float32Array(nCols);
          const newSeeds = new Float32Array(nCols);
          for (let i = 0; i < nCols; i++) {
            const src = Math.min(prev.cols - 1, Math.round((i / (nCols - 1)) * (prev.cols - 1)));
            newField[i] = Math.min(rCap, prev.field[src]);
            newSeeds[i] = prev.seeds[src];
          }
          prev.cols = nCols;
          prev.field = newField;
          prev.nextField = new Float32Array(nCols);
          prev.seeds = newSeeds;
          prev.profile = makeRoofProfile(nCols, ti * 0.7);
        }
        prev.el = t.el;
        prev.kind = t.kind;
        prev.left = t.left;
        prev.top = t.top;
        prev.width = t.width;
        prev.right = t.right;
        prev.rL = t.rL;
        prev.rR = t.rR;
      } else {
        const seeds = new Float32Array(nCols);
        for (let i = 0; i < nCols; i++) seeds[i] = Math.random();
        roofs.set(t.key, {
          key: t.key,
          el: t.el,
          kind: t.kind,
          left: t.left,
          top: t.top,
          width: t.width,
          right: t.right,
          rL: t.rL,
          rR: t.rR,
          cols: nCols,
          field: new Float32Array(nCols),
          nextField: new Float32Array(nCols),
          seeds,
          profile: makeRoofProfile(nCols, ti * 0.7),
        });
      }
    }
    for (const k of [...roofs.keys()]) {
      if (!seenKeys.has(k)) roofs.delete(k);
    }
    syncRoofObservers(targets);
  }

  function clearRoofs() {
    for (const r of roofs.values()) r.field.fill(0);
  }

  const mouse = { x: -9999, y: -9999, vx: 0, vy: 0, pvx: 0, pvy: 0, active: false, lastMove: 0 };

  function emitPuff(x, y, dir, season, count = 2, strength = 1) {
      if (season === "summer" || season === "off" || spray.length >= MAX_SPRAY) return;
      const isLeaf = season === "autumn";
      const isPetal = season === "spring";
      for (let k = 0; k < count && spray.length < MAX_SPRAY; k++) {
        spray.push({
          kind: isLeaf ? "leaf" : (isPetal ? "petal" : "snow"),
          x: x + (Math.random() - 0.5) * 8,
          y: y - 1 - Math.random() * 3,
          vx: dir * (22 + Math.random() * 44) * strength + (Math.random() - 0.5) * 28,
          vy: -(24 + Math.random() * 48) * strength,
          r: isLeaf ? (3.5 + Math.random() * 2.5) : (isPetal ? (2.5 + Math.random() * 2) : (1.1 + Math.random() * 1.4)),
          rot: Math.random() * Math.PI * 2,
          vrot: (Math.random() - 0.5) * 6,
          flip: Math.random() * Math.PI * 2,
          color: isLeaf
            ? AUTUMN_COLORS[Math.floor(Math.random() * AUTUMN_COLORS.length)]
            : (isPetal ? SPRING_COLORS[Math.floor(Math.random() * SPRING_COLORS.length)] : null),
          mass: 0.25,
          alpha: 0.72 + Math.random() * 0.22,
          life: 0,
        });
      }
  }
  const critters = createCritters({ emitPuff });
  const plow = createSnowPlow({ emitPuff });

  function capFor(season) {
    if (season === "summer" || season === "off") return 0;
    if (season === "spring") return Math.max(18, H * 0.12); // delicate shallow blossom drift
    return Math.max(40, H * MAX_RATIO);                     // 1/3 doorway snow or autumn leaf bank
  }

  function targetCount(season) {
    if (season === "winter") return Math.max(240, Math.min(520, Math.round(W * 0.58)));
    if (season === "autumn") return Math.max(58, Math.min(130, Math.round(W * 0.15)));
    if (season === "spring") return Math.max(70, Math.min(150, Math.round(W * 0.18)));
    if (season === "summer") return Math.max(65, Math.min(135, Math.round(W * 0.16)));
    return 0;
  }

  function spawnParticle(season, randomY = false) {
    const depth = 0.25 + Math.random() * 0.75;
    if (season === "winter") {
      const baseVy = 42 + depth * 56;
      return {
        kind: "snow",
        x: Math.random() * Math.max(1, W),
        y: randomY ? Math.random() * Math.max(1, H) : -4 - Math.random() * 32,
        r: 1.1 + depth * 2.1,
        vx: 0, vy: baseVy, baseVy,
        driftPhase: Math.random() * Math.PI * 2,
        driftAmp: 6 + Math.random() * 14,
        driftFreq: 0.7 + Math.random() * 1.1,
        alpha: 0.42 + depth * 0.54,
        weight: 0.55 + depth * 0.9,
        drag: 1.9 + (1 - depth) * 1.4,
      };
    }
    if (season === "autumn") {
      const baseVy = 26 + depth * 32;
      const col = AUTUMN_COLORS[Math.floor(Math.random() * AUTUMN_COLORS.length)];
      return {
        kind: "leaf",
        x: Math.random() * Math.max(1, W),
        y: randomY ? Math.random() * Math.max(1, H) : -10 - Math.random() * 40,
        r: 4.5 + depth * 4.5,
        vx: 0, vy: baseVy, baseVy,
        rot: Math.random() * Math.PI * 2,
        vrot: (Math.random() - 0.5) * 2.6,
        flip: Math.random() * Math.PI * 2,
        vflip: 1.8 + Math.random() * 2.4,
        driftPhase: Math.random() * Math.PI * 2,
        driftAmp: 22 + Math.random() * 30,
        driftFreq: 1.1 + Math.random() * 1.0,
        color: col,
        alpha: 0.65 + depth * 0.30,
        weight: 0.7 + depth * 0.7,
        drag: 2.2,
      };
    }
    if (season === "spring") {
      const isSeed = Math.random() < 0.22;
      const baseVy = isSeed ? (12 + depth * 16) : (20 + depth * 26);
      const col = SPRING_COLORS[Math.floor(Math.random() * SPRING_COLORS.length)];
      return {
        kind: isSeed ? "seed" : "petal",
        x: Math.random() * Math.max(1, W),
        y: randomY ? Math.random() * Math.max(1, H) : -8 - Math.random() * 36,
        r: isSeed ? (2.0 + depth * 1.8) : (3.0 + depth * 3.0),
        vx: 0, vy: baseVy, baseVy,
        rot: Math.random() * Math.PI * 2,
        vrot: (Math.random() - 0.5) * 2.0,
        flip: Math.random() * Math.PI * 2,
        vflip: 1.6 + Math.random() * 2.0,
        driftPhase: Math.random() * Math.PI * 2,
        driftAmp: 16 + Math.random() * 24,
        driftFreq: 0.9 + Math.random() * 1.0,
        color: col,
        alpha: 0.55 + depth * 0.38,
        weight: isSeed ? 0.15 : (0.5 + depth * 0.5),
        drag: 2.5,
      };
    }
    // Summer: floating sunlit golden pollen motes & occasional warm firefly glint
    const isGlint = Math.random() < 0.20;
    return {
      kind: isGlint ? "glint" : "mote",
      x: Math.random() * Math.max(1, W),
      y: Math.random() * Math.max(1, H),
      r: isGlint ? (1.8 + depth * 1.8) : (0.9 + depth * 1.5),
      vx: 0, vy: 0,
      baseVy: (Math.random() - 0.54) * 10, // lazily drifts up/down in warm air
      driftPhase: Math.random() * Math.PI * 2,
      driftAmp: 8 + Math.random() * 14,
      driftFreq: 0.45 + Math.random() * 0.7,
      alpha: isGlint ? 0.85 : (0.28 + depth * 0.40),
      weight: 0,
      drag: 1.6,
    };
  }

  let lastWallMs = Date.now();
  let lastPersistMs = Date.now();

  function applyElapsedFill(season, elapsedSec) {
    const cap = capFor(season);
    if (cap <= 0 || cols < 2 || elapsedSec <= 0.15) return;
    const clampedSec = Math.min(elapsedSec, FILL_SECONDS * 3);
    const refH = season === "spring" ? cap * 0.6 : Math.max(24, H * FILL_REF_RATIO);
    const addH = (refH / FILL_SECONDS) * clampedSec;
    if (addH <= 0) return;
    for (let i = 0; i < cols; i++) {
      const grain = (Math.random() - 0.5) * Math.min(1.2, addH * 0.15);
      heightField[i] = Math.min(cap, Math.max(0, heightField[i] + addH + grain));
    }
    const passes = Math.min(16, Math.max(1, Math.round(clampedSec / 12)));
    for (let p = 0; p < passes; p++) {
      nextField.set(heightField);
      for (let i = 1; i < cols - 1; i++) {
        heightField[i] = nextField[i] * 0.86 + (nextField[i - 1] + nextField[i + 1]) * 0.07;
      }
      heightField[0] = nextField[0] * 0.93 + nextField[1] * 0.07;
      heightField[cols - 1] = nextField[cols - 1] * 0.93 + nextField[cols - 2] * 0.07;
    }
  }

  function saveStateNow() {
    const s = activeSeason();
    if (cols < 2 || H <= 0) return;
    try {
      const bins = [];
      for (let k = 0; k < STATE_SAMPLES; k++) {
        const idx = Math.min(cols - 1, Math.round((k / (STATE_SAMPLES - 1)) * (cols - 1)));
        bins.push(+(heightField[idx] / H).toFixed(4));
      }
      localStorage.setItem(STATE_KEY, JSON.stringify({
        season: s,
        savedAt: Date.now(),
        bins,
      }));
      lastPersistMs = Date.now();
    } catch {}
  }

  function restoreStateAndCatchUp() {
    const s = activeSeason();
    const cap = capFor(s);
    if (cap <= 0 || cols < 2 || H <= 0) return false;
    try {
      const raw = localStorage.getItem(STATE_KEY);
      if (!raw) return false;
      const st = JSON.parse(raw);
      if (!st || st.season !== s || !Array.isArray(st.bins) || st.bins.length < 2) return false;
      const elapsedSec = Math.max(0, (Date.now() - Number(st.savedAt || 0)) / 1000);
      if (elapsedSec > 86400) return false; // ignore stale >24h
      const n = st.bins.length;
      for (let i = 0; i < cols; i++) {
        const u = (i / (cols - 1)) * (n - 1);
        const a = Math.floor(u), b = Math.min(n - 1, a + 1), t = u - a;
        const norm = (Number(st.bins[a]) || 0) * (1 - t) + (Number(st.bins[b]) || 0) * t;
        heightField[i] = Math.min(cap, Math.max(0, norm * H));
      }
      if (elapsedSec > 0.25) applyElapsedFill(s, elapsedSec);
      lastWallMs = Date.now();
      return true;
    } catch {
      return false;
    }
  }

  function resetSeasonState() {
    const s = activeSeason();
    particles.length = 0;
    spray.length = 0;
    wakes.length = 0;
    critters.reset();
    plow.reset();
    clearRoofs();
    roofDirty = true;
    if (cols > 0) {
      const cap = capFor(s);
      heightField.fill(cap > 0 ? Math.min(4, cap * 0.03) : 0);
    }
    const want = targetCount(s);
    for (let i = 0; i < want; i++) particles.push(spawnParticle(s, true));
    lastWallMs = Date.now();
    saveStateNow();
  }

  function resize() {
    dpr = Math.min(2, window.devicePixelRatio || 1);
    const nW = Math.max(1, window.innerWidth);
    const nH = Math.max(1, window.innerHeight);
    if (nW === W && nH === H) return;
    const oldCols = cols;
    const oldField = heightField;
    const s = activeSeason();
    const oldCap = capFor(s);
    W = nW;
    H = nH;
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    canvas.style.width = W + "px";
    canvas.style.height = H + "px";
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    cols = Math.max(2, Math.ceil(W / COL_W) + 1);
    heightField = new Float32Array(cols);
    nextField = new Float32Array(cols);
    leafSeeds = new Float32Array(cols);
    for (let i = 0; i < cols; i++) leafSeeds[i] = Math.random();

    const newCap = capFor(s);
    if (oldCols > 0 && newCap > 0) {
      const ratio = oldCap > 0 ? newCap / oldCap : 1;
      for (let i = 0; i < cols; i++) {
        const src = Math.min(oldCols - 1, Math.round((i / (cols - 1)) * (oldCols - 1)));
        heightField[i] = Math.min(newCap, oldField[src] * ratio);
      }
    } else if (newCap > 0) {
      if (!restoreStateAndCatchUp()) {
        heightField.fill(Math.min(4, newCap * 0.03));
      }
    }

    const want = targetCount(s);
    while (particles.length < want) particles.push(spawnParticle(s, true));
    if (particles.length > want) particles.length = want;
    roofDirty = true;
  }

  function updateCanvas() {
    const off = mode === "off" || reducedMotion;
    canvas.hidden = off;
    canvas.style.display = off ? "none" : "block";
  }

  function depositInto(field, nCols, col, amount, cap, capAt) {
    if (cap <= 0 || amount <= 0 || nCols < 2) return;
    const k = [0.10, 0.22, 0.36, 0.22, 0.10];
    for (let o = -2; o <= 2; o++) {
      const idx = col + o;
      if (idx < 0 || idx >= nCols) continue;
      const localCap = capAt ? capAt(idx) : cap;
      if (localCap > 0 && field[idx] < localCap) {
        field[idx] = Math.min(localCap, field[idx] + amount * k[o + 2]);
      }
    }
  }

  function depositAt(col, amount, cap) {
    depositInto(heightField, cols, col, amount, cap, null);
  }

  function depositOnRoof(r, col, amount, rCap) {
    if (rCap <= 0 || amount <= 0) return;
    const capAt = (idx) => {
      const x = r.left + Math.min(r.width, idx * COL_W);
      const { taper } = roofCornerGeometry(r, x);
      const drift = 0.92 + 0.08 * Math.sin(roofPhase + idx * 0.17);
      return Math.min(ROOF_MAX_CAP, rCap * taper * r.profile[idx] * drift);
    };
    depositInto(r.field, r.cols, col, amount, rCap, capAt);
  }

  function scatterParticles(mx, my, vx, vy, speed) {
    const hitR = Math.min(46, 20 + speed * 0.45);
    const hitR2 = hitR * hitR;
    const ux = vx / speed;
    const uy = vy / speed;
    const svx = Math.max(-520, Math.min(520, vx * 15));
    const svy = Math.max(-240, Math.min(280, vy * 9));
    for (let i = 0; i < particles.length; i++) {
      const f = particles[i];
      const dx = f.x - mx;
      const dy = f.y - my;
      const d2 = dx * dx + dy * dy;
      if (d2 >= hitR2 || d2 < 0.001) continue;
      const d = Math.sqrt(d2);
      const falloff = 1 - d / hitR;
      const w = falloff * falloff;
      // Part particles slightly around the cursor nose while dragging them along the slipstream
      const cross = dx * (-uy) + dy * ux;
      const side = cross >= 0 ? 1 : -1;
      const bow = (26 + Math.min(95, speed * 3.2)) * w;
      f.vx += (svx * 0.58 * falloff) + (-uy * side * bow * 0.55);
      f.vy += (svy * 0.36 * falloff) + (ux * side * bow * 0.32);
      if (f.vrot !== undefined) f.vrot += side * (2.5 + Math.min(6, speed * 0.14)) * falloff;
    }
  }

  function addWakeNode(x, y, vx, vy, pvx, pvy, speed) {
    if (speed < 5) return;
    const ux = vx / speed;
    const uy = vy / speed;
    const cross = pvx * vy - pvy * vx;
    const spinSign = Math.abs(cross) > 4 ? Math.sign(cross) : (wakes.length % 2 === 0 ? 1 : -1);
    const strength = Math.min(1.0, (speed - 4) / 34);
    const len = Math.min(96, 42 + speed * 1.25);
    const width = Math.min(36, 18 + speed * 0.38);
    const ttl = 0.44 + strength * 0.38;
    wakes.push({
      x, y, ux, uy,
      vx: Math.max(-560, Math.min(560, vx * 16)),
      vy: Math.max(-240, Math.min(280, vy * 9.5)),
      spin: spinSign * (45 + strength * 95),
      len, width, age: 0, ttl,
    });
    if (wakes.length > MAX_WAKES) wakes.shift();
  }

  function interactPile(season, x0, y0, x1, y1, vx, vy) {
    const cap = capFor(season);
    if (cap <= 0 || cols < 2) return;
    const speed = Math.hypot(vx, vy);
    if (speed < 0.8) return;
    // Small physical scoop circle (14..24 px) — never an infinite vertical wall!
    const scoopR = Math.min(24, 14 + speed * 0.14);

    const steps = Math.max(1, Math.min(8, Math.ceil(Math.hypot(x1 - x0, y1 - y0) / 8)));
    const stepScale = 1 / Math.max(1, Math.sqrt(steps));
    for (let s = 1; s <= steps; s++) {
      const t = s / steps;
      const mx = x0 + (x1 - x0) * t;
      const my = y0 + (y1 - y0) * t;
      const cMin = Math.max(0, Math.floor((mx - scoopR) / COL_W));
      const cMax = Math.min(cols - 1, Math.ceil((mx + scoopR) / COL_W));

      for (let i = cMin; i <= cMax; i++) {
        const cx = i * COL_W;
        const dx = cx - mx;
        const absDx = Math.abs(dx);
        if (absDx >= scoopR) continue;
        const surfY = H - heightField[i];
        const halfChord = Math.sqrt(scoopR * scoopR - dx * dx);
        const scoopTop = my - halfChord;
        const scoopBot = my + halfChord;
        // Must actually intersect the snow band [surfY .. H]
        if (scoopBot <= surfY || scoopTop >= H) continue;

        // Overlap height of the small circular scoop inside the snow (capped at the circle's own thickness!)
        const overlapTop = Math.max(surfY, scoopTop);
        const overlapBot = Math.min(H, scoopBot);
        const overlapH = Math.max(0, overlapBot - overlapTop);
        if (overlapH <= 0.4) continue;

        // Undercutting deep under a tall bank removes a local bite so the snow above slumps/falls down,
        // rather than blasting the entire column above the cursor upward like a wall wave!
        const overburden = Math.max(0, scoopTop - surfY);
        const isUndercut = overburden > scoopR * 0.6;
        const bite = Math.min(
          heightField[i],
          overlapH * (isUndercut ? 0.22 : 0.34) * stepScale
        );
        if (bite <= 0.12) continue;

        heightField[i] -= bite;

        // Deposit a soft local rim right beside the scoop (gentle 3-column mound, zero wall spike!)
        const dir = Math.abs(vx) > 1.2 ? Math.sign(vx) : (dx >= 0 ? 1 : -1);
        const pushCols = isUndercut ? 2 : Math.max(2, Math.min(6, Math.round(2 + Math.abs(vx) * 0.06)));
        const lateralKeep = bite * (isUndercut ? 0.28 : 0.46);
        for (let k = -1; k <= 1; k++) {
          const tc = i + dir * pushCols + k;
          if (tc >= 0 && tc < cols) {
            const w = k === 0 ? 0.5 : 0.25;
            heightField[tc] = Math.min(cap * 1.04, heightField[tc] + lateralKeep * w);
          }
        }

        // Local puff particles: gentle tumbling crumbs from top when undercutting, small scoop flick at surface
        if (spray.length < MAX_SPRAY && Math.random() < Math.min(0.55, 0.14 + bite * 0.05)) {
          const isLeaf = season === "autumn";
          const isPetal = season === "spring";
          const ejectBoost = 0.7 + Math.min(1.1, speed * 0.018);
          spray.push({
            kind: isLeaf ? "leaf" : (isPetal ? "petal" : "snow"),
            x: cx + (Math.random() - 0.5) * COL_W,
            y: isUndercut
              ? Math.min(H - 2, surfY + Math.random() * 8) // soft crumbs slumping off the overhanging crest
              : Math.min(H - 2, overlapTop + Math.random() * Math.min(10, overlapH)),
            vx: isUndercut
              ? (Math.random() - 0.5) * 28 + dir * 12
              : vx * 5.5 + dir * (20 + Math.random() * 48) * ejectBoost + (Math.random() - 0.5) * 32,
            vy: isUndercut
              ? (8 + Math.random() * 24) // falls gently downward instead of shooting upward!
              : Math.min(-18, vy * 3.5 - (24 + Math.random() * 58) * ejectBoost),
            r: isLeaf ? (4.5 + Math.random() * 4) : (isPetal ? (3 + Math.random() * 2.5) : (1.3 + Math.random() * 2.2)),
            rot: Math.random() * Math.PI * 2,
            vrot: (Math.random() - 0.5) * 5,
            flip: Math.random() * Math.PI * 2,
            color: isLeaf
              ? AUTUMN_COLORS[Math.floor(Math.random() * AUTUMN_COLORS.length)]
              : (isPetal ? SPRING_COLORS[Math.floor(Math.random() * SPRING_COLORS.length)] : null),
            mass: Math.min(1.6, 0.45 + bite * 0.14),
            alpha: 0.72 + Math.random() * 0.25,
            life: 0,
          });
        }
      }
    }
  }

  const onMouseMove = (ev) => {
    const s = activeSeason();
    if (s === "off") return;
    const nx = ev.clientX;
    const ny = ev.clientY;
    const now = performance.now();
    if (mouse.active && now - mouse.lastMove < 120) {
      mouse.pvx = mouse.vx;
      mouse.pvy = mouse.vy;
      mouse.vx = nx - mouse.x;
      mouse.vy = ny - mouse.y;
      const speed = Math.hypot(mouse.vx, mouse.vy);
      if (speed >= 0.8) {
        scatterParticles(nx, ny, mouse.vx, mouse.vy, speed);
        addWakeNode(nx, ny, mouse.vx, mouse.vy, mouse.pvx, mouse.pvy, speed);
        interactPile(s, mouse.x, mouse.y, nx, ny, mouse.vx, mouse.vy);
      }
    } else {
      mouse.vx = 0;
      mouse.vy = 0;
    }
    mouse.x = nx;
    mouse.y = ny;
    mouse.active = true;
    mouse.lastMove = now;
  };
  const onMouseLeave = () => { mouse.active = false; };
  const onVisibility = () => {
    const s = activeSeason();
    if (document.hidden) {
      lastWallMs = Date.now();
      saveStateNow();
    } else if (s !== "off") {
      const nowMs = Date.now();
      const awaySec = Math.max(0, (nowMs - lastWallMs) / 1000);
      if (awaySec > 0.3) applyElapsedFill(s, awaySec);
      lastWallMs = nowMs;
      lastTs = performance.now();
      saveStateNow();
    }
  };
  const LISTENERS = [
    [() => window, "mousemove", onMouseMove, { passive: true }], [() => window, "mouseleave", onMouseLeave, { passive: true }],
    [() => window, "resize", resize, undefined], [() => document, "visibilitychange", onVisibility, undefined],
    [() => window, "pagehide", saveStateNow, undefined], [() => window, "beforeunload", saveStateNow, undefined],
  ];

  function sampleWindField(px, py) {
    let wx = 0, wy = 0;
    for (let j = 0; j < wakes.length; j++) {
      const w = wakes[j];
      const dx = px - w.x;
      const dy = py - w.y;
      // Anisotropic ribbon aligned with mouse travel direction (ux, uy): crisp narrow stream, not a big zero-G bubble
      const along = dx * w.ux + dy * w.uy;
      const across = -dx * w.uy + dy * w.ux;
      const na = along / w.len;
      const nc = across / w.width;
      const e2 = na * na + nc * nc;
      if (e2 >= 1) continue;
      const lifeFade = 1 - w.age / w.ttl;
      const spatial = 1 - e2;
      const weight = lifeFade * lifeFade * spatial * spatial;
      // Shear curl on the edges of the slipstream (rolls gently inward/outward like real air turbulence)
      const curl = Math.sin(Math.max(-1, Math.min(1, nc)) * Math.PI) * w.spin * 0.45;
      wx += (w.vx * 0.92 + (-w.uy) * curl) * weight;
      wy += (w.vy * 0.78 + w.ux * curl * 0.55) * weight;
    }
    return [
      Math.max(-540, Math.min(540, wx)),
      Math.max(-210, Math.min(260, wy)),
    ];
  }

  function drawLeafOrPetal(p, alphaOverride) {
    const a = alphaOverride !== undefined ? alphaOverride : p.alpha;
    const [r, g, b] = p.color;
    const squash = 0.25 + 0.75 * Math.abs(Math.cos(p.flip || 0));
    ctx.save();
    ctx.translate(p.x, p.y);
    ctx.rotate(p.rot || 0);
    ctx.scale(1, squash);
    ctx.fillStyle = `rgba(${r},${g},${b},${a.toFixed(2)})`;
    ctx.beginPath();
    if (p.kind === "leaf") {
      // Pointed leaf silhouette
      ctx.moveTo(-p.r, 0);
      ctx.quadraticCurveTo(0, -p.r * 0.68, p.r, 0);
      ctx.quadraticCurveTo(0, p.r * 0.68, -p.r, 0);
    } else {
      // Soft rounded cherry blossom petal
      ctx.ellipse(0, 0, p.r, p.r * 0.58, 0, 0, Math.PI * 2);
    }
    ctx.fill();
    ctx.restore();
  }

  function drawSummerRays(tSec) {
    // Warm diagonal crepuscular sunbeams slowly breathing & swaying from upper-right
    const sway = Math.sin((tSec / WIND_PERIOD_S) * Math.PI * 2) * 35 + Math.sin(tSec * 0.22) * 14;
    const rays = [
      { x0: W * 0.76 + sway * 0.6, wTop: 55, wBot: 195, angle: 0.34, phase: 0.0, maxA: 0.085 },
      { x0: W * 0.92 + sway * 0.8, wTop: 75, wBot: 260, angle: 0.38, phase: 1.7, maxA: 0.075 },
      { x0: W * 0.58 + sway * 0.5, wTop: 42, wBot: 165, angle: 0.30, phase: 3.1, maxA: 0.060 },
      { x0: W * 1.04 + sway * 0.7, wTop: 65, wBot: 220, angle: 0.44, phase: 4.5, maxA: 0.065 },
    ];
    ctx.save();
    ctx.globalCompositeOperation = "lighter";
    // Soft warm sun glow in top-right corner
    const glow = ctx.createRadialGradient(W * 0.94, -20, 10, W * 0.94, -20, Math.max(W, H) * 0.55);
    glow.addColorStop(0, "rgba(255, 224, 150, 0.14)");
    glow.addColorStop(0.45, "rgba(255, 210, 120, 0.045)");
    glow.addColorStop(1, "rgba(255, 200, 100, 0)");
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, W, H);

    for (const ray of rays) {
      const pulse = 0.68 + 0.32 * Math.sin(tSec * 0.38 + ray.phase);
      const a = ray.maxA * pulse;
      const dx = -Math.tan(ray.angle) * H * 0.92;
      const g = ctx.createLinearGradient(ray.x0, 0, ray.x0 + dx, H * 0.92);
      g.addColorStop(0, `rgba(255, 232, 165, ${a.toFixed(3)})`);
      g.addColorStop(0.55, `rgba(255, 218, 130, ${(a * 0.42).toFixed(3)})`);
      g.addColorStop(1, "rgba(255, 210, 110, 0)");
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.moveTo(ray.x0 - ray.wTop * 0.5, -10);
      ctx.lineTo(ray.x0 + ray.wTop * 0.5, -10);
      ctx.lineTo(ray.x0 + dx + ray.wBot * 0.5, H * 0.94);
      ctx.lineTo(ray.x0 + dx - ray.wBot * 0.5, H * 0.94);
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();
  }

  function relaxRoof(r, season, dt, rCap) {
    const n = r.cols;
    if (n < 2 || rCap <= 0) return;
    const f = r.field;
    const nf = r.nextField;
    const maxStep = season === "autumn" ? 1.35 : 0.85;
    nf.set(f);
    for (let i = 0; i < n; i++) {
      const h = f[i];
      if (i > 0) {
        const dL = h - f[i - 1];
        if (dL > maxStep) {
          const flow = (dL - maxStep) * 0.28;
          nf[i] -= flow;
          nf[i - 1] += flow;
        }
      }
      if (i < n - 1) {
        const dR = h - f[i + 1];
        if (dR > maxStep) {
          const flow = (dR - maxStep) * 0.28;
          nf[i] -= flow;
          nf[i + 1] += flow;
        }
      }
    }
    const decay = Math.exp(-ROOF_DECAY_S * dt);
    for (let i = 0; i < n; i++) {
      let v = i === 0
        ? nf[0] * 0.92 + nf[1] * 0.08
        : (i === n - 1 ? nf[n - 1] * 0.92 + nf[n - 2] * 0.08 : nf[i] * 0.84 + (nf[i - 1] + nf[i + 1]) * 0.08);
      v *= decay;
      const x = r.left + Math.min(r.width, i * COL_W);
      const { taper } = roofCornerGeometry(r, x);
      const localCap = Math.min(ROOF_MAX_CAP, rCap * taper * r.profile[i]);
      f[i] = v < 0.02 ? 0 : Math.min(localCap, v);
    }
  }

  function drawRoofPiles(season, rCap) {
    if (rCap <= 0 || roofs.size === 0) return;
    for (const r of roofs.values()) {
      const n = r.cols;
      if (n < 2 || r.width < 40) continue;
      let maxH = 0;
      for (let i = 0; i < n; i++) if (r.field[i] > maxH) maxH = r.field[i];
      if (maxH <= 0.25) continue;

      if (season === "winter") {
        // Soft low undulating snow mound following the exact outer rounded top edge
        ctx.save();
        ctx.beginPath();
        const x0 = r.left;
        const g0 = roofCornerGeometry(r, x0);
        ctx.moveTo(x0, g0.baseY - r.field[0]);
        for (let i = 1; i < n; i++) {
          const px = r.left + Math.min(r.width, (i - 1) * COL_W);
          const py = roofCornerGeometry(r, px).baseY - r.field[i - 1];
          const cx = r.left + Math.min(r.width, i * COL_W);
          const cy = roofCornerGeometry(r, cx).baseY - r.field[i];
          ctx.quadraticCurveTo(px, py, (px + cx) * 0.5, (py + cy) * 0.5);
        }
        const xEnd = r.left + r.width;
        const gEnd = roofCornerGeometry(r, xEnd);
        ctx.lineTo(xEnd, gEnd.baseY - r.field[n - 1]);
        // Trace back along the exact outer top border curve so zero pixels enter the box interior
        for (let i = n - 1; i >= 0; i--) {
          const bx = r.left + Math.min(r.width, i * COL_W);
          ctx.lineTo(bx, roofCornerGeometry(r, bx).baseY);
        }
        ctx.closePath();

        // Soft cool shadow rim first (offset glow) so the drift stands out sharply against dark chat backgrounds
        ctx.save();
        ctx.shadowColor = "rgba(150,190,235,0.55)";
        ctx.shadowBlur = 5;
        ctx.shadowOffsetY = -0.5;
        const grad = ctx.createLinearGradient(0, r.top - maxH, 0, r.top + Math.max(r.rL, r.rR) * 0.35 + 1);
        grad.addColorStop(0, "rgba(255,255,255,1)");
        grad.addColorStop(0.45, "rgba(244,250,255,0.99)");
        grad.addColorStop(0.8, "rgba(214,232,252,0.97)");
        grad.addColorStop(1, "rgba(178,204,234,0.95)");
        ctx.fillStyle = grad;
        ctx.fill();
        ctx.restore();

        // Crisp cool contour so the snow mound reads cleanly on both dark and light presets
        ctx.strokeStyle = "rgba(108,146,190,0.70)";
        ctx.lineWidth = 1.0;
        ctx.stroke();

        // Crisp frost highlight along the top crest
        ctx.beginPath();
        let penDown = false;
        for (let i = 0; i < n; i++) {
          const h = r.field[i];
          const cx = r.left + Math.min(r.width, i * COL_W);
          const cy = roofCornerGeometry(r, cx).baseY - h;
          if (h > 0.35) {
            if (!penDown) { ctx.moveTo(cx, cy); penDown = true; }
            else ctx.lineTo(cx, cy);
          } else {
            penDown = false;
          }
        }
        ctx.strokeStyle = "rgba(255,255,255,1)";
        ctx.lineWidth = 1.6;
        ctx.stroke();
        // Sparkle glints on the tallest drifts (stable per column, gently twinkling with the roof phase)
        for (let i = 2; i < n - 2; i += 7) {
          const h = r.field[i];
          if (h < 4) continue;
          const tw = 0.55 + 0.45 * Math.sin(roofPhase * 9 + r.seeds[i] * 12.6);
          if (tw < 0.35) continue;
          const cx = r.left + Math.min(r.width, i * COL_W);
          const cy = roofCornerGeometry(r, cx).baseY - h + 1.6;
          ctx.fillStyle = `rgba(255,255,255,${(0.55 + 0.45 * tw).toFixed(2)})`;
          ctx.fillRect(cx - 0.6, cy - 0.6, 1.3, 1.3);
        }
        ctx.restore();
      } else if (season === "autumn" || season === "spring") {
        // Individual flat stylised leaves (autumn) or blossom petals (spring) lying at rest at varied angles
        const isLeaf = season === "autumn";
        const pal = isLeaf ? AUTUMN_COLORS : SPRING_COLORS;
        const rim = isLeaf ? "rgba(58,22,6,0.62)" : "rgba(196,98,140,0.66)";
        const minH = isLeaf ? 0.55 : 0.6;
        const stackH = isLeaf ? 2.4 : 2.2;
        ctx.save();
        for (let i = 1; i < n - 1; i += 2) {
          const h = r.field[i];
          if (h < minH) continue;
          const s = r.seeds[i];
          // Organic horizontal jitter so resting leaves/petals never look grid-spaced
          const jitterX = (s - 0.5) * COL_W * 2.1;
          const x = Math.max(r.left + 4, Math.min(r.right - 4, r.left + Math.min(r.width, i * COL_W) + jitterX));
          const { baseY, taper } = roofCornerGeometry(r, x);
          if (taper < 0.22) continue;
          // Richer clusters: up to 4 stacked leaves / petals as the pile grows taller
          const layers = Math.max(1, Math.min(4, 1 + Math.floor(h / (stackH * 1.6))));
          for (let layer = 0; layer < layers; layer++) {
            const ls = layer === 0 ? s : ((s * 3.71 + 0.31 * layer + 0.173 * layer * layer) % 1);
            const c = pal[Math.floor(ls * pal.length) % pal.length];
            const len = isLeaf ? (4.5 + ls * 2.7) : (3.3 + ls * 2.0);
            const halfH = isLeaf ? (1.4 + ls * 0.85) : (1.2 + ls * 0.65);
            const ang = (((ls * 7.3) % 1) - 0.5) * (isLeaf ? 0.52 : 0.56);
            const projHalf = halfH + Math.abs(Math.sin(ang)) * len * 0.65;
            const maxLift = Math.max(projHalf, Math.min(rCap - projHalf, h - projHalf * 0.35));
            const lift = layer === 0 ? projHalf : Math.max(projHalf, Math.min(rCap - projHalf, projHalf + Math.min(h - projHalf, maxLift * (0.35 + 0.22 * layer))));
            if (lift + projHalf > rCap + 0.05) continue;
            const py = baseY - lift;
            const px = x + (layer === 0 ? 0 : (ls - 0.5) * 5);
            ctx.save();
            ctx.translate(px, py);
            ctx.rotate(ang);
            ctx.fillStyle = `rgba(${c[0]},${c[1]},${c[2]},${isLeaf ? "1" : "0.98"})`;
            ctx.strokeStyle = rim;
            ctx.lineWidth = 0.8;
            ctx.beginPath();
            if (isLeaf) {
              ctx.moveTo(-len, 0);
              ctx.quadraticCurveTo(0, -halfH * 1.4, len, 0);
              ctx.quadraticCurveTo(0, halfH * 1.4, -len, 0);
            } else {
              ctx.ellipse(0, 0, len, halfH, 0, 0, Math.PI * 2);
            }
            ctx.fill();
            ctx.stroke();
            ctx.restore();
          }
        }
        ctx.restore();
      }
    }
  }

  let lastTs = performance.now();

  function simulateTick(season, dt, tSec, cap, rCap) {
    const ambientWindX = Math.sin((tSec / WIND_PERIOD_S) * Math.PI * 2) * WIND_MAX_PXS;
    roofPhase += dt * 0.05;

    // 1. Step wakes (moving directional wind slipstreams) & light spindrift/leaf kick-up
    for (let j = wakes.length - 1; j >= 0; j--) {
      const w = wakes[j];
      w.age += dt;
      if (w.age >= w.ttl) { wakes.splice(j, 1); continue; }
      w.x += w.vx * 0.34 * dt;
      w.y += w.vy * 0.22 * dt;
      const decay = Math.pow(0.14, dt);
      w.vx *= decay;
      w.vy *= decay;
      w.spin *= decay;
      w.len += 18 * dt;
      w.width += 14 * dt;

      if (cap > 0 && spray.length < MAX_SPRAY && w.y + w.width >= H - cap) {
        const col = Math.max(0, Math.min(cols - 1, Math.round(w.x / COL_W)));
        const surfY = H - heightField[col];
        if (heightField[col] > 3 && Math.abs(w.y - surfY) < w.width * 0.9 && Math.random() < 0.22) {
          const fade = 1 - w.age / w.ttl;
          if (fade > 0.35) {
            heightField[col] = Math.max(0, heightField[col] - 0.30 * fade);
            const isLeaf = season === "autumn";
            const isPetal = season === "spring";
            spray.push({
              kind: isLeaf ? "leaf" : (isPetal ? "petal" : "snow"),
              x: w.x + (Math.random() - 0.5) * 20,
              y: surfY - 1,
              vx: w.vx * 0.62 + (Math.random() - 0.5) * 32,
              vy: -22 - Math.random() * 38 * fade,
              r: isLeaf ? (4.5 + Math.random() * 3.5) : (isPetal ? (3 + Math.random() * 2) : (1.1 + Math.random() * 1.6)),
              rot: Math.random() * Math.PI * 2,
              vrot: (Math.random() - 0.5) * 6,
              flip: Math.random() * Math.PI * 2,
              color: isLeaf
                ? AUTUMN_COLORS[Math.floor(Math.random() * AUTUMN_COLORS.length)]
                : (isPetal ? SPRING_COLORS[Math.floor(Math.random() * SPRING_COLORS.length)] : null),
              mass: 0.32,
              alpha: 0.72 * fade,
              life: 0,
            });
          }
        }
      }
    }

    // Per-landing deposit calibration (1/5 height in 15 min -> 1/3 cap in ~25 min)
    let baseDeposit = 0;
    if (cap > 0 && particles.length > 0) {
      const meanVy = season === "winter" ? 69 : (season === "autumn" ? 42 : 30);
      const expectedLandings = Math.max(1, (particles.length * meanVy) / Math.max(80, H * 0.84));
      const refH = season === "spring" ? cap * 0.6 : Math.max(24, H * FILL_REF_RATIO);
      baseDeposit = (cols * refH) / (FILL_SECONDS * expectedLandings);
    }
    const roofDeposit = rCap > 0 ? (season === "winter" ? 3.6 : (season === "autumn" ? 13 : 26)) : 0;
    const hasRoofs = rCap > 0 && roofs.size > 0;

    // 2. Step particles
    for (let i = 0; i < particles.length; i++) {
      const f = particles[i];
      const prevY = f.y;
      const targetVx = ambientWindX + Math.sin(tSec * f.driftFreq + f.driftPhase) * f.driftAmp;
      const targetVy = season === "summer"
        ? f.baseVy + Math.cos(tSec * f.driftFreq * 0.7 + f.driftPhase) * 6
        : f.baseVy;

      let windVx = 0, windVy = 0;
      if (wakes.length > 0) {
        [windVx, windVy] = sampleWindField(f.x, f.y);
      }

      // Aerodynamic wind coupling: air velocity = ambient + directional wind current,
      // while gravity (targetVy = f.baseVy) ALWAYS acts underneath so flakes stream sideways & settle naturally
      const windMag = Math.hypot(windVx, windVy);
      const gustCouple = Math.min(8.5, windMag * 0.022);
      const relaxX = 1 - Math.exp(-(f.drag + gustCouple) * dt);
      const relaxY = 1 - Math.exp(-(f.drag * 1.45 + gustCouple * 0.52) * dt);
      f.vx += (targetVx + windVx - f.vx) * relaxX;
      f.vy += (targetVy + windVy - f.vy) * relaxY;
      f.x += f.vx * dt;
      f.y += f.vy * dt;
      if (f.rot !== undefined) f.rot += (f.vrot + f.vx * 0.015) * dt;
      if (f.flip !== undefined) f.flip += f.vflip * dt;

      if (season === "summer") {
        if (f.x < -16 || f.x > W + 16 || f.y < -16 || f.y > H + 16) {
          // Respawn fresh at a random edge/interior instead of wrapping Mario-Bros style
          particles[i] = spawnParticle(season, true);
          if (Math.random() < 0.7) {
            particles[i].x = ambientWindX >= 0 ? -8 : W + 8;
            particles[i].y = Math.random() * H;
          }
        }
      } else {
        // No Mario-Bros left<->right screen wrapping: flakes/leaves blown off the sides exit cleanly and respawn fresh at the top
        if (f.x < -16 || f.x > W + 16) {
          particles[i] = spawnParticle(season, false);
          particles[i].vx = ambientWindX;
          continue;
        }
        if (f.y < -48) { f.y = -48; f.vy = Math.abs(f.vy) * 0.3; }

        // Check chat-box roof landing (~70% of non-seed falling particles settle on the roof; the rest drift past)
        if (hasRoofs && f.vy > 0 && f.kind !== "seed" && f.driftPhase > 1.8) {
          let landedRoof = false;
          for (const r of roofs.values()) {
            if (f.x >= r.left + 2 && f.x <= r.right - 2) {
              const rCol = Math.max(0, Math.min(r.cols - 1, Math.round((f.x - r.left) / COL_W)));
              const { baseY, taper } = roofCornerGeometry(r, f.x);
              const rSurfY = baseY - r.field[rCol];
              if (taper > 0.05 && prevY <= rSurfY + 3 && f.y >= rSurfY) {
                depositOnRoof(r, rCol, roofDeposit * f.weight, rCap);
                particles[i] = spawnParticle(season, false);
                particles[i].vx = ambientWindX;
                landedRoof = true;
                break;
              }
            }
          }
          if (landedRoof) continue;
        }

        const col = Math.max(0, Math.min(cols - 1, Math.round(f.x / COL_W)));
        const surfY = H - heightField[col];
        if (f.y >= surfY && f.vy > 0) {
          depositAt(col, baseDeposit * f.weight, cap);
          particles[i] = spawnParticle(season, false);
          particles[i].vx = ambientWindX;
        }
      }
    }

    // 3. Pile relaxation (mass-conserving avalanche slump so undercut snow tumbles smoothly into gaps!)
    if (cap > 0) {
      const maxStep = season === "autumn" ? 2.6 : 1.75;
      for (let pass = 0; pass < 2; pass++) {
        nextField.set(heightField);
        for (let i = 0; i < cols; i++) {
          const h = heightField[i];
          if (h > cap) {
            const excess = (h - cap) * Math.min(0.28, dt * 3.2);
            nextField[i] -= excess;
            if (i > 0) nextField[i - 1] += excess * 0.5;
            if (i < cols - 1) nextField[i + 1] += excess * 0.5;
          }
          if (i > 0) {
            const dL = h - heightField[i - 1];
            if (dL > maxStep) {
              const flow = (dL - maxStep) * 0.30;
              nextField[i] -= flow;
              nextField[i - 1] += flow;
            }
          }
          if (i < cols - 1) {
            const dR = h - heightField[i + 1];
            if (dR > maxStep) {
              const flow = (dR - maxStep) * 0.30;
              nextField[i] -= flow;
              nextField[i + 1] += flow;
            }
          }
        }
        for (let i = 1; i < cols - 1; i++) {
          heightField[i] = nextField[i] * 0.90 + (nextField[i - 1] + nextField[i + 1]) * 0.05;
        }
        heightField[0] = nextField[0] * 0.95 + nextField[1] * 0.05;
        heightField[cols - 1] = nextField[cols - 1] * 0.95 + nextField[cols - 2] * 0.05;
      }
    }
    if (hasRoofs) {
      for (const r of roofs.values()) relaxRoof(r, season, dt, rCap);
    }

    // 4. Step kicked-up spray (particles flung past left/right edges exit permanently!)
    const grav = season === "winter" ? 480 : 260;
    for (let i = spray.length - 1; i >= 0; i--) {
      const p = spray[i];
      p.life += dt;
      let swx = 0, swy = 0;
      if (wakes.length > 0) {
        [swx, swy] = sampleWindField(p.x, p.y);
      }
      p.vx += (ambientWindX + swx * 0.85 - p.vx) * (1 - Math.exp(-2.6 * dt));
      p.vy += (grav + swy * 1.4) * dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      if (p.rot !== undefined) p.rot += (p.vrot || 0) * dt;
      if (p.flip !== undefined) p.flip += 4.2 * dt;

      if (p.x < -14 || p.x > W + 14 || p.y > H + 14 || p.life > 3.6) {
        spray.splice(i, 1);
        continue;
      }
      if (cap > 0 && p.vy > 0 && p.life > 0.08) {
        const col = Math.max(0, Math.min(cols - 1, Math.round(p.x / COL_W)));
        const surfY = H - heightField[col];
        if (p.y >= surfY) {
          depositAt(col, p.mass * 1.1, cap * 1.06);
          spray.splice(i, 1);
        }
      }
    }
  }

  function renderFrame(season, dt, tSec, cap, rCap) {
    // 5. Render
    ctx.clearRect(0, 0, W, H);

    if (season === "summer") drawSummerRays(tSec);

    // Falling / floating particles
    for (let i = 0; i < particles.length; i++) {
      const f = particles[i];
      if (f.kind === "snow") {
        ctx.fillStyle = `rgba(242,248,255,${f.alpha.toFixed(2)})`;
        ctx.beginPath();
        ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
        ctx.fill();
      } else if (f.kind === "leaf" || f.kind === "petal") {
        drawLeafOrPetal(f);
      } else if (f.kind === "seed") {
        // Dandelion fluff tuft
        ctx.strokeStyle = `rgba(255,255,255,${(f.alpha * 0.85).toFixed(2)})`;
        ctx.lineWidth = 0.8;
        ctx.beginPath();
        ctx.moveTo(f.x, f.y);
        ctx.lineTo(f.x - 1.5, f.y + f.r * 1.8);
        ctx.stroke();
        ctx.fillStyle = `rgba(255,252,245,${f.alpha.toFixed(2)})`;
        ctx.beginPath();
        ctx.arc(f.x, f.y, f.r * 0.75, 0, Math.PI * 2);
        ctx.fill();
      } else {
        // Summer golden pollen mote or twinkling firefly glint
        const tw = f.kind === "glint" ? (0.45 + 0.55 * Math.sin(tSec * 2.6 + f.driftPhase)) : 1.0;
        const a = f.alpha * tw;
        if (f.kind === "glint") {
          const rg = ctx.createRadialGradient(f.x, f.y, 0.2, f.x, f.y, f.r * 3.2);
          rg.addColorStop(0, `rgba(255, 244, 180, ${a.toFixed(2)})`);
          rg.addColorStop(1, "rgba(255, 210, 90, 0)");
          ctx.fillStyle = rg;
          ctx.beginPath();
          ctx.arc(f.x, f.y, f.r * 3.2, 0, Math.PI * 2);
          ctx.fill();
        } else {
          ctx.fillStyle = `rgba(255, 236, 175, ${a.toFixed(2)})`;
          ctx.beginPath();
          ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }

    // Chat-box roof piles (outside top edge of visible chat boxes or docked question panels)
    drawRoofPiles(season, rCap);

    // Bottom accumulated bank (Winter snow, Autumn leaf bed, Spring petal drift)
    if (cap > 0) {
      let maxCur = 0;
      for (let i = 0; i < cols; i++) if (heightField[i] > maxCur) maxCur = heightField[i];
      if (maxCur > 0.5) {
        ctx.beginPath();
        ctx.moveTo(0, H);
        ctx.lineTo(0, H - heightField[0]);
        for (let i = 1; i < cols; i++) {
          const px = (i - 1) * COL_W;
          const py = H - heightField[i - 1];
          const cx = i * COL_W;
          const cy = H - heightField[i];
          ctx.quadraticCurveTo(px, py, (px + cx) * 0.5, (py + cy) * 0.5);
        }
        ctx.lineTo(W, H - heightField[cols - 1]);
        ctx.lineTo(W, H);
        ctx.closePath();

        const grad = ctx.createLinearGradient(0, H - maxCur, 0, H);
        if (season === "winter") {
          grad.addColorStop(0, "rgba(255,255,255,0.93)");
          grad.addColorStop(0.22, "rgba(235,244,255,0.87)");
          grad.addColorStop(1, "rgba(205,222,242,0.82)");
        } else if (season === "autumn") {
          grad.addColorStop(0, "rgba(217,119,6,0.88)");
          grad.addColorStop(0.35, "rgba(180,83,9,0.86)");
          grad.addColorStop(1, "rgba(120,42,14,0.88)");
        } else {
          // Spring soft blossom petal drift
          grad.addColorStop(0, "rgba(255,228,238,0.86)");
          grad.addColorStop(0.45, "rgba(248,187,208,0.80)");
          grad.addColorStop(1, "rgba(225,155,182,0.78)");
        }
        ctx.fillStyle = grad;
        ctx.fill();

        // Top highlight rim (frost / warm leaf edge / pale petal edge)
        ctx.beginPath();
        ctx.moveTo(0, H - heightField[0]);
        for (let i = 1; i < cols; i++) {
          const px = (i - 1) * COL_W;
          const py = H - heightField[i - 1];
          const cx = i * COL_W;
          const cy = H - heightField[i];
          ctx.quadraticCurveTo(px, py, (px + cx) * 0.5, (py + cy) * 0.5);
        }
        ctx.lineTo(W, H - heightField[cols - 1]);
        ctx.strokeStyle = season === "winter"
          ? "rgba(255,255,255,0.96)"
          : (season === "autumn" ? "rgba(251,191,36,0.78)" : "rgba(255,245,248,0.92)");
        ctx.lineWidth = 1.6;
        ctx.stroke();

        // Subtle dappled leaf/petal flecks inside the autumn/spring bank so it reads as packed leaves/petals
        if (season === "autumn" || season === "spring") {
          const pal = season === "autumn" ? AUTUMN_COLORS : SPRING_COLORS;
          for (let i = 1; i < cols; i += 3) {
            const h = heightField[i];
            if (h < 5) continue;
            const seed = leafSeeds[i];
            const c = pal[Math.floor(seed * pal.length) % pal.length];
            const yPos = H - h + 3 + (seed * 0.72) * Math.max(2, h - 5);
            ctx.fillStyle = `rgba(${c[0]},${c[1]},${c[2]},0.55)`;
            ctx.beginPath();
            ctx.ellipse(i * COL_W, yPos, season === "autumn" ? 4.2 : 3.0, 2.0, seed * 3.14, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      }
    }

    // Cute pixel-art woodland critters (rabbit chill -> fox chase, badger, squirrel, hedgehog) riding the live bank!
    critters.stepAndDraw(ctx, dt, W, H, heightField, cols, COL_W, season, mouse);
    // Winter only: a pixel snow plow now and then clears the doorway bank (berm + thrown spray).
    if (season === "winter") plow.stepAndDraw(ctx, dt, W, H, heightField, cols, COL_W, cap);

    // Kicked-up spray (snow puffs / swirling leaves / blossom petals)
    for (let i = 0; i < spray.length; i++) {
      const p = spray[i];
      const fade = Math.max(0, 1 - p.life / 3.4);
      if (p.kind === "snow") {
        ctx.fillStyle = `rgba(248,252,255,${(p.alpha * fade).toFixed(2)})`;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
        ctx.fill();
      } else {
        drawLeafOrPetal(p, p.alpha * fade);
      }
    }
  }

  function step(ts) {
    raf = 0;
    if (!running) return;
    raf = requestAnimationFrame(step);
    const season = activeSeason();
    if (season === "off" || reducedMotion || document.hidden) {
      lastTs = ts;
      return;
    }
    const nowWall = Date.now();
    const wallGapSec = (nowWall - lastWallMs) / 1000;
    lastWallMs = nowWall;
    if (W <= 0 || H <= 0) resize();
    if (roofDirty) measureRoofs();
    if (wallGapSec > 0.6) {
      applyElapsedFill(season, wallGapSec);
    }
    const dt = Math.min(0.05, Math.max(0.001, (ts - lastTs) / 1000));
    lastTs = ts;
    const cap = capFor(season);
    const rCap = roofCapFor(season);
    if (nowWall - lastPersistMs >= 3000) saveStateNow();

    const tSec = ts * 0.001;
    simulateTick(season, dt, tSec, cap, rCap);
    renderFrame(season, dt, tSec, cap, rCap);
  }

  function advance(seconds = 1) {
    const season = activeSeason();
    if (!running || season === "off" || reducedMotion || seconds <= 0) return roofState();
    if (W <= 0 || H <= 0) resize();
    if (roofDirty) measureRoofs();
    const cap = capFor(season);
    const rCap = roofCapFor(season);
    const dt = 0.05;
    const ticks = Math.max(1, Math.round(seconds / dt));
    let tSec = lastTs * 0.001;
    for (let k = 0; k < ticks; k++) {
      tSec += dt;
      simulateTick(season, dt, tSec, cap, rCap);
    }
    lastTs = tSec * 1000;
    renderFrame(season, dt, tSec, cap, rCap);
    return roofState();
  }

  function roofState() {
    const season = activeSeason();
    const rCap = roofCapFor(season);
    const list = [];
    for (const r of roofs.values()) {
      let maxH = 0;
      let sum = 0;
      let nonZero = 0;
      let minTopY = Infinity;
      let maxBottomY = -Infinity;
      for (let i = 0; i < r.cols; i++) {
        const h = r.field[i];
        if (h > maxH) maxH = h;
        sum += h;
        if (h > 0.25) {
          nonZero++;
          const x = r.left + Math.min(r.width, i * COL_W);
          const { baseY } = roofCornerGeometry(r, x);
          if (baseY - h < minTopY) minTopY = baseY - h;
          if (baseY > maxBottomY) maxBottomY = baseY;
        }
      }
      list.push({
        key: r.key,
        kind: r.kind,
        targetId: r.el?.id || "",
        left: +r.left.toFixed(1),
        top: +r.top.toFixed(1),
        width: +r.width.toFixed(1),
        right: +r.right.toFixed(1),
        rL: +r.rL.toFixed(1),
        rR: +r.rR.toFixed(1),
        cap: rCap,
        maxHeight: +maxH.toFixed(2),
        avgHeight: +(r.cols > 0 ? sum / r.cols : 0).toFixed(2),
        nonZeroCols: nonZero,
        topY: nonZero > 0 ? +minTopY.toFixed(2) : null,
        bottomY: nonZero > 0 ? +maxBottomY.toFixed(2) : null,
      });
    }
    return {
      active: running && !reducedMotion && season !== "off",
      mode: season,
      reducedMotion,
      measureCount: roofMeasureCount,
      roofs: list,
    };
  }

  function start() {
    if (running || !ctx) return;
    bindReducedMql();
    if (reducedMotion) { updateCanvas(); return; }
    running = true;
    for (const [t, ev, fn, o] of LISTENERS) t().addEventListener(ev, fn, o);
    W = 0; H = 0; // force a fresh fit for the (possibly new) window size
    resize();
    roofDirty = true;
    measureRoofs();
    lastTs = performance.now(); lastWallMs = Date.now();
    raf = requestAnimationFrame(step);
  }
  function stop({ keepMql = false } = {}) {
    if (!keepMql) unbindReducedMql();
    disconnectRoofObservers();
    roofs.clear();
    roofDirty = true;
    if (!running) {
      if (ctx && W > 0 && H > 0) ctx.clearRect(0, 0, W, H);
      return;
    }
    saveStateNow();
    running = false;
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    for (const [t, ev, fn, o] of LISTENERS) t().removeEventListener(ev, fn, o);
    particles.length = 0; spray.length = 0; wakes.length = 0;
    critters.reset(); plow.reset();
    if (ctx && W > 0 && H > 0) ctx.clearRect(0, 0, W, H);
    cols = 0; heightField = new Float32Array(0); nextField = new Float32Array(0); // restored per season on the next start
  }
  function set(next) {
    const m = isSeason(next) ? next : "off";
    reducedMotion = readReducedMotion();
    if (m === mode && (m === "off" || reducedMotion ? !running : running)) { updateCanvas(); return mode; }
    if (m === "off") { stop(); mode = m; } // the outgoing season's bank is saved under its own name first
    else if (!running) { mode = m; start(); }
    else { saveStateNow(); mode = m; resetSeasonState(); }
    updateCanvas();
    try { onChange?.(mode); } catch { /* listener error */ }
    return mode;
  }

  updateCanvas();
  if (mode !== "off") start();

  return {
    get mode() { return mode; },
    get running() { return running; },
    set,
    cycle() { return set(nextSeason(mode)); },
    /** Send the snow plow out right now (Winter only; automation / demo). */
    spawnPlow() { if (mode === "winter" && running) plow.spawnNow(W); return plow.active; },
    /** Deterministically step the simulation forward by `seconds` and render one frame (testing). */
    advance,
    /** Read-only snapshot of active chat-box roof piles (testing / diagnostics). */
    roofState,
    /** Re-measure visible chat-box roofs on demand. */
    refreshRoofs() { roofDirty = true; if (running && !reducedMotion) measureRoofs(); return roofState(); },
    destroy() { stop(); },
  };
}
