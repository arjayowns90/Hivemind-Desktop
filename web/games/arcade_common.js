// Shared zero-dependency Canvas2D arcade helpers.
//
// GAME MODULE CONTRACT (every web/games/game_*.js file):
//   export const meta = { id: "flappy", title: "Flappy Bee", hint: "Space / click to flap" };
//   export function create(api) -> game
//     api = { width, height, readHi(): number, saveHi(score): void }
//     game = {
//       resize(w, h)              // CSS-pixel size of the play field (called once before the first frame, then on resize)
//       update(dt)                // dt in seconds (host clamps to <= 0.05)
//       draw(ctx, w, h)           // full redraw every frame; ctx is already scaled for devicePixelRatio (draw in CSS px)
//       onKey(code, down)         // KeyboardEvent.code ("Space", "ArrowLeft", "KeyR", ...); return true if handled
//       onPointer(type, x, y)     // type "down" | "move" | "up"; x/y in CSS px relative to the canvas
//       score                     // current score (number)
//       destroy()                 // optional cleanup
//     }
// The host (web/arcade.js) owns the canvas, the requestAnimationFrame loop, devicePixelRatio and input routing.
// Games must never touch the DOM, timers or global listeners themselves.

export const TWO_PI = Math.PI * 2;
const HI_PREFIX = "hmd_arcade_hi_v1_";

export const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
export const lerp = (a, b, t) => a + (b - a) * t;
export const rand = (lo, hi) => lo + Math.random() * (hi - lo);
export const randInt = (lo, hi) => Math.floor(rand(lo, hi + 1));
export const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
export const dist2 = (ax, ay, bx, by) => (ax - bx) ** 2 + (ay - by) ** 2;

export function readHi(id) {
  try {
    const n = Number(globalThis.localStorage?.getItem(HI_PREFIX + id) || 0);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  } catch { return 0; }
}

export function saveHi(id, score) {
  try {
    if (score > readHi(id)) globalThis.localStorage?.setItem(HI_PREFIX + id, String(Math.floor(score)));
  } catch { /* storage unavailable */ }
}

/** Closest point on segment AB to P: { x, y, t }. */
export function closestPointOnSeg(px, py, ax, ay, bx, by) {
  const abx = bx - ax, aby = by - ay;
  const lenSq = abx * abx + aby * aby;
  if (lenSq < 1e-6) return { x: ax, y: ay, t: 0 };
  const t = clamp(((px - ax) * abx + (py - ay) * aby) / lenSq, 0, 1);
  return { x: ax + abx * t, y: ay + aby * t, t };
}

/** Circle vs axis-aligned rect overlap. */
export function circleRect(cx, cy, r, x, y, w, h) {
  const nx = clamp(cx, x, x + w), ny = clamp(cy, y, y + h);
  return dist2(cx, cy, nx, ny) <= r * r;
}

export function roundRect(ctx, x, y, w, h, r) {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

export function hexPath(ctx, cx, cy, r, flat = false) {
  ctx.beginPath();
  for (let i = 0; i < 6; i++) {
    const a = (i * Math.PI) / 3 + (flat ? 0 : Math.PI / 6);
    const x = cx + Math.cos(a) * r, y = cy + Math.sin(a) * r;
    if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y);
  }
  ctx.closePath();
}

/** Tiny pooled particle system (no per-frame allocation once warmed up). */
export function createParticles(max = 256) {
  const ps = [];
  for (let i = 0; i < max; i++) ps.push({ alive: false, x: 0, y: 0, vx: 0, vy: 0, life: 0, max: 1, size: 2, color: "#fff", g: 0 });
  return {
    spawn(x, y, { vx = 0, vy = 0, life = 0.6, size = 2, color = "#fde047", g = 0 } = {}) {
      const p = ps.find((q) => !q.alive);
      if (!p) return;
      Object.assign(p, { alive: true, x, y, vx, vy, life: 0, max: life, size, color, g });
    },
    burst(x, y, n, color, speed = 160, opts = {}) {
      for (let i = 0; i < n; i++) {
        const a = Math.random() * TWO_PI, s = speed * (0.35 + Math.random() * 0.65);
        this.spawn(x, y, { vx: Math.cos(a) * s, vy: Math.sin(a) * s, color, life: opts.life ?? rand(0.35, 0.8), size: opts.size ?? rand(1.5, 3.5), g: opts.g ?? 0 });
      }
    },
    update(dt) {
      for (const p of ps) {
        if (!p.alive) continue;
        p.life += dt;
        if (p.life >= p.max) { p.alive = false; continue; }
        p.vy += p.g * dt; p.x += p.vx * dt; p.y += p.vy * dt;
      }
    },
    draw(ctx) {
      for (const p of ps) {
        if (!p.alive) continue;
        ctx.globalAlpha = 1 - p.life / p.max;
        ctx.fillStyle = p.color;
        ctx.fillRect(p.x - p.size / 2, p.y - p.size / 2, p.size, p.size);
      }
      ctx.globalAlpha = 1;
    },
    clear() { for (const p of ps) p.alive = false; },
  };
}

