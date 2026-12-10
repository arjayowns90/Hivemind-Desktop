// Transparent animated splash: tiny pixel-art bees streaming between the window edges and the tower's holes,
// faint golden flight trails, honey-drip shimmer, a very quiet synthesized hum, and the boot status / handoff.
//  - Inside the desktop shell: polls the native `splash_status` command (the shell starts the Node server, then
//    fades and closes this window once the main window has loaded).
//  - In a normal browser (served by the local server): polls same-origin GET /api/health and hands off to "/".
//    ?preview=1 adds a dark backdrop and never navigates away (screenshot verification).

const params = new URLSearchParams(location.search);
const PREVIEW = params.get("preview") === "1";
const ipc = window.__TAURI_INTERNALS__ || null;
if (PREVIEW) document.body.classList.add("preview");

const stage = document.getElementById("stage");
const hero = document.getElementById("hero");
const hiveImg = document.getElementById("hive");
const canvas = document.getElementById("bee-canvas");
const ctx = canvas.getContext("2d");
const barFill = document.getElementById("barFill");
const statusEl = document.getElementById("status");
const errEl = document.getElementById("errText");
const muteBtn = document.getElementById("mute");

// ---------------------------------------------------------------- hive geometry (splash_hive.png pixel space)
const IMG_W = 677, IMG_H = 788; // v2 hero (clean straight front tile rows)
// Glowing side holes of the stacked hexagonal tower: [x, y, face] (face: -1 left, 0 front, 1 right).
const HOLES = [
  [281, 124, 0], [372, 159, 0], [281, 193, 0], [306, 230, 0], [395, 265, 0], [323, 300, 0], [280, 333, 0], [389, 334, 0],
  [222, 92, -1], [227, 130, -1], [223, 198, -1], [223, 303, -1], [227, 339, -1],
  [449, 93, 1], [466, 122, 1], [457, 162, 1], [449, 199, 1], [439, 239, 1], [456, 300, 1],
];
const TOWER_CENTER = [338, 215];
// Honey strands / drips for the glossy shimmer: [x, yTop, yBottom].
const STRANDS = [[222, 372, 556], [358, 384, 560], [457, 392, 560], [435, 410, 436], [367, 742, 786]];

let W = 0, H = 0, dpr = 1;
let hive = { x: 0, y: 0, s: 1 };
function layout() {
  dpr = Math.min(2, window.devicePixelRatio || 1);
  W = window.innerWidth; H = window.innerHeight;
  canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
  const r = hiveImg.getBoundingClientRect();
  hive = { x: r.left, y: r.top, s: r.width / IMG_W || (476 / IMG_H) };
}
const toScreen = (x, y) => [hive.x + x * hive.s, hive.y + y * hive.s];
window.addEventListener("resize", layout);

// ---------------------------------------------------------------- pixel-art bee sprites
// 11 x 7 px, facing right. k charcoal, y gold, h gold highlight, e eye, w wing, v wing edge.
const BEE_UP = [
  "....v..v...",
  "...wv.wv...",
  "...wwwww...",
  "..hhkhhkkk.",
  ".kyykyykkek",
  "..yykyykkk.",
  "...k...k...",
];
const BEE_DOWN = [
  "...........",
  "...........",
  "..vwwwwv...",
  "..hwwwwkkk.",
  ".kyykyykkek",
  "..yykyykkk.",
  "...k...k...",
];
const PAL = { k: "#2b2017", y: "#f2b33d", h: "#ffd877", e: "#fff6dc", w: "rgba(255,255,255,0.55)", v: "rgba(255,255,255,0.85)" };
function makeSprite(rows, flip) {
  const c = document.createElement("canvas");
  c.width = rows[0].length; c.height = rows.length;
  const g = c.getContext("2d");
  rows.forEach((row, y) => [...row].forEach((ch, x) => {
    if (!PAL[ch]) return;
    g.fillStyle = PAL[ch];
    g.fillRect(flip ? row.length - 1 - x : x, y, 1, 1);
  }));
  return c;
}
const SPRITES = { up: [makeSprite(BEE_UP, false), makeSprite(BEE_UP, true)], down: [makeSprite(BEE_DOWN, false), makeSprite(BEE_DOWN, true)] };

