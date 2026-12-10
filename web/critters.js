// Cute pixel-art woodland & sky critters for the Hivemind Desktop seasonal weather overlay (web/seasons.js).
// Ground: Rabbit (chill -> startled "!" -> Fox chase!), Fox, Badger, Red Squirrel, Hedgehog,
//         Deer (Stag), Brown Bear, Wild Boar, Stoat/Ermine.
// Sky/Ground: Robin (swoops in, hops & pecks, flutters off!), Owl (glides across the sky).

const PX = 2.62; // crisp pixel block size (+4.8% larger, charming chunky pixels)

// Compact pixel-art frames (facing RIGHT; mirrored automatically when dir === -1).
// Legend per species maps single characters to hex colors; '.' or ' ' = transparent.
const SPRITES = {
  rabbit: {
    palWinter: { a: "#f1f5f9", b: "#cbd5e1", c: "#ffffff", e: "#0f172a", p: "#f4a6b8", t: "#94a3b8" },
    palWarm:   { a: "#a8825e", b: "#7c5c3e", c: "#efe4d4", e: "#0f172a", p: "#e899a8", t: "#5c432c" },
    frames: {
      // Sitting upright chilling (ears tall, fluffy tail)
      chill1: [
        "......aa....",
        "......ap....",
        ".....aap....",
        ".....aaaa...",
        "....aaaeac..",
        "....aaaaaa..",
        "...aaaccc...",
        "..aaaaaa....",
        ".caaaaaab...",
        ".caaaabbb...",
        "..bbbb.bb...",
      ],
      chill2: [
        ".....aa.....",
        "......aa....",
        ".....aap....",
        ".....aaaa...",
        "....aaaeac..",
        "....aaaaap..",
        "...aaaccc...",
        "..aaaaaa....",
        ".caaaaaab...",
        ".caaaabbb...",
        "..bbbb.bb...",
      ],
      // Crouched ready to hop
      crouch: [
        "............",
        "............",
        ".....aa.....",
        "......aap...",
        ".......aaaa.",
        "..aaaaaaeac.",
        ".caaaaaaaaa.",
        ".caaaaaabb..",
        "..bbbbbbbb..",
        "..bb....bb..",
      ],
      // Mid-air hop / full stretch bound (ears swept back!)
      hop: [
        "............",
        ".....aa.....",
        "......aaa...",
        "........aaa.",
        "...aaaaaaea.",
        ".ccaaaaaaaa.",
        "..aaaaaaaa..",
        ".bb......bb.",
        "bb........bb",
        "............",
      ],
    },
  },

  fox: {
    pal: { a: "#ea580c", b: "#c2410c", c: "#fff7ed", d: "#1e1b18", e: "#0f172a", w: "#ffffff" },
    frames: {
      trot1: [
        "...........d..d.",
        "..........aa.aa.",
        "..ww......aaaaa.",
        ".wcaa....aaaeaa.",
        "wcaaa...aaaacccd",
        ".aaaa..aaaaaa...",
        "..aaaaaaaaaaa...",
        "....aaaaaaaa....",
        "....a.aa..a.a...",
        "...d..d...d..d..",
      ],
      trot2: [
        "...........d..d.",
        "..........aa.aa.",
        ".www......aaaaa.",
        "wcaaa....aaaeaa.",
        ".aaaa...aaaacccd",
        "..aaaa.aaaaaa...",
        "...aaaaaaaaaa...",
        "....aaaaaaaa....",
        ".....aa...aa....",
        "....d..d.d..d...",
      ],
      run1: [
        "............d...",
        "..........d.aa..",
        "www........aaaa.",
        "caaaa.....aaaeaa",
        ".aaaaaaaaaaacccd",
        "..aaaaaaaaaaa...",
        "...aa......aa...",
        "..d.........dd..",
        ".d..............",
      ],
      run2: [
        "...........d....",
        ".........d.aa...",
        "www.......aaaaa.",
        "caaaa....aaaeaa.",
        ".aaaaaaaaaaacccd",
        "...aaaaaaaaaa...",
        ".....aa...aa....",
        "....dd.....dd...",
        "................",
      ],
      sniff: [
        "................",
        "..ww.......d.d..",
        ".wcaa.....aaaa..",
        "wcaaa....aaaaa..",
        ".aaaa...aaaaaa..",
        "..aaaaaaaaaaeaa.",
        "...aaaaaaaaacccd",
        "....aa.....aa...",
        "....d......d....",
      ],
    },
  },

  badger: {
    pal: { a: "#64748b", b: "#475569", c: "#f8fafc", d: "#1e293b", e: "#0f172a" },
    frames: {
      walk1: [
        "................",
        "..........cc....",
        "...aaaaaaaacc...",
        "..aaaaaaaaadcd..",
        ".daaaaaaaaacccd.",
        ".daaaaaaaaaaddd.",
        "..ddddddddddd...",
        "..dd..dd..dd.d..",
        "..d...d....d.d..",
      ],
      walk2: [
        "................",
        "..........cc....",
        "..aaaaaaaaacc...",
        ".daaaaaaaaadcd..",
        ".daaaaaaaaacccd.",
        "..aaaaaaaaaaddd.",
        "..ddddddddddd...",
        "...dd.dd.dd..d..",
        "...d...d..d.....",
      ],
      sniff: [
        "................",
        "................",
        "...aaaaaaaacc...",
        "..aaaaaaaaadcd..",
        ".daaaaaaaaaccc..",
        ".daaaaaaaaaaadd.",
        "..ddddddddddddd.",
        "..dd..dd...dd...",
      ],
    },
  },

  squirrel: {
    pal: { a: "#c2410c", b: "#9a3412", c: "#fed7aa", e: "#0f172a", d: "#7c2d12" },
    frames: {
      run1: [
        ".aaa........",
        "aabaa.......",
        "aaabaa...a..",
        ".aaaa...aaa.",
        "..aaa..aaea.",
        "...aaaaaaaa.",
        "....aaacaa..",
        "...d.....dd.",
      ],
      run2: [
        "..aaa.......",
        ".aabaa......",
        ".aaabaa..a..",
        "..aaa...aaa.",
        "...aaa.aaea.",
        "....aaaaaaa.",
        ".....aacaa..",
        "....dd...d..",
      ],
      perk: [
        ".aaa........",
        "aabaa..a....",
        "aaaba.aaa...",
        "aaaba.aaea..",
        ".aaa..aaac..",
        "..aaa.aaac..",
        "...aaaaa....",
        "...bbbbb....",
      ],
    },
  },

  hedgehog: {
    pal: { a: "#57534e", b: "#292524", c: "#d6c3a5", d: "#a89274", e: "#0f172a" },
    frames: {
      walk1: [
        "................",
        "...b.b.b.b......",
        "..babababab.....",
        ".bababababcc....",
        ".bababababcec...",
        "..bbbbbbbbccd...",
        "...d..d..d..d...",
      ],
      walk2: [
        "................",
        "..b.b.b.b.......",
        ".babababab......",
        ".bababababcc....",
        "..bababababec...",
        "..bbbbbbbbccd...",
        "....d..d..d.....",
      ],
    },
  },

  bird: {
    palWinter: { a: "#78716c", b: "#57534e", r: "#ef4444", c: "#f8fafc", e: "#0f172a", y: "#f59e0b" },
    palWarm:   { a: "#38bdf8", b: "#0284c7", r: "#f97316", c: "#fff7ed", e: "#0f172a", y: "#f59e0b" },
    frames: {
      flyUp: [
        "....bb......",
        "...baab.....",
        "....aa..aa..",
        ".bb.aaa.aea.",
        "..aaaaaaaryy",
        "....aarrr...",
        ".....ccc....",
      ],
      flyDown: [
        "............",
        "........aa..",
        ".bb.aaaaaea.",
        "..aaaaaaaryy",
        "...baaarrr..",
        "....bbccc...",
        ".....b......",
      ],
      hop: [
        ".......aa...",
        "......aaea..",
        "..b..aaaaryy",
        ".bbbaaaarrr.",
        "...baaaaccc.",
        "....aaccc...",
        ".....y..y...",
      ],
      peck: [
        "............",
        "..b.........",
        ".bbbaaa.....",
        "...baaaaa...",
        "....aaaraea.",
        ".....cccrryy",
        ".....y..y...",
      ],
    },
  },

  owl: {
    palWinter: { a: "#f1f5f9", b: "#cbd5e1", c: "#ffffff", d: "#94a3b8", e: "#f59e0b", k: "#0f172a" },
    palWarm:   { a: "#92400e", b: "#78350f", c: "#fde68a", d: "#451a03", e: "#f59e0b", k: "#0f172a" },
    frames: {
      flapUp: [
        "....dd......dd..",
        "...baab....baab.",
        "..baaaab..baaa..",
        "...aaaaaabaccca.",
        ".ddaaaaaaaacekec",
        "..daaaaaaaaccck.",
        "....bbbbbb......",
      ],
      glide: [
        "................",
        "..........aaaa..",
        "ddbbbbbaaaaccca.",
        ".baaaaaaaaacekec",
        "..daaaaaaaaccck.",
        "....bbbbbb......",
        "................",
      ],
      flapDown: [
        "................",
        "..........aaaa..",
        ".ddaaaaaabaccca.",
        "..daaaaaaaacekec",
        "...baaaab..ccck.",
        "....baab........",
        ".....dd.........",
      ],
    },
  },

  deer: {
    pal: { a: "#b45309", b: "#92400e", c: "#fef3c7", d: "#451a03", e: "#0f172a", h: "#d6b88c" },
    frames: {
      trot1: [
        "...............h..h.",
        "..............h.hh..",
        "...............hh...",
        "..............aaaa..",
        ".............aaaeaa.",
        ".............aaaaccd",
        "............aaa.....",
        "..c........aaaa.....",
        ".caaaaaaaaaaaa......",
        "..aaaaaaaaaaa.......",
        "...aaacccccaa.......",
        "...aa.....aa........",
        "..aa.......aa.......",
        "..a.........a.......",
        ".d...........d......",
      ],
      trot2: [
        "...............h..h.",
        "..............h.hh..",
        "...............hh...",
        "..............aaaa..",
        ".............aaaeaa.",
        ".............aaaaccd",
        "............aaa.....",
        "..c........aaaa.....",
        ".caaaaaaaaaaaa......",
        "..aaaaaaaaaaa.......",
        "...aaacccccaa.......",
        "....aa...aa.........",
        "....aa...aa.........",
        ".....a...a..........",
        "....d.....d.........",
      ],
      graze: [
        "....................",
        "....................",
        "....................",
        "....................",
        "..c.................",
        ".caaaaaaaaaaa.......",
        "..aaaaaaaaaaaa......",
        "...aaacccccaaaa..h..",
        "...aa.....aaaaaa.hh.",
        "...aa......aaaaaaa..",
        "...a........aaaeaa..",
        "..d..........aaaccd.",
        "....................",
      ],
      bound: [
        "................h..h",
        "...............h.hh.",
        "................hh..",
        "...............aaaa.",
        "..............aaaeaa",
        ".............aaaaccd",
        "..c........aaaa.....",
        ".caaaaaaaaaaaa......",
        "..aaaaaaaaaaa.......",
        "...aaacccccaa.......",
        "..aa.......aaa......",
        ".aa.........aaa.....",
        "d............d......",
      ],
    },
  },

  bear: {
    palWinter: { a: "#78350f", b: "#451a03", c: "#a16207", d: "#29150a", e: "#0f172a" },
    palWarm:   { a: "#6b3e26", b: "#4a2816", c: "#9a6646", d: "#26140a", e: "#0f172a" },
    frames: {
      walk1: [
        "..............bb....",
        "....aaaaaaa..bbbb...",
        "..aaaaaaaaaaabaaaa..",
        ".baaaaaaaaaaaabaeac.",
        ".baaaaaaaaaaaaacccd.",
        ".baaaaaaaaaaaaaaaa..",
        "..aaaaaaaaaaaaaaaa..",
        "..bbbbbbbbbbbbbbb...",
        "..bbb..bbb..bbb.bb..",
        "..bbb..bbb..bbb.bb..",
        "..ddd..ddd..ddd.dd..",
      ],
      walk2: [
        "..............bb....",
        "...aaaaaaaa..bbbb...",
        "..aaaaaaaaaaabaaaa..",
        ".baaaaaaaaaaaabaeac.",
        ".baaaaaaaaaaaaacccd.",
        ".baaaaaaaaaaaaaaaa..",
        "..aaaaaaaaaaaaaaaa..",
        "..bbbbbbbbbbbbbbb...",
        "...bbb.bbb.bbb..bb..",
        "...bbb.bbb.bbb..bb..",
        "...ddd.ddd.ddd..dd..",
      ],
      sit: [
        "........bb..bb......",
        ".......baaaaaab.....",
        "......baaaaeaaab....",
        "......baaaaccccd....",
        ".....baaaaaaaaa.....",
        "....baaaacccaaaa....",
        "...baaaaccccaaaa....",
        "...baaaaccccaaaaa...",
        "..bbaaaaaaaaaaaa....",
        "..bbbbbbbbbbbbbb....",
        "..dddd....dddddd....",
      ],
    },
  },

  boar: {
    pal: { a: "#57534e", b: "#3f3b37", c: "#78716c", d: "#1c1917", e: "#0f172a", t: "#fef3c7" },
    frames: {
      trot1: [
        "....b.b.b.......",
        "..bbbaaaaab.....",
        ".baaaaaaaaaab...",
        "daaaaaaaaaaeab..",
        ".baaaaaaaaaaatd.",
        "..bbbbbbbbbbttd.",
        "...bb..bb..bb...",
        "..d....d....d...",
      ],
      trot2: [
        "...b.b.b........",
        "..bbbaaaaab.....",
        ".baaaaaaaaaab...",
        "daaaaaaaaaaeab..",
        ".baaaaaaaaaaatd.",
        "..bbbbbbbbbbttd.",
        "....bb.bb.bb....",
        "....d..d..d.....",
      ],
      root: [
        "................",
        "...b.b.b........",
        "..bbbaaaaab.....",
        ".baaaaaaaaaa....",
        "daaaaaaaaaaab...",
        "..bbbbbbbbbeab..",
        "...bb..bb..ttd..",
        "...d...d........",
      ],
    },
  },

  stoat: {
    palWinter: { a: "#f8fafc", b: "#e2e8f0", c: "#ffffff", d: "#0f172a", e: "#0f172a" },
    palWarm:   { a: "#b45309", b: "#92400e", c: "#fef3c7", d: "#1e1b18", e: "#0f172a" },
    frames: {
      bound1: [
        "................",
        "...........aa...",
        "..........aaea..",
        "ddaaaa...aaaac..",
        "..aaaaaaaaaa....",
        "....aacccaa.....",
        "...bb.....bb....",
      ],
      bound2: [
        "................",
        ".........aa.....",
        "........aaea....",
        "dd..aaaaaaaac...",
        "..aaaaaaaaa.....",
        ".....aacaa......",
        "....bb...bb.....",
      ],
      peek: [
        "......aa....",
        ".....aaea...",
        ".....aaac...",
        ".....aacc...",
        "....aaacc...",
        "dd.aaaaac...",
        ".daaaaaaa...",
      ],
    },
  },
};

