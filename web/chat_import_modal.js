// v1.2 1-click CLI chat import (Threads › ↓ Import): searchable list of Claude Code, Codex and Antigravity sessions
// (v2.4 Wave C3: + Qwen Code, GitHub Copilot CLI, Aider and OpenCode - all 7 installer CLIs, read-only).
// Every row has its own Import button; already-imported chats show "Imported ✓" and open the existing thread.
// v1.2.3: real titles, message counts + real times, a "Show N hidden worker / sub-agent runs" toggle, a Re-scan button
// (POST /api/import/rescan re-reads every untouched imported chat) and a note about cloud-only web chats.
import { esc } from "./api.js";
import { formatMsgTime, formatMsgTimeFull } from "./render_utils.js";
import { mountLiveSyncPanel } from "./live_sync_panel.js";

export const IMPORT_FILTERS = Object.freeze([["all", "All"], ["claude", "Claude Code"], ["codex", "Codex"], ["antigravity", "Antigravity"], ["qwen", "Qwen Code"], ["copilot", "Copilot CLI"], ["aider", "Aider"], ["opencode", "OpenCode"]]);
const FILTER_LABEL = Object.freeze(Object.fromEntries(IMPORT_FILTERS));
/** v2.4 Wave C3: honest empty-list text for the active filter chip (hasSourceChats: this source found any at all). */
export function emptyListText(source, hasSourceChats) {
  if (hasSourceChats) return "No chats match.";
  return source === "all" ? "No local sessions found from Claude Code, Codex, Antigravity, Qwen Code, Copilot CLI, Aider or OpenCode." : `No local ${FILTER_LABEL[source] || source} sessions found on this PC.`;
}
export const CLOUD_ONLY_NOTE = "claude.ai Chat-tab and ChatGPT web conversations are cloud-only (not stored on this PC), so they can't be imported.";
const HIDDEN_LABEL = { headless: "worker run", subagent: "sub-agent", scheduled: "scheduled run", released: "deleted" };

/** Filter chats by CLI source and a case-insensitive query over title / project path / id. */
export function filterChats(chats, { source = "all", q = "" } = {}) {
  const s = String(q || "").trim().toLowerCase();
  return (chats || []).filter((c) => (source === "all" || c.source === source)
    && (!s || [c.title, c.projectPath, c.id, c.sourceLabel].some((v) => String(v || "").toLowerCase().includes(s))));
}

/** Per-source counts for the filter chips. */
export function sourceCounts(chats) {
  const out = Object.fromEntries(IMPORT_FILTERS.map(([id]) => [id, 0]));
  for (const c of chats || []) { out.all++; if (c.source in out) out[c.source]++; }
  return out;
}

/** Total hidden worker / sub-agent / scheduled runs from GET /api/import/chats `hidden`. */
export const hiddenTotal = (hidden) => Object.values(hidden || {}).reduce((a, n) => a + (Number(n) || 0), 0);

/** "1.2 GB" / "38 MB" / "640 KB". */
export function fmtBytes(n) {
  const b = Number(n);
  if (!Number.isFinite(b) || b < 0) return "";
  if (b >= 1024 ** 3) return `${(b / 1024 ** 3).toFixed(1)} GB`;
  if (b >= 1024 ** 2) return `${Math.round(b / 1024 ** 2)} MB`;
  return `${Math.max(1, Math.round(b / 1024))} KB`;
}

/** Second line of an import row: project folder · message count (or log size) · real last-activity time. */
export function rowMeta(c, { now = Date.now(), locale, timeZone } = {}) {
  const count = Number.isFinite(c.messageCount) ? `${c.messageCount.toLocaleString("en-US")} msg${c.messageCount === 1 ? "" : "s"}` : c.sizeBytes ? `${fmtBytes(c.sizeBytes)} log` : "";
  return [c.projectPath || "no project", count, formatMsgTime(c.updatedAt, { now, locale, timeZone })].filter(Boolean).join(" · ");
}

