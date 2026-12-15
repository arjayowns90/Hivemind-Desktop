// v1.2.34 Full State Memory. Everything the interface remembers lives in `hmd_*` browser storage, and browser storage
// belongs to one address. The desktop app falls back to another local port when its usual one is busy, so that storage
// is mirrored to the app's data folder (server/ui_memory.mjs) and brought back before app.js reads any of it.
//
// app.js imports this module FIRST and it awaits restoreUiMemory() at top level, so app.js only starts once the memory
// is in place. The wait is skipped when this address already has the newest copy (the normal start), and is capped.
import { api, authToken } from "./api.js";

export const MEM_AT = "hmd_mem_at";
export const MEM_KEY_RE = /^hmd_[\w.:@-]{1,160}$/;
const LOCAL_ONLY = new Set([MEM_AT, "hmd_access_token"]);
export const isMemoryKey = (k) => typeof k === "string" && MEM_KEY_RE.test(k) && !LOCAL_ONLY.has(k);
const FLUSH_MS = 400;
const RESTORE_TIMEOUT_MS = 1500;

/** Which copy wins at startup. "restore" = the saved file is newer (or this address is empty), "push" = this page is. */
export function memoryPlan({ localAt = 0, savedAt = 0, hasLocal = false } = {}) {
  if (!savedAt) return hasLocal ? "push" : "none";
  if (!localAt) return hasLocal ? "fill" : "restore"; // storage without a clock (older build): add what is missing only
  return savedAt > localAt ? "restore" : localAt > savedAt ? "push" : "none";
}

const readAt = (st) => { const n = Number(st.getItem(MEM_AT)); return Number.isFinite(n) && n > 0 ? n : 0; };
export function snapshotKeys(st) {
  const out = {};
  for (let i = 0; i < st.length; i++) { const k = st.key(i); if (isMemoryKey(k)) out[k] = st.getItem(k); }
  return out;
}

let started = null;
/** Bring the saved memory back (when it is newer) and start mirroring. Never throws, never blocks longer than 1.5 s. */
export function startUiMemory({ storage = null, savedAt = 0, fetchImpl = null } = {}) {
  if (started) return started;
  started = (async () => {
    let st; try { st = storage || localStorage; st.getItem(MEM_AT); } catch { return null; }
    const proto = Object.getPrototypeOf(st);
    const rawSet = proto.setItem; const rawRemove = proto.removeItem;
    const put = (k, v) => { try { rawSet.call(st, k, v); } catch { /* storage full */ } };
    const dirty = new Set(); let timer = 0;
    const plan = memoryPlan({ localAt: readAt(st), savedAt, hasLocal: Object.keys(snapshotKeys(st)).length > 0 });
    if (plan === "restore" || plan === "fill") {
      const ac = new AbortController(); const t = setTimeout(() => ac.abort(), RESTORE_TIMEOUT_MS);
      try {
        const r = await api("/api/ui-memory", undefined, { signal: ac.signal });
        for (const [k, v] of Object.entries(r?.values || {})) if (isMemoryKey(k) && typeof v === "string" && (plan === "restore" || st.getItem(k) === null)) put(k, v);
        put(MEM_AT, String(r.at || savedAt));
      } catch { /* offline or slow: start with what this address has */ } finally { clearTimeout(t); }
    }
    const flush = ({ leaving = false } = {}) => {
      clearTimeout(timer); timer = 0;
      if (!dirty.size || !authToken()) return;
      const values = {}; for (const k of dirty) values[k] = st.getItem(k);
      const keys = [...dirty]; dirty.clear();
      const body = JSON.stringify({ at: readAt(st), values });
      const send = fetchImpl || fetch;
      // a closing window may only hand over 64 KB; anything bigger stays newest in this browser and is sent next start
      send("/api/ui-memory", { method: "POST", keepalive: leaving && body.length < 60_000, headers: { "content-type": "application/json", "x-hivemind-token": authToken() }, body })
        .then((r) => { if (!r.ok && r.status !== 413) for (const k of keys) dirty.add(k); }).catch(() => { for (const k of keys) dirty.add(k); });
    };
    const touch = (k) => {
      dirty.add(k); put(MEM_AT, String(Date.now()));
      if (!timer) timer = setTimeout(flush, FLUSH_MS);
    };
    proto.setItem = function setItem(k, v) {
      const mine = this === st && isMemoryKey(String(k)); const before = mine ? st.getItem(k) : null;
      rawSet.call(this, k, v);
      if (mine && before !== String(v)) touch(String(k));
    };
    proto.removeItem = function removeItem(k) {
      const had = this === st && isMemoryKey(String(k)) && st.getItem(k) !== null;
      rawRemove.call(this, k);
      if (had) touch(String(k));
    };
    if (plan === "push" || plan === "fill") { for (const k of Object.keys(snapshotKeys(st))) dirty.add(k); if (!readAt(st)) put(MEM_AT, String(Date.now())); timer = setTimeout(flush, FLUSH_MS); }
    // runs after the page's own pagehide savers (they write drafts / scroll positions in the capture phase)
    addEventListener("pagehide", () => flush({ leaving: true }));
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flush({ leaving: true }); });
    return { flush, plan };
  })();
  return started;
}

/** Bootstrap clock of the saved copy (the page itself never contains the values). */
function bootSavedAt() {
  try { return Number(JSON.parse(document.getElementById("hmdBootstrap")?.textContent || "{}").memAt) || 0; } catch { return 0; }
}
export const uiMemory = typeof window !== "undefined" && typeof document !== "undefined" ? await startUiMemory({ savedAt: bootSavedAt() }) : null;
