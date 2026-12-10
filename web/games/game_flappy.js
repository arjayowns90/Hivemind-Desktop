// Flappy Bee - Canvas2D arcade module (see arcade_common.js for the module contract).
// Fair pipe generator: each gap centre is clamped within MAX_DY of the previous one and
// spacing is constant, so every layout is beatable. Nectar rings inside some gaps give +3.

import { TWO_PI, clamp, rand, dist2, drawBee, drawBanner, drawHud, fillVGradient, roundRect, createParticles, createPopups } from "./arcade_common.js";

export const meta = { id: "flappy", title: "Flappy Bee", hint: "Space / click to flap" };

const GRAVITY = 1500;
const FLAP_VY = -430;
const PIPE_W = 66;
const SPACING = 270;
const MAX_DY = 140;
const BEE_R = 15;
const GROUND = 44;
const MEDALS = [
  { min: 60, name: "PLATINUM", color: "#c7f0ff" },
  { min: 40, name: "GOLD", color: "#ffd35a" },
  { min: 20, name: "SILVER", color: "#d7dde6" },
  { min: 10, name: "BRONZE", color: "#d08a4a" },
];

function addHex(ctx, cx, cy, r) {
  for (let i = 0; i < 6; i++) {
    const a = (i * Math.PI) / 3 + Math.PI / 6;
    const x = cx + Math.cos(a) * r, y = cy + Math.sin(a) * r;
    if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y);
  }
  ctx.closePath();
}