/** Floating score popups. */
export function createPopups(max = 16) {
  const items = [];
  return {
    spawn(x, y, text, color = "#fde047") { if (items.length >= max) items.shift(); items.push({ x, y, text: String(text), color, life: 0 }); },
    update(dt) { for (let i = items.length - 1; i >= 0; i--) { items[i].life += dt; items[i].y -= 36 * dt; if (items[i].life > 0.8) items.splice(i, 1); } },
    draw(ctx) {
      ctx.font = "700 13px ui-monospace, Consolas, monospace";
      ctx.textAlign = "center"; ctx.textBaseline = "middle";
      for (const it of items) { ctx.globalAlpha = 1 - it.life / 0.8; ctx.fillStyle = it.color; ctx.fillText(it.text, it.x, it.y); }
      ctx.globalAlpha = 1;
    },
    clear() { items.length = 0; },
  };
}

/** Standard HUD: score top-left, best top-right (small, monospace). */
export function drawHud(ctx, w, { score = 0, hi = 0, extra = "" } = {}) {
  ctx.font = "600 13px ui-monospace, Consolas, monospace";
  ctx.textBaseline = "top";
  ctx.fillStyle = "rgba(255,255,255,0.92)";
  ctx.textAlign = "left";
  ctx.fillText(`SCORE ${score}`, 14, 12);
  ctx.textAlign = "right";
  ctx.fillStyle = "rgba(255,255,255,0.6)";
  ctx.fillText(`BEST ${Math.max(hi, score)}`, w - 14, 12);
  if (extra) { ctx.textAlign = "center"; ctx.fillText(extra, w / 2, 12); }
}

/** Centered translucent banner (title + subtitle), used for "ready" and "game over" screens. */
export function drawBanner(ctx, w, h, title, subtitle = "", accent = "#f5b942") {
  const bw = Math.min(360, w - 40), bh = subtitle ? 92 : 64;
  const x = (w - bw) / 2, y = (h - bh) / 2;
  ctx.fillStyle = "rgba(10,12,16,0.78)";
  roundRect(ctx, x, y, bw, bh, 12); ctx.fill();
  ctx.strokeStyle = accent; ctx.globalAlpha = 0.55; ctx.lineWidth = 1; ctx.stroke(); ctx.globalAlpha = 1;
  ctx.textAlign = "center"; ctx.textBaseline = "middle";
  ctx.fillStyle = accent; ctx.font = "700 20px system-ui, 'Segoe UI', sans-serif";
  ctx.fillText(title, w / 2, y + (subtitle ? 32 : bh / 2));
  if (subtitle) { ctx.fillStyle = "rgba(255,255,255,0.75)"; ctx.font = "500 13px system-ui, 'Segoe UI', sans-serif"; ctx.fillText(subtitle, w / 2, y + 62); }
}

/** Draw the Hivemind bee (body + stripes + wings) centered at x,y with radius r. flap 0..1 animates the wings. */
export function drawBee(ctx, x, y, r, { rot = 0, flap = 0 } = {}) {
  ctx.save();
  ctx.translate(x, y); ctx.rotate(rot);
  ctx.fillStyle = "rgba(220,235,255,0.75)";
  const wy = -r * (0.55 + 0.35 * Math.sin(flap * TWO_PI));
  ctx.beginPath(); ctx.ellipse(-r * 0.2, wy, r * 0.55, r * 0.32, -0.4, 0, TWO_PI); ctx.fill();
  ctx.beginPath(); ctx.ellipse(r * 0.25, wy * 0.9, r * 0.45, r * 0.26, 0.3, 0, TWO_PI); ctx.fill();
  ctx.fillStyle = "#f5b942";
  ctx.beginPath(); ctx.ellipse(0, 0, r, r * 0.78, 0, 0, TWO_PI); ctx.fill();
  ctx.save(); ctx.clip();
  ctx.fillStyle = "#1b1407";
  for (const sx of [-0.35, 0.15]) ctx.fillRect(sx * r, -r, r * 0.22, r * 2);
  ctx.restore();
  ctx.fillStyle = "#1b1407";
  ctx.beginPath(); ctx.arc(r * 0.62, -r * 0.18, r * 0.13, 0, TWO_PI); ctx.fill();
  ctx.restore();
}

/** Vertical gradient fill of the whole field (cached per size+stops). */
const gradCache = new Map();
export function fillVGradient(ctx, w, h, stops) {
  const key = `${h}|${stops.join(",")}`;
  let g = gradCache.get(key);
  if (!g || g.ctx !== ctx) {
    const lg = ctx.createLinearGradient(0, 0, 0, h);
    stops.forEach((c, i) => lg.addColorStop(i / (stops.length - 1), c));
    g = { ctx, lg }; gradCache.set(key, g);
    if (gradCache.size > 64) gradCache.delete(gradCache.keys().next().value);
  }
  ctx.fillStyle = g.lg;
  ctx.fillRect(0, 0, w, h);
}
