// Hive Pinball — Canvas2D arcade module.
// A portrait space-themed table in fixed "table units" (400 x 720), scaled to fit the field.
// Physics: circle vs capsule segments / circles, fixed substeps, moving-flipper surface velocity,
// plus hard containment guards so the ball can never leave the table.

import {
  TWO_PI, clamp, rand, closestPointOnSeg, createParticles, createPopups, drawHud, drawBanner, roundRect,
} from "./arcade_common.js";

export const meta = {
  id: "pinball",
  title: "Hive Pinball",
  hint: "Z / Left flips left, / / Right flips right, hold Space (or click) to launch",
};

// ---- Table geometry (table units) -------------------------------------------------------------
const TW = 400, TH = 720;
const BALL_R = 9;
const GRAVITY = 960;
const MAX_SPEED = 1700;
const ARC_CX = 200, ARC_CY = 200, ARC_R = 180;
const LANE_INNER_X = 350, LANE_OUTER_X = 380, LANE_TOP_Y = 232, LANE_FLOOR_Y = 670;
const LANE_X = (LANE_INNER_X + LANE_OUTER_X) / 2;
const LANE_REST_Y = LANE_FLOOR_Y - BALL_R - 1;
const DRAIN_Y = TH + 24;

const FLIP_LEN = 64, FLIP_R = 7;
const FLIP_REST = 0.52, FLIP_UP = -0.5;
const FLIP_UP_SPEED = 20, FLIP_DOWN_SPEED = 11;
const LPIV = { x: 110, y: 612 }, RPIV = { x: 260, y: 612 };

const BUMPERS = [
  { x: 140, y: 192, r: 20 },
  { x: 230, y: 192, r: 20 },
  { x: 185, y: 264, r: 20 },
];
const LANE_GUIDES = [118, 162, 206, 250];
const ROLL_Y = 92;
const TARGET_Y = 336;
const TARGET_XS = [155, 185, 215];
const TARGET_HALF = 11;

// Slingshot triangles: [A, B, C]; kicker face is A-C.
const SLING_L = [[52, 400], [52, 470], [96, 530]];
const SLING_R = SLING_L.map(([x, y]) => [370 - x, y]);

function buildWalls() {
  const walls = [];
  const seg = (ax, ay, bx, by, r = 2, e = 0.45) => walls.push({ ax, ay, bx, by, r, e });
  // Top arc (inside of a half circle).
  const N = 28;
  for (let i = 0; i < N; i++) {
    const a0 = Math.PI + (i / N) * Math.PI, a1 = Math.PI + ((i + 1) / N) * Math.PI;
    seg(ARC_CX + Math.cos(a0) * ARC_R, ARC_CY + Math.sin(a0) * ARC_R, ARC_CX + Math.cos(a1) * ARC_R, ARC_CY + Math.sin(a1) * ARC_R, 2, 0.4);
  }
  seg(20, ARC_CY, 20, 480);                              // left wall
  seg(20, 480, LPIV.x, LPIV.y, 2, 0.3);                  // left inlane slope
  seg(LANE_INNER_X, LANE_TOP_Y, LANE_INNER_X, LANE_FLOOR_Y); // right wall / lane divider
  seg(LANE_INNER_X, 480, RPIV.x, RPIV.y, 2, 0.3);        // right inlane slope
  seg(LANE_OUTER_X, ARC_CY, LANE_OUTER_X, TH - 10);      // outer right wall
  seg(LANE_INNER_X, LANE_FLOOR_Y, LANE_OUTER_X, LANE_FLOOR_Y, 2, 0.2); // plunger floor
  for (const gx of LANE_GUIDES) seg(gx, 62, gx, 112, 3, 0.4);
  // Slingshot passive sides.
  for (const s of [SLING_L, SLING_R]) {
    seg(s[0][0], s[0][1], s[1][0], s[1][1], 3, 0.4);
    seg(s[1][0], s[1][1], s[2][0], s[2][1], 3, 0.4);
  }
  return walls;
}

const WALLS = buildWalls();

// ---- Collision helpers ---------------------------------------------------------------------------
const TABLE_MID_X = 185, TABLE_MID_Y = 420;