export function create(api) {
  let W = Math.max(1, api?.width || 1), H = Math.max(1, api?.height || 1);
  let hi = safeHi();
  let state = "ready";
  let beeY = 0, beeVy = 0, flapT = 0, time = 0, overT = 0;
  let pipes = [], spawnDist = 0, lastGapY = 0, scroll = 0;
  let newBest = false, flash = 0;
  const parts = createParticles(200);
  const pops = createPopups(12);
  const stars = [];
  for (let i = 0; i < 60; i++) stars.push({ x: Math.random(), y: Math.random() * 0.75, s: rand(0.6, 1.8), p: rand(0, TWO_PI) });

  const game = {
    score: 0,
    resize(w, h) {
      const nw = Math.max(1, Number(w) || 1), nh = Math.max(1, Number(h) || 1);
      const sy = nh / H;
      W = nw; H = nh;
      beeY = clamp(beeY * sy, BEE_R, floorY() - BEE_R);
      lastGapY *= sy;
      for (const p of pipes) { p.gapY = clamp(p.gapY * sy, 40 + p.gap / 2, Math.max(40 + p.gap / 2, floorY() - 40 - p.gap / 2)); if (p.ring) p.ring.y = p.gapY + p.ring.off; }
      if (state === "ready") beeY = H * 0.45;
    },
    update(dt) {
      dt = clamp(Number(dt) || 0, 0, 0.05);
      time += dt; flapT += dt * (state === "play" ? 5 : 3);
      flash = Math.max(0, flash - dt * 3);
      parts.update(dt); pops.update(dt);
      if (state === "ready") { beeY = H * 0.45 + Math.sin(time * 3) * 10; scroll += 60 * dt; return; }
      if (state === "over") {
        overT += dt;
        if (beeY < floorY() - BEE_R) { beeVy += GRAVITY * dt; beeY = Math.min(floorY() - BEE_R, beeY + beeVy * dt); }
        return;
      }
      const speed = Math.min(265, 174 + game.score * 2.6);
      scroll += speed * dt;
      beeVy = Math.min(beeVy + GRAVITY * dt, 720);
      beeY += beeVy * dt;
      if (beeY < BEE_R) { beeY = BEE_R; beeVy = 0; }
      spawnDist -= speed * dt;
      if (spawnDist <= 0) { spawnPipe(); spawnDist += SPACING; }
      const bx = beeX();
      for (let i = pipes.length - 1; i >= 0; i--) {
        const p = pipes[i];
        p.x -= speed * dt;
        if (p.x + PIPE_W < -10) { pipes.splice(i, 1); continue; }
        if (p.ring && !p.ring.taken) {
          const ry = p.ring.y + Math.sin(time * 4.2 + p.ring.phase) * 7;
          if (dist2(bx, beeY, p.x + PIPE_W / 2, ry) < (BEE_R + 14) ** 2) {
            p.ring.taken = true; game.score += 3;
            parts.burst(p.x + PIPE_W / 2, ry, 18, "#fde68a", 170);
            pops.spawn(p.x + PIPE_W / 2, ry - 20, "+3 NECTAR", "#fde68a");
          }
        }
        if (!p.scored && p.x + PIPE_W < bx - BEE_R) { p.scored = true; game.score += 1; }
        if (bx + BEE_R * 0.8 > p.x && bx - BEE_R * 0.8 < p.x + PIPE_W) {
          if (beeY - BEE_R * 0.8 < p.gapY - p.gap / 2 || beeY + BEE_R * 0.8 > p.gapY + p.gap / 2) return die();
        }
      }
      if (beeY + BEE_R >= floorY()) { beeY = floorY() - BEE_R; return die(); }
      if (Math.random() < dt * 8) parts.spawn(bx - BEE_R, beeY + rand(-4, 4), { vx: -speed * 0.6, vy: rand(-20, 20), life: 0.5, size: 2, color: "rgba(253,224,71,0.8)" });
    },
    draw(ctx, w, h) {
      if (!ctx) return;
      if ((w && w !== W) || (h && h !== H)) game.resize(w, h);
      if (W < 2 || H < 2) return;
      fillVGradient(ctx, W, H, ["#0b0f1c", "#141a2e", "#2a1d12"]);
      for (const s of stars) {
        ctx.globalAlpha = 0.35 + 0.35 * Math.sin(time * 1.5 + s.p);
        ctx.fillStyle = "#fff";
        const sx = ((s.x * W - scroll * 0.05) % W + W) % W;
        ctx.fillRect(sx, s.y * H, s.s, s.s);
      }
      ctx.globalAlpha = 1;
      // far honeycomb silhouettes
      ctx.strokeStyle = "rgba(245,185,66,0.07)"; ctx.lineWidth = 1.5; ctx.beginPath();
      const off = (scroll * 0.25) % 84;
      for (let x = -off - 42; x < W + 84; x += 84) for (let k = 0; k < 3; k++) addHex(ctx, x + (k % 2) * 42, floorY() - 40 - k * 36, 24);
      ctx.stroke();
      for (const p of pipes) drawPipe(ctx, p);
      for (const p of pipes) if (p.ring && !p.ring.taken) {
        const rx = p.x + PIPE_W / 2, ry = p.ring.y + Math.sin(time * 4.2 + p.ring.phase) * 7;
        ctx.save(); ctx.shadowColor = "#fde047"; ctx.shadowBlur = 14;
        ctx.strokeStyle = "#fde68a"; ctx.lineWidth = 4;
        ctx.beginPath(); ctx.ellipse(rx, ry, 11 + Math.sin(time * 6) * 1.5, 14, 0, 0, TWO_PI); ctx.stroke();
        ctx.restore();
      }
      // ground
      ctx.fillStyle = "#1c140a"; ctx.fillRect(0, floorY(), W, H - floorY());
      ctx.fillStyle = "#f5b942"; ctx.fillRect(0, floorY(), W, 3);
      ctx.fillStyle = "rgba(245,185,66,0.18)";
      const go = scroll % 28;
      for (let x = -go; x < W; x += 28) ctx.fillRect(x, floorY() + 10, 14, 4);
      parts.draw(ctx);
      const rot = state === "ready" ? 0 : clamp(beeVy / 900, -0.5, 1.2);
      drawBee(ctx, beeX(), beeY, BEE_R, { rot, flap: flapT });
      pops.draw(ctx);
      if (flash > 0) { ctx.fillStyle = `rgba(255,255,255,${flash * 0.5})`; ctx.fillRect(0, 0, W, H); }
      if (state === "play") {
        ctx.save(); ctx.font = "800 44px system-ui, 'Segoe UI', sans-serif"; ctx.textAlign = "center"; ctx.textBaseline = "top";
        ctx.fillStyle = "rgba(0,0,0,0.35)"; ctx.fillText(String(game.score), W / 2 + 2, 38);
        ctx.fillStyle = "#fff"; ctx.fillText(String(game.score), W / 2, 36); ctx.restore();
      }
      drawHud(ctx, W, { score: game.score, hi });
      if (state === "ready") drawBanner(ctx, W, H, "Flappy Bee", "Press Space or Click to start");
      else if (state === "over") drawOver(ctx);
    },
    onKey(code, down) {
      if (!down) return code === "Space" || code === "ArrowUp" || code === "KeyW" || code === "KeyR";
      if (code === "KeyR") { if (state !== "play") { reset(); flap(); } else reset(); return true; }
      if (code === "Space" || code === "ArrowUp" || code === "KeyW") { press(); return true; }
      return false;
    },
    onPointer(type) { if (type === "down") press(); },
    destroy() { pipes = []; parts.clear(); pops.clear(); },
  };

  function safeHi() { try { return Number(api?.readHi?.()) || 0; } catch { return 0; } }
  function storeHi() { try { api?.saveHi?.(game.score); } catch { /* ignore */ } }
  function floorY() { return Math.max(BEE_R * 4, H - GROUND); }
  function beeX() { return Math.max(BEE_R + 10, W * 0.28); }

  function reset() {
    state = "ready"; game.score = 0; pipes = []; beeY = H * 0.45; beeVy = 0; overT = 0; newBest = false;
    spawnDist = Math.max(120, W - beeX() - 40); lastGapY = floorY() / 2;
    parts.clear(); pops.clear();
  }
  function flap() {
    if (state === "ready") state = "play";
    beeVy = FLAP_VY; flapT = 0;
    parts.burst(beeX() - 6, beeY + 8, 4, "rgba(220,235,255,0.7)", 60, { life: 0.3 });
  }
  function press() {
    if (state === "over") { if (overT > 0.45) { reset(); flap(); } return; }
    flap();
  }
  function die() {
    if (state !== "play") return;
    state = "over"; overT = 0; flash = 1; beeVy = Math.min(beeVy, -120);
    parts.burst(beeX(), beeY, 26, "#f5b942", 220);
    newBest = game.score > hi;
    if (newBest) hi = game.score;
    storeHi();
  }
  function spawnPipe() {
    const gap = Math.max(152, 186 - game.score * 0.7);
    const top = 40 + gap / 2, bottom = Math.max(top, floorY() - 40 - gap / 2);
    const lo = Math.max(top, lastGapY - MAX_DY), hi2 = Math.max(lo, Math.min(bottom, lastGapY + MAX_DY));
    const gapY = clamp(rand(lo, hi2), top, bottom);
    lastGapY = gapY;
    const off = rand(-0.14, 0.14) * gap;
    pipes.push({ x: W + 20, gapY, gap, scored: false, ring: Math.random() < 0.38 ? { off, y: gapY + off, taken: false, phase: rand(0, TWO_PI) } : null });
  }
  function drawPipe(ctx, p) {
    const topH = p.gapY - p.gap / 2, botY = p.gapY + p.gap / 2, fy = floorY();
    for (const [y, hh] of [[-6, topH + 6], [botY, fy - botY]]) {
      if (hh <= 0) continue;
      ctx.fillStyle = "#6b4410"; roundRect(ctx, p.x, y, PIPE_W, hh, 6); ctx.fill();
      ctx.save(); roundRect(ctx, p.x, y, PIPE_W, hh, 6); ctx.clip();
      ctx.fillStyle = "rgba(245,185,66,0.85)"; ctx.beginPath();
      const r = 10, dx = r * Math.sqrt(3), dy = r * 1.5;
      let row = 0;
      for (let yy = y + 4; yy < y + hh + r; yy += dy, row++) for (let xx = p.x + (row % 2 ? dx / 2 : 0) - dx / 2; xx < p.x + PIPE_W + dx; xx += dx) addHex(ctx, xx, yy, r - 1.6);
      ctx.fill();
      ctx.fillStyle = "rgba(255,255,255,0.12)"; ctx.fillRect(p.x + 6, y, 6, hh);
      ctx.fillStyle = "rgba(0,0,0,0.25)"; ctx.fillRect(p.x + PIPE_W - 10, y, 10, hh);
      ctx.restore();
    }
    ctx.fillStyle = "#f5b942"; ctx.strokeStyle = "#3a2507"; ctx.lineWidth = 2;
    for (const cy of [topH - 14, botY]) {
      roundRect(ctx, p.x - 6, cy, PIPE_W + 12, 14, 4); ctx.fill(); ctx.stroke();
    }
  }
  function drawOver(ctx) {
    drawBanner(ctx, W, H, newBest ? "New best!" : "Game over", `Score ${game.score}  -  Space / Click / R to restart`);
    const m = MEDALS.find((q) => game.score >= q.min);
    const cx = W / 2, cy = H / 2 - 82;
    if (cy < 30) return;
    ctx.save();
    if (m) {
      ctx.shadowColor = m.color; ctx.shadowBlur = 18;
      ctx.fillStyle = m.color; ctx.beginPath(); ctx.arc(cx, cy, 24, 0, TWO_PI); ctx.fill();
      ctx.shadowBlur = 0; ctx.strokeStyle = "rgba(0,0,0,0.35)"; ctx.lineWidth = 3; ctx.beginPath(); ctx.arc(cx, cy, 17, 0, TWO_PI); ctx.stroke();
      ctx.fillStyle = "#1b1407"; ctx.beginPath(); addHex(ctx, cx, cy, 9); ctx.fill();
      ctx.fillStyle = m.color; ctx.font = "700 12px ui-monospace, Consolas, monospace"; ctx.textAlign = "center"; ctx.textBaseline = "top";
      ctx.fillText(m.name + " MEDAL", cx, cy + 30);
    } else {
      ctx.fillStyle = "rgba(255,255,255,0.5)"; ctx.font = "600 12px ui-monospace, Consolas, monospace"; ctx.textAlign = "center"; ctx.textBaseline = "middle";
      ctx.fillText("Reach 10 for a bronze medal", cx, cy + 20);
    }
    ctx.restore();
  }

  reset();
  return game;
}
