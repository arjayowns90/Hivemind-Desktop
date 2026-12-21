// v2.4.1 "Watch Agent": a compact pill right above the chat box while an agent drives a background `agent-…` tab of the
// signed-in Browser on the current thread. Agents keep working silently in their own background tab (the user's tab in
// front is never hijacked); clicking the pill surfaces the Browser and switches it to that exact live agent tab.
// Pure state + markup only (no DOM / timers), so it is unit-tested in Node. The server broadcasts
// `agent_browser_active` { active: true, tabId, url, action, threadId, label } while a bee's scoped token is live and
// { active: false, tabId, threadId } when the bee finishes / its token is revoked (server/agent_browser.mjs).

const AGENT_TAB_RE = /^agent-[a-z0-9-]{1,40}$/i;

/** Short host for the pill ("google.com"), never the full URL. */
export function watchAgentHost(url) {
  try {
    const u = new URL(String(url || ""));
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    return u.hostname.replace(/^www\./i, "");
  } catch { return ""; }
}

/** The pill text: "👁 Watch Agent · google.com" (or just "👁 Watch Agent" before the first page). */
export function watchAgentLabel(info) {
  const host = watchAgentHost(info?.url);
  return `👁 Watch Agent${host ? ` · ${host}` : ""}`;
}

/** The pill markup (one button; `esc` is the app's HTML escaper). */
export function watchAgentHtml(info, esc = (s) => String(s)) {
  const who = info?.label ? `${info.label} is ` : "An agent is ";
  const host = watchAgentHost(info?.url);
  const tip = `${who}browsing${host ? ` ${host}` : ""} in a background Browser tab — click to watch it live`;
  return `<button type="button" class="watch-agent-btn" data-watch-agent="${esc(info?.tabId || "")}" data-tip="${esc(tip)}" aria-label="${esc(tip)}">${esc(watchAgentLabel(info))}</button>`;
}

/**
 * Live agent-tab state. apply(event) -> true when something visible may have changed; current(threadId) -> the newest
 * active agent tab for that thread (or one with no thread), else null; tabClosed(tabId) drops a tab the user closed.
 */
export function createWatchAgent() {
  const live = new Map(); // tabId -> { tabId, url, action, threadId, label, at }
  let seq = 0;
  return {
    apply(d) {
      const tabId = String(d?.tabId || "");
      if (!AGENT_TAB_RE.test(tabId)) return false;
      if (d.active !== true) return live.delete(tabId);
      const prev = live.get(tabId);
      const next = {
        tabId,
        url: typeof d.url === "string" && d.url ? d.url : (prev?.url || ""),
        action: String(d.action || prev?.action || ""),
        threadId: d.threadId != null ? String(d.threadId) : (prev?.threadId ?? null),
        label: String(d.label || prev?.label || "").slice(0, 80),
        at: ++seq,
      };
      live.set(tabId, next);
      return !prev || prev.url !== next.url || prev.threadId !== next.threadId || prev.label !== next.label;
    },
    tabClosed(tabId) { return live.delete(String(tabId || "")); },
    current(threadId) {
      let best = null;
      for (const info of live.values()) {
        if (info.threadId && info.threadId !== String(threadId || "")) continue;
        if (!best || info.at > best.at) best = info;
      }
      return best;
    },
    get size() { return live.size; },
  };
}
