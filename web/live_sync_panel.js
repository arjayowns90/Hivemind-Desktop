// v1.2.8 Live Folder Sync panel (Settings › Window, Tray & Startup and the ↓ Import modal): master toggle, one row per
// CLI (watch toggle, watched folder + found / not found, files / threads, last-synced time, folder edit / Browse…) and
// a Sync now button. Talks to GET /api/sync/status, POST /api/sync/now and PATCH /api/sync/config only.
import { esc } from "./api.js";

export const LIVE_SYNC_SOURCES = Object.freeze([["claude", "Claude Code"], ["codex", "Codex CLI"], ["antigravity", "Antigravity"]]);
export const LIVE_SYNC_NOTE = "New chats and replies sync automatically. Read-only: your CLI files are never modified.";

/** "just now" / "12 s ago" / "4 min ago" / "3 h ago" / "never". */
export function syncAgo(at, now = Date.now()) {
  const t = Number(at);
  if (!Number.isFinite(t) || t <= 0) return "never";
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 5) return "just now";
  if (s < 60) return `${s} s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

/** Short summary of the last pass ("2 new · 3 updated", "Up to date"). */
export function syncResultText(r) {
  if (!r) return "";
  if (r.disabled) return "Paused";
  const parts = [];
  if (r.imported) parts.push(`${r.imported} new`);
  if (r.updated) parts.push(`${r.updated} updated`);
  if (r.deferred) parts.push(`${r.deferred} waiting for a running turn`);
  return parts.join(" · ") || "Up to date";
}

/** Pure HTML of the panel for a GET /api/sync/status payload. */
export function liveSyncPanelHtml(st, { now = Date.now(), canBrowse = false, compact = false } = {}) {
  if (!st) return `<div class="ls-panel"><div class="muted">Loading Live Folder Sync…</div></div>`;
  const on = st.enabled !== false;
  const rows = LIVE_SYNC_SOURCES.map(([k, label]) => {
    const s = st.sources?.[k] || {};
    const shown = s.customDir || s.defaultDir || "";
    const found = (s.folders || []).some((f) => f.exists);
    const meta = [found ? "Folder found" : "Folder not found", `${s.threads || 0} chat${s.threads === 1 ? "" : "s"}`, s.enabled && on ? `synced ${syncAgo(s.lastSyncAt, now)}` : "not watched"].join(" · ");
    return `<div class="ls-row${s.enabled && on ? " on" : ""}" data-ls-src="${k}">
      <label class="ls-check"><input type="checkbox" data-ls-toggle="${k}" ${s.enabled ? "checked" : ""} ${on ? "" : "disabled"}><b>${esc(label)}</b></label>
      <span class="ls-dot ${found ? "ok" : "miss"}" aria-hidden="true"></span>
      <div class="ls-main"><span class="ls-path" data-tip="${esc(shown)}">${esc(shown)}</span><small>${esc(meta)}</small></div>
      <div class="ls-acts">${canBrowse ? `<button type="button" class="btn sm" data-ls-browse="${k}">Browse…</button>` : ""}<button type="button" class="btn sm" data-ls-edit="${k}">Edit</button></div>
      <div class="ls-edit" data-ls-editor="${k}" hidden><input type="text" spellcheck="false" autocomplete="off" maxlength="1024" placeholder="${esc(s.defaultDir || "")}" value="${esc(s.customDir || "")}" aria-label="${esc(label)} folder"><button type="button" class="btn sm primary" data-ls-save="${k}">Save</button><button type="button" class="btn sm" data-ls-reset="${k}" data-tip="Use only the default folder">Default</button></div>
    </div>`;
  }).join("");
  return `<div class="ls-panel${compact ? " compact" : ""}${on ? "" : " off"}">
    <label class="toggle ls-master"><span>Live Folder Sync<small>${esc(LIVE_SYNC_NOTE)}</small></span><input type="checkbox" class="sw" data-ls-enabled ${on ? "checked" : ""}></label>
    <div class="ls-rows">${rows}</div>
    <div class="ls-foot"><button type="button" class="btn sm" data-ls-now ${on && !st.running ? "" : "disabled"}>${st.running ? "Syncing…" : "↻ Sync now"}</button><span class="muted" data-ls-msg>${on ? `Last synced ${esc(syncAgo(st.lastSyncAt, now))}${st.lastResult ? ` · ${esc(syncResultText(st.lastResult))}` : ""}` : "Paused — imported chats stay as they are"}</span></div>
  </div>`;
}

/**
 * Mount the panel into `host`. deps: { api, apiPatch, toast, pickFolder?(title) -> Promise<string|null>, onChange? }.
 * Re-renders on the window "hmd-sync" event (SSE `sync`) and every 30 s while mounted. Returns { refresh, destroy }.
 */
export function mountLiveSyncPanel(host, { api, apiPatch, toast = () => {}, pickFolder = null, onChange = () => {}, compact = false } = {}) {
  let st = null; let alive = true;
  const draw = () => {
    if (!alive || !host.isConnected) return;
    const a = document.activeElement; // never wipe a folder path the user is typing
    if (a && host.contains(a) && a.tagName === "INPUT" && a.type === "text") return;
    host.innerHTML = liveSyncPanelHtml(st, { canBrowse: typeof pickFolder === "function", compact });
    bind();
  };
  const refresh = async () => { try { st = await api("/api/sync/status"); } catch (e) { st = st || null; if (!st) host.innerHTML = `<div class="ls-panel"><div class="muted">${esc(e.message)}</div></div>`; return; } draw(); };
  const patch = async (body, okText) => {
    try { st = await apiPatch("/api/sync/config", body); draw(); if (okText) toast(okText, { ms: 1600 }); onChange(st); } catch (e) { toast(e.message, { error: true }); draw(); }
  };
  function bind() {
    const q = (s) => host.querySelector(s);
    const en = q("[data-ls-enabled]");
    if (en) en.onchange = () => patch({ enabled: en.checked }, en.checked ? "Live Folder Sync on" : "Live Folder Sync paused");
    host.querySelectorAll("[data-ls-toggle]").forEach((cb) => (cb.onchange = () => patch({ sources: { [cb.dataset.lsToggle]: cb.checked } })));
    host.querySelectorAll("[data-ls-edit]").forEach((b) => (b.onclick = () => { const ed = q(`[data-ls-editor="${b.dataset.lsEdit}"]`); if (ed) { ed.hidden = !ed.hidden; if (!ed.hidden) ed.querySelector("input")?.focus(); } }));
    host.querySelectorAll("[data-ls-save]").forEach((b) => (b.onclick = () => { const k = b.dataset.lsSave; const v = q(`[data-ls-editor="${k}"] input`)?.value.trim() || ""; patch({ dirs: { [k]: v }, sources: { [k]: true } }, "Folder saved"); }));
    host.querySelectorAll("[data-ls-reset]").forEach((b) => (b.onclick = () => patch({ dirs: { [b.dataset.lsReset]: "" } }, "Using the default folder")));
    host.querySelectorAll("[data-ls-browse]").forEach((b) => (b.onclick = async () => {
      const k = b.dataset.lsBrowse;
      try { const dir = await pickFolder(`Select the ${LIVE_SYNC_SOURCES.find((x) => x[0] === k)?.[1] || ""} chats folder`); if (typeof dir === "string" && dir) patch({ dirs: { [k]: dir }, sources: { [k]: true } }, "Folder saved"); } catch (e) { toast(`Folder picker: ${e?.message || e}`, { error: true }); }
    }));
    const now = q("[data-ls-now]");
    if (now) now.onclick = async () => {
      now.disabled = true; now.textContent = "Syncing…";
      try { const r = await api("/api/sync/now", {}); st = r.status || st; draw(); toast(`Live Folder Sync: ${syncResultText(r.result) || "done"}`, { ms: 1800 }); onChange(st); } catch (e) { toast(e.message, { error: true }); draw(); }
    };
  }
  const onSync = () => refresh();
  window.addEventListener("hmd-sync", onSync);
  const tick = setInterval(() => { if (!host.isConnected) destroy(); else draw(); }, 30_000);
  function destroy() { alive = false; clearInterval(tick); window.removeEventListener("hmd-sync", onSync); }
  draw(); refresh();
  return { refresh, destroy };
}