// ---------------------------------------------------------------- bees
const rand = (a, b) => a + Math.random() * (b - a);
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const BEE_COUNT = 18;

function edgePoint() {
  const side = pick(["left", "right", "top", "bottom"]);
  const m = 24;
  if (side === "left") return [-m, rand(H * 0.05, H * 0.95)];
  if (side === "right") return [W + m, rand(H * 0.05, H * 0.95)];
  if (side === "top") return [rand(W * 0.05, W * 0.95), -m];
  return [rand(W * 0.05, W * 0.95), H + m];
}
function bezier(p0, p1, p2, p3, t) {
  const u = 1 - t;
  return [
    u * u * u * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t * t * t * p3[0],
    u * u * u * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t * t * t * p3[1],
  ];
}

class Bee {
  constructor(i) {
    this.trail = []; this.flap = rand(0, 1); this.flapHz = rand(16, 24); this.wobble = rand(0, Math.PI * 2);
    this.state = "wait"; this.timer = rand(0, 3.2) + i * 0.08; // staggered start: never a synchronized march
    this.pos = [-100, -100]; this.alpha = 0; this.scale = 1; this.face = 0;
  }
  plan(inbound) {
    const hole = pick(HOLES);
    const [hx, hy] = toScreen(hole[0], hole[1]);
    // approach / leave the hole from outside the tower face it sits on
    const out = hole[2] === 0
      ? [rand(-0.5, 0.5), rand(0.35, 1)]
      : [hole[2] * rand(0.7, 1), rand(-0.6, 0.6)];
    const n = Math.hypot(out[0], out[1]) || 1;
    const reach = rand(55, 140);
    const near = [hx + (out[0] / n) * reach, hy + (out[1] / n) * reach];
    const edge = edgePoint();
    const mid = [(edge[0] + near[0]) / 2 + rand(-160, 160), (edge[1] + near[1]) / 2 + rand(-120, 120)];
    this.path = inbound ? [edge, mid, near, [hx, hy]] : [[hx, hy], near, mid, edge];
    const len = Math.hypot(edge[0] - hx, edge[1] - hy) * 1.25;
    this.dur = len / rand(95, 210); // px per second: varied speeds
    this.t = 0; this.inbound = inbound; this.depth = rand(0.85, 1.25);
  }
  update(dt) {
    if (this.state === "wait") { this.timer -= dt; if (this.timer <= 0) { this.plan(true); this.state = "fly"; this.trail = []; } return; }
    if (this.state === "inside") { this.timer -= dt; if (this.timer <= 0) { this.plan(false); this.state = "fly"; this.trail = []; } return; }
    this.t = Math.min(1, this.t + dt / this.dur);
    const e = this.t < 0.5 ? 2 * this.t * this.t : 1 - Math.pow(-2 * this.t + 2, 2) / 2; // ease in-out
    const tt = this.inbound ? e : e; // same curve shape both ways
    const p = bezier(...this.path, tt);
    const prev = this.pos;
    this.wobble += dt * rand(5, 8);
    const amp = 2.2 * Math.sin(this.t * Math.PI);
    this.pos = [p[0] + Math.cos(this.wobble) * amp, p[1] + Math.sin(this.wobble * 1.3) * amp];
    const dx = this.pos[0] - prev[0];
    if (Math.abs(dx) > 0.05) this.face = dx < 0 ? 1 : 0;
    // closer to the hole = farther away / smaller, and the bee fades as it slips inside
    const atHole = this.inbound ? this.t : 1 - this.t;
    this.scale = this.depth * (1 - 0.3 * atHole * atHole);
    this.alpha = atHole > 0.94 ? Math.max(0, (1 - atHole) / 0.06) : Math.min(1, (1 - atHole) * 8 + 0.4);
    this.trail.push([this.pos[0], this.pos[1]]);
    if (this.trail.length > 22) this.trail.shift();
    if (this.t >= 1) {
      if (this.inbound) { this.state = "inside"; this.timer = rand(0.4, 2.6); this.alpha = 0; }
      else { this.state = "wait"; this.timer = rand(0.1, 1.8); }
      this.trail = [];
    }
  }
}
const bees = Array.from({ length: BEE_COUNT }, (_, i) => new Bee(i));