function drawPixelSprite(ctx, grid, pal, cx, footY, dir, px = PX) {
  const rows = grid.length;
  const cols = grid[0].length;
  const w = cols * px;
  const h = rows * px;
  ctx.save();
  ctx.translate(Math.round(cx), Math.round(footY));
  if (dir < 0) ctx.scale(-1, 1);
  const ox = -w * 0.5;
  const oy = -h;
  for (let r = 0; r < rows; r++) {
    const line = grid[r];
    for (let c = 0; c < cols; c++) {
      const ch = line[c];
      if (ch === "." || ch === " ") continue;
      const col = pal[ch];
      if (!col) continue;
      ctx.fillStyle = col;
      ctx.fillRect(Math.floor(ox + c * px), Math.floor(oy + r * px), Math.ceil(px), Math.ceil(px));
    }
  }
  ctx.restore();
}

function drawAlertBubble(ctx, x, y, alpha) {
  if (alpha <= 0.02) return;
  ctx.save();
  ctx.globalAlpha = Math.min(1, alpha);
  const rx = Math.round(x);
  const ry = Math.round(y);
  // Crisp tiny pixel "!" exclamation
  ctx.fillStyle = "#111827";
  ctx.fillRect(rx - 3, ry - 15, 6, 15);
  ctx.fillStyle = "#fbbf24";
  ctx.fillRect(rx - 1.5, ry - 13, 3, 7);
  ctx.fillRect(rx - 1.5, ry - 4, 3, 2.5);
  ctx.restore();
}

