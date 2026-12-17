// v1.2.34 feathered reading column: a soft dark tint behind the chat text that fades out on all four edges and stops at
// the bottom of the newest message. It is one element behind #chatList inside the chat scroller, so it scrolls with the
// text; it is never part of the list itself (the chat's smart re-render counts those children).
// The size comes from the real message children only: the list's tall bottom padding (the 40 % rest room) never counts.
// v1.3.10: only READING messages count (isReadingMessage). Status rows ("Queen Bee is thinking", live / finished bee
// cards, diff / undo pill rows, permission + choice rows, the approval card) and a reply that has no text yet never
// start the column, so it never hangs as an empty dark box with no real text in it.
// v1.3.12: once real text has started the column, every visible status row BELOW it (the "Queen is thinking" line, live /
// finished bee cards, pill / permission / choice rows) stretches the column down to cover it (isShadedRow), so live
// status text never sits unshaded on a bright wallpaper right under the newest message. (v1.3.24: the thinking line is now
// covered by the fixed bottom pad instead of being measured; bee cards / pill rows still extend the column.)
// v1.3.24: the column is fully DECOUPLED from the "Queen Bee is thinking" line. The thinking row is never measured (no
// presence, visibility, top or height check). The bottom edge = the last real row (message / bee card / pill row) + one
// fixed BACKDROP_BOTTOM_PAD_PX, always, so it already sits below where the thinking line would be. Showing, hiding,
// updating or animating the thinking line can never move or resize the column (v1.3.22 still flickered: the line's
// arrival added an offset, its removal took it away).
// v1.3.25: the column is measured only once layout is FINAL. Every chat row is `content-visibility: auto;
// contain-intrinsic-size: auto 120px`, so a row renderChat() just inserted / replaced is a 120 px placeholder until the
// browser's first content-visibility sizing. Per the HTML "update the rendering" steps that sizing runs AFTER
// requestAnimationFrame callbacks and BEFORE ResizeObserver callbacks. The old rAF measure read the placeholder and
// painted a wrong bottom edge for a frame (the live bee card is replaced every ~200 ms while Queen works, so the edge
// kept jumping under the thinking line). Now the ResizeObserver callback measures, post-layout, in the same frame.

/** px the fade may run past the newest message's bottom edge. The fade is centred on that edge (half in, half out),
 *  like the side fades, so the column ends right at the text instead of hanging below it. */
export const BACKDROP_TAIL_PX = 12;

/** Fixed px the column always runs past the last real row, thinking line shown or not. It clears the largest chat row
 *  gap (26 px) + the one-line thinking row (.typing min-height 22 px) + the 12 px bottom fade, so the line stays fully shaded. */
export const BACKDROP_BOTTOM_PAD_PX = 64;
/** The live thinking indicator row (main chat + split panes). Only used to SKIP it: it is never measured. */
export const isThinkingRow = (el) => Boolean(el?.hasAttribute?.("data-typing") || el?.classList?.contains("typing"));

/** Chat rows that are status / activity, never reading text (main #chatList and split-pane .cp-list). */
export const BACKDROP_STATUS_ROWS = ["empty", "typing", "cp-row", "perm-row", "choice-row", "msg-omitted", "approval-card"];
const has = (el, sel) => Boolean(el?.querySelector?.(sel));

/**
 * True only for a laid-out chat message that already shows real text (or an image / chart). Status rows, worker
 * (bee) cards, the thinking indicator and a reply whose body is still empty (or holds only its "Worked for…" steps bar / tool-step checklist card)
 * return false. Works on the main chat (.msg) and the split-out chat panes / side preview (.sp-msg).
 */
export function isReadingMessage(el) {
  const c = el?.classList;
  if (!c || !(el.offsetHeight > 0) || !(c.contains("msg") || c.contains("sp-msg"))) return false;
  if (BACKDROP_STATUS_ROWS.some((k) => c.contains(k))) return false;
  if (el.hasAttribute?.("data-typing") || has(el, ".wcard, [data-typing]")) return false;
  if (c.contains("editing")) return true; // the user's own message open in the Edit & Resend box
  if (has(el, ".att-tiles img, .msg-body img, .msg-body figure, .msg-body video, .msg-body canvas")) return true; // image tiles / inline charts (never a footer icon)
  const body = el.querySelector?.(".msg-body"); if (!body) return false;
  let text = body.textContent || "";
  for (const s of body.querySelectorAll?.(".msg-steps, .msg-worked, .step-card") || []) text = text.replace(s.textContent || "", "");
  return text.trim().length > 0;
}

/**
 * True for a laid-out row the column should still cover once it has started: real reading text, or any visible status /
 * activity row that shows text (thinking line, bee card, pill / permission / choice row). The empty-chat hint never counts.
 */
export function isShadedRow(el) {
  if (isReadingMessage(el)) return true;
  const c = el?.classList;
  if (!c || !(el.offsetHeight > 0) || c.contains("empty")) return false;
  return (el.textContent || "").trim().length > 0;
}

