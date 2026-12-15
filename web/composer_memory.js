// v1.2.34 Full State Memory: the unsent draft (text + images) and the chat box height of every thread.
// "" is the New chat draft. Text and images live under separate keys, so typing never rewrites image data.

export const DRAFTS_KEY = "hmd_drafts";
export const DRAFT_FILES_KEY = "hmd_draft_files";
export const HEIGHTS_KEY = "hmd_composer_hs";
export const DRAFTS_MAX = 200;
export const DRAFT_TEXT_MAX = 100_000;
export const DRAFT_FILES_MAX_CHARS = 1_800_000; // browser storage holds ~5 MB; newest images win

const readMap = (storage, key) => {
  try { const o = JSON.parse(storage?.getItem?.(key) || "{}"); return o && typeof o === "object" && !Array.isArray(o) ? o : {}; } catch { return {}; }
};
const writeMap = (storage, key, map) => {
  try { if (Object.keys(map).length) storage.setItem(key, JSON.stringify(map)); else storage.removeItem(key); return true; } catch { return false; }
};
const trim = (map, max) => { const k = Object.keys(map); for (const x of k.slice(0, Math.max(0, k.length - max))) delete map[x]; return map; };
// "" cannot be told apart from "missing" in every consumer, so the New chat draft is stored as "new"
const slot = (tid) => tid || "new";
const unslot = (k) => (k === "new" ? "" : k);

/** The storable part of an attachment: plain values only (a half-read file or an open annotation is skipped). */
export function storableAttachment(a) {
  if (!a || a.busy || a.failed || (!a.dataUrl && !a.text)) return null;
  const out = {};
  for (const [k, v] of Object.entries(a)) if (["string", "number", "boolean"].includes(typeof v) && k !== "annotationTarget") out[k] = v;
  return out;
}

export function createComposerMemory({ storage = globalThis.localStorage } = {}) {
  let filesSig = new Map(); // tid -> signature of the images already stored (typing skips the big write)
  const sigOf = (list) => list.map((a) => `${a.id || a.name || ""}:${(a.dataUrl || a.text || "").length}`).join("|");
  return {
    /** Every stored draft as [tid, { text, attachments }]. */
    all() {
      const texts = readMap(storage, DRAFTS_KEY); const files = readMap(storage, DRAFT_FILES_KEY);
      const out = [];
      for (const k of new Set([...Object.keys(texts), ...Object.keys(files)])) {
        const text = typeof texts[k] === "string" ? texts[k] : "";
        const attachments = (Array.isArray(files[k]) ? files[k] : []).map(storableAttachment).filter(Boolean).slice(0, 6);
        if (text.trim() || attachments.length) out.push([unslot(k), { text, attachments }]);
      }
      return out;
    },
    /** Remember (or with an empty draft forget) one thread's unsent message. */
    save(tid, draft) {
      const k = slot(tid);
      const text = String(draft?.text || "").slice(0, DRAFT_TEXT_MAX);
      const texts = readMap(storage, DRAFTS_KEY);
      if ((texts[k] || "") !== (text.trim() ? text : "")) {
        delete texts[k];
        if (text.trim()) texts[k] = text;
        writeMap(storage, DRAFTS_KEY, trim(texts, DRAFTS_MAX));
      }
      const list = (draft?.attachments || []).map(storableAttachment).filter(Boolean);
      const sig = sigOf(list);
      if ((filesSig.get(k) ?? (list.length ? null : "?")) === sig) return;
      filesSig.set(k, sig);
      const files = readMap(storage, DRAFT_FILES_KEY);
      if (!list.length && !(k in files)) return;
      delete files[k];
      if (list.length && JSON.stringify(list).length <= DRAFT_FILES_MAX_CHARS) files[k] = list;
      for (const old of Object.keys(files)) { if (JSON.stringify(files).length <= DRAFT_FILES_MAX_CHARS) break; delete files[old]; }
      if (!writeMap(storage, DRAFT_FILES_KEY, files)) { delete files[k]; writeMap(storage, DRAFT_FILES_KEY, files); } // storage full: keep the text
    },
    /** This thread's own chat box height, or null (= automatic). */
    height(tid) { const v = Number(readMap(storage, HEIGHTS_KEY)[slot(tid)]); return v > 0 ? v : null; },
    hasHeights: () => Object.keys(readMap(storage, HEIGHTS_KEY)).length > 0,
    setHeight(tid, px) {
      const m = readMap(storage, HEIGHTS_KEY); const k = slot(tid);
      delete m[k]; if (Number(px) > 0) m[k] = Math.round(Number(px));
      writeMap(storage, HEIGHTS_KEY, trim(m, DRAFTS_MAX));
    },
    forget(tid) { this.save(tid, null); this.setHeight(tid, null); },
  };
}
