// v1.2.10 Chat Turn Scrubber: a slim vertical history rail in the LEFT air-gap of the main chat pane (beside the
// centered chat column, never over the text). Every user prompt + the reply that follows it is one numbered turn.
// Up to MAX_MARKS marks are shown, however long the chat: round dots for the turns near the current scroll position,
// slim ticks for compressed ranges further away, and a tiny ^ cap (jump to the first turn) when earlier turns exist
// above the dot window. Hovering / pointer-scrubbing shows a preview card (prompt, reply snippet, "N of Total", time);
// clicking scrolls the chat to that turn with a short highlight pulse. The rail hides itself when the pane is too
// narrow for a comfortable left margin or the chat has fewer than 2 turns. Zero dependencies.

export const MAX_MARKS = 28;
export const DOT_WINDOW = 14;
export const MIN_PANE_W = 900;
export const MIN_GAP_PX = 40;
export const PULSE_MS = 500;
const MARK_STEP_DOT = 9; // px per dot row
const MARK_STEP_TICK = 12; // px per tick row
const CARD_W = 280;

const REPLY_ROLES = new Set(["queen", "assistant", "worker"]);

/** Pure: strip markdown (fences, code, headings, bullets, emphasis, links, tags) to one clean line of plain text. */
export function plainSnippet(text, max = 400) {
  let s = String(text ?? "");
  s = s.replace(/```[^\n]*\n[\s\S]*?(```|$)/g, " ").replace(/~~~[^\n]*\n[\s\S]*?(~~~|$)/g, " ");
  s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  s = s.replace(/<[^>]+>/g, " ").replace(/`([^`]*)`/g, "$1");
  s = s.replace(/^\s{0,3}(#{1,6}\s+|>\s?|[-*+]\s+(\[[ xX]\]\s+)?|\d+[.)]\s+)/gm, "");
  s = s.replace(/(\*\*|__)(.+?)\1/g, "$2").replace(/(^|[^\w*])[*_]([^*_\n]+)[*_](?=[^\w*]|$)/g, "$1$2").replace(/~~(.+?)~~/g, "$1");
  s = s.replace(/^\s*([-*_]\s*){3,}$/gm, " ").replace(/\|/g, " ");
  s = s.replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
}

/** Pure: short local time ("4:22 PM") or "" for a missing / invalid timestamp. */
export function shortTime(at, locale) {
  const n = Number(at); if (!Number.isFinite(n) || n <= 0) return "";
  try { return new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }).format(new Date(n)); } catch { return ""; }
}

/**
 * Pure: pair each user message with the messages that follow it (its reply) into numbered turns.
 * Non-user messages with no user prompt before them become standalone turns; two user messages in a row make the
 * first one a standalone (unpaired) turn. -> [{ idx, firstMi, mis, prompt, reply, at }]
 */
export function groupTurns(msgs, { textOf = (m) => m?.text ?? "", hiddenMis = null } = {}) {
  const turns = [];
  let cur = null;
  (Array.isArray(msgs) ? msgs : []).forEach((m, mi) => {
    if (!m) return;
    if (hiddenMis?.has(mi)) return; // v1.3.9: not drawn in the chat (choice-card answer) -> no dot, no missing DOM node
    if (m.role === "user") {
      cur = { idx: turns.length, firstMi: mi, mis: [mi], prompt: textOf(m), reply: "", replyMi: -1, at: Number(m.at) || 0 };
      turns.push(cur);
      return;
    }
    if (!cur || cur.standalone) {
      cur = { idx: turns.length, firstMi: mi, mis: [mi], prompt: "", reply: textOf(m), replyMi: mi, at: Number(m.at) || 0, standalone: true };
      turns.push(cur);
      return;
    }
    cur.mis.push(mi);
    if (REPLY_ROLES.has(m.role) && cur.replyMi < 0) { cur.reply = textOf(m); cur.replyMi = mi; }
    else if (cur.replyMi < 0 && !cur.reply) cur.reply = textOf(m);
  });
  return turns;
}

/**
 * Pure: compress `total` turns into at most `max` marks around `active` (0-based).
 *  - total <= max: one dot per turn.
 *  - otherwise: a window of `dots` dots around the active turn, the ranges above / below it folded into ticks, and
 *    the latest turn always kept as the bottom dot. -> { marks: [{ kind, turn, from, to }], capTop }
 */
export function layoutMarks(total, active = total - 1, { max = MAX_MARKS, dots = DOT_WINDOW } = {}) {
  const n = Math.max(0, Math.floor(total)); max = Math.max(4, Math.floor(max) || MAX_MARKS);
  if (!n) return { marks: [], capTop: false };
  const a = Math.max(0, Math.min(n - 1, Math.floor(Number.isFinite(active) ? active : n - 1)));
  if (n <= max) return { marks: Array.from({ length: n }, (_, i) => ({ kind: "dot", turn: i, from: i, to: i })), capTop: false };
  const d = Math.max(1, Math.min(dots, max - 3));
  let ws = a - Math.floor(d / 2); ws = Math.max(0, Math.min(ws, n - d)); const we = ws + d - 1; // dot window [ws, we]
  const lastSeparate = we < n - 1; // the latest turn gets its own bottom dot
  const above = ws; const below = Math.max(0, (lastSeparate ? n - 1 : n) - (we + 1));
  const budget = max - d - (lastSeparate ? 1 : 0);
  let ta = 0; let tb = 0;
  if (above && below) { ta = Math.max(1, Math.round((budget * above) / (above + below))); tb = Math.max(1, budget - ta); if (ta + tb > budget) ta = Math.max(1, budget - tb); }
  else if (above) ta = budget; else if (below) tb = budget;
  ta = Math.min(ta, above); tb = Math.min(tb, below);
  const fold = (from, len, count) => {
    const out = [];
    for (let k = 0; k < count; k++) {
      const f = from + Math.floor((k * len) / count); const t = from + Math.floor(((k + 1) * len) / count) - 1;
      out.push({ kind: "tick", turn: f, from: f, to: Math.max(f, t) });
    }
    return out;
  };
  const marks = [...fold(0, above, ta)];
  for (let i = ws; i <= we; i++) marks.push({ kind: "dot", turn: i, from: i, to: i });
  marks.push(...fold(we + 1, below, tb));
  if (lastSeparate) marks.push({ kind: "dot", turn: n - 1, from: n - 1, to: n - 1 });
  return { marks, capTop: ws > 0 };
}

/** Pure: index of the mark that covers `turn` (or -1). */
export const markIndexOf = (marks, turn) => marks.findIndex((m) => turn >= m.from && turn <= m.to);

/** Pure: given ascending turn tops (px, relative to the scroller content) and an anchor y, the active turn index. */
export function activeTurnAt(tops, y) {
  if (!tops.length) return -1;
  let lo = 0; let hi = tops.length - 1; let best = 0;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (tops[mid] <= y) { best = mid; lo = mid + 1; } else hi = mid - 1; }
  return best;
}

/** Pure: should the rail show for this pane width / left gap / turn count? */
export const scrubberFits = ({ paneW, gap, turns }) => turns >= 2 && paneW >= MIN_PANE_W && gap >= MIN_GAP_PX;

/**
 * Pure: compute horizontal translateX shift (CSS px) for #turnScrubber when an auto-hide sidebar opens over the chat
 * pane, so the turn-history dots smoothly glide inward right beside the opening sidebar and back to 0 when closed or
 * pinned (Auto-Hide OFF). Handles both left and right auto-hide sidebars without overlapping or clipping.
 */
export function scrubberAutoHideShift({
  leftOpen = false, leftOverlayRight = null,
  rightOpen = false, rightOverlayLeft = null,
  railLeft = 0, railWidth = 20, hostWidth = 0, pad = 10,
} = {}) {
  const w = Math.max(railWidth, Number(hostWidth) || 0);
  const railRight = railLeft + railWidth;
  if (leftOpen && Number.isFinite(leftOverlayRight) && leftOverlayRight > railLeft - 8) {
    const need = Math.round(leftOverlayRight - railLeft + pad);
    const maxShift = Math.max(0, Math.round(w - railRight - 8));
    return Math.max(0, Math.min(maxShift, need));
  }
  if (rightOpen && Number.isFinite(rightOverlayLeft) && rightOverlayLeft < railRight + 8) {
    const need = Math.round(railRight + pad - rightOverlayLeft);
    const maxShift = Math.max(0, Math.round(railLeft - 8));
    return -Math.max(0, Math.min(maxShift, need));
  }
  return 0;
}

/**
 * createTurnScrubber({ host, scroller, list, getMessages(), textOf(m), threadKey() }) -> { update(), jumpTo(turn), state(), destroy() }
 * host = the positioned chat pane (#view-chat), scroller = #chatScroll, list = #chatList. Nothing runs synchronously
 * except building the (hidden) rail element; all reads happen in requestAnimationFrame.
 */
// v1.2.13: isBusy() = a divider drag is under way (the rail only follows the pane then; the per-turn re-measure waits),
// onIdle(fn) = subscribe to "the drag ended" (the deferred re-measure runs once, right then).
// v1.3.9: hiddenMis(msgs) = Set of message indexes the chat does not draw (choice-card answers); they never become turns.
export function createTurnScrubber({ host, scroller, list, getMessages = () => [], textOf, threadKey = () => "", isBusy = () => false, onIdle = null, tail = () => 0, hiddenMis = null } = {}) {
  const doc = host.ownerDocument; const win = doc.defaultView;
  const raf = (fn) => (win.requestAnimationFrame ? win.requestAnimationFrame(fn) : win.setTimeout(fn, 16));
  const rail = doc.createElement("nav");
  if (!doc.getElementById("turnScrubber")) rail.id = "turnScrubber";
  rail.className = "turn-scrubber"; rail.hidden = true;
  rail.setAttribute("aria-label", "Chat turns"); rail.setAttribute("data-no-drag", ""); rail.setAttribute("data-no-hold", ""); rail.setAttribute("data-edge-guard", ""); rail.tabIndex = 0; // v1.3.27: auto-hide sidebars read this real box (every chat)
  rail.innerHTML = `<div class="ts-track"></div><div class="ts-card" role="tooltip" hidden><div class="ts-title"></div><div class="ts-snip"></div><div class="ts-foot"><span class="ts-count"></span><span class="ts-time"></span></div></div>`;
  host.appendChild(rail);
  const track = rail.querySelector(".ts-track"); const card = rail.querySelector(".ts-card");

  let turns = []; let sig = ""; let tops = []; let active = -1; let layout = { marks: [], capTop: false };
  let hover = -1; let pointerIn = false; let jumpTarget = -1; let lastY = null; let scrubbing = null; let queued = false; let measureQueued = false; let destroyed = false;
  let trackHtml = null; let staleTops = false; let settle = null;

  const turnEl = (t) => (t ? list.querySelector(`[data-mi="${t.firstMi}"]`) : null);
  function measure() {
    measureQueued = false; if (destroyed) return;
    const base = list.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
    tops = turns.map((t) => { const el = turnEl(t); return el ? el.getBoundingClientRect().top - list.getBoundingClientRect().top + base : Infinity; });
    for (let i = 1; i < tops.length; i++) if (!Number.isFinite(tops[i])) tops[i] = tops[i - 1];
    if (tops.length && !Number.isFinite(tops[0])) tops[0] = 0;
    frame();
  }
  const schedule = () => { if (!queued) { queued = true; raf(() => { queued = false; frame(); }); } };
  const scheduleMeasure = () => { if (!measureQueued) { measureQueued = true; raf(measure); } };

  function computeActive() {
    if (!turns.length) return -1;
    // at the bottom: at (or below, v1.2.29 breathing room = tail()) the content end
    if (scroller.scrollHeight - (Number(tail()) || 0) - scroller.scrollTop - scroller.clientHeight < 4) return turns.length - 1;
    return activeTurnAt(tops, scroller.scrollTop + Math.min(120, scroller.clientHeight * 0.3));
  }

  let lastBaseLeft = 0;
  let lastHostW = 0;

  function syncAutoHideShift() {
    if (destroyed) return;
    const dock = doc.getElementById("dock");
    const openLeft = dock?.querySelector('.dock-cell.ah-cell[data-ah="left"].ah-open') || null;
    const openRight = dock?.querySelector('.dock-cell.ah-cell[data-ah="right"].ah-open') || null;
    if (!openLeft && !openRight) {
      rail.style.removeProperty("--ts-ah-shift");
      delete rail.dataset.ahShift;
      return;
    }
    const hr = host.getBoundingClientRect();
    const zoom = (hr.width && host.offsetWidth ? hr.width / host.offsetWidth : 1) || 1;
    const hostWidth = lastHostW || (hr.width / zoom);
    let leftOverlayRight = null;
    if (openLeft) {
      const cr = openLeft.getBoundingClientRect();
      const sz = parseFloat(openLeft.style.getPropertyValue("--ah-size")) || 0;
      if (sz > 0) leftOverlayRight = (cr.left - hr.left) / zoom + sz;
    }
    let rightOverlayLeft = null;
    if (openRight) {
      const cr = openRight.getBoundingClientRect();
      const sz = parseFloat(openRight.style.getPropertyValue("--ah-size")) || 0;
      if (sz > 0) rightOverlayLeft = (cr.right - hr.left) / zoom - sz;
    }
    const shift = scrubberAutoHideShift({
      leftOpen: Boolean(openLeft), leftOverlayRight,
      rightOpen: Boolean(openRight), rightOverlayLeft,
      railLeft: lastBaseLeft, railWidth: 20, hostWidth,
    });
    if (shift) {
      rail.style.setProperty("--ts-ah-shift", `${shift}px`);
      rail.dataset.ahShift = shift > 0 ? "right" : "left";
    } else {
      rail.style.removeProperty("--ts-ah-shift");
      delete rail.dataset.ahShift;
    }
  }

  function frame() {
    if (destroyed) return;
    const sr = scroller.getBoundingClientRect(); const lr = list.getBoundingClientRect(); const hr = host.getBoundingClientRect();
    const zoom = (hr.width && host.offsetWidth ? hr.width / host.offsetWidth : 1) || 1;
    const paneW = sr.width / zoom;
    const gap = (lr.left - sr.left) / zoom;
    if (!scrubberFits({ paneW, gap, turns: turns.length }) || sr.height / zoom < 120) { if (!rail.hidden) { rail.hidden = true; hideCard(); } return; }
    const nextActive = computeActive();
    const maxMarks = Math.max(4, Math.min(MAX_MARKS, Math.floor((sr.height / zoom - 60) / MARK_STEP_TICK)));
    // the marks never move under the pointer, except once an explicit jump has landed (the rail re-centers on it)
    const landed = jumpTarget >= 0 && nextActive === jumpTarget;
    if (landed) jumpTarget = -1;
    const frozen = (pointerIn || scrubbing) && !landed;
    if (!frozen || !layout.marks.length || layout.n !== turns.length || layout.max !== maxMarks) { layout = layoutMarks(turns.length, nextActive, { max: maxMarks }); layout.n = turns.length; layout.max = maxMarks; }
    active = nextActive;
    // geometry: centered in the scroller's height, horizontally centered in the left gap (max 30 px from the edge)
    const railH = layout.marks.reduce((h, m) => h + (m.kind === "dot" ? MARK_STEP_DOT : MARK_STEP_TICK), 0) + (layout.capTop ? 14 : 0);
    const left = Math.round((sr.left - hr.left) / zoom + Math.min(30, gap / 2) - 10);
    const top = Math.round((sr.top - hr.top) / zoom + Math.max(12, (sr.height / zoom - railH) / 2));
    lastBaseLeft = left;
    lastHostW = hr.width / zoom;
    rail.style.left = `${left}px`; rail.style.top = `${top}px`; rail.style.height = `${railH}px`;
    const availInPane = Math.max(80, Math.round((sr.right - hr.left) / zoom - left - 36));
    rail.style.setProperty("--ts-card-max", `${Math.min(CARD_W, availInPane, Math.max(140, Math.round((lr.right - sr.left) / zoom - left - 40)))}px`);
    syncAutoHideShift();
    const am = markIndexOf(layout.marks, active);
    const html = [];
    if (layout.capTop) html.push(`<button type="button" tabindex="-1" class="ts-cap" data-ts-cap aria-label="Jump to the first turn">^</button>`);
    layout.marks.forEach((m, i) => {
      const cls = ["ts-mark", m.kind === "dot" ? "ts-dot" : "ts-tick"];
      if (i === am) cls.push("ts-on"); if (m.turn === turns.length - 1) cls.push("ts-last");
      html.push(`<button type="button" tabindex="-1" class="${cls.join(" ")}" data-ts="${i}" data-turn="${m.turn}" aria-label="Turn ${m.turn + 1} of ${turns.length}"></button>`);
    });
    const out = html.join("");
    if (trackHtml !== out || track.childElementCount !== html.length) { track.innerHTML = out; trackHtml = out; } // v1.2.13: no innerHTML serialization per frame
    rail.hidden = false;
    if (landed && pointerIn && lastY != null) { hover = -1; const i = nearestMark(lastY); if (i >= 0) showCard(i); else hideCard(); } // re-pick under the pointer
    else if (hover >= 0) showCard(hover);
  }

  function hideCard() { hover = -1; card.hidden = true; track.querySelector(".ts-mark.ts-hover")?.classList.remove("ts-hover"); }
  function showCard(i) {
    const m = layout.marks[i]; const t = m && turns[m.turn]; if (!t) { hideCard(); return; }
    if (hover !== i) { track.querySelector(".ts-mark.ts-hover")?.classList.remove("ts-hover"); hover = i; }
    const btn = track.querySelector(`[data-ts="${i}"]`); btn?.classList.add("ts-hover");
    const title = plainSnippet(t.prompt, 160) || (t.standalone ? "(no prompt)" : "(empty prompt)");
    const snip = plainSnippet(t.reply, 320) || "No reply yet";
    card.querySelector(".ts-title").textContent = title;
    card.querySelector(".ts-snip").textContent = snip;
    card.querySelector(".ts-count").textContent = `${t.idx + 1} of ${turns.length}`;
    card.querySelector(".ts-time").textContent = shortTime(t.at);
    card.hidden = false;
    // vertically centered on the mark, clamped inside the chat pane (relative to the rail)
    const rr = rail.getBoundingClientRect(); const sr = scroller.getBoundingClientRect(); const ch = card.offsetHeight;
    const br = btn ? btn.getBoundingClientRect() : rr; const cy = br.top + br.height / 2;
    const y = Math.max(sr.top + 8, Math.min(sr.bottom - ch - 8, cy - ch / 2));
    card.style.top = `${Math.round(y - rr.top)}px`;
  }

  function nearestMark(clientY) {
    let best = -1; let bd = Infinity;
    track.querySelectorAll(".ts-mark").forEach((b) => { const r = b.getBoundingClientRect(); const d = Math.abs(r.top + r.height / 2 - clientY); if (d < bd) { bd = d; best = Number(b.dataset.ts); } });
    return best;
  }

  /** v1.2.13: messages within this many viewport heights above and below a jump target are laid out for real. */
  const GLIDE_SPAN = 2.5;
  const targetTop = (t, el) => (t.idx === 0 ? 0 : Math.max(0, el.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop - 12)); // turn 1 = the very top
  function cancelSettle() { if (!settle) return; win.clearTimeout(settle.t); for (const n of settle.shown || []) n.style.contentVisibility = ""; for (const k of ["wheel", "pointerdown", "keydown", "touchstart"]) scroller.removeEventListener(k, cancelSettle); settle = null; }
  function jumpTo(turn, { smooth = true } = {}) {
    const t = turns[Math.max(0, Math.min(turns.length - 1, turn))]; const el = turnEl(t); if (!el) return false;
    cancelSettle();
    // v1.2.13: chat messages use content-visibility: auto, so off-screen messages only have an ESTIMATED height. A long
    // smooth scroll through them kept moving the target (every re-aim restarted the glide: a far jump crawled for
    // seconds and could stop thousands of px short). So: (1) the target and every message within GLIDE_SPAN viewports
    // of it are laid out for real before aiming; (2) a far jump first moves instantly to one viewport before the target
    // and only glides that last stretch, which now runs over real heights. While the glide runs the target is still
    // re-measured every 100 ms (safety net), and once it has come to rest and two frames have painted a final check
    // re-aims (up to 3 times) so the turn lands exactly. Any wheel / press / key from the user cancels the correction.
    const shown = []; const view = Math.max(200, scroller.clientHeight);
    const show = (n) => { if (!shown.includes(n)) { n.style.contentVisibility = "visible"; shown.push(n); } return n.getBoundingClientRect().height; };
    show(el);
    for (const side of ["previousElementSibling", "nextElementSibling"]) { let h = 0; let c = 0; for (let n = el[side]; n && h < view * GLIDE_SPAN && c++ < 80; n = n[side]) h += show(n); }
    let aim = 0; let passes = 0; let lastTop = -1; let mine = null; // `mine` = this jump (a newer jump replaces it)
    const afterPaint = (fn) => raf(() => raf(fn));
    const wantTop = () => { const cur = turnEl(t); return cur?.isConnected ? Math.min(targetTop(t, cur), scroller.scrollHeight - scroller.clientHeight) : null; };
    const fix = () => {
      if (!settle || settle !== mine || destroyed) return;
      const want = wantTop(); if (want == null) { cancelSettle(); return; } // the chat was re-rendered / switched
      if (Math.abs(scroller.scrollTop - want) > 2 && passes++ < 3) { scroller.scrollTo({ top: want, behavior: "auto" }); afterPaint(fix); return; }
      cancelSettle(); schedule();
    };
    const poll = () => {
      if (!settle || settle !== mine || destroyed) return;
      const top = scroller.scrollTop;
      if (top !== lastTop) { // still moving: follow the target if it moved
        lastTop = top;
        if (smooth) { const want = wantTop(); if (want != null && Math.abs(want - aim) > 2) { aim = want; scroller.scrollTo({ top: want, behavior: "smooth" }); } }
        settle.t = win.setTimeout(poll, 100); return;
      }
      afterPaint(fix);
    };
    settle = mine = { t: 0, shown };
    // start one frame later: the frame absorbs the scroll-anchoring adjustment of the messages laid out above (it would
    // otherwise cancel a smooth scroll that had already started)
    const go = () => {
      if (settle !== mine || destroyed) return;
      const want = wantTop(); if (want == null) { cancelSettle(); return; }
      const glide = () => {
        if (settle !== mine || destroyed) return;
        const w = wantTop(); if (w == null) { cancelSettle(); return; }
        aim = w; scroller.scrollTo({ top: w, behavior: smooth ? "smooth" : "auto" });
        settle.t = win.setTimeout(poll, smooth ? 100 : 0);
      };
      const dist = want - scroller.scrollTop;
      if (smooth && Math.abs(dist) > view) { scroller.scrollTo({ top: Math.max(0, want - Math.sign(dist) * view), behavior: "auto" }); afterPaint(glide); } // far jump: only the last viewport glides
      else glide();
    };
    if (smooth) raf(go); else go();
    for (const k of ["wheel", "pointerdown", "keydown", "touchstart"]) scroller.addEventListener(k, cancelSettle, { passive: true });
    jumpTarget = t.idx; schedule();
    for (const mi of t.mis) { const n = list.querySelector(`[data-mi="${mi}"]`); if (!n) continue; n.classList.remove("ts-pulse"); void n.offsetWidth; n.classList.add("ts-pulse"); win.setTimeout(() => n.classList.remove("ts-pulse"), PULSE_MS); }
    return true;
  }
  const activate = (i) => { const m = layout.marks[i]; if (m) jumpTo(m.turn); };

  // ---- pointer: hover / scrub / click (the press never reaches the dock's pane-drag or press-and-hold listeners)
  const stop = (e) => e.stopPropagation();
  rail.addEventListener("pointerdown", (e) => {
    stop(e); if (e.button !== 0) return;
    e.preventDefault();
    rail.dataset.scrubbing = "1";
    if (e.target.closest("[data-ts-cap]")) { scrubbing = { cap: true }; return; }
    scrubbing = { id: e.pointerId };
    try { rail.setPointerCapture(e.pointerId); } catch { /* synthetic */ }
    const i = nearestMark(e.clientY); if (i >= 0) showCard(i);
  });
  rail.addEventListener("mousedown", stop);
  rail.addEventListener("pointermove", (e) => {
    pointerIn = true; lastY = e.clientY;
    if (e.target.closest?.("[data-ts-cap]") && !scrubbing?.id) { hideCard(); return; }
    const i = nearestMark(e.clientY); if (i >= 0 && i !== hover) showCard(i);
  });
  const endScrub = (e, commit) => {
    delete rail.dataset.scrubbing;
    const s = scrubbing; scrubbing = null; if (!s) return;
    try { rail.releasePointerCapture?.(e.pointerId); } catch { /* not captured */ }
    if (!commit) return;
    if (s.cap) { if (e.target.closest?.("[data-ts-cap]")) jumpTo(0); return; }
    if (hover >= 0) activate(hover);
  };
  rail.addEventListener("pointerup", (e) => { stop(e); endScrub(e, true); });
  rail.addEventListener("pointercancel", (e) => endScrub(e, false));
  rail.addEventListener("click", stop);
  rail.addEventListener("pointerleave", () => { if (scrubbing?.id) return; pointerIn = false; lastY = null; hideCard(); schedule(); });
  rail.addEventListener("keydown", (e) => {
    const n = layout.marks.length; if (!n) return;
    const cur = hover >= 0 ? hover : Math.max(0, markIndexOf(layout.marks, active));
    if (e.key === "ArrowUp" || e.key === "ArrowDown") { e.preventDefault(); pointerIn = true; showCard(Math.max(0, Math.min(n - 1, cur + (e.key === "ArrowUp" ? -1 : 1)))); }
    else if (e.key === "Enter" || e.key === " ") { e.preventDefault(); activate(cur); }
    else if (e.key === "Home") { e.preventDefault(); jumpTo(0); }
    else if (e.key === "End") { e.preventDefault(); jumpTo(turns.length - 1); }
    else if (e.key === "Escape") { hideCard(); }
  });
  rail.addEventListener("blur", () => { if (!rail.matches(":hover")) { pointerIn = false; hideCard(); schedule(); } });

  const onScroll = () => schedule();
  scroller.addEventListener("scroll", onScroll, { passive: true });
  // v1.2.13: mid divider-drag only the rail's position follows the pane (one cheap frame); the per-turn re-measure
  // (one rect per turn) runs once when the drag ends.
  const onResize = () => { if (isBusy()) { staleTops = true; schedule(); } else scheduleMeasure(); };
  const ro = typeof win.ResizeObserver === "function" ? new win.ResizeObserver(onResize) : null;
  const offIdle = typeof onIdle === "function" ? onIdle(() => { if (staleTops) { staleTops = false; scheduleMeasure(); } }) : null;
  ro?.observe(host); ro?.observe(scroller); ro?.observe(list);
  win.addEventListener("resize", scheduleMeasure);
  const onAutoHide = () => syncAutoHideShift();
  doc.addEventListener("hmd-autohide", onAutoHide);

  /** Re-read the messages (after every chat render); cheap when nothing changed. */
  function update() {
    if (destroyed) return;
    const msgs = getMessages() || [];
    const last = msgs[msgs.length - 1];
    const hidden = hiddenMis ? hiddenMis(msgs) : null;
    const next = `${threadKey()}|${msgs.length}|${last?.id ?? ""}|${String(last?.text ?? "").length}|${hidden ? [...hidden].join(",") : ""}`;
    if (next !== sig) {
      if (sig.split("|")[0] !== next.split("|")[0]) { hideCard(); layout = { marks: [], capTop: false }; }
      sig = next; turns = groupTurns(msgs, { ...(textOf ? { textOf } : {}), hiddenMis: hidden });
    }
    scheduleMeasure();
  }

  return {
    update, jumpTo, el: rail,
    state: () => ({ visible: !rail.hidden, turns: turns.length, firstMis: turns.map((t) => t.firstMi), active, marks: layout.marks.map((m) => ({ ...m })), capTop: layout.capTop, hover }),
    destroy() { destroyed = true; delete rail.dataset.scrubbing; cancelSettle(); if (typeof offIdle === "function") offIdle(); ro?.disconnect(); scroller.removeEventListener("scroll", onScroll); win.removeEventListener("resize", scheduleMeasure); doc.removeEventListener("hmd-autohide", onAutoHide); rail.remove(); },
  };
}