/**
 * Open the import modal. deps: { back (modal backdrop element), api, toast, onImported(thread) }
 */
export function openChatImport({ dismissOpen = () => {}, back, api, apiPatch = null, toast, onImported, pickFolder = null, registerModal = null }) {
  dismissOpen(); // the dialog that is open in `back` ends properly first
  const opener = document.activeElement && document.activeElement !== document.body && !back.contains(document.activeElement) ? document.activeElement : null;
  let chats = null; let hidden = {}; let source = "all"; let q = ""; let error = null; let showHidden = false; let scanning = false;
  let closed = false;
  const busy = new Set();
  let syncPanel = null;
  const close = () => {
    if (closed) return;
    closed = true;
    syncPanel?.destroy(); syncPanel = null;
    back.hidden = true; back.innerHTML = ""; back.onmousedown = null;
    if (opener && opener.isConnected && typeof opener.focus === "function") {
      try { opener.focus({ preventScroll: true }); } catch { /* opener gone */ }
    }
  };
  back.innerHTML = `<div class="modal small import-modal" role="dialog" aria-modal="true" aria-label="Import CLI chats">
    <div class="imp-head"><h3>Import chats</h3><button class="set-close" data-x aria-label="Close">×</button></div>
    <input type="search" class="ext-search" data-q placeholder="Search by title, project or id…">
    <div class="imp-filters" data-filters></div>
    <div class="imp-list" data-list><div class="muted">Scanning local Claude Code, Codex, Antigravity, Qwen Code, Copilot CLI, Aider &amp; OpenCode sessions…</div></div>
    <div class="imp-foot"><span class="grow" data-hidden></span><button type="button" class="btn sm" data-rescan data-tip="Re-read every imported chat you haven't continued here and refresh this list">↻ Re-scan</button></div>
    ${apiPatch ? `<details class="imp-sync"><summary>Live Folder Sync — keep imported chats up to date automatically</summary><div data-ls-host></div></details>` : ""}
    <div class="imp-note">${esc(CLOUD_ONLY_NOTE)}</div></div>`;
  back.hidden = false;
  if (typeof registerModal === "function") registerModal({ root: back.firstElementChild, dismiss: close });
  back.querySelector("[data-x]").onclick = close;
  back.onmousedown = (e) => { if (e.target === back) close(); };
  const qi = back.querySelector("[data-q]"); qi.focus();
  qi.oninput = () => { q = qi.value; drawList(); };
  back.querySelector("[data-rescan]").onclick = () => rescan();
  // v1.2.8: Live Folder Sync controls (toggle, watched folders, last-synced time, Sync now)
  const lsHost = back.querySelector("[data-ls-host]");
  if (lsHost) syncPanel = mountLiveSyncPanel(lsHost, { api, apiPatch, toast, pickFolder, compact: true, onChange: () => load() });

  function drawFilters() {
    const n = sourceCounts(chats || []);
    const el = back.querySelector("[data-filters]"); if (!el) return;
    el.innerHTML = IMPORT_FILTERS.map(([id, label]) => `<button class="pill-btn${source === id ? " on" : ""}" data-src="${id}">${label} <small>${n[id]}</small></button>`).join("");
    el.querySelectorAll("[data-src]").forEach((b) => (b.onclick = () => { source = b.dataset.src; drawFilters(); drawList(); }));
  }
  function drawHidden() {
    const el = back.querySelector("[data-hidden]"); if (!el) return;
    const n = hiddenTotal(hidden);
    el.innerHTML = n ? `<label><input type="checkbox" data-show-hidden ${showHidden ? "checked" : ""}> ${showHidden ? "Showing" : "Show"} ${n} hidden worker/sub-agent run${n === 1 ? "" : "s"}</label>` : "";
    const cb = el.querySelector("[data-show-hidden]");
    if (cb) cb.onchange = () => { showHidden = cb.checked; load(); };
    const rb = back.querySelector("[data-rescan]");
    if (rb) { rb.disabled = scanning; rb.textContent = scanning ? "Scanning…" : "↻ Re-scan"; }
  }
  function drawList() {
    const el = back.querySelector("[data-list]"); if (!el) return;
    if (error) { el.innerHTML = `<div class="muted">${esc(error)}</div>`; return; }
    if (!chats) return;
    const rows = filterChats(chats, { source, q });
    el.innerHTML = rows.map((c) => `<div class="imp-row${c.hidden ? " hidden-run" : ""}" data-key="${esc(c.key)}">
        <span class="ext-badge" data-src="${esc(c.source)}">${esc(c.sourceLabel || c.source)}</span>
        <div class="imp-main"><b data-tip="${esc(c.title)}">${esc(c.title)}${c.hidden ? `<span class="imp-hidden">${esc(HIDDEN_LABEL[c.kind] || "hidden")}</span>` : ""}</b><small data-tip="${esc(formatMsgTimeFull(c.updatedAt))}">${esc(c.note || rowMeta(c))}</small></div>
        ${c.alreadyImported ? `<button class="btn sm done" data-open="${esc(c.threadId || "")}">Imported ✓</button>` : c.note ? `<button class="btn sm" disabled data-tip="${esc(c.note)}">Import</button>` : `<button class="btn primary sm" data-imp="${esc(c.key)}" ${busy.has(c.key) ? "disabled" : ""}>${busy.has(c.key) ? "Importing…" : "Import"}</button>`}
      </div>`).join("") || `<div class="muted">${esc(emptyListText(source, chats.some((c) => source === "all" || c.source === source)))}</div>`;
    el.querySelectorAll("[data-open]").forEach((b) => (b.onclick = () => { if (b.dataset.open) { close(); onImported({ id: b.dataset.open }); } }));
    el.querySelectorAll("[data-imp]").forEach((b) => (b.onclick = () => importOne(chats.find((c) => c.key === b.dataset.imp))));
  }
  const apply = (r) => { chats = r.chats || []; hidden = r.hidden || {}; error = null; drawFilters(); drawList(); drawHidden(); };
  async function importOne(c) {
    if (!c || busy.has(c.key)) return;
    busy.add(c.key); drawList();
    try {
      const r = await api("/api/import/chats", { items: [{ source: c.source, id: c.id }] });
      const thread = r.imported?.[0] || r.skipped?.find((x) => x.threadId)?.thread || (r.skipped?.[0]?.threadId ? { id: r.skipped[0].threadId } : null);
      if (!thread) throw new Error(r.skipped?.[0]?.reason || "import failed");
      c.alreadyImported = true; c.threadId = thread.id;
      toast(r.imported?.length ? `Imported “${c.title.slice(0, 40)}”${r.imported[0].truncated ? " (newest 500 messages)" : ""}` : "Already imported — opening it");
      close();
      onImported(thread);
    } catch (e) { toast(e.message, { error: true }); }
    busy.delete(c.key); drawList();
  }
  async function rescan() {
    if (scanning) return;
    scanning = true; drawHidden();
    try {
      const r = await api("/api/import/rescan", { all: showHidden });
      apply(r);
      toast(r.refreshed ? `Refreshed ${r.refreshed} imported chat${r.refreshed === 1 ? "" : "s"} from disk` : "Chat list re-scanned", { ms: 1800 });
    } catch (e) { toast(e.message, { error: true }); }
    scanning = false; drawHidden();
  }
  function load() {
    scanning = true; drawHidden();
    api(`/api/import/chats${showHidden ? "?all=1" : ""}`).then(apply).catch((e) => { error = e.message; drawList(); }).finally(() => { scanning = false; drawHidden(); });
  }
  drawFilters();
  load();
  return { close };
}
