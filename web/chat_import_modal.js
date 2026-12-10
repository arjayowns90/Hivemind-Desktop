// v1.2 1-click CLI chat import (Threads › ↓ Import): searchable list of Claude Code, Codex and Antigravity sessions.
// Every row has its own Import button; already-imported chats show "Imported ✓" and open the existing thread.
import { esc } from "./api.js";

export const IMPORT_FILTERS = Object.freeze([["all", "All"], ["claude", "Claude Code"], ["codex", "Codex"], ["antigravity", "Antigravity"]]);

/** Filter chats by CLI source and a case-insensitive query over title / project path / id. */
export function filterChats(chats, { source = "all", q = "" } = {}) {
  const s = String(q || "").trim().toLowerCase();
  return (chats || []).filter((c) => (source === "all" || c.source === source)
    && (!s || [c.title, c.projectPath, c.id, c.sourceLabel].some((v) => String(v || "").toLowerCase().includes(s))));
}

/** Per-source counts for the filter chips. */
export function sourceCounts(chats) {
  const out = { all: 0, claude: 0, codex: 0, antigravity: 0 };
  for (const c of chats || []) { out.all++; if (c.source in out) out[c.source]++; }
  return out;
}

const ago = (t) => {
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
};

/**
 * Open the import modal. deps: { back (modal backdrop element), api, toast, onImported(thread) }
 */
export function openChatImport({ back, api, toast, onImported }) {
  let chats = null; let source = "all"; let q = ""; let error = null;
  const busy = new Set();
  const close = () => { back.hidden = true; back.innerHTML = ""; };
  back.innerHTML = `<div class="modal small import-modal" role="dialog" aria-label="Import CLI chats">
    <div class="imp-head"><h3>Import chats</h3><button class="set-close" data-x aria-label="Close">×</button></div>
    <input type="search" class="ext-search" data-q placeholder="Search by title, project or id…">
    <div class="imp-filters" data-filters></div>
    <div class="imp-list" data-list><div class="muted">Scanning Claude Code, Codex &amp; Antigravity sessions…</div></div></div>`;
  back.hidden = false;
  back.querySelector("[data-x]").onclick = close;
  back.onmousedown = (e) => { if (e.target === back) close(); };
  const qi = back.querySelector("[data-q]"); qi.focus();
  qi.oninput = () => { q = qi.value; drawList(); };

  function drawFilters() {
    const n = sourceCounts(chats || []);
    const el = back.querySelector("[data-filters]"); if (!el) return;
    el.innerHTML = IMPORT_FILTERS.map(([id, label]) => `<button class="pill-btn${source === id ? " on" : ""}" data-src="${id}">${label} <small>${n[id]}</small></button>`).join("");
    el.querySelectorAll("[data-src]").forEach((b) => (b.onclick = () => { source = b.dataset.src; drawFilters(); drawList(); }));
  }
  function drawList() {
    const el = back.querySelector("[data-list]"); if (!el) return;
    if (error) { el.innerHTML = `<div class="muted">${esc(error)}</div>`; return; }
    if (!chats) return;
    const rows = filterChats(chats, { source, q });
    el.innerHTML = rows.map((c) => `<div class="imp-row" data-key="${esc(c.key)}">
        <span class="ext-badge" data-src="${esc(c.source)}">${esc(c.sourceLabel || c.source)}</span>
        <div class="imp-main"><b>${esc(c.title)}</b><small>${esc(c.projectPath || "no project")} · ${c.messageCount} msg · ${esc(ago(c.updatedAt))}</small></div>
        ${c.alreadyImported ? `<button class="btn sm done" data-open="${esc(c.threadId || "")}">Imported ✓</button>` : `<button class="btn primary sm" data-imp="${esc(c.key)}" ${busy.has(c.key) ? "disabled" : ""}>${busy.has(c.key) ? "Importing…" : "Import"}</button>`}
      </div>`).join("") || `<div class="muted">${chats.length ? "No chats match." : "No Claude Code, Codex or Antigravity sessions found on this machine."}</div>`;
    el.querySelectorAll("[data-open]").forEach((b) => (b.onclick = () => { if (b.dataset.open) { close(); onImported({ id: b.dataset.open }); } }));
    el.querySelectorAll("[data-imp]").forEach((b) => (b.onclick = () => importOne(chats.find((c) => c.key === b.dataset.imp))));
  }
  async function importOne(c) {
    if (!c || busy.has(c.key)) return;
    busy.add(c.key); drawList();
    try {
      const r = await api("/api/import/chats", { items: [{ source: c.source, id: c.id }] });
      const thread = r.imported?.[0] || r.skipped?.find((x) => x.threadId)?.thread || (r.skipped?.[0]?.threadId ? { id: r.skipped[0].threadId } : null);
      if (!thread) throw new Error(r.skipped?.[0]?.reason || "import failed");
      c.alreadyImported = true; c.threadId = thread.id;
      toast(r.imported?.length ? `Imported “${c.title.slice(0, 40)}”` : "Already imported — opening it");
      close();
      onImported(thread);
    } catch (e) { toast(e.message, { error: true }); }
    busy.delete(c.key); drawList();
  }
  drawFilters();
  api("/api/import/chats").then((r) => { chats = r.chats || []; drawFilters(); drawList(); }).catch((e) => { error = e.message; drawList(); });
  return { close };
}
