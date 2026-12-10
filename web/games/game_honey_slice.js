// Honey Slice - Canvas2D arcade module (see arcade_common.js for the module contract).
// Fruits are tossed up from below; drag the pointer to slice. Three dropped fruits or one bomb ends the run.

import { TWO_PI, clamp, rand, pick, closestPointOnSeg, dist2, drawBanner, drawHud, fillVGradient, createParticles, createPopups } from "./arcade_common.js";

export const meta = { id: "slice", title: "Honey Slice", hint: "Drag to slice, avoid bombs" };

const GRAVITY = 900;
const MAX_MISSES = 3;
const FRUITS = [
  { name: "melon", r: 34, skin: "#16a34a", rind: "#bbf7d0", flesh: "#ef4444", juice: "#f87171", seeds: "#111" },
  { name: "orange", r: 24, skin: "#f97316", rind: "#fed7aa", flesh: "#fb923c", juice: "#fdba74" },
  { name: "apple", r: 23, skin: "#dc2626", rind: "#fef3c7", flesh: "#fef9c3", juice: "#fde68a" },
  { name: "kiwi", r: 21, skin: "#7c5a2b", rind: "#d9f99d", flesh: "#65a30d", juice: "#a3e635", seeds: "#1a1a1a" },
  { name: "lemon", r: 22, skin: "#facc15", rind: "#fef9c3", flesh: "#fde047", juice: "#fef08a" },
  { name: "plum", r: 20, skin: "#7e22ce", rind: "#e9d5ff", flesh: "#f5b942", juice: "#c084fc" },
];

