// Neon Brick Breaker - Canvas2D arcade module (see arcade_common.js for the module contract).
// Mouse or arrow keys move the paddle; multi-hit bricks; power-ups: Wide, Multi-ball, Slow, +Life.

import { TWO_PI, clamp, rand, pick, circleRect, drawBanner, drawHud, fillVGradient, roundRect, createParticles, createPopups } from "./arcade_common.js";

export const meta = { id: "breakout", title: "Neon Brick Breaker", hint: "Mouse / arrows move, Space / click launch" };

const COLS = 10;
const BALL_R = 7;
const PAD_H = 12;
const HP_COLORS = ["#22d3ee", "#a78bfa", "#f472b6", "#f5b942"];
const POWERS = {
  W: { color: "#34d399", label: "WIDE" },
  M: { color: "#60a5fa", label: "MULTI" },
  S: { color: "#c084fc", label: "SLOW" },
  L: { color: "#f87171", label: "+LIFE" },
};

export function create(api) {
  let W = Math.max(1, api?.width || 1), H = Math.max(1, api?.height || 1);
  let hi = safeHi();
  let state = "ready", time = 0, overT = 0, newBest = false;
  let level = 1, lives = 3;
  let padX = W / 2, padW = 110, wideT = 0, slowT = 0, keyL = false, keyR = false;
  let balls = [], bricks = [], drops = [], stuck = true, levelBanner = 0, shake = 0;
  const parts = createParticles(320);
  const pops = createPopups(16);

  const game = {
    score: 0,
    resize(w, h) {
      const nw = Math.max(1, Number(w) || 1), nh = Math.max(1, Number(h) || 1);
      const sx = nw / W, sy = nh / H;
      W = nw; H = nh;
      padX = clamp(padX * sx, 0, W);
      for (const b of balls) { b.x = clamp(b.x * sx, BALL_R, Math.max(BALL_R, W - BALL_R)); b.y *= sy; }
      for (const d of drops) { d.x *= sx; d.y *= sy; }
      if (stuck) stickBall();
    },
    update(dt) {
      dt = clamp(Number(dt) || 0, 0, 0.05);
      time += dt; parts.update(dt); pops.update(dt);
      shake = Math.max(0, shake - dt * 30); levelBanner = Math.max(0, levelBanner - dt);
      if (state === "over") { overT += dt; return; }
      const dir = (keyR ? 1 : 0) - (keyL ? 1 : 0);
      if (dir) padX += dir * 720 * dt;
      wideT = Math.max(0, wideT - dt); slowT = Math.max(0, slowT - dt);
      const targetW = clamp(W * 0.14, 80, 140) * (wideT > 0 ? 1.6 : 1);
      padW += (targetW - padW) * Math.min(1, dt * 10);
      padX = clamp(padX, padW / 2, Math.max(padW / 2, W - padW / 2));
      if (state === "ready" || stuck) { stickBall(); return; }
      const speedMul = slowT > 0 ? 0.7 : 1;
      for (let i = balls.length - 1; i >= 0; i--) {
        const b = balls[i];
        const sp = Math.hypot(b.vx, b.vy) * speedMul;
        const steps = Math.max(1, Math.ceil((sp * dt) / 5));
        const h = dt / steps;
        for (let s = 0; s < steps && b.alive; s++) stepBall(b, h * speedMul);
        if (!b.alive) balls.splice(i, 1);
      }
      if (!balls.length) loseLife();
      for (let i = drops.length - 1; i >= 0; i--) {
        const d = drops[i]; d.y += 150 * dt;
        if (d.y > H + 20) { drops.splice(i, 1); continue; }
        if (circleRect(d.x, d.y, 11, padX - padW / 2, padY(), padW, PAD_H)) { drops.splice(i, 1); applyPower(d.kind, d.x, d.y); }
      }
      if (state === "play" && !bricks.some((k) => k.hp > 0)) {
        level++; game.score += 100 * level;
        pops.spawn(W / 2, H / 2 + 40, `LEVEL BONUS +${100 * level}`, "#f5b942");
        buildLevel(); stuck = true; drops = []; balls = [newBall()]; levelBanner = 1.6;
      }
    },
    draw(ctx, w, h) {
      if (!ctx) return;
      if ((w && w !== W) || (h && h !== H)) game.resize(w, h);
      if (W < 2 || H < 2) return;
      fillVGradient(ctx, W, H, ["#070a14", "#0d1022", "#160b1f"]);
      ctx.strokeStyle = "rgba(96,165,250,0.06)"; ctx.lineWidth = 1; ctx.beginPath();
      for (let x = 0; x < W; x += 40) { ctx.moveTo(x + 0.5, 0); ctx.lineTo(x + 0.5, H); }
      for (let y = 0; y < H; y += 40) { ctx.moveTo(0, y + 0.5); ctx.lineTo(W, y + 0.5); }
      ctx.stroke();
      ctx.save();
      if (shake > 0) ctx.translate(rand(-shake, shake), rand(-shake, shake));
      const L = layout();
      for (const k of bricks) {
        if (k.hp <= 0) continue;
        const x = L.x0 + k.c * L.bw + 2, y = L.y0 + k.r * L.bh + 2, bw = L.bw - 4, bh = L.bh - 4;
        const col = HP_COLORS[Math.min(k.hp, HP_COLORS.length) - 1];
        ctx.globalAlpha = 0.22; ctx.fillStyle = col; roundRect(ctx, x, y, bw, bh, 4); ctx.fill();
        ctx.globalAlpha = 1; ctx.strokeStyle = col; ctx.lineWidth = 2; ctx.stroke();
        ctx.fillStyle = col; ctx.globalAlpha = 0.55; ctx.fillRect(x + 4, y + 3, bw - 8, 2); ctx.globalAlpha = 1;
        if (k.hp > 1) { ctx.fillStyle = "rgba(255,255,255,0.7)"; for (let p = 0; p < k.hp; p++) ctx.fillRect(x + bw / 2 - (k.hp - 1) * 4 + p * 8 - 1.5, y + bh / 2 - 1.5, 3, 3); }
        if (k.flash > 0) { ctx.globalAlpha = k.flash; ctx.fillStyle = "#fff"; roundRect(ctx, x, y, bw, bh, 4); ctx.fill(); ctx.globalAlpha = 1; k.flash = Math.max(0, k.flash - 0.08); }
      }
      for (const d of drops) {
        const p = POWERS[d.kind];
        ctx.save(); ctx.shadowColor = p.color; ctx.shadowBlur = 12;
        ctx.fillStyle = p.color; roundRect(ctx, d.x - 16, d.y - 8, 32, 16, 8); ctx.fill(); ctx.restore();
        ctx.fillStyle = "#0b0f1c"; ctx.font = "800 11px ui-monospace, Consolas, monospace"; ctx.textAlign = "center"; ctx.textBaseline = "middle";
        ctx.fillText(d.kind, d.x, d.y + 1);
      }
      // paddle
      ctx.save(); ctx.shadowColor = "#f5b942"; ctx.shadowBlur = 16;
      ctx.fillStyle = wideT > 0 ? "#34d399" : "#f5b942";
      roundRect(ctx, padX - padW / 2, padY(), padW, PAD_H, 6); ctx.fill(); ctx.restore();
      ctx.fillStyle = "rgba(255,255,255,0.35)"; ctx.fillRect(padX - padW / 2 + 6, padY() + 2, padW - 12, 2);
      // balls
      for (const b of balls) {
        for (let t = 0; t < b.trail.length; t++) {
          const p = b.trail[t]; ctx.globalAlpha = (t / b.trail.length) * 0.35; ctx.fillStyle = "#fde68a";
          ctx.beginPath(); ctx.arc(p.x, p.y, BALL_R * (t / b.trail.length), 0, TWO_PI); ctx.fill();
        }
        ctx.globalAlpha = 1; ctx.save(); ctx.shadowColor = "#fff7d6"; ctx.shadowBlur = 12; ctx.fillStyle = "#fff";
        ctx.beginPath(); ctx.arc(b.x, b.y, BALL_R, 0, TWO_PI); ctx.fill(); ctx.restore();
      }
      parts.draw(ctx); pops.draw(ctx);
      ctx.restore();
      const tags = [];
      if (wideT > 0) tags.push(`WIDE ${wideT.toFixed(0)}`);
      if (slowT > 0) tags.push(`SLOW ${slowT.toFixed(0)}`);
      drawHud(ctx, W, { score: game.score, hi, extra: `LVL ${level}   ${"♥".repeat(clamp(lives, 0, 9))}${tags.length ? "   " + tags.join(" ") : ""}` });
      if (state === "ready") drawBanner(ctx, W, H, "Neon Brick Breaker", "Press Space or Click to start");
      else if (state === "over") drawBanner(ctx, W, H, newBest ? "New best!" : "Game over", `Score ${game.score}  -  Space / Click / R to restart`);
      else if (levelBanner > 0) { ctx.globalAlpha = Math.min(1, levelBanner); drawBanner(ctx, W, H, `Level ${level}`, "Click or Space to launch"); ctx.globalAlpha = 1; }
      else if (stuck) { ctx.fillStyle = "rgba(255,255,255,0.55)"; ctx.font = "500 12px system-ui, sans-serif"; ctx.textAlign = "center"; ctx.fillText("Space / click to launch", W / 2, padY() + 30 < H ? padY() + 28 : padY() - 30); }
    },
    onKey(code, down) {
      if (code === "ArrowLeft" || code === "KeyA") { keyL = down; return true; }
      if (code === "ArrowRight" || code === "KeyD") { keyR = down; return true; }
      if (code === "KeyR") { if (down) restart(); return true; }
      if (code === "Space") { if (down) press(); return true; }
      return false;
    },
    onPointer(type, x) {
      if (Number.isFinite(x) && (type === "move" || type === "down")) padX = clamp(x, padW / 2, Math.max(padW / 2, W - padW / 2));
      if (type === "down") press();
    },
    destroy() { balls = []; bricks = []; drops = []; parts.clear(); pops.clear(); },
  };

  function safeHi() { try { return Number(api?.readHi?.()) || 0; } catch { return 0; } }
  function padY() { return Math.max(60, H - 42); }
  function layout() {
    const x0 = Math.max(16, W * 0.06), bw = (W - x0 * 2) / COLS;
    return { x0, y0: Math.max(46, H * 0.1), bw, bh: clamp(H * 0.042, 16, 28) };
  }
  function buildLevel() {
    bricks = [];
    const rows = Math.min(4 + level, 9);
    for (let r = 0; r < rows; r++) for (let c = 0; c < COLS; c++) {
      const pat = level % 3 === 2 ? (r + c) % 2 === 0 || r === 0 : level % 3 === 0 ? Math.abs(c - (COLS - 1) / 2) <= rows - r + 1 : true;
      if (!pat) continue;
      let hp = 1;
      if (r < Math.min(3, Math.floor(level / 2) + 1)) hp = 2;
      if (level >= 3 && r === 0) hp = 3;
      if (level >= 5 && r === 0 && c % 3 === 0) hp = 4;
      bricks.push({ c, r, hp, flash: 0 });
    }
  }
  function newBall() { return { x: padX, y: padY() - BALL_R - 1, vx: 0, vy: 0, alive: true, trail: [] }; }
  function stickBall() {
    if (!balls.length) balls = [newBall()];
    const b = balls[0]; b.x = padX; b.y = padY() - BALL_R - 1; b.trail.length = 0;
  }
  function launch() {
    stuck = false;
    const sp = Math.min(560, 340 + level * 25) * clamp(H / 600, 0.85, 1.25);
    const a = -Math.PI / 2 + rand(-0.35, 0.35);
    const b = balls[0]; if (b) { b.vx = Math.cos(a) * sp; b.vy = Math.sin(a) * sp; }
    levelBanner = Math.min(levelBanner, 0.3);
  }
  function press() {
    if (state === "ready") { state = "play"; launch(); return; }
    if (state === "over") { if (overT > 0.4) { restart(); state = "play"; launch(); } return; }
    if (stuck) launch();
  }
  function restart() {
    state = "ready"; game.score = 0; level = 1; lives = 3; wideT = 0; slowT = 0; overT = 0; newBest = false;
    drops = []; balls = [newBall()]; stuck = true; levelBanner = 0; parts.clear(); pops.clear(); buildLevel();
  }
  function loseLife() {
    lives--; shake = 6;
    if (lives <= 0) {
      state = "over"; overT = 0; newBest = game.score > hi; if (newBest) hi = game.score;
      try { api?.saveHi?.(game.score); } catch { /* ignore */ }
      balls = []; return;
    }
    wideT = 0; slowT = 0; drops = []; balls = [newBall()]; stuck = true;
  }
  function stepBall(b, h) {
    b.x += b.vx * h; b.y += b.vy * h;
    if (b.x < BALL_R) { b.x = BALL_R; b.vx = Math.abs(b.vx); }
    if (b.x > W - BALL_R) { b.x = W - BALL_R; b.vx = -Math.abs(b.vx); }
    if (b.y < BALL_R + 30) { b.y = BALL_R + 30; b.vy = Math.abs(b.vy); }
    if (b.y > H + BALL_R * 2) { b.alive = false; return; }
    const py = padY();
    if (b.vy > 0 && circleRect(b.x, b.y, BALL_R, padX - padW / 2, py, padW, PAD_H)) {
      const off = clamp((b.x - padX) / (padW / 2), -1, 1);
      const sp = Math.min(Math.hypot(b.vx, b.vy) * 1.01, 760);
      const a = -Math.PI / 2 + off * 1.05;
      b.vx = Math.cos(a) * sp; b.vy = Math.sin(a) * sp; b.y = py - BALL_R - 0.5;
      parts.burst(b.x, py, 5, "#f5b942", 90, { life: 0.3 });
    }
    const L = layout();
    for (const k of bricks) {
      if (k.hp <= 0) continue;
      const x = L.x0 + k.c * L.bw, y = L.y0 + k.r * L.bh;
      if (!circleRect(b.x, b.y, BALL_R, x, y, L.bw, L.bh)) continue;
      const ox = Math.min(b.x + BALL_R - x, x + L.bw - (b.x - BALL_R));
      const oy = Math.min(b.y + BALL_R - y, y + L.bh - (b.y - BALL_R));
      if (ox < oy) { b.vx = b.x < x + L.bw / 2 ? -Math.abs(b.vx) : Math.abs(b.vx); }
      else { b.vy = b.y < y + L.bh / 2 ? -Math.abs(b.vy) : Math.abs(b.vy); }
      hitBrick(k, x + L.bw / 2, y + L.bh / 2);
      break;
    }
    if (Math.abs(b.vy) < 120) b.vy = b.vy < 0 ? -120 : 120;
    if (b.trail.length > 8) b.trail.shift();
    b.trail.push({ x: b.x, y: b.y });
  }
  function hitBrick(k, cx, cy) {
    const col = HP_COLORS[Math.min(k.hp, HP_COLORS.length) - 1];
    k.hp--; k.flash = 0.8;
    if (k.hp > 0) { game.score += 5; parts.burst(cx, cy, 6, col, 100, { life: 0.3 }); return; }
    const pts = 10 * level; game.score += pts;
    parts.burst(cx, cy, 16, col, 180);
    pops.spawn(cx, cy, `+${pts}`, col);
    shake = Math.max(shake, 2);
    if (Math.random() < 0.13) drops.push({ x: cx, y: cy, kind: pick(lives < 5 ? ["W", "W", "M", "M", "S", "L"] : ["W", "M", "S"]) });
  }
  function applyPower(kind, x, y) {
    const p = POWERS[kind];
    pops.spawn(x, y - 18, p.label, p.color); parts.burst(x, y, 14, p.color, 140);
    if (kind === "W") wideT = 12;
    else if (kind === "S") slowT = 10;
    else if (kind === "L") lives = Math.min(lives + 1, 9);
    else if (kind === "M") {
      const src = balls[0];
      if (!src || stuck) return;
      for (let i = 0; i < 2 && balls.length < 12; i++) {
        const sp = Math.hypot(src.vx, src.vy) || 400, a = Math.atan2(src.vy, src.vx) + (i ? 0.5 : -0.5);
        balls.push({ x: src.x, y: src.y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp, alive: true, trail: [] });
      }
    }
  }

  restart();
  return game;
}
