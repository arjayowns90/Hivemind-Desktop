// Arcade tab host: picker bar + one canvas, requestAnimationFrame loop (only while the tab is open), DPR scaling,
// keyboard / pointer routing to the active game module (web/games/*.js, see arcade_common.js for the contract).
import { readHi, saveHi } from "./games/arcade_common.js";

const GAMES = [
  { file: "game_flappy.js", id: "flappy", title: "Flappy Bee" },
  { file: "game_pinball.js", id: "pinball", title: "Hive Pinball" },
  { file: "game_breakout.js", id: "breakout", title: "Neon Brick Breaker" },
  { file: "game_invaders.js", id: "invaders", title: "Swarm Invaders" },
  { file: "game_honey_slice.js", id: "slice", title: "Honey Slice" },
  { file: "scene_diorama.js", id: "diorama", title: "Seasonal Diorama" },
  { file: "scene_wave.js", id: "wave", title: "Topographic Wave" },
];

export function createArcade(root) {
  root.innerHTML = `<div class="arcade">
    <div class="arcade-bar">${GAMES.map((g) => `<button class="pill-btn" data-g="${g.id}" data-tip="Play ${g.title}">${g.title}</button>`).join("")}<select class="arcade-pick" aria-label="Game" data-tip="Pick a game">${GAMES.map((g) => `<option value="${g.id}">${g.title}</option>`).join("")}</select><span class="arcade-hint" data-hint></span></div>
    <div class="arcade-field"><canvas tabindex="0" aria-label="Game canvas"></canvas><span class="arcade-fps" data-fps></span></div>
  </div>`;
  const canvas = root.querySelector("canvas");
  const ctx = canvas.getContext("2d");
  const hintEl = root.querySelector("[data-hint]");
  const fpsEl = root.querySelector("[data-fps]");
  let game = null; let meta = null; let active = false; let raf = 0; let last = 0; let w = 0; let h = 0;
  let frames = 0; let fpsAt = 0; let current = localStorage.getItem("hmd_arcade_game") || "flappy";
  const modules = new Map();

  function fit() {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    w = canvas.clientWidth; h = canvas.clientHeight;
    if (!w || !h) return;
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    game?.resize?.(w, h);
  }
  const ro = new ResizeObserver(() => fit());
  ro.observe(canvas);

  async function load(id) {
    const g = GAMES.find((x) => x.id === id) || GAMES[0];
    current = g.id; localStorage.setItem("hmd_arcade_game", g.id);
    root.querySelectorAll("[data-g]").forEach((b) => b.classList.toggle("on", b.dataset.g === g.id));
    root.querySelector(".arcade-pick").value = g.id;
    if (!modules.has(g.id)) modules.set(g.id, await import(`./games/${g.file}`));
    const mod = modules.get(g.id);
    try { game?.destroy?.(); } catch { /* ignore */ }
    meta = mod.meta || { id: g.id, title: g.title };
    fit();
    game = mod.create({ width: w || 800, height: h || 600, readHi: () => readHi(meta.id), saveHi: (s) => saveHi(meta.id, s) });
    game.resize?.(w || 800, h || 600);
    hintEl.textContent = meta.hint || "";
    canvas.focus({ preventScroll: true });
    if (active) start();
  }

  function frame(t) {
    raf = requestAnimationFrame(frame);
    const dt = Math.min(0.05, Math.max(0, (t - (last || t)) / 1000));
    last = t;
    if (!game || !w || !h) return;
    game.update(dt);
    ctx.save();
    game.draw(ctx, w, h);
    ctx.restore();
    frames++;
    if (t - fpsAt > 1000) { fpsEl.textContent = `${Math.round((frames * 1000) / (t - fpsAt))} fps`; frames = 0; fpsAt = t; }
  }
  function start() { if (!raf) { last = 0; fpsAt = performance.now(); frames = 0; raf = requestAnimationFrame(frame); } }
  function stop() { cancelAnimationFrame(raf); raf = 0; }

  const pos = (e) => { const r = canvas.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  canvas.addEventListener("pointerdown", (e) => { canvas.focus({ preventScroll: true }); canvas.setPointerCapture?.(e.pointerId); game?.onPointer?.("down", ...pos(e)); e.preventDefault(); });
  canvas.addEventListener("pointermove", (e) => game?.onPointer?.("move", ...pos(e)));
  canvas.addEventListener("pointerup", (e) => game?.onPointer?.("up", ...pos(e)));
  canvas.addEventListener("pointercancel", (e) => game?.onPointer?.("up", ...pos(e)));
  canvas.addEventListener("contextmenu", (e) => e.preventDefault());
  const GAME_KEYS = /^(Space|Arrow\w+|Key[A-Z]|Slash|Shift\w+|Enter)$/;
  const onKey = (down) => (e) => {
    if (!active || !game) return;
    if (document.activeElement && /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName)) return;
    if (!GAME_KEYS.test(e.code)) return;
    if (e.repeat && down && e.code !== "Space") return;
    game.onKey?.(e.code, down);
    e.preventDefault();
  };
  window.addEventListener("keydown", onKey(true));
  window.addEventListener("keyup", onKey(false));
  root.querySelector(".arcade-bar").addEventListener("click", (e) => { const b = e.target.closest("[data-g]"); if (b) load(b.dataset.g); });
  root.querySelector(".arcade-pick").addEventListener("change", (e) => load(e.target.value)); // narrow panes: compact picker

  return {
    async show() { active = true; if (!game) await load(current); else { fit(); start(); } canvas.focus({ preventScroll: true }); },
    hide() { active = false; stop(); },
    get current() { return current; },
    select: load,
  };
}