export function create(api) {
  let W = Math.max(1, api?.width || 1), H = Math.max(1, api?.height || 1);
  let hi = safeHi();
  let state = "ready", time = 0, overT = 0, newBest = false;
  let fruits = [], halves = [], splats = [], trail = [];
  let misses = 0, spawnT = 0, level = 0, dragging = false, lastX = 0, lastY = 0;
  let combo = 0, comboT = 0, comboX = 0, comboY = 0, flash = 0, boomT = 0, bombed = false;
  const parts = createParticles(420);
  const pops = createPopups(16);

  const game = {
    score: 0,
    resize(w, h) {
      const nw = Math.max(1, Number(w) || 1), nh = Math.max(1, Number(h) || 1);
      const sx = nw / W, sy = nh / H;
      W = nw; H = nh;
      for (const f of fruits) { f.x *= sx; f.y *= sy; }
      for (const f of halves) { f.x *= sx; f.y *= sy; }
      for (const s of splats) { s.x *= sx; s.y *= sy; }
      trail.length = 0;
    },
    update(dt) {
      dt = clamp(Number(dt) || 0, 0, 0.05);
      time += dt; parts.update(dt); pops.update(dt);
      flash = Math.max(0, flash - dt * 2.5); boomT = Math.max(0, boomT - dt);
      for (let i = trail.length - 1; i >= 0; i--) { trail[i].life -= dt; if (trail[i].life <= 0) trail.splice(i, 1); }
      for (let i = splats.length - 1; i >= 0; i--) { splats[i].life -= dt * 0.35; if (splats[i].life <= 0) splats.splice(i, 1); }
      for (let i = halves.length - 1; i >= 0; i--) {
        const p = halves[i]; p.vy += GRAVITY * dt; p.x += p.vx * dt; p.y += p.vy * dt; p.rot += p.vr * dt;
        if (p.y > H + 80) halves.splice(i, 1);
      }
      if (comboT > 0) { comboT -= dt; if (comboT <= 0) endCombo(); }
      if (state === "ready") { idleToss(dt); stepFruits(dt, false); return; }
      if (state === "over") { overT += dt; stepFruits(dt, false); return; }
      level += dt;
      spawnT -= dt;
      if (spawnT <= 0) {
        const n = clamp(1 + Math.floor(Math.random() * (2 + level / 25)), 1, 6);
        for (let i = 0; i < n; i++) toss(Math.random() < Math.min(0.28, 0.08 + level / 300));
        spawnT = Math.max(0.65, 1.7 - level / 60) * rand(0.8, 1.2);
      }
      stepFruits(dt, true);
    },
    draw(ctx, w, h) {
      if (!ctx) return;
      if ((w && w !== W) || (h && h !== H)) game.resize(w, h);
      if (W < 2 || H < 2) return;
      fillVGradient(ctx, W, H, ["#140d07", "#1f140b", "#0d0906"]);
      ctx.strokeStyle = "rgba(245,185,66,0.05)"; ctx.lineWidth = 2; ctx.beginPath();
      for (let x = 30; x < W; x += 90) { ctx.moveTo(x, 0); ctx.lineTo(x + 14, H); }
      ctx.stroke();
      for (const s of splats) {
        ctx.globalAlpha = Math.min(0.35, s.life * 0.35); ctx.fillStyle = s.color;
        ctx.beginPath(); ctx.arc(s.x, s.y, s.r, 0, TWO_PI); ctx.fill();
        for (const d of s.drops) { ctx.beginPath(); ctx.arc(s.x + d[0], s.y + d[1], d[2], 0, TWO_PI); ctx.fill(); }
      }
      ctx.globalAlpha = 1;
      for (const p of halves) drawHalf(ctx, p);
      for (const f of fruits) f.bomb ? drawBomb(ctx, f) : drawFruit(ctx, f);
      parts.draw(ctx);
      drawTrail(ctx);
      pops.draw(ctx);
      if (flash > 0) { ctx.fillStyle = `rgba(255,240,220,${flash * 0.7})`; ctx.fillRect(0, 0, W, H); }
      drawHud(ctx, W, { score: game.score, hi });
      for (let i = 0; i < MAX_MISSES; i++) {
        const x = W / 2 - 26 + i * 26, on = i < misses;
        ctx.strokeStyle = on ? "#ef4444" : "rgba(255,255,255,0.25)"; ctx.lineWidth = 3;
        ctx.beginPath(); ctx.moveTo(x - 7, 12); ctx.lineTo(x + 7, 26); ctx.moveTo(x + 7, 12); ctx.lineTo(x - 7, 26); ctx.stroke();
      }
      if (state === "ready") drawBanner(ctx, W, H, "Honey Slice", "Press Space or Click to start - drag to slice");
      else if (state === "over") drawBanner(ctx, W, H, bombed ? (newBest ? "Boom! New best!" : "Boom! Game over") : (newBest ? "New best!" : "Game over"), `Score ${game.score}  -  Space / Click / R to restart`);
    },
    onKey(code, down) {
      if (code === "Space" || code === "KeyR") {
        if (down) { if (state === "ready" || code === "KeyR" || (state === "over" && overT > 0.6)) start(); }
        return true;
      }
      return false;
    },
    onPointer(type, x, y) {
      if (!Number.isFinite(x) || !Number.isFinite(y)) { if (type === "up") dragging = false; return; }
      if (type === "down") {
        if (state === "ready") start();
        else if (state === "over") { if (overT > 0.6) start(); return; }
        dragging = true; lastX = x; lastY = y; trail.push({ x, y, life: 0.18 });
      } else if (type === "move" && dragging) {
        if (dist2(x, y, lastX, lastY) < 4) return;
        if (state === "play") slice(lastX, lastY, x, y);
        trail.push({ x, y, life: 0.18 }); if (trail.length > 24) trail.shift();
        lastX = x; lastY = y;
      } else if (type === "up") dragging = false;
    },
    destroy() { fruits = []; halves = []; splats = []; trail = []; parts.clear(); pops.clear(); },
  };

  function safeHi() { try { return Number(api?.readHi?.()) || 0; } catch { return 0; } }
  function start() {
    state = "play"; game.score = 0; misses = 0; level = 0; spawnT = 0.6; overT = 0; newBest = false; boomT = 0; bombed = false;
    fruits = []; halves = []; combo = 0; comboT = 0; parts.clear(); pops.clear();
  }
  function toss(bomb) {
    const type = pick(FRUITS), r = bomb ? 22 : type.r * clamp(Math.min(W, H) / 600, 0.8, 1.25);
    const x = rand(W * 0.15, W * 0.85), y = H + r + 10;
    const apex = rand(H * 0.12, H * 0.45);
    const vy = -Math.sqrt(2 * GRAVITY * Math.max(40, y - apex));
    const flight = (-vy / GRAVITY) * 2;
    const tx = rand(W * 0.2, W * 0.8);
    fruits.push({ x, y, vx: (tx - x) / Math.max(0.5, flight), vy, r, type, bomb, rot: rand(0, TWO_PI), vr: rand(-3, 3), live: true });
  }
  function idleToss(dt) {
    spawnT -= dt;
    if (spawnT <= 0) { toss(false); spawnT = rand(1.1, 1.8); }
  }
  function stepFruits(dt, live) {
    for (let i = fruits.length - 1; i >= 0; i--) {
      const f = fruits[i];
      f.vy += GRAVITY * dt; f.x += f.vx * dt; f.y += f.vy * dt; f.rot += f.vr * dt;
      if (f.bomb && Math.random() < dt * 30) parts.spawn(f.x + Math.cos(f.rot - 1) * f.r, f.y + Math.sin(f.rot - 1) * f.r, { vx: rand(-40, 40), vy: rand(-60, -10), life: 0.3, size: 2, color: pick(["#fde047", "#fb923c", "#fff"]) });
      if (f.vy > 0 && f.y > H + f.r + 20) {
        fruits.splice(i, 1);
        if (live && !f.bomb) {
          misses++; pops.spawn(clamp(f.x, 30, W - 30), H - 24, "MISS", "#ef4444");
          if (misses >= MAX_MISSES) gameOver(false);
        }
      }
    }
  }
  function slice(ax, ay, bx, by) {
    for (let i = fruits.length - 1; i >= 0; i--) {
      const f = fruits[i];
      const c = closestPointOnSeg(f.x, f.y, ax, ay, bx, by);
      if (dist2(c.x, c.y, f.x, f.y) > f.r * f.r) continue;
      fruits.splice(i, 1);
      if (f.bomb) { explodeBomb(f); return; }
      const ang = Math.atan2(by - ay, bx - ax);
      cutFruit(f, ang);
    }
  }
  function cutFruit(f, ang) {
    const nx = -Math.sin(ang), ny = Math.cos(ang);
    for (const side of [1, -1]) halves.push({ x: f.x, y: f.y, vx: f.vx * 0.5 + nx * 110 * side, vy: f.vy * 0.4 + ny * 110 * side - 60, rot: ang + (side < 0 ? Math.PI : 0), vr: rand(-4, 4) + side * 2, r: f.r, type: f.type });
    for (let k = 0; k < 18; k++) {
      const a = rand(0, TWO_PI), s = rand(60, 260);
      parts.spawn(f.x, f.y, { vx: Math.cos(a) * s, vy: Math.sin(a) * s - 80, life: rand(0.4, 0.9), size: rand(2, 5), color: f.type.juice, g: GRAVITY * 0.7 });
    }
    const drops = [];
    for (let k = 0; k < 5; k++) drops.push([rand(-f.r * 1.6, f.r * 1.6), rand(-f.r * 1.6, f.r * 1.6), rand(2, 7)]);
    splats.push({ x: f.x, y: f.y, r: f.r * 0.9, color: f.type.juice, life: 1, drops });
    if (splats.length > 14) splats.shift();
    game.score += 1; combo++; comboT = 0.22; comboX = f.x; comboY = f.y;
    pops.spawn(f.x, f.y - f.r, "+1", f.type.juice);
  }
  function endCombo() {
    if (combo >= 3 && state === "play") { game.score += combo; pops.spawn(clamp(comboX, 60, W - 60), comboY - 30, `${combo} FRUIT COMBO +${combo}`, "#f5b942"); }
    combo = 0;
  }
  function explodeBomb(f) {
    parts.burst(f.x, f.y, 40, "#fb923c", 320); parts.burst(f.x, f.y, 20, "#fff", 200);
    flash = 1; boomT = 1.2; bombed = true; gameOver();
  }
  function gameOver() {
    if (state !== "play") return;
    endCombo();
    state = "over"; overT = 0; dragging = false; newBest = game.score > hi; if (newBest) hi = game.score;
    try { api?.saveHi?.(game.score); } catch { /* ignore */ }
  }
  function drawFruit(ctx, f) {
    ctx.save(); ctx.translate(f.x, f.y); ctx.rotate(f.rot);
    const t = f.type;
    ctx.fillStyle = t.skin; ctx.beginPath(); ctx.arc(0, 0, f.r, 0, TWO_PI); ctx.fill();
    if (t.name === "melon") {
      ctx.strokeStyle = "#14532d"; ctx.lineWidth = 3; ctx.beginPath();
      for (let k = -2; k <= 2; k++) { ctx.moveTo(k * f.r * 0.35, -f.r * 0.9); ctx.quadraticCurveTo(k * f.r * 0.55, 0, k * f.r * 0.35, f.r * 0.9); }
      ctx.stroke();
    }
    ctx.fillStyle = "rgba(255,255,255,0.28)"; ctx.beginPath(); ctx.ellipse(-f.r * 0.35, -f.r * 0.4, f.r * 0.3, f.r * 0.18, -0.6, 0, TWO_PI); ctx.fill();
    if (t.name === "apple" || t.name === "plum") { ctx.strokeStyle = "#57340f"; ctx.lineWidth = 3; ctx.beginPath(); ctx.moveTo(0, -f.r * 0.8); ctx.lineTo(2, -f.r * 1.2); ctx.stroke(); }
    ctx.restore();
  }
  function drawHalf(ctx, p) {
    const t = p.type, r = p.r;
    ctx.save(); ctx.translate(p.x, p.y); ctx.rotate(p.rot);
    ctx.fillStyle = t.skin; ctx.beginPath(); ctx.arc(0, 0, r, 0, Math.PI); ctx.closePath(); ctx.fill();
    ctx.fillStyle = t.rind; ctx.beginPath(); ctx.arc(0, 0, r * 0.88, 0, Math.PI); ctx.closePath(); ctx.fill();
    ctx.fillStyle = t.flesh; ctx.beginPath(); ctx.arc(0, 0, r * 0.78, 0, Math.PI); ctx.closePath(); ctx.fill();
    if (t.seeds) { ctx.fillStyle = t.seeds; for (let k = 0; k < 5; k++) { const a = 0.4 + k * 0.58; ctx.beginPath(); ctx.ellipse(Math.cos(a) * r * 0.45, Math.sin(a) * r * 0.45, 1.6, 3, a, 0, TWO_PI); ctx.fill(); } }
    ctx.restore();
  }
  function drawBomb(ctx, f) {
    ctx.save(); ctx.translate(f.x, f.y);
    ctx.shadowColor = "#ef4444"; ctx.shadowBlur = 10 + Math.sin(time * 14) * 6;
    ctx.fillStyle = "#1f2937"; ctx.beginPath(); ctx.arc(0, 0, f.r, 0, TWO_PI); ctx.fill();
    ctx.shadowBlur = 0; ctx.strokeStyle = "#ef4444"; ctx.lineWidth = 2; ctx.stroke();
    ctx.rotate(f.rot);
    ctx.strokeStyle = "#ef4444"; ctx.lineWidth = 3; ctx.beginPath(); ctx.moveTo(-7, -7); ctx.lineTo(7, 7); ctx.moveTo(7, -7); ctx.lineTo(-7, 7); ctx.stroke();
    ctx.strokeStyle = "#a16207"; ctx.beginPath(); ctx.moveTo(Math.cos(-1) * f.r * 0.8, Math.sin(-1) * f.r * 0.8); ctx.lineTo(Math.cos(-1) * f.r * 1.15, Math.sin(-1) * f.r * 1.15); ctx.stroke();
    ctx.restore();
  }
  function drawTrail(ctx) {
    if (trail.length < 2) return;
    ctx.save(); ctx.lineCap = "round"; ctx.lineJoin = "round";
    ctx.shadowColor = "#f5b942"; ctx.shadowBlur = 12;
    for (let i = 1; i < trail.length; i++) {
      const a = trail[i - 1], b = trail[i], k = i / trail.length;
      ctx.globalAlpha = clamp(b.life / 0.18, 0, 1);
      ctx.strokeStyle = "#fff7d6"; ctx.lineWidth = 1 + k * 6;
      ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
    }
    ctx.restore();
  }

  return game;
}
