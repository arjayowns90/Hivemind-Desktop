// Seasonal Diorama — ambient Canvas2D scene.
// A layered parallax meadow with a honey skep, a tree and foraging bees. Seasons cycle every ~40s
// (spring blossoms, summer, autumn leaves, winter snow) with a slow day/night tint on top.
// Controls: S / Space / click = next season, pointer move = parallax.

import { TWO_PI, clamp, lerp, rand, pick, drawBee, roundRect } from "./arcade_common.js";

export const meta = {
  id: "diorama",
  title: "Seasonal Diorama",
  hint: "S / click to change season, move the pointer to look around",
};

const SEASON_LEN = 40;      // seconds per season
const DAY_LEN = 56;         // seconds per day/night cycle
const NAMES = ["SPRING", "SUMMER", "AUTUMN", "WINTER"];

// Palette per season (RGB triplets).
const PAL = [
  { // spring
    skyTop: [58, 92, 150], skyBot: [236, 196, 170], far: [104, 132, 140], mid: [92, 146, 98], ground: [78, 132, 66],
    grass: [120, 186, 92], foliage: [244, 172, 204], trunk: [86, 60, 46], accent: [255, 214, 230], bloom: 1, beeN: 10,
  },
  { // summer
    skyTop: [38, 86, 160], skyBot: [176, 214, 236], far: [84, 124, 128], mid: [66, 128, 70], ground: [60, 118, 48],
    grass: [96, 168, 64], foliage: [58, 128, 62], trunk: [78, 56, 40], accent: [253, 224, 71], bloom: 1, beeN: 14,
  },
  { // autumn
    skyTop: [62, 64, 112], skyBot: [236, 170, 112], far: [120, 100, 98], mid: [150, 98, 52], ground: [116, 88, 44],
    grass: [170, 132, 64], foliage: [222, 112, 38], trunk: [74, 50, 36], accent: [251, 146, 60], bloom: 0.55, beeN: 6,
  },
  { // winter
    skyTop: [42, 54, 86], skyBot: [176, 190, 212], far: [150, 162, 186], mid: [196, 206, 222], ground: [222, 230, 240],
    grass: [190, 200, 210], foliage: [236, 242, 250], trunk: [70, 58, 54], accent: [224, 242, 254], bloom: 0, beeN: 2,
  },
];

const FLOWER_COLORS = [
  ["#f9a8d4", "#fbcfe8", "#ffffff", "#fde047"],   // spring
  ["#f43f5e", "#f5b942", "#a78bfa", "#38bdf8"],   // summer
  ["#c084fc", "#fb923c", "#facc15", "#e879f9"],   // autumn
  ["#e2e8f0", "#e2e8f0", "#e2e8f0", "#e2e8f0"],   // winter (unused, flowers hidden)
];

