// Winter snow plow for the seasonal weather overlay (web/seasons.js): once the doorway snowpack has built up, a
// chunky pixel-art plow truck drives across the bottom edge every minute or two (beacon flashing), scrapes the bank
// down to a thin layer, pushes a rolling berm ahead of its blade and throws snow spray off the blade edge.
// Pure canvas drawing on the overlay (pointer-events: none), no own timers / listeners: it only runs inside the
// season loop, so it costs nothing while seasons are Off.

const PX = 2.62; // same chunky pixel size as the woodland critters

// Facing RIGHT (mirrored for dir === -1). o body, d body shade, w window, b beacon, k tyre, h hub, s steel blade,
// e blade edge, g exhaust / grille.
const SPRITE = [
  "......bb................",
  ".....dbbd...............",
  "...oooooooo.............",
  "...owwwwwwo.............",
  "...owwwwwwo..........s..",
  "...owwwwwwoooooooo...ss.",
  ".g.ooooooooooooogo..sse.",
  ".gooooooooooooooggo.sse.",
  "..ddddddddddddddddddssse",
  "...kkkk.......kkkk...ss.",
  "..kkhhkk.....kkhhkk..s..",
  "...kkkk.......kkkk......",
];
const PAL = { o: "#f59e0b", d: "#b45309", w: "#bae6fd", b: "#fde047", k: "#111827", h: "#9ca3af", s: "#94a3b8", e: "#e2e8f0", g: "#374151" };
const SPRITE_W = SPRITE[0].length;
const SPRITE_H = SPRITE.length;
const KEEP_PX = 3;            // thin layer left behind on the scraped floor
const BERM_PROFILE = [1, 0.86, 0.62, 0.36, 0.16];

function drawSprite(ctx, cx, footY, dir, beaconOn) {
  const w = SPRITE_W * PX; const h = SPRITE_H * PX;
  const left = Math.round(cx - w / 2); const top = Math.round(footY - h);
  for (let y = 0; y < SPRITE_H; y++) {
    const row = SPRITE[y];
    for (let x = 0; x < SPRITE_W; x++) {
      const ch = row[x];
      if (ch === ".") continue;
      let col = PAL[ch];
      if (ch === "b" && !beaconOn) col = "#a16207";
      const sx = dir > 0 ? x : SPRITE_W - 1 - x;
      ctx.fillStyle = col;
      ctx.fillRect(left + sx * PX, top + y * PX, Math.ceil(PX), Math.ceil(PX));
    }
  }
  if (beaconOn) { // soft amber beacon glow
    const bx = left + (dir > 0 ? 6.5 : SPRITE_W - 7.5) * PX; const by = top + PX;
    const g = ctx.createRadialGradient(bx, by, 0.5, bx, by, 16);
    g.addColorStop(0, "rgba(253, 224, 71, 0.55)");
    g.addColorStop(1, "rgba(253, 224, 71, 0)");
    ctx.fillStyle = g;
    ctx.beginPath(); ctx.arc(bx, by, 16, 0, Math.PI * 2); ctx.fill();
  }
}

export function createSnowPlow({ emitPuff } = {}) {
  let truck = null;
  let nextIn = 40 + Math.random() * 40;

  function spawn(W) {
    const dir = Math.random() < 0.5 ? 1 : -1;
    truck = { dir, x: dir > 0 ? -SPRITE_W * PX : W + SPRITE_W * PX, speed: 64 + Math.random() * 26, t: 0, load: 0 };
  }

  function stepAndDraw(ctx, dt, W, H, heightField, cols, colW, cap = Infinity) {
    if (!heightField || cols < 2) return;
    if (!truck) {
      nextIn -= dt;
      if (nextIn > 0) return;
      let sum = 0; for (let i = 0; i < cols; i++) sum += heightField[i];
      if (sum / cols < 12) { nextIn = 20 + Math.random() * 20; return; } // not enough snow to bother yet
      spawn(W);
    }
    const p = truck;
    p.t += dt;
    p.x += p.dir * p.speed * dt;
    const halfW = (SPRITE_W * PX) / 2;
    const bladeX = p.x + p.dir * halfW;
    // Scrape every column under the truck down to a thin layer; the removed snow becomes the blade's load.
    const x0 = Math.min(p.x - p.dir * halfW, bladeX); const x1 = Math.max(p.x - p.dir * halfW, bladeX);
    for (let c = Math.max(0, Math.floor(x0 / colW)); c <= Math.min(cols - 1, Math.ceil(x1 / colW)); c++) {
      const h = heightField[c];
      if (h > KEEP_PX) { p.load += h - KEEP_PX; heightField[c] = KEEP_PX + (h - KEEP_PX) * 0.06; }
    }
    // Rolling berm just ahead of the blade (re-scraped next frame, so it travels with the truck).
    const bermH = Math.min(46, cap, 4 + Math.sqrt(p.load) * 2.1);
    for (let k = 0; k < BERM_PROFILE.length; k++) {
      const c = Math.round((bladeX + p.dir * (k + 1) * colW) / colW);
      if (c < 0 || c >= cols) continue;
      const target = bermH * BERM_PROFILE[k];
      if (heightField[c] < target) { p.load = Math.max(0, p.load - (target - heightField[c])); heightField[c] = target; }
    }
    p.load *= Math.pow(0.55, dt); // snow thrown aside / compacted
    // Spray off the blade edge.
    if (bermH > 6 && Math.random() < Math.min(0.9, dt * 22)) emitPuff?.(bladeX + p.dir * 5, H - bermH, p.dir, "winter", 2, 1.35);
    const bob = Math.sin(p.t * 16) * 0.6;
    drawSprite(ctx, p.x, H - KEEP_PX + 1 + bob, p.dir, Math.floor(p.t * 3) % 2 === 0);
    if ((p.dir > 0 && p.x - halfW > W + 8) || (p.dir < 0 && p.x + halfW < -8)) {
      truck = null;
      nextIn = 70 + Math.random() * 70;
    }
  }

  function reset() { truck = null; nextIn = 40 + Math.random() * 40; }

  return { stepAndDraw, reset, get active() { return Boolean(truck); }, spawnNow: (W) => spawn(W) };
}
