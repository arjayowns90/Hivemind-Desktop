// v1.2.34 feathered reading column: a soft dark tint behind the chat text that fades out on all four edges and stops at
// the bottom of the newest message. It is one element behind #chatList inside the chat scroller, so it scrolls with the
// text; it is never part of the list itself (the chat's smart re-render counts those children).
// The size comes from the real message children only: the list's tall bottom padding (the 40 % rest room) never counts.

/** px the fade may run past the newest message's bottom edge (the text stays on the full tint, the fade ends just below). */
export const BACKDROP_TAIL_PX = 28;

/**
 * Box + fade zones for the reading column, in the scroller's own px. `first` / `last` = { top, bottom } of the first and
 * last real message; textL / textR = the edges of the text column; width = the scroller's client width.
 * The box never leaves the scroller (no horizontal overflow): in a narrow pane the fade shrinks to the free margin.
 * Returns null when there is no message to sit behind.
 */
export function backdropBox({ first, last, textL, textR, width, feather = 40, pad = 10 } = {}) {
  if (!first || !last || !(last.bottom > first.top) || !(textR > textL)) return null;
  const side = (margin) => {
    const room = Math.max(0, margin);
    const p = Math.min(pad, room * 0.15);
    const f = Math.min(feather, room - p);
    return { out: p + f, fade: f };
  };
  const l = side(textL); const r = side(width - textR);
  const up = Math.min(first.top, pad + feather);
  const tail = Math.min(BACKDROP_TAIL_PX, Math.round(feather * 0.75));
  const top = Math.round(first.top - up); const left = Math.round(textL - l.out);
  return {
    top, left,
    width: Math.round(textR + r.out) - left,
    height: Math.round(last.bottom + tail) - top,
    fadeL: Math.round(l.fade), fadeR: Math.round(r.fade),
    fadeT: Math.round(Math.min(feather, up)), fadeB: Math.min(feather, tail + 8),
  };
}

/** Keeps the reading column sized to the messages. sync() is cheap and coalesced to one measure per frame. */
export function createChatBackdrop({ scroller, list, options = () => ({}), doc = document } = {}) {
  const el = doc.createElement("div"); el.className = "chat-scrim"; el.id = "chatScrim"; el.setAttribute("aria-hidden", "true"); el.hidden = true;
  scroller.prepend(el);
  let raf = 0; let watched = null; let key = "";
  const ro = typeof ResizeObserver === "function" ? new ResizeObserver(() => sync()) : null;
  const measure = () => {
    raf = 0;
    const o = options() || {};
    const kids = o.on === false ? [] : [...list.children].filter((c) => !c.classList.contains("empty") && c.offsetHeight > 0);
    const a = kids[0]; const z = kids[kids.length - 1];
    if (z !== watched) { if (watched) ro?.unobserve(watched); watched = z || null; if (z) ro?.observe(z); } // a reply that grows while it streams
    let box = null;
    if (z && scroller.clientWidth) {
      const cs = getComputedStyle(list);
      box = backdropBox({
        first: { top: a.offsetTop }, last: { bottom: z.offsetTop + z.offsetHeight },
        textL: list.offsetLeft + (parseFloat(cs.paddingLeft) || 0), textR: list.offsetLeft + list.offsetWidth - (parseFloat(cs.paddingRight) || 0),
        width: scroller.clientWidth, feather: o.feather, pad: o.pad,
      });
    }
    const k = JSON.stringify(box); if (k === key) return; key = k;
    el.hidden = !box; if (!box) return;
    const s = el.style;
    s.top = `${box.top}px`; s.left = `${box.left}px`; s.width = `${box.width}px`; s.height = `${box.height}px`;
    s.setProperty("--fl", `${box.fadeL}px`); s.setProperty("--fr", `${box.fadeR}px`); s.setProperty("--ft", `${box.fadeT}px`); s.setProperty("--fb", `${box.fadeB}px`);
  };
  function sync() { if (!raf) raf = requestAnimationFrame(measure); }
  ro?.observe(scroller); ro?.observe(list);
  if (typeof MutationObserver === "function") new MutationObserver(sync).observe(list, { childList: true });
  addEventListener("hmd:appearance", sync);
  sync();
  return { el, sync };
}