/** Push the ball out of capsule AB (radius rad). Returns the approach speed (>0) on contact, -1 if no contact. */
function collideSeg(b, ax, ay, bx, by, rad, e, svx = 0, svy = 0) {
  const cp = closestPointOnSeg(b.x, b.y, ax, ay, bx, by);
  let nx = b.x - cp.x, ny = b.y - cp.y;
  const min = BALL_R + rad;
  const d2 = nx * nx + ny * ny;
  if (d2 >= min * min) return -1;
  const d = Math.sqrt(d2);
  if (d < 1e-4) {
    const lx = bx - ax, ly = by - ay, L = Math.hypot(lx, ly) || 1;
    nx = -ly / L; ny = lx / L;
    if (nx * (TABLE_MID_X - cp.x) + ny * (TABLE_MID_Y - cp.y) < 0) { nx = -nx; ny = -ny; }
  } else { nx /= d; ny /= d; }
  b.x = cp.x + nx * min; b.y = cp.y + ny * min;
  const vn = (b.vx - svx) * nx + (b.vy - svy) * ny;
  if (vn < 0) { b.vx -= (1 + e) * vn * nx; b.vy -= (1 + e) * vn * ny; }
  b.nx = nx; b.ny = ny;
  return vn < 0 ? -vn : 0;
}

function collideCircle(b, cx, cy, r, e) {
  let nx = b.x - cx, ny = b.y - cy;
  const min = BALL_R + r, d2 = nx * nx + ny * ny;
  if (d2 >= min * min) return -1;
  const d = Math.sqrt(d2) || 1e-4;
  nx /= d; ny /= d;
  b.x = cx + nx * min; b.y = cy + ny * min;
  const vn = b.vx * nx + b.vy * ny;
  if (vn < 0) { b.vx -= (1 + e) * vn * nx; b.vy -= (1 + e) * vn * ny; }
  b.nx = nx; b.ny = ny;
  return vn < 0 ? -vn : 0;
}

