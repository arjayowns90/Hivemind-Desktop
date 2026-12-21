// v2.4.2 (DAT-08): slim GET /api/state + stale-response sequence guard. Pure helpers (no DOM) so they are unit-tested
// in Node and imported by web/app.js before its first refreshState() runs (no TDZ).

/**
 * Monotonic request ids for refreshState(): next() numbers a request, accept(seq) applies it only when no newer
 * request has already been applied, so an older, slower /api/state response can never overwrite a newer snapshot.
 */
export function createRefreshSequencer() {
  let issued = 0;
  let applied = 0;
  return {
    next() { issued += 1; return issued; },
    accept(seq) {
      if (!Number.isInteger(seq) || seq <= applied) return false;
      applied = seq;
      return true;
    },
    get issued() { return issued; },
    get applied() { return applied; },
  };
}

/** The app-wide sequencer (module singleton, initialised before web/app.js runs). */
export const stateRefreshSeq = createRefreshSequencer();

/** `/api/state?compact=1&threadId=a,b` for the open thread ids (main chat, split chat panes, side preview). */
export function compactStateUrl(threadIds = []) {
  const ids = [...new Set((threadIds || []).filter((id) => typeof id === "string" && /^[\w-]{1,80}$/.test(id)))].slice(0, 16);
  return `/api/state?compact=1${ids.length ? `&threadId=${ids.map(encodeURIComponent).join(",")}` : ""}`;
}

/**
 * Ids of the threads a compact snapshot holds COMPLETELY: the requested (open) threads plus every thread whose short
 * tail already is its whole history (messages.length >= messageCount). Computed once per snapshot, so a live SSE
 * message appended to a tail later never makes that tail look complete.
 */
export function completeThreadIds(st) {
  const out = new Set(Array.isArray(st?.fullThreadIds) ? st.fullThreadIds : []);
  for (const t of Array.isArray(st?.threads) ? st.threads : []) {
    const have = Array.isArray(st?.messages?.[t?.id]) ? st.messages[t.id].length : 0;
    if (t?.id && Number.isFinite(t.messageCount) && have >= t.messageCount) out.add(t.id);
  }
  return out;
}

/**
 * Whether the client holds a thread's COMPLETE message list (`completeIds` = completeThreadIds() of the applied
 * compact snapshot, plus threads loaded on demand since). A full (non-compact) snapshot holds every list.
 */
export function threadMessagesComplete(st, completeIds, tid) {
  if (!tid || !st) return true;
  if (!st.compact || !completeIds) return true;
  if (completeIds.has(tid)) return true;
  return !(st.threads || []).some((x) => x?.id === tid); // unknown / brand-new thread: nothing more to load
}

/**
 * Merge an on-demand full list with what the client already holds: the fetched list wins, and any live message that
 * arrived over SSE after the fetch was answered (same thread, not in the list, not older than its newest) is kept.
 */
export function mergeLoadedMessages(fetched, current) {
  const list = Array.isArray(fetched) ? [...fetched] : [];
  const ids = new Set(list.map((m) => m?.id).filter(Boolean));
  const lastAt = list.reduce((n, m) => Math.max(n, Number(m?.at) || 0), 0);
  for (const m of Array.isArray(current) ? current : []) if (m?.id && !ids.has(m.id) && (Number(m.at) || 0) >= lastAt) list.push(m);
  return list;
}