// faint golden dust motes shed by the trails
const motes = [];

function drawTrail(b) {
  const tr = b.trail;
  if (tr.length < 3) return;
  // keep only the last ~35-60 px of path
  let len = 0; let start = tr.length - 1;
  const maxLen = 38 + 20 * b.depth;
  for (let i = tr.length - 1; i > 0; i--) { len += Math.hypot(tr[i][0] - tr[i - 1][0], tr[i][1] - tr[i - 1][1]); start = i - 1; if (len > maxLen) break; }
  const n = tr.length - 1 - start;
  for (let i = start + 1; i < tr.length; i++) {
    const k = (i - start) / n; // 0 tail -> 1 head
    ctx.strokeStyle = `rgba(255, 206, 112, ${(0.3 * k * k * b.alpha).toFixed(3)})`;
    ctx.lineWidth = 0.35 + 1.05 * k;
    ctx.beginPath(); ctx.moveTo(tr[i - 1][0], tr[i - 1][1]); ctx.lineTo(tr[i][0], tr[i][1]); ctx.stroke();
  }
  if (Math.random() < 0.06 && b.alpha > 0.5) { const p = tr[Math.max(0, start)]; motes.push({ x: p[0], y: p[1], vx: rand(-6, 6), vy: rand(2, 10), life: 1 }); }
}
function drawMotes(dt) {
  for (let i = motes.length - 1; i >= 0; i--) {
    const m = motes[i];
    m.life -= dt * 1.4; m.x += m.vx * dt; m.y += m.vy * dt;
    if (m.life <= 0) { motes.splice(i, 1); continue; }
    ctx.fillStyle = `rgba(255, 220, 140, ${(0.45 * m.life).toFixed(3)})`;
    ctx.fillRect(Math.round(m.x), Math.round(m.y), 1, 1);
  }
}
function drawBee(b) {
  if (b.state !== "fly" || b.alpha <= 0.01) return;
  const frame = (b.flap % 1) < 0.5 ? "up" : "down";
  const spr = SPRITES[frame][b.face];
  const s = Math.max(1, Math.round(b.scale * 1)); // integer pixel scale keeps the sprite crisp
  const w = spr.width * s, h = spr.height * s;
  ctx.globalAlpha = b.alpha;
  ctx.drawImage(spr, Math.round(b.pos[0] - w / 2), Math.round(b.pos[1] - h / 2), w, h);
  ctx.globalAlpha = 1;
}
function drawShimmer(time) {
  for (let i = 0; i < STRANDS.length; i++) {
    const [x, y0, y1] = STRANDS[i];
    const period = 2.6 + i * 0.45;
    const ph = ((time / 1000 + i * 0.73) % period) / period;
    if (ph > 0.75) continue; // a short pause between glints
    const k = ph / 0.75;
    const [sx, sy] = toScreen(x, y0 + (y1 - y0) * k);
    const len = 9 * hive.s + 4;
    const a = Math.sin(k * Math.PI) * 0.55;
    const g = ctx.createLinearGradient(sx, sy - len, sx, sy + len);
    g.addColorStop(0, "rgba(255,240,200,0)"); g.addColorStop(0.5, `rgba(255,248,222,${a.toFixed(3)})`); g.addColorStop(1, "rgba(255,240,200,0)");
    ctx.fillStyle = g;
    ctx.beginPath(); ctx.ellipse(sx, sy, 1.3, len, 0, 0, Math.PI * 2); ctx.fill();
  }
}