// ---- Game ------------------------------------------------------------------------------------------
export function create(api) {
  let W = Math.max(0, api?.width || 0), H = Math.max(0, api?.height || 0);
  const readHiSafe = () => { try { return Number(api?.readHi?.()) || 0; } catch { return 0; } };
  let hi = readHiSafe();

  const particles = createParticles(220);
  const popups = createPopups(16);
  const stars = [];
  for (let i = 0; i < 140; i++) stars.push({ x: Math.random(), y: Math.random(), s: rand(0.5, 1.7), p: rand(0, TWO_PI), sp: rand(0.6, 2.2) });

  const ball = { x: LANE_X, y: LANE_REST_Y, vx: 0, vy: 0, nx: 0, ny: 0 };
  const trail = [];
  const flips = {
    L: { a: FLIP_REST, w: 0, key: false, ptr: false },
    R: { a: FLIP_REST, w: 0, key: false, ptr: false },
  };
  const bumperFlash = BUMPERS.map(() => 0);
  const SLINGS = [
    { a: SLING_L[0], c: SLING_L[2], tri: SLING_L, flash: 0 },
    { a: SLING_R[0], c: SLING_R[2], tri: SLING_R, flash: 0 },
  ];
  const lanesLit = [false, false, false];
  const targetsUp = [true, true, true];
  let targetsResetT = 0;

  let state = "ready";   // ready | play | drain | over
  let inLane = true;
  let charging = false, charge = 0, ptrCharge = false;
  let ballsLeft = 3, ballNo = 1, mult = 1;
  let drainT = 0, stillT = 0, time = 0, shake = 0;
  let scale = 1, ox = 0, oy = 0;
  let bgCache = null;

  const game = {
    score: 0,
    resize,
    update,
    draw,
    onKey,
    onPointer,
    destroy() { particles.clear(); popups.clear(); },
    get _debug() { return { x: ball.x, y: ball.y, state, inLane, ballsLeft, TW, TH }; },
  };

  function resize(w, h) {
    W = Math.max(0, Number(w) || 0); H = Math.max(0, Number(h) || 0);
    layout();
    bgCache = null;
  }

  function layout() {
    const s = Math.min((H - 36) / (TH + 12), (W - 16) / (TW + 28));
    scale = Number.isFinite(s) && s > 0.01 ? s : 0.01;
    ox = (W - TW * scale) / 2;
    oy = Math.max(30, (H - TH * scale) / 2 + 12);
    if (oy + TH * scale > H) oy = Math.max(0, H - TH * scale);
  }

  function addScore(pts, x, y, color = "#fde047") {
    const v = pts * mult;
    game.score += v;
    if (x !== undefined) popups.spawn(x, y, `+${v}`, color);
  }

  function resetBallToLane() {
    ball.x = LANE_X; ball.y = LANE_REST_Y; ball.vx = 0; ball.vy = 0;
    inLane = true; charging = false; charge = 0; ptrCharge = false; stillT = 0;
    trail.length = 0;
  }

  function newGame() {
    game.score = 0; ballsLeft = 3; ballNo = 1; mult = 1;
    lanesLit.fill(false); targetsUp.fill(true); targetsResetT = 0;
    particles.clear(); popups.clear();
    resetBallToLane();
    state = "ready";
  }

  function launch() {
    if (!inLane) return;
    const power = 880 + 720 * clamp(charge, 0, 1);
    inLane = false; charging = false; ptrCharge = false; charge = 0;
    ball.x = LANE_X; ball.y = LANE_REST_Y;
    ball.vx = 0; ball.vy = -power;
    if (state === "ready") state = "play";
    for (let i = 0; i < 8; i++) particles.spawn(LANE_X + rand(-6, 6), LANE_REST_Y + 8, { vx: rand(-40, 40), vy: rand(40, 140), life: 0.4, size: 2, color: "#f5b942" });
  }

  function rotateLanes(dir) {
    if (dir < 0) lanesLit.push(lanesLit.shift()); else lanesLit.unshift(lanesLit.pop());
  }

  function setFlip(side, src, down) {
    const f = flips[side];
    const was = f.key || f.ptr;
    f[src] = down;
    const now = f.key || f.ptr;
    if (!was && now && (state === "play" || state === "ready")) rotateLanes(side === "L" ? -1 : 1);
  }

  function onKey(code, down) {
    switch (code) {
      case "KeyZ": case "ArrowLeft": case "ShiftLeft":
        setFlip("L", "key", down); return true;
      case "Slash": case "ArrowRight": case "ShiftRight":
        setFlip("R", "key", down); return true;
      case "Space": case "Enter": case "ArrowDown":
        if (state === "over") { if (down) newGame(); return true; }
        if (inLane) {
          if (down) charging = true;
          else if (charging) launch();
        }
        return true;
      case "KeyR":
        if (down && state === "over") { newGame(); return true; }
        return false;
      default:
        return false;
    }
  }

  function onPointer(type, x, y) {
    if (type === "down") {
      if (state === "over") { newGame(); return; }
      if (inLane) { charging = true; ptrCharge = true; return; }
      const left = x < W / 2;
      setFlip(left ? "L" : "R", "ptr", true);
    } else if (type === "up") {
      if (ptrCharge && inLane) { charge = Math.max(charge, 0.72); launch(); }
      ptrCharge = false;
      setFlip("L", "ptr", false); setFlip("R", "ptr", false);
    }
  }

  // ---- Simulation ----
  function flipGeom(side, a) {
    const piv = side === "L" ? LPIV : RPIV;
    const dx = side === "L" ? Math.cos(a) : -Math.cos(a);
    return { px: piv.x, py: piv.y, tx: piv.x + dx * FLIP_LEN, ty: piv.y + Math.sin(a) * FLIP_LEN };
  }

  function stepFlipper(f, h) {
    const held = f.key || f.ptr;
    const target = held ? FLIP_UP : FLIP_REST;
    const speed = held ? FLIP_UP_SPEED : FLIP_DOWN_SPEED;
    const prev = f.a;
    if (f.a > target) f.a = Math.max(target, f.a - speed * h);
    else if (f.a < target) f.a = Math.min(target, f.a + speed * h);
    f.w = h > 0 ? (f.a - prev) / h : 0;
  }

  function collideFlipper(side) {
    const f = flips[side];
    const g = flipGeom(side, f.a);
    // Surface velocity at the contact point (computed after the closest point is known).
    const cp = closestPointOnSeg(ball.x, ball.y, g.px, g.py, g.tx, g.ty);
    const d = cp.t * FLIP_LEN;
    let svx, svy;
    if (side === "L") { svx = -f.w * d * Math.sin(f.a); svy = f.w * d * Math.cos(f.a); }
    else { svx = f.w * d * Math.sin(f.a); svy = f.w * d * Math.cos(f.a); }
    const hit = collideSeg(ball, g.px, g.py, g.tx, g.ty, FLIP_R, 0.28, svx, svy);
    if (hit > 0 && Math.abs(f.w) > 1 && Math.hypot(ball.vx, ball.vy) > 500) {
      for (let i = 0; i < 4; i++) particles.spawn(ball.x, ball.y + 6, { vx: rand(-80, 80), vy: rand(-40, 60), life: 0.3, size: 2, color: "#fef3c7" });
    }
  }

  function substep(h) {
    const prevY = ball.y;
    ball.vy += GRAVITY * h;
    ball.x += ball.vx * h;
    ball.y += ball.vy * h;

    for (const wl of WALLS) collideSeg(ball, wl.ax, wl.ay, wl.bx, wl.by, wl.r, wl.e);

    // Slingshot kicker faces.
    for (const s of SLINGS) {
      const hit = collideSeg(ball, s.a[0], s.a[1], s.c[0], s.c[1], 3, 0.5);
      if (hit > 70 && s.flash <= 0.05) {
        ball.vx += ball.nx * 430; ball.vy += ball.ny * 430;
        s.flash = 0.18; shake = Math.max(shake, 0.12);
        addScore(10, ball.x, ball.y - 12, "#7dd3fc");
        particles.burst(ball.x, ball.y, 6, "#7dd3fc", 120);
      }
    }

    // Pop bumpers.
    BUMPERS.forEach((bp, i) => {
      const hit = collideCircle(ball, bp.x, bp.y, bp.r, 0.5);
      if (hit >= 0 && bumperFlash[i] <= 0.06) {
        ball.vx += ball.nx * 360; ball.vy += ball.ny * 360;
        bumperFlash[i] = 0.25; shake = Math.max(shake, 0.1);
        addScore(100, bp.x, bp.y - bp.r - 8, "#f5b942");
        particles.burst(bp.x + ball.nx * bp.r, bp.y + ball.ny * bp.r, 10, "#f5b942", 170);
      }
    });

    // Drop targets.
    for (let i = 0; i < 3; i++) {
      if (!targetsUp[i]) continue;
      const tx = TARGET_XS[i];
      const hit = collideSeg(ball, tx - TARGET_HALF, TARGET_Y, tx + TARGET_HALF, TARGET_Y, 4, 0.35);
      if (hit > 40) {
        targetsUp[i] = false;
        addScore(200, tx, TARGET_Y - 16, "#fb7185");
        particles.burst(tx, TARGET_Y, 8, "#fb7185", 130);
        if (!targetsUp.some(Boolean)) {
          addScore(1000, 185, TARGET_Y - 36, "#fde047");
          popups.spawn(185, TARGET_Y - 54, "BANK COMPLETE", "#fde047");
          mult = Math.min(5, mult + 1);
          targetsResetT = 1.2;
        }
      }
    }

    // Flippers (they also move inside the substep).
    stepFlipper(flips.L, h); stepFlipper(flips.R, h);
    collideFlipper("L"); collideFlipper("R");

    // Rollover lanes.
    if ((prevY > ROLL_Y) !== (ball.y > ROLL_Y)) {
      for (let i = 0; i < 3; i++) {
        const lx = (LANE_GUIDES[i] + LANE_GUIDES[i + 1]) / 2;
        if (Math.abs(ball.x - lx) < 20 && !lanesLit[i]) {
          lanesLit[i] = true;
          addScore(50, lx, ROLL_Y + 18, "#a7f3d0");
          if (lanesLit.every(Boolean)) {
            lanesLit.fill(false);
            mult = Math.min(5, mult + 1);
            addScore(500, 185, 140, "#fde047");
            popups.spawn(185, 122, `MULTIPLIER x${mult}`, "#fde047");
          }
        }
      }
    }

    // Speed cap.
    const sp = Math.hypot(ball.vx, ball.vy);
    if (sp > MAX_SPEED) { ball.vx *= MAX_SPEED / sp; ball.vy *= MAX_SPEED / sp; }

    contain();
  }

  /** Hard containment: whatever happens numerically, the ball stays on the table. */
  function contain() {
    if (!Number.isFinite(ball.x) || !Number.isFinite(ball.y) || !Number.isFinite(ball.vx) || !Number.isFinite(ball.vy)) {
      resetBallToLane(); return;
    }
    const minX = 20 + BALL_R, maxX = LANE_OUTER_X - BALL_R;
    if (ball.x < minX) { ball.x = minX; if (ball.vx < 0) ball.vx = -ball.vx * 0.4; }
    if (ball.x > maxX) { ball.x = maxX; if (ball.vx > 0) ball.vx = -ball.vx * 0.4; }
    if (ball.y < ARC_CY) {
      const dx = ball.x - ARC_CX, dy = ball.y - ARC_CY, d = Math.hypot(dx, dy), lim = ARC_R - BALL_R;
      if (d > lim) {
        const nx = dx / d, ny = dy / d;
        ball.x = ARC_CX + nx * lim; ball.y = ARC_CY + ny * lim;
        const vn = ball.vx * nx + ball.vy * ny;
        if (vn > 0) { ball.vx -= 1.4 * vn * nx; ball.vy -= 1.4 * vn * ny; }
      }
    }
    // Lane: never let the ball pass through the plunger floor.
    if (ball.x > LANE_INNER_X && ball.y > LANE_REST_Y) { ball.y = LANE_REST_Y; if (ball.vy > 0) ball.vy = -ball.vy * 0.2; }
  }

  function update(dt) {
    dt = clamp(Number(dt) || 0, 0, 0.05);
    time += dt;
    shake = Math.max(0, shake - dt);
    for (let i = 0; i < bumperFlash.length; i++) bumperFlash[i] = Math.max(0, bumperFlash[i] - dt);
    for (const s of SLINGS) s.flash = Math.max(0, s.flash - dt);
    particles.update(dt); popups.update(dt);

    if (targetsResetT > 0) { targetsResetT -= dt; if (targetsResetT <= 0) targetsUp.fill(true); }

    if (charging && inLane) charge = Math.min(1, charge + dt * 1.15);

    if (state === "over") {
      stepFlipper(flips.L, dt); stepFlipper(flips.R, dt);
      return;
    }

    if (state === "drain") {
      stepFlipper(flips.L, dt); stepFlipper(flips.R, dt);
      drainT -= dt;
      if (drainT <= 0) {
        if (ballsLeft <= 0) {
          state = "over";
          try { api?.saveHi?.(game.score); } catch { /* ignore */ }
          hi = Math.max(hi, game.score);
        } else { ballNo++; resetBallToLane(); state = "play"; }
      }
      return;
    }

    if (inLane) {
      stepFlipper(flips.L, dt); stepFlipper(flips.R, dt);
      ball.x = LANE_X; ball.y = LANE_REST_Y; ball.vx = 0; ball.vy = 0;
      return;
    }

    const sp = Math.hypot(ball.vx, ball.vy);
    const n = clamp(Math.ceil((sp * dt) / 2.5), 8, 24);
    const h = dt / n;
    for (let i = 0; i < n; i++) substep(h);

    trail.push(ball.x, ball.y);
    if (trail.length > 20) trail.splice(0, 2);

    // Ball rolled back into the plunger lane and settled.
    if (ball.x > LANE_INNER_X && ball.y >= LANE_REST_Y - 2 && Math.abs(ball.vy) < 40) resetBallToLane();

    // Anti-stall nudge (only if the player is not deliberately cradling).
    const held = flips.L.key || flips.L.ptr || flips.R.key || flips.R.ptr;
    if (Math.hypot(ball.vx, ball.vy) < 12 && !held) stillT += dt; else stillT = 0;
    if (stillT > 2.5) { ball.vy = -320; ball.vx = rand(-160, 160); stillT = 0; popups.spawn(ball.x, ball.y - 14, "NUDGE", "#94a3b8"); }

    if (ball.y > DRAIN_Y) {
      ballsLeft--;
      state = "drain"; drainT = 1.1; mult = 1;
      popups.spawn(185, 560, ballsLeft > 0 ? "BALL LOST" : "LAST BALL LOST", "#fb7185");
      trail.length = 0;
    }
  }

  // ---- Rendering ----
  function ensureBg(ctx) {
    if (bgCache && bgCache.ctx === ctx && bgCache.w === W && bgCache.h === H) return bgCache;
    const neb1 = ctx.createRadialGradient(W * 0.2, H * 0.3, 0, W * 0.2, H * 0.3, Math.max(W, H) * 0.55);
    neb1.addColorStop(0, "rgba(88,60,180,0.28)"); neb1.addColorStop(1, "rgba(88,60,180,0)");
    const neb2 = ctx.createRadialGradient(W * 0.82, H * 0.75, 0, W * 0.82, H * 0.75, Math.max(W, H) * 0.5);
    neb2.addColorStop(0, "rgba(245,185,66,0.14)"); neb2.addColorStop(1, "rgba(245,185,66,0)");
    const field = ctx.createLinearGradient(0, 0, 0, TH);
    field.addColorStop(0, "#0d1330"); field.addColorStop(0.55, "#0a0f24"); field.addColorStop(1, "#060814");
    const planet = ctx.createRadialGradient(160, 430, 6, 185, 450, 78);
    planet.addColorStop(0, "rgba(125,211,252,0.32)"); planet.addColorStop(0.7, "rgba(37,99,235,0.14)"); planet.addColorStop(1, "rgba(37,99,235,0)");
    bgCache = { ctx, w: W, h: H, neb1, neb2, field, planet };
    return bgCache;
  }

  function tablePath(ctx) {
    ctx.beginPath();
    ctx.moveTo(20, TH);
    ctx.lineTo(20, ARC_CY);
    ctx.arc(ARC_CX, ARC_CY, ARC_R, Math.PI, TWO_PI);
    ctx.lineTo(LANE_OUTER_X, TH);
    ctx.closePath();
  }

  function draw(ctx, w, h) {
    if (!ctx) return;
    if ((w && w !== W) || (h && h !== H)) resize(w, h);
    if (W <= 0 || H <= 0) return;
    const bg = ensureBg(ctx);

    // Space backdrop.
    ctx.fillStyle = "#04060d"; ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = bg.neb1; ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = bg.neb2; ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = "#dbeafe";
    for (const s of stars) {
      ctx.globalAlpha = 0.35 + 0.45 * (0.5 + 0.5 * Math.sin(time * s.sp + s.p));
      ctx.fillRect(s.x * W, s.y * H, s.s, s.s);
    }
    ctx.globalAlpha = 1;

    ctx.save();
    const sx = shake > 0 ? rand(-1, 1) * shake * 10 : 0, sy = shake > 0 ? rand(-1, 1) * shake * 10 : 0;
    ctx.translate(ox + sx, oy + sy);
    ctx.scale(scale, scale);
    drawTable(ctx, bg);
    ctx.restore();

    drawHud(ctx, W, { score: game.score, hi: Math.max(hi, game.score), extra: `BALL ${Math.min(ballNo, 3)}/3   x${mult}` });

    if (state === "ready") drawBanner(ctx, W, H, "SPACE CADET PINBALL", "Hold Space or click to launch");
    else if (state === "over") drawBanner(ctx, W, H, "GAME OVER", `Score ${game.score}  -  Space / click to play again`);
  }

  function drawTable(ctx, bg) {
    // Cabinet rim.
    ctx.fillStyle = "#151a2b";
    roundRect(ctx, 6, ARC_CY - ARC_R - 12, TW - 12 + 2, TH - (ARC_CY - ARC_R) + 18, 18);
    ctx.fill();

    // Playfield.
    tablePath(ctx);
    ctx.fillStyle = bg.field; ctx.fill();

    ctx.save();
    tablePath(ctx); ctx.clip();
    // Planet + orbit art.
    ctx.fillStyle = bg.planet; ctx.fillRect(90, 350, 200, 200);
    ctx.strokeStyle = "rgba(125,211,252,0.16)"; ctx.lineWidth = 1.2;
    ctx.beginPath(); ctx.ellipse(185, 450, 110, 28, -0.25, 0, TWO_PI); ctx.stroke();
    ctx.beginPath(); ctx.ellipse(185, 450, 150, 44, -0.25, 0, TWO_PI); ctx.stroke();
    // Perspective grid.
    ctx.strokeStyle = "rgba(245,185,66,0.06)"; ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = -6; i <= 6; i++) { ctx.moveTo(185 + i * 12, 300); ctx.lineTo(185 + i * 60, TH); }
    for (let y = 320; y < TH; y += 26 + (y - 300) * 0.12) { ctx.moveTo(20, y); ctx.lineTo(LANE_INNER_X, y); }
    ctx.stroke();
    // Chase chevrons up the centre.
    for (let i = 0; i < 4; i++) {
      const y = 560 - i * 26;
      const on = Math.floor(time * 6) % 4 === i;
      ctx.strokeStyle = on ? "rgba(245,185,66,0.9)" : "rgba(245,185,66,0.18)";
      ctx.lineWidth = 3;
      ctx.beginPath(); ctx.moveTo(171, y + 8); ctx.lineTo(185, y - 4); ctx.lineTo(199, y + 8); ctx.stroke();
    }
    // Title.
    ctx.fillStyle = "rgba(245,185,66,0.55)";
    ctx.font = "800 13px system-ui, 'Segoe UI', sans-serif";
    ctx.textAlign = "center"; ctx.textBaseline = "middle";
    ctx.fillText("SPACE CADET", 185, 150);
    // Multiplier lights.
    for (let i = 0; i < 5; i++) {
      const lit = mult >= i + 1;
      ctx.fillStyle = lit ? "#f5b942" : "rgba(245,185,66,0.15)";
      ctx.beginPath(); ctx.arc(145 + i * 20, 395, 5, 0, TWO_PI); ctx.fill();
    }
    ctx.fillStyle = "rgba(255,255,255,0.35)"; ctx.font = "700 9px ui-monospace, Consolas, monospace";
    ctx.fillText("MULTIPLIER", 185, 410);
    // Ball indicator lights near drain.
    for (let i = 0; i < 3; i++) {
      ctx.fillStyle = i < ballsLeft ? "#7dd3fc" : "rgba(125,211,252,0.15)";
      ctx.beginPath(); ctx.arc(170 + i * 15, 690, 4, 0, TWO_PI); ctx.fill();
    }
    ctx.restore();

    // Bottom aprons (outside the play area below slopes).
    ctx.fillStyle = "#1a2036";
    ctx.beginPath(); ctx.moveTo(20, 480); ctx.lineTo(LPIV.x, LPIV.y); ctx.lineTo(LPIV.x, TH); ctx.lineTo(20, TH); ctx.closePath(); ctx.fill();
    ctx.beginPath(); ctx.moveTo(LANE_INNER_X, 480); ctx.lineTo(RPIV.x, RPIV.y); ctx.lineTo(RPIV.x, TH); ctx.lineTo(LANE_INNER_X, TH); ctx.closePath(); ctx.fill();
    // Lane shading.
    ctx.fillStyle = "rgba(255,255,255,0.03)";
    ctx.fillRect(LANE_INNER_X, LANE_TOP_Y, LANE_OUTER_X - LANE_INNER_X, LANE_FLOOR_Y - LANE_TOP_Y);

    // Walls.
    ctx.lineCap = "round"; ctx.lineJoin = "round";
    tablePath(ctx);
    ctx.strokeStyle = "#5b6886"; ctx.lineWidth = 6; ctx.stroke();
    ctx.strokeStyle = "rgba(245,185,66,0.55)"; ctx.lineWidth = 1.2; ctx.stroke();
    ctx.strokeStyle = "#8ea0c0";
    for (const wl of WALLS) {
      ctx.lineWidth = wl.r * 2 + 1;
      ctx.beginPath(); ctx.moveTo(wl.ax, wl.ay); ctx.lineTo(wl.bx, wl.by); ctx.stroke();
    }

    // Rollover lane lights.
    for (let i = 0; i < 3; i++) {
      const lx = (LANE_GUIDES[i] + LANE_GUIDES[i + 1]) / 2;
      ctx.fillStyle = lanesLit[i] ? "#a7f3d0" : "rgba(167,243,208,0.14)";
      ctx.beginPath(); ctx.moveTo(lx, 122); ctx.lineTo(lx - 6, 132); ctx.lineTo(lx + 6, 132); ctx.closePath(); ctx.fill();
      ctx.strokeStyle = "rgba(167,243,208,0.3)"; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(lx - 7, ROLL_Y); ctx.lineTo(lx + 7, ROLL_Y); ctx.stroke();
    }

    // Slingshots.
    for (const s of SLINGS) {
      const t = s.tri;
      ctx.fillStyle = s.flash > 0 ? "rgba(125,211,252,0.45)" : "rgba(125,211,252,0.12)";
      ctx.beginPath(); ctx.moveTo(t[0][0], t[0][1]); ctx.lineTo(t[1][0], t[1][1]); ctx.lineTo(t[2][0], t[2][1]); ctx.closePath(); ctx.fill();
      ctx.strokeStyle = s.flash > 0 ? "#e0f2fe" : "#7dd3fc"; ctx.lineWidth = 6;
      ctx.beginPath(); ctx.moveTo(s.a[0], s.a[1]); ctx.lineTo(s.c[0], s.c[1]); ctx.stroke();
    }

    // Drop targets.
    for (let i = 0; i < 3; i++) {
      const tx = TARGET_XS[i];
      if (targetsUp[i]) {
        ctx.fillStyle = "#fb7185";
        roundRect(ctx, tx - TARGET_HALF - 2, TARGET_Y - 5, TARGET_HALF * 2 + 4, 10, 3); ctx.fill();
        ctx.fillStyle = "rgba(255,255,255,0.5)"; ctx.fillRect(tx - TARGET_HALF, TARGET_Y - 4, TARGET_HALF * 2, 2);
      } else {
        ctx.strokeStyle = "rgba(251,113,133,0.3)"; ctx.lineWidth = 1;
        roundRect(ctx, tx - TARGET_HALF - 2, TARGET_Y - 5, TARGET_HALF * 2 + 4, 10, 3); ctx.stroke();
      }
    }

    // Pop bumpers.
    BUMPERS.forEach((bp, i) => {
      const f = bumperFlash[i];
      if (f > 0) { ctx.shadowColor = "#f5b942"; ctx.shadowBlur = 18; }
      ctx.fillStyle = f > 0 ? "#fde68a" : "#b7791f";
      ctx.beginPath(); ctx.arc(bp.x, bp.y, bp.r + 3, 0, TWO_PI); ctx.fill();
      ctx.shadowBlur = 0;
      ctx.fillStyle = "#1e2540";
      ctx.beginPath(); ctx.arc(bp.x, bp.y, bp.r - 2, 0, TWO_PI); ctx.fill();
      ctx.fillStyle = f > 0 ? "#fff7d6" : "#f5b942";
      ctx.beginPath(); ctx.arc(bp.x, bp.y, bp.r * 0.55, 0, TWO_PI); ctx.fill();
      // Light ring that pulses.
      ctx.strokeStyle = `rgba(245,185,66,${0.25 + 0.25 * Math.sin(time * 3 + i * 2)})`; ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.arc(bp.x, bp.y, bp.r + 7 + f * 30, 0, TWO_PI); ctx.stroke();
    });

    // Plunger.
    const pull = inLane ? charge * 22 : 0;
    ctx.fillStyle = "#3b4566"; ctx.fillRect(LANE_INNER_X + 4, LANE_FLOOR_Y + pull, LANE_OUTER_X - LANE_INNER_X - 8, 6);
    ctx.strokeStyle = "#8ea0c0"; ctx.lineWidth = 1.5;
    ctx.beginPath();
    const coils = 6, top = LANE_FLOOR_Y + 6 + pull, bottom = TH - 6, span = Math.max(2, bottom - top);
    for (let i = 0; i <= coils * 2; i++) {
      const yy = top + (i / (coils * 2)) * span, xx = LANE_X + (i % 2 ? 8 : -8);
      if (i) ctx.lineTo(xx, yy); else ctx.moveTo(xx, yy);
    }
    ctx.stroke();
    if (inLane && charge > 0) {
      ctx.fillStyle = "#f5b942";
      ctx.fillRect(LANE_OUTER_X + 4, LANE_FLOOR_Y - charge * 80, 4, charge * 80);
    }

    // Flippers.
    for (const side of ["L", "R"]) {
      const g = flipGeom(side, flips[side].a);
      const ang = Math.atan2(g.ty - g.py, g.tx - g.px);
      ctx.save();
      ctx.translate(g.px, g.py); ctx.rotate(ang);
      ctx.beginPath();
      ctx.arc(0, 0, FLIP_R + 2, Math.PI / 2, Math.PI * 1.5);
      ctx.lineTo(FLIP_LEN, -FLIP_R + 2);
      ctx.arc(FLIP_LEN, 0, FLIP_R - 2, -Math.PI / 2, Math.PI / 2);
      ctx.closePath();
      ctx.fillStyle = "#f5b942"; ctx.fill();
      ctx.strokeStyle = "#7c4a03"; ctx.lineWidth = 1.5; ctx.stroke();
      ctx.fillStyle = "#2a1c05"; ctx.beginPath(); ctx.arc(0, 0, 3, 0, TWO_PI); ctx.fill();
      ctx.restore();
    }

    particles.draw(ctx);

    // Ball trail + ball.
    if (state !== "drain" && state !== "over") {
      for (let i = 0; i < trail.length; i += 2) {
        ctx.globalAlpha = (i / trail.length) * 0.35;
        ctx.fillStyle = "#7dd3fc";
        ctx.beginPath(); ctx.arc(trail[i], trail[i + 1], BALL_R * (0.4 + 0.5 * i / trail.length), 0, TWO_PI); ctx.fill();
      }
      ctx.globalAlpha = 1;
      const by = ball.y + (inLane ? charge * 22 : 0);
      const g = ctx.createRadialGradient(ball.x - 3, by - 3, 1, ball.x, by, BALL_R);
      g.addColorStop(0, "#ffffff"); g.addColorStop(0.5, "#cbd5e1"); g.addColorStop(1, "#475569");
      ctx.fillStyle = g;
      ctx.beginPath(); ctx.arc(ball.x, by, BALL_R, 0, TWO_PI); ctx.fill();
    }

    popups.draw(ctx);
  }

  newGame();
  layout();
  return game;
}
