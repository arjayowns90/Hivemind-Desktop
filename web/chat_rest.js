// v1.2.34 chat rest height + per-thread scroll memory (pure helpers, unit-tested in tests/v1234_layout_settings.test.mjs).
//
// Rest height: on a tall chat view the newest message no longer snaps down right above the composer. When the chat is
// pinned to its end, the content end rests CHAT_REST_FRAC (40 %) of the chat view's height above the composer, and the
// bottom cushion (#chatList padding-bottom, set as --chat-cushion) is sized from the real scroller height (no 460 px cap,
// so tall windows get the same room as short ones). v2.3: no minimum-height cutoff - the 40 % rest gap applies at ANY
// pane height (an unmeasured / zero-height scroller keeps the 16 px end gap).
//
// Scroll memory: each thread remembers the message at the top of the view plus the offset into it ({ mi, off }), in
// localStorage. A thread with no entry (or one left at its end) opens at the rest position.

export const CHAT_REST_FRAC = 0.4;
export const CHAT_CUSHION_FRAC = 0.65; // 25 % of the view stays scrollable below the rest pin (v1.2.29 room kept)
export const CHAT_CUSHION_MIN_PX = 220;
export const CHAT_END_GAP_PX = 16;

/**
 * Bottom cushion + rest gap for a chat scroller `h` px tall.
 * cushion = padding-bottom of the list; restGap = space between the content end and the composer when pinned;
 * tail = cushion - restGap = scroll room that stays below the pin (what pinToBottom / the scroll checks call `tail`).
 */
export function chatRestMetrics(h) {
  const height = Math.max(0, Number(h) || 0);
  const restGap = height > 0 ? Math.round(height * CHAT_REST_FRAC) : CHAT_END_GAP_PX;
  const cushion = Math.max(CHAT_CUSHION_MIN_PX, Math.round(height * CHAT_CUSHION_FRAC), restGap + CHAT_END_GAP_PX);
  return { cushion, restGap, tail: Math.max(0, cushion - restGap) };
}

export const CHAT_SCROLL_KEY = "hmd_chat_scroll";
export const CHAT_SCROLL_MAX = 300; // threads remembered (oldest dropped first)

const validEntry = (e) => e && typeof e === "object" && Number.isInteger(e.mi) && e.mi >= 0 && Number.isFinite(e.off);

/** The whole { threadId: { mi, off } } map (bad JSON / bad entries are dropped). */
export function loadChatScrollMap(storage = globalThis.localStorage) {
  try {
    const o = JSON.parse(storage?.getItem?.(CHAT_SCROLL_KEY) || "{}");
    if (!o || typeof o !== "object" || Array.isArray(o)) return {};
    const out = {};
    for (const [k, v] of Object.entries(o)) if (k && validEntry(v)) out[k] = { mi: v.mi, off: Math.round(v.off) };
    return out;
  } catch { return {}; }
}

/** Saved spot of one thread, or null (= open at the rest position). */
export function readThreadScroll(threadId, storage = globalThis.localStorage) {
  if (!threadId) return null;
  return loadChatScrollMap(storage)[threadId] || null;
}

/** Remember (entry) or forget (null) one thread's spot. Re-saving moves the thread to the newest end of the map. */
export function saveThreadScroll(threadId, entry, storage = globalThis.localStorage) {
  if (!threadId) return false;
  const map = loadChatScrollMap(storage);
  const had = threadId in map;
  delete map[threadId];
  if (validEntry(entry)) map[threadId] = { mi: entry.mi, off: Math.round(entry.off) };
  else if (!had) return false;
  const keys = Object.keys(map);
  for (const k of keys.slice(0, Math.max(0, keys.length - CHAT_SCROLL_MAX))) delete map[k];
  try { storage?.setItem?.(CHAT_SCROLL_KEY, JSON.stringify(map)); return true; } catch { return false; }
}

/**
 * The anchor for the current view: the first message whose bottom is below the view top. `items` = [{ mi, top, height }]
 * with `top` relative to the scroller's viewport top (in document order). Returns { mi, off } (off = px of that message
 * already scrolled past) or null when there is nothing to anchor to.
 */
export function captureChatAnchor(items) {
  for (const it of Array.isArray(items) ? items : []) {
    if (!Number.isInteger(it?.mi) || !Number.isFinite(it.top)) continue;
    if (it.top + (Number(it.height) || 0) > 0) return { mi: it.mi, off: Math.round(-it.top) || 0 }; // never -0
  }
  return null;
}

/** scrollTop that puts the anchor message back where it was: its viewport top at -off. */
export const anchorScrollTop = (scrollTop, anchorTop, off) => Math.max(0, Math.round((Number(scrollTop) || 0) + (Number(anchorTop) || 0) + (Number(off) || 0)));