export function createCritters({ emitPuff }) {
  const active = [];
  let nextSpawnIn = 6 + Math.random() * 6; // the first critter shows up soon after a season is switched on

  function pickSurfaceY(x, W, H, heightField, cols, colW, season) {
    if (season === "summer" || cols < 2 || !heightField || heightField.length === 0) {
      return H - 2;
    }
    const col = Math.max(0, Math.min(cols - 1, Math.round(x / colW)));
    const h = heightField[col] || 0;
    // Sink paws 2-3px into soft snow/leaves so they look grounded in the drift
    return H - Math.max(0, h - Math.min(3.5, h * 0.14));
  }

  function kickPuff(x, y, dir, season, count = 2, strength = 1) {
    if (typeof emitPuff === "function") emitPuff(x, y, dir, season, count, strength);
  }

  function spawnSolo(W, H, season) {
    const dir = Math.random() < 0.5 ? 1 : -1;
    const startX = dir > 0 ? -36 : W + 36;
    // Weighted woodland & sky roster (11 species!)
    const r = Math.random();
    if (r < 0.22) {
      // Rabbit — ~58% chance it chills and triggers a Fox chase!
      const willChase = Math.random() < 0.58;
      const chillX = dir > 0 ? W * (0.28 + Math.random() * 0.30) : W * (0.42 + Math.random() * 0.30);
      active.push({
        kind: "rabbit",
        dir,
        x: startX,
        hopY: 0,
        hopVy: 0,
        phase: "hop",
        wait: 0,
        animT: 0,
        willChase,
        chillX,
        chillDur: 3.5 + Math.random() * 3.0,
        alertT: 0,
        foxSpawned: false,
        fleeing: false,
      });
    } else if (r < 0.34) {
      active.push({
        kind: "fox",
        dir,
        x: startX,
        hopY: 0,
        phase: "trot",
        speed: 52 + Math.random() * 18,
        pauseX: Math.random() < 0.5 ? W * (0.3 + Math.random() * 0.4) : -999,
        pauseDur: 1.4 + Math.random() * 1.4,
        pausedDone: false,
        wait: 0,
        animT: 0,
        chasing: false,
        alertT: 0,
      });
    } else if (r < 0.45) {
      // Deer (Stag) — trots in, grazes briefly, bounds off if startled!
      active.push({
        kind: "deer",
        dir,
        x: startX,
        hopY: 0,
        phase: "trot",
        speed: 48 + Math.random() * 16,
        pauseX: Math.random() < 0.65 ? W * (0.26 + Math.random() * 0.48) : -999,
        pauseDur: 2.2 + Math.random() * 2.0,
        pausedDone: false,
        wait: 0,
        animT: 0,
        fleeing: false,
        alertT: 0,
      });
    } else if (r < 0.55) {
      // Cozy Brown Bear — lumbers along, occasionally sits up!
      active.push({
        kind: "bear",
        dir,
        x: startX,
        hopY: 0,
        phase: "walk",
        speed: 24 + Math.random() * 9,
        pauseX: Math.random() < 0.6 ? W * (0.28 + Math.random() * 0.44) : -999,
        pauseDur: 2.4 + Math.random() * 2.0,
        pausedDone: false,
        wait: 0,
        animT: 0,
      });
    } else if (r < 0.67) {
      // Bird (Robin / Bluebird) — swoops in, lands to hop & peck, then flutters away!
      const landX = W * (0.22 + Math.random() * 0.56);
      const cruiseY = Math.max(24, H * (0.18 + Math.random() * 0.34));
      active.push({
        kind: "bird",
        dir,
        x: startX,
        y: cruiseY,
        cruiseY,
        hopY: 0,
        phase: "flyIn",
        landX,
        willLand: Math.random() < 0.72,
        speed: 105 + Math.random() * 35,
        pecksLeft: 2 + Math.floor(Math.random() * 3),
        wait: 0,
        animT: 0,
        fleeing: false,
        alertT: 0,
      });
    } else if (r < 0.76) {
      // Owl — glides peacefully across the upper sky!
      const cruiseY = Math.max(26, H * (0.12 + Math.random() * 0.26));
      active.push({
        kind: "owl",
        dir,
        x: startX,
        y: cruiseY,
        cruiseY,
        hopY: 0,
        phase: "fly",
        speed: 64 + Math.random() * 22,
        animT: 0,
      });
    } else if (r < 0.83) {
      active.push({
        kind: "badger",
        dir,
        x: startX,
        hopY: 0,
        phase: "walk",
        speed: 28 + Math.random() * 10,
        pauseX: Math.random() < 0.55 ? W * (0.25 + Math.random() * 0.5) : -999,
        pauseDur: 1.8 + Math.random() * 1.8,
        pausedDone: false,
        wait: 0,
        animT: 0,
        stepAcc: 0,
      });
    } else if (r < 0.89) {
      active.push({
        kind: "squirrel",
        dir,
        x: startX,
        hopY: 0,
        phase: "dart",
        speed: 98 + Math.random() * 28,
        dartLeft: 65 + Math.random() * 85,
        wait: 0,
        animT: 0,
        alertT: 0,
      });
    } else if (r < 0.94) {
      // Wild Boar — stout trot & root in snow/leaves
      active.push({
        kind: "boar",
        dir,
        x: startX,
        hopY: 0,
        phase: "trot",
        speed: 38 + Math.random() * 14,
        pauseX: Math.random() < 0.55 ? W * (0.26 + Math.random() * 0.48) : -999,
        pauseDur: 1.6 + Math.random() * 1.4,
        pausedDone: false,
        wait: 0,
        animT: 0,
      });
    } else if (r < 0.975) {
      // Stoat / Winter Ermine — quick bounding loops & upright peek!
      active.push({
        kind: "stoat",
        dir,
        x: startX,
        hopY: 0,
        phase: "bound",
        speed: 88 + Math.random() * 24,
        dartLeft: 70 + Math.random() * 80,
        wait: 0,
        animT: 0,
        alertT: 0,
      });
    } else {
      active.push({
        kind: "hedgehog",
        dir,
        x: startX,
        hopY: 0,
        phase: "walk",
        speed: 20 + Math.random() * 8,
        wait: 0,
        animT: 0,
      });
    }
  }

  function spawnChaseFox(rabbit, W) {
    // Fox enters from the edge BEHIND the chilling rabbit so it chases it across the whole window!
    const dir = rabbit.dir;
    const startX = dir > 0 ? -28 : W + 28;
    active.push({
      kind: "fox",
      dir,
      x: startX,
      hopY: 0,
      phase: "stalk",
      speed: 72,
      targetRabbit: rabbit,
      chasing: true,
      animT: 0,
      alertT: 0,
    });
  }

  function stepAndDraw(ctx, dt, W, H, heightField, cols, colW, season, mouse) {
    if (season === "off" || W < 80 || H < 80) return;

    if (active.length === 0) {
      nextSpawnIn -= dt;
      if (nextSpawnIn <= 0) {
        spawnSolo(W, H, season);
        nextSpawnIn = 14 + Math.random() * 22;
      }
    }

    for (let i = active.length - 1; i >= 0; i--) {
      const a = active[i];
      a.animT += dt;
      if (a.alertT > 0) a.alertT = Math.max(0, a.alertT - dt);

      const groundY = pickSurfaceY(a.x, W, H, heightField, cols, colW, season);

      // Cursor proximity startle for timid critters (rabbit, squirrel, deer, perched bird, stoat)!
      if (mouse?.active && (a.kind === "rabbit" || a.kind === "squirrel" || a.kind === "deer" || a.kind === "stoat" || (a.kind === "bird" && (a.phase === "hop" || a.phase === "peck")))) {
        const refY = (a.kind === "bird" && typeof a.y === "number") ? a.y - 8 : groundY - 16;
        const dMouse = Math.hypot(mouse.x - a.x, mouse.y - refY);
        if (dMouse < 48 && !a.fleeing) {
          a.fleeing = true;
          a.alertT = 0.85;
          a.wait = 0;
          a.dartLeft = 9999;
          a.dir = mouse.x > a.x ? -1 : 1;
          if (a.kind === "rabbit") a.phase = "flee";
          else if (a.kind === "deer") a.phase = "bound";
          else if (a.kind === "bird") { a.phase = "flyOut"; a.y = groundY - 4; }
          else if (a.kind === "stoat") a.phase = "bound";
          else a.phase = "dart";
          kickPuff(a.x, groundY, -a.dir, season, 4, 1.2);
        }
      }

      // ---- Per-species authentic movement ----
      if (a.kind === "rabbit") {
        if (a.phase === "chill") {
          a.hopY = 0;
          a.wait -= dt;
          // Halfway through chilling, sneak the Fox onto the screen behind the rabbit!
          if (a.willChase && !a.foxSpawned && a.wait <= 1.25) {
            a.foxSpawned = true;
            spawnChaseFox(a, W);
          }
          if (!a.willChase && a.wait <= 0) {
            a.phase = "hop";
            a.wait = 0.15;
          }
        } else {
          const fast = a.phase === "flee" || a.fleeing;
          if (a.hopY > 0 || a.hopVy > 0) {
            const vx = (fast ? 158 : 74) * a.dir;
            a.x += vx * dt;
            a.hopY += a.hopVy * dt;
            a.hopVy -= (fast ? 520 : 380) * dt;
            if (a.hopY <= 0) {
              a.hopY = 0;
              a.hopVy = 0;
              kickPuff(a.x - a.dir * 6, groundY, -a.dir, season, fast ? 3 : 2, fast ? 1.15 : 0.7);
              a.wait = fast ? 0.04 : (0.20 + Math.random() * 0.24);
              // Stop to chill once near chillX!
              if (!fast && !a.chilledDone && ((a.dir > 0 && a.x >= a.chillX) || (a.dir < 0 && a.x <= a.chillX))) {
                a.chilledDone = true;
                a.phase = "chill";
                a.wait = a.chillDur;
              }
            }
          } else {
            a.wait -= dt;
            if (a.wait <= 0) {
              a.hopVy = fast ? (145 + Math.random() * 25) : (105 + Math.random() * 22);
              a.hopY = 0.5;
              kickPuff(a.x - a.dir * 8, groundY, -a.dir, season, fast ? 4 : 2, fast ? 1.25 : 0.75);
            }
          }
        }
      } else if (a.kind === "fox") {
        if (a.chasing) {
          const rab = a.targetRabbit;
          const dist = rab ? Math.abs(rab.x - a.x) : 999;
          if (a.phase === "stalk") {
            a.x += a.dir * 64 * dt;
            a.hopY = Math.abs(Math.sin(a.animT * 9)) * 2.5;
            // Once the fox gets within ~150px (or onto screen near rabbit), STARTLE THE RABBIT & FULL CHASE!
            const onScreen = a.dir > 0 ? a.x > 26 : a.x < W - 26;
            if (rab && rab.phase === "chill" && (dist < Math.max(125, W * 0.28) || onScreen)) {
              rab.phase = "flee";
              rab.fleeing = true;
              rab.alertT = 0.95;
              rab.wait = 0;
              rab.hopVy = 155;
              rab.hopY = 1;
              kickPuff(rab.x, groundY, -rab.dir, season, 5, 1.3);
              a.phase = "chase";
            } else if (!rab || rab.phase !== "chill") {
              a.phase = "chase";
            }
          } else {
            // Sleek high-speed bounding gallop chasing the rabbit off screen!
            a.x += a.dir * 144 * dt;
            const bounce = Math.sin(a.animT * 14);
            a.hopY = Math.max(0, bounce) * 9.5;
            if (bounce < -0.82 && Math.random() < 0.45) {
              kickPuff(a.x - a.dir * 10, groundY, -a.dir, season, 2, 1.1);
            }
          }
        } else if (a.phase === "sniff") {
          a.hopY = 0;
          a.wait -= dt;
          if (a.wait <= 0) a.phase = "trot";
        } else {
          a.x += a.dir * a.speed * dt;
          a.hopY = Math.abs(Math.sin(a.animT * 9.5)) * 3.0;
          if (Math.random() < dt * 4.5) kickPuff(a.x - a.dir * 8, groundY, -a.dir, season, 1, 0.55);
          if (!a.pausedDone && a.pauseX > 0 && ((a.dir > 0 && a.x >= a.pauseX) || (a.dir < 0 && a.x <= a.pauseX))) {
            a.pausedDone = true;
            a.phase = "sniff";
            a.wait = a.pauseDur;
          }
        }
      } else if (a.kind === "badger") {
        if (a.phase === "sniff") {
          a.hopY = 0;
          a.wait -= dt;
          if (a.wait <= 0) a.phase = "walk";
        } else {
          a.x += a.dir * a.speed * dt;
          a.hopY = Math.abs(Math.sin(a.animT * 7.2)) * 1.8; // stout waddle
          if (Math.random() < dt * 3.5) kickPuff(a.x - a.dir * 6, groundY, -a.dir, season, 1, 0.45);
          if (!a.pausedDone && a.pauseX > 0 && ((a.dir > 0 && a.x >= a.pauseX) || (a.dir < 0 && a.x <= a.pauseX))) {
            a.pausedDone = true;
            a.phase = "sniff";
            a.wait = a.pauseDur;
          }
        }
      } else if (a.kind === "squirrel") {
        if (a.phase === "perk") {
          a.hopY = 0;
          a.wait -= dt;
          if (a.wait <= 0) {
            a.phase = "dart";
            a.dartLeft = 65 + Math.random() * 95;
            kickPuff(a.x - a.dir * 5, groundY, -a.dir, season, 2, 0.7);
          }
        } else {
          const stepX = (a.fleeing ? 150 : a.speed) * dt;
          a.x += a.dir * stepX;
          a.dartLeft -= stepX;
          a.hopY = Math.abs(Math.sin(a.animT * 18)) * 5.0; // springy squirrel skitter
          if (Math.random() < dt * 6) kickPuff(a.x - a.dir * 6, groundY, -a.dir, season, 1, 0.65);
          if (!a.fleeing && a.dartLeft <= 0 && a.x > 30 && a.x < W - 30) {
            a.phase = "perk";
            a.wait = 0.8 + Math.random() * 1.1;
          }
        }
      } else if (a.kind === "hedgehog") {
        a.x += a.dir * a.speed * dt;
        a.hopY = Math.abs(Math.sin(a.animT * 10)) * 0.9;
      } else if (a.kind === "deer") {
        if (a.phase === "graze") {
          a.hopY = 0;
          a.wait -= dt;
          if (a.wait <= 0) a.phase = "trot";
        } else if (a.phase === "bound" || a.fleeing) {
          a.x += a.dir * 138 * dt;
          const b = Math.sin(a.animT * 11);
          a.hopY = Math.max(0, b) * 14.0;
          if (b < -0.82 && Math.random() < 0.45) kickPuff(a.x - a.dir * 10, groundY, -a.dir, season, 3, 1.25);
        } else {
          a.x += a.dir * a.speed * dt;
          a.hopY = Math.abs(Math.sin(a.animT * 8.2)) * 3.2;
          if (Math.random() < dt * 3.5) kickPuff(a.x - a.dir * 8, groundY, -a.dir, season, 1, 0.55);
          if (!a.pausedDone && a.pauseX > 0 && ((a.dir > 0 && a.x >= a.pauseX) || (a.dir < 0 && a.x <= a.pauseX))) {
            a.pausedDone = true;
            a.phase = "graze";
            a.wait = a.pauseDur;
          }
        }
      } else if (a.kind === "bear") {
        if (a.phase === "sit") {
          a.hopY = 0;
          a.wait -= dt;
          if (a.wait <= 0) a.phase = "walk";
        } else {
          a.x += a.dir * a.speed * dt;
          a.hopY = Math.abs(Math.sin(a.animT * 5.2)) * 1.6; // heavy lumbering gait
          if (Math.random() < dt * 3.0) kickPuff(a.x - a.dir * 10, groundY, -a.dir, season, 2, 0.75);
          if (!a.pausedDone && a.pauseX > 0 && ((a.dir > 0 && a.x >= a.pauseX) || (a.dir < 0 && a.x <= a.pauseX))) {
            a.pausedDone = true;
            a.phase = "sit";
            a.wait = a.pauseDur;
          }
        }
      } else if (a.kind === "boar") {
        if (a.phase === "root") {
          a.hopY = 0;
          a.wait -= dt;
          if (Math.random() < dt * 4.5) kickPuff(a.x + a.dir * 14, groundY, a.dir, season, 1, 0.65);
          if (a.wait <= 0) a.phase = "trot";
        } else {
          a.x += a.dir * a.speed * dt;
          a.hopY = Math.abs(Math.sin(a.animT * 9.0)) * 2.2;
          if (Math.random() < dt * 4.0) kickPuff(a.x - a.dir * 8, groundY, -a.dir, season, 1, 0.6);
          if (!a.pausedDone && a.pauseX > 0 && ((a.dir > 0 && a.x >= a.pauseX) || (a.dir < 0 && a.x <= a.pauseX))) {
            a.pausedDone = true;
            a.phase = "root";
            a.wait = a.pauseDur;
          }
        }
      } else if (a.kind === "stoat") {
        if (a.phase === "peek") {
          a.hopY = 0;
          a.wait -= dt;
          if (a.wait <= 0) {
            a.phase = "bound";
            a.dartLeft = 75 + Math.random() * 85;
            kickPuff(a.x - a.dir * 5, groundY, -a.dir, season, 2, 0.7);
          }
        } else {
          const stepX = (a.fleeing ? 142 : a.speed) * dt;
          a.x += a.dir * stepX;
          a.dartLeft -= stepX;
          a.hopY = Math.abs(Math.sin(a.animT * 16)) * 5.8;
          if (Math.random() < dt * 5) kickPuff(a.x - a.dir * 6, groundY, -a.dir, season, 1, 0.55);
          if (!a.fleeing && a.dartLeft <= 0 && a.x > 34 && a.x < W - 34) {
            a.phase = "peek";
            a.wait = 0.9 + Math.random() * 1.1;
          }
        }
      } else if (a.kind === "bird") {
        if (a.phase === "flyIn") {
          a.x += a.dir * a.speed * dt;
          if (a.willLand) {
            const distToLand = (a.landX - a.x) * a.dir;
            const targetY = distToLand < 120 ? groundY : a.cruiseY + Math.sin(a.animT * 4.5) * 14;
            a.y += (targetY - a.y) * Math.min(1, dt * 3.8);
            if (distToLand <= 6 && Math.abs(a.y - groundY) < 12) {
              a.y = groundY;
              a.phase = "peck";
              a.wait = 0.7 + Math.random() * 0.6;
              kickPuff(a.x, groundY, -a.dir, season, 2, 0.55);
            }
          } else {
            a.y = a.cruiseY + Math.sin(a.animT * 4.5) * 16;
          }
        } else if (a.phase === "peck") {
          a.y = groundY;
          a.hopY = 0;
          a.wait -= dt;
          if (a.wait <= 0) {
            if (a.pecksLeft > 0) {
              a.pecksLeft--;
              a.phase = "hop";
              a.wait = 0.35 + Math.random() * 0.25;
            } else {
              a.phase = "flyOut";
              kickPuff(a.x, groundY, -a.dir, season, 3, 0.75);
            }
          }
        } else if (a.phase === "hop") {
          a.x += a.dir * 38 * dt;
          a.hopY = Math.abs(Math.sin(a.animT * 14)) * 5.5;
          a.y = groundY;
          a.wait -= dt;
          if (a.wait <= 0) {
            a.hopY = 0;
            a.phase = "peck";
            a.wait = 0.65 + Math.random() * 0.65;
          }
        } else {
          // flyOut — swoop gracefully up and off-screen!
          a.x += a.dir * (a.fleeing ? 165 : 125) * dt;
          a.y -= (a.fleeing ? 82 : 52) * dt;
          a.hopY = 0;
        }
      } else if (a.kind === "owl") {
        a.x += a.dir * a.speed * dt;
        a.y = a.cruiseY + Math.sin(a.animT * 2.4) * 10;
      }

      // Remove once fully exited off-screen
      if ((a.dir > 0 && a.x > W + 64) || (a.dir < 0 && a.x < -64) || (typeof a.y === "number" && a.y < -40)) {
        active.splice(i, 1);
        continue;
      }

      // ---- Draw crisp pixel sprite ----
      const spec = SPRITES[a.kind];
      let pal = spec.pal;
      let frame;
      if (a.kind === "rabbit") {
        pal = season === "winter" ? spec.palWinter : spec.palWarm;
        if (a.phase === "chill") frame = Math.sin(a.animT * 3.4) > 0.2 ? spec.frames.chill2 : spec.frames.chill1;
        else frame = a.hopY > 1.5 ? spec.frames.hop : spec.frames.crouch;
      } else if (a.kind === "fox") {
        if (a.phase === "sniff") frame = spec.frames.sniff;
        else if (a.phase === "chase") frame = Math.sin(a.animT * 14) > 0 ? spec.frames.run1 : spec.frames.run2;
        else frame = Math.sin(a.animT * 9.5) > 0 ? spec.frames.trot1 : spec.frames.trot2;
      } else if (a.kind === "badger") {
        if (a.phase === "sniff") frame = spec.frames.sniff;
        else frame = Math.sin(a.animT * 7.2) > 0 ? spec.frames.walk1 : spec.frames.walk2;
      } else if (a.kind === "squirrel") {
        if (a.phase === "perk") frame = spec.frames.perk;
        else frame = Math.sin(a.animT * 18) > 0 ? spec.frames.run1 : spec.frames.run2;
      } else if (a.kind === "deer") {
        if (a.phase === "graze") frame = spec.frames.graze;
        else if (a.phase === "bound" || a.fleeing) frame = spec.frames.bound;
        else frame = Math.sin(a.animT * 8.2) > 0 ? spec.frames.trot1 : spec.frames.trot2;
      } else if (a.kind === "bear") {
        pal = season === "winter" ? spec.palWinter : spec.palWarm;
        if (a.phase === "sit") frame = spec.frames.sit;
        else frame = Math.sin(a.animT * 5.2) > 0 ? spec.frames.walk1 : spec.frames.walk2;
      } else if (a.kind === "boar") {
        if (a.phase === "root") frame = spec.frames.root;
        else frame = Math.sin(a.animT * 9.0) > 0 ? spec.frames.trot1 : spec.frames.trot2;
      } else if (a.kind === "stoat") {
        pal = season === "winter" ? spec.palWinter : spec.palWarm;
        if (a.phase === "peek") frame = spec.frames.peek;
        else frame = Math.sin(a.animT * 16) > 0 ? spec.frames.bound1 : spec.frames.bound2;
      } else if (a.kind === "bird") {
        pal = season === "winter" ? spec.palWinter : spec.palWarm;
        if (a.phase === "peck") frame = Math.sin(a.animT * 8) > 0 ? spec.frames.peck : spec.frames.hop;
        else if (a.phase === "hop") frame = spec.frames.hop;
        else frame = Math.sin(a.animT * 18) > 0 ? spec.frames.flyUp : spec.frames.flyDown;
      } else if (a.kind === "owl") {
        pal = season === "winter" ? spec.palWinter : spec.palWarm;
        const flapCycle = Math.sin(a.animT * 4.2);
        frame = flapCycle > 0.55 ? spec.frames.flapUp : (flapCycle < -0.55 ? spec.frames.flapDown : spec.frames.glide);
      } else {
        frame = Math.sin(a.animT * 10) > 0 ? spec.frames.walk1 : spec.frames.walk2;
      }

      const isAirborne = (a.kind === "owl") || (a.kind === "bird" && (a.phase === "flyIn" || a.phase === "flyOut"));
      const footY = isAirborne ? a.y : (groundY - a.hopY);

      // Subtle soft ground shadow (only when grounded or close to surface)
      if (!isAirborne) {
        ctx.save();
        ctx.fillStyle = "rgba(15, 23, 42, 0.24)";
        const shW = Math.max(6, frame[0].length * PX * 0.42 * (1 - Math.min(0.45, a.hopY / 38)));
        ctx.beginPath();
        ctx.ellipse(a.x, groundY + 1, shW, 2.2, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }

      drawPixelSprite(ctx, frame, pal, a.x, footY, a.dir, PX);

      if (a.alertT > 0) {
        drawAlertBubble(ctx, a.x + a.dir * 4, footY - frame.length * PX - 4, a.alertT * 2);
      }
    }
  }

  function reset() {
    active.length = 0;
    nextSpawnIn = 5 + Math.random() * 5;
  }

  return { stepAndDraw, reset };
}
