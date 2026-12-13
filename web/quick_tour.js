// v1.2.3 Wave 3: Welcome card + interactive Quick Tour. Step 0 is a centred welcome card; steps 1-6 dim the window
// and cut a glowing spotlight around the real UI (dock panes / title-bar buttons) with a floating tooltip card that is
// always clamped inside the viewport (never off-screen, never a horizontal scrollbar: everything is position: fixed
// inside a clipped root, and the spotlight hole is an even-odd clip-path cut out of the dim layer).
// TOUR_STEPS / placeCard / shouldAutoOpenTour are pure (unit-tested in Node); createQuickTour builds the DOM on demand.

export const WELCOME = Object.freeze({
  title: "Welcome to Hivemind Desktop",
  lead: "Your local hive for every AI CLI on this PC.",
  bullets: Object.freeze([
    "Talk to Queen Bee: she splits work into waves and sends worker bees to Claude Code, Codex, Antigravity, local models and more.",
    "Live 7-day and 5-hour quotas steer every request to the right seat, so you never burn a limit by surprise.",
    "Every pane docks, tabs and pops out, and every shortcut is yours to change.",
  ]),
});

/** Spotlight steps. targets: CSS selectors whose visible boxes are unioned into one spotlight (first match wins per selector). */
export const TOUR_STEPS = Object.freeze([
  {
    id: "threads", title: "Projects & Threads",
    targets: ['[data-panel="threads"]'],
    body: "Projects and threads share one list on the left: open a project folder to see its chats, and use the folder icon on any chat to put it into a project. Use <b>↓ Import</b> to bring in chats from Claude Code, Codex and Antigravity, and drag a thread out into its own pane.",
  },
  {
    id: "chat", title: "Chat & Commands Strip",
    targets: ["#composerWrap", '[data-panel="commands"]'],
    body: "Talk to Queen Bee here. The quick <b>/g /o /a /f /n</b> pills pick a seat, <b>+</b> adds context and attachments, and the pills show model, permissions and the context meter. The mic starts inline voice.",
  },
  {
    id: "usage", title: "Live Usage & Model Controls",
    targets: ['[data-panel="charts"]', '[data-panel="models"]'],
    body: "Live 7-day and 5-hour quotas for every seat. Drag model cards left to right to set priority, and toggle each one between <b>BURN</b>, <b>NORMAL</b> and <b>SAVE</b>.",
  },
  {
    id: "protocol", title: "Protocol & Wave + Bees",
    targets: ['[data-panel="protocol"]', '[data-panel="bees"]'],
    body: "Control the pace: <b>Full Tilt</b>, <b>Normal</b>, <b>Wind Down</b> or <b>End Now</b>. Watch Queen Bee and the Queued, Buzzing and Finished bees as each wave runs.",
  },
  {
    id: "docking", title: "Docking & Layout Editor",
    targets: ["#btnLayout", "#btnLock"],
    body: "Drag any divider to an edge to dock a pane fully closed into an edge tab. <b>Alt+L</b> opens the Visual Layout Editor, press and hold on a pane to drag it, and <b>Ctrl+Z</b> undoes a layout change.",
  },
  {
    id: "search", title: "Quick Search, Keybinds & System Tray",
    targets: ["#btnSettings", "#winctl"],
    body: "<b>Ctrl+K</b> jumps anywhere. Customize every shortcut in <b>Settings › Keybinds</b>, and <b>×</b> tucks Hivemind into the Windows system tray so your bees keep working.",
  },
].map((s) => Object.freeze({ ...s, targets: Object.freeze([...s.targets]) })));

/**
 * Where to put the tooltip card. rect: the spotlight box ({ left, top, width, height }) or null (centre the card).
 * card: { w, h }; vp: { w, h }. Prefers right, left, below, above; the result is always clamped inside the viewport.
 */
