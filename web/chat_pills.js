// v1.2.34 chat pills: "▾ new messages ▾" and the send / queue status, floating just ABOVE the chat box.
// New replies never move the reader's view. The pill offers the jump instead: one click puts the FIRST line of the
// newest message at the rest height (40 % of the view above the chat box).
import { CHAT_REST_FRAC } from "./chat_rest.js";

export const NEW_PILL_TEXT = "▾ new messages ▾";
/** px of a message's first line that must be inside the view before it counts as seen. */
export const SEEN_LINE_PX = 24;

/** Distance from the view top where the first line of the newest message lands after a click on the pill. */
export const jumpTopPx = (viewH) => Math.max(0, Math.round((Number(viewH) || 0) * (1 - CHAT_REST_FRAC)));
/** Is the first line of a message (viewport-relative `top`) on screen already, or scrolled past? */
export const firstLineSeen = (top, viewH) => top <= viewH - SEEN_LINE_PX;

/** Index of the newest message the user has not written that came after `seenCount` messages, or -1. */
export function newestUnseen(msgs, seenCount) {
  const list = Array.isArray(msgs) ? msgs : [];
  for (let i = list.length - 1; i >= Math.max(0, seenCount); i--) if (list[i] && list[i].role !== "user") return i;
  return -1;
}

/**
 * Pill row inside `host` (position: absolute above it, so it never covers the chat box and never shifts the layout).
 * onJump() runs on a click of the new-messages pill.
 */
export function createChatPills(host, { onJump, doc = document } = {}) {
  const row = doc.createElement("div"); row.className = "chat-pills"; row.id = "chatPills"; row.dataset.noHold = "";
  row.innerHTML = `<button type="button" class="new-msg-pill" id="newMsgPill" hidden>${NEW_PILL_TEXT}</button>`
    + `<span class="chat-status-pill" id="chatStatusPill" role="status" aria-live="polite" hidden><i class="cs-dot" aria-hidden="true"></i><span class="cs-text"></span></span>`;
  host.prepend(row);
  const pill = row.querySelector(".new-msg-pill"); const status = row.querySelector(".chat-status-pill");
  let timer = 0;
  pill.addEventListener("click", () => onJump?.());
  return {
    row,
    showNew(on) { if (pill.hidden === Boolean(on)) pill.hidden = !on; },
    get newShown() { return !pill.hidden; },
    /** Status text above the chat box; `busy` keeps it (with a pulsing dot) until the next call, else it fades after ms. */
    status(text, { busy = false, ms = 2000 } = {}) {
      clearTimeout(timer);
      status.hidden = !text; status.classList.toggle("busy", Boolean(busy && text));
      if (text) status.querySelector(".cs-text").textContent = text;
      if (text && !busy) timer = setTimeout(() => { status.hidden = true; }, ms);
    },
  };
}
