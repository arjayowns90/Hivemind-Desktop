// v1.2.34 Full State Memory: the interface's own `hmd_*` browser storage, mirrored to <dataDir>/ui_memory.json.
// Browser storage belongs to one address, and the desktop app falls back to another local port when 4789 is busy, so
// without this file every remembered view, scroll position, fold and draft would vanish on such a start.
// Read and written only through token-protected routes (drafts are private text; they never go into the page itself).
import path from "node:path";
import { readJsonSafe, writeJsonAtomic } from "./state_store.mjs";

export const UI_MEMORY_FILE = "ui_memory.json";
export const UI_KEY_RE = /^hmd_[\w.:@-]{1,160}$/;
/** Never mirrored: the mirror's own clock and the per-launch access token. */
export const UI_LOCAL_ONLY = Object.freeze(["hmd_mem_at", "hmd_access_token"]);
export const UI_VALUE_MAX = 2 * 1024 * 1024;
export const UI_TOTAL_MAX = 6 * 1024 * 1024;
export const UI_KEYS_MAX = 4000;
const keyOk = (k) => UI_KEY_RE.test(k) && !UI_LOCAL_ONLY.includes(k);

export function createUiMemory(dataDir, { now = Date.now } = {}) {
  const file = path.join(dataDir, UI_MEMORY_FILE);
  let mem = { at: 0, values: {} };
  const raw = readJsonSafe(file);
  if (raw && typeof raw === "object" && raw.values && typeof raw.values === "object" && !Array.isArray(raw.values)) {
    mem = { at: Number.isFinite(raw.at) && raw.at > 0 ? raw.at : 0, values: {} };
    for (const [k, v] of Object.entries(raw.values)) if (keyOk(k) && typeof v === "string") mem.values[k] = v;
  }
  return {
    file,
    at: () => mem.at,
    read: () => ({ at: mem.at, values: { ...mem.values } }),
    /** Merge { key: string | null } (null = forget). `at` is the page's clock for its newest change. */
    write(changes, at) {
      if (!changes || typeof changes !== "object" || Array.isArray(changes)) throw Object.assign(new Error("values must be an object"), { status: 400 });
      const next = { ...mem.values };
      for (const [k, v] of Object.entries(changes)) {
        if (!keyOk(k)) continue;
        if (v === null) delete next[k];
        else if (typeof v === "string" && v.length <= UI_VALUE_MAX) next[k] = v;
      }
      const keys = Object.keys(next);
      if (keys.length > UI_KEYS_MAX || keys.reduce((a, k) => a + k.length + next[k].length, 0) > UI_TOTAL_MAX) throw Object.assign(new Error("interface memory is full"), { status: 413 });
      const stamp = Number.isFinite(at) && at > 0 ? Math.min(at, now()) : now();
      mem = { at: Math.max(mem.at, stamp), values: next };
      writeJsonAtomic(file, mem);
      return { at: mem.at };
    },
  };
}