export function placeCard(rect, card, vp, gap = 14, margin = 12) {
  const w = Math.min(card.w, Math.max(0, vp.w - 2 * margin));
  const h = Math.min(card.h, Math.max(0, vp.h - 2 * margin));
  const clampX = (x) => Math.max(margin, Math.min(x, vp.w - w - margin));
  const clampY = (y) => Math.max(margin, Math.min(y, vp.h - h - margin));
  if (!rect) return { left: clampX((vp.w - w) / 2), top: clampY((vp.h - h) / 2), side: "center", w, h };
  const r = { left: rect.left, top: rect.top, right: rect.left + rect.width, bottom: rect.top + rect.height };
  const midY = r.top + rect.height / 2 - h / 2; const midX = r.left + rect.width / 2 - w / 2;
  if (vp.w - r.right - gap - margin >= w) return { left: r.right + gap, top: clampY(midY), side: "right", w, h };
  if (r.left - gap - margin >= w) return { left: r.left - gap - w, top: clampY(midY), side: "left", w, h };
  if (vp.h - r.bottom - gap - margin >= h) return { left: clampX(midX), top: r.bottom + gap, side: "below", w, h };
  if (r.top - gap - margin >= h) return { left: clampX(midX), top: r.top - gap - h, side: "above", w, h };
  // The target fills the window: float the card over its lower part, still fully on-screen.
  return { left: clampX(midX), top: clampY(vp.h - h - margin), side: "over", w, h };
}

/**
 * Auto-open the tour exactly once on first launch: only when the server says settings.tourCompleted === false, and
 * never in demo / screenshot runs (?notour=1, ?demo=1, window.__HMD_SKIP_TOUR__) or in a popped-out panel window.
 */
export function shouldAutoOpenTour({ settings, search = "", skip = false, popout = false } = {}) {
  if (skip || popout) return false;
  if (!settings || settings.tourCompleted !== false) return false;
  const q = new URLSearchParams(String(search || "").replace(/^\?/, ""));
  if (q.get("notour") === "1" || q.get("demo") === "1") return false;
  return true;
}