let last = performance.now();
let running = true;
function frame(now) {
  if (!running) return;
  requestAnimationFrame(frame);
  const dt = Math.min(0.05, (now - last) / 1000); last = now;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  ctx.imageSmoothingEnabled = false;
  ctx.lineCap = "round";
  drawShimmer(now);
  for (const b of bees) { b.update(dt); b.flap += dt * b.flapHz; drawTrail(b); }
  drawMotes(dt);
  for (const b of bees) drawBee(b);
}

// ---------------------------------------------------------------- quiet organic bee buzz (real clip if present, else realistic wingbeat model)
const HUM_GAIN = 0.04;
const CLIP_GAIN = 0.18;
let audio = null;
let muted = (() => { try { return localStorage.getItem("hmd_splash_muted") === "1"; } catch { return false; } })();

function buildOrganicBeeBuzz(ac) {
  // Real honeybee wingbeat (~230 Hz air-puff impulses + soft formant buzz + gentle Doppler/stereo drift, NOT a flat synth chord)
  const master = ac.createGain(); master.gain.value = 0;
  const pan = ac.createStereoPanner ? ac.createStereoPanner() : null;
  const form1 = ac.createBiquadFilter(); form1.type = "bandpass"; form1.frequency.value = 460; form1.Q.value = 2.6;
  const form2 = ac.createBiquadFilter(); form2.type = "bandpass"; form2.frequency.value = 940; form2.Q.value = 3.2;
  const hp = ac.createBiquadFilter(); hp.type = "highpass"; hp.frequency.value = 160;
  const lp = ac.createBiquadFilter(); lp.type = "lowpass"; lp.frequency.value = 1850; lp.Q.value = 0.7;

  // Air turbulence noise buffer (2s looping)
  const len = ac.sampleRate * 2;
  const buf = ac.createBuffer(1, len, ac.sampleRate);
  const ch = buf.getChannelData(0);
  let last = 0;
  for (let i = 0; i < len; i++) { last = last * 0.65 + (Math.random() * 2 - 1) * 0.35; ch[i] = last; }
  const noise = ac.createBufferSource(); noise.buffer = buf; noise.loop = true;

  // Wingbeat amplitude modulator (~228 Hz pulse) + slow organic flight pitch/proximity wander
  const wingGain = ac.createGain(); wingGain.gain.value = 0.55;
  const wingMod = ac.createOscillator(); wingMod.type = "sine"; wingMod.frequency.value = 228;
  const wingDepth = ac.createGain(); wingDepth.gain.value = 0.45;
  wingMod.connect(wingDepth).connect(wingGain.gain);

  // Subtle fundamental wing-hum harmonic (very soft, modulated by pitch wander)
  const bodyOsc = ac.createOscillator(); bodyOsc.type = "triangle"; bodyOsc.frequency.value = 228;
  const bodyGain = ac.createGain(); bodyGain.gain.value = 0.14;
  bodyOsc.connect(bodyGain).connect(form1);

  // Slow irregular flight Doppler & proximity swell (makes it sound like a single bee zipping near/away)
  const drift1 = ac.createOscillator(); drift1.type = "sine"; drift1.frequency.value = 0.37;
  const driftFreq = ac.createGain(); driftFreq.gain.value = 14;
  drift1.connect(driftFreq).connect(wingMod.frequency);
  drift1.connect(driftFreq).connect(bodyOsc.frequency);

  const swell = ac.createGain(); swell.gain.value = 0.65;
  const drift2 = ac.createOscillator(); drift2.type = "sine"; drift2.frequency.value = 0.53;
  const swellDepth = ac.createGain(); swellDepth.gain.value = 0.32;
  drift2.connect(swellDepth).connect(swell.gain);

  if (pan) {
    const panLfo = ac.createOscillator(); panLfo.type = "sine"; panLfo.frequency.value = 0.29;
    const panDepth = ac.createGain(); panDepth.gain.value = 0.35;
    panLfo.connect(panDepth).connect(pan.pan);
    panLfo.start();
    noise.connect(wingGain);
    wingGain.connect(form1); wingGain.connect(form2);
    form1.connect(hp); form2.connect(hp);
    hp.connect(lp).connect(swell).connect(pan).connect(master).connect(ac.destination);
    return { ac, master, targetGain: HUM_GAIN, nodes: [noise, wingMod, bodyOsc, drift1, drift2, panLfo] };
  }
  noise.connect(wingGain);
  wingGain.connect(form1); wingGain.connect(form2);
  form1.connect(hp); form2.connect(hp);
  hp.connect(lp).connect(swell).connect(master).connect(ac.destination);
  return { ac, master, targetGain: HUM_GAIN, nodes: [noise, wingMod, bodyOsc, drift1, drift2] };
}

