// v1.3.29 smart auto-scroll ("stick to bottom") for the main chat list.
// One small state machine, no timers, no new surfaces or layers:
//  - "following" is on while the reader sits at the content end (within FOLLOW_THRESHOLD_PX).
//  - ANY upward move away from the end (even a few px) turns it off; content then grows below without moving the view.
//  - Scrolling back down to the end, sending, or opening a chat at its newest message turns it back on.
//  - Our own scrollTop writes are recorded, so the scroll event they fire never counts as the reader's move.
// The end is the chat's rest pin (scrollHeight - tail - clientHeight; tail = the breathing-room cushion, see chat_rest.js).

export const FOLLOW_THRESHOLD_PX = 32; // "at the bottom" while the content end is at most this far below the view
export const UP_SLOP_PX = 2; // sub-pixel / zoom rounding never reads as "scrolled up"

/** px of content below the view's rest pin (> 0: the newest content is below the view; <= 0: at / past the end). */
export function endGap({ scrollHeight = 0, scrollTop = 0, clientHeight = 0, tail = 0 } = {}) {
  return scrollHeight - Math.max(0, Number(tail) || 0) - scrollTop - clientHeight;
}

/** scrollTop that rests the content end at the pin. */
export function endTop({ scrollHeight = 0, clientHeight = 0, tail = 0 } = {}) {
  return Math.max(0, scrollHeight - clientHeight - Math.max(0, Number(tail) || 0));
}

export const isAtBottom = (m, threshold = FOLLOW_THRESHOLD_PX) => endGap(m) <= threshold;

/**
 * @param {{ following?: boolean, threshold?: number }} [o]
 */
export function createChatFollow({ following = true, threshold = FOLLOW_THRESHOLD_PX } = {}) {
  let on = Boolean(following);
  let lastTop = null; // last scrollTop seen (scroll event or our own write)
  let ownTop = null; // scrollTop our last write landed on; its echo scroll event is ignored
  return {
    get following() { return on; },
    /** sending / opening a chat at its newest message: follow again */
    engage() { on = true; },
    /** an explicit jump elsewhere (restore a saved spot, Ctrl+K hit, history rail): stop following */
    release() { on = false; },
    /** remember a programmatic scrollTop write so its scroll event is not read as the reader's move */
    noteProgrammatic(top) { ownTop = top; lastTop = top; },
    /**
     * Feed every scroll event. Returns the new following state.
     * @param {{ scrollHeight:number, scrollTop:number, clientHeight:number, tail?:number }} m
     */
    onScroll(m) {
      const top = m.scrollTop;
      const prev = lastTop;
      lastTop = top;
      if (ownTop != null && Math.abs(top - ownTop) < 1) { ownTop = null; return on; } // echo of our own write
      ownTop = null;
      const gap = endGap(m);
      if (prev == null) on = gap <= UP_SLOP_PX; // first event, no direction known: only exactly at the end follows
      else if (top < prev - 0.5 && gap > UP_SLOP_PX) on = false; // moved up off the end, by any amount
      else if (gap <= threshold) on = true; // back at (or past) the end
      return on;
    },
    /**
     * Content grew / re-rendered: the scrollTop to move to, or null to leave the view alone.
     * Only ever moves DOWN (never yanks a reader who scrolled into the cushion below the pin back up).
     */
    followTarget(m) {
      if (!on || !(m.clientHeight > 0)) return null;
      const t = endTop(m);
      return m.scrollTop < t - 1 ? t : null;
    },
  };
}

/**
 * Apply follow to a real scroller. `tail` is a number or a function. Returns true when it moved the view.
 * @param {HTMLElement} el
 * @param {ReturnType<typeof createChatFollow>} follow
 */
export function followToEnd(el, follow, { tail = 0 } = {}) {
  if (!el || !follow) return false;
  const m = { scrollHeight: el.scrollHeight, scrollTop: el.scrollTop, clientHeight: el.clientHeight, tail: typeof tail === "function" ? tail() : tail };
  const t = follow.followTarget(m);
  if (t == null) return false;
  el.scrollTop = t;
  follow.noteProgrammatic(el.scrollTop); // the browser may clamp; record where it really landed
  return true;
}