/** Union of the visible boxes of the given selectors (a panel in a dock pane counts as its whole pane). */
export function measureTargets(selectors, doc = document) {
  let box = null;
  for (const sel of selectors) {
    let el = doc.querySelector(sel);
    if (!el || el.closest("#panelStore")) continue;
    el = el.closest(".dock-pane") || el;
    const r = el.getBoundingClientRect();
    if (!r || r.width < 2 || r.height < 2) continue;
    const st = doc.defaultView?.getComputedStyle?.(el);
    if (st && (st.visibility === "hidden" || st.display === "none")) continue;
    if (!box) box = { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
    else box = { left: Math.min(box.left, r.left), top: Math.min(box.top, r.top), right: Math.max(box.right, r.right), bottom: Math.max(box.bottom, r.bottom) };
  }
  if (!box) return null;
  const vw = doc.documentElement.clientWidth; const vh = doc.documentElement.clientHeight;
  const left = Math.max(0, box.left); const top = Math.max(0, box.top);
  const right = Math.min(vw, box.right); const bottom = Math.min(vh, box.bottom);
  if (right - left < 2 || bottom - top < 2) return null;
  return { left, top, width: right - left, height: bottom - top };
}

/** CSS clip-path for the dim layer: the whole window minus the spotlight rectangle (even-odd fill rule). */
export function spotlightClipPath(r) {
  const l = Math.round(r.left); const t = Math.round(r.top); const rr = Math.round(r.left + r.width); const b = Math.round(r.top + r.height);
  return `polygon(evenodd, 0 0, 100% 0, 100% 100%, 0 100%, 0 0, ${l}px ${t}px, ${l}px ${b}px, ${rr}px ${b}px, ${rr}px ${t}px, ${l}px ${t}px)`;
}

const escH = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/** The overlay. onDone(reason) runs once whenever the tour closes ("finish" | "skip" | "escape"). */
export function createQuickTour({ onDone = () => {}, steps = TOUR_STEPS } = {}) {
  let root = null; let step = 0; let timer = 0; let raf = 0;
  const total = steps.length;

  function close(reason = "skip") {
    if (!root) return;
    clearInterval(timer); cancelAnimationFrame(raf);
    window.removeEventListener("keydown", onKey, true);
    window.removeEventListener("resize", schedule);
    root.remove(); root = null;
    try { onDone(reason); } catch { /* ignore */ }
  }
  function onKey(e) {
    if (!root) return;
    if (e.key === "Escape") { e.preventDefault(); e.stopImmediatePropagation(); close("escape"); }
    else if (step > 0 && e.key === "ArrowRight") { e.preventDefault(); e.stopImmediatePropagation(); go(step + 1); }
    else if (step > 0 && e.key === "ArrowLeft") { e.preventDefault(); e.stopImmediatePropagation(); go(step - 1); }
  }
  function schedule() { cancelAnimationFrame(raf); raf = requestAnimationFrame(position); }

  function renderWelcome() {
    root.dataset.step = "0";
    root.querySelector(".qt-spot").hidden = true;
    cutout(null);
    const card = root.querySelector(".qt-card");
    card.className = "qt-card qt-welcome";
    card.innerHTML = `<div class="qt-hex" aria-hidden="true">⬢</div><h2 id="qtTitle">${escH(WELCOME.title)}</h2><p class="qt-lead">${escH(WELCOME.lead)}</p>
      <ul class="qt-bullets">${WELCOME.bullets.map((b) => `<li>${escH(b)}</li>`).join("")}</ul>
      <div class="qt-actions"><button type="button" class="btn ghost" data-qt="skip">Skip</button><button type="button" class="btn primary" data-qt="start">Start Quick Tour</button></div>`;
    card.querySelector('[data-qt="start"]').focus();
    position();
  }
  function renderStep() {
    const s = steps[step - 1];
    root.dataset.step = String(step);
    const card = root.querySelector(".qt-card");
    card.className = "qt-card qt-tip";
    card.innerHTML = `<div class="qt-top"><span class="qt-count" aria-label="Step ${step} of ${total}">${step} / ${total}</span><button type="button" class="qt-skip" data-qt="skip">Skip Tour</button></div>
      <h3 id="qtTitle">${escH(s.title)}</h3><p class="qt-body">${s.body}</p>
      <div class="qt-dots" aria-hidden="true">${steps.map((_, i) => `<i class="${i === step - 1 ? "on" : ""}"></i>`).join("")}</div>
      <div class="qt-actions"><button type="button" class="btn ghost" data-qt="back"${step === 1 ? " disabled" : ""}>Back</button><button type="button" class="btn primary" data-qt="next">${step === total ? "Finish" : "Next"}</button></div>`;
    card.querySelector('[data-qt="next"]').focus();
    position();
  }
  function position() {
    if (!root) return;
    const vp = { w: document.documentElement.clientWidth, h: document.documentElement.clientHeight };
    const card = root.querySelector(".qt-card");
    const spot = root.querySelector(".qt-spot");
    let rect = null;
    if (step > 0) {
      rect = measureTargets(steps[step - 1].targets);
      if (rect) {
        const pad = 6;
        const l = Math.max(2, rect.left - pad); const t = Math.max(2, rect.top - pad);
        const r = Math.min(vp.w - 2, rect.left + rect.width + pad); const b = Math.min(vp.h - 2, rect.top + rect.height + pad);
        Object.assign(spot.style, { left: `${l}px`, top: `${t}px`, width: `${Math.max(0, r - l)}px`, height: `${Math.max(0, b - t)}px` });
        spot.hidden = false;
        rect = { left: l, top: t, width: r - l, height: b - t };
        cutout(rect);
      } else {
        spot.hidden = true; cutout(null); // target not on screen: just dim + centre the card
      }
    }
    const p = placeCard(rect, { w: card.offsetWidth || 340, h: card.offsetHeight || 200 }, vp);
    card.style.left = `${Math.round(p.left)}px`; card.style.top = `${Math.round(p.top)}px`;
    card.dataset.side = p.side;
  }
  // Dim everything except the spotlight box (even-odd polygon = full window minus the hole).
  function cutout(r) {
    const dim = root.querySelector(".qt-dim");
    dim.style.clipPath = r ? spotlightClipPath(r) : "";
  }
  function go(n) {
    if (!root) return;
    if (n > total) { close("finish"); return; }
    step = Math.max(0, Math.min(total, n));
    if (step === 0) renderWelcome(); else renderStep();
  }
  function open({ at = 0 } = {}) {
    if (root) { go(at); return; }
    root = document.createElement("div");
    root.className = "qt-root";
    root.setAttribute("role", "dialog");
    root.setAttribute("aria-modal", "true");
    root.setAttribute("aria-labelledby", "qtTitle");
    root.innerHTML = '<div class="qt-dim"></div><div class="qt-spot" hidden></div><div class="qt-card"></div>';
    document.body.appendChild(root);
    root.addEventListener("click", (e) => {
      const b = e.target.closest("[data-qt]"); if (!b) return;
      const a = b.dataset.qt;
      if (a === "skip") close("skip");
      else if (a === "start") go(1);
      else if (a === "next") go(step + 1);
      else if (a === "back") go(step - 1);
    });
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", schedule);
    timer = setInterval(position, 500); // follows dock / layout changes while the tour is open
    go(at);
  }
  return { open, close, next: () => go(step + 1), back: () => go(step - 1), get step() { return step; }, get isOpen() { return Boolean(root); } };
}
