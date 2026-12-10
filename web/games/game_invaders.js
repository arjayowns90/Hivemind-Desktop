// Swarm Invaders - Canvas2D arcade module (see arcade_common.js for the module contract).
// A swaying formation of bugs flies in, then individual bugs peel off and dive at the player.

import { TWO_PI, clamp, rand, dist2, drawBanner, drawHud, fillVGradient, createParticles, createPopups } from "./arcade_common.js";

export const meta = { id: "invaders", title: "Swarm Invaders", hint: "Arrows / mouse move, Space / click fire" };

const KINDS = [
  { name: "boss", hp: 2, pts: 150, body: "#a78bfa", wing: "#22d3ee" },
  { name: "moth", hp: 1, pts: 80, body: "#f87171", wing: "#fbbf24" },
  { name: "bee", hp: 1, pts: 50, body: "#f5b942", wing: "#60a5fa" },
];
const SHIP_Y_OFF = 48;

export function create(api) {
  let W = Math.max(1, api?.width || 1), H = Math.max(1, api?.height || 1);
  let hi = safeHi();
  let state = "ready", time = 0, overT = 0, newBest = false;
  let wave = 1, lives = 3, shipX = W / 2, invuln = 0, deadT = 0, fireCd = 0, diveCd = 2;
  let keyL = false, keyR = false, keyFire = false, ptrFire = false, ptrX = null;
  let enemies = [], shots = [], bombs = [], waveBanner = 0;
  const parts = createParticles(320);
  const pops = createPopups(16);
  const stars = [];
  for (let i = 0; i < 90; i++) stars.push({ x: Math.random(), y: Math.random(), z: rand(0.2, 1) });

  const game = {
    score: 0,
    resize(w, h) {
      const nw = Math.max(1, Number(w) || 1), nh = Math.max(1, Number(h) || 1);
      const sx = nw / W, sy = nh / H;
      W = nw; H = nh; shipX = clamp(shipX * sx, 20, Math.max(20, W - 20));
      for (const e of enemies) if (e.mode !== "form") { e.x *= sx; e.y *= sy; }
      for (const s of shots) { s.x *= sx; s.y *= sy; }
      for (const b of bombs) { b.x *= sx; b.y *= sy; }
    },
    update(dt) {
      dt = clamp(Number(dt) || 0, 0, 0.05);
      time += dt; parts.update(dt); pops.update(dt);
      for (const s of stars) { s.y += s.z * dt * (state === "play" ? 0.12 : 0.04); if (s.y > 1) { s.y -= 1; s.x = Math.random(); } }
      waveBanner = Math.max(0, waveBanner - dt);
      if (state === "over") { overT += dt; updateEnemies(dt, false); return; }
      if (state === "ready") { updateEnemies(dt, false); return; }
      // ship
      if (deadT > 0) {
        deadT -= dt;
        if (deadT <= 0) { if (lives <= 0) return gameOver(); invuln = 2; shipX = W / 2; }
      } else {
        const dir = (keyR ? 1 : 0) - (keyL ? 1 : 0);
        if (dir) { shipX += dir * 460 * dt; ptrX = null; }
        else if (ptrX !== null) shipX += clamp(ptrX - shipX, -560 * dt, 560 * dt);
        shipX = clamp(shipX, 20, Math.max(20, W - 20));
        invuln = Math.max(0, invuln - dt);
        fireCd -= dt;
        if ((keyFire || ptrFire) && fireCd <= 0 && shots.length < 3) {
          shots.push({ x: shipX, y: shipY() - 18 }); fireCd = 0.26;
        }
      }
      for (let i = shots.length - 1; i >= 0; i--) {
        const s = shots[i]; s.y -= 620 * dt;
        if (s.y < -10) { shots.splice(i, 1); continue; }
        for (const e of enemies) {
          if (e.hp <= 0 || dist2(s.x, s.y, e.x, e.y) > 16 * 16) continue;
          shots.splice(i, 1); hitEnemy(e); break;
        }
      }
      for (let i = bombs.length - 1; i >= 0; i--) {
        const b = bombs[i]; b.x += b.vx * dt; b.y += b.vy * dt;
        if (b.y > H + 10) { bombs.splice(i, 1); continue; }
        if (shipAlive() && dist2(b.x, b.y, shipX, shipY()) < 14 * 14) { bombs.splice(i, 1); killShip(); }
      }
      updateEnemies(dt, true);
      enemies = enemies.filter((e) => e.hp > 0);
      if (!enemies.length && state === "play") { wave++; game.score += 250; pops.spawn(W / 2, H / 2, "WAVE CLEAR +250", "#f5b942"); spawnWave(); }
    },
    draw(ctx, w, h) {
      if (!ctx) return;
      if ((w && w !== W) || (h && h !== H)) game.resize(w, h);
      if (W < 2 || H < 2) return;
      fillVGradient(ctx, W, H, ["#04050d", "#0a0c1e", "#120a1a"]);
      for (const s of stars) { ctx.globalAlpha = 0.25 + s.z * 0.6; ctx.fillStyle = s.z > 0.8 ? "#fde68a" : "#cbd5e1"; ctx.fillRect(s.x * W, s.y * H, s.z * 2, s.z * 2 + (state === "play" ? s.z * 3 : 0)); }
      ctx.globalAlpha = 1;
      for (const e of enemies) drawBug(ctx, e);
      ctx.fillStyle = "#fde68a";
      for (const s of shots) ctx.fillRect(s.x - 1.5, s.y - 8, 3, 14);
      ctx.fillStyle = "#f472b6";
      for (const b of bombs) { ctx.beginPath(); ctx.arc(b.x, b.y, 3.5, 0, TWO_PI); ctx.fill(); }
      if (shipAlive() && state !== "over" && !(invuln > 0 && Math.floor(time * 12) % 2)) drawShip(ctx, shipX, shipY());
      parts.draw(ctx); pops.draw(ctx);
      drawHud(ctx, W, { score: game.score, hi, extra: `WAVE ${wave}   SHIPS ${Math.max(0, lives)}` });
      if (state === "ready") drawBanner(ctx, W, H, "Swarm Invaders", "Press Space or Click to start");
      else if (state === "over") drawBanner(ctx, W, H, newBest ? "New best!" : "Game over", `Score ${game.score}  -  Space / Click / R to restart`);
      else if (waveBanner > 0) { ctx.globalAlpha = Math.min(1, waveBanner); drawBanner(ctx, W, H, `Wave ${wave}`); ctx.globalAlpha = 1; }
    },
    onKey(code, down) {
      if (code === "ArrowLeft" || code === "KeyA") { keyL = down; return true; }
      if (code === "ArrowRight" || code === "KeyD") { keyR = down; return true; }
      if (code === "KeyR") { if (down && state !== "play") { restart(); state = "play"; } else if (down) restart(); return true; }
      if (code === "Space" || code === "ArrowUp") { keyFire = down; if (down) press(); return true; }
      return false;
    },
    onPointer(type, x) {
      if (Number.isFinite(x) && type !== "up") ptrX = x;
      if (type === "down") { ptrFire = true; press(); }
      if (type === "up") ptrFire = false;
    },
    destroy() { enemies = []; shots = []; bombs = []; parts.clear(); pops.clear(); },
  };

  function safeHi() { try { return Number(api?.readHi?.()) || 0; } catch { return 0; } }
  function shipY() { return Math.max(80, H - SHIP_Y_OFF); }
  function shipAlive() { return deadT <= 0 && state === "play"; }
  function grid() {
    const cols = 10, rows = 5;
    const sx = clamp((W - 120) / cols, 30, 50), sy = clamp(H * 0.065, 28, 42);
    return { cols, rows, sx, sy, x0: W / 2 - ((cols - 1) * sx) / 2, y0: Math.max(56, H * 0.1) };
  }
  function slotPos(e) {
    const g = grid();
    const breathe = 1 + Math.sin(time * 1.6) * 0.06;
    return { x: W / 2 + (g.x0 + e.c * g.sx - W / 2) * breathe + Math.sin(time * 0.8) * Math.min(40, W * 0.04), y: g.y0 + e.r * g.sy };
  }
  function spawnWave() {
    enemies = []; shots = []; bombs = [];
    const g = grid();
    for (let r = 0; r < g.rows; r++) for (let c = 0; c < g.cols; c++) {
      if (r === 0 && (c < 3 || c > 6)) continue;
      const kind = r === 0 ? KINDS[0] : r < 3 ? KINDS[1] : KINDS[2];
      const fromLeft = (c + r) % 2 === 0;
      enemies.push({ r, c, kind, hp: kind.hp, mode: "enter", delay: r * 0.35 + (c % 5) * 0.08, x: fromLeft ? -30 : W + 30, y: H * 0.45 + rand(-40, 40), vx: 0, vy: 0, t: 0, flap: rand(0, 6), shotCd: 0 });
    }
    waveBanner = 1.4; diveCd = 2.5;
  }
  function updateEnemies(dt, live) {
    const speedK = 1 + Math.min(wave - 1, 8) * 0.08;
    if (live) {
      diveCd -= dt;
      if (diveCd <= 0) {
        const cands = enemies.filter((e) => e.mode === "form" && e.hp > 0);
        if (cands.length) {
          const n = Math.min(cands.length, 1 + (Math.random() < 0.15 * wave ? 1 : 0));
          for (let i = 0; i < n; i++) { const e = cands[Math.floor(Math.random() * cands.length)]; e.mode = "dive"; e.t = 0; e.dir = e.x < W / 2 ? 1 : -1; e.vy = -120; e.shotCd = rand(0.3, 0.9); }
        }
        diveCd = Math.max(0.6, 2.4 - wave * 0.15) * rand(0.7, 1.3);
      }
    }
    for (const e of enemies) {
      if (e.hp <= 0) continue;
      e.flap += dt * 10;
      const slot = slotPos(e);
      if (e.mode === "enter") {
        e.delay -= dt; if (e.delay > 0) continue;
        e.t += dt;
        const tx = slot.x, ty = slot.y;
        e.x += (tx - e.x) * Math.min(1, dt * 2.6) + Math.cos(e.t * 4) * 60 * dt * (e.x < tx ? 1 : -1);
        e.y += (ty - e.y) * Math.min(1, dt * 2.6);
        if (dist2(e.x, e.y, tx, ty) < 9) e.mode = "form";
      } else if (e.mode === "form") {
        e.x = slot.x; e.y = slot.y;
        if (live && Math.random() < dt * 0.02 * wave) dropBomb(e, 0);
      } else if (e.mode === "dive") {
        e.t += dt;
        e.vy = Math.min(e.vy + 420 * dt, 260 * speedK);
        const target = shipX + Math.sin(e.t * 2.4) * 90 * e.dir;
        e.vx += clamp(target - e.x, -1, 1) * 520 * dt; e.vx *= 1 - Math.min(1, dt * 1.6);
        e.x += e.vx * dt; e.y += e.vy * dt;
        e.shotCd -= dt;
        if (live && e.shotCd <= 0 && e.y < shipY() - 120) { dropBomb(e, (shipX - e.x) * 0.4); e.shotCd = rand(0.8, 1.6); }
        if (live && shipAlive() && invuln <= 0 && dist2(e.x, e.y, shipX, shipY()) < 22 * 22) { e.hp = 0; explode(e); killShip(); }
        if (e.y > H + 30) { e.mode = "enter"; e.delay = 0.2; e.x = slot.x; e.y = -30; e.t = 0; }
      }
    }
  }
  function dropBomb(e, vx) { if (bombs.length < 14) bombs.push({ x: e.x, y: e.y + 10, vx: clamp(vx, -120, 120), vy: 240 + wave * 12 }); }
  function hitEnemy(e) {
    e.hp--;
    if (e.hp > 0) { parts.burst(e.x, e.y, 6, "#fff", 80, { life: 0.25 }); e.kind = { ...e.kind, body: "#ec4899" }; return; }
    const pts = e.kind.pts * (e.mode === "dive" ? 2 : 1);
    game.score += pts; pops.spawn(e.x, e.y, `+${pts}`, e.mode === "dive" ? "#fde047" : "#fff");
    explode(e);
  }
  function explode(e) { parts.burst(e.x, e.y, 18, e.kind.body, 170); parts.burst(e.x, e.y, 8, "#fff", 90, { life: 0.3 }); }
  function killShip() {
    if (invuln > 0 || deadT > 0) return;
    lives--; deadT = 1.4; shots = [];
    parts.burst(shipX, shipY(), 34, "#f5b942", 240); parts.burst(shipX, shipY(), 16, "#fff", 140);
  }
  function gameOver() {
    state = "over"; overT = 0; newBest = game.score > hi; if (newBest) hi = game.score;
    try { api?.saveHi?.(game.score); } catch { /* ignore */ }
  }
  function restart() {
    state = "ready"; game.score = 0; wave = 1; lives = 3; invuln = 0; deadT = 0; overT = 0; newBest = false; shipX = W / 2; fireCd = 0;
    parts.clear(); pops.clear(); spawnWave(); waveBanner = 0;
  }
  function press() {
    if (state === "ready") { state = "play"; invuln = 1; waveBanner = 1.2; fireCd = 0.2; return; }
    if (state === "over" && overT > 0.5) { restart(); state = "play"; invuln = 1; }
  }
  function drawShip(ctx, x, y) {
    ctx.save(); ctx.translate(x, y);
    ctx.shadowColor = "#f5b942"; ctx.shadowBlur = 14;
    ctx.fillStyle = "#e5e7eb";
    ctx.beginPath(); ctx.moveTo(0, -18); ctx.lineTo(6, -4); ctx.lineTo(16, 8); ctx.lineTo(16, 14); ctx.lineTo(5, 9); ctx.lineTo(0, 13); ctx.lineTo(-5, 9); ctx.lineTo(-16, 14); ctx.lineTo(-16, 8); ctx.lineTo(-6, -4); ctx.closePath(); ctx.fill();
    ctx.shadowBlur = 0;
    ctx.fillStyle = "#f5b942"; ctx.fillRect(-16, 4, 3, 8); ctx.fillRect(13, 4, 3, 8);
    ctx.fillStyle = "#38bdf8"; ctx.beginPath(); ctx.ellipse(0, -3, 2.6, 5, 0, 0, TWO_PI); ctx.fill();
    ctx.fillStyle = `rgba(251,146,60,${0.6 + Math.random() * 0.4})`;
    ctx.beginPath(); ctx.moveTo(-3, 13); ctx.lineTo(0, 20 + Math.random() * 6); ctx.lineTo(3, 13); ctx.fill();
    ctx.restore();
  }
  function drawBug(ctx, e) {
    if (e.hp <= 0 || (e.mode === "enter" && e.delay > 0)) return;
    const k = e.kind, s = k.name === "boss" ? 1.2 : 1, wf = Math.sin(e.flap) * 0.5 + 0.5;
    ctx.save(); ctx.translate(e.x, e.y);
    if (e.mode === "dive") ctx.rotate(Math.atan2(e.vy, e.vx) - Math.PI / 2);
    ctx.scale(s, s);
    ctx.fillStyle = k.wing; ctx.globalAlpha = 0.75;
    ctx.beginPath(); ctx.ellipse(-9, -2, 8, 4 + wf * 4, -0.5, 0, TWO_PI); ctx.ellipse(9, -2, 8, 4 + wf * 4, 0.5, 0, TWO_PI); ctx.fill();
    ctx.globalAlpha = 1; ctx.fillStyle = k.body;
    ctx.beginPath(); ctx.ellipse(0, 1, 6, 10, 0, 0, TWO_PI); ctx.fill();
    ctx.fillStyle = "rgba(0,0,0,0.45)"; ctx.fillRect(-6, 0, 12, 2.5); ctx.fillRect(-5, 5, 10, 2.5);
    ctx.fillStyle = "#fff"; ctx.fillRect(-4, -7, 2.5, 2.5); ctx.fillRect(1.5, -7, 2.5, 2.5);
    ctx.strokeStyle = k.body; ctx.lineWidth = 1.2; ctx.beginPath(); ctx.moveTo(-2, -9); ctx.lineTo(-5, -14); ctx.moveTo(2, -9); ctx.lineTo(5, -14); ctx.stroke();
    ctx.restore();
  }

  restart();
  return game;
}