const smooth = (e0, e1, x) => { const t = clamp((x - e0) / (e1 - e0), 0, 1); return t * t * (3 - 2 * t); };
const mix = (a, b, t) => [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
const rgb = (c, a = 1) => `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${a})`;
const shade = (c, k) => [c[0] * k, c[1] * k, c[2] * k];

export function create(api) {
  let W = Math.max(0, api?.width || 0), H = Math.max(0, api?.height || 0);
  let time = 0;
  let sf = 0;                 // continuous season position in [0, 4)
  let skipTarget = -1;        // when >= 0, fast-transitioning to this season index
  let dayT = DAY_LEN * 0.18;  // start in the morning
  let px = 0, pxTarget = 0, py = 0, pyTarget = 0;

  // Static layout in normalized coords (0..1), mapped to pixels at draw time.
  const ridges = [
    { base: 0.50, amp: 0.07, f: [1.3, 3.1, 7.2], ph: [0.4, 1.7, 2.9], depth: 0.25, key: "far" },
    { base: 0.60, amp: 0.05, f: [2.1, 4.3, 9.1], ph: [2.2, 0.3, 1.1], depth: 0.5, key: "mid" },
  ];
  const flowers = [];
  for (let i = 0; i < 22; i++) {
    flowers.push({ u: rand(0.04, 0.96), v: rand(0.74, 0.95), ci: i % 4, ph: rand(0, TWO_PI), petals: 5 + (i % 3) });
  }
  // Keep flowers clear of the skep stand.
  for (const f of flowers) if (f.u > 0.68 && f.u < 0.84 && f.v < 0.82) f.v = 0.86 + Math.random() * 0.08;
  flowers.sort((a, b) => a.v - b.v);
  const blades = [];
  for (let i = 0; i < 150; i++) blades.push({ u: Math.random(), v: rand(0.7, 1.0), h: rand(0.018, 0.045), ph: rand(0, TWO_PI) });
  blades.sort((a, b) => a.v - b.v);
  const skyStars = [];
  for (let i = 0; i < 90; i++) skyStars.push({ u: Math.random(), v: Math.random() * 0.5, s: rand(0.6, 1.6), ph: rand(0, TWO_PI) });

  // Tree: recursive branches in normalized units relative to the trunk base.
  const branches = [], tips = [];
  (function grow(x, y, ang, len, depth) {
    const x2 = x + Math.cos(ang) * len, y2 = y + Math.sin(ang) * len;
    branches.push({ x1: x, y1: y, x2, y2, w: Math.max(0.0025, 0.016 * Math.pow(0.66, 5 - depth)) });
    if (depth <= 0) { tips.push({ x: x2, y: y2, r: rand(0.028, 0.045), ph: rand(0, TWO_PI) }); return; }
    grow(x2, y2, ang - rand(0.3, 0.55), len * rand(0.68, 0.8), depth - 1);
    grow(x2, y2, ang + rand(0.3, 0.55), len * rand(0.68, 0.8), depth - 1);
  })(0, 0, -Math.PI / 2, 0.13, 4);

  // Bees (pixel coords).
  const bees = [];
  const HIVE_U = 0.76, HIVE_V = 0.62;
  function makeBee() {
    return { x: 0, y: 0, vx: 0, vy: 0, mode: "inHive", t: rand(0, 3), target: null, visits: 0, flap: Math.random(), ph: rand(0, TWO_PI), active: true };
  }
  for (let i = 0; i < 16; i++) bees.push(makeBee());

  // Seasonal particles (pixel coords, pooled).
  const parts = [];
  for (let i = 0; i < 180; i++) parts.push({ alive: false, x: 0, y: 0, vx: 0, vy: 0, rot: 0, vr: 0, size: 2, kind: 0, life: 0, max: 1, color: "#fff", ph: 0 });
  let spawnAcc = 0;

  const scene = {
    score: 0,
    resize,
    update,
    draw,
    onKey,
    onPointer,
    destroy() { for (const p of parts) p.alive = false; },
  };

  function resize(w, h) {
    const nw = Math.max(0, Number(w) || 0), nh = Math.max(0, Number(h) || 0);
    if (W > 0 && H > 0 && nw > 0 && nh > 0) {
      const kx = nw / W, ky = nh / H;
      for (const b of bees) { b.x *= kx; b.y *= ky; }
      for (const p of parts) { p.x *= kx; p.y *= ky; }
    }
    W = nw; H = nh;
  }

  function nextSeason() {
    const cur = Math.floor(sf);
    skipTarget = cur + 1;
    sf = Math.max(sf, skipTarget - 0.22);
  }

  function onKey(code, down) {
    if (code === "KeyS" || code === "Space" || code === "Enter") { if (down) nextSeason(); return true; }
    return false;
  }

  function onPointer(type, x, y) {
    if (W > 0 && H > 0) { pxTarget = clamp((x / W) * 2 - 1, -1, 1); pyTarget = clamp((y / H) * 2 - 1, -1, 1); }
    if (type === "down") nextSeason();
  }

  // Current season state.
  function seasonState() {
    const cur = Math.floor(sf) % 4, nxt = (cur + 1) % 4;
    const frac = sf - Math.floor(sf);
    const blend = smooth(0.78, 1, frac);
    return { cur, nxt, blend, frac };
  }

  function palette(ss) {
    const A = PAL[ss.cur], B = PAL[ss.nxt], t = ss.blend, o = {};
    for (const k of Object.keys(A)) o[k] = Array.isArray(A[k]) ? mix(A[k], B[k], t) : lerp(A[k], B[k], t);
    return o;
  }

  function flowerPos(f) { return { x: f.u * W + px * 26 * f.v, y: f.v * H }; }
  function hivePos() { return { x: HIVE_U * W + px * 20, y: HIVE_V * H + Math.min(W, H) * 0.03 }; }

  function update(dt) {
    dt = clamp(Number(dt) || 0, 0, 0.05);
    time += dt;
    dayT = (dayT + dt) % DAY_LEN;
    if (skipTarget >= 0) {
      sf += dt * 0.28;
      if (sf >= skipTarget) { sf = skipTarget; skipTarget = -1; }
    } else sf += dt / SEASON_LEN;
    if (sf >= 4) { sf -= 4; if (skipTarget >= 0) skipTarget -= 4; }

    px += (pxTarget - px) * Math.min(1, dt * 3);
    py += (pyTarget - py) * Math.min(1, dt * 3);
    if (W <= 0 || H <= 0) return;

    const ss = seasonState();
    const pal = palette(ss);
    updateBees(dt, pal);
    updateParticles(dt, ss);
  }

  function updateBees(dt, pal) {
    const hv = hivePos();
    const active = Math.round(pal.beeN);
    const bloom = pal.bloom;
    const speed = Math.min(W, H) * 0.32;
    bees.forEach((b, i) => {
      b.active = i < active;
      b.flap = (b.flap + dt * 9) % 1;
      if (b.mode === "inHive") {
        b.x = hv.x; b.y = hv.y;
        b.t -= dt;
        if (b.t <= 0 && b.active) {
          b.mode = "out"; b.visits = 0;
          b.vx = rand(-1, 1) * speed * 0.3; b.vy = -speed * 0.3;
          b.target = bloom > 0.3 ? pick(flowers) : null; b.t = rand(2.5, 4);
        }
        return;
      }
      // Choose destination.
      let tx, ty;
      if (b.mode === "home" || !b.active) { tx = hv.x; ty = hv.y; }
      else if (b.target) { const fp = flowerPos(b.target); tx = fp.x; ty = fp.y - Math.min(W, H) * 0.02; }
      else { tx = hv.x + Math.cos(time * 0.7 + b.ph) * W * 0.07; ty = hv.y - H * 0.08 + Math.sin(time * 1.1 + b.ph) * H * 0.05; }

      const dx = tx - b.x, dy = ty - b.y, d = Math.hypot(dx, dy) || 1;
      if (b.mode === "hover") {
        b.t -= dt;
        b.vx += (dx * 6 - b.vx) * Math.min(1, dt * 4);
        b.vy += (dy * 6 + Math.sin(time * 6 + b.ph) * 20 - b.vy) * Math.min(1, dt * 4);
        if (b.t <= 0) {
          b.visits++;
          if (b.visits >= 3 || bloom < 0.3 || !b.active) b.mode = "home";
          else { b.mode = "out"; b.target = pick(flowers); }
        }
      } else {
        const sp = speed * (b.mode === "home" ? 1.1 : 0.9);
        const wob = Math.sin(time * 3.3 + b.ph) * speed * 0.35;
        const dvx = (dx / d) * sp + (-dy / d) * wob, dvy = (dy / d) * sp + (dx / d) * wob;
        b.vx += (dvx - b.vx) * Math.min(1, dt * 2.2);
        b.vy += (dvy - b.vy) * Math.min(1, dt * 2.2);
        const arrive = Math.min(W, H) * 0.02;
        if (d < arrive) {
          if (b.mode === "home") { b.mode = "inHive"; b.t = rand(1.5, 4); }
          else if (b.target) { b.mode = "hover"; b.t = rand(1.2, 2.6); }
          else { b.t -= dt; if (b.t <= 0) b.mode = "home"; }
        }
        if (!b.target && b.mode === "out") { b.t -= dt; if (b.t <= 0) b.mode = "home"; }
      }
      b.x += b.vx * dt; b.y += b.vy * dt;
      b.x = clamp(b.x, -20, W + 20); b.y = clamp(b.y, -20, H + 20);
      if (!Number.isFinite(b.x) || !Number.isFinite(b.y)) { b.mode = "inHive"; b.t = 1; b.vx = b.vy = 0; }
    });
  }

  function spawnParticle(kind) {
    const p = parts.find((q) => !q.alive);
    if (!p) return;
    p.alive = true; p.kind = kind; p.life = 0; p.ph = rand(0, TWO_PI);
    p.x = rand(-0.05, 1.05) * W; p.y = -10; p.rot = rand(0, TWO_PI); p.vr = rand(-2, 2);
    const s = Math.min(W, H) / 600;
    if (kind === 0) { p.vx = rand(10, 40) * s; p.vy = rand(20, 45) * s; p.size = rand(3, 5) * s; p.max = 14; p.color = pick(["#fbcfe8", "#f9a8d4", "#fff1f2"]); }
    else if (kind === 1) { p.x = rand(0, W); p.y = rand(0.45, 0.95) * H; p.vx = rand(-8, 8) * s; p.vy = rand(-10, 4) * s; p.size = rand(1.4, 2.6) * s; p.max = rand(3, 6); p.color = "#fde68a"; }
    else if (kind === 2) { p.vx = rand(15, 55) * s; p.vy = rand(30, 60) * s; p.size = rand(4, 7) * s; p.max = 14; p.color = pick(["#ea580c", "#f59e0b", "#b45309", "#dc2626"]); }
    else { p.vx = rand(-8, 12) * s; p.vy = rand(25, 55) * s; p.size = rand(1.2, 3.2) * s; p.max = 20; p.color = "#f8fafc"; }
  }

  function updateParticles(dt, ss) {
    const rates = [9, 6, 10, 34];
    const rate = lerp(rates[ss.cur], rates[ss.nxt], ss.blend);
    spawnAcc += rate * dt;
    while (spawnAcc >= 1) {
      spawnAcc -= 1;
      spawnParticle(Math.random() < ss.blend ? ss.nxt : ss.cur);
    }
    const ground = H * 0.98;
    for (const p of parts) {
      if (!p.alive) continue;
      p.life += dt;
      const sway = Math.sin(time * 1.6 + p.ph);
      if (p.kind === 1) { p.x += (p.vx + sway * 6) * dt; p.y += (p.vy + Math.cos(time * 2 + p.ph) * 6) * dt; }
      else { p.x += (p.vx + sway * (p.kind === 3 ? 10 : 24)) * dt; p.y += p.vy * dt; }
      p.rot += p.vr * dt;
      if (p.life > p.max || p.y > ground || p.x > W + 30 || p.x < -30) p.alive = false;
    }
  }

  // ---- Rendering ----
  function ridgePath(ctx, r, shiftX, yOff) {
    const n = 48;
    ctx.beginPath();
    ctx.moveTo(-40, H);
    for (let i = 0; i <= n; i++) {
      const u = i / n;
      let y = r.base;
      for (let k = 0; k < r.f.length; k++) y -= (r.amp / (k + 1)) * Math.sin(u * r.f[k] * Math.PI + r.ph[k]);
      ctx.lineTo(u * (W + 80) - 40 + shiftX, y * H + yOff);
    }
    ctx.lineTo(W + 40, H);
    ctx.closePath();
  }

  function draw(ctx, w, h) {
    if (!ctx) return;
    if ((w && w !== W) || (h && h !== H)) resize(w, h);
    if (W <= 0 || H <= 0) return;

    const ss = seasonState();
    const pal = palette(ss);
    const dayPhase = dayT / DAY_LEN;                          // 0..1
    const sunA = dayPhase * TWO_PI;                           // 0 = sunrise
    const light = clamp(0.5 + 0.62 * Math.sin(sunA), 0, 1);  // 1 = noon, 0 = night
    const dim = 0.35 + 0.65 * light;
    const m = Math.min(W, H);

    // Sky.
    const sky = ctx.createLinearGradient(0, 0, 0, H * 0.7);
    sky.addColorStop(0, rgb(mix([8, 10, 24], pal.skyTop, dim * 0.95)));
    sky.addColorStop(1, rgb(mix([20, 18, 40], pal.skyBot, dim * 0.9)));
    ctx.fillStyle = sky; ctx.fillRect(0, 0, W, H);

    // Stars at night.
    if (light < 0.5) {
      ctx.fillStyle = "#e2e8f0";
      for (const s of skyStars) {
        ctx.globalAlpha = (0.5 - light) * 2 * (0.5 + 0.5 * Math.sin(time * 2 + s.ph));
        ctx.fillRect(s.u * W + px * 4, s.v * H, s.s, s.s);
      }
      ctx.globalAlpha = 1;
    }

    // Sun / moon arcing across the sky.
    const arcX = W * 0.5 - Math.cos(sunA) * W * 0.42 + px * 6;
    const arcY = H * 0.55 - Math.sin(sunA) * H * 0.42;
    const moonX = W * 0.5 + Math.cos(sunA) * W * 0.42 + px * 6;
    const moonY = H * 0.55 + Math.sin(sunA) * H * 0.42;
    if (arcY < H * 0.6) {
      const glow = ctx.createRadialGradient(arcX, arcY, 0, arcX, arcY, m * 0.16);
      glow.addColorStop(0, "rgba(255,226,150,0.55)"); glow.addColorStop(1, "rgba(255,226,150,0)");
      ctx.fillStyle = glow; ctx.fillRect(arcX - m * 0.16, arcY - m * 0.16, m * 0.32, m * 0.32);
      ctx.fillStyle = "#ffe8a8"; ctx.beginPath(); ctx.arc(arcX, arcY, m * 0.035, 0, TWO_PI); ctx.fill();
    }
    if (moonY < H * 0.6) {
      ctx.fillStyle = "rgba(226,232,240,0.9)"; ctx.beginPath(); ctx.arc(moonX, moonY, m * 0.026, 0, TWO_PI); ctx.fill();
      ctx.fillStyle = rgb(mix([8, 10, 24], pal.skyTop, dim * 0.95)); ctx.beginPath(); ctx.arc(moonX + m * 0.011, moonY - m * 0.006, m * 0.023, 0, TWO_PI); ctx.fill();
    }

    // Ridges (parallax).
    for (const r of ridges) {
      ridgePath(ctx, r, px * 30 * r.depth, py * 8 * r.depth);
      ctx.fillStyle = rgb(shade(pal[r.key], dim * (r.key === "far" ? 0.85 : 0.9)));
      ctx.fill();
    }

    // Meadow ground.
    const gy = H * 0.68;
    ctx.beginPath();
    ctx.moveTo(0, H);
    for (let i = 0; i <= 32; i++) {
      const u = i / 32;
      ctx.lineTo(u * W, gy + Math.sin(u * 5.2 + 0.7) * H * 0.018 + py * 4);
    }
    ctx.lineTo(W, H); ctx.closePath();
    const gg = ctx.createLinearGradient(0, gy, 0, H);
    gg.addColorStop(0, rgb(shade(pal.ground, dim)));
    gg.addColorStop(1, rgb(shade(pal.ground, dim * 0.6)));
    ctx.fillStyle = gg; ctx.fill();

    drawTree(ctx, pal, dim, m, ss);
    drawHive(ctx, dim, m, light, ss);

    // Grass blades (sway with wind).
    const grassCol = rgb(shade(pal.grass, dim));
    const bladeCount = Math.round(blades.length * (1 - 0.6 * seasonWeight(ss, 3)));
    ctx.strokeStyle = grassCol; ctx.lineWidth = Math.max(1, m * 0.0025); ctx.lineCap = "round";
    ctx.beginPath();
    for (let i = 0; i < bladeCount; i++) {
      const b = blades[i];
      const bx = b.u * W + px * 22 * b.v, by = b.v * H;
      const sway = Math.sin(time * 1.4 + b.ph + b.u * 4) * b.h * H * 0.35;
      ctx.moveTo(bx, by);
      ctx.quadraticCurveTo(bx + sway * 0.3, by - b.h * H * 0.6, bx + sway, by - b.h * H);
    }
    ctx.stroke();

    // Flowers.
    const bloom = pal.bloom;
    if (bloom > 0.02) {
      for (const f of flowers) {
        const fp = flowerPos(f);
        const sz = m * (0.008 + 0.012 * (f.v - 0.7) / 0.25) * bloom;
        const stemH = m * 0.04 * (0.6 + f.v * 0.4);
        const sway = Math.sin(time * 1.3 + f.ph) * sz * 0.6;
        ctx.strokeStyle = rgb(shade([60, 120, 50], dim)); ctx.lineWidth = Math.max(1, sz * 0.25);
        ctx.beginPath(); ctx.moveTo(fp.x, fp.y); ctx.lineTo(fp.x + sway, fp.y - stemH); ctx.stroke();
        const cx = fp.x + sway, cy = fp.y - stemH;
        const colsA = FLOWER_COLORS[ss.cur], colsB = FLOWER_COLORS[ss.nxt];
        ctx.fillStyle = ss.blend > 0.5 && ss.nxt !== 3 ? colsB[f.ci] : colsA[f.ci];
        ctx.globalAlpha = clamp(dim + 0.15, 0, 1);
        for (let k = 0; k < f.petals; k++) {
          const a = (k / f.petals) * TWO_PI + f.ph;
          ctx.beginPath(); ctx.arc(cx + Math.cos(a) * sz, cy + Math.sin(a) * sz, sz * 0.75, 0, TWO_PI); ctx.fill();
        }
        ctx.fillStyle = "#f5b942";
        ctx.beginPath(); ctx.arc(cx, cy, sz * 0.6, 0, TWO_PI); ctx.fill();
        ctx.globalAlpha = 1;
      }
    }
    // Snow drifts in winter.
    const snowAmt = seasonWeight(ss, 3);
    if (snowAmt > 0.02) {
      ctx.fillStyle = rgb(shade([236, 242, 250], dim), snowAmt * 0.9);
      for (let i = 0; i < 7; i++) {
        const u = (i + 0.5) / 7;
        ctx.beginPath(); ctx.ellipse(u * W + px * 18, H * (0.86 + (i % 3) * 0.04), W * 0.09, H * 0.025, 0, 0, TWO_PI); ctx.fill();
      }
    }

    // Bees.
    const br = clamp(m * 0.012, 4, 9);
    for (const b of bees) {
      if (b.mode === "inHive") continue;
      const rot = clamp(b.vx * 0.002, -0.5, 0.5);
      ctx.save();
      ctx.translate(b.x, b.y);
      if (b.vx < 0) ctx.scale(-1, 1);
      drawBee(ctx, 0, 0, br, { rot: Math.abs(rot), flap: b.flap });
      ctx.restore();
    }

    // Particles.
    for (const p of parts) {
      if (!p.alive) continue;
      const fade = Math.min(1, (p.max - p.life) * 2, p.life * 4);
      if (p.kind === 1) {
        // Pollen by day, fireflies by night.
        const glow = 1 - light;
        ctx.globalAlpha = fade * (0.35 + 0.6 * glow) * (0.6 + 0.4 * Math.sin(time * 5 + p.ph));
        ctx.fillStyle = glow > 0.4 ? "#d9f99d" : p.color;
        ctx.beginPath(); ctx.arc(p.x, p.y, p.size * (1 + glow), 0, TWO_PI); ctx.fill();
      } else if (p.kind === 3) {
        ctx.globalAlpha = fade * 0.9; ctx.fillStyle = p.color;
        ctx.beginPath(); ctx.arc(p.x, p.y, p.size, 0, TWO_PI); ctx.fill();
      } else {
        ctx.globalAlpha = fade * 0.9; ctx.fillStyle = p.color;
        ctx.save(); ctx.translate(p.x, p.y); ctx.rotate(p.rot);
        ctx.beginPath(); ctx.ellipse(0, 0, p.size, p.size * 0.5, 0, 0, TWO_PI); ctx.fill();
        ctx.restore();
      }
    }
    ctx.globalAlpha = 1;

    // Night tint + vignette.
    const night = 1 - light;
    if (night > 0.01) { ctx.fillStyle = `rgba(10,14,40,${night * 0.45})`; ctx.fillRect(0, 0, W, H); }
    const vg = ctx.createRadialGradient(W / 2, H / 2, m * 0.35, W / 2, H / 2, Math.max(W, H) * 0.75);
    vg.addColorStop(0, "rgba(0,0,0,0)"); vg.addColorStop(1, "rgba(4,5,10,0.6)");
    ctx.fillStyle = vg; ctx.fillRect(0, 0, W, H);

    drawLabel(ctx, ss, light);
  }

  function seasonWeight(ss, s) {
    return (ss.cur === s ? 1 - ss.blend : 0) + (ss.nxt === s ? ss.blend : 0);
  }

  function drawTree(ctx, pal, dim, m, ss) {
    const baseX = W * 0.2 + px * 14, baseY = H * 0.74;
    const k = Math.min(H * 1.6, W * 1.1);
    const sway = Math.sin(time * 0.8) * 0.004;
    ctx.strokeStyle = rgb(shade(pal.trunk, dim)); ctx.lineCap = "round";
    for (const b of branches) {
      ctx.lineWidth = Math.max(1, b.w * k);
      const s1 = sway * (-b.y1) * 10, s2 = sway * (-b.y2) * 10;
      ctx.beginPath(); ctx.moveTo(baseX + (b.x1 + s1) * k, baseY + b.y1 * k); ctx.lineTo(baseX + (b.x2 + s2) * k, baseY + b.y2 * k); ctx.stroke();
    }
    // Foliage / blossoms / snow caps (winter keeps a thin layer of snow on the tips).
    const density = 1 - 0.2 * seasonWeight(ss, 2) - 0.55 * seasonWeight(ss, 3);
    ctx.fillStyle = rgb(shade(pal.foliage, dim));
    for (const t of tips) {
      const s = sway * (-t.y) * 10;
      const r = t.r * k * density * (1 + 0.05 * Math.sin(time + t.ph));
      ctx.globalAlpha = 0.85;
      ctx.beginPath(); ctx.arc(baseX + (t.x + s) * k, baseY + t.y * k, Math.max(1, r * 0.5 + m * 0.004), 0, TWO_PI); ctx.fill();
      ctx.beginPath(); ctx.arc(baseX + (t.x + s) * k + r * 0.4, baseY + t.y * k - r * 0.3, Math.max(1, r * 0.4), 0, TWO_PI); ctx.fill();
    }
    ctx.globalAlpha = 1;
  }

  function drawHive(ctx, dim, m, light, ss) {
    const hx = HIVE_U * W + px * 20, hy = HIVE_V * H;
    const s = m * 0.11;
    // Stand.
    ctx.fillStyle = rgb(shade([92, 64, 40], dim));
    ctx.fillRect(hx - s * 0.08, hy + s * 0.55, s * 0.16, H * 0.74 - hy - s * 0.4);
    ctx.fillRect(hx - s * 0.75, hy + s * 0.5, s * 1.5, s * 0.12);
    // Skep: stacked coils, widest at the bottom.
    const rings = 6;
    for (let i = 0; i < rings; i++) {
      const t = i / (rings - 1);
      const rw = s * (0.68 - 0.42 * t * t), y = hy + s * 0.42 - t * s * 0.9;
      ctx.fillStyle = rgb(shade(i % 2 ? [214, 158, 62] : [196, 138, 48], dim));
      ctx.beginPath(); ctx.ellipse(hx, y, rw, s * 0.13, 0, 0, TWO_PI); ctx.fill();
    }
    ctx.fillStyle = rgb(shade([214, 158, 62], dim));
    ctx.beginPath(); ctx.ellipse(hx, hy - s * 0.5, s * 0.22, s * 0.12, 0, 0, TWO_PI); ctx.fill();
    // Snow cap.
    const sw = seasonWeight(ss, 3);
    if (sw > 0.02) {
      ctx.fillStyle = `rgba(241,245,249,${sw * 0.95})`;
      ctx.beginPath(); ctx.ellipse(hx, hy - s * 0.48, s * 0.3, s * 0.12, 0, Math.PI, TWO_PI); ctx.fill();
      ctx.fillRect(hx - s * 0.75, hy + s * 0.47, s * 1.5, s * 0.05);
    }
    // Entrance with warm night glow.
    const ex = hx, ey = hy + s * 0.38;
    const glowA = (1 - light) * 0.8;
    if (glowA > 0.05) {
      ctx.shadowColor = "#f5b942"; ctx.shadowBlur = 14;
      ctx.fillStyle = `rgba(245,185,66,${0.4 + glowA * 0.6})`;
    } else ctx.fillStyle = "#1b1407";
    ctx.beginPath(); ctx.ellipse(ex, ey, s * 0.12, s * 0.07, 0, 0, TWO_PI); ctx.fill();
    ctx.shadowBlur = 0;
  }

  function drawLabel(ctx, ss, light) {
    const name = ss.blend > 0.5 ? NAMES[ss.nxt] : NAMES[ss.cur];
    const tod = light > 0.75 ? "DAY" : light > 0.25 ? (dayT / DAY_LEN < 0.5 ? "MORNING" : "DUSK") : "NIGHT";
    const text = `${name}  -  ${tod}`;
    ctx.font = "700 12px ui-monospace, Consolas, monospace";
    const tw = ctx.measureText(text).width || 100;
    const bw = tw + 28, bh = 30, x = 14, y = 12;
    ctx.fillStyle = "rgba(10,12,16,0.62)";
    roundRect(ctx, x, y, bw, bh, 8); ctx.fill();
    ctx.strokeStyle = "rgba(245,185,66,0.45)"; ctx.lineWidth = 1; ctx.stroke();
    ctx.fillStyle = "#f5b942"; ctx.textAlign = "left"; ctx.textBaseline = "middle";
    ctx.fillText(text, x + 14, y + bh / 2 - 2);
    // Season progress bar.
    const frac = ss.blend > 0.5 ? 0 : ss.frac;
    ctx.fillStyle = "rgba(245,185,66,0.2)"; ctx.fillRect(x + 14, y + bh - 7, bw - 28, 2);
    ctx.fillStyle = "#f5b942"; ctx.fillRect(x + 14, y + bh - 7, (bw - 28) * clamp(frac, 0, 1), 2);
    ctx.fillStyle = "rgba(255,255,255,0.45)"; ctx.font = "500 11px system-ui, 'Segoe UI', sans-serif";
    ctx.fillText("S / click: next season", x + 2, y + bh + 12);
  }

  return scene;
}
