// v1.3.29 unread chat badges: the pure rules behind the sidebar's unread dot (no DOM; runs in Node tests too).
//
// Single source of truth: each thread's saved `unread` flag in state.json (the same flag "Mark as unread" sets).
// Nothing is seeded or guessed on startup: only a LIVE "message" event can set the flag, so threads loaded from disk
// keep exactly the state they were saved with and are never falsely marked unread at launch.

/** Is this thread on screen right now (the main chat showing it, or a visible chat pane bound to it)? */
export function isThreadOnScreen(threadId, { activeThreadId = null, mainChatVisible = false, paneThreadIds = [] } = {}) {
  if (!threadId) return false;
  if (mainChatVisible && threadId === activeThreadId) return true;
  return [...(paneThreadIds || [])].includes(threadId);
}

/**
 * Should a newly arrived message mark its thread unread?
 * Yes for any non-user message (Queen, Direct, worker, scout, system) on a known thread that is not on screen and not
 * already unread. The user's own messages never mark a thread unread.
 */
export function shouldMarkUnread(message, { threads = [], ...view } = {}) {
  if (!message || typeof message !== "object" || typeof message.threadId !== "string" || !message.threadId) return false;
  if (message.role === "user") return false;
  const t = (Array.isArray(threads) ? threads : []).find((x) => x && x.id === message.threadId);
  if (!t || t.unread) return false;
  return !isThreadOnScreen(message.threadId, view);
}

/** Unread threads that just came on screen (chat panel shown again, a chat pane shown, Options closed) -> mark read. */
export function threadsToMarkRead({ threads = [], ...view } = {}) {
  return (Array.isArray(threads) ? threads : []).filter((t) => t && t.unread && isThreadOnScreen(t.id, view)).map((t) => t.id);
}

/** How many of these threads are unread (collapsed folder / group indicator). */
export const unreadCount = (threads) => (Array.isArray(threads) ? threads : []).reduce((n, t) => n + (t && t.unread ? 1 : 0), 0);

/** Indicator for a COLLAPSED folder / group row holding unread chats ("" when open or nothing is unread). */
export function foldedUnreadHtml(threads, { open = false, cls = "pg-unread" } = {}) {
  const n = open ? 0 : unreadCount(threads);
  if (!n) return "";
  const label = `${n} unread chat${n === 1 ? "" : "s"}`;
  return `<span class="${cls}" aria-label="${label}" data-tip="${label}">${n}</span>`;
}