function startHum() {
  if (PREVIEW) return; // never play audio during headless preview / screenshot runs
  try {
    // Prefer a real bundled audio clip (web/assets/bee_buzz.ogg or .mp3) if present, else organic wingbeat model
    const el = new Audio();
    el.loop = true; el.volume = 0;
    let fellBack = false;
    // A clip that fails to load / decode / play drops straight into the synthesized wingbeat buzz (once).
    const clipFailed = () => {
      if (fellBack || !audio || audio.el !== el) return; // already fell back, or the splash already stopped the hum
      fellBack = true;
      clearInterval(audio.timer); audio = null;
      el.onerror = null;
      try { el.pause(); el.removeAttribute("src"); el.load(); } catch { /* ignore */ }
      startSynthBuzz();
    };
    const tryClip = (urls, idx = 0) => {
      if (idx >= urls.length) { startSynthBuzz(); return; }
      fetch(urls[idx], { method: "HEAD" }).then((r) => {
        // The Tauri asset protocol / dev server may answer a missing file with an HTML fallback page: only accept a
        // real audio/* response, never a false positive.
        const type = (r.headers.get("content-type") || "").toLowerCase();
        if (!r.ok || !type.startsWith("audio/")) { tryClip(urls, idx + 1); return; }
        el.onerror = clipFailed;
        el.src = urls[idx];
        audio = { el, targetGain: CLIP_GAIN, timer: null };
        const fadeInClip = () => {
          if (!audio || !audio.el || muted) return;
          el.play().then(() => {
            let v = 0;
            clearInterval(audio.timer);
            audio.timer = setInterval(() => {
              v = Math.min(CLIP_GAIN, v + CLIP_GAIN / 18);
              el.volume = v;
              if (v >= CLIP_GAIN) clearInterval(audio.timer);
            }, 60);
          }).catch(clipFailed);
        };
        fadeInClip();
      }).catch(() => tryClip(urls, idx + 1));
    };
    tryClip(["assets/bee_buzz.ogg", "assets/bee_buzz.mp3", "assets/bee_buzz.wav"]);
  } catch { audio = null; }
}