/**
 * Box + fade zones for the reading column, in the scroller's own px. `first` / `last` = { top, bottom } of the first and
 * last real message; textL / textR = the edges of the text column; width = the scroller's client width.
 * `widthPct` places the 50% fade edges from 0% (exact chat text edges) to 100% (full chat pane edges), and `feather`
 * spreads evenly half-inward / half-outward across each edge so softening never widens the column.
 * Returns null when there is no message to sit behind.
 */
export function backdropBox({ first, last, textL, textR, width, feather = 40, widthPct = 0 } = {}) {
  if (!first || !last || !(last.bottom > first.top) || !(textR > textL)) return null;
  const t = Math.max(0, Math.min(100, Number(widthPct) || 0)) / 100;
  const edgeL = Math.max(0, textL) * (1 - t);
  const edgeR = Math.min(width, textR) + Math.max(0, width - textR) * t;
  const maxFade = Math.max(0, (edgeR - edgeL) / 2);
  const outL = Math.min(feather / 2, edgeL, maxFade / 2);
  const outR = Math.min(feather / 2, Math.max(0, width - edgeR), maxFade / 2);
  const fadeL = outL * 2;
  const fadeR = outR * 2;
  const up = Math.min(first.top, feather);
  const tail = Math.min(BACKDROP_TAIL_PX, Math.round(feather / 2));
  const top = Math.round(first.top - up);
  const left = Math.round(edgeL - outL);
  const right = Math.round(edgeR + outR);
  return {
    top, left,
    width: Math.max(0, right - left),
    height: Math.round(last.bottom + tail) - top,
    fadeL: Math.round(fadeL), fadeR: Math.round(fadeR),
    fadeT: Math.round(Math.min(feather, up)), fadeB: Math.min(feather, tail * 2),
  };
}

/** Bottom edge (scroller px) of the column: the last real row's bottom + the fixed pad. Takes no thinking-line input. */
export const columnBottom = (anchor) => (anchor ? anchor.bottom + BACKDROP_BOTTOM_PAD_PX : null);

/** True when a #chatList childList mutation only adds / removes the thinking line (nothing the column depends on). */
export const onlyThinkingChange = (records) => [...records].every((r) => [...r.addedNodes, ...r.removedNodes].every(isThinkingRow));

/**
 * Keeps the reading column sized to the messages. sync() is cheap and coalesced to one measure per frame. The measure
 * runs inside the ResizeObserver callback (layout final, content-visibility placeholders already sized, before paint);
 * a rAF is only the fallback where ResizeObserver does not exist.
 */
export function createChatBackdrop({ scroller, list, options = () => ({}), doc = document } = {}) {
  const el = doc.createElement("div"); el.className = "chat-scrim"; el.id = "chatScrim"; el.setAttribute("aria-hidden", "true"); el.hidden = true;
  scroller.prepend(el);
  let raf = 0; let watched = null; let key = "";
  const measure = () => {
    raf = 0;
    const o = options() || {};
    const rows = o.on === false ? [] : [...list.children].filter((r) => !isThinkingRow(r)); // the thinking line is never read
    const start = rows.findIndex(isReadingMessage); // only real text starts the column
    const a = start < 0 ? null : rows[start];
    const z = a ? rows.slice(start).filter(isShadedRow).pop() || null : null; // anchor: last real row / bee card
    if (z !== watched) { if (watched) ro?.unobserve(watched); watched = z || null; if (z) ro?.observe(z); } // a reply / bee card that grows while it streams
    let box = null;
    if (z && scroller.clientWidth) {
      const cs = getComputedStyle(list);
      box = backdropBox({
        first: { top: a.offsetTop }, last: { bottom: columnBottom({ bottom: z.offsetTop + z.offsetHeight }) },
        textL: list.offsetLeft + (parseFloat(cs.paddingLeft) || 0), textR: list.offsetLeft + list.offsetWidth - (parseFloat(cs.paddingRight) || 0),
        width: scroller.clientWidth, feather: o.feather, widthPct: o.widthPct,
      });
    }
    const k = JSON.stringify(box); if (k === key) return; key = k;
    el.hidden = !box; if (!box) return;
    const s = el.style;
    s.top = `${box.top}px`; s.left = `${box.left}px`; s.width = `${box.width}px`; s.height = `${box.height}px`;
    s.setProperty("--fl", `${box.fadeL}px`); s.setProperty("--fr", `${box.fadeR}px`); s.setProperty("--ft", `${box.fadeT}px`); s.setProperty("--fb", `${box.fadeB}px`);
  };
  const ro = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null; // post-layout: never a placeholder size
  // Re-observing the list queues one initial ResizeObserver notification for this frame (after layout, before paint),
  // so a DOM / option change is measured on final geometry even when no observed size changes.
  function sync() { if (ro) { ro.unobserve(list); ro.observe(list); } else if (!raf) raf = requestAnimationFrame(measure); }
  ro?.observe(scroller); ro?.observe(list);
  if (typeof MutationObserver === "function") new MutationObserver((recs) => { if (!onlyThinkingChange(recs)) sync(); }).observe(list, { childList: true });
  addEventListener("hmd:appearance", sync);
  sync();
  return { el, sync };
}