function startSynthBuzz() {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    const ac = new AC();
    const built = buildOrganicBeeBuzz(ac);
    built.nodes.forEach((n) => { try { n.start(); } catch { /* already started */ } });
    audio = built;
    const fadeIn = () => {
      if (!audio || !audio.ac || muted) return;
      const t = ac.currentTime;
      audio.master.gain.cancelScheduledValues(t);
      audio.master.gain.setValueAtTime(audio.master.gain.value, t);
      audio.master.gain.linearRampToValueAtTime(audio.targetGain, t + 1.4);
    };
    if (ac.state === "running") fadeIn();
    else {
      ac.resume().then(() => { if (ac.state === "running") fadeIn(); }).catch(() => {});
      const unlock = () => { ac.resume().then(fadeIn).catch(() => {}); window.removeEventListener("pointerdown", unlock); window.removeEventListener("keydown", unlock); };
      window.addEventListener("pointerdown", unlock); window.addEventListener("keydown", unlock);
    }
  } catch { audio = null; }
}
function setMuted(m) {
  muted = m;
  try { localStorage.setItem("hmd_splash_muted", m ? "1" : "0"); } catch { /* ignore */ }
  muteBtn.classList.toggle("off", m);
  muteBtn.title = m ? "Unmute buzz" : "Mute buzz";
  if (!audio) return;
  if (audio.el) { audio.el.volume = m ? 0 : audio.targetGain; return; }
  const t = audio.ac.currentTime;
  audio.master.gain.cancelScheduledValues(t);
  audio.master.gain.setValueAtTime(audio.master.gain.value, t);
  audio.master.gain.linearRampToValueAtTime(m ? 0 : audio.targetGain, t + 0.25);
}
function stopHum(ms = 480) {
  if (!audio) return;
  const cur = audio; audio = null;
  if (cur.el) {
    clearInterval(cur.timer);
    try { cur.el.onerror = null; cur.el.pause(); cur.el.src = ""; } catch { /* ignore */ }
    return;
  }
  const { ac, master, nodes } = cur;
  try {
    const t = ac.currentTime;
    master.gain.cancelScheduledValues(t); master.gain.setValueAtTime(master.gain.value, t); master.gain.linearRampToValueAtTime(0, t + ms / 1000);
  } catch { /* ignore */ }
  setTimeout(() => { try { nodes.forEach((n) => n.stop()); } catch { /* ignore */ } ac.close().catch(() => {}); }, ms + 60);
}
muteBtn.addEventListener("click", () => setMuted(!muted));
muteBtn.classList.toggle("off", muted);

// ---------------------------------------------------------------- status + handoff
let shown = 0;
function setStatus(text, progress) {
  if (text) statusEl.textContent = text;
  if (progress != null) { shown = Math.max(shown, progress); barFill.style.width = `${Math.round(shown * 100)}%`; }
}
let fading = false;
function fadeOut() {
  if (fading) return; fading = true;
  setStatus("Ready", 1);
  stopHum(450);
  stage.classList.add("out");
  setTimeout(() => { running = false; }, 600);
}
function showError(msg) {
  document.body.classList.add("failed");
  errEl.textContent = msg;
}
document.getElementById("quit").addEventListener("click", () => {
  if (ipc?.invoke) ipc.invoke("app_quit").catch(() => window.close()); else window.close();
});

async function pollShell() {
  for (;;) {
    let s = null;
    try { s = await ipc.invoke("splash_status"); } catch { s = null; }
    if (s) {
      setStatus(s.text, s.progress);
      if (s.error) { showError(s.error); stopHum(); return; }
      if (s.fade) { fadeOut(); return; }
    }
    await new Promise((r) => setTimeout(r, 160));
  }
}
async function pollHealth() {
  const t0 = performance.now();
  let fake = 0.1;
  for (;;) {
    let ok = false;
    try { const r = await fetch("/api/health", { cache: "no-store" }); ok = r.ok && (await r.json())?.ok === true; } catch { ok = false; }
    if (ok) {
      setStatus("Queen Bee & CLI bridge online", 0.92);
      if (PREVIEW) return; // screenshot mode: stay on the splash
      const rest = Math.max(0, 1800 - (performance.now() - t0));
      setTimeout(() => { fadeOut(); setTimeout(() => { location.replace("/"); }, 520); }, rest);
      return;
    }
    fake = Math.min(0.8, fake + 0.04);
    setStatus("Starting Queen Bee & CLI bridge...", fake);
    await new Promise((r) => setTimeout(r, 300));
  }
}

function boot() {
  layout();
  stage.classList.add("in");
  setStatus("Starting Queen Bee & CLI bridge...", 0.06);
  requestAnimationFrame((t) => { last = t; frame(t); });
  startHum();
  if (ipc?.invoke) pollShell(); else pollHealth();
}
if (hiveImg.complete && hiveImg.naturalWidth) boot(); else hiveImg.addEventListener("load", boot, { once: true });
hiveImg.addEventListener("error", () => { if (!W) boot(); }, { once: true });
window.hivemindSplash = { fadeOut, setStatus, showError };
